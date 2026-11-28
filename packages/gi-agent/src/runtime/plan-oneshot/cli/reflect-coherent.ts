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

import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { formatRuleKey, parseRuleKey } from "../rule-key.js"

export interface P1Ref {
  evidenceId: string
  gameId: string
  gameRound: number
  seq: number
  opponentKey: string
  layer: string
  ruleKey: string | null
  outcome: "win" | "loss" | "draw" | "unknown"
  observations: string[]
}
interface Source { relDir: string; opponentModel: string; opponentRound: number; planId?: string; traceName?: string }
interface Execution { layer: "general" | "single"; planId: string }
interface ParentIdentity { generalId: string; singles: readonly {label:string;planId:string;opponentDeckCode:string}[] }
interface Group {
  dir: string; label: string
  plan: { planId: string; context: {gameVersion?: string; deckCode?: string}; phases?: readonly {id: string}[] }
  summary: Record<string, unknown>
  singleLabel?: string | null
  portfolioId?: string
  ownDeckCode?: string
  opponentDeckCode?: string
  knownOpponentDeckCodes?: readonly string[]
  verifiedSources?: readonly Source[]
  sourceAuthority?: { model: string; deckIndex: number; targetRound: number }
  expectedExecution?: Execution
  resolvedParent?: ParentIdentity
  /** Set only after validating a complete sidecar.resolved against the parent. */
  historicalResolutionVerified?: boolean
}
interface Options { k: 2 | 3 | 4; scope: "across_groups" | "per_group" }
type Obj = Record<string, unknown>
const obj = (x: unknown): Obj => x !== null && typeof x === "object" && !Array.isArray(x) ? x as Obj : {}
const num = (x: unknown, max: number): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= max
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 20)
const cmp = (a: string, b: string) => a < b ? -1 : a === b ? 0 : 1
function fail(s: string): never { throw new Error(`coherent evidence: ${s}`) }
const methods = ["action", "switchHands", "chooseActive", "rerollDice", "selectCard"]
const choices = ["useSkill", "playCard", "declareEnd", "elementalTuning", "switchActive", "switchHands", "rerollDice", "selectCard", "chooseActive"]

/** Check path components, including the explicitly supplied run directory itself. */
export async function assertCoherentDir(dir: string): Promise<void> {
  const absolute = resolve(dir)
  if (dir.split(/[\\/]/).includes("..")) fail("parent traversal")
  const parent = dirname(absolute)
  if (parent !== absolute) await assertCoherentDir(parent)
  const s = await lstat(absolute)
  if (!s.isDirectory() || s.isSymbolicLink()) fail("unsafe archive directory")
}

// Never read a link target, special file, state log, opposite-role trace, or
// arbitrary filename from archive metadata. Verify the opened handle against lstat.
async function pinnedJson(path: string): Promise<unknown> {
  const s = await lstat(path)
  if (!s.isFile() || s.isSymbolicLink() || s.size > 16 * 1024 * 1024) fail("unsafe archive file")
  const f = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const actual = await f.stat()
    if (!actual.isFile() || actual.dev !== s.dev || actual.ino !== s.ino || actual.size !== s.size || resolve(await realpath(path)) !== resolve(path)) fail("archive file changed")
    return JSON.parse(await f.readFile("utf8"))
  } finally { await f.close() }
}
export async function readCoherentJson<T = unknown>(dir: string, name: string): Promise<T> {
  if (!/^(?:(?:plan|portfolio)\.side[01]|summary(?:\.side1)?|evidence\.fingerprint)\.json$/.test(name)) fail("unexpected archive filename")
  await assertCoherentDir(dir)
  return await pinnedJson(join(dir, name)) as T
}

/** Local-only raw handle for the P0 numeric accumulator. Never serialize to model. */
export async function readCoherentOwnTrace(dir:string, gameDir:string, side:0|1):Promise<unknown|null> {
  if (side!==0 && side!==1) fail("invalid archive side")
  if (typeof gameDir!=="string" || !/^game-\d+(?:-\d+)?$/.test(gameDir) || gameDir.length>64) fail("unsafe gameDir")
  await assertCoherentDir(dir)
  const sub=join(resolve(dir),gameDir)
  try {
    const entry=await lstat(sub)
    if (!entry.isDirectory() || entry.isSymbolicLink()) fail("unsafe game directory")
    return await pinnedJson(join(sub,side===0?"plan_trace.json":"plan_trace.side1.json"))
  } catch(err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || err instanceof SyntaxError) return null
    throw err
  }
}

