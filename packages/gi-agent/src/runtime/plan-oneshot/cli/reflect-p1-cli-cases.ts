// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

// Registered by the P1 suite. All CLI children use a disposable synthetic archive,
// scrubbed environment and an in-process fetch substitute. No server or game runner.
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { computePortfolioId, loadPortfolioWithValidation } from "../portfolio.js"
import { computePlanId } from "../validate.js"

const pkg = fileURLToPath(new URL("../../../../", import.meta.url))
const ownDeck = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const oppDeck = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
const secret = "UNAUTHORIZED_ARCHIVE_VALUE_74651"
const put = (path: string, data: unknown) => writeFile(path, JSON.stringify(data))
const get = async (path: string) => JSON.parse(await readFile(path, "utf8"))

function makePlan(single: boolean): GamePlanV1 {
  const plan: GamePlanV1 = {
    version: "GamePlanV1", planId: "", parentPlanId: null, createdAt: "2026-01-01T00:00:00Z", author: "manual",
    context: { gameVersion: "v4.0.0", deckCode: ownDeck, opponent: single ? { kind: "known_deck", deckCode: oppDeck } : { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["PLAN_PROSE_153"] },
    opening: { chooseActive: [], mulligan: [], reroll: [] }, phases: [],
    rules: [{ priority: single ? 10 : 50, when: [{ field: "round", op: ">=", value: single ? 2 : 1 }], then: { action_case: "useSkill" }, reason: "PLAN_PROSE_153" }],
    fallback: { policy: "conservative" },
  }
  if (single) plan.rules!.unshift({priority: 5, when: [{field:'round',op:'==',value:1}], then:{action_case:'useSkill'}, reason:'PLAN_PROSE_153'})
  plan.planId = computePlanId(plan)
  return plan
}

async function fixture(root: string, shadow = false, conditionShape: 'base'|'dice'|'private' = 'base') {
  const general = makePlan(false), single = makePlan(true)
  if (conditionShape !== 'base') {
    const when=single.rules!.find(r=>r.priority===10)!.when!
    when.push({field:'dice.total',op:'>=',value:5})
    if(conditionShape==='private') when.push({field:'opp.estimate.remaining.food',op:'>=',value:2})
    single.planId=computePlanId(single)
  }
  const source = join(root, "input"), group = join(root, "vs-1-r2")
  await Promise.all([mkdir(source), mkdir(group)])
  const manifest = { version: "PlanPortfolioV1", generalPlan: "general.json", singles: [{ label: "1", opponentDeckCode: oppDeck, planRef: "single.json" }] }
  const id = computePortfolioId({ generalId: general.planId, singles: [{ label: "1", opponentDeckCode: oppDeck, planId: single.planId }] })
  const manifestPath = join(source, "portfolio.r3.json")
  await put(manifestPath, manifest)
  await put(join(source, "general.json"), general)
  await put(join(source, "single.json"), single)
  await put(join(group, "plan.side0.json"), general)
  await put(join(group, "portfolio.side0.json"), { ...manifest, portfolioId: id, resolved: { generalId: general.planId, singles: { "1": { opponentDeckCode: oppDeck, planId: single.planId } } }, routing: "single:1" })
  const games = [{ gameDir: "game-01", seed: 51, planSide: 0, firstPlayer: 0, winner: 1 },
    { gameDir: "game-02", seed: 52, planSide: 0, firstPlayer: 1, winner: 0 },
    { gameDir: "game-03", seed: 53, planSide: 1, firstPlayer: 1, winner: null }]
  await put(join(group, "summary.json"), { gameVersion: "v4.0.0", games: 3, wins: 1, losses: 1, draws: 1, winRate: 1/3, avgCoverage: 0.8, avgRounds: 5,
    opponentDeckIndex: 1, opponentRound: 2, planId: general.planId, fallbackRate: 0.5, perRuleHits: {}, perRuleThenMiss: {}, perGame: games })
  for (const [i, game] of games.slice(0, 2).entries()) {
    const dir = join(group, game.gameDir)
    await mkdir(dir)
    const entries = [
      { seq: 0, round: 1, turn: 0, method: "chooseActive", matchedRule: null, fallbackUsed: true, chosen: { actionCase: "chooseActive", targetDefId: 1303 }, thenMiss: [] },
      { seq: 1, round: 1, turn: 1, method: "action", matchedRule: i ? { scope: "global", priority: shadow ? 50 : 5, layer: shadow ? "general" : "single", layerLabel: shadow ? undefined : "1", reason: secret } : null,
        fallbackUsed: !i, chosen: { actionCase: i ? "useSkill" : "declareEnd", costSum: i ? 3 : 0 }, thenMiss: i ? [] : ["single:1:global:10"] },
    ].map(e => ({ ...e, stateLogIndex: null, phaseId: null, notes: [], candidateCount: 2, hiddenData: secret, thenMissAvailability: [], thenMissPreviewFiltered: [], stateSignature: JSON.stringify({ hiddenData: secret }) }))
    await put(join(dir, "plan_trace.json"), { version: "PlanTraceV1", gameVersion: "v4.0.0", planId: general.planId, portfolioId: id, routing: "single:1", side: 0,
      parentPlanId: null, opponentPolicy: "plan", deckCodes: [ownDeck, oppDeck], executedLayer: "single", executedPlanId: single.planId, seed: game.seed,
      summary: { result: i ? "win" : "loss", rounds: 2, actionPoints: 1, fallbackCount: i ? 0 : 1 }, entries })
  }
  return { group, manifestPath, id, general, single }
}

type Message = { role: string; content: string }
type Request = { messages: Message[]; model: string }
// No secret/real credentials are inherited. Force a process exit rather than retry if
// the production code reaches an unexpected request or the mock cannot read its script.
const head = String.raw`import fs from 'node:fs'; import fsp from 'node:fs/promises'; import net from 'node:net'; import {syncBuiltinESMExports} from 'node:module';
const exists = fs.existsSync; fs.existsSync = p => !/(?:^|[\\/])\.env(?:$|\.)/.test(String(p)) && exists(p);
net.Socket.prototype.connect = () => process.exit(81); syncBuiltinESMExports(); let n=0;
globalThis.fetch = async (url,init={}) => {
 if ((init.method??'GET')==='GET') return Response.json({}, {status:404});
 if (String(url)!=='https://p1-test.invalid/chat/completions' || init.method!=='POST' || ++n>12) process.exit(82);
 const body=JSON.parse(init.body); fs.appendFileSync(process.env.MOCK_REQUESTS,JSON.stringify(body)+'\n');
 if (process.env.MOCK_CASE==='capture') process.exit(27);
 try { const message=respond(n, body.messages,process.env.MOCK_CASE);
 fs.appendFileSync(process.env.MOCK_REPLIES,JSON.stringify(message)+'\n');
 return Response.json({choices:[{message:{content:JSON.stringify(message)},finish_reason:'stop'}],usage:{prompt_tokens:17,completion_tokens:9}});
 } catch (e) {console.error('mock responder:',e);process.exit(83)}
};`

async function invoke(root: string, f: Awaited<ReturnType<typeof fixture>>, label: string, flags: string[], scenario: string, round: string[] = ['--round','4']) {
  const out = join(root, label), requests = join(root, label+'.requests.jsonl'), replies = join(root, label+'.replies.jsonl')
  const preload = join(root, label+'.mjs')
  await writeFile(preload, head + '\n' + responder)
  const options = { cwd: pkg, encoding: 'utf8' as const, timeout: 90_000, env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|SYSTEMROOT|TEMP|TMP|PATHEXT|COMSPEC|LOCALAPPDATA|APPDATA)$/i.test(k))),
    OPENAI_BASE_URL: 'https://p1-test.invalid', OPENAI_API_KEY: 'fake-not-a-key', OPENAI_MODEL: 'local-p1-stub', MOCK_CASE: scenario, MOCK_REQUESTS: requests, MOCK_REPLIES: replies,
  } }
  const args = [join(pkg, '../config/bin/gnx.mjs'), '--import', pathToFileURL(preload).href, 'src/runtime/plan-oneshot/cli/run-plan-reflect.ts',
    '--run-dir',f.group,'--out',out,'--portfolio',f.manifestPath,...round,'--evidence','engine-only','--patch','--no-thinking','--model','local-p1-stub',...flags]
  let code=0, diagnostics=''
  try { const r=await promisify(execFile)(process.execPath,args,options); diagnostics=r.stderr+'\n'+r.stdout }
  catch(e) { const err=e as { code:number; stderr:string; stdout:string; killed:boolean }; if (err.killed || typeof err.code!=='number') throw e; code=err.code; diagnostics=err.stderr+'\n'+err.stdout }
  const lines = async (file:string) => { try { return (await readFile(file,'utf8')).trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)) } catch(e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') return []; throw e } }
  return { code,out,diagnostics, requests: await lines(requests) as Request[], replies: await lines(replies) }
}

