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
 * route-strength-opening-probe — 独立重复实验 driver 的 **opening 候选授权通道**零件。
 *
 * 职责（纯函数 + 三个只读/幂等文件操作；编排在 `route-strength-replicates.ts`）：
 * 1. `openingProbeArgvOf`：预注册的 `plan:opening-probe` argv（节/候选上限/局数/seedBase
 *    全部来自配置或冻结的 unit 坐标，不按结果挑）；
 * 2. `openingProbeReportIssues`：报告身份校验（version / planId / side / seedBase / seeds /
 *    games / baselineSource / 候选内容摘要自洽）——**有效产物可幂等恢复**的判据；
 * 3. `deriveReflectInput`：把**只读**的原始 evidence 目录派生为 reflect 输入目录
 *    （硬链接克隆 + `plan.side<N>.opening-probe.json`），原始目录一个字节都不改；
 * 4. `classifyOpeningProbeRun`：一次探针运行 → `ready` / `no-candidate` / `failed`。
 *    `no-candidate` 是**可诊断的无授权状态**：reflect 退回原始 evidence（只能
 *    local_revision / keep），不阻断、也不伪造任何强度或健康结论。
 *
 * 纪律：探针局数独立记账（charge kind `opening-probe`），不进 evidence / held-out；
 * 派生目录只从本侧 evidence 来，绝不接触 held-out 或对手计划。
 */

import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import { isOpeningCandidateDigest, openingEntriesSha256Of } from "../../src/runtime/plan-oneshot/opening-candidate.js"
import {
  OPENING_PROBE_BLOCKED_FILE,
  OPENING_PROBE_BLOCKED_SCHEMA,
  OPENING_PROBE_SCHEMA,
} from "../../src/runtime/plan-oneshot/opening-probe-contract.js"
import type { RouteOpeningProbeConfig, RouteStrengthConfig, RouteUnit } from "./route-strength-replicates-lib.js"

/** 派生输入标记文件的 schema（`reflect-input/attempt-N/derived-input.json`） */
export const ROUTE_OPENING_PROBE_DERIVED_SCHEMA = "route-opening-probe-derived/1" as const

/**
 * 探针恒以 **side 0** 归档：evidence 批把本侧计划放在 `plan.side0.json`，座位交替由
 * `alternateFirstPlayer` 承担；探针只做同种子机械配对，不翻转座位。集中在此常量，
 * 报告身份校验与 argv 都从它派生（不在各处散落字面量 0）。
 */
export const ROUTE_OPENING_PROBE_SIDE = 0 as const

/** reflect 读取的旁档名（与 batch-runner 的归档命名一致） */
export function openingProbeSidecarNameOf(side: 0 | 1): string {
  return `plan.side${side}.opening-probe.json`
}

/** 派生输入的标记文件名 */
export const ROUTE_DERIVED_INPUT_MARKER = "derived-input.json" as const

/** 探针 charge 的 ref（`<unitId>:opening-probe`） */
export function openingProbeRefOf(unit: RouteUnit): string {
  return `${unit.unitId}:opening-probe`
}

/** 探针 attempt 产物目录（repo 相对路径由调用方拼） */
export function openingProbeAttemptDirOf(unitDir: string, attempt: number): string {
  return join(unitDir, "opening-probe", `attempt-${attempt}`)
}

/** reflect 输入目录（派生目录；由 evidence 硬链接克隆 + 旁档组成） */
export function reflectInputDirOf(unitDir: string, attempt: number): string {
  return join(unitDir, "reflect-input", `attempt-${attempt}`)
}

/** 探针报告路径 */
export function openingProbeReportPathOf(outDir: string): string {
  return join(outDir, "opening-probe.json")
}

/** 探针阻塞记录路径 */
export function openingProbeBlockedPathOf(outDir: string): string {
  return join(outDir, OPENING_PROBE_BLOCKED_FILE)
}

/** 纯函数：一次探针运行的预注册坐标 */
export interface OpeningProbeExpectation {
  parentPlanId: string
  side: 0 | 1
  seedBase: number
  seeds: readonly number[]
  games: number
  maxCandidates: number
  sections: readonly string[]
}

/** 纯函数：unit + 配置 → 预注册坐标（seedBase = 该代证据的冻结 seedBase，不做换算） */
export function openingProbeExpectationOf(config: RouteStrengthConfig, unit: RouteUnit, parentPlanId: string): OpeningProbeExpectation {
  const probe = config.openingProbe as RouteOpeningProbeConfig
  return {
    parentPlanId,
    side: ROUTE_OPENING_PROBE_SIDE,
    seedBase: unit.evidenceSeedBase,
    seeds: [...unit.evidenceSeeds],
    games: probe.games,
    maxCandidates: probe.maxCandidates,
    sections: [...probe.sections],
  }
}

