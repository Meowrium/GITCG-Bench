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

/**
 * route-opening-human-hypotheses-20261103 —— 两条人类经验假设的**最小真实验证**编排器。
 *
 * 只编排既有 CLI：`plan:batch`（evidence 16 局 / 候选臂 16 局）与
 * `plan:opening-probe --prereg --candidate`（读数 + 预注册闸）。
 * 零新代码路径、零 LLM（reflect 不在本脚本内，由人工在闸通过后另行调用）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/route-opening-human-hypotheses-20261103.ts --stage=verify --dry-run
 *   pnpm exec gnx scripts/ops/route-opening-human-hypotheses-20261103.ts --stage=freeze
 *   pnpm exec gnx scripts/ops/route-opening-human-hypotheses-20261103.ts --stage=run [--unit=A|B]
 *   pnpm exec gnx scripts/ops/route-opening-human-hypotheses-20261103.ts --stage=run --phase=exploration|confirmation
 *   pnpm exec gnx scripts/ops/route-opening-human-hypotheses-20261103.ts --stage=verify --tier=T0|T1|T2|T3 [--dry-run]
 *   pnpm exec gnx scripts/ops/route-opening-human-hypotheses-20261103.ts --stage=run --tier=T1|T2|T3 ...
 *
 * 成本分层（P2-9，缺省 `--tier` = 旧单阶段，校验与 argv 不变）：
 * - T0 = 单测/类型检查/身份与预注册校验（零对局；`--stage=run --tier=T0` 拒绝）；
 * - T1 = 本脚本既有的 evidence 16 + 候选臂 16（零 LLM）；
 * - T2 = 三对手各 100 局 held-out（`tiers.heldout` 声明对手集；候选计划物化后跑 `plan:batch`）；
 *   只有每个 unit 的 T1 已正向且候选已冻结才放行；
 * - T3 = 跨对手读数（T2 逐对手，不合并）+ 跨模型臂（`tiers.crossModel`，每个臂复跑 held-out）；
 *   跨模型臂要等单模型正向改写**已复现**（确认期 T1 正向）后才开。
 * 每层打印并在产物里记录本层 games / LLM 会话 / token 预算与实测用量；未满足前置一律 fail-fast，
 * 不写任何文件、不跑任何对局。
 *
 * 两阶段（P0-2，缺省 `--phase` = 旧单阶段，校验与 argv 不变）：
 * - `--phase=exploration`：同 unit 允许多候选、多轮修订（每次修订 = 新预注册 + 新 probe run），
 *   模型可看 probe 读数；每次 run 先写 `phase-runs/<U>.<time>.json`（实际种子），
 *   `unit.json` / `run-state.json` 落 `phase.phase=exploration`；
 * - `--stage=freeze`：在确认期开跑**之前**把预注册完整字节、候选唯一身份与既有探索的实际种子
 *   写进 `phase-freeze/<U>.json`（一次写入、不覆盖）。已存在确认运行产物或冻结记录时拒绝再次冻结；
 * - `--phase=confirmation`：只读冻结记录并与当前预注册/配置/候选/实际探索种子逐项比对，任何不符
 *   （包括当前 prereg 与 config 一起被改）都在跑任何一局之前 fail-fast、0 对局；确认 probe 零 LLM
 *   （`phase.llmSessions=0`）。确认后的 reflect/heldout 属于后续阶段：`not-run` 不是失败，也不是永久禁止。
 *
 * `--dry-run`：
 * - 只读配置/预注册/计划文件，重算 planId 与 sha256，逐项核对身份、种子阶梯、候选、预算；
 * - 打印两类 CLI 的完整 argv；
 * - **不写任何文件、不跑任何对局**。`--stage=freeze` 不支持 `--dry-run`（冻结需要写盘）。
 *
 * `--stage=run`：逐单元（A、B）evidence → probe → 读报告 → 写 `units/<U>/unit.json` 与
 * `units/<U>/gate.json`。失败即停（不自动重试）。只写 `outputRoot`。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  parseOpeningProbePrereg,
  seedLadderOf,
  seedOverlapOf,
  type OpeningProbePreregV1,
} from "../../src/runtime/plan-oneshot/opening-prereg.js"
import {
  actualExplorationSeedsOf,
  confirmationPhaseArtifactsOf,
  explorationSeedDeclarationErrorsOf,
  extraConfirmationPreregErrorsOf,
  openingPhaseErrorsOf,
  openingPhaseFreezeOrderErrorsOf,
  openingPhaseLinesOf,
  openingPhaseReportOf,
  parseOpeningPhaseFlag,
  unphasedRunErrorsOf,
  type OpeningPhase,
  type OpeningPhaseArtifact,
  type OpeningPhaseContext,
  type OpeningPhaseFreezeInfo,
  type OpeningPhaseReport,
} from "../../src/runtime/plan-oneshot/opening-phase.js"
import {
  openingPhaseCandidateIdentitySha256Of,
  openingPhaseFreezeMismatchErrorsOf,
  openingPhaseFreezeRecordOf,
  parseOpeningPhaseFreezeRecord,
  stableJsonOf,
  writeOpeningPhaseFreezeRecordAtomically,
  type OpeningPhaseFreezeRecord,
  type OpeningPhaseFrozenCandidate,
} from "../../src/runtime/plan-oneshot/opening-phase-freeze.js"
import {
  EXPERIMENT_T2_GAMES_PER_OPPONENT,
  EXPERIMENT_T2_OPPONENTS,
  experimentTierBudgetLinesOf,
  experimentTierErrorsOf,
  experimentTierLinesOf,
  experimentTierReportOf,
  heldoutSeedBaseOf,
  heldoutSeedErrorsOf,
  parseExperimentTierFlag,
  type ExperimentTier,
  type ExperimentTierContext,
  type ExperimentTierCrossModelArm,
  type ExperimentTierReport,
  type ExperimentTierUnitFacts,
} from "../../src/runtime/plan-oneshot/experiment-tier.js"
import {
  RUN_REPORT_V2_COMPAT,
  RUN_REPORT_V2_FILE,
  RUN_REPORT_V2_SCHEMA,
  mergeRunReportUnitsOf,
  parseExperimentRunReportV2,
  renderRunReportMarkdownV2,
  runReportUnitOf,
  runReportWriteTargetOf,
  type ExperimentRunReportV2,
  type RunReportUnitV2,
  type UnitHeldoutInput,
} from "../../src/runtime/plan-oneshot/experiment-run-report.js"
import { chooseActiveCandidatePlanOf } from "../../src/runtime/plan-oneshot/opening-candidate-plan.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const GI = resolve(HERE, "..", "..")
const REPO = resolve(GI, "..", "..")
const DEFAULT_CONFIG = "output/route-opening-human-hypotheses-20261103/config.json"
const PHASE_RUNS_DIR = "phase-runs"
const PHASE_FREEZE_DIR = "phase-freeze"

interface UnitConfig {
  id: "A" | "B"
  section: "chooseActive"
  planFile: string
  planId: string
  deckCode: string
  opponent: { kind: "mirror" | "plan"; planFile: string; planId: string; deckCode: string; why: string }
  candidate: { section: "chooseActive"; defId: number }
  seedBase: number
  games: number
  prereg: string
}

/** P2-9 分层声明（可选；缺省 = 旧单阶段，不读这些键） */
interface TierConfig {
  /** T2/T3 的 held-out 对手集（恰好 3 对手、每对手 100 局、全新种子阶梯） */
  heldout?: {
    opponents: { id: string; planFile: string; planId: string; deckCode: string }[]
    gamesPerOpponent: number
    seedBase: number
  }
  /** T3 的跨模型臂（另一模型起草的候选计划；每个臂在 held-out 对手上复跑） */
  crossModel?: { model: string; planFile: string; planId: string; tokensPerArm: number }[]
}

interface ExperimentConfig {
  schema: string
  experimentId: string
  outputRoot: string
  gameVersion: string
  evidenceMode: string
  traceSignatures: "full" | "lean"
  concurrency: number
  alternateFirstPlayer: boolean
  alpha: number
  gamesPerArm: number
  /** 可选：本阶段声明的 LLM 会话数（确认期必须 0；缺省 0 = 本编排器不调用 LLM） */
  llmSessions?: number
  /** 可选：P2-9 成本分层声明（`--tier=T2|T3` 才读取；缺省 = 旧单阶段） */
  tiers?: TierConfig
  units: UnitConfig[]
  budget: Record<string, unknown>
  stopRule: string
  notes: string[]
}

interface CliArgs {
  stage: "freeze" | "verify" | "run"
  config: string
  unit: string | null
  dryRun: boolean
  /** 两阶段声明（缺省 = 旧单阶段；必须与预注册 phase 逐字相同） */
  phase: OpeningPhase | null
  /** P2-9 成本分层（缺省 null = 旧单阶段：不加分层校验、不写分层/报告产物） */
  tier: ExperimentTier | null
}

export function parseArgs(argv: readonly string[]): CliArgs {
  let stage: CliArgs["stage"] = "verify"
  let config = DEFAULT_CONFIG
  let unit: string | null = null
  let dryRun = false
  let phase: OpeningPhase | null = null
  let tier: ExperimentTier | null = null
  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true
    else if (arg.startsWith("--stage=")) {
      const v = arg.slice("--stage=".length)
      if (v !== "freeze" && v !== "verify" && v !== "run") throw new Error(`--stage 只接受 freeze|verify|run（得到 ${v}）`)
      stage = v
    } else if (arg.startsWith("--config=")) config = arg.slice("--config=".length)
    else if (arg.startsWith("--phase=")) phase = parseOpeningPhaseFlag(arg.slice("--phase=".length))
    else if (arg.startsWith("--tier=")) tier = parseExperimentTierFlag(arg.slice("--tier=".length))
    else if (arg.startsWith("--unit=")) unit = arg.slice("--unit=".length)
    else throw new Error(`未知参数：${arg}`)
  }
  return { stage, config, unit, dryRun, phase, tier }
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T
}

function rel(path: string): string {
  return path.startsWith(REPO) ? path.slice(REPO.length + 1).replace(/\\/g, "/") : path
}