// Pick real catalog records from the serialized request, not from source files or
// fabricated IDs. This handles arrays/JSONL/nested catalogs without depending on
// sibling evidence order. Never parse an arbitrary expression as code.
const responder = String.raw`let refs=[];
function respond(n,messages,mode) {
 if (n===1) {
  for (const m of messages) {
   for (const line of m.content.split('\n')) {const cols=line.trim().split(/\s+/); if(cols[0]?.startsWith('ev-') && cols[1]?.startsWith('g-') && /^r\d+$/.test(cols[2]))refs.push({evidenceId:cols[0],gameId:cols[1],gameRound:Number(cols[2].slice(1)),seq:Number(cols[3].slice(4)),opponentKey:cols[4],outcome:cols[5],layer:cols[6],ruleKey:cols[7],observations:cols.at(-1).split(',')})}
   for (const match of m.content.matchAll(/\{[^{}]{0,6000}\}/g)) { try {
    const r=JSON.parse(match[0]); if (typeof r.evidenceId==='string' && Array.isArray(r.observations)) refs.push(r);
   } catch {} }
  }
 }
 const loss=refs.find(r=>r.outcome==='loss' && r.ruleKey==='single:1:global:10' && r.observations.includes('constraint-thenmiss'));
 const win=refs.find(r=>r.outcome==='win' && r.ruleKey===(mode==='shadow'?'general:global:50':'single:1:global:5') && r.observations.includes('rule-hit'));
 if(mode==='digest-only') return n===1 ? {action:'patch',ops:[{op:'revise',ruleRef:'single:1:global:10',when:[{field:'round',op:'>=',value:1}],reason:'Use skill earlier.'}]} : finish(messages);
 if (!loss || !win) throw Error('no typed win/loss reference: '+JSON.stringify(refs)+' prompt sample: '+messages[0].content.slice(-1700)+' / '+messages[1]?.content.slice(-3500));
 const h={evidence_id:loss.evidenceId,game_id:loss.gameId,game_round:loss.gameRound,seq:loss.seq,observation:'constraint-thenmiss',cause:'threshold_bias'};
 const d={action:'diagnose',hypotheses:[h],protected_rules:[{rule_key:win.ruleKey,evidence_id:win.evidenceId}],decision:'revise'};
 const p={action:'patch',ops:[{op:'revise',ruleRef:'single:1:global:10',when:[{field:'round',op:'>=',value:1}],reason:'Allow the observed response one round earlier.',annotation:{evidence_ids:[loss.evidenceId],layer:'single:1',intent:'Apply skill earlier.',side_effects:'Uses more dice early.'}}]};
 // Always probe the next legal step and bare final after a deliberately bad
 // response: if the preceding gate accidentally accepted it, the run can land.
 if (mode==='early') return n===1 ? p : {action:'final'};
 if (mode==='forged' && n===1) {h.game_id=win.gameId;return d}
 if (mode==='duplicate' && n===1) {d.hypotheses.push({...h});return d}
 if(n===1)return d;
 if(mode==='index-edit' && n===2){delete p.ops[0].when;p.ops[0].when_edit={index:0,value:1}}
 if(mode==='compound' && n===2){
   const line=messages.flatMap(m=>m.content.split('\n')).find(s=>s.startsWith('Current own rule selectors: '));
   const rule=JSON.parse(line.slice('Current own rule selectors: '.length)).find(r=>r.ref===p.ops[0].ruleRef);
   p.ops[0].when=rule.when.map(c=>c.field==='round'?{...c,value:1}:c);
 }
 if(mode==='full') return {action:'final',result:{basePlanId:'forged',overwritePatches:true,revisedPlan:{version:'GamePlanV1',opening:{},rules:[],phases:[],fallback:{policy:'conservative'}}}};
 if(mode==='wrong-layer') p.ops[0].annotation.layer='general';
 if(mode==='unbound') delete p.ops[0].annotation;
 if(mode==='repeat-id') p.ops[0].annotation.evidence_ids.push(loss.evidenceId);
 if(mode==='duplicate-target') p.ops.push({...p.ops[0],ruleRef:'single:1:global:010'});
 if(mode==='protected') {p.ops[0].annotation.layer='general';p.ops[0].ruleRef=win.ruleKey}
 if(mode.startsWith('repair-') && n===2) p.ops[0].when[0].value='not-an-integer';
 if(mode.startsWith('repair-') && n===3) {if(mode==='repair-protected')p.ops[0].ruleRef=win.ruleKey;return p}
 if(n===2)return p;
 if(mode==='no-close') return {action:'draft',result:{overwritePatches:true,revisedPlan:{}}};
 return finish(messages)
}
function finish(messages) {
 const required=messages.flatMap(m=>{const line=m.content.split('\n').find(s=>s.startsWith('Required review keys: '));return line?JSON.parse(line.slice('Required review keys: '.length)):[]});
 if(!required.length) throw Error('required review keys were not supplied');
 return {action:'final',result:{predictionPostmortem:'A loss with a missed skill rule motivated an earlier threshold.',ruleVerdicts:[...new Set(required)].filter(k=>k!=='single:1:global:10').map(ruleRef=>({ruleRef,verdict:'keep',justification:'Preserve unchanged coverage.'}))}}
}`

