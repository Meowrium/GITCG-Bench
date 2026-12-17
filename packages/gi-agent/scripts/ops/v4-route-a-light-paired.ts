// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import '@gi-tcg/core/builder'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { loadPortfolioWithValidation } from '../../src/runtime/plan-oneshot/portfolio.js'
import { behaviorIdOf } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import { mulberry32Of } from '../../src/runtime/plan-oneshot/evolution/v3-population-cycle.js'

const pkg = resolve(import.meta.dirname, '../..')
const args = process.argv.slice(2)
assert.ok(args.length === 0 || (args.length === 2 && args[0] === '--run' && ['01','02'].includes(args[1]!)), 'expected --run 01 or --run 02')
const root = join(pkg, `output/v4-route-a-paid-light-repository-${args[1] ?? '01'}`)
const read = async (p: string) => JSON.parse(await readFile(p, 'utf8'))
const arms = ['v3-me-mental','v4-me-mental']
const scores: Record<string, number> = {win: 1, draw: 0.5, loss: 0}
const mean = (xs: number[]) => xs.reduce((a,b)=>a+b,0)/xs.length
const summary = (xs: number[]) => ({games:xs.length, wins:xs.filter(s=>s===1).length, draws:xs.filter(s=>s===0.5).length, losses:xs.filter(s=>s===0).length, rate:mean(xs)})
async function inspect(arm: string) {
  const dir = join(root,arm)
  if (!existsSync(join(dir,'inputs/manifest.json'))) return {arm, state:'not-started'} as const
  const cfg = await read(join(dir,'inputs/manifest.json'))
  const g = cfg.rounds
  assert.equal(g,1)
  if (!existsSync(join(dir,`checkpoint-g${g}.json`)) || !existsSync(join(dir,'training-summary.json'))) return {arm, state:'no-completed-final-rating'} as const
  const cp = await read(join(dir,`checkpoint-g${g}.json`))
  if (cp.ratedPhase !== 'published') return {arm, state:'no-final-published-rating',phase:cp.ratedPhase} as const
  const mfPath=resolve(cp.ratedPath)
  assert.ok(!relative(dir,mfPath).startsWith('..'))
  const {portfolio} = await loadPortfolioWithValidation(mfPath)
  const manifest = await read(mfPath)
  const layers = [{route:'general',plan:await read(join(dirname(mfPath),manifest.generalPlan))}]
  assert.equal(behaviorIdOf(layers,cfg.runConfig),cp.behaviorId)
  for(const s of manifest.singles) layers.push({route:`single:${s.label}`,plan:await read(join(dirname(mfPath),s.planRef))})
  assert.equal(behaviorIdOf(layers,cfg.runConfig),cp.ratedHash)
  const opponents = new Map<string,string>()
  for (const o of [...cfg.publicOpponents,...cfg.evolutionOpponents.flatMap((x: {opponents: unknown[]})=>x.opponents)]) opponents.set(o.deckCode,o.id)
  assert.equal(opponents.size,3)
  const poolConfig = await read(join(dir,'inputs/seed-pools.json'))
  const per = cfg.crn.gamesPerOpponentPerRound
  assert.equal(per,8)
  const seeds:number[]=poolConfig.pools.find((p:{id:string; role:string})=>p.id===`V${g}`&&p.role==='rating').rawSeeds.slice(0,per/2)
  const byKey: Record<string,number> = {}, routes:Record<string,number>={}
  const ratings=join(dir,`g${g}`,'rating')
  for(const batch of await readdir(ratings,{withFileTypes:true})) {
    if(!batch.isDirectory()) continue
    for(const gp of await readdir(join(ratings,batch.name),{withFileTypes:true})) {
      if(!gp.isDirectory() || !/^game-\d+$/.test(gp.name)) continue
      const t=await read(join(ratings,batch.name,gp.name,'plan_trace.json'))
      assert.equal(t.seedPool.poolId,`V${g}`);assert.equal(t.seedPool.pool,'rating');assert.ok(seeds.includes(t.seed));assert.ok([0,1].includes(t.side))
      const enemy=t.deckCodes[1-t.side];assert.equal(t.deckCodes[t.side],cfg.deckCode)
      const opponent = opponents.get(enemy);assert.ok(opponent)
      const single=portfolio.singles.find(x=>x.opponentDeckCode===enemy)
      assert.equal(t.portfolioId,portfolio.portfolioId);assert.equal(t.routing,single?`single:${single.label}`:'general-only');assert.equal(t.executedPlanId,single?.planId??portfolio.generalId)
      const key=`${opponent}:${t.seed}:${t.side}`;assert.ok(!(key in byKey));assert.ok(Object.hasOwn(scores,t.summary.result));byKey[key]=scores[t.summary.result]!;routes[t.routing]=(routes[t.routing]??0)+1
    }
  }
  assert.equal(Object.keys(byKey).length,opponents.size*per)
  return {arm,state:'published',seeds,byKey,portfolioId:portfolio.portfolioId,ratedHash:cp.ratedHash,routes} as const
}
const results=await Promise.all(arms.map(inspect))
const [a,b]=results
function paired(){
  if(a?.state!=='published'||b?.state!=='published')return null
  const aa=a.byKey,bb=b.byKey,seeds=a.seeds
  assert.deepEqual(seeds,b.seeds);assert.deepEqual(Object.keys(aa).sort(),Object.keys(bb).sort())
  const opps=[...new Set(Object.keys(aa).map(x=>x.split(':')[0]!))].sort()
  const rng=mulberry32Of(20261209)
  const draws=Array.from({length:10_000},()=>seeds.map(()=>Math.floor(rng()*seeds.length)))
  function report(os:string[]){
    const ks=seeds.map(seed=>os.flatMap(o=>[0,1].map(side=>`${o}:${seed}:${side}`)))
    const deltas=ks.map(k=>mean(k.map(i=>bb[i]!-aa[i]!)))
    const boot=draws.map(d=>mean(d.map(i=>deltas[i]!))).sort((x,y)=>x-y)
    return {v3:summary(ks.flat().map(i=>aa[i]!)),v4:summary(ks.flat().map(i=>bb[i]!)),delta:mean(deltas),interval95:[boot[249],boot[9749]],rawSeedDeltas:deltas}
  }
  return {sign:'V4 minus V3',resamples:10000,rngSeed:20261209,unit:'raw seed, all opponents and both seats together',overall:report(opps),opponents:Object.fromEntries(opps.map(o=>[o,report([o])]))}
}
console.log(JSON.stringify({schema:'route-a-light-paired/1',arms:results,paired:paired()},null,2))
