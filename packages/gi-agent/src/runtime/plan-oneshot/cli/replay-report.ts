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
 * replay-report 落盘（WP2 P0-3）：plan:reflect --patch 的静态回放核验结果
 * （PlanReplayResult / PatchAssertion[]）此前只进 transcript 文本，本模块定义
 * 结构化落盘形状并负责写出：
 * - legacy 单树：`<out>.replay-report.json`
 * - portfolio 模式：`<out目录>/reflect.replay-report.<tag>.json`（每代一份，tag 带 r<N>）
 *
 * schema 以 plan-replay.ts 现有类型为准：逐 patch 命令记录 opsCount + 逐 op
 * 反事实断言（PatchAssertion，status ∈ fixed/partial/ineffective/no-target）+
 * 静态回放口径的 fallback 率（base→next）。PlanReplayResult 的 perRule/fallbackPoints
 * 明细不进本产物（fallbackPoints 与语料等量级，需要时从 run 目录 trace 重算）；
 * portfolio 模式另带逐对手组 fallback 率。独立成文件是便于单元测试直接调用
 * （run-plan-reflect.ts 顶层即执行 main，不可被测试导入）。
 */

import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { GameData } from "@gi-tcg/core"
import { openingReplayDiff } from "../plan-replay.js"
import type { OpeningDiffInput, OpeningReplayDiff, OpeningSectionReading, PatchAssertion, ReplayCorpusDiagnostics } from "../plan-replay.js"
import { backfillResultClaims, type MeshClaimEval, type MeshClaimResultReading } from "../mesh-claims.js"

/** 单条 patch 命令的回放核验记录 */
export interface ReplayReportPatch {
  /** patch 命令序号（1 起，跨命令递增） */
  patchIndex: number
  /** 本命令实际应用的 op 数 */
  opsCount: number
  /** 逐 op 反事实断言（status ∈ fixed/partial/ineffective/no-target） */
  assertions: PatchAssertion[]
  /**
   * （P3 增量可选键）逐 op 的 mesh claim 求值（`falsifiableClaim` 的意图/边/结构/采用
   * 四类形态；status ∈ hit/miss/no-target/unparsable，判据见 mesh-claims.ts）。
   * 旧产物无此键 ⇒ 聚合侧按 n/a（不报错）。
   *
   * ⚠️ L1-4 解决方案 2（2026-10-09）：**本键恒为「合并时」的读数**——含结果指标
   * （`plan.winRate` / `plan.avgRounds`）的 claim 在这里恒为 `deferred`（配对跑局昂贵，
   * 不在合并热路径上跑）。配对读数回填后的判定在顶层 `resultClaims`（见下）。
   */
  meshClaims?: MeshClaimEval[]
  /** 静态回放口径 fallback 率：base = 原 tree，next = 合并后 tree */
  fallbackRate: { base: number; next: number }
  /** portfolio 模式：逐对手组 fallback 率（legacy 单树缺省） */
  groups?: Array<{ label: string; fallbackRate: { base: number; next: number } }>
  /**
   * M10（2026-09-21，**增量可选键**）：本次核验所用语料的读取层缺口
   * （`PlanReplayResult.corpusDiagnostics` 透传；两侧/各组都无诊断时整键缺省）。
   *
   * 语义：语料点数少于真实 action 决策点（lean 签名回填失败 / 无签名 / 签名不可解析）
   * ⇒ 本次核验覆盖的决策点比实际少，"点数变少"不得被读成"计划变好"。文本侧已有
   * `formatCorpusGapNote` 一行；本键是给下游聚合脚本的机器可读版本。
   */
  corpusDiagnostics?: {
    base?: ReplayCorpusDiagnostics
    next?: ReplayCorpusDiagnostics
    /** portfolio 模式：逐对手组的 base→next 缺口（与 `groups` 同键） */
    groups?: Record<string, { base?: ReplayCorpusDiagnostics; next?: ReplayCorpusDiagnostics }>
  }
  /**
   * 波 2（2026-09-21，**增量可选键**）：opening 命中面 diff 读数
   * （`openingReplayDiff` 的返回值；单树 = 一条，portfolio = 逐组语料聚合）。
   *
   * 语义：`{chooseActive,mulligan,reroll}` 的 `changed/measured` = 修订后的 opening 在
   * 这些**可度量**的历史 opening 决策点上做出不同选择的点数；`dropped` = 语料外（无签名）
   * 的该节行数（不可度量，**不得**读成「无变化」）。opening-only 修订（`revise_opening`）
   * 的机械核验读数现在在这里（此前这类修订的 `assertions` 恒为空、回放 diff 恒 no-op）。
   * 旧产物无此键 ⇒ 聚合侧按 n/a。
   *
   * ⚠️ 窗口边界（2026-09-21 收尾统一回放）：本键只覆盖「基树 → **该条 patch 合并后**」。
   * 收尾若被全量稿接管（`finalSource === "overwriteDraft"`），patch 期读数与**落盘树**
   * 无必然联系 ⇒ 读「最终树的 opening 有没有变」一律用顶层 `finalOpeningReplay`。
   */
  openingReplay?: OpeningReplayDiff
}