export function registerP1CliCases() {
  describe('reflect-improvement P1 CLI transport', () => {
    it('keeps explicit uniform/off first request identical to legacy', async () => {
      const root = await mkdtemp(join(tmpdir(), 'reflect-p1-test-'))
      try {
        const f = await fixture(root)
        const legacy = await invoke(root,f,'legacy',['--turns','3'],'capture')
        const off = await invoke(root,f,'off',['--turns','3','--digest-mode','uniform_all','--reflect-two-stage','off'],'capture')
        expect(legacy.code,legacy.diagnostics).toBe(27)
        expect(off.code,off.diagnostics).toBe(27)
        expect(legacy.requests).toHaveLength(1)
        expect(off.requests).toEqual(legacy.requests)
      } finally { await rm(root,{recursive:true,force:true}) }
    }, 210_000)

    it('does not shrink the stats denominator when coherent digest slots exclude unreadable games', async () => {
      const root=await mkdtemp(join(tmpdir(),'reflect-p1-test-'))
      try {
        const f=await fixture(root)
        for(const mode of ['uniform_all','stratified_coherent']) {
          const r=await invoke(root,f,mode,['--turns','3','--reflect-stats','on','--digest-mode',mode,...(mode==='uniform_all'?[]:['--digest-k','2'])],'capture')
          expect(r.code,r.diagnostics).toBe(27)
          const first = r.requests[0]!.messages.map(m=>m.content).join('\n')
          for(const token of ['Sample N=3','readable own traces=2/3','Seat 0 wins/games=1/2','Seat 1 wins/games=0/1','actionPoints=2','actionFallbackRate=1/2','thenMissPointRate=1/2']) expect(first).toContain(token)
          if(mode==='stratified_coherent') expect(first).toContain('K=2')
        }
      }finally{await rm(root,{recursive:true,force:true})}
    },210_000)

    it('authenticates a strict single-layer revision at the request boundary without enabling coherent digest', async () => {
      const root = await mkdtemp(join(tmpdir(), 'reflect-p1-test-'))
      try {
        const f = await fixture(root)
        const parent = (await loadPortfolioWithValidation(f.manifestPath)).portfolio
        expect(parent.portfolioId).toBe(f.id)
        const r = await invoke(root,f,'revised',['--turns','3','--reflect-two-stage','on','--reflect-stats','on','--reflect-strict-validation','on'],'success')
        expect(r.code,r.diagnostics).toBe(0)
        expect(r.replies.map(x => x.action)).toEqual(['diagnose','patch','final'])
        expect(Object.keys(r.replies[2].result).sort()).toEqual(['predictionPostmortem','ruleVerdicts'])
        const costs=await get(join(r.out,'reflect.stages.json'))
        expect(costs).toMatchObject({status:'final',twoStage:true,digestMode:'uniform_all',requests:3})
        expect(costs.calls.map((c:{stage:string})=>c.stage)).toEqual(['diagnose','revise','final'])
        for(const stage of ['diagnose','revise','final']) expect(costs.stages[stage]).toMatchObject({requests:1,elapsedMs:expect.any(Number),tokens:{prompt:17,completion:9}})
        expect(costs.stages.repair.requests).toBe(0)
        expect(r.requests).toHaveLength(3)
        const inputs = r.requests.map(x => x.messages.map(m=>m.content).join('\n'))
        for (const input of inputs) {
          expect(input).not.toContain(secret)
          expect(input).not.toContain('PLAN_PROSE_153')
          expect(input).not.toContain(root)
          expect(input).not.toContain(root.replaceAll('\\','/'))
        }
        expect(inputs[0]).not.toContain('Current own rule selectors:')
        expect(inputs[1]).toContain('Current own rule selectors:')
        expect(inputs[0]).not.toContain(ownDeck)
        expect(inputs[0]).not.toContain(oppDeck)
        expect(inputs[0]).toContain('Sample N=3')
        const child = (await loadPortfolioWithValidation(join(r.out,'portfolio.r4.json'))).portfolio
        expect(child.portfolioId).not.toBe(f.id)
        expect(child.general).toEqual(parent.general)
        expect(child.singles.map(x=>x.label)).toEqual(['1'])
        const revised = child.singles[0]!.plan
        expect(revised.parentPlanId).toBe(parent.singles[0]!.planId)
        expect(revised.planId).toBe(computePlanId(revised))
        expect(revised.planId).not.toBe(parent.singles[0]!.planId)
        expect(revised.rules!.find(r=>r.priority===5)).toEqual(parent.singles[0]!.plan.rules!.find(r=>r.priority===5))
        expect(revised.rules!.find(r=>r.priority===10)!.when).toEqual([{field:'round',op:'>=',value:1}])
        expect((await loadPortfolioWithValidation(f.manifestPath)).portfolio.portfolioId).toBe(f.id)
        const journal = await get(join(r.out,'reflect.harness.json'))
        expect(journal.terminatedBy).toBe('final')
        expect(journal.salvaged).toBe(0)
        console.info(`P1 synthetic lineage: portfolio ${f.id} -> ${child.portfolioId}; general ${parent.generalId} unchanged; single:1 ${f.single.planId} -> ${revised.planId}`)
      } finally { await rm(root,{recursive:true,force:true}) }
    }, 120_000)

    it.each(['compound','drop','index-edit'] as const)('preserves sibling conditions and marks private atoms: %s', async mode=>{
      const root=await mkdtemp(join(tmpdir(),'reflect-p1-test-'))
      try {
        const privateAtom=mode==='index-edit', f=await fixture(root,false,privateAtom?'private':'dice')
        const r=await invoke(root,f,'condition-proof',['--turns','3','--reflect-two-stage','on','--reflect-strict-validation','on'],mode)
        expect(r.code,r.diagnostics).toBe(mode==='drop'?1:0)
        const revisionInput=r.requests[1]!.messages.map(m=>m.content).join('\n')
        const line=revisionInput.split('\n').find(s=>s.startsWith('Current own rule selectors: '))!
        const shown=JSON.parse(line.slice('Current own rule selectors: '.length)).find((s:{ref:string})=>s.ref==='single:1:global:10')
        const conditions=[{field:'round',op:'>=',value:2},{field:'dice.total',op:'>=',value:5}]
        expect(shown.when).toEqual([...conditions,...(privateAtom?[{opaque:true}]:[])])
        expect(shown.completeness.when).toBe(privateAtom?'partial':'complete')
        if(privateAtom)expect(revisionInput).not.toContain('opp.estimate.remaining.food')
        if(mode==='drop'){
          expect(r.replies[1].ops[0].when).toHaveLength(1)
          expect(await readdir(r.out)).not.toContain('plans')
        }else{
          const child=(await loadPortfolioWithValidation(join(r.out,'portfolio.r4.json'))).portfolio
          expect(child.singles[0]!.plan.rules!.find(s=>s.priority===10)!.when).toEqual([{...conditions[0],value:1},conditions[1],...(privateAtom?[{field:'opp.estimate.remaining.food',op:'>=',value:2}]:[])])
        }
      }finally{await rm(root,{recursive:true,force:true})}
    },120_000)

    it('binds grouped archive citations to verified source roles and rejects forged ancestry before any request', async () => {
      const root=await mkdtemp(join(tmpdir(),'reflect-p1-test-'))
      try {
        const f=await fixture(root)
        const sp=join(f.group,'summary.json'), fp=join(f.group,'evidence.fingerprint.json')
        const summary=await get(sp)
        const seedPool={pool:'evidence',poolId:'E4',deriveVersion:1,frozenAt:'2026-01-01T00:00:00Z'}
        const forward={relDir:'battles/owner@r3__vs__oppo@r2/v400/0-vs-1',opponentModel:'oppo',opponentRound:2,planId:f.general.planId,traceName:'plan_trace.json'}
        const reverse={...forward,relDir:'battles/oppo@r2__vs__owner@r3/v400/1-vs-0',traceName:'plan_trace.side1.json'}
        summary.schemaVersion=3;summary.seedPool=seedPool;summary.opponentModels=['oppo']
        for(const [i,row] of summary.perGame.entries()) {
          row.seedPool=seedPool;row.source=i===1?reverse:forward
          if(i<2){
            const tpath=join(f.group,row.gameDir,'plan_trace.json'), trace=await get(tpath)
            trace.seedPool=seedPool
            if(i===1){row.planSide=1;row.winner=1;trace.side=1;trace.deckCodes=[oppDeck,ownDeck]}
            await put(tpath,trace)
          }
        }
        const fingerprint={schemaVersion:3,portfolioId:f.id,generalPlanId:f.general.planId,opponentDeckIndex:1,opponentRound:2,totalGames:3,seedPool,
          sources:[{...forward,games:2},{...reverse,games:1}]}
        await put(fp,fingerprint);await put(sp,summary)
        const ownerModel=['--evidence-owner-model','owner'], ownerDeck=['--evidence-owner-deck-index','0']
        const trusted=[...ownerModel,...ownerDeck]
        const run=(label:string,owners:string[]=trusted,round:string[]=['--round','4'],arm:string[]=['--reflect-two-stage','on'])=>invoke(root,f,label,[...owners,'--turns','3',...arm,'--reflect-strict-validation','on'],'success',round)
        const denied = async (label:string,owners=trusted,round=['--round','4'],arm=['--reflect-two-stage','on'])=>{
          const bad=await run(label,owners,round,arm)
          expect(bad.code,bad.diagnostics).toBe(1)
          expect(bad.requests,bad.diagnostics).toEqual([])
          expect(await readdir(root)).not.toContain(label)
        }
        const result=await run('authorized')
        expect(result.code,result.diagnostics).toBe(0);expect(result.requests).toHaveLength(3)
        const evidence=await get(join(result.out,'reflect.evidence.json')), attribution=await get(join(result.out,'reflect.attribution.json')), patch=await get(join(result.out,'reflect.patch-evidence.json'))
        expect(attribution).toEqual(result.replies[0]);expect(patch).toEqual(result.replies[1])
        const pressure=attribution.hypotheses[0], win=attribution.protected_rules[0]
        expect(patch.ops[0].annotation.evidence_ids).toEqual([pressure.evidence_id])
        for(const [i,citation] of [pressure,win].entries()){
          const ref=evidence.refs.find((r:{evidenceId:string})=>r.evidenceId===citation.evidence_id)
          expect(ref).toMatchObject({layer:'single:1',ruleKey:i?win.rule_key:patch.ops[0].ruleRef,outcome:i?'win':'loss'})
          const loc=evidence.locations[ref.gameId],row=summary.perGame[i]
          expect(loc).toMatchObject({groupIndex:0,groupKey:'vs-1-r2',gameDir:row.gameDir,archiveSide:0,planSide:row.planSide})
          expect(row.source).toEqual(i?reverse:forward)
          const trace=await get(join(f.group,loc.gameDir,'plan_trace.json'))
          expect(trace).toMatchObject({portfolioId:f.id,planId:f.general.planId,side:loc.planSide})
          const action=trace.entries.find((e:{seq:number})=>e.seq===ref.seq)
          expect(action.round).toBe(ref.gameRound)
          if(i)expect(action.matchedRule).toMatchObject({priority:5,layer:'single',layerLabel:'1'})
          else expect(action.thenMiss).toContain(ref.ruleKey)
        }
        const wire=JSON.stringify(result.requests)
        expect(wire).not.toContain('battles/');expect(wire).not.toContain('plan_trace.side1.json')
        // Countersigned-looking rows and fingerprint are both untrusted. Test each owner
        // axis independently and flip the owner to the other side of the source coordinate.
        for(const [i,src] of [forward,reverse].entries())for(const axis of ['generation','model','deck']){
          const s=structuredClone(summary), p=structuredClone(fingerprint)
          const rel=axis==='generation'?src.relDir.replace('owner@r3','owner@r9'):axis==='model'?src.relDir.replace('owner@r3','other@r3'):src.relDir.replace(i?'1-vs-0':'0-vs-1',i?'1-vs-8':'8-vs-1')
          for(const row of s.perGame)if(row.source.relDir===src.relDir)row.source.relDir=rel
          p.sources[i]!.relDir=rel
          await put(sp,s);await put(fp,p);await denied(`coforged-${i}-${axis}`)
        }
        await put(sp,summary);await put(fp,fingerprint)
        await denied('missing-owner',ownerDeck);await denied('missing-deck',ownerModel);await denied('missing-round',trusted,[])
        // Prove per-trace layer and executed plan ID are checked on both prompt paths.
        const coherent=['--digest-mode','stratified_coherent'], twoStage=['--reflect-two-stage','on']
        const paths=summary.perGame.slice(0,2).map((row:{gameDir:string})=>join(f.group,row.gameDir,'plan_trace.json')) as string[]
        const originals=await Promise.all(paths.map(get))
        for(const [i,tpath] of paths.entries()){
          for(const [k,arm] of [coherent,twoStage].entries()){
            await put(tpath,{...originals[i],executedPlanId:f.general.planId});await denied(`single-id-${i}-${k}`,trusted,undefined,arm)
            await put(tpath,{...originals[i],executedLayer:'general'});await denied(`single-layer-${i}-${k}`,trusted,undefined,arm)
          }
          await put(tpath,originals[i])
        }
        // Genuine old grouped rows (no executed-layer fields) remain resolvable using
        // the independently bound parent archive, route, own seat and deck identities.
        for(const [i,tpath] of paths.entries()){
          const old={...originals[i]};delete old.executedLayer;delete old.executedPlanId;await put(tpath,old)
        }
        const old=await run('authorized-old');expect(old.code,old.diagnostics).toBe(0);expect(old.requests).toHaveLength(3)
        for(const [i,tpath] of paths.entries())await put(tpath,originals[i])
        const archivePath=join(f.group,'portfolio.side0.json'), archive=await get(archivePath)
        await put(archivePath,{...archive,resolved:{...archive.resolved,singles:{'1':{opponentDeckCode:oppDeck,planId:f.general.planId}}}})
        await denied('forged-resolved-single');await put(archivePath,archive)
        // Switch the fixture to general-only on a genuinely unmatched opponent deck;
        // misbinding the executed identity must still fail when the routed layer is General.
        const unrouted='ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA'
        await put(archivePath,{...archive,routing:'general-only'})
        const generalTraces=originals.map(t=>({...t,deckCodes:t.side===0?[ownDeck,unrouted]:[unrouted,ownDeck],routing:'general-only',executedPlanId:f.general.planId,executedLayer:'general',entries:t.entries.map((e:{matchedRule:unknown;thenMiss:unknown[]})=>({...e,matchedRule:e.matchedRule?{scope:'global',priority:50,layer:'general',reason:'safe'}:null,thenMiss:e.thenMiss.length?['general:global:50']:[]}))}))
        for(const [i,tpath] of paths.entries())await put(tpath,generalTraces[i])
        const generalValid=await invoke(root,f,'unrouted-authenticated',[...trusted,'--turns','3',...twoStage],'capture');expect(generalValid.code,generalValid.diagnostics).toBe(27)
        for(const [i,tpath] of paths.entries()){
          await put(tpath,{...generalTraces[i],executedPlanId:f.single.planId});await denied(`general-id-${i}`,trusted,undefined,coherent)
          await put(tpath,{...generalTraces[i],executedLayer:'single'});await denied(`general-layer-${i}`,trusted,undefined,twoStage)
          await put(tpath,generalTraces[i])
        }
        for(const [i,tpath] of paths.entries())await put(tpath,originals[i]);await put(archivePath,archive)
        for(const [name,mutate,reason] of [
          ['wrong-parent',(_s:typeof summary,p:typeof fingerprint)=>{p.generalPlanId='not-the-parent'},/fingerprint/],
          ['unlisted-source',(s:typeof summary)=>{s.perGame[1].source.relDir=s.perGame[1].source.relDir.replace('/v400/','/different-env/')},/source not authorized/],
          ['held-out',(s:typeof summary)=>{s.perGame[0].seedPool={...seedPool,pool:'confirm',poolId:'C4'}},/pool/],
          ['future',(s:typeof summary)=>{s.opponentRound=5},/generation/],
        ] as const){
          const s=structuredClone(summary),p=structuredClone(fingerprint);mutate(s,p);await put(sp,s);await put(fp,p)
          const bad=await run(name)
          expect(bad.code,bad.diagnostics).toBe(1);expect(bad.diagnostics).toMatch(reason)
          expect(bad.requests).toEqual([]);expect(await readdir(root)).not.toContain(name)
        }
      }finally{await rm(root,{recursive:true,force:true})}
    },300_000)

    it('coherent digest alone accepts an ordinary unannotated patch and real final',async()=>{
      const root=await mkdtemp(join(tmpdir(),'reflect-p1-test-'))
      try {
        const f=await fixture(root)
        const r=await invoke(root,f,'digest-only',['--turns','2','--digest-mode','stratified_coherent','--reflect-two-stage','off'],'digest-only')
        expect(r.code,r.diagnostics).toBe(0)
        expect(r.replies.map(x=>x.action)).toEqual(['patch','final'])
        expect(r.replies[0].ops[0]).not.toHaveProperty('annotation')
        expect(await get(join(r.out,'reflect.stages.json'))).toMatchObject({twoStage:false,requests:2,status:'final',stages:{diagnose:{requests:0},repair:{requests:0}}})
        expect(await readdir(r.out)).not.toContain('reflect.attribution.json')
        expect((await loadPortfolioWithValidation(join(r.out,'portfolio.r4.json'))).portfolio.portfolioId).not.toBe(f.id)
      }finally{await rm(root,{recursive:true,force:true})}
    },120_000)

    it.each(['repair-ok','repair-protected'])('strict correction gets one counted request and no authority to change another rule (%s)',async mode=>{
      const root=await mkdtemp(join(tmpdir(),'reflect-p1-test-'))
      try {
        const f=await fixture(root)
        const r=await invoke(root,f,'corrected',['--turns','4','--reflect-two-stage','on','--reflect-strict-validation','on','--reflect-repair-once','on'],mode)
        const ok=mode==='repair-ok'
        expect(r.code,r.diagnostics).toBe(ok?0:1)
        expect(r.replies.map(x=>x.action)).toEqual(ok?['diagnose','patch','patch','final']:['diagnose','patch','patch'])
        const journal=await get(join(r.out,'reflect.strict.json'))
        expect(journal).toMatchObject({firstPass:false,repairCalls:1})
        const costs=await get(join(r.out,'reflect.stages.json'))
        expect(costs).toMatchObject({requests:r.requests.length,status:ok?'final':'failed',stages:{repair:{requests:1,tokens:{prompt:17,completion:9}},final:{requests:ok?1:0}}})
        expect(costs.calls.map((c:{stage:string})=>c.stage)).toEqual(ok?['diagnose','revise','repair','final']:['diagnose','revise','repair'])
        if(ok){
          const child=(await loadPortfolioWithValidation(join(r.out,'portfolio.r4.json'))).portfolio
          expect(child.general).toEqual(f.general)
          const changed=child.singles[0]!.plan
          expect(changed.parentPlanId).toBe(f.single.planId)
          expect(changed.rules!.find(x=>x.priority===10)!.when).toEqual([{field:'round',op:'>=',value:1}])
          expect(changed.rules!.find(x=>x.priority===5)).toEqual(f.single.rules!.find(x=>x.priority===5))
        }else{
          const names=await readdir(r.out)
          expect(names).not.toContain('plans');expect(names).not.toContain('portfolio.r4.json')
        }
      }finally{await rm(root,{recursive:true,force:true})}
    },120_000)

    it.each(['early','forged','duplicate','wrong-layer','unbound','repeat-id','duplicate-target','protected','shadow','full','no-close'])('never publishes a revision on %s protocol input, even at turn cap', async scenario => {
      const root=await mkdtemp(join(tmpdir(),'reflect-p1-test-'))
      try {
        const f=await fixture(root,scenario==='shadow')
        const r=await invoke(root,f,'rejected',['--turns','3','--reflect-two-stage','on'],scenario)
        expect(r.requests.length,r.diagnostics).toBeGreaterThan(0)
        expect(r.replies.length,r.diagnostics).toBe(r.requests.length)
        expect(r.code,r.diagnostics).toBe(1)
        const names=await readdir(r.out)
        expect(names).not.toContain('portfolio.r4.json')
        expect(names).not.toContain('plans')
        expect((await loadPortfolioWithValidation(f.manifestPath)).portfolio.portfolioId).toBe(f.id)
      } finally { await rm(root,{recursive:true,force:true}) }
    },120_000)
  })
}
