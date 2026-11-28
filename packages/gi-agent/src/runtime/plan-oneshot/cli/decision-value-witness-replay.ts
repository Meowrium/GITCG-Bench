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
 * decision-value-witness-replay — `condition-excludes-witness` 的**三态求值器**与
 * 「finding ↔ 决策点」对齐（D 层关闭路径的唯一判定实现）。
 *
 * 合同（每一条都是机械判据；不成立的项一律继续阻断）：
 *
 * 1. **逐实例**：判定输入是一条 finding + 它自己的 `(run, game, side, seq)`；同一 `ruleKey`
 *    下的多条实例各自求值，不存在「按 ruleKey 批量豁免」。
 * 2. **同层唯一**：`ruleKey` 指向的规则必须在该层（`general` / `single:<label>` /
 *    `intent:<id>` / 单树 `tree`）**唯一命中**——定位与歧义判定在
 *    `decision-value-adoption.ts` 的 `resolveStaleFinding` 里做，本模块只接收已定位的 `when`。
 * 3. **修订后 `when`**（当前工作树里的那一条）在**原始失败决策点**的**状态签名**上求值。
 * 4. **三态**：`true` / `false` / `unknown`。只有「全合取明确 `false` 且没有任何 `unknown` 项」
 *    才关闭。`unknown` 的来源：字段在该点不可求值（`resolvePlanField` 返回 `undefined`）、
 *    执行期累计字段族（静态签名还原不出，见 {@link STATIC_CONTEXT_DEGRADED_PATTERNS}）、
 *    **执行期注入量**（`opp.estimate.*` / `opp.hand.hasCardP.*` 依赖对手牌表与揭示跟踪器；
 *    `opp.threat.lethalPPost` / `opp.threat.burstPPost` 缺后验快照时**逐位回落**
 *    静态 `lethalP` / `burstP`——回落值不是执行期真值）、动态引用 `$field` 侧不可求值、
 *    有序比较两侧类型不符（镜像 `fields.ts` 的 `compare`，唯一差别是把"类型不符"从静默
 *    `false` 改成 `unknown`——**静态统计把缺字段当 `false` 是错的方向**：那会把"不知道"
 *    读成"已排除"）。关闭是对**执行期**行为的断言，所以任何「静态回落值」都按 `unknown` 处理。
 * 5. **witness ↔ 状态签名对齐**：决策点身份必须同 `(run, game, side, seq)`；裁决读数
 *    `dice.total` 必须等于 witness 的 `diceBefore`（`generatedButUnusedDice` 如此；
 *    `unconsumedBuff` 没有骰面见证，只要求身份对齐）；执行期 trace 条目自己记录的
 *    `matchedRule` 必须就是本 `ruleKey`（`traceRule` 缺失 / 是 `<fallback>` ⇒ 不对齐 ⇒ 阻断）。
 * 6. **不接受 prose**：本模块只读计划结构、读数实例的 `witness` 与决策点状态签名；`reason` /
 *    `predictionPostmortem` / `note` 以及模型的任何文字都不参与判定。
 *
 * 复用面：字段解析 = 生产 `resolvePlanField`（与执行期同一实现）；决策点语料 = `plan-replay.ts`
 * 的 `loadReplayCorpus`（lean trace 的签名由 `sig-backfill.ts` 从 state log 回填）。
 * 本模块零 IO、零模型调用、不改执行期选点。
 */

import { basename } from "node:path"
import type { GameData } from "@gi-tcg/core"
import type { DecisionValueInstance } from "../decision-value.js"
import { isAnyOfWhenCondition } from "../game-plan-v1.js"
import { resolvePlanField, type PlanFieldContext } from "../fields.js"
import { decisionPointKeyOf, type ReplayCorpus, type ReplayPoint } from "../plan-replay.js"
import type {
  AdoptionFeedback,
  CurrentTree,
  adoptionFeedbackOf as AdoptionFeedbackOf,
} from "./decision-value-adoption.js"

/** 三态：`unknown` 不是 `false`——它表示「静态上下文里这条无法判定」，按合同保持阻断 */
export type TriState = true | false | "unknown"

