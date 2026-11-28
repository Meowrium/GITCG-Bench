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
 * opening-prereg — **单单元端点预注册**（纯函数、零 IO）。
 *
 * 用途：`plan:opening-probe` 的默认主端点表（`OPENING_PRIMARY_ENDPOINTS`）是逐节写死的；
 * 某些真实实验（人类先验假设）需要一个**先冻结、后运行**的单元级端点集：
 * 主端点可能是"累计到 R3 的伤害"或"R2–R3 的冻结触发数"这类机制读数，而默认表只覆盖
 * R1 的 dealtR1。本模块把这份冻结声明变成可校验的数据结构：
 *
 * - 端点、方向、候选、种子、局数、alpha、对手 planId、计划 planId、gameVersion、停止规则
 *   全部写在预注册文件里；
 * - 探针在**跑任何一局之前**逐项比对命令行/证据目录/计划文件的身份，任何不符 ⇒ fail-fast；
 * - 报告记录预注册文件的 sha256 与全部冻结字段 ⇒ 事后无法把端点换成"更好看的那个"。
 *
 * 纪律（写进报告与测试）：
 * 1. 预注册文件的 sha256 是冻结凭据；端点集合不得在结果出来后替换；
 * 2. `alpha` 的 Bonferroni 分母是**预注册的 3 节 × 候选数 k**（`candidateCount`，缺省 1）：
 *    阈值 = α/(3k)，候选越多门槛越紧；单单元预注册不降低显著性门槛（不放宽）；
 * 3. 预注册只替代**本次 run 的端点表**，不改变 `plan:opening-probe` 的缺省行为
 *    （无 `--prereg` 时逐字节保持旧主端点表）。
 * 4. 两阶段（P0-2）：`phase=exploration` 允许多候选、多轮修订（每次修订 = 新预注册 + 新 run）；
 *    `phase=confirmation` 必须在跑任何确认种子前声明 `explorationSeeds`，且确认种子与探索种子
 *    不相交 —— 看过的种子与结果不得用于确认。缺省 `phase` 键 = 旧单阶段，不加任何新约束。
 */

import type { OpeningSectionName } from "./opening-outcome.js"
import {
  isOpeningEndpointKey,
  OPENING_PROBE_SECTIONS,
  type OpeningEndpointKey,
  type OpeningEndpointPreference,
  type OpeningEndpointSpec,
} from "./opening-probe.js"

/** 预注册文件 schema（改动即口径断点） */
export const OPENING_PREREG_SCHEMA = "opening-probe-prereg/1"

/**
 * 实验阶段（P0-2 两阶段流程）：
 * - `exploration`：同一 unit 允许多候选、多轮修订，模型可看 probe 读数；产物标 `phase=exploration`；
 * - `confirmation`：在跑任何确认种子之前冻结候选字节、预注册与全新种子阶梯；确认 probe 零 LLM。
 *
 * 缺省（无 `phase` 键）= 旧单阶段，行为逐字节不变。
 */
export const OPENING_PREREG_PHASES = ["exploration", "confirmation"] as const
export type OpeningPreregPhase = (typeof OPENING_PREREG_PHASES)[number]

/** 纯函数：种子阶梯（seedBase..seedBase+games-1） */
export function seedLadderOf(seedBase: number, games: number): number[] {
  return Array.from({ length: games }, (_, index) => seedBase + index)
}

/** 纯函数：两段种子阶梯的交集（升序、去重；空数组 = 不相交） */
export function seedOverlapOf(a: readonly number[], b: readonly number[]): number[] {
  const other = new Set(b)
  return [...new Set(a)].filter((seed) => other.has(seed)).sort((x, y) => x - y)
}

/** 一条候选种子阶梯（多候选预注册；`seeds` 由 `seedLadderOf(seedBase, games)` 展开） */
export interface OpeningSeedLadder {
  id: string
  seeds: readonly number[]
}

/**
 * 种子重叠的**类别**（P1-8 的三种语义必须分开，不能一锅判违规）：
 * - `cross-candidate`：两个**候选**的独立阶梯相交 ⇒ 违规（候选比较要用不重叠的阶梯）；
 * - `shared-crn`：两个候选**显式声明**共享同一阶梯（同一 base 的配对/CRN 设计）⇒ 不算违规，
 *   只登记（阈值 α/(3k) 仍按 k 收紧；选择偏差按相关样本读）；
 * - `exploration-confirmation`：确认期种子与探索期种子相交 ⇒ 违规（P0-2，看过的种子不得用于确认）。
 *
 * 注意**不在**这里检查第四种情况：**候选臂与它配对的 base 臂共享同一阶梯**——那是配对
 * 比较的设计所需（common random numbers，同一个 base 同一阶梯才能逐种子作差），不是重叠。
 * 把它当违规会把所有合理的配对比较误禁。
 */
export type OpeningSeedOverlapKind = "cross-candidate" | "shared-crn" | "exploration-confirmation"

/** 一处种子重叠 */
export interface OpeningSeedOverlap {
  kind: OpeningSeedOverlapKind
  aId: string
  bId: string
  aRange: string
  bRange: string
  overlap: readonly number[]
}