/** M10：单树（或单层）的 base→next 语料缺口；两侧都无诊断 ⇒ undefined（键缺省） */
export function corpusDiagnosticsRecord(
  base: ReplayCorpusDiagnostics | undefined,
  next: ReplayCorpusDiagnostics | undefined,
): { base?: ReplayCorpusDiagnostics; next?: ReplayCorpusDiagnostics } | undefined {
  if (base === undefined && next === undefined) return undefined
  return { ...(base !== undefined ? { base } : {}), ...(next !== undefined ? { next } : {}) }
}

/** M10：portfolio 逐组语料缺口（无任何组带诊断 ⇒ undefined，整键缺省） */
export function portfolioCorpusDiagnosticsRecord(
  perGroup: ReadonlyArray<{ label: string; base?: ReplayCorpusDiagnostics; next?: ReplayCorpusDiagnostics }>,
): ReplayReportPatch["corpusDiagnostics"] | undefined {
  const groups: Record<string, { base?: ReplayCorpusDiagnostics; next?: ReplayCorpusDiagnostics }> = {}
  for (const g of perGroup) {
    const r = corpusDiagnosticsRecord(g.base, g.next)
    if (r !== undefined) groups[g.label] = r
  }
  return Object.keys(groups).length > 0 ? { groups } : undefined
}

/** 落盘树来源（`finalSource` 与 `finalOpeningReplay.finalSource` 的单一类型来源） */
export type FinalTreeSource = "overwriteDraft" | "patches"

/**
 * 收尾统一回放的落档形状（`ReplayReport.finalOpeningReplay`，2026-09-21）：
 * 与 `patches[].openingReplay` **同一 schema**（同一份 `openingReplayDiff` 的返回值，
 * 不新造口径），只多一个 `finalSource` 回引——说明这次 diff 的「最终树」是怎么来的
 * （`"patches"` = 基树 + 累计 patch/换轴；`"overwriteDraft"` = 被全量稿整体接管）。
 */
export interface FinalOpeningReplay extends OpeningReplayDiff {
  finalSource: FinalTreeSource
}

