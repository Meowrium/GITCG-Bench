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
 * 旧记录升级与 JSONL 读取（P2-8 的"旧字段标 null、不倒填"面）。
 *
 * 旧记录（`live-3921-20261116.jsonl` 一类）的已知缺口，实测：
 * - `sigHash` 12/22 为 null、`traceSeq` 22/22 为 null（驱动当时没有逐拍落盘）；
 * - 没有 `tick` / `tickEvidencePath`，没有计划身份，没有真实对手登记；
 * - `p0_mulligan_deviated` 只在部分记录出现（session 级事实被零散复制）。
 *
 * 本模块只做**登记**：把这些位置标成 `null` 并在 `nullReasons` 写原因。它不读 trace、
 * 不按 round/seq 猜局面、不把 session 级事实倒填进逐条记录——那是 P2-8 明令禁止的。
 */

import type { ArmPlans } from "./plan-identity.js"
import { checkClaimedPlanIds } from "./plan-identity.js"
import type { Finding, NullReason, ReviewRecordV2 } from "./schema.js"
import {
  CONFIDENCE,
  EXPRESSIBILITY,
  FAILURE_TYPES,
  REVIEW_RECORD_VERSION,
  TREE_AVAILABILITY,
  VERDICTS,
} from "./schema.js"

type AnyObj = Record<string, unknown>
const isObj = (v: unknown): v is AnyObj => typeof v === "object" && v !== null && !Array.isArray(v)

/** JSONL 解析结果：坏行单独收，不中断整份文件 */
export interface JsonlParseResult {
  records: AnyObj[]
  badLines: { line: number; error: string }[]
}

export function parseJsonl(text: string): JsonlParseResult {
  const records: AnyObj[] = []
  const badLines: { line: number; error: string }[] = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (line.length === 0) return
    try {
      const parsed: unknown = JSON.parse(line)
      if (!isObj(parsed)) {
        badLines.push({ line: i + 1, error: "行不是 JSON 对象" })
        return
      }
      records.push(parsed)
    } catch (e) {
      badLines.push({ line: i + 1, error: e instanceof Error ? e.message : String(e) })
    }
  })
  return { records, badLines }
}

/** 是否为 v2 之后的记录（有 `recordVersion`） */
export function isModernRecord(r: AnyObj): boolean {
  return r.recordVersion === REVIEW_RECORD_VERSION
}

/** 记录是否带 `side`（`game_result` / `followup_check` 一类没有） */
export function sideOf(r: AnyObj): 0 | 1 | null {
  if (r.side === 0 || r.side === 1) return r.side
  if (r.humanSide === 0 || r.humanSide === 1) return r.humanSide
  return null
}

/**
 * 旧记录 → v2 形态：**只加 `null + 原因`，不改任何已有取值**。
 * 已是 v2 的记录原样返回。
 */
export function upgradeLegacyRecord(raw: AnyObj): ReviewRecordV2 {
  if (isModernRecord(raw)) return raw as unknown as ReviewRecordV2
  const nullReasons: NullReason[] = []
  const push = (field: string, reason: string) => nullReasons.push({ field, reason })

  if (raw.sigHash === null || raw.sigHash === undefined) {
    push("sigHash", "旧记录：该拍提交时没有运行/回读 PlanPlayerIO，签名不可得（不可按回合数倒填）")
  }
  if (raw.traceSeq === null || raw.traceSeq === undefined) {
    push("traceSeq", "旧记录：没有逐拍 trace 落盘，无法回指 seq")
  }
  push("tick", "旧记录：没有逐拍证据文件，拍序不可得；按 JSONL 出现顺序也不能替代")
  push("tickEvidencePath", "旧记录：没有对应的逐拍证据文件")
  if (raw.plan === undefined) push("plan", "旧记录：没有登记计划路径/planId/parentPlanId/armId")
  if (raw.opponent === undefined) push("opponent", "旧记录：没有登记真实对手（牌组/驱动方式）")
  if (raw.p0_mulligan_deviated === undefined) {
    push("p0_mulligan_deviated", "旧记录：该条没有写 session 级起手偏离标记；无来源可补")
  }
  return {
    ...raw,
    tick: raw.tick ?? null,
    tickEvidencePath: raw.tickEvidencePath ?? null,
    plan: (raw.plan as ReviewRecordV2["plan"]) ?? null,
    opponent: (raw.opponent as ReviewRecordV2["opponent"]) ?? null,
    p0_mulligan_deviated: raw.p0_mulligan_deviated ?? null,
    nullReasons: [...((raw.nullReasons as NullReason[] | undefined) ?? []), ...nullReasons],
  } as ReviewRecordV2
}

const inEnum = (values: readonly string[], v: unknown): boolean => typeof v === "string" && values.includes(v)

/**
 * 标注记录校验（P1-8/P2-7 的 schema 面）。`requireSide` = false 时允许
 * `game_result` / `followup_check` 这类无 side 的会话级行。
 */
