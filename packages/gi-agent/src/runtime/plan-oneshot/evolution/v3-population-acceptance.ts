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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `v3-population-acceptance` — 小种群臂（`v3-me-*`）的**验收判据库**。
 *
 * ## 为什么单独一层
 *
 * 种群算子（crossover / Mutation / ME1 MetaInsight / ME2 insight→rewrite）由实现方负责"产出"；
 * 但**"这次产出能不能算通过"不该由产出方自己判**——尤其这三条：
 *
 * 1. **信息隔离**：算子送进模型的提示词里不得出现评级池（V）、封存池（H）的种子与读数，
 *    也不得出现对手隐藏手牌 / 对手决策树 / 胜率搜索估值；
 * 2. **产物可用**：模型输出必须真的成为一棵能装载、能对局的 `GamePlanV2`（过生产校验器），
 *    而不是"看起来像 JSON"；
 * 3. **样本不足即拒**：选择父代/采纳子代时，配对样本达不到 CRN 下限就**保父或不出线**，
 *    不得用"没测出差异"当"没差异"。
 *
 * 本模块只做这三件事的**判定**（纯函数 + 注入面），不实现任何算子，也不替算子造产物。
 *
 * ## 与 `v3-mock-llm.ts` 的分工
 *
 * 判定层不碰网络；"真 loopback 驱动"由调用方用 `v3-mock-llm.ts` 的假端点承接（见
 * `v3-population-integration.test.ts` 的参考算子）。这样判定库对"算子怎么调模型"零假设。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { SeedPoolsV1 } from "../seed-pools.js"
import { validateGamePlan, type PlanValidationContext } from "../validate.js"
import type { GamePlanV2 } from "../game-plan-v2.js"

// ── ① 信息隔离 ────────────────────────────────────────────────────────────────

/** 一次算子调用送进模型的东西（只取可判定的两个面：提示词正文 + 显式枚举的实体 id） */
export interface PopulationPromptSurface {
  /** 该算子本轮实际发出的全部提示词正文（system + user，按发送顺序） */
  readonly prompts: readonly string[]
  /** 提示词里显式点名过的对手隐藏信息（不该有；有就是泄漏） */
  readonly opponentHiddenHand?: readonly number[]
  /** 提示词里显式点名过的对手决策树 planId / 路径（不该有） */
  readonly opponentPlanRefs?: readonly string[]
}

/** 隔离判定选项 */
export interface LeakageJudgeOptions {
  /** 种子池配置：`rating` / `heldout` 角色的池 id 与 raw seed 一律不得出现在提示词里 */
  readonly seedPools: SeedPoolsV1
  /** 允许出现的池 id（通常只放本轮 E_r 的证据池；缺省 = 只允许 `evidence` 角色的池） */
  readonly allowedPoolIds?: readonly string[]
  /** 额外禁词（例如本代的评级读数、胜率估值字段名） */
  readonly forbiddenTokens?: readonly string[]
}

/** 一条泄漏 */
export interface LeakageFinding {
  readonly kind: "pool-id" | "raw-seed" | "oracle-artifact" | "opponent-hand" | "opponent-plan" | "forbidden-token"
  readonly detail: string
}

/**
 * 判定提示词面是否泄漏受限信息（纯函数、never-throw）。
 *
 * 判据刻意用**可复核的字面量**（池 id、raw seed 十进制串、`plan_eval` 文件名、显式枚举的
 * 手牌/树 id），而不是"语义上像不像"——后者无法在 CI 里稳定判定。
 */
