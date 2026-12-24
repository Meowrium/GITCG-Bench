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
 * 有界 agent 循环驱动器（plan harness 核心，设计文档 2026-08-28-agentic-plan-harness）。
 *
 * author / reflect 两个 CLI 共用的多轮交互骨架：LLM 每轮输出一个 JSON 命令
 * （request_modules / draft / final，reflect 修订模式另有 patch），本驱动器负责
 * 维护对话历史、解析命令、执行模块预算闸、调用校验回调、聚合并返回效率统计
 * （轮次 / 模块调用量 / token / patch 与协议抢救计数）。
 *
 * patch（2026-08-29 迭代动力学对策）：LLM 不再重发完整计划，而是提交受限 ops
 * 由 applyPatch 回调在服务端合并到当前决策树（plan-patch.ts）；ops 未触及的规则
 * 默认 keep。协议错误抢救（salvage）：模型漏写 action 包装但输出里带完整产物时，
 * 自动按 draft 受理——r2 实测 34k reasoning 因协议错误整体丢弃的教训。
 *
 * 本模块不写文件——sidecar（harness.json / transcript.jsonl）由调用方落盘，
 * 以便单元测试用 mock responder 全离线运行。
 */

import { GiTcgError } from "@gi-tcg/core"
import { chatCompletion, extractJson } from "./llm.js"
import type { HarnessChatMessage } from "./llm.js"
import { hasRouteCompareBudget } from "./v2-route-compare.js"
import type { PlanLintAdvisoryReason, PlanLintFinding } from "../fields-lint.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import type { ArtifactQualityAssessment } from "./artifact-quality.js"
import { probeSequenceChains, type PlanPatternLayer } from "../pattern-stats.js"
import { collectMeshStatics, type MeshPlanInput } from "../mesh-stats.js"
import { collectRuleKeys } from "../rule-key.js"

export type { HarnessChatMessage } from "./llm.js"

/** LLM 的模块索取请求（kind 必填，id 视模块类型而定） */
export interface ModuleRequest {
  kind: string
  id?: string | number
  reason?: string
}

/** harness 送达的一个模块内容块 */
export interface ServedModule {
  /** 展示键，如 "card_detail:311301" / "fewshot_plan" */
  key: string
  content: string
}

/** draft/final 校验回调的返回 */
export interface PayloadCheck<D> {
  strictInvalid?: true
  ok: boolean
  /** 未通过时回注给 LLM 的问题列表（逐条进 issueHistogram 机械分类，见 §7.1） */
  issues: string[]
  /**
   * 仅回注、不进 issueHistogram 的补充问题（2026-09-13 新增，author 侧 lint 回注）：
   * 与 `issues` 一样进本轮 feedback（同一 20 条截断）并计入 droppedAttempts，
   * 但**不经 classifyIssueText 分类**——这些文本已由 `lintFindings` 逐条计进
   * `issueHistogram.lint`（/cardFace/repetition/sequence），再分类一次就是同一 finding 双计。
   * 用于"lint findings 作为可修复失败回注"的通道：`ok=false` + `issues=[]` +
   * `advisoryIssues=[...lintIssueLines]` + `lintFindings=findings`。
   */
  advisoryIssues?: string[]
  /** 通过时的规范化产物（轮次耗尽时回退用） */
  result?: D
  /** 通过时回注的形态统计说明（如 "rules=26 phases=2"） */
  statsNote?: string
  /**
   * 静态 lint 发现（可选，调用方在跑过 lintPlan 时填；harness 统计消费——
   * 进 `counters.lintFindings` / `issueHistogram.lint`，`kind="card-face"` /
   * `"repetition"` / `"sequence"` 的条目另进对应分桶（`cardFace` / `repetition` /
   * `sequence`）与 `counters.*Fixed` 的键追踪）。
   * 传数字为旧口径（仅计数、不追踪键）。
   */
  lintFindings?: PlanLintFinding[] | number
  /**
   * M2（2026-09-19）：本次失败**不消耗轮次**（免费重试）。用于「协议上必须先问一次、
   * 但问这一句不该吃掉有限轮次」的自确认闸——目前唯一使用者是 reflect `--patch` 的
   * `overwritePatches` 全量稿覆盖确认（run-plan-reflect.ts 的 check）。
   *
   * 语义：`ok=false + freeRetry=true` 时本轮照常回注 issues 并计
   * `droppedAttempts`/`totalAttempts`/`issueHistogram`（它确实是一次被丢弃的 attempt），
   * 但 `turnIndex` 回退 ⇒ 不计入 `stats.turns`、不占用 `remaining`（模型原地重发即可）。
   * 每 run 免费次数上限 = `AgentLoopOptions.maxFreeRetries`（缺省 1）；用尽后同类失败
   * 按普通失败消耗轮次——防模型原地打转把循环变成无界。
   */
  freeRetry?: boolean
}

/** patch 命令载荷（ops 由 plan-patch.ts 解析与合并；调用方负责领域校验） */
export interface PatchCommand {
  ops: unknown
  predictionPostmortem?: unknown
  predictions?: unknown
  /**
   * 原子提交（P1-7）：整组 ops + 声明合并后 planId（+ 可选整包绑定）。
   * 原样透传，形状与语义由 `plan-patch.ts` 的 `parsePlanPatchAtomicSet` 校验。
   */
  atomicSet?: unknown
}

/**
 * switch_route 命令载荷（reflect 换轴：从 alternates 旁档的候选树做单元级嫁接）。
 * 字段原样透传，语法/守卫由调用方（run-plan-reflect 的 applyRouteSwitch）校验。
 */
export interface RouteSwitchCommand {
  candidateIndex: unknown
  units: unknown
  reason?: string
  falsifiableClaim?: string
}

/**
 * route_audit 命令载荷（`--route-audit on` 的路线级反思分支；判据见 `cli/route-audit.ts`）。
 *
 * 字段**原样透传**：`run-plan-reflect` 的 `applyRouteAudit` 负责严格 schema + 证据闭集 +
 * 五分支条件校验（纯函数 `validateRouteAuditCommand`）。命令语义 = 「在任何工作树修改
 * 之前先把路线结论与证据固定下来」，故它**没有**修改工作树的副作用，只在服务端保存审计。
 */
export interface RouteAuditPayload {
  opening?: unknown
  resourceAxis?: unknown
  winCondition?: unknown
  branch?: unknown
  branchEvidenceRefs?: unknown
  reason?: unknown
  targetLayer?: unknown
  openingSections?: unknown
  routeSwitch?: unknown
  replacementRoute?: unknown
}

/** route_audit 命令处理回调的返回（与 patch 同形：ok / issues / statsNote） */
export interface RouteAuditApplyResult {
  ok: boolean
  issues: string[]
  /** 通过时回注的一行审计摘要（分支 + 三轴） */
  statsNote?: string
}

/**
 * route_compare 命令处理回调的返回（V2 首段路线对照，author-only；`--strategy-form v2`
 * 且 `--turns >= 3` 且非 `--candidates` 时由调用方提供）。
 *
 * 语义：命令**不改工作树**，但**占用一轮**（首段对照是一次真实的决定）。受理只在
 * 「本回合之后仍剩 ≥2 轮（draft + final）」时发生。**没有免费重问**：被拒/过迟/
 * 次序违规都照常消耗轮次（`--turns` 是真实调用上限，不能被回问抬高），未受理的 run
 * 最终不获准入（准入判定见 `v2-route-compare.ts` 的 `routeCompareAdmission`）。
 */
export interface RouteCompareApplyResult {
  ok: boolean
  issues: string[]
  /** 通过时回注的一行摘要（路线数 / 结构数 / 选中 id） */
  statsNote?: string
  /** 通过时的计数摘要（写进 `stats.routeCompare`，供 harness 汇总） */
  summary?: { selectedRoute: string; proposals: number; distinctStructures: number }
  /**
   * 通过时**原样追加**到受理反馈末尾的上下文（V2 首段：intent-mesh / script 骨架段
   * 在此之前刻意不下发，受理后才释放）。**不截断**——由调用方保证整段可送达。
   */
  followUp?: string
}

/**
 * `stats.routeCompare` 的形状（V2 首段路线对照的 harness 摘要；**增量可选键**：
 * 未启用本阶段（v1 / turns < 3 / --candidates / reflect）时整键缺省 ⇒ 旧产物逐字节不变）。
 *
 * 完整提交（提案正文）在旁档 `<out>.route-compare.json`；transcript 里则是逐轮的
 * `command: "route_compare"` + 原文。本摘要只放计数与结论，避免 harness 膨胀。
 */
export interface RouteCompareStats {
  /** 被受理的 route_compare 命令数（首个受理即绑定；后续提交只计 rejected） */
  submitted: number
  rejected: number
  /** 首次决定命令（draft/final）先于受理对照的次数（**消耗轮次**，不是免费回问） */
  earlyDrafts: number
  /** 因「必须给 draft/final 留两轮」而被拒的次数（**消耗轮次**，不是免费回问） */
  lateRefusals: number
  accepted: boolean
  /** 准入：只有受理过对照才 true；false ⇒ 调用方按诊断失败处理，不算本次发现 */
  admitted: boolean
  status: "accepted" | "missing" | "too-late" | "out-of-order" | "rejected"
  submittedAtTurn?: number
  selectedRoute?: string
  proposals?: number
  distinctStructures?: number
  /** 选中路线声明首发角色是否与定稿一致（null = 条件候选不可定序 / 未声明；口径见 v2-route-compare.ts） */
  openerFirstCharacterMatch?: boolean | null
}

/** patch 命令处理回调的返回 */
export interface PatchApplyResult {
  strictInvalid?: true
  ok: boolean
  issues: string[]
  /** 通过时回注的合并摘要（合并形态 / 静态回放核验 / 断言结果） */
  statsNote?: string
  /**
   * **合并已成功**（`ok: true`）时的补充/劝告性问题（2026-10-10 修复批 fix3b 新增）：
   * 与 `PayloadCheck.advisoryIssues` 同一语义（只进本轮 feedback 的明细行、不进
   * `issueHistogram`、不改 `ok`），差别在于**不撤销已合并的 ops**——patch 合并成功之后
   * 才发现的 retry-triggering 问题（目前唯一使用者 = 弃牌自相残杀回注闸
   * `cli/patch-burn-gate.ts`）走这条通道送回模型：模型下一轮用后续 patch 修掉，或直接
   * final 由落盘点的留痕（`sampling.discardBurnRisk`）兜住。
   *
   * 缺省 / 空数组 ⇒ merge feedback **逐字节不变**（零行为差）。
   */
  advisoryIssues?: string[]
  /**
   * 静态 lint 发现（可选，合并核验跑过 lintPlan 时填；harness 统计消费——
   * 进 `counters.lintFindings` / `issueHistogram.lint`，`kind="card-face"` /
   * `"repetition"` / `"sequence"` 的条目另进对应分桶（`cardFace` / `repetition` /
   * `sequence`）与 `counters.*Fixed` 的键追踪）。
   * 传数字为旧口径（仅计数、不追踪键）。
   */
  lintFindings?: PlanLintFinding[] | number
  /**
   * M2（P1-7 复核）：本条 patch / switch_route 被拒是**免费重试**（回注但不推进轮次）。
   * 使用者 = exact-package 锁（useCandidateOps 或带 candidatePlan 的 atomicSet 被接受后，
   * 任何 patch / switch_route 都被拒）；每 run 上限 = `maxFreeRetries`（与 check 的
   * freeRetry 共用同一个有界计数器），避免模型用免费重试无限打转。
   */
  freeRetry?: boolean
}

/** final 收尾核验回调的返回（patch 模式的静态回放/断言报告；前两次不过则打回） */
export interface FinalGateResult {
  passed: boolean
  report: string
  /** Opt-in rejection feedback override (e.g. a one-time telemetry redirect); when absent the legacy wording is kept byte-for-byte. */
  redirectMessage?: string
}

/**
 * 修错回合适配器（`applySandbox`）的返回。
 *
 * `ok === true` ⇒ **工具真的执行了**：驱动器据此追加 1 轮（总追加 ≤ 2）。`feedback`
 * 是回注给模型的**受限**反馈（不得含路径 / env / 完整 state dump——适配器负责净化，
 * 驱动器只原样转交）。`record` 是本地诊断记录，**不进模型对话**。
 */
export interface SandboxApplyResult {
  ok: boolean
  feedback: string
  record?: unknown
  pool?: "rule" | "prob" | "telemetry"
}

/**
 * 修错回合的**硬上限**（与 `cli/v3-sandbox-correction.ts` 的 `V3_SANDBOX_COR_MAX`
 * 同值）：驱动器侧再夹一次，防止调用方传入更大的 `sandboxCorrection.max` 把 Tool 臂
 * 变成「多问几轮」臂。
 */
export const SANDBOX_COR_HARD_MAX = 2
export const SANDBOX_PROB_COR_HARD_MAX = 2
export const SANDBOX_TELEMETRY_COR_HARD_MAX = 2
export const SANDBOX_EXTENDED_RULE_COR_HARD_MAX = 4

export interface AgentLoopLlmOptions {
  singleRequest?: boolean
  onRequest?: () => void
  model?: string
  maxTokens: number
  temperature: number
  /** 基础 seed；第 i 轮（0 起）实际使用 seed+i（沿用修复循环的变 seed 纪律） */
  seed?: number
  thinking: boolean
  stream: boolean
  /** 思考强度档（reasoning_effort 透传；缺省不发，thinking=false 时 llm.ts 也不发） */
  reasoningEffort?: string
}

/**
 * 校验回调的本轮位置读数（③，2026-10-10）：`AgentLoopOptions.check` 的第三个实参。
 * `turn` = 1 基轮次（= `stats.turns`）；`remaining` = 本命令之后还能用的轮次数
 * （`maxTurns - turn`；0 = 本轮已是最后一轮）。**只读**，循环不读回、不因它改变终止语义。
 */
export interface AgentLoopTurnPosition {
  turn: number
  remaining: number
}

