// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { buildEvidenceGroups } from "../../../scripts/ops/tournament-evidence.js"
import { reflectEvidenceSeedsOf, parseSeedPoolsV1 } from "../../../src/runtime/plan-oneshot/seed-pools.js"

const sourceOut = resolve("output/nesy-fm-v2-turn8-main-r2-20261126")
const auditOut = resolve("output/nesy-fm-v2-turn8-evidence-fix-audit-20261127/deepseek-deck3-r1")
const config = JSON.parse(await readFile(resolve("experiments/nesy-fm-v2-turn8-20261127/main/tournament.json"), "utf8"))
const parsed = parseSeedPoolsV1(JSON.parse(await readFile(resolve(config.seedPoolsFile), "utf8")))
if (!parsed.config) throw new Error(`seed-pools parse failed: ${parsed.errors.join("; ")}`)
const evidencePool = reflectEvidenceSeedsOf(parsed.config, 1)
await mkdir(auditOut, { recursive: true })
await symlink(join(sourceOut, "battles"), join(auditOut, "battles"), "dir")

const result = await buildEvidenceGroups({
  outRoot: auditOut,
  envLabel: "v4.0",
  gameVersion: "v4.0.0",
  deckCodes: config.environments[0].decks,
  model: "deepseek-flash",
  holdIndex: 3,
  round: 1,
  manifestPath: join(sourceOut, "portfolios/deepseek-flash/v4.0/3/portfolio.r0.json"),
  maxGamesPerGroup: config.evidenceMaxGamesPerGroup,
  excludeFutureOpponents: true,
  expectedSeeds: evidencePool.rawSeeds,
  expectedSeedPool: {
    poolId: evidencePool.id,
    pool: "evidence",
    deriveVersion: parsed.config.deriveVersion,
    frozenAt: parsed.config.frozenAt,
  },
})

const expected = new Set(evidencePool.rawSeeds)
const groups = []
for (const group of result.groups) {
  const fingerprint = JSON.parse(await readFile(join(group.dir, "evidence.fingerprint.json"), "utf8"))
  const summary = JSON.parse(await readFile(join(group.dir, "summary.json"), "utf8"))
  const sources = fingerprint.sources.map((source: { relDir: string; opponentRound: number }) => source)
  const invalidSources = sources.filter((source: { opponentRound: number }) => source.opponentRound >= 1)
  const invalidSeeds = summary.perGame.map((game: { seed: number }) => game.seed).filter((seed: number) => !expected.has(seed))
  if (invalidSources.length || invalidSeeds.length || summary.seedPool?.poolId !== "E1") {
    throw new Error(`evidence audit failed for ${group.dir}: ${JSON.stringify({ invalidSources, invalidSeeds, pool: summary.seedPool })}`)
  }
  groups.push({
    group: `vs-${group.opponentDeckIndex}-r${group.opponentRound}`,
    games: group.gameCount,
    opponentRound: group.opponentRound,
    summaryPool: summary.seedPool.poolId,
    sources: sources.map((source: { relDir: string }) => source.relDir),
  })
}
if (result.totalGames !== 48 || groups.length !== 4) {
  throw new Error(`unexpected evidence coverage: groups=${groups.length}, games=${result.totalGames}`)
}
const report = {
  schema: "nesy-fm-evidence-isolation-audit/1",
  unit: "deepseek-flash/v4.0/3/r1",
  passed: true,
  excludeFutureOpponents: true,
  skippedFutureChain: {
    pair: "deepseek-flash@r1__vs__deepseek-flash@r0",
    cell: "0-vs-3",
    seeds: [31581012, 31581013, 31581014, 31581015],
  },
  totalGames: result.totalGames,
  groups,
}
await writeFile(join(auditOut, "evidence-audit.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")
console.log(JSON.stringify(report, null, 2))
