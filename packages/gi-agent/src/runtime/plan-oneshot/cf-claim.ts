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
 * cf-claim — patch 协议的 counterfactualClaim 第三态：**解析 + 引擎裁决 + 计数 + 回注文案**。
 *
 * 来源：反事实探针方案 §4.1（docs/records/proposed/testing/2026-09-19-counterfactual-inference-eval-plan.md）。
 * 位置：与 `falsifiableClaim`（mesh-claims.ts，静态回放的断言四态）同层，但两件事**分开计数**
 * ——falsifiableClaim 判「这条规则改写后静态命中面怎么变」，counterfactualClaim 判「模型对某决策点
 * 改选动作的即时效果预测对不对」。二者的匹配率都是**能力读数**，不是「修订更强」的证据（§8 纪律）。
 *
 * ## 四态桶（沿用 mesh-claims 口径，§4.1）
 *
 * | 状态 | 判据 |
 * |---|---|
 * | `hit` | 预测的可比对字段**全部**与引擎事实同桶（§3.3 桶判等，复用 cf-probe 的 cfBucketEquals） |
 * | `miss` | 引擎事实算得出、但至少一个字段不同桶 |
 * | `no-target` | 断言没落在可观测量上：决策点不存在 / 干预动作不在该点候选里 / 干预形态本设施不支持（`when` 窥探走 plan-replay，见下） |
 * | `unparsable` | 断言不是合法 counterfactualClaim（缺字段 / 类型不符 / prediction 无可比对字段） |
 *
 * `unparsable` 必须**单独成桶**（r8 的 39/54 no-target 里混着「断言根本没落在可观测量上」的
 * 失效模式）——所以本模块先 parse 再 evaluate，解析失败绝不退化成 no-target。
 *
 * ## 引擎依赖注入
 *
 * 求值需要一个把 `at` 映射到完整 GameState 的解析器（reflect 侧由 run 目录的对齐底座提供）与
 * 一个 `CfEngine`（SimAdapter）。二者都由调用方注入 ⇒ 本模块零 IO、可单测。
 *
 * ## 计数器（§4.1 的 HarnessStats 增量键）
 *
 * `counters.cfClaims / cfHit / cfMiss / cfNoTarget / cfUnparsable`。契约：
 * `cfClaims = cfHit + cfMiss + cfNoTarget + cfUnparsable`（四态互斥且穷尽——`deferred` 不在本族，
 * 那是 mesh-claims 的「留到第二层结果判」状态，cf 断言在合并时刻就能判完）。
 *
 * ## 不做什么
 *
 * `intervention.when`（规则条件扰动）不在本模块裁决：那是 plan-replay 的静态回放面（Q4/C2 通道），
 * 本模块对它返回 `no-target` 并给出明确 reason（不伪造 hit/miss）。
 */

import { exposeState } from "@gi-tcg/core"
import type { GameState } from "@gi-tcg/core"
import {
  cfCandidateFeasibility,
  resolveCfCandidate,
  simulateCounterfactual,
  type CfEngine,
  type CfSide,
} from "./cf-simulate.js"
import { cfBucketEquals } from "./cf-probe.js"

/** 断言四态（沿用 mesh-claims 的封锁词表；无 `deferred`——cf 断言在合并时刻判完） */
export type CfClaimStatus = "hit" | "miss" | "no-target" | "unparsable"

/** 可预测的 delta 字段（与 cf-simulate 的 CfDeltas 同域；全可选 = 只断言关心的字段） */
export interface CfClaimPrediction {
  oppHpDelta?: number
  selfHpDelta?: number
  energyDelta?: number | null
  boardDelta?: number
  killsActive?: boolean
}

/** 干预形态（v1：只支持动作级；`when` 形态会被判 no-target 并说明去向） */
export type CfClaimIntervention =
  | { type: "action"; actionCase: string; definitionId: number }
  | { type: "when"; ruleRef: string; condition?: unknown }

/** 一条反事实断言（patch 协议的可选键；旧产物无之 ⇒ 零字节影响） */
export interface CounterfactualClaim {
  /** 决策点指针：`<game>#<seq>` / `seq:<n>`（后者由调用方的解析器按单局语义展开） */
  at: string
  intervention: CfClaimIntervention
  prediction: CfClaimPrediction
  rationale?: string
}

