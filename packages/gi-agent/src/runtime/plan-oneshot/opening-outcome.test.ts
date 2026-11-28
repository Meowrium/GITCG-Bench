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
 * opening-outcome 单测（L0 读数器验收，设计 OPENING-EVIDENCE-DESIGN.md §3.1）：
 * 两腿（变异流 / 旧 run 快照差分）、**首次掉血不漏计**（初始状态预置 lastHealth）、
 * 逐侧归属（己方 hurt vs 对手 dealt）、首发轨迹（换下/阵亡回合）、留牌打出数（多重集）、
 * 骰面可用率口径、opening 决策点覆盖账（lean/full 两形态）、队列聚合。
 *
 * 数据全部手工构造最小快照/变异片段，不依赖 output/ 下的大产物。
 */

import { describe, expect, it } from "vitest"
import {
  alignOpeningPoints,
  diceFaceUsable,
  OPENING_DICE_TYPE_BY_NAME,
  openingOutcomeOf,
  summarizeOpeningOutcomes,
  type OpeningOutcomeMutation,
  type OpeningOutcomeBurstTarget,
  type OpeningOutcomePlayerState,
  type OpeningOutcomeRow,
  type OpeningOutcomeSnapshot,
} from "./opening-outcome.js"

// ── 最小片段构造器 ────────────────────────────────────────────────────

interface CharSpec {
  id: number
  defId: number
  health: number
  alive?: number
  /** P0-3：能量读数（缺省 = 旧合成输入无能量 ⇒ `energyAtRoundEnd` 落 null） */
  energy?: number
}

function player(
  who: number,
  activeId: number | null,
  chars: readonly CharSpec[],
  dice: readonly number[] = [],
  hand: readonly number[] = [],
): OpeningOutcomePlayerState {
  return {
    who,
    activeCharacterId: activeId,
    dice,
    characters: chars.map((c) => ({
      id: c.id,
      defId: c.defId,
      health: c.health,
      alive: c.alive ?? 1,
      ...(c.energy !== undefined ? { energy: c.energy } : {}),
    })),
    handDefIds: hand,
  }
}

function snap(
  roundNumber: number,
  phase: string,
  players: readonly OpeningOutcomePlayerState[],
): OpeningOutcomeSnapshot {
  return { roundNumber, phase, players }
}

/** modifyEntityVar(health) 变异（结果值形态，与 core 的 mutation 一致） */
function healthMut(entityId: number, health: number): OpeningOutcomeMutation {
  return { type: "modifyEntityVar", varName: "health", entityId, health }
}

/** 每局前 3 个快照的骨架：两次选择 + R1 末 */
function baseInput(over: {
  mutations?: OpeningOutcomeMutation[][]
  snapshots?: OpeningOutcomeSnapshot[]
  firstActiveDefId?: number | null
  mulliganTossedDefIds?: number[] | null
  playedCardDefIdsR1?: number[]
  rerollKeepElements?: string[]
  winner?: 0 | 1 | null
  rounds?: number
  burstTarget?: OpeningOutcomeBurstTarget | null
} = {}) {
  const me = [player(0, 101, [{ id: 101, defId: 1305, health: 10 }, { id: 102, defId: 1209, health: 10 }, { id: 103, defId: 1111, health: 10 }], [3, 3], [3101, 3102, 3103])]
  const opp = [player(1, 201, [{ id: 201, defId: 1104, health: 10 }, { id: 202, defId: 1201, health: 10 }, { id: 203, defId: 1202, health: 10 }], [1, 1])]
  return {
    side: 0 as const,
    snapshots: over.snapshots ?? [
      snap(0, "initActives", [...me, ...opp]),
      snap(1, "action", [...me, ...opp]),
      snap(1, "end", [...me, ...opp]),
    ],
    mutations: over.mutations ?? [[], [], []],
    firstActiveDefId: over.firstActiveDefId === undefined ? 1305 : over.firstActiveDefId,
    mulliganTossedDefIds: over.mulliganTossedDefIds === undefined ? [] : over.mulliganTossedDefIds,
    ...(over.playedCardDefIdsR1 !== undefined ? { playedCardDefIdsR1: over.playedCardDefIdsR1 } : {}),
    ...(over.rerollKeepElements !== undefined ? { rerollKeepElements: over.rerollKeepElements } : {}),
    winner: over.winner ?? 0,
    rounds: over.rounds ?? 3,
    ...(over.burstTarget !== undefined ? { burstTarget: over.burstTarget } : {}),
  }
}

