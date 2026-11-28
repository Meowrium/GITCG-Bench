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
 * `condition-excludes-witness` 求值器与决策点对齐的单测。
 *
 * 验收口径（D 层关闭合同）：
 * - 三态：`true` / `false` / `unknown`；只有「全合取明确 `false` 且无 `unknown`」才关闭；
 * - `unknown` 的来源必须齐：字段在本点不可求值、执行期累计字段族、`opp.estimate.*` 盲区、
 *   `opp.threat.*Post` 的静态回落（t9/F1：回落值不是执行期真值）、动态引用侧不可求值、
 *   有序比较类型不符；
 * - 对齐：身份（run/game/side/seq）+ 骰面见证（`diceBefore`）+ 执行期 trace 归因；
 * - 键歧义 ⇒ 该键不进索引（对齐失败 ⇒ 保持阻断，不猜）；
 * - 归档回归用**生产单侧口径**（`side=args.side`）：单侧语料必须覆盖全部 `wouldClose`
 *   决策点（两侧并集 fixture 只是超集用例）。
 */

import { describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import type { DecisionValueInstance } from "../decision-value.js"
import { resolvePlanField, type PlanFieldContext, type PbViewState } from "../fields.js"
import { loadReplayCorpus, type ReplayCorpus, type ReplayPoint } from "../plan-replay.js"
import type { OpponentEstimateSnapshot } from "../opp-estimate.js"
import {
  compareTriState,
  evaluateWhenTriState,
  formatConditionExclusionProof,
  indexWitnessPoints,
  proveConditionExcludesWitness,
  resolveWitnessField,
  staticContextFieldTrusted,
  witnessDecisionPointOf,
  witnessPointLookupOf,
  type WitnessDecisionPoint,
} from "./decision-value-witness-replay.js"

const gameData = getData(CURRENT_VERSION)

/** 玩家视角 state 最小构造（只填 fields.ts 求值面用到的键） */
function state(opts?: {
  dice?: number[]
  alive?: number
  round?: number
  turn?: number
  energy?: number
  maxEnergy?: number
  /** 本侧出战角色当前 HP（threat 读数用；缺省 10） */
  selfHp?: number
  /** 对手骰面（threat 读数用；缺省空） */
  oppDice?: number[]
}): PbViewState {
  const dice = opts?.dice ?? [1]
  const alive = opts?.alive ?? 2
  const energy = opts?.energy ?? 0
  const maxEnergy = opts?.maxEnergy ?? 2
  const mkChar = (definitionId: number, hp: number, id: number, defeated = false) => ({
    id,
    definitionId,
    health: defeated ? 0 : hp,
    maxHealth: 10,
    energy,
    maxEnergy,
    aura: 0,
    defeated,
  })
  const sideOf = (ids: [number, number, number], defIds: [number, number, number], aliveCount: number) => ({
    activeCharacterId: ids[0],
    character: [
      mkChar(defIds[0], opts?.selfHp ?? 10, ids[0], aliveCount < 1),
      mkChar(defIds[1], 8, ids[1], aliveCount < 2),
      mkChar(defIds[2], 8, ids[2], aliveCount < 3),
    ],
    dice: [] as number[],
    handCard: [],
    summon: [],
    support: [],
    combatStatus: [],
    declaredEnd: false,
    initiativeSkill: [],
    legendUsed: false,
    pileCard: [],
  })
  return {
    roundNumber: opts?.round ?? 4,
    currentTurn: opts?.turn ?? 0,
    player: [
      { ...sideOf([-1, -2, -3], [1605, 1309, 1602], alive), dice },
      { ...sideOf([-4, -5, -6], [2301, 2302, 2303], 3), dice: opts?.oppDice ?? [] },
    ],
  } as unknown as PbViewState
}

function ctx(opts?: Parameters<typeof state>[0] & { side?: 0 | 1; phaseId?: string | null }): PlanFieldContext {
  return {
    state: state(opts),
    side: opts?.side ?? 0,
    phaseId: opts?.phaseId ?? null,
    actionsTakenThisTurn: 0,
    gameData,
  }
}

function instance(opts?: {
  run?: string
  game?: string
  side?: 0 | 1
  seq?: number
  ruleKey?: string
  readout?: DecisionValueInstance["readout"]
  witness?: Record<string, unknown>
}): DecisionValueInstance {
  const readout = opts?.readout ?? "generatedButUnusedDice"
  return {
    instanceId: `${opts?.run ?? "run-a"}/${opts?.game ?? "game-0001"}/side${opts?.side ?? 0}/${readout}/${opts?.seq ?? 7}`,
    readout,
    run: opts?.run ?? "run-a",
    game: opts?.game ?? "game-0001",
    side: opts?.side ?? 0,
    seq: opts?.seq ?? 7,
    state: "not_observed",
    reasonCode: "ok",
    witness: opts?.witness ?? { generated: 1, diceBefore: 1, diceAtRoundEnd: 2 },
    attribution: {
      layer: "general",
      layerLabel: null,
      ruleKey: opts?.ruleKey ?? "general:global:18",
      priority: 18,
      scope: "global",
      seq: [opts?.seq ?? 7],
    },
    denominatorClass: "inner",
    evidenceSources: ["trace"],
    exception: "none",
  }
}

function point(opts?: {
  run?: string
  game?: string
  side?: 0 | 1
  seq?: number
  round?: number
  turn?: number
  traceRule?: string | null
  stateOpts?: Parameters<typeof state>[0]
}): WitnessDecisionPoint {
  const side = opts?.side ?? 0
  return witnessDecisionPointOf(
    opts?.run ?? "run-a",
    {
      game: opts?.game ?? "game-0001",
      seq: opts?.seq ?? 7,
      round: opts?.round ?? 4,
      turn: opts?.turn ?? 0,
      side,
      traceRule: opts?.traceRule === undefined ? "general:global:18" : opts.traceRule,
      state: state(opts?.stateOpts),
    } as unknown as ReplayPoint,
    gameData,
    side,
  )
}

function corpus(side: 0 | 1, points: Array<Partial<ReplayPoint> & { game: string; seq: number; state: PbViewState }>): ReplayCorpus {
  return {
    side,
    gameCount: 1,
    points: points.map((item) => ({ round: 4, turn: 0, traceRule: null, ...item })) as ReplayPoint[],
    hasEval: false,
  }
}

describe("compareTriState：与生产 compare 同措辞，唯一差别是类型不符记 unknown", () => {
  it("数值字符串同化 / 布尔 1-0 同化 / 有序比较逐条对齐", () => {
    expect(compareTriState(3, "==", "3").result).toBe(true)
    expect(compareTriState(3, "!=", "3").result).toBe(false)
    expect(compareTriState(true, "==", 1).result).toBe(true)
    expect(compareTriState(1, ">=", 2).result).toBe(false)
    expect(compareTriState(2, ">=", 2).result).toBe(true)
    expect(compareTriState(1, "<", 2).result).toBe(true)
    expect(compareTriState(3, ">", 2).result).toBe(true)
  })

  it("有序比较两侧类型不符 ⇒ unknown（不是静默 false）", () => {
    const compared = compareTriState("2", ">=", 2)
    expect(compared.result).toBe("unknown")
    expect(compared.reason).toContain("type-mismatch")
  })
})

describe("resolveWitnessField：静态上下文可信面", () => {
  it("状态签名里有的字段直接求值", () => {
    expect(resolveWitnessField("self.aliveCount", ctx({ alive: 2 }))).toEqual({ ok: true, value: 2 })
    expect(resolveWitnessField("dice.total", ctx({ dice: [1, 1, 1] }))).toEqual({ ok: true, value: 3 })
    expect(resolveWitnessField("round", ctx({ round: 6 }))).toEqual({ ok: true, value: 6 })
  })

  it("契约里不存在的字段 ⇒ 不可求值（unknown 的来源，绝不当 false）", () => {
    const resolved = resolveWitnessField("self.noSuchFieldInContract", ctx())
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.reason).toContain("field-unresolved")
  })

  it("执行期累计字段族 / 对手估计盲区 / phase 一律不可静态还原", () => {
    for (const field of [
      "actionsTakenThisTurn",
      "phase",
      "plan.flag.opened",
      "self.cardPlayedThisTurn.332005",
      "self.cardPlayedThisGame.332005",
      "self.diceSpentThisTurn",
      "self.lastActionCase",
      "self.firstMoverThisRound",
      "opp.cardPlayedThisGame.330002",
      "opp.estimate.coreCount",
      "opp.hand.hasCardP.330002",
    ]) {
      expect(staticContextFieldTrusted(field), field).toBe(false)
      const resolved = resolveWitnessField(field, ctx())
      expect(resolved.ok, field).toBe(false)
      if (!resolved.ok) expect(resolved.reason).toContain("static-context-degraded")
    }
    expect(staticContextFieldTrusted("self.aliveCount")).toBe(true)
  })
})

