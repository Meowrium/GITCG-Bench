// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * V4 沙盒声明盘面（阶段三：**中盘转换 / 斩杀**）的内核回归：跑**真引擎**钉读数，
 * 不是形状快照、也不是提示词文本断言。
 *
 * 两个场景要回答的问题（提案「同步完善沙盒对中盘转化与斩杀场景的支持」）：
 * 1. **中盘转换**：我的 `convert` 意图到底有没有在第 2 回合接管？旧沙盒固定在 R1，
 *    凡是 `entry_when` 里写 `round >= 2` 的意图永远进不去 ⇒ 这个问题根本问不出来。
 *    现在 `scenario.round = 2` 把起点抬到中盘，逐拍的 `intentKey` 就是答案；同一棵树
 *    在 R1 与 R2 的 `intentKey` 不同即为"换轴真的发生了"的直接证据。
 * 2. **斩杀**：这条线真能把我残血的对手打死吗？`scenario.opponentPublic.hp` 声明对手
 *    可见血量，`after.oppHp` 逐拍给出击杀结果。
 *
 * 另外钉住三组**不变量**（防这次扩展把旧口径带偏）：
 * - 不带 `scenario` ⇒ 读数与改动前同形（`result.scenario` 省略、guards 仍 7 条）；
 * - 带 `scenario` ⇒ 只多一份声明读数 + 一条口径 guard，其余判定语义不变；
 * - `rounds` 是**相对起点**的回合数（`startRound = 1` 时与旧值逐值相等）。
 */

import { describe, expect, it } from "vitest"
import {
  V3_RULE_SANDBOX_MAX_SCENARIO_ROUND,
  V3RuleSandboxError,
  decodeV3SandboxDeck,
  parseV3RuleSandboxRequest,
  runV3RuleSandbox,
  v3RuleSandboxRequestIssues,
} from "./v3-rule-sandbox.js"

// ── 固定事实（真实牌表） ──────────────────────────────────────────────────

const OWN_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const GAME_VERSION = "v6.6.0"
/** 1401 = 雷电将军；14012 = 元素战技（结算 1 点雷伤，足够验"击杀 1 HP 出战"） */
const ELECTRO = 1401
const ELEMENTAL_SKILL = 14012
const ALL_OMNI = [8, 8, 8, 8, 8, 8, 8, 8]

const DECK = decodeV3SandboxDeck(OWN_DECK)
const OWN_HAND = DECK.cards.slice(0, 2)

/**
 * 一棵**带阶段标注**的双阶段草稿：
 * - `opening_fork`（opening）：R1 才可进入，局部规则兜底 `declareEnd`；
 * - `convert_axis`（convert）：R2 起才可进入，局部规则打元素战技。
 *
 * 用它就能问出中盘问题的答案：R1 干跑的命中意图应是 `opening_fork`，R2 起的干跑
 * 应是 `convert_axis`。两者都是**意图局部规则**（`intentKey` 于是非空）。
 */
const STAGE_PLAN: Record<string, unknown> = {
  version: "GamePlanV2",
  author: "fixture",
  planId: "v4-sandbox-stage-fixture",
  parentPlanId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  context: { gameVersion: GAME_VERSION, deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } },
  opening: { chooseActive: [{ characterDefId: ELECTRO, reason: "fixture starter" }], mulligan: [], reroll: [] },
  predictions: { expectedRounds: 4, winRateEstimate: 0.5, confidence: 0.5, keyThreats: [] },
  phases: [],
  fallback: { policy: "conservative" },
  rules: [],
  intents: [
    {
      id: "opening_fork",
      kind: "setup",
      phaseClass: "opening",
      entry_priority: 300,
      entry_when: [{ field: "round", op: "==", value: 1 }],
      rules: [{ priority: 50, when: [], then: { action_case: "declareEnd" }, reason: "R1 opening floor" }],
    },
    {
      id: "convert_axis",
      kind: "convert",
      phaseClass: "convert",
      entry_priority: 200,
      entry_when: [{ field: "round", op: ">=", value: 2 }],
      rules: [{ priority: 10, when: [], then: { action_case: "useSkill", skill_def_id: ELEMENTAL_SKILL }, reason: "mid-game axis switch" }],
    },
  ],
}

const SKILL_LINE = [{ action_case: "useSkill", skill_def_id: ELEMENTAL_SKILL }]

async function sandbox(request: Record<string, unknown>, draft: unknown = STAGE_PLAN) {
  return runV3RuleSandbox({ deckCode: OWN_DECK, gameVersion: GAME_VERSION, draft, request })
}

