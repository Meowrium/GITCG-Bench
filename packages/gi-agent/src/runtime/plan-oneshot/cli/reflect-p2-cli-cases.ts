// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

// Black-box CLI contract. All evidence, parent plans and provider responses are local fixtures.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { GamePlanV1 } from '../game-plan-v1.js'
import { computePlanId } from '../validate.js'
import { computePortfolioId, loadPortfolioWithValidation } from '../portfolio.js'

const pkg=fileURLToPath(new URL('../../../../',import.meta.url))
const own='BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB'
const opp='AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA'
const privateTrace='HIDDEN_OPPONENT_HAND_07231', internalProse='PRIVATE_TREE_PROSE_3401'
const seedPool={pool:'evidence',poolId:'E4',frozenAt:'2026-01-01T00:00:00Z',deriveVersion:1}
const writeJson=async(p:string,x:unknown)=>{await mkdir(dirname(p),{recursive:true}); await writeFile(p,JSON.stringify(x))}
const readJson=async(p:string)=>JSON.parse(await readFile(p,'utf8'))

type Fixture=Awaited<ReturnType<typeof fixture>>
async function fixture(root:string) {
  const general:GamePlanV1={version:'GamePlanV1',planId:'',parentPlanId:null,createdAt:'2026-01-01T00:00:00Z',author:'manual',
    context:{deckCode:own,gameVersion:'v4.0.0',opponent:{kind:'unknown_deck'}},predictions:{confidence:.5,expectedRounds:5,winRateEstimate:.5,keyThreats:[]},
    opening:{chooseActive:[],mulligan:[],reroll:[]},phases:[],rules:[{priority:50,when:[{field:'round',op:'>=',value:1}],then:{action_case:'useSkill'},reason:internalProse}],fallback:{policy:'conservative'}}
  const single=structuredClone(general)
  single.context.opponent={kind:'known_deck',deckCode:opp}
  single.rules=[{priority:5,when:[{field:'round',op:'==',value:1}],then:{action_case:'useSkill'},reason:internalProse},
    {priority:10,when:[{field:'round',op:'>=',value:2}],then:{action_case:'useSkill'},reason:internalProse}]
  general.planId=computePlanId(general);single.planId=computePlanId(single)
  const parent={version:'PlanPortfolioV1',generalPlan:'general.json',singles:[{label:'1',opponentDeckCode:opp,planRef:'single.json'}]}
  const portfolioId=computePortfolioId({generalId:general.planId,singles:[{label:'1',planId:single.planId,opponentDeckCode:opp}]})
  const path=join(root,'parent','portfolio.r3.json'), group=join(root,'evidence','vs-1-r2')
  await writeJson(path,parent);await writeJson(join(dirname(path),'general.json'),general);await writeJson(join(dirname(path),'single.json'),single)
  const archive={...parent,portfolioId,routing:'single:1',resolved:{generalId:general.planId,singles:{'1':{planId:single.planId,opponentDeckCode:opp}}}}
  await writeJson(join(group,'portfolio.side0.json'),archive);await writeJson(join(group,'plan.side0.json'),general)
  const source={relDir:'battles/owner@r3__vs__other@r2/v400/0-vs-1',planId:general.planId,traceName:'plan_trace.json',opponentModel:'other',opponentRound:2}
  const perGame=[]
  for(let i=0;i<12;i++){
    const seed=100+i, win=i%2===1, gameDir=`game-${i+1}`, seat=i%2
    const row={seed,gameDir,planSide:seat,winner:win?seat:1-seat,seedPool,source}
    perGame.push(row)
    const entries=Array.from({length:30},(_,seq)=>({seq,round:1+Math.floor(seq/10),turn:seq,method:'action',stateLogIndex:null,phaseId:null,candidateCount:2,
      matchedRule:win?{scope:'global',priority:5,layer:'single',layerLabel:'1',reason:internalProse}:null,
      fallbackUsed:!win,thenMiss:win?[]:['single:1:global:10'],thenMissPreviewFiltered:[],thenMissAvailability:[],notes:[],
      chosen:{actionCase:win?'useSkill':'declareEnd'},decisionView:{viewVersion:2,dice:[1,2,3,4,5],opponentHand:privateTrace},privatePayload:privateTrace}))
    await writeJson(join(group,gameDir,'plan_trace.json'),{version:'PlanTraceV1',gameVersion:'v4.0.0',planId:general.planId,parentPlanId:null,portfolioId,executedLayer:'single',executedPlanId:single.planId,
      routing:'single:1',deckCodes:seat?[opp,own]:[own,opp],side:seat,seed,seedPool,opponentPolicy:'plan',entries,summary:{result:win?'win':'loss',rounds:3}})
  }
  const summary={schemaVersion:3,gameVersion:'v4.0.0',planId:general.planId,opponentDeckIndex:1,opponentRound:2,opponentModels:['other'],seedPool,games:12,wins:6,losses:6,draws:0,winRate:.5,avgCoverage:.5,avgRounds:3,fallbackRate:.5,perRuleHits:{},perRuleThenMiss:{},perGame}
  await writeJson(join(group,'summary.json'),summary)
  await writeJson(join(group,'evidence.fingerprint.json'),{schemaVersion:3,portfolioId,generalPlanId:general.planId,opponentDeckIndex:1,opponentRound:2,seedPool,totalGames:12,sources:[{...source,games:12}]})
  return {group,path,general,single,portfolioId,perGame,archive,summary,source}
}