interface Point {
  seq: number; round: number; method: string; action: string; choiceId: number | null; removed: number[] | null
  dice: number | null; diceAfterPayment: number | null; alive: Set<number> | null; roster: string | null
  friendlyLossAfter: number | null
  matched: string | null; constraint: string | null; obs: string[]
}
export interface P1Location { groupKey: string; groupIndex: number; gameDir: string; archiveSide: 0 | 1; planSide: 0 | 1 }
interface Game {
  location: P1Location
  id: string; group: string; opponent: string; seat: number; outcome: P1Ref["outcome"]
  points: Point[]; turns: number; setup: boolean; fallback: number; opening: string; actions: number; malformed: number
}
interface Batch { group: string; games: Game[]; missing: number }

function allowedRule(raw: unknown, g: Group): string | null {
  if (typeof raw !== "string" || raw.length > 120 || !/^[A-Za-z0-9_:-]+$/.test(raw)) return null
  const p = parseRuleKey(raw)
  if (!p || p.added || p.layer?.kind === "intent" || p.scope === "script" || !num(p.priority, 1000000)) return null
  if (p.layer?.kind === "single" && p.layer.label !== g.singleLabel) return null
  if (p.scope === "phase" && !g.plan.phases?.some(x => x.id === p.phaseId)) return null
  return formatRuleKey({ scope:p.scope, priority:p.priority, phaseId:p.phaseId, layer:p.layer?.kind ?? "general", layerLabel:p.layer?.kind === "single" ? p.layer.label : undefined })
}

function project(raw: unknown, g: Group): Point | null {
  const e = obj(raw), chosen = obj(e.chosen), r = obj(e.matchedRule), view = obj(e.decisionView)
  if (!num(e.seq, 1000000) || !num(e.round, 1000) || !methods.includes(e.method as string)) return null
  const method = e.method as string, action = choices.includes(chosen.actionCase as string) ? chosen.actionCase as string : "unknown"
  const obs = [method === "action" ? "action" : "non-action"]
  if (e.round <= 2) obs.push("opening")
  const dice = Array.isArray(view.dice) && view.dice.length <= 32 ? view.dice.length : null
  let matched: string | null = null
  if (num(r.priority,1000000) && (r.scope === "global" || r.scope === "phase" || r.scope === "opening") && (r.layer === undefined || r.layer === "single" || r.layer === "general") && (r.scope !== "phase" || typeof e.phaseId === "string") && (r.layer !== "single" || typeof r.layerLabel === "string")) {
    matched = allowedRule(formatRuleKey({scope:r.scope, priority:r.priority, phaseId:e.phaseId as string | null, layer:r.layer, layerLabel:r.layerLabel as string | undefined}), g)
  }
  if (matched) obs.push("rule-hit")
  const miss = Array.isArray(e.thenMiss) ? e.thenMiss : []
  const benign = new Map<string, number>()
  // Per-action arrays are multisets. Subtract the availability and preview
  // subsets by key, not just by length; neither kind on its own is a rule defect.
  let classified = true
  for (const [list, tag] of [[e.thenMissAvailability,"availability-thenmiss"], [e.thenMissPreviewFiltered,"preview-filtered-thenmiss"]] as const) {
    if (list === undefined) continue // optional per-entry fields: omitted when empty
    if (!Array.isArray(list) || list.some(k => typeof k !== "string")) { classified = false; continue }
    if (list.length) obs.push(tag)
    for (const k of list) benign.set(k, (benign.get(k) ?? 0) + 1)
  }
  let constraint: string | null = null
  for (const k of miss) {
    if (typeof k !== "string") continue
    const n = benign.get(k) ?? 0
    if (n > 0) benign.set(k,n - 1)
    else if (classified && !constraint) constraint = allowedRule(k, g)
  }
  if (constraint) obs.push("constraint-thenmiss")
  // declareEnd costs nothing. For other actions require an actual net payment.
  const spent = action === "declareEnd" ? 0 : chosen.diceSpent
  const diceAfterPayment = dice !== null && num(spent,32) && dice >= spent ? dice - spent : null
  if (method === "action" && e.fallbackUsed === true) {
    obs.push("fallback")
    if (diceAfterPayment !== null && diceAfterPayment >= 3) obs.push("fallback-with-dice")
  }
  const threat = obj(e.threat)
  if (threat.lethal === true || typeof threat.lethalP === "number" && threat.lethalP >= 0.5 && threat.lethalP <= 1) obs.push("threat")
  let alive: Set<number> | null = null, roster: string | null = null
  if (view.viewVersion === 2 && Array.isArray(view.self) && view.self.length === 3) {
    const chars = view.self.map(obj)
    if (chars.every(c => num(c.defId, 1000000) && num(c.hp, 100))) {
      const ids = chars.map(c => c.defId as number)
      if (new Set(ids).size === 3) {
        roster = ids.sort((a,b) => a-b).join(",")
        alive = new Set(chars.filter(c => (c.hp as number)>0).map(c => c.defId as number))
      }
    }
  }
  const id = action === "playCard" ? chosen.cardDefId : action === "useSkill" ? chosen.skillDefId : action === "switchActive" ? chosen.targetDefId : null
  const removed = method === "switchHands" && Array.isArray(chosen.removedDefIds) && chosen.removedDefIds.length <= 10 && chosen.removedDefIds.every(n=>num(n,1000000)) ? chosen.removedDefIds as number[] : null
  return {seq:e.seq, round:e.round, method, action, choiceId:num(id,1000000) ? id : null, removed, dice, diceAfterPayment, alive, roster, friendlyLossAfter:null, matched, constraint, obs}
}

