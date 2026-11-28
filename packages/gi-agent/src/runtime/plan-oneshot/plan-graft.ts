// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * plan-graft — 路线换轴的**单元级嫁接**（纯函数，无 I/O）与 alternates 旁档 schema。
 *
 * r0 多候选起草（plan:author --candidates N）把路线决策从"一次抽样的运气"变成
 * 显式选择：N 个候选独立起草、评审择一落地，落选候选进 `<out>.alternates.json`
 * 供反思期换轴。换轴粒度 = GamePlan 结构单元（决定稿 2026-09-08）：
 * `opening`（整体）/ `fallback`（policy）/ `rules`（全局链整体）/ `phase:<phaseId>`
 * （整链：when + rules）——**不按 opening vs 斩杀轴的功能轴二分**。
 * 2026-09-15 P1 增 `intent:<id>`（GamePlanV2，设计 §4.6）：整意图替换/追加，
 * 语义同 `phase:<id>` 的 in-place-or-append。
 *
 * 语义：
 * - `opening` / `fallback` / `rules` → 用候选树的对应单元整体替换工作树；
 * - `phase:<id>` → 工作树已有该 phaseId 时原位替换（when + rules），否则**追加到
 *   phases 末尾**（保持候选树内部相位顺序的语义简单化：追加位置的运行时优先级
 *   由 phase 的 when 决定，phases 数组顺序只影响静态展示）；
 * - `intent:<id>` → 工作树已有该意图 id 时**原位替换整意图**（rules/next/判定/
 *   horizon/entry 全量），否则追加到 `intents` 末尾（意图顺序无语义，§3.2）；
 *   工作树原本无 `intents` 键时新建数组（不自动升版，version 保持工作树原值——
 *   升版只由 author/reflect 显式产出，§3.3）；
 * - 未列入 units 的部分一律保留工作树原值；输入不被修改（structuredClone）。
 *
 * 守卫（checkGraftUnits，纯函数）：unit 语法、单次 ≤2 个、本 run 累计 ≤2 个、
 * phaseId / intentId 必须存在于**候选树**、不得重复采纳（候选自身 adoptedUnits ∪
 * 本 run 已嫁接集合）。**intent 新增守卫（§4.6）**：嫁接后必须过 V2 结构校验——
 * 传入 `opts.working` 时本函数会模拟嫁接并跑 `intentMeshIssues`（id 唯一 /
 * entry_priority 唯一 / 同源边 priority 唯一 / **边闭合性**）；边闭合性只能在工作树
 * ∪ 候选树的合体上判定，故调用方应传 working（run-plan-reflect 的 switch_route 已传）。
 * 调用方（reflect 的 switch_route）负责 run 级状态与 validate / lint / 静态回放核验。
 */

import type { GamePlanV1 } from "./game-plan-v1.js"
import type { AnyGamePlanV1V2, PlanIntentV2 } from "./game-plan-v2.js"

export const PLAN_ALTERNATES_VERSION = "PlanAlternatesV1"

/** 换轴单元：GamePlan 结构单元（`intent:<id>` 为 GamePlanV2 增量，§4.6） */
export type GraftUnit = "opening" | "fallback" | "rules" | `phase:${string}` | `intent:${string}`

/** 落选/全部候选（`<out>.alternates.json` 的 candidates[]） */
export interface AlternateCandidate {
  /** r0 起草序号（0 起，与候选 review 的 choice 同域） */
  index: number
  /** 模型自标注路线标签（如 控制/中速/节奏/组合技/OTK/快攻） */
  archetype: string
  /** 评审对该候选的一句话短评（缺省空串） */
  reviewNote: string
  /** 已被 switch_route 嫁接的单元（r0 起草时为 []） */
  adoptedUnits: string[]
  plan: GamePlanV1
}

