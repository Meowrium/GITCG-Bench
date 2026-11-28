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
 * seed-pools —— **E/V/H 种子池的归属、轮换、碰撞与访问控制**（schema `seed-pools/1`；纯函数、零 IO）。
 *
 * 三个池各司其职（口径来源见 design 记录与 `docs/contracts/seed-pools.md`）：
 *
 * - 证据池 `E_r`：第 r 代 reflect 的输入对局；**只有 reflect 能读**。
 * - 评级池 `V_r`：第 r 代的评级对局；**只有评级通道能读写**，对被评模型不可见。
 * - 封存池 `H`：预注册的最终分析；**只有 final-analysis 能读**，且只读一次（见
 *   `final-analysis.ts`）。
 *
 * 轮换规则固定为 `E_r = V_{r-1}`（与 own-generations 证据口径一致）：模型在第 r 代看到的
 * 历史对局，其种子在第 r 代不参与评级。`V_{r-1}` 升格为 `E_r` 之后只是证据，**不再叫
 * heldout**；`seedPoolLabelAt` 是这一点的唯一机械口径。
 *
 * 配置显式写出每个池的**原始 seed 清单**与**派生清单**。派生清单必须等于
 * `deriveGameSeeds(rawSeed)` 的重算结果——它是审计锚点，不是可漂移的缓存。跨池同时检查
 * 原始 seed 与派生值的碰撞；唯一的例外是已声明的轮换对（同一批种子按设计从 V 转为 E），
 * 轮换对必须**完全相等**，部分重叠仍算碰撞。
 *
 * 兼容：本模块只在新输入显式给出 `seed-pools/1` 时生效。缺省（`seedPoolModeOf(undefined)`）
 * 返回 legacy，旧 tournament.json、旧 opening-phase/experiment-tier 输入不要求提供池。
 */

import {
  RANDOM_SEED_DERIVE_VERSION,
  deriveGameSeeds,
  derivedSeedEntries,
  isLegalRandomSeed,
  type GameSeedDerivation,
} from "@gi-tcg/core"
import {
  assertFinalAnalysisOneShot,
  recordFinalAnalysisAccess,
  validateFinalAnalysisAgainstSeedPools,
  validateFinalAnalysisRecord,
  type FinalAnalysisRecordV1,
} from "./final-analysis.js"

/** 配置 schema（改动即口径断点） */
export const SEED_POOLS_SCHEMA = "seed-pools/1" as const

/** 三个池角色（顺序 = 文档与访问矩阵的顺序） */
export const SEED_POOL_ROLES = ["evidence", "rating", "heldout"] as const
export type SeedPoolRole = (typeof SEED_POOL_ROLES)[number]

/**
 * 池在某个评估时点的**对外标签**。
 *
 * `rating` 只属于 V 池在它自己的代次；V 被轮换为 E 之后标签是 `evidence`。
 * 标签里没有 "heldout-from-V" 一类中间态：V 永远不会被称作 heldout。
 */
export type SeedPoolLabel = SeedPoolRole

/** 三个消费者（与访问矩阵一一对应） */
export const SEED_POOL_CONSUMERS = ["reflect", "rating", "final-analysis"] as const
export type SeedPoolConsumer = (typeof SEED_POOL_CONSUMERS)[number]

const EXPECTED_ROLE_OF_CONSUMER: Readonly<Record<SeedPoolConsumer, SeedPoolRole>> = {
  reflect: "evidence",
  rating: "rating",
  "final-analysis": "heldout",
}

/** 访问矩阵与轮换口径的固定文案（报告/错误/文档共用，避免多处各写一份） */
export const SEED_POOL_ACCESS_NOTE = {
  reflect: "reflect 只读当轮 E_r；不得读 V（评级在用）或 H（封存）。",
  rating: "评级通道写当轮 V_r 并读它自己的种子；不得读 E 或 H。",
  finalAnalysis: "最终分析只读 H；H 只用一次，见 final-analysis/1。",
  rotation: "E_r = V_{r-1}（own-generations）；V 升格为 E 后只能称 evidence，不得仍称 heldout。",
  collision:
    "跨池原始 seed 与派生值都查碰撞；轮换对是唯一例外且必须完全相等（部分重叠仍是碰撞）。",
  visibility: "评级池与封存池在各自阶段不可见（visibleArtifacts 为空）；可见产物登记在证据池。",
} as const

/** legacy（旧输入）/ pools（显式 seed-pools/1）两种模式 */
export type SeedPoolMode = "legacy" | "pools"

/** 旧输入的口径：没给池配置就不启用池校验，旧行为逐字节不变 */
export const SEED_POOLS_LEGACY_NOTE =
  "未提供 seed-pools/1 配置 = legacy：不启用池归属、碰撞与访问校验；旧 tournament.json 与旧 opening-phase/experiment-tier 输入不要求新池。"

/** 一个池的显式声明 */
export interface SeedPoolV1 {
  /** 池 id（全局唯一，如 E1 / V1 / H1；进报告与产物标签） */
  id: string
  role: SeedPoolRole
  /** 归属代次：E_r / V_r 为 r；封存池无代次（null） */
  round: number | null
  /** 显式原始 seed 清单（严格升序、无重复；raw seed 只是局标识，不是引擎种子） */
  rawSeeds: readonly number[]
  /** 与 rawSeeds 一一对应的完整派生清单（必须等于 deriveGameSeeds 重算结果） */
  derivedSeeds: readonly GameSeedDerivation[]
  /** 冻结时点按池角色可见的产物；评级池与封存池必须为空 */
  visibleArtifacts: readonly string[]
}

/** 轮换声明：E_r = V_{r-1} */
export interface SeedPoolsRotationV1 {
  /** 证据代次 r（≥1） */
  round: number
  evidencePoolId: string
  /** 必须是 round - 1 的评级池 */
  ratingPoolId: string
}

