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

import { randomUUID } from "node:crypto"
import { mkdir, readdir, rename, rmdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pairedGain, readBatchWins, runChampionBatch, type BatchResult, type ChampionBatch, type ChampionBatchRunner, type Wins } from "./tournament-champion-batch.js"
import { isId, isRecord, natural, requireThat, validateChampionConfig, type ChampionConfig } from "./tournament-champion-config.js"
import { digest, exists, json, loadStoredPack, newJson, packPath, savePack } from "./tournament-champion-store.js"

export { validateChampionConfig, type ChampionConfig } from "./tournament-champion-config.js"
export type { ChampionBatch, ChampionBatchRequest, ChampionBatchRunner } from "./tournament-champion-batch.js"

export interface ChampionInput {
  storeDir: string; budgetDir: string; giRoot: string; deckCode: string; config: ChampionConfig
  /** Consulted ONLY when initializing a fresh per-author/env/deck store. */
  initialPortfolio: string
}
export interface ChampionParent { path: string; id: string; evaluated: boolean }
export interface ChampionDecision extends ChampionParent {
  championId: string | null; parentId: string; candidateId: string | null; round: number; promoted: boolean
  gamesCharged: number; gamesStarted: number | null; reason: string
}
export interface ChampionAttempt extends ChampionInput {
  parent: ChampionParent; round: number; candidatePath?: string; failure?: string
}
interface StoredDecision extends Omit<ChampionDecision, "path"> {
  contract: string
  scores: Partial<Record<"Q-parent" | "Q-candidate" | "C-parent" | "C-candidate", Wins>>
}
const contractOf = (i: ChampionInput) => digest({schema:1, config:validateChampionConfig(i.config), deckCode:i.deckCode, budgetDir:resolve(i.budgetDir)})
const roundDir = (i: ChampionInput, round: number) => {
  requireThat(natural(round) && round > 0, "invalid generation")
  return join(i.storeDir, `round-${round}`)
}
const resultPath = (i: ChampionInput, round: number) => join(roundDir(i, round), "decision.json")
const net = (a: Wins, b: Wins) => a[0] + a[1] - b[0] - b[1]

async function initialize(i: ChampionInput) {
  const contract = contractOf(i), base = join(i.storeDir, "initial.json")
  requireThat(i.deckCode.length > 0, "missing held deck")
  await mkdir(i.storeDir, {recursive:true})
  await mkdir(i.budgetDir, {recursive:true})
  const anchor = join(i.budgetDir, `unit-${digest(resolve(i.storeDir))}.json`)
  if (!(await exists(base))) {
    requireThat(!(await exists(anchor)) && (await readdir(i.storeDir)).length === 0, "missing initial registration for an existing unit")
    const id = await savePack(i.storeDir, resolve(i.giRoot, i.initialPortfolio), i.deckCode)
    await savePack(i.storeDir, resolve(i.giRoot, i.config.opponentPortfolio), undefined, i.config.opponentPortfolioId)
    await newJson(anchor, {contract, id, lastRound:null})
    await newJson(base, {contract,id})
  }
  const raw = await json(base)
  requireThat(isRecord(raw) && raw.contract === contract && isId(raw.id), "invalid initial registration or frozen configuration drift")
  await loadStoredPack(i.storeDir, i.config.opponentPortfolioId)
  const marker = await json(anchor)
  requireThat(isRecord(marker) && marker.id === raw.id && marker.contract === contract
    && (marker.lastRound === null || natural(marker.lastRound)), "missing or inconsistent unit anchor")
  return {id:raw.id, lastRound:marker.lastRound, anchor}
}

