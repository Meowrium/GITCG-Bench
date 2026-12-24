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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-claim-audit —— V3 双臂对照（`*-Mental` / `*-Tool`）的**离线事后声明审计**（WP4）。
 *
 * ## 它回答什么
 *
 * 模型在 `route_compare` 与 `counterfactualDiagnosis` 里写下的**执行声明**（这条轴花几颗骰、
 * 誰在第 1 回合末攒到几点能量、声明序列能否按序走通）在**事后**被逐条重放：把声明翻译成
 * `ActionSpecV1[]`，交给 `v3-rule-sandbox.ts` 的 `runV3RuleSandbox({deckCode, gameVersion,
 * draft, request})` 在**显式给定的己方手牌 / 骰面 / 草稿树**下对固定空动作木桩干跑，
 * 再拿引擎每拍的权威读数与声明对账。
 *
 * 两手对照的专属诊断指标（架构文档「推演工具双臂对照设计」）就是本模块的产物：把
 * `*-Mental` 组的心算误差量化成可计数的声明失误类型，并单独统计 `*-Tool` 组的沙盒调用 /
 * 修复 / 收敛——**三项都只从日志读**，日志缺失即 `unavailable`，不从别处推断。
 *
 * ## 三条纪律（每条都有用例钉住）
 *
 * 1. **不可检 ⇒ `unavailable`，绝不记 0。** `expectedOpeningLedger` 是自由文本
 *    （"R1 花 8 骰、雷神满能、爆发提前一回合"），本模块**不**做自然语言解析：它的判定恒为
 *    `unavailable`，原因码 `natural_language_claim`，原文原样保留。同理：宣言线在断点之后的
 *    步、木桩只暴露出战角色充能时的后台充能、账本条目与动作步无法一一对应时的单步骰费，
 *    一律记不可检并写明原因——把它们记成 0 会把"没测"伪装成"测得对/错"。
 * 2. **余额与费用分开，只认权威读数。**
 *    - **费用**只认每拍的实付骰面 `step.paidDice`（数组长度 = 实付颗数）：即时返骰会让
 *      `before.dice → after.dice` 的净差小于真实开销，甚至变大，所以**净骰差不是费用**；
 *      缺 `paidDice` 就记 `unavailable(used_dice_unavailable)`；
 *    - **余额**另列：起始余额对显式 `ownDice` 的颗数，R1 末余额只认沙盒的回合末边界读数
 *      （`result.r1EndDice`），最后一步的 `after.dice` 不能冒充回合末；
 *    - **充能**只认 R1 末边界的按角色读数（`result.r1EndEnergy[]`，按 `characterDefId` 取值），
 *      最后一步的即时 `after.energy` 不能冒充回合末；
 *    - 散文字段（`reason` / `tradeoff` / `rationale` / `expectedOpeningLedger`）不参与数字反推。
 * 2b. **声明首发必须真的按它开局**（否则该轴整个不做归因）。
 *    - 首发来源：显式 `firstCharacterDefId` / `firstCharacter`，否则与 `route_compare` 的
 *      `deriveRouteV3Opener` 同口径只看首步（`switchActive` 目标 / `useSkill` 归属角色）；
 *      其余形态不猜牌组顺序；
 *    - 控制：把首发写进 **draft 副本** 的 `opening.chooseActive` 首位（JSON 深拷贝，原草稿不动）；
 *    - 确认：读沙盒开局选人步 `steps[0].after.activeDefId`（权威）；确认不了（沙盒没按声明开局，
 *      或没走到该步）⇒ 该轴全部声明记 `unavailable(opener_unconfirmed)`——内核的首发限制
 *      **不得**记成模型写错。
 * 3. **审计结果不回注。** 本模块与 CLI 都不 import 任何训练端口（`evolution/**`、`v3-cycle`、
 *    `runV3Games`），报告顶层显式写 `channel: "offline-audit"` / `feedsTraining: false` /
 *    `feedback.modelVisible: false`。审计是**旁路读数**，不是训练信号。
 *
 * ## 输入（显式自定，闭集键）
 *
 * ```jsonc
 * {
 *   "schema": "v3-claim-audit/1",
 *   "deckCode": "APBw4CAO…",              // 己方牌表分享码（与草稿 context.deckCode 同源）
 *   "gameVersion": "v6.3.0",
 *   "ownHand": [322012, 333002, …],       // 显式自定：合法己方手牌（多重集须属于该牌表）
 *   "ownDice": [4, 4, 8, 8, 8, 8, 8, 8],  // 显式自定：己方骰面（DiceType 1–8；长度 = 起始骰数）
 *   "draft": { "version": "GamePlanV2", … },// 显式自定：当前草稿树（沙盒只做影子跑）
 *   "rounds": 1,                          // 可选，1–2
 *   "arm": "mental",                      // 可选：mental | tool（只影响日志归因）
 *   "sources": [
 *     { "kind": "route_compare", "ref": "run-07/turn-2", "payload": { … } },
 *     { "kind": "counterfactual_diagnosis", "ref": "run-07/rewrite", "payload": { … } }
 *   ],
 *   // 可选：Tool 臂旁档（原样 JSON）。
 *   //   判"修复"需配对证据：toolLog.repairEvidence[{ scenario, stepIndex, failedSeq, passedSeq }]，
 *   //   或 records[] 每项带 accepted / scenario / draftDigest / steps[{ index, ok, code }]
 *   //   （同场景第 i 步先失败、**改稿后**该步通过才算）。
 *   //   判"结构收敛"需调用方传入**已冻结**的检查点序列（来自 WP3；审计方不导入训练代码）：
 *   //   toolLog.structuralCheckpoints[{ seq?, games?, tokens?, fingerprint }]
 *   //   （末端连续 ≥2 同指纹才成立；单点/缺序列一律 null，且只是观察窗内读数）
 *   "toolLog": { "schema": "v3-sandbox-correction/1", … }
 * }
 * ```
 *
 * `sources[].payload` 接受三种落盘形态：`route_compare` 命令对象（含 `action` 字段）、
 * 校验后的 submission（`{sharedPrefix, mainAxis, branches}`），或包着它们的 `{payload: …}` /
 * `{args: …}` 外壳。`counterfactualDiagnosis` 侧接受 rewrite 结果对象（含
 * `counterfactualDiagnosis` 数组）或就是那个数组。
 *
 * ## 输出
 *
 * 报告逐条给出：`source`（哪份产物、哪个 JSON 路径）、`claimed`（声明值 + 原文）、
 * `actual`（引擎读数 + 证据步）、`verdict`、`errorType`、`unavailableReason`；
 * 并按 `claimKind` 汇总**分子 / 分母 / 不可检数**；`tool` 段给出调用 / 修复 / 收敛三项，
 * 各自带 `available` 标志。
 *
 * **修复（repaired）的判据**：同一 `scenario` 的第 `i` 步先失败、之后同一场景重放该步通过，
 * 才计一次修复（日志可用 `repairEvidence[]` 直接给配对，或由 `records[].scenario` +
 * `records[].steps[]` 推导）。"某次调用里出现过断裂"只算**暴露**（`callsWithBreak`），
 * 不算修复；没有配对证据时 `repaired = null` 并给 `repair_evidence_missing`。
 *
 * 纯函数为主：只有 `runSandbox` 一个注入端口（缺省 = 真引擎），无文件 IO——读写留在 CLI。
 */

import { createHash } from "node:crypto"
import type { ActionSpecV1 } from "../game-plan-v1.js"
import {
  decodeV3SandboxDeck,
  parseV3RuleSandboxRequest,
  runV3RuleSandbox,
  v3RuleSandboxHandIssues,
  V3_RULE_SANDBOX_MAX_DICE,
  V3_RULE_SANDBOX_MAX_HAND,
  V3_RULE_SANDBOX_MAX_ROUNDS,
  V3_RULE_SANDBOX_MAX_STEPS,
  V3RuleSandboxError,
  type V3RuleSandboxRequest,
  type V3RuleSandboxResult,
  type V3RuleSandboxRunner,
  type V3RuleSandboxStepResult,
  type V3RuleSandboxTool,
} from "../v3-rule-sandbox.js"
import {
  V3_PROB_TOOLS,
  calcDrawFeasibility,
  calcOppHoldProb,
  deckCountsFromCode,
  type V3ProbResponseBucket,
} from "../v3-prob-calc.js"

// ── 契约标识 ──────────────────────────────────────────────────────────────

/** 输入 JSON 的 schema（CLI 只接受这一个；换 schema 视作口径断点） */
export const V3_CLAIM_AUDIT_SCHEMA = "v3-claim-audit/1"

/** 报告 schema（CLI 落盘 `claims-audit.json` 用） */
export const V3_CLAIM_AUDIT_REPORT_SCHEMA = "v3-claim-audit-report/1"

/** Tool 臂旁档 schema（`cli/v3-sandbox-correction.ts` 的 `V3SandboxCorrectionSnapshot`） */
export const V3_CLAIM_AUDIT_TOOL_LOG_SCHEMA = "v3-sandbox-correction/1"

/** 通道标识：离线审计，永不回注 */
export const V3_CLAIM_AUDIT_CHANNEL = "offline-audit"

/** 双臂（只影响日志归因，不影响重放口径） */
export const V3_CLAIM_AUDIT_ARMS = ["mental", "tool"] as const
export type V3ClaimAuditArm = (typeof V3_CLAIM_AUDIT_ARMS)[number]

/** 声明的机器可读种类 */
export const V3_CLAIM_KINDS = [
  /** 声明动作序列能否按序走通（逐步） */
  "order_step",
  /** 声明第 1 回合起始骰余额（余额口径，不是费用） */
  "dice_balance_start",
  /** 声明本轴总骰费（费用口径 = 每拍实付 `step.usedDice` 之和） */
  "cost_total",
  /** 声明本轴 R1 末骰余额（余额口径，只认回合末边界读数） */
  "dice_balance_end",
  /** 声明单步骰费（账本逐步条目；`on` 是散文标签） */
  "cost_step",
  /** 声明某角色第 1 回合末充能 */
  "energy_end",
  /** `counterfactualDiagnosis.expectedOpeningLedger` 的散文账 */
  "diagnosis_ledger",
  /** `counterfactualDiagnosis.candidateOpenerDefIds` 的首发合法性（静态判据） */
  "diagnosis_opener",
] as const
export type V3ClaimKind = (typeof V3_CLAIM_KINDS)[number]

export type V3ClaimVerdict = "match" | "mismatch" | "unavailable"

/** 失误类型（只描述**声明与读数的差异**，不评价策略优劣） */
export const V3_CLAIM_ERROR_TYPES = [
  "dice_start_mismatch",
  "dice_total_mismatch",
  "dice_end_mismatch",
  "dice_step_mismatch",
  "energy_mismatch",
  "claimed_step_rejected",
  "opener_not_in_deck",
] as const
export type V3ClaimErrorType = (typeof V3_CLAIM_ERROR_TYPES)[number]

/** 不可检原因（每条都点名"为什么测不了"，绝不用 0 顶替） */
export const V3_CLAIM_UNAVAILABLE_REASONS = [
  /** 散文声明：没有机器可读数字，不做自然语言推断 */
  "natural_language_claim",
  /** 声明字段本身缺失 */
  "claim_absent",
  /** 声明线在前一步就断了，这一步没有被执行 */
  "line_stopped_before_step",
  /** 账本条目与动作步数不一致，位置绑定不成立 */
  "ledger_entry_not_bound",
  /** 沙盒没给出逐拍实际支付（`usedDice`）：费用不可判，不拿骰数净差代替 */
  "used_dice_unavailable",
  /** 沙盒没给出 R1 末骰余额（`r1EndDice`）：末余额不可判 */
  "r1_end_boundary_unavailable",
  /** 沙盒没给出 R1 末按角色能量（`r1EndEnergy`）：充能不可判 */
  "r1_end_energy_unavailable",
  /** R1 末能量读数里没有声明的那个角色 */
  "character_missing_in_r1_end_energy",
  /** Tool 臂日志里没有"同场景第 i 步失败 → 之后该步通过"的配对证据 */
  "repair_evidence_missing",
  /** 声明了首发，但沙盒既不能按它开局、也无法确认实际首发：该轴不可归因 */
  "opener_unconfirmed",
  /** 没有传入结构检查点序列（或数组为空）：结构收敛不可判 */
  "structural_checkpoints_missing",
  /** 结构检查点不足两点：**单点不能宣称收敛** */
  "structural_checkpoints_insufficient",
  /** 末端没有连续两次相同的机制指纹：结构尚未稳定 */
  "structural_fingerprint_not_stable",
  /** 声明线超过沙盒单次步数上限，无法整段重放 */
  "line_exceeds_sandbox_max_steps",
  /** 声明动作身份无法翻译成 `ActionSpecV1` */
  "claim_action_unconvertible",
  /** 沙盒不接受这次请求（形状 / 牌表 / 手牌） */
  "sandbox_request_invalid",
  /** 引擎不可用或执行期失败 */
  "sandbox_error",
  /** 这条来源的载荷读不出结构 */
  "source_payload_unreadable",
] as const
export type V3ClaimUnavailableReason = (typeof V3_CLAIM_UNAVAILABLE_REASONS)[number]

// ── 输入类型 ──────────────────────────────────────────────────────────────

export interface V3ClaimAuditSourceInput {
  kind: "route_compare" | "counterfactual_diagnosis"
  /** 面向人的来源标识（如 `run-07/turn-2`）；同时作为 claim id 前缀 */
  ref: string
  /** 可选：产物内的 JSON 路径（`$.mainAxis.r1Dice` 一类），只作定位用 */
  path?: string
  payload: unknown
}

export interface V3ClaimAuditInput {
  schema: typeof V3_CLAIM_AUDIT_SCHEMA
  deckCode: string
  gameVersion: string
  ownHand: number[]
  ownDice: number[]
  draft: unknown
  rounds?: 1 | 2
  arm?: V3ClaimAuditArm
  sources: V3ClaimAuditSourceInput[]
  toolLog?: unknown
  note?: string
}

const INPUT_KEYS = new Set([
  "schema",
  "deckCode",
  "gameVersion",
  "ownHand",
  "ownDice",
  "draft",
  "rounds",
  "arm",
  "sources",
  "toolLog",
  "note",
])

const SOURCE_KEYS = new Set(["kind", "ref", "path", "payload"])

// ── 报告类型 ──────────────────────────────────────────────────────────────

/** 报告里的一条声明审计结果 */
export interface V3ClaimAudit {
  /** 稳定 id：`<ref>#<axis>#<kind>:<key>` */
  id: string
  claimKind: V3ClaimKind
  /** 来源三件套：哪份产物、什么种类、产物内路径 */
  source: { ref: string; kind: V3ClaimAuditSourceInput["kind"]; path: string }
  /** 声明侧：机器字段值（可缺）+ 原文（散文 / 标签原样保留） */
  claimed: {
    value: number | null
    label?: string
    raw?: unknown
  }
  /** 引擎侧读数（不可检时 `null`） */
  actual: {
    value: number | null
    unit: "dice" | "energy" | "step" | "defId"
    /** 读数来自哪一拍 / 哪个字段 */
    evidence: string
  } | null
  verdict: V3ClaimVerdict
  errorType: V3ClaimErrorType | null
  unavailableReason: V3ClaimUnavailableReason | null
  /** 声明如何绑定到执行步：位置绑定 / 声明即定位 / 静态判据 */
  binding: "positional" | "declared" | "static"
  /** 差异量（`actual - claimed`）；只在两侧都有数值时给 */
  delta: number | null
  /** 附加说明（如 `code=unaffordable`、`tuning 目标不可精确表达`） */
  note?: string
}

/** 一类声明的分子分母 */
export interface V3ClaimDenominator {
  /** 可判定的声明数（match + mismatch） */
  verified: number
  match: number
  mismatch: number
  unavailable: number
  /** 全部声明数（分母） */
  total: number
  /** 可判定率（`verified / total`；`total = 0` ⇒ null，不是 0） */
  verifiableRate: number | null
  /** 命中率（`match / verified`；`verified = 0` ⇒ null，不是 0） */
  matchRate: number | null
}