/**
 * 纯函数：预注册 argv（逐字节可复跑）。基线臂用 `--reuse-baseline` **复用证据 run 读数**
 * ——0 额外机时，且与 evidence 同 seedBase ⇒ 逐种子配对；候选臂跑 `games` 局。
 * `--side 0` 与 evidence 归档槽位一致；`--plan` 显式指向本代 parent plan。
 */
export function openingProbeArgvOf(input: {
  evidenceDir: string
  outDir: string
  parentPlanFile: string
  expectation: OpeningProbeExpectation
  concurrency: number
}): string[] {
  return [
    "--run-dir", input.evidenceDir,
    "--out", input.outDir,
    "--plan", input.parentPlanFile,
    "--side", String(input.expectation.side),
    "--sections", input.expectation.sections.join(","),
    "--games", String(input.expectation.games),
    "--max-candidates", String(input.expectation.maxCandidates),
    "--seed-base", String(input.expectation.seedBase),
    "--trace-signatures", "lean",
    "--concurrency", String(input.concurrency),
    "--reuse-baseline",
  ]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function sortedNumbers(values: readonly unknown[]): number[] {
  return values.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).slice().sort((a, b) => a - b)
}

/**
 * 纯函数：报告身份校验（空数组 = 有效，可幂等复用）。
 * 候选内容摘要必须与 `entries` **自洽**（防手改报告）；旧旁档缺摘要 ⇒ 无效
 * （探针报告是新一代产物，不在这里兼容 legacy）。
 */
export function openingProbeReportIssues(raw: unknown, expected: OpeningProbeExpectation): string[] {
  const issues: string[] = []
  if (!isRecord(raw)) return ["report is not a JSON object"]
  if (raw.version !== OPENING_PROBE_SCHEMA) issues.push(`version ${String(raw.version)} != ${OPENING_PROBE_SCHEMA}`)
  if (raw.planId !== expected.parentPlanId) issues.push(`planId ${String(raw.planId)} != parent ${expected.parentPlanId}`)
  if (raw.side !== expected.side) issues.push(`side ${String(raw.side)} != ${expected.side}`)
  if (raw.baselineSource !== "evidence-run") {
    issues.push(`baselineSource ${String(raw.baselineSource)} != evidence-run (the probe must reuse the evidence arm; a fresh baseline arm is not in the pre-registered ledger)`)
  }
  if (raw.games !== expected.games) issues.push(`games ${String(raw.games)} != ${expected.games}`)
  if (raw.seedBase !== expected.seedBase) issues.push(`seedBase ${String(raw.seedBase)} != ${expected.seedBase}`)
  // 报告只承诺**实际可读**的证据种子：允许是预注册阶梯的非空子集（storage 抽样后再补跑
  // 探针时只剩 2/8），但不得越出阶梯、不得重复、不得比预注册更多。
  const seeds = Array.isArray(raw.seeds) ? sortedNumbers(raw.seeds) : null
  const expectedSeedSet = new Set(expected.seeds)
  if (seeds === null || seeds.length === 0) {
    issues.push("seeds is missing/empty (the report must name the evidence seeds it actually read)")
  } else {
    if (seeds.length > expected.seeds.length) issues.push(`${seeds.length} readable seeds > the pre-registered ${expected.seeds.length}`)
    const outside = seeds.filter((seed) => !expectedSeedSet.has(seed))
    if (outside.length > 0) issues.push(`seeds ${outside.join(",")} are not in the pre-registered evidence seed ladder ${expected.seeds.join(",")}`)
    const unique = new Set(seeds)
    if (unique.size !== seeds.length) issues.push("seeds carries duplicated seeds")
  }
  if (!Array.isArray(raw.sections) || JSON.stringify(raw.sections) !== JSON.stringify(expected.sections)) {
    issues.push(`sections ${JSON.stringify(raw.sections)} != ${JSON.stringify(expected.sections)}`)
  }
  const candidates = Array.isArray(raw.candidates) ? raw.candidates : null
  if (candidates === null) {
    issues.push("candidates is not an array")
    return issues
  }
  if (candidates.length === 0) issues.push("candidates is empty (a probe with no candidate must carry a blocked record, not a report)")
  if (candidates.length > expected.maxCandidates) issues.push(`${candidates.length} candidates > the pre-registered ${expected.maxCandidates}`)
  const labels = new Set<string>()
  candidates.forEach((candidate, index) => {
    if (!isRecord(candidate)) {
      issues.push(`candidates[${index}] is not an object`)
      return
    }
    const label = typeof candidate.label === "string" ? candidate.label : ""
    if (label === "") issues.push(`candidates[${index}].label is missing`)
    else if (labels.has(label)) issues.push(`candidates[${index}].label ${label} is duplicated`)
    labels.add(label)
    if (typeof candidate.section !== "string" || !expected.sections.includes(candidate.section)) {
      issues.push(`candidates[${index}].section ${String(candidate.section)} is not one of the pre-registered sections ${expected.sections.join(",")}`)
    }
    if (typeof candidate.planId !== "string" || candidate.planId === "" || candidate.planId === expected.parentPlanId) {
      issues.push(`candidates[${index}].planId ${String(candidate.planId)} must be the candidate arm's own planId (different from the parent plan)`)
    }
    if (!Array.isArray(candidate.entries)) {
      issues.push(`candidates[${index}].entries must be an array (empty array is legal: the tested candidate clears the section)`)
    } else if (!isOpeningCandidateDigest(candidate.entriesSha256)) {
      issues.push(`candidates[${index}].entriesSha256 is missing or not a sha256 hex digest`)
    } else if (candidate.entriesSha256 !== openingEntriesSha256Of(candidate.entries)) {
      issues.push(`candidates[${index}].entriesSha256 does not match its entries (report was edited by hand?)`)
    }
    if (!isRecord(candidate.flipGate) || typeof candidate.flipGate.passed !== "boolean") {
      issues.push(`candidates[${index}].flipGate.passed is missing`)
    }
  })
  return issues
}

