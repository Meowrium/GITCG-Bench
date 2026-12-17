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
 * `plan:metric-propose` — 臂 C（自主机制证据）LLM 指标提议 CLI
 * （`docs/character-design-plan.md` §3.1、§4.2、§6.1）。
 *
 * 硬边界：
 * 1. 严格 `engine-only`：发包前对每个 `--run-dir` 执行 `checkEvidenceHygiene(dir, "engine-only")`，
 *    存在任何 `plan_eval*` / NN / ISMCTS 产物立即拒绝；
 * 2. 零隐藏信息：只向 LLM 展示本方卡表、当前计划结构与对局汇总（不含对手手牌/暗骰）；
 * 3. 封闭校验：输出 `plan-metric-set/1`，强制 `view === "decision-side"`、回合上界
 *    `round ∈ {1, 2}`、显式 `direction`、3–5 个指标（可配），并通过 `validatePlanMetricSet`；
 * 4. 精确 Token 记账：`promptTokens`、`completionTokens`、`reasoningTokens`、`totalTokens`、
 *    `calls` 与 `attempts` 原样落盘到 `<out>.propose.json`。
 */

import { basename, dirname, resolve } from "node:path"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import type { DeckConfig, GameData } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { GamePlanV2 } from "../game-plan-v2.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { resolveDeclaredPlanVersion } from "../version.js"
import { isPlanExprLayerKey, type PlanExprLayerKey } from "../expression/index.js"
import {
  PLAN_METRIC_SCHEMA,
  PLAN_METRIC_SET_SCHEMA,
  planMetricSetIdOf,
  validatePlanMetricSet,
  type PlanMetricDeckContext,
  type PlanMetricSetV1,
  type PlanMetricV1,
} from "../metric-plan.js"
import { checkEvidenceHygiene } from "./evidence-extract.js"
import {
  chatCompletion,
  extractJson,
  loadDotEnvFallback,
  parseFiniteNumberFlag,
  parsePositiveIntFlag,
  resolveMaxTokens,
  type HarnessChatMessage,
  type LlmCallOptions,
  type LlmCallResult,
} from "./llm.js"

export const PLAN_METRIC_PROPOSE_SCHEMA = "plan-metric-propose/1" as const
export const DEFAULT_METRIC_PROPOSE_MIN = 3
export const DEFAULT_METRIC_PROPOSE_MAX = 5
export const DEFAULT_METRIC_PROPOSE_ATTEMPTS = 2
export const DEFAULT_METRIC_PROPOSE_MAX_TOKENS = 16384

const KNOWN_METRIC_PROPOSE_FLAGS: ReadonlySet<string> = new Set([
  "--run-dir",
  "--side",
  "--out",
  "--portfolio",
  "--layer",
  "--min-metrics",
  "--max-metrics",
  "--max-attempts",
  "--model",
  "--temperature",
  "--seed",
  "--max-tokens",
  "--thinking-effort",
  "--no-thinking",
  "--stream",
])

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--run-dir",
  "--side",
  "--out",
  "--portfolio",
  "--layer",
  "--min-metrics",
  "--max-metrics",
  "--max-attempts",
  "--model",
  "--temperature",
  "--seed",
  "--max-tokens",
  "--thinking-effort",
])

export interface PlanMetricProposeCliArgs {
  readonly runDirs: string[]
  readonly side: 0 | 1
  readonly out: string
  readonly portfolioPath?: string
  readonly layer: PlanExprLayerKey
  readonly minMetrics: number
  readonly maxMetrics: number
  readonly maxAttempts: number
  readonly model?: string
  readonly temperature: number
  readonly seed?: number
  readonly maxTokens: number
  readonly thinking: boolean
  readonly thinkingEffort?: string
  readonly stream: boolean
}

export interface MetricProposeTokenUsage {
  readonly promptTokens: number
  readonly completionTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
}

export interface MetricProposeGroupSummary {
  readonly label: string
  readonly games: number
  readonly wins: number
  readonly losses: number
  readonly draws: number
  readonly avgRounds: number
  readonly fallbackRate: number
}