describe("掉血归因：变异流腿（首选）", () => {
  it("用初始状态预置 lastHealth ⇒ 每个角色的**首次**掉血不被漏计", () => {
    // 101 掉 2、102 掉 3、201（对手）掉 4；全部在生成 R1 末快照的那一批里
    const input = baseInput({
      mutations: [[], [], [healthMut(101, 8), healthMut(102, 7), healthMut(201, 6)]],
    })
    const row = openingOutcomeOf(input)
    expect(row.basis).toBe("mutations")
    expect(row.hurtR1).toBe(5)
    expect(row.dealtR1).toBe(4)
  })

  it("只数**下降**（治疗不回冲）；回合过滤按 `e` 之后那个快照（R2 的伤害不进 R1）", () => {
    const input = baseInput({
      snapshots: [
        snap(0, "initActives", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
        snap(1, "end", [player(0, 101, [{ id: 101, defId: 1305, health: 8 }]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
        snap(2, "end", [player(0, 101, [{ id: 101, defId: 1305, health: 6 }]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
      ],
      // 批 0 = 治疗（12 > 10 ⇒ delta 为负，不计）；批 1 = R1 掉 4；批 2 = R2 掉 2（不进 R1）
      mutations: [[healthMut(101, 12)], [healthMut(101, 8)], [healthMut(101, 6)]],
    })
    const row = openingOutcomeOf(input)
    expect(row.hurtR1).toBe(4)
  })

  it("差值是「本次变异之前的值 − 结果值」⇒ 治疗后的掉血按**治愈后的峰值**算（与取证脚本同语义）", () => {
    const input = baseInput({
      snapshots: [
        snap(0, "initActives", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
        snap(1, "end", [player(0, 101, [{ id: 101, defId: 1305, health: 9 }]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
      ],
      mutations: [[healthMut(101, 12)], [healthMut(101, 9)]],
    })
    // 10 → 12（治疗，忽略）→ 9：该次伤害 = 12 − 9 = 3
    expect(openingOutcomeOf(input).hurtR1).toBe(3)
  })
})

describe("掉血归因：旧 run 回落腿（e 恒为空）", () => {
  it("全部变异批为空 ⇒ 走相邻快照差分，且口径与变异腿一致（只数下降）", () => {
    const input = baseInput({
      snapshots: [
        snap(0, "initActives", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }, { id: 102, defId: 1209, health: 10 }]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
        snap(1, "end", [player(0, 101, [{ id: 101, defId: 1305, health: 8 }, { id: 102, defId: 1209, health: 7 }]), player(1, 201, [{ id: 201, defId: 1104, health: 6 }])]),
      ],
      mutations: [[], []],
    })
    const row = openingOutcomeOf(input)
    expect(row.basis).toBe("snapshot-diff")
    expect(row.hurtR1).toBe(5)
    expect(row.dealtR1).toBe(4)
  })

  it("无快照 ⇒ basis = none，端点恒 0（不编造）", () => {
    const row = openingOutcomeOf({ ...baseInput(), snapshots: [], mutations: [] })
    expect(row.basis).toBe("none")
    expect(row.hurtR1).toBe(0)
    expect(row.diceLeftR1).toBeNull()
  })
})

describe("首发轨迹与 R1 末端点", () => {
  const me = (hp: Record<number, number>, activeId: number | null, dice: number[]) => player(
    0,
    activeId,
    Object.entries(hp).map(([id, health]) => ({ id: Number(id), defId: 1305, health })),
    dice,
  )
  it("leftFieldRound / defeatedRound 取首发角色轨迹；R1 末快照取 end 优先", () => {
    const input = baseInput({
      snapshots: [
        snap(1, "action", [me({ 101: 10, 102: 10 }, 101, [3]), player(1, 201, [{ id: 201, defId: 1104, health: 8 }])]),
        snap(1, "end", [me({ 101: 8, 102: 10 }, 101, [3, 3]), player(1, 201, [{ id: 201, defId: 1104, health: 8 }])]),
        snap(2, "end", [me({ 101: 8, 102: 10 }, 102, [2]), player(1, 201, [{ id: 201, defId: 1104, health: 8 }])]),
        snap(3, "end", [me({ 101: 0, 102: 10 }, 102, []), player(1, 201, [{ id: 201, defId: 1104, health: 8 }])]),
      ],
    })
    const row = openingOutcomeOf(input)
    expect(row.firstActiveEntityId).toBe(101)
    expect(row.actHpEndR1).toBe(8)
    expect(row.actDefEndR1).toBe(1305)
    expect(row.leftFieldRound).toBe(2)
    expect(row.defeatedRound).toBe(3)
  })

  it("reroll keepElements 决定骰面可用率（omni 恒可用；未给 keepElements = omni-only）", () => {
    const input = baseInput({
      snapshots: [
        snap(1, "end", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }], [3, 2, 8, 6]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
      ],
      rerollKeepElements: ["pyro", "hydro", "omni"],
    })
    const row = openingOutcomeOf(input)
    expect(row.diceLeftR1).toBe(4)
    // 3=pyro ✓、2=hydro ✓、8=omni ✓、6=geo ✗
    expect(row.diceUsableR1).toBe(3)
    expect(diceFaceUsable(6, ["pyro"])).toBe(false)
    expect(OPENING_DICE_TYPE_BY_NAME.pyro).toBe(3)
  })
})

describe("keptCardsPlayedR1（mulligan 主端点的分子侧）", () => {
  it("多重集扣减：换出的牌不算留牌；留牌里 R1 打出的才计数", () => {
    const input = baseInput({
      snapshots: [
        snap(0, "initHands", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }], [], [3101, 3101, 3102]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
        snap(1, "end", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }], [], []), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
      ],
      mulliganTossedDefIds: [3101],
      playedCardDefIdsR1: [3101, 3102, 3103],
    })
    // 留牌多重集 = {3101:1, 3102:1} ⇒ 3101 ✓、3102 ✓、3103（不在手牌）✗
    expect(openingOutcomeOf(input).keptCardsPlayedR1).toBe(2)
  })

  it("**手牌参照 = 首个手牌非空的快照**：首个快照是 initHands 发牌前（hands 为空）⇒ 不得据此恒判 0", () => {
    const input = baseInput({
      snapshots: [
        // 实测形态：snapshots[0] = phase initHands、hands 为空（发牌之前）
        snap(0, "initHands", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }], [], []), player(1, 201, [{ id: 201, defId: 1104, health: 10 }], [], [])]),
        snap(0, "initHands", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }], [], [3101, 3102, 3103]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }], [], [])]),
        snap(1, "end", [player(0, 101, [{ id: 101, defId: 1305, health: 10 }], [], [3102]), player(1, 201, [{ id: 201, defId: 1104, health: 10 }])]),
      ],
      mulliganTossedDefIds: [3101],
      playedCardDefIdsR1: [3101, 3103],
    })
    // 留牌 = {3102, 3103}；R1 打出 3101（已换出 ✗）与 3103（✓）⇒ 1
    expect(openingOutcomeOf(input).keptCardsPlayedR1).toBe(1)
  })

  it("换牌未知（trace 不可得）= null，不得当作 0", () => {
    const input = baseInput({ mulliganTossedDefIds: null, playedCardDefIdsR1: [3101] })
    const row = openingOutcomeOf(input)
    expect(row.keptCardsPlayedR1).toBeNull()
    expect(row.mulliganTossedCount).toBeNull()
  })
})

