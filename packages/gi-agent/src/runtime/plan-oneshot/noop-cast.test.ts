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
 * noop-cast 单测（P1-3 验收）：符号方向（造成伤害 ≠ 零收益）/ 纯挂状态技能
 * （13052 类：重施 = 零收益、挂上状态 = 有收益，用 boardDelta 判）/ side=1 视角
 * （同一对快照在两侧给出相反判定 ⇒ 固定 side=0 会丢半样本）/ 空输入退化 /
 * 逐技能·逐规则·逐局聚合 / 渲染。
 *
 * 2026-10-09 增 L1-7 段（清单 `output/attribution-testdata/_audit-infra/L1-CHECKLISTS.md`）：
 * tempo/info 类（调和 / 换人）不被判零收益、单列读数；useSkill 旧口径回归。
 *
 * 数据全部**手工构造最小 trace 片段**，不依赖 output/ 下的大文件
 * （口径见 docs/plans/2026-09-17-decision-precision-progress.md §5 P1-3 / §6.1）。
 */

import { describe, expect, it } from "vitest"
import {
  aggregateNoopCasts,
  classifyNoopCastAction,
  isTempoInfoActionCase,
  isZeroEffectCast,
  knownEnergyDelta,
  noopCastDeltasOf,
  NOOP_CAST_ENERGY_UNKNOWN,
  NOOP_CAST_GUARDS,
  NOOP_CAST_TEMPO_INFO_ACTION_CASES,
  renderNoopCastLine,
  renderNoopCastMarkdown,
  viewBoardCount,
  viewTotalHp,
  type NoopCastActionRow,
  type NoopCastStateView,
} from "./noop-cast.js"

// ── 最小视角片段构造器 ────────────────────────────────────────────────

interface SideSpec {
  /** 出战角色 id（缺省 1）；显式 null = 无出战角色 */
  activeId?: number | null
  /** 逐角色血量（下标 i ⇒ 角色 id = i + 1） */
  hp?: number[]
  energy?: number[]
  /** 逐角色的附着实体条数 */
  entity?: number[]
  summon?: number
  support?: number
  combatStatus?: number
}

function sideView(spec: SideSpec) {
  const hp = spec.hp ?? [10]
  const activeId = spec.activeId === undefined ? 1 : spec.activeId
  return {
    ...(activeId === null ? {} : { activeCharacterId: activeId }),
    character: hp.map((h, i) => ({
      id: i + 1,
      health: h,
      energy: spec.energy?.[i] ?? 0,
      entity: Array.from({ length: spec.entity?.[i] ?? 0 }, (_, k) => ({ id: k })),
    })),
    summon: Array.from({ length: spec.summon ?? 0 }, (_, k) => ({ id: k })),
    support: Array.from({ length: spec.support ?? 0 }, (_, k) => ({ id: k })),
    combatStatus: Array.from({ length: spec.combatStatus ?? 0 }, (_, k) => ({ id: k })),
  }
}

/** 双人视角快照（player[0] / player[1]） */
function stateView(mine: SideSpec, opp: SideSpec): NoopCastStateView {
  return { player: [sideView(mine), sideView(opp)] }
}

function skillRow(partial: Partial<NoopCastActionRow> & { skillDefId: number }): NoopCastActionRow {
  return {
    game: "game-0001",
    side: 0,
    actionCase: "useSkill",
    oppHpDelta: 0,
    boardDelta: 0,
    energyDelta: 0,
    ...partial,
  }
}

/** 任意动作类别的行（L1-7：调和 / 换人 / playCard…；无 skillDefId） */
function actionRow(partial: Partial<NoopCastActionRow> & { actionCase: string }): NoopCastActionRow {
  return {
    game: "game-0001",
    side: 0,
    oppHpDelta: 0,
    boardDelta: 0,
    energyDelta: 0,
    ...partial,
  }
}

// ── 符号方向（铁律）──────────────────────────────────────────────────

