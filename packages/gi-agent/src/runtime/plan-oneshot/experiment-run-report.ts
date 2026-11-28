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
 * experiment-run-report —— **可审查产物**的统一 unit 状态与四分块（纯函数、零 IO）。
 *
 * 提案 P2-10：纸面理由、模型自述、机制读数、强度证据不再混在同一份叙述里。
 *
 * - 每个 unit 恰好一个 `status`：`not-run` / `negative` / `positive`；
 * - 每个 unit 四个分块 `paper` / `modelClaim` / `mechanism` / `strength`，逐块渲染；
 * - **机制读数不是强度**：`mechanism` 只回答"决策是否移动、往哪个方向移动"，
 *   `strength` 只认 `plan:gate` / `plan:arena` 的预注册判定（n≥176 一类门槛）；
 * - **负结果与 not-run 不删行、不重跑覆盖**：合并时保留上一份报告里本次没有再跑的 unit；
 * - **不把未运行当零胜**：`not-run` 的 unit 不写 0 胜，理由行明写"没有跑过任何对局"。
 *
 * 版本与兼容：
 * - 新 schema = `experiment-run-report/2`（`schemaVersion: 2`），unit 是旧 v1 的超集；
 * - 旧 v1（`route-opening-human-hypotheses-report/1`、`route-opening-composite-human-report/1`）
 *   **文件字节不改**；读侧用 `legacyUnitStatusOf` 把旧 unit 机械映射到三态之一；
 * - 写侧遇到旧 v1 的 `RUN-REPORT.json` 时不覆盖，v2 写旁档 `RUN-REPORT.v2.json`
 *   （`runReportWriteTargetOf`）——这样"旧报告不改，新 schema 有版本"可以同时成立。
 */

import type { ExperimentTier, ExperimentTierReport } from "./experiment-tier.js"

/** unit 三态闭集（顺序 = 报告渲染顺序的语义顺序） */
export const RUN_UNIT_STATUSES = ["not-run", "negative", "positive"] as const
export type RunUnitStatus = (typeof RUN_UNIT_STATUSES)[number]

/** 新 schema：`experiment-run-report/2` */
export const RUN_REPORT_V2_SCHEMA = "experiment-run-report/2"
export const RUN_REPORT_V2_VERSION = 2

/** 旧报告 schema（只读；读取侧映射，不重写文件） */
export const RUN_REPORT_V1_SCHEMAS = [
  "route-opening-human-hypotheses-report/1",
  "route-opening-composite-human-report/1",
] as const

/** v2 报告默认文件名；旧 v1 已占用 `RUN-REPORT.json` 时写旁档 */
export const RUN_REPORT_V2_FILE = "RUN-REPORT.json"
export const RUN_REPORT_V2_LEGACY_SIDE_FILE = "RUN-REPORT.v2.json"

/** 四分块的固定口径（渲染脚注与报告 compat 段共用） */
export const RUN_REPORT_BLOCK_RULES = {
  paper: "纸面理由：人类假设 / 预注册理由原文，不是读数",
  modelClaim: "模型自述：候选由模型起草时的自述与产物路径，不是读数",
  mechanism: "机制读数：只回答「决策是否移动、往哪个方向移动」，不是强度结论",
  strength: "强度证据：只认 plan:gate / plan:arena 的预注册判定（n≥176 门槛）；未测写 not measured",
} as const

