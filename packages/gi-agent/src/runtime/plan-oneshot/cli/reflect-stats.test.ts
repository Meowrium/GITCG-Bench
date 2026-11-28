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

import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { computePortfolioId } from "../portfolio.js"
import { computePlanId } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { reflectStatsSection } from "./reflect-stats.js"

const pkg = fileURLToPath(new URL("../../../../", import.meta.url))
const plan: GamePlanV1 = {
  version: "GamePlanV1", planId: "aa0000000001", parentPlanId: null, createdAt: "2026-01-01T00:00:00Z", author: "manual",
  context: { gameVersion: "v4.0.0", deckCode: "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA", opponent: { kind: "unknown_deck" } },
  predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
  opening: { chooseActive: [], mulligan: [], reroll: [] }, phases: [], rules: [{ priority: 1, then: { action_case: "useSkill" }, reason: "test fixture" }], fallback: { policy: "conservative" },
}
plan.planId = computePlanId(plan)
const alternateDeck = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const asJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value))
const fixtureSummary = { gameVersion: "v4.0.0", planId: plan.planId, games: 2, wins: 1, losses: 0, draws: 1, winRate: 0.5, avgCoverage: 0.8, avgRounds: 6, fallbackRate: 0,
  perRuleHits: {}, perRuleThenMiss: {}, perGame: [{ gameDir: "game-1", planSide: 0, winner: null }, { gameDir: "game-2", planSide: 1, winner: 1 }] }

// Run the actual entry but never allow a model request or a game. Only GET gets a
// synthetic 404 (static asset lookup). Any attempted POST/socket is a distinct
// failing exit status, not a generic refusal that a negative test could pass on.
async function cliFixture(dir: string) {
  const preload = join(dir, "stop-at-prompt.mjs")
  await writeFile(preload, String.raw`import fs from 'node:fs'; import fsp from 'node:fs/promises'; import net from 'node:net'; import {syncBuiltinESMExports} from 'node:module';
const exists = fs.existsSync; fs.existsSync = (p) => !/(?:^|[\\/])\.env(?:$|\.)/.test(String(p)) && exists(p);
net.Socket.prototype.connect = () => process.exit(81);
globalThis.fetch = async (_url, init) => { if ((init?.method ?? 'GET') === 'GET') return Response.json({}, {status:404}); process.exit(82) };
const write = fsp.writeFile; fsp.writeFile = async (...args) => {await write(...args); if (String(args[0]).endsWith('.prompt.txt')) process.exit(27)}; syncBuiltinESMExports();`)
  const manifestPath = join(dir, "portfolio.json")
  const manifest = { version: "PlanPortfolioV1", generalPlan: "general.json", singles: [] }
  const archive = { ...manifest, portfolioId: computePortfolioId({ generalId: plan.planId, singles: [] }), resolved: { generalId: plan.planId, singles: {} }, routing: "general-only" }
  await asJson(join(dir, "general.json"), plan)
  await asJson(manifestPath, manifest)
  const groups = [join(dir, "group-a"), join(dir, "group-b")]
  for (const group of groups) {
    await mkdir(group)
    await asJson(join(group, "summary.json"), fixtureSummary)
    await asJson(join(group, "plan.side0.json"), plan)
    await asJson(join(group, "portfolio.side0.json"), archive)
  }
  const invoke = async (runs: string[], out: string, ...flags: string[]) => {
    const args = [join(pkg, "../config/bin/gnx.mjs"), "--import", pathToFileURL(preload).href, "src/runtime/plan-oneshot/cli/run-plan-reflect.ts", "--run-dir", runs.join(","), "--out", out, ...flags]
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|SYSTEMROOT|TEMP|TMP|PATHEXT|COMSPEC|LOCALAPPDATA|APPDATA)$/i.test(k)))
    try {
      const { stderr } = await promisify(execFile)(process.execPath, args, { cwd: pkg, encoding: "utf8", timeout: 60_000, env })
      return { status: 0, stderr }
    } catch (error) {
      const e = error as { code?: number; stderr?: string; killed?: boolean }
      if (e.killed || typeof e.code !== "number") throw error
      return { status: e.code, stderr: e.stderr ?? "" }
    }
  }
  const portfolioFlags = ["--portfolio", manifestPath, "--patch", "--round", "4", "--turns", "2"]
  return { groups, invoke, portfolioFlags }
}

// Byte-for-byte snapshot includes files the command should never open for writing,
// nested artifacts, and newly created entries (adding a sidecar must also fail).
async function snapshot(dir: string): Promise<Record<string, string>> {
  const tree: Record<string, string> = {}
  const walk = async (prefix: string): Promise<void> => {
    for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
      const key = prefix + entry.name
      if (entry.isDirectory()) { tree[key + "/"] = ""; await walk(key + "/") }
      else tree[key] = (await readFile(join(dir, key))).toString("base64")
    }
  }
  await walk("")
  return tree
}

