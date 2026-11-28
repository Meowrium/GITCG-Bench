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
 * Independent-replicate, multi-generation route strength driver.
 *
 * Only the existing plan:batch / plan:validate / plan:reflect CLIs are orchestrated. Evidence and
 * held-out batches are engine-only; reflect is the sole paid stage and is deliberately sequential.
 * Baseline/evidence/held-out batches use a bounded async pool, so O1/O2/O3 can run concurrently.
 * Deck shards are safe in separate processes: per-deck locks exclude duplicate work and one shared
 * lock makes charge reservation plus shared-state writes atomic across both shards.
 *
 * Every attempt has its own directory. A technical retry never overwrites the failed attempt and
 * always reuses the pre-registered seeds/argv. Quality failures (turn cap, salvage, incomplete
 * scope, validation/lineage failure) are never retryable and never advance their chain.
 *
 * Usage from packages/gi-agent:
 *   pnpm exec gnx scripts/ops/route-strength-replicates.ts --stage=all --dry-run
 *   pnpm exec gnx scripts/ops/route-strength-replicates.ts --stage=preflight
 *   pnpm exec gnx scripts/ops/route-strength-replicates.ts --stage=all --deck=A
 *   pnpm exec gnx scripts/ops/route-strength-replicates.ts --stage=heldout --deck=B --jobs=3
 *   pnpm exec gnx scripts/ops/route-strength-replicates.ts --stage=all --retry   # technical only
 *   pnpm exec gnx scripts/ops/route-strength-replicates.ts --stage=lock-check --probe-hold-ms=2000
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { hostname } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { runPool, spawnPnpmAsync } from "./async-pool.js"
import {
  archiveEvidenceBatch,
  archiveHeldOutBatch,
  assertRouteDiskLimit,
  assertRouteLineage,
  verifyFrozenExternalOpponents,
  verifyStoredBatch,
  withRouteDiskCharge,
  type RouteStorageManifest,
} from "./route-strength-storage.js"
import {
  ROUTE_REPLICATES_SCHEMA,
  assertRouteOutputRoot,
  baselineBatchesOf,
  buildAllRouteBatches,
  buildRouteMatrix,
  evidenceBatchOf,
  heldoutBatchesOf,
  isRecoveredRouteUnit,
  isTechnicalRouteFailure,
  mergeRouteCharges,
  normalizeRouteReflectArgv,
  plannedOpeningProbeGames,
  plannedRouteGames,
  routeChargeTotals,
  routeDirectParentBlockReason,
  routeReflectArgv,
  routeReservationRefusal,
  runWithRouteParentGate,
  totalObservedTokenFields,
  validateRouteBatchSummary,
  validateRouteConfig,
  type BatchKind,
  type DeckId,
  type OpponentId,
  type RouteBatch,
  type RouteBatchSummary,
  type RouteCharge,
  type RouteChargeEntry,
  type RouteDeck,
  type RouteOpponent,
  type RouteStrengthConfig,
  type RouteTotals,
  type RouteUnit,
} from "./route-strength-replicates-lib.js"
import {
  classifyOpeningProbeRun,
  derivedSidecarPathOf,
  deriveReflectInput,
  openingProbeArgvOf,
  openingProbeBlockedPathOf,
  openingProbeExpectationOf,
  classifyOpeningProbeAttempts,
  OPENING_PROBE_FAILURE_SCHEMA,
  OPENING_PROBE_OFF_ARM_STATUS,
  openingProbeBlockedIssues,
  openingProbeRefOf,
  openingProbeReportIssues,
  openingProbeReportPathOf,
  openingProbeSeedCoverageOf,
  openingProbeSidecarNameOf,
  ROUTE_OPENING_PROBE_SIDE,
  type OpeningProbeAttemptFiles,
  type OpeningProbeExpectation,
  type OpeningProbeRunStatus,
} from "./route-strength-opening-probe.js"
import { OPENING_PROBE_BLOCKED_SCHEMA } from "../../src/runtime/plan-oneshot/opening-probe-contract.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const GI = resolve(HERE, "../..")
const DEFAULT_CONFIG = join(HERE, "route-strength-replicates.config.json")
const MARKER = ".route-strength-replicates.json"
const NEUTRAL_NOTE = `# Pre-registered independent-replicate experiment

This session revises one plan using only the supplied engine-only evidence against the deck's frozen
r0. The off/on arms, replicate chains and generations are separate sessions. Do not assume or ask
for held-out results. Complete the declared scope and submit a normal final artifact.
`

const argv = process.argv.slice(2).filter((token) => token !== "--")
function flagOf(name: string, fallback?: string): string | undefined {
  const exact = argv.indexOf(`--${name}`)
  if (exact >= 0) return argv[exact + 1] ?? fallback
  const prefixed = argv.find((token) => token.startsWith(`--${name}=`))
  return prefixed?.slice(prefixed.indexOf("=") + 1) ?? fallback
}
const stage = flagOf("stage", "preflight")!
const dryRun = argv.includes("--dry-run")
const retry = argv.includes("--retry")
const onlyDeck = flagOf("deck") as DeckId | undefined
const onlyUnit = flagOf("unit")
const onlyOpponent = flagOf("opponent") as OpponentId | undefined
const generationFlag = flagOf("generation")
const jobsFlag = Number(flagOf("jobs", "0"))
const probeGames = Number(flagOf("probe-games", "0")) || 0
const probeHoldMs = Number(flagOf("probe-hold-ms", "1500")) || 1500
const shardWaitMs = Number(flagOf("shard-wait-ms", "0")) || 0
const configPath = resolve(GI, flagOf("config", relative(GI, DEFAULT_CONFIG))!)
const configText = readFileSync(configPath, "utf8")
const configSha256 = createHash("sha256").update(configText).digest("hex")
const cfg = JSON.parse(configText) as RouteStrengthConfig
const OUT = assertRouteOutputRoot(GI, cfg.outputRoot, cfg.recovery !== undefined)
const units = buildRouteMatrix(cfg)
const unitById = new Map(units.map((unit) => [unit.unitId, unit]))
const deckById = new Map(cfg.decks.map((deck) => [deck.id, deck]))
const opponentById = new Map(cfg.opponents.map((opponent) => [opponent.id, opponent]))
const jobs = Number.isInteger(jobsFlag) && jobsFlag > 0 ? Math.min(jobsFlag, 12) : cfg.battleConcurrency

