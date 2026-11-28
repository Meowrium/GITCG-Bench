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
 * strategy-discovery-final-20261104 —— 确认期（单候选、audited payload + **exact-package 锁**）
 * 的物化 / 静态校验 / 赛后核对编排器。
 *
 * 本轮验证「exact-package 锁 + accepted-patchset 留痕 + bare-final 缺尾修复」：`useCandidateOps` 原子提交被接受后，
 * 受测树即最终树——后续只允许 bare final（任何 patch/switch_route/draft/full final 都被拒绝），
 * final 必须保持 accepted planId；accepted 提交独立写 `<out>.accepted-patchset.json`（不受
 * salvage 影响）。本轮同时允许**严格的 bare-final 缺尾 `}` 修复**（llm.ts 的 `repairBareFinalCommand`：
 * 只在「原文后仅缺 `}`」时补尾，且补后必须 parse 成 `{action:"final"}`）。目标 = accepted
 * composite_rewrite + useCandidateOps + bare final + final planId = 受测 `2742510d5ce9`
 * 且 terminatedBy=final / admissible / scopeComplete / planWritten；只有这一完整条件成立才跑 held-out。
 *
 * 阶段（materialize / verify 零对局；final-check 只读赛后产物）：
 * - `--stage=materialize`：逐字节复用前序实验的 base / frozen 候选 / 3 条 ops（只读来源）→
 *   写入本实验目录 → 用 ops 重放并断言与冻结字节一致（可原子复现）→ 写 `prereg/confirm.json`
 *   （phase=confirmation + explorationSeeds 覆盖前序 32 个种子 + 单候选 frozenPlan + k=1）、
 *   `freeze.json`、`CROSS-ROOT-ANNEX.json`（前序探索/确认两条 provenance + 种子不相交机检）、
 *   evidence/heldout batch config。
 * - `--stage=verify --dry-run`：只读校验全部身份（sha/planId/parent/patchSetId/预注册 × run /
 *   种子不相交 / 预算），打印 evidence/probe/reflect/heldout 的 argv。**零写盘**。
 * - `--stage=final-check`：读 reflect 产物（计划 + harness + reflection）与 probe 的 audited
 *   payload，核对 useCandidateOps / candidateOpsSha256 / 服务端 predictions 半边 /
 *   patchSetId（按 payload ops 重算）/ patchSets / candidatePlan 绑定 / 分支 / 最终 planId /
 *   四个落盘旗标 / token，落 `units/reflect/C.check.json`（`--dry-run` 时不写）。
 *
 * 纪律：不放宽任何闸；不重试；不换种子/候选/端点；不强迫分支。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  atomicPatchSetIdOf,
  atomicSetCommitOf,
  applyPlanPatch,
  parsePlanPatchCommand,
  patchOpsSha256Of,
  type PlanPatchOp,
} from "../../src/runtime/plan-oneshot/plan-patch.js"
import { compositeCandidateReproductionOf } from "../../src/runtime/plan-oneshot/composite-expressibility.js"
import { planContentDiffOf, planDiffSummaryOf } from "../../src/runtime/plan-oneshot/plan-diff.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import {
  autoRepairPlan,
  computePlanId,
  normalizePlanNumericFields,
  stableStringify,
  validateGamePlan,
  type PlanValidationContext,
} from "../../src/runtime/plan-oneshot/validate.js"
import { lintPlan } from "../../src/runtime/plan-oneshot/fields-lint.js"
import {
  OPENING_PREREG_SCHEMA,
  parseOpeningProbePrereg,
  preregRunMismatchErrorsOf,
  seedLadderOf,
  seedOverlapOf,
} from "../../src/runtime/plan-oneshot/opening-prereg.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const GI = resolve(HERE, "..", "..")
const DEFAULT_CONFIG = "output/strategy-discovery-final-20261104/config.json"
const MAX_OPS = 32

// ── 配置 ─────────────────────────────────────────────────────────────

interface EndpointSpec {
  endpoint: string
  preferred: "higher" | "lower"
  rationale: string
}

interface HeldoutOpponent {
  id: string
  planFile: string
  planId: string
  deckCode: string
  seedBase: number
  games: number
  why?: string
}

export interface PriorExperimentProvenance {
  experimentId: string
  unitId: string
  candidatePlanId: string
  candidateSha256: string
  opsSha256: string
  seedLadder: number[]
  endpoint: string
  reading: Record<string, unknown>
  reportSha256: string
  note?: string
}