describe("符号方向（铁律：oppHpDelta = totalHp(after) − totalHp(before)，对手掉血为负）", () => {
  it("造成伤害 ≠ 零收益（旧版用 oppHpDelta > 0 当有效果，把伤害判成零效果）", () => {
    expect(isZeroEffectCast({ oppHpDelta: -2, boardDelta: 0, energyDelta: 0 })).toBe(false)
    expect(isZeroEffectCast({ oppHpDelta: -1, boardDelta: 0 })).toBe(false)
  })

  it("对手未掉血（含 +2 = 对手回血/己方治疗）且场面与充能未增 ⇒ 零收益", () => {
    expect(isZeroEffectCast({ oppHpDelta: 0, boardDelta: 0, energyDelta: 0 })).toBe(true)
    // 方向反了的反例：正 delta 不是"有效果"
    expect(isZeroEffectCast({ oppHpDelta: 2, boardDelta: 0, energyDelta: 0 })).toBe(true)
  })

  it("noopCastDeltasOf 对 side=0：对手 = player[1]，掉血 ⇒ oppHpDelta 为负", () => {
    const before = stateView({ hp: [10] }, { hp: [10] })
    const after = stateView({ hp: [10] }, { hp: [8] })
    const d = noopCastDeltasOf(before, after, 0)
    expect(d.oppHpDelta).toBe(-2)
    expect(d.boardDelta).toBe(0)
    expect(isZeroEffectCast(d)).toBe(false)
  })

  it("viewTotalHp 把已阵亡（负血）角色按 0 计（与 ndne2.ts 的 max(0, health) 同口径）", () => {
    expect(viewTotalHp(stateView({ hp: [10, -3] }, { hp: [4] }), 0)).toBe(10)
    expect(viewTotalHp({ player: null }, 0)).toBe(0)
    expect(viewTotalHp({}, 1)).toBe(0)
  })
})

// ── 纯挂状态技能（13052 类）───────────────────────────────────────────

describe("纯挂状态技能（宵宫 13052 类：无伤害 · 无充能 · 只挂状态）", () => {
  it("重施（无伤害、无充能、场面不变）⇒ 零收益", () => {
    // 第一次施放已挂上 庭火，本次重施不产生任何新实体
    const before = stateView({ entity: [1] }, { hp: [10] })
    const after = stateView({ entity: [1] }, { hp: [10] })
    const d = noopCastDeltasOf(before, after, 0)
    expect(d).toEqual({ oppHpDelta: 0, boardDelta: 0, energyDelta: 0 })
    expect(isZeroEffectCast(d)).toBe(true)
  })

  it("首次挂上状态（boardDelta +1）⇒ 有收益，用 boardDelta 判", () => {
    const before = stateView({ entity: [0] }, { hp: [10] })
    const after = stateView({ entity: [1] }, { hp: [10] })
    const d = noopCastDeltasOf(before, after, 0)
    expect(d.boardDelta).toBe(1)
    expect(isZeroEffectCast(d)).toBe(false)
  })

  it("boardDelta 计角色附着实体 + 召唤物 + 支援 + 出战状态（不含手牌/骰子）", () => {
    expect(viewBoardCount(stateView({ hp: [10, 10], entity: [1, 2], summon: 1, support: 2, combatStatus: 3 }, {}), 0)).toBe(9)
    expect(viewBoardCount(stateView({ entity: [1], summon: 1 }, { summon: 5, support: 5 }), 0)).toBe(2)
    expect(viewBoardCount({ player: [{}] }, 0)).toBe(0)
  })
})

// ── side 处理（ndne2.ts 的历史 bug）───────────────────────────────────