/**
 * 静态上下文**还原不出**字段族（执行期累计量 / 回合开始快照 / 执行期注入量）。
 *
 * 这些字段在 state 签名里没有载体：签名只保存某个决策时刻的玩家视角 state，
 * 累计量由执行期逐拍记账（`PlanPlayerIO.recordChosenAction` 等），对手牌表与揭示跟踪器
 * 也不在签名里。静态回放即使能重建一部分（如 `cardPlayedThisGame`），其重建口径也与
 * 执行期不是同一读法 ⇒ 一律 `unknown`。
 *
 * 两组容易漏掉、但**必须**按 unknown 处理的：
 * - `opp.estimate.*` / `opp.hand.hasCardP.*`：依赖 `PlanPlayerIO` 注入的对手牌表与
 *   `OpponentEstimateTracker` 状态；缺注入时字段恒 `undefined`（= 恒假，不是"已排除"）。
 * - `opp.threat.lethalPPost` / `opp.threat.burstPPost`：`threat.ts` 在**缺后验快照**时
 *   **逐位回落**静态 `lethalP` / `burstP`（`fields.ts` 的 `opp.threat.*` 分支把
 *   `ctx.opponentEstimate` 透传，缺省即回落）。回落值是"没有后验时的静态读数"，**不是**
 *   该决策时刻的执行期读数：后验把支付概率上调（`pay ⊕ diceFix`）或把伤害腿按手牌增伤
 *   概率加权，实测同一 `when` 可从静态 `0.578` 变执行期 `1`。关闭断言的是执行期行为 ⇒
 *   这两个字段只能落 `unknown`。`phase` 同理：单点 `phaseId` 不在签名里，本模块不回填。
 */
export const STATIC_CONTEXT_DEGRADED_PATTERNS: readonly RegExp[] = [
  /^phase$/,
  /^plan\.flag\./,
  /^plan\.turnFlag\./,
  /^actionsTakenThisTurn$/,
  /^self\.lastActionCase$/,
  /^self\.skillUsedThisTurn\./,
  /^self\.cardPlayedThisTurn\./,
  /^self\.cardPlayedThisGame\./,
  /^self\.tuningsThisGame$/,
  /^self\.diceSpentThisTurn$/,
  /^self\.firstMoverThisRound$/,
  /^opp\.cardPlayedThisGame\./,
  /^opp\.estimate\./,
  /^opp\.hand\.hasCardP\./,
  /^opp\.threat\.(?:lethalPPost|burstPPost)$/,
]

/** 一条原子条件的求值明细（审计用：字段 / 运算符 / 期望 / 实测 / 三态 / 理由） */
export interface WitnessEvaluationItem {
  field: string
  op: string
  expected: number | string | boolean
  /** 该点字段实测值；不可求值 ⇒ `null` */
  actual: number | string | boolean | null
  result: TriState
  reason: string
}

/** 一条 `when`（合取式，项可为 `anyOf` 析取组）的三态求值结果 */
export interface WitnessEvaluation {
  result: TriState
  items: WitnessEvaluationItem[]
  /** 落到 `unknown` 的字段路径（非空 ⇒ 本合同下不得关闭） */
  unknownFields: string[]
}

/** 字段是否属于「静态上下文可靠求值」的集合 */
export function staticContextFieldTrusted(field: string): boolean {
  return !STATIC_CONTEXT_DEGRADED_PATTERNS.some((pattern) => pattern.test(field))
}

/**
 * 单个字段的三态取值：`undefined` / 降级字段族 ⇒ 不可求值（`unknown` 的来源），
 * 其余用生产 `resolvePlanField`（与执行期 / 静态回放同一字段解析器）。
 */
export function resolveWitnessField(
  field: string,
  ctx: PlanFieldContext,
): { ok: true; value: number | string | boolean } | { ok: false; reason: string } {
  if (!staticContextFieldTrusted(field)) {
    return { ok: false, reason: "static-context-degraded (执行期累计量 / 回合快照，状态签名还原不出)" }
  }
  const value = resolvePlanField(field, ctx)
  if (value === undefined) return { ok: false, reason: "field-unresolved-at-decision-point (该字段在本点不可求值)" }
  return { ok: true, value }
}

/**
 * 三态比较：语义与生产 `fields.ts` 的 `compare` 逐条对齐（`==`/`!=` 的数值字符串同化、
 * 布尔字段写 1/0 的同化），**唯一差别**是有序比较两侧类型不符时返回 `unknown` 而不是
 * 静默 `false`——关不关闭要能被证明，类型不符证明不了。
 */
