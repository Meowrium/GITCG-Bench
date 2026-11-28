// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, mkdtemp, open, realpath, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import { computePortfolioId, loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import { assertCoherentDir, verifyExecutionFields } from "../../src/runtime/plan-oneshot/cli/reflect-coherent.js"
import { evidenceBatchCoordinateOf, type EvidenceGroupResult } from "./tournament-evidence.js"
import { parseCellDir, parsePairDir } from "./tournament-config.js"
import type { ReplayGrant as Grant, ReplayManifestV1 } from "../../src/runtime/plan-oneshot/cli/replay-index.js"

type Parent = Grant["parent"]
interface Input {outRoot:string;model:string;envLabel:string;deckIndex:number;deckCodes:readonly string[];round:number;parentPath:string;
  pool:{poolId:string;pool:"evidence";deriveVersion:number;frozenAt:string};seeds:readonly number[];groups:readonly EvidenceGroupResult[];allowedBatchDirs:ReadonlySet<string>;
  supplement?:string;historyBase?:string}
function check(ok:unknown, msg:string):asserts ok {if (!ok) throw new Error(`replay authority: ${msg}`)}
function record(v:unknown):Record<string,unknown> {check(v && typeof v==="object" && !Array.isArray(v),"invalid record");return v as Record<string,unknown>}
function arr(v:unknown):unknown[] {check(Array.isArray(v),"missing row list");return v}
const safePart = (x:unknown):x is string => typeof x==="string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(x)
const excluded = /(?:^|[-_.])(?:plan[_-]?eval|oracle|heldout|holdout|(?:Q|C|F|H)\d*)(?:[-_.]|$)/i
function operatorPath(path:string) {
  check(typeof path==="string"&&path.length>0&&!/^(?:\\\\|\/\/)/.test(path),"invalid operator coordinate")
  const tail=isAbsolute(path)?path.slice(parse(path).root.length):path
  check(tail.split(/[\\/]/).every(s=>/^[\p{L}\p{N}_. -]+$/u.test(s)&&s!==".."&&s!=="."&&!s.endsWith(".")&&!s.endsWith(" ")&&!/^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i.test(s)&&!excluded.test(s)),"unsafe or excluded operator coordinate")
}
const gameName = (x:unknown):x is string => typeof x==="string" && /^game-\d+(?:-\d+)?$/.test(x) && x.length<=64
const inside = (base:string,p:string) => !isAbsolute(relative(base,p)) && !(relative(base,p).split(/[\\/]/).includes(".."))

