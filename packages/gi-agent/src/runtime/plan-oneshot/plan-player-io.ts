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
 * PlanPlayerIO — 执行 GamePlanV1 / GamePlanV2 的 PlayerIO（设计文档 §3/§4）。
 *
 * - 只读 notify() 送达的本玩家视角 state，绝不触碰上帝视角 GameState
 *   （不实现 attachGameContext）；
 * - 规则链语义：命中阶段（首个 when 全真的 phase）的 rules 前置到全局
 *   rules 之前，各自按 priority 升序；首条 when 全真且 then 命中 ≥1 合法
 *   候选的规则胜出；多候选按 preview 伤害降序、原 index 升序 tie-break；
 *   **例外（2026-09-29）**：`then.action_case === "elementalTuning"` 且带
 *   `discard.prefer` 时，同规则多候选按**弃牌名次**升序（名次小者先被弃；见
 *   action-match.ts 的 candidateTieBreakScore），preview 伤害对调和恒 0 ⇒ 不冲突；
 *   `discard` 的硬过滤见 candidateMatchesSpec / TuningDiscardSpecV1；
 * - 两层组合模式（D1=A，options.single 设置时）：执行链 = Single 层整体前置
 *   + General 层（options.plan），层内维持上述构造与排序；每层独立判定命中
 *   phase；matchedRule/thenMiss 键带层前缀（rule-key.ts）。D2（2026-10-26 修订）：
 *   opening 三节（chooseActive / mulligan / reroll）与 selectCard 按**同一层主序**
 *   逐层下探（Single 未命中才落 General，命中条目记该层），fallback 取**末层**的
 *   `fallback.policy`（组合模式 = General，general-only = General，旧单树 = 唯一
 *   计划）——Single 的 fallback 不再遮蔽它；options.layered（portfolio 批跑恒开）使
 *   无 single 的 general-only 路由同样全程带 layer="general" 标注（D6 跨组可归并）；
 *   两者皆无时一切行为与旧单树模式逐字节一致；
 * - GamePlanV2 intent 层（2026-09-15 P1，设计 §4.1/§4.2）：每个决策点先按 A–C 步
 *   推进各层的意图状态机（唯一实现在 intent-machine.ts，与 plan-replay 共用），再按
 *   D 步把该层当前意图的局部规则链**整体前置**到该层 floor 链之前（local-first，D-2）；
 *   动作实际被消费时按 E 步递增 per-entry 计数（与 actionsTakenThisTurn 同址）；
 *   `intents` 省略/为 `[]` ⇒ 整条通路 no-op，行为与 V1 逐步等价（验收 ①）；
 * - 全部未命中 → fallback.policy；任何内部异常 → 兜底 + trace note，
 *   绝不向引擎抛错；
 * - 每个 rpc 决策点写一条 PlanTraceEntry。
 */

import { deriveGameSeeds, exposeState, type GameData, type PlayerIO } from "@gi-tcg/core"
import {
  ActionValidity,
  PbDiceType,
  PbEntityArea,
  PbEntityType,
  PbModifyDirection,
  PbMoveEntityReason,
  PbPhaseType,
  PbRemoveEntityReason,
  createRpcResponse,
  type Notification,
  type RpcRequest,
  type RpcResponse,
  type DiceType,
} from "@gi-tcg/typings"
import { BaselinePolicy } from "../policy/baseline-policy.js"
import type { PolicyLike } from "../io/policy-player-io.js"
import { buildPolicyTurnDigest } from "../policy/candidate-semantics.js"
import type { DecisionRuleV1, PlanValueEntryV1, PlanValuesV1, ThenFallbackOptionV1 } from "./game-plan-v1.js"
import type { AfterExhaustedV2, AnyGamePlanV1V2, PlanIntentV2, ScriptPolicyV2, ScriptStepV2 } from "./game-plan-v2.js"
import {
  evaluateWhenAll,
  evaluateWhenAny,
  planStateSignature,
  roundFirstMoverSnapshotOf,
  ROUND_FIRST_MOVER_UNSEEN,
  type CandPredicateReads,
  type PlanFieldContext,
  type PbViewState,
  type SkillTypeName,
  DICE_TYPE_BY_ELEMENT,
  ELEMENT_NAMES,
  elementOfCharacterDefId,
} from "./fields.js"
import {
  buildSkillTypeIndex,
  candidateMatchesSpec,
  candidateTieBreakBreakdown,
  candidateTieBreakScore,
  classifyThenMissKind,
  handCardDefIdOf,
  isEffectlessCandidate,
  previewKillsOpponent,
  summarizeAction,
  thenMissSubsetOf,
  type RpcAction,
  type ActionMatchContext,
} from "./action-match.js"
import { PlanTraceCollector, sigHashOf, isOppRevealedPlay, diceTypeNameOf, sameDefIdMultiset, type PlanTraceFile, type PlanTraceMeta, type PlanTraceEntry, type InfoFlowItem, type InfoFlowArea, type DecisionView, type TacticalGuardTrace, type TacticalSolverTrace, type IntentPolicyTrace } from "./trace.js"
import type { ChanceEventSpec, ChanceNodeV1 } from "./chance-node.js"
import {
  executeChance,
  firstChanceNodeOf,
  resolveActualChanceBranch,
  type ChanceExecutionReading,
  type ChanceTraceRecord,
} from "./chance-executor.js"
import type { DrawModelInput } from "./chance-models.js"
import { formatRuleKey, type RuleLayer } from "./rule-key.js"
import { attributionOfOrdered, combinedChain, type ChainLayerSpec, type ChainScopedRule } from "./rule-chain.js"
import {
  afterExhaustedModeOf,
  buildIntentIndex,
  emptyIntentSlot,
  noteActionConsumed,
  noteScriptExhausted,
  resetIntentSlot,
  resolveScriptSteps,
  stepIntent,
  type IntentExecutionPolicy,
  type IntentIndex,
  type IntentSlotState,
  type ScriptEventBody,
  type ScriptStepRef,
} from "./intent-machine.js"
import { loadSkillDamageMap, resolveThreatField } from "./threat.js"
import { compactEstimateSnapshot, OpponentEstimateTracker, type OpponentEstimateSnapshot } from "./opp-estimate.js"
// 路线 A P0：门控搜索（触发判据纯函数在 search-gate.ts；叶值在 mcts/heuristic-leaf.ts）
import { resolveSearchGateConfig, shouldTriggerSearch, type ResolvedSearchGateConfig, type SearchGateConfig } from "./search-gate.js"
// 剩余回合资源规划器（spend-planner P2）：触发判据纯函数在 spend-gate.ts，确定性内核在 spend-planner.ts
import { resolveSpendGateConfig, shouldTriggerSpend, type ResolvedSpendGateConfig, type SpendGateConfig } from "./spend-gate.js"
import { demandOf, effectiveDamage, planSpend, type SpendCandidate, type SpendInput, type SpendPlan } from "./spend-planner.js"
import { ismctsSearch } from "../../mcts/ismcts.js"
import { hpLeaf } from "../../mcts/heuristic-leaf.js"
import type { GameState } from "@gi-tcg/core"
import {
  PLAN_BOUNDARY_SNAPSHOTS_SCHEMA,
  serializeBoundaryRuntimeState,
  type PlanBoundaryLayerSnapshot,
  type PlanBoundaryOwnHandObservation,
  type PlanBoundarySliceAt,
  type PlanBoundarySnapshotEntry,
  type PlanBoundarySnapshotsFile,
} from "./boundary-snapshots.js"
import { diceToReroll, peekRerollIntent } from "./tactical-reroll.js"
import { resolveHandPolicy } from "./tactical-hand-policy.js"
import { tacticalFacts } from "./tactical-field-context.js"
import { cachedEndPhaseSnapshot, planNeedsEndPhase, type EndPhaseEngineSnapshot } from "./end-phase-engine.js"
import { guardCardDefId, isGuardedPlay, isImmediateDiceProducerPlay, spendsGeneratedDie, evaluateCardGuard } from "./tactical-card-guard.js"
import { diceProbeAfterDetailed, diceProbeAfterRelaxed } from "./tactical-dice-slate.js"
import { DEFAULT_LOCAL_SEARCH_PER_GAME, runLocalSearch, type LocalSearchActionCandidate, type LocalSearchTrace } from "./local-search.js"
import type { LocalSearchV1 } from "./game-plan-v1.js"
import { previewLethal } from "./tactical-preview-lethal.js"
import { openTrustedEndPhaseClone, ownSlateOf } from "./tactical-public-engine.js"
import { settleCertifiedCloneEndPhase } from "./end-phase-settlement.js"
import { openCandidateActionClone, proofPaths, proofRpcMatch, sameProofAction } from "./tactical-proof-rpc.js"
import { computeForcedLoss, computeTacticalLethalDetailed, tacticalBudgetOf, type LockedCard, type TacticalTraceStep } from "./turn-solver.js"
import { resolveTurnSolverOptions, type TurnSolverOptions } from "./evolution/turn-solver-config.js"
import { createIntentExprSnapshot } from "./expression/v2-context.js"
import type { PlanExprLayerKey } from "./expression/types.js"

export interface PlanPlayerIOOptions {
  side: 0 | 1
  /** General 计划（两层组合模式）或旧单树模式的唯一计划（V1 或 V2） */
  plan: AnyGamePlanV1V2
  /**
   * 两层组合模式的 Single 层（batch-runner 按对手 deckCode 路由命中后注入）：
   * 规则链整体前置（D1=A）；opening 三节与 selectCard 也按同一层主序求值（本层未命中
   * 才下探 General），fallback 归末层（本选项是 General 层，见类头注的 D2）；
   * trace 条目带 layer="single" / layerLabel=label 标注
   */
  single?: { plan: AnyGamePlanV1V2; label: string; mode?: "overlay" | "independent" }
  /**
   * 层化键模式（任务 0 口径修正）：portfolio 批跑恒开启——即便路由未命中
   * single（general-only），所有条目也带 layer="general" 标注、汇总键带
   * `general:` 前缀，保证同一条 general 规则在各对手组的 D6 跨组计数可归并。
   * 纯旧单树模式（无 portfolio）保持缺省（键无前缀、逐字节不变）；
   * single 在场时本标志冗余（组合链本就全程带层）。
   */
  layered?: boolean
  gameData: GameData
  /** fallback.policy === "baseline" 时注入；缺省则内部 new BaselinePolicy() */
  fallbackBaselinePolicy?: PolicyLike
  /**
   * 对手本局实际牌表（defId → 携带张数，赛前明牌信息）；
   * 缺省时 opp.hand.hasCardP.* 条件恒 undefined
   */
  opponentDeckCards?: ReadonlyMap<number, number>
  trace: PlanTraceMeta
  /**
   * trace 签名模式（默认 "full"）：full = 条目内嵌整份 stateSignature（既有行为，
   * 逐字节不变）；lean = 条目省略整份签名、改带 16 hex 短哈希（sigHash，trace.ts
   * sigHashOf），消费侧经 sig-backfill.ts 从同局 game_state_log.json 反查回填。
   * 锦标赛产物瘦身开关（impl-spec-1 件 1）；缺省路径零变化。
   */
  traceSignatures?: "full" | "lean"
  /**
   * 路线 A（门控搜索）P0（2026-09-30，设计文档 `docs/plans/2026-09-30-route-a-gated-search.md`）：
   * 在**高风险决策点**调引擎精确 ISMCTS 并让搜索结果接管该点。
   * **缺省不传 = 完全关闭**（执行期一个字节都不多写、trace 逐字节不变）。
   *
   * 生效前提：调用方（SandboxRunner）经 `attachGameContext` 注入了内部 `GameState` 通道
   * （`SandboxRunner.runOne` 的 duck-type 装配，零调用点改动）；没有通道时本开关
   * **静默降级**（树照常决策 + trace note `search:…:skipped (no internal GameState…)`）。
   */
  searchGate?: SearchGateConfig
  /**
   * 门控搜索的**派生**基础种子（`deriveGameSeeds(rawSeed).seeds.search`）。
   *
   * 旧实现读 `GameState.iterators.random`（骰流当前值）当搜索种子，搜索与对局随机
   * 共用同一状态；现在搜索走独立 `search` 域。batch-runner 显式传入派生值；
   * 未传时回退到 `trace.seed` 的 `search` 域派生（仍不读骰流）。显式
   * `searchGate.seed` 优先于本字段。
   */
  searchSeed?: number
  /**
   * 剩余回合资源规划器（spend-planner）P2（2026-10-03，设计文档
   * `docs/plans/2026-10-03-spend-planner.md` §3.1/§5/§6）：**确定性的**剩余回合资源规划器，
   * 只在"树/兜底选了零值收尾动作（`declareEnd` / 无理由调和）而本拍另有**正值可付**动作"
   * 的窄决策点上接管这一拍的花费。**缺省不传 = 完全关闭**（执行期一个字节都不多写、
   * trace 逐字节不变）。
   *
   * 与 `searchGate` 的优先级（§5.1）：**spend 先接管；规划器弃权时才轮到 search**——
   * 有证明的改写（目标函数能证明树的选择是本拍 0 值）优先于无证明的改写（ISMCTS）。
   * 本规划器不依赖内部 `GameState` 通道（只读暴露视图），故无需 `attachGameContext`。
   */
  spendGate?: SpendGateConfig
  turnSolver?: TurnSolverOptions
  /** Opt-in zero-omniscience relaxed heuristic guard for immediate dice-producer plays (330002 / woven resonance). */
  relaxedDiceGuard?: boolean
  /**
   * 边界快照 sidecar（`plan_boundary_snapshots.json`，**缺省 false = 完全关闭**）：
   * true 时在 `notify()` 的 `round-end`（回合切换清零前）与 `round-action-start`（清零后）
   * 仅记录玩家视角签名、运行期状态与 V2 瞬时意图快照，不改变任何决策、trace 或状态机。
   */
  captureBoundarySnapshots?: boolean
  /**
   * 意图执行策略（Wave 2 零模型费用三臂实验；**缺省 `"default"` = 原链逐字节不变**）。
   *
   * - `"default"`：现行 A–C 判定 / 显式边 / 多入口恢复 + 链上首条命中；
   * - `"entry-reeval/1"`：停留在当前意图时，进入规则链前按 `entryOrder` 重评同层全部
   *   `entry_when` 成立的意图；最高优先级就绪意图与当前不同且满足 `horizon.min` 门控
   *   时切换到该意图（重置其 per-entry 计数与脚本游标），随后按新意图 `handPolicy`
   *   过滤候选并进入规则链；
   * - `"pre-fallback/1"`：仅在 Tier 0（`reflexRules`）与当前活跃意图脚本/局部规则均未
   *   产出可执行动作、即将回落到 phase / global / fallback 层时，在独立只读副本上按
   *   `entryOrder` 试选同层其他就绪意图的局部可执行动作（各自 `handPolicy` 重新过滤
   *   当前合法候选池）；首个非空提议以"单拍借用"提交（原活跃意图指针/计数/脚本游标
   *   不变，仅获选规则提交 `sets`/`setsTurn` 与消费簿记）。
   *
   * 仅非 `default` 且实际发生重评切换/回落前借用时在 trace 条目落 `intentPolicy` 键；
   * 缺省模式零额外字节。
   */
  intentExecutionPolicy?: IntentExecutionPolicy
  /**
   * **V3 显式 opt-in**（WP1；缺省 `false` = 旧行为逐字节不变）。true 时启用两项
   * 「基础契约」改动，只影响 Single 层与意图键面，单树/无意图计划零 delta：
   * 1. **跨层防截胡**：`combinedChain` 把 Single 层**无 `insertBefore`** 的 floor 规则
   *    排到 General head（脚本步 + 意图局部规则）**之后**、General floor 之前，
   *    而不是整体抢在 General 链之前（旧 D1=A 层主序）；
   * 2. **分层意图键**：意图局部规则 / 脚本步的归因键（`matchedRule` / `thenMiss` /
   *    `perRuleHits`）带归属层前缀 `general:intent:<id>:…` /
   *    `single:<label>:intent:<id>:…`，与 `collectRuleKeys(..., { evolutionV3: true })`
   *    同源（两层同名意图不再跨层碰撞）。
   *
   * ⚠️ 必须与下游消费侧**同值**：`ReplayChainInput.evolutionV3`（plan-replay）、
   * reflect 的 `parsePlanPatchCommand` / `applyPlanPatch`、以及同一对局里对手侧的 IO
   * （若两侧共用一个 trace/verdict 键面）。开关不一致不报错，表现是「键能解析但被判
   * 未知 ruleRef / 恒零命中」。
   */
  evolutionV3?: boolean
  /**
   * **V3 opt-in 的己方手牌观察轨迹**（缺省 `false` = 完全关闭，产物逐字节不变）。
   *
   * true 时在 `notify()` 里累积本侧手牌事件（起手 / 起手换牌换入换出 / 摸牌 / 造牌入手），
   * 并把轨迹挂到边界快照条目的 `runtime.ownHandObservation` 上（载荷与完整性判据见
   * `boundary-snapshots.ts` 的 `PlanBoundaryOwnHandObservation`）。
   *
   * **视角合法性**：只读本侧 `player[side].handCard`——`exposeState` 对非本人把
   * `definitionId` 置 0（core/src/io.ts:485-486）⇒ 对手隐藏手牌在本侧视角里没有 defId，
   * 本开关**不可能**读到或持久化对手隐藏手牌。
   *
   * **依赖 `captureBoundarySnapshots === true`**：轨迹的落盘载体就是边界 sidecar，两者
   * 都开才有效果；只开本开关不落任何文件、不产生任何读写。
   *
   * 纯观察：不进 `planStateSignature`、不改变任何决策 / trace 条目 / 状态机。
   */
  captureOwnHandObservation?: boolean
}

type IndexedAction = { action: RpcAction; index: number }

/** 门控搜索的执行结果（路线 A P0）：`override: null` = 不接管，树的选择照常 */
interface GatedSearchOutcome {
  override: {
    /** **RPC** 候选下标（不是 VALID-slate 下标） */
    index: number
    usedDice: PbDiceType[]
    gate: string[]
    visits: number[]
    topQ: number
    dets: number
    elapsedMs: number
  } | null
  /** never-throw 说明（异常/超时/跳过）：进 trace notes，不改决策面 */
  note?: string
}

/** 接管结果的 trace 键（`agreedWithTree` 由调用方用树的原生选择比较得出） */
function searchTraceFieldsOf(override: NonNullable<GatedSearchOutcome["override"]>, treeIndex: number): NonNullable<PlanTraceEntry["search"]> {
  return {
    gate: override.gate,
    visits: override.visits,
    topQ: override.topQ,
    chosenBySearch: true,
    agreedWithTree: override.index === treeIndex,
    dets: override.dets,
    elapsedMs: override.elapsedMs,
  }
}

/**
 * 剩余回合资源规划器的执行结果（spend-planner P2）：`override: null` = 不接管，树/兜底照常。
 *
 * - `fired`：**触发门**是否命中（含"门命中但规划器弃权"）——§5.1 的 `spend:abstain → search`
 *   note 的唯一判据（门没意见的普通点不得被记成弃权）；
 * - `note`：never-throw 说明（异常/规划器给出不在 slate 内的下标）：进 trace notes，不改决策面；
 * - 只有 `override !== null` 才落 `spend` 键（`chosenBySpend` 恒 true；键省略 = 没接管）。
 */
interface SpendOutcome {
  /** 接管时的候选（`index` = **RPC** 下标，直接回给引擎）；null = 不接管 */
  override: IndexedAction | null
  /** 规划器输出（弃权/未触发时也有；异常时为 null） */
  plan: SpendPlan | null
  /** 命中的触发开关名（固定键序；未触发 = 空数组） */
  gateReasons: string[]
  /** 喂给门的树/兜底原生选择 `actionCase`（trace 的 `treeCase`，与规划器输入同源） */
  treeCase: string
  /** 触发门是否命中（含弃权） */
  fired: boolean
  /** never-throw 说明（异常/下标越界）：进 trace notes，不改决策面 */
  note?: string
}

/**
 * 接管结果的 trace 键（spend-planner P2 §6）：**只在接管时**返回 `{ spend }`（未接管 = `{}`，
 * 键省略）。`agreedWithTree` 在落键时就地用树的**原生选择**下标算出（与 `search` 同纪律：
 * 比较基准永远是树的原生选择，不是被改写后的动作）。
 */
function spendTraceFieldsOf(outcome: SpendOutcome, treeIndex: number): { spend?: NonNullable<PlanTraceEntry["spend"]> } {
  const { override, plan, gateReasons, treeCase } = outcome
  if (override === null || plan === null) return {}
  return {
    spend: {
      gate: gateReasons,
      treeCase,
      reason: plan.reason,
      bestPayableValue: plan.bestPayableValue,
      targetIndex: plan.targetIndex,
      tuningsNeeded: plan.tuningsNeeded,
      handCost: plan.handCost,
      chosenBySpend: true,
      agreedWithTree: override.index === treeIndex,
      payableCount: plan.diagnostics.payableCount,
      slateCount: plan.diagnostics.slateCount,
    },
  }
}

/**
 * 组合链的一层（构造期固定；`slotKey` = 该层意图运行时状态的唯一键，§4.6：
 * portfolio 的两棵树各持自己的指针/计数，互不串扰）。
 */
interface IntentLayerDef {
  plan: AnyGamePlanV1V2
  layer?: RuleLayer
  layerLabel?: string
  slotKey: string
}

/** trace 的 `intent` / `intentVerdict` / `intentPolicy` 三键（spread-guard 载体，§4.4） */
type IntentTraceFields = Pick<PlanTraceEntry, "intent" | "intentVerdict" | "intentPolicy">

/**
 * 方案 B P1（§4.2 D）：某层本决策点的**脚本视图**（无脚本 / 无活跃意图 = null）。
 * - `intentId`：脚本所属意图（归因键 + 事件载荷的 `intent`）；
 * - `stepCount`：`script.steps.length`（主循环判"游标越过末步"用）；
 * - `step`：本决策点压入链头的步（P1 至多一个；null = 交回局部规则链）；
 * - `event`：D 步产生的脚本事件（`checkpoint_fail` / `abort`；null = 无）。
 *   主循环的 `step_miss` / `advance` / `exhausted` 事件**不**写回本视图（同拍本地镜像，
 *   见 choosePlanAction 的 `scriptEvents`）——`slot` 是唯一持久来源（§4.3）。
 */
interface IntentScriptView {
  intentId: string
  steps: readonly ScriptStepV2[]
  afterExhausted: AfterExhaustedV2
  step: ScriptStepRef | null
  events: ScriptEventBody[]
}

/** Arm 2（pre-fallback/1）：回落前试选到的"单拍借用"局部动作 */
interface PreFallbackBorrow {
  layerIndex: number
  fromIntentId: string | null
  intentId: string
  rule: ScopedRule
  attribution: { layer?: RuleLayer; layerLabel?: string }
  chosen: IndexedAction
  poolSize: number
  ruleKey: string
}

/** A–C 步的逐层结果（本决策点） */
interface IntentStepBundle {
  refs: (IntentTraceFields | undefined)[]
  localRules: Array<{ rules: readonly DecisionRuleV1[]; intentId: string } | null>
  /** 方案 B P1：逐层脚本视图（layerIndex 对齐；无脚本层 = null） */
  scripts: Array<IntentScriptView | null>
  notes: string[]
}

/** 计划声明的意图网（V1 无该键 / 非数组 ⇒ undefined = 无意图层） */
function intentsOf(plan: AnyGamePlanV1V2): PlanIntentV2[] | undefined {
  const intents = (plan as { intents?: unknown }).intents
  return Array.isArray(intents) ? (intents as PlanIntentV2[]) : undefined
}

/**
 * [P0-2 未实现，默认关] reroll 前后骰面 / action 落选候选 preview 采集开关。
 * 打开后应：chooseRerollDice 记录 reroll 前后骰面、choosePlanAction 记录落选
 * 候选 preview 摘要（PlanTraceEntry 增 candidatePreview 字段，动作级 preview，
 * 注意与 A 案"计划级 candidates"消歧——整合稿 §3.3）。需求细节见
 * docs/plans/2026-09-05-impl-spec-2-write-side.md §2（件 2）。
 * 本次只落 feature flag 不实现：采集点在 trace 条目内，动了会改 trace 形状，
 * 需与消费方（oracle 对齐、反思语料）同步评审后再开。
 */
export const CAPTURE_REROLL_AND_CANDIDATE_PREVIEW = false as const
// TODO(P0-2): 实现时在 chooseRerollDice / choosePlanAction 的 addTrace 处接入采集，
// 并同步 docs/oracle-free-harness-metrics.md §3.2 的 PlanTraceEntry 字段表。

/** 组合链规则（scope/层标注由 rule-chain.ts 统一构造，与 plan-replay 共用同一排序语义） */
type ScopedRule = ChainScopedRule

// ── P2-7：mutation 流折叠归因（infoFlow）捕获口径 ─────────────────────────
//
// 根因 R-A（docs/plans/2026-09-19-mechanism-transmission-audit.md §1）：notify() 此前
// 整包丢弃 notification.mutation ⇒ steal / swap / dispose / draw / undraw / 触发链对
// LLM「无中生有」。本节把 mutation 按**信息价值白名单**收进滚动缓冲、捕获时折叠，
// 由 PlanTraceCollector 的 infoFlow 供给器在写入**下一条** trace 条目时整体取走
// （归属口径见 trace.ts 的 PlanTraceEntry.infoFlow 注释，单一来源）。

/** infoFlow 段上限（真实项数；溢出另加 1 条 `kind:"more"` 标记 ⇒ 数组长度 ≤ 13） */
export const MAX_INFO_FLOW_ITEMS = 12

/** PbEntityArea → infoFlow 区域短名（UNSPECIFIED 不落键 ⇒ 渲染省略该段） */
const INFO_FLOW_AREA_NAMES: Readonly<Record<number, InfoFlowArea>> = {
  [PbEntityArea.CHARACTER]: "character",
  [PbEntityArea.COMBAT_STATUS]: "status",
  [PbEntityArea.SUMMON]: "summon",
  [PbEntityArea.SUPPORT]: "support",
  [PbEntityArea.HAND]: "hand",
  [PbEntityArea.PILE]: "pile",
}

/**
 * moveEntity 白名单：reason → 归因短名（core/src/io.ts:323-332 的 REASON_MAP 全集中
 * 取 7 个：5 个流转 + equip / createSupport；unequip / unsupport / other 忽略）。
 *
 * equip / createSupport 是**装备 / 支援 / 天赋牌从手牌公开上场**的通道（core 把手牌实体
 * `moveEntity` 到角色区 / 支援区），既是 infoFlow 归因，也是 L1-10 `opp.cardPlayedThisGame`
 * 的计数来源（判据 = trace.ts 的 `isOppRevealedPlay`，只认来源区 hand）。
 */
const INFO_FLOW_MOVE_REASONS: Readonly<Record<number, string>> = {
  [PbMoveEntityReason.DRAW]: "draw",
  [PbMoveEntityReason.STEAL]: "steal",
  [PbMoveEntityReason.SWAP]: "swap",
  [PbMoveEntityReason.UNDRAW]: "undraw",
  [PbMoveEntityReason.SWITCH]: "switch",
  [PbMoveEntityReason.EQUIP]: "equip",
  [PbMoveEntityReason.CREATE_SUPPORT]: "createSupport",
}

/**
 * removeEntity 全套因果 → 归因短名（core/src/io.ts:356-371 的 REASON_MAP 全集，
 * 对应 `RemoveEntityM.reason`）；UNSPECIFIED（core 的 "other"）**不进白名单**
 * （无因果信息，只增体积）。
 */
const INFO_FLOW_REMOVE_REASONS: Readonly<Record<number, string>> = {
  [PbRemoveEntityReason.CARD_DISPOSED]: "disposed",
  [PbRemoveEntityReason.EVENT_CARD_PLAYED]: "played",
  [PbRemoveEntityReason.EVENT_CARD_PLAY_NO_EFFECT]: "played-no-effect",
  [PbRemoveEntityReason.EVENT_CARD_DRAWN]: "drawn",
  [PbRemoveEntityReason.ELEMENTAL_TUNING]: "tuning",
  [PbRemoveEntityReason.OVERFLOW]: "overflow",
  [PbRemoveEntityReason.EQUIP_OVERRIDDEN]: "equip-overridden",
  [PbRemoveEntityReason.CREATE_SUPPORT_OVERRIDDEN]: "support-overridden",
  [PbRemoveEntityReason.TARGET_OF_SUPPORT_PLAYED]: "target-of-support",
}

/**
 * 不记入 infoFlow 的实体变量（modifyEntityVar 白名单的**唯一**排除面）。
 * 口径 = 「每个决策点的 digest 状态行已经逐点渲染的读数不重复记」：
 * `health`（`HP8/10` 列）、`aura`（`aura=` 列）、`alive`（存活数 / defeated 位）三者
 * 在 digest 里逐点可见，而它们的 mutation 量最大（每次伤害 / 治疗 / 附着各一条），
 * 记下来会把真正缺归因的条目（弃置 / 偷牌 / 造牌 / 变量链）挤出 12 项护栏。
 */
const INFO_FLOW_VAR_SKIP: ReadonlySet<string> = new Set(["health", "aura", "alive"])

/** infoFlow 折叠键：连续同键事件合并（from / to / count 不参与） */
function infoFlowFoldKey(i: InfoFlowItem): string {
  return [
    i.kind,
    i.who ?? "",
    i.defId ?? "",
    i.area ?? "",
    i.reason ?? "",
    i.toArea ?? "",
    i.toWho ?? "",
    i.varName ?? "",
    i.dir ?? "",
  ].join("\u0000")
}

/** 变量追踪键（`entityId:varName`；var 项的 from = 段前已知值） */
function infoFlowVarKey(entityId: number, varName: string): string {
  return `${entityId}:${varName}`
}

/**
 * entityId → 所有者（0|1）索引：`modifyEntityVar` 的 EM **不携带 who**，只有 entityId，
 * 而 renderer 需要 our/opp 归属（镜像对局里同名实体无法靠 defId 区分）。索引取自
 * **同拍送达的 state 快照**（`notify` 的 notification.state，纯只读、确定性），
 * 每拍惰性构建一次（只有真的收到 var mutation 才扫）。
 * 找不到（实体已离场 / state 缺位）⇒ undefined ⇒ 渲染不加侧前缀，绝不猜。
 */
function buildInfoFlowWhoIndex(state: PbViewState): ReadonlyMap<number, 0 | 1> {
  const index = new Map<number, 0 | 1>()
  for (const who of [0, 1] as const) {
    const p = state.player[who]
    if (!p) continue
    const entities = [
      ...(p.character ?? []),
      ...(p.combatStatus ?? []),
      ...(p.summon ?? []),
      ...(p.support ?? []),
      ...(p.handCard ?? []),
      ...(p.pileCard ?? []),
    ]
    for (const e of entities) {
      if (typeof e?.id === "number") index.set(e.id, who)
    }
  }
  return index
}

// ── V3 opt-in：己方手牌观察轨迹 ─────────────────────────────────────────────

/**
 * 己方手牌观察器（`captureOwnHandObservation` 的实现；载荷定义见
 * `boundary-snapshots.ts` 的 `PlanBoundaryOwnHandObservation`）。
 *
 * ## 只读本侧手牌
 *
 * 唯一数据源 = `notify` 送达的 `PbViewState`（本侧视角）与同一拍的 mutation 流。
 * 本类**从不**读 `player[1-side].handCard`：那一路在本侧视角里已经是脱敏后的 0，
 * 读它既无信息也可能被误解为"对手手牌"。这条纪律由构造（只取 `player[side]`）保证。
 *
 * ## 完整性（`complete`）——`false` 的证据门槛
 *
 * `complete = true` 要求两个条件，都只能"由有变无"，不会回退：
 * 1. **`seeded`**：本侧手牌在**任何手牌事件之前**被观察过一次，且这次观察发生在
 *    回合 0（开局三节所在的回合）。起手手牌就是这次观察的读数 ⇒ `opening`。
 *    若首个 state 已在回合 ≥ 1（错过开局）或首个 state 就没有 `handCard` 数组
 *    ⇒ 记 `seeded-late` 原因，`complete` 永久 false。
 * 2. **`noGap`**：每次手牌流入都有对应 mutation 被本类看到。缺口来源：
 *    - `notify` 之前就发生的变动（同上，`seeded-late`）；
 *    - mutation 流被中间设备消费掉（本类看到 state 的手牌张数变化但没看到对应
 *      `move`/`create` 事件）⇒ 置 `unobserved-hand-change`。
 *
 * 第 2 条的实现：每拍把「本侧手牌 defId 多重集」与「本类累计推断出的手牌多重集」比对，
 * 不一致即置缺口。这是**可证伪**的：多退少补都对不上，就说明有事件没看到。
 *
 * ## 幂等
 *
 * `observeState` 每拍调用；同一 `id` 的手牌实体不会被重复计入手牌事件流（`opening`
 * 只取首次）。`snapshot()` 可重复调用，返回冻结副本。
 */