/** 一次 simulate_line（默认：元素战技 1 步、满万能骰、1 回合） */
function lineRequest(scenario?: Record<string, unknown>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tool: "simulate_line",
    line: SKILL_LINE,
    ownHand: OWN_HAND,
    ownDice: ALL_OMNI,
    rounds: 1,
    ...(scenario === undefined ? {} : { scenario }),
    ...overrides,
  }
}

describe("V4 中盘转换：R2 起 convert 意图真的接管（同一棵树的 R1/R2 对照）", () => {
  it("scenario.round = 2 ⇒ 逐拍命中 convert 意图，且该拍回合数就是 2", async () => {
    const result = await sandbox(lineRequest({ round: 2 }))
    expect(result.ok).toBe(true)
    expect(result.steps).toHaveLength(1)
    const step = result.steps[0]!
    expect(step.round).toBe(2)
    expect(step.ok).toBe(true)
    // 换轴真的发生了：命中的是 convert 意图的局部规则
    expect(step.intentKey).toBe("intent:convert_axis")
    expect(step.ruleKey).toBe("general:intent:convert_axis:global:10")
  })

  it("对照：不声明 round（旧行为 = R1 起跑）⇒ 同一棵树命中 opening 意图", async () => {
    const result = await sandbox(lineRequest())
    expect(result.ok).toBe(true)
    const step = result.steps[0]!
    expect(step.round).toBe(1)
    expect(step.intentKey).toBe("intent:opening_fork")
    expect(step.ruleKey).toBe("general:intent:opening_fork:global:50")
  })

  it("中盘位确实抬到了 R2：两个形态的 hit 意图不同，就是本次扩展价值的直接证据", async () => {
    const r1 = await sandbox(lineRequest())
    const r2 = await sandbox(lineRequest({ round: 2 }))
    expect(r1.steps[0]!.intentKey).not.toBe(r2.steps[0]!.intentKey)
  })

  it("rounds 是**相对起点**：从 R2 起跑仍能用满 1 个回合（不撞 round_limit）", async () => {
    const result = await sandbox(lineRequest({ round: 2 }))
    expect(result.failure?.code).not.toBe("round_limit")
    expect(result.ended).not.toBe("round-limit")
  })
})

describe("V4 斩杀：声明对手可见血量，序列是否真的把人打死", () => {
  it("对手出战 1 HP + 一击元素战技 ⇒ 出战归零", async () => {
    const result = await sandbox(lineRequest({ round: 2, opponentPublic: { hp: [1, 4, 4], activeIndex: 0 } }))
    expect(result.ok).toBe(true)
    const step = result.steps[0]!
    expect(step.before.oppHp).toEqual([1, 4, 4])
    expect(step.after.oppHp[0]).toBe(0)
    expect(step.after.oppHp).not.toEqual(step.before.oppHp)
  })

  it("两步斩杀链：先击杀出战，伤害随后落到下一名（顺位推进是真的）", async () => {
    const result = await sandbox(lineRequest(
      { round: 2, opponentPublic: { hp: [1, 1, 4], activeIndex: 0 } },
      { line: [SKILL_LINE[0], SKILL_LINE[0]] },
    ))
    expect(result.steps.map((step) => step.after.oppHp)).toEqual([[0, 1, 4], [0, 0, 4]])
  })

  it("activeIndex 真的切换对手出战：伤害落在声明的下标上，且 opponentActiveDefId 随之变", async () => {
    const onFirst = await sandbox(lineRequest({ round: 2, opponentPublic: { hp: [1, 5, 4], activeIndex: 0 } }))
    const onSecond = await sandbox(lineRequest({ round: 2, opponentPublic: { hp: [1, 5, 4], activeIndex: 1 } }))
    expect(onFirst.steps[0]!.after.oppHp).toEqual([0, 5, 4])
    expect(onSecond.steps[0]!.after.oppHp).toEqual([1, 4, 4])
    expect(onFirst.scenario?.opponentActiveDefId).not.toBe(onSecond.scenario?.opponentActiveDefId)
    expect(onSecond.scenario?.opponentActiveDefId).toBe(DECK.characters[1])
  })

  it("己方充能声明生效（够不够得到爆发由声明的 energy 决定）", async () => {
    const result = await sandbox(lineRequest({ round: 2, own: { energy: [3, 0, 0] }, opponentPublic: { hp: [3, 4, 4], activeIndex: 0 } }))
    expect(result.scenario?.ownEnergy[0]).toBe(3)
    // 未声明的角色充能仍为 0（不替模型假设）
    expect(result.scenario?.ownEnergy.slice(1)).toEqual([0, 0])
  })
})

