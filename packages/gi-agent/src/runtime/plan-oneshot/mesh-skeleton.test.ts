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
 * mesh-skeleton 推导器单测。
 *
 * 分两段：① **合成卡面表**的 R1–R5 正例/反例（每规则各一条"点火"与"不点火"，
 * 事实锚定不依赖真实数据漂移）；② 真实 @gi-tcg/data 数据源上的验收组
 * （验收 ① 的 4 副牌：≥3 意图、≥1 边、合成 V2 计划 validateGamePlan 全绿）。
 */

import { describe, expect, it } from "vitest"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { CardFaceDef, CardFaceTable } from "./card-face-table.js"
import { buildCardFaceTable, cardFaceEffectOf } from "./card-face-table.js"
import { cardCountMapOf, isKnownPlanField } from "./fields.js"
import type { GamePlanV2 } from "./game-plan-v2.js"
import { deriveMeshSkeleton, meshSkeletonToPlanIntents, type MeshSkeletonInput, type MeshSkeletonOutput } from "./mesh-skeleton.js"
import { validateGamePlan } from "./validate.js"

// ── 合成卡面表（接口层构造，测试不依赖数据源）────────────────────────────

function def(partial: Partial<CardFaceDef> & { defId: number; kind: CardFaceDef["kind"] }): CardFaceDef {
  return { sourceFile: "test.ts", costs: [], damage: [], heal: [], dynamic: false, skillIds: [], creates: [], tags: [], summonHandles: [], ...partial }
}

function fakeTable(defs: readonly CardFaceDef[]): CardFaceTable {
  const byId = new Map(defs.map((d) => [d.defId, d]))
  const get = (defId: number): CardFaceDef | undefined => byId.get(defId)
  return {
    gameVersion: "v4.8.0",
    size: defs.length,
    get,
    skillsOf: (charDefId) => (get(charDefId)?.skillIds ?? []).map((id) => byId.get(id)).filter((d): d is CardFaceDef => d !== undefined),
    skillOfType: (charDefId, skillType) =>
      (get(charDefId)?.skillIds ?? []).map((id) => byId.get(id)).find((d) => d?.skillType === skillType),
    baseDamageOf: (defId) => {
      const d = get(defId)
      if (!d || d.dynamic) return undefined
      return d.damage[0]
    },
    effectOf: (defId) => {
      const d = get(defId)
      return d ? cardFaceEffectOf(d) : undefined
    },
  }
}

/** 一个最小可用的角色定义：normal + elemental + burst（burst 带 energy 费用） */
function character(
  charDefId: number,
  element: string,
  opts: { health?: number; energy?: number; burstEnergy?: number; burstDamage?: number; elementalDamage?: number; dynamicBurst?: boolean } = {},
): CardFaceDef[] {
  const base = charDefId * 10
  const burstDamage = opts.burstDamage ?? 3
  return [
    def({
      defId: charDefId,
      kind: "character",
      health: opts.health ?? 10,
      energy: opts.energy ?? 2,
      skillIds: [base + 1, base + 2, base + 3],
    }),
    def({ defId: base + 1, kind: "skill", skillType: "normal", damage: [{ type: "Physical", value: 2 }] }),
    def({
      defId: base + 2,
      kind: "skill",
      skillType: "elemental",
      damage: opts.elementalDamage === undefined ? [{ type: element, value: 2 }] : [{ type: element, value: opts.elementalDamage }],
    }),
    def({
      defId: base + 3,
      kind: "skill",
      skillType: "burst",
      costs: [{ element: "energy", count: opts.burstEnergy ?? 2 }],
      damage: opts.dynamicBurst === true ? [] : [{ type: element, value: burstDamage }],
      dynamic: opts.dynamicBurst === true,
    }),
  ]
}

function skeleton(over: Partial<MeshSkeletonInput> & { table: CardFaceTable; characterDefIds: number[] }): MeshSkeletonOutput {
  return deriveMeshSkeleton({
    deckCode: "TESTDECKCODE000000000000000000000000000000000000000000",
    opponent: { kind: "mirror" },
    deckCounts: new Map(),
    ...over,
  })
}

function intentIds(out: MeshSkeletonOutput): string[] {
  return out.intents.map((i) => i.id)
}

// ── ① 合成表：R1–R5 各一点火/一不点火 ───────────────────────────────────