class OwnHandObserver {
  /** 起手手牌（首次可见，按引擎手牌序） */
  private opening: number[] | null = null
  /** 起手换牌换入（事件序，含副本） */
  private readonly mulliganDrawn: number[] = []
  /** 起手换牌换出（事件序，含副本） */
  private readonly mulliganReturned: number[] = []
  /** 摸牌（事件序，含副本） */
  private readonly drawn: number[] = []
  /** 造牌入手（事件序，含副本） */
  private readonly created: number[] = []
  /** 缺口原因（一旦置入永不移除；顺序 = 首次发现顺序） */
  private readonly missingReasons: string[] = []
  /**
   * "起手窗口"是否仍开着：开局发牌到起手换牌决策之前的这段。
   *
   * 为什么要这个窗口：引擎**先**送来一个手牌为空的 state（未发牌），随后把起手手牌
   * 以 `moveEntity` pile→hand（reason=draw）逐张送进来。若把这些事件记成 `drawn`，
   * 就会得到 `opening: []` + `drawn: [五张起手]`——`seen` 仍对，但 `opening` 这个
   * 字段名撒谎。把窗口内的流入记进 `opening` 才符合语义（起手手牌），且对账恒等式
   * `expected = opening − 换出 + 后续流入` 仍然成立（因为 opening 自己长了）。
   *
   * 关闭时机：进入起手换牌窗口（`isMulliganWindow`）或已到回合 ≥ 1。
   */
  private openingWindowOpen = true
  /** 本侧手牌实体的 defId（id → defId），用于对账与事件归属 */
  private readonly handEntityDefId = new Map<number, number>()
  /** 已作为"流入事件"记账过的实体 id（防重复计入） */
  private readonly countedInflow = new Set<number>()

  constructor(private readonly side: 0 | 1) {}

  private markGap(reason: string): void {
    if (!this.missingReasons.includes(reason)) this.missingReasons.push(reason)
  }

  /** 本侧手牌 defId（引擎手牌序） */
  private ownHandDefIds(state: PbViewState): number[] | null {
    const player = state.player[this.side]
    if (player === undefined) return null
    if (!Array.isArray(player.handCard)) return null
    return player.handCard.map((card) => (typeof card?.definitionId === "number" ? card.definitionId : 0))
  }

  /**
   * 更新本侧手牌快照（每拍调用一次；`state` 是本侧视角）。
   *
   * 首拍：确立 `opening`。回合 ≥ 1 时记 `seeded-late`（错过开局 ⇒ 永不完整）。
   * 后续拍：对账——引擎手牌多重集必须等于「opening − 换出 + 流入」的多重集，
   * 不等即有未观察到的手牌变动。
   */
  observeState(state: PbViewState): void {
    // 回合 ≥ 1 意味着起手与换牌都已结束 ⇒ 起手窗口关闭（此后的流入都是真摸牌）
    if (state.roundNumber >= 1) this.openingWindowOpen = false
    const current = this.ownHandDefIds(state)
    if (current === null) {
      if (this.opening === null) this.markGap("hand-card-field-unavailable")
      else this.markGap("unobserved-hand-change")
      return
    }
    // 维护实体 → defId 索引（用于 mutation 侧的归属判定）
    const player = state.player[this.side]
    for (const card of player?.handCard ?? []) {
      if (typeof card?.id === "number" && typeof card.definitionId === "number") {
        this.handEntityDefId.set(card.id, card.definitionId)
      }
    }
    if (this.opening === null) {
      if (state.roundNumber === 0 || state.roundNumber === 1) {
        // 回合 1 时若本拍正是开局三节之后、首个回合开始之前，起手手牌仍未被动作改变；
        // 但**不能**据此认定完整——只要已进入回合 1 就有回合内的摸牌风险。
        // 判定：只有回合 0 才允许完整（回合 1 起记 seeded-late 但保留读数）。
        if (state.roundNumber === 0) {
          this.opening = current
        } else {
          this.opening = current
          this.markGap("seeded-late(opening-hand-not-observed-in-round-0)")
        }
      } else {
        this.opening = current
        this.markGap("seeded-late(opening-hand-not-observed-in-round-0)")
      }
      return
    }
    // 对账：期望 = opening − 换出 + 换入 + 摸牌 + 造牌（多重集）
    const expected = this.expectedHandMultiset()
    if (!sameDefIdMultisetForObserver(expected, current)) {
      this.markGap("unobserved-hand-change")
    }
  }

  /** 按已记账事件推出"此刻手牌应有哪些 defId"（多重集） */
  private expectedHandMultiset(): number[] {
    const out: number[] = [...(this.opening ?? [])]
    const remove = (defId: number): void => {
      const index = out.indexOf(defId)
      if (index >= 0) out.splice(index, 1)
      else this.markGap("mulligan-returned-not-in-hand")
    }
    for (const defId of this.mulliganReturned) remove(defId)
    out.push(...this.mulliganDrawn, ...this.drawn, ...this.created)
    return out
  }

  /**
   * `moveEntity` 记账（本侧、hand↔pile、reason 白名单）。
   *
   * 分桶（单一通道，避免与 `handSwapIn/Out` 缓冲重复计数）：
   * - pile→hand 且 `reason === "switch"` 且在起手换牌窗口 ⇒ `mulliganDrawn`；
   * - pile→hand 其它（draw / steal / 造牌流转）⇒ `drawn`；
   * - hand→pile（任何 reason：switch / undraw / …）⇒ `mulliganReturned`（离手事件，
   *   参与对账；起手换牌是主要来源，字段注释已按此口径写明）。
   *
   * `defId === 0` 在本侧手牌通道说明事件无法归属（引擎只对**非本人**置 0）⇒ 记缺口，
   * 不把 0 当有效牌。
   */
  observeMove(input: {
    fromWho: number
    fromWhere: number
    toWho: number
    toWhere: number
    definitionId: number | undefined
    reason: string | null
    isMulliganWindow: boolean
  }): void {
    if (input.fromWho !== this.side) return
    const intoHand = input.fromWhere === PbEntityArea.PILE && input.toWhere === PbEntityArea.HAND
    const outOfHand = input.fromWhere === PbEntityArea.HAND && input.toWhere === PbEntityArea.PILE
    if (!intoHand && !outOfHand) return
    const defId = input.definitionId ?? 0
    if (defId <= 0) {
      this.markGap("unattributable-hand-move(defId-0)")
      return
    }
    if (outOfHand) {
      // 起手窗口内的离手（理论上不发生）也照常见证：窗口一关就按换出记账
      this.mulliganReturned.push(defId)
      return
    }
    if (input.reason === "switch" && input.isMulliganWindow) {
      // 换牌窗口一经到达，起手（发牌）阶段即结束
      this.openingWindowOpen = false
      this.mulliganDrawn.push(defId)
      return
    }
    if (this.openingWindowOpen) {
      // 发牌阶段的牌堆→手牌 = 起手手牌本体，不是"后续摸牌"
      if (this.opening === null) this.opening = []
      this.opening.push(defId)
      return
    }
    this.drawn.push(defId)
  }

  /** `createEntity` 记账：本侧 hand 区的造牌入手 */
  observeCreate(input: {
    who: number
    where: number
    entityId: number | undefined
    definitionId: number | undefined
  }): void {
    if (input.who !== this.side) return
    if (input.where !== PbEntityArea.HAND) return
    const entityId = input.entityId
    if (entityId !== undefined) {
      if (this.countedInflow.has(entityId)) return
      this.countedInflow.add(entityId)
    }
    const defId = input.definitionId ?? 0
    if (defId <= 0) {
      this.markGap("unattributable-hand-create(defId-0)")
      return
    }
    if (this.openingWindowOpen) {
      // 发牌阶段若以 createEntity 造牌入手，同样属于起手手牌
      if (this.opening === null) this.opening = []
      this.opening.push(defId)
      return
    }
    this.created.push(defId)
  }

  /** 是否已观察（用于判断"该局有没有该键"） */
  get started(): boolean {
    return this.opening !== null
  }

  /** 生成快照（冻结副本；`seen = opening ∪ mulliganDrawn ∪ drawn ∪ created` 去重升序） */
  snapshot(): PlanBoundaryOwnHandObservation {
    const seen = new Set<number>()
    for (const defId of this.opening ?? []) if (defId > 0) seen.add(defId)
    for (const defId of this.mulliganDrawn) if (defId > 0) seen.add(defId)
    for (const defId of this.drawn) if (defId > 0) seen.add(defId)
    for (const defId of this.created) if (defId > 0) seen.add(defId)
    const missingReasons = [...this.missingReasons]
    if (this.opening === null) missingReasons.push("no-observation")
    return Object.freeze({
      schema: "own-hand-observation/1" as const,
      opening: Object.freeze([...(this.opening ?? [])]) as unknown as readonly number[],
      mulliganDrawn: Object.freeze([...this.mulliganDrawn]) as unknown as readonly number[],
      mulliganReturned: Object.freeze([...this.mulliganReturned]) as unknown as readonly number[],
      drawn: Object.freeze([...this.drawn]) as unknown as readonly number[],
      created: Object.freeze([...this.created]) as unknown as readonly number[],
      seenDefIds: Object.freeze([...seen].sort((a, b) => a - b)) as unknown as readonly number[],
      complete: missingReasons.length === 0 && this.opening !== null,
      missingReasons: Object.freeze(missingReasons) as unknown as readonly string[],
      eventCount: this.mulliganDrawn.length + this.mulliganReturned.length + this.drawn.length + this.created.length,
    })
  }
}

/** defId 多重集相等（观察器对账用；顺序无关、逐副本） */
function sameDefIdMultisetForObserver(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  const sa = [...a].sort((x, y) => x - y)
  const sb = [...b].sort((x, y) => x - y)
  return sa.every((v, i) => v === sb[i])
}

/**
 * P2-8（2026-09-19 机制传递审计 §4）：**中层 switchHands 隔离**的 trace note
 * （英文、单一来源；进 trace entries[].notes，organizer 证据包的 `notes:` 通道会渲染）。
 * 语义 = 本条目**刻意**不套 opening.mulligan 规则（起手规则只在 core `initHands`
 * 阶段适用），**不是**"规则未命中"的覆盖缺口 ⇒ 读 fallback 读数时按隔离项处理。
 */
export const MID_GAME_SWITCH_HANDS_NOTE =
  "mid-game switchHands: opening mulligan rules do not apply (the initial switch only); kept the whole hand"

// ── spend-planner P3：计划树引用的卡牌 defId 集合（弃牌优先级②的判据）──────────

/** `when` 里"己方手牌持有某卡"的字段名（兼容旧写法 `hand.has.<id>`；与 `fields-lint` 同正则） */
const HAND_HAS_CARD_FIELD_RE = /^(?:self\.)?hand\.(?:hasCard|has)\.(\d+)$/
/** `when` 里"己方手牌持有某卡**且**该卡带附着"的字段名（首个数字也是卡牌 defId） */
const HAND_CARD_ATTACHED_FIELD_RE = /^hand\.(\d+)\.attached\.\d+$/

/** 扫一组 `when` 条件（anyOf 组成员同扫——成员也是"必须持有该卡"的合取要求之一） */
function collectWhenCardDefIds(when: unknown, out: Set<number>): void {
  if (!Array.isArray(when)) return
  for (const item of when) {
    if (!item || typeof item !== "object") continue
    const anyOf = (item as { anyOf?: unknown }).anyOf
    if (Array.isArray(anyOf)) {
      collectWhenCardDefIds(anyOf, out)
      continue
    }
    const field = (item as { field?: unknown }).field
    if (typeof field !== "string") continue
    const held = HAND_HAS_CARD_FIELD_RE.exec(field)
    const attached = held === null ? HAND_CARD_ATTACHED_FIELD_RE.exec(field) : null
    const defId = held?.[1] ?? attached?.[1]
    if (defId !== undefined) out.add(Number(defId))
  }
}

/** 扫一组决策规则（`then.card_def_id` + `when` 的手牌引用） */
function collectRuleCardDefIds(rules: unknown, out: Set<number>): void {
  if (!Array.isArray(rules)) return
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue
    const then = (rule as { then?: { card_def_id?: unknown } }).then
    if (typeof then?.card_def_id === "number") out.add(then.card_def_id)
    collectWhenCardDefIds((rule as { when?: unknown }).when, out)
  }
}

/** 扫一组"带 when 的条目"（opening 三节 / selectCard：只看 `when`，不看 then 槽位） */
function collectEntryWhenCardDefIds(list: unknown, out: Set<number>): void {
  if (!Array.isArray(list)) return
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    collectWhenCardDefIds((entry as { when?: unknown }).when, out)
  }
}

/**
 * **计划树引用的全部卡牌 defId**（spend-planner P3 §8-P3 调和弃牌优先级②的判据）：
 * 集合里的牌 = "树在某个机械可读槽位上点到过它"，规划器把它当**依赖**、优先不弃。
 *
 * 来源清单（**保守原则：拿不准的来源不猜**）：
 * 1. 每条决策规则的 `then.card_def_id`——`rules[]` / `phases[].rules[]` / V2 意图局部
 *    `intents[].rules[]` / 意图脚本步 `intents[].script.steps[].then`（脚本步的 `then`
 *    与规则同一 schema，同属"树的选择"）；
 * 2. `when` 条件里 `hand.hasCard.<defId>`（兼容旧写法 `hand.has.<defId>`）与
 *    `hand.<defId>.attached.<attDefId>` 字段名里的**卡牌** defId——规则 `when`、
 *    阶段 `when`、V2 意图的 `entry_when`/`success_when`/`fail_when`/`interrupt_when`、
 *    脚本步 `checkpoint`、`opening` 三节与 `selectCard[].when` 全部同扫（anyOf 组成员同扫）；
 * 3. 锚点 `requiredCardDefIds`——**计划文件里没有这个字段**（锚点正文落在
 *    `<out>.anchor.json` sidecar，`plan.sampling.anchor` 只是布尔溯源位），PlanPlayerIO
 *    拿不到 ⇒ **不收集**（不猜）；
 * 4. `opening.mulligan[].keep.cardDefId`——**只收 keep**。
 *
 *    `toss.cardDefId` **刻意不收**（P1-1，2026-11-17）：toss 的语义是"起手想把这张换走"，
 *    不是"树要靠这张牌"。把它并进 planRef 会让起手声明换走的牌反而被调和弃牌保护集保护；
 *    keep 是正向引用（要留），仍收。
 *
 * **刻意不收**（与 `fields-lint.ts` 的 `planCardReferences` 的差异，注明以便对账）：
 * - `self.cardPlayedThisTurn.<defId>`：本回合动作史，不是"树要靠这张牌"；
 * - `selectCard[].choose.cardDefId`：selectCard 的**候选**卡（可为 adventureSpot / 生成卡），
 *   与"手里这张该不该弃"无关；
 * - `opp.hand.hasCardP.<defId>`（对手手牌先验）与 `self.active.defId`（角色 defId）：不是己方手牌。
 *
 * `out` 可传入已有集合做并集（PlanPlayerIO 把单树/组合两层计划并进同一个集合）。
 * **纯函数 + never-throw**：任何畸形字段一律跳过（集合宁多不少，绝不抛错）。
 */
export function collectPlanReferencedCardDefIds(plan: unknown, out: Set<number> = new Set()): Set<number> {
  try {
    if (!plan || typeof plan !== "object") return out
    const p = plan as Record<string, unknown>
    collectRuleCardDefIds(p.reflexRules, out)
    collectRuleCardDefIds(p.rules, out)
    if (Array.isArray(p.phases)) {
      for (const phase of p.phases) {
        if (!phase || typeof phase !== "object") continue
        collectWhenCardDefIds((phase as { when?: unknown }).when, out)
        collectRuleCardDefIds((phase as { rules?: unknown }).rules, out)
      }
    }
    if (Array.isArray(p.intents)) {
      for (const intent of p.intents) {
        if (!intent || typeof intent !== "object") continue
        const it = intent as Record<string, unknown>
        collectRuleCardDefIds(it.rules, out)
        for (const key of ["entry_when", "success_when", "fail_when", "interrupt_when"]) {
          collectWhenCardDefIds(it[key], out)
        }
        const script = it.script
        const steps = script && typeof script === "object" ? (script as { steps?: unknown }).steps : undefined
        if (Array.isArray(steps)) {
          for (const step of steps) {
            if (!step || typeof step !== "object") continue
            const then = (step as { then?: { card_def_id?: unknown } }).then
            if (typeof then?.card_def_id === "number") out.add(then.card_def_id)
            collectWhenCardDefIds((step as { checkpoint?: unknown }).checkpoint, out)
          }
        }
      }
    }
    const opening = p.opening
    if (opening && typeof opening === "object") {
      const o = opening as Record<string, unknown>
      for (const key of ["chooseActive", "mulligan", "reroll"]) collectEntryWhenCardDefIds(o[key], out)
      if (Array.isArray(o.mulligan)) {
        for (const rule of o.mulligan) {
          if (!rule || typeof rule !== "object") continue
          // 只收 keep（toss 不是"树要靠这张牌"，见函数头注第 4 条）
          const slot = (rule as Record<string, unknown>).keep
          const defId = slot && typeof slot === "object" ? (slot as { cardDefId?: unknown }).cardDefId : undefined
          if (typeof defId === "number") out.add(defId)
        }
      }
    }
    collectEntryWhenCardDefIds(p.selectCard, out)
  } catch {
    // never-throw：畸形计划 ⇒ 返回已收集到的部分（调用方只用它做"优先不弃"的判据）
  }
  return out
}

/**
 * `decisionViewOf` 的结构校验（never-throw）：只认"取得到就是真值"的形态。
 * 缺字段 / 类型不符 ⇒ 调用方**整键缺省**，不用空数组 / 0 补——"看不见"与"没有"在
 * 读数上不可区分，补值即伪造状态（消费侧 `readDecisionView` 对无键条目返回 null）。
 */
function isViewRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

interface ViewCharacterLike {
  definitionId: number
  health: number
  energy: number
  maxEnergy: number
  entity: ReadonlyArray<{ type: number; definitionId: number }>
}

function isViewCharacterLike(value: unknown): value is ViewCharacterLike {
  if (!isViewRecord(value)) return false
  if (typeof value.definitionId !== "number" || typeof value.health !== "number"
    || typeof value.energy !== "number" || typeof value.maxEnergy !== "number") return false
  const entity = value.entity
  return Array.isArray(entity) && entity.every((e) => isViewRecord(e)
    && typeof e.type === "number" && typeof e.definitionId === "number")
}

const skillIndexes = new WeakMap<GameData, ReturnType<typeof buildSkillTypeIndex>>()
const endPhasePlans = new WeakMap<AnyGamePlanV1V2, boolean>()
function readsEndPhase(plan: AnyGamePlanV1V2): boolean {
  const prior = endPhasePlans.get(plan)
  if (prior !== undefined) return prior
  try {
    const reflexRules = plan.version === "GamePlanV2" ? plan.reflexRules ?? [] : []
    const effective = reflexRules.length > 0
      ? { ...plan, rules: [...plan.rules, ...reflexRules] }
      : plan
    const needs = planNeedsEndPhase(effective)
    endPhasePlans.set(plan, needs)
    return needs
  } catch { return false } // Invalid external plans still follow the RPC exception policy.
}

export class PlanPlayerIO implements PlayerIO {
  private readonly side: 0 | 1
  private readonly plan: AnyGamePlanV1V2

  /**
   * B7-a：最近一次 chance 执行读数（`plan.chance` 缺省时恒 null）。
   *
   * 供 trace 落盘与测试断言取用；**不改变**任何既有 trace 键的形状（结构化 `chance` 键进
   * PlanTraceEntry 是后续批，见 docs/chance-branching.md「不做什么」）。
   */
  private lastChanceReading: ChanceExecutionReading | null = null

  /**
   * B7-a：**待回填**的上一次 chance 读数（含 trace 对象引用）。
   *
   * 关键点：条目里的 `chance` 键存的是**同一个 trace 对象引用**，所以下一次决策点把
   * `actualBranchId` 写进它时，已落进 collector 的那条 trace 也会看到——不需要回改历史条目。
   */
  private pendingChance: { trace: ChanceTraceRecord; node: Parameters<typeof executeChance>[0]["node"] } | null = null
  /** 组合模式的 Single 层（null = 旧单树模式） */
  private readonly single: { plan: AnyGamePlanV1V2; label: string; mode?: "overlay" | "independent" } | null
  /** 层化键模式（options.layered；portfolio 批跑恒 true，见 options 注） */
  private readonly layered: boolean
  /** 组合链的层定义（层主序固定：[single?, general]，或旧单树单层） */
  private readonly layerDefs: readonly IntentLayerDef[]
  /** 任一层的计划声明了非空 intents（false ⇒ 意图通路整体 no-op = V1 旧代码路径） */
  private readonly hasIntentLayer: boolean
  private readonly hasHandPolicy: boolean
  private readonly needsEndPhase: boolean
  private endPhaseSnapshot?: EndPhaseEngineSnapshot
  private readonly gameData: GameData
  private readonly skillTypeIndex: ReadonlyMap<number, "normal_attack" | "elemental_skill" | "burst">
  private readonly fallbackBaseline: PolicyLike | null
  private readonly opponentDeckCards: ReadonlyMap<number, number> | undefined
  /** opp.estimate.* 的揭示跟踪器（注入了对手明牌表才存在；opp-estimate.ts） */
  private oppEstimateTracker: OpponentEstimateTracker | undefined
  private readonly collector: PlanTraceCollector
  /** lean 签名模式（默认 full）：true = 条目以 sigHash 指针代替整份 stateSignature */
  private readonly leanTrace: boolean
  /** 是否记录回合边界 sidecar（缺省 false = 完全关闭，逐字节不变） */
  private readonly captureBoundarySnapshots: boolean
  /** WP1：V3 显式 opt-in（缺省 false ⇒ 链序与归因键逐字节等于旧实现） */
  private readonly evolutionV3: boolean
  /** 意图执行策略（缺省 `"default"` ⇒ 原链逐字节不变） */
  private readonly intentExecutionPolicy: IntentExecutionPolicy
  private readonly tracePortfolioId: string | undefined
  private readonly traceGameVersion: PlanTraceMeta["gameVersion"]
  private readonly traceSeed: number | undefined
  private readonly capturedBoundaries = new Set<string>()
  private readonly boundarySnapshots: PlanBoundarySnapshotEntry[] = []
  /**
   * V3 opt-in 的己方手牌观察器（`captureOwnHandObservation` 且边界 sidecar 开启时存在；
   * 缺省 undefined ⇒ 一个字节都不多记，旧产物逐字节不变）。
   */
  private readonly ownHandObserver: OwnHandObserver | undefined

  private latestState: PbViewState | undefined
  private turnKey = ""
  private actionsTakenThisTurn = 0
  /**
   * B8（座位一等输入）：回合首位行动者快照与它所属的回合号。
   *
   * 语义（契约见 docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md）：
   * - 只在**回合号变化**时记一次（= 回合开始，任何行动窗切换之前），值 = 该刻的 currentTurn；
   * - 同一回合后续行动 / 快速动作 / 宣布结束**不改写**（复位点与 turnKey 不同：后者含行动窗）；
   * - 回合 0（开局 chooseActive / switchHands / rerollDice）没有回合首位玩家 ⇒ undefined；
   * - 首次观察即已错过回合开始（roundFirstMoverRound 初值 -1 只表示"没记过"）⇒ 记当刻值，
   *   不追溯猜测；静态回放不注入该快照（字段求值落 undefined）。
   */
  private roundFirstMoverRound = ROUND_FIRST_MOVER_UNSEEN
  private roundFirstMover: 0 | 1 | undefined
  private finished: { winner: 0 | 1 | null; rounds: number } | null = null

  // ── 路线 A（门控搜索）P0 的状态（2026-09-30）────────────────────────────
  /** 生效配置（缺省 enabled=false ⇒ 执行期零行为 delta） */
  private readonly searchGate: ResolvedSearchGateConfig
  /**
   * 内部 `GameState` 通道：由 `SandboxRunner.runOne` 经 duck-type 的
   * `attachGameContext({data, stateProvider})` 注入（与 `PolicyPlayerIO` 同一约定）。
   * 未注入 ⇒ 门控搜索静默降级（树照常决策 + trace note）。
   */
  private stateProvider?: () => GameState
  /**
   * 门控搜索的派生基础种子（`search` 域）。undefined = 调用方既未传 `searchSeed`
   * 也没有 `trace.seed` ⇒ 搜索跳过并落 note（绝不回退到骰流当前值）。
   */
  private readonly searchSeed: number | undefined
  /** 显式 seed 时的逐点递增游标（benchmark 的 `decisionSeed++` 同法） */
  private searchCallIndex = 0

  // ── 剩余回合资源规划器（spend-planner）P2 的状态（2026-10-03）────────────
  /** 生效配置（缺省 enabled=false ⇒ 执行期零行为 delta）；只读暴露视图，无需内部 state 通道 */
  private readonly spendGate: ResolvedSpendGateConfig
  private readonly turnSolver: TurnSolverOptions
  private readonly relaxedDiceGuard: boolean
  private shadow = false
  private tacticalReading?: TacticalSolverTrace
  private diceGuardReading?: TacticalGuardTrace[]
  private localSearchReading?: LocalSearchTrace
  /** 方向五 opt-in 读数：本决策点内 `cand.exists.*` 的求值计数（仅被引用时才有值） */
  private candPredicateReads?: CandPredicateReads
  private localSearchesUsed = 0
  private pendingProof?: { target: number; targetKind: "character" | "team"; round: number; locked: readonly LockedCard[]; continuations: readonly (readonly TacticalTraceStep[])[] }
  private shadowUncertain = false
  private shadowRule: PlanTraceEntry["matchedRule"] = null
  /**
   * P3：计划树引用的全部卡牌 defId（调和弃牌优先级②的判据）。
   * **懒构建 + 一次缓存**（`undefined` = 还没构建）；只在 `spendGate.enabled` 的第一次
   * 规划器调用里构建 ⇒ **off 臂零开销**（一个字节都不多算，逐字节回归不破）。
   */
  private planReferencedDefIdsCache: ReadonlySet<number> | undefined

  // ── P2-7 infoFlow：两个相邻决策点之间的 mutation 折叠缓冲 ────────────────
  //
  // 生命周期：notify() 逐拍累积（捕获时折叠）→ 下一次 addTrace 时被 collector 的
  // 供给器整体取走并清零（flush 进**下一条**条目 = 「上一决策点之后、本决策点之前」）。
  // 对局末尾（最后一条条目之后）的残余缓冲没有归属条目 ⇒ 随实例丢弃。
  private infoFlow: InfoFlowItem[] = []
  /** 本段被 12 项护栏丢弃的事件数（flush 时聚成一条 `kind:"more"` 标记） */
  private infoFlowDropped = 0
  /** 变量当前值（`entityId:varName` → 最新值；createEntity 的初值 + 每次 modifyEntityVar 更新） */
  private readonly infoFlowVarValues = new Map<string, number>()

  // ── mulligan 实际执行证据（2026-10-26 证据可读性批）──────────────────────
  //
  // 起手 switchHands 的换牌 mutation 发生在**决策之后**、下一条 trace 条目之前 ⇒ 按 infoFlow
  // 的归属口径会挂到下一条（chooseActive）上。这里用**独立缓冲**在事件发生时收集本人 side 的
  // reason=switch moves，并在下一条条目写入前回写到该 switchHands 条目（`PlanTraceEntry.mulligan`）。
  // 独立缓冲的理由：① infoFlow 有 12 项护栏与折叠，换牌读数可能被挤出；② 只收本人 side 的
  // 换牌事件，与 infoFlow 的可见性白名单同源（defId 0 = 对手脱敏，天然不会落进来）。
  /** 待回写的起手 switchHands 条目（null = 当前不在起手换牌窗口） */
  private pendingMulligan: { entry: PlanTraceEntry; requested: number[] | null } | null = null
  /** 窗口内实际换出（hand→pile）/ 换入（pile→hand）的 defId，按事件序 */
  private handSwapOut: number[] = []
  private handSwapIn: number[] = []

  // ── 序列设施的状态（F1 flag 记忆 / F2 回合内动作史）─────────────────────
  //
  // 作用域与复位口径：
  // - gameFlags：**对局作用域**（跨回合持久），只在规则被实际选中时置位；
  // - turnFlags / lastActionCase / skillUsedThisTurn / cardPlayedThisTurn：**回合作用域**，
  //   复位点 = notify() 里 `roundNumber:currentTurn` 键变化处（与 actionsTakenThisTurn 同址）；
  // - 两层组合模式（options.single）下这些集合挂在**同一个 PlanPlayerIO 实例**上，
  //   因此 Single 前置层置的 flag / 记录的动作史对 General 层可见——这是特性
  //   （组合技跨层衔接），不是 bug。
  // - 静态回放（plan-replay.ts）不注入这些集合 → 一律按"从未置位"求值。
  // - **L1-10 的整局计数另成一组**（见下方 F6 块）：作用域 = 对局，回合键变化不清零。
  private readonly gameFlags = new Set<string>()
  private readonly turnFlags = new Set<string>()
  private lastActionCase: string | null = null
  private readonly skillUsedThisTurn = new Set<SkillTypeName>()
  private readonly cardPlayedThisTurn = new Set<number>()

  // ── L1-9：本回合已花骰数（`self.diceSpentThisTurn` + `budget` 硬闸的读数）─────
  //
  // 作用域 = **回合作用域**（与 turnFlags / 动作史同列）：notify() 的
  // `roundNumber:currentTurn` 键变化时清零（复位点与 actionsTakenThisTurn 同址）。
  // 计数点 = `recordChosenAction`（与 F2/F6 同址：动作被**真正选中**才累计）。
  //
  // 口径（单一来源 = 引擎实际扣减面，见 fields.ts 的同名字段注记）：
  // **净支付枚数** = 非调和动作的 `usedDice.length`；**调和记 0**（引擎对 elementalTuning
  // 先扣 1 枚再补 1 枚出战元素骰 ⇒ 骰池净支出 0）。刻意不用动作定价（`requiredCost` 求和）：
  // 减费 / 行动级折扣下定价 ≠ 真实支付。同一口径同时驱动 `budget.perTurn[]` 的硬闸
  // （见 `diceBudgetGateOf` / `netDiceSpendOf`）——闸滤除的就是"净支出 > 0"的候选。
  // L1-9 收尾批：**逐拍净支出**另落 trace 的 `chosen.diceSpent`（`recordChosenAction`
  // 的返回值透传）⇒ 静态回放能重建本计数（口径见 plan-replay.ts 的 F6/F7 注记）。
  private diceSpentThisTurn = 0
  /**
   * L1-9 收尾批（2026-10-10）：**自上一个记账点以来本计数是否被回合切换清零**（且清零时
   * 计数器非 0 —— 计数器本就是 0 时归零不携带任何信息，故不置位）。透传进 trace 的
   * `chosen.diceSpentReset`。
   *
   * 为什么需要它：回放侧只能看见**本侧**的决策点，而执行期的复位键是引擎的
   * `${roundNumber}:${currentTurn}`——对手的行动窗口会把 currentTurn 翻走再翻回，
   * 若这一翻**没有落在本侧决策点上**（对手窗口内本侧无需决策），trace 里前后两点的键
   * 逐字相同、但执行期已经清零。实测（`output/l1-9-replay-dicespent-20261010`，3 局 82 个
   * action 点 vs 执行期 `budget.spent` 真值）：只按键变化归零的重建**只有 51/82 = 62.2%
   * 逐点相等，31 点全部偏大**（方向 = 上界，会制造 when 假阳性）。本键把窗口边界显式化。
   */
  private diceSpentResetPending = false

  // ── 整局计数（F6 / L1-10）───────────────────────────────────────────────
  //
  // 作用域 = **对局作用域**（与 gameFlags 同列）：notify() 的 `roundNumber:currentTurn`
  // 键变化**不清零**这三个计数——这正是与上面 turnFlags / 动作史的本质区别（"已打出 N 张
  // 某牌 / 已调和 N 次"是整局历史，不是本回合历史）。
  // 计数点两处：
  // - 己方：`recordChosenAction`（与 cardPlayedThisTurn 同址：动作被真正选中才计）；
  // - 对手：`captureRemoveEntity`（事件牌打出 / 可见弃置）与 `captureMoveEntity`（装备 /
  //   支援 / 天赋牌从手牌公开上场）的**可见性白名单**（口径唯一来源 = trace.ts 的
  //   `isOppRevealedPlay`，与 trace 的 infoFlow 同一捕获点 ⇒ 静态回放能从回放语料
  //   累计出同一口径的读数）。
  /** 本局己方已打出的卡 defId → 次数（`self.cardPlayedThisGame.<defId>`） */
  private readonly cardPlayedThisGame = new Map<number, number>()
  /** 本局己方已执行的调和次数（`self.tuningsThisGame`） */
  private tuningsThisGame = 0
  /** 本局对手**可见**打出/弃置的卡 defId → 次数（`opp.cardPlayedThisGame.<defId>`） */
  private readonly oppCardPlayedThisGame = new Map<number, number>()
  /**
   * 任务 6（L1-10 精确增量）：本段新计入 `oppCardPlayedThisGame` 的 defId 缓冲（逐副本）。
   * 由 PlanTraceCollector 的 `oppCardPlayedDefIds` 供给器在条目写入时整体取走（唯一取数点），
   * 回放侧优先消费 trace 上的该增量（与执行期逐副本同源，不受 infoFlow 折叠 / 护栏影响）。
   */
  private oppCardPlayedDefIds: number[] = []
  /**
   * 任务 6：已经计入过的对手卡**实体实例** id 集合（同实体去重，执行期与回放同一口径的
   * 唯一实现：回放消费上列已去重增量，不再自行从 infoFlow 反推实体）。
   * - `removeEntity`：实体已在集合中（= 之前从手牌 move 上场时计过）⇒ 不再 +1（避免同一张
   *   支援/装备"上场计一次、之后被顶替/弃置又计一次"）；未计过的可见弃置照常 +1 并记入集合。
   * - `moveEntity`：从手牌公开上场（equip / createSupport）⇒ 未计过则 +1 并记入集合；
   *   被卸下 / 移回手牌（toWhere = hand）⇒ 从集合移除，之后再次打出可以重新计数。
   */
  private readonly oppCountedCardEntities = new Set<number>()