// Do not enumerate the archive, follow an alias, or hash a replacement opened after lstat.
async function bytes(file:string) {
  await assertCoherentDir(dirname(file))
  const s=await lstat(file)
  check(s.isFile() && !s.isSymbolicLink() && s.nlink===1 && s.size<=16*1024*1024,"unsafe input file")
  const h=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try {
    const t=await h.stat()
    check(t.dev===s.dev && t.ino===s.ino && t.size===s.size && t.nlink===1 && resolve(await realpath(file))===resolve(file),"file replaced")
    const b=await h.readFile(), end=await h.stat()
    check(end.size===s.size && b.length===s.size && end.mtimeMs===s.mtimeMs,"file changed during read")
    return {sha:createHash("sha256").update(b).digest("hex"), data:record(JSON.parse(b.toString("utf8")))}
  } finally {await h.close()}
}
async function ensureDir(p:string) {
  const parent=dirname(p)
  if (parent!==p) {await ensureDir(parent);try {await mkdir(p)} catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST") throw e}}
  await assertCoherentDir(p)
}
async function trace(dir:string,game:string,side:0|1) {
  try{return await bytes(join(dir,game,side===0?"plan_trace.json":"plan_trace.side1.json"))}
  catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT") return null;throw e}
}
async function archives(dir:string,side:0|1) {
  const [plan,portfolio,summary,fingerprint]=await Promise.all([`plan.side${side}.json`,`portfolio.side${side}.json`,side===0?"summary.json":"summary.side1.json","evidence.fingerprint.json"].map(n=>bytes(join(dir,n))))
  return {plan:plan.data,archive:portfolio.data,summary:summary.data,fp:fingerprint.data,files:{plan:plan.sha,portfolio:portfolio.sha,summary:summary.sha,fingerprint:fingerprint.sha}}
}
export async function issueReplayManifest(i:Input):Promise<string> {
  const base=resolve(i.outRoot),experiment=basename(base),own=i.deckCodes[i.deckIndex],pool=i.pool
  check(safePart(experiment)&&safePart(i.model)&&safePart(i.envLabel)&&own&&Number.isSafeInteger(i.deckIndex)&&i.deckIndex>=0,"invalid unit")
  check(pool.pool==="evidence"&&pool.poolId===`E${i.round}`&&Number.isSafeInteger(i.round)&&i.round>0,"not the scheduled E pool")
  const sourcePool={...pool,pool:"rating",poolId:`V${i.round-1}`}
  const seeds=new Set(i.seeds)
  check(seeds.size>0&&seeds.size===i.seeds.length&&i.seeds.every(s=>Number.isSafeInteger(s)&&s>=0),"invalid E seed list")
  const {portfolio:p}=await loadPortfolioWithValidation(i.parentPath)
  check(p.general.context.deckCode===own && p.general.context.gameVersion==="v4.0.0"&&computePlanId(p.general)===p.generalId&&p.singles.every(s=>computePlanId(s.plan)===s.planId),"parent content mismatch")
  const parent:Parent={generalId:p.generalId,singles:p.singles.map(({label,planId,opponentDeckCode})=>({label,planId,opponentDeckCode}))}
  const groups:Grant[]=[], dirs=new Set<string>()
  const selectedRoot=join(base,"reflect-public-evidence",i.model,i.envLabel,String(i.deckIndex),`r${i.round}`)
  for(const g of i.groups){
    const dir=resolve(g.dir),opp=i.deckCodes[g.opponentDeckIndex]
    check(!dirs.has(dir)&&inside(selectedRoot,dir)&&dirname(dirname(dir))===selectedRoot&&/^view-[a-zA-Z0-9]+$/.test(basename(dirname(dir)))&&basename(dir)===`vs-${g.opponentDeckIndex}-r${g.opponentRound}`,"unexpected selected group")
    check(opp&&Number.isSafeInteger(g.opponentRound)&&g.opponentRound>=0&&g.opponentRound<i.round,"unexpected opponent")
    dirs.add(dir)
    const {files,archive,plan,summary,fp}=await archives(dir,0), rows=arr(summary.perGame)
    check(fp.portfolioId===p.portfolioId&&fp.generalPlanId===p.generalId&&archive.portfolioId===p.portfolioId&&isDeepStrictEqual(plan,p.general),"wrong parent archive")
    const routed=parent.singles.find(s=>s.opponentDeckCode===opp)
    verifyExecutionFields(archive,parent,{layer:routed?"single":"general",planId:routed?.planId??p.generalId},routed?.label??null)
    check(summary.gameVersion==="v4.0.0"&&isDeepStrictEqual(summary.seedPool,pool)&&isDeepStrictEqual(fp.seedPool,pool)&&summary.games===rows.length&&fp.totalGames===rows.length&&g.gameCount===rows.length,"group E envelope mismatch")
    check([summary,fp].every(x=>x.opponentDeckIndex===g.opponentDeckIndex&&x.opponentRound===g.opponentRound),"opponent coordinate mismatch")
    const sources=new Map<string,{remaining:number;traceName:string;opponentModel:string;dir:string;planId:unknown;rows:Record<string,unknown>[]}>()
    for(const item of arr(fp.sources)){
      const s=record(item),rel=s.relDir
      check(typeof rel==="string"&&!isAbsolute(rel)&&!rel.split(/[\\/]/).includes("..")&&!sources.has(rel)&&i.allowedBatchDirs.has(resolve(base,rel)),"non-completed or unscheduled batch source")
      const [battles,pairName,env,cellName,...tail]=rel.split(/[\\/]/),pair=parsePairDir(pairName),cell=parseCellDir(cellName)
      check(!tail.length&&battles==="battles"&&env===i.envLabel&&pair&&cell,"invalid source coordinate")
      const c=evidenceBatchCoordinateOf({...pair,...cell,model:i.model,ownRound:i.round-1,holdIndex:i.deckIndex})
      check(c&&c.opponentDeckIndex===g.opponentDeckIndex&&c.opponentRound===g.opponentRound&&s.opponentModel===c.opponentModel&&s.opponentRound===c.opponentRound,"source owner/round/seat mismatch")
      check(typeof s.games==="number"&&Number.isSafeInteger(s.games)&&s.games>0,"invalid source count")
      const sourceDir=resolve(base,rel)
      const raw=(await bytes(join(sourceDir,c.xSide==="plan_trace.json"?"summary.json":"summary.side1.json"))).data
      check(raw.gameVersion==="v4.0.0"&&typeof raw.planId==="string"&&[p.generalId,routed?.planId].includes(raw.planId)&&raw.games===s.games,"completed batch plan/count mismatch")
      check(isDeepStrictEqual(raw.seedPool,sourcePool),"source is not the previous completed rating pool")
      const originals=arr(raw.perGame).map(record)
      check(originals.length===s.games&&originals.every(x=>gameName(x.gameDir)&&isDeepStrictEqual(x.seedPool,sourcePool)&&seeds.has(x.seed as number)&&(x.planSide===0||x.planSide===1)),"non-E or invalid completed batch row")
      sources.set(rel,{remaining:s.games,traceName:c.xSide,opponentModel:c.opponentModel,dir:sourceDir,planId:raw.planId,rows:originals})
    }
    const names=new Set<string>(),gameKeys=new Set<string>(),games:Grant["games"]=[]
    for(const item of rows){
      const row=record(item),src=record(row.source),name=row.gameDir,seat=row.planSide,seed=row.seed
      check(gameName(name)&&!names.has(name)&&(seat===0||seat===1)&&typeof seed==="number"&&seeds.has(seed)&&isDeepStrictEqual(row.seedPool,pool),"duplicate or unauthorized E row")
      const source=typeof src.relDir==="string"?sources.get(src.relDir):undefined, gameKey=JSON.stringify([src.relDir,seed,seat])
      check(source && !gameKeys.has(gameKey)&&src.traceName===source.traceName&&src.opponentRound===g.opponentRound&&src.opponentModel===source.opponentModel&&[p.generalId,routed?.planId].includes(src.planId as string),"unapproved row source or plan")
      source.remaining--; gameKeys.add(gameKey); names.add(name)
      const originals=source.rows.filter(x=>x.seed===seed&&x.planSide===seat)
      check(originals.length===1&&src.planId===source.planId,"row differs from completed game")
      const original=originals[0]!,{source:_source,...rowFields}=row
      check(isDeepStrictEqual(rowFields,{...original,gameDir:name,seedPool:pool}),"merged game row differs from completed game")
      const t=await trace(dir,name,0),originalTrace=await trace(source.dir,original.gameDir as string,source.traceName==="plan_trace.json"?0:1)
      if (originalTrace && t) {
        // The evidence collector only normalizes legacy reverse-role deck ordering; never trust a newly substituted trace.
        const a=originalTrace.data,codes=a.deckCodes
        const reversed=source.traceName==="plan_trace.side1.json"&&seat===0&&Array.isArray(codes)&&codes[0]===opp&&codes[1]===own
        check(isDeepStrictEqual(t.data,reversed?{...a,deckCodes:[own,opp]}:a),"trace content differs from completed game")
      } else check(!originalTrace&&!t,"trace availability differs from completed game")
      if(t) { const a=t.data,codes=a.deckCodes; check(isDeepStrictEqual(a.seedPool,sourcePool)&&a.seed===seed&&a.side===seat&&a.gameVersion==="v4.0.0"&&a.portfolioId===p.portfolioId&&a.planId===src.planId&&Array.isArray(codes)&&codes[seat]===own&&codes[1-seat]===opp,"trace role/seed/parent mismatch") }
      games.push({gameDir:name,seed,planSide:seat,traceSha256:t?.sha??null})
    }
    check([...sources.values()].every(s=>s.remaining===0),"incomplete source batch")
    groups.push({dir,authorModel:i.model,selfDeckIndex:i.deckIndex,opponentDeckIndex:g.opponentDeckIndex,opponentRound:g.opponentRound,side:0,ownDeckCode:own,opponentDeckCode:opp,portfolioId:p.portfolioId,parent,files,games})
  }
  check(groups.length>0,"no selected groups")
  if(i.supplement){
    operatorPath(i.supplement)
    const supplement=resolve(i.supplement),m=(await bytes(supplement)).data
    check(m.version==="ReplayManifestV1"&&m.experiment===experiment&&m.targetRound===i.round&&m.poolId===pool.poolId&&m.gameVersion==="v4.0.0"&&m.ownerModel===i.model&&m.ownerDeckIndex===i.deckIndex,"foreign supplement envelope")
    const extra=arr(m.groups); check(extra.length>0,"all_models requires explicit external grants")
    for(const val of extra){
      const grant=record(val) as unknown as Grant
      check(safePart(grant.authorModel)&&grant.authorModel!==i.model&&grant.ownDeckCode===own&&grant.selfDeckIndex===i.deckIndex&&(grant.side===0||grant.side===1)&&grant.opponentRound>=0&&grant.opponentRound<i.round,"foreign grant owner/side mismatch")
      check(typeof grant.dir==="string"&&grant.dir.length>0&&!grant.dir.split(/[\\/]/).includes(".."),"unsafe foreign grant path")
      operatorPath(grant.dir)
      const dir=resolve(dirname(supplement),grant.dir);check(![...dirs].some(d=>inside(d,dir)||inside(dir,d)),"overlapping foreign grant");dirs.add(dir)
      const {files,summary,fp,archive,plan}=await archives(dir,grant.side)
      check(grant.parent&&Array.isArray(grant.parent.singles)&&computePortfolioId(grant.parent)===grant.portfolioId&&archive.portfolioId===grant.portfolioId&&fp.portfolioId===grant.portfolioId&&fp.generalPlanId===grant.parent.generalId&&plan.planId===grant.parent.generalId&&record(plan.context).deckCode===own&&record(plan.context).gameVersion==="v4.0.0","foreign parent mismatch")
      check(summary.gameVersion==="v4.0.0"&&[summary,fp].every(x=>x.opponentRound===grant.opponentRound&&x.opponentDeckIndex===grant.opponentDeckIndex)&&i.deckCodes[grant.opponentDeckIndex]===grant.opponentDeckCode,"foreign coordinates mismatch")
      check(isDeepStrictEqual(files,grant.files)&&isDeepStrictEqual(summary.seedPool,pool)&&isDeepStrictEqual(fp.seedPool,pool),"foreign group E hash mismatch")
      const rows=arr(summary.perGame).map(record),games=arr(grant.games).map(record),declared=new Set<string>()
      check(rows.length===games.length&&rows.length===summary.games&&fp.totalGames===rows.length,"incomplete external row grant")
      for (const g of games){
        check(gameName(g.gameDir)&&!declared.has(g.gameDir)&&typeof g.seed==="number"&&seeds.has(g.seed)&&(g.planSide===0||g.planSide===1),"foreign row not authorized")
        declared.add(g.gameDir)
        check(rows.filter(r=>r.gameDir===g.gameDir&&r.seed===g.seed&&r.planSide===g.planSide&&isDeepStrictEqual(r.seedPool,pool)).length===1,"foreign row not in E summary")
        const t=await trace(dir,g.gameDir,grant.side);check((t?.sha??null)===g.traceSha256,"foreign trace hash mismatch")
      }
      groups.push({...grant,dir})
    }
  }
  const historyDir=join(resolve(i.historyBase??join(base,"replay-history")),i.model,i.envLabel,String(i.deckIndex))
  const manifests=join(base,"replay-authority",i.model,i.envLabel,String(i.deckIndex),`r${i.round}`)
  operatorPath(historyDir)
  check(![...dirs].some(d=>inside(d,historyDir)||inside(historyDir,d)),"history overlaps a grant")
  await ensureDir(historyDir);await ensureDir(manifests)
  const destination=join(await mkdtemp(join(manifests,"grant-")),"manifest.json")
  await writeFile(destination,JSON.stringify({version:"ReplayManifestV1",experiment,gameVersion:"v4.0.0",poolId:pool.poolId,targetRound:i.round,ownerModel:i.model,ownerDeckIndex:i.deckIndex,historyDir,groups} satisfies ReplayManifestV1),{flag:"wx"})
  return destination
}
