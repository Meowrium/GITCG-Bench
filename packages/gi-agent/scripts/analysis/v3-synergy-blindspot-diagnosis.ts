// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY, without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, statfsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DamageType, Reaction } from '@gi-tcg/core/builder'
import { deriveGameSeeds, type DeckConfig } from '@gi-tcg/core'
import getData from '@gi-tcg/data'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import { SandboxRunner } from '../../src/sandbox/runner.js'
import { PlanPlayerIO } from '../../src/runtime/plan-oneshot/plan-player-io.js'
import { cardCountMapOf } from '../../src/runtime/plan-oneshot/fields.js'
import { normalizePlanNumericFields } from '../../src/runtime/plan-oneshot/validate.js'
import type { AnyGamePlanV1V2 as Plan } from '../../src/runtime/plan-oneshot/game-plan-v2.js'
import { seedPoolReservationErrors } from '../../src/runtime/plan-oneshot/seed-pools.js'
import { emptyV3History, appendV3History, historyForModel } from '../../src/runtime/plan-oneshot/evolution/v3-population-history.js'
import { v3OwnDeckFaces } from '../../src/runtime/plan-oneshot/cli/run-plan-author.js'

const self = fileURLToPath(import.meta.url)
const out = 'output/v3-synergy-blindspot-diagnosis-20261225'
const author = 'output/v3-then-fallbacks-author-20261224'
const roots = ['output/v3-phase3-ablation-20261222/out/prob-ctrl','output/v3-prob-tool-stage3-rerun-20261221/out/v3-me-tool-prob']
const version = 'v4.0.0'
const read = <T>(path:string):T => JSON.parse(readFileSync(path,'utf8')) as T
const paths = [...roots.flatMap(root=>Array.from({length:4},(_,i)=>`${root}/g0/proposal/candidate-${i}/plans/general.g0i${i}.json`)), ...['ctrl','then-fallbacks'].flatMap(a=>Array.from({length:6},(_,i)=>`${author}/plans/${a}/leilang/seed-${301+i}/plan.json`))]
const refs = ['train','pub-a','pub-b'].map(name=>`${roots[0]}/inputs/ref-${name}.json`)
const seeds = Array.from({length:24},(_,i)=>1700400001+i)
export function guard(raw:number[]) {
  const prev:number[]=[]
  for(const seed of raw){
    assert(seeds.includes(seed))
    assert.deepEqual(seedPoolReservationErrors({schema:'seed-pools/1',deriveVersion:1,frozenAt:'2026-12-22T00:00:00Z',rotation:[],pools:[{id:'E3',role:'evidence',round:3,visibleArtifacts:[],rawSeeds:prev,derivedSeeds:prev.map(s=>deriveGameSeeds(s))}]},[{label:'E3',seeds:[seed]}]),[])
    prev.push(seed)
  }
}
const slots = refs.flatMap((_,ref)=>seeds.slice(0,ref?16:24).flatMap(seed=>([0,1] as const).map(seat=>({ref,seed,seat}))))
function referenceChecks(){
  const stages=['quick/quick-train-train','confirm/confirm-train-train','public-refs/public-train-pub-a','public-refs/public-train-pub-b']
  return roots.map(root=>{
    const {behaviorId}=read<{behaviorId:string}>(`${root}/checkpoint-g2.json`)
    assert.match(behaviorId,/^[a-f0-9]{64}$/)
    return stages.flatMap((stage,i)=>{
      const dir=`${root}/g3/candidates/${behaviorId}/${stage}`
      const batch=read<{gameVersion:string,seedPool:{poolId:string,pool:string},perGame:{seed:number,planSide:number,winner:number|null,derivedSeeds:unknown}[]}>(`${dir}/summary.json`)
      assert.equal(batch.gameVersion,version)
      assert.equal(batch.seedPool.poolId,'E3')
      assert.equal(batch.seedPool.pool,'evidence')
      const ref=Math.max(0,i-1)
      assert.equal(read<Plan>(`${dir}/plan.side1.json`).planId,read<Plan>(refs[ref]!).planId)
      return batch.perGame.map(g=>{
        assert.deepEqual(g.derivedSeeds,deriveGameSeeds(g.seed))
        return {seed:g.seed,seat:g.planSide,ref,win:Number(g.winner===g.planSide)}
      })
    }).map(({win,...slot},i)=>{
      assert.deepEqual(slot,slots[i])
      return win
    })
  })
}
async function play(plan:Plan,opponent:Plan,data:ReturnType<typeof getData>,{seed,seat}:typeof slots[number]){
  const plans = [plan,opponent]
  const decks = plans.map(p=>DEFAULT_ASSETS_MANAGER.decode(p.context.deckCode) as DeckConfig)
  const derivation=deriveGameSeeds(seed)
  const ios=plans.map((p,i)=>{
    const side=i===0?seat:seat===0?1:0
    return new PlanPlayerIO({plan:p,side,layered:i===0,evolutionV3:i===0,gameData:data,opponentDeckCards:cardCountMapOf(decks[1-i]!.cards),searchSeed:derivation.seeds.search,trace:{planId:p.planId,parentPlanId:p.parentPlanId,side,opponentPolicy:'plan',seed,gameVersion:version,deckCodes:[plans[seat]!.context.deckCode,plans[1-seat]!.context.deckCode]}})
  })
  const active=new Set<number>()
  const q:number[]=[]
  let sc=0,ice=0,physical=0,e=0,first=0,b=0,overlap=0,full=0,plain=0,chain=0,razor=0
  let talent:boolean|undefined
  const errors:string[]=[]
  const {winner}=await new SandboxRunner().runOne([decks[seat]!,decks[1-seat]!],data,[ios[seat]!,ios[1-seat]!],{seed,seedDerivation:derivation,versionBehavior:version,replayVersion:version,onIoError:x=>errors.push(JSON.stringify(x)),onPause(state,mutations){
    const p=state.players[seat]
    const r=state.roundNumber
    if(p.activeCharacterId && !first){
      first=p.characters.find(c=>c.id===p.activeCharacterId)!.definition.id
      talent=p.hands.some(c=>c.definition.id===211041)
    }
    if(r===1 && p.characters.some(c=>c.definition.id===1405 && c.variables.energy===3)) full=1
    const shield=p.combatStatuses.some(s=>s.definition.id===114053)
    const frost=p.combatStatuses.some(s=>[111041,111042].includes(s.definition.id))
    if(frost){
      active.add(r)
      if(shield) overlap=1
    }
    for(const m of mutations){
      if(m.type==='pushRoundSkillLog' && p.characters.some(c=>c.id===m.caller.id)){
        if(m.skillId===14053) q.push(r)
        if(m.skillId===11042){
          e++
          if(p.combatStatuses.some(s=>s.definition.id===111041)) plain++
        }
        if(m.caller.definition.id===1402) razor++
        if(r===1 && [14051,14052].includes(m.skillId)) b++
      }
      if(m.type==='pushPhaseReactionLog' && m.reactionEvent.viaWho===seat && m.reactionEvent.type===Reaction.Superconduct){
        sc++
        if(shield && frost) chain++
      }
      if(m.type==='pushPhaseDamageLog' && m.damageEvent.sourceWho===seat){
        const d=m.damageEvent.damageInfo
        if(d.isSkillMainDamage && [11041,14021,14051].includes(d.via.definition.id)){
          if(d.type===DamageType.Cryo) ice++
          if(d.type===DamageType.Physical) physical++
        }
      }
    }
  }})
  assert.deepEqual(errors,[])
  assert(first && talent!==undefined)
  const actions=ios[0]!.getTraceFile().entries.map(x=>x.chosen)
  const direct=actions.filter(c=>c?.skillDefId===11042 && c.actionCase==='useSkill').length
  return {win:Number(winner===seat),first,talent,field:active.size,direct,e,sc,q,ice,physical,b,overlap,full,plain,chain,razor}
}
type Row=Awaited<ReturnType<typeof play>>
type Act={action_case:string,skill_def_id?:number,skill_type?:string,target?:number,card_def_id?:number}
type Rule={priority:number,when?:unknown[],then:Act,thenFallbacks?:{then:Act}[]}
type Block={id:string,entry_when?:unknown[],rules:Rule[],next?:{condition:unknown[],to:string}[]}
type Tree={opening:{chooseActive:{characterDefId:number,when?:unknown[]}[]},rules:Rule[],intents:Block[],phases:Block[]}
const str=JSON.stringify
export function structure(t:Tree){
  const opening=t.opening.chooseActive.map(({characterDefId,when})=>({characterDefId,when}))
  const food:string[]=[],e:string[]=[],q:string[]=[],generic:string[]=[],links:string[]=[],switches:string[]=[]
  const gated:string[]=[],foodSwitch:string[]=[],fieldReads:string[]=[]
  const blocks=[{id:'global',rules:t.rules},...t.phases,...t.intents] as Block[]
  for(const block of blocks){
    const isFood=/food|mint|roll/i.test(block.id)||str(block.entry_when??[]).includes('333008')
    if(isFood){
      food.push(block.id)
      for(const edge of block.next??[]) if(/talent|chong|frost|field/i.test(edge.to)||/\b(1104|111041|111042)\b/.test(str(edge.condition))) links.push(`${block.id}→${edge.to}`)
    }
    for(const rule of block.rules){
      const gates=str([block.entry_when,rule.when])
      const conditions=(rule.when??[]) as {field?:string,op?:string,value?:unknown}[]
      const has=(id:number)=>conditions.some(c=>c.field==='self.active.defId'&&c.op==='=='&&c.value===id)
      for(const [i,a] of [rule.then,...(rule.thenFallbacks??[]).map(x=>x.then)].entries()){
        const key=`${block.id}:${rule.priority}${i?`f${i}`:''}`
        if(a.action_case==='switchActive' && a.target===1104) switches.push(key)
        if(isFood && a.action_case==='switchActive') foodSwitch.push(`${key}:${a.target??'*'}`)
        if(/11104[12]/.test(gates)) fieldReads.push(key)
        if(isFood && (a.target===1104||a.skill_def_id===11042||/11104[12]/.test(gates))) links.push(key)
        if(a.action_case!=='useSkill') continue
        if(a.skill_def_id===11042 || (!a.skill_def_id && a.skill_type==='elemental_skill' && has(1104))){
          if([...(block.entry_when??[]),...conditions].some(x=>{
            const c=x as {field?:string,op?:string,value?:unknown}
            return /211041|equipped\.talent|talent_cast/.test(c.field??'') && (c.op==='!='?c.value===false:c.value===true||c.value===1)
          })) gated.push(key)
          else e.push(key)
        }
        else if(a.skill_def_id===14053 || (!a.skill_def_id && a.skill_type==='burst' && has(1405))) q.push(key)
        else if(!a.skill_def_id && ['elemental_skill','burst'].includes(a.skill_type??'')) generic.push(`${key}:${a.skill_type}`)
      }
    }
  }
  return {opening,beidou:opening.some(x=>x.characterDefId===1405),talent:opening.some(x=>x.characterDefId===1104 && str(x.when??[]).includes('211041')),food,e,gated,q,generic,links,switches,foodSwitch,fieldReads}
}
function historyAudit(root:string){
  let history=emptyV3History()
  for(const file of readdirSync(`${root}/history`).filter(x=>/^event-\d+\.json$/.test(x)).sort()){
    const event=read<Parameters<typeof appendV3History>[1]>(`${root}/history/${file}`)
    if(event.generation===3 && !(event.kind==='evaluated' && event.phase==='quick')) break
    history=appendV3History(history,event)
  }
  const view=historyForModel({history,generation:3})
  const {section}=view
  const terms=['211041','11042','14053','111041','111042','114053','初始持续回合','超导','superconduct','重华叠霜','Beidou','北斗']
  const counts=Object.fromEntries(terms.map(x=>[x,section.toLowerCase().split(x.toLowerCase()).length-1]))
  const quick=history.events.filter(x=>x.generation===3)
  assert.equal(quick.length,4)
  const metrics=[...new Set(history.events.flatMap(x=>x.kind==='evaluated'?Object.keys(x.metrics??{}):[]))]
  const insight=read<{convergence:string,blindSpots:string[]}>(`${root}/g3/me/insight/meta-insight.g3.json`)
  return {events:history.events,me:{root,count:history.events.length,counts,metrics,section,withheld:view.withheld,convergence:insight.convergence,mentionsSC:/超导|superconduct/i.test(str(insight))}}
}
type Total={wins:number,games:number,draws:number}
function archive(root:string){
  const {events,me}=historyAudit(root)
  const champion=read<{behaviorId:string}>(`${root}/checkpoint-g0.json`).behaviorId
  const candidates=events.flatMap(event=>{
    if(event.kind!=='evaluated'||event.phase!=='quick'||event.generation!==0) return []
    const id=event.candidateId
    const dir=`${root}/g0/candidates/${id}`
    const batch=(p:string)=>read<Total & {planId:string}>(`${dir}/${p}/summary.json`)
    const a=batch('quick/quick-train-train')
    const c=events.find(x=>x.kind==='evaluated'&&x.generation===0&&x.phase==='confirm'&&x.candidateId===id)
    const b=c?batch('confirm/confirm-train-train'):{games:0,wins:0,draws:0}
    const wins=a.wins+b.wins,games=a.games+b.games,draws=a.draws+b.draws
    const score=c?.kind==='evaluated'?c.score:null
    const parent=events.some(x=>x.generation===1&&x.kind==='evaluated'&&x.candidateId===id)
    return [{id,planId:a.planId,quick:event.score,score,wins,games,draws,parent,champion:id===champion,rate:wins/games}]
  }).sort((a,b)=>(b.score??-1)-(a.score??-1)||b.wins-a.wins||a.id.localeCompare(b.id))
  assert(candidates[0]?.champion && candidates.length===4)
  return {me,candidates:candidates.map((x,i)=>({...x,rank:x.score===null?null:i+1,reason:x.champion?'终评第一':!x.parent?'未进下一代父池':i<2?'前二':'异构槽'}))}
}
async function audit(){
  const arms=roots.map(archive)
  const records=Object.values(read<{plans:Record<string,{planId:string,group:string,refs:Record<string,Total>}>}>(`${author}/analysis/evaluation.json`).plans)
  const faces=await v3OwnDeckFaces(read<Plan>(paths[0]!).context.deckCode,version)
  const lines=faces.split('\n').filter(x=>/211041|11042|14053|111041|111042|114053/.test(x))
  const trees=paths.map((path,i)=>{
    const t=read<Tree & Plan>(path)
    const prefix=i<8?path.replace(/plans\/general.*$/,'stages/general/draft.json'):path
    const prompt=readFileSync(`${prefix}.prompt.txt`,'utf8')
    const route=read<{submission:{mainAxis:Axis,branches:Axis[]}}>(`${prefix}.route-compare.json`).submission
    type Axis={id:string,actions:{defId:number}[]}
    const axes=[route.mainAxis,...route.branches].map(a=>({id:a.id,ids:a.actions.map(x=>x.defId).filter(Number.isInteger)}))
    const selection=arms[Math.floor(i/4)]?.candidates.find(x=>x.planId===t.planId)
    const record=records.find(x=>x.group==='leilang'&&x.planId===t.planId)
    const parts=Object.values(record?.refs??{})
    const wins=selection?.wins??parts.reduce((s,r)=>s+r.wins,0)
    const games=selection?.games??parts.reduce((s,r)=>s+r.games,0)
    assert(games>0)
    const label=i<4?`C${i}`:i<8?`P${i-4}`:`${i<14?'A':'F'}${301+(i-8)%6}`
    const three=axes.some(x=>x.ids.filter(id=>[14051,14052].includes(id)).length>=3)
    const ramp=axes.some(x=>x.ids.filter(id=>[14051,14052,331402].includes(id)).length>=3 && x.ids.includes(14052))
    return {label,path,planId:t.planId,selection,wins,games,rate:wins/games,axes,three,ramp,structure:structure(t),promptHasTalent:prompt.includes('初始持续回合+1'),faceMatch:lines.map(l=>prompt.includes(l.trim()))}
  })
  return {trees,lines,history:arms.map(a=>a.me)}
}
async function simulate(){
  const data=getData(version)
  const enemies=refs.map(p=>read<Plan>(p))
  const offset=Number(process.argv[3])
  const rows:Row[][]=[]
  for(const path of paths){
    const plan=normalizePlanNumericFields(read<Plan>(path))
    const games:Row[]=[]
    for(const slot of slots.filter((_,i)=>i%4===offset)) games.push(await play(plan,enemies[slot.ref]!,data,slot))
    rows.push(games)
    if(!offset) console.log(plan.planId,games[0])
  }
  process.send!(rows)
}
const sum=(xs:number[])=>xs.reduce((a,b)=>a+b,0)
const avg=(xs:number[])=>xs.length?sum(xs)/xs.length:null
export function correlate(x:number[],y:number[]){
  assert.equal(x.length,y.length)
  const rank=(xs:number[])=>xs.map(v=>xs.filter(z=>z<v).length+(xs.filter(z=>z===v).length+1)/2)
  const center=(xs:number[])=>xs.map(v=>v-avg(xs)!)
  const dot=(a:number[],b:number[])=>sum(a.map((v,i)=>v*b[i]!))
  function pearson(a:number[],b:number[]){
    const u=center(a),v=center(b)
    const d=Math.sqrt(dot(u,u)*dot(v,v))
    return d && new Set(a).size>1 && new Set(b).size>1?dot(u,v)/d:null
  }
  return {n:x.length,r:pearson(x,y),rho:pearson(rank(x),rank(y))}
}
export function metrics(rows:Row[]){
  const q=rows.flatMap(x=>x.q)
  const count=(f:(x:Row)=>boolean)=>rows.filter(f).length
  const mean=(f:(x:Row)=>number)=>avg(rows.map(f))
  const n=rows.length
  return {n,wins:sum(rows.map(x=>x.win)),win:mean(x=>x.win),field:mean(x=>x.field),plain:mean(x=>x.plain),direct:mean(x=>x.direct),sc:mean(x=>x.sc),burst:mean(x=>Number(x.q.length>0)),round:avg(q),ice:mean(x=>x.ice),physical:mean(x=>x.physical),overlap:mean(x=>x.overlap),chain:mean(x=>x.chain),casts:q.length,burstGames:count(x=>x.q.length>0),q2:count(x=>x.q.includes(2)),three:count(x=>x.b>=3),full:count(x=>!!x.full),threeQ:count(x=>x.b>=3 && x.q.includes(2)),fullQ:count(x=>!!x.full && x.q.includes(2)),joint:count(x=>x.b>=3 && x.q.includes(2) && x.chain>0 && x.plain>0),fieldGames:count(x=>x.field>0),plainGames:count(x=>x.plain>0),razorFirst:count(x=>x.first===1402),bFirst:count(x=>x.first===1405),razorSkill:mean(x=>x.razor),qHistogram:Object.fromEntries([...new Set(q)].map(r=>[r,q.filter(v=>v===r).length]))}
}
const fmt=(n:number|null)=>n===null?'—':n.toFixed(3)
async function publish(games:Row[][],ms:number){
  const a=await audit()
  assert.equal(games.length,20)
  const trees=a.trees.map((t,i)=>{
    const rows=games[i]!
    assert.equal(rows.length,112)
    return {...t,all:metrics(rows),without:metrics(rows.filter(x=>!x.talent)),withTalent:metrics(rows.filter(x=>x.talent)),byRef:refs.map((_,r)=>metrics(rows.filter((_,j)=>slots[j]!.ref===r)))}
  })
  const keys=['field','plain','direct','sc','burst','round','ice','physical','overlap','chain'] as const
  function correlations(group:typeof trees){
    return Object.fromEntries(keys.map(k=>{
      const subset=group.filter(x=>x.all[k]!==null)
      return [k,correlate(subset.map(x=>x.all[k]!),subset.map(x=>x.all.win!))]
    }))
  }
  const corr=correlations(trees),g0=correlations(trees.slice(0,8))
  const p=trees[4]!.without
  const noAuto=games[4]!.filter(x=>!x.talent && x.e===x.direct)
  const restricted=metrics(noAuto)
  const excess=games.flat().filter(x=>x.plain>x.direct).length
  const both=games[2]!.filter((_,i)=>!games[2]![i]!.talent && !games[4]![i]!.talent)
  const paired=[2,4].map(j=>metrics(games[j]!.filter((_,i)=>!games[2]![i]!.talent && !games[4]![i]!.talent)))
  const totals=metrics(games.flat()),no=metrics(games.flat().filter(x=>!x.talent))
  const source=refs.map(path=>({path,planId:read<Plan>(path).planId}))
  const matched=referenceChecks().map((wins,i)=>wins.filter((w,j)=>games[i===0?2:4]![j]!.win===w).length)
  const result={version,ms,concurrency:4,cny:0,pool:'E3',seeds,source,matched,totals,no,restricted,excess,paired,corr,g0,trees,faces:a.lines,history:a.history,slots,games}
  const table=(labels:string,rows:string[][])=>[labels,labels.split('|').map(()=>'---').join('|'),...rows.map(x=>x.join('|'))].join('\n')
  const report=`# 雷狼开局与跨角色联动审计 · 2026-12-25

## 完整组合在起草时就没有出现

两组 g0 共 8 棵树，没有一棵同时指定北斗首发、无天赋重云战技和北斗爆发。训练确实改变了单项策略的排名，但没有证据说它淘汰了已写好的完整组合。另 12 棵独立起草树也未同时具备三项。这里的“指定”指可定位的动作约束，不是作者说明或偶然执行。

工具组冠军 P0 换牌后无天赋的 ${p.n} 局里，雷泽首发 ${p.razorFirst} 局，平均使用雷泽主动技能 ${fmt(p.razorSkill)} 次；${p.fieldGames} 局见过冰领域，${p.plainGames} 局铺过普通领域，${p.burstGames} 局放过北斗爆发。不能把首发等同于全局只用雷泽。food_line 要求雷泽出战、持有 333008 且至少 6 骰；转往 talent_line 却要求持有 211041、重云存活且已出战、两次调和内可达 4 冰。这个转移本身不换人，整棵树也没有指定切到重云的动作。反向规则则有切回雷泽。通用战技和被迫换人仍可能让重云出手。

P0 这 ${p.n} 局没有一次 T2 北斗爆发。进一步排除重云战技执行数高于直接选择数的对局，以近似排除后来打出天赋的情况（不是全局未抽到证明）：剩 ${restricted.n} 局，${restricted.fieldGames} 局出现领域，局均超导 ${fmt(restricted.sc)} 次。两个冠军都没带天赋起手的相同 ${both.length} 个对局位置，C2 和 P0 分别有 ${paired.map(x=>x.q2).join('、')} 局 T2 爆发，状态共存率分别为 ${paired.map(x=>fmt(x.overlap)).join('、')}。这比单看首发更能说明早期配合的差异。

## 归档与训练筛选

C、P 分别为 prob-ctrl 和 v3-me-tool-prob，数字为候选目录序号。A、F 是 1A 的 ctrl、then-fallbacks，数字为作者种子。精确路径见 summary.json 的 trees[].path。g0 取各臂 g0/candidates/行为ID 下 quick 和 confirm 的 train 摘要，前 16 局加 32 局，非 64 局。各自历史的 evaluated.score 是归档分；公共参照不计入初代终评。A/F 从 ${author}/analysis/evaluation.json 的 plans 按 planId 合计 E1 三对手 112 局，不参与 g0 排名。归档胜率不能跨口径直接比较。

${table('树|planId|归档胜/局|胜率|初筛分|终评分|名次与去向',trees.map(t=>[t.label,t.planId,t.wins+'/'+t.games,fmt(t.rate),fmt(t.selection?.quick??null),fmt(t.selection?.score??null),t.selection?`${t.selection.rank} ${t.selection.reason}`:'独立起草']))}

8 棵均通过初筛。终评按训练得分、胜局、行为 ID 升序破同分（前两项降序）。前二加一个异构候选，第三席比较拓扑差异与早期指标，不保证是分数第三。用 checkpoint-g0 和 g1 复评记录核对冠军及父池。C0 的无天赋领域路线虽未夺冠，仍进父池；C2 北斗首发且写了充能与爆发，赢得对照组。P2 同样有北斗首发与爆发，排在 P0、P1 之后，仍进父池。P3 的 frost_field 要求已装备天赋，不能把它的落选解释成淘汰无天赋铺冰。依据：v3-population-cycle.ts 的 quickPoolOf、ranked0，v3-population-selection.ts 的 rankCore 和异构选择。

## 规则和路线声明

首发按匹配顺序列出，星号表示有天赋条件（F302 还要求没有 331402）。E 为明确 11042 或规则本身锁定重云的战技，分无天赋可用和依赖天赋两类；Q 同理指 14053。通用技能不算指定。检查全局、阶段、意图和 thenFallbacks；换云为指定换人规则数。食物列列出食物意图转移或直接关联，无意图记 —。三动看起草声明同一路线是否有三次北斗普攻或战技；“补能”表示两次加 331402，非三次技能。准备技 14054 不计玩家主动选择。声明不保证实际执行。

${table('树|首发|无天赋 E|天赋条件 E|Q|换云|食物衔接|三动声明',trees.map(({label,structure:s,three,ramp})=>[label,s.opening.map(x=>({1104:'云',1402:'泽',1405:'斗'}[x.characterDefId]??'?')+(x.characterDefId===1104&&s.talent?'*':'')).join('/'),s.e.join('、')||'—',s.gated.join('、')||'—',s.q.join('、')||'—',String(s.switches.length),s.links.join('、')||(s.food.length?'无':'—'),three?'是':ramp?'补能':'否']))}

没有食物意图直接换云。C1 和 P0 有通向天赋意图的边，不等于无天赋协同。A305 的食物声明含重云 E，A303 主路线也声明两次 E，但后者树中靠通用战技；F302 的 reaction_window 在多种反应中包含超导偏好，不指定先铺冰。A302 兼有两技能号，但 talent_lock 要求持牌且后续读 talent_cast。三动、满能和放 Q 须分开看。

## E3 配对实测

v4.0.0，4 worker，${totals.n} 局，模拟耗时 ${(ms/1000).toFixed(1)} 秒，费用 ¥0。固定同一组 train、pub-a、pub-b 参照（source），依次取 1700400001 起 24、16、16 个 E3 种子，各跑双座，共 48+32+32 局/树。只用 E3 白名单，逐个用 seedPoolReservationErrors 与此前 E3 原值和派生值查重；未读取 H，未做跨 H 比对。离线 PlanPlayerIO + SandboxRunner，不写整局轨迹。复算顺序为 games[树序][slots 序]，每条只含局级计数。

两臂 g3 冠军归档逐局核对：对手 planId、种子派生和座次相同，C2、P0 的胜/非胜分别与归档一致 ${matched[0]}/112、${matched[1]}/112。领域按暂停状态出现 111041 或 111042 的不同回合计，非整回合时长。普通铺冰是执行 11042 后该暂停点可见 111041 的次数，含刷新；主动 E 为直接选技能而非打牌，可含装备后重铺。超导按己方反应事件，不按伤害段；两名后台均可受伤时理论附加 1+2，非每次固定净赚 3。冰/物普攻按三个普攻的实际主伤类型，其他转化不计。Q 率为至少一次的局占比，回合按所有施放求均值。共存为同一暂停点同时有领域和 114053 的局占比，共存超导为该类暂停批次内的己方超导次数/局，不能证明触发来源。除胜局、比率、Q 回合外均为局均。

${table('树|胜/112|胜率|领域|普通铺冰|主动 E|超导|Q 率|Q 回合|冰普|物普|共存率|共存超导',trees.map(({label,all:m})=>[label,String(m.wins),fmt(m.win),...keys.map(k=>fmt(m[k]))]))}

换牌后无天赋共 ${no.n} 局，T1 北斗三动 ${no.three} 局、满能 ${no.full} 局，三动且 T2 Q 为 ${no.threeQ} 局，满能且 T2 Q 为 ${no.fullQ} 局。下表均限此子集，后续可能抽到天赋。没有要求不同树的换牌结果相同。分对手、持牌组及 Q 回合直方图另见 byRef、withTalent、without、qHistogram。

${table('树|局|北斗首发|T1 三动|T1 满能|T2 Q|三动且 T2 Q|普通铺冰局|共存率|超导/局',trees.map(({label,without:m})=>[label,...[m.n,m.bFirst,m.three,m.full,m.q2,m.threeQ,m.plainGames].map(String),fmt(m.overlap),fmt(m.sc)]))}

计数限制：${excess} 局普通领域计数高于直接选择 E 的次数。普通领域是按实际状态编号识别的普通版铺设，不是按技能的支付方式识别；两列不可互相替代。若把“非天赋”定义为玩家直接选 E 而非打天赋牌自动施放，应读主动 E 列。技能日志总数 e 和直接选择次数 direct 均保存在局级记录中。T1 满能按暂停时点曾见 3 能量计，T2 放 Q 还可能在该回合先补能。

## 树间相关不代表策略收益

按树计算 E3 综合胜率与同批局均指标的 Pearson r、Spearman ρ（并列取平均秩，常量和无施放回合不作零值）。样本少，共享种子、对手、牌组与起草条件，不能按独立观测推断显著性。长局提供更多铺冰和放 Q 机会，存活、先后手与其他规则均可能混杂。未做只改变协同的随机干预，不能据此断言专家路线提高胜率或保证 T2–T3 取胜。

${table('指标|全组 n|r|ρ|g0 n|r|ρ',keys.map(k=>[k,...[corr[k]!,g0[k]!].flatMap(x=>[String(x.n),fmt(x.r),fmt(x.rho)])]))}

20 棵树里，北斗爆发越早，胜率倾向越高；超导总数与胜率接近不相关。P2 的 E0 训练胜局比 P0 少 4 局，在 E3 综合反而多 2 局。对手构成和种子都变了，不能把逆序归因于单一因素。P2 虽常放爆发，但无天赋起手时状态共存率低于 C2；早放爆发和接上领域是不同问题。

## MetaInsight 看见的证据

两臂分别按文件名顺序从 emptyV3History 用 appendV3History 加入前 ${a.history.map(h=>h.count).join('、')} 个事件，到 g3 四项 quick 为止，排除之后的注入错误、子代与终评。historyForModel({ history, generation: 3 }).section 原文保存在 history[].section。按当前实现重建，非服务端请求抓包。v3-population-operator-ports.ts 的 metaInsight 只传去空白的 modelSection；未拼接 formatV3MetricPromptSection，因此没有后者的 AUC、区间、边界样例或公共事件表。

- g3：候选行为 ID、代、阶段、score、games 和 metrics；错误若有只给阶段及代码。g1–g2：冠军及原因、来源与父 ID、模块贡献及修改摘要、终评得分局数和指标、公开思路摘要与错误码；不含逐局动作。g0 仅留冠军 ID 和理由，候选的路线、原始规则和起草解释不再可见。
- 五组指标为首回合造成伤害、承伤、结束时出战血量、余骰、可用余骰。各有 measured、unavailable、measurableRate、mean、n，即可测数、不可测数、可测比例、均值与样本量。没有按角色的技能施放率、状态覆盖、反应频次、爆发时点、换人后收益或按开局拆分的胜率。
- 两段中 211041 分别出现 ${a.history.map(h=>h.counts['211041']).join('、')} 次，重华叠霜分别 ${a.history.map(h=>h.counts['重华叠霜']).join('、')} 次；11042、14053、领域和雷兽之盾编号、初始持续回合、超导及 superconduct 均未出现。描述里有角色与天赋，不等于有可比较的执行数据。两份 g3/me/insight/meta-insight.g3.json 分别判断 ${a.history.map(h=>h.convergence).join('、')}。C 指出北斗开局不变、提出按手牌改首发；P 指出首回合指标无法解释胜负并讨论尾骰、爆发意图和按对手改开局。均未明确诊断缺失的完整联动。

## 起草有卡面，但没有要求计算跨角色回报

本地 repository 模式调用 v3OwnDeckFaces，六条原文见 faces。8 份 g0 的 stages/general/draft.json.prompt.txt 中 ${trees.slice(0,8).filter(x=>x.faceMatch.every(Boolean)).length} 份逐条包含这六行。数据包 old_versions/v4.1.0.ts:126–165 的旧版定义为 4 冰，立即用重云 E，初始持续 +1，天赋领域 3 回合，普通领域 2 回合。T1 天赋可至 T3；北斗 Q 需 3 雷 3 能，雷兽之盾持续 2 回合、普攻后追加雷伤。卡面存在不代表正确理解，例如 A302 的规则理由误称 4 回合。

起草提示包含超导表、状态条件、跨行动标记和铺垫后执行规则。超导表用单数后台描述，未明确两名后台的总收益。v2-route-compare.ts 的多路线要求重点是共享前置动作、关键牌分支与 R1 骰账，并未强制逐轮比较状态持续期、换人成本和其他角色可触发次数。由此可以解释为何多分支仍可能围绕同一角色，但不能从这些记录认定提示词是唯一原因。

## 管线最小改动建议

1. 通用事件计数按拥有者、角色、技能类别、回合分桶。记录技能局覆盖与频次、首次爆发回合及未施放数、召唤物和出战状态的活跃回合占比、同时活跃率、反应类型次数与实际追加伤害。保留分母和不可测数，区分没有触发与没有观测。
2. 按首发、前几次主动技能、首换方向及关键资源可用性生成路线签名。汇总样本量、胜率、换人后两次行动的伤害与反应，以及状态建立后由另一角色触发的次数。压缩历史保留各代不同路线代表与零触发项，不只保留冠军。低频路线只报告计数。
3. g0 在合法首发与资源来源间分层，至少比较不依赖关键牌的路线和由不同角色建立、消费持续状态的路线。要求列出到状态结束的费用、能量、换人和可触发次数；用实际路线签名去重，不用意图名代替多样性。保留一个行为不同的候选再配对复评，不给特定机制固定加分。用同种子双座、只改一项规则的对照验证因果，以上建议不绑定牌组或编号。
`
  writeFileSync(`${out}/summary.json`,str(result))
  writeFileSync(`${out}/REPORT.md`,report)
}
async function main(){
  process.env.GI_TCG_AUTHOR_ASSETS='repository'
  globalThis.fetch=async()=>{throw Error('offline')}
  const disk=statfsSync('D:/')
  assert(disk.bavail*disk.bsize>=8*2**30)
  guard(seeds)
  if(process.argv[2]!=='--worker') assert(referenceChecks().every(w=>w.length===112))
  if(process.argv[2]==='--worker') return simulate()
  if(process.argv[2]==='--summarize'){
    const {games,ms}=read<{games:Row[][],ms:number}>(`${out}/summary.json`)
    return publish(games,ms)
  }
  if(process.argv[2]==='--inspect'){
    const a=await audit()
    console.log(a.lines,a.history.map(x=>[x.count,x.counts]))
    for(const t of a.trees){
      const {generic,...s}=t.structure
      console.log(t.planId,t.wins,t.games,t.selection?.rank,t.selection?.reason,str(s),str(t.axes))
    }
    return
  }
  const start=Date.now()
  assert.deepEqual(process.argv.slice(2),['--concurrency','4'])
  mkdirSync(out,{recursive:true})
  const shards=await Promise.all([0,1,2,3].map(i=>new Promise<Row[][]>((ok,fail)=>{
    const child=fork(self,['--worker',String(i)])
    let rows:Row[][]|undefined
    child.once('message',(msg:Row[][])=>{rows=msg})
    child.once('error',fail)
    child.once('exit',code=>code===0 && rows?ok(rows):fail(Error(`worker ${i}: ${code}`)))
  })))
  const games=paths.map((_,j)=>slots.map((_,i)=>shards[i%4]![j]![Math.floor(i/4)]!))
  await publish(games,Date.now()-start)
}
if(process.argv[1] && resolve(process.argv[1])===self) await main()
