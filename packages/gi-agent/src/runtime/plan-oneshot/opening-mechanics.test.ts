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
 * opening-mechanics 单测（第二次读数层 / 本批人类假设的机制端点）：
 *
 * - `dealtThroughR3`：R1..R3 累计对对手伤害（批归属回合口径；dealtR1 不变）；
 * - 技能事实：重云 R2 开 E / 夜兰 T2 结束前开大（`pushRoundSkillLog` + 批内 stepRound 精确归回合）；
 * - 重华叠霜领域：R3 **首个快照**仍在场（= T3 附魔未断）；
 * - 早柚：R3 前装备狼的末路 / 伤害事件归因的实际输出；
 * - 冻结事实：R2–R3 对手角色实际触发 FROZEN=106；
 * - **不可读 = null，不是 0**（局没打到该回合）。
 *
 * 数据全部手工构造最小快照/变异片段，不依赖 output/ 下的大产物。
 */

import { describe, expect, it } from "vitest"
import {
  collectOpeningMechanicPlanRefs,
  combatStatusAtRoundStartOf,
  damageThroughRoundOf,
  deriveOpeningMechanicSpec,
  equipmentAttachedBeforeRoundOf,
  mechanicInsufficientReasonOf,
  mechanicWindowReadableOf,
  mutationRoundsOf,
  openingMechanicFactsOf,
  openingOutcomeOf,
  reactionCountOf,
  skillUseCountOf,
  OPENING_MECHANIC_IDS,
  type OpeningMechanicFaceLike,
  type OpeningMechanicFaceLookup,
  type OpeningOutcomeInput,
  type OpeningOutcomeMutation,
  type OpeningOutcomePlayerState,
  type OpeningOutcomeSkillUse,
  type OpeningOutcomeSnapshot,
} from "./opening-outcome.js"

// ── 最小片段构造器 ────────────────────────────────────────────────────

interface FullChar {
  id: number
  defId: number
  health: number
  alive?: number
  entityDefIds?: readonly number[]
}

interface FullPlayerSpec {
  who: number
  activeId: number | null
  chars: readonly FullChar[]
  dice?: readonly number[]
  hand?: readonly number[]
  combatStatusDefIds?: readonly number[]
  roundSkillLog?: readonly OpeningOutcomeSkillUse[]
}

function fullPlayer(spec: FullPlayerSpec): OpeningOutcomePlayerState {
  return {
    who: spec.who,
    activeCharacterId: spec.activeId,
    dice: spec.dice ?? [],
    characters: spec.chars.map((c) => ({
      id: c.id,
      defId: c.defId,
      health: c.health,
      alive: c.alive ?? 1,
      entityDefIds: c.entityDefIds ?? [],
    })),
    handDefIds: spec.hand ?? [],
    combatStatusDefIds: spec.combatStatusDefIds ?? [],
    roundSkillLog: spec.roundSkillLog ?? [],
  }
}

/** 我方 = 重云 1104 / 早柚 1507 / 深渊使徒 2203；对手 = 夜兰 1209 */
function meChars(over: Partial<Record<1104 | 1507 | 2203, Partial<FullChar>>> = {}): FullChar[] {
  return [
    { id: 101, defId: 1104, health: 10, ...(over[1104] ?? {}) },
    { id: 102, defId: 1507, health: 10, ...(over[1507] ?? {}) },
    { id: 103, defId: 2203, health: 6, ...(over[2203] ?? {}) },
  ]
}

function meSnap(
  round: number,
  phase: string,
  over: {
    chars?: FullChar[]
    activeId?: number | null
    combatStatusDefIds?: readonly number[]
    roundSkillLog?: readonly OpeningOutcomeSkillUse[]
  } = {},
): OpeningOutcomeSnapshot {
  return {
    roundNumber: round,
    phase,
    players: [
      fullPlayer({
        who: 0,
        activeId: over.activeId === undefined ? 101 : over.activeId,
        chars: over.chars ?? meChars(),
        combatStatusDefIds: over.combatStatusDefIds ?? [],
        roundSkillLog: over.roundSkillLog ?? [],
      }),
      fullPlayer({ who: 1, activeId: 201, chars: [{ id: 201, defId: 1209, health: 10 }] }),
    ],
  }
}

function healthMut(entityId: number, health: number): OpeningOutcomeMutation {
  return { type: "modifyEntityVar", varName: "health", entityId, health }
}

