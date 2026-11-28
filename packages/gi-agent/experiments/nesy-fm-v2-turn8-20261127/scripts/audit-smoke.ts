// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { lintPlan } from "../../../src/runtime/plan-oneshot/fields-lint.js"
import { loadPortfolioWithValidation } from "../../../src/runtime/plan-oneshot/portfolio.js"
import type { GamePlanV1 } from "../../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "../../../src/runtime/plan-oneshot/game-plan-v2.js"
import type { PlanTraceFile } from "../../../src/runtime/plan-oneshot/trace.js"

const OUT_ROOT = resolve(process.argv[2] ?? "output/nesy-fm-v2-turn8-smoke-qwen-r1-20261126")
const MODEL = "qwen3.8-flash"
const GENERAL_R0 = join(OUT_ROOT, "plans", MODEL, "v4.0", "general.0.r0.json")
const PORTFOLIO_R0 = join(OUT_ROOT, "portfolios", MODEL, "v4.0", "0", "portfolio.r0.json")
const PORTFOLIO_R1 = join(OUT_ROOT, "portfolios", MODEL, "v4.0", "0", "portfolio.r1.json")
const R0_RUN = join(OUT_ROOT, "battles", `${MODEL}@r0__vs__${MODEL}@r0`, "v4.0", "0-vs-0")
const R1_RUN = join(OUT_ROOT, "battles", `${MODEL}@r1__vs__${MODEL}@r0`, "v4.0", "0-vs-0")
const ANALYSIS = join(OUT_ROOT, "analysis")

async function json<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf-8")) as T
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex")
}

function assertV2(plan: AnyGamePlanV1V2, label: string, requireScript = true): { intents: number; scripts: number; scriptSteps: number } {
  if (plan.version !== "GamePlanV2") throw new Error(`${label}: expected GamePlanV2, got ${String(plan.version)}`)
  const intents = plan.intents ?? []
  if (intents.length === 0) throw new Error(`${label}: no intents`)
  const scripts = intents.filter((intent) => (intent.script?.steps.length ?? 0) > 0)
  const scriptSteps = scripts.reduce((sum, intent) => sum + intent.script!.steps.length, 0)
  if (requireScript && (scripts.length === 0 || scriptSteps === 0)) throw new Error(`${label}: no script steps`)
  return { intents: intents.length, scripts: scripts.length, scriptSteps }
}

async function checkRouteCompare(planPath: string): Promise<Record<string, unknown>> {
  const path = `${planPath}.route-compare.json`
  const record = await json<{
    status?: string
    admitted?: boolean
    counts?: { submitted?: number; rejected?: number }
    submission?: { selectedRoute?: string; proposals?: unknown[] }
  }>(path)
  if (record.admitted !== true || record.status !== "accepted") {
    throw new Error(`${path}: route_compare is not admitted (status=${String(record.status)})`)
  }
  if (!record.submission?.selectedRoute || (record.submission.proposals?.length ?? 0) < 2) {
    throw new Error(`${path}: missing selected route or two proposals`)
  }
  return {
    path,
    status: record.status,
    admitted: record.admitted,
    selectedRoute: record.submission.selectedRoute,
    proposals: record.submission.proposals.length,
    counts: record.counts,
  }
}

interface LintRow {
  label: string
  findings: number
  uniqueFindings: number
  duplicateFindings: number
  repetitionFindings: number
  byKind: Record<string, number>
}

function lintRow(plan: GamePlanV1, label: string): LintRow {
  const findings = lintPlan(plan)
  const keys = findings.map((finding) => JSON.stringify([finding.kind, finding.path, finding.message]))
  const byKind: Record<string, number> = {}
  for (const finding of findings) byKind[finding.kind] = (byKind[finding.kind] ?? 0) + 1
  return {
    label,
    findings: findings.length,
    uniqueFindings: new Set(keys).size,
    duplicateFindings: keys.length - new Set(keys).size,
    repetitionFindings: byKind.repetition ?? 0,
    byKind,
  }
}

async function fallbackRows(runDir: string): Promise<Record<string, number | string>> {
  const entries = await readdir(runDir, { withFileTypes: true })
  const games = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith("game-")).map((entry) => entry.name).sort()
  if (games.length === 0) throw new Error(`${runDir}: no game directories`)
  let traceEntries = 0
  let fallbackEntries = 0
  let declareEndFallbackEntries = 0
  let otherFallbackEntries = 0
  let declareEndChosenEntries = 0
  for (const game of games) {
    const trace = await json<PlanTraceFile>(join(runDir, game, "plan_trace.json"))
    for (const entry of trace.entries) {
      traceEntries++
      if (entry.fallbackUsed === true) {
        fallbackEntries++
        if (entry.fallbackPolicy === "declare_end") declareEndFallbackEntries++
        else otherFallbackEntries++
      }
      if (entry.chosen?.actionCase === "declareEnd") declareEndChosenEntries++
    }
  }
  return {
    runDir,
    games: games.length,
    traceEntries,
    fallbackEntries,
    declareEndFallbackEntries,
    otherFallbackEntries,
    declareEndChosenEntries,
  }
}

