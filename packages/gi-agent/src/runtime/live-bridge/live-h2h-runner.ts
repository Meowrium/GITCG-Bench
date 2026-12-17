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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * LiveH2hRunner — Direct head-to-head benchmark orchestrator pitting offline
 * compiled policies (`PlanPlayerIO`: GamePlanV1/V2 or General+Single portfolio)
 * against the real-time MCP decision pipeline (`LiveMcpBridge` + `llm-agent` /
 * `opencode` / `external`).
 *
 * Uses the exact same `@gi-tcg/core` seeding (`deriveGameSeeds`), seat pairing
 * (`expandBatchGameSlots`), and trace/summary formats as `plan:batch`.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import {
  CURRENT_VERSION,
  deriveGameSeeds,
  type DeckConfig,
  type Game,
  type PlayerIO,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { RpcRequest } from "@gi-tcg/typings"
import { SandboxRunner } from "../../sandbox/runner.js"
import {
  aggregateTraceSummaries,
  assertOpponentAlignment,
  expandBatchGameSlots,
  loadPlanWithValidation,
  resolveBatchGameVersion,
  resolveOpponentDeckCode,
  type BatchGameSlot,
  type PlanBatchGameRow,
  type PlanBatchSeatReading,
  type PlanBatchSeatRecord,
  type PlanBatchSummary,
} from "../plan-oneshot/batch-runner.js"
import { cardCountMapOf } from "../plan-oneshot/fields.js"
import type { AnyGamePlanV1V2 } from "../plan-oneshot/game-plan-v2.js"
import { PlanPlayerIO } from "../plan-oneshot/plan-player-io.js"
import { loadPortfolioWithValidation, routeSingle, type PortfolioRouting, type ResolvedPortfolio } from "../plan-oneshot/portfolio.js"
import type { SearchGateConfig } from "../plan-oneshot/search-gate.js"
import type { SpendGateConfig } from "../plan-oneshot/spend-gate.js"
import type { PlanTraceFile, PlanTraceSeedPoolTag } from "../plan-oneshot/trace.js"
import { parseGameVersion } from "../plan-oneshot/version.js"
import {
  emptyLiveLlmJsonlMetrics,
  launchLiveAgentProcess,
  parseLiveLlmJsonlMetrics,
  type LiveLlmJsonlMetrics,
  type LiveOpponentBackendConfig,
} from "./live-agent-launcher.js"
import { LiveMcpBridge, type LiveBridgeMetrics } from "./live-mcp-bridge.js"

// ── Config Types ────────────────────────────────────────────────────────────

export interface LiveH2hMatchupConfig {
  id?: string
  label?: string
  planFile?: string
  portfolio?: string
  opponentDeckCode?: string
  opponentDeckLabel?: string
  games: number
  seedBase: number
  seeds?: number[]
  seedPool?: PlanTraceSeedPoolTag
  alternateFirstPlayer?: boolean
  seatPairs?: boolean
  initialPlanSide?: 0 | 1
  gameVersion?: string
  force?: boolean
  concurrency?: number
  basePort?: number
  traceSignatures?: "full" | "lean"
  searchGate?: SearchGateConfig
  spendGate?: SpendGateConfig
  outDir: string
  live: LiveOpponentBackendConfig
}

export interface LiveH2hSuiteMatchupEntry {
  id: string
  label?: string
  planFile?: string
  portfolio?: string
  opponentDeckCode?: string
  opponentDeckLabel?: string
  games: number
  seedBase: number
  seeds?: number[]
  seedPool?: PlanTraceSeedPoolTag
  alternateFirstPlayer?: boolean
  seatPairs?: boolean
  initialPlanSide?: 0 | 1
  gameVersion?: string
  force?: boolean
  concurrency?: number
  basePort?: number
  traceSignatures?: "full" | "lean"
  searchGate?: SearchGateConfig
  spendGate?: SpendGateConfig
  outDir?: string
  live?: Partial<LiveOpponentBackendConfig>
}

export interface LiveH2hSuiteConfig {
  suiteId?: string
  gameVersion?: string
  force?: boolean
  concurrency?: number
  basePort?: number
  traceSignatures?: "full" | "lean"
  outDir: string
  live: LiveOpponentBackendConfig
  matchups: LiveH2hSuiteMatchupEntry[]
}

export interface LiveH2hConfigValidation {
  kind: "single" | "suite" | null
  errors: string[]
  warnings: string[]
}

// ── Result & Report Types ───────────────────────────────────────────────────

export interface LiveH2hGameRow {
  gameDir: string
  index: number
  seed: number
  planSide: 0 | 1
  liveSide: 0 | 1
  winner: 0 | 1 | null
  compiledWon: boolean
  liveWon: boolean
  isDraw: boolean
  rounds: number
  coverage: number
  choiceCoverage: number | null
  fallbackRate: number
  gameWallMs: number
  compiledDecisionMs: number
  liveDecisionMs: number
  liveDecisions: number
  liveIoErrors: number
  liveRejectedCommands: number
  llmMetrics: LiveLlmJsonlMetrics
  error: string | null
}

export interface LiveH2hPairedSeatSummary {
  totalSeeds: number
  completeSeeds: number
  compiledSweep: number
  split: number
  liveSweep: number
  incomplete: number
  meanPairedWinRateDiff: number | null
}

export interface LiveH2hMatchupSummary {
  schemaVersion: "plan-vs-live-h2h/1"
  generatedAt: string
  matchupId: string
  label: string
  gameVersion: Version
  planId: string
  portfolioId: string | null
  routing: PortfolioRouting | null
  compiledDeckCode: string
  opponentDeckCode: string
  opponentDeckLabel: string
  liveBackend: {
    mode: LiveOpponentBackendConfig["mode"]
    model: string | null
    toolExposureMode: string | null
  }
  games: number
  completedGames: number
  errorGames: number
  winsCompiled: number
  winsLive: number
  draws: number
  compiledWinRate: number
  compiledWinRateCi95: [number, number]
  liveWinRate: number
  liveWinRateCi95: [number, number]
  perSeat: PlanBatchSeatReading
  pairedSeatSummary: LiveH2hPairedSeatSummary
  avgRounds: number
  avgCoverage: number
  avgChoiceCoverage: number | null
  fallbackRate: number
  medianGameWallMs: number | null
  medianCompiledDecisionMs: number | null
  medianLiveDecisionMs: number | null
  totalLlmCalls: number
  medianLlmCallsPerGame: number | null
  totalPromptTokens: number
  totalCompletionTokens: number
  totalTokens: number
  totalCachedTokens: number
  totalReasoningTokens: number
  medianTokensPerGame: number | null
  totalToolCalls: number
  totalToolErrors: number
  totalAutoRemediations: number
  totalLiveIoErrors: number
  totalLiveRejectedCommands: number
  perGame: LiveH2hGameRow[]
}

export interface LiveH2hSuiteSummary {
  schemaVersion: "plan-vs-live-h2h-suite/1"
  generatedAt: string
  suiteId: string
  gameVersion: Version
  outDir: string
  liveBackend: {
    mode: LiveOpponentBackendConfig["mode"]
    model: string | null
  }
  totalMatchups: number
  totalGames: number
  errorGames: number
  winsCompiled: number
  winsLive: number
  draws: number
  compiledWinRate: number
  compiledWinRateCi95: [number, number]
  medianCompiledDecisionMs: number | null
  medianLiveDecisionMs: number | null
  totalLlmCalls: number
  totalTokens: number
  totalToolErrors: number
  matchups: LiveH2hMatchupSummary[]
}

export interface LiveH2hDryRunPlan {
  kind: "single" | "suite"
  valid: boolean
  errors: string[]
  warnings: string[]
  plannedMatchups: Array<{
    id: string
    label: string
    gameVersion: Version
    compiledDeckCode: string
    opponentDeckCode: string
    routing: PortfolioRouting | null
    games: number
    seatPairs: boolean
    alternateFirstPlayer: boolean
    liveMode: LiveOpponentBackendConfig["mode"]
    liveModel: string | null
    outDir: string
    slots: BatchGameSlot[]
  }>
  totalGames: number
}

export interface RunLiveH2hOptions {
  force?: boolean
  allowOpponentMismatch?: boolean
  baseDir?: string
  repoRoot?: string
  onGameDone?: (line: string) => void
  onBridgeReady?: (ctx: { bridge: LiveMcpBridge; slot: BatchGameSlot; gameDir: string }) => void | Promise<void>
}

// ── Validation ──────────────────────────────────────────────────────────────

const LIVE_MODES = ["llm-agent", "opencode", "external"] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function validateLiveBackendFields(
  live: unknown,
  prefix: string,
  errors: string[],
  allowInherit: boolean = false,
): void {
  if (live === undefined) {
    if (!allowInherit) errors.push(`${prefix} is required`)
    return
  }
  if (!isPlainObject(live)) {
    errors.push(`${prefix} must be an object`)
    return
  }
  const mode = live.mode
  if (mode !== undefined && (typeof mode !== "string" || !(LIVE_MODES as readonly string[]).includes(mode))) {
    errors.push(`${prefix}.mode must be one of ${LIVE_MODES.join(" | ")}, got ${JSON.stringify(mode)}`)
  } else if (mode === undefined && !allowInherit) {
    errors.push(`${prefix}.mode is required (${LIVE_MODES.join(" | ")})`)
  }
  if (mode === "llm-agent") {
    if (typeof live.model !== "string" || live.model.trim().length === 0) {
      errors.push(`${prefix}.model must be a non-empty string when mode="llm-agent"`)
    }
  }
  if (live.toolExposureMode !== undefined
    && live.toolExposureMode !== "direct-action"
    && live.toolExposureMode !== "fragmented-decision") {
    errors.push(`${prefix}.toolExposureMode must be "direct-action" | "fragmented-decision"`)
  }
  if (live.agentTimeoutMs !== undefined
    && (typeof live.agentTimeoutMs !== "number" || !Number.isInteger(live.agentTimeoutMs) || live.agentTimeoutMs < 0)) {
    errors.push(`${prefix}.agentTimeoutMs must be a non-negative integer`)
  }
}

function validateMatchupFields(
  m: Record<string, unknown>,
  prefix: string,
  errors: string[],
  requireOutDir: boolean,
): void {
  const hasPlan = typeof m.planFile === "string" && m.planFile.length > 0
  const hasPortfolio = typeof m.portfolio === "string" && m.portfolio.length > 0
  if (m.planFile !== undefined && (typeof m.planFile !== "string" || m.planFile.length === 0)) {
    errors.push(`${prefix}.planFile must be a non-empty string`)
  }
  if (m.portfolio !== undefined && (typeof m.portfolio !== "string" || m.portfolio.length === 0)) {
    errors.push(`${prefix}.portfolio must be a non-empty string`)
  }
  if (hasPlan === hasPortfolio) {
    errors.push(`${prefix} must specify exactly one of "planFile" or "portfolio"`)
  }
  if (typeof m.games !== "number" || !Number.isInteger(m.games) || m.games < 1) {
    errors.push(`${prefix}.games must be a positive integer`)
  }
  if (typeof m.seedBase !== "number" || !Number.isInteger(m.seedBase)) {
    errors.push(`${prefix}.seedBase must be an integer`)
  }
  if (m.alternateFirstPlayer !== undefined && typeof m.alternateFirstPlayer !== "boolean") {
    errors.push(`${prefix}.alternateFirstPlayer must be a boolean`)
  }
  if (m.seatPairs !== undefined && typeof m.seatPairs !== "boolean") {
    errors.push(`${prefix}.seatPairs must be a boolean`)
  } else if (m.seatPairs === true) {
    if (m.alternateFirstPlayer !== true) {
      errors.push(`${prefix}.seatPairs=true requires alternateFirstPlayer=true`)
    }
    if (typeof m.games === "number" && Number.isInteger(m.games) && m.games >= 1 && m.games % 2 !== 0) {
      errors.push(`${prefix}.seatPairs=true requires even games`)
    }
  }
  if (m.initialPlanSide !== undefined && m.initialPlanSide !== 0 && m.initialPlanSide !== 1) {
    errors.push(`${prefix}.initialPlanSide must be 0 or 1`)
  }
  if (m.initialPlanSide !== undefined && (m.seatPairs === true || m.alternateFirstPlayer === true)) {
    errors.push(`${prefix}.initialPlanSide cannot be combined with alternateFirstPlayer or seatPairs`)
  }
  let seedsLen: number | null = null
  if (m.seeds !== undefined) {
    if (!Array.isArray(m.seeds) || m.seeds.length === 0) {
      errors.push(`${prefix}.seeds must be a non-empty array`)
    } else if (!m.seeds.every((s) => typeof s === "number" && Number.isSafeInteger(s))) {
      errors.push(`${prefix}.seeds elements must be safe integers`)
    } else if (new Set(m.seeds).size !== m.seeds.length) {
      errors.push(`${prefix}.seeds must not contain duplicate seeds`)
    } else {
      seedsLen = m.seeds.length
    }
  }
  if (m.seedPool !== undefined) {
    if (m.seeds === undefined) {
      errors.push(`${prefix}.seedPool requires ${prefix}.seeds`)
    }
    if (!isPlainObject(m.seedPool)) {
      errors.push(`${prefix}.seedPool must be an object`)
    } else {
      const sp = m.seedPool
      if (typeof sp.poolId !== "string" || sp.poolId.length === 0) {
        errors.push(`${prefix}.seedPool.poolId must be a non-empty string`)
      }
      if (sp.pool !== "evidence" && sp.pool !== "rating" && sp.pool !== "heldout") {
        errors.push(`${prefix}.seedPool.pool must be evidence|rating|heldout`)
      }
      if (typeof sp.deriveVersion !== "number" || !Number.isInteger(sp.deriveVersion) || sp.deriveVersion < 1) {
        errors.push(`${prefix}.seedPool.deriveVersion must be a positive integer`)
      }
      if (typeof sp.frozenAt !== "string" || Number.isNaN(Date.parse(sp.frozenAt))) {
        errors.push(`${prefix}.seedPool.frozenAt must be a valid ISO timestamp`)
      }
    }
  }
  if (seedsLen !== null && typeof m.games === "number" && Number.isInteger(m.games) && m.games >= 1) {
    const expected = m.seatPairs === true ? 2 * seedsLen : seedsLen
    if (m.games !== expected) {
      errors.push(`${prefix}.games must equal ${m.seatPairs === true ? "2 * " : ""}seeds.length (${expected})`)
    }
  }
  if (m.opponentDeckCode !== undefined && (typeof m.opponentDeckCode !== "string" || m.opponentDeckCode.length === 0)) {
    errors.push(`${prefix}.opponentDeckCode must be a non-empty string`)
  }
  if (m.gameVersion !== undefined) {
    if (typeof m.gameVersion !== "string") {
      errors.push(`${prefix}.gameVersion must be a version string`)
    } else {
      try {
        parseGameVersion(m.gameVersion)
      } catch (e) {
        errors.push(`${prefix}.gameVersion invalid: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  if (m.concurrency !== undefined && (typeof m.concurrency !== "number" || !Number.isInteger(m.concurrency) || m.concurrency < 1)) {
    errors.push(`${prefix}.concurrency must be a positive integer`)
  }
  if (m.basePort !== undefined && (typeof m.basePort !== "number" || !Number.isInteger(m.basePort) || m.basePort < 0 || m.basePort > 65535)) {
    errors.push(`${prefix}.basePort must be an integer between 0 and 65535`)
  }
  if (m.traceSignatures !== undefined && m.traceSignatures !== "full" && m.traceSignatures !== "lean") {
    errors.push(`${prefix}.traceSignatures must be "full" | "lean"`)
  }
  if (requireOutDir && (typeof m.outDir !== "string" || m.outDir.length === 0)) {
    errors.push(`${prefix}.outDir is required`)
  } else if (!requireOutDir && m.outDir !== undefined && (typeof m.outDir !== "string" || m.outDir.length === 0)) {
    errors.push(`${prefix}.outDir must be a non-empty string if provided`)
  }
}

export function validateLiveH2hConfig(raw: unknown): LiveH2hConfigValidation {
  const errors: string[] = []
  const warnings: string[] = []
  if (!isPlainObject(raw)) {
    return { kind: null, errors: ["config must be a JSON object"], warnings }
  }

  if (raw.matchups !== undefined) {
    if (!Array.isArray(raw.matchups) || raw.matchups.length === 0) {
      errors.push("config.matchups must be a non-empty array")
    }
    if (typeof raw.outDir !== "string" || raw.outDir.length === 0) {
      errors.push("config.outDir is required")
    }
    if (raw.gameVersion !== undefined) {
      if (typeof raw.gameVersion !== "string") {
        errors.push("config.gameVersion must be a version string")
      } else {
        try {
          parseGameVersion(raw.gameVersion)
        } catch (e) {
          errors.push(`config.gameVersion invalid: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }
    if (raw.concurrency !== undefined && (typeof raw.concurrency !== "number" || !Number.isInteger(raw.concurrency) || raw.concurrency < 1)) {
      errors.push("config.concurrency must be a positive integer")
    }
    if (raw.basePort !== undefined && (typeof raw.basePort !== "number" || !Number.isInteger(raw.basePort) || raw.basePort < 0 || raw.basePort > 65535)) {
      errors.push("config.basePort must be an integer between 0 and 65535")
    }
    validateLiveBackendFields(raw.live, "config.live", errors, false)
    if (Array.isArray(raw.matchups)) {
      const seenIds = new Set<string>()
      raw.matchups.forEach((entry, idx) => {
        const prefix = `config.matchups[${idx}]`
        if (!isPlainObject(entry)) {
          errors.push(`${prefix} must be an object`)
          return
        }
        if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
          errors.push(`${prefix}.id must be a non-empty string`)
        } else if (seenIds.has(entry.id)) {
          errors.push(`${prefix}.id duplicate "${entry.id}"`)
        } else {
          seenIds.add(entry.id)
        }
        validateMatchupFields(entry, prefix, errors, false)
        if (entry.live !== undefined) {
          validateLiveBackendFields(entry.live, `${prefix}.live`, errors, true)
        }
      })
    }
    return { kind: "suite", errors, warnings }
  }

  validateMatchupFields(raw, "config", errors, true)
  validateLiveBackendFields(raw.live, "config.live", errors, false)
  return { kind: "single", errors, warnings }
}

// ── Statistics & Formatting ─────────────────────────────────────────────────

export function wilson95Interval(wins: number, total: number): [number, number] {
  if (total <= 0) return [0, 0]
  const z = 1.959963984540054
  const p = wins / total
  const z2 = z * z
  const denom = 1 + z2 / total
  const center = (p + z2 / (2 * total)) / denom
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom
  return [Math.max(0, center - half), Math.min(1, center + half)]
}

export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function summarizePairedSeeds(perGame: readonly LiveH2hGameRow[]): LiveH2hPairedSeatSummary {
  const bySeed = new Map<number, { side0?: LiveH2hGameRow; side1?: LiveH2hGameRow }>()
  for (const row of perGame) {
    const bucket = bySeed.get(row.seed) ?? {}
    if (row.planSide === 0) bucket.side0 = row
    else bucket.side1 = row
    bySeed.set(row.seed, bucket)
  }

  let completeSeeds = 0
  let compiledSweep = 0
  let split = 0
  let liveSweep = 0
  let incomplete = 0
  const pairedDiffs: number[] = []

  for (const { side0, side1 } of bySeed.values()) {
    if (!side0 || !side1 || side0.error !== null || side1.error !== null) {
      incomplete += 1
      continue
    }
    completeSeeds += 1
    const cWins = (side0.compiledWon ? 1 : 0) + (side1.compiledWon ? 1 : 0)
    const lWins = (side0.liveWon ? 1 : 0) + (side1.liveWon ? 1 : 0)
    if (cWins === 2) compiledSweep += 1
    else if (lWins === 2) liveSweep += 1
    else split += 1
    pairedDiffs.push((cWins - lWins) / 2)
  }

  return {
    totalSeeds: bySeed.size,
    completeSeeds,
    compiledSweep,
    split,
    liveSweep,
    incomplete,
    meanPairedWinRateDiff: pairedDiffs.length > 0
      ? pairedDiffs.reduce((a, b) => a + b, 0) / pairedDiffs.length
      : null,
  }
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`
}

function fmtSec(ms: number | null): string {
  if (ms === null) return "—"
  return `${(ms / 1000).toFixed(2)}s`
}

function fmtTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

export function formatLiveH2hSuiteReportMarkdown(suite: LiveH2hSuiteSummary): string {
  const lines: string[] = [
    `# Compiled Policy vs Live MCP Agent H2H Report`,
    ``,
    `- **Suite ID**: \`${suite.suiteId}\``,
    `- **Game Version**: \`${suite.gameVersion}\``,
    `- **Live Backend**: \`${suite.liveBackend.mode}\`${suite.liveBackend.model ? ` (\`${suite.liveBackend.model}\`)` : ""}`,
    `- **Total Games**: ${suite.totalGames} (errors=${suite.errorGames})`,
    `- **Overall Compiled Record**: ${suite.winsCompiled}W / ${suite.winsLive}L / ${suite.draws}D (${fmtPct(suite.compiledWinRate)}, 95% CI [${fmtPct(suite.compiledWinRateCi95[0])}, ${fmtPct(suite.compiledWinRateCi95[1])}])`,
    `- **Median Decision Wall**: Compiled=${fmtSec(suite.medianCompiledDecisionMs)}, Live=${fmtSec(suite.medianLiveDecisionMs)}`,
    `- **Live LLM Usage**: ${suite.totalLlmCalls} calls, ${fmtTokens(suite.totalTokens)} tokens, ${suite.totalToolErrors} tool errors`,
    ``,
    `## Per-Matchup Results`,
    ``,
    `| Matchup | Games | W-D-L (Compiled) | Compiled WR [95% CI] | Seat0 / Seat1 WR | Med. Compiled Wall | Med. Live Wall | Live Calls | Live Tokens | Tool Err |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|`,
  ]

  for (const m of suite.matchups) {
    const s0Wr = m.perSeat.side0.games > 0 ? fmtPct(m.perSeat.side0.wins / m.perSeat.side0.games) : "—"
    const s1Wr = m.perSeat.side1.games > 0 ? fmtPct(m.perSeat.side1.wins / m.perSeat.side1.games) : "—"
    lines.push(
      `| ${m.matchupId} | ${m.games} | ${m.winsCompiled}-${m.draws}-${m.winsLive} | ${fmtPct(m.compiledWinRate)} [${fmtPct(m.compiledWinRateCi95[0])}, ${fmtPct(m.compiledWinRateCi95[1])}] | ${s0Wr} / ${s1Wr} | ${fmtSec(m.medianCompiledDecisionMs)} | ${fmtSec(m.medianLiveDecisionMs)} | ${m.totalLlmCalls} | ${fmtTokens(m.totalTokens)} | ${m.totalToolErrors} |`,
    )
  }

  lines.push(
    ``,
    `## LaTeX Snippet (\`nesy-fm-2027\`)`,
    ``,
    "```latex",
    `\\begin{tabular}{@{}lcccccc@{}}`,
    `\\toprule`,
    `Matchup & $n$ & W--D--L & Compiled WR [95\\% CI] & Med.\\ Comp.\\ (s) & Med.\\ Live (s) & Calls / Tokens \\\\`,
    `\\midrule`,
  )
  for (const m of suite.matchups) {
    const compS = m.medianCompiledDecisionMs !== null ? (m.medianCompiledDecisionMs / 1000).toFixed(2) : "---"
    const liveS = m.medianLiveDecisionMs !== null ? (m.medianLiveDecisionMs / 1000).toFixed(1) : "---"
    const callsPerGame = m.completedGames > 0 ? (m.totalLlmCalls / m.completedGames).toFixed(1) : "---"
    lines.push(
      `\\texttt{${m.matchupId}} & ${m.games} & ${m.winsCompiled}-${m.draws}-${m.winsLive} & ${fmtPct(m.compiledWinRate).replace("%", "\\%")} [${fmtPct(m.compiledWinRateCi95[0]).replace("%", "")}, ${fmtPct(m.compiledWinRateCi95[1]).replace("%", "")}] & ${compS} & ${liveS} & ${callsPerGame} / ${fmtTokens(m.totalTokens)} \\\\`,
    )
  }
  lines.push(
    `\\bottomrule`,
    `\\end{tabular}`,
    "```",
    ``,
  )
  return lines.join("\n")
}

// ── Internal Helpers ────────────────────────────────────────────────────────

function resolvePath(baseDir: string, targetPath: string): string {
  return resolve(baseDir, targetPath)
}

function mergeLiveBackendConfig(
  base: LiveOpponentBackendConfig,
  override?: Partial<LiveOpponentBackendConfig>,
): LiveOpponentBackendConfig {
  if (!override) return base
  return { ...base, ...override } as LiveOpponentBackendConfig
}

function modelLabelOfLive(live: LiveOpponentBackendConfig): string | null {
  if (live.mode === "llm-agent") return live.model
  if (live.mode === "opencode") return live.model ?? null
  return null
}

function toolExposureOfLive(live: LiveOpponentBackendConfig): string | null {
  if (live.mode === "llm-agent" || live.mode === "opencode") {
    return live.toolExposureMode ?? "direct-action"
  }
  return null
}

function liveOpponentLabelOf(live: LiveOpponentBackendConfig): string {
  const model = modelLabelOfLive(live)
  return model ? `live:${live.mode}:${model}` : `live:${live.mode}`
}

function wrapIoWithDecisionTiming(io: PlayerIO): { io: PlayerIO; getDecisionMs: () => number } {
  let decisionMs = 0
  const proxy = new Proxy(io, {
    get(target, property) {
      if (property === "rpc") {
        return async (request: RpcRequest) => {
          const started = performance.now()
          try {
            return await target.rpc(request)
          } finally {
            decisionMs += performance.now() - started
          }
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  return { io: proxy, getDecisionMs: () => Math.round(decisionMs) }
}

function perSeatFromRows(rows: readonly LiveH2hGameRow[]): PlanBatchSeatReading {
  const side0: PlanBatchSeatRecord = { games: 0, wins: 0, losses: 0, draws: 0 }
  const side1: PlanBatchSeatRecord = { games: 0, wins: 0, losses: 0, draws: 0 }
  for (const r of rows) {
    const bucket = r.planSide === 0 ? side0 : side1
    bucket.games += 1
    if (r.winner === null) bucket.draws += 1
    else if (r.winner === r.planSide) bucket.wins += 1
    else bucket.losses += 1
  }
  return { side0, side1 }
}

function patchPlanBatchSummaryForLive(
  base: PlanBatchSummary,
  rows: readonly LiveH2hGameRow[],
  config: Pick<LiveH2hMatchupConfig, "seeds" | "seedPool" | "seatPairs">,
): PlanBatchSummary {
  const wins = rows.filter((r) => r.compiledWon).length
  const losses = rows.filter((r) => r.liveWon).length
  const draws = rows.filter((r) => r.isDraw).length
  const total = Math.max(1, rows.length)
  const perGame: PlanBatchGameRow[] = base.perGame.map((row, idx) => {
    const actual = rows[idx]
    if (!actual) return row
    return {
      ...row,
      seed: actual.seed,
      planSide: actual.planSide,
      winner: actual.winner,
    }
  })
  return {
    ...base,
    ...(config.seeds !== undefined ? { seeds: [...config.seeds] } : {}),
    ...(config.seedPool !== undefined ? { seedPool: config.seedPool } : {}),
    wins,
    losses,
    draws,
    winRate: wins / total,
    ...(config.seatPairs === true ? { seatPairs: true as const, perSeat: perSeatFromRows(rows) } : {}),
    perGame,
  }
}

interface LoadedCompiledSide {
  plan: AnyGamePlanV1V2
  portfolio?: ResolvedPortfolio
  opponentDeckCode: string
  gameVersion: Version
  routedLabel: string | null
  routedPlan: AnyGamePlanV1V2 | null
  routing: PortfolioRouting | null
}

async function loadCompiledSide(
  cfg: Pick<LiveH2hMatchupConfig, "planFile" | "portfolio" | "opponentDeckCode" | "gameVersion" | "force">,
  opts: { baseDir: string; force: boolean; allowOpponentMismatch: boolean },
): Promise<LoadedCompiledSide> {
  const force = cfg.force === true || opts.force
  let plan: AnyGamePlanV1V2
  let portfolio: ResolvedPortfolio | undefined
  if (cfg.portfolio !== undefined) {
    const loaded = await loadPortfolioWithValidation(resolvePath(opts.baseDir, cfg.portfolio), { force })
    portfolio = loaded.portfolio
    plan = portfolio.general
  } else if (cfg.planFile !== undefined) {
    plan = await loadPlanWithValidation(resolvePath(opts.baseDir, cfg.planFile))
  } else {
    throw new Error("Either planFile or portfolio is required")
  }

  const oppDeckCode = resolveOpponentDeckCode(plan, cfg.opponentDeckCode)
  if (!opts.allowOpponentMismatch) {
    assertOpponentAlignment(plan, oppDeckCode)
  }

  const planGameVersion = portfolio
    ? portfolio.commonGameVersion
    : (plan.context.gameVersion as Version | undefined)
  const { gameVersion } = resolveBatchGameVersion(
    cfg.gameVersion as Version | undefined,
    planGameVersion,
    { force },
  )

  const routed = portfolio ? routeSingle(portfolio, oppDeckCode) : null
  if (routed) {
    assertOpponentAlignment(routed.plan, oppDeckCode)
  }
  const routing: PortfolioRouting | null = portfolio
    ? (routed ? `single:${routed.label}` : "general-only")
    : null

  return {
    plan,
    portfolio,
    opponentDeckCode: oppDeckCode,
    gameVersion,
    routedLabel: routed?.label ?? null,
    routedPlan: routed?.plan ?? null,
    routing,
  }
}

// ── Public Dry-Run ──────────────────────────────────────────────────────────

function expandMatchupSlots(cfg: Pick<LiveH2hMatchupConfig, "games" | "seedBase" | "alternateFirstPlayer" | "seatPairs" | "seeds" | "initialPlanSide">): BatchGameSlot[] {
  const slots = expandBatchGameSlots({
    games: cfg.games,
    seedBase: cfg.seedBase,
    alternateFirstPlayer: cfg.alternateFirstPlayer,
    seatPairs: cfg.seatPairs,
    seeds: cfg.seeds,
  })
  if (cfg.initialPlanSide !== undefined) {
    return slots.map((s) => ({ ...s, planSide: cfg.initialPlanSide! }))
  }
  return slots
}

export async function planLiveH2hDryRun(
  configPath: string,
  opts?: { force?: boolean; allowOpponentMismatch?: boolean; baseDir?: string },
): Promise<LiveH2hDryRunPlan> {
  const absConfigPath = resolve(configPath)
  const raw = JSON.parse(await readFile(absConfigPath, "utf-8")) as unknown
  const validation = validateLiveH2hConfig(raw)
  const errors = [...validation.errors]
  const warnings = [...validation.warnings]
  if (validation.kind === null || errors.length > 0) {
    return {
      kind: validation.kind ?? "single",
      valid: false,
      errors,
      warnings,
      plannedMatchups: [],
      totalGames: 0,
    }
  }

  const baseDir = opts?.baseDir ?? process.cwd()
  const force = opts?.force === true
  const allowOpponentMismatch = opts?.allowOpponentMismatch === true

  if (validation.kind === "single") {
    const cfg = raw as LiveH2hMatchupConfig
    const loaded = await loadCompiledSide(cfg, { baseDir, force, allowOpponentMismatch })
    const slots = expandMatchupSlots(cfg)
    return {
      kind: "single",
      valid: true,
      errors,
      warnings,
      plannedMatchups: [
        {
          id: cfg.id ?? "single",
          label: cfg.label ?? cfg.id ?? "single",
          gameVersion: loaded.gameVersion,
          compiledDeckCode: loaded.plan.context.deckCode,
          opponentDeckCode: loaded.opponentDeckCode,
          routing: loaded.routing,
          games: cfg.games,
          seatPairs: cfg.seatPairs === true,
          alternateFirstPlayer: cfg.alternateFirstPlayer === true,
          liveMode: cfg.live.mode,
          liveModel: modelLabelOfLive(cfg.live),
          outDir: cfg.outDir,
          slots,
        },
      ],
      totalGames: slots.length,
    }
  }

  const suite = raw as LiveH2hSuiteConfig
  const plannedMatchups: LiveH2hDryRunPlan["plannedMatchups"] = []
  let totalGames = 0
  for (const entry of suite.matchups) {
    const mergedLive = mergeLiveBackendConfig(suite.live, entry.live)
    const mergedCfg: LiveH2hMatchupConfig = {
      ...entry,
      gameVersion: entry.gameVersion ?? suite.gameVersion,
      force: entry.force ?? suite.force,
      concurrency: entry.concurrency ?? suite.concurrency,
      basePort: entry.basePort ?? suite.basePort,
      traceSignatures: entry.traceSignatures ?? suite.traceSignatures,
      outDir: entry.outDir ?? join(suite.outDir, entry.id),
      live: mergedLive,
    }
    const loaded = await loadCompiledSide(mergedCfg, { baseDir, force, allowOpponentMismatch })
    const slots = expandMatchupSlots(mergedCfg)
    totalGames += slots.length
    plannedMatchups.push({
      id: entry.id,
      label: entry.label ?? entry.id,
      gameVersion: loaded.gameVersion,
      compiledDeckCode: loaded.plan.context.deckCode,
      opponentDeckCode: loaded.opponentDeckCode,
      routing: loaded.routing,
      games: mergedCfg.games,
      seatPairs: mergedCfg.seatPairs === true,
      alternateFirstPlayer: mergedCfg.alternateFirstPlayer === true,
      liveMode: mergedLive.mode,
      liveModel: modelLabelOfLive(mergedLive),
      outDir: mergedCfg.outDir,
      slots,
    })
  }

  return {
    kind: "suite",
    valid: true,
    errors,
    warnings,
    plannedMatchups,
    totalGames,
  }
}

// ── Execution ───────────────────────────────────────────────────────────────

export async function runLiveH2hMatchup(
  config: LiveH2hMatchupConfig,
  options?: RunLiveH2hOptions,
): Promise<LiveH2hMatchupSummary> {
  const validation = validateLiveH2hConfig(config)
  if (validation.errors.length > 0) {
    throw new Error(`Invalid LiveH2hMatchupConfig:\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`)
  }

  const baseDir = options?.baseDir ?? process.cwd()
  const force = options?.force === true || config.force === true
  const allowOpponentMismatch = options?.allowOpponentMismatch === true
  const loaded = await loadCompiledSide(config, { baseDir, force, allowOpponentMismatch })
  const gameData = getData(loaded.gameVersion)
  const planDeck = DEFAULT_ASSETS_MANAGER.decode(loaded.plan.context.deckCode) as DeckConfig
  const oppDeck = DEFAULT_ASSETS_MANAGER.decode(loaded.opponentDeckCode) as DeckConfig
  const oppDeckCards = cardCountMapOf(oppDeck.cards)
  const slots = expandMatchupSlots(config)

  const outDirAbs = resolvePath(baseDir, config.outDir)
  await mkdir(outDirAbs, { recursive: true })
  await writeFile(join(outDirAbs, "plan.side0.json"), `${JSON.stringify(loaded.plan, null, 2)}\n`, "utf-8")
  if (loaded.portfolio && loaded.routing) {
    const p = loaded.portfolio
    const archive = {
      ...p.manifest,
      portfolioId: p.portfolioId,
      resolved: {
        generalId: p.generalId,
        singles: Object.fromEntries(
          p.singles.map((s) => [s.label, { opponentDeckCode: s.opponentDeckCode, planId: s.planId }]),
        ),
      },
      routing: loaded.routing,
    }
    await writeFile(join(outDirAbs, "portfolio.side0.json"), `${JSON.stringify(archive, null, 2)}\n`, "utf-8")
  }

  const runner = new SandboxRunner()
  const traces: PlanTraceFile[] = new Array(slots.length)
  const rows: LiveH2hGameRow[] = new Array(slots.length)
  const liveLabel = liveOpponentLabelOf(config.live)
  const matchupId = config.id ?? "live-h2h"

  const runSlot = async (slot: BatchGameSlot): Promise<void> => {
    const { index, seed, planSide } = slot
    const liveSide = (1 - planSide) as 0 | 1
    const derivation = deriveGameSeeds(seed)
    const gameDirName = `game-${String(index + 1).padStart(4, "0")}`
    const gameDirAbs = join(outDirAbs, gameDirName)
    await mkdir(gameDirAbs, { recursive: true })

    const gameDeckCodes: [string, string] = planSide === 0
      ? [loaded.plan.context.deckCode, loaded.opponentDeckCode]
      : [loaded.opponentDeckCode, loaded.plan.context.deckCode]
    const gameDecks: [DeckConfig, DeckConfig] = planSide === 0
      ? [planDeck, oppDeck]
      : [oppDeck, planDeck]

    const planIo = new PlanPlayerIO({
      side: planSide,
      plan: loaded.plan,
      ...(loaded.routedPlan && loaded.routedLabel ? { single: { plan: loaded.routedPlan, label: loaded.routedLabel } } : {}),
      layered: loaded.portfolio !== undefined,
      gameData,
      opponentDeckCards: oppDeckCards,
      ...(config.traceSignatures === "lean" ? { traceSignatures: "lean" as const } : {}),
      ...(config.searchGate !== undefined ? { searchGate: config.searchGate } : {}),
      searchSeed: derivation.seeds.search,
      ...(config.spendGate !== undefined ? { spendGate: config.spendGate } : {}),
      trace: {
        planId: loaded.plan.planId,
        parentPlanId: loaded.plan.parentPlanId,
        side: planSide,
        opponentPolicy: liveLabel,
        seed,
        deriveVersion: derivation.deriveVersion,
        derivedSeeds: derivation,
        ...(config.seedPool !== undefined ? { seedPool: config.seedPool } : {}),
        deckCodes: gameDeckCodes,
        ...(loaded.routing !== null ? { routing: loaded.routing } : {}),
        ...(loaded.portfolio ? {
          portfolioId: loaded.portfolio.portfolioId,
          executedLayer: loaded.routedPlan ? "single" as const : "general" as const,
          executedPlanId: loaded.routedPlan?.planId ?? loaded.portfolio.generalId,
        } : {}),
        gameVersion: loaded.gameVersion,
        ...(config.traceSignatures === "lean" ? { traceSignatures: "lean" as const } : {}),
      },
    })

    const bridgePort = config.basePort && config.basePort > 0
      ? config.basePort + index
      : 0
    const bridge = new LiveMcpBridge({
      liveSide,
      deckCodes: gameDeckCodes,
      gameVersion: loaded.gameVersion,
      port: bridgePort,
    })

    const compiledTiming = wrapIoWithDecisionTiming(planIo)
    const liveTiming = wrapIoWithDecisionTiming(bridge.playerIO)
    const ios: [PlayerIO, PlayerIO] = planSide === 0
      ? [compiledTiming.io, liveTiming.io]
      : [liveTiming.io, compiledTiming.io]

    await bridge.start()

    let activeGame: Game | null = null
    let gameFinished = false
    let abortError: string | null = null
    let timeoutTimer: NodeJS.Timeout | null = null

    const abortActiveGame = (reason: string): void => {
      if (gameFinished || abortError !== null) return
      abortError = reason
      bridge.cancelPendingRpc()
      activeGame?.terminate()
    }

    const launched = launchLiveAgentProcess({
      liveSide,
      bridgeUrl: bridge.url,
      gameDir: gameDirAbs,
      config: config.live,
      repoRoot: options?.repoRoot,
      onUnexpectedExit: (code, signal) => {
        if (!gameFinished) {
          abortActiveGame(`Live agent exited unexpectedly (code=${String(code)}, signal=${String(signal)})`)
        }
      },
    })

    const defaultTimeoutMs = config.live.mode === "external" ? 0 : 1_800_000
    const timeoutMs = config.live.agentTimeoutMs ?? defaultTimeoutMs
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        abortActiveGame(`Live agent timed out after ${timeoutMs}ms`)
        void launched.forceStop()
      }, timeoutMs)
    }

    let winner: 0 | 1 | null = null
    let rounds = 0
    let gameWallMs = 0
    let bridgeMetrics: LiveBridgeMetrics = bridge.getMetrics()

    try {
      const externalPromise = options?.onBridgeReady
        ? Promise.resolve(options.onBridgeReady({ bridge, slot, gameDir: gameDirAbs }))
        : Promise.resolve()

      const [runResult] = await Promise.all([
        runner.runOne(gameDecks, gameData, ios, {
          captureReplay: true,
          seed,
          seedDerivation: derivation,
          replayVersion: loaded.gameVersion,
          versionBehavior: loaded.gameVersion,
          onGameCreated: (g) => {
            activeGame = g
          },
          onPause: bridge.onPause,
          onIoError: bridge.onIoError,
        }).then((r) => {
          bridge.markGameOver(r.winner)
          return r
        }),
        externalPromise,
      ])

      gameFinished = true
      winner = runResult.winner
      rounds = runResult.rounds
      gameWallMs = runResult.elapsedMs
      bridge.markGameOver(winner)

      const trace = planIo.getTraceFile()
      traces[index] = trace
      await writeFile(join(gameDirAbs, "plan_trace.json"), `${JSON.stringify(trace, null, 2)}\n`, "utf-8")
      if (runResult.replayLogJson) {
        await writeFile(join(gameDirAbs, "game_state_log.json"), `${JSON.stringify(runResult.replayLogJson)}\n`, "utf-8")
      }
      await launched.finishAfterGameOver()
      bridgeMetrics = bridge.getMetrics()
    } catch (e) {
      gameFinished = true
      abortError = abortError ?? (e instanceof Error ? e.message : String(e))
      await launched.forceStop()
      bridgeMetrics = bridge.getMetrics()
      const fallbackTrace = planIo.getTraceFile()
      traces[index] = fallbackTrace
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      await bridge.close()
    }

    const llmJsonlPath = join(gameDirAbs, `p${liveSide}_llm.jsonl`)
    const llmMetrics = parseLiveLlmJsonlMetrics(llmJsonlPath)
    await writeFile(
      join(gameDirAbs, "live_bridge_metrics.json"),
      `${JSON.stringify({ ...bridgeMetrics, llmMetrics, error: abortError }, null, 2)}\n`,
      "utf-8",
    )

    const traceSummary = traces[index]!.summary
    const fallbackDenominator = traceSummary.decisionCounts.total - (traceSummary.decisionCounts.selectCard ?? 0)
    const gameFallbackRate = fallbackDenominator > 0 ? traceSummary.decisionCounts.fallback / fallbackDenominator : 0
    const compiledWon = abortError === null && winner === planSide
    const liveWon = abortError === null && winner === liveSide
    const isDraw = abortError === null && winner === null

    const row: LiveH2hGameRow = {
      gameDir: gameDirName,
      index,
      seed,
      planSide,
      liveSide,
      winner: abortError === null ? winner : null,
      compiledWon,
      liveWon,
      isDraw,
      rounds,
      coverage: traceSummary.coverage,
      choiceCoverage: typeof traceSummary.choiceCoverage === "number" ? traceSummary.choiceCoverage : null,
      fallbackRate: gameFallbackRate,
      gameWallMs,
      compiledDecisionMs: compiledTiming.getDecisionMs(),
      liveDecisionMs: liveTiming.getDecisionMs(),
      liveDecisions: bridgeMetrics.decisionCount,
      liveIoErrors: bridgeMetrics.ioErrorCount,
      liveRejectedCommands: bridgeMetrics.rejectedCommandCount,
      llmMetrics,
      error: abortError,
    }
    rows[index] = row

    options?.onGameDone?.(
      `[${matchupId} ${index + 1}/${slots.length}] seed=${seed} planSide=${planSide} liveSide=${liveSide} `
      + `winner=${row.winner ?? "draw"} compiledWon=${compiledWon} rounds=${rounds} `
      + `compiled=${row.compiledDecisionMs}ms live=${row.liveDecisionMs}ms calls=${llmMetrics.llmCalls}`,
    )
  }

  const concurrency = Math.max(1, config.concurrency ?? 1)
  let nextIdx = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, slots.length) }, async () => {
      while (nextIdx < slots.length) {
        const idx = nextIdx++
        await runSlot(slots[idx]!)
      }
    }),
  )

  const baseSummary = aggregateTraceSummaries(traces, {
    planId: loaded.plan.planId,
    games: slots.length,
    seedBase: config.seedBase,
    gameVersion: loaded.gameVersion,
    alternateFirstPlayer: config.alternateFirstPlayer,
    seatPairs: config.seatPairs,
  })
  const patchedSummary = patchPlanBatchSummaryForLive(baseSummary, rows, config)
  await writeFile(join(outDirAbs, "summary.json"), `${JSON.stringify(patchedSummary, null, 2)}\n`, "utf-8")

  const completedRows = rows.filter((r) => r.error === null)
  const winsCompiled = rows.filter((r) => r.compiledWon).length
  const winsLive = rows.filter((r) => r.liveWon).length
  const draws = rows.filter((r) => r.isDraw).length
  const errorGames = rows.length - completedRows.length
  const denom = Math.max(1, completedRows.length)

  const matchupSummary: LiveH2hMatchupSummary = {
    schemaVersion: "plan-vs-live-h2h/1",
    generatedAt: new Date().toISOString(),
    matchupId,
    label: config.label ?? matchupId,
    gameVersion: loaded.gameVersion,
    planId: loaded.plan.planId,
    portfolioId: loaded.portfolio?.portfolioId ?? null,
    routing: loaded.routing,
    compiledDeckCode: loaded.plan.context.deckCode,
    opponentDeckCode: loaded.opponentDeckCode,
    opponentDeckLabel: config.opponentDeckLabel ?? loaded.opponentDeckCode,
    liveBackend: {
      mode: config.live.mode,
      model: modelLabelOfLive(config.live),
      toolExposureMode: toolExposureOfLive(config.live),
    },
    games: rows.length,
    completedGames: completedRows.length,
    errorGames,
    winsCompiled,
    winsLive,
    draws,
    compiledWinRate: completedRows.length > 0 ? winsCompiled / denom : 0,
    compiledWinRateCi95: wilson95Interval(winsCompiled, completedRows.length),
    liveWinRate: completedRows.length > 0 ? winsLive / denom : 0,
    liveWinRateCi95: wilson95Interval(winsLive, completedRows.length),
    perSeat: perSeatFromRows(rows),
    pairedSeatSummary: summarizePairedSeeds(rows),
    avgRounds: patchedSummary.avgRounds,
    avgCoverage: patchedSummary.avgCoverage,
    avgChoiceCoverage: patchedSummary.avgChoiceCoverage ?? null,
    fallbackRate: patchedSummary.fallbackRate,
    medianGameWallMs: medianOf(completedRows.map((r) => r.gameWallMs)),
    medianCompiledDecisionMs: medianOf(completedRows.map((r) => r.compiledDecisionMs)),
    medianLiveDecisionMs: medianOf(completedRows.map((r) => r.liveDecisionMs)),
    totalLlmCalls: rows.reduce((s, r) => s + r.llmMetrics.llmCalls, 0),
    medianLlmCallsPerGame: medianOf(completedRows.map((r) => r.llmMetrics.llmCalls)),
    totalPromptTokens: rows.reduce((s, r) => s + r.llmMetrics.promptTokens, 0),
    totalCompletionTokens: rows.reduce((s, r) => s + r.llmMetrics.completionTokens, 0),
    totalTokens: rows.reduce((s, r) => s + r.llmMetrics.totalTokens, 0),
    totalCachedTokens: rows.reduce((s, r) => s + r.llmMetrics.cachedTokens, 0),
    totalReasoningTokens: rows.reduce((s, r) => s + r.llmMetrics.reasoningTokens, 0),
    medianTokensPerGame: medianOf(completedRows.map((r) => r.llmMetrics.totalTokens)),
    totalToolCalls: rows.reduce((s, r) => s + r.llmMetrics.toolCalls, 0),
    totalToolErrors: rows.reduce((s, r) => s + r.llmMetrics.toolErrors, 0),
    totalAutoRemediations: rows.reduce((s, r) => s + r.llmMetrics.autoRemediations, 0),
    totalLiveIoErrors: rows.reduce((s, r) => s + r.liveIoErrors, 0),
    totalLiveRejectedCommands: rows.reduce((s, r) => s + r.liveRejectedCommands, 0),
    perGame: rows,
  }

  await writeFile(join(outDirAbs, "h2h_summary.json"), `${JSON.stringify(matchupSummary, null, 2)}\n`, "utf-8")
  return matchupSummary
}