const readJson = <T = any>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T
const readJsonSoft = <T = any>(path: string): T | null => {
  if (!existsSync(path)) return null
  try { return readJson<T>(path) } catch { return null }
}
const readTextSoft = (path: string): string | null => {
  if (!existsSync(path)) return null
  try { return readFileSync(path, "utf8") } catch { return null }
}
const rel = (path: string): string => relative(GI, path).replace(/\\/g, "/")
const abs = (path: string): string => resolve(GI, path)
const now = (): string => new Date().toISOString()
const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex")
function writeTextAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text, "utf8")
  renameSync(tmp, path)
}
const writeJson = (path: string, value: unknown): void => writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`)
const appendText = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, text, "utf8")
}
function log(message: string): void {
  console.log(`[${now()}] ${message}`)
}
function tail(text: string, lines = 12): string {
  return text.trim().split(/\r?\n/).slice(-lines).join("\n")
}

// ── paths ──────────────────────────────────────────────────────────────────
const logsRoot = join(OUT, "logs")
const chargesPath = join(logsRoot, "charges.jsonl")
const sharedLockPath = join(logsRoot, "shared.lock")
const unitDirOf = (unit: RouteUnit): string => join(OUT, "units", unit.unitId)
const r0PathOf = (deck: DeckId): string => join(OUT, "r0", `${deck}.json`)
const opponentPathOf = (opponent: OpponentId): string => join(OUT, "opponents", `${opponent}.json`)
const notePath = join(OUT, "notes", "route-neutral.md")
const publishedPathOf = (unit: RouteUnit): string => join(OUT, "generations", unit.chainId, `r${unit.generation}.json`)
const reflectOutOf = (unit: RouteUnit, attempt: number): string => join(unitDirOf(unit), "out", `attempt-${attempt}`, "revised.json")
const evidenceDirOf = (unit: RouteUnit, attempt: number): string => join(unitDirOf(unit), "evidence", `attempt-${attempt}`)
const heldoutDirOf = (unit: RouteUnit, opponent: OpponentId, attempt: number): string => join(unitDirOf(unit), "heldout", opponent, `attempt-${attempt}`)
// opening 候选授权通道（默认关闭）：每代每 unit 一个探针目录 + 一个派生 reflect 输入目录。
// 关闭时这两个路径从不被创建/读取；代际隔离由 unitId（含 r<N>）承担 ⇒ r2/r3 不复用旧代探针。
const openingProbeDirOf = (unit: RouteUnit, attempt: number): string => join(unitDirOf(unit), "opening-probe", `attempt-${attempt}`)
const openingProbeRootDirOf = (unit: RouteUnit): string => join(unitDirOf(unit), "opening-probe")
const reflectInputDirOf = (unit: RouteUnit): string => join(unitDirOf(unit), "reflect-input")
const baselineDirOf = (deck: DeckId, opponent: OpponentId, attempt: number): string => join(OUT, "baseline", deck, opponent, `attempt-${attempt}`)
const parentPathOf = (unit: RouteUnit): string => {
  if (unit.generation === 1) return r0PathOf(unit.deck)
  const parent = unitById.get(`${unit.chainId}.r${unit.generation - 1}`)
  if (!parent) throw new Error(`missing parent spec for ${unit.unitId}`)
  return publishedPathOf(parent)
}
const recoveredUnit = (): RouteUnit | null => cfg.recovery ? unitById.get(cfg.recovery.unitId) ?? null : null
const recoveredSourceOut = (): string | null => cfg.recovery ? abs(cfg.recovery.planFile) : null
const isRecovered = (unit: RouteUnit): boolean => isRecoveredRouteUnit(cfg, unit)

// ── exclusive file locks ───────────────────────────────────────────────────
class LockBusy extends Error {}
interface LockHandle { release: () => void }
interface LockHolder { pid: number; host: string; acquiredAt: string; label: string }
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" }
}
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
function lockHolder(path: string): LockHolder | null {
  try { return readJson<LockHolder>(path) } catch { return null }
}
function acquireLock(path: string, label: string, timeoutMs: number): LockHandle {
  mkdirSync(dirname(path), { recursive: true })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const fd = openSync(path, "wx")
      const holder: LockHolder = { pid: process.pid, host: hostname(), acquiredAt: now(), label }
      try { writeSync(fd, `${JSON.stringify(holder)}\n`) } finally { closeSync(fd) }
      return {
        release: () => {
          try {
            const current = lockHolder(path)
            if (current === null || current.pid === process.pid) unlinkSync(path)
          } catch { /* already released or superseded */ }
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    const holder = lockHolder(path)
    const holderDead = holder !== null && holder.host === hostname() && !pidAlive(holder.pid)
    // A live holder is never broken by age: paid reflect sessions may legitimately take hours.
    if (holderDead || (holder === null && Date.now() - statSync(path).mtimeMs > 10 * 60_000)) {
      try { unlinkSync(path) } catch { /* another breaker won */ }
      continue
    }
    if (Date.now() >= deadline) {
      throw new LockBusy(`${rel(path)} held by pid ${String(holder?.pid ?? "?")} on ${String(holder?.host ?? "?")} (${label})`)
    }
    sleepSync(250)
  }
}
function withSharedLock<T>(fn: () => T): T {
  if (dryRun) return fn()
  const lock = acquireLock(sharedLockPath, "shared budget/state", 2 * 60_000)
  try { return fn() } finally { lock.release() }
}
const shardLocks: LockHandle[] = []
function decksInScope(): RouteDeck[] {
  if (onlyDeck === undefined) return cfg.decks
  const deck = deckById.get(onlyDeck)
  if (!deck) throw new Error(`unknown --deck ${onlyDeck}; expected A or B`)
  return [deck]
}
function acquireShardLocks(): void {
  for (const deck of decksInScope()) shardLocks.push(acquireLock(join(logsRoot, `shard-${deck.id}.lock`), `deck ${deck.id}`, shardWaitMs))
}
function releaseShardLocks(): void {
  while (shardLocks.length > 0) shardLocks.pop()?.release()
}
function assertRootMayBeTouched(): void {
  if (!existsSync(OUT)) return
  const entries = readdirSync(OUT)
  if (entries.length > 0 && !existsSync(join(OUT, MARKER))) {
    throw new Error(`refusing to write non-owned/nonempty experiment directory ${OUT}; choose a new output directory`)
  }
  const marker = readJsonSoft<{ configSha256?: string }>(join(OUT, MARKER))
  if (marker && marker.configSha256 !== configSha256) throw new Error("experiment marker config hash differs; refusing to mix configurations")
}

// ── environment and plan metadata ──────────────────────────────────────────
function dotEnv(): Record<string, string> {
  const path = join(GI, ".env")
  const text = readTextSoft(path)
  if (text === null) return {}
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim())
    if (!match) continue
    let value = match[2]!.trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    out[match[1]!] = value
  }
  return out
}
function reflectEnv(): { env: NodeJS.ProcessEnv; missing: string[] } {
  const fileEnv = dotEnv()
  const keyName = cfg.modelEnv.apiKeyEnv
  const urlName = cfg.modelEnv.baseUrlEnv
  const apiKey = fileEnv[keyName] ?? process.env[keyName] ?? ""
  return {
    env: {
      ...process.env,
      ...fileEnv,
      OPENAI_API_KEY: apiKey,
      OPENAI_BASE_URL: fileEnv[urlName] ?? process.env[urlName] ?? cfg.modelEnv.fallbackBaseUrl,
      OPENAI_MODEL: cfg.model,
      LLM_TIMEOUT_MS: process.env.LLM_TIMEOUT_MS ?? "3600000",
    },
    missing: apiKey ? [] : [keyName],
  }
}
interface PlanMeta {
  readable: boolean
  planId: string | null
  parentPlanId: string | null
  derivedFromPlanId: string | null
  deckCode: string | null
  gameVersion: string | null
  salvage: boolean
  raw: any
}
function planMetaOf(path: string): PlanMeta {
  const plan = readJsonSoft(path)
  return {
    readable: plan !== null,
    planId: typeof plan?.planId === "string" ? plan.planId : null,
    parentPlanId: typeof plan?.parentPlanId === "string" ? plan.parentPlanId : null,
    derivedFromPlanId: typeof plan?.derivedFromPlanId === "string" ? plan.derivedFromPlanId : null,
    deckCode: typeof plan?.context?.deckCode === "string" ? plan.context.deckCode : null,
    gameVersion: typeof plan?.context?.gameVersion === "string" ? plan.context.gameVersion : null,
    salvage: plan?.sampling?.salvage === true,
    raw: plan,
  }
}
function deepHasKey(value: unknown, key: string): boolean {
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some((entry) => deepHasKey(entry, key))
  const record = value as Record<string, unknown>
  return Object.prototype.hasOwnProperty.call(record, key) || Object.values(record).some((entry) => deepHasKey(entry, key))
}

// ── append-only charge ledger ──────────────────────────────────────────────
function readCharges(): RouteCharge[] {
  const text = readTextSoft(chargesPath)
  if (text === null) return []
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
  const charges: RouteCharge[] = []
  lines.forEach((line, index) => {
    try { charges.push(JSON.parse(line) as RouteCharge) } catch (error) {
      // Only a final torn line is tolerable (crash during append); earlier damage is corruption.
      if (index !== lines.length - 1) throw new Error(`charges.jsonl is corrupt at record ${index + 1}: ${String(error)}`)
    }
  })
  return charges
}
function appendCharge(charge: RouteCharge): void {
  appendText(chargesPath, `${JSON.stringify(charge)}\n`)
}
function ledger(): RouteChargeEntry[] { return mergeRouteCharges(readCharges()) }
function chargesFor(ref: string): RouteCharge[] {
  return ledger().filter((entry) => entry.reservation.ref === ref)
    .map((entry) => ({ ...entry.reservation, ...(entry.settlement ?? {}) }))
}
function reserve(kind: RouteCharge["kind"], ref: string, unitId: string | null, attempt: number, request: { sessions?: number; games?: number; responsesPlanned?: number }): RouteCharge {
  return withSharedLock(() => {
    const refusal = routeReservationRefusal(cfg, ledger(), { ...request, kind })
    if (refusal) throw new Error(`budget refused: ${refusal}`)
    const charge: RouteCharge = {
      chargeId: `${kind}:${ref}:attempt-${attempt}`,
      kind,
      ref,
      ...(unitId ? { unitId } : {}),
      attempt,
      startedAt: now(),
      sessions: request.sessions ?? 0,
      games: request.games ?? 0,
      responsesPlanned: request.responsesPlanned ?? 0,
      reserved: true,
    }
    appendCharge(charge)
    return charge
  })
}
function settle(charge: RouteCharge, result: Partial<RouteCharge>): void {
  withSharedLock(() => appendCharge({ ...charge, ...result, settled: true }))
}
function retryAllowed(ref: string): { ok: boolean; reason: string } {
  const entries = ledger().filter((entry) => entry.reservation.ref === ref)
  if (entries.length === 0) return { ok: false, reason: "no previous attempt" }
  if (entries.length >= 2) return { ok: false, reason: "technical retry already spent (maximum two attempts)" }
  const latest = entries[entries.length - 1]!
  if (latest.settlement === null) return { ok: true, reason: "previous attempt is unsettled (driver/process crash)" }
  if (latest.settlement.technical === true) return { ok: true, reason: latest.settlement.note ?? "technical failure" }
  return { ok: false, reason: "previous failure was semantic/quality, not technical" }
}

// ── batch specifications and validation ────────────────────────────────────
interface RuntimeBatch extends RouteBatch {
  attempt: number
  planFile: string
  opponentPlanFile: string
  opponentDeckCode: string
  expectedPlanId: string
  expectedOpponentPlanId: string
  outDir: string
}
function runtimeBatch(batch: RouteBatch, attempt: number): RuntimeBatch {
  const deck = deckById.get(batch.deck)!
  const opponent = opponentById.get(batch.opponentId)!
  if (batch.kind === "baseline") {
    return { ...batch, attempt, planFile: r0PathOf(batch.deck), opponentPlanFile: opponentPathOf(batch.opponentId), opponentDeckCode: opponent.deckCode, expectedPlanId: deck.r0PlanId, expectedOpponentPlanId: opponent.planId, outDir: baselineDirOf(batch.deck, batch.opponentId, attempt) }
  }
  const unit = unitById.get(batch.unitId!)!
  if (batch.kind === "evidence") {
    const parent = planMetaOf(parentPathOf(unit))
    return { ...batch, attempt, planFile: parentPathOf(unit), opponentPlanFile: r0PathOf(unit.deck), opponentDeckCode: deck.deckCode, expectedPlanId: parent.planId ?? "", expectedOpponentPlanId: deck.r0PlanId, outDir: evidenceDirOf(unit, attempt) }
  }
  const published = planMetaOf(publishedPathOf(unit))
  return { ...batch, attempt, planFile: publishedPathOf(unit), opponentPlanFile: opponentPathOf(batch.opponentId), opponentDeckCode: opponent.deckCode, expectedPlanId: published.planId ?? "", expectedOpponentPlanId: opponent.planId, outDir: heldoutDirOf(unit, batch.opponentId, attempt) }
}
interface BatchReading {
  ok: boolean
  errors: string[]
  summary: RouteBatchSummary | null
  opponentSummary: RouteBatchSummary | null
  attempt: number
  outDir: string
  storage: RouteStorageManifest | null
}
function readBatch(spec: RuntimeBatch): BatchReading {
  const summary = readJsonSoft<RouteBatchSummary>(join(spec.outDir, "summary.json"))
  const opponentSummary = readJsonSoft<RouteBatchSummary>(join(spec.outDir, "summary.side1.json"))
  const storage = readJsonSoft<RouteStorageManifest>(join(spec.outDir, "storage-manifest.json"))
  if (!summary) return { ok: false, errors: ["summary.json missing/unreadable"], summary: null, opponentSummary, attempt: spec.attempt, outDir: spec.outDir, storage }
  const errors = validateRouteBatchSummary(summary, {
    planId: spec.expectedPlanId,
    opponentPlanId: spec.expectedOpponentPlanId,
    opponentSummary,
    seedBase: spec.seedBase,
    games: spec.games,
    gameVersion: cfg.gameVersion,
  })
  const side0 = planMetaOf(join(spec.outDir, "plan.side0.json"))
  const side1 = planMetaOf(join(spec.outDir, "plan.side1.json"))
  if (side0.planId !== spec.expectedPlanId) errors.push(`plan.side0.json ${String(side0.planId)} != ${spec.expectedPlanId}`)
  if (side1.planId !== spec.expectedOpponentPlanId) errors.push(`plan.side1.json ${String(side1.planId)} != ${spec.expectedOpponentPlanId}`)
  return { ok: errors.length === 0, errors, summary, opponentSummary, attempt: spec.attempt, outDir: spec.outDir, storage }
}
function latestBatchReading(batch: RouteBatch): BatchReading | null {
  for (let attempt = 2; attempt >= 1; attempt--) {
    const spec = runtimeBatch(batch, attempt)
    if (!existsSync(spec.outDir) && chargesFor(batch.batchId).length < attempt) continue
    const reading = readBatch(spec)
    if (reading.ok) return reading
  }
  const attempts = Math.max(1, chargesFor(batch.batchId).length)
  return readBatch(runtimeBatch(batch, attempts))
}
async function ensureBatchStorage(batch: RouteBatch, reading: BatchReading): Promise<BatchReading> {
  if (!reading.ok || !reading.summary) throw new Error(`${batch.batchId}: cannot archive an incomplete batch`)
  if (reading.storage?.complete === true) {
    const verified = await verifyStoredBatch(reading.outDir)
    if (verified.planId !== reading.summary.planId || verified.opponentPlanId !== reading.opponentSummary?.planId
      || verified.games !== batch.games || verified.seedBase !== batch.seedBase) {
      throw new Error(`${batch.batchId}: storage manifest identity differs from the pre-registered batch`)
    }
    return { ...reading, storage: verified }
  }
  // A missing or explicitly incomplete manifest is resumable. archiveBatch first persists every
  // game's hash, then prunes, so a driver crash between those steps does not require new games.
  const reserveBytes = Math.max(1, batch.games * 2 * 1024 ** 2)
  return withRouteDiskCharge({
    outRoot: OUT,
    chargeId: `storage:${batch.batchId}:attempt-${reading.attempt}`,
    bytes: reserveBytes,
    hardLimitBytes: cfg.trace.experimentHardCapBytes,
    resumeExisting: true,
  }, async () => {
    await assertRouteDiskLimit(OUT, cfg.trace.experimentHardCapBytes)
    const options = {
      batchDir: reading.outDir,
      planId: reading.summary!.planId,
      opponentPlanId: reading.opponentSummary!.planId,
      expectedGames: batch.games,
      sampleKey: `${cfg.experimentId}/${batch.batchId}/${reading.summary!.planId}/${reading.opponentSummary!.planId}`,
    }
    const manifest = batch.kind === "evidence" ? await archiveEvidenceBatch(options) : await archiveHeldOutBatch(options)
    await assertRouteDiskLimit(OUT, cfg.trace.experimentHardCapBytes)
    return { ...reading, storage: manifest }
  })
}

function batchConfigOf(spec: RuntimeBatch): Record<string, unknown> {
  return {
    planFile: rel(spec.planFile),
    opponent: { type: "plan", planFile: rel(spec.opponentPlanFile) },
    opponentDeckCode: spec.opponentDeckCode,
    games: spec.games,
    seedBase: spec.seedBase,
    alternateFirstPlayer: true,
    concurrency: 1,
    outDir: rel(spec.outDir),
    gameVersion: cfg.gameVersion,
    traceSignatures: "lean",
  }
}
function treeBytes(root: string): number {
  if (!existsSync(root)) return 0
  let total = 0
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`refusing symlink in experiment tree: ${path}`)
    if (entry.isDirectory()) total += treeBytes(path)
    else if (entry.isFile()) total += statSync(path).size
  }
  return total
}
interface BatchOutcome { ok: boolean; failures: string[]; reading: BatchReading | null }
/**
 * Evidence storage is deferred for probe-enabled on units whose probe has not produced a
 * terminal product yet: `plan:opening-probe` must read the full pre-registered evidence
 * ladder BEFORE the fixed-index archival prunes it to 2/8. The probe stage archives the
 * same batch (same `archiveEvidenceBatch`, same sampling/budget) once the probe is done.
 */
interface BatchRunOptions {
  deferStorage?: boolean
}
async function runBatch(batch: RouteBatch, options: BatchRunOptions = {}): Promise<BatchOutcome> {
  // Defensive entrypoint: this must precede latestBatchReading, retry handling, every reserve,
  // every spawn and every storage archive. Stage-level filtering alone is not sufficient because
  // other callers can invoke runBatch directly or a parent can disappear between scheduling steps.
  if (batch.kind === "evidence") {
    const unit = unitById.get(batch.unitId!)
    const reason = unit ? directParentBlockReason(unit) : `${batch.batchId}: unknown evidence unit`
    return runWithRouteParentGate(reason, (blockedReason) => ({
      ok: false,
      failures: [blockedReason],
      reading: null,
    }), () => runBatchAllowed(batch, options))
  }
  return runBatchAllowed(batch, options)
}
async function runBatchAllowed(batch: RouteBatch, options: BatchRunOptions = {}): Promise<BatchOutcome> {
  const prior = latestBatchReading(batch)
  const attempts = chargesFor(batch.batchId)
  if (prior?.ok) {
    if (prior.storage?.complete === true) {
      try {
        const stored = await ensureBatchStorage(batch, prior)
        log(`  ${batch.batchId}: complete attempt-${prior.attempt} with ${stored.storage?.perGame.filter((game) => game.retained).length ?? 0} retained traces, skipped`)
        return { ok: true, failures: [], reading: stored }
      } catch (error) {
        return { ok: false, failures: [`${batch.batchId}: storage verification failed: ${error instanceof Error ? error.message : String(error)}`], reading: prior }
      }
    }
    if (options.deferStorage === true) {
      log(`  ${batch.batchId}: games are complete; storage archival deferred until the opening-probe has read the full evidence ladder`)
      return { ok: true, failures: [], reading: prior }
    }
    if (!retry) return { ok: false, failures: [`${batch.batchId}: games are complete but storage archival is incomplete; --retry resumes storage without new games`], reading: prior }
    const allowed = retryAllowed(batch.batchId)
    if (!allowed.ok) return { ok: false, failures: [`${batch.batchId}: ${allowed.reason}`], reading: prior }
    const storageAttempt = attempts.length + 1
    let charge: RouteCharge
    try { charge = reserve(batch.kind, batch.batchId, batch.unitId, storageAttempt, { games: 0 }) } catch (error) {
      return { ok: false, failures: [error instanceof Error ? error.message : String(error)], reading: prior }
    }
    try {
      const stored = await ensureBatchStorage(batch, prior)
      settle(charge, { exitCode: 0, measured: true, responses: 0, technical: false, note: "storage-only retry done" })
      log(`  ${batch.batchId}: storage recovered without new games; ${stored.storage?.perGame.filter((game) => game.retained).length ?? 0} retained traces`)
      return { ok: true, failures: [], reading: stored }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const technical = isTechnicalRouteFailure({ exitCode: 1, output: message })
      settle(charge, { exitCode: 1, measured: true, responses: 0, technical, note: technical ? "storage-only technical failure" : "storage semantic failure" })
      return { ok: false, failures: [`${batch.batchId}: storage recovery failed: ${message}`], reading: prior }
    }
  }
  if (attempts.length > 0 && !retry) return { ok: false, failures: [`${batch.batchId}: incomplete/failed; --retry is required for one technical retry`], reading: prior }
  if (attempts.length > 0) {
    const allowed = retryAllowed(batch.batchId)
    if (!allowed.ok) return { ok: false, failures: [`${batch.batchId}: ${allowed.reason}`], reading: prior }
  }
  if (treeBytes(OUT) >= cfg.trace.experimentHardCapBytes) return { ok: false, failures: [`${batch.batchId}: experiment disk hard cap reached; no new batch`], reading: prior }
  const attempt = attempts.length + 1
  const spec = runtimeBatch(batch, attempt)
  let charge: RouteCharge
  try { charge = reserve(batch.kind, batch.batchId, batch.unitId, attempt, { games: batch.games }) } catch (error) {
    return { ok: false, failures: [error instanceof Error ? error.message : String(error)], reading: prior }
  }
  mkdirSync(spec.outDir, { recursive: true })
  const batchConfigPath = join(spec.outDir, "driver-batch-config.json")
  writeJson(batchConfigPath, batchConfigOf(spec))
  writeJson(join(spec.outDir, "trace-plan.json"), {
    schema: ROUTE_REPLICATES_SCHEMA,
    kind: batch.kind,
    batchId: batch.batchId,
    seedBase: batch.seedBase,
    selectedIndices: batch.kind === "evidence" ? cfg.trace.evidenceIndices : cfg.trace.heldoutIndices,
    selectedSeeds: (batch.kind === "evidence" ? cfg.trace.evidenceIndices : cfg.trace.heldoutIndices).map((index) => batch.seedBase + index),
    selectionFrozenBeforeResults: true,
  })
  log(`  ${batch.batchId}: attempt-${attempt}, ${batch.games} games, seedBase=${batch.seedBase}`)
  const started = Date.now()
  const result = await spawnPnpmAsync(["run", "plan:batch", "--", batchConfigPath], { cwd: GI, env: process.env, timeoutMs: 2 * 60 * 60 * 1000 })
  const wallMs = Date.now() - started
  writeTextAtomic(join(spec.outDir, "driver.log"), `# exit ok=${result.ok} timedOut=${result.timedOut} ms=${wallMs}\n\n${result.output}\n`)
  let reading = readBatch(spec)
  let storageFailure: string | null = null
  if (result.ok && reading.ok && options.deferStorage !== true) {
    try { reading = await ensureBatchStorage(batch, reading) } catch (error) {
      storageFailure = error instanceof Error ? error.message : String(error)
    }
  }
  const processTechnical = isTechnicalRouteFailure({ exitCode: result.ok ? 0 : 1, timedOut: result.timedOut, output: result.output })
  const storageTechnical = storageFailure !== null && isTechnicalRouteFailure({ exitCode: 1, output: storageFailure })
  const technical = storageTechnical || (!reading.ok && (processTechnical || reading.errors.every((error) => error.startsWith("summary.json missing"))))
  const done = result.ok && reading.ok && storageFailure === null
  const deferred = done && options.deferStorage === true
  settle(charge, {
    exitCode: result.ok ? 0 : 1,
    timedOut: result.timedOut,
    technical,
    wallMs,
    note: done ? (deferred ? "done+storage-deferred(post-probe)" : "done+storage") : (technical ? "technical-failure" : "semantic-failure"),
  })
  return {
    ok: done,
    failures: done ? [] : [...reading.errors, ...(storageFailure ? [`storage: ${storageFailure}`] : []), ...(result.ok ? [] : [tail(result.output)])],
    reading,
  }
}

