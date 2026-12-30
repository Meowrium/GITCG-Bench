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

import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Deck } from "@gi-tcg/core"
import { loadVersionCardPool } from "./catalog"
import { createMatchEvaluator } from "./eval-match"
import { evaluateDeckStatic } from "./eval-static"
import { extractJsonFromText } from "./llm-client"
import { resolveTaskOpponents } from "./pools"
import { buildInitialMessages, buildRepairMessages } from "./prompt"
import {
  DeckBuildError,
  type AttemptTrace,
  type BenchmarkRunReport,
  type CatalogDetail,
  type CatalogLanguage,
  type DeckBuildTask,
  type DeckOutputJson,
  type LlmClient,
  type MatchEvaluator,
  type StaticEvalResult,
  type TaskRunResult,
  type TaskSuiteFile,
  type ValidationIssue,
  type VersionCardPool,
} from "./types"
import { decodeDeckSafe, parseDeckOutput } from "./validator"
import { parseVersion } from "./version"

export interface RunTaskOptions {
  client: LlmClient
  lang?: CatalogLanguage
  catalogDetail?: CatalogDetail
  maxRepairs?: number
  temperature?: number
  maxTokens?: number
  evalMatches?: boolean
  matchEvaluator?: MatchEvaluator
  gamesPerOpponent?: number
  maxOpponents?: number
  concurrency?: number
  seedBase?: number
  compareSeed?: boolean
  showOpponentDecklists?: boolean
}

export interface RunSuiteOptions extends Omit<RunTaskOptions, "client"> {
  client?: LlmClient
  clientFactory?: (task: DeckBuildTask, pool: VersionCardPool, seedDeck?: Deck) => LlmClient
  taskFilter?: string
  evalBot?: "none" | "mock" | "random" | "baseline"
  outDir?: string
}

const DEFAULT_LANG: CatalogLanguage = "CHS"
const DEFAULT_CATALOG_DETAIL: CatalogDetail = "compact"
const DEFAULT_MAX_REPAIRS = 2
const DEFAULT_TEMPERATURE = 0.2
const DEFAULT_GAMES_PER_OPPONENT = 2
const DEFAULT_MAX_OPPONENTS = 3
const DEFAULT_CONCURRENCY = 1
const DEFAULT_SEED_BASE = 20260101

/**
 * 运行单个构筑/优化任务：初始 LLM 调用 + 有界修复循环 + Tier 1 静态评估 + 可选 Tier 2 对战评估。
 */
