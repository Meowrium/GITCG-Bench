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
 * deck-build benchmark CLI.
 *
 * Usage:
 *   pnpm deck-build:run --tasks deck-build/tasks/v6.3.0-sample.json
 *     [--task <id>] [--model <m>] [--lang CHS|EN] [--catalog compact|minimal]
 *     [--max-repairs 2] [--temp 0.2] [--dry-run]
 *     [--eval-matches] [--eval-bot mock|random|baseline]
 *     [--games 2] [--max-opponents 3] [--concurrency 1] [--compare-seed]
 *     [--show-opponent-decklists] [--out <dir>] [--help]
 */

import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createMatchEvaluator } from "../eval-match"
import { runDeckBuildSuite, type RunSuiteOptions } from "../harness"
import { createDryRunLlmClient, createOpenAiClient } from "../llm-client"
import {
  DeckBuildError,
  type BenchmarkRunReport,
  type CatalogDetail,
  type CatalogLanguage,
  type TaskRunResult,
  type TaskSuiteFile,
} from "../types"

type EvalBotOption = "mock" | "random" | "baseline"

interface CliArgs {
  tasks: string
  taskId?: string
  model?: string
  lang: CatalogLanguage
  catalogDetail: CatalogDetail
  maxRepairs: number
  temperature: number
  dryRun: boolean
  evalMatches: boolean
  evalBot: EvalBotOption
  games: number
  maxOpponents: number
  concurrency: number
  compareSeed: boolean
  showOpponentDecklists: boolean
  outDir?: string
}

const DEFAULT_TASKS_PATH = "deck-build/tasks/v6.3.0-sample.json"

function printUsage(): void {
  console.log(
    [
      "Usage: pnpm deck-build:run [options]",
      "",
      "Options:",
      `  --tasks <path>            Task suite JSON path (default: ${DEFAULT_TASKS_PATH})`,
      "  --task <id>               Run only the task with this ID",
      "  --model <name>            LLM model name (overrides OPENAI_MODEL)",
      "  --lang CHS|EN             Catalog language (default: CHS)",
      "  --catalog compact|minimal Catalog detail level (default: compact)",
      "  --max-repairs <n>         Max repair attempts after initial call (default: 2)",
      "  --temp <n>                Sampling temperature (default: 0.2)",
      "  --dry-run                 Use deterministic offline dry-run LLM client",
      "  --eval-matches            Enable Tier 2 headless match evaluation (default: off)",
      "  --eval-bot <bot>          Match bot: mock | random | baseline (default: random)",
      "  --games <n>               Games per opponent (default: 2)",
      "  --max-opponents <n>       Max opponents evaluated per task (default: 3)",
      "  --concurrency <n>         Match evaluation concurrency (default: 1)",
      "  --compare-seed            For optimize tasks, also evaluate seed deck",
      "  --show-opponent-decklists Expand opponent deck codes into full decklists in prompts",
      "  --out <dir>               Write report.json into this directory",
      "  --help, -h                Show this help text",
    ].join("\n"),
  )
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index]
  if (value === undefined) {
    throw new DeckBuildError(`Missing value for ${flag}`)
  }
  return value
}

function parseNonNegativeInt(raw: string, flag: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new DeckBuildError(`${flag} must be a non-negative integer, got: ${raw}`)
  }
  return n
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new DeckBuildError(`${flag} must be a positive integer, got: ${raw}`)
  }
  return n
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    tasks: DEFAULT_TASKS_PATH,
    lang: "CHS",
    catalogDetail: "compact",
    maxRepairs: 2,
    temperature: 0.2,
    dryRun: false,
    evalMatches: false,
    evalBot: "random",
    games: 2,
    maxOpponents: 3,
    concurrency: 1,
    compareSeed: false,
    showOpponentDecklists: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === "--") continue
    switch (token) {
      case "--help":
      case "-h":
        printUsage()
        process.exit(0)
        break
      case "--tasks":
        args.tasks = requireValue(argv, ++i, token)
        break
      case "--task":
        args.taskId = requireValue(argv, ++i, token)
        break
      case "--model":
        args.model = requireValue(argv, ++i, token)
        break
      case "--lang": {
        const lang = requireValue(argv, ++i, token).toUpperCase()
        if (lang !== "CHS" && lang !== "EN") {
          throw new DeckBuildError(`--lang must be CHS or EN, got: ${lang}`)
        }
        args.lang = lang
        break
      }
      case "--catalog": {
        const detail = requireValue(argv, ++i, token).toLowerCase()
        if (detail !== "compact" && detail !== "minimal") {
          throw new DeckBuildError(`--catalog must be compact or minimal, got: ${detail}`)
        }
        args.catalogDetail = detail
        break
      }
      case "--max-repairs":
        args.maxRepairs = parseNonNegativeInt(requireValue(argv, ++i, token), token)
        break
      case "--temp": {
        const temp = Number(requireValue(argv, ++i, token))
        if (!Number.isFinite(temp) || temp < 0) {
          throw new DeckBuildError(`--temp must be a finite number >= 0, got: ${temp}`)
        }
        args.temperature = temp
        break
      }
      case "--dry-run":
        args.dryRun = true
        break
      case "--eval-matches":
        args.evalMatches = true
        break
      case "--eval-bot": {
        const bot = requireValue(argv, ++i, token).toLowerCase()
        if (bot !== "mock" && bot !== "random" && bot !== "baseline") {
          throw new DeckBuildError(`--eval-bot must be mock, random, or baseline, got: ${bot}`)
        }
        args.evalBot = bot
        break
      }
      case "--games":
        args.games = parsePositiveInt(requireValue(argv, ++i, token), token)
        break
      case "--max-opponents":
        args.maxOpponents = parsePositiveInt(requireValue(argv, ++i, token), token)
        break
      case "--concurrency":
        args.concurrency = parsePositiveInt(requireValue(argv, ++i, token), token)
        break
      case "--compare-seed":
        args.compareSeed = true
        break
      case "--show-opponent-decklists":
        args.showOpponentDecklists = true
        break
      case "--out":
        args.outDir = requireValue(argv, ++i, token)
        break
      default:
        throw new DeckBuildError(`Unknown argument: ${token}`)
    }
  }

  return args
}

