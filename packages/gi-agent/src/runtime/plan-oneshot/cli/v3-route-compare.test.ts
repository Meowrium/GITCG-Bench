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
 * V3 条件多轴 `route_compare` 的**纯静态**测试（无模拟器、无模型、无牌库读取）：
 * 显式 opt-in 门控 / 两段提示词（静态、无预置序列、无骨架）/ 类型与域校验 /
 * 多轴结构判据（分支、关键牌、非空叉）/ R1 账本算术与末能量上限 / 主轴 opener 对照 /
 * 受理后的对照反馈（四臂无骨架）/ 旁档形态 / 与 V2 的契约隔离。
 *
 * defId 只是形状占位，不来自任何真实牌组；账本数字只服务于算术判据。
 */

import { describe, expect, it } from "vitest"
import { runAgentLoop } from "./agent-loop.js"
import type { AgentLoopLlmOptions, HarnessChatMessage, ModuleRequest, PayloadCheck, ServedModule } from "./agent-loop.js"
import type { CardVocabulary, SkillOwnerIndex } from "../action-ref-provenance.js"
import {
  MAX_V3_BRANCHES,
  MAX_V3_SHARED_PREFIX,
  MIN_V3_BRANCHES,
  ROUTE_COMPARE_FOLLOW_UP_HEAD,
  ROUTE_COMPARE_V3_CONTRACT,
  ROUTE_COMPARE_V3_FOLLOW_UP_HEAD,
  ROUTE_COMPARE_V3_SYSTEM_SECTION,
  ROUTE_OPENER_DISCLAIMER,
  ROUTE_R1_START_DICE,
  buildRouteCompareStage,
  buildRouteCompareV3FollowUp,
  buildRouteCompareV3Record,
  buildRouteCompareV3Stage,
  buildRouteCompareV3UserSection,
  checkRouteV3Opener,
  deriveRouteV3Opener,
  isV3RouteCompareStageEnabled,
  routeV3AxisSignature,
  validateRouteCompareCommand,
  validateRouteCompareV3Command,
  type RouteCompareV3Submission,
} from "./v2-route-compare.js"

const DECK_CHARACTERS = [1407, 1107, 1104]
const DECK_CARDS = [322012, 333002]
const DECK_SKILLS = [14071, 11071]
const DOMAIN = { characterDefIds: DECK_CHARACTERS, cardDefIds: DECK_CARDS, skillDefIds: DECK_SKILLS }
const ENERGY_MAX = new Map<number, number>([[1407, 3], [1107, 3], [1104, 3]])

function ledger(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    start: ROUTE_R1_START_DICE,
    shared: [{ on: "shared preface step", dice: 3 }],
    branch: [{ on: "axis step", dice: 3 }],
    totalSpent: 6,
    end: 2,
    ...over,
  }
}

function axis(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "route_main",
    actions: [{ kind: "useSkill", defId: 14071 }],
    r1Dice: ledger(),
    r1EndEnergy: [{ characterDefId: 1407, energy: 2 }],
    rationale: "cheapest line that still reaches the burst on curve",
    tradeoff: "gives up the second artifact if the opponent forces a switch",
    ...over,
  }
}

function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sharedPrefix: [{ kind: "switchActive", defId: 1407 }],
    mainAxis: axis({ id: "route_main" }),
    branches: [
      axis({
        id: "route_key",
        keyCard: 322012,
        actions: [{ kind: "playCard", defId: 322012 }, { kind: "switchActive", defId: 1107 }],
      }),
    ],
    ...over,
  }
}

/** 无共用前手的合法载荷（分叉就是第一步） */
function payloadWithoutPrefix(): Record<string, unknown> {
  const zeroShared = ledger({ shared: [], branch: [{ on: "axis step", dice: 3 }], totalSpent: 3, end: 5 })
  return {
    mainAxis: axis({ id: "route_main", r1Dice: zeroShared }),
    branches: [
      axis({
        id: "route_key",
        keyCard: 322012,
        actions: [{ kind: "playCard", defId: 322012 }, { kind: "elementalTuning", defId: 322012 }],
        r1Dice: zeroShared,
      }),
    ],
  }
}

function submissionOf(raw: unknown = payload(), opts: Record<string, unknown> = {}): RouteCompareV3Submission {
  const result = validateRouteCompareV3Command(raw, { ...DOMAIN, characterEnergyMax: ENERGY_MAX, ...opts })
  if (!result.ok || result.submission === null) throw new Error(`fixture must be valid: ${result.issues.join("; ")}`)
  return result.submission
}

function vocabOf(entries: ReadonlyArray<readonly [number, string]>, versionUnknown = false): CardVocabulary {
  return {
    entities: new Map(entries.map(([defId, type]) => [defId, { type }])),
    versionLabel: "v-test",
    versionUnknown,
  }
}

function skillOwnerOf(entries: ReadonlyArray<readonly [number, "character" | "card", number]>): SkillOwnerIndex {
  const map = new Map(entries.map(([defId, kind, ownerDefId]) => [defId, { kind, ownerDefId }] as const))
  return { get: (defId) => map.get(defId) }
}

function issueText(raw: unknown, opts: Record<string, unknown> = {}): string {
  const result = validateRouteCompareV3Command(raw, { ...DOMAIN, characterEnergyMax: ENERGY_MAX, ...opts })
  expect(result.ok).toBe(false)
  expect(result.submission).toBeNull()
  return result.issues.join("\n")
}

