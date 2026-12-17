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
 * `plan:vs-live` — 编译产物（GamePlanV1/V2 或 Portfolio）与实时 MCP 决策管线
 * （`llm-agent` / `opencode` / `external`）直接对战 CLI。
 *
 * 用法：
 *   pnpm run plan:vs-live -- <config.json> [--dry-run] [--force] [--allow-opponent-mismatch]
 *   pnpm run plan:vs-live -- --serve-single (--plan <file> | --portfolio <file>) [--opponent-deck <code>] [--live-side 0|1] [--version v4.0.0] [--port 3901] [--seed <int>] [--out-dir <dir>] [--force] [--allow-opponent-mismatch]
 */

import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
  planLiveH2hDryRun,
  runLiveH2hMatchup,
  runLiveH2hSuite,
  validateLiveH2hConfig,
  type LiveH2hMatchupConfig,
  type LiveH2hSuiteConfig,
} from "../live-h2h-runner.js"

const KNOWN_FLAGS = new Set([
  "--dry-run",
  "--force",
  "--allow-opponent-mismatch",
  "--serve-single",
  "--plan",
  "--portfolio",
  "--opponent-deck",
  "--live-side",
  "--version",
  "--port",
  "--seed",
  "--out-dir",
  "--help",
])

export const PLAN_VS_LIVE_USAGE = [
  "usage:",
  "  pnpm run plan:vs-live -- <config.json> [--dry-run] [--force] [--allow-opponent-mismatch]",
  "  pnpm run plan:vs-live -- --serve-single (--plan <file> | --portfolio <file>) [--opponent-deck <code>] [--live-side 0|1] [--version v4.0.0] [--port 3901] [--seed <int>] [--out-dir <dir>] [--force] [--allow-opponent-mismatch]",
].join("\n")

export function assertKnownFlags(argv: readonly string[]): void {
  for (const token of argv) {
    if (token === "--") continue
    if (token.startsWith("--")) {
      const flag = token.split("=", 1)[0]!
      if (!KNOWN_FLAGS.has(flag)) {
        throw new Error(`unknown flag: ${flag}\n${PLAN_VS_LIVE_USAGE}`)
      }
    }
  }
}