function skillMut(callerDefId: number, skillId: number, callerId: number): OpeningOutcomeMutation {
  return { type: "pushRoundSkillLog", callerDefId, callerId, skillId }
}

function damageMut(over: {
  sourceWho: number
  targetWho: number
  value: number
  sourceDefId?: number | null
  viaCallerDefId?: number | null
}): OpeningOutcomeMutation {
  return {
    type: "pushPhaseDamageLog",
    damageSourceWho: over.sourceWho,
    damageTargetWho: over.targetWho,
    damageValue: over.value,
    damageSourceDefId: over.sourceDefId ?? null,
    damageViaCallerDefId: over.viaCallerDefId ?? null,
  }
}

function reactionMut(type: number, targetId: number): OpeningOutcomeMutation {
  return { type: "pushPhaseReactionLog", reactionType: type, reactionTargetId: targetId }
}

function mechanicsInput(over: {
  snapshots: OpeningOutcomeSnapshot[]
  mutations: OpeningOutcomeMutation[][]
}): OpeningOutcomeInput {
  return {
    side: 0,
    snapshots: over.snapshots,
    mutations: over.mutations,
    firstActiveDefId: 1104,
    mulliganTossedDefIds: [],
    winner: 0,
    rounds: over.snapshots.length === 0 ? null : over.snapshots[over.snapshots.length - 1]!.roundNumber,
  }
}

// ── 回合归因 ──────────────────────────────────────────────────────────

describe("mutationRoundsOf（批内 stepRound 精确归回合）", () => {
  it("stepRound 之后的变异属于新回合；之前属于旧回合", () => {
    const snapshots = [meSnap(0, "init"), meSnap(1, "roll"), meSnap(2, "roll")]
    const rounds = mutationRoundsOf(snapshots, [
      [skillMut(1104, 11042, 101)],
      [{ type: "stepRound" }, skillMut(1104, 11042, 101)],
      [skillMut(1104, 11042, 101)],
    ])
    expect(rounds[1]).toEqual([1, 1])
    expect(rounds[2]).toEqual([2])
  })
})

// ── dealtThroughR3 ────────────────────────────────────────────────────

describe("dealtThroughR3（累计对对手伤害，批归属回合口径）", () => {
  it("R1..R3 累加、R4 不计；dealtR1 仍是 R1 单回合（旧端点不变）", () => {
    const snapshots = [meSnap(1, "end"), meSnap(2, "end"), meSnap(3, "end"), meSnap(4, "end")]
    const row = openingOutcomeOf(mechanicsInput({
      snapshots,
      mutations: [
        [healthMut(201, 7)], // R1 对手掉 3
        [healthMut(201, 4)], // R2 对手掉 3
        [healthMut(201, 2)], // R3 对手掉 2
        [healthMut(201, 0)], // R4 掉 2 → 不计入 R3
      ],
    }))
    expect(row.dealtR1).toBe(3)
    expect(row.mechanics.dealtByRound).toEqual([3, 3, 2])
    expect(row.mechanics.dealtThroughR3).toBe(8)
  })

  it("旧 run 回落腿（e 全空）同样给出逐回合桶", () => {
    const snapshots = [meSnap(1, "end"), meSnap(2, "end"), meSnap(3, "end")]
    const row = openingOutcomeOf(mechanicsInput({ snapshots, mutations: [[], [], []] }))
    expect(row.basis).toBe("snapshot-diff")
    expect(row.mechanics.dealtByRound).toHaveLength(3)
  })
})

// ── 技能事实 ──────────────────────────────────────────────────────────

