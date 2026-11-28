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
 * L0 事件层机械归因单测。
 *
 * - 大部分用例用**最小合成 mutation 序列**（手搓 `GameStateLogEntry`，不跑完整对局）；
 * - 末尾另有一组**真实日志集成测试**：读 `output/attribution-testdata/game-NNNN/game_state_log.json`
 *   （由外部 fixture 生成脚本产出，`deserializeGameStateLog` + `getData(CURRENT_VERSION)`），
 *   校验闭合不变式：`effective_damage(side) === 该侧角色在快照上的总 HP 损失`
 *   （由对方造成）、`Σ ko_count === 快照里 HP 归零的角色数`。目录不存在时整组跳过。
 */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, deserializeGameStateLog, type GameState, type GameStateLogEntry, type Mutation } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  computeEventAttribution,
  phaseDamageLogLengths,
  resolveDamageLogOwners,
  sourceKindOfEntityType,
  UNKNOWN_DEFINITION_ID,
} from "./event-attribution.js"

// ── 合成 entry 构造器 ────────────────────────────────────────────────

interface CharSpec {
  id: number
  defId: number
  health: number
  energy?: number
  /** 挂在角色身上的附属实体（状态/装备/护盾），用于护盾吸收用例 */
  entities?: { id: number; defId: number; type: string; vars: Record<string, number> }[]
}

interface PlayerSpec {
  characters: CharSpec[]
  summons?: { id: number; defId: number; vars: Record<string, number> }[]
  damageLog?: number
}

function makeState(players: readonly PlayerSpec[]): GameState {
  return {
    players: players.map((player) => ({
      characters: player.characters.map((char) => ({
        id: char.id,
        definition: { id: char.defId, type: "character" },
        variables: {
          health: char.health,
          energy: char.energy ?? 0,
          maxHealth: 10,
          maxEnergy: 3,
          alive: char.health > 0 ? 1 : 0,
          aura: 0,
        },
        entities: (char.entities ?? []).map((entity) => ({
          id: entity.id,
          definition: { id: entity.defId, type: entity.type },
          variables: { ...entity.vars },
          attachments: [],
        })),
      })),
      summons: (player.summons ?? []).map((summon) => ({
        id: summon.id,
        definition: { id: summon.defId, type: "summon" },
        variables: { ...summon.vars },
        attachments: [],
      })),
      supports: [],
      combatStatuses: [],
      phaseDamageLog: Array.from({ length: player.damageLog ?? 0 }, () => null),
    })),
  } as unknown as GameState
}

function entry(state: GameState, mutations: readonly Mutation[]): GameStateLogEntry {
  return { state, canResume: false, mutations } as unknown as GameStateLogEntry
}

function varMutation(
  target: { id: number; defId: number; type: string },
  varName: string,
  value: number,
  direction: "increase" | "decrease" | null,
  extraVars: Record<string, number> = {},
): Mutation {
  return {
    type: "modifyEntityVar",
    state: {
      id: target.id,
      definition: { id: target.defId, type: target.type },
      variables: { [varName]: value, ...extraVars },
    },
    varName,
    value,
    direction,
  } as unknown as Mutation
}

function healthMutation(
  target: { id: number; defId: number },
  health: number,
  direction: "increase" | "decrease",
): Mutation {
  return varMutation({ ...target, type: "character" }, "health", health, direction)
}

function energyMutation(
  target: { id: number; defId: number },
  energy: number,
  direction: "increase" | "decrease",
): Mutation {
  return varMutation({ ...target, type: "character" }, "energy", energy, direction, {
    health: 0,
  })
}

function shieldMutation(
  target: { id: number; defId: number },
  shield: number,
): Mutation {
  return varMutation({ ...target, type: "status" }, "shield", shield, "decrease")
}

function usageMutation(
  target: { id: number; defId: number; type?: string },
  varName: string,
  value: number,
): Mutation {
  return varMutation(
    { id: target.id, defId: target.defId, type: target.type ?? "summon" },
    varName,
    value,
    "decrease",
  )
}

const damageLogMutation = (): Mutation =>
  ({ type: "pushPhaseDamageLog", damageEvent: null }) as unknown as Mutation

const reactionLogMutation = (): Mutation =>
  ({ type: "pushPhaseReactionLog", reactionEvent: null }) as unknown as Mutation

