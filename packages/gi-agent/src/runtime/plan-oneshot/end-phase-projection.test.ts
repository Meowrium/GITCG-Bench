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
 * `endPhase.ifBothEndNow.*` 的投影内核单测（提案「场上战术谓词补齐」）。
 *
 * 三组用例，分别对应三条硬纪律：
 * 1. **证据判据**（`classifyEffect`）：证否 / 证实 / 未证 的十级判据逐条钉住，含「卡面 hint
 *    不能当证据」的实测反例（112082：hint 是 2 点草伤，四段字面量却都不属于结束阶段）。
 * 2. **未知不得当 0**（`projectEndPhaseIfBothEndNow`）：每条弃权分支都有用例，且断言返回值
 *    里**没有** 0/部分和的形态（只能拿 `status: "unknown"`）。
 * 3. **与真引擎对账**（`EngineDriver`）：把 fixture 里带结束阶段召唤物的局面真的打到双方
 *    宣布结束，断言投影血量 == 引擎结算后的实际血量。这条是「只用真实规则」的落点。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  classifyEffect,
  endPhaseFactsOf,
  endPhaseProjectionInputFromEngineState,
  endPhaseProjectionInputFromPbView,
  FROZEN_STATUS_DEF_ID,
  projectEndPhaseIfBothEndNow,
  type EndPhaseEntityEffect,
  type EndPhaseFacts,
  type EndPhaseProjectionInput,
  type EndPhaseProjectionSide,
} from "./end-phase-projection.js"
import { actionPhaseState, EngineDriver, healthOf, oppActive } from "./engine-fixture.js"
import type { PbViewState } from "./fields.js"

// ── 桩工具 ─────────────────────────────────────────────────────────────

const data = getData(CURRENT_VERSION)

/** `EndPhaseFacts` 桩：逐 defId 指定效果；未列出的 defId ⇒ unknown（与真实证据源同口径） */
function factsOf(
  table: Record<number, EndPhaseEntityEffect>,
  reducers: readonly number[] = [],
): EndPhaseFacts {
  // 冻结 106 在所有用例里都按「投影自建模」处理（真实证据源同样如此，见 MODELLED_EFFECTS）
  const merged: Record<number, EndPhaseEntityEffect> = {
    [FROZEN_STATUS_DEF_ID]: { kind: "none", why: "modelled:frozen" },
    ...table,
  }
  return {
    classify: (defId) => merged[defId] ?? { kind: "unknown", why: `def-unknown:${defId}` },
    mayReduceIncomingDamage: (defId) => reducers.includes(defId),
  }
}

const NONE: EndPhaseEntityEffect = { kind: "none", why: "no-end-phase-trigger" }
const damage = (damageType: number, value: number): EndPhaseEntityEffect => ({ kind: "damage", damageType, value })

function character(
  id: number,
  opts: {
    defId?: number
    hp?: number
    maxHp?: number
    defeated?: boolean
    aura?: number
    tags?: number
    entities?: readonly number[]
    shield?: number
  } = {},
) {
  return {
    id,
    defId: opts.defId ?? 1308,
    hp: opts.hp ?? 10,
    maxHp: opts.maxHp ?? 10,
    defeated: opts.defeated ?? false,
    aura: opts.aura ?? 0,
    tags: opts.tags ?? 0,
    entities: (opts.entities ?? []).map((defId) => ({ defId })),
    shield: opts.shield ?? 0,
  }
}

function side(
  opts: {
    activeCharacterId?: number
    characters?: readonly ReturnType<typeof character>[]
    summons?: readonly number[]
    supports?: readonly number[]
    combatStatuses?: readonly number[]
  } = {},
): EndPhaseProjectionSide {
  const characters = opts.characters ?? [character(1)]
  return {
    activeCharacterId: opts.activeCharacterId ?? characters[0]?.id,
    characters,
    summons: (opts.summons ?? []).map((defId) => ({ defId })),
    supports: (opts.supports ?? []).map((defId) => ({ defId })),
    combatStatuses: (opts.combatStatuses ?? []).map((defId) => ({ defId })),
  }
}