/** `<out>.replay-report.json` 的顶层形状 */
export interface ReplayReport {
  /** 被修订计划的 planId（portfolio 模式 = general 层 planId） */
  basePlanId: string
  /** portfolio 模式的 portfolioId */
  portfolioId?: string
  /** 逐 patch 命令核验记录（含 op 断言明细） */
  patches: ReplayReportPatch[]
  /**
   * 累计应用的 op 总数（= 逐命令 `opsCount` 之和）。
   *
   * ⚠️ 语义（B3，2026-09-21）：本键是**过程累计量**（本 run 一共合并过多少条 op），**不是
   * 落盘树的构成**。`overwritePatches: true` 的全量稿会整体覆盖已合并的 patch，此时被覆盖的
   * op 仍留在本计数里（旧口径下这会让「计数 ≠ 落盘树构成」——iter 批 d0 r2 实测覆盖 13 条）。
   * **本键保留不动**（旧产物兼容）；落盘树构成请读增量键 `overwrittenAppliedOps` /
   * `finalSource`（见下），或直接用 `totalAppliedOps - overwrittenAppliedOps`。
   */
  totalAppliedOps: number
  /**
   * B3（**增量可选键**）：被**显式全量稿**（draft/final 带 payload）**覆盖掉**的已合并 op 数。
   * 旧产物无此键 ⇒ 读侧按 n/a（旧口径的等价读法是「0 或未知」）。
   *
   * 判据：只在 `run-plan-reflect` 的 check 回调真正把 `appliedPatchOps` 归零时累计
   * （单点判定 = {@link classifyFinalAdoption}），不是「全量稿被采纳」的次数。
   *
   * **B4 勘误（2026-09-21）**：裸 final（payload 缺失、以累计 patch 为产出）**不计入**本键
   * ——旧代码把它与全量稿同路处理，使该 run 的 `overwrittenAppliedOps` 虚高到
   * `totalAppliedOps`（skillboost-ab-20260924 实测 ctrl 臂 26/27 单元）。旧归档产物的读法
   * 见 `docs/oracle-free-harness-metrics.md` §10.37b 勘误。
   */
  overwrittenAppliedOps?: number
  /**
   * B3（**增量可选键**）：落盘树的来源——
   * - `"patches"`：最后一次塑造工作树的操作是 patch 合并 / 换轴嫁接（**裸 final 收尾落此值**
   *   ——裸 final 的产物就是累计 patch 合并树本身，B4 勘误）⇒ 产物 = 基树（或某次全量稿）
   *   + 累计 patch 修订；若 `overwrittenAppliedOps > 0`，说明中途有一次全量稿覆盖、其后又叠了 patch；
   * - `"overwriteDraft"`：最后一次塑造工作树的操作是**显式全量稿**（覆盖确认后的 draft/final），
   *   `overwrittenAppliedOps` 即它丢弃掉的那批已合并 op。
   *
   * `totalAppliedOps` 是**过程累计量**，任何时候都不等于落盘树构成；构成量 =
   * `totalAppliedOps - overwrittenAppliedOps`。旧产物无此键 ⇒ 读侧按 n/a。
   */
  finalSource?: FinalTreeSource
  /**
   * 收尾统一回放（**增量可选键**，2026-09-21）：`finalSource` 确定之后，对「**最终树 vs
   * 基线树**」再跑一次 `openingReplayDiff` 的读数（与 `patches[].openingReplay` 同一 schema、
   * 同一求值口径，只多 `finalSource` 回引）。
   *
   * 为什么需要它（iter4models 实测）：`patches[].openingReplay` 只覆盖「基树 → 该条 patch
   * 合并后」这一窗口，而收尾若走 `overwriteDraft`（23/24 次），patch 期的 opening 读数与
   * **落盘树**是不是同一个 opening 没有任何机械联系——qf.d0 r2 的 `revise_opening`
   * （chooseActive 2203→1104）机械生效后被同 run 的全量 final 接管，opening 段是否真的变了
   * 此前**不可见**。本键把同一度量提升到收尾层：无论 `finalSource` 是 `"patches"` 还是
   * `"overwriteDraft"`，最终树的 opening 变化都有读数。
   *
   * 读法（与 `patches[].openingReplay` 同纪律）：
   * - 分母 = 逐节 `measured`（**可度量点数**，不是语料点数）；`changed 0/N`（N>0）=
   *   「最终树在这些历史 opening 决策点上与基线做出相同选择」这一**可核验的 no-op**，
   *   与「不可度量」必须分开读；
   * - `measured === 0` 且 `total/dropped > 0` = 该节不可度量（典型：lean trace 的
   *   `rerollDice`，实测 0/48）；
   * - 语料里既无 opening 决策点也无剔除记录（`openingPoints` 缺省）⇒ **不落本键**，
   *   只在 console 打一行降级说明（不阻断）。
   *
   * 旧产物无此键 ⇒ 读侧按 n/a。
   */
  finalOpeningReplay?: FinalOpeningReplay
  /**
   * L1-4 解决方案 2（**增量可选键**，2026-10-09）：**结果指标 claim 的第二层求值**。
   *
   * 缺口：`plan.winRate` / `plan.avgRounds` 读的是配对判据（`plan:gate` 的 `meanDiffPp`），
   * 静态回放给不出，而配对跑 20 局不能挂在 patch 合并热路径上。故求值分两层：
   * ① 合并时只登记（`patches[].meshClaims` 里恒 `deferred`）；
   * ② 落盘前用**配对闸读数**回填 hit/miss（`recordResultClaims`；`--strength-gate on` 时
   *    读数来自 finalGate 的强度闸裁决，否则为 `null` ⇒ 全部保持 `deferred`）。
   *
   * 契约（兼容硬约束）：
   * - **无结果指标 claim ⇒ 整键缺省**（旧产物/旧语料逐字节不变）；
   * - 本键只含结果指标条目（过程指标不重复落档，`patches[].meshClaims` 是它们的唯一落点）；
   * - `reading = null` ⇒ `claims[].status` 恒 `deferred`（**不落 hit/miss 假账**）；
   * - `reading.pairs < RESULT_CLAIM_MIN_PAIRS`（N≥20）或该 metric 无读数 ⇒ 该条目仍
   *   `deferred`（样本不足/读数缺失都不下结论）；
   * - ⚠️ 读数边界：读数 = finalGate **最后一次**裁决的配对读数，且只在该裁决测的
   *   `planId` 与落盘树一致时采用（`run-plan-reflect.ts` 的 `strengthGateMeasuredPlanId`
   *   陈旧性闸）——闸之后又被全量稿/补丁重塑过树 ⇒ 读数作废，保持 deferred。
   *
   * 旧产物无此键 ⇒ 读侧按 n/a。
   */
  resultClaims?: ReplayReportResultClaims
}