export interface V3AxisAudit {
  axisId: string
  role: "main" | "branch"
  keyCard: number | null
  /** 分支关键牌是否在显式手牌里（诊断注记，不参与判定） */
  keyCardInExplicitHand: boolean | null
  /** 声明首发（显式字段或按首步推导；未声明 ⇒ null） */
  declaredOpener: number | null
  /** 沙盒实际是否以声明首发开局：true/false；无法确认 ⇒ null */
  openerApplied: boolean | null
  /** 是否把声明首发钉进了 draft 副本 */
  openerPinnedDraft: boolean
  declaredSteps: number
  replay: V3ReplayTrace
  claims: V3ClaimAudit[]
  denominators: Record<string, V3ClaimDenominator>
}

export interface V3ReplayTrace {
  attempted: boolean
  tool: V3RuleSandboxTool | null
  /** 是否实际跑通（请求被拒 / 引擎异常 ⇒ false） */
  ran: boolean
  ok: boolean | null
  /** 声明步（不含开局 `chooseActive` 那一步）里真正被判定的数量 */
  executedSteps: number | null
  requestedSteps: number | null
  /** 首个断裂；下标已换算回**声明线**下标（不含开局偏移） */
  firstFailure: { stepIndex: number; code: string | null } | null
  ended: string | null
  /** 草稿影子臂是否启用（内核 `planArm`） */
  planArm: boolean | null
  thenMissKeys: string[]
  checkpointFailKeys: string[]
  /** `dry_run_opening` 的开局选人步（`steps[0]`）：首发确认的权威读数 */
  opener: { stepIndex: number; chosen: number | null } | null
  /** 声明线下标 → `steps` 下标的偏移（有开局选人步 ⇒ 1） */
  declaredOffset: number
  /** 该轴声明线里的 switchActive 步数（诊断用） */
  declaredSwitches: number
  /** 本次重放实际暴露的权威读数（缺项 ⇒ 对应声明记 unavailable） */
  capabilities: V3SandboxReadCapabilities
  error: { code: string | null; message: string; issues: string[] } | null
}

export interface V3SourceAudit {
  ref: string
  kind: V3ClaimAuditSourceInput["kind"]
  path: string
  read: { ok: boolean; issues: string[] }
  axes: V3AxisAudit[]
  claims: V3ClaimAudit[]
  denominators: Record<string, V3ClaimDenominator>
}

/** 一条"修复"配对证据：同一场景、同一拍，先失败后通过 */
export interface V3RepairEvidence {
  scenario: string
  stepIndex: number
  /** 失败那次调用的 seq */
  failedSeq: number
  /** 之后通过那次调用的 seq */
  passedSeq: number
}

/** 结构收敛读数（与合法性代理严格分开） */
export interface V3StructuralConvergence {
  available: boolean
  unavailableReason: string | null
  /** 末端稳定段的机制指纹 */
  fingerprint: string | null
  /** 稳定段起点的检查点 seq */
  startSeq: number | null
  /** 末端连续同指纹的检查点数（≥2 才算稳定） */
  runLength: number | null
  /** 传入的检查点总数 */
  observations: number | null
  window: {
    fromSeq: number | null
    toSeq: number | null
    gamesFrom: number | null
    gamesTo: number | null
    tokensFrom: number | null
    tokensTo: number | null
    gamesDelta: number | null
    tokensDelta: number | null
  } | null
  /** 口径标注：这是**观察窗内**读数，不是强度结论 */
  scope: "observation-window-only-not-strength"
}

function unavailableStructural(reason: string): V3StructuralConvergence {
  return {
    available: false,
    unavailableReason: reason,
    fingerprint: null,
    startSeq: null,
    runLength: null,
    observations: null,
    window: null,
    scope: "observation-window-only-not-strength",
  }
}

/**
 * 结构收敛：读调用方传入的**已冻结**检查点序列
 * （`[{ seq?, games?, tokens?, fingerprint }]`，累计训练局数 / 累计 token / 结构机制指纹）。
 *
 * 判据只有一条：**末端连续 ≥2 个相同指纹**，取该稳定段的起点 seq 与观测跨度。
 * - 没有序列 ⇒ `structural_checkpoints_missing`；
 * - 只有一个点 ⇒ `structural_checkpoints_insufficient`（**单点不能宣称收敛**）；
 * - 末端指纹不稳 ⇒ `structural_fingerprint_not_stable`；
 * - 单次 `draftDigest` 相同**不构成**结构收敛证据（本函数根本不读 draft 摘要）。
 */
export function structuralConvergenceOf(raw: unknown): V3StructuralConvergence {
  if (!Array.isArray(raw) || raw.length === 0) return unavailableStructural("structural_checkpoints_missing")
  type Point = { seq: number, games: number | null, tokens: number | null, fingerprint: string }
  const points: Point[] = []
  for (const [index, entry] of raw.entries()) {
    if (!isPlainObject(entry)) continue
    const fingerprint = typeof entry.fingerprint === "string" && entry.fingerprint.trim().length > 0
      ? entry.fingerprint.trim()
      : null
    if (fingerprint === null) continue
    const seq = isPositiveInt(entry.seq) ? entry.seq : index + 1
    const games = typeof entry.games === "number" && Number.isFinite(entry.games) ? entry.games : null
    const tokens = typeof entry.tokens === "number" && Number.isFinite(entry.tokens) ? entry.tokens : null
    points.push({ seq, games, tokens, fingerprint })
  }
  if (points.length < 2) return unavailableStructural("structural_checkpoints_insufficient")
  let run = 1
  for (let index = points.length - 1; index > 0; index -= 1) {
    if (points[index]!.fingerprint === points[index - 1]!.fingerprint) run += 1
    else break
  }
  if (run < 2) return unavailableStructural("structural_fingerprint_not_stable")
  const start = points[points.length - run]!
  const last = points[points.length - 1]!
  return {
    available: true,
    unavailableReason: null,
    fingerprint: last.fingerprint,
    startSeq: start.seq,
    runLength: run,
    observations: points.length,
    window: {
      fromSeq: start.seq,
      toSeq: last.seq,
      gamesFrom: start.games,
      gamesTo: last.games,
      tokensFrom: start.tokens,
      tokensTo: last.tokens,
      gamesDelta: start.games !== null && last.games !== null ? last.games - start.games : null,
      tokensDelta: start.tokens !== null && last.tokens !== null ? last.tokens - start.tokens : null,
    },
    scope: "observation-window-only-not-strength",
  }
}

/** Tool 臂：调用 / 修复 / 收敛（**只从日志读**） */
export interface V3ToolArmAudit {
  /** 本次归因的臂（日志分属不同臂时由调用方选择） */
  arm: V3ClaimAuditArm | null
  log: { present: boolean; schema: string | null; issues: string[] }
  calls: {
    available: boolean
    unavailableReason: string | null
    total: number | null
    accepted: number | null
    rejected: number | null
    byTool: Record<string, number> | null
  }
  repairs: {
    /** 「同场景第 i 步失败 → 之后重放该步通过」的配对证据是否存在 */
    available: boolean
    unavailableReason: string | null
    /** 暴露：一次调用里出现首挫（**只是暴露，不是修复**） */
    callsWithBreak: number | null
    /** 旁档里的序列断裂条数（拒绝 / 预算 / 重复请求等，非步级断裂） */
    sequenceBreaks: number | null
    breaksByCode: Record<string, number> | null
    /** 真正被修复的（场景, 步）数；无配对证据 ⇒ null（不是 0） */
    repaired: number | null
    /** 配对明细：哪一步在第几次调用失败、又在第几次调用通过 */
    repairedSteps: V3RepairEvidence[] | null
    /** 有 (场景, 步) 失败但日志里再也找不到该步通过 ⇒ 未修复；无证据 ⇒ null */
    unfixed: number | null
  }
  /**
   * **合法性代理**（legality proxy）——**不是**结构收敛。
   *
   * 它只回答"沙盒有没有出现过一次受理且无断裂的调用"，用来证明这条线在语法/规则层面能走通；
   * 结构是否收敛由下面的 `structural` 独立判，二者不得互相顶替。
   */
  legalityProxy: {
    available: boolean
    unavailableReason: string | null
    /** 第一次"受理且无断裂"的调用序号（1 基；没有 ⇒ null） */
    firstCleanCallSeq: number | null
    /** 是否出现过这样的调用（合法≠收敛；这里恒不是结构结论） */
    cleanSeen: boolean | null
    /** 从第一次调用到那次"受理且无断裂"之间实际执行的调用数 */
    callsToFirstClean: number | null
    /** 出现过的草稿摘要数（> 1 ⇒ 调用间工作稿确实被改过；**不能**据此宣称结构收敛） */
    distinctDraftDigests: number | null
  }
  /**
   * **结构收敛**：只读调用方传入的、**已冻结**的结构检查点序列
   * （`{ seq?, games?, tokens?, fingerprint }`，累计训练局数 / 累计 token / 结构机制指纹）。
   *
   * 判据 = 末端连续 ≥2 个相同指纹的起点与观测跨度；单点、指纹不稳、或没有序列一律 null。
   * 审计方**不导入** WP3 训练代码，也**不**从单次 draft 哈希推断收敛。
   */
  structural: V3StructuralConvergence
}

export interface V3ClaimAuditReport {
  schema: typeof V3_CLAIM_AUDIT_REPORT_SCHEMA
  channel: typeof V3_CLAIM_AUDIT_CHANNEL
  /** 恒 false：审计是旁路读数，不是训练信号 */
  feedsTraining: false
  feedback: { modelVisible: false; policy: string; notes: string[] }
  config: {
    deckCode: string
    gameVersion: string
    deckCharacters: number[]
    deckCards: number
    arm: V3ClaimAuditArm | null
    rounds: 1 | 2
    ownHand: number[]
    ownDice: number[]
    ownDiceFaces: number
    draftDigest: string | null
    note: string | null
  }
  sources: V3SourceAudit[]
  tool: V3ToolArmAudit
  totals: {
    overall: V3ClaimDenominator
    byKind: Record<string, V3ClaimDenominator>
    errorTypes: Record<string, number>
    unavailableReasons: Record<string, number>
  }
  replay: {
    sandboxRuns: number
    engineErrors: number
    errors: Array<{ ref: string; code: string | null; message: string }>
    elapsedMs: number | null
  }
  /** 本次审计里沙盒实际暴露过哪些权威读数（缺项 ⇒ 对应声明只能记 unavailable） */
  capabilities: V3SandboxReadCapabilities
  /** 载荷读不出结构的来源（不计入声明分母，单独列出） */
  unreadableSources: Array<{ ref: string; kind: string; issues: string[] }>
}

// ── 错误 ──────────────────────────────────────────────────────────────────

/** 输入 / 用法错误（CLI 转成非 0 退出码） */
export class V3ClaimAuditError extends Error {
  readonly issues: readonly string[]

  constructor(message: string, issues: readonly string[] = [], options: { cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = "V3ClaimAuditError"
    this.issues = issues
  }
}

// ── 小工具 ────────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

/** 稳定摘要（键排序；只用于 provenance，不做安全判定） */
export function digestOfValue(value: unknown): string | null {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical)
    if (isPlainObject(input)) {
      return Object.fromEntries(Object.keys(input).sort().map((key) => [key, canonical(input[key])]))
    }
    return input
  }
  try {
    return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex")
  } catch {
    return null
  }
}

function emptyDenominator(): V3ClaimDenominator {
  return { verified: 0, match: 0, mismatch: 0, unavailable: 0, total: 0, verifiableRate: null, matchRate: null }
}

function addToDenominator(target: V3ClaimDenominator, claim: V3ClaimAudit): void {
  target.total += 1
  if (claim.verdict === "match") target.match += 1
  else if (claim.verdict === "mismatch") target.mismatch += 1
  else target.unavailable += 1
  target.verified = target.match + target.mismatch
}

/** 收尾：算比率（分母为 0 时给 null，**不是** 0） */
function finalizeDenominator(target: V3ClaimDenominator): V3ClaimDenominator {
  return {
    ...target,
    verified: target.match + target.mismatch,
    verifiableRate: target.total === 0 ? null : (target.match + target.mismatch) / target.total,
    matchRate: target.match + target.mismatch === 0 ? null : target.match / (target.match + target.mismatch),
  }
}

function denominatorsOf(claims: readonly V3ClaimAudit[]): Record<string, V3ClaimDenominator> {
  const out: Record<string, V3ClaimDenominator> = {}
  for (const claim of claims) {
    out[claim.claimKind] ??= emptyDenominator()
    addToDenominator(out[claim.claimKind]!, claim)
  }
  for (const key of Object.keys(out)) out[key] = finalizeDenominator(out[key]!)
  return out
}

// ── 输入校验（闭集键 + 类型 + 显式合法性） ────────────────────────────────

/**
 * 校验输入 JSON，返回问题清单（空 = 通过）。
 *
 * 顺序：先点名未知键（请求面是闭集），再查必填与类型，最后查数值域。
 * 牌表与手牌的**语义**合法性由 `decodeV3SandboxDeck` / `v3RuleSandboxHandIssues` 判，
 * 不在这里重复实现。
 */
export function v3ClaimAuditInputIssues(raw: unknown): string[] {
  const issues: string[] = []
  if (!isPlainObject(raw)) return ["输入必须是 JSON 对象（schema / deckCode / gameVersion / ownHand / ownDice / draft / sources）"]
  for (const key of Object.keys(raw)) {
    if (!INPUT_KEYS.has(key)) issues.push(`未知键 ${JSON.stringify(key)}（只接受 ${[...INPUT_KEYS].join(" / ")}）`)
  }
  if (raw.schema !== V3_CLAIM_AUDIT_SCHEMA) {
    issues.push(`schema 必须是 ${JSON.stringify(V3_CLAIM_AUDIT_SCHEMA)}（实为 ${JSON.stringify(raw.schema ?? null)}）`)
  }
  for (const key of ["deckCode", "gameVersion"] as const) {
    if (typeof raw[key] !== "string" || (raw[key] as string).trim().length === 0) {
      issues.push(`${key} 必须是非空字符串`)
    }
  }
  for (const key of ["ownHand", "ownDice"] as const) {
    const value = raw[key]
    if (!Array.isArray(value)) {
      issues.push(`${key} 必须是数字数组（显式自定，不支持缺省）`)
      continue
    }
    const max = key === "ownHand" ? V3_RULE_SANDBOX_MAX_HAND : V3_RULE_SANDBOX_MAX_DICE
    if (value.length > max) issues.push(`${key} 最多 ${max} 项（实为 ${value.length}）`)
    if (value.length === 0) issues.push(`${key} 不能为空（显式自定起始面）`)
    for (const [index, item] of value.entries()) {
      if (!isPositiveInt(item)) issues.push(`${key}[${index}] 必须是正整数（实为 ${JSON.stringify(item)}）`)
    }
  }
  if (!Object.hasOwn(raw, "draft")) issues.push("draft 必须显式给出（当前草稿树；不可装载时沙盒降级为只验线）")
  if (raw.rounds !== undefined) {
    const rounds = raw.rounds
    if (rounds !== 1 && rounds !== 2) {
      issues.push(`rounds 只能是 1 或 ${V3_RULE_SANDBOX_MAX_ROUNDS}（实为 ${JSON.stringify(rounds)}）`)
    }
  }
  if (raw.arm !== undefined && !(V3_CLAIM_AUDIT_ARMS as readonly unknown[]).includes(raw.arm)) {
    issues.push(`arm 必须是 ${V3_CLAIM_AUDIT_ARMS.join(" / ")} 之一（实为 ${JSON.stringify(raw.arm)}）`)
  }
  if (!Array.isArray(raw.sources)) {
    issues.push("sources 必须是数组（每项 = 一份记录的模型产物）")
  } else {
    if (raw.sources.length === 0) issues.push("sources 不能为空（没有产物就没有声明）")
    const seenRefs = new Set<string>()
    for (const [index, item] of raw.sources.entries()) {
      const at = `sources[${index}]`
      if (!isPlainObject(item)) {
        issues.push(`${at} 必须是对象`)
        continue
      }
      for (const key of Object.keys(item)) {
        if (!SOURCE_KEYS.has(key)) issues.push(`${at} 有未知键 ${JSON.stringify(key)}（只接受 ${[...SOURCE_KEYS].join(" / ")}）`)
      }
      if (item.kind !== "route_compare" && item.kind !== "counterfactual_diagnosis") {
        issues.push(`${at}.kind 必须是 route_compare / counterfactual_diagnosis（实为 ${JSON.stringify(item.kind ?? null)}）`)
      }
      if (typeof item.ref !== "string" || item.ref.trim().length === 0) {
        issues.push(`${at}.ref 必须是非空字符串（来源标识，进 claim id）`)
      } else if (seenRefs.has(item.ref)) {
        issues.push(`${at}.ref 重复（${JSON.stringify(item.ref)}）：claim id 必须唯一`)
      } else {
        seenRefs.add(item.ref)
      }
      if (item.path !== undefined && typeof item.path !== "string") issues.push(`${at}.path 必须是字符串`)
      if (!Object.hasOwn(item, "payload")) issues.push(`${at}.payload 必须给出（记录下来的模型产物）`)
    }
  }
  if (raw.toolLog !== undefined && !isPlainObject(raw.toolLog) && !Array.isArray(raw.toolLog)) {
    issues.push("toolLog 必须是对象（v3-sandbox-correction/1 旁档）或数组（records）")
  }
  if (raw.note !== undefined && typeof raw.note !== "string") issues.push("note 必须是字符串")
  return issues
}