function absOf(relPath: string): string {
  return resolve(GI, relPath)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function seedArrayOf(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null
  return value.filter((seed): seed is number => typeof seed === "number" && Number.isInteger(seed) && seed >= 0)
}

function loadConfig(path: string): ExperimentConfig {
  const config = readJson<ExperimentConfig>(path)
  if (config.schema !== "route-opening-human-hypotheses/1") throw new Error(`config.schema 不是 route-opening-human-hypotheses/1`)
  if (config.units.length !== 2) throw new Error(`本实验恰好 2 个单元（得到 ${config.units.length}）`)
  return config
}

/** 单字段候选身份：planId × section × defId（与冻结记录同一摘要定义） */
function singleFieldCandidateOf(planId: string, section: string, defId: number): OpeningPhaseFrozenCandidate {
  const base = { kind: "single-field" as const, planId, section, defId }
  return { ...base, identitySha256: openingPhaseCandidateIdentitySha256Of(base) }
}

/** 读取所有带阶段标签的产物事实（markers / run-state / unit.json / probe 报告） */
function phaseArtifactsOf(outRoot: string, config: ExperimentConfig): OpeningPhaseArtifact[] {
  const artifacts: OpeningPhaseArtifact[] = []
  const runsDir = join(outRoot, PHASE_RUNS_DIR)
  if (existsSync(runsDir)) {
    for (const name of readdirSync(runsDir).sort()) {
      if (!name.endsWith(".json")) continue
      const path = join(runsDir, name)
      const raw = readJson<Record<string, unknown>>(path)
      artifacts.push({
        source: rel(path),
        phase: typeof raw.phase === "string" ? raw.phase : null,
        unitId: typeof raw.unitId === "string" ? raw.unitId : undefined,
        kind: "marker",
        seeds: seedArrayOf(raw.seeds),
      })
    }
  }
  const statePath = join(outRoot, "run-state.json")
  if (existsSync(statePath)) {
    const state = readJson<Record<string, unknown>>(statePath)
    const statePhase = typeof state.phase === "string" ? state.phase : null
    artifacts.push({ source: rel(statePath), phase: statePhase, kind: "run-state", seeds: null })
    const units = isRecord(state.units) ? state.units : {}
    for (const [unitId, entryRaw] of Object.entries(units)) {
      if (!isRecord(entryRaw)) continue
      const phaseObj = isRecord(entryRaw.phase) ? entryRaw.phase : null
      artifacts.push({
        source: `${rel(statePath)}#units.${unitId}`,
        phase: phaseObj !== null && typeof phaseObj.phase === "string" ? phaseObj.phase : statePhase,
        unitId,
        kind: "run-state",
        seeds: seedArrayOf(entryRaw.seeds),
      })
    }
  }
  for (const unit of config.units) {
    for (const phaseDir of [null, "exploration", "confirmation"] as const) {
      const dir = unitPhaseDirOf(outRoot, unit.id, phaseDir)
      const unitPath = join(dir, "unit.json")
      if (existsSync(unitPath)) {
        const record = readJson<Record<string, unknown>>(unitPath)
        const phaseObj = isRecord(record.phase) ? record.phase : null
        artifacts.push({
          source: rel(unitPath),
          phase: phaseObj !== null && typeof phaseObj.phase === "string" ? phaseObj.phase : null,
          unitId: unit.id,
          kind: "unit",
          seeds: seedArrayOf(record.seeds),
        })
      }
      const evidenceDir = join(dir, "evidence", "attempt-1")
      if (existsSync(evidenceDir)) {
        artifacts.push({ source: rel(evidenceDir), phase: phaseDir, unitId: unit.id, kind: "evidence", seeds: null })
      }
      const probeRoot = join(dir, "opening-probe")
      if (!existsSync(probeRoot)) continue
      for (const attempt of readdirSync(probeRoot).sort()) {
        const reportPath = join(probeRoot, attempt, "opening-probe.json")
        if (!existsSync(reportPath)) continue
        const report = readJson<Record<string, unknown>>(reportPath)
        artifacts.push({
          source: rel(reportPath),
          phase: typeof report.phase === "string" ? report.phase : null,
          unitId: unit.id,
          kind: "probe",
          seeds: null,
        })
      }
    }
  }
  return artifacts
}

function phaseFreezeRecordPathOf(outRoot: string, unitId: string): string {
  return join(outRoot, PHASE_FREEZE_DIR, `${unitId}.json`)
}

interface LoadedFreezeRecord {
  record: OpeningPhaseFreezeRecord | null
  info: OpeningPhaseFreezeInfo | null
  errors: string[]
}

function readPhaseFreezeRecordOf(outRoot: string, unitId: string): LoadedFreezeRecord {
  const path = phaseFreezeRecordPathOf(outRoot, unitId)
  if (!existsSync(path)) {
    return { record: null, info: null, errors: [`冻结记录不存在：${rel(path)}（确认期必须先跑 --stage=freeze）`] }
  }
  const parsed = parseOpeningPhaseFreezeRecord(readJson<unknown>(path))
  if (parsed.record === null) {
    return { record: null, info: null, errors: parsed.errors.map((error) => `冻结记录不合法：${error}`) }
  }
  return {
    record: parsed.record,
    info: { file: rel(path), sha256: sha256OfFile(path), frozenAt: parsed.record.frozenAt },
    errors: [],
  }
}

/** 写冻结记录：一次写入，已存在则只允许**逐字段相同**的幂等重跑（frozenAt 除外） */
function writePhaseFreezeRecordOnce(outRoot: string, record: OpeningPhaseFreezeRecord): { written: boolean; path: string } {
  const path = phaseFreezeRecordPathOf(outRoot, record.unitId)
  if (existsSync(path)) {
    const parsed = parseOpeningPhaseFreezeRecord(readJson<unknown>(path))
    if (parsed.record === null) {
      throw new Error(`已存在的冻结记录不合法（拒绝覆盖）：${rel(path)}\n- ${parsed.errors.join("\n- ")}`)
    }
    const comparableOf = (r: OpeningPhaseFreezeRecord): string => stableJsonOf({ ...r, frozenAt: "" })
    if (comparableOf(parsed.record) !== comparableOf(record)) {
      throw new Error(
        `冻结记录已存在且与当前预注册/候选/探索种子不一致（拒绝覆盖）：${rel(path)}；`
        + "确认期不得回头改候选或补探索，必须新开阶段与预注册",
      )
    }
    return { written: false, path }
  }
  mkdirSync(dirname(path), { recursive: true })
  writeOpeningPhaseFreezeRecordAtomically(path, record)
  return { written: true, path }
}

/** 两阶段上下文（冻结值来自持久记录，当前值从配置/当前文件重算） */
function phaseContextOf(
  config: ExperimentConfig,
  unit: UnitConfig,
  prereg: OpeningProbePreregV1,
  phase: OpeningPhase | null,
  stage: "verify" | "run",
  freeze: OpeningPhaseFreezeInfo | null,
  frozenCandidateSha256: string | null,
  actualExplorationSeeds: readonly number[],
  allActualExplorationSeeds: readonly number[],
): OpeningPhaseContext {
  const current = singleFieldCandidateOf(unit.planId, unit.section, unit.candidate.defId)
  return {
    phase,
    stage,
    preregPhase: prereg.phase ?? null,
    seedBase: unit.seedBase,
    games: unit.games,
    explorationSeeds: prereg.explorationSeeds ?? [],
    actualExplorationSeeds,
    allActualExplorationSeeds,
    frozenCandidateSha256,
    currentCandidateSha256: current.identitySha256,
    llmSessions: config.llmSessions ?? 0,
    freezeRecord: freeze,
  }
}

/** 身份核对（只读；返回错误清单） */
function verify(
  config: ExperimentConfig,
  phase: OpeningPhase | null,
  tier: ExperimentTier | null,
  stage: "verify" | "run" = "verify",
): {
  errors: string[]
  warnings: string[]
  lines: string[]
  phaseReports: Record<string, OpeningPhaseReport>
  tierReport: ExperimentTierReport | null
} {
  const errors: string[] = []
  const warnings: string[] = []
  const lines: string[] = []
  const phaseReports: Record<string, OpeningPhaseReport> = {}
  let tierReport: ExperimentTierReport | null = null
  const outRoot = absOf(config.outputRoot)
  if (!existsSync(outRoot)) errors.push(`outputRoot 不存在：${rel(outRoot)}`)
  if (config.gamesPerArm !== 16) errors.push(`gamesPerArm 必须是 16（预注册；得到 ${config.gamesPerArm}）`)
  const artifacts = phaseArtifactsOf(outRoot, config)
  const actualExplorationAll = actualExplorationSeedsOf(artifacts)
  const unphasedErrors = phase === "confirmation" ? unphasedRunErrorsOf(artifacts) : []
  let plannedGames = 0
  for (const unit of config.units) {
    const planPath = absOf(unit.planFile)
    const oppPath = absOf(unit.opponent.planFile)
    const preregPath = join(outRoot, unit.prereg)
    for (const [label, path] of [["plan", planPath], ["opponent", oppPath], ["prereg", preregPath]] as const) {
      if (!existsSync(path)) errors.push(`${unit.id}: ${label} 文件不存在：${rel(path)}`)
    }
    if (errors.length > 0) continue
    const plan = readJson<Record<string, unknown>>(planPath)
    const opp = readJson<Record<string, unknown>>(oppPath)
    const computedPlanId = computePlanId(plan as never)
    const computedOppId = computePlanId(opp as never)
    // 冻结身份 = 计划文件自带的 planId（探针的 base.planId / prereg.planId 用的就是它）。
    // 内容重算值是**新鲜度读数**：B r0 的声明值是旧内容寻址实现的产物
    // （字节与历史归档副本一致，现算法重算为 1cf5ca81b290）⇒ 记录为已知异常，不改写旧计划。
    const declaredPlanId = typeof plan.planId === "string" ? plan.planId : null
    if (declaredPlanId !== unit.planId) {
      errors.push(`${unit.id}: 计划文件声明 planId=${String(declaredPlanId)} ≠ 配置 ${unit.planId}`)
    }
    if (computedPlanId !== unit.planId) {
      warnings.push(`${unit.id}: 声明 planId=${unit.planId}，当前算法内容重算=${computedPlanId}（已知父代内容寻址断点；不改写旧计划，候选臂 planId 仍用当前算法新鲜计算）`)
    }
    const declaredOppId = typeof opp.planId === "string" ? opp.planId : null
    if (declaredOppId !== unit.opponent.planId) {
      errors.push(`${unit.id}: 对手计划声明 planId=${String(declaredOppId)} ≠ 配置 ${unit.opponent.planId}`)
    }
    if (computedOppId !== unit.opponent.planId) {
      warnings.push(`${unit.id}: 对手声明 planId=${unit.opponent.planId}，当前算法重算=${computedOppId}（同一内容寻址断点）`)
    }
    const opening = (plan.opening ?? {}) as { chooseActive?: { characterDefId?: number }[] }
    const firstActive = opening.chooseActive?.[0]?.characterDefId ?? null
    if (firstActive === unit.candidate.defId) errors.push(`${unit.id}: 候选 ${unit.candidate.defId} 等于当前首发（no-op）`)
    if (firstActive === null) errors.push(`${unit.id}: 计划没有 opening.chooseActive 首发条目`)
    const ctx = (plan.context ?? {}) as { deckCode?: string; gameVersion?: string }
    if (ctx.deckCode !== unit.deckCode) errors.push(`${unit.id}: 计划 deckCode 与配置不一致`)
    if (ctx.gameVersion !== config.gameVersion) errors.push(`${unit.id}: 计划 gameVersion=${String(ctx.gameVersion)} ≠ 配置 ${config.gameVersion}`)
    if ((unit.opponent.kind === "mirror") !== (unit.planId === unit.opponent.planId)) {
      errors.push(`${unit.id}: opponent.kind=${unit.opponent.kind} 与 planId==opponentPlanId 不一致`)
    }
    // 预注册形态 + 与配置逐字段一致（跑任何一局之前冻结）
    const prereg = parseOpeningProbePrereg(readJson<unknown>(preregPath))
    if (prereg.prereg === null) {
      errors.push(`${unit.id}: 预注册不合法：${prereg.errors.join("; ")}`)
      continue
    }
    const p = prereg.prereg
    const actualExploration = actualExplorationSeedsOf(artifacts, unit.id)
    const mismatch: string[] = []
    if (p.experimentId !== config.experimentId) mismatch.push("experimentId")
    if (p.unitId !== unit.id) mismatch.push("unitId")
    if (p.section !== unit.section) mismatch.push("section")
    if (p.planId !== unit.planId) mismatch.push("planId")
    if (p.opponentPlanId !== unit.opponent.planId) mismatch.push("opponentPlanId")
    if (p.opponentKind !== unit.opponent.kind) mismatch.push("opponentKind")
    if (p.gameVersion !== config.gameVersion) mismatch.push("gameVersion")
    if (p.seedBase !== unit.seedBase) mismatch.push("seedBase")
    if (p.games !== unit.games || p.games !== config.gamesPerArm) mismatch.push("games")
    if (p.alpha !== config.alpha) mismatch.push("alpha")
    if (p.candidate.defId !== unit.candidate.defId) mismatch.push("candidate.defId")
    if (mismatch.length > 0) errors.push(`${unit.id}: 预注册与配置不一致：${mismatch.join(",")}`)
    // 确认期只读持久冻结记录；当前预注册/配置/候选/实际探索种子任一不符都报错。
    const freeze = phase === "confirmation" || p.phase === "confirmation"
      ? readPhaseFreezeRecordOf(outRoot, unit.id)
      : { record: null, info: null, errors: [] as string[] }
    for (const freezeError of freeze.errors) errors.push(`${unit.id}: ${freezeError}`)
    if (freeze.record !== null) {
      if (freeze.record.unitId !== unit.id) errors.push(`${unit.id}: 冻结记录 unitId=${freeze.record.unitId} 不符`)
      if (freeze.record.experimentId !== config.experimentId) {
        errors.push(`${unit.id}: 冻结记录 experimentId=${freeze.record.experimentId} ≠ 配置 ${config.experimentId}`)
      }
      const currentCandidate = singleFieldCandidateOf(unit.planId, unit.section, unit.candidate.defId)
      for (const mismatchError of openingPhaseFreezeMismatchErrorsOf(freeze.record, {
        preregSha256: sha256OfFile(preregPath),
        candidate: currentCandidate,
        explorationSeeds: actualExploration.seeds,
        explorationSeedsAll: actualExplorationAll.seeds,
      })) {
        errors.push(`${unit.id}: ${mismatchError}`)
      }
    }
    const phaseContext = phaseContextOf(
      config,
      unit,
      p,
      phase,
      "verify",
      freeze.info,
      freeze.record === null ? null : freeze.record.candidate.identitySha256,
      actualExploration.seeds,
      actualExplorationAll.seeds,
    )
    const phaseReport = openingPhaseReportOf(phaseContext)
    phaseReports[unit.id] = phaseReport
    for (const phaseError of openingPhaseErrorsOf(phaseContext)) errors.push(`${unit.id}: ${phaseError}`)
    if (phase !== null) {
      for (const phaseLine of openingPhaseLinesOf(phaseReport)) lines.push(`${unit.id}: ${phaseLine}`)
    }
    if (!Number.isInteger(unit.seedBase) || unit.seedBase < 970000 || unit.seedBase >= 980000 || unit.seedBase % 100 !== 0) {
      errors.push(`${unit.id}: seedBase=${unit.seedBase} 不在新阶梯 970000/970100 内`)
    }
    if (unit.games !== 16) errors.push(`${unit.id}: 单元局数必须是 16（得到 ${unit.games}）`)
    plannedGames += unit.games * 2
    lines.push(
      `${unit.id}: base ${unit.planId} (${rel(planPath)}) · opponent ${unit.opponent.planId} (${unit.opponent.kind})`
      + ` · candidate chooseActive ${firstActive}->${unit.candidate.defId} · seeds ${unit.seedBase}..${unit.seedBase + unit.games - 1}`
      + ` · prereg sha256=${sha256OfFile(preregPath).slice(0, 16)}… · primary ${p.primary.endpoint} (${p.primary.preferred})`,
    )
  }
  for (const unphasedError of unphasedErrors) errors.push(`确认期拒绝未标 phase 的旧运行：${unphasedError}`)
  if (plannedGames !== 64) errors.push(`计划对局数 ${plannedGames} ≠ 64（16 evidence + 16 candidate arm 每单元）`)
  lines.push(`planned games = ${plannedGames} (evidence 32 + candidate arms 32; baseline reuses evidence) · hard cap 664 incl. potential held-outs`)
  const budget = config.budget as { probeGames?: number; newGamesHardCap?: number }
  if (budget.probeGames !== 64) errors.push(`config.budget.probeGames=${String(budget.probeGames)} ≠ 64`)
  if (budget.newGamesHardCap !== 664) errors.push(`config.budget.newGamesHardCap=${String(budget.newGamesHardCap)} ≠ 664`)
  if (config.llmSessions !== undefined && (!Number.isInteger(config.llmSessions) || config.llmSessions < 0)) {
    errors.push(`config.llmSessions=${String(config.llmSessions)} 必须是非负整数`)
  }
  // P2-9：分层预算、前置闸与声明校验（缺省 --tier = 旧单阶段，全部跳过）
  if (tier !== null) {
    for (const line of experimentTierBudgetLinesOf(tierCostInputOf(config))) lines.push(line)
    const { context } = tierContextOf(config, phase, tier, stage, errors.length === 0)
    tierReport = experimentTierReportOf(context, { games: 0 })
    for (const line of experimentTierLinesOf(tierReport)) lines.push(`[tier] ${line}`)
    if (errors.length === 0) {
      for (const tierError of experimentTierErrorsOf(context)) errors.push(tierError)
      for (const declarationError of tierDeclarationErrorsOf(config, phase, tier, artifacts)) errors.push(declarationError)
    }
  }
  return { errors, warnings, lines, phaseReports, tierReport }
}

/**
 * 冻结阶段：确认期开跑前把预注册完整字节、候选身份与既有探索实际种子写成不可覆盖的记录。
 *
 * 顺序纪律（不依赖 `--phase`）：已存在任何确认运行产物（`phase-runs`/`run-state`/`unit.json`/
 * probe 报告里 phase=confirmation）或已存在冻结记录，一律拒绝；因此记录只可能早于确认运行。
 */
function freezeStage(config: ExperimentConfig, onlyUnit: string | null, phase: OpeningPhase | null): void {
  const outRoot = absOf(config.outputRoot)
  if (!existsSync(outRoot)) throw new Error(`outputRoot 不存在：${rel(outRoot)}`)
  const artifacts = phaseArtifactsOf(outRoot, config)
  const started = confirmationPhaseArtifactsOf(artifacts)
  const globalOrderErrors = openingPhaseFreezeOrderErrorsOf({ startedArtifacts: started })
  if (globalOrderErrors.length > 0) throw new Error(globalOrderErrors.join("\n"))
  const actualExplorationAll = actualExplorationSeedsOf(artifacts)
  const unphasedErrors = unphasedRunErrorsOf(artifacts)
  if (unphasedErrors.length > 0) throw new Error(unphasedErrors.join("\n"))
  const preregRoot = join(outRoot, "prereg")
  const configuredPreregPaths = new Set(config.units.map((unit) => resolve(join(outRoot, unit.prereg))))
  const preregEntries: { source: string; phase: string | null; configured: boolean }[] = []
  if (existsSync(preregRoot)) {
    for (const name of readdirSync(preregRoot).sort()) {
      if (!name.endsWith(".json")) continue
      const path = join(preregRoot, name)
      const parsed = parseOpeningProbePrereg(readJson<unknown>(path))
      preregEntries.push({ source: rel(path), phase: parsed.prereg?.phase ?? null, configured: configuredPreregPaths.has(resolve(path)) })
    }
  }
  const extraPreregErrors = extraConfirmationPreregErrorsOf(preregEntries)
  if (extraPreregErrors.length > 0) throw new Error(extraPreregErrors.join("\n"))
  const units = config.units.filter((unit) => onlyUnit === null || unit.id === onlyUnit)
  if (units.length === 0) throw new Error(`--unit=${String(onlyUnit)} 不匹配任何单元`)
  for (const unit of units) {
    const unitOrderErrors = openingPhaseFreezeOrderErrorsOf({
      freezeRecordExists: existsSync(phaseFreezeRecordPathOf(outRoot, unit.id)),
    })
    if (unitOrderErrors.length > 0) throw new Error(`${unit.id}: ${unitOrderErrors.join("\n")}`)
    const preregPath = join(outRoot, unit.prereg)
    if (!existsSync(preregPath)) throw new Error(`${unit.id}: 预注册不存在：${rel(preregPath)}`)
    const parsed = parseOpeningProbePrereg(readJson<unknown>(preregPath))
    if (parsed.prereg === null) throw new Error(`${unit.id}: 预注册不合法：${parsed.errors.join("; ")}`)
    const p = parsed.prereg
    if (p.phase !== "confirmation") {
      throw new Error(
        `${unit.id}: 冻结记录只用于确认期（预注册 phase=${String(p.phase)}）；`
        + "先把预注册改成 phase=confirmation，再冻结",
      )
    }
    if (phase !== null && phase !== "confirmation") {
      throw new Error(`${unit.id}: --phase=${phase} 与冻结记录用途不符（freeze 只用于 confirmation）`)
    }
    const mismatch: string[] = []
    if (p.experimentId !== config.experimentId) mismatch.push("experimentId")
    if (p.unitId !== unit.id) mismatch.push("unitId")
    if (p.section !== unit.section) mismatch.push("section")
    if (p.planId !== unit.planId) mismatch.push("planId")
    if (p.opponentPlanId !== unit.opponent.planId) mismatch.push("opponentPlanId")
    if (p.opponentKind !== unit.opponent.kind) mismatch.push("opponentKind")
    if (p.gameVersion !== config.gameVersion) mismatch.push("gameVersion")
    if (p.seedBase !== unit.seedBase) mismatch.push("seedBase")
    if (p.games !== unit.games) mismatch.push("games")
    if (p.alpha !== config.alpha) mismatch.push("alpha")
    if (p.candidate.defId !== unit.candidate.defId) mismatch.push("candidate.defId")
    if (mismatch.length > 0) {
      throw new Error(`${unit.id}: 预注册与配置不一致，拒绝冻结：${mismatch.join(",")}`)
    }
    const actualExploration = actualExplorationSeedsOf(artifacts, unit.id)
    const declarationErrors = explorationSeedDeclarationErrorsOf(p.explorationSeeds ?? [], actualExploration.seeds)
    if (declarationErrors.length > 0) {
      throw new Error(`${unit.id}: 探索种子声明与实际产物不一致，拒绝冻结：\n- ${declarationErrors.join("\n- ")}`)
    }
    const confirmationSeeds = seedLadderOf(unit.seedBase, unit.games)
    const overlapWithActual = seedOverlapOf(actualExplorationAll.seeds, confirmationSeeds)
    if (overlapWithActual.length > 0) {
      throw new Error(
        `${unit.id}: 确认种子与既有探索实际种子重叠（${overlapWithActual.slice(0, 8).join(",")}），拒绝冻结；`
        + "确认期必须用全新种子阶梯",
      )
    }
    const record = openingPhaseFreezeRecordOf({
      experimentId: config.experimentId,
      unitId: unit.id,
      preregFile: rel(preregPath),
      preregSha256: sha256OfFile(preregPath),
      explorationSeeds: actualExploration.seeds,
      explorationSeedsAll: actualExplorationAll.seeds,
      explorationSources: actualExploration.sources,
      candidate: { kind: "single-field", planId: p.planId, section: p.section, defId: p.candidate.defId },
    })
    const result = writePhaseFreezeRecordOnce(outRoot, record)
    console.log(
      `${unit.id}: ${result.written ? "冻结记录已写" : "冻结记录已存在且逐字段相同（保持原记录）"} ${rel(result.path)}`
      + ` · frozenAt=${record.frozenAt} · prereg sha256=${record.preregSha256.slice(0, 16)}…`
      + ` · candidate ${record.candidate.identitySha256.slice(0, 16)}… · exploration seeds ${record.explorationSeeds.length} 个`,
    )
  }
}

/** 阶段作用域目录：缺省（单阶段）保持旧路径；两阶段各 attempt 分离，避免确认复用探索产物 */
function unitPhaseDirOf(outRoot: string, unitId: string, phase: OpeningPhase | null): string {
  return phase === null ? join(outRoot, "units", unitId) : join(outRoot, "units", unitId, phase)
}
function evidenceDirOf(outRoot: string, unitId: string, phase: OpeningPhase | null): string {
  return join(unitPhaseDirOf(outRoot, unitId, phase), "evidence", "attempt-1")
}
function probeDirOf(outRoot: string, unitId: string, phase: OpeningPhase | null): string {
  return join(unitPhaseDirOf(outRoot, unitId, phase), "opening-probe", "attempt-1")
}

function evidenceConfigOf(
  config: ExperimentConfig,
  unit: UnitConfig,
  phase: OpeningPhase | null,
): Record<string, unknown> {
  const outRoot = absOf(config.outputRoot)
  return {
    planFile: absOf(unit.planFile).replace(/\\/g, "/"),
    opponent: { type: "plan", planFile: absOf(unit.opponent.planFile).replace(/\\/g, "/") },
    opponentDeckCode: unit.opponent.deckCode,
    games: unit.games,
    seedBase: unit.seedBase,
    alternateFirstPlayer: config.alternateFirstPlayer,
    concurrency: config.concurrency,
    outDir: evidenceDirOf(outRoot, unit.id, phase).replace(/\\/g, "/"),
    gameVersion: config.gameVersion,
    traceSignatures: config.traceSignatures,
  }
}

function probeArgvOf(config: ExperimentConfig, unit: UnitConfig, phase: OpeningPhase | null): string[] {
  const outRoot = absOf(config.outputRoot)
  return [
    "--run-dir", evidenceDirOf(outRoot, unit.id, phase),
    "--out", probeDirOf(outRoot, unit.id, phase),
    "--plan", absOf(unit.planFile),
    "--side", "0",
    "--sections", unit.section,
    "--games", String(unit.games),
    "--max-candidates", "1",
    "--seed-base", String(unit.seedBase),
    "--trace-signatures", config.traceSignatures,
    "--concurrency", String(config.concurrency),
    "--alpha", String(config.alpha),
    "--reuse-baseline",
    "--prereg", join(outRoot, unit.prereg),
    "--candidate", `chooseActive:${unit.candidate.defId}`,
  ]
}

// ── P2-9 分层：事实读取 / 声明校验 / T2 held-out / T3 跨模型 ──────────

/** 一组 probe 候选读数（与 runStage 的 gate 判定同源） */
interface ProbeReading {
  path: string
  report: Record<string, unknown>
  candidate: Record<string, unknown> | null
  verdict: string | null
  flip: Record<string, unknown> | null
  favourable: boolean | null
  gatePassed: boolean
  pairedGames: number
}

function probeReadingOfPath(path: string): ProbeReading | null {
  if (!existsSync(path)) return null
  const report = readJson<Record<string, unknown>>(path)
  const candidates = Array.isArray(report.candidates) ? (report.candidates as Record<string, unknown>[]) : []
  const candidate = candidates[0] ?? null
  const verdict = candidate === null ? null : String(candidate.verdict)
  const flip = candidate !== null && isRecord(candidate.flipGate) ? candidate.flipGate : null
  const favourableRaw = candidate === null ? null : candidate.favourableToCandidate
  const favourable = typeof favourableRaw === "boolean" ? favourableRaw : null
  const gatePassed = flip !== null && flip.passed === true
    && (verdict === "mechanism-shift" || verdict === "mechanism-flag")
    && favourable === true
  const primary = candidate !== null && isRecord(candidate.primary) ? candidate.primary : null
  const pairedGames = primary !== null && typeof primary.n === "number"
    ? primary.n
    : (flip !== null && typeof flip.total === "number" ? flip.total : 0)
  return { path, report, candidate, verdict, flip, favourable, gatePassed, pairedGames }
}

/** 依次尝试 phase 目录与旧单阶段目录（T2/T3 允许跨阶段读 T1 产物） */
function probeReadingForLayerOf(outRoot: string, unit: UnitConfig, phase: OpeningPhase | null): ProbeReading | null {
  const paths = [
    ...(phase === null ? [] : [join(probeDirOf(outRoot, unit.id, phase), "opening-probe.json")]),
    join(probeDirOf(outRoot, unit.id, null), "opening-probe.json"),
  ]
  for (const path of paths) {
    const reading = probeReadingOfPath(path)
    if (reading !== null) return reading
  }
  return null
}

function evidenceSummaryForLayerOf(outRoot: string, unit: UnitConfig, phase: OpeningPhase | null): Record<string, unknown> | null {
  const paths = [
    ...(phase === null ? [] : [join(evidenceDirOf(outRoot, unit.id, phase), "summary.json")]),
    join(evidenceDirOf(outRoot, unit.id, null), "summary.json"),
  ]
  for (const path of paths) {
    if (existsSync(path)) return readJson<Record<string, unknown>>(path)
  }
  return null
}

/** T2 held-out 记录（`units/<U>[/<phase>]/heldout.json`） */
interface HeldoutOpponentRecord {
  id: string
  planId: string
  planFile: string
  runDir: string
  seedBase: number
  games: number
  wins: number
  losses: number
  draws: number
}

interface HeldoutRecord {
  schema: "opening-heldout/1"
  unitId: string
  tier: "T2"
  candidatePlanFile: string
  candidatePlanId: string
  candidatePlanSha256: string
  gamesPerOpponent: number
  seedBase: number
  opponents: HeldoutOpponentRecord[]
  totals: { games: number; wins: number; losses: number; draws: number }
  tokens: { measured: 0; declared: 0 }
  generatedAt: string
}

/** T3 跨模型记录（`units/<U>[/<phase>]/cross-model.json`） */
interface CrossModelArmRecord {
  model: string
  planId: string
  planFile: string
  tokensPerArm: number
  opponents: HeldoutOpponentRecord[]
  totals: { games: number; wins: number; losses: number; draws: number }
}

interface CrossModelRecord {
  schema: "opening-cross-model/1"
  unitId: string
  tier: "T3"
  /** 跨对手读数 = T2 逐对手结果（不合并成单一口径；0 新对局） */
  crossOpponent: { source: string; opponents: HeldoutOpponentRecord[]; totals: HeldoutRecord["totals"] } | null
  reproduction: { singleModelPositiveReproduced: boolean | null; detail: string }
  arms: CrossModelArmRecord[]
  tokens: { measured: 0; declared: number }
  generatedAt: string
}

function heldoutRecordPathOf(outRoot: string, unit: UnitConfig, phase: OpeningPhase | null): string {
  return join(unitPhaseDirOf(outRoot, unit.id, phase), "heldout.json")
}

function crossModelRecordPathOf(outRoot: string, unit: UnitConfig, phase: OpeningPhase | null): string {
  return join(unitPhaseDirOf(outRoot, unit.id, phase), "cross-model.json")
}

function readHeldoutRecordForLayerOf(outRoot: string, unit: UnitConfig, phase: OpeningPhase | null): HeldoutRecord | null {
  const paths = [
    ...(phase === null ? [] : [heldoutRecordPathOf(outRoot, unit, phase)]),
    heldoutRecordPathOf(outRoot, unit, null),
  ]
  for (const path of paths) {
    if (!existsSync(path)) continue
    const record = readJson<Record<string, unknown>>(path)
    if (record.schema !== "opening-heldout/1") continue
    return record as unknown as HeldoutRecord
  }
  return null
}

/** 确认期 probe（单模型正向改写"已复现"的判据） */
function confirmationReadingOf(outRoot: string, unit: UnitConfig): ProbeReading | null {
  return probeReadingOfPath(join(probeDirOf(outRoot, unit.id, "confirmation"), "opening-probe.json"))
}

/** 单 unit 的分层事实（T1 正向+样本 / 候选冻结 / T2 逐对手 / 单模型复现+样本） */
function unitTierFactsOf(
  config: ExperimentConfig,
  unit: UnitConfig,
  phase: OpeningPhase | null,
): ExperimentTierUnitFacts {
  const outRoot = absOf(config.outputRoot)
  const reading = probeReadingForLayerOf(outRoot, unit, phase)
  const t1Games = reading?.pairedGames ?? 0
  const t1Detail = reading === null
    ? `没有 probe 报告（T1 未运行）；试过 ${rel(probeDirOf(outRoot, unit.id, phase))} 与单阶段目录`
    : `verdict=${String(reading.verdict)} flip=${String(reading.flip?.flipped)}/${String(reading.flip?.total)} `
      + `favourable=${String(reading.favourable)} gate=${reading.gatePassed} · ${t1Games} 配对`
      + `（${rel(reading.path)}）`
  const freeze = readPhaseFreezeRecordOf(outRoot, unit.id)
  // 候选身份必须与**当前**候选逐字一致：只存在一份"别的候选"的冻结记录不算冻结
  const currentCandidate = singleFieldCandidateOf(unit.planId, unit.section, unit.candidate.defId)
  const freezeMatchesCurrent = freeze.record !== null
    && freeze.record.candidate.identitySha256 === currentCandidate.identitySha256
  const candidateFrozen = freezeMatchesCurrent
  const candidateDetail = freeze.record === null
    ? freeze.errors.join("; ")
    : freezeMatchesCurrent
      ? `phase-freeze/${unit.id}.json sha256 ${freeze.record.candidate.identitySha256.slice(0, 16)}… frozenAt ${freeze.record.frozenAt}`
      : `冻结记录候选 ${freeze.record.candidate.identitySha256.slice(0, 16)}… ≠ 当前候选 ${currentCandidate.identitySha256.slice(0, 16)}…（冻结后被改过）`
  const heldout = readHeldoutRecordForLayerOf(outRoot, unit, phase)
  const t2Games = heldout === null ? 0 : heldout.totals.games
  const t2Opponents = heldout === null ? [] : heldout.opponents.map((opponent) => ({ id: opponent.id, games: opponent.games }))
  const t2Detail = heldout === null
    ? "没有 heldout.json（T2 未运行）"
    : `逐对手 ${t2Opponents.map((opponent) => `${opponent.id} ${opponent.games}`).join(", ")}（合计 ${heldout.totals.games} 局；`
      + `${rel(heldoutRecordPathOf(outRoot, unit, phase))}）`
  const confirmation = confirmationReadingOf(outRoot, unit)
  const reproductionGames = confirmation?.pairedGames ?? 0
  const singleModelPositiveReproduced = confirmation === null ? null : confirmation.gatePassed
  const reproductionDetail = confirmation === null
    ? "没有确认期 probe 报告（未复现）"
    : `确认期 T1 gate=${confirmation.gatePassed} · ${reproductionGames} 配对`
      + `（verdict=${String(confirmation.verdict)}，${rel(confirmation.path)}）`
  return {
    unitId: unit.id,
    t1Positive: reading === null ? null : reading.gatePassed,
    t1Games,
    t1Detail,
    candidateFrozen,
    candidateDetail,
    t2Games,
    t2Opponents,
    t2Detail,
    singleModelPositiveReproduced,
    reproductionGames,
    reproductionDetail,
  }
}

function crossModelArmsOf(config: ExperimentConfig): ExperimentTierCrossModelArm[] | null {
  return config.tiers?.crossModel === undefined
    ? null
    : config.tiers.crossModel.map((arm) => ({ ...arm }))
}

function tierCostInputOf(config: ExperimentConfig): {
  unitCount: number
  gamesPerArm: number
  crossModelArms: ExperimentTierCrossModelArm[] | null
} {
  return { unitCount: config.units.length, gamesPerArm: config.gamesPerArm, crossModelArms: crossModelArmsOf(config) }
}

function tierContextOf(
  config: ExperimentConfig,
  phase: OpeningPhase | null,
  tier: ExperimentTier,
  stage: "verify" | "run",
  staticVerified: boolean,
): { context: ExperimentTierContext; facts: ExperimentTierUnitFacts[] } {
  const heldout = config.tiers?.heldout
  const facts = config.units.map((unit) => unitTierFactsOf(config, unit, phase))
  return {
    context: {
      tier,
      stage,
      staticVerified,
      gamesPerArm: config.gamesPerArm,
      t2: {
        declared: heldout !== undefined,
        opponents: heldout?.opponents.length ?? 0,
        gamesPerOpponent: heldout?.gamesPerOpponent ?? 0,
      },
      crossModelArms: crossModelArmsOf(config),
      facts,
    },
    facts,
  }
}

/** T2/T3 的配置声明校验（对手集、跨模型臂、种子重叠） */
function tierDeclarationErrorsOf(
  config: ExperimentConfig,
  phase: OpeningPhase | null,
  tier: ExperimentTier,
  artifacts: readonly OpeningPhaseArtifact[],
): string[] {
  const errors: string[] = []
  if (tier !== "T2" && tier !== "T3") return errors
  const heldout = config.tiers?.heldout
  if (heldout === undefined) {
    return [`${tier} 需要配置声明 tiers.heldout（${EXPERIMENT_T2_OPPONENTS} 个对手 × ${EXPERIMENT_T2_GAMES_PER_OPPONENT} 局 + 新种子阶梯）`]
  }
  if (heldout.opponents.length !== EXPERIMENT_T2_OPPONENTS) {
    errors.push(`tiers.heldout.opponents 必须是 ${EXPERIMENT_T2_OPPONENTS} 个（得到 ${heldout.opponents.length}）`)
  }
  for (const opponent of heldout.opponents) {
    if (typeof opponent.id !== "string" || opponent.id === "") errors.push("tiers.heldout.opponents[].id 不能为空")
    if (typeof opponent.deckCode !== "string" || opponent.deckCode === "") {
      errors.push(`tiers.heldout.opponents[${opponent.id}].deckCode 不能为空`)
    }
    const planPath = absOf(opponent.planFile)
    if (!existsSync(planPath)) {
      errors.push(`held-out 对手 ${opponent.id}: 计划文件不存在：${rel(planPath)}`)
      continue
    }
    const plan = readJson<Record<string, unknown>>(planPath)
    const declared = typeof plan.planId === "string" ? plan.planId : null
    if (declared !== opponent.planId) {
      errors.push(`held-out 对手 ${opponent.id}: 声明 planId=${opponent.planId} ≠ 文件 ${String(declared)}`)
    }
  }
  const usedSeeds = [
    ...config.units.flatMap((unit) => seedLadderOf(unit.seedBase, unit.games)),
    ...actualExplorationSeedsOf(artifacts).seeds,
  ]
  errors.push(...heldoutSeedErrorsOf({
    seedBase: heldout.seedBase,
    opponents: heldout.opponents.length,
    gamesPerOpponent: heldout.gamesPerOpponent,
    usedSeeds,
    usedLabel: "T1 阶梯 / 探索期实际种子",
  }))
  if (tier === "T3") {
    const arms = config.tiers?.crossModel ?? []
    if (arms.length === 0) errors.push("T3 需要配置声明 tiers.crossModel（≥1 个另一模型起草的候选计划）")
    for (const arm of arms) {
      if (typeof arm.model !== "string" || arm.model === "") errors.push("tiers.crossModel[].model 不能为空")
      if (!(typeof arm.tokensPerArm === "number" && Number.isFinite(arm.tokensPerArm) && arm.tokensPerArm >= 0)) {
        errors.push(`跨模型臂 ${String(arm.model)}: tokensPerArm 必须是声明的非负整数`)
      }
      const planPath = absOf(arm.planFile)
      if (!existsSync(planPath)) {
        errors.push(`跨模型臂 ${arm.model}: 计划文件不存在：${rel(planPath)}`)
        continue
      }
      const plan = readJson<Record<string, unknown>>(planPath)
      if (plan.planId !== arm.planId) {
        errors.push(`跨模型臂 ${arm.model}: 声明 planId=${arm.planId} ≠ 文件 ${String(plan.planId)}`)
      }
    }
  }
  return errors
}

/** 单字段候选 → 完整计划（T2 held-out 跑的就是 T1 测的同一个候选对象） */
function ensureHeldoutCandidatePlanOf(
  config: ExperimentConfig,
  unit: UnitConfig,
  phase: OpeningPhase | null,
): { file: string; planId: string; sha256: string } {
  const outRoot = absOf(config.outputRoot)
  const basePlan = readJson<Record<string, unknown>>(absOf(unit.planFile))
  const materialized = chooseActiveCandidatePlanOf(basePlan, unit.candidate.defId)
  if (materialized === null) throw new Error(`${unit.id}: 物化候选计划失败（plan.opening.chooseActive 缺失或为空）`)
  const opening = materialized.plan.opening as { chooseActive?: { characterDefId?: number }[] }
  const first = opening.chooseActive?.[0]?.characterDefId ?? null
  if (first !== unit.candidate.defId) {
    throw new Error(`${unit.id}: 物化候选首发 ${String(first)} ≠ 预注册候选 ${unit.candidate.defId}`)
  }
  const dir = join(unitPhaseDirOf(outRoot, unit.id, phase), "heldout")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "candidate.json")
  const bytes = `${JSON.stringify(materialized.plan, null, 2)}\n`
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8")
    if (existing !== bytes) {
      throw new Error(`${unit.id}: 已物化过不同的候选计划（拒绝覆盖）：${rel(file)}；改候选必须新开阶段`)
    }
  } else {
    writeFileSync(file, bytes, "utf-8")
  }
  return { file, planId: materialized.planId, sha256: sha256OfFile(file) }
}