describe("evaluateWhenTriState：三态合取 / 析取语义", () => {
  it("空 / 缺省 when = 恒真（无条件规则永不被本条排除）", () => {
    expect(evaluateWhenTriState(undefined, ctx()).result).toBe(true)
    expect(evaluateWhenTriState([], ctx()).result).toBe(true)
  })

  it("合取：任一项确定假 ⇒ false；全真 ⇒ true", () => {
    const aliveAndDice = [
      { field: "self.aliveCount", op: "<=", value: 2 },
      { field: "dice.total", op: ">=", value: 2 },
    ]
    expect(evaluateWhenTriState(aliveAndDice, ctx({ alive: 1, dice: [1] })).result).toBe(false)
    expect(evaluateWhenTriState(aliveAndDice, ctx({ alive: 3, dice: [1] })).result).toBe(false)
    expect(evaluateWhenTriState(aliveAndDice, ctx({ alive: 2, dice: [1, 1] })).result).toBe(true)
  })

  it("动态引用 `$field` 求值；引用侧不可求值 ⇒ unknown", () => {
    const when = [{ field: "dice.total", op: ">=", value: "$self.active.maxEnergy" }]
    expect(evaluateWhenTriState(when, ctx({ dice: [1], maxEnergy: 2 })).result).toBe(false)
    expect(evaluateWhenTriState(when, ctx({ dice: [1, 1], maxEnergy: 2 })).result).toBe(true)
    const degradedRef = evaluateWhenTriState([{ field: "dice.total", op: ">=", value: "$actionsTakenThisTurn" }], ctx({ dice: [1] }))
    expect(degradedRef.result).toBe("unknown")
    expect(degradedRef.unknownFields).toContain("actionsTakenThisTurn")
  })

  it("缺字段 / 执行期累计字段 / 类型不符 ⇒ unknown，且 unknown 字段被点名", () => {
    const missing = evaluateWhenTriState([{ field: "self.noSuchFieldInContract", op: "==", value: 1 }], ctx())
    expect(missing.result).toBe("unknown")
    expect(missing.unknownFields).toEqual(["self.noSuchFieldInContract"])
    const degraded = evaluateWhenTriState([{ field: "self.cardPlayedThisGame.332005", op: ">=", value: 0 }], ctx())
    expect(degraded.result).toBe("unknown")
    const mismatch = evaluateWhenTriState([{ field: "dice.total", op: ">=", value: "two" }], ctx({ dice: [1] }))
    expect(mismatch.result).toBe("unknown")
  })

  it("合取里出现 unknown 项时全量求值：结果可为 false，但 unknown 字段必须被点名（顺序无关）", () => {
    const unknownThenFalse = [
      { field: "opp.estimate.coreCount", op: ">=", value: 1 },
      { field: "dice.total", op: ">=", value: 2 },
    ]
    const falseThenUnknown = [...unknownThenFalse].reverse()
    for (const when of [unknownThenFalse, falseThenUnknown]) {
      const evaluated = evaluateWhenTriState(when, ctx({ dice: [1] }))
      expect(evaluated.result).toBe(false)
      expect(evaluated.unknownFields).toEqual(["opp.estimate.coreCount"])
    }
  })

  it("anyOf：任一真 ⇒ true；无真但有 unknown ⇒ unknown；全假 ⇒ false", () => {
    const anyOf = (members: unknown[]) => [{ anyOf: members }]
    expect(evaluateWhenTriState(anyOf([{ field: "self.aliveCount", op: "<=", value: 0 }, { field: "dice.total", op: ">=", value: 1 }]), ctx({ dice: [1] })).result).toBe(true)
    expect(evaluateWhenTriState(anyOf([{ field: "self.noSuchFieldInContract", op: "==", value: 1 }, { field: "dice.total", op: ">=", value: 2 }]), ctx({ dice: [1] })).result).toBe("unknown")
    expect(evaluateWhenTriState(anyOf([{ field: "self.aliveCount", op: "<=", value: 0 }, { field: "dice.total", op: ">=", value: 2 }]), ctx({ dice: [1] })).result).toBe(false)
  })

  it("求值明细逐项带 field/op/expected/actual/result（审计面）", () => {
    const evaluated = evaluateWhenTriState([{ field: "dice.total", op: ">=", value: 2 }], ctx({ dice: [1] }))
    expect(evaluated.items).toEqual([
      { field: "dice.total", op: ">=", expected: 2, actual: 1, result: false, reason: "ge" },
    ])
  })
})

