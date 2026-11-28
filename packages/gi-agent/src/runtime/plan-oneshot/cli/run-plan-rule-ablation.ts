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
 * plan:rule-ablation — 通用**预注册规则消融** CLI（纯函数在 `../rule-ablation.ts`）。
 *
 * 与 `plan:ablate` 互补：本命令不读 reflect verdicts，也不限定 portfolio；它把预注册
 * 文件里的候选规则逐条从 base 计划里 `remove`（或 `revise` 成冻结的替换形态），在同一批
 * `seedBase/games/alternateFirstPlayer/seatPairs/对手/gameVersion` 上重跑，并按
 * `(seed, planSide)` 配对估计主端点差。
 *
 * 跑任何一局之前（all-or-nothing）：
 * - 身份：base/对手文件 sha256、planId、side、牌表、版本、seedBase、games、座次设置；
 * - 候选：全部 ruleRef 必须恰好命中一条规则；构造出的消融计划必须有**实质内容差异**；
 * - 消融计划：`parentPlanId = base.planId`，`derivedFromPlanId` 省略（直接子代），
 *   `planId = computePlanId(content)`、校验通过。
 * 任何一项不符 ⇒ 0 对局、exit 1。
 *
 * 统计：主端点（winRate 或机制读数）逐配对差 `arm − base`；百分位 bootstrap CI 用
 * **Bonferroni 校正后的 alpha**（分母 = 预注册规则数），另报双侧精确符号检验。报告
 * 明写这是**该干预下**的效果估计，不把 constraint-miss/胜率单独当普遍因果证明。
 *
 * 用法：
 *   pnpm run plan:rule-ablation -- --prereg <prereg.json> --out <dir> [--dry-run] [--concurrency <n>]
 *
 * exit 契约：0 = 报告已落（含全部 not-run / insufficient）；1 = fail-fast（0 对局）。
 * `--dry-run`：只做身份/候选/谱系/校验并落冻结候选与报告，**不跑任何对局**（状态 not-run）。
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import type { GameData, Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import {
  assertOpponentAlignment,
  loadPlanWithValidation,
  runPlanBatch,
  type PlanBatchConfig,
  type PlanBatchSummary,
} from "../batch-runner.js"
import { parseGameVersion } from "../version.js"
import { computePlanId } from "../validate.js"
import { countRuleHitsInTrace } from "./ablate-numeric.js"
import { parsePositiveIntFlag } from "./llm.js"
import {
  RULE_ABLATION_CAVEATS,
  RULE_ABLATION_REPORT_SCHEMA,
  ablationArmIdentityErrorsOf,
  buildAblationVariant,
  correctedAlphaOf,
  endpointReadingOf,
  metricValueOf,
  pairAblationGames,
  parseRuleAblationPrereg,
  renderRuleAblationMarkdown,
  resolveAblationRule,
  summarizeAblationEffect,
  validateRuleAblationIdentity,
  type RuleAblationArmIdentity,
  type RuleAblationEndpointReading,
  type RuleAblationIdentity,
  type RuleAblationPrereg,
  type RuleAblationReport,
  type RuleAblationReportArm,
  type RuleAblationVariant,
} from "../rule-ablation.js"

// ─────────────────────────────────────────────────────────────────────────────
// CLI 参数
// ─────────────────────────────────────────────────────────────────────────────

export interface RuleAblationCliArgs {
  preregFile: string
  outDir: string
  dryRun: boolean
  concurrency: number
}

export const RULE_ABLATION_USAGE = [
  "用法：pnpm run plan:rule-ablation -- --prereg <prereg.json> --out <dir> [--dry-run] [--concurrency <n>]",
  "",
  "说明：通用预注册规则消融。--prereg 冻结 base/对手身份、side、牌表、版本、seedBase、",
  "      games、座次设置、主端点、alpha 与候选规则全集；候选在跑任何一局之前构造并校验。",
  "      主端点 = winRate（0/0.5/1 配对记分）或 mechanism:<coverage|fallbackRate|rounds|ruleHits>；",
  "      多规则按预注册数量做 Bonferroni 校正（分母不因结果或 not-run 缩小）。",
  "      --dry-run：只落冻结候选与 not-run 报告，不跑对局。exit 0=报告已落 / 1=fail-fast（0 局）。",
].join("\n")

export function parseRuleAblationArgs(argv: readonly string[]): RuleAblationCliArgs {
  const args = argv.filter((arg) => arg !== "--")
  let preregFile: string | null = null
  let outDir: string | null = null
  let dryRun = false
  let concurrency = 4
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const next = (): string => {
      const value = args[++i]
      if (value === undefined) throw new Error(`${arg} 需要参数\n${RULE_ABLATION_USAGE}`)
      return value
    }
    if (arg === "--prereg") preregFile = next()
    else if (arg === "--out") outDir = next()
    else if (arg === "--dry-run") dryRun = true
    else if (arg === "--concurrency") concurrency = parsePositiveIntFlag("--concurrency", next(), 4)
    else if (arg.startsWith("--")) throw new Error(`未知参数：${arg}\n${RULE_ABLATION_USAGE}`)
    else throw new Error(`多余的位置参数：${arg}\n${RULE_ABLATION_USAGE}`)
  }
  if (preregFile === null) throw new Error(`必须提供 --prereg <prereg.json>\n${RULE_ABLATION_USAGE}`)
  if (outDir === null) throw new Error(`必须提供 --out <dir>（唯一写入边界）\n${RULE_ABLATION_USAGE}`)
  return { preregFile, outDir, dryRun, concurrency }
}