interface HeldoutBatch {
  opponent: { id: string; planFile: string; planId: string; deckCode: string }
  outDir: string
  seedBase: number
  config: Record<string, unknown>
}

function heldoutBatchesOf(
  config: ExperimentConfig,
  unit: UnitConfig,
  phase: OpeningPhase | null,
  candidatePlanFile: string,
): HeldoutBatch[] {
  const heldout = config.tiers?.heldout
  if (heldout === undefined) throw new Error(`${unit.id}: T2 需要配置声明 tiers.heldout`)
  const outRoot = absOf(config.outputRoot)
  return heldout.opponents.map((opponent, index) => {
    const seedBase = heldoutSeedBaseOf(heldout.seedBase, index)
    const outDir = join(unitPhaseDirOf(outRoot, unit.id, phase), "heldout", opponent.id)
    return {
      opponent,
      outDir,
      seedBase,
      config: {
        planFile: candidatePlanFile.replace(/\\/g, "/"),
        opponent: { type: "plan", planFile: absOf(opponent.planFile).replace(/\\/g, "/") },
        opponentDeckCode: opponent.deckCode,
        games: heldout.gamesPerOpponent,
        seedBase,
        alternateFirstPlayer: config.alternateFirstPlayer,
        concurrency: config.concurrency,
        outDir: outDir.replace(/\\/g, "/"),
        gameVersion: config.gameVersion,
        traceSignatures: config.traceSignatures,
      },
    }
  })
}