function input(
  self: EndPhaseProjectionSide,
  opponent: EndPhaseProjectionSide,
): EndPhaseProjectionInput {
  return { self, opponent }
}

// ── 1. 证据判据 ────────────────────────────────────────────────────────

describe("classifyEffect：结束阶段血量效果的十级判据", () => {
  const noFace = () => undefined
  const profile = (endPhaseTriggers: number, roundEndTriggers = 0) => () => ({
    endPhaseTriggers,
    roundEndTriggers,
  })

  it("① defId 在 GameData 里查不到 ⇒ unknown（绝不判 none）", () => {
    const classify = classifyEffect(() => undefined, noFace)
    expect(classify(999999).kind).toBe("unknown")
  })

  it("② 结束阶段与回合结束触发都为 0 ⇒ none（该类实体在结束阶段没有可结算技能）", () => {
    const classify = classifyEffect(profile(0, 0), noFace)
    expect(classify(303300)).toEqual({ kind: "none", why: "no-end-phase-trigger" })
  })

  it("③ 触发总数 ≠ 1 ⇒ unknown", () => {
    const classify = classifyEffect(profile(2, 0), noFace)
    expect(classify(1)).toMatchObject({ kind: "unknown", why: expect.stringContaining("multi-trigger") })
    const both = classifyEffect(profile(1, 1), noFace)
    expect(both(1).kind).toBe("unknown")
  })

  it("⑤ 唯一触发在回合结束（onRoundEnd）：卡面查不到 ⇒ unknown", () => {
    const classify = classifyEffect(profile(0, 1), noFace)
    expect(classify(1)).toMatchObject({ kind: "unknown", why: expect.stringContaining("round-end-no-card-face") })
  })

  it("⑤b 回合结束触发且整块没有任何伤害/治疗调用 ⇒ none（oneDuration / 用量到期 dispose）", () => {
    const classify = classifyEffect(profile(0, 1), () => ({ damage: [], heal: [], dynamic: false }))
    expect(classify(303300)).toEqual({ kind: "none", why: "round-end-no-hp-effect" })
  })

  it("⑤c 回合结束触发但卡面有伤害段 ⇒ unknown（不建模该时点）", () => {
    const classify = classifyEffect(profile(0, 1), () => ({
      damage: [{ type: "Pyro", value: 1 }], heal: [], dynamic: false,
    }))
    expect(classify(1)).toMatchObject({ kind: "unknown", why: expect.stringContaining("round-end-trigger") })
  })

  it("②b 投影自建模的实体（冻结 106）走显式表，不因回合结束触发落 unknown", () => {
    const classify = classifyEffect(profile(0, 1), () => ({
      damage: [], heal: [], dynamic: false, modifierOnly: true,
    }))
    expect(classify(FROZEN_STATUS_DEF_ID)).toEqual({ kind: "none", why: "modelled:frozen" })
  })

  it("⑤ 卡面查不到该 defId ⇒ unknown", () => {
    const classify = classifyEffect(profile(1), noFace)
    expect(classify(114011)).toMatchObject({ kind: "unknown", why: expect.stringContaining("no-card-face") })
  })

  it("⑥ 存在非字面量伤害/治疗成分（dynamic）⇒ unknown", () => {
    const classify = classifyEffect(profile(1), () => ({
      damage: [{ type: "Electro", value: 1, endPhase: true }],
      heal: [],
      dynamic: true,
    }))
    expect(classify(1)).toMatchObject({ kind: "unknown", why: expect.stringContaining("dynamic") })
  })

  it("⑦ 有治疗字面量 ⇒ unknown（heal 字面量没有结束阶段归属标记）", () => {
    const classify = classifyEffect(profile(1), () => ({
      damage: [],
      heal: [2],
      dynamic: false,
    }))
    expect(classify(1)).toMatchObject({ kind: "unknown", why: expect.stringContaining("heal") })
  })

  it("⑧ 唯一一段伤害且被标为 endPhase ⇒ damage（唯一证实形态）", () => {
    const classify = classifyEffect(profile(1), () => ({
      damage: [{ type: "Electro", value: 1, endPhase: true }],
      heal: [],
      dynamic: false,
    }))
    expect(classify(114011)).toEqual({ kind: "damage", damageType: 4, value: 1 })
  })

  it("⑨ 没有伤害字面量且不是纯增益源 ⇒ none（整块没有伤害/治疗调用）", () => {
    const classify = classifyEffect(profile(1), () => ({ damage: [], heal: [], dynamic: false }))
    expect(classify(322008)).toEqual({ kind: "none", why: "no-damage-literal" })
  })

  it("⑨b 纯增益源（modifierOnly）不能判 none：它没有伤害，但改伤会影响本次投影", () => {
    const classify = classifyEffect(profile(1), () => ({
      damage: [], heal: [], dynamic: false, modifierOnly: true,
    }))
    expect(classify(311303).kind).toBe("unknown")
  })

  it("⑩ 多段字面量 / 有伤害但都未标 endPhase ⇒ unknown", () => {
    const multi = classifyEffect(profile(1), () => ({
      damage: [
        { type: "Dendro", value: 1, endPhase: true },
        { type: "Dendro", value: 1 },
      ],
      heal: [],
      dynamic: false,
    }))
    expect(multi(117093)).toMatchObject({ kind: "unknown", why: expect.stringContaining("unattributed-damage") })
    const unattributed = classifyEffect(profile(1), () => ({
      damage: [{ type: "Dendro", value: 2 }],
      heal: [],
      dynamic: false,
    }))
    expect(unattributed(112082).kind).toBe("unknown")
  })
})

