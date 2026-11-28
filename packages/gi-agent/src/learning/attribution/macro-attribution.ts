// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L2 宏行动层纯函数（spec §三 L2）：声明宏单元 → 轨迹落点折叠 + 截断 Shapley。
 *
 * 本模块**不碰引擎**：值函数 v(T) 由调用方（CLI）用 `window-counterfactual.ts` 的
 * 强制续打设施预先算好，本模块只做
 * 1. **折叠**：把声明式 `comboLine`（steps: defId/文本序列）对齐到真实轨迹的决策点序列
 *    （W3.1 的 `window-slices.json` 已产出逐决策点机械身份），得到宏的轨迹跨度；
 * 2. **截断 Shapley**：单元 ≤20 时用置换采样估 Shapley；采样集合先由
 *    `truncatedShapleyPlan` 生成（供调用方只评估需要的联盟），再由
 *    `truncatedShapleyFromValues` 纯计算。
 *
 * 效率公理（spec §一）：对**每一组**采样置换，Σ 边际贡献恒等于 v(N) − v(∅) ⇒
 * 采样平均后仍严格成立（有单测钉住）。
 */

import { mulberry32 } from "./potential.js"

/** 声明侧的宏单元输入（锚点 `comboLines` 条目 / L1 显著组合 / 人工登记）。 */
export interface DeclaredMacroInput {
  macro_id: string
  label: string
  declared_by: "comboLine" | "window_synergy" | "manual"
  steps: Array<{
    /** 声明里的 defId（能解析时）；纯文本声明为 null */
    def_id: number | null
    /** 目标机械身份（如 `useSkill#13062`）；声明只有文本时为 null */
    identity?: string | null
    /** 声明原文（人读 + 匹配兜底） */
    text: string
  }>
}

/** 轨迹侧观测：一个真行动决策点的机械身份（W3.1 切片产物直接可用）。 */
export interface TraceDecision {
  entry_index: number
  identity: string
  /** 从 identity 解析出的 defId（`useSkill#13062` → 13062） */
  def_id: number | null
}

/** 单个声明的折叠结果。 */
export interface MacroFoldResult {
  macro_id: string
  label: string
  declared_by: DeclaredMacroInput["declared_by"]
  /** 声明步数 */
  declared_steps: number
  /** 命中步数（按顺序贪心匹配） */
  matched_steps: number
  /** 宏跨度（entry 下标区间，闭区间） */
  from_entry_index: number
  to_entry_index: number
  /** 宏内实际步数（轨迹上 from..to 的决策点数） */
  trace_steps: number
  /** 折叠是否完整（命中全部声明步） */
  complete: boolean
}

/** `useSkill#13062` → 13062；无法解析返回 null。 */
export function defIdOfIdentity(identity: string | null | undefined): number | null {
  if (!identity) return null
  const m = /#(\d+)$/.exec(identity)
  return m ? Number.parseInt(m[1]!, 10) : null
}

/** 从画像切片步骤构造轨迹侧观测序列（供折叠用）。 */
export function traceDecisionsOf(
  steps: ReadonlyArray<{ entry_index: number; identity: string; skill_definition_id?: number | null; card_definition_id?: number | null; character_definition_id?: number | null }>,
): TraceDecision[] {
  return steps.map((s) => ({
    entry_index: s.entry_index,
    identity: s.identity,
    def_id:
      s.skill_definition_id ??
      s.card_definition_id ??
      s.character_definition_id ??
      defIdOfIdentity(s.identity),
  }))
}

/**
 * 逐声明步的贪心子序列匹配（**单一判据来源**）：返回与 `macro.steps` 等长的数组，
 * 命中的步给出轨迹决策点，未命中为 `null`。
 *
 * 匹配判据：声明步的 `identity` 命中同一机械身份，或 `def_id` 命中轨迹决策点的 defId，
 * 或声明文本里出现轨迹身份的字面量（弱兜底）。命中后游标前移（可跳过轨迹上的其它
 * 决策点），未命中不前移（后续步仍从同一位置继续找）。
 *
 * `foldMacroToTrace` 用它算跨度；L2 的 CLI 用它取**命中落点**（逐宏的强制位置）。
 */
export function matchMacroSteps(
  macro: DeclaredMacroInput,
  trace: readonly TraceDecision[],
): Array<TraceDecision | null> {
  let cursor = 0
  const matches: Array<TraceDecision | null> = []
  for (const step of macro.steps) {
    let found: TraceDecision | null = null
    for (let i = cursor; i < trace.length; i++) {
      const candidate = trace[i]!
      const identityHit = step.identity != null && step.identity === candidate.identity
      const defIdHit = step.def_id != null && candidate.def_id === step.def_id
      const textHit =
        step.text.length > 0 &&
        (step.text.includes(candidate.identity) ||
          candidate.identity.includes(step.text.trim()))
      if (identityHit || defIdHit || textHit) {
        found = candidate
        cursor = i + 1
        break
      }
    }
    matches.push(found)
  }
  return matches
}

/**
 * 把一条声明折叠到轨迹：**按顺序贪心子序列匹配**（可跳过轨迹上的其它决策点）。
 *
 * 匹配判据见 `matchMacroSteps`。至少命中 2 步才认为折叠成功
 * （单步不构成宏；spec 的宏 = 多步单元）。
 */