// ── reflect gate and publication ───────────────────────────────────────────
interface TranscriptReading { lines: number; freeRetries: number; commands: string[]; acceptedAudit: number; firstModify: number }
function transcriptOf(path: string): TranscriptReading {
  const text = readTextSoft(path) ?? ""
  const records = text.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    try { return JSON.parse(line) as { command?: string; feedback?: string; freeRetry?: boolean } } catch { return {} }
  })
  const commands = records.map((record) => typeof record.command === "string" ? record.command : "")
  return {
    lines: records.length,
    freeRetries: records.filter((record) => record.freeRetry === true).length,
    commands,
    acceptedAudit: records.findIndex((record) => record.command === "route_audit" && record.feedback?.includes("route_audit accepted")),
    firstModify: records.findIndex((record) => ["patch", "switch_route", "draft", "final"].includes(record.command ?? "")),
  }
}
interface GateResult {
  ok: boolean
  qualityFailure: boolean
  failures: string[]
  planId: string | null
  parentPlanId: string | null
  derivedFromPlanId: string | null
  terminatedBy: string | null
  planWritten: boolean | null
  salvage: boolean
  admissible: boolean | null
  responses: number
  turns: number | null
  freeRetries: number
  tokens: RouteCharge["tokens"] | null
  wallMs: number | null
  contentHash: string | null
}
function gateAt(unit: RouteUnit, out: string, parentFile: string): GateResult {
  const harnessPath = `${out}.harness.json`
  const transcriptPath = `${out}.transcript.jsonl`
  const promptPath = `${out}.prompt.txt`
  const harness = readJsonSoft(harnessPath)
  const plan = planMetaOf(out)
  const transcript = transcriptOf(transcriptPath)
  const prompt = readTextSoft(promptPath)
  const parent = planMetaOf(parentFile)
  const failures: string[] = []
  let qualityFailure = false
  const quality = (message: string): void => { failures.push(message); qualityFailure = true }
  if (!plan.readable) failures.push("revised plan missing/unreadable")
  if (!harness) failures.push("harness sidecar missing/unreadable")
  if (transcript.lines === 0) failures.push("transcript missing/empty")
  if (prompt === null) failures.push("prompt missing")
  const terminatedBy = typeof harness?.terminatedBy === "string" ? harness.terminatedBy : null
  const planWritten = typeof harness?.planWritten === "boolean" ? harness.planWritten : null
  const salvage = harness?.salvage === true || plan.salvage
  if (terminatedBy !== "final") quality(`terminatedBy=${String(terminatedBy)}; only final may advance`)
  if (planWritten !== true) quality(`planWritten=${String(planWritten)}`)
  if (salvage) quality("salvage artifact may not advance")
  if (harness?.admissible === false || harness?.artifactQuality?.admissible === false) quality("artifact is non-admissible")
  if (harness?.artifactQuality?.scopeComplete === false) quality("scope incomplete")
  if (transcript.lines > cfg.budget.maxResponsesPerReflect) quality(`${transcript.lines} responses > ${cfg.budget.maxResponsesPerReflect}`)
  if (typeof harness?.turns === "number" && harness.turns > cfg.turns) quality(`turns ${harness.turns} > ${cfg.turns}`)
  const deck = deckById.get(unit.deck)!
  if (plan.readable) {
    if (!plan.planId) quality("planId missing")
    if (plan.deckCode !== deck.deckCode) quality("deckCode differs")
    if (plan.gameVersion !== cfg.gameVersion) quality("gameVersion differs")
    if (deepHasKey(plan.raw, "routeAudit")) quality("routeAudit leaked into plan")
    if (plan.planId !== parent.planId && plan.parentPlanId !== parent.planId) quality(`parentPlanId ${String(plan.parentPlanId)} != direct parent ${String(parent.planId)}`)
    if (plan.planId === parent.planId && plan.parentPlanId !== parent.parentPlanId) quality("keep artifact did not inherit parent lineage")
    if (plan.derivedFromPlanId !== null && (plan.derivedFromPlanId === plan.planId || plan.derivedFromPlanId === parent.planId)) quality("invalid derivedFromPlanId")
  }
  if (unit.arm === "on") {
    if (harness?.routeAudit?.submitted !== 1) quality("on arm requires exactly one accepted route_audit")
    if (transcript.acceptedAudit < 0 || (transcript.firstModify >= 0 && transcript.acceptedAudit > transcript.firstModify)) quality("route_audit did not precede tree modification")
    if (!prompt?.includes("# Route audit evidence")) quality("on prompt lacks route-audit evidence")
  } else {
    if (harness?.routeAudit !== undefined || transcript.commands.includes("route_audit")) quality("off arm contains route_audit")
    if (prompt?.includes("# Route audit evidence")) quality("off prompt contains route-audit evidence")
  }
  const validation = readJsonSoft<{ ok?: boolean }>(join(dirname(out), "validation.json"))
  if (validation?.ok === false) quality("plan:validate failed")
  return {
    ok: failures.length === 0,
    qualityFailure,
    failures,
    planId: plan.planId,
    parentPlanId: plan.parentPlanId,
    derivedFromPlanId: plan.derivedFromPlanId,
    terminatedBy,
    planWritten,
    salvage,
    admissible: typeof harness?.admissible === "boolean" ? harness.admissible : (typeof harness?.artifactQuality?.admissible === "boolean" ? harness.artifactQuality.admissible : null),
    responses: transcript.lines,
    turns: typeof harness?.turns === "number" ? harness.turns : null,
    freeRetries: typeof harness?.freeRetries === "number" ? harness.freeRetries : transcript.freeRetries,
    tokens: harness?.tokens ?? null,
    wallMs: typeof harness?.wallMs === "number" ? harness.wallMs : null,
    contentHash: plan.readable ? sha256File(out) : null,
  }
}
function gateOf(unit: RouteUnit, attempt: number): GateResult {
  return gateAt(unit, reflectOutOf(unit, attempt), parentPathOf(unit))
}
function validateArtifact(unit: RouteUnit, attempt: number): { ok: boolean; output: string } {
  const out = reflectOutOf(unit, attempt)
  const path = join(dirname(out), "validation.json")
  const previous = readJsonSoft<{ ok?: boolean; output?: string }>(path)
  if (previous && typeof previous.ok === "boolean") return { ok: previous.ok, output: previous.output ?? "" }
  const result = spawnSync("pnpm", ["run", "plan:validate", "--", out], { cwd: GI, shell: true, encoding: "utf8", timeout: 10 * 60_000, stdio: ["ignore", "pipe", "pipe"] })
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim()
  const ok = result.status === 0
  writeJson(path, { ok, exitCode: result.status, output })
  return { ok, output }
}
function publishIfNeeded(unit: RouteUnit, attempt: number, gate: GateResult): { ok: boolean; failures: string[] } {
  if (!gate.ok || !gate.planId) return { ok: false, failures: gate.failures }
  const validation = validateArtifact(unit, attempt)
  if (!validation.ok) return { ok: false, failures: [`plan:validate failed: ${tail(validation.output)}`] }
  const source = reflectOutOf(unit, attempt)
  const destination = publishedPathOf(unit)
  if (existsSync(destination)) {
    if (sha256File(destination) !== sha256File(source)) return { ok: false, failures: [`published destination already contains a different plan: ${rel(destination)}`] }
    return { ok: true, failures: [] }
  }
  mkdirSync(dirname(destination), { recursive: true })
  const tmp = `${destination}.${process.pid}.tmp`
  copyFileSync(source, tmp)
  renameSync(tmp, destination)
  if (planMetaOf(destination).planId !== gate.planId) return { ok: false, failures: ["published planId mismatch"] }
  log(`  published ${unit.unitId} planId=${gate.planId}`)
  return { ok: true, failures: [] }
}
interface ReflectOutcome { ok: boolean; failures: string[] }
async function runReflectFor(unit: RouteUnit): Promise<ReflectOutcome> {
  const ref = `${unit.unitId}:reflect`
  const attempts = chargesFor(ref)
  for (let attempt = attempts.length; attempt >= 1; attempt--) {
    const gate = gateOf(unit, attempt)
    if (gate.ok) return publishIfNeeded(unit, attempt, gate)
  }
  if (attempts.length > 0 && !retry) return { ok: false, failures: [`${unit.unitId}: previous reflect failed/rejected; only --retry may start a technical retry`] }
  if (attempts.length > 0) {
    const allowed = retryAllowed(ref)
    if (!allowed.ok) return { ok: false, failures: [`${unit.unitId}: ${allowed.reason}`] }
  }
  const { env, missing } = reflectEnv()
  if (missing.length > 0) return { ok: false, failures: [`missing credential env: ${missing.join(",")}`] }
  // Evidence retries keep one canonical batchId; use the latest valid evidence attempt, not always 1.
  // This check must precede reservation: a missing dependency is not a paid session.
  const evidence = latestBatchReading(evidenceBatchOf(cfg, unit))
  if (!evidence?.ok) return { ok: false, failures: [`${unit.unitId}: evidence is not complete`] }
  // Ordering guard: the probe channel reads the full evidence ladder BEFORE the fixed-index
  // archival. Reflect must run on the sealed (2/8) evidence, like the off arm — never on an
  // unarchived 8/8 directory. A missing seal is a visible failure, not a silent fallback.
  if (openingProbeEnabled() && probeArmOf(unit) && evidence.storage?.complete !== true) {
    return {
      ok: false,
      failures: [`${unit.unitId}: evidence storage is not sealed (2/8 archival) while the opening-probe channel is enabled; refusing reflect instead of silently reading unarchived traces`],
    }
  }
  const attempt = attempts.length + 1
  let charge: RouteCharge
  try { charge = reserve("reflect", ref, unit.unitId, attempt, { sessions: 1, responsesPlanned: cfg.budget.maxResponsesPerReflect }) } catch (error) {
    return { ok: false, failures: [error instanceof Error ? error.message : String(error)] }
  }
  const out = reflectOutOf(unit, attempt)
  // opening 候选通道（默认关闭）：有**已校验**的探针报告时，反射输入改用派生目录
  //（只读 evidence 克隆 + plan.side<N>.opening-probe.json）；否则沿用原始 evidence 目录
  //（无旁档 ⇒ 旧 prompt 逐字节不变，只能 local_revision / keep）。
  const runDir = reflectRunDirFor(unit, evidence.outDir)
  const paths = { evidenceDir: runDir, outFile: rel(out), noteFile: rel(notePath) }
  const args = routeReflectArgv(cfg, unit, paths)
  writeJson(join(dirname(out), "argv.json"), { unitId: unit.unitId, chainId: unit.chainId, attempt, args, argsNormalized: normalizeRouteReflectArgv(cfg, unit, paths), parentPlanFile: rel(parentPathOf(unit)), parentPlanId: planMetaOf(parentPathOf(unit)).planId })
  log(`  PAID reflect ${unit.unitId}: attempt-${attempt}, seed=${unit.reflectSeed}, arm=${unit.arm}`)
  const started = Date.now()
  const result = await spawnPnpmAsync(["run", "plan:reflect", "--", ...args], { cwd: GI, env, timeoutMs: 4 * 60 * 60 * 1000 })
  const wallMs = Date.now() - started
  writeTextAtomic(join(dirname(out), "driver.log"), `# exit ok=${result.ok} timedOut=${result.timedOut} ms=${wallMs}\n\n${result.output}\n`)
  const gate = gateOf(unit, attempt)
  const technical = !gate.qualityFailure && isTechnicalRouteFailure({ exitCode: result.ok ? 0 : 1, timedOut: result.timedOut, output: result.output, qualityFailure: gate.qualityFailure })
  settle(charge, { exitCode: result.ok ? 0 : 1, timedOut: result.timedOut, technical, responses: gate.responses, measured: gate.responses > 0, tokens: gate.tokens ?? undefined, wallMs, note: gate.ok && result.ok ? "accepted" : (technical ? "technical-failure" : "quality-failure") })
  if (!result.ok) return { ok: false, failures: [`plan:reflect failed: ${tail(result.output)}`, ...gate.failures] }
  if (!gate.ok) return { ok: false, failures: gate.failures }
  return publishIfNeeded(unit, attempt, gate)
}