function verifyDeclaredExecution(data: Obj, expected: Execution) {
  // Historical traces lack both fields. A partial pair, null, or contradiction
  // is a disagreement, never a reason to use the historical fallback.
  if (Object.hasOwn(data,"executedLayer") || Object.hasOwn(data,"executedPlanId")) {
    if (data.executedLayer !== expected.layer || data.executedPlanId !== expected.planId) fail("executed layer/plan mismatch")
  }
  if (Object.hasOwn(data,"mixedStrategy")) fail("unsupported alternate execution identity")
}

/** A wholly absent resolution is historical. A declared map must agree with
 * the independently loaded parent, including every non-routed sibling. */
export function verifyExecutionFields(archive: unknown, parent: ParentIdentity, expected: Execution, singleLabel:string|null): void {
  const a=obj(archive),s=parent.singles.find(x=>x.label===singleLabel)
  if ((singleLabel!==null && !s) || expected.layer!==(singleLabel===null?"general":"single") || expected.planId!==(s?.planId??parent.generalId)) fail("parent execution identity mismatch")
  if (a.routing!==(singleLabel===null?"general-only":`single:${singleLabel}`)) fail("archive route mismatch")
  if (Object.hasOwn(a,"planId") && a.planId!==parent.generalId) fail("archive general plan mismatch")
  if (Object.hasOwn(a,"resolved")) {
    const r=obj(a.resolved), m=r.singles
    if (r.generalId!==parent.generalId || !m || typeof m!=="object" || Array.isArray(m) || Object.keys(m).length!==parent.singles.length) fail("archive resolved portfolio mismatch")
    for (const e of parent.singles) {
      const entry=obj(obj(m)[e.label])
      if (!Object.hasOwn(m,e.label) || entry.opponentDeckCode!==e.opponentDeckCode || entry.planId!==e.planId) fail("archive resolved single mismatch")
    }
  }
  verifyDeclaredExecution(a,expected)
}