export function judgePopulationLeakage(
  surface: PopulationPromptSurface,
  options: LeakageJudgeOptions,
): LeakageFinding[] {
  const findings: LeakageFinding[] = []
  const allowed = new Set(
    options.allowedPoolIds ?? options.seedPools.pools.filter((pool) => pool.role === "evidence").map((pool) => pool.id),
  )
  const restrictedPools = options.seedPools.pools.filter((pool) => pool.role !== "evidence")
  const text = surface.prompts.join("\n\u0000\n")

  // 评级池 / 封存池的池 id：作为独立 token 出现即泄漏（避免 V1 命中 "V10" 之类的子串误报）
  for (const pool of restrictedPools) {
    if (allowed.has(pool.id)) continue
    const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(pool.id)}([^A-Za-z0-9_]|$)`)
    if (re.test(text)) findings.push({ kind: "pool-id", detail: `${pool.role} 池 id "${pool.id}" 出现在提示词里` })
  }
  // 评级 / 封存池的 raw seed：十进制串出现即泄漏（这些种子只许评级与最终分析用）
  for (const pool of restrictedPools) {
    for (const seed of pool.rawSeeds) {
      const re = new RegExp(`(^|[^0-9])${escapeRegExp(String(seed))}([^0-9]|$)`)
      if (re.test(text)) findings.push({ kind: "raw-seed", detail: `${pool.role} 池 "${pool.id}" 的 raw seed ${seed} 出现在提示词里` })
    }
  }
  // oracle 旁档名（引擎-only 纪律）：出现即等于把评估产物喂进生成
  if (/plan_eval[a-zA-Z0-9._-]*\.json/.test(text)) {
    findings.push({ kind: "oracle-artifact", detail: "提示词里出现 plan_eval* 旁档名（oracle 产物）" })
  }
  for (const id of surface.opponentHiddenHand ?? []) {
    const re = new RegExp(`(^|[^0-9])${escapeRegExp(String(id))}([^0-9]|$)`)
    if (re.test(text)) findings.push({ kind: "opponent-hand", detail: `对手隐藏手牌 id ${id} 出现在提示词里` })
  }
  for (const ref of surface.opponentPlanRefs ?? []) {
    if (ref.length > 0 && text.includes(ref)) {
      findings.push({ kind: "opponent-plan", detail: `对手决策树引用 "${ref}" 出现在提示词里` })
    }
  }
  for (const token of options.forbiddenTokens ?? []) {
    if (token.length > 0 && text.includes(token)) {
      findings.push({ kind: "forbidden-token", detail: `禁用词 "${token}" 出现在提示词里` })
    }
  }
  return findings
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 同一条泄漏按 `kind + detail` 去重后返回（便于断言条数与文案） */
export function dedupeLeakage(findings: readonly LeakageFinding[]): LeakageFinding[] {
  const seen = new Set<string>()
  const out: LeakageFinding[] = []
  for (const finding of findings) {
    const key = `${finding.kind}\u0000${finding.detail}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(finding)
  }
  return out
}

// ── ② 产物可用（真的能装载 / 能对局） ─────────────────────────────────────────

/** 一棵"可用 V2"的判定结果 */
export interface UsableV2Result {
  readonly ok: boolean
  /** 不通过的原因（人读；空数组 = 通过） */
  readonly issues: string[]
}

/**
 * 判定算子产出的计划是否**真的可用**（而不是"看着像 JSON"）。
 *
 * 三层判据，全部复用生产实现：
 * 1. `version === "GamePlanV2"`（V3 只采纳 V2）；
 * 2. 生产校验器 `validateGamePlan` 通过（`ok === true`）；
 * 3. V2 形状必须带**非空** `intents`（`auditNativeV2Shape` 的纪律：`intents: []` 的"V2"
 *    只是换了版本号的 V1，种群算子拿它当结构变异没有意义）。
 *
 * 刻意**不**在这里判 lint / 风格——那是 author/reflect 的反馈通道，不是可用性。
 */
export function judgeUsableV2(plan: unknown, ctx: PlanValidationContext): UsableV2Result {
  const issues: string[] = []
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    return { ok: false, issues: ["产物不是 JSON 对象"] }
  }
  const record = plan as Record<string, unknown>
  if (record.version !== "GamePlanV2") {
    issues.push(`version 必须是 "GamePlanV2"（实为 ${JSON.stringify(record.version)}）`)
  }
  const intents = record.intents
  if (!Array.isArray(intents) || intents.length === 0) {
    issues.push("intents 必须是非空数组（intents: [] 只是换了版本号的 V1，不构成结构变异对象）")
  }
  const validation = validateGamePlan(plan as GamePlanV2, ctx)
  if (!validation.ok) {
    for (const issue of validation.issues) issues.push(`${issue.path}: ${issue.message}`)
  }
  return { ok: issues.length === 0, issues }
}

// ── ③ 样本不足即拒（CRN 下限） ────────────────────────────────────────────────

/** 一次对照的配对读数（只取判定需要的部分） */
export interface PopulationPairSample {
  /** 同 seed + 同座位的配对差分（0.5 记分：1 / 0.5 / 0） */
  readonly diff: number
}