function skillLogMutation(
  caller: { id: number; defId: number },
  skillId: number,
): Mutation {
  return {
    type: "pushRoundSkillLog",
    caller: {
      id: caller.id,
      definition: { id: caller.defId, type: "character" },
      variables: { health: 0, energy: 0 },
      entities: [],
    },
    skillId,
  } as unknown as Mutation
}

function cardPlayedMutation(card: { id: number; defId: number }, who: 0 | 1): Mutation {
  return {
    type: "removeEntity",
    from: { who, type: "hands", cardId: card.id },
    oldState: {
      id: card.id,
      definition: { id: card.defId, type: "eventCard" },
      variables: {},
      attachments: [],
    },
    reason: "eventCardPlayed",
  } as unknown as Mutation
}

// 固定布局：side 0 = 我方（id 100/101，defId 1306/1403），side 1 = 对方（id 200/201，defId 1303/1304）
const ME = { id: 100, defId: 1306 }
const ME2 = { id: 101, defId: 1403 }
const OPP = { id: 200, defId: 1303 }
const OPP2 = { id: 201, defId: 1304 }

function board(opts: {
  myHealth?: [number, number]
  oppHealth?: [number, number]
  myEnergy?: [number, number]
  myDamageLog?: number
  oppDamageLog?: number
  myEntities?: CharSpec["entities"]
  mySummons?: PlayerSpec["summons"]
} = {}): GameState {
  const [myH0, myH1] = opts.myHealth ?? [10, 10]
  const [oppH0, oppH1] = opts.oppHealth ?? [10, 10]
  const [myE0, myE1] = opts.myEnergy ?? [0, 0]
  return makeState([
    {
      characters: [
        { id: ME.id, defId: ME.defId, health: myH0, energy: myE0, entities: opts.myEntities },
        { id: ME2.id, defId: ME2.defId, health: myH1, energy: myE1 },
      ],
      summons: opts.mySummons,
      damageLog: opts.myDamageLog,
    },
    {
      characters: [
        { id: OPP.id, defId: OPP.defId, health: oppH0 },
        { id: OPP2.id, defId: OPP2.defId, health: oppH1 },
      ],
      damageLog: opts.oppDamageLog,
    },
  ])
}

/** 一次「技能打对面」的标准帧：初始化 → 伤害 + DAMAGELOG → pushRoundSkillLog（+ 可选充能） */
function skillFrame(opts: {
  skillId: number
  oppDefId: number
  oppHealth: number
  oppId?: number
  energy?: number
  ko?: boolean
}): { initial: GameState; after: GameState; mutations: Mutation[] } {
  const oppId = opts.oppId ?? OPP.id
  const mutations: Mutation[] = [
    healthMutation({ id: oppId, defId: opts.oppDefId }, opts.oppHealth, "decrease"),
    damageLogMutation(),
    skillLogMutation(ME, opts.skillId),
  ]
  if (opts.energy !== undefined) {
    mutations.push(energyMutation(ME, opts.energy, "increase"))
  }
  const initial = board()
  const after = board({
    oppHealth: oppId === OPP.id ? [opts.oppHealth, 10] : [10, opts.oppHealth],
    myEnergy: [opts.energy ?? 0, 0],
    myDamageLog: 1,
  })
  return { initial, after, mutations }
}

// ── 单测 ─────────────────────────────────────────────────────────────

describe("sourceKindOfEntityType", () => {
  it("把实体类型映射到契约的 source_kind 词表", () => {
    expect(sourceKindOfEntityType("summon")).toBe("summon")
    expect(sourceKindOfEntityType("status")).toBe("status")
    expect(sourceKindOfEntityType("combatStatus")).toBe("status")
    expect(sourceKindOfEntityType("equipment")).toBe("card")
    expect(sourceKindOfEntityType("support")).toBe("card")
    expect(sourceKindOfEntityType("eventCard")).toBe("card")
    expect(sourceKindOfEntityType("???")).toBe("other")
  })
})