describe("isV3RouteCompareStageEnabled（显式 opt-in）", () => {
  it("evolutionV3 && turns>=3 && 非 --candidates 才成立", () => {
    expect(isV3RouteCompareStageEnabled({ evolutionV3: true, turns: 3, candidates: undefined })).toBe(true)
    expect(isV3RouteCompareStageEnabled({ evolutionV3: true, turns: 5, candidates: undefined })).toBe(true)
  })

  it("未显式 opt-in / 短 run / 多候选一律不成立（缺省路径不受影响）", () => {
    expect(isV3RouteCompareStageEnabled({ evolutionV3: false, turns: 5, candidates: undefined })).toBe(false)
    expect(isV3RouteCompareStageEnabled({ evolutionV3: true, turns: 2, candidates: undefined })).toBe(false)
    expect(isV3RouteCompareStageEnabled({ evolutionV3: true, turns: 1, candidates: undefined })).toBe(false)
    expect(isV3RouteCompareStageEnabled({ evolutionV3: true, turns: 3, candidates: 2 })).toBe(false)
  })
})

describe("V3 协议提示（系统段静态 / 用户段动态）", () => {
  it("系统段给出命令名、全部字段语义、账本算术、结构规则与轮次纪律", () => {
    const s = ROUTE_COMPARE_V3_SYSTEM_SECTION
    expect(s).toContain("route_compare")
    for (const key of ["sharedPrefix", "mainAxis", "branches", "keyCard", "actions", "r1Dice", "shared", "branch", "totalSpent", "end", "r1EndEnergy", "characterDefId", "energy", "rationale", "tradeoff"]) {
      expect(s).toContain(key)
    }
    expect(s).toContain("declaration order")
    expect(s).toContain("vacuous fork")
    expect(s).toContain("The `shared` list must cost the same dice in every axis")
    expect(s).toContain("first command of this session")
    expect(s).toContain("at least two turns remain")
    expect(s).toContain("not admitted")
    expect(s).toContain("not an executed line")
    expect(s).toContain("source is unverified")
    // V3 是「不选路线」的契约：不能要求模型择一
    expect(s).toContain("Do **not** submit a `selectedRoute`")
    expect(s).not.toContain("selectedRoute` = the `id` of the route you commit to")
  })

  it("系统段写明四臂无骨架（不带任何机械骨架材料）", () => {
    expect(ROUTE_COMPARE_V3_SYSTEM_SECTION).toContain("No mechanical skeleton material (intent-mesh / script) is available in this run")
    expect(ROUTE_COMPARE_V3_SYSTEM_SECTION).not.toContain(ROUTE_COMPARE_FOLLOW_UP_HEAD)
    expect(ROUTE_COMPARE_V3_SYSTEM_SECTION).not.toContain("Post-comparison context")
  })

  it("系统段静态：换牌组不改变一个字，且不含 4–5 位 id、不预填具体动作序列", () => {
    const a = buildRouteCompareV3Stage({ characterDefIds: [1407, 1107, 1104] })
    const b = buildRouteCompareV3Stage({ characterDefIds: [2301, 2302] })
    expect(a.systemSection).toBe(b.systemSection)
    expect(a.systemSection).not.toMatch(/\b\d{4,5}\b/)
    expect(a.systemSection).not.toMatch(/"defId":\s*\d/)
    expect(a.systemSection).not.toMatch(/"keyCard":\s*\d/)
    expect(a.systemSection).toContain('"defId": <defId>')
    expect(a.systemSection).toContain("no opening line is provided for you")
  })

  it("用户段渲染本次角色 id、R1 起始骰锚点与「无骨架」口径", () => {
    const section = buildRouteCompareV3UserSection(DECK_CHARACTERS)
    expect(section).toContain("1407, 1107, 1104")
    expect(section).toContain(`Round 1 starts with ${ROUTE_R1_START_DICE} dice`)
    expect(section).toContain("r1Dice.start")
    expect(section).toContain("none is available in this run")
    expect(section).toContain("seeds no axes")
    expect(section).not.toContain("fewshot")
    expect(section).not.toContain("for example")
  })

  it("有额外上下文就明确标注并非盲测；没有则不做该声明", () => {
    const withContext = buildRouteCompareV3UserSection(DECK_CHARACTERS, ["the pre-game strategy anchor", "the finalized General plan"])
    expect(withContext).toContain("not a blind test")
    expect(withContext).toContain("pre-game strategy anchor")
    expect(withContext).toContain("finalized General plan")
    const withoutContext = buildRouteCompareV3UserSection(DECK_CHARACTERS)
    expect(withoutContext).not.toContain("not a blind test")
    expect(withoutContext).not.toContain("Extra context supplied")
  })

  it("空角色域退化为明确提示，不发明 id", () => {
    const section = buildRouteCompareV3UserSection([])
    expect(section).toContain("牌表解析失败")
    expect(section).not.toMatch(/\b\d{4,5}\b/)
  })

  it("stage 携带四臂无骨架硬口径，且不携带任何骨架正文", () => {
    const stage = buildRouteCompareV3Stage({ characterDefIds: DECK_CHARACTERS, cardDefIds: DECK_CARDS, skillDefIds: DECK_SKILLS })
    expect(stage.contract).toBe(ROUTE_COMPARE_V3_CONTRACT)
    expect(stage.skeletonPolicy).toBe("withheld-all-arms")
    expect(stage.systemSection).toBe(ROUTE_COMPARE_V3_SYSTEM_SECTION)
    expect(Object.keys(stage)).not.toContain("followUp")
    expect(Object.keys(stage)).not.toContain("meshSection")
    expect(Object.keys(stage)).not.toContain("scriptSection")
    expect(Object.keys(stage)).not.toContain("skeletonSection")
  })
})