/** 选择/采纳判定选项 */
export interface PopulationSelectionOptions {
  /** 确认阶段（`C`）要求的最小配对数；低于它只能进快筛，不得定序 */
  readonly minConfirmPairs: number
  /** 快筛阶段（`Q`）要求的最小配对数 */
  readonly minScreenPairs?: number
}

export type PopulationSelectionStatus =
  /** 样本达标，可以定序 */
  | "confirmed"
  /** 只有快筛样本：可以进下一阶段，不得定序 */
  | "screen-only"
  /** 样本不足：**必须**保父 / 不出线 */
  | "fail-closed"

export interface PopulationSelectionVerdict {
  readonly status: PopulationSelectionStatus
  readonly pairs: number
  readonly meanDiff: number
  /** 人读一行（进报告；含触发读数） */
  readonly reason: string
}

/**
 * 判定一份配对样本够不够"定序"（纯函数）。
 *
 * 这条判据存在的理由：种群臂每代要排序多个候选，**样本不足时的排序是噪声**，会把
 * "没测出差异"当成"差异为 0"进而按随机顺序选父代。所以：
 * - `pairs < minScreenPairs` ⇒ `fail-closed`（连快筛都不过，这一代不出线）；
 * - `minScreenPairs ≤ pairs < minConfirmPairs` ⇒ `screen-only`（可进下一阶段，不得定序）；
 * - `pairs ≥ minConfirmPairs` ⇒ `confirmed`（`meanDiff` 供实现方定序，本函数不替它排序）。
 */
export function judgePopulationSample(
  samples: readonly PopulationPairSample[],
  options: PopulationSelectionOptions,
): PopulationSelectionVerdict {
  const pairs = samples.length
  const meanDiff = pairs === 0 ? 0 : samples.reduce((sum, sample) => sum + sample.diff, 0) / pairs
  const minScreen = options.minScreenPairs ?? 0
  const minConfirm = options.minConfirmPairs
  if (!Number.isSafeInteger(minConfirm) || minConfirm < 1) {
    throw new Error(`minConfirmPairs 必须是 ≥1 的整数（实为 ${JSON.stringify(minConfirm)}）`)
  }
  if (pairs < minScreen) {
    return {
      status: "fail-closed",
      pairs,
      meanDiff,
      reason: `配对样本 n=${pairs} < 快筛下限 ${minScreen} ⇒ 这一代不出线（保父）`,
    }
  }
  if (pairs < minConfirm) {
    return {
      status: "screen-only",
      pairs,
      meanDiff,
      reason: `配对样本 n=${pairs} < 确认下限 ${minConfirm} ⇒ 只能进快筛，不得据此定序`,
    }
  }
  return {
    status: "confirmed",
    pairs,
    meanDiff,
    reason: `配对样本 n=${pairs} ≥ 确认下限 ${minConfirm} ⇒ 可定序（Δ=${(meanDiff * 100).toFixed(1)}pp）`,
  }
}

// ── ④ fresh 目录纪律（禁止把输入复制成产物冒充算子） ─────────────────────────

/** 一次算子产物的落地检查结果 */
export interface FreshDirAudit {
  readonly ok: boolean
  readonly issues: string[]
}

/**
 * 审计算子是否把**输入**原样复制成**产物**（冒充"算子真的产出"）。
 *
 * 判据：产物目录里若存在与任一输入文件**逐字节相同**的 `plans/*.json`，且没有其他计划文件，
 * 就判为"没有产出"（这是"直接注入最终产物假装测试"的机械检测）。
 *
 * 注意：允许"算子改动了其它字段但计划主体相同"——本判据只在**所有**计划文件都与输入逐字节
 * 相同时报错，因此不会误伤"确实产出了新版本但恰好某层未变"的情形（那种情况另有 `planId` 比较）。
 */