describe("R1 充能坡道（setup → burst）", () => {
  const charDefs = character(1001, "Pyro")
  const rampCard = def({ defId: 5001, kind: "card", costs: [{ element: "energy", count: 1 }] })

  it("点火（文档形态）：牌组有 ≥2 张带 energy 费用的卡 ⇒ setup_<card> + burst_<char> + 充能满边", () => {
    const out = skeleton({
      table: fakeTable([...charDefs, rampCard]),
      characterDefIds: [1001],
      deckCounts: new Map([[5001, 2]]),
    })
    expect(intentIds(out)).toContain("setup_5001")
    expect(intentIds(out)).toContain("burst_1001")
    const setup = out.intents.find((i) => i.id === "setup_5001")!
    expect(setup.kind).toBe("setup")
    expect(setup.entry_when).toEqual([{ field: "hand.hasCard.5001", op: "==", value: true }])
    expect(setup.horizon).toEqual({ max: 2 })
    expect(setup.suggestedRules[0]?.then).toEqual({ action_case: "playCard", card_def_id: 5001 })
    expect(setup.evidence).toEqual({ source: "skeleton", confidence: 0.9 })
    expect(setup.rationale).toContain("5001")
    const burst = out.intents.find((i) => i.id === "burst_1001")!
    expect(burst.entry_when).toEqual([
      { field: "self.active.defId", op: "==", value: 1001 },
      { field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" },
    ])
    expect(burst.suggestedRules[0]?.then.skill_def_id).toBe(10013)
    expect(out.edges).toContainEqual({
      from: "setup_5001",
      to: "burst_1001",
      priority: 100,
      condition: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }],
    })
  })

  it("退化形态：无 energy 费用卡 ⇒ 逐角色充能窗 + notes 显式说明该退化", () => {
    const out = skeleton({
      table: fakeTable([...charDefs, def({ defId: 5002, kind: "card", costs: [{ element: "same", count: 3 }] })]),
      characterDefIds: [1001],
      deckCounts: new Map([[5002, 2]]),
    })
    expect(intentIds(out)).toContain("setup_1001")
    expect(intentIds(out)).toContain("burst_1001")
    expect(out.notes.some((n) => n.includes("no deck card carries an energy cost"))).toBe(true)
    const setup = out.intents.find((i) => i.id === "setup_1001")!
    expect(setup.entry_when).toEqual([
      { field: "self.active.defId", op: "==", value: 1001 },
      { field: "self.active.energy", op: "<", value: "$self.active.maxEnergy" },
    ])
    expect(out.edges.some((e) => e.from === "setup_1001" && e.to === "burst_1001")).toBe(true)
  })

  it("不点火：角色无 burst 技能（或 energy 缺档）⇒ 无 R1 意图 + note", () => {
    const noBurst = [
      def({ defId: 1001, kind: "character", health: 10, energy: 2, skillIds: [10011] }),
      def({ defId: 10011, kind: "skill", skillType: "normal", damage: [{ type: "Physical", value: 2 }] }),
    ]
    const out = skeleton({ table: fakeTable(noBurst), characterDefIds: [1001] })
    expect(intentIds(out).filter((id) => id.startsWith("burst_") || id.startsWith("setup_"))).toEqual([])
    expect(out.notes.some((n) => n.includes("R1 energy ramp not proposed"))).toBe(true)
  })

  it("dynamic burst：不产 damage_min，并落 notes", () => {
    const out = skeleton({
      table: fakeTable(character(1001, "Pyro", { dynamicBurst: true })),
      characterDefIds: [1001],
    })
    const burst = out.intents.find((i) => i.id === "burst_1001")!
    expect(burst.suggestedRules[0]?.then.damage_min).toBeUndefined()
    expect(out.notes.some((n) => n.includes("burst 10013 has no literal base damage"))).toBe(true)
  })

  it("充能步不得挂上界当 damage_min：条件段保底 0 ⇒ 不写 damage_min（审计：ramp 不应因 damage_min=1 拒正常首E）", () => {
    // 迪希雅 13092 的形态：元素战技只有一段 1 点火伤，但它被链级 `.if(领域已存在)` 守卫
    // ⇒ damageGuaranteed = 0。旧口径把这段当保底给 `damage_min: 1`，而引擎按
    // `previewDamageVsOpponent < damage_min` 判动作不合格 ⇒ **正常的首 E 被自己的规则拒掉**。
    const table = fakeTable([
      def({ defId: 3001, kind: "character", health: 10, energy: 2, skillIds: [30011, 30013] }),
      def({
        defId: 30011,
        kind: "skill",
        skillType: "elemental",
        costs: [{ element: "pyro", count: 3 }],
        damage: [{ type: "pyro", value: 1 }],
        damageGuaranteed: 0,
      }),
      def({ defId: 30013, kind: "skill", skillType: "burst", costs: [{ element: "energy", count: 2 }], damage: [{ type: "pyro", value: 3 }] }),
    ])
    const out = skeleton({ table, characterDefIds: [3001] })
    const setup = out.intents.find((i) => i.id === "setup_3001")!
    const rampRule = setup.suggestedRules.find((r) => r.then.skill_def_id === 30011)!
    expect(rampRule).toBeDefined()
    // 关键断言：不写 damage_min（不是 1、也不是任何上界）
    expect(rampRule.then).not.toHaveProperty("damage_min")
    // 且 reason 明确解释了「这一步是为了能量，不是为了伤害」
    expect(rampRule.reason).toContain("no damage_min is asserted")
  })

  it("充能步在**有**保底伤害时仍然写保底值（不是一律不写）", () => {
    // 3 或 2 的一点技能（一斗 16051 的形态）：保底 2 ⇒ charge 步写 damage_min: 2（不是上界 3）
    const table = fakeTable([
      def({ defId: 3001, kind: "character", health: 10, energy: 2, skillIds: [30011, 30013] }),
      def({
        defId: 30011,
        kind: "skill",
        skillType: "elemental",
        costs: [{ element: "geo", count: 3 }],
        damage: [{ type: "geo", value: 3 }, { type: "geo", value: 2 }],
        damageMax: 3,
        damageGuaranteed: 2,
      }),
      def({ defId: 30013, kind: "skill", skillType: "burst", costs: [{ element: "energy", count: 2 }], damage: [{ type: "geo", value: 4 }] }),
    ])
    const out = skeleton({ table, characterDefIds: [3001] })
    const rampRule = out.intents.find((i) => i.id === "setup_3001")!.suggestedRules.find((r) => r.then.skill_def_id === 30011)!
    expect(rampRule.then.damage_min).toBe(2)
    expect(rampRule.reason).toContain("upper 3")
  })
})