export interface AgentLoopOptions<D> {
  label: "author" | "reflect" | "compose"
  system: string
  initialUser: string
  /** LLM 响应轮次上限（含首轮），>= 2 才进入本循环 */
  maxTurns: number
  /** 在初始提示与每轮反馈中显示当前轮次和剩余轮次；缺省 false，author 旧提示不变 */
  showTurnBudget?: boolean
  /** 最后一轮拒绝 request_modules，避免用最后一次响应换取无法消费的模块 */
  disallowFinalTurnModuleRequests?: boolean
  /** 全程模块送达总量预算 */
  moduleBudget: number
  /** 单轮最多送达模块数 */
  perTurnModuleLimit: number
  llm: AgentLoopLlmOptions
  resolveModules: (requests: ModuleRequest[]) => Promise<ServedModule[]>
  /**
   * draft / final 共用同一校验管线；仅终止语义不同。
   *
   * 第三参数（③，2026-10-10 增量；**可选、只读**）：本轮的位置读数 —— `turn` = 1 基轮次，
   * `remaining` = 本命令之后还能用的轮次数（0 = 本轮已是最后一轮）。用途 = 「命中即回注，
   * 但绝不把产物饿死」的校验腿（弃牌自相残杀 burn check，见 `fields-lint.ts` 的
   * `checkDiscardBurn`）判断"还有没有下一次尝试机会"：`remaining === 0` 时必须放行（否则
   * 打回后再没有轮次，`lastValidDraft` 为空 ⇒ 整个 run 失败不落盘，比带着 lint 提示落盘更坏）。
   * 旧实现（只声明两个形参）不受影响；本参数恒被传入。
   *
   * 第四参数（WP3 增量；**可选、只读**）：draft/final 命令**顶层**的 `thoughtSummary`
   * （由 `Command` 抽出；缺省 undefined）。只给需要"公共设计说明"的调用方（author 的
   * `--population-*` 腿）读；缺省路径不读它，其它 CLI 的行为逐字节不变。
   */
  check: (
    action: "draft" | "final",
    payload: unknown,
    pos?: AgentLoopTurnPosition,
    thoughtSummary?: unknown,
  ) => PayloadCheck<D> | Promise<PayloadCheck<D>>
  /**
   * patch 命令处理（reflect 修订模式；缺省 = patch 未启用，输出协议错误）。
   *
   * 第二参数（修复批 fix3b，2026-10-10 增量；**可选、只读**）：本轮位置读数，与 `check`
   * 的第三参数同值同义（`turn` = 1 基轮次、`remaining` = 本命令之后还能用的轮次数）。
   * 用途 = patch 合并成功后触发的回注闸（弃牌自相残杀 burn check，见 `patch-burn-gate.ts`）
   * 判断"还有没有下一次尝试机会"：`remaining === 0` 时不回注（回注也没轮次可修）。旧实现
   * （只声明一个形参）不受影响；本参数恒被传入。
   */
  applyPatch?: (cmd: PatchCommand, pos?: AgentLoopTurnPosition) => Promise<PatchApplyResult>
  /**
   * switch_route 命令处理（reflect 换轴；缺省 = 未启用，输出协议错误）。
   * 仅在 --patch harness 模式且 run 目录存在 alternates 旁档时由调用方提供。
   */
  applySwitchRoute?: (cmd: RouteSwitchCommand) => Promise<PatchApplyResult>
  /**
   * route_audit 命令处理（`--route-audit on`；缺省 = 未启用，输出协议错误）。
   * 调用方负责 schema / 证据闭集 / 五分支校验；本驱动器只做命令路由与协议错误反馈。
   * 该命令**不改工作树** ⇒ 它不计 `droppedAttempts`/`totalAttempts`（与 request_modules 同档）。
   */
  applyRouteAudit?: (cmd: RouteAuditPayload) => Promise<RouteAuditApplyResult>
  /**
   * route_compare 命令处理（V2 首段路线对照；缺省 = 未启用，输出协议错误）。
   *
   * 提供本回调即同时启用两条纪律（判据都在本驱动器内，调用方只负责 schema 校验）：
   * ① **首段次序**：受理的对照必须早于第一次 draft / final——先交 draft/final 会被
   *    拒绝（**照常消耗轮次**，不做免费回问），并把 run 记为 `out-of-order`；
   * ② **留轮次**：对照只在本回合之后仍剩 ≥2 轮时受理（对照占 1 轮，draft + final 各
   *    1 轮）；不满足时拒绝（**照常消耗轮次**），记为 `too-late`。
   *
   * 两条都**不消耗额外调用**：`--turns` 是真实 LLM 调用上限，回问不得抬高它。未受理的
   * run 由调用方按 `routeCompareAdmission` 判为**不准入**（诊断失败），而不是把「跳过
   * 必做对照」的计划记成正常发现。首个被受理的提交即绑定（后续提交只计 rejected）。
   */
  applyRouteCompare?: (payload: unknown, pos?: AgentLoopTurnPosition) => Promise<RouteCompareApplyResult>
  /**
   * sandbox 命令处理（`--v3-sandbox`，生产 Tool 臂专用；缺省 = 未启用 ⇒ 协议错误）。
   *
   * 提供本回调即同时启用三件事：
   * ① 协议里出现 `{"action":"sandbox",...}`（`protocolHint` 与本命令分支）；
   * ② **每次受理（`ok === true`）追加 1 轮**，总追加 ≤ `sandboxCorrection.max`（夹紧 ≤2）；
   * ③ 受理/拒绝都记进 `stats.sandbox` 的诊断段（**不写进模型对话**）。
   *
   * 纪律（判据都在本驱动器内，调用方只负责命令 schema 与工具执行）：
   * - 追加的轮次**只由被受理的调用换来**：拒绝（`ok === false`）不加轮、不消耗 COR
   *   ——「没调用工具不能白加 LLM 轮次」；
   * - 追加的轮次是**追加**在 `maxTurns` 之外的，所以工具用得再多也不挤压定稿机会
   *   （`修错后仍能 final`）；`remaining` 仍按生产轮次算（工具轮恒 0），既有闸口
   *   （route_compare 留轮、closingNudge 等）判定一字不变；
   * - 本命令**不改工作树**，与 `request_modules` 同档：不计 `droppedAttempts` /
   *   `totalAttempts`。模型用工具轮继续 draft/final 是正常的下一步。
   */
  applySandbox?: (payload: unknown, pos?: AgentLoopTurnPosition) => Promise<SandboxApplyResult>
  /**
   * 修错回合预算（与 `applySandbox` 配套；缺省 = 未启用追加轮）。
   *
   * `max` = 整 run 最多追加几轮（= 最多几次被受理的沙盒调用），**硬夹紧到
   * `SANDBOX_COR_HARD_MAX`（2）**。每次受理追加 `min(max, granted + 1)`。
   */
  sandboxCorrection?: { max: number; probMax?: number; telemetryMax?: number; allowExtendedRuleMax?: boolean }
  /**
   * final 收尾核验（patch 模式建议提供：静态回放 diff + 断言报告）。
   * 前 2 次 final 未通过核验则打回继续，第 3 次起放行（防死循环）。
   */
  finalGate?: (result: D, pos?: AgentLoopTurnPosition) => Promise<FinalGateResult>
  /** Closed P1 protocol. Owns every command before legacy parsing, retries and salvage. */
  stagedCommand?: (raw: unknown, pos: AgentLoopTurnPosition) => Promise<{
    command: "diagnose" | "patch" | "final" | "search_traces" | "read_trace_window" | null; feedback: string; historyCommand?: string; failed?: boolean; acceptedPatch?: boolean; result?: D
  }>
  /** A strict candidate rejection permits at most one replacement of that same command. */
  strictCandidate?: { repairOnce: boolean; claimRepair: () => Promise<void> }
  /** Optional restricted wire protocol, checked before projection or salvage. */
  commandEnvelopeIssue?: (raw: unknown) => string | null
  /** 测试注入点：替代真实 chatCompletion */
  responder?: (
    messages: HarnessChatMessage[],
    llm: AgentLoopLlmOptions & { seed?: number },
  ) => Promise<{ content: string; reasoningContent?: string; usage?: Record<string, unknown>; finishReason?: string; refusal?: string }>
  /**
   * M2：每 run 允许的**免费重试**次数（`PayloadCheck.freeRetry`，缺省 1）。
   * 缺省 1 = 恰好兑现 patch 协议「reject once to ask for confirmation」的承诺；
   * 模型原地重复同一错误时第 2 次起按普通失败消耗轮次（有界）。
   */
  maxFreeRetries?: number
  /**
   * 受控恢复（2026-11-06 用户批准 B3；缺省 undefined = legacy 逐字节不变）：每轮反馈生成后，
   * 由调用方判断「剩余轮次 ≤2 且工作树已通过正式门」时追加收尾提示（要求下一次提交 bare final）。
   * 只改反馈文本：不自动 final、不代替模型裁决、不修改计划、不放宽任何硬门。
   */
  closingNudge?: (info: { turn: number; remaining: number }) => string | null
}

export type ResponseEventKind =
  | "provider_refusal"
  | "empty_response"
  | "json_parse_failure"
  | "command_protocol_error"
  | "successful_salvage"
  | "command_exception"
  | "finish_reason_unknown"

export interface ResponseEventStats {
  providerRefusals: number
  emptyResponses: number
  jsonParseFailures: number
  commandProtocolErrors: number
  successfulSalvages: number
  commandExceptions: number
  finishReasonUnknown: number
}

/**
 * 供应商**显式拒答**的 finish_reason 取值（各家的同义不同形）：
 * - `content_filter` —— OpenAI / Azure 系内容审核命中；
 * - `refusal` —— OpenAI 新版与部分兼容端点；
 * - `safety` —— 部分网关（如 Anthropic 风格适配层）的安全拒答。
 *
 * 判据刻意只认显式信号：响应正文里出现「rejected / high risk」等散文**不**据此分类
 * （模型也可能在讨论被拒的动作），那类只能靠 refusal 字段或 finish_reason 佐证。
 */
const PROVIDER_REFUSAL_FINISH_REASONS: ReadonlySet<string> = new Set(["content_filter", "refusal", "safety"])

export interface HarnessTurnRecord {
  turn: number
  /** assistant 原始输出（content；content 空时为 reasoning 摘要标记） */
  raw: string
  command: string | null
  /** harness 回注的 user 消息（模块内容 / 校验反馈 / 协议错误） */
  feedback: string
  usage?: Record<string, unknown>
  latencyMs: number
  /**
   * H7（2026-09-19）：本轮 API 响应的 `finish_reason`（`stop` / `length` / …；端点未给
   * 该字段时缺省）。**截断与格式错误的唯一区分依据**——审计时 d0-cf 第 4 轮那类
   * 「干净 EOF + 半截 JSON」在旧 transcript 里完全不可判定。
   */
  finishReason?: string
  /** 本轮独立响应事件；同一轮可同时为空响应与 reasoning salvage 等组合 */
  responseEvents?: ResponseEventKind[]
  /** M2：本轮为免费重试（不消耗轮次），同 turn 号会在 transcript 里出现多条 */
  freeRetry?: boolean
  /**
   * 思维链另行落档（2026-09-21，**不影响当前管线**）：本轮 API 响应的完整
   * `reasoningContent`（非空时）。**不进 transcript.jsonl**（`writeHarnessSidecars`
   * 序列化时剥除，字节形态不变），由落盘方另写 `<base>.reasoning.jsonl`——
   * 思考模型的 reasoning 占输出量 ~98%，此前 `content || reasoningContent` 短路
   * 使其完全不可观测；该键纯落档，零判定变化。
   */
  reasoning?: string
}

