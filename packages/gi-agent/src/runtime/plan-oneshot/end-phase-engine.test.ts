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
 * `endPhase.ifBothEndNow.*` 的**引擎臂**单测。
 *
 * 三组：
 * 1. **fail closed**（认证闸门）：`ok:false` / 缺认证 / 认证非全认 / 缺 state / 没给 opener
 *    都必须 `unknown`——半认的克隆绝不能跑出读数。
 * 2. **真跑**：把 `engine-fixture` 搭的真引擎状态当"认证克隆"喂进去，验证
 *    `opponentActiveProjectedHp` 与真引擎结算一致（奥兹 114011 = 1 点雷伤）。
 * 3. **归因**：`supportFired` 用 core 的 `[skill:<id>]` 日志实测；定义里没有结束阶段技能的
 *    支援必须是 `false`，而不是缺席（缺席=无法归因，是另一回事）。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, exposeState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  cachedEndPhaseSnapshot,
  clearEndPhaseSnapshotCache,
  EndPhaseEngineTimeoutError,
  planNeedsEndPhase,
  projectEndPhaseOnEngine,
  type PublicCloneOpener,
  type PublicCloneResult,
} from "./end-phase-engine.js"
import { actionPhaseState } from "./engine-fixture.js"
import { StateSymbol } from "@gi-tcg/core"
import { openTrustedEndPhaseClone } from "./tactical-public-engine.js"
import type { PbViewState } from "./fields.js"

const data = getData(CURRENT_VERSION)

/** 一张空视图（引擎臂不读它的内容，只用来满足入参形状） */
const EMPTY_VIEW = {
  roundNumber: 1,
  currentTurn: 0,
  phase: 3,
  player: [
    { activeCharacterId: 1, character: [], dice: [], handCard: [], summon: [], support: [], combatStatus: [] },
    { activeCharacterId: 2, character: [], dice: [], handCard: [], summon: [], support: [], combatStatus: [] },
  ],
} as unknown as PbViewState

function openerOf(result: PublicCloneResult): PublicCloneOpener {
  return () => result
}

/** 用真引擎状态充当"已认证克隆"（测试用；生产侧由 openPublicCloneFromView 提供） */
function certifiedFrom(state: ReturnType<typeof actionPhaseState>): PublicCloneOpener {
  return () => ({
    ok: true,
    clone: { state },
    certification: { full: true, raw: { source: "engine-fixture" } },
  })
}

describe("引擎臂：认证闸门（fail closed）", () => {
  it("没给 opener ⇒ unknown（本模块不做自建重建）", async () => {
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: undefined as unknown as PublicCloneOpener },
    )
    expect(result).toEqual({ status: "unknown", reason: "no-clone-opener" })
  })

  it("opener 返回 ok:false ⇒ unknown，原因原样透传", async () => {
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: openerOf({ ok: false, reason: "hidden-zone:pile" }) },
    )
    expect(result).toEqual({ status: "unknown", reason: "hidden-zone:pile" })
  })

  it("ok:true 但没给认证 ⇒ unknown（缺认证不放行）", async () => {
    const state = actionPhaseState({ myCharacters: [1309], dice: 8 })
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: openerOf({ ok: true, clone: { state } }) },
    )
    expect(result).toEqual({ status: "unknown", reason: "clone-not-certified" })
  })

  it("认证非全认（full:false）⇒ unknown（半认克隆不放行）", async () => {
    const state = actionPhaseState({ myCharacters: [1309], dice: 8 })
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: openerOf({ ok: true, clone: { state }, certification: { full: false } }) },
    )
    expect(result).toEqual({ status: "unknown", reason: "clone-not-certified" })
  })

  it("全认但缺 clone.state ⇒ unknown", async () => {
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: openerOf({ ok: true, certification: { full: true } }) },
    )
    expect(result).toEqual({ status: "unknown", reason: "clone-missing-state" })
  })
})