export interface PlanMetricProposeSidecar {
  readonly schema: typeof PLAN_METRIC_PROPOSE_SCHEMA
  readonly metricSetId: string
  readonly metricIds: readonly string[]
  readonly planId: string
  readonly planVersion: "GamePlanV1" | "GamePlanV2"
  readonly layer: PlanExprLayerKey
  readonly model: string
  readonly calls: number
  readonly attempts: number
  readonly usage: MetricProposeTokenUsage
  readonly finishReasons: readonly string[]
}

export interface PlanMetricProposeRunResult {
  readonly outPath: string
  readonly proposeSidecarPath: string
  readonly promptSidecarPath: string
  readonly metricSet: PlanMetricSetV1
  readonly metricSetId: string
  readonly usage: MetricProposeTokenUsage
  readonly calls: number
  readonly attempts: number
}

const USAGE =
  "usage: plan:metric-propose -- --run-dir <dir>[,<dir2>...] --out <metric-set.json> "
  + "[--side 0|1] [--portfolio <portfolio.json>] [--layer general|single:<label>] "
  + "[--min-metrics 3] [--max-metrics 5] [--max-attempts 2] "
  + "[--model <name>] [--temperature 0.2] [--seed N] [--max-tokens 16384] "
  + "[--thinking-effort <level>] [--no-thinking] [--stream]"

/** 解析 `plan:metric-propose` 命令行参数；未知旗标或非法取值立即抛错 */
export function parseMetricProposeArgs(argv: readonly string[]): PlanMetricProposeCliArgs {
  const args = argv.filter((a) => a !== "--")
  const values = new Map<string, string>()
  const booleans = new Set<string>()

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (!token.startsWith("--")) {
      throw new Error(`unexpected positional argument: ${token}\n${USAGE}`)
    }
    if (!KNOWN_METRIC_PROPOSE_FLAGS.has(token)) {
      throw new Error(`unknown flag: ${token}\n${USAGE}`)
    }
    if (VALUE_FLAGS.has(token)) {
      const next = args[i + 1]
      if (next === undefined || next.length === 0 || next.startsWith("--")) {
        throw new Error(`${token} requires a value\n${USAGE}`)
      }
      values.set(token, next)
      i++
    } else {
      booleans.add(token)
    }
  }

  const runDirs = (values.get("--run-dir") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  const out = values.get("--out")?.trim()
  if (runDirs.length === 0 || !out) {
    throw new Error(`--run-dir and --out are required\n${USAGE}`)
  }

  const sideRaw = values.get("--side") ?? "0"
  if (sideRaw !== "0" && sideRaw !== "1") {
    throw new Error(`--side must be 0 or 1 (received ${JSON.stringify(sideRaw)})`)
  }
  const side = Number(sideRaw) as 0 | 1

  const layerRaw = values.get("--layer") ?? "general"
  if (!isPlanExprLayerKey(layerRaw) || layerRaw === "") {
    throw new Error(`--layer must be "general" or "single:<label>" (received ${JSON.stringify(layerRaw)})`)
  }
  const layer: PlanExprLayerKey = layerRaw

  const minMetrics = parsePositiveIntFlag("--min-metrics", values.get("--min-metrics"), DEFAULT_METRIC_PROPOSE_MIN)
  const maxMetrics = parsePositiveIntFlag("--max-metrics", values.get("--max-metrics"), DEFAULT_METRIC_PROPOSE_MAX)
  if (maxMetrics < minMetrics) {
    throw new Error(`--max-metrics (${maxMetrics}) must be >= --min-metrics (${minMetrics})`)
  }
  const maxAttempts = parsePositiveIntFlag("--max-attempts", values.get("--max-attempts"), DEFAULT_METRIC_PROPOSE_ATTEMPTS)
  const temperature = parseFiniteNumberFlag("--temperature", values.get("--temperature"), 0.2)

  let seed: number | undefined
  if (values.has("--seed")) {
    const parsedSeed = Number(values.get("--seed"))
    if (!Number.isInteger(parsedSeed)) {
      throw new Error(`--seed must be an integer (received ${JSON.stringify(values.get("--seed"))})`)
    }
    seed = parsedSeed
  }

  const model = values.get("--model")
  const maxTokens = resolveMaxTokens(values.get("--max-tokens"), model, DEFAULT_METRIC_PROPOSE_MAX_TOKENS)

  return {
    runDirs,
    side,
    out,
    ...(values.has("--portfolio") ? { portfolioPath: values.get("--portfolio")! } : {}),
    layer,
    minMetrics,
    maxMetrics,
    maxAttempts,
    ...(model !== undefined ? { model } : {}),
    temperature,
    ...(seed !== undefined ? { seed } : {}),
    maxTokens,
    thinking: !booleans.has("--no-thinking"),
    ...(values.has("--thinking-effort") ? { thinkingEffort: values.get("--thinking-effort")! } : {}),
    stream: booleans.has("--stream"),
  }
}

function asNonNegNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** 从 OpenAI 兼容 usage 对象抽取精确 Token 计数（兼容 flat 与 nested reasoning_tokens） */
export function extractLlmTokenUsage(usage: Record<string, unknown> | undefined): MetricProposeTokenUsage {
  if (!isPlainRecord(usage)) {
    return { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 }
  }
  const promptTokens = asNonNegNum(usage.prompt_tokens) ?? asNonNegNum(usage.input_tokens) ?? 0
  const completionTokens = asNonNegNum(usage.completion_tokens) ?? asNonNegNum(usage.output_tokens) ?? 0

  let reasoningTokens = asNonNegNum(usage.reasoning_tokens)
  if (reasoningTokens === null && isPlainRecord(usage.completion_tokens_details)) {
    reasoningTokens = asNonNegNum(usage.completion_tokens_details.reasoning_tokens)
  }
  if (reasoningTokens === null && isPlainRecord(usage.output_tokens_details)) {
    reasoningTokens = asNonNegNum(usage.output_tokens_details.reasoning_tokens)
  }
  const finalReasoning = reasoningTokens ?? 0
  const totalTokens = asNonNegNum(usage.total_tokens) ?? promptTokens + completionTokens
  return {
    promptTokens,
    completionTokens,
    reasoningTokens: finalReasoning,
    totalTokens,
  }
}

function addTokenUsage(a: MetricProposeTokenUsage, b: MetricProposeTokenUsage): MetricProposeTokenUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  }
}