describe("side 处理（按每局 trace 的执舵侧取视角；固定 side=0 会丢一半样本）", () => {
  it("同一对快照：side=0 看到对手掉血、side=1 看不到（opp = 1 − side）", () => {
    // 这一局里 player[0] 掉了 5 血；执舵侧是 player[1] 时，这次动作对"我"没有产出
    const before = stateView({ hp: [10] }, { hp: [10] })
    const after = stateView({ hp: [5] }, { hp: [10] })
    expect(noopCastDeltasOf(before, after, 0).oppHpDelta).toBe(0)
    expect(noopCastDeltasOf(before, after, 1).oppHpDelta).toBe(-5)
    expect(isZeroEffectCast(noopCastDeltasOf(before, after, 0))).toBe(true)
    expect(isZeroEffectCast(noopCastDeltasOf(before, after, 1))).toBe(false)
  })

  it("side=1：boardDelta / energyDelta 取 player[1]，oppHpDelta 取 player[0]", () => {
    const before = stateView({ hp: [10] }, { hp: [10], entity: [0], energy: [1] })
    const after = stateView({ hp: [8] }, { hp: [10], entity: [1], energy: [2] })
    const d = noopCastDeltasOf(before, after, 1)
    expect(d).toEqual({ oppHpDelta: -2, boardDelta: 1, energyDelta: 1 })
    // 换 side 后同一数据是另一套读数（证明 side 真的被用上）
    expect(noopCastDeltasOf(before, after, 0)).toEqual({ oppHpDelta: 0, boardDelta: 0, energyDelta: 0 })
  })

  it("无出战角色 / 出战角色在 after 快照里不存在 ⇒ energyDelta = null（不可测，不判有效果）", () => {
    const before = stateView({ activeId: null, hp: [10] }, { hp: [10] })
    const after = stateView({ activeId: null, hp: [10] }, { hp: [10] })
    expect(noopCastDeltasOf(before, after, 0).energyDelta).toBeNull()
    // before 有出战角色、after 少了该角色（换人 / 已阵亡）
    const before2 = stateView({ hp: [10] }, { hp: [10] })
    const after2: NoopCastStateView = { player: [{ activeCharacterId: 9, character: [] }, {}] }
    expect(noopCastDeltasOf(before2, after2, 0).energyDelta).toBeNull()
    expect(knownEnergyDelta(null)).toBeNull()
    expect(knownEnergyDelta(undefined)).toBeNull()
    expect(knownEnergyDelta(Number.NaN)).toBeNull()
  })
})

// ── 充能项（与 tools/noop.py 同源）────────────────────────────────────

describe("充能项（缺省计入有效果 = noop.py 口径；可切严格两项式）", () => {
  const energyOnly = { oppHpDelta: 0, boardDelta: 0, energyDelta: 1 }

  it("充能净增 > 0 计有效果（缺省）", () => {
    expect(isZeroEffectCast(energyOnly)).toBe(false)
  })

  it("energyCountsAsEffect=false ⇒ 严格两项式，纯充能施放算零收益", () => {
    expect(isZeroEffectCast(energyOnly, { energyCountsAsEffect: false })).toBe(true)
    expect(isZeroEffectCast({ oppHpDelta: -1, boardDelta: 0 }, { energyCountsAsEffect: false })).toBe(false)
    expect(isZeroEffectCast({ oppHpDelta: 0, boardDelta: 1 }, { energyCountsAsEffect: false })).toBe(false)
  })

  it("999 哨兵（旧脚本的'不可测'）与 null 等价：不计有效果，单列 unknownEnergyDelta", () => {
    expect(NOOP_CAST_ENERGY_UNKNOWN).toBe(999)
    expect(knownEnergyDelta(NOOP_CAST_ENERGY_UNKNOWN)).toBeNull()
    expect(isZeroEffectCast({ oppHpDelta: 0, boardDelta: 0, energyDelta: NOOP_CAST_ENERGY_UNKNOWN })).toBe(true)
    const report = aggregateNoopCasts({
      rows: [
        skillRow({ skillDefId: 13051, energyDelta: NOOP_CAST_ENERGY_UNKNOWN }),
        skillRow({ skillDefId: 13051, energyDelta: null }),
        skillRow({ skillDefId: 13051, energyDelta: 0 }),
      ],
    })
    expect(report.casts).toBe(3)
    expect(report.zeroEffect).toBe(3)
    expect(report.unknownEnergyDelta).toBe(2)
  })
})