export function validateReviewRecord(r: ReviewRecordV2, opts: { requireSide?: boolean } = {}): Finding[] {
  // 默认按记录形态判：带 `kind` 的会话级行（`game_result` / `followup_check`）没有
  // 拍内 side；决策记录必须有 side。`requireSide: true` 强制所有行都要 side。
  const requireSide = opts.requireSide ?? !(typeof (r as unknown as AnyObj).kind === "string")
  const out: Finding[] = []
  const err = (code: string, field: string, message: string) =>
    out.push({ code, severity: "error", field, message })
  const warn = (code: string, field: string, message: string) =>
    out.push({ code, severity: "warning", field, message })
  const obj = r as unknown as AnyObj

  if (typeof obj.session !== "string") err("missing-field", "session", "缺 session")
  if (typeof obj.game !== "string") err("missing-field", "game", "缺 game")
  const side = sideOf(obj)
  if (side === null && requireSide) err("missing-field", "side", "缺 side（0|1）")
  if (side !== null && side !== 0 && side !== 1) err("invalid-side", "side", "side 只能是 0 或 1")

  const isDecisionRecord = side !== null
  if (isDecisionRecord) {
    if (!inEnum(VERDICTS, obj.verdict)) err("unknown-enum", "verdict", `verdict = ${String(obj.verdict)} 不在枚举内`)
    if (obj.expressibility !== undefined && !inEnum(EXPRESSIBILITY, obj.expressibility)) {
      err("unknown-enum", "expressibility", `expressibility = ${String(obj.expressibility)} 不在枚举内`)
    }
    if (!inEnum(TREE_AVAILABILITY, obj.treeAvailability)) {
      err("unknown-enum", "treeAvailability", `treeAvailability = ${String(obj.treeAvailability)} 不在枚举内`)
    }
    if (!inEnum(CONFIDENCE, obj.confidence)) err("unknown-enum", "confidence", `confidence = ${String(obj.confidence)} 不在枚举内`)
    if (!Array.isArray(obj.failureType)) {
      err("missing-field", "failureType", "failureType 必须是数组（可重叠，空数组 = 无可判问题）")
    } else {
      for (const t of obj.failureType) {
        if (!inEnum(FAILURE_TYPES, t)) err("unknown-enum", "failureType", `failureType 含未知标签 ${String(t)}`)
      }
    }
    if (typeof obj.rationale !== "string" || obj.rationale.trim().length === 0) {
      err("missing-field", "rationale", "缺 rationale")
    }
    if (typeof obj.anchored !== "boolean") err("missing-field", "anchored", "anchored 必须是布尔")
    if (typeof obj.hindsight !== "boolean") err("missing-field", "hindsight", "hindsight 必须是布尔")
    if (!Array.isArray(obj.evidence)) err("missing-field", "evidence", "evidence 必须是数组")
    for (const [field, value] of [["sigHash", obj.sigHash], ["traceSeq", obj.traceSeq]] as const) {
      if (value === null) {
        const reason = (r.nullReasons ?? []).find((n) => n.field === field)
        if (!reason) err("null-without-reason", field, `${field} 为 null 但 nullReasons 没写原因`)
      }
    }
    if (isModernRecord(obj) && obj.tick === null) {
      warn("modern-record-no-tick", "tick", "v2 记录却没有 tick（应由驱动在标注时填）")
    }
  }
  return out
}

/**
 * 记录级身份复核：把每条记录里"声称的计划身份"与登记表对一遍。
 *
 * 覆盖两处真实错误形态：
 * - `game_result.note` 写"p0 侧驱动为离线计划 c806d796ef42"（`c806d796ef42` 是臂名 =
 *   side1 的 planId，不是 side0 的）；
 * - 记录显式带 `planId` / `planIdClaim` 字段却填了另一侧的 id。
 */
export function findRecordIdentityConfusions(
  records: readonly ReviewRecordV2[],
  registry: readonly ArmPlans[],
): { index: number; side: 0 | 1 | null; findings: Finding[] }[] {
  const out: { index: number; side: 0 | 1 | null; findings: Finding[] }[] = []
  records.forEach((r, index) => {
    const obj = r as unknown as AnyObj
    const side = sideOf(obj)
    const findings: Finding[] = []
    const scanned: string[] = []
    for (const key of ["note", "rationale", "topic", "finding", "conclusion", "treeActionSource", "missingCapability"]) {
      const v = obj[key]
      if (typeof v === "string" && v.length > 0) scanned.push(v)
    }
    for (const key of ["detail", "evidence"]) {
      const v = obj[key]
      if (Array.isArray(v)) scanned.push(...v.filter((x): x is string => typeof x === "string"))
    }
    const claim = obj.planId ?? obj.planIdClaim
    if (typeof claim === "string") {
      findings.push(...checkClaimedPlanIds(claim, side ?? 0, registry))
    }
    if (side !== null) {
      for (const text of scanned) findings.push(...checkClaimedPlanIds(text, side, registry))
    }
    if (findings.length > 0) out.push({ index, side, findings })
  })
  return out
}