// ─────────────────────────────────────────────────────────────────────────────
// 可注入依赖（单测用 mock 批跑，不跑真实对局）
// ─────────────────────────────────────────────────────────────────────────────

export interface RuleAblationDeps {
  loadPlan: (path: string) => Promise<AnyGamePlanV1V2>
  runBatch: (config: PlanBatchConfig, data?: GameData) => Promise<PlanBatchSummary>
  loadData: (version: Version) => GameData
}

const DEFAULT_DEPS: RuleAblationDeps = {
  loadPlan: loadPlanWithValidation,
  runBatch: runPlanBatch,
  loadData: (version) => getData(version),
}

// ─────────────────────────────────────────────────────────────────────────────
// 文件/身份 helpers
// ─────────────────────────────────────────────────────────────────────────────

function sha256OfBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function posixRelative(from: string, to: string): string {
  const rel = relative(from, to)
  return rel.split("\\").join("/")
}

function reportPathOf(outDir: string, path: string): string {
  const rel = posixRelative(outDir, path)
  return rel.startsWith("..") ? path : rel
}

function planJsonOf(plan: AnyGamePlanV1V2): string {
  return `${JSON.stringify(plan, null, 2)}\n`
}

function armDirNameOf(index: number, id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "rule"
  return `arm-${String(index + 1).padStart(2, "0")}-${safe}`
}

interface LoadedPlan {
  plan: AnyGamePlanV1V2
  fileSha256: string
  declaredPlanId: string
  computedPlanId: string
}

async function loadPlanArtifact(path: string, label: string, deps: RuleAblationDeps): Promise<LoadedPlan> {
  const bytes = await readFile(path)
  const plan = await deps.loadPlan(path)
  const declaredPlanId = typeof plan.planId === "string" ? plan.planId : ""
  return {
    plan,
    fileSha256: sha256OfBytes(bytes),
    declaredPlanId,
    computedPlanId: computePlanId(plan),
  }
}

interface PreregLoad {
  prereg: RuleAblationPrereg
  sha256: string
}

