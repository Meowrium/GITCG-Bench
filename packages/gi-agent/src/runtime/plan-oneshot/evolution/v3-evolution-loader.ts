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
 * evolution/v3-evolution-loader —— **两个 CLI 共用的唯一入口**
 * `loadV3EvolutionEvidence({ runDirs, side, round, seedPoolsPath, metricSetPath, metricIds, … })`
 *
 * 设计约束（WP2）：
 *
 * 1. **冻结指标来自配置文件 + id 选择，不由模型生成**：指标集必须来自
 *    `plan-metric-set/1` 文件（`validatePlanMetricSet` 校验），`metricIds` 只做**子集选择**；
 *    选了不存在的 id ⇒ 直接报错（不静默忽略、不自动补全）。
 * 2. **只用 E**：`seedPoolsPath` 指向的 `seed-pools/1` 用于 E-only 越权判据（`seedUse="evidence"`）；
 *    报告/记录里的 `seedPoolTag` 非证据池即拒。V/H 读数没有任何入口能进来。
 * 3. **公开事件条件三态**：`ownKeyCardSeenR1` 只从**R1 真实观察**（该局 R1 边界快照的 runtime）
 *    判定；没有 R1 观察数据 ⇒ `"unknown"`，**绝不**从终局手牌/终局状态反推。
 *    `branchesWalked` 只取 trace 里真实记录的意图转移。
 * 4. **一条函数给两个 CLI**：reflect（`--metric-report` 路径）与 rewrite 都调它，输出
 *    `{ report, records, slices, join, publicEvents, promptSection, … }`，避免两处各写一套装配。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { validatePlanMetricSet } from "../metric-plan.js"
import type { PlanMetricV1 } from "../metric-plan.js"
import type { PlanMetricGameRecord, PlanMetricReportV1 } from "../metric-report.js"
import { validateBoundarySnapshotsFile, type PlanBoundarySnapshotsFile } from "../boundary-snapshots.js"
import { assertSeedPoolsV1, type SeedPoolV1, type SeedPoolsV1 } from "../seed-pools.js"
import type { MetricReportSliceExample } from "../cli/metric-report-section.js"
import { auditV3Evidence, type V3EvidenceGroupInput } from "../cli/v3-evidence-input.js"
import { bridge as v3ConditionalMetrics } from "./v3-conditional-metrics.js"
import {
  MAX_REPORT_DIFFS_REPORTED,
  joinV3Slices,
  produceV3MetricReport,
  readV3MetricEvidence,
  selectV3EvidenceSlices,
  verifyV3MetricReport,
  type V3SliceJoinRow,
} from "./v3-evidence.js"

/**
 * 关键牌 defId 的来源（`LoadV3EvolutionEvidenceResult.keyCardsSource`；纯诊断读数）。
 *
 * 顺序 = 解析优先级：`explicit` > `metric-set` > `audited-plan` > `none`。
 * `none` 是**合法状态**（通用指标集不含关键牌），不是错误。
 */
export type V3KeyCardsSource = "explicit" | "metric-set" | "audited-plan" | "none"

/** defId 规范化（正整数、去重、升序；非法项丢弃——它们不会来自已校验的输入） */
function normalizeDefIds(values: readonly number[]): number[] {
  const out = new Set<number>()
  for (const value of values) {
    if (Number.isSafeInteger(value) && value > 0) out.add(value)
  }
  return [...out].sort((a, b) => a - b)
}

/**
 * 从**受审核的 V2 计划**（`plan.side<N>.json`）提取"可执行关键牌门"的卡牌 defId。
 *
 * ## 什么是"可执行关键牌门"
 *
 * 规则 `then.action_case === "playCard"` 且声明了 `card_def_id` —— 这条规则**会真的
 * 打出该牌**（不是仅仅在 `when` 里提到它）。加上 opening 的换牌 keep/toss 声明
 * （`cardDefId`：计划明确点名要留/要换的牌）。两类都是"计划本身就盯着的牌"，
 * 因而适合当 V3 手牌观察的关键牌。
 *
 * ## 纪律
 *
 * - 只读**审核组目录**里的 `plan.side<N>.json`（与 `runDirs` 同源，不额外开目录）；
 * - 逐局读到的并集去重（同一代的不同组可能用同一份计划，也可能用不同层）；
 * - 文件缺失/解析失败/形状不符 ⇒ 跳过并记 warning，**不**猜、不报错（这条链的语义是
 *   "尽力提取"，取不到就走 `none` 分支）；
 * - **不**读 `opponentDeckCode` 的卡组列表：那是"对手可能有什么"，不是"我方关键牌"。
 */
async function readAuditedPlans(input: {
  groups: readonly string[]
  side: 0 | 1
  readText: (path: string) => Promise<string | null>
  warnings: string[]
}): Promise<unknown[]> {
  const out: unknown[] = []
  const planName = input.side === 0 ? "plan.side0.json" : "plan.side1.json"
  for (const runDir of input.groups) {
    const raw = await input.readText(join(runDir, planName))
    if (raw === null) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      input.warnings.push(`${runDir}/${planName}: JSON 解析失败，跳过计划侧关键牌提取`)
      continue
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue
    out.push(parsed)
  }
  return out
}