export function compareTriState(
  actual: number | string | boolean,
  op: string,
  expectedRaw: number | string | boolean,
): { result: TriState; reason: string } {
  let expected = expectedRaw
  if ((op === "==" || op === "!=") && typeof actual === "number" && typeof expected === "string") {
    const trimmed = expected.trim()
    if (trimmed !== "" && !Number.isNaN(Number(trimmed))) expected = Number(trimmed)
  }
  if (typeof actual === "boolean" && typeof expected === "number") expected = expected !== 0
  switch (op) {
    case "==": return { result: actual === expected, reason: "eq" }
    case "!=": return { result: actual !== expected, reason: "ne" }
  }
  if (typeof actual !== "number" || typeof expected !== "number") {
    return { result: "unknown", reason: "type-mismatch (有序比较需要两侧为数字)" }
  }
  switch (op) {
    case "<=": return { result: actual <= expected, reason: "le" }
    case ">=": return { result: actual >= expected, reason: "ge" }
    case "<": return { result: actual < expected, reason: "lt" }
    case ">": return { result: actual > expected, reason: "gt" }
  }
  return { result: "unknown", reason: `unknown-op ${op}` }
}

function evalConditionItem(
  cond: unknown,
  ctx: PlanFieldContext,
): { result: TriState; items: WitnessEvaluationItem[]; unknownFields: string[] } {
  if (isAnyOfWhenCondition(cond)) {
    const items: WitnessEvaluationItem[] = []
    const unknownFields: string[] = []
    let anyTrue = false
    let anyUnknown = false
    for (const member of cond.anyOf ?? []) {
      const evaluated = evalConditionItem(member, ctx)
      items.push(...evaluated.items)
      unknownFields.push(...evaluated.unknownFields)
      if (evaluated.result === true) anyTrue = true
      else if (evaluated.result === "unknown") anyUnknown = true
    }
    // 析取组：任一成员为真 ⇒ 真；否则有 unknown ⇒ unknown；全假 ⇒ 假
    return { result: anyTrue ? true : anyUnknown ? "unknown" : false, items, unknownFields }
  }
  const c = cond as { field?: unknown; op?: unknown; value?: unknown } | null
  const field = typeof c?.field === "string" ? c.field : ""
  const op = typeof c?.op === "string" ? c.op : ""
  const expected = (c?.value ?? null) as number | string | boolean
  const actualResolution = field === ""
    ? { ok: false as const, reason: "malformed-condition (缺 field)" }
    : resolveWitnessField(field, ctx)
  if (!actualResolution.ok) {
    return {
      result: "unknown",
      items: [{ field, op, expected, actual: null, result: "unknown", reason: actualResolution.reason }],
      unknownFields: [field],
    }
  }
  let expectedValue: number | string | boolean = expected
  if (typeof expected === "string" && expected.startsWith("$")) {
    const refResolution = resolveWitnessField(expected.slice(1), ctx)
    if (!refResolution.ok) {
      return {
        result: "unknown",
        items: [{
          field,
          op,
          expected,
          actual: actualResolution.value,
          result: "unknown",
          reason: `dynamic-ref ${expected}: ${refResolution.reason}`,
        }],
        unknownFields: [expected.slice(1)],
      }
    }
    expectedValue = refResolution.value
  }
  const compared = compareTriState(actualResolution.value, op, expectedValue)
  return {
    result: compared.result,
    items: [{ field, op, expected, actual: actualResolution.value, result: compared.result, reason: compared.reason }],
    unknownFields: [],
  }
}

/**
 * `when`（合取式）的三态求值：任一项**确定** `false` ⇒ `false`（规则在该点不触发）；
 * 否则有 `unknown` ⇒ `unknown`；全 `true` ⇒ `true`。空 / 缺省 `when` = 恒真（永不排除）。
 *
 * **全量求值、不短路**：合同要求「全合取为假**且没有任何 unknown 项**」——若有项不可判，
 * 必须让调用方看见（哪怕别的项已经为假），因此这里不因一项为假就跳过后面的项。
 * 这样判定与 `when` 项的顺序无关。
 */
