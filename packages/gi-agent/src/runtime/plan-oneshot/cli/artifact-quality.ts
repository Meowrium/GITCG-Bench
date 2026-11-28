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
 * author / reflect / orchestrator 共用的产物质量判定。
 *
 * 终止状态、复核范围和行为质量是三个独立维度：turn-cap 永远不能靠一份结构合法的
 * draft 伪装成正常 final；低覆盖只是警告，不与初始 action 完全不可执行混为一谈。
 *
 * 近退化（`nearDegenerate`）的**计件单位 = 决策面单元**：规则（global / phases /
 * intents 局部）**加 V2 脚本步**（`intents[].script.steps[]`）。脚本步的 `then` 与规则
 * 同形、运行时整体前置在该意图的局部链之前，故只数规则会把「纯脚本树」读成 0 个单元，
 * 让单步脚本冒充正常 final 混进分组分母——与 `validate.ts` 的零规则闸 / 近退化 warning
 * **同一覆盖口径**（那边放行的树，这边必须能判到）。
 */

import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"

export type ArtifactQualityTermination = "final" | "turn_cap_draft" | "failed"
export type ArtifactQualityStatus = "final" | "turncap-salvage" | "scope-incomplete" | "initial-action-unexecutable" | "near-degenerate" | "failed"

export interface ArtifactPortfolioInput {
  general: AnyGamePlanV1V2
  singles?: Readonly<Record<string, AnyGamePlanV1V2>>
    | ReadonlyArray<{ label: string; plan: AnyGamePlanV1V2 }>
}

export interface ArtifactQualityInput {
  /** 单树形态；与 portfolio 二选一 */
  plan?: AnyGamePlanV1V2
  /** portfolio 形态：逐个 General+Single 路由组合检查初始 action */
  portfolio?: ArtifactPortfolioInput
  terminatedBy?: ArtifactQualityTermination
  /** reflect 的声明复核范围是否全部完成；缺省仅 final 视为完成 */
  scopeComplete?: boolean
  /** 有真实引擎/回放判定时由调用方覆盖静态保守判定 */
  initialActionExecutable?: boolean
  /** 外部实测的 action coverage（0..1）；缺省表示未测量，不伪造低覆盖 */
  actionCoverage?: number
  /** 低覆盖警告阈值，缺省 0.2；达到阈值不算低覆盖 */
  lowCoverageThreshold?: number
  /**
   * B4（2026-11-09）：是否把**近退化**决策面当作**拒绝准入**的理由。
   *
   * 缺省 **false** ⇒ 只计算并回写 `nearDegenerate` 标志（`status` 仍是 `final`、
   * `admissible` 仍为 true），既有落盘语义逐字节不变——历史归档里单规则计划很多，
   * 默认硬拒会把旧产物变成回归。需要严格准入的调用方（例如新一代选拔）显式传 true，
   * 此时 `status = "near-degenerate"` 且 `admissible = false`。
   *
   * 分组统计（`harness-grouping.ts`）不看本开关：它按 `nearDegenerate` 标志分桶，
   * 因此即使准入放行，读数也不会把近退化产物混进「正常 final」的分母。
   */
  blockNearDegenerate?: boolean
}