// ── tempo/info 类（L1-7：只做「不误伤」）──────────────────────────────

describe("tempo/info 类（L1-7：调和 / 换人不被判零收益，单列）", () => {
  const zero = { oppHpDelta: 0, boardDelta: 0, energyDelta: 0 }

  it("覆盖类别是封闭词表：elementalTuning / switchActive；useSkill 不在内", () => {
    expect(NOOP_CAST_TEMPO_INFO_ACTION_CASES).toEqual(["elementalTuning", "switchActive"])
    expect(isTempoInfoActionCase("elementalTuning")).toBe(true)
    expect(isTempoInfoActionCase("switchActive")).toBe(true)
    expect(isTempoInfoActionCase("useSkill")).toBe(false)
    expect(isTempoInfoActionCase("playCard")).toBe(false)
    expect(isTempoInfoActionCase("declareEnd")).toBe(false)
  })

  it("三项皆否：useSkill ⇒ zero-effect（旧口径）；调和 / 换人 ⇒ tempo-info（不并入零收益）", () => {
    expect(classifyNoopCastAction("useSkill", zero)).toBe("zero-effect")
    expect(classifyNoopCastAction("elementalTuning", zero)).toBe("tempo-info")
    expect(classifyNoopCastAction("switchActive", zero)).toBe("tempo-info")
    // 判据同源：tempo/info 的动作在 isZeroEffectCast 下同样是"无可观测产出"
    expect(isZeroEffectCast(zero)).toBe(true)
  })

  it("有可观测产出（掉血 / 场面增 / 充能净增）⇒ productive，不误标 tempo-info", () => {
    expect(classifyNoopCastAction("switchActive", { oppHpDelta: 0, boardDelta: 1 })).toBe("productive")
    expect(classifyNoopCastAction("elementalTuning", { oppHpDelta: -2, boardDelta: 0 })).toBe("productive")
    expect(classifyNoopCastAction("switchActive", { oppHpDelta: 0, boardDelta: 0, energyDelta: 1 })).toBe("productive")
    // useSkill 旧口径回归：三项任一生效 ⇒ 非零收益
    expect(classifyNoopCastAction("useSkill", { oppHpDelta: -1, boardDelta: 0 })).toBe("productive")
    expect(classifyNoopCastAction("useSkill", { oppHpDelta: 0, boardDelta: 1 })).toBe("productive")
    expect(classifyNoopCastAction("useSkill", { oppHpDelta: 0, boardDelta: 0, energyDelta: 1 })).toBe("productive")
  })

  it("严格两项式（energyCountsAsEffect=false）下充能不算产出 ⇒ 换人回落 tempo-info", () => {
    const energyOnly = { oppHpDelta: 0, boardDelta: 0, energyDelta: 1 }
    expect(classifyNoopCastAction("switchActive", energyOnly)).toBe("productive")
    expect(classifyNoopCastAction("switchActive", energyOnly, { energyCountsAsEffect: false })).toBe("tempo-info")
  })

  it("不可测充能（null / 999 哨兵）不产生产出 ⇒ 换人仍是 tempo-info", () => {
    expect(classifyNoopCastAction("switchActive", { oppHpDelta: 0, boardDelta: 0, energyDelta: null })).toBe("tempo-info")
    expect(classifyNoopCastAction("switchActive", { oppHpDelta: 0, boardDelta: 0, energyDelta: NOOP_CAST_ENERGY_UNKNOWN })).toBe("tempo-info")
  })

  it("其余动作类别不进判据（null）：playCard / declareEnd / 未知 actionCase", () => {
    expect(classifyNoopCastAction("playCard", zero)).toBeNull()
    expect(classifyNoopCastAction("declareEnd", zero)).toBeNull()
    expect(classifyNoopCastAction("?", zero)).toBeNull()
  })
})

// ── 聚合 ──────────────────────────────────────────────────────────────

