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
import { beginReplayAccess } from "./replay-session.js"
import { constants } from "node:fs"
import { lstat, open, readdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { computePortfolioId } from "../portfolio.js"
import { assertCoherentDir, checkSource, describeGame, verifyExecutionFields } from "./reflect-coherent.js"
import { projectReplay, parseReplayPublicPoints, parseReplayCoreDefIds, parseReplaySetup, type ReplayPublicPoint, type ReplayStep, type ReplayTag } from "./replay-projection.js"

type Obj = Record<string,unknown>
type Side = 0|1
export type ReplayScope = "same_model"|"all_models"
interface Parent { generalId:string; singles:{label:string;opponentDeckCode:string;planId:string}[] }
interface GameGrant {gameDir:string;seed:number;planSide:Side;traceSha256:string|null;publicPoints?:ReplayPublicPoint[]}
export interface ReplayGrant {
  dir:string; authorModel:string; selfDeckIndex:number; opponentDeckIndex:number; opponentRound:number; side:Side
  ownDeckCode:string; opponentDeckCode:string; portfolioId:string; parent:Parent
  files:{plan:string;portfolio:string;summary:string;fingerprint:string}
  games:GameGrant[]
  setup?:{actionCase:"useSkill"|"playCard"|"switchActive";defId:number}[]
  coreDefIds?:number[]
}
export interface ReplayManifestV1 {
  version:"ReplayManifestV1"; experiment:string; gameVersion:"v4.0.0"; poolId:string; targetRound:number
  ownerModel:string; ownerDeckIndex:number; historyDir:string; groups:ReplayGrant[]
}
export interface ReplayRow {
  gameId:string; generation:number; authorModel:string; planId:string; selfDeckIndex:number; opponentDeckIndex:number; opponentRound:number
  planSide:Side; isFirstPlayer:boolean; outcome:"win"|"loss"|"draw"|"unknown"; rounds:number; entryCount:number
  actionCount:number; fallbackCount:number; thenMissCount:number; turningPointTags:ReplayTag[]; keySeqAnchors:Record<ReplayTag,number[]>; involvedDefIds:number[]
}
export interface ReplayIndex {
  readonly ownerModel:string;readonly ownerDeckIndex:number;readonly targetRound:number;readonly scope:ReplayScope
  rows:readonly ReplayRow[];jsonl:string;historyDir:string;experiment:string;ownerDeckCode:string;ownerPortfolioId:string
  assertCurrent(scope?:ReplayScope,search?:{opponentDeckIndex?:number}):Promise<void>
  verify(gameId:string,scope:ReplayScope):Promise<boolean>
  window(gameId:string,seqStart:number,seqEnd:number,scope:ReplayScope):Promise<ReplayStep[]>
}
interface Options { ownerModel:string;ownerDeckIndex:number;targetRound:number;scope:ReplayScope;ownDeckCode?:string;portfolioId?:string;runDirs:readonly string[];side:Side }
function insist(value:unknown,reason:string):asserts value { if(!value)throw Error(`replay index: ${reason}`) }
const object=(x:unknown):x is Obj=>typeof x==="object"&&x!==null&&!Array.isArray(x)
const int=(x:unknown,max=Number.MAX_SAFE_INTEGER):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x>=0&&x<=max
const id=(x:unknown):x is string=>typeof x==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(x)&&!x.includes("..")
const deck=(x:unknown):x is string=>typeof x==="string"&&/^[A-Za-z0-9+/=_-]{1,256}$/.test(x)
const hex=(x:unknown):x is string=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x)
const sha=(x:Buffer|string)=>createHash("sha256").update(x).digest("hex")
const eq=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b)
// Single-letter split tokens must be whole components (or numbered pool tags),
// not letters inside an ordinary path component such as a drive or model name.
const forbidden=/(?:^|[-_.])(?:plan[_-]?eval|oracle|heldout|holdout|[QCFH]\d*)(?:[-_.]|$)/i
function coordinate(base:string,path:string) {
  insist(typeof path==="string"&&path.length>0&&!path.startsWith("\\\\")&&!path.startsWith("//"),"invalid coordinate")
  const tail=isAbsolute(path)?path.slice(parse(path).root.length):path
  insist(tail.split(/[\\/]/).every(s=>/^[\p{L}\p{N}_. -]+$/u.test(s)&&s!==".."&&s!=="."&&!s.endsWith(".")&&!s.endsWith(" ")&&!/^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i.test(s)&&!forbidden.test(s)),"unsafe archive coordinate")
  return resolve(base,path)
}
async function bytes(file:string,expected?:string) {
  await assertCoherentDir(dirname(file))
  const pre=await lstat(file)
  insist(pre.isFile()&&!pre.isSymbolicLink()&&pre.size<=32*1024*1024,"unsafe input file")
  const f=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try {
    const post=await f.stat()
    insist(post.isFile()&&post.dev===pre.dev&&post.ino===pre.ino&&post.size===pre.size&&resolve(await realpath(file))===file,"input changed or redirected")
    const payload=await f.readFile()
    insist(payload.length===post.size&&(!expected||sha(payload)===expected),"file digest mismatch")
    return payload
  } finally {await f.close()}
}
async function pinned(file:string,expected:string):Promise<Obj> {
  insist(hex(expected),"invalid file digest");const x:unknown=JSON.parse((await bytes(file,expected)).toString("utf8"));insist(object(x),"invalid file object");return x
}
function validateGrant(g:ReplayGrant,target:number) {
  insist(object(g)&&id(g.authorModel)&&int(g.selfDeckIndex,10000)&&int(g.opponentDeckIndex,10000)&&int(g.opponentRound)&&g.opponentRound<target&&(g.side===0||g.side===1),"invalid group grant")
  insist(deck(g.ownDeckCode)&&deck(g.opponentDeckCode)&&id(g.portfolioId)&&object(g.parent)&&id(g.parent.generalId)&&Array.isArray(g.parent.singles)&&g.parent.singles.every(s=>object(s)&&id(s.label)&&deck(s.opponentDeckCode)&&id(s.planId)),"invalid granted parent")
  insist(new Set(g.parent.singles.map(s=>s.label)).size===g.parent.singles.length&&new Set(g.parent.singles.map(s=>s.opponentDeckCode)).size===g.parent.singles.length&&g.portfolioId===computePortfolioId(g.parent),"unbound parent portfolio")
  insist(object(g.files)&&[g.files.plan,g.files.portfolio,g.files.summary,g.files.fingerprint].every(hex),"missing role digest")
  insist(Array.isArray(g.games)&&g.games.length<=10000&&g.games.every(x=>object(x)&&typeof x.gameDir==="string"&&/^game-\d+(?:-\d+)?$/.test(x.gameDir)&&x.gameDir.length<=64&&int(x.seed,0xffffffff)&&(x.planSide===0||x.planSide===1)&&(x.traceSha256===null||hex(x.traceSha256))),"invalid game grant")
  insist(new Set(g.games.map(r=>r.gameDir)).size===g.games.length,"duplicate game directory")
  for(const x of g.games) if(x.publicPoints!==undefined) {
    insist(x.traceSha256!==null,"public witness lacks a readable pinned trace")
    const points=parseReplayPublicPoints(x.publicPoints)
    insist(points.every(p=>p.traceSha256===x.traceSha256&&p.side===x.planSide),"witness digest/role mismatch")
  }
  if(g.setup!==undefined)parseReplaySetup(g.setup)
  if(g.coreDefIds!==undefined)parseReplayCoreDefIds(g.coreDefIds)
}
function pool(x:unknown,m:ReplayManifestV1):asserts x is Obj {insist(object(x)&&x.pool==="evidence"&&x.poolId===m.poolId&&int(x.deriveVersion)&&typeof x.frozenAt==="string"&&x.frozenAt.length>0,"not current evidence pool")}
function samePool(x:unknown,p:Obj){return object(x)&&x.pool===p.pool&&x.poolId===p.poolId&&x.deriveVersion===p.deriveVersion&&x.frozenAt===p.frozenAt}
function rolePins(g:ReplayGrant):[string,string][] {
  return [[join(g.dir,`plan.side${g.side}.json`),g.files.plan],[join(g.dir,`portfolio.side${g.side}.json`),g.files.portfolio],
    [join(g.dir,g.side===0?"summary.json":"summary.side1.json"),g.files.summary],[join(g.dir,"evidence.fingerprint.json"),g.files.fingerprint]]
}
/** Filename hygiene only; inspect neither sibling groups nor unlisted game directories. */
async function hygiene(g:ReplayGrant,games:readonly GameGrant[]=g.games) {
  const check=async(d:string)=>{await assertCoherentDir(d);insist(!(await readdir(d)).some(n=>/^plan_eval.*\.json$/i.test(n)),"oracle artifact in selected directory")}
  await check(g.dir)
  for(const x of games) {
    try { await check(join(g.dir,x.gameDir)) } catch(e) { if(x.traceSha256===null&&(e as NodeJS.ErrnoException).code==="ENOENT")continue;throw e }
  }
}
async function metadata(g:ReplayGrant,m:ReplayManifestV1,games:readonly GameGrant[]=g.games) {
  await hygiene(g,games)
  const [plan,archive,summary,fp]=await Promise.all(rolePins(g).map(([path,hash])=>pinned(path,hash))) as [Obj,Obj,Obj,Obj]
  const d=g.dir
  insist(plan.version==="GamePlanV1"&&plan.planId===g.parent.generalId&&object(plan.context)&&plan.context.deckCode===g.ownDeckCode&&plan.context.gameVersion==="v4.0.0","wrong plan")
  insist(archive.portfolioId===g.portfolioId&&archive.version==="PlanPortfolioV1"&&summary.gameVersion==="v4.0.0"&&summary.schemaVersion===3&&fp.schemaVersion===3&&summary.opponentRound===g.opponentRound&&fp.opponentRound===g.opponentRound&&summary.opponentDeckIndex===g.opponentDeckIndex&&fp.opponentDeckIndex===g.opponentDeckIndex&&fp.portfolioId===g.portfolioId&&fp.generalPlanId===plan.planId,"group fingerprint mismatch")
  pool(summary.seedPool,m);insist(samePool(fp.seedPool,summary.seedPool),"fingerprint pool mismatch")
  const rows=summary.perGame, sources=fp.sources
  insist(Array.isArray(rows)&&rows.length===g.games.length&&summary.games===rows.length&&fp.totalGames===summary.games&&Array.isArray(sources)&&sources.every(s=>object(s)&&typeof s.relDir==="string"&&id(s.opponentModel)&&s.opponentRound===g.opponentRound),"grant does not bind complete group")
  const routed=g.parent.singles.find(s=>s.opponentDeckCode===g.opponentDeckCode), singleLabel=routed?.label??null
  const execution={layer:routed?"single" as const:"general" as const,planId:routed?.planId??g.parent.generalId}
  verifyExecutionFields(archive,g.parent,execution,singleLabel)
  const group:Parameters<typeof describeGame>[0]={dir:d,label:"authorized",plan:{planId:g.parent.generalId,context:{gameVersion:"v4.0.0",deckCode:g.ownDeckCode},phases:Array.isArray(plan.phases)?plan.phases.filter(x=>object(x)&&id(x.phaseId)).map(x=>({id:x.phaseId as string})):[]},summary,portfolioId:g.portfolioId,sourceAuthority:{model:g.authorModel,deckIndex:g.selfDeckIndex,targetRound:m.targetRound},ownDeckCode:g.ownDeckCode,opponentDeckCode:g.opponentDeckCode,singleLabel,expectedExecution:execution,resolvedParent:g.parent,verifiedSources:sources,knownOpponentDeckCodes:g.parent.singles.map(s=>s.opponentDeckCode)}
  const rowMap=new Map<string,Obj>()
  const grants=new Map(g.games.map(x=>[x.gameDir,x]))
  for(const row of rows) {
    insist(object(row)&&typeof row.gameDir==="string"&&object(row.source)&&samePool(row.seedPool,summary.seedPool),"row source/pool mismatch")
    const grant=grants.get(row.gameDir)
    insist(grant&&row.seed===grant.seed&&row.planSide===grant.planSide&&!rowMap.has(row.gameDir),"row not authorized")
    checkSource(group,row)
    const parts=(row.source.relDir as string).replaceAll("\\","/").split("/")
    insist(!parts.some(p=>forbidden.test(p))&&!forbidden.test(row.source.opponentModel as string),"excluded source coordinate")
    rowMap.set(row.gameDir,row)
  }
  return {group,rowMap}
}
type Metadata=Awaited<ReturnType<typeof metadata>>
async function traceBytes(g:ReplayGrant,x:GameGrant) {
  const sub=join(g.dir,x.gameDir),file=join(sub,g.side===0?"plan_trace.json":"plan_trace.side1.json")
  if(x.traceSha256===null) {
    try {await assertCoherentDir(sub);await lstat(file)} catch(e) {if((e as NodeJS.ErrnoException).code==="ENOENT")return null;throw e}
    throw Error("replay index: undeclared author trace")
  }
  return bytes(file,x.traceSha256)
}
async function projectGrant(g:ReplayGrant,x:GameGrant,m:ReplayManifestV1,meta:Metadata) {
  const row=meta.rowMap.get(x.gameDir)!,payload=await traceBytes(g,x)
  if(payload===null)return null
  const trace:unknown=JSON.parse(payload.toString("utf8"))
  insist(object(trace)&&object(trace.seedPool),"unproven trace seed pool")
  const source=row.source as Obj,game=describeGame(meta.group,"authorized",`deck:${g.opponentDeckIndex}`,row,trace,g.side,0)
  if(!game)return null
  const projection=projectReplay(trace,{outcome:game.outcome,planSide:x.planSide,setup:g.setup,coreDefIds:g.coreDefIds,traceSha256:x.traceSha256!,publicPoints:x.publicPoints===undefined?undefined:parseReplayPublicPoints(x.publicPoints)})
  if(!projection.steps.length)return null
  const gameId=`rg-${sha(JSON.stringify([m.experiment,m.gameVersion,g.authorModel,g.selfDeckIndex,g.portfolioId,g.opponentDeckIndex,g.opponentRound,(source.relDir as string).replaceAll("\\","/"),source.traceName,x.seed,x.planSide])).slice(0,32)}`
  // This engine always opens in seat zero; alternateFirstPlayer swaps the
  // plan's actual seat, not the engine's first-player index.
  insist(row.firstPlayer===undefined||row.firstPlayer===0,"first-player contradicts V4 initial seat")
  const result:ReplayRow={gameId,generation:m.targetRound-1,authorModel:g.authorModel,planId:g.parent.generalId,selfDeckIndex:g.selfDeckIndex,opponentDeckIndex:g.opponentDeckIndex,opponentRound:g.opponentRound,planSide:x.planSide,isFirstPlayer:x.planSide===0,outcome:game.outcome,rounds:game.turns,entryCount:projection.steps.length,actionCount:projection.actionPoints,fallbackCount:projection.fallbackCount,thenMissCount:projection.thenMissPointCount,turningPointTags:projection.tags,keySeqAnchors:projection.anchors,involvedDefIds:projection.involvedDefIds}
  return {result,steps:projection.steps}
}