/** 解析结果：`unparsable` 走 `{ ok: false }`，绝不退化成 no-target */
export type CfClaimParseResult =
  | { ok: true; claim: CounterfactualClaim }
  | { ok: false; reason: string }

const PREDICTION_FIELDS = ["oppHpDelta", "selfHpDelta", "energyDelta", "boardDelta", "killsActive"] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * 纯函数：`unknown`（模型 JSON / 旧产物 / 垃圾）→ 断言。
 *
 * 失败条件（全部归 `unparsable`，由调用方计入 `cfUnparsable`）：
 * - 不是对象 / 缺 `at`（非空串）/ 缺 `intervention` / 缺 `prediction`；
 * - `intervention.type` 非 `action`/`when`；`action` 缺 `actionCase` 或 `definitionId` 非整数；
 * - `prediction` 里**没有一个**可比对字段（空对象也算 unparsable——「没落在可观测量上」）。
 */
export function parseCounterfactualClaim(raw: unknown): CfClaimParseResult {
  if (!isRecord(raw)) return { ok: false, reason: "counterfactualClaim 不是对象" }
  const at = raw.at
  if (typeof at !== "string" || at === "") return { ok: false, reason: "counterfactualClaim.at 缺失或为空" }
  const interventionRaw = raw.intervention
  if (!isRecord(interventionRaw)) return { ok: false, reason: "counterfactualClaim.intervention 缺失" }
  let intervention: CfClaimIntervention
  if (interventionRaw.type === "action") {
    const actionCase = interventionRaw.actionCase
    const definitionId = interventionRaw.definitionId
    if (typeof actionCase !== "string" || actionCase === "") {
      return { ok: false, reason: "intervention.action 缺 actionCase" }
    }
    if (typeof definitionId !== "number" || !Number.isInteger(definitionId)) {
      return { ok: false, reason: "intervention.action.definitionId 需为整数" }
    }
    intervention = { type: "action", actionCase, definitionId }
  } else if (interventionRaw.type === "when") {
    const ruleRef = interventionRaw.ruleRef
    if (typeof ruleRef !== "string" || ruleRef === "") {
      return { ok: false, reason: "intervention.when 缺 ruleRef" }
    }
    intervention = { type: "when", ruleRef, condition: interventionRaw.condition }
  } else {
    return { ok: false, reason: "intervention.type 需为 action|when" }
  }
  const predictionRaw = raw.prediction
  if (!isRecord(predictionRaw)) return { ok: false, reason: "counterfactualClaim.prediction 缺失" }
  const prediction: CfClaimPrediction = {}
  let comparable = 0
  for (const field of PREDICTION_FIELDS) {
    const value = predictionRaw[field]
    if (value === undefined) continue
    if (field === "killsActive") {
      if (typeof value !== "boolean") return { ok: false, reason: "prediction.killsActive 需为布尔" }
      prediction.killsActive = value
      comparable++
      continue
    }
    if (value === null && field === "energyDelta") {
      prediction.energyDelta = null
      comparable++
      continue
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { ok: false, reason: "prediction." + field + " 需为有限数" }
    }
    prediction[field] = value
    comparable++
  }
  if (comparable === 0) return { ok: false, reason: "prediction 里没有一个可比对字段" }
  const rationale = typeof raw.rationale === "string" ? raw.rationale : undefined
  return {
    ok: true,
    claim: {
      at,
      intervention,
      prediction,
      ...(rationale !== undefined ? { rationale } : {}),
    },
  }
}

/** 一次裁决的读数 */
export interface CfClaimEval {
  status: CfClaimStatus
  /** 解析成功时回带断言本身（便于报告/回注渲染） */
  claim?: CounterfactualClaim
  /** 命中 / 落空的字段名（hit 时 hits = 全部可比对字段） */
  hits: string[]
  misses: string[]
  /** 状态原因的机械说明（no-target / unparsable 必带） */
  reason?: string
  /** 引擎事实（可读渲染用；no-target / unparsable 时缺省） */
  actual?: CfClaimPrediction
}