describe("aggregateNoopCasts", () => {
  const rows: NoopCastActionRow[] = [
    // 13052 刷子：130 次施放 / 107 次零收益（d7 病征形态）
    ...Array.from({ length: 130 }, (_, i) => skillRow({
      game: i < 65 ? "game-0001" : "game-0002",
      skillDefId: 13052,
      rule: "global:46",
      oppHpDelta: i < 107 ? 0 : -2,
      boardDelta: 0,
      energyDelta: 0,
    })),
    skillRow({ game: "game-0001", skillDefId: 13051, rule: "global:60", oppHpDelta: -3 }),
    skillRow({ game: "game-0001", skillDefId: 13051, rule: "global:60", oppHpDelta: -3 }),
    // 非 useSkill 动作不进 casts / zeroEffect（旧口径）；换人另进 tempo/info 单列（L1-7）
    skillRow({ game: "game-0001", skillDefId: 13051, rule: "global:60", actionCase: "playCard", cardDefId: 332006 }),
    skillRow({ game: "game-0001", skillDefId: 13051, rule: "global:60", actionCase: "switchActive" }),
  ]

  it("只统计 useSkill；逐技能/逐规则/逐局分桶；比例与排序（换人单列、不进三张旧表）", () => {
    const report = aggregateNoopCasts({ rows, side: 0, games: 2 })
    expect(report.casts).toBe(132)
    expect(report.zeroEffect).toBe(107)
    expect(report.zeroEffectShare).toBeCloseTo(107 / 132, 10)
    expect(report.perSkill).toEqual([
      { skillDefId: 13052, casts: 130, zeroEffect: 107, zeroEffectShare: 107 / 130 },
      { skillDefId: 13051, casts: 2, zeroEffect: 0, zeroEffectShare: 0 },
    ])
    expect(report.perRule).toEqual([
      { rule: "global:46", casts: 130, zeroEffect: 107, zeroEffectShare: 107 / 130 },
      { rule: "global:60", casts: 2, zeroEffect: 0, zeroEffectShare: 0 },
    ])
    expect(report.perGame).toEqual([
      { game: "game-0001", casts: 67, zeroEffect: 65, zeroEffectShare: 65 / 67 },
      { game: "game-0002", casts: 65, zeroEffect: 42, zeroEffectShare: 42 / 65 },
    ])
    expect(report.games).toBe(2)
    expect(report.side).toBe(0)
    expect(report.perspective).toBe("per-trace")
    expect(report.mirroredGames).toBe(0)
    // L1-7 增量：那条 switchActive 无产出 ⇒ tempo/info 单列；playCard 不进判据
    expect(report.tempoInfoCovered).toBe(1)
    expect(report.tempoInfoActions).toBe(1)
    expect(report.perTempoInfo).toEqual([
      { actionCase: "switchActive", actions: 1, tempoInfo: 1, tempoInfoShare: 1, productive: 0 },
    ])
  })

  it("调和 / 换人：零产出者单列 tempo/info、有产出者记 productive，两者都不进 casts/zeroEffect", () => {
    const report = aggregateNoopCasts({
      rows: [
        skillRow({ skillDefId: 13052, oppHpDelta: 0 }), // useSkill 零收益（旧口径）
        skillRow({ skillDefId: 13051, oppHpDelta: -2 }), // useSkill 有产出
        actionRow({ actionCase: "elementalTuning" }), // tempo/info
        actionRow({ actionCase: "elementalTuning" }), // tempo/info
        actionRow({ actionCase: "switchActive" }), // tempo/info
        actionRow({ actionCase: "switchActive", boardDelta: 1 }), // 换人带出场面 ⇒ productive
        actionRow({ actionCase: "playCard", cardDefId: 332006 }), // 不进判据
      ],
      side: 0,
      games: 1,
    })
    // 旧键语义不变：casts / zeroEffect / perGame 只含 useSkill
    expect(report.casts).toBe(2)
    expect(report.zeroEffect).toBe(1)
    expect(report.zeroEffectShare).toBe(0.5)
    expect(report.perSkill).toEqual([
      { skillDefId: 13051, casts: 1, zeroEffect: 0, zeroEffectShare: 0 },
      { skillDefId: 13052, casts: 1, zeroEffect: 1, zeroEffectShare: 1 },
    ])
    expect(report.perGame).toEqual([
      { game: "game-0001", casts: 2, zeroEffect: 1, zeroEffectShare: 0.5 },
    ])
    // 增量键：调和 2/2、换人 1/2（那条有场面产的换人记 productive，不是 tempo/info 也不是零收益）
    expect(report.tempoInfoActions).toBe(3)
    expect(report.tempoInfoCovered).toBe(4)
    expect(report.tempoInfoShare).toBe(0.75)
    expect(report.perTempoInfo).toEqual([
      { actionCase: "elementalTuning", actions: 2, tempoInfo: 2, tempoInfoShare: 1, productive: 0 },
      { actionCase: "switchActive", actions: 2, tempoInfo: 1, tempoInfoShare: 0.5, productive: 1 },
    ])
  })

  it("tempo/info 无样本 ⇒ 0/0 + share=null（渲作 n/a，不得读作 0%）", () => {
    const report = aggregateNoopCasts({ rows: [skillRow({ skillDefId: 13051, oppHpDelta: -1 })] })
    expect(report.tempoInfoCovered).toBe(0)
    expect(report.tempoInfoActions).toBe(0)
    expect(report.tempoInfoShare).toBeNull()
    expect(report.perTempoInfo).toEqual([])
  })

  it("缺 skillDefId 的行进 `?` 桶；缺 game 的行不进 perGame", () => {
    const report = aggregateNoopCasts({
      rows: [
        skillRow({ skillDefId: 1, game: undefined, oppHpDelta: 0 }),
        { ...skillRow({ skillDefId: 1, game: undefined }), skillDefId: null },
      ],
    })
    expect(report.perGame).toEqual([])
    expect(report.games).toBe(0)
    expect(report.perSkill.map((r) => r.skillDefId)).toEqual([1, null])
    expect(report.perSkill.every((r) => r.casts === 1)).toBe(true)
  })

  it("空输入退化：casts=0、share=null（不是 0%）、三张表为空、护栏非空、warnings 空", () => {
    const report = aggregateNoopCasts({ rows: [] })
    expect(report.casts).toBe(0)
    expect(report.zeroEffect).toBe(0)
    expect(report.zeroEffectShare).toBeNull()
    expect(report.perSkill).toEqual([])
    expect(report.perRule).toEqual([])
    expect(report.perGame).toEqual([])
    expect(report.unknownEnergyDelta).toBe(0)
    expect(report.tempoInfoActions).toBe(0)
    expect(report.tempoInfoCovered).toBe(0)
    expect(report.tempoInfoShare).toBeNull()
    expect(report.perTempoInfo).toEqual([])
    expect(report.guards.length).toBeGreaterThan(0)
    expect(report.warnings).toEqual([])
    expect(report.runDir).toBeUndefined()
    expect(report.window).toBeUndefined()
  })

  it("side / perspective / mirroredGames / runDir / window / warnings / 额外护栏透传", () => {
    const report = aggregateNoopCasts({
      rows: [],
      side: 1,
      perspective: "fallback",
      mirroredGames: 3,
      games: 16,
      runDir: "D:/runs/x",
      window: 3,
      warnings: ["w1"],
      guards: ["g1"],
    })
    expect(report.side).toBe(1)
    expect(report.perspective).toBe("fallback")
    expect(report.mirroredGames).toBe(3)
    expect(report.games).toBe(16)
    expect(report.runDir).toBe("D:/runs/x")
    expect(report.window).toBe(3)
    expect(report.warnings).toEqual(["w1"])
    expect(report.guards).toContain("g1")
  })

  it("严格两项式会在护栏里标明与 noop.py 口径不可比", () => {
    const report = aggregateNoopCasts({ rows: [], options: { energyCountsAsEffect: false } })
    expect(report.guards.some((g) => g.includes("energyCountsAsEffect=false"))).toBe(true)
    expect(NOOP_CAST_GUARDS.some((g) => g.includes("对手掉血为负"))).toBe(true)
  })

  it("护栏含 L1-7 tempo/info 单列口径（读表前必读）", () => {
    expect(NOOP_CAST_GUARDS.some((g) => g.includes("tempo/info 类单列（L1-7）") && g.includes("不并入零收益率的分子/分母"))).toBe(true)
    // 旧那句"只换人记零收益"已按 L1-7 改口径（换人走 tempo/info）
    expect(NOOP_CAST_GUARDS.some((g) => g.includes("只换人"))).toBe(false)
  })
})