/** 结果指标 claim 的第二层求值落档（`ReplayReport.resultClaims`） */
export interface ReplayReportResultClaims {
  /** 配对读数（`null` = 本轮没有可用读数 ⇒ 全部 deferred；形状见 mesh-claims.ts） */
  reading: MeshClaimResultReading | null
  /** 回填后的结果指标条目（`status ∈ hit / miss / deferred / no-target`） */
  claims: MeshClaimEval[]
}

export function createReplayReport(basePlanId: string, portfolioId?: string): ReplayReport {
  return {
    basePlanId,
    ...(portfolioId !== undefined ? { portfolioId } : {}),
    patches: [],
    totalAppliedOps: 0,
  }
}

/**
 * B3：记录一次「全量稿覆盖已合并 patch」——累计被覆盖的 op 数并标记落盘来源。
 * `coveredOps <= 0` 时只落 `finalSource`（覆盖了 0 条 op 也是「产物来自全量稿」这一事实）。
 */
export function recordOverwriteCoverage(
  report: ReplayReport,
  coveredOps: number,
  finalSource: NonNullable<ReplayReport["finalSource"]>,
): void {
  if (coveredOps > 0) report.overwrittenAppliedOps = (report.overwrittenAppliedOps ?? 0) + coveredOps
  report.finalSource = finalSource
}

/**
 * B4 勘误（2026-09-21）：收尾后的覆盖账（`kind` = 收尾**这一稿**塑造的是哪棵树）。
 * - `"patches"`：裸 final ⇒ 不塑造新树，落盘树 = 基树 + 累计 patch/换轴修订，来源键由调用点
 *   保持此前所置（patch 合并处记的 `"patches"`；若中途有过全量覆盖则仍是 `"overwriteDraft"`）；
 * - `"overwriteDraft"`：显式全量稿整体接管 ⇒ `coveredAppliedOps` = 被它丢弃的累计 patch op 数
 *   （调用点随即归零 `appliedPatchOps`、作废换轴 verdict）。
 */
export type FinalAdoption =
  | { kind: "patches" }
  | { kind: "overwriteDraft"; coveredAppliedOps: number }

