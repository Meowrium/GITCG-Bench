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
 * opening-phase — **探索/确认两阶段的编排纪律**（纯函数、零 IO）。
 *
 * 两个人类实验编排器（`scripts/ops/route-opening-human-hypotheses-*` 与
 * `scripts/ops/route-opening-composite-human-*`）共用本模块，避免两处各写一份判定：
 *
 * - `phase=exploration`：同一 unit 允许多候选、多轮修订，模型可见 probe 读数；候选字节不要求在
 *   本轮冻结（下一轮修订 = 新预注册 + 新 run），产物标 `phase=exploration`，并写一条**实际种子**
 *   运行标记（`phase-runs/`）供确认期汇总；
 * - `phase=confirmation`：只读**冻结时点持久化的冻结记录**（`phase-freeze/<U>.json`，不覆盖）：
 *   预注册完整字节、候选唯一身份/候选计划文件 sha 与 diff 全部锚定在记录里；当前预注册或
 *   配置里的候选被改（哪怕两边一起改）都因记录不变而报错；探索期实际跑过的种子逐个汇总、
 *   声明必须与其完全一致（漏报/伪造都拒）；确认期不得调用 LLM（probe 是零 LLM 路径）；
 * - 缺省（无 `--phase`）= 旧单阶段：不加任何新约束、不改变旧输入的校验与 argv。
 *
 * 失败的判定全部在**任何新对局之前**求值：编排器把 `openingPhaseErrorsOf` 与
 * `openingPhaseFreezeMismatchErrorsOf` 的结果并进 verify 的错误清单，有错即退出、0 对局。
 *
 * 确认后的 reflect / heldout 属于后续阶段：`notRun` 只说明"本编排器不跑"，不是失败，
 * 也不表示确认期之后永远禁止 reflect。
 */

import {
  seedLadderOf,
  seedOverlapOf,
  type OpeningPreregPhase,
} from "./opening-prereg.js"
import { seedPoolReservationErrors, type SeedPoolsV1 } from "./seed-pools.js"

/** 两阶段枚举（与预注册 `phase` 同值） */
export type OpeningPhase = OpeningPreregPhase

/** 产物里的阶段标签：`single-stage` = 旧单阶段（无 `--phase`） */
export type OpeningPhaseLabel = "single-stage" | OpeningPhase

/** 编排器阶段；`freeze` 只属于两阶段冻结（确认期前置） */
export type OpeningPhaseStage = "freeze" | "verify" | "run"

/** 本编排器**不跑**、属于后续阶段的产物（不是失败、不是永久禁止） */
export const OPENING_PHASE_NOT_RUN = ["reflect", "heldout"] as const

/** 冻结记录的最小溯源身份（报告与错误文案用；记录本身见 `opening-phase-freeze.ts`） */
export interface OpeningPhaseFreezeInfo {
  /** 记录文件路径（相对 outputRoot 或绝对；只作溯源） */
  file: string
  /** 记录文件字节 sha256 */
  sha256: string
  /** 冻结时点（ISO 8601） */
  frozenAt: string
}

/**
 * 一条阶段运行/产物事实（由编排器读出后传入；纯函数只据此判定）。
 *
 * `phase` 取自产物自带的阶段标签：`phase-runs/` 运行标记、`run-state.json`、`unit.json`、
 * `opening-probe.json` 都带 `phase`。没有阶段标签的旧产物不参与两阶段判定。
 */
export interface OpeningPhaseArtifact {
  /** 来源（相对路径或 `run-state.json#units.A` 一类可读标识） */
  source: string
  phase?: string | null
  /** 归属单元（缺省 = 实验级产物，参与所有单元的汇总） */
  unitId?: string
  /** 产物种类；`run-*` 类才参与"未标 phase 的旧运行"判定（缺省按 run 处理） */
  kind?: "marker" | "run-state" | "unit" | "probe" | "evidence"
  seeds?: readonly number[] | null
}