/** 报告实际可读的证据种子覆盖（纯函数；用于「如实 low-n」的投影与记账） */
export interface OpeningProbeSeedCoverage {
  /** 报告实际读到的证据种子数（= report.seeds.length） */
  readable: number
  /** 预注册阶梯的种子数（= expectation.seeds.length） */
  expected: number
  /** 是否覆盖完整预注册阶梯（新通道在 storage 裁剪前应恒为 true） */
  complete: boolean
  /** 报告 seeds（升序） */
  seeds: number[]
}

/** 纯函数：报告 → 实际可读种子覆盖（不判有效性；判有效性见 `openingProbeReportIssues`） */
export function openingProbeSeedCoverageOf(rawReport: unknown, expected: OpeningProbeExpectation): OpeningProbeSeedCoverage {
  const seeds = isRecord(rawReport) && Array.isArray(rawReport.seeds) ? sortedNumbers(rawReport.seeds) : []
  return {
    readable: seeds.length,
    expected: expected.seeds.length,
    complete: seeds.length === expected.seeds.length,
    seeds,
  }
}

/** 一次探针运行的三态结果 */
export type OpeningProbeRunStatus = "ready" | "no-candidate" | "failed"

/** off 臂在 summary/state 里的显式状态（不是 pending：off 臂根本没有这条通道） */
export const OPENING_PROBE_OFF_ARM_STATUS = "n/a" as const

/**
 * 纯函数：把 unit 的探针状态投影成**按臂**的状态。
 * off 臂恒为 `n/a`（省略或 n/a 都可接受，但绝不能显示 `pending` —— 那会被读成
 * 「on 臂的探针还没跑」）。
 */
export function openingProbeStatusForArm(
  arm: "off" | "on",
  status: OpeningProbeRunStatus | "pending",
): OpeningProbeRunStatus | "pending" | typeof OPENING_PROBE_OFF_ARM_STATUS {
  return arm === "on" ? status : OPENING_PROBE_OFF_ARM_STATUS
}

export interface OpeningProbeRunClassification {
  status: OpeningProbeRunStatus
  reason: string
}

/**
 * 纯函数：`opening-probe.blocked.json` 的**身份校验**（空 = 可采信）。
 * 只有 planId / side / seedBase / seeds / sections / maxCandidates 全部与本次预注册坐标
 * 一致，阻塞记录才可被采信为「本代确实没有可授权候选」。任意旧文件 / 手写文件都不能
 * 借它把一次真实失败吞掉。
 */
