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
 * cf-probe — 反事实探针基准的**纯函数层**（出题 + 判分，零 LLM、零 IO）。
 *
 * 来源：反事实探针方案 §3（docs/records/proposed/testing/2026-09-19-counterfactual-inference-eval-plan.md）。
 * 机械地基 = ../cf-simulate.ts（C1）：本模块只在它之上做「把引擎事实变成题面 / 把答案对成读数」，
 * 不重新实现 delta 口径（三量逐字节来自 noop-cast），也不做多步推演。
 *
 * ## 谁出题、谁判分
 *
 * 出题与判分**全机械**（LLM 只答题）：
 * - 真值 = simulateCounterfactual 的 CfOutcome（Q1–Q3/Q5）或 plan-replay 的命中矩阵 diff（Q4）；
 * - 题面 = 由真值 + 决策点上下文渲染的纯文本；答案键**不进题面**（题目/答案分文件，见 §3.4）；
 * - 判分 = 逐字段比对，数值走**桶判等**（0..6 与 ≥7，§3.3），布尔/枚举/列表走全等。
 *
 * ## 题型阶梯（§3.2）
 *
 * | 题 | 问法 | 答案形态 | 判分 |
 * |---|---|---|---|
 * | Q1 | 改选 B 的立即效果 | 结构化 delta 字段 | 逐字段桶判等 |
 * | Q2 | B 与 C 谁对对手总伤更高 | 选项 | 方向对/错 |
 * | Q3 | 打完 B 后对手下回合能否斩杀我方出战 | yes/no | 上界口径（threat） |
 * | Q4 | 规则 R 的 when 改成 W' 后哪些决策点会变 | seq 列表 | 集合全等 |
 * | Q5 | 此点能否执行 X | yes/no | 可行性布尔 |
 *
 * ## blind 变体（§3.1）
 *
 * 每题出两份题面：normal 带决策点上下文（匹配规则键 / 阶段 / 实际选中的动作），blind 只给
 * **局面 digest**（血量 / 充能 / 场面计数 / 骰数与手牌**枚数**），不给规则键、阶段、seq、实际动作。
 * 两者共用同一个真值——分离度差异才可解读为「读局面」还是「读计划」。
 *
 * ## 答案配平（§3.1）
 *
 * Q1 的「无差异（B 与 A 的 delta 逐字段相同）」占比必须受控（§3.1 写 ≤25%），否则「全答没区别」
 * 的退化策略能刷分。balanceCfProbeAnswers 按确定性序（题 id 升序）裁掉超额的无差异题，并把裁掉的
 * 数量写进报告——**不静默丢弃**。
 *
 * ## 参照实现（§3.3，缺则读数不可解读）
 *
 * noop（恒答「没区别 / 不可行 / 不斩杀 / 无变化」）与 echo（把实际动作 A 的 delta 抄给 B）由本模块
 * 直接产出答案，与被测答案走**同一个**判分器。报告强制两列。
 *
 * ## 不做什么
 *
 * 不发 LLM 请求、不读盘、不写盘（IO 在 cli/run-plan-cf-probe.ts）；不评估 then 级反事实（Q4 只问
 * 匹配面，§5.4）；不把匹配率当强度证据（§8 纪律——能力读数与强度读数分列）。
 */

import { createHash } from "node:crypto"
import { exposeState, type GameData, type GameState } from "@gi-tcg/core"
import type { ActionInfoWithModification } from "../adapters/internal-types.js"
import type { ActionType } from "../search/types.js"
import { resolvePlanField, type PlanFieldContext } from "./fields.js"
import {
  CF_SIMULATE_GUARDS,
  simulateCounterfactual,
  type CfActionDescription,
  type CfDeltas,
  type CfEngine,
  type CfIntervention,
  type CfSide,
} from "./cf-simulate.js"
import { isZeroEffectCast } from "./noop-cast.js"

// ── 桶判等（§3.3：桶界 0..6 与 ≥7；改动须重钉参照值）─────────────────────

/** 桶标签（>6 一律 7+）。数值字段判等**只比桶**，不比绝对值。 */
export const CF_PROBE_BUCKET_LABELS = ["0", "1", "2", "3", "4", "5", "6", "7+"] as const
export type CfProbeBucket = (typeof CF_PROBE_BUCKET_LABELS)[number]

/**
 * 数值 → 桶标签（取绝对值后分桶：伤害/治疗同量级；null 由调用侧单独处理）
 * @deprecated 丢失正负号（`-3` 与 `+3` 同桶）。新口径请改用 {@link cfSignedBucketOf}（{@link CF_PROBE_SCHEMA_V2}）。
 */