/** 阶段校验的输入（全部由编排器从 CLI / 预注册 / 冻结记录 / 产物 / 配置读出） */
export interface OpeningPhaseContext {
  /** `--phase`；null = 旧单阶段 */
  phase: OpeningPhase | null
  stage: OpeningPhaseStage
  /** 预注册声明的 phase；null = 旧单阶段预注册（无 phase 键） */
  preregPhase: OpeningPhase | null
  seedBase: number
  games: number
  /** 预注册声明的探索期种子（确认期必填；空数组 = 声明探索期未跑种子） */
  explorationSeeds: readonly number[]
  /** 从既有探索产物（`phase-runs/`、`run-state.json`、`unit.json`）**实际汇总**的本 unit 探索种子 */
  actualExplorationSeeds: readonly number[]
  /** 全实验实际探索种子并集（确认种子对任何实际跑过的种子都不得复用） */
  allActualExplorationSeeds: readonly number[]
  /** 冻结时点记录的候选身份摘要（确认期必填；来自持久冻结记录） */
  frozenCandidateSha256: string | null
  /** 当前候选身份重算摘要（确认期必须与冻结值一致） */
  currentCandidateSha256: string | null
  /** 本阶段声明的 LLM 会话数（确认期必须 0） */
  llmSessions: number | null
  /** 持久冻结记录（确认期必填；探索/单阶段可为 null） */
  freezeRecord: OpeningPhaseFreezeInfo | null
  /**
   * 可选；seed-pools/1。给出时把本阶段会用的种子（确认阶梯 / 探索声明 / 实际探索）
   * 与池 raw+六路派生值做预留审计（旧输入不传 = legacy，不启用）。
   */
  seedPools?: SeedPoolsV1 | null
}

/** `--phase=<value>` 解析（非法值即抛，编排器在写盘/开跑前退出） */
export function parseOpeningPhaseFlag(value: string): OpeningPhase {
  if (value === "exploration" || value === "confirmation") return value
  throw new Error(`--phase 只接受 exploration|confirmation（得到 ${value}）`)
}

function phaseLabelOf(phase: OpeningPhase | null): OpeningPhaseLabel {
  return phase ?? "single-stage"
}

function seedListTextOf(seeds: readonly number[]): string {
  if (seeds.length === 0) return "none"
  return `${seeds[0]}..${seeds[seeds.length - 1]} (${seeds.length})`
}

function uniqueSortedSeedsOf(seeds: readonly number[]): number[] {
  return [...new Set(seeds.filter((seed) => typeof seed === "number" && Number.isInteger(seed) && seed >= 0))]
    .sort((a, b) => a - b)
}

/**
 * 纯函数：从产物事实汇总**实际跑过**的探索种子（只认 `phase=exploration` 的产物）。
 * 返回去重升序种子与来源清单；未标阶段的旧产物不参与。
 */
export function actualExplorationSeedsOf(
  artifacts: readonly OpeningPhaseArtifact[],
  unitId?: string,
): {
  seeds: number[]
  sources: string[]
} {
  const seeds: number[] = []
  const sources: string[] = []
  for (const artifact of artifacts) {
    if (artifact.phase !== "exploration") continue
    if (!Array.isArray(artifact.seeds)) continue
    // 有归属的产物只计入该 unit；无归属（实验级）产物计入所有 unit。
    if (unitId !== undefined && artifact.unitId !== undefined && artifact.unitId !== unitId) continue
    sources.push(artifact.source)
    seeds.push(...artifact.seeds)
  }
  return { seeds: uniqueSortedSeedsOf(seeds), sources }
}

const UNPHASED_RUN_KINDS = new Set<NonNullable<OpeningPhaseArtifact["kind"]>>([
  "marker",
  "run-state",
  "unit",
  "probe",
  "evidence",
])

function isUnphasedPhase(phase: string | null | undefined): boolean {
  return phase === null || phase === undefined || phase === "single-stage"
}

/**
 * 纯函数：**未标 phase 的旧运行**（保守规则，确认期不得绕过）。
 *
 * 旧单阶段运行不写 `phase-runs` 标记；若允许它们存在，确认期可以声明
 * `explorationSeeds: []` 然后复用同一批种子，等于没有两阶段。因此确认期 freeze/verify
 * 在**本 unit 与全实验种子汇总范围**内发现任何未标 phase 的运行产物（legacy
 * `units/<U>/evidence`、`unit.json`、probe 报告、`run-state.json` 的未标阶段条目等）
 * 即拒绝，要求用显式 `--phase=exploration` 重新探索或换新 `outputRoot`。
 *
 * "没有任何历史产物"的 confirmation 仍可用；旧单阶段**自身**的运行不受影响（本判定只在
 * confirmation 的 freeze/verify 调用）。
 */
export function unphasedRunErrorsOf(
  artifacts: readonly OpeningPhaseArtifact[],
): string[] {
  return artifacts
    .filter((artifact) => UNPHASED_RUN_KINDS.has(artifact.kind ?? "unit") && isUnphasedPhase(artifact.phase))
    .map((artifact) =>
      `发现未标 phase 的旧运行产物：${artifact.source}（旧单阶段运行不写探索标记，无法证明其种子未进入确认）；`
      + "确认期必须用显式 --phase=exploration 重新探索，或换新 outputRoot",
    )
}

