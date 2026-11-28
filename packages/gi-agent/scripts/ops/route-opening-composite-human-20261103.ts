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
 * route-opening-composite-human-20261103 —— **复合策略候选**（opening + 局部规则）的真实验证编排器。
 *
 * 与上一轮（单字段 chooseActive）的区别：候选是 DeepSeek 起草的**整份计划**，probe 用
 * `--candidate-plan` 通道直接跑这份冻结计划；判定是**包级**的，不是 opening-only 因果。
 *
 * 阶段：
 * - `--stage=freeze`：把 `draft/<U>.json` 逐字节复制为 `frozen/<U>.json`，重算 planId/sha256、
 *   校验 parent=base、与 base 的完整叶级 diff，写 `freeze.json`（候选在看任何新 probe 结果前冻结）；
 *   预注册为 `phase=confirmation` 时另写不可覆盖的 `phase-freeze/<U>.json`（完整预注册 sha、
 *   候选身份、冻结计划文件 sha 与叶级 diff、既有探索实际种子）。已存在确认运行产物或冻结记录时
 *   拒绝再次冻结（不依赖 `--phase`；因此冻结必然早于确认 evidence/probe）。
 * - `--stage=verify --dry-run`：只读校验 config/prereg/frozen 身份 + 人类约束是否真的落在候选里 +
 *   预算；打印 evidence/probe argv；**零写盘、零对局**。
 * - `--stage=run`：逐单元 evidence 16 局 → probe（candidate arm 16 局，baseline=evidence）→
 *   `units/<U>/unit.json` + `gate.json`；失败即停（不自动重试）。
 *
 * 只写 `outputRoot`；draft/ 与旧 output 只读。
 *
 * 成本分层（P2-9，缺省 `--tier` = 旧单阶段，校验与 argv 不变）：
 * - T0 = 单测/类型检查/身份与预注册校验（零对局；`--stage=run --tier=T0` 拒绝）；
 * - T1 = 本脚本既有的 evidence 16 + 冻结候选臂 16（零 LLM）；
 * - T2 = 三对手各 100 局 held-out（`tiers.heldout` 声明对手集；冻结候选计划直接作 side0）；
 *   只有每个 unit 的 T1 已正向且候选已冻结（`freeze.json` 记录 + 冻结文件 sha 一致）才放行；
 * - T3 = 跨对手读数（T2 逐对手，不合并）+ 跨模型臂（`tiers.crossModel`，每个臂复跑 held-out）；
 *   跨模型臂要等单模型正向改写**已复现**（确认期 T1 正向）后才开。
 * 每层打印并在产物里记录本层 games / LLM 会话 / token 预算与实测用量；未满足前置一律 fail-fast。
 *
 * 两阶段（P0-2，缺省 `--phase` = 旧单阶段，校验与 argv 不变）：
 * - `--phase=exploration`：同 unit 允许多候选、多轮修订（每次修订 = 新 draft + 新 freeze + 新预注册
 *   + 新 probe run），每次 run 先写 `phase-runs/<U>.<time>.json`（实际种子）；产物标 `phase=exploration`；
 * - `--phase=confirmation`：只读 `phase-freeze/<U>.json` 并与当前预注册/配置/候选文件/diff/实际探索
 *   种子逐项比对（当前 prereg 与 config 一起改也拒绝）；确认期不得回头改候选（再 freeze 只能新开阶段）；
 *   确认 probe 零 LLM（`phase.llmSessions=0`）。任何不符在跑任何一局前 fail-fast。
 *   确认后的 reflect/heldout 属于后续阶段：`not-run` 不是失败，也不是永久禁止。
 */

import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { planContentDiffOf, planDiffSummaryOf, type PlanDiffEntry } from "../../src/runtime/plan-oneshot/plan-diff.js"
import { parseOpeningProbePrereg, seedLadderOf, seedOverlapOf } from "../../src/runtime/plan-oneshot/opening-prereg.js"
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
  openingPhasePlanDiffSha256Of,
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
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const GI = resolve(HERE, "..", "..")
const DEFAULT_CONFIG = "output/route-opening-composite-human-20261103/config.json"
const PHASE_RUNS_DIR = "phase-runs"
const PHASE_FREEZE_DIR = "phase-freeze"

