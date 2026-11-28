// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L3 链层 **rollout 层**（spec §2.3 / §2.5 / §6.1 / §6.2；提案 P-B §3.2）。
 *
 * 形态对齐 `window-counterfactual.ts`：
 * - `ChainProbePolicy implements PolicyLike` 包装 π_ref，用 `PolicyDecisionContext.stateProvider`
 *   取当前 `GameState` → `exposeState` → `PlanFieldContext` → `evaluateWhenAll`，在**本侧决策点**
 *   上机械判定 milestone 推进（`at:"after"` 在行动结算后的下一本侧决策点、`at:"before"`
 *   在候选出现的选择前求值），带 horizon 闸（`completionWindow` 轮自上一锚点起）、
 *   单步强制（ordinal 0）与诊断（`ForcingSummaryV1` 同型）；
 * - `runChainProbeRollout` 走 `potential.ts` 的 `runPairedContinuation`（同种子注入 / 同 IO 装配 /
 *   search 关闭），与既有 Φ 读数同口径。
 *
 * **stateProvider 探针结论（任务一，2026-09-27 实测）**：
 * `potential.ts:195-196` 的 `runPairedContinuation` 无条件调用
 * `ioA.attachGameContext({ data, stateProvider: () => game.state })`（ioB 同），
 * `PolicyPlayerIO.attachGameContext`（`runtime/io/policy-player-io.ts:209-211`）把 `stateProvider`
 * 存下，并在 `rpc` 的 action 分支经 `PolicyDecisionContext.stateProvider` 透传
 * （`policy-player-io.ts:385`）；`estimatePotential` 的缺省 `rolloutRunner` 就是
 * `runPairedContinuation`（`potential.ts:450-456`）⇒ **rollout 路径里 stateProvider 已装配**，
 * 本模块**无需**自行 attach（如未来有人自建 runner 绕过 `runPairedContinuation`，则必须显式 attach；
 * `ChainProbePolicy` 对缺失情形**显式失败**，绝不静默退化成一堆平局）。
 *
 * n/a 纪律（提案 D8）：样本 0 的读数不伪造成 0；CI 半宽超容忍由 CLI 记 `ci_too_wide`；
 * 强制落点诊断随读数一起落报告（`applied=false` 的读数不是该干预的读数）。
 */

import { exposeState, type GameData, type GameState } from "@gi-tcg/core"

import { BaselinePolicy } from "../../runtime/policy/baseline-policy.js"
import type { PolicyLike } from "../../runtime/io/policy-player-io.js"
import type {
  PolicyDecision,
  PolicyDecisionContext,
  PolicyTurnDigest,
} from "../../runtime/policy/types.js"
import type { WhenConditionV1 } from "../../runtime/plan-oneshot/game-plan-v1.js"
import {
  DEFAULT_BOOTSTRAP_ITERATIONS,
  DEFAULT_REF_POLICY_ID,
  DEFAULT_TIMEOUT_MS,
  estimatePotential,
  estimatePotentialAdaptive,
  mulberry32,
  chunkIntoBatches,
  quantileSorted,
  runPairedContinuation,
} from "./potential.js"
import {
  DEFAULT_PI_ALPHA,
  milestoneHolds,
  smoothPi,
  type ChainAnchorDeps,
  type MilestoneAt,
} from "./chain-attribution.js"
import { semanticStateFingerprint } from "./window-slices.js"
import {
  candidateIdentityOf,
  emptyForcingSummary,
  isForcibleCandidate,
  mergeForcingSummary,
} from "./window-counterfactual.js"
import type { ForcingSummaryV1 } from "./types.js"

/**
 * 哑策略：只用来占住 `estimatePotential` 的 `refPolicy` 槽位（真实策略由本模块的
 * `rolloutRunner` 注入，`refPolicy` 不参与续打 —— 与 `window-counterfactual.ts` 同法）。
 */
const NOOP_POLICY: PolicyLike = {
  choose: () => ({ selectedCandidateId: null, ranked: [] }),
}

// ─────────────────────────────────────────────────────────────────────────────
// 探针规格与诊断
// ─────────────────────────────────────────────────────────────────────────────

export interface ChainProbeStepSpec {
  step_index: number
  /** 唯一身份（`useSkill#14032` / `playCard#333011` …），necessity / Sub 的强制匹配腿 */
  identity: string
  milestone: { when: WhenConditionV1[]; at: MilestoneAt }
}

export interface ChainProbeDiagnostics {
  /** 强制落点诊断（`ForcingSummaryV1` 同型：applied / total / misses 直方图） */
  forcing: ForcingSummaryV1
  /** `stateProvider` 未装配次数（> 0 ⇒ 调用方**必须**显式失败；不静默） */
  missing_state_provider: number
  /** 本次 rollout 内完成的步（step_index 升序） */
  completed_steps: number[]
  /** horizon 闸触发的 rollout 数 */
  horizon_exceeded: number
  chooses: number
  harvests: number
}

export interface ChainProbeSpec {
  side: 0 | 1
  /** 观测序列（**串联有序**）；necessity 的两臂传「剩余链」，π_i 传单步 */
  steps: readonly ChainProbeStepSpec[]
  completeWhen?: readonly WhenConditionV1[]
  /** horizon = 自上一锚点起的轮数（提案 D4） */
  completionWindow: number
  /** s_{i−1} 的 round（horizon 起点；不传则用首个 decide 的 digest.round 兜底） */
  startRound?: number
  /** 单步强制（`ordinal: 0` = W3.2 实测唯一稳定落点） */
  force?: { identity: string; atOrdinal: number } | null
  gameData: GameData
  /** 里程碑求值依赖（缺省 = exposeState + gameData） */
  deps?: ChainAnchorDeps
}