/** 种子阶梯审计结果（错误文案可直接进 fail-fast 清单） */
export interface OpeningSeedLadderAudit {
  ok: boolean
  overlaps: OpeningSeedOverlap[]
  issues: string[]
}

/**
 * 候选臂 ↔ base 臂共享阶梯的**设计口径**（进报告与文档；防把合理配对判成违规）：
 * 同一 base、同一 seed 阶梯上的候选臂与 base 臂是**逐种子配对**（CRN），这是配对读数
 * 的前提；"阶梯不得重叠"只约束**候选之间**与**探索/确认之间**。
 */
export const OPENING_SEED_CRN_NOTE =
  "a candidate arm and the baseline arm it is paired against share the same seed ladder by design "
  + "(common random numbers; per-seed differencing requires it) — that is NOT an overlap. "
  + "Non-overlap applies between candidates, and between exploration and confirmation seeds."

/** 纯函数：范围文案（报告/错误用） */
function seedRangeOf(seeds: readonly number[]): string {
  if (seeds.length === 0) return "[]"
  const sorted = [...seeds].sort((a, b) => a - b)
  return `${sorted[0]}..${sorted[sorted.length - 1]} (${seeds.length})`
}

/**
 * 纯函数：**种子阶梯审计**（P1-8）。
 *
 * 判据随候选的种子配对方式（`pairing`）变，两种语义必须分开：
 * - `independent`（缺省，本提案的候选比较设计）：候选各用不重叠的阶梯 ⇒ 相交即违规；
 * - `shared-crn`：候选显式共享同一阶梯（同一 base 的配对比较，common random numbers）⇒
 *   相交只登记为 `shared-crn`，不算违规。
 *
 * 无论哪种配对方式，**探索与确认**的种子相交一律违规（P0-2）。
 * 候选↔base 的共享阶梯不在入参里（base 不是候选），因此不会被误判；
 * `OPENING_SEED_CRN_NOTE` 写明这条设计口径。
 */
export function seedLadderAuditOf(input: {
  ladders: readonly OpeningSeedLadder[]
  /** 候选的种子配对方式（缺省 `independent` = 阶梯必须互不重叠） */
  pairing?: "shared-crn" | "independent"
  /** 探索期已实际跑过/展示过的种子（只有确认期需要；缺省 = 不考虑该维度） */
  explorationSeeds?: readonly number[]
}): OpeningSeedLadderAudit {
  const pairing: "shared-crn" | "independent" = input.pairing === "shared-crn" ? "shared-crn" : "independent"
  const overlaps: OpeningSeedOverlap[] = []
  const issues: string[] = []
  for (let i = 0; i < input.ladders.length; i++) {
    for (let j = i + 1; j < input.ladders.length; j++) {
      const a = input.ladders[i]!
      const b = input.ladders[j]!
      if (pairing === "shared-crn") {
        // 共享 CRN 的语义是**同一条阶梯**（同一 base、同一批种子）：只相交或不相交都不是
        // 共享 CRN，而是两个候选各自的独立阶梯（应声明 independent）。这里必须完全一致，
        // 与是否相交无关 ⇒ 先比"是否同一条"，再谈重叠。
        const sortedA = [...a.seeds].sort((x, y) => x - y)
        const sortedB = [...b.seeds].sort((x, y) => x - y)
        const identical = sortedA.length === sortedB.length && sortedA.every((seed, index) => seed === sortedB[index])
        const overlap = seedOverlapOf(a.seeds, b.seeds)
        if (identical) {
          overlaps.push({ kind: "shared-crn", aId: a.id, bId: b.id, aRange: seedRangeOf(a.seeds), bRange: seedRangeOf(b.seeds), overlap })
          continue
        }
        if (overlap.length > 0) {
          overlaps.push({ kind: "cross-candidate", aId: a.id, bId: b.id, aRange: seedRangeOf(a.seeds), bRange: seedRangeOf(b.seeds), overlap })
        }
        issues.push(
          `shared-crn 声明要求所有候选阶梯完全一致：${a.id} ${seedRangeOf(a.seeds)} ≠ ${b.id} ${seedRangeOf(b.seeds)}`
          + "（共享 CRN = 同一条 seedBase/games；阶梯互不相交或起点不同都不是共享 CRN，独立阶梯请声明 pairing=independent）",
        )
        continue
      }
      const overlap = seedOverlapOf(a.seeds, b.seeds)
      if (overlap.length === 0) continue
      const shown = overlap.slice(0, 8).join(",")
      const more = overlap.length > 8 ? `…（共 ${overlap.length} 个）` : ""
      overlaps.push({ kind: "cross-candidate", aId: a.id, bId: b.id, aRange: seedRangeOf(a.seeds), bRange: seedRangeOf(b.seeds), overlap })
      issues.push(
        `候选间种子阶梯重叠：${a.id} ${seedRangeOf(a.seeds)} ∩ ${b.id} ${seedRangeOf(b.seeds)} = ${shown}${more}`
        + "（声明为 independent 的候选比较必须用不重叠的阶梯；同一 base 的配对共享阶梯请显式声明 pairing=shared-crn）",
      )
    }
  }
  if (input.explorationSeeds !== undefined) {
    for (const ladder of input.ladders) {
      const overlap = seedOverlapOf(input.explorationSeeds, ladder.seeds)
      if (overlap.length === 0) continue
      const shown = overlap.slice(0, 8).join(",")
      const more = overlap.length > 8 ? `…（共 ${overlap.length} 个）` : ""
      overlaps.push({
        kind: "exploration-confirmation",
        aId: ladder.id,
        bId: "explorationSeeds",
        aRange: seedRangeOf(ladder.seeds),
        bRange: seedRangeOf(input.explorationSeeds),
        overlap,
      })
      issues.push(
        `确认期种子与探索期种子重叠：候选 ${ladder.id} ${seedRangeOf(ladder.seeds)} ∩ explorationSeeds ${seedRangeOf(input.explorationSeeds)} = ${shown}${more}`
        + "（看过的种子与结果不得用于确认；P0-2 要求两阶段完全隔离）",
      )
    }
  }
  return { ok: issues.length === 0, overlaps, issues }
}