/** `seed-pools/1` 配置 */
export interface SeedPoolsV1 {
  schema: typeof SEED_POOLS_SCHEMA
  /** 派生版本；必须等于当前实现（派生值清单也按这个版本重算） */
  deriveVersion: number
  /** 冻结时点（ISO 8601） */
  frozenAt: string
  pools: readonly SeedPoolV1[]
  /** 轮换声明；E_1 可以没有前驱，E_r (r≥2) 必须声明 */
  rotation: readonly SeedPoolsRotationV1[]
}

/** 跨池/池内碰撞（`kind=raw` 或 `kind=derived`） */
export interface SeedPoolCollisionV1 {
  kind: "raw" | "derived"
  value: number
  aPoolId: string
  aRawSeed: number
  aKey?: string
  bPoolId: string
  bRawSeed: number
  bKey?: string
}

/** 校验结果（错误一次列全，供 CLI fail-fast） */
export interface SeedPoolsValidation {
  ok: boolean
  errors: string[]
  warnings: string[]
  collisions: SeedPoolCollisionV1[]
}

/** 解析结果：`config=null` 表示结构不合法 */
export interface SeedPoolsParseResult {
  config: SeedPoolsV1 | null
  errors: string[]
}

/** 访问控制错误（池角色与消费者不匹配） */
export class SeedPoolAccessError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SeedPoolAccessError"
  }
}

/** 一个池在某时点的产物标签（pool/deriveVersion/frozenAt/可见产物一并记录） */
export interface SeedPoolArtifactTag {
  poolId: string
  pool: SeedPoolLabel
  deriveVersion: number
  frozenAt: string
  rawSeed: number
  visibleArtifacts: readonly string[]
}

/** 外部种子预留（opening-phase 探索/确认、experiment-tier 候选/held-out） */
export interface SeedPoolReservation {
  /** 预留来源（如 "opening-phase:exploration" / "experiment-tier:T2"） */
  label: string
  seeds: readonly number[]
}

// ── 基础工具 ──────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value))
}

function isSafeSeed(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function stringArrayOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) return null
  return [...value]
}

function numberArrayOf(value: unknown): number[] | null {
  if (!Array.isArray(value) || !value.every(isSafeSeed)) return null
  return [...value]
}

/** 派生清单的规范比较形态（字段顺序固定；`rederived` 缺省按空对象） */
function derivationCanonical(derivation: GameSeedDerivation): string {
  return JSON.stringify({
    deriveVersion: derivation.deriveVersion,
    rawSeed: derivation.rawSeed,
    dice: derivation.seeds.dice,
    shuffle: [derivation.seeds.shuffle[0], derivation.seeds.shuffle[1]],
    search: derivation.seeds.search,
    policy: [derivation.seeds.policy[0], derivation.seeds.policy[1]],
    rederived: derivation.rederived ?? {},
  })
}

function sameNumberList(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameDerivationList(a: readonly GameSeedDerivation[], b: readonly GameSeedDerivation[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (derivationCanonical(a[i]!) !== derivationCanonical(b[i]!)) return false
  }
  return true
}

function poolByIdOf(config: SeedPoolsV1, poolId: string): SeedPoolV1 | undefined {
  return config.pools.find((pool) => pool.id === poolId)
}

function requirePool(config: SeedPoolsV1, poolId: string): SeedPoolV1 {
  const pool = poolByIdOf(config, poolId)
  if (!pool) throw new SeedPoolAccessError(`seed-pools 中不存在池 ${poolId}`)
  return pool
}

/** 两个池是否被声明为轮换对（方向不限，便于审计） */
function isRotationPair(config: SeedPoolsV1, aPoolId: string, bPoolId: string): boolean {
  return config.rotation.some(
    (entry) =>
      (entry.evidencePoolId === aPoolId && entry.ratingPoolId === bPoolId)
      || (entry.evidencePoolId === bPoolId && entry.ratingPoolId === aPoolId),
  )
}

/** 一个池全部派生值的索引：value → 出现位置 */
function derivedValueIndex(
  pool: SeedPoolV1,
): Map<number, { rawSeed: number; key: string }[]> {
  const index = new Map<number, { rawSeed: number; key: string }[]>()
  for (const derivation of pool.derivedSeeds) {
    for (const { key, value } of derivedSeedEntries(derivation)) {
      const entries = index.get(value)
      const item = { rawSeed: derivation.rawSeed, key }
      if (entries) entries.push(item)
      else index.set(value, [item])
    }
  }
  return index
}

function collisionMessage(collision: SeedPoolCollisionV1): string {
  if (collision.aPoolId === collision.bPoolId) {
    if (collision.kind === "raw") {
      return `池 ${collision.aPoolId} 内 raw seed 重复：${collision.value}`
    }
    return `池 ${collision.aPoolId} 内派生值重复：${collision.aKey}=${collision.value} 与 ${collision.bKey}（raw seed ${collision.aRawSeed} / ${collision.bRawSeed}）`
  }
  if (collision.kind === "raw") {
    return `跨池原始 seed 冲突：${collision.aPoolId} 与 ${collision.bPoolId} 同时使用 raw seed ${collision.value}`
  }
  return `跨池派生 seed 冲突：${collision.aPoolId}(raw ${collision.aRawSeed}, ${collision.aKey}=${collision.value}) 与 ${collision.bPoolId}(raw ${collision.bRawSeed}, ${collision.bKey}=${collision.value})`
}

// ── 解析 ─────────────────────────────────────────────────────────────────

function parseDerivation(value: unknown, at: string, errors: string[]): GameSeedDerivation | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  let ok = true
  if (!Number.isInteger(value.deriveVersion) || (value.deriveVersion as number) < 1) {
    errors.push(`${at}.deriveVersion 必须是正整数（实为 ${JSON.stringify(value.deriveVersion)}）`)
    ok = false
  }
  if (!isSafeSeed(value.rawSeed)) {
    errors.push(`${at}.rawSeed 必须是安全整数（实为 ${JSON.stringify(value.rawSeed)}）`)
    ok = false
  }
  const seeds = value.seeds
  if (!isPlainObject(seeds)) {
    errors.push(`${at}.seeds 必须是对象`)
    return null
  }
  const seedValueOf = (raw: unknown, name: string): number | null => {
    if (!isLegalRandomSeed(raw)) {
      errors.push(`${at}.seeds.${name} 必须是 [1, 2147483646] 内的整数（实为 ${JSON.stringify(raw)}）`)
      return null
    }
    return raw
  }
  const dice = seedValueOf(seeds.dice, "dice")
  const search = seedValueOf(seeds.search, "search")
  const shuffle = Array.isArray(seeds.shuffle) && seeds.shuffle.length === 2
    ? [seedValueOf(seeds.shuffle[0], "shuffle[0]"), seedValueOf(seeds.shuffle[1], "shuffle[1]")]
    : null
  const policy = Array.isArray(seeds.policy) && seeds.policy.length === 2
    ? [seedValueOf(seeds.policy[0], "policy[0]"), seedValueOf(seeds.policy[1], "policy[1]")]
    : null
  if (!shuffle) errors.push(`${at}.seeds.shuffle 必须是长度 2 的数组`)
  if (!policy) errors.push(`${at}.seeds.policy 必须是长度 2 的数组`)
  let rederived: Record<string, number> | undefined
  if (value.rederived !== undefined) {
    if (!isPlainObject(value.rederived)) {
      errors.push(`${at}.rederived 必须是对象`)
      ok = false
    } else {
      rederived = {}
      for (const [key, attempts] of Object.entries(value.rederived)) {
        if (!Number.isInteger(attempts) || (attempts as number) < 1) {
          errors.push(`${at}.rederived.${key} 必须是 ≥1 的整数（实为 ${JSON.stringify(attempts)}）`)
          ok = false
        } else {
          rederived[key] = attempts as number
        }
      }
    }
  }
  if (!ok || dice === null || search === null || !shuffle || !policy) return null
  return {
    deriveVersion: value.deriveVersion as number,
    rawSeed: value.rawSeed as number,
    seeds: {
      dice,
      shuffle: [shuffle[0]!, shuffle[1]!],
      search,
      policy: [policy[0]!, policy[1]!],
    },
    ...(rederived !== undefined && Object.keys(rederived).length > 0 ? { rederived } : {}),
  }
}

