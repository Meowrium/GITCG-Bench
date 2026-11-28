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
 * strategy-discovery-confirm-20261104 —— turn 3 `atomicSet` 拒绝原因的**只读归因复核**。
 *
 * 背景：`RUN-REPORT.md/json` 原先把 turn 3 的拒绝归因为"op 组没有逐字复现 canonical ops"。
 * 逐命令复核（本脚本）证明该归因不成立：
 * - turn 3 的 3 条 op 与 canonical 的 3 条 op **材料化内容一致**（opening entries / 规则 when-then-reason /
 *   roles 段逐字段相同；只有 revise_opening / revise_roles 的 **op 级 reason 文案**不同，而 op 级 reason
 *   不进计划树、不进 `computePlanId`）；
 * - 真正的内容差异是 **`predictions`**：turn 3 提交 `{winRateEstimate:0.5, expectedRounds:6, confidence:0.4,
 *   keyThreats:[...4 条新文本]}`，冻结包是 `{0.5, 7, 0.3, keyThreats:[...原 4 条]}`；
 * - `predictions` 参与内容寻址（`computePlanId` 只剔除 planId/parentPlanId/derivedFromPlanId/createdAt/sampling），
 *   且 `applyPlanPatch` **不**合并命令里的 `predictions`——原子提交的 predictions 由 reflect 的
 *   `finalizeMerged` 以 `{...basePredictions, ...cmd.predictions}` 合并（`run-plan-reflect.ts:2339-2340`）后重算 planId。
 *   因此静态 `base + ops + lineage` 复现（materialize / verify）**不覆盖** atomic commit 的 predictions 合并。
 *
 * 用法：`pnpm exec gnx scripts/ops/strategy-discovery-confirm-20261104-attribution.ts`
 * 只读（零写盘）；不改任何历史结论，不跑对局。
 */

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { applyPlanPatch, parsePlanPatchCommand } from "../../src/runtime/plan-oneshot/plan-patch.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import { computePlanId, normalizePlanNumericFields, stableStringify } from "../../src/runtime/plan-oneshot/validate.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const GI = resolve(HERE, "..", "..")
const ROOT = "output/strategy-discovery-confirm-20261104"
const FROZEN_PLAN_ID = "2742510d5ce9"
const REJECTED_PLAN_ID = "c45def8ba438"
const FROZEN_AT = "2026-11-04T15:05:00.000Z"

function readJson(relPath: string): unknown {
  return JSON.parse(readFileSync(resolve(GI, relPath), "utf-8")) as unknown
}

function sha256(relPath: string): string {
  return createHash("sha256").update(readFileSync(resolve(GI, relPath))).digest("hex")
}

function turn3Command(): Record<string, unknown> {
  const lines = readFileSync(resolve(GI, `${ROOT}/units/reflect/C.json.transcript.jsonl`), "utf-8").trim().split(/\r?\n/)
  const turn3 = lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((record) => record.turn === 3)
  if (turn3 === undefined) throw new Error("turn 3 not found in the reflect transcript")
  return JSON.parse(String(turn3.raw)) as Record<string, unknown>
}

function merge(ops: unknown[]): GamePlanV1 {
  const parsed = parsePlanPatchCommand({ ops }, { maxOps: 32 })
  if (!parsed.ok) throw new Error(parsed.errors.join(" | "))
  const applied = applyPlanPatch(readJson(`${ROOT}/base/general.r0.json`) as GamePlanV1, parsed.cmd)
  if (!applied.ok) throw new Error(applied.errors.join(" | "))
  const plan = normalizePlanNumericFields(applied.plan)
  plan.parentPlanId = (readJson(`${ROOT}/base/general.r0.json`) as GamePlanV1).planId
  plan.createdAt = FROZEN_AT
  return plan
}

/** 纯函数：合并树 + 指定 predictions（模拟 reflect finalize 的 predictions 覆盖）后重算 planId */
function planIdWithPredictions(plan: GamePlanV1, predictions: unknown): string {
  return computePlanId({ ...plan, predictions } as never)
}

async function main(): Promise<void> {
  const frozen = readJson(`${ROOT}/frozen/C.json`) as GamePlanV1
  const canonicalOps = readJson(`${ROOT}/candidate/C.ops.json`) as unknown[]
  const turn3 = turn3Command()
  const turn3Ops = turn3.ops as unknown[]
  if (!Array.isArray(turn3Ops) || turn3Ops.length !== 3) throw new Error(`turn 3 ops must be 3 (got ${String((turn3Ops as unknown[])?.length)})`)
  const turn3Predictions = turn3.predictions as unknown
  const frozenPredictions = frozen.predictions as unknown

  const errors: string[] = []
  const check = (ok: boolean, message: string): void => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${message}`)
    if (!ok) errors.push(message)
  }

  console.log(`frozen planId (content-addressed) = ${computePlanId(frozen)} declared=${frozen.planId}`)
  console.log(`frozen predictions = ${JSON.stringify(frozenPredictions)}`)
  console.log(`turn 3 predictions = ${JSON.stringify(turn3Predictions)}`)
  console.log(`turn 3 op-level reasons = ${JSON.stringify(turn3Ops.map((op) => String((op as Record<string, unknown>).op) + ":" + String((op as Record<string, unknown>).reason)))}`)
  console.log(`canonical op-level reasons = ${JSON.stringify(canonicalOps.map((op) => String((op as Record<string, unknown>).op) + ":" + String((op as Record<string, unknown>).reason)))}`)

  const canonicalMerged = merge(canonicalOps)
  const turn3Merged = merge(turn3Ops)
  check(stableStringify(canonicalMerged) === stableStringify(turn3Merged), "canonical ops and turn 3 ops materialize the same plan content (op-level reason is audit metadata, not plan content)")
  check(planIdWithPredictions(canonicalMerged, frozenPredictions) === FROZEN_PLAN_ID, "canonical ops + frozen predictions -> 2742510d5ce9")
  check(planIdWithPredictions(turn3Merged, frozenPredictions) === FROZEN_PLAN_ID, "turn 3 ops + frozen predictions -> 2742510d5ce9")
  check(planIdWithPredictions(canonicalMerged, turn3Predictions) === REJECTED_PLAN_ID, "canonical ops + turn 3 predictions -> c45def8ba438")
  check(planIdWithPredictions(turn3Merged, turn3Predictions) === REJECTED_PLAN_ID, "turn 3 ops + turn 3 predictions -> c45def8ba438")
  check(String(turn3.atomicSet !== undefined && (turn3.atomicSet as Record<string, unknown>).planId) === FROZEN_PLAN_ID, "turn 3 atomicSet declared the tested planId 2742510d5ce9")
  check(computePlanId(frozen) === frozen.planId, "frozen package integrity (declared planId = content-addressed)")

  console.log("")
  console.log(`hashes: frozen=${sha256(`${ROOT}/frozen/C.json`).slice(0, 16)}… ops=${sha256(`${ROOT}/candidate/C.ops.json`).slice(0, 16)}… RUN-REPORT.md=${sha256(`${ROOT}/RUN-REPORT.md`).slice(0, 16)}… RUN-REPORT.json=${sha256(`${ROOT}/RUN-REPORT.json`).slice(0, 16)}…`)
  console.log(errors.length === 0 ? "ATTRIBUTION OK: the rejection is caused by the predictions substitution, not by the ops" : `ATTRIBUTION CHECK FAILED (${errors.length} error(s))`)
  if (errors.length > 0) process.exit(1)
}

await main()
