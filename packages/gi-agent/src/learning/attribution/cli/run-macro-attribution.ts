// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * run-macro-attribution — L2 宏行动层端到端驱动：声明 `comboLines` → 轨迹折叠 → 截断 Shapley。
 *
 * 用法（仓库根目录；不要带 NODE_ENV=development）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/run-macro-attribution.ts \
 *     --assertions output/attribution-testdata/_w32-unlock/plan.json.anchor-assertions.json \
 *     --run-dir output/attribution-testdata/_w32-unlock/run \
 *     [--game game-0001] [--rollouts 8] [--permutations 4] [--seed-set w32-macro-v1] \
 *     [--batch-size 4] [--max-macros 20] [--max-games 0] [--timeout-ms 45000] \
 *     [--bootstrap-iterations 1000] [--game-version v6.3.0] [--budget-rollouts 0] \
 *     [--extra-combo-lines <manual-comboLines.json>] [--max-span-steps 12] \
 *     [--dry-run] [--out <dir>] [--quiet]
 *
 * `--extra-combo-lines`：手工补充宏单元（裸数组或 `{comboLines:[…]}`），一律标
 * `declared_by="manual"` 并与 LLM 的 `comboLines` **分开记账**（报告 `declaration_mix` + warning）。
 * 用途 = LLM 声明覆盖不足时的降级路径（spec 允许的 `declared_by` 取值之一），不是冒充 LLM 产物。
 *
 * 输出：`<out|run-dir>/macro-attribution/macro-attribution.json`（MacroAttributionV1 + 增量键）
 *       + `macro-attribution.md`（人读表）。`--dry-run` 只做折叠与计划，不跑任何 rollout。
 *
 * 口径（与 `macro-attribution.ts` 头注 / spec §三 L2 一致）：
 * - **宏单元** = 一条 `comboLine` 声明。折叠 = 声明 steps 按顺序贪心对齐到该局 **主计划侧**
 *   （`plan_trace.json` 的 `side`）的真行动决策点序列（`window-slices.ts` 的机械身份判定），
 *   ≥2 步命中才算折叠成功（单步不构成宏）。
 * - **v(T)** = 从公共起点 `min(from_entry_index)` 的局面出发，把 T 内各宏**已命中的决策点**
 *   按位置强制（`window-counterfactual.ts` 的强制政策包装）、其余位 π_ref（BaselinePolicy）的
 *   K 局同种子配对胜率。轨迹由**主计划**（π_plan ≠ π_ref）生成 ⇒ 强制原轨迹行动在通常情况下
 *   是真实扰动（与 W3.1「π_ref 自生成轨迹 ⇒ 恒为零」口径的差异进报告）。
 * - **Shapley** = 截断 Shapley（置换采样，`truncatedShapleyPlan` / `truncatedShapleyFromValues`）；
 *   效率公理 Σφ ≡ v(N) − v(∅) 严格成立，`efficiency_check.gap` 为机检读数。
 * - **n/a（子噪声）** = 该单元 φ 的逐种子配对差分 bootstrap 95% CI 跨 0（`ciCrossesZero`），
 *   或其所涉联盟的强制落点未全中 / 逐种子零扰动 / 命中落点位置不可解析。
 *   **n/a 不是 0，也不构成强度证据**（W3.1 口径，spec §6.2）。
 */

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, deserializeGameStateLog, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import { extractDecisionPoints } from "../window-slices.js"
import { estimateForcedValue } from "../window-counterfactual.js"
import { ciCrossesZero, pairedBootstrapCi95 } from "../window-dividend.js"
import {
  foldMacroToTrace,
  matchMacroSteps,
  subsetKey,
  truncatedShapleyFromValues,
  truncatedShapleyPlan,
  type DeclaredMacroInput,
  type TraceDecision,
} from "../macro-attribution.js"
import type {
  ForcedStepV1,
  ForcingSummaryV1,
  MacroAttributionV1,
  MacroUnitV1,
} from "../types.js"

// ─────────────────────────────────────────────────────────────────────────────
// 声明侧读取（纯函数；可单测）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 锚点旁档 `comboLines[]` 的结构（镜像
 * `runtime/plan-oneshot/cli/author-anchor-check.ts` 的 `AnchorComboLineAssertion`）。
 *
 * 刻意用结构化类型而非 import：本层（learning/attribution）不反向耦合 CLI 层，
 * 且折叠所需的全部输入就是 `steps[].skillDefId` / `steps[].cardDefId` 两条腿。
 */
/**
 * P-A（2026-09-27）增量键：谓词条件（结构化镜像，本层只做搬运/抽取，**不求值**）。
 * 求值单一来源 = `runtime/plan-oneshot/fields.ts` 的 `evaluateWhenAll`（L3 侧消费）。
 */
export interface AnchorComboConditionLike {
  field: string
  op: string
  value: number | string | boolean
}

/** P-A：`anyOf` 析取组（成员为原子条件；v1 不嵌套） */
export interface AnchorComboAnyOfLike {
  anyOf: AnchorComboConditionLike[]
}

/** P-A：一条谓词项 */
export type AnchorComboWhenLike = AnchorComboConditionLike | AnchorComboAnyOfLike

/**
 * P-A：`steps[].milestone`（链上单步的里程碑谓词）的结构化镜像。
 * `at` = `"after"`（缺省；该步结算后）｜`"before"`（该步可执行的前置局面）。
 */
export interface AnchorComboMilestoneLike {
  when: AnchorComboWhenLike[]
  at?: "before" | "after"
}

export interface AnchorComboLineLike {
  index?: number
  name?: string
  /** P4 增量键：结构化步骤；旧旁档无之 ⇒ 该 comboLine 无法折叠（进 skipped，不静默丢） */
  steps?: Array<{
    action?: string
    cardDefId?: number | null
    skillDefId?: number | null
    discountSourceDefIds?: number[]
    /** P-A 增量键：该步的里程碑谓词（本层不消费；`milestonesOfComboLines` 抽取） */
    milestone?: AnchorComboMilestoneLike
  }>
  diceCost?: string | null
  energyNeeded?: number | null
  requiredCardDefIds?: number[]
  earliestRound?: number | null
  /** P-A 增量键：链完成谓词（缺省 = 末步 milestone；本层不消费） */
  completeWhen?: AnchorComboWhenLike[]
  /** P-A 增量键：每步自上一里程碑起的 horizon（轮，正整数；本层不消费） */
  completionWindow?: number
}

export interface ComboLineSkip {
  index: number
  name: string
  reason: string
}

export interface DeclaredMacroSet {
  macros: DeclaredMacroInput[]
  skipped: ComboLineSkip[]
}

/**
 * 声明宏 id：`combo:<index>:<name>`。
 *
 * 用下标而非 name 做主键：模型可能对两条 comboLine 写同一个 name。
 */
export function macroIdOf(index: number, name: string): string {
  return `combo:${index}:${name}`
}