function parsePool(value: unknown, at: string, errors: string[]): SeedPoolV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  const id = value.id
  if (!isNonEmptyString(id)) {
    errors.push(`${at}.id 必须是非空字符串`)
  }
  const role = value.role
  if (typeof role !== "string" || !(SEED_POOL_ROLES as readonly string[]).includes(role)) {
    errors.push(`${at}.role 只接受 ${SEED_POOL_ROLES.join("|")}（实为 ${JSON.stringify(role)}）`)
  }
  const rawSeeds = numberArrayOf(value.rawSeeds)
  if (!rawSeeds) errors.push(`${at}.rawSeeds 必须是安全整数数组`)
  const derivedRaw = value.derivedSeeds
  const derivedSeeds: GameSeedDerivation[] = []
  if (!Array.isArray(derivedRaw)) {
    errors.push(`${at}.derivedSeeds 必须是数组（显式派生清单）`)
  } else {
    derivedRaw.forEach((item, index) => {
      const parsed = parseDerivation(item, `${at}.derivedSeeds[${index}]`, errors)
      if (parsed) derivedSeeds.push(parsed)
    })
  }
  const visibleArtifacts = stringArrayOf(value.visibleArtifacts)
  if (!visibleArtifacts) errors.push(`${at}.visibleArtifacts 必须是非空字符串数组（可为空数组）`)
  let round: number | null = null
  if (role === "heldout") {
    if (value.round !== undefined && value.round !== null) {
      errors.push(`${at}.round 在 heldout 池必须缺省或为 null`)
    }
  } else if (!Number.isInteger(value.round) || (value.round as number) < 0) {
    errors.push(`${at}.round 必须是 ≥0 的整数（实为 ${JSON.stringify(value.round)}）`)
  } else {
    round = value.round as number
  }
  if (!isNonEmptyString(id) || typeof role !== "string" || !rawSeeds || !visibleArtifacts) return null
  return {
    id,
    role: role as SeedPoolRole,
    round,
    rawSeeds,
    derivedSeeds,
    visibleArtifacts,
  }
}

function parseRotation(value: unknown, at: string, errors: string[]): SeedPoolsRotationV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  if (!Number.isInteger(value.round) || (value.round as number) < 1) {
    errors.push(`${at}.round 必须是 ≥1 的整数（实为 ${JSON.stringify(value.round)}）`)
    return null
  }
  if (!isNonEmptyString(value.evidencePoolId)) {
    errors.push(`${at}.evidencePoolId 必须是非空字符串`)
    return null
  }
  if (!isNonEmptyString(value.ratingPoolId)) {
    errors.push(`${at}.ratingPoolId 必须是非空字符串`)
    return null
  }
  return {
    round: value.round as number,
    evidencePoolId: value.evidencePoolId,
    ratingPoolId: value.ratingPoolId,
  }
}

/**
 * 解析并做结构校验。返回 `config=null` 表示结构不合法（错误一次列全）。
 * 语义校验（轮换、碰撞、派生漂移、可见性）在 `validateSeedPoolsV1`。
 */
