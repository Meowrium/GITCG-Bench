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
 * `plan:rewrite --evolution-v3` 的**纯判据**（V2 原生慢环），与 `run-plan-rewrite.ts` 的
 * 编排分离：这里只回答"这份参数/这份产物合不合法"，不碰 LLM、不碰 IO 产品（除出目录策略）。
 *
 * ## 与旧 V1 慢环的关系
 *
 * 旧臂（无 `--evolution-v3`）逐字节不变：本模块的所有函数只被 V3 分支调用，且
 * `run-plan-rewrite.ts` 里旧路径一行未改。V3 的差别集中在四件事：
 *
 * 1. **原生 V2 定稿**：`finalizeNativeV2Plan` 保留 `version: "GamePlanV2"`（旧臂强制写回
 *    `GamePlanV1`），并要求 `intents` 非空、每个意图带 `rules` 键、**任何层都不许出现
 *    `script`**（V3 不开 script 面：`optionSequences` 恒 off）。
 * 2. **开局轴/首发反事实诊断**：General 阶段的 `counterfactualDiagnosis` 必须至少含一条
 *    `axisKind: "opening"` 的条目（点名候选首发 defId + 预期 R1 账本），否则拒绝——
 *    这是"打破历史旧首发锚定"（提案 §4.3）从口号变成可机检的唯一断面。
 * 3. **跨层契约/有效首发**：portfolio 的**有效首发** = General `opening.chooseActive` 声明的
 *    defId 集合；Single 层要与它不同的首发，必须满足与 rule-chain 同源的机器契约
 *    （`when` 非空且是真实开局条件、`reason` 以 `counterfactual:` 开头并含 General 首发
 *    defId 的十进制 token、不得用对手隐藏手牌做条件）。Single 的 `insertBefore` 锚点必须
 *    落在**已定稿的** General 链上（否则静默落到链尾 = 插桩失效）。
 * 4. **独立输出目录 + 失败无可采纳产物**：`--out` 用 `reserveV3Output(out,"directory")` 预留
 *    （已存在——**包括空目录**——即拒，EEXIST）。诊断产物（prompt 旁档 / 失败留痕）可写，
 *    但**可采纳产物**（`plans/**.json` 与 `portfolio.<tag>.json`）只在全部层通过后才写；
 *    任一失败 ⇒ 只留诊断 + `rewrite.v3.failed.json`，orchestrator 无从装载半成品。
 *
 * 证据面不再手抄组装：指标/切片/公开事件一律走 `loadV3EvolutionEvidence`（reflect 与 rewrite
 * 共用的唯一入口），本模块只消费它的 `promptSection` / `report` / `errors`。
 */

import { readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { Version } from "@gi-tcg/core"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { PlanValidationContext } from "../validate.js"
import { autoRepairPlan, normalizePlanNumericFields, validateGamePlan } from "../validate.js"
import { applyReflectLineage } from "../plan-lineage.js"
import { portfolioCrossLayerIssues } from "../rule-chain.js"
import { shouldFeedBackLint, splitLintFindings } from "../fields-lint.js"
import { planSamplingMetaOf } from "../game-plan-v1.js"
import { reserveV3Output } from "../v3-output.js"
import type { LoadV3EvolutionEvidenceResult } from "../evolution/v3-evolution-loader.js"
import type { RewriteArgs, CounterfactualDiagnosisItem } from "./run-plan-rewrite.js"

/** `--evolution-v3` 的产物命名空间：与旧臂（`rewrite.general.*`）不同名，可并存不覆盖 */
export const V3_ARTIFACT_PREFIX = "rewrite.v3" as const

/** V3 慢环的产物文件名（相对 `--out`；单层名按 label 现算，故无需预传标签表） */
export function v3RewriteArtifactNames(): {
  generalPrompt: string
  generalResult: string
  generalHarnessBase: string
  singlePrompt: (label: string) => string
  singleResult: (label: string) => string
  singleHarnessBase: (label: string) => string
  summary: string
} {
  return {
    generalPrompt: `${V3_ARTIFACT_PREFIX}.general.prompt.txt`,
    generalResult: `${V3_ARTIFACT_PREFIX}.general.result.json`,
    generalHarnessBase: `${V3_ARTIFACT_PREFIX}.general`,
    singlePrompt: (label) => `${V3_ARTIFACT_PREFIX}.single.${label}.prompt.txt`,
    singleResult: (label) => `${V3_ARTIFACT_PREFIX}.single.${label}.result.json`,
    singleHarnessBase: (label) => `${V3_ARTIFACT_PREFIX}.single.${label}`,
    summary: `${V3_ARTIFACT_PREFIX}.summary.json`,
  }
}

// ── ① 参数面：V3 必填 / 禁止（启动即拒，点名旗标，不静默降级）────────────────

export interface V3RewriteFlagInput {
  readonly portfolio: string | undefined
  readonly runDirs: readonly string[]
  readonly out: string | undefined
  readonly seedPoolsPath: string | undefined
  readonly round: number | undefined
  readonly metricSetPath: string | undefined
  /** `--metric-ids <id1,id2,...>`：来自冻结 `plan-metric-set/1` 的 `metrics[].id` 子集 */
  readonly metricIds: readonly string[] | undefined
  readonly metricReportPath: string | undefined
  readonly noteFile: string | undefined
}

/**
 * V3 的参数面判据（纯函数；返回应拒绝的原因清单，空 = 通过）。
 *
 * 与 `plan:reflect` 的 V3 输入隔离同源：证据范围只由当代证据池 `E_r` 决定，所以
 * `--seed-pools` + `--round` 必填；指标定义必须显式给（`plan:metric-propose` 的产物），
 * 否则无法"用同一批审核 records 重算"；`--note-file` 是 V3 关闭通道。
 */
export function v3RewriteFlagErrors(input: V3RewriteFlagInput): string[] {
  const errors: string[] = []
  if (input.portfolio === undefined || input.portfolio.trim() === "") {
    errors.push("--evolution-v3 需要 --portfolio <manifest.json>（重写的输入 portfolio）")
  }
  if (input.runDirs.length === 0) {
    errors.push("--evolution-v3 需要 --run-dir <dir1[,dir2...]>：证据只来自当代证据池 E_r 的批跑产物")
  }
  if (input.out === undefined || input.out.trim() === "") {
    errors.push("--evolution-v3 需要 --out <newDir>（独立新输出目录）")
  }
  if (input.seedPoolsPath === undefined || input.seedPoolsPath.trim() === "") {
    errors.push("--evolution-v3 需要显式 --seed-pools <seed-pools/1.json>：V3 的证据范围只由 E_r 决定，不接受任意 --run-dir 自证")
  }
  if (input.round === undefined) {
    errors.push("--evolution-v3 需要显式 --round <N>：N 选择 E_r（N=0 即初始证据池 E_0，同样合法）")
  }
  if (input.metricSetPath === undefined || input.metricSetPath.trim() === "") {
    errors.push("--evolution-v3 需要 --metric-set <plan-metric-set/1.json>：指标定义是重算 E_r 读数的唯一输入")
  }
  if (input.metricIds === undefined || input.metricIds.length === 0) {
    errors.push(
      "--evolution-v3 需要 --metric-ids <id1,id2,...>：从冻结 config.metrics.metricIds 显式选择子集"
        + "（不给就等于让本 CLI 自己决定测什么，两臂不可比）",
    )
  }
  // 关闭通道：逐旗标点名（与 reflect 的 V3_CLOSED_CHANNELS 同口径：先关不开）
  if (input.noteFile !== undefined) {
    errors.push("--evolution-v3 不接受 --note-file：外部自由文本无法核对是否夹带 V/H 读数或估值结论")
  }
  return errors
}

// ── ② 输出目录策略：reserveV3Output 预留（已存在即拒）+ 失败无可采纳产物 ──────

/** 失败留痕文件名（诊断可留、可采纳产物为零） */
export const V3_FAILURE_ARTIFACT = `${V3_ARTIFACT_PREFIX}.failed.json` as const

/**
 * 预留 V3 输出目录（**已存在——包括空目录——即拒**）。
 *
 * 直接复用 `v3-output.ts` 的 `reserveV3Output`（与 `batch-runner` / `plan:author` /
 * `plan:reflect` 同一判据）：`mkdir` 不递归也不吞 EEXIST，因此"目录已存在"在网络盘/共享卷上
 * 同样是硬错，不会两个人写进同一个 out。
 */
export async function reserveV3RewriteOutDir(out: string): Promise<void> {
  await reserveV3Output(out, "directory")
}

/**
 * V3 的 lint 回注口径（"像 fast 那样"）：
 *
 * - `lintPlan` 必须带 `evolutionV3: true`（风格观测被标记 `advisory`，见 fields-lint ⑰）；
 * - **只把 `blocking` 桶回注模型**（矛盾 / under 费用 / 无效目标 / 非恒真遮蔽 / 存在性）；
 * - `advisory` 桶（克隆家族、编号冗余等观测）**绝不进模型面**——它只进 `lintFindings`
 *   旁档与 counters，否则模型会为了消掉"风格提示"去改结构，等于让观测驱动演化。
 */
export function v3LintFeedback(findings: readonly PlanLintFindingLike[]): string[] {
  return splitLintFindings(findings as never)
    .blocking
    .map((f) => `${f.path}: ${f.message}`)
}

/** V3 rewrite 每层最多回注一次 lint；末轮和耗尽后都不再阻断合法候选。 */
export const V3_REWRITE_LINT_FEEDBACK_BUDGET = 1

export function v3RewriteLintDecisionOf(input: {
  readonly lint: readonly PlanLintFindingLike[]
  readonly used: number
  readonly remaining: number
}): { readonly issues: readonly string[]; readonly reject: boolean } {
  const issues = v3LintFeedback(input.lint)
  const reject = issues.length > 0
    && input.remaining > 0
    && shouldFeedBackLint(input.lint as never, input.used, V3_REWRITE_LINT_FEEDBACK_BUDGET)
  return { issues, reject }
}

/**
 * V3 的 `statsNote`（模型可见的"本轮发生了什么"）：**只允许静态信息**。
 *
 * 禁止入内：`replayDiff`（离线回放 = 模拟读数，Mental 不得接收模拟）、任何 lint 文案
 * （观测不回注）、任何指标/切片数字（那是 user 段里的 E_r 证据，不是模型自评）。
 * 离线 `replayDiff` 只落 `rewrite.v3.*.result.json` 旁档。
 */
export function v3StatsNote(input: {
  targetLayer: string
  planVersion: string
  rules: number
  phases: number
  intents: number
}): string {
  return `${input.targetLayer} rewritten (${input.planVersion}: ${input.rules} rules / ${input.phases} phases / ${input.intents} intents)`
}

/** 可采纳产物目录（只有全部层通过后才创建） */
export const V3_ADOPTED_SUBDIR = "plans" as const

/**
 * 失败留痕：写明失败阶段与原因，并显式标注"无可采纳产物"。
 * 该文件本身不是可采纳产物（orchestrator 只认 `portfolio.<tag>.json` + `plans/`）。
 */
export function v3FailureRecordJson(input: {
  stage: string
  error: string
  poolId?: string | null
  round?: number
  metricSetId?: string
  partial?: Record<string, unknown>
}): string {
  return `${JSON.stringify(
    {
      version: "RewriteV3FailureV1",
      generatedAt: new Date().toISOString(),
      stage: input.stage,
      error: input.error,
      ...(input.poolId !== undefined ? { poolId: input.poolId } : {}),
      ...(input.round !== undefined ? { round: input.round } : {}),
      ...(input.metricSetId !== undefined ? { metricSetId: input.metricSetId } : {}),
      ...(input.partial !== undefined ? { partial: input.partial } : {}),
      adoptable: false,
      note: "V3 慢环未完成：本目录只有诊断，没有 plans/ 与 portfolio manifest，禁止装载为下一代计划",
    },
    null,
    2,
  )}
`
}

// ── ③ 计划读取小工具 ──────────────────────────────────────────────────────

interface LayerPlan extends GamePlanV1 {
  readonly intents?: readonly Record<string, unknown>[]
}

/** 计划的声明版本（`GamePlanV1` / `GamePlanV2`；缺省按 V1 读） */
export function planVersionOf(plan: unknown): string {
  const v = (plan as { version?: unknown } | null)?.version
  return typeof v === "string" ? v : "GamePlanV1"
}

/** 意图 id 清单（供跨层契约与诊断消息用） */
export function intentIdsOf(plan: unknown): string[] {
  const intents = (plan as LayerPlan | null)?.intents
  if (!Array.isArray(intents)) return []
  return intents
    .map((i) => (typeof i?.id === "string" ? i.id : null))
    .filter((id): id is string => id !== null)
}

/**
 * **有效首发**：General `opening.chooseActive` 声明的角色 defId 集合（按数组序、去重）。
 *
 * portfolio 的有效首发由 General 层决定——Single 层只是该对手的特化，不是新开场。
 * 因此 Single 想换首发就必须显式声明反事实依据（判据见 `v3CrossLayerIssues`）。
 */
export function effectiveOpenerDefIds(plan: unknown): number[] {
  const chooseActive = (plan as { opening?: { chooseActive?: unknown } } | null)?.opening?.chooseActive
  if (!Array.isArray(chooseActive)) return []
  const out: number[] = []
  for (const entry of chooseActive) {
    const defId = (entry as { characterDefId?: unknown } | null)?.characterDefId
    if (typeof defId === "number" && Number.isSafeInteger(defId) && !out.includes(defId)) out.push(defId)
  }
  return out
}

/** 一条 V3 定稿结果（与旧臂 `finalizeRewrittenPlan` 同形，但保留 V2） */
// ── ④ 原生 V2 形态判据 ────────────────────────────────────────────────────

/**
 * 原生 V2 形态判据（V3 的"V2 finalization"硬契约）：
 *
 * - `version` 必须是 `GamePlanV2`（V3 的慢环是**原生 V2**；旧臂才写回 V1）；
 * - `intents` 必须非空（V2 形态的意义就是意图网，空 mesh 等于没做）；
 * - 每个意图必须带 `rules` 键（可为空数组）——省略是 validate 的硬错，这里提前点名；
 * - **任何意图都不许带 `script`**（V3 不开 script 面：`optionSequences` 恒 off）。
 */
export function auditNativeV2Shape(plan: unknown): string[] {
  const issues: string[] = []
  const version = planVersionOf(plan)
  if (version !== "GamePlanV2") {
    issues.push(`V3 慢环要求原生 GamePlanV2（收到 ${JSON.stringify(version)}）：旧臂才写回 GamePlanV1`)
  }
  const intents = (plan as LayerPlan | null)?.intents
  if (!Array.isArray(intents) || intents.length === 0) {
    issues.push("V3 慢环要求非空 intents（原生 V2 的意图网；空 mesh 等于没做重写）")
    return issues
  }
  intents.forEach((intent, idx) => {
    const id = typeof intent?.id === "string" ? intent.id : `intents[${idx}]`
    if (!Object.prototype.hasOwnProperty.call(intent, "rules")) {
      issues.push(`${id}: 意图必须显式声明 rules（可为 []，省略是硬错）`)
    }
    if (Object.prototype.hasOwnProperty.call(intent, "script")) {
      issues.push(`${id}: V3 关闭 script 面（option sequences 恒 off），意图不得携带 script`)
    }
  })
  return issues
}

export interface NativeV2FinalizeResult {
  plan: GamePlanV1
  dropped: string[]
  advisories: string[]
}

/**
 * 原生 V2 定稿：补 author / createdAt / context.gameVersion / predictions / sampling /
 * lineage，**不改写 `version`**（旧臂在这里强制写 `GamePlanV1`）。
 *
 * `autoRepairPlan` 是 `AnyGamePlanV1V2` 泛型函数、按 `structuredClone` 保形，故不会把 V2
 * 降级；`dropped` / `advisories` 原样回传，供 result 旁档留痕。
 */
export function finalizeNativeV2Plan(input: {
  rawPlan: Record<string, unknown>
  basePlan: GamePlanV1
  predictions?: {
    winRateEstimate?: number
    expectedRounds?: number
    confidence?: number
    keyThreats?: string[]
  }
  validCtx: PlanValidationContext
  gameVersion: Version
  args: Pick<
    RewriteArgs,
    "temperature" | "seed" | "maxTokens" | "maxTokensSource" | "thinkingEffort" | "stream" | "model"
  >
}): NativeV2FinalizeResult {
  const cloned = normalizePlanNumericFields(structuredClone(input.rawPlan) as unknown as GamePlanV1)
  // 版本由产物自己声明（V3 必须是 GamePlanV2；auditNativeV2Shape 已在调用点先判）
  cloned.author = V3_REWRITE_AUTHOR
  cloned.createdAt = new Date().toISOString()
  cloned.context = { ...input.basePlan.context, gameVersion: input.gameVersion }
  if (input.predictions) {
    cloned.predictions = {
      ...input.basePlan.predictions,
      winRateEstimate:
        typeof input.predictions.winRateEstimate === "number"
          ? input.predictions.winRateEstimate
          : input.basePlan.predictions?.winRateEstimate ?? 0.5,
      expectedRounds:
        typeof input.predictions.expectedRounds === "number"
          ? input.predictions.expectedRounds
          : input.basePlan.predictions?.expectedRounds ?? 6,
      confidence:
        typeof input.predictions.confidence === "number" && Number.isFinite(input.predictions.confidence)
          ? Math.max(0, Math.min(1, input.predictions.confidence))
          : input.basePlan.predictions?.confidence ?? 0.5,
      keyThreats: Array.isArray(input.predictions.keyThreats)
        ? input.predictions.keyThreats.map(String)
        : input.basePlan.predictions?.keyThreats ?? [],
    }
  } else if (!cloned.predictions) {
    cloned.predictions = input.basePlan.predictions
  }
  const repaired = autoRepairPlan(cloned, input.validCtx)
  repaired.plan.sampling = planSamplingMetaOf({
    temperature: input.args.temperature,
    ...(input.args.seed !== undefined ? { seed: input.args.seed } : {}),
    maxTokens: input.args.maxTokens,
    maxTokensSource: input.args.maxTokensSource,
    thinkingEffort: input.args.thinkingEffort,
    stream: input.args.stream,
    model: input.args.model ?? process.env.OPENAI_MODEL,
  })
  applyReflectLineage(repaired.plan, { publishedPlan: input.basePlan })
  return { plan: repaired.plan, dropped: repaired.dropped, advisories: repaired.advisories }
}

/** lint finding 的最小视图（`splitLintFindings` 只读 `advisory` 标记） */
export interface PlanLintFindingLike {
  path: string
  message: string
  advisory?: boolean
}

/** V3 定稿写进 `author` 的名字（与旧臂 `plan-rewrite` 区分，便于产物溯源） */
export const V3_REWRITE_AUTHOR = "plan-rewrite-v3" as const

// ── ⑤ 开局轴 / 首发反事实诊断判据 ──────────────────────────────────────────

/** 诊断条目的轴类别：`opening` = 开局轴/首发级反事实（V3 General 阶段必填一条） */
export type DiagnosisAxisKind = "opening" | "decision"

/**
 * General 阶段的诊断必须至少含一条 **开局轴级/首发角色级反事实**（提案 §4.3 的强制项）。
 *
 * 判据：`axisKind === "opening"` 且 `candidateOpenerDefIds` 非空、`expectedOpeningLedger`
 * 非空。缺失即拒绝——否则"旧首发锚定"无法在机制上被打破，慢环退化成又一次局部补丁。
 */
export function auditOpeningAxisDiagnosis(items: readonly CounterfactualDiagnosisItem[]): string[] {
  const issues: string[] = []
  const opening = items.filter((item) => item.axisKind === "opening")
  if (opening.length === 0) {
    issues.push(
      "V3 General 阶段必须给出至少一条开局轴级/首发角色级反事实诊断（counterfactualDiagnosis[].axisKind=\"opening\"）",
    )
    return issues
  }
  for (const item of opening) {
    if (item.candidateOpenerDefIds === undefined || item.candidateOpenerDefIds.length === 0) {
      issues.push(`开局轴诊断 ${JSON.stringify(item.axisKind)} 条目缺少 candidateOpenerDefIds（候选首发角色 defId 清单）`)
    }
    if (item.expectedOpeningLedger === undefined || item.expectedOpeningLedger.trim() === "") {
      issues.push("开局轴诊断条目缺少 expectedOpeningLedger（换首发后 R1–R2 的骰/充能账预期）")
    }
  }
  return issues
}

// ── ⑥ 跨层契约 / 有效首发 ──────────────────────────────────────────────────

export interface CrossLayerContractInput {
  /** 已定稿的 General（Single 只能特化它，不能另起开场） */
  readonly general: unknown
  /** 本层 Single（待定稿） */
  readonly single: unknown
  readonly singleLabel: string
}

/**
 * 跨层契约**不在这里实现**：判据只此一份 = `rule-chain.ts` 的 `portfolioCrossLayerIssues`
 * （reflect 的 V3 反馈通道与 author 的 V3 闸用的都是它）。本模块只做**取用**：
 * 用已定稿的 General 调同一个函数，把 `layerLabel + path + message` 拍平成字符串。
 *
 * 该函数的契约（详见 rule-chain.ts 的签名注释）与旧臂"无跨层约束"的差别正是 V3 要点：
 * - `single-first-move-unconditional`：换首发的 `when` 缺失/为空 ⇒ 无条件改写首发（不允许）；
 * - `single-first-move-without-basis`：`reason` 里**含** `counterfactual:` 标记即可
 *   （是 contains，不是 startsWith）；
 * - `single-first-move-without-comparison`：`reason` 未点名 General 首发的任一 characterDefId；
 * - `single-first-move-duplicates-general`：与 General 某条 `(characterDefId, when)` 完全相同
 *   ⇒ 重复声明同样被拒（留空继承即可）；
 * - `single-insert-before-unresolved`：`insertBefore` 语法坏或指向 General 不存在的
 *   intent/phase ⇒ 该规则会被合并链**静默丢弃**；
 * - `single-unanchored-preempts-general-intent`：V3 链序已改，本函数在
 *   `evolutionV3: true` 下不报（这正是 V3 与旧臂的差别，不该由调用方另写一套判断）。
 */
export function v3CrossLayerIssues(
  general: unknown,
  single: unknown,
  singleLabel: string,
  opts?: { singleMode?: "overlay" | "independent"; allowSingleDefaultOpener?: boolean },
): string[] {
  return portfolioCrossLayerIssues(
    {
      general: general as never,
      singles: [{ label: singleLabel.replace(/^single:/, ""), plan: single as never, ...(opts?.singleMode !== undefined ? { mode: opts.singleMode } : {}) }],
    },
    { evolutionV3: true, ...(opts?.allowSingleDefaultOpener !== undefined ? { allowSingleDefaultOpener: opts.allowSingleDefaultOpener } : {}) },
  ).map((issue) => `${issue.layerLabel} ${issue.path} [${issue.code}]: ${issue.message}`)
}

// ── ⑦ 证据面：统一 loader 的消费口径（不自建装配/渲染）─────────────────────

/**
 * 把 `loadV3EvolutionEvidence` 的结果送进提示词前的最后一道闸：
 *
 * - `errors` 非空 ⇒ **fail closed**（抛错，绝不"缺数据给空报告"）；
 * - `suppliedReportCheck` 给了且 `ok=false` ⇒ **fail closed**（外传报告与重算不等，说明它来自
 *   别的批次/别的池，不能采用其自报数值）；
 * - 返回可直接拼进 user 消息的段（loader 已渲染，rewrite 不重写数字）。
 */
export function acceptV3EvolutionEvidence(loaded: LoadV3EvolutionEvidenceResult): {
  promptSection: string
  metricSetId: string
  poolId: string | null
  recordsCount: number
  slicesCount: number
  reportCheck: { ok: boolean; diffs: readonly string[] } | null
  warnings: readonly string[]
} {
  if (loaded.errors.length > 0) {
    throw new Error(
      `V3 证据装载失败（fail closed）：\n${loaded.errors.map((e) => `  - ${e}`).join("\n")}`,
    )
  }
  if (loaded.suppliedReportCheck !== null && !loaded.suppliedReportCheck.ok) {
    const diffs = loaded.suppliedReportCheck.diffs.slice(0, 20)
    throw new Error(
      `--metric-report 与重算记录不一致（${loaded.suppliedReportCheck.diffs.length} 处，前 ${diffs.length} 处）：\n`
        + diffs.map((d) => `  - ${d}`).join("\n"),
    )
  }
  return {
    promptSection: loaded.promptSection,
    metricSetId: loaded.metricSetId,
    poolId: loaded.poolId,
    recordsCount: loaded.records.length,
    slicesCount: loaded.slices.length,
    reportCheck: loaded.suppliedReportCheck,
    warnings: loaded.warnings,
  }
}

/** `--metric-ids` 解析（逗号分隔；去空、去重、保序；空串 ⇒ 空数组） */
export function parseMetricIds(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const ids: string[] = []
  for (const part of raw.split(",")) {
    const id = part.trim()
    if (id.length === 0) continue
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

// ── ⑧ 端到端定稿判据（V3 的 check 回调用它，一处收口）──────────────────────

export interface V3FinalizeGateInput {
  readonly candidate: NativeV2FinalizeResult
  readonly validCtx: PlanValidationContext
  readonly general?: unknown
  readonly singleLabel?: string
  readonly singleMode?: "overlay" | "independent"
  readonly allowSingleDefaultOpener?: boolean
}

/**
 * V3 定稿闸：原生 V2 形态 + `validateGamePlan`（V3 选项）+ 跨层契约（单层时）。
 * 返回问题清单；空 = 通过。校验选项与 reflect 的 V3 路径同源
 * （`intentsRequireV2` / `strictV2IntentGuards`），但**不开** `optionSequences`（V3 无 script）。
 */
export function auditV3FinalizedPlan(input: V3FinalizeGateInput): string[] {
  const issues = auditNativeV2Shape(input.candidate.plan)
  const validation = validateGamePlan(input.candidate.plan, input.validCtx, {
    sequenceFields: true,
    optionSequences: false,
    intentsRequireV2: true,
    strictV2IntentGuards: true,
  })
  if (!validation.ok) {
    issues.push(...validation.issues.map((i) => `${i.path}: ${i.message}`))
  }
  if (input.general !== undefined && input.singleLabel !== undefined) {
    // 判据同源：portfolioCrossLayerIssues（不重新发明）
    issues.push(...v3CrossLayerIssues(input.general, input.candidate.plan, input.singleLabel, {
      ...(input.singleMode !== undefined ? { singleMode: input.singleMode } : {}),
      ...(input.allowSingleDefaultOpener !== undefined ? { allowSingleDefaultOpener: input.allowSingleDefaultOpener } : {}),
    }))
  }
  return issues
}

/** 便于编排层拼临时目录里的相对路径（与 `--out` 内的相对布局一致） */
export function v3ArtifactPath(root: string, name: string): string {
  return `${root}/${name}`
}

/** 保证父目录存在（临时目录内的子目录） */
export function parentDirOf(path: string): string {
  return dirname(path)
}

// ── ⑨ stage 收尾前的整树身份校验（2026-12-05 接线缺陷批）────────────────────

/**
 * **可采纳产物发布前**的整树身份校验（纯函数）。
 *
 * 三件事必须同时成立，否则 orchestrator 会装载一棵"混了别的臂/别的父/别的版本"的树：
 * 1. **全部层都是原生 V2**（`version === "GamePlanV2"`）——V3 的产物不允许某一层退回 V1；
 * 2. **同一副牌、同一 gameVersion**（所有层的 `context.deckCode` / `context.gameVersion`
 *    与期望值一致）——跨层契约的前提是"Single 只能特化同一副牌的 General"；
 * 3. **父链指向本次输入**（每层 `parentPlanId` ∈ {该层 base planId, base 自己的 parentPlanId}）——避免把上一代
 *    的产物当成这一代发布，导致 lineage 断代。
 */
export function auditV3PortfolioAssembly(input: {
  readonly general: unknown
  readonly singles: readonly { label: string; plan: unknown }[]
  readonly expectedDeckCode: string
  readonly expectedGameVersion: string | undefined
  /**
   * 各层的**可接受父 planId 集合**（`general` / `single:<label>`）；缺省不校验父链。
   *
   * 为什么是集合：`applyReflectLineage` 在"本代内容与上一代逐内容相同"时不写
   * `parentPlanId = 上代`（那会变成自指），而是**继承上代自己的 parentPlanId**。所以合法
   * 父只有两个：该层 base 的 planId，或 base 自己的 parentPlanId（零内容修订）。
   */
  readonly acceptableParentsByLayer?: Readonly<Record<string, readonly (string | null)[]>>
}): string[] {
  const issues: string[] = []
  const layers: Array<{ layer: string; plan: unknown }> = [
    { layer: "general", plan: input.general },
    ...input.singles.map((single) => ({ layer: `single:${single.label}`, plan: single.plan })),
  ]
  for (const { layer, plan } of layers) {
    const version = planVersionOf(plan)
    if (version !== "GamePlanV2") {
      issues.push(`${layer}: 发布前必须是原生 GamePlanV2（收到 ${JSON.stringify(version)}）`)
    }
    const context = (plan as { context?: Record<string, unknown> } | null)?.context
    const deckCode = context?.deckCode
    if (deckCode !== input.expectedDeckCode) {
      issues.push(`${layer}: context.deckCode=${String(deckCode)} 与本次输入 ${input.expectedDeckCode} 不一致`)
    }
    const gameVersion = context?.gameVersion
    if (input.expectedGameVersion !== undefined && gameVersion !== input.expectedGameVersion) {
      issues.push(`${layer}: context.gameVersion=${String(gameVersion)} 与本次输入 ${input.expectedGameVersion} 不一致`)
    } else if (input.expectedGameVersion === undefined && gameVersion !== undefined) {
      // 输入未钉版本时不强制，但要求各层一致（下面统一比对）
    }
    const acceptableParents = input.acceptableParentsByLayer?.[layer]
    if (acceptableParents !== undefined) {
      const parentPlanId = (plan as { parentPlanId?: unknown } | null)?.parentPlanId
      const normalized = typeof parentPlanId === "string" ? parentPlanId : null
      if (!acceptableParents.includes(normalized)) {
        issues.push(
          `${layer}: parentPlanId=${String(parentPlanId)} 未指向本次输入的父`
            + `（可接受：${acceptableParents.map((value) => String(value)).join(" / ")}）`,
        )
      }
    }
  }
  // 各层 gameVersion 必须一致（跨层契约的前提；即使输入未钉版本）
  const versions = new Set(
    layers
      .map(({ plan }) => (plan as { context?: { gameVersion?: unknown } } | null)?.context?.gameVersion)
      .filter((value): value is string => typeof value === "string"),
  )
  if (versions.size > 1) {
    issues.push(`各层 context.gameVersion 不一致（${[...versions].join(", ")}）：跨层契约要求同一版本`)
  }
  return issues
}

/**
 * **run dirs 必须属于当前父 portfolio**（"不接受别的 arm 的 E"，2026-12-05）。
 *
 * 判据来源 = 每局 `plan_trace[.side1].json` 的**顶层** `portfolioId`（`PlanTraceFile` 的字段
 * 就在顶层；批跑写入的是当时代次 portfolio 的 `computePortfolioId`）。
 *
 * 纪律：
 * - **逐局全量核对，不抽样**：给了 `perGameByRunDir`（summary 的 `perGame` 行）就按行逐局读；
 *   没给就枚举**全部** `game-*` 目录。任何一局指向别的 portfolio ⇒ 整批拒绝；
 * - trace 缺 `portfolioId` / 读不到 / 目录里没有对局 ⇒ **fail closed**（宁可拒绝，也不
 *   "没看到就当对"）；
 * - 文件名口径与 `extractDecisionEvidence` 等既有读者**同一套**（`side===0` ⇒
 *   `plan_trace.json`，`side===1` ⇒ `plan_trace.side1.json`）——`side` 选的是**哪份归档计划**，
 *   不是座位（座位见 `trace.side`，交替先手时逐局摆动，不参与本判据）。
 */
export async function auditV3RunDirParentIdentity(input: {
  readonly runDirs: readonly string[]
  readonly side: 0 | 1
  readonly expectedPortfolioId: string
  /** 各 run dir 的 `summary.perGame` 行（给出时按行全量核对，`row.gameDir` 定位局目录） */
  readonly perGameByRunDir?: Readonly<Record<string, readonly unknown[]>>
  readonly readdirFn?: (path: string) => Promise<string[]>
  readonly readText?: (path: string) => Promise<string | null>
}): Promise<string[]> {
  const readdirFn = input.readdirFn ?? (async (path: string) => readdir(path))
  const readText = input.readText ?? (async (path: string) => {
    try {
      return await readFile(path, "utf-8")
    } catch {
      return null
    }
  })
  const traceName = input.side === 0 ? "plan_trace.json" : "plan_trace.side1.json"
  const issues: string[] = []
  for (const dir of input.runDirs) {
    const rows = input.perGameByRunDir?.[dir]
    let gameDirs: string[]
    if (rows !== undefined) {
      gameDirs = rows
        .map((row) => (row !== null && typeof row === "object" ? (row as { gameDir?: unknown }).gameDir : undefined))
        .filter((name): name is string => typeof name === "string" && name.length > 0)
      if (gameDirs.length !== rows.length) {
        issues.push(`${dir}: summary.perGame 有 ${rows.length - gameDirs.length} 行缺 gameDir，无法逐局核对归属`)
      }
    } else {
      try {
        gameDirs = (await readdirFn(dir)).filter((name) => name.startsWith("game-")).sort()
      } catch {
        issues.push(`${dir}: 无法列出 game-* 目录（run dir 不可读）`)
        continue
      }
    }
    if (gameDirs.length === 0) {
      issues.push(`${dir}: 没有任何对局目录——无法核对这批证据属于哪个 portfolio（不接受未登记归属的产物）`)
      continue
    }
    for (const gameDir of gameDirs) {
      const raw = await readText(join(dir, gameDir, traceName))
      if (raw === null) {
        issues.push(`${dir}/${gameDir}: 缺 ${traceName}（无法核对 portfolioId，fail closed）`)
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw) as unknown
      } catch {
        issues.push(`${dir}/${gameDir}: ${traceName} 不是合法 JSON，无法核对 portfolioId`)
        continue
      }
      // `PlanTraceFile.portfolioId` 在**顶层**（不在 trace 子对象里）
      const portfolioId = parsed !== null && typeof parsed === "object"
        ? (parsed as { portfolioId?: unknown }).portfolioId
        : undefined
      if (typeof portfolioId !== "string" || portfolioId.length === 0) {
        issues.push(
          `${dir}/${gameDir}: trace 缺顶层 portfolioId——V3 不接受无法核对"属于当前父 portfolio"的 E_r 证据`,
        )
        continue
      }
      if (portfolioId !== input.expectedPortfolioId) {
        issues.push(
          `${dir}/${gameDir}: portfolioId=${portfolioId} 不是本次输入的 ${input.expectedPortfolioId}`
            + "（这批证据来自别的 arm / 上一代，不能当作当代 E_r）",
        )
      }
    }
  }
  return issues
}