describe("computeEventAttribution — 技能伤害", () => {
  it("归属到 pushRoundSkillLog 的 skillId，并带上该技能的充能产出", () => {
    const frame = skillFrame({ skillId: 13062, oppDefId: OPP.defId, oppHealth: 7, energy: 1 })
    const entries = [entry(frame.initial, []), entry(frame.after, frame.mutations)]
    const report = computeEventAttribution(entries, 0, "g1")
    expect(report.schema_version).toBe("event_attr.v1")
    expect(report.game_id).toBe("g1")
    expect(report.side).toBe(0)
    expect(report.by_source).toEqual([
      {
        definition_id: 13062,
        source_kind: "skill",
        damage_dealt: 3,
        effective_damage: 3,
        healing_done: 0,
        energy_given: 1,
        ko_count: 0,
      },
    ])
    expect(report.totals).toEqual({
      damage_dealt: 3,
      effective_damage: 3,
      healing_done: 0,
      energy_given: 1,
      ko_count: 0,
    })
  })

  it("视角互换：同一帧 side=1 无产出（伤害施加方是 side 0）", () => {
    const frame = skillFrame({ skillId: 13062, oppDefId: OPP.defId, oppHealth: 7 })
    const entries = [entry(frame.initial, []), entry(frame.after, frame.mutations)]
    const report = computeEventAttribution(entries, 1, "g1")
    expect(report.by_source).toEqual([])
    expect(report.totals.damage_dealt).toBe(0)
  })

  it("斩杀：HP 归零的那次伤害记 ko_count", () => {
    const frame = skillFrame({ skillId: 14031, oppDefId: OPP.defId, oppHealth: 0 })
    const entries = [entry(frame.initial, []), entry(frame.after, frame.mutations)]
    const report = computeEventAttribution(entries, 0, "g1")
    expect(report.by_source).toHaveLength(1)
    expect(report.by_source[0].definition_id).toBe(14031)
    expect(report.by_source[0].damage_dealt).toBe(10)
    expect(report.by_source[0].ko_count).toBe(1)
    expect(report.totals.ko_count).toBe(1)
  })

  it("收官：changePhase → gameEnd 不是帧边界，收官一击归到 pushRoundSkillLog 的技能", () => {
    // 收官帧的真实 mutation 顺序（见 game_state_log entry：收官那一帧）：
    //   伤害 → pushPhaseDamageLog → … → changePhase{gameEnd} → setWinner → pushRoundSkillLog → switchTurn
    // 若在 changePhase 处 boundary()，待决的收官伤害会先被 null emitter 结掉 ⇒ 落 other。
    const mutations: Mutation[] = [
      healthMutation(OPP, 0, "decrease"),
      damageLogMutation(),
      { type: "changePhase", newPhase: "gameEnd" } as unknown as Mutation,
      { type: "setWinner", winner: 0 } as unknown as Mutation,
      skillLogMutation(ME, 13031),
      { type: "switchTurn" } as unknown as Mutation,
    ]
    const entries = [
      entry(board(), []),
      entry(board({ oppHealth: [0, 10], myDamageLog: 1 }), mutations),
    ]
    const report = computeEventAttribution(entries, 0, "g-finishing-blow")
    expect(report.by_source).toEqual([
      {
        definition_id: 13031,
        source_kind: "skill",
        damage_dealt: 10,
        effective_damage: 10,
        healing_done: 0,
        energy_given: 0,
        ko_count: 1,
      },
    ])
    expect(report.totals).toEqual({
      damage_dealt: 10,
      effective_damage: 10,
      healing_done: 0,
      energy_given: 0,
      ko_count: 1,
    })
  })

  it("豁免只限 gameEnd：其他 changePhase 仍是帧边界（收官前的伤害照旧落 other）", () => {
    // 对照臂：同一串变异，只把 changePhase 的目标相位换成 end ⇒ 帧边界语义保持，
    // 待决伤害在 pushRoundSkillLog 之前被结掉 ⇒ 落 other（no-emitter）。
    const mutations: Mutation[] = [
      healthMutation(OPP, 0, "decrease"),
      damageLogMutation(),
      { type: "changePhase", newPhase: "end" } as unknown as Mutation,
      skillLogMutation(ME, 13031),
    ]
    const entries = [
      entry(board(), []),
      entry(board({ oppHealth: [0, 10], myDamageLog: 1 }), mutations),
    ]
    const report = computeEventAttribution(entries, 0, "g-non-gameend-boundary")
    expect(report.totals.damage_dealt).toBe(10)
    expect(report.totals.ko_count).toBe(1)
    const other = report.by_source.find((row) => row.source_kind === "other")
    expect(other?.damage_dealt).toBe(10)
    expect(other?.ko_count).toBe(1)
  })

  it("多个技能各自聚合、按伤害降序、totals = 逐来源之和", () => {
    const entries = [
      entry(board(), []),
      entry(board({ oppHealth: [4, 10], myEnergy: [1, 0], myDamageLog: 1 }), [
        healthMutation(OPP, 4, "decrease"),
        damageLogMutation(),
        skillLogMutation(ME, 13061),
        energyMutation(ME, 1, "increase"),
      ]),
      entry(board({ oppHealth: [4, 6], myEnergy: [2, 0], myDamageLog: 2 }), [
        healthMutation(OPP2, 6, "decrease"),
        damageLogMutation(),
        skillLogMutation(ME, 13062),
        energyMutation(ME, 2, "increase"),
      ]),
    ]
    const report = computeEventAttribution(entries, 0, "g-multi")
    expect(report.by_source.map((row) => row.definition_id)).toEqual([13061, 13062])
    expect(report.by_source[0].damage_dealt).toBe(6)
    expect(report.by_source[1].damage_dealt).toBe(4)
    expect(report.by_source[0].source_kind).toBe("skill")
    expect(report.totals.damage_dealt).toBe(10)
    expect(report.totals.energy_given).toBe(2)
  })
})