/**
 * **纯函数**：关键牌 defId 的解析链（不碰 IO，故可脱离 E 池独立单测）。
 *
 * 优先级（逐级回落，先命中者胜）：
 * 1. `explicitKeyCards` —— 调用方直接给（**不是** CLI 开关：当前没有任何 CLI 透传它，
 *    故不得在文档里宣称"可配置"；保留它只为程序化调用与测试）；
 * 2. `metrics` 自身引用的**己方卡牌**字段（见 `keyCardsOfMetricSet`）——**生产正式路径**；
 * 3. `auditedPlans` 里的**可执行关键牌门**（`playCard` 的 `card_def_id` + opening 换牌声明）
 *    ——**生产正式路径**（受审核的父计划）。
 *
 * 全部为空 ⇒ `{ keyCards: [], source: "none" }`：**这是合法结果**，不是错误。通用
 * `PlanMetricV1` 本来就可以一个卡牌 defId 都不引用（`hand.count` / `turn` /
 * `opp.threat.*`）；此时下游不生成 key-card 事件与手牌切片即可，历史缺数据仍记
 * `unknown`，绝不伪造 `false`。
 */
export function resolveV3KeyCards(input: {
  readonly explicitKeyCards?: readonly number[]
  readonly metrics: readonly PlanMetricV1[]
  readonly auditedPlans?: readonly unknown[]
}): { keyCards: readonly number[]; source: V3KeyCardsSource } {
  if (input.explicitKeyCards !== undefined) {
    const explicit = normalizeDefIds(input.explicitKeyCards)
    if (explicit.length > 0) return { keyCards: explicit, source: "explicit" }
  }
  const fromMetrics = keyCardsOfMetricSet(input.metrics)
  if (fromMetrics.length > 0) return { keyCards: fromMetrics, source: "metric-set" }
  const fromPlan = new Set<number>()
  for (const plan of input.auditedPlans ?? []) collectPlanKeyCardDefIds(plan, fromPlan)
  if (fromPlan.size > 0) {
    return { keyCards: [...fromPlan].sort((a, b) => a - b), source: "audited-plan" }
  }
  return { keyCards: [], source: "none" }
}

/** 扫一份计划（结构视图，不 import game-plan-v2 以免成环）里的可执行关键牌 defId */
function collectPlanKeyCardDefIds(plan: unknown, out: Set<number>): void {
  const takeRules = (rules: unknown): void => {
    if (!Array.isArray(rules)) return
    for (const rawRule of rules) {
      if (typeof rawRule !== "object" || rawRule === null) continue
      const then = (rawRule as { then?: unknown }).then
      if (typeof then !== "object" || then === null) continue
      const spec = then as { action_case?: unknown; card_def_id?: unknown }
      // "可执行" = 这条规则会真的打出这张牌
      if (spec.action_case !== "playCard") continue
      const defId = spec.card_def_id
      if (typeof defId === "number" && Number.isSafeInteger(defId) && defId > 0) out.add(defId)
    }
  }
  const root = plan as {
    rules?: unknown
    phases?: unknown
    intents?: unknown
    opening?: unknown
  }
  takeRules(root.rules)
  if (Array.isArray(root.phases)) {
    for (const phase of root.phases) {
      if (typeof phase === "object" && phase !== null) takeRules((phase as { rules?: unknown }).rules)
    }
  }
  if (Array.isArray(root.intents)) {
    for (const intent of root.intents) {
      if (typeof intent === "object" && intent !== null) takeRules((intent as { rules?: unknown }).rules)
    }
  }
  // opening 的换牌声明：计划明确点名要留 / 要换的牌同样是"关键牌门"
  const opening = root.opening
  if (typeof opening === "object" && opening !== null) {
    const mulligan = (opening as { mulligan?: unknown }).mulligan
    if (Array.isArray(mulligan)) {
      for (const rule of mulligan) {
        if (typeof rule !== "object" || rule === null) continue
        for (const key of ["keep", "toss"] as const) {
          const slot = (rule as Record<string, unknown>)[key]
          if (typeof slot !== "object" || slot === null) continue
          const defId = (slot as { cardDefId?: unknown }).cardDefId
          if (typeof defId === "number" && Number.isSafeInteger(defId) && defId > 0) out.add(defId)
        }
      }
    }
  }
}

/** 一个 `game-*` 的 R1 真实观察（只含边界快照 runtime 里能证明的东西） */
export interface V3R1Observation {
  /** 该局是否有 R1 边界快照（真实观察存在性） */
  hasSnapshot: boolean
  /** runtime 是否带 `cardPlayedThisGame`（缺 ⇒ 该局的「已打出」读数不可用） */
  hasRuntime: boolean
  /** 我方（本侧）在 R1 已打出的牌 defId → 次数（真实公开事件） */
  ownPlayedByDefId: Readonly<Record<string, number>>
  /**
   * R1 **观测是否完整**：起手 + 换牌 + 摸牌 + 手牌变化全量可知才为 true。
   *
   * 真实来源 = 边界快照 `runtime.ownHandObservation.complete`（V3 opt-in 落盘，
   * 判据见 `boundary-snapshots.ts` 的 `PlanBoundaryOwnHandObservation`）。旧产物
   * 没有该键 ⇒ **恒 false**，因而 `seen` 一律 `unknown`（诚实的现状标注，不是兜底）。
   */
  observationComplete: boolean
  /**
   * 观测到的己方手牌 defId 轨迹（`ownHandObservation.seenDefIds`）。
   *
   * 语义随 `observationComplete` 变：
   * - `true` ⇒ **完备**：不在其中即"确实没见过"（可判 `false`）；
   * - `false` ⇒ **下界**：在其中的可判 `true`，不在其中的只能 `unknown`。
   */
  ownHandObservedDefIds: readonly number[]
  /** 观测不完整的原因（完整时为空；无观察时为不可观测原因） */
  observationMissingReasons: readonly string[]
  source: string
}

