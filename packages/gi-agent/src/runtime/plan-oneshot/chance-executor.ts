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
 * chance-executor — B7-a 的**执行层**：把 `chance/decision/leaf` 接到实际选点，并产出可落盘的
 * 执行读数（节点、概率模型版本、各候选 EV、并列裁决、实际分支、最终规则键、回退原因）。
 *
 * 契约与口径：docs/chance-branching.md、`chance-node.ts`（结构与 EV）、`chance-models.ts`（精确模型）。
 *
 * ## 三种结局（只有第一种会改变选点）
 *
 * | status | 含义 | 选点怎么办 |
 * |---|---|---|
 * | `applied` | 模型精确可用、EV 全部可求值 | 采用 EV 最高的 decision 候选（并列按 tieOrder） |
 * | `unavailable` | 模型未注册 / 输入不可用 / 超预算 / 某分支 EV 不可求值 | **不改变选点**，走计划原有的非随机路径 |
 * | `unresolved` | 随机结果到来后没有任何分支命中 | **不改变选点**，走非随机回退 |
 *
 * B11（2026-11-10）：`unavailable` 多了一个原因 **`no-branch-coverage`**——某 chance 节点的
 * 分支条件在**当前世界**全为假。它此前会被算成 EV = 0 并照常 `applied`，从而在上层
 * `decision` 里按声明序误选。现在零覆盖一律拒收：0 分与"没写这个世界"是两件事。
 *
 * 后两种都**不抽样、不猜分支、不按 0 补齐**；调用方（PlanPlayerIO）保留原有匹配逻辑，
 * 只把本模块的 trace 落到决策条目上。
 *
 * ## 计算预算
 *
 * 模型枚举规模由 `chance-models.ts` 的 `CHANCE_ENUM_BUDGET` 约束（超限 ⇒ `budget-exceeded`）。
 * 本层另设**递归深度上限** {@link CHANCE_MAX_DEPTH}，防止病态深层树把求值拖成不可控成本。
 */

import {
  evaluateChanceValue,
  matchChanceBranch,
  type ChanceBranchV1,
  type ChanceLeafV1,
  type ChanceNodeV1,
} from "./chance-node.js"
import {
  CHANCE_ENUM_BUDGET,
  evaluateChanceModel,
  type ChanceModelInput,
} from "./chance-models.js"
import type { WhenConditionV1 } from "./game-plan-v1.js"

/** 递归求值深度上限（chance/decision 层数）；超过 ⇒ 拒收而不是截断 */
export const CHANCE_MAX_DEPTH = 32

/** 执行读数的拒绝/回退原因（封闭词表；trace 原样落盘） */
export type ChanceExecutionReason =
  | "unknown-model"
  | "unavailable-input"
  | "budget-exceeded"
  | "invalid-input"
  | "ev-unresolved"
  | "depth-exceeded"
  | "node-not-applicable"
  /** B11：某 chance 节点所有分支条件都为假 = 作者未覆盖当前世界（**不是**"收益为零"） */
  | "no-branch-coverage"
  | "unresolved-branch"

/** 一条落到 trace 的执行读数（字段与契约逐项对应） */
export interface ChanceTraceRecord {
  /** 命中的 chance 节点 id */
  nodeId: string
  /** 事件种类 */
  eventKind: string
  /** 精确概率模型标识与版本（归因用） */
  model: string
  modelVersion: number
  /** 模型枚举出的结果数（预算读数） */
  outcomeCount: number
  /** 本次预算上限 */
  maxOutcomes: number
  /** 声明分支及其概率（按规范/声明顺序） */
  branchIds: string[]
  branchProbabilities: number[]
  /** decision 层各候选 EV（无可求值者 ⇒ ev = null） */
  candidateEvs: Array<{ id: string; ev: number | null }>
  /** 并列裁决后的选中候选（无 decision 层 ⇒ null） */
  chosenCandidate: string | null
  /** 实际到来结果命中的分支 id（未匹配 ⇒ null） */
  actualBranchId: string | null
  /** 计划最终采用的规则键（由调用方回填；本层不猜） */
  finalRuleKey: string | null
  /** 回退/拒绝原因（applied ⇒ null） */
  fallbackReason: ChanceExecutionReason | null
  /**
   * B11（增量可选键）：条件全假（零覆盖）的 chance 节点 id。空 ⇒ 键省略，旧读数逐字节不变。
   * 非空 ⇔ `fallbackReason === "no-branch-coverage"`：把"作者没声明这个世界"与"收益为零"
   * 在归因面上也分开，而不是只在状态位上分开。
   */
  uncoveredChanceNodes?: string[]
}

