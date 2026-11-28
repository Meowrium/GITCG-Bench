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
 * decision-value（A 层）单测：三态 / 分母 / 例外 / 旧产物缺字段。
 *
 * 全部走纯函数 + 合成事实批次（不读盘、不接引擎）：
 * - 产骰未用：净增 > 0 且回合末仍在 ⇒ `not_observed`；被扣减 ⇒ `observed`；持续物 ⇒ `undecidable`；
 * - 增益未消费：窗口内无我方伤害 ⇒ `not_observed`；有伤害 ⇒ `undecidable/bonus-not-separable`（不写 observed）；
 * - 防守不可判：满血窄类才 `not_observed`，其余 `defense-motive` 一律 `undecidable`；
 * - 旧产物缺字段：窗口缺失 / 骰子快照缺失 / 无通道 ⇒ `missing` 或 `undecidable`，**绝不记 0**；
 * - 分母：`rate` 只吃 observed+not_observed，`missing` 与 `undecidable` 都不进分母。
 */

import { describe, expect, it } from "vitest"
import {
  DECISION_VALUE_READOUTS,
  DECISION_VALUE_REASON_CODES,
  attributionOfEntry,
  diceTimelineOf,
  formatDecisionValueInstance,
  generatedButUnusedDiceOf,
  layerKeyOf,
  routeOpportunityOf,
  sequenceOutcomeOf,
  summarizeDecisionValue,
  unconsumedBuffOf,
  unconsumedDefenseOf,
  windowEventFacts,
  type DecisionPointFacts,
  type DecisionValueCardFace,
  type DecisionValueInstance,
  type DecisionValueMutation,
  type DecisionValueSideFacts,
  type DecisionValueWindow,
  type SequenceFacts,
} from "./decision-value.js"

// ── 夹具 ────────────────────────────────────────────────────────────────

function sideFacts(overrides: Partial<DecisionValueSideFacts> = {}): DecisionValueSideFacts {
  return {
    dice: 4,
    selfTotalHp: 30,
    oppTotalHp: 30,
    selfFullHp: false,
    energy: 0,
    board: 2,
    oppAuras: [0, 0, 0],
    // t13 R2：gross 伤害按「我方来源 × 对手角色目标」归因，夹具给最小 id 向量
    selfOwnerIds: [11],
    oppCharacterIds: [21, 22, 23],
    ...overrides,
  }
}

function windowOf(overrides: Partial<DecisionValueWindow> = {}): DecisionValueWindow {
  return {
    mutations: [],
    before: sideFacts(),
    atRoundEnd: sideFacts(),
    emChannel: true,
    ...overrides,
  }
}

function face(overrides: Partial<DecisionValueCardFace> = {}): DecisionValueCardFace {
  return {
    known: true,
    modifierOnly: false,
    dynamic: false,
    creates: [],
    healCalls: 0,
    damageCalls: 0,
    reducesDamageTaken: null,
    shieldPoints: null,
    bonusDamages: null,
    ...overrides,
  }
}

function playCardFacts(opts: {
  window?: DecisionValueWindow | null
  face?: DecisionValueCardFace | null
  cardDefId?: number
  seq?: number
  layer?: "general" | "single"
} = {}): DecisionPointFacts {
  return {
    run: "run-a",
    game: "game-0001",
    side: 0,
    entry: {
      seq: opts.seq ?? 7,
      round: 2,
      turn: 3,
      phaseId: null,
      method: "action",
      candidateCount: 5,
      chosen: { actionCase: "playCard", cardDefId: opts.cardDefId ?? 330001, costSum: 1 },
      matchedRule: {
        scope: "global",
        priority: 41,
        ...(opts.layer === "single" ? { layer: "single" as const, layerLabel: "ju" } : { layer: "general" as const }),
      },
      fallbackUsed: false,
    },
    window: opts.window === undefined ? windowOf() : opts.window,
    cardFace: opts.face === undefined ? face() : opts.face,
  }
}

/** `resetDice` 变异（本模块骰子时间线的唯一来源） */
function diceReset(who: 0 | 1, reason: string, total: number): DecisionValueMutation {
  return { type: "resetDice", who, reason, value: Array.from({ length: total }, () => 1) }
}

// ── 读数 ①：产骰未用 ────────────────────────────────────────────────────

