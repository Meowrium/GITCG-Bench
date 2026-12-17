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
 * ③（修复批 fix3b，2026-10-10）**patch 合并路径**的弃牌自相残杀回注闸单测。
 *
 * 取证：`output/l1-integration-battles-20261010/round2/RUN-LOG-ROUND2.md` §7.3 —— ③ 原本
 * 只接在全量稿 / final 载荷路径；round2 真机 `reflect-r1` 是 patch-only + 轮次用满
 * （裸 final 落在 `remaining = 0`）⇒ 回注臂拿不到机会（`burnRetries = 0`），模型 turn1
 * 的 patch 引入的 13 条风险一路无人回注，随后 9 个 defId 在 20 局里被实跑烧 17 次。
 *
 * 本文件钉四件事：
 * ① **判据与落盘点同口径**：合并后的工作树命中 `checkDiscardBurn` + 独立预算
 *    `DISCARD_BURN_RETRY_BUDGET` + `pos.remaining > 0` 才回注，回注行点名 defId；
 * ② **remaining = 0 ⇒ 不回注**（无下一次机会时不打回，绝不饿死产物）；
 * ③ **无风险 ⇒ 零行为差**：`advisory` 空数组、`used` 原值、`agent-loop` 的 merge
 *    feedback 逐字节不变；
 * ④ **独立预算只耗一次**：每轮至多 +1（与命中几条规则 / 几层无关），第二次调用即静默。
 *
 * 行为面（`patchBurnGate`）与反馈面（`formatPatchAdvisory` + patch 分支）都测；真实 CLI
 * 的接线位置由 `run-plan-reflect-wiring.test.ts` 的源码级守卫钉住（`run-plan-reflect.ts`
 * 顶层 `await main()`，不可被 import）。
 */

import { describe, expect, it } from "vitest"
import type { CardFaceTable } from "../card-face-table.js"
import { checkDiscardBurn, DISCARD_BURN_ISSUE_PREFIX, DISCARD_BURN_RETRY_BUDGET } from "../fields-lint.js"
import type { PlanLintContext } from "../fields-lint.js"
import type { DecisionRuleV1, GamePlanV1 } from "../game-plan-v1.js"
import { formatPatchAdvisory, PATCH_ADVISORY_HEAD, runAgentLoop } from "./agent-loop.js"
import { patchBurnGate } from "./patch-burn-gate.js"

/** round2 事故素材里的真实 defId：322008 立本（模型漏掉的那张）/ 321010 须弥城 */
const LIBEN = 322008
const SUMERU = 321010

/** 最小计划骨架（判据只需 rules + context 形状自洽） */
function plan(rules: DecisionRuleV1[], over: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "base-plan-id",
    parentPlanId: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    author: "test",
    sampling: { temperature: 0.2, seed: 7 },
    context: { deckCode: "code", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
    ...over,
  }
}

const tuningRule = (discard?: DecisionRuleV1["then"]["discard"]): DecisionRuleV1 => ({
  priority: 45,
  when: [{ field: "hand.count", op: ">=", value: 6 }],
  then: { action_case: "elementalTuning", ...(discard !== undefined ? { discard } : {}) },
  reason: "tune when the hand is flooded",
})

const playRule = (cardDefId: number, priority = 54): DecisionRuleV1 => ({
  priority,
  when: [],
  then: { action_case: "playCard", card_def_id: cardDefId },
  reason: "play the card",
})

function faceStub(): CardFaceTable {
  return {
    get: () => undefined,
    nameOf: (id: number) => `Card${id}`,
  } as unknown as CardFaceTable
}

const CTX: PlanLintContext = { cardFace: faceStub() }

