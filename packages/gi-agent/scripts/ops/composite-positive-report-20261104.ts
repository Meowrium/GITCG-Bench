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

/**
 * composite-positive-report — 新确认实验的**机械后置校验 / RUN-REPORT 生成器**。
 *
 * 与 `composite-positive-20261104.ts`（物化/verify/dry-run）分离：本脚本只读运行产物，
 * 逐项核对 gate、branch、candidatePlanBinding、patchSets、最终 planId/parent/validation，
 * 以及**token 上限的实际计量**：
 * - literal = prompt + completion + reasoning；
 * - non-cached = (prompt - cached) + completion + reasoning；
 * 声明了哪个上限就机械校验哪个；**超限 = run negative 且 held-out not-run**（不是 observation）。
 *
 * 输出 `<outputRoot>/RUN-REPORT.json` + `.md`；exit 1 = 本次运行不可采纳（held-out 不得开跑）。
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { validateGamePlan } from "../../src/runtime/plan-oneshot/validate.js"
import { planContentDiffOf, planDiffSummaryOf } from "../../src/runtime/plan-oneshot/plan-diff.js"
import { candidatePlanBindingCanonicalOf } from "../../src/runtime/plan-oneshot/cli/route-audit.js"
import {
  absOf,
  parseCompositePositiveConfig,
  probeSidecarPathOf,
  reflectTurnsOf,
  validationContextOf,
  type CompositePositiveConfig,
} from "./composite-positive-20261104.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function readJsonIfExists(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown
    return isRecord(raw) ? raw : null
  } catch {
    return null
  }
}

function sha256OfFile(path: string): string | null {
  if (!existsSync(path)) return null
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function numberAt(raw: Record<string, unknown>, key: string): number | null {
  const value = raw[key]
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

// ── token 计量（纯函数）────────────────────────────────────────────

export interface TokenReading {
  prompt: number
  cached: number
  completion: number
  reasoning: number
  /** prompt + completion + reasoning */
  literal: number
  /** (prompt - cached) + completion + reasoning */
  nonCached: number
}

export interface TokenCaps {
  nonCached?: number
  literal?: number
}

/** 纯函数：harness.tokens → 三种口径（缺省/非数值 ⇒ null）。 */
export function tokenReadingOf(tokens: unknown): TokenReading | null {
  if (!isRecord(tokens)) return null
  const prompt = numberAt(tokens, "prompt")
  const cached = numberAt(tokens, "cached")
  const completion = numberAt(tokens, "completion")
  const reasoning = numberAt(tokens, "reasoning")
  if (prompt === null || cached === null || completion === null || reasoning === null) return null
  return {
    prompt,
    cached,
    completion,
    reasoning,
    literal: prompt + completion + reasoning,
    nonCached: Math.max(0, prompt - cached) + completion + reasoning,
  }
}

/** 纯函数：声明的上限 → 违反项（空 = 合规；未声明任何上限 ⇒ 无法认证）。 */
export function tokenCapViolationsOf(reading: TokenReading | null, caps: TokenCaps): string[] {
  if (reading === null) return ["no usable token accounting in the harness sidecar — the declared cap cannot be verified"]
  const errors: string[] = []
  if (caps.nonCached === undefined && caps.literal === undefined) {
    return ["no token cap declared (need budget.nonCachedTokensHardCap or budget.literalTokensHardCap)"]
  }
  if (caps.nonCached !== undefined && reading.nonCached > caps.nonCached) {
    errors.push(`non-cached tokens ${reading.nonCached} exceed the declared cap ${caps.nonCached}`)
  }
  if (caps.literal !== undefined && reading.literal > caps.literal) {
    errors.push(`literal tokens ${reading.literal} exceed the declared cap ${caps.literal}`)
  }
  return errors
}

// ── 运行产物核对 ────────────────────────────────────────────────────

export interface PostRunReport {
  ok: boolean
  status: string
  lines: string[]
  json: Record<string, unknown>
}