describe("R2 附着 → 反应兑现", () => {
  it("点火：两角色的字面元素构成反应对（cryo + hydro = Frozen）", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Cryo"), ...character(1002, "Hydro")]),
      characterDefIds: [1001, 1002],
    })
    const convert = out.intents.find((i) => i.id === "convert_cryo_hydro")
    expect(convert).toBeDefined()
    expect(convert!.kind).toBe("convert")
    expect(convert!.entry_when).toEqual([{ field: "opponent.active.aura", op: "==", value: "cryo" }])
    expect(convert!.rationale).toContain("Frozen")
    expect(convert!.evidence.confidence).toBe(0.8)
    // 出边来自反应角色的充能窗（1002 是 incoming = 反应侧）
    expect(out.edges.some((e) => e.from === "setup_1002" && e.to === "convert_cryo_hydro")).toBe(true)
    // useSkill 先于 switchActive，且 switchActive 带可执行骰子门槛与非致命门控
    expect(convert!.suggestedRules.map((r) => r.then.action_case)).toEqual(["useSkill", "switchActive"])
    const sw = convert!.suggestedRules[1]!
    expect(sw.when).toEqual(expect.arrayContaining([
      { field: "self.active.defId", op: "!=", value: 1002 },
      { field: "dice.total", op: ">=", value: 2 },
      { field: "opp.threat.lethal", op: "==", value: false },
    ]))
    const setup1002 = out.intents.find((i) => i.id === "setup_1002")!
    expect(setup1002.suggestedRules.map((r) => r.then.action_case)).toEqual(["useSkill", "switchActive"])
    expect(setup1002.suggestedRules[1]!.when).toEqual(expect.arrayContaining([
      { field: "dice.total", op: ">=", value: 2 },
      { field: "opp.threat.lethal", op: "==", value: false },
    ]))
  })

  it("显式元素费技能：switchActive 带 dice.<elem>+omni >= cost、dice.total >= cost+1 与非致命门控", () => {
    const out = skeleton({
      table: fakeTable([
        ...character(1001, "Cryo"),
        def({ defId: 1002, kind: "character", health: 10, energy: 2, skillIds: [10021, 10022, 10023] }),
        def({ defId: 10021, kind: "skill", skillType: "normal", damage: [{ type: "Physical", value: 2 }] }),
        def({
          defId: 10022,
          kind: "skill",
          skillType: "elemental",
          costs: [{ element: "hydro", count: 3 }],
          damage: [{ type: "Hydro", value: 3 }],
        }),
        def({ defId: 10023, kind: "skill", skillType: "burst", costs: [{ element: "energy", count: 2 }], damage: [{ type: "Hydro", value: 4 }] }),
      ]),
      characterDefIds: [1001, 1002],
    })
    const convert = out.intents.find((i) => i.id === "convert_cryo_hydro")!
    expect(convert.suggestedRules[1]!.when).toEqual(expect.arrayContaining([
      { field: "self.active.defId", op: "!=", value: 1002 },
      { field: "dice.hydro+omni", op: ">=", value: 3 },
      { field: "dice.total", op: ">=", value: 4 },
      { field: "opp.threat.lethal", op: "==", value: false },
    ]))
  })

  it("不点火：两角色同元素（pyro + pyro）⇒ 无 convert 意图", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro"), ...character(1002, "Pyro")]),
      characterDefIds: [1001, 1002],
    })
    expect(intentIds(out).filter((id) => id.startsWith("convert_"))).toEqual([])
  })

  it("cryo + dendro：无反应但产复合附着窗，entry 用 fields.ts 枚举名 cryo_dendro", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Cryo"), ...character(1002, "Dendro")]),
      characterDefIds: [1001, 1002],
    })
    const convert = out.intents.find((i) => i.id === "convert_cryo_dendro")
    expect(convert).toBeDefined()
    expect(convert!.entry_when).toEqual([{ field: "opponent.active.aura", op: "==", value: "cryo_dendro" }])
    expect(convert!.rationale).toContain("CryoDendro")
    expect(convert!.evidence.confidence).toBe(0.6)
  })

  it("dynamic-only 角色：元素推不出 ⇒ note + 不产涉及它的反应", () => {
    const dyn = [
      def({ defId: 1001, kind: "character", health: 10, energy: 2, skillIds: [10012] }),
      def({ defId: 10012, kind: "skill", skillType: "elemental", damage: [], dynamic: true }),
      ...character(1002, "Cryo"),
    ]
    const out = skeleton({ table: fakeTable(dyn), characterDefIds: [1001, 1002] })
    expect(out.notes.some((n) => n.includes("character 1001: no literal elemental damage"))).toBe(true)
    expect(intentIds(out).filter((id) => id.startsWith("convert_"))).toEqual([])
  })
})