/**
 * B4 勘误（2026-09-21）：`finalSource` / `overwrittenAppliedOps` 的**单一判定点**。
 *
 * 判据是「**收尾这一稿**是否塑造了新树」，不是「收尾时是否有一棵树」：
 * - `bareFinal === false`（draft/final **带了 payload** 的显式全量稿）：整体接管累计
 *   patch/换轴成果 ⇒ `"overwriteDraft"` + 被覆盖量 = 当前累计 patch op 数；
 * - `bareFinal === true`（patch 模式 payload 缺失的**裸 final**）：产物 = 累计 patch 合并树
 *   本身（`prompts/harness-patch-reflect.md` 的协议文案「裸 final 以累计 patch 为产出」）
 *   ⇒ 不塑造新树、不覆盖任何东西：不记账、不归零、不改来源键。
 *
 * 旧口径（B3，2026-09-21 修复批）把两者同路处理 ⇒ 裸 final 被记成 `"overwriteDraft"` 且
 * `overwrittenAppliedOps = totalAppliedOps`（skillboost-ab-20260924 实测 ctrl 臂 26/27
 * 单元报「100% overwriteDraft」，而落盘树仍带此前各条 patch 的修订内容）。
 */
export function classifyFinalAdoption(
  bareFinal: boolean,
  appliedPatchOps: number,
): FinalAdoption {
  return bareFinal
    ? { kind: "patches" }
    : { kind: "overwriteDraft", coveredAppliedOps: appliedPatchOps }
}

/**
 * B4 勘误（2026-09-21）：裸 final（patch 模式 payload 缺失）能否以**累计修订合并树**为产物。
 *
 * 判据 = 本 run 有过任何塑造工作树的操作（patch 合并 op / 已合成的 patch verdict / 换轴嫁接
 * 单元；全量稿接管后 `appliedPatchOps` 已归零但 `patchVerdicts` 可能非空 ⇒ 仍有产物可收尾）。
 * 三者皆 0 ⇒ 产物只可能是**基线树本身**（语义 = 「未修订」）⇒ 调用方拒收，不落
 * `finalSource` / `overwrittenAppliedOps`（读侧按 n/a，与旧 sidecar 同形态）。
 */
export function bareFinalHasAccumulatedRevision(input: {
  appliedPatchOps: number
  patchVerdicts: number
  routeSwitchUnits: number
}): boolean {
  return input.appliedPatchOps > 0 || input.patchVerdicts > 0 || input.routeSwitchUnits > 0
}

/** 累计一条 patch 命令的核验记录（patchIndex 自动递增） */
export function recordPatchReplay(report: ReplayReport, patch: Omit<ReplayReportPatch, "patchIndex">): void {
  report.patches.push({ patchIndex: report.patches.length + 1, ...patch })
  report.totalAppliedOps += patch.opsCount
}

// ── L1-4 解决方案 2（2026-10-09）：结果指标 claim 的第二层求值 ───────────────

/**
 * `resultClaims` 的**唯一构造点**：把逐 patch 记录里 `granularity === "result"` 的条目
 * 收集起来，用配对读数回填（`backfillResultClaims`）后落顶层键。
 *
 * - **无结果指标 claim ⇒ 不写键**（旧产物逐字节不变；这是兼容硬约束，不是优化）。
 * - `reading = null`（`--strength-gate off` / 闸没跑到 / 读数陈旧）⇒ 条目全为 `deferred`。
 * - `patches[].meshClaims` **不改写**：那是合并时刻的读数，第二层结果另置一档（两层可对账）。
 */
export function recordResultClaims(report: ReplayReport, reading: MeshClaimResultReading | null): ReplayReportResultClaims | null {
  const result = report.patches.flatMap((p) => (p.meshClaims ?? []).filter((c) => c.granularity === "result"))
  if (result.length === 0) return null
  const settled: ReplayReportResultClaims = { reading, claims: backfillResultClaims(result, reading) }
  report.resultClaims = settled
  return settled
}

// ── 收尾统一回放（2026-09-21）：finalOpeningReplay 的唯一构造点 ──────────────

/**
 * 收尾统一回放（`finalOpeningReplay` 的**唯一构造点**）：复用 `plan-replay.ts` 的
 * `openingReplayDiff`（不新造口径），只把落盘树来源回引成 `finalSource`。
 *
 * 调用方（`run-plan-reflect.ts` 收尾段）在**最终树确定之后**调用一次：
 * - 单树：`inputs = [{ corpus, basePlan: 基线树, nextPlan: 最终树 }]`；
 * - portfolio：逐对手组一条（`basePlan/nextPlan` 各取该组的 opening 生效层，
 *   与 patch 期同一 `openingLayerPlanOf` 判据）。
 */
