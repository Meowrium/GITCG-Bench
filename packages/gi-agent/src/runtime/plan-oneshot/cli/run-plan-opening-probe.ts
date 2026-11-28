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
 * plan:opening-probe — **opening 的正证据闸 CLI**（L0 读数器 + L1 同种子配对机制端点闸；
 * 设计 = `output/laixiao-vs-shuizao-20260921/OPENING-EVIDENCE-DESIGN.md` §3.1/§3.2/§6）。
 *
 * 用法（packages/gi-agent 目录内）：
 *
 *   pnpm run plan:opening-probe -- \
 *     --run-dir <证据run目录> --out <dir> \
 *     [--side <0|1>] [--plan <plan.json>] [--sections chooseActive,mulligan,reroll] \
 *     [--games <n>] [--seed-base <int>] [--max-candidates <n>] [--concurrency <n>] \
 *     [--trace-signatures full|lean] [--alpha <p>] [--force] [--allow-opponent-mismatch] \
 *     [--sidecar <path>]
 *
 * 流程（**零 LLM**；候选机械枚举）：
 * 1. 从 `--run-dir` 证据目录推导对局目标（side / 对手牌表 / gameVersion / seedBase）——
 *    **完全复用 `plan:gate` 的 `deriveGateEvidence` + `readEvidenceArtifacts`**（run-dir 优先）；
 * 2. 读基线臂 L0 读数（`opening-outcome.ts`，变异流优先、旧 run 回落快照差分）；
 * 3. **机械枚举候选**（`enumerateOpeningCandidates`，牌组角色/留牌条目/keepElements 的低维变体，
 *    无 LLM）→ 用 `revise_opening` 的**同一合并器**（`plan-patch.ts`）造候选树；
 * 4. base 与各候选臂各跑一批（**同一 seedBase + alternateFirstPlayer** ⇒ 逐种子配对），
 *    批跑与 config 形态完全复用 `plan:gate`（`gateBatchConfigOf` + `runPlanBatch`）；
 * 5. 逐候选：flip-gate →（过闸才报）预注册主端点 + 次级描述列 → `mechanism-*` 判定
 *    （❌ 不叫 adopt/reject：机制读数**不是强度**）；
 * 6. 落 `<out>/opening-probe.json` + `<out>/report.md`（+ 可选 `--sidecar` 另存一份给
 *    `plan:batch` 归档成 `plan.side<N>.opening-probe.json`，reflect 据此注入 `# Opening probe` 段）。
 *    每个候选同时落**受测的整节替换内容** `entries` 与其 canonical JSON 的 `entriesSha256`：
 *    `route-audit` 的首改 `revise_opening` 必须逐字段复现被引用候选（同 section + 同摘要）。
 * 7. 机械枚举不出候选时落 `<out>/opening-probe.blocked.json`（`reason=no-candidate`，带
 *    planId / side / seedBase / seeds / sections / maxCandidates 身份）再抛专用错误：
 *    这是**可诊断的无授权状态**，不是报告、也不构成强度/路线健康结论。
 *    exit 契约：0 = 报告已落；2 = no-candidate（blocked 记录已落）；1 = 其它 fail-fast。
 *
 * 授权边界：**只写 `--out`**（+ 显式 `--sidecar`）；计划文件与证据 run 目录只读。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { join, resolve } from "node:path"
import {
  assertOpponentAlignment,
  loadPlanWithValidation,
  resolveBatchGameVersion,
  runPlanBatch,
  type PlanBatchSummary,
} from "../batch-runner.js"
import type { GamePlanV1, OpeningChooseActiveRuleV1, MulliganRuleV1, RerollRuleV1 } from "../game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import { chooseActiveEntriesOf } from "../opening-candidate-plan.js"
import { MAX_ATOMIC_SET_OPS, applyPlanPatch, parsePlanPatchCommand, patchOpsSha256Of } from "../plan-patch.js"
import { compositeExpressibilityOf, formatCompositeBlockerOf } from "../composite-expressibility.js"
import { computePlanId } from "../validate.js"
import { parseGameVersion } from "../version.js"
import { deriveGateEvidence, resolveGateVersion } from "../plan-gate.js"
import {
  baselineProfileOf,
  flipGateOf,
  flipKeyOf,
  mechanismVerdictOf,
  OPENING_PROBE_BLOCKED_FILE,
  OPENING_PROBE_GUARDS,
  OPENING_PROBE_SCHEMA,
  OPENING_PROBE_SECTIONS,
  OPENING_PRIMARY_ENDPOINTS,
  OPENING_SELECTION_BIAS_NOTE,
  openingComparisonLines,
  openingEndpointValueOf,
  openingProbeBlockedRecordOf,
  openingProbeComparisonOf,
  openingProbeLines,
  isGenericMechanicEndpointKey,
  pairedEndpointReadingOf,
  planLevelFlipGateOf,
  signTestMdeOf,
  strengthReadoutOf,
  type OpeningEndpointKey,
  type OpeningEndpointPair,
  type OpeningProbeCandidateReading,
  type OpeningProbeComparison,
  type OpeningProbeMechanicFactsCoverage,
  type OpeningProbePreregRecord,
  type OpeningProbeReport,
  type OpeningSectionEndpoints,
} from "../opening-probe.js"
import {
  parseOpeningProbePrereg,
  preregRunMismatchErrorsOf,
  type OpeningProbePreregV1,
} from "../opening-prereg.js"
import { openingEntriesSha256Of } from "../opening-candidate.js"
import { planContentDiffOf, planDiffSummaryOf, type PlanDiffEntry } from "../plan-diff.js"
import type { OpeningOutcomeRow, OpeningSectionName } from "../opening-outcome.js"
import { loadOpeningOutcomeRun, type OpeningOutcomeRun } from "./opening-outcome-io.js"
import { gateBatchConfigOf, readEvidenceArtifacts, relativePosixPath } from "./run-plan-gate.js"

// ── CLI 参数 ──────────────────────────────────────────────────────────

export interface OpeningProbeCliArgs {
  runDir: string
  outDir: string
  side: 0 | 1 | null
  planFile: string | null
  sections: OpeningSectionName[]
  games: number
  seedBase: number | null
  maxCandidates: number
  concurrency: number
  traceSignatures: "full" | "lean"
  alpha: number
  force: boolean
  allowOpponentMismatch: boolean
  /** 基线臂 = 复用证据 run 的读数（0 机时；配对数受证据局数限制）而非另跑一批同 seedBase */
  reuseBaseline: boolean
  /** 额外落一份旁档（惯用值 = `<planFile>.opening-probe.json`，供 plan:batch 归档） */
  sidecarPath: string | null
  /**
   * 单单元端点预注册文件（冻结端点/候选/种子/身份；缺省 = 旧写死主端点表 + 机械枚举）。
   * 给定时探针在**跑任何一局前**逐项比对身份，不符即 fail-fast。
   */
  preregFile: string | null
  /**
   * 预注册指定的单一候选（`chooseActive:<defId>`；缺省 = 机械枚举）。
   * 与 `--prereg` 同时给出时，候选必须与预注册逐字段一致且恰好 1 个。
   */
  candidate: string | null
  /**
   * **冻结的完整复合候选计划**（`--candidate-plan <plan.json>`）：直接以该计划为候选臂，
   * 不再做 `revise_opening` 单字段替换；与 `--candidate` 互斥。
   * 面向"opening + 局部规则"策略包的预注册验证（判定是**包级**的，不是 opening-only 因果）。
   */
  candidatePlanFile: string | null
  /**
   * **全部**冻结候选计划（P1-5：一个 unit 至少两个候选整包）。可重复给
   * `--candidate-plan`；缺省 ⇒ `[candidatePlanFile]`（旧单候选输入逐字节兼容）。
   */
  candidatePlanFiles?: readonly string[]
}

export const OPENING_PROBE_USAGE = [
  "用法：pnpm run plan:opening-probe -- \\",
  "  --run-dir <证据run目录> --out <dir> \\",
  "  [--side <0|1>] [--plan <plan.json>] [--sections chooseActive,mulligan,reroll] \\",
  "  [--games <n>] [--seed-base <int>] [--max-candidates <n>] [--concurrency <n>] \\",
  "  [--trace-signatures full|lean] [--alpha <p>] [--force] [--allow-opponent-mismatch] \\",
  "  [--sidecar <path>] [--reuse-baseline] [--prereg <prereg.json>] [--candidate chooseActive:<defId>] \\",
  "  [--candidate-plan <frozen-plan.json>]...  # 可重复：一个 run 比较 ≥2 个完整候选包（需 --prereg）",
  "",
  "说明：opening 结局读数器（L0）+ 同种子配对的机制端点闸（L1）。判定词汇 = mechanism-shift /",
  "      mechanism-flag / no-shift / no-flip / insufficient —— **恒不叫 adopt/reject**（机制读数",
  "      不是强度裁决）。候选由牌组角色 / 留牌条目 / keepElements 机械枚举，零 LLM。",
  "      --prereg：单单元端点预注册（冻结端点/候选/种子/身份；跑任何一局前逐项校验，不符 fail-fast）；",
  "      可声明 phase=exploration|confirmation 与 explorationSeeds：探索期允许多候选/多轮修订；",
  "      确认期要求确认种子与探索种子不相交、候选字节已冻结，且确认 probe 零 LLM；缺省 = 旧单阶段。",
  "      缺省不传 ⇒ 旧写死主端点表 + 机械枚举，逐字节不变。",
  "      只写 --out（+ 显式 --sidecar）。exit 契约：0=报告已落 / 2=无机械候选（blocked 记录已落） / 1=其它 fail-fast。",
].join("\n")