/** 构造仅包含玩家视角己方信息与汇总统计的指标提议提示词 */
export function buildMetricProposePrompt(input: {
  readonly plan: GamePlanV1 | GamePlanV2
  readonly layer: PlanExprLayerKey
  readonly deckCode: string
  readonly gameData: GameData
  readonly groupSummaries: readonly MetricProposeGroupSummary[]
  readonly minMetrics: number
  readonly maxMetrics: number
}): { readonly system: string; readonly user: string } {
  const deck = DEFAULT_ASSETS_MANAGER.decode(input.deckCode) as DeckConfig
  const planVersion: "GamePlanV1" | "GamePlanV2" = input.plan.version === "GamePlanV2" ? "GamePlanV2" : "GamePlanV1"

  const system = [
    "You propose early-round player-perspective tactical metrics (`plan-metric-set/1`) for Genius Invokation TCG `plan:reflect`.",
    "Return ONLY one valid JSON object matching the closed schema below (no markdown fences, no commentary outside JSON):",
    `{ "schema": "${PLAN_METRIC_SET_SCHEMA}", "metrics": [ ... ${input.minMetrics} to ${input.maxMetrics} items ... ] }`,
    "",
    "Each metric item schema:",
    `- schema: "${PLAN_METRIC_SCHEMA}"`,
    `- id: unique identifier matching /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/ (max 64 chars)`,
    `- title: short descriptive title (optional)`,
    `- rationale: why this metric tracks early tactical execution (optional)`,
    `- planVersion: "${planVersion}"`,
    `- layer: "${input.layer}"`,
    `- view: "decision-side" (REQUIRED; omniscient metrics are rejected)`,
    `- direction: "higher" | "lower" (REQUIRED pre-registered direction)`,
    `- checkpoint: { "round": 1 | 2, "at": "round-end" | "round-action-start" }`,
    `  (or "deltaSlices": [sliceA, sliceB] with both rounds in {1, 2})`,
    "- expression: closed `PlanExprV1` AST evaluating statically to a finite number:",
    "  * field: { kind: \"field\", field: \"<known PlanField>\" } (own state, opponent public state, opponent.hand.count; NO opponent hidden cards/dice/winner)",
    "  * mechanic: { kind: \"mechanic\", endpoint: \"dealtR1\" | \"hurtR1\" | \"actHpEndR1\" | \"diceLeftR1\" | \"diceUsableR1\" | \"actionsR1\" | \"keptCardsPlayedR1\" | \"skillUses:<charDefId>:<skillId>:<from>-<to>\" | \"equipmentBefore:<charDefId>:<cardDefId>:<beforeRound>\" | \"damage:<charDefId>:<from>-<to>\" | \"combatStatus:<entityDefId>:<beforeRound>\" }",
    "    Mechanic round bound rule: round-end(r) allows <= r; round-action-start(r) allows <= r - 1 (so r=1 round-action-start FORBIDS all mechanic nodes!).",
    "  * indicator: { kind: \"indicator\", condition: <BoolExpr> }",
    "  * legacy-when (BoolExpr): { kind: \"legacy-when\", mode?: \"all\"|\"any\", when: WhenConditionV1[] }",
    "  * weighted-sum: { kind: \"weighted-sum\", terms: [{ weight: finiteNumber, value: NumExpr, label?: string }, ...] }",
    "  * if: { kind: \"if\", condition: BoolExpr, then: NumExpr, else: NumExpr }",
    "  * abs / clamp / literal / compare / and / or / not",
    ...(planVersion === "GamePlanV2"
      ? [
          "  * intent-is (BoolExpr, V2): { kind: \"intent-is\", intentId: \"<declared-intent-id>\" }",
          "  * intent (NumExpr, V2): { kind: \"intent\", metric: \"activeActionsTaken\" | \"scriptIndex\" | \"hasActiveIntent\" }",
        ]
      : []),
    "",
    "Do NOT reference opponent hidden hand cards, opponent secret dice faces, or final `winner`.",
  ].join("\n")

  const charLines: string[] = []
  for (const charId of deck.characters) {
    const c = input.gameData.characters.get(charId)
    const charName = DEFAULT_ASSETS_MANAGER.getNameSync(charId) ?? String(charId)
    if (c === undefined) {
      charLines.push(`- character ${charId} ${charName} (unindexed)`)
      continue
    }
    const skillsText = (c.skills ?? [])
      .map((s) => `${s.id}:${DEFAULT_ASSETS_MANAGER.getNameSync(s.id) ?? String(s.id)}(${s.type})`)
      .join(", ")
    const maxEnergy = c.varConfigs.maxEnergy?.initialValue ?? 0
    charLines.push(`- ${c.id} ${charName} | maxEnergy=${maxEnergy} | skills=[${skillsText}]`)
  }

  const cardCounts = new Map<number, number>()
  for (const cardId of deck.cards) {
    cardCounts.set(cardId, (cardCounts.get(cardId) ?? 0) + 1)
  }
  const cardLines: string[] = []
  for (const [cardId, count] of [...cardCounts.entries()].sort(([a], [b]) => a - b)) {
    const cardName = DEFAULT_ASSETS_MANAGER.getNameSync(cardId) ?? "unknown"
    cardLines.push(`- ${cardId} ${cardName} x${count}`)
  }

  const planOverviewLines = [
    `planId=${input.plan.planId}, version=${planVersion}, layer=${input.layer}`,
    `rules=${input.plan.rules.length}, phases=${input.plan.phases.length}`,
  ]
  if (planVersion === "GamePlanV2" && "intents" in input.plan && Array.isArray(input.plan.intents)) {
    const intentIds = input.plan.intents.map((i) => i.id)
    planOverviewLines.push(`intents (${intentIds.length}): ${intentIds.join(", ") || "(none)"}`)
  }

  const groupLines = input.groupSummaries.map(
    (g) => `- ${g.label}: games=${g.games}, W/L/D=${g.wins}/${g.losses}/${g.draws}, avgRounds=${g.avgRounds.toFixed(2)}, fallbackRate=${(g.fallbackRate * 100).toFixed(1)}%`,
  )

  const user = [
    "# Own Deck Roster (Player-Visible Card & Character DefIds)",
    "Characters:",
    ...charLines,
    "Cards:",
    ...cardLines,
    "",
    "# Current Plan Summary",
    ...planOverviewLines,
    "",
    "# Aggregate Battle Statistics (engine-only; no hidden opponent info)",
    ...groupLines,
    "",
    `Propose ${input.minMetrics} to ${input.maxMetrics} non-redundant, early-round (round 1 or 2) player-perspective metrics in \`plan-metric-set/1\` JSON format.`,
  ].join("\n")

  return { system, user }
}