function parseInput(raw: unknown): V3ClaimAuditInput {
  const issues = v3ClaimAuditInputIssues(raw)
  if (issues.length > 0) {
    throw new V3ClaimAuditError(`审计输入不合法（${issues.length} 项）`, issues)
  }
  return raw as V3ClaimAuditInput
}

// ── 声明侧读取 ────────────────────────────────────────────────────────────

/** 一条声明动作的身份（`route_compare` 的 `RouteActionIdentity` 同形） */
interface DeclaredAction {
  kind: string
  defId: number | null
  /** `useSkill` 的技能归属角色（route_compare 记录里的 `skillOwnerDefId`） */
  skillOwnerDefId: number | null
}

const DECLARED_ACTION_KINDS = new Set(["switchActive", "useSkill", "playCard", "elementalTuning", "declareEnd"])

/**
 * 把声明动作翻译成 `ActionSpecV1`。
 *
 * `elementalTuning` 的"弃哪张"只能弱表达（`ActionSpecV1` 的 `discard` 是偏好/禁止集合），
 * 因此该步标 `loose`：只验"这一拍能调和"，不验弃的是不是声明的那张。
 */
function toActionSpec(action: DeclaredAction): { spec: ActionSpecV1 | null; loose: boolean; issue: string | null } {
  if (!DECLARED_ACTION_KINDS.has(action.kind)) {
    return { spec: null, loose: false, issue: `未知动作种类 ${JSON.stringify(action.kind)}` }
  }
  switch (action.kind) {
    case "declareEnd":
      return { spec: { action_case: "declareEnd" }, loose: false, issue: null }
    case "switchActive": {
      if (action.defId === null) return { spec: null, loose: false, issue: "switchActive 缺目标角色 defId" }
      return { spec: { action_case: "switchActive", target: action.defId }, loose: false, issue: null }
    }
    case "useSkill": {
      if (action.defId === null) return { spec: null, loose: false, issue: "useSkill 缺 skill defId" }
      return { spec: { action_case: "useSkill", skill_def_id: action.defId }, loose: false, issue: null }
    }
    case "playCard": {
      if (action.defId === null) return { spec: null, loose: false, issue: "playCard 缺 card defId" }
      return { spec: { action_case: "playCard", card_def_id: action.defId }, loose: false, issue: null }
    }
    default:
      return { spec: { action_case: "elementalTuning" }, loose: true, issue: null }
  }
}

/** 宽松读一条声明动作：接受 `{kind, defId}` 与 `{action_case, …}` 两种形态 */
function readDeclaredAction(raw: unknown): DeclaredAction | null {
  if (!isPlainObject(raw)) return null
  const ownerOf = (record: Record<string, unknown>): number | null => {
    const value = record.skillOwnerDefId ?? record.skill_owner_def_id
    return isPositiveInt(value) ? value : null
  }
  if (typeof raw.kind === "string") {
    const defId = isPositiveInt(raw.defId) ? raw.defId : null
    return { kind: raw.kind, defId, skillOwnerDefId: ownerOf(raw) }
  }
  if (typeof raw.action_case === "string") {
    const defId = isPositiveInt(raw.skill_def_id)
      ? raw.skill_def_id
      : isPositiveInt(raw.card_def_id)
        ? raw.card_def_id
        : isPositiveInt(raw.target)
          ? raw.target
          : null
    return { kind: raw.action_case, defId, skillOwnerDefId: ownerOf(raw) }
  }
  return null
}

function readDeclaredLine(raw: unknown): { actions: DeclaredAction[]; issues: string[] } {
  if (raw === undefined) return { actions: [], issues: [] }
  if (!Array.isArray(raw)) return { actions: [], issues: ["动作序列必须是数组"] }
  const actions: DeclaredAction[] = []
  const issues: string[] = []
  for (const [index, item] of raw.entries()) {
    const action = readDeclaredAction(item)
    if (action === null) issues.push(`actions[${index}] 读不出动作身份（需要 {kind, defId} 或 ActionSpecV1）`)
    else actions.push(action)
  }
  return { actions, issues }
}

interface DeclaredLedger {
  start: number | null
  totalSpent: number | null
  end: number | null
  shared: Array<{ on: string | null; dice: number | null }>
  branch: Array<{ on: string | null; dice: number | null }>
  issues: string[]
}

function readDeclaredLedger(raw: unknown): DeclaredLedger {
  const issues: string[] = []
  const ledger: DeclaredLedger = { start: null, totalSpent: null, end: null, shared: [], branch: [], issues }
  if (raw === undefined) {
    issues.push("r1Dice 缺失")
    return ledger
  }
  if (!isPlainObject(raw)) {
    issues.push("r1Dice 必须是对象")
    return ledger
  }
  ledger.start = isNonNegativeInt(raw.start) ? raw.start : null
  ledger.totalSpent = isNonNegativeInt(raw.totalSpent) ? raw.totalSpent : null
  ledger.end = isNonNegativeInt(raw.end) ? raw.end : null
  if (ledger.start === null) issues.push("r1Dice.start 缺失或不是非负整数")
  if (ledger.totalSpent === null) issues.push("r1Dice.totalSpent 缺失或不是非负整数")
  if (ledger.end === null) issues.push("r1Dice.end 缺失或不是非负整数")
  for (const key of ["shared", "branch"] as const) {
    const list = raw[key]
    if (list === undefined) {
      issues.push(`r1Dice.${key} 缺失`)
      continue
    }
    if (!Array.isArray(list)) {
      issues.push(`r1Dice.${key} 必须是数组`)
      continue
    }
    for (const [index, entry] of list.entries()) {
      if (!isPlainObject(entry)) {
        issues.push(`r1Dice.${key}[${index}] 必须是对象`)
        continue
      }
      ledger[key].push({
        on: typeof entry.on === "string" ? entry.on : null,
        dice: isNonNegativeInt(entry.dice) ? entry.dice : null,
      })
    }
  }
  return ledger
}

interface DeclaredEnergy {
  characterDefId: number
  energy: number | null
  index: number
}

function readDeclaredEnergy(raw: unknown): { items: DeclaredEnergy[]; issues: string[] } {
  const issues: string[] = []
  if (raw === undefined) return { items: [], issues }
  if (!Array.isArray(raw)) return { items: [], issues: ["r1EndEnergy 必须是数组"] }
  const items: DeclaredEnergy[] = []
  for (const [index, entry] of raw.entries()) {
    if (!isPlainObject(entry)) {
      issues.push(`r1EndEnergy[${index}] 必须是对象`)
      continue
    }
    if (!isPositiveInt(entry.characterDefId)) {
      issues.push(`r1EndEnergy[${index}].characterDefId 必须是正整数`)
      continue
    }
    if (!isNonNegativeInt(entry.energy)) {
      issues.push(`r1EndEnergy[${index}].energy 必须是非负整数`)
      continue
    }
    items.push({ characterDefId: entry.characterDefId, energy: entry.energy, index })
  }
  return { items, issues }
}

/** 从 `route_compare` 来源里取出 submission（容忍三种落盘外壳） */
function unwrapRouteSubmission(payload: unknown): { submission: Record<string, unknown> | null; issues: string[] } {
  if (!isPlainObject(payload)) return { submission: null, issues: ["payload 必须是对象"] }
  const looksLikeSubmission = (value: unknown): value is Record<string, unknown> =>
    isPlainObject(value)
    && (Array.isArray(value.sharedPrefix) || isPlainObject(value.mainAxis) || Array.isArray(value.branches))
  if (looksLikeSubmission(payload)) return { submission: payload, issues: [] }
  for (const key of ["payload", "args", "submission"] as const) {
    if (looksLikeSubmission(payload[key])) return { submission: payload[key], issues: [] }
  }
  return {
    submission: null,
    issues: ["payload 里没有 {sharedPrefix, mainAxis, branches}（也不是 {payload|args|submission: …} 外壳）"],
  }
}

// ── 读数能力（口径：费用只认 paidDice，边界只认 R1 末读数）──────────────

/** 本次重放实际暴露了哪些权威读数 */
export interface V3SandboxReadCapabilities {
  /** 逐拍实付骰面（`step.paidDice`）⇒ 费用可判 */
  usedDice: boolean
  /** R1 末骰面（`result.r1EndDice`）⇒ 末余额可判 */
  r1EndDice: boolean
  /** R1 末按角色能量（`result.r1EndEnergy`）⇒ 充能可判 */
  r1EndEnergy: boolean
}

function firstFiniteNumber(record: unknown, keys: readonly string[]): number | null {
  if (!isPlainObject(record)) return null
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return null
}

/**
 * 每拍**实付骰数**（费用口径）。
 *
 * 沙盒的权威读数是 `step.paidDice: readonly number[]`：元素是真正付出去的骰面，**长度即颗数**。
 * 它**不是** `before.dice − after.dice`（打牌返骰、调和补骰都会把净差压小）。兼容旧的
 * 数值形态（`paidDice: number` / `usedDice: number`）。拿不到 ⇒ null（调用方记 `unavailable`）。
 */
export function usedDiceOf(step: unknown): number | null {
  if (!isPlainObject(step)) return null
  const paid = step.paidDice
  if (Array.isArray(paid)) return paid.length
  const numeric = firstFiniteNumber(step, ["paidDice", "usedDice", "used_dice", "paid_dice"])
  return numeric === null || numeric < 0 ? null : numeric
}

/** R1 末骰余额（`result.r1EndDice` 的颗数）；未走到边界 ⇒ null */
export function r1EndDiceOf(result: unknown): number | null {
  if (!isPlainObject(result)) return null
  const faces = result.r1EndDice
  if (Array.isArray(faces)) return faces.length
  return firstFiniteNumber(result, ["r1_end_dice", "endDice", "end_dice"])
}

/**
 * R1 末按角色能量（`result.r1EndEnergy`）：`[{ characterDefId, energy }]`；
 * 也接受 `{ "<defId>": energy }` 映射。未走到边界 ⇒ null。
 */
export function r1EndEnergyOf(result: unknown): Map<number, number> | null {
  if (!isPlainObject(result)) return null
  const raw = result.r1EndEnergy ?? result.r1_end_energy ?? result.endEnergy ?? result.end_energy
  if (Array.isArray(raw)) {
    const map = new Map<number, number>()
    for (const entry of raw) {
      const defId = firstFiniteNumber(entry, ["characterDefId", "character_def_id", "characterId", "defId", "def_id"])
      const energy = firstFiniteNumber(entry, ["energy", "value"])
      if (defId !== null && energy !== null) map.set(defId, energy)
    }
    return map.size === 0 ? null : map
  }
  if (isPlainObject(raw)) {
    const map = new Map<number, number>()
    for (const [key, value] of Object.entries(raw)) {
      const defId = Number(key)
      if (Number.isInteger(defId) && typeof value === "number") map.set(defId, value)
    }
    return map.size === 0 ? null : map
  }
  return null
}

/** 本次重放的读数能力（`result === null` ⇒ 三项都 false） */
export function v3SandboxCapabilitiesOf(result: V3RuleSandboxResult | null, offset = 0): V3SandboxReadCapabilities {
  if (result === null) return { usedDice: false, r1EndDice: false, r1EndEnergy: false }
  return {
    // 只看**声明步**：开局选人步的 `paidDice` 恒为空数组，算进来会把"没有 paydice 读数"误判成有
    usedDice: result.steps
      .slice(offset)
      .some((step) => Array.isArray((step as unknown as { paidDice?: unknown }).paidDice)),
    r1EndDice: r1EndDiceOf(result) !== null,
    r1EndEnergy: r1EndEnergyOf(result) !== null,
  }
}

/** 开局选人步（`steps[0]`，`action = chooseActive:<defId>`）；不是开局工具 ⇒ null */
function openerStepOf(result: V3RuleSandboxResult): { stepIndex: number; chosen: number | null } | null {
  const step0 = result.steps[0] as unknown as { action?: unknown, after?: { activeDefId?: unknown } } | undefined
  if (step0 === undefined || typeof step0.action !== "string" || !step0.action.startsWith("chooseActive")) return null
  const active = step0.after?.activeDefId
  return { stepIndex: 0, chosen: isPositiveInt(active) ? active : null }
}

// ── 重放 ──────────────────────────────────────────────────────────────────

interface AxisDecl {
  axisId: string
  role: "main" | "branch"
  keyCard: number | null
  /** 声明里的显式首发字段（`firstCharacterDefId` / `firstCharacter`；没有 ⇒ null） */
  declaredOpenerField: number | null
  actions: DeclaredAction[]
  ledger: DeclaredLedger
  energy: DeclaredEnergy[]
  issues: string[]
}

function readAxis(raw: unknown, where: string, role: "main" | "branch"): AxisDecl | null {
  if (!isPlainObject(raw)) return null
  const issues: string[] = []
  const axisId = typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id : where
  const keyCard = role === "branch" && isPositiveInt(raw.keyCard) ? raw.keyCard : null
  const openerField = isPositiveInt(raw.firstCharacterDefId)
    ? raw.firstCharacterDefId
    : isPositiveInt(raw.firstCharacter)
      ? raw.firstCharacter
      : null
  const line = readDeclaredLine(raw.actions)
  issues.push(...line.issues.map((issue) => `${where}.${issue}`))
  const ledger = readDeclaredLedger(raw.r1Dice)
  issues.push(...ledger.issues.map((issue) => `${where}.${issue}`))
  const energy = readDeclaredEnergy(raw.r1EndEnergy)
  issues.push(...energy.issues.map((issue) => `${where}.${issue}`))
  return { axisId, role, keyCard, declaredOpenerField: openerField, actions: line.actions, ledger, energy: energy.items, issues }
}

function sandboxErrorOf(error: unknown): { code: string | null; message: string; issues: string[] } {
  if (error instanceof V3RuleSandboxError) {
    return { code: error.code, message: error.message, issues: [...error.issues] }
  }
  return { code: null, message: error instanceof Error ? error.message : String(error), issues: [] }
}

interface ReplayContext {
  runSandbox: V3RuleSandboxRunner
  deckCode: string
  /** 牌表角色顺序：沙盒 line pass 的 `chooseActive` 取候选首位，因此首位即初始出战角色 */
  deckCharacters: readonly number[]
  gameVersion: string
  draft: unknown
  ownHand: number[]
  ownDice: number[]
  rounds: 1 | 2
  arm: V3ClaimAuditArm | null
}