describe("alignOpeningPoints（opening 决策点覆盖账）", () => {
  it("lean（sigHash 指针）与 full（就地哈希）同口径；同哈希 FIFO 消费", () => {
    const hashOf = (sig: string) => `h:${sig}`
    const coverage = alignOpeningPoints(
      [
        { method: "chooseActive", sigHash: "h:a" },
        { method: "switchHands", sigHash: "h:b" },
        { method: "rerollDice", sigHash: "h:missing" },
        { method: "rerollDice", stateSignature: "c" },
        { method: "action", sigHash: "h:a" },
      ],
      ["h:a", "h:b", "h:c"],
      hashOf,
    )
    const by = (m: string) => coverage.find((c) => c.method === m)
    expect(by("chooseActive")).toEqual({ method: "chooseActive", entries: 1, matched: 1 })
    expect(by("switchHands")).toEqual({ method: "switchHands", entries: 1, matched: 1 })
    // reroll: 一条 sigHash 匹配不到（lean 的实测形态 0/48），一条 full 签名命中 ⇒ 1/2
    expect(by("reroll")).toEqual({ method: "reroll", entries: 2, matched: 1 })
    // action 条目不进 opening 账
    expect(coverage).toHaveLength(3)
  })

  it("同上哈希的两个点按 FIFO 各消费一个快照（不重复用同一快照）", () => {
    const coverage = alignOpeningPoints(
      [{ method: "chooseActive", sigHash: "h:a" }, { method: "chooseActive", sigHash: "h:a" }],
      ["h:a"],
      (s) => s,
    )
    expect(coverage[0]).toEqual({ method: "chooseActive", entries: 2, matched: 1 })
  })
})

