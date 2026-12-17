// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * v4-stage-gate —— **全周期意图状态机**的结构校验（V4 独立 opt-in；提案「全周期状态机结构约束」）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * 第 103–108 行与「分阶段实施 阶段三」。该条要求：
 *
 * - 对**通用层**（General 层）`intents` 要求覆盖 `opening`（开局分叉）/ `convert`
 *   （中盘爆发或阵亡变轴）/ `close`（残局斩杀或控制锁定）三类阶段标签**及转移出边**；
 * - 静态检查在 V4 模式下**拒绝仅覆盖 `round == 1` 的意图图**。
 *
 * ## 为什么不写进 `validate.ts`
 *
 * `validate.ts` 负责**通用字段**校验（形状、取值域、引用闭合），并且正由另一条工作线扩展
 * 新增 V4 字段的通用校验（`phaseClass` 的取值域已在其中）。本模块只做**这一条结构约束**，
 * 刻意独立：
 *
 * 1. **零依赖**：只读计划结构，不读盘、不跑引擎、不碰 `PlanValidationOptions`；
 * 2. **不重复通用校验**：`phaseClass` 是不是合法值由 `validate.ts` 管，本模块只判定
 *    「省略了没有」「三类是否齐备」「出边连没连到别的阶段」「第 2 回合之后还有没有意图可进」；
 * 3. **只在 V4 opt-in 时被调用**：调用点 = 起草（`plan:author`）与定向重写（`plan:rewrite`）
 *    的**接收边界**，紧跟 `validateGamePlan` 之后；旧臂（未开 V4）一次都不调用本模块，
 *    因此旧臂的行为与 issue 文本**逐字节不变**。
 *
 * ## 四条判据（都可机检，见 `.test.ts`）
 *
 * - **G1 标签齐备**：每个意图都必须声明 `phaseClass`。理由：本键是纯标注，省了它就等于
 *   把「三类覆盖」退化成不可判定，模型的意图图会与检查脱钩。
 * - **G2 三类都出现**：`opening` / `convert` / `close` 各自至少一个意图。
 * - **G3 转移出边**：必须存在至少一条 `next` 边，其**两端阶段类别不同**（跨阶段转移）。
 *   只在一类阶段内部互相连边的意图图不是状态机，是三个互不相连的孤岛。
 * - **G4 拒绝仅 `round == 1`**：`convert` 与 `close` 各自至少有一个意图**能在第 2 回合
 *    之后被进入**（`entry_when` 可满足，或由可进入的意图经 `next` 边可达）。这一条正是
 *    提案点名的失效模式：三个意图全挂在 `round == 1` 上，R2 起通用层全程无激活意图。
 *
 * ## 「第 2 回合之后可进入」的判定口径（**只拒绝可证明的**）
 *
 * 该判定必须是**保守**的：只在**可证明不可能**时才判红，任何不确定一律按「可能」放行
 * （否则一次误判会把一份合法计划树拒在门外，而本检查的目的只是拦住 `round == 1` 那种
 * 一眼可证的退化）。
 *
 * - 无关字段（`self.active.hp` 等）：局面未知 ⇒ 视为**可能**成立；
 * - 值不是字面数字（如 `$self.active.hp` 动态引用）：视为**可能**成立；
 * - `round` 原子条件的可满足性按整数域 `r ≥ 2` 解，见 `roundConditionPossibleAfterRoundOne`；
 * - `anyOf` 组：**任一**成员可能成立即可整组可能成立；
 * - 外层数组是合取：**全部**成员都可能成立才可能成立。
 */

import { isAnyOfWhenCondition, type WhenConditionV1 } from "./game-plan-v1.js"
import type { IntentPhaseClassV4, PlanIntentV2 } from "./game-plan-v2.js"

/** 三类阶段（闭集；与 `IntentPhaseClassV4` 逐值对应，改这里等于改口径） */
export const V4_STAGE_CLASSES: readonly IntentPhaseClassV4[] = ["opening", "convert", "close"]

/**
 * 必须**在第 2 回合之后仍可进入**的阶段（`opening` 是开局意图，允许只在 R1 进入；
 * `convert` / `close` 是「中盘」与「残局」，只在 R1 可进等于中后期没有意图层）。
 */
export const V4_LATE_STAGE_CLASSES: readonly IntentPhaseClassV4[] = ["convert", "close"]

/** 一条结构 issue（形状与 `validate.ts` 的 `path: message` 同构，便于同一通道回注） */
export interface V4StageGateIssue {
  /** 计划内路径（如 `intents[2].phaseClass`） */
  path: string
  /** 一句英文说明（与 `validate.ts` 的 issue 语言一致：会被回注给模型） */
  message: string
}