/** 只读核对 + 组装报告（不写盘）。 */
export function postRunReportOf(config: CompositePositiveConfig): PostRunReport {
  const errors: string[] = []
  const checks: Record<string, unknown> = {}
  const negativeResults: string[] = []
  const artifacts: Record<string, string> = {}

  const evidenceSummaryPath = join(absOf(config.evidenceDir), "summary.json")
  const probeReportPath = join(absOf(config.probeOutDir), "opening-probe.json")
  const sidecarPath = absOf(probeSidecarPathOf(config))
  const reflectPlanPath = absOf(config.reflectOutFile)
  const reflectHarnessPath = `${reflectPlanPath}.harness.json`
  const reflectReflectionPath = `${reflectPlanPath}.reflection.json`
  const reflectPromptPath = `${reflectPlanPath}.prompt.txt`
  const basePath = absOf(config.basePlanFile)
  const frozenPath = absOf(config.frozenPlanFile)
  const preregPath = absOf(config.preregFile)
  for (const [key, path] of Object.entries({
    evidenceSummary: evidenceSummaryPath,
    probeReport: probeReportPath,
    probeSidecar: sidecarPath,
    reflectPlan: reflectPlanPath,
    reflectHarness: reflectHarnessPath,
    reflectReflection: reflectReflectionPath,
    reflectPrompt: reflectPromptPath,
    basePlan: basePath,
    frozenPlan: frozenPath,
    prereg: preregPath,
  })) {
    artifacts[key] = path
  }

  const evidenceSummary = readJsonIfExists(evidenceSummaryPath)
  const probeReport = readJsonIfExists(probeReportPath)
  const sidecar = readJsonIfExists(sidecarPath)
  const harness = readJsonIfExists(reflectHarnessPath)
  const reflection = readJsonIfExists(reflectReflectionPath)
  const finalPlan = readJsonIfExists(reflectPlanPath)
  const basePlan = readJsonIfExists(basePath)
  const frozenPlan = readJsonIfExists(frozenPath)

  // evidence / probe
  const evidenceGames = evidenceSummary === null ? null : numberAt(evidenceSummary, "games")
  const probeCandidate = probeReport !== null && Array.isArray(probeReport.candidates)
    ? (probeReport.candidates[0] as Record<string, unknown> | undefined)
    : undefined
  const primary = probeCandidate !== undefined && isRecord(probeCandidate.primary) ? probeCandidate.primary : null
  const flip = probeCandidate !== undefined && isRecord(probeCandidate.flipGate) ? probeCandidate.flipGate : null
  const pairedN = primary === null ? null : numberAt(primary, "n")
  const flipPassed = flip !== null && flip.passed === true
  const verdict = probeCandidate === undefined ? null : String(probeCandidate.verdict)
  const favourable = probeCandidate?.favourableToCandidate === true
  const gatePassed = flipPassed && (verdict === "mechanism-shift" || verdict === "mechanism-flag") && favourable
  const sidecarCandidate = sidecar !== null && Array.isArray(sidecar.candidates)
    ? (sidecar.candidates[0] as Record<string, unknown> | undefined)
    : undefined
  const sidecarFrozen = sidecarCandidate !== undefined && isRecord(sidecarCandidate.frozenPlan) ? sidecarCandidate.frozenPlan : null
  const promptOps = sidecarFrozen !== null && Array.isArray(sidecarFrozen.ops) ? sidecarFrozen.ops : null
  const atomicExpressible = sidecarFrozen?.atomicExpressible === true

  checks.probe = {
    evidenceGames,
    pairedN,
    gatePassed,
    flipPassed,
    verdict,
    favourable,
    sidecarPresent: sidecar !== null,
    sidecarPlanId: sidecar === null ? null : String(sidecar.planId),
    atomicExpressible,
    opCount: promptOps?.length ?? 0,
  }
  if (evidenceGames !== config.games) errors.push(`evidence games ${String(evidenceGames)} != declared ${config.games}`)
  if (pairedN !== config.games) errors.push(`probe pairedN ${String(pairedN)} != declared ${config.games}`)
  if (!gatePassed) negativeResults.push(`natural T1 gate did not pass (flip=${String(flipPassed)}, verdict=${String(verdict)}, favourable=${String(favourable)}); reflect/held-out not-run`)
  if (sidecar === null) errors.push("probe sidecar missing (reflect could not load the candidate)")
  if (!atomicExpressible) errors.push("probe report does not certify the candidate as atomic-expressible (complete op group missing)")
  if (promptOps === null || promptOps.length === 0) errors.push("probe report carries no canonical op group; the prompt cannot be reproduced")

  // reflect harness
  const turns = harness === null ? null : numberAt(harness, "turns")
  const finishReasons = harness !== null && isRecord(harness.finishReasons) ? harness.finishReasons : null
  const responses = finishReasons === null
    ? null
    : Object.values(finishReasons).reduce((sum, value) => sum + (typeof value === "number" ? value : 0), 0)
  const terminatedBy = harness === null ? null : String(harness.terminatedBy)
  const routeAudit = harness !== null && isRecord(harness.routeAudit) ? harness.routeAudit : null
  const branch = routeAudit === null ? null : String(routeAudit.branch)
  const auditFromReflection = reflection !== null && isRecord(reflection.routeAudit) ? reflection.routeAudit : null
  const binding = auditFromReflection !== null && isRecord(auditFromReflection.candidatePlanBinding)
    ? auditFromReflection.candidatePlanBinding
    : null
  const patchSets = reflection !== null && Array.isArray(reflection.patchSets) ? reflection.patchSets : null
  const atomicSetAccepted = patchSets !== null && patchSets.length === 1
  const finalPlanId = finalPlan === null ? null : (typeof finalPlan.planId === "string" ? finalPlan.planId : null)
  const finalParent = finalPlan === null ? null : (finalPlan.parentPlanId === null || typeof finalPlan.parentPlanId === "string" ? finalPlan.parentPlanId : null)
  const expectedBinding = basePlan !== null && frozenPlan !== null
    ? {
      sha256: sha256OfFile(frozenPath),
      planId: frozenPlan.planId,
      parentPlanId: frozenPlan.parentPlanId ?? null,
      diffSummary: planDiffSummaryOf(planContentDiffOf(basePlan, frozenPlan)),
    }
    : null
  const bindingMatches = binding !== null && expectedBinding !== null
    && candidatePlanBindingCanonicalOf(binding) === candidatePlanBindingCanonicalOf(expectedBinding)
  const planWritten = harness?.planWritten === true
  const admissible = harness?.admissible === true
  const artifactQuality = harness !== null && isRecord(harness.artifactQuality) ? harness.artifactQuality : null
  const scopeComplete = artifactQuality?.scopeComplete === true
  const finalValidation = finalPlan !== null && basePlan !== null
    ? validateGamePlan(finalPlan as never, validationContextOf(basePlan as never), { sequenceFields: true, optionSequences: false })
    : null
  checks.reflect = {
    turns,
    responses,
    terminatedBy,
    branch,
    candidatePlanBindingPresent: binding !== null,
    bindingMatches,
    patchSetCount: patchSets?.length ?? 0,
    patchSetId: reflection !== null && typeof reflection.patchSetId === "string" ? reflection.patchSetId : null,
    finalPlanId,
    finalParentPlanId: finalParent,
    planWritten,
    admissible,
    scopeComplete,
    validationOk: finalValidation?.ok ?? null,
  }
  if (harness === null) {
    negativeResults.push("reflect did not run (no harness sidecar)")
  } else {
    if ((turns ?? Number.POSITIVE_INFINITY) > reflectTurnsOf(config)) errors.push(`reflect turns ${String(turns)} exceed the declared cap ${reflectTurnsOf(config)}`)
    const responseCap = config.budget?.reflectResponsesHardCap
    if (typeof responseCap === "number" && (responses ?? Number.POSITIVE_INFINITY) > responseCap) errors.push(`reflect responses ${String(responses)} exceed the declared cap ${responseCap}`)
    if (terminatedBy !== "final") errors.push(`reflect terminated by ${String(terminatedBy)} (not "final"); turn_cap/salvage results are not adopted`)
    if (branch !== "composite_rewrite") negativeResults.push(`reflect chose branch ${String(branch)} (not composite_rewrite); the atomicSet path was not exercised`)
    if (!atomicSetAccepted) negativeResults.push("no accepted atomicSet: candidatePlanBinding/patchSets missing")
    if (!bindingMatches) errors.push("candidatePlanBinding does not equal the mechanically derived frozen binding")
    if (finalPlanId !== expectedBinding?.planId) errors.push(`final planId ${String(finalPlanId)} != tested ${String(expectedBinding?.planId)}`)
    if (finalParent !== expectedBinding?.parentPlanId) errors.push(`final parent ${String(finalParent)} != tested parent ${String(expectedBinding?.parentPlanId)}`)
    if (!planWritten || !admissible || !scopeComplete) errors.push("final artifact gates failed (planWritten/admissible/scopeComplete)")
    if (finalValidation?.ok !== true) errors.push(`final plan validation failed (${finalValidation?.issues.length ?? "?"} issue(s))`)
  }

  // tokens + caps
  const reading = harness === null ? null : tokenReadingOf(harness.tokens)
  const caps: TokenCaps = {
    ...(typeof config.budget?.nonCachedTokensHardCap === "number" ? { nonCached: config.budget.nonCachedTokensHardCap } : {}),
    ...(typeof config.budget?.literalTokensHardCap === "number" ? { literal: config.budget.literalTokensHardCap } : {}),
  }
  // 无 harness / 无 token 账 / 未声明上限 ⇒ 一律走同一判定函数，认证状态显式记为 unverified，
  // 不能因为 violations=[] 被读成"合规"。
  const tokenViolations = tokenCapViolationsOf(reading, caps)
  const capsDeclared = caps.nonCached !== undefined || caps.literal !== undefined
  const tokenCertification: "verified" | "violated" | "unverified" = reading === null || !capsDeclared
    ? "unverified"
    : tokenViolations.length > 0
      ? "violated"
      : "verified"
  checks.tokens = { reading, caps, violations: tokenViolations, certification: tokenCertification }
  if (tokenCertification === "violated") {
    negativeResults.push(`token cap violated: ${tokenViolations.join("; ")}; run is negative and held-out is not-run`)
  } else if (tokenCertification === "unverified") {
    negativeResults.push(`token certification unverified: ${tokenViolations.join("; ")}; held-out is not allowed`)
  }

  // heldout
  const heldoutSummaries = config.heldout.opponents.map((opponent) => {
    const path = join(absOf(config.outputRoot), "units", config.unitId, "heldout", opponent.id, "summary.json")
    const summary = readJsonIfExists(path)
    return {
      id: opponent.id,
      present: summary !== null,
      games: summary === null ? null : numberAt(summary, "games"),
      wins: summary === null ? null : numberAt(summary, "wins"),
      losses: summary === null ? null : numberAt(summary, "losses"),
      draws: summary === null ? null : numberAt(summary, "draws"),
      winRate: summary === null ? null : numberAt(summary, "winRate"),
      path,
    }
  })
  const heldoutRan = heldoutSummaries.some((entry) => entry.present)
  const tokenOk = tokenCertification === "verified"
  const compositeAccepted = branch === "composite_rewrite" && atomicSetAccepted && bindingMatches
    && finalPlanId === expectedBinding?.planId && finalParent === expectedBinding?.parentPlanId
    && planWritten && admissible && scopeComplete && finalValidation?.ok === true
  const heldoutAllowed = gatePassed && compositeAccepted && tokenOk
  checks.heldout = { allowed: heldoutAllowed, ran: heldoutRan, opponents: heldoutSummaries }
  if (heldoutRan && !heldoutAllowed) negativeResults.push("held-out was run although the precondition (gate + accepted atomicSet + token cap) was not met; its readings are not adopted")

  const status = !gatePassed
    ? "not-run-at-gate"
    : harness === null
      ? "not-run-reflect-missing"
      : tokenCertification === "violated"
        ? "negative-token-cap"
        : tokenCertification === "unverified"
          ? "negative-token-unverified"
          : branch !== "composite_rewrite" || !atomicSetAccepted
          ? "negative-at-reflect-branch"
          : !compositeAccepted
            ? "negative-final-checks"
            : heldoutRan
              ? "positive-with-heldout"
              : "positive-awaiting-heldout"
  const ok = heldoutAllowed && errors.length === 0
  if (!ok && negativeResults.length === 0) negativeResults.push("run is not adoptable (see checks/errors)")

  const gamesUsed = (evidenceGames ?? 0) + (pairedN ?? 0) + heldoutSummaries.reduce((sum, entry) => sum + (entry.games ?? 0), 0)
  const prunePath = (path: string): string => path.replace(/\\/g, "/")
  const json: Record<string, unknown> = {
    schema: "composite-positive-run-report/2",
    experimentId: config.experimentId,
    generatedAt: new Date().toISOString(),
    status,
    ok,
    checks,
    errors,
    negativeResults,
    budgetActual: {
      games: { used: gamesUsed, breakdown: `evidence ${String(evidenceGames ?? 0)} + probe ${String(pairedN ?? 0)} + heldout ${String(heldoutSummaries.reduce((sum, entry) => sum + (entry.games ?? 0), 0))}`, hardCap: config.budget?.newGamesHardCap ?? null },
      reflect: { turns, responses, turnCap: reflectTurnsOf(config), responseCap: config.budget?.reflectResponsesHardCap ?? null },
      tokens: {
        literal: reading?.literal ?? null,
        cached: reading?.cached ?? null,
        prompt: reading?.prompt ?? null,
        completion: reading?.completion ?? null,
        reasoning: reading?.reasoning ?? null,
        nonCached: reading?.nonCached ?? null,
        caps,
        certification: tokenCertification,
        violations: tokenViolations,
      },
    },
    artifacts: Object.fromEntries(Object.entries(artifacts).map(([key, path]) => [key, prunePath(path)])),
    positioning: "New confirmation, not a rerun: composite-positive-20261104 is the exploratory basis (T1 passed naturally; reflect chose local_revision). This experiment reuses the same C_min bytes but uses new prereg/freeze records and fresh seeds 975000..975015.",
    priorExperimentNote: "composite-positive-20261104 declared budget.tokensHardCap=500000 (ambiguous kind). Its actual literal prompt total was 1,102,303 (cached 898,176; non-cached 302,852), so under the literal reading it was NOT compliant with its own declared cap. That run is not modified or retro-adopted; this note records the inconsistency. This experiment declares nonCachedTokensHardCap=500000 and is checked mechanically below.",
  }
  const lines: string[] = []
  lines.push(`# ${config.experimentId} — RUN REPORT（机械后置校验）`)
  lines.push("")
  lines.push(`- status: **${status}**；adoptable: **${ok ? "yes" : "no"}**`)
  lines.push(`- evidence games: ${String(evidenceGames)}；probe pairedN: ${String(pairedN)}；held-out: ${heldoutRan ? "ran" : "not-run"}`)
  lines.push(`- T1 gate: ${gatePassed ? "passed" : "failed"}（flip=${String(flipPassed)}，verdict=${String(verdict)}，favourable=${String(favourable)}）`)
  lines.push(`- reflect: turns=${String(turns)}/${reflectTurnsOf(config)}，responses=${String(responses)}/${String(config.budget?.reflectResponsesHardCap ?? "?")}，terminatedBy=${String(terminatedBy)}，branch=${String(branch)}`)
  lines.push(`- candidatePlanBinding: ${bindingMatches ? "match" : "missing/mismatch"}；patchSets=${patchSets?.length ?? 0}；final planId=${String(finalPlanId)}（expected ${String(expectedBinding?.planId)}）；parent=${String(finalParent)}`)
  lines.push(`- final gates: planWritten=${String(planWritten)}，admissible=${String(admissible)}，scopeComplete=${String(scopeComplete)}，validation=${finalValidation?.ok === true ? "OK" : "FAIL"}`)
  if (reading !== null) {
    lines.push(`- tokens: literal=${reading.literal}（prompt ${reading.prompt} + completion ${reading.completion} + reasoning ${reading.reasoning}）；cached=${reading.cached}；non-cached=${reading.nonCached}`)
  } else {
    lines.push("- tokens: unavailable（no harness sidecar / no token accounting）")
  }
  lines.push(`- token certification: **${tokenCertification}**；caps=${JSON.stringify(caps)}；violations=${tokenViolations.length === 0 ? "none" : tokenViolations.join("; ")}`)
  if (errors.length > 0) {
    lines.push("")
    lines.push("## Errors")
    for (const error of errors) lines.push(`- ${error}`)
  }
  if (negativeResults.length > 0) {
    lines.push("")
    lines.push("## Negative results / not-run")
    for (const item of negativeResults) lines.push(`- ${item}`)
  }
  lines.push("")
  lines.push("## Positioning")
  lines.push(String(json.positioning))
  lines.push("")
  lines.push("## Prior experiment")
  lines.push(String(json.priorExperimentNote))
  lines.push("")
  lines.push("## Artifacts")
  for (const [key, value] of Object.entries(json.artifacts as Record<string, string>)) lines.push(`- ${key}: \`${value}\``)

  return { ok, status, lines, json }
}

