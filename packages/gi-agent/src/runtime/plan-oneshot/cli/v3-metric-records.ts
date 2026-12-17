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
 * v3-metric-records —— V3 反思路径上**外传逐局记录**的核对器（纯函数 + 一个读文件小工具）。
 *
 * ## 为什么需要它（旧口径的两个真缺陷）
 *
 * `--metric-report` / `--metric-records` 在 V3 下是「可选的外传核对输入」：报告由
 * `loadV3EvolutionEvidence` 用本轮审核 run 重算并逐字段比对（不一致即 fail closed），
 * 但**逐局记录**此前只走 `v3-evidence-input.ts` 的 `auditV3MetricBinding`，它：
 *
 * 1. **只审身份、不比数值**：逐条核 `(dir, seed, planSide, gameDir)` 是否命中已审核证据，
 *    从不比较记录内容 ⇒ 数值篡改、plan 身份篡改（`planId` / `planSha256` / `planVersion`）
 *    都能穿过；
 * 2. **把「同一局的不同指标」误判成重复**：它的认领键是四元组身份，而
 *    `PlanMetricGameRecord` 是**一行一指标**（同一局 × 多个 metricId × 多个 layer 各有
 *    一行）⇒ 第二条起就报 duplicate，正确产物反而被拒。
 *
 * ## 现在的判据：完整多集合比对（ignoring key order / row order, preserving multiplicity）
 *
 * 与**同一次 loader 调用**重算出的 `evolution.records` 逐行比：
 * - 行按「身份 + 指标槽位」聚合（`runDir` / `gameDir` / `rawSeed` / `planSide` / `side` /
 *   `metricId` / `layer` / `perspective` / `expressionId`）——同一局的不同指标天然是不同的行，
 *   不会互相冒充"重复"；
 * - 组内按**规范序列化**（`stableStringify`：对象键排序、剔除 `undefined`、数组[]保序）排序后
 *   一一配对 ⇒ 目标/记录顺序无关，但**重数保留**（同一行复制两份 = 注入）；
 * - 配对的两行若规范串不同 ⇒ 逐顶层字段报差异（数值/plan 身份篡改都能定位到字段名）；
 * - 任一侧多出来的行 ⇒ 「缺行」（重算有、外传没有）或「注入」（外传有、重算没有）。
 *
 * 唯一被容忍的**表示差异**是 `runDir` 的路径分隔符与尾斜杠（`\` ↔ `/`）：那是同一目录的
 * 两种写法，不是语义差异。其余任何字节差异一律拒（fail closed）。
 *
 * ## 纪律
 *
 * 本模块**不产生**任何进模型的文本：它只回答"外传记录与本轮重算是否逐行等价"。
 * 外传报告/记录与旧代 extreme slices 的措辞一律不进提示词（V3 的指标段只来自 loader 重算）。
 */

import { readFile } from "node:fs/promises"
import type { PlanMetricGameRecord } from "../metric-report.js"
import { stableStringify } from "../validate.js"

/** 单次核对最多列多少条差异（与报告的 `MAX_REPORT_DIFFS_REPORTED` 同量级，避免刷屏） */
export const MAX_RECORD_DIFFS_REPORTED = 20

/** 差异里单字段值的最长展示宽度（防止一行 JSON 吃满日志） */
const MAX_FIELD_VALUE_CHARS = 160

/** 行身份键里用到的字段（其余字段一律进内容比对，篡改即报字段名） */
const ROW_KEY_FIELDS = [
  "runDir",
  "gameDir",
  "rawSeed",
  "planSide",
  "side",
  "metricId",
  "layer",
  "perspective",
  "expressionId",
] as const

export interface CompareV3MetricRecordsInput {
  /** 外传记录（`--metric-records` 的 `records[]`，已过 schema 校验的原始 JSON） */
  readonly supplied: readonly unknown[]
  /** 同一次 loader 调用重算出的逐局记录（判据真源） */
  readonly recomputed: readonly PlanMetricGameRecord[]
  /** 差异条数上限（缺省 20） */
  readonly maxDiffs?: number
}

export interface CompareV3MetricRecordsResult {
  readonly ok: boolean
  readonly diffs: string[]
  readonly suppliedCount: number
  readonly recomputedCount: number
  /** 规范串逐字节一致的行数（多集合口径下的交集大小） */
  readonly matched: number
}

/** 路径表示归一：`\` → `/`、去尾斜杠（仅用于 `runDir`，其余字段不做任何归一） */
function normalizeRunDir(value: unknown): unknown {
  return typeof value === "string" ? value.replace(/\\/g, "/").replace(/\/+$/, "") : value
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** 行的规范形态：`runDir` 表示归一 + 键排序序列化 */
function canonicalRow(value: unknown): string {
  const record = asRecord(value)
  if (record === null) return stableStringify(value)
  return stableStringify({ ...record, runDir: normalizeRunDir(record.runDir) })
}

/** 行身份键（NUL 分隔，避免路径/数值里出现碰撞） */
function rowKeyOf(value: unknown): string {
  const record = asRecord(value)
  if (record === null) return "\u0000<not-an-object>"
  return ROW_KEY_FIELDS.map((field) => {
    const raw = field === "runDir" ? normalizeRunDir(record[field]) : record[field]
    return raw === undefined ? "\u0000<absent>" : String(raw)
  }).join("\u0000")
}

function humanRowOf(value: unknown): string {
  const record = asRecord(value)
  if (record === null) return "（不是对象）"
  const parts = [
    `runDir=${String(record.runDir ?? "?")}`,
    `gameDir=${String(record.gameDir ?? "?")}`,
    `seed=${String(record.rawSeed ?? "?")}`,
    `planSide=${String(record.planSide ?? "?")}`,
    `metric=${String(record.metricId ?? "?")}`,
    `layer=${String(record.layer ?? "?")}`,
  ]
  return parts.join(" ")
}

function shortJson(value: unknown): string {
  const text = stableStringify(value)
  return text.length <= MAX_FIELD_VALUE_CHARS ? text : `${text.slice(0, MAX_FIELD_VALUE_CHARS)}…`
}

/** 两行的逐顶层字段差异（只列不同键；值做宽度截断） */
function fieldDiffsOf(supplied: unknown, recomputed: unknown): string[] {
  const left = asRecord(supplied)
  const right = asRecord(recomputed)
  if (left === null || right === null) {
    return [`整行不同：期望 ${shortJson(recomputed)}，实为 ${shortJson(supplied)}`]
  }
  const fields = [...new Set([...Object.keys(right), ...Object.keys(left)])].sort()
  const out: string[] = []
  for (const field of fields) {
    const expectedRaw = field === "runDir" ? normalizeRunDir(right[field]) : right[field]
    const actualRaw = field === "runDir" ? normalizeRunDir(left[field]) : left[field]
    if (stableStringify(expectedRaw) === stableStringify(actualRaw)) continue
    const expected = expectedRaw === undefined ? "<absent>" : shortJson(expectedRaw)
    const actual = actualRaw === undefined ? "<absent>" : shortJson(actualRaw)
    out.push(`${field}: 期望 ${expected}，实为 ${actual}`)
  }
  return out.length > 0 ? out : ["（顶层字段相同但序列化不同：疑似键序/嵌套结构差异）"]
}

/**
 * 外传逐局记录 vs 本轮重算记录：**完整多集合比对**。
 *
 * 通过条件是「两侧规范行表的**多重集**相等」：行序无关、对象键序无关、`runDir` 分隔符无关，
 * 但每一行必须逐字节等价、且重数一致。因此下列情形全部失败：缺行、注入、重复注入、
 * 数值篡改、plan 身份篡改（`planId` / `planSha256` / `planVersion` / `opponentPlanId` …）、
 * 换座（`planSide` / `side`）、换目录/局名（`runDir` / `gameDir`）导致的身份漂移。
 */
export function compareV3MetricRecords(input: CompareV3MetricRecordsInput): CompareV3MetricRecordsResult {
  const maxDiffs = input.maxDiffs ?? MAX_RECORD_DIFFS_REPORTED
  if (!Number.isInteger(maxDiffs) || maxDiffs < 1) {
    throw new Error(`maxDiffs 必须是 ≥1 的整数（实为 ${JSON.stringify(input.maxDiffs)}）`)
  }

  interface Bucket {
    readonly supplied: { canonical: string; row: unknown }[]
    readonly recomputed: { canonical: string; row: unknown }[]
  }
  const buckets = new Map<string, Bucket>()
  const bucketOf = (key: string): Bucket => {
    const existing = buckets.get(key)
    if (existing !== undefined) return existing
    const created: Bucket = { supplied: [], recomputed: [] }
    buckets.set(key, created)
    return created
  }
  for (const row of input.supplied) {
    bucketOf(rowKeyOf(row)).supplied.push({ canonical: canonicalRow(row), row })
  }
  for (const row of input.recomputed) {
    bucketOf(rowKeyOf(row)).recomputed.push({ canonical: canonicalRow(row), row })
  }

  const diffs: string[] = []
  let matched = 0
  // 键排序后再逐桶处理 ⇒ 差异输出顺序稳定（不受输入数组顺序影响）
  for (const key of [...buckets.keys()].sort()) {
    const bucket = buckets.get(key)!
    // 组内按规范串排序：同键多行时配对确定，不因输入顺序不同而产生假差异
    const supplied = [...bucket.supplied].sort((a, b) => (a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0))
    const recomputed = [...bucket.recomputed].sort((a, b) => (a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0))
    const pairs = Math.min(supplied.length, recomputed.length)
    for (let index = 0; index < pairs; index++) {
      const left = supplied[index]!
      const right = recomputed[index]!
      if (left.canonical === right.canonical) {
        matched += 1
        continue
      }
      const fields = fieldDiffsOf(left.row, right.row)
      diffs.push(
        `读数被篡改（${humanRowOf(right.row)}）：${fields.join("；")}`,
      )
    }
    for (const extra of supplied.slice(pairs)) {
      diffs.push(`注入行（本轮重算里没有这一行）：${humanRowOf(extra.row)}`)
    }
    for (const missing of recomputed.slice(pairs)) {
      diffs.push(`缺行（本轮重算有、外传记录没有）：${humanRowOf(missing.row)}`)
    }
  }

  const truncated = diffs.length > maxDiffs
  const bounded = truncated ? [...diffs.slice(0, maxDiffs), `…(+${diffs.length - maxDiffs} more diffs)`] : diffs
  return {
    ok: diffs.length === 0,
    diffs: bounded,
    suppliedCount: input.supplied.length,
    recomputedCount: input.recomputed.length,
    matched,
  }
}

export interface ReadSuppliedMetricRecordsResult {
  /** 解析出的 `records[]`；读不到/不是数组 ⇒ `null`（调用方 fail closed，不猜） */
  readonly records: readonly unknown[] | null
  readonly error: string | null
}

/**
 * 读外传记录文件（只取 `records[]`；**schema/池越权校验仍由既有 loader 负责**）。
 *
 * 解析失败不抛错而是返回 `error`：调用方要把"无法核对"和"核对不等"分开报，且都不能放行。
 */
export async function readSuppliedMetricRecords(path: string): Promise<ReadSuppliedMetricRecordsResult> {
  let text: string
  try {
    text = await readFile(path, "utf-8")
  } catch (error) {
    return { records: null, error: `读取 --metric-records 失败（${path}）：${error instanceof Error ? error.message : String(error)}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    return { records: null, error: `--metric-records 不是合法 JSON（${path}）：${error instanceof Error ? error.message : String(error)}` }
  }
  const records = asRecord(parsed)?.records
  if (!Array.isArray(records)) {
    return { records: null, error: `--metric-records 缺 records[] 数组（${path}）` }
  }
  return { records, error: null }
}

export interface V3MetricIdsFlagInput {
  /** `--metric-ids` 解析结果（`undefined` = 未给） */
  readonly metricIds: readonly string[] | undefined
}

/**
 * V3 reflect 的 `--metric-ids` 必填判据（与 `plan:rewrite` 的 V3 参数面**逐字对齐**）。
 *
 * 为什么必填：V3 的指标读数必须由冻结 `plan-metric-set/1` + **显式子集**决定。缺省成"全集"
 * 会让两条环（快环 reflect / 慢环 rewrite）在同一轮用不同的指标面比读数，而且事后无法从
 * 命令行复原"这一轮到底算了哪些指标"。
 */
export function v3MetricIdsFlagProblems(input: V3MetricIdsFlagInput): string[] {
  if (input.metricIds !== undefined && input.metricIds.length > 0) return []
  return [
    "--evolution-v3 需要 --metric-ids <id1,id2,...>：从冻结 config.metrics.metricIds 显式选择子集"
      + "（缺省全集会让快慢两环的读数面不可复原；与 plan:rewrite 的 V3 参数面同口径）",
  ]
}
