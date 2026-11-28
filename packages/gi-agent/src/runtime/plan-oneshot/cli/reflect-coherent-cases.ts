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
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { buildCoherent, buildReferenceCatalog, readCoherentJson, verifyExecutionFields } from "./reflect-coherent.js"

const plan={planId:"aaaabbbbcccc",context:{gameVersion:"v4.0.0"}, phases:[]}
type Row={gameDir:string;winner:number|null;planSide:number;seed:number}
const scope="across_groups" as const
async function withTemp(f:(dir:string)=>Promise<void>) {
  const dir=await mkdtemp(join(tmpdir(),"reflect-coherent-"))
  try { await f(dir) } finally { await rm(dir,{recursive:true,force:true}) }
}
function group(dir:string,rows:Row[],n=0) {
  return {dir,plan,label:`vs-${n}-r1`,singleLabel:null,ownDeckCode:"self",knownOpponentDeckCodes:[],portfolioId:"portfolio",
    expectedExecution:{layer:"general" as const,planId:plan.planId},summary:{planId:plan.planId,gameVersion:"v4.0.0",perGame:rows,opponentDeckIndex:n,opponentRound:1}}
}
const hit={scope:"global",priority:5,layer:"general",reason:"PRIVATE_SENTINEL_DO_NOT_COPY"}
function makeEntries() {
  return Array.from({length:26},(_,seq)=>{
    const round=seq<2?0:Math.floor((seq-2)/3)+1
    const method=seq===0?"switchHands":seq===1?"chooseActive":seq===2?"rerollDice":"action"
    return {seq,round,method,matchedRule:hit,chosen:seq===3?{actionCase:"playCard",cardDefId:123}:seq===4?{actionCase:"useSkill",skillDefId:456}:{actionCase:"declareEnd"},
      thenMiss:[...(seq===15?["general:global:7","general:global:8"]:[])],thenMissAvailability:seq===15?["general:global:8"]:[],
      fallbackUsed:seq===14,threat:{lethal:seq===12},decisionView:{viewVersion:2,dice:["omni","omni","omni"],self:[1,2,3].map(i=>({defId:i,hp:i===1&&seq>=13?0:10})),opp:{hand:"PRIVATE_SENTINEL_DO_NOT_COPY"}},
      notes:["PRIVATE_SENTINEL_DO_NOT_COPY"],derivedSeeds:{private:"PRIVATE_SENTINEL_DO_NOT_COPY"}}
  })
}
async function trace(dir:string, row:Row, side:0|1=0, entries=makeEntries()) {
  await mkdir(join(dir,row.gameDir),{recursive:true})
  const other=row.seed===12 ? "opp-b" : "opp"
  await writeFile(join(dir,row.gameDir,side===0?"plan_trace.json":"plan_trace.side1.json"),JSON.stringify({version:"PlanTraceV1",gameVersion:"v4.0.0",planId:plan.planId,seed:row.seed,side:row.planSide,entries,
    portfolioId:"portfolio",routing:"general-only",executedLayer:"general",executedPlanId:plan.planId,deckCodes:row.planSide===0?["self",other]:[other,"self"]}))
}
const slots=(text:string)=>text.split("\n").filter(line=>line.startsWith("slot="))