describe("R3 铺场（效果生成 summon/support/attachment ≥2；D-c 修正后的判据）", () => {
  it("点火：效果生成 board 实体的卡 ≥2 ⇒ setup_board（interrupt = lethal）", () => {
    const out = skeleton({
      table: fakeTable([
        ...character(1001, "Pyro"),
        def({ defId: 303211, kind: "card", creates: ["summon"], tags: [], summonHandles: ["Foo"] }),
        def({ defId: 322001, kind: "card", creates: ["support"], tags: ["ally"] }),
      ]),
      characterDefIds: [1001],
      deckCounts: new Map([[303211, 1], [322001, 1]]),
    })
    const board = out.intents.find((i) => i.id === "setup_board")
    expect(board).toBeDefined()
    expect(board!.kind).toBe("setup")
    expect(board!.entry_when).toEqual([{ field: "opp.threat.lethal", op: "==", value: false }, { anyOf: [
      { field: "hand.hasCard.303211", op: "==", value: true }, { field: "hand.hasCard.322001", op: "==", value: true },
    ] }])
    expect(board!.suggestedRules.find((r) => r.then.card_def_id === 322001)?.when).toContainEqual({ field: "self.supports.count", op: "<", value: 4 })
    expect(board!.suggestedRules.find((r) => r.then.card_def_id === 303211)?.when).toEqual([{ field: "hand.hasCard.303211", op: "==", value: true }])
    expect(board!.interrupt_when).toEqual([{ field: "opp.threat.lethal", op: "==", value: true }])
    expect(board!.horizon).toEqual({ max: 3 })
    expect(board!.suggestedRules.map((r) => r.then.card_def_id).sort()).toEqual([303211, 322001])
    expect(board!.suggestedRules.map((r) => r.reason).join(" | ")).toContain("creates support")
    expect(board!.evidence.confidence).toBe(0.7)
    // 前提来源必须写进 notes（P2 的 kind 前提已被证伪）
    expect(out.notes.some((n) => n.includes("structurally unreachable"))).toBe(true)
  })

  it("点火（仅 attachment 效果）：.weapon/.artifact 类装备牌也算铺场（D-c：附件可静态发现）", () => {
    const out = skeleton({
      table: fakeTable([
        ...character(1001, "Pyro"),
        def({ defId: 311101, kind: "card", creates: ["attachment"], tags: ["weapon", "sword"] }),
        def({ defId: 312001, kind: "card", creates: ["attachment"], tags: ["artifact"] }),
      ]),
      characterDefIds: [1001],
      deckCounts: new Map([[311101, 2], [312001, 1]]),
    })
    const board = out.intents.find((i) => i.id === "setup_board")
    expect(board).toBeDefined()
    expect(board!.rationale).toContain("311101(attachment x2)")
    for (const r of board!.suggestedRules) expect(r.when).toEqual([{ field: `hand.hasCard.${r.then.card_def_id}`, op: "==", value: true }])
  })

  it("不点火：卡面 kind=summon 但无效果扫描 ⇒ 不再点火（旧前提已废）+ 显式 note", () => {
    // 旧实现读 card-face kind；现在读效果。kind=summon 但 creates 为空 ⇒ 不计入。
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro"), def({ defId: 303211, kind: "summon" })]),
      characterDefIds: [1001],
      deckCounts: new Map([[303211, 2]]),
    })
    expect(intentIds(out)).not.toContain("setup_board")
    expect(out.notes.some((n) => n.includes("R3 board setup not proposed"))).toBe(true)
  })

  it("不点火：全是无效果的行动牌（kind=card）⇒ 无 setup_board + 显式 note（scan 边界写明）", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro"), def({ defId: 322001, kind: "card", costs: [{ element: "same", count: 3 }] })]),
      characterDefIds: [1001],
      deckCounts: new Map([[322001, 2]]),
    })
    expect(intentIds(out)).not.toContain("setup_board")
    const note = out.notes.find((n) => n.includes("R3 board setup not proposed"))
    expect(note).toBeDefined()
    expect(note).toContain("c.attach(")
  })
})