export function evaluateWhenTriState(
  when: readonly unknown[] | undefined | null,
  ctx: PlanFieldContext,
): WitnessEvaluation {
  if (when === undefined || when === null || when.length === 0) {
    return { result: true, items: [], unknownFields: [] }
  }
  const items: WitnessEvaluationItem[] = []
  const unknownFields: string[] = []
  let sawFalse = false
  let sawUnknown = false
  for (const cond of when) {
    const evaluated = evalConditionItem(cond, ctx)
    items.push(...evaluated.items)
    if (evaluated.result === false) sawFalse = true
    if (evaluated.result === "unknown") {
      sawUnknown = true
      unknownFields.push(...evaluated.unknownFields)
    }
  }
  return {
    result: sawFalse ? false : sawUnknown ? "unknown" : true,
    items,
    unknownFields: [...new Set(unknownFields)],
  }
}

/** 一个可对齐的决策点（由 `plan-replay.ts` 的语料点构造；不含 oracle 侧信息） */
export interface WitnessDecisionPoint {
  /** run 目录名（= D 层实例的 `run`：`basename(runDir)`） */
  run: string
  game: string
  seq: number
  side: 0 | 1
  round: number
  turn: number
  /** 执行期 trace 条目自身记录的 `matchedRule`（`<fallback>` = 无合法规则命中） */
  traceRule: string | null
  /** 该点状态签名构建的字段求值上下文（与执行期同一 `resolvePlanField`） */
  fieldContext: PlanFieldContext
}

/**
 * finding → 决策点。**唯一**的取数入口：没有语料、没有签名、或该点不属于这条实例
 * ⇒ 返回 `null`（调用方保持阻断，与旧行为逐字节相同）。
 */
export type WitnessPointOf = (instance: DecisionValueInstance) => WitnessDecisionPoint | null

/** 语料点 → 决策点（`side` 缺省回落语料请求侧，与 `point.side ?? corpus.side` 同口径） */
export function witnessDecisionPointOf(
  run: string,
  point: ReplayPoint,
  gameData: GameData,
  fallbackSide: 0 | 1,
): WitnessDecisionPoint {
  const side: 0 | 1 = point.side ?? fallbackSide
  return {
    run,
    game: point.game,
    seq: point.seq,
    side,
    round: point.round,
    turn: point.turn,
    traceRule: typeof point.traceRule === "string" ? point.traceRule : null,
    fieldContext: {
      state: point.state,
      side,
      phaseId: null,
      actionsTakenThisTurn: 0,
      gameData,
    },
  }
}

/**
 * 语料 → `(run, game, side, seq)` 索引。
 *
 * **歧义即作废**：同一键出现两个不同决策点（跨组同 run 名 + 同局名）⇒ 该键不进索引
 * （对齐失败 ⇒ 保持阻断），不做"取第一个"的猜测。
 */
export function indexWitnessPoints(
  entries: readonly { run: string; corpus: ReplayCorpus }[],
): Map<string, ReplayPoint> {
  const map = new Map<string, ReplayPoint>()
  const ambiguous = new Set<string>()
  for (const entry of entries) {
    for (const point of entry.corpus.points) {
      const side: 0 | 1 = point.side ?? entry.corpus.side
      const key = decisionPointKeyOf(entry.run, point.game, side, point.seq)
      const existing = map.get(key)
      if (existing !== undefined) {
        if (existing !== point) {
          map.delete(key)
          ambiguous.add(key)
        }
        continue
      }
      if (ambiguous.has(key)) continue
      map.set(key, point)
    }
  }
  return map
}

/** 语料 → `WitnessPointOf`（缺语料 / 缺签名 / 键歧义一律 `null`） */
export function witnessPointLookupOf(
  entries: readonly { run: string; corpus: ReplayCorpus }[],
  gameData: GameData,
): WitnessPointOf {
  const index = indexWitnessPoints(entries)
  return (instance) => {
    const point = index.get(decisionPointKeyOf(instance.run, instance.game, instance.side, instance.seq))
    if (point === undefined) return null
    return witnessDecisionPointOf(instance.run, point, gameData, instance.side)
  }
}