// This function is serialized into the Node child (no closure/TS dependencies).
// Record *actual* request bodies and query results rather than CLI prompt sketches.
const mock=String.raw`import fs from 'node:fs';import net from 'node:net';import {syncBuiltinESMExports} from 'node:module';
const {MOCK_AUDIT:audit,MOCK_MODE:mode}=process.env;
const exists=fs.existsSync;fs.existsSync=p=>!/(?:^|[\\/])\.env(?:$|\.)/.test(String(p))&&exists(p);
net.Socket.prototype.connect=()=>process.exit(81);syncBuiltinESMExports();let turn=0;
globalThis.fetch=async(url,init={})=>{
 if((init.method??'GET')==='GET')return Response.json({},{status:404});
 if(String(url)!=='https://p2.invalid/chat/completions'||init.method!=='POST'||++turn>16)process.exit(82);
 const request=JSON.parse(init.body);fs.appendFileSync(audit,JSON.stringify({request})+'\n');
 if(mode==='capture')process.exit(27);
 try{const reply=respond(turn,request.messages,mode);fs.appendFileSync(audit,JSON.stringify({reply})+'\n');return Response.json({choices:[{message:{content:JSON.stringify(reply)},finish_reason:'stop'}],usage:{prompt_tokens:11,completion_tokens:7}})}catch(e){console.error('mock:',e.message);process.exit(83)}
};`

async function invoke(root:string,f:Fixture,label:string,flags:string[],mode:string,owner=true){
  const out=join(root,label),audit=join(root,`${label}.audit.jsonl`),preload=join(root,`${label}.preload.mjs`)
  await writeFile(preload,mock+'\n'+replies)
  const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|TEMP|TMP|PATHEXT|COMSPEC|APPDATA|LOCALAPPDATA)$/i.test(k))),OPENAI_BASE_URL:'https://p2.invalid',OPENAI_API_KEY:'fixture',OPENAI_MODEL:'p2-fixture',MOCK_AUDIT:audit,MOCK_MODE:mode}
  const args=[join(pkg,'../config/bin/gnx.mjs'),'--import',pathToFileURL(preload).href,'src/runtime/plan-oneshot/cli/run-plan-reflect.ts','--run-dir',f.group,'--portfolio',f.path,'--out',out,'--round','4',...(owner?['--evidence-owner-model','owner','--evidence-owner-deck-index','0']:[]),'--evidence','engine-only','--patch','--no-thinking','--model','p2-fixture',...flags]
  let code=0,detail=''
  try{const r=await promisify(execFile)(process.execPath,args,{cwd:pkg,env,encoding:'utf8',timeout:75_000});detail=r.stderr+'\n'+r.stdout}
  catch(e){const err=e as {code?:number;killed?:boolean;stderr:string;stdout:string};if(typeof err.code!=='number'||err.killed)throw e;code=err.code;detail=err.stderr+'\n'+err.stdout}
  const rows=await readFile(audit,'utf8').then(s=>s.trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)),e=>{if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;return []})
  return {code,detail,out,requests:rows.filter(x=>x.request).map(x=>x.request),replies:rows.filter(x=>x.reply).map(x=>x.reply),feedback:rows.filter(x=>x.feedback).map(x=>x.feedback)}
}

