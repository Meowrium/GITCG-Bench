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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * state-loader/seeds — 实验侧 seed pool（`search-behavior-seeds/1`）与 split 机检。
 *
 * 裁定（`DECISION.md` §5）：**不修改**生产 `seed-pools/1` 的角色闭集
 * （`evidence | rating | heldout`），实验侧自带 `search-behavior-seeds/1`，角色为
 * `pilot | calibration | validation | test`；复用 `deriveGameSeeds` 派生
 * dice / shuffle / search / policy。
 *
 * 四条机检：
 * 1. 四个 split 的 raw seed 两两不相交（`audit` 报重叠，任何重叠即 batch-fatal）；
 * 2. 同一 split 内不同计划可以共享同一 raw seed（同初始条件对照）——这是允许的，
 *    因此不把"split 内重复"当错误；
 * 3. 需要比较**规范化初始状态哈希**：跨 split 出现同一初始状态即 `seed-leakage`；
 * 4. 对局 seed 与参照搜索 seed 分开保存：本 schema 只登记对局 raw seed，参照搜索种子
 *    由实验配置独立派生（`searchSeedOf`），不写进 seed pool。
 *
 * 本模块是纯函数：不读盘、不派生种子（派生由 `@gi-tcg/core` 的 `deriveGameSeeds` 负责，
 * 调用方传入结果或自行比对），只做 schema 与集合运算，因此可被单测完全覆盖。
 */

import type { SplitName, StateLoadDiagnostic } from "./types.js"

/** `search-behavior-seeds/1` 的 schema 名（实验侧自有，不改生产 schema）。 */
export const SEARCH_BEHAVIOR_SEED_POOL_SCHEMA = "search-behavior-seeds/1" as const

/** 实验侧 split 闭集（顺序 = 流程顺序）。 */
export const SEARCH_BEHAVIOR_SPLITS: readonly SplitName[] = [
  "pilot",
  "calibration",
  "validation",
  "test",
] as const

export interface SearchBehaviorSeedPoolEntry {
  split: SplitName
  rawSeeds: number[]
}