export interface ConfirmConfig {
  schema: "strategy-discovery-final/1"
  experimentId: string
  outputRoot: string
  gameVersion: string
  deckCode: string
  unitId: string
  section: "chooseActive"
  sourceBasePlanFile: string
  basePlanFile: string
  baseSha256: string
  sourceFrozenPlanFile: string
  frozenPlanFile: string
  frozenSha256: string
  sourceOpsFile: string
  opsFile: string
  opsSha256: string
  atomicSetFile: string
  diffFile: string
  preregFile: string
  freezeFile: string
  annexFile: string
  evidenceDir: string
  probeOutDir: string
  reflectOutFile: string
  heldoutDir: string
  opponent: { id: string; planFile: string; planId: string; deckCode: string; why?: string }
  seedBase: number
  games: number
  alpha: number
  explorationSeeds: number[]
  explorationProvenance: {
    experimentId: string
    unitId: string
    candidatePlanId: string
    candidateSha256: string
    opsSha256: string
    seedLadder: number[]
    endpoint: string
    reading: Record<string, unknown>
    reportSha256: string
  }
  /** 前序实验（探索 + 确认）的只读 provenance；annex 逐条记录并机检与本期种子的不相交 */
  priorExperiments: PriorExperimentProvenance[]
  heldout: { gamesPerOpponent: number; opponents: HeldoutOpponent[] }
  primary: EndpointSpec
  secondary: EndpointSpec[]
  stopRule: string
  humanHypothesis: string
  frozenAt: string
  budget: {
    evidenceGames: number
    candidateGames: number
    heldoutGames: number
    newGamesHardCap: number
    reflectSessions: number
    reflectTurns: number
    reflectResponsesHardCap: number
    tokensNonCachedHardCap: number
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function reqString(raw: Record<string, unknown>, key: string, errors: string[]): string {
  const value = raw[key]
  if (typeof value !== "string" || value.trim() === "") errors.push(`${key}: must be a non-empty string`)
  return typeof value === "string" ? value : ""
}

function reqInt(raw: Record<string, unknown>, key: string, errors: string[]): number {
  const value = raw[key]
  if (typeof value !== "number" || !Number.isInteger(value)) errors.push(`${key}: must be an integer`)
  return typeof value === "number" ? value : 0
}

function endpointOf(raw: unknown, where: string, errors: string[]): EndpointSpec {
  if (!isRecord(raw)) {
    errors.push(`${where}: must be an object {endpoint, preferred, rationale}`)
    return { endpoint: "", preferred: "higher", rationale: "" }
  }
  const endpoint = reqString(raw, "endpoint", errors)
  const preferred = raw.preferred
  if (preferred !== "higher" && preferred !== "lower") errors.push(`${where}.preferred: higher|lower`)
  return { endpoint, preferred: preferred === "lower" ? "lower" : "higher", rationale: reqString(raw, "rationale", errors) }
}

export function parseConfirmConfig(raw: unknown): { config: ConfirmConfig | null; errors: string[] } {
  const errors: string[] = []
  if (!isRecord(raw)) return { config: null, errors: ["config is not a JSON object"] }
  if (raw.schema !== "strategy-discovery-final/1") errors.push("schema must be strategy-discovery-final/1")
  const opponentRaw = isRecord(raw.opponent) ? raw.opponent : {}
  const heldoutRaw = isRecord(raw.heldout) ? raw.heldout : {}
  const opponents: HeldoutOpponent[] = []
  if (!Array.isArray(heldoutRaw.opponents) || heldoutRaw.opponents.length !== 3) {
    errors.push("heldout.opponents: must be exactly 3 pre-registered opponents")
  } else {
    for (const [index, item] of heldoutRaw.opponents.entries()) {
      if (!isRecord(item)) {
        errors.push(`heldout.opponents[${index}]: must be an object`)
        continue
      }
      opponents.push({
        id: reqString(item, "id", errors),
        planFile: reqString(item, "planFile", errors),
        planId: reqString(item, "planId", errors),
        deckCode: reqString(item, "deckCode", errors),
        seedBase: reqInt(item, "seedBase", errors),
        games: reqInt(item, "games", errors),
        ...(typeof item.why === "string" ? { why: item.why } : {}),
      })
    }
  }
  const secondaryRaw = raw.secondary
  const secondary: EndpointSpec[] = []
  if (!Array.isArray(secondaryRaw)) errors.push("secondary: must be an array")
  else secondaryRaw.forEach((item, index) => secondary.push(endpointOf(item, `secondary[${index}]`, errors)))
  const explorationSeedsRaw = raw.explorationSeeds
  const explorationSeeds: number[] = []
  if (!Array.isArray(explorationSeedsRaw) || explorationSeedsRaw.length === 0) {
    errors.push("explorationSeeds: must be a non-empty integer array")
  } else {
    for (const [index, seed] of explorationSeedsRaw.entries()) {
      if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0) errors.push(`explorationSeeds[${index}]: non-negative integer`)
      else explorationSeeds.push(seed)
    }
  }
  const provenanceRaw = isRecord(raw.explorationProvenance) ? raw.explorationProvenance : {}
  const readingRaw = isRecord(provenanceRaw.reading) ? provenanceRaw.reading : {}
  const budgetRaw = isRecord(raw.budget) ? raw.budget : {}
  const priorExperiments: PriorExperimentProvenance[] = []
  if (!Array.isArray(raw.priorExperiments) || raw.priorExperiments.length === 0) {
    errors.push("priorExperiments: must be a non-empty array of prior-experiment provenance records")
  } else {
    for (const [index, item] of raw.priorExperiments.entries()) {
      if (!isRecord(item)) {
        errors.push(`priorExperiments[${index}]: must be an object`)
        continue
      }
      const reading = isRecord(item.reading) ? item.reading : {}
      priorExperiments.push({
        experimentId: reqString(item, "experimentId", errors),
        unitId: reqString(item, "unitId", errors),
        candidatePlanId: reqString(item, "candidatePlanId", errors),
        candidateSha256: reqString(item, "candidateSha256", errors),
        opsSha256: reqString(item, "opsSha256", errors),
        seedLadder: Array.isArray(item.seedLadder) ? item.seedLadder.filter((seed): seed is number => typeof seed === "number") : [],
        endpoint: reqString(item, "endpoint", errors),
        reading,
        reportSha256: reqString(item, "reportSha256", errors),
        ...(typeof item.note === "string" ? { note: item.note } : {}),
      })
    }
  }
  const config: ConfirmConfig = {
    schema: "strategy-discovery-final/1",
    experimentId: reqString(raw, "experimentId", errors),
    outputRoot: reqString(raw, "outputRoot", errors),
    gameVersion: reqString(raw, "gameVersion", errors),
    deckCode: reqString(raw, "deckCode", errors),
    unitId: reqString(raw, "unitId", errors),
    section: "chooseActive",
    sourceBasePlanFile: reqString(raw, "sourceBasePlanFile", errors),
    basePlanFile: reqString(raw, "basePlanFile", errors),
    baseSha256: reqString(raw, "baseSha256", errors),
    sourceFrozenPlanFile: reqString(raw, "sourceFrozenPlanFile", errors),
    frozenPlanFile: reqString(raw, "frozenPlanFile", errors),
    frozenSha256: reqString(raw, "frozenSha256", errors),
    sourceOpsFile: reqString(raw, "sourceOpsFile", errors),
    opsFile: reqString(raw, "opsFile", errors),
    opsSha256: reqString(raw, "opsSha256", errors),
    atomicSetFile: reqString(raw, "atomicSetFile", errors),
    diffFile: reqString(raw, "diffFile", errors),
    preregFile: reqString(raw, "preregFile", errors),
    freezeFile: reqString(raw, "freezeFile", errors),
    annexFile: reqString(raw, "annexFile", errors),
    evidenceDir: reqString(raw, "evidenceDir", errors),
    probeOutDir: reqString(raw, "probeOutDir", errors),
    reflectOutFile: reqString(raw, "reflectOutFile", errors),
    heldoutDir: reqString(raw, "heldoutDir", errors),
    opponent: {
      id: reqString(opponentRaw, "id", errors),
      planFile: reqString(opponentRaw, "planFile", errors),
      planId: reqString(opponentRaw, "planId", errors),
      deckCode: reqString(opponentRaw, "deckCode", errors),
      ...(typeof opponentRaw.why === "string" ? { why: opponentRaw.why } : {}),
    },
    seedBase: reqInt(raw, "seedBase", errors),
    games: reqInt(raw, "games", errors),
    alpha: typeof raw.alpha === "number" ? raw.alpha : (errors.push("alpha must be a number"), 0),
    explorationSeeds,
    explorationProvenance: {
      experimentId: reqString(provenanceRaw, "experimentId", errors),
      unitId: reqString(provenanceRaw, "unitId", errors),
      candidatePlanId: reqString(provenanceRaw, "candidatePlanId", errors),
      candidateSha256: reqString(provenanceRaw, "candidateSha256", errors),
      opsSha256: reqString(provenanceRaw, "opsSha256", errors),
      seedLadder: Array.isArray(provenanceRaw.seedLadder) ? provenanceRaw.seedLadder.filter((seed): seed is number => typeof seed === "number") : [],
      endpoint: reqString(provenanceRaw, "endpoint", errors),
      reading: readingRaw,
      reportSha256: reqString(provenanceRaw, "reportSha256", errors),
    },
    priorExperiments,
    heldout: {
      gamesPerOpponent: reqInt(heldoutRaw, "gamesPerOpponent", errors),
      opponents,
    },
    primary: endpointOf(raw.primary, "primary", errors),
    secondary,
    stopRule: reqString(raw, "stopRule", errors),
    humanHypothesis: reqString(raw, "humanHypothesis", errors),
    frozenAt: reqString(raw, "frozenAt", errors),
    budget: {
      evidenceGames: reqInt(budgetRaw, "evidenceGames", errors),
      candidateGames: reqInt(budgetRaw, "candidateGames", errors),
      heldoutGames: reqInt(budgetRaw, "heldoutGames", errors),
      newGamesHardCap: reqInt(budgetRaw, "newGamesHardCap", errors),
      reflectSessions: reqInt(budgetRaw, "reflectSessions", errors),
      reflectTurns: reqInt(budgetRaw, "reflectTurns", errors),
      reflectResponsesHardCap: reqInt(budgetRaw, "reflectResponsesHardCap", errors),
      tokensNonCachedHardCap: reqInt(budgetRaw, "tokensNonCachedHardCap", errors),
    },
  }
  if (raw.section !== "chooseActive") errors.push("section must be chooseActive")
  return { config: errors.length === 0 ? config : null, errors }
}

// ── 路径 / 哈希 / JSON ───────────────────────────────────────────────

function absOf(relPath: string): string {
  return isAbsolute(relPath) ? relPath : resolve(GI, relPath)
}

function relOf(absPath: string): string {
  return resolve(absPath).slice(resolve(GI).length + 1).split("\\").join("/")
}

function sha256OfText(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf-8")) as unknown
}

function jsonBytes(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function writeText(relPath: string, text: string, dryRun: boolean, written: string[]): void {
  const abs = absOf(relPath)
  if (!dryRun) {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, text, "utf-8")
  }
  written.push(relPath)
}

// ── 候选复现（base + 冻结的 3 条 ops → 冻结字节）────────────────────

export interface RebuiltCandidate {
  plan: GamePlanV1
  ops: PlanPatchOp[]
  atomicCommand: { ops: PlanPatchOp[]; atomicSet: { planId: string } }
  patchSetId: string
  diffLeafCount: number
  diffSummary: Record<string, number>
  validation: { ok: boolean; issues: string[] }
  lintFindings: number
  expressibility: { opsDerived: number; reproduced: boolean; blockers: string[] }
}

function validationContextOf(plan: GamePlanV1): PlanValidationContext {
  const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode)
  return plan.context.opponent.kind === "known_deck"
    ? { deck, opponentDeck: DEFAULT_ASSETS_MANAGER.decode(plan.context.opponent.deckCode) }
    : plan.context.opponent.kind === "mirror"
      ? { deck, opponentDeck: deck }
      : { deck }
}