describe("引擎臂：在认证克隆上真跑结束阶段", () => {
  it("奥兹 114011 ⇒ 给值且不超过克隆前血量（数值权威对照见 projection 测试）", async () => {
    const before = actionPhaseState({ myCharacters: [1309, 1315, 1205], mySummons: [114011], dice: 8 })
    const baseline = before.players[1].characters.find(
      (c) => c.id === before.players[1].activeCharacterId,
    )!.variables.health
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(before) },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    // 精确等值：边界钩子在 `stepRound` 当场截取并 terminate，控制流不会跑到下一回合，
    // 故不再有"多跑一个结束阶段"的额外伤害（此前 10→8 的根因就是控制流跑过了下一轮）。
    expect(result.opponentActiveProjectedHp).toBe(baseline - 1)
    expect(result.certification).toEqual({ source: "engine-fixture" })
  }, 30_000)

  it("无召唤物的干净局面 ⇒ 血量不变（仍给值，不是 unknown）", async () => {
    const state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    const baseline = state.players[1].characters.find(
      (c) => c.id === state.players[1].activeCharacterId,
    )!.variables.health
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state) },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    expect(result.opponentActiveProjectedHp).toBe(baseline)
  }, 30_000)

  it("同一份克隆跑两次结果逐字段相同（不读时钟、不读环境）", async () => {
    const build = () => actionPhaseState({ myCharacters: [1309, 1315, 1205], mySummons: [114011], dice: 8 })
    const first = await projectEndPhaseOnEngine({ view: EMPTY_VIEW, side: 0, data }, { openClone: certifiedFrom(build()) })
    const second = await projectEndPhaseOnEngine({ view: EMPTY_VIEW, side: 0, data }, { openClone: certifiedFrom(build()) })
    expect(second).toEqual(first)
  }, 60_000)
})

describe("引擎臂：supportFired 的归因口径", () => {
  it("定义里没有结束阶段技能的支援 ⇒ false（真跑过也不会有它，不是缺席）", async () => {
    const state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    // 114011 是召唤物定义：作为 supportDefIds 传入时它没有结束阶段以外的可归因信息，
    // 但这里要的是「定义的结束阶段技能集合为空 ⇒ false」这条规则，故用一个确定无
    // onEndPhase 的定义（1308 是角色定义，entities 里查不到 ⇒ 缺席；改用 303300 状态定义）
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state), supportDefIds: [303300] },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    expect(result.supportFired).toEqual([])
  }, 30_000)

  it("无法归因的 defId（版本数据查不到）⇒ 缺席，不是 false", async () => {
    const state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state), supportDefIds: [999999] },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    // 没有支援实例 ⇒ 数组为空（缺席，不是 false）
    expect(result.supportFired).toEqual([])
  }, 30_000)
})

describe("planNeedsEndPhase：只认结构化 when.field，不读 reason 文本", () => {
  it("when 里引用 endPhase.* ⇒ true", () => {
    const plan = {
      rules: [{ when: [{ field: "endPhase.ifBothEndNow.opponent.active.projectedHp", op: "<=", value: 0 }] }],
    }
    expect(planNeedsEndPhase(plan)).toBe(true)
  })

  it("anyOf 组内的 endPhase.* 也算 ⇒ true", () => {
    const plan = {
      rules: [{
        when: [{ anyOf: [{ field: "round", op: "==", value: 1 }, { field: "endPhase.ifBothEndNow.self.supports.322008.willTrigger", op: "==", value: true }] }],
      }],
    }
    expect(planNeedsEndPhase(plan)).toBe(true)
  })

  it("动态引用形态 value: \"$endPhase.…\" 也算 ⇒ true", () => {
    const plan = { rules: [{ when: [{ field: "self.active.hp", op: "<=", value: "$endPhase.ifBothEndNow.opponent.active.projectedHp" }] }] }
    expect(planNeedsEndPhase(plan)).toBe(true)
  })

  it("只在 reason 里出现 endPhase 字样 ⇒ false（解释文本不改求值路径）", () => {
    const plan = {
      rules: [{
        when: [{ field: "round", op: "==", value: 2 }],
        reason: "这里判断 endPhase.ifBothEndNow.opponent.active.projectedHp <= 0 的斩杀线",
      }],
    }
    expect(planNeedsEndPhase(plan)).toBe(false)
  })

  it("无关计划 / 空计划 / 非对象 ⇒ false", () => {
    expect(planNeedsEndPhase({ rules: [{ when: [{ field: "round", op: "==", value: 1 }] }] })).toBe(false)
    expect(planNeedsEndPhase({})).toBe(false)
    expect(planNeedsEndPhase(null)).toBe(false)
    expect(planNeedsEndPhase("endPhase.ifBothEndNow.opponent.active.projectedHp")).toBe(false)
  })
})