/** 意图的最小结构视图（只取本检查用到的键；入参是任意 JSON，先归一） */
interface IntentView {
  index: number
  id: string
  phaseClass: IntentPhaseClassV4 | undefined
  entryWhen: readonly WhenConditionV1[] | undefined
  edges: readonly { condition: readonly WhenConditionV1[] | undefined, to: string }[]
  exitByVerdict: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stageClassOf(value: unknown): IntentPhaseClassV4 | undefined {
  return value === "opening" || value === "convert" || value === "close" ? value : undefined
}

function whenArrayOf(value: unknown): readonly WhenConditionV1[] | undefined {
  return Array.isArray(value) ? (value as WhenConditionV1[]) : undefined
}

/**
 * `round` 原子条件在**某个回合窗口**里是否可能成立（不确定一律 true）。
 *
 * 两个窗口：
 * - `roundOne`：只看 `r === 1`（“这意图 R1 进得去吗”）——逐算子直接代入 1 求值；
 * - `after`：整数域 `r >= 2`（“R2 之后还有机会吗”）——解存在性，见各分支注记。
 *
 * 非 `round` 字段、动态引用（`$field.path`）、非有限数、未知算子一律按**可能**放行：
 * 本检查只拒绝**可证明不可能**的形态（误杀合法计划树的代价远高于漏判）。
 */
function roundConditionPossibleAt(condition: WhenConditionV1, window: "roundOne" | "after"): boolean {
  const field = (condition as { field?: unknown }).field
  if (field !== "round") return true
  const value = (condition as { value?: unknown }).value
  if (typeof value !== "number" || !Number.isFinite(value)) return true
  const op = (condition as { op?: unknown }).op
  if (window === "roundOne") {
    switch (op) {
      case "==": return value === 1
      case "!=": return value !== 1
      case ">=": return 1 >= value
      case ">": return 1 > value
      case "<=": return 1 <= value
      case "<": return 1 < value
      default: return true
    }
  }
  switch (op) {
    // ∃ r >= 2, r == v ⇒ v >= 2
    case "==": return value >= 2
    // ∃ r >= 2, r != v：整数域无上界，恒有
    case "!=": return true
    // ∃ r >= 2, r >= v：取 r = max(2, v)
    case ">=": return true
    // ∃ r >= 2, r > v：取 r = max(2, v + 1)
    case ">": return true
    // ∃ r >= 2, r <= v ⇒ v >= 2
    case "<=": return value >= 2
    // ∃ r >= 2, r < v ⇒ v >= 3
    case "<": return value >= 3
    default: return true
  }
}

/** 一组 when（外层合取）在某个回合窗口里是否**可能**成立（省略/空 = 恒真 ⇒ true） */
function whenPossibleAt(when: readonly WhenConditionV1[] | undefined, window: "roundOne" | "after"): boolean {
  if (when === undefined || when.length === 0) return true
  return when.every((condition) =>
    isAnyOfWhenCondition(condition)
      // anyOf：任一成员可能成立 ⇒ 整组可能成立
      ? condition.anyOf.some((member) => roundConditionPossibleAt(member, window))
      : roundConditionPossibleAt(condition, window),
  )
}

/**
 * 一组 when（外层合取）在 `round >= 2` 上是否**可能**成立。
 * 省略/空数组 = 恒真（`evaluateWhenAll([]) === true`）⇒ true。
 */
export function whenPossibleAfterRoundOne(when: readonly WhenConditionV1[] | undefined): boolean {
  return whenPossibleAt(when, "after")
}

/** 一组 when 在 `round === 1` 上是否可能成立（“R1 进得去”的判据） */
export function whenPossibleAtRoundOne(when: readonly WhenConditionV1[] | undefined): boolean {
  return whenPossibleAt(when, "roundOne")
}

function intentViewsOf(intents: readonly unknown[]): IntentView[] {
  const views: IntentView[] = []
  intents.forEach((raw, index) => {
    if (!isPlainObject(raw)) return
    const edgesRaw = Array.isArray(raw.next) ? raw.next : []
    const edges = edgesRaw.flatMap((edgeRaw) => {
      if (!isPlainObject(edgeRaw) || typeof edgeRaw.to !== "string") return []
      return [{ condition: whenArrayOf(edgeRaw.condition), to: edgeRaw.to }]
    })
    const hasVerdict = [raw.success_when, raw.fail_when, raw.interrupt_when].some(
      (w) => Array.isArray(w) && w.length > 0,
    )
    views.push({
      index,
      id: typeof raw.id === "string" ? raw.id : "",
      phaseClass: stageClassOf(raw.phaseClass),
      entryWhen: whenArrayOf(raw.entry_when),
      edges,
      exitByVerdict: hasVerdict,
    })
  })
  return views
}

/** 意图是否可在第 2 回合之后被**多入口恢复**进入（只看 `entry_when` 的可满足性） */
export function enterableAfterRoundOne(view: { entryWhen: readonly WhenConditionV1[] | undefined }): boolean {
  return whenPossibleAfterRoundOne(view.entryWhen)
}

/**
 * 返回**能在第 2 回合之后成为活跃意图**的意图 id 集合（G4 的判据）。
 *
 * 语义依据（`intent-machine.ts` 的 A–C 步）：进入由 `entry_when` 仲裁，**进入后不再复查**；
 * 离开只靠判定或出边。因此“R2 之后还有没有意图可用”有两条独立来源，必须都算：
 *
 * 1. **R2+ 多入口恢复**：某意图的 `entry_when` 在 `r >= 2` 上可满足 ⇒ 它可能在 R2 之后被
 *    直接进入（种子集）；
 * 2. **R2+ 边转移**：某意图在 R1 就已经活跃（`entry_when` 在 `r == 1` 上可满足），并且它
 *    有一条 `condition` 在 `r >= 2` 上可满足的出边 ⇒ 目标在 R2 之后成为活跃意图。
 *    这一条正是“不能只看 `entry_when`”的原因：`entry_when` 锁死 `round == 1` 的意图，
 *    完全可能由前一个意图的中盘出边切进来。
 *
 * 两个闭包都用**可满足性**而非“恰好等于某个回合”判定（保守方向：不确定就当作可达）。
 */
export function lateEnterableIntentIds(intents: readonly PlanIntentV2[]): ReadonlySet<string> {
  const views = intentViewsOf(intents).filter((view) => view.id.length > 0)
  const byId = new Map(views.map((view) => [view.id, view]))

  // 闭包 A：R1 就能进入（并沿 R1 可满足的边走）。这些意图可能在 R2 仍然活跃。
  const activeAtRoundOne = new Set<string>()
  const queueOne: IntentView[] = []
  for (const view of views) {
    if (!whenPossibleAt(view.entryWhen, "roundOne")) continue
    activeAtRoundOne.add(view.id)
    queueOne.push(view)
  }
  while (queueOne.length > 0) {
    const view = queueOne.shift()!
    for (const edge of view.edges) {
      if (activeAtRoundOne.has(edge.to) || !byId.has(edge.to)) continue
      if (!whenPossibleAt(edge.condition, "roundOne")) continue
      activeAtRoundOne.add(edge.to)
      queueOne.push(byId.get(edge.to)!)
    }
  }

  // 闭包 B：R2 之后能成为活跃意图。
  const late = new Set<string>()
  const queue: IntentView[] = []
  const add = (view: IntentView): void => {
    if (late.has(view.id)) return
    late.add(view.id)
    queue.push(view)
  }
  for (const view of views) {
    if (whenPossibleAt(view.entryWhen, "after")) add(view)
  }
  // R1 活跃的意图可以成为 R2+ 出边的源
  for (const view of views) {
    if (!activeAtRoundOne.has(view.id)) continue
    for (const edge of view.edges) {
      const target = byId.get(edge.to)
      if (target === undefined) continue
      if (!whenPossibleAt(edge.condition, "after")) continue
      add(target)
    }
  }
  while (queue.length > 0) {
    const view = queue.shift()!
    for (const edge of view.edges) {
      const target = byId.get(edge.to)
      if (target === undefined) continue
      if (!whenPossibleAt(edge.condition, "after")) continue
      add(target)
    }
  }
  return late
}

/**
 * 通用层（General 层）意图图的全周期结构校验（V4 opt-in；纯函数、零 IO、不抛错）。
 *
 * 入参是**任意 JSON**（模型的原始计划）：本函数只做形状归一并逐条判定，任何结构异常
 * 都按"这一条判不了 ⇒ 不判红"处理（通用形状错误由 `validate.ts` 报，本模块不重复报）。
 */
export function generalStageCoverageIssues(plan: unknown): V4StageGateIssue[] {
  const issues: V4StageGateIssue[] = []
  if (!isPlainObject(plan)) return issues

  const version = plan.version
  const intentsRaw = plan.intents
  const isV2 = version === "GamePlanV2"
  if (!isV2) {
    // 只在**明确是 V2 形态**时判定：V1 计划没有 `intents` 键（V4 arm 要求 V2，见 CLI 闸）
    return issues
  }
  if (!Array.isArray(intentsRaw) || intentsRaw.length === 0) {
    issues.push({
      path: "intents",
      message: "V4 requires a full-cycle intent mesh on the general layer: `intents` is missing or empty, so no intent can carry the opening / convert / close stages",
    })
    return issues
  }

  const views = intentViewsOf(intentsRaw)

  // ── G1 每个意图都声明 phaseClass ───────────────────────────────────────
  for (const view of views) {
    if (view.phaseClass !== undefined) continue
    issues.push({
      path: `intents[${view.index}].phaseClass`,
      message: "every general-layer intent must declare `phaseClass` in V4 mode (opening / convert / close) — an untagged intent cannot take part in the full-cycle coverage check",
    })
  }

  // ── G2 三类阶段都出现 ─────────────────────────────────────────────────
  const present = new Set<IntentPhaseClassV4>()
  for (const view of views) {
    if (view.phaseClass !== undefined) present.add(view.phaseClass)
  }
  for (const stage of V4_STAGE_CLASSES) {
    if (present.has(stage)) continue
    issues.push({
      path: "intents",
      message: `the general mesh has no \`${stage}\` intent: V4 requires at least one intent for each of opening (opening fork) / convert (mid-game burst or defeat pivot) / close (endgame lethal or control lock)`,
    })
  }

  // ── G3 跨阶段转移出边 ─────────────────────────────────────────────────
  const stageById = new Map<string, IntentPhaseClassV4 | undefined>()
  for (const view of views) stageById.set(view.id, view.phaseClass)
  let crossStageEdges = 0
  let anyEdge = 0
  for (const view of views) {
    for (const edge of view.edges) {
      anyEdge += 1
      const from = view.phaseClass
      const to = stageById.get(edge.to)
      if (from === undefined || to === undefined) continue
      if (from !== to) crossStageEdges += 1
    }
  }
  if (anyEdge === 0) {
    issues.push({
      path: "intents",
      message: "the general mesh declares no `next` out-edge at all: V4 requires transition out-edges between stage intents (a mesh of isolated intents is not a state machine)",
    })
  } else if (crossStageEdges === 0) {
    issues.push({
      path: "intents",
      message: "the general mesh has no cross-stage out-edge: every `next` edge stays inside a single phaseClass, so opening -> convert -> close is not encoded as a transition",
    })
  }

  // ── G4 拒绝仅 round == 1 的意图图 ─────────────────────────────────────
  // 复用同一份归一视图（`intents` 已确认是数组 ⇒ 直接喂给可达闭包）
  const normalized = views.map((view) => ({
    id: view.id,
    entry_when: view.entryWhen,
    next: view.edges.map((edge, order) => ({ condition: edge.condition ?? [], to: edge.to, priority: order })),
  })) as unknown as PlanIntentV2[]
  const lateReachable = lateEnterableIntentIds(normalized)
  for (const stage of V4_LATE_STAGE_CLASSES) {
    const ofStage = views.filter((view) => view.phaseClass === stage)
    if (ofStage.length === 0) continue // G2 已报
    const late = ofStage.filter((view) => lateReachable.has(view.id))
    if (late.length > 0) continue
    issues.push({
      path: "intents",
      message: `no \`${stage}\` intent can become active after round 1 (its entry conditions are unsatisfiable from round 2 on and no reachable \`next\` edge leads into it): V4 rejects a general mesh that only covers \`round == 1\``,
    })
  }

  // ── 提示：非 close 意图必须声明一条退出口（边或判定），否则会卡死 ──────
  for (const view of views) {
    if (view.phaseClass === "close") continue
    if (view.edges.length > 0) continue
    if (view.exitByVerdict) continue
    issues.push({
      path: `intents[${view.index}].next`,
      message: `a non-close intent needs a declared exit in V4 mode: either a \`next\` out-edge or a verdict condition (\`success_when\` / \`fail_when\` / \`interrupt_when\`); without one the state machine sticks in this intent for the rest of the game`,
    })
  }

  return issues
}

/** Opt-in only: legacy actors must never require V4 stage coverage. */
export function v4StageGateIssues(plan: unknown, evolutionV4: boolean | undefined): V4StageGateIssue[] {
  return evolutionV4 === true ? generalStageCoverageIssues(plan) : []
}

/** `path: message` 形态（与 `validate.ts` 的 issue 字符串同构，直接进同一回注通道） */
export function generalStageCoverageIssueLines(plan: unknown): string[] {
  return generalStageCoverageIssues(plan).map((issue) => `${issue.path}: ${issue.message}`)
}