/**
 * `comboLines[]` → `DeclaredMacroInput[]`（纯函数）。
 *
 * 身份口径：`skillDefId` 给定 ⇒ `identity = useSkill#<id>`（唯一身份，与轨迹侧同源）；
 * `cardDefId` 给定而 `skillDefId` 为空 ⇒ identity 留 null（`playCard#id` 与 `tune#id`
 * 同 defId 不可区分，交给 defId 腿匹配，**不伪造唯一身份**）。
 *
 * `text` = `"<action>#<defId>"`：这不是人读文本，而是**精确兜底腿**——`foldMacroToTrace`
 * 的弱文本腿判据是双向 `includes`，若传裸 `action`（如 `"playCard"`）会命中**任意** playCard
 * 决策点；传 `action#defId` 则只在与候选身份逐字相同时命中。
 */
export function macroInputsOfComboLines(
  lines: readonly AnchorComboLineLike[],
  declaredBy: DeclaredMacroInput["declared_by"] = "comboLine",
): DeclaredMacroSet {
  const macros: DeclaredMacroInput[] = []
  const skipped: ComboLineSkip[] = []
  lines.forEach((line, fallbackIndex) => {
    const index = typeof line.index === "number" ? line.index : fallbackIndex
    const name = typeof line.name === "string" && line.name.length > 0 ? line.name : `combo-${index}`
    const rawSteps = Array.isArray(line.steps) ? line.steps : []
    if (rawSteps.length === 0) {
      skipped.push({ index, name, reason: "无 steps[]（结构化步骤缺失 ⇒ 无法折叠）" })
      return
    }
    const steps: DeclaredMacroInput["steps"] = []
    for (let i = 0; i < rawSteps.length; i++) {
      const raw = rawSteps[i]!
      const skillDefId = typeof raw.skillDefId === "number" ? raw.skillDefId : null
      const cardDefId = typeof raw.cardDefId === "number" ? raw.cardDefId : null
      const defId = skillDefId ?? cardDefId
      if (defId === null) {
        skipped.push({
          index,
          name,
          reason: `第 ${i} 步既无 skillDefId 也无 cardDefId（action=${JSON.stringify(raw.action ?? null)}）`,
        })
        return
      }
      const action = typeof raw.action === "string" && raw.action.length > 0 ? raw.action : "action"
      steps.push({
        def_id: defId,
        identity: skillDefId !== null ? `useSkill#${skillDefId}` : null,
        text: `${action}#${defId}`,
      })
    }
    macros.push({
      macro_id: declaredBy === "comboLine" ? macroIdOf(index, name) : `${declaredBy}:${index}:${name}`,
      label: name,
      declared_by: declaredBy,
      steps,
    })
  })
  return { macros, skipped }
}

/** 手工补充声明文件（`--extra-combo-lines`）的装载形态：裸数组或 `{comboLines:[…]}`。 */
export function parseExtraComboLinesFile(raw: unknown): AnchorComboLineLike[] {
  if (Array.isArray(raw)) return raw as AnchorComboLineLike[]
  if (raw !== null && typeof raw === "object" && Array.isArray((raw as { comboLines?: unknown }).comboLines)) {
    return (raw as { comboLines: AnchorComboLineLike[] }).comboLines
  }
  throw new Error("--extra-combo-lines 文件必须是裸数组或 {comboLines:[…]} 形态")
}

// ─────────────────────────────────────────────────────────────────────────────
// P-A（2026-09-27）：milestone 谓词抽取（L3 消费入口；纯搬运，本层**不求值**）
// ─────────────────────────────────────────────────────────────────────────────

/** P-A：单步的里程碑声明（与所在步的 id 配对，供 L3 把判定挂回轨迹落点） */
export interface ComboLineStepMilestone {
  /** 在 `steps[]` 里的下标（与 `macroInputsOfComboLines` 的步骤序同源） */
  step_index: number
  action: string | null
  cardDefId: number | null
  skillDefId: number | null
  milestone: AnchorComboMilestoneLike
}

/**
 * P-A：一条 comboLine 的里程碑链声明。
 *
 * 只收**带谓词**的 comboLine（既无 step milestone 又无 `completeWhen` ⇒ 不进列表）；
 * 身份口径与 `macroInputsOfComboLines` 同源（`macro_id` = `combo:<index>:<name>`），
 * 供 L3 把「链完成判定」挂回同一条宏声明。**本函数不做任何求值/校验**——形状与字段
 * 白名单已由锚点机检（`author-anchor-check.ts` 的 milestone 形状闸）保证，异常形态
 * 在此按「无谓词」静默跳过（L3 侧另有必须自带的口径）。
 */
export interface ComboLineMilestones {
  index: number
  name: string
  macro_id: string
  /** 逐步里程碑（按 `steps[]` 顺序，只含有 `milestone` 的步） */
  steps: ComboLineStepMilestone[]
  /** 链完成谓词；`null` = 未声明（L3 按末步 milestone 兜底） */
  completeWhen: AnchorComboWhenLike[] | null
  /** 每步 horizon（轮）；`null` = 未声明（消费侧按缺省 2） */
  completionWindow: number | null
}

/** `comboLines[]` → 带谓词的链声明列表（纯函数；无谓词的 comboLine 不进列表）。 */
export function milestonesOfComboLines(lines: readonly AnchorComboLineLike[]): ComboLineMilestones[] {
  const out: ComboLineMilestones[] = []
  lines.forEach((line, fallbackIndex) => {
    const index = typeof line.index === "number" ? line.index : fallbackIndex
    const name = typeof line.name === "string" && line.name.length > 0 ? line.name : `combo-${index}`
    const steps: ComboLineStepMilestone[] = []
    const rawSteps = Array.isArray(line.steps) ? line.steps : []
    rawSteps.forEach((raw, i) => {
      const milestone = raw.milestone
      if (milestone === undefined || milestone === null || !Array.isArray(milestone.when)) return
      steps.push({
        step_index: i,
        action: typeof raw.action === "string" && raw.action.length > 0 ? raw.action : null,
        cardDefId: typeof raw.cardDefId === "number" ? raw.cardDefId : null,
        skillDefId: typeof raw.skillDefId === "number" ? raw.skillDefId : null,
        milestone: {
          when: milestone.when,
          ...(milestone.at !== undefined ? { at: milestone.at } : {}),
        },
      })
    })
    const completeWhen = Array.isArray(line.completeWhen) ? line.completeWhen : null
    if (steps.length === 0 && completeWhen === null) return
    out.push({
      index,
      name,
      macro_id: macroIdOf(index, name),
      steps,
      completeWhen,
      completionWindow: typeof line.completionWindow === "number" ? line.completionWindow : null,
    })
  })
  return out
}

// ─────────────────────────────────────────────────────────────────────────────
// 轨迹侧（纯函数；可单测）
// ─────────────────────────────────────────────────────────────────────────────

/** 全局决策点（`TraceDecision` 另带 round / actor；强制政策需要 round 闸）。 */
export interface GlobalDecision extends TraceDecision {
  round: number
  actor: 0 | 1
}

/**
 * 位置序号表：某侧自 `startEntry` 起的第 n 个行动决策 ⇒ `ordinal = n`。
 *
 * 与 `window-counterfactual.ts` 的 `ForcedActionPolicy` 计数口径同源
 * （rollout 从 `startEntry` 的局面续打 ⇒ 该侧第一次 `choose` 即 ordinal 0）。
 */