/** 预注册里冻结的单一候选（本实验只支持 chooseActive 的首发替换） */
export interface OpeningPreregCandidate {
  section: OpeningSectionName
  /** 候选首发角色 defId（chooseActive） */
  defId: number
}

/** 冻结的**完整复合候选计划**身份（预注册的可选通道；与单字段 opening 候选互斥） */
export interface OpeningPreregFrozenPlan {
  /** 候选计划文件（相对仓库包根或绝对路径；只作身份记录） */
  file: string
  /** 文件字节 sha256（64 位小写 hex） */
  sha256: string
  /** 声明 planId（必须与当前内容寻址重算值一致） */
  planId: string
  /** 父代 planId（必须等于本实验 base 计划 planId） */
  parentPlanId: string
}

/**
 * 多候选整包身份（P1-5/P1-8）：每个候选用 planId + 文件字节 sha256 双重冻结。
 * 与单候选的 `frozenPlan` 互斥（多候选 run 用集合，不用单条）。
 */
export interface OpeningPreregCandidatePlanIdentity {
  planId: string
  sha256: string
}

/** 一条候选种子阶梯声明（P1-8：候选间阶梯不得重叠） */
export interface OpeningPreregCandidateLadder {
  id: string
  seedBase: number
  games: number
}

/** 预注册文件（落盘形态） */
export interface OpeningProbePreregV1 {
  schema: typeof OPENING_PREREG_SCHEMA
  /** 实验 id（进报告；与 --out 目录自证） */
  experimentId: string
  /** 单元 id（如 `A` / `B`；进报告） */
  unitId: string
  /** 本节（本实验 = chooseActive） */
  section: OpeningSectionName
  /** 预注册主端点（冻结；方向明确） */
  primary: OpeningEndpointSpec
  /** 次级/机制事实列（只描述，不参与 mechanism verdict） */
  secondary: readonly OpeningEndpointSpec[]
  /** 冻结的单一候选 */
  candidate: OpeningPreregCandidate
  /** 基线计划身份 */
  planId: string
  /** 基线计划文件（相对仓库根或绝对路径；只记录身份，不据此读盘） */
  planFile: string
  /** 对手计划身份（B 必须 = A r0；A 的镜像证据 = 自身） */
  opponentPlanId: string
  /** 对手形态（镜像自比 / 计划型），只作身份记录 */
  opponentKind: "mirror" | "plan"
  gameVersion: string
  /** 预注册种子阶梯起点（每单元 16 个种子：seedBase..seedBase+15） */
  seedBase: number
  /** 预注册局数（每单元 evidence = 候选臂 = 该值） */
  games: number
  /** 显著性水平（Bonferroni 分母 = 3 节 × 候选数 k，即 α/(3k)；k 缺省 1 ⇒ α/3） */
  alpha: number
  /** 停止规则（自由文本；进报告，便于事后核对"为什么停"） */
  stopRule: string
  /** 人类先验假设原文（只记录，不参与判定） */
  humanHypothesis: string
  /** 可选：实验阶段（缺省 = 旧单阶段；两阶段流程的冻结点与种子纪律只在声明时生效） */
  phase?: OpeningPreregPhase
  /**
   * 可选：探索期已跑过或已展示给模型的种子（**仅 `phase=confirmation`**）。
   * 确认期必填（可为空数组，表示"探索期没跑种子"）；确认种子必须与它不相交。
   * 探索期跑过的任何一局、任何展示给模型的读数都不得进入确认。
   */
  explorationSeeds?: readonly number[]
  /** 可选：冻结的完整复合候选计划身份（给定时 `--candidate-plan` 必须逐项匹配） */
  frozenPlan?: OpeningPreregFrozenPlan
  /**
   * 可选：本单元参与比较的**候选数** k（P1-8；缺省 1）。
   * 阈值 = `alpha / (3 × k)`；`candidatePlans` 给定时缺省 = 其长度。
   */
  candidateCount?: number
  /** 可选：多候选整包身份集合（≥2；与单条 `frozenPlan` 互斥） */
  candidatePlans?: readonly OpeningPreregCandidatePlanIdentity[]
  /**
   * 可选：多候选的种子配对方式（P1-8）：
   * - `independent`（缺省）= 候选各用不重叠的阶梯（本提案的比较设计）；
   * - `shared-crn` = 候选显式共享同一阶梯（同一 base 的配对比较 / 一个 run 内测多个候选）。
   * 两种方式都要对选择偏差负责；探索/确认种子相交无论如何都拒绝。
   */
  candidateSeedPairing?: "shared-crn" | "independent"
  /**
   * 可选：多候选种子阶梯（≥2，候选间互不重叠；见 `seedLadderAuditOf`）。
   * 本轮 run 自己的 `seedBase/games` 必须等于其中一条。候选↔base 共享阶梯是配对设计，
   * 不在本检查范围内（`OPENING_SEED_CRN_NOTE`）。
   */
  candidateLadders?: readonly OpeningPreregCandidateLadder[]
}