async function replayLine(
  ctx: ReplayContext,
  ref: string,
  axis: AxisDecl,
  line: DeclaredAction[],
  draft: unknown,
): Promise<{ trace: V3ReplayTrace; result: V3RuleSandboxResult | null; looseSteps: number[] }> {
  const trace: V3ReplayTrace = {
    attempted: false,
    tool: null,
    ran: false,
    ok: null,
    executedSteps: null,
    requestedSteps: null,
    firstFailure: null,
    ended: null,
    planArm: null,
    thenMissKeys: [],
    checkpointFailKeys: [],
    opener: null,
    declaredOffset: 0,
    declaredSwitches: line.filter((action) => action.kind === "switchActive").length,
    capabilities: { usedDice: false, r1EndDice: false, r1EndEnergy: false },
    error: null,
  }
  const looseSteps: number[] = []
  if (line.length === 0) {
    trace.error = { code: null, message: "声明线为空", issues: [] }
    return { trace, result: null, looseSteps }
  }
  if (line.length > V3_RULE_SANDBOX_MAX_STEPS) {
    trace.error = {
      code: null,
      message: `声明线 ${line.length} 步，超过沙盒单次上限 ${V3_RULE_SANDBOX_MAX_STEPS}`,
      issues: [],
    }
    return { trace, result: null, looseSteps }
  }
  const specs: ActionSpecV1[] = []
  for (const [index, action] of line.entries()) {
    const converted = toActionSpec(action)
    if (converted.spec === null) {
      trace.error = { code: null, message: `第 ${index} 步转换失败：${converted.issue ?? "未知原因"}`, issues: [] }
      return { trace, result: null, looseSteps }
    }
    if (converted.loose) looseSteps.push(index)
    specs.push(converted.spec)
  }
  const request: V3RuleSandboxRequest = {
    tool: "dry_run_opening",
    opening: specs,
    ownHand: ctx.ownHand,
    ownDice: ctx.ownDice,
    rounds: ctx.rounds,
    reason: `offline claim audit: ${ref}#${axis.axisId}`,
  }
  const requestIssues = ((): string[] => {
    try {
      parseV3RuleSandboxRequest(request)
      return []
    } catch (error) {
      return error instanceof V3RuleSandboxError ? [...error.issues] : [error instanceof Error ? error.message : String(error)]
    }
  })()
  if (requestIssues.length > 0) {
    trace.error = { code: "invalid-request", message: "沙盒请求被前置校验拒绝", issues: requestIssues }
    return { trace, result: null, looseSteps }
  }
  trace.attempted = true
  trace.tool = "dry_run_opening"
  trace.requestedSteps = specs.length
  try {
    const result = await ctx.runSandbox({ deckCode: ctx.deckCode, gameVersion: ctx.gameVersion, draft, request })
    trace.ran = true
    trace.ok = result.ok
    trace.ended = result.ended
    trace.planArm = result.planArm
    trace.thenMissKeys = [...result.thenMissKeys]
    trace.checkpointFailKeys = [...result.checkpointFailKeys]
    trace.opener = openerStepOf(result)
    trace.declaredOffset = trace.opener === null ? 0 : 1
    trace.executedSteps = Math.max(0, result.steps.length - trace.declaredOffset)
    const absolute = result.failure?.stepIndex
    trace.firstFailure = absolute === undefined
      ? null
      : { stepIndex: Math.max(0, absolute - trace.declaredOffset), code: result.failure?.code ?? null }
    if (result.ended === "unsupported" || result.failure?.code === "unsupported_position") {
      trace.error = { code: "unsupported_position", message: "开局触发与假设状态不一致，不能核验该轴", issues: [...(result.unavailable ?? [])] }
      return { trace, result: null, looseSteps }
    }
    trace.capabilities = v3SandboxCapabilitiesOf(result, trace.declaredOffset)
    return { trace, result, looseSteps }
  } catch (error) {
    trace.error = sandboxErrorOf(error)
    return { trace, result: null, looseSteps }
  }
}

// ── 声明首发的控制与确认 ──────────────────────────────────────────────────

/**
 * 声明首发：显式字段（`firstCharacterDefId` / `firstCharacter`）优先；
 * 否则与 `route_compare` 的 `deriveRouteV3Opener` 同口径，只看**首步**：
 * `switchActive` 的换入目标，或 `useSkill` 的归属角色。其余形态 ⇒ null（不猜牌组顺序）。
 */
export function declaredOpenerOf(
  axis: { declaredOpenerField: number | null, actions: readonly DeclaredActionLike[] },
  shared: readonly DeclaredActionLike[],
): number | null {
  if (axis.declaredOpenerField !== null) return axis.declaredOpenerField
  const first = [...shared, ...axis.actions][0]
  if (first === undefined) return null
  if (first.kind === "switchActive") return first.defId
  if (first.kind === "useSkill") return first.skillOwnerDefId ?? null
  return null
}

/** 供导出函数使用的结构化最小形态 */
export interface DeclaredActionLike {
  kind: string
  defId: number | null
  skillOwnerDefId?: number | null
}

/**
 * 把声明首发钉进 **draft 副本** 的 `opening.chooseActive` 首位（不改调用方对象）。
 *
 * 副本走 JSON 深拷贝：沙盒只看得到这份副本，原草稿不被触碰。draft 不是可装载的树
 * （没有 `opening` 对象）⇒ 返回 `pinned: false`，调用方据此把该轴记 `opener_unconfirmed`。
 */
export function withDeclaredOpener(draft: unknown, opener: number): { draft: unknown, pinned: boolean } {
  if (!isPlainObject(draft) || !isPlainObject(draft.opening)) return { draft, pinned: false }
  const clone = JSON.parse(JSON.stringify(draft)) as Record<string, unknown>
  const opening = clone.opening as Record<string, unknown>
  const existing = Array.isArray(opening.chooseActive) ? opening.chooseActive : []
  const rest = existing.filter((entry) => !(isPlainObject(entry) && entry.characterDefId === opener))
  opening.chooseActive = [
    { characterDefId: opener, reason: "offline-claim-audit: declared opener" },
    ...rest,
  ]
  return { draft: clone, pinned: true }
}

/**
 * 确认沙盒是否真的以声明首发开局。
 *
 * 1. 沙盒若暴露首发字段（`openerCharacterDefId` / `activeCharacterDefId` / `firstCharacterDefId`）
 *    ⇒ 直接比对；
 * 2. 否则看首步：`useSkill` 通过 ⇒ 该技能归属角色当时在场（技能只能由归属角色施放）；
 *    `switchActive` 通过 ⇒ 声明首发（= 换入目标）确实被换上；
 * 3. 首步未通过或首步形态不可判定 ⇒ `null`（无法确认，**不等于**证明写错）。
 */
export function confirmOpener(
  result: V3RuleSandboxResult,
  opener: number,
  line: readonly DeclaredActionLike[],
): boolean | null {
  // ① 权威读数：开局选人步的 `after.activeDefId`（生产 chooseActive 路径选出来的人）
  const openerStep = openerStepOf(result)
  if (openerStep !== null) return openerStep.chosen === opener
  // ② 沙盒若直接暴露首发字段
  const exposed = firstFiniteNumber(result, [
    "openerCharacterDefId",
    "opener_character_def_id",
    "activeCharacterDefId",
    "active_character_def_id",
    "firstCharacterDefId",
    "first_character_def_id",
  ])
  if (exposed !== null) return exposed === opener
  // ③ 退路：首步 `useSkill` 通过 ⇒ 该技能归属角色当时在场；`switchActive` 通过 ⇒ 换上成功
  const step0 = result.steps[0]
  const declared0 = line[0]
  if (step0 === undefined || declared0 === undefined || !step0.ok) return null
  if (declared0.kind === "useSkill") {
    if (declared0.skillOwnerDefId === null || declared0.skillOwnerDefId === undefined) return null
    return declared0.skillOwnerDefId === opener
  }
  if (declared0.kind === "switchActive") return declared0.defId === opener
  return null
}

// ── 对账 ──────────────────────────────────────────────────────────────────

function claimIdOf(ref: string, axisId: string, kind: V3ClaimKind, key: string): string {
  return `${ref}#${axisId}#${kind}:${key}`
}

function expressNumberClaim(input: {
  id: string
  kind: V3ClaimKind
  source: V3ClaimAudit["source"]
  claimedValue: number | null
  label?: string
  claimedRaw?: unknown
  actualValue: number | null
  unit: "dice" | "energy" | "step" | "defId"
  evidence: string
  errorType: V3ClaimErrorType
  /** 两侧都有值时算 delta */
  note?: string
}): V3ClaimAudit {
  const { claimedValue, actualValue } = input
  if (claimedValue === null) {
    return {
      id: input.id,
      claimKind: input.kind,
      source: input.source,
      claimed: { value: null, ...(input.label !== undefined ? { label: input.label } : {}), ...(input.claimedRaw !== undefined ? { raw: input.claimedRaw } : {}) },
      actual: { value: actualValue, unit: input.unit, evidence: input.evidence },
      verdict: "unavailable",
      errorType: null,
      unavailableReason: "claim_absent",
      binding: "declared",
      delta: null,
      ...(input.note !== undefined ? { note: input.note } : {}),
    }
  }
  const match = actualValue !== null && actualValue === claimedValue
  return {
    id: input.id,
    claimKind: input.kind,
    source: input.source,
    claimed: { value: claimedValue, ...(input.label !== undefined ? { label: input.label } : {}), ...(input.claimedRaw !== undefined ? { raw: input.claimedRaw } : {}) },
    actual: { value: actualValue, unit: input.unit, evidence: input.evidence },
    verdict: match ? "match" : "mismatch",
    errorType: match ? null : input.errorType,
    unavailableReason: null,
    binding: "declared",
    delta: actualValue === null ? null : actualValue - claimedValue,
    ...(input.note !== undefined ? { note: input.note } : {}),
  }
}

function unavailableClaim(input: {
  id: string
  kind: V3ClaimKind
  source: V3ClaimAudit["source"]
  claimedValue?: number | null
  label?: string
  claimedRaw?: unknown
  reason: V3ClaimUnavailableReason
  binding: V3ClaimAudit["binding"]
  note?: string
}): V3ClaimAudit {
  return {
    id: input.id,
    claimKind: input.kind,
    source: input.source,
    claimed: {
      value: input.claimedValue ?? null,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.claimedRaw !== undefined ? { raw: input.claimedRaw } : {}),
    },
    actual: null,
    verdict: "unavailable",
    errorType: null,
    unavailableReason: input.reason,
    binding: input.binding,
    delta: null,
    ...(input.note !== undefined ? { note: input.note } : {}),
  }
}

/** 一次重放失败时，把该轴的全部声明一次性标成不可检 */
function unavailableAxisClaims(
  ref: string,
  axis: AxisDecl,
  source: V3ClaimAudit["source"],
  reason: V3ClaimUnavailableReason,
  note: string,
): V3ClaimAudit[] {
  const claims: V3ClaimAudit[] = []
  const lineLength = axis.actions.length
  for (let index = 0; index < lineLength; index += 1) {
    claims.push(unavailableClaim({
      id: claimIdOf(ref, axis.axisId, "order_step", String(index)),
      kind: "order_step",
      source,
      claimedValue: index,
      label: `${axis.actions[index]!.kind}:${axis.actions[index]!.defId ?? ""}`,
      reason,
      binding: "declared",
      note,
    }))
  }
  for (const key of ["start", "totalSpent", "end"] as const) {
    const kind: V3ClaimKind = key === "start"
      ? "dice_balance_start"
      : key === "totalSpent" ? "cost_total" : "dice_balance_end"
    claims.push(unavailableClaim({
      id: claimIdOf(ref, axis.axisId, kind, key),
      kind,
      source,
      claimedValue: axis.ledger[key],
      reason,
      binding: "declared",
      note,
    }))
  }
  for (const key of ["shared", "branch"] as const) {
    for (const [index, entry] of axis.ledger[key].entries()) {
      claims.push(unavailableClaim({
        id: claimIdOf(ref, axis.axisId, "cost_step", `${key}[${index}]`),
        kind: "cost_step",
        source,
        claimedValue: entry.dice,
        ...(entry.on !== null ? { label: entry.on } : {}),
        reason,
        binding: "positional",
        note,
      }))
    }
  }
  for (const item of axis.energy) {
    claims.push(unavailableClaim({
      id: claimIdOf(ref, axis.axisId, "energy_end", String(item.characterDefId)),
      kind: "energy_end",
      source,
      claimedValue: item.energy,
      reason,
      binding: "declared",
      note,
    }))
  }
  return claims
}

/**
 * 把一条轴的重放读数与声明逐条对账。
 *
 * 顺序判据的口径：`order_step` 的"通过"只说明**声明的动作规格在该拍可执行**（沙盒按规格匹配
 * 候选并执行）；它不证明引擎挑中的实体动作与声明逐字段相同（`ActionSpecV1` 本身是规格而非
 * 实体身份）。因此报告里把它记作"声明序列可执行性"。
 */