export function openingProbeBlockedIssues(raw: unknown, expected: OpeningProbeExpectation): string[] {
  if (!isRecord(raw)) return ["blocked record is not a JSON object"]
  const issues: string[] = []
  if (raw.schema !== OPENING_PROBE_BLOCKED_SCHEMA) issues.push(`schema ${String(raw.schema)} != ${OPENING_PROBE_BLOCKED_SCHEMA}`)
  if (raw.version !== OPENING_PROBE_SCHEMA) issues.push(`version ${String(raw.version)} != ${OPENING_PROBE_SCHEMA}`)
  if (raw.reason !== "no-candidate" && raw.reason !== "failed") issues.push(`reason ${String(raw.reason)} is not no-candidate|failed`)
  if (raw.planId !== expected.parentPlanId) issues.push(`planId ${String(raw.planId)} != parent ${expected.parentPlanId}`)
  if (raw.side !== expected.side) issues.push(`side ${String(raw.side)} != ${expected.side}`)
  if (raw.seedBase !== expected.seedBase) issues.push(`seedBase ${String(raw.seedBase)} != ${expected.seedBase}`)
  const seeds = Array.isArray(raw.seeds) ? sortedNumbers(raw.seeds) : null
  if (seeds === null || JSON.stringify(seeds) !== JSON.stringify(sortedNumbers(expected.seeds))) {
    issues.push(`seeds ${seeds === null ? "missing" : seeds.join(",")} != evidence seeds ${expected.seeds.join(",")}`)
  }
  if (!Array.isArray(raw.sections) || JSON.stringify(raw.sections) !== JSON.stringify(expected.sections)) {
    issues.push(`sections ${JSON.stringify(raw.sections)} != ${JSON.stringify(expected.sections)}`)
  }
  if (raw.maxCandidates !== expected.maxCandidates) issues.push(`maxCandidates ${String(raw.maxCandidates)} != ${expected.maxCandidates}`)
  return issues
}

/** 逐 attempt 读到的原始产物（driver 按 attempt 从新到旧收集；全部未解析前先不判定） */
export interface OpeningProbeAttemptFiles {
  attempt: number
  /** `opening-probe.json` 原文（缺省 = null） */
  report: unknown | null
  /** `opening-probe.blocked.json` 原文（缺省 = null） */
  blocked: unknown | null
  /** driver 写的 `probe-failure.json` 原文（缺省 = null） */
  failure: unknown | null
}

/** 一个 unit 的探针产物判定（回退扫描的结果） */
export interface OpeningProbeAttemptReading {
  status: "ready" | "no-candidate" | "failed" | "pending"
  /** 采用/出问题的 attempt（newest-first 扫描中的第一个有效产物或最新一次无效产物） */
  attempt: number | null
  reason: string | null
  /** status=ready 时的报告原文 */
  report: Record<string, unknown> | null
}

/**
 * 纯函数：**回退扫描**最新有效产物（F12）。
 *
 * - 逐 attempt 从新到旧：报告身份通过 ⇒ ready（采用它）；否则记录无效原因并继续，
 *   **无效的最新 attempt 不遮蔽早前的有效报告**；
 * - 无报告时看 blocked：身份通过 ⇒ no-candidate / failed；身份不通过 ⇒ 记无效、继续；
 * - 无报告无 blocked 时看 failure 记录：unitId / attempt / planId / seedBase 身份通过
 *   ⇒ failed；不通过 ⇒ 记无效、继续；
 * - 全部无效 ⇒ failed（带最新无效原因）；一个产物都没有 ⇒ pending。
 */