/** 新 schema 的兼容说明（写进报告 `compat` 字段，随产物一起审查） */
export const RUN_REPORT_V2_COMPAT = {
  schema: RUN_REPORT_V2_SCHEMA,
  schemaVersion: RUN_REPORT_V2_VERSION,
  previousSchemas: [...RUN_REPORT_V1_SCHEMAS],
  previousFilesUntouched:
    "旧 v1 RUN-REPORT.json 不改写；v2 遇到旧文件时写旁档 RUN-REPORT.v2.json（旧字节保持原样）",
  legacyStatusMapping:
    "旧 v1 unit 没有 status：positiveRewriteVerified=true（或有 accepted 改写）⇒ positive；"
    + "候选臂实际读数（candidateArm.games / probe.pairedN / flipGate.total）>0 但未正向 ⇒ negative；"
    + "候选读数缺失或 0 ⇒ not-run（不把 evidence.games / seeds.length 当候选局数，不把未运行当零胜）。"
    + "三态是机械映射，不改写旧报告。",
  mechanismIsNotStrength:
    "mechanism 分块是机制读数（flip / 端点统计），不作强度结论；strength 分块只认 plan:gate / "
    + "plan:arena 的预注册判定。",
  negativeAndNotRunKept:
    "负结果与 not-run 的 unit 行保留、不删、不重跑覆盖；not-run 不是零胜（没有跑过任何对局）。",
} as const

// ── v2 报告结构与解析 ───────────────────────────────────────────────

/** 一个 unit 的四个分块（逐块渲染；每块至少一行，空块写「（无）」，不删块） */
export interface RunReportBlocks {
  paper: string[]
  modelClaim: string[]
  mechanism: string[]
  strength: string[]
}

/** v2 报告里的一个 unit */
export interface RunReportUnitV2 {
  unitId: string
  /** 三态：not-run / negative / positive */
  status: RunUnitStatus
  /** 三态的唯一理由（为什么 not-run / negative / positive） */
  statusReason: string
  blocks: RunReportBlocks
  /** 溯源：块/读数来自哪些文件（相对路径或 outputRoot 相对标识） */
  sources?: Record<string, string>
  /** 本 unit 记录的层级（`--tier` 运行写入；旧路径缺省 null） */
  tier?: ExperimentTier | null
}

/** v2 报告（编排器在 `--stage=run --tier=...` 时写；顶层带 tier 记录） */
export interface ExperimentRunReportV2 {
  schema: typeof RUN_REPORT_V2_SCHEMA
  schemaVersion: typeof RUN_REPORT_V2_VERSION
  experimentId: string
  generatedAt: string
  compat: typeof RUN_REPORT_V2_COMPAT
  /** 本层成本/前置/用量（与 unit.json 的 tier 记录同源） */
  tier: ExperimentTierReport | null
  units: RunReportUnitV2[]
}

/** 解析结果：`report` 为 null 表示 schema/形态不合法（错误进 `errors`） */
export interface RunReportParseResult {
  report: ExperimentRunReportV2 | null
  errors: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

function stringArrayOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  if (!value.every((entry): entry is string => typeof entry === "string")) return null
  return [...value]
}

function isRunUnitStatus(value: unknown): value is RunUnitStatus {
  return typeof value === "string" && (RUN_UNIT_STATUSES as readonly string[]).includes(value)
}

/** 纯函数：一层的四个分块 → 校验错误（schema 测试与解析共用） */
export function runReportBlockErrorsOf(blocks: unknown, unitLabel: string): string[] {
  if (!isRecord(blocks)) return [`${unitLabel}: 缺 blocks（paper/modelClaim/mechanism/strength 四分块）`]
  const errors: string[] = []
  for (const key of ["paper", "modelClaim", "mechanism", "strength"] as const) {
    const lines = stringArrayOf(blocks[key])
    if (lines === null) {
      errors.push(`${unitLabel}: blocks.${key} 必须是字符串数组`)
      continue
    }
    if (lines.length === 0) {
      // 空块等于删行：报告模板要求逐块渲染（空块写「（无）」而不是删掉）
      errors.push(`${unitLabel}: blocks.${key} 不能为空（空块写「（无）」；负结果与 not-run 不删行）`)
    }
  }
  return errors
}

/**
 * 纯函数：解析 v2 报告。**缺少 `status` 的 unit 一律拒绝**（P2-10 验收）。
 */