/** 一条 finding 的关闭证明（结构化、可审计：身份 + 决策点 + 当前规则键 + 三态求值） */
export interface ConditionExclusionProof {
  instanceId: string
  run: string
  game: string
  side: 0 | 1
  seq: number
  ruleKey: string
  layerKey: string
  decisionPoint: {
    round: number
    turn: number
    /** 执行期 trace 自己记录的 matchedRule（必须等于 ruleKey） */
    traceRule: string | null
  }
  alignment: {
    /** witness 的 `diceBefore`（`unconsumedBuff` 无此键 ⇒ `null`） */
    witnessDiceBefore: number | null
    /** 该决策点签名里的本侧骰数 */
    stateDice: number | null
    /** 骰面见证是否对齐；`null` = 该读数没有骰面见证（只要求身份对齐） */
    diceAligned: boolean | null
  }
  /** 当前工作树里该规则的修订后 `when`（空数组 = 无条件，永不排除） */
  revisedWhen: readonly unknown[]
  evaluation: WitnessEvaluation
}

/** 单条 finding × 决策点 → 关闭判定（纯函数；`excludes` 才允许关闭） */
export type ConditionExclusionDecision =
  | { readonly kind: "excludes"; readonly proof: ConditionExclusionProof; readonly detail: string }
  | { readonly kind: "keep"; readonly why: string; readonly proof: ConditionExclusionProof | null }

/** 需要骰面见证的读数（其它读数没有 `diceBefore`，只做身份 + 归因对齐） */
const DICE_WITNESS_READOUTS: ReadonlySet<string> = new Set(["generatedButUnusedDice"])

/**
 * 单条 finding 的 `condition-excludes-witness` 判定。
 *
 * 调用前提：`ruleKey` 已解析、该层唯一命中该规则（歧义 / 缺规则在上游处理），
 * 且既有的 `rule-removed` / `action-not-produced` 都没关掉它（规则仍在且仍产出被指控动作）。
 */
export function proveConditionExcludesWitness(input: {
  instance: DecisionValueInstance
  ruleKey: string
  layerKey: string
  /** 当前树里该规则的 `when`（`undefined` / `null` / `[]` = 无条件） */
  when: readonly unknown[] | null | undefined
  /** 原始失败决策点（`null` = 缺 replay 上下文） */
  point: WitnessDecisionPoint | null
}): ConditionExclusionDecision {
  const { instance, ruleKey, layerKey, when, point } = input
  const revisedWhen: readonly unknown[] = when ?? []
  const hasWhen = when !== null && when !== undefined && when.length > 0
  if (!hasWhen) {
    return { kind: "keep", why: "rule has no `when` (unconditional, can never exclude a point)", proof: null }
  }
  if (point === null) {
    return { kind: "keep", why: "no replay decision point for this instance (missing witness replay context)", proof: null }
  }
  // 身份对齐：决策点必须就是这条实例自己的那一点
  const identityAligned = point.run === instance.run
    && point.game === instance.game
    && point.seq === instance.seq
    && point.side === instance.side
  // 骰面见证对齐（只对带骰面见证的读数）
  const witnessDiceBeforeRaw = instance.witness["diceBefore"]
  const witnessDiceBefore = typeof witnessDiceBeforeRaw === "number" ? witnessDiceBeforeRaw : null
  const stateDice = point.fieldContext.state.player[point.side]?.dice?.length ?? null
  const requiresDiceWitness = DICE_WITNESS_READOUTS.has(instance.readout)
  const diceAligned = requiresDiceWitness
    ? (witnessDiceBefore !== null && stateDice !== null && witnessDiceBefore === stateDice)
    : null
  // 执行期归因：trace 条目自己记录的就是本 ruleKey
  const traceAttributionAligned = point.traceRule === ruleKey
  const evaluation = evaluateWhenTriState(revisedWhen, point.fieldContext)
  const proof: ConditionExclusionProof = {
    instanceId: instance.instanceId,
    run: instance.run,
    game: instance.game,
    side: instance.side,
    seq: instance.seq,
    ruleKey,
    layerKey,
    decisionPoint: { round: point.round, turn: point.turn, traceRule: point.traceRule },
    alignment: { witnessDiceBefore, stateDice, diceAligned },
    revisedWhen,
    evaluation,
  }
  if (!identityAligned) {
    return { kind: "keep", why: `decision point identity mismatch (${point.run}/${point.game}/side${point.side}/${point.seq})`, proof }
  }
  if (!traceAttributionAligned) {
    return {
      kind: "keep",
      why: `execution-time attribution ${point.traceRule ?? "(missing)"} is not this ruleKey (other rule produced the action)`,
      proof,
    }
  }
  if (diceAligned === false) {
    return {
      kind: "keep",
      why: `witness diceBefore=${witnessDiceBefore ?? "(missing)"} does not match state dice=${stateDice ?? "(missing)"}`,
      proof,
    }
  }
  if (evaluation.result === true) {
    return { kind: "keep", why: "revised `when` is still true at the witness point", proof }
  }
  if (evaluation.result === "unknown" || evaluation.unknownFields.length > 0) {
    return {
      kind: "keep",
      why: `revised \`when\` is not mechanically decidable at the witness point (unknown: ${evaluation.unknownFields.join(", ") || "nested condition"})`,
      proof,
    }
  }
  const evaluated = evaluation.items.map((item) => `${item.field} ${item.op} ${String(item.expected)} (actual ${String(item.actual)} → ${String(item.result)})`)
  return {
    kind: "excludes",
    proof,
    detail: `revised \`when\` is false at ${instance.run}/${instance.game}/side${instance.side}/seq ${instance.seq}`
      + ` (round ${point.round}, turn ${point.turn}; trace matchedRule=${point.traceRule}; dice ${String(stateDice)}=witness ${String(witnessDiceBefore)}):`
      + ` ${evaluated.join("; ")}`,
  }
}

