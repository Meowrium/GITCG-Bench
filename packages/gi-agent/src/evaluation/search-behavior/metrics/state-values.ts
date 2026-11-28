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
 * metrics → statistics 的桥：把逐 seed 的 agreement 点聚合成"每个参照配置 × 每个
 * 状态一个值"，并带上 plan-macro / state-micro 需要的层级字段与抽样权重。
 *
 * 这个聚合是估计量的输入边界：下游只看到 `ReferenceStateValue`，
 * 看不到 seed 明细；seed 方差、翻转率、多项并列率作为附加读数一起带下去。
 * 没有任何有效种子的 (参照, 状态) 组合不产生值，只产生诊断——
 * **不能**用 0 或 0.5 补位。
 */

import { sortByActionKey } from "./action-keys.js"
import type { AgreementPointResult } from "./agreement.js"
import type { ChanceAgreementPointResult } from "./chance-agreement.js"
import { aggregateSeedAgreements } from "./seed-aggregation.js"
import type { HierarchyRow } from "../statistics/types.js"
import type { SplitName } from "./types.js"

/** 状态的层级与权重元数据（来自 `states.jsonl`）。 */
export interface StateMeta {
  stateId: string
  lineageId: string
  planId: string
  gameId: string
  split: SplitName
  samplingWeight: number
  strata?: Readonly<Record<string, string>>
}

/** 一个参照配置在一个状态上的有效值。 */
/**
 * 状态值的语义（t27 F1）：估计量必须知道自己在平均什么。
 *
 * - `agreement`：确定性参照（Greedy / Beam / ISMCTS）的 exact-match 0/1 均值；
 * - `chance-mass`：概率型参照（Uniform Random）的随机机会质量均值
 *   `mean_seed P(ref = LLM 动作)`，即"随机策略在多大概率上会碰巧选中该动作"。
 *
 * 两者**绝不能**混算：Random 的 exact/tie-aware 恒为 0/1 是均匀分布 tie 集合退化的
 * 口径假值，只能作展示，不能进 random-advantage、配对差或分类候选。
 */
export type StateValueKind = "agreement" | "chance-mass"

export interface ReferenceStateValue extends StateMeta {
  referenceKey: string
  referenceFamily: string
  implementationName: string
  configHash: string
  /** 该值的语义（决定它能不能进入 random-advantage / 分类候选）。 */
  seedValueKind: StateValueKind
  /** 该状态内多种子值的均值（即估计量使用的值）。 */
  value: number
  seedCount: number
  seedVariance: number
  flipRate: number
  /** 已评分种子里多项并列的比例。 */
  multiwayTieRate: number
  scoredSeedCount: number
  excludedSeedCount: number
}

export interface StateValueDiagnostic {
  stateId: string
  referenceKey: string
  reasons: string[]
}

export interface StateValuesBuildResult {
  values: ReferenceStateValue[]
  diagnostics: StateValueDiagnostic[]
}

/** 把状态数组折成查找表；重复 stateId 抛出（state 行必须唯一）。 */
export function stateMetaMap(states: readonly StateMeta[]): Map<string, StateMeta> {
  const map = new Map<string, StateMeta>()
  for (const state of states) {
    if (map.has(state.stateId)) {
      throw new Error(`stateMetaMap: duplicate stateId ${state.stateId}`)
    }
    map.set(state.stateId, state)
  }
  return map
}

export interface BuildStateValuesArgs {
  results: readonly AgreementPointResult[]
  states: ReadonlyMap<string, StateMeta> | readonly StateMeta[]
}

/**
 * 按 (referenceKey, stateId) 聚合种子并附上层级字段。
 *
 * 输出顺序固定（referenceKey、stateId 的 UTF-8 字节序），保证同一输入多次运行
 * 得到逐字节一致的结果，便于产物比对。
 */