export function classifyOpeningProbeAttempts(input: {
  attempts: readonly OpeningProbeAttemptFiles[]
  expected: OpeningProbeExpectation
  unitId: string
}): OpeningProbeAttemptReading {
  let firstInvalidReason: string | null = null
  const newestAttempt = input.attempts[0]?.attempt ?? null
  for (const attempt of input.attempts) {
    if (attempt.report !== null && attempt.report !== undefined) {
      const issues = openingProbeReportIssues(attempt.report, input.expected)
      if (issues.length === 0 && isRecord(attempt.report)) {
        return { status: "ready", attempt: attempt.attempt, reason: null, report: attempt.report }
      }
      firstInvalidReason ??= `attempt-${attempt.attempt} report invalid: ${issues.join("; ")}`
      continue
    }
    if (attempt.blocked !== null && attempt.blocked !== undefined) {
      const issues = openingProbeBlockedIssues(attempt.blocked, input.expected)
      if (issues.length === 0 && isRecord(attempt.blocked)) {
        return {
          status: attempt.blocked.reason === "no-candidate" ? "no-candidate" : "failed",
          attempt: attempt.attempt,
          reason: typeof attempt.blocked.detail === "string" ? attempt.blocked.detail : null,
          report: null,
        }
      }
      firstInvalidReason ??= `attempt-${attempt.attempt} blocked record invalid: ${issues.join("; ")}`
      continue
    }
    if (attempt.failure !== null && attempt.failure !== undefined) {
      const failure = attempt.failure
      if (isRecord(failure) && failure.schema === OPENING_PROBE_FAILURE_SCHEMA) {
        const identityIssues: string[] = []
        if (failure.unitId !== input.unitId) identityIssues.push(`unitId ${String(failure.unitId)} != ${input.unitId}`)
        if (failure.attempt !== attempt.attempt) identityIssues.push(`attempt ${String(failure.attempt)} != ${attempt.attempt}`)
        if (failure.planId !== input.expected.parentPlanId) identityIssues.push(`planId ${String(failure.planId)} != ${input.expected.parentPlanId}`)
        if (failure.seedBase !== input.expected.seedBase) identityIssues.push(`seedBase ${String(failure.seedBase)} != ${input.expected.seedBase}`)
        if (identityIssues.length === 0) {
          return {
            status: "failed",
            attempt: attempt.attempt,
            reason: typeof failure.reason === "string" ? failure.reason : "probe failed",
            report: null,
          }
        }
        firstInvalidReason ??= `attempt-${attempt.attempt} failure record invalid: ${identityIssues.join("; ")}`
        continue
      }
      firstInvalidReason ??= `attempt-${attempt.attempt} failure record is unreadable`
    }
  }
  if (firstInvalidReason !== null) return { status: "failed", attempt: newestAttempt, reason: firstInvalidReason, report: null }
  return { status: "pending", attempt: null, reason: null, report: null }
}

/** driver 写的 failure 记录 schema（身份字段由 `classifyOpeningProbeAttempts` 校验） */
export const OPENING_PROBE_FAILURE_SCHEMA = "route-opening-probe-failure/1" as const

/**
 * 纯函数：一次探针运行 → 三态。
 *
 * 顺序（F9）：**报告存在/报告型失败优先**——有报告但身份或字段不过关 ⇒ `failed`，
 * 不因为目录里另有一个 blocked 文件而被吞掉；只有**没有报告**时才看阻塞记录，
 * 且阻塞记录的身份必须通过 `openingProbeBlockedIssues`。
 * `no-candidate` 只在身份合法的 `reason="no-candidate"` 记录上成立；其余失败一律 `failed`。
 * 两者都不阻断 reflect（退回原始 evidence），但都记账。
 */
export function classifyOpeningProbeRun(input: {
  exitOk: boolean
  /** 报告是否存在 + 身份校验结果（`null` = 本次没有报告） */
  reportIssues: readonly string[] | null
  /** 读到的阻塞记录原文（未做身份判定；`null`/缺省 = 没有） */
  blocked?: unknown
  /** 阻塞记录身份校验结果（只在 `blocked` 存在时消费） */
  blockedIssues?: readonly string[] | null
  output?: string
}): OpeningProbeRunClassification {
  if (input.reportIssues !== null) {
    if (input.reportIssues.length === 0) return { status: "ready", reason: "report validated" }
    // 有报告但不过关 = 报告型失败：不因为目录里另有 blocked 文件而被吞掉。
    return { status: "failed", reason: `report exists but failed validation: ${input.reportIssues.join("; ")}` }
  }
  if (input.blocked !== undefined && input.blocked !== null) {
    if (input.blockedIssues !== undefined && input.blockedIssues !== null && input.blockedIssues.length > 0) {
      return { status: "failed", reason: `blocked record does not match this run's pre-registered identity: ${input.blockedIssues.join("; ")}` }
    }
    if (!isRecord(input.blocked)) return { status: "failed", reason: "blocked record is not a JSON object" }
    const detail = typeof input.blocked.detail === "string" ? input.blocked.detail : "blocked record has no detail"
    if (input.blocked.reason === "no-candidate") return { status: "no-candidate", reason: detail }
    return { status: "failed", reason: detail }
  }
  const tail = (input.output ?? "").trim().split(/\r?\n/).slice(-3).join(" | ")
  return {
    status: "failed",
    reason: tail === "" ? `probe exited ${input.exitOk ? "ok" : "non-zero"} without a report or a blocked record` : tail,
  }
}

