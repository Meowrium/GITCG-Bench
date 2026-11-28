// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { loadPortfolioWithValidation, validateStrictPortfolio } from "../../src/runtime/plan-oneshot/portfolio.js"
import { chooseChampion, readChampionDecision, resolveChampionParent, type ChampionBatchRunner, type ChampionDecision, type ChampionInput } from "./tournament-champion.js"

interface AttemptInput {
  root: string
  round: number
  previous: string
  deckCode: string
  sources: { dir?: string; opponentDeckIndex: number; opponentRound: number; gameCount: number }[]
  config: { reflectStrictValidation?: boolean; reflectRepairOnce?: boolean; reflectMetrics?: boolean; reflectTwoStage?: boolean }
  champion?: ChampionInput
}
export interface AttemptOps {
  reflect(parent: string, dir: string, attempt: number): Promise<boolean>
  repair(candidate: string, parent: string, dir: string, issuesFile: string): Promise<boolean>
  assess(dir: string, qualityDir: string): Promise<void>
  runBatch?: ChampionBatchRunner
}
async function optionalJson(path: string): Promise<Record<string, unknown> | null> {
  try { return JSON.parse(await readFile(path, "utf8")) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}
async function writeOnce(path: string, value: unknown) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  try { await writeFile(path, text, {flag:"wx"}) } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST" || await readFile(path,"utf8") !== text) throw e
  }
}

// Publish only the selected policy. Round files may be identical on crash recovery, never replaced.
async function publishRound(src: string, root: string, round: number) {
  const {portfolio:p} = await loadPortfolioWithValidation(src)
  const dir = join(root,"selected",`r${round}`)
  await mkdir(dir,{recursive:true})
  const ref = (name:string) => `selected/r${round}/${name}.r${round}.json`
  const generalPlan = ref("general")
  await writeOnce(join(root,generalPlan),p.general)
  const singles = []
  for (const [i,s] of p.singles.entries()) {
    const planRef = ref(`single.${i}`)
    await writeOnce(join(root,planRef),s.plan)
    singles.push({label:s.label,opponentDeckCode:s.opponentDeckCode,planRef})
  }
  const manifest = {...p.manifest,generalPlan,singles}
  await writeOnce(join(root,`portfolio.r${round}.json`),manifest)
  const tmp = join(root,`current-${randomUUID()}.tmp`)
  await writeOnce(tmp,manifest)
  await rename(tmp,join(root,"portfolio.json"))
}

async function requestCount(dir: string) {
  try { return (await readFile(join(dir,"reflect.requests.jsonl"),"utf8")).split("\n").filter(Boolean).length } catch { return null }
}
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false
    throw e
  }
}