function readBatchSummaryOf(dir: string): Record<string, unknown> {
  const path = join(dir, "summary.json")
  if (!existsSync(path)) throw new Error(`batch 缺 summary.json：${rel(path)}`)
  return readJson<Record<string, unknown>>(path)
}

function numberFieldOf(summary: Record<string, unknown>, key: string): number {
  const value = summary[key]
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`summary.${key} 不是数值（得到 ${String(value)}）`)
  }
  return value
}

function opponentRecordOf(
  batch: HeldoutBatch,
  summary: Record<string, unknown>,
  expectedGames: number,
): HeldoutOpponentRecord {
  const games = numberFieldOf(summary, "games")
  if (games !== expectedGames) {
    throw new Error(`held-out 对手 ${batch.opponent.id}: summary.games=${games} ≠ 声明 ${expectedGames}`)
  }
  return {
    id: batch.opponent.id,
    planId: batch.opponent.planId,
    planFile: batch.opponent.planFile,
    runDir: rel(batch.outDir),
    seedBase: batch.seedBase,
    games,
    wins: numberFieldOf(summary, "wins"),
    losses: numberFieldOf(summary, "losses"),
    draws: numberFieldOf(summary, "draws"),
  }
}

function totalsOf(opponents: readonly HeldoutOpponentRecord[]): HeldoutRecord["totals"] {
  return opponents.reduce(
    (totals, opponent) => ({
      games: totals.games + opponent.games,
      wins: totals.wins + opponent.wins,
      losses: totals.losses + opponent.losses,
      draws: totals.draws + opponent.draws,
    }),
    { games: 0, wins: 0, losses: 0, draws: 0 },
  )
}