describe("V4 声明盘面：只在开启时多一份读数，旧读数同形", () => {
  it("不带 scenario ⇒ result.scenario 省略、guards 仍是旧 7 条", async () => {
    const result = await sandbox(lineRequest())
    expect(result.scenario).toBeUndefined()
    expect("scenario" in result).toBe(false)
    expect(result.guards).toHaveLength(7)
    expect(result.guards.join(" ")).not.toContain("scenario 声明的是")
  })

  it("带 scenario ⇒ 多一份声明读数 + 一条专属口径 guard（其余 guard 原样）", async () => {
    const result = await sandbox(lineRequest({ round: 2, opponentPublic: { hp: [2, 4, 4], activeIndex: 0 } }))
    expect(result.scenario).toBeDefined()
    expect(result.scenario?.round).toBe(2)
    expect(result.scenario?.opponentHp).toEqual([2, 4, 4])
    expect(result.guards).toHaveLength(8)
    expect(result.guards[result.guards.length - 1]).toContain("scenario 声明的是**干跑起点**")
  })

  it("clamp：声明的 HP / 充能不超过角色的牌面上限（不造引擎不可能的状态）", async () => {
    const huge = await sandbox(lineRequest({ round: 2, own: { hp: [999, 999, 999], energy: [99, 99, 99] }, opponentPublic: { hp: [999, 999, 999] } }))
    // 三个角色各自的牌面上限（雷电 / 甘雨 / 班尼特这一类角色的 maxHealth / maxEnergy 都远小于 999）
    expect(huge.scenario?.ownHp.every((hp) => hp > 0 && hp < 999)).toBe(true)
    expect(huge.scenario?.ownEnergy).toEqual([3, 3, 2])
    // 对手侧同样 clamp（不是原样照抄声明值）
    expect(huge.scenario?.opponentHp.every((hp) => hp > 0 && hp < 999)).toBe(true)
    expect(huge.scenario?.opponentHp).not.toEqual([999, 999, 999])
  })
})

describe("V4 声明盘面：请求面闭集与非法形态拒收", () => {
  it("引擎请求校验：未知键 / 越界回合 / 未知板面键一律拒", () => {
    expect(v3RuleSandboxRequestIssues({ ...lineRequest({ round: 2 }), tool: "simulate_line", opening: undefined })).toEqual([])
    expect(v3RuleSandboxRequestIssues(lineRequest({ round: V3_RULE_SANDBOX_MAX_SCENARIO_ROUND + 1 })).join(" ")).toContain("scenario.round")
    expect(v3RuleSandboxRequestIssues(lineRequest({ round: 2, extra: 1 })).join(" ")).toContain("scenario 的未知键")
    expect(v3RuleSandboxRequestIssues(lineRequest({ round: 2, opponentPublic: { hand: [1] } })).join(" ")).toContain("未知键")
    // 对手私有面仍被点名拒（scenario 不是绕过私有面的后门）
    expect(v3RuleSandboxRequestIssues(lineRequest({ round: 2, opponentHand: [1] })).join(" ")).toContain("禁止键")
  })

  it("出战角色被声明成 0 HP ⇒ 拒（斩杀场景要留下可击杀的前台）", () => {
    const issues = v3RuleSandboxRequestIssues(lineRequest({ round: 2, opponentPublic: { hp: [0, 4, 4], activeIndex: 0 } }))
    expect(issues.join(" ")).toContain("0 HP")
  })

  it("activeIndex 越界 ⇒ 拒", () => {
    const issues = v3RuleSandboxRequestIssues(lineRequest({ round: 2, opponentPublic: { hp: [1, 4], activeIndex: 5 } }))
    expect(issues.join(" ")).toContain("超出 hp 数组长度")
  })

  it("parseV3RuleSandboxRequest 会把 scenario 归一进请求（只搬认识的键）", () => {
    const parsed = parseV3RuleSandboxRequest(lineRequest({ round: 2, opponentPublic: { hp: [2, 4, 4], activeIndex: 0 } }))
    expect(parsed.scenario).toEqual({ round: 2, opponentPublic: { hp: [2, 4, 4], activeIndex: 0 } })
    // 非法请求抛引擎错误（含 issues 明细）
    expect(() => parseV3RuleSandboxRequest(lineRequest({ round: 99 }))).toThrow(V3RuleSandboxError)
  })
})
