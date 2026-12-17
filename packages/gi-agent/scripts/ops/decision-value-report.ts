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
 * `decision-value-report` — 收益兑现读数（A）与同状态多步反事实（B）的离线 CLI。
 *
 * 用法（工作目录 `packages/gi-agent`）：
 *
 * ```bash
 * pnpm exec gnx scripts/ops/decision-value-report.ts \
 *   --run-dir output/.../paired-results/ds-d4/T-vs-C \
 *   [--cell ds-d4] [--arm treatment-r1] [--side 0] \
 *   [--routes off|on] [--routes-limit 12] [--max-games N] [--out <dir>] [--pretty]
 * ```
 *
 * 产物（默认写到 `output/decision-value-counterfactual-20261110/process-readouts/<cell>/`）：
 * - `instances.json`：逐实例清单（`run/game/seq`、层、`priority`、`ruleKey`、`seq` 列表、三态、witness）；
 * - `denominators.json`：五个读数的外层/内层分母、覆盖率、兑现率、`undecidable` 理由码直方图、逐层分解；
 * - `route-comparison.json`（`--routes on`）：逐点实际路线与候选路线的结算分项、占优/不可比计数；
 * - `REPORT.md`：人读表（逐实例 + 分母表 + 路线表）。
 *
 * 纪律（协议 §2.2 / §5.8 / §10）：零 LLM、不读 oracle 产物、不启用 spendGate/searchGate/ISMCTS；
 * 路线收益一律取引擎结算；报告不写「最优路线」。
 */

import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import getData from "@gi-tcg/data"
import { SimAdapter } from "../../src/runtime/adapters/sim-adapter.js"
import { listGameDirs } from "../../src/runtime/plan-oneshot/cli/chain-stats-io.js"
import {
  gameFactsOf,
  loadDecisionValueGame,
  readRunSetDecisionValues,
} from "../../src/runtime/plan-oneshot/cli/decision-value-io.js"
import {
  formatDecisionValueReadoutsSection,
  formatRouteComparisonSection,
  type RouteComparisonRecord,
} from "../../src/runtime/plan-oneshot/cli/decision-value-section.js"
import {
  actualRouteTemplate,
  compareRoutes,
  endRouteTemplate,
  formatRouteLine,
  sampleRoutePoints,
  simulateRoute,
  switchSkillRouteTemplate,
  type RouteResult,
} from "../../src/runtime/plan-oneshot/decision-value-routes.js"
import {
  DECISION_VALUE_SCHEMA,
  attributionOfEntry,
  formatDecisionValueInstance,
  routeOpportunityOf,
  summarizeDecisionValue,
  type DecisionValueInstance,
  type DecisionValueReport,
  type ReadoutDenominators,
} from "../../src/runtime/plan-oneshot/decision-value.js"

interface Args {
  runDirs: string[]
  cell: string | null
  arm: string | null
  side: 0 | 1
  routes: boolean
  routesLimit: number
  maxGames: number | null
  out: string | null
  pretty: boolean
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    runDirs: [],
    cell: null,
    arm: null,
    side: 0,
    routes: false,
    routesLimit: 12,
    maxGames: null,
    out: null,
    pretty: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const value = (): string => {
      const next = argv[i + 1]
      if (next === undefined) throw new Error(`${arg} 需要一个值`)
      i++
      return next
    }
    switch (arg) {
      case "--run-dir":
        args.runDirs.push(...value().split(",").map((s) => s.trim()).filter((s) => s !== ""))
        break
      case "--cell":
        args.cell = value()
        break
      case "--arm":
        args.arm = value()
        break
      case "--side": {
        const raw = value()
        if (raw !== "0" && raw !== "1") throw new Error(`--side 只接受 0|1，得到 ${raw}`)
        args.side = raw === "0" ? 0 : 1
        break
      }
      case "--routes": {
        const raw = value()
        if (raw !== "on" && raw !== "off") throw new Error(`--routes 只接受 on|off，得到 ${raw}`)
        args.routes = raw === "on"
        break
      }
      case "--routes-limit":
        args.routesLimit = Number(value())
        break
      case "--max-games":
        args.maxGames = Number(value())
        break
      case "--out":
        args.out = value()
        break
      case "--pretty":
        args.pretty = true
        break
      default:
        throw new Error(`未知参数：${arg}`)
    }
  }
  if (args.runDirs.length === 0) {
    throw new Error("缺少 --run-dir <dir>[,<dir2>...]（plan:batch 产物目录）")
  }
  return args
}

