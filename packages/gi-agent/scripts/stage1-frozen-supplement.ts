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

import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DICE_TYPE_NAMES, type PlanTraceEntry, type PlanTraceFile } from "../src/runtime/plan-oneshot/trace.js"
import type { PbViewState } from "../src/runtime/plan-oneshot/fields.js"
import { FROZEN_COMBO, STAGE1_INVENTORY_ROOT as root, STAGE1_INVENTORY_SEEDS, STAGE1_OPPONENTS, stage1TerminalView, verifyStage1Freeze, type Stage1Pair } from "./stage1-frozen-pair.js"

function count(t: Record<string, number>, k: string | number, n = 1) { t[k] = (t[k] ?? 0) + n }
const histogram = () => ({} as Record<string, number>)
const visible = (e: PlanTraceEntry | undefined) => e?.stateSignature ? JSON.parse(e.stateSignature) as PbViewState : undefined
const intentTag = (e?: PlanTraceEntry) => e?.intent ? `${e.intent.layer ?? "unknown-layer"}:${e.intent.id ?? "none"}` : "not-recorded"

/** Omni offsets typed deficits once. VOID costs dice but no color; ENERGY is never counted as dice. */
export function rerollGap(dice: readonly string[] | undefined, costs: readonly {type:number;count:number}[] | undefined) {
  if (!dice || !costs || !dice.every(d => (DICE_TYPE_NAMES as readonly string[]).includes(d) && d !== "unspecified")) return null
  const needed = Array<number>(10).fill(0), have = Array<number>(9).fill(0)
  for (const d of dice) have[(DICE_TYPE_NAMES as readonly string[]).indexOf(d)]++
  for (const {type,count} of costs) {
    if (!Number.isInteger(type) || type < 0 || type > 9 || type === 8 || !Number.isInteger(count) || count < 0) return null // same-color cost not approximated
    needed[type] += count
  }
  const totalDice = needed.slice(0,8).reduce((a,b) => a+b, 0), totalGap = Math.max(0,totalDice-dice.length)
  const missing = needed.slice(1,8).reduce((sum,n,i) => sum + Math.max(0,n-have[i+1]),0)
  const elementalGap = Math.max(0,missing-have[8])
  return { totalDice, energy:needed[9], totalGap, elementalGap, diceGap:Math.max(totalGap,elementalGap), typedNeed:Object.fromEntries(DICE_TYPE_NAMES.slice(1,8).map((k,i) => [k,needed[i+1]]).filter(([,n]) => Number(n)>0)), omni:have[8] }
}
export function replacementSource(e: PlanTraceEntry) {
  if (e.method !== "chooseActive" || e.round < 1 || e.candidateCount < 2) return null
  return e.defeatReplacement?.source ?? (e.matchedRule?.scope === "opening" ? "legacy_opening" : e.fallbackPolicy === "first_candidate" ? "first_candidate" : "unknown")
}
const emptyGap = () => ({ rolls:0, known:0, withGap:0, elementalShort:0, totalShort:0, noSkill:0, otherUnknown:0 })
const column = <T>(table: Record<string,T>, key: string|number, fresh: () => T) => table[key] ??= fresh()
async function supplement() {
  const { portfolio } = await verifyStage1Freeze()
  const audit = JSON.parse(await readFile(join(root,"inventory.json"),"utf8")) as {ownCardSets: Record<string, number[]>}
  const pairs: Stage1Pair[] = JSON.parse(await readFile(join(root,"pairs.json"),"utf8"))
  assert.deepEqual(pairs.map(p => [p.opponent,p.seed]), STAGE1_OPPONENTS.flatMap(o => STAGE1_INVENTORY_SEEDS.map(s => [o,s])))
  const replacements: Record<string,Record<string,number>> = {first_candidate:{},legacy_opening:{},onDefeatChooseActive:{},unknown:{}}
  const gapTotal=emptyGap(), gapRounds:Record<string,ReturnType<typeof emptyGap>>={}, gapIntents:typeof gapRounds={}, gapHistogram=histogram(), gapSkills:typeof gapRounds={}
  const cardStats:Record<string,{discard:number;coreDiscard:number;seenInstances:number;retainedCrossRound:number;terminalCopies:number;usedNext2SameDef:number;referencedByActiveIntent:number}>={}
  const card = (id:number) => column(cardStats,id,()=>({discard:0,coreDiscard:0,seenInstances:0,retainedCrossRound:0,terminalCopies:0,usedNext2SameDef:0,referencedByActiveIntent:0}))
  const examples:Record<string,unknown[]>={}
  const example=(kind:string, point:unknown) => { const group=examples[kind]??=[]; if (group.length < 2) group.push(point) }
  const late:Record<string,{plays:number;terminalSameRound:number;round3plus:number;round3plusTerminal:number}>={}
  let multi=0, terminalBoards=0, missingHandViews=0, skippedRound0=0, allDiscards=0, unknownDiscard=0, gapEnergyKnown=0, gapEnergyShort=0, noIntent=0
  for (const p of pairs) for (const s of p.seats) {
    const t:PlanTraceFile = JSON.parse(await readFile(join(root,s.tracePath),"utf8"))
    const terminal=await stage1TerminalView(join(root,s.gameDir),s.seat,s.winner)
    terminalBoards++
    const core = new Set(audit.ownCardSets[p.opponent])
    const state = t.entries.map(visible), own = state.map(v=>v?.player[s.seat])
    const base = {opponent:p.opponent,seed:p.seed,seat:s.seat}
    const seen=new Map<number,number>(), retained=new Set<number>()
    let prevHand:Map<number,number>|null=null, prevRound=-1
    for (const h of terminal.player[s.seat]!.handCard) if (core.has(h.definitionId)) card(h.definitionId).terminalCopies++
    const allIntents:Record<string,{id:string; rules?: {then?:{card_def_id?:number}}[] }[]>={}
    for(const layer of [{key:"general",plan:portfolio.general},...portfolio.singles.filter(x=>s.routing===`single:${x.label}`).map(x=>({key:`single:${x.label}`,plan:x.plan}))]){
      const nodes=(layer.plan as unknown as {intents?:typeof allIntents[string]}).intents ?? []
      allIntents[layer.key]=nodes
    }
    for (const [i,e] of t.entries.entries()) {
      const pt={...base,round:e.round,seq:e.seq}, a=e.chosen
      const source = replacementSource(e)
      if (source) { multi++; count(replacements[source],a?.targetDefId ?? "unknown"); example("replacement/"+source,{...pt,choices:e.candidateCount,target:a?.targetDefId??null}) }
      if(e.method==="rerollDice") {
        const next=t.entries.slice(i+1).find(n=>n.round===e.round && n.method==="action" && n.chosen?.actionCase==="useSkill")
        const id=next?.chosen?.skillDefId, intent=next?intentTag(next):"no-skill-this-round"
        const groups=[gapTotal,column(gapRounds,e.round,emptyGap),column(gapIntents,intent,emptyGap),column(gapSkills,id??"no-skill",emptyGap)]
        const dices=e.decisionView?.dice, gap=rerollGap(dices,next?.chosen?.actionIdentity?.requiredCost)
        for (const g of groups) { g.rolls++; if (!next) g.noSkill++; else if (!gap) g.otherUnknown++; else { g.known++; if(gap.diceGap>0)g.withGap++; if(gap.elementalGap>0)g.elementalShort++; if(gap.totalGap>0)g.totalShort++ } }
        if(!e.intent) noIntent++
        if(gap && next) {
          count(gapHistogram,gap.diceGap)
          const later=own[t.entries.indexOf(next)], caster=later?.character.find(c=>c.id===later.activeCharacterId), early=own[i]?.character.find(c=>c.id===caster?.id)
          let energyGap:number|null=null
          if (early) { energyGap=Math.max(0,gap.energy-early.energy); gapEnergyKnown++; if(energyGap>0)gapEnergyShort++ }
          example(gap.diceGap?"reroll/gap":"reroll/no-gap",{...pt,skillSeq:next.seq,skill:id,intent,dice:dices,required:next.chosen?.actionIdentity?.requiredCost,gap:gap.diceGap,energyGap})
        } else example("reroll/unknown",{...pt,why:next?"missing-cost-or-dice":"no-skill-this-round"})
      }
      if(e.round===0) { skippedRound0++;continue } // avoid mulligan swaps and setup snapshots
      const hand=own[i]?.handCard
      if(!hand) { missingHandViews++;prevHand=null }
      else {
        const current=new Map(hand.filter(h=>core.has(h.definitionId)).map(h=>[h.id,h.definitionId]))
        for(const [entity,id] of current){
          if (!seen.has(entity)) {seen.set(entity,id); card(id).seenInstances++}
          if(prevHand?.get(entity)===id && prevRound===e.round-1 && !retained.has(entity)) {retained.add(entity);card(id).retainedCrossRound++;example("retained/cross-round",{...pt,card:id,fromRound:prevRound})}
        }
        prevHand=current;prevRound=e.round
      }
      if(a?.actionCase==="elementalTuning") {
        allDiscards++
        if(!a.discardDefId) {unknownDiscard++;continue}
        const id=a.discardDefId, row=card(id);row.discard++
        const next2=t.entries.slice(i+1).filter(n=>n.method==="action" && n.round===e.round).slice(0,2)
        if(next2.some(n=>n.chosen?.actionCase==="playCard"&&n.chosen.cardDefId===id)) row.usedNext2SameDef++
        const node=allIntents[e.intent?.layer??""]?.find(n=>n.id===e.intent?.id)
        if(node?.rules?.some(r=>r.then?.card_def_id===id)) row.referencedByActiveIntent++
        if(core.has(id)){row.coreDiscard++;example("discard/keep-or-forbid",{...pt,card:id,intent:intentTag(e),next2:next2.map(n=>({seq:n.seq,action:n.chosen?.actionCase,card:n.chosen?.cardDefId,skill:n.chosen?.skillDefId}))})}
      }
      if(a?.actionCase==="playCard" && a.cardDefId===331802) {
        const row=column(late,a.cardDefId,()=>({plays:0,terminalSameRound:0,round3plus:0,round3plusTerminal:0})), same=e.round===terminal.roundNumber
        row.plays++;if(same)row.terminalSameRound++;if(e.round>=3){row.round3plus++;if(same)row.round3plusTerminal++}
        example(same?"delayed/terminal-same-round":"delayed/later-round",{...pt,card:a.cardDefId,endRound:terminal.roundNumber})
      }
    }
    const termCore=terminal.player[s.seat]!.handCard.filter(h=>core.has(h.definitionId))
    if(termCore.length)example("retained/terminal",{...base,round:terminal.roundNumber,seq:t.entries.at(-1)?.seq,source:"terminal board after last seq",card:termCore[0].definitionId,copies:termCore.length})
  }
  const sums={seenInstances:0,retainedCrossRound:0,terminalCopies:0,coreDiscards:0,nearNext2:0,activeIntentMention:0};for(const c of Object.values(cardStats)){sums.seenInstances+=c.seenInstances;sums.retainedCrossRound+=c.retainedCrossRound;sums.terminalCopies+=c.terminalCopies;sums.coreDiscards+=c.coreDiscard;sums.nearNext2+=c.usedNext2SameDef;sums.activeIntentMention+=c.referencedByActiveIntent}
  const supplemental={schema:"stage1-frozen-opportunities-detail/1",parentPortfolioId:FROZEN_COMBO.portfolioId,games:terminalBoards,
    replacement:{base:"仅非开局且至少2个候选的补位。无新字段时，以实际 opening 命中/first_candidate 追认来源（不猜第一位就是优先角色）。",denominator:multi,bySourceAndChosenDefId:replacements},
    reroll:{base:"每个重投RPC → 本回合本侧随后第一个实际技能；以该技能当时引擎requiredCost对照重投前骰面。后见代理，不是计划指定的下一招：中间可能打牌/切人/调和/减费。按实际技能拍的层:意图分层，none为显式无意图。重投时是否有意图、实际重投骰和应保留组合未知。",counts:"rolls=known+noSkill+otherUnknown；withGap计牌价与开局手骰不符，非失误。elementalShort已扣万能、totalShort包括杂色需求、能量另列。",rerollIntentNotRecorded:noIntent,totals:gapTotal,byRound:gapRounds,byActualSkillIntent:gapIntents,bySkillDefId:gapSkills,requiredExtraDiceHistogram:gapHistogram,energy:{known:gapEnergyKnown,short:gapEnergyShort}},
    cards:{base:"key=本局路由树 any opening.mulligan.keep.cardDefId 或任一 tuning.discard.forbid_def_ids。不用 reason/对手手牌。",denominators:{games:terminalBoards,totalChosenTuning:allDiscards,unknownDiscard,missingOwnHandStates:missingHandViews,omittedSetupDecisionStates:skippedRound0},definitions:{seenInstances:"该牌为key且R1+己方决策时在手的实例，逐局去重",retainedCrossRound:"相邻己侧决策快照跨连续轮同一在手key实例；每局每实例只计一次。不是应当使用或使用无效的判据",terminalCopies:"终局引擎棋盘按本人视角读取仍在手key副本（含最后决策之后新抽入），不是损失或所有可能的保留机会",usedNext2SameDef:"当轮调和后两次己方行动实际打出同号其他副本；近端需求代理，不能证明该次弃错",referencedByActiveIntent:"当前记录的意图层的rules任一then.card_def_id引用被弃牌号；不判条件可达或应命中",late:"延迟牌331802的实际出牌中，对局在该轮终局的子集；不表示当时能预知终局；第三轮后仅作描述"},totals:sums,byDefId:cardStats,delayed:late},examples}
  await writeFile(join(root,"supplement.json"),JSON.stringify(supplemental,null,2)+"\n",{flag:"wx"})
  console.log(JSON.stringify({multi,gapTotal,sums,late,terminalBoards}))
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) await supplement()