export function auditFreshOutputDirectory(input: {
  readonly outDir: string
  readonly inputFileBytes: readonly string[]
  readonly planGlobDir?: string
}): FreshDirAudit {
  const issues: string[] = []
  const planDir = input.planGlobDir ?? join(input.outDir, "plans")
  if (!existsSync(planDir)) {
    return { ok: false, issues: [`产物目录缺 plans/（${planDir}）：算子没有落任何计划`] }
  }
  const planFiles = readdirSync(planDir).filter((name) => name.endsWith(".json"))
  if (planFiles.length === 0) {
    return { ok: false, issues: [`plans/ 为空（${planDir}）：算子没有落任何计划`] }
  }
  const inputs = new Set(input.inputFileBytes)
  const identical = planFiles.filter((name) => {
    try {
      return inputs.has(readFileSync(join(planDir, name), "utf-8"))
    } catch {
      return false
    }
  })
  if (identical.length === planFiles.length) {
    issues.push(
      `plans/ 下的 ${planFiles.length} 个文件与输入逐字节相同 ⇒ 这份产物是输入复制，不是算子的真实产出`
      + `（禁止用注入最终产物冒充算子）`,
    )
  }
  return { ok: issues.length === 0, issues }
}

// ── ⑤ 候选互异（种群多样性不得是"同一个体复制 N 份"） ─────────────────────────

/** 候选集合的互异判定结果 */
export interface DistinctnessResult {
  readonly ok: boolean
  /** 不同结构签名（= 不同行为）的候选数 */
  readonly distinct: number
  /** 候选总数 */
  readonly total: number
  readonly issues: string[]
}

/**
 * 判定一组成员是否**结构互异**（纯函数）。
 *
 * 为什么必须判：`V3-Me` 的收益前提是"多候选探索"。若 N0 个候选其实是同一棵树（或只差
 * 作者/时间戳），后续 crossover 与父代池排序都在自欺——`computePlanId` 相同即同一行为。
 *
 * 判据：按 `computePlanId` 去重后的数量必须等于候选数。刻意不用"文本是否相同"，
 * 因为 `planId` 本来就是内容寻址的行为指纹。
 */
export function judgeCandidateDistinctness(
  candidates: readonly { readonly planId: string }[],
  minDistinct = 2,
): DistinctnessResult {
  const total = candidates.length
  const distinct = new Set(candidates.map((candidate) => candidate.planId)).size
  const issues: string[] = []
  if (!Number.isSafeInteger(minDistinct) || minDistinct < 1) {
    throw new Error(`minDistinct 必须是 ≥1 的整数（实为 ${JSON.stringify(minDistinct)}）`)
  }
  if (total < minDistinct) {
    issues.push(`候选数 ${total} < 要求 ${minDistinct}：种群规模不足以构成对照`)
  }
  if (distinct < minDistinct) {
    issues.push(`去重后只有 ${distinct} 个互异候选（共 ${total} 个）：多候选探索退化为同一行为的复制`)
  }
  return { ok: issues.length === 0, distinct, total, issues }
}

// ── ⑥ 父来源（子代必须真的来自指定父代） ─────────────────────────────────────

/** 子代 → 父代的可核对凭据 */
export interface ParentProvenanceInput {
  /** 子代计划里声明的来源（`parentPlanId` / `derivedFromPlanId` / `lineage.parentIds` 等，取实际有的） */
  readonly declaredParentIds: readonly string[]
  /** 本次算子**被要求**使用的父代 planId（crossover 为两个，mutation 为一个） */
  readonly expectedParentIds: readonly string[]
  /** 子代自身的 planId（用于判"子代没有实质变化"） */
  readonly childPlanId: string
}

export interface ParentProvenanceResult {
  readonly ok: boolean
  readonly issues: string[]
}

/**
 * 判定子代**确实来自指定父代**，而不是复制了别的树或原样回吐父代（纯函数）。
 *
 * 三条判据：
 * 1. 声明的父代集合必须**非空**（没有来源 = 无法归因）；
 * 2. 声明的父代必须**命中**本次要求的父代（crossover 要求命中指定两个中的至少一个，
 *    因为 `planGraft` 类实现只记一个主父；mutation 要求命中唯一父代）；
 * 3. 子代 `planId` 不得等于任一被要求父代的 `planId`（原样回吐 = 没做变异）。
 *
 * 这条判据的存在理由与 `judgeUsableV2` 不同：可用性管"能不能跑"，父来源管"是不是它做的"。
 * 没有它，算子把父代原样写回也能通过"可用"检查。
 */