/** 路线层（B）：采样点 → 引擎逐步结算 → 比较（协议 §5） */
async function runRoutes(
  runDir: string,
  game: string,
  opts: { side: 0 | 1; limit: number },
): Promise<{ comparisons: RouteComparisonRecord[]; warnings: string[] }> {
  const input = await loadDecisionValueGame(runDir, game, { side: opts.side })
  if (input === null) return { comparisons: [], warnings: [`${runDir}/${game}: 不可读`] }
  const facts = gameFactsOf(input)
  const sample = sampleRoutePoints(facts.samplePoints, { limit: opts.limit })
  const pairBySeq = new Map(facts.pairs.map((item) => [item.seq, item.pair]))
  const pointBySeq = new Map(facts.points.map((point) => [point.entry.seq, point]))
  const engine = new SimAdapter(getData(input.gameVersion))
  const cfEngine = {
    legalActions: (state: Parameters<SimAdapter["legalActions"]>[0]) => engine.legalActions(state),
    step: (state: Parameters<SimAdapter["step"]>[0], actionIndex: number, actions: Parameters<SimAdapter["step"]>[2]) =>
      engine.step(state, actionIndex, actions),
  }
  const comparisons: RouteComparisonRecord[] = []
  const warnings: string[] = []
  for (const samplePoint of sample) {
    const pair = pairBySeq.get(samplePoint.seq)
    const point = pointBySeq.get(samplePoint.seq)
    if (pair === undefined || point === undefined) {
      warnings.push(`${runDir}/${game}: seq=${samplePoint.seq} 无对齐状态，路线跳过（不记 0）`)
      continue
    }
    const actual = await simulateRoute(pair, actualRouteTemplate(point.entry.chosen), cfEngine)
    const switchSkill = await simulateRoute(pair, switchSkillRouteTemplate(), cfEngine)
    const end = await simulateRoute(pair, endRouteTemplate(), cfEngine)
    const comparison = compareRoutes({
      run: input.run,
      game: input.game,
      side: input.side,
      seq: samplePoint.seq,
      actual,
      candidates: [switchSkill, end],
    })
    comparisons.push({ comparison, attribution: attributionOfEntry(point.entry) })
  }
  return { comparisons, warnings }
}