export function buildReferenceStateValues(args: BuildStateValuesArgs): StateValuesBuildResult {
  const lookup =
    args.states instanceof Map ? args.states : stateMetaMap(args.states as readonly StateMeta[])
  interface Bucket {
    meta: StateMeta
    scored: { searchSeed: number; agreement: 0 | 1; multiwayTie: boolean }[]
    excluded: AgreementPointResult[]
    identity: AgreementPointResult
  }
  const buckets = new Map<string, Bucket>()
  for (const result of args.results) {
    const meta = lookup.get(result.stateId)
    if (!meta) continue
    const key = `${result.referenceKey}\u0000${result.stateId}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { meta, scored: [], excluded: [], identity: result }
      buckets.set(key, bucket)
    }
    if (result.status === "scored" && result.agreement !== null) {
      bucket.scored.push({
        searchSeed: result.searchSeed,
        agreement: result.agreement,
        multiwayTie: result.multiwayTie,
      })
    } else {
      bucket.excluded.push(result)
    }
  }

  const values: ReferenceStateValue[] = []
  const diagnostics: StateValueDiagnostic[] = []
  for (const bucket of buckets.values()) {
    const aggregate = aggregateSeedAgreements(
      bucket.scored.map((entry) => ({ searchSeed: entry.searchSeed, agreement: entry.agreement })),
    )
    if (aggregate === null) {
      const reasons: string[] = []
      for (const result of bucket.excluded) {
        for (const reason of result.exclusionReasons) {
          if (!reasons.includes(reason)) reasons.push(reason)
        }
      }
      diagnostics.push({
        stateId: bucket.meta.stateId,
        referenceKey: bucket.identity.referenceKey,
        reasons: reasons.length > 0 ? reasons : ["no-scored-seed"],
      })
      continue
    }
    const multiway = bucket.scored.filter((entry) => entry.multiwayTie).length
    values.push({
      ...bucket.meta,
      referenceKey: bucket.identity.referenceKey,
      referenceFamily: bucket.identity.referenceFamily,
      implementationName: bucket.identity.implementationName,
      configHash: bucket.identity.configHash,
      seedValueKind: "agreement",
      value: aggregate.mean,
      seedCount: aggregate.seedCount,
      seedVariance: aggregate.variance,
      flipRate: aggregate.flipRate,
      multiwayTieRate: multiway / bucket.scored.length,
      scoredSeedCount: aggregate.seedCount,
      excludedSeedCount: bucket.excluded.length,
    })
    if (bucket.excluded.length > 0) {
      const reasons: string[] = []
      for (const result of bucket.excluded) {
        for (const reason of result.exclusionReasons) {
          if (!reasons.includes(reason)) reasons.push(reason)
        }
      }
      diagnostics.push({
        stateId: bucket.meta.stateId,
        referenceKey: bucket.identity.referenceKey,
        reasons: reasons.map((reason) => `partial:${reason}`),
      })
    }
  }

  return {
    values: sortByActionKey(values, (value) => `${value.referenceKey}\u0000${value.stateId}`),
    diagnostics: sortByActionKey(
      diagnostics,
      (diagnostic) => `${diagnostic.referenceKey}\u0000${diagnostic.stateId}`,
    ),
  }
}

/**
 * 概率型参照的状态值：**先状态内聚合 seed，再交给估计量**（t27 F1）。
 *
 * 每个 (state, seed) 的值 = `chanceMass`（参照分配给被测动作的概率质量，
 * `scores[llmActionKey] ?? 0`）；状态值 = 该状态有效种子的**均值**。
 * 这不是"把逐点 meanMass 换个名字"：均值发生在状态内、权重来自种子数，
 * 之后 `toValueTable` / 层级估计量 / paired 差与区间全部按同一层级结构计算。
 *
 * 与 agreement 版的三处差异（都是显式口径，不补默认值）：
 * - `seedValueKind = "chance-mass"`；
 * - `flipRate` = 1 − 众数种子值占比（连续值按冻结容差分组：随机性不同才有意义，
 *   同 |A| 的均匀分布为 0）；
 * - `multiwayTieRate` 恒 0（概率质量没有"多项并列"的概念，不伪造）。
 */
export function buildChanceReferenceStateValues(args: {
  results: readonly ChanceAgreementPointResult[]
  states: ReadonlyMap<string, StateMeta> | readonly StateMeta[]
}): StateValuesBuildResult {
  const lookup =
    args.states instanceof Map ? args.states : stateMetaMap(args.states as readonly StateMeta[])
  interface Bucket {
    meta: StateMeta
    scored: { searchSeed: number; mass: number }[]
    excluded: ChanceAgreementPointResult[]
    identity: ChanceAgreementPointResult
  }
  const buckets = new Map<string, Bucket>()
  for (const result of args.results) {
    const meta = lookup.get(result.stateId)
    if (!meta) continue
    const key = `${result.referenceKey} ${result.stateId}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { meta, scored: [], excluded: [], identity: result }
      buckets.set(key, bucket)
    }
    if (result.status === "scored" && result.mass !== null) {
      bucket.scored.push({ searchSeed: result.searchSeed, mass: result.mass })
    } else {
      bucket.excluded.push(result)
    }
  }

  const values: ReferenceStateValue[] = []
  const diagnostics: StateValueDiagnostic[] = []
  for (const bucket of buckets.values()) {
    if (bucket.scored.length === 0) {
      const reasons: string[] = []
      for (const result of bucket.excluded) {
        for (const reason of result.exclusionReasons) {
          if (!reasons.includes(reason)) reasons.push(reason)
        }
      }
      diagnostics.push({
        stateId: bucket.meta.stateId,
        referenceKey: bucket.identity.referenceKey,
        reasons: reasons.length > 0 ? reasons : ["no-scored-seed"],
      })
      continue
    }
    const masses = bucket.scored.map((entry) => entry.mass)
    const mean = masses.reduce((sum, value) => sum + value, 0) / masses.length
    const variance =
      masses.reduce((sum, value) => sum + (value - mean) ** 2, 0) / masses.length
    // 众数占比（冻结容差内视为同一值）：1 − 众数占比 = 种子间分歧率
    const groups: { value: number; count: number }[] = []
    for (const mass of masses) {
      const hit = groups.find(
        (group) =>
          Math.abs(group.value - mass) <=
          CHANCE_STATE_TOLERANCE * Math.max(1, Math.abs(group.value), Math.abs(mass)),
      )
      if (hit) hit.count += 1
      else groups.push({ value: mass, count: 1 })
    }
    const modeShare = Math.max(...groups.map((group) => group.count)) / masses.length
    values.push({
      ...bucket.meta,
      referenceKey: bucket.identity.referenceKey,
      referenceFamily: bucket.identity.referenceFamily,
      implementationName: bucket.identity.implementationName,
      configHash: bucket.identity.configHash,
      seedValueKind: "chance-mass",
      value: mean,
      seedCount: masses.length,
      seedVariance: variance,
      flipRate: 1 - modeShare,
      multiwayTieRate: 0,
      scoredSeedCount: masses.length,
      excludedSeedCount: bucket.excluded.length,
    })
    if (bucket.excluded.length > 0) {
      const reasons: string[] = []
      for (const result of bucket.excluded) {
        for (const reason of result.exclusionReasons) {
          if (!reasons.includes(reason)) reasons.push(reason)
        }
      }
      diagnostics.push({
        stateId: bucket.meta.stateId,
        referenceKey: bucket.identity.referenceKey,
        reasons: reasons.map((reason) => `partial:${reason}`),
      })
    }
  }

  return {
    values: sortByActionKey(values, (value) => `${value.referenceKey} ${value.stateId}`),
    diagnostics: sortByActionKey(
      diagnostics,
      (diagnostic) => `${diagnostic.referenceKey} ${diagnostic.stateId}`,
    ),
  }
}