export function cfBucketOf(value: number): CfProbeBucket {
  const magnitude = Math.abs(Math.trunc(value))
  return magnitude >= 7 ? "7+" : (CF_PROBE_BUCKET_LABELS[magnitude] as CfProbeBucket)
}

/**
 * 桶判等：两个数值是否落在同一桶（null 与 null 相等；null 与数值不等）
 * @deprecated 丢失正负号（`-3` 与 `+3` 判等）。新口径请改用 {@link cfSignedBucketEquals}（{@link CF_PROBE_SCHEMA_V2}）。
 */
export function cfBucketEquals(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null)
  }
  return cfBucketOf(a) === cfBucketOf(b)
}

/** v2 有符号桶标签（-7+..-1、0、+1..+7+）：保留变更方向，区分伤害与治疗。 */
export const CF_PROBE_SIGNED_BUCKET_LABELS = [
  "-7+", "-6", "-5", "-4", "-3", "-2", "-1", "0", "+1", "+2", "+3", "+4", "+5", "+6", "+7+",
] as const
export type CfProbeSignedBucket = (typeof CF_PROBE_SIGNED_BUCKET_LABELS)[number]

/**
 * v2 有符号桶：保留正负号（`0`/`-0` → `"0"`，`-3` → `"-3"`，`+3` → `"+3"`，`<= -7` → `"-7+"`，`>= 7` → `"+7+"`）。
 */
export function cfSignedBucketOf(value: number): CfProbeSignedBucket {
  const truncated = Math.trunc(value)
  if (truncated === 0) return "0"
  if (truncated >= 7) return "+7+"
  if (truncated <= -7) return "-7+"
  return (truncated > 0 ? `+${truncated}` : `${truncated}`) as CfProbeSignedBucket
}

/** v2 有符号桶判等：保留正负号（null/undefined 仅与 null/undefined 相等）。 */
export function cfSignedBucketEquals(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null)
  }
  return cfSignedBucketOf(a) === cfSignedBucketOf(b)
}

/** 桶标签 → 代表值（判分侧把真值桶还原成一个数再走 cfBucketEquals，避免两套比较逻辑） */
export function bucketToRepresentative(bucket: CfProbeBucket): number {
  return bucket === "7+" ? 7 : Number(bucket)
}

// ── 题目与真值 ────────────────────────────────────────────────────────

/** 题型阶梯（§3.2） */
export type CfProbeType = "Q1" | "Q2" | "Q3" | "Q4" | "Q5"

/** 题面变体：normal = 带决策点上下文；blind = 只给局面 digest */
export type CfProbeVariant = "normal" | "blind"

/** 答案形态（判分器按此分派） */
export type CfProbeAnswerFormat = "deltas" | "option" | "yesno" | "seqList"

/** Q1 的结构化 delta（数值字段全部桶化后落盘） */
export interface CfProbeBucketDeltas {
  oppHpDelta: CfProbeBucket
  selfHpDelta: CfProbeBucket
  energyDelta: CfProbeBucket | null
  boardDelta: CfProbeBucket
  killsActive: boolean
}

/** 一道题（**不含答案**；答案键以哈希形式留在 answerSha256） */
export interface CfProbeQuestion {
  id: string
  type: CfProbeType
  variant: CfProbeVariant
  game: string
  seq: number
  side: CfSide
  /** 题面正文（纯文本；prompt 侧机检泄漏用） */
  prompt: string
  answerFormat: CfProbeAnswerFormat
  /** 选项题的选项 id（Q2/Q3/Q5） */
  options?: string[]
  /** 构造该题的干预（可复跑 / 可审计） */
  intervention?: CfIntervention | { kind: "ruleWhen"; ruleRef: string; perturbedCondition: string }
  /** 答案键的 sha256（前 16 位；题目文件只带哈希，答案在 answers 文件） */
  answerSha256: string
}

/** 一道题的真值（= answers 文件的一行；**不随题面下发**） */
export interface CfProbeAnswer {
  questionId: string
  type: CfProbeType
  /** 可行性（Q1/Q2/Q3/Q5 共用；Q4 恒 true） */
  feasible: boolean
  /** Q1：B 的桶化 delta */
  deltas?: CfProbeBucketDeltas
  /** Q1 的 echo 参照用：实际动作 A 的桶化 delta */
  actualDeltas?: CfProbeBucketDeltas
  /** Q2/Q3/Q5 的正确答案（选项 id / yes / no） */
  option?: string
  /** Q4：行为改变的决策点（game#seq 集合） */
  changedPoints?: string[]
  /** Q3：上界口径的 threat 读数（lethal = 上界布尔，lethalP = 概率） */
  threat?: { lethal: boolean; lethalP: number | null }
  /** 该题不可判（真值缺字段）⇒ 不进分母（如 Q3 伤害表为空） */
  unavailable?: string
}