describe("R4 斩杀线", () => {
  it("点火：单动作保底伤害 ≥ 己方最低角色 HP ⇒ convert_kill（entry = 对手 HP ≤ 单动作值）", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro", { health: 4, burstDamage: 5 }), ...character(1002, "Cryo", { health: 6, burstDamage: 3 })]),
      characterDefIds: [1001, 1002],
    })
    const kill = out.intents.find((i) => i.id === "convert_kill")
    expect(kill).toBeDefined()
    // 单动作口径 = max(5, 3) = 5；**不是**全队相加 8（一次行动只有一个角色行动）
    expect(kill!.entry_when).toEqual([{ field: "opponent.active.hp", op: "<=", value: 5 }])
    expect(kill!.horizon).toEqual({ max: 2 })
    expect(kill!.rationale).toContain("1001:10013(5")
    expect(kill!.evidence.confidence).toBe(0.6)
    expect(kill!.suggestedRules[0]?.then).toMatchObject({ action_case: "useSkill", skill_def_id: 10013, damage_min: 5, kills: true })
    expect(kill!.suggestedRules[1]?.then).toEqual({ action_case: "switchActive", target: 1001 })
    expect(kill!.suggestedRules[1]?.when).toEqual(expect.arrayContaining([{ field: "dice.total", op: ">=", value: 2 }]))
    expect(kill!.suggestedRules[1]?.when.some((c) => "field" in c && c.field === "opp.threat.lethal")).toBe(false)
  })

  it("斩杀窗口**不得**用全队总伤（旧口径关键错）：合计过线但单动作不过 ⇒ 不提候选 + 明确说明", () => {
    // 两角色各 3 点保底、最低 HP 5：合计 6 ≥ 5，但单动作 3 < 5。
    // 旧口径会给出「opponent.active.hp <= 6 + kills:true」，那是一次动作做不到的斩杀。
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro", { health: 5, burstDamage: 3 }), ...character(1002, "Cryo", { health: 5, burstDamage: 3 })]),
      characterDefIds: [1001, 1002],
    })
    expect(intentIds(out)).not.toContain("convert_kill")
    // 范围有限的显式说明：点明合计值，并说明为什么不能当斩杀
    const note = out.notes.find((n) => n.includes("team-wide sum") && n.includes("SINGLE-action"))
    expect(note).toBeDefined()
    expect(note).toContain("is 6")
    expect(note).toContain("below the lowest own-character health 5")
  })

  it("不点火：伤害总和低于最低角色 HP ⇒ 无 convert_kill + note", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro", { health: 10, burstDamage: 3 })]),
      characterDefIds: [1001],
    })
    expect(intentIds(out)).not.toContain("convert_kill")
    expect(out.notes.some((n) => n.includes("R4 kill line not proposed"))).toBe(true)
  })

  it("P2-7：多段技能取 Σ 段（旧口径只取单段最大字面量 ⇒ 斩杀线被钉低）", () => {
    const table = fakeTable([
      def({ defId: 2001, kind: "character", health: 3, energy: 2, skillIds: [20011, 20012] }),
      def({ defId: 20011, kind: "skill", skillType: "normal", damage: [{ type: "Anemo", value: 1 }] }),
      // 爆发两段：1 + 2 = 3（旧口径只取单段最大 2）
      def({ defId: 20012, kind: "skill", skillType: "burst", costs: [{ element: "energy", count: 2 }], damage: [{ type: "Anemo", value: 1 }, { type: "Anemo", value: 2 }] }),
    ])
    const out = skeleton({ table, characterDefIds: [2001] })
    const kill = out.intents.find((i) => i.id === "convert_kill")
    expect(kill).toBeDefined()
    expect(kill!.entry_when).toEqual([{ field: "opponent.active.hp", op: "<=", value: 3 }])
    expect(kill!.suggestedRules[0]?.then).toMatchObject({ action_case: "useSkill", skill_def_id: 20012, damage_min: 3, kills: true })
    expect(kill!.rationale).toContain("SINGLE skill of a SINGLE character")
    // burst 腿的 damage_min 同口径（1 + 2 = 3）
    expect(out.intents.find((i) => i.id === "burst_2001")?.suggestedRules[0]?.then).toMatchObject({ damage_min: 3 })
    // 反应腿的 damage_min 也走同一口径（不适用：本表无第二元素，防御性断言留给上面的 R2 用例）
  })

  it("互斥分支的保底（damageGuaranteed）：damage_min 取保底、斩杀窗口也用保底", () => {
    // 3 或 2 的一点技能：上界 3、保底 2（荒泷一斗 16051 的形态）
    const table = fakeTable([
      def({ defId: 2002, kind: "character", health: 2, energy: 2, skillIds: [20021, 20022] }),
      def({ defId: 20021, kind: "skill", skillType: "normal", damage: [{ type: "Geo", value: 3 }, { type: "Geo", value: 2 }], damageMax: 3, damageGuaranteed: 2 }),
      def({ defId: 20022, kind: "skill", skillType: "burst", costs: [{ element: "energy", count: 2 }], dynamic: true }),
    ])
    const out = skeleton({ table, characterDefIds: [2002] })
    const kill = out.intents.find((i) => i.id === "convert_kill")
    expect(kill).toBeDefined()
    // 阈值与 damage_min 都是**保底 2**，不是上界 3、更不是 3+2=5
    expect(kill!.entry_when).toEqual([{ field: "opponent.active.hp", op: "<=", value: 2 }])
    expect(kill!.suggestedRules[0]?.then).toMatchObject({ action_case: "useSkill", skill_def_id: 20021, damage_min: 2, kills: true })
    expect(kill!.rationale).toContain("of upper 3")
  })

  it("P2-7：dynamic 多段技能以字面量 Σ 作下界并落 note；burst 腿仍不给 damage_min（不高报）", () => {
    const table = fakeTable([
      def({ defId: 2001, kind: "character", health: 3, energy: 2, skillIds: [20011, 20012] }),
      def({ defId: 20011, kind: "skill", skillType: "normal", damage: [{ type: "Anemo", value: 1 }] }),
      def({ defId: 20012, kind: "skill", skillType: "burst", costs: [{ element: "energy", count: 2 }], damage: [{ type: "Anemo", value: 3 }], dynamic: true }),
    ])
    const out = skeleton({ table, characterDefIds: [2001] })
    expect(out.notes.some((n) => n.includes("non-literal damage component (dynamic)") && n.includes("lower bound"))).toBe(true)
    expect(out.intents.find((i) => i.id === "burst_2001")?.suggestedRules[0]?.then).not.toHaveProperty("damage_min")
    const kill = out.intents.find((i) => i.id === "convert_kill")
    expect(kill?.suggestedRules[0]?.then).toMatchObject({ damage_min: 3 })
    expect(kill?.rationale).toContain("lower-bound")
  })

  it("阈值过宽（Σ ≥ 全队最大 HP）时落 note", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro", { health: 4, burstDamage: 5 }), ...character(1002, "Cryo", { health: 3, burstDamage: 6 })]),
      characterDefIds: [1001, 1002],
    })
    expect(intentIds(out)).toContain("convert_kill")
    expect(out.notes.some((n) => n.includes("holds for any opposing active"))).toBe(true)
  })
})