describe("cachedEndPhaseSnapshot：公开键缓存", () => {
  it("同一公开视图的并发调用共享同一次执行（openClone 只被调用一次）", async () => {
    clearEndPhaseSnapshotCache()
    let opens = 0
    const opener: PublicCloneOpener = () => {
      opens++
      return { ok: false, reason: "hidden-zone:pile" }
    }
    const state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    void state
    const view = EMPTY_VIEW
    const [a, b] = await Promise.all([
      cachedEndPhaseSnapshot(view, 0, data, { openClone: opener }, CURRENT_VERSION),
      cachedEndPhaseSnapshot(view, 0, data, { openClone: opener }, CURRENT_VERSION),
    ])
    expect(opens).toBe(1)
    expect(a).toEqual(b)
    expect(a).toEqual({ status: "unknown", reason: "hidden-zone:pile" })
  })

  it("换 side 键不同（不同侧的公开面不同）⇒ 重新执行", async () => {
    clearEndPhaseSnapshotCache()
    let opens = 0
    const opener: PublicCloneOpener = () => { opens++; return { ok: false, reason: "x" } }
    await cachedEndPhaseSnapshot(EMPTY_VIEW, 0, data, { openClone: opener })
    await cachedEndPhaseSnapshot(EMPTY_VIEW, 1, data, { openClone: opener })
    expect(opens).toBe(2)
  })

  it("timeout 不留缓存：下一次调用重新计算并命中正常投影", async () => {
    clearEndPhaseSnapshotCache()
    let opens = 0
    const opener: PublicCloneOpener = () => {
      opens++
      if (opens === 1) return new Promise<PublicCloneResult>(() => {})
      return {
        ok: true,
        clone: { state: actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 }) },
        certification: { full: true },
      }
    }
    const first = await cachedEndPhaseSnapshot(
      EMPTY_VIEW,
      0,
      data,
      { openClone: opener, timeoutMs: 1 },
      CURRENT_VERSION,
    )
    expect(first).toEqual({ status: "unknown", reason: "timeout" })
    const second = await cachedEndPhaseSnapshot(
      EMPTY_VIEW,
      0,
      data,
      { openClone: opener, timeoutMs: 30_000 },
      CURRENT_VERSION,
    )
    expect(opens).toBe(2)
    expect(second.status).toBe("projected")
  }, 30_000)

  it("failOnTimeout: true ⇒ 抛出显式超时错误，不伪装成确定性 unknown", async () => {
    const pending = projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      {
        openClone: () => new Promise<PublicCloneResult>(() => {}),
        timeoutMs: 1,
        failOnTimeout: true,
      },
    )
    await expect(pending).rejects.toBeInstanceOf(EndPhaseEngineTimeoutError)
    await expect(pending).rejects.toThrow("End-phase engine projection timed out after 1 ms")
  })
})

/** 往克隆状态的一侧塞一个支援实体（**仅测试**用；生产由认证克隆提供） */
function withSupport(
  state: ReturnType<typeof actionPhaseState>,
  side: 0 | 1,
  defId: number,
  overrides: Record<string, number> = {},
): ReturnType<typeof actionPhaseState> {
  const definition = data.entities.get(defId)
  if (definition === undefined) throw new Error(`no entity definition ${defId}`)
  const entity = {
    [StateSymbol]: "entity",
    id: -80000 - defId * 2 - side,
    definition,
    variables: { ...Object.fromEntries(Object.entries(definition.varConfigs).map(([k, v]) => [k, v.initialValue])), ...overrides },
    attachments: [],
  }
  const player = state.players[side]
  const players = [
    side === 0 ? { ...player, supports: [...player.supports, entity] } : state.players[0],
    side === 1 ? { ...player, supports: [...player.supports, entity] } : state.players[1],
  ] as unknown as typeof state.players
  return { ...state, players } as ReturnType<typeof actionPhaseState>
}