describe("computeEventAttribution — 护盾 / 治疗 / 充能", () => {
  it("护盾吸收计入 damage_dealt、不计入 effective_damage", () => {
    const shield = { id: 900, defId: 300001, type: "status", vars: { shield: 2 } }
    const initial = board({ myEntities: [shield] })
    const after = board({
      oppHealth: [6, 10],
      myDamageLog: 1,
      myEntities: [{ ...shield, vars: { shield: 0 } }],
    })
    const entries = [
      entry(initial, []),
      entry(after, [
        shieldMutation({ id: 900, defId: 300001 }, 0),
        healthMutation(OPP, 6, "decrease"),
        damageLogMutation(),
        skillLogMutation(ME, 13061),
      ]),
    ]
    const report = computeEventAttribution(entries, 0, "g-shield")
    const row = report.by_source.find((r) => r.definition_id === 13061)!
    expect(row.damage_dealt).toBe(6) // 4 点进 HP + 2 点被护盾吃掉
    expect(row.effective_damage).toBe(4)
    expect(report.totals.damage_dealt - report.totals.effective_damage).toBe(2)
  })

  it("治疗归属当前 emitter（技能帧内），只记 healing_done", () => {
    const initial = board({ myHealth: [5, 10] })
    const after = board({ myHealth: [8, 10] })
    const entries = [
      entry(initial, []),
      entry(after, [
        skillLogMutation(ME, 13061),
        healthMutation(ME, 8, "increase"),
      ]),
    ]
    const report = computeEventAttribution(entries, 0, "g-heal")
    expect(report.by_source).toEqual([
      {
        definition_id: 13061,
        source_kind: "skill",
        damage_dealt: 0,
        effective_damage: 0,
        healing_done: 3,
        energy_given: 0,
        ko_count: 0,
      },
    ])
  })

  it("能量减少（爆发消耗）不计入 energy_given", () => {
    const initial = board({ myEnergy: [3, 0] })
    const after = board({ myEnergy: [0, 0] })
    const entries = [
      entry(initial, []),
      entry(after, [energyMutation(ME, 0, "decrease")]),
    ]
    const report = computeEventAttribution(entries, 0, "g-energy")
    expect(report.by_source).toEqual([])
    expect(report.totals.energy_given).toBe(0)
  })
})