describe("generatedButUnusedDice", () => {
  it("净增骰子到回合末仍在 ⇒ not_observed，witness 带前后总量与未用量", () => {
    const facts = playCardFacts({
      window: windowOf({
        mutations: [diceReset(0, "generate", 6)],
        before: sideFacts({ dice: 4 }),
        atRoundEnd: sideFacts({ dice: 7 }), // 6 + 1（回合抽骰）——净增仍在
      }),
    })
    const instance = generatedButUnusedDiceOf(facts)!
    expect(instance.state).toBe("not_observed")
    expect(instance.reasonCode).toBe("ok")
    expect(instance.exception).toBe("none")
    expect(instance.denominatorClass).toBe("inner")
    expect(instance.witness["generated"]).toBe(2)
    expect(instance.witness["diceBefore"]).toBe(4)
    expect(instance.witness["diceAtRoundEnd"]).toBe(7)
    expect(instance.attribution.ruleKey).toBe("general:global:41")
    expect(instance.attribution.priority).toBe(41)
    expect(instance.instanceId).toBe("run-a/game-0001/side0/generatedButUnusedDice/7")
  })

  it("生成后被扣减 ⇒ observed（不误判为浪费）", () => {
    const facts = playCardFacts({
      window: windowOf({
        mutations: [diceReset(0, "generate", 6), diceReset(0, "consume", 4)],
        before: sideFacts({ dice: 4 }),
        atRoundEnd: sideFacts({ dice: 4 }),
      }),
    })
    const instance = generatedButUnusedDiceOf(facts)!
    expect(instance.state).toBe("observed")
    expect(instance.witness["consumedAfterGeneration"]).toBe(2)
  })

  it("打出物生成持续实体 ⇒ undecidable/persistent-storage-unknown（不得判 not_observed）", () => {
    const facts = playCardFacts({
      face: face({ creates: ["support"] }),
      window: windowOf({
        mutations: [diceReset(0, "generate", 6)],
        before: sideFacts({ dice: 4 }),
        atRoundEnd: sideFacts({ dice: 6 }),
      }),
    })
    const instance = generatedButUnusedDiceOf(facts)!
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("persistent-storage-unknown")
    expect(instance.exception).toBe("persistent-carry")
  })

  it("同区间两个产骰源 ⇒ undecidable/multi-source-interval", () => {
    const facts = playCardFacts({
      window: windowOf({
        mutations: [diceReset(0, "generate", 5), diceReset(0, "generate", 7)],
        before: sideFacts({ dice: 4 }),
        atRoundEnd: sideFacts({ dice: 7 }),
      }),
    })
    const instance = generatedButUnusedDiceOf(facts)!
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("multi-source-interval")
  })

  it("回合边界不可确定 ⇒ undecidable/turn-boundary-unknown", () => {
    const facts = playCardFacts({
      window: windowOf({
        mutations: [diceReset(0, "generate", 6)],
        before: sideFacts({ dice: 4 }),
        atRoundEnd: null,
      }),
    })
    const instance = generatedButUnusedDiceOf(facts)!
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("turn-boundary-unknown")
  })

  it("没有净增 ⇒ 不出实例（只进外层分母），不得读成「没有浪费」的实例", () => {
    const facts = playCardFacts({
      window: windowOf({ mutations: [], before: sideFacts({ dice: 4 }), atRoundEnd: sideFacts({ dice: 3 }) }),
    })
    expect(generatedButUnusedDiceOf(facts)).toBeNull()
  })

  it("旧产物（窗口缺失）⇒ missing 而不是 0", () => {
    const instance = generatedButUnusedDiceOf(playCardFacts({ window: null }))!
    expect(instance.state).toBe("missing")
    expect(instance.reasonCode).toBe("field-absent")
    expect(instance.denominatorClass).toBe("outer-only")
  })

  it("旧产物（骰子快照缺失）⇒ missing/field-absent", () => {
    const facts = playCardFacts({
      window: windowOf({ before: sideFacts({ dice: null }) }),
    })
    const instance = generatedButUnusedDiceOf(facts)!
    expect(instance.state).toBe("missing")
    expect(instance.reasonCode).toBe("field-absent")
  })

  it("空变异流且无 EM 通道 ⇒ undecidable/no-em-channel", () => {
    const facts = playCardFacts({
      window: windowOf({
        mutations: [diceReset(0, "generate", 6)],
        emChannel: false,
        before: sideFacts({ dice: 4 }),
        atRoundEnd: sideFacts({ dice: 6 }),
      }),
    })
    // 有 resetDice 事件 ⇒ 仍可算；构造「无事件且无通道」的旧产物
    expect(generatedButUnusedDiceOf(facts)!.state).toBe("not_observed")
    const legacy = playCardFacts({
      window: windowOf({ mutations: [], emChannel: false, before: sideFacts({ dice: 4 }), atRoundEnd: null }),
    })
    expect(generatedButUnusedDiceOf(legacy)).toBeNull()
  })

  it("diceTimelineOf 只数本侧、只数 generate 的正增量", () => {
    const window = windowOf({
      mutations: [
        diceReset(1, "generate", 9), // 对手：不计
        diceReset(0, "generate", 6),
        diceReset(0, "consume", 3),
      ],
    })
    const timeline = diceTimelineOf(window, 0)!
    expect(timeline.generated).toBe(2)
    expect(timeline.consumedAfterGeneration).toBe(3)
    expect(timeline.generationEvents).toBe(1)
  })
})