describe("reflect-improvement P0: full-batch reflection", () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "reflect-stats-test-")) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it("counts both seats at the same seed, a draw with no trace, and one observation per own action", async () => {
    const perGame = [{ gameDir: "game-1", seed: 7, planSide: 1, winner: 1 }, { gameDir: "game-2", seed: 7, planSide: 0, winner: null }]
    await mkdir(join(dir, "game-1"))
    await writeFile(join(dir, "game-1", "plan_trace.json"), "wrong archive side")
    const a = { method: "action", seq: 1, fallbackUsed: false, thenMiss: ["a", "b", "c"] }
    await writeFile(join(dir, "game-1", "plan_trace.side1.json"), JSON.stringify({ side: 1, entries: [
      { method: "selectCard", seq: 0, fallbackUsed: true }, a, a, { ...a, seq: 2, fallbackUsed: true, thenMiss: [] },
    ] }))
    const text = await reflectStatsSection([{ dir, summary: { games: 2, perGame } }], 1)
    for (const s of ["Sample N=2", "readable own traces=1/2", "Seat 0 wins/games=0/1", "Seat 1 wins/games=1/1", "actionPoints=2", "actionFallbackRate=1/2", "thenMissPointRate=1/2"]) expect(text).toContain(s)
  })

  it("marks unknown fields and empty denominators instead of counting them as zero", async () => {
    const perGame = [{ gameDir: "game-1", planSide: 0 }]
    await mkdir(join(dir, "game-1"))
    await writeFile(join(dir, "game-1", "plan_trace.json"), JSON.stringify({ side: 0, entries: [{ method: "action", seq: 0 }] }))
    const text = await reflectStatsSection([{ dir, summary: { games: 1, perGame } }], 0)
    for (const key of ["Seat 0 wins/games=NA", "Seat 1 wins/games=NA (zero denominator)", "actionFallbackRate=NA", "thenMissPointRate=NA", "fallbackUsed=1, thenMiss=1"]) expect(text).toContain(key)
  })

  // Run the production entrypoint, stopping at the first local prompt write. No
  // game runner, provider, credential file, or network connection is needed.
  it("writes only the opted-in pooled statistics to the actual CLI prompt and rejects invalid arms before it", async () => {
    const { groups, invoke } = await cliFixture(dir)
    const runs = [groups[0]!]
    const prompt = async (...flags: string[]) => {
      const out = flags.includes("on") ? join(dir, "new-single-tree", "candidate.json") : join(dir, "legacy.json")
      const result = await invoke(runs, out, "--evidence", "engine-only", ...flags)
      expect(result.status, result.stderr).toBe(27)
      return readFile(`${out}.prompt.txt`, "utf8")
    }
    const on = await prompt("--reflect-stats", "on")
    expect(on).toContain("Seat 0 wins/games=0/1")
    expect(on).toContain("Seat 1 wins/games=1/1")
    expect(on).toContain("readable own traces=0/2")
    expect(on).toContain("actionFallbackRate=NA (zero denominator)")
    const off = await prompt("--reflect-stats", "off")
    expect(off).not.toContain("# Full-batch seats")
    expect(await prompt()).toBe(off)
    for (const [flags, msg] of [
      [["--reflect-stats"], "requires on|off"], [["--reflect-stats", "yes"], "requires on|off"], [["--evidence", "oracle-lite", "--reflect-stats", "on"], "requires --evidence engine-only"],
    ] as const) {
      const r = await invoke(runs, join(dir, "invalid-single", "candidate.json"), ...flags)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(msg)
    }
    await asJson(join(runs[0]!, "summary.json"), { ...fixtureSummary, gameVersion: "v6.3.0" })
    const mismatch = await invoke(runs, join(dir, "invalid-single", "candidate.json"), "--evidence", "engine-only", "--force", "--reflect-stats", "on")
    expect(mismatch.status).toBe(1)
    expect(mismatch.stderr).toContain("v4.0.0")
  }, 180_000)

  it.each([
    ["wrong second summary version", "summary.json", { ...fixtureSummary, gameVersion: "v6.3.0" }, "summary.gameVersion"],
    ["absent second summary version", "summary.json", { ...fixtureSummary, gameVersion: undefined }, "summary.gameVersion"],
    ["absent second own-plan version", "plan.side0.json", { ...plan, context: { ...plan.context, gameVersion: undefined } }, "plan.context.gameVersion"],
    ["absent second schema version", "plan.side0.json", { ...plan, version: undefined }, "plan.version"],
    ["wrong second group plan ID", "plan.side0.json", { ...plan, planId: "other-generation" }, "plan.planId"],
    ["optional summary deck disagrees", "summary.json", { ...fixtureSummary, deckCode: alternateDeck }, "summary.deckCode"],
    ["second own deck mismatch", "plan.side0.json", { ...plan, context: { ...plan.context, deckCode: alternateDeck } }, "plan.context.deckCode"],
    ["optional summary ID disagrees", "summary.json", { ...fixtureSummary, planId: "wrong-id" }, "summary.planId"],
  ] as const)("strict alone refuses %s despite --force before creating any sidecar", async (_case, file, value, reason) => {
    const { groups, portfolioFlags, invoke } = await cliFixture(dir)
    await asJson(join(groups[1]!, file), value)
    const out = join(dir, "new-attempt")
    const before = await snapshot(dir)
    const r = await invoke(groups, out, ...portfolioFlags, "--force", "--evidence", "engine-only", "--reflect-strict-validation", "on")
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toContain("group-b")
    expect(r.stderr).toContain(reason)
    expect(await snapshot(dir)).toEqual(before)
  }, 90_000)

  it("metrics alone requires explicit V4 evidence in every group even with --force", async () => {
    const { groups, portfolioFlags, invoke } = await cliFixture(dir)
    await asJson(join(groups[1]!, "summary.json"), { ...fixtureSummary, gameVersion: undefined })
    const before = await snapshot(dir)
    const r = await invoke(groups, join(dir, "invalid-metrics"), ...portfolioFlags, "--force", "--evidence", "engine-only", "--reflect-metrics", "on")
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toMatch(/group-b.*summary\.gameVersion/)
    expect(await snapshot(dir)).toEqual(before)
  }, 90_000)

  it.each(["--reflect-strict-validation", "--reflect-metrics"])("refuses %s with oracle evidence before output", async flag => {
    const { groups, portfolioFlags, invoke } = await cliFixture(dir)
    const before = await snapshot(dir)
    const r = await invoke(groups, join(dir, "bad-arm"), ...portfolioFlags, "--evidence", "oracle", flag, "on")
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toMatch(/engine-only/)
    expect(await snapshot(dir)).toEqual(before)
  }, 90_000)

  it.each([
    ["portfolio strict", "--reflect-strict-validation", true],
    ["portfolio metrics", "--reflect-metrics", true],
    ["single-tree stats", "--reflect-stats", false],
  ] as const)("rejects existing %s output without touching nested evidence, logs or plans", async (_case, flag, portfolio) => {
    const { groups, portfolioFlags, invoke } = await cliFixture(dir)
    const root = join(dir, "occupied")
    // Include malformed binary data, so text parsing / reserialization isn't equivalent.
    for (const [i, name] of ["strict-candidate-1/submission.json", "strict-candidate-2/single.0.json", "reflect.strict.json", "reflect.prompt.txt", "reflect.requests.jsonl", "plans/general.r4.json", "portfolio.json", "candidate.json", "not-yet-written.json.prompt.txt"].entries()) {
      const path = join(root, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, Buffer.from([255, 0, i, 10]))
    }
    const before = await snapshot(dir)
    // In single-tree mode the requested file itself is absent: refusing only existing
    // files, while reusing their parent and clobbering sidecars, would not pass here.
    const r = await invoke(groups, portfolio ? root : join(root, "not-yet-written.json"), ...(portfolio ? portfolioFlags : []), "--evidence", "engine-only", flag, "on")
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toMatch(/fresh directory/)
    expect(await snapshot(dir)).toEqual(before)
  }, 90_000)

  it("two simultaneous strict CLI processes get one fresh portfolio output; interruption never permits reuse", async () => {
    const { groups, portfolioFlags, invoke } = await cliFixture(dir)
    const root = join(dir, "race")
    const once = () => invoke(groups, root, ...portfolioFlags, "--evidence", "engine-only", "--reflect-strict-validation", "on")
    const pair = await Promise.all([once(), once()])
    expect(pair.map(r => r.status).sort(), JSON.stringify(pair)).toEqual([1, 27])
    expect(pair.find(r => r.status === 1)!.stderr).toMatch(/fresh directory/)
    const interrupted = await snapshot(dir)
    expect(interrupted).toHaveProperty(["race/reflect.prompt.txt"])
    const retry = await once()
    expect(retry.status, retry.stderr).toBe(1)
    expect(retry.stderr).toMatch(/fresh directory/)
    expect(await snapshot(dir)).toEqual(interrupted)
  }, 180_000)
})