/** T2：三对手 × 100 局 held-out（零 LLM；已存在的 batch 不重跑） */
function runHeldoutStage(
  config: ExperimentConfig,
  unit: UnitConfig,
  phase: OpeningPhase | null,
): HeldoutRecord {
  const heldout = config.tiers?.heldout
  if (heldout === undefined) throw new Error(`${unit.id}: T2 需要配置声明 tiers.heldout`)
  const outRoot = absOf(config.outputRoot)
  const dir = join(unitPhaseDirOf(outRoot, unit.id, phase), "heldout")
  const candidate = ensureHeldoutCandidatePlanOf(config, unit, phase)
  const batches = heldoutBatchesOf(config, unit, phase, candidate.file)
  const opponents: HeldoutOpponentRecord[] = []
  for (const batch of batches) {
    const summaryPath = join(batch.outDir, "summary.json")
    if (!existsSync(summaryPath)) {
      mkdirSync(dir, { recursive: true })
      const configPath = join(dir, `${batch.opponent.id}.config.json`)
      writeFileSync(configPath, `${JSON.stringify(batch.config, null, 2)}\n`, "utf-8")
      console.log(`[${unit.id}] T2 held-out vs ${batch.opponent.id}: ${heldout.gamesPerOpponent} games, seedBase=${batch.seedBase}`)
      runPnpm(
        `pnpm run plan:batch -- ${JSON.stringify(configPath)}`,
        join(outRoot, "logs", `${unit.id}${phase === null ? "" : `.${phase}`}.heldout.${batch.opponent.id}.log`),
      )
    } else {
      console.log(`[${unit.id}] T2 held-out vs ${batch.opponent.id} 已存在，跳过重跑（不覆盖）`)
    }
    opponents.push(opponentRecordOf(batch, readBatchSummaryOf(batch.outDir), heldout.gamesPerOpponent))
  }
  const record: HeldoutRecord = {
    schema: "opening-heldout/1",
    unitId: unit.id,
    tier: "T2",
    candidatePlanFile: rel(candidate.file),
    candidatePlanId: candidate.planId,
    candidatePlanSha256: candidate.sha256,
    gamesPerOpponent: heldout.gamesPerOpponent,
    seedBase: heldout.seedBase,
    opponents,
    totals: totalsOf(opponents),
    tokens: { measured: 0, declared: 0 },
    generatedAt: new Date().toISOString(),
  }
  writeFileSync(heldoutRecordPathOf(outRoot, unit, phase), `${JSON.stringify(record, null, 2)}\n`, "utf-8")
  console.log(
    `[${unit.id}] T2 完成：${record.totals.games} 局（${opponents.map((opponent) => `${opponent.id} ${opponent.wins}/${opponent.games}`).join(", ")}）`
    + ` · candidate ${candidate.planId}`,
  )
  return record
}