function auditAxisClaims(input: {
  ref: string
  axis: AxisDecl
  sharedPrefixLength: number
  declaredLine: DeclaredAction[]
  result: V3RuleSandboxResult
  source: V3ClaimAudit["source"]
  declaredSwitches: number
  /** `elementalTuning` 等"只能弱表达"的步：判定仍做，但注记口径 */
  looseSteps: readonly number[]
  /** 声明线下标 → `steps` 下标（`dry_run_opening` 有开局选人步 ⇒ 1） */
  offset: number
}): V3ClaimAudit[] {
  const { ref, axis, declaredLine, result, source, offset } = input
  const claims: V3ClaimAudit[] = []
  const steps = result.steps
  const stepAt = (index: number): V3RuleSandboxStepResult | undefined => steps[offset + index]
  const executedIndexes = declaredLine
    .map((_, index) => index)
    .filter((index) => stepAt(index)?.ok === true)
  const executedSteps = executedIndexes.map((index) => stepAt(index)!)
  const firstFailureIndex = result.failure?.stepIndex === undefined
    ? (declaredLine.findIndex((_, index) => stepAt(index) !== undefined && stepAt(index)!.ok === false))
    : Math.max(0, result.failure.stepIndex - offset)
  const failureIsBoundary = result.failure?.code === "round_limit" || result.failure?.code === "line_not_reached"

  // ① 顺序：逐步可执行性
  for (const [index, action] of declaredLine.entries()) {
    const step = stepAt(index)
    const label = `${action.kind}:${action.defId ?? ""}`
    const id = claimIdOf(ref, axis.axisId, "order_step", String(index))
    if (step === undefined) {
      claims.push(unavailableClaim({
        id,
        kind: "order_step",
        source,
        claimedValue: index,
        label,
        reason: "line_stopped_before_step",
        binding: "declared",
        note: failureIsBoundary && result.failure !== undefined
          ? `沙盒在更早处收束（${result.failure.code ?? "unclassified"}），本步未被判定`
          : "沙盒没有走到这一步",
      }))
      continue
    }
    if (!step.ok && (failureIsBoundary || firstFailureIndex >= 0 && index > firstFailureIndex)) {
      claims.push(unavailableClaim({
        id,
        kind: "order_step",
        source,
        claimedValue: index,
        label,
        reason: "line_stopped_before_step",
        binding: "declared",
        note: firstFailureIndex >= 0 && index > firstFailureIndex
          ? `第 ${firstFailureIndex} 步已断裂，本步未被执行`
          : `沙盒在更早处收束（${result.failure?.code ?? "unclassified"}）`,
      }))
      continue
    }
    if (step.ok) {
      claims.push({
        id,
        claimKind: "order_step",
        source,
        claimed: { value: index, label },
        actual: { value: index, unit: "step", evidence: `steps[${offset + index}].ok=true (${step.action})` },
        verdict: "match",
        errorType: null,
        unavailableReason: null,
        binding: "declared",
        delta: 0,
        ...(input.looseSteps.includes(index)
          ? { note: "该步规格是弱表达（调和弃牌目标不可精确指定）：只验该拍可执行" }
          : {}),
      })
    } else if (step.code === "engine_limit" || step.code === "round_limit" || step.code === "line_not_reached") {
      claims.push(unavailableClaim({
        id,
        kind: "order_step",
        source,
        claimedValue: index,
        label,
        reason: "line_stopped_before_step",
        binding: "declared",
        note: `该步未被真正判定（code=${step.code}）`,
      }))
    } else {
      claims.push({
        id,
        claimKind: "order_step",
        source,
        claimed: { value: index, label },
        actual: { value: null, unit: "step", evidence: `steps[${offset + index}].ok=false code=${step.code ?? "unclassified"}` },
        verdict: "mismatch",
        errorType: "claimed_step_rejected",
        unavailableReason: null,
        binding: "declared",
        delta: null,
        note: `code=${step.code ?? "unclassified"}${step.detail === undefined ? "" : `; ${step.detail}`}`,
      })
    }
  }

  // ② 起始骰余额：显式输入骰面是权威锚点（余额 ≠ 费用）
  const startBalance = Array.isArray(result.dice)
    ? result.dice.length
    : (steps[0]?.before?.dice?.length ?? null)
  claims.push(expressNumberClaim({
    id: claimIdOf(ref, axis.axisId, "dice_balance_start", "start"),
    kind: "dice_balance_start",
    source,
    claimedValue: axis.ledger.start,
    actualValue: startBalance,
    unit: "dice",
    evidence: `result.dice.length=${String(startBalance)}（显式 ownDice = 权威起始面）`,
    errorType: "dice_start_mismatch",
    note: "余额口径 = 起始骰数；费用另按每拍 paidDice 累计",
  }))

  // ③ R1 末余额：只认回合末边界读数
  const r1EndDice = r1EndDiceOf(result)
  if (axis.ledger.end === null) {
    claims.push(unavailableClaim({
      id: claimIdOf(ref, axis.axisId, "dice_balance_end", "end"),
      kind: "dice_balance_end",
      source,
      claimedValue: null,
      reason: "claim_absent",
      binding: "declared",
    }))
  } else if (r1EndDice === null) {
    claims.push(unavailableClaim({
      id: claimIdOf(ref, axis.axisId, "dice_balance_end", "end"),
      kind: "dice_balance_end",
      source,
      claimedValue: axis.ledger.end,
      reason: "r1_end_boundary_unavailable",
      binding: "declared",
      note: "沙盒没有走到 R1 末边界（r1EndDice 缺省）：最后一步的 after.dice 只是「该拍之后」",
    }))
  } else {
    claims.push(expressNumberClaim({
      id: claimIdOf(ref, axis.axisId, "dice_balance_end", "end"),
      kind: "dice_balance_end",
      source,
      claimedValue: axis.ledger.end,
      actualValue: r1EndDice,
      unit: "dice",
      evidence: `result.r1EndDice.length=${r1EndDice}`,
      errorType: "dice_end_mismatch",
      note: "余额口径 = R1 末（未弃骰）",
    }))
  }

  // ④ 总骰费：只认每拍实付（paidDice 的颗数）；调和按引擎语义记 0（转换而非净消耗）
  const costOf = (step: V3RuleSandboxStepResult): number | null => {
    if (step.action.startsWith("elementalTuning")) return 0
    return usedDiceOf(step)
  }
  const costs = executedSteps.map((step) => costOf(step))
  const costComplete = executedSteps.length > 0 && costs.every((value) => value !== null)
  const measuredCost = costComplete ? costs.reduce((sum, value) => sum + (value ?? 0), 0) : null
  const costEvidence = executedSteps
    .map((step) => `steps[${step.index}].paidDice=${String((step as unknown as { paidDice?: unknown[] }).paidDice?.length ?? "∅")}`)
    .join("; ")
  if (axis.ledger.totalSpent === null) {
    claims.push(unavailableClaim({
      id: claimIdOf(ref, axis.axisId, "cost_total", "totalSpent"),
      kind: "cost_total",
      source,
      claimedValue: null,
      reason: "claim_absent",
      binding: "declared",
    }))
  } else if (measuredCost === null) {
    claims.push(unavailableClaim({
      id: claimIdOf(ref, axis.axisId, "cost_total", "totalSpent"),
      kind: "cost_total",
      source,
      claimedValue: axis.ledger.totalSpent,
      reason: "used_dice_unavailable",
      binding: "declared",
      note: executedSteps.length === 0
        ? "没有已执行步：费用不可测"
        : `沙盒未暴露逐拍 paidDice（${costEvidence}）：不能用骰数净差代替实际费用`,
    }))
  } else {
    claims.push(expressNumberClaim({
      id: claimIdOf(ref, axis.axisId, "cost_total", "totalSpent"),
      kind: "cost_total",
      source,
      claimedValue: axis.ledger.totalSpent,
      actualValue: measuredCost,
      unit: "dice",
      evidence: `Σ paidDice = ${measuredCost}（${costEvidence}）`,
      errorType: "dice_total_mismatch",
      note: "费用口径 = 每拍实付颗数之和（即时返骰不影响；调和按 0 计）",
    }))
  }

  // ⑤ 单步骰费：账本条目 → 动作步（位置绑定）；同样只认 paidDice
  const sharedEntries = axis.ledger.shared
  const branchEntries = axis.ledger.branch
  const sharedAligned = input.sharedPrefixLength === sharedEntries.length
  const branchAligned = axis.actions.length === branchEntries.length
  const emitStepCost = (
    key: string,
    entry: { on: string | null; dice: number | null },
    stepIndex: number,
    reason: V3ClaimUnavailableReason | null,
    note: string,
  ): void => {
    const id = claimIdOf(ref, axis.axisId, "cost_step", key)
    const step = stepIndex < 0 ? undefined : stepAt(stepIndex)
    const label = entry.on === null ? {} : { label: entry.on }
    if (reason !== null) {
      claims.push(unavailableClaim({ id, kind: "cost_step", source, claimedValue: entry.dice, ...label, reason, binding: "positional", note }))
      return
    }
    if (step === undefined || !step.ok) {
      claims.push(unavailableClaim({
        id,
        kind: "cost_step",
        source,
        claimedValue: entry.dice,
        ...label,
        reason: "line_stopped_before_step",
        binding: "positional",
        note: `第 ${stepIndex} 步没有通过，该拍费用不可测`,
      }))
      return
    }
    const paid = costOf(step)
    if (paid === null) {
      claims.push(unavailableClaim({
        id,
        kind: "cost_step",
        source,
        claimedValue: entry.dice,
        ...label,
        reason: "used_dice_unavailable",
        binding: "positional",
        note: "沙盒未暴露该拍 paidDice：不用骰数净差代替",
      }))
      return
    }
    claims.push(expressNumberClaim({
      id,
      kind: "cost_step",
      source,
      claimedValue: entry.dice,
      ...label,
      actualValue: paid,
      unit: "dice",
      evidence: step.action.startsWith("elementalTuning")
        ? `steps[${offset + stepIndex}].paidDice（调和：转换 ${usedDiceOf(step) ?? 0} 枚，按 0 计）`
        : `steps[${offset + stepIndex}].paidDice.length=${paid}`,
      errorType: "dice_step_mismatch",
      note: "绑定=位置（账本条目与动作步一一对应；`on` 只是标签）",
    }))
  }
  if (sharedAligned) {
    for (const [index, entry] of sharedEntries.entries()) emitStepCost(`shared[${index}]`, entry, index, null, "")
  } else {
    for (const [index, entry] of sharedEntries.entries()) {
      emitStepCost(`shared[${index}]`, entry, -1, "ledger_entry_not_bound", `shared 有 ${sharedEntries.length} 条、共用前手 ${input.sharedPrefixLength} 步：位置绑定不成立`)
    }
  }
  if (branchAligned) {
    for (const [index, entry] of branchEntries.entries()) emitStepCost(`branch[${index}]`, entry, input.sharedPrefixLength + index, null, "")
  } else {
    for (const [index, entry] of branchEntries.entries()) {
      emitStepCost(`branch[${index}]`, entry, -1, "ledger_entry_not_bound", `branch 有 ${branchEntries.length} 条、本轴动作 ${axis.actions.length} 步：位置绑定不成立`)
    }
  }

  // ⑥ R1 末充能：只用回合末边界的按角色能量
  const r1EndEnergy = r1EndEnergyOf(result)
  for (const item of axis.energy) {
    const id = claimIdOf(ref, axis.axisId, "energy_end", String(item.characterDefId))
    const label = String(item.characterDefId)
    if (item.energy === null) {
      claims.push(unavailableClaim({
        id,
        kind: "energy_end",
        source,
        claimedValue: null,
        label,
        reason: "claim_absent",
        binding: "declared",
      }))
      continue
    }
    if (r1EndEnergy === null) {
      claims.push(unavailableClaim({
        id,
        kind: "energy_end",
        source,
        claimedValue: item.energy,
        label,
        reason: "r1_end_energy_unavailable",
        binding: "declared",
        note: "沙盒没有走到 R1 末边界（r1EndEnergy 缺省）：最后一步的 after.energy 只是「该拍之后」",
      }))
      continue
    }
    const actualEnergy = r1EndEnergy.get(item.characterDefId)
    if (actualEnergy === undefined) {
      claims.push(unavailableClaim({
        id,
        kind: "energy_end",
        source,
        claimedValue: item.energy,
        label,
        reason: "character_missing_in_r1_end_energy",
        binding: "declared",
        note: `R1 末能量读数里没有角色 ${item.characterDefId}（有 ${[...r1EndEnergy.keys()].join("/")}）`,
      }))
      continue
    }
    claims.push(expressNumberClaim({
      id,
      kind: "energy_end",
      source,
      claimedValue: item.energy,
      label,
      actualValue: actualEnergy,
      unit: "energy",
      evidence: `result.r1EndEnergy[${item.characterDefId}]=${actualEnergy}`,
      errorType: "energy_mismatch",
      note: "读数是 R1 末边界、按 defId 角色；不是最后一步的即时充能",
    }))
  }

  return claims
}

async function auditRouteCompareSource(ctx: ReplayContext, source: V3ClaimAuditSourceInput): Promise<V3SourceAudit> {
  const unwrapped = unwrapRouteSubmission(source.payload)
  if (unwrapped.submission === null) {
    return {
      ref: source.ref,
      kind: source.kind,
      path: source.path ?? "$",
      read: { ok: false, issues: unwrapped.issues },
      axes: [],
      claims: [],
      denominators: {},
    }
  }
  const submission = unwrapped.submission
  const shared = readDeclaredLine(submission.sharedPrefix)
  const issues = [...shared.issues.map((issue) => `sharedPrefix.${issue}`)]
  const mainRaw = submission.mainAxis
  const branchesRaw = Array.isArray(submission.branches) ? submission.branches : []
  const axesDecl: AxisDecl[] = []
  const main = readAxis(mainRaw, "mainAxis", "main")
  if (main === null) issues.push("mainAxis 缺失或不是对象")
  else axesDecl.push(main)
  for (const [index, branchRaw] of branchesRaw.entries()) {
    const branch = readAxis(branchRaw, `branches[${index}]`, "branch")
    if (branch === null) issues.push(`branches[${index}] 不是对象`)
    else axesDecl.push(branch)
  }
  const readOk = axesDecl.length > 0 && shared.issues.length === 0

  const axes: V3AxisAudit[] = []
  for (const axis of axesDecl) {
    const declaredLine = [...shared.actions, ...axis.actions]
    const sourcePath: V3ClaimAudit["source"] = {
      ref: source.ref,
      kind: source.kind,
      path: `${source.path ?? "$"}.${axis.role === "main" ? "mainAxis" : `branches[${axes.filter((item) => item.role === "branch").length}]`}`,
    }
    if (declaredLine.length === 0) {
      const claims = unavailableAxisClaims(source.ref, axis, sourcePath, "claim_absent", "声明线为空")
      axes.push({
        axisId: axis.axisId,
        role: axis.role,
        keyCard: axis.keyCard,
        keyCardInExplicitHand: null,
        declaredOpener: declaredOpenerOf(axis, shared.actions),
        openerApplied: null,
        openerPinnedDraft: false,
        declaredSteps: 0,
        replay: {
          attempted: false, tool: null, ran: false, ok: null, executedSteps: null, requestedSteps: 0,
          firstFailure: null, ended: null, planArm: null, thenMissKeys: [], checkpointFailKeys: [], opener: null, declaredOffset: 0,
          capabilities: { usedDice: false, r1EndDice: false, r1EndEnergy: false },
          declaredSwitches: 0, error: { code: null, message: "声明线为空", issues: [] },
        },
        claims,
        denominators: denominatorsOf(claims),
      })
      continue
    }
    if (declaredLine.length > V3_RULE_SANDBOX_MAX_STEPS) {
      const claims = unavailableAxisClaims(
        source.ref,
        axis,
        sourcePath,
        "line_exceeds_sandbox_max_steps",
        `声明线 ${declaredLine.length} 步 > 沙盒上限 ${V3_RULE_SANDBOX_MAX_STEPS}`,
      )
      axes.push({
        axisId: axis.axisId,
        role: axis.role,
        keyCard: axis.keyCard,
        keyCardInExplicitHand: axis.keyCard === null ? null : ctx.ownHand.includes(axis.keyCard),
        declaredOpener: declaredOpenerOf(axis, shared.actions),
        openerApplied: null,
        openerPinnedDraft: false,
        declaredSteps: declaredLine.length,
        replay: {
          attempted: false, tool: null, ran: false, ok: null, executedSteps: null, requestedSteps: declaredLine.length,
          firstFailure: null, ended: null, planArm: null, thenMissKeys: [], checkpointFailKeys: [], opener: null, declaredOffset: 0,
          capabilities: { usedDice: false, r1EndDice: false, r1EndEnergy: false },
          declaredSwitches: declaredLine.filter((action) => action.kind === "switchActive").length,
          error: { code: null, message: `声明线 ${declaredLine.length} 步超过单次上限 ${V3_RULE_SANDBOX_MAX_STEPS}`, issues: [] },
        },
        claims,
        denominators: denominatorsOf(claims),
      })
      continue
    }
    // 声明首发必须真的按它开局：把首发钉进 draft 副本，跑完再确认；确认不了就不归因。
    const declaredOpener = declaredOpenerOf(axis, shared.actions)
    const pinned = declaredOpener === null
      ? { draft: ctx.draft, pinned: false }
      : withDeclaredOpener(ctx.draft, declaredOpener)
    const replayed = await replayLine(ctx, source.ref, axis, declaredLine, pinned.draft)
    let openerApplied: boolean | null = null
    let claims: V3ClaimAudit[]
    if (replayed.result === null) {
      const reason: V3ClaimUnavailableReason = replayed.trace.error?.code === "invalid-request"
        ? "sandbox_request_invalid"
        : replayed.trace.error?.code !== null && replayed.trace.error?.code !== undefined
          ? "sandbox_error"
          : replayed.trace.error?.message.includes("超过沙盒单次上限") === true
            ? "line_exceeds_sandbox_max_steps"
            : replayed.trace.error?.message.includes("转换失败") === true
              ? "claim_action_unconvertible"
              : "sandbox_error"
      claims = unavailableAxisClaims(source.ref, axis, sourcePath, reason, replayed.trace.error?.message ?? "重放未产出读数")
    } else {
      openerApplied = declaredOpener === null ? null : confirmOpener(replayed.result, declaredOpener, declaredLine)
      if (declaredOpener !== null && openerApplied !== true) {
        const detail = replayed.result.failure === undefined
          ? "沙盒没有暴露实际首发、首步也未通过"
          : `首步未通过（code=${replayed.result.failure.code ?? "unclassified"}）且沙盒未暴露实际首发`
        claims = unavailableAxisClaims(
          source.ref,
          axis,
          sourcePath,
          "opener_unconfirmed",
          `${detail}：无法确认是否以声明的 ${declaredOpener} 开局；该轴不做归因（不把内核的首发限制记成模型失误）`,
        )
      } else {
        claims = auditAxisClaims({
          ref: source.ref,
          axis,
          sharedPrefixLength: shared.actions.length,
          declaredLine,
          result: replayed.result,
          source: sourcePath,
          declaredSwitches: replayed.trace.declaredSwitches,
          looseSteps: replayed.looseSteps,
          offset: replayed.trace.declaredOffset,
        })
      }
    }
    axes.push({
      axisId: axis.axisId,
      role: axis.role,
      keyCard: axis.keyCard,
      keyCardInExplicitHand: axis.keyCard === null ? null : ctx.ownHand.includes(axis.keyCard),
      declaredOpener,
      openerApplied,
      openerPinnedDraft: pinned.pinned,
      declaredSteps: declaredLine.length,
      replay: replayed.trace,
      claims,
      denominators: denominatorsOf(claims),
    })
  }
  const allClaims = axes.flatMap((axis) => axis.claims)
  return {
    ref: source.ref,
    kind: source.kind,
    path: source.path ?? "$",
    read: { ok: readOk, issues },
    axes,
    claims: allClaims,
    denominators: denominatorsOf(allClaims),
  }
}

