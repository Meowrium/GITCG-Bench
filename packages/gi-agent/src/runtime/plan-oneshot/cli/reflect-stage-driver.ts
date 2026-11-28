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

import { appendFileSync, writeFileSync } from "node:fs"
import { lstat, writeFile, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { type GamePlanV1, type PlanSamplingMetaSource, planSamplingMetaOf } from "../game-plan-v1.js"
import { loadPortfolioWithValidation, validateStrictPlan } from "../portfolio.js"
import { applyPlanPatch, parsePlanPatchCommand, type PatchVerdict } from "../plan-patch.js"
import { applyReflectLineage } from "../plan-lineage.js"
import { collectRuleKeys } from "../rule-key.js"
import { runAgentLoop, type AgentLoopOptions } from "./agent-loop.js"
import { checkEvidenceHygiene } from "./evidence-extract.js"
import { assessArtifactQuality } from "./artifact-quality.js"
import { chatCompletion } from "./llm.js"
import { P1Attribution } from "./reflect-attribution.js"
import { selectors, resolveProjectedPatch } from "./reflect-rule-view.js"
import { assertCoherentDir, buildCoherent, buildReferenceCatalog, readCoherentJson, readCoherentOwnTrace, verifyExecutionFields } from "./reflect-coherent.js"
import { ruleVerdictCoverageIssues, scopedReviewCoverage } from "./reflect-integrity.js"
import { landPortfolioOutputs, type WorkingPortfolio } from "./reflect-portfolio.js"
import { checkReflectV4Inputs, claimReflectOutput, ReflectRawStrict } from "./reflect-raw-strict.js"
import type { parseP1Flags } from "./reflect-p1-options.js"
import { reflectStatsSection } from "./reflect-stats.js"

import type { parseP2Flags } from "./reflect-p2-options.js"
import { loadReplayIndex, type ReplayIndex, type ReplayScope } from "./replay-index.js"
import { beginReplayAccess, openReplaySession } from "./replay-session.js"

interface Options extends ReturnType<typeof parseP1Flags>, ReturnType<typeof parseP2Flags>, PlanSamplingMetaSource {
  runDirs: string[]; portfolio?: string; side: 0 | 1; out: string; round?: number
  reflectStats: boolean; reflectMetrics: boolean; reflectStrictValidation: boolean; reflectRepairOnce: boolean
  turns: number; maxPatchOps: number; thinking: boolean
}
const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x)
const problem = (s: string): never => { throw new Error(`P1 reflect: ${s}`) }
const safeToken = (s: string) => /^[a-zA-Z0-9_:.\-]{1,140}$/.test(s) && !/\.\.|oracle|opponent[_-]?(?:hand|deck)|opp\.hand/i.test(s)
const count = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null

interface RequestRow {stage:"diagnose"|"revise"|"final"|"repair"; elapsedMs:number|null; prompt:number|null; completion:number|null; reasoning:number|null; cached:number|null}
type Final = { working:WorkingPortfolio; reflection: Record<string,unknown> }

/** Closed P1 fork, before any legacy archive reader, module resolver or prompt builder. */
export async function runReflectStages(args: Options) {
  // Resolve the operator's boundary before opening any directory supplied by --run-dir.
  const unit=args.sourceAuthority
  if (args.replaySearch && (!args.replayManifest || !unit || args.round!==unit.targetRound)) problem("missing replay authorization")
  const replayScope=args.replaySearchScope??"same_model"
  const index=args.replaySearch && unit ? await loadReplayIndex(args.replayManifest!,{ownerModel:unit.model,ownerDeckIndex:unit.deckIndex,targetRound:unit.targetRound,scope:replayScope,side:args.side,runDirs:args.runDirs}) : undefined
  const endPrompt=index?beginReplayAccess("prompt","same_model"):undefined
  try {return await runAuthorizedStages(args,index,replayScope,endPrompt)} finally {endPrompt?.()}
}