describe("技能事实（roundSkillLog 事件）", () => {
  it("重云 R2 开 E 计数；R1/R3 的 E 不计入；夜兰 R3 爆发不计入 byT2End", () => {
    const snapshots = [meSnap(1, "end"), meSnap(2, "end"), meSnap(3, "end")]
    const row = openingOutcomeOf(mechanicsInput({
      snapshots,
      mutations: [
        [skillMut(1104, 11042, 101)], // R1 的 E → 不计入 chongyunEInR2
        [{ type: "stepRound" }, skillMut(1104, 11042, 101)], // 新回合 = R2 的 E
        [skillMut(1104, 11042, 101), skillMut(1209, 12093, 201)], // R3 的 E；夜兰（对手）R3 爆发 → 不计
      ],
    }))
    expect(row.mechanics.chongyunEInR2).toBe(1)
    expect(row.mechanics.yelanBurstByT2End).toBe(0)
  })

  it("局未到 R2 ⇒ 回合窗口事实为 null（不是 0）", () => {
    const row = openingOutcomeOf(mechanicsInput({
      snapshots: [meSnap(1, "end")],
      mutations: [[skillMut(1104, 11042, 101)]],
    }))
    expect(row.mechanics.chongyunEInR2).toBeNull()
    expect(row.mechanics.yelanBurstByT2End).toBeNull()
    expect(row.mechanics.freezeR2R3).toBeNull()
    expect(row.mechanics.frostFieldAtR3Start).toBeNull()
    expect(row.mechanics.notes.join(" ")).toContain("never reached round 2")
  })

  it("镜像局两侧同角色：只数**我方**的施放（caller 按快照判 owner）", () => {
    const snapshots = [meSnap(1, "end"), meSnap(2, "end"), meSnap(3, "end")]
    const row = openingOutcomeOf(mechanicsInput({
      snapshots,
      mutations: [
        [],
        [{ type: "stepRound" }, skillMut(1104, 11042, 101), skillMut(1104, 11042, 201)], // R2 我方 + 对手各一次
      ],
    }))
    expect(row.mechanics.chongyunEInR2).toBe(1)
  })

  it("夜兰在 R1 或 R2 开大均算 T2 结束前（计数）", () => {
    const bChars: FullChar[] = [
      { id: 101, defId: 1305, health: 10 },
      { id: 102, defId: 1209, health: 10 },
      { id: 103, defId: 1111, health: 10 },
    ]
    const snapshots = [meSnap(1, "end", { chars: bChars }), meSnap(2, "end", { chars: bChars })]
    const row = openingOutcomeOf(mechanicsInput({
      snapshots,
      mutations: [[skillMut(1209, 12093, 102)], [skillMut(1209, 12093, 102)]],
    }))
    expect(row.mechanics.yelanBurstByT2End).toBe(2)
  })
})

// ── 重华叠霜领域 ──────────────────────────────────────────────────────

describe("重华叠霜领域（R3 开场仍在 = T3 附魔未断）", () => {
  it("R3 首个快照的 combatStatus 含 111041/111042 ⇒ 1；不含 ⇒ 0", () => {
    const present = openingOutcomeOf(mechanicsInput({
      snapshots: [
        meSnap(1, "end"),
        meSnap(2, "end", { combatStatusDefIds: [OPENING_MECHANIC_IDS.chonghuaFrostFieldDefIds[0]] }),
        meSnap(3, "roll", { combatStatusDefIds: [OPENING_MECHANIC_IDS.chonghuaFrostFieldDefIds[1]] }),
      ],
      mutations: [[], [], []],
    }))
    expect(present.mechanics.frostFieldAtR3Start).toBe(1)
    const absent = openingOutcomeOf(mechanicsInput({
      snapshots: [meSnap(1, "end"), meSnap(2, "end"), meSnap(3, "roll")],
      mutations: [[], [], []],
    }))
    expect(absent.mechanics.frostFieldAtR3Start).toBe(0)
  })
})

// ── 早柚 ──────────────────────────────────────────────────────────────

describe("早柚装备与输出（狼的末路 311303 / 伤害事件归因）", () => {
  it("R1/R2 任一快照装备 311303 ⇒ 1；只在 R3 装备 ⇒ 0（R3 前口径）", () => {
    const before = openingOutcomeOf(mechanicsInput({
      snapshots: [
        meSnap(1, "end", { chars: meChars({ 1507: { entityDefIds: [OPENING_MECHANIC_IDS.sayu.wolfsGravestoneDefId] } }) }),
        meSnap(3, "end"),
      ],
      mutations: [[], []],
    }))
    expect(before.mechanics.sayuWolfBeforeR3).toBe(1)
    const onlyR3 = openingOutcomeOf(mechanicsInput({
      snapshots: [
        meSnap(1, "end"),
        meSnap(3, "end", { chars: meChars({ 1507: { entityDefIds: [OPENING_MECHANIC_IDS.sayu.wolfsGravestoneDefId] } }) }),
      ],
      mutations: [[], []],
    }))
    expect(onlyR3.mechanics.sayuWolfBeforeR3).toBe(0)
  })

  it("早柚作为伤害来源的 R1..R3 伤害事件值和；对手来源/我方受击/召唤物 id 不冒充早柚", () => {
    const snapshots = [meSnap(1, "end"), meSnap(2, "end"), meSnap(3, "end"), meSnap(4, "end")]
    const row = openingOutcomeOf(mechanicsInput({
      snapshots,
      mutations: [
        [damageMut({ sourceWho: 0, targetWho: 1, value: 2, sourceDefId: 1507 })],
        [damageMut({ sourceWho: 0, targetWho: 1, value: 3, sourceDefId: 115072, viaCallerDefId: 1507 })],
        [damageMut({ sourceWho: 1, targetWho: 0, value: 9, sourceDefId: 1507 })], // 对手的早柚
        [damageMut({ sourceWho: 0, targetWho: 1, value: 5, sourceDefId: 1507 })], // R4 → 不计
      ],
    }))
    expect(row.mechanics.sayuDealtThroughR3).toBe(5)
  })
})