describe("validateRouteCompareV3Command（接受路径）", () => {
  it("接受共用前手 + 主轴 + 关键牌分支并规范化", () => {
    const r = validateRouteCompareV3Command(payload(), { ...DOMAIN, characterEnergyMax: ENERGY_MAX })
    expect(r.ok).toBe(true)
    expect(r.issues).toEqual([])
    const sub = r.submission!
    expect(sub.contract).toBe(ROUTE_COMPARE_V3_CONTRACT)
    expect(sub.sharedPrefix).toEqual([{ kind: "switchActive", defId: 1407 }])
    expect(sub.mainAxis.id).toBe("route_main")
    expect(sub.mainAxis.keyCard).toBeNull()
    expect(sub.branches).toHaveLength(1)
    expect(sub.branches[0].keyCard).toBe(322012)
    expect(sub.branches[0].keyCardSource).toBe("deck")
    expect(sub.branches[0].actions).toEqual([
      { kind: "playCard", defId: 322012, cardSource: "deck" },
      { kind: "switchActive", defId: 1107 },
    ])
    expect(sub.axes).toBe(2)
    expect(sub.distinctStructures).toBe(2)
    expect(sub.mainAxis.r1Dice).toEqual({
      start: ROUTE_R1_START_DICE,
      shared: [{ on: "shared preface step", dice: 3 }],
      branch: [{ on: "axis step", dice: 3 }],
      totalSpent: 6,
      end: 2,
    })
    expect(sub.mainAxis.r1EndEnergy).toEqual([{ characterDefId: 1407, energy: 2 }])
    expect(sub.advisories).toEqual([])
  })

  it("允许空共用前手（第一步就分叉）与 2 条分支", () => {
    expect(validateRouteCompareV3Command(payloadWithoutPrefix(), DOMAIN).ok).toBe(true)
    const two = payload({
      branches: [
        axis({ id: "route_a", keyCard: 322012, actions: [{ kind: "playCard", defId: 322012 }] }),
        axis({ id: "route_b", keyCard: 333002, actions: [{ kind: "playCard", defId: 333002 }] }),
      ],
    })
    const r = validateRouteCompareV3Command(two, DOMAIN)
    expect(r.ok).toBe(true)
    expect(r.submission!.axes).toBe(3)
  })

  it("域集缺省/为空时跳过该项检查（便于纯形状测试）", () => {
    expect(validateRouteCompareV3Command(payload(), { characterDefIds: [] }).ok).toBe(true)
  })

  it("末能量可等于该角色最大能量", () => {
    const atMax = payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [{ characterDefId: 1407, energy: 3 }] }) })
    expect(validateRouteCompareV3Command(atMax, { ...DOMAIN, characterEnergyMax: ENERGY_MAX }).ok).toBe(true)
  })

  it("每条轴各自声明账本与末能量（不要求各轴相同）", () => {
    const different = payload({
      branches: [
        axis({
          id: "route_key",
          keyCard: 322012,
          actions: [{ kind: "playCard", defId: 322012 }],
          r1Dice: ledger({ shared: [{ on: "shared preface step", dice: 3 }], branch: [{ on: "card", dice: 1 }], totalSpent: 4, end: 4 }),
          r1EndEnergy: [{ characterDefId: 1407, energy: 1 }, { characterDefId: 1107, energy: 2 }],
        }),
      ],
    })
    const r = validateRouteCompareV3Command(different, DOMAIN)
    expect(r.ok).toBe(true)
    expect(r.submission!.branches[0].r1Dice.totalSpent).toBe(4)
    expect(r.submission!.branches[0].r1EndEnergy).toEqual([
      { characterDefId: 1407, energy: 1 },
      { characterDefId: 1107, energy: 2 },
    ])
  })
})

describe("validateRouteCompareV3Command（形状与类型拒绝）", () => {
  it("拒绝非对象载荷与未知键", () => {
    expect(validateRouteCompareV3Command(null, DOMAIN).ok).toBe(false)
    expect(validateRouteCompareV3Command([], DOMAIN).ok).toBe(false)
    expect(issueText({ ...payload(), selectedRoute: "route_main" }, DOMAIN)).toContain("unknown route_compare key `selectedRoute`")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", note: "x" }) }), DOMAIN)).toContain("mainAxis has unknown key `note`")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ extra: 1 }) }) }), DOMAIN)).toContain(".r1Dice has unknown key `extra`")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ shared: [{ on: "x", dice: 3, color: "electro" }] }) }) }), DOMAIN)).toContain("shared[0] has unknown key `color`")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [{ characterDefId: 1407, energy: 2, note: "x" }] }) }), DOMAIN)).toContain("r1EndEnergy[0] has unknown key `note`")
    expect(issueText(payload({ mainAxis: axis({ id: "bad id" }) }), DOMAIN)).toContain("mainAxis.id must be a string matching")
  })

  it("拒绝缺失/超量分支与超长共用前手", () => {
    expect(issueText(payload({ branches: [] }), DOMAIN)).toContain("`branches` must be an array with at least")
    const tooMany = Array.from({ length: MAX_V3_BRANCHES + 1 }, (_, index) => axis({ id: `route_${index}`, keyCard: DECK_CARDS[0] + index, actions: [{ kind: "playCard", defId: DECK_CARDS[0] }] }))
    expect(issueText(payload({ branches: tooMany }), DOMAIN)).toContain(`at most ${MAX_V3_BRANCHES} branches are allowed`)
    const longPrefix = Array.from({ length: MAX_V3_SHARED_PREFIX + 1 }, () => ({ kind: "switchActive", defId: 1407 }))
    expect(issueText(payload({ sharedPrefix: longPrefix }), DOMAIN)).toContain(`at most ${MAX_V3_SHARED_PREFIX} are allowed`)
  })

  it("拒绝超长轴（共用前手 + 轴上动作 > 8 步）", () => {
    const actions = Array.from({ length: 5 }, () => ({ kind: "useSkill", defId: 14071 }))
    const long = payload({ sharedPrefix: [{ kind: "switchActive", defId: 1407 }, { kind: "switchActive", defId: 1107 }, { kind: "switchActive", defId: 1104 }, { kind: "switchActive", defId: 1407 }], mainAxis: axis({ id: "route_main", actions }) })
    expect(issueText(long, DOMAIN)).toContain("exceeds 8 steps per axis")
  })

  it("主轴不许带关键牌；分支必须给正整数关键牌", () => {
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", keyCard: 322012 }) }), DOMAIN)).toContain("mainAxis.keyCard must be omitted or null")
    expect(issueText(payload({ branches: [axis({ id: "route_a" })] }), DOMAIN)).toContain("branches[0].keyCard must be a positive integer card defId")
    expect(issueText(payload({ branches: [axis({ id: "route_a", keyCard: "322012" })] }), DOMAIN)).toContain("keyCard must be a positive integer")
  })

  it("拒绝重复 id / 重复关键牌 / 空叉（分支动作与别的轴相同）", () => {
    expect(issueText(payload({ branches: [axis({ id: "route_main", keyCard: 322012 })] }), DOMAIN)).toContain("is duplicated")
    const sameCard = payload({
      branches: [
        axis({ id: "route_a", keyCard: 322012, actions: [{ kind: "playCard", defId: 322012 }] }),
        axis({ id: "route_b", keyCard: 322012, actions: [{ kind: "playCard", defId: 333002 }] }),
      ],
    })
    expect(issueText(sameCard, DOMAIN)).toContain("is already the trigger of")
    const vacuous = payload({ branches: [axis({ id: "route_a", keyCard: 322012 })] })
    expect(issueText(vacuous, DOMAIN)).toContain("repeats the same ordered actions as")
  })

  it("复用动作身份域判据（kind / defId / declareEnd / 本副牌域）", () => {
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", actions: [] }) }), DOMAIN)).toContain("actions must be a non-empty array of ordered actions")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", actions: [{ kind: "summon", defId: 1 }] }) }), DOMAIN)).toContain("kind must be one of")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", actions: [{ kind: "declareEnd", defId: 1407 }] }) }), DOMAIN)).toContain("must be omitted or null for declareEnd")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", actions: [{ kind: "useSkill", defId: 1.5 }] }) }), DOMAIN)).toContain("positive integer")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", actions: [{ kind: "switchActive", defId: 9999 }] }) }), DOMAIN)).toContain("not one of your deck's character defIds")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", actions: [{ kind: "playCard", defId: 339999 }] }) }), DOMAIN)).toContain("not one of your deck's card defIds")
  })

  it("拒绝空/超长 rationale 与 tradeoff", () => {
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", rationale: "  " }) }), DOMAIN)).toContain("rationale must be a non-empty string")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", tradeoff: "" }) }), DOMAIN)).toContain("tradeoff must be a non-empty string")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", rationale: "R".repeat(1201) }) }), DOMAIN)).toContain("rationale is too long")
  })
})