function roundInEarlyRange(m: PlanMetricV1): string[] {
  const issues: string[] = []
  if (m.checkpoint !== undefined) {
    if (m.checkpoint.round !== 1 && m.checkpoint.round !== 2) {
      issues.push(`metric "${m.id}": checkpoint.round=${m.checkpoint.round} exceeds early bound {1, 2}`)
    }
  }
  if (m.deltaSlices !== undefined) {
    for (let idx = 0; idx < m.deltaSlices.length; idx++) {
      const r = m.deltaSlices[idx]!.round
      if (r !== 1 && r !== 2) {
        issues.push(`metric "${m.id}": deltaSlices[${idx}].round=${r} exceeds early bound {1, 2}`)
      }
    }
  }
  return issues
}

/** 校验 LLM 产出的指标集是否满足封闭 schema、数量上限、玩家视角、早回合与方向要求 */
export function validateProposedMetricSet(
  raw: unknown,
  options: {
    readonly expectedPlanVersion: "GamePlanV1" | "GamePlanV2"
    readonly expectedLayer: PlanExprLayerKey
    readonly minMetrics: number
    readonly maxMetrics: number
    readonly deckContext?: PlanMetricDeckContext
  },
):
  | { readonly ok: true; readonly metricSet: PlanMetricSetV1; readonly metricSetId: string; readonly metricIds: string[] }
  | { readonly ok: false; readonly issues: string[] } {
  const unwrapped = isPlainRecord(raw) && "metricSet" in raw && !("metrics" in raw) ? raw.metricSet : raw
  const validation = validatePlanMetricSet(unwrapped, options.deckContext ? { deckContext: options.deckContext } : undefined)
  const issues: string[] = validation.issues.map((iss) => `${iss.path} [${iss.code}]: ${iss.message}`)
  if (!validation.metricSet) {
    return { ok: false, issues: issues.length > 0 ? issues : ["metric set failed schema validation"] }
  }

  const metrics = validation.metricSet.metrics
  if (metrics.length < options.minMetrics || metrics.length > options.maxMetrics) {
    issues.push(`metrics.length=${metrics.length} outside required range [${options.minMetrics}, ${options.maxMetrics}]`)
  }
  for (const m of metrics) {
    if (m.view !== "decision-side") {
      issues.push(`metric "${m.id}": view="${m.view}" is forbidden; must be "decision-side"`)
    }
    if (m.planVersion !== options.expectedPlanVersion) {
      issues.push(`metric "${m.id}": planVersion="${m.planVersion}" != expected "${options.expectedPlanVersion}"`)
    }
    if (m.layer !== options.expectedLayer) {
      issues.push(`metric "${m.id}": layer="${m.layer}" != expected "${options.expectedLayer}"`)
    }
    if (m.direction !== "higher" && m.direction !== "lower") {
      issues.push(`metric "${m.id}": direction is required ("higher" | "lower")`)
    }
    issues.push(...roundInEarlyRange(m))
  }

  if (issues.length > 0) {
    return { ok: false, issues }
  }
  const metricSet = validation.metricSet
  return {
    ok: true,
    metricSet,
    metricSetId: validation.metricSetId ?? planMetricSetIdOf(metricSet.metrics),
    metricIds: metricSet.metrics.map((m) => m.id),
  }
}