export function rebuildFrozen(base: GamePlanV1, rawOps: unknown, frozenAt: string): { built: RebuiltCandidate | null; errors: string[] } {
  const errors: string[] = []
  if (!Array.isArray(rawOps) || rawOps.length === 0) return { built: null, errors: ["ops file must be a non-empty array"] }
  if (rawOps.length > MAX_OPS) errors.push(`ops count ${rawOps.length} > ${MAX_OPS}`)
  const parsed = parsePlanPatchCommand({ ops: rawOps }, { maxOps: MAX_OPS })
  if (!parsed.ok) return { built: null, errors: [...errors, `ops rejected: ${parsed.errors.join(" | ")}`] }
  const applied = applyPlanPatch(base, parsed.cmd)
  if (!applied.ok) return { built: null, errors: [...errors, `merge rejected: ${applied.errors.join(" | ")}`] }
  const plan = normalizePlanNumericFields(applied.plan)
  plan.parentPlanId = base.planId
  plan.createdAt = frozenAt
  plan.planId = computePlanId(plan)
  const atomicCommand = { ops: parsed.cmd.ops, atomicSet: { planId: plan.planId } }
  const atomicParsed = parsePlanPatchCommand(atomicCommand, { maxOps: MAX_OPS })
  let patchSetId = ""
  if (!atomicParsed.ok) errors.push(`atomicSet rejected: ${atomicParsed.errors.join(" | ")}`)
  else {
    const atomicApplied = applyPlanPatch(base, atomicParsed.cmd)
    if (!atomicApplied.ok) errors.push(`atomicSet merge rejected: ${atomicApplied.errors.join(" | ")}`)
    else {
      const merged = normalizePlanNumericFields(atomicApplied.plan)
      merged.parentPlanId = base.planId
      merged.createdAt = frozenAt
      merged.planId = computePlanId(merged)
      if (stableStringify(merged) !== stableStringify(plan)) errors.push("atomicSet replay does not reproduce the candidate")
      const commit = atomicSetCommitOf({ atomicSet: { planId: plan.planId }, basePlanId: base.planId, mergedPlanId: merged.planId, ops: atomicParsed.cmd.ops })
      if (!commit.ok) errors.push(`atomicSet commit check failed: ${commit.errors.join(" | ")}`)
      else patchSetId = commit.record.patchSetId
    }
  }
  const ctx = validationContextOf(base)
  const repaired = autoRepairPlan(plan, ctx)
  if (repaired.dropped.length > 0) errors.push(`auto-repair dropped ${repaired.dropped.length} rule(s)`)
  const validation = validateGamePlan(repaired.plan, ctx, { sequenceFields: true, optionSequences: false })
  for (const issue of validation.issues.slice(0, 10)) errors.push(`validate: ${issue.path}: ${issue.message}`)
  const lint = lintPlan(repaired.plan, { deck: ctx.deck }, {})
  const diff = planContentDiffOf(base, plan)
  const reproduction = compositeCandidateReproductionOf(base, plan)
  if (!reproduction.reproduced) {
    for (const blocker of reproduction.blockers) errors.push(`expressibility: ${blocker.code}:${blocker.path}`)
  }
  return {
    built: {
      plan,
      ops: parsed.cmd.ops,
      atomicCommand,
      patchSetId,
      diffLeafCount: diff.length,
      diffSummary: planDiffSummaryOf(diff),
      validation: { ok: validation.ok, issues: validation.issues.map((issue) => `${issue.path}: ${issue.message}`) },
      lintFindings: lint.length,
      expressibility: {
        opsDerived: reproduction.expressibility.ops.length,
        reproduced: reproduction.reproduced,
        blockers: reproduction.blockers.map((blocker) => `${blocker.code}:${blocker.path}`),
      },
    },
    errors,
  }
}

// ── 预注册 / 批次 / argv ─────────────────────────────────────────────

export function preregOf(config: ConfirmConfig, base: GamePlanV1, frozen: GamePlanV1, frozenSha: string): Record<string, unknown> {
  const first = (frozen.opening?.chooseActive?.[0]?.characterDefId ?? 0) as number
  return {
    schema: OPENING_PREREG_SCHEMA,
    experimentId: config.experimentId,
    unitId: config.unitId,
    section: config.section,
    primary: config.primary,
    secondary: config.secondary,
    candidate: { section: config.section, defId: first },
    candidateCount: 1,
    frozenPlan: { file: config.frozenPlanFile, sha256: frozenSha, planId: String(frozen.planId), parentPlanId: String(frozen.parentPlanId) },
    planId: base.planId,
    planFile: config.basePlanFile,
    opponentPlanId: config.opponent.planId,
    opponentKind: "plan",
    gameVersion: config.gameVersion,
    seedBase: config.seedBase,
    games: config.games,
    alpha: config.alpha,
    phase: "confirmation",
    explorationSeeds: config.explorationSeeds,
    stopRule: config.stopRule,
    humanHypothesis: config.humanHypothesis,
  }
}

export function evidenceBatchConfigOf(config: ConfirmConfig): Record<string, unknown> {
  return {
    planFile: absOf(config.basePlanFile),
    opponent: { type: "plan", planFile: absOf(config.opponent.planFile) },
    opponentDeckCode: config.opponent.deckCode,
    games: config.games,
    seedBase: config.seedBase,
    alternateFirstPlayer: true,
    concurrency: 4,
    outDir: absOf(config.evidenceDir),
    gameVersion: config.gameVersion,
    traceSignatures: "lean",
  }
}

export function heldoutBatchConfigOf(config: ConfirmConfig, opponent: HeldoutOpponent): Record<string, unknown> {
  return {
    planFile: absOf(config.frozenPlanFile),
    opponent: { type: "plan", planFile: absOf(opponent.planFile) },
    opponentDeckCode: opponent.deckCode,
    games: opponent.games,
    seedBase: opponent.seedBase,
    alternateFirstPlayer: true,
    concurrency: 4,
    outDir: absOf(`${config.heldoutDir}/${opponent.id}`),
    gameVersion: config.gameVersion,
    traceSignatures: "lean",
  }
}

export function probeSidecarPathOf(config: ConfirmConfig): string {
  return `${config.evidenceDir}/plan.side0.opening-probe.json`
}

export function probeArgvOf(config: ConfirmConfig): string[] {
  return [
    "--run-dir", absOf(config.evidenceDir),
    "--out", absOf(config.probeOutDir),
    "--plan", absOf(config.basePlanFile),
    "--side", "0",
    "--sections", config.section,
    "--games", String(config.games),
    "--max-candidates", "1",
    "--seed-base", String(config.seedBase),
    "--trace-signatures", "lean",
    "--concurrency", "4",
    "--alpha", String(config.alpha),
    "--reuse-baseline",
    "--prereg", absOf(config.preregFile),
    "--candidate-plan", absOf(config.frozenPlanFile),
    "--sidecar", absOf(probeSidecarPathOf(config)),
  ]
}

export function reflectArgvOf(config: ConfirmConfig): string[] {
  return [
    "--run-dir", absOf(config.evidenceDir),
    "--side", "0",
    "--out", absOf(config.reflectOutFile),
    "--patch",
    "--route-audit", "on",
    "--turns", String(config.budget.reflectTurns),
    "--max-patch-ops", "8",
    "--evidence", "engine-only",
    "--model", "deepseek-flash",
    "--max-tokens", "65536",
  ]
}

export function commandLineOf(tool: string, argv: readonly string[]): string {
  return `${tool} -- ${argv.map((arg) => JSON.stringify(arg)).join(" ")}`
}

// ── 校验 ─────────────────────────────────────────────────────────────