describe("V3 R1 骰费总账（算术判据）", () => {
  it("start 必须是 R1 起始骰", () => {
    expect(ROUTE_R1_START_DICE).toBe(8)
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ start: 7, end: 1 }) }) }), DOMAIN)).toContain(".r1Dice.start must be 8")
  })

  it("totalSpent 必须等于 shared + branch 之和", () => {
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ totalSpent: 5, end: 3 }) }) }), DOMAIN)).toContain("does not equal the sum of `shared` (3) and `branch` (3) = 6")
  })

  it("end 必须等于 start - totalSpent", () => {
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ end: 3 }) }) }), DOMAIN)).toContain("does not equal start (8) minus totalSpent (6) = 2")
  })

  it("dice: 0 是合法支出（零费卡/调和）；负数与非整数才拒", () => {
    // 原有算术/形状腿保持
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ end: -1 }) }) }), DOMAIN)).toContain(".r1Dice.end must be a non-negative integer")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ shared: "x" }) }) }), DOMAIN)).toContain("must be an array of")

    // 共用前手在每轴必须同费：两轴都用 0 费共用前手 ⇒ 合法
    const zeroShared = ledger({ shared: [{ on: "zero-cost resonance", dice: 0 }], branch: [{ on: "axis step", dice: 3 }], totalSpent: 3, end: 5 })
    const branchAxis = (r1Dice: Record<string, unknown>) => axis({
      id: "route_key",
      keyCard: 322012,
      actions: [{ kind: "playCard", defId: 322012 }, { kind: "switchActive", defId: 1107 }],
      r1Dice,
    })
    const zeroCost = payload({ mainAxis: axis({ id: "route_main", r1Dice: zeroShared }), branches: [branchAxis(zeroShared)] })
    const submission = submissionOf(zeroCost)
    expect(submission.mainAxis.r1Dice.shared).toEqual([{ on: "zero-cost resonance", dice: 0 }])
    expect(submission.mainAxis.r1Dice.totalSpent).toBe(3)
    // 轴内 branch 侧的 0 费步骤同样合法
    const zeroBranch = ledger({ branch: [{ on: "zero-cost resonance", dice: 0 }], totalSpent: 3, end: 5 })
    expect(() => submissionOf(payload({ mainAxis: axis({ id: "route_main", r1Dice: zeroBranch }), branches: [branchAxis(zeroBranch)] }))).not.toThrow()

    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ shared: [{ on: "x", dice: -1 }] }) }) }), DOMAIN)).toContain("dice must be a non-negative integer")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ shared: [{ on: "x", dice: 1.5 }] }) }) }), DOMAIN)).toContain("dice must be a non-negative integer")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ shared: [{ on: "x", dice: 6 }] }) }) }), DOMAIN)).toContain("exceeds 5: one step of an opening line never costs more than 5 dice")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ shared: [{ on: " ", dice: 3 }] }) }) }), DOMAIN)).toContain("on must be a short non-empty label")
  })

  it("共用前手骰费必须逐轴相同（同一批动作不能花不同骰子）", () => {
    const inconsistent = payload({
      branches: [
        axis({
          id: "route_key",
          keyCard: 322012,
          actions: [{ kind: "playCard", defId: 322012 }],
          r1Dice: ledger({ shared: [{ on: "shared preface step", dice: 1 }], totalSpent: 4, end: 4 }),
        }),
      ],
    })
    expect(issueText(inconsistent, DOMAIN)).toContain("the shared preface must cost the same dice in every axis")
  })
})