/** 公开事件条件（三态；`unknown` 绝不等于 false） */
export interface V3PublicEventCondition {
  /**
   * - `own-key-card-played-r1`：R1 公开面**确实打出过**该牌（真实 runtime 计数）——这是
   *   **played 证据**，不能当 `seen` 用；
   * - `own-key-card-seen-r1`：只有在**观测完整**（起手/摸牌/手牌变化全量可知）时才能判
   *   `true`/`false`；观测不完整一律 `unknown`，历史无来源同样 `unknown`；
   * - `branches-walked`：只取 trace 里真实记录的意图转移。
   */
  kind: "own-key-card-played-r1" | "own-key-card-seen-r1" | "branches-walked"
  subject: string
  /** `false` 仅在 `observationComplete === true` 时出现 */
  status: "true" | "false" | "unknown"
  /** 该次判定所依赖的观测是否完整（R1 起手/摸牌/手牌变化全量可知） */
  observationComplete: boolean
  source: string
  reason?: string
}

export interface LoadV3EvolutionEvidenceInput {
  /** 审核过的 E_r 批跑目录；**第一个目录的 basename 用作组标签** */
  readonly runDirs: readonly string[]
  /**
   * **文件侧**（`plan.side<N>.json` / `plan_trace.side<N>.json` / `plan_boundary_snapshots.side<N>.json`
   * 的 `<N>`）。注意：这些文件名是**角色序**，不是座位号——同一组两座要分别读两套文件，
   * 座位由记录里的 `planSide` 给出，两者不可互换。
   */
  readonly side: 0 | 1
  readonly round: number
  /** `seed-pools/1` 配置路径（E-only 判据；缺省 = 不做池越权判据，但仍要求记录不带 V/H 标签） */
  readonly seedPoolsPath?: string
  /** 冻结指标集配置路径（`plan-metric-set/1`）；必填 —— 指标不由模型生成 */
  readonly metricSetPath: string
  /** 按 id 选择子集（缺省 = 全集；未知 id ⇒ 报错） */
  readonly metricIds?: readonly string[]
  /**
   * 公开事件条件要观察的**己方**关键牌 defId（**最高优先级**，逐调用显式给）。
   * 缺省时走三级回落链（见 `loadV3EvolutionEvidence` 的 keyCards 解析）；整链都取不到
   * ⇒ **不报错**，只是不产出 key-card 事件与手牌切片（合法的"无关键牌指标集"）。
   */
  readonly keyCards?: readonly number[]

  readonly model?: string | null
  readonly opponentGeneration?: string | null
  readonly maxSlicesPerSide?: number
  /** 注入文本读取器（测试用）；缺省走 node:fs */
  readonly readText?: (path: string) => Promise<string | null>
  /** 外传报告（可选）：给了就**核对**而非采信（`verifyV3MetricReport`） */
  readonly suppliedReport?: unknown
}

export interface LoadV3EvolutionEvidenceResult {
  readonly report: PlanMetricReportV1
  readonly records: PlanMetricGameRecord[]
  readonly slices: MetricReportSliceExample[]
  readonly join: V3SliceJoinRow[]
  readonly publicEvents: V3PublicEventCondition[]
  readonly promptSection: string
  /** 外传报告的核对结果（未给外部报告 ⇒ `null`）；`ok=false` 时调用方必须 fail closed */
  readonly suppliedReportCheck: { ok: boolean; diffs: string[] } | null
  readonly metricSetId: string
  readonly poolId: string | null
  /** 本次实际采用的关键牌 defId（空数组 = 合法：通用指标集不含关键牌） */
  readonly keyCards: readonly number[]
  /** 关键牌 defId 的来源（诊断用；`none` 不是错误） */
  readonly keyCardsSource: V3KeyCardsSource
  readonly warnings: string[]
  readonly errors: string[]
}

const BOUNDARY_FILE_OF_SIDE = (side: 0 | 1): string =>
  side === 0 ? "plan_boundary_snapshots.json" : "plan_boundary_snapshots.side1.json"

/**
 * 两个 CLI 的唯一装配入口。
 *
 * 失败即 `errors` 非空（调用方 fail closed）；**不存在**「缺数据就静默给空报告」的分支：
 * 指标集缺失/为空、id 不存在、记录绑定失败、外传报告核对不等，全部进 `errors`。
 */
