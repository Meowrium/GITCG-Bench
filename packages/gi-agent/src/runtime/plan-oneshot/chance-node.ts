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
 * chance-node — B7-a **环境随机显式分岔 + 精确期望值**（纯函数层，零引擎步进、零抽样）。
 *
 * 契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md
 * （「环境随机节点的结构」「叶子与单步推进的边界」「计划身份与结果归因」三节）。
 *
 * ## 本模块回答的问题
 *
 * 「随机结果到来之后走哪条分支」与「多个候选按期望值孰高」——B7-a 的两问。这两问与
 * D3（./microsearch.ts）的分工是**硬边界**：
 *
 * | | 问什么 | 手段 |
 * |---|---|---|
 * | D3 microsearch | 这一步**能不能执行**（布尔） | 一次 `SimAdapter.step` |
 * | 本模块 | 随机结果后**走哪条**、哪个候选**期望更高** | 精确概率枚举 + 递归 EV |
 *
 * D3 的布尔结果**不得**被当作 EV 或分支概率（「能执行」≠「值得执行」≠「有多大概率赢」）。
 *
 * ## 铁律（违反即拒绝，不降级）
 *
 * 1. **概率必须精确且完备**：同一 chance 节点的分支条件互斥、覆盖该概率模型的全部结果，
 *    概率 > 0 且总和 = 1（容差 {@link CHANCE_PROBABILITY_TOLERANCE}）。**不得用抽样代替**
 *    （禁止蒙特卡洛 / determinization）。
 * 2. **未知牌表不得默认均匀**：`draw` 事件只有在牌表构成与剩余副本计数对玩家可用时才可求值
 *    （`ChanceEvalOptions.deckKnown === true`）；否则该节点**不得参加实时动作选择**。
 * 3. **叶子只有三类来源**：引擎终局事实（带预先声明的 win/loss/draw 记分变换）、分支后玩家
 *    视角的引擎事实、显式 `llmPrior`。**禁止** ISMCTS / NN 价值 / `plan_eval` 产物 / 未来真实状态。
 * 4. **期望不完整就整节点不可用**：任一分支的 continuation 求值失败（叶子缺失 / 概率缺失）
 *    ⇒ 该节点 EV = `null`，**不得**按 0 补齐或用剩余分支归一化。
 * 5. **执行期不猜分支**：实际结果没有命中任何分支条件 ⇒ 记 `unresolved`，交回计划已有的
 *    非随机回退路径；**不得任取一条**，也不得把缺失概率当 0。
 * 6. **随机性消费顺序**：EV 计算不消费引擎随机迭代器、不读未来 seed、不构造隐藏牌序。
 *
 * ## 分支覆盖（B11，2026-11-10）
 *
 * 概率总和 = 1 只说明**概率分配**完备，不说明**条件覆盖**：若所有分支都带 `when` 而它们
 * 在当前世界全为假，节点求得的 0 是"作者没写这个世界"，不是"这个世界收益为零"。这两件事
 * 在上层 `decision` 里都会表现成"各候选 EV 并列 0"，从而按声明序误选。
 *
 * 因此每个 `chance` 节点必须满足可静态判定的覆盖契约（结构腿，与概率完备性**并列**）：
 *
 * 1. 存在**恰好一条**无条件分支（`when` 缺省或空数组）；
 * 2. 该分支是**最后一条**（条件分支全部在它之前）；
 * 3. 它**可到达**——不被前面的无条件分支遮蔽（执行期按声明序取首个命中分支）。
 *
 * 违反任一条即装载期拒收（{@link validateChanceNode}）：缺兜底 / 兜底带 `when` / 兜底不在
 * 末尾 / 多个无条件兜底 / 兜底不可达。运行期另有一层防御：条件全假（零覆盖）时
 * `evaluateChanceValue` 在 {@link ChanceEvalReading.zeroCoverage} 里点名该节点，
 * 执行层据此拒收，**不按 EV = 0 接管选点**（见 chance-executor 的 `no-branch-coverage`）。
 *
 * 兼容边界：无 `plan.chance` 段的计划逐字节不受影响；含 chance 段的旧形状里，"多条无条件
 * 分支"与"只有条件分支"两类**不再合法**，须迁移为"条件分支 + 末尾唯一兜底"。
 *
 * ## 与 planId 的关系（契约 §计划身份）
 *
 * 本模块的节点结构只要放进计划内容（`GamePlanV1.chance?`），就会**自动进入** `computePlanId`
 * 的内容哈希（该函数只剔除 planId / 谱系 / createdAt / sampling）。运行时按公开状态算出的
 * 分支概率是**执行读数**，不写回计划、不改 planId。对局 raw seed / 派生种子 / 物理座位都在
 * 内容之外，永不进 planId。
 */