describe("决策点索引与对齐（键 = run/game/side/seq）", () => {
  it("按实例身份命中自己的决策点；未知实例 ⇒ null", () => {
    const lookup = witnessPointLookupOf([{
      run: "run-a",
      corpus: corpus(0, [
        { game: "game-0001", seq: 7, state: state({ dice: [1] }) },
        { game: "game-0002", seq: 3, state: state({ dice: [1, 1] }) },
      ]),
    }], gameData)
    expect(lookup(instance({ game: "game-0001", seq: 7, witness: { diceBefore: 1 } }))?.game).toBe("game-0001")
    expect(lookup(instance({ game: "game-0002", seq: 3 }))?.seq).toBe(3)
    expect(lookup(instance({ game: "game-0003" }))).toBeNull()
    expect(lookup(instance({ side: 1 }))).toBeNull()
  })

  it("side 缺省回落语料请求侧；歧义键（同键两个点）不进索引", () => {
    const ambiguous = indexWitnessPoints([
      { run: "run-a", corpus: corpus(0, [{ game: "game-0001", seq: 7, state: state() }]) },
      { run: "run-a", corpus: corpus(0, [{ game: "game-0001", seq: 7, state: state({ dice: [2] }) }]) },
    ])
    expect(ambiguous.size).toBe(0)
    const withSide = witnessPointLookupOf([{
      run: "run-a",
      corpus: corpus(1, [{ game: "game-0001", seq: 7, state: state({ dice: [1] }) }]),
    }], gameData)
    expect(withSide(instance({ side: 1, witness: { diceBefore: 1 } }))?.side).toBe(1)
    expect(withSide(instance({ side: 0 }))).toBeNull()
  })
})