function renderReport(input: {
  cell: string | null
  arm: string | null
  side: 0 | 1
  runDirs: readonly string[]
  readouts: readonly ReadoutDenominators[]
  instances: readonly DecisionValueInstance[]
  routes: readonly RouteComparisonRecord[]
  warnings: readonly string[]
}): string {
  const lines: string[] = []
  lines.push(`# decision-value process readouts${input.cell === null ? "" : ` — ${input.cell}`}${input.arm === null ? "" : ` (${input.arm})`}`)
  lines.push("")
  lines.push(`- schema: \`${DECISION_VALUE_SCHEMA}\``)
  lines.push(`- side: ${input.side}`)
  lines.push(`- run dirs: ${input.runDirs.map((d) => `\`${d}\``).join(", ")}`)
  lines.push("")
  lines.push("## Denominators")
  lines.push("")
  lines.push("| readout | outer | inner | coverage | observed | not_observed | undecidable | missing | rate | undecidable share |")
  lines.push("|---|---|---|---|---|---|---|---|---|---|")
  for (const row of input.readouts) {
    const pct = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`)
    lines.push(
      `| ${row.readout} | ${row.eligibleOuter} | ${row.eligibleInner} | ${pct(row.coverage)} | ${row.observed} | ${row.notObserved}`
        + ` | ${row.undecidable} | ${row.missing} | ${pct(row.rate)} | ${pct(row.undecidableShare)} |`,
    )
  }
  lines.push("")
  lines.push("Rate denominators are `observed + not_observed`; `undecidable` and `missing` never enter them.")
  lines.push("")
  lines.push("## Instances")
  lines.push("")
  for (const instance of input.instances) lines.push(`- ${formatDecisionValueInstance(instance)}`)
  if (input.instances.length === 0) lines.push("- (no instances)")
  lines.push("")
  if (input.routes.length > 0) {
    lines.push("## Route comparison")
    lines.push("")
    for (const record of input.routes) {
      const c = record.comparison
      lines.push(
        `- seq=${c.seq} rule=${record.attribution.ruleKey ?? "-"} priority=${record.attribution.priority ?? "-"}`
          + ` verdict=${c.verdict} damageDelta=${c.damageDelta === null ? "n/a" : c.damageDelta} reason=${c.reason ?? "ok"}`,
      )
      lines.push(`  - actual: ${formatRouteLine(c.actual)}`)
      for (const candidate of c.candidates) lines.push(`  - candidate: ${formatRouteLine(candidate)}`)
    }
    lines.push("")
    lines.push("All route values are engine settlements under `opponentStub=declareEnd`; no \"best route\" claim is made.")
    lines.push("")
  }
  if (input.warnings.length > 0) {
    lines.push("## Warnings")
    lines.push("")
    for (const warning of input.warnings) lines.push(`- ${warning}`)
    lines.push("")
  }
  return lines.join("\n")
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const runDirs = args.runDirs.map((d) => resolve(d))
  const readoutResult = await readRunSetDecisionValues(runDirs)
  const instances: DecisionValueInstance[] = [...readoutResult.instances]
  const warnings: string[] = [...readoutResult.warnings]
  const routes: RouteComparisonRecord[] = []
  const outerCounts = { ...readoutResult.outerCounts }
  outerCounts.routeOpportunity = 0

  if (args.routes) {
    for (const runDir of runDirs) {
      let games: string[]
      try {
        games = await listGameDirs(runDir)
      } catch {
        warnings.push(`${runDir}: run 目录不可读，路线层跳过`)
        continue
      }
      if (args.maxGames !== null) games = games.slice(0, args.maxGames)
      for (const game of games) {
        const result = await runRoutes(runDir, game, { side: args.side, limit: args.routesLimit })
        warnings.push(...result.warnings)
        routes.push(...result.comparisons)
      }
    }
    outerCounts.routeOpportunity = routes.length
    for (const record of routes) {
      instances.push(routeOpportunityOf({
        run: record.comparison.run,
        game: record.comparison.game,
        side: record.comparison.side,
        seq: record.comparison.seq,
        verdict: record.comparison.verdict,
        damageDelta: record.comparison.damageDelta,
        ...(record.comparison.reason !== undefined ? { reason: record.comparison.reason } : {}),
        witness: {
          counts: record.comparison.counts,
          actual: record.comparison.actual.status,
          candidates: record.comparison.candidates.map((c: RouteResult) => `${c.routeId}:${c.status}`),
          settlement: record.comparison.settlement,
        },
      }, record.attribution))
    }
  }

  const readouts = summarizeDecisionValue(instances, outerCounts)
  const report: DecisionValueReport & {
    routes: RouteComparisonRecord[]
    routeSection: string
    readoutSection: string
  } = {
    schema: DECISION_VALUE_SCHEMA,
    cell: args.cell,
    arm: args.arm,
    side: args.side,
    runDirs: runDirs.map((d) => d),
    instances,
    denominators: readouts,
    outerCounts,
    warnings,
    routes,
    readoutSection: formatDecisionValueReadoutsSection({
      arm: args.arm,
      cell: args.cell,
      readouts,
      instances,
      routes,
    }),
    routeSection: formatRouteComparisonSection({
      arm: args.arm,
      cell: args.cell,
      readouts,
      instances,
      routes,
    }),
  }

  const outDir = args.out !== null
    ? resolve(args.out)
    : join("output", "decision-value-counterfactual-20261110", "process-readouts", args.cell ?? "unlabeled")
  await mkdir(outDir, { recursive: true })
  const writeJson = async (name: string, value: unknown): Promise<void> => {
    const path = join(outDir, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify(value, null, args.pretty ? 2 : 0)}\n`, "utf-8")
  }
  await writeJson("instances.json", {
    schema: DECISION_VALUE_SCHEMA,
    cell: report.cell,
    arm: report.arm,
    side: report.side,
    runDirs: report.runDirs,
    instances: report.instances,
  })
  await writeJson("denominators.json", {
    schema: DECISION_VALUE_SCHEMA,
    cell: report.cell,
    arm: report.arm,
    denominators: report.denominators,
    outerCounts: report.outerCounts,
    warnings: report.warnings,
  })
  if (args.routes) await writeJson("route-comparison.json", { routes: report.routes })
  const markdown = [
    renderReport({
      cell: report.cell,
      arm: report.arm,
      side: report.side,
      runDirs: report.runDirs,
      readouts: report.denominators,
      instances: report.instances,
      routes: report.routes,
      warnings: report.warnings,
    }),
    "",
    "## Reflect prompt sections (byte-identical to the offline objects above)",
    "",
    "````text",
    report.readoutSection,
    "````",
    "",
    "````text",
    report.routeSection,
    "````",
    "",
  ].join("\n")
  await writeFile(join(outDir, "REPORT.md"), markdown, "utf-8")

  console.log(`[decision-value] ${instances.length} 实例，${readouts.length} 个读数，路线比较 ${routes.length} 点`)
  for (const row of readouts) {
    const pct = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`)
    console.log(
      `[decision-value] ${row.readout}: outer=${row.eligibleOuter} inner=${row.eligibleInner}`
        + ` observed=${row.observed} not_observed=${row.notObserved} undecidable=${row.undecidable}`
        + ` missing=${row.missing} rate=${pct(row.rate)} coverage=${pct(row.coverage)}`,
    )
  }
  console.log(`[decision-value] 产物：${outDir}`)
}

await main()