export interface HarnessStats {
  label: string
  model: string
  turns: number
  terminatedBy: "final" | "turn_cap_draft" | "failed"
  /** 轮次耗尽回退时，实际采用的 draft 出自第几轮 */
  adoptedDraftTurn?: number
  /**
   * 本次落盘结果（P2-3，2026-09-17；**增量可选键**，旧 sidecar 无之 ⇒ 读侧按 n/a 处理）：
   * `planWritten` = 本 run 是否写出 plan 文件（`terminatedBy === "failed"` 恒 false，且
   * 该路径上遗留的旧产物会被删除）；`salvage` = 产物是否为「轮次耗尽采用最后通过校验的
   * draft」的兜底落盘（true 时 plan JSON 同步标 `sampling.salvage = true` 并按标注后内容
   * 重算 planId）。语义与落盘闸实现见 `cli/plan-landing.ts`；本模块不写文件，故这两键由
   * 调用方的落盘闸写入（`runAgentLoop` 自身不置位）。
   */
  planWritten?: boolean
  salvage?: boolean
  /**
   * B4（2026-11-09）：本 sidecar 属于哪一代 / 哪一轮 / 第几次 attempt。
   *
   * 动因：`reflect.harness.json` 是**固定路径**，同一模型的 r1…r4 与同代的成功/失败 attempt
   * 全部写到同一文件 ⇒ 只剩最后一次落盘（v40 现场只剩 40 份 r4）。三个键是事后分组的唯一锚点，
   * **且必须与按代留存副本一起用**：单看固定路径那一份永远只能读到「最后一次」的事后状态。
   *
   * 增量可选键（旧 sidecar 无之 ⇒ 读侧按未知代次处理）；由落盘闸的调用方写入，
   * `runAgentLoop` 自身不置位（与本接口其余落盘键同侧）。
   */
  generation?: number
  round?: number
  attempt?: number
  /** 落盘质量判定；turncap 可写诊断文件，但 admissible=false，不能冒充正式成功 */
  artifactQuality?: ArtifactQualityAssessment
  admissible?: boolean
  diagnosticOnly?: boolean
  moduleRequests: {
    total: number
    perKind: Record<string, number>
    log: Array<{ turn: number; kind: string; id?: string | number; reason?: string }>
  }
  drafts: number
  finalAttempts: number
  /**
   * 协议错误（无法解析为命令、**且未能 salvage**）的次数。
   *
   * 2026-11-09（B5）起与 `salvaged` 分开计数：成功 salvage 只进 `salvaged`，不再同时
   * 计进本字段（旧口径二义——「实际是 62 次解析失败 + 49 次 salvage」在 sidecar 里只剩
   * 一个 111，两件事无法分离）。跨该断点比较时旧口径 = `protocolErrors + salvaged`。
   */
  protocolErrors: number
  /** 被抢救的协议错误数（漏 action 包装但产物完整，已按 draft/patch/switch_route 受理） */
  salvaged: number
  /** 被合并的 patch 命令数（仅 reflect 修订模式） */
  patches: number
  /**
   * 「落盘但未定稿」的 op 总数（2026-09-15 第六轮，规格 ④）：
   * `terminatedBy !== "final"` 且本 run 有已合并的 patch 时 = 该 run **已合并的 patch op
   * 总数**（累计合并记录；无 patch 合并记录 → 0）；`terminatedBy === "final"` 时恒 0。
   *
   * 语义：patch 模式下产出 = 基树 + 累计 patch——模型从未交出 final 草案，静态回放断言
   * 在 engine-only 臂结构性 no-target（§8：thenMiss 类修订恒 ineffective/no-target，且
   * 断言不阻断），故这类 op 属**零确认落盘**，单列以便过程审读（不阻断、不改产出）。
   * 累计口径与调用方一致：全量 draft/final 稿被采纳时累计 patch 被覆盖 →
   * 本计数同步归零（与 `run-plan-reflect` 的 `appliedPatchOps = 0` 同口径）。
   */
  landedOpsWithoutFinal: number
  /**
   * 被成功嫁接的 switch_route 命令数（reflect 换轴，仅 --patch harness 模式且
   * 注入「替代路线参考」段时可用；被拒的 switch_route 计入
   * issueHistogram.patchRejected / rejected[stage=patch]，与 patch 被拒同口径）。
   */
  routeSwitches: number
  /**
   * `--route-audit on` 的审计轮统计（**增量可选键**：route-audit off 时不写 ⇒ 旧产物形状
   * 逐字节不变）。
   *
   * - `submitted` = 被服务端接受的 route_audit 命令数（正常恒 1：重复提交被拒）；
   * - `rejected` = 被拒的 route_audit 命令数（schema / 证据闭集 / 分支条件不合格）；
   * - `branch` = 最终保存的分支（未提交 = 缺省键）。
   *
   * 不写进 `issueHistogram`：审计是协议的第一步、不是被丢弃的修订尝试（与 patch 被拒的
   * 语义不同——后者已经尝试改树）。
   */
  routeAudit?: { submitted: number; rejected: number; branch?: string }
  /**
   * V2 首段路线对照的摘要（**增量可选键**：未启用本阶段时整键缺省 ⇒ 旧产物形状逐字节
   * 不变）。完整提交在旁档 `<out>.route-compare.json`，逐轮原文在 transcript（该轮
   * `command === "route_compare"`）。`openerFirstCharacterMatch` 由 author CLI 在跑完
   * 落盘前补写（口径 = `v2-route-compare.ts` 的 `checkRouteOpener`：只比较声明首发角色，
   * 不宣称机械等价）。
   */
  routeCompare?: RouteCompareStats
  /**
   * `--v3-sandbox` 修错回合的统计（**增量可选键**：不给 `applySandbox` 时整键缺省 ⇒
   * Mental 臂的 harness 产物逐字节不变，读侧无需分支）。
   *
   * - `corMax` = 本 run 允许的最大追加轮数（夹紧后的 `sandboxCorrection.max`）；
   * - `callsAccepted` / `callsRejected` = 被受理（真的执行了工具、换来一轮）/ 被拒的沙盒命令数；
   * - `corGranted` = 实际追加的轮数（= `callsAccepted`，且 ≤ `corMax`）；
   * - `records` = 适配器的本地诊断记录（形状由适配器定；驱动器只原样存档，**不进模型**）。
   *
   * 与 `turns` 的关系：`turns` 仍只数真实发生的 LLM 请求（含工具换来的追加轮），
   * `turns = 生产轮 + corGranted`。工具命令本身与 `request_modules` 同档，不计 attempt。
   */
  sandbox?: {
    corMax: number
    callsAccepted: number
    callsRejected: number
    corGranted: number
    ruleCorMax?: number
    ruleCorGranted?: number
    probCorMax?: number
    probCorGranted?: number
    telemetryCorMax?: number
    telemetryCorGranted?: number
    records: unknown[]
  }
  /** Opt-in E_r telemetry and composite patch-operator audit. */
  telemetry?: {
    calls: number
    splitRuleCalls: number
    splitRuleValidated: number
    demoteToIntentCalls: number
    demoteToIntentValidated: number
    /** Opt-in `--v3-telemetry-require-query`: number of one-time final redirects issued. */
    finalRedirects?: number
  }
  /** 被 finalGate 打回的 final 次数 */
  gatedFinals: number
  /**
   * M2（2026-09-19）：被**免费重试**（`PayloadCheck.freeRetry`）吸收的失败次数。
   * 这些轮次进了 `counters.droppedAttempts` 但不占 `turns`——`turns + freeRetries`
   * 才是真实的 LLM 调用轮数（transcript 行数）。
   */
  freeRetries: number
  /**
   * H7（2026-09-19，**增量可选键**）：逐轮 API `finish_reason` 直方图
   * （如 `{"stop":3,"length":1}`）。旧 sidecar 无此键 ⇒ 读侧按 n/a；
   * 端点不给该字段时本键缺省（不写空对象）。
   * 用途：把「输出被 maxTokens/网关截断」与「模型输出格式错误」分开——
   * 两者在 `protocolErrors` / `issueHistogram.format` 里同形。
   */
  finishReasons?: Record<string, number>
  /**
   * B3（2026-09-21，**增量可选键**）：被**显式全量稿**（draft/final 带 payload）覆盖掉的
   * **已合并 patch op 数**。此前的 `stats.patches` 是**命令数**、且被全量稿覆盖时
   * 只把内部 `mergedPatchOps` 归零（`landedOpsWithoutFinal` 随之归零），但没有任何键记录
   * 「覆盖了多少条 op」⇒ 产物构成无法从 sidecar 复原（iter 批 d0 r2 实测覆盖 13 条）。
   * **B4 勘误（2026-09-21）**：裸 final（以累计 patch 为产出）**不计入**本键——旧口径把它
   * 与全量稿同路处理，使该 run 的覆盖量虚高到 `totalAppliedOps`（见 docs §10.37）。
   * 旧 sidecar 无此键 ⇒ 读侧按 n/a。
   */
  overwrittenAppliedOps?: number
  /**
   * B3（2026-09-21，**增量可选键**）：落盘树来源（`"patches"` = 最后一次塑造工作树的操作是
   * patch 合并 / 换轴嫁接，**裸 final 收尾亦落此值**——裸 final 的产物就是累计 patch 合并树
   * 本身（B4 勘误，2026-09-21）；`"overwriteDraft"` = 最后一稿是**显式全量稿**并覆盖了此前
   * 累计的 patch）。与 replay-report 的同名键同源（判定单点 = `cli/replay-report.ts` 的
   * `classifyFinalAdoption`，口径见其 `ReplayReport` 注释与 docs §10.37）。
   * 旧 sidecar 无此键 ⇒ 读侧按 n/a。
   */
  finalSource?: "overwriteDraft" | "patches"
  /**
   * 校验期 issue 类别直方图（WP2 P0-4）：draft/final 校验未通过的 issues 逐条按
   * `classifyIssueText` 机械分类（deadRule/closedSet/format），协议错误轮计 format，
   * patch 被拒的 issues 计 patchRejected（逐条），lint findings 计 lint（逐条）。
   * 2026-09-08 起 lint 按 `finding.kind` 分桶：`card-face` = 卡面数值校核发现
   * （lint 的子集，不再靠 message 文本分类）。2026-09-11 起 `repetition` = 重复模式
   * 发现（pattern-stats 的 P1..P6 转译，同口径的 lint 子集）。2026-09-15 起
   * `sequence` = 旗标链发现（pattern-stats 的 probeSequenceChains 转译，5 子类，同口径）。
   */
  issueHistogram: { deadRule: number; format: number; closedSet: number; lint: number; cardFace: number; repetition: number; sequence: number; mesh: number; patchRejected: number }
  /**
   * 被拒 draft/patch 逐条留档（WP2 P0-4）：stage=draft = draft/final 校验未通过
   * （reasonCode = 主导 issue 类别），stage=patch = patch 被拒（reasonCode 恒
   * "patchRejected"）。2026-09-13：只有 advisoryIssues（issues 为空，如 author 侧
   * 纯 lint 回注）时 reasonCode 记 "lint"。detail = 回注 issues 的拼接截断（≤200 字）。
   * 协议错误轮与 finalGate 打回不进本表（前者只进 issueHistogram.format，后者已有 gatedFinals）。
   */
  rejected: Array<{ stage: "draft" | "patch"; round: number; reasonCode: string; detail: string }>
  /**
   * WP2 P0-4 计数器：lintFindings = 累计 lint 发现数；droppedAttempts = 被丢弃的
   * attempt（draft/final 校验未通过 + patch 被拒 + 协议错误轮）；totalAttempts =
   * draft/final/patch 命令轮 + 协议错误轮（request_modules 不算 attempt）。
   * 2026-09-08：cardFaceFixed = 循环内早前 draft/patch lint 出现过、但最终采纳稿的
   * lint 未再出现的 card-face finding 键（kind|path|message）去重计数——LLM 主动
   * 修正卡面数值错误的次数探针。
   * 2026-09-11：repetition = 累计 kind="repetition" 的 lint 发现数（= issueHistogram
   * 的 repetition，draft/final/patch 校验反馈都累计，同一稿多轮重复出现会重复计数）；
   * repetitionFixed = **与 cardFaceFixed 同口径的键差**——循环内早前 draft/patch lint
   * 出现过、最终采纳稿的 lint 未再出现的 repetition 键（kind|path|message）去重计数
   * （无最终采纳稿时按全部 seen 计）。即"终稿相对循环内基线被消掉的重复问题组数"
   * 的键去重下界：并组/删条件都会让该组旧键消失、计入 fixed；聚合类 issue（计数
   * 写进 message）在计数变化时会同时产生"旧键消失 + 新键出现"，故本值只作趋势探针，
   * 不与"实际合并的家族数"逐一对应。
   * 2026-09-15：sequence = 累计 kind="sequence" 的 lint 发现数（= issueHistogram
   * 的 sequence）；sequenceFixed = **与 repetitionFixed 同口径的键差**（早前
   * draft/patch lint 出现过、最终采纳稿未再出现的 sequence 键去重计数；无最终采纳稿
   * 时按全部 seen 计）。sequence 的 finding 文案含计数/配对对象，故该值同样只作趋势探针。
   * 2026-09-15（第六轮）：zeroChainPlans = **定稿产物中旗标链数为 0 的树计数**
   * （`probeSequenceChains(tree).flagChains === 0`；author = 最终采纳树 1 棵、reflect 单树
   * = finalizeMerged 后的树、reflect portfolio = general + 各 single）。与
   * `issueHistogram.sequence` 的语义分工见 `artifactPlansOf` 上方注释：sequence = **坏链
   * 探针计数**，zeroChainPlans = **产物无链计数**——「设施没被使用 ≠ 设施没发现问题」，
   * 两列须并读（sequence=0 且 zeroChainPlans=树数 = 整代未启用序列设施）。
   * **D1（2026-09-15，设计 §6.3）**：本值在 `finish()` 处按**循环内**的产物冻结；
   * reflect 的 patch 兜底在循环之后才落地，故其调用方必须在产物定型后调用
   * `recountArtifactCounters(stats, finalResult)` 重算（否则 sidecar 与落地树脱节）。
   *
   * 2026-09-15（P2 交付物 6，设计 §6.3 的网状腿）：`intents` / `intentEdges` =
   * 定稿产物树内的意图数 / 声明边数（V1 树恒 0）；`zeroIntentPlans` = 产物「意图数 = 0」
   * 的**树计数**（与 `zeroChainPlans` 同法：读的是「设施有没有被用」，不是「设施有没有
   * 被写坏」——坏意图网探针是 P3 的 fields-lint 第 7 类 `mesh`）；
   * `authorAttemptedMesh` = **生成侧一等采用读数**（产物有 ≥1 意图**且** ≥1 边，§6.3），
   * 与 `zeroIntentPlans` 分列（尝试 ≠ 产物健全）。这四个键同样在 `finish()` 处按循环内
   * 产物冻结、由 `recountArtifactCounters` 按**落地树**重算（D1 同源传染，§9.1 风险 6）。
   */
  counters: {
    lintFindings: number
    droppedAttempts: number
    totalAttempts: number
    cardFaceFixed: number
    /** V3 observations excluded from retry, issue and fixed counters (absent in legacy runs). */
    lintObservations?: Partial<Record<PlanLintAdvisoryReason, number>>
    repetition: number
    repetitionFixed: number
    sequence: number
    sequenceFixed: number
    zeroChainPlans: number
    intents: number
    intentEdges: number
    zeroIntentPlans: number
    authorAttemptedMesh: boolean
    mesh: number
    meshUnreachableEdges: number
    meshOrphanIntents: number
    /**
     * cf 计数族（counterfactualClaim 四态；**增量可选键**——旧 sidecar 无之，读侧按 n/a）。
     * 契约：cfClaims = cfHit + cfMiss + cfNoTarget + cfUnparsable（cf-claim.ts 口径）。
     */
    cfClaims: number
    cfHit: number
    cfMiss: number
    cfNoTarget: number
    cfUnparsable: number
  }
  /**
   * content 为空（仅思考链，如烧穿 maxTokens）的轮次统计：
   * total = 发生次数；salvaged = 从思考链提取出有效 JSON 并当作输出的次数；
   * failed = 思考链无有效 JSON、按协议错误处理的次数。benchmark 质量探针。
   */
  reasoningOnly: { total: number; salvaged: number; failed: number }
  /** 独立响应事件计数；protocolErrors 仅保留命令协议兼容口径 */
  responseEvents: ResponseEventStats
  /** 已知字段的累计值；整轮或字段缺失时为 null，未知次数单列，绝不把缺失误报为 0 */
  tokens: {
    prompt: number | null
    completion: number | null
    reasoning: number | null
    /**
     * prompt 中命中缓存的部分（2026-10-31 增量）。**是 prompt 的子集，不是额外增量**：
     * 总输入 = prompt，其中 cached 按缓存价计费。旧 sidecar 无此键 ⇒ 读侧按 n/a
     * （与"未知"区分：缺键是没记，null 是记了但端点没给数）。
     */
    cached: number | null
    available: boolean
    unknown: { responses: number; prompt: number; completion: number; reasoning: number; cached: number }
  }
  wallMs: number
  /** 失败时的错误说明 */
  error?: string
}

export interface AgentLoopOutcome<D> {
  status: HarnessStats["terminatedBy"]
  /** final 通过时为 final 产物；turn_cap_draft 时为最近通过校验的 draft 产物 */
  result?: D
  stats: HarnessStats
  turns: HarnessTurnRecord[]
}

interface Command {
  action: "request_modules" | "draft" | "final" | "patch" | "switch_route" | "route_audit" | "route_compare" | "sandbox"
  requests?: ModuleRequest[]
  /** 命令级 reason（request_modules 的整批理由；请求级 reason 优先） */
  reason?: string
  /** draft/final 的产物载荷：author 用 plan 键，reflect 用 result 键，两者都接受 */
  payload?: unknown
  /**
   * draft/final 命令**顶层**的公共设计说明（白名单键，WP3）：只做透传，不校验、不落盘；
   * 由 `check` 的第四参数交给需要它的调用方（author 的 `--population-author-note`）。
   */
  thoughtSummary?: string
  /** patch 命令载荷 */
  patch?: PatchCommand
  /** switch_route 命令载荷 */
  routeSwitch?: RouteSwitchCommand
  /** route_audit 命令载荷（未经校验的原始对象；校验在 applyRouteAudit） */
  routeAudit?: RouteAuditPayload
  /** route_compare 命令载荷（未经校验的原始对象；校验在 applyRouteCompare） */
  routeCompare?: unknown
  /**
   * sandbox 命令载荷（`--v3-sandbox` 专用；**未经校验的原始对象**）。
   *
   * 形状 / 闭集 / 步数 / `ownHand` / `ownDice` / `rounds` 全部由调用方注入的
   * `applySandbox`（cli/v3-sandbox-correction.ts 的 `parseV3SandboxCommand`）校验：
   * 本驱动器只做命令路由、COR 记账与协议错误反馈，不认识沙盒业务的任何字段——
   * 这样 Mental 臂（不给 applySandbox）连"沙盒"这个词都不会出现在协议里。
   */
  sandbox?: unknown
}

/** 当前回合可用的命令集合（协议错误提示与未知 action 报错按此列出） */
interface CommandActions {
  patch: boolean
  switchRoute: boolean
  routeAudit: boolean
  routeCompare: boolean
  sandbox: boolean
}

function comparisonWindowClosed(remaining: number): string {
  return `There is not enough time for another comparison, a draft and a final (${remaining} turns left). This run is NOT admitted as a discovery.`
}

/** 协议错误反馈里的命令格式提示（两处共用；draft/final 的产物键 plan / result 均可） */
function protocolHint(remaining: number, actions: CommandActions): string {
  const extra = [
    ...(actions.routeAudit ? ['{"action":"route_audit","opening":{...},"resourceAxis":{...},"winCondition":{...},"branch":"keep|local_revision|opening_rewrite|route_switch|full_reauthor|composite_rewrite","branchEvidenceRefs":[...],"reason":"..."}'] : []),
    ...(actions.routeCompare && hasRouteCompareBudget(remaining) ? ['{"action":"route_compare",...} (use the first-stage comparison schema)'] : []),
    ...(actions.patch ? ['{"action":"patch","ops":[...]}'] : []),
    ...(actions.switchRoute
      ? ['{"action":"switch_route","candidateIndex":<candidateIndex>,"units":["opening"|"fallback"|"rules"|"phase:<phaseId>"|"intent:<intentId>"],"reason":"...","falsifiableClaim":"..."}']
      : []),
    // 沙盒命令只在 Tool 臂出现（Mental 臂不注册 applySandbox ⇒ 提示里没有这一项）
    ...(actions.sandbox
      ? ['{"action":"sandbox","tool":"dry_run_opening"|"simulate_line","opening"|"line":[<action spec>...],"ownHand":[<card defId>...],"ownDice":[<1..8>...],"rounds":1|2} (deterministic dry run; each executed call grants one extra request, at most 2 per run)']
      : []),
  ]
  return `Emit exactly one JSON command per turn: {"action":"request_modules",...} / {"action":"draft","plan":{...}} / {"action":"final","plan":{...}} (the draft/final payload may also use the "result" key${extra.length > 0 ? `; this round additionally accepts ${extra.join(" / ")}` : ""}; ${remaining} turns left).`
}

class CommandProtocolError extends GiTcgError {
  constructor(message: string, readonly salvageAllowed = false) {
    super(message, { omitLogs: true })
  }
}

const PLAN_SHAPE_KEYS = ["opening", "phases", "rules", "fallback", "intents"] as const