export function checkExperiment(config: ConfirmConfig): { errors: string[]; lines: string[]; patchSetId: string; candidatePlanId: string } {
  const errors: string[] = []
  const lines: string[] = []
  const base = readJson(absOf(config.basePlanFile)) as GamePlanV1
  const baseId = computePlanId(base)
  if (baseId !== base.planId) errors.push(`base file planId ${String(base.planId)} ≠ content-addressed ${baseId}`)
  if (sha256OfFile(absOf(config.basePlanFile)) !== config.baseSha256) errors.push("base file sha256 ≠ configured baseSha256 (byte reuse broken)")
  if (sha256OfFile(absOf(config.basePlanFile)) !== sha256OfFile(absOf(config.sourceBasePlanFile))) errors.push("base file bytes ≠ exploration source bytes")
  if (sha256OfFile(absOf(config.frozenPlanFile)) !== config.frozenSha256) errors.push("frozen file sha256 ≠ configured frozenSha256 (byte reuse broken)")
  if (sha256OfFile(absOf(config.frozenPlanFile)) !== sha256OfFile(absOf(config.sourceFrozenPlanFile))) errors.push("frozen file bytes ≠ exploration source bytes")
  if (sha256OfFile(absOf(config.opsFile)) !== config.opsSha256) errors.push("ops file sha256 ≠ configured opsSha256")
  if (sha256OfFile(absOf(config.opsFile)) !== sha256OfFile(absOf(config.sourceOpsFile))) errors.push("ops file bytes ≠ exploration source bytes")
  lines.push(`base: ${config.basePlanFile} planId=${baseId}`)
  lines.push(`frozen: ${config.frozenPlanFile} sha256=${sha256OfFile(absOf(config.frozenPlanFile)).slice(0, 16)}…`)

  const frozen = readJson(absOf(config.frozenPlanFile)) as GamePlanV1
  const frozenId = computePlanId(frozen)
  if (frozenId !== frozen.planId) errors.push(`frozen planId ${String(frozen.planId)} ≠ content-addressed ${frozenId}`)
  if (frozen.parentPlanId !== baseId) errors.push(`frozen parent ${String(frozen.parentPlanId)} ≠ base ${baseId}`)
  if (frozen.context.deckCode !== config.deckCode) errors.push("frozen deckCode ≠ config deckCode")
  if (frozen.context.gameVersion !== config.gameVersion) errors.push("frozen gameVersion ≠ config gameVersion")
  const frozenFirst = frozen.opening?.chooseActive?.[0]?.characterDefId ?? null
  const baseFirst = base.opening?.chooseActive?.[0]?.characterDefId ?? null
  if (frozenFirst === null) errors.push("frozen opening is empty")
  if (frozenFirst !== null && frozenFirst === baseFirst) errors.push("frozen opening equals base opening (no-op)")

  const rebuilt = rebuildFrozen(base, readJson(absOf(config.opsFile)), config.frozenAt)
  for (const error of rebuilt.errors) errors.push(`rebuild: ${error}`)
  let patchSetId = ""
  if (rebuilt.built !== null) {
    patchSetId = rebuilt.built.patchSetId
    if (stableStringify(rebuilt.built.plan) !== stableStringify(frozen)) errors.push("base + frozen 3 ops + lineage does NOT reproduce the frozen bytes")
    if (rebuilt.built.plan.planId !== frozenId) errors.push("rebuild planId ≠ frozen planId")
    if (!rebuilt.built.expressibility.reproduced) errors.push("composite expressibility not reproduced")
    lines.push(`rebuild: ops=${rebuilt.built.ops.length} planId=${rebuilt.built.plan.planId} parent=${String(rebuilt.built.plan.parentPlanId)} patchSet=${patchSetId} diff=${rebuilt.built.diffLeafCount} ${JSON.stringify(rebuilt.built.diffSummary)} validate=${rebuilt.built.validation.ok} lint=${rebuilt.built.lintFindings}`)
  }
  const atomicRaw = readJson(absOf(config.atomicSetFile))
  if (rebuilt.built !== null && stableStringify(atomicRaw) !== stableStringify(rebuilt.built.atomicCommand)) errors.push("atomic-set file ≠ the command that replays the candidate")

  // 预注册
  const preregRaw = readJson(absOf(config.preregFile))
  const parsedPrereg = parseOpeningProbePrereg(preregRaw)
  for (const error of parsedPrereg.errors) errors.push(`prereg: ${error}`)
  if (parsedPrereg.prereg !== null) {
    const mismatches = preregRunMismatchErrorsOf(parsedPrereg.prereg, {
      sections: [config.section],
      planId: baseId,
      opponentPlanId: config.opponent.planId,
      gameVersion: config.gameVersion,
      seedBase: config.seedBase,
      games: config.games,
      candidateArmGames: config.games,
      alpha: config.alpha,
      reuseBaseline: true,
      maxCandidates: 1,
      frozenPlan: { fileSha256: sha256OfFile(absOf(config.frozenPlanFile)), planId: frozenId, parentPlanId: baseId },
    })
    for (const error of mismatches) errors.push(`prereg: ${error}`)
    if (parsedPrereg.prereg.phase !== "confirmation") errors.push("prereg.phase must be confirmation")
    const overlap = seedOverlapOf(config.explorationSeeds, seedLadderOf(config.seedBase, config.games))
    if (overlap.length > 0) errors.push(`confirmation seeds overlap exploration seeds: ${overlap.join(",")}`)
    lines.push(`prereg: ${config.preregFile} sha256=${sha256OfFile(absOf(config.preregFile)).slice(0, 16)}… phase=${String(parsedPrereg.prereg.phase)} primary=${parsedPrereg.prereg.primary.endpoint} explorationSeeds=${config.explorationSeeds[0]}..${config.explorationSeeds.at(-1)} confirmSeeds=${config.seedBase}..${config.seedBase + config.games - 1}`)
  }

  // 种子：确认期 × 探索期 × held-out 阶梯两两不相交
  const confirmSeeds = seedLadderOf(config.seedBase, config.games)
  const ladders = [
    { id: "exploration", seeds: config.explorationSeeds },
    { id: "confirm", seeds: confirmSeeds },
    ...config.heldout.opponents.map((opponent) => ({ id: `heldout:${opponent.id}`, seeds: seedLadderOf(opponent.seedBase, opponent.games) })),
  ]
  for (let i = 0; i < ladders.length; i += 1) {
    for (let k = i + 1; k < ladders.length; k += 1) {
      const overlap = seedOverlapOf(ladders[i]!.seeds, ladders[k]!.seeds)
      if (overlap.length > 0) errors.push(`seed overlap ${ladders[i]!.id} ∩ ${ladders[k]!.id}: ${overlap.slice(0, 8).join(",")}`)
    }
  }
  lines.push(`seed ladders: ${ladders.map((ladder) => `${ladder.id} ${ladder.seeds[0]}..${ladder.seeds.at(-1)} (${ladder.seeds.length})`).join(" | ")}`)

  // 预算
  const games = config.budget.evidenceGames + config.budget.candidateGames + config.budget.heldoutGames
  if (games > config.budget.newGamesHardCap) errors.push(`budget: ${games} games > hard cap ${config.budget.newGamesHardCap}`)
  lines.push(`games: evidence ${config.budget.evidenceGames} + probe ${config.budget.candidateGames} + heldout ${config.budget.heldoutGames} = ${games} (hard cap ${config.budget.newGamesHardCap}); reflect sessions ${config.budget.reflectSessions}, turns ${config.budget.reflectTurns}, responses ${config.budget.reflectResponsesHardCap}, noncached tokens ≤${config.budget.tokensNonCachedHardCap}`)

  // held-out 身份
  for (const [index, opponent] of config.heldout.opponents.entries()) {
    const plan = readJson(absOf(opponent.planFile)) as GamePlanV1
    if (plan.planId !== opponent.planId) errors.push(`heldout[${index}] ${opponent.id}: declared planId ${String(plan.planId)} ≠ config ${opponent.planId}`)
    if (plan.context.deckCode !== opponent.deckCode) errors.push(`heldout[${index}] ${opponent.id}: deckCode mismatch`)
    if (opponent.games !== config.heldout.gamesPerOpponent) errors.push(`heldout[${index}] ${opponent.id}: games ≠ gamesPerOpponent`)
  }
  return { errors, lines, patchSetId, candidatePlanId: frozenId }
}

// ── materialize ──────────────────────────────────────────────────────

export interface MaterializeResult {
  errors: string[]
  lines: string[]
  written: string[]
}