/**
 * T3：跨对手读数（T2 逐对手，0 新对局）+ 跨模型臂（每个臂在 T2 的同一批 held-out 种子上复跑）。
 * 跨模型臂的前置（单模型正向改写已复现）由分层闸在跑任何一局之前判定。
 */
function runCrossModelStage(
  config: ExperimentConfig,
  unit: UnitConfig,
  phase: OpeningPhase | null,
): CrossModelRecord {
  const outRoot = absOf(config.outputRoot)
  const heldout = config.tiers?.heldout
  const arms = config.tiers?.crossModel ?? []
  if (heldout === undefined) throw new Error(`${unit.id}: T3 需要配置声明 tiers.heldout`)
  if (arms.length === 0) throw new Error(`${unit.id}: T3 需要配置声明 tiers.crossModel`)
  const heldoutRecord = readHeldoutRecordForLayerOf(outRoot, unit, phase)
  if (heldoutRecord === null) throw new Error(`${unit.id}: T3 需要先完成 T2 held-out（缺 heldout.json）`)
  const confirmation = confirmationReadingOf(outRoot, unit)
  const armRecords: CrossModelArmRecord[] = []
  for (const arm of arms) {
    const planPath = absOf(arm.planFile)
    const plan = readJson<Record<string, unknown>>(planPath)
    if (plan.planId !== arm.planId) {
      throw new Error(`${unit.id}: 跨模型臂 ${arm.model} 计划 planId=${String(plan.planId)} ≠ 声明 ${arm.planId}`)
    }
    const opponents: HeldoutOpponentRecord[] = []
    for (let index = 0; index < heldout.opponents.length; index++) {
      const opponent = heldout.opponents[index]!
      const seedBase = heldoutSeedBaseOf(heldout.seedBase, index)
      const outDir = join(unitPhaseDirOf(outRoot, unit.id, phase), "cross-model", arm.model, opponent.id)
      if (!existsSync(join(outDir, "summary.json"))) {
        mkdirSync(outDir, { recursive: true })
        const configPath = join(unitPhaseDirOf(outRoot, unit.id, phase), "cross-model", `${arm.model}.${opponent.id}.config.json`)
        mkdirSync(dirname(configPath), { recursive: true })
        writeFileSync(configPath, `${JSON.stringify({
          planFile: planPath.replace(/\\/g, "/"),
          opponent: { type: "plan", planFile: absOf(opponent.planFile).replace(/\\/g, "/") },
          opponentDeckCode: opponent.deckCode,
          games: heldout.gamesPerOpponent,
          seedBase,
          alternateFirstPlayer: config.alternateFirstPlayer,
          concurrency: config.concurrency,
          outDir: outDir.replace(/\\/g, "/"),
          gameVersion: config.gameVersion,
          traceSignatures: config.traceSignatures,
        }, null, 2)}\n`, "utf-8")
        console.log(`[${unit.id}] T3 跨模型臂 ${arm.model} vs ${opponent.id}: ${heldout.gamesPerOpponent} games, seedBase=${seedBase}`)
        runPnpm(
          `pnpm run plan:batch -- ${JSON.stringify(configPath)}`,
          join(outRoot, "logs", `${unit.id}${phase === null ? "" : `.${phase}`}.cross-model.${arm.model}.${opponent.id}.log`),
        )
      }
      const batch: HeldoutBatch = { opponent: { ...opponent, planFile: opponent.planFile }, outDir, seedBase, config: {} }
      opponents.push(opponentRecordOf(batch, readBatchSummaryOf(outDir), heldout.gamesPerOpponent))
    }
    armRecords.push({
      model: arm.model,
      planId: arm.planId,
      planFile: arm.planFile,
      tokensPerArm: arm.tokensPerArm,
      opponents,
      totals: totalsOf(opponents),
    })
  }
  const record: CrossModelRecord = {
    schema: "opening-cross-model/1",
    unitId: unit.id,
    tier: "T3",
    crossOpponent: {
      source: rel(heldoutRecordPathOf(outRoot, unit, phase)),
      opponents: heldoutRecord.opponents,
      totals: heldoutRecord.totals,
    },
    reproduction: {
      singleModelPositiveReproduced: confirmation === null ? null : confirmation.gatePassed,
      detail: confirmation === null
        ? "没有确认期 probe 报告"
        : `确认期 T1 gate=${confirmation.gatePassed}（${rel(confirmation.path)}）`,
    },
    arms: armRecords,
    tokens: { measured: 0, declared: armRecords.reduce((sum, arm) => sum + arm.tokensPerArm, 0) },
    generatedAt: new Date().toISOString(),
  }
  writeFileSync(crossModelRecordPathOf(outRoot, unit, phase), `${JSON.stringify(record, null, 2)}\n`, "utf-8")
  console.log(
    `[${unit.id}] T3 完成：跨对手复用 T2（${heldoutRecord.totals.games} 局）· `
    + `跨模型 ${armRecords.map((arm) => `${arm.model} ${arm.totals.wins}/${arm.totals.games}`).join(", ")}`,
  )
  return record
}

/** dry-run：T2 held-out 的计划物化身份与逐对手 argv（不写盘、不跑对局） */
function dryRunHeldoutLinesOf(config: ExperimentConfig, phase: OpeningPhase | null): string[] {
  const heldout = config.tiers?.heldout
  if (heldout === undefined) return []
  const outRoot = absOf(config.outputRoot)
  const lines: string[] = []
  for (const unit of config.units) {
    const basePlan = readJson<Record<string, unknown>>(absOf(unit.planFile))
    const materialized = chooseActiveCandidatePlanOf(basePlan, unit.candidate.defId)
    const candidateFile = join(unitPhaseDirOf(outRoot, unit.id, phase), "heldout", "candidate.json")
    lines.push(
      `[${unit.id}] T2 candidate plan (dry-run: 未物化): ${rel(candidateFile)} `
      + `planId=${materialized?.planId ?? "n/a"}（与 T1 probe 同一候选构造）`,
    )
    for (const batch of heldoutBatchesOf(config, unit, phase, candidateFile)) {
      lines.push(
        `[${unit.id}] T2 argv vs ${batch.opponent.id}: pnpm run plan:batch -- <${rel(join(dirname(candidateFile), `${batch.opponent.id}.config.json`))}> `
        + `· games=${heldout.gamesPerOpponent} seedBase=${batch.seedBase} opponent=${batch.opponent.planId}`,
      )
    }
  }
  return lines
}

/** dry-run：T3 跨模型臂逐对手 argv（复用 T2 的 held-out 种子，成对比较） */
function dryRunCrossModelLinesOf(config: ExperimentConfig, phase: OpeningPhase | null): string[] {
  const heldout = config.tiers?.heldout
  const arms = config.tiers?.crossModel ?? []
  if (heldout === undefined || arms.length === 0) return []
  const outRoot = absOf(config.outputRoot)
  const lines: string[] = []
  for (const unit of config.units) {
    lines.push(`[${unit.id}] T3 跨对手：复用 T2 held-out（0 新对局），逐对手列出、不合并成单一口径`)
    for (const arm of arms) {
      for (let index = 0; index < heldout.opponents.length; index++) {
        const opponent = heldout.opponents[index]!
        const seedBase = heldoutSeedBaseOf(heldout.seedBase, index)
        const configPath = join(unitPhaseDirOf(outRoot, unit.id, phase), "cross-model", `${arm.model}.${opponent.id}.config.json`)
        lines.push(
          `[${unit.id}] T3 argv ${arm.model} vs ${opponent.id}: pnpm run plan:batch -- <${rel(configPath)}> `
          + `· games=${heldout.gamesPerOpponent} seedBase=${seedBase}（与 T2 同种子）· tokens/arm=${arm.tokensPerArm}`,
        )
      }
    }
  }
  return lines
}