import type { WhenConditionV1 } from "./game-plan-v1.js"
import {
  evaluateWhenAll,
  type PlanFieldContext,
} from "./fields.js"

/** 概率比较容差（分支概率总和必须落在 1 ± 本值内；常量，改动须重钉参照值） */
export const CHANCE_PROBABILITY_TOLERANCE = 1e-9

/** 首版环境事件闭集（契约：闭集之外的事件须另增概率模型与版本，不得由 LLM 自由填写概率） */
export const CHANCE_EVENT_KINDS = ["diceRoll", "draw", "roundFirstMover"] as const
export type ChanceEventKind = (typeof CHANCE_EVENT_KINDS)[number]

/** 环境事件声明：种类 + 概率模型标识 + 模型版本（全部进 planId） */
export interface ChanceEventSpec {
  kind: ChanceEventKind
  /** 概率模型标识（如 "uniform-dice-types/1"、"hypergeometric-draw/1"、"engine-seat-fact/1"） */
  model: string
  /** 模型版本；与 model 一起钉住语义，避免"同名模型换了算法" */
  version: number
  /**
   * **只有 `draw` 用**：抽到哪张牌算命中（牌面 defId；进 planId）。
   *
   * 抽牌模型回答的是"抽到的目标牌张数"的分布 ⇒ 必须声明目标牌才能把"剩余副本数"
   * 落到一个具体 defId 上。缺省 ⇒ 该 draw 事件在执行期**永远不可求值**
   * （`unavailable-input`），**不猜**目标牌、也不按"任意一张都算命中"兜底。
   */
  targetDefId?: number
  /**
   * **只有 `draw` 用**：本事件一次抽几张（进 planId）。
   *
   * 与 `targetDefId` 同时声明才可求值；执行层传入的牌表输入若与此值不一致，
   * 模型层按 `invalid-input` 拒收（声明面与求值面不得分叉）。
   */
  drawCount?: number
}

/** 叶子收益来源（闭集；第 1/2 类是引擎事实，第 3 类是作者先验） */
export type ChanceLeafSource = "terminal" | "engineFact" | "llmPrior"

/** 终局记分变换（必须在计划里预先声明，因此进 planId） */
export interface ChanceTerminalScoring {
  win: number
  loss: number
  draw: number
}

export interface ChanceLeafV1 {
  id: string
  source: ChanceLeafSource
  /** `terminal`：终局记分变换（必填）；`engineFact`：事实名（必填，须引用固定函数/字段版本）；`llmPrior`：有限数值 */
  terminalScoring?: ChanceTerminalScoring
  factName?: string
  prior?: number
}

export interface ChanceBranchV1 {
  /** 稳定分支 id（同一节点内唯一；进 planId） */
  id: string
  /** 精确概率（来自当前公开信息下的精确引擎模型；0 < p ≤ 1） */
  probability: number
  /** 在该事件结果之后的玩家视角状态上求值；缺省 = 恒真（仅当节点只有一个分支时合理） */
  when?: WhenConditionV1[]
  continuation: ChanceNodeV1
}