export async function runDeckBuildTask(
  task: DeckBuildTask,
  opts: RunTaskOptions,
): Promise<TaskRunResult> {
  const startMs = performance.now()
  const version = parseVersion(task.version)
  const lang = opts.lang ?? DEFAULT_LANG
  const catalogDetail = opts.catalogDetail ?? DEFAULT_CATALOG_DETAIL
  const maxRepairs = Math.max(0, Math.floor(opts.maxRepairs ?? DEFAULT_MAX_REPAIRS))
  const temperature = opts.temperature ?? DEFAULT_TEMPERATURE
  const showOpponentDecklists = opts.showOpponentDecklists ?? false

  const pool = await loadVersionCardPool(version, lang)
  const opponents = await resolveTaskOpponents(task, version, opts.maxOpponents ?? DEFAULT_MAX_OPPONENTS)
  const seedDeck = task.kind === "optimize" ? decodeDeckSafe(task.seedDeckCode) : undefined

  let messages = buildInitialMessages(task, pool, opponents, {
    catalogDetail,
    showOpponentDecklists,
    ...(seedDeck ? { seedDeck } : {}),
  })

  const attempts: AttemptTrace[] = []
  let firstStaticEval: StaticEvalResult | null = null
  let finalStaticEval: StaticEvalResult | null = null
  let finalDeck: Deck | null = null
  let finalParsed: DeckOutputJson | null = null

  for (let attempt = 0; attempt <= maxRepairs; attempt++) {
    const attemptStart = performance.now()
    const response = await opts.client.complete(messages, {
      temperature,
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
    })
    const latencyMs = Math.round(performance.now() - attemptStart)

    let extracted: unknown
    let extractError: string | undefined
    try {
      extracted = extractJsonFromText(response.content)
    } catch (err) {
      extractError = err instanceof Error ? err.message : String(err)
    }

    let parsed: DeckOutputJson | null = null
    let deck: Deck | null = null
    let parseError: string | undefined = extractError
    let issues: ValidationIssue[] = []
    let staticEval: StaticEvalResult | null = null

    if (!extractError) {
      const parseResult = parseDeckOutput(extracted)
      parsed = parseResult.output
      deck = parseResult.deck
      parseError = parseResult.error
      if (deck) {
        staticEval = evaluateDeckStatic(deck, task, pool, seedDeck)
        issues = staticEval.issues
      }
    }

    attempts.push({
      attempt,
      rawResponse: response.content,
      parsed,
      ...(parseError ? { parseError } : {}),
      issues,
      latencyMs,
      ...(response.usage ? { usage: response.usage } : {}),
    })

    if (attempt === 0) {
      firstStaticEval = staticEval
    }
    finalStaticEval = staticEval
    finalDeck = deck
    finalParsed = parsed

    if (staticEval !== null && staticEval.legal && staticEval.constraintsSatisfied) {
      break
    }
    if (attempt < maxRepairs) {
      messages = buildRepairMessages(messages, response.content, parseError, issues)
    }
  }

  const firstPassLegal = firstStaticEval?.legal === true
  const finalLegal = finalStaticEval?.legal === true
  const constraintsSatisfied = finalStaticEval?.constraintsSatisfied === true
  const finalDeckCode = finalStaticEval?.deckCode ?? null
  const repairCount = Math.max(0, attempts.length - 1)

  let matchEval: TaskRunResult["matchEval"]
  if (opts.evalMatches && opts.matchEvaluator && finalLegal && finalDeck && finalDeckCode) {
    matchEval = await opts.matchEvaluator.evaluate({
      version,
      candidateDeck: finalDeck,
      candidateCode: finalDeckCode,
      opponents,
      ...(seedDeck && task.kind === "optimize"
        ? { seedDeck: { deck: seedDeck, code: task.seedDeckCode } }
        : {}),
      gamesPerOpponent: opts.gamesPerOpponent ?? DEFAULT_GAMES_PER_OPPONENT,
      concurrency: opts.concurrency ?? DEFAULT_CONCURRENCY,
      seedBase: opts.seedBase ?? DEFAULT_SEED_BASE,
      compareSeed: opts.compareSeed ?? false,
    })
  }

  return {
    taskId: task.id,
    kind: task.kind,
    version,
    model: opts.client.model,
    firstPassLegal,
    finalLegal,
    constraintsSatisfied,
    repairCount,
    finalDeck,
    finalDeckCode,
    ...(finalParsed?.rationale !== undefined ? { rationale: finalParsed.rationale } : {}),
    staticEval: finalStaticEval,
    ...(matchEval ? { matchEval } : {}),
    attempts,
    durationMs: Math.round(performance.now() - startMs),
  }
}

function resolveSuiteEvalBot(opts: RunSuiteOptions): "none" | "mock" | "random" | "baseline" {
  if (opts.evalBot) return opts.evalBot
  if (!opts.evalMatches) return "none"
  if (opts.matchEvaluator) {
    const name = opts.matchEvaluator.name
    if (name === "mock" || name === "random" || name === "baseline") {
      return name
    }
  }
  return "random"
}

/**
 * 运行完整任务集并生成汇总报告；指定 `outDir` 时将报告写入 `<outDir>/report.json`。
 */