export function finalOpeningReplayOf(
  inputs: readonly OpeningDiffInput[],
  gameData: GameData,
  finalSource: FinalTreeSource,
): FinalOpeningReplay {
  return { ...openingReplayDiff(inputs, gameData), finalSource }
}

/** 落一次收尾统一回放读数（覆盖式：一个 run 只有一份收尾读数——最终树只有一个） */
export function recordFinalOpeningReplay(report: ReplayReport, diff: FinalOpeningReplay): void {
  report.finalOpeningReplay = diff
}

/**
 * 该收尾回放读数是否有**语料依据**（有 ⇒ 落档；无 ⇒ 降级一行、不落键）。
 * 判据 = 语料里至少一条 opening 决策点（`total`）或至少一条因无签名被剔除的 opening 行
 * （`dropped`）。两者皆 0 = 该 run 根本没有 opening 语料痕迹，`changed 0/0` 是空读数而非
 * 「可核验的 no-op」——不得落档冒充度量。
 */
export function hasOpeningReplayBasis(diff: OpeningReplayDiff): boolean {
  return diff.chooseActive.total + diff.mulligan.total + diff.reroll.total
    + diff.chooseActive.dropped + diff.mulligan.dropped + diff.reroll.dropped > 0
}

/** 单节的中文读数（`changed X/Y` 或 `不可度量`；`measured` 是分母，不是语料点数） */
function finalOpeningSectionText(name: string, r: OpeningSectionReading): string {
  if (r.measured > 0) return `${name} changed ${r.changed}/${r.measured}`
  const droppedNote = r.dropped > 0 ? `，剔除 ${r.dropped} 行无签名` : ""
  return `${name} 不可度量（0/${r.total}${droppedNote}）`
}

/**
 * 收尾统一回放的中文一行（console；prompt 文案纪律不涉及本行——它不进任何提示词）。
 *
 * 形态：`opening 回放（最终树 vs 基线）：chooseActive changed X/Y；…（来源=<finalSource>）`，
 * 后可跟 no-op 说明与变更样例。**不打印的边界**：`hasOpeningReplayBasis` 为假时本函数
 * 返回空串（调用方改打降级行，见 {@link finalOpeningReplayDegradedLine}）。
 */
export function formatFinalOpeningReplayLine(diff: FinalOpeningReplay): string {
  if (!hasOpeningReplayBasis(diff)) return ""
  const parts = [
    finalOpeningSectionText("chooseActive", diff.chooseActive),
    finalOpeningSectionText("mulligan", diff.mulligan),
    finalOpeningSectionText("reroll", diff.reroll),
  ]
  const measured = diff.chooseActive.measured + diff.mulligan.measured + diff.reroll.measured
  const changed = diff.chooseActive.changed + diff.mulligan.changed + diff.reroll.changed
  let line = `opening 回放（最终树 vs 基线）：${parts.join("；")}（来源=${diff.finalSource}）`
  if (measured > 0 && changed === 0) {
    // 2026-10-27（路线级反思批）：no-op 语义禁令与读数同处出现——两树在已归档可求值点上
    // 选择一致，仅此而已；不是原路线健康证明，也不是强度/路线正确性结果。
    line += `；两树在这些可度量点上选择一致：changed 0/${measured}（可核验的 no-op，非「不可度量」；仅指两棵树在这些已归档且可求值的历史 opening 决策点上选择相同——不是原路线健康证明，不覆盖未归档局面，不是强度或路线正确性证据，不得作为 route_audit 引用）`
  }
  if (diff.samples.length > 0) line += `；变更样例：${diff.samples.join(" / ")}`
  return line
}

/** 收尾统一回放的降级一行（语料装载失败 / 无 opening 语料）：说明原因、**不阻断**、不落键 */
export function finalOpeningReplayDegradedLine(reason: string): string {
  return `opening 回放（最终树 vs 基线）：降级不度量——${reason}`
}

/** 落盘（JSON 缩进 2 + 结尾换行，与计划/summary 等产物一致） */
export async function writeReplayReport(path: string, report: ReplayReport): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
}