export type ChanceNodeV1 =
  | {
    kind: "chance"
    id: string
    /** 该节点适用条件（在当前玩家视角状态上判断）；缺省 = 恒适用 */
    when?: WhenConditionV1[]
    event: ChanceEventSpec
    branches: ChanceBranchV1[]
  }
  | {
    kind: "decision"
    id: string
    /** 候选（各自带 continuation）；并列时的顺序由 `tieOrder` 或声明顺序决定 */
    candidates: Array<{ id: string; continuation: ChanceNodeV1 }>
    /** 并列裁决顺序（可选；必须是 candidate id 的子序列） */
    tieOrder?: string[]
  }
  | { kind: "leaf"; id: string; leaf: ChanceLeafV1 }

// ── 校验（结构 + 概率 + 叶子来源；违反即拒绝）──────────────────────────

export interface ChanceValidationIssue {
  path: string
  message: string
}

export interface ChanceValidationOptions {
  /**
   * 牌表构成与剩余副本计数是否对玩家可用（契约：未知牌表不得默认均匀分布）。
   * `false`/`undefined` 时含 `draw` 事件的节点直接拒绝。
   */
  deckKnown?: boolean
}

export interface ChanceValidationResult {
  ok: boolean
  issues: ChanceValidationIssue[]
}

/**
 * B11：分支是否**无条件**（`when` 缺省或空数组 ⇒ 恒命中）。
 *
 * 判据与求值器同源（`evaluateWhenAll([])` = true）：空数组不是"没有条件"的另一种写法，
 * 它就是无条件；写成 `when: []` 再声称"兜底带条件"是自欺。
 */
export function isUnconditionalChanceBranch(branch: unknown): boolean {
  if (branch === null || typeof branch !== "object") return false
  const when = (branch as { when?: unknown }).when
  return when === undefined || (Array.isArray(when) && when.length === 0)
}

/**
 * B11：一个 chance 节点 `branches` 的**覆盖腿**（缺兜底 / 兜底带 when / 兜底不在末尾 /
 * 多个无条件兜底 / 兜底不可达）。纯结构判定，不读牌表、不读运行期事实。
 *
 * 单一来源：`validateChanceNode` 在逐节点遍历里内联调用它，`chanceCoverageIssues` 的
 * 树级行走也调用它，批次边界（batch-runner）只跑后者——三处不可能判出不同结果。
 */
export function chanceCoverageIssuesOfBranches(
  branches: readonly unknown[],
  path: string,
  issues: ChanceValidationIssue[],
): void {
  const total = branches.length
  if (total === 0) return // 空分支有自己的 issue（"chance 节点没有任何分支"），不重复报覆盖
  const lastIndex = total - 1
  const unconditional: number[] = []
  for (let index = 0; index < total; index += 1) {
    if (isUnconditionalChanceBranch(branches[index])) unconditional.push(index)
  }
  // ① 缺少兜底：没有任何无条件分支
  if (unconditional.length === 0) {
    issues.push({
      path: path + ".branches",
      message: "chance 节点缺少无条件兜底分支：最后一条分支必须不带 when（概率总和 = 1 只说明概率分配完备，不说明条件覆盖；条件全假时该节点没有可走的分支）",
    })
  }
  // ② 多个无条件兜底
  if (unconditional.length > 1) {
    issues.push({
      path: path + ".branches",
      message: "chance 节点的无条件分支必须唯一（当前 " + String(unconditional.length) + " 条，下标 "
        + unconditional.map((index) => String(index)).join(" / ") + "）：兜底只能有一条，且必须是最后一条",
    })
    // ③ 兜底不可达：最后一条无条件分支被前面的无条件分支遮蔽（执行期按声明序取首个命中）
    const first = unconditional[0]!
    const lastUnconditional = unconditional[unconditional.length - 1]!
    issues.push({
      path: path + ".branches[" + String(lastUnconditional) + "]",
      message: "兜底分支不可达：下标 " + String(first) + " 已有一条无条件分支，执行期按声明序取首个命中分支 ⇒ 本条永远不会被选中",
    })
  }
  // ④ 兜底带 when：最后一条分支带条件
  if (!isUnconditionalChanceBranch(branches[lastIndex])) {
    issues.push({
      path: path + ".branches[" + String(lastIndex) + "]",
      message: "最后一条分支带 when：兜底分支不得带条件（条件分支必须全部位于兜底之前）",
    })
  }
  // ⑤ 兜底不在末尾：唯一的无条件分支不是最后一条
  if (unconditional.length === 1 && unconditional[0] !== lastIndex) {
    const index = unconditional[0]!
    issues.push({
      path: path + ".branches[" + String(index) + "]",
      message: "无条件分支必须是最后一条分支（当前下标 " + String(index) + " / 共 " + String(total)
        + " 条）：其后的分支在兜底命中后永远不可达",
    })
  }
}