/** 解析结果：`prereg` 为 null 表示 schema/形态不合法（错误进 `errors`） */
export interface OpeningPreregParseResult {
  prereg: OpeningProbePreregV1 | null
  errors: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

function parseEndpointSpec(raw: unknown, where: string, errors: string[]): OpeningEndpointSpec | null {
  if (!isRecord(raw)) {
    errors.push(`${where}: 必须是 { endpoint, preferred, rationale } 对象`)
    return null
  }
  if (!isOpeningEndpointKey(raw.endpoint)) {
    errors.push(`${where}.endpoint: 未知端点 ${String(raw.endpoint)}（不在预注册端点闭集内）`)
    return null
  }
  const preferred = raw.preferred
  if (preferred !== "higher" && preferred !== "lower") {
    errors.push(`${where}.preferred: 必须是 higher|lower（得到 ${String(preferred)}）`)
    return null
  }
  if (!isNonEmptyString(raw.rationale)) {
    errors.push(`${where}.rationale: 必须是非空机制理由（禁止事后拟合的理由）`)
    return null
  }
  return { endpoint: raw.endpoint, preferred: preferred as OpeningEndpointPreference, rationale: raw.rationale }
}

/**
 * 纯函数：解析 + 校验预注册文件形态。
 * 只做**结构**校验；与本次 run 的身份比对见 `preregRunMismatchErrorsOf`。
 */
export function parseOpeningProbePrereg(raw: unknown): OpeningPreregParseResult {
  const errors: string[] = []
  if (!isRecord(raw)) return { prereg: null, errors: ["预注册文件不是 JSON 对象"] }
  if (raw.schema !== OPENING_PREREG_SCHEMA) {
    errors.push(`schema: 必须是 ${OPENING_PREREG_SCHEMA}（得到 ${String(raw.schema)}）`)
  }
  for (const key of ["experimentId", "unitId", "planId", "planFile", "opponentPlanId", "gameVersion", "stopRule", "humanHypothesis"] as const) {
    if (!isNonEmptyString(raw[key])) errors.push(`${key}: 必须是非空字符串`)
  }
  if (raw.section !== "chooseActive" && raw.section !== "mulligan" && raw.section !== "reroll") {
    errors.push(`section: 必须是 ${OPENING_PROBE_SECTIONS.join("|")}（得到 ${String(raw.section)}）`)
  }
  const primary = parseEndpointSpec(raw.primary, "primary", errors)
  const secondary: OpeningEndpointSpec[] = []
  if (!Array.isArray(raw.secondary)) {
    errors.push("secondary: 必须是端点数组（可为空数组）")
  } else {
    raw.secondary.forEach((item, index) => {
      const spec = parseEndpointSpec(item, `secondary[${index}]`, errors)
      if (spec !== null) secondary.push(spec)
    })
  }
  if (primary !== null && secondary.some((s) => s.endpoint === primary.endpoint)) {
    errors.push(`secondary 里重复出现主端点 ${primary.endpoint}（主/次必须互斥）`)
  }
  const seen = new Set<string>()
  for (const spec of secondary) {
    if (seen.has(spec.endpoint)) errors.push(`secondary 里端点 ${spec.endpoint} 重复`)
    seen.add(spec.endpoint)
  }
  const candidateRaw = raw.candidate
  let candidate: OpeningPreregCandidate | null = null
  if (!isRecord(candidateRaw)) {
    errors.push("candidate: 必须是 { section, defId } 对象")
  } else {
    if (candidateRaw.section !== raw.section) {
      errors.push(`candidate.section: 必须等于 section（${String(raw.section)}），得到 ${String(candidateRaw.section)}`)
    }
    if (typeof candidateRaw.defId !== "number" || !Number.isInteger(candidateRaw.defId)) {
      errors.push("candidate.defId: 必须是整数角色 defId")
    } else if (raw.section === "chooseActive") {
      candidate = { section: "chooseActive", defId: candidateRaw.defId }
    }
  }
  if (raw.section !== "chooseActive") {
    errors.push("candidate: 本预注册 schema 只支持 chooseActive 的单一首发候选（其他节请用机械枚举路径）")
  }
  if (typeof raw.seedBase !== "number" || !Number.isInteger(raw.seedBase)) errors.push("seedBase: 必须是整数")
  if (typeof raw.games !== "number" || !Number.isInteger(raw.games) || raw.games <= 0) errors.push("games: 必须是正整数")
  if (typeof raw.alpha !== "number" || !Number.isFinite(raw.alpha) || raw.alpha <= 0 || raw.alpha >= 1) {
    errors.push("alpha: 必须是 (0,1) 的显著性水平")
  }
  // 阶段声明：缺省 = 旧单阶段（无 phase 键 ⇒ 不引入任何新约束、产物不落 phase 键）
  let phase: OpeningPreregPhase | undefined
  if (raw.phase !== undefined) {
    if (raw.phase !== "exploration" && raw.phase !== "confirmation") {
      errors.push(`phase: 必须是 ${OPENING_PREREG_PHASES.join("|")}（得到 ${String(raw.phase)}）`)
    } else {
      phase = raw.phase
    }
  }
  let explorationSeeds: number[] | undefined
  if (raw.explorationSeeds !== undefined) {
    if (!Array.isArray(raw.explorationSeeds)) {
      errors.push("explorationSeeds: 必须是整数种子数组")
    } else {
      const seeds: number[] = []
      raw.explorationSeeds.forEach((seed, index) => {
        if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0) {
          errors.push(`explorationSeeds[${index}]: 必须是非负整数种子（得到 ${String(seed)}）`)
        } else if (seeds.includes(seed)) {
          errors.push(`explorationSeeds[${index}]: 种子 ${seed} 重复声明`)
        } else {
          seeds.push(seed)
        }
      })
      explorationSeeds = seeds
    }
  }
  if (phase === "confirmation" && raw.explorationSeeds === undefined) {
    errors.push("explorationSeeds: phase=confirmation 必须显式声明探索期种子（可为空数组，声明探索期未跑种子）")
  } else if ((phase === undefined || phase === "exploration") && raw.explorationSeeds !== undefined) {
    errors.push("explorationSeeds: 只在 phase=confirmation 时有效（探索期的种子由 seedBase/games 声明）")
  }
  if (
    phase === "confirmation"
    && explorationSeeds !== undefined
    && typeof raw.seedBase === "number" && Number.isInteger(raw.seedBase)
    && typeof raw.games === "number" && Number.isInteger(raw.games) && raw.games > 0
  ) {
    const overlap = seedOverlapOf(explorationSeeds, seedLadderOf(raw.seedBase, raw.games))
    if (overlap.length > 0) {
      const shown = overlap.slice(0, 8).join(",")
      errors.push(
        `explorationSeeds: 确认期种子与探索期重叠（${shown}${overlap.length > 8 ? `…（共 ${overlap.length} 个）` : ""}）；`
        + "确认期必须用全新种子阶梯，看过的种子与结果不得用于确认",
      )
    }
  }
  let frozenPlan: OpeningPreregFrozenPlan | undefined
  if (raw.frozenPlan !== undefined) {
    if (!isRecord(raw.frozenPlan)) {
      errors.push("frozenPlan: 必须是 { file, sha256, planId, parentPlanId } 对象")
    } else {
      const fp = raw.frozenPlan
      if (!isNonEmptyString(fp.file)) errors.push("frozenPlan.file: 必须是非空字符串")
      if (typeof fp.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(fp.sha256)) errors.push("frozenPlan.sha256: 必须是 64 位小写 hex")
      if (!isNonEmptyString(fp.planId)) errors.push("frozenPlan.planId: 必须是非空字符串")
      if (!isNonEmptyString(fp.parentPlanId)) errors.push("frozenPlan.parentPlanId: 必须是非空字符串")
      if (isNonEmptyString(fp.file) && typeof fp.sha256 === "string" && /^[0-9a-f]{64}$/.test(fp.sha256)
        && isNonEmptyString(fp.planId) && isNonEmptyString(fp.parentPlanId)) {
        frozenPlan = { file: fp.file, sha256: fp.sha256, planId: fp.planId, parentPlanId: fp.parentPlanId }
      }
    }
  }
  // ── P1-8 多候选：候选数 / 候选集合 / 种子阶梯 ──
  let candidatePlans: OpeningPreregCandidatePlanIdentity[] | undefined
  if (raw.candidatePlans !== undefined) {
    if (!Array.isArray(raw.candidatePlans)) {
      errors.push("candidatePlans: 必须是 { planId, sha256 } 对象数组")
    } else if (raw.candidatePlans.length < 2) {
      errors.push("candidatePlans: 多候选预注册至少 2 个候选（单候选请用 frozenPlan）")
    } else {
      const plans: OpeningPreregCandidatePlanIdentity[] = []
      raw.candidatePlans.forEach((item, index) => {
        if (!isRecord(item)) {
          errors.push(`candidatePlans[${index}]: 必须是 { planId, sha256 } 对象`)
          return
        }
        if (!isNonEmptyString(item.planId)) errors.push(`candidatePlans[${index}].planId: 必须是非空字符串`)
        if (typeof item.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(item.sha256)) errors.push(`candidatePlans[${index}].sha256: 必须是 64 位小写 hex`)
        if (isNonEmptyString(item.planId) && typeof item.sha256 === "string" && /^[0-9a-f]{64}$/.test(item.sha256)) {
          if (plans.some((plan) => plan.planId === item.planId)) errors.push(`candidatePlans[${index}]: planId ${item.planId} 重复`)
          else if (plans.some((plan) => plan.sha256 === item.sha256)) errors.push(`candidatePlans[${index}]: sha256 与其他候选重复（同字节 = 同候选）`)
          else plans.push({ planId: item.planId, sha256: item.sha256 })
        }
      })
      if (plans.length >= 2) candidatePlans = plans
    }
  }
  if (candidatePlans !== undefined && frozenPlan !== undefined) {
    errors.push("frozenPlan 与 candidatePlans 互斥（单候选身份 vs 多候选身份集合，只能二选一）")
  }
  let candidateCount: number | undefined
  if (raw.candidateCount !== undefined) {
    if (typeof raw.candidateCount !== "number" || !Number.isInteger(raw.candidateCount) || raw.candidateCount < 1) {
      errors.push("candidateCount: 必须是 ≥1 的整数（本单元参与比较的候选数）")
    } else {
      candidateCount = raw.candidateCount
    }
  }
  if (candidatePlans !== undefined) {
    if (candidateCount === undefined) candidateCount = candidatePlans.length
    else if (candidateCount !== candidatePlans.length) {
      errors.push(`candidateCount=${candidateCount} ≠ candidatePlans 长度 ${candidatePlans.length}`)
    }
  }

