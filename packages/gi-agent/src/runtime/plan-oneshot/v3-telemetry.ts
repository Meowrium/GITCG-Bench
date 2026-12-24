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
 * Read-only temporal telemetry query tools. The caller supplies an already
 * audited training-replay corpus; these functions perform CPU-only filtering,
 * aggregation and bounded rendering. No paths, search values or test-pool data
 * are accepted by the command protocol.
 */

import {
  aggregateTemporalTelemetry,
  formatTemporalTelemetrySummary,
  type TemporalTelemetryGame,
  type TemporalTelemetryOptions,
  type TemporalTelemetryReport,
} from "./temporal-telemetry.js"

export const V3_TELEMETRY_TOOLS = [
  "query_temporal_aliasing",
  "query_shadowing_and_oscillation",
  "query_subtree_conflicts",
] as const
export type V3TelemetryTool = (typeof V3_TELEMETRY_TOOLS)[number]
export const V3_TELEMETRY_MAX_CALLS = 2
export const V3_TELEMETRY_MAX_CHARS = 6000

export interface V3TelemetryQuery {
  readonly tool: V3TelemetryTool
  readonly branchId?: string
  readonly opponent?: string
  readonly topK: number
  readonly maxChars: number
}

export type V3TelemetryQueryParse =
  | { readonly ok: true; readonly command: V3TelemetryQuery }
  | { readonly ok: false; readonly issues: readonly string[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function parseV3TelemetryCommand(raw: unknown): V3TelemetryQueryParse {
  if (!isRecord(raw)) return { ok: false, issues: ["telemetry command must be a JSON object"] }
  const issues: string[] = []
  const allowed = new Set(["action", "tool", "branchId", "opponent", "topK", "maxChars"])
  const unknown = Object.keys(raw).filter((key) => !allowed.has(key))
  if (unknown.length > 0) issues.push(`unexpected telemetry command keys: ${unknown.join(", ")}`)
  if (raw.action !== undefined && raw.action !== "sandbox") issues.push('telemetry command "action" must be "sandbox" when present')
  if (typeof raw.tool !== "string" || !(V3_TELEMETRY_TOOLS as readonly string[]).includes(raw.tool)) {
    issues.push(`unknown telemetry tool: ${JSON.stringify(raw.tool ?? null)}`)
  }
  for (const key of ["branchId", "opponent"] as const) {
    const value = raw[key]
    if (value !== undefined && (typeof value !== "string" || value.trim().length === 0 || value.length > 128)) {
      issues.push(`${key} must be a non-empty string of at most 128 characters`)
    }
  }
  const topK = raw.topK ?? 5
  if (!Number.isSafeInteger(topK) || (topK as number) < 1 || (topK as number) > 10) {
    issues.push("topK must be an integer in 1..10")
  }
  const maxChars = raw.maxChars ?? V3_TELEMETRY_MAX_CHARS
  if (!Number.isSafeInteger(maxChars) || (maxChars as number) < 1 || (maxChars as number) > V3_TELEMETRY_MAX_CHARS) {
    issues.push(`maxChars must be an integer in 1..${V3_TELEMETRY_MAX_CHARS}`)
  }
  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    command: {
      tool: raw.tool as V3TelemetryTool,
      ...(typeof raw.branchId === "string" ? { branchId: raw.branchId.trim() } : {}),
      ...(typeof raw.opponent === "string" ? { opponent: raw.opponent.trim() } : {}),
      topK: topK as number,
      maxChars: maxChars as number,
    },
  }
}

function fixed(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(3)
}

function bounded(lines: readonly string[], maxChars: number): string {
  const marker = "\n… [telemetry truncated]"
  const out: string[] = []
  let used = 0
  for (const line of lines) {
    const next = line.length + (out.length > 0 ? 1 : 0)
    if (used + next > maxChars) {
      const suffix = marker.slice(0, Math.max(0, maxChars - used))
      return `${out.join("\n")}${suffix}`.slice(0, maxChars)
    }
    out.push(line)
    used += next
  }
  return out.join("\n").slice(0, maxChars)
}

function reportFor(
  games: readonly TemporalTelemetryGame[],
  query: V3TelemetryQuery,
  options?: Partial<TemporalTelemetryOptions>,
): TemporalTelemetryReport {
  const filtered = query.opponent === undefined ? games : games.filter((game) => game.opponent === query.opponent)
  return aggregateTemporalTelemetry(filtered, {
    ...options,
    topK: query.branchId === undefined ? (options?.topK ?? 10) : 10_000,
  })
}

function contextLine(report: TemporalTelemetryReport, query: V3TelemetryQuery): string {
  return `training games=${report.gameCount}; opponent=${query.opponent ?? "all"}; branch=${query.branchId ?? "all"}; associational replay evidence only`
}

function renderAliasing(report: TemporalTelemetryReport, query: V3TelemetryQuery): string {
  const aliases = report.temporalAliases
    .filter((row) => query.branchId === undefined || row.ruleKey === query.branchId)
    .slice(0, query.topK)
  const lines = ["# Temporal aliasing (E_r replay only)", contextLine(report, query)]
  if (aliases.length === 0) lines.push("No significant cross-round divergence passed the sample and delta thresholds.")
  for (const row of aliases) {
    lines.push(`- ${row.planId} ${row.ruleKey} ${row.left_bucket}/${row.right_bucket}: delta_p=${fixed(row.left_delta_p)}/${fixed(row.right_delta_p)}, sample_games=${row.left_sample_games}/${row.right_sample_games}, |difference|=${fixed(row.delta_difference)}`)
  }
  if (query.branchId !== undefined) {
    const stats = report.bucketStats.filter((row) => row.branch_id === query.branchId)
    for (const row of stats) {
      lines.push(`- bucket ${row.round_bucket}: delta_p=${fixed(row.delta_p)}, cond_win_rate=${fixed(row.cond_win_rate)}, bucket_win_rate=${fixed(row.bucket_win_rate)}, sample_games=${row.sample_games}`)
    }
  }
  return bounded(lines, query.maxChars)
}

function renderShadowing(report: TemporalTelemetryReport, query: V3TelemetryQuery): string {
  const matches = (key: string): boolean => query.branchId === undefined || key === query.branchId
  const shadowed = report.highShadowing.filter((row) => matches(row.ruleKey)).slice(0, query.topK)
  const thenMiss = report.thenMissDominated.filter((row) => matches(row.ruleKey)).slice(0, query.topK)
  const oscillations = report.oscillations
    .filter((row) => matches(row.ruleKey) || (row.otherKey !== null && matches(row.otherKey)))
    .slice(0, query.topK)
  const intents = report.intentProfiles.slice(0, query.topK)
  const lines = ["# Shadowing, oscillation and intent timing (E_r replay only)", contextLine(report, query)]
  lines.push("## Priority-shadowed branches")
  if (shadowed.length === 0) lines.push("- none above thresholds")
  for (const row of shadowed) {
    lines.push(`- ${row.planId} ${row.ruleKey} ${row.round_bucket}: matched=${row.matched_count}, fired=${row.fired_count}, rate=${fixed(row.shadowed_rate)}, topShadowers=${row.top_shadowing_branches.map((item) => `${item.branch_id}(${item.count})`).join(",")}`)
  }
  lines.push("## thenMiss-dominated / infeasible candidates (no upstream shadower)")
  if (thenMiss.length === 0) lines.push("- none above thresholds")
  for (const row of thenMiss) {
    lines.push(`- ${row.planId} ${row.ruleKey} ${row.round_bucket}: matched=${row.matched_count}, fired=${row.fired_count}, rate=${fixed(row.shadowed_rate)}; inspect feasibility, not priority`)
  }
  lines.push("## Short-cycle oscillations (opening:0 excluded)")
  if (oscillations.length === 0) lines.push("- none above thresholds")
  for (const row of oscillations) {
    lines.push(`- ${row.kind} ${row.ruleKey}${row.otherKey === null ? "" : ` <-> ${row.otherKey}`}: count=${row.count}, rounds=${row.rounds.map((item) => `${item.round}(${item.count})`).join(",")}`)
  }
  lines.push("## Intent time profiles")
  if (intents.length === 0) lines.push("- no intent episodes in the filtered corpus")
  for (const row of intents) {
    lines.push(`- ${row.planId} ${row.intentId}: first_entry_round=${fixed(row.first_entry_round)}, mean_dwell_steps=${fixed(row.mean_dwell_steps)}, entry_games=${row.entry_games}`)
  }
  return bounded(lines, query.maxChars)
}

function renderConflicts(report: TemporalTelemetryReport, query: V3TelemetryQuery): string {
  const conflicts = report.opponentConflicts
    .filter((row) => query.branchId === undefined || row.ruleKey === query.branchId)
    .slice(0, query.topK)
  const divergence = report.divergence
    .slice(0, query.topK)
  const lines = ["# Cross-opponent conflicts and win/loss divergence (E_r replay only)", contextLine(report, query)]
  lines.push("## Opponent conflict table")
  if (conflicts.length === 0) lines.push("- no opposite-signed conflict passed the sample and delta thresholds")
  for (const row of conflicts) {
    lines.push(`- ${row.planId} ${row.ruleKey}: range=${fixed(row.delta_range)}, positive=${row.positive_opponents.join(",")}, negative=${row.negative_opponents.join(",")}`)
    for (const slice of row.slices) {
      lines.push(`  - ${slice.opponent}: cond=${fixed(slice.cond_win_rate)}, baseline=${fixed(slice.baseline_win_rate)}, delta_p=${fixed(slice.delta_p)}, sample_games=${slice.sample_games}`)
    }
  }
  lines.push("## Win/loss trajectory fork rounds (Jensen-Shannon divergence)")
  if (divergence.length === 0) lines.push("- no fork round passed the per-outcome sample threshold")
  for (const row of divergence) {
    lines.push(`- ${row.planId} ${row.opponent} ${row.kind} round=${row.round}: JS=${fixed(row.js_divergence)}, normalized=${fixed(row.normalized_js_divergence)}, win/loss n=${row.win_sample_games}/${row.loss_sample_games}, top=${row.top_categories[0]?.key ?? "n/a"}`)
  }
  return bounded(lines, query.maxChars)
}

export function executeV3TelemetryQuery(
  games: readonly TemporalTelemetryGame[],
  query: V3TelemetryQuery,
  options?: Partial<TemporalTelemetryOptions>,
): string {
  const report = reportFor(games, query, options)
  if (query.tool === "query_temporal_aliasing") return renderAliasing(report, query)
  if (query.tool === "query_shadowing_and_oscillation") return renderShadowing(report, query)
  return renderConflicts(report, query)
}

export function formatV3TelemetryPush(
  games: readonly TemporalTelemetryGame[],
  options?: Partial<TemporalTelemetryOptions>,
  maxChars = V3_TELEMETRY_MAX_CHARS - 1,
): string {
  const report = aggregateTemporalTelemetry(games, options)
  return formatTemporalTelemetrySummary(report, {
    maxChars: Math.min(V3_TELEMETRY_MAX_CHARS - 1, Math.max(1, maxChars)),
    topK: 5,
  }).text
}

export function formatV3TelemetryFeedback(text: string, used: number, max: number, maxChars = V3_TELEMETRY_MAX_CHARS): string {
  const suffix = `\nTelemetry calls used: ${used}/${max} (E_r only; output <= ${V3_TELEMETRY_MAX_CHARS} chars).`
  const budget = Math.max(1, Math.min(maxChars, V3_TELEMETRY_MAX_CHARS))
  const bodyBudget = Math.max(0, budget - suffix.length)
  return `${text.slice(0, bodyBudget)}${suffix}`
}
