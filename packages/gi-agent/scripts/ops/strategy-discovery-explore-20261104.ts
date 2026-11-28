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
 * strategy-discovery-explore-20261104 —— 探索期复合候选实验的物化 / 静态校验编排器。
 *
 * 结构（零对局、零 LLM）：
 * - `--stage=materialize`：读 config（base 源 + 每候选的 ops 文件）→ 重寻址 base 为内容寻址
 *   planId → 用 `plan-patch` 的合法 ops 派生候选 → 收尾（parentPlanId / createdAt / planId）
 *   → validate + lint → 逐叶 diff → 冻结 `frozen/<id>.json` → 写 `candidate/<id>.ops.json`
 *   （ops 数组）与 `candidate/<id>.atomic-set.json`（一条 atomicSet 命令，声明合并后 planId）
 *   → 写 `freeze.json`、`prereg/explore.json`、`units/evidence/evidence.config.json`。
 *   `--dry-run` 只打印将写入的产物，不写盘。
 * - `--stage=verify --dry-run`：只读校验全部身份（base 内容寻址、frozen sha/planId/parent、
 *   ops → frozen 的逐字节复现、atomicSet 全或无判定、expressibility、validate、lint、
 *   预注册身份、首发改动、种子阶梯），并打印 evidence/probe 的 argv 与预算。**零写盘**。
 *
 * 纪律：不放宽任何闸；候选在跑任何对局之前冻结；不跑 reflect / held-out。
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
  parseOpeningProbePrereg,
  preregRunMismatchErrorsOf,
  seedLadderOf,
} from "../../src/runtime/plan-oneshot/opening-prereg.js"
import { OPENING_PREREG_SCHEMA } from "../../src/runtime/plan-oneshot/opening-prereg.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const GI = resolve(HERE, "..", "..")
const DEFAULT_CONFIG = "output/strategy-discovery-explore-20261104/config.json"
const MAX_CANDIDATE_OPS = 32

// ── 配置 ─────────────────────────────────────────────────────────────

export interface ExploreCandidateConfig {
  id: string
  /** 该候选的 ops 数组文件（相对 packages/gi-agent） */
  opsFile: string
  /** 机械派生的整包命令（atomicSet 声明合并后 planId） */
  atomicSetFile: string
  frozenPlanFile: string
  diffFile: string
  /** 人类可读的一句话机制假设（进 PREPARATION / freeze） */
  mechanism: string
}