/** `<out>.alternates.json` / run 目录 `plan.side<N>.alternates.json` */
export interface PlanAlternatesSidecar {
  version: typeof PLAN_ALTERNATES_VERSION
  /** 仅 --game-version 显式钉版本时写入（与 context.gameVersion 契约同口径） */
  gameVersion?: string
  deckCode: string
  /** 评审选中的候选 index（reflect 换轴不得再选它——它就是已落地的树） */
  chosenIndex: number
  createdAt: string
  /** 全部候选（含被选中的那个——reflect 需要完整集合判断路线差异） */
  candidates: AlternateCandidate[]
}

export function buildAlternatesSidecar(args: {
  deckCode: string
  chosenIndex: number
  candidates: readonly AlternateCandidate[]
  gameVersion?: string
  createdAt?: string
}): PlanAlternatesSidecar {
  return {
    version: PLAN_ALTERNATES_VERSION,
    ...(args.gameVersion !== undefined ? { gameVersion: args.gameVersion } : {}),
    deckCode: args.deckCode,
    chosenIndex: args.chosenIndex,
    createdAt: args.createdAt ?? new Date().toISOString(),
    candidates: args.candidates.map((c) => structuredClone(c)),
  }
}

/** 候选 index → 已采纳单元集合（switch_route 的重复嫁接守卫输入） */
export function adoptedUnitMap(sidecar: PlanAlternatesSidecar): Map<number, Set<string>> {
  const map = new Map<number, Set<string>>()
  for (const c of sidecar.candidates ?? []) map.set(c.index, new Set(c.adoptedUnits ?? []))
  return map
}

/** 候选形状摘要（替代路线参考段用：不注入整棵树，只给可判读的形态） */
export function planShapeSummary(plan: GamePlanV1): string {
  const active = plan.opening?.chooseActive?.[0]?.characterDefId
  const phases = plan.phases ?? []
  const phaseIds = phases.map((p) => p.phaseId).join("/")
  return `opening first=${active ?? "?"}; phases=${phases.length}${phaseIds !== "" ? ` (${phaseIds})` : ""}; global rules=${plan.rules?.length ?? 0}; fallback=${plan.fallback?.policy ?? "?"}`
}

/** 单元语法归一：非法返回 null（不做存在性判断——那是 checkGraftUnits 的事） */
export function normalizeGraftUnit(raw: unknown): GraftUnit | null {
  if (typeof raw !== "string") return null
  const unit = raw.trim()
  if (unit === "opening" || unit === "fallback" || unit === "rules") return unit
  const phase = /^phase:(.+)$/.exec(unit)
  if (phase) return `phase:${phase[1]}`
  // intent:<id>（GamePlanV2，§4.6）：id 非空；`:` 由意图 id 校验 #1 排除
  const intent = /^intent:(.+)$/.exec(unit)
  return intent ? `intent:${intent[1]}` : null
}

/** 计划声明的意图网（V1 / 非数组 ⇒ 空数组） */
function intentsOf(plan: AnyGamePlanV1V2): PlanIntentV2[] {
  const intents = (plan as { intents?: unknown }).intents
  return Array.isArray(intents) ? (intents as PlanIntentV2[]) : []
}

/**
 * GamePlanV2 意图网的**结构校验**（纯函数，无 deck 依赖；§3.4 的 #1/#2/#3/#5）。
 * 用于 graft 后的边闭合性核验（§4.6）：整体替换局部规则/意图可能引用到被替换掉
 * 的意图 id ⇒ 必须重跑。返回人读 issue 列表（空 = 通过）。
 * 不校验：#4（恒真入口互斥）/ #6–#11 等需要牌表或语义判断的项（那些仍走
 * validateGamePlan 的完整路径）。
 */