export function checkSource(g: Group, row: Obj) {
  for (const data of [g.summary,row]) {
    if (Object.hasOwn(data,"planId") && data.planId!==g.plan.planId) fail("archive general plan mismatch")
    if (Object.hasOwn(data,"resolved")) fail("unexpected resolution outside archive sidecar or trace")
    if (g.expectedExecution) verifyDeclaredExecution(data,g.expectedExecution)
  }
  if (row.source === undefined) {
    if (g.sourceAuthority!==undefined || g.verifiedSources!==undefined || g.summary.schemaVersion===3) fail("missing merged evidence source")
    if (g.summary.planId!==g.plan.planId || !g.expectedExecution || g.singleLabel===undefined || !g.portfolioId || !g.ownDeckCode) fail("raw batch lacks authenticated parent identity")
    return
  }
  const authority=g.sourceAuthority
  if (!authority || !num(authority.targetRound,Number.MAX_SAFE_INTEGER) || authority.targetRound<1 || !num(authority.deckIndex,Number.MAX_SAFE_INTEGER) || !authority.model || !Array.isArray(g.verifiedSources)) fail("source authority required")
  const s=obj(row.source)
  if (s.planId !== g.plan.planId || s.opponentRound !== g.summary.opponentRound || typeof s.relDir !== "string" || typeof s.opponentModel !== "string" || !["plan_trace.json","plan_trace.side1.json"].includes(s.traceName as string)) fail("source identity mismatch")
  const rel=s.relDir.replaceAll("\\","/"), parts=/^battles\/([A-Za-z0-9._-]+)@r(\d+)__vs__([A-Za-z0-9._-]+)@r(\d+)\/[A-Za-z0-9_-][A-Za-z0-9._-]*\/(\d+)-vs-(\d+)$/.exec(rel)
  if (!parts) fail("invalid source coordinate")
  const reverse=s.traceName === "plan_trace.side1.json"
  if (s.opponentModel !== parts[reverse?1:3] || s.opponentRound!==Number(parts[reverse?2:4]) || g.summary.opponentDeckIndex!==Number(parts[reverse?5:6])) fail("source opponent mismatch")
  if (parts[reverse?3:1]!==authority.model || Number(parts[reverse?4:2])!==authority.targetRound-1 || Number(parts[reverse?6:5])!==authority.deckIndex || Number(s.opponentRound)>=authority.targetRound) fail("source owner or generation mismatch")
  if (!g.verifiedSources.some(x=>x.relDir.replaceAll("\\","/")===rel && x.opponentModel===s.opponentModel && x.opponentRound===s.opponentRound && (x.planId===undefined||x.planId===s.planId) && (x.traceName===undefined||x.traceName===s.traceName))) fail("source not authorized")
}