/** Purely local, role-addressed manifest. No directory discovery or mutable
 * model-supplied filenames, scopes, seeds or coordinates. Access-time reads
 * verify the exact manifest and bytes again and project that same read. */
export async function loadReplayIndex(manifestPath:string,options:Options):Promise<ReplayIndex> {
  options=structuredClone(options) // caller mutations cannot broaden the authority after opening.
  insist((options.scope==="same_model"||options.scope==="all_models")&&id(options.ownerModel)&&int(options.ownerDeckIndex,10000)&&int(options.targetRound)&&options.targetRound>0&&(options.side===0||options.side===1),"invalid scope or identity")
  const end=beginReplayAccess("init",options.scope)
  try {return await buildReplayIndex(manifestPath,options)} finally {end()}
}
async function buildReplayIndex(manifestPath:string,options:Options):Promise<ReplayIndex> {
  const path=coordinate(process.cwd(),manifestPath), base=dirname(path)
  insist(/\.json$/.test(basename(path)),"manifest must be JSON")
  const initial=await bytes(path),digest=sha(initial),m=JSON.parse(initial.toString("utf8")) as ReplayManifestV1
  insist(object(m)&&m.version==="ReplayManifestV1"&&m.gameVersion==="v4.0.0"&&id(m.experiment)&&m.ownerModel===options.ownerModel&&m.ownerDeckIndex===options.ownerDeckIndex&&m.targetRound===options.targetRound&&m.poolId===`E${options.targetRound}`&&Array.isArray(m.groups)&&m.groups.length<=512,"manifest identity mismatch")
  const historyDir=coordinate(base,m.historyDir)
  const inside=(p:string,q:string)=>{const r=relative(p,q);return !r||(!isAbsolute(r)&&r!==".."&&!r.startsWith(`..${sep}`))}
  const runDirs=new Set(options.runDirs.map(d=>coordinate(process.cwd(),d)))
  insist(runDirs.size>0&&runDirs.size===options.runDirs.length,"missing or duplicate primary group")
  // Validate the whole manifest structure and the complete primary set before
  // reading any group content. Excluded author directories are never touched.
  const grants:ReplayGrant[]=[],own=new Set<string>(),all=new Set<string>()
  const deckById=new Map<number,string>(),idByDeck=new Map<string,number>()
  function bind(i:number,d:string){insist((!deckById.has(i)||deckById.get(i)===d)&&(!idByDeck.has(d)||idByDeck.get(d)===i),"inconsistent deck ordinal");deckById.set(i,d);idByDeck.set(d,i)}
  for(const grant of m.groups) {
    validateGrant(grant,m.targetRound);grant.dir=coordinate(base,grant.dir)
    insist(!inside(grant.dir,historyDir)&&!inside(historyDir,grant.dir)&&![...all].some(d=>inside(d,grant.dir)||inside(grant.dir,d)),"overlapping/duplicate grant");all.add(grant.dir)
    if(grant.authorModel===m.ownerModel) {
      insist(grant.selfDeckIndex===m.ownerDeckIndex&&grant.side===options.side&&runDirs.has(grant.dir),"foreign primary directory or role");own.add(grant.dir)
    } else if(options.scope==="same_model") continue
    insist(grant.selfDeckIndex===m.ownerDeckIndex,"cross-author grant outside own deck")
    bind(grant.selfDeckIndex,grant.ownDeckCode);bind(grant.opponentDeckIndex,grant.opponentDeckCode)
    grants.push(grant)
  }
  insist(own.size===runDirs.size,"primary run directories not completely authorized")
  await assertCoherentDir(historyDir)
  const primary=grants.filter(g=>g.authorModel===m.ownerModel),p=primary[0]!
  insist(primary.every(g=>g.ownDeckCode===p.ownDeckCode&&g.portfolioId===p.portfolioId)&&(!options.ownDeckCode||options.ownDeckCode===p.ownDeckCode)&&(!options.portfolioId||options.portfolioId===p.portfolioId),"primary parent mismatch")
  type Address={g:ReplayGrant;x:GameGrant;row:ReplayRow;projectionHash:string}
  const byId=new Map<string,Address>()
  async function initialize() {
    for(const g of grants) {
      const meta=await metadata(g,m)
      for(const x of g.games) {
        const data=await projectGrant(g,x,m,meta);if(!data)continue
        const row=data.result,old=byId.get(row.gameId),projectionHash=sha(JSON.stringify(data.steps))
        if(old) insist(eq(old.row,row)&&old.x.traceSha256===x.traceSha256&&old.projectionHash===projectionHash,"conflicting duplicate view")
        else byId.set(row.gameId,{g,x,row,projectionHash})
      }
    }
  }
  await initialize()
  async function assertCurrent(scope:ReplayScope=options.scope,search?:{opponentDeckIndex?:number}) {
    insist(scope==="same_model"||scope==="all_models"&&options.scope==="all_models","invalid revalidation scope")
    await bytes(path,digest)
    // All semantics were checked on these exact bytes during initialization.
    // Never repeat projection for an egress preflight; null pins must stay absent.
    for(const g of grants){
      if(scope==="same_model"&&g.authorModel!==m.ownerModel || search?.opponentDeckIndex!==undefined&&g.opponentDeckIndex!==search.opponentDeckIndex)continue
      // During search the immutable authorization/summary is checked even for
      // zero hits. Only selected results open a game directory or trace via verify.
      await hygiene(g,search?[]:g.games)
      for(const [file,h] of rolePins(g))await bytes(file,h)
      if(!search)for(const x of g.games)await traceBytes(g,x)
    }
  }
  const order=[...byId.values()].map(v=>v.row).sort((a,b)=>a.gameId<b.gameId?-1:a.gameId===b.gameId?0:1)
  const jsonl=order.map(r=>JSON.stringify(r)+"\n").join("")
  const fetchView=async(gameId:string,scope:ReplayScope)=>{
    const address=byId.get(gameId)
    insist(address&&(scope==="same_model"||scope==="all_models")&&!(scope==="all_models"&&options.scope!=="all_models")&&(scope!=="same_model"||address.g.authorModel===options.ownerModel),"view outside authorized scope")
    await bytes(path,digest)
    const meta=await metadata(address.g,m,[address.x]),view=await projectGrant(address.g,address.x,m,meta)
    insist(view&&eq(view.result,address.row),"view changed")
    return view
  }
  return {rows:structuredClone(order),jsonl,historyDir,experiment:m.experiment,ownerDeckCode:p.ownDeckCode,ownerPortfolioId:p.portfolioId,ownerModel:m.ownerModel,ownerDeckIndex:m.ownerDeckIndex,targetRound:m.targetRound,scope:options.scope,assertCurrent,
    async verify(gameId,scope){try{await fetchView(gameId,scope);return true}catch{return false}},
    async window(gameId,start,end,scope){insist(int(start)&&int(end)&&end>=start&&end-start<25,"invalid sequence window");const view=await fetchView(gameId,scope);return view.steps.filter(s=>s.seq>=start&&s.seq<=end).slice(0,25)} }
}