describe("endPhaseFactsOf：真实版本数据的证据面", () => {
  const facts = endPhaseFactsOf(data, { gameVersion: CURRENT_VERSION })

  it("奥兹 114011 = 结束阶段 1 点雷伤（唯一字面量段 + endPhase 标记）", () => {
    expect(facts.classify(114011)).toEqual({ kind: "damage", damageType: 4, value: 1 })
  })

  it("雷云 205 = 结束阶段 2 点雷伤", () => {
    expect(facts.classify(205)).toEqual({ kind: "damage", damageType: 4, value: 2 })
  })

  it("燃烧烈焰 115 = 结束阶段 1 点火伤", () => {
    expect(facts.classify(115)).toEqual({ kind: "damage", damageType: 3, value: 1 })
  })

  it("结缘之种 117093 有两段字面量 ⇒ unknown（不猜时序）", () => {
    expect(facts.classify(117093).kind).toBe("unknown")
  })

  it("立本 322008 只有非血量效果的结束阶段触发 ⇒ none", () => {
    expect(facts.classify(322008)).toEqual({ kind: "none", why: "no-damage-literal" })
  })

  it("冻结 106 ⇒ 显式建模表（它的 +2 与一次性移除由投影自己算）", () => {
    expect(facts.classify(FROZEN_STATUS_DEF_ID)).toEqual({ kind: "none", why: "modelled:frozen" })
  })

  it("未知 defId ⇒ unknown", () => {
    expect(facts.classify(999999).kind).toBe("unknown")
  })

  it("减伤/护盾可能性：结晶 111 有护盾值 ⇒ true；奥兹 114011 ⇒ false", () => {
    expect(facts.mayReduceIncomingDamage(111)).toBe(true)
    expect(facts.mayReduceIncomingDamage(114011)).toBe(false)
  })

  it("卡面查不到的 defId ⇒ 减伤可能性按 true（弃权方向）", () => {
    expect(facts.mayReduceIncomingDamage(999999)).toBe(true)
  })
})

// ── 2. 投影：给值分支 ──────────────────────────────────────────────────