/** `deriveReflectInput` 的输入（全部为绝对路径） */
export interface DeriveReflectInputOptions {
  /** 原始 evidence 目录（**只读**：只列出/读取/复制，绝不写入） */
  sourceDir: string
  /** 派生目录（每次重建整体替换；不会与 source 混写） */
  destDir: string
  side: 0 | 1
  /** 已校验的探针报告路径（复制为旁档；不得位于 destDir 内） */
  reportPath: string
  /** 记录进标记的身份字段（unit / planId / attempt 等；不参与 reflect 语义） */
  identity: Record<string, unknown>
  /** 该报告来自第几次探针 attempt（并入复用校验，防跨 attempt 混用） */
  sourceAttempt: number | null
}

/** 派生输入里一份克隆文件的清单项（相对路径 + sha256） */
export interface DerivedInputFile {
  path: string
  sha256: string
}

/** `derived-input.json` 的落盘形态（复用前据此逐文件校验） */
export interface RouteDerivedInputManifest {
  schema: typeof ROUTE_OPENING_PROBE_DERIVED_SCHEMA
  sourceDir: string
  sourceAttempt: number | null
  side: 0 | 1
  sidecarName: string
  sidecarSha256: string
  identitySha256: string
  identity: Record<string, unknown>
  /** source 的逐文件 sha256（与 dest 中的克隆逐项对账；**不含**探针旁档名） */
  files: DerivedInputFile[]
  /**
   * source 目录里若已存在同名 `plan.side<N>.opening-probe.json`（例如 evidence 批归档了
   * 旧旁档），它**不参与克隆清单**：dest 的旁档恒为本次**已校验的探针报告**。此字段记录
   * 该 source 文件的 sha（缺省 = null），复用时校验 source 没有变化。
   */
  sourceSidecarSha256: string | null
  createdAt: string
}

/** `deriveReflectInput` 的结果 */
export interface DeriveReflectInputResult {
  action: "created" | "reused"
  sidecarPath: string
  markerPath: string
  /** 本次实际复制的文件数（reused = 0） */
  copied: number
  /** 本次是否替换掉了一份旧派生目录 */
  replaced: boolean
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text, "utf8")
  renameSync(tmp, path)
}

/** 递归列出 source 的普通文件（相对 posix 路径，字典序；枚举到符号链接直接拒绝） */
function listSourceFiles(sourceDir: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = prefix === "" ? entry.name : `${prefix}/${entry.name}`
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`refusing symlink while deriving the reflect input: ${full}`)
      if (entry.isDirectory()) {
        walk(full, relPath)
        continue
      }
      if (entry.isFile()) out.push(relPath)
    }
  }
  walk(sourceDir, "")
  return out.sort()
}

/** 纯函数：克隆清单排除探针旁档名（dest 的同名文件由已校验报告写入，不克隆 source 的旧旁档） */
function cloneFileList(sourceDir: string, sidecarName: string): string[] {
  return listSourceFiles(sourceDir).filter((relPath) => relPath !== sidecarName)
}

/** 纯函数：source 里同名旁档的 sha（不存在 = null） */
function sourceSidecarShaOf(sourceDir: string, sidecarName: string): string | null {
  const path = join(sourceDir, sidecarName)
  return existsSync(path) ? sha256OfFile(path) : null
}

/** 纯函数：source / dest 必须是两个互不包含的目录（写入边界的硬守卫） */
export function assertDerivedPathsDistinct(sourceDir: string, destDir: string): void {
  const source = resolve(sourceDir)
  const dest = resolve(destDir)
  if (source === dest || dest.startsWith(`${source}${sep}`) || source.startsWith(`${dest}${sep}`)) {
    throw new Error(`refusing to derive the reflect input: source ${source} and destination ${dest} overlap`)
  }
}

function expectedIdentityShaOf(identity: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex")
}

function expectedSidecarShaOf(reportPath: string): string {
  return sha256OfFile(reportPath)
}

/**
 * 纯函数（读盘但零写入）：校验一份已存在的派生输入是否可复用。空 = 可复用。
 *
 * 判据 = 标记身份一致 + 旁档 sha 一致 + **dest 文件集合恰好等于 manifest 清单**
 * （无旧克隆残留 / 无混代文件）+ 每个文件 sha 与 manifest 一致 + manifest 与**当前
 * source** 一致（source 变了 ⇒ 派生输入过期，必须重建）。
 */