async function loadPrereg(path: string): Promise<PreregLoad> {
  const raw = await readFile(path, "utf-8")
  const sha256 = createHash("sha256").update(raw).digest("hex")
  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(raw) as unknown
  } catch (e) {
    throw new Error(`预注册文件不是合法 JSON（${path}）：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
  const parsed = parseRuleAblationPrereg(parsedRaw)
  if (parsed.prereg === null) {
    throw new Error(`预注册文件形态非法（fail-fast，0 局）：\n- ${parsed.errors.join("\n- ")}`)
  }
  return { prereg: parsed.prereg, sha256 }
}

function identityErrorsOf(input: {
  prereg: RuleAblationPrereg
  identity: RuleAblationIdentity
  base: LoadedPlan
  opponent: LoadedPlan | null
  gameVersion: Version
}): string[] {
  const errors: string[] = []
  if (input.base.declaredPlanId !== input.base.computedPlanId) {
    errors.push(`basePlan 声明 planId=${input.base.declaredPlanId || "（缺失）"} ≠ 内容寻址重算 ${input.base.computedPlanId}（计划文件过期）`)
  }
  if (input.opponent !== null && input.opponent.declaredPlanId !== input.opponent.computedPlanId) {
    errors.push(`opponent 声明 planId=${input.opponent.declaredPlanId || "（缺失）"} ≠ 内容寻址重算 ${input.opponent.computedPlanId}（计划文件过期）`)
  }
  errors.push(...validateRuleAblationIdentity(input.prereg, input.identity))
  if (input.opponent !== null && input.opponent.plan.context.deckCode !== input.prereg.opponentDeckCode) {
    errors.push(`opponent 计划 context.deckCode=${input.opponent.plan.context.deckCode} ≠ 预注册 opponentDeckCode=${input.prereg.opponentDeckCode}`)
  }
  if (input.prereg.side === 1 && input.prereg.opponent.type !== "plan") {
    errors.push("side=1 要求 opponent.type=plan（非 plan 对手无法作为固定 side0 计划批跑）")
  }
  for (const [label, plan] of [["base", input.base.plan], ["opponent", input.opponent?.plan]] as const) {
    if (plan === undefined) continue
    const declared = plan.context.gameVersion
    if (declared !== undefined && declared !== input.gameVersion) {
      errors.push(`${label} 计划声明 gameVersion=${declared} ≠ 预注册 ${input.gameVersion}`)
    }
  }
  try {
    if (input.prereg.side === 0) {
      assertOpponentAlignment(input.base.plan, input.prereg.opponentDeckCode)
    } else {
      assertOpponentAlignment(input.opponent!.plan, input.prereg.planDeckCode)
      assertOpponentAlignment(input.base.plan, input.prereg.opponentDeckCode)
    }
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e))
  }
  if (input.prereg.endpoint.kind === "mechanism" && input.prereg.endpoint.metric === "ruleHits" && input.prereg.endpoint.ruleRef !== undefined) {
    const resolved = resolveAblationRule(input.base.plan, input.prereg.endpoint.ruleRef)
    if (!resolved.ok) errors.push(`endpoint.ruleRef: ${resolved.message}`)
  }
  return errors
}

// ─────────────────────────────────────────────────────────────────────────────
// 批跑与逐臂评估
// ─────────────────────────────────────────────────────────────────────────────

interface TestPlanRun {
  summary: PlanBatchSummary | null
  error: string | null
  /** 本批 run 实际使用的固定对手身份（可核对，不推断） */
  opponentKind: "plan" | "baseline" | "random"
  opponentPlanId: string | null
}

async function runTestPlan(input: {
  testPlan: AnyGamePlanV1V2
  opponentPlan: AnyGamePlanV1V2 | null
  prereg: RuleAblationPrereg
  gameVersion: Version
  data: GameData
  runDir: string
  concurrency: number
  deps: RuleAblationDeps
}): Promise<TestPlanRun> {
  const { prereg } = input
  const opponentKind = prereg.opponent.type
  const opponentPlanId = prereg.opponent.type === "plan" ? input.opponentPlan?.planId ?? null : null
  if (prereg.side === 1 && input.opponentPlan === null) {
    return {
      summary: null,
      error: "side=1 需要冻结的 opponent 计划（内部不变量被破坏）",
      opponentKind,
      opponentPlanId,
    }
  }
  const mainPlan = prereg.side === 0 ? input.testPlan : input.opponentPlan!
  const opponent: PlanBatchConfig["opponent"] = prereg.side === 0
    ? prereg.opponent.type === "plan"
      ? { type: "plan", plan: input.opponentPlan! }
      : prereg.opponent.type === "baseline"
        ? { type: "baseline" }
        : { type: "random" }
    : { type: "plan", plan: input.testPlan }
  const config: PlanBatchConfig = {
    plan: mainPlan,
    opponent,
    opponentDeckCode: prereg.side === 0 ? prereg.opponentDeckCode : prereg.planDeckCode,
    games: prereg.games,
    seedBase: prereg.seedBase,
    alternateFirstPlayer: prereg.alternateFirstPlayer,
    ...(prereg.seatPairs === true ? { seatPairs: true as const } : {}),
    gameVersion: input.gameVersion,
    outDir: input.runDir,
    concurrency: input.concurrency,
  }
  try {
    const returned = await input.deps.runBatch(config, input.data)
    if (prereg.side === 0) return { summary: returned, error: null, opponentKind, opponentPlanId }
    const raw = await readFile(join(input.runDir, "summary.side1.json"), "utf-8")
    return { summary: JSON.parse(raw) as PlanBatchSummary, error: null, opponentKind, opponentPlanId }
  } catch (e) {
    return { summary: null, error: e instanceof Error ? e.message : String(e), opponentKind, opponentPlanId }
  }
}

const TRACE_FILE_NAME: Record<0 | 1, string> = {
  0: "plan_trace.json",
  1: "plan_trace.side1.json",
}

async function endpointValueOf(
  runDir: string,
  row: PlanBatchSummary["perGame"][number],
  reading: RuleAblationEndpointReading,
  traceFileName: string,
): Promise<number | null> {
  if (reading.metric !== "ruleHits") return metricValueOf(row, reading.metric)
  if (reading.ruleRef === undefined) return null
  try {
    const raw = await readFile(join(runDir, row.gameDir, traceFileName), "utf-8")
    const trace = JSON.parse(raw) as unknown
    const { hits, entryIdentity } = countRuleHitsInTrace(trace, reading.ruleRef)
    return entryIdentity ? hits : null
  } catch {
    return null
  }
}

function baseArmReportOf(input: {
  variant: RuleAblationVariant
  prereg: RuleAblationPrereg
  adjustedAlpha: number
}): RuleAblationReportArm {
  const reading = endpointReadingOf(input.prereg.endpoint, input.variant.candidate.ruleRef)
  return {
    id: input.variant.candidate.id,
    ruleRef: input.variant.candidate.ruleRef,
    op: input.variant.candidate.op,
    claim: input.variant.candidate.claim ?? null,
    status: "not-run",
    reason: "dry-run：候选已冻结，未运行任何对局",
    variant: {
      planId: input.variant.planId,
      parentPlanId: input.variant.parentPlanId,
      derivedFromPlanId: input.variant.derivedFromPlanId,
      diffSummary: input.variant.diffSummary,
      substantiveDiff: input.variant.substantiveDiff,
      diffBreakdown: input.variant.diffBreakdown,
    },
    endpoint: {
      kind: input.prereg.endpoint.kind,
      metric: reading.metric,
      unit: reading.unit,
      ruleRef: reading.ruleRef ?? null,
    },
    games: { base: 0, arm: 0, paired: 0, skipped: 0, duplicates: 0 },
    integrity: { deriveVersion: null, comparable: false },
    effect: null,
    decision: {
      alpha: input.prereg.alpha,
      adjustedAlpha: input.adjustedAlpha,
      ciLevel: null,
      significant: false,
      direction: "not-run",
    },
  }
}

async function evaluateArm(input: {
  variant: RuleAblationVariant
  prereg: RuleAblationPrereg
  adjustedAlpha: number
  baseSummary: PlanBatchSummary
  baseRunDir: string
  armRun: TestPlanRun
  armRunDir: string
}): Promise<RuleAblationReportArm> {
  const reading = endpointReadingOf(input.prereg.endpoint, input.variant.candidate.ruleRef)
  const variantReport = {
    id: input.variant.candidate.id,
    ruleRef: input.variant.candidate.ruleRef,
    op: input.variant.candidate.op,
    claim: input.variant.candidate.claim ?? null,
    variant: {
      planId: input.variant.planId,
      parentPlanId: input.variant.parentPlanId,
      derivedFromPlanId: input.variant.derivedFromPlanId,
      diffSummary: input.variant.diffSummary,
      substantiveDiff: input.variant.substantiveDiff,
      diffBreakdown: input.variant.diffBreakdown,
    },
    endpoint: {
      kind: input.prereg.endpoint.kind,
      metric: reading.metric,
      unit: reading.unit,
      ruleRef: reading.ruleRef ?? null,
    },
    integrity: {
      deriveVersion: input.armRun.summary?.deriveVersion ?? null,
      comparable: false,
    },
    decision: {
      alpha: input.prereg.alpha,
      adjustedAlpha: input.adjustedAlpha,
      ciLevel: null as number | null,
      significant: false,
      direction: "not-run" as const,
    },
  }
  const baseRows = input.baseSummary.perGame ?? []
  const armRows = input.armRun.summary?.perGame ?? []
  if (input.armRun.error !== null) {
    return {
      ...variantReport,
      status: "not-run",
      reason: `臂批跑失败：${input.armRun.error}`,
      games: { base: baseRows.length, arm: 0, paired: 0, skipped: 0, duplicates: 0 },
      effect: null,
      error: input.armRun.error,
    }
  }
  if (baseRows.length === 0 || armRows.length === 0) {
    return {
      ...variantReport,
      status: "not-run",
      reason: `缺逐局 perGame（base=${baseRows.length} / arm=${armRows.length}）；不推断、不补 0`,
      games: { base: baseRows.length, arm: armRows.length, paired: 0, skipped: 0, duplicates: 0 },
      effect: null,
    }
  }
  const armSummary = input.armRun.summary!
  const coordinateMismatches: string[] = []
  if (armSummary.seedBase !== input.baseSummary.seedBase) {
    coordinateMismatches.push(`seedBase base=${input.baseSummary.seedBase} / arm=${armSummary.seedBase}`)
  }
  if (armSummary.games !== input.baseSummary.games) {
    coordinateMismatches.push(`games base=${input.baseSummary.games} / arm=${armSummary.games}`)
  }
  if (armSummary.gameVersion !== undefined && input.baseSummary.gameVersion !== undefined
    && armSummary.gameVersion !== input.baseSummary.gameVersion) {
    coordinateMismatches.push(`gameVersion base=${input.baseSummary.gameVersion} / arm=${armSummary.gameVersion}`)
  }
  const armAlternate = armSummary.alternateFirstPlayer === true
  const baseAlternate = input.baseSummary.alternateFirstPlayer === true
  if (armAlternate !== baseAlternate) {
    coordinateMismatches.push(`alternateFirstPlayer base=${baseAlternate} / arm=${armAlternate}`)
  }
  if (coordinateMismatches.length > 0) {
    return {
      ...variantReport,
      status: "not-run",
      reason: `臂与基线的 run 坐标不一致（不是同一配对阶梯）：${coordinateMismatches.join("; ")}`,
      games: { base: baseRows.length, arm: armRows.length, paired: 0, skipped: 0, duplicates: 0 },
      effect: null,
    }
  }
  const expectedArmIdentity: RuleAblationArmIdentity = {
    planId: input.variant.planId,
    seatPairs: input.prereg.seatPairs === true,
    opponentKind: input.prereg.opponent.type,
    opponentPlanId: input.prereg.opponent.type === "plan" ? input.prereg.opponent.planId : null,
  }
  const actualArmIdentity: RuleAblationArmIdentity = {
    planId: typeof armSummary.planId === "string" ? armSummary.planId : null,
    seatPairs: armSummary.seatPairs === true,
    opponentKind: input.armRun.opponentKind,
    opponentPlanId: input.armRun.opponentPlanId,
  }
  const armIdentityErrors = ablationArmIdentityErrorsOf(expectedArmIdentity, actualArmIdentity)
  if (armIdentityErrors.length > 0) {
    return {
      ...variantReport,
      status: "not-run",
      reason: `臂身份与预注册/变体不一致（不是同一配对阶梯）：${armIdentityErrors.join("; ")}`,
      games: { base: baseRows.length, arm: armRows.length, paired: 0, skipped: 0, duplicates: 0 },
      effect: null,
    }
  }
  const pairing = pairAblationGames(baseRows, armRows)
  if (pairing.duplicateKeys.length > 0) {
    return {
      ...variantReport,
      status: "insufficient",
      reason: `逐局行出现重复 (seed, planSide)：${pairing.duplicateKeys.slice(0, 5).join(", ")}；配对不可定义`,
      games: { base: baseRows.length, arm: armRows.length, paired: 0, skipped: pairing.skipped, duplicates: pairing.duplicateKeys.length },
      effect: null,
    }
  }
  if (pairing.pairs.length === 0) {
    return {
      ...variantReport,
      status: "insufficient",
      reason: `同 (seed, planSide) 配对局为 0（base=${baseRows.length} / arm=${armRows.length}）；两份 run 的 seed/座次不是同一阶梯`,
      games: { base: baseRows.length, arm: armRows.length, paired: 0, skipped: pairing.skipped, duplicates: 0 },
      effect: null,
    }
  }
  const evaluated: Array<{ seed: number; planSide: 0 | 1; diff: number }> = []
  let missingEndpointPairs = 0
  for (const pair of pairing.pairs) {
    const baseValue = await endpointValueOf(input.baseRunDir, pair.base, reading, TRACE_FILE_NAME[input.prereg.side])
    const armValue = await endpointValueOf(input.armRunDir, pair.arm, reading, TRACE_FILE_NAME[input.prereg.side])
    if (baseValue === null || armValue === null) {
      missingEndpointPairs++
      continue
    }
    evaluated.push({ seed: pair.seed, planSide: pair.planSide, diff: armValue - baseValue })
  }
  const skipped = pairing.skipped + missingEndpointPairs
  const diffs = evaluated.map((entry) => entry.diff)
  if (diffs.length === 0) {
    return {
      ...variantReport,
      status: "insufficient",
      reason: `所有配对局的端点读数都缺失（配对 ${pairing.pairs.length} 局；trace 缺失/无逐条目规则身份/字段不存在）`,
      games: { base: baseRows.length, arm: armRows.length, paired: 0, skipped, duplicates: 0 },
      effect: null,
    }
  }
  // seatPairs：同 seed 两侧共享开局随机性，不是独立样本 ⇒ 按 seed 聚簇重采样/符号检验。
  const bySeed = new Map<number, number[]>()
  for (const entry of evaluated) {
    const bucket = bySeed.get(entry.seed) ?? []
    bucket.push(entry.diff)
    bySeed.set(entry.seed, bucket)
  }
  const clusters = [...bySeed.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, values]) => values)
  const useClusters = input.prereg.seatPairs === true
  const effect = summarizeAblationEffect(diffs, input.adjustedAlpha, useClusters ? { clusters } : {})
  const armDeriveVersion = armSummary.deriveVersion ?? null
  const baseDeriveVersion = input.baseSummary.deriveVersion ?? null
  const comparable = armDeriveVersion !== null && baseDeriveVersion !== null && armDeriveVersion === baseDeriveVersion
  const zeroInformation = effect.ties === effect.sign.n
  const status = effect.n < 2 || effect.clusters < 2 || zeroInformation ? "insufficient" : "estimated"
  const unitNote = effect.resamplingUnit === "seed-cluster"
    ? `seed 簇=${effect.clusters}（bootstrap 按 seed 重采样；符号检验按 seed 聚合）`
    : `独立 (seed, planSide) 对=${effect.n}`
  const reason = status === "insufficient"
    ? effect.n < 2 || effect.clusters < 2
      ? `有效配对 n=${effect.n}（簇=${effect.clusters}）< 2；bootstrap 区间不成立，不给点估计`
      : `有效配对 n=${effect.n} 的逐簇符号全为 0（零信息）；不能读成“无效果”`
    : `配对 n=${effect.n}（${unitNote}，skipped=${skipped}）；均值 Δ=${effect.meanDiff.toFixed(4)}；`
      + `CI=[${effect.ci === null ? "n/a" : `${effect.ci.lower.toFixed(4)}, ${effect.ci.upper.toFixed(4)}`}]；`
      + `符号检验双侧 p=${effect.sign.pValueTwoSided.toFixed(4)}（校正 α=${input.adjustedAlpha.toFixed(6)}）`
  return {
    ...variantReport,
    status,
    reason,
    games: {
      base: baseRows.length,
      arm: armRows.length,
      paired: effect.n,
      skipped,
      duplicates: 0,
    },
    integrity: { deriveVersion: armDeriveVersion, comparable },
    effect,
    decision: {
      alpha: input.prereg.alpha,
      adjustedAlpha: input.adjustedAlpha,
      ciLevel: effect.ci?.level ?? null,
      significant: effect.significant,
      direction: effect.direction,
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────

export interface RuleAblationRunResult {
  report: RuleAblationReport
  jsonPath: string
  markdownPath: string
  frozenCandidatesPath: string
}

export async function runRuleAblation(
  args: RuleAblationCliArgs,
  deps: RuleAblationDeps = DEFAULT_DEPS,
): Promise<RuleAblationRunResult> {
  const outDir = resolve(args.outDir)
  const preregPath = resolve(args.preregFile)
  const preregLoad = await loadPrereg(preregPath)
  const prereg = preregLoad.prereg

  let gameVersion: Version
  try {
    const parsed = parseGameVersion(prereg.gameVersion)
    if (parsed === undefined) throw new Error("gameVersion 不能为空")
    gameVersion = parsed
  } catch (e) {
    throw new Error(`预注册 gameVersion 非法（fail-fast）：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }

  const basePath = resolve(prereg.basePlan.file)
  const base = await loadPlanArtifact(basePath, "basePlan", deps)
  let opponent: LoadedPlan | null = null
  let opponentPath: string | null = null
  if (prereg.opponent.type === "plan") {
    opponentPath = resolve(prereg.opponent.file)
    opponent = await loadPlanArtifact(opponentPath, "opponent", deps)
  }

  const identity: RuleAblationIdentity = {
    basePlanId: base.computedPlanId,
    baseFileSha256: base.fileSha256,
    opponentKind: prereg.opponent.type,
    opponentPlanId: opponent?.computedPlanId ?? null,
    opponentFileSha256: opponent?.fileSha256 ?? null,
    side: prereg.side,
    planDeckCode: base.plan.context.deckCode,
    opponentDeckCode: opponent?.plan.context.deckCode ?? prereg.opponentDeckCode,
    gameVersion,
    seedBase: prereg.seedBase,
    games: prereg.games,
    alternateFirstPlayer: prereg.alternateFirstPlayer,
    seatPairs: prereg.seatPairs === true,
  }
  const identityErrors = identityErrorsOf({ prereg, identity, base, opponent, gameVersion })
  if (identityErrors.length > 0) {
    throw new Error(`预注册身份/对手/版本不一致（fail-fast，0 局）：\n- ${identityErrors.join("\n- ")}`)
  }

  let data: GameData
  try {
    data = deps.loadData(gameVersion)
  } catch (e) {
    throw new Error(`加载数据版本 ${gameVersion} 失败（fail-fast）：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }

  const variants: RuleAblationVariant[] = []
  const buildErrors: string[] = []
  for (const candidate of prereg.rules) {
    const built = buildAblationVariant(base.plan, candidate, {
      planDeckCode: prereg.planDeckCode,
      opponentDeckCode: prereg.opponentDeckCode,
      data,
    })
    if (built.ok) variants.push(built.variant)
    else buildErrors.push(`[${candidate.id}] ${built.errors.join("; ")}`)
  }
  if (buildErrors.length > 0) {
    throw new Error(`预注册消融候选在开跑前被拒绝（fail-fast，0 局）：\n- ${buildErrors.join("\n- ")}`)
  }

  const adjustedAlpha = correctedAlphaOf(prereg.alpha, prereg.rules.length)
  const correction = {
    method: "bonferroni" as const,
    denominator: prereg.rules.length,
    alpha: prereg.alpha,
    adjustedAlpha,
    ciLevel: 1 - adjustedAlpha,
  }
  const frozenCandidatesPath = join(outDir, "frozen-candidates.json")
  const jsonPath = join(outDir, "rule-ablation-report.json")
  const markdownPath = join(outDir, "report.md")
  await mkdir(outDir, { recursive: true })
  await mkdir(join(outDir, "base"), { recursive: true })
  const baseCopyText = planJsonOf(base.plan)
  const baseCopyPath = join(outDir, "base", "plan.json")
  await writeFile(baseCopyPath, baseCopyText, "utf-8")
  const frozenArmEntries: Array<Record<string, unknown>> = []
  for (const [index, variant] of variants.entries()) {
    const dir = join(outDir, "arms", armDirNameOf(index, variant.candidate.id))
    await mkdir(dir, { recursive: true })
    const planText = planJsonOf(variant.plan)
    const planPath = join(dir, "plan.json")
    await writeFile(planPath, planText, "utf-8")
    frozenArmEntries.push({
      id: variant.candidate.id,
      ruleRef: variant.candidate.ruleRef,
      op: variant.candidate.op,
      file: reportPathOf(outDir, planPath),
      fileSha256: sha256OfBytes(Buffer.from(planText, "utf-8")),
      planId: variant.planId,
      parentPlanId: variant.parentPlanId,
      derivedFromPlanId: variant.derivedFromPlanId,
      canonicalKey: variant.canonicalKey,
      diffSummary: variant.diffSummary,
      substantiveDiff: variant.substantiveDiff,
    })
  }
  await writeFile(
    frozenCandidatesPath,
    `${JSON.stringify({
      schema: "rule-ablation-frozen-candidates/1",
      prereg: { file: reportPathOf(outDir, preregPath), sha256: preregLoad.sha256, experimentId: prereg.experimentId },
      base: { file: reportPathOf(outDir, basePath), sha256: base.fileSha256, planId: base.computedPlanId },
      baseCopy: {
        file: reportPathOf(outDir, baseCopyPath),
        sha256: sha256OfBytes(Buffer.from(baseCopyText, "utf-8")),
        planId: base.computedPlanId,
      },
      ...(opponent !== null && opponentPath !== null
        ? { opponent: { file: reportPathOf(outDir, opponentPath), sha256: opponent.fileSha256, planId: opponent.computedPlanId } }
        : {}),
      identity,
      correction,
      candidates: frozenArmEntries,
    }, null, 2)}
`,
    "utf-8",
  )

  const preregRecord = {
    file: reportPathOf(outDir, preregPath),
    sha256: preregLoad.sha256,
    experimentId: prereg.experimentId,
    endpoint: prereg.endpoint,
    alpha: prereg.alpha,
    rulesCount: prereg.rules.length,
    side: prereg.side,
    seedBase: prereg.seedBase,
    games: prereg.games,
    alternateFirstPlayer: prereg.alternateFirstPlayer,
    seatPairs: prereg.seatPairs === true,
    stopRule: prereg.stopRule ?? null,
  }
  const reportIdentity = {
    basePlanId: base.computedPlanId,
    baseFileSha256: base.fileSha256,
    opponentKind: prereg.opponent.type,
    opponentPlanId: opponent?.computedPlanId ?? null,
    opponentFileSha256: opponent?.fileSha256 ?? null,
    planDeckCode: prereg.planDeckCode,
    opponentDeckCode: prereg.opponentDeckCode,
    gameVersion,
  }

  const writeReport = async (report: RuleAblationReport): Promise<RuleAblationRunResult> => {
    await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
    await writeFile(markdownPath, renderRuleAblationMarkdown(report), "utf-8")
    return { report, jsonPath, markdownPath, frozenCandidatesPath }
  }

  if (args.dryRun) {
    const arms = variants.map((variant) => baseArmReportOf({ variant, prereg, adjustedAlpha }))
    const report: RuleAblationReport = {
      schema: RULE_ABLATION_REPORT_SCHEMA,
      generatedAt: new Date().toISOString(),
      dryRun: true,
      prereg: preregRecord,
      identity: reportIdentity,
      correction,
      integrity: { deriveVersion: null, baseDeriveVersion: null, armDeriveVersions: [], allPresent: false, consistent: false },
      caveats: [...RULE_ABLATION_CAVEATS],
      arms,
      warnings: ["dry-run：没有运行任何对局；所有臂的状态是 not-run，不是零效果。"],
    }
    return writeReport(report)
  }

  const baseRunDir = join(outDir, "base", "games")
  const baseRun = await runTestPlan({
    testPlan: base.plan,
    opponentPlan: opponent?.plan ?? null,
    prereg,
    gameVersion,
    data,
    runDir: baseRunDir,
    concurrency: args.concurrency,
    deps,
  })
  if (baseRun.summary === null) {
    const arms = variants.map((variant) => ({
      ...baseArmReportOf({ variant, prereg, adjustedAlpha }),
      reason: `基线批跑失败，未运行臂：${baseRun.error ?? "unknown"}`,
      error: baseRun.error ?? "unknown",
    }))
    const report: RuleAblationReport = {
      schema: RULE_ABLATION_REPORT_SCHEMA,
      generatedAt: new Date().toISOString(),
      dryRun: false,
      prereg: preregRecord,
      identity: reportIdentity,
      correction,
      integrity: { deriveVersion: null, baseDeriveVersion: null, armDeriveVersions: [], allPresent: false, consistent: false },
      caveats: [...RULE_ABLATION_CAVEATS],
      arms,
      warnings: [`基线批跑失败：${baseRun.error ?? "unknown"}`],
    }
    return writeReport(report)
  }
  const baseCoordinateErrors: string[] = []
  if (baseRun.summary.seedBase !== prereg.seedBase) {
    baseCoordinateErrors.push(`seedBase 预注册=${prereg.seedBase} / summary=${baseRun.summary.seedBase}`)
  }
  if (baseRun.summary.games !== prereg.games) {
    baseCoordinateErrors.push(`games 预注册=${prereg.games} / summary=${baseRun.summary.games}`)
  }
  if ((baseRun.summary.alternateFirstPlayer === true) !== prereg.alternateFirstPlayer) {
    baseCoordinateErrors.push(`alternateFirstPlayer 预注册=${prereg.alternateFirstPlayer} / summary=${baseRun.summary.alternateFirstPlayer === true}`)
  }
  if ((baseRun.summary.seatPairs === true) !== (prereg.seatPairs === true)) {
    baseCoordinateErrors.push(`seatPairs 预注册=${prereg.seatPairs === true} / summary=${baseRun.summary.seatPairs === true}`)
  }
  if (baseRun.summary.gameVersion !== undefined && baseRun.summary.gameVersion !== prereg.gameVersion) {
    baseCoordinateErrors.push(`gameVersion 预注册=${prereg.gameVersion} / summary=${baseRun.summary.gameVersion}`)
  }
  if (baseCoordinateErrors.length > 0) {
    const arms = variants.map((variant) => ({
      ...baseArmReportOf({ variant, prereg, adjustedAlpha }),
      reason: `基线 summary 坐标与预注册不一致（不是同一配对阶梯）：${baseCoordinateErrors.join("; ")}`,
    }))
    const report: RuleAblationReport = {
      schema: RULE_ABLATION_REPORT_SCHEMA,
      generatedAt: new Date().toISOString(),
      dryRun: false,
      prereg: preregRecord,
      identity: reportIdentity,
      correction,
      integrity: { deriveVersion: null, baseDeriveVersion: null, armDeriveVersions: [], allPresent: false, consistent: false },
      caveats: [...RULE_ABLATION_CAVEATS],
      arms,
      warnings: [`基线 summary 坐标与预注册不一致：${baseCoordinateErrors.join("; ")}`],
    }
    return writeReport(report)
  }

  const expectedBaseIdentity: RuleAblationArmIdentity = {
    planId: base.computedPlanId,
    seatPairs: prereg.seatPairs === true,
    opponentKind: prereg.opponent.type,
    opponentPlanId: prereg.opponent.type === "plan" ? prereg.opponent.planId : null,
  }
  const actualBaseIdentity: RuleAblationArmIdentity = {
    planId: typeof baseRun.summary.planId === "string" ? baseRun.summary.planId : null,
    seatPairs: baseRun.summary.seatPairs === true,
    opponentKind: baseRun.opponentKind,
    opponentPlanId: baseRun.opponentPlanId,
  }
  const baseIdentityErrors = ablationArmIdentityErrorsOf(expectedBaseIdentity, actualBaseIdentity)
  if (baseIdentityErrors.length > 0) {
    const arms = variants.map((variant) => ({
      ...baseArmReportOf({ variant, prereg, adjustedAlpha }),
      status: "not-run" as const,
      reason: `基线 summary/run 身份与预注册不一致（不是同一配对阶梯）：${baseIdentityErrors.join("; ")}`,
    }))
    const report: RuleAblationReport = {
      schema: RULE_ABLATION_REPORT_SCHEMA,
      generatedAt: new Date().toISOString(),
      dryRun: false,
      prereg: preregRecord,
      identity: reportIdentity,
      correction,
      integrity: { deriveVersion: null, baseDeriveVersion: null, armDeriveVersions: [], allPresent: false, consistent: false },
      caveats: [...RULE_ABLATION_CAVEATS],
      arms,
      warnings: [`基线 summary/run 身份与预注册不一致：${baseIdentityErrors.join("; ")}`],
    }
    return writeReport(report)
  }

  const arms: RuleAblationReportArm[] = []
  const armSummaries: Array<{ id: string; summary: PlanBatchSummary | null; error: string | null }> = []
  for (const [index, variant] of variants.entries()) {
    const armRunDir = join(outDir, "arms", armDirNameOf(index, variant.candidate.id), "games")
    const armRun = await runTestPlan({
      testPlan: variant.plan,
      opponentPlan: opponent?.plan ?? null,
      prereg,
      gameVersion,
      data,
      runDir: armRunDir,
      concurrency: args.concurrency,
      deps,
    })
    armSummaries.push({ id: variant.candidate.id, summary: armRun.summary, error: armRun.error })
    arms.push(await evaluateArm({
      variant,
      prereg,
      adjustedAlpha,
      baseSummary: baseRun.summary,
      baseRunDir,
      armRun,
      armRunDir,
    }))
  }

  const baseDeriveVersion = baseRun.summary.deriveVersion ?? null
  const armDeriveVersions = armSummaries.map((entry) => entry.summary?.deriveVersion ?? null)
  const allPresent = baseDeriveVersion !== null
    && armDeriveVersions.length === variants.length
    && armDeriveVersions.every((value) => value !== null)
  const consistent = allPresent && armDeriveVersions.every((value) => value === baseDeriveVersion)
  const warnings: string[] = []
  if (baseDeriveVersion === null) {
    warnings.push("base summary 未记录 deriveVersion（旧产物）；只有描述性读数，不产生 estimated/significant")
  }
  if (!allPresent) {
    warnings.push(`deriveVersion 不完整（base=${String(baseDeriveVersion)}，arms=${JSON.stringify(armDeriveVersions)}）；不可比的臂只作描述`)
  } else if (!consistent) {
    warnings.push(`各臂 deriveVersion 不一致（base=${String(baseDeriveVersion)}，arms=${JSON.stringify(armDeriveVersions)}）；不可比的臂只作描述`)
  }
  // deriveVersion 闸：base 缺失或臂版本不等 ⇒ 该臂不得保留 estimated/significant。
  for (let index = 0; index < arms.length; index++) {
    const arm = arms[index]!
    const version = armDeriveVersions[index] ?? null
    const comparable = baseDeriveVersion !== null && version !== null && version === baseDeriveVersion
    arm.integrity = { deriveVersion: version, comparable }
    if (!comparable) {
      const note = `deriveVersion 不可比（base=${String(baseDeriveVersion)}，arm=${String(version)}）：只作描述，不给 estimated/significant`
      if (arm.status !== "not-run") {
        arm.status = "insufficient"
        arm.effect = arm.effect === null
          ? null
          : { ...arm.effect, significant: false, direction: "not-distinguishable", descriptive: true }
        arm.decision = { ...arm.decision, significant: false, direction: "not-distinguishable" }
      }
      arm.reason = `${arm.reason}；${note}`
    }
  }

  const report: RuleAblationReport = {
    schema: RULE_ABLATION_REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    dryRun: false,
    prereg: preregRecord,
    identity: reportIdentity,
    correction,
    integrity: {
      deriveVersion: baseDeriveVersion ?? armDeriveVersions.find((value): value is number => value !== null) ?? null,
      baseDeriveVersion,
      armDeriveVersions,
      allPresent,
      consistent,
    },
    caveats: [...RULE_ABLATION_CAVEATS],
    arms,
    warnings,
  }
  return writeReport(report)
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI 薄壳与 main 守卫
// ─────────────────────────────────────────────────────────────────────────────

export async function runRuleAblationCli(
  argv: readonly string[],
  deps: RuleAblationDeps = DEFAULT_DEPS,
): Promise<number> {
  try {
    const args = parseRuleAblationArgs(argv)
    await runRuleAblation(args, deps)
    return 0
  } catch (e) {
    console.error(`[plan:rule-ablation] ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}

async function main(): Promise<void> {
  process.exitCode = await runRuleAblationCli(process.argv.slice(2))
}

const isMainModule = typeof (import.meta as { main?: boolean }).main === "boolean"
  ? (import.meta as { main: boolean }).main
  : (() => {
      try {
        const argv1 = process.argv[1]
        if (!argv1) return false
        const here = new URL(import.meta.url).pathname
        const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
        return norm(here) === norm(argv1.replace(/\\/g, "/"))
      } catch {
        return false
      }
    })()

if (isMainModule) {
  await main()
}