interface UnitConfig {
  id: "A" | "B"
  section: "chooseActive"
  basePlanFile: string
  basePlanId: string
  deckCode: string
  opponent: { kind: "mirror" | "plan"; planFile: string; planId: string; deckCode: string; why: string }
  draftPlanFile: string
  candidatePlanId: string
  frozenPlanFile: string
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

interface FreezeRecord {
  unitId: string
  frozenPlanFile: string
  draftPlanFile: string
  sha256: string
  planId: string
  parentPlanId: string | null
  basePlanId: string
  diff: PlanDiffEntry[]
  diffSummary: Record<string, number>
  constraintChecks: ConstraintCheck[]
}

interface ConstraintCheck {
  name: string
  passed: boolean
  detail: string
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

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T
}
function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}
function absOf(relPath: string): string {
  return resolve(GI, relPath)
}
function rel(path: string): string {
  return path.startsWith(GI) ? path.slice(GI.length + 1).replace(/\\/g, "/") : path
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
  if (config.schema !== "route-opening-composite-human/1") throw new Error("config.schema 不是 route-opening-composite-human/1")
  if (config.units.length !== 2) throw new Error(`恰好 2 个单元（得到 ${config.units.length}）`)
  return config
}

function rulesOf(plan: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(plan.rules) ? (plan.rules as Record<string, unknown>[]) : []
}
function firstActiveOf(plan: Record<string, unknown>): number | null {
  const opening = (plan.opening ?? {}) as { chooseActive?: { characterDefId?: number }[] }
  return opening.chooseActive?.[0]?.characterDefId ?? null
}
function thenOf(rule: Record<string, unknown>): Record<string, unknown> {
  return (rule.then ?? {}) as Record<string, unknown>
}
function whenOf(rule: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(rule.when) ? (rule.when as Record<string, unknown>[]) : []
}
function hasWhen(rule: Record<string, unknown>, field: string, op: string, value: unknown): boolean {
  return whenOf(rule).some((cond) => cond.field === field && cond.op === op && cond.value === value)
}
function ruleCount(plan: Record<string, unknown>, predicate: (rule: Record<string, unknown>) => boolean): number {
  return rulesOf(plan).filter(predicate).length
}

/** 人类固定约束在候选计划里的机械落点检查（不是强度/效果判断） */
function constraintChecksOf(unitId: "A" | "B", plan: Record<string, unknown>): ConstraintCheck[] {
  const out: ConstraintCheck[] = []
  const add = (name: string, passed: boolean, detail: string): void => {
    out.push({ name, passed, detail })
  }
  if (unitId === "A") {
    add("opening first active = 2203", firstActiveOf(plan) === 2203, `got ${String(firstActiveOf(plan))}`)
    add("round-2 switch to 1104", ruleCount(plan, (r) => thenOf(r).action_case === "switchActive"
      && thenOf(r).target === 1104 && hasWhen(r, "round", "==", 2)) > 0, "rule with round==2 -> switchActive 1104")
    add("round-2 Chongyun E 11042", ruleCount(plan, (r) => thenOf(r).skill_def_id === 11042
      && hasWhen(r, "round", "==", 2)) > 0, "rule with round==2 -> skill_def_id 11042")
    add("Wolf's Gravestone on Sayu 1507", ruleCount(plan, (r) => thenOf(r).action_case === "playCard"
      && thenOf(r).card_def_id === 311303 && thenOf(r).target === 1507) > 0, "rule playCard 311303 target 1507")
    add("no Wolf's Gravestone on Chongyun 1104", ruleCount(plan, (r) => thenOf(r).card_def_id === 311303
      && thenOf(r).target === 1104) === 0, "no rule plays 311303 on 1104")
    add("Sayu main carry from round 3", ruleCount(plan, (r) => thenOf(r).action_case === "switchActive"
      && thenOf(r).target === 1507 && hasWhen(r, "round", ">=", 3)) > 0, "rule round>=3 -> switchActive 1507")
    add("frost-field continuity guard", ruleCount(plan, (r) => thenOf(r).skill_def_id === 11042
      && whenOf(r).some((c) => String(c.field).startsWith("self.combatStatus.has.111"))) > 0, "11042 rule gated on 111041/111042 absence")
  } else {
    add("opening first active = 1209", firstActiveOf(plan) === 1209, `got ${String(firstActiveOf(plan))}`)
    add("Yelan burst 12093 by round 2", ruleCount(plan, (r) => thenOf(r).skill_def_id === 12093
      && hasWhen(r, "round", "<=", 2)) > 0, "rule round<=2 -> skill_def_id 12093")
    add("switch to Wriothesley 1111 after burst", ruleCount(plan, (r) => thenOf(r).action_case === "switchActive"
      && thenOf(r).target === 1111) > 0, "switchActive 1111 rule")
    add("Wriothesley cryo follow-up", ruleCount(plan, (r) => thenOf(r).skill_def_id === 11112
      || hasWhen(r, "self.active.defId", "==", 1111)) > 0, "rules keyed on 1111 / skill 11112")
  }
  return out
}