export function foldMacroToTrace(
  macro: DeclaredMacroInput,
  trace: readonly TraceDecision[],
): MacroFoldResult | null {
  const matches = matchMacroSteps(macro, trace)
  const hits = matches.filter((m): m is TraceDecision => m !== null)
  const matched = hits.length
  const firstMatched: TraceDecision | null = hits[0] ?? null
  const lastMatched: TraceDecision | null = hits[hits.length - 1] ?? null
  if (matched < 2 || firstMatched === null || lastMatched === null) return null
  const from = firstMatched.entry_index
  const to = lastMatched.entry_index
  return {
    macro_id: macro.macro_id,
    label: macro.label,
    declared_by: macro.declared_by,
    declared_steps: macro.steps.length,
    matched_steps: matched,
    from_entry_index: from,
    to_entry_index: to,
    trace_steps: trace.filter((d) => d.entry_index >= from && d.entry_index <= to).length,
    complete: matched === macro.steps.length,
  }
}

/** 联盟键（单元 id 升序）。 */
export function subsetKey(units: readonly string[]): string {
  return units.length === 0 ? "∅" : [...units].sort().join("|")
}

/** 确定性 Fisher–Yates 置换（同 seed 同序）。 */
export function permutationOf(
  units: readonly string[],
  rand: () => number,
): string[] {
  const arr = [...units]
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j]!, arr[i]!]
  }
  return arr
}

export interface TruncatedShapleyPlan {
  /** 需要评估的联盟（含 ∅ 与全集），键 = subsetKey */
  subsets: string[][]
  /** 采样到的置换（节点序，供审计/复现） */
  permutations: string[][]
}

/**
 * 生成截断 Shapley 计划：置换采样（默认 2^k 截断为 `permutations` 组），
 * 返回需要评估的联盟去重集合（调用方只算这些 v(T)）。
 */
export function truncatedShapleyPlan(args: {
  units: readonly string[]
  permutations: number
  seed?: string
  onMissingValue?: "throw" | "skip"
}): TruncatedShapleyPlan {
  const units = [...args.units]
  const count = Math.max(1, args.permutations)
  if (units.length > 20) {
    throw new Error(
      `truncatedShapleyPlan: 单元数 ${units.length} > 20，超出 spec L2 的截断上限（请先做宏单元聚类/裁剪）`,
    )
  }
  const key = args.seed ?? "shapley"
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  const rand = mulberry32(h)
  const permutations: string[][] = []
  const subsets = new Map<string, string[]>()
  const add = (subset: string[]) => {
    subsets.set(subsetKey(subset), [...subset].sort())
  }
  add([])
  add(units)
  for (let p = 0; p < count; p++) {
    const perm = permutationOf(units, rand)
    permutations.push(perm)
    const prefix: string[] = []
    add(prefix)
    for (const u of perm) {
      prefix.push(u)
      add(prefix)
    }
  }
  return {
    subsets: [...subsets.values()],
    permutations,
  }
}

/** 给定联盟值表，按采样置换算截断 Shapley。 */
export function truncatedShapleyFromValues(args: {
  units: readonly string[]
  values: Map<string, number>
  permutations: readonly (readonly string[])[]
}): { shapley: Map<string, number>; evaluations: number; efficiencyGap: number | null } {
  const units = [...args.units]
  const grace = new Map<string, number>()
  for (const u of units) grace.set(u, 0)
  let used = 0
  for (const perm of args.permutations) {
    const prefix: string[] = []
    for (const u of perm) {
      const without = args.values.get(subsetKey(prefix))
      const withU = args.values.get(subsetKey([...prefix, u]))
      if (without == null || withU == null) {
        throw new Error(
          `truncatedShapleyFromValues: 缺联盟值 ${subsetKey(prefix)} 或 ${subsetKey([...prefix, u])}`,
        )
      }
      grace.set(u, grace.get(u)! + (withU - without))
      used++
      prefix.push(u)
    }
  }
  const n = args.permutations.length || 1
  const shapley = new Map<string, number>()
  for (const u of units) shapley.set(u, grace.get(u)! / n)
  const empty = args.values.get(subsetKey([]))
  const grand = args.values.get(subsetKey(units))
  let gap: number | null = null
  if (empty != null && grand != null) {
    const sum = [...shapley.values()].reduce((a, b) => a + b, 0)
    gap = sum - (grand - empty)
  }
  return { shapley, evaluations: used, efficiencyGap: gap }
}

/** 便捷：一步生成计划 + 由纯值函数结算（同步值函数；引擎侧见 CLI 的两段式用法）。 */
export function truncatedShapleyWithValueFn(args: {
  units: readonly string[]
  permutations: number
  seed?: string
  valueOf: (subset: readonly string[]) => number
}): { shapley: Map<string, number>; plan: TruncatedShapleyPlan; efficiencyGap: number | null } {
  const plan = truncatedShapleyPlan({ units: args.units, permutations: args.permutations, seed: args.seed })
  const values = new Map<string, number>()
  for (const subset of plan.subsets) values.set(subsetKey(subset), args.valueOf(subset))
  const result = truncatedShapleyFromValues({
    units: args.units,
    values,
    permutations: plan.permutations,
  })
  return { shapley: result.shapley, plan, efficiencyGap: result.efficiencyGap }
}