/**
 * 写 RUN-REPORT.json / .md；`suffix` 给定时写**旁档** `RUN-REPORT.<suffix>.json/.md`
 * （只读重算的补充报告，不覆盖原始 RUN-REPORT 字节）。
 */
export function writePostRunReport(
  config: CompositePositiveConfig,
  opts?: { suffix?: string },
): { ok: boolean; status: string; jsonPath: string; mdPath: string } {
  const report = postRunReportOf(config)
  const stem = opts?.suffix === undefined || opts.suffix.trim() === "" ? "RUN-REPORT" : `RUN-REPORT.${opts.suffix.trim()}`
  const jsonPath = join(absOf(config.outputRoot), `${stem}.json`)
  const mdPath = join(absOf(config.outputRoot), `${stem}.md`)
  writeFileSync(jsonPath, `${JSON.stringify(report.json, null, 2)}\n`, "utf-8")
  writeFileSync(mdPath, `${report.lines.join("\n")}\n`, "utf-8")
  return { ok: report.ok, status: report.status, jsonPath, mdPath }
}

// ── CLI ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  let configPath = "output/composite-positive-ops-20261104/config.json"
  let suffix: string | undefined
  for (const arg of argv) {
    if (arg.startsWith("--config=")) configPath = arg.slice("--config=".length)
    else if (arg.startsWith("--suffix=")) suffix = arg.slice("--suffix=".length)
    else throw new Error(`unknown argument: ${arg}（allowed: --config=<path> --suffix=<name>）`)
  }
  const parsed = parseCompositePositiveConfig(JSON.parse(readFileSync(absOf(configPath), "utf-8")) as unknown)
  if (parsed.config === null) {
    for (const error of parsed.errors) console.error(`config: ${error}`)
    process.exitCode = 1
    return
  }
  const outcome = writePostRunReport(parsed.config, suffix === undefined ? undefined : { suffix })
  console.log(`RUN-REPORT: ${outcome.status} (${outcome.ok ? "adoptable" : "NOT adoptable"})`)
  console.log(outcome.jsonPath)
  console.log(outcome.mdPath)
  if (!outcome.ok) process.exitCode = 1
}

const isMainModule =
  typeof (import.meta as { main?: boolean }).main === "boolean"
    ? (import.meta as { main: boolean }).main
    : (() => {
      try {
        const argv1 = process.argv[1]
        if (!argv1) return false
        const here = new URL(import.meta.url).pathname
        const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
        return norm(here) === norm(argv1.replace(/\\/g, "/"))
      } catch {
        return false
      }
    })()

if (isMainModule) await main()