/** 一条证明的单行摘要（日志 / 人读报告共用） */
export function formatConditionExclusionProof(proof: ConditionExclusionProof): string {
  const items = proof.evaluation.items
    .map((item) => `${item.field} ${item.op} ${String(item.expected)}=${String(item.actual)}→${String(item.result)}`)
    .join(", ")
  const dice = proof.alignment.diceAligned === null
    ? "dice evidence n/a"
    : `dice ${String(proof.alignment.stateDice)}=witness ${String(proof.alignment.witnessDiceBefore)}`
  return `when=[${proof.revisedWhen.length} item(s)] ${proof.evaluation.result}`
    + ` at ${proof.run}/${proof.game}/side${proof.side}/seq ${proof.seq} (round ${proof.decisionPoint.round}, turn ${proof.decisionPoint.turn})`
    + ` | traceRule=${proof.decisionPoint.traceRule ?? "-"} | ${dice}`
    + `${items === "" ? "" : ` | ${items}`}`
}

// ── reflect 侧接线（t2 / t9）：baseline → witness 上下文 → 重算 ────────────────
//
// 这一段是 `run-plan-reflect.ts` 里 `adoptionFeedbackForTree` 的**唯一实现**。之所以独立成
// 可注入的工厂：`run-plan-reflect.ts` 顶层 `await main()`（一 import 就执行 CLI），无法被单测
// import；把接线逻辑放在本模块，就能用注入的 loader 把「off 不装载 / 恰好装载一次 / 装载抛错
// 退化为旧行为 / 逐条证明日志」做成可执行测试，而不是只读源码字符串。

/** 生产反馈计算函数的入参（= `adoptionFeedbackOf` 的入参；避免第二份定义漂移） */
export type AdoptionFeedbackInput = Parameters<typeof AdoptionFeedbackOf>[0]
/** 生产反馈计算函数（生产传 `adoptionFeedbackOf`；测试传真实实现即可） */
export type AdoptionFeedbackFn = (input: AdoptionFeedbackInput) => AdoptionFeedback

export interface AdoptionFeedbackResolverOptions {
  /** `--decision-value-adoption on|off`：off ⇒ 恒 null，且不触发任何装载 */
  enabled: boolean
  /** D 层候选实例（off 或未装载时为 null） */
  instances: readonly DecisionValueInstance[] | null
  /** B 层路线读数（只用于 advisory） */
  routes?: AdoptionFeedbackInput["routes"]
  /** 反馈计算（生产 = `adoptionFeedbackOf`） */
  feedbackOf: AdoptionFeedbackFn
  /**
   * witness 语料上下文装载（生产 = `witnessContextLoaderOf` 包 `ensureGameData` /
   * `ensureGroupCorpora`）。**只在真有阻断候选且给了当前树时调用，且整个 resolver 生命周期
   * 最多调用一次**（缓存 Promise 复用）；抛错 ⇒ 记一条 warn 并退化为 null。
   */
  loadWitnessContext: () => Promise<WitnessPointOf | null>
  /** 关闭摘要与逐条证明的日志出口（缺省 `console.log`） */
  log?: (message: string) => void
  /** 降级告警出口（缺省 `console.warn`） */
  warn?: (message: string) => void
}