export function describeGame(g: Group, group: string, opponent: string, row: Obj, trace: Obj, archiveSide: 0|1, groupIndex:number): Game | null {
  if (trace.version !== "PlanTraceV1" || trace.gameVersion !== "v4.0.0" || trace.planId !== g.plan.planId || trace.seed !== row.seed || !num(row.seed,0xffffffff)) fail("trace identity/version mismatch")
  if ((row.planSide !== 0 && row.planSide !== 1) || row.planSide !== trace.side) fail("trace perspective mismatch")
  const seat = row.planSide
  if (g.portfolioId !== undefined && g.portfolioId !== trace.portfolioId) fail("portfolio mismatch")
  if (trace.seedPool !== undefined) {
    // A completed previous rating batch can become evidence for this round.
    // A heldout trace, even paired with a forged evidence summary, never can.
    const t = obj(trace.seedPool), e = obj(g.summary.seedPool), index = typeof e.poolId === "string" ? /^E(\d+)$/.exec(e.poolId) : null
    const converted = row.source !== undefined && !!g.verifiedSources && index && Number(index[1]) > 0 && t.pool === "rating" && t.poolId === `V${Number(index[1])-1}`
    if (e.pool !== "evidence" || !index || !(converted || t.pool === "evidence" && t.poolId === e.poolId) || t.frozenAt !== e.frozenAt || t.deriveVersion !== e.deriveVersion) fail("unexpected trace seed pool")
  }
  const ownDeck = g.ownDeckCode ?? g.plan.context.deckCode
  const decks = Array.isArray(trace.deckCodes) && trace.deckCodes.length===2 ? trace.deckCodes : []
  if (ownDeck !== undefined && decks[seat] !== ownDeck || g.opponentDeckCode !== undefined && decks[1-seat] !== g.opponentDeckCode) fail("trace deck identity mismatch")
  if (g.singleLabel !== undefined && trace.routing !== (g.singleLabel === null ? "general-only" : `single:${g.singleLabel}`)) fail("trace route mismatch")
  if (g.singleLabel === null && g.knownOpponentDeckCodes && (typeof decks[1-seat] !== "string" || g.knownOpponentDeckCodes.includes(decks[1-seat]))) fail("opponent requires a single route")
  const exec=g.expectedExecution
  if (!exec || !g.portfolioId || !ownDeck || g.singleLabel===undefined || !exec.planId || exec.layer!==(g.singleLabel===null?"general":"single") || (exec.layer==="general" && exec.planId!==g.plan.planId)) fail("missing or inconsistent parent execution identity")
  if ((g.singleLabel!==null && (!g.opponentDeckCode || g.opponentDeckCode!==decks[1-seat])) || (g.singleLabel===null && !g.knownOpponentDeckCodes)) fail("missing parent opponent route")
  if (g.resolvedParent) {
    if (g.resolvedParent.generalId!==g.plan.planId) fail("parent general plan mismatch")
    const routed=g.resolvedParent.singles.find(x=>x.opponentDeckCode===decks[1-seat])
    if ((routed?.label??null)!==g.singleLabel) fail("trace route differs from parent opponent deck")
    verifyExecutionFields(trace,g.resolvedParent,exec,g.singleLabel)
  } else {
    if (Object.hasOwn(trace,"resolved")) fail("unverified trace resolution")
    verifyDeclaredExecution(trace,exec)
  }
  if (row.source===undefined && !Object.hasOwn(trace,"executedLayer") && !Object.hasOwn(trace,"executedPlanId") && g.historicalResolutionVerified!==true) fail("raw historical trace lacks verified sidecar resolution")
  const outcome = row.winner === null ? "draw" : row.winner === seat ? "win" : row.winner === 0 || row.winner === 1 ? "loss" : "unknown"
  const result = obj(trace.summary).result
  if (result !== undefined && outcome !== "unknown" && result !== outcome) fail("result mismatch")
  const source = obj(row.source)
  // Source coordinates are identity salt only, never filenames or prompt text.
  const id = `g-${hash(trace.gameVersion,trace.planId,trace.portfolioId ?? null,g.opponentDeckCode ?? decks[1-seat] ?? null,typeof source.relDir === "string" ? source.relDir.replaceAll("\\","/") : null,source.traceName ?? archiveSide,row.seed,seat, g.summary.opponentRound ?? null, opponent)}`
  if (!Array.isArray(trace.entries) || trace.entries.length > 10000) return null
  const points = trace.entries.map(x=>project(x,g)).filter((p): p is Point=>p !== null).sort((a,b)=>a.seq-b.seq)
  if (!points.length) return null
  if (points.some((p,i)=>i>0 && (p.seq === points[i-1]!.seq || p.round < points[i-1]!.round))) fail("duplicate seq or inconsistent round")
  for (let i=0;i<points.length;i++) {
    const p=points[i]!
    for(let back=1;back<=2;back++) {
      const prior=points[i-back]
      if (!prior || p.seq-prior.seq !== back || !prior.alive || !p.alive || prior.roster !== p.roster) continue
      if ([...prior.alive].some(ch=>!p.alive!.has(ch))) {
        if (!p.obs.includes("friendly-loss")) p.obs.push("friendly-loss")
        if (prior.obs.includes("threat") && !prior.obs.includes("threat-before-friendly-loss")) {
          prior.obs.push("threat-before-friendly-loss");prior.friendlyLossAfter=back
        }
      }
    }
  }
  const actions = points.filter(p=>p.method === "action"), opening = actions.filter(p=>p.round <= 2)
  // A witnessed setup card followed in the same opening round by a matched skill.
  // State the sequence, not an inferred combo, causal explanation, or burst.
  let setup = false
  for (let i=1;i<opening.length;i++) {
    const card=opening[i-1]!, skill=opening[i]!
    if (card.round===skill.round && card.seq+1===skill.seq && card.action === "playCard" && card.matched && card.choiceId && skill.action === "useSkill" && skill.matched && skill.choiceId) {
      skill.obs.push("opening-setup"); setup=true
    }
  }
  return {id,group,opponent,seat,outcome,points,setup,location:{groupKey:group,groupIndex,gameDir:row.gameDir as string,archiveSide,planSide:seat},opening:opening.slice(0,2).map(p=>`${p.action}:${p.choiceId??"?"}`).join("/"),turns:points.at(-1)!.round, actions:actions.length, fallback:actions.filter(p=>p.obs.includes("fallback")).length, malformed:trace.entries.length-points.length}
}