/** merge 后引入风险的树（弃牌选择器 prefer ["*"]，却仍引用 LIBEN / SUMERU） */
const RISKY = plan([tuningRule({ prefer: ["*"] }), playRule(LIBEN), playRule(SUMERU)])
/** 干净树（duplicates_only ⇒ 判据内核明确跳过） */
const CLEAN = plan([tuningRule({ duplicates_only: true }), playRule(LIBEN)])
/** 单层风险树（judge 用；只有 LIBEN 一条规则命中） */
const ONE_RULE_RISKY = plan([tuningRule({ prefer: ["*"] }), playRule(LIBEN)])

const pos = (turn: number, remaining: number) => ({ turn, remaining })

describe("③ patch 合并路径：patchBurnGate 的判据（P0B 默认关回注 + 显式 budget=1 仍可测）", () => {
  it("P0B 默认 budget=0 时不回注（但仍计算 defIds），显式 budget=1 时回注点名 defId", () => {
    const defaultGate = patchBurnGate({ trees: [{ plan: RISKY }], ctx: CTX, pos: pos(1, 3), used: 0 })
    expect(defaultGate.defIds).toEqual([LIBEN, SUMERU].sort((a, b) => a - b))
    expect(defaultGate.advisory).toEqual([])
    expect(defaultGate.used).toBe(0)
    expect(defaultGate.log).toBeNull()

    const gate = patchBurnGate({ trees: [{ plan: RISKY }], ctx: CTX, pos: pos(1, 3), used: 0, budget: 1 })
    expect(gate.defIds).toEqual([LIBEN, SUMERU].sort((a, b) => a - b))
    expect(gate.used).toBe(1) // 独立预算只耗一次
    expect(gate.advisory).toHaveLength(1)
    expect(gate.advisory[0]).toContain(DISCARD_BURN_ISSUE_PREFIX)
    // 点名 defId（含卡面名）+ 给出机械修法
    expect(gate.advisory[0]).toContain(String(LIBEN))
    expect(gate.advisory[0]).toContain(`Card${LIBEN}`)
    expect(gate.advisory[0]).toContain("forbid_def_ids")
    expect(gate.advisory[0]).toContain("rules[0].then.discard")
    // 回注行 = checkDiscardBurn 的 issues 原文（单树无层前缀 ⇒ 逐字节相等）
    expect(gate.advisory).toEqual(checkDiscardBurn(RISKY, CTX).issues)
    // log：命中数 + defId + 预算读数
    expect(gate.log).not.toBeNull()
    expect(gate.log).toContain("patch 合并后的工作树")
    expect(gate.log).toContain(String(LIBEN))
    expect(gate.log).toContain("1/1")
  })

  it("`remaining = 0`（本轮已是最后一轮）⇒ **不回注**（仍报出风险 defId 供取证）", () => {
    const gate = patchBurnGate({ trees: [{ plan: RISKY }], ctx: CTX, pos: pos(4, 0), used: 0, budget: 1 })
    expect(gate.advisory).toEqual([])
    expect(gate.used).toBe(0) // 没回注 ⇒ 不烧预算
    expect(gate.log).toBeNull()
    expect(gate.defIds).toEqual([LIBEN, SUMERU].sort((a, b) => a - b))
  })

  it("`pos` 缺省（无位置读数）⇒ 按最后一轮处理、不回注", () => {
    const gate = patchBurnGate({ trees: [{ plan: RISKY }], ctx: CTX, used: 0, budget: 1 })
    expect(gate.advisory).toEqual([])
    expect(gate.used).toBe(0)
  })

  it("无风险 ⇒ 零行为差：advisory 空、used 原值、log null（clean 树逐项为空）", () => {
    const gate = patchBurnGate({ trees: [{ plan: CLEAN }], ctx: CTX, pos: pos(1, 3), used: 0, budget: 1 })
    expect(gate.defIds).toEqual([])
    expect(gate.advisory).toEqual([])
    expect(gate.used).toBe(0)
    expect(gate.log).toBeNull()
    // 无调和规则 / 无规则树同样零行为差
    expect(patchBurnGate({ trees: [{ plan: plan([]) }], ctx: CTX, pos: pos(1, 3), used: 0, budget: 1 }).advisory).toEqual([])
  })

  it("独立预算只耗一次：第二轮（used = 1 = 预算）静默；命中多规则也只 -1", () => {
    // 多命中也只烧一次
    const multi = patchBurnGate({ trees: [{ plan: RISKY }], ctx: CTX, pos: pos(1, 3), used: 0, budget: 1 })
    expect(multi.used).toBe(1)
    // 预算用尽 ⇒ 静默（既不回注也不减预算；风险仍在 defIds 里）
    const next = patchBurnGate({ trees: [{ plan: RISKY }], ctx: CTX, pos: pos(2, 2), used: multi.used, budget: 1 })
    expect(next.advisory).toEqual([])
    expect(next.used).toBe(1)
    expect(next.defIds.length).toBeGreaterThan(0)
  })

  it("portfolio 形态：逐层判定取并集、行带层前缀；干净层不背假账", () => {
    const gate = patchBurnGate({
      trees: [{ label: "general", plan: RISKY }, { label: "single:A", plan: CLEAN }],
      ctx: CTX,
      pos: pos(1, 3),
      used: 0,
      budget: 1,
    })
    expect(gate.byTree.map((t) => t.label)).toEqual(["general", "single:A"])
    expect(gate.advisory[0]!.startsWith("general rules[0].then.discard")).toBe(true)
    expect(gate.advisory[0]).toContain(String(LIBEN))
    // 只有 general 层命中 ⇒ 只有 general 层有明细
    expect(gate.byTree[1]!.check.defIds).toEqual([])
    expect(gate.advisory).toHaveLength(1)
  })
})