describe("proveConditionExcludesWitness：关闭闸", () => {
  const revisedWhen = [
    { field: "self.aliveCount", op: "<=", value: 2 },
    { field: "dice.total", op: ">=", value: 2 },
  ]

  it("修订后 when 在该点明确为假（无 unknown）⇒ excludes，证明带决策点与逐项求值", () => {
    const decision = proveConditionExcludesWitness({
      instance: instance({ witness: { diceBefore: 1 } }),
      ruleKey: "general:global:18",
      layerKey: "general",
      when: revisedWhen,
      point: point({ stateOpts: { alive: 1, dice: [1] } }),
    })
    expect(decision.kind).toBe("excludes")
    if (decision.kind !== "excludes") return
    expect(decision.detail).toContain("revised `when` is false")
    expect(decision.proof.instanceId).toContain("generatedButUnusedDice/7")
    expect(decision.proof.ruleKey).toBe("general:global:18")
    expect(decision.proof.decisionPoint).toEqual({ round: 4, turn: 0, traceRule: "general:global:18" })
    expect(decision.proof.alignment).toEqual({ witnessDiceBefore: 1, stateDice: 1, diceAligned: true })
    expect(decision.proof.evaluation.result).toBe(false)
    expect(decision.proof.evaluation.unknownFields).toEqual([])
    expect(formatConditionExclusionProof(decision.proof)).toContain("general:global:18")
    expect(formatConditionExclusionProof(decision.proof)).toContain("→false")
  })

  it("when 为真 ⇒ keep（规则在该点仍触发）", () => {
    const decision = proveConditionExcludesWitness({
      instance: instance({ witness: { diceBefore: 2 } }),
      ruleKey: "general:global:18",
      layerKey: "general",
      when: revisedWhen,
      point: point({ stateOpts: { alive: 1, dice: [1, 1] } }),
    })
    expect(decision.kind).toBe("keep")
    if (decision.kind === "keep") expect(decision.why).toContain("still true")
  })

  it("无 when / 空 when ⇒ keep（无条件规则不可被本路径排除）", () => {
    for (const when of [undefined, null, []]) {
      const decision = proveConditionExcludesWitness({
        instance: instance(),
        ruleKey: "general:global:18",
        layerKey: "general",
        when,
        point: point({ stateOpts: { dice: [1] } }),
      })
      expect(decision.kind).toBe("keep")
      if (decision.kind === "keep") expect(decision.why).toContain("no `when`")
    }
  })

  it("缺 replay 上下文 ⇒ keep（缺上下文保持旧行为）", () => {
    const decision = proveConditionExcludesWitness({
      instance: instance(),
      ruleKey: "general:global:18",
      layerKey: "general",
      when: revisedWhen,
      point: null,
    })
    expect(decision.kind).toBe("keep")
    if (decision.kind === "keep") expect(decision.why).toContain("no replay decision point")
  })

  it("决策点身份不符（game / seq / side / run 任一不等）⇒ keep", () => {
    for (const other of [{ game: "game-9999" }, { seq: 8 }, { side: 1 as const }, { run: "run-b" }]) {
      const decision = proveConditionExcludesWitness({
        instance: instance(),
        ruleKey: "general:global:18",
        layerKey: "general",
        when: revisedWhen,
        point: point({ ...other, stateOpts: { dice: [1] } }),
      })
      expect(decision.kind, JSON.stringify(other)).toBe("keep")
      if (decision.kind === "keep") expect(decision.why).toContain("identity mismatch")
    }
  })

  it("执行期归因不是本 ruleKey（其他规则产出了同一动作）⇒ keep", () => {
    for (const traceRule of ["general:global:19", null, "<fallback>"]) {
      const decision = proveConditionExcludesWitness({
        instance: instance(),
        ruleKey: "general:global:18",
        layerKey: "general",
        when: revisedWhen,
        point: point({ traceRule, stateOpts: { dice: [1] } }),
      })
      expect(decision.kind, String(traceRule)).toBe("keep")
      if (decision.kind === "keep") expect(decision.why).toContain("not this ruleKey")
    }
  })

  it("witness 骰数 ≠ 决策点骰数（见证未对齐）⇒ keep", () => {
    const decision = proveConditionExcludesWitness({
      instance: instance({ witness: { diceBefore: 3 } }),
      ruleKey: "general:global:18",
      layerKey: "general",
      when: revisedWhen,
      point: point({ stateOpts: { dice: [1] } }),
    })
    expect(decision.kind).toBe("keep")
    if (decision.kind === "keep") expect(decision.why).toContain("does not match state dice")
  })

  it("unknown 字段 ⇒ keep（任何 unknown 项都不关闭，哪怕合取里另一项为假；顺序无关）", () => {
    const cases: ReadonlyArray<readonly unknown[]> = [
      [{ field: "dice.total", op: ">=", value: 3 }, { field: "opp.estimate.coreCount", op: "<=", value: 1 }],
      [{ field: "opp.estimate.coreCount", op: "<=", value: 1 }, { field: "dice.total", op: ">=", value: 3 }],
    ]
    for (const when of cases) {
      const decision = proveConditionExcludesWitness({
        instance: instance(),
        ruleKey: "general:global:18",
        layerKey: "general",
        when,
        point: point({ stateOpts: { dice: [1] } }),
      })
      expect(decision.kind).toBe("keep")
      if (decision.kind === "keep") {
        expect(decision.why).toContain("not mechanically decidable")
        expect(decision.why).toContain("opp.estimate.coreCount")
      }
    }
  })

  it("unconsumedBuff 没有骰面见证：只要求身份 + 归因对齐", () => {
    const decision = proveConditionExcludesWitness({
      instance: instance({
        readout: "unconsumedBuff",
        witness: { damageEventsInWindow: 0, creates: [] },
      }),
      ruleKey: "general:global:18",
      layerKey: "general",
      when: [{ field: "dice.total", op: ">=", value: 2 }],
      point: point({ stateOpts: { dice: [1] } }),
    })
    expect(decision.kind).toBe("excludes")
    if (decision.kind === "excludes") expect(decision.proof.alignment).toEqual({ witnessDiceBefore: null, stateDice: 1, diceAligned: null })
  })
})