/** `(当前工作树) => 本轮采纳反馈`；off / 未装载 ⇒ null（与旧行为逐字节相同） */
export type AdoptionFeedbackResolver = (tree: CurrentTree | null) => Promise<AdoptionFeedback | null>

/**
 * 装配 `adoptionFeedbackForTree`（纯逻辑 + 注入的装载器）。
 *
 * 语义（与 t2 实现逐条一致，只是把装载/日志/缓存收进一处）：
 * 1. `enabled=false` 或 instances 未装载 ⇒ `null`，**不做任何计算与装载**；
 * 2. 先按旧口径（只给 `currentTree`）算 baseline；
 * 3. 无当前树 / 无阻断候选 ⇒ 直接返回 baseline（不装载语料）；
 * 4. 否则装载一次 witness 上下文：`null`/抛错 ⇒ 返回 baseline（与旧行为逐字节相同）；
 * 5. 有上下文 ⇒ 带 `witnessPointOf` 重算，并逐条记录 `condition-excludes-witness` 证明。
 */
export function createAdoptionFeedbackResolver(options: AdoptionFeedbackResolverOptions): AdoptionFeedbackResolver {
  const log = options.log ?? ((message: string) => console.log(message))
  const warn = options.warn ?? ((message: string) => console.warn(message))
  let contextPromise: Promise<WitnessPointOf | null> | null = null
  const ensureContext = (): Promise<WitnessPointOf | null> => (contextPromise ??= (async () => {
    try {
      return await options.loadWitnessContext()
    } catch (error) {
      warn(
        `[decision-value] witness replay 上下文不可用，条件关闭路径停用（反馈保持旧行为）：`
        + `${error instanceof Error ? error.message : String(error)}`,
      )
      return null
    }
  })())
  const report = (feedback: AdoptionFeedback): AdoptionFeedback => {
    if (feedback.resolved.length > 0) {
      const reasons = [...new Set(feedback.resolved.map((resolved) => `${resolved.ruleKey}:${resolved.reason}`))]
      log(
        `[decision-value] 采纳反馈：本轮按当前树关闭 ${feedback.resolved.length} 条 stale finding（`
        + `${reasons.join(", ")}）；继续阻断 ${feedback.blocking.length} 条`,
      )
      // 条件关闭逐条留痕（决策点 / 修订后 when / 逐项三态求值）：日志即审计面
      for (const resolved of feedback.resolved) {
        if (resolved.witnessProof === undefined) continue
        log(`[decision-value] 逐条证明 ${resolved.instanceId}: ${formatConditionExclusionProof(resolved.witnessProof)}`)
      }
    }
    return feedback
  }
  return async (tree) => {
    const instances = options.instances
    if (!options.enabled || instances === null) return null
    const baseInput: AdoptionFeedbackInput = {
      instances,
      ...(options.routes !== undefined ? { routes: options.routes } : {}),
      ...(tree !== null ? { currentTree: tree } : {}),
    }
    const baseline = report(options.feedbackOf(baseInput))
    if (tree === null || baseline.counts.blockingCandidates === 0) return baseline
    const witnessPointOf = await ensureContext()
    if (witnessPointOf === null) return baseline
    return report(options.feedbackOf({ ...baseInput, currentTree: tree, witnessPointOf }))
  }
}

/**
 * 生产语料 → `WitnessPointOf` 的装配：`run` = run 目录名（与 D 层实例 `run` 同源）。
 *
 * `loadCorpus` 由调用方注入（生产 = `ensureGroupCorpora()` 的缓存结果；测试 = 手工语料），
 * 返回 `null` 的组被跳过（缺语料 ⇒ 该组 finding 找不到决策点 ⇒ 保持阻断）。
 */
export async function witnessContextLoaderOf(input: {
  groups: ReadonlyArray<{ label: string; dir: string }>
  loadCorpus: (group: { label: string; dir: string }) => Promise<ReplayCorpus | null>
  gameData: GameData
}): Promise<WitnessPointOf | null> {
  const entries = (await Promise.all(input.groups.map(async (group) => {
    const corpus = await input.loadCorpus(group)
    return corpus === null ? null : { run: basename(group.dir), corpus }
  }))).filter((entry): entry is { run: string; corpus: ReplayCorpus } => entry !== null)
  if (entries.length === 0) return null
  return witnessPointLookupOf(entries, input.gameData)
}