describe("V3 预期 R1 末能量", () => {
  it("拒绝空表 / 域外角色 / 重复角色 / 非法能量", () => {
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [] }) }), DOMAIN)).toContain("must be a non-empty array")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [{ characterDefId: 9999, energy: 1 }] }) }), DOMAIN)).toContain("is not one of your deck's character defIds")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [{ characterDefId: 1407, energy: 1 }, { characterDefId: 1407, energy: 2 }] }) }), DOMAIN)).toContain("appears more than once")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [{ characterDefId: 1407, energy: -1 }] }) }), DOMAIN)).toContain("energy must be a non-negative integer")
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [{ characterDefId: 1407, energy: 1.5 }] }) }), DOMAIN)).toContain("energy must be a non-negative integer")
  })

  it("给了角色最大能量就查上限；没给只查非负整数", () => {
    expect(issueText(payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [{ characterDefId: 1407, energy: 4 }] }) }), DOMAIN)).toContain("exceeds character 1407's max energy (3)")
    const noMax = validateRouteCompareV3Command(payload({ mainAxis: axis({ id: "route_main", r1EndEnergy: [{ characterDefId: 1407, energy: 4 }] }) }), DOMAIN)
    expect(noMax.ok).toBe(true)
  })
})

describe("关键牌来源判定（与 playCard 同源）", () => {
  it("本副牌的关键牌 = 来源确定", () => {
    const r = validateRouteCompareV3Command(payload(), { ...DOMAIN, cardVocabulary: vocabOf([[322012, "support"], [333002, "eventCard"]]) })
    expect(r.ok).toBe(true)
    expect(r.submission!.branches[0].keyCardSource).toBe("deck")
    expect(r.submission!.advisories).toEqual([])
  })

  it("表内行动牌但不在本副牌 = 接受 + advisory（来源未验证）", () => {
    const outsideDeck = payload({ branches: [axis({ id: "route_a", keyCard: 339999, actions: [{ kind: "playCard", defId: 339999 }] })] })
    const r = validateRouteCompareV3Command(outsideDeck, { ...DOMAIN, cardVocabulary: vocabOf([[339999, "equipment"]]) })
    expect(r.ok).toBe(true)
    expect(r.submission!.branches[0].keyCardSource).toBe("known-action-card")
    expect(r.submission!.advisories.join("\n")).toContain("accepted as a declared branch trigger only")
    expect(r.submission!.advisories.join("\n")).toContain("source unverified")
  })

  it("版本表查无 / 不是行动牌的关键牌一律拒绝", () => {
    const nonexistent = payload({ branches: [axis({ id: "route_a", keyCard: 339999, actions: [{ kind: "playCard", defId: 339999 }] })] })
    expect(issueText(nonexistent, { ...DOMAIN, cardVocabulary: vocabOf([[322012, "support"]]) })).toContain("does not exist in")
    const notPlayable = payload({ branches: [axis({ id: "route_a", keyCard: 339999, actions: [{ kind: "playCard", defId: 339999 }] })] })
    expect(issueText(notPlayable, { ...DOMAIN, cardVocabulary: vocabOf([[339999, "summon"]]) })).toContain("not an action card")
  })

  it("无版本词表时退回本副牌域；域为空则跳过（不宣称来源）", () => {
    const outside = payload({ branches: [axis({ id: "route_a", keyCard: 339999, actions: [{ kind: "playCard", defId: 339999 }] })] })
    expect(issueText(outside, DOMAIN)).toContain("is not one of your deck's card defIds and no version card table was supplied")
    const noDomain = validateRouteCompareV3Command(payload(), { characterDefIds: [] })
    expect(noDomain.ok).toBe(true)
    expect(noDomain.submission!.branches[0].keyCardSource).toBeUndefined()
  })

  it("技能归属：牌上技能 / 域外角色技能一律拒绝", () => {
    const owner = skillOwnerOf([[17031, "card", 332001], [17041, "character", 9999], [17051, "character", 1407]])
    const cardSkill = payload({ mainAxis: axis({ id: "route_main", actions: [{ kind: "useSkill", defId: 17031 }] }) })
    expect(issueText(cardSkill, { ...DOMAIN, skillOwner: owner })).toContain("useSkill only accepts character skills")
    const otherCharacter = payload({ mainAxis: axis({ id: "route_main", actions: [{ kind: "useSkill", defId: 17041 }] }) })
    expect(issueText(otherCharacter, { ...DOMAIN, skillOwner: owner })).toContain("is not in your deck")
    const ownSkill = payload({ mainAxis: axis({ id: "route_main", actions: [{ kind: "useSkill", defId: 17051 }] }) })
    const r = validateRouteCompareV3Command(ownSkill, { ...DOMAIN, skillOwner: owner })
    expect(r.ok).toBe(true)
    expect(r.submission!.mainAxis.actions[0].skillOwnerDefId).toBe(1407)
  })
})