// ── t9/F1：opp.threat.*Post 的静态回落值不是执行期真值 ──────────────────────

/**
 * `threat.ts` 的 `lethalPPost` / `burstPPost` 在**缺后验快照**时逐位回落静态
 * `lethalP` / `burstP`（`fields.ts` 的 `opp.threat.*` 分支把 `ctx.opponentEstimate` 透传，
 * 缺省即回落）。静态回放没有 `OpponentEstimateTracker`，所以拿到的是**回落值**；而执行期
 * 同一 `when` 会因后验（`pay ⊕ diceFix` / 手牌增伤概率）而变。关闭断言的是执行期行为 ⇒
 * 这两个字段必须落 `unknown`。
 *
 * 下面的复现是**可执行的**：同一个 state、同一个 `when`，静态回落值跨不过阈值（若被采信就会
 * 误关闭），注入后验后同一 `when` 为真（执行期真值）。
 */
describe("t9/F1：opp.threat.lethalPPost / burstPPost 依赖执行期后验 ⇒ unknown", () => {
  /** 后验快照最小构型：只把 `response.diceFix` 拉满（支付腿概率或 ⇒ 概率上到 1） */
  function posterior(diceFix: number): OpponentEstimateSnapshot {
    return {
      remaining: { event: 4, equipment: 2, support: 1, food: 1, resonance: 0 },
      response: { heal: 0, diceFix, swap: 0, burst: 0 },
      revealed: 0,
      unseen: 8,
      remainingCopies: new Map(),
    }
  }

  /** 阈值 0.9：静态回落值跨不过、注入后验后跨过（见下方逐条断言） */
  const THRESHOLD = 0.9
  const threatWhen = (field: string) => [{ field, op: ">=", value: THRESHOLD }]
  /** 该状态在静态上下文里能让 threat 读数落数字（self 出战 1 HP、对手 3 骰 2 能量） */
  const stateOpts: Parameters<typeof state>[0] = { selfHp: 1, dice: [1], oppDice: [1, 1, 1], energy: 2 }

  it("逐字段 → unknown → keep（不得用静态回落值当关闭证据）", () => {
    for (const field of ["opp.threat.lethalPPost", "opp.threat.burstPPost"]) {
      expect(staticContextFieldTrusted(field), field).toBe(false)
      const resolved = resolveWitnessField(field, ctx(stateOpts))
      expect(resolved.ok, field).toBe(false)
      if (!resolved.ok) expect(resolved.reason).toContain("static-context-degraded")
      // 同一 state 下静态回落值确实存在（说明"缺字段 ⇒ undefined"这条兜不住它）
      expect(typeof resolvePlanField(field, ctx(stateOpts)), field).toBe("number")
      const decision = proveConditionExcludesWitness({
        instance: instance({ witness: { generated: 1, diceBefore: 1, diceAtRoundEnd: 2 } }),
        ruleKey: "general:global:18",
        layerKey: "general",
        when: threatWhen(field),
        point: point({ stateOpts }),
      })
      expect(decision.kind, field).toBe("keep")
      if (decision.kind === "keep") {
        expect(decision.why).toContain("not mechanically decidable")
        expect(decision.why).toContain(field)
        expect(decision.proof?.evaluation.unknownFields).toContain(field)
        // 证据方向：静态求值不是"真"，而是"不可判"（unknown ≠ false）
        expect(decision.proof?.evaluation.result).toBe("unknown")
      }
    }
  })

  it("复现：静态回落值 < 阈值，注入后验后同一 when 为真 ⇒ 必须 keep（否则就是误关闭）", () => {
    for (const field of ["opp.threat.lethalPPost", "opp.threat.burstPPost"]) {
      const baseCtx = ctx(stateOpts)
      const staticValue = resolvePlanField(field, baseCtx)
      expect(typeof staticValue, field).toBe("number")
      expect(staticValue as number, `${field} 静态回落值必须跨不过阈值（误关闭入口）`).toBeLessThan(THRESHOLD)
      // 执行期（注入后验）同一 when 为真 —— 与静态回落值方向相反
      const injectedValue = resolvePlanField(field, { ...baseCtx, opponentEstimate: posterior(1) })
      expect(typeof injectedValue, field).toBe("number")
      expect(injectedValue as number, `${field} 注入后验后同一 when 必须为真`).toBeGreaterThanOrEqual(THRESHOLD)
      // 静态求值器不采信回落值：unknown ⇒ 关闭闸保持阻断
      const decision = proveConditionExcludesWitness({
        instance: instance({ witness: { generated: 1, diceBefore: 1, diceAtRoundEnd: 2 } }),
        ruleKey: "general:global:18",
        layerKey: "general",
        when: threatWhen(field),
        point: point({ stateOpts }),
      })
      expect(decision.kind, field).toBe("keep")
      if (decision.kind === "keep") expect(decision.why).toContain("not mechanically decidable")
    }
  })
})