  let candidateSeedPairing: "shared-crn" | "independent" | undefined
  if (raw.candidateSeedPairing !== undefined) {
    if (raw.candidateSeedPairing !== "shared-crn" && raw.candidateSeedPairing !== "independent") {
      errors.push(`candidateSeedPairing: 必须是 shared-crn|independent（得到 ${String(raw.candidateSeedPairing)}）`)
    } else {
      candidateSeedPairing = raw.candidateSeedPairing
    }
  }
  let candidateLadders: OpeningPreregCandidateLadder[] | undefined
  if (raw.candidateLadders !== undefined) {
    if (!Array.isArray(raw.candidateLadders)) {
      errors.push("candidateLadders: 必须是 { id, seedBase, games } 对象数组")
    } else if (raw.candidateLadders.length < 2) {
      errors.push("candidateLadders: 多候选至少 2 条阶梯")
    } else {
      const ladders: OpeningPreregCandidateLadder[] = []
      raw.candidateLadders.forEach((item, index) => {
        if (!isRecord(item)) {
          errors.push(`candidateLadders[${index}]: 必须是 { id, seedBase, games } 对象`)
          return
        }
        const idOk = isNonEmptyString(item.id)
        const baseOk = typeof item.seedBase === "number" && Number.isInteger(item.seedBase) && item.seedBase >= 0
        const gamesOk = typeof item.games === "number" && Number.isInteger(item.games) && item.games > 0
        if (!idOk) errors.push(`candidateLadders[${index}].id: 必须是非空字符串`)
        else if (ladders.some((ladder) => ladder.id === item.id)) errors.push(`candidateLadders[${index}]: id ${String(item.id)} 重复`)
        if (!baseOk) errors.push(`candidateLadders[${index}].seedBase: 必须是非负整数`)
        if (!gamesOk) errors.push(`candidateLadders[${index}].games: 必须是正整数`)
        if (
          idOk && baseOk && gamesOk
          && typeof raw.games === "number" && Number.isInteger(raw.games) && raw.games > 0
          && item.games !== raw.games
        ) {
          errors.push(
            `candidateLadders[${index}].games=${String(item.games)} ≠ 预注册 games=${String(raw.games)}`
            + "（每候选配对 n 必须相同，否则 α/(3k) 的分母不可比）",
          )
        }
        if (idOk && baseOk && gamesOk) ladders.push({ id: item.id as string, seedBase: item.seedBase as number, games: item.games as number })
      })
      if (ladders.length >= 2) candidateLadders = ladders
    }
    if (candidateLadders !== undefined) {
      const audit = seedLadderAuditOf({
        ladders: candidateLadders.map((ladder) => ({ id: ladder.id, seeds: seedLadderOf(ladder.seedBase, ladder.games) })),
        pairing: candidateSeedPairing ?? "independent",
        ...(phase === "confirmation" && explorationSeeds !== undefined ? { explorationSeeds } : {}),
      })
      errors.push(...audit.issues)
      if (candidateCount !== undefined && candidateCount !== candidateLadders.length) {
        errors.push(`candidateCount=${candidateCount} ≠ candidateLadders 条数 ${candidateLadders.length}`)
      }
      if (candidateCount === undefined) candidateCount = candidateLadders.length
    }
  }
  // candidateCount 也可能由 candidateLadders 推出 ⇒ 在这里再核一次「候选数有身份依据」
  if (
    candidateCount !== undefined && candidateCount > 1
    && frozenPlan === undefined && candidatePlans === undefined && candidateLadders === undefined
  ) {
    errors.push("candidateCount>1 需要同时冻结候选集合或阶梯（candidatePlans / candidateLadders / frozenPlan），否则多重比较的候选数没有身份依据")
  }
  if (raw.opponentKind !== "mirror" && raw.opponentKind !== "plan") {
    errors.push(`opponentKind: 必须是 mirror|plan（得到 ${String(raw.opponentKind)}）`)
  }
  if (errors.length > 0 || primary === null || candidate === null) return { prereg: null, errors }
  return {
    prereg: {
      schema: OPENING_PREREG_SCHEMA,
      experimentId: raw.experimentId as string,
      unitId: raw.unitId as string,
      section: raw.section as OpeningSectionName,
      primary,
      secondary,
      candidate,
      planId: raw.planId as string,
      planFile: raw.planFile as string,
      opponentPlanId: raw.opponentPlanId as string,
      opponentKind: raw.opponentKind as "mirror" | "plan",
      gameVersion: raw.gameVersion as string,
      seedBase: raw.seedBase as number,
      games: raw.games as number,
      alpha: raw.alpha as number,
      stopRule: raw.stopRule as string,
      humanHypothesis: raw.humanHypothesis as string,
      ...(phase === undefined ? {} : { phase }),
      ...(explorationSeeds === undefined ? {} : { explorationSeeds }),
      ...(frozenPlan === undefined ? {} : { frozenPlan }),
      ...(candidateCount === undefined ? {} : { candidateCount }),
      ...(candidatePlans === undefined ? {} : { candidatePlans }),
      ...(candidateLadders === undefined ? {} : { candidateLadders }),
      ...(candidateSeedPairing === undefined ? {} : { candidateSeedPairing }),
    },
    errors: [],
  }
}