export function materialize(config: ConfirmConfig, dryRun: boolean): MaterializeResult {
  const errors: string[] = []
  const lines: string[] = []
  const written: string[] = []

  // 1) 逐字节复用 base / frozen / ops
  const baseBytes = readFileSync(absOf(config.sourceBasePlanFile), "utf-8")
  if (sha256OfText(baseBytes) !== config.baseSha256) errors.push("source base sha256 ≠ configured baseSha256")
  writeText(config.basePlanFile, baseBytes, dryRun, written)
  const opsBytes = readFileSync(absOf(config.sourceOpsFile), "utf-8")
  if (sha256OfText(opsBytes) !== config.opsSha256) errors.push("source ops sha256 ≠ configured opsSha256")
  writeText(config.opsFile, opsBytes, dryRun, written)
  const frozenBytes = readFileSync(absOf(config.sourceFrozenPlanFile), "utf-8")
  if (sha256OfText(frozenBytes) !== config.frozenSha256) errors.push("source frozen sha256 ≠ configured frozenSha256")
  writeText(config.frozenPlanFile, frozenBytes, dryRun, written)
  if (errors.length > 0) return { errors, lines, written }

  const base = JSON.parse(baseBytes) as GamePlanV1
  const frozen = JSON.parse(frozenBytes) as GamePlanV1
  const rebuilt = rebuildFrozen(base, JSON.parse(opsBytes) as unknown, config.frozenAt)
  for (const error of rebuilt.errors) errors.push(`rebuild: ${error}`)
  if (rebuilt.built === null) return { errors, lines, written }
  if (stableStringify(rebuilt.built.plan) !== stableStringify(frozen)) errors.push("base + frozen ops + lineage does not reproduce the frozen bytes")
  if (rebuilt.built.plan.planId !== frozen.planId) errors.push(`rebuild planId ${rebuilt.built.plan.planId} ≠ frozen planId ${String(frozen.planId)}`)
  writeText(config.atomicSetFile, jsonBytes(rebuilt.built.atomicCommand), dryRun, written)
  writeText(config.diffFile, jsonBytes(planContentDiffOf(base, frozen)), dryRun, written)
  lines.push(`reuse: base planId=${base.planId} frozen planId=${frozen.planId} parent=${String(frozen.parentPlanId)} ops=${rebuilt.built.ops.length} patchSet=${rebuilt.built.patchSetId}`)

  // 2) 预注册（phase=confirmation + explorationSeeds + 单候选 frozenPlan）
  const frozenSha = sha256OfText(frozenBytes)
  const prereg = preregOf(config, base, frozen, frozenSha)
  const parsed = parseOpeningProbePrereg(prereg)
  for (const error of parsed.errors) errors.push(`prereg: ${error}`)
  if (parsed.prereg === null) return { errors, lines, written }
  const mismatches = preregRunMismatchErrorsOf(parsed.prereg, {
    sections: [config.section],
    planId: base.planId,
    opponentPlanId: config.opponent.planId,
    gameVersion: config.gameVersion,
    seedBase: config.seedBase,
    games: config.games,
    candidateArmGames: config.games,
    alpha: config.alpha,
    reuseBaseline: true,
    maxCandidates: 1,
    frozenPlan: { fileSha256: frozenSha, planId: String(frozen.planId), parentPlanId: base.planId },
  })
  for (const error of mismatches) errors.push(`prereg: ${error}`)
  if (errors.length > 0) return { errors, lines, written }
  writeText(config.preregFile, jsonBytes(prereg), dryRun, written)

  // 3) freeze 记录
  const freeze = {
    schema: "strategy-discovery-final-freeze/1",
    experimentId: config.experimentId,
    frozenAt: config.frozenAt,
    base: { file: config.basePlanFile, sourceFile: config.sourceBasePlanFile, planId: base.planId, sha256: config.baseSha256, reused: true },
    opponent: config.opponent,
    seeds: { confirmSeedBase: config.seedBase, confirmLadder: seedLadderOf(config.seedBase, config.games), explorationSeeds: config.explorationSeeds },
    candidate: {
      id: config.unitId,
      sourcePlanId: config.explorationProvenance.candidatePlanId,
      file: config.frozenPlanFile,
      sourceFile: config.sourceFrozenPlanFile,
      sha256: frozenSha,
      planId: frozen.planId,
      parentPlanId: base.planId,
      opsFile: config.opsFile,
      opsSourceFile: config.sourceOpsFile,
      opsSha256: config.opsSha256,
      opsCount: rebuilt.built.ops.length,
      atomicSetFile: config.atomicSetFile,
      atomicSetSha256: sha256OfText(jsonBytes(rebuilt.built.atomicCommand)),
      patchSetId: rebuilt.built.patchSetId,
      reconstructableFromOps: stableStringify(rebuilt.built.plan) === stableStringify(frozen),
      diffLeafCount: rebuilt.built.diffLeafCount,
      diffSummary: rebuilt.built.diffSummary,
      expressibility: rebuilt.built.expressibility,
      validation: rebuilt.built.validation,
      lintFindings: rebuilt.built.lintFindings,
    },
    preregFile: config.preregFile,
    preregSha256: sha256OfText(jsonBytes(prereg)),
    heldout: {
      dir: config.heldoutDir,
      gamesPerOpponent: config.heldout.gamesPerOpponent,
      opponents: config.heldout.opponents.map((opponent) => ({ id: opponent.id, planId: opponent.planId, deckCode: opponent.deckCode, seedBase: opponent.seedBase, games: opponent.games })),
    },
    budget: config.budget,
  }
  writeText(config.freezeFile, jsonBytes(freeze), dryRun, written)

  // 4) 跨根 annex（探索 provenance + 种子不相交机检）
  const confirmSeeds = seedLadderOf(config.seedBase, config.games)
  const annex = {
    schema: "strategy-discovery-cross-root-annex/1",
    experimentId: config.experimentId,
    priorExperiments: config.priorExperiments.map((experiment) => ({ ...experiment })),
    exploration: {
      experimentId: config.explorationProvenance.experimentId,
      unitId: config.explorationProvenance.unitId,
      candidatePlanId: config.explorationProvenance.candidatePlanId,
      candidateSha256: config.explorationProvenance.candidateSha256,
      opsSha256: config.explorationProvenance.opsSha256,
      seedLadder: config.explorationProvenance.seedLadder,
      endpoint: config.explorationProvenance.endpoint,
      reading: config.explorationProvenance.reading,
      reportSha256: config.explorationProvenance.reportSha256,
      note: "exploratory read only: it is the hypothesis source for this confirmation; the exploration seeds are never reused (P0-2).",
    },
    confirmation: {
      confirmSeeds,
      explorationSeedsDeclared: config.explorationSeeds,
      seedOverlapExplorationVsConfirm: seedOverlapOf(config.explorationSeeds, confirmSeeds),
      heldoutLadders: config.heldout.opponents.map((opponent) => ({ id: opponent.id, seeds: seedLadderOf(opponent.seedBase, opponent.games) })),
      heldoutOverlapWithConfirm: config.heldout.opponents.map((opponent) => ({ id: opponent.id, overlap: seedOverlapOf(seedLadderOf(opponent.seedBase, opponent.games), confirmSeeds) })),
    },
  }
  writeText(config.annexFile, jsonBytes(annex), dryRun, written)

  // 5) batch configs
  writeText(`${config.evidenceDir}/evidence.config.json`, jsonBytes(evidenceBatchConfigOf(config)), dryRun, written)
  for (const opponent of config.heldout.opponents) {
    writeText(`${config.heldoutDir}/${opponent.id}.config.json`, jsonBytes(heldoutBatchConfigOf(config, opponent)), dryRun, written)
  }
  return { errors, lines, written }
}

// ── final-check（reflect 之后）────────────────────────────────────────

export interface FinalCheck {
  ok: boolean
  errors: string[]
  lines: string[]
  record: Record<string, unknown>
}