/**
 * 计划形状键的现有集合（命令层与嵌套层共用）。
 *
 * `intents` 必须在列：GamePlanV2 允许意图网为主，模型把
 * `{"action":"draft","intents":[...]}` 放在 action 同级、或把只带 `intents`(+`rules`) 的
 * 片段留在 predictions 里时，缺这个键会让「放错位置」被误报成「零规则稿/缺 plan」——
 * 真实反馈通道给出的是错诊断，模型据此会去补一份完整计划而不是把已有计划挪进 `.plan`。
 */
function planShapeKeysOf(value: Record<string, unknown>): string[] {
  return PLAN_SHAPE_KEYS.filter((key) => value[key] !== undefined)
}

/**
 * 嵌套对象是否「长得像计划」：≥2 个计划形状键，且至少含 `opening` 或 `intents`
 * （V1 计划必有 `opening`；V2 允许意图网为主，`intents` + 任一形状键即可判）。
 * 单键对象不判——避免把普通数据对象误报成错位计划。
 */
function looksLikePlan(keys: readonly string[]): boolean {
  if (keys.length < 2) return false
  return keys.includes("opening") || keys.includes("intents")
}

function nestedPlanShape(value: unknown, path: string, allowedRoots: ReadonlySet<unknown>, depth = 0): { path: string; depth: number; keys: string[] } | null {
  if (!isPlainObject(value) || depth > 12) return null
  if (!allowedRoots.has(value)) {
    const keys = planShapeKeysOf(value)
    if (looksLikePlan(keys)) return { path, depth, keys }
  }
  for (const [key, child] of Object.entries(value)) {
    if (!isPlainObject(child)) continue
    const found = nestedPlanShape(child, `${path}.${key}`, allowedRoots, depth + 1)
    if (found) return found
  }
  return null
}

function planStructureMismatch(parsed: Record<string, unknown>, action: unknown): string | null {
  if (action !== "draft" && action !== "final") return null
  const commandLevelKeys = planShapeKeysOf(parsed)
  if (commandLevelKeys.length > 0) {
    return `structure mismatch: ${commandLevelKeys.join(", ")} appear at the action level (depth 0) alongside action=${action}; move them into ${action}.plan / ${action}.result (or ${action}.result.revisedPlan for reflect). This is a plan-placement error, not a zero-rule plan.`
  }
  const payload = parsed.plan ?? parsed.result
  if (!isPlainObject(payload)) return null
  const allowedRoots = new Set<unknown>([payload])
  if (isPlainObject(payload.revisedPlan)) allowedRoots.add(payload.revisedPlan)
  // 深度口径以**命令根对象**为 0（与上面 action level 的 depth 0 同源）：payload 本身
  // 位于 action 之下 = 深度 1，故 plan 内 predictions 里的错位计划报 depth 2。
  const nested = nestedPlanShape(payload, parsed.plan !== undefined ? "$.plan" : "$.result", allowedRoots, 1)
  if (nested) {
    return `structure mismatch: ${nested.keys.join(", ")} form a plan-shaped object at ${nested.path} (depth ${nested.depth}), outside the actual plan root. Move the complete plan to ${action}.plan / ${action}.result (or ${action}.result.revisedPlan for reflect); do not leave it inside predictions or another sibling object. This is a plan-placement error, not a zero-rule plan.`
  }
  return null
}

export function formatJsonParseFailureHint(raw: string, errorMessage: string): string {
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)]
  let candidate: string
  if (fenced.length > 0) {
    candidate = fenced[fenced.length - 1]![1]!.trim()
  } else {
    const start = raw.indexOf("{")
    if (start < 0) return ""
    candidate = raw.slice(start)
  }
  if (!candidate.includes("{")) return ""

  let pos = -1
  let fallbackDetail = ""
  const directMatch = /at position (\d+)/.exec(errorMessage)
  if (directMatch) {
    pos = Number(directMatch[1])
  }
  if (!Number.isInteger(pos) || pos < 0 || pos > candidate.length) {
    try {
      JSON.parse(candidate)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      fallbackDetail = msg
      const m = /at position (\d+)/.exec(msg)
      pos = m ? Number(m[1]) : -1
    }
  }
  if (!Number.isInteger(pos) || pos < 0 || pos > candidate.length) return ""

  const startIdx = Math.max(0, pos - 100)
  const endIdx = Math.min(candidate.length, pos + 100)
  const before = candidate.slice(startIdx, pos).replace(/\r\n/g, "\n")
  const after = candidate.slice(pos, endIdx).replace(/\r\n/g, "\n")
  const prefix = startIdx > 0 ? "..." : ""
  const suffix = endIdx < candidate.length ? "..." : ""
  return `Syntax location${fallbackDetail ? ` (${fallbackDetail})` : ""}:\n${prefix}${before}<<< ERROR HERE >>>${after}${suffix}`
}

function parseCommand(raw: string, actions: CommandActions, strict = false, envelopeIssue?: (raw: unknown) => string | null): Command {
  const parsed = (strict || envelopeIssue ? JSON.parse(raw) : extractJson(raw, actions.patch ? { truncationRepair: "bare-final-only" } : undefined)) as Record<string, unknown>
  const issue = envelopeIssue?.(parsed)
  if (issue) throw new CommandProtocolError(issue)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CommandProtocolError("output is not a JSON object")
  }
  const action = parsed.action
  // 结构错位的提示优先级高于 strict 的未知键清单：`{"action":"draft","intents":[…],…}` 这类
  // 「整棵计划放错层级」在 strict 候选路径上同样应先拿到可执行的 placement 诊断（模型据此把
  // 计划挪进 `.plan`/`.result`），而不是先把 plan 形状键报成「unexpected keys」。
  // **准入不放宽**：两者都是 `CommandProtocolError`（本判据不带 salvageAllowed），照旧拒收。
  const structureMismatch = planStructureMismatch(parsed, action)
  if (structureMismatch) throw new CommandProtocolError(structureMismatch)
  // The legacy parser projects away unused properties. A strict candidate must not be
  // admitted as a different (e.g. bare final) command by dropping a misplaced plan.
  if (strict && (action === "patch" || action === "draft" || action === "final")) {
    const allowed = action === "patch" ? ["action", "ops", "predictionPostmortem", "predictions", "atomicSet", "reason"] : ["action", "plan", "result", "reason", "thoughtSummary"]
    const unknown = Object.keys(parsed).filter(key => !allowed.includes(key))
    if (unknown.length) throw new CommandProtocolError(`unexpected ${action} command keys: ${unknown.join(", ")}`)
    if ("plan" in parsed && "result" in parsed) throw new CommandProtocolError("submit either plan or result, not both")
  }
  if (action === "request_modules" || action === "draft" || action === "final") {
    return {
      action,
      requests: Array.isArray(parsed.requests) ? (parsed.requests as ModuleRequest[]) : undefined,
      reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
      payload: parsed.plan ?? parsed.result,
      // 白名单顶层键（WP3）：只透传给 `check` 的第四参数，非字符串一律按缺失处理
      thoughtSummary: typeof parsed.thoughtSummary === "string" ? parsed.thoughtSummary : undefined,
    }
  }
  if (action === "patch") {
    return {
      action,
      reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
      patch: { ops: parsed.ops, predictionPostmortem: parsed.predictionPostmortem, predictions: parsed.predictions, ...(parsed.atomicSet !== undefined ? { atomicSet: parsed.atomicSet } : {}) },
    }
  }
  if (action === "switch_route") {
    return {
      action,
      reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
      routeSwitch: {
        candidateIndex: parsed.candidateIndex,
        units: parsed.units,
        reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
        falsifiableClaim: typeof parsed.falsifiableClaim === "string" ? parsed.falsifiableClaim : undefined,
      },
    }
  }
  if (action === "route_audit") {
    // 原样透传：未知键 / 证据闭集 / 分支条件由 applyRouteAudit 校验（严格 schema 在
    // cli/route-audit.ts 的 validateRouteAuditCommand）。这里只提取已知键，未知键由
    // 校验层点名拒绝（与 patch 的 parsePlanPatchCommand 同策略：不在驱动器里静默丢弃）。
    const { action: _a, ...rest } = parsed
    return { action, routeAudit: rest as RouteAuditPayload }
  }
  if (action === "route_compare") {
    // 同 route_audit：原样透传，严格 schema 在 cli/v2-route-compare.ts 的
    // validateRouteCompareCommand。启用与否由循环分支判定（未启用 ⇒ 协议错误，
    // 与 route_audit 的「not enabled」同一条通道），保持 reflect / v1 的零影响。
    const { action: _a, ...rest } = parsed
    return { action, routeCompare: rest }
  }
  if (action === "sandbox" && actions.sandbox) {
    // 沙盒命令同样原样透传：工具闭集 / 步数 / ownHand / ownDice / rounds 的校验在
    // cli/v3-sandbox-correction.ts 的 parseV3SandboxCommand（驱动器不认识业务字段）。
    // **未启用**（无 applySandbox，或 COR 预算已用尽）⇒ 不在这里受理：落到下面的
    // unknown action 分支，`available` 列表里也没有它——Mental 臂连命令名都不存在。
    const { action: _a, ...rest } = parsed
    return { action, sandbox: rest }
  }
  const valid = [
    "request_modules",
    "draft",
    "final",
    ...(actions.routeAudit ? ["route_audit"] : []),
    ...(actions.routeCompare ? ["route_compare"] : []),
    ...(actions.patch ? ["patch"] : []),
    ...(actions.switchRoute ? ["switch_route"] : []),
    ...(actions.sandbox ? ["sandbox"] : []),
  ]
  throw new CommandProtocolError(`unknown action: ${String(action)} (available: ${valid.join(" / ")})`, action === undefined)
}

/**
 * 协议错误抢救：模型输出完整产物但漏写 action 包装（round25-r2 实测 34k reasoning
 * 因此整体丢弃）。识别四类可抢救形态，按 draft / patch / switch_route 受理：
 * ① 顶层 plan / result 键；② 顶层即 GamePlanV1；③ 顶层即 ReflectPlanResultV1
 * （或含 ruleVerdicts 数组）；④ 含 ops 数组（漏 action 的 patch）；⑤ 含
 * units + candidateIndex（漏 action 的 switch_route）。
 */
function salvageCommand(raw: string, actions: CommandActions): Command | null {
  let parsed: unknown
  try {
    parsed = extractJson(raw, actions.patch ? { truncationRepair: "bare-final-only" } : undefined)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const o = parsed as Record<string, unknown>
  // 声明了 action="sandbox" 的输出**绝不**被抢救成 draft：沙盒命令的顶层键
  // （opening / line）会被"顶层 plan 形状"启发式误判，抢救会把一次工具请求悄悄
  // 变成一次草案提交（计划内容还没有任何修订）。
  if (o.action === "sandbox") return null
  if (Array.isArray(o.ops)) {
    return { action: "patch", patch: { ops: o.ops, predictionPostmortem: o.predictionPostmortem, predictions: o.predictions, ...(o.atomicSet !== undefined ? { atomicSet: o.atomicSet } : {}) } }
  }
  if (Array.isArray(o.units) && o.candidateIndex !== undefined) {
    return {
      action: "switch_route",
      routeSwitch: {
        candidateIndex: o.candidateIndex,
        units: o.units,
        reason: typeof o.reason === "string" ? o.reason : undefined,
        falsifiableClaim: typeof o.falsifiableClaim === "string" ? o.falsifiableClaim : undefined,
      },
    }
  }
  const payload = o.plan ?? o.result
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return { action: "draft", payload }
  }
  if (o.version === "GamePlanV1" || o.version === "ReflectPlanResultV1" || Array.isArray(o.ruleVerdicts)) {
    return { action: "draft", payload: o }
  }
  return null
}

// ── 零链告警列：定稿产物的旗标链探针（② counters.zeroChainPlans，2026-09-15 第六轮）──
//
// 与 `issueHistogram.sequence` 的语义分工（重要，勿混读）：
// - `issueHistogram.sequence` / `counters.sequence` = **坏链探针计数**（fields-lint 第 6 类
//   逐条 finding：dead-end / orphan / diluted / inverse pair / saturation setup）——
//   它只看得见"设施被写坏了"的那些树；
// - `counters.zeroChainPlans` = **定稿产物中旗标链数为 0 的树计数**（`flagChains === 0`
//   的树有几棵）——「设施没被使用」，而**不是**「设施没发现问题」：一棵既无写侧也无读侧
//   的树在 sequence 直方图上是 0 发现、同时正好落进本列。两列必须并读：sequence=0 且
//   zeroChainPlans=总树数 = 序列设施整代未被使用（能力/提示词层问题，不是链质量信号）。

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/**
 * 是否像一棵可探测的决策树：`version ∈ {GamePlanV1, GamePlanV2}` 且 `rules`/`phases`
 * 为数组或缺省（probeSequenceChains 的池构造只遍历这两个数组；形态异常即不认，
 * 避免计数器把非树对象/损坏形态喂进探针）。
 *
 * 2026-09-15（P2）：V2 一并接受——`GamePlanV2` 只比 V1 多 `intents`，其余键逐字同形
 * （设计 §3.1/§3.3 的退化等价），故链探针与 mesh 探针都能直接读同一棵树。
 * 类型谓词仍标注 `GamePlanV1`（V1 是两者的公共形状）；V2 的独有键在运行时原样存在，
 * mesh 计数经 `asMeshPlan` 视图读取。
 */
function isPlanTreeShape(v: unknown): v is GamePlanV1 {
  if (!isPlainObject(v)) return false
  if (v.version !== "GamePlanV1" && v.version !== "GamePlanV2") return false
  const rulesOk = v.rules === undefined || Array.isArray(v.rules)
  const phasesOk = v.phases === undefined || Array.isArray(v.phases)
  return rulesOk && phasesOk
}

/** V2 树 → mesh 探针视图（只多读 `intents`；V1 树该键缺省 ⇒ 空意图网） */
function asMeshPlan(tree: AnyGamePlanV1V2): MeshPlanInput {
  return tree as unknown as MeshPlanInput
}

/**
 * 抽取本 run 的**定稿产物树**（② zeroChainPlans 的装配口径；不是模型中间提交的原始稿）：
 * - author 路径：`D` 本身即 GamePlanV1（1 棵）——author 的 check 回调 return 的是
 *   prepareCandidate 之后的树；
 * - reflect 单树路径：`D.revised` = `finalizeMerged` 之后的树（1 棵；`D.result.revisedPlan`
 *   是模型本次提交的原始稿，语义上不是最终采纳稿，故不取）；
 * - reflect portfolio 路径：`D.workingPortfolio` = general + 各 single（0..N 棵；
 *   general 与 `revised` 同引用，按对象身份去重）。
 * 探测顺序 portfolio → revised → D 自身，命中即返回；都不是树（failed / 无产物）→ `[]`
 * （zeroChainPlans 计 0）。
 */
export function artifactPlansOf(result: unknown): GamePlanV1[] {
  if (!isPlainObject(result)) return []
  const out: GamePlanV1[] = []
  const seen = new Set<GamePlanV1>()
  const push = (v: unknown): void => {
    if (!isPlanTreeShape(v) || seen.has(v)) return
    seen.add(v)
    out.push(v)
  }
  if (isPlainObject(result.workingPortfolio)) {
    const wp = result.workingPortfolio
    push(wp.general)
    if (Array.isArray(wp.singles)) {
      for (const s of wp.singles) if (isPlainObject(s)) push(s.plan)
    }
    if (out.length > 0) return out
  }
  push(result.revised)
  if (out.length > 0) return out
  push(result)
  return out
}

/**
 * 定稿产物中 `probeSequenceChains(tree).stats.flagChains === 0` 的树计数（规格 ②；探针把
 * 计数装在 `SequenceChainProbe.stats` 内，故是 `.stats.flagChains`）。
 */
