// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L1 窗口层反事实执行器：「按位置强制执行一组行动、其余位 π_ref」的 rollout 设施
 * （spec §2.4 的 v(T) 定义）。
 *
 * 机制（不修改任何已有文件）：
 * - 强制靠**政策包装**：窗口侧装 `ForcedActionPolicy`，其余侧是裸 π_ref；
 * - 「位置」= 该侧自窗口起点起的第 n 个行动决策（ordinal），并要求 `digest.round`
 *   与记录一致（防跨轮位置漂移）；
 * - 身份匹配：`useSkill#<skillDefId>` / `playCard#<cardDefId>` / `tune#<cardDefId>` /
 *   `declareEnd` 唯一身份；`switchActive` 无 defId 暴露 ⇒ 仅在候选唯一时强制；
 * - 未命中一律回落 π_ref 并把原因计数进 `ForcingSummaryV1`（读数必须带这个诊断）。
 *
 * 续打协议复用 `potential.ts` 的 `runPairedContinuation`（同种子注入 / 同 IO 装配 /
 * search 关闭），保证与既有 Φ 读数同口径。
 */

import type { GameData, GameState } from "@gi-tcg/core"

import { BaselinePolicy } from "../../runtime/policy/baseline-policy.js"
import type { PolicyLike } from "../../runtime/io/policy-player-io.js"
import type {
  PolicyCandidateAction,
  PolicyDecision,
  PolicyDecisionContext,
  PolicyTurnDigest,
} from "../../runtime/policy/types.js"
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_BOOTSTRAP_ITERATIONS,
  DEFAULT_PAIRED_SEED_SET,
  DEFAULT_REF_POLICY_ID,
  DEFAULT_TIMEOUT_MS,
  estimatePotential,
  runPairedContinuation,
} from "./potential.js"
import type { ForcingSummaryV1, ForcedStepV1, PotentialEstimateV1 } from "./types.js"

/** 单步强制计划（= ForcedStepV1 的可执行形态）。 */
export type ForcedStepPlan = ForcedStepV1

/**
 * 哑策略：只用来占住 `estimatePotential` 的 `refPolicy` 槽位。
 * 强制续打由 `rolloutRunner` 接管，故这里**不应**触发任何真实策略构造
 * （BaselinePolicy 构造会装载先验，白白每局两次）。
 */
const NOOP_POLICY: PolicyLike = {
  choose: () => ({ selectedCandidateId: null, ranked: [] }),
}

/** 该候选是否合法（digest 的 `notes` 恒带 `validity=…`，见 candidate-semantics.ts）。 */
export function isForcibleCandidate(candidate: PolicyCandidateAction): boolean {
  const notes = candidate.notes
  if (typeof notes === "string") return notes.includes("validity=VALID")
  if (Array.isArray(notes)) return notes.some((n) => String(n).includes("validity=VALID"))
  return false
}

/**
 * 从 digest 候选提取机械身份（与 `window-slices.actionIdentityOf` 同口径）。
 *
 * 返回 null = 身份不足以唯一识别（`switchActive` 的 target 未暴露 defId）。
 */
export function candidateIdentityOf(candidate: PolicyCandidateAction): string | null {
  const actionCase = String(candidate.action_case ?? "unknown")
  switch (actionCase) {
    case "useSkill": {
      const id = candidate.skill_definition_id
      return typeof id === "number" ? `useSkill#${id}` : null
    }
    case "playCard": {
      const id = candidate.card_definition_id
      return typeof id === "number" ? `playCard#${id}` : null
    }
    case "elementalTuning": {
      const id = candidate.card_definition_id
      return typeof id === "number" ? `tune#${id}` : null
    }
    case "declareEnd":
      return "declareEnd"
    case "switchActive":
      return null
    default:
      return null
  }
}

export function emptyForcingSummary(): ForcingSummaryV1 {
  return { applied: 0, total: 0, misses: {} }
}

