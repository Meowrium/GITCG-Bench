// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * B1（2026-09-21）one-shot 修复循环的**合法稿兜底**与 `<out>.drafts.jsonl` 旁档单测。
 *
 * 取证：`output/opening-candidates-20260921/qwen-ab/QWEN-AB-REPORT.md` §6.1 —— 同意图的
 * attempt 0/1 都过了 validateGamePlan，attempt 2 在 lint 回注下写出非法字段
 * `opp.active.hp` ⇒ repair 预算耗尽 ⇒ 两份合法树一起作废（one-shot 不落 draft 原文，
 * 无法 salvage）。本文件钉住修复后的两条通道：
 * ① 预算耗尽 + 末稿不合法 + 存在更早合法稿 ⇒ 落盘该稿 + `sampling` 溯源键
 *    （`fellBackToAttempt` / `fellBackReason` / `salvage`）；
 * ② 逐 attempt 原始输出（`attempt`/`raw`/`validateIssues`/`lintFindings`）落
 *    `<out>.drafts.jsonl`，**失败稿也留**；
 * ③ **末稿合法 ⇒ 无兜底键、主产物逐字节不变**（原行为回归钉）。
 *
 * 不 mock LLM：`runOneShotDrafting` 的 chat 由测试注入（与 cli/agent-loop 同族的可测面）。
 */

import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { PlanLintFinding } from "../fields-lint.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { computePlanId, validateGamePlan } from "../validate.js"
import { fellBackPlanOf, markFellBackPlan, runOneShotDrafting } from "./run-plan-author.js"

const cleanups: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "b1-author-salvage-"))
  cleanups.push(dir)
  return dir
}
afterEach(async () => {
  while (cleanups.length > 0) await rm(cleanups.pop()!, { recursive: true, force: true })
})

/** 最小计划骨架（validate / lint 在本文件里由测试注入，故只需形状自洽） */
function plan(tag: string): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: tag,
    parentPlanId: null,
    createdAt: "2026-09-21T00:00:00.000Z",
    author: "test",
    sampling: { temperature: 0.2, seed: 7 },
    context: { deckCode: "code", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [],
    fallback: { policy: "conservative" },
  }
}

const LINT_FINDING: PlanLintFinding = { kind: "repetition", path: "rules[0]", message: "duplicate condition" }
const VALIDATE_ISSUE = { path: "rules[1].when[0].field", message: "unknown field: opp.active.hp" }

/** 计划里由生成侧写、不属于「行为内容」的元数据键（比较落地稿与原文时剔除） */
function withoutMeta(p: GamePlanV1): Record<string, unknown> {
  const copy = { ...(p as unknown as Record<string, unknown>) }
  delete copy.planId
  delete copy.sampling
  return copy
}

/** 注入面桩：合法 = planId === "ok"（"ok2" 用于「末稿也合法」的回归用例） */
function deps(out: string, raws: readonly string[], over: { repair?: number; lintOf?: (p: GamePlanV1) => readonly PlanLintFinding[] } = {}) {
  let calls = 0
  const prompts: string[] = []
  const seeds: Array<number | undefined> = []
  return {
    prompts,
    seeds,
    deps: {
      out,
      repair: over.repair ?? 1,
      system: "SYS",
      user: "USER",
      seed: 7,
      chat: async (req: { user: string; seed: number | undefined }) => {
        prompts.push(req.user)
        seeds.push(req.seed)
        return { content: raws[calls++] ?? "{}" }
      },
      prepare: (parsed: unknown) => ({ plan: parsed as GamePlanV1, dropped: [] as string[] }),
      validate: (p: GamePlanV1) =>
        p.planId.startsWith("ok")
          ? { ok: true, issues: [] }
          : { ok: false, issues: [VALIDATE_ISSUE] },
      lint: over.lintOf ?? (() => [] as readonly PlanLintFinding[]),
    },
  }
}