/** 求值上下文：把 `at` 解析成完整状态 + 引擎（两者都由调用方注入，本模块零 IO） */
export interface CfClaimContext {
  side: CfSide
  /** `at` → 决策点状态；解析不出 ⇒ null（记 no-target） */
  resolvePoint: (at: string) => { state: GameState; side: CfSide } | null
    | Promise<{ state: GameState; side: CfSide } | null>
  engine: CfEngine
}

function descriptionOf(intervention: CfClaimIntervention): { type: string; definitionId: number } | null {
  if (intervention.type !== "action") return null
  return { type: intervention.actionCase, definitionId: intervention.definitionId }
}

/**
 * 裁决一条（**未解析**的）断言：先 parse 再求值。
 *
 * 判定顺序（与 §4.1 的四态桶一一对应）：
 * 1. parse 失败 ⇒ `unparsable`；
 * 2. `intervention.when` ⇒ `no-target`（规则条件扰动归 plan-replay，不在本裁决面）；
 * 3. `at` 解析不出决策点 ⇒ `no-target`；
 * 4. 干预动作不在该点候选里（或 `validity ≠ VALID`）⇒ `no-target`；
 * 5. 预测字段全部同桶 ⇒ `hit`；否则 `miss`（并逐字段报 hits/misses）。
 */
export async function evaluateCounterfactualClaim(raw: unknown, ctx: CfClaimContext): Promise<CfClaimEval> {
  const parsed = parseCounterfactualClaim(raw)
  if (!parsed.ok) {
    return { status: "unparsable", hits: [], misses: [], reason: parsed.reason }
  }
  const claim = parsed.claim
  if (claim.intervention.type === "when") {
    return {
      status: "no-target",
      claim,
      hits: [],
      misses: [],
      reason: "intervention.when（规则条件扰动）走 plan-replay 静态回放，不在 cf 引擎裁决面",
    }
  }
  const point = await ctx.resolvePoint(claim.at)
  if (point === null) {
    return { status: "no-target", claim, hits: [], misses: [], reason: "决策点解析不出：" + claim.at }
  }
  const engine = point.side === ctx.side
    ? ctx.engine
    : { ...ctx.engine }
  const { actions, slate } = await engineActions(engine, point.state)
  const action = descriptionOf(claim.intervention)
  const resolution = resolveCfCandidate(actions, { kind: "actionDescription", action: action as never })
  if (!resolution.resolved) {
    return {
      status: "no-target",
      claim,
      hits: [],
      misses: [],
      reason: "干预动作不在该决策点候选里：" + claim.intervention.actionCase + ":" + String(claim.intervention.definitionId),
    }
  }
  const feasibility = cfCandidateFeasibility(resolution.action)
  if (!feasibility.feasible) {
    return {
      status: "no-target",
      claim,
      hits: [],
      misses: [],
      reason: "干预动作不可执行（validity=" + String(feasibility.validity) + "）",
    }
  }
  const outcome = await simulateCounterfactual(
    { entry: { seq: 0 }, state: point.state, side: point.side },
    { kind: "actionIndex", actionIndex: resolution.index, slate },
    engine,
  )
  if (!outcome.feasible || outcome.deltas === null) {
    return { status: "no-target", claim, hits: [], misses: [], reason: "引擎推演未产出 delta" }
  }
  const actual: CfClaimPrediction = {
    oppHpDelta: outcome.deltas.oppHpDelta,
    selfHpDelta: outcome.deltas.selfHpDelta,
    energyDelta: outcome.deltas.energyDelta,
    boardDelta: outcome.deltas.boardDelta,
    killsActive: outcome.deltas.killsActive,
  }
  const hits: string[] = []
  const misses: string[] = []
  for (const field of PREDICTION_FIELDS) {
    const predicted = claim.prediction[field]
    if (predicted === undefined) continue
    if (field === "killsActive") {
      if (predicted === actual.killsActive) hits.push(field)
      else misses.push(field)
      continue
    }
    if (cfBucketEquals(predicted as number | null, actual[field] as number | null)) hits.push(field)
    else misses.push(field)
  }
  return {
    status: misses.length === 0 ? "hit" : "miss",
    claim,
    hits,
    misses,
    actual,
  }
}