export function derivedInputIssues(destDir: string, options: DeriveReflectInputOptions): string[] {
  const issues: string[] = []
  if (!existsSync(destDir)) return ["derived-input directory is missing"]
  const sidecarName = openingProbeSidecarNameOf(options.side)
  const sidecarPath = join(destDir, sidecarName)
  const markerPath = join(destDir, ROUTE_DERIVED_INPUT_MARKER)
  if (!existsSync(markerPath)) return ["derived-input marker is missing"]
  if (!existsSync(sidecarPath)) return [`derived-input sidecar ${sidecarName} is missing`]
  let marker: RouteDerivedInputManifest
  try {
    marker = JSON.parse(readFileSync(markerPath, "utf8")) as RouteDerivedInputManifest
  } catch {
    return ["derived-input marker is unreadable"]
  }
  if (marker.schema !== ROUTE_OPENING_PROBE_DERIVED_SCHEMA) issues.push(`marker schema ${String(marker.schema)} is not ${ROUTE_OPENING_PROBE_DERIVED_SCHEMA}`)
  if (marker.sourceDir !== resolve(options.sourceDir)) issues.push("marker sourceDir differs from this evidence directory")
  if (marker.sourceAttempt !== options.sourceAttempt) issues.push(`marker sourceAttempt ${String(marker.sourceAttempt)} != ${String(options.sourceAttempt)}`)
  if (marker.side !== options.side) issues.push(`marker side ${String(marker.side)} != ${String(options.side)}`)
  if (marker.sidecarName !== sidecarName) issues.push(`marker sidecarName ${String(marker.sidecarName)} != ${sidecarName}`)
  if (marker.identitySha256 !== expectedIdentityShaOf(options.identity)) issues.push("marker identity differs from this probe report/attempt")
  const sidecarSha = expectedSidecarShaOf(options.reportPath)
  if (marker.sidecarSha256 !== sidecarSha) issues.push("marker sidecar sha256 differs from the validated probe report")
  if (sha256OfFile(sidecarPath) !== sidecarSha) issues.push("derived sidecar content differs from the validated probe report")
  const manifest = Array.isArray(marker.files) ? marker.files : []
  const manifestPaths = manifest.map((file) => file.path).sort()
  let sourceFiles: string[]
  try {
    sourceFiles = cloneFileList(options.sourceDir, sidecarName)
  } catch (e) {
    return [...issues, e instanceof Error ? e.message : String(e)]
  }
  const sourceSidecarSha = sourceSidecarShaOf(options.sourceDir, sidecarName)
  if ((marker.sourceSidecarSha256 ?? null) !== sourceSidecarSha) {
    issues.push("source directory's own opening-probe sidecar changed (or appeared/disappeared) since the derived input was built")
  }
  if (JSON.stringify(manifestPaths) !== JSON.stringify(sourceFiles)) {
    issues.push("derived file manifest does not match the current evidence file set")
  }
  const manifestByPath = new Map(manifest.map((file) => [file.path, file.sha256]))
  const onDisk = listSourceFiles(destDir).filter((relPath) => relPath !== sidecarName && relPath !== ROUTE_DERIVED_INPUT_MARKER)
  if (JSON.stringify(onDisk) !== JSON.stringify(sourceFiles)) issues.push("derived directory carries files outside the manifest (stale clone from another build)")
  for (const relPath of sourceFiles) {
    const expected = manifestByPath.get(relPath)
    if (expected === undefined) continue
    const sourcePath = join(options.sourceDir, ...relPath.split("/"))
    if (sha256OfFile(sourcePath) !== expected) issues.push(`source file ${relPath} changed since the derived input was built`)
    const destPath = join(destDir, ...relPath.split("/"))
    if (!existsSync(destPath)) {
      issues.push(`derived file ${relPath} is missing`)
      continue
    }
    if (sha256OfFile(destPath) !== expected) issues.push(`derived file ${relPath} does not match its manifest sha256`)
  }
  return issues
}

/**
 * 侧效（幂等、原子替换）：把只读 evidence **复制**为 reflect 输入目录，追加旁档与标记。
 *
 * - 不复用「在既有目录上补文件」：每次重建都在**全新临时目录**里完整复制，校验通过后
 *   以 rename 原子替换（旧目录先移到备份名，失败则回滚），因此旧克隆 / 跨代文件不会残留；
 * - 复制（copyFileSync）而不是硬链接：派生目录与原始 evidence 不共享 inode，写派生目录
 *   不可能改到原始字节；
 * - 原始目录**只读**：只 readdir/stat/readFile/copyFileSync，从不写入；source 与 dest
 *   互不包含由 `assertDerivedPathsDistinct` 保证；
 * - 复用前跑 `derivedInputIssues`（身份 + 旁档 sha + 逐文件 sha manifest + 文件集合）；
 * - 旁档来自**已校验的探针报告**（复制，不移动）。
 */