const jsonl=async(p:string)=>(await readFile(p,'utf8')).trim().split('\n').filter(Boolean).map(s=>JSON.parse(s))
const sha=async(p:string)=>createHash('sha256').update(await readFile(p)).digest('hex')
async function manifest(root:string,f:Fixture,{extra=false,empty=false}={}) {
  const groups=[]
  for(const authorModel of extra?['owner','guest']:['owner']) {
    const guest=authorModel==='guest',dir=guest?join(root,'guest','vs-1-r2'):f.group
    const source={...f.source,relDir:f.source.relDir.replace('owner@r3',authorModel+'@r3')}
    const gamePins=[]
    for(const row of f.perGame){
      const from=join(f.group,row.gameDir,'plan_trace.json'),to=join(dir,row.gameDir,'plan_trace.json')
      if(guest)await writeJson(to,await readJson(from))
      if(empty) await rm(to)
      gamePins.push({gameDir:row.gameDir,seed:row.seed,planSide:row.planSide,traceSha256:empty?null:await sha(to)})
    }
    if(guest){
      await writeJson(join(dir,'plan.side0.json'),f.general);await writeJson(join(dir,'portfolio.side0.json'),f.archive)
      await writeJson(join(dir,'summary.json'),{...f.summary,perGame:f.perGame.map(row=>({...row,source}))})
      await writeJson(join(dir,'evidence.fingerprint.json'),{...(await readJson(join(f.group,'evidence.fingerprint.json'))),sources:[{...source,games:12}]})
    }
    groups.push({dir,authorModel,selfDeckIndex:0,opponentDeckIndex:1,opponentRound:2,side:0,ownDeckCode:own,opponentDeckCode:opp,
      portfolioId:f.portfolioId,parent:{generalId:f.general.planId,singles:[{label:'1',planId:f.single.planId,opponentDeckCode:opp}]},
      files:{plan:await sha(join(dir,'plan.side0.json')),portfolio:await sha(join(dir,'portfolio.side0.json')),summary:await sha(join(dir,'summary.json')),fingerprint:await sha(join(dir,'evidence.fingerprint.json'))},games:gamePins})
  }
  const historyDir=join(root,'history');await mkdir(historyDir)
  const object={version:'ReplayManifestV1',experiment:'test',gameVersion:'v4.0.0',poolId:'E4',targetRound:4,ownerModel:'owner',ownerDeckIndex:0,historyDir,groups}
  const path=join(root,'authority.json');await writeJson(path,object);return {path,object}
}
const replies=String.raw`let game,refs=[];
function feedback(messages){
 const m=messages.at(-1).content;const i=m.indexOf('{"ok":');if(i<0)return null;
 let depth=0,quote=false,escape=false;
 for(let j=i;j<m.length;j++){const c=m[j];if(escape){escape=false;continue}if(quote&&c==='\\'){escape=true;continue}if(c==='"'){quote=!quote;continue}if(!quote&&c==='{')depth++;if(!quote&&c==='}'&&--depth===0)return JSON.parse(m.slice(i,j+1))}
 return null
}
function respond(n,msg,mode){
 const latest=feedback(msg); if(latest)fs.appendFileSync(audit,JSON.stringify({feedback:latest})+'\n');
 if(n===1)for(const line of msg.map(m=>m.content).join('\n').split('\n')){const t=line.trim().split(/\s+/);if(t[0]?.startsWith('ev-')&&t[1]?.startsWith('g-'))refs.push({id:t[0],game:t[1],round:+t[2].slice(1),seq:+t[3].slice(4),outcome:t[5],key:t[7],obs:t.at(-1).split(',')})}
 const search=(filters={})=>({action:'search_traces',filters});const read=()=>({action:'read_trace_window',game_id:game??'forged',seq_start:0,seq_end:29});
 if(latest?.results?.length && !game)game=latest.results[0].gameId;
 const loss=refs.find(r=>r.outcome==='loss'&&r.key==='single:1:global:10'&&r.obs.includes('constraint-thenmiss')),win=refs.find(r=>r.outcome==='win'&&r.key==='single:1:global:5');
 const patch=(annotated=false)=>({action:'patch',ops:[{op:'revise',ruleRef:'single:1:global:10',when:[{field:'round',op:'>=',value:1}],reason:'Try the rule earlier.',...(annotated?{annotation:{layer:'single:1',evidence_ids:[loss.id],intent:'Earlier response.',side_effects:'Dice spent earlier.'}}:{})}]});
 const final=()=>{const line=msg.flatMap(m=>m.content.split('\n')).find(s=>s.startsWith('Required review keys: '));const keys=JSON.parse(line.slice('Required review keys: '.length));return {action:'final',result:{predictionPostmortem:'Reviewed the observed actions.',ruleVerdicts:keys.filter(k=>k!=='single:1:global:10').map(ruleRef=>({ruleRef,verdict:'keep',justification:'Retain unchanged rule.'}))}}};
 if(mode==='combined'){
   if(n<=2 || n===4 || n===5)return search();
   if(n===3)return {action:'diagnose',hypotheses:[{evidence_id:loss.id,game_id:loss.game,game_round:loss.round,seq:loss.seq,observation:'constraint-thenmiss',cause:'threshold_bias'}],protected_rules:[{rule_key:win.key,evidence_id:win.id}],decision:'revise'};
   if(n===6)return patch(true);return final();
 }
 if(mode==='early')return n===1?search():patch();
 if(mode==='empty')return n===1?search():n===2?patch():final();
 if(mode==='scoped')return n===1?search({source_scope:'all_models'}):n===2?search({source_scope:'same_model'}):n===3?patch():final();
 if(mode==='all')return n===1?search({source_scope:'all_models',is_first_player:true,limit:10}):n===2?patch():final();
 if(n===1)return search({limit:10});if(n===2)return read();if(n===3)return {action:'read_trace_window',game_id:'HIDDEN_OPPONENT_HAND_07231',seq_start:0,seq_end:0};if(n===4)return patch();return final();
}`