async function load(groups: readonly Group[], side: 0 | 1): Promise<Batch[]> {
  if (side !== 0 && side !== 1) fail("invalid archive side")
  const batches: Batch[]=[]
  const seen = new Set<string>(), dirs=new Set<string>()
  const indexToDeck = new Map<string,string>(), deckToIndex=new Map<string,string>()
  for (const g of [...groups].sort((a,b)=>cmp(a.label,b.label))) {
    if (g.plan.context.gameVersion!=="v4.0.0" || g.summary.gameVersion!=="v4.0.0") fail("requires explicit v4.0.0")
    if (!Array.isArray(g.summary.perGame)) fail("missing selected batch rows")
    const index=g.summary.opponentDeckIndex, generation=g.summary.opponentRound
    const opponent=num(index,10000)?`deck:${index}`:"unknown"
    const group=num(index,10000)&&num(generation,10000)?`vs-${index}-r${generation}`:`group-${hash(g.label)}`
    const batch:Batch={group,games:[],missing:0}
    await assertCoherentDir(g.dir)
    const canonical=await realpath(g.dir)
    if(dirs.has(canonical)) continue
    dirs.add(canonical)
    for(const raw of g.summary.perGame) {
      const row=obj(raw), gameDir=row.gameDir
      if(typeof gameDir!=="string" || !/^game-\d+(?:-\d+)?$/.test(gameDir) || gameDir.length>64) fail("unsafe gameDir")
      checkSource(g,row)
      const trace=await readCoherentOwnTrace(canonical,gameDir,side)
      if (trace===null) {batch.missing++;continue}
      let opponentKey=opponent
      if (g.portfolioId !== undefined || g.ownDeckCode !== undefined) {
        const decks=obj(trace).deckCodes
        if ((row.planSide!==0 && row.planSide!==1) || !Array.isArray(decks) || decks.length!==2 || typeof decks[1-row.planSide]!=="string" || !decks[1-row.planSide]) fail("unknown opponent deck identity")
        const code=decks[1-row.planSide] as string
        if(opponent==="unknown") {
          // Without a trusted ordinal do not invent corroborating opponents.
          // A missing ordinal may safely undercount general-patch support.
          opponentKey="unknown"
        } else {
          if ((indexToDeck.has(opponent) && indexToDeck.get(opponent)!==code) || (deckToIndex.has(code) && deckToIndex.get(code)!==opponent)) fail("opponent deck identity is not one-to-one")
          indexToDeck.set(opponent,code);deckToIndex.set(code,opponent)
        }
      }
      const game=describeGame(g,group,opponentKey,row,obj(trace),side,groups.indexOf(g))
      if (!game) {batch.missing++;continue}
      if (!seen.has(game.id)) {seen.add(game.id);batch.games.push(game)}
    }
    batches.push(batch)
  }
  return batches
}

type Slot = "opening-win" | "first-loss" | "second-loss" | "high-information"
function severity(g: Game, p: Point): number {
  const rank=p.obs.includes("constraint-thenmiss")?0:p.obs.includes("threat-before-friendly-loss")?1:p.obs.includes("fallback-with-dice")?2:3
  return (g.outcome === "loss" ? 0 : g.outcome === "win" ? 4 : 8)+rank
}
function select(games: Game[], k: 2|3|4) {
  const slots:Slot[]=k===2?["first-loss","second-loss"]:k===3?["opening-win","first-loss","second-loss"]:["opening-win","first-loss","second-loss","high-information"]
  const picks: {slot:Slot;game:Game;reason:string}[]=[]
  const ranked=(s:Slot,g:Game):number[]=>{
    if(s==="opening-win") return [g.actions ? g.fallback/g.actions : 1,Math.abs(g.turns-7)]
    if(s==="high-information") return [-g.points.filter(p=>p.obs.some(t=>["friendly-loss","threat","fallback-with-dice"].includes(t))).length,-g.turns]
    return [-g.points.filter(p=>s==="first-loss"?p.round<=2 && p.obs.some(t=>["constraint-thenmiss","availability-thenmiss","preview-filtered-thenmiss","friendly-loss","fallback"].includes(t)):p.obs.some(t=>["threat","friendly-loss"].includes(t))).length]
  }
  const qualifies=(s:Slot,g:Game)=>s==="opening-win" ? g.outcome === "win" && g.setup : s==="high-information" ? g.turns >= 8 || g.points.some(p=>p.obs.some(t=>["friendly-loss","threat","fallback-with-dice"].includes(t))) : g.outcome==="loss"&&g.seat===(s==="first-loss"?0:1)
  const remaining=()=>games.filter(g=>!picks.some(p=>p.game.id===g.id)).sort((a,b)=>cmp(a.group,b.group)||cmp(a.id,b.id))
  for(const slot of slots) {
    const eligible=remaining().filter(g=>qualifies(slot,g)).sort((a,b)=>{const aa=ranked(slot,a),bb=ranked(slot,b);for(let i=0;i<aa.length;i++) if(aa[i]!==bb[i]) return aa[i]!-bb[i]!;return 0})
    if(eligible[0]) picks.push({slot,game:eligible[0],reason:"matched"})
  }
  for(const slot of slots.filter(s=>!picks.some(p=>p.slot===s))) {
    const pool=remaining(),loss=pool.find(g=>g.outcome==="loss"), varied=pool.find(g=>!picks.some(p=>p.game.opponent===g.opponent)||!picks.some(p=>p.game.opening===g.opening))
    const game=loss??varied??pool[0]
    if(game) picks.push({slot,game,reason:`no-eligible-${slot}:${loss?"unselected-loss":varied?"new-opponent-or-opening":"other-readable"}`})
  }
  return picks.sort((a,b)=>slots.indexOf(a.slot)-slots.indexOf(b.slot))
}

