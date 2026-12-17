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
 * ⑰ V3 回注分层（`PlanLintOptions.evolutionV3`，2026-12-04）的公开函数测试。
 *
 * 判据与接线见 `fields-lint.ts` 文件头 ⑰；本文件钉五件事：
 * ① 关闭（缺省 / 显式 false）⇒ finding 对象**不带** `advisory`/`advisoryReason`，
 *    `collectPlanPatternStats` 不带 `pattern`、克隆键不含 `sets`/`setsTurn`
 *    （= 关闭行为逐字节不变）；
 * ② 打开 ⇒ 七类各自带上正确的 `advisoryReason`，真实错误（under 费用 / 矛盾 /
 *    非恒真遮蔽）不带；
 * ③ 打开 ⇒ `shouldFeedBackLint` 只认 blocking（不消耗 `--repair`）、`lintIssueLines`
 *    缺省不渲染 advisory；
 * ④ 打开 ⇒ P2 克隆键纳入 `sets`/`setsTurn`（状态旗标差异 = 实质差异）；
 * ⑤ 真实样例（人工双轴状态机 `liusu/general.r0.json`）关闭时读数与改动前一致、
 *    打开时只剩真实错误——文件缺失则整块跳过（不依赖 output/ 是否还在）。
 */

import { existsSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  lintPlan,
  lintIssueLines,
  shouldFeedBackLint,
  splitLintFindings,
  lintAdvisoryCounts,
  isAdvisoryLintFinding,
  PLAN_LINT_ADVISORY_REASONS,
  LINT_ISSUE_MAX,
  type PlanLintContext,
  type PlanLintFinding,
} from "./fields-lint.js"
import { buildCardFaceTable, cardFaceEffectOf, type CardFaceCost, type CardFaceDef, type CardFaceTable } from "./card-face-table.js"
import { cloneKeyOf, collectPlanPatternStats } from "./pattern-stats.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"

function stubDef(over: Partial<CardFaceDef> & { defId: number; kind: CardFaceDef["kind"] }): CardFaceDef {
  return {
    sourceFile: "stub.ts",
    costs: [],
    damage: [],
    heal: [],
    dynamic: false,
    skillIds: [],
    creates: [],
    tags: [],
    summonHandles: [],
    ...over,
  }
}

function stubTable(defs: CardFaceDef[]): CardFaceTable {
  const map = new Map(defs.map((d) => [d.defId, d]))
  const skillsOf = (charDefId: number): CardFaceDef[] => {
    const ch = map.get(charDefId)
    if (!ch || ch.kind !== "character") return []
    return ch.skillIds.map((id) => map.get(id)).filter((d): d is CardFaceDef => d !== undefined)
  }
  return {
    gameVersion: "v6.6.0",
    size: map.size,
    get: (id) => map.get(id),
    skillsOf,
    skillOfType: (charDefId, skillType) => skillsOf(charDefId).find((d) => d.skillType === skillType),
    baseDamageOf: (id) => {
      const d = map.get(id)
      return d && !d.dynamic ? d.damage[0] : undefined
    },
    effectOf: (id) => {
      const d = map.get(id)
      return d ? cardFaceEffectOf(d) : undefined
    },
  }
}

function plan(rules: DecisionRuleV1[]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "lintv3test01",
    parentPlanId: null,
    createdAt: "2026-12-04T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
  }
}

/**
 * 状态机形状的最小树（对齐人工样例 `liusu/general.r0.json` 的五类形态）：
 * p1 路线锁 / p2 手牌分叉 + 双锁 / p3·p4 爆发（锚定角色 + sets）/ p5 同形态但不置旗标
 * （⇒ 旧克隆键并族、新键不并）/ p6 联合预留骰闸 / p7 交棒换人缺血线 / p8 付费技能空 when
 * / p9 免费兜底 declareEnd。
 */