// ── 读数 ②：增益未消费 ──────────────────────────────────────────────────

describe("unconsumedBuff", () => {
  const buffFace = face({ modifierOnly: true })

  it("窗口内无我方伤害事件、无持续物 ⇒ not_observed", () => {
    const facts = playCardFacts({ face: buffFace })
    const instance = unconsumedBuffOf(facts)!
    expect(instance.state).toBe("not_observed")
    expect(instance.reasonCode).toBe("ok")
    expect(instance.witness["damageEventsInWindow"]).toBe(0)
  })

  it("窗口内有我方伤害 ⇒ undecidable/bonus-not-separable（不写 observed）", () => {
    const facts = playCardFacts({
      face: buffFace,
      window: windowOf({
        mutations: [{ type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 3 } } }],
      }),
    })
    const instance = unconsumedBuffOf(facts)!
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("bonus-not-separable")
  })

  it("增益打出物生成持续实体 ⇒ undecidable/persistent-carry", () => {
    const facts = playCardFacts({ face: face({ modifierOnly: true, creates: ["support"] }) })
    const instance = unconsumedBuffOf(facts)!
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("persistent-storage-unknown")
  })

  it("卡面 dynamic ⇒ undecidable/card-face-dynamic", () => {
    const facts = playCardFacts({ face: face({ modifierOnly: true, dynamic: true }) })
    expect(unconsumedBuffOf(facts)!.reasonCode).toBe("card-face-dynamic")
  })

  it("卡面查不到 ⇒ 不出实例（不得当「无增益」）", () => {
    expect(unconsumedBuffOf(playCardFacts({ face: null }))).toBeNull()
  })
})

// ── 读数 ③：防守不可判 ──────────────────────────────────────────────────

describe("unconsumedDefense", () => {
  const healFace = face({ healCalls: 2 })

  it("实际恢复 HP ⇒ observed", () => {
    const facts = playCardFacts({
      face: healFace,
      window: windowOf({ before: sideFacts({ selfTotalHp: 24 }), atRoundEnd: sideFacts({ selfTotalHp: 27 }) }),
    })
    const instance = unconsumedDefenseOf(facts)!
    expect(instance.state).toBe("observed")
    expect(instance.witness["selfHpDelta"]).toBe(3)
  })

  it("满血窄类（无恢复、无持续物）⇒ not_observed", () => {
    const facts = playCardFacts({
      face: healFace,
      window: windowOf({ before: sideFacts({ selfTotalHp: 30, selfFullHp: true }), atRoundEnd: sideFacts({ selfTotalHp: 30 }) }),
    })
    expect(unconsumedDefenseOf(facts)!.state).toBe("not_observed")
  })

  it("没挨打但非满血 ⇒ undecidable/defense-motive（不得仅凭「没受伤」判错）", () => {
    const facts = playCardFacts({
      face: healFace,
      window: windowOf({ before: sideFacts({ selfTotalHp: 27, selfFullHp: false }), atRoundEnd: sideFacts({ selfTotalHp: 27 }) }),
    })
    const instance = unconsumedDefenseOf(facts)!
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("defense-motive")
    expect(instance.exception).toBe("defense-motive")
  })

  it("治疗目标/血量不可读 ⇒ undecidable/heal-target-unknown", () => {
    const facts = playCardFacts({
      face: healFace,
      window: windowOf({ before: sideFacts({ selfTotalHp: null }), atRoundEnd: sideFacts() }),
    })
    expect(unconsumedDefenseOf(facts)!.reasonCode).toBe("heal-target-unknown")
  })

  it("减伤类（有 .decreaseDamage 字面量）⇒ undecidable/defense-motive，只进外层分母", () => {
    const facts = playCardFacts({ face: face({ modifierOnly: true, healCalls: 0, reducesDamageTaken: 2 }) })
    const instance = unconsumedDefenseOf(facts)!
    expect(instance.state).toBe("undecidable")
    expect(instance.denominatorClass).toBe("outer-only")
  })

  it("纯增伤卡（只有 .increaseDamage，无治疗/减伤/护盾）⇒ 不出实例（t7 F1 修复）", () => {
    const facts = playCardFacts({ face: face({ modifierOnly: true, healCalls: 0, bonusDamages: [1, 3] }) })
    expect(unconsumedDefenseOf(facts)).toBeNull()
  })
})

// ── 读数 ④：序列收益 ────────────────────────────────────────────────────