describe("projectEndPhaseIfBothEndNow：给值分支", () => {
  it("单笔结束阶段伤害直接扣血", () => {
    const facts = factsOf({ 114011: damage(4, 1) })
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [114011] }), side({ characters: [character(1, { hp: 8 })] })),
      facts,
    )
    expect(result).toEqual({
      status: "projected",
      opponentActiveProjectedHp: 7,
      opponentActiveId: 1,
      evidence: [{ sourceDefId: 114011, damageType: 4, value: 1, bonus: 0, applied: 1 }],
    })
  })

  it("越伤被夹到 0（不是负数，也不是未知）", () => {
    const facts = factsOf({ 205: damage(4, 2) })
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [205] }), side({ characters: [character(1, { hp: 1 })] })),
      facts,
    )
    expect(result.status).toBe("projected")
    if (result.status !== "projected") throw new Error("unreachable")
    expect(result.opponentActiveProjectedHp).toBe(0)
  })

  it("多笔同元素伤害不产生反应、逐笔相加", () => {
    const facts = factsOf({ 114011: damage(4, 1), 205: damage(4, 2) })
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [114011, 205] }), side({ characters: [character(1, { hp: 10 })] })),
      facts,
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason.code}`)
    expect(result.opponentActiveProjectedHp).toBe(7)
    expect(result.evidence.map((row) => row.applied)).toEqual([1, 2])
  })

  it("附着为空时先挂附着：首笔之后同元素不再反应（附着演化正确）", () => {
    const facts = factsOf({ 114011: damage(4, 1), 115: damage(3, 1) })
    // 雷挂上后打火 ⇒ 超载（+2，最后一笔）⇒ 允许
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [114011, 115] }), side({ characters: [character(1, { hp: 10 })] })),
      facts,
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason.detail}`)
    // 1 雷（无加成） + 1 火 + 超载 2 = 4
    expect(result.opponentActiveProjectedHp).toBe(6)
    expect(result.evidence[1].bonus).toBe(2)
  })

  it("冻结：受到火元素伤害 +2 且只吃一次（第二笔火伤不再加成）", () => {
    const facts = factsOf({ 115: damage(3, 1) })
    const frozenTarget = character(1, { hp: 10, entities: [FROZEN_STATUS_DEF_ID] })
    // 两笔火伤（同一 defId 的两个实例）：第一笔吃冻结 +2 并移除状态，第二笔只有基础 1
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [115, 115] }), side({ characters: [frozenTarget] })),
      facts,
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason.detail}`)
    expect(result.evidence.map((row) => row.bonus)).toEqual([2, 0])
    expect(result.evidence.map((row) => row.applied)).toEqual([3, 1])
    expect(result.opponentActiveProjectedHp).toBe(10 - 3 - 1)
  })

  it("冻结被火伤移除后，冰伤打上火附着会走融化（+2，最后一笔允许）", () => {
    const facts = factsOf({ 115: damage(3, 1), 303211: damage(1, 1) })
    const result = projectEndPhaseIfBothEndNow(
      input(
        side({ summons: [115, 303211] }),
        side({ characters: [character(1, { hp: 10, entities: [FROZEN_STATUS_DEF_ID] })] }),
      ),
      facts,
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason.detail}`)
    // 火 1+2（冻结）挂上火；冰 1+2（融化，最后一笔）——换附着由反应表决定，投影只读加成
    expect(result.evidence.map((row) => row.bonus)).toEqual([2, 2])
    expect(result.opponentActiveProjectedHp).toBe(10 - 3 - 3)
  })

  it("冻结附加只在火/物理上生效（冰伤不吃 +2）", () => {
    const facts = factsOf({ 303211: damage(1, 1) })
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [303211] }), side({ characters: [character(1, { hp: 10, entities: [FROZEN_STATUS_DEF_ID] })] })),
      facts,
    )
    if (result.status !== "projected") throw new Error("expected projected")
    expect(result.evidence[0].bonus).toBe(0)
    expect(result.opponentActiveProjectedHp).toBe(9)
  })

  it("对手侧实体的结束阶段伤害打在我方角色上，不并入对手出战角色的血量", () => {
    const facts = factsOf({ 114011: damage(4, 1) })
    const result = projectEndPhaseIfBothEndNow(
      input(
        side({ characters: [character(1, { hp: 10 })] }),
        side({ characters: [character(2, { hp: 10 })], summons: [114011] }),
      ),
      facts,
    )
    if (result.status !== "projected") throw new Error("expected projected")
    expect(result.opponentActiveProjectedHp).toBe(10)
    expect(result.evidence).toEqual([])
  })

  it("穿透伤害不参与反应也不改附着（可以跟在任意附着后面）", () => {
    const facts = factsOf({ 301041: damage(8, 2), 114011: damage(4, 1) })
    const result = projectEndPhaseIfBothEndNow(
      input(
        side({ summons: [301041, 114011] }),
        side({ characters: [character(1, { hp: 10, aura: 3 })] }),
      ),
      facts,
    )
    if (result.status !== "projected") throw new Error(`expected projected, got ${result.reason.detail}`)
    // 穿透 2（附着火不变） + 雷 1（火+雷=超载，最后一笔 +2）
    expect(result.opponentActiveProjectedHp).toBe(10 - 2 - 3)
  })
})

