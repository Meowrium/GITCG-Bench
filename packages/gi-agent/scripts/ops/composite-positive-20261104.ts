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
 * composite-positive-20261104 —— **最小真实 composite_rewrite 正向验证**的物化 / 静态校验编排器。
 *
 * 背景：`route-opening-composite-human-20261103` 的 B 冻结候选（2106a021b7b7，165 叶）在
 * `composite_rewrite/atomicSet` 下**不可复现**——唯一不可表达叶是 `rules[1].sets`
 * （flag 写侧，patch 协议结构上拒收，见 `composite-expressibility.ts`）。A 候选则因规则
 * 数组序不可复现。本实验物化一个**由 ops 派生**的小候选（C_min），它按构造可被一条
 * atomicSet 精确复现；基线 B r0 内容不变、只把声明 planId 重新寻址为内容寻址值（D4）。
 *
 * 阶段（本文件只做零对局/零 LLM 的物化与静态校验）：
 * - `--stage=materialize`：读 config + ops → 重寻址 base、派生 frozen、写
 *   freeze / prereg / phase-freeze / evidence+heldout batch config / PREPARATION；
 *   `--dry-run` 时只打印将写入的产物，不写盘。
 * - `--stage=verify --dry-run`：只读校验全部身份（base 内容寻址、frozen sha/planId/parent、
 *   ops→frozen 的静态复现、validate、pre-register 身份、种子不相交、phase-freeze 不匹配项），
 *   并打印 evidence/probe/reflect/heldout 的可执行 argv 与预算。**零写盘、零对局**。
 *
 * 不做：真实对局、LLM、任何闸的放宽。下一步统一真实执行。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { compositeCandidateReproductionOf, formatCompositeBlockerOf } from "../../src/runtime/plan-oneshot/composite-expressibility.js"
import { MAX_ATOMIC_SET_OPS, applyPlanPatch, parsePlanPatchCommand, type PlanPatchOp } from "../../src/runtime/plan-oneshot/plan-patch.js"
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
  seedOverlapOf,
} from "../../src/runtime/plan-oneshot/opening-prereg.js"
import {
  openingPhaseCandidateIdentitySha256Of,
  openingPhaseFreezeMismatchErrorsOf,
  openingPhaseFreezeRecordOf,
  openingPhasePlanDiffSha256Of,
  parseOpeningPhaseFreezeRecord,
  writeOpeningPhaseFreezeRecordAtomically,
} from "../../src/runtime/plan-oneshot/opening-phase-freeze.js"
import {
  EXPERIMENT_T2_GAMES_PER_OPPONENT,
  EXPERIMENT_T2_OPPONENTS,
  EXPERIMENT_T2_SEED_STRIDE,
  heldoutSeedErrorsOf,
} from "../../src/runtime/plan-oneshot/experiment-tier.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const GI = resolve(HERE, "..", "..")
const DEFAULT_CONFIG = "output/composite-positive-20261104/config.json"

// ── 配置 ─────────────────────────────────────────────────────────────

export interface CompositeOpponentConfig {
  id: string
  planFile: string
  planId: string
  deckCode: string
  why?: string
}