function tierReportOfRun(
  config: ExperimentConfig,
  phase: OpeningPhase | null,
  tier: ExperimentTier,
  units: readonly UnitConfig[],
): ExperimentTierReport {
  const { context } = tierContextOf(config, phase, tier, "run", true)
  const outRoot = absOf(config.outputRoot)
  let games = 0
  for (const unit of units) {
    if (tier === "T1") {
      const summary = evidenceSummaryForLayerOf(outRoot, unit, phase)
      const evidenceGames = summary !== null && typeof summary.games === "number" ? summary.games : 0
      const candidateGames = probeReadingForLayerOf(outRoot, unit, phase)?.pairedGames ?? 0
      games += evidenceGames + candidateGames
    } else if (tier === "T2") {
      games += readHeldoutRecordForLayerOf(outRoot, unit, phase)?.totals.games ?? 0
    } else if (tier === "T3") {
      const recordPath = crossModelRecordPathOf(outRoot, unit, phase)
      if (!existsSync(recordPath)) continue
      const record = readJson<Record<string, unknown>>(recordPath) as unknown as CrossModelRecord
      games += record.arms.reduce((sum, arm) => sum + arm.totals.games, 0)
    }
  }
  return experimentTierReportOf(context, { games, llmSessions: 0, tokens: 0 })
}

// ── P2-10 可审查产物：unit 三态 + 四分块 + 逐块渲染 ──────────────────

function unitReportInputOf(
  config: ExperimentConfig,
  unit: UnitConfig,
  phase: OpeningPhase | null,
  tier: ExperimentTier,
): Parameters<typeof runReportUnitOf>[0] {
  const outRoot = absOf(config.outputRoot)
  const reading = probeReadingForLayerOf(outRoot, unit, phase)
  const preregPath = join(outRoot, unit.prereg)
  const preregParsed = existsSync(preregPath) ? parseOpeningProbePrereg(readJson<unknown>(preregPath)) : null
  const prereg = preregParsed?.prereg ?? null
  const paper: string[] = []
  if (prereg !== null) {
    paper.push(`humanHypothesis: ${prereg.humanHypothesis}`)
    paper.push(`primary: ${prereg.primary.endpoint} (${prereg.primary.preferred}) — ${prereg.primary.rationale}`)
    paper.push(`stopRule: ${prereg.stopRule}`)
  }
  paper.push(`prereg: ${unit.prereg} sha256=${existsSync(preregPath) ? sha256OfFile(preregPath) : "n/a"}`)
  const heldout = readHeldoutRecordForLayerOf(outRoot, unit, phase)
  const crossModelPath = crossModelRecordPathOf(outRoot, unit, phase)
  const crossModel = existsSync(crossModelPath)
    ? (readJson<Record<string, unknown>>(crossModelPath) as unknown as CrossModelRecord)
    : null
  const heldoutInput: UnitHeldoutInput | null = heldout === null
    ? null
    : { gamesPerOpponent: heldout.gamesPerOpponent, opponents: heldout.opponents }
  const probeInput = reading === null
    ? null
    : {
      reportFile: rel(reading.path),
      games: reading.pairedGames,
      verdict: reading.verdict,
      flipGate: reading.flip === null
        ? null
        : {
          key: typeof reading.flip.key === "string" ? reading.flip.key : null,
          flipped: typeof reading.flip.flipped === "number" ? reading.flip.flipped : 0,
          total: typeof reading.flip.total === "number" ? reading.flip.total : 0,
          passed: reading.flip.passed === true,
        },
      favourableToCandidate: reading.favourable,
      gatePassed: reading.gatePassed,
      verdictReason: reading.candidate !== null && typeof reading.candidate.verdictReason === "string"
        ? reading.candidate.verdictReason
        : null,
      primary: reading.candidate !== null && isRecord(reading.candidate.primary)
        ? {
          endpoint: String(reading.candidate.primary.endpoint),
          ...(typeof reading.candidate.primary.n === "number" ? { n: reading.candidate.primary.n } : {}),
          ...(typeof reading.candidate.primary.deltaMean === "number" ? { deltaMean: reading.candidate.primary.deltaMean } : {}),
          ...(typeof reading.candidate.primary.pOneSided === "number" ? { pOneSided: reading.candidate.primary.pOneSided } : {}),
        }
        : null,
      secondary: Array.isArray(reading.candidate?.secondary)
        ? (reading.candidate.secondary as Record<string, unknown>[]).map((entry) => ({
          endpoint: String(entry.endpoint),
          ...(typeof entry.n === "number" ? { n: entry.n } : {}),
          ...(typeof entry.deltaMean === "number" ? { deltaMean: entry.deltaMean } : {}),
        }))
        : [],
    }
  return {
    unitId: unit.id,
    tier,
    probe: probeInput,
    heldout: heldoutInput,
    crossModel: crossModel === null
      ? null
      : crossModel.arms.map((arm) => ({
        model: arm.model,
        planId: arm.planId,
        games: arm.totals.games,
        wins: arm.totals.wins,
        tokensPerArm: arm.tokensPerArm,
      })),
    paper,
    modelClaim: [`human-authored candidate（${unit.section}:${unit.candidate.defId}），没有模型自述产物`],
    expectedGames: config.gamesPerArm,
    sources: {
      prereg: unit.prereg,
      ...(reading === null ? {} : { probe: rel(reading.path) }),
      ...(heldout === null ? {} : { heldout: rel(heldoutRecordPathOf(outRoot, unit, phase)) }),
      ...(crossModel === null ? {} : { crossModel: rel(crossModelPath) }),
    },
  }
}