/** 状态内"同一 mass 值"的分组容差（只吸收浮点求和误差）。 */
export const CHANCE_STATE_TOLERANCE = 1e-9

/** 取出某一参照配置的值序列（按给定顺序过滤，保持顺序）。 */
export function selectReferenceValues(
  values: readonly ReferenceStateValue[],
  referenceKey: string,
): ReferenceStateValue[] {
  return values.filter((value) => value.referenceKey === referenceKey)
}

/** 该状态的 `samplingWeight` 是否可参与加权（必须有限且 > 0）。 */
export function isUsableSamplingWeight(weight: number): boolean {
  return Number.isFinite(weight) && weight > 0
}

export interface ValueTable {
  /** 参照无关的行（lineage / game / state / weight / split）。 */
  rows: HierarchyRow[]
  /** 参照键 → 与 `rows` 等长同序的值序列。 */
  values: Record<string, number[]>
  /** 被丢弃的非共同状态（只在部分参照里有值）。 */
  droppedStateIds: string[]
  referenceKeys: string[]
}

/**
 * 把多参照的逐状态值折成估计量可用的值表。
 *
 * 关键约束：只保留**全部参照都有值**的状态（共同有效状态集）。各对比较用不同
 * 分母是被禁止的，所以交集在入口处一次算清；被丢弃的状态单独返回，供排除账目。
 *
 * 同一 stateId 在不同参照里的层级字段必须一致（否则说明状态表被拼错了）。
 */
export function toValueTable(values: readonly ReferenceStateValue[]): ValueTable {
  const byReference = new Map<string, Map<string, ReferenceStateValue>>()
  for (const value of values) {
    let states = byReference.get(value.referenceKey)
    if (!states) {
      states = new Map<string, ReferenceStateValue>()
      byReference.set(value.referenceKey, states)
    }
    states.set(value.stateId, value)
  }
  const referenceKeys = [...byReference.keys()].sort()
  if (referenceKeys.length === 0) {
    return { rows: [], values: {}, droppedStateIds: [], referenceKeys }
  }
  const first = byReference.get(referenceKeys[0]!)!
  const commonStateIds = [...first.keys()]
    .filter((stateId) => referenceKeys.every((key) => byReference.get(key)!.has(stateId)))
    .sort()
  const allStateIds = new Set<string>()
  for (const states of byReference.values()) {
    for (const stateId of states.keys()) allStateIds.add(stateId)
  }
  const droppedStateIds = [...allStateIds].filter((stateId) => !commonStateIds.includes(stateId)).sort()

  const rows: HierarchyRow[] = commonStateIds.map((stateId) => {
    const meta = first.get(stateId)!
    for (const key of referenceKeys.slice(1)) {
      const other = byReference.get(key)!.get(stateId)!
      if (
        other.lineageId !== meta.lineageId ||
        other.gameId !== meta.gameId ||
        other.split !== meta.split ||
        other.samplingWeight !== meta.samplingWeight
      ) {
        throw new Error(
          `toValueTable: inconsistent hierarchy metadata for state ${stateId} (${key})`,
        )
      }
    }
    return {
      lineageId: meta.lineageId,
      gameId: meta.gameId,
      stateId: meta.stateId,
      samplingWeight: meta.samplingWeight,
      split: meta.split,
    }
  })
  const tables: Record<string, number[]> = {}
  for (const key of referenceKeys) {
    const states = byReference.get(key)!
    tables[key] = commonStateIds.map((stateId) => states.get(stateId)!.value)
  }
  return { rows, values: tables, droppedStateIds, referenceKeys }
}