describe("computeEventAttribution — 来源类别", () => {
  it("事件卡：removeEntity(eventCardPlayed) 之后的伤害归 card", () => {
    const card = { id: -500123, defId: 331301 }
    const initial = board()
    const after = board({ oppHealth: [8, 10], myDamageLog: 1 })
    const entries = [
      entry(initial, []),
      entry(after, [
        cardPlayedMutation(card, 0),
        healthMutation(OPP, 8, "decrease"),
        damageLogMutation(),
      ]),
    ]
    const report = computeEventAttribution(entries, 0, "g-card")
    expect(report.by_source).toEqual([
      {
        definition_id: 331301,
        source_kind: "card",
        damage_dealt: 2,
        effective_damage: 2,
        healing_done: 0,
        energy_given: 0,
        ko_count: 0,
      },
    ])
  })

  it("召唤物：usage 递减设为本帧来源（末回合召唤物伤害无 pushRoundSkillLog）", () => {
    const summon = { id: 950, defId: 300002, vars: { usage: 2 } }
    const initial = board({ mySummons: [summon] })
    const after = board({
      oppHealth: [7, 10],
      myDamageLog: 1,
      mySummons: [{ ...summon, vars: { usage: 1 } }],
    })
    const entries = [
      entry(initial, []),
      entry(after, [
        usageMutation({ id: 950, defId: 300002 }, "usage", 1),
        healthMutation(OPP, 7, "decrease"),
        damageLogMutation(),
      ]),
    ]
    const report = computeEventAttribution(entries, 0, "g-summon")
    expect(report.by_source).toEqual([
      {
        definition_id: 300002,
        source_kind: "summon",
        damage_dealt: 3,
        effective_damage: 3,
        healing_done: 0,
        energy_given: 0,
        ko_count: 0,
      },
    ])
  })

  it("反应：同 entry 只有 pushPhaseReactionLog 时落 reaction（defId 不可读 ⇒ 0）", () => {
    const initial = board()
    const after = board({ oppHealth: [0, 10], myDamageLog: 1 })
    const entries = [
      entry(initial, []),
      entry(after, [
        healthMutation(OPP, 0, "decrease"),
        damageLogMutation(),
        reactionLogMutation(),
      ]),
    ]
    const report = computeEventAttribution(entries, 0, "g-reaction")
    expect(report.by_source).toEqual([
      {
        definition_id: UNKNOWN_DEFINITION_ID,
        source_kind: "reaction",
        damage_dealt: 10,
        effective_damage: 10,
        healing_done: 0,
        energy_given: 0,
        ko_count: 1,
      },
    ])
    expect(report.warnings.some((line) => line.includes("reaction"))).toBe(true)
  })

  it("无法归因：无 emitter 的跨 entry 伤害落 other 并记 warning", () => {
    const initial = board()
    const after = board({ oppHealth: [9, 10], myDamageLog: 1 })
    const entries = [
      entry(initial, []),
      entry(after, [healthMutation(OPP, 9, "decrease"), damageLogMutation()]),
    ]
    const report = computeEventAttribution(entries, 0, "g-other")
    expect(report.by_source).toEqual([
      {
        definition_id: UNKNOWN_DEFINITION_ID,
        source_kind: "other",
        damage_dealt: 1,
        effective_damage: 1,
        healing_done: 0,
        energy_given: 0,
        ko_count: 0,
      },
    ])
    expect(
      report.warnings.some((line) => line.includes("无法机械归因到来源")),
    ).toBe(true)
  })
})

describe("computeEventAttribution — 快照差分补记（变异流丢事件）", () => {
  it("HP 变化不在变异流里时按快照差额补录，保证 totals 与快照闭合", () => {
    const initial = board()
    // entry #1 的 e 只有相位簿记，但快照里对面掉了 5 血并倒下一个角色
    const after = board({ oppHealth: [5, 0] })
    const entries = [
      entry(initial, []),
      entry(after, [{ type: "clearPhaseLogs" } as unknown as Mutation]),
    ]
    const report = computeEventAttribution(entries, 0, "g-gap")
    expect(report.totals.damage_dealt).toBe(15)
    expect(report.totals.effective_damage).toBe(15)
    expect(report.totals.ko_count).toBe(1)
    const other = report.by_source.find((row) => row.source_kind === "other")!
    expect(other.definition_id).toBe(UNKNOWN_DEFINITION_ID)
    expect(other.damage_dealt).toBe(15)
    expect(other.ko_count).toBe(1)
    expect(report.warnings.some((line) => line.includes("不在变异流内"))).toBe(true)
  })

  it("能量变化不在变异流里时同样补记充能", () => {
    const initial = board({ myEnergy: [0, 0] })
    const after = board({ myEnergy: [2, 0] })
    const entries = [entry(initial, []), entry(after, [])]
    const report = computeEventAttribution(entries, 0, "g-gap-energy")
    expect(report.totals.energy_given).toBe(2)
    expect(report.warnings.some((line) => line.includes("不在变异流内"))).toBe(true)
  })
})