export interface SearchBehaviorSeedPool {
  schemaVersion: "search-behavior-seeds/1"
  /** 与生产 `seed-pools/1` 同源的派生版本。 */
  deriveVersion: number
  /** 冻结时间（ISO8601）；未冻结的 draft 必须显式标注。 */
  frozenAt: string | null
  entries: SearchBehaviorSeedPoolEntry[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/**
 * 解析并校验 `search-behavior-seeds/1`。
 *
 * 失败直接抛错（batch-fatal）：seed pool 是划分的唯一真源，不能"部分可用"。
 */
export function parseSearchBehaviorSeedPool(raw: unknown): SearchBehaviorSeedPool {
  if (!isRecord(raw)) throw new Error("search-behavior seed pool must be an object")
  if (raw.schemaVersion !== SEARCH_BEHAVIOR_SEED_POOL_SCHEMA) {
    throw new Error(
      `search-behavior seed pool schemaVersion must be "${SEARCH_BEHAVIOR_SEED_POOL_SCHEMA}", received ${JSON.stringify(raw.schemaVersion)}`,
    )
  }
  const deriveVersion = raw.deriveVersion
  if (typeof deriveVersion !== "number" || !Number.isInteger(deriveVersion) || deriveVersion < 1) {
    throw new Error(`search-behavior seed pool deriveVersion must be a positive integer, received ${JSON.stringify(deriveVersion)}`)
  }
  const frozenAt = raw.frozenAt
  if (frozenAt !== null && frozenAt !== undefined && typeof frozenAt !== "string") {
    throw new Error(`search-behavior seed pool frozenAt must be a string or null, received ${JSON.stringify(frozenAt)}`)
  }
  const rawEntries = raw.entries
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new Error("search-behavior seed pool entries must be a non-empty array")
  }
  const entries: SearchBehaviorSeedPoolEntry[] = []
  const seenSplits = new Set<string>()
  for (const [index, entry] of rawEntries.entries()) {
    if (!isRecord(entry)) throw new Error(`entries[${String(index)}] must be an object`)
    const split = entry.split
    if (typeof split !== "string" || !(SEARCH_BEHAVIOR_SPLITS as readonly string[]).includes(split)) {
      throw new Error(
        `entries[${String(index)}].split must be one of ${SEARCH_BEHAVIOR_SPLITS.join("|")}, received ${JSON.stringify(split)}`,
      )
    }
    if (seenSplits.has(split)) {
      throw new Error(`entries[${String(index)}].split ${split} appears more than once`)
    }
    seenSplits.add(split)
    const rawSeeds = entry.rawSeeds
    if (!Array.isArray(rawSeeds) || rawSeeds.length === 0) {
      throw new Error(`entries[${String(index)}].rawSeeds must be a non-empty array`)
    }
    for (const seed of rawSeeds) {
      if (typeof seed !== "number" || !Number.isSafeInteger(seed)) {
        throw new Error(`entries[${String(index)}].rawSeeds must contain safe integers, received ${JSON.stringify(seed)}`)
      }
    }
    if (new Set(rawSeeds).size !== rawSeeds.length) {
      throw new Error(`entries[${String(index)}].rawSeeds contains duplicate raw seeds within one split`)
    }
    entries.push({ split: split as SplitName, rawSeeds: [...rawSeeds] as number[] })
  }
  return {
    schemaVersion: SEARCH_BEHAVIOR_SEED_POOL_SCHEMA,
    deriveVersion,
    frozenAt: typeof frozenAt === "string" ? frozenAt : null,
    entries,
  }
}

/** split 间 raw seed 重叠检查（空 = 通过）。 */
export function checkSeedPoolDisjointness(pool: SearchBehaviorSeedPool): {
  ok: boolean
  overlaps: { seed: number; splits: SplitName[] }[]
} {
  const splitsBySeed = new Map<number, Set<SplitName>>()
  for (const entry of pool.entries) {
    for (const seed of entry.rawSeeds) {
      const set = splitsBySeed.get(seed) ?? new Set<SplitName>()
      set.add(entry.split)
      splitsBySeed.set(seed, set)
    }
  }
  const overlaps: { seed: number; splits: SplitName[] }[] = []
  for (const [seed, splits] of splitsBySeed) {
    if (splits.size > 1) overlaps.push({ seed, splits: [...splits].sort() })
  }
  overlaps.sort((a, b) => a.seed - b.seed)
  return { ok: overlaps.length === 0, overlaps }
}

/** raw seed → split（不在池里 ⇒ null，调用方必须按 batch-fatal 处理）。 */
export function splitOfRawSeed(pool: SearchBehaviorSeedPool, rawSeed: number): SplitName | null {
  for (const entry of pool.entries) {
    if (entry.rawSeeds.includes(rawSeed)) return entry.split
  }
  return null
}

/**
 * 规范化初始状态哈希的跨 split 泄漏检查。
 *
 * `DECISION.md` §5：除比较 raw seed 外还要比较规范化初始状态哈希，发现跨 split 重复
 * 即整批停止并报告 `seed-leakage`。同一 split 内重复**不**算泄漏（允许同初始条件对照）。
 */
export function checkInitialStateLeakage(
  rows: readonly { split: SplitName; normalizedInitialStateHash: string; gameId: string }[],
): { ok: boolean; leaks: { hash: string; splits: SplitName[]; gameIds: string[] }[]; diagnostics: StateLoadDiagnostic[] } {
  const byHash = new Map<string, { splits: Set<SplitName>; gameIds: string[] }>()
  for (const row of rows) {
    const bucket = byHash.get(row.normalizedInitialStateHash) ?? { splits: new Set<SplitName>(), gameIds: [] }
    bucket.splits.add(row.split)
    if (bucket.gameIds.length < 8) bucket.gameIds.push(row.gameId)
    byHash.set(row.normalizedInitialStateHash, bucket)
  }
  const leaks: { hash: string; splits: SplitName[]; gameIds: string[] }[] = []
  for (const [hash, bucket] of byHash) {
    if (bucket.splits.size > 1) {
      leaks.push({ hash, splits: [...bucket.splits].sort(), gameIds: [...bucket.gameIds].sort() })
    }
  }
  leaks.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
  const diagnostics: StateLoadDiagnostic[] = leaks.map((leak) => ({
    code: "seed-leakage",
    severity: "error",
    module: "state-loader",
    message: `initial state ${leak.hash} appears in multiple splits (${leak.splits.join(", ")})`,
    detail: { hash: leak.hash, splits: leak.splits, gameIds: leak.gameIds },
  }))
  return { ok: leaks.length === 0, leaks, diagnostics }
}

/**
 * 参照搜索种子的独立派生（**不**从对局 raw seed 派生）。
 *
 * `search-behavior/1` 的口径：同一状态的所有参照共用预定种子集合；不得从 test 里挑
 * 有利种子。这里只做键的规范化，实际取值由实验配置给出（缺省取冻结的基准种子）。
 */
export function searchSeedOf(input: {
  baseSearchSeed: number
  stateId: string
  referenceFamily: string
}): number {
  if (!Number.isInteger(input.baseSearchSeed)) {
    throw new Error(`baseSearchSeed must be an integer, received ${String(input.baseSearchSeed)}`)
  }
  // FNV-1a 32 位（与 metrics / statistics 层同一算法族），得到稳定的 per-(state,family) 种子。
  let hash = 0x811c9dc5
  const key = `${input.baseSearchSeed}|${input.stateId}|${input.referenceFamily}`
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}