function stateMachinePlan(): GamePlanV1 {
  return plan([
    { priority: 1, when: [{ field: "plan.flag.open", op: "==", value: false }], then: { action_case: "useSkill", skill_def_id: 14072 }, reason: "shared opener", sets: ["open"] },
    { priority: 2, when: [{ field: "hand.hasCard.322012", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 322012 }, reason: "hold liusu", sets: ["liu", "locked"] },
    { priority: 3, when: [{ field: "self.active.defId", op: "==", value: 1407 }], then: { action_case: "useSkill", skill_def_id: 14073 }, reason: "raiden burst", sets: ["burst"] },
    { priority: 4, when: [{ field: "self.active.defId", op: "==", value: 1107 }], then: { action_case: "useSkill", skill_def_id: 11073 }, reason: "shenhe burst", sets: ["burst"] },
    { priority: 5, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11043 }, reason: "chongyun burst" },
    { priority: 6, when: [{ field: "dice.total", op: ">=", value: 5 }, { field: "dice.electro+omni", op: ">=", value: 3 }, { field: "hand.hasCard.333002", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 333002 }, reason: "reserve dice for burst" },
    { priority: 7, when: [{ field: "plan.flag.burst", op: "==", value: true }, { field: "self.characters.1104.alive", op: "==", value: true }], then: { action_case: "switchActive", target: 1104 }, reason: "hand off after first burst" },
    { priority: 8, when: [], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "normal attack to keep charging" },
    { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "end" },
  ])
}

/** 合成卡面表：333002 / 322012 = 2 费（⇒ p6 的 `dice.total >= 5` 是 over，不是 under） */
const V3_CTX: PlanLintContext = {
  cardFace: stubTable([
    stubDef({ defId: 333002, kind: "card", costs: [{ element: "void", count: 2 }] }),
    stubDef({ defId: 322012, kind: "card", costs: [{ element: "void", count: 2 }] }),
  ]),
}

const P = stateMachinePlan()
const OFF = lintPlan(P, V3_CTX)
const ON = lintPlan(P, V3_CTX, { evolutionV3: true })

describe("⑰ 关闭路径：不写 advisory 键（逐字节不变）", () => {
  it("缺省与显式 false 都不带 advisory/advisoryReason，且输出逐字节相同", () => {
    for (const f of OFF) {
      expect("advisory" in f).toBe(false)
      expect("advisoryReason" in f).toBe(false)
    }
    expect(JSON.stringify(lintPlan(P, V3_CTX, { evolutionV3: false }))).toBe(JSON.stringify(OFF))
    expect(JSON.stringify(lintPlan(P, V3_CTX, { evolutionV3: undefined }))).toBe(JSON.stringify(OFF))
  })

  it("关闭时没有任何 finding 被判成统计类；分桶全 0", () => {
    expect(splitLintFindings(OFF).advisory).toHaveLength(0)
    expect(splitLintFindings(OFF).blocking).toHaveLength(OFF.length)
    expect(lintAdvisoryCounts(OFF).every((c) => c.count === 0)).toBe(true)
    expect(lintAdvisoryCounts(OFF).map((c) => c.reason)).toEqual([...PLAN_LINT_ADVISORY_REASONS])
  })

  it("关闭时 lintIssueLines 的 includeAdvisory 开关是恒等（无标记可过滤）", () => {
    expect(lintIssueLines(OFF)).toEqual(lintIssueLines(OFF, LINT_ISSUE_MAX, { includeAdvisory: true }))
  })

  it("关闭时 P2 克隆键与旧口径一致（同一族含 sets 差异的成员）", () => {
    const familyOf = OFF.filter((f) => f.message.includes("clone family"))
    expect(familyOf).toHaveLength(1)
    // p3/p4（sets:["burst"]）与 p5（无 sets）并族 ⇒ 文案里三条 ruleRef 都在
    expect(familyOf[0].message).toContain("global:3")
    expect(familyOf[0].message).toContain("global:5")
    // cloneKeyOf 缺省不带 flags 片段
    expect(cloneKeyOf(P.rules[2])).not.toContain("flags")
    expect(cloneKeyOf(P.rules[2])).toBe(cloneKeyOf(P.rules[4]))
  })
})

describe("⑰ 打开路径：七类带 advisoryReason，真实错误不带", () => {
  const byReason = (reason: string) => ON.filter((f) => f.advisoryReason === reason)

  it("① flag-latch：`sets` 只写不复位（⑥f）", () => {
    const latch = byReason("flag-latch")
    expect(latch.length).toBeGreaterThan(0)
    expect(latch.every((f) => f.kind === "sequence" && f.message.includes("latched true but never reset"))).toBe(true)
    // 每条都仍然完整（统计/留痕需要 path 与文案）
    for (const f of latch) expect(f.path).toMatch(/^global:\d+$/)
  })

  it("② double-dice-gate：同规则 ≥2 个 dice 闸（P4b）", () => {
    const dd = byReason("double-dice-gate")
    expect(dd).toHaveLength(1)
    expect(dd[0].kind).toBe("repetition")
    expect(dd[0].message).toContain("two or more dice gates")
    expect(dd[0].path).toBe("global:6")
  })

  it("③ cost-over：闸高于卡面费（④ over），under 不受影响", () => {
    const over = byReason("cost-over")
    expect(over.length).toBeGreaterThan(0)
    expect(over.every((f) => f.kind === "card-face" && f.message.includes("above the card cost"))).toBe(true)
    // under 是真实死规则：闸低于卡面费 ⇒ 仍 blocking、仍带 `suspected cost mistake`
    const underPlan = plan([
      { priority: 1, when: [{ field: "dice.total", op: ">=", value: 1 }], then: { action_case: "playCard", card_def_id: 333002 }, reason: "cheap gate" },
    ])
    const under = lintPlan(underPlan, V3_CTX, { evolutionV3: true }).filter((f) => f.kind === "card-face")
    expect(under.length).toBeGreaterThan(0)
    expect(under.every((f) => f.advisory !== true && f.message.includes("suspected cost mistake"))).toBe(true)
  })

  it("④ paid-skill-empty-when：空 when 付费动作 + 后续 declareEnd（①b 与 ① 两处）", () => {
    const paid = byReason("paid-skill-empty-when")
    expect(paid.length).toBeGreaterThan(0)
    expect(paid.every((f) => f.kind === "chain")).toBe(true)
    // ①b 的恒真闸文案 + ① 的"双恒真对"文案各至少一条
    expect(paid.some((f) => f.message.includes("tautological gate"))).toBe(true)
    expect(paid.some((f) => f.message.includes("always-true for both"))).toBe(true)
    // 空 when 但**免费**动作（直接 declareEnd）不降级：它是链尾兜底，①b 原本就不报；
    // 这里用「空 when 的付费牌 + 其后无 declareEnd」反例钉住判据边界
    const noEndPlan = plan([
      { priority: 1, when: [], then: { action_case: "playCard", card_def_id: 333002 }, reason: "always play the card" },
      { priority: 2, when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "attack later" },
    ])
    const noEnd = lintPlan(noEndPlan, V3_CTX, { evolutionV3: true }).filter((f) => f.message.includes("tautological gate"))
    expect(noEnd.length).toBeGreaterThan(0)
    expect(noEnd.every((f) => f.advisory !== true)).toBe(true)
  })

  it("⑤ clone-family / ⑥ id-redundancy（P2 / P3 两个变体都降级）", () => {
    expect(byReason("clone-family").every((f) => f.message.includes("clone family"))).toBe(true)
    expect(byReason("clone-family").length).toBeGreaterThan(0)
    const idRed = byReason("id-redundancy")
    expect(idRed.length).toBeGreaterThan(0)
    // P3 两个变体：skill_def_id 钉死持有者 / card_def_id 钉死卡
    expect(idRed.every((f) =>
      f.message.includes("self.active.defId == X")
      || f.message.includes("repeat hand.hasCard.X == true"))).toBe(true)
    expect(idRed.some((f) => f.message.includes("self.active.defId == X"))).toBe(true)
    expect(idRed.some((f) => f.message.includes("repeat hand.hasCard.X == true"))).toBe(true)
  })

  it("⑦ switch-hp-floor：交棒换人缺 HP 下限（reachability）", () => {
    const sw = byReason("switch-hp-floor")
    expect(sw).toHaveLength(1)
    expect(sw[0].kind).toBe("reachability")
    expect(sw[0].message).toContain("without an HP floor")
  })

  it("每个 advisory 都带 kind/path/message，原因在封闭枚举内；非恒真遮蔽等真实错误不带", () => {
    const advisory = ON.filter((f) => f.advisory === true)
    expect(advisory.length).toBeGreaterThan(0)
    for (const f of advisory) {
      expect(isAdvisoryLintFinding(f)).toBe(true)
      expect(PLAN_LINT_ADVISORY_REASONS).toContain(f.advisoryReason!)
      expect(f.kind.length).toBeGreaterThan(0)
      expect(f.path.length).toBeGreaterThan(0)
      expect(f.message.length).toBeGreaterThan(0)
    }
    // 真矛盾（同字段 == 冲突）仍 blocking
    const contradiction = plan([
      { priority: 1, when: [{ field: "self.active.hp", op: "==", value: 3 }, { field: "self.active.hp", op: "==", value: 5 }], then: { action_case: "declareEnd" }, reason: "dead" },
    ])
    const found = lintPlan(contradiction, V3_CTX, { evolutionV3: true })
    expect(found.some((f) => f.kind === "contradiction" && f.advisory !== true)).toBe(true)
  })

  it("打开不改变非 P2 类 finding 的 path/message（advisory 键是唯一差异）", () => {
    const stripped = ON.map(({ advisory: _a, advisoryReason: _r, ...rest }) => rest.kind + "|" + rest.path + "|" + rest.message)
    for (const f of OFF) {
      const key = f.kind + "|" + f.path + "|" + f.message
      if (key.includes("clone family")) continue // P2 家族划分在打开时改变（sets/setsTurn 进键）
      expect(stripped).toContain(key)
    }
  })
})

describe("⑰⑧ skill-priority-pair：同 when 的不同技能阶梯（正例）", () => {
  /** 重云 1104 的 Q(11043) / E(11042)：共用 when，先 Q 后 E 的优先级阶梯 */
  function ladderPlan(into: Record<string, unknown> = {}): GamePlanV1 {
    return plan([
      { priority: 9, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11043 }, reason: "burst when chargeable", ...into },
      { priority: 13, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11042 }, reason: "elemental skill otherwise" },
    ] as DecisionRuleV1[])
  }

  /** 只看 ① 的链级 finding（P2/P3 的 repetition 类是另一回事，同样 advisory 但另有判据） */
  const chainOnly = (findings: PlanLintFinding[]) => findings.filter((f) => f.kind === "chain")

  it("关闭：链级 finding 仍是 blocking（文案不变）", () => {
    const off = chainOnly(lintPlan(ladderPlan(), V3_CTX))
    expect(off).toHaveLength(1)
    expect(off[0].message).toContain("when is identical to")
    expect(off[0].advisory).toBeUndefined()
    expect(shouldFeedBackLint(off, 0, 2)).toBe(true)
    expect(lintIssueLines(off)).toHaveLength(1)
  })

  it("打开：同一条链级 finding 只加 advisory 标记（path/message 逐字节不变）", () => {
    const off = chainOnly(lintPlan(ladderPlan(), V3_CTX))
    const on = chainOnly(lintPlan(ladderPlan(), V3_CTX, { evolutionV3: true }))
    expect(on).toHaveLength(1)
    expect(on[0].path).toBe(off[0].path)
    expect(on[0].message).toBe(off[0].message)
    expect(on[0].advisory).toBe(true)
    expect(on[0].advisoryReason).toBe("skill-priority-pair")
    expect(isAdvisoryLintFinding(on[0])).toBe(true)
    // 只记统计 ⇒ 不回注、不消耗 --repair
    expect(lintIssueLines(on)).toEqual([])
    expect(shouldFeedBackLint(on, 0, 2)).toBe(false)
    expect(lintAdvisoryCounts(on).find((c) => c.reason === "skill-priority-pair")?.count).toBe(1)
  })

  it("多条同 when 的同角色技能：每一对阶梯都降级（仍各自独立成条）", () => {
    // NA(11041)/E(11042)/Q(11043) 三条共用 when（priority 10/20/30）
    const three = plan([
      { priority: 10, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11041 }, reason: "na" },
      { priority: 20, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11042 }, reason: "e" },
      { priority: 30, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11043 }, reason: "q" },
    ])
    const off = chainOnly(lintPlan(three, V3_CTX))
    const on = chainOnly(lintPlan(three, V3_CTX, { evolutionV3: true }))
    // 3 条同 when ⇒ 3 个配对（两两），每一对都是同角色不同技能的阶梯
    expect(off).toHaveLength(3)
    expect(on.filter((f) => f.advisoryReason === "skill-priority-pair")).toHaveLength(3)
    expect(on.every((f) => f.advisory === true)).toBe(true)
  })
})