/** 纯函数：筛出已进入确认期的产物（运行标记 / run-state / unit / probe 报告任一） */
export function confirmationPhaseArtifactsOf(
  artifacts: readonly OpeningPhaseArtifact[],
): OpeningPhaseArtifact[] {
  return artifacts.filter((artifact) => artifact.phase === "confirmation")
}

/**
 * 纯函数：冻结（`--stage=freeze`）的顺序纪律。
 *
 * 只输入产物事实与"冻结记录是否已存在"，**不含 `--phase`** ⇒ 不带 `--phase` 的调用也无法绕过：
 * - 已存在任何确认期运行产物 ⇒ 冻结晚于确认运行，拒绝；
 * - 该 unit 已有持久冻结记录 ⇒ 不可覆盖（确认预注册已被提交），拒绝；改写必须新开阶段。
 */
export function openingPhaseFreezeOrderErrorsOf(input: {
  startedArtifacts?: readonly OpeningPhaseArtifact[]
  freezeRecordExists?: boolean
}): string[] {
  const errors: string[] = []
  const started = input.startedArtifacts ?? []
  if (started.length > 0) {
    errors.push(
      "已存在确认期运行产物，拒绝冻结（冻结记录必须早于确认 evidence/probe 运行）：\n"
      + started.map((artifact) => `- ${artifact.source}`).join("\n"),
    )
  }
  if (input.freezeRecordExists === true) {
    errors.push(
      "已存在持久冻结记录（确认预注册已提交），拒绝再次冻结：冻结记录不可覆盖；"
      + "改候选/预注册必须新开阶段与预注册",
    )
  }
  return errors
}

/**
 * 纯函数：已存在的**额外** confirmation 预注册。
 *
 * 每个 unit 只允许配置指向的那一份 confirmation 预注册作为冻结输入；`prereg/` 下出现第二份
 * phase=confirmation 的预注册（重注册草稿/残留）即拒绝冻结 —— 否则"看结果后另写一份预注册"
 * 可以绕开冻结记录的唯一性。`configured` 由编排器按配置路径判定。
 */
export function extraConfirmationPreregErrorsOf(
  entries: readonly { source: string; phase?: string | null; configured?: boolean }[],
): string[] {
  return entries
    .filter((entry) => entry.phase === "confirmation" && entry.configured !== true)
    .map((entry) => `已存在额外的 confirmation 预注册：${entry.source}（确认期只允许配置指定的那一份；拒绝冻结）`)
}

/**
 * 纯函数：探索期种子声明 vs 实际探索产物。
 *
 * 语义是**双向完全一致**：
 * - 实际跑过但没声明（漏报）⇒ 拒绝；
 * - 声明了但从未实际运行（伪造）⇒ 拒绝；
 * - 实际为空时声明必须为空（"空数组只在无探索运行记录时允许"）。
 */
export function explorationSeedDeclarationErrorsOf(
  declared: readonly number[],
  actual: readonly number[],
): string[] {
  const declaredSet = new Set(uniqueSortedSeedsOf(declared))
  const actualSet = new Set(uniqueSortedSeedsOf(actual))
  const errors: string[] = []
  if (actualSet.size === 0) {
    if (declaredSet.size > 0) {
      errors.push(
        `explorationSeeds 声明了 ${declaredSet.size} 个种子，但既有产物里没有任何探索运行记录（伪造：声明必须来自实际探索 run 产物）`,
      )
    }
    return errors
  }
  if (declaredSet.size === 0) {
    errors.push(
      `已有探索运行产物（实际 ${actualSet.size} 个种子），但 explorationSeeds 为空（漏报）；`
      + "确认期必须显式列出全部实际探索种子",
    )
  }
  const missing = [...actualSet].filter((seed) => !declaredSet.has(seed))
  const extra = [...declaredSet].filter((seed) => !actualSet.has(seed))
  if (missing.length > 0) {
    const shown = missing.slice(0, 8).join(",")
    errors.push(
      `explorationSeeds 漏报实际探索种子（${shown}${missing.length > 8 ? `…（共 ${missing.length} 个）` : ""}）：`
      + "声明必须覆盖既有探索产物的全部种子",
    )
  }
  if (extra.length > 0) {
    const shown = extra.slice(0, 8).join(",")
    errors.push(
      `explorationSeeds 含未实际运行的种子（${shown}${extra.length > 8 ? `…（共 ${extra.length} 个）` : ""}）：`
      + "声明不得伪造探索范围",
    )
  }
  return errors
}