/** 复合候选身份：冻结计划文件 sha + 叶级 diff 内容都进身份/记录 */
function compositeCandidateOf(
  plan: Record<string, unknown>,
  frozenPath: string,
  diff: readonly PlanDiffEntry[],
): OpeningPhaseFrozenCandidate {
  const base = {
    kind: "composite-plan" as const,
    planId: String(plan.planId),
    section: "chooseActive",
    defId: firstActiveOf(plan) ?? -1,
    frozenPlanFile: rel(frozenPath),
    frozenPlanSha256: sha256OfFile(frozenPath),
    parentPlanId: (plan.parentPlanId as string | null | undefined) ?? null,
    diffSha256: openingPhasePlanDiffSha256Of(diff),
    diffLeafCount: diff.length,
    diffSummary: planDiffSummaryOf(diff),
  }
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

function freezeStage(config: ExperimentConfig, onlyUnit: string | null, phase: OpeningPhase | null): void {
  const outRoot = absOf(config.outputRoot)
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
  mkdirSync(join(outRoot, "frozen"), { recursive: true })
  const records: FreezeRecord[] = []
  for (const unit of config.units) {
    if (onlyUnit !== null && unit.id !== onlyUnit) continue
    const unitOrderErrors = openingPhaseFreezeOrderErrorsOf({
      freezeRecordExists: existsSync(phaseFreezeRecordPathOf(outRoot, unit.id)),
    })
    if (unitOrderErrors.length > 0) throw new Error(`${unit.id}: ${unitOrderErrors.join("\n")}`)
    const draftPath = absOf(unit.draftPlanFile)
    if (!existsSync(draftPath)) throw new Error(`draft 不存在：${rel(draftPath)}`)
    const frozenPath = absOf(unit.frozenPlanFile)
    if (!existsSync(frozenPath)) {
      mkdirSync(dirname(frozenPath), { recursive: true })
      copyFileSync(draftPath, frozenPath)
    } else if (sha256OfFile(frozenPath) !== sha256OfFile(draftPath)) {
      throw new Error(`冻结副本已存在且与 draft 不同（拒绝覆盖）：${rel(frozenPath)}`)
    }
    const plan = readJson<Record<string, unknown>>(frozenPath)
    const base = readJson<Record<string, unknown>>(absOf(unit.basePlanFile))
    const declared = typeof plan.planId === "string" ? plan.planId : null
    const recomputed = computePlanId(plan as never)
    if (declared !== unit.candidatePlanId) throw new Error(`${unit.id}: 声明 planId=${String(declared)} ≠ 配置 ${unit.candidatePlanId}`)
    if (recomputed !== declared) throw new Error(`${unit.id}: 陈旧 planId（内容重算 ${recomputed}）`)
    if (plan.parentPlanId !== unit.basePlanId) throw new Error(`${unit.id}: parentPlanId=${String(plan.parentPlanId)} ≠ base ${unit.basePlanId}`)
    if (plan.context === undefined || (plan.context as { deckCode?: string }).deckCode !== unit.deckCode) {
      throw new Error(`${unit.id}: 候选 deckCode 与配置不一致`)
    }
    const diff = planContentDiffOf(base, plan)
    const checks = constraintChecksOf(unit.id, plan)
    const failed = checks.filter((c) => !c.passed)
    if (failed.length > 0) {
      throw new Error(`${unit.id}: 人类固定约束未全部落在候选里：\n- ${failed.map((c) => `${c.name}: ${c.detail}`).join("\n- ")}`)
    }
    records.push({
      unitId: unit.id,
      frozenPlanFile: rel(frozenPath),
      draftPlanFile: unit.draftPlanFile,
      sha256: sha256OfFile(frozenPath),
      planId: declared,
      parentPlanId: plan.parentPlanId ?? null,
      basePlanId: unit.basePlanId,
      diff,
      diffSummary: planDiffSummaryOf(diff),
      constraintChecks: checks,
    })
    console.log(
      `${unit.id}: frozen plan ${declared} (parent ${unit.basePlanId}) sha256=${sha256OfFile(frozenPath).slice(0, 16)}…`
      + ` diff=${diff.length} (${Object.entries(planDiffSummaryOf(diff)).map(([k, v]) => `${k}:${v}`).join(",")})`,
    )
    // 两阶段：预注册为 confirmation 时写不可覆盖的冻结记录（完整 prereg sha + 候选身份 + 文件 sha + diff）
    const preregPath = join(outRoot, unit.prereg)
    if (!existsSync(preregPath)) throw new Error(`${unit.id}: 预注册不存在：${rel(preregPath)}`)
    const parsed = parseOpeningProbePrereg(readJson<unknown>(preregPath))
    if (parsed.prereg === null) throw new Error(`${unit.id}: 预注册不合法：${parsed.errors.join("; ")}`)
    const p = parsed.prereg
    if (p.phase === "confirmation") {
      if (phase !== null && phase !== "confirmation") {
        throw new Error(`${unit.id}: --phase=${phase} 与预注册 phase=confirmation 不一致，拒绝冻结`)
      }
      const failedPreregChecks: string[] = []
      if (p.experimentId !== config.experimentId) failedPreregChecks.push("experimentId")
      if (p.unitId !== unit.id) failedPreregChecks.push("unitId")
      if (p.planId !== unit.basePlanId) failedPreregChecks.push("planId")
      if (p.opponentPlanId !== unit.opponent.planId) failedPreregChecks.push("opponentPlanId")
      if (p.candidate.defId !== firstActiveOf(plan)) failedPreregChecks.push("candidate.defId")
      if (p.seedBase !== unit.seedBase) failedPreregChecks.push("seedBase")
      if (p.games !== unit.games) failedPreregChecks.push("games")
      if (p.alpha !== config.alpha) failedPreregChecks.push("alpha")
      if (p.gameVersion !== config.gameVersion) failedPreregChecks.push("gameVersion")
      if (p.frozenPlan === undefined) failedPreregChecks.push("frozenPlan")
      else {
        if (p.frozenPlan.sha256 !== sha256OfFile(frozenPath)) failedPreregChecks.push("frozenPlan.sha256")
        if (p.frozenPlan.planId !== unit.candidatePlanId) failedPreregChecks.push("frozenPlan.planId")
        if (p.frozenPlan.parentPlanId !== unit.basePlanId) failedPreregChecks.push("frozenPlan.parentPlanId")
      }
      if (failedPreregChecks.length > 0) {
        throw new Error(`${unit.id}: 预注册与配置/候选不一致，拒绝冻结：${failedPreregChecks.join(",")}`)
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
        candidate: compositeCandidateOf(plan, frozenPath, diff),
      })
      const result = writePhaseFreezeRecordOnce(outRoot, record)
      console.log(
        `${unit.id}: ${result.written ? "冻结记录已写" : "冻结记录已存在且逐字段相同（保持原记录）"} ${rel(result.path)}`
        + ` · frozenAt=${record.frozenAt} · prereg sha256=${record.preregSha256.slice(0, 16)}…`
        + ` · candidate ${record.candidate.identitySha256.slice(0, 16)}… · exploration seeds ${record.explorationSeeds.length} 个`,
      )
    } else if (phase === "confirmation") {
      throw new Error(`${unit.id}: --phase=confirmation 但预注册缺 phase=confirmation（旧单阶段预注册不能当确认期用）`)
    }
  }
  const freezePath = join(outRoot, "freeze.json")
  writeFileSync(freezePath, `${JSON.stringify({ experimentId: config.experimentId, frozenAt: new Date().toISOString(), records }, null, 2)}\n`, "utf-8")
  console.log(`[freeze] ${freezePath}`)
}