export function registerReplayCliCases(){
  describe('reflect-improvement P2 CLI transport',()=>{
    it('explicit replay off leaves P1 request and filesystem products unchanged',async()=>{
      const root=await mkdtemp(join(tmpdir(),'p2-safe-cli-'))
      try{const f=await fixture(root), flags=['--turns','4','--reflect-two-stage','on'];const control=await invoke(root,f,'control',flags,'capture'),off=await invoke(root,f,'off',[...flags,'--replay-search','off'],'capture')
        expect(control.code,control.detail).toBe(27);expect(off.code,off.detail).toBe(27)
        expect(off.requests).toEqual(control.requests);expect(await readdir(off.out)).toEqual(await readdir(control.out))
        for(const name of ['reflect.prompt.txt','reflect.evidence.json'])expect(await readFile(join(off.out,name))).toEqual(await readFile(join(control.out,name)))
      }finally{await rm(root,{recursive:true,force:true})}
    },170_000)

    it('standalone queries return only public summaries and bounded own steps, then allow a real patch and final',async()=>{
      const root=await mkdtemp(join(tmpdir(),'p2-safe-cli-'))
      try{
        const f=await fixture(root),a=await manifest(root,f)
        const r=await invoke(root,f,'run',['--turns','5','--replay-search','on','--replay-manifest',a.path],'standalone')
        expect(r.code,r.detail).toBe(0)
        expect(r.replies.map(x=>x.action)).toEqual(['search_traces','read_trace_window','read_trace_window','patch','final'])
        expect(r.requests).toHaveLength(5)
        const [search,window,denied]=r.feedback
        expect(search.ok).toBe(true);expect(search.results).toHaveLength(10)
        for(const row of search.results){expect(typeof row.gameId).toBe('string');for(const key of ['steps','entries','actions','decisionView','deckCodes','gameDir'])expect(row).not.toHaveProperty(key)}
        expect(window).toMatchObject({ok:true,requested:[0,29],actual:[0,24],truncated:true});expect(window.steps.map((s:{seq:number})=>s.seq)).toEqual(Array.from({length:25},(_,i)=>i));expect(denied.ok).toBe(false)
        const wire=JSON.stringify(r.requests)
        for(const hidden of [privateTrace,internalProse,'battles/',own,opp,a.path,root])expect(wire).not.toContain(hidden)
        const paths=await readdir(r.out)
        for(const file of ['replay-index.jsonl','replay-audit.jsonl','reflect-metrics.jsonl','portfolio.r4.json'])expect(paths).toContain(file)
        expect(await jsonl(join(r.out,'replay-index.jsonl'))).toHaveLength(12)
        expect((await jsonl(join(r.out,'reflect.transcript.jsonl'))).map(x=>x.command)).toEqual(r.replies.map(x=>x.action))
        expect(denied.usage).toMatchObject({searchAttempts:1,searchSuccesses:1,windowAttempts:2,windowSuccesses:1,windowRefusals:1,uniqueGamesRead:1,totalSeqRead:25})
        const audits=await jsonl(join(r.out,'replay-audit.jsonl'))
        expect(audits.map(x=>[x.action,x.ok,x.returned])).toEqual([['search',true,0],['read',true,25],['read',false,0]])
        expect((await jsonl(join(r.out,'reflect-metrics.jsonl')))[0]).toMatchObject({attempts:3,totalSeqRead:25,uniqueGamesRead:1,cost:{requests:5,tokens:{prompt:55,completion:35}}})
        const child=(await loadPortfolioWithValidation(join(r.out,'portfolio.r4.json'))).portfolio
        expect(child.general.planId).toBe(f.general.planId);expect(child.singles[0]!.plan.parentPlanId).toBe(f.single.planId)
      }finally{await rm(root,{recursive:true,force:true})}
    },100_000)

    it('uses the same three-search budget before and after diagnosis',async()=>{
      const root=await mkdtemp(join(tmpdir(),'p2-safe-cli-'))
      try{const f=await fixture(root),a=await manifest(root,f)
        const r=await invoke(root,f,'combined',['--turns','7','--reflect-two-stage','on','--replay-search','on','--replay-manifest',a.path],'combined')
        expect(r.code,r.detail).toBe(0)
        expect(r.feedback.map(fb=>fb.ok)).toEqual([true,true,true,false])
        expect(r.replies.map(x=>x.action)).toEqual(['search_traces','search_traces','diagnose','search_traces','search_traces','patch','final'])
        expect(r.requests).toHaveLength(7)
        expect((await jsonl(join(r.out,'reflect.transcript.jsonl'))).map(x=>x.command)).toEqual(r.replies.map(x=>x.action))
        expect(r.feedback[3].usage).toMatchObject({searchAttempts:4,searchSuccesses:3,searchRefusals:1,totalSeqRead:0})
        expect((await jsonl(join(r.out,'replay-audit.jsonl'))).map(x=>x.ok)).toEqual([true,true,true,false])
      }finally{await rm(root,{recursive:true,force:true})}
    },100_000)

    it('a search does not authorize an early unannotated mutation',async()=>{
      const root=await mkdtemp(join(tmpdir(),'p2-safe-cli-'))
      try{const f=await fixture(root),a=await manifest(root,f)
        const r=await invoke(root,f,'early',['--turns','5','--reflect-two-stage','on','--replay-search','on','--replay-manifest',a.path],'early')
        expect(r.code,r.detail).toBe(1);expect(r.replies.map(x=>x.action)).toEqual(['search_traces','patch']);expect(r.feedback[0].ok).toBe(true)
        expect(await readdir(r.out)).not.toContain('portfolio.r4.json')
      }finally{await rm(root,{recursive:true,force:true})}
    },100_000)

    it.each(['scoped','all'] as const)('enforces independent operator scope, not model expansion: %s',async mode=>{
      const root=await mkdtemp(join(tmpdir(),'p2-safe-cli-'))
      try{const f=await fixture(root),a=await manifest(root,f,{extra:true}),cross=mode==='all'
        const r=await invoke(root,f,'scopes',['--turns',cross?'3':'4','--replay-search','on','--replay-manifest',a.path,...(cross?['--replay-search-scope','all_models']:[])],mode)
        expect(r.code,r.detail).toBe(0)
        expect(r.feedback[0].ok).toBe(cross)
        const authors=r.feedback[cross?0:1].results.map((x:{authorModel:string})=>x.authorModel)
        if(cross) expect(authors).toContain('guest');else expect(new Set(authors)).toEqual(new Set(['owner']))
      }finally{await rm(root,{recursive:true,force:true})}
    },100_000)

    it('valid manifest with no readable traces authorizes no replay points',async()=>{
      const root=await mkdtemp(join(tmpdir(),'p2-safe-cli-'))
      try{const f=await fixture(root),a=await manifest(root,f,{empty:true})
        const r=await invoke(root,f,'empty',['--turns','3','--replay-search','on','--replay-manifest',a.path],'empty')
        expect(r.code,r.detail).toBe(0);expect(r.feedback[0]).toMatchObject({ok:true,results:[]})
      }finally{await rm(root,{recursive:true,force:true})}
    },100_000)

    it('missing, foreign-owner, and changed content pins all fail before output or dispatch',async()=>{
      const root=await mkdtemp(join(tmpdir(),'p2-safe-cli-'))
      try{const f=await fixture(root),a=await manifest(root,f)
        for(const label of ['missing','owner','digest']){
          const spec=structuredClone(a.object)
          if(label==='owner')spec.ownerModel='guest'
          if(label==='digest')spec.groups[0]!.games[0]!.traceSha256='0'.repeat(64)
          await writeJson(a.path,spec)
          const r=await invoke(root,f,label,['--turns','3','--replay-search','on',...(label==='missing'?[]:['--replay-manifest',a.path])],'capture')
          expect(r.code,r.detail).toBe(1);expect(r.requests).toEqual([]);expect(await readdir(root)).not.toContain(label)
        }
      }finally{await rm(root,{recursive:true,force:true})}
    },250_000)
  })
}