/** Recovery checks the chain of immutable round decisions rather than a mutable latest pointer. */
async function history(i: ChampionInput) {
  const unit = await initialize(i)
  let id = unit.id, evaluated = false, lastRound: number | undefined
  const decisions = new Map<number, ChampionDecision>()
  const rounds = (await readdir(i.storeDir)).filter(x => x.startsWith("round-" )).map(x => {
    requireThat(/^round-[1-9]\d*$/.test(x), "invalid round registration")
    return Number(x.slice(6))
  }).sort((a,b) => a-b)
  for (const r of rounds) {
    requireThat(lastRound === undefined || r === lastRound + 1, "gap in decision ledger")
    requireThat(await exists(resultPath(i,r)), `round ${r} has an ambiguous unfinished attempt; no automatic retry`)
    const envelope = await json(resultPath(i,r))
    requireThat(isRecord(envelope) && isRecord(envelope.record) && digest(envelope.record) === envelope.sha256, "invalid decision checksum")
    const d = envelope.record as unknown as StoredDecision
    requireThat(d.contract === contractOf(i) && d.round === r && d.parentId === id && isId(d.id)
      && (d.candidateId === null || isId(d.candidateId)) && natural(d.gamesCharged) && (d.gamesStarted === null || natural(d.gamesStarted))
      && typeof d.reason === "string" && isRecord(d.scores), "invalid decision record or parent chain")
    const scores = d.scores
    for (const [k,v] of Object.entries(scores)) requireThat(["Q-parent","Q-candidate","C-parent","C-candidate"].includes(k)
      && Array.isArray(v) && v.length === 2 && v.every(n => natural(n) && n <= (k.startsWith("Q") ? i.config.quickSeeds : i.config.confirmSeeds).length), "invalid recorded scores")
    const qp = scores["Q-parent"], qc = scores["Q-candidate"], cp = scores["C-parent"], cc = scores["C-candidate"]
    const promoted = Boolean(qp && qc && net(qc,qp) >= 1 && cp && cc && net(cc,cp) >= 2 && cc[0] >= cp[0] && cc[1] >= cp[1])
    evaluated ||= !!qp
    requireThat(d.promoted === promoted && d.evaluated === evaluated && d.id === (promoted ? d.candidateId : id)
      && d.championId === (evaluated ? d.id : null), "decision inconsistent with valid Q/C evidence")
    id = d.id
    const {contract:_, scores:__, ...publicDecision} = d
    decisions.set(r, {...publicDecision, path:packPath(i.storeDir,id)})
    lastRound = r
  }
  requireThat((lastRound ?? null) === unit.lastRound, "missing decision or unfinished unit anchor update")
  await loadStoredPack(i.storeDir, id, i.deckCode)
  return {parent:{path:packPath(i.storeDir,id),id,evaluated}, decisions, lastRound, unit}
}

export async function resolveChampionParent(i: ChampionInput): Promise<ChampionParent> { return (await history(i)).parent }
export async function readChampionDecision(i: ChampionInput, round: number): Promise<ChampionDecision | null> {
  roundDir(i,round)
  const decision = (await history(i)).decisions.get(round)
  if (decision) await loadStoredPack(i.storeDir, decision.id, i.deckCode)
  return decision ?? null
}

// Serialize units in this process; the OS lock protects against a concurrent second process. Never steal stale locks.
const pending = new Map<string, Promise<void>>()
async function serialized<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(dir), previous = pending.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = previous.then(() => new Promise<void>(resolve => { release = resolve }))
  pending.set(key, current)
  await previous
  try {
    await mkdir(key,{recursive:true})
    const lock = join(key,"selection.lock")
    await mkdir(lock)
    try { return await work() } finally { await rmdir(lock) }
  } finally { release(); if (pending.get(key) === current) pending.delete(key) }
}

/** Append a reservation BEFORE starting a child. Unknown/failed starts stay charged forever.
 * The caller holds budgetDir/selection.lock across reserve -> run -> outcome, including across independent units. */
async function reserve(i: ChampionAttempt, n: number, metadata: object) {
  const dir = i.budgetDir, register = join(dir,"limit.json")
  if (!(await exists(register))) {
    requireThat((await readdir(dir)).every(name => name === "selection.lock" || /^unit-[a-f0-9]{64}\.json$/.test(name)), "missing budget registration")
    await newJson(register, {maxGames:i.config.maxGames, reservations:0, spent:0})
  }
  const limit = await json(register)
  requireThat(isRecord(limit) && limit.maxGames === i.config.maxGames, "budget limit drift")
  const files = (await readdir(dir)).filter(x => x.startsWith("reserve-"))
  let spent = 0
  for (let seq=1;seq<=files.length;seq++) {
    const entry = await json(join(dir, `reserve-${seq}.json`))
    requireThat(isRecord(entry) && natural(entry.games) && entry.games > 0 && entry.seq === seq, "corrupt game reservation")
    spent += entry.games
  }
  requireThat(files.length === limit.reservations && spent === limit.spent, "missing or inconsistent budget reservation")
  requireThat(n <= i.config.maxGames - spent, "game budget exhausted")
  const seq = files.length + 1
  await newJson(join(dir,`reserve-${seq}.json`), {seq, games:n, round:i.round, unit:resolve(i.storeDir), ...metadata})
  await replaceJson(register, {maxGames:i.config.maxGames, reservations:seq, spent:spent+n})
}