describe("sequenceOutcome", () => {
  function sequenceFacts(overrides: Partial<SequenceFacts> = {}): SequenceFacts {
    return {
      run: "run-a",
      game: "game-0001",
      side: 0,
      round: 2,
      seqs: [3, 4],
      attribution: attributionOfEntry({
        seq: 3,
        round: 2,
        turn: 3,
        phaseId: null,
        method: "action",
        candidateCount: 4,
        chosen: null,
        matchedRule: { scope: "global", priority: 12, layer: "general" },
        fallbackUsed: false,
      }, [3, 4]),
      window: windowOf({ before: sideFacts(), atRoundEnd: sideFacts() }),
      actionsUsed: 2,
      ...overrides,
    }
  }

  it("有受益分项 ⇒ observed（gross 伤害来自 e 事件，治疗来自快照差分）", () => {
    const facts = sequenceFacts({
      window: windowOf({
        before: sideFacts({ oppTotalHp: 30, selfTotalHp: 20 }),
        atRoundEnd: sideFacts({ oppTotalHp: 24, selfTotalHp: 23 }),
        mutations: [
          { type: "createEntity", target: { who: 0, type: "summons" } },
          {
            type: "pushPhaseDamageLog",
            damageEvent: { damageInfo: { value: 6, type: 0, source: { id: 11 }, target: { id: 21 } } },
          },
        ],
      }),
    })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.state).toBe("observed")
    expect(instance.witness["damageToOpponent"]).toBe(6)
    expect(instance.witness["healSelf"]).toBe(3)
    expect(instance.witness["summonsCreated"]).toBe(1)
    expect(instance.witness["reactionSplit"]).toBe("available")
    expect(instance.witness["actionsUsed"]).toBe(2)
  })

  it("全部受益分项为 0 ⇒ not_observed（读数，不是价值判断）", () => {
    const instance = sequenceOutcomeOf(sequenceFacts())
    expect(instance.state).toBe("not_observed")
    expect(instance.reasonCode).toBe("ok")
  })

  it("存在不可判分项（快照缺实体 id 向量 ⇒ gross 不可判）⇒ undecidable/partial-item，不合成 0", () => {
    const facts = sequenceFacts({
      window: windowOf({ before: sideFacts({ selfOwnerIds: null, oppCharacterIds: null }) }),
    })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("partial-item")
    expect(instance.witness["damageToOpponent"]).toBeNull()
  })

  it("窗口缺失 ⇒ missing（旧产物不参与序列收益统计）", () => {
    const instance = sequenceOutcomeOf(sequenceFacts({ window: null }))
    expect(instance.state).toBe("missing")
    expect(instance.denominatorClass).toBe("outer-only")
  })

  it("无 EM 通道 ⇒ reactionSplit=unavailable（分项不变 0）", () => {
    const facts = sequenceFacts({ window: windowOf({ emChannel: false }) })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.witness["reactionSplit"]).toBe("unavailable")
    expect(instance.witness["reactionDamage"]).toBeNull()
  })

  it("windowEventFacts 只数本侧的造伤/治疗/召唤物", () => {
    const window = windowOf({
      mutations: [
        { type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 4 } } },
        { type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 2, healKind: "COMMON" } } },
        { type: "createEntity", target: { who: 1, type: "summons" } },
        { type: "createAttachment", target: { who: 0 } },
        { type: "setPlayerFlag", who: 0, flagName: "declaredEnd", value: true } as unknown as DecisionValueMutation,
      ],
    })
    const events = windowEventFacts(window, 0)
    expect(events.selfDamageEvents).toBe(1)
    expect(events.selfDamageValue).toBe(4)
    expect(events.selfHealEvents).toBe(1)
    expect(events.summonsCreated).toBe(0)
    expect(events.attachmentsCreated).toBe(1)
    expect(events.declaredEnd).toBe(true)
  })
})

// ── 读数 ⑤：路线机会成本 ────────────────────────────────────────────────

describe("routeOpportunity", () => {
  const attribution = attributionOfEntry({
    seq: 9,
    round: 3,
    turn: 1,
    phaseId: null,
    method: "action",
    candidateCount: 3,
    chosen: { actionCase: "switchActive", targetDefId: 1502 },
    matchedRule: { scope: "global", priority: 5, layer: "single", layerLabel: "ju" },
    fallbackUsed: false,
  })

  function make(verdict: Parameters<typeof routeOpportunityOf>[0]["verdict"], damageDelta: number | null, reason?: string) {
    return routeOpportunityOf({
      run: "run-a",
      game: "game-0001",
      side: 0,
      seq: 9,
      verdict,
      damageDelta,
      ...(reason !== undefined ? { reason } : {}),
      witness: { counts: { completed: 1, truncated: 0, infeasible: 1 } },
    }, attribution)
  }

  it("advantage/disadvantage 都算 observed（存在可比较候选）", () => {
    expect(make("advantage", 3).state).toBe("observed")
    expect(make("disadvantage", -2).state).toBe("observed")
    expect(make("advantage", 3).attribution.ruleKey).toBe("single:ju:global:5")
  })

  it("候选全不可行 ⇒ not_observed（机会成本 0，不是零差）", () => {
    const instance = make("no-alternative", null)
    expect(instance.state).toBe("not_observed")
    expect(instance.witness["damageDelta"]).toBeNull()
  })

  it("行动权不可比 ⇒ undecidable/incomparable-actionright + 例外码", () => {
    const instance = make("incomparable", null, "incomparable-actionright")
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("incomparable-actionright")
    expect(instance.exception).toBe("incomparable-actionright")
  })

  it("截断/随机分支 ⇒ undecidable，damageDelta 保持 null（不返回零差）", () => {
    const truncated = make("undecidable", null, "truncated")
    expect(truncated.state).toBe("undecidable")
    expect(truncated.witness["damageDelta"]).toBeNull()
    expect(make("undecidable", null, "rng-divergent-unresolved").reasonCode).toBe("rng-divergent-unresolved")
  })
})