// ── 3. 投影：弃权分支（未知不得当 0）───────────────────────────────────

describe("projectEndPhaseIfBothEndNow：弃权分支", () => {
  it("对手没有存活出战角色 ⇒ unknown（不是 0 血）", () => {
    const facts = factsOf({})
    const result = projectEndPhaseIfBothEndNow(
      input(side({}), side({ characters: [character(1, { defeated: true })] })),
      facts,
    )
    expect(result).toMatchObject({ status: "unknown", reason: { code: "no-active" } })
  })

  it("出战角色不存在（activeCharacterId 指向不存在的 id）⇒ unknown", () => {
    const facts = factsOf({})
    const result = projectEndPhaseIfBothEndNow(
      input(side({}), side({ activeCharacterId: 999, characters: [character(1)] })),
      facts,
    )
    expect(result).toMatchObject({ status: "unknown", reason: { code: "no-active" } })
  })

  it("任一侧实体效果未证 ⇒ unknown（原因码点名 defId）", () => {
    const facts = factsOf({ 114011: damage(4, 1), 999999: { kind: "unknown", why: "def-unknown:999999" } })
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [114011] }), side({ supports: [999999] })),
      facts,
    )
    expect(result).toMatchObject({ status: "unknown", reason: { code: "entity-unknown" } })
    if (result.status !== "unknown") throw new Error("unreachable")
    expect(result.reason.detail).toContain("999999")
  })

  it("目标有护盾 ⇒ unknown（吸收量不可知）", () => {
    const facts = factsOf({ 114011: damage(4, 1) })
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [114011] }), side({ characters: [character(1, { shield: 1 })] })),
      facts,
    )
    expect(result).toMatchObject({ status: "unknown", reason: { code: "shielded" } })
  })

  it("对手侧可能有减伤/护盾 ⇒ unknown（会让真实血量高于上界）", () => {
    const facts = factsOf({ 114011: damage(4, 1), 111: NONE }, [111])
    const result = projectEndPhaseIfBothEndNow(
      input(side({ summons: [114011] }), side({ combatStatuses: [111] })),
      facts,
    )
    expect(result).toMatchObject({ status: "unknown", reason: { code: "may-reduce-damage" } })
  })

  it("反应出现在非末位（跨越未建模的附着变化）⇒ unknown", () => {
    const facts = factsOf({ 114011: damage(4, 1), 115: damage(3, 1), 303211: damage(1, 1) })
    // 雷（附着火=超载，非末位）→ 火 → 冰
    const result = projectEndPhaseIfBothEndNow(
      input(
        side({ summons: [114011, 115, 303211] }),
        side({ characters: [character(1, { hp: 10, aura: 3 })] }),
      ),
      facts,
    )
    expect(result).toMatchObject({ status: "unknown", reason: { code: "order-sensitive" } })
  })

  it("第二笔反应也 ⇒ unknown（只允许最后一笔一次反应）", () => {
    const facts = factsOf({ 114011: damage(4, 1), 115: damage(3, 1) })
    // 附着火：雷 ⇒ 超载（末位，允许）；但若两笔都会反应则弃权
    const single = projectEndPhaseIfBothEndNow(
      input(side({ summons: [114011] }), side({ characters: [character(1, { hp: 10, aura: 3 })] })),
      facts,
    )
    expect(single.status).toBe("projected")
    const twoReactions = projectEndPhaseIfBothEndNow(
      input(
        side({ summons: [114011, 115] }),
        side({ characters: [character(1, { hp: 10, aura: 2 })] }),
      ),
      facts,
    )
    // 水附着：雷 ⇒ 感电（非末位）⇒ 弃权
    expect(twoReactions).toMatchObject({ status: "unknown", reason: { code: "order-sensitive" } })
  })

  it("弃权结果里不存在血量读数（结构上不可能把未知读成 0）", () => {
    const facts = factsOf({})
    const result = projectEndPhaseIfBothEndNow(
      input(side({}), side({ characters: [character(1, { defeated: true })] })),
      facts,
    )
    expect(result).not.toHaveProperty("opponentActiveProjectedHp")
  })
})