function ref(g: Game,p:Point,useConstraint=false):P1Ref {
  const key=useConstraint?p.constraint:p.matched
  const parsed=key?parseRuleKey(key):null
  return {evidenceId:`ev-${hash(g.id,p.seq,key)}`,gameId:g.id,gameRound:p.round,seq:p.seq,opponentKey:g.opponent,layer:parsed?.layer?.kind==="single"?`single:${parsed.layer.label}`:key?"general":"unknown",ruleKey:key,outcome:g.outcome,observations:useConstraint?p.obs.filter(t=>t!=="rule-hit"):p.obs.filter(t=>t!=="constraint-thenmiss"||key===p.constraint)}
}
function pointLine(r:P1Ref,p:Point) {
  return `${r.evidenceId} ${r.gameId} r${r.gameRound} seq=${r.seq} ${r.opponentKey} ${r.outcome} ${r.layer} ${r.ruleKey??"-"} ${p.method}/${p.action}${p.choiceId===null?"":`:${p.choiceId}`}${p.removed===null?"":` swapped=[${p.removed.join(",")}]`} dice=${p.dice??"?"}${p.obs.includes("fallback-with-dice")?` after-payment=${p.diceAfterPayment}`:""}${p.friendlyLossAfter!==null?` friendly-loss-after=${p.friendlyLossAfter}`:""} ${r.observations.join(",")}`
}
function rankedDiagnostics(games:Game[]) {
  return games.flatMap(g=>g.points.filter(p=>g.outcome==="loss"||g.outcome==="win").filter(p=>severity(g,p)%4<3).map(p=>({g,p}))).sort((a,b)=>severity(a.g,a.p)-severity(b.g,b.p)||cmp(a.g.group,b.g.group)||cmp(a.g.id,b.g.id)||a.p.seq-b.p.seq)
}
function renderWindow(g:Game) {
  const indices=new Set<number>(), points=g.points
  points.forEach((p,i)=>{if(p.round<=2) indices.add(i)})
  const pivots=[points.findIndex(p=>p.obs.includes("friendly-loss")),points.findIndex(p=>p.constraint),points.findIndex(p=>p.obs.includes("fallback-with-dice")),points.findIndex(p=>p.obs.includes("threat-before-friendly-loss"))].filter(i=>i>=0)
  for(const i of new Set(pivots)) for(let j=Math.max(0,i-5);j<=Math.min(points.length-1,i+5);j++) indices.add(j)
  // If no local turning point explains the loss (or the last pivot is not
  // near the end), include the last two rounds; never fill gaps with guesses.
  if(g.outcome==="loss" && !pivots.some(i=>points[i]!.round>=g.turns-1)) points.forEach((p,i)=>{if(p.round>=g.turns-1) indices.add(i)})
  const opening=points.filter(p=>p.round<=2)
  const final=opening.at(-1)
  const complete=opening[0]?.seq===0 && opening.every((p,i)=>p.seq===i) && ["switchHands","chooseActive"].every(m=>opening.some(p=>p.method===m && p.round<=1)) && [1,2].every(round=>opening.some(p=>p.round===round&&p.method==="action")) && final!==undefined && points.some(p=>p.round>2&&p.seq===final.seq+1)
  const lines=[`opening=${complete?"complete":"missing-or-unverified"}; missing/unusable records=${g.malformed}; pivot windows clipped at game bounds=${pivots.filter(i=>i<5||i+5>=points.length).length}`],refs:P1Ref[]=[]
  let prev=-1
  for(const i of [...indices].sort((a,b)=>a-b)) {
    const p=points[i]!
    if(p.seq>prev+1) lines.push(`[omitted or missing seq ${prev+1}..${p.seq-1}]`)
    const r=ref(g,p);lines.push(pointLine(r,p)); refs.push(r)
    if (p.constraint && p.constraint !== p.matched) {
      const miss=ref(g,p,true)
      lines[lines.length-1] += ` | ${miss.evidenceId} ${miss.layer} ${miss.ruleKey} constraint-thenmiss`
      refs.push(miss)
    }
    prev=p.seq
  }
  if(prev<points.at(-1)!.seq) lines.push(`[window ends; ${points.at(-1)!.seq-prev} later sequence positions not shown]`)
  return {lines,refs}
}