describe("routeV3AxisSignature / deriveRouteV3Opener", () => {
  it("签名含关键牌与有序动作身份（不含共用前手）", () => {
    expect(routeV3AxisSignature({ keyCard: null, actions: [{ kind: "useSkill", defId: 1 }] })).toBe("none|useSkill:1")
    expect(routeV3AxisSignature({ keyCard: 322012, actions: [{ kind: "playCard", defId: 322012 }, { kind: "declareEnd", defId: null }] })).toBe("322012|playCard:322012,declareEnd:")
    const a = submissionOf()
    expect(a.mainAxis.signature).toBe("none|useSkill:14071")
    expect(a.branches[0].signature).toBe("322012|playCard:322012,switchActive:1107")
  })

  it("首步 switchActive / 本副牌技能可钉住首发角色；首步出牌不猜", () => {
    expect(deriveRouteV3Opener(submissionOf())).toEqual({ firstCharacter: 1407, pin: "switchActive" })
    // useSkill 的归属来自版本技能表：没有 skillOwner 时归属不可判 ⇒ 不钉人（下面给了索引才钉）
    const skillOwner = skillOwnerOf([[14071, "character", 1407], [11071, "character", 1107]])
    const skill = payload({ sharedPrefix: [{ kind: "useSkill", defId: 14071 }], mainAxis: axis({ id: "route_main", actions: [{ kind: "declareEnd" }] }) })
    expect(deriveRouteV3Opener(submissionOf(skill, { skillOwner }))).toEqual({ firstCharacter: 1407, pin: "useSkill" })
    expect(deriveRouteV3Opener(submissionOf(skill))).toEqual({ firstCharacter: null, pin: "none" })
    const card = payload({ sharedPrefix: [{ kind: "playCard", defId: 322012 }], mainAxis: axis({ id: "route_main", actions: [{ kind: "declareEnd" }] }) })
    expect(deriveRouteV3Opener(submissionOf(card))).toEqual({ firstCharacter: null, pin: "none" })
  })
})

describe("checkRouteV3Opener（主轴 opener 对照；不拿 roles.opening 当权威）", () => {
  const submission = submissionOf()

  it("唯一候选相符/不符 ⇒ declared-first-character-only；动作序列仍不可比较", () => {
    const match = checkRouteV3Opener(submission, { opening: { chooseActive: [{ characterDefId: 1407 }] } })
    expect(match.mainAxis).toBe("route_main")
    expect(match.selectedFirstCharacter).toBe(1407)
    expect(match.pin).toBe("switchActive")
    expect(match.firstCharacterMatches).toBe(true)
    expect(match.equivalence).toBe("declared-first-character-only")
    expect(match.actionSequence.selected).toEqual(["switchActive:1407", "useSkill:14071"])
    expect(match.actionSequence.comparable).toBe(false)
    expect(match.disclaimer).toBe(ROUTE_OPENER_DISCLAIMER)

    const mismatch = checkRouteV3Opener(submission, { opening: { chooseActive: [{ characterDefId: 1107 }] } })
    expect(mismatch.firstCharacterMatches).toBe(false)
  })

  it("多个条件候选 / 单候选全条件 / 无声明 ⇒ null 且给原因", () => {
    const multiple = checkRouteV3Opener(submission, {
      opening: { chooseActive: [{ characterDefId: 1407, when: [{ field: "round", op: "==", value: 1 }] }, { characterDefId: 1107 }] },
    })
    expect(multiple.ambiguity).toBe("multiple-conditional-candidates")
    expect(multiple.firstCharacterMatches).toBeNull()
    expect(multiple.equivalence).toBe("unverified")
    expect(multiple.reason).toContain("roles.opening is only a declared label")

    const single = checkRouteV3Opener(submission, { opening: { chooseActive: [{ characterDefId: 1407, when: [{ type: "always" }] }] } })
    expect(single.ambiguity).toBe("single-conditional-candidate")
    expect(single.firstCharacterMatches).toBeNull()

    const none = checkRouteV3Opener(submission, { roles: { opening: 1407 } })
    expect(none.ambiguity).toBe("no-declared-opening")
    expect(none.finalOpenerSource).toBe("none")
    expect(none.rolesOpeningLabel).toBe(1407)
    expect(none.firstCharacterMatches).toBeNull()
  })

  it("主轴首步不钉人 ⇒ opening-not-pinned（不拿牌组顺序猜）", () => {
    const card = payload({ sharedPrefix: [{ kind: "playCard", defId: 322012 }], mainAxis: axis({ id: "route_main", actions: [{ kind: "declareEnd" }] }) })
    const check = checkRouteV3Opener(submissionOf(card), { opening: { chooseActive: [{ characterDefId: 1407 }] } })
    expect(check.ambiguity).toBe("opening-not-pinned")
    expect(check.selectedFirstCharacter).toBeNull()
    expect(check.firstCharacterMatches).toBeNull()
    expect(check.equivalence).toBe("unverified")
    expect(check.reason).toContain("does not pin the opening character statically")
  })
})

describe("buildRouteCompareV3FollowUp（受理后的对照反馈；四臂无骨架）", () => {
  const submission = submissionOf()

  it("回放共用前手、各轴动作线、账本与末能量", () => {
    const follow = buildRouteCompareV3FollowUp(submission)
    expect(follow.startsWith(ROUTE_COMPARE_V3_FOLLOW_UP_HEAD)).toBe(true)
    expect(follow).toContain("Shared preface (executed by every axis, in this order): switchActive:1407")
    expect(follow).toContain("Main axis (unconditional) `route_main`: switchActive:1407 -> useSkill:14071")
    expect(follow).toContain("Branch (when key card 322012 is held) `route_key`: switchActive:1407 -> playCard:322012 -> switchActive:1107")
    expect(follow).toContain("round-1 dice ledger: start 8, shared 3, branch 3, total 6, end 2")
    expect(follow).toContain("expected round-1 ending energy: 1407: 2")
    expect(follow).toContain("declaration order")
    expect(follow).toContain("does not collapse the tree onto a single axis")
  })

  it("**不**释放任何骨架段（四臂统一口径）", () => {
    const follow = buildRouteCompareV3FollowUp(submission)
    expect(follow).toContain("No mechanical skeleton (intent-mesh / script) is released in this run")
    expect(follow).not.toContain(ROUTE_COMPARE_FOLLOW_UP_HEAD)
    expect(follow).not.toContain("Post-comparison context")
    expect(follow.toLowerCase()).not.toContain("intent mesh skeleton")
  })

  it("空共用前手给出明确措辞，advisory 逐条回放", () => {
    const noPrefix = submissionOf(payloadWithoutPrefix())
    const follow = buildRouteCompareV3FollowUp(noPrefix)
    expect(follow).toContain("(none — the fork is the first action)")
    const outside = payload({ branches: [axis({ id: "route_a", keyCard: 339999, actions: [{ kind: "playCard", defId: 339999 }] })] })
    const withAdvisory = validateRouteCompareV3Command(outside, { ...DOMAIN, cardVocabulary: vocabOf([[339999, "equipment"]]) }).submission!
    const advisoryFollow = buildRouteCompareV3FollowUp(withAdvisory)
    expect(advisoryFollow).toContain("Unverified-source notes")
    expect(advisoryFollow).toContain("accepted as a declared branch trigger only")
  })
})