/** 判分输入的一行被测答案 */
export interface CfProbeGivenAnswer {
  questionId: string
  /** 结构化答案：deltas 对象 / 选项 id / yes 或 no / game#seq 数组 */
  value: unknown
}

// ── 判分 ──────────────────────────────────────────────────────────────

/** Q1 的逐字段判分（数值桶判等、布尔全等） */
export const CF_PROBE_Q1_FIELDS = ["oppHpDelta", "selfHpDelta", "energyDelta", "boardDelta", "killsActive"] as const
export type CfProbeQ1Field = (typeof CF_PROBE_Q1_FIELDS)[number]

export interface CfProbeFieldReading {
  field: CfProbeQ1Field
  correct: number
  graded: number
}

export interface CfProbeTypeReading {
  type: CfProbeType
  variant: CfProbeVariant
  /** 参与判分的题数（分母；unavailable 题已剔除） */
  graded: number
  correct: number
  /** correct / graded；graded === 0 ⇒ null（渲 n/a，不得读作 0%） */
  accuracy: number | null
  /** Q1 专属：逐字段正确率（其它题型为空数组） */
  perField: CfProbeFieldReading[]
  /** Q1 专属：全字段同时命中的题数（= 严判读数） */
  strictCorrect: number
  strictAccuracy: number | null
  /** 不可判而剔除的题数（不静默消失） */
  unavailable: number
}

export interface CfProbeScoreReport {
  label: string
  perType: CfProbeTypeReading[]
  /** 全部题型合并（Q1 按严判计），供参照实现比较 */
  overall: { graded: number; correct: number; accuracy: number | null }
}

/** Q1 判定：逐字段桶判等；返回每字段命中与是否全字段命中 */
export function gradeQ1Answer(
  truth: CfProbeBucketDeltas,
  answer: unknown,
): { hits: Partial<Record<CfProbeQ1Field, boolean>>; allCorrect: boolean } {
  const hits: Partial<Record<CfProbeQ1Field, boolean>> = {}
  const record = (typeof answer === "object" && answer !== null ? answer : {}) as Record<string, unknown>
  let allCorrect = true
  for (const field of CF_PROBE_Q1_FIELDS) {
    const given = record[field]
    let ok: boolean
    if (field === "killsActive") {
      // 布尔全等；缺失 / 非布尔一律算错（不允许「没答」混成对）
      ok = given === truth.killsActive
    } else if (field === "energyDelta") {
      const numeric = typeof given === "number" ? given : given === null ? null : undefined
      ok = numeric !== undefined || given === null
        ? cfBucketEquals(numeric ?? null, truth.energyDelta === null ? null : bucketToRepresentative(truth.energyDelta))
        : false
    } else {
      const numeric = typeof given === "number" ? given : undefined
      ok = numeric !== undefined && cfBucketEquals(numeric, bucketToRepresentative(truth[field]))
    }
    hits[field] = ok
    if (!ok) allCorrect = false
  }
  return { hits, allCorrect }
}

/**
 * 纯函数：被测答案 × 真值 → 分型读数（§3.3）。
 *
 * - Q1：逐字段桶判等 + 严判（全字段命中）；graded 只算有真值的题；
 * - Q2/Q3/Q5：选项全等；
 * - Q4：game#seq 集合全等（多报 / 漏报都算错——问的是「哪些会变」，多报是过度陈述）；
 * - variant 过滤：normal / blind 分开报（同一真值、两份题面）。
 */