/** chance 节点内部路径（`$.branches[0]`）→ 计划级路径（`chance.branches[0]`） */
export function planChancePathOf(path: string): string {
  return path === "$" ? "chance" : "chance." + path.replace(/^\$\.?/, "")
}

/**
 * B11：只跑**分支覆盖腿**的树级检查（装载 / 批次边界用；与 {@link validateChanceNode}
 * 的覆盖判定同一实现）。**never-throw**：畸形 JSON（null / 数组 / 标量 / 环）一律当作
 * "无从判定"跳过，不抛异常——完整结构问题由 `validateChanceNode` 逐条报。
 *
 * 与 `validateChanceNode` 的分工：那里一次性跑全部结构腿（概率 / 闭集 / 叶子 / 无环 /
 * 覆盖），这里只跑覆盖，供**只想知道覆盖**的调用点（批次边界）使用，避免把一个与本批
 * 无关的 `draw` 牌表可见性判据带进来。
 */
export function chanceCoverageIssues(node: unknown): ChanceValidationIssue[] {
  const issues: ChanceValidationIssue[] = []
  const seen = new Set<unknown>()
  const visit = (current: unknown, path: string, depth: number): void => {
    if (depth > 64) return
    if (current === null || typeof current !== "object" || seen.has(current)) return
    seen.add(current)
    const record = current as { kind?: unknown; branches?: unknown; candidates?: unknown }
    if (record.kind === "chance" && Array.isArray(record.branches)) {
      chanceCoverageIssuesOfBranches(record.branches, path, issues)
      record.branches.forEach((branch, index) => {
        if (branch === null || typeof branch !== "object") return
        visit((branch as { continuation?: unknown }).continuation, path + ".branches[" + String(index) + "].continuation", depth + 1)
      })
      return
    }
    if (record.kind === "decision" && Array.isArray(record.candidates)) {
      record.candidates.forEach((candidate, index) => {
        if (candidate === null || typeof candidate !== "object") return
        visit((candidate as { continuation?: unknown }).continuation, path + ".candidates[" + String(index) + "].continuation", depth + 1)
      })
    }
  }
  visit(node, "$", 0)
  return issues
}