/** 两阶段上下文：冻结值来自持久记录，当前值重算冻结文件/配置 */
function phaseContextOf(
  config: ExperimentConfig,
  unit: UnitConfig,
  prereg: { phase?: OpeningPhase; explorationSeeds?: readonly number[] },
  freeze: OpeningPhaseFreezeInfo | null,
  frozenCandidateSha256: string | null,
  currentCandidateSha256: string | null,
  actualExplorationSeeds: readonly number[],
  allActualExplorationSeeds: readonly number[],
  phase: OpeningPhase | null,
  stage: "verify" | "run",
): OpeningPhaseContext {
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
    currentCandidateSha256,
    llmSessions: config.llmSessions ?? 0,
    freezeRecord: freeze,
  }
}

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
  const freezePath = join(outRoot, "freeze.json")
  if (!existsSync(freezePath)) errors.push("freeze.json 不存在（先跑 --stage=freeze）")
  const freeze = existsSync(freezePath) ? readJson<{ records: FreezeRecord[] }>(freezePath) : null
  const byUnit = new Map((freeze?.records ?? []).map((r) => [r.unitId, r]))
  const artifacts = phaseArtifactsOf(outRoot, config)
  const actualExplorationAll = actualExplorationSeedsOf(artifacts)
  const unphasedErrors = phase === "confirmation" ? unphasedRunErrorsOf(artifacts) : []
  let plannedGames = 0
  for (const unit of config.units) {
    const basePath = absOf(unit.basePlanFile)
    const oppPath = absOf(unit.opponent.planFile)
    const frozenPath = absOf(unit.frozenPlanFile)
    const preregPath = join(outRoot, unit.prereg)
    for (const [label, path] of [["base", basePath], ["opponent", oppPath], ["frozen", frozenPath], ["prereg", preregPath]] as const) {
      if (!existsSync(path)) errors.push(`${unit.id}: ${label} 文件不存在：${rel(path)}`)
    }
    if (errors.length > 0) continue
    const base = readJson<Record<string, unknown>>(basePath)
    const opp = readJson<Record<string, unknown>>(oppPath)
    const frozenPlan = readJson<Record<string, unknown>>(frozenPath)
    if (typeof base.planId === "string" && base.planId !== unit.basePlanId) errors.push(`${unit.id}: base 声明 planId 与配置不一致`)
    if (typeof opp.planId === "string" && opp.planId !== unit.opponent.planId) errors.push(`${unit.id}: opponent planId 与配置不一致`)
    const declared = typeof frozenPlan.planId === "string" ? frozenPlan.planId : null
    const recomputed = computePlanId(frozenPlan as never)
    if (declared !== unit.candidatePlanId) errors.push(`${unit.id}: frozen planId=${String(declared)} ≠ ${unit.candidatePlanId}`)
    if (recomputed !== declared) errors.push(`${unit.id}: frozen planId 陈旧（重算 ${recomputed}）`)
    if (frozenPlan.parentPlanId !== unit.basePlanId) errors.push(`${unit.id}: frozen parentPlanId=${String(frozenPlan.parentPlanId)} ≠ ${unit.basePlanId}`)
    const diffNow = planContentDiffOf(base, frozenPlan)
    const freezeRecord = byUnit.get(unit.id)
    if (freezeRecord === undefined) errors.push(`${unit.id}: freeze.json 缺该单元记录`)
    else {
      if (freezeRecord.sha256 !== sha256OfFile(frozenPath)) errors.push(`${unit.id}: freeze.json sha 与当前 frozen 文件不一致`)
      if (JSON.stringify(diffNow) !== JSON.stringify(freezeRecord.diff)) errors.push(`${unit.id}: 当前 diff 与 freeze.json 不一致（候选被改过）`)
      for (const check of freezeRecord.constraintChecks) if (!check.passed) errors.push(`${unit.id}: 约束未通过：${check.name}`)
    }
    const preregParsed = parseOpeningProbePrereg(readJson<unknown>(preregPath))
    if (preregParsed.prereg === null) {
      errors.push(`${unit.id}: 预注册非法：${preregParsed.errors.join("; ")}`)
    } else {
      const p = preregParsed.prereg
      const mismatch: string[] = []
      if (p.planId !== unit.basePlanId) mismatch.push("planId")
      if (p.opponentPlanId !== unit.opponent.planId) mismatch.push("opponentPlanId")
      if (p.candidate.defId !== firstActiveOf(frozenPlan)) mismatch.push("candidate.defId")
      if (p.seedBase !== unit.seedBase) mismatch.push("seedBase")
      if (p.games !== unit.games) mismatch.push("games")
      if (p.alpha !== config.alpha) mismatch.push("alpha")
      if (p.frozenPlan === undefined) mismatch.push("frozenPlan")
      else {
        if (p.frozenPlan.sha256 !== sha256OfFile(frozenPath)) mismatch.push("frozenPlan.sha256")
        if (p.frozenPlan.planId !== unit.candidatePlanId) mismatch.push("frozenPlan.planId")
        if (p.frozenPlan.parentPlanId !== unit.basePlanId) mismatch.push("frozenPlan.parentPlanId")
      }
      if (mismatch.length > 0) errors.push(`${unit.id}: 预注册 × 配置不一致：${mismatch.join(",")}`)
      if (config.gameVersion !== p.gameVersion) errors.push(`${unit.id}: config gameVersion ≠ 预注册`)
      // 确认期只读持久冻结记录；当前预注册/候选文件/diff/实际探索种子任一不符都报错。
      const loadedFreeze = phase === "confirmation" || p.phase === "confirmation"
        ? readPhaseFreezeRecordOf(outRoot, unit.id)
        : { record: null, info: null, errors: [] as string[] }
      for (const freezeError of loadedFreeze.errors) errors.push(`${unit.id}: ${freezeError}`)
      const currentCandidate = compositeCandidateOf(frozenPlan, frozenPath, diffNow)
      const actualExploration = actualExplorationSeedsOf(artifacts, unit.id)
      if (loadedFreeze.record !== null) {
        if (loadedFreeze.record.unitId !== unit.id) errors.push(`${unit.id}: 冻结记录 unitId=${loadedFreeze.record.unitId} 不符`)
        if (loadedFreeze.record.experimentId !== config.experimentId) {
          errors.push(`${unit.id}: 冻结记录 experimentId=${loadedFreeze.record.experimentId} ≠ 配置 ${config.experimentId}`)
        }
        for (const mismatchError of openingPhaseFreezeMismatchErrorsOf(loadedFreeze.record, {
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
        loadedFreeze.info,
        loadedFreeze.record === null ? null : loadedFreeze.record.candidate.identitySha256,
        currentCandidate.identitySha256,
        actualExploration.seeds,
        actualExplorationAll.seeds,
        phase,
        "verify",
      )
      const phaseReport = openingPhaseReportOf(phaseContext)
      phaseReports[unit.id] = phaseReport
      for (const phaseError of openingPhaseErrorsOf(phaseContext)) errors.push(`${unit.id}: ${phaseError}`)
      if (phase !== null) {
        for (const phaseLine of openingPhaseLinesOf(phaseReport)) lines.push(`${unit.id}: ${phaseLine}`)
      }
    }
    const ctx = (frozenPlan.context ?? {}) as { gameVersion?: string; deckCode?: string }
    if (ctx.gameVersion !== config.gameVersion) errors.push(`${unit.id}: frozen gameVersion=${String(ctx.gameVersion)} ≠ ${config.gameVersion}`)
    if (ctx.deckCode !== unit.deckCode) errors.push(`${unit.id}: frozen deckCode 与配置不一致`)
    if (!Number.isInteger(unit.seedBase) || unit.seedBase < 971000 || unit.seedBase >= 972000 || unit.seedBase % 100 !== 0) {
      errors.push(`${unit.id}: seedBase=${unit.seedBase} 不在新阶梯 971000/971100 内`)
    }
    if (unit.games !== 16 || config.gamesPerArm !== 16) errors.push(`${unit.id}: 每臂必须是 16 局`)
    plannedGames += unit.games * 2
    const checkNames = freezeRecord?.constraintChecks.length ?? 0
    lines.push(
      `${unit.id}: base ${unit.basePlanId} → frozen ${unit.candidatePlanId} (parent ${unit.basePlanId}, sha ${sha256OfFile(frozenPath).slice(0, 16)}…)`
      + ` · opponent ${unit.opponent.planId} (${unit.opponent.kind}) · seeds ${unit.seedBase}..${unit.seedBase + unit.games - 1}`
      + ` · constraints ${checkNames}/${checkNames} · diff ${freezeRecord?.diff.length ?? "?"} leaves`,
    )
  }
  for (const unphasedError of unphasedErrors) errors.push(`确认期拒绝未标 phase 的旧运行：${unphasedError}`)
  if (plannedGames !== 64) errors.push(`计划对局数 ${plannedGames} ≠ 64`)
  lines.push(`planned games = ${plannedGames} (evidence 32 + candidate arms 32; baseline reuses evidence)`)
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
      for (const declarationError of tierDeclarationErrorsOf(config, tier, artifacts)) errors.push(declarationError)
    }
  }
  return { errors, warnings, lines, phaseReports, tierReport }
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
    planFile: absOf(unit.basePlanFile).replace(/\\/g, "/"),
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
    "--plan", absOf(unit.basePlanFile),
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
    "--candidate-plan", absOf(unit.frozenPlanFile),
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

/** `freeze.json` 记录的单元候选冻结事实（复合候选的 T1 冻结） */
function freezeRecordForUnitOf(outRoot: string, unit: UnitConfig): FreezeRecord | null {
  const freezePath = join(outRoot, "freeze.json")
  if (!existsSync(freezePath)) return null
  const freeze = readJson<{ records: FreezeRecord[] }>(freezePath)
  return freeze.records.find((record) => record.unitId === unit.id) ?? null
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
  const freezeRecord = freezeRecordForUnitOf(outRoot, unit)
  const frozenPath = absOf(unit.frozenPlanFile)
  const frozenExists = existsSync(frozenPath)
  const frozenSha = frozenExists ? sha256OfFile(frozenPath) : null
  const candidateFrozen = freezeRecord !== null && frozenExists && freezeRecord.sha256 === frozenSha
  const candidateDetail = freezeRecord === null
    ? "没有 freeze.json 记录（先跑 --stage=freeze 冻结候选）"
    : !frozenExists
      ? `冻结计划文件不存在：${rel(frozenPath)}`
      : freezeRecord.sha256 === frozenSha
        ? `freeze.json sha256 ${freezeRecord.sha256.slice(0, 16)}… = 冻结文件（planId ${freezeRecord.planId}）`
        : `freeze.json sha256 ${freezeRecord.sha256.slice(0, 16)}… ≠ 当前冻结文件（候选被改过）`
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

/** T2 held-out 的候选计划 = `--stage=freeze` 冻结的整份计划（T1 测的就是它） */
function heldoutCandidatePlanOf(
  config: ExperimentConfig,
  unit: UnitConfig,
): { file: string; planId: string; sha256: string } {
  const outRoot = absOf(config.outputRoot)
  const record = freezeRecordForUnitOf(outRoot, unit)
  if (record === null) throw new Error(`${unit.id}: 没有 freeze.json 记录（先跑 --stage=freeze）`)
  const file = absOf(unit.frozenPlanFile)
  if (!existsSync(file)) throw new Error(`${unit.id}: 冻结计划文件不存在：${rel(file)}`)
  const sha256 = sha256OfFile(file)
  if (sha256 !== record.sha256) throw new Error(`${unit.id}: 冻结文件 sha 与 freeze.json 不一致（候选被改过）`)
  const plan = readJson<Record<string, unknown>>(file)
  if (plan.planId !== unit.candidatePlanId) {
    throw new Error(`${unit.id}: 冻结计划 planId=${String(plan.planId)} ≠ 配置 ${unit.candidatePlanId}`)
  }
  return { file, planId: unit.candidatePlanId, sha256 }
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
  const candidate = heldoutCandidatePlanOf(config, unit)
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
      const batch: HeldoutBatch = { opponent: { ...opponent }, outDir, seedBase, config: {} }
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

/** dry-run：T2 held-out 的逐对手 argv（不写盘、不跑对局） */
function dryRunHeldoutLinesOf(config: ExperimentConfig, phase: OpeningPhase | null): string[] {
  const heldout = config.tiers?.heldout
  if (heldout === undefined) return []
  const outRoot = absOf(config.outputRoot)
  const lines: string[] = []
  for (const unit of config.units) {
    lines.push(`[${unit.id}] T2 candidate plan（冻结计划 as side0）: ${unit.frozenPlanFile} planId=${unit.candidatePlanId}`)
    for (const batch of heldoutBatchesOf(config, unit, phase, absOf(unit.frozenPlanFile))) {
      lines.push(
        `[${unit.id}] T2 argv vs ${batch.opponent.id}: pnpm run plan:batch -- <${rel(join(unitPhaseDirOf(outRoot, unit.id, phase), "heldout", `${batch.opponent.id}.config.json`))}> `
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

/** 分层报告写入 unit.json / run-state.json / RUN-REPORT v2 的同一份记录 */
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
  const freezeRecord = freezeRecordForUnitOf(outRoot, unit)
  const paper: string[] = []
  if (prereg !== null) {
    paper.push(`humanHypothesis: ${prereg.humanHypothesis}`)
    paper.push(`primary: ${prereg.primary.endpoint} (${prereg.primary.preferred}) — ${prereg.primary.rationale}`)
    paper.push(`stopRule: ${prereg.stopRule}`)
  }
  for (const check of freezeRecord?.constraintChecks ?? []) {
    paper.push(`人类固定约束（机械落点检查）: ${check.name} → ${check.passed ? "PASS" : "FAIL"}（${check.detail}）`)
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
  // 模型自述来源 = 冻结计划的 `sampling`（起草模型/温标/种子）+ 起草旁档（prompt/reasoning/reflection）
  const frozenPlan = readJson<Record<string, unknown>>(absOf(unit.frozenPlanFile))
  const sampling = isRecord(frozenPlan.sampling) ? frozenPlan.sampling : {}
  const draftModel = typeof sampling.model === "string" ? sampling.model : null
  const modelClaim: string[] = []
  if (draftModel !== null) {
    modelClaim.push(
      `draftModel=${draftModel}（temperature=${String(sampling.temperature)}, seed=${String(sampling.seed)}, `
      + `maxTokens=${String(sampling.maxTokens)}）`,
    )
  } else {
    modelClaim.push("冻结计划缺 sampling.model（没有模型自述记录）")
  }
  const draftPath = absOf(unit.draftPlanFile)
  for (const suffix of [".prompt.txt", ".reasoning.jsonl", ".reflection.json"]) {
    if (existsSync(`${draftPath}${suffix}`)) modelClaim.push(`draft${suffix}: ${unit.draftPlanFile}${suffix}`)
  }
  modelClaim.push(`candidate planId=${unit.candidatePlanId}（parent ${unit.basePlanId}）`)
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
    modelClaim,
    expectedGames: config.gamesPerArm,
    sources: {
      prereg: unit.prereg,
      frozenPlan: unit.frozenPlanFile,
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
    ? (() => {
      const raw = readJson<Record<string, unknown>>(existingPath)
      return typeof raw.schema === "string" ? raw.schema : null
    })()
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
  const mdPath = target.file === "RUN-REPORT.json" && !existsSync(join(outRoot, "RUN-REPORT.md"))
    ? join(outRoot, "RUN-REPORT.md")
    : join(outRoot, "RUN-REPORT.v2.md")
  writeFileSync(mdPath, renderRunReportMarkdownV2(report), "utf-8")
  console.log(`[run-report] ${target.note} → ${rel(targetPath)}（+ ${rel(mdPath)}）`)
}

function runPnpm(command: string, logPath: string): void {
  mkdirSync(dirname(logPath), { recursive: true })
  const result = spawnSync(command, { cwd: GI, shell: true, encoding: "utf8", timeout: 60 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 })
  const text = `${String(result.stdout ?? "")}${String(result.stderr ?? "")}`
  writeFileSync(logPath, `${text}\n`, "utf-8")
  process.stdout.write(text.split("\n").slice(-10).join("\n"))
  if (result.status !== 0) throw new Error(`命令失败（exit ${String(result.status)}）：${command}\n日志：${logPath}`)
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
    units: {},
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
      const evidenceDir = evidenceDirOf(outRoot, unit.id, phase)
      if (!existsSync(evidenceDir)) {
        writeFileSync(evidenceConfigPath, `${JSON.stringify(evidenceConfigOf(config, unit, phase), null, 2)}\n`, "utf-8")
        console.log(`[${unit.id}] evidence: 16 games, seedBase=${unit.seedBase}`)
        runPnpm(
          `pnpm run plan:batch -- ${JSON.stringify(evidenceConfigPath)}`,
          join(outRoot, "logs", `${unit.id}${phase === null ? "" : `.${phase}`}.evidence.log`),
        )
      } else {
        console.log(`[${unit.id}] evidence 已存在，跳过重跑`)
      }
      const probeOut = probeDirOf(outRoot, unit.id, phase)
      if (!existsSync(join(probeOut, "opening-probe.json"))) {
        const argv = probeArgvOf(config, unit, phase)
        console.log(`[${unit.id}] probe: frozen composite candidate arm 16 games, baseline = evidence`)
        runPnpm(
          `pnpm run plan:opening-probe -- ${argv.map((a) => JSON.stringify(a)).join(" ")}`,
          join(outRoot, "logs", `${unit.id}${phase === null ? "" : `.${phase}`}.probe.log`),
        )
      } else {
        console.log(`[${unit.id}] probe 报告已存在，跳过重跑`)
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
    const crossModelPath = crossModelRecordPathOf(outRoot, unit, phase)
    const crossModel = tier === "T3" && existsSync(crossModelPath)
      ? (readJson<Record<string, unknown>>(crossModelPath) as unknown as CrossModelRecord)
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
      basePlanId: unit.basePlanId,
      basePlanFile: unit.basePlanFile,
      candidatePlanId: unit.candidatePlanId,
      candidateParentPlanId: unit.basePlanId,
      frozenPlanFile: unit.frozenPlanFile,
      frozenPlanSha256: sha256OfFile(absOf(unit.frozenPlanFile)),
      opponentPlanId: unit.opponent.planId,
      opponentKind: unit.opponent.kind,
      gameVersion: config.gameVersion,
      seedBase: unit.seedBase,
      seeds,
      evidence: { games: summary.games, wins: summary.wins, losses: summary.losses, draws: summary.draws },
      prereg: unit.prereg,
      preregSha256: sha256OfFile(join(absOf(config.outputRoot), unit.prereg)),
      report: rel(reportPath),
      reportSha256: sha256OfFile(reportPath),
      endpointProvenance: reading.report.endpointProvenance,
      candidateSource: reading.report.candidateSource,
      reading: candidate === null ? null : {
        label: candidate.label,
        verdict,
        flipGate: flip,
        primary: candidate.primary,
        secondary: candidate.secondary,
        favourableToCandidate: reading.favourable,
        verdictReason: candidate.verdictReason,
        entriesSha256: candidate.entriesSha256,
        frozenPlan: candidate.frozenPlan ?? null,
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
            record: rel(crossModelPath),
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
  writeFileSync(join(outRoot, "run-state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf-8")
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const configPath = resolve(GI, args.config)
  if (!existsSync(configPath)) throw new Error(`配置文件不存在：${configPath}`)
  const config = loadConfig(configPath)
  console.log(`[route-opening-composite-human] config=${rel(configPath)} stage=${args.stage}${args.dryRun ? " (dry-run)" : ""}${args.phase === null ? "" : ` · phase=${args.phase}`}${args.tier === null ? "" : ` · tier=${args.tier}`}`)
  if (args.stage === "freeze") {
    if (args.dryRun) throw new Error("--stage=freeze 不支持 --dry-run（freeze 需要写盘）")
    freezeStage(config, args.unit, args.phase)
    return
  }
  const { errors, warnings, lines, phaseReports, tierReport } = verify(config, args.phase, args.tier, args.stage === "run" ? "run" : "verify")
  for (const line of lines) console.log(line)
  for (const warning of warnings) console.warn(`WARN ${warning}`)
  if (errors.length > 0) {
    for (const error of errors) console.error(`FAIL ${error}`)
    process.exitCode = 1
    if (args.stage === "run") throw new Error("身份校验失败，拒绝运行")
    return
  }
  console.log("PASS verify: base/opponent/frozen/prereg identities, constraints, diff and budget are consistent")
  if (args.stage === "verify") {
    if (args.dryRun) {
      for (const unit of config.units) {
        const phaseReport = phaseReports[unit.id]
        if (args.phase !== null && phaseReport !== undefined) {
          for (const line of openingPhaseLinesOf(phaseReport)) console.log(`[${unit.id}] ${line}`)
        }
        if (args.tier === null || args.tier === "T1") {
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
  if (args.tier !== null && tierReport === null) throw new Error("分层记录缺失（verify 未产出 tierReport），拒绝运行")
  if (args.dryRun) {
    console.log("dry-run: 未写任何文件、未跑任何对局")
    return
  }
  runStage(config, args.unit, args.phase, phaseReports, args.tier)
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