export interface ArtifactQualityAssessment {
  status: ArtifactQualityStatus
  /** 是否可进入正式下一代；turncap / scope / 初始不可执行 / failed 均为 false */
  admissible: boolean
  /** 与 admissible 互补：拒绝准入的产物只能用于诊断 */
  diagnosticOnly: boolean
  scopeComplete: boolean
  initialActionExecutable: boolean
  lowCoverage: boolean
  /**
   * B4（2026-11-09）：**近退化决策面**——过了「零规则」校验，但实际上没有选择面。
   * 两条子判据与 `validate.ts` 的 warning 同一口径（那边是 warning，这里是准入判据），
   * 计件单位 = **规则三种形态 + V2 脚本步**（脚本步的 `then` 同样是候选动作来源）：
   * ① 全场只有 1 个决策面单元；② 有 ≥2 个单元但全部无条件（规则 `when` / 步
   * `checkpoint` 缺省或空）且动作种类只有一种。
   */
  nearDegenerate: boolean
  issues: string[]
  warnings: string[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * 单个条件在第一轮是否可能为真：只折叠 `round` 原子，其他字段在初始状态未知，按
 * 「可能为真」保守处理；`anyOf` 析取组按「存在一个可能为真的成员」判定。
 */
function conditionPossibleAtRoundOne(condition: unknown): boolean {
  if (!isObject(condition)) return true
  if (Array.isArray(condition.anyOf)) return condition.anyOf.some(conditionPossibleAtRoundOne)
  if (condition.field !== "round" || typeof condition.value !== "number") return true
  const value = condition.value
  switch (condition.op) {
    case ">=": return 1 >= value
    case ">": return 1 > value
    case "<=": return 1 <= value
    case "<": return 1 < value
    case "==": return value === 1
    case "!=": return value !== 1
    default: return true
  }
}

/** `when` 数组是合取：全部条件都可能为真，整条 `when` 才可能在第一轮成立。 */
function conditionsPossibleAtRoundOne(when: unknown): boolean {
  if (!Array.isArray(when)) return true
  return when.every(conditionPossibleAtRoundOne)
}

function productiveRules(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []
  return value.filter((rule) => {
    if (!isObject(rule) || !isObject(rule.then)) return false
    return rule.then.action_case !== "declareEnd" && conditionsPossibleAtRoundOne(rule.when)
  })
}

/**
 * 意图脚本步（V2 `intents[].script.steps[]`）：脚本整体前置在该意图局部规则链之前，
 * 步的 `then` 与规则同形，故脚本步同样是候选动作来源。判据与规则一致——步 `checkpoint`
 * 在第一轮可能为真、且 `then` 不是 declareEnd。`checkpoint` 省略 = 恒真。
 *
 * 缺少这条会让「只用脚本组织开局、局部/全局规则都是后期条件」的 V2 计划被误判成
 * 初始不可执行（R5 静态判定；引擎实测仍可经 input.initialActionExecutable 覆盖）。
 */
function productiveScriptSteps(script: unknown): boolean {
  if (!isObject(script) || !Array.isArray(script.steps)) return false
  return script.steps.some((step) => {
    if (!isObject(step) || !isObject(step.then)) return false
    return step.then.action_case !== "declareEnd" && conditionsPossibleAtRoundOne(step.checkpoint)
  })
}

/**
 * 决策面单元（近退化判据的计件单位，与 `validate.ts` 的 `DecisionSurfaceUnit` 同口径）：
 * 一条能在某个决策点给出候选动作的声明——规则（`rules` / `phases[].rules` /
 * `intents[].rules`）或 V2 脚本步（`intents[].script.steps[]`）。
 *
 * 只数规则会让纯脚本树读成 0 个单元 ⇒ 近退化漏报（单步脚本冒充正常 final 进分母）。
 */
interface DecisionSurfaceUnit {
  /** 带条件（规则 = `when` 非空；脚本步 = `checkpoint` 非空） */
  conditional: boolean
  /** `then.action_case`（非字符串 ⇒ ""，与旧判据逐字节同口径） */
  actionCase: string
}

/** `when` / `checkpoint` 是否「无条件」：缺省或空数组（非数组的畸形值按有条件保守处理） */
function isUnconditionalCondition(when: unknown): boolean {
  return when === undefined || (Array.isArray(when) && when.length === 0)
}

/** `then.action_case` 的机械读取（非字符串 ⇒ ""） */
function actionCaseOf(then: unknown): string {
  const actionCase = (then as { action_case?: unknown } | null | undefined)?.action_case
  return typeof actionCase === "string" ? actionCase : ""
}

function planHasInitialAction(plan: AnyGamePlanV1V2): boolean {
  if (productiveRules(plan.rules).length > 0) return true
  const phases = Array.isArray(plan.phases) ? plan.phases : []
  if (phases.some((phase) => conditionsPossibleAtRoundOne(phase.when) && productiveRules(phase.rules).length > 0)) return true
  const intents = "intents" in plan && Array.isArray(plan.intents) ? plan.intents : []
  return intents.some((intent) => {
    if (!isObject(intent)) return false
    if (!conditionsPossibleAtRoundOne(intent.entry_when)) return false
    return productiveRules(intent.rules).length > 0 || productiveScriptSteps(intent.script)
  })
}

function portfolioRoutes(portfolio: ArtifactPortfolioInput): Array<{ label: string; plans: AnyGamePlanV1V2[] }> {
  const routes: Array<{ label: string; plans: AnyGamePlanV1V2[] }> = [
    { label: "general-only", plans: [portfolio.general] },
  ]
  const singles = portfolio.singles ?? []
  if (Array.isArray(singles)) {
    for (const single of singles) routes.push({ label: `single:${single.label}`, plans: [single.plan, portfolio.general] })
  } else {
    for (const [label, plan] of Object.entries(singles)) routes.push({ label: `single:${label}`, plans: [plan, portfolio.general] })
  }
  return routes
}

/**
 * 静态保守判定：只回答“是否存在初始可能生效的非 declareEnd 规则”，不冒充引擎实测。
 * 调用方有更准确的回放/引擎结果时，应通过 input.initialActionExecutable 覆盖。
 */
export function hasPotentiallyExecutableInitialAction(input: Pick<ArtifactQualityInput, "plan" | "portfolio">): boolean {
  if (input.plan !== undefined) return planHasInitialAction(input.plan)
  if (input.portfolio !== undefined) {
    return portfolioRoutes(input.portfolio).every((route) => route.plans.some(planHasInitialAction))
  }
  return false
}

/**
 * 近退化判据（B4）：返回 true = 决策面实际上没有选择。
 *
 * 判据与 `validate.ts` 的 near-degenerate warning 逐条同源（那边 warning、这里准入）：
 * ① 全场只有 1 个决策面单元；② 有 ≥2 个但**全部**无条件（规则 `when` 缺省或空数组 /
 * 脚本步 `checkpoint` 缺省或空数组）且动作种类只有一种。
 *
 * 单元来源四种形态都数：`rules` / `phases[].rules` / `intents[].rules`（V2 局部规则）/
 * `intents[].script.steps[]`（V2 脚本步）——与 validate 的 `decisionSurfaceUnitsOf`
 * 同覆盖面。**脚本步必须计入**：脚本步的 `then` 是候选动作来源（运行时脚本整体前置在该
 * 意图的局部链之前），只数规则会让「纯脚本树」读成 0 个单元 ⇒ 近退化**漏报**，一份
 * 单步脚本就会冒充正常 final 进分组分母（validate 侧零规则闸已同口径放行这类树）。
 * 缺 `then` 的步不算单元（产不出动作；`validate` #16 会单独报它），与那边同判据。
 *
 * portfolio 形态逐路由检查——只要有一条路由近退化就整体拒（该路由会单独当下一代用）。
 */
function nearDegenerateDecisionSurfaceOf(input: ArtifactQualityInput): boolean {
  const plans: AnyGamePlanV1V2[] = []
  if (input.plan !== undefined) plans.push(input.plan)
  if (input.portfolio !== undefined) {
    for (const route of portfolioRoutes(input.portfolio)) plans.push(...route.plans)
  }
  if (plans.length === 0) return false
  return plans.some((plan) => {
    const units: DecisionSurfaceUnit[] = []
    const pushRule = (rule: unknown): void => {
      const r = rule as { when?: unknown; then?: unknown } | null
      units.push({ conditional: !isUnconditionalCondition(r?.when), actionCase: actionCaseOf(r?.then) })
    }
    const pushRules = (list: unknown): void => {
      if (!Array.isArray(list)) return
      for (const rule of list) pushRule(rule)
    }
    pushRules(plan.rules)
    if (Array.isArray(plan.phases)) {
      for (const phase of plan.phases) {
        pushRules((phase as unknown as { rules?: unknown } | null)?.rules)
      }
    }
    const intents = "intents" in plan ? (plan as { intents?: unknown }).intents : undefined
    if (Array.isArray(intents)) {
      for (const intent of intents) {
        if (!isObject(intent)) continue
        pushRules(intent.rules)
        const script = intent.script
        if (!isObject(script) || !Array.isArray(script.steps)) continue
        for (const step of script.steps) {
          // 缺 `then` 的步产不出动作 ⇒ 不是决策面单元（与 validate 的 actionableScriptStepsOf 同判据）
          if (!isObject(step) || !isObject(step.then)) continue
          units.push({ conditional: !isUnconditionalCondition(step.checkpoint), actionCase: actionCaseOf(step.then) })
        }
      }
    }
    if (units.length === 0) return false // 零规则由 validate 判，不在这里重复
    if (units.length === 1) return true
    const everyUnconditional = units.every((unit) => !unit.conditional)
    if (!everyUnconditional) return false
    return new Set(units.map((unit) => unit.actionCase)).size === 1
  })
}
export function assessArtifactQuality(input: ArtifactQualityInput): ArtifactQualityAssessment {
  const terminatedBy = input.terminatedBy ?? "final"
  const scopeComplete = input.scopeComplete ?? terminatedBy === "final"
  const initialActionExecutable = input.initialActionExecutable ?? hasPotentiallyExecutableInitialAction(input)
  const threshold = input.lowCoverageThreshold ?? 0.2
  const lowCoverage = input.actionCoverage !== undefined
    && Number.isFinite(input.actionCoverage)
    && input.actionCoverage >= 0
    && input.actionCoverage < threshold
  const issues: string[] = []
  const warnings: string[] = []
  const nearDegenerate = nearDegenerateDecisionSurfaceOf(input)

  let status: ArtifactQualityStatus = "final"
  if (terminatedBy === "failed") {
    status = "failed"
    issues.push("artifact generation failed; no successful final artifact exists")
  } else if (terminatedBy === "turn_cap_draft") {
    status = "turncap-salvage"
    issues.push("turn-cap salvage is diagnostic only; the model did not complete a normal final")
  } else if (!scopeComplete) {
    status = "scope-incomplete"
    issues.push("declared review scope is incomplete")
  } else if (!initialActionExecutable) {
    status = "initial-action-unexecutable"
    issues.push("no potentially executable non-declareEnd action rule exists at the initial decision point")
  } else if (nearDegenerate && input.blockNearDegenerate === true) {
    status = "near-degenerate"
    issues.push(
      "near-degenerate decision surface (one rule/script step, or only unconditional rules/script steps picking a single action_case) — it has essentially no choice left, so it cannot represent a next generation even though it passes the zero-rule check",
    )
  }

  if (terminatedBy !== "failed" && status !== "initial-action-unexecutable" && !initialActionExecutable) {
    issues.push("initial action is not executable")
  }
  if (lowCoverage) warnings.push(`action coverage ${input.actionCoverage} is below the warning threshold ${threshold}`)

  const admissible = status === "final"
  return {
    status,
    admissible,
    diagnosticOnly: !admissible,
    scopeComplete,
    initialActionExecutable,
    lowCoverage,
    nearDegenerate,
    issues,
    warnings,
  }
}