/** 纯函数：校验一棵 chance/decision/leaf 树（结构、概率、叶子来源、无环、分支覆盖） */
export function validateChanceNode(
  node: ChanceNodeV1,
  options: ChanceValidationOptions = {},
): ChanceValidationResult {
  const issues: ChanceValidationIssue[] = []
  const visit = (current: ChanceNodeV1, path: string, ancestors: ReadonlySet<string>): void => {
    if (ancestors.has(current.id)) {
      issues.push({ path, message: "continuation 出现环（节点 id 重复出现）：" + current.id })
      return
    }
    const nextAncestors = new Set(ancestors)
    nextAncestors.add(current.id)
    if (current.kind === "leaf") {
      validateLeaf(current.leaf, path + ".leaf", issues)
      return
    }
    if (current.kind === "decision") {
      if (current.candidates.length === 0) {
        issues.push({ path, message: "decision 节点没有任何候选" })
      }
      const ids = new Set<string>()
      for (const [index, candidate] of current.candidates.entries()) {
        if (ids.has(candidate.id)) {
          issues.push({ path: path + ".candidates[" + String(index) + "]", message: "候选 id 重复：" + candidate.id })
        }
        ids.add(candidate.id)
        visit(candidate.continuation, path + ".candidates[" + String(index) + "].continuation", nextAncestors)
      }
      for (const id of current.tieOrder ?? []) {
        if (!ids.has(id)) {
          issues.push({ path: path + ".tieOrder", message: "tieOrder 引用了不存在的候选 id：" + id })
        }
      }
      return
    }
    // chance
    if (!(CHANCE_EVENT_KINDS as readonly string[]).includes(current.event.kind)) {
      issues.push({ path: path + ".event.kind", message: "事件种类不在首版闭集内：" + String(current.event.kind) })
    }
    if (typeof current.event.model !== "string" || current.event.model === "") {
      issues.push({ path: path + ".event.model", message: "缺概率模型标识" })
    }
    if (!Number.isInteger(current.event.version) || current.event.version <= 0) {
      issues.push({ path: path + ".event.version", message: "概率模型版本需为正整数" })
    }
    validateEventResultParams(current.event, path + ".event", issues)
    if (current.event.kind === "draw" && options.deckKnown !== true) {
      issues.push({
        path: path + ".event",
        message: "draw 事件在牌表构成/剩余副本未知时不得求值（契约：未知牌表不得默认均匀分布）",
      })
    }
    if (current.branches.length === 0) {
      issues.push({ path, message: "chance 节点没有任何分支" })
    }
    const branchIds = new Set<string>()
    let sum = 0
    for (const [index, branch] of current.branches.entries()) {
      const branchPath = path + ".branches[" + String(index) + "]"
      if (branch.id === "" || branchIds.has(branch.id)) {
        issues.push({ path: branchPath + ".id", message: "分支 id 为空或重复：" + branch.id })
      }
      branchIds.add(branch.id)
      if (!Number.isFinite(branch.probability) || branch.probability <= 0 || branch.probability > 1) {
        issues.push({ path: branchPath + ".probability", message: "分支概率需落在 (0, 1]，得到：" + String(branch.probability) })
      } else {
        sum += branch.probability
      }
      visit(branch.continuation, branchPath + ".continuation", nextAncestors)
    }
    if (Math.abs(sum - 1) > CHANCE_PROBABILITY_TOLERANCE) {
      issues.push({
        path: path + ".branches",
        message: "分支概率总和必须为 1（当前 " + String(sum) + "，容差 " + String(CHANCE_PROBABILITY_TOLERANCE) + "）",
      })
    }
    // B11：分支覆盖腿（与概率完备性并列，不是它的替代）。概率和 = 1 不能证明条件覆盖。
    chanceCoverageIssuesOfBranches(current.branches, path, issues)
    if (current.event.kind === "roundFirstMover" && current.branches.length > 2) {
      issues.push({
        path: path + ".branches",
        message: "roundFirstMover 的结果只有两个（我方/对手先手），分支数不得 > 2",
      })
    }
  }
  visit(node, "$", new Set())
  return { ok: issues.length === 0, issues }
}

/**
 * `targetDefId` / `drawCount` 的形态校验（纯增量：两个键都可缺省）。
 *
 * 纪律：缺省**不是**错误（校验只做结构面，可用性由执行层强制——draw 缺目标牌 ⇒
 * 执行期 `unavailable-input`）；写了就必须是正整数，且只能出现在 `draw` 事件上
 * （别的种类带这两个键 = 作者表达错误，装载期即拒收，避免"写了但不生效"的静默面）。
 */