// ── 渲染 ──────────────────────────────────────────────────────────────

describe("渲染", () => {
  it("汇总行：含 side / casts / zeroEffect / share；空样本渲作 n/a", () => {
    const line = renderNoopCastLine(aggregateNoopCasts({
      rows: [skillRow({ skillDefId: 13052, oppHpDelta: 0 }), skillRow({ skillDefId: 13052, oppHpDelta: -1 })],
      side: 1,
      games: 3,
      mirroredGames: 2,
    }))
    expect(line).toContain("noop-cast side=1")
    expect(line).toContain("perspective=per-trace")
    expect(line).toContain("mirrored=2")
    expect(line).toContain("games=3 casts=2 zeroEffect=1 share=50.0%")
    expect(line).toContain("skills=1")
    // L1-7 增量：尾部追加 tempoInfo=分子/分母（前缀逐字节不变）；无样本 0/0
    expect(line).toContain("tempoInfo=0/0")
    expect(renderNoopCastLine(aggregateNoopCasts({ rows: [] }))).toContain("share=n/a")
  })

  it("汇总行：tempo/info 分子/分母随行数变化", () => {
    const report = aggregateNoopCasts({
      rows: [
        actionRow({ actionCase: "elementalTuning" }),
        actionRow({ actionCase: "switchActive" }),
        actionRow({ actionCase: "switchActive", boardDelta: 1 }),
      ],
    })
    expect(renderNoopCastLine(report)).toContain("tempoInfo=2/3")
  })

  it("report.md：护栏 + 逐技能/逐规则/逐局表 + tempo/info 单列表 + 告警；零样本渲作 n/a", () => {
    const md = renderNoopCastMarkdown(aggregateNoopCasts({
      rows: [
        skillRow({ skillDefId: 13052, rule: "global:46", oppHpDelta: 0 }),
        actionRow({ actionCase: "elementalTuning" }),
        actionRow({ actionCase: "elementalTuning" }),
        actionRow({ actionCase: "switchActive", boardDelta: 1 }),
      ],
      runDir: "D:/runs/x",
      window: 1,
      warnings: ["game-0009 未对齐"],
    }))
    expect(md).toContain("# plan:noop-stats 报告（零收益施放）")
    expect(md).toContain("- runDir: D:/runs/x")
    expect(md).toContain("## 逐技能 defId")
    expect(md).toContain("| 13052 | 1 | 1 | 100.0% |")
    expect(md).toContain("| global:46 | 1 | 1 | 100.0% |")
    expect(md).toContain("## 逐局")
    // L1-7：tempo/info 单列小节（增量行；旧三表语义不变）
    expect(md).toContain("## tempo/info 类（L1-7：只改节奏 / 信息，不并入零收益分子·分母）")
    expect(md).toContain("| actionCase | actions | tempoInfo | tempoInfoShare | productive |")
    expect(md).toContain("| elementalTuning | 2 | 2 | 100.0% | 0 |")
    expect(md).toContain("| switchActive | 1 | 0 | 0.0% | 1 |")
    expect(md).toContain("## 告警")
    expect(md).toContain("- game-0009 未对齐")
    const empty = renderNoopCastMarkdown(aggregateNoopCasts({ rows: [] }))
    expect(empty).toContain("| — | 0 | 0 | n/a |")
    // 空样本的 tempo/info 小节渲作占位行（0/0/n/a）
    expect(empty).toContain("| — | 0 | 0 | n/a | 0 |")
  })
})