describe("computeEventAttribution — 退化与告警", () => {
  it("空日志：空报告 + warning，不抛错", () => {
    const report = computeEventAttribution([], 0, "g-empty")
    expect(report.by_source).toEqual([])
    expect(report.totals.damage_dealt).toBe(0)
    expect(report.warnings.some((line) => line.includes("状态日志为空"))).toBe(true)
  })

  it("相位快照（无变异、无 HP 变化）不产生来源行", () => {
    const state = board()
    const report = computeEventAttribution(
      [entry(state, []), entry(state, [{ type: "switchTurn" } as unknown as Mutation])],
      0,
      "g-quiet",
    )
    expect(report.by_source).toEqual([])
  })

  it("口径行始终出现在 warnings 末尾", () => {
    const report = computeEventAttribution([], 1, "g-note")
    expect(report.warnings.at(-1)).toContain("damage_dealt")
  })
})

describe("phaseDamageLogLengths / resolveDamageLogOwners", () => {
  it("读 players[*].phaseDamageLog 长度，缺字段退化为 0", () => {
    expect(phaseDamageLogLengths(board({ myDamageLog: 2, oppDamageLog: 1 }))).toEqual([2, 1])
    expect(phaseDamageLogLengths({} as unknown as GameState)).toEqual([0, 0])
  })

  it("单侧增长 ⇒ 施加方精确；配对按「push 紧跟伤害事件」", () => {
    const who = new Map<number, 0 | 1>([
      [100, 0],
      [200, 1],
    ])
    const mutations = [
      healthMutation(OPP, 7, "decrease"),
      damageLogMutation(),
      healthMutation(OPP, 4, "decrease"),
      damageLogMutation(),
    ]
    const owners = resolveDamageLogOwners(mutations, who, [0, 0], [0, 2])
    expect(owners.owners).toEqual([1, 1])
    expect(owners.priorSides).toBe(0)
    expect(owners.unmatchedPushes).toBe(0)
  })

  it("双方日志都增长 ⇒ 按「伤害打对方」先验做确定性指派并标记 ambiguous", () => {
    const who = new Map<number, 0 | 1>([
      [100, 0],
      [200, 1],
    ])
    const mutations = [
      healthMutation(OPP, 7, "decrease"),
      damageLogMutation(),
      healthMutation(ME, 7, "decrease"),
      damageLogMutation(),
    ]
    const owners = resolveDamageLogOwners(mutations, who, [0, 0], [1, 1])
    expect(owners.owners).toEqual([0, 1])
    expect(owners.ambiguous).toBe(true)
  })

  it("entry 含 clearPhaseLogs ⇒ 差分不可信，落「打对方」先验并计数 priorSides", () => {
    const who = new Map<number, 0 | 1>([[200, 1]])
    const mutations = [
      healthMutation(OPP, 7, "decrease"),
      damageLogMutation(),
      { type: "clearPhaseLogs" } as unknown as Mutation,
    ]
    const owners = resolveDamageLogOwners(mutations, who, [0, 0], [0, 0])
    expect(owners.owners).toEqual([0])
    expect(owners.priorSides).toBe(1)
  })

  it("push 多于伤害事件 ⇒ 记 unmatchedPushes；日志余量留给快照补记", () => {
    const who = new Map<number, 0 | 1>([[200, 1]])
    const mutations = [healthMutation(OPP, 7, "decrease"), damageLogMutation(), damageLogMutation()]
    const owners = resolveDamageLogOwners(mutations, who, [0, 0], [0, 2])
    expect(owners.unmatchedPushes).toBe(1)
    expect(owners.owners).toEqual([1])
    expect(owners.leftoverSides).toEqual([1])
  })
})

// ── 真实日志集成测试（fixture 缺失 ⇒ 跳过）────────────────────────────

const TESTDATA_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../../output/attribution-testdata",
)

function listFixtureGames(): string[] {
  if (!existsSync(TESTDATA_DIR)) return []
  try {
    return readdirSync(TESTDATA_DIR)
      .filter((name) => /^game-\d+$/.test(name))
      .filter((name) => existsSync(join(TESTDATA_DIR, name, "game_state_log.json")))
      .sort()
  } catch {
    return []
  }
}