function validateEventResultParams(
  event: ChanceEventSpec,
  path: string,
  issues: ChanceValidationIssue[],
): void {
  for (const [key, value] of [["targetDefId", event.targetDefId], ["drawCount", event.drawCount]] as const) {
    if (value === undefined) continue
    if (!Number.isInteger(value) || value <= 0) {
      issues.push({ path: path + "." + key, message: key + " 需为正整数，得到：" + String(value) })
    }
    if (event.kind !== "draw") {
      issues.push({ path: path + "." + key, message: key + " 只对 draw 事件有意义（当前事件：" + event.kind + "）" })
    }
  }
}

function validateLeaf(leaf: ChanceLeafV1, path: string, issues: ChanceValidationIssue[]): void {
  if (leaf.source === "terminal") {
    const scoring = leaf.terminalScoring
    if (scoring === undefined
      || !Number.isFinite(scoring.win) || !Number.isFinite(scoring.loss) || !Number.isFinite(scoring.draw)) {
      issues.push({ path, message: "terminal 叶子必须声明 win/loss/draw 有限数值记分变换" })
    }
    return
  }
  if (leaf.source === "engineFact") {
    if (typeof leaf.factName !== "string" || leaf.factName === "") {
      issues.push({ path, message: "engineFact 叶子必须给出事实名（引用固定函数/字段版本）" })
    }
    return
  }
  if (leaf.source === "llmPrior") {
    if (typeof leaf.prior !== "number" || !Number.isFinite(leaf.prior)) {
      issues.push({ path, message: "llmPrior 叶子必须给出有限数值先验" })
    }
    return
  }
  issues.push({ path, message: "叶子来源不在闭集内（terminal / engineFact / llmPrior）：" + String(leaf.source) })
}

// ── 求值（精确枚举 + 递归 EV；零抽样）────────────────────────────────

export interface ChanceEvalOptions {
  /** 叶子求值：返回数值收益；返回 `undefined` = 不可求值（整个节点随之不可用） */
  evaluateLeaf: (leaf: ChanceLeafV1, nodeId: string) => number | undefined
  /** 分支条件求值（缺省 = 无 when 的分支恒真；有 when 但未提供本函数 ⇒ 条件视为不可求值） */
  evaluateBranchWhen?: (when: readonly WhenConditionV1[], branch: ChanceBranchV1) => boolean
}

export interface ChanceEvalReading {
  /** EV（`null` = 不可求值，绝不按 0 补齐） */
  ev: number | null
  /** 逐分支读数（chance 节点）/ 逐候选读数（decision 节点）；leaf 为空数组 */
  children: Array<{ id: string; probability?: number; ev: number | null; chosen?: boolean }>
  /** 该子树的不可求值原因（非空 ⇒ ev 为 null） */
  unresolved: string[]
  /**
   * B11：**条件全假**（零覆盖）的 chance 节点 id，按遍历顺序累计（同 id 出现多次即多条独立求值路径）。
   *
   * 非空 ⇒ 该子树的 0 是"作者没声明这个世界"，不是"这个世界收益为零"：调用方（执行层）
   * 必须据此**拒收**（`no-branch-coverage`），不得按 EV = 0 接管选点。装载期已强制
   * "末尾唯一无条件兜底"⇒ 合法计划在这里恒为空；本字段是**运行期防御层**（旧计划 /
   * 绕过装载校验直接构造的 plan 才会命中）。
   */
  zeroCoverage: string[]
  /** decision 节点最终选中的候选 id（并列时按 tieOrder/声明序）；非 decision 或缺省 */
  chosenCandidate?: string
}