export async function loadV3EvolutionEvidence(
  input: LoadV3EvolutionEvidenceInput,
): Promise<LoadV3EvolutionEvidenceResult> {
  const readText = input.readText ?? defaultReadText
  const warnings: string[] = []
  const errors: string[] = []

  // ── 指标集：配置文件 + id 选择（不由模型生成）────────────────────────────
  const metricSetRaw = await readJsonVia(input.metricSetPath, readText)
  if (metricSetRaw === null) {
    return emptyResult(errors.concat(`指标集配置读取失败：${input.metricSetPath}`), warnings, input.round)
  }
  const metricSetValidation = validatePlanMetricSet(metricSetRaw)
  if (metricSetValidation.issues.length > 0 || metricSetValidation.metricSet === undefined) {
    return emptyResult(
      errors.concat(metricSetValidation.issues.map((issue) => `指标集 ${issue.path}: ${issue.message}`)),
      warnings,
      input.round,
    )
  }
  const allMetrics = metricSetValidation.metricSet.metrics
  const selected = input.metricIds === undefined
    ? allMetrics
    : selectMetricsByIds(allMetrics, input.metricIds, errors)
  if (selected.length === 0 && errors.length === 0) {
    errors.push("指标集为空：V3 不接受空指标集（无指标就没有可核对的读数）")
  }

  // ── keyCards：显式 → 冻结 config → 指标集 → 受审核 V2 计划的可执行关键牌门 ──
  // 解析本身是纯函数（`resolveV3KeyCards`，可脱离 E 池单测）；这里只负责把
  // "受审核计划"这一级的 IO 读出来喂进去。
  const auditedPlans = await readAuditedPlans({
    groups: input.runDirs,
    side: input.side,
    readText,
    warnings,
  })
  const keyCardResolution = resolveV3KeyCards({
    ...(input.keyCards !== undefined ? { explicitKeyCards: input.keyCards } : {}),
    metrics: selected,
    auditedPlans,
  })
  const keyCards = [...keyCardResolution.keyCards]
  const keyCardsSource = keyCardResolution.source
  if (keyCards.length === 0) {
    warnings.push(
      "指标集/配置/受审核计划都没有可提取的己方关键牌 defId ⇒ 本代不产出 key-card 事件与"
        + "手牌切片（这不是错误：通用指标集本来可以不含关键牌；历史缺数据仍记 unknown，不伪造）",
    )
  }

  // ── 种子池（可选）：E-only 判据 ─────────────────────────────────────────
  let seedPools: SeedPoolsV1 | undefined
  if (input.seedPoolsPath !== undefined) {
    const raw = await readJsonVia(input.seedPoolsPath, readText)
    if (raw === null) {
      errors.push(`seed-pools 配置读取失败：${input.seedPoolsPath}`)
    } else {
      try {
        seedPools = assertSeedPoolsV1(raw)
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e))
      }
    }
  }
  const evidencePool = seedPools === undefined ? null : evidencePoolOf(seedPools, input.round)
  if (seedPools !== undefined && evidencePool === null) {
    errors.push(`seed-pools 里没有第 ${input.round} 代的证据池 E_${input.round}`)
  }
  if (errors.length > 0) return emptyResult(errors, warnings, input.round)

  // ── 读取 + join（E-only，复用既有装载器）─────────────────────────────────
  if (!seedPools || !evidencePool) return emptyResult(["V3 metric measurement requires a declared E pool"], warnings, input.round)
  const sources: V3EvidenceGroupInput[] = []
  for (const dir of input.runDirs) {
    const plan = await readJsonVia(join(dir, `plan.side${input.side}.json`), readText) as { planId?: string; version?: string } | null
    const summary = await readJsonVia(join(dir, input.side === 0 ? "summary.json" : "summary.side1.json"), readText) as Record<string, unknown> | null
    if (!summary || !plan) return emptyResult([`missing V3 batch identity: ${dir}`], warnings, input.round)
    sources.push({ label: basenameOf(dir), dir, plan, summary })
  }
  if (new Set(sources.map(s => s.label)).size !== sources.length) return emptyResult(["ambiguous V3 opponent labels"], warnings, input.round)
  const audit = auditV3Evidence({ groups: sources, pool: evidencePool, deriveVersion: seedPools.deriveVersion, frozenAt: seedPools.frozenAt })
  if (!audit.ok || !audit.games) return emptyResult(audit.errors.length ? audit.errors : ["empty evidence batch"], warnings, input.round)
  const groups = audit.groups
  const read = await readV3MetricEvidence({
    groups,
    audited: groups.flatMap(group => group.gameIdentities),
    metrics: selected,
    side: input.side,
    ...(seedPools !== undefined ? { seedPools } : {}),
    model: input.model ?? null,
    opponentGeneration: input.opponentGeneration ?? null,
    readText,
  })
  warnings.push(...read.warnings)
  errors.push(...read.errors)

  const records = read.records
  const report = produceV3MetricReport({
    records,
    metrics: selected,
    round: input.round,
    poolId: evidencePool?.id ?? "unpooled",
  })
  const { slices } = selectV3EvidenceSlices({
    records,
    report,
    ...(input.maxSlicesPerSide !== undefined ? { maxPerSide: input.maxSlicesPerSide } : {}),
  })
  // 变量名**不能**叫 `join`：本文件顶部 `import { join } from "node:path"` 先被上面的
  // 目录/文件读取用到，而函数作用域里的 `const join` 会整段把它 TDZ 遮蔽掉（tsc 的
  // "Block-scoped variable 'join' used before its declaration"）。故逐层连接结果叫 `sliceJoin`，
  // 对外仍以 `join` 字段名返回（结果契约不变）。
  const groupLabelByDir = new Map(groups.map((group) => [normalizeDirPath(group.dir), group.label]))
  const sliceJoin = joinV3Slices({
    records,
    groupLabelByDir,
    intentByGame: read.intentByGame,
  })

  // ── 公开事件条件（三态；unknown 不见得 false）─────────────────────────────
  const observations = await readR1Observations({
    groups: sources.map((source) => ({ dir: source.dir, summary: source.summary })),
    side: input.side,
    readText,
  })
  const publicEvents = derivePublicEvents({
    keyCards,
    observations,
    join: sliceJoin,
    warnings,
  })

  // ── 外传报告核对（不采信自报数值）────────────────────────────────────────
  let suppliedReportCheck: { ok: boolean; diffs: string[] } | null = null
  if (input.suppliedReport !== undefined) {
    const check = verifyV3MetricReport({ supplied: input.suppliedReport, recomputed: report })
    suppliedReportCheck = { ok: check.ok, diffs: check.diffs.slice(0, MAX_REPORT_DIFFS_REPORTED) }
    if (!check.ok) {
      errors.push(
        `外传指标报告与重算结果不一致（${check.diffs.length} 项）：V3 不采用自报数值，`
          + "请用本轮审核 run 重算报告",
      )
    }
  }

  const conditional = v3ConditionalMetrics({ rows: sliceJoin, records, metrics: selected, publicEvents, groupLabelByDir, limits: { maxGroups: 8, maxExtremeSlices: 2, maxCellsPerSlice: 2 } })
  const promptSection = [formatV3MetricPromptSection({ report, slices, publicEvents, round: input.round, poolId: evidencePool.id }), conditional.section].join("\n\n")

  return {
    report,
    records,
    slices,
    join: sliceJoin,
    publicEvents,
    promptSection,
    suppliedReportCheck,
    metricSetId: report.metricSetId,
    poolId: evidencePool?.id ?? null,
    keyCards,
    keyCardsSource,
    warnings,
    errors,
  }
}