export function deriveReflectInput(options: DeriveReflectInputOptions): DeriveReflectInputResult {
  assertDerivedPathsDistinct(options.sourceDir, options.destDir)
  const sidecarName = openingProbeSidecarNameOf(options.side)
  const sidecarSha = expectedSidecarShaOf(options.reportPath)
  if (resolve(options.reportPath).toLowerCase().startsWith(`${resolve(options.destDir).toLowerCase()}${sep}`)) {
    throw new Error("refusing to derive the reflect input: the probe report lives inside the destination directory")
  }
  if (derivedInputIssues(options.destDir, options).length === 0) {
    return {
      action: "reused",
      sidecarPath: join(options.destDir, sidecarName),
      markerPath: join(options.destDir, ROUTE_DERIVED_INPUT_MARKER),
      copied: 0,
      replaced: false,
    }
  }
  const sourceFiles = cloneFileList(options.sourceDir, sidecarName)
  const sourceSidecarSha = sourceSidecarShaOf(options.sourceDir, sidecarName)
  const nonce = `${process.pid}-${Date.now().toString(36)}`
  const tmpDir = `${options.destDir}.tmp-${nonce}`
  const backupDir = `${options.destDir}.old-${nonce}`
  rmSync(tmpDir, { recursive: true, force: true })
  rmSync(backupDir, { recursive: true, force: true })
  mkdirSync(tmpDir, { recursive: true })
  const manifest: DerivedInputFile[] = []
  let copied = 0
  try {
    for (const relPath of sourceFiles) {
      const sourcePath = join(options.sourceDir, ...relPath.split("/"))
      const destPath = join(tmpDir, ...relPath.split("/"))
      const sha = sha256OfFile(sourcePath)
      mkdirSync(dirname(destPath), { recursive: true })
      copyFileSync(sourcePath, destPath)
      if (sha256OfFile(destPath) !== sha) throw new Error(`copy integrity check failed for ${relPath}`)
      manifest.push({ path: relPath, sha256: sha })
      copied++
    }
    const tmpSidecar = join(tmpDir, sidecarName)
    mkdirSync(dirname(tmpSidecar), { recursive: true })
    copyFileSync(options.reportPath, tmpSidecar)
    if (sha256OfFile(tmpSidecar) !== sidecarSha) throw new Error("copy integrity check failed for the probe sidecar")
    copied++
    const marker: RouteDerivedInputManifest = {
      schema: ROUTE_OPENING_PROBE_DERIVED_SCHEMA,
      sourceDir: resolve(options.sourceDir),
      sourceAttempt: options.sourceAttempt,
      side: options.side,
      sidecarName,
      sidecarSha256: sidecarSha,
      identitySha256: expectedIdentityShaOf(options.identity),
      identity: options.identity,
      files: manifest,
      sourceSidecarSha256: sourceSidecarSha,
      createdAt: new Date().toISOString(),
    }
    writeAtomic(join(tmpDir, ROUTE_DERIVED_INPUT_MARKER), `${JSON.stringify(marker, null, 2)}\n`)
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true })
    throw error
  }
  // 原子替换：旧目录先移到备份名（Windows 上 rename 目标目录必须不存在），失败回滚。
  mkdirSync(dirname(options.destDir), { recursive: true })
  const hadDest = existsSync(options.destDir)
  if (hadDest) renameSync(options.destDir, backupDir)
  try {
    renameSync(tmpDir, options.destDir)
  } catch (error) {
    if (hadDest && !existsSync(options.destDir)) {
      try { renameSync(backupDir, options.destDir) } catch { /* 回滚失败也保留备份目录供人工恢复 */ }
    }
    rmSync(tmpDir, { recursive: true, force: true })
    throw error
  }
  if (hadDest) rmSync(backupDir, { recursive: true, force: true })
  return {
    action: "created",
    sidecarPath: join(options.destDir, sidecarName),
    markerPath: join(options.destDir, ROUTE_DERIVED_INPUT_MARKER),
    copied,
    replaced: hadDest,
  }
}

/** 纯函数：旁档路径（driver 判「派生输入是否可用」用） */
export function derivedSidecarPathOf(destDir: string, side: 0 | 1): string {
  return join(destDir, openingProbeSidecarNameOf(side))
}