describe("buildRouteCompareV3Record（旁档）", () => {
  const submission = submissionOf()

  function stats(over: Record<string, unknown> = {}) {
    return { submitted: 1, rejected: 0, earlyDrafts: 0, lateRefusals: 0, accepted: true, admitted: true, status: "accepted" as const, ...over }
  }

  it("准入路径：版本/契约/骨架口径/计数/提交全文/opener", () => {
    const record = buildRouteCompareV3Record({
      turns: 3,
      stats: stats({ submittedAtTurn: 1, selectedRoute: "route_main", proposals: 2, distinctStructures: 2 }),
      submission,
      plan: { opening: { chooseActive: [{ characterDefId: 1407 }] } },
    })
    expect(record.version).toBe(3)
    expect(record.mode).toBe("v3-author-conditional-multi-axis-opening")
    expect(record.contract).toBe(ROUTE_COMPARE_V3_CONTRACT)
    expect(record.skeletonPolicy).toBe("withheld-all-arms")
    expect(record.gate).toEqual({ evolutionV3: true, turns: 3, candidates: "off" })
    expect(record.status).toBe("accepted")
    expect(record.admitted).toBe(true)
    expect(record.admissionReason).toBeNull()
    expect(record.counts).toEqual({ submitted: 1, rejected: 0, earlyDrafts: 0, lateRefusals: 0 })
    expect(record.submission!.axes).toBe(2)
    expect(record.submission!.mainAxis.id).toBe("route_main")
    expect(record.submission!.branches).toHaveLength(1)
    expect(record.opener!.firstCharacterMatches).toBe(true)
    expect(record.notes).toEqual(["mechanical skeletons (intent-mesh / script) were withheld for the whole run in this arm (four-arm policy)"])
  })

  it("非准入路径：submission/opener 为 null，notes 带准入原因与骨架口径", () => {
    const record = buildRouteCompareV3Record({
      turns: 3,
      stats: stats({ submitted: 0, accepted: false, admitted: false, status: "missing" }),
      submission: null,
      plan: undefined,
    })
    expect(record.admitted).toBe(false)
    expect(record.admissionReason).toContain("status=missing")
    expect(record.submission).toBeNull()
    expect(record.opener).toBeNull()
    expect(record.notes.join("\n")).toContain("no accepted first-stage route comparison")
    expect(record.notes.join("\n")).toContain("withheld for the whole run")
  })

  it("受理但无产物 ⇒ opener 不跑并留 note", () => {
    const record = buildRouteCompareV3Record({ turns: 3, stats: stats(), submission, plan: undefined })
    expect(record.opener).toBeNull()
    expect(record.notes.join("\n")).toContain("no landed plan was available")
  })

  it("未准入但带诊断树 ⇒ 标注「未落盘树」；歧义 opener 留 note", () => {
    const record = buildRouteCompareV3Record({
      turns: 3,
      stats: stats({ accepted: false, admitted: false, status: "rejected", rejected: 1 }),
      submission,
      plan: { opening: { chooseActive: [{ characterDefId: 1407, when: [{ type: "always" }] }] } },
      planLanded: false,
    })
    expect(record.admitted).toBe(false)
    expect(record.notes.join("\n")).toContain("diagnostic (non-landed) tree")
    expect(record.opener!.ambiguity).toBe("single-conditional-candidate")
    expect(record.notes.join("\n")).toContain("opener comparison is single-conditional-candidate")
  })
})

describe("与 V2 的契约隔离", () => {
  it("V2 stage 仍标 `v2-single-route`，两条契约的 stage 形态不同", () => {
    const v2 = buildRouteCompareStage({ characterDefIds: DECK_CHARACTERS })
    expect(v2.contract).toBe("v2-single-route")
    const v3 = buildRouteCompareV3Stage({ characterDefIds: DECK_CHARACTERS })
    expect(v3.contract).toBe(ROUTE_COMPARE_V3_CONTRACT)
    expect(v2.systemSection).not.toBe(v3.systemSection)
  })

  it("V3 载荷不被 V2 校验器接受，V2 载荷也不被 V3 校验器接受", () => {
    const asV2 = validateRouteCompareCommand(payload(), DOMAIN)
    expect(asV2.ok).toBe(false)
    expect(asV2.issues.join("\n")).toContain("unknown route_compare key `sharedPrefix`")
    expect(asV2.issues.join("\n")).toContain("`proposals` must be an array")

    const v2Payload = {
      proposals: [
        { id: "route_a", firstCharacter: 1407, actions: [{ kind: "useSkill", defId: 14071 }], rationale: "a", tradeoff: "b" },
        { id: "route_b", firstCharacter: 1107, actions: [{ kind: "useSkill", defId: 11071 }], rationale: "a", tradeoff: "b" },
      ],
      selectedRoute: "route_a",
    }
    const asV3 = validateRouteCompareV3Command(v2Payload, DOMAIN)
    expect(asV3.ok).toBe(false)
    expect(asV3.issues.join("\n")).toContain("unknown route_compare key `proposals`")
    expect(asV3.issues.join("\n")).toContain("mainAxis must be a JSON object")
    expect(asV3.issues.join("\n")).toContain("at least")
  })

  it("V3 旁档没有 V2 的 proposals/selectedRoute 主体（不同 mode）", () => {
    const record = buildRouteCompareV3Record({
      turns: 3,
      stats: { submitted: 1, rejected: 0, earlyDrafts: 0, lateRefusals: 0, accepted: true, admitted: true, status: "accepted" },
      submission: submissionOf(),
      plan: undefined,
    })
    expect(record.mode).not.toBe("v2-author-first-stage-route-comparison")
    expect(record.submission).not.toHaveProperty("proposals")
    expect(record.submission).not.toHaveProperty("selectedRoute")
  })
})