// ── 分母与汇聚 ──────────────────────────────────────────────────────────

describe("summarizeDecisionValue", () => {
  function instance(partial: Partial<DecisionValueInstance> & Pick<DecisionValueInstance, "readout" | "state">): DecisionValueInstance {
    return {
      instanceId: `${partial.readout}-${partial.state}-${partial.seq ?? 0}-${partial.attribution?.ruleKey ?? "none"}`,
      run: "run-a",
      game: "game-0001",
      side: 0,
      seq: partial.seq ?? 0,
      reasonCode: "ok",
      witness: {},
      attribution: attributionOfEntry({
        seq: partial.seq ?? 0,
        round: 1,
        turn: 1,
        phaseId: null,
        method: "action",
        candidateCount: 1,
        chosen: null,
        matchedRule: { scope: "global", priority: 1, layer: "general" },
        fallbackUsed: false,
      }),
      denominatorClass: "inner",
      evidenceSources: ["trace"],
      exception: "none",
      ...partial,
    }
  }

  it("rate 只吃 observed + not_observed；undecidable 与 missing 都不进分母", () => {
    const instances: DecisionValueInstance[] = [
      instance({ readout: "generatedButUnusedDice", state: "not_observed" }),
      instance({ readout: "generatedButUnusedDice", state: "observed" }),
      instance({ readout: "generatedButUnusedDice", state: "undecidable", reasonCode: "multi-source-interval" }),
      instance({ readout: "generatedButUnusedDice", state: "missing", reasonCode: "field-absent", denominatorClass: "outer-only" }),
    ]
    const rows = summarizeDecisionValue(instances, { generatedButUnusedDice: 10 })
    const row = rows.find((r) => r.readout === "generatedButUnusedDice")!
    expect(row.eligibleOuter).toBe(10) // 外层 = 显式声明的合法点数（不是实例数）
    expect(row.eligibleInner).toBe(3) // 4 个实例里 1 个 outer-only
    expect(row.rate).toBeCloseTo(0.5)
    expect(row.undecidableShare).toBeCloseTo(0.1)
    expect(row.coverage).toBeCloseTo(0.3)
    expect(row.undecidableReasons).toEqual({ "multi-source-interval": 1 })
    expect(row.byLayer["general"]).toEqual({
      eligibleOuter: 4,
      eligibleInner: 3,
      observed: 1,
      notObserved: 1,
      undecidable: 1,
      missing: 1,
    })
  })

  it("分母为 0 ⇒ rate/coverage 为 null（不是 0）", () => {
    const rows = summarizeDecisionValue([], {})
    for (const row of rows) {
      expect(row.rate).toBeNull()
      expect(row.coverage).toBeNull()
      expect(row.undecidableShare).toBeNull()
    }
    expect(rows.map((r) => r.readout)).toEqual([...DECISION_VALUE_READOUTS])
  })

  it("逐层归因区分 general / single（协议 §6.2）", () => {
    const general = instance({ readout: "unconsumedBuff", state: "not_observed", seq: 1 })
    const single = instance({ readout: "unconsumedBuff", state: "observed", seq: 2 })
    single.attribution = attributionOfEntry({
      seq: 2,
      round: 1,
      turn: 1,
      phaseId: null,
      method: "action",
      candidateCount: 1,
      chosen: null,
      matchedRule: { scope: "global", priority: 3, layer: "single", layerLabel: "ju" },
      fallbackUsed: false,
    })
    const row = summarizeDecisionValue([general, single]).find((r) => r.readout === "unconsumedBuff")!
    expect(Object.keys(row.byLayer).sort()).toEqual(["general", "single:ju"])
    expect(layerKeyOf(single.attribution)).toBe("single:ju")
  })

  it("理由码闭集覆盖报告里出现的所有码", () => {
    for (const code of ["multi-source-interval", "defense-motive", "partial-item", "field-absent"]) {
      expect(DECISION_VALUE_REASON_CODES as readonly string[]).toContain(code)
    }
  })
})