describe("⑰⑧ 负例：真重复 / 真遮蔽 / 非同一持有者一律仍回注（避免一刀切）", () => {
  const reasonsOf = (findings: PlanLintFinding[]) => findings.map((f) => f.advisoryReason)

  it("同 when + **同 then**（真重复）⇒ 打开也不降级", () => {
    const dup = plan([
      { priority: 1, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11043 }, reason: "a" },
      { priority: 2, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11043 }, reason: "b" },
    ])
    const on = lintPlan(dup, V3_CTX, { evolutionV3: true }).filter((f) => f.kind === "chain")
    expect(on.length).toBeGreaterThan(0)
    expect(on.every((f) => f.advisory !== true)).toBe(true)
    expect(reasonsOf(on).every((r) => r === undefined)).toBe(true)
    expect(shouldFeedBackLint(on, 0, 2)).toBe(true)
  })

  it("同 when + 不同 skill_def_id 但**跨角色**（持有者不同）⇒ 仍回注", () => {
    // 14073 = 雷神 Q、11073 = 申鹤 Q：floor/10 不同 ⇒ 不是同一角色的阶梯
    const crossOwner = plan([
      { priority: 1, when: [{ field: "self.active.defId", op: "==", value: 1407 }], then: { action_case: "useSkill", skill_def_id: 14073 }, reason: "raiden q" },
      { priority: 2, when: [{ field: "self.active.defId", op: "==", value: 1407 }], then: { action_case: "useSkill", skill_def_id: 11073 }, reason: "shenhe q on wrong owner" },
    ])
    const on = lintPlan(crossOwner, V3_CTX, { evolutionV3: true }).filter((f) => f.kind === "chain")
    expect(on.length).toBeGreaterThan(0)
    expect(on.every((f) => f.advisory !== true)).toBe(true)
    expect(shouldFeedBackLint(on, 0, 2)).toBe(true)
  })

  it("**真子集**（条件不同）的不同技能对 ⇒ 仍回注（不属「同 when」）", () => {
    const subset = plan([
      { priority: 1, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_def_id: 11043 }, reason: "q" },
      { priority: 2, when: [{ field: "self.active.defId", op: "==", value: 1104 }, { field: "round", op: ">=", value: 2 }], then: { action_case: "useSkill", skill_def_id: 11042 }, reason: "e later" },
    ])
    const on = lintPlan(subset, V3_CTX, { evolutionV3: true }).filter((f) => f.kind === "chain")
    expect(on.length).toBeGreaterThan(0)
    expect(on.every((f) => f.advisory !== true)).toBe(true)
    expect(shouldFeedBackLint(on, 0, 2)).toBe(true)
  })

  it("同 when 但只写 **skill_type**（无显式 skill_def_id）⇒ 仍回注", () => {
    const typed = plan([
      { priority: 1, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "burst" },
      { priority: 2, when: [{ field: "self.active.defId", op: "==", value: 1104 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "e" },
    ])
    const on = lintPlan(typed, V3_CTX, { evolutionV3: true }).filter((f) => f.kind === "chain")
    expect(on.length).toBeGreaterThan(0)
    expect(on.every((f) => f.advisory !== true)).toBe(true)
  })

  it("同 when 的**不同卡**（playCard）⇒ 仍回注（卡的可支付性差异另判）", () => {
    const cards = plan([
      { priority: 1, when: [{ field: "hand.count", op: ">=", value: 2 }], then: { action_case: "playCard", card_def_id: 333002 }, reason: "card a" },
      { priority: 2, when: [{ field: "hand.count", op: ">=", value: 2 }], then: { action_case: "playCard", card_def_id: 322012 }, reason: "card b" },
    ])
    const on = lintPlan(cards, V3_CTX, { evolutionV3: true }).filter((f) => f.kind === "chain")
    expect(on.length).toBeGreaterThan(0)
    expect(on.every((f) => f.advisory !== true)).toBe(true)
  })

  it("空 when 的两个不同技能（无 declareEnd）⇒ 仍回注（⑰④ 只收 declareEnd 形态）", () => {
    const emptyWhen = plan([
      { priority: 1, when: [], then: { action_case: "useSkill", skill_def_id: 11043 }, reason: "q" },
      { priority: 2, when: [], then: { action_case: "useSkill", skill_def_id: 11042 }, reason: "e" },
    ])
    const on = lintPlan(emptyWhen, V3_CTX, { evolutionV3: true }).filter((f) => f.kind === "chain")
    // ① 的「双恒真对」与 ①b 的恒真闸都仍在 ⇒ 无 declareEnd 时不降级
    expect(on.some((f) => f.message.includes("always-true for both"))).toBe(true)
    expect(on.some((f) => f.message.includes("tautological gate"))).toBe(true)
    expect(on.every((f) => f.advisory !== true)).toBe(true)
    expect(shouldFeedBackLint(on, 0, 2)).toBe(true)
  })
})