function parsePositiveInt(raw: string | undefined, flag: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} 需为正整数，得到：${String(raw)}\n${OPENING_PROBE_USAGE}`)
  return n
}

function parseSections(raw: string): OpeningSectionName[] {
  const parts = raw.split(",").map((s) => s.trim()).filter((s) => s !== "")
  const out: OpeningSectionName[] = []
  for (const p of parts) {
    if (p !== "chooseActive" && p !== "mulligan" && p !== "reroll") {
      throw new Error(`--sections 只接受 chooseActive/mulligan/reroll，得到：${p}\n${OPENING_PROBE_USAGE}`)
    }
    if (!out.includes(p)) out.push(p)
  }
  if (out.length === 0) throw new Error(`--sections 不能为空\n${OPENING_PROBE_USAGE}`)
  return out
}

export function parseOpeningProbeArgs(argv: readonly string[]): OpeningProbeCliArgs {
  const args = argv.filter((a) => a !== "--")
  let runDir = ""
  let outDir = ""
  let side: 0 | 1 | null = null
  let planFile: string | null = null
  let sections: OpeningSectionName[] = ["chooseActive"]
  let games = 16
  let seedBase: number | null = null
  let maxCandidates = 3
  let concurrency = 4
  let traceSignatures: "full" | "lean" = "lean"
  let alpha = 0.05
  let force = false
  let allowOpponentMismatch = false
  let sidecarPath: string | null = null
  let reuseBaseline = false
  let preregFile: string | null = null
  let candidate: string | null = null
  const candidatePlanFiles: string[] = []

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const next = (): string => {
      const v = args[++i]
      if (v === undefined) throw new Error(`${a} 需要参数\n${OPENING_PROBE_USAGE}`)
      return v
    }
    if (a === "--run-dir") runDir = next()
    else if (a === "--out") outDir = next()
    else if (a === "--plan") planFile = next()
    else if (a === "--sidecar") sidecarPath = next()
    else if (a === "--sections") sections = parseSections(next())
    else if (a === "--games") games = parsePositiveInt(next(), "--games")
    else if (a === "--max-candidates") maxCandidates = parsePositiveInt(next(), "--max-candidates")
    else if (a === "--concurrency") concurrency = parsePositiveInt(next(), "--concurrency")
    else if (a === "--seed-base") {
      const n = Number(next())
      if (!Number.isInteger(n)) throw new Error(`--seed-base 需为整数\n${OPENING_PROBE_USAGE}`)
      seedBase = n
    } else if (a === "--side") {
      const v = next()
      if (v !== "0" && v !== "1") throw new Error(`--side 需为 0|1，得到：${v}\n${OPENING_PROBE_USAGE}`)
      side = v === "0" ? 0 : 1
    } else if (a === "--trace-signatures") {
      const v = next()
      if (v !== "full" && v !== "lean") throw new Error(`--trace-signatures 需为 full|lean，得到：${v}\n${OPENING_PROBE_USAGE}`)
      traceSignatures = v
    } else if (a === "--alpha") {
      const p = Number(next())
      if (!Number.isFinite(p) || p <= 0 || p >= 1) throw new Error(`--alpha 需为 (0,1)\n${OPENING_PROBE_USAGE}`)
      alpha = p
    } else if (a === "--force") force = true
    else if (a === "--allow-opponent-mismatch") allowOpponentMismatch = true
    else if (a === "--reuse-baseline") reuseBaseline = true
    else if (a === "--prereg") preregFile = next()
    else if (a === "--candidate") candidate = next()
    else if (a === "--candidate-plan") candidatePlanFiles.push(next())
    else if (a.startsWith("--")) throw new Error(`未知参数：${a}\n${OPENING_PROBE_USAGE}`)
    else throw new Error(`多余的位置参数：${a}\n${OPENING_PROBE_USAGE}`)
  }
  if (runDir === "") throw new Error(`必须提供 --run-dir（证据 run 目录）\n${OPENING_PROBE_USAGE}`)
  if (outDir === "") throw new Error(`必须提供 --out（唯一写入边界）\n${OPENING_PROBE_USAGE}`)
  if (candidate !== null) parseCandidateArg(candidate)
  if (candidate !== null && candidatePlanFiles.length > 0) {
    throw new Error(`--candidate 与 --candidate-plan 互斥（一个 run 只能测一个候选）\n${OPENING_PROBE_USAGE}`)
  }
  if (preregFile !== null && candidate === null && candidatePlanFiles.length === 0) {
    throw new Error(`--prereg 需要 --candidate chooseActive:<defId> 或 --candidate-plan <plan.json>（预注册候选是冻结的，不接受机械枚举）\n${OPENING_PROBE_USAGE}`)
  }
  return {
    runDir,
    outDir,
    side,
    planFile,
    sections,
    games,
    seedBase,
    maxCandidates,
    concurrency,
    traceSignatures,
    alpha,
    force,
    allowOpponentMismatch,
    sidecarPath,
    reuseBaseline,
    preregFile,
    candidate,
    candidatePlanFile: candidatePlanFiles[0] ?? null,
    candidatePlanFiles,
  }
}

/** 预注册候选参数（`chooseActive:<defId>`）；格式非法即抛 */
export interface OpeningCandidateArg {
  section: OpeningSectionName
  defId: number
}

/**
 * 纯函数：解析 `--candidate chooseActive:<defId>`。
 * 本批只支持 chooseActive 的单一首发候选（与预注册 schema 的闭集一致）；其他节走机械枚举。
 */
export function parseCandidateArg(raw: string): OpeningCandidateArg {
  const match = /^(chooseActive):(-?\d+)$/.exec(raw.trim())
  if (match === null) {
    throw new Error(`--candidate 只接受 chooseActive:<defId>（得到 ${raw}）\n${OPENING_PROBE_USAGE}`)
  }
  const defId = Number(match[2])
  if (!Number.isInteger(defId)) throw new Error(`--candidate 的 defId 必须是整数（得到 ${raw}）\n${OPENING_PROBE_USAGE}`)
  return { section: "chooseActive", defId }
}

// ── 候选枚举（机械，零 LLM；纯函数可单测）──────────────────────────────

/** 一个机械枚举出的候选 opening 臂 */
export interface OpeningCandidateSpec {
  section: OpeningSectionName
  /** 产物标签（run 目录名 / 计划文件名，`[A-Za-z0-9._-]`） */
  label: string
  /** 候选值的可读形态（defId / 变体说明） */
  value: string
  /** `revise_opening` 的整节替换内容 */
  entries: unknown[]
  /** 枚举理由（进 reason 与报告） */
  reason: string
  /** 冻结复合计划通道：候选是**整份计划**（不是 revise_opening 单字段） */
  frozenPlan?: {
    sourceFile: string
    sha256: string
    planId: string
    parentPlanId: string | null
    diff: readonly PlanDiffEntry[]
    diffSummary: Readonly<Record<string, number>>
    atomicExpressible?: boolean
    ops?: readonly unknown[]
    opsSha256?: string
    predictions?: unknown
    opsBlockers?: readonly string[]
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/** 纯函数：JSON 深拷贝（计划树是纯数据；候选内容不得与基线对象共享引用） */
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function openingOf(plan: Record<string, unknown>): Record<string, unknown> | null {
  const raw = plan.opening
  return isRecord(raw) ? raw : null
}

/**
 * 纯函数：chooseActive 候选的整节替换内容（复制基线首条、只换 `characterDefId`，保留其 `when`；
 * 其余条目原样保留）。`opening` 缺失或不是数组 ⇒ null。
 *
 * 构造的单一来源是 `opening-candidate-plan.ts`（T2/T3 的 held-out 物化共用同一构造）；
 * 这里 re-export，既有调用方与单测的导入路径不变。
 */
export { chooseActiveEntriesOf }

function chooseActiveCandidateSpecOf(plan: Record<string, unknown>, defId: number): OpeningCandidateSpec | null {
  const entries = chooseActiveEntriesOf(plan, defId)
  if (entries === null) return null
  return {
    section: "chooseActive",
    label: `chooseActive-${defId}`,
    value: String(defId),
    entries,
    reason: `swap the opening first active to ${defId} (mechanical candidate enumeration; the remaining chooseActive entries are preserved verbatim)`,
  }
}

/**
 * 纯函数：**机械枚举**候选 opening（设计 §3.2 步骤 1："候选生成无需 LLM"）。
 *
 * - `chooseActive`：候选 = 牌组其余角色（`deckCharacterDefIds`，**从证据 run 的首个快照读**，
 *   不是从牌表解码 ⇒ 与读数器同源）。干预点是**首发条目**：复制基线首条、只换
 *   `characterDefId`（保留其 `when`），**其余条目原样保留**（多代计划的 fallback /
 *   条件序列不得被截断）；已出现在任一条目里的角色不作候选；
 * - `mulligan`：低维变体 = **删掉一条 keep 规则**（设计 §6 的"先只做删/加单条 keep"），
 *   逐条各出一个候选；
 * - `reroll`：变体 = **从首条规则的 keepElements 里去掉一个元素**（含全删 ⇒ 只剩万能骰）；
 * - `maxCandidates` 上限内按上述顺序截断（默认 3；每候选 ≈26 秒机时，见设计 §3.2 成本核算）。
 *
 * 候选与基线**只差预注册字段**：chooseActive 候选 = 首条 `characterDefId` + `reason`。
 * 是否真的翻转由 flip gate 按实测判定，枚举本身不保证 flip。
 */
export function enumerateOpeningCandidates(input: {
  section: OpeningSectionName
  plan: Record<string, unknown>
  deckCharacterDefIds: readonly number[]
  maxCandidates: number
}): OpeningCandidateSpec[] {
  const opening = openingOf(input.plan)
  if (opening === null) return []
  const out: OpeningCandidateSpec[] = []
  if (input.section === "chooseActive") {
    const base = Array.isArray(opening.chooseActive) ? (opening.chooseActive as OpeningChooseActiveRuleV1[]) : []
    const head = base[0]
    // 只排除**首发（被干预）条目**当前的 characterDefId：换成同一个角色是 no-op。
    // 其余条目（多代条件 / fallback 序列）里出现的角色**仍可作为候选**——否则
    // 「全部角色都已在条件序列中出现」的多代计划将永远枚举不到候选。
    const current = new Set<number>(
      head !== undefined && typeof head.characterDefId === "number" ? [head.characterDefId] : [],
    )
    for (const defId of input.deckCharacterDefIds) {
      if (current.has(defId)) continue
      const spec = chooseActiveCandidateSpecOf(input.plan, defId)
      if (spec === null) continue
      out.push(spec)
      if (out.length >= input.maxCandidates) break
    }
    return out
  }
  if (input.section === "mulligan") {
    const base = Array.isArray(opening.mulligan) ? (opening.mulligan as MulliganRuleV1[]) : []
    base.forEach((rule, index) => {
      if (out.length >= input.maxCandidates) return
      if (rule?.keep === undefined) return
      const described = rule.keep.cardDefId !== undefined ? String(rule.keep.cardDefId) : String(rule.keep.cardTag)
      out.push({
        section: "mulligan",
        label: `mulligan-drop-keep-${index}-${described.replace(/[^A-Za-z0-9]/g, "")}`,
        value: `drop keep ${described}`,
        entries: base.filter((_, j) => j !== index).map((r) => ({ ...r })),
        reason: `drop mulligan keep rule #${index} (${described}) — the mechanical low-dimensional mulligan variant`,
      })
    })
    return out
  }
  const base = Array.isArray(opening.reroll) ? (opening.reroll as RerollRuleV1[]) : []
  const head = base[0]
  if (head === undefined || !Array.isArray(head.keepElements)) return []
  for (const element of head.keepElements) {
    if (out.length >= input.maxCandidates) break
    const kept = head.keepElements.filter((e) => e !== element)
    out.push({
      section: "reroll",
      label: `reroll-keep-without-${element}`,
      value: `keepElements [${kept.join(",")}]`,
      entries: [{ ...head, keepElements: kept }, ...base.slice(1).map((r) => ({ ...r }))],
      reason: `drop "${element}" from the reroll keepElements of rule #0 (mechanical reroll variant)`,
    })
  }
  return out
}