export function parseSeedPoolsV1(value: unknown): SeedPoolsParseResult {
  const errors: string[] = []
  if (!isPlainObject(value)) {
    return { config: null, errors: ["seed-pools 配置必须是 JSON 对象"] }
  }
  if (value.schema !== SEED_POOLS_SCHEMA) {
    errors.push(`schema 必须是 ${JSON.stringify(SEED_POOLS_SCHEMA)}（实为 ${JSON.stringify(value.schema)}）`)
  }
  if (!Number.isInteger(value.deriveVersion) || (value.deriveVersion as number) < 1) {
    errors.push(`deriveVersion 必须是正整数（实为 ${JSON.stringify(value.deriveVersion)}）`)
  }
  if (!isIsoTimestamp(value.frozenAt)) {
    errors.push(`frozenAt 必须是 ISO 8601 时点（实为 ${JSON.stringify(value.frozenAt)}）`)
  }
  const pools: SeedPoolV1[] = []
  if (!Array.isArray(value.pools) || value.pools.length < 1) {
    errors.push("pools 必须 ≥1 个")
  } else {
    value.pools.forEach((item, index) => {
      const parsed = parsePool(item, `pools[${index}]`, errors)
      if (parsed) pools.push(parsed)
    })
  }
  const rotation: SeedPoolsRotationV1[] = []
  if (!Array.isArray(value.rotation)) {
    errors.push("rotation 必须是数组（可为空；E_r (r≥2) 必须声明）")
  } else {
    value.rotation.forEach((item, index) => {
      const parsed = parseRotation(item, `rotation[${index}]`, errors)
      if (parsed) rotation.push(parsed)
    })
  }
  if (errors.length > 0) return { config: null, errors }
  return {
    config: {
      schema: SEED_POOLS_SCHEMA,
      deriveVersion: value.deriveVersion as number,
      frozenAt: value.frozenAt as string,
      pools,
      rotation,
    },
    errors: [],
  }
}

// ── 校验 ─────────────────────────────────────────────────────────────────

/**
 * 校验池配置的语义：派生清单重算一致、池内/跨池碰撞、轮换 E_r = V_{r-1}、可见性。
 * 不做结构解析；调用方先用 `parseSeedPoolsV1`。
 */