/** 快照口径的每侧 HP 损失 / 归零数（与变异流无关，作为闭合基准） */
function snapshotLoss(logPath: string): {
  hpLoss: [number, number]
  ko: [number, number]
  entries: number
} {
  const raw = JSON.parse(readFileSync(logPath, "utf-8")) as {
    log: { s: unknown }[]
  }
  const hpLoss: [number, number] = [0, 0]
  const ko: [number, number] = [0, 0]
  // 用 deserialize 拿真实快照（store 引用需解引用；core 已提供）
  const entries = deserializeGameStateLog(
    getData(CURRENT_VERSION),
    raw as never,
  )
  let previous = new Map<number, { health: number; who: 0 | 1 }>()
  entries.forEach((logEntry, index) => {
    const current = new Map<number, { health: number; who: 0 | 1 }>()
    ;([0, 1] as const).forEach((who) => {
      for (const character of logEntry.state.players[who].characters) {
        current.set(character.id, { health: character.variables.health, who })
      }
    })
    if (index > 0) {
      for (const [id, now] of current) {
        const before = previous.get(id)
        if (before === undefined) continue
        if (now.health < before.health) {
          // 损失记在「承受方」头上
          hpLoss[now.who] += before.health - now.health
          if (before.health > 0 && now.health === 0) ko[now.who] += 1
        }
      }
    }
    previous = current
  })
  return { hpLoss, ko, entries: entries.length }
}

const fixtures = listFixtureGames()

describe.skipIf(fixtures.length === 0)("computeEventAttribution — 真实 game_state_log 集成", () => {
  it.each(fixtures)("%s：来源归因与快照闭合", (game) => {
    const logPath = join(TESTDATA_DIR, game, "game_state_log.json")
    const raw = JSON.parse(readFileSync(logPath, "utf-8")) as never
    const entries = deserializeGameStateLog(getData(CURRENT_VERSION), raw)
    expect(entries.length).toBeGreaterThan(0)

    const report0 = computeEventAttribution(entries, 0, game)
    const report1 = computeEventAttribution(entries, 1, game)
    expect(report0.schema_version).toBe("event_attr.v1")
    expect(report0.side).toBe(0)
    expect(report1.side).toBe(1)

    // totals = 逐来源求和
    for (const report of [report0, report1]) {
      const sum = report.by_source.reduce(
        (acc, row) => ({
          damage_dealt: acc.damage_dealt + row.damage_dealt,
          effective_damage: acc.effective_damage + row.effective_damage,
          healing_done: acc.healing_done + row.healing_done,
          energy_given: acc.energy_given + row.energy_given,
          ko_count: acc.ko_count + row.ko_count,
        }),
        {
          damage_dealt: 0,
          effective_damage: 0,
          healing_done: 0,
          energy_given: 0,
          ko_count: 0,
        },
      )
      expect(report.totals).toEqual(sum)
      expect(report.totals.effective_damage).toBeLessThanOrEqual(
        report.totals.damage_dealt,
      )
      for (const row of report.by_source) {
        expect(row.effective_damage).toBeLessThanOrEqual(row.damage_dealt)
        expect(row.source_kind).not.toBe("")
      }
    }

    // 闭合不变式：side s 的 effective_damage = 对方(side 1-s)角色在快照上的 HP 损失
    const { hpLoss, ko } = snapshotLoss(logPath)
    expect(report0.totals.effective_damage).toBe(hpLoss[1])
    expect(report1.totals.effective_damage).toBe(hpLoss[0])
    // 斩杀闭合：两侧 ko_count 之和 = 快照里 HP 归零的角色数
    expect(report0.totals.ko_count + report1.totals.ko_count).toBe(ko[0] + ko[1])
    // 真实日志里至少有一条能机械归到具体来源（技能/卡/召唤物/状态）
    expect(
      report0.by_source.filter((row) => row.source_kind !== "other").length +
        report1.by_source.filter((row) => row.source_kind !== "other").length,
    ).toBeGreaterThan(0)
    // game_id / side 回填
    expect(report0.game_id).toBe(game)
  })

  it("同一份日志两视角互补（totals 不重复）", () => {
    const game = fixtures[0]
    const raw = JSON.parse(
      readFileSync(join(TESTDATA_DIR, game, "game_state_log.json"), "utf-8"),
    ) as never
    const entries = deserializeGameStateLog(getData(CURRENT_VERSION), raw)
    const report0 = computeEventAttribution(entries, 0, game)
    const report1 = computeEventAttribution(entries, 1, game)
    const { hpLoss } = snapshotLoss(join(TESTDATA_DIR, game, "game_state_log.json"))
    expect(report0.totals.effective_damage).toBe(hpLoss[1])
    expect(report1.totals.effective_damage).toBe(hpLoss[0])
    expect(report0.totals.effective_damage + report1.totals.effective_damage).toBe(
      hpLoss[0] + hpLoss[1],
    )
  })
})