export function intentMeshIssues(plan: AnyGamePlanV1V2): string[] {
  const intents = intentsOf(plan)
  if (intents.length === 0) return []
  const issues: string[] = []
  const ids = new Set<string>()
  for (const [i, intent] of intents.entries()) {
    if (typeof intent?.id !== "string" || intent.id.length === 0) {
      issues.push(`intents[${i}].id must be a non-empty string`)
      continue
    }
    if (ids.has(intent.id)) issues.push(`intents[${i}].id "${intent.id}" is duplicated`)
    ids.add(intent.id)
  }
  const entryPriorities = new Map<number, string>()
  for (const intent of intents) {
    if (typeof intent?.entry_priority !== "number") continue
    const prev = entryPriorities.get(intent.entry_priority)
    if (prev !== undefined) {
      issues.push(`entry_priority ${intent.entry_priority} is shared by "${prev}" and "${intent.id}" (arbitration must be a total order)`)
    } else {
      entryPriorities.set(intent.entry_priority, intent.id)
    }
  }
  for (const intent of intents) {
    const seen = new Set<number>()
    for (const edge of intent.next ?? []) {
      if (!ids.has(edge.to)) {
        issues.push(`intent "${intent.id}" has an edge to "${edge.to}" which is not declared in intents (edge closure, §3.4 #2)`)
      }
      if (seen.has(edge.priority)) {
        issues.push(`intent "${intent.id}" declares two edges with priority ${edge.priority} (must be unique per source, §3.4 #3)`)
      }
      seen.add(edge.priority)
    }
  }
  return issues
}

export interface GraftGuardOptions {
  /** 该候选已采纳的单元（sidecar.adoptedUnits） */
  adopted?: ReadonlySet<string>
  /** 本 run 已从任意候选嫁接的单元 */
  graftedThisRun?: ReadonlySet<string>
  /** 单次调用上限（默认 2）与本 run 累计上限（默认同值） */
  maxUnits?: number
  /**
   * 工作树（GamePlanV2 graft 的**边闭合性**核验必需）：提供时，若 units 含
   * `intent:<id>`，本函数模拟嫁接并跑 `intentMeshIssues`（§4.6）。缺省 = 跳过
   * 闭合性核验（旧调用点行为零变化，但意图嫁接的调用方**应**传它）。
   */
  working?: AnyGamePlanV1V2
}

/**
 * 换轴单元守卫（纯函数）：返回归一化后的 units 或全部错误（一次列全，便于回注）。
 * 不做跨 run 状态管理（graftedThisRun 由调用方传入）。
 */