export function validateSeedPoolsV1(config: SeedPoolsV1): SeedPoolsValidation {
  const errors: string[] = []
  const warnings: string[] = []

  if (config.schema !== SEED_POOLS_SCHEMA) {
    errors.push(`schema 必须是 ${JSON.stringify(SEED_POOLS_SCHEMA)}（实为 ${JSON.stringify(config.schema)}）`)
  }
  if (config.deriveVersion !== RANDOM_SEED_DERIVE_VERSION) {
    errors.push(
      `deriveVersion 必须是当前派生实现 ${RANDOM_SEED_DERIVE_VERSION}（实为 ${config.deriveVersion}）；`
        + "派生值清单按该版本重算，换版本必须重生成清单",
    )
  }
  if (!isIsoTimestamp(config.frozenAt)) {
    errors.push(`frozenAt 必须是 ISO 8601 时点（实为 ${JSON.stringify(config.frozenAt)}）`)
  }
  if (config.pools.length < 1) {
    errors.push("pools 必须 ≥1 个")
  }

  const ids = new Set<string>()
  const evidenceRounds = new Map<number, string>()
  const ratingRounds = new Map<number, string>()
  for (const [index, pool] of config.pools.entries()) {
    const at = `pools[${index}](${pool.id})`
    if (pool.id.trim().length === 0) {
      errors.push(`${at}.id 不能为空`)
    } else if (ids.has(pool.id)) {
      errors.push(`${at}.id 重复：${pool.id}`)
    } else {
      ids.add(pool.id)
    }
    if (!(SEED_POOL_ROLES as readonly string[]).includes(pool.role)) {
      errors.push(`${at}.role 非法：${String(pool.role)}`)
    }
    if (pool.rawSeeds.length === 0) {
      errors.push(`${at}.rawSeeds 不能为空（池必须显式列出种子）`)
    }
    for (let i = 1; i < pool.rawSeeds.length; i++) {
      if (pool.rawSeeds[i]! <= pool.rawSeeds[i - 1]!) {
        errors.push(`${at}.rawSeeds 必须严格升序且无重复（位置 ${i - 1}/${i} 为 ${pool.rawSeeds[i - 1]}/${pool.rawSeeds[i]}）`)
        break
      }
    }
    for (const rawSeed of pool.rawSeeds) {
      if (!isSafeSeed(rawSeed)) errors.push(`${at}.rawSeeds 含非安全整数：${JSON.stringify(rawSeed)}`)
    }
    if (pool.derivedSeeds.length !== pool.rawSeeds.length) {
      errors.push(
        `${at}.derivedSeeds 数量（${pool.derivedSeeds.length}）必须与 rawSeeds（${pool.rawSeeds.length}）一致——派生清单必须显式给出`,
      )
    }
    const derivedBySeed = new Map<number, GameSeedDerivation>()
    for (const derivation of pool.derivedSeeds) {
      if (!derivedBySeed.has(derivation.rawSeed)) derivedBySeed.set(derivation.rawSeed, derivation)
    }
    for (const rawSeed of pool.rawSeeds) {
      const declared = derivedBySeed.get(rawSeed)
      if (!declared) {
        errors.push(`${at}.derivedSeeds 缺少 raw seed ${rawSeed} 的派生清单`)
        continue
      }
      if (declared.deriveVersion !== config.deriveVersion) {
        errors.push(
          `${at}.derivedSeeds[raw ${rawSeed}].deriveVersion=${declared.deriveVersion} 与配置 ${config.deriveVersion} 不一致`,
        )
      }
      let recomputed: GameSeedDerivation
      try {
        recomputed = deriveGameSeeds(rawSeed)
      } catch (error) {
        errors.push(`${at}.derivedSeeds[raw ${rawSeed}] 无法重算：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (derivationCanonical(declared) !== derivationCanonical(recomputed)) {
        errors.push(
          `${at}.derivedSeeds[raw ${rawSeed}] 与 deriveGameSeeds 重算结果不一致（派生清单漂移；按固定算法重新生成）`,
        )
      }
    }
    const extraDerived = pool.derivedSeeds.filter((derivation) => !pool.rawSeeds.includes(derivation.rawSeed))
    if (extraDerived.length > 0) {
      errors.push(`${at}.derivedSeeds 含 rawSeeds 之外的条目：${extraDerived.map((item) => item.rawSeed).join(",")}`)
    }

    // 可见性：评级阶段与封存阶段不可见；可见产物登记在证据池（或轮换后的新 E 池）
    if (pool.role !== "evidence" && pool.visibleArtifacts.length > 0) {
      errors.push(
        `${at}.visibleArtifacts 必须为空（${pool.role} 阶段不可见；V 转 E 后在对应 E 池登记产物）`,
      )
    }
    if (pool.role !== "heldout" && pool.round === null) {
      errors.push(`${at}.round 在 ${pool.role} 池不能为 null`)
    }
    if (pool.role === "evidence" && pool.round !== null) {
      const previous = evidenceRounds.get(pool.round)
      if (previous) errors.push(`两个证据池同属第 ${pool.round} 代：${previous} 与 ${pool.id}`)
      else evidenceRounds.set(pool.round, pool.id)
    }
    if (pool.role === "rating" && pool.round !== null) {
      const previous = ratingRounds.get(pool.round)
      if (previous) errors.push(`两个评级池同属第 ${pool.round} 代：${previous} 与 ${pool.id}`)
      else ratingRounds.set(pool.round, pool.id)
    }
  }

  // 轮换：E_r = V_{r-1} 完全相等
  const rotationByEvidence = new Map<string, SeedPoolsRotationV1>()
  for (const [index, entry] of config.rotation.entries()) {
    const at = `rotation[${index}]`
    const evidence = poolByIdOf(config, entry.evidencePoolId)
    const rating = poolByIdOf(config, entry.ratingPoolId)
    if (!evidence) {
      errors.push(`${at}.evidencePoolId=${entry.evidencePoolId} 不存在`)
      continue
    }
    if (!rating) {
      errors.push(`${at}.ratingPoolId=${entry.ratingPoolId} 不存在`)
      continue
    }
    if (evidence.role !== "evidence") {
      errors.push(`${at}.evidencePoolId=${entry.evidencePoolId} 的角色是 ${evidence.role}，不是 evidence`)
    }
    if (rating.role !== "rating") {
      errors.push(`${at}.ratingPoolId=${entry.ratingPoolId} 的角色是 ${rating.role}，不是 rating`)
    }
    if (evidence.round !== entry.round) {
      errors.push(`${at}.round=${entry.round} 与证据池 ${evidence.id} 的代次 ${String(evidence.round)} 不一致`)
    }
    if (rating.round !== entry.round - 1) {
      errors.push(`${at} 要求 E_${entry.round} = V_${entry.round - 1}，但评级池 ${rating.id} 的代次是 ${String(rating.round)}`)
    }
    if (!sameNumberList(evidence.rawSeeds, rating.rawSeeds)) {
      errors.push(
        `${at} 轮换要求 E_${entry.round} 与 V_${entry.round - 1} 的原始 seed 清单完全相等（否则是部分重叠，按碰撞处理）`,
      )
    }
    if (!sameDerivationList(evidence.derivedSeeds, rating.derivedSeeds)) {
      errors.push(`${at} 轮换要求两池派生清单完全相等（同一批种子的审计锚点）`)
    }
    const previous = rotationByEvidence.get(entry.evidencePoolId)
    if (previous) {
      errors.push(`${at} 重复声明证据池 ${entry.evidencePoolId} 的轮换（前一条 round=${previous.round}）`)
    } else {
      rotationByEvidence.set(entry.evidencePoolId, entry)
    }
  }
  for (const pool of config.pools) {
    if (pool.role !== "evidence" || pool.round === null) continue
    if (pool.round >= 2 && !rotationByEvidence.has(pool.id)) {
      errors.push(
        `证据池 ${pool.id}（E_${pool.round}）缺少轮换声明：必须显式写 E_${pool.round} = V_${pool.round - 1}（own-generations）`,
      )
    }
  }

  // 碰撞（轮换对由上面的完全相等校验负责；部分重叠仍会被这里判碰撞）
  const collisions = findSeedPoolCollisions(config)
  for (const collision of collisions) errors.push(collisionMessage(collision))

  return { ok: errors.length === 0, errors, warnings, collisions }
}

/**
 * 跨池（含池内）碰撞审计。
 *
 * - `kind=raw`：两个池/同一池的不同条目使用同一原始 seed；
 * - `kind=derived`：`deriveGameSeeds` 的六路派生值出现重复；
 * - 已声明的轮换对（E_r / V_{r-1}）按设计共享同一批种子，跳过碰撞（由轮换校验要求完全相等）。
 */
export function findSeedPoolCollisions(config: SeedPoolsV1): SeedPoolCollisionV1[] {
  const collisions: SeedPoolCollisionV1[] = []

  // 池内 raw 重复
  for (const pool of config.pools) {
    const seen = new Map<number, number>()
    for (const rawSeed of pool.rawSeeds) {
      const first = seen.get(rawSeed)
      if (first !== undefined) {
        collisions.push({
          kind: "raw",
          value: rawSeed,
          aPoolId: pool.id,
          aRawSeed: first,
          bPoolId: pool.id,
          bRawSeed: rawSeed,
        })
      } else {
        seen.set(rawSeed, rawSeed)
      }
    }
  }

  // 池内派生重复
  for (const pool of config.pools) {
    const index = derivedValueIndex(pool)
    for (const [value, entries] of index) {
      if (entries.length > 1) {
        for (let i = 1; i < entries.length; i++) {
          collisions.push({
            kind: "derived",
            value,
            aPoolId: pool.id,
            aRawSeed: entries[0]!.rawSeed,
            aKey: entries[0]!.key,
            bPoolId: pool.id,
            bRawSeed: entries[i]!.rawSeed,
            bKey: entries[i]!.key,
          })
        }
      }
    }
  }

  // 跨池
  const indexes = new Map(config.pools.map((pool) => [pool.id, derivedValueIndex(pool)]))
  for (let i = 0; i < config.pools.length; i++) {
    for (let j = i + 1; j < config.pools.length; j++) {
      const a = config.pools[i]!
      const b = config.pools[j]!
      // 只有“已声明且完全相等”的轮换对跳过碰撞；部分重叠仍按碰撞报（合同口径）。
      if (
        isRotationPair(config, a.id, b.id)
        && sameNumberList(a.rawSeeds, b.rawSeeds)
        && sameDerivationList(a.derivedSeeds, b.derivedSeeds)
      ) {
        continue
      }
      const bRaw = new Set(b.rawSeeds)
      for (const rawSeed of a.rawSeeds) {
        if (bRaw.has(rawSeed)) {
          collisions.push({
            kind: "raw",
            value: rawSeed,
            aPoolId: a.id,
            aRawSeed: rawSeed,
            bPoolId: b.id,
            bRawSeed: rawSeed,
          })
        }
      }
      const bIndex = indexes.get(b.id)!
      const aIndex = indexes.get(a.id)!
      for (const [value, aEntries] of aIndex) {
        const bEntries = bIndex.get(value)
        if (!bEntries) continue
        for (const aEntry of aEntries) {
          for (const bEntry of bEntries) {
            collisions.push({
              kind: "derived",
              value,
              aPoolId: a.id,
              aRawSeed: aEntry.rawSeed,
              aKey: aEntry.key,
              bPoolId: b.id,
              bRawSeed: bEntry.rawSeed,
              bKey: bEntry.key,
            })
          }
        }
      }
    }
  }

  return collisions
}

/** 解析 + 语义校验 + 聚合抛错（CLI 与调用方的一步入口） */
export function assertSeedPoolsV1(value: unknown): SeedPoolsV1 {
  const parsed = parseSeedPoolsV1(value)
  if (!parsed.config) {
    throw new Error(`seed-pools/1 解析失败（${parsed.errors.length} 项）：\n${parsed.errors.map((e) => `  - ${e}`).join("\n")}`)
  }
  const validation = validateSeedPoolsV1(parsed.config)
  if (!validation.ok) {
    throw new Error(
      `seed-pools/1 校验失败（${validation.errors.length} 项）：\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`,
    )
  }
  return parsed.config
}

// ── 访问控制 ──────────────────────────────────────────────────────────────

/**
 * 断言某消费者可以读某个池。访问矩阵固定：
 * reflect → evidence；rating → rating；final-analysis → heldout。
 * 不匹配（例如 reflect 读 V 或 H）即抛 `SeedPoolAccessError`。
 */
export function assertSeedPoolReadable(
  config: SeedPoolsV1,
  poolId: string,
  consumer: SeedPoolConsumer,
): SeedPoolV1 {
  const pool = requirePool(config, poolId)
  const expected = EXPECTED_ROLE_OF_CONSUMER[consumer]
  if (pool.role !== expected) {
    throw new SeedPoolAccessError(
      `越权读取：${consumer} 只能读 ${expected} 池，不能读 ${poolId}（角色 ${pool.role}）；`
        + `${SEED_POOL_ACCESS_NOTE[consumer === "final-analysis" ? "finalAnalysis" : consumer]}`,
    )
  }
  if (consumer === "final-analysis") {
    // 角色正确也不能直接拿 H：必须绑定 final-analysis/1 记录（校验 + access 留痕）。
    throw new SeedPoolAccessError(
      "final-analysis 读取 H 必须绑定 final-analysis/1 记录："
        + "用 finalAnalysisSeedsOf(config, record, { at, artifacts })，它会校验记录、拒绝已 consumed 的记录并追加 access",
    )
  }
  return pool
}

/** 断言某消费者可以写某个池：只有评级通道能写评级池 */
export function assertSeedPoolWritable(
  config: SeedPoolsV1,
  poolId: string,
  consumer: SeedPoolConsumer,
): SeedPoolV1 {
  if (consumer !== "rating") {
    throw new SeedPoolAccessError(`越权写入：${consumer} 不得写任何种子池（只有评级通道写 V）`)
  }
  return assertSeedPoolReadable(config, poolId, "rating")
}

/**
 * 按消费者读池并校验代次：
 * - reflect 必须给出 `round` 且命中 E_round；
 * - rating 必须给出 `round` 且命中 V_round；
 * - final-analysis 必须给出 `poolId` 且命中 H。
 */
export function readSeedPool(
  config: SeedPoolsV1,
  consumer: SeedPoolConsumer,
  options: { round?: number; poolId?: string },
): SeedPoolV1 {
  if (consumer === "final-analysis") {
    // H 读取必须绑定 final-analysis/1 记录（校验 + 拒绝 consumed + 追加 access）。
    // 这里不提供“只凭 poolId 反复读 H”的旁路。
    throw new SeedPoolAccessError(
      "final-analysis 读取 H 必须绑定 final-analysis/1 记录："
        + "用 finalAnalysisSeedsOf(config, record, { at, artifacts })，它会校验记录、拒绝已 consumed 的记录并追加 access",
    )
  }
  const round = options.round
  if (!Number.isInteger(round) || (round as number) < 0) {
    throw new SeedPoolAccessError(`${consumer} 读取必须显式给出 ≥0 的代次 round（实为 ${JSON.stringify(round)}）`)
  }
  const role: SeedPoolRole = consumer === "reflect" ? "evidence" : "rating"
  const prefix = consumer === "reflect" ? "E" : "V"
  const pool = config.pools.find((item) => item.role === role && item.round === round)
  if (!pool) {
    throw new SeedPoolAccessError(`${consumer} 找不到 ${prefix}_${round as number}（池配置缺该代次）`)
  }
  return assertSeedPoolReadable(config, pool.id, consumer)
}

/** reflect 读 E_r 的指定入口（越权/缺池即抛） */
export function reflectEvidenceSeedsOf(config: SeedPoolsV1, round: number): SeedPoolV1 {
  return readSeedPool(config, "reflect", { round })
}

/** 评级通道读/写 V_r 的指定入口 */
export function ratingSeedsOf(config: SeedPoolsV1, round: number): SeedPoolV1 {
  return readSeedPool(config, "rating", { round })
}

/** H 读取结果：池 + **已追加 access 的记录**（调用方必须把新记录写回） */
export interface FinalAnalysisSeedAccess {
  pool: SeedPoolV1
  record: FinalAnalysisRecordV1
}

/**
 * 最终分析读 H 的**唯一入口**：必须给出已校验、未 consumed 的 final-analysis/1 记录。
 * 校验记录（结构 + 与池配置对账）、拒绝已消费记录、追加一条 access，返回 H 池与新记录。
 * 调用方拿到新记录后必须持久化（`writeFinalAnalysisRecord`），否则访问没有留痕。
 */
export function finalAnalysisSeedsOf(
  config: SeedPoolsV1,
  record: FinalAnalysisRecordV1,
  event: { at: string; artifacts: readonly string[] },
): FinalAnalysisSeedAccess {
  const errors = [
    ...validateFinalAnalysisRecord(record),
    ...validateFinalAnalysisAgainstSeedPools(record, config),
  ]
  if (errors.length > 0) {
    throw new SeedPoolAccessError(
      `H 读取被拒绝：final-analysis 记录 ${record.analysisId || "(未命名)"} 不可用（${errors.length} 项）：\n`
        + errors.map((error) => `  - ${error}`).join("\n"),
    )
  }
  assertFinalAnalysisOneShot(record)
  const pool = requirePool(config, record.heldoutPoolId)
  if (pool.role !== "heldout") {
    throw new SeedPoolAccessError(`final-analysis 只能读 heldout 池；${pool.id} 的角色是 ${pool.role}`)
  }
  const next = recordFinalAnalysisAccess(record, event)
  return { pool, record: next }
}

/**
 * 池在某评估时点的标签。V_r 在其后各代被轮换为 E_{r+1} 时返回 `evidence`；
 * 选择项标记（visible）不影响标签。V 永远不返回 `heldout`。
 */
export function seedPoolLabelAt(config: SeedPoolsV1, poolId: string, atRound: number): SeedPoolLabel {
  const pool = requirePool(config, poolId)
  if (pool.role !== "rating" || pool.round === null) return pool.role
  if (atRound > pool.round) {
    const rotated = config.rotation.some(
      (entry) => entry.ratingPoolId === poolId && entry.round === pool.round! + 1,
    )
    if (rotated) return "evidence"
  }
  return pool.role
}

/**
 * 生成逐局/逐产物的池标签（pool / deriveVersion / frozenAt / 可见产物）。
 * `atRound` 缺省取池自己的代次；给定时按该时点重新判定标签（例如 V_1 在 r2 起标 evidence）。
 */
export function seedPoolArtifactTagOf(
  config: SeedPoolsV1,
  poolId: string,
  rawSeed: number,
  atRound?: number,
): SeedPoolArtifactTag {
  const pool = requirePool(config, poolId)
  if (!pool.rawSeeds.includes(rawSeed)) {
    throw new SeedPoolAccessError(`raw seed ${rawSeed} 不在池 ${poolId} 的显式清单中`)
  }
  const taggedAt = atRound ?? pool.round ?? 0
  return {
    poolId: pool.id,
    pool: seedPoolLabelAt(config, pool.id, taggedAt),
    deriveVersion: config.deriveVersion,
    frozenAt: config.frozenAt,
    rawSeed,
    visibleArtifacts: pool.visibleArtifacts,
  }
}

// ── 兼容与外部预留 ────────────────────────────────────────────────────────

/** 未给池配置 = legacy；给出路径 = 启用池 */
export function seedPoolModeOf(configPath: string | null | undefined): SeedPoolMode {
  return configPath === undefined || configPath === null || configPath.trim().length === 0
    ? "legacy"
    : "pools"
}

/**
 * 外部种子预留（opening-phase 的探索/确认梯度、experiment-tier 的候选/held-out、
 * model-tournament 的 author/reflect/analyze 等 seedBase 派生值）与池清单的重叠检查。
 *
 * 不只看预留 raw seed：每个预留 seed 还按 `deriveGameSeeds` 展开六路派生值，与池的
 * **raw seed 与派生值**双向比较。旧输入不调用本函数；调用即表示该实验选择启用池隔离。
 */
export function seedPoolReservationErrors(
  config: SeedPoolsV1,
  reservations: readonly SeedPoolReservation[],
): string[] {
  const errors: string[] = []
  const seen = new Set<string>()
  const push = (message: string): void => {
    if (seen.has(message)) return
    seen.add(message)
    errors.push(message)
  }
  const poolIndexes = new Map(config.pools.map((pool) => [pool.id, derivedValueIndex(pool)]))
  // raw 集合只建一次：旧实现在每个 reservation 内重建，正式规模（3.7 万 raw × 1681 预留）
  // 会退化到数十亿次比较。这里 hoist 后语义不变。
  const rawSets = new Map(config.pools.map((pool) => [pool.id, new Set(pool.rawSeeds)]))
  for (const reservation of reservations) {
    const label = reservation.label.trim().length > 0 ? reservation.label : "(未命名预留)"
    for (const seed of reservation.seeds) {
      if (!isSafeSeed(seed)) {
        push(`预留种子冲突：${label} 的 seed ${JSON.stringify(seed)} 不是安全整数，无法与池对账`)
        continue
      }
      let derivation: GameSeedDerivation
      try {
        derivation = deriveGameSeeds(seed)
      } catch {
        push(`预留种子冲突：${label} 的 seed ${seed} 无法派生（不是安全整数）`)
        continue
      }
      const probes: Array<{ kind: "raw" | "derived"; value: number; key?: string }> = [
        { kind: "raw", value: seed },
        ...derivedSeedEntries(derivation).map(({ key, value }) => ({ kind: "derived" as const, value, key })),
      ]
      for (const pool of config.pools) {
        const rawSet = rawSets.get(pool.id)!
        const derived = poolIndexes.get(pool.id)!
        for (const probe of probes) {
          const what = probe.kind === "raw" ? "raw seed" : `派生值 ${probe.key}`
          if (rawSet.has(probe.value)) {
            push(
              `预留种子冲突：${label} 的${what} ${probe.value} 与池 ${pool.id}（${pool.role}）的 raw seed 重复；`
                + "预留与 E/V/H 必须不相交（含派生值）",
            )
          }
          const hit = derived.get(probe.value)
          if (hit && hit.length > 0) {
            push(
              `预留种子冲突：${label} 的${what} ${probe.value} 与池 ${pool.id}（${pool.role}）的派生值 `
                + `${hit[0]!.key}（raw ${hit[0]!.rawSeed}）重复；预留与 E/V/H 必须不相交（含派生值）`,
            )
          }
        }
      }
    }
  }
  return errors
}

// ── 锦标赛对局分配 ────────────────────────────────────────────────────────

/** 一批（一个对战格）从评级池分到的 raw seed 与池标签 */
export interface SeedPoolBattleAllocation {
  poolId: string
  pool: "rating"
  deriveVersion: number
  frozenAt: string
  seeds: number[]
  /** 旧 summary 的 seedBase 字段；= 本批第一个 raw seed（不参与展开） */
  seedBase: number
}

/**
 * 为第 r 代的一个对战批分配评级池 raw seed。
 *
 * 分配按 `roundBatchKeys` 的**码位排序**做无重叠切片：第 i 个批取
 * `V_r.rawSeeds[i*seedsPerBatch .. (i+1)*seedsPerBatch)`。这样同一代所有批的 raw seed
 * 集合是池的子集且互不重叠；`seedBase` 只是旧字段，不再决定对局 seed。
 * 池不存在或种子不足 ⇒ 抛错（fail-fast，不静默退化到 seedBase 梯）。
 */
export function allocateRatingBattleSeeds(
  config: SeedPoolsV1,
  options: {
    round: number
    batchKey: string
    roundBatchKeys: readonly string[]
    seedsPerBatch: number
  },
): SeedPoolBattleAllocation {
  const pool = ratingSeedsOf(config, options.round)
  if (!Number.isInteger(options.seedsPerBatch) || options.seedsPerBatch < 1) {
    throw new SeedPoolAccessError(`seedsPerBatch 必须是正整数（实为 ${JSON.stringify(options.seedsPerBatch)}）`)
  }
  const keys = [...options.roundBatchKeys]
  const sorted = [...keys].sort()
  if (new Set(keys).size !== keys.length) {
    throw new SeedPoolAccessError(`roundBatchKeys 有重复 key（${keys.length} 个），无法做无重叠分配`)
  }
  const index = sorted.indexOf(options.batchKey)
  if (index < 0) {
    throw new SeedPoolAccessError(`${options.batchKey} 不在第 ${options.round} 代的批清单中（无法从 ${pool.id} 分配）`)
  }
  const start = index * options.seedsPerBatch
  const end = start + options.seedsPerBatch
  if (end > pool.rawSeeds.length) {
    throw new SeedPoolAccessError(
      `${pool.id} 只有 ${pool.rawSeeds.length} 个 raw seed，第 ${options.round} 代 ${sorted.length} 个批 × `
        + `${options.seedsPerBatch} seeds 需要 ${end} 个；请在配置里补足显式清单`,
    )
  }
  const seeds = [...pool.rawSeeds.slice(start, end)]
  return {
    poolId: pool.id,
    pool: "rating",
    deriveVersion: config.deriveVersion,
    frozenAt: config.frozenAt,
    seeds,
    seedBase: seeds[0]!,
  }
}

/** 评级池容量检查（锦标赛开跑前按赛程逐代调用） */
export function seedPoolBattleCapacityErrors(
  config: SeedPoolsV1,
  options: { round: number; batchCount: number; seedsPerBatch: number },
): string[] {
  const errors: string[] = []
  if (!Number.isInteger(options.batchCount) || options.batchCount < 1) {
    errors.push(`第 ${options.round} 代批数必须是正整数（实为 ${JSON.stringify(options.batchCount)}）`)
    return errors
  }
  if (!Number.isInteger(options.seedsPerBatch) || options.seedsPerBatch < 1) {
    errors.push(`每批 seeds 数必须是正整数（实为 ${JSON.stringify(options.seedsPerBatch)}）`)
    return errors
  }
  const pool = config.pools.find((item) => item.role === "rating" && item.round === options.round)
  if (!pool) {
    errors.push(`seed-pools 启用后每代评级批需要 V_${options.round}（池配置缺该代次）`)
    return errors
  }
  const required = options.batchCount * options.seedsPerBatch
  if (pool.rawSeeds.length < required) {
    errors.push(
      `V_${options.round} 的显式 raw seed 不足：${options.batchCount} 个批 × ${options.seedsPerBatch} = `
        + `${required} 个，池里只有 ${pool.rawSeeds.length} 个`,
    )
  }
  return errors
}