async function readJsonFile<T>(path: string): Promise<T> {
  const raw = await readFile(path, "utf-8")
  return JSON.parse(raw) as T
}

async function writeAtomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmpPath = `${path}.tmp-${process.pid}`
  await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
  await rename(tmpPath, path)
}

/** 运行 `plan:metric-propose` 主逻辑（支持注入 `chat` 用于单测 mock） */
export async function runPlanMetricProposeCli(
  argv: readonly string[],
  deps?: { readonly chat?: (opts: LlmCallOptions) => Promise<LlmCallResult> },
): Promise<PlanMetricProposeRunResult> {
  loadDotEnvFallback()
  const args = parseMetricProposeArgs(argv)

  // 1. engine-only 证据隔离：任意 plan_eval* 存在则在任何读取/LLM 调用前 fail-fast
  for (const dir of args.runDirs) {
    const hygiene = await checkEvidenceHygiene(dir, "engine-only")
    if (hygiene.kind === "leak") {
      throw new Error(
        `engine-only hygiene check failed in ${dir}: found forbidden eval artifacts (${hygiene.artifacts.slice(0, 5).join(", ")})`,
      )
    }
  }

  // 2. 加载目标计划 + 各组汇总
  let targetPlan: GamePlanV1 | GamePlanV2 | null = null
  if (args.portfolioPath !== undefined) {
    const { portfolio } = await loadPortfolioWithValidation(args.portfolioPath)
    if (args.layer === "general") {
      targetPlan = portfolio.general as GamePlanV1 | GamePlanV2
    } else if (args.layer.startsWith("single:")) {
      const label = args.layer.slice("single:".length)
      const found = portfolio.singles.find((s) => s.label === label)
      if (!found) {
        throw new Error(`portfolio ${args.portfolioPath} does not contain single layer "${label}"`)
      }
      targetPlan = found.plan as GamePlanV1 | GamePlanV2
    }
  }

  const groupSummaries: MetricProposeGroupSummary[] = []
  const summaryName = args.side === 0 ? "summary.json" : "summary.side1.json"
  for (const dir of args.runDirs) {
    const planPath = `${dir}/plan.side${args.side}.json`
    const runPlan = await readJsonFile<GamePlanV1 | GamePlanV2>(planPath)
    if (targetPlan === null) {
      targetPlan = runPlan
    } else if (args.portfolioPath === undefined && runPlan.planId !== targetPlan.planId) {
      throw new Error(`planId mismatch across run dirs: ${runPlan.planId} vs ${targetPlan.planId}`)
    }
    const summary = await readJsonFile<{
      games?: number
      wins?: number
      losses?: number
      draws?: number
      avgRounds?: number
      fallbackRate?: number
    }>(`${dir}/${summaryName}`)
    groupSummaries.push({
      label: basename(dir) || dir,
      games: summary.games ?? 0,
      wins: summary.wins ?? 0,
      losses: summary.losses ?? 0,
      draws: summary.draws ?? 0,
      avgRounds: summary.avgRounds ?? 0,
      fallbackRate: summary.fallbackRate ?? 0,
    })
  }

  if (targetPlan === null) {
    throw new Error("unable to resolve target plan from --portfolio or --run-dir")
  }
  const gameVersion = resolveDeclaredPlanVersion(targetPlan)
  const gameData = getData(gameVersion)
  const deckCode = targetPlan.context.deckCode
  const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as DeckConfig
  const deckContext: PlanMetricDeckContext = {
    characters: deck.characters,
    cards: deck.cards,
    gameData,
  }
  const expectedPlanVersion: "GamePlanV1" | "GamePlanV2" = targetPlan.version === "GamePlanV2" ? "GamePlanV2" : "GamePlanV1"

  const { system, user } = buildMetricProposePrompt({
    plan: targetPlan,
    layer: args.layer,
    deckCode,
    gameData,
    groupSummaries,
    minMetrics: args.minMetrics,
    maxMetrics: args.maxMetrics,
  })

  const promptSidecarPath = `${args.out}.prompt.txt`
  await mkdir(dirname(promptSidecarPath), { recursive: true })
  await writeFile(promptSidecarPath, `=== SYSTEM ===\n${system}\n\n=== USER ===\n${user}\n`, "utf-8")

  const chatFn = deps?.chat ?? chatCompletion
  const messages: HarnessChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: user },
  ]

  let usage: MetricProposeTokenUsage = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 }
  let calls = 0
  let resolvedModel = args.model ?? process.env.OPENAI_MODEL ?? "default"
  const finishReasons: string[] = []
  let lastIssues: string[] = []

  for (let attempt = 1; attempt <= args.maxAttempts; attempt++) {
    calls++
    const resp = await chatFn({
      messages: [...messages],
      ...(args.model !== undefined ? { model: args.model } : {}),
      maxTokens: args.maxTokens,
      temperature: args.temperature,
      ...(args.seed !== undefined ? { seed: args.seed } : {}),
      thinking: args.thinking,
      ...(args.thinkingEffort !== undefined ? { reasoningEffort: args.thinkingEffort } : {}),
      stream: args.stream,
    })
    resolvedModel = resp.model || resolvedModel
    usage = addTokenUsage(usage, extractLlmTokenUsage(resp.usage))
    finishReasons.push(resp.finishReason ?? "unknown")
    messages.push({ role: "assistant", content: resp.content })

    let parsed: unknown
    try {
      parsed = extractJson(resp.content)
    } catch (e) {
      lastIssues = [`JSON parse failure: ${e instanceof Error ? e.message : String(e)}`]
      if (attempt < args.maxAttempts) {
        messages.push({
          role: "user",
          content: `Your output failed JSON parsing:\n- ${lastIssues.join("\n- ")}\nOutput ONLY a valid \`${PLAN_METRIC_SET_SCHEMA}\` JSON object.`,
        })
      }
      continue
    }

    const validated = validateProposedMetricSet(parsed, {
      expectedPlanVersion,
      expectedLayer: args.layer,
      minMetrics: args.minMetrics,
      maxMetrics: args.maxMetrics,
      deckContext,
    })
    if (validated.ok) {
      const proposeSidecarPath = `${args.out}.propose.json`
      const sidecar: PlanMetricProposeSidecar = {
        schema: PLAN_METRIC_PROPOSE_SCHEMA,
        metricSetId: validated.metricSetId,
        metricIds: validated.metricIds,
        planId: targetPlan.planId,
        planVersion: expectedPlanVersion,
        layer: args.layer,
        model: resolvedModel,
        calls,
        attempts: attempt,
        usage,
        finishReasons,
      }
      await writeAtomicJson(args.out, validated.metricSet)
      await writeAtomicJson(proposeSidecarPath, sidecar)
      return {
        outPath: args.out,
        proposeSidecarPath,
        promptSidecarPath,
        metricSet: validated.metricSet,
        metricSetId: validated.metricSetId,
        usage,
        calls,
        attempts: attempt,
      }
    }

    lastIssues = validated.issues
    if (attempt < args.maxAttempts) {
      messages.push({
        role: "user",
        content: [
          "The proposed `plan-metric-set/1` failed closed validation:",
          ...lastIssues.slice(0, 15).map((iss) => `- ${iss}`),
          "Fix every issue above and return ONLY the corrected `plan-metric-set/1` JSON object.",
        ].join("\n"),
      })
    }
  }

  throw new Error(`plan:metric-propose failed after ${args.maxAttempts} attempts: ${lastIssues.join("; ")}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPlanMetricProposeCli(process.argv.slice(2))
    .then((res) => {
      console.log(
        `OK: proposed metric set -> ${res.outPath} (metricSetId=${res.metricSetId}, metrics=${res.metricSet.metrics.length}, calls=${res.calls}, tokens=${res.usage.totalTokens} [prompt=${res.usage.promptTokens}, completion=${res.usage.completionTokens}, reasoning=${res.usage.reasoningTokens}])`,
      )
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