// ── recovery of the already accepted A.on.k1.r1 ────────────────────────────
function recoverySourceErrors(): string[] {
  if (!cfg.recovery) return []
  const unit = recoveredUnit()
  const source = recoveredSourceOut()
  if (!unit || !source) return [`recovery unit not in matrix: ${cfg.recovery.unitId}`]
  const errors: string[] = []
  if (!existsSync(source)) return [`recovery plan missing: ${rel(source)}`]
  if (sha256File(source) !== cfg.recovery.planSha256) errors.push("recovery plan sha256 differs")
  const gate = gateAt(unit, source, abs(deckById.get(unit.deck)!.r0Plan))
  errors.push(...gate.failures.map((failure) => `recovery ${unit.unitId}: ${failure}`))
  if (gate.planId !== cfg.recovery.expectedPlanId) errors.push(`recovery planId ${String(gate.planId)} != ${cfg.recovery.expectedPlanId}`)
  if (gate.parentPlanId !== cfg.recovery.expectedParentPlanId) errors.push(`recovery parent ${String(gate.parentPlanId)} != ${cfg.recovery.expectedParentPlanId}`)
  const evidence = evidenceBatchOf(cfg, unit)
  const reading = readBatch({
    ...runtimeBatch(evidence, 1),
    outDir: abs(cfg.recovery.evidenceDir),
    expectedPlanId: deckById.get(unit.deck)!.r0PlanId,
    expectedOpponentPlanId: deckById.get(unit.deck)!.r0PlanId,
  })
  errors.push(...reading.errors.map((failure) => `recovery evidence: ${failure}`))
  return errors
}
function importRecovery(): string[] {
  if (!cfg.recovery) return []
  const unit = recoveredUnit()!
  const source = recoveredSourceOut()!
  const destination = reflectOutOf(unit, 1)
  const errors: string[] = []
  const suffixes = ["", ".harness.json", ".transcript.jsonl", ".prompt.txt", ".reflection.json", ".replay-report.json", ".reasoning.jsonl"]
  for (const suffix of suffixes) {
    const from = `${source}${suffix}`
    const to = `${destination}${suffix}`
    if (!existsSync(from)) { errors.push(`recovery artifact missing: ${rel(from)}`); continue }
    if (existsSync(to)) {
      if (sha256File(from) !== sha256File(to)) errors.push(`recovery destination drifted: ${rel(to)}`)
    } else {
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
    }
  }
  if (errors.length > 0) return errors
  const published = publishIfNeeded(unit, 1, gateOf(unit, 1))
  if (!published.ok) return published.failures
  const ref = `${unit.unitId}:reflect`
  if (chargesFor(ref).length === 0) {
    const gate = gateOf(unit, 1)
    const charge: RouteCharge = {
      chargeId: `reflect:${ref}:attempt-1`, kind: "reflect", ref, unitId: unit.unitId, attempt: 1,
      startedAt: now(), sessions: 1, games: 0, responsesPlanned: cfg.budget.maxResponsesPerReflect, reserved: true,
    }
    appendCharge(charge)
    appendCharge({ ...charge, settled: true, exitCode: 0, measured: true, responses: gate.responses,
      tokens: gate.tokens ?? undefined, wallMs: gate.wallMs ?? undefined, technical: false,
      note: `imported accepted recovery ${rel(source)}` })
  }
  writeJson(join(unitDirOf(unit), "recovery.json"), {
    schema: cfg.recovery.schema, unitId: unit.unitId, sourcePlanFile: rel(source), sourcePlanSha256: cfg.recovery.planSha256,
    sourceEvidenceDir: rel(abs(cfg.recovery.evidenceDir)), importedPlanFile: rel(publishedPathOf(unit)), importedResponses: gateOf(unit, 1).responses,
    noNewReflect: true, noNewEvidenceGames: true,
  })
  return []
}