// ── t9：生产单侧口径（side=args.side）的归档回归 ────────────────────────────

/**
 * 生产接线只装载**一个侧的语料**（`loadReplayCorpus(g.dir, args.side, …)`，t2 起索引按
 * `(run, game, side, seq)`）。`decision-value-adoption.test.ts` 的归档回归用两侧并集，
 * 是**超集用例**；本用例用生产口径（side=0）证明：
 *
 * 1. 单侧语料覆盖归档里全部 `wouldClose` 决策点（不会因"另一侧文件才有该点"而漏关）；
 * 2. 与两侧并集得到的决策点身份（round / turn / traceRule）逐条相同；
 * 3. 用归档记录的修订后 `when` 复算，生产 prover 仍逐条判 `excludes`。
 */
describe("t9：生产单侧口径（side=0）覆盖归档全部 wouldClose 决策点", () => {
  const root = fileURLToPath(new URL("../../../../output/decision-value-counterfactual-20261110/", import.meta.url))
  const reportPath = fileURLToPath(new URL("../../../../output/decision-value-condition-closure/ARCHIVE-REPLAY.json", import.meta.url))

  it("ds-d4 / qw-d4：单侧语料命中 6/6，且与两侧并集同点、prover 同判", async () => {
    if (!existsSync(reportPath) || !existsSync(join(root, "evidence-r0"))) return
    const report = JSON.parse(readFileSync(reportPath, "utf-8")) as {
      gameVersion: string
      cells: Array<{
        cell: string
        findings: Array<{
          instanceId: string
          wouldClose: boolean
          run: string
          game: string
          side: 0 | 1
          seq: number
          readout: DecisionValueInstance["readout"]
          ruleKey: string
          layerKey: string
          priority: number
          witness: Record<string, unknown>
          revisedWhen: readonly unknown[]
        }>
      }>
    }
    const gd = getData(report.gameVersion as "v4.0.0")
    for (const cell of report.cells) {
      const runDir = join(root, "evidence-r0", cell.cell)
      const side0 = await loadReplayCorpus(runDir, 0, { evidence: "engine-only" })
      const side1 = await loadReplayCorpus(runDir, 1, { evidence: "engine-only" })
      const singleLookup = witnessPointLookupOf([{ run: cell.cell, corpus: side0 }], gd)
      const unionLookup = witnessPointLookupOf([
        { run: cell.cell, corpus: side0 },
        { run: cell.cell, corpus: side1 },
      ], gd)
      const expected = cell.findings.filter((finding) => finding.wouldClose)
      expect(expected.length, `${cell.cell}: wouldClose`).toBeGreaterThan(0)
      for (const finding of expected) {
        const target: DecisionValueInstance = {
          instanceId: finding.instanceId,
          readout: finding.readout,
          run: finding.run,
          game: finding.game,
          side: finding.side,
          seq: finding.seq,
          state: "not_observed",
          reasonCode: "ok",
          witness: finding.witness,
          attribution: {
            layer: finding.layerKey.startsWith("single:") ? "single" : "general",
            layerLabel: null,
            ruleKey: finding.ruleKey,
            priority: finding.priority,
            scope: "global",
            seq: [finding.seq],
          },
          denominatorClass: "inner",
          evidenceSources: ["trace"],
          exception: "none",
        }
        const singlePoint = singleLookup(target)
        expect(singlePoint, `${finding.instanceId}: 单侧（side=0）语料必须覆盖该决策点`).not.toBeNull()
        const unionPoint = unionLookup(target)
        expect(unionPoint, `${finding.instanceId}: 并集语料`).not.toBeNull()
        expect(
          { round: singlePoint!.round, turn: singlePoint!.turn, traceRule: singlePoint!.traceRule },
          `${finding.instanceId}: 单侧与并集必须是同一决策点`,
        ).toEqual({ round: unionPoint!.round, turn: unionPoint!.turn, traceRule: unionPoint!.traceRule })
        const decision = proveConditionExcludesWitness({
          instance: target,
          ruleKey: finding.ruleKey,
          layerKey: finding.layerKey,
          when: finding.revisedWhen,
          point: singlePoint,
        })
        expect(decision.kind, finding.instanceId).toBe("excludes")
      }
    }
  }, 240_000)
})