/**
 * 纯函数：预注册 → **多重比较阈值**（P1-8）。
 * 分母 = 预注册节数 × 候选数 k；缺省 k=1 ⇒ 旧口径 α/3。
 */
export interface OpeningPreregThreshold {
  sections: number
  candidates: number
  denominator: number
  threshold: number
}

/** 纯函数：预注册冻结的阈值（与 `opening-probe` 的 `mechanismVerdictOf` 同源） */
export function preregThresholdOf(prereg: OpeningProbePreregV1): OpeningPreregThreshold {
  const candidates = Math.max(1, prereg.candidateCount ?? 1)
  const sections = OPENING_PROBE_SECTIONS.length
  return { sections, candidates, denominator: sections * candidates, threshold: prereg.alpha / (sections * candidates) }
}

/** 本次 run 的身份（与预注册逐项比对） */
export interface OpeningPreregRunIdentity {
  sections: readonly OpeningSectionName[]
  /** 基线计划 planId（证据归档/计划文件重算值） */
  planId: string
  /** 对手计划 planId（证据归档的对手计划） */
  opponentPlanId: string | null
  gameVersion: string
  seedBase: number
  games: number
  alpha: number
  /** 候选臂局数（本实验必须 = games；基线复用证据，不另跑） */
  candidateArmGames: number
  reuseBaseline: boolean
  maxCandidates: number
  /** 本次 run 的冻结复合候选计划身份（null = 未用 --candidate-plan） */
  frozenPlan: { fileSha256: string; planId: string; parentPlanId: string | null } | null
  /** 本次 run 实际冻结的**多个**候选整包（多候选 run；缺省/空 = 沿用单条 `frozenPlan`） */
  frozenPlans?: readonly { fileSha256: string; planId: string; parentPlanId: string | null }[]
}