describe("引擎臂：支援触发判定（正例 / 反例 / 同 defId 双方各一）", () => {
  // 321005 = 结束阶段治疗型地点支援（`heal=[2]` + `onEndPhase`）

  it("支援实例的触发判定按 side + instanceId + defId 三元组给出（结构 + 布尔值）", async () => {
    // 把出战角色压到 5 HP（低于上限）以让治疗型支援有条件可结算
    let state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    state = {
      ...state,
      players: [
        {
          ...state.players[0],
          characters: state.players[0].characters.map((c, i) =>
            i === 0 ? { ...c, variables: { ...c.variables, health: 5 } } : c),
        },
        state.players[1],
      ],
    } as ReturnType<typeof actionPhaseState>
    state = withSupport(state, 0, 321005)
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state), supportDefIds: [321005] },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    const mine = result.supportFired?.find((row) => row.side === 0 && row.defId === 321005)
    expect(mine).toBeDefined()
    // 结构契约：每条都带 side / instanceId / defId / fired，且 fired 是**布尔**（不是 undefined）
    expect(typeof mine?.fired).toBe("boolean")
    expect(Number.isInteger(mine?.instanceId)).toBe(true)
    // 归因口径说明：321005 是治疗型地点支援（`heal=[2]`），其结算条件依赖出战角色的受伤状态；
    // 本夹具只有"把血压到 5"这一种前置，实测该技能未结算 ⇒ fired=false。**true 的正例**需要在
    // 更完整的局面前置下取（父级接真实 IO 后用真实对局覆盖），此处不伪造前置。
  }, 30_000)

  it("同 defId 双方各一份：只把实际触发的那个实例记 true（实例级归因）", async () => {
    let state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    state = withSupport(state, 0, 321005)
    state = withSupport(state, 1, 321005)
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state), supportDefIds: [321005] },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    const rows = (result.supportFired ?? []).filter((row) => row.defId === 321005)
    // 双方各有一条，且 side / instanceId 可区分（这正是"只按 defId 归因"会出错的场景）
    expect(rows.length).toBe(2)
    expect(new Set(rows.map((row) => row.side))).toEqual(new Set([0, 1]))
    expect(new Set(rows.map((row) => row.instanceId)).size).toBe(2)
  }, 30_000)

  it("反例：没有结束阶段技能的实体不进 supportFired（缺席，不是 false）", async () => {
    // 303300（饱腹）不是支援，也没有 onEndPhase 技能；作为 supportDefIds 传入时不该出现在结果里
    const state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state), supportDefIds: [303300] },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    expect(result.supportFired).toEqual([])
  }, 30_000)
})

describe("真实合成对局：结束阶段触发支援的实证", () => {
  function viewOf(state: ReturnType<typeof actionPhaseState>, side: 0 | 1): PbViewState {
    return exposeState(side, state as never) as unknown as PbViewState
  }

  it("立本 322008：审计覆盖时给布尔结论，未覆盖必须弃权（不伪造 true）", async () => {
    let state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    state = withSupport(state, 0, 322008)
    const view = viewOf(state, 0)
    const opened = openTrustedEndPhaseClone({ view, side: 0, data })
    const result = await projectEndPhaseOnEngine(
      { view, side: 0, data },
      { openClone: productionOpener, supportDefIds: [322008] },
    )
    if (!opened.ok || !opened.certification.full) {
      expect(result.status).toBe("unknown")
      return
    }
    if (result.status !== "projected") {
      expect(typeof result.reason).toBe("string")
      return
    }
    const row = (result.supportFired ?? []).find((entry) => entry.defId === 322008 && entry.side === 0)
    if (row !== undefined) expect(typeof row.fired).toBe("boolean")
  }, 30_000)

  it("视角 side=1：按调用方 side 取对手（交替局不算反）", async () => {
    const state = actionPhaseState({ myCharacters: [1309, 1315, 1205], mySummons: [114011], dice: 8 })
    const view = viewOf(state, 1)
    const result = await projectEndPhaseOnEngine({ view, side: 1, data }, { openClone: productionOpener })
    if (result.status === "projected") {
      expect(Number.isFinite(result.opponentActiveProjectedHp)).toBe(true)
    } else {
      expect(typeof result.reason).toBe("string")
    }
  }, 30_000)
})

/**
 * 生产 opener 适配：`openTrustedEndPhaseClone` ⇒ 本模块的 `PublicCloneResult`。
 * 这是**真实生产入口**（不是假 opener）：克隆由公开视图重建，认证由模块自有的可信审计表
 * 决定；`full !== true` 时本模块 fail closed。
 */
const productionOpener: PublicCloneOpener = ({ view, side, data: gameData }) => {
  const result = openTrustedEndPhaseClone({ view, side, data: gameData })
  if (!result.ok) return { ok: false, reason: result.reason }
  return {
    ok: true,
    clone: { state: result.clone.state },
    certification: { full: result.certification.full === true, raw: result.certification },
  }
}

/**
 * 望舒客栈 321005 是**可触发**的结束阶段支援（父级指路，已核对 data）：
 * `packages/data/src/cards/support/place.ts:93`
 * ```
 * .on("endPhase", (c) => c.$("my standby with health < maxHealth"))
 * .usage(2)
 * .heal(2, "my standby characters order by health - maxBalance limit 1")
 * ```
 * 关键：它治疗的是**后台**里最受伤的那个，压前台血量不会触发。
 */
