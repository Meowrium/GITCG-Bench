// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Read-only verification for a frozen V3 evidence batch. No network and no writes. */

import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import {
  formatV3MetricPromptSection,
  loadV3EvolutionEvidence,
  readR1Observations,
} from "../../src/runtime/plan-oneshot/evolution/v3-evolution-loader.js"

function arg(name: string): string {
  const index = process.argv.indexOf(name)
  if (index < 0 || process.argv[index + 1] === undefined) throw new Error(`missing ${name}`)
  return process.argv[index + 1]!
}

const runDir = resolve(arg("--run"))
const seedPoolsPath = resolve(arg("--seed-pools"))
const metricSetPath = resolve(arg("--metric-set"))
const summary = JSON.parse(await readFile(join(runDir, "summary.json"), "utf8")) as Record<string, unknown>
const observations = await readR1Observations({
  groups: [{ dir: runDir, summary }],
  side: 0,
  readText: async (path) => {
    try {
      return await readFile(path, "utf8")
    } catch {
      return null
    }
  },
})
const rows = [...observations.entries()].map(([key, observation]) => ({
  gameDir: key.split("\u0000")[1],
  hasSnapshot: observation.hasSnapshot,
  hasRuntime: observation.hasRuntime,
  observationComplete: observation.observationComplete,
  playedCards: Object.keys(observation.ownPlayedByDefId).length,
  missingReasons: observation.observationMissingReasons,
}))
const loaded = await loadV3EvolutionEvidence({
  runDirs: [runDir],
  side: 0,
  round: 1,
  seedPoolsPath,
  metricSetPath,
})
if (loaded.errors.length > 0) throw new Error(loaded.errors.join("\n"))
const frozen = formatV3MetricPromptSection({
  report: loaded.report,
  slices: loaded.slices,
  publicEvents: loaded.publicEvents,
  round: 1,
  poolId: loaded.poolId,
})
console.log(JSON.stringify({
  runDir,
  games: rows.length,
  withSnapshot: rows.filter((row) => row.hasSnapshot).length,
  withRuntime: rows.filter((row) => row.hasRuntime).length,
  completeObservations: rows.filter((row) => row.observationComplete).length,
  rows,
  frozenBytes: Buffer.byteLength(frozen, "utf8"),
  frozenLines: frozen.split(/\r?\n/).length,
  containsAbsolutePath: /[A-Za-z]:[\\/]/.test(frozen),
  loadedPromptBytes: Buffer.byteLength(loaded.promptSection, "utf8"),
  errors: loaded.errors,
  warnings: loaded.warnings,
}, null, 2))