describe("formatDecisionValueInstance", () => {
  it("一行里能逐实例追溯 run/game/seq、层、priority、ruleKey、seq 列表与三态", () => {
    const facts = playCardFacts({
      window: windowOf({
        mutations: [diceReset(0, "generate", 6)],
        before: sideFacts({ dice: 4 }),
        atRoundEnd: sideFacts({ dice: 7 }),
      }),
      layer: "single",
    })
    const line = formatDecisionValueInstance(generatedButUnusedDiceOf(facts)!)
    expect(line).toContain("run-a/game-0001/side0/generatedButUnusedDice/7")
    expect(line).toContain("not_observed")
    expect(line).toContain("layer=single:ju")
    expect(line).toContain("rule=single:ju:global:41")
    expect(line).toContain("prio=41")
    expect(line).toContain("seq=[7]")
  })
})

// ── t7 修复轮（t3 findings F1/F7/F8/F9）─────────────────────────────────

describe("t7 F1：纯增伤卡不得进 unconsumedDefense", () => {
  it("modifierOnly + bonusDamages 的纯增伤卡 ⇒ 不出实例（此前被当减伤卡污染外层分母）", () => {
    const facts = playCardFacts({ face: face({ modifierOnly: true, bonusDamages: [2] }) })
    expect(unconsumedDefenseOf(facts)).toBeNull()
  })

  it("有 .decreaseDamage 字面量 ⇒ 减伤实例（outer-only / defense-motive）", () => {
    const facts = playCardFacts({ face: face({ modifierOnly: true, reducesDamageTaken: 2 }) })
    const instance = unconsumedDefenseOf(facts)!
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("defense-motive")
    expect(instance.denominatorClass).toBe("outer-only")
    expect(instance.witness["reducesDamageTaken"]).toBe(2)
  })

  it("有 .shield 字面量 ⇒ 护盾实例（outer-only / defense-motive）", () => {
    const facts = playCardFacts({ face: face({ modifierOnly: true, shieldPoints: 3 }) })
    const instance = unconsumedDefenseOf(facts)!
    expect(instance.reasonCode).toBe("defense-motive")
    expect(instance.witness["shieldPoints"]).toBe(3)
  })

  it("有治疗量的卡仍走治疗腿（不被减伤腿接管）", () => {
    const facts = playCardFacts({
      face: face({ healCalls: 1, reducesDamageTaken: 1 }),
      window: windowOf({ before: sideFacts({ selfTotalHp: 24 }), atRoundEnd: sideFacts({ selfTotalHp: 26 }) }),
    })
    const instance = unconsumedDefenseOf(facts)!
    expect(instance.state).toBe("observed")
    expect(instance.witness["selfHpDelta"]).toBe(2)
  })
})

describe("t7 F9：产骰未用必须是「全部扣减」或「回到生成前水平」", () => {
  it("部分消耗（生成 2、只扣 1、回合末仍高于生成前）⇒ not_observed + unusedDice", () => {
    const facts = playCardFacts({
      window: windowOf({
        mutations: [diceReset(0, "generate", 6), diceReset(0, "consume", 5)],
        before: sideFacts({ dice: 4 }),
        atRoundEnd: sideFacts({ dice: 5 }),
      }),
    })
    const instance = generatedButUnusedDiceOf(facts)!
    expect(instance.state).toBe("not_observed")
    expect(instance.witness["generated"]).toBe(2)
    expect(instance.witness["consumedAfterGeneration"]).toBe(1)
    expect(instance.witness["unconsumedGenerated"]).toBe(1)
    expect(instance.witness["unusedDice"]).toBe(1)
  })

  it("全部扣减 ⇒ observed", () => {
    const facts = playCardFacts({
      window: windowOf({
        mutations: [diceReset(0, "generate", 6), diceReset(0, "consume", 4)],
        before: sideFacts({ dice: 4 }),
        atRoundEnd: sideFacts({ dice: 4 }),
      }),
    })
    expect(generatedButUnusedDiceOf(facts)!.state).toBe("observed")
  })
})

describe("t7 F8：增益读数按卡面 bonusDamages 给 observed", () => {
  it("有字面量增伤且窗口内我方伤害 ≥ 最小增伤 ⇒ observed（下界判据）", () => {
    const facts = playCardFacts({
      face: face({ modifierOnly: true, bonusDamages: [2] }),
      window: windowOf({
        mutations: [{ type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 3 } } }],
      }),
    })
    const instance = unconsumedBuffOf(facts)!
    expect(instance.state).toBe("observed")
    expect(instance.witness["smallestBonus"]).toBe(2)
    expect(instance.witness["separability"]).toBe("lower-bound-only")
  })

  it("无字面量增伤（bonusDamages=null）且窗口有伤害 ⇒ 仍 undecidable/bonus-not-separable", () => {
    const facts = playCardFacts({
      face: face({ modifierOnly: true }),
      window: windowOf({
        mutations: [{ type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 3 } } }],
      }),
    })
    expect(unconsumedBuffOf(facts)!.reasonCode).toBe("bonus-not-separable")
  })
})