/**
 * 从冻结指标集派生己方关键牌 defId（**真实闭式表达式 AST** 的 `field` 节点）。
 *
 * ## 为什么不是 `{kind:"card-def-id"}`
 *
 * 旧实现按 `{kind:"card-def-id"|"cardDefId"}` 匹配。核实结论：**闭式 AST 里没有这个
 * 节点**——`expression/types.ts` 的 `PLAN_EXPR_KINDS` 只有 literal / field / mechanic /
 * legacy-when / intent / intent-is / if / not / and / or / compare / add / multiply /
 * min / max / subtract / divide / mod / negate / reciprocal / abs / clamp / indicator /
 * weighted-sum。因此旧匹配对**任何合法指标**恒为空集，那个分支是死代码；旧测试能过
 * 只是因为它把非法节点直接塞进 `PlanMetricV1` 且绕过了 `validatePlanMetricSet`。
 *
 * ## 真实形态：defId 写在 `field` 路径串里
 *
 * `fields.ts` 的白名单把卡牌 defId 编进字段名。本函数只认**己方手牌/己方打出**语义的
 * 那些形态（"我方是否拥有/打出过这张牌"），并把路径里的数字取出来：
 *
 * | 字段形态 | 语义 | 取数 |
 * | --- | --- | --- |
 * | `hand.hasCard.<id>` / `hand.has.<id>` | 己方手牌持有该牌 | `<id>` |
 * | `hand.attached.<id>` | 己方手牌里有带该附着的牌（附着 id，非卡牌） | **不收** |
 * | `hand.<cardDefId>.attached.<attDefId>` | 己方手牌里**该卡**带某附着 | `cardDefId` |
 * | `hand.countAttached.<attId>` | 带某附着的己方手牌张数（附着 id） | **不收** |
 * | `self.cardPlayedThisTurn.<id>` | 本回合己方打出过该牌 | `<id>` |
 * | `self.cardPlayedThisGame.<id>` | 本局己方打出过该牌 | `<id>` |
 *
 * **刻意不收**：
 * - `opp.*`（对手侧 defId 是"对手的牌"，不是"己方关键牌"）；
 * - `(self|opponent).active.hasStatus.<id>` / `combatStatus.has.<id>` /
 *   `(summons|supports).has.<id>` 一类**状态/召唤/支援实体** id（不是卡牌定义 id）；
 * - `self.canAfford.<skillDefId>.withinTunings.<K>`（技能 defId，不是卡牌）。
 *
 * 口径 = "指标自己引用了哪张**己方卡牌**"，不从名称猜测、不从计划卡组反推。
 * 推导不出就是空集——**空集不是错误**（见 `loadV3EvolutionEvidence` 的 keyCards 链）。
 */
export function keyCardsOfMetricSet(metrics: readonly PlanMetricV1[]): number[] {
  const out = new Set<number>()
  const addIfCardDefId = (raw: string | undefined): void => {
    if (raw === undefined) return
    const value = Number(raw)
    if (Number.isSafeInteger(value) && value > 0) out.add(value)
  }
  const visitField = (field: unknown): void => {
    if (typeof field !== "string") return
    // `hand.hasCard.<id>` / 旧写法 `hand.has.<id>`
    const handHas = /^(?:self\.)?hand\.(?:hasCard|has)\.(\d+)$/.exec(field)
    if (handHas !== null) {
      addIfCardDefId(handHas[1])
      return
    }
    // `hand.<cardDefId>.attached.<attDefId>`：首个数字才是卡牌定义 id
    const handCardAttached = /^hand\.(\d+)\.attached\.\d+$/.exec(field)
    if (handCardAttached !== null) {
      addIfCardDefId(handCardAttached[1])
      return
    }
    // `self.cardPlayedThisTurn.<id>` / `self.cardPlayedThisGame.<id>`
    const ownPlayed = /^self\.cardPlayed(?:ThisTurn|ThisGame)\.(\d+)$/.exec(field)
    if (ownPlayed !== null) addIfCardDefId(ownPlayed[1])
  }
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node !== "object" || node === null) return
    const record = node as Record<string, unknown>
    // 只从**合法 AST 节点**取数：field 节点携带字段名，其余节点的字符串值是
    // 字段名/意图 id/算子，不含卡牌 defId（机械端点 key 也不含）
    if (record.kind === "field") visitField(record.field)
    // 防御：结构视图下（未校验的输入）也扫一遍子节点，不猜形状
    for (const value of Object.values(record)) {
      if (typeof value === "object" && value !== null) walk(value)
    }
  }
  for (const metric of metrics) walk(metric.expression)
  return [...out].sort((a, b) => a - b)
}