export interface ChanceExecutionInput {
  /** 计划的 `chance` 段根节点（结构由 validateChanceNode 保证） */
  node: ChanceNodeV1
  /** 分支条件求值（用计划同一封闭字段词表 + 当前玩家视角） */
  evaluateWhen: (when: readonly WhenConditionV1[], branch: ChanceBranchV1) => boolean
  /** 节点级 `when` 的适用性判定（缺省 = 恒适用） */
  isApplicable?: (when: readonly WhenConditionV1[]) => boolean
  /** 精确模型的输入（diceCount / deck / firstMover） */
  modelInput: ChanceModelInput
  /** 叶子求值：`terminal`/`engineFact` 由调用方解析；`llmPrior` 本层直读 */
  evaluateLeaf?: (leaf: ChanceLeafV1, nodeId: string) => number | undefined
}

export interface ChanceExecutionReading {
  status: "applied" | "unavailable" | "unresolved"
  reason: ChanceExecutionReason | null
  /** 采用 EV 最高的 decision 候选（无 decision 层 ⇒ null） */
  chosenCandidate: string | null
  /** 根节点 EV（不可求值 ⇒ null） */
  ev: number | null
  trace: ChanceTraceRecord
}

function depthOf(node: ChanceNodeV1, depth = 1): number {
  if (node.kind === "leaf") return depth
  if (node.kind === "decision") {
    return 1 + Math.max(0, ...node.candidates.map((candidate) => depthOf(candidate.continuation, 0)))
  }
  return 1 + Math.max(0, ...node.branches.map((branch) => depthOf(branch.continuation, 0)))
}

/**
 * 树里第一棵 chance 节点（深度优先、声明序；无 ⇒ null）。
 *
 * trace 的 `nodeId` / `eventKind` / `model` / `branchIds` 与执行期分支回填都以这棵节点
 * 为准；调用方（PlanPlayerIO）也用它取事件声明（`draw` 的目标牌/抽牌数）。
 */
export function firstChanceNodeOf(node: ChanceNodeV1): Extract<ChanceNodeV1, { kind: "chance" }> | null {
  if (node.kind === "chance") return node
  if (node.kind === "decision") {
    for (const candidate of node.candidates) {
      const found = firstChanceNodeOf(candidate.continuation)
      if (found !== null) return found
    }
    return null
  }
  return null
}

/**
 * 执行入口（纯函数；不改输入、不消费引擎随机流）。
 *
 * 纪律顺序：深度预算 → 节点适用性 → **精确模型**（未注册/不可用/超预算即拒）→ EV 求值 → 选中候选。
 * 任一步失败都返回 `unavailable` 且 `chosenCandidate = null`（调用方保持原选点）。
 */