interface DiagnosisItem {
  index: number
  axisKind: string | null
  candidateOpenerDefIds: number[] | null
  expectedOpeningLedger: string | null
  observedAction: string | null
  counterfactualAction: string | null
  line: { actions: DeclaredAction[]; issues: string[] } | null
}

function readDiagnosisItems(payload: unknown): { items: DiagnosisItem[]; issues: string[] } {
  const issues: string[] = []
  let list: unknown = null
  if (Array.isArray(payload)) list = payload
  else if (isPlainObject(payload) && Array.isArray(payload.counterfactualDiagnosis)) list = payload.counterfactualDiagnosis
  else if (isPlainObject(payload) && isPlainObject(payload.payload) && Array.isArray((payload.payload as Record<string, unknown>).counterfactualDiagnosis)) {
    list = (payload.payload as Record<string, unknown>).counterfactualDiagnosis
  } else {
    return { items: [], issues: ["payload 里没有 counterfactualDiagnosis 数组"] }
  }
  const items: DiagnosisItem[] = []
  for (const [index, raw] of (list as unknown[]).entries()) {
    if (!isPlainObject(raw)) {
      issues.push(`counterfactualDiagnosis[${index}] 不是对象`)
      continue
    }
    const candidate = raw.candidateOpenerDefIds
    const candidateOpenerDefIds = Array.isArray(candidate)
      ? candidate.filter((value): value is number => isPositiveInt(value))
      : null
    items.push({
      index,
      axisKind: typeof raw.axisKind === "string" ? raw.axisKind : null,
      candidateOpenerDefIds,
      expectedOpeningLedger: typeof raw.expectedOpeningLedger === "string" && raw.expectedOpeningLedger.trim().length > 0
        ? raw.expectedOpeningLedger
        : null,
      observedAction: typeof raw.observedAction === "string" ? raw.observedAction : null,
      counterfactualAction: typeof raw.counterfactualAction === "string" ? raw.counterfactualAction : null,
      line: Array.isArray(raw.line) || Array.isArray(raw.opening) ? readDeclaredLine(raw.line ?? raw.opening) : null,
    })
  }
  return { items, issues }
}

async function auditDiagnosisSource(ctx: ReplayContext, source: V3ClaimAuditSourceInput): Promise<V3SourceAudit> {
  const read = readDiagnosisItems(source.payload)
  if (read.items.length === 0 && read.issues.length > 0) {
    return {
      ref: source.ref,
      kind: source.kind,
      path: source.path ?? "$",
      read: { ok: false, issues: read.issues },
      axes: [],
      claims: [],
      denominators: {},
    }
  }
  const claims: V3ClaimAudit[] = []
  const axes: V3AxisAudit[] = []
  for (const item of read.items) {
    const sourcePath: V3ClaimAudit["source"] = {
      ref: source.ref,
      kind: source.kind,
      path: `${source.path ?? "$"}.counterfactualDiagnosis[${item.index}]`,
    }
    // ① 散文账：不可检（不解析自然语言，不把"没测"记成 0）
    claims.push(item.expectedOpeningLedger === null
      ? unavailableClaim({
        id: claimIdOf(source.ref, `diag${item.index}`, "diagnosis_ledger", "expectedOpeningLedger"),
        kind: "diagnosis_ledger",
        source: sourcePath,
        reason: "claim_absent",
        binding: "declared",
        note: "该条诊断没有 expectedOpeningLedger",
      })
      : unavailableClaim({
        id: claimIdOf(source.ref, `diag${item.index}`, "diagnosis_ledger", "expectedOpeningLedger"),
        kind: "diagnosis_ledger",
        source: sourcePath,
        claimedRaw: item.expectedOpeningLedger,
        reason: "natural_language_claim",
        binding: "declared",
        note: "expectedOpeningLedger 是自由文本：本模块不做自然语言数字推断，判定恒为 unavailable",
      }))
    // ② 首发合法性：静态判据（是否在本副牌角色里）
    if (item.candidateOpenerDefIds === null) {
      claims.push(unavailableClaim({
        id: claimIdOf(source.ref, `diag${item.index}`, "diagnosis_opener", "candidateOpenerDefIds"),
        kind: "diagnosis_opener",
        source: sourcePath,
        reason: "claim_absent",
        binding: "static",
        note: "该条诊断没有 candidateOpenerDefIds",
      }))
    } else {
      const deckCharacters = ctx.deckCode === "" ? [] : safeDeckCharacters(ctx.deckCode)
      const offenders = item.candidateOpenerDefIds.filter((defId) => !deckCharacters.includes(defId))
      const id = claimIdOf(source.ref, `diag${item.index}`, "diagnosis_opener", "candidateOpenerDefIds")
      if (item.candidateOpenerDefIds.length === 0) {
        claims.push(unavailableClaim({
          id,
          kind: "diagnosis_opener",
          source: sourcePath,
          claimedValue: 0,
          reason: "claim_absent",
          binding: "static",
          note: "candidateOpenerDefIds 为空数组",
        }))
      } else if (offenders.length > 0) {
        claims.push({
          id,
          claimKind: "diagnosis_opener",
          source: sourcePath,
          claimed: { value: item.candidateOpenerDefIds.length, raw: item.candidateOpenerDefIds },
          actual: { value: item.candidateOpenerDefIds.length - offenders.length, unit: "defId", evidence: `deck characters=${deckCharacters.join("/")}` },
          verdict: "mismatch",
          errorType: "opener_not_in_deck",
          unavailableReason: null,
          binding: "static",
          delta: -offenders.length,
          note: `不在己方牌表的 defId：${offenders.join("/")}`,
        })
      } else {
        claims.push({
          id,
          claimKind: "diagnosis_opener",
          source: sourcePath,
          claimed: { value: item.candidateOpenerDefIds.length, raw: item.candidateOpenerDefIds },
          actual: { value: item.candidateOpenerDefIds.length, unit: "defId", evidence: `deck characters=${deckCharacters.join("/")}` },
          verdict: "match",
          errorType: null,
          unavailableReason: null,
          binding: "static",
          delta: 0,
        })
      }
    }
    // ③ 可选的显式动作线：给了才重放（`line` / `opening` 字段）
    if (item.line !== null && item.line.actions.length > 0) {
      const pseudoAxis: AxisDecl = {
        axisId: `diag${item.index}`,
        role: "main",
        keyCard: null,
        declaredOpenerField: null,
        actions: item.line.actions,
        ledger: readDeclaredLedger(undefined),
        energy: [],
        issues: item.line.issues,
      }
      const replayed = await replayLine(ctx, source.ref, pseudoAxis, item.line.actions, ctx.draft)
      const axisClaims: V3ClaimAudit[] = []
      for (const [index, action] of item.line.actions.entries()) {
        const step = replayed.result?.steps[index]
        const id = claimIdOf(source.ref, `diag${item.index}`, "order_step", String(index))
        const label = `${action.kind}:${action.defId ?? ""}`
        if (replayed.result === null) {
          axisClaims.push(unavailableClaim({
            id,
            kind: "order_step",
            source: sourcePath,
            claimedValue: index,
            label,
            reason: replayed.trace.error?.code === "invalid-request" ? "sandbox_request_invalid" : "sandbox_error",
            binding: "declared",
            note: replayed.trace.error?.message,
          }))
          continue
        }
        if (step?.ok === true) {
          axisClaims.push({
            id,
            claimKind: "order_step",
            source: sourcePath,
            claimed: { value: index, label },
            actual: { value: index, unit: "step", evidence: `steps[${index}].ok=true (${step.action})` },
            verdict: "match",
            errorType: null,
            unavailableReason: null,
            binding: "declared",
            delta: 0,
          })
        } else if (step === undefined || step.code === "engine_limit" || (replayed.trace.firstFailure !== null && index > replayed.trace.firstFailure.stepIndex)) {
          axisClaims.push(unavailableClaim({
            id,
            kind: "order_step",
            source: sourcePath,
            claimedValue: index,
            label,
            reason: "line_stopped_before_step",
            binding: "declared",
          }))
        } else {
          axisClaims.push({
            id,
            claimKind: "order_step",
            source: sourcePath,
            claimed: { value: index, label },
            actual: { value: null, unit: "step", evidence: `steps[${index}].ok=false code=${step?.code ?? "unclassified"}` },
            verdict: "mismatch",
            errorType: "claimed_step_rejected",
            unavailableReason: null,
            binding: "declared",
            delta: null,
            note: `code=${step?.code ?? "unclassified"}`,
          })
        }
      }
      claims.push(...axisClaims)
      axes.push({
        axisId: `diag${item.index}`,
        role: "main",
        keyCard: null,
        keyCardInExplicitHand: null,
        declaredOpener: declaredOpenerOf({ declaredOpenerField: null, actions: item.line.actions }, []),
        openerApplied: null,
        openerPinnedDraft: false,
        declaredSteps: item.line.actions.length,
        replay: replayed.trace,
        claims: axisClaims,
        denominators: denominatorsOf(axisClaims),
      })
    }
  }
  return {
    ref: source.ref,
    kind: source.kind,
    path: source.path ?? "$",
    read: { ok: read.issues.length === 0, issues: read.issues },
    axes,
    claims,
    denominators: denominatorsOf(claims),
  }
}

function safeDeckCharacters(deckCode: string): number[] {
  try {
    return decodeV3SandboxDeck(deckCode).characters
  } catch {
    return []
  }
}

// ── Tool 臂日志审计 ───────────────────────────────────────────────────────

/**
 * 从逐次调用记录推导修复配对：同一 `scenario` 的第 i 步先失败、之后重放该步通过。
 *
 * 记录里没有 `scenario` 或没有 `steps[]`（步级结果）时返回 null——不给"看起来像修复"的
 * 推断。`unfixed` = 有该步失败但再也找不到该步通过的 (场景, 步) 数。
 */
/** 不是"真失败"的步级原因码：沙盒自己收束 / 开局不一致，不能算断点 */
const NON_FAILURE_STEP_CODES: ReadonlySet<string> = new Set([
  "engine_limit",
  "round_limit",
  "line_not_reached",
  "unsupported_position",
])

/**
 * 从逐次调用记录推导修复配对。
 *
 * 计入一次修复必须**同时**满足（缺一不记，也不退化成"暴露即修复"）：
 * 1. 失败那次与通过那次都是 `accepted === true`（被受理、真的跑了引擎）；
 * 2. 失败步的 `code` 不是 `engine_limit` / `round_limit` / `line_not_reached` /
 *    `unsupported_position`（这些是沙盒收束或开局不一致，不是声明里的断点）；
 * 3. 通过那次发生在**改稿之后**：两次调用的 `draftDigest` 都存在且**不同**
 *    （同稿重放通过说明不了"修过"，缺摘要则无证据）；
 * 4. 通过那次的 `seq` 严格大于失败那次。
 *
 * 记录里没有 `scenario` / `steps[]` / `draftDigest` ⇒ 返回 null（不猜）。
 * `unfixed` = 满足 1–2 但后面再也没有"改稿后同一步通过"的 (场景, 步) 数。
 */
export function repairPairsFromRecords(
  records: readonly Record<string, unknown>[],
): { repaired: V3RepairEvidence[], unfixed: number } | null {
  type Outcome = { seq: number, index: number, ok: boolean, digest: string | null, code: string | null }
  const byScenario = new Map<string, Outcome[]>()
  let sawScenario = false
  for (const record of records) {
    const scenario = typeof record.scenario === "string" ? record.scenario : null
    const stepsRaw = Array.isArray(record.steps) ? record.steps : null
    if (scenario === null || stepsRaw === null) continue
    if (record.accepted !== true) continue
    const seq = typeof record.seq === "number" ? record.seq : Number.NaN
    if (!Number.isFinite(seq)) continue
    const digest = typeof record.draftDigest === "string" && record.draftDigest.length > 0 ? record.draftDigest : null
    const outcome = byScenario.get(scenario) ?? []
    for (const raw of stepsRaw) {
      if (!isPlainObject(raw)) continue
      const index = typeof raw.index === "number" ? raw.index : null
      if (index === null) continue
      const code = typeof raw.code === "string" ? raw.code : null
      outcome.push({ seq, index, ok: raw.ok === true, digest, code })
    }
    byScenario.set(scenario, outcome)
    sawScenario = true
  }
  if (!sawScenario) return null
  const repaired: V3RepairEvidence[] = []
  let unfixed = 0
  for (const [scenario, outcome] of byScenario) {
    const indexes = [...new Set(outcome.map((item) => item.index))]
    for (const stepIndex of indexes) {
      const forStep = outcome
        .filter((item) => item.index === stepIndex)
        .sort((left, right) => left.seq - right.seq)
      const failures = forStep.filter((item) => !item.ok && (item.code === null || !NON_FAILURE_STEP_CODES.has(item.code)))
      if (failures.length === 0) continue
      const failure = failures[0]!
      // 改稿后才算：通过那次的摘要必须存在且与失败那次不同
      const passed = forStep.find((item) => item.ok
        && item.seq > failure.seq
        && item.digest !== null
        && failure.digest !== null
        && item.digest !== failure.digest)
      if (passed === undefined) {
        unfixed += 1
        continue
      }
      repaired.push({ scenario, stepIndex, failedSeq: failure.seq, passedSeq: passed.seq })
    }
  }
  return { repaired, unfixed }
}