/**
 * 纯函数：阶段纪律校验（空数组 = 可以开跑）。
 *
 * 只做**两阶段**的校验；端点、候选、身份等仍由 `opening-prereg.ts` 与各编排器负责。
 */
export function openingPhaseErrorsOf(ctx: OpeningPhaseContext): string[] {
  const errors: string[] = []
  if (ctx.llmSessions !== null && (!Number.isInteger(ctx.llmSessions) || ctx.llmSessions < 0)) {
    errors.push(`llmSessions: 必须是非负整数（得到 ${String(ctx.llmSessions)}）`)
  }
  if (ctx.phase === null) {
    if (ctx.preregPhase !== null) {
      errors.push(
        `预注册声明 phase=${ctx.preregPhase}，但本次编排未给 --phase（缺省单阶段会绕过阶段纪律）；`
        + `探索/确认必须显式声明 --phase=${ctx.preregPhase}`,
      )
    }
    if (ctx.explorationSeeds.length > 0) {
      errors.push("未声明 --phase 时不接受探索期种子（只有 phase=confirmation 才排除探索种子）")
    }
  } else if (ctx.preregPhase === null) {
    errors.push(
      `--phase=${ctx.phase} 与预注册不一致：预注册缺 phase 键（旧单阶段预注册不能当 ${ctx.phase} 用）；`
      + "两阶段实验必须新开预注册",
    )
  } else if (ctx.preregPhase !== ctx.phase) {
    errors.push(`--phase=${ctx.phase} 与预注册 phase=${ctx.preregPhase} 不一致（阶段必须逐字相同）`)
  }
  if (ctx.stage === "freeze" && (ctx.phase === "confirmation" || ctx.preregPhase === "confirmation")) {
    errors.push(
      "确认期不得回头改候选（freeze 会把 draft 写成新的冻结候选）："
      + "看过确认种子后要改候选，必须新开一轮探索与预注册",
    )
  }
  if (ctx.phase === "confirmation") {
    const runSeeds = seedLadderOf(ctx.seedBase, ctx.games)
    errors.push(...explorationSeedDeclarationErrorsOf(ctx.explorationSeeds, ctx.actualExplorationSeeds))
    // 重叠按**全实验实际**探索产物判定：声明可能漏报/伪造，但任何实际跑过的种子一律不得用于确认。
    const overlap = seedOverlapOf(ctx.allActualExplorationSeeds, runSeeds)
    if (overlap.length > 0) {
      const shown = overlap.slice(0, 8).join(",")
      errors.push(
        `确认期种子与既有探索运行的实际种子重叠（${shown}${overlap.length > 8 ? `…（共 ${overlap.length} 个）` : ""}）：`
        + "探索期跑过的种子（及其展示给模型的读数）不得用于确认，必须换全新种子阶梯",
      )
    }
    if (ctx.freezeRecord === null) {
      errors.push("确认期必须先写持久冻结记录（--stage=freeze）：只比当前 prereg/config 无法防止两边一起被改")
    }
    if (ctx.frozenCandidateSha256 === null) {
      errors.push("确认期必须在跑任何确认种子之前冻结候选字节（冻结记录缺 candidate.identitySha256）")
    } else if (ctx.currentCandidateSha256 === null) {
      errors.push("确认期读不出当前候选字节摘要（候选文件/身份缺失）")
    } else if (ctx.currentCandidateSha256 !== ctx.frozenCandidateSha256) {
      errors.push(
        `候选字节在冻结后被改动（冻结 ${ctx.frozenCandidateSha256.slice(0, 16)}… ≠ 当前 ${ctx.currentCandidateSha256.slice(0, 16)}…）：`
        + "确认期不得回头改候选；改候选必须新开预注册（即使读数正向也不放行）",
      )
    }
    if (ctx.llmSessions !== null && ctx.llmSessions !== 0) {
      errors.push(`确认期不得调用 LLM（声明 llmSessions=${ctx.llmSessions}；确认 probe 是零 LLM 路径）`)
    }
  }
  if (ctx.seedPools) {
    // 启用 seed-pools 时，本阶段会用的 raw seed 与池 raw+六路派生值做预留审计。
    errors.push(...seedPoolReservationErrors(ctx.seedPools, [
      { label: `opening-phase:${ctx.phase ?? "single-stage"}:run`, seeds: seedLadderOf(ctx.seedBase, ctx.games) },
      ...(ctx.explorationSeeds.length > 0
        ? [{ label: "opening-phase:exploration-declared", seeds: ctx.explorationSeeds }]
        : []),
      ...(ctx.allActualExplorationSeeds.length > 0
        ? [{ label: "opening-phase:exploration-actual", seeds: ctx.allActualExplorationSeeds }]
        : []),
    ]))
  }
  return errors
}