export function ordinalTableOf(
  decisions: readonly GlobalDecision[],
  side: 0 | 1,
  startEntry: number,
): Map<number, number> {
  const table = new Map<number, number>()
  let ordinal = 0
  for (const d of [...decisions].sort((a, b) => a.entry_index - b.entry_index)) {
    if (d.actor !== side) continue
    if (d.entry_index < startEntry) continue
    table.set(d.entry_index, ordinal)
    ordinal++
  }
  return table
}

/** 一条宏的折叠行（进报告；`matched_entries` 是 L2 的强制位置来源）。 */
export interface MacroFoldRow {
  macro_id: string
  label: string
  declared_by: DeclaredMacroInput["declared_by"]
  declared_steps: number
  matched_steps: number
  from_entry_index: number
  to_entry_index: number
  trace_steps: number
  complete: boolean
  /**
   * 折叠跨度是否**过宽**（`trace_steps > --max-span-steps`）。
   *
   * 贪心子序列匹配允许跳过轨迹上的其它决策点 ⇒ 2 步声明可以摊到二十几个决策点上；
   * 这种「宏」在读数上不是宏（spec 的宏 = 短多步单元）。**不丢该折叠**（读数照报），
   * 只标 `loose` 并在 warnings 里逐条列出，避免把宽跨度折叠当成紧凑宏读。
   */
  loose?: boolean
  matched_entries: Array<{
    step_index: number
    entry_index: number
    identity: string
    round: number
    ordinal: number | null
    /** 声明 action 词（`playCard`/`useSkill`/…）与命中身份的 action 词是否一致 */
    action_matches: boolean
  }>
}

/** 折叠一条宏：`foldMacroToTrace` 判成功与否，`matchMacroSteps` 给命中落点。 */
export function foldRowOf(
  macro: DeclaredMacroInput,
  trace: readonly GlobalDecision[],
  ordinals: ReadonlyMap<number, number>,
): MacroFoldRow | null {
  const folded = foldMacroToTrace(macro, trace)
  if (folded === null) return null
  const byEntry = new Map(trace.map((d) => [d.entry_index, d]))
  const matches = matchMacroSteps(macro, trace)
  const matchedEntries: MacroFoldRow["matched_entries"] = []
  matches.forEach((m, stepIndex) => {
    if (m === null) return
    const declared = macro.steps[stepIndex]!
    const declaredAction = declared.text.split("#")[0] ?? ""
    const hitAction = m.identity.split("#")[0] ?? ""
    matchedEntries.push({
      step_index: stepIndex,
      entry_index: m.entry_index,
      identity: m.identity,
      round: byEntry.get(m.entry_index)?.round ?? -1,
      ordinal: ordinals.get(m.entry_index) ?? null,
      action_matches: declaredAction === hitAction,
    })
  })
  return {
    macro_id: folded.macro_id,
    label: folded.label,
    declared_by: folded.declared_by,
    declared_steps: folded.declared_steps,
    matched_steps: folded.matched_steps,
    from_entry_index: folded.from_entry_index,
    to_entry_index: folded.to_entry_index,
    trace_steps: folded.trace_steps,
    complete: folded.complete,
    matched_entries: matchedEntries,
  }
}

/** 标记跨度过宽的折叠（纯函数；只标不丢——读数照报，口径见 `MacroFoldRow.loose`）。 */
export function markLooseFolds(
  folds: readonly MacroFoldRow[],
  maxSpanSteps: number,
): MacroFoldRow[] {
  return folds.map((f) => ({ ...f, loose: f.trace_steps > maxSpanSteps }))
}

/** 联盟 → 强制步列表（纯函数）：T 内各宏已命中决策点的并集，按 ordinal 去重。 */export function forcedStepsForCoalition(args: {
  units: readonly string[]
  folds: ReadonlyMap<string, MacroFoldRow>
  side: 0 | 1
}): { forced: ForcedStepV1[]; unavailable: string[] } {
  const byOrdinal = new Map<number, ForcedStepV1>()
  const unavailable: string[] = []
  for (const unit of args.units) {
    const fold = args.folds.get(unit)
    if (!fold) {
      unavailable.push(`${unit}:无折叠`)
      continue
    }
    for (const m of fold.matched_entries) {
      if (m.ordinal === null) {
        unavailable.push(`${unit}#${m.entry_index}:不在公共起点之后的决策序列里（ordinal 不可解析）`)
        continue
      }
      if (m.round < 0) {
        unavailable.push(`${unit}#${m.entry_index}:round 缺失（强制会被 wrong_round 拦下）`)
        continue
      }
      if (byOrdinal.has(m.ordinal)) continue
      byOrdinal.set(m.ordinal, {
        ordinal: m.ordinal,
        side: args.side,
        identity: m.identity,
        round: m.round,
        entry_index: m.entry_index,
      })
    }
  }
  return { forced: [...byOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal), unavailable }
}

// ─────────────────────────────────────────────────────────────────────────────
// 统计（纯函数；可单测）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 逐种子的单元 φ：按采样置换算每步边际贡献的**逐种子**值，再除以置换数。
 *
 * 与 `truncatedShapleyFromValues` 的关系：对每个种子取均值即该单元的截断 Shapley 值
 * （同置换集、同联盟值）⇒ 本函数是同一估计量的**逐种子展开**，供配对 bootstrap CI 用。
 * 缺联盟值或长度不一致时抛错（与 `truncatedShapleyFromValues` 同口径，不静默补 0）。
 */
export function shapleyPerSeed(args: {
  units: readonly string[]
  perSeedValues: ReadonlyMap<string, readonly number[]>
  permutations: readonly (readonly string[])[]
}): Map<string, number[]> {
  const out = new Map<string, number[]>()
  for (const u of args.units) out.set(u, [])
  const n = args.permutations.length
  if (n === 0) return out
  const length = args.perSeedValues.get(subsetKey([]))?.length ?? 0
  for (const perm of args.permutations) {
    const prefix: string[] = []
    for (const u of perm) {
      const without = args.perSeedValues.get(subsetKey(prefix))
      const withU = args.perSeedValues.get(subsetKey([...prefix, u]))
      if (!without || !withU) {
        throw new Error(
          `shapleyPerSeed: 缺联盟逐种子值 ${subsetKey(prefix)} 或 ${subsetKey([...prefix, u])}`,
        )
      }
      if (without.length !== length || withU.length !== length) {
        throw new Error(
          `shapleyPerSeed: 逐种子长度不一致（期望 ${length}，得到 ${without.length}/${withU.length}）`,
        )
      }
      const acc = out.get(u)!
      for (let i = 0; i < length; i++) {
        acc[i] = (acc[i] ?? 0) + ((withU[i] ?? 0) - (without[i] ?? 0))
      }
      prefix.push(u)
    }
  }
  for (const [, acc] of out) {
    for (let i = 0; i < acc.length; i++) acc[i] = acc[i]! / n
  }
  return out
}