async function replaceJson(path: string, data: unknown) {
  const tmp = `${path}.${randomUUID()}.tmp`
  await newJson(tmp, data)
  await rename(tmp, path)
}

/** Called after formal validation, or with failure and no candidatePath. A failed parent Q does NOT establish a champion. */
export async function chooseChampion(i: ChampionAttempt, deps: {runBatch?: ChampionBatchRunner} = {}): Promise<ChampionDecision> {
  const deadline = Date.now() + i.config.timeoutMs
  return serialized(i.budgetDir, async () => {
    const {parent,decisions,lastRound,unit} = await history(i)
    const replay = decisions.get(i.round)
    if (replay) { await loadStoredPack(i.storeDir, replay.id, i.deckCode); return replay }
    requireThat(lastRound === undefined || i.round === lastRound + 1, "cannot skip a generation")
    requireThat(parent.id === i.parent.id && parent.evaluated === i.parent.evaluated && parent.path === i.parent.path, "stale reflect parent")
    const dir = roundDir(i,i.round)
    await mkdir(dir) // exclusive: a crash leaves a visible unresolved round; do not charge it twice
    const scores: StoredDecision["scores"] = {}
    let gamesCharged = 0, gamesStarted: number | null = 0, candidateId: string | null = null
    let promoted = false, reason = i.failure ?? "no valid candidate", evaluated = parent.evaluated
    const timeLeft = () => { const ms = deadline-Date.now(); requireThat(ms>0, "selection deadline exceeded"); return ms }
    const evaluate = async (stage:"Q"|"C", role:"parent"|"candidate", id:string): Promise<BatchResult> => {
      const portfolio = await loadStoredPack(i.storeDir,id,i.deckCode)
      const opponentId = i.config.opponentPortfolioId, opp = await loadStoredPack(i.storeDir,opponentId)
      const label = `${stage}-${role}` as const, seeds = stage === "Q" ? i.config.quickSeeds : i.config.confirmSeeds
      const batch: ChampionBatch = {portfolio:packPath(i.storeDir,id),opponent:{type:"plan",portfolio:packPath(i.storeDir,opponentId)},
        gameVersion:"v4.0.0",games:seeds.length*2,seeds:[...seeds],seedBase:seeds[0]!,seatPairs:true,alternateFirstPlayer:true,
        captureActionRpcStates:true,concurrency:1,outDir:resolve(dir,label)}
      const configPath = resolve(dir,`${label}.json`)
      await newJson(configPath,batch)
      timeLeft()
      await reserve(i,batch.games,{stage,role,portfolioId:id,opponentId})
      gamesCharged += batch.games
      const timeoutMs = timeLeft()
      try {
        await (deps.runBatch ?? runChampionBatch)({stage,role,portfolioId:id,opponentId,giRoot:i.giRoot,configPath,timeoutMs,batch})
        const wins = await readBatchWins(batch,portfolio,opp)
        if (gamesStarted !== null) gamesStarted += batch.games
        timeLeft()
        scores[label] = wins.wins
        return wins
      } catch (err) { gamesStarted = null; throw err }
    }
    if (i.failure === undefined && i.candidatePath !== undefined) try {
      candidateId = await savePack(i.storeDir,resolve(i.giRoot,i.candidatePath),i.deckCode)
      const qp = await evaluate("Q","parent",parent.id)
      evaluated = true
      if (candidateId === parent.id) reason = "identical portfolio"
      else {
        const qc = await evaluate("Q","candidate",candidateId)
        const [q0, q1] = pairedGain(qp, qc)
        if (q0 + q1 < 1) reason = "Q gain below 1"
        else {
          const cp = await evaluate("C","parent",parent.id), cc = await evaluate("C","candidate",candidateId)
          const [c0, c1] = pairedGain(cp, cc)
          promoted = c0 + c1 >= 2 && c0 >= 0 && c1 >= 0
          reason = promoted ? "C confirmed" : "C total or seat gain insufficient"
        }
      }
    } catch (err) { reason = err instanceof Error ? err.message : String(err) }
    const id = promoted ? candidateId! : parent.id
    const record: StoredDecision = {round:i.round,id,evaluated,promoted,reason,parentId:parent.id,candidateId,
      championId:evaluated ? id : null,gamesCharged,gamesStarted,scores,contract:contractOf(i)}
    await newJson(resultPath(i,i.round), {record, sha256:digest(record)})
    await replaceJson(unit.anchor, {id:unit.id, contract:record.contract, lastRound:i.round})
    return (await readChampionDecision(i,i.round))!
  })
}