export function mergeForcingSummary(
  target: ForcingSummaryV1,
  add: ForcingSummaryV1,
): ForcingSummaryV1 {
  target.applied += add.applied
  target.total += add.total
  for (const [k, v] of Object.entries(add.misses)) {
    target.misses[k] = (target.misses[k] ?? 0) + v
  }
  return target
}

/**
 * 按位置强制的政策包装。
 *
 * ordinal 计数 = 本侧自 rollout 起点起的第 n 次 `choose`（= 第 n 个行动决策；因
 * PolicyPlayerIO 只在 action RPC 上调用 `choose`）。
 */
export class ForcedActionPolicy implements PolicyLike {
  private ordinal = -1
  readonly diagnostics: ForcingSummaryV1 = emptyForcingSummary()

  constructor(
    private readonly base: PolicyLike,
    private readonly plan: ReadonlyMap<number, ForcedStepPlan>,
  ) {}

  choose(digest: PolicyTurnDigest, context?: PolicyDecisionContext): PolicyDecision {
    this.ordinal++
    const target = this.plan.get(this.ordinal)
    if (!target) return this.base.choose(digest, context)
    this.diagnostics.total++
    if (digest.round !== target.round) {
      this.miss("wrong_round")
      return this.base.choose(digest, context)
    }
    const candidates = digest.candidate_actions.filter(isForcibleCandidate)
    const strong = candidates.filter((c) => candidateIdentityOf(c) === target.identity)
    if (strong.length > 0) {
      this.diagnostics.applied++
      const base = this.base.choose(digest, context)
      return { ...base, selectedCandidateId: String(strong[0]!.candidate_id) }
    }
    // 弱身份（switchActive）：仅当候选唯一时强制
    const actionCase = target.identity.split("#")[0]!
    const weak = candidates.filter((c) => String(c.action_case ?? "") === actionCase)
    if (weak.length === 1) {
      this.diagnostics.applied++
      const base = this.base.choose(digest, context)
      return { ...base, selectedCandidateId: String(weak[0]!.candidate_id) }
    }
    this.miss(weak.length === 0 ? "not_in_candidates" : "ambiguous")
    return this.base.choose(digest, context)
  }

  private miss(reason: string): void {
    this.diagnostics.misses[reason] = (this.diagnostics.misses[reason] ?? 0) + 1
  }
}

/**
 * 偏离规格（deviation-based L1）：在 `ordinal` 位置**不强制原轨迹行动**，而是改用
 * π_ref 的「首个不等于原轨迹身份」的合法候选（ranked 序优先）。
 *
 * 为什么需要它：若轨迹本身由 π_ref 生成，「强制原轨迹行动」= 复现 π_ref 的确定性 rollout
 * ⇒ v(T) ≡ v(∅)（逐种子完全相同），dividend 恒 0 —— 这是**构造性**的零，不是统计噪声。
 * 偏离式干预把「若我在 setup 位改打法，cash-out 位的改法是否更值钱」变成可测问题。
 */
export interface DeviationSpec {
  ordinal: number
  round: number
  /** 原轨迹在该位置的行动身份（偏离必须不等于它） */
  avoidIdentity: string
}

/** 按位置**偏离**（而非强制原行动）的政策包装。 */
export class DeviationPolicy implements PolicyLike {
  private ordinal = -1

  constructor(
    private readonly base: PolicyLike,
    private readonly specs: readonly DeviationSpec[],
    readonly diagnostics: ForcingSummaryV1 = emptyForcingSummary(),
  ) {}