export interface ExploreConfig {
  schema: "strategy-discovery-explore/1"
  experimentId: string
  outputRoot: string
  gameVersion: string
  deckCode: string
  unitId: string
  section: "chooseActive"
  baseSourcePlanFile: string
  basePlanFile: string
  opponents: {
    id: string
    planFile: string
    planId: string
    deckCode: string
    why?: string
  }[]
  candidates: ExploreCandidateConfig[]
  preregFile: string
  freezeFile: string
  evidenceDir: string
  probeOutDir: string
  seedBase: number
  games: number
  alpha: number
  primary: { endpoint: string; preferred: "higher" | "lower"; rationale: string }
  secondary: { endpoint: string; preferred: "higher" | "lower"; rationale: string }[]
  stopRule: string
  humanHypothesis: string
  frozenAt: string
  budget: { evidenceGames: number; candidateGames: number; newGamesHardCap: number; draftSessions: number; draftSessionsHardCap: number; reflectSessions: number; heldoutGames: number }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function stringField(raw: Record<string, unknown>, key: string, errors: string[]): string {
  const value = raw[key]
  if (typeof value !== "string" || value.trim() === "") {
    errors.push(`${key}: must be a non-empty string`)
    return ""
  }
  return value
}

function intField(raw: Record<string, unknown>, key: string, errors: string[]): number {
  const value = raw[key]
  if (typeof value !== "number" || !Number.isInteger(value)) {
    errors.push(`${key}: must be an integer`)
    return 0
  }
  return value
}

function endpointSpecOf(raw: unknown, where: string, errors: string[]): { endpoint: string; preferred: "higher" | "lower"; rationale: string } {
  if (!isRecord(raw)) {
    errors.push(`${where}: must be an object {endpoint, preferred, rationale}`)
    return { endpoint: "", preferred: "higher", rationale: "" }
  }
  const endpoint = stringField(raw, "endpoint", errors)
  const preferred = raw.preferred
  if (preferred !== "higher" && preferred !== "lower") errors.push(`${where}.preferred: higher|lower`)
  const rationale = stringField(raw, "rationale", errors)
  return { endpoint, preferred: preferred === "lower" ? "lower" : "higher", rationale }
}

export function parseExploreConfig(raw: unknown): { config: ExploreConfig | null; errors: string[] } {
  const errors: string[] = []
  if (!isRecord(raw)) return { config: null, errors: ["config is not a JSON object"] }
  if (raw.schema !== "strategy-discovery-explore/1") errors.push(`schema: must be strategy-discovery-explore/1 (got ${String(raw.schema)})`)
  const candidatesRaw = raw.candidates
  const candidates: ExploreCandidateConfig[] = []
  if (!Array.isArray(candidatesRaw) || candidatesRaw.length === 0 || candidatesRaw.length > 2) {
    errors.push("candidates: must be an array of 1..2 candidates")
  } else {
    candidatesRaw.forEach((item, index) => {
      if (!isRecord(item)) {
        errors.push(`candidates[${index}]: must be an object`)
        return
      }
      candidates.push({
        id: stringField(item, "id", errors),
        opsFile: stringField(item, "opsFile", errors),
        atomicSetFile: stringField(item, "atomicSetFile", errors),
        frozenPlanFile: stringField(item, "frozenPlanFile", errors),
        diffFile: stringField(item, "diffFile", errors),
        mechanism: stringField(item, "mechanism", errors),
      })
    })
    const ids = candidates.map((c) => c.id)
    if (new Set(ids).size !== ids.length) errors.push("candidates: duplicate id")
  }
  const opponentsRaw = raw.opponents
  const opponents: ExploreConfig["opponents"] = []
  if (!Array.isArray(opponentsRaw) || opponentsRaw.length === 0) {
    errors.push("opponents: must be a non-empty array")
  } else {
    opponentsRaw.forEach((item, index) => {
      if (!isRecord(item)) {
        errors.push(`opponents[${index}]: must be an object`)
        return
      }
      opponents.push({
        id: stringField(item, "id", errors),
        planFile: stringField(item, "planFile", errors),
        planId: stringField(item, "planId", errors),
        deckCode: stringField(item, "deckCode", errors),
        ...(typeof item.why === "string" ? { why: item.why } : {}),
      })
    })
  }
  const secondaryRaw = raw.secondary
  const secondary: ExploreConfig["secondary"] = []
  if (!Array.isArray(secondaryRaw)) {
    errors.push("secondary: must be an array")
  } else {
    secondaryRaw.forEach((item, index) => secondary.push(endpointSpecOf(item, `secondary[${index}]`, errors)))
  }
  const budgetRaw = isRecord(raw.budget) ? raw.budget : {}
  const budget = {
    evidenceGames: intField(budgetRaw, "evidenceGames", errors),
    candidateGames: intField(budgetRaw, "candidateGames", errors),
    newGamesHardCap: intField(budgetRaw, "newGamesHardCap", errors),
    draftSessions: intField(budgetRaw, "draftSessions", errors),
    draftSessionsHardCap: intField(budgetRaw, "draftSessionsHardCap", errors),
    reflectSessions: intField(budgetRaw, "reflectSessions", errors),
    heldoutGames: intField(budgetRaw, "heldoutGames", errors),
  }
  const config: ExploreConfig = {
    schema: "strategy-discovery-explore/1",
    experimentId: stringField(raw, "experimentId", errors),
    outputRoot: stringField(raw, "outputRoot", errors),
    gameVersion: stringField(raw, "gameVersion", errors),
    deckCode: stringField(raw, "deckCode", errors),
    unitId: stringField(raw, "unitId", errors),
    section: "chooseActive",
    baseSourcePlanFile: stringField(raw, "baseSourcePlanFile", errors),
    basePlanFile: stringField(raw, "basePlanFile", errors),
    opponents,
    candidates,
    preregFile: stringField(raw, "preregFile", errors),
    freezeFile: stringField(raw, "freezeFile", errors),
    evidenceDir: stringField(raw, "evidenceDir", errors),
    probeOutDir: stringField(raw, "probeOutDir", errors),
    seedBase: intField(raw, "seedBase", errors),
    games: intField(raw, "games", errors),
    alpha: typeof raw.alpha === "number" ? raw.alpha : (errors.push("alpha: must be a number"), 0),
    primary: endpointSpecOf(raw.primary, "primary", errors),
    secondary,
    stopRule: stringField(raw, "stopRule", errors),
    humanHypothesis: stringField(raw, "humanHypothesis", errors),
    frozenAt: stringField(raw, "frozenAt", errors),
    budget,
  }
  if (raw.section !== "chooseActive") errors.push("section: this experiment only supports chooseActive")
  return { config: errors.length === 0 ? config : null, errors }
}

// ── 路径 / 哈希 ──────────────────────────────────────────────────────

function absOf(relPath: string): string {
  return isAbsolute(relPath) ? relPath : resolve(GI, relPath)
}

function relOf(absPath: string): string {
  const rel = resolve(absPath).slice(resolve(GI).length + 1)
  return rel.split("\\").join("/")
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

// ── base ─────────────────────────────────────────────────────────────

export interface ReadaddressedBase {
  plan: GamePlanV1
  declaredPlanId: string
  computedPlanId: string
  changed: boolean
  sha256: string
}

/** 纯函数：只把声明 planId 改成内容寻址值（内容字段零改动）。 */
export function readdressBasePlan(plan: GamePlanV1): ReadaddressedBase {
  const declaredPlanId = typeof plan.planId === "string" ? plan.planId : ""
  const computedPlanId = computePlanId(plan)
  const next = structuredClone(plan)
  next.planId = computedPlanId
  return {
    plan: next,
    declaredPlanId,
    computedPlanId,
    changed: declaredPlanId !== computedPlanId,
    sha256: sha256OfText(jsonBytes(next)),
  }
}

// ── 候选派生 ─────────────────────────────────────────────────────────

export interface BuiltCandidate {
  id: string
  plan: GamePlanV1
  ops: PlanPatchOp[]
  /** 一条把整组 ops 原子提交到 base 的合法命令（atomicSet 声明合并后 planId） */
  atomicCommand: { ops: PlanPatchOp[]; atomicSet: { planId: string } }
  patchSetId: string
  diffLeafCount: number
  diffSummary: Record<string, number>
  validation: { ok: boolean; issues: string[]; warnings: string[] }
  lintFindings: number
  expressibility: { opsDerived: number; reproduced: boolean; blockers: string[] }
}

function validationContextOf(plan: GamePlanV1): PlanValidationContext {
  const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode)
  const opponent = plan.context.opponent
  const opponentDeck = opponent.kind === "mirror"
    ? deck
    : opponent.kind === "known_deck"
      ? DEFAULT_ASSETS_MANAGER.decode(opponent.deckCode)
      : undefined
  return { deck, opponentDeck }
}

/**
 * 纯函数：base + ops → 冻结候选（内容字段 = 合并结果；谱系字段 = parent/createdAt/planId）。
 * 同时验证 `atomicSet` 整组命令的全或无判定与静态复现（同一条 op 组必须能合并出同一 planId）。
 */
export function buildCandidate(
  base: GamePlanV1,
  candidate: ExploreCandidateConfig,
  rawOps: unknown,
  frozenAt: string,
): { built: BuiltCandidate | null; errors: string[] } {
  const errors: string[] = []
  if (!Array.isArray(rawOps) || rawOps.length === 0) return { built: null, errors: ["ops file must be a non-empty JSON array"] }
  if (rawOps.length > MAX_CANDIDATE_OPS) errors.push(`ops count ${rawOps.length} > ${MAX_CANDIDATE_OPS}`)
  const parsed = parsePlanPatchCommand({ ops: rawOps }, { maxOps: MAX_CANDIDATE_OPS })
  if (!parsed.ok) return { built: null, errors: [...errors, `ops were rejected by the patch parser: ${parsed.errors.join(" | ")}`] }
  const applied = applyPlanPatch(base, parsed.cmd)
  if (!applied.ok) return { built: null, errors: [...errors, `ops were rejected by the merge: ${applied.errors.join(" | ")}`] }
  const plan = normalizePlanNumericFields(applied.plan)
  plan.parentPlanId = base.planId
  plan.createdAt = frozenAt
  plan.planId = computePlanId(plan)

  // 原子提交：同一条 op 组 + 声明的合并后 planId，全或无判定必须通过。
  const atomicCommand = { ops: parsed.cmd.ops, atomicSet: { planId: plan.planId } }
  const atomicParsed = parsePlanPatchCommand(atomicCommand, { maxOps: MAX_CANDIDATE_OPS })
  if (!atomicParsed.ok) errors.push(`atomicSet command rejected by parser: ${atomicParsed.errors.join(" | ")}`)
  let patchSetId = ""
  if (atomicParsed.ok) {
    const atomicApplied = applyPlanPatch(base, atomicParsed.cmd)
    if (!atomicApplied.ok) errors.push(`atomicSet command rejected by merge: ${atomicApplied.errors.join(" | ")}`)
    else {
      const merged = normalizePlanNumericFields(atomicApplied.plan)
      merged.parentPlanId = base.planId
      merged.createdAt = frozenAt
      merged.planId = computePlanId(merged)
      if (stableStringify(merged) !== stableStringify(plan)) errors.push("atomicSet replay does not reproduce the candidate bytes")
      const commit = atomicSetCommitOf({
        atomicSet: { planId: plan.planId },
        basePlanId: base.planId,
        mergedPlanId: merged.planId,
        ops: atomicParsed.cmd.ops,
      })
      if (!commit.ok) errors.push(`atomicSet commit check failed: ${commit.errors.join(" | ")}`)
      else patchSetId = commit.record.patchSetId
    }
  }

  const ctx = validationContextOf(base)
  const repaired = autoRepairPlan(plan, ctx)
  if (repaired.dropped.length > 0) errors.push(`auto-repair dropped ${repaired.dropped.length} rule(s): ${repaired.dropped.slice(0, 5).join("; ")}`)
  const validation = validateGamePlan(repaired.plan, ctx, { sequenceFields: true, optionSequences: false })
  for (const issue of validation.issues.slice(0, 10)) errors.push(`validate: ${issue.path}: ${issue.message}`)
  const lint = lintPlan(repaired.plan, { deck: ctx.deck }, {})
  const diff = planContentDiffOf(base, plan)
  const diffSummary = planDiffSummaryOf(diff)
  const reproduction = compositeCandidateReproductionOf(base, plan)
  if (!reproduction.reproduced) {
    for (const blocker of reproduction.blockers) errors.push(`expressibility: ${blocker.code} ${blocker.path}: ${blocker.message}`)
    errors.push(`expressibility: reproduced=false mergedPlanId=${String(reproduction.mergedPlanId)} candidatePlanId=${reproduction.candidatePlanId}`)
  }
  return {
    built: {
      id: candidate.id,
      plan,
      ops: parsed.cmd.ops,
      atomicCommand,
      patchSetId,
      diffLeafCount: diff.length,
      diffSummary,
      validation: {
        ok: validation.ok,
        issues: validation.issues.map((issue) => `${issue.path}: ${issue.message}`),
        warnings: validation.warnings.map((issue) => `${issue.path}: ${issue.message}`),
      },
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

// ── 预注册 / 批次配置 / argv ─────────────────────────────────────────

export function preregOf(config: ExploreConfig, base: GamePlanV1, candidates: readonly BuiltCandidate[], frozenShaOf: (id: string) => string): Record<string, unknown> {
  const first = (candidates[0]?.plan.opening?.chooseActive?.[0]?.characterDefId ?? 0) as number
  const ladder = seedLadderOf(config.seedBase, config.games)
  return {
    schema: OPENING_PREREG_SCHEMA,
    experimentId: config.experimentId,
    unitId: config.unitId,
    section: config.section,
    primary: config.primary,
    secondary: config.secondary,
    candidate: { section: config.section, defId: first },
    candidateCount: candidates.length,
    candidatePlans: candidates.map((candidate) => ({ planId: candidate.plan.planId, sha256: frozenShaOf(candidate.id) })),
    candidateSeedPairing: "shared-crn",
    candidateLadders: candidates.map((candidate) => ({ id: candidate.id, seedBase: config.seedBase, games: config.games })),
    planId: base.planId,
    planFile: config.basePlanFile,
    opponentPlanId: config.opponents[0]!.planId,
    opponentKind: "plan",
    gameVersion: config.gameVersion,
    seedBase: config.seedBase,
    games: config.games,
    alpha: config.alpha,
    phase: "exploration",
    stopRule: config.stopRule,
    humanHypothesis: config.humanHypothesis,
    seedLadder: ladder,
  }
}

export function evidenceBatchConfigOf(config: ExploreConfig): Record<string, unknown> {
  return {
    planFile: absOf(config.basePlanFile),
    opponent: { type: "plan", planFile: absOf(config.opponents[0]!.planFile) },
    opponentDeckCode: config.opponents[0]!.deckCode,
    games: config.games,
    seedBase: config.seedBase,
    alternateFirstPlayer: true,
    concurrency: 4,
    outDir: absOf(config.evidenceDir),
    gameVersion: config.gameVersion,
    traceSignatures: "lean",
  }
}

export function probeArgvOf(config: ExploreConfig, candidates: readonly ExploreCandidateConfig[]): string[] {
  return [
    "--run-dir", absOf(config.evidenceDir),
    "--out", absOf(config.probeOutDir),
    "--plan", absOf(config.basePlanFile),
    "--side", "0",
    "--sections", config.section,
    "--games", String(config.games),
    "--seed-base", String(config.seedBase),
    "--trace-signatures", "lean",
    "--concurrency", "4",
    "--alpha", String(config.alpha),
    "--reuse-baseline",
    "--prereg", absOf(config.preregFile),
    ...candidates.flatMap((candidate) => ["--candidate-plan", absOf(candidate.frozenPlanFile)]),
  ]
}

function commandLineOf(tool: string, argv: readonly string[]): string {
  return `${tool} -- ${argv.map((arg) => JSON.stringify(arg)).join(" ")}`
}

// ── 校验（materialize 后 / verify 共用）───────────────────────────────

export interface CandidateCheck {
  id: string
  planId: string
  parentPlanId: string
  sha256: string
  opsSha256: string
  atomicSetSha256: string
  patchSetId: string
  opsCount: number
  diffLeafCount: number
  diffSummary: Record<string, number>
  openingFirst: number
  reproducedFromOps: boolean
  expressibility: { opsDerived: number; reproduced: boolean; blockers: string[] }
  validation: { ok: boolean; issues: string[]; warnings: string[] }
  lintFindings: number
}

export function checkExperiment(config: ExploreConfig): {
  errors: string[]
  lines: string[]
  base: { planId: string; declaredPlanId: string; computedPlanId: string; changed: boolean; sha256: string }
  candidates: CandidateCheck[]
} {
  const errors: string[] = []
  const lines: string[] = []

  // ── base ──
  const baseSource = readJson(absOf(config.baseSourcePlanFile)) as GamePlanV1
  const readdressed = readdressBasePlan(baseSource)
  lines.push(`base source: ${config.baseSourcePlanFile} declared=${readdressed.declaredPlanId} computed=${readdressed.computedPlanId} readdressed=${readdressed.changed}`)
  if (readdressed.plan.context.deckCode !== config.deckCode) errors.push("base deckCode ≠ config deckCode")
  if (readdressed.plan.context.gameVersion !== config.gameVersion) errors.push("base gameVersion ≠ config gameVersion")
  if (!existsSync(absOf(config.basePlanFile))) {
    errors.push(`content-addressed base missing: ${config.basePlanFile}`)
  } else {
    const base = readJson(absOf(config.basePlanFile)) as GamePlanV1
    if (computePlanId(base) !== base.planId) errors.push(`base file planId ${String(base.planId)} ≠ content-addressed ${computePlanId(base)}`)
    if (stableStringify(base) !== stableStringify(readdressed.plan)) errors.push("base file ≠ re-addressed base source bytes (not a pure re-address)")
  }

  // ── candidates ──
  const checks: CandidateCheck[] = []
  const baseForApply = readdressed.plan
  for (const candidate of config.candidates) {
    const frozen = readJson(absOf(candidate.frozenPlanFile)) as GamePlanV1
    const frozenSha = sha256OfFile(absOf(candidate.frozenPlanFile))
    const frozenId = computePlanId(frozen)
    const opsRaw = readJson(absOf(candidate.opsFile))
    const atomicRaw = readJson(absOf(candidate.atomicSetFile))
    const rebuilt = buildCandidate(baseForApply, candidate, opsRaw, config.frozenAt)
    for (const error of rebuilt.errors) errors.push(`[${candidate.id}] ${error}`)
    if (rebuilt.built !== null) {
      if (stableStringify(rebuilt.built.plan) !== stableStringify(frozen)) errors.push(`[${candidate.id}] frozen ≠ base+ops+lineage (replay mismatch)`)
      if (rebuilt.built.patchSetId === "") errors.push(`[${candidate.id}] patchSetId missing (atomicSet not reproducible)`)
      if (!rebuilt.built.expressibility.reproduced) errors.push(`[${candidate.id}] composite expressibility not reproduced`)
    }
    if (typeof frozen.planId !== "string" || frozen.planId !== frozenId) errors.push(`[${candidate.id}] frozen declared planId ${String(frozen.planId)} ≠ content-addressed ${frozenId}`)
    if (frozen.parentPlanId !== baseForApply.planId) errors.push(`[${candidate.id}] frozen parentPlanId ${String(frozen.parentPlanId)} ≠ base planId ${baseForApply.planId}`)
    if (frozen.context.deckCode !== config.deckCode) errors.push(`[${candidate.id}] frozen deckCode ≠ config deckCode`)
    if (frozen.context.gameVersion !== config.gameVersion) errors.push(`[${candidate.id}] frozen gameVersion ≠ config gameVersion`)
    if (stableStringify(atomicRaw) !== stableStringify(rebuilt.built?.atomicCommand ?? {})) errors.push(`[${candidate.id}] atomic-set file ≠ the command that replays the candidate`)
    const openingFirst = frozen.opening?.chooseActive?.[0]?.characterDefId ?? null
    const baseFirst = baseForApply.opening?.chooseActive?.[0]?.characterDefId ?? null
    if (openingFirst === null) errors.push(`[${candidate.id}] opening.chooseActive is empty`)
    if (openingFirst !== null && openingFirst === baseFirst) errors.push(`[${candidate.id}] opening first ${openingFirst} equals base first (no-op)`)
    const deckChars = DEFAULT_ASSETS_MANAGER.decode(config.deckCode).characters
    if (openingFirst !== null && !deckChars.includes(openingFirst)) errors.push(`[${candidate.id}] opening first ${openingFirst} not in deck characters ${deckChars.join(",")}`)
    lines.push(`[${candidate.id}] ops=${String((opsRaw as unknown[]).length)} frozen planId=${frozenId} parent=${String(frozen.parentPlanId)} sha=${frozenSha.slice(0, 16)}… baseFirst→${String(baseFirst)}→${String(openingFirst)} diff=${rebuilt.built?.diffLeafCount ?? "?"} leaves ${JSON.stringify(rebuilt.built?.diffSummary ?? {})} patchSet=${rebuilt.built?.patchSetId ?? "?"}`)
    if (rebuilt.built !== null) {
      for (const issue of rebuilt.built.validation.issues.slice(0, 5)) lines.push(`  validate issue: ${issue}`)
      lines.push(`  validate ok=${rebuilt.built.validation.ok} issues=${rebuilt.built.validation.issues.length} lintFindings=${rebuilt.built.lintFindings}`)
    }
    checks.push({
      id: candidate.id,
      planId: frozenId,
      parentPlanId: String(frozen.parentPlanId),
      sha256: frozenSha,
      opsSha256: sha256OfFile(absOf(candidate.opsFile)),
      atomicSetSha256: sha256OfFile(absOf(candidate.atomicSetFile)),
      patchSetId: rebuilt.built?.patchSetId ?? "",
      opsCount: Array.isArray(opsRaw) ? opsRaw.length : 0,
      diffLeafCount: rebuilt.built?.diffLeafCount ?? 0,
      diffSummary: rebuilt.built?.diffSummary ?? {},
      openingFirst: openingFirst ?? 0,
      reproducedFromOps: rebuilt.built !== null && stableStringify(rebuilt.built.plan) === stableStringify(frozen),
      expressibility: rebuilt.built?.expressibility ?? { opsDerived: 0, reproduced: false, blockers: [] },
      validation: rebuilt.built?.validation ?? { ok: false, issues: [], warnings: [] },
      lintFindings: rebuilt.built?.lintFindings ?? 0,
    })
  }

  // ── prereg ──
  const preregRaw = readJson(absOf(config.preregFile))
  const parsedPrereg = parseOpeningProbePrereg(preregRaw)
  for (const error of parsedPrereg.errors) errors.push(`prereg: ${error}`)
  if (parsedPrereg.prereg !== null) {
    const mismatches = preregRunMismatchErrorsOf(parsedPrereg.prereg, {
      sections: [config.section],
      planId: baseForApply.planId,
      opponentPlanId: config.opponents[0]!.planId,
      gameVersion: config.gameVersion,
      seedBase: config.seedBase,
      games: config.games,
      candidateArmGames: config.games,
      alpha: config.alpha,
      reuseBaseline: true,
      maxCandidates: 1,
      frozenPlan: null,
      frozenPlans: checks.map((check) => ({ fileSha256: check.sha256, planId: check.planId, parentPlanId: check.parentPlanId })),
    })
    for (const error of mismatches) errors.push(`prereg: ${error}`)
    lines.push(`prereg: ${config.preregFile} sha256=${sha256OfFile(absOf(config.preregFile)).slice(0, 16)}… primary=${parsedPrereg.prereg.primary.endpoint} (${parsedPrereg.prereg.primary.preferred}) candidates=${String(parsedPrereg.prereg.candidateCount)} pairing=${String(parsedPrereg.prereg.candidateSeedPairing)} seeds=${String(config.seedBase)}..${String(config.seedBase + config.games - 1)} phase=${String(parsedPrereg.prereg.phase)}`)
  }

  // ── 预算 / 对局数 ──
  const newGames = config.budget.evidenceGames + config.budget.candidateGames * checks.length
  lines.push(`games: evidence ${config.budget.evidenceGames} + ${checks.length} candidate × ${config.budget.candidateGames} = ${newGames} (hard cap ${config.budget.newGamesHardCap})`)
  if (newGames > config.budget.newGamesHardCap) errors.push(`budget: ${newGames} games > hard cap ${config.budget.newGamesHardCap}`)
  if (config.games !== config.budget.candidateGames) errors.push(`config.games ${config.games} ≠ budget.candidateGames ${config.budget.candidateGames}`)
  if (config.budget.evidenceGames !== config.games) errors.push(`budget.evidenceGames ${config.budget.evidenceGames} ≠ games ${config.games}`)

  return { errors, lines, base: { planId: baseForApply.planId, declaredPlanId: readdressed.declaredPlanId, computedPlanId: readdressed.computedPlanId, changed: readdressed.changed, sha256: sha256OfText(jsonBytes(baseForApply)) }, candidates: checks }
}

// ── 产物写入（materialize）───────────────────────────────────────────

export function materialize(config: ExploreConfig, dryRun: boolean): { errors: string[]; lines: string[]; written: string[] } {
  const errors: string[] = []
  const lines: string[] = []
  const written: string[] = []
  const write = (relPath: string, text: string): void => {
    const abs = absOf(relPath)
    if (!dryRun) {
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, text, "utf-8")
    }
    written.push(relPath)
  }

  // base
  const baseSource = readJson(absOf(config.baseSourcePlanFile)) as GamePlanV1
  const readdressed = readdressBasePlan(baseSource)
  write(config.basePlanFile, jsonBytes(readdressed.plan))
  lines.push(`base: ${config.basePlanFile} planId=${readdressed.computedPlanId}（声明 ${readdressed.declaredPlanId}${readdressed.changed ? " → 重寻址" : ""}）`)

  // candidates
  const candidates: BuiltCandidate[] = []
  for (const candidate of config.candidates) {
    const opsRaw = readJson(absOf(candidate.opsFile))
    const built = buildCandidate(readdressed.plan, candidate, opsRaw, config.frozenAt)
    for (const error of built.errors) errors.push(`[${candidate.id}] ${error}`)
    if (built.built === null) continue
    candidates.push(built.built)
    write(candidate.atomicSetFile, jsonBytes(built.built.atomicCommand))
    write(candidate.frozenPlanFile, jsonBytes(built.built.plan))
    write(candidate.diffFile, jsonBytes(planContentDiffOf(readdressed.plan, built.built.plan)))
    lines.push(`[${candidate.id}] frozen planId=${built.built.plan.planId} ops=${built.built.ops.length} patchSet=${built.built.patchSetId} diff=${built.built.diffLeafCount} leaves ${JSON.stringify(built.built.diffSummary)} validate=${built.built.validation.ok} lint=${built.built.lintFindings}`)
  }
  if (errors.length > 0) return { errors, lines, written }

  // prereg
  const shaOf = new Map<string, string>()
  for (const candidate of candidates) {
    shaOf.set(candidate.id, sha256OfText(jsonBytes(candidate.plan)))
  }
  const prereg = preregOf(config, readdressed.plan, candidates, (id) => shaOf.get(id) ?? "")
  const parsedPrereg = parseOpeningProbePrereg(prereg)
  for (const error of parsedPrereg.errors) errors.push(`prereg: ${error}`)
  if (parsedPrereg.prereg === null) return { errors, lines, written }
  const mismatches = preregRunMismatchErrorsOf(parsedPrereg.prereg, {
    sections: [config.section],
    planId: readdressed.plan.planId,
    opponentPlanId: config.opponents[0]!.planId,
    gameVersion: config.gameVersion,
    seedBase: config.seedBase,
    games: config.games,
    candidateArmGames: config.games,
    alpha: config.alpha,
    reuseBaseline: true,
    maxCandidates: 1,
    frozenPlan: null,
    frozenPlans: candidates.map((candidate) => ({ fileSha256: shaOf.get(candidate.id)!, planId: candidate.plan.planId, parentPlanId: readdressed.plan.planId })),
  })
  for (const error of mismatches) errors.push(`prereg: ${error}`)
  if (errors.length > 0) return { errors, lines, written }
  write(config.preregFile, jsonBytes(prereg))

  // freeze record
  const freeze = {
    schema: "strategy-discovery-explore-freeze/1",
    experimentId: config.experimentId,
    frozenAt: config.frozenAt,
    base: {
      sourceFile: config.baseSourcePlanFile,
      file: config.basePlanFile,
      declaredPlanId: readdressed.declaredPlanId,
      planId: readdressed.computedPlanId,
      reAddressed: readdressed.changed,
      sha256: readdressed.sha256,
    },
    opponent: config.opponents[0],
    seeds: { seedBase: config.seedBase, ladder: seedLadderOf(config.seedBase, config.games) },
    candidates: candidates.map((candidate) => ({
      id: candidate.id,
      mechanism: config.candidates.find((item) => item.id === candidate.id)?.mechanism ?? "",
      opsFile: config.candidates.find((item) => item.id === candidate.id)?.opsFile,
      opsSha256: sha256OfFile(absOf(config.candidates.find((item) => item.id === candidate.id)!.opsFile)),
      atomicSetFile: config.candidates.find((item) => item.id === candidate.id)?.atomicSetFile,
      atomicSetSha256: sha256OfText(jsonBytes(candidate.atomicCommand)),
      opsCount: candidate.ops.length,
      patchSetId: candidate.patchSetId,
      file: config.candidates.find((item) => item.id === candidate.id)?.frozenPlanFile,
      sha256: sha256OfText(jsonBytes(candidate.plan)),
      planId: candidate.plan.planId,
      parentPlanId: readdressed.plan.planId,
      diffLeafCount: candidate.diffLeafCount,
      diffSummary: candidate.diffSummary,
      expressibility: candidate.expressibility,
      validation: candidate.validation,
      lintFindings: candidate.lintFindings,
    })),
    preregFile: config.preregFile,
    preregSha256: sha256OfText(jsonBytes(prereg)),
    budget: config.budget,
  }
  write(config.freezeFile, jsonBytes(freeze))

  // evidence batch config
  write(`${config.evidenceDir}/evidence.config.json`, jsonBytes(evidenceBatchConfigOf(config)))
  return { errors, lines, written }
}

// ── CLI ──────────────────────────────────────────────────────────────

export interface ExploreCliArgs {
  stage: "materialize" | "verify"
  dryRun: boolean
  configPath: string
}

export function parseArgs(argv: readonly string[]): ExploreCliArgs {
  const args = argv.filter((item) => item !== "--")
  let stage: "materialize" | "verify" = "verify"
  let dryRun = false
  let configPath = DEFAULT_CONFIG
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === "--stage" || arg.startsWith("--stage=")) {
      const value = arg.startsWith("--stage=") ? arg.slice("--stage=".length) : args[++i]
      if (value !== "materialize" && value !== "verify") throw new Error(`--stage must be materialize|verify (got ${String(value)})`)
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
  const raw = readJson(absOf(args.configPath))
  const parsed = parseExploreConfig(raw)
  const config = parsed.config
  if (config === null) {
    for (const error of parsed.errors) console.error(`config: ${error}`)
    process.exit(1)
  }
  if (args.stage === "materialize") {
    const result = materialize(config, args.dryRun)
    for (const line of result.lines) console.log(line)
    for (const error of result.errors) console.error(`error: ${error}`)
    console.log(args.dryRun ? `[dry-run] would write ${result.written.length} file(s):` : `wrote ${result.written.length} file(s):`)
    for (const path of result.written) console.log(`  ${args.dryRun ? "(would write) " : ""}${path}`)
    if (result.errors.length > 0) process.exit(1)
    return
  }
  const check = checkExperiment(config)
  for (const line of check.lines) console.log(line)
  console.log("")
  console.log(`evidence: ${commandLineOf("pnpm run plan:batch", [absOf(`${config.evidenceDir}/evidence.config.json`)])}`)
  console.log(`probe: ${commandLineOf("pnpm run plan:opening-probe", probeArgvOf(config, config.candidates))}`)
  for (const error of check.errors) console.error(`error: ${error}`)
  console.log(check.errors.length === 0 ? "VERIFY OK" : `VERIFY FAILED (${check.errors.length} error(s))`)
  if (check.errors.length > 0) process.exit(1)
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${resolve(process.argv[1]).split("\\").join("/")}`).href) {
  await main()
}