/** 一次 rollout 的探针结果。 */
export interface ChainProbeRolloutResult {
  winner: 0 | 1 | null
  completedSteps: number[]
  /** 完成态收割（末步 milestone / `completeWhen` 成立时的局面快照）；未完成 = null */
  harvest: GameState | null
  /** 逐 ordinal 的选中身份（`candidateIdentityOf`；不可分辨 = null） */
  choiceIdentities: Array<string | null>
  /** 逐 ordinal 的合法候选身份表（diagnostic） */
  ordinalCandidates: string[][]
  diagnostics: ChainProbeDiagnostics
}

/**
 * 里程碑探针 + 单步强制政策包装。
 *
 * ordinal 计数 = 本侧自 rollout 起点起的第 n 次 `choose`（PolicyPlayerIO 只在 action RPC 上
 * 调 `choose`）⇒ ordinal 0 = 决策点本身（necessity/Sub 的单步强制落点）。
 */
export class ChainProbePolicy implements PolicyLike {
  private ordinal = -1
  private observedIndex = 0
  /** `afterGate[i]` = 第 i 步成为被观测步时的 ordinal（步 0 = −1） */
  private readonly afterGate: number[]
  private startRound: number | null
  private harvestState: GameState | null = null
  private horizonExceeded = false
  readonly choiceIdentities: Array<string | null> = []
  readonly ordinalCandidates: string[][] = []
  readonly diagnostics: ChainProbeDiagnostics = {
    forcing: emptyForcingSummary(),
    missing_state_provider: 0,
    completed_steps: [],
    horizon_exceeded: 0,
    chooses: 0,
    harvests: 0,
  }

  constructor(
    private readonly base: PolicyLike,
    private readonly spec: ChainProbeSpec,
  ) {
    this.afterGate = new Array<number>(spec.steps.length + 1).fill(-1)
    this.startRound = typeof spec.startRound === "number" && Number.isFinite(spec.startRound) ? spec.startRound : null
  }

  get completedSteps(): number[] {
    return [...this.diagnostics.completed_steps]
  }

  get harvest(): GameState | null {
    return this.harvestState
  }

  choose(digest: PolicyTurnDigest, context?: PolicyDecisionContext): PolicyDecision {
    this.ordinal++
    this.diagnostics.chooses++
    const provider = context?.stateProvider as (() => GameState) | undefined
    if (typeof provider !== "function") {
      // 显式失败：里程碑求值没有局面来源，静默回落会把「探针没生效」读成「链不可达」。
      this.diagnostics.missing_state_provider++
      throw new Error(
        "ChainProbePolicy.choose: PolicyDecisionContext.stateProvider 未装配 —— milestone 求值无从进行（显式失败，不静默退化）。",
      )
    }
    const state = provider()
    if (this.startRound === null) this.startRound = digest.round
    if (!this.horizonExceeded && digest.round - this.startRound > this.spec.completionWindow) {
      this.horizonExceeded = true
      this.diagnostics.horizon_exceeded++
    }
    if (!this.horizonExceeded) this.observe(state)

    const forced = this.spec.force ?? null
    if (forced !== null && this.ordinal === forced.atOrdinal) {
      const decision = this.chooseForced(digest, context, forced.identity)
      this.recordChoice(digest, decision)
      return decision
    }
    const decision = this.base.choose(digest, context)
    this.recordChoice(digest, decision)
    return decision
  }

  /** 里程碑推进（串联有序；同 ordinal 可连推多步）。 */
  private observe(state: GameState): void {
    const deps: ChainAnchorDeps = this.spec.deps ?? defaultProbeDeps(this.spec.gameData)
    while (this.observedIndex < this.spec.steps.length) {
      const step = this.spec.steps[this.observedIndex]!
      const gate = this.afterGate[this.observedIndex] ?? -1
      const at = step.milestone.at ?? "after"
      const allowed = at === "before" ? this.ordinal >= gate : this.ordinal > gate
      if (!allowed) break
      if (!milestoneHolds(step.milestone.when, this.spec.side, state, deps)) break
      this.diagnostics.completed_steps.push(step.step_index)
      this.observedIndex++
      this.afterGate[this.observedIndex] = this.ordinal
    }
    const allDone = this.observedIndex >= this.spec.steps.length
    const completeHolds =
      this.spec.completeWhen !== undefined && this.spec.completeWhen.length > 0
        ? milestoneHolds(this.spec.completeWhen, this.spec.side, state, deps)
        : false
    if ((allDone || completeHolds) && this.harvestState === null) {
      this.harvestState = state
      this.diagnostics.harvests++
    }
  }

  /** 单步强制（ordinal 落点；弱身份仅在候选唯一时生效，与 `ForcedActionPolicy` 同口径）。 */
  private chooseForced(digest: PolicyTurnDigest, context: PolicyDecisionContext | undefined, identity: string): PolicyDecision {
    this.diagnostics.forcing.total++
    const candidates = digest.candidate_actions.filter(isForcibleCandidate)
    const strong = candidates.filter((c) => candidateIdentityOf(c) === identity)
    if (strong.length > 0) {
      this.diagnostics.forcing.applied++
      const base = this.base.choose(digest, context)
      return { ...base, selectedCandidateId: String(strong[0]!.candidate_id) }
    }
    // 唯一身份（含 `#defId`）无强命中 ⇒ 该具体动作不在候选里（弱腿不该把 defId 不同的同类
    // 候选当成"它"，那会强制出**另一个**动作 —— ForcedActionPolicy 的老弱腿正是这个形状）。
    if (identity.includes("#")) {
      this.miss("not_in_candidates")
      return this.base.choose(digest, context)
    }
    const weak = candidates.filter((c) => String(c.action_case ?? "") === identity)
    if (weak.length === 1) {
      this.diagnostics.forcing.applied++
      const base = this.base.choose(digest, context)
      return { ...base, selectedCandidateId: String(weak[0]!.candidate_id) }
    }
    this.miss(weak.length === 0 ? "not_in_candidates" : "ambiguous")
    return this.base.choose(digest, context)
  }