export function executeChance(input: ChanceExecutionInput): ChanceExecutionReading {
  const root = input.node
  const chanceNode = firstChanceNodeOf(root)
  const maxOutcomes = CHANCE_ENUM_BUDGET
  const emptyTrace = (reason: ChanceExecutionReason, extra?: Partial<ChanceTraceRecord>): ChanceTraceRecord => ({
    nodeId: chanceNode?.id ?? root.id,
    eventKind: chanceNode?.event.kind ?? "(none)",
    model: chanceNode?.event.model ?? "(none)",
    modelVersion: chanceNode?.event.version ?? 0,
    outcomeCount: 0,
    maxOutcomes,
    branchIds: (chanceNode?.branches ?? []).map((branch) => branch.id),
    branchProbabilities: (chanceNode?.branches ?? []).map((branch) => branch.probability),
    candidateEvs: [],
    chosenCandidate: null,
    actualBranchId: null,
    finalRuleKey: null,
    fallbackReason: reason,
    ...extra,
  })

  if (depthOf(root) > CHANCE_MAX_DEPTH) {
    return { status: "unavailable", reason: "depth-exceeded", chosenCandidate: null, ev: null, trace: emptyTrace("depth-exceeded") }
  }
  if (chanceNode === null) {
    return { status: "unavailable", reason: "node-not-applicable", chosenCandidate: null, ev: null, trace: emptyTrace("node-not-applicable") }
  }
  if (chanceNode.when !== undefined && chanceNode.when.length > 0) {
    const applicable = input.isApplicable === undefined ? true : input.isApplicable(chanceNode.when)
    if (!applicable) {
      return { status: "unavailable", reason: "node-not-applicable", chosenCandidate: null, ev: null, trace: emptyTrace("node-not-applicable") }
    }
  }
  // 精确模型：这是「不可精确求值必须拒收」的落点
  const model = evaluateChanceModel(chanceNode.event, input.modelInput)
  if (model.kind === "rejected") {
    return {
      status: "unavailable",
      reason: model.reason,
      chosenCandidate: null,
      ev: null,
      trace: emptyTrace(model.reason, { outcomeCount: 0 }),
    }
  }
  const outcomeCount = model.outcomes.length
  const reading = evaluateChanceValue(root, {
    evaluateLeaf: (leaf, nodeId) => {
      if (leaf.source === "llmPrior") return leaf.prior
      return input.evaluateLeaf === undefined ? undefined : input.evaluateLeaf(leaf, nodeId)
    },
    evaluateBranchWhen: (when, branch) => input.evaluateWhen(when, branch),
  })
  const candidateEvs = reading.children.map((child) => ({ id: child.id, ev: child.ev }))
  const zeroCoverage = reading.zeroCoverage
  const traceBase: ChanceTraceRecord = {
    ...emptyTrace("ev-unresolved"),
    outcomeCount,
    candidateEvs,
    chosenCandidate: reading.chosenCandidate ?? null,
    fallbackReason: null,
    ...(zeroCoverage.length > 0 ? { uncoveredChanceNodes: [...zeroCoverage] } : {}),
  }
  // B11：零覆盖 ⇒ 拒收。**必须在 applied 之前判**：条件全假时 EV 会算得 0（数学事实），
  // 若放行，"作者没覆盖这个世界"就会被上层 decision 读成"各候选并列 0"并按声明序误选。
  if (zeroCoverage.length > 0) {
    return {
      status: "unavailable",
      reason: "no-branch-coverage",
      chosenCandidate: null,
      ev: null,
      trace: { ...traceBase, chosenCandidate: null, fallbackReason: "no-branch-coverage" },
    }
  }
  if (reading.ev === null) {
    // 契约：任一分支/候选不可求值 ⇒ 整节点不可用（不按 0 补齐），回退非随机路径
    return {
      status: "unavailable",
      reason: "ev-unresolved",
      chosenCandidate: null,
      ev: null,
      trace: { ...traceBase, chosenCandidate: null, fallbackReason: "ev-unresolved" },
    }
  }
  return {
    status: "applied",
    reason: null,
    chosenCandidate: reading.chosenCandidate ?? null,
    ev: reading.ev,
    trace: { ...traceBase, fallbackReason: null },
  }
}

/**
 * 随机结果**实际到来之后**：把观测到的玩家视角状态映射回声明分支。
 *
 * 无命中 ⇒ `resolved = false`（调用方记 `unresolved_chance` 并走非随机回退），**不任取分支**。
 */
export function resolveActualChanceBranch(input: {
  node: ChanceNodeV1
  evaluateWhen: (when: readonly WhenConditionV1[], branch: ChanceBranchV1) => boolean
}): { resolved: boolean; branchId: string | null; evaluatorMissing: boolean } {
  const chanceNode = firstChanceNodeOf(input.node)
  if (chanceNode === null) return { resolved: false, branchId: null, evaluatorMissing: false }
  // 分支求值器必须拿到**被考察的那条分支**（matchChanceBranch 逐条传）；传固定分支会让
  // 分支专属判据（"这一支对应的结果参数"）按别的分支求值 = 静默错配。
  const match = matchChanceBranch(chanceNode, input.evaluateWhen)
  return { resolved: match.branch !== null, branchId: match.branch?.id ?? null, evaluatorMissing: match.evaluatorMissing }
}

/** 口径护栏（报告/文档原样透出） */
export const CHANCE_EXECUTION_GUARDS: readonly string[] = [
  "只有 `applied` 会改变选点；`unavailable` / `unresolved` 一律保持计划原有的非随机选点（不抽样、不猜）。",
  "模型未注册 / 输入不可用 / 超枚举预算 ⇒ 拒收（trace.fallbackReason 记录原因），不降级成抽样。",
  "EV 不可求值 ⇒ 整节点不可用（不按 0 补齐、不用剩余分支归一化）。",
  "零分支覆盖（所有分支条件为假）⇒ no-branch-coverage 拒收，**不按 EV = 0 接管选点**；trace 的 uncoveredChanceNodes 点名未覆盖节点。",
  "装载期已强制每个 chance 节点末尾有唯一无条件兜底 ⇒ 合法计划里零覆盖不会出现；本层判据是旧计划 / 绕过装载校验时的防御层。",
  "trace 恒带：节点 id、模型标识与版本、枚举结果数/预算、声明分支概率、各候选 EV、并列裁决、实际分支、回退原因。",
  "递归深度超 " + String(CHANCE_MAX_DEPTH) + " ⇒ 拒收（刀刃成本护栏），不截断求值。",
  "本层不消费引擎随机流、不读未来 seed、不改输入状态；随机结果由调用方在到达后传入。",
]
