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

import { readFileSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import type { GamePlanV1 } from "../../game-plan-v1.js"
import type { GamePlanV2 } from "../../game-plan-v2.js"
import { computePlanId } from "../../validate.js"
import { runPortfolioCompose, buildPortfolioComposeUserPrompt, type PortfolioComposeOptions } from "./compose.js"
import { SYSTEM_PROMPT_URL } from "./run-portfolio-compose.js"
import { writePortfolioManifest, type WorkingPortfolio } from "../reflect-portfolio.js"

const SYSTEM = "test compose protocol"

// 回归（集成联调发现）：CLI 入口读取的系统提示词路径曾多上一级目录（解析到
// src/runtime/prompts/），单测注入 SYSTEM 时不经过该路径 ⇒ 真实命令 ENOENT。
describe("组合审查系统提示词路径", () => {
  it("SYSTEM_PROMPT_URL 指向实际存在的提示词文件", async () => {
    const text = await readFile(SYSTEM_PROMPT_URL, "utf-8")
    expect(text).toContain("# Portfolio composition protocol")
  })
})

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}
`, "utf-8")
}

async function fixture(): Promise<{ outDir: string; portfolioPath: string; working: WorkingPortfolio }> {
  const outDir = await mkdtemp(join(tmpdir(), "portfolio-compose-"))
  const example = JSON.parse(await readFile("examples/plans/example-plan.json", "utf-8")) as GamePlanV1
  const general = { ...example, context: { ...example.context, opponent: { kind: "unknown_deck" } } } as GamePlanV1
  general.planId = computePlanId(general)
  const single = { ...example }
  single.planId = computePlanId(single)
  await writeJson(join(outDir, "plans", "general.draft.json"), general)
  await writeJson(join(outDir, "plans", "single.0.draft.json"), single)
  const opponentDeckCode = single.context.opponent.kind === "known_deck" ? single.context.opponent.deckCode : ""
  const portfolioPath = join(outDir, "portfolio.draft.json")
  await writeJson(portfolioPath, {
    version: "PlanPortfolioV1",
    generalPlan: "plans/general.draft.json",
    singles: [{ opponentDeckCode, label: "0", planRef: "plans/single.0.draft.json" }],
  })
  return {
    outDir,
    portfolioPath,
    working: { general, singles: [{ label: "0", opponentDeckCode, plan: single }] },
  }
}

function options(fixture: { outDir: string; portfolioPath: string; working: WorkingPortfolio }): PortfolioComposeOptions {
  return {
    portfolioPath: fixture.portfolioPath,
    outDir: fixture.outDir,
    turns: 3,
    moduleBudget: 2,
    perTurnModules: 1,
    maxPatchOps: 8,
    maxTokens: 1024,
    maxTokensSource: "cli",
    temperature: 0.2,
    seed: 7,
    thinking: false,
    stream: false,
  }
}

describe("portfolio compose", () => {
  it("首轮输入含 General 契约与全部 Single 行为", async () => {
    const fixtureValue = await fixture()
    try {
      const prompt = buildPortfolioComposeUserPrompt(fixtureValue.working)
      expect(prompt).toContain("General summary")
      expect(prompt).toContain("opening")
      expect(prompt).toContain("fallback")
      expect(prompt).toContain('"label": "0"')
      expect(prompt).toContain("single_plan id=0")
    } finally {
      await rm(fixtureValue.outDir, { recursive: true, force: true })
    }
  })

  it("patch + 裸 final 同时冻结 portfolio.r0 与当前指针", async () => {
    const fixtureValue = await fixture()
    try {
      let turn = 0
      const result = await runPortfolioCompose(options(fixtureValue), SYSTEM, async () => {
        turn++
        return {
          content: turn === 1
            ? JSON.stringify({ action: "patch", ops: [{ op: "set_fallback", layer: "general", policy: "conservative", reason: "keep the shared fallback explicit" }] })
            : JSON.stringify({ action: "final" }),
          finishReason: "stop",
        }
      })
      expect(result.landing.planWritten).toBe(true)
      expect(result.outcome.stats.terminatedBy).toBe("final")
      const versioned = JSON.parse(await readFile(join(fixtureValue.outDir, "portfolio.r0.json"), "utf-8")) as { generalPlan: string }
      const current = JSON.parse(await readFile(join(fixtureValue.outDir, "portfolio.json"), "utf-8")) as { generalPlan: string }
      expect(versioned.generalPlan).toBe("plans/general.r0.json")
      expect(current).toEqual(versioned)
      expect(JSON.parse(await readFile(join(fixtureValue.outDir, "compose.harness.json"), "utf-8"))).toMatchObject({ terminatedBy: "final", planWritten: true, salvage: false })
      expect(JSON.parse(await readFile(fixtureValue.portfolioPath, "utf-8"))).toMatchObject({ generalPlan: "plans/general.draft.json" })
    } finally {
      await rm(fixtureValue.outDir, { recursive: true, force: true })
    }
  })

  it("同代不可变 manifest：同内容幂等、内容不同报错且不覆盖", async () => {
    const fixtureValue = await fixture()
    try {
      const working = fixtureValue.working
      await writePortfolioManifest({ outDir: fixtureValue.outDir, tag: "r0", working })
      const first = await readFile(join(fixtureValue.outDir, "portfolio.r0.json"), "utf-8")
      // 幂等：同内容重复写不报错
      await writePortfolioManifest({ outDir: fixtureValue.outDir, tag: "r0", working })
      // 同代文件内容不同 ⇒ 报错，且原文件与当前指针都不被覆盖
      const changed: WorkingPortfolio = {
        general: { ...working.general, planId: "000000000000" },
        singles: working.singles,
      }
      await expect(writePortfolioManifest({ outDir: fixtureValue.outDir, tag: "r0", working: changed }))
        .rejects.toThrow(/immutable portfolio manifest/)
      expect(await readFile(join(fixtureValue.outDir, "portfolio.r0.json"), "utf-8")).toBe(first)
      expect(await readFile(join(fixtureValue.outDir, "portfolio.json"), "utf-8")).toBe(first)
    } finally {
      await rm(fixtureValue.outDir, { recursive: true, force: true })
    }
  })

  it("首代谱系接管：模型自写 parent/derived 与多次 patch 的中间来源都被清除，未触及层同样规范化", async () => {
    const fixtureValue = await fixture()
    try {
      const generalPath = join(fixtureValue.outDir, "plans", "general.draft.json")
      const single0Path = join(fixtureValue.outDir, "plans", "single.0.draft.json")
      const single1Path = join(fixtureValue.outDir, "plans", "single.1.draft.json")
      const single0 = JSON.parse(await readFile(single0Path, "utf-8")) as GamePlanV1
      const single1 = structuredClone(single0)
      await writeJson(single1Path, single1)
      const opponentDeckCode = single0.context.opponent.kind === "known_deck" ? single0.context.opponent.deckCode : ""
      await writeJson(fixtureValue.portfolioPath, {
        version: "PlanPortfolioV1",
        generalPlan: "plans/general.draft.json",
        singles: [
          { opponentDeckCode, label: "0", planRef: "plans/single.0.draft.json" },
          { opponentDeckCode, label: "1", planRef: "plans/single.1.draft.json" },
        ],
      })
      // 模拟模型在 General 与两个 Single 的稿子里自写谱系（parent 抄 General 的 planId、
      // derived 凭空写）。compose 必须在定稿时清除，而不是继承这些值。
      const draftIds = new Map<string, string>()
      for (const path of [generalPath, single0Path, single1Path]) {
        const plan = JSON.parse(await readFile(path, "utf-8")) as GamePlanV1
        plan.parentPlanId = "173c2fa910c1"
        plan.derivedFromPlanId = "deadbeefcafe"
        plan.planId = computePlanId(plan)
        draftIds.set(path, plan.planId)
        await writeJson(path, plan)
      }
      let turn = 0
      const result = await runPortfolioCompose(options(fixtureValue), SYSTEM, async () => {
        turn++
        if (turn <= 2) {
          // 两次 patch 都只动 General：中间的 patch 工作树不得变成 derivedFrom。
          return {
            content: JSON.stringify({ action: "patch", ops: [{ op: "set_fallback", layer: "general", policy: turn === 1 ? "conservative" : "baseline", reason: "lineage probe" }] }),
            finishReason: "stop",
          }
        }
        return { content: JSON.stringify({ action: "final" }), finishReason: "stop" }
      })
      expect(result.landing.planWritten).toBe(true)
      const landed = (name: string) => JSON.parse(readFileSync(join(fixtureValue.outDir, "plans", name), "utf-8")) as GamePlanV1
      for (const [name, draftPath] of [["general.r0.json", generalPath], ["single.0.r0.json", single0Path], ["single.1.r0.json", single1Path]] as const) {
        const plan = landed(name)
        expect(plan.parentPlanId).toBeNull()
        expect("derivedFromPlanId" in plan).toBe(false)
        if (name !== "general.r0.json") {
          // 未触及的 Single：行为内容与草稿逐字段相同、planId 不变（sampling 是唯一新增元数据）。
          expect(plan.planId).toBe(draftIds.get(draftPath))
        } else {
          expect(plan.planId).toBe(computePlanId(plan))
        }
      }
      const manifest = JSON.parse(await readFile(join(fixtureValue.outDir, "portfolio.r0.json"), "utf-8")) as { singles: Array<{ label: string; planRef: string }> }
      expect(manifest.singles.map((s) => s.label)).toEqual(["0", "1"])
      // 输入草稿不被改写
      const stillFake = JSON.parse(await readFile(generalPath, "utf-8")) as GamePlanV1
      expect(stillFake.parentPlanId).toBe("173c2fa910c1")
      expect(stillFake.derivedFromPlanId).toBe("deadbeefcafe")
    } finally {
      await rm(fixtureValue.outDir, { recursive: true, force: true })
    }
  })

  it("turn cap 只留诊断，不产生正式 manifest", async () => {
    // 组合审查只接受 patch 与裸 final（全量 draft 一律拒绝）⇒ 轮次耗尽时没有
    // 「通过校验的 draft」可 adopted，终止态是 failed（区别于 reflect 的
    // turn_cap_draft salvage）。两者都只供诊断，不冻结 r0。
    const fixtureValue = await fixture()
    try {
      let turn = 0
      const result = await runPortfolioCompose(options(fixtureValue), SYSTEM, async () => {
        turn++
        const command = turn === 1
          ? { action: "draft" }
          : { action: "patch", ops: [{ op: "set_fallback", layer: "general", policy: "conservative", reason: "diagnostic patch" }] }
        return { content: JSON.stringify(command), finishReason: "stop" }
      })
      expect(result.outcome.stats.terminatedBy).toBe("failed")
      expect(result.landing.planWritten).toBe(false)
      await expect(readFile(join(fixtureValue.outDir, "portfolio.r0.json"), "utf-8")).rejects.toThrow()
      await expect(readFile(join(fixtureValue.outDir, "portfolio.json"), "utf-8")).rejects.toThrow()
      expect(JSON.parse(await readFile(join(fixtureValue.outDir, "compose.harness.json"), "utf-8"))).toMatchObject({ terminatedBy: "failed", planWritten: false })
      expect(JSON.parse(await readFile(fixtureValue.portfolioPath, "utf-8"))).toMatchObject({ generalPlan: "plans/general.draft.json" })
    } finally {
      await rm(fixtureValue.outDir, { recursive: true, force: true })
    }
  })

  it("GamePlanV2：prompt 展示 intents 且定稿保留 V2 version 与 intents", async () => {
    const fixtureValue = await fixture()
    try {
      const generalPath = join(fixtureValue.outDir, "plans", "general.draft.json")
      const v1General = JSON.parse(await readFile(generalPath, "utf-8")) as GamePlanV1
      const v2General: GamePlanV2 = {
        ...v1General,
        version: "GamePlanV2",
        intents: [
          {
            id: "setup_1",
            kind: "setup",
            entry_priority: 100,
            entry_when: [],
            rules: [],
            script: {
              steps: [
                {
                  id: "step_end",
                  then: { action_case: "declareEnd" },
                  reason: "v2 script smoke step",
                },
              ],
            },
          },
        ],
      }
      v2General.planId = computePlanId(v2General)
      await writeJson(generalPath, v2General)

      const prompt = buildPortfolioComposeUserPrompt({
        general: v2General as unknown as GamePlanV1,
        singles: fixtureValue.working.singles,
      })
      expect(prompt).toContain("setup_1")
      expect(prompt).toContain('"scriptSteps": 1')

      let turn = 0
      const result = await runPortfolioCompose(options(fixtureValue), SYSTEM, async () => {
        turn++
        return {
          content: turn === 1
            ? JSON.stringify({ action: "patch", ops: [{ op: "set_fallback", layer: "general", policy: "conservative", reason: "v2 compose check" }] })
            : JSON.stringify({ action: "final" }),
          finishReason: "stop",
        }
      })
      expect(result.landing.planWritten).toBe(true)
      const landedGeneral = JSON.parse(
        await readFile(join(fixtureValue.outDir, "plans", "general.r0.json"), "utf-8"),
      ) as GamePlanV2
      expect(landedGeneral.version).toBe("GamePlanV2")
      expect(landedGeneral.intents).toHaveLength(1)
      expect(landedGeneral.intents?.[0]?.id).toBe("setup_1")
    } finally {
      await rm(fixtureValue.outDir, { recursive: true, force: true })
    }
  })
})