// ── 冻结 ──────────────────────────────────────────────────────────────

describe("冻结事实（R2–R3 对手角色实际触发 FROZEN=106）", () => {
  it("只数 R2/R3、目标是**对手**角色的 106；我方被冻结与 R1/R4 不计", () => {
    const snapshots = [meSnap(1, "end"), meSnap(2, "end"), meSnap(3, "end"), meSnap(4, "end")]
    const row = openingOutcomeOf(mechanicsInput({
      snapshots,
      mutations: [
        [reactionMut(106, 201)], // R1 → 不计
        [{ type: "stepRound" }, reactionMut(106, 201)], // R2 对手被冻结 ✓
        [reactionMut(106, 101), reactionMut(107, 201)], // R3 我方被冻结 ✗ / 非冻结反应 ✗
        [reactionMut(106, 201)], // R4 → 不计
      ],
    }))
    expect(row.mechanics.freezeR2R3).toBe(1)
  })

  it("R2 出现但没有冻结 ⇒ 0（可读的零，不是 null）", () => {
    const row = openingOutcomeOf(mechanicsInput({
      snapshots: [meSnap(1, "end"), meSnap(2, "end")],
      mutations: [[], []],
    }))
    expect(row.mechanics.freezeR2R3).toBe(0)
  })
})

// ── 端点投影（机制键 → row.mechanics）───────────────────────────────────

describe("openingEndpointValueOf（机制端点投影）", () => {
  it("机制端点读 row.mechanics；null 值投影为 null（配对时剔除，不当 0）", async () => {
    const { openingEndpointValueOf } = await import("./opening-probe.js")
    const row = openingOutcomeOf(mechanicsInput({
      snapshots: [meSnap(1, "end"), meSnap(2, "end"), meSnap(3, "end")],
      mutations: [
        [damageMut({ sourceWho: 0, targetWho: 1, value: 4, sourceDefId: 1507 })],
        [damageMut({ sourceWho: 0, targetWho: 1, value: 3, sourceDefId: 1507 })],
        [{ type: "stepRound" }, reactionMut(106, 201)],
      ],
    }))
    expect(openingEndpointValueOf(row, "sayuDealtThroughR3")).toBe(7)
    expect(openingEndpointValueOf(row, "freezeR2R3")).toBe(1)
    const early = openingOutcomeOf(mechanicsInput({ snapshots: [meSnap(1, "end")], mutations: [[]] }))
    expect(openingEndpointValueOf(early, "frostFieldAtR3Start")).toBeNull()
    expect(openingEndpointValueOf(early, "winner")).toBe(1)
  })
})

// ── 通用事实层（P1-6：换牌组不改代码）─────────────────────────────────────

/** 另一副牌（与重云/早柚/夜兰无关的虚构 id）：通用层必须照常读出事实 */
function otherDeckChars(): FullChar[] {
  return [
    { id: 301, defId: 2001, health: 10, entityDefIds: [300001] },
    { id: 302, defId: 2002, health: 10 },
    { id: 303, defId: 2003, health: 10 },
  ]
}

function otherDeckSnap(round: number, phase: string, over: {
  combatStatusDefIds?: readonly number[]
  chars?: FullChar[]
} = {}): OpeningOutcomeSnapshot {
  return {
    roundNumber: round,
    phase,
    players: [
      fullPlayer({
        who: 0,
        activeId: 301,
        chars: over.chars ?? otherDeckChars(),
        combatStatusDefIds: over.combatStatusDefIds ?? [],
      }),
      fullPlayer({ who: 1, activeId: 401, chars: [{ id: 401, defId: 2101, health: 10 }] }),
    ],
  }
}