  private miss(reason: string): void {
    this.diagnostics.forcing.misses[reason] = (this.diagnostics.forcing.misses[reason] ?? 0) + 1
  }

  private recordChoice(digest: PolicyTurnDigest, decision: PolicyDecision): void {
    const candidates = digest.candidate_actions.filter(isForcibleCandidate)
    this.ordinalCandidates.push(candidates.map((c) => candidateIdentityOf(c) ?? ""))
    const selectedId = decision.selectedCandidateId === null ? null : String(decision.selectedCandidateId)
    const hit = selectedId === null ? undefined : candidates.find((c) => String(c.candidate_id) === selectedId)
    this.choiceIdentities.push(hit ? candidateIdentityOf(hit) : null)
  }
}

/** 探针缺省求值依赖：`exposeState`（与 log 侧锚点查找**同一路径**，提案 D3）。 */
export function defaultProbeDeps(gameData: GameData): ChainAnchorDeps {
  return { expose: (side, state) => exposeState(side, state), gameData }
}

// ─────────────────────────────────────────────────────────────────────────────
// 单局 rollout
// ─────────────────────────────────────────────────────────────────────────────

export interface RunChainProbeOptions extends ChainProbeSpec {
  timeoutMs?: number
  /** 被探针侧的参照策略工厂（缺省 `new BaselinePolicy()`） */
  createBasePolicy?: () => PolicyLike
  /** 对手侧策略工厂（缺省 = `createBasePolicy`，即两侧同参照） */
  createOpponentPolicy?: () => PolicyLike
}

/**
 * 跑一局链探针续打（种子注入 / IO 装配走 `runPairedContinuation` 同口径）。
 *
 * `diagnostics.missing_state_provider > 0` ⇒ **抛错**（该局结果无效，不能当平局读）。
 */
export async function runChainProbeRollout(
  state: GameState,
  seed: number,
  options: RunChainProbeOptions,
): Promise<ChainProbeRolloutResult> {
  const factory = options.createBasePolicy ?? (() => new BaselinePolicy())
  const opponentFactory = options.createOpponentPolicy ?? factory
  const probe = new ChainProbePolicy(factory(), options)
  const plain = opponentFactory()
  const [policyA, policyB] = options.side === 0 ? [probe, plain] : [plain, probe]
  const winner = await runPairedContinuation(state, seed, policyA, policyB, {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    data: options.gameData,
  })
  if (probe.diagnostics.missing_state_provider > 0) {
    throw new Error(
      `runChainProbeRollout: stateProvider 未装配（${probe.diagnostics.missing_state_provider} 次）—— 探针读数无效，不按平局记。`,
    )
  }
  return {
    winner,
    completedSteps: probe.completedSteps,
    harvest: probe.harvest,
    choiceIdentities: [...probe.choiceIdentities],
    ordinalCandidates: probe.ordinalCandidates.map((c) => [...c]),
    diagnostics: probe.diagnostics,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CI 工具（平滑 batch bootstrap / 配对差分）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 有效 batch 大小：配置值可负担（`rollouts >= 配置`）时用它；否则回落**逐种子** batch=1。
 *
 * 动机：K 小于一个 batch 时 batch bootstrap 退化成一个样本、CI 恒零宽 —— 那会把
 * 「样本太小」读成「读数很确定」。回落是机械的、且随报告落 `ci_batch_size` 与 warning。
 */
export function effectiveBatchSize(rollouts: number, configured: number): number {
  if (!Number.isInteger(configured) || configured <= 0) return 1
  return rollouts >= configured ? configured : 1
}

/**
 * add-α 平滑读数的 seed-batch 百分位 bootstrap CI。
 *
 * 重抽样单位 = batch（与 `bootstrapCi` 同口径），但每个 replicate 都按
 * `(Σs + α) / (Σn + 2α)` 重新平滑 —— 与点估计同式，避免「点估计平滑、CI 不平滑」的口径裂缝。
 */
export function smoothedBatchBootstrapCi(
  indicators: readonly number[],
  batchSize: number,
  alpha: number = DEFAULT_PI_ALPHA,
  options: { iterations?: number; seedKey?: string } = {},
): [number, number] {
  if (indicators.length === 0) return [0, 0]
  const iterations = options.iterations ?? DEFAULT_BOOTSTRAP_ITERATIONS
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new Error(`smoothedBatchBootstrapCi: iterations must be a positive integer, got ${String(iterations)}`)
  }
  const batches = chunkIntoBatches(indicators, batchSize).map((b) => ({
    sum: b.reduce((a, c) => a + c, 0),
    n: b.length,
  }))
  const key = options.seedKey ?? "chain-pi"
  let seed = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    seed ^= key.charCodeAt(i)
    seed = Math.imul(seed, 0x01000193) >>> 0
  }
  const rand = mulberry32(seed)
  const n = batches.length
  const reps = new Array<number>(iterations)
  for (let it = 0; it < iterations; it++) {
    let s = 0
    let tot = 0
    for (let k = 0; k < n; k++) {
      const b = batches[Math.floor(rand() * n)]!
      s += b.sum
      tot += b.n
    }
    reps[it] = (s + alpha) / (tot + 2 * alpha)
  }
  reps.sort((a, b) => a - b)
  return [quantileSorted(reps, 0.025), quantileSorted(reps, 0.975)]
}