/** 报告里的两阶段记录（unit.json / run-state.json / probe report 共用口径） */
export interface OpeningPhaseReport {
  phase: OpeningPhaseLabel
  /** 本阶段 LLM 会话数（确认期恒 0） */
  llmSessions: number
  /** 冻结的候选身份摘要（确认期必有；探索/单阶段可为 null） */
  frozenCandidateSha256: string | null
  /** 持久冻结记录（确认期必有；探索/单阶段为 null） */
  freeze: OpeningPhaseFreezeInfo | null
  /** 种子阶梯与交集：`run` = 本阶段要跑的；`exploration`/`confirmation` 按阶段落槽 */
  seeds: {
    run: readonly number[]
    exploration: readonly number[]
    confirmation: readonly number[]
    /** 本 unit 从既有探索产物实际汇总的种子（声明校验依据） */
    explorationActual: readonly number[]
    /** 全实验实际探索种子并集（确认种子重叠判定依据） */
    explorationActualAll: readonly number[]
    overlap: readonly number[]
  }
  /** 本编排器不跑、属于后续阶段的产物（如确认之后的 reflect/heldout） */
  notRun: readonly string[]
}

/** 纯函数：阶段校验输入 → 报告记录（与校验同源，不另算一份种子） */
export function openingPhaseReportOf(ctx: OpeningPhaseContext): OpeningPhaseReport {
  const run = seedLadderOf(ctx.seedBase, ctx.games)
  const exploration = ctx.phase === "confirmation"
    ? [...ctx.explorationSeeds]
    : ctx.phase === "exploration"
      ? run
      : []
  const confirmation = ctx.phase === "confirmation" ? run : []
  return {
    phase: phaseLabelOf(ctx.phase),
    llmSessions: ctx.llmSessions ?? 0,
    frozenCandidateSha256: ctx.frozenCandidateSha256,
    freeze: ctx.freezeRecord,
    seeds: {
      run,
      exploration,
      confirmation,
      explorationActual: uniqueSortedSeedsOf(ctx.actualExplorationSeeds),
      explorationActualAll: uniqueSortedSeedsOf(ctx.allActualExplorationSeeds),
      overlap: seedOverlapOf(exploration, confirmation),
    },
    notRun: [...OPENING_PHASE_NOT_RUN],
  }
}

/** 纯函数：阶段记录 → 一行可核对的说明（verify / dry-run / RUN-REPORT 共用） */
export function openingPhaseLineOf(report: OpeningPhaseReport): string {
  const frozen = report.frozenCandidateSha256 === null
    ? "n/a"
    : `sha256 ${report.frozenCandidateSha256.slice(0, 16)}…`
  const freeze = report.freeze === null
    ? "n/a"
    : `${report.freeze.file} sha256 ${report.freeze.sha256.slice(0, 16)}… frozenAt ${report.freeze.frozenAt}`
  const overlap = report.seeds.overlap.length === 0
    ? "none"
    : report.seeds.overlap.slice(0, 8).join(",")
  const parts = [
    `phase=${report.phase}`,
    `llmSessions=${report.llmSessions}`,
    `frozenCandidate=${frozen}`,
    `freezeRecord=${freeze}`,
    `run seeds ${seedListTextOf(report.seeds.run)}`,
  ]
  if (report.phase === "confirmation") {
    parts.push(
      `exploration seeds ${seedListTextOf(report.seeds.exploration)}`,
      `actual exploration seeds ${seedListTextOf(report.seeds.explorationActual)}`,
      `actual exploration seeds (all units) ${seedListTextOf(report.seeds.explorationActualAll)}`,
      `confirmation seeds ${seedListTextOf(report.seeds.confirmation)}`,
      `seed overlap ${overlap}`,
    )
  }
  parts.push(`not-run here: ${report.notRun.join(",")}`)
  return parts.join(" · ")
}

/** 纯函数：多行渲染（dry-run 明确列出阶段与种子交集） */
export function openingPhaseLinesOf(report: OpeningPhaseReport): string[] {
  const lines = [openingPhaseLineOf(report)]
  if (report.phase === "exploration") {
    lines.push("探索期允许同 unit 多候选、多轮修订，模型可看 probe 读数；每次修订 = 新预注册 + 新 run（不进确认）")
  }
  if (report.phase === "confirmation") {
    lines.push("确认期不得改候选、不得调用 LLM；探索期实际跑过的种子不出现在确认阶梯里")
    lines.push("确认后的 reflect / heldout 属于后续阶段：not-run 不是失败，也不是永久禁止")
  }
  return lines
}