describe("R5 求生窗", () => {
  it("点火：牌组有字面治疗 ≥2 的卡 ⇒ survive_heal（interrupt = lethal == false）", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro"), def({ defId: 312016, kind: "card", heal: [2] })]),
      characterDefIds: [1001],
      deckCounts: new Map([[312016, 2]]),
    })
    const survive = out.intents.find((i) => i.id === "survive_heal")
    expect(survive).toBeDefined()
    expect(survive!.kind).toBe("survive")
    expect(survive!.entry_when).toEqual([{ field: "self.active.hp", op: "<=", value: 4 }])
    expect(survive!.interrupt_when).toEqual([{ field: "opp.threat.lethal", op: "==", value: false }])
    expect(survive!.horizon).toEqual({ min: 1, max: 2 })
    expect(survive!.suggestedRules[0]?.then).toEqual({ action_case: "playCard", card_def_id: 312016 })
  })

  it("不点火：只有 heal 1 的卡 ⇒ 无 survive + 护盾不可推导的 note", () => {
    const out = skeleton({
      table: fakeTable([...character(1001, "Pyro"), def({ defId: 312022, kind: "card", heal: [1] })]),
      characterDefIds: [1001],
      deckCounts: new Map([[312022, 2]]),
    })
    expect(intentIds(out)).not.toContain("survive_heal")
    expect(out.notes.some((n) => n.includes("shield cards are not derivable"))).toBe(true)
  })
})