/**
 * 纯函数：预注册 × 本次 run 身份 → 不匹配项（空数组 = 可以开跑）。
 *
 * 全部在**跑任何一局之前**求值；任何一条不匹配都 fail-fast（不降级、不换端点）。
 */
export function preregRunMismatchErrorsOf(
  prereg: OpeningProbePreregV1,
  identity: OpeningPreregRunIdentity,
): string[] {
  const errors: string[] = []
  if (!identity.sections.includes(prereg.section)) {
    errors.push(`--sections ${identity.sections.join(",")} 不含预注册节 ${prereg.section}`)
  }
  if (identity.planId !== prereg.planId) {
    errors.push(`基线计划 planId=${identity.planId} ≠ 预注册 planId=${prereg.planId}`)
  }
  if (identity.opponentPlanId === null) {
    errors.push("证据目录读不出对手计划 planId（预注册要求显式对手）")
  } else if (identity.opponentPlanId !== prereg.opponentPlanId) {
    errors.push(`对手计划 planId=${identity.opponentPlanId} ≠ 预注册 opponentPlanId=${prereg.opponentPlanId}`)
  }
  if (identity.gameVersion !== prereg.gameVersion) {
    errors.push(`gameVersion=${identity.gameVersion} ≠ 预注册 ${prereg.gameVersion}`)
  }
  if (identity.seedBase !== prereg.seedBase) {
    errors.push(`--seed-base ${identity.seedBase} ≠ 预注册 seedBase ${prereg.seedBase}`)
  }
  if (identity.games !== prereg.games) {
    errors.push(`--games ${identity.games} ≠ 预注册 games ${prereg.games}`)
  }
  if (identity.candidateArmGames !== prereg.games) {
    errors.push(`候选臂局数 ${identity.candidateArmGames} ≠ 预注册 games ${prereg.games}（每单元仅 1 候选、1 批）`)
  }
  if (identity.alpha !== prereg.alpha) {
    errors.push(`--alpha ${identity.alpha} ≠ 预注册 alpha ${prereg.alpha}`)
  }
  if (!identity.reuseBaseline) {
    errors.push("预注册要求 --reuse-baseline（基线臂 = evidence run；不另跑新基线对局）")
  }
  // 探索期允许多候选与多轮修订（每次修订是一份新预注册 + 一次新 probe run）；
  // 旧单阶段与确认期仍要求本轮恰好 1 个候选（确认期不得在看过种子后扩候选）。
  const runPlans = identity.frozenPlans !== undefined && identity.frozenPlans.length > 0
    ? identity.frozenPlans
    : (identity.frozenPlan === null ? [] : [identity.frozenPlan])
  if (prereg.phase === "exploration") {
    if (!Number.isInteger(identity.maxCandidates) || identity.maxCandidates < 1) {
      errors.push(`探索期要求 --max-candidates >= 1（得到 ${identity.maxCandidates}）`)
    }
  } else if (runPlans.length > 1) {
    // 多候选整包 run：候选集合由 candidatePlans 冻结；--max-candidates 只约束机械枚举。
  } else if (identity.maxCandidates !== 1) {
    errors.push(`预注册要求 --max-candidates 1（得到 ${identity.maxCandidates}）`)
  }
  if (prereg.phase === "confirmation") {
    if (prereg.explorationSeeds === undefined) {
      errors.push("预注册 phase=confirmation 缺 explorationSeeds（探索期种子未声明）")
    } else {
      const overlap = seedOverlapOf(prereg.explorationSeeds, seedLadderOf(identity.seedBase, identity.games))
      if (overlap.length > 0) {
        const shown = overlap.slice(0, 8).join(",")
        errors.push(
          `确认期种子与探索期重叠（${shown}${overlap.length > 8 ? `…（共 ${overlap.length} 个）` : ""}）；`
          + "确认期必须用全新种子阶梯；看过的种子与结果不得用于确认",
        )
      }
    }
  }
  if (prereg.candidatePlans !== undefined) {
    if (runPlans.length === 0) {
      errors.push("预注册冻结了多个候选计划（candidatePlans），但本次 run 未给 --candidate-plan")
    }
    for (const plan of runPlans) {
      const match = prereg.candidatePlans.find((declared) => declared.planId === plan.planId && declared.sha256 === plan.fileSha256)
      if (match === undefined) {
        errors.push(
          `候选计划 planId=${plan.planId} sha256=${plan.fileSha256.slice(0, 16)}… 不在预注册 candidatePlans 内（候选集合未冻结）`,
        )
      }
    }
  } else if (prereg.frozenPlan !== undefined) {
    if (runPlans.length === 0) {
      errors.push("预注册冻结了完整候选计划，但本次 run 未给 --candidate-plan")
    } else if (runPlans.length > 1) {
      errors.push(`预注册只冻结了 1 个候选计划（frozenPlan），本次 run 给了 ${runPlans.length} 个（多候选请用 candidatePlans）`)
    } else {
      const plan = runPlans[0]!
      if (plan.fileSha256 !== prereg.frozenPlan.sha256) {
        errors.push(`候选计划文件 sha256=${plan.fileSha256} ≠ 预注册 ${prereg.frozenPlan.sha256}`)
      }
      if (plan.planId !== prereg.frozenPlan.planId) {
        errors.push(`候选计划 planId=${plan.planId} ≠ 预注册 ${prereg.frozenPlan.planId}`)
      }
      if (plan.parentPlanId !== prereg.frozenPlan.parentPlanId) {
        errors.push(`候选计划 parentPlanId=${String(plan.parentPlanId)} ≠ 预注册 ${prereg.frozenPlan.parentPlanId}`)
      }
    }
  } else if (runPlans.length > 0) {
    errors.push("本次 run 给了 --candidate-plan，但预注册没有 frozenPlan 身份（候选集合未冻结）")
  }
  if (prereg.candidateLadders !== undefined) {
    const declared = prereg.candidateLadders.map((ladder) => `${ladder.id} ${ladder.seedBase}..${ladder.seedBase + ladder.games - 1}`).join("; ")
    if (prereg.candidateSeedPairing === "shared-crn") {
      // run 侧再核一遍：shared-crn 的全部阶梯必须是同一条（防手工构造/改写绕过 parse），
      // 且本轮阶梯必须等于该阶梯。
      const first = prereg.candidateLadders[0]!
      const divergent = prereg.candidateLadders.filter(
        (ladder) => ladder.seedBase !== first.seedBase || ladder.games !== first.games,
      )
      if (divergent.length > 0) {
        errors.push(
          `shared-crn 要求所有候选阶梯完全一致（${declared}）；不一致的阶梯：${divergent.map((ladder) => ladder.id).join(", ")}`,
        )
      } else if (identity.seedBase !== first.seedBase || identity.games !== first.games) {
        errors.push(
          `shared-crn 要求本轮阶梯等于全部候选阶梯 ${first.seedBase}..${first.seedBase + first.games - 1}；`
          + `本次 seedBase=${identity.seedBase} games=${identity.games}`,
        )
      }
    } else {
      const ladder = prereg.candidateLadders.find((entry) => entry.seedBase === identity.seedBase && entry.games === identity.games)
      if (ladder === undefined) {
        errors.push(
          `本轮种子阶梯 seedBase=${identity.seedBase} games=${identity.games} 不在预注册 candidateLadders 内（${declared}）；`
          + "候选间阶梯不得重叠，本轮必须是预注册的那一条",
        )
      }
    }
  }
  return errors
}

/** 端点键的简短渲染（报告用） */
export function endpointKeyListOf(specs: readonly { endpoint: OpeningEndpointKey }[]): string {
  return specs.map((spec) => spec.endpoint).join(",")
}