export function countZeroChainPlans(result: unknown): number {
  return artifactPlansOf(result).filter((p) => probeSequenceChains(p).stats.flagChains === 0).length
}

/**
 * 定稿产物的 mesh 计数器（设计 §6.3 的 P2 腿；纯函数，读落地树）：
 * - `intents` / `intentEdges` = 全部产物树内的意图数 / 声明边数（V1 树恒 0）；
 * - `zeroIntentPlans` = 产物「意图数 = 0」的**树计数**（§6.3：与 `zeroChainPlans` 同法，
 *   读「设施有没有被用」，不是「设施有没有被写坏」——坏意图网探针是 P3 的 lint 第 7 类）；
 * - `authorAttemptedMesh` = **生成侧一等采用读数**（≥1 意图 **且** ≥1 边，§6.3 的
 *   「从未尝试」+1 判定），与 zeroIntentPlans 分列：产物空白 ≠ 生成侧没尝试。
 */
export interface ArtifactMeshCounters {
  intents: number
  intentEdges: number
  zeroIntentPlans: number
  authorAttemptedMesh: boolean
  /**
   * 落地树的机械不可达边数（`static.unreachableEdges` 各树求和；§6.3 counters 的
   * `meshUnreachableEdges`；恒真遮蔽 ∪ 端点不可达，判据 = mesh-stats 的 §6.2）。
   */
  meshUnreachableEdges: number
  /** 落地树的孤立意图数（无入边且无出边且非唯一；§6.3 的 `meshOrphanIntents`） */
  meshOrphanIntents: number
}

export function artifactMeshCounters(result: unknown): ArtifactMeshCounters {
  const meshes = artifactPlansOf(result).map((tree) => collectMeshStatics(asMeshPlan(tree)))
  const intents = meshes.reduce((s, m) => s + m.intents.length, 0)
  const intentEdges = meshes.reduce((s, m) => s + m.edges.length, 0)
  return {
    intents,
    intentEdges,
    zeroIntentPlans: meshes.filter((m) => m.zeroIntent).length,
    authorAttemptedMesh: intents >= 1 && intentEdges >= 1,
    meshUnreachableEdges: meshes.reduce((s, m) => s + m.unreachableEdges.length, 0),
    meshOrphanIntents: meshes.reduce((s, m) => s + m.orphanIntents.length, 0),
  }
}

/**
 * D1 修复（设计文档 §6.3，2026-09-15）：**兜底产物落地之后**重算定稿产物计数器。
 *
 * 缺陷（r8 已实证）：`finish()` 在 `runAgentLoop` 返回前就把 `counters.zeroChainPlans`
 * 冻结在**当时的** result 上——author 路径正确（最终采纳树即产物），但 reflect 的 patch
 * 兜底是在循环**之后**才合成落地产物的（`cli/run-plan-reflect.ts` 的 `turn_cap_draft`
 * 兜底：以累计 patch 重建工作树），该产物可能与被冻结的 draft 树不同。d2s1-r2 形态即：
 * draft 无链（记 1）、兜底补丁补出链（真值 0）⇒ sidecar 与真值脱节。
 *
 * 因此：任何在循环之后**替换**产物的调用方（目前唯一一处 = reflect 的 turn_cap 兜底）
 * 必须在产物定型后调用本函数；否则 sidecar 的零链/零意图计数不可信（mesh 计数器走同一
 * `finish()` 路径，同源传染，见设计 §9.1 风险 6）。
 */
export function recountArtifactCounters(stats: HarnessStats, result: unknown): void {
  stats.counters.zeroChainPlans = result === undefined ? 0 : countZeroChainPlans(result)
  // 2026-09-15（P2）：mesh 四读数同址重算（零意图/意图数/边数/尝试读数与链计数同源传染）
  // 2026-09-15（P3）：§6.3 的两个**落地树**读数（不可达边 / 孤立意图）同址重算
  const mesh = artifactMeshCounters(result)
  stats.counters.intents = mesh.intents
  stats.counters.intentEdges = mesh.intentEdges
  stats.counters.zeroIntentPlans = mesh.zeroIntentPlans
  stats.counters.authorAttemptedMesh = mesh.authorAttemptedMesh
  stats.counters.meshUnreachableEdges = mesh.meshUnreachableEdges
  stats.counters.meshOrphanIntents = mesh.meshOrphanIntents
}

/** 一条已合并 patch 命令的 op 数（plan-patch 的 `appliedOps === cmd.ops`、整批全成或整批拒绝，故命令里的 ops 长度即合并 op 数） */
function patchOpsCount(patch: PatchCommand | undefined): number {
  return Array.isArray(patch?.ops) ? patch.ops.length : 0
}

function usageNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function accumulateUsage(
  tokens: HarnessStats["tokens"],
  usage: Record<string, unknown> | undefined,
): void {
  if (!usage) {
    tokens.unknown.responses++
    tokens.unknown.prompt++
    tokens.unknown.completion++
    tokens.unknown.reasoning++
    tokens.unknown.cached++
    return
  }
  const details = usage.completion_tokens_details as Record<string, unknown> | undefined
  // 缓存命中数：OpenAI 兼容端点在 prompt_tokens_details.cached_tokens（DeepSeek 同形），
  // 少数网关平铺成 cached_tokens。两处都没有 ⇒ 记为未知，不写 0。
  const promptDetails = usage.prompt_tokens_details as Record<string, unknown> | undefined
  const values = {
    prompt: usageNumber(usage.prompt_tokens),
    completion: usageNumber(usage.completion_tokens),
    reasoning: usageNumber(details?.reasoning_tokens ?? usage.reasoning_tokens),
    cached: usageNumber(promptDetails?.cached_tokens ?? usage.cached_tokens),
  } as const
  for (const key of ["prompt", "completion", "reasoning", "cached"] as const) {
    const value = values[key]
    if (value === null) {
      tokens.unknown[key]++
      continue
    }
    tokens.available = true
    tokens[key] = (tokens[key] ?? 0) + value
  }
}

// ── WP2 P0-4：issue 分类计数 + 被拒留档（纯统计，不改反馈文本与决策路径）──

/** issue 文本类别（issueHistogram 键中的三分类；lint/patchRejected 由事件源直接给定） */
export type IssueCategory = "deadRule" | "format" | "closedSet"

/**
 * issue 类别机械分类：deadRule（死规则/引用牌表外 defId/永不命中）优先于
 * closedSet（封闭集合违规：ruleRef 不在原计划/当前树、未知 field/op/层、层前缀），
 * 其余归 format。口径注记同步 docs/oracle-free-harness-metrics.md §7.1。
 */
export function classifyIssueText(text: string): IssueCategory {
  if (/死规则|dead\s*rule|not in deck|not in opponent deck|牌表外|永不命中|never\s*match/i.test(text)) return "deadRule"
  if (/不在原计划|不在当前树|不在.{0,6}计划|封闭集合|合法值形如|未知\s*(op|action|键|层)|unknown\s*(field|op|action|layer|key)|层前缀|不存在/i.test(text)) return "closedSet"
  return "format"
}

/** rejected[].detail 截断上限（规格 §2.3：≤200 字） */
const REJECTED_DETAIL_MAX = 200

function rejectedDetail(issues: string[]): string {
  const joined = issues.join("；")
  return joined.length > REJECTED_DETAIL_MAX ? `${joined.slice(0, REJECTED_DETAIL_MAX - 1)}…` : joined
}

/** 被拒留档的 reasonCode：逐 issue 分类计数后取主导类别（平票按 deadRule > closedSet > format） */
function dominantIssueCategory(issues: string[]): IssueCategory {
  const perCat: Partial<Record<IssueCategory, number>> = {}
  for (const issue of issues) perCat[classifyIssueText(issue)] = (perCat[classifyIssueText(issue)] ?? 0) + 1
  const order: IssueCategory[] = ["deadRule", "closedSet", "format"]
  return order
    .filter((c) => (perCat[c] ?? 0) > 0)
    .sort((a, b) => (perCat[b] ?? 0) - (perCat[a] ?? 0))[0] ?? "format"
}

/** 模块内容块拼成一条 user 消息 */
function formatServedModules(served: ServedModule[], notices: string[]): string {
  const parts = served.map((m) => `## ${m.key}\n\n${m.content}`)
  if (notices.length > 0) parts.unshift(notices.map((n) => `(${n})`).join("\n"))
  return `# Modules served by the harness\n\n${parts.join("\n\n")}\n\nContinue: emit the next JSON command.`
}

/** patch 回注尾段的固定抬头（`PatchApplyResult.advisoryIssues`；钉住措辞便于测试与机检） */
export const PATCH_ADVISORY_HEAD = "Merged — but the static gate reported"

/**
 * patch **合并成功**后的 advisory 尾段（修复批 fix3b）：`advisoryIssues` 为空 / 缺省 ⇒
 * **空串**（merge feedback 逐字节不变）；非空 ⇒ 一行抬头 + 逐条 `- ` 明细（≤20 行，
 * 与 draft/final 分支同一条 20 行截断纪律）。
 *
 * 措辞钉三件事：① 合并**保留**了（`nothing was rolled back`，模型不必重发同一条 patch）；
 * ② 这些问题是 retry-triggering 的（照 draft/final 的口径用 `problems`）；③ 出路 = 后续
 * patch 修掉，或直接 final 由落盘留痕兜住（绝不阻断 patch 流程）。
 */
export function formatPatchAdvisory(advisory: readonly string[] | undefined): string {
  if (advisory === undefined || advisory.length === 0) return ""
  return `\n\n${PATCH_ADVISORY_HEAD} ${advisory.length} problem(s) on the merged work tree (the merge was kept; nothing was rolled back) — fix them with a follow-up patch, or final and they land as recorded risk:\n${advisory.slice(0, 20).map((s) => `- ${s}`).join("\n")}`
}

// ── ruleVerdicts 的 ruleRef 校验（2026-09-15 第六轮 item ① 规格 B）──────────
//
// 纯函数抽出（原先内联在 `run-plan-reflect.ts` 的 ruleRefWarnings 里）：
// ① 保留既有「ruleRef 闭集」判据（base plan 的 global/phase/opening 键；portfolio
//    逐层带层前缀 general:… / single:<label>:…）；
// ② 新增**链级注释 ref** `chain:turn:<name>` / `chain:game:<name>`——合法性 = 链名
//    在当前工作树（**patch 合并后**的树；portfolio 逐层）经 `probeSequenceChains`
//    解得到：writer 侧或 reader 侧任一存在即可（写而无读的 dead-end、读而无写的
//    orphan 读旗标同样算"解得到同名链"，与 chain-stats 的模型同口径）。
//    解不到 → 与"ruleRef 不在原计划"同通道进 warnings（不阻断验收）。
// ③ 链级形态**只作 verdict 注释目标**：patch ops 仍只作用于单条规则（plan-patch
//    的 op 校验自会拒绝链级 ref），reflection 的 ruleVerdicts 原样保留。
//
// 注：链名解析必须用**当前工作树**而非初始树——patch 合并后链可能已变（新增/删除
// writer 或 reader），拿初始树判定会把模型对现有链的正确指认误报成幻觉。

/** 链级 ruleRef 形态：`chain:turn:<name>` / `chain:game:<name>`（name charset 同旗标名，与 chain-stats.ts 的 CHAIN_FLAG_FIELD_RE 同域） */
export const CHAIN_RULE_REF_RE = /^chain:(turn|game):([A-Za-z][A-Za-z0-9_]{0,31})$/

/** 链级 ref → 旗标规范化键（`chain:turn:x` → `turn:x`）；非链级形态 → null */
export function chainFlagKeyOfRuleRef(ref: string): string | null {
  const m = CHAIN_RULE_REF_RE.exec(ref)
  return m === null ? null : `${m[1]}:${m[2]}`
}

/**
 * 单个作用域（单树 / portfolio 的一层）的校验输入：
 * `basePlan` 决定 ruleRef 闭集（初始计划，patch 前后不变）；`currentPlan` 决定链名
 * 可解性（当前工作树，缺省 = basePlan）；`layer` 决定 ruleRef 的层前缀口径。
 */
export interface VerdictRuleRefScope {
  basePlan: GamePlanV1
  currentPlan?: GamePlanV1
  layer?: PlanPatternLayer
}

export interface VerdictRuleRefCheckOptions {
  evolutionV3?: boolean
  scopes: readonly VerdictRuleRefScope[]
  /** patch 修订模式：放行合成 ref（add:* / fallback；判据由调用方给，避免依赖 plan-patch） */
  patchMode?: boolean
  /** 合成 ref 判据（缺省 = `add:*` 前缀 / `fallback`） */
  isSyntheticRef?: (ref: string) => boolean
}

/** 缺省合成 ref 判据（plan-patch.ts 的 isSyntheticPatchRef 由调用方注入以含层前缀形态） */
function isDefaultSyntheticRef(ref: string): boolean {
  return ref.startsWith("add:") || ref === "fallback"
}

/**
 * 劝告性检查（纯函数）：ruleVerdicts 的 ruleRef 必须落在闭集内、或解得到同名旗标链。
 * 返回逐条警告文本（英文，与回注通道的其它 issue 同语言）；不阻断验收。
 */
export function verdictRuleRefWarnings(
  verdicts: readonly { ruleRef?: unknown }[] | undefined,
  opts: VerdictRuleRefCheckOptions,
): string[] {
  const valid = new Set<string>()
  for (const s of opts.scopes) {
    for (const k of collectRuleKeys(s.basePlan, s.layer, { evolutionV3: opts.evolutionV3 })) valid.add(k)
  }
  // 链名合法集合 = 当前工作树经 probeSequenceChains 解得到的旗标键（portfolio 逐层并集：
  // 两层共享同一 flag 集，链按旗标名跨层合并——与 chain-stats 同口径）
  const chainNames = new Set<string>()
  for (const s of opts.scopes) {
    for (const k of probeSequenceChains(s.currentPlan ?? s.basePlan, s.layer).flagKeys) chainNames.add(k)
  }
  const isSynthetic = opts.isSyntheticRef ?? isDefaultSyntheticRef
  const warnings: string[] = []
  for (const [i, v] of (verdicts ?? []).entries()) {
    const ref = v?.ruleRef
    if (typeof ref !== "string" || ref.length === 0) {
      warnings.push(`ruleVerdicts[${i}]: missing ruleRef`)
      continue
    }
    if (opts.patchMode === true && isSynthetic(ref)) continue
    const chainKey = chainFlagKeyOfRuleRef(ref)
    if (chainKey !== null) {
      if (!chainNames.has(chainKey)) {
        warnings.push(
          `ruleVerdicts[${i}]: chain ruleRef "${ref}" — unknown key/chain name in the current plan (legal chain names look like ${[...chainNames].sort().slice(0, 3).join(" / ")}${chainNames.size > 3 ? " …" : ""};`
          + ` "chain:game:<name>" pairs with sets + plan.flag.<name>, "chain:turn:<name>" with setsTurn + plan.turnFlag.<name>; the chain is resolved against the patch-merged working tree)`,
        )
      }
      continue
    }
    if (!valid.has(ref)) {
      warnings.push(`ruleVerdicts[${i}]: ruleRef "${ref}" is not in the base plan (legal values look like ${[...valid].slice(0, 3).join(" / ")} …)`)
    }
  }
  return warnings
}