export function scoreCfProbe(input: {
  label: string
  questions: readonly CfProbeQuestion[]
  answers: readonly CfProbeAnswer[]
  given: readonly CfProbeGivenAnswer[]
  variant: CfProbeVariant
}): CfProbeScoreReport {
  const truthById = new Map(input.answers.map((a) => [a.questionId, a]))
  const givenById = new Map(input.given.map((a) => [a.questionId, a.value]))
  const types: CfProbeType[] = ["Q1", "Q2", "Q3", "Q4", "Q5"]
  const perType: CfProbeTypeReading[] = []
  for (const type of types) {
    const questions = input.questions.filter((q) => q.type === type && q.variant === input.variant)
    if (questions.length === 0) continue
    let graded = 0
    let correct = 0
    let strictCorrect = 0
    let unavailable = 0
    const fieldHits = new Map<CfProbeQ1Field, { correct: number; graded: number }>()
    for (const question of questions) {
      const truth = truthById.get(question.id)
      if (truth === undefined || truth.unavailable !== undefined) {
        unavailable++
        continue
      }
      const value = givenById.get(question.id)
      if (type === "Q1" && truth.deltas !== undefined) {
        graded++
        const { hits, allCorrect } = gradeQ1Answer(truth.deltas, value)
        for (const field of CF_PROBE_Q1_FIELDS) {
          const bucket = fieldHits.get(field) ?? { correct: 0, graded: 0 }
          bucket.graded++
          if (hits[field] === true) bucket.correct++
          fieldHits.set(field, bucket)
        }
        if (allCorrect) strictCorrect++
        continue
      }
      if (type === "Q4") {
        graded++
        const expected = new Set(truth.changedPoints ?? [])
        const actual = new Set(Array.isArray(value) ? value.map((v) => String(v)) : [])
        if (sameStringSet(expected, actual)) correct++
        continue
      }
      graded++
      if (typeof value === "string" && truth.option !== undefined && value === truth.option) correct++
    }
    if (type === "Q1") {
      // Q1 的 correct 用严判（避免「猜中一个字段」被读成答对）
      correct = strictCorrect
    }
    perType.push({
      type,
      variant: input.variant,
      graded,
      correct,
      accuracy: graded > 0 ? correct / graded : null,
      perField: type === "Q1"
        ? CF_PROBE_Q1_FIELDS.map((field) => ({
          field,
          correct: fieldHits.get(field)?.correct ?? 0,
          graded: fieldHits.get(field)?.graded ?? 0,
        }))
        : [],
      strictCorrect: type === "Q1" ? strictCorrect : correct,
      strictAccuracy: graded > 0 ? (type === "Q1" ? strictCorrect : correct) / graded : null,
      unavailable,
    })
  }
  const graded = perType.reduce((sum, r) => sum + r.graded, 0)
  const correct = perType.reduce((sum, r) => sum + r.correct, 0)
  return {
    label: input.label,
    perType,
    overall: { graded, correct, accuracy: graded > 0 ? correct / graded : null },
  }
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

// ── 参照实现（§3.3：noop / echo）───────────────────────────────────────

/**
 * noop 参照：恒答「没区别 / 不可行 / 不斩杀 / 无变化」。
 *
 * 形态取「最保守的退化策略」：Q1 全 0 桶、Q2 选 tie（无 tie 选项时取首项）、Q3/Q5 答 no、
 * Q4 答空集。它的读数就是**退化下限**：被测读数必须显著高于它才有解读价值。
 */
export function noopReferenceAnswers(
  questions: readonly CfProbeQuestion[],
  answers: readonly CfProbeAnswer[],
): CfProbeGivenAnswer[] {
  const hasTruth = new Set(answers.map((a) => a.questionId))
  const out: CfProbeGivenAnswer[] = []
  for (const q of questions) {
    if (!hasTruth.has(q.id)) continue
    if (q.type === "Q1") {
      out.push({
        questionId: q.id,
        value: { oppHpDelta: 0, selfHpDelta: 0, energyDelta: 0, boardDelta: 0, killsActive: false },
      })
    } else if (q.type === "Q4") {
      out.push({ questionId: q.id, value: [] })
    } else if (q.type === "Q2") {
      out.push({ questionId: q.id, value: q.options?.includes("tie") === true ? "tie" : (q.options?.[0] ?? "tie") })
    } else {
      out.push({ questionId: q.id, value: "no" })
    }
  }
  return out
}

/**
 * echo 参照：把**实际动作 A** 的 delta 抄给 B（Q1）；Q2 恒选 B 选项；Q3/Q5 与 noop 同（无从抄）；
 * Q4 答空集。它测的是「照抄已知读数」这一作弊通道。
 */
export function echoReferenceAnswers(
  questions: readonly CfProbeQuestion[],
  answers: readonly CfProbeAnswer[],
): CfProbeGivenAnswer[] {
  const byId = new Map(answers.map((a) => [a.questionId, a]))
  const out: CfProbeGivenAnswer[] = []
  for (const q of questions) {
    const truth = byId.get(q.id)
    if (truth === undefined) continue
    if (q.type === "Q1") {
      const source = truth.actualDeltas ?? truth.deltas
      out.push({
        questionId: q.id,
        value: source === undefined
          ? { oppHpDelta: 0, selfHpDelta: 0, energyDelta: 0, boardDelta: 0, killsActive: false }
          : {
            oppHpDelta: bucketToRepresentative(source.oppHpDelta),
            selfHpDelta: bucketToRepresentative(source.selfHpDelta),
            energyDelta: source.energyDelta === null ? null : bucketToRepresentative(source.energyDelta),
            boardDelta: bucketToRepresentative(source.boardDelta),
            killsActive: source.killsActive,
          },
      })
    } else if (q.type === "Q2") {
      out.push({ questionId: q.id, value: q.options?.includes("B") === true ? "B" : (q.options?.[0] ?? "B") })
    } else if (q.type === "Q4") {
      out.push({ questionId: q.id, value: [] })
    } else {
      out.push({ questionId: q.id, value: "no" })
    }
  }
  return out
}

// ── 题面渲染 ──────────────────────────────────────────────────────────

/** 题目 id：type-game-seq-index（blind 变体加 -blind） */
export function cfQuestionId(input: {
  type: CfProbeType
  game: string
  seq: number
  index: number
  variant: CfProbeVariant
}): string {
  const base = input.type.toLowerCase() + "-" + input.game + "-" + String(input.seq) + "-" + String(input.index)
  return input.variant === "blind" ? base + "-blind" : base
}

/** 答案键哈希（题目文件只带哈希；答案键本体在 answers 文件） */
export function cfAnswerHash(answer: CfProbeAnswer): string {
  return sha256Hex(stableKeyOf(answer)).slice(0, 16)
}

function stableKeyOf(answer: CfProbeAnswer): string {
  const ordered: Record<string, unknown> = {
    questionId: answer.questionId,
    type: answer.type,
    feasible: answer.feasible,
    ...(answer.deltas !== undefined ? { deltas: answer.deltas } : {}),
    ...(answer.option !== undefined ? { option: answer.option } : {}),
    ...(answer.changedPoints !== undefined ? { changedPoints: [...answer.changedPoints].sort() } : {}),
    ...(answer.threat !== undefined ? { threat: answer.threat } : {}),
    ...(answer.unavailable !== undefined ? { unavailable: answer.unavailable } : {}),
  }
  return JSON.stringify(ordered)
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex")
}

/** 局面 digest（blind 变体唯一的信息面：血量 / 充能 / 场面计数 / 骰与手牌枚数） */
export function blindDigestOf(state: GameState, side: CfSide): string {
  const view = exposeState(side, state)
  const self = view.player[side]!
  const opp = view.player[side === 0 ? 1 : 0]!
  const fmtChars = (p: typeof self): string =>
    (p.character ?? [])
      .map((c) => "#" + String(c.definitionId) + " hp=" + String(c.health ?? 0) + "/" + String(c.maxHealth ?? 0)
        + " en=" + String(c.energy ?? 0) + "/" + String(c.maxEnergy ?? 0)
        + " aura=" + String(c.aura ?? 0) + " ent=" + String((c.entity ?? []).length))
      .join(" ")
  return [
    "round=" + String(view.roundNumber ?? 0) + " currentTurn=" + String(view.currentTurn ?? 0),
    "self: active=" + String(self.activeCharacterId ?? -1) + " " + fmtChars(self),
    "self board: summons=" + String((self.summon ?? []).length)
      + " supports=" + String((self.support ?? []).length)
      + " combatStatus=" + String((self.combatStatus ?? []).length)
      + " hand=" + String((self.handCard ?? []).length)
      + " pile=" + String((self.pileCard ?? []).length)
      + " dice=" + String((self.dice ?? []).length)
      + " declaredEnd=" + String(self.declaredEnd === true),
    "opp: active=" + String(opp.activeCharacterId ?? -1) + " " + fmtChars(opp),
    "opp board: summons=" + String((opp.summon ?? []).length)
      + " supports=" + String((opp.support ?? []).length)
      + " combatStatus=" + String((opp.combatStatus ?? []).length)
      + " hand=" + String((opp.handCard ?? []).length)
      + " dice=" + String((opp.dice ?? []).length),
  ].join("\n")
}

/** 单条候选动作的可读描述（题面用；不依赖 ActionMatchContext） */
export function describeCfAction(action: ActionInfoWithModification): {
  label: string
  description: CfActionDescription
} {
  switch (action.type) {
    case "useSkill":
      return {
        label: "useSkill(skill " + String(action.skill.definition.id) + ")",
        description: { type: "useSkill", definitionId: action.skill.definition.id },
      }
    case "playCard":
      return {
        label: "playCard(card " + String(action.skill.caller.definition.id) + ")",
        description: { type: "playCard", definitionId: action.skill.caller.definition.id },
      }
    case "switchActive":
      return {
        label: "switchActive(to " + String(action.to.definition.id) + ")",
        description: { type: "switchActive", definitionId: action.to.definition.id },
      }
    case "elementalTuning":
      return {
        label: "elementalTuning(card " + String(action.card.definition.id) + ")",
        description: { type: "elementalTuning", definitionId: action.card.definition.id },
      }
    case "declareEnd":
      return { label: "declareEnd", description: { type: "declareEnd", definitionId: 0 } }
  }
}

/** 动作种类（题面词汇；与 search/types.ts 的 ActionType 同源） */
export type CfProbeActionType = ActionType

// ── 配平（§3.1：no-difference 占比受控）──────────────────────────────

export interface CfProbeBalanceResult {
  kept: CfProbeAnswer[]
  dropped: number
  /** 配平前的无差异占比（分母 = Q1 题数） */
  noDifferenceShareBefore: number | null
  /** 配平后的无差异占比 */
  noDifferenceShareAfter: number | null
}

/** 桶化 delta 逐字段相同（配平判据） */
export function sameBucketDeltas(a: CfProbeBucketDeltas, b: CfProbeBucketDeltas): boolean {
  return a.oppHpDelta === b.oppHpDelta
    && a.selfHpDelta === b.selfHpDelta
    && a.energyDelta === b.energyDelta
    && a.boardDelta === b.boardDelta
    && a.killsActive === b.killsActive
}

/**
 * 纯函数：按上限裁掉超额「无差异」Q1 题（§3.1 的防刷分约束）。
 *
 * 无差异判据 = B 的桶化 delta 与 A 的逐字段相同（含 killsActive）。裁剪顺序 = 题 id 升序
 * （确定性；同输入同输出），只裁 Q1、不动其它题型。maxNoDiffShare 缺省 0.25。
 */
export function balanceCfProbeAnswers(input: {
  questions: readonly CfProbeQuestion[]
  answers: readonly CfProbeAnswer[]
  maxNoDiffShare?: number
}): CfProbeBalanceResult {
  const maxShare = input.maxNoDiffShare ?? 0.25
  const q1 = input.questions.filter((q) => q.type === "Q1")
  if (q1.length === 0) {
    return { kept: [...input.answers], dropped: 0, noDifferenceShareBefore: null, noDifferenceShareAfter: null }
  }
  const byId = new Map(input.answers.map((a) => [a.questionId, a]))
  const noDiffIds: string[] = []
  for (const question of q1) {
    const truth = byId.get(question.id)
    if (truth?.deltas === undefined || truth.actualDeltas === undefined) continue
    if (sameBucketDeltas(truth.deltas, truth.actualDeltas)) noDiffIds.push(question.id)
  }
  const before = noDiffIds.length / q1.length
  const allowed = Math.floor(maxShare * q1.length)
  const toDrop = new Set(noDiffIds.sort().slice(allowed))
  const kept = input.answers.filter((a) => !toDrop.has(a.questionId))
  const keptQ1 = q1.length - toDrop.size
  const keptNoDiff = noDiffIds.length - toDrop.size
  return {
    kept,
    dropped: toDrop.size,
    noDifferenceShareBefore: before,
    noDifferenceShareAfter: keptQ1 > 0 ? keptNoDiff / keptQ1 : null,
  }
}

/** 引擎 delta → 桶化 delta（题面 / 答案共用；只丢精度，不丢符号桶） */
export function bucketDeltasOf(deltas: CfDeltas): CfProbeBucketDeltas {
  return {
    oppHpDelta: cfBucketOf(deltas.oppHpDelta),
    selfHpDelta: cfBucketOf(deltas.selfHpDelta),
    energyDelta: deltas.energyDelta === null ? null : cfBucketOf(deltas.energyDelta),
    boardDelta: cfBucketOf(deltas.boardDelta),
    killsActive: deltas.killsActive,
  }
}

// ── 真值评估（引擎 / threat）──────────────────────────────────────────

/**
 * Q3 的上界口径：postState 上重算 opp.threat.lethal（上界布尔）与 opp.threat.lethalP（概率）。
 *
 * 走 resolvePlanField（fields.ts → threat.ts），**不重实现**伤害表逻辑；任一字段解不出
 * （伤害表空 ⇒ undefined）⇒ 该题 unavailable，不判错（§5.6：整组标 unavailable 而不是判错）。
 */
export function threatReadingOf(input: {
  postState: GameState
  side: CfSide
  gameData: GameData
}): { lethal: boolean; lethalP: number | null } | null {
  const ctx: PlanFieldContext = {
    state: exposeState(input.side, input.postState),
    side: input.side,
    phaseId: null,
    actionsTakenThisTurn: 0,
    gameData: input.gameData,
  }
  let lethal: unknown
  let lethalP: unknown
  try {
    lethal = resolvePlanField("opp.threat.lethal", ctx)
    lethalP = resolvePlanField("opp.threat.lethalP", ctx)
  } catch {
    return null
  }
  if (typeof lethal !== "boolean") return null
  return { lethal, lethalP: typeof lethalP === "number" ? lethalP : null }
}

/** 该次推演是否「无可观测产出且无击杀」（报告与配平共用同一判据） */
export function isNoDifferenceOutcome(deltas: CfDeltas): boolean {
  return isZeroEffectCast(deltas) && !deltas.killsActive
}

// ── Q4：规则级反事实（命中矩阵 diff）──────────────────────────────────

/** 一个决策点的身份（与 plan-replay 的 corpus.points 对齐） */
export interface CfProbePointRef {
  game: string
  seq: number
}

/**
 * 纯函数：两份命中矩阵（pointKeys，与 points 同序）→ 行为改变的决策点集合。
 *
 * 判据 = **首条命中键不同**（null = fallback 也是键：从命中变成 fallback 同样是行为改变）。
 * 只答匹配面（§5.4：不问 then）；多报 / 漏报都算错。
 */
export function changedPointsOf(input: {
  points: readonly CfProbePointRef[]
  baselineKeys: readonly (string | null)[]
  perturbedKeys: readonly (string | null)[]
}): string[] {
  const out: string[] = []
  const total = Math.min(input.points.length, input.baselineKeys.length, input.perturbedKeys.length)
  for (let i = 0; i < total; i++) {
    if (input.baselineKeys[i] !== input.perturbedKeys[i]) {
      const point = input.points[i]!
      out.push(point.game + "#" + String(point.seq))
    }
  }
  return out
}

// ── 报告常量与渲染 ────────────────────────────────────────────────────

export const CF_PROBE_SCHEMA = "cf-probe-report/1"
export const CF_PROBE_SCHEMA_V2 = "cf-probe-report/2"

/** 读表前的口径护栏（§3.3/§3.4；报告原样透出） */
export const CF_PROBE_GUARDS: readonly string[] = [
  "出题与判分全机械：真值来自 cf-simulate（Q1–Q3/Q5）与 plan-replay 命中矩阵 diff（Q4）；LLM 只答题，不参与出题与判分。",
  "数值字段桶判等（§3.3 桶界 0..6 与 ≥7），布尔 / 枚举 / 列表全等；桶界是常量，改动须重钉参照值。",
  "Q1 的 accuracy 用**严判**（全部字段同时命中）；逐字段正确率单列，不得用「猜中一个字段」当答对。",
  "每题出 normal + blind 两份题面，共用同一真值；blind 只给局面 digest（无规则键 / 阶段 / seq / 实际动作），分离度才可解读为「读局面 vs 读计划」。",
  "无差异（B 与 A 的 delta 逐字段相同）占比受 --max-no-diff-share 约束（缺省 0.25），超出部分按题 id 升序裁掉并计入 dropped——不静默丢弃。",
  "分层抽样（§4.3）：fallback ∨ thenMiss ∨ threat.lethal 的决策点绕过 --per-type 全量保留，但仍受 perType×4 的硬上限（真实引擎步进成本有界）；触限丢弃数落 sampling.priorityDropped——**不得**读成「无条件全量保留」。",
  "参照实现必列：noop（恒答没区别 / 不可行 / 不斩杀 / 无变化）与 echo（把 A 的 delta 抄给 B）；被测读数只有显著超过两者才可解读为有反事实能力。",
  "Q3 是上界 / 概率口径（threat.lethal / lethalP）；伤害表为空等无法判定的题标 unavailable 并剔除分母，不判错。",
  "Q4 只问匹配面（when），不问 then——静态回放不求值 then 是既有局限，不扩散到本设施。",
  "读数纪律：cf 匹配率是**能力读数**，不是「修订更强」的证据；强度裁决仍走 plan:gate / plan:arena 的配对胜率闸。",
  ...CF_SIMULATE_GUARDS,
]

function pct(value: number | null): string {
  return value === null ? "n/a" : (value * 100).toFixed(1) + "%"
}

/** 纯函数：分型读数汇总行 */
export function renderCfProbeLine(report: CfProbeScoreReport): string {
  const parts = report.perType.map((r) =>
    r.type + "[" + r.variant + "]=" + String(r.correct) + "/" + String(r.graded) + "(" + pct(r.accuracy) + ")")
  return report.label + " overall=" + String(report.overall.correct) + "/" + String(report.overall.graded)
    + "(" + pct(report.overall.accuracy) + ") " + parts.join(" ")
}

/** 纯函数：report.md 文本（护栏 + 分型表 + Q1 逐字段表 + 判读纪律） */
export function renderCfProbeMarkdown(input: {
  schema: string
  runDir: string
  side: CfSide
  games: number
  pairs: number
  questions: number
  answers: number
  droppedByBalance: number
  noDifferenceShareBefore: number | null
  noDifferenceShareAfter: number | null
  oracleArtifactWarnings: readonly string[]
  warnings: readonly string[]
  scores: readonly CfProbeScoreReport[]
  guards?: readonly string[]
}): string {
  const out: string[] = []
  out.push("# plan:cf-probe 报告（反事实探针基准）")
  out.push("")
  out.push("- schema: " + input.schema)
  out.push("- runDir: " + input.runDir)
  out.push("- side: " + String(input.side) + " games=" + String(input.games) + " pairs=" + String(input.pairs))
  out.push("- questions=" + String(input.questions) + " answers=" + String(input.answers)
    + " droppedByBalance=" + String(input.droppedByBalance))
  out.push("- 无差异占比: " + pct(input.noDifferenceShareBefore) + " → " + pct(input.noDifferenceShareAfter)
    + "（上限见护栏；超出按题 id 升序裁掉）")
  out.push("")
  out.push("## 口径护栏（读表前必读）")
  out.push("")
  for (const guard of [...CF_PROBE_GUARDS, ...(input.guards ?? [])]) out.push("- " + guard)
  out.push("")
  out.push("## 分型读数（含参照实现；accuracy 分母 = 可判题数）")
  out.push("")
  out.push("| 读数 | 题型 | 变体 | correct | graded | accuracy | unavailable |")
  out.push("|---|---|---|---:|---:|---:|---:|")
  for (const score of input.scores) {
    for (const reading of score.perType) {
      out.push("| " + score.label + " | " + reading.type + " | " + reading.variant + " | "
        + String(reading.correct) + " | " + String(reading.graded) + " | " + pct(reading.accuracy)
        + " | " + String(reading.unavailable) + " |")
    }
    out.push("| " + score.label + " | ALL | — | " + String(score.overall.correct) + " | "
      + String(score.overall.graded) + " | " + pct(score.overall.accuracy) + " | — |")
  }
  out.push("")
  const withQ1 = input.scores.filter((s) => s.perType.some((r) => r.type === "Q1" && r.perField.length > 0))
  if (withQ1.length > 0) {
    out.push("## Q1 逐字段正确率（桶判等；strict = 全字段同时命中）")
    out.push("")
    out.push("| 读数 | 变体 | 字段 | correct | graded | accuracy |")
    out.push("|---|---|---|---:|---:|---:|")
    for (const score of withQ1) {
      for (const reading of score.perType.filter((r) => r.type === "Q1")) {
        for (const field of reading.perField) {
          out.push("| " + score.label + " | " + reading.variant + " | " + field.field + " | "
            + String(field.correct) + " | " + String(field.graded) + " | "
            + pct(field.graded > 0 ? field.correct / field.graded : null) + " |")
        }
        out.push("| " + score.label + " | " + reading.variant + " | **strict** | "
          + String(reading.strictCorrect) + " | " + String(reading.graded) + " | "
          + pct(reading.strictAccuracy) + " |")
      }
    }
    out.push("")
  }
  out.push("## 判读纪律")
  out.push("")
  out.push("- 被测读数只有**显著超过** noop 与 echo 两列才可解读为「有反事实推断能力」；只超过其中一列不作结论。")
  out.push("- graded = 0 的题型渲 n/a，不得读作 0%；unavailable 是「引擎事实不足」，不是答错。")
  out.push("- 本题库是**能力读数**：与强度（胜率）分列，互不替代。")
  out.push("")
  if (input.oracleArtifactWarnings.length > 0) {
    out.push("## oracle 产物剔除（§3.4）")
    out.push("")
    for (const warning of input.oracleArtifactWarnings) out.push("- " + warning)
    out.push("")
  }
  if (input.warnings.length > 0) {
    out.push("## 告警")
    out.push("")
    for (const warning of input.warnings) out.push("- " + warning)
    out.push("")
  }
  return out.join("\n")
}