describe("t7 F7：未对齐 action 点在 denominators 单列", () => {
  it("summarizeDecisionValue 把 unalignedActionPoints 带进每一行，且不进任何分子分母", () => {
    const rows = summarizeDecisionValue([], {}, { unalignedActionPoints: 4 })
    for (const row of rows) {
      expect(row.unalignedActionPoints).toBe(4)
      expect(row.eligibleOuter).toBe(0)
      expect(row.rate).toBeNull()
    }
  })
})

// ── t9 N2：sequenceOutcome witness 写 kind ───────────────────────────────

describe("t9 N2：序列读数的 witness 带 kind", () => {
  const attribution = attributionOfEntry({
    seq: 3,
    round: 2,
    turn: 3,
    phaseId: null,
    method: "action",
    candidateCount: 4,
    chosen: null,
    matchedRule: { scope: "global", priority: 12, layer: "general" },
    fallbackUsed: false,
  }, [3, 4])

  function facts(kind?: "turn" | "switchCombo"): SequenceFacts {
    return {
      run: "run-a",
      game: "game-0001",
      side: 0,
      round: 2,
      seqs: [3, 4],
      attribution,
      window: windowOf({ before: sideFacts(), atRoundEnd: sideFacts({ oppTotalHp: 26 }) }),
      actionsUsed: 2,
      ...(kind !== undefined ? { kind } : {}),
    }
  }

  it("整回合序列 ⇒ witness.kind = \"turn\"（缺省）", () => {
    expect(sequenceOutcomeOf(facts()).witness["kind"]).toBe("turn")
  })

  it("换人组合序列 ⇒ witness.kind = \"switchCombo\"（聚合可据此过滤）", () => {
    expect(sequenceOutcomeOf(facts("switchCombo")).witness["kind"]).toBe("switchCombo")
  })
})

// ── t11 P1：sequenceOutcome 主聚合只收 turn 行 ───────────────────────────

describe("t11 P1：switchCombo 不得进 turn 主分母或合计", () => {
  const attribution = attributionOfEntry({
    seq: 3,
    round: 2,
    turn: 3,
    phaseId: null,
    method: "action",
    candidateCount: 4,
    chosen: null,
    matchedRule: { scope: "global", priority: 12, layer: "general" },
    fallbackUsed: false,
  }, [3, 4])

  function seqInstance(seq: number, kind: "turn" | "switchCombo", state: DecisionValueInstance["state"]): DecisionValueInstance {
    return {
      instanceId: `run-a/game-0001/side0/sequenceOutcome/${seq}`,
      readout: "sequenceOutcome",
      run: "run-a",
      game: "game-0001",
      side: 0,
      seq,
      state,
      reasonCode: "ok",
      witness: { kind, seqs: [seq] },
      attribution,
      denominatorClass: "inner",
      evidenceSources: ["trace"],
      exception: "none",
    }
  }

  it("totals（outer/inner/observed/rate）只吃 turn 行；switchCombo 走 byKind 且标 includedInTotals=false", () => {
    const instances = [
      seqInstance(3, "turn", "observed"),
      seqInstance(4, "turn", "not_observed"),
      seqInstance(5, "switchCombo", "observed"),
      seqInstance(6, "switchCombo", "undecidable"),
    ]
    // outer = turn-only 2（IO 口径）；若把 switchCombo 也数进去会是 4
    const rows = summarizeDecisionValue(instances, { sequenceOutcome: 2 })
    const row = rows.find((r) => r.readout === "sequenceOutcome")!
    expect(row.eligibleOuter).toBe(2)
    expect(row.eligibleInner).toBe(2)
    expect(row.observed).toBe(1)
    expect(row.notObserved).toBe(1)
    expect(row.undecidable).toBe(0)
    expect(row.rate).toBeCloseTo(0.5)
    expect(row.byKind?.["turn"]).toEqual({
      eligibleInner: 2,
      observed: 1,
      notObserved: 1,
      undecidable: 0,
      missing: 0,
      rate: 0.5,
      includedInTotals: true,
    })
    expect(row.byKind?.["switchCombo"]).toEqual({
      eligibleInner: 2,
      observed: 1,
      notObserved: 0,
      undecidable: 1,
      missing: 0,
      rate: 0,
      includedInTotals: false,
    })
    // 组合行不进任何合计：observed+notObserved+undecidable 恰好等于 turn 行数
    expect(row.observed + row.notObserved + row.undecidable).toBe(2)
  })

  it("只有 switchCombo 时主口径为空（不把它折算进 rate）", () => {
    const rows = summarizeDecisionValue([seqInstance(5, "switchCombo", "observed")], { sequenceOutcome: 0 })
    const row = rows.find((r) => r.readout === "sequenceOutcome")!
    expect(row.observed).toBe(0)
    expect(row.rate).toBeNull()
    expect(row.byKind?.["switchCombo"]?.observed).toBe(1)
  })

  it("非 sequenceOutcome 的读数不出 byKind（不改变其它读数的行形状）", () => {
    const rows = summarizeDecisionValue([seqInstance(3, "turn", "observed")], {})
    const other = rows.find((r) => r.readout === "generatedButUnusedDice")!
    expect(other.byKind).toBeUndefined()
  })
})