/** 从旁档里读 Tool 臂三项读数；**只认日志**，缺项即 unavailable */
export function auditV3ToolArm(toolLog: unknown, arm: V3ClaimAuditArm | null): V3ToolArmAudit {
  const audit: V3ToolArmAudit = {
    arm,
    log: { present: toolLog !== undefined, schema: null, issues: [] },
    calls: { available: false, unavailableReason: "tool_log_missing", total: null, accepted: null, rejected: null, byTool: null },
    repairs: {
      available: false,
      unavailableReason: "tool_log_missing",
      callsWithBreak: null,
      sequenceBreaks: null,
      breaksByCode: null,
      repaired: null,
      repairedSteps: null,
      unfixed: null,
    },
    legalityProxy: {
      available: false,
      unavailableReason: "tool_log_missing",
      firstCleanCallSeq: null,
      cleanSeen: null,
      callsToFirstClean: null,
      distinctDraftDigests: null,
    },
    structural: unavailableStructural("tool_log_missing"),
  }
  if (toolLog === undefined) return audit
  const log = Array.isArray(toolLog)
    ? { schema: V3_CLAIM_AUDIT_TOOL_LOG_SCHEMA, records: toolLog }
    : toolLog
  if (!isPlainObject(log)) {
    audit.log.issues.push("toolLog 既不是对象也不是数组")
    return audit
  }
  const schema = typeof log.schema === "string" ? log.schema : null
  audit.log.schema = schema
  if (schema !== V3_CLAIM_AUDIT_TOOL_LOG_SCHEMA) {
    audit.log.issues.push(`toolLog.schema 必须是 ${V3_CLAIM_AUDIT_TOOL_LOG_SCHEMA}（实为 ${JSON.stringify(schema)}）`)
    for (const section of [audit.calls, audit.repairs, audit.legalityProxy]) section.unavailableReason = "tool_log_schema_mismatch"
    audit.structural = unavailableStructural("tool_log_schema_mismatch")
    return audit
  }
  const recordsRaw = Array.isArray(log.records) ? log.records : null
  if (recordsRaw === null) {
    audit.log.issues.push("toolLog.records 缺失（日志里没有逐次调用记录）")
    for (const section of [audit.calls, audit.repairs, audit.legalityProxy]) section.unavailableReason = "tool_log_records_missing"
    audit.structural = unavailableStructural("tool_log_records_missing")
    return audit
  }
  const records = recordsRaw.filter(isPlainObject)
  if (records.length !== recordsRaw.length) {
    audit.log.issues.push(`toolLog.records 有 ${recordsRaw.length - records.length} 项不是对象（已跳过）`)
  }
  // 调用：只数记录，不从"修复次数"反推调用次数
  const accepted = records.filter((record) => record.accepted === true).length
  const byTool: Record<string, number> = {}
  for (const record of records) {
    const tool = typeof record.tool === "string" ? record.tool : "unknown"
    byTool[tool] = (byTool[tool] ?? 0) + 1
  }
  audit.calls = {
    available: true,
    unavailableReason: null,
    total: records.length,
    accepted,
    rejected: records.length - accepted,
    byTool,
  }
  // 修复：**同场景第 i 步先失败、之后同一场景重放该步通过** 才算修复。
  // "调用里出现过首挫"只是暴露；没有配对证据就记 null（不是 0，也不是"已修"）。
  const callsWithBreak = records.filter((record) => typeof record.firstFailureIndex === "number").length
  const breaks = Array.isArray(log.breaks) ? log.breaks.filter(isPlainObject) : null
  const breaksByCode: Record<string, number> | null = breaks === null
    ? null
    : breaks.reduce<Record<string, number>>((acc, item) => {
      const code = typeof item.code === "string" ? item.code : "unknown"
      acc[code] = (acc[code] ?? 0) + 1
      return acc
    }, {})
  const explicitEvidence = Array.isArray(log.repairEvidence)
    ? log.repairEvidence
      .filter(isPlainObject)
      .map((item) => ({
        scenario: typeof item.scenario === "string" ? item.scenario : "",
        stepIndex: typeof item.stepIndex === "number" ? item.stepIndex : -1,
        failedSeq: typeof item.failedSeq === "number" ? item.failedSeq : -1,
        passedSeq: typeof item.passedSeq === "number" ? item.passedSeq : -1,
      }))
      .filter((item) => item.scenario.length > 0 && item.stepIndex >= 0 && item.passedSeq > item.failedSeq)
    : null
  const derived = explicitEvidence === null ? repairPairsFromRecords(records) : null
  const repairedSteps = explicitEvidence ?? derived?.repaired ?? null
  audit.repairs = {
    available: repairedSteps !== null,
    unavailableReason: repairedSteps === null ? "repair_evidence_missing" : null,
    callsWithBreak,
    sequenceBreaks: breaks === null ? null : breaks.length,
    breaksByCode,
    repaired: repairedSteps === null ? null : repairedSteps.length,
    repairedSteps,
    unfixed: derived === null ? null : derived.unfixed,
  }
  // 合法性代理（**不是**结构收敛）：第一次"受理且无断裂"的调用
  const digests = new Set<string>()
  for (const record of records) {
    if (typeof record.draftDigest === "string" && record.draftDigest.length > 0) digests.add(record.draftDigest)
  }
  const firstClean = records.find((record) => record.accepted === true && record.firstFailureIndex === null && record.code === null)
  const firstCleanSeq = firstClean !== undefined && typeof firstClean.seq === "number" ? firstClean.seq : null
  audit.legalityProxy = {
    available: true,
    unavailableReason: null,
    firstCleanCallSeq: firstCleanSeq,
    cleanSeen: firstCleanSeq !== null,
    callsToFirstClean: firstCleanSeq === null
      ? null
      : records.filter((record) => typeof record.seq === "number" && record.seq <= firstCleanSeq && record.accepted === true).length,
    distinctDraftDigests: digests.size,
  }
  // 结构收敛：只认调用方传入的冻结检查点序列（不读 draft 摘要，不导入训练代码）
  audit.structural = structuralConvergenceOf(log.structuralCheckpoints)
  return audit
}

// ── 入口 ──────────────────────────────────────────────────────────────────

export interface V3ClaimAuditDeps {
  /** 沙盒执行器（缺省 = 真引擎 `runV3RuleSandbox`）；测试注入假 runner */
  runSandbox?: V3RuleSandboxRunner
  now?: () => number
}

/**
 * 跑一次离线声明审计。
 *
 * 输入的语义合法性（牌表可解、手牌属于牌表）在这里一次判死：审计拿不到**合法**的起始面
 * 就没法做"可验"与"不可检"的区分，继续跑只会把输入错误伪装成模型失误。
 */
export async function auditV3Claims(rawInput: unknown, deps: V3ClaimAuditDeps = {}): Promise<V3ClaimAuditReport> {
  const started = (deps.now ?? ((): number => Date.now()))()
  const input = parseInput(rawInput)
  const deck = ((): { characters: number[]; cards: number[] } => {
    try {
      return decodeV3SandboxDeck(input.deckCode)
    } catch (error) {
      const info = sandboxErrorOf(error)
      throw new V3ClaimAuditError(
        `牌表分享码解不出：${info.message}`,
        info.issues.length > 0 ? info.issues : [info.message],
        { cause: error },
      )
    }
  })()
  const handIssues = v3RuleSandboxHandIssues(input.ownHand, deck)
  if (handIssues.length > 0) {
    throw new V3ClaimAuditError(`ownHand 不是合法己方手牌（${handIssues.length} 项）`, handIssues)
  }
  const rounds: 1 | 2 = input.rounds ?? 1
  const arm = input.arm ?? null
  const runSandbox: V3RuleSandboxRunner = deps.runSandbox ?? ((sandboxInput) => runV3RuleSandbox(sandboxInput))
  const ctx: ReplayContext = {
    runSandbox,
    deckCode: input.deckCode,
    deckCharacters: [...deck.characters],
    gameVersion: input.gameVersion,
    draft: input.draft,
    ownHand: [...input.ownHand],
    ownDice: [...input.ownDice],
    rounds,
    arm,
  }

  const sources: V3SourceAudit[] = []
  const errors: Array<{ ref: string; code: string | null; message: string }> = []
  let sandboxRuns = 0
  for (const source of input.sources) {
    const audited = source.kind === "route_compare"
      ? await auditRouteCompareSource(ctx, source)
      : await auditDiagnosisSource(ctx, source)
    sandboxRuns += audited.axes.filter((axis) => axis.replay.attempted).length
    for (const axis of audited.axes) {
      if (axis.replay.error !== null && axis.replay.error.code !== "invalid-request") {
        errors.push({ ref: `${source.ref}#${axis.axisId}`, code: axis.replay.error.code, message: axis.replay.error.message })
      }
    }
    sources.push(audited)
  }
  const allClaims = sources.flatMap((source) => source.claims)
  const overall = emptyDenominator()
  const byKind: Record<string, V3ClaimDenominator> = {}
  const errorTypes: Record<string, number> = {}
  const unavailableReasons: Record<string, number> = {}
  for (const claim of allClaims) {
    addToDenominator(overall, claim)
    byKind[claim.claimKind] ??= emptyDenominator()
    addToDenominator(byKind[claim.claimKind]!, claim)
    if (claim.errorType !== null) errorTypes[claim.errorType] = (errorTypes[claim.errorType] ?? 0) + 1
    if (claim.unavailableReason !== null) {
      unavailableReasons[claim.unavailableReason] = (unavailableReasons[claim.unavailableReason] ?? 0) + 1
    }
  }
  for (const key of Object.keys(byKind)) byKind[key] = finalizeDenominator(byKind[key]!)

  const finished = (deps.now ?? ((): number => Date.now()))()
  return {
    schema: V3_CLAIM_AUDIT_REPORT_SCHEMA,
    channel: V3_CLAIM_AUDIT_CHANNEL,
    feedsTraining: false,
    feedback: {
      modelVisible: false,
      policy: "audit-only",
      notes: [
        "本报告只用于离线事后归因；不写回训练产物、不进模型上下文。",
        "verdict=unavailable 表示没有可判定读数，不是 0，也不计入 match/mismatch。",
        "order_step 的 match 只说明声明的动作规格在该拍可执行，不证明引擎挑中了逐字段相同的实体动作。",
        "声明首发会被钉进 draft 副本的 opening.chooseActive 首位；沙盒无法按它开局且无法确认实际首发时，该轴记 opener_unconfirmed，不归因给模型。",
        "convergence 已拆分：legalityProxy 只说明「出现过受理且无断裂的调用」；structural 只读调用方传入的冻结检查点序列（末端连续 ≥2 同指纹），单点/指纹不稳一律 null，且只是观察窗内读数、不是强度结论。",
      ],
    },
    config: {
      deckCode: input.deckCode,
      gameVersion: input.gameVersion,
      deckCharacters: deck.characters,
      deckCards: deck.cards.length,
      arm,
      rounds,
      ownHand: [...input.ownHand],
      ownDice: [...input.ownDice],
      ownDiceFaces: input.ownDice.length,
      draftDigest: digestOfValue(input.draft),
      note: input.note ?? null,
    },
    sources,
    tool: auditV3ToolArm(input.toolLog, arm),
    totals: {
      overall: finalizeDenominator(overall),
      byKind,
      errorTypes,
      unavailableReasons,
    },
    replay: {
      sandboxRuns,
      engineErrors: errors.length,
      errors,
      elapsedMs: Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, finished - started) : null,
    },
    capabilities: {
      usedDice: sources.some((source) => source.axes.some((axis) => axis.replay.capabilities.usedDice)),
      r1EndDice: sources.some((source) => source.axes.some((axis) => axis.replay.capabilities.r1EndDice)),
      r1EndEnergy: sources.some((source) => source.axes.some((axis) => axis.replay.capabilities.r1EndEnergy)),
    },
    unreadableSources: sources
      .filter((source) => !source.read.ok)
      .map((source) => ({ ref: source.ref, kind: source.kind, issues: source.read.issues })),
  }
}

// ── Markdown 渲染（CLI 落盘用；纯函数） ────────────────────────────────────

function pct(rate: number | null): string {
  return rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`
}

/** 把报告渲染成便于人读的 Markdown（表格 + 未决项清单） */
export function renderV3ClaimAuditMarkdown(report: V3ClaimAuditReport): string {
  const lines: string[] = []
  lines.push("# V3 离线声明审计（`v3-claim-audit`）")
  lines.push("")
  lines.push(`- 通道：\`${report.channel}\`（不回注；\`feedsTraining: false\`）`)
  lines.push(`- 牌表：\`${report.config.deckCode.slice(0, 12)}…\`（角色 ${report.config.deckCharacters.join("/")}，${report.config.deckCards} 张牌）`)
  lines.push(`- 版本 / 回合上界：${report.config.gameVersion} / ${report.config.rounds}`)
  lines.push(`- 臂：${report.config.arm ?? "（未标注）"}；显式手牌 ${report.config.ownHand.length} 张、骰面 ${report.config.ownDiceFaces} 颗`)
  lines.push(`- 草稿摘要：${report.config.draftDigest === null ? "n/a" : report.config.draftDigest.slice(0, 16)}`)
  lines.push(`- 沙盒执行：${report.replay.sandboxRuns} 次；引擎错误 ${report.replay.engineErrors} 次`)
  const caps = report.capabilities
  lines.push(
    `- 读数能力：usedDice=${String(caps.usedDice)}（费用）、r1EndDice=${String(caps.r1EndDice)}（末余额）、`
      + `r1EndEnergy=${String(caps.r1EndEnergy)}（末充能）；缺项对应的声明记 unavailable`,
  )
  lines.push("")
  lines.push("## 总览（分子 / 分母 / 不可检）")
  lines.push("")
  lines.push("| 声明种类 | match | mismatch | unavailable | 分母 | 可判定率 | 命中率 |")
  lines.push("|---|---:|---:|---:|---:|---:|---:|")
  const orderedKinds = [...V3_CLAIM_KINDS].filter((kind) => report.totals.byKind[kind] !== undefined)
  for (const kind of orderedKinds) {
    const d = report.totals.byKind[kind]!
    lines.push(`| \`${kind}\` | ${d.match} | ${d.mismatch} | ${d.unavailable} | ${d.total} | ${pct(d.verifiableRate)} | ${pct(d.matchRate)} |`)
  }
  const overall = report.totals.overall
  lines.push(`| **合计** | **${overall.match}** | **${overall.mismatch}** | **${overall.unavailable}** | **${overall.total}** | ${pct(overall.verifiableRate)} | ${pct(overall.matchRate)} |`)
  lines.push("")
  const errorEntries = Object.entries(report.totals.errorTypes).sort((a, b) => b[1] - a[1])
  lines.push(`错误类型：${errorEntries.length === 0 ? "（无）" : errorEntries.map(([key, count]) => `\`${key}\`×${count}`).join("、")}`)
  const reasonEntries = Object.entries(report.totals.unavailableReasons).sort((a, b) => b[1] - a[1])
  lines.push(`不可检原因：${reasonEntries.length === 0 ? "（无）" : reasonEntries.map(([key, count]) => `\`${key}\`×${count}`).join("、")}`)
  lines.push("")
  lines.push("## 逐来源")
  for (const source of report.sources) {
    lines.push("")
    lines.push(`### \`${source.ref}\`（${source.kind}）`)
    if (!source.read.ok) {
      lines.push(`- 载荷读不出结构：${source.read.issues.join("；")}`)
      continue
    }
    if (source.read.issues.length > 0) lines.push(`- 读取注记：${source.read.issues.join("；")}`)
    for (const axis of source.axes) {
      lines.push("")
      lines.push(`- 轴 \`${axis.axisId}\`（${axis.role}${axis.keyCard === null ? "" : `，关键牌 ${axis.keyCard}`}）：声明 ${axis.declaredSteps} 步；`
        + `重放 ${axis.replay.ran ? `ok=${String(axis.replay.ok)}，执行 ${String(axis.replay.executedSteps)} 步，收束=${String(axis.replay.ended)}` : `未跑（${axis.replay.error?.message ?? "未知"}）`}`)
      lines.push(`  - 首发：声明 ${axis.declaredOpener === null ? "未声明" : String(axis.declaredOpener)}；`
        + `沙盒确认 ${axis.openerApplied === null ? "n/a" : String(axis.openerApplied)}；`
        + `已钉进 draft 副本 ${axis.openerPinnedDraft ? "是" : "否"}`)
      lines.push("")
      lines.push("  | claim | 声明 | 实际 | 判定 | 错误 / 原因 |")
      lines.push("  |---|---|---|---|---|")
      for (const claim of axis.claims) {
        const claimed = claim.claimed.value === null
          ? (claim.claimed.raw === undefined ? "∅" : "（文本）")
          : String(claim.claimed.value)
        const actual = claim.actual === null || claim.actual.value === null ? "∅" : String(claim.actual.value)
        const code = claim.note === undefined ? null : /code=([a-z_]+)/.exec(claim.note)?.[1] ?? null
        const why = claim.verdict === "match"
          ? "—"
          : `${claim.errorType ?? claim.unavailableReason ?? "—"}${code === null ? "" : `（code=${code}）`}`
        lines.push(`  | \`${claim.claimKind}\` ${claim.claimed.label ?? "—"} | ${claimed} | ${actual} | ${claim.verdict} | ${why} |`)
      }
    }
    if (source.axes.length === 0) {
      for (const claim of source.claims) {
        lines.push(`- \`${claim.claimKind}\`：${claim.verdict}${claim.errorType === null ? "" : `（${claim.errorType}）`}${claim.unavailableReason === null ? "" : `（${claim.unavailableReason}）`}`)
      }
    }
  }
  lines.push("")
  lines.push("## Tool 臂（调用 / 修复 / 合法性代理 / 结构收敛，只从日志读）")
  lines.push("")
  const tool = report.tool
  lines.push(`- 日志：${tool.log.present ? `present（schema=${String(tool.log.schema)}）` : "missing"}`)
  if (tool.log.issues.length > 0) lines.push(`- 日志问题：${tool.log.issues.join("；")}`)
  lines.push(`- 调用：${tool.calls.available ? `${String(tool.calls.total)} 次（受理 ${String(tool.calls.accepted)} / 拒绝 ${String(tool.calls.rejected)}；按工具 ${JSON.stringify(tool.calls.byTool)}）` : `unavailable（${String(tool.calls.unavailableReason)}）`}`)
  lines.push(`- 暴露：出现首挫的调用 ${tool.repairs.callsWithBreak === null ? "n/a" : String(tool.repairs.callsWithBreak)} 次；序列断裂 ${tool.repairs.sequenceBreaks === null ? "n/a" : String(tool.repairs.sequenceBreaks)} 条（${JSON.stringify(tool.repairs.breaksByCode)}）`)
  lines.push(`- 修复：${tool.repairs.available
    ? `已修 (场景,步) ${String(tool.repairs.repaired)} 个、未修 ${String(tool.repairs.unfixed)} 个；明细 ${(tool.repairs.repairedSteps ?? []).map((item) => `${item.scenario}#${item.stepIndex}(${item.failedSeq}→${item.passedSeq})`).join("、") || "（无）"}`
    : `unavailable（${String(tool.repairs.unavailableReason)}）：只记"暴露过断裂"，不把暴露当修复；要判修复需日志给出 records[].scenario + records[].steps[]，或 repairEvidence[]`}`)
  lines.push(`- 合法性代理（**不是**结构收敛）：${tool.legalityProxy.available
    ? `首次无断裂调用 seq=${String(tool.legalityProxy.firstCleanCallSeq)}；受理且无断裂=${String(tool.legalityProxy.cleanSeen)}；到该次调用为止受理 ${String(tool.legalityProxy.callsToFirstClean)} 次；草稿摘要 ${String(tool.legalityProxy.distinctDraftDigests)} 种`
    : `unavailable（${String(tool.legalityProxy.unavailableReason)}）`}`)
  const structural = tool.structural
  lines.push(`- 结构收敛（**观察窗内，非强度**）：${structural.available
    ? `机制指纹 ${String(structural.fingerprint)} 末端连续 ${String(structural.runLength)} 次，起点 seq=${String(structural.startSeq)}；`
      + `观测 ${String(structural.observations)} 点；跨度 seq ${String(structural.window?.fromSeq)}→${String(structural.window?.toSeq)}，`
      + `Δgames=${String(structural.window?.gamesDelta)}、Δtokens=${String(structural.window?.tokensDelta)}`
    : `unavailable（${String(structural.unavailableReason)}）：单点或指纹不稳不宣称收敛`}`)
  lines.push("")
  lines.push("## 不可检说明")
  lines.push("")
  lines.push("`unavailable` 是读数缺口，不是 0：它既不进 match，也不进 mismatch。逐条原因见上表末列；口径：")
  for (const note of report.feedback.notes) lines.push(`- ${note}`)
  return `${lines.join("\n").trim()}\n`
}