export async function runLiveH2hSuite(
  suiteConfig: LiveH2hSuiteConfig,
  options?: RunLiveH2hOptions,
): Promise<LiveH2hSuiteSummary> {
  const validation = validateLiveH2hConfig(suiteConfig)
  if (validation.kind !== "suite" || validation.errors.length > 0) {
    throw new Error(`Invalid LiveH2hSuiteConfig:\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`)
  }

  const baseDir = options?.baseDir ?? process.cwd()
  const outDirAbs = resolvePath(baseDir, suiteConfig.outDir)
  await mkdir(outDirAbs, { recursive: true })

  const matchups: LiveH2hMatchupSummary[] = []
  let portCursor = suiteConfig.basePort && suiteConfig.basePort > 0 ? suiteConfig.basePort : 0

  for (const entry of suiteConfig.matchups) {
    const mergedLive = mergeLiveBackendConfig(suiteConfig.live, entry.live)
    const entryBasePort = entry.basePort ?? (portCursor > 0 ? portCursor : 0)
    if (portCursor > 0 && entry.basePort === undefined) {
      portCursor += entry.games
    }
    const matchupCfg: LiveH2hMatchupConfig = {
      ...entry,
      gameVersion: entry.gameVersion ?? suiteConfig.gameVersion,
      force: entry.force ?? suiteConfig.force,
      concurrency: entry.concurrency ?? suiteConfig.concurrency,
      basePort: entryBasePort,
      traceSignatures: entry.traceSignatures ?? suiteConfig.traceSignatures,
      outDir: entry.outDir ?? join(suiteConfig.outDir, entry.id),
      live: mergedLive,
    }
    const result = await runLiveH2hMatchup(matchupCfg, options)
    matchups.push(result)
  }

  const allRows = matchups.flatMap((m) => m.perGame)
  const completedRows = allRows.filter((r) => r.error === null)
  const winsCompiled = matchups.reduce((s, m) => s + m.winsCompiled, 0)
  const winsLive = matchups.reduce((s, m) => s + m.winsLive, 0)
  const draws = matchups.reduce((s, m) => s + m.draws, 0)
  const errorGames = matchups.reduce((s, m) => s + m.errorGames, 0)
  const totalGames = matchups.reduce((s, m) => s + m.games, 0)
  const gameVersion = matchups[0]?.gameVersion ?? (suiteConfig.gameVersion as Version | undefined) ?? CURRENT_VERSION

  const suiteSummary: LiveH2hSuiteSummary = {
    schemaVersion: "plan-vs-live-h2h-suite/1",
    generatedAt: new Date().toISOString(),
    suiteId: suiteConfig.suiteId ?? "plan-vs-live-suite",
    gameVersion,
    outDir: suiteConfig.outDir,
    liveBackend: {
      mode: suiteConfig.live.mode,
      model: modelLabelOfLive(suiteConfig.live),
    },
    totalMatchups: matchups.length,
    totalGames,
    errorGames,
    winsCompiled,
    winsLive,
    draws,
    compiledWinRate: completedRows.length > 0 ? winsCompiled / completedRows.length : 0,
    compiledWinRateCi95: wilson95Interval(winsCompiled, completedRows.length),
    medianCompiledDecisionMs: medianOf(completedRows.map((r) => r.compiledDecisionMs)),
    medianLiveDecisionMs: medianOf(completedRows.map((r) => r.liveDecisionMs)),
    totalLlmCalls: matchups.reduce((s, m) => s + m.totalLlmCalls, 0),
    totalTokens: matchups.reduce((s, m) => s + m.totalTokens, 0),
    totalToolErrors: matchups.reduce((s, m) => s + m.totalToolErrors, 0),
    matchups,
  }

  await writeFile(join(outDirAbs, "suite_summary.json"), `${JSON.stringify(suiteSummary, null, 2)}\n`, "utf-8")
  const markdown = formatLiveH2hSuiteReportMarkdown(suiteSummary)
  await writeFile(join(outDirAbs, "suite_report.md"), markdown, "utf-8")
  await mkdir(dirname(join(outDirAbs, "suite_report.md")), { recursive: true })
  return suiteSummary
}