/** 写 RUN-REPORT v2（旧 v1 文件不改写：占用 RUN-REPORT.json 时写旁档） */
function writeRunReportOf(
  config: ExperimentConfig,
  phase: OpeningPhase | null,
  tier: ExperimentTier,
  units: readonly UnitConfig[],
  tierReport: ExperimentTierReport,
): void {
  const outRoot = absOf(config.outputRoot)
  const existingPath = join(outRoot, "RUN-REPORT.json")
  const existingSchema = existsSync(existingPath)
    ? (typeof readJson<Record<string, unknown>>(existingPath).schema === "string"
      ? String(readJson<Record<string, unknown>>(existingPath).schema)
      : null)
    : null
  const target = runReportWriteTargetOf(existingSchema)
  const targetPath = join(outRoot, target.file)
  let previousUnits: RunReportUnitV2[] = []
  if (existsSync(targetPath)) {
    const parsed = parseExperimentRunReportV2(readJson<unknown>(targetPath))
    if (parsed.report === null) {
      throw new Error(`已存在的 v2 报告不合法（拒绝覆盖）：${rel(targetPath)}\n- ${parsed.errors.join("\n- ")}`)
    }
    previousUnits = parsed.report.units
  }
  const nextUnits = units.map((unit) => runReportUnitOf(unitReportInputOf(config, unit, phase, tier)))
  const report: ExperimentRunReportV2 = {
    schema: RUN_REPORT_V2_SCHEMA,
    schemaVersion: 2,
    experimentId: config.experimentId,
    generatedAt: new Date().toISOString(),
    compat: RUN_REPORT_V2_COMPAT,
    tier: tierReport,
    units: mergeRunReportUnitsOf(previousUnits, nextUnits),
  }
  writeFileSync(targetPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  const mdPath = target.file === RUN_REPORT_V2_FILE && !existsSync(join(outRoot, "RUN-REPORT.md"))
    ? join(outRoot, "RUN-REPORT.md")
    : join(outRoot, "RUN-REPORT.v2.md")
  writeFileSync(mdPath, renderRunReportMarkdownV2(report), "utf-8")
  console.log(`[run-report] ${target.note} → ${rel(targetPath)}（+ ${rel(mdPath)}）`)
}

function runPnpm(command: string, logPath: string): void {
  mkdirSync(dirname(logPath), { recursive: true })
  const result = spawnSync(command, {
    cwd: GI,
    shell: true,
    encoding: "utf8",
    timeout: 60 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  })
  const text = `${String(result.stdout ?? "")}${String(result.stderr ?? "")}`
  writeFileSync(logPath, `${text}\n`, "utf-8")
  process.stdout.write(text.split("\n").slice(-8).join("\n"))
  if (result.status !== 0) {
    throw new Error(`命令失败（exit ${String(result.status)}）：${command}\n日志：${logPath}`)
  }
}

/**
 * 在任何新对局之前写阶段运行标记：记录本阶段**实际种子**。确认期冻结检查据此拒绝"晚于运行的冻结"；
 * 探索期声明校验据此汇总实际探索种子（漏报/伪造都拒）。
 */
function writePhaseRunMarkerOf(outRoot: string, config: ExperimentConfig, unit: UnitConfig, phase: OpeningPhase): string {
  const dir = join(outRoot, PHASE_RUNS_DIR)
  mkdirSync(dir, { recursive: true })
  const startedAt = new Date().toISOString()
  const path = join(dir, `${unit.id}.${startedAt.replace(/[:.]/g, "-")}.json`)
  writeFileSync(
    path,
    `${JSON.stringify({
      schema: "opening-phase-run/1",
      experimentId: config.experimentId,
      unitId: unit.id,
      phase,
      seedBase: unit.seedBase,
      games: unit.games,
      seeds: seedLadderOf(unit.seedBase, unit.games),
      startedAt,
    }, null, 2)}\n`,
    "utf-8",
  )
  return path
}

function runStage(
  config: ExperimentConfig,
  onlyUnit: string | null,
  phase: OpeningPhase | null,
  phaseReports: Record<string, OpeningPhaseReport>,
  tier: ExperimentTier | null,
  tierReport: ExperimentTierReport | null,
): void {
  const outRoot = absOf(config.outputRoot)
  const units = config.units.filter((unit) => onlyUnit === null || unit.id === onlyUnit)
  if (units.length === 0) throw new Error(`--unit=${String(onlyUnit)} 不匹配任何单元`)
  if (phase === "confirmation") {
    for (const unit of units) {
      if (!existsSync(phaseFreezeRecordPathOf(outRoot, unit.id))) {
        throw new Error(`${unit.id}: 确认期缺持久冻结记录（先跑 --stage=freeze），拒绝运行`)
      }
    }
  }
  const state: Record<string, unknown> = {
    experimentId: config.experimentId,
    stage: "run",
    phase: phase ?? "single-stage",
    units: {} as Record<string, unknown>,
  }
  for (const unit of units) {
    const phaseReport = phaseReports[unit.id]
    if (phaseReport === undefined) throw new Error(`${unit.id}: 缺两阶段报告（verify 未通过）`)
    const unitDir = unitPhaseDirOf(outRoot, unit.id, phase)
    mkdirSync(unitDir, { recursive: true })
    // T0/single/T1 走既有 evidence + probe 路径；T2/T3 只跑本层，不复跑 T1
    if (tier === null || tier === "T1") {
      if (phase !== null) console.log(`[${unit.id}] phase run marker: ${rel(writePhaseRunMarkerOf(outRoot, config, unit, phase))}`)
      const evidenceConfigPath = join(unitDir, "evidence.config.json")
      const evidenceConfig = evidenceConfigOf(config, unit, phase)
      const evidenceDir = evidenceDirOf(outRoot, unit.id, phase)
      if (!existsSync(evidenceDir)) {
        writeFileSync(evidenceConfigPath, `${JSON.stringify(evidenceConfig, null, 2)}\n`, "utf-8")
        console.log(`[${unit.id}] evidence: 16 games, seedBase=${unit.seedBase}`)
        runPnpm(
          `pnpm run plan:batch -- ${JSON.stringify(evidenceConfigPath)}`,
          join(outRoot, "logs", `${unit.id}${phase === null ? "" : `.${phase}`}.evidence.log`),
        )
      } else {
        console.log(`[${unit.id}] evidence 已存在，跳过重跑（不自动重试/不覆盖）`)
      }
      const probeOut = probeDirOf(outRoot, unit.id, phase)
      if (!existsSync(join(probeOut, "opening-probe.json"))) {
        const argv = probeArgvOf(config, unit, phase)
        console.log(`[${unit.id}] probe: candidate arm 16 games, baseline = evidence`)
        runPnpm(
          `pnpm run plan:opening-probe -- ${argv.map((a) => JSON.stringify(a)).join(" ")}`,
          join(outRoot, "logs", `${unit.id}${phase === null ? "" : `.${phase}`}.probe.log`),
        )
      } else {
        console.log(`[${unit.id}] probe 报告已存在，跳过重跑（不自动重试/不覆盖）`)
      }
    }
    // T1/T2/T3 的读数都从已落产物读（T2/T3 不重跑 T1）
    const reading = probeReadingForLayerOf(outRoot, unit, phase)
    if (reading === null) throw new Error(`${unit.id}: 缺 T1 probe 报告（先跑 --tier=T1）`)
    const summary = evidenceSummaryForLayerOf(outRoot, unit, phase)
    if (summary === null) throw new Error(`${unit.id}: 缺 T1 evidence summary.json（先跑 --tier=T1）`)
    let heldout: HeldoutRecord | null = readHeldoutRecordForLayerOf(outRoot, unit, phase)
    if (tier === "T2") heldout = runHeldoutStage(config, unit, phase)
    if (tier === "T3") {
      heldout = readHeldoutRecordForLayerOf(outRoot, unit, phase)
      runCrossModelStage(config, unit, phase)
    }
    const crossModel = tier === "T3" && existsSync(crossModelRecordPathOf(outRoot, unit, phase))
      ? (readJson<Record<string, unknown>>(crossModelRecordPathOf(outRoot, unit, phase)) as unknown as CrossModelRecord)
      : null
    const reportPath = reading.path
    const candidate = reading.candidate
    const verdict = reading.verdict
    const flip = reading.flip
    const gatePassed = reading.gatePassed
    const seeds = seedLadderOf(unit.seedBase, unit.games)
    const unitTierReport = tier === null ? null : tierReportOfRun(config, phase, tier, [unit])
    const unitRecord = {
      unitId: unit.id,
      planId: unit.planId,
      planFile: unit.planFile,
      opponentPlanId: unit.opponent.planId,
      opponentKind: unit.opponent.kind,
      gameVersion: config.gameVersion,
      seedBase: unit.seedBase,
      seeds,
      evidence: { games: summary.games, wins: summary.wins, losses: summary.losses, draws: summary.draws },
      candidate: unit.candidate,
      prereg: unit.prereg,
      preregSha256: sha256OfFile(join(outRoot, unit.prereg)),
      report: rel(reportPath),
      reportSha256: sha256OfFile(reportPath),
      endpointProvenance: reading.report.endpointProvenance,
      candidateSource: reading.report.candidateSource,
      opponentPlanIdFromReport: reading.report.opponentPlanId ?? null,
      reading: candidate === null ? null : {
        label: candidate.label,
        verdict,
        flipGate: flip,
        primary: candidate.primary,
        secondary: candidate.secondary,
        favourableToCandidate: reading.favourable,
        verdictReason: candidate.verdictReason,
        entriesSha256: candidate.entriesSha256,
      },
      gate: { passed: gatePassed, reason: gatePassed ? "flip passed + mechanism verdict + favourable" : "not qualified: no reflect, no held-out" },
      reflect: "not-run",
      heldout: tier === null || heldout === null
        ? "not-run"
        : {
          tier: "T2",
          games: heldout.totals.games,
          wins: heldout.totals.wins,
          losses: heldout.totals.losses,
          draws: heldout.totals.draws,
          perOpponent: heldout.opponents,
          record: rel(heldoutRecordPathOf(outRoot, unit, phase)),
        },
      ...(crossModel === null
        ? {}
        : {
          crossModel: {
            tier: "T3",
            arms: crossModel.arms.map((arm) => ({ model: arm.model, planId: arm.planId, ...arm.totals })),
            record: rel(crossModelRecordPathOf(outRoot, unit, phase)),
          },
        }),
      ...(tier === null || unitTierReport === null ? {} : { tier: unitTierReport }),
      phase: phaseReport,
    }
    writeFileSync(join(unitDir, "unit.json"), `${JSON.stringify(unitRecord, null, 2)}\n`, "utf-8")
    writeFileSync(join(unitDir, "gate.json"), `${JSON.stringify(unitRecord.gate, null, 2)}\n`, "utf-8")
    ;(state.units as Record<string, unknown>)[unit.id] = {
      gate: unitRecord.gate,
      verdict,
      flip,
      phase: phaseReport,
      seeds,
      ...(tier === null || unitTierReport === null ? {} : { tier: unitTierReport }),
    }
    console.log(
      `[${unit.id}] 结论：verdict=${String(verdict)} flip=${String(flip?.flipped)}/${String(flip?.total)} `
      + `favourable=${String(reading.favourable)} gate=${gatePassed}`
      + (tier === null || unitTierReport === null ? "" : ` · ${tier} used ${unitTierReport.used.games} games`),
    )
  }
  if (phase === "exploration") {
    // 探索期 run-state 显式记录本次实际种子（与 phase-runs 标记同源，供确认期审计）
    state.explorationSeeds = [...new Set(units.flatMap((unit) => seedLadderOf(unit.seedBase, unit.games)))].sort((a, b) => a - b)
  }
  if (tier !== null) {
    const finalTierReport = tierReportOfRun(config, phase, tier, units)
    state.tier = finalTierReport
    for (const line of experimentTierLinesOf(finalTierReport)) console.log(`[tier] ${line}`)
    writeFileSync(join(outRoot, "run-state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf-8")
    writeRunReportOf(config, phase, tier, units, finalTierReport)
    return
  }
  void tierReport
  writeFileSync(join(outRoot, "run-state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf-8")
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const configPath = resolve(GI, args.config)
  if (!existsSync(configPath)) throw new Error(`配置文件不存在：${configPath}`)
  const config = loadConfig(configPath)
  console.log(`[route-opening-human-hypotheses] config=${rel(configPath)} · stage=${args.stage}${args.dryRun ? " (dry-run)" : ""}${args.phase === null ? "" : ` · phase=${args.phase}`}${args.tier === null ? "" : ` · tier=${args.tier}`}`)
  if (args.stage === "freeze") {
    if (args.dryRun) throw new Error("--stage=freeze 不支持 --dry-run（冻结记录需要写盘）")
    freezeStage(config, args.unit, args.phase)
    return
  }
  if (args.stage === "verify") {
    const { errors, warnings, lines, phaseReports } = verify(config, args.phase, args.tier, "verify")
    for (const line of lines) console.log(line)
    for (const warning of warnings) console.warn(`WARN ${warning}`)
    if (errors.length > 0) {
      for (const error of errors) console.error(`FAIL ${error}`)
      process.exitCode = 1
      return
    }
    console.log("PASS identity verification: planId/opponentPlanId/prereg/candidate/seed ladder/budget all consistent")
    if (args.dryRun) {
      for (const unit of config.units) {
        const phaseReport = phaseReports[unit.id]
        if (args.phase !== null && phaseReport !== undefined) {
          for (const line of openingPhaseLinesOf(phaseReport)) console.log(`[${unit.id}] ${line}`)
        }
        if (args.tier === null || args.tier === "T1") {
          console.log(`[${unit.id}] evidence argv: pnpm run plan:batch -- <${rel(join(unitPhaseDirOf(absOf(config.outputRoot), unit.id, args.phase), "evidence.config.json"))}>`)
          console.log(`[${unit.id}] evidence config: ${JSON.stringify(evidenceConfigOf(config, unit, args.phase))}`)
          console.log(`[${unit.id}] probe argv: pnpm run plan:opening-probe -- ${probeArgvOf(config, unit, args.phase).join(" ")}`)
        }
      }
      if (args.tier === "T2" || args.tier === "T3") {
        for (const line of dryRunHeldoutLinesOf(config, args.phase)) console.log(line)
      }
      if (args.tier === "T3") {
        for (const line of dryRunCrossModelLinesOf(config, args.phase)) console.log(line)
      }
      console.log("dry-run: 未写任何文件、未跑任何对局")
    }
    return
  }
  const { errors, phaseReports, tierReport } = verify(config, args.phase, args.tier, "run")
  if (errors.length > 0) throw new Error(`身份校验失败，拒绝运行：\n- ${errors.join("\n- ")}`)
  if (args.tier !== null && tierReport === null) throw new Error("分层记录缺失（verify 未产出 tierReport），拒绝运行")
  if (args.dryRun) {
    console.log("dry-run: 未写任何文件、未跑任何对局")
    return
  }
  runStage(config, args.unit, args.phase, phaseReports, args.tier, tierReport)
}


// ── 入口（被单测 import 时不执行 CLI；形态同 plan-iterate.ts）────────────

const isMainModule =
  typeof (import.meta as { main?: boolean }).main === "boolean"
    ? (import.meta as { main: boolean }).main
    : (() => {
        try {
          const argv1 = process.argv[1]
          if (!argv1) return false
          const here = new URL(import.meta.url).pathname
          // Windows 盘符路径的前导斜杠归一
          const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
          return norm(here) === norm(argv1.replace(/\\/g, "/"))
        } catch {
          return false
        }
      })()

if (isMainModule) await main()