export async function runDeckBuildSuite(
  suite: TaskSuiteFile,
  opts: RunSuiteOptions,
): Promise<BenchmarkRunReport> {
  if (!opts.client && !opts.clientFactory) {
    throw new DeckBuildError("runDeckBuildSuite requires either `client` or `clientFactory`")
  }

  const lang = opts.lang ?? DEFAULT_LANG
  const catalogDetail = opts.catalogDetail ?? DEFAULT_CATALOG_DETAIL
  const maxRepairs = Math.max(0, Math.floor(opts.maxRepairs ?? DEFAULT_MAX_REPAIRS))
  const temperature = opts.temperature ?? DEFAULT_TEMPERATURE
  const gamesPerOpponent = opts.gamesPerOpponent ?? DEFAULT_GAMES_PER_OPPONENT
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY
  const showOpponentDecklists = opts.showOpponentDecklists ?? false
  const evalBot = resolveSuiteEvalBot(opts)
  const evalMatches = Boolean(opts.evalMatches && evalBot !== "none")

  const matchEvaluator = evalMatches
    ? (opts.matchEvaluator ?? createMatchEvaluator(evalBot as "mock" | "random" | "baseline"))
    : undefined

  const tasks = opts.taskFilter
    ? suite.tasks.filter((t) => t.id === opts.taskFilter)
    : suite.tasks

  if (tasks.length === 0) {
    throw new DeckBuildError(
      opts.taskFilter
        ? `No task matched taskFilter "${opts.taskFilter}" in suite "${suite.name}"`
        : `Task suite "${suite.name}" contains no tasks`,
    )
  }

  const results: TaskRunResult[] = []
  for (const task of tasks) {
    const version = parseVersion(task.version)
    const pool = await loadVersionCardPool(version, lang)
    const seedDeck = task.kind === "optimize" ? decodeDeckSafe(task.seedDeckCode) : undefined
    const client = opts.clientFactory
      ? opts.clientFactory(task, pool, seedDeck)
      : opts.client!

    const result = await runDeckBuildTask(task, {
      client,
      lang,
      catalogDetail,
      maxRepairs,
      temperature,
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      evalMatches,
      ...(matchEvaluator ? { matchEvaluator } : {}),
      gamesPerOpponent,
      ...(opts.maxOpponents !== undefined ? { maxOpponents: opts.maxOpponents } : {}),
      concurrency,
      showOpponentDecklists,
      ...(opts.seedBase !== undefined ? { seedBase: opts.seedBase } : {}),
      ...(opts.compareSeed !== undefined ? { compareSeed: opts.compareSeed } : {}),
    })
    results.push(result)
  }

  const totalTasks = results.length
  const firstPassLegalCount = results.filter((r) => r.firstPassLegal).length
  const finalLegalCount = results.filter((r) => r.finalLegal).length
  const constraintPassCount = results.filter((r) => r.constraintsSatisfied).length
  const totalRepairs = results.reduce((sum, r) => sum + r.repairCount, 0)
  const staticResults = results
    .map((r) => r.staticEval)
    .filter((s): s is StaticEvalResult => s !== null)
  const totalUnusableWeapons = staticResults.reduce(
    (sum, s) => sum + s.metrics.unusableWeaponCount,
    0,
  )
  const optimizeNoOpCount = results.filter(
    (r) => r.kind === "optimize" && r.staticEval?.diffFromSeed?.isNoOp === true,
  ).length

  const now = new Date()
  const runId = `deck-build-${now.toISOString().replace(/[:.]/g, "-")}`
  const reportModel = opts.client?.model ?? results[0]?.model ?? "unknown"

  const report: BenchmarkRunReport = {
    schemaVersion: "0.1",
    runId,
    createdAt: now.toISOString(),
    suiteName: suite.name,
    model: reportModel,
    config: {
      lang,
      catalogDetail,
      maxRepairs,
      temperature,
      evalMatches,
      evalBot,
      gamesPerOpponent,
      concurrency,
      showOpponentDecklists,
      textSource: "offline-jsdoc-latest",
    },
    summary: {
      totalTasks,
      firstPassLegalRate: totalTasks > 0 ? firstPassLegalCount / totalTasks : 0,
      finalLegalRate: totalTasks > 0 ? finalLegalCount / totalTasks : 0,
      constraintPassRate: totalTasks > 0 ? constraintPassCount / totalTasks : 0,
      avgRepairs: totalTasks > 0 ? totalRepairs / totalTasks : 0,
      avgUnusableWeapons:
        staticResults.length > 0 ? totalUnusableWeapons / staticResults.length : 0,
      optimizeNoOpCount,
    },
    results,
  }

  if (opts.outDir) {
    await mkdir(opts.outDir, { recursive: true })
    await writeFile(join(opts.outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")
  }

  return report
}