export function finalCheck(config: ConfirmConfig): FinalCheck {
  const errors: string[] = []
  const lines: string[] = []
  const planPath = absOf(config.reflectOutFile)
  const harnessPath = `${planPath}.harness.json`
  const reflectionPath = `${planPath}.reflection.json`
  if (!existsSync(planPath)) return { ok: false, errors: [`reflect plan missing: ${config.reflectOutFile}`], lines, record: {} }
  if (!existsSync(harnessPath)) errors.push("reflect harness sidecar missing")
  // reflection sidecar 缺失 = salvage 路径的正常形态；accepted-patchset.json 才是提交事实的来源，
  // 因此这里只记录、不当作错误（提交与裸 final 的判定在下面各自独立的检查里）。
  const reflectionSidecarMissing = !existsSync(reflectionPath)
  const plan = JSON.parse(readFileSync(planPath, "utf-8")) as GamePlanV1
  const harness = existsSync(harnessPath) ? (JSON.parse(readFileSync(harnessPath, "utf-8")) as Record<string, unknown>) : {}
  const reflection = existsSync(reflectionPath) ? (JSON.parse(readFileSync(reflectionPath, "utf-8")) as Record<string, unknown>) : {}
  const planId = computePlanId(plan)
  const frozen = readJson(absOf(config.frozenPlanFile)) as GamePlanV1
  const artifactQuality = (isRecord(harness.artifactQuality) ? harness.artifactQuality : {}) as Record<string, unknown>
  const routeAudit = (isRecord(reflection.routeAudit) ? reflection.routeAudit : isRecord(harness.routeAudit) ? harness.routeAudit : {}) as Record<string, unknown>
  const tokens = (isRecord(harness.tokens) ? harness.tokens : {}) as Record<string, number>
  const patchSets = Array.isArray(reflection.patchSets) ? (reflection.patchSets as Record<string, unknown>[]) : []
  const noncached = (tokens.prompt ?? 0) - (tokens.cached ?? 0) + (tokens.completion ?? 0) + (tokens.reasoning ?? 0)
  const binding = patchSets.find((record) => {
    const candidate = isRecord(record.candidatePlan) ? record.candidatePlan : null
    return candidate !== null && candidate.planId === config.explorationProvenance.candidatePlanId && candidate.parentPlanId === frozen.parentPlanId
  })
  // ── P1-7 audited payload：probe 报告里的 canonical ops / opsSha256 / predictions ──
  const probeJsonPath = absOf(`${config.probeOutDir}/opening-probe.json`)
  let probePayload: { ops: readonly unknown[] | null; opsSha256: string | null; predictions: unknown; atomicExpressible: boolean | null } = {
    ops: null,
    opsSha256: null,
    predictions: null,
    atomicExpressible: null,
  }
  if (existsSync(probeJsonPath)) {
    const probe = JSON.parse(readFileSync(probeJsonPath, "utf-8")) as Record<string, unknown>
    const candidates = Array.isArray(probe.candidates) ? (probe.candidates as Record<string, unknown>[]) : []
    const frozenPlan = candidates.length > 0 && isRecord(candidates[0]!.frozenPlan) ? (candidates[0]!.frozenPlan as Record<string, unknown>) : null
    if (frozenPlan !== null) {
      probePayload = {
        ops: Array.isArray(frozenPlan.ops) ? (frozenPlan.ops as unknown[]) : null,
        opsSha256: typeof frozenPlan.opsSha256 === "string" ? frozenPlan.opsSha256 : null,
        predictions: frozenPlan.predictions ?? null,
        atomicExpressible: typeof frozenPlan.atomicExpressible === "boolean" ? frozenPlan.atomicExpressible : null,
      }
    }
  }
  const expectedPatchSetId = probePayload.ops !== null && probePayload.ops.length > 0
    ? atomicPatchSetIdOf({ basePlanId: String(frozen.parentPlanId), planId: String(frozen.planId), ops: probePayload.ops as never })
    : null
  // ── 被接受的那条 composite patch 命令（transcript 里 feedback=accepted 的 patch）──
  const acceptedPatches: {
    turn: number
    hasAtomicSet: boolean
    useCandidateOps: boolean | null
    candidateOpsSha256: string | null
    sentOps: boolean
    sentPredictions: unknown
    mergedPlanId: string | null
  }[] = []
  const transcriptPath = `${planPath}.transcript.jsonl`
  if (existsSync(transcriptPath)) {
    const lines = readFileSync(transcriptPath, "utf-8").trim().split(/\r?\n/)
    for (const line of lines) {
      let turnRecord: Record<string, unknown>
      try {
        turnRecord = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      const feedback = typeof turnRecord.feedback === "string" ? turnRecord.feedback : ""
      // 普通 patch 的接受反馈是 "patch merged (...)"；少数路径写 "patch accepted"。
      if (turnRecord.command !== "patch" || !(feedback.startsWith("patch accepted") || feedback.startsWith("patch merged"))) continue
      try {
        const cmd = (typeof turnRecord.raw === "string" ? JSON.parse(turnRecord.raw) : turnRecord.raw) as Record<string, unknown>
        const atomic = isRecord(cmd.atomicSet) ? cmd.atomicSet : {}
        const mergedMatch = /planId=([0-9a-f]{12})/.exec(feedback)
        acceptedPatches.push({
          turn: typeof turnRecord.turn === "number" ? turnRecord.turn : 0,
          hasAtomicSet: cmd.atomicSet !== undefined,
          useCandidateOps: atomic.useCandidateOps === true ? true : null,
          candidateOpsSha256: typeof atomic.candidateOpsSha256 === "string" ? atomic.candidateOpsSha256 : null,
          sentOps: cmd.ops !== undefined,
          sentPredictions: cmd.predictions ?? null,
          mergedPlanId: mergedMatch === null ? null : mergedMatch[1]!,
        })
      } catch {
        continue
      }
    }
  }
  const acceptedPatch = acceptedPatches.at(-1) ?? null
  const compositePatch = [...acceptedPatches].reverse().find((patch) => patch.hasAtomicSet) ?? null
  // exact-package: accepted-patchset sidecar (independent record, not rewritten by salvage)
  const acceptedPatchSetPath = `${planPath}.accepted-patchset.json`
  let acceptedPatchSet: Record<string, unknown> | null = null
  if (existsSync(acceptedPatchSetPath)) {
    try {
      acceptedPatchSet = JSON.parse(readFileSync(acceptedPatchSetPath, "utf-8")) as Record<string, unknown>
    } catch {
      acceptedPatchSet = null
    }
  }
  // last command (bare-final detection)
  let finalCommand: { present: boolean; bare: boolean; keys: string[]; lockRejected: boolean; repaired: boolean } = { present: false, bare: false, keys: [], lockRejected: false, repaired: false }
  if (existsSync(transcriptPath)) {
    const turnRecords = readFileSync(transcriptPath, "utf-8").trim().split(/\r?\n/).map((line: string) => {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        return null
      }
    })
    for (const turnRecord of turnRecords) {
      if (turnRecord === null || turnRecord.command !== "final") continue
      const feedback = typeof turnRecord.feedback === "string" ? turnRecord.feedback : ""
      const lockRejected = feedback.includes("the exact-package commit is final")
      const rawText = typeof turnRecord.raw === "string" ? turnRecord.raw : JSON.stringify(turnRecord.raw)
      // 严格的 bare-final 缺尾 `}` 修复检测（llm.ts 的 repairBareFinalCommand 语义的子集：
      // 只追加缺失的 `}`，补后必须 parse 成 {action:"final"}）。
      let parsedRaw: Record<string, unknown> | null = null
      let repaired = false
      try {
        parsedRaw = JSON.parse(rawText) as Record<string, unknown>
      } catch {
        let depth = 0
        let inString = false
        let escaped = false
        let bad = false
        for (const ch of rawText) {
          if (inString) {
            if (escaped) escaped = false
            else if (ch === "\\") escaped = true
            else if (ch === '"') inString = false
            continue
          }
          if (ch === '"') inString = true
          else if (ch === "{") depth += 1
          else if (ch === "}") depth -= 1
        }
        if (!inString && depth > 0) {
          try {
            const candidate = JSON.parse(rawText + "}".repeat(depth)) as Record<string, unknown>
            if (candidate !== null && typeof candidate === "object" && candidate.action === "final") {
              parsedRaw = candidate
              repaired = true
            }
          } catch {
            bad = true
          }
        }
        if (bad) parsedRaw = null
      }
      if (parsedRaw !== null) {
        // bare final 判定：final 允许携带 narration/verdict 字段（result / predictionPostmortem /
        // ruleVerdicts），但不得携带任何 plan-like payload（revisedPlan / plan / revisedPredictions / predictions）。
        const narration = new Set(["action", "result", "predictionPostmortem", "ruleVerdicts"])
        const keys = Object.keys(parsedRaw).filter((key) => !narration.has(key))
        const resultPayload = parsedRaw.result !== null && typeof parsedRaw.result === "object" && !Array.isArray(parsedRaw.result)
          ? Object.keys(parsedRaw.result as Record<string, unknown>).filter((key) => ["revisedPlan", "plan", "revisedPredictions", "predictions"].includes(key))
          : []
        const payloadKeys = [...keys, ...resultPayload.map((key) => `result.${key}`)]
        finalCommand = {
          present: true,
          bare: payloadKeys.length === 0 && !lockRejected,
          keys: lockRejected && payloadKeys.length === 0 ? ["<lock-rejected>"] : payloadKeys,
          lockRejected,
          repaired,
        }
      } else {
        // raw 被 transcript 截断时，用反馈文案判定：exact-package 锁的拒绝说明它带了 payload 且会漂移。
        finalCommand = { present: true, bare: false, keys: [lockRejected ? "<lock-rejected-payload-final>" : "<unparseable>"], lockRejected, repaired }
      }
    }
  }
  const record: Record<string, unknown> = {
    planFile: config.reflectOutFile,
    planId,
    declaredPlanId: plan.planId,
    parentPlanId: plan.parentPlanId,
    expectedPlanId: config.explorationProvenance.candidatePlanId,
    expectedParentPlanId: frozen.parentPlanId,
    matchesFrozenBytes: stableStringify(plan) === stableStringify(frozen),
    matchesFrozenContent: computePlanId(plan) === computePlanId(frozen) && planContentDiffOf(frozen, plan).filter((entry) => !/^(planId|parentPlanId|derivedFromPlanId|createdAt|sampling)(\.|$)/.test(entry.path)).length === 0,
    frozenVsFinalDiff: planContentDiffOf(frozen, plan).map((entry) => entry.path),
    branch: routeAudit.branch ?? null,
    patchSetId: reflection.patchSetId ?? null,
    patchSets: patchSets.map((patchSet) => ({ patchSetId: patchSet.patchSetId, planId: patchSet.planId, basePlanId: patchSet.basePlanId, opsCount: patchSet.opsCount, hasCandidatePlan: isRecord(patchSet.candidatePlan) })),
    candidatePlanBinding: binding !== undefined,
    expectedPatchSetId,
    auditedPayload: {
      atomicExpressible: probePayload.atomicExpressible,
      opsCount: probePayload.ops?.length ?? null,
      opsSha256: probePayload.opsSha256,
      predictions: probePayload.predictions,
      predictionsChanged: probePayload.predictions !== null,
    },
    acceptedPatch,
    acceptedCompositePatch: compositePatch,
    acceptedPatches,
    finalCommand,
    acceptedPatchSetSidecar: acceptedPatchSet === null ? null : {
      schema: acceptedPatchSet.schema ?? null,
      patchSetId: acceptedPatchSet.patchSetId ?? null,
      planId: acceptedPatchSet.planId ?? null,
      basePlanId: acceptedPatchSet.basePlanId ?? null,
      useCandidateOps: acceptedPatchSet.useCandidateOps ?? null,
      candidateOpsSha256: acceptedPatchSet.candidateOpsSha256 ?? null,
      candidatePlanBinding: acceptedPatchSet.candidatePlanBinding ?? null,
      patchSetsCount: Array.isArray(acceptedPatchSet.patchSets) ? (acceptedPatchSet.patchSets as unknown[]).length : 0,
    },
    status: artifactQuality.status ?? null,
    admissible: artifactQuality.admissible ?? harness.admissible ?? null,
    scopeComplete: artifactQuality.scopeComplete ?? null,
    planWritten: harness.planWritten ?? null,
    turns: harness.turns ?? null,
    freeRetries: harness.freeRetries ?? null,
    protocolErrors: harness.protocolErrors ?? null,
    terminatedBy: harness.terminatedBy ?? null,
    model: harness.model ?? null,
    tokens: {
      prompt: tokens.prompt ?? null,
      cached: tokens.cached ?? null,
      completion: tokens.completion ?? null,
      reasoning: tokens.reasoning ?? null,
      noncached,
      hardCap: config.budget.tokensNonCachedHardCap,
    },
  }
  if (plan.planId !== planId) errors.push(`final declared planId ${String(plan.planId)} ≠ content-addressed ${planId}`)
  if (planId !== config.explorationProvenance.candidatePlanId) errors.push(`final planId ${planId} ≠ tested candidate ${config.explorationProvenance.candidatePlanId}`)
  if (plan.parentPlanId !== frozen.parentPlanId) errors.push(`final parentPlanId ${String(plan.parentPlanId)} ≠ base ${String(frozen.parentPlanId)}`)
  const frozenVsFinal = planContentDiffOf(frozen, plan)
  const substantiveDiff = frozenVsFinal.filter((entry) => !/^(planId|parentPlanId|derivedFromPlanId|createdAt|sampling)(\.|$)/.test(entry.path))
  if (substantiveDiff.length > 0) errors.push(`final plan content differs from the frozen package in ${substantiveDiff.length} leaf/leaves`)
  if (routeAudit.branch !== "composite_rewrite") errors.push(`routeAudit.branch = ${String(routeAudit.branch)} (not composite_rewrite)`)
  const reflectionPresent = existsSync(reflectionPath)
  if (reflectionPresent) {
    if (typeof reflection.patchSetId !== "string" || reflection.patchSetId === "") errors.push("patchSetId missing in reflection sidecar")
    if (patchSets.length === 0) errors.push("patchSets missing in reflection sidecar")
    if (binding === undefined) errors.push("no patchSet in the reflection sidecar carries the tested candidatePlan binding (planId/parent)")
  } else {
    lines.push("note: reflection sidecar absent (salvage path); the accepted commit is recorded in units/reflect/C.json.accepted-patchset.json")
  }
  if (probePayload.opsSha256 === null) errors.push("probe report carries no audited canonical ops sha256 (payload path not exercised)")
  if (acceptedPatches.length === 0) errors.push("no accepted patch command was found in the transcript")
  if (compositePatch === null) errors.push("no accepted composite patch (atomicSet) was found in the transcript")
  if (compositePatch !== null) {
    if (compositePatch.useCandidateOps !== true) errors.push("the accepted composite patch did not use atomicSet.useCandidateOps=true")
    if (compositePatch.sentOps) errors.push("the accepted composite patch still transcribed ops (useCandidateOps mode must not send ops)")
    if (probePayload.opsSha256 !== null && compositePatch.candidateOpsSha256 !== probePayload.opsSha256) {
      errors.push(`atomicSet.candidateOpsSha256 ${String(compositePatch.candidateOpsSha256)} ≠ audited canonical ops sha256 ${probePayload.opsSha256}`)
    }
    if (probePayload.ops !== null && probePayload.opsSha256 !== null) {
      const recomputed = patchOpsSha256Of(probePayload.ops as never)
      if (recomputed !== probePayload.opsSha256) errors.push(`audited payload ops recompute to ${recomputed} ≠ reported ${probePayload.opsSha256}`)
    }
    if (probePayload.predictions !== null && compositePatch.sentPredictions !== null) errors.push("the accepted command sent predictions although the audited payload owns them")
    if (compositePatch.mergedPlanId !== String(frozen.planId)) errors.push(`the accepted composite patch merged to ${String(compositePatch.mergedPlanId)} ≠ tested planId ${String(frozen.planId)}`)
  }
  // exact-package lock + accepted-patchset record + bare final
  if (acceptedPatchSet === null) errors.push("accepted-patchset sidecar missing (units/reflect/C.json.accepted-patchset.json)")
  else {
    if (acceptedPatchSet.schema !== "AcceptedPatchSetV1") errors.push(`accepted-patchset schema = ${String(acceptedPatchSet.schema)} (not AcceptedPatchSetV1)`)
    if (expectedPatchSetId !== null && acceptedPatchSet.patchSetId !== expectedPatchSetId) errors.push(`accepted-patchset patchSetId ${String(acceptedPatchSet.patchSetId)} mismatch derived ${expectedPatchSetId}`)
    if (acceptedPatchSet.planId !== String(frozen.planId)) errors.push(`accepted-patchset planId ${String(acceptedPatchSet.planId)} mismatch tested ${String(frozen.planId)}`)
    if (acceptedPatchSet.basePlanId !== String(frozen.parentPlanId)) errors.push(`accepted-patchset basePlanId ${String(acceptedPatchSet.basePlanId)} mismatch base ${String(frozen.parentPlanId)}`)
    if (acceptedPatchSet.useCandidateOps !== true) errors.push("accepted-patchset useCandidateOps is not true")
    if (probePayload.opsSha256 !== null && acceptedPatchSet.candidateOpsSha256 !== probePayload.opsSha256) errors.push(`accepted-patchset candidateOpsSha256 ${String(acceptedPatchSet.candidateOpsSha256)} mismatch audited ${probePayload.opsSha256}`)
    const sidecarBinding = isRecord(acceptedPatchSet.candidatePlanBinding) ? acceptedPatchSet.candidatePlanBinding : null
    if (sidecarBinding === null) errors.push("accepted-patchset carries no candidatePlanBinding")
    else {
      if (sidecarBinding.sha256 !== sha256OfFile(absOf(config.frozenPlanFile))) errors.push("accepted-patchset candidatePlanBinding.sha256 differs from the frozen file sha256")
      if (sidecarBinding.planId !== String(frozen.planId)) errors.push("accepted-patchset candidatePlanBinding.planId differs from the tested planId")
      if (sidecarBinding.parentPlanId !== String(frozen.parentPlanId)) errors.push("accepted-patchset candidatePlanBinding.parentPlanId differs from the base planId")
      if (acceptedPatchSet.predictions !== undefined && stableStringify(acceptedPatchSet.predictions) !== stableStringify(frozen.predictions)) errors.push("accepted-patchset predictions differ from the frozen predictions")
    }
    if (!Array.isArray(acceptedPatchSet.patchSets) || acceptedPatchSet.patchSets.length === 0) errors.push("accepted-patchset has no patchSets records")
  }
  const afterComposite = compositePatch === null ? [] : acceptedPatches.filter((patch) => patch.turn > compositePatch.turn)
  if (afterComposite.length > 0) errors.push(`a patch was accepted AFTER the exact-package commit (turn ${afterComposite.map((patch) => patch.turn).join(",")}) - the exact-package lock should have rejected it`)
  if (!finalCommand.present) errors.push("no final command was found in the transcript (the run did not close with a bare final)")
  else if (!finalCommand.bare) errors.push(`the final command carried a payload (${finalCommand.keys.join(",")}) - the exact-package contract requires a bare final`)
  if (harness.terminatedBy !== "final") errors.push(`terminatedBy = ${String(harness.terminatedBy)} (not final: turn-cap/salvage is a failed landing for this contract)`)
  if (!reflectionSidecarMissing && expectedPatchSetId !== null && reflection.patchSetId !== expectedPatchSetId) {
    errors.push(`patchSetId ${String(reflection.patchSetId)} ≠ expected ${expectedPatchSetId} computed from the audited payload ops`)
  }
  if (artifactQuality.status !== "final") errors.push(`artifactQuality.status = ${String(artifactQuality.status)} (not final)`)
  if ((artifactQuality.admissible ?? harness.admissible) !== true) errors.push("admissible ≠ true")
  if (artifactQuality.scopeComplete !== true) errors.push("scopeComplete ≠ true")
  if (harness.planWritten !== true) errors.push("planWritten ≠ true")
  if (typeof harness.turns === "number" && harness.turns > config.budget.reflectResponsesHardCap) errors.push(`turns ${harness.turns} > ${config.budget.reflectResponsesHardCap}`)
  if (noncached > config.budget.tokensNonCachedHardCap) errors.push(`noncached tokens ${noncached} > ${config.budget.tokensNonCachedHardCap}`)
  lines.push(`final plan: planId=${planId} parent=${String(plan.parentPlanId)} bytes===frozen:${record.matchesFrozenBytes}`)
  lines.push(`branch=${String(routeAudit.branch)} patchSetId=${String(reflection.patchSetId)} patchSets=${patchSets.length} binding=${binding !== undefined}`)
  lines.push(`flags: status=${String(artifactQuality.status)} admissible=${String(record.admissible)} scopeComplete=${String(artifactQuality.scopeComplete)} planWritten=${String(harness.planWritten)} turns=${String(harness.turns)} terminatedBy=${String(harness.terminatedBy)}`)
  lines.push(`audited payload: ops=${String(probePayload.ops?.length ?? null)} opsSha256=${String(probePayload.opsSha256)} predictions=${probePayload.predictions === null ? "(none: the tested package does not change predictions)" : JSON.stringify(probePayload.predictions)} atomicExpressible=${String(probePayload.atomicExpressible)}`)
  lines.push(`accepted composite command: turn=${String(compositePatch?.turn ?? null)} useCandidateOps=${String(compositePatch?.useCandidateOps ?? null)} candidateOpsSha256=${String(compositePatch?.candidateOpsSha256 ?? null)} sentOps=${String(compositePatch?.sentOps ?? null)} sentPredictions=${compositePatch?.sentPredictions === null ? "no" : compositePatch === null ? "(none)" : "yes"} mergedPlanId=${String(compositePatch?.mergedPlanId ?? null)}`)
  lines.push(`accepted patches: ${acceptedPatches.map((patch) => `turn${patch.turn}:atomicSet=${patch.hasAtomicSet},merged=${String(patch.mergedPlanId)}`).join(" | ") || "(none)"}`)
  lines.push(`accepted-patchset: schema=${String(acceptedPatchSet?.schema ?? null)} patchSetId=${String(acceptedPatchSet?.patchSetId ?? null)} planId=${String(acceptedPatchSet?.planId ?? null)} basePlanId=${String(acceptedPatchSet?.basePlanId ?? null)} useCandidateOps=${String(acceptedPatchSet?.useCandidateOps ?? null)} candidateOpsSha256=${String(acceptedPatchSet?.candidateOpsSha256 ?? null)} patchSets=${String(Array.isArray(acceptedPatchSet?.patchSets) ? (acceptedPatchSet!.patchSets as unknown[]).length : 0)}`)
  lines.push(`final command: present=${String(finalCommand.present)} bare=${String(finalCommand.bare)} repaired=${String(finalCommand.repaired)} payloadKeys=${finalCommand.keys.join(",") || "(none)"} terminatedBy=${String(harness.terminatedBy)} freeRetries=${String(harness.freeRetries ?? null)} protocolErrors=${String(harness.protocolErrors ?? null)}`)
  lines.push(`patchSetId: sidecar=${String(acceptedPatchSet?.patchSetId ?? null)} derived=${String(expectedPatchSetId)}`)
  lines.push(`tokens: noncached=${noncached} (cap ${config.budget.tokensNonCachedHardCap}) prompt=${String(tokens.prompt)} cached=${String(tokens.cached)} completion=${String(tokens.completion)} reasoning=${String(tokens.reasoning)}`)
  return { ok: errors.length === 0, errors, lines, record }
}