export interface CompositePositiveConfig {
  schema: "composite-positive/1"
  experimentId: string
  outputRoot: string
  unitId: string
  section: "chooseActive" | "mulligan" | "reroll"
  candidateDefId: number
  gameVersion: string
  sourceBasePlanFile: string
  basePlanFile: string
  opsFile: string
  frozenPlanFile: string
  freezeFile: string
  preregFile: string
  phaseFreezeFile: string
  evidenceDir: string
  probeOutDir: string
  reflectOutFile: string
  deckCode: string
  opponent: CompositeOpponentConfig
  seedBase: number
  games: number
  alpha: number
  frozenAt: string
  /** 复用既有 frozen 计划字节（新实验 = 同一 C_min 字节 + 新 prereg/freeze 记录） */
  reuseFrozenPlanFile?: string
  /** 预注册文案覆盖（新确认实验的探索依据/停止规则） */
  preregStopRule?: string
  preregHumanHypothesis?: string
  /** reflect 的 --turns（旧实验缺省 7；新确认实验 3） */
  reflectTurns?: number
  heldout: {
    seedBase: number
    gamesPerOpponent: number
    opponents: CompositeOpponentConfig[]
  }
  explorationProvenance?: {
    experimentId: string
    unitId: string
    candidatePlanId: string
    candidateSha256?: string
    seedLadder: number[]
    endpoint: string
    reading?: Record<string, number>
    reportSha256?: string
    note?: string
  }
  budget?: Record<string, number>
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

function opponentOf(raw: unknown, where: string, errors: string[]): CompositeOpponentConfig | null {
  if (!isRecord(raw)) {
    errors.push(`${where}: must be an object {id, planFile, planId, deckCode}`)
    return null
  }
  const id = typeof raw.id === "string" && raw.id.trim() !== "" ? raw.id : "opponent"
  const planFile = typeof raw.planFile === "string" ? raw.planFile : ""
  const planId = typeof raw.planId === "string" ? raw.planId : ""
  const deckCode = typeof raw.deckCode === "string" ? raw.deckCode : ""
  if (planFile === "") errors.push(`${where}.planFile: non-empty string required`)
  if (planId === "") errors.push(`${where}.planId: non-empty string required`)
  if (deckCode === "") errors.push(`${where}.deckCode: non-empty string required`)
  return {
    id,
    planFile,
    planId,
    deckCode,
    ...(typeof raw.why === "string" ? { why: raw.why } : {}),
  }
}

/** 纯函数：配置结构校验（不做 IO、不猜默认值）。 */
export function parseCompositePositiveConfig(raw: unknown): { config: CompositePositiveConfig | null; errors: string[] } {
  const errors: string[] = []
  if (!isRecord(raw)) return { config: null, errors: ["config must be a JSON object"] }
  if (raw.schema !== "composite-positive/1") errors.push(`schema: must be composite-positive/1 (got ${String(raw.schema)})`)
  const section = raw.section
  if (section !== "chooseActive" && section !== "mulligan" && section !== "reroll") {
    errors.push(`section: must be chooseActive|mulligan|reroll (got ${String(section)})`)
  }
  const heldoutRaw = raw.heldout
  const heldout = isRecord(heldoutRaw)
    ? {
      seedBase: intField(heldoutRaw, "seedBase", errors),
      gamesPerOpponent: intField(heldoutRaw, "gamesPerOpponent", errors),
      opponents: Array.isArray(heldoutRaw.opponents)
        ? heldoutRaw.opponents.map((entry, index) => opponentOf(entry, `heldout.opponents[${index}]`, errors)).filter((x): x is CompositeOpponentConfig => x !== null)
        : (errors.push("heldout.opponents: must be an array"), []),
    }
    : (errors.push("heldout: must be an object {seedBase, gamesPerOpponent, opponents}"), { seedBase: 0, gamesPerOpponent: 0, opponents: [] as CompositeOpponentConfig[] })
  const provenanceRaw = raw.explorationProvenance
  const explorationProvenance = isRecord(provenanceRaw)
    ? {
      experimentId: typeof provenanceRaw.experimentId === "string" ? provenanceRaw.experimentId : "",
      unitId: typeof provenanceRaw.unitId === "string" ? provenanceRaw.unitId : "",
      candidatePlanId: typeof provenanceRaw.candidatePlanId === "string" ? provenanceRaw.candidatePlanId : "",
      ...(typeof provenanceRaw.candidateSha256 === "string" ? { candidateSha256: provenanceRaw.candidateSha256 } : {}),
      seedLadder: Array.isArray(provenanceRaw.seedLadder)
        ? provenanceRaw.seedLadder.filter((seed): seed is number => typeof seed === "number" && Number.isInteger(seed))
        : [],
      endpoint: typeof provenanceRaw.endpoint === "string" ? provenanceRaw.endpoint : "",
      ...(isRecord(provenanceRaw.reading) ? { reading: provenanceRaw.reading as Record<string, number> } : {}),
      ...(typeof provenanceRaw.reportSha256 === "string" ? { reportSha256: provenanceRaw.reportSha256 } : {}),
      ...(typeof provenanceRaw.note === "string" ? { note: provenanceRaw.note } : {}),
    }
    : undefined
  const config: CompositePositiveConfig = {
    schema: "composite-positive/1",
    experimentId: stringField(raw, "experimentId", errors),
    outputRoot: stringField(raw, "outputRoot", errors),
    unitId: stringField(raw, "unitId", errors),
    section: (section === "chooseActive" || section === "mulligan" || section === "reroll" ? section : "chooseActive"),
    candidateDefId: intField(raw, "candidateDefId", errors),
    gameVersion: stringField(raw, "gameVersion", errors),
    sourceBasePlanFile: stringField(raw, "sourceBasePlanFile", errors),
    basePlanFile: stringField(raw, "basePlanFile", errors),
    opsFile: stringField(raw, "opsFile", errors),
    frozenPlanFile: stringField(raw, "frozenPlanFile", errors),
    freezeFile: stringField(raw, "freezeFile", errors),
    preregFile: stringField(raw, "preregFile", errors),
    phaseFreezeFile: stringField(raw, "phaseFreezeFile", errors),
    evidenceDir: stringField(raw, "evidenceDir", errors),
    probeOutDir: stringField(raw, "probeOutDir", errors),
    reflectOutFile: stringField(raw, "reflectOutFile", errors),
    deckCode: stringField(raw, "deckCode", errors),
    opponent: opponentOf(raw.opponent, "opponent", errors) ?? { id: "", planFile: "", planId: "", deckCode: "" },
    seedBase: intField(raw, "seedBase", errors),
    games: intField(raw, "games", errors),
    alpha: typeof raw.alpha === "number" && Number.isFinite(raw.alpha) ? raw.alpha : (errors.push("alpha: must be a finite number"), 0),
    frozenAt: stringField(raw, "frozenAt", errors),
    ...(typeof raw.reuseFrozenPlanFile === "string" ? { reuseFrozenPlanFile: raw.reuseFrozenPlanFile } : {}),
    ...(typeof raw.preregStopRule === "string" ? { preregStopRule: raw.preregStopRule } : {}),
    ...(typeof raw.preregHumanHypothesis === "string" ? { preregHumanHypothesis: raw.preregHumanHypothesis } : {}),
    ...(typeof raw.reflectTurns === "number" && Number.isInteger(raw.reflectTurns) ? { reflectTurns: raw.reflectTurns } : {}),
    heldout,
    ...(explorationProvenance !== undefined ? { explorationProvenance } : {}),
    ...(isRecord(raw.budget) ? { budget: raw.budget as Record<string, number> } : {}),
  }
  if (errors.length > 0) return { config: null, errors }
  return { config, errors: [] }
}

// ── 路径 / 哈希 ──────────────────────────────────────────────────────

export function absOf(path: string): string {
  return isAbsolute(path) ? path : resolve(GI, path)
}

export function relOf(path: string): string {
  return resolve(path).replace(/\\/g, "/").replace(`${GI.replace(/\\/g, "/")}/`, "")
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function sha256OfText(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function readJson<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(path, "utf-8")) as T
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

// ── 基线重寻址 / 候选派生 ────────────────────────────────────────────

export interface ReaddressedBase {
  plan: GamePlanV1
  /** 源文件里声明的 planId（可能是旧归档的失配值） */
  sourceDeclaredPlanId: string
  /** 内容寻址 planId（= 重寻址后的声明值） */
  computedPlanId: string
  /** 源文件是否本来一致（一致时重寻址是 no-op） */
  changed: boolean
}

/**
 * 纯函数：把基线计划的声明 planId 重寻址为内容寻址值（D4 的前置）。
 * 只改 planId 这一个字段；内容、谱系、sampling 全部原样。
 */
export function readdressBasePlan(raw: unknown): ReaddressedBase {
  if (!isRecord(raw)) throw new Error("base plan must be a JSON object")
  const plan = structuredClone(raw) as unknown as GamePlanV1
  const sourceDeclaredPlanId = typeof plan.planId === "string" ? plan.planId : ""
  const computedPlanId = computePlanId(plan)
  const changed = sourceDeclaredPlanId !== computedPlanId
  plan.planId = computedPlanId
  return { plan, sourceDeclaredPlanId, computedPlanId, changed }
}

export interface BuiltCandidate {
  plan: GamePlanV1
  ops: PlanPatchOp[]
  appliedOps: PlanPatchOp[]
}

/** 纯函数：apply ops → 写谱系（planId/parentPlanId/createdAt）→ 冻结候选计划。 */
export function buildCandidatePlan(base: GamePlanV1, rawOps: unknown, frozenAt: string): BuiltCandidate {
  if (!Array.isArray(rawOps) || rawOps.length === 0) throw new Error("ops file must be a non-empty array")
  const parsed = parsePlanPatchCommand({ ops: rawOps }, { maxOps: MAX_ATOMIC_SET_OPS })
  if (!parsed.ok) throw new Error(`ops were rejected by the patch parser:\n- ${parsed.errors.join("\n- ")}`)
  const applied = applyPlanPatch(base, parsed.cmd)
  if (!applied.ok) throw new Error(`ops were rejected by the merge:\n- ${applied.errors.join("\n- ")}`)
  const plan = normalizePlanNumericFields(applied.plan)
  plan.parentPlanId = base.planId
  plan.planId = computePlanId(plan)
  plan.createdAt = frozenAt
  return { plan, ops: parsed.cmd.ops, appliedOps: applied.appliedOps }
}

// ── argv / 预算（下一步真实执行用）──────────────────────────────────

/** 证据侧档路径（D2：probe 直接写进 reflect 会读取的 run 目录） */
export function probeSidecarPathOf(config: CompositePositiveConfig): string {
  return `${config.evidenceDir}/plan.side0.opening-probe.json`
}

export function evidenceBatchConfigOf(config: CompositePositiveConfig): Record<string, unknown> {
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

export function heldoutBatchConfigOf(
  config: CompositePositiveConfig,
  opponent: CompositeOpponentConfig,
  opponentIndex: number,
): { config: Record<string, unknown>; seedBase: number } {
  const seedBase = config.heldout.seedBase + opponentIndex * EXPERIMENT_T2_SEED_STRIDE
  return {
    seedBase,
    config: {
      planFile: absOf(config.frozenPlanFile),
      opponent: { type: "plan", planFile: absOf(opponent.planFile) },
      opponentDeckCode: opponent.deckCode,
      games: config.heldout.gamesPerOpponent,
      seedBase,
      alternateFirstPlayer: true,
      concurrency: 4,
      outDir: absOf(`${config.outputRoot}/units/${config.unitId}/heldout/${opponent.id}`),
      gameVersion: config.gameVersion,
      traceSignatures: "lean",
    },
  }
}

export function probeArgvOf(config: CompositePositiveConfig): string[] {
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
    // D2：报告必须落在 reflect 会扫描的证据目录，且文件名是 reflect 的旁档名。
    "--sidecar", absOf(probeSidecarPathOf(config)),
  ]
}

/** reflect 的 turn 上限（新确认实验可压到 3：audit → atomicSet → final） */
export function reflectTurnsOf(config: CompositePositiveConfig): number {
  return config.reflectTurns ?? config.budget?.reflectTurns ?? 7
}

export function reflectArgvOf(config: CompositePositiveConfig): string[] {
  return [
    "--run-dir", absOf(config.evidenceDir),
    "--side", "0",
    "--out", absOf(config.reflectOutFile),
    "--patch",
    "--route-audit", "on",
    "--turns", String(reflectTurnsOf(config)),
    "--max-patch-ops", "8",
    "--evidence", "engine-only",
    "--model", "deepseek-flash",
    "--max-tokens", "65536",
  ]
}

/** 纯函数：一行命令（argv 逐项 JSON 引号；与旧实验脚本同形态） */
export function commandLineOf(tool: string, argv: readonly string[]): string {
  return `${tool} -- ${argv.map((arg) => JSON.stringify(arg)).join(" ")}`
}

export function budgetLinesOf(config: CompositePositiveConfig): string[] {
  const games = config.games * 2 + config.heldout.opponents.length * config.heldout.gamesPerOpponent
  const budget = config.budget ?? {}
  return [
    `games: evidence ${config.games} + candidate ${config.games} + held-out ${config.heldout.opponents.length}×${config.heldout.gamesPerOpponent} = ${games} (hard cap ${String(budget.newGamesHardCap ?? games)})`,
    `LLM: 1 reflect session (turns ≤ ${String(reflectTurnsOf(config))}, responses ≤ ${String(budget.reflectResponsesHardCap ?? 7)}; 0 draft sessions)`,
    `tokens: ${[
      typeof budget.nonCachedTokensHardCap === "number" ? `non-cached ≤ ${budget.nonCachedTokensHardCap}` : null,
      typeof budget.literalTokensHardCap === "number" ? `literal ≤ ${budget.literalTokensHardCap}` : null,
      typeof budget.tokensHardCap === "number" ? `tokensHardCap ${budget.tokensHardCap} (kind undeclared)` : null,
    ].filter(Boolean).join("; ") || "(undeclared)"}`,
    `evidence seeds: ${seedLadderOf(config.seedBase, config.games).join(",")}`,
    `held-out seed ladders: ${config.heldout.opponents.map((_, index) => `${config.heldout.seedBase + index * EXPERIMENT_T2_SEED_STRIDE}..${config.heldout.seedBase + index * EXPERIMENT_T2_SEED_STRIDE + config.heldout.gamesPerOpponent - 1}`).join(" | ")}`,
  ]
}

// ── 静态校验（materialize / verify 共用，纯读）────────────────────────

export interface CompositeVerification {
  errors: string[]
  lines: string[]
  freezeRecordPreview: Record<string, unknown> | null
}

/**
 * 只读校验：base 内容寻址身份、frozen 身份、ops→frozen 静态复现、validate、prereg 身份、
 * 种子不相交、phase-freeze 一致性。返回 errors（空 = 可进入真实执行）。
 */
export function verifyArtifacts(config: CompositePositiveConfig): CompositeVerification {
  const errors: string[] = []
  const lines: string[] = []
  const basePath = absOf(config.basePlanFile)
  const frozenPath = absOf(config.frozenPlanFile)
  const opsPath = absOf(config.opsFile)
  const freezePath = absOf(config.freezeFile)
  const preregPath = absOf(config.preregFile)
  const phaseFreezePath = absOf(config.phaseFreezeFile)
  for (const [label, path] of [["base", basePath], ["frozen", frozenPath], ["ops", opsPath], ["freeze", freezePath], ["prereg", preregPath], ["phase-freeze", phaseFreezePath]] as const) {
    if (!existsSync(path)) errors.push(`${label} file missing: ${path}（先跑 --stage=materialize）`)
  }
  if (errors.length > 0) return { errors, lines, freezeRecordPreview: null }

  const base = readJson<GamePlanV1>(basePath)
  const frozen = readJson<GamePlanV1>(frozenPath)
  const rawOps = readJson<unknown>(opsPath)
  const freeze = readJson<Record<string, unknown>>(freezePath)
  const preregRaw = readJson<unknown>(preregPath)
  const phaseFreezeRaw = readJson<unknown>(phaseFreezePath)

  // ── base：声明 id == 内容寻址 id；与源文件只差 planId ──
  const computedBaseId = computePlanId(base)
  lines.push(`base: ${relOf(basePath)} declared=${String(base.planId)} computed=${computedBaseId} ${computedBaseId === base.planId ? "OK" : "MISMATCH"}`)
  if (computedBaseId !== base.planId) {
    errors.push(`base declared planId ${String(base.planId)} ≠ content-addressed ${computedBaseId}（D4 要求一致；重跑 materialize 重寻址）`)
  }
  if (existsSync(absOf(config.sourceBasePlanFile))) {
    const source = readJson<GamePlanV1>(absOf(config.sourceBasePlanFile))
    const onlyPlanId = planContentDiffOf(source, base)
    const otherPaths = onlyPlanId.filter((entry) => entry.path !== "planId")
    lines.push(`base re-address: source declared ${String(source.planId)} → computed ${computedBaseId}; content fields changed = ${otherPaths.length}`)
    if (otherPaths.length > 0) {
      errors.push(`base differs from the source plan beyond planId: ${otherPaths.slice(0, 5).map((entry) => entry.path).join(", ")}${otherPaths.length > 5 ? "…" : ""}`)
    }
    if (computePlanId(source) !== computedBaseId) {
      errors.push(`source base content addresses to ${computePlanId(source)} but re-addressed base to ${computedBaseId} — not a pure re-address`)
    }
  }

  // ── ops / frozen 身份 ──
  const opsSha = sha256OfFile(opsPath)
  const frozenSha = sha256OfFile(frozenPath)
  const frozenId = computePlanId(frozen)
  lines.push(`frozen: ${relOf(frozenPath)} sha256=${frozenSha.slice(0, 16)}… planId=${String(frozen.planId)} computed=${frozenId} parent=${String(frozen.parentPlanId)}`)
  const freezeCandidate = isRecord(freeze.candidate) ? freeze.candidate : {}
  if (typeof freezeCandidate.sha256 === "string" && freezeCandidate.sha256 !== frozenSha) errors.push("frozen sha256 ≠ freeze.json candidate.sha256")
  if (typeof frozen.planId === "string" && frozen.planId !== frozenId) errors.push(`frozen declared planId ${frozen.planId} ≠ content-addressed ${frozenId}`)
  if (frozen.parentPlanId !== base.planId) errors.push(`frozen parentPlanId ${String(frozen.parentPlanId)} ≠ base planId ${String(base.planId)}`)
  if (typeof freezeCandidate.opsSha256 === "string" && freezeCandidate.opsSha256 !== opsSha) errors.push("ops sha256 ≠ freeze.json candidate.opsSha256")
  if (typeof freezeCandidate.planId === "string" && freezeCandidate.planId !== frozenId) errors.push("freeze.json candidate.planId ≠ content-addressed frozen planId")

  // ── ops → frozen 静态复现（C_min 必须可复现；B 那种 sets 叶会在这里被点名）──
  const reproduction = compositeCandidateReproductionOf(base, frozen)
  lines.push(`reproduction: ops=${reproduction.expressibility.ops.length} candidatePlanId=${reproduction.candidatePlanId} mergedPlanId=${String(reproduction.mergedPlanId)} reproduced=${reproduction.reproduced}`)
  for (const blocker of reproduction.blockers) errors.push(`expressibility/reproduction: ${formatCompositeBlockerOf(blocker)}`)

  // ── 候选重建（只允许 base+ops+lineage 三个来源）；复用字节时跳过逐字节重建 ──
  if (typeof freezeCandidate.reusedFrom === "string") {
    lines.push(`reused frozen bytes: ${freezeCandidate.reusedFrom}（新实验只重写 prereg/freeze 记录，不改候选字节）`)
  } else {
    const rebuilt = buildCandidatePlan(base, rawOps, config.frozenAt)
    if (stableStringify(rebuilt.plan) !== stableStringify(frozen)) {
      errors.push("frozen plan ≠ apply(base, ops) + lineage(planId/parentPlanId/createdAt)；frozen 不是可复现候选")
    }
  }

  // ── validate / auto-repair / lint（与 reflect finalize 同口径）──
  const ctx = validationContextOf(base)
  const repaired = autoRepairPlan(frozen, ctx)
  const validation = validateGamePlan(repaired.plan, ctx, { sequenceFields: true, optionSequences: false })
  const lint = lintPlan(repaired.plan, { deck: ctx.deck }, {})
  lines.push(`validate: ok=${validation.ok} issues=${validation.issues.length} autoRepairDropped=${repaired.dropped.length} lintFindings=${lint.length}`)
  for (const issue of validation.issues.slice(0, 10)) errors.push(`validate: ${issue.path}: ${issue.message}`)
  if (repaired.dropped.length > 0) errors.push(`auto-repair dropped ${repaired.dropped.length} rule(s) — reflect finalize would do the same and break the candidate planId: ${repaired.dropped.slice(0, 5).join("; ")}`)
  for (const finding of lint.slice(0, 5)) lines.push(`  lint advisory: ${finding.path}: ${finding.message}`)

  // ── prereg 身份 / 种子 ──
  const parsedPrereg = parseOpeningProbePrereg(preregRaw)
  if (parsedPrereg.errors.length > 0) {
    for (const error of parsedPrereg.errors) errors.push(`prereg: ${error}`)
  }
  const prereg = parsedPrereg.prereg
  if (prereg !== null) {
    const mismatches = preregRunMismatchErrorsOf(prereg, {
      sections: [config.section],
      planId: base.planId as string,
      opponentPlanId: config.opponent.planId,
      gameVersion: config.gameVersion,
      seedBase: config.seedBase,
      games: config.games,
      alpha: config.alpha,
      candidateArmGames: config.games,
      reuseBaseline: true,
      maxCandidates: 1,
      frozenPlan: {
        fileSha256: frozenSha,
        planId: frozen.planId as string,
        parentPlanId: (frozen.parentPlanId ?? null) as string | null,
      },
    })
    for (const error of mismatches) errors.push(`prereg: ${error}`)
    lines.push(`prereg: ${relOf(preregPath)} sha256=${sha256OfText(readFileSync(preregPath, "utf-8")).slice(0, 16)}… primary=${prereg.primary.endpoint} seeds=${seedLadderOf(config.seedBase, config.games)[0]}..${seedLadderOf(config.seedBase, config.games).at(-1)}`)
  }

  const probeSeeds = seedLadderOf(config.seedBase, config.games)
  const explorationSeeds = config.explorationProvenance?.seedLadder ?? []
  const overlap = seedOverlapOf(probeSeeds, explorationSeeds)
  lines.push(`seed disjointness: probe ∩ exploration = ${overlap.length === 0 ? "∅" : overlap.join(",")}（探索 ${explorationSeeds.length} 个，probe ${probeSeeds.length} 个）`)
  if (overlap.length > 0) errors.push(`probe seeds overlap the exploration ladder: ${overlap.slice(0, 8).join(",")}（确认期不得复用看过的种子）`)

  const heldoutErrors = heldoutSeedErrorsOf({
    seedBase: config.heldout.seedBase,
    opponents: config.heldout.opponents.length,
    gamesPerOpponent: config.heldout.gamesPerOpponent,
    usedSeeds: [...probeSeeds, ...explorationSeeds],
    usedLabel: "T1/探索",
  })
  for (const error of heldoutErrors) errors.push(`heldout seeds: ${error}`)
  if (config.heldout.opponents.length !== EXPERIMENT_T2_OPPONENTS) {
    errors.push(`heldout needs ${EXPERIMENT_T2_OPPONENTS} opponents × ${EXPERIMENT_T2_GAMES_PER_OPPONENT} games (got ${config.heldout.opponents.length} × ${config.heldout.gamesPerOpponent})`)
  }

  // ── phase-freeze 一致性（记录是唯一冻结凭据；当前侧全部重算）──
  const parsedFreeze = parseOpeningPhaseFreezeRecord(phaseFreezeRaw)
  for (const error of parsedFreeze.errors) errors.push(`phase-freeze: ${error}`)
  if (parsedFreeze.record !== null) {
    const diff = planContentDiffOf(base, frozen)
    const currentCandidate = {
      kind: "composite-plan" as const,
      planId: frozen.planId as string,
      section: config.section,
      defId: config.candidateDefId,
      frozenPlanFile: config.frozenPlanFile,
      frozenPlanSha256: frozenSha,
      parentPlanId: (frozen.parentPlanId ?? null) as string | null,
      diffSha256: openingPhasePlanDiffSha256Of(diff),
      diffLeafCount: diff.length,
      diffSummary: planDiffSummaryOf(diff),
    }
    const phaseErrors = openingPhaseFreezeMismatchErrorsOf(parsedFreeze.record, {
      preregSha256: sha256OfFile(preregPath),
      candidate: { ...currentCandidate, identitySha256: openingPhaseCandidateIdentitySha256Of(currentCandidate) },
      explorationSeeds: [],
      explorationSeedsAll: [],
    })
    for (const error of phaseErrors) errors.push(`phase-freeze: ${error}`)
    lines.push(`phase-freeze: ${relOf(phaseFreezePath)} candidate identity=${parsedFreeze.record.candidate.identitySha256.slice(0, 16)}… diffLeaves=${parsedFreeze.record.candidate.diffLeafCount}`)
  }

  // ── 可执行 argv / 预算 ──
  lines.push("")
  lines.push(`evidence batch: ${commandLineOf("pnpm run plan:batch", [absOf(`${config.outputRoot}/units/${config.unitId}/evidence/evidence.config.json`)])}`)
  lines.push(`probe: ${commandLineOf("pnpm run plan:opening-probe", probeArgvOf(config))}`)
  lines.push(`reflect: ${commandLineOf("pnpm run plan:reflect", reflectArgvOf(config))}`)
  for (const [index, opponent] of config.heldout.opponents.entries()) {
    lines.push(`heldout[${opponent.id}]: ${commandLineOf("pnpm run plan:batch", [absOf(`${config.outputRoot}/units/${config.unitId}/heldout/${opponent.id}.config.json`)])} seedBase=${config.heldout.seedBase + index * EXPERIMENT_T2_SEED_STRIDE}`)
  }
  lines.push(...budgetLinesOf(config))

  const freezeRecordPreview = isRecord(freeze) ? freeze : null
  return { errors, lines, freezeRecordPreview }
}

/** 纯函数：按 base 的 context 构造 validate/lint 上下文（与 reflect 的 validCtxOf 同口径）。 */
export function validationContextOf(plan: GamePlanV1): PlanValidationContext {
  const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode)
  const opponent = plan.context.opponent
  const opponentDeck = opponent.kind === "mirror"
    ? deck
    : opponent.kind === "known_deck"
      ? DEFAULT_ASSETS_MANAGER.decode(opponent.deckCode)
      : undefined
  return { deck, opponentDeck }
}

// ── 物化 ─────────────────────────────────────────────────────────────

export interface MaterializeResult {
  written: string[]
  lines: string[]
  errors: string[]
}

/** 物化全部静态产物（写盘）；返回写入清单与校验行。 */
export function materialize(config: CompositePositiveConfig, opts?: { dryRun?: boolean }): MaterializeResult {
  const dryRun = opts?.dryRun === true
  const written: string[] = []
  const errors: string[] = []

  const source = readJson<GamePlanV1>(absOf(config.sourceBasePlanFile))
  const readdressed = readdressBasePlan(source)
  const frozenAt = config.frozenAt
  const built = buildCandidatePlan(readdressed.plan, readJson<unknown>(absOf(config.opsFile)), frozenAt)
  const reusedFrom = config.reuseFrozenPlanFile
  const reusedBytes = reusedFrom === undefined ? null : readFileSync(absOf(reusedFrom))
  let frozenPlan: GamePlanV1 = built.plan
  if (reusedBytes !== null) {
    frozenPlan = JSON.parse(reusedBytes.toString("utf-8")) as GamePlanV1
    if (typeof frozenPlan.planId !== "string" || computePlanId(frozenPlan) !== frozenPlan.planId) {
      errors.push(`materialize: reused frozen planId ${String(frozenPlan.planId)} != content-addressed ${computePlanId(frozenPlan)}`)
      return { written, errors, lines: [] }
    }
    if (frozenPlan.parentPlanId !== readdressed.plan.planId) {
      errors.push(`materialize: reused frozen parentPlanId ${String(frozenPlan.parentPlanId)} != base planId ${String(readdressed.plan.planId)}`)
      return { written, errors, lines: [] }
    }
  }
  const reproduction = compositeCandidateReproductionOf(readdressed.plan, frozenPlan)

  if (!reproduction.reproduced) {
    for (const blocker of reproduction.blockers) errors.push(`materialize: ${formatCompositeBlockerOf(blocker)}`)
    return { written, errors, lines: [] }
  }
  const ctx = validationContextOf(readdressed.plan)
  const repaired = autoRepairPlan(frozenPlan, ctx)
  const validation = validateGamePlan(repaired.plan, ctx, { sequenceFields: true, optionSequences: false })
  if (!validation.ok) {
    for (const issue of validation.issues) errors.push(`materialize validate: ${issue.path}: ${issue.message}`)
    return { written, errors, lines: [] }
  }
  if (repaired.dropped.length > 0) {
    errors.push(`materialize: auto-repair would drop ${repaired.dropped.length} rule(s); refuse to freeze a candidate reflect cannot reproduce`)
    return { written, errors, lines: [] }
  }
  const lint = lintPlan(repaired.plan, { deck: ctx.deck }, {})

  const baseText = `${JSON.stringify(readdressed.plan, null, 2)}\n`
  let frozenText = `${JSON.stringify(frozenPlan, null, 2)}\n`
  let frozenSha = sha256OfText(frozenText)
  const opsText = readFileSync(absOf(config.opsFile), "utf-8")
  const opsSha = sha256OfText(opsText)
  if (reusedBytes !== null) {
    frozenText = reusedBytes.toString("utf-8")
    frozenSha = createHash("sha256").update(reusedBytes).digest("hex")
  }
  const diff = planContentDiffOf(readdressed.plan, frozenPlan)

  const prereg = {
    schema: "opening-probe-prereg/1",
    experimentId: config.experimentId,
    unitId: config.unitId,
    section: config.section,
    primary: {
      endpoint: "dealtThroughR3",
      preferred: "higher",
      rationale: "the reduced hypothesis keeps Yelan's T2 burst then Wriothesley's hydro→freeze conversion; cumulative damage through R3 is the pre-registered confirmation endpoint (moved from the exploratory secondary read of route-opening-composite-human-20261103; fresh seeds, not a reuse of that read)",
    },
    secondary: [
      { endpoint: "freezeR2R3", preferred: "higher", rationale: "the original primary stayed no-shift in exploration; kept as a secondary column for comparability, never as a gate" },
      { endpoint: "yelanBurstByT2End", preferred: "higher", rationale: "the fixed human constraint: Yelan 1209 casts Depth-Clarion Dice 12093 in round 1 or 2" },
      { endpoint: "dealtR1", preferred: "higher", rationale: "round-1 output column, comparable with the earlier probes" },
    ],
    candidate: { section: config.section, defId: config.candidateDefId },
    candidateCount: 1,
    frozenPlan: {
      file: config.frozenPlanFile,
      sha256: frozenSha,
      planId: frozenPlan.planId,
      parentPlanId: readdressed.plan.planId,
    },
    planId: readdressed.plan.planId,
    planFile: config.basePlanFile,
    opponentPlanId: config.opponent.planId,
    opponentKind: "plan",
    gameVersion: config.gameVersion,
    seedBase: config.seedBase,
    games: config.games,
    alpha: config.alpha,
    phase: "confirmation",
    explorationSeeds: [] as number[],
    stopRule: config.preregStopRule ?? `One frozen patch-derived candidate (${String(frozenPlan.planId)}, parent ${String(readdressed.plan.planId)}) against ${config.opponent.id} only, ${config.games} fresh pre-registered seeds (${config.seedBase}..${config.seedBase + config.games - 1}); evidence reused as the paired baseline; no retry, no seed change, no candidate expansion. Reflect only if flip passed AND verdict in {mechanism-shift, mechanism-flag} AND favourableToCandidate=true; held-out only after an accepted composite atomicSet (${config.heldout.opponents.length}×${config.heldout.gamesPerOpponent}).`,
    humanHypothesis: config.preregHumanHypothesis ?? `Reduced flag-free version of B: Yelan 1209 opens, spends the T2 burst 12093, then Wriothesley 1111 converts the hydro aura into freeze; objective = more damage through R3. The exploration read (dealtThroughR3 +2.3125, 12/2/2, p=0.00647 on route-opening-composite-human-20261103 B 2106a021b7b7) is the hypothesis source only.`,
  }

  const preregText = `${JSON.stringify(prereg, null, 2)}\n`
  const preregSha = sha256OfText(preregText)
  const phaseCandidate = {
    kind: "composite-plan" as const,
    planId: frozenPlan.planId as string,
    section: config.section,
    defId: config.candidateDefId,
    frozenPlanFile: config.frozenPlanFile,
    frozenPlanSha256: frozenSha,
    parentPlanId: readdressed.plan.planId as string,
    diffSha256: openingPhasePlanDiffSha256Of(diff),
    diffLeafCount: diff.length,
    diffSummary: planDiffSummaryOf(diff),
  }
  // 记录里的 preregFile 语义 = 相对 outputRoot（或绝对）；config 里的是相对包根。
  const preregFileForRecord = config.preregFile.startsWith(`${config.outputRoot}/`)
    ? config.preregFile.slice(config.outputRoot.length + 1)
    : config.preregFile
  const phaseRecord = openingPhaseFreezeRecordOf({
    experimentId: config.experimentId,
    unitId: config.unitId,
    preregFile: preregFileForRecord,
    preregSha256: preregSha,
    explorationSeeds: [],
    explorationSeedsAll: [],
    explorationSources: [],
    candidate: phaseCandidate,
    frozenAt,
  })

  const freezeRecord = {
    schema: "composite-positive-freeze/1",
    experimentId: config.experimentId,
    unitId: config.unitId,
    frozenAt,
    base: {
      sourcePlanFile: config.sourceBasePlanFile,
      originalDeclaredPlanId: readdressed.sourceDeclaredPlanId,
      reAddressed: readdressed.changed,
      planFile: config.basePlanFile,
      planId: readdressed.plan.planId,
      sha256: sha256OfText(baseText),
    },
    candidate: {
      planFile: config.frozenPlanFile,
      sha256: frozenSha,
      planId: frozenPlan.planId,
      parentPlanId: readdressed.plan.planId,
      ...(reusedFrom !== undefined ? { reusedFrom } : {}),
      leafCount: diff.length,
      diff,
      diffSummary: planDiffSummaryOf(diff),
      opsFile: config.opsFile,
      opsSha256: opsSha,
      opsCount: built.ops.length,
    },
    verified: {
      reproduce: { candidatePlanId: reproduction.candidatePlanId, mergedPlanId: reproduction.mergedPlanId, reproduced: reproduction.reproduced },
      validate: { ok: validation.ok, issues: validation.issues.length, autoRepairDropped: repaired.dropped.length },
      lintFindings: lint.length,
    },
  }
  const freezeText = `${JSON.stringify(freezeRecord, null, 2)}\n`

  if (dryRun) {
    return {
      written,
      errors,
      lines: [
        `[dry-run] would write: ${config.basePlanFile} (re-addressed ${readdressed.sourceDeclaredPlanId} → ${readdressed.computedPlanId})`,
        `[dry-run] would write: ${config.frozenPlanFile} (planId ${String(frozenPlan.planId)}, sha256 ${frozenSha.slice(0, 16)}…, diff ${diff.length} leaves)`,
        `[dry-run] would write: ${config.preregFile}, ${config.phaseFreezeFile}, ${config.freezeFile}, evidence/heldout batch configs, PREPARATION.md`,
      ],
    }
  }

  writeFileSync(absOf(config.basePlanFile), baseText, "utf-8")
  written.push(config.basePlanFile)
  writeFileSync(absOf(config.frozenPlanFile), frozenText, "utf-8")
  written.push(config.frozenPlanFile)
  writeFileSync(absOf(config.preregFile), preregText, "utf-8")
  written.push(config.preregFile)
  writeOpeningPhaseFreezeRecordAtomically(absOf(config.phaseFreezeFile), phaseRecord)
  written.push(config.phaseFreezeFile)
  writeFileSync(absOf(config.freezeFile), freezeText, "utf-8")
  written.push(config.freezeFile)

  const evidenceConfigPath = `${config.outputRoot}/units/${config.unitId}/evidence/evidence.config.json`
  writeJson(absOf(evidenceConfigPath), evidenceBatchConfigOf(config))
  written.push(evidenceConfigPath)
  for (const [index, opponent] of config.heldout.opponents.entries()) {
    const { config: batchConfig } = heldoutBatchConfigOf(config, opponent, index)
    const path = `${config.outputRoot}/units/${config.unitId}/heldout/${opponent.id}.config.json`
    writeJson(absOf(path), batchConfig)
    written.push(path)
  }

  const preparation = preparationMarkdownOf(config, {
    readdressed,
    frozenPlanId: frozenPlan.planId as string,
    frozenSha,
    opsSha,
    opsCount: built.ops.length,
    leafCount: diff.length,
    ...(reusedFrom !== undefined ? { reusedFrom } : {}),
    diffSummary: planDiffSummaryOf(diff),
    lintFindings: lint.length,
    prereg,
    preregSha,
    phaseRecord,
  })
  const preparationPath = `${config.outputRoot}/PREPARATION.md`
  writeFileSync(absOf(preparationPath), preparation, "utf-8")
  written.push(preparationPath)

  return { written, errors, lines: [`materialized ${written.length} artifact(s)`] }
}

function preparationMarkdownOf(
  config: CompositePositiveConfig,
  facts: {
    readdressed: ReaddressedBase
    reusedFrom?: string
    frozenPlanId: string
    frozenSha: string
    opsSha: string
    opsCount: number
    leafCount: number
    diffSummary: Record<string, number>
    lintFindings: number
    prereg: Record<string, unknown>
    preregSha: string
    phaseRecord: ReturnType<typeof openingPhaseFreezeRecordOf>
  },
): string {
  const provenance = config.explorationProvenance
  const lines: string[] = []
  lines.push(`# ${config.experimentId} — PREPARATION（只读物化；未跑对局/LLM）`)
  lines.push("")
  lines.push("## 目标")
  lines.push("对 `composite_rewrite` 做一次**最小真实正向验证**：一个由 ops 派生、按构造可被一条 `atomicSet` 精确复现的候选，先过确认期 probe 闸，再让 reflect 原子提交整包，最后跑 held-out。本文件只记录物化结果与执行命令；真实执行另行启动。")
  lines.push("")
  if (facts.reusedFrom !== undefined) {
    lines.push("## 本实验的定位（新确认，不是重跑）")
    lines.push("复用同一 C_min 字节，但使用新的预注册与冻结记录：前一实验 `composite-positive-20261104` 是**探索依据**（其 T1 自然过闸，reflect 自然选择 local_revision，最终 e99ced0c4aad）；本实验是**新的确认**，检验完整 op 组 prompt 是否改变分支选择。旧实验的全部结果保留、不改动；本实验不重跑旧实验。")
    lines.push("")
  }
  lines.push("## 为什么不是 2106a021b7b7 / 34aa6907a07c")
  lines.push("- B 2106a021b7b7（165 叶）可用 22 op 复现除 `rules[1].sets` 外的全部内容；`sets` 是 flag 写侧，patch 协议结构上不可表达 ⇒ atomicSet 永远合并不出受测 planId。")
  lines.push("- A 34aa6907a07c 的新规则插在规则数组头部/中间，而 `add` 只能 append ⇒ 数组序不可复现。")
  lines.push(`- 本候选 C_min 由 ${facts.opsCount} 条 op 派生（见 \`${config.opsFile}\`），没有任何不可表达字段。`)
  lines.push("")
  lines.push("## 基线重寻址（D4）")
  lines.push(`- 源: \`${config.sourceBasePlanFile}\`（声明 planId \`${facts.readdressed.sourceDeclaredPlanId}\`）`)
  lines.push(`- 重寻址: 只改 planId 字段 → \`${facts.readdressed.computedPlanId}\`（内容不变），写入 \`${config.basePlanFile}\``)
  lines.push(`- 声明值 ≠ 内容寻址值是旧归档的已知 B8 警告；复合提交必须从内容一致的树分叉，所以先重寻址再冻结。`)
  lines.push("")
  lines.push("## 候选")
  lines.push(`- 计划: \`${config.frozenPlanFile}\``)
  lines.push(`- planId: \`${facts.frozenPlanId}\` / parent: \`${facts.readdressed.computedPlanId}\``)
  lines.push(`- sha256: \`${facts.frozenSha}\``)
  if (facts.reusedFrom !== undefined) {
    lines.push(`- 字节复用: \`${facts.reusedFrom}\`（只重写 prereg/freeze 记录；frozen 的 createdAt 沿用旧字节，planId 不含时间）`)
  }
  lines.push(`- ops: \`${config.opsFile}\`（${facts.opsCount} 条；sha256 \`${facts.opsSha}\`）`)
  lines.push(`- 相对 base 的叶级 diff: ${facts.leafCount} 叶 \`${JSON.stringify(facts.diffSummary)}\``)
  lines.push(`- lint advisory: ${facts.lintFindings} 条（不阻断；validate 0 issue、auto-repair 0 drop）`)
  lines.push("")
  lines.push("## 预注册")
  lines.push(`- 文件: \`${config.preregFile}\`（sha256 \`${facts.preregSha}\`；phase-freeze 记录已锚定）`)
  lines.push(`- 端点: primary \`dealtThroughR3\`（higher）；secondary \`freezeR2R3\` / \`yelanBurstByT2End\` / \`dealtR1\``)
  lines.push(`- 种子: 确认期 \`${config.seedBase}..${config.seedBase + config.games - 1}\`（${config.games} 对；不复用探索种子）`)
  lines.push(`- alpha: ${config.alpha} → 代码口径 adjusted = α/(3×1) = ${(config.alpha / 3).toFixed(6)}`)
  lines.push(`- 判定纪律: flip 过 + verdict ∈ {mechanism-shift, mechanism-flag} + favourableToCandidate=true 才进 reflect；不重试、不换种子/候选/端点。`)
  lines.push("")
  lines.push("## 探索期来源（只作假设来源，不是确认结果）")
  if (provenance !== undefined) {
    lines.push(`- 旧实验: \`${provenance.experimentId}\` unit \`${provenance.unitId}\` 候选 \`${provenance.candidatePlanId}\``)
    lines.push(`- 旧读数: \`${provenance.endpoint}\` ${JSON.stringify(provenance.reading ?? {})}（report sha256 \`${provenance.reportSha256 ?? "n/a"}\`）`)
    lines.push(`- 旧种子: ${provenance.seedLadder.join(",")}（与确认期不相交；跨根不可自动校验，需人工核对）`)
    if (provenance.note !== undefined) lines.push(`- 注: ${provenance.note}`)
  } else {
    lines.push("- （未声明）")
  }
  lines.push("")
  lines.push("## 预算")
  for (const line of budgetLinesOf(config)) lines.push(`- ${line}`)
  lines.push("")
  lines.push("## 执行顺序（下一步）")
  lines.push(`0. 先复核：\`pnpm exec gnx scripts/ops/composite-positive-20261104.ts --config=${config.outputRoot}/config.json --stage=verify --dry-run\`（零写盘、零对局）`)
  lines.push("1. `pnpm run plan:batch -- <evidence.config.json>`（16 局，seedBase " + String(config.seedBase) + "）")
  lines.push("2. `pnpm run plan:opening-probe -- ...`（见 verify 打印；`--sidecar` 直接写进证据目录，D2）。结束后确认 `units/C/evidence/attempt-1/plan.side0.opening-probe.json` 存在且 `version=OpeningProbeV1`（reflect 对非法旁档只降级、不装载候选）。")
  lines.push(`3. 闸过 → \`pnpm run plan:reflect -- ... --patch --route-audit on --turns ${reflectTurnsOf(config)}\`（1 session；首条 route_audit，首改 atomicSet）`)
  lines.push("4. 首改被接受 → held-out 3×100（见 heldout/*.config.json）")
  lines.push("")
  lines.push("## 已实现的静态前置（代码在 src/ 与 scripts/，不改旧 output）")
  lines.push("- D1: `src/runtime/plan-oneshot/composite-expressibility.ts`（freeze/verify 期阻断 sets / 数组序 / priority 不可派生）。")
  lines.push("- D2: probe argv 带 `--sidecar <evidenceDir>/plan.side0.opening-probe.json`。")
  lines.push("- D3: 包级候选的 canonical op 组（probe 机械派生，≤128 条）进入 route-audit 证据段；旧报告无 op 组时回落到有界 leaf diff（>200 叶的旧报告被审计拒绝并提示重跑 probe）。")
  lines.push("- D4: composite 审计要求 `computePlanId(base) === base.planId`，否则在任何改动前拒绝并提示重寻址。")
  lines.push("")
  lines.push("## 不做")
  lines.push("- 不跑真实对局/LLM（本文件由 `--stage=materialize` 生成，`--stage=verify --dry-run` 只读）。")
  lines.push("- 不放宽任何闸；不改旧 output（`route-opening-composite-human-20261103`、`composite-positive-20261104`）。")
  return `${lines.join("\n")}\n`
}

// ── CLI ─────────────────────────────────────────────────────────────

export interface CliArgs {
  stage: "materialize" | "verify"
  dryRun: boolean
  configPath: string
}

export function parseArgs(argv: readonly string[]): CliArgs {
  let stage: CliArgs["stage"] = "verify"
  let dryRun = false
  let configPath = DEFAULT_CONFIG
  for (const arg of argv) {
    if (arg.startsWith("--stage=")) {
      const value = arg.slice("--stage=".length)
      if (value !== "materialize" && value !== "verify") throw new Error(`--stage must be materialize|verify (got ${value})`)
      stage = value
    } else if (arg === "--dry-run") {
      dryRun = true
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length)
    } else {
      throw new Error(`unknown argument: ${arg}（allowed: --stage=materialize|verify --dry-run --config=<path>）`)
    }
  }
  return { stage, dryRun, configPath }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const raw = readJson<unknown>(absOf(args.configPath))
  const parsed = parseCompositePositiveConfig(raw)
  if (parsed.config === null) {
    for (const error of parsed.errors) console.error(`config: ${error}`)
    process.exitCode = 1
    return
  }
  const config = parsed.config
  console.log(`[${config.experimentId}] stage=${args.stage}${args.dryRun ? " (dry-run)" : ""} config=${args.configPath}`)

  if (args.stage === "materialize") {
    const result = materialize(config, { dryRun: args.dryRun })
    for (const line of result.lines) console.log(line)
    for (const error of result.errors) console.error(`ERROR: ${error}`)
    if (result.errors.length > 0) {
      process.exitCode = 1
      return
    }
    if (!args.dryRun) {
      for (const path of result.written) console.log(`written: ${path}`)
    }
    if (args.dryRun) {
      console.log("materialize dry-run: 0 files written")
      return
    }
  }

  // verify 在 materialize 之后运行（或单独运行）；verify 必须是 --dry-run。
  if (args.stage === "verify" && !args.dryRun) {
    console.error("--stage=verify 需要 --dry-run（verify 是只读 dry-run：零写盘、零对局）")
    process.exitCode = 1
    return
  }
  const verification = verifyArtifacts(config)
  for (const line of verification.lines) console.log(line)
  for (const error of verification.errors) console.error(`ERROR: ${error}`)
  if (verification.errors.length > 0) {
    process.exitCode = 1
    return
  }
  console.log("verify: OK（0 局、0 LLM session、0 写盘）")
}

// ── 入口（被单测 import 时不执行 CLI；形态同旧编排器）──────────────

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