  choose(digest: PolicyTurnDigest, context?: PolicyDecisionContext): PolicyDecision {
    this.ordinal++
    const spec = this.specs.find((s) => s.ordinal === this.ordinal)
    if (!spec) return this.base.choose(digest, context)
    this.diagnostics.total++
    if (digest.round !== spec.round) {
      this.miss("wrong_round")
      return this.base.choose(digest, context)
    }
    const valid = digest.candidate_actions.filter(isForcibleCandidate)
    const alternatives = valid.filter((c) => candidateIdentityOf(c) !== spec.avoidIdentity)
    if (alternatives.length === 0) {
      this.miss("no_alternative")
      return this.base.choose(digest, context)
    }
    const decision = this.base.choose(digest, context)
    const rankedIds = (decision.ranked ?? []).map((r) => String(r.candidateId))
    const byRank = rankedIds
      .map((id) => alternatives.find((c) => String(c.candidate_id) === id))
      .find((c) => c !== undefined)
    const chosen = byRank ?? alternatives[0]!
    this.diagnostics.applied++
    return { ...decision, selectedCandidateId: String(chosen.candidate_id) }
  }

  private miss(reason: string): void {
    this.diagnostics.misses[reason] = (this.diagnostics.misses[reason] ?? 0) + 1
  }
}

export interface RunForcedRolloutOptions {
  /** 被强制的一侧 */
  side: 0 | 1
  forced: readonly ForcedStepPlan[]
  timeoutMs?: number
  data?: GameData
  /** 被强制侧的参照策略工厂（缺省 `new BaselinePolicy()`）。 */
  createBasePolicy?: () => PolicyLike
  /** 对手侧策略工厂（缺省 = `createBasePolicy`，即两侧同参照）。 */
  createOpponentPolicy?: () => PolicyLike
}

export interface ForcedRolloutResult {
  winner: 0 | 1 | null
  diagnostics: ForcingSummaryV1
}

/** 跑一局强制续打（种子注入与 IO 装配走 `runPairedContinuation` 同口径）。 */
export async function runForcedRollout(
  state: GameState,
  seed: number,
  options: RunForcedRolloutOptions,
): Promise<ForcedRolloutResult> {
  const factory = options.createBasePolicy ?? (() => new BaselinePolicy())
  const opponentFactory = options.createOpponentPolicy ?? factory
  const plan = new Map<number, ForcedStepPlan>()
  for (const step of options.forced) plan.set(step.ordinal, step)
  const forcedPolicy = new ForcedActionPolicy(factory(), plan)
  const plainPolicy = opponentFactory()
  const [policyA, policyB] =
    options.side === 0 ? [forcedPolicy, plainPolicy] : [plainPolicy, forcedPolicy]
  const winner = await runPairedContinuation(state, seed, policyA, policyB, {
    timeoutMs: options.timeoutMs,
    data: options.data,
  })
  return { winner, diagnostics: forcedPolicy.diagnostics }
}

/** 跑一局「按位置偏离」续打（与 `runForcedRollout` 同协议，只是干预方式不同）。 */
export async function runDeviationRollout(
  state: GameState,
  seed: number,
  options: Omit<RunForcedRolloutOptions, "forced"> & { deviations: readonly DeviationSpec[] },
): Promise<ForcedRolloutResult> {
  const factory = options.createBasePolicy ?? (() => new BaselinePolicy())
  const opponentFactory = options.createOpponentPolicy ?? factory
  const deviationPolicy = new DeviationPolicy(factory(), options.deviations)
  const plainPolicy = opponentFactory()
  const [policyA, policyB] =
    options.side === 0 ? [deviationPolicy, plainPolicy] : [plainPolicy, deviationPolicy]
  const winner = await runPairedContinuation(state, seed, policyA, policyB, {
    timeoutMs: options.timeoutMs,
    data: options.data,
  })
  return { winner, diagnostics: deviationPolicy.diagnostics }
}

export interface EstimateDeviationValueOptions extends Omit<RunForcedRolloutOptions, "forced"> {
  deviations: readonly DeviationSpec[]
  perspective?: 0 | 1
  rollouts?: number
  pairedSeedSet?: string
  batchSize?: number
  bootstrapIterations?: number
  refPolicyId?: string
  stateRef?: string
}