// ── CLI ──────────────────────────────────────────────────────────────

export interface ConfirmCliArgs {
  stage: "materialize" | "verify" | "final-check"
  dryRun: boolean
  configPath: string
}

export function parseArgs(argv: readonly string[]): ConfirmCliArgs {
  const args = argv.filter((item) => item !== "--")
  let stage: ConfirmCliArgs["stage"] = "verify"
  let dryRun = false
  let configPath = DEFAULT_CONFIG
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === "--stage" || arg.startsWith("--stage=")) {
      const value = arg.startsWith("--stage=") ? arg.slice("--stage=".length) : args[++i]
      if (value !== "materialize" && value !== "verify" && value !== "final-check") throw new Error(`--stage must be materialize|verify|final-check (got ${String(value)})`)
      stage = value
    } else if (arg === "--dry-run" || arg === "--dry-run=true") dryRun = true
    else if (arg.startsWith("--config=")) configPath = arg.slice("--config=".length)
    else if (arg === "--config") configPath = args[++i] ?? configPath
    else throw new Error(`unknown flag: ${arg}`)
  }
  return { stage, dryRun, configPath }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const parsed = parseConfirmConfig(readJson(absOf(args.configPath)))
  const config = parsed.config
  if (config === null) {
    for (const error of parsed.errors) console.error(`config: ${error}`)
    process.exit(1)
    return
  }
  if (args.stage === "materialize") {
    const result = materialize(config, args.dryRun)
    for (const line of result.lines) console.log(line)
    for (const error of result.errors) console.error(`error: ${error}`)
    console.log(args.dryRun ? `[dry-run] would write ${result.written.length} file(s)` : `wrote ${result.written.length} file(s)`)
    for (const path of result.written) console.log(`  ${args.dryRun ? "(would write) " : ""}${path}`)
    if (result.errors.length > 0) process.exit(1)
    return
  }
  if (args.stage === "final-check") {
    const check = finalCheck(config)
    for (const line of check.lines) console.log(line)
    for (const error of check.errors) console.error(`error: ${error}`)
    const outPath = `${config.reflectOutFile}.check.json`
    if (!args.dryRun) {
      mkdirSync(dirname(absOf(outPath)), { recursive: true })
      writeFileSync(absOf(outPath), jsonBytes(check.record), "utf-8")
    }
    console.log(check.ok ? "FINAL CHECK OK" : `FINAL CHECK FAILED (${check.errors.length} error(s))`)
    if (!check.ok) process.exit(1)
    return
  }
  const check = checkExperiment(config)
  for (const line of check.lines) console.log(line)
  console.log("")
  console.log(`evidence: ${commandLineOf("pnpm run plan:batch", [absOf(`${config.evidenceDir}/evidence.config.json`)])}`)
  console.log(`probe: ${commandLineOf("pnpm run plan:opening-probe", probeArgvOf(config))}`)
  console.log(`reflect: ${commandLineOf("pnpm run plan:reflect", reflectArgvOf(config))}`)
  for (const opponent of config.heldout.opponents) {
    console.log(`heldout[${opponent.id}]: ${commandLineOf("pnpm run plan:batch", [absOf(`${config.heldoutDir}/${opponent.id}.config.json`)])} seedBase=${opponent.seedBase}`)
  }
  for (const error of check.errors) console.error(`error: ${error}`)
  console.log(check.errors.length === 0 ? "VERIFY OK" : `VERIFY FAILED (${check.errors.length} error(s))`)
  if (check.errors.length > 0) process.exit(1)
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${resolve(process.argv[1]).split("\\").join("/")}`).href) {
  await main()
}