/** 按 id 选择指标子集；未知 id 逐个报错（不静默忽略） */
function selectMetricsByIds(
  metrics: readonly PlanMetricV1[],
  ids: readonly string[],
  errors: string[],
): PlanMetricV1[] {
  const byId = new Map(metrics.map((metric) => [metric.id, metric]))
  const out: PlanMetricV1[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) {
      errors.push(`metricIds 有重复 id：${id}`)
      continue
    }
    seen.add(id)
    const metric = byId.get(id)
    if (metric === undefined) {
      errors.push(`metricIds 指定了指标集里不存在的 id：${id}（可用：${[...byId.keys()].slice(0, 8).join(", ")}）`)
      continue
    }
    out.push(metric)
  }
  return out
}

/** 从 summary.perGame 找本局真实座位；找不到或形态非法时不猜座位。 */
function declaredPlanSideOf(summary: Record<string, unknown>, gameDir: string): 0 | 1 | null {
  const rows = summary.perGame
  if (!Array.isArray(rows)) return null
  const matches = rows.filter((row) => typeof row === "object" && row !== null
    && (row as { gameDir?: unknown }).gameDir === gameDir)
  if (matches.length !== 1) return null
  const planSide = (matches[0] as { planSide?: unknown }).planSide
  return planSide === 0 || planSide === 1 ? planSide : null
}

/** 快照里没有 summary 座位时，只允许唯一 R1 候选座位兜底；两个或零个都不可判。 */
function uniqueObservedPlanSideOf(file: PlanBoundarySnapshotsFile): 0 | 1 | null {
  const sides = new Set(file.snapshots.filter((snapshot) => snapshot.round === 1 && snapshot.at === "round-end").map((snapshot) => snapshot.side))
  return sides.size === 1 ? [...sides][0]! : null
}

/** 读每局 R1 边界快照里的真实观察。文件角色 side 与游戏座位 planSide 必须分开。 */
export async function readR1Observations(input: {
  groups: readonly { dir: string; summary: Record<string, unknown> }[]
  side: 0 | 1
  readText: (path: string) => Promise<string | null>
}): Promise<Map<string, V3R1Observation>> {
  const out = new Map<string, V3R1Observation>()
  const boundaryName = BOUNDARY_FILE_OF_SIDE(input.side)
  for (const group of input.groups) {
    const gameDirs = await listGameDirsOf(group.dir)
    for (const gameDir of gameDirs) {
      const raw = await input.readText(join(group.dir, gameDir, boundaryName))
      const key = `${normalizeDirPath(group.dir)}\u0000${gameDir}`
      if (raw === null) {
        out.set(key, emptyObservation("no-boundary-snapshot", false))
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw) as unknown
      } catch {
        out.set(key, emptyObservation("boundary-snapshot-unparsable", false))
        continue
      }
      const validation = validateBoundarySnapshotsFile(parsed)
      if (!validation.ok) {
        out.set(key, emptyObservation("boundary-snapshot-invalid", false))
        continue
      }
      const declared = declaredPlanSideOf(group.summary, gameDir)
      const planSide = declared ?? uniqueObservedPlanSideOf(validation.file)
      if (planSide === null) {
        out.set(key, emptyObservation("ambiguous-r1-planSide(summary missing/invalid and snapshots do not identify one side)", true))
        continue
      }
      out.set(key, observationOf(validation.file, planSide))
    }
  }
  return out
}

/**
 * 从边界 sidecar 里读 R1 的真实观察（**纯函数**，无 IO）。
 *
 * 导出理由：E2E 测试要用真引擎产出的 sidecar 直接验证三态判据，而不必再搭一份
 * 需要声明 E 池的完整装载夹具（装载路径按生产纪律要求 E 池，单测不该为它造池）。
 */
export function observationOf(file: PlanBoundarySnapshotsFile, side: 0 | 1): V3R1Observation {
  const r1 = file.snapshots.find((snapshot) => snapshot.round === 1 && snapshot.at === "round-end" && snapshot.side === side)
  if (r1 === undefined) {
    return emptyObservation("no-r1-round-end-snapshot", false)
  }
  const runtime = r1.runtime
  if (runtime === undefined || runtime.cardPlayedThisGame === undefined) {
    // 有 R1 快照但没 runtime 读数 ⇒ 不可判（不是「没打出」）
    return { ...emptyObservation("r1-snapshot-without-runtime", true), hasSnapshot: true }
  }
  const played = runtime.cardPlayedThisGame as Readonly<Record<string, number>>
  const hand = runtime.ownHandObservation
  if (hand === undefined) {
    // V3 opt-in 未开启（或旧产物）⇒ 没有手牌轨迹，seen 只能 unknown
    return {
      hasSnapshot: true,
      hasRuntime: true,
      ownPlayedByDefId: played,
      observationComplete: false,
      ownHandObservedDefIds: [],
      observationMissingReasons: ["no-own-hand-observation(V3 opt-in not enabled on this run)"],
      source: `r1-round-end-snapshot(sig=${r1.sigHash})`,
    }
  }
  return {
    hasSnapshot: true,
    hasRuntime: true,
    ownPlayedByDefId: played,
    observationComplete: hand.complete,
    ownHandObservedDefIds: [...hand.seenDefIds],
    observationMissingReasons: [...hand.missingReasons],
    source: `r1-round-end-snapshot(sig=${r1.sigHash},hand=${hand.complete ? "complete" : "partial"})`,
  }
}