/** 逐种子配对差的百分位 bootstrap CI（`pairedBootstrapCi95` 的本地副本口径：不 import dividend 层）。 */
export function pairedDiffCi95(
  diffs: readonly number[],
  options: { iterations?: number; seedKey?: string } = {},
): [number, number] {
  return smoothedBatchBootstrapCi(diffs, 1, 0, options)
}

const mean = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length

// ─────────────────────────────────────────────────────────────────────────────
// π_i（步完成概率；提案 D4）
// ─────────────────────────────────────────────────────────────────────────────

export interface EstimateStepCompletionOptions {
  side: 0 | 1
  step: ChainProbeStepSpec
  /** s_{i−1}（rollout 起点局面） */
  startState: GameState
  /** s_{i−1} 的 round（horizon 起点） */
  startRound: number
  completeWhen?: readonly WhenConditionV1[]
  completionWindow: number
  rollouts: number
  pairedSeedSet: string
  batchSize: number
  bootstrapIterations: number
  alpha?: number
  timeoutMs?: number
  gameData: GameData
  deps?: ChainAnchorDeps
  stateRef?: string
  /** 收割完成态（π_k 用；按语义指纹去重） */
  harvest?: boolean
  createBasePolicy?: () => PolicyLike
}

export interface StepCompletionEstimate {
  step_index: number
  /** add-α 平滑后的 π̂ */
  pi: number
  /** 未平滑完成率（信息不压缩） */
  raw_rate: number
  successes: number
  rollouts: number
  ci95: [number, number]
  ci_half_width: number
  /** 实际使用的 seed-batch 大小（< 配置值 = 回落逐种子） */
  ci_batch_size: number
  per_seed: number[]
  horizon_exceeded: number
  forcing: ForcingSummaryV1
  harvest: GameState[]
  harvest_fingerprints: string[]
  elapsed_ms: number
}

/**
 * π_i：从 `startState` 起 π_ref 续打 K 局，测「horizon 内 milestone_i 成立」的比例
 * （add-α 平滑 + seed-batch bootstrap CI）。
 *
 * 种子派生 / batch / bootstrap 走 `estimatePotential`（同 `pairedSeedSet` ⇒ 与 necessity
 * 两臂、holistic、V_payoff **同种子配对**）。
 */