export function parseExperimentRunReportV2(raw: unknown): RunReportParseResult {
  const errors: string[] = []
  if (!isRecord(raw)) return { report: null, errors: ["报告不是对象"] }
  if (raw.schema !== RUN_REPORT_V2_SCHEMA) errors.push(`schema 不是 ${RUN_REPORT_V2_SCHEMA}（得到 ${String(raw.schema)}）`)
  if (raw.schemaVersion !== RUN_REPORT_V2_VERSION) {
    errors.push(`schemaVersion 不是 ${RUN_REPORT_V2_VERSION}（得到 ${String(raw.schemaVersion)}）`)
  }
  if (!isNonEmptyString(raw.experimentId)) errors.push("缺 experimentId")
  if (!isNonEmptyString(raw.generatedAt)) errors.push("缺 generatedAt")
  const units = Array.isArray(raw.units) ? raw.units : null
  if (units === null) errors.push("units 必须是数组")
  else if (units.length === 0) errors.push("units 不能为空")
  const parsedUnits: RunReportUnitV2[] = []
  if (units !== null) {
    units.forEach((rawUnit, index) => {
      const label = `units[${index}]`
      if (!isRecord(rawUnit)) {
        errors.push(`${label}: 不是对象`)
        return
      }
      const unitId = isNonEmptyString(rawUnit.unitId) ? rawUnit.unitId : `${label}`
      if (!isNonEmptyString(rawUnit.unitId)) errors.push(`${label}: 缺 unitId`)
      if (!("status" in rawUnit)) {
        errors.push(`${label} (${unitId}): 缺 status（必须是 not-run / negative / positive）`)
      } else if (!isRunUnitStatus(rawUnit.status)) {
        errors.push(`${label} (${unitId}): status=${String(rawUnit.status)} 不在 not-run / negative / positive 内`)
      }
      if (!isNonEmptyString(rawUnit.statusReason)) errors.push(`${label} (${unitId}): 缺 statusReason（三态理由）`)
      errors.push(...runReportBlockErrorsOf(rawUnit.blocks, `${label} (${unitId})`))
      const rawBlocks = rawUnit.blocks
      const parsedBlocks: RunReportBlocks = {
        paper: stringArrayOf(isRecord(rawBlocks) ? rawBlocks.paper : undefined) ?? [],
        modelClaim: stringArrayOf(isRecord(rawBlocks) ? rawBlocks.modelClaim : undefined) ?? [],
        mechanism: stringArrayOf(isRecord(rawBlocks) ? rawBlocks.mechanism : undefined) ?? [],
        strength: stringArrayOf(isRecord(rawBlocks) ? rawBlocks.strength : undefined) ?? [],
      }
      const tier = rawUnit.tier === null || rawUnit.tier === undefined
        ? null
        : (isNonEmptyString(rawUnit.tier) ? rawUnit.tier : null)
      parsedUnits.push({
        unitId,
        status: isRunUnitStatus(rawUnit.status) ? rawUnit.status : "not-run",
        statusReason: isNonEmptyString(rawUnit.statusReason) ? rawUnit.statusReason : "",
        blocks: parsedBlocks,
        ...(isRecord(rawUnit.sources)
          ? {
            sources: Object.fromEntries(
              Object.entries(rawUnit.sources).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
            ),
          }
          : {}),
        tier: tier as ExperimentTier | null,
      })
    })
  }
  if (errors.length > 0) return { report: null, errors }
  return {
    report: {
      schema: RUN_REPORT_V2_SCHEMA,
      schemaVersion: RUN_REPORT_V2_VERSION,
      experimentId: raw.experimentId as string,
      generatedAt: raw.generatedAt as string,
      compat: RUN_REPORT_V2_COMPAT,
      tier: isRecord(raw.tier) ? (raw.tier as unknown as ExperimentTierReport) : null,
      units: parsedUnits,
    },
    errors: [],
  }
}