/** v_dev(T)：在 T 的位置改用 π_ref 的非原轨迹候选、其余位 π_ref。 */
export async function estimateDeviationValue(
  state: GameState,
  options: EstimateDeviationValueOptions,
): Promise<ForcedValueEstimate> {
  const data = options.data
  const diag = emptyForcingSummary()
  const perSeed: number[] = []
  const phi = await estimatePotential(state, {
    perspective: options.perspective ?? options.side,
    rollouts: options.rollouts,
    pairedSeedSet: options.pairedSeedSet ?? DEFAULT_PAIRED_SEED_SET,
    batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
    bootstrapIterations: options.bootstrapIterations ?? DEFAULT_BOOTSTRAP_ITERATIONS,
    refPolicyId: options.refPolicyId ?? DEFAULT_REF_POLICY_ID,
    stateRef: options.stateRef,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    data,
    refPolicy: NOOP_POLICY,
    onRollout: (r) => {
      perSeed[r.index] = r.score
    },
    rolloutRunner: async (s, seed) => {
      const result = await runDeviationRollout(s, seed, {
        side: options.side,
        deviations: options.deviations,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        data,
        createBasePolicy: options.createBasePolicy,
        createOpponentPolicy: options.createOpponentPolicy,
      })
      mergeForcingSummary(diag, result.diagnostics)
      return result.winner
    },
  })
  return { phi, perSeed, forcing: diag }
}

export interface EstimateForcedValueOptions extends RunForcedRolloutOptions {
  perspective?: 0 | 1
  rollouts?: number
  pairedSeedSet?: string
  batchSize?: number
  bootstrapIterations?: number
  refPolicyId?: string
  stateRef?: string
}

export interface ForcedValueEstimate {
  phi: PotentialEstimateV1
  /** 逐种子得分（下标 = 配对种子下标，跨联盟值可逐种子相减） */
  perSeed: number[]
  forcing: ForcingSummaryV1
}

/**
 * v(T) 估计：强制 `forced` 中的行动、其余位 π_ref，K 局同种子配对胜率。
 *
 * 复用 `estimatePotential`（配对种子派生 / batch bootstrap / perspective 语义），
 * 通过 `rolloutRunner` 注入强制策略；逐种子得分经 `onRollout` 回收，供 dividend
 * 的**逐种子配对差分** CI 使用。
 */
export async function estimateForcedValue(
  state: GameState,
  options: EstimateForcedValueOptions,
): Promise<ForcedValueEstimate> {
  const data = options.data
  const diag = emptyForcingSummary()
  const perSeed: number[] = []
  const phi = await estimatePotential(state, {
    perspective: options.perspective ?? options.side,
    rollouts: options.rollouts,
    pairedSeedSet: options.pairedSeedSet ?? DEFAULT_PAIRED_SEED_SET,
    batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
    bootstrapIterations: options.bootstrapIterations ?? DEFAULT_BOOTSTRAP_ITERATIONS,
    refPolicyId: options.refPolicyId ?? DEFAULT_REF_POLICY_ID,
    stateRef: options.stateRef,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    data,
    refPolicy: NOOP_POLICY,
    onRollout: (r) => {
      perSeed[r.index] = r.score
    },
    rolloutRunner: async (s, seed) => {
      const result = await runForcedRollout(s, seed, {
        side: options.side,
        forced: options.forced,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        data,
        createBasePolicy: options.createBasePolicy,
        createOpponentPolicy: options.createOpponentPolicy,
      })
      mergeForcingSummary(diag, result.diagnostics)
      return result.winner
    },
  })
  return { phi, perSeed, forcing: diag }
}

/** 空强制（纯 π_ref 参照 v(∅)）的便捷封装。 */
export async function estimateBaselineValue(
  state: GameState,
  options: Omit<EstimateForcedValueOptions, "forced">,
): Promise<ForcedValueEstimate> {
  return estimateForcedValue(state, { ...options, forced: [] })
}