// ── preflight ──────────────────────────────────────────────────────────────
function unitsInScope(): RouteUnit[] {
  return units.filter((unit) => decksInScope().some((deck) => deck.id === unit.deck) && (!onlyUnit || unit.unitId === onlyUnit))
}
function batchesInScope(batches: RouteBatch[]): RouteBatch[] {
  return batches.filter((batch) => decksInScope().some((deck) => deck.id === batch.deck)
    && (!onlyOpponent || batch.kind === "evidence" || batch.opponentId === onlyOpponent)
    && (!onlyUnit || batch.unitId === onlyUnit))
}
function preflight(): { errors: string[]; rows: any[] } {
  const errors = validateRouteConfig(cfg)
  errors.push(...recoverySourceErrors())
  for (const deck of cfg.decks) {
    const source = abs(deck.r0Plan)
    const meta = planMetaOf(source)
    if (!meta.readable) errors.push(`${deck.id}: r0 missing ${deck.r0Plan}`)
    else {
      if (meta.planId !== deck.r0PlanId || meta.deckCode !== deck.deckCode || meta.gameVersion !== cfg.gameVersion || meta.parentPlanId !== null) errors.push(`${deck.id}: r0 identity/deck/version/root lineage mismatch`)
    }
  }
  const rootIds = new Set(cfg.decks.map((deck) => deck.r0PlanId))
  const rootDecks = new Set(cfg.decks.map((deck) => deck.deckCode))
  for (const opponent of cfg.opponents) {
    const source = abs(opponent.planFile)
    const meta = planMetaOf(source)
    if (!meta.readable) errors.push(`${opponent.id}: external plan missing ${opponent.planFile}`)
    else {
      if (meta.planId !== opponent.planId || meta.deckCode !== opponent.deckCode || meta.gameVersion !== cfg.gameVersion) errors.push(`${opponent.id}: external identity/deck/version mismatch`)
      if (meta.parentPlanId !== null || rootIds.has(meta.planId) || rootDecks.has(meta.deckCode)) errors.push(`${opponent.id}: opponent is not an independent lineage/deck root`)
      if (sha256File(source) !== opponent.sha256) errors.push(`${opponent.id}: frozen sha256 mismatch`)
      const harness = readJsonSoft(`${source}.harness.json`)
      if (harness?.terminatedBy !== "final") errors.push(`${opponent.id}: source harness is not final`)
    }
  }
  if (!dryRun) {
    // main() checks ownership before taking shard locks; checking again here would mistake the
    // just-created logs/shard-*.lock files for a foreign pre-existing experiment.
    withSharedLock(() => {
      if (errors.length === 0) {
        writeJson(join(OUT, MARKER), { schema: ROUTE_REPLICATES_SCHEMA, experimentId: cfg.experimentId, configSha256, createdAt: readJsonSoft(join(OUT, MARKER))?.createdAt ?? now() })
        if (!existsSync(join(OUT, "config.json"))) writeTextAtomic(join(OUT, "config.json"), configText)
        else if (sha256File(join(OUT, "config.json")) !== configSha256) errors.push("output config.json differs from invocation config")
        for (const deck of cfg.decks) {
          const destination = r0PathOf(deck.id)
          if (!existsSync(destination)) { mkdirSync(dirname(destination), { recursive: true }); copyFileSync(abs(deck.r0Plan), destination) }
          else if (sha256File(destination) !== sha256File(abs(deck.r0Plan))) errors.push(`${deck.id}: frozen r0 copy drifted`)
        }
        for (const opponent of cfg.opponents) {
          const destination = opponentPathOf(opponent.id)
          if (!existsSync(destination)) { mkdirSync(dirname(destination), { recursive: true }); copyFileSync(abs(opponent.planFile), destination) }
          else if (sha256File(destination) !== opponent.sha256) errors.push(`${opponent.id}: frozen opponent copy drifted`)
        }
        if (!existsSync(notePath)) writeTextAtomic(notePath, NEUTRAL_NOTE)
        else if (readFileSync(notePath, "utf8") !== NEUTRAL_NOTE) errors.push("neutral note drifted")
        if (cfg.recovery) errors.push(...importRecovery())
      }
    })
  }
  const rows = units.map((unit) => {
    const parentPath = unit.generation === 1 && !existsSync(r0PathOf(unit.deck)) ? abs(deckById.get(unit.deck)!.r0Plan) : parentPathOf(unit)
    const parentUnit = unit.generation > 1 ? unitById.get(`${unit.chainId}.r${unit.generation - 1}`)! : null
    const recoveredParent = parentUnit && isRecovered(parentUnit) ? planMetaOf(recoveredSourceOut()!) : null
    const parentMeta = recoveredParent ?? planMetaOf(parentPath)
    const recovered = isRecovered(unit)
    const paths = recovered
      ? { evidenceDir: rel(abs(cfg.recovery!.evidenceDir)), outFile: rel(recoveredSourceOut()!), noteFile: rel(notePath) }
      : { evidenceDir: rel(evidenceDirOf(unit, 1)), outFile: rel(reflectOutOf(unit, 1)), noteFile: rel(notePath) }
    return {
      recovered,
      newReflect: !recovered,
      unitId: unit.unitId,
      chainId: unit.chainId,
      deck: unit.deck,
      arm: unit.arm,
      replicate: unit.replicate,
      generation: unit.generation,
      parentPlanId: parentMeta.planId,
      parentPlanFile: rel(parentPath),
      ready: unit.generation === 1 || existsSync(parentPath) || recoveredParent !== null,
      evidenceSeedBase: unit.evidenceSeedBase,
      evidenceSeeds: unit.evidenceSeeds,
      reflectSeed: unit.reflectSeed,
      heldout: heldoutBatchesOf(cfg, unit).map((batch) => ({ opponentId: batch.opponentId, seedBase: batch.seedBase, games: batch.games })),
      args: routeReflectArgv(cfg, unit, paths),
      argsNormalized: normalizeRouteReflectArgv(cfg, unit, paths),
      ...(!recovered && openingProbeEnabled() && probeArmOf(unit) && parentMeta.planId !== null
        ? (() => {
            const expectation = openingProbeExpectationOf(cfg, unit, parentMeta.planId)
            const state = openingProbeStateOf(unit)
            return {
              openingProbe: {
                // Probe channel is treatment-only: the off arm never plans an opening probe.
                status: state.status,
                attempt: state.attempt,
                seedsReadable: state.seedsReadable,
                seedsExpected: state.seedsExpected,
                parentPlanId: parentMeta.planId,
                expectation,
                outDir: rel(openingProbeDirOf(unit, 1)),
                reflectInputDir: rel(reflectInputDirOf(unit)),
                // The run dir reflect will actually read right now (projection, no writes):
                // derived dir when a valid probe report exists, else the raw evidence dir.
                reflectRunDir: probeReflectRunDirOf(unit, paths.evidenceDir),
                argv: openingProbeArgvOf({
                  evidenceDir: paths.evidenceDir,
                  outDir: rel(openingProbeDirOf(unit, 1)),
                  parentPlanFile: rel(parentPath),
                  expectation,
                  concurrency: jobs,
                }),
              },
            }
          })()
        : {}),
    }
  })
  if (!dryRun && errors.length === 0) {
    const scope = new Set(decksInScope().map((deck) => deck.id))
    for (const row of rows.filter((row) => scope.has(row.deck))) {
      const unit = unitById.get(row.unitId)!
      writeJson(join(unitDirOf(unit), "argv.json"), row)
      writeJson(join(unitDirOf(unit), "trace-plan.json"), { evidenceIndices: cfg.trace.evidenceIndices, heldoutIndices: cfg.trace.heldoutIndices })
      mkdirSync(join(unitDirOf(unit), "input"), { recursive: true })
      const parent = row.parentPlanFile
      if (existsSync(abs(parent))) copyFileSync(abs(parent), join(unitDirOf(unit), "input", "plan.parent.json"))
      if (existsSync(r0PathOf(unit.deck))) copyFileSync(r0PathOf(unit.deck), join(unitDirOf(unit), "input", "plan.r0.json"))
    }
    withSharedLock(() => writeJson(join(logsRoot, "preflight.json"), { generatedAt: now(), experimentId: cfg.experimentId, configSha256, errors, plannedSessions: units.length, plannedGames: plannedRouteGames(cfg), plannedBatches: buildAllRouteBatches(cfg).length, rows }))
  }
  return { errors, rows }
}
function printProjection(rows: any[]): void {
  const recovered = rows.filter((row) => row.recovered).length
  console.log(`projection: ${units.length} reflect sessions (${recovered} recovered + ${units.length - recovered} new) / ${buildAllRouteBatches(cfg).length} batches / ${plannedRouteGames(cfg)} games / ${cfg.budget.plannedResponses} planned+observed responses`)
  console.log(`hard caps: ${cfg.budget.sessionsHardCap} sessions / ${cfg.budget.gamesHardCap} games / ${cfg.budget.responsesHardCap} responses; battle jobs=${jobs}; deck=${onlyDeck ?? cfg.decks.map((deck) => deck.id).join("+")}; opponent=${onlyOpponent ?? cfg.opponents.map((opponent) => opponent.id).join("+")}`)
  if (openingProbeEnabled()) {
    console.log(`opening-probe: <= ${plannedOpeningProbeGames(cfg)} games in its own budget row (on arm only: candidates x games per unit; the baseline arm reuses the evidence run readings); reflect inputs are derived (copied) under units/<id>/reflect-input`)
    for (const row of rows) {
      if (!row.openingProbe) continue
      console.log(`  probe ${row.unitId}: status=${row.openingProbe.status} seeds=${row.openingProbe.seedsReadable}/${row.openingProbe.seedsExpected} reflectRunDir=${row.openingProbe.reflectRunDir}`)
    }
  }
  for (const row of rows) console.log(`  ${row.ready ? "ready" : "blocked"} ${row.unitId}${row.recovered ? " [recovered; no evidence/reflect]" : ""} E=${row.evidenceSeedBase}..${row.evidenceSeedBase + 7} reflect=${row.reflectSeed} H=${row.heldout.map((h: any) => `${h.opponentId}:${h.seedBase}`).join(",")}`)
}

// ── unit records and chain gates ───────────────────────────────────────────
function directParentBlockReason(unit: RouteUnit): string | null {
  const parentUnitId = unit.generation === 1 ? `${unit.deck}.r0` : `${unit.chainId}.r${unit.generation - 1}`
  const parentPlanFile = parentPathOf(unit)
  return routeDirectParentBlockReason({
    unitId: unit.unitId,
    generation: unit.generation,
    parentUnitId,
    parentPlanFile: rel(parentPlanFile),
    parentPlanId: planMetaOf(parentPlanFile).planId,
    expectedRootPlanId: deckById.get(unit.deck)!.r0PlanId,
  })
}
function chainBlockReason(unit: RouteUnit): string | null {
  return directParentBlockReason(unit)
}
function latestReflect(unit: RouteUnit): { attempt: number; gate: GateResult } | null {
  const count = chargesFor(`${unit.unitId}:reflect`).length
  for (let attempt = count; attempt >= 1; attempt--) {
    const out = reflectOutOf(unit, attempt)
    if (existsSync(out) || existsSync(`${out}.harness.json`)) return { attempt, gate: gateOf(unit, attempt) }
  }
  return null
}
function unitEvidenceReading(unit: RouteUnit): BatchReading | null {
  if (!isRecovered(unit)) return latestBatchReading(evidenceBatchOf(cfg, unit))
  const batch = evidenceBatchOf(cfg, unit)
  return readBatch({
    ...runtimeBatch(batch, 1),
    outDir: abs(cfg.recovery!.evidenceDir),
    expectedPlanId: deckById.get(unit.deck)!.r0PlanId,
    expectedOpponentPlanId: deckById.get(unit.deck)!.r0PlanId,
  })
}
function evaluateUnit(unit: RouteUnit): any {
  const previous = readJsonSoft(join(unitDirOf(unit), "unit.json"))
  const blocked = chainBlockReason(unit)
  const evidence = unitEvidenceReading(unit)
  const reflect = latestReflect(unit)
  const published = planMetaOf(publishedPathOf(unit))
  const heldout = heldoutBatchesOf(cfg, unit).map((batch) => ({ batch, reading: latestBatchReading(batch) }))
  const completeHeldout = heldout.every((row) => row.reading?.ok)
  const charges = chargesFor(unit.unitId).concat(chargesFor(`${unit.unitId}:reflect`), chargesFor(`${unit.unitId}:evidence`), ...heldoutBatchesOf(cfg, unit).map((batch) => chargesFor(batch.batchId)))
  const uniqueCharges = [...new Map(charges.map((charge) => [charge.chargeId, charge])).values()]
  const reflectCharges = uniqueCharges.filter((charge) => charge.kind === "reflect")
  let status = "pending"
  let stageName = "pending"
  let failureReason: string | null = null
  if (blocked) { status = "blocked"; failureReason = blocked }
  else if (published.readable && completeHeldout) { status = "done"; stageName = "complete" }
  else if (published.readable) { status = "accepted"; stageName = "heldout" }
  else if (reflect && !reflect.gate.ok) {
    status = retryAllowed(`${unit.unitId}:reflect`).ok ? "retry" : "failed"
    stageName = "reflect"
    failureReason = reflect.gate.failures.join("; ") || "reflect failed"
  } else if (evidence?.ok) { status = "retry"; stageName = "evidence"; failureReason = "evidence ready; reflect not completed" }
  else if (evidence && chargesFor(`${unit.unitId}:evidence`).length > 0) { status = retryAllowed(`${unit.unitId}:evidence`).ok ? "retry" : "failed"; stageName = "evidence"; failureReason = evidence.errors.join("; ") }
  return {
    schema: ROUTE_REPLICATES_SCHEMA,
    unitId: unit.unitId,
    chainId: unit.chainId,
    deck: unit.deck,
    arm: unit.arm,
    replicate: unit.replicate,
    generation: unit.generation,
    status,
    stage: stageName,
    failureReason,
    parentPlanId: planMetaOf(parentPathOf(unit)).planId,
    planId: published.planId ?? reflect?.gate.planId ?? null,
    published: published.readable,
    contentHash: published.readable ? sha256File(publishedPathOf(unit)) : null,
    terminatedBy: reflect?.gate.terminatedBy ?? null,
    planWritten: reflect?.gate.planWritten ?? null,
    salvage: reflect?.gate.salvage ?? false,
    admissible: reflect?.gate.admissible ?? null,
    responses: reflect?.gate.responses ?? 0,
    attempts: reflectCharges.length,
    evidence: evidence ? { status: evidence.ok ? "ready" : "incomplete", games: evidence.summary?.games ?? 0, seedBase: unit.evidenceSeedBase, seeds: unit.evidenceSeeds, attempt: evidence.attempt, summaryFile: rel(join(evidence.outDir, "summary.json")), errors: evidence.errors } : null,
    heldout: heldout.map((row) => ({ opponentId: row.batch.opponentId, status: row.reading?.ok ? "ready" : "incomplete", games: row.reading?.summary?.games ?? 0, seedBase: row.batch.seedBase, attempt: row.reading?.attempt ?? null, summaryFile: row.reading ? rel(join(row.reading.outDir, "summary.json")) : null, errors: row.reading?.errors ?? ["not started"] })),
    acceptedAt: published.readable ? previous?.acceptedAt ?? now() : null,
    gateFailures: reflect?.gate.failures ?? [],
    charges: uniqueCharges,
    // off 臂没有这条通道：显式写 n/a，绝不显示 pending（会被读成 on 臂未跑）。
    ...(openingProbeEnabled()
      ? { openingProbe: probeArmOf(unit) ? openingProbeRecordOf(unit) : { status: OPENING_PROBE_OFF_ARM_STATUS } }
      : {}),
  }
}
/** Probe ledger view of one unit (status is a diagnosable non-authorisation state, not a verdict). */
function openingProbeRecordOf(unit: RouteUnit): Record<string, unknown> {
  const state = openingProbeStateOf(unit)
  const charges = chargesFor(openingProbeRefOf(unit))
  const evidence = latestBatchReading(evidenceBatchOf(cfg, unit))
  return {
    status: state.status,
    attempt: state.attempt,
    reportFile: state.reportFile,
    reason: state.reason,
    candidates: state.candidates,
    seedsReadable: state.seedsReadable,
    seedsExpected: state.seedsExpected,
    lowN: state.status === "ready" && state.seedsReadable < state.seedsExpected,
    // Probe games are settled at the actual candidate-arm count (F5); the ledger view
    // reports the settled value, not the reserved upper bound.
    gamesCharged: charges.reduce((sum, charge) => sum + (typeof charge.games === "number" ? charge.games : 0), 0),
    reflectRunDir: probeReflectRunDirOf(unit, evidence?.ok ? evidence.outDir : evidenceDirOf(unit, 1)),
  }
}
function refreshUnit(unit: RouteUnit): any {
  const record = evaluateUnit(unit)
  writeJson(join(unitDirOf(unit), "unit.json"), record)
  return record
}