/** 均值 / 样本标准差（n−1）。空输入 ⇒ 全 0；单元素 ⇒ σ=0。 */
export function meanAndSigma(values: readonly number[]): { mean: number; sigma: number } {
  if (values.length === 0) return { mean: 0, sigma: 0 }
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  if (values.length < 2) return { mean, sigma: 0 }
  const varSum = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1)
  return { mean, sigma: Math.sqrt(varSum) }
}

/** 两个逐种子向量是否逐元素相同（= 强制是恒为零操作）。 */
export function identicalSeries(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// ─────────────────────────────────────────────────────────────────────────────
// 报告类型（= MacroAttributionV1 + 增量键）与渲染（纯函数）
// ─────────────────────────────────────────────────────────────────────────────

export interface MacroCoalitionRow {
  subset: string
  units: string[]
  value: number
  per_seed: number[]
  ci95: [number, number]
  forcing: ForcingSummaryV1
  forcing_complete: boolean
  zero_perturbation: boolean
  na: boolean
  na_reasons: string[]
}

export interface MacroUnitReading {
  unit_id: string
  label: string
  value: number
  ci95: [number, number] | null
  permutations: number
  per_seed: number[]
  sigma_d: number
  na: boolean
  na_reasons: string[]
}

export interface MacroGameScanRow {
  game_dir: string
  side: 0 | 1 | null
  decision_points: number
  side_decision_points: number
  foldable: number
  complete: number
  matched_steps: number
  folds: Array<{ macro_id: string; matched_steps: number; declared_steps: number; complete: boolean }>
}

export interface MacroAttributionReportV1 extends MacroAttributionV1 {
  run_dir: string
  assertions_path: string
  decl_combo_lines: number
  decl_macros: number
  /** 声明来源分账：LLM 锚点 comboLines vs `--extra-combo-lines` 手工注入 */
  declaration_mix: {
    llm_combo_lines: number
    llm_macros: number
    manual_combo_lines: number
    manual_macros: number
    extra_combo_lines_path: string | null
  }
  skipped_declarations: ComboLineSkip[]
  game_selection: { strategy: string; chosen: string; reason: string }
  games: MacroGameScanRow[]
  macro_side: 0 | 1
  macro_start_entry_index: number
  folds: MacroFoldRow[]
  coalitions: MacroCoalitionRow[]
  unit_readings: MacroUnitReading[]
  fold_summary: {
    declared_steps: number
    matched_steps: number
    hit_rate: number
    macros_declared: number
    macros_folded: number
    macros_complete: number
  }
  no_perturbation_coalitions: number
  epoch: { rollouts_per_value: number; coalitions: number; rollouts: number; permutations: number }
  elapsed_ms: number
  dry_run: boolean
}

const pct = (v: number) => `${(v * 100).toFixed(1)}pp`
/** 比率（0..1）用 `%`，不用 pp —— pp 专供胜率**差分**（归因读数与强度读数的单位不能混）。 */
const rate = (v: number) => `${(v * 100).toFixed(1)}%`

/** 人读 report.md（纯函数）。 */
export function formatMacroAttributionReport(report: MacroAttributionReportV1): string {
  const lines: string[] = []
  lines.push(`# L2 宏行动层归因 ${report.game_id}`)
  lines.push("")
  lines.push(
    `声明 \`${report.assertions_path}\` ｜ run \`${report.run_dir}\` ｜ 宏侧 side ${report.macro_side} ｜ ` +
      `公共起点 entry #${report.macro_start_entry_index} ｜ π_ref ${report.ref_policy} ｜ 种子集 ${report.paired_seed_set}`,
  )
  lines.push("")
  lines.push("## 折叠命中")
  lines.push("")
  lines.push(
    `声明 comboLine ${report.decl_combo_lines} 条 ⇒ 可用宏 ${report.decl_macros} 条 ｜ 该局折叠成功 ${report.fold_summary.macros_folded} 条` +
      `（完整 ${report.fold_summary.macros_complete}）｜ 步命中率 ${rate(report.fold_summary.hit_rate)}` +
      `（${report.fold_summary.matched_steps}/${report.fold_summary.declared_steps}，只算已折叠宏）`,
  )
  lines.push("")
  const mix = report.declaration_mix
  lines.push(
    `声明来源分账：LLM \`comboLines\` ${mix.llm_combo_lines} 条 ⇒ 宏 ${mix.llm_macros} 条 ｜ ` +
      `手工注入（\`declared_by="manual"\`）${mix.manual_combo_lines} 条 ⇒ 宏 ${mix.manual_macros} 条` +
      `${mix.extra_combo_lines_path ? `（\`${mix.extra_combo_lines_path}\`）` : ""}`,
  )
  lines.push("")
  lines.push("| 宏 | 来源 | 声明步 | 命中步 | 跨度 entry | 跨度步数 | 过宽? | 完整 | 命中落点（entry@ordinal/round） |")
  lines.push("|---|---|---|---|---|---|---|---|---|")
  for (const f of report.folds) {
    const span = `${f.from_entry_index}–${f.to_entry_index}`
    const hits = f.matched_entries
      .map((m) => `#${m.entry_index}@${m.ordinal ?? "n/a"}r${m.round}`)
      .join(", ")
    lines.push(
      `| ${f.label} | ${f.declared_by} | ${f.declared_steps} | ${f.matched_steps} | ${span} | ${f.trace_steps} | ` +
        `${f.loose ? "是" : "—"} | ${f.complete ? "✓" : "✗"} | ${hits} |`,
    )
  }
  if (report.folds.length === 0) lines.push("| （该局无宏折叠成功） | | | | | | | | |")
  lines.push("")
  lines.push("## 逐局折叠扫描（宏单元选取 = 折叠宏最多的一局）")
  lines.push("")
  lines.push("| 局 | side | 决策点 | 该侧决策点 | 可折叠 | 完整 | 命中步 |")
  lines.push("|---|---|---|---|---|---|---|")
  for (const g of report.games) {
    lines.push(
      `| ${g.game_dir} | ${g.side ?? "n/a"} | ${g.decision_points} | ${g.side_decision_points} | ` +
        `${g.foldable} | ${g.complete} | ${g.matched_steps} |`,
    )
  }
  lines.push("")
  lines.push(`逐局选取：${report.game_selection.strategy} ⇒ \`${report.game_selection.chosen}\``)
  lines.push(`理由：${report.game_selection.reason}`)
  lines.push("")
  lines.push("## 截断 Shapley（宏单元）")
  lines.push("")
  lines.push(
    `单元 ${report.unit_readings.length} ｜ 置换 ${report.epoch.permutations} ｜ 联盟值 ${report.epoch.coalitions}` +
      ` ｜ rollout ${report.epoch.rollouts}（每值 K=${report.epoch.rollouts_per_value}）｜ n/a ${report.unit_readings.filter((u) => u.na).length}/${report.unit_readings.length}`,
  )
  lines.push("")
  lines.push("| 宏单元 | φ | 95% CI | 逐种子 σ_d | n/a | 理由 |")
  lines.push("|---|---|---|---|---|---|")
  for (const u of report.unit_readings) {
    lines.push(
      `| ${u.label} | ${u.na ? "n/a" : pct(u.value)} | ` +
        `${u.ci95 ? `[${pct(u.ci95[0])}, ${pct(u.ci95[1])}]` : "n/a"} | ${pct(u.sigma_d)} | ` +
        `${u.na ? "n/a" : "—"} | ${u.na_reasons.length > 0 ? u.na_reasons.join("; ") : "—"} |`,
    )
  }
  if (report.unit_readings.length === 0) lines.push("| （未结算：dry-run 或值表不齐） | | | | | |")
  lines.push("")
  lines.push("## 联盟值")
  lines.push("")
  lines.push("| 联盟 | v(T) | 95% CI | 强制落点 | 零扰动 | n/a |")
  lines.push("|---|---|---|---|---|---|")
  for (const c of report.coalitions) {
    lines.push(
      `| {${c.subset}} | ${pct(c.value)} | [${pct(c.ci95[0])}, ${pct(c.ci95[1])}] | ` +
        `${c.forcing.applied}/${c.forcing.total} | ${c.zero_perturbation ? "是" : "否"} | ` +
        `${c.na ? c.na_reasons.join("; ") : "—"} |`,
    )
  }
  if (report.coalitions.length === 0) lines.push("| （dry-run：未评估任何联盟） | | | | | |")
  lines.push("")
  lines.push("## 效率公理机检（spec §一）")
  lines.push("")
  const ec = report.efficiency_check
  lines.push(
    `单元数 ${ec.units_total} ｜ Σφ − (v(N) − v(∅)) = ${ec.gap === null ? "n/a" : ec.gap.toExponential(3)}` +
      `（|gap| < 1e-9 判过）｜ 折叠跨度 ΔΦ 总量 n/a（本层不估，见 warnings）`,
  )
  lines.push("")
  lines.push("## 口径护栏")
  lines.push("")
  lines.push(
    "- 归因读数是**读数**，不是强度证据；本层不主张「某宏更强」。",
    "- n/a ≠ 0：CI 跨 0 / 强制未全中 / 逐种子零扰动 / 位置不可解析一律记 n/a。",
    "- 轨迹由**主计划**生成而 v(T) 的 π_ref = BaselinePolicy ⇒ 强制是真实扰动；" +
      "但若某联盟逐种子差分为 0，那是恒为零操作（该位 π_plan 与 π_ref 同选），不是「无交互」。",
  )
  for (const w of report.warnings) lines.push(`- warning: ${w}`)
  return lines.join("\n")
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI 外壳
// ─────────────────────────────────────────────────────────────────────────────

interface Cli {
  assertions: string
  runDir: string
  out: string
  game: string
  rollouts: number
  permutations: number
  seedSet: string
  batchSize: number
  maxMacros: number
  maxGames: number
  timeoutMs: number
  bootstrapIterations: number
  gameVersion: string
  budgetRollouts: number
  extraComboLines: string
  maxSpanSteps: number
  dryRun: boolean
  quiet: boolean
}

function parseCli(): Cli {
  const { values } = parseArgs({
    options: {
      assertions: { type: "string" },
      "run-dir": { type: "string" },
      out: { type: "string", default: "" },
      game: { type: "string", default: "" },
      rollouts: { type: "string", default: "8" },
      permutations: { type: "string", default: "4" },
      "seed-set": { type: "string", default: "w32-macro-v1" },
      "batch-size": { type: "string", default: "4" },
      "max-macros": { type: "string", default: "20" },
      "max-games": { type: "string", default: "0" },
      "timeout-ms": { type: "string", default: "45000" },
      "bootstrap-iterations": { type: "string", default: "1000" },
      "game-version": { type: "string", default: "" },
      "budget-rollouts": { type: "string", default: "0" },
      "extra-combo-lines": { type: "string", default: "" },
      "max-span-steps": { type: "string", default: "12" },
      "dry-run": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
    },
    strict: true,
  })
  if (!values.assertions) {
    console.error("缺少 --assertions <plan.json.anchor-assertions.json>")
    process.exit(1)
  }
  if (!values["run-dir"]) {
    console.error("缺少 --run-dir <plan:batch run 目录（含 game-*/game_state_log.json）>")
    process.exit(1)
  }
  const rollouts = Number.parseInt(values.rollouts!, 10)
  const permutations = Number.parseInt(values.permutations!, 10)
  if (!Number.isInteger(rollouts) || rollouts < 2) {
    console.error(`--rollouts 必须是 ≥2 的整数（收到 ${values.rollouts}）`)
    process.exit(1)
  }
  if (!Number.isInteger(permutations) || permutations < 1) {
    console.error(`--permutations 必须是 ≥1 的整数（收到 ${values.permutations}）`)
    process.exit(1)
  }
  return {
    assertions: resolve(values.assertions!),
    runDir: resolve(values["run-dir"]!),
    out: values.out!,
    game: values.game!,
    rollouts,
    permutations,
    seedSet: values["seed-set"]!,
    batchSize: Number.parseInt(values["batch-size"]!, 10),
    maxMacros: Number.parseInt(values["max-macros"]!, 10),
    maxGames: Number.parseInt(values["max-games"]!, 10),
    timeoutMs: Number.parseInt(values["timeout-ms"]!, 10),
    bootstrapIterations: Number.parseInt(values["bootstrap-iterations"]!, 10),
    gameVersion: values["game-version"]!,
    budgetRollouts: Number.parseInt(values["budget-rollouts"]!, 10),
    extraComboLines: values["extra-combo-lines"]!,
    maxSpanSteps: Number.parseInt(values["max-span-steps"]!, 10),
    dryRun: values["dry-run"]!,
    quiet: values.quiet!,
  }
}

interface ExtractedGame {
  dirName: string
  side: 0 | 1 | null
  decisions: GlobalDecision[]
  stateAt: (entryIndex: number) => ReturnType<typeof deserializeGameStateLog>[number]["state"]
}

async function scanGame(args: {
  dirName: string
  runDir: string
  data: ReturnType<typeof getData>
  cli: Cli
  log: (...a: unknown[]) => void
}): Promise<ExtractedGame | null> {
  const dir = join(args.runDir, args.dirName)
  let rawLog: Parameters<typeof deserializeGameStateLog>[1]
  try {
    rawLog = JSON.parse(await readFile(join(dir, "game_state_log.json"), "utf-8"))
  } catch {
    return null
  }
  let side: 0 | 1 | null = null
  try {
    const trace = JSON.parse(await readFile(join(dir, "plan_trace.json"), "utf-8")) as {
      side?: unknown
    }
    if (trace.side === 0 || trace.side === 1) side = trace.side
  } catch {
    // plan_trace 可选：缺则无法判定主计划侧（该局不计入宏单元选取）
  }
  const entries = deserializeGameStateLog(args.data, rawLog)
  const sim = new SimAdapter(args.data)
  const extraction = await extractDecisionPoints(entries, sim, {
    maxCandidatesPerProbe: 16,
    targetSpan: 4,
    probeAmbiguity: false,
    onProgress: (done, total) => {
      if (!args.cli.quiet && total > 0 && (done % 40 === 0 || done === total)) {
        args.log(`  ${args.dirName} 决策点探测 ${done}/${total}`)
      }
    },
  })
  const decisions: GlobalDecision[] = extraction.points
    .map((p) => ({
      entry_index: p.entryIndex,
      identity: p.identity.identity,
      def_id:
        p.identity.skillDefinitionId ??
        p.identity.cardDefinitionId ??
        p.identity.characterDefinitionId,
      round: p.round,
      actor: p.actor,
    }))
    .sort((a, b) => a.entry_index - b.entry_index)
  return {
    dirName: args.dirName,
    side,
    decisions,
    stateAt: (entryIndex: number) => entries[entryIndex]!.state,
  }
}

async function main() {
  const cli = parseCli()
  const log = (...a: unknown[]) => {
    if (!cli.quiet) console.error("[macro-attribution]", ...a)
  }
  const started = Date.now()
  const warnings: string[] = []

  // ── 声明侧 ────────────────────────────────────────────────────────────────
  const assertionsRaw = JSON.parse(await readFile(cli.assertions, "utf-8")) as {
    version?: string
    comboLines?: AnchorComboLineLike[]
  }
  if (assertionsRaw.version !== "AnchorAssertionsV1") {
    console.error(
      `--assertions 产物 version 不符：${String(assertionsRaw.version)}（期望 AnchorAssertionsV1）`,
    )
    process.exit(1)
  }
  const comboLines = Array.isArray(assertionsRaw.comboLines) ? assertionsRaw.comboLines : []
  const llmDeclared = macroInputsOfComboLines(comboLines, "comboLine")
  for (const s of llmDeclared.skipped) {
    warnings.push(`声明 comboLines[${s.index}]「${s.name}」无法折叠：${s.reason}`)
  }
  // 手工补充声明（task 允许的降级路径：LLM 声明覆盖不足时人工登记宏单元）。
  // 与 LLM 产物**分开记账**，declared_by=manual 进报告与 warning，绝不冒充 comboLine。
  let manualLines: AnchorComboLineLike[] = []
  let manualDeclared: DeclaredMacroSet = { macros: [], skipped: [] }
  if (cli.extraComboLines) {
    const raw = JSON.parse(await readFile(resolve(cli.extraComboLines), "utf-8")) as unknown
    manualLines = parseExtraComboLinesFile(raw)
    manualDeclared = macroInputsOfComboLines(manualLines, "manual")
    for (const s of manualDeclared.skipped) {
      warnings.push(`手工声明 manualLines[${s.index}]「${s.name}」无法折叠：${s.reason}`)
    }
    warnings.push(
      `**手工注入**：--extra-combo-lines 装载 ${manualDeclared.macros.length} 条宏单元（declared_by="manual"，非 LLM 产物，来源 ${cli.extraComboLines}）`,
    )
  }
  const declared: DeclaredMacroSet = {
    macros: [...llmDeclared.macros, ...manualDeclared.macros],
    skipped: [...llmDeclared.skipped, ...manualDeclared.skipped],
  }
  log(
    `声明 comboLine ${comboLines.length} 条（LLM）+ ${manualLines.length} 条（manual）⇒ 可用宏 ${declared.macros.length} 条` +
      `（comboLine ${llmDeclared.macros.length} / manual ${manualDeclared.macros.length}，跳过 ${declared.skipped.length}）`,
  )
  if (declared.macros.length === 0) {
    console.error("声明侧无可用宏（comboLines 全空或缺 steps[]）——停止，不伪造产物。")
    process.exit(1)
  }

  // ── run 目录 ──────────────────────────────────────────────────────────────
  const dirents = await readdir(cli.runDir, { withFileTypes: true })
  let gameDirs = dirents
    .filter((d) => d.isDirectory() && /^game-\d+$/.test(d.name))
    .map((d) => d.name)
    .sort()
  if (cli.game) gameDirs = gameDirs.filter((d) => d === cli.game)
  if (cli.maxGames > 0) gameDirs = gameDirs.slice(0, cli.maxGames)
  if (gameDirs.length === 0) {
    console.error(`run 目录 ${cli.runDir} 下没有匹配的 game-NNNN 目录（--game=${cli.game}）——停止。`)
    process.exit(1)
  }
  let version: Version = CURRENT_VERSION
  if (cli.gameVersion) {
    version = cli.gameVersion as Version
  } else {
    try {
      const summary = JSON.parse(await readFile(join(cli.runDir, "summary.json"), "utf-8")) as {
        gameVersion?: string
      }
      if (typeof summary.gameVersion === "string" && summary.gameVersion.length > 0) {
        version = summary.gameVersion as Version
      }
    } catch {
      // summary 可选
    }
  }
  const data = getData(version)
  log(`游戏数据版本 ${String(version)} ｜ 扫描 ${gameDirs.length} 局`)

  // ── 逐局折叠扫描（纯 CPU，无 LLM）────────────────────────────────────────
  const games: MacroGameScanRow[] = []
  const extracted = new Map<string, ExtractedGame>()
  for (const dirName of gameDirs) {
    const g = await scanGame({ dirName, runDir: cli.runDir, data, cli, log })
    if (g === null) {
      warnings.push(`${dirName}: 缺 game_state_log.json，跳过`)
      continue
    }
    extracted.set(dirName, g)
    if (g.side === null) {
      warnings.push(`${dirName}: plan_trace.json 缺 side（无法判定主计划侧）——该局不计入宏单元选取`)
      games.push({
        game_dir: dirName,
        side: null,
        decision_points: g.decisions.length,
        side_decision_points: 0,
        foldable: 0,
        complete: 0,
        matched_steps: 0,
        folds: [],
      })
      continue
    }
    const sideTrace = g.decisions.filter((d) => d.actor === g.side)
    const ordinals = ordinalTableOf(g.decisions, g.side, 0)
    const rows: MacroFoldRow[] = []
    for (const macro of declared.macros) {
      const row = foldRowOf(macro, sideTrace, ordinals)
      if (row !== null) rows.push(row)
    }
    const row: MacroGameScanRow = {
      game_dir: dirName,
      side: g.side,
      decision_points: g.decisions.length,
      side_decision_points: sideTrace.length,
      foldable: rows.length,
      complete: rows.filter((r) => r.complete).length,
      matched_steps: rows.reduce((a, r) => a + r.matched_steps, 0),
      folds: rows.map((r) => ({
        macro_id: r.macro_id,
        declared_steps: r.declared_steps,
        matched_steps: r.matched_steps,
        complete: r.complete,
      })),
    }
    games.push(row)
    log(
      `  ${dirName}: 决策点 ${g.decisions.length}（side ${g.side} ${sideTrace.length}）⇒ 可折叠宏 ${row.foldable}（完整 ${row.complete}），命中 ${row.matched_steps} 步`,
    )
  }

  // 选取：折叠宏最多 → 命中步最多 → 局名
  const ranked = [...games]
    .filter((g) => g.side !== null && g.foldable > 0)
    .sort(
      (a, b) =>
        b.foldable - a.foldable ||
        b.matched_steps - a.matched_steps ||
        a.game_dir.localeCompare(b.game_dir),
    )
  if (ranked.length === 0) {
    console.error(
      "所有局都没有 ≥2 步的宏折叠成功——停止，不伪造产物（检查 comboLines 与轨迹 defId 是否同源）。",
    )
    process.exit(1)
  }
  const chosen = ranked[0]!
  const chosenGame = extracted.get(chosen.game_dir)!
  const side = chosenGame.side!
  const trace = chosenGame.decisions.filter((d) => d.actor === side)

  // 折叠两次是刻意的两段式：跨度（决定公共起点）与命中落点的 ordinal（依赖公共起点）互相依赖。
  const spans: MacroFoldRow[] = []
  for (const macro of declared.macros) {
    const row = foldRowOf(macro, trace, new Map())
    if (row !== null) spans.push(row)
  }
  const startEntry = Math.min(...spans.map((f) => f.from_entry_index))
  const ordinalTable = ordinalTableOf(chosenGame.decisions, side, startEntry)
  const rawFolds: MacroFoldRow[] = []
  for (const macro of declared.macros) {
    const row = foldRowOf(macro, trace, ordinalTable)
    if (row !== null) rawFolds.push(row)
  }
  const folds = markLooseFolds(rawFolds, cli.maxSpanSteps)
  const looseFolds = folds.filter((f) => f.loose)
  if (looseFolds.length > 0) {
    warnings.push(
      `以下折叠跨度 > --max-span-steps=${cli.maxSpanSteps}（贪心子序列允许跳过其它决策点 ⇒ 声明 2 步可摊到二十几个决策点上）：` +
        looseFolds.map((f) => `${f.label}(跨度 ${f.trace_steps} 步)`).join(", ") +
        "。读数照报，但不应当成紧凑宏读。",
    )
  }
  const mismatchedActions = folds.flatMap((f) =>
    f.matched_entries.filter((m) => !m.action_matches).map((m) => `${f.macro_id}#${m.entry_index}`),
  )
  if (mismatchedActions.length > 0) {
    warnings.push(
      `以下命中落点的 action 词与声明不同（defId 腿命中，如声明 playCard 落在 tune 上）：${mismatchedActions.join(", ")}`,
    )
  }
  const missingOrdinal = folds.flatMap((f) =>
    f.matched_entries.filter((m) => m.ordinal === null).map((m) => `${f.macro_id}#${m.entry_index}`),
  )
  if (missingOrdinal.length > 0) {
    warnings.push(`以下命中落点解析不出位置序号（不会进强制集合）：${missingOrdinal.join(", ")}`)
  }

  if (folds.length > cli.maxMacros) {
    console.error(
      `折叠出 ${folds.length} 个宏单元 > --max-macros=${cli.maxMacros}（截断 Shapley 上限 20）——请先做宏单元裁剪。`,
    )
    process.exit(1)
  }

  const foldMap = new Map(folds.map((f) => [f.macro_id, f]))
  const declaredSteps = folds.reduce((a, f) => a + f.declared_steps, 0)
  const matchedSteps = folds.reduce((a, f) => a + f.matched_steps, 0)
  const gameSelection = {
    strategy: cli.game ? "explicit --game" : "auto:折叠宏最多 → 命中步最多 → 局名",
    chosen: chosen.game_dir,
    reason: cli.game
      ? `--game ${cli.game} 指定`
      : `${games.length} 局中该局可折叠宏 ${chosen.foldable} 条（完整 ${chosen.complete}），命中 ${chosen.matched_steps} 步`,
  }
  log(`宏单元 ${folds.length} 条（${gameSelection.chosen}）⇒ 公共起点 entry #${startEntry}，宏侧 side ${side}`)

  // ── 截断 Shapley ──────────────────────────────────────────────────────────
  const units = folds.map((f) => f.macro_id)
  const plan = truncatedShapleyPlan({
    units,
    permutations: cli.permutations,
    seed: `${cli.seedSet}:${gameSelection.chosen}`,
  })
  const values = new Map<string, number>()
  const perSeedValues = new Map<string, number[]>()
  const coalitionRows: MacroCoalitionRow[] = []
  let rolloutsUsed = 0

  if (cli.dryRun) {
    warnings.push("--dry-run：未评估任何联盟值（Shapley 与效率公理读数在本报告里为 n/a）")
    log(`--dry-run：计划需评估 ${plan.subsets.length} 个联盟，跳过 rollout`)
  } else {
    const plannedRollouts = plan.subsets.length * cli.rollouts
    log(`计划评估 ${plan.subsets.length} 联盟 × K=${cli.rollouts} = ${plannedRollouts} rollouts`)
    if (cli.budgetRollouts > 0 && plannedRollouts > cli.budgetRollouts) {
      console.error(
        `预算闸：计划需 ${plannedRollouts} rollouts > --budget-rollouts=${cli.budgetRollouts}——请降低 --permutations / --rollouts。`,
      )
      process.exit(1)
    }
    const startState = chosenGame.stateAt(startEntry)
    for (const subset of plan.subsets) {
      const key = subsetKey(subset)
      const { forced, unavailable } = forcedStepsForCoalition({ units: subset, folds: foldMap, side })
      for (const u of unavailable) warnings.push(`联盟 {${key}}：${u}`)
      const t0 = Date.now()
      const estimate = await estimateForcedValue(startState, {
        side,
        perspective: side,
        forced,
        rollouts: cli.rollouts,
        pairedSeedSet: cli.seedSet,
        batchSize: cli.batchSize,
        bootstrapIterations: cli.bootstrapIterations,
        timeoutMs: cli.timeoutMs,
        data,
        stateRef: `${chosen.game_dir}#${startEntry}#${key}`,
      })
      rolloutsUsed += cli.rollouts
      values.set(key, estimate.phi.win_rate)
      perSeedValues.set(key, estimate.perSeed)
      const empty = perSeedValues.get(subsetKey([]))
      const zeroPerturbation =
        subset.length > 0 && empty !== undefined && identicalSeries(estimate.perSeed, empty)
      const forcingComplete = estimate.forcing.applied === estimate.forcing.total
      const naReasons: string[] = []
      if (!forcingComplete) {
        naReasons.push(`强制落点未全中（${estimate.forcing.applied}/${estimate.forcing.total}）`)
      }
      if (unavailable.length > 0) naReasons.push("有命中落点不在公共起点之后的决策序列里")
      if (zeroPerturbation) naReasons.push("逐种子零扰动（该位 π_plan 与 π_ref 同选）")
      coalitionRows.push({
        subset: key,
        units: [...subset].sort(),
        value: estimate.phi.win_rate,
        per_seed: estimate.perSeed,
        ci95: estimate.phi.ci95,
        forcing: estimate.forcing,
        forcing_complete: forcingComplete,
        zero_perturbation: zeroPerturbation,
        na: naReasons.length > 0,
        na_reasons: naReasons,
      })
      log(
        `  T={${key}} v=${pct(estimate.phi.win_rate)} 强制 ${estimate.forcing.applied}/${estimate.forcing.total} ` +
          `${naReasons.length > 0 ? `n/a(${naReasons.join("；")})` : "ok"} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
      )
    }
  }

  // ── 结算 ─────────────────────────────────────────────────────────────────
  const unitReadings: MacroUnitReading[] = []
  const shapleyRows: MacroAttributionV1["shapley"] = []
  let efficiencyGap: number | null = null
  const valuesComplete = plan.subsets.every((s) => values.has(subsetKey(s)))
  if (!cli.dryRun && valuesComplete) {
    const settled = truncatedShapleyFromValues({ units, values, permutations: plan.permutations })
    efficiencyGap = settled.efficiencyGap
    const perSeedPhi = shapleyPerSeed({ units, perSeedValues, permutations: plan.permutations })
    for (const unit of units) {
      const fold = foldMap.get(unit)!
      const value = settled.shapley.get(unit) ?? 0
      const series = perSeedPhi.get(unit) ?? []
      const { sigma } = meanAndSigma(series)
      const ci =
        series.length > 1
          ? pairedBootstrapCi95(series, {
              iterations: cli.bootstrapIterations,
              seedKey: `${cli.seedSet}:${unit}`,
            })
          : null
      const naReasons: string[] = []
      if (ci === null) naReasons.push("逐种子序列不足（无法做配对 bootstrap）")
      else if (ciCrossesZero(ci)) naReasons.push("φ 的逐种子配对差分 95% CI 跨 0（子噪声）")
      if (series.length > 0 && series.every((v) => v === 0)) {
        naReasons.push("逐种子边际贡献全 0（恒为零操作）")
      }
      const have = fold.matched_entries.filter((m) => m.ordinal !== null && m.round >= 0).length
      if (have < fold.matched_steps) naReasons.push(`只有 ${have}/${fold.matched_steps} 个命中落点可强制`)
      unitReadings.push({
        unit_id: unit,
        label: fold.label,
        value,
        ci95: ci,
        permutations: plan.permutations.length,
        per_seed: series,
        sigma_d: sigma,
        na: naReasons.length > 0,
        na_reasons: naReasons,
      })
      shapleyRows.push({
        unit_id: unit,
        value,
        ci95: ci,
        permutations: plan.permutations.length,
      })
    }
    if (efficiencyGap !== null && Math.abs(efficiencyGap) >= 1e-9) {
      warnings.push(
        `效率公理机检未过：|Σφ − (v(N) − v(∅))| = ${Math.abs(efficiencyGap).toExponential(3)} ≥ 1e-9`,
      )
    }
  } else if (!cli.dryRun) {
    warnings.push("联盟值表不齐，跳过 Shapley 结算")
  }

  const declaredById = new Map(declared.macros.map((m) => [m.macro_id, m]))
  const unitsOut: MacroUnitV1[] = folds.map((f) => ({
    macro_id: f.macro_id,
    declared_by: f.declared_by,
    label: f.label,
    steps: (declaredById.get(f.macro_id)?.steps ?? []).map((s, i) => ({
      step_index: i,
      identity: s.identity ?? null,
      text: s.text,
    })),
    trace_span: {
      game_id: chosenGame.dirName,
      from_entry_index: f.from_entry_index,
      to_entry_index: f.to_entry_index,
      step_count: f.trace_steps,
    },
    // L2 本层只结算截断 Shapley；折叠跨度的 ΔΦ 需另两次 Φ 估计（预算独立）
    delta_phi: null,
    delta_phi_ci95: null,
  }))
  warnings.push(
    "units[].delta_phi 恒 null：本层只结算截断 Shapley；折叠跨度的 ΔΦ 需「首步前 / 末步后」两次 Φ 估计（W3.1 的窗口设施可直接复用，预算独立）。",
  )
  const noPerturbation = coalitionRows.filter((c) => c.zero_perturbation).length
  if (!cli.dryRun && noPerturbation > 0) {
    warnings.push(
      `${noPerturbation}/${coalitionRows.length} 个非空联盟逐种子零扰动（该位 π_plan 与 π_ref 同选）⇒ 这些联盟值不携带扰动信息。`,
    )
  }

  const report: MacroAttributionReportV1 = {
    schema_version: "macro_attr.v1",
    generated_at: new Date().toISOString(),
    game_id: chosenGame.dirName,
    perspective: side,
    ref_policy: "baseline-policy",
    paired_seed_set: cli.seedSet,
    decl_source: cli.assertions,
    units: unitsOut,
    shapley: shapleyRows,
    efficiency_check: {
      units_total: units.length,
      trace_delta_phi_total: null,
      gap: efficiencyGap,
    },
    warnings,
    run_dir: cli.runDir,
    assertions_path: cli.assertions,
    decl_combo_lines: comboLines.length,
    decl_macros: declared.macros.length,
    declaration_mix: {
      llm_combo_lines: comboLines.length,
      llm_macros: llmDeclared.macros.length,
      manual_combo_lines: manualLines.length,
      manual_macros: manualDeclared.macros.length,
      extra_combo_lines_path: cli.extraComboLines ? resolve(cli.extraComboLines) : null,
    },
    skipped_declarations: declared.skipped,
    game_selection: gameSelection,
    games,
    macro_side: side,
    macro_start_entry_index: startEntry,
    folds,
    coalitions: coalitionRows,
    unit_readings: unitReadings,
    fold_summary: {
      declared_steps: declaredSteps,
      matched_steps: matchedSteps,
      hit_rate: declaredSteps > 0 ? matchedSteps / declaredSteps : 0,
      macros_declared: declared.macros.length,
      macros_folded: folds.length,
      macros_complete: folds.filter((f) => f.complete).length,
    },
    no_perturbation_coalitions: noPerturbation,
    epoch: {
      rollouts_per_value: cli.rollouts,
      coalitions: coalitionRows.length,
      rollouts: rolloutsUsed,
      permutations: plan.permutations.length,
    },
    elapsed_ms: Date.now() - started,
    dry_run: cli.dryRun,
  }

  const outDir = cli.out ? resolve(cli.out) : join(cli.runDir, "macro-attribution")
  await mkdir(outDir, { recursive: true })
  await writeFile(
    join(outDir, "macro-attribution.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf-8",
  )
  await writeFile(
    join(outDir, "macro-attribution.md"),
    `${formatMacroAttributionReport(report)}\n`,
    "utf-8",
  )

  console.log(
    JSON.stringify(
      {
        game_id: report.game_id,
        macro_side: report.macro_side,
        macro_start_entry_index: report.macro_start_entry_index,
        units: report.unit_readings.length,
        macros_folded: report.fold_summary.macros_folded,
        fold_hit_rate: report.fold_summary.hit_rate,
        coalitions: report.epoch.coalitions,
        rollouts: report.epoch.rollouts,
        permutations: report.epoch.permutations,
        units_na: report.unit_readings.filter((u) => u.na).length,
        efficiency_gap: report.efficiency_check.gap,
        shapley: report.unit_readings.map((u) => ({
          unit: u.label,
          phi: u.na ? "n/a" : u.value,
          ci95: u.ci95,
        })),
        dry_run: report.dry_run,
        elapsed_ms: report.elapsed_ms,
        out: outDir,
      },
      null,
      2,
    ),
  )
}

if (process.argv[1] && /run-macro-attribution\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