describe("输出纪律（全规则通用）", () => {
  const out = skeleton({
    table: fakeTable([
      ...character(1001, "Cryo", { health: 6 }),
      ...character(1002, "Hydro", { health: 10 }),
      def({ defId: 303211, kind: "summon" }),
      def({ defId: 201, kind: "attachment" }),
      def({ defId: 312016, kind: "card", heal: [2] }),
    ]),
    characterDefIds: [1001, 1002],
    deckCounts: new Map([[303211, 1], [201, 1], [312016, 1]]),
    openingPriorities: new Map([[1002, 4], [1001, 1]]),
  })

  it("不产 exit-kind 意图（§5.3 末行）", () => {
    expect(out.intents.some((i) => i.kind === "exit")).toBe(false)
    expect(out.intents.every((i) => i.kind !== undefined)).toBe(true)
  })

  it("entry_priority 全计划唯一 / 同源边 priority 唯一（校验规则 #3/#5）", () => {
    const priorities = out.intents.map((i) => i.entry_priority)
    expect(new Set(priorities).size).toBe(priorities.length)
    const byFrom = new Map<string, number[]>()
    for (const e of out.edges) byFrom.set(e.from, [...(byFrom.get(e.from) ?? []), e.priority])
    for (const list of byFrom.values()) expect(new Set(list).size).toBe(list.length)
  })

  it("openingPriority 参与排序（1002 排前 ⇒ burst/setup 的 priority 更靠前）", () => {
    const burst1002 = out.intents.find((i) => i.id === "burst_1002")!
    const burst1001 = out.intents.find((i) => i.id === "burst_1001")!
    expect(burst1002.entry_priority).toBeGreaterThan(burst1001.entry_priority)
  })

  it("所有条件字段都在 fields.ts 白名单内（校验规则 #10）", () => {
    const fields = [
      ...out.intents.flatMap((i) => i.entry_when),
      ...out.intents.flatMap((i) => i.interrupt_when ?? []),
      ...out.intents.flatMap((i) => i.suggestedRules.flatMap((r) => r.when)),
      ...out.edges.flatMap((e) => e.condition),
    ]
    for (const c of fields) {
      expect(isKnownPlanField((c as { field: string }).field)).toBe(true)
    }
  })

  it("notes[] 首行声明「不存在一等 role 概念」（§9.2 item 4）", () => {
    expect(out.notes[0]).toContain("no first-class character-role concept exists")
  })

  it("非 mirror 对手：落对手侧事实不可推导的 note", () => {
    const known = skeleton({
      table: fakeTable([...character(1001, "Pyro")]),
      characterDefIds: [1001],
      opponent: { kind: "known_deck", deckCode: "OPPCODE" },
    })
    expect(known.notes.some((n) => n.includes("never decodes a share code"))).toBe(true)
  })
})