describe("summarizeOpeningOutcomes（L0 描述层聚合）", () => {
  const rowOf = (defId: number | null, hurt: number, winner: 0 | 1, leftFieldRound: number | null): OpeningOutcomeRow => ({
    side: 0,
    firstActiveDefId: defId,
    firstActiveEntityId: 101,
    hurtR1: hurt,
    dealtR1: 5,
    actHpEndR1: 10 - hurt,
    actDefEndR1: defId,
    diceLeftR1: 1,
    diceUsableR1: 1,
    diceFacesR1: [3],
    leftFieldRound,
    defeatedRound: null,
    keptCardsPlayedR1: 1,
    mulliganTossedDefIds: [],
    mulliganTossedCount: 0,
    actionsR1: 3,
    winner,
    rounds: 5,
    basis: "mutations",
    mechanics: {
      dealtThroughR3: 5,
      dealtByRound: [5, 0, 0],
      chongyunEInR2: null,
      frostFieldAtR3Start: null,
      sayuWolfBeforeR3: 0,
      sayuDealtThroughR3: 0,
      freezeR2R3: null,
      yelanBurstByT2End: null,
      notes: [],
    },
  })

  it("按首发 defId 分 cohort，wins/受伤分布/离场计数逐项可核", () => {
    const profile = summarizeOpeningOutcomes([
      rowOf(1305, 2, 0, 4),
      rowOf(1305, 4, 1, 2),
      rowOf(1209, 3, 0, null),
    ])
    expect(profile.games).toBe(3)
    expect(profile.wins).toBe(2)
    expect(profile.losses).toBe(1)
    expect(profile.cohorts).toHaveLength(2)
    expect(profile.cohorts[0]).toMatchObject({ firstActiveDefId: 1305, games: 2, wins: 1, hurtR1: [2, 4], leftFieldByRound4: 2 })
    expect(profile.cohorts[1]).toMatchObject({ firstActiveDefId: 1209, games: 1, wins: 1 })
    expect(profile.bases).toEqual(["mutations"])
  })
})