// ── opening probe: candidate production and delivery (opt-in, default off) ──
//
// Order per generation: evidence -> opening-probe -> derived reflect input -> reflect.
// The probe only serves the treatment arm (`--route-audit on`): it produces the tested
// opening candidate whose content the on-arm audit must bind to. The off arm never runs
// it, never derives an input and never injects a sidecar (no doubled machine time).
// Probe games have their own charge kind and budget row; they never enter evidence /
// held-out accounting, and the global gamesHardCap keeps counting only those three kinds.
// A generation whose enumeration yields no candidate records a diagnosable blocked record
// and reflect proceeds on the RAW evidence (no sidecar), so local_revision / keep stay available.
const PROBE_FAILURE_FILE = "probe-failure.json"

function openingProbeEnabled(): boolean {
  return cfg.openingProbe?.enabled === true
}
function probeArmOf(unit: RouteUnit): boolean {
  return unit.arm === "on"
}
function isRecordProbe(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
interface OpeningProbeCandidateInfo {
  label: string
  section: string
  verdict: string
  flipPassed: boolean
  planId: string
  entriesSha256: string | null
  /** 该候选**实际配对**的种子数（= flipGate.total）；低 n 时如实小 */
  pairedN: number
  /** 主端点的实际配对数（= primary.n）；与 pairedN 可不同（端点缺读数会剔除） */
  primaryN: number
}
interface OpeningProbeState {
  status: OpeningProbeRunStatus | "pending"
  attempt: number | null
  reason: string | null
  reportFile: string | null
  candidates: OpeningProbeCandidateInfo[]
  /** 报告实际读到的证据种子数 / 预注册阶梯种子数（低 n 明示，不当成完整） */
  seedsReadable: number
  seedsExpected: number
}
const PENDING_PROBE_STATE: OpeningProbeState = { status: "pending", attempt: null, reason: null, reportFile: null, candidates: [], seedsReadable: 0, seedsExpected: 0 }

/**
 * Read the newest **valid** probe product of one unit. The fallback scan itself lives in the
 * pure `classifyOpeningProbeAttempts` (ops module): a malformed newest attempt does not
 * shadow an earlier valid product, and blocked/failure records are identity-checked.
 */
function openingProbeStateOf(unit: RouteUnit): OpeningProbeState {
  if (!openingProbeEnabled() || !probeArmOf(unit)) return PENDING_PROBE_STATE
  const parentPlanId = planMetaOf(parentPathOf(unit)).planId
  if (parentPlanId === null) return PENDING_PROBE_STATE
  const expectation = openingProbeExpectationOf(cfg, unit, parentPlanId)
  const attemptsCount = Math.max(1, chargesFor(openingProbeRefOf(unit)).length)
  const attempts: OpeningProbeAttemptFiles[] = []
  for (let attempt = attemptsCount; attempt >= 1; attempt--) {
    const dir = openingProbeDirOf(unit, attempt)
    attempts.push({
      attempt,
      report: readJsonSoft<unknown>(openingProbeReportPathOf(dir)),
      blocked: readJsonSoft<unknown>(openingProbeBlockedPathOf(dir)),
      failure: readJsonSoft<unknown>(join(dir, PROBE_FAILURE_FILE)),
    })
  }
  const reading = classifyOpeningProbeAttempts({ attempts, expected: expectation, unitId: unit.unitId })
  if (reading.status === "ready" && reading.report !== null && reading.attempt !== null) {
    const candidates = Array.isArray(reading.report.candidates) ? reading.report.candidates as Record<string, unknown>[] : []
    const coverage = openingProbeSeedCoverageOf(reading.report, expectation)
    return {
      status: "ready",
      attempt: reading.attempt,
      reason: null,
      reportFile: rel(openingProbeReportPathOf(openingProbeDirOf(unit, reading.attempt))),
      candidates: candidates.map((candidate) => ({
        label: String(candidate.label ?? ""),
        section: String(candidate.section ?? ""),
        verdict: String(candidate.verdict ?? ""),
        flipPassed: isRecordProbe(candidate.flipGate) && candidate.flipGate.passed === true,
        planId: String(candidate.planId ?? ""),
        entriesSha256: typeof candidate.entriesSha256 === "string" ? candidate.entriesSha256 : null,
        pairedN: isRecordProbe(candidate.flipGate) && typeof candidate.flipGate.total === "number" ? candidate.flipGate.total : 0,
        primaryN: isRecordProbe(candidate.primary) && typeof candidate.primary.n === "number" ? candidate.primary.n : 0,
      })),
      seedsReadable: coverage.readable,
      seedsExpected: coverage.expected,
    }
  }
  if (reading.status === "pending") return { ...PENDING_PROBE_STATE, seedsExpected: expectation.seeds.length }
  return { status: reading.status, attempt: reading.attempt, reason: reading.reason, reportFile: null, candidates: [], seedsReadable: 0, seedsExpected: expectation.seeds.length }
}
/** Derived-input options for one unit (shared by the write path and the read-only projection). */
function deriveOptionsFor(unit: RouteUnit, evidenceOutDir: string, state: OpeningProbeState): Parameters<typeof deriveReflectInput>[0] | null {
  if (state.status !== "ready" || state.reportFile === null) return null
  return {
    sourceDir: evidenceOutDir,
    destDir: reflectInputDirOf(unit),
    side: ROUTE_OPENING_PROBE_SIDE,
    reportPath: abs(state.reportFile),
    sourceAttempt: state.attempt,
    identity: {
      unitId: unit.unitId,
      generation: unit.generation,
      parentPlanId: planMetaOf(parentPathOf(unit)).planId,
      attempt: state.attempt,
    },
  }
}
/**
 * Read-only projection of the run dir reflect will actually read (no writes):
 * on arm + a valid probe report => the derived dir; otherwise the raw evidence dir.
 */
function probeReflectRunDirOf(unit: RouteUnit, evidenceOutDir: string): string {
  if (!openingProbeEnabled() || !probeArmOf(unit)) return rel(evidenceOutDir)
  const state = openingProbeStateOf(unit)
  return state.status === "ready" ? rel(reflectInputDirOf(unit)) : rel(evidenceOutDir)
}
/**
 * Derive the reflect input (read-only evidence COPY + `plan.side0.opening-probe.json`).
 * Returns the run dir reflect should read: the derived dir when a validated probe report
 * exists, otherwise the raw evidence dir (no sidecar => no candidate is injected).
 */
function reflectRunDirFor(unit: RouteUnit, evidenceOutDir: string): string {
  if (!openingProbeEnabled() || !probeArmOf(unit)) return rel(evidenceOutDir)
  const state = openingProbeStateOf(unit)
  const options = deriveOptionsFor(unit, evidenceOutDir, state)
  if (options === null) return rel(evidenceOutDir)
  try {
    const derived = deriveReflectInput(options)
    if (derived.action === "created") {
      log(`  reflect-input ${unit.unitId}: ${derived.copied} copied files + ${openingProbeSidecarNameOf(ROUTE_OPENING_PROBE_SIDE)}${derived.replaced ? " (atomically replaced the previous derived dir)" : ""} from attempt-${String(state.attempt)} (source evidence untouched)`)
    }
    if (!existsSync(derivedSidecarPathOf(reflectInputDirOf(unit), ROUTE_OPENING_PROBE_SIDE))) return rel(evidenceOutDir)
    return rel(reflectInputDirOf(unit))
  } catch (error) {
    log(`  reflect-input ${unit.unitId}: derivation failed (${error instanceof Error ? error.message : String(error)}); reflect reads the raw evidence without a probe sidecar`)
    return rel(evidenceOutDir)
  }
}
/**
 * Actual candidate-arm games of one probe run (F5):
 * - report validated => `candidateCount x gamesPerArm` (every candidate ran exactly one arm);
 * - no-candidate => 0 (the CLI never starts an arm; the baseline is reused from evidence);
 * - otherwise unproven => undefined (the reservation's upper bound stays on the ledger).
 * The count comes from the report that was just read/validated (no second state read).
 */
function probeActualGamesOf(input: {
  status: OpeningProbeRunStatus
  candidateCount: number | null
  gamesPerArm: number
}): number | undefined {
  if (input.status === "ready" && input.candidateCount !== null) return input.candidateCount * input.gamesPerArm
  if (input.status === "no-candidate") return 0
  return undefined
}
/**
 * Seal an evidence batch whose storage was deferred for the probe: same `archiveEvidenceBatch`
 * call, same fixed-index sampling (2/8) and same disk charge as the normal path — the only
 * difference is *when* it runs (after the probe read the full ladder).
 */
async function archiveDeferredEvidence(unit: RouteUnit): Promise<string | null> {
  const batch = evidenceBatchOf(cfg, unit)
  const reading = latestBatchReading(batch)
  if (!reading?.ok) return `${batch.batchId}: evidence is not complete; cannot seal storage`
  if (reading.storage?.complete === true) return null
  try {
    const stored = await ensureBatchStorage(batch, reading)
    log(`  ${batch.batchId}: evidence sealed after the opening-probe read the full ladder (${stored.storage?.perGame.filter((game) => game.retained).length ?? 0}/${batch.games} traces retained, original 2/8 sampling)`)
    return null
  } catch (error) {
    return `${batch.batchId}: post-probe evidence storage failed: ${error instanceof Error ? error.message : String(error)}`
  }
}
async function runOpeningProbeStage(generation: 1 | 2 | 3): Promise<string[]> {
  // Default off: no probe, no derived input, no new paths — the pre-existing flow is unchanged.
  if (!openingProbeEnabled()) return []
  const failures: string[] = []
  // Probe-only channel: exclusively for the treatment (on) arm.
  for (const unit of unitsInScope().filter((candidate) => candidate.generation === generation && probeArmOf(candidate))) {
    if (isRecovered(unit)) { refreshUnit(unit); continue }
    if (existsSync(publishedPathOf(unit))) { log(`  skip ${unit.unitId}: already published (no probe needed)`); continue }
    const blockedParent = chainBlockReason(unit)
    if (blockedParent) { log(`  blocked ${unit.unitId}: ${blockedParent}`); refreshUnit(unit); continue }
    const evidence = latestBatchReading(evidenceBatchOf(cfg, unit))
    if (!evidence?.ok) { log(`  skip ${unit.unitId}: evidence not ready`); continue }
    const parentPlanId = planMetaOf(parentPathOf(unit)).planId
    if (parentPlanId === null) { log(`  skip ${unit.unitId}: direct parent plan unreadable`); refreshUnit(unit); continue }
    const expectation = openingProbeExpectationOf(cfg, unit, parentPlanId)
    if (expectation.side !== ROUTE_OPENING_PROBE_SIDE) throw new Error("opening-probe side must stay the central constant 0")
    const state = openingProbeStateOf(unit)
    if (state.status === "ready" || state.status === "no-candidate") {
      // Idempotent recovery: an already valid product is reused, never re-run for games.
      log(`  ${unit.unitId}: opening-probe attempt-${String(state.attempt)} recovered (${state.status}${state.status === "no-candidate" ? ` — ${String(state.reason)}` : ""})`)
      if (state.status === "ready" && state.seedsReadable < state.seedsExpected) {
        log(`  ${unit.unitId}: opening-probe low-n: only ${state.seedsReadable}/${state.seedsExpected} pre-registered evidence seeds are readable (storage sampling); paired n is bounded and cannot clear the mechanism alpha at this size`)
      }
      const recoveredArchive = await archiveDeferredEvidence(unit)
      if (recoveredArchive !== null) failures.push(recoveredArchive)
      if (state.status === "ready" && recoveredArchive === null) reflectRunDirFor(unit, evidence.outDir)
      refreshUnit(unit)
      continue
    }
    const ref = openingProbeRefOf(unit)
    const charges = chargesFor(ref)
    if (state.status === "failed" && state.attempt !== null && charges.length > 0 && !retry) {
      log(`  ${unit.unitId}: opening-probe attempt-${state.attempt} is unusable; --retry is required for one technical retry (reflect falls back to the raw evidence)`)
      const skippedArchive = await archiveDeferredEvidence(unit)
      if (skippedArchive !== null) failures.push(skippedArchive)
      refreshUnit(unit)
      continue
    }
    if (charges.length > 0) {
      const allowed = retryAllowed(ref)
      if (!allowed.ok) {
        log(`  ${unit.unitId}: opening-probe not rerun (${allowed.reason}); reflect falls back to the raw evidence`)
        const notRetriedArchive = await archiveDeferredEvidence(unit)
        if (notRetriedArchive !== null) failures.push(notRetriedArchive)
        refreshUnit(unit)
        continue
      }
    }
    const attempt = charges.length + 1
    const dir = openingProbeDirOf(unit, attempt)
    const maxGames = expectation.maxCandidates * expectation.games
    let charge: RouteCharge
    try { charge = reserve("opening-probe", ref, unit.unitId, attempt, { games: maxGames }) } catch (error) {
      failures.push(`${unit.unitId}: opening-probe budget refused: ${error instanceof Error ? error.message : String(error)}`)
      const refusedArchive = await archiveDeferredEvidence(unit)
      if (refusedArchive !== null) failures.push(refusedArchive)
      continue
    }
    mkdirSync(dir, { recursive: true })
    const argv = openingProbeArgvOf({
      evidenceDir: rel(evidence.outDir),
      outDir: rel(dir),
      parentPlanFile: rel(parentPathOf(unit)),
      expectation,
      concurrency: jobs,
    })
    writeJson(join(dir, "argv.json"), {
      unitId: unit.unitId, chainId: unit.chainId, generation: unit.generation, attempt,
      parentPlanId, parentPlanFile: rel(parentPathOf(unit)), evidenceDir: rel(evidence.outDir),
      expectation, argv, preRegistered: true,
    })
    log(`  OPENING-PROBE ${unit.unitId}: attempt-${attempt}, <= ${expectation.maxCandidates} candidate(s) x ${expectation.games} games (seedBase=${expectation.seedBase}, own budget row)`)
    const started = Date.now()
    const result = await spawnPnpmAsync(["run", "plan:opening-probe", "--", ...argv], { cwd: GI, env: process.env, timeoutMs: 60 * 60 * 1000 })
    const wallMs = Date.now() - started
    writeTextAtomic(join(dir, "driver.log"), `# exit ok=${result.ok} timedOut=${result.timedOut} ms=${wallMs}\n\n${result.output}\n`)
    const rawReport = readJsonSoft<unknown>(openingProbeReportPathOf(dir))
    const reportIssues = rawReport === null ? null : openingProbeReportIssues(rawReport, expectation)
    const blockedRaw = readJsonSoft<unknown>(openingProbeBlockedPathOf(dir))
    const blockedIssues = blockedRaw === null ? null : openingProbeBlockedIssues(blockedRaw, expectation)
    const classified = classifyOpeningProbeRun({ exitOk: result.ok, reportIssues, blocked: blockedRaw, blockedIssues, output: result.output })
    if (classified.status !== "ready") {
      // Diagnosable non-authorisation state: never a strength/health conclusion, never blocking.
      writeJson(join(dir, PROBE_FAILURE_FILE), {
        schema: OPENING_PROBE_FAILURE_SCHEMA,
        status: classified.status,
        reason: classified.reason,
        unitId: unit.unitId,
        attempt,
        planId: parentPlanId,
        seedBase: expectation.seedBase,
        exitOk: result.ok,
        timedOut: result.timedOut,
        outputTail: tail(result.output),
      })
    }
    // Backfill the ACTUAL candidate-arm games (F5): the reservation carried the upper bound,
    // the settlement carries what this attempt really ran (no-candidate = 0; unproven = keep bound).
    const reportCandidateCount = isRecordProbe(rawReport) && Array.isArray(rawReport.candidates)
      ? rawReport.candidates.length
      : null
    const actualGames = probeActualGamesOf({
      status: classified.status,
      candidateCount: classified.status === "ready" ? reportCandidateCount : null,
      gamesPerArm: expectation.games,
    })
    // Only a real probe failure may consume the one technical retry; a no-candidate run is a
    // semantic outcome (nothing to retry) and never becomes an experiment failure.
    const technical = classified.status === "failed"
      && isTechnicalRouteFailure({ exitCode: result.ok ? 0 : 1, timedOut: result.timedOut, output: result.output })
    settle(charge, {
      exitCode: result.ok ? 0 : 1,
      timedOut: result.timedOut,
      technical,
      measured: true,
      responses: 0,
      ...(actualGames !== undefined ? { games: actualGames } : {}),
      note: classified.status === "ready"
        ? `probe-ready (${String(actualGames)} candidate-arm games)`
        : classified.status === "no-candidate"
          ? "probe-no-candidate (0 games; blocked record)"
          : "probe-failed (actual games unproven; reserved upper bound retained)",
      wallMs,
    })
    if (classified.status === "ready" && isRecordProbe(rawReport)) {
      const coverage = openingProbeSeedCoverageOf(rawReport, expectation)
      if (!coverage.complete) {
        log(`  ${unit.unitId}: opening-probe low-n: only ${coverage.readable}/${coverage.expected} pre-registered evidence seeds are readable (storage sampling); paired n is bounded and cannot clear the mechanism alpha at this size`)
      }
    }
    log(`  ${unit.unitId}: opening-probe ${classified.status}${classified.status === "ready" ? "" : ` — ${classified.reason}`} (${wallMs} ms)`)
    // Ordering: probe read the full ladder -> seal the evidence batch (2/8) -> derive the
    // reflect input from the SEALED evidence (so reflect sees the formal archival, not more).
    const archiveFailure = await archiveDeferredEvidence(unit)
    if (archiveFailure !== null) failures.push(archiveFailure)
    // The delivery step of the stage: derive the reflect input (copy + sidecar) when ready.
    if (classified.status === "ready" && archiveFailure === null) reflectRunDirFor(unit, evidence.outDir)
    refreshUnit(unit)
  }
  return failures
}

// ── stages ─────────────────────────────────────────────────────────────────
/**
 * True when this unit's evidence storage must wait for the probe: probe-enabled on arm with
 * no terminal probe product yet. Off arm / probe disabled / already-terminal probe keep the
 * pre-existing immediate-archival behaviour byte-for-byte.
 */
function deferEvidenceStorage(unit: RouteUnit): boolean {
  if (!openingProbeEnabled() || !probeArmOf(unit)) return false
  if (isRecovered(unit)) return false
  const state = openingProbeStateOf(unit)
  return state.status !== "ready" && state.status !== "no-candidate"
}
async function runBatchStage(name: BatchKind, generation?: 1 | 2 | 3): Promise<string[]> {
  let batches: RouteBatch[] = []
  if (name === "baseline") batches = baselineBatchesOf(cfg)
  else {
    const scopedUnits = unitsInScope().filter((unit) => generation === undefined || unit.generation === generation)
    batches = scopedUnits.flatMap((unit) => name === "evidence"
      ? (isRecovered(unit) ? [] : [evidenceBatchOf(cfg, unit)])
      : heldoutBatchesOf(cfg, unit))
  }
  batches = batchesInScope(batches)
  const failures: string[] = []
  const runnable = batches.filter((batch) => {
    if (batch.kind === "baseline") return true
    const unit = unitById.get(batch.unitId!)!
    if (batch.kind === "evidence") {
      const blocked = directParentBlockReason(unit)
      if (blocked) {
        log(`  blocked ${batch.batchId}: ${blocked}`)
        refreshUnit(unit)
        return false
      }
      return true
    }
    const published = planMetaOf(publishedPathOf(unit))
    if (!published.readable || published.planId === null) {
      log(`  skip ${batch.batchId}: artifact is not accepted/published with a readable planFile`)
      refreshUnit(unit)
      return false
    }
    return true
  })
  await runPool(runnable, jobs, async (batch) => {
    try {
      const deferStorage = batch.kind === "evidence" && batch.unitId !== null
        && deferEvidenceStorage(unitById.get(batch.unitId)!)
      const outcome = await runBatch(batch, { deferStorage })
      if (!outcome.ok) failures.push(`${batch.batchId}: ${outcome.failures.join("; ")}`)
      if (batch.unitId) refreshUnit(unitById.get(batch.unitId)!)
    } catch (error) { failures.push(`${batch.batchId}: ${error instanceof Error ? error.message : String(error)}`) }
  })
  return failures
}
async function runReflectStage(generation: 1 | 2 | 3): Promise<string[]> {
  const failures: string[] = []
  for (const unit of unitsInScope().filter((candidate) => candidate.generation === generation)) {
    const blocked = chainBlockReason(unit)
    if (blocked) { log(`  blocked ${unit.unitId}: ${blocked}`); refreshUnit(unit); continue }
    if (existsSync(publishedPathOf(unit))) { log(`  skip ${unit.unitId}: already published`); continue }
    const evidence = latestBatchReading(evidenceBatchOf(cfg, unit))
    if (!evidence?.ok) { log(`  skip ${unit.unitId}: evidence not ready`); continue }
    const outcome = await runReflectFor(unit)
    if (!outcome.ok) failures.push(`${unit.unitId}: ${outcome.failures.join("; ")}`)
    refreshUnit(unit)
  }
  return failures
}

function verifyPublishedLineage(): string[] {
  const published = units.filter((unit) => existsSync(publishedPathOf(unit)))
  if (published.length !== units.length) return []
  try {
    assertRouteLineage({
      roots: cfg.decks.map((deck) => planMetaOf(r0PathOf(deck.id)).raw),
      opponents: cfg.opponents.map((opponent) => planMetaOf(opponentPathOf(opponent.id)).raw),
      units: published.map((unit) => ({
        chainId: unit.chainId,
        generation: unit.generation,
        rootPlanId: deckById.get(unit.deck)!.r0PlanId,
        plan: planMetaOf(publishedPathOf(unit)).raw,
      })),
      expectedRoots: cfg.recovery ? 1 : 2,
      expectedUnits: cfg.recovery ? 9 : 36,
    })
    return []
  } catch (error) { return [error instanceof Error ? error.message : String(error)] }
}

async function verifyCompletedBatchStorage(): Promise<string[]> {
  const failures: string[] = []
  for (const batch of buildAllRouteBatches(cfg)) {
    const reading = latestBatchReading(batch)
    if (!reading?.ok) continue
    if (reading.storage?.complete !== true) {
      failures.push(`${batch.batchId}: complete games lack a complete storage manifest`)
      continue
    }
    try { await ensureBatchStorage(batch, reading) } catch (error) {
      failures.push(`${batch.batchId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return failures
}

// ── shared derived state / full summary ────────────────────────────────────
function writeDerivedState(): void {
  withSharedLock(() => {
    const entries = ledger()
    const totals = routeChargeTotals(entries)
    const records = Object.fromEntries(units.filter((unit) => existsSync(unitDirOf(unit)) || chargesFor(`${unit.unitId}:reflect`).length > 0).map((unit) => [unit.unitId, evaluateUnit(unit)]))
    const chains = [...new Set(units.map((unit) => unit.chainId))].map((chainId) => {
      const chainUnits = units.filter((unit) => unit.chainId === chainId)
      const first = chainUnits[0]!
      return {
        chainId,
        deck: first.deck,
        arm: first.arm,
        replicate: first.replicate,
        r0PlanId: deckById.get(first.deck)!.r0PlanId,
        generations: chainUnits.map((unit) => {
          const record = records[unit.unitId] ?? evaluateUnit(unit)
          return { generation: unit.generation, unitId: unit.unitId, status: record.status, published: record.published, planId: record.planId, parentPlanId: record.parentPlanId, planFile: record.published ? rel(publishedPathOf(unit)) : null, contentHash: record.contentHash, terminatedBy: record.terminatedBy, admissible: record.admissible }
        }),
      }
    })
    const tokenTotal = totalObservedTokenFields(totals)
    const tokenWarning = tokenTotal >= cfg.budget.tokenHighWarning ? "high" : tokenTotal >= cfg.budget.tokenWarning ? "warning" : null
    const budgetTotals: RouteTotals = { ...totals }
    // Default off => the pre-existing budget object is byte-identical (the probe row is opt-in).
    if (!openingProbeEnabled()) delete (budgetTotals as Partial<RouteTotals>).openingProbeGamesUsed
    const budget = { ...budgetTotals, observedTokenFields: tokenTotal, tokenWarning, caps: { sessions: cfg.budget.sessionsHardCap, games: cfg.budget.gamesHardCap, responses: cfg.budget.responsesHardCap, ...(openingProbeEnabled() ? { openingProbeGames: cfg.budget.openingProbeGamesHardCap } : {}) } }
    writeJson(join(OUT, "state.json"), { schema: ROUTE_REPLICATES_SCHEMA, experimentId: cfg.experimentId, updatedAt: now(), phase: Object.values(records).length === 0 ? "preflight" : "running", budget, units: records, chains })
    writeJson(join(OUT, "generations.json"), { schema: ROUTE_REPLICATES_SCHEMA, experimentId: cfg.experimentId, generatedAt: now(), chains })
    writeJson(join(OUT, "ledger.json"), { schema: ROUTE_REPLICATES_SCHEMA, generatedAt: now(), totals: budget, charges: entries.map((entry) => ({ ...entry.reservation, ...(entry.settlement ?? {}) })) })
    const allBatches = buildAllRouteBatches(cfg)
    const batchRows = allBatches.map((batch) => {
      const reading = latestBatchReading(batch)
      return {
        batchId: batch.batchId,
        kind: batch.kind,
        deck: batch.deck,
        unitId: batch.unitId,
        chainId: batch.chainId,
        generation: batch.generation,
        opponentId: batch.kind === "evidence" ? "frozen-r0" : batch.opponentId,
        seedBase: batch.seedBase,
        expectedGames: batch.games,
        status: reading?.ok ? "complete" : "incomplete",
        storageStatus: reading?.storage?.complete === true ? "complete" : "incomplete",
        retainedTraceGames: reading?.storage?.complete === true ? reading.storage.perGame.filter((game) => game.retained).length : 0,
        storageManifest: reading?.storage ? rel(join(reading.outDir, "storage-manifest.json")) : null,
        attempt: reading?.attempt ?? null,
        errors: reading?.errors ?? ["not started"],
        summary: reading?.summary ?? null,
        opponentSummary: reading?.opponentSummary ?? null,
      }
    })
    const completeUnits = Object.values(records).filter((record: any) => record.status === "done").length
    const retainedTraceGamesExpected = allBatches.reduce((sum, batch) => sum + (batch.kind === "evidence" ? cfg.trace.evidenceIndices.length : cfg.trace.heldoutIndices.length), 0)
    writeJson(join(OUT, "summary.json"), {
      schema: ROUTE_REPLICATES_SCHEMA,
      experimentId: cfg.experimentId,
      generatedAt: now(),
      complete: completeUnits === units.length && batchRows.every((row) => row.status === "complete" && row.storageStatus === "complete"),
      coverage: {
        unitsExpected: units.length,
        unitsComplete: completeUnits,
        batchesExpected: batchRows.length,
        batchesComplete: batchRows.filter((row) => row.status === "complete").length,
        storageBatchesComplete: batchRows.filter((row) => row.storageStatus === "complete").length,
        gamesExpected: plannedRouteGames(cfg),
        gamesCharged: totals.gamesUsed,
        ...(openingProbeEnabled()
          ? {
              openingProbeGamesExpected: plannedOpeningProbeGames(cfg),
              openingProbeGamesCharged: totals.openingProbeGamesUsed,
              // 全 unit 都落状态：on 臂 = 探针实际状态，off 臂 = n/a（不是 pending）。
              openingProbeUnits: Object.fromEntries(units.map((unit) => [
                unit.unitId,
                probeArmOf(unit) ? openingProbeStateOf(unit).status : OPENING_PROBE_OFF_ARM_STATUS,
              ])),
            }
          : {}),
        retainedTraceGamesExpected,
        retainedTraceGames: batchRows.reduce((sum, row) => sum + row.retainedTraceGames, 0),
      },
      note: "Missing/incomplete work is null, never zero wins. Repeated held-out seeds are deliberate CRN, not independent plan replicates.",
      budget,
      chains,
      batches: batchRows,
      charges: entries.map((entry) => ({ ...entry.reservation, ...(entry.settlement ?? {}) })),
    })
    log(`state: sessions=${totals.sessionsUsed}/${cfg.budget.sessionsHardCap} games=${totals.gamesUsed}/${cfg.budget.gamesHardCap} responses=${totals.responsesUsed}/${cfg.budget.responsesHardCap} tokenFields=${tokenTotal}${tokenWarning ? ` (${tokenWarning})` : ""}`)
  })
}
async function stageAll(): Promise<string[]> {
  const pre = preflight()
  if (dryRun) {
    printProjection(pre.rows)
    for (const row of pre.rows) if (!row.recovered) console.log(`  argv ${row.unitId}: pnpm run plan:reflect -- ${row.args.join(" ")}`)
    console.log("dry-run: no child process, paid LLM call, batch, or experiment write was started.")
    return pre.errors
  }
  const failures = [...pre.errors]
  if (failures.length > 0) return failures
  failures.push(...await runBatchStage("baseline"))
  writeDerivedState()
  for (const generation of cfg.generations) {
    log(`── generation r${generation} ──`)
    if (generation > 1) {
      // Refresh parent snapshots/argv only after the preceding generation has actually published.
      // The initial preflight correctly marked these units blocked; leaving that stale snapshot in
      // place would make the on-disk audit contradict the accepted parent used by the child.
      const refreshed = preflight()
      failures.push(...refreshed.errors)
      if (refreshed.errors.length > 0) break
    }
    failures.push(...await runBatchStage("evidence", generation))
    // Default off => immediately empty: no probe game, no derived input, no new path.
    failures.push(...await runOpeningProbeStage(generation))
    failures.push(...await runReflectStage(generation))
    failures.push(...await runBatchStage("heldout", generation))
    writeDerivedState()
  }
  failures.push(...verifyPublishedLineage())
  failures.push(...await verifyCompletedBatchStorage())
  return failures
}
function stageLockCheck(): string[] {
  const lock = acquireLock(sharedLockPath, "lock-check", 2 * 60_000)
  try {
    const acquiredAt = now()
    let outcome = "held"
    let refusal: string | null = null
    if (probeGames > 0) {
      try {
        // Already inside the shared lock: use the non-locking ledger primitives directly.
        const refusal = routeReservationRefusal(cfg, ledger(), { games: probeGames })
        if (refusal) throw new Error(`budget refused: ${refusal}`)
        const charge: RouteCharge = {
          chargeId: `baseline:probe:${process.pid}:attempt-1`,
          kind: "baseline",
          ref: `probe:${process.pid}`,
          attempt: 1,
          startedAt: now(),
          sessions: 0,
          games: probeGames,
          responsesPlanned: 0,
          reserved: true,
        }
        appendCharge(charge)
        appendCharge({ ...charge, settled: true, exitCode: 0, measured: true, responses: 0, technical: false, note: "lock-check probe" })
        outcome = "reserved"
      } catch (error) { outcome = "refused"; refusal = error instanceof Error ? error.message : String(error) }
    }
    sleepSync(probeHoldMs)
    writeJson(join(logsRoot, `lock-probe-${process.pid}.json`), { pid: process.pid, acquiredAt, releasedAt: now(), holdMs: probeHoldMs, probeGames, outcome, refusal })
    log(`lock-check outcome=${outcome}${refusal ? ` ${refusal}` : ""}`)
  } finally { lock.release() }
  return []
}

// ── main ───────────────────────────────────────────────────────────────────
async function verifyRecoveryStorage(): Promise<void> {
  if (!cfg.recovery) return
  const unit = recoveredUnit()!
  const stored = await verifyStoredBatch(abs(cfg.recovery.evidenceDir))
  const root = deckById.get(unit.deck)!.r0PlanId
  if (stored.planId !== root || stored.opponentPlanId !== root || stored.games !== cfg.evidenceGames || stored.seedBase !== unit.evidenceSeedBase) {
    throw new Error("recovery evidence storage identity differs from the pre-registered A.on.k1.r1 evidence")
  }
}
async function main(): Promise<void> {
  log(`route-strength-replicates stage=${stage}${dryRun ? " dry-run" : ""}${retry ? " retry" : ""}`)
  if (!["preflight", "baseline", "evidence", "opening-probe", "reflect", "heldout", "all", "verify", "manifest", "summary", "lock-check"].includes(stage)) throw new Error(`unknown stage ${stage}`)
  if (onlyOpponent && !opponentById.has(onlyOpponent)) throw new Error(`unknown --opponent ${onlyOpponent}`)
  if (onlyUnit && !unitById.has(onlyUnit)) throw new Error(`unknown --unit ${onlyUnit}`)
  // Independent storage-side source proof in addition to the driver's own metadata checks.
  await verifyFrozenExternalOpponents(GI)
  await verifyRecoveryStorage()
  if (!dryRun && stage !== "lock-check") { assertRootMayBeTouched(); acquireShardLocks() }
  const failures: string[] = []
  try {
    if (stage === "lock-check") failures.push(...stageLockCheck())
    else if (stage === "all") failures.push(...await stageAll())
    else if (stage === "preflight") {
      const pre = preflight(); failures.push(...pre.errors)
      if (dryRun) { printProjection(pre.rows); console.log("dry-run: preflight was read-only; no files or child processes were created.") }
      else if (failures.length === 0) writeDerivedState()
    } else if (["baseline", "evidence", "heldout"].includes(stage)) {
      const pre = preflight(); failures.push(...pre.errors)
      if (dryRun) { printProjection(pre.rows); console.log(`dry-run: ${stage} batches would run; no child process was started.`) }
      else if (failures.length === 0) {
        const generation = generationFlag === undefined ? undefined : Number(generationFlag) as 1 | 2 | 3
        if (generation !== undefined && ![1, 2, 3].includes(generation)) throw new Error("--generation must be 1, 2, or 3")
        failures.push(...await runBatchStage(stage as BatchKind, generation))
        writeDerivedState()
      }
    } else if (stage === "opening-probe") {
      const pre = preflight(); failures.push(...pre.errors)
      if (dryRun) { printProjection(pre.rows); console.log("dry-run: opening-probe was not started.") }
      else if (failures.length === 0) {
        if (!openingProbeEnabled()) throw new Error("--stage=opening-probe requires config.openingProbe.enabled = true (the channel is off by default)")
        const generation = generationFlag === undefined ? undefined : Number(generationFlag) as 1 | 2 | 3
        if (generation === undefined) throw new Error("--stage=opening-probe requires --generation=1|2|3")
        failures.push(...await runOpeningProbeStage(generation))
        writeDerivedState()
      }
    } else if (stage === "reflect") {
      const pre = preflight(); failures.push(...pre.errors)
      if (dryRun) { printProjection(pre.rows); console.log("dry-run: paid reflect was not started.") }
      else if (failures.length === 0) {
        const generation = generationFlag === undefined ? undefined : Number(generationFlag) as 1 | 2 | 3
        if (generation === undefined) throw new Error("--stage=reflect requires --generation=1|2|3")
        failures.push(...await runReflectStage(generation))
        writeDerivedState()
      }
    } else {
      const pre = preflight(); failures.push(...pre.errors)
      if (stage === "verify") {
        for (const unit of unitsInScope()) {
          if (!existsSync(unitDirOf(unit))) continue
          const record = refreshUnit(unit)
          if (record.status === "failed") failures.push(`${unit.unitId}: ${record.failureReason ?? "failed"}`)
        }
        failures.push(...await verifyCompletedBatchStorage())
        failures.push(...verifyPublishedLineage())
      }
      if (!dryRun) writeDerivedState()
      else printProjection(pre.rows)
    }
  } finally { releaseShardLocks() }
  if (failures.length > 0) {
    for (const failure of failures) console.error(`FAIL ${failure}`)
    process.exitCode = 1
  } else log("finished: no failures")
}

main().catch((error: unknown) => {
  releaseShardLocks()
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
})