describe("通用机制事实（不写死牌面 id；换牌组照常工作）", () => {
  it("任意角色/技能/装备/反应都进入通用事实；旧命名端点保持 0（不是编造）", () => {
    const input = mechanicsInput({
      snapshots: [
        otherDeckSnap(1, "end"),
        otherDeckSnap(2, "end", { combatStatusDefIds: [400001] }),
        otherDeckSnap(3, "end"),
      ],
      mutations: [
        [skillMut(2001, 20011, 301)],
        [{ type: "stepRound" }, skillMut(2002, 20012, 302)],
        [damageMut({ sourceWho: 0, targetWho: 1, value: 4, sourceDefId: 2001 }), reactionMut(999, 401)],
      ],
    })
    const facts = openingMechanicFactsOf(input)
    expect(facts.maxRound).toBe(3)
    expect(facts.skillUses).toEqual(expect.arrayContaining([
      expect.objectContaining({ characterDefId: 2001, skillId: 20011, count: 1, firstRound: 1 }),
      expect.objectContaining({ characterDefId: 2002, skillId: 20012, count: 1, firstRound: 2 }),
    ]))
    expect(facts.attachedEntities).toEqual(expect.arrayContaining([
      expect.objectContaining({ characterDefId: 2001, entityDefId: 300001, firstRound: 1 }),
    ]))
    expect(facts.reactions).toEqual(expect.arrayContaining([
      expect.objectContaining({ reactionType: 999, targetSide: "opponent", count: 1 }),
    ]))
    expect(facts.damage).toEqual(expect.arrayContaining([
      expect.objectContaining({ defId: 2001, credit: "attribution", total: 4 }),
    ]))
    expect(facts.combatStatusAtRoundStart[2]).toEqual([400001])

    // 通用查询：按任意 id 都能读
    expect(skillUseCountOf(facts, 2002, 20012, { fromRound: 1, toRound: 2 })).toBe(1)
    expect(equipmentAttachedBeforeRoundOf(facts, 2001, 300001, 3)).toBe(1)
    expect(reactionCountOf(facts, 999, "opponent", { fromRound: 2, toRound: 3 })).toBe(1)
    expect(combatStatusAtRoundStartOf(facts, 400001, 2)).toBe(1)
    expect(damageThroughRoundOf(facts, 2001, { fromRound: 1, toRound: 3 })).toBe(4)

    // 旧命名端点在别的牌组上读不到 ⇒ 0 / null，不是把别的角色硬套进来
    const row = openingOutcomeOf(input)
    expect(row.mechanics.chongyunEInR2).toBe(0)
    expect(row.mechanics.yelanBurstByT2End).toBe(0)
    expect(row.mechanics.sayuWolfBeforeR3).toBe(0)
    expect(row.mechanics.freezeR2R3).toBe(0)
  })

  it("窗口不可读 ⇒ 查询返回 null 且给出 insufficient 理由（长时程端点跑前声明）", () => {
    const input = mechanicsInput({
      snapshots: [otherDeckSnap(1, "end")],
      mutations: [[]],
    })
    const facts = openingMechanicFactsOf(input)
    const window = { fromRound: 2, toRound: 3 }
    expect(mechanicWindowReadableOf(facts, window)).toBe(false)
    expect(mechanicInsufficientReasonOf(facts, window)).toContain("never reached round 3")
    expect(skillUseCountOf(facts, 2001, 20011, window)).toBeNull()
    expect(reactionCountOf(facts, 999, "opponent", window)).toBeNull()
    expect(damageThroughRoundOf(facts, 2001, window)).toBeNull()
    expect(combatStatusAtRoundStartOf(facts, 400001, 3)).toBeNull()
    expect(equipmentAttachedBeforeRoundOf(facts, 2001, 300001, 3)).toBeNull()
  })
})

// ── 牌组/卡面派生（端点集与牌组解耦）───────────────────────────────────────

function faceLookupOf(defs: readonly OpeningMechanicFaceLike[]): OpeningMechanicFaceLookup {
  const map = new Map(defs.map((d) => [d.defId, d]))
  return { get: (defId: number) => map.get(defId) }
}