export async function buildCoherent(groups:readonly Group[], side:0|1, {k,scope}:Options) {
  if (![2,3,4].includes(k)||!["across_groups","per_group"].includes(scope)) fail("invalid selection parameters")
  const batches=await load(groups,side),games=batches.flatMap(b=>b.games)
  const sets=scope==="per_group"?batches.map(b=>({key:b.group,gs:b.games})):[{key:"all-groups",gs:games}]
  const refs=new Map<string,P1Ref>(),selected:Game[]=[]
  const lines=[`# Coherent own-side evidence: scope=${scope}, K=${k}; readable unique games=${games.length}, missing/unreadable=${batches.reduce((s,b)=>s+b.missing,0)}. Sequence order is not causal evidence.`]
  for(const {key,gs} of sets) {
    const picks=select(gs,k)
    lines.push(`${key}: selected=${picks.length}/${k}${picks.length<k?"; shortage: insufficient distinct readable games":""}`)
    for(const {slot,game:g,reason} of picks) {
      selected.push(g)
      lines.push(`slot=${slot} reason=${reason} source=${g.group} game=${g.id} seat=${g.seat} outcome=${g.outcome} rounds=${g.turns}`)
      const window=renderWindow(g);lines.push(...window.lines);for(const r of window.refs) refs.set(r.evidenceId,r)
    }
  }
  lines.push("# Diagnostic excerpts (loss: constraint, threat before friendly loss, fallback with >=3 dice; wins supplement)")
  const used=new Map<string,number>()
  for(const {g,p} of rankedDiagnostics(selected)) {
    const rank=severity(g,p), key=`${g.group}:${rank}`, gameKey=`${g.id}:${rank}`
    if((used.get(key)??0)>=8||(used.get(gameKey)??0)>=3)continue
    used.set(key,(used.get(key)??0)+1);used.set(gameKey,(used.get(gameKey)??0)+1)
    const r=ref(g,p,!!p.constraint);lines.push(pointLine(r,p));refs.set(r.evidenceId,r)
  }
  const locations:Record<string,P1Location>=Object.fromEntries(selected.map(g=>[g.id,g.location]))
  return {text:lines.join("\n"),refs:[...refs.values()],locations}
}

/** Standalone evidence IDs for attribution; does not select coherent windows. */
export async function buildReferenceCatalog(groups:readonly Group[],side:0|1) {
  const games=(await load(groups,side)).flatMap(b=>b.games).sort((a,b)=>cmp(a.id,b.id)), refs:P1Ref[]=[]
  const lines=["# Own-side reference catalog (sampled points, not continuous windows)"]
  for(const g of games) {
    const protect=g.points.find(p=>g.outcome==="win"&&p.matched&&p.obs.includes("opening-setup"))??g.points.find(p=>g.outcome==="win"&&p.method==="action"&&p.matched)
    const diagnostic=rankedDiagnostics([g])[0]?.p
    for(const [p,isConstraint] of [[protect,false],[diagnostic,!!diagnostic?.constraint],[!protect&&!diagnostic?g.points[0]:undefined,false]] as const) if(p) {
      const r=ref(g,p,isConstraint);if(!refs.some(x=>x.evidenceId===r.evidenceId)){refs.push(r);lines.push(pointLine(r,p))}
    }
  }
  const locations:Record<string,P1Location>=Object.fromEntries(games.map(g=>[g.id,g.location]))
  return {text:lines.join("\n"),refs,locations}
}