describe("P0-3 通用爆发读数：energyAtRoundEnd / burstRound", () => {
  const target: OpeningOutcomeBurstTarget = { characterDefId: 1209, burstSkillId: 12093 }

  const skillMut = (callerId: number, callerDefId: number, skillId: number): OpeningOutcomeMutation => ({
    type: "pushRoundSkillLog",
    callerId,
    callerDefId,
    skillId,
  })

  /** 四快照形态：R1 末 1209 有 1 能 → R2 末 3 能 → R3 末 2 能（前后台各一名同 defId 的对手角色） */
  const fourRoundInput = () => baseInput({
    snapshots: [
      snap(0, "initActives", [
        player(0, 101, [{ id: 101, defId: 1305, health: 10, energy: 0 }, { id: 102, defId: 1209, health: 10, energy: 0 }, { id: 103, defId: 1111, health: 10, energy: 0 }]),
        player(1, 201, [{ id: 201, defId: 1104, health: 10, energy: 0 }, { id: 202, defId: 1209, health: 10, energy: 0 }, { id: 203, defId: 1202, health: 10, energy: 0 }]),
      ]),
      snap(1, "end", [
        player(0, 101, [{ id: 101, defId: 1305, health: 10, energy: 2 }, { id: 102, defId: 1209, health: 10, energy: 1 }, { id: 103, defId: 1111, health: 10, energy: 0 }]),
        player(1, 201, [{ id: 201, defId: 1104, health: 10, energy: 1 }, { id: 202, defId: 1209, health: 10, energy: 0 }, { id: 203, defId: 1202, health: 10, energy: 0 }]),
      ]),
      snap(2, "end", [
        player(0, 102, [{ id: 101, defId: 1305, health: 10, energy: 1 }, { id: 102, defId: 1209, health: 10, energy: 3 }, { id: 103, defId: 1111, health: 10, energy: 0 }]),
        player(1, 201, [{ id: 201, defId: 1104, health: 10, energy: 2 }, { id: 202, defId: 1209, health: 10, energy: 1 }, { id: 203, defId: 1202, health: 10, energy: 0 }]),
      ]),
      snap(3, "end", [
        player(0, 102, [{ id: 101, defId: 1305, health: 10, energy: 0 }, { id: 102, defId: 1209, health: 10, energy: 2 }, { id: 103, defId: 1111, health: 10, energy: 1 }]),
        player(1, 201, [{ id: 201, defId: 1104, health: 10, energy: 1 }, { id: 202, defId: 1209, health: 10, energy: 2 }, { id: 203, defId: 1202, health: 10, energy: 1 }]),
      ]),
    ],
    mutations: [
      [],
      [],
      [skillMut(102, 1209, 12093)],
      // 对手侧同一角色 defId / 同一技能 id：归属侧是 1 ⇒ 不计入本人的 burstRound
      [skillMut(202, 1209, 12093)],
    ],
    burstTarget: target,
  })

  it("逐回合末快照能量（键 = 回合号）+ 首次开大回合（对手侧同事件不计）", () => {
    const row = openingOutcomeOf(fourRoundInput())
    expect(row.mechanics.energyAtRoundEnd).toEqual({ 1: 1, 2: 3, 3: 2 })
    expect(row.mechanics.burstRound).toBe(2)
  })

  it("缺数据 = null，不补 0：未到回合不落键；旧合成输入无能量 ⇒ 该回合 null", () => {
    const input = baseInput({
      snapshots: [
        snap(0, "initActives", [
          player(0, 101, [{ id: 101, defId: 1305, health: 10 }, { id: 102, defId: 1209, health: 10 }]),
          player(1, 201, [{ id: 201, defId: 1104, health: 10 }]),
        ]),
        snap(1, "end", [
          player(0, 101, [{ id: 101, defId: 1305, health: 10 }, { id: 102, defId: 1209, health: 10 }]),
          player(1, 201, [{ id: 201, defId: 1104, health: 10 }]),
        ]),
      ],
      mutations: [[], []],
      burstTarget: target,
    })
    const row = openingOutcomeOf(input)
    // R1 已到达但快照没有 energy 键 ⇒ null（不是 0）；R2 从未到达 ⇒ 不落键
    expect(row.mechanics.energyAtRoundEnd).toEqual({ 1: null })
    expect(row.mechanics.burstRound).toBeNull()
    expect(row.mechanics.notes.some((n) => n.includes("round-2 energy window unreadable"))).toBe(true)
  })

  it("无 burstTarget ⇒ 空对象 / null（无读数），notes 明说不是 0", () => {
    const row = openingOutcomeOf(baseInput())
    expect(row.mechanics.energyAtRoundEnd).toEqual({})
    expect(row.mechanics.burstRound).toBeNull()
    expect(row.mechanics.notes.some((n) => n.includes("no burst target"))).toBe(true)
  })
})