export async function runAgentLoop<D>(opts: AgentLoopOptions<D>): Promise<AgentLoopOutcome<D>> {
  const startedAt = Date.now()
  /**
   * 修错回合（`--v3-sandbox`）的追加轮记账。
   *
   * `granted` 只由**被受理的**沙盒命令推进（+1/次，夹紧到 `corMax`）；循环硬上限 =
   * `maxTurns + corMax`，**实际上限** = `maxTurns + granted`——没有受理过的调用就
   * 一轮都不多给（「未调用不能白加 LLM 轮次」）。追加轮写在 `maxTurns` 之后，所以
   * 生产轮次一个不少（`修错后仍能 final`）。无 `applySandbox` ⇒ `corMax = 0`，
   * 下面所有派生读数与改动前逐字节相同。
   */
  const ruleHardCap = opts.sandboxCorrection?.allowExtendedRuleMax === true
    ? SANDBOX_EXTENDED_RULE_COR_HARD_MAX
    : SANDBOX_COR_HARD_MAX
  const ruleCorMax = opts.applySandbox === undefined
    ? 0
    : Math.max(0, Math.min(Math.trunc(opts.sandboxCorrection?.max ?? SANDBOX_COR_HARD_MAX), ruleHardCap))
  const probCorMax = opts.applySandbox === undefined || opts.sandboxCorrection?.probMax === undefined
    ? 0
    : Math.max(0, Math.min(Math.trunc(opts.sandboxCorrection.probMax), SANDBOX_PROB_COR_HARD_MAX))
  const telemetryCorMax = opts.applySandbox === undefined || opts.sandboxCorrection?.telemetryMax === undefined
    ? 0
    : Math.max(0, Math.min(Math.trunc(opts.sandboxCorrection.telemetryMax), SANDBOX_TELEMETRY_COR_HARD_MAX))
  const splitPoolsActive = probCorMax > 0 || telemetryCorMax > 0 || opts.sandboxCorrection?.allowExtendedRuleMax === true
  const corMax = ruleCorMax + probCorMax + telemetryCorMax
  let ruleCorGranted = 0
  let probCorGranted = 0
  let telemetryCorGranted = 0
  let corGranted = 0
  const effectiveTurnCap = (): number => opts.maxTurns + corGranted
  const turnBudgetNote = (turn: number, remaining: number): string => {
    const finalTurnRule = remaining === 0 && opts.disallowFinalTurnModuleRequests === true
      ? "; request_modules is disabled on this final turn because its content could not be consumed"
      : ""
    return `Turn budget: this is turn ${turn}/${effectiveTurnCap()}; ${remaining} turns remain after this turn${finalTurnRule}.`
  }
  const withTurnBudget = (feedback: string, turn: number, remaining: number): string => {
    const base = opts.showTurnBudget === true ? `${feedback}\n\n${turnBudgetNote(turn, remaining)}` : feedback
    const nudge = opts.closingNudge?.({ turn, remaining }) ?? null
    return nudge !== null && nudge.length > 0 ? `${base}\n\n${nudge}` : base
  }
  const initialUser = opts.showTurnBudget === true
    ? `${opts.initialUser}\n\n${turnBudgetNote(1, opts.maxTurns - 1)}`
    : opts.initialUser
  const messages: HarnessChatMessage[] = [
    { role: "system", content: opts.system },
    { role: "user", content: initialUser },
  ]
  // Route discovery measures visible submissions, including the draft and final after selection.
  const visibleContentOnly = opts.applyRouteCompare !== undefined || opts.strictCandidate !== undefined || opts.stagedCommand !== undefined || opts.commandEnvelopeIssue !== undefined
  const respond = opts.responder ?? ((msgs: HarnessChatMessage[], llm: AgentLoopLlmOptions & { seed?: number }) =>
    chatCompletion({ messages: msgs, ...llm, visibleContentOnly }))

  const stats: HarnessStats = {
    label: opts.label,
    model: opts.llm.model ?? "(env default)",
    turns: 0,
    terminatedBy: "failed",
    moduleRequests: { total: 0, perKind: {}, log: [] },
    drafts: 0,
    finalAttempts: 0,
    protocolErrors: 0,
    salvaged: 0,
    patches: 0,
    landedOpsWithoutFinal: 0,
    routeSwitches: 0,
    gatedFinals: 0,
    freeRetries: 0,
    issueHistogram: { deadRule: 0, format: 0, closedSet: 0, lint: 0, cardFace: 0, repetition: 0, sequence: 0, mesh: 0, patchRejected: 0 },
    rejected: [],
    counters: {
      lintFindings: 0, droppedAttempts: 0, totalAttempts: 0, cardFaceFixed: 0, repetition: 0, repetitionFixed: 0,
      sequence: 0, sequenceFixed: 0, zeroChainPlans: 0, intents: 0, intentEdges: 0, zeroIntentPlans: 0,
      authorAttemptedMesh: false, mesh: 0, meshUnreachableEdges: 0, meshOrphanIntents: 0,
      cfClaims: 0, cfHit: 0, cfMiss: 0, cfNoTarget: 0, cfUnparsable: 0,
    },
    reasoningOnly: { total: 0, salvaged: 0, failed: 0 },
    responseEvents: {
      providerRefusals: 0,
      emptyResponses: 0,
      jsonParseFailures: 0,
      commandProtocolErrors: 0,
      successfulSalvages: 0,
      commandExceptions: 0,
      finishReasonUnknown: 0,
    },
    tokens: {
      prompt: null,
      completion: null,
      reasoning: null,
      cached: null,
      available: false,
      unknown: { responses: 0, prompt: 0, completion: 0, reasoning: 0, cached: 0 },
    },
    wallMs: 0,
  }
  // V2 首段路线对照（author-only）：只有调用方提供 applyRouteCompare 时才建摘要键，
  // 未启用（v1 / turns<3 / --candidates / reflect）时整键缺省 ⇒ 旧 harness 逐字节不变。
  if (opts.applyRouteCompare !== undefined) {
    stats.routeCompare = { submitted: 0, rejected: 0, earlyDrafts: 0, lateRefusals: 0, accepted: false, admitted: false, status: "missing" }
  }
  // P0-4 记录器：issue 分类计数 / 被拒留档 / lint / attempt 计数（只写 stats，不碰 feedback）
  // 2026-09-08：lint 发现按 finding.kind 分桶（card-face 进 issueHistogram.cardFace），
  // 并追踪 card-face 键的「曾出现 → 最终采纳稿不再出现」差值（counters.cardFaceFixed）。
  // 2026-09-11：repetition 同口径（issueHistogram.repetition + counters.repetition /
  // repetitionFixed，口径注记见 HarnessStats.counters 注释）。
  // 2026-09-15：sequence 同口径（issueHistogram.sequence + counters.sequence /
  // sequenceFixed，旗标链探针；同一 finding 只计一次，author 侧走 advisoryIssues 防双计）。
  // 2026-09-15（第六轮）：counters.zeroChainPlans（定稿产物的零链树计数）在 finish 处装配
  // （不在本记录器里——它读的是最终采纳树，不是逐稿 lint），语义分工见 artifactPlansOf 注释。
  const lintKeyOf = (f: PlanLintFinding): string => `${f.kind}|${f.path}|${f.message}`
  const seenCardFaceKeys = new Set<string>()
  const seenRepetitionKeys = new Set<string>()
  const seenSequenceKeys = new Set<string>()
  const seenMeshKeys = new Set<string>()
  let lastLintKeys: string[] = []
  let acceptedLintKeys = new Set<string>()
  const recordLintFindings = (findings: PlanLintFinding[] | number | undefined): void => {
    if (findings === undefined) return
    if (typeof findings === "number") {
      lastLintKeys = []
      if (findings <= 0) return
      stats.issueHistogram.lint += findings
      stats.counters.lintFindings += findings
      return
    }
    for (const finding of findings) {
      if (!finding.advisory || !finding.advisoryReason) continue
      const counts = stats.counters.lintObservations ??= {}
      counts[finding.advisoryReason] = (counts[finding.advisoryReason] ?? 0) + 1
    }
    findings = findings.filter(f => !f.advisory)
    lastLintKeys = findings.map(lintKeyOf)
    if (findings.length === 0) return
    stats.issueHistogram.lint += findings.length
    stats.counters.lintFindings += findings.length
    for (const f of findings) {
      if (f.kind === "card-face") {
        stats.issueHistogram.cardFace++
        seenCardFaceKeys.add(lintKeyOf(f))
      } else if (f.kind === "repetition") {
        stats.issueHistogram.repetition++
        stats.counters.repetition++
        seenRepetitionKeys.add(lintKeyOf(f))
      } else if (f.kind === "sequence") {
        stats.issueHistogram.sequence++
        stats.counters.sequence++
        seenSequenceKeys.add(lintKeyOf(f))
      } else if (f.kind === "mesh") {
        stats.issueHistogram.mesh++
        stats.counters.mesh++
        seenMeshKeys.add(lintKeyOf(f))
      }
    }
  }
  const recordRejected = (stage: "draft" | "patch", round: number, issues: string[], advisory: readonly string[] = []): void => {
    if (issues.length === 0 && advisory.length === 0) return
    for (const issue of issues) {
      stats.issueHistogram[stage === "patch" ? "patchRejected" : classifyIssueText(issue)]++
    }
    stats.rejected.push({
      stage,
      round,
      // advisory-only（纯 lint 回注）无 issues 可分类 → 固定 reasonCode "lint"
      reasonCode: stage === "patch" ? "patchRejected" : issues.length > 0 ? dominantIssueCategory(issues) : "lint",
      detail: rejectedDetail([...issues, ...advisory]),
    })
  }
  const recordAttempt = (dropped: boolean): void => {
    stats.counters.totalAttempts++
    if (dropped) stats.counters.droppedAttempts++
  }
  /** 协议错误轮：计 format 直方图 + 丢弃 attempt（request_modules 抛错不算 attempt） */
  const recordProtocolError = (countsAsAttempt: boolean): void => {
    stats.issueHistogram.format++
    if (countsAsAttempt) recordAttempt(true)
  }
  const turnRecords: HarnessTurnRecord[] = []
  let lastValidDraft: { result: D; turn: number } | null = null
  let moduleServedTotal = 0
  let gatedFinals = 0
  // V2 首段路线对照：本 run 是否**尝试过** route_compare（受理 / 被 schema 拒 / 过迟都算）。
  // 只在「一次都没试过就先交 draft/final」时才算次序违规（earlyDrafts）；已经试过但没过
  // 的 run 允许继续产出（产物仅作诊断证据，不获准入），不把「按指令补交 draft」误记成违规。
  let routeCompareAttempted = false
  // M2：已用掉的免费重试次数（上限 = opts.maxFreeRetries，缺省 1）
  let freeRetriesUsed = 0
  const maxFreeRetries = opts.maxFreeRetries ?? 1
  // ④ 已合并 patch 的 op 累计（合并记录；全量稿被采纳时随调用方 appliedPatchOps 归零）
  let mergedPatchOps = 0

  let turnResponseEvents: ResponseEventKind[] = []
  const responseEventsField = (): { responseEvents?: ResponseEventKind[] } =>
    turnResponseEvents.length > 0 ? { responseEvents: [...turnResponseEvents] } : {}
  const noteResponseEvent = (kind: ResponseEventKind): void => {
    const counter = {
      provider_refusal: "providerRefusals",
      empty_response: "emptyResponses",
      json_parse_failure: "jsonParseFailures",
      command_protocol_error: "commandProtocolErrors",
      successful_salvage: "successfulSalvages",
      command_exception: "commandExceptions",
      finish_reason_unknown: "finishReasonUnknown",
    } as const
    stats.responseEvents[counter[kind]]++
    if (!turnResponseEvents.includes(kind)) turnResponseEvents.push(kind)
  }

  /** finish_reason 缺失是独立未知读数，不能写成正常 stop。 */
  const noteFinishReason = (finishReason: string | undefined): void => {
    if (finishReason === undefined) {
      noteResponseEvent("finish_reason_unknown")
      return
    }
    stats.finishReasons ??= {}
    stats.finishReasons[finishReason] = (stats.finishReasons[finishReason] ?? 0) + 1
  }

  const finish = (status: HarnessStats["terminatedBy"], result?: D): AgentLoopOutcome<D> => {
    stats.terminatedBy = status
    stats.gatedFinals = gatedFinals
    stats.freeRetries = freeRetriesUsed
    stats.counters.cardFaceFixed = [...seenCardFaceKeys].filter((k) => !acceptedLintKeys.has(k)).length
    stats.counters.repetitionFixed = [...seenRepetitionKeys].filter((k) => !acceptedLintKeys.has(k)).length
    stats.counters.sequenceFixed = [...seenSequenceKeys].filter((k) => !acceptedLintKeys.has(k)).length
    // ② 零链告警列：定稿产物的旗标链探针（无产物 = 0）。
    // ⚠️ D1（设计 §6.3）：这里冻结的是**循环内**的产物；reflect 的 patch 兜底在循环之后
    // 才落地（cli/run-plan-reflect.ts），调用方必须随后调用 recountArtifactCounters
    // 按落地树重算，否则 sidecar 与真值脱节（d2s1-r2 形态）。
    // recountArtifactCounters 同时装配 P2 的 mesh 四读数（intents/intentEdges/
    // zeroIntentPlans/authorAttemptedMesh），同一 D1 路径（§9.1 风险 6 同源传染）。
    recountArtifactCounters(stats, result)
    // ④ 无回放确认落盘修订：final 定稿 = 有确认 → 恒 0；否则取已合并 patch 的 op 累计
    stats.landedOpsWithoutFinal = status === "final" ? 0 : mergedPatchOps
    // V2 首段路线对照的终态与准入：次序违规 / 对照过迟 / 对照全被拒 都让本次 run
    // **不获准入**（观测不干净或没有路线证据）。优先级：次序违规 > 过迟 > 全被拒 > 未提交。
    if (stats.routeCompare !== undefined) {
      const rc = stats.routeCompare
      rc.status = rc.earlyDrafts > 0
        ? "out-of-order"
        : rc.lateRefusals > 0
          ? "too-late"
          : rc.accepted
            ? "accepted"
            : rc.rejected > 0
              ? "rejected"
              : "missing"
      rc.admitted = rc.accepted && rc.status === "accepted"
    }
    // 修错回合：**只要本臂启用了**沙盒就落这组计数（哪怕一次没调用 ⇒ 全 0）。
    // 未启用（Mental）⇒ 整键缺省，产物与改动前逐字节相同。
    if (opts.applySandbox !== undefined) {
      stats.sandbox ??= { corMax, callsAccepted: 0, callsRejected: 0, corGranted: 0, records: [] }
      stats.sandbox.corMax = corMax
      stats.sandbox.corGranted = corGranted
      if (splitPoolsActive) {
        stats.sandbox.ruleCorMax = ruleCorMax
        stats.sandbox.ruleCorGranted = ruleCorGranted
        stats.sandbox.probCorMax = probCorMax
        stats.sandbox.probCorGranted = probCorGranted
        if (telemetryCorMax > 0) {
          stats.sandbox.telemetryCorMax = telemetryCorMax
          stats.sandbox.telemetryCorGranted = telemetryCorGranted
        }
      }
    }
    stats.wallMs = Date.now() - startedAt
    return { status, result, stats, turns: turnRecords }
  }

  let repairAction: "patch" | "draft" | "final" | undefined
  let repairClaimed = false
  let requiresRevisedPlan = false
  // 修错回合的 `corMax` / `corGranted` 在函数顶部声明（`turnBudgetNote` 要读它们）。
  for (let turnIndex = 0; turnIndex < opts.maxTurns + corGranted; turnIndex++) {
    const turn = turnIndex + 1
    stats.turns = turn
    // `remaining` 只按**生产轮次**算：追加轮的 remaining 恒 0。既有闸口（route_compare
    // 留轮、closingNudge、burn 回注）因此对 Mental / Tool 两臂判定完全一致——工具不会
    // 悄悄改变「还剩几次机会」的语义。
    const remaining = Math.max(0, opts.maxTurns - turn)
    const turnSeed = opts.llm.seed !== undefined ? opts.llm.seed + turnIndex : undefined
    turnResponseEvents = []

    const t0 = Date.now()
    let resp: { content: string; reasoningContent?: string; usage?: Record<string, unknown>; finishReason?: string; refusal?: string }
    try {
      if (repairAction) await opts.strictCandidate!.claimRepair()
      resp = await respond(messages, { ...opts.llm, seed: turnSeed })
    } catch (e) {
      stats.error = `LLM 调用失败（第 ${turn} 轮）：${e instanceof Error ? e.message : String(e)}`
      return finish("failed")
    }
    const latencyMs = Date.now() - t0
    accumulateUsage(stats.tokens, resp.usage)
    // H7：逐轮记录 finish_reason（transcript 行 + harness 直方图；截断 vs 格式错误可分）
    noteFinishReason(resp.finishReason)
    const finishReasonField = resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}
    // 思维链另行落档：挂到 turn record 尾部（剥除后 transcript 字节不变），键序保持最后
    const reasoning = visibleContentOnly ? undefined : resp.reasoningContent
    const reasoningField = reasoning ? { reasoning } : {}

    // 拒答可能是 finish_reason（content_filter / refusal / safety），也可能只落在
    // message.refusal 上（此时 content 为空、finish_reason 仍是 stop）——两者都必须是
    // provider_refusal，不能掉进空响应或 JSON 格式错误的分桶。
    const refusalText = typeof resp.refusal === "string" && resp.refusal.trim() !== "" ? resp.refusal.trim() : undefined
    const refusalFinishReason = resp.finishReason !== undefined && PROVIDER_REFUSAL_FINISH_REASONS.has(resp.finishReason)
      ? resp.finishReason
      : undefined
    if (opts.stagedCommand) {
      const raw = resp.content
      let reply: Awaited<ReturnType<NonNullable<typeof opts.stagedCommand>>>
      try {
        if (refusalText || refusalFinishReason || resp.finishReason === "length") throw new Error()
        reply = await opts.stagedCommand(JSON.parse(raw), { turn, remaining })
      } catch { reply = { command: null, feedback: "Invalid or incomplete stage command.", failed: true } }
      const historyRaw = reply.historyCommand ?? raw
      turnRecords.push({ turn, raw: historyRaw, command: reply.command, feedback: reply.feedback, usage: resp.usage, latencyMs, ...finishReasonField })
      if (reply.command === "patch") { recordAttempt(!reply.acceptedPatch); if (reply.acceptedPatch) stats.patches++ }
      if (reply.command === "final") stats.finalAttempts++
      if (reply.failed) { stats.error = reply.feedback; return finish("failed") }
      if (reply.result !== undefined && reply.command === "final") return finish("final", reply.result)
      messages.push({ role: "assistant", content: historyRaw }, { role: "user", content: reply.feedback })
      continue
    }
    // No reasoning, truncation, protocol salvage, or substitution of another action on repair.
    if (opts.strictCandidate) {
      let matches = true
      if (repairAction) {
        try {
          const proposed = JSON.parse(resp.content)
          matches = proposed?.action === repairAction && (!requiresRevisedPlan || (proposed.result ?? proposed.plan)?.revisedPlan !== undefined)
        } catch { matches = false }
      }
      if (!matches || !resp.content?.trim() || refusalText !== undefined || refusalFinishReason !== undefined || resp.finishReason === "length") {
        stats.error = `invalid strict response: expected one complete visible ${repairAction ?? "harness"} JSON command${requiresRevisedPlan ? " with the corrected revisedPlan" : ""}`
        turnRecords.push({ turn, raw: resp.content, command: null, feedback: stats.error, usage: resp.usage, latencyMs, ...finishReasonField, ...reasoningField })
        return finish("failed")
      }
    }
    if (refusalText !== undefined || refusalFinishReason !== undefined) {
      noteResponseEvent("provider_refusal")
      recordAttempt(true)
      const raw = resp.content || refusalText || "(empty)"
      const signal = refusalText !== undefined
        ? `refusal=${JSON.stringify(refusalText.slice(0, 200))}`
        : `finish_reason=${refusalFinishReason}`
      const feedback = withTurnBudget(`Provider refusal (${signal}): ${raw}\nThe provider rejected this response; this is not a model JSON parse failure. Retry with a standard JSON command.`, turn, remaining)
      messages.push({ role: "assistant", content: raw })
      turnRecords.push({ turn, raw, command: null, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), ...reasoningField })
      messages.push({ role: "user", content: feedback })
      continue
    }

    const raw0 = resp.content || ""
    if (raw0.trim() === "") {
      noteResponseEvent("empty_response")
      if (!reasoning) {
        recordAttempt(true)
        const detail = visibleContentOnly ? "the provider returned no visible content" : "the provider returned neither content nor reasoning"
        const feedback = withTurnBudget(`Empty response: ${detail} (finish_reason=${resp.finishReason ?? "unknown"}). This is not a model JSON parse failure.`, turn, remaining)
        messages.push({ role: "assistant", content: "(empty)" })
        turnRecords.push({ turn, raw: "", command: null, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), ...reasoningField })
        messages.push({ role: "user", content: feedback })
        continue
      }
    }

    // content 为空时允许从 reasoning 提取完整命令；空响应本身单独计数，不冒充 JSON 错误。
    let raw = raw0
    if (!raw && reasoning) {
      stats.reasoningOnly.total++
      try {
        raw = JSON.stringify(extractJson(reasoning, opts.applyPatch !== undefined ? { truncationRepair: "bare-final-only" } : undefined))
        stats.reasoningOnly.salvaged++
      } catch {
        stats.reasoningOnly.failed++
        raw = `[reasoning-only output: the content field is empty and the reasoning chain has no valid JSON (${reasoning.length} chars of reasoning)]`
        recordAttempt(true)
        const feedback = withTurnBudget(`Empty response: content was empty and the reasoning chain contained no valid JSON (finish_reason=${resp.finishReason ?? "unknown"}). This is not a model JSON parse failure.`, turn, remaining)
        messages.push({ role: "assistant", content: raw })
        turnRecords.push({ turn, raw, command: null, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), ...reasoningField })
        messages.push({ role: "user", content: feedback })
        continue
      }
    }
    // 对话历史里的 assistant 消息必须非空（部分网关拒绝空 content）
    messages.push({ role: "assistant", content: raw || "(empty)" })

    let feedback: string
    let commandName: string | null = null
    let cmd: Command
    let salvageNote = ""
    const actions: CommandActions = {
      patch: opts.applyPatch !== undefined,
      switchRoute: opts.applySwitchRoute !== undefined,
      routeAudit: opts.applyRouteAudit !== undefined,
      routeCompare: opts.applyRouteCompare !== undefined,
      sandbox: opts.applySandbox !== undefined && corGranted < corMax,
    }
    try {
      cmd = parseCommand(raw, actions, !!opts.strictCandidate, opts.commandEnvelopeIssue)
    } catch (parseErr) {
      const commandProtocol = parseErr instanceof CommandProtocolError ? parseErr : null
      const salvaged = opts.commandEnvelopeIssue || opts.strictCandidate || (commandProtocol !== null && !commandProtocol.salvageAllowed) ? null : salvageCommand(raw, actions)
      if (!salvaged) {
        stats.protocolErrors++
        noteResponseEvent(commandProtocol ? "command_protocol_error" : "json_parse_failure")
        recordProtocolError(true)
        const errMsg = parseErr instanceof Error ? parseErr.message : String(parseErr)
        const locHint = commandProtocol ? "" : formatJsonParseFailureHint(raw, errMsg)
        feedback = withTurnBudget(`Protocol error: ${errMsg}${locHint ? `\n${locHint}` : ""}\n${protocolHint(remaining, actions)}`, turn, remaining)
        turnRecords.push({ turn, raw, command: null, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), ...reasoningField })
        messages.push({ role: "user", content: feedback })
        if (opts.strictCandidate) { stats.error = `invalid strict command: ${feedback}`; return finish("failed") }
        continue
      }
      cmd = salvaged
      // B5（2026-11-09）：抢救成功不记 `protocolErrors`（那是解析失败字段），只记
      // `salvaged`；旧口径把两者加在同一计数里，导致「解析失败率」被 salvage 抬高。
      stats.salvaged++
      noteResponseEvent("successful_salvage")
      salvageNote = "(protocol error auto-salvaged: a complete artifact was detected without the action wrapper and was accepted as draft/patch/switch_route — emit a standard command next turn)"
      commandName = `${salvaged.action} (salvaged)`
    }
    if (!commandName) commandName = cmd.action
    // Preserve both real submissions; never adopt a previous draft after a strict rejection.
    const strictRejection = (action: "patch" | "draft" | "final", issues: string[]) => {
      const retry = opts.strictCandidate?.repairOnce === true && !repairClaimed
      const feedback = `strict ${action} candidate invalid:\n${issues.join("\n")}\n` + (retry
        ? `Submit exactly one corrected ${action} JSON command. Fix the listed fields and preserve unaffected content. No further repair is available.`
        : "No further repair is available.")
      turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...reasoningField })
      if (retry) {
        messages.push({ role: "user", content: feedback })
        repairClaimed = true
        repairAction = action
        requiresRevisedPlan = isPlainObject(cmd.payload) && "revisedPlan" in cmd.payload
      } else { stats.error = feedback }
      return retry
    }

    try {
      if (cmd.action === "sandbox") {
        // ── 修错回合（`--v3-sandbox`，生产 Tool 臂专用）────────────────────────
        //
        // 与 request_modules 同档：**不改工作树、不计 attempt**（工具轮不是一次被丢弃的
        // 修订尝试）。差别在于**被受理**的调用会换来 1 轮（夹紧 ≤ corMax）：
        //   · `ok === true` ⇒ 工具真的执行了 ⇒ `corGranted++` ⇒ 下一轮仍可 draft/final；
        //   · `ok === false`（协议拒收 / 预算耗尽 / 引擎异常）⇒ 不加轮，模型本回合已花掉的
        //     那一轮不退还，但也不占用未来的生产轮次。
        // 追加轮写在 `maxTurns` 之后（见循环上限），所以「修错后仍能 final」在结构上成立。
        if (opts.applySandbox === undefined || corGranted >= corMax) {
          // 预算用尽后协议里不再列本命令；走到这里说明模型还在发（例如 state 由上一轮
          // 的提示缓存而来）：按协议错误回注，但**不加轮**。
          feedback = `sandbox is not available on this turn (${opts.applySandbox === undefined ? "not enabled for this arm" : `correction budget exhausted (${corGranted}/${corMax})`}). Submit draft / final / request_modules instead.`
          turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...reasoningField })
          messages.push({ role: "user", content: feedback })
          continue
        }
        const applied = await opts.applySandbox(cmd.sandbox, { turn, remaining })
        stats.sandbox ??= { corMax, callsAccepted: 0, callsRejected: 0, corGranted: 0, records: [] }
        if (applied.ok) {
          stats.sandbox.callsAccepted += 1
          if (applied.pool === "prob") {
            if (probCorGranted < probCorMax) probCorGranted += 1
          } else if (applied.pool === "telemetry") {
            if (telemetryCorGranted < telemetryCorMax) telemetryCorGranted += 1
          } else {
            if (ruleCorGranted < ruleCorMax) ruleCorGranted += 1
          }
          corGranted = ruleCorGranted + probCorGranted + telemetryCorGranted
          stats.sandbox.corGranted = corGranted
          if (splitPoolsActive) {
            stats.sandbox.ruleCorMax = ruleCorMax
            stats.sandbox.ruleCorGranted = ruleCorGranted
            stats.sandbox.probCorMax = probCorMax
            stats.sandbox.probCorGranted = probCorGranted
            if (telemetryCorMax > 0) {
              stats.sandbox.telemetryCorMax = telemetryCorMax
              stats.sandbox.telemetryCorGranted = telemetryCorGranted
            }
          }
        } else {
          stats.sandbox.callsRejected += 1
        }
        if (applied.record !== undefined) stats.sandbox.records.push(applied.record)
        const budgetNote = probCorMax > 0
          ? (corGranted < corMax
              ? `this call bought one more request (${Math.max(0, probCorMax - probCorGranted)} prob call(s) and ${Math.max(0, ruleCorMax - ruleCorGranted)} rule dry-run call(s) left)`
              : "no further correction requests are available in this run")
          : (corGranted < corMax
              ? `this call bought one more request; ${corMax - corGranted} correction request(s) left in this run`
              : "no further correction requests are available in this run")
        feedback = applied.ok
          ? `${applied.feedback}\n\n${budgetNote}. Submit draft / final (or another sandbox call within budget) next.`
          : `${applied.feedback}\n\nno extra request was granted for this call. Continue with draft / final / request_modules.`
        turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...reasoningField })
        messages.push({ role: "user", content: feedback })
        continue
      }
      if (cmd.action === "request_modules") {
        if (opts.applyRouteCompare !== undefined && !stats.routeCompare?.accepted) {
          // Do not let a long-budget run fetch worked plans before it proposes its own openings.
          feedback = hasRouteCompareBudget(remaining)
            ? `Module request not served: submit route_compare from the initial deck facts first. This turn is spent (${remaining} turns left).`
            : `Module request not served. ${comparisonWindowClosed(remaining)}`
        } else if (remaining === 0 && opts.disallowFinalTurnModuleRequests === true) {
          feedback = "request_modules is disabled on the final turn: no later turn could use the served content. Submit draft or final instead."
        } else {
          const requests = (cmd.requests ?? []).filter((r) => typeof r?.kind === "string" && r.kind.length > 0)
          if (requests.length === 0) {
            throw new CommandProtocolError("request_modules needs a non-empty requests array (each entry carries a kind)")
          }
          for (const r of requests) {
            stats.moduleRequests.log.push({ turn, kind: r.kind, id: r.id, reason: r.reason ?? cmd.reason })
            stats.moduleRequests.perKind[r.kind] = (stats.moduleRequests.perKind[r.kind] ?? 0) + 1
          }
          stats.moduleRequests.total += requests.length
          const notices: string[] = []
          let batch = requests
          if (batch.length > opts.perTurnModuleLimit) {
            notices.push(`at most ${opts.perTurnModuleLimit} modules can be served per turn; this request asked for ${batch.length} and was truncated`)
            batch = batch.slice(0, opts.perTurnModuleLimit)
          }
          const budgetLeft = opts.moduleBudget - moduleServedTotal
          if (batch.length > budgetLeft) {
            notices.push(`the whole-run module budget ${opts.moduleBudget} is exhausted/insufficient; only the first ${Math.max(0, budgetLeft)} were served`)
            batch = batch.slice(0, Math.max(0, budgetLeft))
          }
          const served = batch.length > 0 ? await opts.resolveModules(batch) : []
          moduleServedTotal += served.length
          notices.push(`module usage: ${moduleServedTotal}/${opts.moduleBudget} served so far; ${remaining} turns left`)
          feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}${formatServedModules(served, notices)}`
        }
      } else if (cmd.action === "route_audit") {
        // 路线级反思分支（--route-audit on）：不改工作树，只做校验与保存。校验失败按
        // **普通失败**处理（消耗轮次、不回滚任何东西——本来就没有改动），反馈里点名
        // 每条 issue，并把「reqaudit 必须先于任何 patch/draft/final」的次序写明。
        if (!opts.applyRouteAudit) {
          throw new CommandProtocolError("route_audit is not enabled (this round was not started with --route-audit on)")
        }
        const applied = await opts.applyRouteAudit(cmd.routeAudit ?? {})
        stats.routeAudit ??= { submitted: 0, rejected: 0 }
        // 不调 recordAttempt：审计不改工作树，被拒只是「协议第一步不合格」，不是被丢弃的
        // 修订尝试（与 request_modules 同档）；拒绝次数由 stats.routeAudit.rejected 单独计数。
        if (applied.ok) {
          stats.routeAudit.submitted++
          const branch = typeof cmd.routeAudit?.branch === "string" ? cmd.routeAudit.branch : undefined
          if (branch !== undefined) stats.routeAudit.branch = branch
          feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}route_audit accepted${applied.statsNote ? ` — ${applied.statsNote}` : ""}. The branch is now binding: every following command is checked against it before the working tree is modified. Submit the first change it allows (patch / switch_route / draft / final) or request_modules (${remaining} turns left).`
        } else {
          stats.routeAudit.rejected++
          feedback = `route_audit rejected (${applied.issues.length} problems, nothing was changed):\n${applied.issues.slice(0, 20).map((s) => `- ${s}`).join("\n")}\nEmit a corrected route_audit command before any patch / switch_route / draft / final (${remaining} turns left).`
        }
      } else if (cmd.action === "route_compare") {
        // V2 首段路线对照（author-only；applyRouteCompare 缺省 ⇒ 协议错误，与 route_audit
        // 的 "not enabled" 同一条通道，reflect / v1 路径的可见行为零变化）。
        //
        // 三条纪律（判据都在本处，调用方只做 schema 校验）：
        // ① 已受理即绑定：后续提交只计 rejected，不再改记录（首段决定不反复）；
        // ② **留轮次**：只在「本回合之后仍剩 ≥2 轮」时受理——对照占 1 轮，draft + final
        //    各 1 轮。轮次不够 ⇒ 拒绝并**照常消耗本轮**（不免费回问：`--turns` 是真实
        //    调用上限），记 `too-late` ⇒ 本次 run 不获准入；
        // ③ 不改工作树 ⇒ 不计 droppedAttempts（只计 `stats.routeCompare`）。
        if (!opts.applyRouteCompare) {
          throw new CommandProtocolError("route_compare is not enabled (it is available only with --strategy-form v2 --turns >= 3 and no --candidates)")
        }
        const rc = stats.routeCompare ??= { submitted: 0, rejected: 0, earlyDrafts: 0, lateRefusals: 0, accepted: false, admitted: false, status: "missing" }
        routeCompareAttempted = true
        if (rc.accepted) {
          rc.rejected++
          feedback = `route_compare already accepted — the first accepted submission is binding and the comparison stage is closed. Submit draft or final (${remaining} turns left).`
        } else if (!hasRouteCompareBudget(1 + remaining)) {
          rc.lateRefusals++
          feedback = `route_compare refused: accepting it would leave ${remaining} turn(s), but the comparison must leave one turn for the draft and one for the final. This turn is spent; without an accepted comparison this run is NOT admitted as a discovery. ${remaining > 0 ? "Submit a diagnostic draft." : "No turns remain."}`
        } else {
          const applied = await opts.applyRouteCompare(cmd.routeCompare ?? {}, { turn, remaining })
          if (applied.ok) {
            rc.submitted++
            rc.accepted = true
            rc.submittedAtTurn = turn
            if (applied.summary !== undefined) {
              rc.selectedRoute = applied.summary.selectedRoute
              rc.proposals = applied.summary.proposals
              rc.distinctStructures = applied.summary.distinctStructures
            }
            const followUp = typeof applied.followUp === "string" && applied.followUp.trim().length > 0 ? applied.followUp : ""
            feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}route_compare accepted${applied.statsNote ? ` — ${applied.statsNote}` : ""}. The selected route is now the binding declared intent (first accepted submission wins). Next: submit draft, then final (${remaining} turns left).`
            // 骨架段（intent mesh / script）此前刻意不下发：受理后**整段原样**释放，不截断。
            if (followUp.length > 0) feedback = `${feedback}\n\n${followUp}`
          } else {
            rc.rejected++
            const nextStep = hasRouteCompareBudget(remaining)
              ? `Emit a corrected route_compare on the next turn (${remaining} turns left). Without an accepted comparison this run is NOT admitted as a discovery.`
              : `Do not resubmit route_compare. ${comparisonWindowClosed(remaining)} Submit a diagnostic draft, then final.`
            feedback = `route_compare rejected (${applied.issues.length} problems, nothing was recorded):\n${applied.issues.slice(0, 20).map((s) => `- ${s}`).join("\n")}\n${nextStep}`
          }
        }
      } else if (cmd.action === "patch") {
        if (!opts.applyPatch) {
          throw new CommandProtocolError("patch is not enabled (this round is not in patch revision mode)")
        }
        // pos（修复批 fix3b）：与本轮 check 的位置读数同值 —— patch 路径的回注闸
        // （弃牌自相残杀 burn check）靠它判断"还有没有下一次机会"（见 applyPatch 注释）。
        const applied = await opts.applyPatch(cmd.patch ?? { ops: undefined }, { turn, remaining })
        recordAttempt(!applied.ok)
        recordLintFindings(applied.lintFindings)
        if (!applied.ok && (applied.strictInvalid || repairAction)) {
          recordRejected("patch", turn, applied.issues)
          if (!strictRejection("patch", applied.issues)) return finish("failed")
          turnIndex-- // replace the rejected submission even on the last turn
          continue
        }
        if (applied.ok) {
          repairAction = undefined
          stats.patches++
          mergedPatchOps += patchOpsCount(cmd.patch)
          acceptedLintKeys = new Set(lastLintKeys)
          feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}patch merged (${stats.patches} commands so far).${applied.statsNote ? `\n\n${applied.statsNote}` : ""}\n\nYou may keep patching / request_modules / final (${remaining} turns left).`
            + formatPatchAdvisory(applied.advisoryIssues)
        } else {
          recordRejected("patch", turn, applied.issues)
          feedback = `patch rejected (${applied.issues.length} problems, nothing was partially applied):\n${applied.issues.slice(0, 20).map((s) => `- ${s}`).join("\n")}\nFix them and patch again, or use draft/final (${remaining} turns left).`
          // M2（P1-7 复核）：exact-package 锁的拒绝是免费重试——模型可在**同一次会话的下一
          // 条命令**改交 bare final。预算与 check 的 freeRetry 共用 `maxFreeRetries`（有界），
          // 重复同一错误仍按普通失败消耗轮次。
          if (applied.freeRetry === true && freeRetriesUsed < maxFreeRetries) {
            freeRetriesUsed++
            feedback += "\n(This re-ask is free: it does not consume a turn — repeated identical failures do consume turns.)"
            feedback = withTurnBudget(feedback, turn, remaining)
            turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), freeRetry: true, ...reasoningField })
            messages.push({ role: "user", content: feedback })
            turnIndex--
            continue
          }
        }
      } else if (cmd.action === "switch_route") {
        if (!opts.applySwitchRoute) {
          throw new CommandProtocolError("switch_route is not enabled (available only in --patch harness mode when the '# Alternative routes' section was injected in the first turn)")
        }
        const applied = await opts.applySwitchRoute(cmd.routeSwitch ?? { candidateIndex: undefined, units: undefined })
        recordAttempt(!applied.ok)
        recordLintFindings(applied.lintFindings)
        if (applied.ok) {
          stats.routeSwitches++
          acceptedLintKeys = new Set(lastLintKeys)
          feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}switch_route grafted (${stats.routeSwitches} commands so far).${applied.statsNote ? `\n\n${applied.statsNote}` : ""}\n\nYou may keep switching routes / patching / request_modules / final (${remaining} turns left).`
        } else {
          recordRejected("patch", turn, applied.issues)
          feedback = `switch_route rejected (${applied.issues.length} problems):\n${applied.issues.slice(0, 20).map((s) => `- ${s}`).join("\n")}\nFix them and switch routes again, or use patch / draft / final (${remaining} turns left).`
          // exact-package 锁同样拒绝 switch_route：免费重试让模型在同一会话改交 bare final。
          if (applied.freeRetry === true && freeRetriesUsed < maxFreeRetries) {
            freeRetriesUsed++
            feedback += "\n(This re-ask is free: it does not consume a turn — repeated identical failures do consume turns.)"
            feedback = withTurnBudget(feedback, turn, remaining)
            turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), freeRetry: true, ...reasoningField })
            messages.push({ role: "user", content: feedback })
            turnIndex--
            continue
          }
        }
      } else {
        // draft / final
        // V2 首段次序闸：启用对照时，第一次 draft/final 必须晚于受理的 route_compare。
        // 先交产物 ⇒ 直接拒绝并**照常消耗本轮**（不做免费回问：`--turns` 是真实调用
        // 上限），run 记为 `out-of-order` ⇒ 最终不获准入。这里刻意不把 draft 放行后
        // 再回头补记 —— 那正是复审禁止的「跳过必做对照却记成正常发现」。
        if (opts.applyRouteCompare !== undefined) {
          const rc = stats.routeCompare ??= { submitted: 0, rejected: 0, earlyDrafts: 0, lateRefusals: 0, accepted: false, admitted: false, status: "missing" }
          if (!rc.accepted && !routeCompareAttempted) {
            rc.earlyDrafts++
            if (cmd.action === "draft") stats.drafts++
            else stats.finalAttempts++
            recordAttempt(true)
            const nextStep = hasRouteCompareBudget(remaining)
              ? `Submit route_compare before another draft or final. This run is NOT admitted as a discovery because of the early ${cmd.action} (${remaining} turns left).`
              : comparisonWindowClosed(remaining)
            feedback = `The first-stage route comparison has not been attempted yet: \`${cmd.action}\` was rejected before any comparison. This turn is spent. ${nextStep}`
            turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), ...reasoningField })
            messages.push({ role: "user", content: feedback })
            continue
          }
          // 已尝试过（被 schema 拒 / 过迟）⇒ 允许继续走正常校验：产物可作诊断证据，
          // 但终态非 accepted ⇒ 调用方按准入判定拒绝把它记成正式发现。
        }
        const bareFinal = cmd.action === "final"
          && (cmd.payload === undefined || cmd.payload === null)
          && opts.applyPatch !== undefined
        if (cmd.payload === undefined || cmd.payload === null) {
          if (!bareFinal) {
            throw new CommandProtocolError(`${cmd.action} needs a payload (the plan / result key${opts.applyPatch ? "; in patch mode a final may omit the payload and use the accumulated patches as the artifact" : ""})`)
          }
        }
        if (cmd.action === "draft") stats.drafts++
        else stats.finalAttempts++
        const check = await opts.check(cmd.action, cmd.payload ?? null, { turn, remaining }, cmd.thoughtSummary)
        recordAttempt(!check.ok)
        recordLintFindings(check.lintFindings)
        if (!check.ok && (check.strictInvalid || repairAction)) {
          const advisory = check.advisoryIssues ?? []
          recordRejected("draft", turn, check.issues, advisory)
          if (!strictRejection(cmd.action, [...check.issues, ...advisory])) return finish("failed")
          turnIndex--
          continue
        }
        if (check.ok) {
          acceptedLintKeys = new Set(lastLintKeys)
          // 全量 draft/final 稿被采纳 = 累计 patch 被覆盖（调用方同点把 appliedPatchOps 归零）：
          // ④ 的合并 op 累计同步归零，否则会把"已被全量稿覆盖的 patch"误报成零确认落盘。
          // 裸 final（patch 模式 payload 为 null，以累计 patch 为产出）不归零。
          if (cmd.payload !== undefined && cmd.payload !== null) mergedPatchOps = 0
          lastValidDraft = { result: check.result as D, turn }
          if (cmd.action === "final") {
            if (opts.finalGate && gatedFinals < 2) {
              const gate = await opts.finalGate(check.result as D, { turn, remaining })
              if (!gate.passed) {
                gatedFinals++
                feedback = gate.redirectMessage !== undefined
                  ? withTurnBudget(gate.redirectMessage, turn, remaining)
                  : withTurnBudget(`final passed validation but failed the closing check (attempt ${gatedFinals}; the 3rd final is force-accepted):\n${gate.report}\nConfirm it is correct and final again (forced acceptance), or keep revising (${remaining} turns left).`, turn, remaining)
                turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), ...reasoningField })
                if (repairAction) { stats.error = `strict repair failed closing check: ${gate.report}`; return finish("failed") }
                messages.push({ role: "user", content: feedback })
                continue
              }
            }
            turnRecords.push({ turn, raw, command: commandName, feedback: withTurnBudget("(final passed validation)", turn, remaining), usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), ...reasoningField })
            return finish("final", check.result)
          }
          repairAction = undefined
          feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}draft passed validation.${check.statsNote ? ` Shape: ${check.statsNote}.` : ""}`
            + ` You may keep calling request_modules for reference material or submit a revised draft; finalize with final once you are confident (${remaining} turns left; if the turn cap is hit, the last draft that passed validation becomes the artifact).`
        } else {
          const advisory = check.advisoryIssues ?? []
          const feedbackIssues = [...check.issues, ...advisory]
          const issueLines = feedbackIssues.slice(0, 20).map((s) => `- ${s}`).join("\n")
          // 纯 advisory（issues 为空，如 author 侧 lint 回注）时措辞改为"通过校验但 lint 有发现"
          const head = check.issues.length === 0
            ? `${cmd.action} passed validation but the static lint gate reported ${advisory.length} problems:`
            : `${cmd.action} failed validation (${feedbackIssues.length} problems):`
          feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}${head}\n${issueLines}\n`
            + `Revise it and submit draft or final again (${remaining} turns left).`
          recordRejected("draft", turn, check.issues, advisory)
          // M2：免费重试（调用方标 freeRetry 的自确认闸，如 reflect --patch 的
          // overwritePatches 覆盖确认）。回注、留档、计被丢弃 attempt 照旧，但把轮次
          // 退回去（for 的 turnIndex++ 抵消）⇒ 本轮不计入 stats.turns、不吃 remaining。
          // 上限 = opts.maxFreeRetries（缺省 1）——恰好兑现「reject once and re-ask」，
          // 模型原地重复同一错误时第 2 次起按普通失败消耗轮次（有界，不会死循环）。
          if (check.freeRetry === true && freeRetriesUsed < maxFreeRetries) {
            freeRetriesUsed++
            feedback += "\n(This re-ask is free: it does not consume a turn.)"
            feedback = withTurnBudget(feedback, turn, remaining)
            turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), freeRetry: true, ...reasoningField })
            messages.push({ role: "user", content: feedback })
            turnIndex--
            continue
          }
        }
      }
    } catch (e) {
      if (e instanceof CommandProtocolError) {
        stats.protocolErrors++
        noteResponseEvent("command_protocol_error")
        recordProtocolError(cmd.action !== "request_modules")
        feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}Protocol error: ${e.message}\n${protocolHint(remaining, actions)}`
      } else {
        noteResponseEvent("command_exception")
        if (cmd.action !== "request_modules") recordAttempt(true)
        feedback = `${salvageNote ? `${salvageNote}\n\n` : ""}Internal command error: ${e instanceof Error ? e.message : String(e)}\nThis is a harness/callback exception, not a model JSON parse failure.\n${protocolHint(remaining, actions)}`
      }
    }
    feedback = withTurnBudget(feedback, turn, remaining)
    turnRecords.push({ turn, raw, command: commandName, feedback, usage: resp.usage, latencyMs, ...finishReasonField, ...responseEventsField(), ...reasoningField })
    messages.push({ role: "user", content: feedback })
    if (repairAction || (opts.strictCandidate && turnResponseEvents.includes("command_exception"))) { stats.error = feedback; return finish("failed") }
  }

  if (opts.strictCandidate) { stats.error = "strict reflect requires an accepted final (turn cap reached)"; return finish("failed") }
  // 轮次耗尽
  if (lastValidDraft) {
    stats.adoptedDraftTurn = lastValidDraft.turn
    return finish("turn_cap_draft", lastValidDraft.result)
  }
  stats.error = "轮次耗尽且无任何通过校验的 draft"
  return finish("failed")
}