/** 纯函数：递归求 EV。`EV(chance) = Σ p·EV(child)`；`EV(decision) = max EV(candidate)`；`EV(leaf) = utility`。 */
export function evaluateChanceValue(node: ChanceNodeV1, options: ChanceEvalOptions): ChanceEvalReading {
  if (node.kind === "leaf") {
    const value = options.evaluateLeaf(node.leaf, node.id)
    return value === undefined
      ? { ev: null, children: [], unresolved: ["leaf " + node.id + " 不可求值"], zeroCoverage: [] }
      : { ev: value, children: [], unresolved: [], zeroCoverage: [] }
  }
  if (node.kind === "decision") {
    const children: ChanceEvalReading["children"] = []
    const unresolved: string[] = []
    const zeroCoverage: string[] = []
    let best: { id: string; ev: number } | null = null
    const order = node.tieOrder ?? node.candidates.map((candidate) => candidate.id)
    for (const candidate of node.candidates) {
      const reading = evaluateChanceValue(candidate.continuation, options)
      children.push({ id: candidate.id, ev: reading.ev })
      unresolved.push(...reading.unresolved.map((reason) => candidate.id + ": " + reason))
      // B11：任一候选的子树零覆盖 ⇒ 该候选的 EV 不是"零收益"而是"未覆盖"，整节点照此拒收
      zeroCoverage.push(...reading.zeroCoverage)
      if (reading.ev === null) continue
      if (best === null) {
        best = { id: candidate.id, ev: reading.ev }
        continue
      }
      // 并列裁决：按 tieOrder/声明序取更早者（严格大于才替换，保证确定性）
      if (reading.ev > best.ev) {
        best = { id: candidate.id, ev: reading.ev }
      } else if (reading.ev === best.ev) {
        const bestRank = order.indexOf(best.id)
        const nextRank = order.indexOf(candidate.id)
        if (nextRank >= 0 && (bestRank < 0 || nextRank < bestRank)) best = { id: candidate.id, ev: reading.ev }
      }
    }
    for (const child of children) child.chosen = best !== null && child.id === best.id
    if (children.some((child) => child.ev === null)) {
      // 契约：任一候选不可求值 ⇒ 整个 decision 不可用（不得只取可求值者）
      return { ev: null, children, unresolved, zeroCoverage, ...(best !== null ? { chosenCandidate: best.id } : {}) }
    }
    return {
      ev: best === null ? null : best.ev,
      children,
      unresolved,
      zeroCoverage,
      ...(best !== null ? { chosenCandidate: best.id } : {}),
    }
  }
  // chance
  const children: ChanceEvalReading["children"] = []
  const unresolved: string[] = []
  const zeroCoverage: string[] = []
  let matched = 0
  let sum = 0
  let allResolved = true
  for (const branch of node.branches) {
    const conditionOk = branch.when === undefined || branch.when.length === 0
      ? true
      : options.evaluateBranchWhen === undefined
        ? undefined
        : options.evaluateBranchWhen(branch.when, branch)
    if (conditionOk === undefined) {
      allResolved = false
      unresolved.push("branch " + branch.id + " 的条件不可求值（缺 evaluateBranchWhen）")
      children.push({ id: branch.id, probability: branch.probability, ev: null })
      continue
    }
    if (conditionOk === false) {
      // 条件为假的分支不参与本节点的期望（它的概率属于别的世界线）；但仍要求整体概率完备性由
      // 校验阶段保证，这里不重新归一化。
      children.push({ id: branch.id, probability: branch.probability, ev: null })
      continue
    }
    // 条件为真：本条分支属于当前世界线。B11 记账——"至少有一条分支覆盖了这个世界"。
    matched += 1
    const reading = evaluateChanceValue(branch.continuation, options)
    children.push({ id: branch.id, probability: branch.probability, ev: reading.ev })
    unresolved.push(...reading.unresolved.map((reason) => branch.id + ": " + reason))
    zeroCoverage.push(...reading.zeroCoverage)
    if (reading.ev === null) {
      allResolved = false
      continue
    }
    sum += branch.probability * reading.ev
  }
  // B11：零覆盖（本节点所有分支的条件都为假）⇒ 点名为"作者未覆盖"，EV 仍是 0（数学事实），
  // 但执行层必须据此拒收（不把 0 读成收益）。
  if (matched === 0) zeroCoverage.push(node.id)
  return { ev: allResolved ? sum : null, children, unresolved, zeroCoverage }
}