/** 空观察（无快照 / 无 runtime 的统一形状；`hasRuntime` 由调用侧按需覆盖） */
function emptyObservation(source: string, hasSnapshot: boolean): V3R1Observation {
  return {
    hasSnapshot,
    hasRuntime: false,
    ownPlayedByDefId: {},
    observationComplete: false,
    ownHandObservedDefIds: [],
    observationMissingReasons: [source],
    source,
  }
}

/**
 * 公开事件条件（三态）：
 *
 * - `own-key-card-seen-r1`：R1 快照的真实 runtime 显示该牌**在 R1 已由我方打出** ⇒ `true`；
 *   没有 R1 快照、或快照没有 runtime 读数 ⇒ `unknown`（**不**从终局手牌反推，也**不**把
 *   「没有公开打出」读成 false——公开面看不到 ≠ 没发生）。
 * - `branches-walked`：只取 trace 里真实记录的意图转移（`from → to`）。
 */
/**
 * 三态公开事件条件（**纯函数**，无 IO）。
 *
 * 导出理由同 `observationOf`：让「played / seen 分离」「不完整观测不得判 false」这两条
 * 判据可以在真引擎产物上直接测，而不依赖 E 池。
 */
export function derivePublicEvents(input: {
  keyCards: readonly number[]
  observations: ReadonlyMap<string, V3R1Observation>
  join: readonly V3SliceJoinRow[]
  warnings: string[]
}): V3PublicEventCondition[] {
  const out: V3PublicEventCondition[] = []
  // keyCards 为空 ⇒ **不产出** key-card 事件（也就没有手牌切片）；这是合法状态，
  // 不是静默失效：通用指标集本来可以不含关键牌。
  for (const [key, observation] of [...input.observations.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const [dir, gameDir] = key.split("\u0000") as [string, string]
    const runLabel = basenameOf(dir)
    for (const defId of input.keyCards) {
      const subject = `${runLabel}/${gameDir}:${defId}`
      const played = observation.hasRuntime ? (observation.ownPlayedByDefId[String(defId)] ?? 0) : 0

      // (1) played 证据：独立标签。打出过 ⇒ 确实见过，但**标签仍是 played**——
      //     下游不得把「有 played 记录」当成「观测完整」，也不得把「无 played 记录」当成 false。
      if (played > 0) {
        out.push({
          kind: "own-key-card-played-r1",
          subject,
          status: "true",
          observationComplete: observation.observationComplete,
          source: observation.source,
        })
      }

      // (2) seen：真实手牌轨迹判定，三态且**绝不用 played 顶替**
      if (observation.observationComplete) {
        // 观测完整 ⇒ 「未见」才是可靠 false（false 的唯一入口）
        const seenInObservation = observation.ownHandObservedDefIds.includes(defId)
        out.push({
          kind: "own-key-card-seen-r1",
          subject,
          status: seenInObservation ? "true" : "false",
          observationComplete: true,
          source: observation.source,
        })
        continue
      }
      // 观测不完整 ⇒ 轨迹里**有**该牌可判 true（正证据不受完整性限制），**没有**只能 unknown
      const seenInPartial = observation.ownHandObservedDefIds.includes(defId)
      if (seenInPartial) {
        out.push({
          kind: "own-key-card-seen-r1",
          subject,
          status: "true",
          observationComplete: false,
          source: observation.source,
          reason: "手牌轨迹里真实出现过该牌（正证据；观测不完整只影响「未见」能否判 false）",
        })
        continue
      }
      out.push({
        kind: "own-key-card-seen-r1",
        subject,
        status: "unknown",
        observationComplete: false,
        source: observation.source,
        reason: observation.hasSnapshot
          ? `R1 观测不完整（${observation.observationMissingReasons.join("; ") || "缺起手·换牌·摸牌·手牌变化全量"}）：`
            + "公开面看不到 ≠ 未见过，故不判 false"
          : "该局没有 R1 真实观察（无边界快照）",
      })
    }
  }
  // `branches-walked` = **整局真实走过**的分支（任意层、任意轮）。刻意不用
  // `row.intentTransition`（那是 R1 轮的轮内读数）：分支覆盖不该因为 R1/R2 只展示前
  // 两轮而缩水；反过来 R1/R2 的展示也不去借后面轮。
  const walked = new Set<string>()
  let unitsWithoutIntent = 0
  for (const row of input.join) {
    if (row.intentTransition === null) unitsWithoutIntent += 1
    for (const intentId of row.walkedIntentIds) walked.add(intentId)
  }
  for (const intentId of [...walked].sort()) {
    out.push({
      kind: "branches-walked",
      subject: intentId,
      status: "true",
      // 分支走过的判据是 trace 的完整意图记录（不是抽样）：有记录即完整
      observationComplete: true,
      source: "plan_trace.intent（执行期状态机落盘）",
    })
  }
  if (unitsWithoutIntent > 0) {
    input.warnings.push(
      `${unitsWithoutIntent} 个 game×layer 单元缺意图读数：branches-walked 只覆盖有记录的部分（不补全）`,
    )
  }
  return out
}

/** V3 指标提示词段（两个 CLI 共用同一份渲染，避免两处口径漂移） */
export function formatV3MetricPromptSection(input: {
  report: PlanMetricReportV1
  slices: readonly MetricReportSliceExample[]
  publicEvents: readonly V3PublicEventCondition[]
  round: number
  poolId: string | null
}): string {
  const lines: string[] = []
  lines.push(`# Frozen metrics (E-only; pre-registered metric set, NOT model-generated)`)
  lines.push(
    `pool=${input.poolId ?? "(unpooled)"} r=${input.round} metricSetId=${input.report.metricSetId}`
      + ` phase=${input.report.data.phase} games=${input.report.data.games} records=${input.report.data.records}`,
  )
  lines.push(
    `coverage: measured=${input.report.coverage.measured} unavailable=${input.report.coverage.unavailable}`
      + ` allTransferable=${String(input.report.coverage.allTransferable)}`,
  )
  for (const metric of input.report.metrics) {
    const auc = metric.auc
    const ci = auc.clusterCi
    lines.push(
      `- ${metric.id}: auc=${auc.estimate === null ? "n/a" : auc.estimate.toFixed(3)}`
        + ` ci=${ci === null ? "n/a" : `[${ci.lower.toFixed(3)},${ci.upper.toFixed(3)}]`}`
        + ` measured=${metric.coverage.measured} unavailable=${metric.coverage.unavailable}`,
    )
  }
  if (input.slices.length > 0) {
    lines.push(`Boundary slices (R1-end / R2-action-start):`)
    for (const slice of input.slices) {
      lines.push(
        `- ${slice.metricId}/${slice.bucket}=${slice.value.toFixed(3)}`
          + ` o=${slice.outcome} seed=${slice.rawSeed}/${slice.planSide} ${slice.runDirLabel}/${slice.gameDir}`,
      )
    }
  }
  const played = input.publicEvents.filter((event) => event.kind === "own-key-card-played-r1")
  const seen = input.publicEvents.filter((event) => event.kind === "own-key-card-seen-r1")
  if (played.length > 0 || seen.length > 0) {
    lines.push(`Own key card PLAYED in R1 / SEEN in R1 (played-evidence, NOT proof of "seen"; unknown = incomplete observation, not inferred).`)
    const keyCardUniverse = [...new Set(seen.map((event) => Number(event.subject.slice(event.subject.lastIndexOf(":") + 1))))].sort((a, b) => a - b)
    lines.push(`keyCards=[${keyCardUniverse.join(",")}]; unknown=N means keyCards-seen-false.`)
    const byGame = new Map<string, { played: number[]; true: number[]; false: number[]; unknown: number[] }>()
    const ensure = (game: string) => {
      const existing = byGame.get(game)
      if (existing !== undefined) return existing
      const created = { played: [], true: [], false: [], unknown: [] } as { played: number[]; true: number[]; false: number[]; unknown: number[] }
      byGame.set(game, created)
      return created
    }
    const splitSubject = (subject: string): { game: string; defId: number } => {
      const separator = subject.lastIndexOf(":")
      return { game: subject.slice(0, separator), defId: Number(subject.slice(separator + 1)) }
    }
    for (const event of played) {
      const { game, defId } = splitSubject(event.subject)
      ensure(game).played.push(defId)
    }
    for (const event of seen) {
      const { game, defId } = splitSubject(event.subject)
      ensure(game)[event.status].push(defId)
    }
    for (const [game, statuses] of [...byGame.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const ids = (values: readonly number[]): string => [...new Set(values)].sort((a, b) => a - b).join(",")
      const unknown = statuses.unknown.length > 8 ? String(statuses.unknown.length) : `[${ids(statuses.unknown)}]`
      lines.push(`- ${game}: played=[${ids(statuses.played)}] seen=[${ids(statuses.true)}] false=[${ids(statuses.false)}] unknown=${unknown}`)
    }
    const unknownReasons = new Map<string, number>()
    for (const event of seen.filter((item) => item.status === "unknown")) {
      const reason = event.reason?.includes("无边界快照") ? "no-r1-snapshot"
        : event.reason?.includes("观测不完整") ? "incomplete-r1-observation"
          : "other-unavailable-reason"
      unknownReasons.set(reason, (unknownReasons.get(reason) ?? 0) + 1)
    }
    if (unknownReasons.size > 0) {
      lines.push(`unknownReasons: ${[...unknownReasons.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([reason, count]) => `${reason}=${count}`).join("; ")}`)
    }
  }
  const branches = input.publicEvents.filter((event) => event.kind === "branches-walked")
  if (branches.length > 0) {
    lines.push(`Branches actually walked (from recorded intent transitions): ${branches.map((b) => b.subject).join(", ")}`)
  }
  return lines.join("\n")
}

function evidencePoolOf(config: SeedPoolsV1, round: number): SeedPoolV1 | null {
  return config.pools.find((pool) => pool.role === "evidence" && pool.round === round) ?? null
}

function emptyResult(errors: string[], warnings: string[], round: number): LoadV3EvolutionEvidenceResult {
  // 空报告也由**真实 producer** 生成（手写形状会与 schema 漂移）；错误路径下它只是占位，
  // 调用方看到 errors 非空必须 fail closed。
  const emptyReport = produceV3MetricReport({ records: [], metrics: [], round, poolId: "unpooled" })
  return {
    report: emptyReport,
    records: [],
    slices: [],
    join: [],
    publicEvents: [],
    promptSection: "",
    suppliedReportCheck: null,
    metricSetId: "",
    poolId: null,
    keyCards: [],
    keyCardsSource: "none",
    warnings,
    errors,
  }
}

async function readJsonVia(path: string, readText: (path: string) => Promise<string | null>): Promise<unknown | null> {
  const raw = await readText(path)
  if (raw === null) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

async function defaultReadText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8")
  } catch {
    return null
  }
}

async function listGameDirsOf(runDir: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises")
  try {
    const entries = await readdir(runDir, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory() && entry.name.startsWith("game-")).map((entry) => entry.name).sort()
  } catch {
    return []
  }
}

function basenameOf(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "")
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  return index >= 0 ? trimmed.slice(index + 1) : trimmed
}

function normalizeDirPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}