// ── 4. 适配器 ──────────────────────────────────────────────────────────

describe("适配器：Pb 视图与引擎状态喂出同一套公开面", () => {
  it("Pb 视图：血量/上限/附着/状态位/护盾/实体 defId 逐项映射", () => {
    const pb = {
      roundNumber: 3,
      currentTurn: 0,
      player: [
        {
          activeCharacterId: -1,
          character: [
            {
              id: -1,
              definitionId: 1605,
              health: 7,
              maxHealth: 10,
              energy: 0,
              maxEnergy: 0,
              aura: 4,
              defeated: false,
              tags: 4,
              entity: [{ id: -10, definitionId: FROZEN_STATUS_DEF_ID }],
            },
            {
              id: -2,
              definitionId: 1309,
              health: 4,
              maxHealth: 10,
              energy: 0,
              maxEnergy: 2,
              aura: 0,
              defeated: false,
              tags: 0,
              entity: [{ id: -11, definitionId: 0, shield: 3 }],
            },
          ],
          dice: [],
          handCard: [],
          summon: [{ id: -20, definitionId: 114011 }],
          support: [{ id: -21, definitionId: 321005 }],
          combatStatus: [{ id: -22, definitionId: 111, shield: 2 }],
          declaredEnd: false,
        },
        {
          activeCharacterId: -3,
          character: [
            {
              id: -3, definitionId: 1308, health: 9, maxHealth: 10,
              energy: 0, maxEnergy: 2, aura: 0, defeated: false, tags: 0, entity: [],
            },
          ],
          dice: [],
          handCard: [],
          summon: [],
          support: [],
          combatStatus: [],
          declaredEnd: false,
        },
      ],
    } as unknown as PbViewState

    const projectionInput = endPhaseProjectionInputFromPbView(pb, 0)
    expect(projectionInput.self.activeCharacterId).toBe(-1)
    const active = projectionInput.self.characters[0]
    expect(active).toMatchObject({ id: -1, defId: 1605, hp: 7, maxHp: 10, aura: 4, tags: 4 })
    expect(active.entities).toEqual([{ defId: FROZEN_STATUS_DEF_ID }])
    // 出战角色：角色实体护盾 0 + combatStatus 护盾 2 = 2（与 threat.shieldTotal 同源）
    expect(active.shield).toBe(2)
    // 后台角色：只算自身实体护盾
    expect(projectionInput.self.characters[1].shield).toBe(3)
    expect(projectionInput.self.summons).toEqual([{ defId: 114011 }])
    expect(projectionInput.self.supports).toEqual([{ defId: 321005 }])
    expect(projectionInput.self.combatStatuses).toEqual([{ defId: 111 }])
    expect(projectionInput.opponent.characters[0]).toMatchObject({ id: -3, hp: 9 })
  })

  it("引擎状态：同一局的公开面与 Pb 视图逐项一致（Stage 2 复用的前提）", () => {
    const state = actionPhaseState({ myCharacters: [1309, 1315, 1205], mySummons: [114011], dice: 8 })
    const projectionInput = endPhaseProjectionInputFromEngineState(state, 0)
    expect(projectionInput.self.summons).toEqual([{ defId: 114011 }])
    const active = projectionInput.self.characters[0]
    expect(active).toMatchObject({ hp: 10, maxHp: 10, defeated: false, aura: 0 })
    expect(active.shield).toBe(0)
    // 对手侧 fixture 固定三个靶子角色，无出战状态位
    expect(projectionInput.opponent.characters.length).toBe(3)
    expect(projectionInput.opponent.summons).toEqual([])
  })
})