// ── 执行期分支匹配（不猜）────────────────────────────────────────────

export interface ChanceBranchMatch {
  /** 命中分支；`null` = 未命中任何分支（调用方记 unresolved_chance 并走非随机回退） */
  branch: ChanceBranchV1 | null
  /** 命中判定用到的求值器是否缺失（`true` ⇒ 无法判定，按未命中处理，不猜） */
  evaluatorMissing: boolean
}

/**
 * 执行期：给定实际观测到的环境结果，选出**命中**的分支。
 *
 * 纪律（契约）：条件互斥且完备由校验保证；这里按**声明顺序**取首个命中者，无命中 ⇒ `null`，
 * **不任取一条**。缺少条件求值器 ⇒ 同样返回 null 并标记 evaluatorMissing（不猜）。
 */
export function matchChanceBranch(
  node: Extract<ChanceNodeV1, { kind: "chance" }>,
  evaluateWhen: ((when: readonly WhenConditionV1[], branch: ChanceBranchV1) => boolean) | undefined,
): ChanceBranchMatch {
  for (const branch of node.branches) {
    if (branch.when === undefined || branch.when.length === 0) return { branch, evaluatorMissing: false }
    if (evaluateWhen === undefined) return { branch: null, evaluatorMissing: true }
    // 求值器拿到的是**当前被考察的分支**（不是首条分支）：分支条件常带分支专属参数
    // （如"命中张数 ≥ k"），传错分支会让调用方按别的分支语义判条件。
    if (evaluateWhen(branch.when, branch)) return { branch, evaluatorMissing: false }
  }
  return { branch: null, evaluatorMissing: false }
}

/** 便捷：用 PlanFieldContext 求值分支条件（与计划规则同一套封闭字段词表） */
export function chanceWhenEvaluator(
  ctx: PlanFieldContext,
): (when: readonly WhenConditionV1[]) => boolean {
  return (when) => evaluateWhenAll(when, ctx)
}

/** 口径护栏（报告/文档原样透出；防止把 B7-a 读成「已能估值」或把 D3 当 EV） */
export const CHANCE_GUARDS: readonly string[] = [
  "概率是**精确枚举**（闭式/组合），不是抽样：禁止蒙特卡洛与 determinization 搜索。",
  "分支条件互斥且完备、概率总和 = 1（容差 1e-9）；不满足 ⇒ 该节点不得参加实时动作选择。",
  "每个 chance 节点必须在末尾有**唯一、无条件**的兜底分支（条件分支全部在它之前）；概率总和 = 1 不等于条件覆盖，缺兜底 / 兜底带 when / 兜底不在末尾 / 多个兜底 / 兜底不可达一律装载期拒收。",
  "运行期零覆盖（所有分支条件为假）⇒ 记 no-branch-coverage 并拒收，**不按 EV = 0 接管选点**：「收益为零」与「作者未覆盖这个世界」必须分开。",
  "未知牌表不得默认均匀：draw 事件需要牌表构成与剩余副本计数可见。",
  "叶子只有三类来源：引擎终局事实（预声明记分变换）/ 分支后引擎事实 / 显式 llmPrior；禁止 ISMCTS、NN 价值、plan_eval 产物、未来真实状态。",
  "任一分支或候选不可求值 ⇒ 整个节点 EV = null（不按 0 补齐、不用剩余分支归一化）。",
  "执行期无分支命中 ⇒ 记 unresolved_chance 并走非随机回退；不任取分支、不把缺失概率当 0。",
  "D3（microsearch）只答可执行性，**不得**被当作 EV 或分支概率；两者是硬边界。",
  "对局 raw seed / 派生种子 / 物理座位不进 planId；环境事件声明、模型标识与版本、分支条件与概率、叶子收益与来源、并列顺序进 planId。",
]