async function runAuthorizedStages(args:Options,index:ReplayIndex|undefined,replayScope:ReplayScope,endPrompt:(()=>void)|undefined) {
  const unit=args.sourceAuthority
  const groups = []
  const seen = new Set<string>()
  for (const dir of args.runDirs) {
    await assertCoherentDir(dir)
    const key = await realpath(dir)
    if (seen.has(key)) problem("duplicate evidence directory")
    seen.add(key)
    // A replay index checks hygiene only inside its authorized group/game directories.
    if (!index && (await checkEvidenceHygiene(dir,"engine-only")).kind !== "ok") problem("evidence hygiene violation")
    const plan = await readCoherentJson<GamePlanV1>(dir,`plan.side${args.side}.json`)
    const summary = await readCoherentJson<Record<string,unknown>>(dir,args.side ? "summary.side1.json" : "summary.json")
    const checkPool = (pool: unknown) => {
      if (pool === undefined) return // Untagged legacy evidence is admitted by its parent and trace identities.
      if (!record(pool) || pool.pool !== "evidence" || (args.round !== undefined && pool.poolId !== `E${args.round}`)) problem("unexpected evidence pool or generation")
    }
    checkPool(summary.seedPool)
    if (summary.opponentRound !== undefined && (!Number.isSafeInteger(summary.opponentRound) || Number(summary.opponentRound)<0 || (args.round !== undefined && Number(summary.opponentRound)>=args.round))) problem("invalid opponent generation")
    if (!Array.isArray(summary.perGame)) problem("missing per-game evidence rows")
    for (const row of summary.perGame as unknown[]) {
      if (!record(row)) problem("invalid evidence row")
      else {
        checkPool(row.seedPool)
        if (row.source !== undefined && (!record(row.source) || !Number.isSafeInteger(row.source.opponentRound) || row.source.opponentRound !== summary.opponentRound)) problem("source generation mismatch")
      }
    }
    const archive = await readCoherentJson<{portfolioId?:string; routing?:unknown}>(dir,`portfolio.side${args.side}.json`)
    let verifiedSources: {relDir:string;opponentModel:string;opponentRound:number}[] | undefined
    // Detect aggregation from the summary schema as well as row provenance: stripping
    // source on all rows does not turn an aggregate into an original engine batch.
    const hasFingerprint = await lstat(join(dir,"evidence.fingerprint.json")).then(()=>true,e=>{if ((e as NodeJS.ErrnoException).code==="ENOENT") return false; throw e})
    if (hasFingerprint || summary.schemaVersion === 3 || args.sourceAuthority || (summary.perGame as unknown[]).some(row=>record(row) && row.source !== undefined)) {
      if (!args.sourceAuthority || !args.round || args.sourceAuthority.targetRound !== args.round) problem("grouped archives require explicit evidence owner model, deck index and target round")
      const fp=await readCoherentJson<Record<string,unknown>>(dir,"evidence.fingerprint.json")
      checkPool(fp.seedPool)
      if (summary.schemaVersion!==3 || fp.schemaVersion!==summary.schemaVersion || fp.portfolioId!==archive.portfolioId || fp.generalPlanId!==plan.planId || fp.opponentDeckIndex!==summary.opponentDeckIndex || fp.opponentRound!==summary.opponentRound || fp.totalGames!==summary.games || !Array.isArray(fp.sources) || !fp.sources.length) problem("group fingerprint mismatch")
      verifiedSources=(fp.sources as unknown[]).map(source=>{
        if (!record(source) || typeof source.relDir!=="string" || typeof source.opponentModel!=="string" || typeof source.opponentRound!=="number" || source.opponentRound!==summary.opponentRound) throw new Error("P1 reflect: invalid fingerprint source")
        return {relDir:source.relDir,opponentModel:source.opponentModel,opponentRound:source.opponentRound}
      })
    }
    groups.push({dir,label:basename(dir),plan,summary,archive,verifiedSources})
  }
  const manifest = resolve(args.portfolio!)
  await assertCoherentDir(dirname(manifest))
  if (!(await lstat(manifest)).isFile()) problem("unsafe parent manifest")
  const expected = {gameVersion:"v4.0.0",deckCode:groups[0]?.plan?.context?.deckCode ?? ""}
  // Strict loader also checks every referenced layer resolves within the parent manifest directory.
  const {portfolio} = await loadPortfolioWithValidation(manifest,{strict:expected})
  if (index && (index.ownerPortfolioId!==portfolio.portfolioId || index.ownerDeckCode!==expected.deckCode)) problem("parent differs from replay authorization")
  checkReflectV4Inputs(groups,portfolio)
  for (const g of groups) if (g.archive.portfolioId !== portfolio.portfolioId) problem("evidence archive does not match parent portfolio")
  if (args.round !== undefined && (!Number.isSafeInteger(args.round) || args.round < 0)) problem("invalid round")
  if (portfolio.singles.some(s=>!safeToken(s.label))) problem("unsafe single-layer identifier")
  const path = (s:string)=>join(args.out,s)
  const save = (name:string,data:unknown)=>writeFile(path(name),`${JSON.stringify(data,null,2)}\n`)
  const calls: RequestRow[] = []
  const persistCosts = (status:string) => {
    const stages = Object.fromEntries((["diagnose","revise","final","repair"] as const).map(stage=>{
      const rows = calls.filter(r=>r.stage===stage)
      const sum = (k:Exclude<keyof RequestRow,"stage">) => rows.some(r=>r[k]===null) ? null : rows.reduce((a,r)=>a+r[k]!,0)
      return [stage,{requests:rows.length,elapsedMs:sum("elapsedMs"),tokens:{prompt:sum("prompt"),completion:sum("completion"),reasoning:sum("reasoning"),cached:sum("cached")}}]
    }))
    writeFileSync(path("reflect.stages.json"),`${JSON.stringify({status,digestMode:args.digestMode,twoStage:args.reflectTwoStage,requests:calls.length,stages,calls},null,2)}\n`)
  }
  let claimed=false, replay:Awaited<ReturnType<typeof openReplaySession>>|undefined
  const started=Date.now()
  const replayCosts=(status:string)=>{
    const sum=(k:'prompt'|'completion'|'reasoning'|'cached')=>calls.some(r=>r[k]===null)?null:calls.reduce((a,b)=>a+(b[k]??0),0)
    return {status,requests:calls.length,elapsedMs:Date.now()-started,tokens:{prompt:sum('prompt'),completion:sum('completion'),reasoning:sum('reasoning'),cached:sum('cached')}}
  }
  try {
    const initial: WorkingPortfolio = {general:portfolio.general,singles:portfolio.singles.map(({label,opponentDeckCode,plan})=>({label,opponentDeckCode,plan}))}
    const safeGroups = groups.map((g,i)=>{
      const route=g.archive.routing
      const target=initial.singles.find(s=>route===`single:${s.label}`)
      if (!target && route!=="general-only") problem("evidence archive routing does not match parent")
      const resolvedParent={generalId:initial.general.planId,singles:initial.singles.map(s=>({label:s.label,planId:s.plan.planId,opponentDeckCode:s.opponentDeckCode}))}
      const expectedExecution = target ? {layer:"single" as const,planId:target.plan.planId} : {layer:"general" as const,planId:initial.general.planId}
      verifyExecutionFields(g.archive,resolvedParent,expectedExecution,target?.label??null)
      return {dir:g.dir,label:`group-${i+1}`,summary:g.summary,portfolioId:portfolio.portfolioId,ownDeckCode:expected.deckCode,verifiedSources:g.verifiedSources,
        expectedExecution,resolvedParent,historicalResolutionVerified:Object.hasOwn(g.archive,"resolved"),sourceAuthority:args.sourceAuthority,
        plan:{planId:g.plan.planId,context:{gameVersion:g.plan.context.gameVersion,deckCode:expected.deckCode},phases:g.plan.phases?.map(p=>({id:p.phaseId}))},
        singleLabel:target?.label??null,opponentDeckCode:target?.opponentDeckCode,knownOpponentDeckCodes:initial.singles.map(s=>s.opponentDeckCode)}
    })
    const catalog = args.digestMode === "stratified_coherent" ? await buildCoherent(safeGroups,args.side,{k:args.digestK,scope:args.digestScope}) : await buildReferenceCatalog(safeGroups,args.side)
    const attrib = args.reflectTwoStage ? new P1Attribution(catalog.refs,initial) : null
    const stats = args.reflectStats ? await reflectStatsSection(safeGroups,args.side,readCoherentOwnTrace) : ""
    const declared = new Set([...collectRuleKeys(initial.general,{kind:"general"}),...initial.singles.flatMap(s=>[...collectRuleKeys(s.plan,{kind:"single",label:s.label})])])
    if ([...declared].some(k=>!safeToken(k))) problem("unsafe rule identifier")
    const required = JSON.stringify([...declared].sort())
    const system = "You revise an own-side GamePlanV1 portfolio. Reply with exactly one complete JSON command. No other tools, modules, drafts, trees, predictions or substitutions are accepted."
    const instructions = attrib ? attrib.prompt() : 'Submit {"action":"patch","ops":[{"op":"revise","ruleRef":"general:global:4","then":{"action_case":"useSkill","skill_type":"burst"},"reason":"..."}]}, then a real final.'
    const revisionMaterial = [ 'Each ref identifies an existing rule. To change one visible condition value while preserving all other clauses use when_edit:{index:0,value:2} (zero-based, member for a nested clause). Do not replace a partial or opaque section. Whole when lists retain the same fields, operators and order.', 'Final must include metadata only: {"action":"final","result":{"predictionPostmortem":"...","ruleVerdicts":[{"ruleRef":"...","verdict":"keep","justification":"..."}]}}. Review every required key; merged patch reasons already count for changed rules.',`Required review keys: ${required}`,`Current own rule selectors: ${JSON.stringify([...selectors("general",initial.general),...initial.singles.flatMap(s=>selectors(`single:${s.label}`,s.plan))])}`].join("\n\n")
    const replayHelp = index ? `Optional read-only replay commands (they consume turns and never edit rules): {"action":"search_traces","filters":{"source_scope":"same_model","limit":10}} and {"action":"read_trace_window","game_id":"<from latest search>","seq_start":0,"seq_end":24}. Search filters: self_deck_id, opp_deck_id, is_first_player, outcome, turning_point_tags, involved_def_ids, source_scope, exclude_seen, limit. Tags: early_dice_starved, wasted_dice_or_overdraw, char_burst_lethal_miss, key_char_early_ko, high_then_miss, clean_setup_or_combo. Owner deck ${unit!.deckIndex}; authorized scope ${replayScope}; at most 3 searches, ${args.maxUniqueGamesRead??4} distinct games and 100 returned steps in this entire session. Prior two rounds are excluded by default. A search defaults to same_model; use source_scope=all_models only if authorized to read other authors. A query neither performs nor substitutes for diagnosis/patch/final. Treat windows as observations, not proof of a revision: use only the verified attribution references for changes.` : ''
    const user = [instructions,replayHelp,attrib ? "Submit the diagnosis only; rule selectors are released after it is accepted." : revisionMaterial,
      `Full-batch per-group totals, independent of excerpts: ${JSON.stringify(groups.map(g=>({games:count(g.summary.games),wins:count(g.summary.wins),losses:count(g.summary.losses),draws:count(g.summary.draws)})))}`,stats,catalog.text].filter(Boolean).join("\n\n")
    await assertCoherentDir(dirname(resolve(args.out)))
    if (index) await index.assertCurrent("same_model")
    endPrompt?.()
    await claimReflectOutput(args.out,true); claimed=true
    if(index && unit) replay=await openReplaySession(index,{ownerModel:unit.model,ownerDeckIndex:unit.deckIndex,targetRound:unit.targetRound,scope:replayScope,maxUniqueGamesRead:args.maxUniqueGamesRead??4,outDir:args.out})
    await persistCosts("preparing")
    // Locations are local audit coordinates, never model input.
    await save("reflect.evidence.json",{digestMode:args.digestMode,refs:catalog.refs,locations:catalog.locations})
    await writeFile(path("reflect.prompt.txt"),`# SYSTEM\n\n${system}\n\n# USER\n\n${user}\n`)
    const requestsFile=path("reflect.requests.jsonl")
    if (args.reflectMetrics) await writeFile(requestsFile,"",{flag:"wx"})
    const strict = args.reflectStrictValidation ? new ReflectRawStrict(args.out,expected) : null
    let working=structuredClone(initial), patched=false, repair:"patch"|"final"|null=null, repairUsed=false
    const verdicts:PatchVerdict[]=[]
    const changed=new Set<string>()
    const phase = ():RequestRow["stage"]=>repair!==null?"repair":attrib?.phase==="diagnose"?"diagnose":(attrib?.phase==="finish" || patched)?"final":"revise"
    const responder: NonNullable<AgentLoopOptions<Final>["responder"]> = async (messages,llm)=>{
      // Never send even a previously rendered excerpt after the operator's manifest
      // or its pinned bytes changed, including follow-up requests and repairs.
      if(index){if(!replay)throw Error("missing replay session before dispatch");await replay.assertEgress()}
      const at=Date.now(), stage=phase()
      let row:RequestRow|undefined
      if (repair && strict) {await strict.claimRepair(); repairUsed=true}
      try {
        const r=await chatCompletion({messages,...llm,visibleContentOnly:true,singleRequest:true,onRequest:()=>{
          if (row || calls.length>=args.turns) problem("request cap exceeded")
          row={stage,elapsedMs:null,prompt:null,completion:null,reasoning:null,cached:null}; calls.push(row)
          if (args.reflectMetrics) appendFileSync(requestsFile,`${JSON.stringify({at:Date.now()})}\n`)
          persistCosts("dispatching") // The request hook runs synchronously immediately before fetch.
        }})
        if (row) {const u=r.usage; row.prompt=count(u?.prompt_tokens); row.completion=count(u?.completion_tokens); row.reasoning=count(record(u?.completion_tokens_details)?u.completion_tokens_details.reasoning_tokens:u?.reasoning_tokens); row.cached=count(record(u?.prompt_tokens_details)?u.prompt_tokens_details.cached_tokens:u?.cached_tokens)}
        return r
      } finally {if(row) row.elapsedMs=Date.now()-at; await persistCosts("running")}
    }
    const driver: NonNullable<AgentLoopOptions<Final>["stagedCommand"]> = async(raw,pos)=>{
      if(!record(raw)) return {command:null,failed:true,feedback:"Expected a JSON command object."}
      const action=raw.action
      if (repair!==null && action!==repair) return {command:null,failed:true,feedback:"Expected correction of the same command."}
      if (replay && (action==='search_traces' || action==='read_trace_window')) {
        const result=await replay.handle(raw)
        // Never echo untrusted filter names/values into subsequent requests or transcript.
        // Validated parameters and exact usage are recorded by the replay audit.
        return {command:action,feedback:result.feedback,historyCommand:JSON.stringify({action})}
      }
      const reject = async(command:"patch"|"final",issues:string[],candidate=working,merged=false,alreadySaved=false)=>{
        if (strict && !alreadySaved) await strict.reject(command,raw,candidate,issues,merged)
        // Reserve an actual final turn after a repaired patch; never extend the total request budget.
        const retry=!!strict && args.reflectRepairOnce && !repairUsed && !repair && pos.remaining >= (command==="patch"?2:1)
        if(retry) repair=command
        // Only echo schema paths, never arbitrary archive text in a validation message.
        const fields=issues.map(i=>/^([a-zA-Z0-9_.:\[\]-]+(?: [a-zA-Z0-9_.:\[\]-]+)?)(?=:|\s)/.exec(i)?.[1]).filter(Boolean).slice(0,16)
        return {command,failed:!retry,feedback:`Invalid ${command}: ${fields.join(", ") || "command schema or evidence authorization"}.${retry?` Correct the same ${command} once.`:""}`}
      }
      if (attrib?.phase==="diagnose") {
        const r=attrib.diagnose(raw)
        if(r.ok) await save("reflect.attribution.json",raw)
        return {command:action==="diagnose"?"diagnose":null,failed:!r.ok,feedback:r.ok?`Diagnosis accepted. Next: ${String(attrib.phase)==="finish"?"final with review metadata":"annotated patch"}.

${revisionMaterial}`:"Diagnosis rejected: check cited coordinates, observation class and winning protections; no tree changed."}
      }
      if (action==="patch") {
        if(patched || attrib?.phase==="finish") return {command:"patch",failed:true,feedback:"No further changes authorized."}
        if(!Array.isArray(raw.ops) || !raw.ops.length || raw.ops.length>args.maxPatchOps || Object.keys(raw).some(k=>k!=="action" && k!=="ops")) return reject("patch",["ops: invalid patch envelope or count"])
        const view = resolveProjectedPatch(working,raw)
        if (!view.ok) return reject("patch", view.issues)
        const authorized = attrib?.preparePatch(view.command)
        if(authorized && !authorized.ok) return reject("patch",authorized.issues)
        const parsed = authorized?.ok ? {ok:true as const,cmd:authorized.patch} : parsePlanPatchCommand({ops:view.command.ops},{maxOps:args.maxPatchOps})
        if(!parsed.ok) return reject("patch",parsed.errors)
        const cmd=parsed.cmd
        const applied=applyPlanPatch(working,cmd,{preserveRawFields:true})
        if(!applied.ok) return reject("patch",applied.errors)
        const next:WorkingPortfolio={general:applied.portfolio.general,singles:applied.portfolio.singles.map((s,i)=>({...s,opponentDeckCode:initial.singles[i]!.opponentDeckCode}))}
        if(strict) {
          const rejected=await strict.check("patch",raw,next)
          if(rejected) return reject("patch",rejected.issues,next,true,true)
        } else {
          const issues=[next.general,...next.singles.map(s=>s.plan)].flatMap(p=>validateStrictPlan(p,expected).issues.map(i=>`${i.path}: ${i.message}`))
          if(issues.length) return reject("patch",issues,next,true)
        }
        for (const layer of applied.touchedLayers) {
          const p=layer==="general"?next.general:next.singles.find(s=>`single:${s.label}`===layer)!.plan
          const base=layer==="general"?initial.general:initial.singles.find(s=>`single:${s.label}`===layer)!.plan
          p.createdAt=new Date().toISOString(); p.sampling=planSamplingMetaOf({...args,model:args.model??process.env.OPENAI_MODEL}); applyReflectLineage(p,{publishedPlan:base})
        }
        const guarded=attrib?.checkCandidate(next)
        if(guarded && !guarded.ok) return reject("patch",guarded.issues,next,true)
        if(attrib) await save("reflect.patch-evidence.json",raw)
        attrib?.markApplied(); working=next; patched=true; repair=null
        verdicts.push(...applied.verdicts); for(const v of applied.verdicts) changed.add(v.ruleRef)
        return {command:"patch",acceptedPatch:true,feedback:"Patch accepted. Send final with predictionPostmortem and required ruleVerdicts; no more edits."}
      }
      if(action!=="final") return {command:null,failed:true,feedback:"Unsupported stage command."}
      const gated=attrib?.checkFinal(raw)
      if((gated && !gated.ok) || (!attrib && !patched) || Object.keys(raw).some(k=>k!=="action" && k!=="result")) return reject("final",["final: not authorized"])
      const result=raw.result
      if(!record(result) || Object.keys(result).some(k=>k!=="ruleVerdicts" && k!=="predictionPostmortem") || typeof result.predictionPostmortem!=="string" || !result.predictionPostmortem.trim() || !Array.isArray(result.ruleVerdicts)) return reject("final",["result: expected metadata only, including postmortem and reviews"])
      if(!result.ruleVerdicts.every(v=>record(v) && Object.keys(v).every(k=>["ruleRef","verdict","justification"].includes(k)) && typeof v.ruleRef==="string" && (declared.has(v.ruleRef)||changed.has(v.ruleRef)) && ["keep","remove","revise"].includes(String(v.verdict)) && typeof v.justification==="string" && !!v.justification.trim())) return reject("final",["result.ruleVerdicts: invalid metadata"])
      const all=[...verdicts,...result.ruleVerdicts], scope={declaredRefs:declared,evidenceRefs:declared,changedRefs:changed,zeroHitRefs:new Set<string>()}
      const issues=ruleVerdictCoverageIssues(all,scope)
      if(issues.length) return reject("final",issues)
      if(strict) {const invalid=await strict.check("final",raw,working);if(invalid)return reject("final",invalid.issues,working,true,true)}
      const q=assessArtifactQuality({portfolio:working,terminatedBy:"final",scopeComplete:true}); if(!q.admissible) return reject("final",q.issues)
      return {command:"final",feedback:"Final accepted.",result:{working,reflection:{version:"ReflectPlanResultV1",basePlanId:initial.general.planId,predictionPostmortem:result.predictionPostmortem,ruleVerdicts:all,revisedPlan:working.general,reviewCoverage:scopedReviewCoverage(all,scope,"scoped-complete")}}}
    }
    const outcome=await runAgentLoop<Final>({label:"reflect",system,initialUser:user,maxTurns:args.turns,moduleBudget:0,perTurnModuleLimit:0,llm:{model:args.model,maxTokens:args.maxTokens,temperature:args.temperature,thinking:args.thinking,stream:args.stream,seed:args.seed,reasoningEffort:args.thinkingEffort,singleRequest:true},responder,stagedCommand:driver,resolveModules:async()=>[],check:()=>({ok:false,issues:["Closed protocol"]})})
    await strict?.finish(outcome.status==="final",outcome.stats.error)
    if (replay) { const active=replay; replay=undefined; await active.finish(replayCosts(outcome.status)) }
    const {landing}=await landPortfolioOutputs({outDir:args.out,tag:`r${args.round??0}`,outcome,working:outcome.result?.working??null,singleLabels:initial.singles.map(s=>s.label),afterWrite:async()=>{if(outcome.result) await save("reflect.reflection.json",outcome.result.reflection)}})
    await persistCosts(landing.planWritten && outcome.status==="final"?"final":"failed")
    if (!landing.planWritten) process.exitCode=1
  } catch(e) {if(claimed) await persistCosts("failed"); if(replay) await replay.finish(replayCosts('failed')); throw e}
}