export function judgeParentProvenance(input: ParentProvenanceInput): ParentProvenanceResult {
  const issues: string[] = []
  const declared = new Set(input.declaredParentIds.filter((id) => typeof id === "string" && id.length > 0))
  const expected = input.expectedParentIds.filter((id) => typeof id === "string" && id.length > 0)
  if (expected.length === 0) throw new Error("expectedParentIds 不能为空（没有父代就没有杂交/变异的对象）")
  if (declared.size === 0) {
    issues.push("子代没有声明任何父代来源（parentPlanId / derivedFromPlanId 全空）⇒ 无法归因，不接受")
  } else if (![...declared].some((id) => expected.includes(id))) {
    issues.push(
      `子代声明的父代 [${[...declared].join(", ")}] 与本次要求的 [${expected.join(", ")}] 不相交`
      + `⇒ 它来自别的血统，不是这次算子的产物`,
    )
  }
  if (expected.includes(input.childPlanId)) {
    issues.push(`子代 planId=${input.childPlanId} 与其父代相同 ⇒ 原样回吐，没有发生杂交/变异`)
  }
  return { ok: issues.length === 0, issues }
}

// ── ⑦ 调度产物形状（`V3PopArtifact`，与实现方约定的权威形状） ──────────────────

/**
 * 种群算子的产出句柄（**形状判据用，不是生产端口**）。
 *
 * 生产侧的真实类型由实现者导出（`v3-population-operators.ts` / `v3-population-actors.ts`），
 * 本类型只描述判据需要读的字段，避免验收层反向依赖实现模块。
 */
export interface V3PopArtifactShape {
  /** 产物目录（必须存在，且里面有 portfolio 与 plans） */
  readonly dir: string
  /** portfolio manifest 路径（相对或绝对，指向 `portfolio.<tag>.json`） */
  readonly portfolio: string
  /** 语义行为指纹（与 `v3-cycle.ts` 的 `behaviorId` 同口径） */
  readonly behaviorId: string
  /** 该产物的机制标签（crossover / mutation / meta-inject / refresh…） */
  readonly mechanism: string
  /** 可选人读摘要 */
  readonly summary?: string
}

/** 产物形状判定结果 */
export interface PopArtifactShapeResult {
  readonly ok: boolean
  readonly issues: string[]
}

/**
 * 判定算子返回的句柄是否**结构完备**（纯函数、零 IO）。
 *
 * 只查"能不能被下游用"：四个必填字段非空、`behaviorId` 是 64 位 sha256 十六进制
 * （与 `v3BehaviorId` / `acceptV3PortfolioArtifact` 同口径）、`mechanism` 在闭集内。
 *
 * 为什么不查目录存在性：存在性属于副作用检验，放在 `auditFreshOutputDirectory` 与
 * `acceptV3PortfolioArtifact` 两处做（前者管"不是复制输入"，后者管"能被生产装载"）。
 */
export function judgePopArtifactShape(
  artifact: unknown,
  options: { readonly allowedMechanisms?: readonly string[] } = {},
): PopArtifactShapeResult {
  const issues: string[] = []
  if (artifact === null || typeof artifact !== "object" || Array.isArray(artifact)) {
    return { ok: false, issues: ["产物句柄不是对象"] }
  }
  const record = artifact as Partial<V3PopArtifactShape>
  for (const key of ["dir", "portfolio", "behaviorId", "mechanism"] as const) {
    const value = record[key]
    if (typeof value !== "string" || value.trim().length === 0) {
      issues.push(`${key} 必须是非空字符串（实为 ${JSON.stringify(value)}）`)
    }
  }
  if (typeof record.behaviorId === "string" && record.behaviorId.length > 0 && !/^[0-9a-f]{64}$/.test(record.behaviorId)) {
    issues.push(`behaviorId 必须是 64 位小写 sha256 十六进制（实为 ${JSON.stringify(record.behaviorId)}）`)
  }
  const allowed = options.allowedMechanisms
  if (allowed !== undefined && typeof record.mechanism === "string" && !allowed.includes(record.mechanism)) {
    issues.push(`mechanism ${JSON.stringify(record.mechanism)} 不在闭集 [${allowed.join(", ")}] 内`)
  }
  if (record.summary !== undefined && typeof record.summary !== "string") {
    issues.push(`summary 给了就必须是字符串（实为 ${typeof record.summary}）`)
  }
  return { ok: issues.length === 0, issues }
}