export function checkGraftUnits(
  candidate: AnyGamePlanV1V2,
  units: unknown,
  opts: GraftGuardOptions = {},
): { ok: true; units: GraftUnit[] } | { ok: false; errors: string[] } {
  const maxUnits = opts.maxUnits ?? 2
  const errors: string[] = []
  const list = Array.isArray(units) ? units : []
  if (!Array.isArray(units) || list.length === 0) {
    return { ok: false, errors: ["units must be a non-empty array (choose from opening / fallback / rules / phase:<phaseId> / intent:<intentId>; at most 2 per call)"] }
  }
  const normalized: GraftUnit[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    const unit = normalizeGraftUnit(raw)
    if (unit === null) {
      errors.push(`unit ${JSON.stringify(raw)} is invalid (choose from opening / fallback / rules / phase:<phaseId> / intent:<intentId>)`)
      continue
    }
    if (seen.has(unit)) {
      errors.push(`unit "${unit}" is repeated in this call`)
      continue
    }
    seen.add(unit)
    normalized.push(unit)
  }
  if (normalized.length > maxUnits) {
    errors.push(`at most ${maxUnits} units can be grafted per call (got ${normalized.length})`)
  }
  const candidateIntentIds = new Set(intentsOf(candidate).map((i) => i.id))
  for (const unit of normalized) {
    if (unit.startsWith("phase:") && !(candidate.phases ?? []).some((p) => p.phaseId === unit.slice("phase:".length))) {
      errors.push(`unit "${unit}" does not exist in the candidate tree (the phaseId must be among the candidate tree's phases)`)
    }
    if (unit.startsWith("intent:") && !candidateIntentIds.has(unit.slice("intent:".length))) {
      errors.push(`unit "${unit}" does not exist in the candidate tree (the intentId must be among the candidate tree's intents, §4.6)`)
    }
    if (opts.adopted?.has(unit)) {
      errors.push(`unit "${unit}" was already adopted by this candidate (adoptedUnits) and cannot be grafted again`)
    }
    if (opts.graftedThisRun?.has(unit)) {
      errors.push(`unit "${unit}" was already grafted from another candidate in this run and cannot be grafted again`)
    }
  }
  if (opts.graftedThisRun !== undefined && normalized.length <= maxUnits && opts.graftedThisRun.size + normalized.length > maxUnits) {
    errors.push(`this run has already grafted ${opts.graftedThisRun.size} units; ${normalized.length} more would exceed the per-run limit of ${maxUnits} (guards against flip-flopping between routes)`)
  }
  // 嫁接后 V2 结构校验（边闭合性；§4.6）。需要工作树才能判定"候选的边目标在合体后是否存在"。
  if (errors.length === 0 && normalized.some((u) => u.startsWith("intent:")) && opts.working !== undefined) {
    const grafted = applyRouteGraft(opts.working, candidate, normalized).plan
    for (const issue of intentMeshIssues(grafted)) {
      errors.push(`post-graft V2 check failed: ${issue}`)
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, units: normalized }
}

/** applyRouteGraft 的可变视图（graft 可能新增 `intents` 键而不升版，§4.6） */
interface MutablePlanView {
  opening: GamePlanV1["opening"]
  fallback: GamePlanV1["fallback"]
  rules?: GamePlanV1["rules"]
  phases?: GamePlanV1["phases"]
  intents?: PlanIntentV2[]
}

/**
 * 单元级嫁接：工作树 = 基底，候选树 = 单元来源。返回新树（输入不被修改）。
 * 非法/候选树中缺失的单元被跳过（调用方应先过 checkGraftUnits；此处兜底）。
 *
 * 类型说明：返回 `T`（= 工作树类型）但意图嫁接可能给 V1 树注入 `intents` 键——
 * 这是刻意的「不自动升版」口径（§3.3：升版会改 planId，破坏归档/portfolio 断言），
 * 后置校验（`intentMeshIssues` / `validateGamePlan`）由调用方执行（§4.6）。
 */
export function applyRouteGraft<T extends AnyGamePlanV1V2>(
  working: T,
  candidate: AnyGamePlanV1V2,
  units: readonly unknown[],
): { plan: T; applied: string[] } {
  const out = structuredClone(working) as unknown as MutablePlanView
  const applied: string[] = []
  const seen = new Set<string>()
  for (const raw of units) {
    const unit = normalizeGraftUnit(raw)
    if (unit === null || seen.has(unit)) continue
    seen.add(unit)
    if (unit === "opening") {
      out.opening = structuredClone(candidate.opening)
    } else if (unit === "fallback") {
      out.fallback = structuredClone(candidate.fallback)
    } else if (unit === "rules") {
      out.rules = structuredClone(candidate.rules ?? [])
    } else if (unit.startsWith("phase:")) {
      const phaseId = unit.slice("phase:".length)
      const source = (candidate.phases ?? []).find((p) => p.phaseId === phaseId)
      if (source === undefined) continue
      const idx = (out.phases ?? []).findIndex((p) => p.phaseId === phaseId)
      if (idx >= 0) out.phases![idx] = structuredClone(source)
      else out.phases = [...(out.phases ?? []), structuredClone(source)]
    } else {
      // intent:<id>（§4.6）：in-place-or-append，整意图替换（rules/next/判定/horizon/entry）
      const intentId = unit.slice("intent:".length)
      const source = intentsOf(candidate).find((i) => i.id === intentId)
      if (source === undefined) continue
      const idx = (out.intents ?? []).findIndex((i) => i.id === intentId)
      if (idx >= 0) out.intents![idx] = structuredClone(source)
      else out.intents = [...(out.intents ?? []), structuredClone(source)]
    }
    applied.push(unit)
  }
  return { plan: out as unknown as T, applied }
}