describe("⑰ 打开路径：P2 克隆键纳入 sets/setsTurn", () => {
  it("cloneKeyOf 的 flagWrites 开关把 sets/setsTurn 并进键", () => {
    const withSets = cloneKeyOf(P.rules[2], { flagWrites: true })
    const withoutSets = cloneKeyOf(P.rules[4], { flagWrites: true })
    expect(withSets).toContain("flags burst/-")
    expect(withoutSets).toContain("flags -/-")
    expect(withSets).not.toBe(withoutSets)
    // 缺省口径：两者同键（旧行为）
    expect(cloneKeyOf(P.rules[2])).toBe(cloneKeyOf(P.rules[4]))
  })

  it("collectPlanPatternStats 的 cloneKeyFlagWrites 让 p5 脱离 p3/p4 家族", () => {
    const legacy = collectPlanPatternStats(P).cloneFamilies.top[0].ruleRefs
    expect(legacy).toEqual(["global:3", "global:4", "global:5"])
    const v3 = collectPlanPatternStats(P, undefined, { cloneKeyFlagWrites: true }).cloneFamilies.top
    expect(v3.some((f) => f.ruleRefs.includes("global:5"))).toBe(false)
    expect(v3.some((f) => f.ruleRefs.length === 2 && f.ruleRefs.includes("global:3"))).toBe(true)
  })

  it("issuePatterns 关闭时不写 pattern 键（关闭 JSON 逐字节不变）", () => {
    for (const issue of collectPlanPatternStats(P).issues) expect("pattern" in issue).toBe(false)
    for (const issue of collectPlanPatternStats(P, undefined, { issuePatterns: true }).issues) {
      expect(["P1", "P1b", "P2", "P3", "P4a", "P4b", "P5"]).toContain(issue.pattern!)
    }
  })
})