const OTHER_DECK_FACES: readonly OpeningMechanicFaceLike[] = [
  { defId: 2001, kind: "character", skillIds: [20011, 20012, 20013] },
  { defId: 20011, kind: "skill", skillType: "normal" },
  { defId: 20012, kind: "skill", skillType: "elemental" },
  { defId: 20013, kind: "skill", skillType: "burst" },
  { defId: 2002, kind: "character", skillIds: [20021, 20022] },
  { defId: 20021, kind: "skill", skillType: "normal" },
  { defId: 20022, kind: "skill", skillType: "elemental" },
  { defId: 300001, kind: "card", creates: ["attachment"] },
  { defId: 400001, kind: "combatStatus" },
]

const OTHER_DECK_PLAN = {
  rules: [
    {
      priority: 1,
      when: [
        { field: "self.active.defId", op: "==", value: 2001 },
        { field: "self.combatStatus.has.400001", op: "==", value: true },
      ],
      then: { action_case: "useSkill", skill_type: "burst", skill_def_id: 20013 },
      reason: "burst on 2001",
    },
    {
      priority: 2,
      when: [{ field: "hand.hasCard.300001", op: ">=", value: 1 }],
      then: { action_case: "playCard", card_def_id: 300001, target: 2002 },
      reason: "equip 2002",
    },
  ],
  opening: {
    chooseActive: [{ characterDefId: 2001, reason: "start 2001" }],
    mulligan: [{ keep: { cardDefId: 300001 }, reason: "keep weapon" }],
    reroll: [{ keepElements: ["cryo"], reason: "keep cryo" }],
  },
  selectCard: [],
  values: {},
}

describe("deriveOpeningMechanicSpec（从牌组/卡面/计划派生，不写死角色）", () => {
  it("角色技能、计划技能归属、装备目标、战斗状态与反应都按数据派生", () => {
    const refs = collectOpeningMechanicPlanRefs(OTHER_DECK_PLAN)
    expect(refs.skillDefIds).toEqual([20013])
    expect(refs.cardDefIds).toEqual([300001])
    expect(refs.characterDefIds).toEqual([2001])
    expect(refs.referencedDefIds).toEqual(expect.arrayContaining([400001]))
    expect(refs.cardTargets).toEqual([{ cardDefId: 300001, targetDefId: 2002 }])

    const spec = deriveOpeningMechanicSpec({
      deck: { characterDefIds: [2001, 2002], cardDefIds: [300001] },
      plan: { ...refs, reactionNames: ["frozen"] },
      face: faceLookupOf(OTHER_DECK_FACES),
      reactionTypeOfName: (name) => (name === "frozen" ? 106 : null),
    })
    expect(spec.characters).toEqual([
      { characterDefId: 2001, elementalSkillIds: [20012], burstSkillIds: [20013], unresolved: false },
      { characterDefId: 2002, elementalSkillIds: [20022], burstSkillIds: [], unresolved: false },
    ])
    expect(spec.planSkills).toEqual([{ skillDefId: 20013, characterDefId: 2001, skillType: "burst" }])
    expect(spec.equipment).toEqual([{ equipmentDefId: 300001, characterDefId: 2002 }])
    expect(spec.combatStatusDefIds).toEqual([400001])
    expect(spec.reactionTypes).toEqual([106])
    expect(spec.unresolvedDefIds).toEqual([])
    expect(spec.notes).toEqual([])
  })

  it("缺卡面数据的 defId / 反应名明确降级（不编造技能或反应）", () => {
    const refs = collectOpeningMechanicPlanRefs({
      rules: [{ priority: 1, then: { action_case: "useSkill", skill_def_id: 29999 }, reason: "" }],
      opening: { chooseActive: [{ characterDefId: 2001, reason: "" }], mulligan: [], reroll: [] },
    })
    const spec = deriveOpeningMechanicSpec({
      deck: { characterDefIds: [2001, 29998], cardDefIds: [] },
      plan: { ...refs, reactionNames: ["not-a-reaction"] },
      face: faceLookupOf(OTHER_DECK_FACES),
    })
    expect(spec.characters[1]).toEqual({ characterDefId: 29998, elementalSkillIds: [], burstSkillIds: [], unresolved: true })
    expect(spec.planSkills).toEqual([{ skillDefId: 29999, characterDefId: null, skillType: null }])
    expect(spec.unresolvedDefIds).toEqual([29998, 29999])
    expect(spec.unresolvedReactionNames).toEqual(["not-a-reaction"])
    expect(spec.reactionTypes).toEqual([])
    expect(spec.notes.join(" ")).toContain("no local card-face data")
    expect(spec.notes.join(" ")).toContain("no ReactionType mapping")
  })
})