// ── 端点取值（配对前的投影）────────────────────────────────────────────

/** 纯函数：一行读数 → 某端点的数值（不可得 = null；`winner` 按 0.5 记分投影成 1/0） */
export function endpointValueOf(row: OpeningOutcomeRow, endpoint: OpeningEndpointKey): number | null {
  return openingEndpointValueOf(row, endpoint)
}

/** 纯函数：base/候选逐局读数 → 端点配对（缺值/缺种子的对**剔除并计数**） */
export function endpointPairsOf(
  base: readonly { seed: number; row: OpeningOutcomeRow }[],
  candidate: readonly { seed: number; row: OpeningOutcomeRow }[],
  endpoint: OpeningEndpointKey,
): { pairs: OpeningEndpointPair[]; dropped: number } {
  const candBySeed = new Map(candidate.map((c) => [c.seed, c.row]))
  const pairs: OpeningEndpointPair[] = []
  let dropped = 0
  for (const b of base) {
    const c = candBySeed.get(b.seed)
    if (c === undefined) {
      dropped++
      continue
    }
    const bv = endpointValueOf(b.row, endpoint)
    const cv = endpointValueOf(c, endpoint)
    if (bv === null || cv === null) {
      dropped++
      continue
    }
    pairs.push({ seed: b.seed, base: bv, candidate: cv })
  }
  return { pairs, dropped }
}

// ── 运行 ──────────────────────────────────────────────────────────────

function planDeclaredVersion(plan: AnyGamePlanV1V2): string | undefined {
  const v = plan.context?.gameVersion
  return typeof v === "string" && v !== "" ? v : undefined
}

/** 纯函数：plan.side<N>.json 槽位名（与 batch-runner 的归档命名一致） */
export function planSlotFileNameOf(side: 0 | 1): string {
  return `plan.side${side}.json`
}

export interface OpeningProbeRunResult {
  report: OpeningProbeReport
  jsonPath: string
  markdownPath: string
  /** 多候选（≥2）时落的 `comparison.json`；单候选 run 不落（旧产物形状不变） */
  comparisonPath?: string
}

/** 渲染 `report.md`（口径护栏 + 段行；段与 CLI 报告**同一渲染函数**） */
export function renderOpeningProbeMarkdown(report: OpeningProbeReport, comparison: OpeningProbeComparison | null = null): string {
  const out: string[] = []
  out.push("# opening probe（机制端点闸；**不是强度裁决**）")
  out.push("")
  out.push("- 判定词汇：mechanism-shift / mechanism-flag / no-shift / no-flip / insufficient（**刻意不含 adopt/reject**：机制端点只是该 intervention 的直接机械后果，不是价值估计）")
  out.push("- 口径纪律（与本行同步维护）：")
  for (const g of OPENING_PROBE_GUARDS) out.push(`  - ${g}`)
  const candidatesTested = report.candidatesTested ?? 1
  out.push(
    `- 端点预算：主端点 ${OPENING_PROBE_SECTIONS.length} 节预注册（Bonferroni `
    + (candidatesTested === 1
      ? `α/3 = ${report.alphaAdjusted.toFixed(4)}`
      : `α/(3×${candidatesTested}) = ${report.alphaAdjusted.toFixed(4)}；分母 = ${OPENING_PROBE_SECTIONS.length} 节 × ${candidatesTested} 候选 = ${OPENING_PROBE_SECTIONS.length * candidatesTested}`)
    + `）；实际检验 ${report.endpointsTested} 个主端点`,
  )
  out.push(`- 证据：run-dir=${report.runDir} · side=${report.side} · planId=${report.planId} · gameVersion=${report.gameVersion} · seedBase=${report.seedBase} · games=${report.games}`)
  out.push("- 候选绑定：每个候选同时落 `entries` 与其 canonical JSON 的 sha256；route-audit 的首次 `revise_opening` 必须逐字段复现被引用候选的 `entries`（同 section + 同摘要），否则在改树前拒绝")
  out.push("- 复跑：每个臂的 plan:batch config 落在同目录的 `configs/<label>.json`（逐字节可复跑）")
  if (report.warnings.length > 0) {
    out.push("")
    out.push("## 告警")
    for (const w of report.warnings) out.push(`- ${w}`)
  }
  out.push("")
  out.push("## 读数")
  out.push("```")
  out.push(...openingProbeLines(report))
  out.push("```")
  if (comparison !== null) {
    out.push("")
    out.push("## 多候选比较（comparison.json 同源）")
    out.push("```")
    out.push(...openingComparisonLines(comparison))
    out.push("```")
  }
  out.push("")
  return out.join("\n")
}

/**
 * 可注入的依赖面（**只**用于单测：默认值就是真实 CLI 装配；生产路径不传）。
 * 注入面刻意只覆盖会读盘/跑批/读计划的入口，纯函数（候选枚举 / 判定 / 报告装配）不外注。
 */
export interface OpeningProbeDeps {
  readEvidenceArtifacts: typeof readEvidenceArtifacts
  loadPlanWithValidation: typeof loadPlanWithValidation
  deriveGateEvidence: typeof deriveGateEvidence
  resolveGateVersion: typeof resolveGateVersion
  resolveBatchGameVersion: typeof resolveBatchGameVersion
  assertOpponentAlignment: typeof assertOpponentAlignment
  loadOpeningOutcomeRun: typeof loadOpeningOutcomeRun
  gateBatchConfigOf: typeof gateBatchConfigOf
  runPlanBatch: typeof runPlanBatch
  relativePosixPath: typeof relativePosixPath
}

/** 真实装配（与改动前逐处调用完全同源） */
export const DEFAULT_OPENING_PROBE_DEPS: OpeningProbeDeps = {
  readEvidenceArtifacts,
  loadPlanWithValidation,
  deriveGateEvidence,
  resolveGateVersion,
  resolveBatchGameVersion,
  assertOpponentAlignment,
  loadOpeningOutcomeRun,
  gateBatchConfigOf,
  runPlanBatch,
  relativePosixPath,
}

/**
 * 无机械候选的**专用出口**（CLI exit 2）：`opening-probe.blocked.json` 已落盘，
 * 但没有报告、没有候选、没有判定。上层（实验 driver）据此把 reflect 退回原始 evidence，
 * 仍可 local_revision / keep；它不是强度或路线健康结论。
 */