describe("③ patch 合并路径：agent-loop 的 merge feedback 通道（advisoryIssues）", () => {
  const SYSTEM = "SYS"
  const BASE = {
    label: "reflect" as const,
    system: SYSTEM,
    initialUser: "USER",
    moduleBudget: 1,
    perTurnModuleLimit: 1,
    llm: { maxTokens: 64, temperature: 0.2, thinking: false, stream: false },
    resolveModules: async () => [],
  }

  /** 真接线形态的 applyPatch 桩：ops 被接受 ⇒ 工作树替换 + 跑真闸（与 run-plan-reflect 同序） */
  function burnPatchStub(trees: Array<{ label?: string; plan: GamePlanV1 }>) {
    const state = { used: 0, calls: 0 }
    return {
      state,
      apply: async (_cmd: { ops?: unknown }, p?: { turn: number; remaining: number }) => {
        state.calls++
        const gate = patchBurnGate({ trees, ctx: CTX, pos: p, used: state.used, budget: 1 })
        state.used = gate.used
        return {
          ok: true,
          issues: [] as string[],
          statsNote: `merged rules=${trees[0]!.plan.rules?.length ?? 0}`,
          ...(gate.advisory.length > 0 ? { advisoryIssues: gate.advisory } : {}),
        }
      },
    }
  }

  it("命中 ⇒ 该轮回注含 discard-burn issue（点名 defId）且**合并仍算成功**；第二轮预算耗尽即静默", async () => {
    const stub = burnPatchStub([{ plan: RISKY }])
    const script = [
      JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:1", when: [], reason: "r" }] }),
      JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:2", when: [], reason: "r" }] }),
      JSON.stringify({ action: "final" }),
    ]
    let i = 0
    const outcome = await runAgentLoop<{ ok: true }>({
      ...BASE,
      maxTurns: 3,
      check: () => ({ ok: true, issues: [], result: { ok: true } }),
      applyPatch: stub.apply,
      responder: async () => ({ content: script[Math.min(i++, script.length - 1)]! }),
    })
    expect(outcome.status).toBe("final")
    // 合并照常记账（ok: true）——回注不撤销已合并的 ops
    expect(outcome.stats.patches).toBe(2)
    expect(outcome.stats.issueHistogram.patchRejected).toBe(0)
    expect(outcome.stats.rejected).toEqual([])
    expect(stub.state.used).toBe(1)
    // turn1 的回注：抬头 + discard-burn 明细 + 点名 defId + 「合并保留」措辞
    const f1 = outcome.turns[0]!.feedback
    expect(f1).toContain(PATCH_ADVISORY_HEAD)
    expect(f1).toContain(DISCARD_BURN_ISSUE_PREFIX)
    expect(f1).toContain(String(LIBEN))
    expect(f1).toContain("the merge was kept; nothing was rolled back")
    // turn1 仍保留常规尾段（模型仍可选择继续 patch / final）
    expect(f1).toContain("You may keep patching / request_modules / final (2 turns left).")
    // turn2：独立预算已用尽 ⇒ 回注文本逐字节 = 常规 merge feedback（无 advisory 段）
    expect(outcome.turns[1]!.feedback).not.toContain(DISCARD_BURN_ISSUE_PREFIX)
    expect(outcome.turns[1]!.feedback).not.toContain(PATCH_ADVISORY_HEAD)
  })

  it("`remaining = 0` ⇒ 不回注（闸判据）；无风险 ⇒ merge feedback 逐字节不变", async () => {
    // maxTurns=2 ⇒ turn1 的 patch 之后 remaining = 1（会回注）；这里钉 maxTurns=1 不可行
    // （harness 需 ≥2），故用「无风险」腿钉逐字节，用 patchBurnGate 单测钉 remaining=0。
    const stub = burnPatchStub([{ plan: CLEAN }])
    const outcome = await runAgentLoop<{ ok: true }>({
      ...BASE,
      maxTurns: 3,
      check: () => ({ ok: true, issues: [], result: { ok: true } }),
      applyPatch: stub.apply,
      responder: (() => {
        const script = [
          JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:1", when: [], reason: "r" }] }),
          JSON.stringify({ action: "final" }),
        ]
        let i = 0
        return async () => ({ content: script[i++]! })
      })(),
    })
    expect(outcome.status).toBe("final")
    expect(stub.state.used).toBe(0)
    // 逐字节基线（与改动前同形：statsNote 存在 + 常规尾段，无任何 advisory 段）
    expect(outcome.turns[0]!.feedback).toBe(
      "patch merged (1 commands so far).\n\nmerged rules=2\n\nYou may keep patching / request_modules / final (2 turns left).",
    )
    expect(formatPatchAdvisory(undefined)).toBe("")
    expect(formatPatchAdvisory([])).toBe("")
  })

  it("advisoryIssues 超过 20 条同样截断到 20 行（与 draft/final 分支同一条纪律）", () => {
    const many = Array.from({ length: 25 }, (_, k) => `rules[${k}].then.discard discard-burn: x`)
    const text = formatPatchAdvisory(many)
    expect(text.split("\n- ").length - 1).toBe(20)
    expect(text).toContain("Merged — but the static gate reported 25 problem(s)")
  })
})

describe("③ patch 合并路径：单层单规则命中（判据内核 = discardBurnRisksOf）", () => {
  it("只命中被引用且未被 forbid 保护的那一张 ⇒ 回注行只点名它", () => {
    const gate = patchBurnGate({ trees: [{ plan: ONE_RULE_RISKY }], ctx: CTX, pos: pos(1, 2), used: 0, budget: 1 })
    expect(gate.defIds).toEqual([LIBEN])
    expect(gate.advisory).toHaveLength(1)
    expect(gate.advisory[0]).toContain(String(LIBEN))
    expect(gate.advisory[0]).not.toContain(String(SUMERU))
    // 收窄（把 LIBEN 加进 forbid）后合并树不再命中 ⇒ 下一轮零回注
    const narrowed = plan([tuningRule({ prefer: ["*"], forbid_def_ids: [LIBEN] }), playRule(LIBEN)])
    expect(patchBurnGate({ trees: [{ plan: narrowed }], ctx: CTX, pos: pos(2, 1), used: 1, budget: 1 }).advisory).toEqual([])
  })
})