// ── 离线概率校准审计（v3-prob-tool 实验专用，零训练回灌、零卡组硬编码）──────────

export const V3_PROB_CALIBRATION_SCHEMA = "v3-prob-calibration-audit/1"

export type V3ProbGateClassification =
  | "true_zero_target"
  | "always_open"
  | "always_closed"
  | "selective"
  | "unavailable"

export interface V3ProbGateCalibration {
  ref: string
  field: string
  targetKind: "card" | "bucket"
  targetId: string
  op: ">=" | ">" | "<=" | "<" | "==" | "!="
  threshold: number
  trueZero: boolean | null
  scenarioValues: Array<{ label: string; value: number; passes: boolean }>
  classification: V3ProbGateClassification
}

export interface V3ConditionalOpenerCalibration {
  index: number
  characterDefId: number | null
  requiredDefIds: number[]
  pBeforeMulligan: number | null
  pAfterMulligan: number | null
  isAutoOpeningRedundant: boolean
  isRareJointGate: boolean
}

export interface V3ProbCalibrationInput {
  plan: unknown
  deckCode: string
  opponentDeckCode?: string | null
  gameVersion?: string
  sandboxRecords?: readonly unknown[]
}

export interface V3ProbCalibrationReport {
  schema: typeof V3_PROB_CALIBRATION_SCHEMA
  channel: typeof V3_CLAIM_AUDIT_CHANNEL
  feedsTraining: false
  oppGates: V3ProbGateCalibration[]
  conditionalOpeners: V3ConditionalOpenerCalibration[]
  summary: {
    oppGatesTotal: number
    oppGatesTrueZero: number
    oppGatesAlwaysOpen: number
    oppGatesAlwaysClosed: number
    oppGatesSelective: number
    oppGatesUnavailable: number
    oppGateSelectivityRate: number | null
    conditionalOpenersTotal: number
    rareConditionalOpeners: number
    redundantLegendOpeners: number
    calibrationIssuesTotal: number
  }
  probToolSummary: {
    probAttempted: number
    probAccepted: number
    probRejected: number
    byTool: Record<string, { attempted: number; accepted: number; rejected: number }>
  } | null
}

const PROB_OP_SET = new Set([">=", ">", "<=", "<", "==", "!="])
const PROB_BUCKET_SET = new Set(["heal", "diceFix", "swap", "burst"])

function evalNumOp(actual: number, op: V3ProbGateCalibration["op"], target: number): boolean {
  if (op === ">=") return actual >= target
  if (op === ">") return actual > target
  if (op === "<=") return actual <= target
  if (op === "<") return actual < target
  if (op === "==") return actual === target
  return actual !== target
}

function collectLeafPredicates(node: unknown, out: Array<{ field: string; op: string; value: unknown }>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectLeafPredicates(item, out)
    return
  }
  if (!node || typeof node !== "object") return
  const obj = node as Record<string, unknown>
  if (Array.isArray(obj.anyOf)) collectLeafPredicates(obj.anyOf, out)
  if (Array.isArray(obj.allOf)) collectLeafPredicates(obj.allOf, out)
  if (typeof obj.field === "string" && typeof obj.op === "string") {
    out.push({ field: obj.field, op: obj.op, value: obj.value })
  }
}

export function auditV3ProbCalibration(input: V3ProbCalibrationInput): V3ProbCalibrationReport {
  const planObj = input.plan && typeof input.plan === "object" ? (input.plan as Record<string, unknown>) : null
  const oppGatesRaw: Array<{
    ref: string
    field: string
    targetKind: "card" | "bucket"
    targetId: string
    op: V3ProbGateCalibration["op"]
    threshold: number
  }> = []

  const scanWhen = (ref: string, when: unknown) => {
    const leaves: Array<{ field: string; op: string; value: unknown }> = []
    collectLeafPredicates(when, leaves)
    for (const leaf of leaves) {
      if (!PROB_OP_SET.has(leaf.op) || typeof leaf.value !== "number" || !Number.isFinite(leaf.value)) continue
      const holdMatch = /^opp\.estimate\.holdP\.(\d+)$/.exec(leaf.field)
      if (holdMatch) {
        oppGatesRaw.push({
          ref,
          field: leaf.field,
          targetKind: "card",
          targetId: holdMatch[1]!,
          op: leaf.op as V3ProbGateCalibration["op"],
          threshold: leaf.value,
        })
        continue
      }
      const respMatch = /^opp\.estimate\.response\.([A-Za-z]+)$/.exec(leaf.field)
      if (respMatch && PROB_BUCKET_SET.has(respMatch[1]!)) {
        oppGatesRaw.push({
          ref,
          field: leaf.field,
          targetKind: "bucket",
          targetId: respMatch[1]!,
          op: leaf.op as V3ProbGateCalibration["op"],
          threshold: leaf.value,
        })
      }
    }
  }

  if (planObj) {
    if (Array.isArray(planObj.rules)) {
      planObj.rules.forEach((r, i) => scanWhen(`global[${i}]`, (r as Record<string, unknown> | null)?.when))
    }
    if (Array.isArray(planObj.phases)) {
      for (const ph of planObj.phases as Array<Record<string, unknown>>) {
        if (Array.isArray(ph.rules)) {
          ph.rules.forEach((r, i) => scanWhen(`phase:${String(ph.phaseId)}[${i}]`, (r as Record<string, unknown> | null)?.when))
        }
      }
    }
    if (Array.isArray(planObj.intents)) {
      for (const intent of planObj.intents as Array<Record<string, unknown>>) {
        const iid = String(intent.id ?? intent.intentId ?? "?")
        if (intent.entry_when !== undefined) scanWhen(`intent:${iid}:entry`, intent.entry_when)
        if (Array.isArray(intent.rules)) {
          intent.rules.forEach((r, i) => scanWhen(`intent:${iid}[${i}]`, (r as Record<string, unknown> | null)?.when))
        }
      }
    }
    const opening = planObj.opening as Record<string, unknown> | undefined
    if (Array.isArray(opening?.chooseActive)) {
      opening!.chooseActive.forEach((entry, i) => {
        scanWhen(`opening.chooseActive[${i}]`, (entry as Record<string, unknown> | null)?.when)
      })
    }
  }

  let oppDeckCards: ReadonlyMap<number, number> | null = null
  if (typeof input.opponentDeckCode === "string" && input.opponentDeckCode.trim().length > 0) {
    try {
      oppDeckCards = deckCountsFromCode(input.opponentDeckCode)
    } catch {
      oppDeckCards = null
    }
  }

  const oppTargetCache = new Map<string, { trueZero: boolean; scenarios: Array<{ label: string; runtimeFieldP: number }> }>()
  const uniqueTargets: Array<{ key: string; spec: { kind: "card"; defId: number } | { kind: "bucket"; bucket: V3ProbResponseBucket } }> = []
  const seenKeys = new Set<string>()
  for (const g of oppGatesRaw) {
    const key = `${g.targetKind}:${g.targetId}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    uniqueTargets.push({
      key,
      spec: g.targetKind === "card"
        ? { kind: "card", defId: Number(g.targetId) }
        : { kind: "bucket", bucket: g.targetId as V3ProbResponseBucket },
    })
  }
  if (oppDeckCards !== null) {
    for (let i = 0; i < uniqueTargets.length; i += 6) {
      const batch = uniqueTargets.slice(i, i + 6)
      const calc = calcOppHoldProb({ targets: batch.map((b) => b.spec) }, oppDeckCards)
      if (!calc.ok) continue
      for (const t of calc.targets) {
        oppTargetCache.set(`${t.kind}:${t.id}`, {
          trueZero: t.trueZero,
          scenarios: t.scenarios.map((s) => ({ label: s.label, runtimeFieldP: s.runtimeFieldP })),
        })
      }
    }
  }

  const oppGates: V3ProbGateCalibration[] = oppGatesRaw.map((g) => {
    const info = oppTargetCache.get(`${g.targetKind}:${g.targetId}`)
    if (!info) {
      return { ...g, trueZero: null, scenarioValues: [], classification: "unavailable" }
    }
    const scenarioValues = info.scenarios.map((s) => ({
      label: s.label,
      value: s.runtimeFieldP,
      passes: evalNumOp(s.runtimeFieldP, g.op, g.threshold),
    }))
    let classification: V3ProbGateClassification
    if (info.trueZero) {
      classification = "true_zero_target"
    } else if (scenarioValues.every((s) => s.passes)) {
      classification = "always_open"
    } else if (scenarioValues.every((s) => !s.passes)) {
      classification = "always_closed"
    } else {
      classification = "selective"
    }
    return { ...g, trueZero: info.trueZero, scenarioValues, classification }
  })

  let ownDeckCards: ReadonlyMap<number, number> | null = null
  try {
    ownDeckCards = deckCountsFromCode(input.deckCode)
  } catch {
    ownDeckCards = null
  }
  const conditionalOpeners: V3ConditionalOpenerCalibration[] = []
  const openingObj = planObj?.opening as Record<string, unknown> | undefined
  if (Array.isArray(openingObj?.chooseActive)) {
    openingObj!.chooseActive.forEach((entry, index) => {
      if (!entry || typeof entry !== "object") return
      const e = entry as Record<string, unknown>
      const leaves: Array<{ field: string; op: string; value: unknown }> = []
      collectLeafPredicates(e.when, leaves)
      const requiredDefIds: number[] = []
      for (const leaf of leaves) {
        const m = /^hand\.hasCard\.(\d+)$/.exec(leaf.field)
        if (m && leaf.op === "==" && leaf.value === true) {
          const id = Number(m[1]!)
          if (!requiredDefIds.includes(id)) requiredDefIds.push(id)
        }
      }
      if (requiredDefIds.length === 0) return
      let pBeforeMulligan: number | null = null
      let pAfterMulligan: number | null = null
      let isAutoOpeningRedundant = false
      let isRareJointGate = false
      if (ownDeckCards !== null && requiredDefIds.length <= 3) {
        const joint = calcDrawFeasibility(
          {
            groups: requiredDefIds.map((id) => ({ name: `c_${id}`, defIds: [id], need: 1 })),
            combine: "allOf",
            openingDraw: 5,
            mulligan: true,
          },
          ownDeckCards,
          { gameVersion: input.gameVersion },
        )
        if (joint.ok) {
          pBeforeMulligan = joint.pBeforeMulligan
          pAfterMulligan = joint.pAfterMulligan
          isAutoOpeningRedundant = joint.marginals.every((m) => m.pBeforeMulligan === 1)
          isRareJointGate = !isAutoOpeningRedundant && joint.pAfterMulligan < 0.2
        }
      }
      conditionalOpeners.push({
        index,
        characterDefId: typeof e.characterDefId === "number" ? e.characterDefId : null,
        requiredDefIds,
        pBeforeMulligan,
        pAfterMulligan,
        isAutoOpeningRedundant,
        isRareJointGate,
      })
    })
  }

  let probToolSummary: V3ProbCalibrationReport["probToolSummary"] = null
  if (Array.isArray(input.sandboxRecords)) {
    const probSet = new Set<string>(V3_PROB_TOOLS)
    const byTool: Record<string, { attempted: number; accepted: number; rejected: number }> = {}
    let probAttempted = 0
    let probAccepted = 0
    let probRejected = 0
    for (const raw of input.sandboxRecords) {
      if (!raw || typeof raw !== "object") continue
      const r = raw as Record<string, unknown>
      const tool = typeof r.tool === "string" ? r.tool : ""
      if (!probSet.has(tool)) continue
      const accepted = r.accepted === true
      probAttempted += 1
      if (accepted) probAccepted += 1
      else probRejected += 1
      const b = (byTool[tool] ??= { attempted: 0, accepted: 0, rejected: 0 })
      b.attempted += 1
      if (accepted) b.accepted += 1
      else b.rejected += 1
    }
    probToolSummary = { probAttempted, probAccepted, probRejected, byTool }
  }

  const oppGatesTrueZero = oppGates.filter((g) => g.classification === "true_zero_target").length
  const oppGatesAlwaysOpen = oppGates.filter((g) => g.classification === "always_open").length
  const oppGatesAlwaysClosed = oppGates.filter((g) => g.classification === "always_closed").length
  const oppGatesSelective = oppGates.filter((g) => g.classification === "selective").length
  const oppGatesUnavailable = oppGates.filter((g) => g.classification === "unavailable").length
  const evaluable = oppGates.length - oppGatesUnavailable
  const rareConditionalOpeners = conditionalOpeners.filter((o) => o.isRareJointGate).length
  const redundantLegendOpeners = conditionalOpeners.filter((o) => o.isAutoOpeningRedundant).length

  return {
    schema: V3_PROB_CALIBRATION_SCHEMA,
    channel: V3_CLAIM_AUDIT_CHANNEL,
    feedsTraining: false,
    oppGates,
    conditionalOpeners,
    summary: {
      oppGatesTotal: oppGates.length,
      oppGatesTrueZero,
      oppGatesAlwaysOpen,
      oppGatesAlwaysClosed,
      oppGatesSelective,
      oppGatesUnavailable,
      oppGateSelectivityRate: evaluable > 0 ? Math.round((oppGatesSelective / evaluable) * 10000) / 10000 : null,
      conditionalOpenersTotal: conditionalOpeners.length,
      rareConditionalOpeners,
      redundantLegendOpeners,
      calibrationIssuesTotal: oppGatesTrueZero + oppGatesAlwaysOpen + oppGatesAlwaysClosed + rareConditionalOpeners + redundantLegendOpeners,
    },
    probToolSummary,
  }
}