describe("⑰ 打开路径：回注闸与回注行", () => {
  it("shouldFeedBackLint 只看 blocking（advisory 不消耗 --repair）", () => {
    const advisoryOnly = ON.filter((f) => f.advisory === true)
    expect(advisoryOnly.length).toBeGreaterThan(0)
    expect(shouldFeedBackLint(advisoryOnly, 0, 3)).toBe(false)
    expect(shouldFeedBackLint(ON, 0, 3)).toBe(true)
    expect(shouldFeedBackLint(ON, 3, 3)).toBe(false)
  })

  it("全为 advisory 的树在打开时不再触发重试（合成最小树）", () => {
    // 只有「路线锁」一类风格观测，且**读侧存在**（否则会同时命中 dead-end，
    // 那是真冗余、仍 blocking）——于是全树只剩 latch 一条 advisory。
    const onlyAdvisory = plan([
      { priority: 1, when: [{ field: "round", op: "==", value: 1 }], then: { action_case: "declareEnd" }, reason: "mark opener used", sets: ["opened"] },
      { priority: 2, when: [{ field: "plan.flag.opened", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "act after the opener" },
    ])
    const findings = lintPlan(onlyAdvisory, V3_CTX, { evolutionV3: true })
    expect(findings.length).toBeGreaterThan(0)
    expect(findings.every((f) => f.advisory === true)).toBe(true)
    expect(findings.every((f) => f.advisoryReason === "flag-latch")).toBe(true)
    expect(shouldFeedBackLint(findings, 0, 2)).toBe(false)
    expect(lintIssueLines(findings)).toEqual([])
    // 关闭时同一条 finding 仍会回注（旧行为）
    const legacy = lintPlan(onlyAdvisory, V3_CTX)
    expect(shouldFeedBackLint(legacy, 0, 2)).toBe(true)
  })

  it("lintIssueLines 缺省过滤 advisory；includeAdvisory 取完整明细；先过滤再截断", () => {
    const lines = lintIssueLines(ON)
    const all = lintIssueLines(ON, LINT_ISSUE_MAX, { includeAdvisory: true })
    expect(lines.length).toBe(splitLintFindings(ON).blocking.length)
    expect(all.length).toBe(ON.length)
    expect(lines.length).toBeLessThan(all.length)
    const blockingCount = splitLintFindings(ON).blocking.length
    expect(lintIssueLines(ON, 1)).toHaveLength(Math.min(1, blockingCount))
    // 行形态不变：`<path> <message>`，英文
    for (const l of all) {
      expect(l).toMatch(/^\S+ /)
      expect(l).not.toMatch(/[\u4e00-\u9fff]/)
    }
  })

  it("lintAdvisoryCounts 固定枚举次序、零计数保留、合计 = advisory 条数", () => {
    const counts = lintAdvisoryCounts(ON)
    expect(counts.map((c) => c.reason)).toEqual([...PLAN_LINT_ADVISORY_REASONS])
    expect(counts.reduce((s, c) => s + c.count, 0)).toBe(ON.filter((f) => f.advisory === true).length)
    expect(counts.every((c) => c.count >= 0)).toBe(true)
  })
})

describe("r7 advisory 回归：play-timing 与 over-constrained when", () => {
  const r7Shape = plan([
    { priority: 1, when: [], then: { action_case: "playCard", card_def_id: 333003 }, reason: "event card without timing gate" },
    { priority: 2, when: [
      { field: "self.active.hp", op: ">=", value: 1 },
      { field: "dice.total", op: ">=", value: 1 },
      { field: "hand.count", op: ">=", value: 1 },
      { field: "round", op: ">=", value: 1 },
      { field: "opponent.declaredEnd", op: "==", value: false },
      { field: "self.aliveCount", op: ">=", value: 1 },
      { field: "self.active.defId", op: "==", value: 1104 },
    ], then: { action_case: "declareEnd" }, reason: "seven conjuncts" },
  ])
  const ctx: PlanLintContext = {
    cardFace: stubTable([stubDef({ defId: 333003, kind: "card" })]),
    cardKindOf: (defId) => defId === 333003 ? "eventCard" : null,
  }

  it("evolutionV3 下所有明确声明不阻断的文案都带 advisory，非 V3 对象不变", () => {
    const on = lintPlan(r7Shape, ctx, { evolutionV3: true })
    const event = on.find((finding) => finding.message.includes("event card rule without timing gate"))
    const constrained = on.find((finding) => finding.message.includes("over-constrained when"))
    expect(event).toMatchObject({ kind: "play-timing", advisory: true })
    expect(constrained).toMatchObject({ advisory: true })
    expect(on.filter((finding) => finding.message.includes("advisory lint, it never blocks the plan")).every((finding) => finding.advisory === true)).toBe(true)
    expect(splitLintFindings([event!, constrained!]).blocking).toEqual([])
    const off = lintPlan(r7Shape, ctx)
    expect(off.filter((finding) => finding.message.includes("advisory lint, it never blocks the plan")).every((finding) => finding.advisory === undefined)).toBe(true)
  })
})

// ── 真实样例（人工双轴状态机 liusu general.r0.json）────────────────────────
//
// 只读、不写；文件缺失则整块跳过（与其他 pattern-stats 冒烟测试同口径）。
const LIUSU = "output/leihe-viewer-compatible/position/plans/ours/liusu/general.r0.json"

describe.skipIf(!existsSync(LIUSU))("⑰ 真实样例：liusu 双轴状态机", () => {
  const raw = JSON.parse(readFileSync(LIUSU, "utf-8")) as GamePlanV1
  const ctx: PlanLintContext = { cardFace: buildCardFaceTable() }
  const off = lintPlan(raw, ctx)
  const on = lintPlan(raw, ctx, { evolutionV3: true })

  it("关闭：16 条 finding，全部不带 advisory（与改动前读数一致）", () => {
    expect(off.map((f) => f.kind)).toEqual([
      "chain", "chain", "chain", "card-face",
      "repetition", "repetition", "repetition", "repetition",
      "sequence", "sequence", "sequence", "sequence", "sequence", "sequence", "sequence",
      "reachability",
    ])
    expect(off.every((f) => f.advisory === undefined)).toBe(true)
  })

  it("打开：七类命中，锁 7 条（七个路线旗标）", () => {
    const byReason = (r: string) => on.filter((f) => f.advisoryReason === r)
    expect(byReason("flag-latch")).toHaveLength(7)
    expect(byReason("double-dice-gate")).toHaveLength(1)
    expect(byReason("cost-over")).toHaveLength(1)
    expect(byReason("paid-skill-empty-when")).toHaveLength(2)
    expect(byReason("clone-family")).toHaveLength(2)
    expect(byReason("id-redundancy")).toHaveLength(2)
    expect(byReason("switch-hp-floor")).toHaveLength(1)
    // ⑧ 同 when 但不同 skill_def_id 的重云 Q/E 阶梯
    expect(byReason("skill-priority-pair")).toHaveLength(1)
  })

  it("打开：0 blocking（旧 16 条 + P2 分裂 1 条全部为统计项），回注行归零", () => {
    const { blocking, advisory } = splitLintFindings(on)
    expect(blocking).toHaveLength(0)
    expect(advisory).toHaveLength(on.length)
    expect(on).toHaveLength(17)
    // 关闭时那唯一残留的 chain finding（rules[12] ≡ rules[8] 的 when）在 V3 下成为技能阶梯
    const ladder = on.filter((f) => f.advisoryReason === "skill-priority-pair")
    expect(ladder).toHaveLength(1)
    expect(ladder[0].kind).toBe("chain")
    expect(ladder[0].path).toBe("rules[12]")
    expect(ladder[0].message).toContain("when is identical to rules[8]")
    // 关闭路径读数不变：16 条 finding / 16 条回注行
    expect(off).toHaveLength(16)
    expect(lintIssueLines(off)).toHaveLength(16)
    // 打开后不再有任何回注行、也不再触发 --repair
    expect(lintIssueLines(on)).toEqual([])
    expect(shouldFeedBackLint(on, 0, 2)).toBe(false)
  })

  it("P2：sets:[\"burst\"] 的雷神/申鹤爆发不再与不置位的重云爆发并族", () => {
    // 关闭：4 员家族（global:7/8/9/13）⇒ 打开：两族各 2 条（7/8 带 burst、9/13 不带）
    const legacy = collectPlanPatternStats(raw).cloneFamilies
    expect(legacy.maxSize).toBe(4)
    expect(legacy.top[0].ruleRefs).toEqual(["global:7", "global:8", "global:9", "global:13"])
    const v3 = collectPlanPatternStats(raw, undefined, { cloneKeyFlagWrites: true }).cloneFamilies
    expect(v3.maxSize).toBe(2)
    expect(v3.count).toBe(2)
    const withBurst = v3.top.find((f) => f.ruleRefs.includes("global:7"))!.ruleRefs
    const withoutBurst = v3.top.find((f) => f.ruleRefs.includes("global:9"))!.ruleRefs
    expect(withBurst).toEqual(["global:7", "global:8"])
    expect(withoutBurst).toEqual(["global:9", "global:13"])
  })
})