export class OpeningProbeNoCandidateError extends Error {
  readonly blockedPath: string
  readonly reason = "no-candidate" as const
  constructor(message: string, blockedPath: string) {
    super(message)
    this.name = "OpeningProbeNoCandidateError"
    this.blockedPath = blockedPath
  }
}

/**
 * 跑闸：证据推导 → base 臂 + 机械候选臂（同 seedBase 配对）→ L0 读数 + L1 判定 → 只写 `--out`。
 * fail-fast（抛错、不落产物）：证据推导 errors / 版本 errors / 跨牌表 / 配对不成立。
 * **例外**：机械枚举不出候选时先落 `opening-probe.blocked.json` 再抛
 * `OpeningProbeNoCandidateError`（CLI exit 2；见文件头 exit 契约）。
 */
export async function runOpeningProbe(
  args: OpeningProbeCliArgs,
  deps: OpeningProbeDeps = DEFAULT_OPENING_PROBE_DEPS,
): Promise<OpeningProbeRunResult> {
  const outDir = resolve(args.outDir)
  const runsRoot = join(outDir, "runs")
  const configsRoot = join(outDir, "configs")
  const plansRoot = join(outDir, "plans")
  const warnings: string[] = []

  // ── 基线计划（默认取证据目录归档的本侧计划）──
  const evidenceDir = resolve(args.runDir)
  const artifacts = await deps.readEvidenceArtifacts(evidenceDir)
  const explicitPlan = args.planFile
  // 计划**槽位**与 deriveGateEvidence 的 side 同义（side=N ⟺ 本侧计划归档在 plan.side<N>.json）：
  // 未给 --side 时先试槽位 0，推导出的 side 与槽位不符则按 side 重读（镜像/反向证据链）。
  let slot: 0 | 1 = args.side ?? 0
  const readPlanOfSlot = async (s: 0 | 1): Promise<AnyGamePlanV1V2> => explicitPlan !== null
    ? deps.loadPlanWithValidation(resolve(explicitPlan))
    : deps.loadPlanWithValidation(join(evidenceDir, planSlotFileNameOf(s)))
  let base = await readPlanOfSlot(slot)
  const derive = (basePlanId: string) => deps.deriveGateEvidence({
    artifacts,
    overrides: { side: args.side, opponentDeck: null, gameVersion: null },
    basePlanId,
    gate: { seedBase: args.seedBase ?? 0, games: args.games },
  })
  let evidence = derive(base.planId)
  if (explicitPlan === null && evidence.side !== null && evidence.side !== slot) {
    slot = evidence.side
    base = await readPlanOfSlot(slot)
    evidence = derive(base.planId)
  }
  const side = evidence.side
  if (side === null) {
    if (evidence.errors.length > 0) throw new Error(`对局一致性推导失败（fail-fast）：\n- ${evidence.errors.join("\n- ")}`)
    throw new Error("对局一致性推导未给出侧别（内部不变量被破坏）")
  }
  if (evidence.errors.length > 0) {
    throw new Error(`对局一致性推导失败（fail-fast）：\n- ${evidence.errors.join("\n- ")}`)
  }
  /** 基线计划文件（报告溯源用；显式 --plan 给的就是它） */
  const planFile = explicitPlan === null ? join(evidenceDir, planSlotFileNameOf(slot)) : resolve(explicitPlan)
  for (const w of evidence.warnings) console.warn(`[plan:opening-probe] 告警: ${w}`)
  if (evidence.opponentDeckCode === null) throw new Error("对局一致性推导未给出对手牌表（内部不变量被破坏）")

  const opponentPlan = evidence.opponentPlanFile === null
    ? null
    : await deps.loadPlanWithValidation(evidence.opponentPlanFile)
  const versionRes = deps.resolveGateVersion({
    gameVersionCandidate: evidence.gameVersionCandidate,
    declaredVersions: [
      planDeclaredVersion(base),
      opponentPlan === null ? undefined : planDeclaredVersion(opponentPlan),
    ],
  })
  if (versionRes.errors.length > 0) throw new Error(`版本断言失败（fail-fast）：\n- ${versionRes.errors.join("\n- ")}`)
  const { gameVersion, warnings: versionWarnings } = deps.resolveBatchGameVersion(
    parseGameVersion(versionRes.configCandidate ?? undefined),
    parseGameVersion(versionRes.declared),
    { force: args.force },
  )
  for (const w of versionWarnings) console.warn(`[version warn] ${w}`)
  if (!args.allowOpponentMismatch) {
    deps.assertOpponentAlignment(base, side === 0 ? evidence.opponentDeckCode : base.context.deckCode)
    if (side === 1 && opponentPlan !== null) deps.assertOpponentAlignment(opponentPlan, base.context.deckCode)
  }

  // ── L0 读数（**恒取证据 run 目录**：段首行与结局剖面按证据链渲染，设计 §3.3 草案）──
  const evidenceRun = await deps.loadOpeningOutcomeRun(evidenceDir, {
    side: slot,
    plan: base as unknown as Record<string, unknown>,
  })
  for (const w of evidenceRun.warnings) console.warn(`[plan:opening-probe] 基线读数告警: ${w}`)
  if (evidenceRun.games.length === 0) {
    throw new Error(`证据目录读不出任何一局的 opening 结局读数（fail-fast）：${evidenceDir}`)
  }
  const seedBase = args.seedBase ?? (evidence.evidence.seedBase ?? evidenceRun.games[0].seed)
  console.log(
    `[plan:opening-probe] L0 读数：${evidenceRun.games.length} 局（证据目录）· planId=${base.planId} · side=${side}`
    + ` · seedBase=${seedBase} · gameVersion=${gameVersion}`,
  )

  // ── 冻结复合候选计划（--candidate-plan；只读加载，预注册身份之前）────────
  interface FrozenCandidateLoaded {
    sourceFile: string
    sha256: string
    plan: AnyGamePlanV1V2
    planId: string
    parentPlanId: string | null
    diff: PlanDiffEntry[]
    diffSummary: Record<string, number>
    openingFirstDefId: number | null
    /** D3：可复现 op 组 / 不可复现阻塞项（atomicExpressible=false ⇒ 永远提交不出该 planId） */
    atomicExpressible: boolean
    ops?: readonly unknown[]
    /** P1-7：canonical ops 组摘要（服务端 payload 的 `candidateOpsSha256` 来源） */
    opsSha256?: string
    /** P1-7：服务端 payload 的 predictions 半边（候选改了 predictions 时才有） */
    predictions?: GamePlanV1["predictions"]
    opsBlockers: readonly string[]
  }
  const frozenCandidates: FrozenCandidateLoaded[] = []
  const frozenCandidatePaths = args.candidatePlanFiles !== undefined && args.candidatePlanFiles.length > 0
    ? args.candidatePlanFiles
    : (args.candidatePlanFile == null ? [] : [args.candidatePlanFile])
  for (const rawCandidatePath of frozenCandidatePaths) {
    const candidatePath = resolve(rawCandidatePath)
    let bytes: Buffer
    try {
      bytes = await readFile(candidatePath)
    } catch (e) {
      throw new Error(`冻结候选计划不可读（fail-fast）：${candidatePath}（${e instanceof Error ? e.message : String(e)}）`)
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    try {
      JSON.parse(bytes.toString("utf-8")) as unknown
    } catch (e) {
      throw new Error(`冻结候选计划不是合法 JSON（fail-fast）：${candidatePath}（${e instanceof Error ? e.message : String(e)}）`)
    }
    const candidatePlan = await deps.loadPlanWithValidation(candidatePath)
    const declaredPlanId = typeof candidatePlan.planId === "string" ? candidatePlan.planId : null
    if (declaredPlanId === null || declaredPlanId === "") {
      throw new Error(`冻结候选计划缺声明 planId（fail-fast）：${candidatePath}`)
    }
    const recomputed = computePlanId(candidatePlan as never)
    if (declaredPlanId !== recomputed) {
      throw new Error(
        `冻结候选计划 planId=${declaredPlanId} 与当前内容寻址重算 ${recomputed} 不一致（fail-fast；候选计划必须新鲜）`,
      )
    }
    if (candidatePlan.parentPlanId !== base.planId) {
      throw new Error(
        `冻结候选计划 parentPlanId=${String(candidatePlan.parentPlanId)} ≠ base planId=${base.planId}（fail-fast；候选必须是本实验 base 的子代）`,
      )
    }
    if (candidatePlan.context.deckCode !== base.context.deckCode) {
      throw new Error(`冻结候选计划 deckCode 与 base 不一致（fail-fast；跨牌表候选不接受）`)
    }
    if (candidatePlan.context.gameVersion !== gameVersion) {
      throw new Error(
        `冻结候选计划 gameVersion=${String(candidatePlan.context.gameVersion)} ≠ 本次 run ${gameVersion}（fail-fast）`,
      )
    }
    const openingOf = (candidatePlan.opening ?? {}) as { chooseActive?: { characterDefId?: number }[] }
    const openingFirstDefId = openingOf.chooseActive?.[0]?.characterDefId ?? null
    const diff = planContentDiffOf(base, candidatePlan)
    if (frozenCandidates.some((candidate) => candidate.planId === declaredPlanId)) {
      throw new Error(`冻结候选计划 planId=${declaredPlanId} 重复（候选集合里同一 planId 只能出现一次；同内容 = 同候选）`)
    }
    // D3：机械派生 canonical 原子 op 组（或点名不可复现的阻塞项）。报告/prompt 用它复现整包，
    // 而不是让模型从可能被截断的 leaf diff 猜。D1 的 128 op 上限在这里生效。
    const expressibility = compositeExpressibilityOf(base as never, candidatePlan as never)
    // P1-7：把派生 op 组过一遍 patch 解析器再落报告/摘要（服务端 payload 存的必须就是
    // 提交时会应用的那一组；hash 与 reflect 侧的 `patchOpsSha256Of(parsedOps)` 同源）。
    const parsedOps = expressibility.ok
      ? parsePlanPatchCommand(
        {
          ops: expressibility.ops,
          ...(expressibility.predictions !== undefined ? { predictions: expressibility.predictions } : {}),
        },
        { maxOps: MAX_ATOMIC_SET_OPS },
      )
      : null
    const payloadOps = parsedOps !== null && parsedOps.ok ? parsedOps.cmd.ops : undefined
    const payloadPredictions = parsedOps !== null && parsedOps.ok ? (parsedOps.cmd.predictions as GamePlanV1["predictions"] | undefined) : expressibility.predictions
    const loaded: FrozenCandidateLoaded = {
      sourceFile: candidatePath,
      sha256,
      plan: candidatePlan,
      planId: declaredPlanId,
      parentPlanId: candidatePlan.parentPlanId ?? null,
      diff,
      diffSummary: planDiffSummaryOf(diff),
      openingFirstDefId,
      atomicExpressible: expressibility.ok,
      ...(payloadOps !== undefined ? { ops: payloadOps } : {}),
      ...(payloadOps !== undefined ? { opsSha256: patchOpsSha256Of(payloadOps) } : {}),
      ...(payloadOps !== undefined && payloadPredictions !== undefined ? { predictions: payloadPredictions } : {}),
      opsBlockers: [
        ...expressibility.blockers.map(formatCompositeBlockerOf),
        ...(parsedOps !== null && !parsedOps.ok ? [`patch-rejected @ $: derived ops were rejected by the patch parser: ${parsedOps.errors.join(" | ")}`] : []),
      ],
    }
    frozenCandidates.push(loaded)
    console.log(
      `[plan:opening-probe] 冻结复合候选：planId=${declaredPlanId} parent=${String(loaded.parentPlanId)}`
      + ` sha256=${sha256.slice(0, 16)}… diff=${diff.length} 处（${Object.entries(loaded.diffSummary).map(([k, v]) => `${k}:${v}`).join(",")}）`,
    )
  }

  // ── 预注册闸（冻结端点/候选/身份；**跑任何一局之前**逐项校验）──────────────
  let prereg: OpeningProbePreregV1 | null = null
  let preregSha256: string | null = null
  if (args.preregFile !== null) {
    const preregPath = resolve(args.preregFile)
    let rawText: string
    try {
      rawText = await readFile(preregPath, "utf-8")
    } catch (e) {
      throw new Error(`预注册文件不可读（fail-fast）：${preregPath}（${e instanceof Error ? e.message : String(e)}）`)
    }
    preregSha256 = createHash("sha256").update(rawText).digest("hex")
    let parsedRaw: unknown
    try {
      parsedRaw = JSON.parse(rawText) as unknown
    } catch (e) {
      throw new Error(`预注册文件不是合法 JSON（fail-fast）：${preregPath}（${e instanceof Error ? e.message : String(e)}）`)
    }
    const parsed = parseOpeningProbePrereg(parsedRaw)
    if (parsed.prereg === null) {
      throw new Error(`预注册文件形态非法（fail-fast）：\n- ${parsed.errors.join("\n- ")}`)
    }
    const mismatches = preregRunMismatchErrorsOf(parsed.prereg, {
      sections: args.sections,
      planId: base.planId,
      opponentPlanId: opponentPlan === null ? null : opponentPlan.planId,
      gameVersion,
      seedBase,
      games: args.games,
      candidateArmGames: args.games,
      alpha: args.alpha,
      reuseBaseline: args.reuseBaseline,
      maxCandidates: args.maxCandidates,
      frozenPlan: frozenCandidates.length === 1
        ? { fileSha256: frozenCandidates[0]!.sha256, planId: frozenCandidates[0]!.planId, parentPlanId: frozenCandidates[0]!.parentPlanId }
        : null,
      ...(frozenCandidates.length === 0 ? {} : {
        frozenPlans: frozenCandidates.map((candidate) => ({
          fileSha256: candidate.sha256,
          planId: candidate.planId,
          parentPlanId: candidate.parentPlanId,
        })),
      }),
    })
    if (mismatches.length > 0) {
      throw new Error(
        `预注册 × 本次 run 身份不匹配（fail-fast，未跑任何一局）：\n- ${mismatches.join("\n- ")}`
        + `\n（预注册 sha256=${preregSha256}；端点不因结果更换，身份不符只能改 run 或新开预注册）`,
      )
    }
    prereg = parsed.prereg
    // P1-5 复核修复：预注册冻结了 candidatePlans ⇒ 本 run 必须**全量**运行这些候选。
    // 逐候选分开跑的设计（每个 run 只冻结一个 frozenPlan）请改用 candidateLadders 声明阶梯。
    if (prereg.candidatePlans !== undefined) {
      const missing = prereg.candidatePlans.filter(
        (declared) => !frozenCandidates.some((candidate) => candidate.planId === declared.planId && candidate.sha256 === declared.sha256),
      )
      if (missing.length > 0) {
        throw new Error(
          `预注册冻结了 ${prereg.candidatePlans.length} 个候选计划，本次 run 只给了 ${frozenCandidates.length} 个（缺 ${missing.map((plan) => plan.planId).join(", ")}）`
          + "：候选集合必须全量运行，否则多重比较的分母与会话不一致；逐候选分开跑请改用单条 frozenPlan + candidateLadders 的独立阶梯设计",
        )
      }
    }
    console.log(
      `[plan:opening-probe] 预注册已冻结：${prereg.experimentId}/${prereg.unitId} · sha256=${preregSha256}`
      + ` · 主端点 ${prereg.primary.endpoint} (${prereg.primary.preferred}) · 候选 chooseActive->${prereg.candidate.defId}`
      + (prereg.phase === undefined
        ? ""
        : ` · phase=${prereg.phase}${prereg.phase === "confirmation" ? "（确认期 0 LLM）" : "（探索期允许多轮修订）"}`),
    )
  }

  // ── 候选（预注册指定 = 恰好 1 个；否则机械枚举）──────────────────────────
  const candidates: OpeningCandidateSpec[] = []
  if (frozenCandidates.length > 0) {
    if (!args.sections.includes("chooseActive")) {
      throw new Error(`--candidate-plan 目前只支持 chooseActive 节（得到 --sections ${args.sections.join(",")}）`)
    }
    const currentFirst = evidenceRun.currentOpening.chooseActiveDefIds[0] ?? null
    for (const frozenCandidate of frozenCandidates) {
      const candidatePlan = frozenCandidate.plan
      const first = frozenCandidate.openingFirstDefId
      if (first === null) throw new Error(`冻结候选计划的 opening.chooseActive 为空（fail-fast）：${frozenCandidate.sourceFile}`)
      if (first === currentFirst) {
        throw new Error(`冻结候选计划 ${frozenCandidate.planId} 的首发 ${first} 等于 base 首发（no-op，flip 恒 0，拒绝运行）`)
      }
      if (!evidenceRun.deckCharacterDefIds.includes(first)) {
        throw new Error(`冻结候选首发 ${first} 不在证据 run 的牌组角色里（${evidenceRun.deckCharacterDefIds.join(",")}；fail-fast）`)
      }
      // 单候选预注册的 `candidate.defId` 只对单候选 run 有约束；多候选集合由 candidatePlans 冻结
      if (prereg !== null && frozenCandidates.length === 1 && prereg.candidate.defId !== first) {
        throw new Error(
          `冻结候选首发 ${first} ≠ 预注册 candidate.defId=${prereg.candidate.defId}（fail-fast；候选集合已冻结）`,
        )
      }
      const opening = (candidatePlan.opening ?? {}) as Record<string, unknown>
      const entries = opening.chooseActive
      if (!Array.isArray(entries)) throw new Error(`冻结候选计划缺 opening.chooseActive 数组（fail-fast）：${frozenCandidate.sourceFile}`)
      candidates.push({
        section: "chooseActive",
        label: `frozen-${frozenCandidate.planId}`,
        value: `frozen composite plan ${frozenCandidate.planId}`,
        entries: entries as unknown[],
        reason: `frozen composite candidate plan ${frozenCandidate.planId} (parent ${String(frozenCandidate.parentPlanId)}): the whole plan is the candidate arm, not a revise_opening field replacement`,
        frozenPlan: {
          sourceFile: frozenCandidate.sourceFile,
          sha256: frozenCandidate.sha256,
          planId: frozenCandidate.planId,
          parentPlanId: frozenCandidate.parentPlanId,
          diff: frozenCandidate.diff,
          diffSummary: frozenCandidate.diffSummary,
          atomicExpressible: frozenCandidate.atomicExpressible,
          ...(frozenCandidate.ops !== undefined ? { ops: frozenCandidate.ops } : {}),
          ...(frozenCandidate.opsSha256 !== undefined ? { opsSha256: frozenCandidate.opsSha256 } : {}),
          ...(frozenCandidate.predictions !== undefined ? { predictions: frozenCandidate.predictions } : {}),
          opsBlockers: frozenCandidate.opsBlockers,
        },
      })
      console.log(`[plan:opening-probe] 冻结复合候选 ${`frozen-${frozenCandidate.planId}`}（整份计划直接作候选臂）`)
    }
  } else if (args.candidate !== null) {
    const cab = parseCandidateArg(args.candidate)
    if (!args.sections.includes(cab.section)) {
      throw new Error(`--candidate 的节 ${cab.section} 不在 --sections ${args.sections.join(",")} 内（fail-fast）`)
    }
    if (prereg !== null && prereg.candidate.defId !== cab.defId) {
      throw new Error(
        `--candidate defId=${cab.defId} ≠ 预注册 candidate.defId=${prereg.candidate.defId}（fail-fast；候选集合已冻结）`,
      )
    }
    const currentFirst = evidenceRun.currentOpening.chooseActiveDefIds[0] ?? null
    if (currentFirst === cab.defId) {
      throw new Error(`--candidate chooseActive:${cab.defId} 等于基线当前首发（no-op，flip 恒 0，拒绝运行）`)
    }
    if (!evidenceRun.deckCharacterDefIds.includes(cab.defId)) {
      throw new Error(
        `--candidate chooseActive:${cab.defId} 不在证据 run 的牌组角色里（${evidenceRun.deckCharacterDefIds.join(",")}；fail-fast）`,
      )
    }
    const spec = chooseActiveCandidateSpecOf(base as unknown as Record<string, unknown>, cab.defId)
    if (spec === null) throw new Error(`计划缺 opening.chooseActive，构造不出 candidates（fail-fast）`)
    candidates.push(spec)
    console.log(`[plan:opening-probe] 预注册指定候选 ${spec.label}（恰好 1 个，不做机械枚举）`)
  } else {
    for (const section of args.sections) {
      candidates.push(...enumerateOpeningCandidates({
        section,
        plan: base as unknown as Record<string, unknown>,
        deckCharacterDefIds: evidenceRun.deckCharacterDefIds,
        maxCandidates: args.maxCandidates,
      }))
      if (candidates.length >= args.maxCandidates) break
    }
  }
  const candidateSource: NonNullable<OpeningProbeReport["candidateSource"]> = frozenCandidates.length > 0
    ? "frozen-composite-plan"
    : args.candidate !== null
      ? "prereg-override"
      : "mechanical-enumeration"
  const capped = frozenCandidates.length > 0 || args.candidate !== null ? candidates : candidates.slice(0, args.maxCandidates)
  if (capped.length === 0) {
    // 可诊断的无授权状态：落阻塞记录（不是报告、不是强度/健康结论），再 fail-fast。
    const detail = `no mechanically enumerable opening candidate within the pre-registered limit ${args.maxCandidates} for sections ${args.sections.join(",")}`
      + ` (deck characters ${evidenceRun.deckCharacterDefIds.join(",")}, current opening.chooseActive [${evidenceRun.currentOpening.chooseActiveDefIds.join(",")}])`
    await mkdir(outDir, { recursive: true })
    const blocked = openingProbeBlockedRecordOf({
      reason: "no-candidate",
      detail,
      side,
      planId: base.planId,
      seedBase,
      seeds: evidenceRun.games.map((game) => game.seed),
      sections: args.sections,
      maxCandidates: args.maxCandidates,
    })
    const blockedPath = join(outDir, OPENING_PROBE_BLOCKED_FILE)
    await writeFile(blockedPath, `${JSON.stringify(blocked, null, 2)}\n`, "utf-8")
    throw new OpeningProbeNoCandidateError(
      `机械枚举不出任何候选（省缺/上限 ${args.maxCandidates}）：--sections=${args.sections.join(",")}`
      + `；牌组角色 ${evidenceRun.deckCharacterDefIds.join(",")}，当前 opening.chooseActive `
      + `[${evidenceRun.currentOpening.chooseActiveDefIds.join(",")}]（已落 ${OPENING_PROBE_BLOCKED_FILE}，未落报告）`,
      blockedPath,
    )
  }
  // P1-8 种子语义：一个 run 里测多个候选 ⇒ 它们共享本 run 的唯一阶梯（同一 base 的配对 /
  // common random numbers）。这必须是**显式声明**的配对方式；声明 independent（缺省）的
  // 单元要求每个候选用不重叠的阶梯（逐候选分开跑），不能在同一个 run 里混跑。
  if (capped.length > 1 && prereg !== null && prereg.candidateSeedPairing !== "shared-crn") {
    throw new Error(
      `多候选 run（${capped.length} 个）共享同一 seedBase=${seedBase}，属于 shared-crn 配对；`
      + `预注册的 candidateSeedPairing=${prereg.candidateSeedPairing ?? "independent（缺省）"}（要求候选阶梯互不重叠，逐候选分开跑）。`
      + "如要在一个 run 里比较多个候选，请在预注册里显式声明 candidateSeedPairing=shared-crn。",
    )
  }
  console.log(`[plan:opening-probe] 候选 ${capped.length} 个（${candidateSource}）：${capped.map((c) => c.label).join(", ")}`)

  // ── 提前建目录（全部 fail-fast 守卫之后）──
  await mkdir(runsRoot, { recursive: true })
  await mkdir(configsRoot, { recursive: true })
  await mkdir(plansRoot, { recursive: true })

  // 基线臂计划落盘（configs 里的 planFile 必须指向真实文件，臂才逐字节可复跑）
  const basePlanPath = join(plansRoot, "base.json")
  await writeFile(basePlanPath, `${JSON.stringify(base, null, 2)}\n`, "utf-8")

  const runOne = async (label: string, armPlan: AnyGamePlanV1V2, armPlanPath: string): Promise<{
    dir: string
    summary: PlanBatchSummary
  }> => {
    const dir = join(runsRoot, label)
    const cfg = deps.gateBatchConfigOf({
      planFile: side === 0 ? armPlanPath : (evidence.opponentPlanFile ?? ""),
      opponentPlanFile: side === 0 ? evidence.opponentPlanFile : armPlanPath,
      opponentDeckCode: side === 0 ? evidence.opponentDeckCode as string : armPlan.context.deckCode,
      games: args.games,
      seedBase,
      concurrency: args.concurrency,
      outDir: dir,
      gameVersion,
      traceSignatures: args.traceSignatures,
      ...(args.force ? { force: true } : {}),
    })
    await writeFile(join(configsRoot, `${label}.json`), `${JSON.stringify(cfg, null, 2)}\n`, "utf-8")
    console.log(
      `[plan:opening-probe] ${label} 臂：side=${side} × ${args.games} 局（seedBase=${seedBase}, alternateFirstPlayer, trace=${args.traceSignatures}）`,
    )
    const main = await deps.runPlanBatch({
      plan: side === 0 ? armPlan : (opponentPlan as AnyGamePlanV1V2),
      ...(side === 0 ? { planFilePath: armPlanPath } : {}),
      opponent: side === 0
        ? opponentPlan === null ? { type: "baseline" } : { type: "plan", plan: opponentPlan }
        : { type: "plan", plan: armPlan },
      opponentDeckCode: cfg.opponentDeckCode,
      games: args.games,
      seedBase,
      alternateFirstPlayer: true,
      outDir: dir,
      concurrency: args.concurrency,
      gameVersion,
      traceSignatures: args.traceSignatures,
      onGameDone: (line) => console.log(`  [${label}] ${line}`),
    })
    return { dir, summary: main }
  }

  // ── 基线臂（L1 的对照；默认**另跑一批**同 seedBase，与设计 §3.2 步骤 2 / §4.2 的实测形态一致）──
  const fileSide = side
  let baselineArm: OpeningOutcomeRun
  let baselineSource: OpeningProbeReport["baselineSource"]
  if (args.reuseBaseline) {
    baselineArm = evidenceRun
    baselineSource = "evidence-run"
    console.log(
      `[plan:opening-probe] 基线臂 = 证据 run 目录（--reuse-baseline：0 机时，配对数受证据局数 ${evidenceRun.games.length} 限制）`,
    )
  } else {
    const baseRun = await runOne("base", base, basePlanPath)
    baselineArm = await deps.loadOpeningOutcomeRun(baseRun.dir, {
      side: fileSide,
      plan: base as unknown as Record<string, unknown>,
    })
    baselineSource = "fresh-arm"
    for (const w of baselineArm.warnings) console.warn(`[plan:opening-probe] base 读数告警: ${w}`)
  }

  // ── 候选臂（各一批；同一 seedBase ⇒ 逐种子配对）──
  const candidateRuns = new Map<string, OpeningOutcomeRun>()
  /** label → 该臂完整计划（多候选比较的机制化差异核对用；不进报告） */
  const armPlans = new Map<string, AnyGamePlanV1V2>()
  for (const spec of capped) {
    // 冻结复合候选 = 整份计划直接作候选臂（不做 revise_opening 合并、不改 planId）；
    // 单字段候选 = 旧路径（applyPlanPatch + 重算 planId），逐字节不变。
    let armPlan: AnyGamePlanV1V2
    let armPlanPath: string
    if (spec.frozenPlan !== undefined) {
      const frozenBytes = await readFile(spec.frozenPlan.sourceFile)
      armPlanPath = join(plansRoot, `${spec.label}.json`)
      await writeFile(armPlanPath, frozenBytes)
      const copiedSha = createHash("sha256").update(await readFile(armPlanPath)).digest("hex")
      if (copiedSha !== spec.frozenPlan.sha256) {
        throw new Error(`冻结候选 ${spec.label} 的落盘副本 sha256≠冻结值（fail-fast；写盘异常）`)
      }
      const frozenOfSpec = frozenCandidates.find((candidate) => candidate.planId === spec.frozenPlan!.planId)
      if (frozenOfSpec === undefined) throw new Error(`冻结候选 ${spec.label} 的已加载计划缺失（fail-fast；内部不一致）`)
      armPlan = frozenOfSpec.plan
    } else {
      const patched = applyPlanPatch(base as unknown as GamePlanV1, {
        ops: [{
          op: "revise_opening",
          section: spec.section,
          entries: spec.entries,
          reason: spec.reason,
        }],
      })
      if (!patched.ok) {
        throw new Error(`候选 ${spec.label} 的 revise_opening 合并失败（fail-fast）：\n- ${patched.errors.join("\n- ")}`)
      }
      const patchedPlan = patched.plan as unknown as AnyGamePlanV1V2 & { planId: string; parentPlanId: string | null }
      patchedPlan.parentPlanId = base.planId
      patchedPlan.planId = computePlanId(patchedPlan)
      armPlan = patchedPlan
      armPlanPath = join(plansRoot, `${spec.label}.json`)
      await writeFile(armPlanPath, `${JSON.stringify(armPlan, null, 2)}\n`, "utf-8")
    }
    const run = await runOne(spec.label, armPlan, armPlanPath)
    const loaded = await deps.loadOpeningOutcomeRun(run.dir, {
      side: fileSide,
      plan: armPlan as unknown as Record<string, unknown>,
    })
    for (const w of loaded.warnings) console.warn(`[plan:opening-probe] ${spec.label} 读数告警: ${w}`)
    candidateRuns.set(spec.label, loaded)
    armPlans.set(spec.label, armPlan)
  }

  // ── 逐候选：flip-gate → 主端点 → 判定 ──
  const baseGames = baselineArm.games.map((g) => ({ seed: g.seed, row: g.row }))
  // P1-8：多重比较分母 = 节数 × **候选数**。预注册声明的单元候选数优先（多 run 逐候选跑时，
  // 单 run 只测 1 个候选，但阈值必须按整个 unit 的 k 收紧）；否则取本次实际检验的候选数。
  const candidatesTested = Math.max(capped.length, prereg?.candidateCount ?? 1)
  const alphaAdjusted = args.alpha / (OPENING_PROBE_SECTIONS.length * candidatesTested)
  const readings: OpeningProbeCandidateReading[] = []
  let strength: OpeningProbeReport["strengthReadout"] = { endpoint: "winner", n: 0, meanHalfScore: null, sd: null, mde80HalfScore: null }
  for (const spec of capped) {
    const run = candidateRuns.get(spec.label)
    if (run === undefined) continue
    const candGames = run.games.map((g) => ({ seed: g.seed, row: g.row }))
    // 预注册通道：本次 run 的端点表 = 冻结的预注册表（缺省 = 写死的旧表，逐字节不变）
    const sectionEndpoints: OpeningSectionEndpoints = prereg !== null && prereg.section === spec.section
      ? { section: spec.section, primary: prereg.primary, secondary: prereg.secondary }
      : OPENING_PRIMARY_ENDPOINTS[spec.section]
    // flip-gate：chooseActive/mulligan 用 trace 的决策身份逐种子比对；
    // reroll 在 trace 里不可度量 ⇒ 退化为计划级 keepElements 身份（按构造成立，明写在报告里）
    const flipGateResolved = spec.section === "reroll"
      ? planLevelFlipGateOf(
          baseGames,
          candGames,
          (baselineArm.currentOpening.reroll?.keepElements ?? []).join(","),
          (((run.plan?.opening as Record<string, unknown> | undefined)?.reroll as RerollRuleV1[] | undefined)?.[0]?.keepElements ?? []).join(","),
        )
      : flipGateOf(baseGames, candGames, flipKeyOf(spec.section))
    const primaryPairs = endpointPairsOf(baseGames, candGames, sectionEndpoints.primary.endpoint)
    const primary = pairedEndpointReadingOf({
      endpoint: sectionEndpoints.primary.endpoint,
      role: "primary",
      spec: sectionEndpoints.primary,
      pairs: primaryPairs.pairs,
      alpha: args.alpha,
    })
    const secondary = sectionEndpoints.secondary.map((s) => {
      const p = endpointPairsOf(baseGames, candGames, s.endpoint)
      return pairedEndpointReadingOf({ endpoint: s.endpoint, role: "secondary", spec: s, pairs: p.pairs, alpha: args.alpha })
    })
    const genericEndpoints = sectionEndpoints.secondary
      .map((spec) => spec.endpoint)
      .filter((endpoint) => isGenericMechanicEndpointKey(endpoint))
    const verdict = mechanismVerdictOf({ flipGate: flipGateResolved, primary, alpha: args.alpha, candidatesTested })
    if (primaryPairs.dropped > 0) {
      warnings.push(`${spec.label}：主端点 ${sectionEndpoints.primary.endpoint} 有 ${primaryPairs.dropped} 个种子缺读数（已剔除，不进符号检验分母）`)
    }
    if (spec.section === "reroll") {
      warnings.push(`${spec.label}：reroll 的 flip 判据是**计划级** keepElements（trace 的 rerollDice 条目不记实际重掷的骰子，决策翻转不可度量）`)
    }
    const winnerPairs = endpointPairsOf(baseGames, candGames, "winner")
    // 强度通道的零信息自证：取**第一个**候选的胜负配对（每候选 n 相同，只作上下文）
    if (readings.length === 0) strength = strengthReadoutOf(winnerPairs.pairs)
    readings.push({
      section: spec.section,
      label: spec.label,
      value: spec.value,
      planId: armPlanIdOf(candidateRuns.get(spec.label)),
      runDir: deps.relativePosixPath(outDir, run.runDir),
      // 受测内容与内容摘要：route-audit 的首改闸据此把提交的 revise_opening 绑到本候选。
      entries: spec.entries,
      entriesSha256: openingEntriesSha256Of(spec.entries),
      flipGate: flipGateResolved,
      primary,
      secondary,
      verdict: verdict.verdict,
      favourableToCandidate: primary.favourableToCandidate,
      verdictReason: verdict.reason,
      mechanicFacts: mechanicFactsCoverageOf(run.games, genericEndpoints),
      ...(spec.frozenPlan === undefined ? {} : {
        frozenPlan: {
          file: deps.relativePosixPath(outDir, spec.frozenPlan.sourceFile),
          sha256: spec.frozenPlan.sha256,
          planId: spec.frozenPlan.planId,
          parentPlanId: spec.frozenPlan.parentPlanId,
          diff: spec.frozenPlan.diff,
          diffSummary: spec.frozenPlan.diffSummary,
          ...(spec.frozenPlan.atomicExpressible === undefined ? {} : { atomicExpressible: spec.frozenPlan.atomicExpressible }),
          ...(spec.frozenPlan.ops === undefined ? {} : { ops: spec.frozenPlan.ops }),
          ...(spec.frozenPlan.opsSha256 === undefined ? {} : { opsSha256: spec.frozenPlan.opsSha256 }),
          ...(spec.frozenPlan.predictions === undefined ? {} : { predictions: spec.frozenPlan.predictions }),
          ...(spec.frozenPlan.opsBlockers === undefined ? {} : { opsBlockers: spec.frozenPlan.opsBlockers }),
        },
      }),
    })
    console.log(
      `[plan:opening-probe] ${spec.label}: flip ${flipGateResolved.flipped}/${flipGateResolved.total}`
      + ` · 主端点 ${primary.endpoint} Δmean=${primary.mean === null ? "n/a" : primary.mean.toFixed(2)}`
      + ` (+${primary.pos}/-${primary.neg}/=${primary.zero}, p=${primary.pOneSided.toFixed(4)}) ⇒ ${verdict.verdict}`,
    )
  }

  // 报告 seeds = **实际可读**的证据种子（预注册阶梯的非空子集即可）。当证据目录只剩抽样
  // 保留的少数局（例如 storage 2/8 裁剪之后再补跑探针），如实低 n；配对 n 由逐候选 pairs
  // 自行决定，机制闸的 p/α 门槛不会因低 n 放行。
  // 低 n 警告只按**证据阶梯**比较：分母 = 证据 run 的 summary.games（预注册证据局数，裁剪后
  // summary 照旧保留），不是候选臂的 `--games`。候选臂局数只决定每臂跑多少 seed，配对 n 由
  // 可读证据子集与候选臂 seed 的交集决定——两者分开描述，完整 8/8 时不得告警。
  const evidenceSummary = isRecord(artifacts.summary) ? artifacts.summary : null
  const preRegisteredEvidenceGames = evidenceSummary !== null
    && typeof evidenceSummary.games === "number"
    && Number.isInteger(evidenceSummary.games)
    && evidenceSummary.games > 0
    ? evidenceSummary.games
    : evidenceRun.games.length
  if (evidenceRun.games.length < preRegisteredEvidenceGames) {
    warnings.push(
      `only ${evidenceRun.games.length}/${preRegisteredEvidenceGames} pre-registered evidence seeds are readable in the evidence run`
      + ` (storage sampling already pruned unretained games); candidate arms ran ${args.games} seeds each,`
      + ` so each candidate's paired n is bounded by the readable subset`
      + ` — a probe-enabled run should read the full ladder before the 2/8 archival`,
    )
  }
  const preregRecord: OpeningProbePreregRecord | null = prereg === null || preregSha256 === null || args.preregFile === null
    ? null
    : {
        schema: prereg.schema,
        experimentId: prereg.experimentId,
        unitId: prereg.unitId,
        file: deps.relativePosixPath(outDir, resolve(args.preregFile)),
        sha256: preregSha256,
        frozen: [
          "section",
          "primary",
          "secondary",
          "candidate",
          "planId",
          "opponentPlanId",
          "opponentKind",
          "gameVersion",
          "seedBase",
          "games",
          "alpha",
          "stopRule",
          "humanHypothesis",
          ...(prereg.phase === undefined ? [] : ["phase"]),
          ...(prereg.explorationSeeds === undefined ? [] : ["explorationSeeds"]),
          ...(prereg.candidateCount === undefined ? [] : ["candidateCount"]),
          ...(prereg.candidatePlans === undefined ? [] : ["candidatePlans"]),
          ...(prereg.candidateLadders === undefined ? [] : ["candidateLadders"]),
          ...(prereg.candidateSeedPairing === undefined ? [] : ["candidateSeedPairing"]),
        ],
        planId: prereg.planId,
        opponentPlanId: prereg.opponentPlanId,
        opponentKind: prereg.opponentKind,
        gameVersion: prereg.gameVersion,
        seedBase: prereg.seedBase,
        games: prereg.games,
        alpha: prereg.alpha,
        primary: prereg.primary,
        secondary: prereg.secondary,
        candidate: prereg.candidate,
        stopRule: prereg.stopRule,
        humanHypothesis: prereg.humanHypothesis,
        ...(prereg.phase === undefined ? {} : { phase: prereg.phase }),
        ...(prereg.explorationSeeds === undefined ? {} : { explorationSeeds: prereg.explorationSeeds }),
        ...(prereg.candidateCount === undefined ? {} : { candidateCount: prereg.candidateCount }),
        ...(prereg.candidatePlans === undefined ? {} : { candidatePlans: prereg.candidatePlans }),
        ...(prereg.candidateLadders === undefined ? {} : { candidateLadders: prereg.candidateLadders }),
        ...(prereg.candidateSeedPairing === undefined ? {} : { candidateSeedPairing: prereg.candidateSeedPairing }),
      }
  if (preregRecord !== null) {
    warnings.push(
      `endpoint provenance = prereg (${preregRecord.experimentId}/${preregRecord.unitId}, sha256 ${preregRecord.sha256}): `
      + "the primary/secondary endpoints and the single candidate were frozen before any probe game; "
      + "this run's alpha/3 threshold is unchanged",
    )
  }
  const report: OpeningProbeReport = {
    version: OPENING_PROBE_SCHEMA,
    runDir: deps.relativePosixPath(outDir, evidenceDir),
    side,
    planFile: deps.relativePosixPath(outDir, planFile),
    planId: base.planId,
    gameVersion,
    seedBase,
    games: args.games,
    seeds: evidenceRun.games.map((g) => g.seed),
    sections: args.sections,
    currentOpening: evidenceRun.currentOpening,
    opponentPlanId: opponentPlan === null ? null : opponentPlan.planId,
    opponentDeckCode: evidence.opponentDeckCode,
    endpointProvenance: prereg === null ? "code-default" : "prereg",
    candidateSource,
    ...(preregRecord === null ? {} : { prereg: preregRecord }),
    ...(prereg?.phase === undefined ? {} : { phase: prereg.phase, llmSessions: 0 as const }),
    baseline: {
      profile: baselineProfileOf(evidenceRun.games.map((g) => g.row)),
      coverage: evidenceRun.coverage,
    },
    candidates: readings,
    endpointsTested: readings.length,
    candidatesTested,
    baselineSource,
    alpha: args.alpha,
    alphaAdjusted,
    mde: readings.length === 0
      ? null
      : signTestMdeOf(Math.max(...readings.map((reading) => reading.primary.n)), alphaAdjusted),
    mechanicFacts: {
      evidence: mechanicFactsCoverageOf(evidenceRun.games, []),
      candidates: Object.fromEntries(
        readings.map((reading) => [reading.label, reading.mechanicFacts ?? mechanicFactsCoverageOf([], [])]),
      ),
    },
    ...(candidatesTested > 1 ? { selectionBias: OPENING_SELECTION_BIAS_NOTE } : {}),
    strengthReadout: strength,
    guards: OPENING_PROBE_GUARDS,
    warnings,
  }

  // P1-5：≥2 个候选才落比较产物（单候选 run 的既有产物形状逐字节不变）。
  const comparison = readings.length > 1
    ? openingProbeComparisonOf({
        readings,
        alpha: args.alpha,
        // 与报告同源：预注册声明的 k 可能大于本次实测候选数，阈值/MDE/未选理由必须同分母
        candidatesTested,
        plans: Object.fromEntries([...armPlans.entries()].map(([label, plan]) => [label, plan as unknown])),
      })
    : null
  const jsonPath = join(outDir, "opening-probe.json")
  const markdownPath = join(outDir, "report.md")
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  await writeFile(markdownPath, renderOpeningProbeMarkdown(report, comparison), "utf-8")
  let comparisonPath: string | undefined
  if (comparison !== null) {
    comparisonPath = join(outDir, "comparison.json")
    await writeFile(comparisonPath, `${JSON.stringify(comparison, null, 2)}\n`, "utf-8")
    console.log(`[plan:opening-probe] 多候选比较：${comparisonPath}（k=${comparison.threshold.candidates}，阈值 α/(3k)=${comparison.threshold.threshold.toFixed(4)}）`)
  }
  if (args.sidecarPath !== null) {
    const p = resolve(args.sidecarPath)
    await mkdir(resolve(p, ".."), { recursive: true })
    await writeFile(p, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
    console.log(`[plan:opening-probe] 旁档另存：${p}（plan:batch 归档为 plan.side<N>.opening-probe.json）`)
  }
  console.log(`[plan:opening-probe] ${jsonPath} + ${markdownPath}`)
  for (const r of readings) {
    console.log(`[plan:opening-probe] 结论 ${r.label}: ${r.verdict}（机制读数，**不是强度**）`)
  }
  return { report, jsonPath, markdownPath, ...(comparisonPath === undefined ? {} : { comparisonPath }) }
}

/**
 * 纯函数：通用机制事实覆盖（P1-6）。只数**真实带 facts 的局**与最高回合；
 * 没有 facts 的局在通用端点上一律 insufficient（不补 0）。
 */
function mechanicFactsCoverageOf(
  games: readonly { row: OpeningOutcomeRow }[],
  genericEndpoints: readonly string[],
): OpeningProbeMechanicFactsCoverage {
  const facts = games
    .map((game) => game.row.mechanics?.facts)
    .filter((value): value is NonNullable<typeof value> => value !== undefined)
  return {
    games: games.length,
    factsGames: facts.length,
    maxRound: facts.length === 0 ? null : facts.reduce((max, value) => Math.max(max, value.maxRound), 0),
    genericEndpoints: [...genericEndpoints],
  }
}

/** 臂计划 id（读数报告用；取该臂归档的 plan.side<N>.json） */
function armPlanIdOf(run: OpeningOutcomeRun | undefined): string {
  return run?.planId ?? "?"
}

/**
 * CLI 薄壳：解析参数 → 跑闸。**exit 契约**（driver 据此分类，不解析中文文案）：
 * - `0` = 报告已落盘（`opening-probe.json`，可能含 `no-shift` / `no-flip` / `insufficient` 候选）；
 * - `2` = **无机械候选**：`opening-probe.blocked.json`（`reason=no-candidate`）已落盘，
 *   没有报告、没有判定；这是可诊断的无授权状态，不是失败结论；
 * - `1` = 其它 fail-fast（证据推导 / 版本 / 跨牌表 / 配对 / 写盘）。
 */
export async function runOpeningProbeCli(argv: readonly string[], deps: OpeningProbeDeps = DEFAULT_OPENING_PROBE_DEPS): Promise<number> {
  const args = parseOpeningProbeArgs(argv)
  try {
    await runOpeningProbe(args, deps)
    return 0
  } catch (e) {
    if (e instanceof OpeningProbeNoCandidateError) {
      console.error(`[plan:opening-probe] no-candidate: ${e.message}`)
      return 2
    }
    throw e
  }
}

async function main(): Promise<void> {
  const code = await runOpeningProbeCli(process.argv.slice(2))
  process.exitCode = code
}

/**
 * 仅当本文件被直接执行时跑 CLI（被单测 / 其他模块 import 时不跑）。
 * 与 `run-plan-gate.ts` / `run-plan-select.ts` 同一守卫写法。
 */
const isMainModule = typeof (import.meta as { main?: boolean }).main === "boolean"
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

if (isMainModule) {
  try {
    await main()
  } catch (e) {
    console.error(`[plan:opening-probe] ${e instanceof Error ? e.message : String(e)}`)
    process.exitCode = 1
  }
}