  // ── GamePlanV2 intent 层状态（§4.1；本类的私有状态，单一构造点在 intent-machine.ts）──
  //
  // 作用域：**对局作用域**——`currentIntentId` / `actionsSinceEntry` 跨回合持续，
  // **不**随 notify() 的 `roundNumber:currentTurn` 键变化复位（回合键只清回合作用域
  // 的东西）。理由见设计 §4.1：显式网的状态对象生存期由 horizon/verdict 决定而非
  // 回合边界；随回合复位会把「turn 旗标每回合重写」的链强行切断。
  // portfolio 的两层各持一个 slot（key 见 IntentLayerDef.slotKey），互不串扰（§4.6）。
  private readonly intentSlots = new Map<string, IntentSlotState>()

  constructor(options: PlanPlayerIOOptions) {
    this.side = options.side
    this.plan = options.plan
    this.single = options.single ?? null
    this.layered = options.layered === true
    // 层主序在构造期定型（D1=A：single 整体先于 general；independent 模式只含 single 层；旧单树 = 单层无层标注）
    this.layerDefs = this.single !== null
      ? this.single.mode === "independent"
        ? [{ plan: this.single.plan, layer: "single", layerLabel: this.single.label, slotKey: `single:${this.single.label}` }]
        : [
            { plan: this.single.plan, layer: "single", layerLabel: this.single.label, slotKey: `single:${this.single.label}` },
            { plan: this.plan, layer: "general", slotKey: "general" },
          ]
      : this.layered
        ? [{ plan: this.plan, layer: "general", slotKey: "general" }]
        : [{ plan: this.plan, slotKey: "" }]
    this.hasIntentLayer = this.layerDefs.some((d) => (intentsOf(d.plan)?.length ?? 0) > 0)
    this.needsEndPhase = this.layerDefs.some(d => readsEndPhase(d.plan))
    this.hasHandPolicy = this.layerDefs.some(d => d.plan.handPolicy !== undefined || intentsOf(d.plan)?.some(node => node.handPolicy !== undefined))
    this.gameData = options.gameData
    const index = skillIndexes.get(options.gameData) ?? buildSkillTypeIndex(options.gameData)
    skillIndexes.set(options.gameData, index)
    this.skillTypeIndex = index
    // D2（2026-10-26 修订）：fallback 归**末层**——组合模式 = General，general-only = General，
    // 旧单树 = 唯一计划；Single 的 fallback 不遮蔽它（用例见 plan-player-io.test.ts 两层组合一节）
    this.fallbackBaseline = this.fallbackPlan().fallback.policy === "baseline"
      ? options.fallbackBaselinePolicy ?? new BaselinePolicy()
      : null
    this.opponentDeckCards = options.opponentDeckCards
    this.oppEstimateTracker = options.opponentDeckCards
      ? new OpponentEstimateTracker(options.opponentDeckCards)
      : undefined
    // P2-7：collector 是 infoFlow 的**唯一装配点**（含 exception 兜底条目），
    // 供给器取走缓冲 ⇒ 归属「上一决策点之后、本决策点之前」（口径见 trace.ts）
    this.collector = new PlanTraceCollector(options.trace, () => this.takeInfoFlow(), () => this.takeOppCardPlayedDefIds())
    this.leanTrace = options.traceSignatures === "lean"
    this.captureBoundarySnapshots = options.captureBoundarySnapshots === true
    this.evolutionV3 = options.evolutionV3 === true
    this.intentExecutionPolicy = options.intentExecutionPolicy ?? "default"
    // V3 opt-in 的己方手牌轨迹（依赖边界 sidecar 才有落盘载体）
    this.ownHandObserver = options.captureOwnHandObservation === true && this.captureBoundarySnapshots
      ? new OwnHandObserver(options.side)
      : undefined
    this.tracePortfolioId = options.trace.portfolioId
    this.traceGameVersion = options.trace.gameVersion
    this.traceSeed = options.trace.seed ?? undefined
    // 路线 A P0：生效门控配置（缺省 enabled=false；未注入内部 state 时静默降级）
    this.searchGate = resolveSearchGateConfig(options.searchGate)
    // 搜索随机源：显式派生值优先；否则从 trace.seed 走同一份完整派生清单
    // （含域碰撞重派生），不单独再调 deriveSeed，也不读骰流。
    this.searchSeed = options.searchSeed
      ?? (typeof options.trace.seed === "number"
        ? deriveGameSeeds(options.trace.seed).seeds.search
        : undefined)
    // spend-planner P2：生效规划器配置（缺省 enabled=false ⇒ 零行为 delta，§9 的参数表缺省）
    this.spendGate = resolveSpendGateConfig(options.spendGate)
    this.turnSolver = resolveTurnSolverOptions(options.turnSolver)
    this.relaxedDiceGuard = options.relaxedDiceGuard === true
    if (this.turnSolver.enabled && (this.searchGate.enabled || this.spendGate.enabled || this.relaxedDiceGuard || options.fallbackBaselinePolicy !== undefined)) {
      throw new Error("turnSolver cannot run alongside external search, spend overrides, relaxedDiceGuard, or a custom fallback")
    }
  }

  /** fallback 的来源（D2 修订）：恒取**末层**——组合模式 = General，general-only 与旧单树同理；
   * opening 三节与 selectCard 不出自本函数（它们逐层下探，见 chooseActiveCharacter /
   * chooseMulligan / chooseRerollDice / chooseCard） */
  private fallbackPlan(): AnyGamePlanV1V2 {
    return this.layerDefs[this.layerDefs.length - 1]!.plan
  }

  /** opening 决策点的层标注（组合模式 = single 层；层化 general-only = general 层；旧单树模式不设，键无前缀） */
  private openingLayerTag(layer: IntentLayerDef): { layer?: RuleLayer; layerLabel?: string } {
    return layer.layer !== undefined
      ? { layer: layer.layer, ...(layer.layerLabel !== undefined ? { layerLabel: layer.layerLabel } : {}) }
      : {}
  }

  notify(notification: Notification) {
    // P2-7：先收 mutation（引擎恒同拍送 state + mutation；同拍 state 只用于 var 项的
    // 归属解析），再更新本拍 state。
    this.captureInfoFlow(notification.mutation, notification.state)
    // opp.estimate.*：同一 mutation 流喂揭示跟踪（never-throw，opp-estimate.ts 口径）
    this.oppEstimateTracker?.track(notification.mutation, this.side === 0 ? 1 : 0)
    const state = notification.state
    if (!state) return
    this.latestState = state
    this.endPhaseSnapshot = undefined
    // B8：回合首位行动者快照——**回合号**变化才记（行动窗切换不改写；见字段声明处注）
    const snapshot = roundFirstMoverSnapshotOf({
      roundNumber: state.roundNumber,
      currentTurn: state.currentTurn,
      previousRoundNumber: this.roundFirstMoverRound,
    })
    if (snapshot !== null) {
      this.roundFirstMoverRound = state.roundNumber
      this.roundFirstMover = snapshot.roundFirstMover
    }
    // V3 opt-in：己方手牌轨迹——必须在**任何**手牌事件之前确立起手读数，
    // 故位置在 mutation 捕获之后、边界捕获之前（mutation 已由 captureInfoFlow 记入观察器）。
    this.ownHandObserver?.observeState(state)
    // 边界 sidecar：round-end 必须在回合切换清零前捕获（phase === END 时 currentTurn 可能已切回 0）
    if (this.captureBoundarySnapshots && state.roundNumber >= 1 && state.phase === PbPhaseType.END) {
      this.captureBoundarySnapshot(state, "round-end")
    }
    const key = `${state.roundNumber}:${state.currentTurn}`
    if (key !== this.turnKey) {
      this.turnKey = key
      this.actionsTakenThisTurn = 0
      // 回合作用域的序列状态清零（F1 turnFlags / F2 动作史；复位点与计数同址）。
      // **注意**：整局计数（F6 / L1-10 的 cardPlayedThisGame / tuningsThisGame /
      // oppCardPlayedThisGame）**不在此列**——它们是对局作用域，回合切换不清零。
      this.turnFlags.clear()
      this.lastActionCase = null
      this.skillUsedThisTurn.clear()
      this.cardPlayedThisTurn.clear()
      // L1-9：本回合已花骰数（`self.diceSpentThisTurn`）与 `budget` 硬闸的读数——
      // **回合作用域**，与上面三项同址清零（它**不是** F6 的整局计数）。
      // L1-9 收尾批：清零前若计数器非 0 ⇒ 置"窗口已切换"待落位（回放侧的归零点；
      // 计数器本就是 0 时归零不携带信息，不置位 ⇒ trace 形状最小增量）。注意复位键是
      // `roundNumber:currentTurn`：**对手的行动窗口**同样触发复位（currentTurn 翻走再翻回），
      // 而回放只看得到本侧决策点 ⇒ 必须显式落键，不能只靠"前后两点键是否相同"推断。
      if (this.diceSpentThisTurn !== 0) this.diceSpentResetPending = true
      this.diceSpentThisTurn = 0
    }
    // 边界 sidecar：round-action-start 在回合切换清零之后捕获该回合首个 ACTION 快照
    if (this.captureBoundarySnapshots && state.roundNumber >= 1 && state.phase === PbPhaseType.ACTION) {
      this.captureBoundarySnapshot(state, "round-action-start")
    }
    if (state.winner !== undefined || state.phase === PbPhaseType.GAME_END) {
      this.finished = {
        winner: state.winner === undefined ? null : (state.winner as 0 | 1),
        rounds: state.roundNumber,
      }
    }
  }

  // ── P2-7：mutation 流捕获（信息价值白名单 + 捕获时折叠 + 段上限）──────────

  /**
   * 把本拍送达的 mutation 按白名单收进滚动缓冲。**捕获时即折叠**：连续同键
   * （kind/who/defId/area/reason/toArea/toWho/varName/dir）合并 count、`var` 记首尾值、
   * 每段至多 {@link MAX_INFO_FLOW_ITEMS} 条真实项（超出聚成 `kind:"more"` 标记）。
   *
   * **never-throw 不变量**：任何异常 ⇒ 本次捕获整体放弃（缓冲维持异常前状态），
   * 绝不向引擎抛错；归因失败不影响决策与确定性。
   *
   * 白名单与排除面见 trace.ts `PlanTraceEntry.infoFlow` 的口径注释（单一来源）。
   */
  private captureInfoFlow(
    mutations: Notification["mutation"] | undefined,
    state: PbViewState | undefined,
  ): void {
    if (!mutations || mutations.length === 0) return
    // 变量项所属玩家索引（惰性：本拍真有 var mutation 才扫 state）
    let whoIndex: ReadonlyMap<number, 0 | 1> | null = null
    const whoOf = (entityId: number): 0 | 1 | undefined => {
      if (state === undefined) return undefined
      whoIndex ??= buildInfoFlowWhoIndex(state)
      return whoIndex.get(entityId)
    }
    try {
      for (const em of mutations) {
        const m = em?.mutation
        if (!m) continue
        switch (m.$case) {
          case "createEntity":
            this.captureCreateEntity(m.value)
            break
          case "removeEntity":
            this.captureRemoveEntity(m.value)
            break
          case "moveEntity":
            this.captureMoveEntity(m.value)
            break
          case "modifyEntityVar":
            this.captureModifyEntityVar(m.value, whoOf)
            break
          default:
            // 其余 $case 一律忽略（damage / applyAura / resetDice / handleEvent / …）
            break
        }
      }
    } catch {
      // never-throw：归因是旁路读数，失败不得影响决策
    }
  }

  /** createEntity：全部入白名单（含造牌入手）；顺带把引擎暴露的初值种入变量表（var 的 from 依赖它） */
  private captureCreateEntity(v: {
    who: number
    where: number
    entity: { id: number; definitionId: number; variableName?: string; variableValue?: number } | undefined
  }): void {
    const entity = v.entity
    if (entity !== undefined && entity.variableName !== undefined && entity.variableValue !== undefined) {
      this.infoFlowVarValues.set(infoFlowVarKey(entity.id, entity.variableName), entity.variableValue)
    }
    const area = INFO_FLOW_AREA_NAMES[v.where]
    // V3 opt-in：本侧 hand 区的造牌入手也是一条"见过"通道（与 infoFlow 同一捕获点）
    this.ownHandObserver?.observeCreate({
      who: v.who === 1 ? 1 : 0,
      where: v.where,
      entityId: entity?.id,
      definitionId: entity?.definitionId,
    })
    this.pushInfoFlowItem({
      kind: "create",
      who: v.who === 1 ? 1 : 0,
      defId: entity?.definitionId ?? 0,
      ...(area !== undefined ? { area } : {}),
    })
  }

  /** removeEntity：reason ≠ UNSPECIFIED 全套因果入白名单（dispose/弃置/打出/调和/溢出/顶替） */
  private captureRemoveEntity(v: {
    who: number
    where: number
    entity: { id: number; definitionId: number } | undefined
    reason: number
  }): void {
    const reason = INFO_FLOW_REMOVE_REASONS[v.reason]
    if (reason === undefined) return
    const area = INFO_FLOW_AREA_NAMES[v.where]
    const item: InfoFlowItem = {
      kind: "remove",
      who: v.who === 1 ? 1 : 0,
      defId: v.entity?.definitionId ?? 0,
      ...(area !== undefined ? { area } : {}),
      reason,
    }
    // L1-10（F6）：整局计数——对手**可见**的打出/弃置。判据 = trace.ts 的
    // `isOppRevealedPlay`（与 infoFlow 同一口径、同一实现）；计数在**折叠/护栏之前**
    // 逐事件做 ⇒ 12 项护栏丢弃的项也照常计数（执行期读数不受 infoFlow 体积护栏影响）。
    // 同实体去重（任务 6）：这张牌若先前从手牌 move 上场时已计过，本次离场不再 +1。
    this.countOppCardPlayed(item, v.entity?.id)
    this.pushInfoFlowItem(item)
  }

  /**
   * moveEntity：draw / steal / swap / undraw / switch（流转）+ equip / createSupport（装备 /
   * 支援 / 天赋牌从手牌公开上场）。后者同时是 L1-10 对手出牌计数的第二通道（见方法内注记）。
   */
  private captureMoveEntity(v: {
    fromWho: number
    fromWhere: number
    toWho: number
    toWhere: number
    entity: { id: number; definitionId: number } | undefined
    reason: number
  }): void {
    const reason = INFO_FLOW_MOVE_REASONS[v.reason]
    if (reason === undefined) {
      // 非白名单流转（unequip / unsupport / other）：已计数的对手装备 / 支援被卸下或移回
      // 手牌 ⇒ 清除"已计数实体"标记，之后再次从手牌打出才能重新计数（本次本身不计数）。
      if (v.toWhere === PbEntityArea.HAND && v.entity?.id !== undefined) {
        this.oppCountedCardEntities.delete(v.entity.id)
      }
      return
    }
    const area = INFO_FLOW_AREA_NAMES[v.fromWhere]
    const toArea = INFO_FLOW_AREA_NAMES[v.toWhere]
    // 起手换牌窗口（2026-10-26 证据可读性批）：只收**本人 side** 的 reason=switch moves，
    // 供回写到 switchHands 条目（口径见 PlanTraceEntry.mulligan）。独立于 infoFlow 的
    // 折叠/12 项护栏 ⇒ 换牌读数不会被挤出；对手 side 天然不进来（其 defId 亦为 0）。
    if (this.pendingMulligan !== null && reason === "switch" && v.fromWho === this.side) {
      const defId = v.entity?.definitionId ?? 0
      if (v.fromWhere === PbEntityArea.HAND && v.toWhere === PbEntityArea.PILE) {
        this.handSwapOut.push(defId)
      } else if (v.fromWhere === PbEntityArea.PILE && v.toWhere === PbEntityArea.HAND) {
        this.handSwapIn.push(defId)
      }
    }
    // V3 opt-in：本侧手牌流入/流出事件（观察器内部按 side、方向与 reason 分桶；
    // 与上面的 handSwapIn/Out 缓冲是**同一事实的两份读数**，不重复计数——观察器
    // 按 reason === "switch" 单独记 mulliganDrawn，故这里不再另调一个入口）
    this.ownHandObserver?.observeMove({
      fromWho: v.fromWho === 1 ? 1 : 0,
      fromWhere: v.fromWhere,
      toWho: v.toWho === 1 ? 1 : 0,
      toWhere: v.toWhere,
      definitionId: v.entity?.definitionId,
      reason: reason ?? null,
      isMulliganWindow: this.pendingMulligan !== null,
    })
    const item: InfoFlowItem = {
      kind: "move",
      who: v.fromWho === 1 ? 1 : 0,
      defId: v.entity?.definitionId ?? 0,
      ...(area !== undefined ? { area } : {}),
      reason,
      ...(toArea !== undefined ? { toArea } : {}),
      toWho: v.toWho === 1 ? 1 : 0,
    }
    // L1-10（F6）：整局计数——对手从手牌**公开打出**装备 / 支援（`moveEntity` reason =
    // equip / createSupport，来源区 = hand、落点 = 角色区 / 支援区）。判据 = trace.ts 的
    // `isOppRevealedPlay`（与 remove 侧同一实现、同一可见性口径）。
    // **同实体去重**（任务 6）：计数在实体身份上去重（`oppCountedCardEntities`）——同一张牌
    // 从手牌上场计一次后，之后同实体被 remove（target-of-support / 弃置等）不再 +1；
    // 一次出牌引擎只走一条通道（事件牌 = remove；装备 / 支援 = move；同定义顶替走
    // remove equip/support-overridden），因此 remove 与 move 不会对同一张牌各计一次。
    const entityId = v.entity?.id
    this.countOppCardPlayed(item, entityId)
    // 装备 / 支援被移回手牌（如 unequip / unsupport 等非计数 move 在函数顶部的
    // reason === undefined 分支同样清标记）：允许之后重新打出时再次计数。
    if (entityId !== undefined && v.toWhere === PbEntityArea.HAND) {
      this.oppCountedCardEntities.delete(entityId)
    }
    this.pushInfoFlowItem(item)
  }

  /**
   * L1-10（F6）/ 任务 6：对手可见打出 / 弃置的计数提交（remove 与 move 两条通道共用、
   * 唯一实现）。判据 = trace.ts 的 `isOppRevealedPlay`；在同实体实例上去重：
   * - 实体已计过（例如从手牌 move 上场时已 +1）⇒ 本次 remove 不再 +1（避免同一张牌
   *   "上场计一次、之后被顶替 / 弃置又计一次"）；
   * - 首次计数的实体记入集合；从场上移回手牌时由调用方从集合移除，允许重新打出再次计数；
   * - 计数同时把 defId 追加进本段精确增量缓冲（`oppCardPlayedDefIds`，trace 落盘、回放消费）。
   */
  private countOppCardPlayed(item: InfoFlowItem, entityId: number | undefined): void {
    if (item.who === this.side) return
    if (!isOppRevealedPlay(item, this.side === 0 ? 1 : 0)) return
    if (entityId !== undefined && this.oppCountedCardEntities.has(entityId)) return
    const defId = item.defId ?? 0
    this.oppCardPlayedThisGame.set(defId, (this.oppCardPlayedThisGame.get(defId) ?? 0) + 1)
    this.oppCardPlayedDefIds.push(defId)
    if (entityId !== undefined) this.oppCountedCardEntities.add(entityId)
  }

  /**
   * modifyEntityVar：除 digest 状态行已逐点渲染的 `health` / `aura` / `alive` 外全部变量。
   *
   * 两道**信息价值闸**（体积护栏的一半，另一半是折叠）：
   * ① **无变化不记**：`prev` 已知且等于新值（引擎大量「重算并回写同值」，如桓那兰那
   *    count / 立本 collected 每拍回写 0）⇒ 纯噪声，记下来只会把真信号挤进 `…+N`；
   * ② 变量表照常前移（跳过项也要更新 prev，否则下一拍会误报 `?→x`）。
   *
   * `from` = 段前已知值（变量表现值；未知 ⇒ 省略，渲染 `?`），`to` = 本拍新值；
   * `who` 经同拍 state 索引解析（EM 无 who；解析不到就不加侧前缀）。
   */
  private captureModifyEntityVar(
    v: {
      entityId: number
      entityDefinitionId: number
      variableName: string
      variableValue: number
      direction: number
    },
    whoOf: (entityId: number) => 0 | 1 | undefined,
  ): void {
    if (INFO_FLOW_VAR_SKIP.has(v.variableName)) return
    const key = infoFlowVarKey(v.entityId, v.variableName)
    const prev = this.infoFlowVarValues.get(key)
    this.infoFlowVarValues.set(key, v.variableValue)
    if (prev !== undefined && prev === v.variableValue) return
    const who = whoOf(v.entityId)
    this.pushInfoFlowItem({
      kind: "var",
      ...(who !== undefined ? { who } : {}),
      defId: v.entityDefinitionId,
      varName: v.variableName,
      ...(prev !== undefined ? { from: prev } : {}),
      to: v.variableValue,
      ...(v.direction === PbModifyDirection.INCREASE
        ? { dir: "up" as const }
        : v.direction === PbModifyDirection.DECREASE
          ? { dir: "down" as const }
          : {}),
    })
  }

  /**
   * 折叠入缓冲：与段尾同键 ⇒ 合并（count++；`var` 末值前移、首值保留段首），
   * 否则在护栏内追加；护栏满则只累计丢弃数（flush 时成 `kind:"more"` 标记）。
   */
  private pushInfoFlowItem(item: InfoFlowItem): void {
    const last = this.infoFlow[this.infoFlow.length - 1]
    if (last !== undefined && infoFlowFoldKey(last) === infoFlowFoldKey(item)) {
      last.count = (last.count ?? 1) + 1
      if (item.kind === "var") {
        if (last.from === undefined && item.from !== undefined) last.from = item.from
        last.to = item.to
      }
      return
    }
    if (this.infoFlow.length >= MAX_INFO_FLOW_ITEMS) {
      this.infoFlowDropped++
      return
    }
    this.infoFlow.push(item)
  }

  /**
   * infoFlow 供给器（collector 每次写入条目调用一次，**唯一取数点**）：取走本段缓冲并清零。
   * 段内无白名单事件 ⇒ 返回 undefined（键不落盘，旧产物形状逐字节不变）；有溢出 ⇒
   * 追加一条 `kind:"more"` 标记（渲染 `…+N`）。
   */
  private takeInfoFlow(): InfoFlowItem[] | undefined {
    if (this.infoFlow.length === 0) {
      this.infoFlowDropped = 0
      return undefined
    }
    const items = this.infoFlow
    const dropped = this.infoFlowDropped
    this.infoFlow = []
    this.infoFlowDropped = 0
    return dropped > 0 ? [...items, { kind: "more", count: dropped }] : items
  }

  /**
   * L1-10（任务 6）精确增量供给器：取走本段新计入 `oppCardPlayedThisGame` 的 defId 缓冲。
   * 无新计入也返回**空数组**（而不是 undefined）⇒ trace 键照常落盘，回放侧据此区分
   * "新 trace 本段无新计入"与"旧 trace 无此键（回退 infoFlow 派生）"。
   */
  private takeOppCardPlayedDefIds(): number[] {
    const out = this.oppCardPlayedDefIds
    this.oppCardPlayedDefIds = []
    return out
  }

  /** 当前玩家视角 state 的签名（oracle 对齐用）；无 state 时为 undefined */
  private sig(): string | undefined {
    return this.latestState ? planStateSignature(this.latestState) : undefined
  }

  /**
   * trace 条目的 state 签名来源（t21 / F1 裁定方案 A）。
   *
   * 口径（F1-DECISION §2–§3）：实验状态 = **引擎发起 action RPC 时的权威 `GameState`**。
   * `latestState` 只是最后一次 `notify` 的视图；在 reroll 边界上引擎可能停在一个**从未
   * notify** 的状态上，此时 `latestState` 描述的是日志里不存在的中间态（t18 证据：
   * 3 个条目在全部暂停点零匹配，差异含对手手牌/牌库/支援/骰子数）。
   *
   * 因此：
   * - `method === "action"` 且已注入内部状态通道（`attachGameContext`）⇒ 签名
   *   `planStateSignature(exposeState(side, stateProvider()))`，与 state log 的暂停点同源；
   * - 其余情形（非 action 条目 / 未注入通道 / 通道抛错或给出非 action 相位）⇒ 沿用旧的
   *   `sig()`（`latestState`），维持历史调用方与旧产物兼容。
   *
   * 只读：**不写** `latestState`，不参与规则求值、`decisionView`、动作选择或任何 gate；
   * 通道异常绝不外抛（never-throw：诊断字段不得让决策失败）。
   */
  private stateSignatureForTrace(method: PlanTraceEntry["method"]): string | undefined {
    const fromView = this.sig()
    if (this.turnSolver.enabled || method !== "action" || this.stateProvider === undefined) return fromView
    try {
      const authoritative = this.stateProvider()
      if (!authoritative || authoritative.phase !== "action") return fromView
      return planStateSignature(exposeState(this.side, authoritative))
    } catch {
      return fromView
    }
  }

  /**
   * 决策侧可见读数（2026-10-26 证据可读性批；P0-3 2026-11-03 升到 v2）：本人骰面短名 +
   * 本人手牌 defId + 对手可见计数 + 己方三名角色的 hp/energy/maxEnergy/附着状态与装备。
   * 数据源 = **本决策时刻**送达的 `PbViewState`（不是 state log 反查、不是后续 action 快照）
   * ⇒ 对 rerollDice / 起手 chooseActive 这类"暂停点不在 state log 快照里"的决策点也成立。
   * `remainingActions` 只由 action 决策点传入（`validActions.length`；其它方法传 null 且
   * 不落键）。never-throw：无 state 返回 undefined（条目省略该键）。
   *
   * **畸形视图**（空 / 半填的 `player[side]`，如 `{ player: [{}, {}] }`）：必需字段
   * （本人 `dice` / `handCard`、对手 `dice` / `handCard` 的计数来源）取不到 ⇒ 整个键缺省；
   * 己方角色读数取不到 ⇒ 只省略 v2 的 `self` 段（v1 核心仍如实落）。两种情形都**不用**
   * 空数组 / 0 顶替——补值会被读成"当时确实没有骰子 / 手牌 / 角色"。
   */
  private decisionViewOf(remainingActions: number | null): DecisionView | undefined {
    const state = this.latestState
    if (state === undefined || state === null) return undefined
    const players = (state as { player?: unknown }).player
    if (!Array.isArray(players)) return undefined
    const self = players[this.side]
    const opp = players[this.side === 0 ? 1 : 0]
    if (!isViewRecord(self) || !isViewRecord(opp)) return undefined
    const dice = self.dice
    const handCard = self.handCard
    if (!Array.isArray(dice) || !dice.every((d) => typeof d === "number")) return undefined
    if (!Array.isArray(handCard)
      || !handCard.every((c) => isViewRecord(c) && typeof c.definitionId === "number")) return undefined
    // 对手只落数量：两张数组缺一即无法区分"0 张"与"没暴露"
    if (!Array.isArray(opp.dice) || !Array.isArray(opp.handCard)) return undefined
    const characters = Array.isArray(self.character) && self.character.every(isViewCharacterLike)
      ? self.character
      : undefined
    return {
      viewVersion: 2,
      dice: (dice as number[]).map((d) => diceTypeNameOf(d)),
      hand: (handCard as Array<{ definitionId: number }>).map((c) => c.definitionId),
      opp: { dice: opp.dice.length, hand: opp.handCard.length },
      ...(characters !== undefined ? {
        self: characters.map((c) => ({
          defId: c.definitionId,
          hp: c.health,
          energy: c.energy,
          maxEnergy: c.maxEnergy,
          status: c.entity.filter((e) => e.type === PbEntityType.STATUS).map((e) => e.definitionId),
          equipment: c.entity.filter((e) => e.type === PbEntityType.EQUIPMENT).map((e) => e.definitionId),
        })),
      } : {}),
      ...(remainingActions !== null ? { remainingActions } : {}),
    }
  }

  /**
   * 把起手换牌窗口内实际观测到的换出/换入回写到 pending 的 switchHands 条目上
   * （口径见 `PlanTraceEntry.mulligan`）。在下一条条目写入**之前**调用：此时独立缓冲里
   * 只有"上一决策点之后"的换牌事件。无 pending ⇒ 清空缓冲（窗口外不积数据）。
   */
  private flushMulliganEvidence(): void {
    const pending = this.pendingMulligan
    const out = this.handSwapOut
    const inHand = this.handSwapIn
    this.pendingMulligan = null
    this.handSwapOut = []
    this.handSwapIn = []
    if (pending === null) return
    pending.entry.mulligan = {
      removedFromHand: [...out],
      drawnIntoHand: [...inHand],
      matchesRequested: pending.requested === null
        ? null
        : sameDefIdMultiset(pending.requested, out),
    }
  }

  /** 统一注入 stateSignature 后写入 collector（lean 模式改注 sigHash 指针） */
  private addTrace(entry: Parameters<PlanTraceCollector["add"]>[0]): void {
    if (this.shadow) {
      this.shadowRule = entry.matchedRule
      this.shadowUncertain ||= entry.fallbackPolicy === "exception_default" || entry.fallbackPolicy === "no_valid_action" || !!entry.notes?.some(note => note.includes("exception"))
      return
    }
    // 1) 先结算上一决策点的起手换牌证据（换牌事件在"上一条目之后、本条目前"到达）
    this.flushMulliganEvidence()
    // 2) 决策时刻的可见读数（本人骰面 / 手牌 / 己方角色资源；lean 模式同样落 = 判读不依赖
    //    state log 反查）。remainingActions 只对 action 决策点有意义（见 decisionViewOf）。
    const view = this.decisionViewOf(entry.method === "action" ? entry.candidateCount : null)
    const chosenCard = entry.chosen?.cardDefId
    // A probabilistic/failed shadow cannot authorize a veto; record its abstention on the card actually played.
    if (entry.method === "action" && this.tacticalReading?.decision === "rule_chain" && entry.chosen?.actionCase === "playCard" &&
        chosenCard !== undefined && guardCardDefId(chosenCard) && !entry.tacticalSolver && !this.tacticalReading.guards?.some(g => g.cardDefId === chosenCard && g.decision !== "block")) {
      this.tacticalReading.guards = [...this.tacticalReading.guards ?? [], {cardDefId: chosenCard, decision: "abstain", reason: "unsupported-shadow", outcomes: 0}]
    }
    const enriched = { ...(view !== undefined ? { decisionView: view } : {}),
      ...(this.candPredicateReads !== undefined && this.candPredicateReads.evaluated > 0
        ? { candPredicateReads: { ...this.candPredicateReads, byField: { ...this.candPredicateReads.byField } } }
        : {}),
      ...(this.needsEndPhase && this.endPhaseSnapshot && entry.method === "action" ? { endPhaseSnapshot: this.endPhaseSnapshot } : {}),
      ...(entry.method === "action" && this.tacticalReading ? { tacticalSolver: this.tacticalReading } : {}),
      ...(entry.method === "action" && this.diceGuardReading?.length ? { diceGuard: this.diceGuardReading } : {}),
      ...(entry.method === "action" && this.localSearchReading ? { localSearch: this.localSearchReading } : {}),
      ...entry }
    // 签名来源唯一：action 条目优先权威 RPC 状态（t21），其余沿用 latestState 视图。
    // full 与 lean 必须用**同一个**字符串（lean 只把它换成哈希指针），否则两种模式会
    // 指向不同状态来源（F1-DECISION §3 第 2 条）。
    const signature = this.stateSignatureForTrace(entry.method)
    let stored: PlanTraceEntry
    if (this.leanTrace) {
      // lean：整份签名压缩为短哈希指针（消费侧经 sig-backfill 从 state log 反查）。
      // 签名照常计算（对齐基准不变），只是不内嵌进条目——省 ~85% trace 字节。
      stored = this.collector.add({
        ...(signature !== undefined ? { sigHash: sigHashOf(signature) } : {}),
        ...enriched,
      })
    } else {
      stored = this.collector.add({ stateSignature: signature, ...enriched })
    }
    // 3) 起手 switchHands ⇒ 开一个换牌证据窗口（异常兜底档不开：失败信号不得被洗成"换牌读数"）
    if (entry.method === "switchHands"
      && (entry as { fallbackPolicy?: string }).fallbackPolicy !== "exception_default"
      && this.isOpeningSwitchHands()) {
      this.pendingMulligan = { entry: stored, requested: entry.chosen?.removedDefIds ?? null }
    }
  }