async function runServeSingle(values: Record<string, string | boolean | undefined>): Promise<void> {
  const planFile = typeof values.plan === "string" ? values.plan : undefined
  const portfolio = typeof values.portfolio === "string" ? values.portfolio : undefined
  if ((planFile !== undefined) === (portfolio !== undefined)) {
    throw new Error(`--serve-single requires exactly one of --plan or --portfolio\n${PLAN_VS_LIVE_USAGE}`)
  }

  const liveSideRaw = typeof values["live-side"] === "string" ? parseInt(values["live-side"], 10) : 1
  if (liveSideRaw !== 0 && liveSideRaw !== 1) {
    throw new Error(`--live-side must be 0 or 1, got ${String(values["live-side"])}`)
  }
  const liveSide = liveSideRaw as 0 | 1
  const initialPlanSide = (1 - liveSide) as 0 | 1

  const port = typeof values.port === "string" ? parseInt(values.port, 10) : 3901
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port must be an integer between 0 and 65535, got ${String(values.port)}`)
  }

  const seed = typeof values.seed === "string"
    ? parseInt(values.seed, 10)
    : Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(seed)) {
    throw new Error(`--seed must be a safe integer, got ${String(values.seed)}`)
  }

  const outDir = typeof values["out-dir"] === "string" && values["out-dir"].length > 0
    ? values["out-dir"]
    : `.opencode/tmp/vs-plan/single_${Date.now()}`

  const cfg: LiveH2hMatchupConfig = {
    id: "serve-single",
    ...(planFile !== undefined ? { planFile } : {}),
    ...(portfolio !== undefined ? { portfolio } : {}),
    ...(typeof values["opponent-deck"] === "string" && values["opponent-deck"].length > 0
      ? { opponentDeckCode: values["opponent-deck"] }
      : {}),
    ...(typeof values.version === "string" && values.version.length > 0
      ? { gameVersion: values.version }
      : {}),
    games: 1,
    seedBase: seed,
    initialPlanSide,
    basePort: port,
    outDir,
    live: {
      mode: "external",
    },
  }

  let shuttingDown = false
  let activeCancel: (() => Promise<void>) | null = null
  const handleSignal = (): void => {
    if (shuttingDown) return
    shuttingDown = true
    console.error("[plan:vs-live] Shutting down bridge...")
    void activeCancel?.().finally(() => process.exit(0))
  }
  process.once("SIGINT", handleSignal)
  process.once("SIGTERM", handleSignal)

  const summary = await runLiveH2hMatchup(cfg, {
    force: values.force === true,
    allowOpponentMismatch: values["allow-opponent-mismatch"] === true,
    onBridgeReady: async ({ bridge, slot }) => {
      activeCancel = async () => {
        bridge.cancelPendingRpc()
        await bridge.close()
      }
      console.log(
        `[plan:vs-live] Bridge listening on ${bridge.url} `
        + `(liveSide=P${1 - slot.planSide}, compiledSide=P${slot.planSide}, seed=${slot.seed})`,
      )
    },
    onGameDone: (line) => console.log(line),
  })

  console.log(
    `[plan:vs-live] Finished: compiled=${summary.winsCompiled}W/${summary.winsLive}L/${summary.draws}D `
    + `outDir=${outDir}`,
  )
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((a) => a !== "--")
  assertKnownFlags(argv)

  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      "dry-run": { type: "boolean", default: false },
      "force": { type: "boolean", default: false },
      "allow-opponent-mismatch": { type: "boolean", default: false },
      "serve-single": { type: "boolean", default: false },
      "plan": { type: "string" },
      "portfolio": { type: "string" },
      "opponent-deck": { type: "string" },
      "live-side": { type: "string" },
      "version": { type: "string" },
      "port": { type: "string" },
      "seed": { type: "string" },
      "out-dir": { type: "string" },
      "help": { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  })

  if (values.help) {
    console.log(PLAN_VS_LIVE_USAGE)
    return
  }

  if (values["serve-single"]) {
    await runServeSingle(values)
    return
  }

  const configPath = positionals[0]
  if (!configPath) {
    throw new Error(PLAN_VS_LIVE_USAGE)
  }

  const force = values.force === true
  const allowOpponentMismatch = values["allow-opponent-mismatch"] === true

  if (values["dry-run"]) {
    const plan = await planLiveH2hDryRun(configPath, { force, allowOpponentMismatch })
    for (const w of plan.warnings) console.warn(`[plan:vs-live warn] ${w}`)
    if (!plan.valid) {
      throw new Error(`config ${configPath} is INVALID:\n${plan.errors.map((e) => `  - ${e}`).join("\n")}`)
    }
    console.log(`[plan:vs-live dry-run] kind=${plan.kind} matchups=${plan.plannedMatchups.length} totalGames=${plan.totalGames}`)
    for (const m of plan.plannedMatchups) {
      console.log(
        `  - ${m.id}: version=${m.gameVersion} games=${m.games} seatPairs=${m.seatPairs} `
        + `routing=${m.routing ?? "single-tree"} live=${m.liveMode}${m.liveModel ? `(${m.liveModel})` : ""} out=${m.outDir}`,
      )
    }
    return
  }

  const raw = JSON.parse(await readFile(resolve(configPath), "utf-8")) as unknown
  const validation = validateLiveH2hConfig(raw)
  for (const w of validation.warnings) console.warn(`[plan:vs-live warn] ${w}`)
  if (validation.kind === null || validation.errors.length > 0) {
    throw new Error(`config ${configPath} is INVALID:\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`)
  }

  if (validation.kind === "suite") {
    const suite = await runLiveH2hSuite(raw as LiveH2hSuiteConfig, {
      force,
      allowOpponentMismatch,
      onGameDone: (line) => console.log(line),
    })
    console.log(
      `\n[plan:vs-live suite done] ${suite.winsCompiled}W/${suite.winsLive}L/${suite.draws}D `
      + `winRate=${(suite.compiledWinRate * 100).toFixed(1)}% totalGames=${suite.totalGames} errors=${suite.errorGames}`,
    )
    return
  }

  const summary = await runLiveH2hMatchup(raw as LiveH2hMatchupConfig, {
    force,
    allowOpponentMismatch,
    onGameDone: (line) => console.log(line),
  })
  console.log(
    `\n[plan:vs-live done] ${summary.winsCompiled}W/${summary.winsLive}L/${summary.draws}D `
    + `winRate=${(summary.compiledWinRate * 100).toFixed(1)}% avgRounds=${summary.avgRounds.toFixed(1)}`,
  )
}

const entryArg = process.argv[1]
const entryUrl = fileURLToPath(import.meta.url)
const isEntryPoint = entryArg !== undefined
  && (entryArg === entryUrl || resolve(entryArg).toLowerCase() === resolve(entryUrl).toLowerCase())

if (isEntryPoint) {
  try {
    await main()
  } catch (e) {
    console.error(`[plan:vs-live] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