export async function estimateStepCompletion(
  options: EstimateStepCompletionOptions,
): Promise<StepCompletionEstimate> {
  const started = Date.now()
  const rollouts = options.rollouts
  if (!Number.isInteger(rollouts) || rollouts <= 0) {
    throw new Error(`estimateStepCompletion: rollouts must be a positive integer, got ${String(rollouts)}`)
  }
  const alpha = options.alpha ?? DEFAULT_PI_ALPHA
  const forcing = emptyForcingSummary()
  const indicators: number[] = []
  const harvest: GameState[] = []
  const harvestFingerprints = new Set<string>()
  let horizonExceeded = 0
  await estimatePotential(options.startState, {
    perspective: options.side,
    rollouts,
    pairedSeedSet: options.pairedSeedSet,
    batchSize: options.batchSize,
    bootstrapIterations: options.bootstrapIterations,
    refPolicyId: DEFAULT_REF_POLICY_ID,
    stateRef: options.stateRef ?? "chain#0",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    data: options.gameData,
    refPolicy: NOOP_POLICY,
    rolloutRunner: async (s, seed) => {
      const result = await runChainProbeRollout(s, seed, {
        side: options.side,
        steps: [options.step],
        completeWhen: options.completeWhen,
        completionWindow: options.completionWindow,
        startRound: options.startRound,
        gameData: options.gameData,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        deps: options.deps,
        createBasePolicy: options.createBasePolicy,
      })
      indicators.push(result.completedSteps.includes(options.step.step_index) ? 1 : 0)
      horizonExceeded += result.diagnostics.horizon_exceeded
      mergeForcingSummary(forcing, result.diagnostics.forcing)
      if (options.harvest === true && result.harvest !== null) {
        const fp = semanticStateFingerprint(result.harvest)
        if (!harvestFingerprints.has(fp)) {
          harvestFingerprints.add(fp)
          harvest.push(result.harvest)
        }
      }
      return result.winner
    },
  })
  if (indicators.length !== rollouts) {
    throw new Error(
      `estimateStepCompletion: rollout 数与 K 不符（${indicators.length} ≠ ${rollouts}）——配对种子表被破坏`,
    )
  }
  const successes = indicators.reduce((a, b) => a + b, 0)
  const ciBatch = effectiveBatchSize(rollouts, options.batchSize)
  const ci95 = smoothedBatchBootstrapCi(indicators, ciBatch, alpha, {
    iterations: options.bootstrapIterations,
    seedKey: `${options.pairedSeedSet}:${options.step.identity}:${rollouts}`,
  })
  return {
    step_index: options.step.step_index,
    pi: smoothPi(successes, rollouts, alpha),
    raw_rate: successes / rollouts,
    successes,
    rollouts,
    ci95,
    ci_half_width: (ci95[1] - ci95[0]) / 2,
    ci_batch_size: ciBatch,
    per_seed: indicators,
    horizon_exceeded: horizonExceeded,
    forcing,
    harvest,
    harvest_fingerprints: [...harvestFingerprints],
    elapsed_ms: Date.now() - started,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// holistic（链一致性机检的分子；提案 D7）
// ─────────────────────────────────────────────────────────────────────────────

export interface EstimateHolisticOptions {
  side: 0 | 1
  steps: readonly ChainProbeStepSpec[]
  startState: GameState
  startRound: number
  completeWhen?: readonly WhenConditionV1[]
  completionWindow: number
  rollouts: number
  pairedSeedSet: string
  batchSize: number
  bootstrapIterations: number
  alpha?: number
  timeoutMs?: number
  gameData: GameData
  deps?: ChainAnchorDeps
  stateRef?: string
  createBasePolicy?: () => PolicyLike
}

export interface HolisticEstimate {
  /** 全链在 horizon 内走完的比例（未平滑；平滑值另给） */
  completion_rate: number
  pi_smoothed: number
  successes: number
  rollouts: number
  ci95: [number, number]
  ci_batch_size: number
  per_seed: number[]
  forcing: ForcingSummaryV1
  elapsed_ms: number
}

/** 从 s₀ 起 K 局配对 rollout，直接测全链完成率 P̂_chain（holistic）。 */
export async function estimateHolistic(options: EstimateHolisticOptions): Promise<HolisticEstimate> {
  const started = Date.now()
  const alpha = options.alpha ?? DEFAULT_PI_ALPHA
  const forcing = emptyForcingSummary()
  const indicators: number[] = []
  await estimatePotential(options.startState, {
    perspective: options.side,
    rollouts: options.rollouts,
    pairedSeedSet: options.pairedSeedSet,
    batchSize: options.batchSize,
    bootstrapIterations: options.bootstrapIterations,
    refPolicyId: DEFAULT_REF_POLICY_ID,
    stateRef: options.stateRef ?? "chain#holistic",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    data: options.gameData,
    refPolicy: NOOP_POLICY,
    rolloutRunner: async (s, seed) => {
      const result = await runChainProbeRollout(s, seed, {
        side: options.side,
        steps: options.steps,
        completeWhen: options.completeWhen,
        completionWindow: options.completionWindow,
        startRound: options.startRound,
        gameData: options.gameData,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        deps: options.deps,
        createBasePolicy: options.createBasePolicy,
      })
      indicators.push(result.completedSteps.length === options.steps.length ? 1 : 0)
      mergeForcingSummary(forcing, result.diagnostics.forcing)
      return result.winner
    },
  })
  const successes = indicators.reduce((a, b) => a + b, 0)
  const ciBatch = effectiveBatchSize(options.rollouts, options.batchSize)
  return {
    completion_rate: rateOf(successes, options.rollouts),
    pi_smoothed: smoothPi(successes, options.rollouts, alpha),
    successes,
    rollouts: options.rollouts,
    ci95: smoothedBatchBootstrapCi(indicators, ciBatch, alpha, {
      iterations: options.bootstrapIterations,
      seedKey: `${options.pairedSeedSet}:holistic:${options.rollouts}`,
    }),
    ci_batch_size: ciBatch,
    per_seed: indicators,
    forcing,
    elapsed_ms: Date.now() - started,
  }
}

const rateOf = (successes: number, rollouts: number): number =>
  rollouts === 0 ? 0 : successes / rollouts

// ─────────────────────────────────────────────────────────────────────────────
// 两臂（necessity 与 Sub 共用的 rollout 执行器）
// ─────────────────────────────────────────────────────────────────────────────

interface ArmRunOptions {
  side: 0 | 1
  /** 观测序列（necessity 两臂传「剩余链」= 第 i 步起） */
  steps: readonly ChainProbeStepSpec[]
  /** 步级读数的目标步 */
  targetStepIndex: number
  startState: GameState
  startRound: number
  completeWhen?: readonly WhenConditionV1[]
  completionWindow: number
  rollouts: number
  pairedSeedSet: string
  /** CI 的 seed-batch 大小（缺省 1 = 逐种子 batch；K′ 小于配置 batch 时 batch 会退化） */
  batchSize: number
  timeoutMs: number
  gameData: GameData
  deps?: ChainAnchorDeps
  force?: { identity: string; atOrdinal: number } | null
  createBasePolicy?: () => PolicyLike
  harvest?: boolean
}

interface ArmRunResult {
  /** 逐种子：全链（剩余链）完成指标 */
  perSeedChain: number[]
  /** 逐种子：目标步完成指标 */
  perSeedStep: number[]
  /** 逐种子：ordinal 0 处 π_ref 的选中身份 */
  refPicks: Array<string | null>
  forcing: ForcingSummaryV1
  horizonExceeded: number
  harvest: GameState[]
  elapsed_ms: number
}

/**
 * 跑一臂（K′ 局同种子配对）：`estimatePotential` 只用来做种子派生 / 逐局循环，
 * 读数一律取自探针（全链完成 / 目标步完成 / ordinal 0 的 π_ref 同选身份）。
 */
async function runChainArm(options: ArmRunOptions): Promise<ArmRunResult> {
  const started = Date.now()
  const perSeedChain: number[] = []
  const perSeedStep: number[] = []
  const refPicks: Array<string | null> = []
  const harvest: GameState[] = []
  const seen = new Set<string>()
  const forcing = emptyForcingSummary()
  let horizonExceeded = 0
  await estimatePotential(options.startState, {
    perspective: options.side,
    rollouts: options.rollouts,
    pairedSeedSet: options.pairedSeedSet,
    batchSize: Math.max(1, options.batchSize),
    bootstrapIterations: 1,
    refPolicyId: DEFAULT_REF_POLICY_ID,
    timeoutMs: options.timeoutMs,
    data: options.gameData,
    refPolicy: NOOP_POLICY,
    rolloutRunner: async (s, seed) => {
      const result = await runChainProbeRollout(s, seed, {
        side: options.side,
        steps: options.steps,
        completeWhen: options.completeWhen,
        completionWindow: options.completionWindow,
        startRound: options.startRound,
        gameData: options.gameData,
        timeoutMs: options.timeoutMs,
        deps: options.deps,
        force: options.force ?? null,
        createBasePolicy: options.createBasePolicy,
      })
      perSeedChain.push(result.completedSteps.length === options.steps.length ? 1 : 0)
      perSeedStep.push(result.completedSteps.includes(options.targetStepIndex) ? 1 : 0)
      refPicks.push(result.choiceIdentities[0] ?? null)
      horizonExceeded += result.diagnostics.horizon_exceeded
      mergeForcingSummary(forcing, result.diagnostics.forcing)
      if (options.harvest === true && result.harvest !== null) {
        const fp = semanticStateFingerprint(result.harvest)
        if (!seen.has(fp)) {
          seen.add(fp)
          harvest.push(result.harvest)
        }
      }
      return result.winner
    },
  })
  return {
    perSeedChain,
    perSeedStep,
    refPicks,
    forcing,
    horizonExceeded,
    harvest,
    elapsed_ms: Date.now() - started,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// necessity（提案 D5；spec §2.5）
// ─────────────────────────────────────────────────────────────────────────────

export interface ChainDecisionPointRef {
  entry_index: number
  round: number
  /** 决策点局面（rollout 起点；ordinal 0 = 该决策点） */
  state: GameState
  /** 合法候选的身份表（`candidateIdentityOf`；不可分辨 = null） */
  candidate_identities: Array<string | null>
}

export interface EstimateNecessityOptions {
  side: 0 | 1
  step: ChainProbeStepSpec
  /** 链的剩余步（第 i 步起）；链完成率读数 = 剩余链在 horizon 内走完 */
  remainingSteps: readonly ChainProbeStepSpec[]
  decisionPoint: ChainDecisionPointRef
  completeWhen?: readonly WhenConditionV1[]
  completionWindow: number
  /** K′（两臂各 K′ 局；同种子配对） */
  rollouts: number
  pairedSeedSet: string
  bootstrapIterations: number
  /** 两臂 CI 的 seed-batch 大小（缺省 1 = 逐种子；K′ = 4 这类小样本别用大 batch） */
  batchSize?: number
  timeoutMs?: number
  gameData: GameData
  deps?: ChainAnchorDeps
  createBasePolicy?: () => PolicyLike
  /** A 臂同时收割完成态（供 V_payoff 复用；缺省 false） */
  harvest?: boolean
}

export interface NecessityEstimate {
  step_index: number
  /** Arm A：单步强制 c_i（ordinal 0）+ π_ref 续打 ⇒ 链完成率 */
  p_a: number
  p_a_ci95: [number, number]
  /** Arm A 的**步级**完成率（同一 rollout 的副产品，信息不压缩） */
  p_a_step: number
  /** Arm B：π_ref 自然选择 ⇒ 链完成率 */
  p_b: number
  p_b_ci95: [number, number]
  p_b_step: number
  /** 主读数（spec 字面式）：`1 − P_B` */
  necessity: number
  necessity_ci95: [number, number]
  necessity_step: number
  /** 配对差分 `P_A − P_B`（逐种子）与 95% CI */
  paired_diff: number
  paired_diff_ci95: [number, number]
  /** Arm B 里 π_ref 的 ordinal 0 选择命中 c_i 身份的比率（防 zero_perturbation 同型误读） */
  ref_pick_rate: number
  ref_picks: Array<string | null>
  arm_a_forcing: ForcingSummaryV1
  arm_b_forcing: ForcingSummaryV1
  forcing_complete: boolean
  horizon_exceeded: number
  harvest: GameState[]
  elapsed_ms: number
}

/**
 * necessity 两臂（K′ 局同种子配对）：
 * - Arm A：单步强制 `c_i`（ordinal 0，W3.2 实测唯一稳定落点）⇒ P_A = P(完成 | do c_i)；
 * - Arm B：π_ref 自然选择 ⇒ P_B = P(完成 | π_ref 选择) + `ref_pick_rate`。
 *
 * 完成 = **剩余链在 horizon 内走完**（spec §2.5 字面式）；步级读数同局副产品。
 */
export async function estimateNecessity(options: EstimateNecessityOptions): Promise<NecessityEstimate> {
  const started = Date.now()
  const shared = {
    side: options.side,
    steps: options.remainingSteps,
    targetStepIndex: options.step.step_index,
    startState: options.decisionPoint.state,
    startRound: options.decisionPoint.round,
    completeWhen: options.completeWhen,
    completionWindow: options.completionWindow,
    rollouts: options.rollouts,
    pairedSeedSet: options.pairedSeedSet,
    batchSize: options.batchSize ?? 1,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    gameData: options.gameData,
    deps: options.deps,
    createBasePolicy: options.createBasePolicy,
  }
  const armA = await runChainArm({
    ...shared,
    force: { identity: options.step.identity, atOrdinal: 0 },
    harvest: options.harvest === true,
  })
  const armB = await runChainArm({ ...shared, force: null })
  const p_a = mean(armA.perSeedChain)
  const p_b = mean(armB.perSeedChain)
  const p_a_step = mean(armA.perSeedStep)
  const p_b_step = mean(armB.perSeedStep)
  const perSeedDiff = armA.perSeedChain.map((v, i) => v - (armB.perSeedChain[i] ?? 0))
  const refPickRate = armB.refPicks.filter((id) => id === options.step.identity).length / Math.max(1, armB.refPicks.length)
  const armBatch = effectiveBatchSize(options.rollouts, options.batchSize ?? 1)
  const ciA = smoothedBatchBootstrapCi(armA.perSeedChain, armBatch, 0, {
    iterations: options.bootstrapIterations,
    seedKey: `${options.pairedSeedSet}:${options.step.identity}:armA`,
  })
  const ciB = smoothedBatchBootstrapCi(armB.perSeedChain, armBatch, 0, {
    iterations: options.bootstrapIterations,
    seedKey: `${options.pairedSeedSet}:${options.step.identity}:armB`,
  })
  return {
    step_index: options.step.step_index,
    p_a,
    p_a_ci95: ciA,
    p_a_step,
    p_b,
    p_b_ci95: ciB,
    p_b_step,
    necessity: 1 - p_b,
    necessity_ci95: [1 - ciB[1], 1 - ciB[0]],
    necessity_step: 1 - p_b_step,
    paired_diff: mean(perSeedDiff),
    paired_diff_ci95: pairedDiffCi95(perSeedDiff, {
      iterations: options.bootstrapIterations,
      seedKey: `${options.pairedSeedSet}:${options.step.identity}:pair`,
    }),
    ref_pick_rate: refPickRate,
    ref_picks: armB.refPicks,
    arm_a_forcing: armA.forcing,
    arm_b_forcing: armB.forcing,
    forcing_complete: armA.forcing.applied === armA.forcing.total && armA.forcing.total > 0,
    horizon_exceeded: armA.horizonExceeded + armB.horizonExceeded,
    harvest: armA.harvest,
    elapsed_ms: Date.now() - started,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub(c_i) / irreplaceability（提案 D5；spec §2.5）
// ─────────────────────────────────────────────────────────────────────────────

export interface SubstituteCandidateInput {
  /** 候选身份（`candidateIdentityOf`）；null = 不可分辨（如 switchActive 候选侧无 defId） */
  identity: string | null
}

export interface EstimateSubstitutesOptions {
  side: 0 | 1
  step: ChainProbeStepSpec
  remainingSteps: readonly ChainProbeStepSpec[]
  decisionPoint: ChainDecisionPointRef
  completeWhen?: readonly WhenConditionV1[]
  completionWindow: number
  /** K′（每候选 K′ 局） */
  rollouts: number
  pairedSeedSet: string
  bootstrapIterations: number
  /** 逐候选臂的 CI batch（缺省 1 = 逐种子） */
  batchSize?: number
  timeoutMs?: number
  gameData: GameData
  deps?: ChainAnchorDeps
  createBasePolicy?: () => PolicyLike
  /** τ_sub（缺省 = A 臂 95% CI 下界；由调用方传入 ⇒ 单一来源，见 CLI） */
  tauSub: number
  /** τ_sub 的来源说明（进报告，不猜） */
  tauSubSource: string
}

export interface SubstituteEstimate {
  step_index: number
  substitutes: number
  keeps: string[]
  rates: Array<{ identity: string; rate: number; rollouts: number; forcing_applied: number }>
  /** 未评估的候选（不可分辨 / 等于 c_i）——**不猜**，逐条进 misses */
  misses: Record<string, number>
  skipped_candidates: string[]
  tau_sub: number
  tau_sub_source: string
  candidates_total: number
  candidates_resolved: number
  elapsed_ms: number
}

/**
 * Sub(c_i)：同一决策点逐候选 `a ≠ c_i` 单步强制（ordinal 0）+ π_ref 续打 K′ 局，
 * 剩余链完成率 ≥ τ_sub 计为「保持链存活」。
 *
 * - 不可分辨候选（identity = null）**跳过**并进 `misses.ambiguous`（不猜）；
 * - 与 c_i 同身份的候选（同 defId 的多张同类候选）跳过并记 `same_identity`；
 * - `irreplaceability = 1 − |Sub| / |candidates_resolved|` 由调用方按同一口径算
 *   （分母 = 身份可解析的候选数；不可分辨候选不进分母也不当替代，逐条落账）。
 */
export async function estimateSubstitutes(
  options: EstimateSubstitutesOptions,
): Promise<SubstituteEstimate> {
  const started = Date.now()
  const misses: Record<string, number> = {}
  const bump = (reason: string) => {
    misses[reason] = (misses[reason] ?? 0) + 1
  }
  const keeps: string[] = []
  const rates: SubstituteEstimate["rates"] = []
  const skipped: string[] = []
  const target = options.step.identity
  for (const candidate of options.decisionPoint.candidate_identities) {
    if (candidate === null) {
      bump("ambiguous")
      skipped.push("(unresolved)")
      continue
    }
    if (candidate === target) {
      bump("same_identity")
      skipped.push(candidate)
      continue
    }
    if (rates.some((r) => r.identity === candidate)) {
      bump("duplicate_identity")
      continue
    }
    const arm = await runChainArm({
      side: options.side,
      steps: options.remainingSteps,
      targetStepIndex: options.step.step_index,
      startState: options.decisionPoint.state,
      startRound: options.decisionPoint.round,
      completeWhen: options.completeWhen,
      completionWindow: options.completionWindow,
      rollouts: options.rollouts,
      pairedSeedSet: options.pairedSeedSet,
      batchSize: options.batchSize ?? 1,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      gameData: options.gameData,
      deps: options.deps,
      force: { identity: candidate, atOrdinal: 0 },
      createBasePolicy: options.createBasePolicy,
    })
    const rate = mean(arm.perSeedChain)
    rates.push({
      identity: candidate,
      rate,
      rollouts: options.rollouts,
      forcing_applied: arm.forcing.applied,
    })
    if (rate >= options.tauSub) keeps.push(candidate)
  }
  const resolved = options.decisionPoint.candidate_identities.filter((c) => c !== null).length
  return {
    step_index: options.step.step_index,
    substitutes: keeps.length,
    keeps,
    rates,
    misses,
    skipped_candidates: skipped,
    tau_sub: options.tauSub,
    tau_sub_source: options.tauSubSource,
    candidates_total: options.decisionPoint.candidate_identities.length,
    candidates_resolved: resolved,
    elapsed_ms: Date.now() - started,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// V_payoff（提案 D6；spec §2.3 的 × V_payoff 项）
// ─────────────────────────────────────────────────────────────────────────────

export interface EstimatePayoffOptions {
  /** 完成态样本（π_k 探针收割；已按语义指纹去重） */
  samples: readonly GameState[]
  /** s₀（链锚定起点局面） */
  startState: GameState
  perspective: 0 | 1
  pairedSeedSet: string
  batchSize: number
  bootstrapIterations: number
  /** 自适应 K 起点（= CLI 的 --rollouts） */
  rollouts: number
  /** 自适应 K 上限（缺省 = max(rollouts, 16)） */
  maxRollouts?: number
  tau?: number
  timeoutMs?: number
  gameData: GameData
  stateRef?: string
}

export interface PayoffEstimate {
  v_payoff: number | null
  ci95: [number, number] | null
  phi_complete_mean: number | null
  phi_start: number | null
  /** s₀ 那一次自适应估计实际用掉的 rollout 数（诚实计账用） */
  start_rollouts: number
  samples: number
  per_sample: Array<{ index: number; win_rate: number; ci95: [number, number]; rollouts: number; scores: number[] }>
  na_reason: string | null
  elapsed_ms: number
}

/**
 * V_payoff = Φ(完成态) − Φ(s₀)（同种子配对差分）。
 *
 * - 完成态样本 = 0（链在 π_ref 下不可达）⇒ `v_payoff = null` + `chain_unreachable`，
 *   **不伪造成 0**（提案 D6/D8）；
 * - 每个样本与 s₀ 都用 `estimatePotentialAdaptive`（自适 K；W1.2），全部走同一
 *   `pairedSeedSet` ⇒ 逐种子差分的配对语义成立；样本间 K 可能不同，差分按**共同前缀**
 *   长度截断（同一 seed set 的前缀仍是配对种子）。
 */
export async function estimatePayoff(options: EstimatePayoffOptions): Promise<PayoffEstimate> {
  const started = Date.now()
  if (options.samples.length === 0) {
    return {
      v_payoff: null,
      ci95: null,
      phi_complete_mean: null,
      phi_start: null,
      start_rollouts: 0,
      samples: 0,
      per_sample: [],
      na_reason: "chain_unreachable",
      elapsed_ms: Date.now() - started,
    }
  }
  const adaptiveBase = {
    perspective: options.perspective,
    pairedSeedSet: options.pairedSeedSet,
    batchSize: options.batchSize,
    bootstrapIterations: options.bootstrapIterations,
    minRollouts: options.rollouts,
    maxRollouts: options.maxRollouts ?? Math.max(options.rollouts, 16),
    tau: options.tau,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    data: options.gameData,
    refPolicyId: DEFAULT_REF_POLICY_ID,
    stateRef: options.stateRef ?? "chain#payoff",
  }
  const startEstimate = await estimatePotentialAdaptive(options.startState, adaptiveBase)
  const perSample: PayoffEstimate["per_sample"] = []
  const sampleScores: number[][] = []
  for (let i = 0; i < options.samples.length; i++) {
    const est = await estimatePotentialAdaptive(options.samples[i]!, adaptiveBase)
    perSample.push({
      index: i,
      win_rate: est.estimate.win_rate,
      ci95: est.estimate.ci95,
      rollouts: est.estimate.rollouts,
      scores: est.scores,
    })
    sampleScores.push(est.scores)
  }
  const phiStart = startEstimate.estimate.win_rate
  const phiComplete = mean(perSample.map((s) => s.win_rate))
  // 逐种子配对差分：先按样本平均（保持配对结构），再对共同前缀做 bootstrap。
  const commonLength = Math.min(startEstimate.scores.length, ...sampleScores.map((s) => s.length))
  const perSeedDiff: number[] = []
  for (let j = 0; j < commonLength; j++) {
    const sampleMean = mean(sampleScores.map((s) => s[j]!))
    perSeedDiff.push(sampleMean - (startEstimate.scores[j] ?? 0))
  }
  const ci95 =
    perSeedDiff.length > 0
      ? pairedDiffCi95(perSeedDiff, {
          iterations: options.bootstrapIterations,
          seedKey: `${options.pairedSeedSet}:payoff:${options.samples.length}`,
        })
      : null
  return {
    v_payoff: phiComplete - phiStart,
    ci95,
    phi_complete_mean: phiComplete,
    phi_start: phiStart,
    start_rollouts: startEstimate.estimate.rollouts,
    samples: options.samples.length,
    per_sample: perSample,
    na_reason: null,
    elapsed_ms: Date.now() - started,
  }
}