  /**
   * 决策时刻的 opp.threat.* 读数快照（仅 action 条目使用）。
   * 铁律沿用：任何异常或无数据都返回 undefined（条目省略该字段），
   * 绝不向引擎抛错；纯查表计算，不影响确定性。
   *
   * L1-8（2026-10-09）：另落多步上界（N=2/3）与后验腿读数。后验快照（oppEstimateSnapshot，
   * 与 `oppEstimate` 条目键**同一实例同一口径**）只在存在时传入；不存在 ⇒ lethalPPost /
   * burstPPost 逐位等于静态值，**故不落键**（避免与 lethalP / burstP 重复占字节）。
   */
  private threatSnapshot(): PlanTraceEntry["threat"] | undefined {
    try {
      const state = this.latestState
      if (!state) return undefined
      const self = state.player[this.side]
      const opponent = state.player[this.side === 0 ? 1 : 0]
      if (!self || !opponent) return undefined
      const damageMap = loadSkillDamageMap()
      const posterior = this.oppEstimateSnapshot(state)
      const threat: NonNullable<PlanTraceEntry["threat"]> = {}
      const maxDamage = resolveThreatField("maxDamage", self, opponent, this.gameData, damageMap)
      if (typeof maxDamage === "number") threat.maxDamage = maxDamage
      const lethal = resolveThreatField("lethal", self, opponent, this.gameData, damageMap)
      if (typeof lethal === "boolean") threat.lethal = lethal
      const lethalP = resolveThreatField("lethalP", self, opponent, this.gameData, damageMap)
      if (typeof lethalP === "number") threat.lethalP = lethalP
      const burstReady = resolveThreatField("burstReady", self, opponent, this.gameData, damageMap)
      if (typeof burstReady === "boolean") threat.burstReady = burstReady
      const burstP = resolveThreatField("burstP", self, opponent, this.gameData, damageMap)
      if (typeof burstP === "number") threat.burstP = burstP
      const maxDamageAfterSwitch = resolveThreatField("maxDamageAfterSwitch", self, opponent, this.gameData, damageMap)
      if (typeof maxDamageAfterSwitch === "number") threat.maxDamageAfterSwitch = maxDamageAfterSwitch
      const within2 = resolveThreatField("maxDamageWithinActions.2", self, opponent, this.gameData, damageMap)
      if (typeof within2 === "number") threat.maxDamageWithinActions2 = within2
      const within3 = resolveThreatField("maxDamageWithinActions.3", self, opponent, this.gameData, damageMap)
      if (typeof within3 === "number") threat.maxDamageWithinActions3 = within3
      if (posterior) {
        const lethalPPost = resolveThreatField("lethalPPost", self, opponent, this.gameData, damageMap, undefined, posterior)
        if (typeof lethalPPost === "number") threat.lethalPPost = lethalPPost
        const burstPPost = resolveThreatField("burstPPost", self, opponent, this.gameData, damageMap, undefined, posterior)
        if (typeof burstPPost === "number") threat.burstPPost = burstPPost
      }
      return Object.keys(threat).length > 0 ? threat : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 决策时刻的 opp.estimate.* compact 快照（仅 action 条目使用；trace 键 `oppEstimate`）。
   * 与 threatSnapshot 同一铁律，但走 **spread-guard**：无跟踪器（未注入对手牌表）/
   * 任何异常 ⇒ `{}`（条目键面逐字节不变，intent 键面冻结测试的既有惯例）；
   * 剥离 remainingCopies 映射（体积）。
   */
  private oppEstimateTraceFields(): Pick<PlanTraceEntry, "oppEstimate"> {
    try {
      const state = this.latestState
      if (!state) return {}
      const snap = this.oppEstimateSnapshot(state)
      return snap ? { oppEstimate: compactEstimateSnapshot(snap) } : {}
    } catch {
      return {}
    }
  }

  async rpc(request: RpcRequest): Promise<RpcResponse> {
    const rpc = request.request
    if (!rpc) {
      throw new Error("Missing RPC request envelope")
    }
    switch (rpc.$case) {
      case "action":
        return createRpcResponse("action", await this.choosePlanAction(rpc.value.action))
      case "chooseActive":
        return createRpcResponse("chooseActive", {
          activeCharacterId: this.chooseActiveCharacter(rpc.value.candidateIds),
        })
      case "switchHands":
        return createRpcResponse("switchHands", {
          removedHandIds: this.chooseMulligan(
            rpc.value.handCardDefinitionIds,
            rpc.value.handCardEntityIds,
          ),
        })
      case "rerollDice":
        return createRpcResponse("rerollDice", { diceToReroll: this.chooseRerollDice() })
      case "selectCard":
        return createRpcResponse("selectCard", {
          selectedDefinitionId: this.chooseCard(rpc.value.candidateDefinitionIds),
        })
      default: {
        const _exhaustive: never = rpc
        throw new Error(`Unsupported RPC method: ${String(_exhaustive)}`)
      }
    }
  }

  /** 对局结束后取完整 trace；未结束则 result = "unfinished" */
  getTraceFile(): PlanTraceFile {
    // 末尾兜底：若起手换牌后没有任何后续决策点（异常收束），仍把已观测到的换牌回写
    this.flushMulliganEvidence()
    const result = this.finished === null
      ? "unfinished"
      : this.finished.winner === null
        ? "draw"
        : this.finished.winner === this.side ? "win" : "loss"
    return this.collector.finalize(result, this.finished?.rounds ?? this.latestState?.roundNumber ?? 0)
  }

  /** 对局结束后取回合边界快照 sidecar（未开启 captureBoundarySnapshots 时恒为 null） */
  getBoundarySnapshotsFile(): PlanBoundarySnapshotsFile | null {
    if (!this.captureBoundarySnapshots) return null
    return {
      schema: PLAN_BOUNDARY_SNAPSHOTS_SCHEMA,
      side: this.side,
      planId: this.plan.planId,
      ...(this.tracePortfolioId !== undefined ? { portfolioId: this.tracePortfolioId } : {}),
      ...(this.traceGameVersion !== undefined ? { gameVersion: this.traceGameVersion } : {}),
      ...(this.traceSeed !== undefined ? { seed: this.traceSeed } : {}),
      snapshots: this.boundarySnapshots.map((entry) => ({ ...entry })),
    }
  }

  /** 只读记录边界暂停点快照（never-throw；不写 intentSlots、不推状态机） */
  private captureBoundarySnapshot(state: PbViewState, at: PlanBoundarySliceAt): void {
    const dedupeKey = `${state.roundNumber}:${at}`
    if (this.capturedBoundaries.has(dedupeKey)) return
    this.capturedBoundaries.add(dedupeKey)
    try {
      const stateSignature = planStateSignature(state)
      const sigHash = sigHashOf(stateSignature)
      const runtime = serializeBoundaryRuntimeState({
        roundFirstMover: this.roundFirstMover,
        actionsTakenThisTurn: this.actionsTakenThisTurn,
        gameFlags: this.gameFlags,
        turnFlags: this.turnFlags,
        lastActionCase: this.lastActionCase,
        skillUsedThisTurn: this.skillUsedThisTurn,
        cardPlayedThisTurn: this.cardPlayedThisTurn,
        diceSpentThisTurn: this.diceSpentThisTurn,
        cardPlayedThisGame: this.cardPlayedThisGame,
        tuningsThisGame: this.tuningsThisGame,
        oppCardPlayedThisGame: this.oppCardPlayedThisGame,
        opponentEstimate: this.oppEstimateSnapshot(state),
        // V3 opt-in：己方手牌轨迹（未开启 ⇒ undefined ⇒ 键省略，旧 sidecar 逐字节不变）
        ...(this.ownHandObserver !== undefined ? { ownHandObservation: this.ownHandObserver.snapshot() } : {}),
      })
      const layers: PlanBoundaryLayerSnapshot[] = this.layerDefs.map((spec) => {
        const layer = spec.slotKey as PlanExprLayerKey
        const activePhase = this.selectActivePhase(spec.plan, state)
        const planIntents = intentsOf(spec.plan)
        const rawSlot = this.intentSlots.get(spec.slotKey) ?? emptyIntentSlot()
        const intent = createIntentExprSnapshot({ layer, slot: rawSlot, intents: planIntents })
        return {
          layer,
          planId: spec.plan.planId,
          planVersion: spec.plan.version === "GamePlanV2" ? "GamePlanV2" : "GamePlanV1",
          phaseId: activePhase?.phaseId ?? null,
          ...(intent !== undefined ? { intent } : {}),
        }
      })
      this.boundarySnapshots.push({
        round: state.roundNumber,
        at,
        side: this.side,
        stateSignature,
        sigHash,
        runtime,
        layers,
      })
    } catch {
      // never-throw：边界采样失败不影响对局决策与确定性
    }
  }

  /**
   * 路线 A P0：内部对局上下文装配（与 `PolicyPlayerIO.attachGameContext` **同一约定**，
   * `SandboxRunner.runOne` 的 `attachGameContextIfSupported` 会 duck-type 调用本方法）。
   *
   * 只存 `stateProvider`：门控搜索需要的是**内部 `GameState`**（`ismctsSearch` 的入参，
   * 引擎精确转移用），而 RPC 边界拿到的只是暴露视图（`PbViewState`）。`data` 本类已在
   * options 里持有（`gameData`），故不重复存。
   * 纯读通道：不订阅 mutation、不改任何决策状态。
   */
  attachGameContext(context: { data: GameData; stateProvider: () => GameState }): void {
    if (!this.turnSolver.enabled) this.stateProvider = context.stateProvider
  }

  /** Fork only player-observable decision memory. Never transfer the live game, seed, or collector. */
  private forkShadow(): PlanPlayerIO {
    const copy = new PlanPlayerIO({ side: this.side, plan: this.plan, single: this.single ?? undefined,
      layered: this.layered, evolutionV3: this.evolutionV3, gameData: this.gameData,
      intentExecutionPolicy: this.intentExecutionPolicy,
      opponentDeckCards: this.opponentDeckCards,
      trace: { side: this.side, planId: this.plan.planId, parentPlanId: null, opponentPolicy: "shadow", gameVersion: this.traceGameVersion },
    })
    copy.shadow = true
    copy.oppEstimateTracker = this.oppEstimateTracker?.copy()
    copy.latestState = this.latestState
    copy.turnKey = this.turnKey
    copy.actionsTakenThisTurn = this.actionsTakenThisTurn
    copy.roundFirstMover = this.roundFirstMover
    copy.roundFirstMoverRound = this.roundFirstMoverRound
    copy.lastActionCase = this.lastActionCase
    copy.tuningsThisGame = this.tuningsThisGame
    copy.diceSpentThisTurn = this.diceSpentThisTurn
    copy.diceSpentResetPending = this.diceSpentResetPending
    for (const [key, slot] of this.intentSlots) copy.intentSlots.set(key, { ...slot })
    for (const id of this.gameFlags) copy.gameFlags.add(id)
    for (const id of this.turnFlags) copy.turnFlags.add(id)
    for (const id of this.skillUsedThisTurn) copy.skillUsedThisTurn.add(id)
    for (const id of this.cardPlayedThisTurn) copy.cardPlayedThisTurn.add(id)
    for (const [id, n] of this.cardPlayedThisGame) copy.cardPlayedThisGame.set(id, n)
    for (const [id, n] of this.oppCardPlayedThisGame) copy.oppCardPlayedThisGame.set(id, n)
    // 任务 6：同实体去重状态必须随影子分支拷贝 —— 否则影子若先看到主 IO 已计数的实体被
    // remove，会把它当成新的可见打出再计一次（probe 分支双计）。精确增量缓冲不必拷贝
    // （shadow 的 addTrace 在 `if (this.shadow)` 处直接返回，不写 collector）。
    for (const id of this.oppCountedCardEntities) copy.oppCountedCardEntities.add(id)
    return copy
  }

  // ── action ─────────────────────────────────────────────────────────────

  private async runCardGuardLoop(params: {
    state: PbViewState
    actions: readonly RpcAction[]
    validActions: IndexedAction[]
    validActionList: RpcAction[]
    blocked: Set<number>
    originalShadow: PlanPlayerIO
    shadowRoot: PlanPlayerIO
    shadowChoice: () => Promise<{ chosenActionIndex: number; usedDice: PbDiceType[] } | undefined>
    predicate: (action: RpcAction) => boolean
    probeFn: typeof diceProbeAfterDetailed
    teamTerminal: boolean
    nodesLeft: number
    spendNode: () => boolean
    proposal: (candidateIndex: number, rule?: PlanTraceEntry["matchedRule"]) => { candidateIndex?: number; proposedBy?: TacticalGuardTrace["proposedBy"] }
  }): Promise<{ guards: TacticalGuardTrace[]; validActions: IndexedAction[]; validActionList: RpcAction[] }> {
    const { state, actions, blocked, originalShadow, shadowRoot, shadowChoice, predicate, probeFn, teamTerminal, spendNode, proposal } = params
    let { validActions, validActionList, nodesLeft } = params
    let readUnknownRootPreview = false
    const rootHasUncertainDraw = state.player[this.side].pileCard.length > 0 && actions.some(a => a.action?.$case === "playCard" && a.action.value.cardDefinitionId === 332004)
    const guardActions = !rootHasUncertainDraw ? actions : actions.map(a => a.action?.$case !== "playCard" || a.action.value.cardDefinitionId !== 332004 ? a : ({
      action: a.action, requiredCost: a.requiredCost, autoSelectedDice: a.autoSelectedDice, validity: a.validity, isFast: a.isFast,
      get preview() { readUnknownRootPreview = true; return [] },
    }))
    let before = rootHasUncertainDraw ? originalShadow.forkShadow() : shadowRoot
    const guards: TacticalGuardTrace[] = []
    while (validActions.some(({ action }) => predicate(action))) {
      const choice = before === shadowRoot ? await shadowChoice() : await before.choosePlanAction(guardActions, blocked)
      if (!choice || before.shadowUncertain || readUnknownRootPreview) break
      const action = actions[choice.chosenActionIndex]
      if (!action || action.action?.$case !== "playCard" || !predicate(action)) break
      const cardDefId = action.action.value.cardDefinitionId
      const refusals = new Set<string>()
      const guard = await evaluateCardGuard({ cardDefId,
        teamTerminal,
        retainsTurn: action.isFast || state.player[1 - this.side]?.declaredEnd === true,
        storage: state.player[this.side].support.some(s => s.definitionId === 322008 || s.definitionId === 321011),
        nodesLeft,
        probe: async added => {
          if (!spendNode()) return "unknown"
          nodesLeft = Math.max(0, nodesLeft - 1)
          let readUncertainPreview = false
          const result = await probeFn(state, this.side, actions, action, added, this.gameData, this.traceGameVersion ?? undefined, {
            onUncertainRead: () => { readUncertainPreview = true },
          })
          if (!result.ok) { refusals.add(result.refusal); return "unknown" }
          const probe = result.surface
          const branch = before.forkShadow()
          branch.latestState = probe.state
          const next = await branch.choosePlanAction(probe.actions)
          if (branch.shadowUncertain) return "unknown"
          const selected = probe.actions[next.chosenActionIndex]
          if (readUncertainPreview || (selected?.action?.$case === "playCard" && selected.action.value.cardDefinitionId === 332004 && probe.state.player[this.side].pileCard.length > 0)) {
            refusals.add("hidden-zone-preview"); return "unknown"
          }
          if (!selected || selected.validity !== ActionValidity.VALID) return "unknown"
          if (selected.action?.$case === "declareEnd") return "stop"
          return spendsGeneratedDie(selected, next.usedDice, probe.priorDice) ? "spend" : "unknown"
        },
      })
      guards.push({ ...guard, ...(refusals.size ? { probeRefusals: [...refusals].sort() } : {}), ...proposal(choice.chosenActionIndex, before.shadowRule) })
      if (guard.decision !== "block") break
      const ignored = choice.chosenActionIndex
      validActions = validActions.filter(item => item.index !== ignored)
      validActionList = validActions.map(item => item.action)
      blocked.add(ignored)
      if (!validActions.some(({ action: a }) => predicate(a))) break
      before = originalShadow.forkShadow()
    }
    return { guards, validActions, validActionList }
  }

  private async choosePlanAction(actions: readonly RpcAction[], blocked: Set<number> = new Set()): Promise<{
    chosenActionIndex: number
    usedDice: PbDiceType[]
  }> {
    this.tacticalReading = undefined
    this.diceGuardReading = undefined
    this.localSearchReading = undefined
    this.candPredicateReads = { evaluated: 0, truthy: 0, notEvaluable: 0, byField: {} }
    const allActions: IndexedAction[] = actions.map((action, index) => ({ action, index }))
    const rawValidActions = allActions.filter(({ action }) => action.validity === ActionValidity.VALID)
    // L1-9：执行期**骰预算硬闸**（`GamePlanV1.budget.perTurn[]`，判定与过滤的唯一实现在
    // `diceBudgetGateOf`）。**未声明 `budget` 段 ⇒ `pool === rawValidActions`（同一数组
    // 引用）且 `traceFields` 缺省** ⇒ 下面的一切（匹配 / 分类 / 搜索 / 规划器 / 兜底 /
    // trace 形状）逐字节不变。
    const budgetGate = this.diceBudgetGateOf(rawValidActions)
    let validActions = blocked.size ? budgetGate.pool.filter(item => !blocked.has(item.index)) : budgetGate.pool
    // thenMiss 二分用的裸候选列表（每次决策只摊平一次，分类函数纯读）。
    // L1-9：基准 = **预算过滤后**的候选面（被闸滤掉的耗骰候选在这一拍对树而言就是"不存在"
    // ⇒ 归入 availability 良性桶，而不是 constraint 死规则桶）。
    let validActionList: RpcAction[] = validActions.map(({ action }) => action)
    // P1-5（2026-09-20）：**全量**裸候选（含 validity ≠ VALID 的假候选）——disabled 类
    // 判据（同 actionCase 候选全 DISABLED = 被控）只能从这里读，validActions 已把
    // DISABLED 过滤掉。同一次决策只摊平一次，分类函数纯读。**预算闸不参与本列表**
    // （disabled 是引擎事实，与预算无关）。
    const allActionList: RpcAction[] = allActions.map(({ action }) => action)
    const method = "action" as const
    if (validActions.length === 0) {
      const fallback = actions[0]
      // GamePlanV2：无合法动作的决策点**同样**推进 A–C（判定/边不该因为引擎这一拍
      // 没有可用动作而漏记——max_actions_reached / interrupt 恰是这种时点最可能触发）；
      // 但**不**递增 per-entry 计数（E 步只在动作被实际消费时提交）。无意图层 ⇒ {}，
      // 条目形状与旧产物逐字节一致。
      const intentFields = this.intentFieldsForEarlyExit()
      this.addTrace({
        round: this.latestState?.roundNumber ?? 0,
        turn: this.latestState?.currentTurn ?? 0,
        method,
        phaseId: null,
        candidateCount: 0,
        matchedRule: null,
        fallbackUsed: true,
        fallbackPolicy: "no_valid_action",
        chosen: null,
        threat: this.threatSnapshot(),
      ...this.oppEstimateTraceFields(),
        ...intentFields,
        ...budgetGate.traceFields,
      })
      return { chosenActionIndex: 0, usedDice: (fallback?.autoSelectedDice ?? []) as PbDiceType[] }
    }

    // A–C 步的 note（`intent:exception: …`）：异常兜底路径也带上（never-throw 不变量）
    let intentBundle: IntentStepBundle | null = null
    try {
      const state = this.requireState()
      if (this.needsEndPhase) {
        try {
          this.endPhaseSnapshot = await cachedEndPhaseSnapshot(state, this.side, this.gameData, { openClone: input => openTrustedEndPhaseClone({ ...input, ...(this.traceGameVersion ? { gameVersion: this.traceGameVersion } : {}) }) }, this.traceGameVersion)
        } catch { this.endPhaseSnapshot = { status: "unknown", reason: "projection-error" } }
      }
      // 1-based（含本次决策）；仅在动作真正被消费时提交计数，
      // 避免异常路径计数泄漏导致后续规则看到偏大值
      const actionsSoFar = this.actionsTakenThisTurn + 1
      const matchCtx = this.buildMatchContext(state)

      // 组合链（D1=A）：Single 层整体前置 + General 层；排序语义 = 层主序 +
      // 层内 priority 升序 + 同 priority 保原顺序（rule-chain.ts combinedChain，
      // 与 plan-replay 静态回放共用同一构造，保证键/命中面口径一致）。
      // 每层的"命中 phase"独立判定（各用各计划的 activePhase）；无 single
      // 时退化为单层——layered 开启（portfolio 批跑恒开，任务 0）时该层
      // 带 layer="general"（键带 general: 前缀），否则与旧单树模式逐字节一致。
      const layers = this.layerDefs
      // 每层独立判定命中 phase 并构造该层的求值上下文（ctx.phaseId = 该层 activePhase）
      const layerCtxs: PlanFieldContext[] = []
      const layerPhaseIds: Array<string | null> = []
      for (const spec of layers) {
        const activePhase = this.selectActivePhase(spec.plan, state)
        layerCtxs.push({
          state,
          side: this.side,
          phaseId: activePhase?.phaseId ?? null,
          actionsTakenThisTurn: actionsSoFar,
          gameData: this.gameData,
          opponentDeckCards: this.opponentDeckCards,
          opponentEstimate: this.oppEstimateSnapshot(state),
          candPredicateReads: this.candPredicateReads,
          // 方向五：引擎 VALID 候选（handPolicy / 预算闸之前）供 cand.exists.* 只读求值。
          publicCandidates: rawValidActions.map(({ action }) => action),
          ...this.sequenceFieldContext(),
        })
        layerPhaseIds.push(activePhase?.phaseId ?? null)
      }

      // A) 判定 → B) 边 → C) 多入口恢复（各层独立；stepIntent 是唯一构造点，
      // 与 plan-replay 静态回放同一实现）。任何异常 ⇒ 全部层指针置 null + note。
      // A solver-free copy starts before stepIntent, so the root is advanced exactly once in each branch.
      const wantsShadow = !layers.some(layer => layer.plan.chance !== undefined) && (
        (this.turnSolver.enabled && (rawValidActions.some(({ action }) => isGuardedPlay(action)) || layers.some(layer => intentsOf(layer.plan)?.some(node => node.allowEarlyEndForInitiative)))) ||
        (this.relaxedDiceGuard && !this.turnSolver.enabled && rawValidActions.some(({ action }) => isImmediateDiceProducerPlay(action)))
      )
      const originalShadow = wantsShadow ? this.forkShadow() : null
      const shadowRoot = originalShadow?.forkShadow() ?? null
      intentBundle = this.runIntentStep(layers, layerCtxs)
      // Arm 2（pre-fallback/1）试选必须基于**未经过当前活跃意图 handPolicy 过滤**的合法
      // 候选池重新按目标意图自身 handPolicy 过滤；缺省模式不新增任何变量读取（下方 hand
      // 过滤逻辑保持不变）。
      const preHandValidActions = validActions
      // Apply the same hard exclusions to rule, script, search and fallback candidates.
      const hand = this.hasHandPolicy ? resolveHandPolicy(layers.map((layer, i) => ({
        global: layer.plan.handPolicy, ctx: layerCtxs[i],
        active: intentsOf(layer.plan)?.find(node => node.id === intentBundle?.refs[i]?.intent?.id)?.handPolicy,
      })), matchCtx) : null
      if (hand) {
        validActions = validActions.filter(({ action }) => hand.allows(action))
        validActionList = validActions.map(({ action }) => action)
      }

      const commitTactical = (choice: IndexedAction, trace: TacticalSolverTrace, layerIndex: number) => {
        const usedDice = [...choice.action.autoSelectedDice] as PbDiceType[]
        this.actionsTakenThisTurn = actionsSoFar
        this.noteIntentActionConsumed()
        const { diceSpent, diceSpentReset } = this.recordChosenAction(choice.action, usedDice)
        this.addTrace({ round: state.roundNumber, turn: state.currentTurn, method,
          phaseId: layerPhaseIds[layerIndex] ?? null, candidateCount: validActions.length,
          matchedRule: null, fallbackUsed: false, tacticalSolver: trace,
          chosen: { ...summarizeAction(choice.action, matchCtx), diceSpent, ...(diceSpentReset ? { diceSpentReset: true as const } : {}) },
          ...this.intentFieldsOf(intentBundle!, layerIndex), ...budgetGate.traceFields,
          threat: this.threatSnapshot(), ...this.oppEstimateTraceFields(),
        })
        return { chosenActionIndex: choice.index, usedDice }
      }
      const budget = this.turnSolver.enabled ? tacticalBudgetOf(this.turnSolver) : undefined
      const proposal = (candidateIndex: number, rule?: PlanTraceEntry["matchedRule"]) => ({ candidateIndex, ...(rule ? { proposedBy: {
        scope: rule.scope, priority: rule.priority, ...(rule.layer ? { layer: rule.layer } : {}),
        ...(rule.layerLabel ? { layerLabel: rule.layerLabel } : {}), ...(rule.intentId ? { intentId: rule.intentId } : {}),
      } } : {}) })
      const prior = this.pendingProof
      this.pendingProof = undefined // No lock survives a real RPC without a fresh proof.
      let nativeShadow: Awaited<ReturnType<PlanPlayerIO["choosePlanAction"]>> | undefined
      const shadowChoice = async () => shadowRoot ? (nativeShadow ??= await shadowRoot.choosePlanAction(actions)) : undefined
      if (budget) {
        const reading: TacticalSolverTrace = { version: this.turnSolver.version, decision: "rule_chain", ...(prior ? { revalidation: "released" } : {}) }
        this.tacticalReading = reading
        const opp = state.player[1 - this.side]
        const target = prior?.round === state.roundNumber && opp?.character.some(c => c.id === prior.target && !c.defeated) ? prior.target : undefined
        try {
          const eligible = validActions.some(({ action }) => action.action?.$case !== "declareEnd") || opp?.declaredEnd === true
          if (eligible) {
            const proofInput = { view: state, side: this.side, data: this.gameData, ...(this.traceGameVersion ? { gameVersion: this.traceGameVersion } : {}) }
            const requested = shadowRoot && validActions.some(({ action }) => action.action?.$case === "playCard" && action.action.value.cardDefinitionId === 331802) ? await shadowChoice() : undefined
            const proposed = requested && actions[requested.chosenActionIndex]?.action
            const delayed = !shadowRoot?.shadowUncertain && proposed?.$case === "playCard" && proposed.value.cardDefinitionId === 331802
            const continuations = target !== undefined ? prior?.continuations : undefined
            const direct = previewLethal({ ...proofInput, candidates: validActions, budget, targetId: target })
            if (direct && (!continuations || continuations.some(seq => seq.length === 1 && sameProofAction(seq[0], direct.trace.steps[0]))) &&
              !(direct.trace.targetKind !== "team" && (delayed || (continuations && prior?.targetKind === "team")))) {
              reading.proof = direct.trace
              if (continuations) reading.revalidation = "confirmed"
              if (delayed && requested && direct.trace.targetKind === "team") {
                const guard = await evaluateCardGuard({ cardDefId: 331802, teamTerminal: true, retainsTurn: true, storage: false, nodesLeft: budget.remaining, probe: async () => "unknown" })
                reading.guards = [{ ...guard, ...proposal(requested.chosenActionIndex, shadowRoot?.shadowRule) }]
              }
              return commitTactical(direct.choice, { ...reading, decision: "lethal" }, this.pickIntentLayer(intentBundle))
            }
            const opened = await openCandidateActionClone({ ...proofInput, actions })
            if (opened.ok && (opened.certification.full || opened.certification.candidateChains)) {
              const verifiedSlate = await ownSlateOf(opened.clone)
              // Only roots with one current legal RPC match can be committed. On a later RPC
              // try the surviving prior suffix(es), never use stale indices or unlock-and-tune a required card.
              const roots = (verifiedSlate?.actions ?? []).filter(ref => validActions.filter(({ action }) => proofRpcMatch(action, ref)).length === 1)
              const lockedInstances = new Set(target !== undefined ? prior?.locked.map(card => card.cardId) : [])
              const allowed = continuations ? roots.filter(ref => continuations.some(seq => seq[0] && sameProofAction(seq[0], ref)) &&
                !(ref.type === "elementalTuning" && ref.cardId !== null && lockedInstances.has(ref.cardId))) : roots
              const targetKind = continuations && prior ? prior.targetKind : delayed ? "team" : "character"
              const canSettle = opened.certification.full && state.player.every(p => p.pileCard?.length === 0) && opp?.handCard?.length === 0
              const request = { clone: opened.clone, certification: opened.certification, budget, targetId: target, actions: allowed, restrictFutureHandActions: this.hasHandPolicy,
                ...(canSettle ? { endPhase: { settle: (branch: Parameters<typeof settleCertifiedCloneEndPhase>[0]) => settleCertifiedCloneEndPhase(branch, this.traceGameVersion ?? undefined) } } : {}) }
              let proof = await computeTacticalLethalDetailed({ ...request, targetKind })
              // An unproved team kill cannot veto the delayed payoff, but a different, certified character kill still takes priority.
              if (proof.status !== "proven" && delayed && !continuations && budget.remaining > 0 && opp?.character.filter(c => !c.defeated).length > 1) {
                proof = await computeTacticalLethalDetailed({ ...request, targetKind: "character" })
              }
              reading.proof = proof.trace
              if (proof.status === "proven") {
                const proofLocks = resolveHandPolicy([], matchCtx, proof.lockedCards.map(card => card.cardId))
                const live = validActions.filter(({ action }) => proofRpcMatch(action, proof.firstAction) && proofLocks.allows(action))
                if (live.length === 1) {
                  const paths = proofPaths(proof.steps, proof.branches)
                  const suffixes = paths.map(path => path.slice(1))
                  if (continuations && target === proof.targetInstanceId && paths.every(path => continuations.some(seq => seq.length === path.length && seq.every((step, i) => sameProofAction(step, path[i]))))) reading.revalidation = "confirmed"
                  // If the opponent has choices, the suffix is conditional. Re-prove rather than blindly replaying it.
                  if (proof.steps.length > 1 || proof.boundary === "all_responses_covered") {
                    this.pendingProof = { target: proof.targetInstanceId, targetKind: proof.targetKind, round: state.roundNumber, locked: proof.lockedCards,
                      continuations: suffixes.filter(seq => seq.length > 0) }
                  }
                  if (delayed && (proof.targetKind === "team" || opp?.character.filter(c => !c.defeated).length === 1) && live[0].index !== requested?.chosenActionIndex) {
                    const guard = await evaluateCardGuard({ cardDefId: 331802, teamTerminal: true, retainsTurn: true, storage: false, nodesLeft: budget.remaining, probe: async () => "unknown" })
                    reading.guards = [{ ...guard, ...proposal(requested!.chosenActionIndex, shadowRoot?.shadowRule) }]
                  }
                  return commitTactical(live[0], { ...reading, decision: "lethal" }, this.pickIntentLayer(intentBundle))
                }
                reading.proofStatus = "rpc-mismatch"
              } else if (opened.certification.full && delayed && verifiedSlate && (opp?.declaredEnd || opened.certification.opponentOptions === "complete") && budget.remaining > 0) {
                // A universal loss must cover the original legal slate, including moves the plan forbids.
                // Different legal payments could lead to different futures. Require one interchangeable face and no generator card.
                const ownActionsComplete = new Set(state.player[this.side].dice).size <= 1 &&
                  state.player[this.side].handCard.every(c => c.definitionId === 331802) &&
                  verifiedSlate.actions.length === rawValidActions.length && rawValidActions.every(({ action }) =>
                    verifiedSlate.actions.filter(ref => proofRpcMatch(action, ref)).length === 1) &&
                  verifiedSlate.actions.every(ref => rawValidActions.filter(({ action }) => proofRpcMatch(action, ref)).length === 1)
                if (ownActionsComplete) reading.forcedLoss = (await computeForcedLoss({clone: opened.clone, budget, actions: verifiedSlate.actions,
                  certification: {ownActionsComplete, opponentOptionsComplete: opened.certification.opponentOptions === "complete"}, endPhase: request.endPhase})).trace
              }
            } else {
              reading.proofStatus = "uncertified-view"
              reading.proofBlockers = opened.ok ? opened.certification.blockers : [opened.reason]
            }
          } else reading.proofStatus = "no-eligible-action"
        } catch { reading.proofStatus = "engine-error" }
      }
      if (this.turnSolver.enabled && shadowRoot && state.player[1 - this.side]?.declaredEnd === false) {
        const owner = intentBundle.refs.findIndex((ref, i) => ref?.intentVerdict?.verdict === "success" &&
          intentsOf(layers[i].plan)?.some(node => node.id === ref.intentVerdict!.id && node.allowEarlyEndForInitiative === true))
        const end = validActions.find(({ action }) => action.action?.$case === "declareEnd")
        // Certify only unproductive tuning or explicitly nullified events. A switch, heal,
        // attack, playable card or unknown public effect is not certified filler.
        if (owner !== -1 && end && rawValidActions.every(({ action }) => action.action?.$case === "declareEnd" || action.action?.$case === "elementalTuning" || isEffectlessCandidate(action))) {
          const tree = await shadowChoice()
          if (tree && !shadowRoot.shadowUncertain && tree.chosenActionIndex !== end.index && shadowRoot.shadowRule?.scope !== "script") {
            const selected = actions[tree.chosenActionIndex]
            // A tuning may unlock a formerly unaffordable survival action or burst. Never preempt it on that slate.
            if (isEffectlessCandidate(selected) || (selected.action?.$case === "elementalTuning" && !actions.some(a => a.validity === ActionValidity.NO_DICE))) {
              return commitTactical(end, { ...this.tacticalReading, version: this.turnSolver.version, decision: "initiative", initiative: {
                intentId: intentBundle.refs[owner]!.intentVerdict!.id, layer: layers[owner].slotKey || "general",
              } }, owner)
            }
          }
        }
      }

      if (this.turnSolver.enabled && shadowRoot && validActions.some(({ action }) => isGuardedPlay(action))) {
        const guardBudget = budget!
        if (guardBudget.nodesSpent === 0) guardBudget.spendNode()
        const guarded = await this.runCardGuardLoop({
          state, actions, validActions, validActionList, blocked, originalShadow: originalShadow!, shadowRoot, shadowChoice,
          predicate: isGuardedPlay, probeFn: diceProbeAfterDetailed,
          teamTerminal: this.tacticalReading?.forcedLoss?.status === "proven",
          nodesLeft: guardBudget.remaining, spendNode: () => guardBudget.spendNode(), proposal,
        })
        validActions = guarded.validActions
        validActionList = guarded.validActionList
        if (guarded.guards.length) this.tacticalReading = { ...this.tacticalReading, version: this.turnSolver.version, decision: "rule_chain", guards: guarded.guards, nodesSpent: guardBudget.nodesSpent }
      } else if (shadowRoot && this.relaxedDiceGuard && !this.turnSolver.enabled && validActions.some(({ action }) => isImmediateDiceProducerPlay(action))) {
        let relaxedNodesLeft = 64
        const guarded = await this.runCardGuardLoop({
          state, actions, validActions, validActionList, blocked, originalShadow: originalShadow!, shadowRoot, shadowChoice,
          predicate: isImmediateDiceProducerPlay, probeFn: diceProbeAfterRelaxed,
          teamTerminal: false, nodesLeft: relaxedNodesLeft,
          spendNode: () => { if (relaxedNodesLeft <= 0) return false; relaxedNodesLeft--; return true }, proposal,
        })
        validActions = guarded.validActions
        validActionList = guarded.validActionList
        if (guarded.guards.length) this.diceGuardReading = guarded.guards
      }

      const specs: ChainLayerSpec[] = layers.map((spec, i) => {
        const local = intentBundle!.localRules[i]
        const scriptView = intentBundle!.scripts[i]
        // intentId 由"局部规则链"或"脚本视图"任一给出（意图可以只有 script 没有 rules）
        const intentId = local?.intentId ?? scriptView?.intentId
        return {
          plan: spec.plan,
          ...(spec.layer !== undefined ? { layer: spec.layer, layerLabel: spec.layerLabel } : {}),
          activePhase: layerPhaseIds[i],
          // D) local-first（D-2）：该层当前意图的局部链整体前置到该层 floor 链之前；
          // 层主序不变 ⇒ [single.local?, ...single.floor, general.local?, ...general.floor]
          ...(local !== null ? { localRules: local.rules } : {}),
          // 方案 B P1：脚本步压入该层局部块的**头**（脚本 > 局部规则 > 相位/全局规则）
          ...(scriptView !== null && scriptView.step !== null ? { scriptSteps: [scriptView.step] } : {}),
          ...(intentId !== undefined ? { intentId } : {}),
        }
      })
      // 组合链构造 + 规则→所属层 ctx 绑定（fallback/未命中条目的 phaseId = 首层 ctx 的 phaseId，现状口径）
      // WP1：evolutionV3 时 Single 无锚点 floor 规则改排到 General head 之后（跨层防截胡）
      const effectivePhaseId = layerCtxs[0]?.phaseId ?? null
      const ordered: Array<{ rule: ScopedRule; ctx: PlanFieldContext; layerIndex: number; intentOwner?: { layer: RuleLayer; layerLabel?: string } }> = combinedChain(specs, { evolutionV3: this.evolutionV3 })
        // 逐项展开 item（不要重造对象）：`intentOwner` 是 V3 拼分层意图键的依据，丢掉它
        // 会让归因键退回无前缀形态（trace/verdict 与 collectRuleKeys 不一致）。
        .map((item) => ({ ...item, ctx: layerCtxs[item.layerIndex] }))

      const thenMiss: string[] = []
      // thenMiss 四分（2026-09-11 二分 / 2026-09-13 扩 preview-filtered / 2026-09-20 P1-5
      // 扩 disabled）：availability（候选集根本没有该动作种类/卡/技能，引擎可用性过滤所致、
      // 良性）、preview-filtered（then 带 kills/damage_min，去掉后同类候选能命中 = 那一刻的
      // 预览不满足，良性）、disabled（同 actionCase 的**全量**候选全 validity=DISABLED =
      // 本侧出战角色被控，良性；**嵌套**在 availability 内）与 constraint（同种类候选存在但被
      // then 自身过滤条件筛光，死规则信号）并列记录——见 action-match.ts classifyThenMissKind
      // 与 thenMissSubsetOf（归属换算单一来源）。键序均与 thenMiss 一致（subset）。
      const thenMissAvailability: string[] = []
      const thenMissPreviewFiltered: string[] = []
      // P1-5：disabled 是 availability 的**子读数**（thenMissSubsetOf 返回
      // availability && disabled 同时为真）——既不破坏 constraint = thenMiss − availability −
      // previewFiltered 的既有换算，又让消费侧能单独读"被控"细分。
      const thenMissDisabled: string[] = []
      // L1-FIX1（2026-10-10）：**budget 归因子读数**（叠加归因；口径与纪律见 trace.ts 的
      // PlanTraceEntry.thenMissBudget）。三分仍在**过滤后**的候选池上计算（口径不动），本数组
      // 只把"when 为真、候选被预算硬闸滤掉"的规则键单独归因出来（旧三分的读数逐字节不变）。
      const thenMissBudget: string[] = []
      // 方案 B P1（§4.2/§4.3）：脚本事件的**同拍本地镜像**与"本拍脚本已作废"标记。
      // 单一持久来源是 `slot.scriptAborted` / `slot.scriptStepIndex`；这两个数组只是本决策点
      // 内主循环（在 D 步之后运行）读写的本地视图，**不得**在别处再引入第三份状态。
      const scriptEvents: ScriptEventBody[][] = intentBundle.scripts.map((s) => s?.events ?? [])
      const scriptDead: boolean[] = layers.map((spec, i) =>
        intentBundle!.scripts[i] === null ? false : this.intentSlot(spec.slotKey).scriptAborted)
      // L1-FIX1（2026-10-10）：本决策点的候选面是否**真的**被预算闸改写过——引用比较正是
      // `diceBudgetGateOf` 的口径（未声明 `budget` / 无配额命中 / 打满但无可滤候选 ⇒ 与入参
      // 同一数组引用）⇒ 无闸的计划恒 false，本读数零额外开销、且不可能凭空产生。
      const budgetFilteredPool = budgetGate.pool !== rawValidActions
      // 方向一（`thenFallbacks`）：整链失败时的逐项归因（仅带 `thenFallbacks` 的规则写入；
      // 无 `thenFallbacks` 的计划恒空 ⇒ fallback 条目形状逐字节不变）。
      const thenChainMisses: NonNullable<PlanTraceEntry["thenChainMisses"]> = []
      // Arm 2（pre-fallback/1）：仅在即将回落到 phase/global/fallback 层（即 Tier 0
      // reflexRules 与当前活跃意图的脚本/局部规则均未产出可执行动作）时，按每组
      // `entryOrder` 逐层试选其他就绪意图的局部可执行动作。缺省模式恒不触发。
      let preFallbackConsidered = false
      const tryPreFallbackOnce = (): { chosenActionIndex: number; usedDice: PbDiceType[] } | null => {
        if (this.intentExecutionPolicy !== "pre-fallback/1" || preFallbackConsidered) return null
        preFallbackConsidered = true
        const borrow = this.tryPreFallbackBorrow({
          layers,
          layerCtxs,
          layerPhaseIds,
          intentBundle: intentBundle!,
          matchCtx,
          pool: preHandValidActions,
          state,
          actionsSoFar,
        })
        if (borrow === null) return null
        return this.commitPreFallbackBorrow({
          borrow,
          state,
          phaseId: layerPhaseIds[borrow.layerIndex] ?? null,
          actionsSoFar,
          intentBundle: intentBundle!,
          thenMiss,
          thenMissAvailability,
          thenMissPreviewFiltered,
          thenMissDisabled,
          thenMissBudget,
          budgetGate,
        })
      }
      for (const orderedItem of ordered) {
        const { rule, ctx, layerIndex } = orderedItem
        // Arm 2 边界：首条非意图头规则（phase/global 层）之前触发一次试选；若此前已有
        // 意图头规则命中会提前 return，因此到达这里即"头未产出可执行动作"。
        if (!preFallbackConsidered && this.intentExecutionPolicy === "pre-fallback/1"
          && !(rule.scope === "reflex" || rule.scope === "script" || rule.layer === "intent" || rule.intentId !== undefined)) {
          const borrowed = tryPreFallbackOnce()
          if (borrowed !== null) return borrowed
        }
        // WP1：归因层标注（V3 下意图局部规则取其归属层，键因此带层前缀）——单一来源
        // = rule-chain.ts 的 attributionOfOrdered（与 plan-replay 同源，不各推一份）
        const attribution = attributionOfOrdered(orderedItem)
        // 中止后本决策点不再尝试该层的后续脚本步（同拍序列语义：abort 立即对后续脚本步生效）
        if (rule.scope === "script" && scriptDead[layerIndex] === true) continue
        if (!evaluateWhenAll(rule.when, ctx)) continue
        // 方向一（`thenFallbacks`）：选项 0 = 首选 `rule.then`（连同规则自身的 sets/setsTurn），
        // 其后按数组序依次是备选项；`sets` / `setsTurn` 严格绑定到获选项。
        const hasThenChain = Array.isArray(rule.thenFallbacks) && rule.thenFallbacks.length > 0
        const thenOptions: Array<Pick<ThenFallbackOptionV1, "then" | "sets" | "setsTurn">> = [
          {
            then: rule.then,
            ...(rule.sets !== undefined ? { sets: rule.sets } : {}),
            ...(rule.setsTurn !== undefined ? { setsTurn: rule.setsTurn } : {}),
          },
          ...(hasThenChain ? rule.thenFallbacks! : []),
        ]
        let matchedOptionIndex = 0
        let matches: typeof validActions = []
        const optionFailures: NonNullable<PlanTraceEntry["thenChain"]>["optionFailures"] = []
        for (let optionIndex = 0; optionIndex < thenOptions.length; optionIndex++) {
          const option = thenOptions[optionIndex]!
          const optionMatches = validActions.filter(({ action }) =>
            candidateMatchesSpec(option.then, action, matchCtx, this.skillTypeIndex))
          if (optionMatches.length > 0) {
            matchedOptionIndex = optionIndex
            matches = optionMatches
            break
          }
          if (hasThenChain) {
            let kind: NonNullable<PlanTraceEntry["thenChain"]>["optionFailures"][number]["kind"]
            if (blocked.size && [...blocked].some(i => candidateMatchesSpec(option.then, actions[i], matchCtx, this.skillTypeIndex))) {
              kind = "veto"
            } else if (budgetFilteredPool
              && rawValidActions.some(({ action }) => candidateMatchesSpec(option.then, action, matchCtx, this.skillTypeIndex))) {
              kind = "budget"
            } else {
              kind = classifyThenMissKind(option.then, validActionList, this.skillTypeIndex, matchCtx, allActionList)
            }
            optionFailures.push({ optionIndex, kind })
          }
        }
        if (matches.length === 0) {
          // 方向一：整条链全部被战术否决 ⇒ 沿用既有 veto 语义（不记 thenMiss、不消费/中止脚本步）。
          const allVeto = hasThenChain && optionFailures.length > 0 && optionFailures.every((failure) => failure.kind === "veto")
          if (allVeto) {
            if (rule.scope === "script") scriptDead[layerIndex] = true
            continue
          }
          // A proven tactical veto is not a missed rule condition, and does not consume/abort a script step.
          if (!hasThenChain && blocked.size && [...blocked].some(i => candidateMatchesSpec(rule.then, actions[i], matchCtx, this.skillTypeIndex))) {
            // Keep the persistent script cursor at this step; do not jump ahead to later steps this beat.
            if (rule.scope === "script") scriptDead[layerIndex] = true
            continue
          }
          const key = ruleKeyOf(rule, attribution)
          thenMiss.push(key)
          const kind = classifyThenMissKind(rule.then, validActionList, this.skillTypeIndex, matchCtx, allActionList)
          const subset = thenMissSubsetOf(kind)
          if (subset.availability) thenMissAvailability.push(key)
          if (subset.previewFiltered) thenMissPreviewFiltered.push(key)
          if (subset.disabled) thenMissDisabled.push(key)
          // L1-FIX1（2026-10-10）：**budget 归因**（增量读数）——该 then 在**未过滤**的候选面上
          // 至少有一个匹配（同一 `candidateMatchesSpec` 谓词、同一 matchCtx），而过滤后的池里
          // 零命中 ⇒ 这一拍零命中的原因就是预算硬闸。判据与三分**互不干涉**：三分的三个子集
          // 照旧按过滤后的池计算（跨代可比性硬约束）。注：本项不是三分的第四个子集，可能同时
          // 落在 availability / disabled（良性）或 constraint（then 只按 target 谓词指名时）里。
          if (budgetFilteredPool
            && rawValidActions.some(({ action }) => candidateMatchesSpec(rule.then, action, matchCtx, this.skillTypeIndex))) {
            thenMissBudget.push(key)
          }
          if (hasThenChain) {
            thenChainMisses.push({ ruleKey: key, totalOptions: thenOptions.length, optionFailures })
          }
          if (rule.scope === "script") {
            // 脚本步 then 零命中（§4.2 主循环脚本分支 / §4.4）：**照常**记 thenMiss（上面已记），
            // 分类沿用同一套机械判据（§5.3：不新增第四类）。P1 的 on_step_miss 只接受 "abort"
            // （validate #18 硬拒收其它值）；未过校验的树一律 fail closed 同 abort。
            const slot = this.intentSlot(layers[layerIndex].slotKey)
            const view = intentBundle.scripts[layerIndex]
            const declared = rule.onStepMiss
            const policy: ScriptPolicyV2 =
              declared === "next-step" || declared === "fallback-to-rules" ? declared : "abort"
            const k = rule.scriptStep ?? slot.scriptStepIndex
            if (policy === "abort") {
              scriptDead[layerIndex] = true
              slot.scriptAborted = true
              scriptEvents[layerIndex].push({ step: k, event: "step_miss", policy: "abort" })
            } else if (policy === "next-step") {
              // 跳过当前步：游标前进 1；越过末步 ⇒ 本点落 exhausted/restart（§4.4 落点①后段）
              scriptEvents[layerIndex].push({ step: k, event: "step_miss", policy: "next-step" })
              slot.scriptStepIndex = k + 1
              if (view !== null && slot.scriptStepIndex >= view.steps.length) {
                scriptEvents[layerIndex].push(noteScriptExhausted(slot, {
                  steps: [...view.steps],
                  after_exhausted: view.afterExhausted,
                }))
              }
            } else {
              // 游标不动：下个决策点再从这里试
              scriptEvents[layerIndex].push({ step: k, event: "step_miss", policy: "fallback-to-rules" })
            }
          }
          continue
        }
        const winningOption = thenOptions[matchedOptionIndex]!
        const winningThen = winningOption.then
        const best = matches
          .map((m) => ({ m, score: candidateTieBreakScore(winningThen, m.action, matchCtx) }))
          .sort((a, b) => (hand?.compare(a.m.action, b.m.action) ?? 0) || b.score - a.score || a.m.index - b.m.index)[0].m
        // 剩余回合资源规划器（spend-planner P2）：**先于**门控搜索（§5.1 优先级）。
        // 规划器只在"树选了零值收尾动作（declareEnd / elementalTuning）而本拍另有**正值可付**
        // 动作"的窄集上接管（目标函数能证明树的选择劣），接管时**不跑搜索**——有证明的改写
        // 优先于无证明的改写；规划器弃权（或未触发）才轮到 runGatedSearch。
        const spend = this.runSpendPlanner({
          method,
          state,
          validActions,
          matchCtx,
          treeFallback: false,
          treeChoiceIndex: best.index,
          treeCase: best.action.action?.$case ?? "",
        })
        // 路线 A P0：门控搜索（规则命中路径，treeFallback=false）。搜索接管时**只改选择**，
        // 树的归因（matchedRule / fallbackUsed / 计数）保持逐字不变，接管读数落 `search` 键。
        const gated: GatedSearchOutcome = spend.override === null
          ? await this.runGatedSearch({
            method, round: state.roundNumber, validActions, matchCtx, treeFallback: false,
          })
          : { override: null }
        const localSearchOverride = spend.override === null && gated.override === null
          ? await this.applyLocalSearchIfTriggered({
            fieldCtx: ctx,
            validActions,
            baseline: best,
            isFallback: false,
          })
          : null
        const spendAbstain = this.spendAbstainNote(spend, gated)
        const chosenAction = spend.override !== null
          ? spend.override.action
          : gated.override !== null
            ? (validActions.find(({ index }) => index === gated.override!.index)?.action ?? best.action)
            : localSearchOverride !== null
              ? localSearchOverride.action
              : best.action
        // L1-9：本拍**回给引擎的骰子**（= 引擎随后逐枚扣减的那一份，三个改写路径各自的
        // 取数与原 return 表达式逐字相同，这里只是提前算一次）。用途 = `recordChosenAction`
        // 的 `diceSpentThisTurn` 累计（口径 = 净支出，见 `netDiceSpendOf`）。
        const usedDice: PbDiceType[] = spend.override !== null
          ? (spend.override.action.autoSelectedDice as PbDiceType[])
          : gated.override !== null
            ? gated.override.usedDice
            : localSearchOverride !== null
              ? (localSearchOverride.action.autoSelectedDice as PbDiceType[])
              : (best.action.autoSelectedDice as PbDiceType[])
        // E) 动作后簿记（§4.2）：与 actionsTakenThisTurn 同址提交——只有动作真正被
        // 消费才推进 per-entry 计数；`no_valid_action` 早退不经过这里（不计数）。
        this.actionsTakenThisTurn = actionsSoFar
        this.noteIntentActionConsumed()
        // L1-9 收尾批：`usedDice` → `netDiceSpendOf` 的净支出，既推进本回合计数器，也作为
        // 返回值透传进本条目 `chosen.diceSpent`（回放侧重建 `self.diceSpentThisTurn` 的唯一输入）；
        // `diceSpentReset` = 本拍求值前计数器是否已被回合切换清零（回放侧的显式归零点）
        const { diceSpent, diceSpentReset } = this.recordChosenAction(chosenAction, usedDice)
        // 方案 B P1：脚本步被**实际消费** ⇒ 游标推进（脚本步同样计入 per-entry 计数，
        // §3.6「horizon 语义自动一致」）；游标越过末步 ⇒ 恰好一次 exhausted 事件。
        if (rule.scope === "script") {
          const slot = this.intentSlot(layers[layerIndex].slotKey)
          const view = intentBundle.scripts[layerIndex]
          const stepCount = view?.steps.length ?? 0
          const consumed = rule.scriptStep ?? slot.scriptStepIndex
          slot.scriptStepIndex = consumed + 1
          // 末步被消费 ⇒ 游标 == steps.length（此后 D 步不再给步 ⇒ 该事件只可能落一次）；
          // 这一步同时满足 advance 与 exhausted/restart 时取后者（口径见 trace.ts 的 script 注记）
          if (view !== null && slot.scriptStepIndex >= stepCount) {
            scriptEvents[layerIndex].push(noteScriptExhausted(slot, {
              steps: [...view.steps],
              after_exhausted: view.afterExhausted,
            }))
          } else {
            scriptEvents[layerIndex].push({ step: consumed, event: "advance" })
          }
        }
        // F1：只有被实际选中的规则才置位 sets / setsTurn（thenMiss 与 fallback 不置位）。
        // 路线 A P0：搜索改写了动作 ⇒ 该规则**没有真正执行**，故不置位（避免"旗标置了但动作没做"）。
        // spend-planner P2：规划器改写同理——`sets` / `setsTurn` **只在动作真的被执行时置位**
        // （§6 末条），两条改写路径共用同一判据。
        const flagsSet = spend.override === null && gated.override === null && localSearchOverride === null
          ? this.applyRuleFlags(rule, winningOption)
          : undefined
        const intentFields = this.intentFieldsOf(intentBundle, layerIndex)
        // 方案 B P1：本条目所属层的脚本事件（无事件 ⇒ {}，键省略）
        const scriptFields = this.scriptTraceFieldsAt(intentBundle, layerIndex, scriptEvents)
        // B7-a：本拍先算一次 chance（`chanceOverrideOf` 同时写 `lastChanceReading`），
        // 好让下面条目的 `chance` 键与最终选点用的是**同一次**求值（不重复求、不分叉）。
        // 上下文 = **本规则所属层**的求值上下文（与规则 `when` 同一份：phaseId 是该层
        // activePhase，序列字段是本拍集合）——分支条件因此能用与规则完全一致的词表求值。
        const chanceIndex = this.chanceOverrideOf(validActions, ctx)
        const matchedRule = {
          scope: rule.scope,
          priority: rule.priority,
          reason: rule.reason,
          // WP1：V3 下意图局部规则记录**归属层**（general / single:<label>）⇒ 下游
          // 全部经 formatRuleKey 的消费侧自动拼出分层意图键；缺省逐字节等于旧实现。
          ...(attribution.layer !== undefined ? { layer: attribution.layer } : {}),
          ...(attribution.layerLabel !== undefined ? { layerLabel: attribution.layerLabel } : {}),
          // intent 局部规则（§4.4）：V3 下 layer = 归属层 + intentId ⇒ 键
          // `general:intent:<id>:global:<p>`；旧口径 layer = "intent" ⇒ `intent:<id>:global:<p>`
          ...(rule.intentId !== undefined ? { intentId: rule.intentId } : {}),
          // 方案 B P1：脚本步 ⇒ 同键面上的步序（键 = `intent:<id>:script:<k>`）
          ...(rule.scope === "script" && rule.scriptStep !== undefined ? { scriptStep: rule.scriptStep } : {}),
          // PlanTraceEntry 的历史联合尚未包含 reflex；运行时键面在此扩展，旧 scope 形状不变。
        } as unknown as PlanTraceEntry["matchedRule"]
        this.addTrace({
          round: state.roundNumber,
          turn: state.currentTurn,
          method,
          // 命中 phase 规则时 = 该规则所属层的 phaseId（旧模式下与现状一致）；
          // 命中 global 规则时 = 该规则所属层的 activePhase
          phaseId: rule.scope === "phase" ? (rule.phaseId ?? null) : ctx.phaseId,
          candidateCount: validActions.length,
          matchedRule,
          fallbackUsed: false,
          // L1-3/L1-5 K1b：命中规则声明 `scoreWeights` 时落逐特征分数分解（未声明 ⇒ undefined
          // ⇒ summarizeAction 不落键，chosen 形状逐字节不变）。注意分解描述的是**实际执行**的
          // 动作（spend/search 改写路径下 = 被改写后的动作，不是 tie-break 胜者）——这正是
          // 归因需要的读数（"这一拍执行的动作按本规则的权重值多少"）。
          chosen: {
            ...summarizeAction(chosenAction, matchCtx, candidateTieBreakBreakdown(winningThen, chosenAction, matchCtx)),
            // L1-9 收尾批：本拍实际支付的净骰数（恒落键，含 0；见 trace.ts 的同名字段注记）
            diceSpent,
            // 增量可选键：仅当本拍求值前计数非 0 且已被窗口切换清零时落键（回放侧显式归零点）
            ...(diceSpentReset ? { diceSpentReset: true as const } : {}),
          },
          thenMiss,
          thenMissAvailability,
          thenMissPreviewFiltered,
          thenMissDisabled,
          thenMissBudget,
          ...(thenChainMisses.length > 0 ? { thenChainMisses } : {}),
          // 方向一：仅带 `thenFallbacks` 的规则落 thenChain（缺省 ⇒ 条目形状逐字节不变）
          ...(hasThenChain
            ? {
              thenChain: {
                optionIndex: matchedOptionIndex,
                totalOptions: thenOptions.length,
                optionFailures,
              },
            }
            : {}),
          // F1：仅该规则置了 flag 才落该字段（旧条目形状不变）
          ...(flagsSet !== undefined ? { flagsSet } : {}),
          // 方案 B P1：本条目所属层的脚本事件（无事件 ⇒ 键省略）
          ...scriptFields,
          // A–C 异常的自愈 note（无异常时省略 ⇒ 旧条目形状不变）；
          // 路线 A P0 的搜索 note（异常/超时/跳过）同址追加；
          // spend-planner P2 的弃权 note（`spend:abstain → search`，§5.1）与异常 note 同址
          ...((intentBundle.notes.length > 0 || gated.note !== undefined || spend.note !== undefined || spendAbstain !== undefined)
            ? {
              notes: [
                ...intentBundle.notes,
                ...(spend.note !== undefined ? [spend.note] : []),
                ...(spendAbstain !== undefined ? [spendAbstain] : []),
                ...(gated.note !== undefined ? [gated.note] : []),
              ],
            }
            : {}),
          ...(gated.override !== null ? { search: searchTraceFieldsOf(gated.override, best.index) } : {}),
          // spend-planner P2：接管读数（不接管 ⇒ 键省略，旧条目形状逐字节不变）
          ...spendTraceFieldsOf(spend, best.index),
          ...intentFields,
          // L1-9：预算闸读数（未声明 budget 段 ⇒ 键省略，旧条目形状逐字节不变）
          ...budgetGate.traceFields,
          // B7-a：环境随机段执行读数（无 chance 段 / 未求值 ⇒ 键省略，旧形状不变）
          ...(this.lastChanceReading !== null ? { chance: this.lastChanceReading.trace } : {}),
          threat: this.threatSnapshot(),
          ...this.oppEstimateTraceFields(),
        })
        // B7-a ①：把本条目的规则键回填进**同一条** chance trace（与 trace `perRuleHits`
        // 同一个拼键口径，因此两处读数可对账）。
        this.noteChanceFinalRuleKey(ruleKeyOf(rule, attribution))
        // L1-9：返回的 `usedDice` 与簿记用的是**同一个变量**（口径单一来源，两个路径
        // 不可能分叉）。
        // B7-a：chance 接管用上面**同一次**求值（chanceIndex 已在 push 之前算好）。
        return spend.override !== null
          ? { chosenActionIndex: spend.override.index, usedDice }
          : gated.override !== null
            ? { chosenActionIndex: gated.override.index, usedDice }
            : localSearchOverride !== null
              ? { chosenActionIndex: localSearchOverride.index, usedDice }
              : { chosenActionIndex: chanceIndex ?? best.index, usedDice }
      }

      // 无任何 phase/global 规则可走（或仅有意图头规则且全部未命中）：在真正落到
      // fallback 之前同样给 Arm 2 一次试选机会。
      if (!preFallbackConsidered && this.intentExecutionPolicy === "pre-fallback/1") {
        const borrowed = tryPreFallbackOnce()
        if (borrowed !== null) return borrowed
      }

      this.actionsTakenThisTurn = actionsSoFar
      // E) 动作后簿记（§4.2）：fallback 选中的动作同样是"被消费的动作"，per-entry
      // 计数与 actionsTakenThisTurn 同址推进（§4.1 的提交点之一）。
      this.noteIntentActionConsumed()
      // 剩余回合资源规划器（spend-planner P2）：兜底分支同样 **spend 优先**（§5.1）。
      // 门需要"树/兜底的**原生**选择"做 treeCase / agreedWithTree 判据，故先按与
      // `applyActionFallback` **同一实现**（nativeFallbackSelection）算出原生选择（含
      // fallbackPolicy 归因），再喂门；接管时只改 `chosen` 与返回下标，`fallbackUsed` /
      // `fallbackPolicy` 仍写树的结果。
      const nativeFallback = this.nativeFallbackSelection(allActions, validActions)
      if (hand && nativeFallback.selected.action.action?.$case === "elementalTuning") {
        // Preserve the baseline's chosen action family; rank only its legal discard alternatives.
        const original = nativeFallback.selected
        for (const item of validActions) {
          if (item.action.action?.$case === "elementalTuning" && hand.compare(item.action, nativeFallback.selected.action) < 0) nativeFallback.selected = item
        }
        if (!nativeFallback.pool.includes(nativeFallback.selected)) nativeFallback.selected = original
      }
      const spendFallback = this.runSpendPlanner({
        method,
        state,
        validActions,
        matchCtx,
        treeFallback: true,
        treeChoiceIndex: nativeFallback.selected.index,
        treeCase: nativeFallback.selected.action.action?.$case ?? "",
      })
      // 路线 A P0：门控搜索（全链未命中路径，treeFallback=true）。树的兜底选择在
      // `applyActionFallback` 内算出，故把 override 传进去，让 `agreedWithTree` 与
      // `search` 键在同一处落盘（条目只写一次）。规划器已接管 ⇒ 搜索**不跑**（§5.1）。
      const gatedFallback: GatedSearchOutcome = spendFallback.override === null
        ? await this.runGatedSearch({
          method, round: state.roundNumber, validActions, matchCtx, treeFallback: true,
        })
        : { override: null }
      const localSearchFallbackOverride = spendFallback.override === null && gatedFallback.override === null
        ? await this.applyLocalSearchIfTriggered({
          fieldCtx: this.fieldContext(state, effectivePhaseId),
          validActions,
          baseline: nativeFallback.selected,
          isFallback: true,
        })
        : null
      const spendAbstainFallback = this.spendAbstainNote(spendFallback, gatedFallback)
      // 方案 B P1：全链未命中 ⇒ 既有兜底；脚本事件落条目级 `script` 键 + notes（§4.4）
      const fallbackLayer = this.pickIntentLayer(intentBundle)
      const fallbackScript = this.scriptTraceKeyAt(intentBundle, fallbackLayer, scriptEvents)
      const scriptNote = this.scriptNoteAt(intentBundle, fallbackLayer, scriptEvents)
      return this.applyActionFallback(
        method,
        allActions,
        validActions,
        effectivePhaseId,
        [
          ...intentBundle.notes,
          ...(scriptNote !== undefined ? [scriptNote] : []),
          ...(spendFallback.note !== undefined ? [spendFallback.note] : []),
          ...(spendAbstainFallback !== undefined ? [spendAbstainFallback] : []),
          ...(gatedFallback.note !== undefined ? [gatedFallback.note] : []),
        ],
        budgetGate.traceFields,
        thenMiss,
        thenMissAvailability,
        thenMissPreviewFiltered,
        thenMissDisabled,
        thenMissBudget,
        this.pickIntentFields(intentBundle),
        fallbackScript,
        gatedFallback.override,
        spendFallback,
        nativeFallback,
        localSearchFallbackOverride,
        thenChainMisses,
      )
    } catch (e) {
      return this.applyActionFallback(method, allActions, validActions, null, [
        ...(intentBundle?.notes ?? []),
        `exception: ${e instanceof Error ? e.message : String(e)}`,
      ], budgetGate.traceFields)
    }
  }

  /**
   * fallback 三政策的精确语义（**设计语义，不是缺陷**，见
   * `output/nn-anchor-8deck-20260916/analysis/audit/PIPELINE-LIMITS-DISPOSITION.md` P2-1① 的裁定）：
   *
   * **两个确定性政策在局内的代价（2026-09-29 审计补充，operator 只读面）**：fallback 只在
   * **没有任何规则命中**时触发，而 `declare_end` 与 `conservative` 都用"结束回合"来回答它
   * ⇒ **该回合剩余骰子全部作废**（骰子不跨回合）+ 当时所有仍付得起的合法动作一并放弃。
   * 实测（`output/attribution-testdata/_iter-1|_iter-3` 各 6 局，零 LLM 复算）：
   * 28/28 与 25/25 的 fallback 点都是 declareEnd，整轮分别作废 **49** 与 **24** 枚骰子；
   * 而**每一个**这样的点当时都还有至少一个合法、付得起、非结束的动作（含 0 费牌）。
   * ⇒ fallback 不是中性的"没有意见"，而是一次**半个回合的损失**；`fallbackRate` / `coverage`
   * 也**不是**质量读数（换政策会同时改变决策点总数，跨政策不可比）。
   * 作者侧同口径：`prompts/author-system.md` 的 fallback 条目与 `prompts/plan-schema-spec.md`
   * 的 `fallback.policy` 条目；`baseline`（启发式）按 operator 口径**不在本管线使用**
   * （validate 给非阻断 warning）。
   *
   * - `declare_end`：取 declareEnd 候选；取不到 ⇒ 落到 `validActions[0]`（`selected ??=`）。
   * - `conservative`：**第一腿 = declareEnd 优先**（declareEnd 存在时与 `declare_end` 选中同一
   *   候选）；**第二腿 = 仅当 declareEnd 不可用时**取 `requiredCost` 计数之和最小者（同分按候选序）。
   *   由于引擎无条件把 declareEnd 放进合法候选（`core/src/game.ts` 的 availableActions），
   *   生产中第一腿几乎恒命中 ⇒ 第二腿实测不可达（r4 语料 10620/10620 全选 declareEnd，
   *   PIPELINE-LIMITS §0/P10）。这条"declareEnd 优先、仅当不可用时取最低费用"的语义是**刻意**的
   *   ——fallback 率是覆盖率读数，conservative 的用途是让"链落空"显式暴露为结束回合而非
   *   静默降级为某个便宜动作；把第二腿改成"最低费用的非 declareEnd 动作"会改变**全部历史计划**
   *   在新批跑中的行为（跨代可比性断点），故**不实现**，只在此处与提示词里钉死语义。
   *   提示词侧的同口径表述：`prompts/plan-schema-spec.md` 的 `fallback.policy` 条目与
   *   `prompts/author-system.md` 的 Planning advice（"exact semantics: declare end directly
   *   whenever a declareEnd candidate exists"）。
   * - `baseline`：交给内置启发式（`applyBaselineFallback`）。**本管线不使用**（operator 口径：
   *   fallback 必须是树的确定性函数，否则覆盖读数里混进外部启发式的行为；validate 对选择它的
   *   计划给一条非阻断 warning）。
   *
   * `costOf` 求和含 `DiceRequirementType.ENERGY`（count 计入）——"最低费用"= 全部 requirement 的
   * count 之和，不是"最省骰"；第二腿不可达故无实际影响，行为由
   * `plan-player-io.test.ts` 的「fallback 语义钉住」用例机械钉住。
   *
   * 2026-09-19（费用修正传递 P1，c4）——本块只增一条**无效化避让**，上述语义一律不动：
   * - **改动面**：第二腿的 `costOf` 排序与最后的 `validActions[0]` 兜底前，先剔除
   *   `playCard` 且 `willBeEffectless === true` 的候选（= core 的 L3 无效化：手牌附着
   *   208 / `eventEffectless` tag；引擎仍把它们标 VALID，此前会被当"最便宜的牌"选中 →
   *   白扔一动 + 白扔一牌）。**仅当剔除后无任何候选时才放行原集合**（全无效时行为与
   *   旧版逐字节一致——没有更好的选择，不做额外降级）。
   * - **不动面**：第一腿 declareEnd 优先（declareEnd 不是 playCard，无需避让）、
   *   `baseline` 政策（`applyBaselineFallback` 交给内置启发式自己看候选）、`costOf`
   *   求和口径、"第二腿仅当 declareEnd 缺席时才可用"这条裁定本身。跨代可比性影响 =
   *   仅在无效化机制实际出现的局面（梅洛彼得堡 321018 / 裁定之时 330006 / 严禁通行
   *   301018）改变选择，普通局面逐字节不变。
   */
  /**
   * B7-a：在动作选点上尝试用 chance 段接管。
   *
   * 返回 `null` = 不接管（无 chance 段 / 不可求值 / 候选不可解析），调用方保持原有选择；
   * 返回数值 = 接管，改用该 valid-slate 下标。
   *
   * 纪律（docs/chance-branching.md）：不抽样、不猜分支、EV 不可求值即放弃接管；
   * 候选 id 约定为 **valid-slate 的十进制下标**（解析失败即不接管，不猜语义）。
   *
   * `ctx` = 决策时刻的玩家视角字段上下文（**与规则 `when` 同一个求值器、同一份封闭词表**）：
   * 分支条件（`dice.<元素>` / `round` / `self.firstMoverThisRound` …）与节点级 `when` 都在
   * 它上面求值。`undefined` ⇒ 没有视角就没有分支可判 ⇒ 不接管（fail closed，不猜）。
   */
  private chanceOverrideOf(validActions: IndexedAction[], ctx: PlanFieldContext | undefined): number | null {
    // ① 先把**上一次**的待回填项收口：环境结果在上一条目之后、本条目前到来 ⇒ 用当前
    // 可见状态判定实际命中分支，写回那条**已落 collector** 的 trace（同一对象引用）。
    if (this.pendingChance !== null) {
      const pending = this.pendingChance
      this.pendingChance = null
      if (ctx !== undefined) this.fillActualChanceBranch(pending, ctx)
    }
    const chance = ((this.single?.mode === "independent" ? this.single.plan : this.plan) as { chance?: unknown }).chance
    if (chance === undefined || chance === null) return null
    if (ctx === undefined) return null
    const node = chance as ChanceNodeV1
    // ② 精确模型的输入：全部取**当下玩家视角的引擎事实**，缺一律不传（模型层按
    //    `unavailable-input` 拒收，绝不拿缺省值冒充事实）：
    //    - `diceRoll`：本拍可见骰池枚数（`player[side].dice`）；
    //    - `draw`：剩余牌堆构成 + 计划声明的目标牌剩余副本 + 计划声明的抽牌数；
    //    - `roundFirstMover`：回合开始快照（B8；与 `self.firstMoverThisRound` 同源）。
    const diceCount = this.ownDiceCount()
    const deck = this.chanceDeckInputOf(firstChanceNodeOf(node)?.event)
    const reading = executeChance({
      node,
      evaluateWhen: (when) => evaluateWhenAll(when, ctx),
      isApplicable: (when) => evaluateWhenAll(when, ctx),
      modelInput: {
        ...(this.roundFirstMover !== undefined ? { firstMover: this.roundFirstMover } : {}),
        ...(diceCount !== undefined ? { diceCount } : {}),
        ...(deck !== undefined ? { deck } : {}),
      },
      // ③ 叶子解析：`engineFact` 走封闭事实词表；不认识的事实 ⇒ undefined（EV 不可求值
      //    ⇒ 不接管），**不以 0 代替**。
      evaluateLeaf: (leaf) => (leaf.source === "engineFact" ? this.engineFactValueOf(leaf.factName) : undefined),
    })
    this.lastChanceReading = reading
    // 记下待回填项（`applied` 与否都要：`unavailable` 的条目同样应记录实际分支）。
    this.pendingChance = { trace: reading.trace, node }
    if (reading.status !== "applied" || reading.chosenCandidate === null) return null
    if (!/^[0-9]+$/.test(reading.chosenCandidate)) return null
    const index = Number(reading.chosenCandidate)
    return validActions.some((entry) => entry.index === index) ? index : null
  }

  /**
   * B7-a ①：实际结果回填——把**观测到的**玩家视角状态映射回声明分支。
   *
   * 写回同一条 trace 对象的 `actualBranchId`（条目与 trace 共享引用 ⇒ 不必回改历史条目）。
   * 无命中 ⇒ 保持 `null` 并记 `unresolved-branch`（= `unresolved_chance` 回退），
   * **不任取分支**；已有回退原因不被覆盖（`applied` 的 `null` 只在真命中时改写）。
   */
  private fillActualChanceBranch(
    pending: { trace: ChanceTraceRecord; node: ChanceNodeV1 },
    ctx: PlanFieldContext,
  ): void {
    const resolved = resolveActualChanceBranch({
      node: pending.node,
      evaluateWhen: (when) => evaluateWhenAll(when, ctx),
    })
    pending.trace.actualBranchId = resolved.branchId
    if (resolved.branchId === null) {
      pending.trace.fallbackReason = pending.trace.fallbackReason ?? "unresolved-branch"
    }
  }

  /**
   * B7-a ①：本条目 chance 读数的**最终规则键**（与 trace `perRuleHits` 同一个拼键口径）。
   *
   * 键由规则匹配路径回填（`ruleKeyOf(rule)`）；兜底路径没有规则 ⇒ 保持 `null`
   * （写 `"fallback"` 一类占位会与真实规则键混读）。
   */
  private noteChanceFinalRuleKey(key: string): void {
    if (this.pendingChance === null) return
    this.pendingChance.trace.finalRuleKey = key
  }

  /** B7-a：本拍可见骰池枚数（玩家视角 `player[side].dice`；缺失 ⇒ undefined，不猜 0） */
  private ownDiceCount(): number | undefined {
    const dice = (this.latestState as { player?: Array<{ dice?: unknown[] }> } | undefined)?.player?.[this.side]?.dice
    return Array.isArray(dice) ? dice.length : undefined
  }

  /**
   * B7-a：`draw` 事件的精确模型输入（牌堆构成 + 目标牌剩余副本 + 抽牌数）。
   *
   * 取数纪律（为什么走**内部 GameState 通道**而不是暴露视图）：对外视图里牌堆是暗牌——
   * `exposeState` 对 `pileCard` 恒按 hidden 暴露（`definitionId` 恒 0），据它推不出
   * 剩余副本数。精确的剩余副本数只能从 `attachGameContext` 注入的内部 state 取，
   * 且**只读多重集计数、不读牌序**——"剩余牌堆里有几张目标牌"是公开可推的量
   * （牌表 − 手牌 − 已打出/弃置），不是隐藏顺序信息。
   *
   * 任一项不可得（无通道 / 事件没声明目标牌或抽牌数 / 牌堆读数缺失）⇒ `undefined`
   * ⇒ 模型层 `unavailable-input` 拒收。**不猜**目标牌、不默认均匀、不假设剩余副本。
   */
  private chanceDeckInputOf(event: ChanceEventSpec | undefined): DrawModelInput | undefined {
    if (event === undefined || event.kind !== "draw") return undefined
    const { targetDefId, drawCount } = event
    if (targetDefId === undefined || drawCount === undefined) return undefined
    let state: GameState
    try {
      if (this.stateProvider === undefined) return undefined
      state = this.stateProvider()
    } catch {
      // never-throw：内部通道异常 ⇒ 按"牌堆读数不可用"处理（fail closed，不猜）
      return undefined
    }
    const pile = (state.players?.[this.side] as unknown as {
      pile?: ReadonlyArray<{ definition?: { id?: number } }>
    } | undefined)?.pile
    if (!Array.isArray(pile)) return undefined
    let targetCopies = 0
    for (const card of pile) if (card?.definition?.id === targetDefId) targetCopies += 1
    return { deckSize: pile.length, targetCopies, drawCount }
  }

  /**
   * B7-a：`engineFact` 叶子的**封闭事实词表**求值（全部取自当前可见状态）。
   *
   * | factName | 取数（PbViewState，见 core `exposeState`） |
   * |---|---|
   * | `self.dice.count` | `player[side].dice.length` |
   * | `self.hand.count` | `player[side].handCard.length` |
   * | `self.pile.count` | `player[side].pileCard.length` |
   * | `self.active.hp` | `player[side]` 里 `id === activeCharacterId` 的 `health` |
   * | `opp.active.hp` | 对手侧同一读数（对手已揭示部分） |
   *
   * 表外名字 / 字段缺失 ⇒ `undefined`（EV 不可求值 ⇒ 不接管），**不以 0 代替**。
   * 口径理由：这些都是**当下玩家视角的引擎事实**（契约允许的第 2 类叶子），不读未来状态、
   * 不做确定化、不碰 NN/ISMCTS 产物。
   */
  private engineFactValueOf(factName: string | undefined): number | undefined {
    if (factName === undefined) return undefined
    const view = this.latestState as unknown as {
      player?: Array<{
        activeCharacterId?: number
        dice?: unknown[]
        handCard?: unknown[]
        pileCard?: unknown[]
        character?: Array<{ id?: number; health?: number }>
      }>
    } | undefined
    const mine = view?.player?.[this.side]
    const theirs = view?.player?.[this.side === 0 ? 1 : 0]
    if (factName === "self.dice.count") return Array.isArray(mine?.dice) ? mine.dice.length : undefined
    if (factName === "self.hand.count") return Array.isArray(mine?.handCard) ? mine.handCard.length : undefined
    if (factName === "self.pile.count") return Array.isArray(mine?.pileCard) ? mine.pileCard.length : undefined
    if (factName === "self.active.hp" || factName === "opp.active.hp") {
      const player = factName === "self.active.hp" ? mine : theirs
      const characters = player?.character
      if (!Array.isArray(characters)) return undefined
      const active = characters.find((character) => character.id === player?.activeCharacterId)
      return typeof active?.health === "number" ? active.health : undefined
    }
    return undefined
  }

  /** B7-a：最近一次 chance 执行读数（trace/测试取用；无 chance 段 ⇒ null） */
  chanceReadingOf(): ChanceExecutionReading | null {
    return this.lastChanceReading
  }

  /** B7-a：最近一次 chance 的紧凑 trace 记录（无读数 ⇒ null） */
  chanceTraceOf(): ChanceTraceRecord | null {
    return this.lastChanceReading?.trace ?? null
  }

  private applyActionFallback(
    method: "action",
    allActions: IndexedAction[],
    validActions: IndexedAction[],
    phaseId: string | null,
    notes: string[],
    /**
     * L1-9：预算闸的 trace 增量键（`budget`；调用侧由 `diceBudgetGateOf` 产出）。
     * 缺省 undefined / 空对象 ⇒ 键省略（未声明 `budget` 段的计划 ⇒ 旧条目形状逐字节不变）。
     * 位置在主调用面之间：本方法只有两个调用点，两种形态都显式传参。
     */
    budgetFields?: { budget?: PlanTraceEntry["budget"] },
    thenMiss: string[] = [],
    thenMissAvailability: string[] = [],
    thenMissPreviewFiltered: string[] = [],
    /** P1-5：availability 的嵌套子读数（被控细分）；旧调用点缺省 = 不落键 */
    thenMissDisabled: string[] = [],
    /**
     * L1-FIX1：**budget 归因子读数**（叠加归因；缺省 [] ⇒ 键省略，旧条目形状逐字节不变）。
     * 取数见主循环的 miss 分支；口径与"不得进 constraint 换算"的纪律见 trace.ts 的
     * PlanTraceEntry.thenMissBudget。
     */
    thenMissBudget: string[] = [],
    /** GamePlanV2 增量键（§4.4）；无意图层/未触发时省略 ⇒ 旧条目形状不变 */
    intentFields: IntentTraceFields = {},
    /**
     * 方案 B P1：条目级脚本键（§5.1）。缺省 undefined ⇒ 键省略（无脚本 / 无事件的
     * fallback 条目形状与旧产物逐字节一致）。
     */
    scriptFields?: PlanTraceEntry["script"],
    /**
     * 路线 A P0：门控搜索的接管结果（缺省 null = 不接管）。给定时用搜索结果替换兜底选择，
     * 并落 `search` 键（`agreedWithTree` 与兜底原生选择比较）；树的 fallbackPolicy / notes
     * 归因保持逐字不变。
     */
    searchOverride: GatedSearchOutcome["override"] = null,
    /**
     * spend-planner P2：规划器的执行结果（缺省 null = 本路径没有规划器面）。给定时
     * **优先于** `searchOverride`（§5.1：规划器接管时搜索根本没跑，两者不会同时有值），
     * 并用其 `plan` / `gateReasons` 落 `spend` 键。
     */
    spendOutcome: SpendOutcome | null = null,
    /**
     * spend-planner P2：调用侧**预算出**的兜底原生选择。给定时本方法不再自行重算
     * （避免同一决策点两次求值分叉——`baseline` 政策读 `latestState`）；缺省 = 自行算
     * （旧行为逐字节不变）。
     */
    nativeChoice?: { selected: IndexedAction; pool: IndexedAction[] },
    localSearchOverride: LocalSearchActionCandidate | null = null,
    /** 方向一（`thenFallbacks`）：整链失败归因（缺省 [] ⇒ 键省略，旧条目形状不变） */
    thenChainMisses: PlanTraceEntry["thenChainMisses"] = [],
  ): { chosenActionIndex: number; usedDice: PbDiceType[] } {
    const policy = this.fallbackPlan().fallback.policy
    // c4（2026-09-19 P1）：无效化避让——第二腿排序与 validActions[0] 兜底只看"可用池"，
    // 池 = 剔除 playCard+willBeEffectless 后的候选；池空（全是无效牌）才放行原集合。
    // 第一腿 declareEnd 与 baseline 政策不受影响（见上方注释块）。
    // 兜底选择的**唯一实现**是 nativeFallbackSelection（spend 面复用同一构造点）。
    const native = nativeChoice ?? this.nativeFallbackSelection(allActions, validActions)
    const fallbackPool = native.pool
    const selected = native.selected

    // 路线 A P0：门控搜索接管 ⇒ 用搜索结果替换兜底选择（树的 fallbackPolicy 归因不变）；
    // spend-planner P2：规划器接管优先于搜索（§5.1），同样只替换选择、归因逐字不变。
    const treeSelected = selected
    const spendPick = spendOutcome?.override ?? null
    const takenAction = spendPick !== null
      ? spendPick.action
      : searchOverride !== null
        ? (fallbackPool.find(({ index }) => index === searchOverride.index)?.action
          ?? validActions.find(({ index }) => index === searchOverride.index)?.action
          ?? selected.action)
        : localSearchOverride !== null
          ? localSearchOverride.action
          : selected.action
    // F2：fallback 选中的动作同样是"本侧本回合已执行的动作"——记录身份（但不置 flag）。
    // L1-9：同时推进本回合已花骰数——`usedDice` 与下面返回的是**同一个变量**（口径单一
    // 来源；三个改写路径的取数与原 return 表达式逐字相同，这里只是提前算一次）。
    const usedDice: PbDiceType[] = spendPick !== null
      ? (spendPick.action.autoSelectedDice as PbDiceType[])
      : searchOverride !== null
        ? searchOverride.usedDice
        : localSearchOverride !== null
          ? (localSearchOverride.action.autoSelectedDice as PbDiceType[])
          : (selected.action.autoSelectedDice as PbDiceType[])
    // 兜底路径的净支出 / 窗口归零标记（返回值）——透传进本条目 `chosen`（与计数器同源）
    const { diceSpent, diceSpentReset } = this.recordChosenAction(takenAction, usedDice)

    // B7-a：兜底路径同样先算一次 chance（与规则匹配路径同一个判定），供下面条目与返回共用。
    // 上下文 = 本拍玩家视角（`latestState`，phaseId 取本条目落盘的那个）；无 state ⇒
    // 不传 ⇒ 不接管（fail closed，不猜）。
    const chanceIndex = this.chanceOverrideOf(
      validActions,
      this.latestState !== undefined ? this.fieldContext(this.latestState, phaseId) : undefined,
    )
    this.addTrace({
      round: this.latestState?.roundNumber ?? 0,
      turn: this.latestState?.currentTurn ?? 0,
      method,
      phaseId,
      candidateCount: validActions.length,
      matchedRule: null,
      fallbackUsed: true,
      fallbackPolicy: policy,
      // 兜底路径同口径落 `chosen.diceSpent`（L1-9 收尾批）：`latestState` 缺失时 `chosen`
      // 仍是 null（旧形状）⇒ 该点回放读 0（下界，方向与 F1/F2 同列）
      chosen: this.latestState
        ? {
          ...summarizeAction(takenAction, this.buildMatchContext(this.latestState)),
          diceSpent,
          ...(diceSpentReset ? { diceSpentReset: true as const } : {}),
        }
        : null,
      notes,
      thenMiss,
      thenMissAvailability,
      thenMissPreviewFiltered,
      thenMissDisabled,
      thenMissBudget,
      ...(thenChainMisses !== undefined && thenChainMisses.length > 0 ? { thenChainMisses } : {}),
      ...intentFields,
      // 方案 B P1：fallback 条目同样落脚本事件键（无事件 ⇒ 键省略，旧形状不变）
      ...(scriptFields !== undefined ? { script: scriptFields } : {}),
      // 路线 A P0：搜索接管读数（不接管 ⇒ 键省略，旧形状逐字节不变）
      ...(searchOverride !== null ? { search: searchTraceFieldsOf(searchOverride, treeSelected.index) } : {}),
      // spend-planner P2：规划器接管读数（不接管 ⇒ 键省略）；比较基准 = 兜底原生选择
      ...(spendOutcome !== null ? spendTraceFieldsOf(spendOutcome, treeSelected.index) : {}),
      // L1-9：预算闸读数（未声明 budget 段 ⇒ 键省略，旧形状逐字节不变）
      ...(budgetFields ?? {}),
      // B7-a：环境随机段执行读数（无 chance 段 / 未求值 ⇒ 键省略，旧形状不变）
      ...(this.lastChanceReading !== null ? { chance: this.lastChanceReading.trace } : {}),
      threat: this.threatSnapshot(),
      ...this.oppEstimateTraceFields(),
    })
    // B7-a：chance 接管用上面**同一次**求值（chanceIndex 已在 push 之前算好）。
    if (spendPick !== null) {
      return { chosenActionIndex: spendPick.index, usedDice }
    }
    if (searchOverride !== null) {
      return { chosenActionIndex: searchOverride.index, usedDice }
    }
    return localSearchOverride !== null
      ? { chosenActionIndex: localSearchOverride.index, usedDice }
      : { chosenActionIndex: chanceIndex ?? selected.index, usedDice }
  }

  private resolveLocalSearchConfig(): LocalSearchV1 | undefined {
    for (const layer of this.layerDefs) {
      if (layer.plan.localSearch !== undefined) return layer.plan.localSearch
    }
    return undefined
  }

  private async applyLocalSearchIfTriggered(input: {
    fieldCtx: PlanFieldContext
    validActions: readonly IndexedAction[]
    baseline: IndexedAction
    isFallback: boolean
  }): Promise<LocalSearchActionCandidate | null> {
    const config = this.resolveLocalSearchConfig()
    if (!config?.enabled || this.shadow || this.turnSolver.enabled || !this.latestState) return null
    const cap = config.maxSearchesPerGame ?? DEFAULT_LOCAL_SEARCH_PER_GAME
    if (this.localSearchesUsed >= cap) return null
    const candidates: LocalSearchActionCandidate[] = input.validActions.map((a) => ({ index: a.index, action: a.action }))
    const baselineCandidate: LocalSearchActionCandidate = { index: input.baseline.index, action: input.baseline.action }
    const outcome = await runLocalSearch({
      config,
      view: this.latestState,
      side: this.side,
      data: this.gameData,
      ...(this.traceGameVersion !== undefined ? { gameVersion: this.traceGameVersion } : {}),
      fieldCtx: input.fieldCtx,
      isFallback: input.isFallback,
      validActions: candidates,
      baseline: baselineCandidate,
    })
    if (outcome.trace.ran) this.localSearchesUsed++
    this.localSearchReading = outcome.trace
    return outcome.override
  }

  /**
   * 兜底三政策的**原生选择**（`applyActionFallback` 的选点实现，spend 门的比较基准复用
   * 同一构造点 ⇒ 归因与 `agreedWithTree` 不会分叉）。纯函数：只读 `fallback.policy` /
   * `validActions`（`baseline` 政策另读 `latestState` 建 digest），不改任何状态。
   *
   * 语义逐字沿用既有实现（`declare_end` / `conservative` 第一腿 declareEnd 优先、
   * `conservative` 第二腿最低 requirement count、`baseline` 交内置启发式、最后
   * `fallbackPool[0]` 兜底）——见 `applyActionFallback` 的语义注释块。
   */
  private nativeFallbackSelection(
    allActions: IndexedAction[],
    validActions: IndexedAction[],
  ): { selected: IndexedAction; pool: IndexedAction[] } {
    const policy = this.fallbackPlan().fallback.policy
    // c4（2026-09-19 P1）：无效化避让——第二腿排序与 validActions[0] 兜底只看"可用池"，
    // 池 = 剔除 playCard+willBeEffectless 后的候选；池空（全是无效牌）才放行原集合。
    // 第一腿 declareEnd 与 baseline 政策不受影响（见 applyActionFallback 的注释块）。
    const usableActions = validActions.filter(({ action }) => !isEffectlessCandidate(action))
    const fallbackPool = usableActions.length > 0 ? usableActions : validActions
    let selected: IndexedAction | undefined
    if (policy === "declare_end" || policy === "conservative") {
      selected = validActions.find(({ action }) => action.action?.$case === "declareEnd")
    }
    if (!selected && policy === "conservative") {
      selected = [...fallbackPool].sort(
        (a, b) => costOf(a.action) - costOf(b.action) || a.index - b.index,
      )[0]
    }
    if (!selected && policy === "baseline" && this.latestState) {
      selected = this.applyBaselineFallback(allActions, validActions)
    }
    selected ??= fallbackPool[0]
    return { selected, pool: fallbackPool }
  }

  private applyBaselineFallback(
    allActions: IndexedAction[],
    validActions: IndexedAction[],
  ): IndexedAction | undefined {
    if (!this.fallbackBaseline || !this.latestState) return undefined
    try {
      const digest = buildPolicyTurnDigest(this.latestState, this.side, allActions)
      const decision = this.fallbackBaseline.choose(digest)
      return validActions.find(({ index }) => String(index) === decision.selectedCandidateId)
        ?? undefined
    } catch {
      return undefined
    }
  }

  // ── chooseActive / switchHands / rerollDice / selectCard ──────────────

  private chooseActiveCharacter(candidateIds: readonly number[]): number {
    const method = "chooseActive" as const
    const view = this.latestState
    // Core calls chooseActive only at setup or when replacing a defeated active (including end phase).
    const replacing = !!view && view.roundNumber > 0 && this.layerDefs.some(layer => layer.plan.onDefeatChooseActive !== undefined)
    try {
      const state = this.latestState
      if (state && candidateIds.length > 1) {
        const ctx = this.fieldContext(state)
        const self = state.player[this.side]
        if (replacing) for (const layer of this.layerDefs) {
          for (const [ruleIndex, rule] of (layer.plan.onDefeatChooseActive ?? []).entries()) {
            if (!evaluateWhenAll(rule.when, ctx)) continue
            const target = self?.character.find(c => !c.defeated && c.definitionId === rule.targetDefId && candidateIds.includes(c.id))
            if (!target) continue
            this.addTrace({
              round: state.roundNumber, turn: state.currentTurn, method, phaseId: null, candidateCount: candidateIds.length,
              matchedRule: null, fallbackUsed: false,
              defeatReplacement: { source: "onDefeatChooseActive", ruleIndex, ...this.openingLayerTag(layer) },
              chosen: { actionCase: "switchActive", targetDefId: target.definitionId },
            })
            return target.id
          }
        }
        for (const layer of this.layerDefs) {
          for (const rule of layer.plan.opening?.chooseActive ?? []) {
            if (!evaluateWhenAll(rule.when, ctx)) continue
            const target = self?.character.find(
              (c) => c.definitionId === rule.characterDefId && candidateIds.includes(c.id),
            )
            if (target) {
              this.addTrace({
                round: state.roundNumber, turn: state.currentTurn, method,
                phaseId: null, candidateCount: candidateIds.length,
                matchedRule: { scope: "opening", priority: 0, reason: rule.reason, ...this.openingLayerTag(layer) },
                fallbackUsed: false,
                ...(replacing ? { defeatReplacement: { source: "legacy_opening" as const } } : {}),
                chosen: { actionCase: "switchActive", targetDefId: target.definitionId },
              })
              return target.id
            }
          }
        }
      }
    } catch (e) {
      this.collector.add(this.exceptionEntry(method, candidateIds.length, e))
      return candidateIds[0] ?? 0
    }
    // 单候选无决策空间（规则无从评估）：不计 fallback，避免抬高兜底率统计
    const noDecisionSpace = candidateIds.length <= 1
    const chosenId = candidateIds[0] ?? 0
    const selfCharacters = this.latestState?.player[this.side]?.character
    const chosenDefId = selfCharacters?.find((c) => c.id === chosenId)?.definitionId
    // B5（2026-11-09）：`chosen === null` 的三种原因分开归因，并把引擎给的候选角色顺序
    // 落进 trace —— 计划只写一个首选角色时，事后仍能回溯当时可换的人与顺序。
    const chosenNullReason = chosenDefId !== undefined
      ? undefined
      : this.latestState === undefined
        ? "state-unavailable" as const
        : candidateIds.length === 0
          ? "no-candidates" as const
          : "candidate-not-in-state" as const
    const candidateDefIds = selfCharacters === undefined
      ? undefined
      : candidateIds
        .map((id) => selfCharacters.find((c) => c.id === id)?.definitionId)
        .filter((defId): defId is number => defId !== undefined)
    this.addTrace({
      round: this.latestState?.roundNumber ?? 0,
      turn: this.latestState?.currentTurn ?? 0,
      method,
      phaseId: null,
      candidateCount: candidateIds.length,
      matchedRule: null,
      fallbackUsed: !noDecisionSpace,
      fallbackPolicy: noDecisionSpace ? undefined : "first_candidate",
      ...(replacing ? { defeatReplacement: { source: "first_candidate" as const } } : {}),
      ...(candidateDefIds !== undefined && candidateDefIds.length > 0 ? { candidateDefIds } : {}),
      ...(chosenNullReason !== undefined ? { chosenNullReason } : {}),
      chosen: chosenDefId !== undefined ? { actionCase: "switchActive", targetDefId: chosenDefId } : null,
    })
    return chosenId
  }

  /**
   * P2-8：本次 `switchHands` 是否为**起手换牌**（opening mulligan 的唯一适用面）。
   *
   * 判据（单一来源，取 PbViewState.phase 而非 RPC 时序）：
   * - 起手换牌由 core `initHands` 在 `notifyAndPause()` 之后紧接
   *   `mutator.switchHands(0|1)` 触发（core/src/game.ts:606-613），该拍送达本 IO 的
   *   state 的 `phase === PbPhaseType.INIT_HANDS`（`exposeState` 恒带 phase；
   *   同拍 `roundNumber === 0`）。
   * - 中层换牌（如事件牌 331804「草与智慧」的 `.switchCards()` → `requestSwitchHands`
   *   → `mutator.switchHands`，core/src/skill_executor.ts:365-370）发生在 **ACTION**
   *   阶段、`roundNumber >= 1`（`stepRound` 在 initActives 末尾执行）。
   * 不把 roundNumber 并作判据：phase 是直接阶段语义，且不受 maxRoundsCount 配置影响。
   *
   * **fail-open**：state 缺位 / `phase` 缺位（合成 notify 的旧单测形态）⇒ 按起手处理
   * （= 旧行为逐字节兼容；真实引擎每拍都带 phase）。
   */
  private isOpeningSwitchHands(): boolean {
    const state = this.latestState as { phase?: number } | undefined
    if (state === undefined) return true
    return state.phase === undefined || state.phase === PbPhaseType.INIT_HANDS
  }

  private chooseMulligan(
    handDefIds: readonly number[],
    handEntityIds: readonly number[],
  ): number[] {
    const method = "switchHands" as const
    let evaluatedRuleLayer = false
    try {
      // P2-8（2026-09-19 机制传递审计 §4）：**中层 switchHands 与起手规则隔离**——
      // opening.mulligan 只声明"起手换牌"，此前对每一次 switchHands RPC 都套用，
      // 导致 331804「草与智慧」一类 `.switchCards()` 效果静默复用起手规则（审计 §4
      // 记为跨面副作用）。非起手 ⇒ 不读 mulligan 规则，走既有 fallback（keep_all）
      // 路径，并以英文 note 让"中层隔离"在 trace / organizer 证据包里可辨
      // （增量：起手路径的 notes 形状逐字节不变）。
      // **标记恒落**（计划有没有 mulligan 规则都落）：读 fallback 读数的人不该把这条
      // keep_all 读成"规则缺口"——它按构造与起手规则无关。
      if (!this.isOpeningSwitchHands()) {
        this.addTrace({
          round: this.latestState?.roundNumber ?? 0,
          turn: this.latestState?.currentTurn ?? 0,
          method,
          phaseId: null,
          candidateCount: handDefIds.length,
          matchedRule: null,
          fallbackUsed: true,
          fallbackPolicy: "keep_all",
          chosen: null,
          notes: [MID_GAME_SWITCH_HANDS_NOTE],
        })
        return []
      }
      if (handDefIds.length === handEntityIds.length) {
        const state = this.latestState
        const ctx = state ? this.fieldContext(state) : undefined
        for (const layer of this.layerDefs) {
          const rules = layer.plan.opening?.mulligan ?? []
          if (rules.length === 0) continue
          evaluatedRuleLayer = true
          // when 省略/空 = 恒真；声明了 when 的规则必须先对当下 state 求值。
          const applicable = rules.filter((rule) =>
            rule.when === undefined || rule.when.length === 0
              ? true
              : ctx !== undefined && evaluateWhenAll(rule.when, ctx),
          )
          const kept = new Set<number>()
          const tossed = new Set<number>()
          handDefIds.forEach((defId, i) => {
            const entityId = handEntityIds[i]!
            const tags = (this.gameData.entities.get(defId)?.tags ?? [])
              .map((t) => String(t).toLowerCase())
            for (const rule of applicable) {
              if (rule.keep) {
                const hitDef = rule.keep.cardDefId !== undefined && rule.keep.cardDefId === defId
                const hitTag = rule.keep.cardTag !== undefined && tags.includes(rule.keep.cardTag.toLowerCase())
                if (hitDef || hitTag) kept.add(entityId)
              }
              if (rule.toss) {
                const hitDef = rule.toss.cardDefId !== undefined && rule.toss.cardDefId === defId
                const hitTag = rule.toss.cardTag !== undefined && tags.includes(rule.toss.cardTag.toLowerCase())
                if (hitDef || hitTag) tossed.add(entityId)
              }
            }
          })
          const removed = handEntityIds.filter((id) => tossed.has(id) && !kept.has(id))
          const anyRuleEngaged = removed.length > 0 || kept.size > 0
          if (!anyRuleEngaged) continue
          const defIdByEntityId = new Map(handEntityIds.map((id, i) => [id, handDefIds[i]]))
          const removedDefIds = removed
            .map((id) => defIdByEntityId.get(id))
            .filter((defId): defId is number => defId !== undefined)
          this.addTrace({
            round: this.latestState?.roundNumber ?? 0,
            turn: this.latestState?.currentTurn ?? 0,
            method,
            phaseId: null,
            candidateCount: handDefIds.length,
            matchedRule: { scope: "opening", priority: 0, reason: "mulligan rules applied", ...this.openingLayerTag(layer) },
            fallbackUsed: false,
            chosen: { actionCase: "switchHands", removedDefIds },
            notes: removed.length > 0 ? [`removed: ${removed.join(",")}`] : [],
          })
          return removed
        }
      }
    } catch (e) {
      this.collector.add(this.exceptionEntry(method, handDefIds.length, e))
      return []
    }
    this.addTrace({
      round: this.latestState?.roundNumber ?? 0,
      turn: this.latestState?.currentTurn ?? 0,
      method,
      phaseId: null,
      candidateCount: handDefIds.length,
      matchedRule: null,
      fallbackUsed: true,
      fallbackPolicy: "keep_all",
      chosen: evaluatedRuleLayer ? { actionCase: "switchHands", removedDefIds: [] } : null,
    })
    return []
  }

  private chooseRerollDice(): PbDiceType[] {
    const method = "rerollDice" as const
    try {
      const state = this.latestState
      const dice = (state?.player[this.side]?.dice ?? []) as PbDiceType[]
      if (state && dice.length > 0) {
        const ctx = this.fieldContext(state)
        const scoped = this.layerDefs.some(layer => layer.plan.opening?.reroll?.some(rule => rule.intentIds !== undefined))
        const predicted = new Map<string, string | null>()
        if (scoped) for (const layer of this.layerDefs) {
          const phase = this.selectActivePhase(layer.plan, state)?.phaseId ?? null
          predicted.set(layer.slotKey, peekRerollIntent(intentsOf(layer.plan), this.intentSlots.get(layer.slotKey)?.currentIntentId ?? null, { ...ctx, phaseId: phase, actionsTakenThisTurn: ctx.actionsTakenThisTurn + 1 }))
        }
        // Try intent-specific choices in layer order before the independent roll-phase fallback.
        for (const specific of scoped ? [true, false] : [false]) for (const layer of this.layerDefs) {
          for (const rule of layer.plan.opening?.reroll ?? []) {
            if ((rule.intentIds !== undefined) !== specific) continue
            if (specific && !rule.intentIds?.includes(predicted.get(layer.slotKey) ?? "")) continue
            if (!evaluateWhenAll(rule.when, ctx)) continue
            const finalReroll = diceToReroll(rule, dice)
            this.addTrace({
              round: state.roundNumber, turn: state.currentTurn, method,
              phaseId: null, candidateCount: dice.length,
              matchedRule: { scope: "opening", priority: 0, reason: rule.reason, ...this.openingLayerTag(layer) },
              fallbackUsed: false,
              chosen: { actionCase: "rerollDice" },
            })
            return finalReroll
          }
        }
        // 所有层的 reroll 规则都未命中时保留全部骰面，不隐式执行启发式换骰。
        this.addTrace({
          round: state.roundNumber, turn: state.currentTurn, method,
          phaseId: null, candidateCount: dice.length,
          matchedRule: null, fallbackUsed: true, fallbackPolicy: "keep_all",
          chosen: { actionCase: "rerollDice" },
        })
        return []
      }
    } catch (e) {
      this.collector.add(this.exceptionEntry(method, 0, e))
      return []
    }
    this.addTrace({
      round: this.latestState?.roundNumber ?? 0,
      turn: this.latestState?.currentTurn ?? 0,
      method,
      phaseId: null,
      candidateCount: 0,
      matchedRule: null,
      fallbackUsed: true,
      fallbackPolicy: "keep_all",
      chosen: null,
    })
    return []
  }

  /**
   * selectCard 决策（P2-9，2026-09-19 机制传递审计 §4）。
   *
   * 求值：计划的 `selectCard[]` 规则链按**数组序**（无 priority；与 opening 三节同形态），
   * 首条 when 全真（省略/空 = 恒真）且 `choose` 命中候选列表某元素者胜出，选中该候选；
   * 命中 ⇒ `fallbackUsed:false` + `matchedRule`（scope `"opening"` = 计划内无 priority、
   * 按数组序的段落作用域，priority 恒 0，归因键 `opening:0`——`selectCard` 目前不在
   * trace 的 `matchedRule.scope` 联合里（trace.ts / rule-key.ts 不在本批修改面），
   * 若写自造 scope 会被 `formatRuleKey` 折叠成 `global:<p>` 并与真实全局规则键相撞）。
   *
   * 未命中 / 无规则 / 求值异常 ⇒ **引擎代选**（第一候选，`fallbackPolicy:"first_candidate"`）
   * ——`isEngineDelegatedPick` 判据（trace.ts，P1-4 口径）不变 ⇒ 这类点仍剔出
   * coverage 分母与 fallback 分子（刻意的：引擎代选不算覆盖缺口）。异常档落
   * `exception_default`（非代选点，照旧计入 fallback，与既有异常口径一致）。
   *
   * `choose` 语义（单一来源 = 下方 matchSelectCardCandidate）：`cardDefId` 精确优先，
   * 未命中候选列表时退回 `cardTag`（大小写不敏感，tags 取自 gameData.entities，
   * 与 mulligan 的 cardTag 同口径）；两者都不中 = 本规则不命中，交下一条规则。
   */
  private chooseCard(candidateDefinitionIds: readonly number[]): number {
    const method = "selectCard" as const
    if (candidateDefinitionIds.length > 0) {
      try {
        const state = this.latestState
        const ctx = state ? this.fieldContext(state) : undefined
        for (const layer of this.layerDefs) {
          for (const rule of layer.plan.selectCard ?? []) {
            if (rule.when !== undefined && rule.when.length > 0 && (ctx === undefined || !evaluateWhenAll(rule.when, ctx))) {
              continue
            }
            const pick = matchSelectCardCandidate(rule.choose, candidateDefinitionIds, this.gameData)
            if (pick === undefined) continue
            this.addTrace({
              round: state?.roundNumber ?? 0,
              turn: state?.currentTurn ?? 0,
              method,
              phaseId: null,
              candidateCount: candidateDefinitionIds.length,
              matchedRule: { scope: "opening", priority: 0, reason: rule.reason, ...this.openingLayerTag(layer) },
              fallbackUsed: false,
              chosen: { actionCase: "selectCard", cardDefId: pick },
            })
            return pick
          }
        }
      } catch (e) {
        // never-throw 不变式：求值异常 ⇒ 异常兜底条目（非代选点）+ 引擎代选第一候选
        this.collector.add(this.exceptionEntry(method, candidateDefinitionIds.length, e))
        return candidateDefinitionIds[0] ?? 0
      }
    }
    this.addTrace({
      round: this.latestState?.roundNumber ?? 0,
      turn: this.latestState?.currentTurn ?? 0,
      method,
      phaseId: null,
      candidateCount: candidateDefinitionIds.length,
      matchedRule: null,
      fallbackUsed: true,
      fallbackPolicy: "first_candidate",
      chosen: candidateDefinitionIds.length > 0
        ? { actionCase: "selectCard", cardDefId: candidateDefinitionIds[0] }
        : null,
    })
    return candidateDefinitionIds[0] ?? 0
  }

  // ── helpers ────────────────────────────────────────────────────────────

  private requireState(): PbViewState {
    if (!this.latestState) throw new Error("No state received via notify() yet")
    return this.latestState
  }

  // ── GamePlanV2 intent 层（§4.2 A–E）────────────────────────────────────

  /** 该层的状态槽（懒建；对局作用域，跨回合持久） */
  private intentSlot(slotKey: string): IntentSlotState {
    let slot = this.intentSlots.get(slotKey)
    if (slot === undefined) {
      slot = emptyIntentSlot()
      this.intentSlots.set(slotKey, slot)
    }
    return slot
  }

  /**
   * Arm 2（`pre-fallback/1`）：在独立只读副本上按 `index.entryOrder` 试选同层其他
   * `entry_when` 成立的就绪意图。每个候选意图使用其自身 `handPolicy`（叠合全局
   * `handPolicy`）重新过滤**未经过当前活跃意图 handPolicy** 的合法候选池；只考察其
   * 脚本步（`resolveScriptSteps` 作用于复制的槽位，绝不改写原槽位）与局部规则。
   * 返回首个产出非空可执行动作的提议；无候选或全部为空 ⇒ null。
   *
   * 绝不修改 `this.intentSlots`、`this.gameFlags`/`turnFlags` 或任何计划对象。
   */
  private tryPreFallbackBorrow(input: {
    layers: readonly IntentLayerDef[]
    layerCtxs: readonly PlanFieldContext[]
    layerPhaseIds: readonly (string | null)[]
    intentBundle: IntentStepBundle
    matchCtx: ActionMatchContext
    pool: readonly IndexedAction[]
    state: PbViewState
    actionsSoFar: number
  }): PreFallbackBorrow | null {
    const { layers, layerCtxs, intentBundle, matchCtx, pool, state } = input
    try {
      for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
        const spec = layers[layerIndex]
        const ctx = layerCtxs[layerIndex]
        const index = buildIntentIndex(intentsOf(spec.plan))
        if (index === null) continue
        const slot = this.intentSlots.get(spec.slotKey) ?? emptyIntentSlot()
        const currentId = intentBundle.refs[layerIndex]?.intent?.id ?? slot.currentIntentId
        const intentAttribution: { layer?: RuleLayer; layerLabel?: string } = this.evolutionV3 && spec.layer !== undefined
          ? { layer: spec.layer, ...(spec.layerLabel !== undefined ? { layerLabel: spec.layerLabel } : {}) }
          : { layer: "intent" }
        // 必须使用该层当前活跃意图 handPolicy 之外的原始合法池（预算闸已滤、blocked 已滤）
        for (const candidate of index.entryOrder) {
          if (candidate.id === currentId) continue
          if (!evaluateWhenAll(candidate.entry_when, ctx)) continue
          const trialHand = this.hasHandPolicy
            ? resolveHandPolicy(layers.map((layer, j) => ({
              global: layer.plan.handPolicy,
              ctx: layerCtxs[j],
              active: j === layerIndex
                ? candidate.handPolicy
                : intentsOf(layer.plan)?.find(node => node.id === (intentBundle.refs[j]?.intent?.id ?? this.intentSlots.get(layer.slotKey)?.currentIntentId))?.handPolicy,
            })), matchCtx)
            : null
          const trialActions = trialHand === null ? [...pool] : pool.filter(({ action }) => trialHand.allows(action))
          if (trialActions.length === 0) continue
          const bestOf = (then: DecisionRuleV1["then"]): IndexedAction | null => {
            const matches = trialActions.filter(({ action }) =>
              candidateMatchesSpec(then, action, matchCtx, this.skillTypeIndex))
            if (matches.length === 0) return null
            return matches
              .map((m) => ({ m, score: candidateTieBreakScore(then, m.action, matchCtx) }))
              .sort((a, b) => (trialHand?.compare(a.m.action, b.m.action) ?? 0) || b.score - a.score || a.m.index - b.m.index)[0].m
          }
          // ① 脚本步（只读复制槽位：全新激活态 = 游标 0、未作废）
          const steps = candidate.script?.steps
          if (Array.isArray(steps) && steps.length > 0) {
            const trialSlot: IntentSlotState = {
              currentIntentId: candidate.id,
              actionsSinceEntry: 0,
              scriptStepIndex: 0,
              scriptAborted: false,
            }
            const resolution = resolveScriptSteps({
              intent: candidate,
              slot: trialSlot,
              evalAll: (when) => evaluateWhenAll(when, ctx),
            })
            if (resolution.step !== null) {
              const { index: stepIndex, step } = resolution.step
              const chosen = bestOf(step.then)
              if (chosen !== null) {
                const rule = {
                  priority: stepIndex,
                  ...(step.checkpoint !== undefined ? { when: step.checkpoint } : {}),
                  then: step.then,
                  reason: step.reason,
                  scope: "script" as const,
                  layer: "intent" as const,
                  intentId: candidate.id,
                  scriptStep: stepIndex,
                  ...(step.on_step_miss !== undefined ? { onStepMiss: step.on_step_miss } : {}),
                } as unknown as ScopedRule
                return {
                  layerIndex,
                  fromIntentId: currentId,
                  intentId: candidate.id,
                  rule,
                  attribution: intentAttribution,
                  chosen,
                  poolSize: trialActions.length,
                  ruleKey: ruleKeyOf(rule, intentAttribution),
                }
              }
              // 与生产主循环一致：本拍脚本步 then 零命中后不再同拍重试后续步，交回局部规则。
            }
          }
          // ② 局部规则（与 combinedChain 相同排序：priority 升序、稳定）
          const localRules = [...(candidate.rules ?? [])]
            .map((rule, order) => ({ rule, order }))
            .sort((a, b) => a.rule.priority - b.rule.priority || a.order - b.order)
            .map((x) => x.rule)
          for (const localRule of localRules) {
            if (!evaluateWhenAll(localRule.when, ctx)) continue
            const chosen = bestOf(localRule.then)
            if (chosen === null) continue
            const rule = {
              ...localRule,
              scope: "global" as const,
              layer: "intent" as const,
              intentId: candidate.id,
            } as unknown as ScopedRule
            return {
              layerIndex,
              fromIntentId: currentId,
              intentId: candidate.id,
              rule,
              attribution: intentAttribution,
              chosen,
              poolSize: trialActions.length,
              ruleKey: ruleKeyOf(rule, intentAttribution),
            }
          }
        }
      }
      return null
    } catch {
      return null
    }
  }

  /**
   * Arm 2：提交一次回落前借用（单拍语义）。
   *
   * - 保持原活跃意图指针 / `actionsSinceEntry` / 脚本游标不变（不调用
   *   `noteIntentActionConsumed`，不调用 `noteScriptExhausted`，不写 `intentSlots`）；
   * - 仅获选规则提交 `sets` / `setsTurn`（`applyRuleFlags`）与动作消费簿记
   *   （`actionsTakenThisTurn` / `recordChosenAction` 的净骰数与 `lastActionCase`）；
   * - 不推进游戏引擎；trace 条目 `matchedRule` = 获选局部规则，`intentPolicy` 记录借用来源。
   */
  private commitPreFallbackBorrow(input: {
    borrow: PreFallbackBorrow
    state: PbViewState
    phaseId: string | null
    actionsSoFar: number
    intentBundle: IntentStepBundle
    thenMiss: string[]
    thenMissAvailability: string[]
    thenMissPreviewFiltered: string[]
    thenMissDisabled: string[]
    thenMissBudget: string[]
    budgetGate: DiceBudgetGateOutcome
  }): { chosenActionIndex: number; usedDice: PbDiceType[] } {
    const { borrow, state, phaseId, actionsSoFar, intentBundle, budgetGate } = input
    const { chosen, rule, attribution, layerIndex } = borrow
    const usedDice = [...chosen.action.autoSelectedDice] as PbDiceType[]
    this.actionsTakenThisTurn = actionsSoFar
    const { diceSpent, diceSpentReset } = this.recordChosenAction(chosen.action, usedDice)
    const flagsSet = this.applyRuleFlags(rule)
    const borrowMatchCtx = this.buildMatchContext(state)
    const matchedRule = {
      scope: rule.scope,
      priority: rule.priority,
      reason: rule.reason,
      ...(attribution.layer !== undefined ? { layer: attribution.layer } : {}),
      ...(attribution.layerLabel !== undefined ? { layerLabel: attribution.layerLabel } : {}),
      ...(rule.intentId !== undefined ? { intentId: rule.intentId } : {}),
      ...(rule.scope === "script" && rule.scriptStep !== undefined ? { scriptStep: rule.scriptStep } : {}),
    } as unknown as PlanTraceEntry["matchedRule"]
    const intentFields = this.intentFieldsOf(intentBundle, layerIndex)
    const policy: IntentPolicyTrace = {
      policy: "pre-fallback/1" as const,
      preFallbackBorrow: {
        fromIntentId: borrow.fromIntentId,
        intentId: borrow.intentId,
        ruleKey: borrow.ruleKey,
        ruleScope: rule.scope,
        priority: rule.priority,
        ...(rule.scriptStep !== undefined ? { scriptStep: rule.scriptStep } : {}),
        ...(attribution.layer !== undefined ? { layer: attribution.layer } : {}),
        candidateCount: borrow.poolSize,
      },
    }
    this.addTrace({
      round: state.roundNumber,
      turn: state.currentTurn,
      method: "action",
      phaseId,
      candidateCount: borrow.poolSize,
      matchedRule,
      fallbackUsed: false,
      chosen: {
        ...summarizeAction(chosen.action, borrowMatchCtx, candidateTieBreakBreakdown(rule.then, chosen.action, borrowMatchCtx)),
        diceSpent,
        ...(diceSpentReset ? { diceSpentReset: true as const } : {}),
      },
      thenMiss: input.thenMiss,
      thenMissAvailability: input.thenMissAvailability,
      thenMissPreviewFiltered: input.thenMissPreviewFiltered,
      thenMissDisabled: input.thenMissDisabled,
      thenMissBudget: input.thenMissBudget,
      ...(flagsSet !== undefined ? { flagsSet } : {}),
      ...(intentBundle.notes.length > 0 ? { notes: [...intentBundle.notes] } : {}),
      ...intentFields,
      intentPolicy: policy,
      ...budgetGate.traceFields,
      threat: this.threatSnapshot(),
      ...this.oppEstimateTraceFields(),
    })
    this.noteChanceFinalRuleKey(borrow.ruleKey)
    return { chosenActionIndex: chosen.index, usedDice }
  }

  /**
   * A) 判定 → B) 边 → C) 多入口恢复（§4.2，逐层）+ D) 脚本解析（方案 B P1）。状态机
   * 与脚本解析实现在 intent-machine.ts（与 plan-replay 静态回放**同一构造点**，§4.5 要点 3）。
   *
   * **never-throw 不变量**：任何异常 ⇒ 全部层 `currentIntentId := null`
   * （+ 计数/脚本进度清零）+ note `intent:exception: …`，本决策点退化为"无意图"的全局链
   * 决策（等价 V1 行为），绝不向引擎抛错（§4.3）。方案 B P1：`checkpoint` 求值抛错同样
   * 走这条 catch（D 步在 try 内）⇒ fallback + `intent:exception:` note，不向引擎抛。
   *
   * **「行动后求值」与「下一决策点开头求值」等价（§4.2 实现说明）**：本方法在
   * 决策点开头跑 A/B，读的是"上一动作作用之后"的视图状态（notify() 送来的
   * 最新 state），与"选定动作后立刻求值"在可观测语义上等价——引擎只在 rpc
   * 时把新状态给到 IO，两次读取之间没有第三方写入。等价论证另见设计 §4.2。
   */
  private runIntentStep(
    layers: readonly IntentLayerDef[],
    layerCtxs: readonly PlanFieldContext[],
    opts: {
      /**
       * 是否执行 D) 脚本解析（§4.2）。**`no_valid_action` 早退路径必须传 false**：
       * 那一拍"不消费动作 ⇒ 脚本不动"（§4.4 的 no_valid_action 行）——A–C 照跑，
       * 但 checkpoint 不得求值、游标/作废位不得被这次求值改动。
       */
      resolveScripts?: boolean
    } = {},
  ): IntentStepBundle {
    const resolveScripts = opts.resolveScripts !== false
    const none: IntentStepBundle = {
      refs: layers.map(() => undefined),
      localRules: layers.map(() => null),
      scripts: layers.map(() => null),
      notes: [],
    }
    // V1 / `intents: []`：整条意图通路 no-op（旧代码路径，零行为 delta —— 验收 ①）
    if (!this.hasIntentLayer) return none
    try {
      const refs: Array<IntentTraceFields | undefined> = []
      const localRules: IntentStepBundle["localRules"] = []
      const scripts: IntentStepBundle["scripts"] = []
      layers.forEach((spec, i) => {
        const index = buildIntentIndex(intentsOf(spec.plan))
        if (index === null) {
          refs.push(undefined)
          localRules.push(null)
          scripts.push(null)
          return
        }
        const slot = this.intentSlot(spec.slotKey)
        const ctx = layerCtxs[i]
        const step = stepIntent({
          index,
          slot,
          evalAll: (when) => evaluateWhenAll(when, ctx),
          evalAny: (when) => evaluateWhenAny(when, ctx),
          // Arm 1 入口重评只作用于"进入规则链"的决策点；no_valid_action 早退
          // （resolveScripts=false）只跑既有 A–C，不重评。
          executionPolicy: resolveScripts ? this.intentExecutionPolicy : "default",
        })
        const intent = {
          id: step.activeIntentId,
          transition: step.transition,
          from: step.from,
          actions: slot.actionsSinceEntry,
          ...(step.entryPriority !== undefined ? { entryPriority: step.entryPriority } : {}),
          // WP2 / V3 opt-in：意图视图的**层归属**（缺省不落键 ⇒ 旧 trace 逐字节不变）。
          // 没有它，事后无法判断这条转移属于 general 还是 single，V3 的层 join 只能把
          // 该局最后一条意图贴到每一层（跨层串扰）。
          ...(this.evolutionV3 ? { layer: spec.slotKey as PlanExprLayerKey } : {}),
        }
        refs.push({
          intent,
          ...(step.verdict !== null ? { intentVerdict: step.verdict } : {}),
          ...(step.reeval !== undefined && this.intentExecutionPolicy === "entry-reeval/1"
            ? { intentPolicy: { policy: "entry-reeval/1" as const, reevalSwitch: { from: step.reeval.from, to: step.reeval.to } } }
            : {}),
        })
        const active = step.activeIntentId === null ? null : index.byId.get(step.activeIntentId) ?? null
        localRules.push(
          active !== null && (active.rules?.length ?? 0) > 0
            ? { rules: active.rules, intentId: active.id }
            : null,
        )
        // ── D) 脚本解析（§4.2；每层独立、纯函数；异常走本方法的 catch）──
        // 只在该层有活跃意图且该意图声明了非空 script 时解析（否则视图 = null ⇒
        // 链构造不拿脚本步 ⇒ 无脚本计划的链与改动前逐字节相同）。
        const steps = active?.script?.steps
        if (active === null || !Array.isArray(steps) || steps.length === 0) {
          scripts.push(null)
          return
        }
        if (!resolveScripts) {
          // 早退路径：A–C 已跑，脚本**不动**（不落事件、不改游标/作废位）
          scripts.push({
            intentId: active.id,
            steps,
            afterExhausted: afterExhaustedModeOf(active.script),
            step: null,
            events: [],
          })
          return
        }
        const resolution = resolveScriptSteps({
          intent: active,
          slot,
          evalAll: (when) => evaluateWhenAll(when, ctx),
        })
        scripts.push({
          intentId: active.id,
          steps,
          afterExhausted: afterExhaustedModeOf(active.script),
          step: resolution.step,
          events: resolution.events,
        })
      })
      return { refs, localRules, scripts, notes: [] }
    } catch (e) {
      for (const slot of this.intentSlots.values()) resetIntentSlot(slot)
      const msg = e instanceof Error ? e.message : String(e)
      return {
        // 计划声明了意图 ⇒ trace 仍落新形状（id: null = 本决策点无活跃意图）
        refs: layers.map(() => ({ intent: { id: null, transition: null, from: null, actions: 0 } })),
        localRules: layers.map(() => null),
        scripts: layers.map(() => null),
        notes: [`intent:exception: ${msg}`],
      }
    }
  }

  /**
   * E) 动作后簿记（§4.2）：与 `actionsTakenThisTurn = actionsSoFar` 逐一同址调用
   * （规则命中分支 / fallback 返回前）；`no_valid_action` 早退**不**调用。
   */
  private noteIntentActionConsumed(): void {
    if (!this.hasIntentLayer) return
    for (const slot of this.intentSlots.values()) noteActionConsumed(slot)
  }

  /**
   * 本决策点的 trace intent 两键：**判定层优先**——命中规则所属层（layerIndex）的
   * 意图视图；fallback 时取首个"有活跃意图"的层（层主序 Single 先），全无则首层。
   * portfolio 双树只有一个 trace `intent` 键（§4.4 的单一键面），非判定层的指针
   * 只在其自身成为判定层时可见——这是设计键面的已知边界，P3 若需要逐层读数需扩键。
   */
  /**
   * 路线 A P0：门控搜索的**执行编排**（触发判据是 `search-gate.ts` 的纯函数）。
   *
   * 契约（never-throw 总原则）：任何异常 / 超时 / 结果不可用 / 没有内部 state 通道
   * ⇒ 返回 `override: null` + 一条 trace note，**树的选择照常执行**，绝不向引擎抛错。
   *
   * 索引口径（与 `mcts/cli/run-ismcts-benchmark.ts` 的 `makeIsmctsIo` 同一映射）：
   * `ismctsSearch` 的 `bestActionIndex` 索引的是 `legalActions(state)` 的 **VALID** slate，
   * 而 RPC 的 `actions[]` 含 DISABLED 项 ⇒ 本方法用本类已算好的 `validActions`
   * （同序 VALID 子集）做映射：`validActions[idx].index` 才是 RPC 下标。
   */
  private async runGatedSearch(args: {
    method: PlanTraceEntryMethod
    round: number
    validActions: readonly IndexedAction[]
    matchCtx: ActionMatchContext
    treeFallback: boolean
  }): Promise<GatedSearchOutcome> {
    if (!this.searchGate.enabled) return { override: null }
    const gate = shouldTriggerSearch({
      method: args.method,
      round: args.round,
      hasDeclareEndCandidate: args.validActions.some(({ action }) => action.action?.$case === "declareEnd"),
      lethalAvailable: args.validActions.some(({ action }) => previewKillsOpponent(action, args.matchCtx)),
      underThreat: this.threatSnapshot()?.lethal === true,
      treeFallback: args.treeFallback,
    }, this.searchGate.triggers)
    if (!gate.fire) return { override: null }
    const label = `search:${gate.reasons.join("+")}`
    try {
      const state = this.stateProvider?.()
      if (state === undefined) {
        return { override: null, note: `${label}:skipped (no internal GameState: attachGameContext was not called, so exact engine search is unavailable)` }
      }
      const searchSeedBase = this.searchGate.seed ?? this.searchSeed
      if (searchSeedBase === undefined) {
        return { override: null, note: `${label}:skipped (no derived search seed: pass searchSeed or trace.seed)` }
      }
      // 搜索走独立 search 域：显式 seed 保持"每决策点 +1"的历史口径，派生值同法递增。
      // 绝不读取 state.iterators.random（骰流当前值），否则搜索与对局随机共用一个状态。
      const seed = searchSeedBase + this.searchCallIndex++
      const result = await ismctsSearch(state, this.side, hpLeaf, {
        config: { ...this.searchGate.ismcts, seed },
      })
      const idx = result.bestActionIndex
      if (!Number.isInteger(idx) || idx < 0 || idx >= args.validActions.length) {
        return { override: null, note: `${label}:skipped (search returned root index ${String(idx)}, outside the VALID slate of ${args.validActions.length})` }
      }
      const pick = args.validActions[idx]
      const visits = [...result.visitDistribution]
      let topIdx = 0
      for (let i = 1; i < visits.length; i++) if ((visits[i] ?? 0) > (visits[topIdx] ?? 0)) topIdx = i
      return {
        override: {
          index: pick.index,
          usedDice: pick.action.autoSelectedDice as PbDiceType[],
          gate: gate.reasons,
          visits,
          topQ: result.meanQ[topIdx] ?? 0,
          dets: result.determinizationsRun,
          elapsedMs: Math.round(result.elapsedMs),
        },
      }
    } catch (e) {
      return { override: null, note: `${label}:error ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  /**
   * 剩余回合资源规划器（spend-planner）P2 的**执行编排**（触发判据是 `spend-gate.ts` 的
   * 纯函数，确定性内核是 `spend-planner.ts` 的 `planSpend`）。设计文档
   * `docs/plans/2026-10-03-spend-planner.md` §3.1 / §5 / §5.1 / §6。
   *
   * 顺序（门需要规划器算出的两项事实，故规划器必须先行）：
   * 建 `SpendInput`（纯读暴露视图 + RPC 候选）→ `planSpend` → `shouldTriggerSpend`。
   * 接管判据 = **门命中 且 `plan.choiceIndex !== null`**；门命中但规划器弃权 ⇒
   * `override: null` + `fired: true`（调用侧据此落 §5.1 的 `spend:abstain → search` note）。
   *
   * 契约（never-throw 总原则，与 `runGatedSearch` 同纪律）：任何异常 / 畸形视图 / 规划器
   * 给出不在 slate 内的下标 ⇒ `override: null` +（异常时）一条 `spend:error: …` note，
   * **树/兜底的选择照常执行**，绝不向引擎抛错。总开关缺省 `false` ⇒ 第一步早退
   * （执行期零行为 delta、trace 逐字节不变）。
   *
   * 索引口径：候选 `index` 就是 **RPC 下标**（`validActions` 保留了 RPC 下标，见
   * `choosePlanAction` 开头的 `allActions.filter(validity === VALID)`），**不做**任何
   * VALID-slate 重映射——规划器回给引擎的就是 RPC 下标本身。
   *
   * 覆盖面（§3.3）：树/兜底原生选择 ∉ {`declareEnd`, `elementalTuning`} 时
   * `zero_value_choice` 天然不 fire（spend-gate 已保证），**接线层不再加额外接管口**。
   */
  private runSpendPlanner(args: {
    method: PlanTraceEntryMethod
    state: PbViewState
    validActions: readonly IndexedAction[]
    matchCtx: ActionMatchContext
    /** 规则链全未命中（树没有意见）——只喂给门，不改规划器行为 */
    treeFallback: boolean
    /** 树/兜底**原生**选中候选的 RPC 下标（`agreedWithTree` 的比较基准） */
    treeChoiceIndex: number
    /** 树/兜底**原生**选中候选的 `actionCase`（门的 `treeCase` 事实） */
    treeCase: string
  }): SpendOutcome {
    if (!this.spendGate.enabled) {
      return { override: null, plan: null, gateReasons: [], treeCase: args.treeCase, fired: false }
    }
    try {
      const opponent = args.state.player[this.side === 0 ? 1 : 0]
      // 对手**角色**实体 id → 当前 HP（公开信息；有效伤害的 clamp 基准）
      const opponentHp = new Map<number, number>()
      for (const c of Array.isArray(opponent?.character) ? opponent.character : []) {
        if (typeof c?.id === "number" && typeof c.health === "number") opponentHp.set(c.id, c.health)
      }
      const slate: SpendCandidate[] = []
      for (const { action, index } of args.validActions) {
        // 畸形候选（缺 `action` / `preview` / `requiredCost`）在本面**逐条跳过**：
        // 规划器不会选它（树/兜底照常看得见它），且绝不让一条坏候选污染整拍规划。
        // 三个求值函数各自 never-throw（`demandOf` 防御性读、`effectiveDamage` 内部
        // try/catch），这里再兜一层是为了 `isEffectlessCandidate` 一类直接解引用。
        try {
          const { demand, energy } = demandOf(action)
          const { value, kills } = effectiveDamage(action, opponentHp, args.matchCtx, this.spendGate.killBonus)
          // P3：调和候选弃的那张手牌的 defId（实体 id → defId；查不到 ⇒ 键省略，
          // 规划器据此认为"这张牌没法安全弃"⇒ 弃权，绝不猜）。
          // 防御性读：`value` / `removedCardId` 缺位或非数 ⇒ `undefined`（**候选照常
          // 进 slate**，与"单条坏候选只跳过自己、不污染整拍"的口径一致）。
          const tuningValue = action.action?.$case === "elementalTuning" ? action.action.value : undefined
          const discardDefId = tuningValue !== undefined && tuningValue !== null
            ? handCardDefIdOf((tuningValue as { removedCardId?: number }).removedCardId as number, args.matchCtx)
            : undefined
          slate.push({
            index,
            action,
            actionCase: action.action?.$case ?? "",
            demand,
            energy,
            value,
            kills,
            effectless: isEffectlessCandidate(action),
            ...(discardDefId !== undefined ? { discardDefId } : {}),
          })
        } catch {
          // never-throw：单条候选求值异常 ⇒ 只跳过它
        }
      }
      const self = args.state.player[this.side]
      const input: SpendInput = {
        // 口径同 fields.ts 的 self.dice（己方骰面公开）；字段缺位 ⇒ 空池（规划器弃权）。
        // 注记：proto 的 `PlayerState.dice` 是 wire 枚举 `DiceType$1`（含 `UNSPECIFIED = 0`），
        // 而 `spend-planner` 的 `DiceType` 是 common_enums 的语义并集（同一批数值、不含
        // UNSPECIFIED）——两者是**不同的 TS 声明**，故需一次显式转换（运行期同一批数字）。
        selfDice: (Array.isArray(self?.dice) ? self.dice : []) as unknown as DiceType[],
        // 调和份数上界 = 手牌张数（规划器只数份数，不看牌面）
        selfHandDefIds: (Array.isArray(self?.handCard) ? self.handCard : []).map((c) => c?.definitionId ?? 0),
        activeElement: this.activeElementOf(args.state),
        opponentHp,
        slate,
        treeChoiceIndex: args.treeChoiceIndex,
        // P3：树引用的卡 defId 集合（懒构建 + 一次缓存；只在 spendGate.enabled 走到这里）
        planReferencedDefIds: this.planReferencedDefIds(),
      }
      const plan = planSpend(input, {
        killBonus: this.spendGate.killBonus,
        maxTunings: this.spendGate.maxTunings,
        // late-play §5 两项价值扩展（D2）：手牌地板 / 调和机会成本门槛 / A 类负值量
        handFloor: this.spendGate.handFloor,
        tuningHandPenalty: this.spendGate.tuningHandPenalty,
        latePlayPenalty: this.spendGate.latePlayPenalty,
      })
      const gate = shouldTriggerSpend({
        method: args.method,
        treeCase: args.treeCase,
        bestPayableValue: plan.bestPayableValue,
        tuningsUnlock: plan.reason === "tuning_unlocks_target",
        treeFallback: args.treeFallback,
        // 保留位（P1 范围外：会动 useSkill / playCard）；执行期恒 false
        dominated: false,
      }, this.spendGate.triggers)
      const base = { plan, gateReasons: gate.reasons, treeCase: args.treeCase }
      if (!gate.fire) return { ...base, override: null, fired: false }
      if (plan.choiceIndex === null) return { ...base, override: null, fired: true }
      const pick = args.validActions.find(({ index }) => index === plan.choiceIndex)
      if (pick === undefined) {
        return {
          ...base,
          override: null,
          fired: true,
          note: `spend:error: planner chose index ${plan.choiceIndex}, absent from the VALID slate of ${args.validActions.length}`,
        }
      }
      return { ...base, override: pick, fired: true }
    } catch (e) {
      return {
        override: null,
        plan: null,
        gateReasons: [],
        treeCase: args.treeCase,
        fired: false,
        note: `spend:error: ${e instanceof Error ? e.message : String(e)}`,
      }
    }
  }

  /**
   * P3：计划树引用的**全部卡牌 defId**（调和弃牌优先级②的判据；收集口径见
   * `collectPlanReferencedCardDefIds` 头注的来源清单）。
   *
   * 范围 = 本 PlanPlayerIO 持有的**全部**计划（组合模式下的 Single 层 + General 层，
   * 与规则链的实际可见面一致）。懒构建 + 一次缓存 ⇒ `spendGate.enabled === false` 时
   * **永不调用**（off 臂零开销）；构建失败（畸形计划）由收集函数自身 never-throw 兜底。
   */
  private planReferencedDefIds(): ReadonlySet<number> {
    if (this.planReferencedDefIdsCache !== undefined) return this.planReferencedDefIdsCache
    const out = new Set<number>()
    for (const def of this.layerDefs) collectPlanReferencedCardDefIds(def.plan, out)
    this.planReferencedDefIdsCache = out
    return out
  }

  /**
   * §5.1 的弃权 note：**两条门都命中**、规划器却弃权（`fired && override === null`）时落一条
   * `spend:abstain → search`，用于事后统计"这类点的规模"。
   *
   * 判据里的"搜索门命中"由 `runGatedSearch` 的返回值**逆向**读出：命中 ⇒
   * `override !== null` 或 `note !== undefined`（两者必居其一；门未命中/总开关关时二者皆无）。
   * 搜索门没意见的普通点**不落** note——否则 note 会把"两个门都没意见"误记成弃权。
   *
   * 可达性注记：P1 默认触发集（只开 `zero_value_choice`）下本分支**不可达**——
   * 该门要求 `V* > 0`，而 `planSpend` 在此条件下必然走 Step 3 第一条接管。第二臂
   * （`unreachable_high_value` / `tuning_unjustified`）命中后也**多半会接管**：
   * 前者 ⇒ 调和解锁（`tuning_unlocks_target`）；后者 ⇒ 改写为 declareEnd（`end_unjustified`）。
   * P3 起"门命中却弃权"只剩两个更窄的形态：**没有一张有资格弃的手牌**（②③都选不出 ⇒
   * 不猜弃哪张）与**没有可改写的目标**（slate 里没有 declareEnd 候选）。
   */
  private spendAbstainNote(spend: SpendOutcome, search: GatedSearchOutcome): string | undefined {
    const searchGateFired = search.override !== null || search.note !== undefined
    return spend.fired && spend.override === null && searchGateFired ? "spend:abstain → search" : undefined
  }

  /**
   * 出战角色的**元素骰面**（调和的目标面；spend-planner P2）：`activeCharacterId` →
   * `character[].definitionId` → `elementOfCharacterDefId` → `DICE_TYPE_BY_ELEMENT`。
   * 任一环取不到（无 active / 未知元素编码）⇒ `null`——规划器据此放弃"用调和解锁"那条腿，
   * **绝不猜**（§3.2 Step 3 第二条）。
   */
  private activeElementOf(state: PbViewState): DiceType | null {
    const self = state.player[this.side]
    if (!self) return null
    const characters = Array.isArray(self.character) ? self.character : []
    const active = characters.find((c) => c?.id === self.activeCharacterId)
    if (active === undefined) return null
    const element = elementOfCharacterDefId(active.definitionId)
    if (element === undefined) return null
    const diceType = DICE_TYPE_BY_ELEMENT[element]
    return typeof diceType === "number" ? (diceType as DiceType) : null
  }

  private intentFieldsOf(bundle: IntentStepBundle, layerIndex: number): IntentTraceFields {
    if (!this.hasIntentLayer) return {}
    return bundle.refs[layerIndex] ?? this.pickIntentFields(bundle)
  }

  /** fallback / 早退用：首个有活跃意图的层，否则首层（层主序 = Single 先） */
  private pickIntentFields(bundle: IntentStepBundle): IntentTraceFields {
    return bundle.refs[this.pickIntentLayer(bundle)] ?? {}
  }

  /** `pickIntentFields` 的层下标（fallback 的脚本键必须与 intent 两键**同层**） */
  private pickIntentLayer(bundle: IntentStepBundle): number {
    const i = bundle.refs.findIndex((r) => r?.intent?.id != null)
    return i >= 0 ? i : 0
  }

  /**
   * 方案 B：把某层的脚本事件序列拼成 trace 的条目级 `script` 键（§5.1 + P2 两个增量）。
   *
   * - 单数三键（`step` / `event` / `policy`）= 序列的**末项**（终局事件）；
   * - `id`（P2）：该步（写了下 `id` 时）——按**终局事件的步序**取 `steps[step].id`
   *   （`exhausted` / `restart` 的步序 = `steps.length` ⇒ 越界 ⇒ 不落 id）；
   * - `events`（P2）：完整事件序列，**仅 ≥2 项时落键**（连续 skip-step + 终局事件）。
   *   单事件（P1 全部情形与 P2 的普通路径）不落该键 ⇒ 旧条目/旧计划形状逐字节不变。
   *
   * 返回 undefined = 键省略（该层无脚本 / 本拍无事件）。
   */
  private scriptTraceKeyAt(
    bundle: IntentStepBundle,
    layerIndex: number,
    events: ReadonlyArray<readonly ScriptEventBody[]>,
  ): PlanTraceEntry["script"] | undefined {
    const view = bundle.scripts[layerIndex]
    if (view === null || view === undefined) return undefined
    const seq = events[layerIndex]
    if (seq === undefined || seq.length === 0) return undefined
    const terminal = seq[seq.length - 1]
    const step = view.steps[terminal.step]
    const id = terminal.step >= 0 && step !== undefined && typeof step.id === "string" ? step.id : undefined
    return {
      intent: view.intentId,
      step: terminal.step,
      event: terminal.event,
      ...(terminal.policy !== undefined ? { policy: terminal.policy } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(seq.length > 1 ? { events: seq.map((e) => ({ ...e })) } : {}),
      // WP2 / V3 opt-in：脚本事件的**层归属**（与 `intent.layer` 同一开关、同一取数点：
      // 层槽位键 = `layerDefs[layerIndex].slotKey`；缺省不落键 ⇒ 旧 trace 逐字节不变）
      ...(this.evolutionV3 ? { layer: this.layerDefs[layerIndex]?.slotKey as PlanExprLayerKey } : {}),
    }
  }

  /** `scriptTraceKeyAt` 的 spread-guard 形态（键省略 = `{}`） */
  private scriptTraceFieldsAt(
    bundle: IntentStepBundle,
    layerIndex: number,
    events: ReadonlyArray<readonly ScriptEventBody[]>,
  ): { script?: PlanTraceEntry["script"] } {
    const script = this.scriptTraceKeyAt(bundle, layerIndex, events)
    return script !== undefined ? { script } : {}
  }

  /**
   * fallback 条目的脚本 note（§4.4："全链未命中 ⇒ 既有兜底；notes 带上脚本事件"）。
   * 结构化 `script` 键已同时落盘；note 是给 fullDigest 一类**文本**证据面的可读版本
   * （那里只渲染 notes）。无事件 ⇒ undefined（notes 不变）。
   */
  private scriptNoteAt(
    bundle: IntentStepBundle,
    layerIndex: number,
    events: ReadonlyArray<readonly ScriptEventBody[]>,
  ): string | undefined {
    const script = this.scriptTraceKeyAt(bundle, layerIndex, events)
    if (script === undefined) return undefined
    return `script: ${script.event} at step ${script.step} (intent ${script.intent})${script.policy !== undefined ? ` policy=${script.policy}` : ""}`
  }

  /**
   * 无合法动作（`no_valid_action`）决策点的 intent 两键：A–C 照跑（判定不该漏记），
   * 但**不**递增计数（E 步不在本路径）。任何异常一律降级为"无活跃意图 + 无键"，
   * 绝不向引擎抛错；无意图层 ⇒ `{}`（旧条目形状逐字节不变）。
   */
  private intentFieldsForEarlyExit(): IntentTraceFields {
    if (!this.hasIntentLayer || this.latestState === undefined) return {}
    try {
      const state = this.latestState
      const layerCtxs = this.layerDefs.map((spec): PlanFieldContext => {
        const activePhase = this.selectActivePhase(spec.plan, state)
        return {
          state,
          side: this.side,
          phaseId: activePhase?.phaseId ?? null,
          actionsTakenThisTurn: this.actionsTakenThisTurn,
          gameData: this.gameData,
          opponentDeckCards: this.opponentDeckCards,
          opponentEstimate: this.oppEstimateSnapshot(state),
          ...this.sequenceFieldContext(),
        }
      })
      // 方案 B P1：`resolveScripts: false` ⇒ A–C 照跑、**脚本不动**（§4.4 的
      // no_valid_action 行：这一拍不消费动作，checkpoint 不得求值、游标/作废位不得被改动）
      return this.pickIntentFields(this.runIntentStep(this.layerDefs, layerCtxs, { resolveScripts: false }))
    } catch {
      return { intent: { id: null, transition: null, from: null, actions: 0 } }
    }
  }

  /**
   * 决策时刻的 opp.estimate.* 快照（opp-estimate.ts）。铁律沿用 threatSnapshot：
   * 任何异常或无数据返回 undefined（字段求值落 undefined = 条件恒假），绝不抛错。
   */
  private oppEstimateSnapshot(state: PbViewState): OpponentEstimateSnapshot | undefined {
    try {
      if (!this.oppEstimateTracker) return undefined
      const opponent = state.player[this.side === 0 ? 1 : 0]
      if (!opponent) return undefined
      return this.oppEstimateTracker.snapshot(
        opponent.handCard.length,
        (opponent.pileCard ?? []).length,
      )
    } catch {
      return undefined
    }
  }

  /**
   * 玩家视角字段上下文（与规则 `when` 同一份词表）。
   *
   * `phaseId` 缺省 `null`（字段求值落 `"none"`）；B7-a 的 chance 分支条件走同一份上下文，
   * 需要"本拍在哪个阶段"时由调用方传入（规则路径传该层 activePhase，兜底路径传条目 phaseId）。
   */
  private fieldContext(state: PbViewState, phaseId: string | null = null): PlanFieldContext {
    return {
      state,
      side: this.side,
      phaseId,
      actionsTakenThisTurn: this.actionsTakenThisTurn,
      gameData: this.gameData,
      opponentDeckCards: this.opponentDeckCards,
      opponentEstimate: this.oppEstimateSnapshot(state),
      ...this.sequenceFieldContext(),
    }
  }

  /**
   * 序列设施字段（F1/F2/F6）的求值上下文片段：两层组合链共享同一实例的集合
   * （Single 层可置、General 层可读）。F3 实体字段不需要额外状态（直接读 state）。
   * F6（L1-10）的三个整局计数同列——它们是本实例的**对局作用域**私有状态，直接引用
   * （回放侧由 plan-replay 从语料逐点重建同形快照）。
   */
  private sequenceFieldContext(): Pick<
    PlanFieldContext,
    "gameFlags" | "turnFlags" | "skillUsedThisTurn" | "cardPlayedThisTurn"
      | "diceSpentThisTurn" | "roundFirstMover" | "endPhaseFacts" | "endPhaseSnapshot"
      | "cardPlayedThisGame" | "tuningsThisGame" | "oppCardPlayedThisGame"
  > & { lastActionCase?: string } {
    return {
      ...(this.needsEndPhase ? { endPhaseSnapshot: this.endPhaseSnapshot ?? { status: "unknown" as const, reason: "not-at-action-boundary" }, endPhaseFacts: tacticalFacts(this.gameData, this.traceGameVersion) } : {}),
      // B8：回合首位行动者快照（undefined = 未建立；字段求值落 undefined ⇒ 条件恒假）
      roundFirstMover: this.roundFirstMover,
      gameFlags: this.gameFlags,
      turnFlags: this.turnFlags,
      skillUsedThisTurn: this.skillUsedThisTurn,
      cardPlayedThisTurn: this.cardPlayedThisTurn,
      // L1-9：本回合已花骰数（回合作用域；`budget` 硬闸与 `self.diceSpentThisTurn`
      // 条件读的是同一个值）
      diceSpentThisTurn: this.diceSpentThisTurn,
      cardPlayedThisGame: this.cardPlayedThisGame,
      tuningsThisGame: this.tuningsThisGame,
      oppCardPlayedThisGame: this.oppCardPlayedThisGame,
      ...(this.lastActionCase !== null ? { lastActionCase: this.lastActionCase } : {}),
    }
  }

  /**
   * L1-9：执行期**骰预算硬闸**（`GamePlanV1.budget.perTurn[]`）的判定与过滤。
   *
   * 步骤（never-throw：任何异常 ⇒ 退化为"闸不存在"，绝不向引擎抛错）：
   * ① 收集各层的 `budget.perTurn[]`（层主序：Single 前置 + General，两条一起看——
   *    两层规则共享同一次决策点，取**并集 / 最严**是硬闸唯一安全的读法）；
   *    一条都没有 ⇒ `{ pool: 入参, traceFields: {} }`（**逐字节不变**，含 trace 形状）；
   * ② 用与规则 `when` **同一求值器 / 同一字段上下文**逐条求值（`evaluateWhenAll`；
   *    ctx 的 `diceSpentThisTurn` = 本回合已花骰数 ⇒ 配额 `when` 也能读它，但通常不必），
   *    **首条命中生效**（数组序，与 `phases` / opening 三节同纪律）；
   * ③ 命中且 `已花骰数 >= diceMax` ⇒ 硬闸：滤除**净支出 > 0**（`candidateNetDiceCost`）的
   *    候选，只留零净支出动作（`declareEnd` / 调和）。**过滤后为空则不滤**（防御性护栏：
   *    引擎 `availableActions` 恒提供 VALID 的 `declareEnd`（core/src/game.ts），故真实
   *    对局里不可能空；合成 fixture 上宁可放行也不制造"零候选"这一引擎层不存在的局面）。
   *
   * trace 增量键 `budget`（**未声明 `budget` 段 / 无配额命中 ⇒ 键省略**）：
   * `{ spent, max, entry, hit, filtered }`——spent = 本回合已花骰数（读数，不含本拍），
   * max = 命中配额的上限，entry = 命中条目在"层主序拼接表"里的下标，hit = 是否打满，
   * filtered = 被滤除的候选数。它是"配额违规次数 = 0"这一验收的机械读面：
   * **chosen 的净支出 > 0 且 trace 有 `budget.hit === true` ⇒ 违规**。
   */
  private diceBudgetGateOf(validActions: IndexedAction[]): DiceBudgetGateOutcome {
    const none: DiceBudgetGateOutcome = { pool: validActions, traceFields: {} }
    try {
      const entries = this.layerDefs.flatMap((spec) => spec.plan.budget?.perTurn ?? [])
      if (entries.length === 0) return none
      const state = this.latestState
      if (state === undefined) return none
      // 与规则 when 同一字段上下文（含本回合已花骰数）——配额 when 与规则 when 同语法
      const ctx = this.fieldContext(state)
      const index = entries.findIndex((entry) => evaluateWhenAll(entry.when, ctx))
      if (index < 0) return none
      const entry = entries[index]
      const diceMax = typeof entry.diceMax === "number" && Number.isFinite(entry.diceMax) ? entry.diceMax : 0
      const spent = this.diceSpentThisTurn
      const hit = spent >= diceMax
      if (!hit) {
        return { pool: validActions, traceFields: { budget: { spent, max: diceMax, entry: index, hit: false } } }
      }
      const kept = validActions.filter(({ action }) => candidateNetDiceCost(action) === 0)
      if (kept.length === 0) {
        // 防御性护栏（见方法注记③）：不制造空候选面
        return { pool: validActions, traceFields: { budget: { spent, max: diceMax, entry: index, hit: true, filtered: 0 } } }
      }
      return {
        pool: kept,
        traceFields: { budget: { spent, max: diceMax, entry: index, hit: true, filtered: validActions.length - kept.length } },
      }
    } catch {
      return none
    }
  }

  /**
   * 记录本回合己方已选动作的身份（F2）。调用点与 actionsTakenThisTurn 的提交点
   * **逐一同址**（规则命中分支 / applyActionFallback 的返回前）；`no_valid_action`
   * 早退分支既不计入计数也不记录动作（其返回值不是本侧"选中"的动作）。
   *
   * L1-10（F6）：同址推进两个**整局**计数（`self.cardPlayedThisGame.<defId>` /
   * `self.tuningsThisGame`）——与 `cardPlayedThisTurn` 同一取数（选中动作的身份），
   * 但作用域是整局（不在 notify 的回合键处清零）。静态回放侧用 trace 条目的
   * `chosen`（同一 summarizeAction 产物）累计 ⇒ 两侧逐点同口径。
   *
   * L1-9：同址推进**回合作用域**的 `diceSpentThisTurn`（`self.diceSpentThisTurn` +
   * `budget` 硬闸的读数，口径 = 骰池净支出，见字段注记与 {@link netDiceSpendOf}）。
   * `usedDice` 缺省时按动作的 `autoSelectedDice`（= 回给引擎的那一份）计——
   * 两个调用点都显式传参，缺省分支只是防御。
   *
   * L1-9 收尾批（2026-10-10）：**返回本次读数**（与推进计数器用的是同一个值、同一次
   * `netDiceSpendOf` 调用）——调用点直接把它透传进 trace 条目的 `chosen.diceSpent`
   * （静态回放侧重建 `self.diceSpentThisTurn` 的唯一输入）与 `chosen.diceSpentReset`
   * （该拍求值前窗口是否已切换，见 {@link diceSpentResetPending}）。返回值与计数器同源，
   * 两条口径不可能分叉。
   */
  private recordChosenAction(
    action: RpcAction,
    usedDice?: readonly PbDiceType[],
  ): { diceSpent: number; diceSpentReset: boolean } {
    const inner = action.action
    const netDiceSpent = netDiceSpendOf(action, usedDice)
    // 先取"本拍求值前是否已归零"再清待落位（同址、同一次记账点；no_valid_action 早退
    // 不经过本函数 ⇒ 待落位保留到下一个真正的记账点，与执行期计数器语义一致）
    const diceSpentReset = this.diceSpentResetPending
    this.diceSpentResetPending = false
    this.diceSpentThisTurn += netDiceSpent
    this.lastActionCase = inner?.$case ?? "none"
    if (inner?.$case === "useSkill") {
      const skillType = this.skillTypeIndex.get(inner.value.skillDefinitionId)
      if (skillType !== undefined) this.skillUsedThisTurn.add(skillType)
    } else if (inner?.$case === "playCard") {
      this.cardPlayedThisTurn.add(inner.value.cardDefinitionId)
      this.cardPlayedThisGame.set(
        inner.value.cardDefinitionId,
        (this.cardPlayedThisGame.get(inner.value.cardDefinitionId) ?? 0) + 1,
      )
    } else if (inner?.$case === "elementalTuning") {
      this.tuningsThisGame++
    }
    return { diceSpent: netDiceSpent, diceSpentReset }
  }

  /**
   * 规则被**实际选中**时置位其 sets / setsTurn（F1）：返回 trace 用的 `flagsSet`
   * 标注（形如 `game:foo` / `turn:bar`），无 flag 时返回 undefined（条目省略该字段）。
   * fallback 路径不调用本函数（fallback 不置任何 flag）。
   */
  private applyRuleFlags(
    rule: ScopedRule,
    option?: Pick<ThenFallbackOptionV1, "sets" | "setsTurn">,
  ): string[] | undefined {
    const flags: string[] = []
    // 方向一：`sets` / `setsTurn` 严格绑定获选项（次选获选时绝不写首选规则的旗标）。
    const sets = option !== undefined ? option.sets : rule.sets
    const setsTurn = option !== undefined ? option.setsTurn : rule.setsTurn
    for (const name of sets ?? []) {
      this.gameFlags.add(name)
      flags.push(`game:${name}`)
    }
    for (const name of setsTurn ?? []) {
      this.turnFlags.add(name)
      flags.push(`turn:${name}`)
    }
    return flags.length > 0 ? flags : undefined
  }

  private selectActivePhase(plan: AnyGamePlanV1V2, state: PbViewState) {
    // 阶段选取时 phase 字段视为 "none"（阶段 when 不应依赖 phase 自身）
    const ctx = this.fieldContext(state)
    return plan.phases.find((p) => evaluateWhenAll(p.when, ctx)) ?? null
  }

  private buildMatchContext(state: PbViewState): ActionMatchContext {
    const self = state.player[this.side]
    const opponent = state.player[this.side === 0 ? 1 : 0]
    const defIdByEntityId = new Map<number, number>()
    for (const p of [self, opponent]) {
      for (const c of p?.character ?? []) defIdByEntityId.set(c.id, c.definitionId)
    }
    // P4 方案 A（2026-10-23 支援牌顶替目标批）：双方支援实体 id → 支援定义 defId。
    // 用途：支援区已满时引擎给支援牌的 playCard 候选加「要离场的支援」目标（core 的
    // support 满分支），`then.target` 用**支援定义编号**表达它（见 validate.ts 的
    // isSupportDefinition）——`matchTarget` 的数字腿只查本映射，不把支援实体放进来，
    // 放行后的规则仍然零匹配（R4 的"静默不匹配"）。
    // **角色在前、支援在后**：同一实体 id 只出现在一个区，顺序本身不改变结果；写成
    // "角色先写"是为了让语义保持"角色值域为主、支援为 P4 追加段"，也兜住未来若两区
    // 共用实体 id 时角色优先。召唤物 / 状态**不加**：`then.target` 的值域不含它们，
    // 加了会让写错的 target 静默命中。
    for (const p of [self, opponent]) {
      for (const s of p?.support ?? []) defIdByEntityId.set(s.id, s.definitionId)
    }
    // 2026-09-29：己方手牌实体 id → 卡牌 defId（`then.discard` 的调和弃牌判据 /
    // `summarizeAction` 记录"弃了哪张牌"）。只收**己方**：对手 handCard 在
    // exposeState(hide=true) 下 definitionId 恒 0（物理不可见）。逐条现算（每拍 ≤ 10 项）。
    const selfHandCardDefIds = new Map<number, number>()
    for (const c of self?.handCard ?? []) {
      if (c.id !== undefined && c.definitionId !== undefined) selfHandCardDefIds.set(c.id, c.definitionId)
    }
    // L1-3/L1-5 K1b：对手角色实体 id → 当前 HP（公开信息），只被 `scoreWeights.clamp === true`
    // 的加权 tie-break 读取（旧路径不读 ⇒ 未声明时零行为 delta）。逐条现算（≤ 4 项）。
    const opponentHp = new Map<number, number>()
    for (const c of Array.isArray(opponent?.character) ? opponent.character : []) {
      if (typeof c?.id === "number" && typeof c.health === "number") opponentHp.set(c.id, c.health)
    }
    return {
      gameData: this.gameData,
      opponentCharacterIds: new Set((opponent?.character ?? []).map((c) => c.id)),
      opponentActiveId: opponent?.activeCharacterId,
      defIdByEntityId,
      selfHandCardDefIds,
      opponentHp,
      // L1-3/L1-5 K1b：计划顶层价值表（逐层合并、先出现的层胜出；无键 ⇒ undefined ⇒ 特征恒 0）
      declaredValues: this.declaredValuesTable(),
    }
  }

  /**
   * 计划顶层 `values` 价值表的**合并视图**（L1-3/L1-5 K1b）：
   * `layerDefs` 按层主序（single 在前）遍历，**同名键先出现者胜出**（不叠加）——
   * 与规则链的"层主序"直觉一致（single 层的局面化价值优先于 general 的通用价值）。
   * 任何一层都没有 `values` ⇒ `undefined`（⇔ 无价值表，`declared_value` 特征恒 0）。
   * 纯读、无缓存（每决策点一次，表通常 < 20 项；不引入跨决策点状态，口径同 spend-planner）。
   */
  private declaredValuesTable(): PlanValuesV1 | undefined {
    let merged: Record<string, PlanValueEntryV1> | undefined
    for (const layer of this.layerDefs) {
      const values = layer.plan.values
      if (values === undefined || values === null) continue
      merged ??= {}
      for (const [key, entry] of Object.entries(values)) {
        if (!(key in merged)) merged[key] = entry
      }
    }
    return merged
  }

  private exceptionEntry(method: PlanTraceEntryMethod, candidateCount: number, e: unknown) {    return {
      round: this.latestState?.roundNumber ?? 0,
      turn: this.latestState?.currentTurn ?? 0,
      method,
      phaseId: null,
      candidateCount,
      matchedRule: null,
      fallbackUsed: true,
      fallbackPolicy: "exception_default",
      chosen: null,
      notes: [`exception: ${e instanceof Error ? e.message : String(e)}`],
    }
  }
}


type PlanTraceEntryMethod = "action" | "chooseActive" | "switchHands" | "rerollDice" | "selectCard"

/**
 * P2-9：selectCard 规则的 `choose` 匹配（纯函数，单一来源）。
 *
 * - 给了 `cardDefId` 且候选列表里有它 ⇒ 选它（**精确优先于 tag**）；
 * - 否则若给了 `cardTag` ⇒ 取**首个** tags 含该 tag 的候选（大小写不敏感，tags 取自
 *   `gameData.entities`，与 chooseMulligan 的 cardTag 同口径）；
 * - 两者都不中（或 choose 为空）⇒ undefined = 本规则不命中，交给下一条规则 / 引擎代选。
 */
function matchSelectCardCandidate(
  choose: { cardDefId?: number; cardTag?: string } | undefined,
  candidateDefinitionIds: readonly number[],
  gameData: GameData,
): number | undefined {
  if (choose === undefined) return undefined
  if (choose.cardDefId !== undefined && candidateDefinitionIds.includes(choose.cardDefId)) {
    return choose.cardDefId
  }
  if (choose.cardTag !== undefined) {
    const tag = choose.cardTag.toLowerCase()
    for (const defId of candidateDefinitionIds) {
      const tags = (gameData.entities.get(defId)?.tags ?? []).map((t) => String(t).toLowerCase())
      if (tags.includes(tag)) return defId
    }
  }
  return undefined
}

/**
 * 与 trace perRuleHits / 反思 ruleRef 一致的规则键（组合模式带层前缀；拼键统一走 rule-key.ts）。
 *
 * `layerOverride`（WP1）：V3 下意图局部规则的**归属层**覆盖——此时 `layer` 传
 * `"general"` / `"single"` + `layerLabel`，拼键因此得到分层意图键
 * `general:intent:<id>:…` / `single:<label>:intent:<id>:…`（与
 * `collectRuleKeys(..., { evolutionV3: true })` 同源）。缺省 ⇒ 逐字节等于旧拼键。
 */
function ruleKeyOf(rule: ScopedRule, layerOverride?: { layer?: RuleLayer; layerLabel?: string }): string {
  return formatRuleKey({
    scope: rule.scope,
    // scope === "script" 时本字段的语义 = 步序（rule-chain 用 steps 数组下标填），
    // 拼出的键 = `intent:<id>:script:<k>`（见 rule-key.ts 的 script 形态注记）
    priority: rule.priority,
    phaseId: rule.phaseId ?? null,
    layer: layerOverride !== undefined ? layerOverride.layer : rule.layer,
    layerLabel: layerOverride !== undefined ? layerOverride.layerLabel : rule.layerLabel,
    // intent 局部规则（§4.4）：`intent:<id>:global:<p>`；V3 下与层前缀叠加
    intentId: rule.intentId,
  })
}

function costOf(action: RpcAction): number {
  return action.requiredCost.reduce((s, r) => s + (r.count ?? 0), 0)
}

// ── L1-9：骰预算（`GamePlanV1.budget.perTurn[]`）的执行期硬闸 ────────────────
//
// 语义（单一实现，被 choosePlanAction 的两个入口与 `self.diceSpentThisTurn` 共用）：
// - **计数**：`diceSpentThisTurn` = Σ 被选中动作的**净支付**枚数（{@link netDiceSpendOf}）；
// - **闸**：某条 `budget.perTurn[]` 的 `when` 命中（首条命中生效）且本回合已花骰数
//   `>= diceMax` ⇒ 净支出 > 0 的候选被**硬滤除**（不是扣分：清单口径 = 隐含硬闸）。
//   `declareEnd` / 调和（净 0）不受闸；未声明 `budget` 段 ⇒ 闸不存在（逐字节不变）。
//
// 为什么口径取"净支付"而不是"动作定价"：定价（`requiredCost` 计数和）在减费 / 行动级
// 折扣下 ≠ 真实支付，而引擎只按 `usedDice` 扣池（`core/src/game.ts:773` 的逐枚 splice）；
// 调和被引擎"扣 1 枚 + 补 1 枚出战元素骰"操作，骰池净支出 0 ⇒ 记 0（把调和记 1 会让
// "调了 3 次 = 花掉 3 骰"与 `dice.total` 的读数互相矛盾，而预算的用途恰恰是"给后面的
// 动作留骰"——刻意不把调和纳入配额，否则"靠调和凑齐爆发骰"会被自己的配额掐断）。
//
// L1-9 收尾批（2026-10-10）：同一口径的**逐拍读数**另落 trace 条目 `chosen.diceSpent`
// （`recordChosenAction` 的返回值透传，两个 action 路径都落）⇒ 静态回放（plan-replay.ts）
// 能按游戏内回合键把它累加回 `self.diceSpentThisTurn`，回放命中矩阵不再取 0 下界。

/** 被选中动作的**净支付**枚数（L1-9 计数口径；见上方注释块） */
function netDiceSpendOf(action: RpcAction, usedDice?: readonly PbDiceType[]): number {
  // 调和：引擎先扣 1 枚再补 1 枚（core/src/game.ts 的 elementalTuning 分支）⇒ 净 0
  if (action.action?.$case === "elementalTuning") return 0
  const dice = usedDice ?? action.autoSelectedDice
  return Array.isArray(dice) ? dice.length : 0
}

/** 候选的净骰子支出（预算闸的滤除判据；与 {@link netDiceSpendOf} 同一口径） */
function candidateNetDiceCost(action: RpcAction): number {
  if (action.action?.$case === "elementalTuning") return 0
  return Array.isArray(action.autoSelectedDice) ? action.autoSelectedDice.length : 0
}

/**
 * L1-9：预算闸的判定结果。**只有两个出口**：
 * - `pool`：给下游（规则匹配 / thenMiss 分类 / 搜索 / 规划器 / 兜底）用的候选面。
 *   **未声明 `budget` / 无配额命中 / 打满但无可滤候选 ⇒ 与入参同一数组引用**（下游因此
 *   逐字节不变）；
 * - `traceFields`：可直接 spread 进 trace 条目的增量键（`{}` ⇒ 键省略）。
 *
 * 不用额外的 `hit` 布尔：闸"有没有生效"对下游的唯一可观察后果就是 `pool` 的内容，而
 * **读数**（含 `hit` / `filtered`）由 trace 的 `budget` 键承担（单一来源）。
 */
interface DiceBudgetGateOutcome {
  pool: IndexedAction[]
  traceFields: { budget?: PlanTraceEntry["budget"] }
}

export { ELEMENT_NAMES }