// ── ② 真实数据源：验收 ① 的 4 副牌 ──────────────────────────────────────

/** 验收 ① 的 4 副牌（r8 d0/d2 + 48-flash d1 + 48-flash 刻鲸） */
const ACCEPTANCE_DECKS = [
  { label: "r8-d0 水早（重云/早柚/深渊使徒·激流）", code: "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA" },
  { label: "r8-d2 蟹赛（托马/赛诺/铁甲熔火帝皇）", code: "E2HxNl8MAUDQxFkMFpAhyWIOCTBw45wOCUDA5J0PCUDR9DQPC2Bg9rYYC6HQC70QE7AA" },
  { label: "48-flash-d1 火赛（迪希雅/夏沃蕾/赛诺）", code: "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA" },
  { label: "48-flash-d3 刻鲸（莱依拉/刻晴/吞星之鲸）", code: "EUBx0XANARHAlKMZCkExOkgPFECB9IEPGGEQA7MQCzExTIUUGMFQisIYDKEglcQZDGAA" },
] as const

describe("验收 ①：真实 4 副牌（推导器 + 合成 V2 计划校验）", () => {
  const table = buildCardFaceTable({ gameVersion: "v4.8.0" })

  function syntheticPlanFor(code: string, output: MeshSkeletonOutput, chars: readonly number[], cards: readonly number[]): GamePlanV2 {
    return {
      version: "GamePlanV2",
      planId: "skeleton-acceptance",
      parentPlanId: null,
      createdAt: new Date(0).toISOString(),
      author: "mesh-skeleton",
      context: { deckCode: code, opponent: { kind: "mirror" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 8, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [{ characterDefId: chars[0]!, reason: "skeleton acceptance" }], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "lowest-priority fallback" }],
      fallback: { policy: "conservative" },
      intents: meshSkeletonToPlanIntents(output),
    }
  }

  for (const deck of ACCEPTANCE_DECKS) {
    it(`${deck.label}：≥3 意图 / ≥1 边 / 全部字段过校验 #9·#10（零 hard issue）`, () => {
      const decoded = DEFAULT_ASSETS_MANAGER.decode(deck.code)
      const out = deriveMeshSkeleton({
        deckCode: deck.code,
        opponent: { kind: "mirror" },
        gameVersion: "v4.8.0",
        table,
        deckCounts: cardCountMapOf(decoded.cards),
        characterDefIds: decoded.characters,
      })
      expect(out.intents.length).toBeGreaterThanOrEqual(3)
      expect(out.edges.length).toBeGreaterThanOrEqual(1)
      // 每个意图都有机械建议规则或出边（§9.1 风险 5：不产纯壳意图）
      for (const intent of out.intents) {
        const hasEdge = out.edges.some((e) => e.from === intent.id)
        expect(intent.suggestedRules.length > 0 || hasEdge).toBe(true)
      }
      const validation = validateGamePlan(syntheticPlanFor(deck.code, out, decoded.characters, decoded.cards), {
        deck: { characters: [...decoded.characters], cards: [...decoded.cards] },
      })
      expect(validation.issues).toEqual([])
      expect(validation.ok).toBe(true)
    })
  }

  it("R3 在 4 副真实牌组上全部点火（D-c 修正的验收：旧 kind 前提结构性不可达）", () => {
    for (const deck of ACCEPTANCE_DECKS) {
      const decoded = DEFAULT_ASSETS_MANAGER.decode(deck.code)
      const out = deriveMeshSkeleton({
        deckCode: deck.code,
        opponent: { kind: "mirror" },
        gameVersion: "v4.8.0",
        table,
        deckCounts: cardCountMapOf(decoded.cards),
        characterDefIds: decoded.characters,
      })
      const board = out.intents.find((i) => i.id === "setup_board")
      expect(board, `${deck.label} 缺 setup_board`).toBeDefined()
      expect(board!.rationale, deck.label).toMatch(/\((summon|support|attachment)/)
      expect(out.notes.some((n) => n.includes("R3 board setup not proposed")), deck.label).toBe(false)
      expect(out.notes.some((n) => n.includes("structurally unreachable")), deck.label).toBe(true)
      // 建议规则全部落在闭词汇（card_def_id，序号与 then 同形）
      for (const rule of board!.suggestedRules) {
        expect(rule.then.action_case).toBe("playCard")
        expect(typeof rule.then.card_def_id).toBe("number")
      }
    }
  })
})