async function main(): Promise<void> {
  const general = await json<AnyGamePlanV1V2>(GENERAL_R0)
  const generalV2 = assertV2(general, "general.0.r0.json")
  const routeCompare = [await checkRouteCompare(GENERAL_R0)]

  const r0 = await loadPortfolioWithValidation(PORTFOLIO_R0)
  if (r0.portfolio.manifest.version !== "PlanPortfolioV1") throw new Error("portfolio.r0.json must be PlanPortfolioV1")
  const r0Plans = [
    { label: "r0.general", plan: r0.portfolio.general, routeComparePath: GENERAL_R0 },
    ...r0.portfolio.singles.map((single) => ({
      label: `r0.single:${single.label}`,
      plan: single.plan,
      routeComparePath: join(OUT_ROOT, "plans", MODEL, "v4.0", `single.0-vs-${single.label}.r0.json`),
    })),
  ]
  for (const item of r0Plans) {
    assertV2(item.plan, item.label, false)
    if (item.label !== "r0.general") routeCompare.push(await checkRouteCompare(item.routeComparePath))
  }

  const r1 = await loadPortfolioWithValidation(PORTFOLIO_R1)
  if (r1.portfolio.manifest.version !== "PlanPortfolioV1") throw new Error("portfolio.r1.json must be PlanPortfolioV1")
  const r1Plans = [
    { label: "r1.general", plan: r1.portfolio.general },
    ...r1.portfolio.singles.map((single) => ({ label: `r1.single:${single.label}`, plan: single.plan })),
  ]
  const r1V2 = r1Plans.map((item) => ({ label: item.label, ...assertV2(item.plan, item.label, false) }))
  if (r1V2.reduce((sum, item) => sum + item.scriptSteps, 0) === 0) throw new Error("portfolio.r1.json: no script steps in any layer")

  const lint = [
    lintRow(general, "general.0.r0"),
    ...r0Plans.map((item) => lintRow(item.plan, item.label)),
    ...r1Plans.map((item) => lintRow(item.plan, item.label)),
  ]
  const fallbacks = [await fallbackRows(R0_RUN), await fallbackRows(R1_RUN)]
  const report = {
    schema: "nesy-fm-smoke-gate/1",
    passed: true,
    artifacts: {
      generalR0: { path: GENERAL_R0, sha256: await sha256(GENERAL_R0), ...generalV2 },
      portfolioR0: { path: PORTFOLIO_R0, version: r0.portfolio.manifest.version, layers: r0Plans.length },
      portfolioR1: { path: PORTFOLIO_R1, sha256: await sha256(PORTFOLIO_R1), version: r1.portfolio.manifest.version, layers: r1V2 },
    },
    routeCompare,
    lint: {
      rows: lint,
      totalFindings: lint.reduce((sum, row) => sum + row.findings, 0),
      duplicateFindings: lint.reduce((sum, row) => sum + row.duplicateFindings, 0),
      repetitionFindings: lint.reduce((sum, row) => sum + row.repetitionFindings, 0),
    },
    endTurnFallback: fallbacks,
    meshStats: [
      join(ANALYSIS, "r0.mesh.json"),
      join(ANALYSIS, "r1.mesh.json"),
    ],
  }
  for (const path of report.meshStats) await readFile(path, "utf-8")
  await writeJson(join(ANALYSIS, "lint-dedup.json"), { schema: "nesy-fm-lint-dedup/1", rows: lint })
  await writeJson(join(ANALYSIS, "end-turn-fallback.json"), { schema: "nesy-fm-end-turn-fallback/1", rows: fallbacks })
  const markdown = [
    "# Basic validation statistics",
    "",
    "| run | games | trace entries | fallback | declare_end fallback | other fallback | declareEnd chosen |",
    "|---|---:|---:|---:|---:|---:|---:|",
    ...fallbacks.map((row) => `| ${basename(String(row.runDir))} | ${row.games} | ${row.traceEntries} | ${row.fallbackEntries} | ${row.declareEndFallbackEntries} | ${row.otherFallbackEntries} | ${row.declareEndChosenEntries} |`),
    "",
  ]
  await mkdir(ANALYSIS, { recursive: true })
  await writeFile(join(ANALYSIS, "end-turn-fallback.md"), `${markdown.join("\n")}\n`, "utf-8")
  await writeJson(join(OUT_ROOT, "SMOKE-GATE-OK.json"), report)
  console.log(`[smoke-audit] PASS general V2 intents=${generalV2.intents} scripts=${generalV2.scripts} route_compare=${routeCompare.length}`)
  console.log(`[smoke-audit] portfolio r1 layers=${r1V2.length}; lint findings=${report.lint.totalFindings}; duplicates=${report.lint.duplicateFindings}`)
  console.log(`[smoke-audit] report=${join(OUT_ROOT, "SMOKE-GATE-OK.json")}`)
}

await main()