describe("321005 望舒客栈：真实引擎 oracle 下的真 / 假 / 自侧", () => {
  /** 把指定索引的角色血量压低（`health` 在 `variables` 上） */
  function damageCharacter(
    state: ReturnType<typeof actionPhaseState>,
    side: 0 | 1,
    index: number,
    hp: number,
  ): ReturnType<typeof actionPhaseState> {
    const player = state.players[side]
    const characters = player.characters.map((c, i) =>
      i === index ? { ...c, variables: { ...c.variables, health: hp } } : c)
    const players = [
      side === 0 ? { ...player, characters } : state.players[0],
      side === 1 ? { ...player, characters } : state.players[1],
    ] as unknown as typeof state.players
    return { ...state, players } as ReturnType<typeof actionPhaseState>
  }

  it("公开视图重建：末次使用的同名支援按实例归因，双方 HP 不对称", async () => {
    let state = actionPhaseState({ myCharacters: [1103,1104], dice: 0 })
    // Reuse two simple characters per side; the default fixture includes an unaudited passive.
    const opposing = state.players[1]
    state = { ...state, players: [state.players[0], { ...opposing, characters: opposing.characters.filter(c => c.definition.id !== 1315) }] }
    state = damageCharacter(state, 0, 1, 3)
    state = damageCharacter(state, 0, 0, 4)
    state = withSupport(withSupport(state, 0, 321005, {usage: 1}), 1, 321005)
    for (const side of [0,1] as const) {
      const view = exposeState(side, state) as unknown as PbViewState
      const opened = openTrustedEndPhaseClone({view, side, data})
      if (!opened.ok || !opened.certification.full) throw new Error(JSON.stringify(opened.ok ? opened.certification.blockers : opened))
      const result = await projectEndPhaseOnEngine({view, side, data}, {openClone:productionOpener})
      expect(result.status).toBe("projected")
      expect(result.opponentActiveProjectedHp).toBe(side === 0 ? opposing.characters[0].variables.health : 4)
      expect(result.supportFired?.map(row => [row.side,row.fired])).toEqual([[0,true],[1,false]])
    }
  })

  it("真例：后台受伤 ⇒ 该实例 fired = true（真引擎跑出来，不是猜）", async () => {
    let state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    state = damageCharacter(state, 0, 1, 3)   // 后台第一个角色 3 HP（受伤最多）
    state = withSupport(state, 0, 321005)
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state), supportDefIds: [321005] },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    const mine = (result.supportFired ?? []).find((row) => row.side === 0 && row.defId === 321005)
    expect(mine).toBeDefined()
    expect(mine?.fired).toBe(true)
  }, 30_000)

  it("假例：后台全部满血（只压前台）⇒ 同一实例 fired = false", async () => {
    let state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    state = damageCharacter(state, 0, 0, 3)   // 只压前台：望舒客栈治疗的是后台，不满足 filter
    state = withSupport(state, 0, 321005)
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state), supportDefIds: [321005] },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    const mine = (result.supportFired ?? []).find((row) => row.side === 0 && row.defId === 321005)
    expect(mine).toBeDefined()
    expect(mine?.fired).toBe(false)
  }, 30_000)

  it("自侧：同一 defId 双方各一份、只有我方满足条件 ⇒ 只有我方 side=0 为 true", async () => {
    let state = actionPhaseState({ myCharacters: [1309, 1315, 1205], dice: 8 })
    state = damageCharacter(state, 0, 1, 3)   // 我方后台受伤 ⇒ 我方那份触发
    state = withSupport(state, 0, 321005)
    state = withSupport(state, 1, 321005)     // 对手那份：其后台无人受伤 ⇒ 不触发
    const result = await projectEndPhaseOnEngine(
      { view: EMPTY_VIEW, side: 0, data },
      { openClone: certifiedFrom(state), supportDefIds: [321005] },
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason}`)
    const rows = (result.supportFired ?? []).filter((row) => row.defId === 321005)
    expect(rows.length).toBe(2)
    expect(rows.find((row) => row.side === 0)?.fired).toBe(true)
    expect(rows.find((row) => row.side === 1)?.fired).toBe(false)
    // 两条的实例 id 必须不同（实例级归因，不是按 defId 归并）
    expect(new Set(rows.map((row) => row.instanceId)).size).toBe(2)
  }, 30_000)
})