export async function runReflectRound(i:AttemptInput, ops:AttemptOps):Promise<void> {
  // readChampionDecision initializes new stores: only invoke its recovery path
  // when the immutable decision exists, never to infer that a missing result
  // means no request was sent. Its checksum, pack and chain are revalidated.
  if (i.champion && await exists(join(i.champion.storeDir,`round-${i.round}`,"decision.json"))) {
    const prior = await readChampionDecision(i.champion,i.round)
    if (!prior?.evaluated) throw new Error(`no evaluated champion: ${prior?.reason ?? "missing decision"}`)
    await publishRound(prior.path,i.root,i.round)
    return
  }
  if (await exists(join(i.root,`portfolio.r${i.round}.json`)) || await exists(join(i.root,"selected",`r${i.round}`))) {
    throw new Error("generation already has published or unfinished output; no automatic retry")
  }
  // Exclusive mkdir is the durable owner of the entire unit/generation, not
  // merely of a single disposable attempt. A crash at *any* point, including
  // before a child acknowledgement, must leave an occupied directory. This
  // also recognizes run-* directories from the older implementation.
  const ledger = join(i.root,"reflect-attempts"), roundDir = join(ledger,`r${i.round}`)
  await mkdir(ledger,{recursive:true})
  try { await mkdir(roundDir) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`generation ${i.round} already claimed; unresolved or completed attempt; no automatic retry`)
    throw e
  }
  const parent = i.champion ? await resolveChampionParent(i.champion) : {
    path:i.previous, id:(await loadPortfolioWithValidation(i.previous)).portfolio.portfolioId, evaluated:false,
  }
  const strict = i.config.reflectStrictValidation === true
  const attempts = strict || i.champion || i.config.reflectTwoStage ? 1 : 2
  const runDir = join(roundDir,"run-1")
  await mkdir(runDir)
  await writeOnce(join(runDir,"generation.json"),{round:i.round,parentId:parent.id,attemptLimit:attempts,strict,repairOnce:!!i.config.reflectRepairOnce})
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const start = Date.now(), dir = join(runDir,`attempt-${attempt}`), repairDir = join(dir,"repair")
    // The CLI exclusively creates this leaf itself, after its read-only preflight.
    await writeOnce(join(runDir,`generation-dispatch-${attempt}.json`),{attempt,parentId:parent.id})
    let candidate = join(dir,`portfolio.r${i.round}.json`), candidateId:string|null = null
    let valid = false, firstPass:boolean|null = null, reason:string|undefined, decision:ChampionDecision|undefined, warnings:string[] = []
    try {
      if (!await ops.reflect(parent.path,dir,attempt)) throw new Error("reflect process failed")
      if (strict) {
        const ctx = {deckCode:i.deckCode,gameVersion:"v4.0.0"}
        try {
          warnings = (await validateStrictPortfolio(candidate,ctx)).warnings
          firstPass = true
        } catch (error) {
          firstPass = false
          const journal = await optionalJson(join(dir,"reflect.strict.json"))
          // Two-stage corrections must reuse the accepted diagnosis, immutable parent,
          // protected rules and remaining turn budget in the very same author loop.
          if (i.config.reflectTwoStage || !i.config.reflectRepairOnce || !journal || journal.repairCalls !== 0) throw error
          const issuesFile = join(dir,"repair-issues.json")
          await writeOnce(issuesFile,String(error instanceof Error ? error.message : error).split("\n").filter(Boolean))
          // Persist the post-artifact repair claim before the possible dispatch.
          // Never treat an existing, even byte-identical, reservation as success.
          await writeFile(join(runDir,"repair-dispatch.json"),JSON.stringify({attempt,parentId:parent.id}),{flag:"wx"})
          if (!await ops.repair(candidate,parent.path,repairDir,issuesFile)) throw new Error("strict repair failed")
          candidate = join(repairDir,`portfolio.r${i.round}.json`)
          warnings = (await validateStrictPortfolio(candidate,ctx)).warnings
        }
      }
      await ops.assess(dirname(candidate),dir)
      candidateId = (await loadPortfolioWithValidation(candidate)).portfolio.portfolioId
      valid = true
      firstPass ??= true
    } catch (e) { reason = e instanceof Error ? e.message : String(e) }
    if (i.champion) decision = await chooseChampion({...i.champion,parent,round:i.round,...(valid ? {candidatePath:candidate} : {failure:reason ?? "invalid candidate"})}, {runBatch:ops.runBatch})
    if (i.config.reflectMetrics) {
      const harness = await optionalJson(join(dir,"reflect.harness.json"))
      const raw = await optionalJson(join(dir,"reflect.strict.json")), repair = await optionalJson(join(repairDir,"repair-usage.json"))
      if (raw?.firstPass === false) firstPass = false
      const sources = await Promise.all(i.sources.map(async ({dir:sourceDir,opponentDeckIndex,opponentRound,gameCount}) => ({
        opponentDeckIndex,opponentRound,gameCount,fingerprint:sourceDir ? await optionalJson(join(sourceDir,"evidence.fingerprint.json")) : null,
      })))
      // A rejected input can leave the CLI output nonexistent. In that case
      // keep diagnostics with the dispatch ledger rather than claiming its path.
      const metricsPath = await exists(dir) ? join(dir,"reflect-metrics.json") : join(runDir,`attempt-${attempt}-metrics.json`)
      await writeOnce(metricsPath, {
        round:i.round,attempt,parentId:parent.id,parentSource:parent.evaluated ? "evaluated-champion" : "previous-policy",candidateId,
        championId:decision?.championId ?? null,selectedId:decision?.id ?? candidateId,sources,
        wallMs:Date.now()-start,reflectRequests:await requestCount(dir),tokens:harness?.tokens ?? null,
        inLoopRepairRequests:raw?.repairCalls ?? null,postArtifactRepair:repair,gamesStarted:decision ? decision.gamesStarted : 0,gamesCharged:decision?.gamesCharged ?? 0,
        attemptedCandidates:1,firstPass,admissible:valid,improved:decision?.promoted ?? null,reason:reason ?? decision?.reason ?? "admitted",warnings,
      })
    }
    if (decision && !decision.evaluated) throw new Error(`no evaluated champion: ${decision.reason}`)
    if (decision || valid) { await publishRound(decision?.path ?? candidate,i.root,i.round); return }
    if (attempt === attempts) throw new Error(`${reason}; no evaluated champion`)
  }
}