// ── t13（t4 复核）：aura 用快照补、reaction 缺失不构成 partial ─────────────

describe("t13：受益判据只看可测分项", () => {
  const attribution = attributionOfEntry({
    seq: 3,
    round: 2,
    turn: 3,
    phaseId: null,
    method: "action",
    candidateCount: 4,
    chosen: null,
    matchedRule: { scope: "global", priority: 12, layer: "general" },
    fallbackUsed: false,
  }, [3, 4])

  function sequence(overrides: {
    before?: Partial<Parameters<typeof sideFacts>[0]>
    after?: Partial<Parameters<typeof sideFacts>[0]>
    mutations?: readonly DecisionValueMutation[]
    emChannel?: boolean
  }): SequenceFacts {
    return {
      run: "run-a",
      game: "game-0001",
      side: 0,
      round: 2,
      seqs: [3, 4],
      attribution,
      window: {
        mutations: overrides.mutations ?? [],
        before: sideFacts(overrides.before),
        atRoundEnd: sideFacts(overrides.after),
        emChannel: overrides.emChannel ?? false,
      },
      actionsUsed: 2,
      kind: "turn",
    }
  }

  it("aura 由快照 oppAuras 差分得出（新增附着 ⇒ 计 1，进入受益分项）", () => {
    const facts = sequence({
      before: { oppAuras: [0, 0, 0] },
      after: { oppAuras: [2, 0, 0] },
    })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.witness["auraApplied"]).toBe(1)
    expect(instance.state).toBe("observed")
  })

  it("aura 快照缺失 ⇒ auraApplied=null 且整行 undecidable/partial-item（不得把 null 当 0）", () => {
    const facts = sequence({
      before: { oppAuras: null },
      after: { oppAuras: [2, 0, 0], oppTotalHp: 26 },
    })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.witness["auraApplied"]).toBeNull()
    expect(instance.state).toBe("undecidable")
    expect(instance.reasonCode).toBe("partial-item")
  })

  it("无 EM 通道（reactionDamage=null / reactionSplit=unavailable）⇒ 仍按可测分项判定", () => {
    const facts = sequence({
      before: { oppTotalHp: 30 },
      after: { oppTotalHp: 27 },
      emChannel: false,
      mutations: [
        { type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 3, type: 0, source: { id: 11 }, target: { id: 21 } } } },
      ],
    })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.witness["reactionSplit"]).toBe("unavailable")
    expect(instance.witness["reactionDamage"]).toBeNull()
    expect(instance.state).toBe("observed")
    expect(instance.reasonCode).toBe("ok")
  })

  it("damageToOpponent = gross（我方来源事件累加），netOppHpDelta 单列对账", () => {
    const facts = sequence({
      before: { oppTotalHp: 30 },
      after: { oppTotalHp: 30 },
      mutations: [
        { type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 4, type: 0, source: { id: 11 }, target: { id: 21 } } } },
        { type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 4, healKind: "COMMON", target: { id: 21 } } } },
      ],
    })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.witness["damageToOpponent"]).toBe(4)
    expect(instance.witness["netOppHpDelta"]).toBe(0)
  })

  it("穿透伤害单列，不进 damageToOpponent", () => {
    const facts = sequence({
      before: { oppTotalHp: 30 },
      after: { oppTotalHp: 27 },
      mutations: [
        { type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 2, type: 0, source: { id: 11 }, target: { id: 21 } } } },
        { type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 1, type: 8, source: { id: 11 }, target: { id: 22 } } } },
        { type: "pushPhaseDamageLog", damageEvent: { damageInfo: { value: 5, type: 0, source: { id: 99 }, target: { id: 21 } } } },
      ],
    })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.witness["damageToOpponent"]).toBe(2)
    expect(instance.witness["piercingDamage"]).toBe(1)
    expect(instance.state).toBe("observed")
  })

  it("aura 移除不自动算收益（before 有附着、after 清空 ⇒ auraApplied=0）", () => {
    const facts = sequence({
      before: { oppAuras: [2, 0, 0] },
      after: { oppAuras: [0, 0, 0] },
    })
    const instance = sequenceOutcomeOf(facts)
    expect(instance.witness["auraApplied"]).toBe(0)
    expect(instance.witness["auraRemoved"]).toBe(1)
    expect(instance.state).toBe("not_observed")
  })
})