// ── harness 协议层（mock responder，全离线）：V3 声明的受理 / 拒绝 / 反馈 ──────────

const LLM: AgentLoopLlmOptions = { maxTokens: 2048, temperature: 0.2, seed: 7, thinking: false, stream: false }

function makeResponder(script: string[]) {
  let index = 0
  return async (_messages: HarnessChatMessage[]) => {
    const step = script[Math.min(index, script.length - 1)]
    index++
    return { content: step, usage: { prompt_tokens: 10, completion_tokens: 2 } }
  }
}

function check(_action: "draft" | "final", raw: unknown): PayloadCheck<{ good: boolean }> {
  const p = raw as { good?: boolean } | null
  if (p !== null && typeof p === "object" && p.good === true) return { ok: true, issues: [], result: { good: true }, statsNote: "good=true" }
  return { ok: false, issues: ["payload.good must be true"] }
}

function emptyResolver(): (reqs: ModuleRequest[]) => Promise<ServedModule[]> {
  return async (reqs) => reqs.map((r) => ({ key: r.kind, content: `CONTENT(${r.kind})` }))
}

/** 与 author CLI 同构的 V3 applyRouteCompare（静态 schema + 域校验 → 摘要 + 声明回放） */
function makeV3Apply() {
  const accepted: RouteCompareV3Submission[] = []
  const applyRouteCompare = async (raw: unknown) => {
    const v = validateRouteCompareV3Command(raw, { ...DOMAIN, characterEnergyMax: ENERGY_MAX })
    if (!v.ok || v.submission === null) return { ok: false as const, issues: v.issues }
    accepted.push(v.submission)
    return {
      ok: true as const,
      issues: [] as string[],
      statsNote: `${v.submission.axes} axes (1 main + ${v.submission.branches.length} key-card branches), main axis ${v.submission.mainAxis.id}`,
      summary: { selectedRoute: v.submission.mainAxis.id, proposals: v.submission.axes, distinctStructures: v.submission.distinctStructures },
      followUp: buildRouteCompareV3FollowUp(v.submission),
    }
  }
  return { applyRouteCompare, accepted }
}

function v3Command(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ action: "route_compare", ...payload(over) })
}

const DRAFT = JSON.stringify({ action: "draft", plan: { good: true } })
const FINAL = JSON.stringify({ action: "final", plan: { good: true } })

function base(over: Partial<Parameters<typeof runAgentLoop>[0]> = {}) {
  return {
    label: "author" as const,
    system: "SYS",
    initialUser: "USER",
    moduleBudget: 8,
    perTurnModuleLimit: 2,
    llm: LLM,
    resolveModules: emptyResolver(),
    check,
    ...over,
  }
}

describe("V3 在 harness 协议里的行为（mock responder）", () => {
  it("受理 → 主轴/轴数进 stats.routeCompare 摘要，受理轮 feedback 带声明回放且无骨架", async () => {
    const { applyRouteCompare } = makeV3Apply()
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 3,
      applyRouteCompare,
      responder: makeResponder([v3Command(), DRAFT, FINAL]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.turns).toBe(3)
    expect(outcome.stats.routeCompare).toEqual({
      submitted: 1,
      rejected: 0,
      earlyDrafts: 0,
      lateRefusals: 0,
      accepted: true,
      admitted: true,
      status: "accepted",
      submittedAtTurn: 1,
      selectedRoute: "route_main",
      proposals: 2,
      distinctStructures: 2,
    })
    const feedback = outcome.turns[0].feedback
    expect(feedback).toContain("route_compare accepted")
    expect(feedback).toContain(ROUTE_COMPARE_V3_FOLLOW_UP_HEAD)
    expect(feedback).toContain("round-1 dice ledger: start 8, shared 3, branch 3, total 6, end 2")
    expect(feedback).not.toContain(ROUTE_COMPARE_FOLLOW_UP_HEAD)
    expect(feedback).toContain("No mechanical skeleton (intent-mesh / script) is released in this run")
    expect(outcome.turns.map((t) => t.command)).toEqual(["route_compare", "draft", "final"])
  })

  it("被拒的 V3 声明照常消耗轮次，修正后再受理（回注具体 issue）", async () => {
    const { applyRouteCompare } = makeV3Apply()
    const broken = v3Command({ mainAxis: axis({ id: "route_main", r1Dice: ledger({ start: 7, totalSpent: 6, end: 1 }) }) })
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 4,
      applyRouteCompare,
      responder: makeResponder([broken, v3Command(), DRAFT, FINAL]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.routeCompare).toMatchObject({ submitted: 1, rejected: 1, accepted: true, submittedAtTurn: 2 })
    expect(outcome.turns[0].feedback).toContain("route_compare rejected")
    expect(outcome.turns[0].feedback).toContain(".r1Dice.start must be 8")
    expect(outcome.turns[1].feedback).toContain("route_compare accepted")
    expect(outcome.stats.freeRetries).toBe(0)
  })

  it("未提交 V3 声明 ⇒ 不获准入（missing），首轮 user 不含任何声明反馈", async () => {
    const { applyRouteCompare } = makeV3Apply()
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 3,
      applyRouteCompare,
      responder: makeResponder([DRAFT, FINAL, FINAL]),
    })
    expect(outcome.stats.routeCompare).toMatchObject({ status: "out-of-order", accepted: false, admitted: false })
    expect(outcome.turns[0].feedback).not.toContain(ROUTE_COMPARE_V3_FOLLOW_UP_HEAD)
  })
})