export function registerReflectCoherentCases() {
  describe("reflect-improvement P1: coherent evidence",()=>{
    it("selects K across groups or per group, assigns each view once, and reports substitutions and shortages",async()=>withTemp(async root=>{
      const d=join(root,"a"),e=join(root,"b")
      const rows=[{gameDir:"game-1",winner:0,planSide:0,seed:1},{gameDir:"game-2",winner:1,planSide:0,seed:2},{gameDir:"game-3",winner:0,planSide:1,seed:2},{gameDir:"game-4",winner:null,planSide:1,seed:4}]
      for(const r of rows) await trace(d,r)
      const another={...rows[3]!,seed:12};await trace(e,another)
      const a=group(d,[...rows,rows[0]!]),b=group(e,[another],1)
      for(const k of [2,3,4] as const){
        const out=await buildCoherent([a,b],0,{k,scope});const ss=slots(out.text)
        expect(ss).toHaveLength(k);expect(ss.filter(l=>/slot=(first|second)-loss reason=matched/.test(l))).toHaveLength(2)
        if(k>=3) expect(ss[0]).toContain("slot=opening-win reason=matched")
        expect(new Set(ss.map(l=>l.match(/game=(\S+)/)![1])).size).toBe(k)
        const reordered=await buildCoherent([b,a,a],0,{k,scope})
        expect(reordered.text).toBe(out.text);expect(reordered.refs).toEqual(out.refs)
        expect(Object.keys(out.locations)).toHaveLength(k)
      }
      const per=await buildCoherent([a,b],0,{k:4,scope:"per_group"})
      expect(slots(per.text)).toHaveLength(5);expect(per.text).toContain("selected=1/4; shortage")
      const fallback=await buildCoherent([group(d,[rows[3]!])],0,{k:2,scope})
      expect(fallback.text).toContain("reason=no-eligible-first-loss:new-opponent-or-opening")
    }))
    it("merges complete opening, ±5 and terminal windows; ranks diagnostics; never prints raw archive data",async()=>withTemp(async dir=>{
      const row={gameDir:"game-1",winner:1,planSide:0,seed:1}
      await trace(dir,row,1)
      const g=group(dir,[row]); const out=await buildCoherent([g],1,{k:4,scope})
      const [window,diagnostics]=out.text.split("# Diagnostic excerpts")
      expect(window).toContain("opening=complete")
      expect(window).not.toContain(dir);expect(out.text).not.toContain("PRIVATE_SENTINEL")
      const actual=[...window!.matchAll(/ seq=(\d+) /g)].map(m=>Number(m[1]))
      for(let i=0;i<=7;i++)expect(actual).toContain(i)
      for(let i=7;i<=20;i++)expect(actual).toContain(i)
      expect(actual).toContain(25);expect(actual).toEqual([...new Set(actual)].sort((a,b)=>a-b))
      const diagLines=diagnostics!.split("\n").slice(1)
      expect(diagLines[0]).toContain("general:global:7");expect(diagLines[0]).not.toContain("rule-hit")
      expect(diagLines.findIndex(l=>l.includes("threat-before-friendly-loss"))).toBeGreaterThan(0)
      expect(diagLines.at(-1)).toContain("fallback-with-dice")
      expect(out.refs.filter(r=>r.seq===15).map(r=>r.ruleKey).sort()).toEqual(["general:global:5","general:global:7"])
      expect(out.refs.some(r=>r.ruleKey==="general:global:8")).toBe(false)
      for(const r of out.refs)expect(out.text).toContain(r.evidenceId)
      const catalog=await buildReferenceCatalog([g],1);expect(catalog.refs.length).toBeGreaterThan(0);expect(catalog.text).not.toContain("slot=")
      const incomplete=makeEntries().filter(x=>x.seq!==1);await trace(dir,row,1,incomplete)
      expect((await buildCoherent([g],1,{k:2,scope})).text).toContain("opening=missing-or-unverified")
    }))
    it("rejects wrong seats, escapes, group/game links and non-allowlisted files without following them",async()=>withTemp(async root=>{
      const d=join(root,"run"),row={gameDir:"game-1",winner:1,planSide:0,seed:3};await trace(d,row)
      const run=(rows:Row[])=>buildCoherent([group(d,rows)],0,{k:2,scope})
      await expect(run([{...row,planSide:1}])).rejects.toThrow("perspective mismatch")
      await expect(run([{...row,gameDir:"../secret"}])).rejects.toThrow("unsafe gameDir")
      await expect(readCoherentJson(d,"plan_eval.json")).rejects.toThrow("unexpected archive filename")
      expect((await run([{...row,gameDir:"game-2"}])).text).toContain("missing/unreadable=1")
      await symlink(join(d,"game-1"),join(d,"game-3"),"junction")
      await expect(run([{...row,gameDir:"game-3"}])).rejects.toThrow("unsafe game directory")
      await symlink(d,join(root,"alias"),"junction")
      await expect(buildCoherent([group(join(root,"alias"),[row])],0,{k:2,scope})).rejects.toThrow("unsafe archive directory")
    }))
    it("rejects swapped deck, portfolio, source or route identity; misses never authenticate a sibling single",async()=>withTemp(async d=>{
      const row={gameDir:"game-1",winner:1,planSide:0,seed:8,source:{relDir:"battles/X@r1__vs__Y@r1/world/0-vs-0",planId:plan.planId,traceName:"plan_trace.json",opponentRound:1,opponentModel:"Y"}}
      await trace(d,row)
      const path=join(d,row.gameDir,"plan_trace.json"),t=JSON.parse(await readFile(path,"utf8"))
      t.deckCodes=["self","opp"];t.portfolioId="portfolio";t.routing="single:A";t.executedLayer="single";t.executedPlanId="single-plan"
      t.entries[15].thenMiss=["single:0:global:9","single:A:global:8"];t.entries[15].thenMissAvailability=[]
      await writeFile(path,JSON.stringify(t))
      const base={...group(d,[row]),singleLabel:"A",portfolioId:"portfolio",ownDeckCode:"self",opponentDeckCode:"opp",verifiedSources:[row.source],sourceAuthority:{model:"X",deckIndex:0,targetRound:2},expectedExecution:{layer:"single" as const,planId:"single-plan"}}
      const run=(g:Parameters<typeof buildCoherent>[0][number])=>buildCoherent([g],0,{k:2,scope})
      const out=await run(base)
      expect(out.refs.some(r=>r.ruleKey==="single:A:global:8")).toBe(true)
      expect(out.refs.some(r=>r.ruleKey==="single:0:global:9")).toBe(false)
      const other=join(d,"other");await mkdir(join(other,row.gameDir),{recursive:true})
      await writeFile(join(other,row.gameDir,"plan_trace.json"),JSON.stringify(t))
      const raw={...row,source:undefined}
      const alias={...base,dir:other,verifiedSources:undefined,sourceAuthority:undefined,summary:{...base.summary,opponentDeckIndex:1,perGame:[raw]}}
      await expect(buildCoherent([base,alias],0,{k:2,scope})).rejects.toThrow("not one-to-one")
      await writeFile(join(other,row.gameDir,"plan_trace.json"),JSON.stringify({...t,deckCodes:["self","different"]}))
      await expect(buildReferenceCatalog([base,{...alias,opponentDeckCode:"different",summary:{...alias.summary,opponentDeckIndex:0}}],0)).rejects.toThrow("not one-to-one")
      await expect(run({...base,ownDeckCode:"opp"})).rejects.toThrow("deck identity")
      await expect(run({...base,portfolioId:"wrong"})).rejects.toThrow("portfolio mismatch")
      await expect(run({...base,verifiedSources:[]})).rejects.toThrow("not authorized")
      await expect(run({...base,singleLabel:null})).rejects.toThrow("route mismatch")
      await expect(run({...base,summary:{...base.summary,perGame:[{...row,source:{...row.source,planId:"wrong"}}]}})).rejects.toThrow("source identity")
      await writeFile(path,JSON.stringify({...t,seedPool:{pool:"heldout",poolId:"H"}}))
      await expect(run({...base,summary:{...base.summary,seedPool:{pool:"evidence",poolId:"E4"}}})).rejects.toThrow("trace seed pool")
      t.routing="general-only";await writeFile(path,JSON.stringify(t))
      await expect(run({...base,singleLabel:null,knownOpponentDeckCodes:["opp"]})).rejects.toThrow("requires a single")
    }))
    it("verifies declared execution before skipping unusable entries; authenticates historical fallback against the parent",async()=>withTemp(async dir=>{
      const row={gameDir:"game-1",winner:0,planSide:0,seed:1};await trace(dir,row)
      const path=join(dir,row.gameDir,"plan_trace.json"),original=JSON.parse(await readFile(path,"utf8"))
      const resolvedParent={generalId:plan.planId,singles:[{label:"A",planId:"singleA",opponentDeckCode:"opp"},{label:"B",planId:"singleB",opponentDeckCode:"other"}]}
      const expectedExecution={layer:"single" as const,planId:"singleA"}
      const g={...group(dir,[row]),expectedExecution,resolvedParent,opponentDeckCode:"opp",singleLabel:"A"},r={generalId:plan.planId,singles:{A:{planId:"singleA",opponentDeckCode:"opp"},B:{planId:"singleB",opponentDeckCode:"other"}}}
      const archive={routing:"single:A",resolved:r},check=(sidecar:unknown)=>verifyExecutionFields(sidecar,resolvedParent,expectedExecution,"A")
      expect(()=>check(archive)).not.toThrow();expect(()=>check({routing:"single:A"})).not.toThrow()
      for(const partial of [null,{}, {generalId:plan.planId}, {...r,singles:{A:r.singles.A}}, {...r,singles:{...r.singles,B:{...r.singles.B,planId:"wrong"}}}]) expect(()=>check({...archive,resolved:partial})).toThrow("resolved")
      expect(()=>check({...archive,planId:"singleA"})).toThrow("general plan")
      delete original.executedLayer;delete original.executedPlanId
      const traceBase={...original,routing:"single:A"}
      await writeFile(path,JSON.stringify(traceBase))
      await expect(buildReferenceCatalog([g],0)).rejects.toThrow("raw historical trace lacks verified sidecar resolution")
      await expect(buildCoherent([g],0,{scope,k:2})).rejects.toThrow("raw historical trace lacks verified sidecar resolution")
      for(const changes of [{},{executedLayer:"single",executedPlanId:"singleA"}]) {
        await writeFile(path,JSON.stringify({...traceBase,...changes}))
        const groupWithProof={...g,historicalResolutionVerified:!("executedLayer" in changes)}
        expect((await buildReferenceCatalog([groupWithProof],0)).refs).not.toHaveLength(0)
        expect((await buildCoherent([groupWithProof],0,{scope,k:2})).refs).not.toHaveLength(0)
      }
      for(const changes of [{executedLayer:"general",executedPlanId:plan.planId},{executedLayer:"single",executedPlanId:"singleB"},{executedPlanId:"singleA"},{executedLayer:"single"},{executedLayer:null,executedPlanId:null},{resolved:null}]) {
        await writeFile(path,JSON.stringify({...traceBase,entries:null,...changes}))
        await expect(buildReferenceCatalog([g],0)).rejects.toThrow(/executed|resolved/)
        await expect(buildCoherent([g],0,{scope,k:2})).rejects.toThrow(/executed|resolved/)
      }
    }))
    it.each([false,true])("authenticates both source coordinates independently of row and fingerprint (reverse=%s)",async reverse=>withTemp(async dir=>{
      const row={gameDir:"game-1",winner:0,planSide:0,seed:1};await trace(dir,row)
      const authority={model:"owner",targetRound:4,deckIndex:8}
      function fixture(own:string,round:number,index:number,oppRound=2) {
        const pair=reverse?`peer@r${oppRound}__vs__${own}@r${round}`:`${own}@r${round}__vs__peer@r${oppRound}`
        const source={relDir:`battles/${pair}/world/${reverse?`2-vs-${index}`:`${index}-vs-2`}`,planId:plan.planId,traceName:reverse?"plan_trace.side1.json":"plan_trace.json",opponentRound:oppRound,opponentModel:"peer"}
        const root=group(dir,[row],2)
        return {...root,summary:{...root.summary,opponentRound:oppRound,perGame:[{...row,source}]},sourceAuthority:authority,verifiedSources:[source]}
      }
      const valid=fixture("owner",3,8)
      // With externally authorized provenance historical rows do not also need
      // a modern raw-batch sidecar attestation.
      const path=join(dir,row.gameDir,"plan_trace.json"),historical=JSON.parse(await readFile(path,"utf8"))
      delete historical.executedLayer;delete historical.executedPlanId;await writeFile(path,JSON.stringify(historical))
      expect((await buildReferenceCatalog([valid],0)).refs.length).toBeGreaterThan(0)
      for(const forged of [fixture("owner",9,8),fixture("owner",2,8),fixture("other",3,8),fixture("owner",3,7),fixture("owner",3,8,4)]) {
        await expect(buildReferenceCatalog([forged],0)).rejects.toThrow("owner or generation mismatch")
        await expect(buildCoherent([forged],0,{k:2,scope})).rejects.toThrow("owner or generation mismatch")
      }
      await expect(buildReferenceCatalog([{...valid,sourceAuthority:undefined}],0)).rejects.toThrow("source authority required")
      await expect(buildReferenceCatalog([{...valid,verifiedSources:undefined}],0)).rejects.toThrow("source authority required")
    }))
    it("selects frozen E4 (4 and 16 games) from hash-checked staged regular files",async()=>withTemp(async root=>{
      const pkg=fileURLToPath(new URL("../../../../",import.meta.url)),repo=resolve(pkg,"../..")
      const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex")
      const meta=await readFile(join(pkg,"output/reflect-improvement-20261125/baseline/manifest.inputs.json"))
      expect(sha(meta)).toBe("f435e51ec2f6deaebb7356e2886249a2e0ae7160cf0c6aaa76a5898b2b0faa9b")
      const manifest=JSON.parse(meta.toString()) as { files:{path:string;sha256:string}[];evidenceRoot:string;groups:{name:string;files:{path:string;sha256:string}[];games:{gameDir:string;sha256:string}[]}[] }
      const arc=join(pkg,"output/tournament-v40-flash-r4-20261105")
      const parentTree=async(name:string)=>{const f=manifest.files.find(x=>basename(x.path)===name)!;const bytes=await readFile(join(repo,f.path));expect(sha(bytes)).toBe(f.sha256);return JSON.parse(bytes.toString())}
      const parentManifest=await parentTree("portfolio.r3.json"), general=await parentTree("general.r3.json")
      const resolvedParent={generalId:general.planId as string,singles:await Promise.all((parentManifest.singles as {label:string;planRef:string;opponentDeckCode:string}[]).map(async s=>({label:s.label,opponentDeckCode:s.opponentDeckCode,planId:(await parentTree(basename(s.planRef))).planId as string})))}
      const expectedExecution={layer:"single" as const,planId:resolvedParent.singles.find(s=>s.label==="0")!.planId}
      const sourceAuthority={model:"deepseek-flash",deckIndex:0,targetRound:4}
      const gs=[]
      for (const name of ["vs-0-r2","vs-0-r3"]) {
        const info=manifest.groups.find(g=>g.name===name)!, d=join(root,name),src=join(repo,manifest.evidenceRoot,name)
        await mkdir(d)
        async function checked(name:string) {const i=info.files.find(i=>basename(i.path)===name)!;const p=join(repo,i.path), bytes=await readFile(p);expect(sha(bytes)).toBe(i.sha256);return JSON.parse(bytes.toString())}
        const summary=await checked("summary.json"),plan=await checked("plan.side0.json"),fp=await checked("evidence.fingerprint.json")
        expect(fp.seedPool?.poolId).toBe("E4");expect(summary.seedPool?.poolId).toBe("E4")
        for(const file of info.games){
          const row=summary.perGame.find((r:Row)=>r.gameDir===file.gameDir),p=join(src,file.gameDir,"plan_trace.json"),target=await realpath(p)
          expect(fp.sources.some((s:{relDir:string})=>s.relDir===row.source.relDir)).toBe(true)
          if(resolve(target)!==resolve(p)) {
            expect(resolve(dirname(dirname(target)))).toBe(resolve(arc,row.source.relDir.replaceAll("\\","/")))
            expect(basename(target)).toBe(row.source.traceName);expect(basename(dirname(target))).toMatch(/^game-\d+$/)
          }
          const bytes=await readFile(target);expect(sha(bytes)).toBe(file.sha256)
          await mkdir(join(d,file.gameDir));await writeFile(join(d,file.gameDir,"plan_trace.json"),bytes,{flag:"wx"})
        }
        const sidecar=await checked("portfolio.side0.json")
        expect(sidecar.routing).toBe("single:0")
        verifyExecutionFields(sidecar,resolvedParent,expectedExecution,"0")
        gs.push({dir:d,label:name,plan,summary,sourceAuthority,resolvedParent,expectedExecution,portfolioId:fp.portfolioId,ownDeckCode:plan.context.deckCode,opponentDeckCode:plan.context.deckCode,singleLabel:"0",verifiedSources:fp.sources})
      }
      const one=await buildCoherent(gs.slice(0,1),0,{scope,k:4}),both=await buildCoherent(gs,0,{scope,k:4})
      expect(one.text).toContain("readable unique games=4");expect(both.text).toContain("readable unique games=16")
      expect(slots(one.text)).toHaveLength(4);expect(slots(both.text)).toHaveLength(4)
      expect(slots(both.text).filter(l=>l.includes("reason=matched"))).toHaveLength(4)
      expect(both.refs.every(r=>both.text.includes(r.evidenceId))).toBe(true)
    }))
  })
}