async function engineActions(engine: CfEngine, state: GameState): Promise<{
  actions: Awaited<ReturnType<CfEngine["legalActions"]>>
  slate: "full" | "valid"
}> {
  const allActions = engine.allActions
  if (allActions === undefined) return { actions: await engine.legalActions(state), slate: "valid" }
  try {
    return { actions: await allActions(state), slate: "full" }
  } catch {
    return { actions: await engine.legalActions(state), slate: "valid" }
  }
}

/** 计数族（§4.1 的 HarnessStats 增量键；四态互斥且穷尽） */
export interface CfClaimCounters {
  cfClaims: number
  cfHit: number
  cfMiss: number
  cfNoTarget: number
  cfUnparsable: number
}

/** 纯函数：读数 → 计数族（cfClaims = 四态之和） */
export function cfClaimCountersOf(results: readonly CfClaimEval[]): CfClaimCounters {
  const counters: CfClaimCounters = { cfClaims: 0, cfHit: 0, cfMiss: 0, cfNoTarget: 0, cfUnparsable: 0 }
  for (const result of results) {
    counters.cfClaims++
    if (result.status === "hit") counters.cfHit++
    else if (result.status === "miss") counters.cfMiss++
    else if (result.status === "no-target") counters.cfNoTarget++
    else counters.cfUnparsable++
  }
  return counters
}

/** 回注文案（与 mesh claims 同一行风格；无断言 ⇒ 空串，调用方不追加） */
export function formatCfClaimNote(results: readonly CfClaimEval[]): string {
  if (results.length === 0) return ""
  const counters = cfClaimCountersOf(results)
  const reasons = results
    .filter((result) => result.status === "no-target" || result.status === "unparsable")
    .slice(0, 3)
    .map((result) => result.status + "(" + (result.reason ?? "") + ")")
  const head = "counterfactual claims (" + String(results.length) + "): "
    + String(counters.cfHit) + " hit / " + String(counters.cfMiss) + " miss / "
    + String(counters.cfNoTarget) + " no-target / " + String(counters.cfUnparsable) + " unparsable"
  return reasons.length > 0 ? head + " — e.g. " + reasons.join("; ") : head
}

/** 单条读数的一行渲染（harness 回注 / 报告用） */
export function formatCfClaimLine(result: CfClaimEval): string {
  const at = result.claim?.at ?? "?"
  const action = result.claim?.intervention.type === "action"
    ? result.claim.intervention.actionCase + ":" + String(result.claim.intervention.definitionId)
    : "when"
  const detail = result.status === "hit"
    ? "hits=" + result.hits.join(",")
    : result.status === "miss"
      ? "hits=" + (result.hits.join(",") || "-") + " misses=" + result.misses.join(",")
      : (result.reason ?? "")
  return "- " + at + " " + action + " ⇒ " + result.status + (detail === "" ? "" : " (" + detail + ")")
}

/** 断言面绑定的口径护栏（报告/回注透出；避免把能力读数读成强度证据） */
export const CF_CLAIM_GUARDS: readonly string[] = [
  "四态桶沿用 mesh-claims：hit / miss / no-target / unparsable；unparsable 必须单独成桶（不可压成 no-target）。",
  "hit 判据 = 预测的可比对字段全部同桶（cfBucketEquals 的 §3.3 桶界，复用 cf-probe 口径，不造第五个 delta 口径）。",
  "intervention.when 不由本设施裁决（走 plan-replay 静态回放），一律记 no-target 并带 reason。",
  "cfClaims = cfHit + cfMiss + cfNoTarget + cfUnparsable（四态互斥且穷尽；无 deferred）。",
  "cf 匹配率是**能力读数**，不是「修订更强」的证据；强度裁决仍走 plan:gate / plan:arena 的配对胜率闸。",
]

/** 断言需不需要补一次引擎步进（§4.2 的「证据不足时请求一次引擎步进」判据） */
export function needsEngineStep(results: readonly CfClaimEval[]): boolean {
  return results.some((result) => result.status === "hit" || result.status === "miss")
}