describe("B1：one-shot 合法稿兜底", () => {
  it("attempt0 过 validate 但 lint 回注 → attempt1 写出非法字段 → 兜底落盘 attempt0（含溯源键）+ drafts 两行", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.d0.r0.json")
    const first = plan("ok") // attempt 0：合法（但 lint 有 1 条 ⇒ 回注）
    const second = plan("bad") // attempt 1：机检不通过
    const h = deps(out, [JSON.stringify(first), JSON.stringify(second)], {
      lintOf: (p) => (p.planId === "ok" ? [LINT_FINDING] : []),
    })
    const outcome = await runOneShotDrafting(h.deps)

    // ① 兜底落盘：本次成功（exit 0 语义 = plan 有值）
    expect(outcome.plan).toBeDefined()
    expect(outcome.fellBackToAttempt).toBe(0)
    const written = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.fellBackToAttempt).toBe(0)
    expect(written.sampling?.salvage).toBe(true)
    expect(typeof written.sampling?.fellBackReason).toBe("string")
    expect(written.sampling?.fellBackReason).toContain("validateGamePlan")
    // 落盘内容 = attempt0 原文（sampling 之外逐字节等于该稿）
    expect(withoutMeta(written)).toEqual(withoutMeta(first))
    // planId 机检按内容算（H12：sampling 不进内容寻址 ⇒ 溯源键不改变 planId）
    expect(written.planId).toBe(computePlanId(first))

    // ② 逐 attempt 原始输出落档（失败稿也留）
    const lines = (await readFile(`${out}.drafts.jsonl`, "utf-8")).trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toEqual({ attempt: 0, raw: JSON.stringify(first), validateIssues: [], lintFindings: [`${LINT_FINDING.path} ${LINT_FINDING.message}`] })
    expect(JSON.parse(lines[1]!)).toEqual({ attempt: 1, raw: JSON.stringify(second), validateIssues: [`${VALIDATE_ISSUE.path}: ${VALIDATE_ISSUE.message}`], lintFindings: [] })
    // 回注链与判据：第 2 次尝试的 prompt 携 lint 回注头、seed 按 attempt 递增（与改动前同公式）
    expect(h.prompts[0]).toBe("USER")
    expect(h.prompts[1]).toContain("# The previous draft passed validation but static lint reported the issues below")
    expect(h.prompts[1]).toContain(`${LINT_FINDING.path} ${LINT_FINDING.message}`)
    expect(h.seeds).toEqual([7, 8])
  })

  it("末稿合法 ⇒ 无兜底键、主产物逐字节等于该稿 JSON、不写 salvage/fellBack*（原行为回归钉）", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const first = plan("ok")
    const second = plan("ok2")
    const h = deps(out, [JSON.stringify(first), JSON.stringify(second)], {
      lintOf: (p) => (p.planId === "ok" ? [LINT_FINDING] : []),
    })
    const outcome = await runOneShotDrafting(h.deps)

    expect(outcome.fellBackToAttempt).toBeUndefined()
    expect(outcome.plan?.planId).toBe("ok2")
    expect(await readFile(out, "utf-8")).toBe(`${JSON.stringify(second, null, 2)}\n`)
    const written = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
    expect("fellBackToAttempt" in (written.sampling ?? {})).toBe(false)
    expect("fellBackReason" in (written.sampling ?? {})).toBe(false)
    expect(written.sampling?.salvage).toBeUndefined()
    // drafts 旁档仍是纯增量（两行，末行为采纳稿）
    const lines = (await readFile(`${out}.drafts.jsonl`, "utf-8")).trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    expect((JSON.parse(lines[1]!) as { validateIssues: string[] }).validateIssues).toEqual([])
  })

  it("全部尝试都不合法 ⇒ 不落盘（plan 缺省）但 drafts 旁档保留全部原始输出", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const h = deps(out, [JSON.stringify(plan("bad")), "not json at all"])
    const outcome = await runOneShotDrafting(h.deps)

    expect(outcome.plan).toBeUndefined()
    expect(outcome.fellBackToAttempt).toBeUndefined()
    await expect(stat(out)).rejects.toThrow()
    const lines = (await readFile(`${out}.drafts.jsonl`, "utf-8")).trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    expect((JSON.parse(lines[1]!) as { validateIssues: string[] }).validateIssues).toEqual(["output is not valid JSON"])
  })

  it("only an invalid V1 action target adds the target repair and previous JSON", async () => {
    const dir = await tempDir()
    const good = { ...plan("ok"), rules: [{ priority: 1, when: [{ field: "self.active.hp", op: ">", value: 0 }], then: { action_case: "useSkill", target: "opponent.active" }, reason: "attack" }] } as GamePlanV1
    const check = (p: GamePlanV1) => validateGamePlan(p, { deck: { characters: [1404], cards: [] } })
    expect(check(good).issues).toEqual([])
    for (const field of ["target", "condition"]) {
      const bad = structuredClone(good)
      if (field === "target") bad.rules[0]!.then.target = "self.active"
      else bad.rules[0]!.when = [{ field: "unknown.field", op: ">", value: 0 }]
      const h = deps(join(dir, `${field}.json`), [JSON.stringify(bad), JSON.stringify(good)])
      expect((await runOneShotDrafting({ ...h.deps, validate: check })).plan).toEqual(good)
      expect(h.prompts[0]).toBe("USER")
      if (field === "target") {
        expect(h.prompts[1]).toContain("rules[0].then.target")
        expect(h.prompts[1]).toContain('"action_case":"switchActive","target":1404')
        expect(h.prompts[1]).toContain("every phase and global rule")
        expect(h.prompts[1]).toContain("complete corrected GamePlanV1 JSON, not a patch")
        expect(h.prompts[1]).toContain(JSON.stringify(bad))
      } else expect(h.prompts[1]).not.toContain("Previous draft to correct")
    }
  })

  it("fellBackPlanOf / markFellBackPlan 判据（两路径共用；候选路径同源）", () => {
    const prior = { plan: plan("ok"), attempt: 0 }
    // 预算未到末次尝试 ⇒ 不兜底（还有机会重写）
    expect(fellBackPlanOf(prior, { attempt: 0, repair: 1, reason: "r" })).toBeUndefined()
    // 无更早的合法稿 ⇒ 不兜底
    expect(fellBackPlanOf(undefined, { attempt: 1, repair: 1, reason: "r" })).toBeUndefined()
    // 末次尝试 + 有合法稿 ⇒ 兜底
    const fellBack = fellBackPlanOf(prior, { attempt: 1, repair: 1, reason: "r" })
    expect(fellBack?.sampling?.fellBackToAttempt).toBe(0)
    expect(fellBack?.sampling?.fellBackReason).toBe("r")
    expect(fellBack?.sampling?.temperature).toBe(0.2) // 既有 sampling 字段不丢
    expect(fellBack?.planId).toBe(computePlanId(prior.plan))
    // markFellBackPlan 不改原对象（不可变口径）
    expect(prior.plan.sampling?.fellBackToAttempt).toBeUndefined()
    expect(markFellBackPlan(prior.plan, 0, "r").sampling?.salvage).toBe(true)
  })
})