/** 纯函数：写 v2 报告的落点（旧 v1 文件不改写） */
export function runReportWriteTargetOf(existingSchema: string | null): {
  file: string
  overwrites: boolean
  note: string
} {
  if (existingSchema === null) {
    return { file: RUN_REPORT_V2_FILE, overwrites: false, note: "无既有报告：写 v2 到 RUN-REPORT.json" }
  }
  if (existingSchema === RUN_REPORT_V2_SCHEMA) {
    return { file: RUN_REPORT_V2_FILE, overwrites: true, note: "既有报告已是 v2：合并写回 RUN-REPORT.json" }
  }
  const known = (RUN_REPORT_V1_SCHEMAS as readonly string[]).includes(existingSchema)
  return {
    file: RUN_REPORT_V2_LEGACY_SIDE_FILE,
    overwrites: false,
    note: known
      ? `既有报告是 v1（${existingSchema}）：旧文件字节不改，v2 写旁档 ${RUN_REPORT_V2_LEGACY_SIDE_FILE}`
      : `既有报告 schema=${existingSchema} 未知：不覆盖，v2 写旁档 ${RUN_REPORT_V2_LEGACY_SIDE_FILE}`,
  }
}

// ── 旧 v1 → 三态映射（回填只读，不改写旧产物） ──────────────────────