// ── 5. 与真引擎对账（只用真实规则）───────────────────────────────────

describe("与真引擎对账：投影血量 == 双方宣布结束后引擎的实际血量", () => {
  /**
   * 把 fixture 的局面推进到双方都宣布结束，返回「对手出战角色」的最终血量。
   *
   * 引擎口径（`core/src/game.ts` 的 `endPhase`）：双方 `declaredEnd` 后清 flag → `endPhase`
   * → `handleEvent("onEndPhase")` 依次结算所有实体的结束阶段触发 ⇒ 召唤物伤害落在对方出战角色上。
   */
  async function actualHpAfterEndPhase(mySummons: readonly number[]): Promise<number> {
    const driver = new EngineDriver(
      actionPhaseState({ myCharacters: [1309, 1315, 1205], mySummons, dice: 8 }),
    )
    driver.start()
    try {
      // 双方各宣布结束一次即可推进到结束阶段（快速/慢速行动都不做）
      for (let step = 0; step < 4; step++) {
        const prompt = await driver.nextPrompt()
        const index = prompt.actions.findIndex((a) => a.action?.$case === "declareEnd")
        if (index < 0) break
        prompt.resolve(index)
        await driver.whenSettled()
        if (driver.state.roundNumber > 1) break
      }
      return healthOf(oppActive(driver))
    } finally {
      driver.terminate()
    }
  }

  it("奥兹 114011：投影 1 点雷伤，引擎实际结算也是 1 点", async () => {
    const before = 10
    const actual = await actualHpAfterEndPhase([114011])
    const facts = endPhaseFactsOf(data, { gameVersion: CURRENT_VERSION })
    const projected = projectEndPhaseIfBothEndNow(
      input(
        side({ summons: [114011] }),
        side({ characters: [character(1, { hp: before, defId: 1308 })] }),
      ),
      facts,
    )
    if (projected.status !== "projected") throw new Error(`expected projected, got ${projected.reason.code}`)
    expect(projected.opponentActiveProjectedHp).toBe(before - 1)
    expect(actual).toBe(projected.opponentActiveProjectedHp)
  }, 30_000)

  it("雷云 205：投影 2 点雷伤，引擎实际结算也是 2 点", async () => {
    const before = 10
    const actual = await actualHpAfterEndPhase([205])
    const facts = endPhaseFactsOf(data, { gameVersion: CURRENT_VERSION })
    const projected = projectEndPhaseIfBothEndNow(
      input(side({ summons: [205] }), side({ characters: [character(1, { hp: before, defId: 1308 })] })),
      facts,
    )
    if (projected.status !== "projected") throw new Error(`expected projected, got ${projected.reason.code}`)
    expect(actual).toBe(projected.opponentActiveProjectedHp)
    expect(actual).toBe(before - 2)
  }, 30_000)
})