function resolveTasksPath(rawPath: string): string {
  const candidates = [
    resolve(rawPath),
    resolve(process.cwd(), "packages/benchmark", rawPath),
    resolve(import.meta.dirname, "..", "..", "tasks", rawPath),
  ]
  if (rawPath === DEFAULT_TASKS_PATH) {
    candidates.push(resolve(import.meta.dirname, "..", "..", "tasks", "v6.3.0-sample.json"))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new DeckBuildError(`Task suite file not found: ${rawPath}`)
}

function loadSuite(filePath: string, taskId?: string): TaskSuiteFile {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"))
  if (!parsed || typeof parsed !== "object") {
    throw new DeckBuildError(`Invalid task suite JSON in ${filePath}`)
  }
  const suite = parsed as TaskSuiteFile
  if (suite.schemaVersion !== "0.1" || !Array.isArray(suite.tasks)) {
    throw new DeckBuildError(`Unsupported task suite format in ${filePath} (expected schemaVersion "0.1")`)
  }
  if (!taskId) return suite
  const filtered = suite.tasks.filter(task => task.id === taskId)
  if (filtered.length === 0) {
    throw new DeckBuildError(`Task ID "${taskId}" not found in ${filePath}`)
  }
  return { ...suite, tasks: filtered }
}

function formatPct(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function formatBool(value: boolean): string {
  return value ? "yes" : "no"
}

function printSummaryTable(report: BenchmarkRunReport): void {
  const hasMatches = report.results.some(r => r.matchEval !== undefined)
  const taskWidth = Math.max(8, ...report.results.map(r => r.taskId.length))

  const headers = [
    "Task".padEnd(taskWidth),
    "Kind".padEnd(8),
    "1stLegal".padEnd(8),
    "Legal".padEnd(5),
    "Constr".padEnd(6),
    "Rep".padEnd(3),
    "DeckCode",
    ...(hasMatches ? ["WinRate"] : []),
  ]

  console.log(`\n=== deck-build report: ${report.suiteName} (${report.model}) ===`)
  console.log(`  ${headers.join("  ")}`)
  console.log(`  ${"-".repeat(headers.join("  ").length + 12)}`)

  for (const r of report.results) {
    const codeDisplay = r.finalDeckCode ?? "(none)"
    const row = [
      r.taskId.padEnd(taskWidth),
      r.kind.padEnd(8),
      formatBool(r.firstPassLegal).padEnd(8),
      formatBool(r.finalLegal).padEnd(5),
      formatBool(r.constraintsSatisfied).padEnd(6),
      String(r.repairCount).padStart(3),
      codeDisplay,
      ...(hasMatches ? [r.matchEval ? formatPct(r.matchEval.overallWinRate) : "n/a"] : []),
    ]
    console.log(`  ${row.join("  ")}`)
  }

  const s = report.summary
  console.log("")
  console.log(
    `  Summary: tasks=${s.totalTasks} | 1stPass=${formatPct(s.firstPassLegalRate)} | ` +
      `finalLegal=${formatPct(s.finalLegalRate)} | constraints=${formatPct(s.constraintPassRate)} | ` +
      `avgRepairs=${s.avgRepairs.toFixed(2)} | avgUnusableWpn=${s.avgUnusableWeapons.toFixed(2)} | ` +
      `optNoOp=${s.optimizeNoOpCount}`,
  )

  const matchResults: TaskRunResult[] = report.results.filter(r => r.matchEval !== undefined)
  if (matchResults.length > 0) {
    console.log("  Match evaluation:")
    for (const r of matchResults) {
      const m = r.matchEval!
      const seedNote = m.seedComparison
        ? ` (seed=${formatPct(m.seedComparison.seedWinRate)}, delta=${m.seedComparison.delta >= 0 ? "+" : ""}${formatPct(m.seedComparison.delta)})`
        : ""
      console.log(`    ${r.taskId}: ${formatPct(m.overallWinRate)} over ${m.gamesPlayed} games [${m.evaluator}]${seedNote}`)
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const tasksPath = resolveTasksPath(args.tasks)
  const suite = loadSuite(tasksPath, args.taskId)
  const matchEvaluator = args.evalMatches ? createMatchEvaluator(args.evalBot) : undefined

  const options: RunSuiteOptions = {
    lang: args.lang,
    catalogDetail: args.catalogDetail,
    maxRepairs: args.maxRepairs,
    temperature: args.temperature,
    evalMatches: args.evalMatches,
    evalBot: args.evalMatches ? args.evalBot : "none",
    gamesPerOpponent: args.games,
    maxOpponents: args.maxOpponents,
    concurrency: args.concurrency,
    compareSeed: args.compareSeed,
    showOpponentDecklists: args.showOpponentDecklists,
    ...(args.outDir ? { outDir: resolve(args.outDir) } : {}),
    ...(matchEvaluator ? { matchEvaluator } : {}),
    ...(args.dryRun
      ? { clientFactory: (task, pool, seedDeck) => createDryRunLlmClient(task, pool, seedDeck) }
      : { client: createOpenAiClient({ model: args.model }) }),
  }

  const report = await runDeckBuildSuite(suite, options)
  printSummaryTable(report)

  if (args.outDir) {
    console.log(`\n  Saved report: ${join(resolve(args.outDir), "report.json")}`)
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