/** 旧 v1 unit 的编号（用于报错与理由行） */
function legacyUnitIdOf(unit: Record<string, unknown>): string | null {
  return typeof unit.unitId === "string" && unit.unitId !== "" ? unit.unitId : null
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

/**
 * 纯函数：旧 v1 unit 的**候选臂实际配对局数**（没有候选读数 = 0）。
 *
 * 只承认候选读数本身：`candidateArm.games` / `probe.pairedN` / `probe.flipGate.total` /
 * `reading.flipGate.total`。**不得**把 `evidence.games`（基线证据臂）或 `seeds.length`
 * （计划里的种子阶梯）当成候选局数——那两者在候选臂 0 局时仍然存在，会把"没跑候选"
 * 误读成"跑过候选 / 负结果"。候选缺失或 0 ⇒ 0（映射为 not-run，不是零胜）。
 */
export function legacyUnitGamesOf(unit: Record<string, unknown>): number {
  const candidates = [
    isRecord(unit.candidateArm) ? unit.candidateArm.games : undefined,
    isRecord(unit.probe) ? unit.probe.pairedN : undefined,
    isRecord(unit.probe) && isRecord(unit.probe.flipGate) ? unit.probe.flipGate.total : undefined,
    isRecord(unit.reading) && isRecord(unit.reading.flipGate) ? unit.reading.flipGate.total : undefined,
  ]
  for (const candidate of candidates) {
    const games = finiteNumberOrNull(candidate)
    if (games !== null && games > 0) return games
  }
  return 0
}

/**
 * 纯函数：旧 v1 unit → 三态之一（回填/只读映射）。
 *
 * 规则（与 `RUN_REPORT_V2_COMPAT.legacyStatusMapping` 同源）：
 * 1. `positiveRewriteVerified === true`（unit 级，或顶层为 true 且 unit `gate.passed`）⇒ positive；
 * 2. 候选臂实际读数（candidateArm.games / probe.pairedN / flipGate.total）>0 但未正向 ⇒ negative；
 * 3. 候选读数缺失或 0 ⇒ not-run（不是 0 胜）；evidence.games / seeds.length 不算候选读数。
 */
export function legacyUnitStatusOf(
  rawUnit: unknown,
  topLevel?: unknown,
): { status: RunUnitStatus; reason: string } {
  if (!isRecord(rawUnit)) {
    return { status: "not-run", reason: "unit 形态不可读：按 not-run 记录（不是零胜；没有跑过对局）" }
  }
  const unitId = legacyUnitIdOf(rawUnit) ?? "(unknown)"
  const gatePassed = isRecord(rawUnit.gate) && rawUnit.gate.passed === true
  const unitVerified = rawUnit.positiveRewriteVerified === true
  const topVerified = isRecord(topLevel) && topLevel.positiveRewriteVerified === true
  const games = legacyUnitGamesOf(rawUnit)
  const reflect = typeof rawUnit.reflect === "string" ? rawUnit.reflect : "unknown"
  const heldout = typeof rawUnit.heldout === "string" ? rawUnit.heldout : "unknown"
  const gateReason = isRecord(rawUnit.gate) && typeof rawUnit.gate.reason === "string" ? rawUnit.gate.reason : "n/a"
  if (unitVerified || (topVerified && gatePassed)) {
    return {
      status: "positive",
      reason: `unit ${unitId}: positiveRewriteVerified=true（有 accepted 正向改写）；`
        + `gate=${gatePassed} reflect=${reflect} heldout=${heldout}`,
    }
  }
  if (games > 0) {
    return {
      status: "negative",
      reason: `unit ${unitId}: 候选臂跑过 ${games} 局但未正向（gate=${gatePassed}，${gateReason}）；`
        + `reflect=${reflect} heldout=${heldout}；负结果保留，不因重跑删除`,
    }
  }
  return {
    status: "not-run",
    reason: `unit ${unitId}: 没有跑过任何对局（0 局读数）；reflect=${reflect} heldout=${heldout}；`
      + "not-run 不是零胜",
  }
}

/** 纯函数：整份旧 v1 报告 → 逐 unit 三态（回填核对用；不写文件） */
export function legacyReportStatusesOf(rawReport: unknown): {
  statuses: { unitId: string; status: RunUnitStatus; reason: string }[]
  errors: string[]
} {
  const errors: string[] = []
  if (!isRecord(rawReport)) return { statuses: [], errors: ["报告不是对象"] }
  const units = Array.isArray(rawReport.units) ? rawReport.units : null
  if (units === null) return { statuses: [], errors: ["units 不是数组"] }
  const statuses: { unitId: string; status: RunUnitStatus; reason: string }[] = []
  units.forEach((unit, index) => {
    if (!isRecord(unit)) {
      errors.push(`units[${index}]: 不是对象`)
      return
    }
    const unitId = legacyUnitIdOf(unit)
    if (unitId === null) errors.push(`units[${index}]: 缺 unitId`)
    const mapped = legacyUnitStatusOf(unit, rawReport)
    statuses.push({ unitId: unitId ?? `units[${index}]`, ...mapped })
  })
  return { statuses, errors }
}

// ── 新运行 → v2 unit（状态 + 四分块） ───────────────────────────────

/** T1 候选臂读数（编排器从 probe 报告读出的最小事实） */
export interface UnitProbeReadingInput {
  reportFile: string | null
  /** 候选臂实际对局数（= 配对样本 n；0 = 未运行） */
  games: number
  verdict: string | null
  flipGate: { key?: string | null; flipped: number; total: number; passed: boolean } | null
  favourableToCandidate: boolean | null
  gatePassed: boolean
  verdictReason: string | null
  primary: { endpoint: string; n?: number; deltaMean?: number | null; pOneSided?: number | null } | null
  secondary: readonly { endpoint: string; n?: number; deltaMean?: number | null }[]
}

/** T2 held-out 读数 */
export interface UnitHeldoutInput {
  gamesPerOpponent: number
  opponents: readonly { id: string; games: number; wins: number }[]
}

/** T3 跨模型臂读数 */
export interface UnitCrossModelInput {
  model: string
  planId?: string
  games: number
  wins: number
  tokensPerArm: number
}

/** 构建一个 v2 unit 的输入（全部由编排器读出/汇总） */
export interface UnitReportInput {
  unitId: string
  tier: ExperimentTier | null
  probe: UnitProbeReadingInput | null
  heldout?: UnitHeldoutInput | null
  crossModel?: readonly UnitCrossModelInput[] | null
  paper: readonly string[]
  modelClaim: readonly string[]
  sources?: Record<string, string>
  /** 已有 accepted 正向改写时为 true（优先于 T1 gate 的 positive） */
  positiveRewriteVerified?: boolean
  /** 预期配对局数（预注册每臂局数）；positive 要求实际配对 ≥ 该值 */
  expectedGames?: number | null
}

/**
 * 纯函数：T1 读数 → 三态。
 *
 * `positive` = 本 unit 在本级读数正向**且样本达到预期**：有 accepted 改写
 * （`positiveRewriteVerified`）或 T1 gate 通过（flip + mechanism 判定 + 方向利好）
 * 且实际配对局数 ≥ `expectedGames`（预注册每臂局数）。gate 通过但样本不足 ⇒ negative
 * （跑过但未达标，理由明写样本缺口），**不能判 positive**；`not-run` 只在没有跑过对局时成立。
 */
export function unitStatusOfProbe(input: {
  probe: UnitProbeReadingInput | null
  positiveRewriteVerified?: boolean
  /** 预期配对局数（预注册 `gamesPerArm`）；null/缺省 = 不校验样本（旧调用兼容） */
  expectedGames?: number | null
}): { status: RunUnitStatus; reason: string } {
  const probe = input.probe
  if (input.positiveRewriteVerified === true) {
    return {
      status: "positive",
      reason: "positiveRewriteVerified=true：已有 accepted 正向改写（机制读数与改写产物同源）",
    }
  }
  if (probe === null || probe.games <= 0) {
    return {
      status: "not-run",
      reason: "没有候选臂读数（0 局）；not-run 不是零胜——本 unit 没有跑过任何对局",
    }
  }
  const expected = typeof input.expectedGames === "number" && input.expectedGames > 0 ? input.expectedGames : null
  const flip = probe.flipGate === null ? "n/a" : `${probe.flipGate.flipped}/${probe.flipGate.total}`
  if (expected !== null && probe.games < expected) {
    return {
      status: "negative",
      reason: `T1 候选臂跑过 ${probe.games} 局配对，未达预注册样本 ${expected} 局`
        + `（verdict=${String(probe.verdict)} flip=${flip} favourable=${String(probe.favourableToCandidate)}）；`
        + "样本不足不能判 positive，也不等同于零胜",
    }
  }
  if (probe.gatePassed) {
    return {
      status: "positive",
      reason: `T1 候选臂通过 gate：verdict=${String(probe.verdict)} flip=${flip} `
        + `favourable=${String(probe.favourableToCandidate)}（${probe.games} 局配对）`,
    }
  }
  return {
    status: "negative",
    reason: `T1 候选臂跑过 ${probe.games} 局配对但未正向：verdict=${String(probe.verdict)} flip=${flip} `
      + `favourable=${String(probe.favourableToCandidate)}${probe.verdictReason === null ? "" : `（${probe.verdictReason}）`}；`
      + "负结果保留，不因重跑删除",
  }
}

function mechanismLinesOf(probe: UnitProbeReadingInput | null): string[] {
  const lines: string[] = []
  if (probe === null || probe.games <= 0) {
    lines.push("未运行：没有机制读数（not-run 不是零胜）")
    lines.push(RUN_REPORT_BLOCK_RULES.mechanism)
    return lines
  }
  const flip = probe.flipGate
  lines.push(
    flip === null
      ? "flip-gate: n/a"
      : `flip-gate[${flip.key ?? "n/a"}]: ${flip.flipped}/${flip.total} passed=${String(flip.passed)}`,
  )
  lines.push(`verdict=${String(probe.verdict)} favourableToCandidate=${String(probe.favourableToCandidate)}`)
  if (probe.verdictReason !== null) lines.push(`verdictReason: ${probe.verdictReason}`)
  if (probe.primary !== null) {
    const parts = [`primary ${probe.primary.endpoint}: n=${String(probe.primary.n ?? "n/a")}`]
    if (typeof probe.primary.deltaMean === "number") parts.push(`deltaMean=${probe.primary.deltaMean}`)
    if (typeof probe.primary.pOneSided === "number") parts.push(`pOneSided=${probe.primary.pOneSided}`)
    lines.push(parts.join(" · "))
  }
  for (const secondary of probe.secondary) {
    const parts = [`secondary ${secondary.endpoint}: n=${String(secondary.n ?? "n/a")}`]
    if (typeof secondary.deltaMean === "number") parts.push(`deltaMean=${secondary.deltaMean}`)
    lines.push(parts.join(" · "))
  }
  lines.push(RUN_REPORT_BLOCK_RULES.mechanism)
  return lines
}

function strengthLinesOf(input: {
  probe: UnitProbeReadingInput | null
  heldout: UnitHeldoutInput | null
  crossModel: readonly UnitCrossModelInput[] | null
}): string[] {
  const lines: string[] = []
  if (input.heldout !== null && input.heldout.opponents.length > 0) {
    const games = input.heldout.opponents.reduce((sum, opponent) => sum + opponent.games, 0)
    const wins = input.heldout.opponents.reduce((sum, opponent) => sum + opponent.wins, 0)
    const perOpponent = input.heldout.opponents
      .map((opponent) => `${opponent.id} ${opponent.wins}/${opponent.games}`)
      .join(", ")
    lines.push(
      `held-out n=${games}（${input.heldout.opponents.length} 对手 × ${input.heldout.gamesPerOpponent} 局）：`
      + `wins ${wins}/${games}；逐对手：${perOpponent}`,
    )
    lines.push("held-out 读数逐对手列出（不合并成单一口径）；它是描述性读数，不是 plan:gate/plan:arena 的预注册强度判定")
  }
  for (const arm of input.crossModel ?? []) {
    lines.push(
      `跨模型臂 ${arm.model}${arm.planId === undefined ? "" : ` planId=${arm.planId}`}：`
      + `wins ${arm.wins}/${arm.games}（声明 token 预算 ${arm.tokensPerArm}）`,
    )
  }
  const notRun = (input.probe === null || input.probe.games <= 0)
    && input.heldout === null
    && (input.crossModel === null || input.crossModel.length === 0)
  lines.push(
    notRun
      ? "强度：not measured（unit 未运行；不把未运行当零胜）"
      : "强度判定：not measured here（机制/hold-out 读数不是强度；强度只由 plan:gate / plan:arena 的预注册判定回答）",
  )
  return lines
}

/** 纯函数：构建一个 v2 unit（三态 + 四分块；块内至少一行，不删块） */
export function runReportUnitOf(input: UnitReportInput): RunReportUnitV2 {
  const heldout = input.heldout ?? null
  const crossModel = input.crossModel ?? null
  const { status, reason } = unitStatusOfProbe({
    probe: input.probe,
    ...(input.positiveRewriteVerified !== undefined ? { positiveRewriteVerified: input.positiveRewriteVerified } : {}),
    ...(input.expectedGames === undefined ? {} : { expectedGames: input.expectedGames }),
  })
  const paper = input.paper.length > 0 ? [...input.paper] : ["（无）"]
  const modelClaim = input.modelClaim.length > 0
    ? [...input.modelClaim]
    : ["（无模型自述记录：人类假设候选，没有模型自述产物）"]
  return {
    unitId: input.unitId,
    status,
    statusReason: reason,
    blocks: {
      paper,
      modelClaim,
      mechanism: mechanismLinesOf(input.probe),
      strength: strengthLinesOf({ probe: input.probe, heldout, crossModel }),
    },
    ...(input.sources === undefined ? {} : { sources: { ...input.sources } }),
    tier: input.tier,
  }
}

/**
 * 纯函数：合并两次产物的 unit 行。
 *
 * 本次没有再跑的 unit（上一份报告里有、本次没有）**原样保留**，避免"负结果/not-run 被删行"；
 * 本次产出的行按 unitId 覆盖同名旧行（同一次运行重建同一 unit 的报告）。
 */
export function mergeRunReportUnitsOf(
  previous: readonly RunReportUnitV2[],
  next: readonly RunReportUnitV2[],
): RunReportUnitV2[] {
  const nextIds = new Set(next.map((unit) => unit.unitId))
  const kept = previous.filter((unit) => !nextIds.has(unit.unitId))
  return [...next, ...kept]
}

// ── Markdown 渲染（报告模板逐块渲染） ───────────────────────────────

function renderBlock(title: string, lines: readonly string[]): string[] {
  return [`### ${title}`, "", ...lines.map((line) => `- ${line}`), ""]
}

/**
 * 纯函数：v2 报告 → Markdown（报告模板）。
 *
 * 逐 unit 逐块渲染；`not-run` 的 unit 也保留行并写明"不是零胜"；页脚写兼容与保留纪律。
 */
export function renderRunReportMarkdownV2(report: ExperimentRunReportV2): string {
  const lines: string[] = []
  lines.push(`# ${report.experimentId} — run report`)
  lines.push("")
  lines.push(`- schema: \`${report.schema}\`（schemaVersion ${report.schemaVersion}）`)
  lines.push(`- generatedAt: ${report.generatedAt}`)
  lines.push(`- 兼容：${RUN_REPORT_V2_COMPAT.previousFilesUntouched}`)
  lines.push(`- 旧报告映射：${RUN_REPORT_V2_COMPAT.legacyStatusMapping}`)
  if (report.tier !== null) {
    lines.push(
      `- 层级 ${report.tier.tier}：预算 ${report.tier.budget.games} games / ${report.tier.budget.tokens} tokens · `
      + `本层已用 ${report.tier.used.games} games / ${report.tier.used.tokens} tokens（${report.tier.used.tokensSource}）`,
    )
    for (const prerequisite of report.tier.prerequisites) {
      lines.push(
        `  - 前置 ${prerequisite.satisfied ? "PASS" : "FAIL"} [${prerequisite.layer}] `
        + `${prerequisite.name}: ${prerequisite.detail}`,
      )
    }
    lines.push(`  - not-run here: ${report.tier.notRunHere.length === 0 ? "none" : report.tier.notRunHere.join(",")}`)
  }
  lines.push(`- 机制读数不是强度：${RUN_REPORT_V2_COMPAT.mechanismIsNotStrength}`)
  lines.push(`- 负结果与 not-run：${RUN_REPORT_V2_COMPAT.negativeAndNotRunKept}`)
  lines.push("")
  for (const unit of report.units) {
    lines.push(`## Unit ${unit.unitId} — status: ${unit.status}`)
    lines.push("")
    lines.push(`理由：${unit.statusReason}`)
    lines.push("")
    lines.push(...renderBlock("paper（纸面理由）", unit.blocks.paper))
    lines.push(...renderBlock("modelClaim（模型自述）", unit.blocks.modelClaim))
    lines.push(...renderBlock("mechanism（机制读数，不是强度）", unit.blocks.mechanism))
    lines.push(...renderBlock("strength（强度证据）", unit.blocks.strength))
  }
  lines.push("## 兼容与保留")
  lines.push("")
  lines.push(`- ${RUN_REPORT_V2_COMPAT.previousSchemas.map((schema) => `\`${schema}\``).join(" / ")}：只读，文件字节不改`)
  lines.push(`- ${RUN_REPORT_BLOCK_RULES.mechanism}`)
  lines.push(`- ${RUN_REPORT_BLOCK_RULES.strength}`)
  lines.push(`- ${RUN_REPORT_V2_COMPAT.negativeAndNotRunKept}`)
  lines.push("")
  return lines.join("\n")
}
