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
 * v3-population-operators —— V3-Me 的三个**新算子**（真实 LLM 调用）。
 *
 * 对应提案 `docs/records/proposed/architecture/2026-12-04-plan-evolution-v3-pipeline.md`
 * 的 NE/ME 两段里"现有快慢环之外"的部分：
 *
 * | 算子 | 输入 | 输出 | 本模块的静态判据 |
 * |---|---|---|---|
 * | `crossover` | **2 个父代** + 各自 F 读数 | 杂交树 + `provenance` | 两父都真贡献、内容与声明来源一致、≥1 处 novel 改进、禁止只改 `reason` |
 * | `metaInsight` | **只有**压缩共享历史 | 严格 `MetaInsight`（**禁树**） | schema/枚举/键闭集、任意深度禁止树键 |
 * | `insightMapping` | insight + **己方完整卡面** + `h*` | 1–2 棵**原生 V2** | 原生 V2、非空 intents、无 `script`、无 legacy mesh、变体两两不同且都不同于 `h*` |
 *
 * ## 纪律
 *
 * 1. **真实调用，但零外网（测试）**：LLM 走 `cli/llm.ts` 的 `chatCompletion`（内部已接
 *    `GI_V3_BUDGET_DIR` 台账：每次真实派发先 `reserveCall`、按 usage 核销）。测试注入
 *    `llm` 端口即可完全离线；缺省端口的"没配 env 就明确报错"也有用例钉住。
 * 2. **COR=2 静态修错**：每次算子输出先过静态判据；不过就把**错误清单**回注再问，最多
 *    两轮修错（`V3_OPERATOR_STATIC_REPAIRS`）。用尽仍不过 ⇒ 抛错（不返回半成品）。
 * 3. **反馈不泄漏**：回注内容只有静态判据的**错误句子**——不含对手冻结树/隐藏手牌/池读数/
 *    私有思维链，也不回传模型上一轮的完整原文。
 * 4. **TH 是公开设计说明**：`thinkingHistoryIssue` 按 200–300 词校验；提示词明确要求
 *    "公开设计说明、非私有思维链"。
 * 5. **WP4 扩展点**：模型若请求沙盒（`action: "sandbox"` 一类），**当前 Mental 臂一律拒**
 *    （报错文案点名"本臂无模拟"）；WP4 传入 `sandbox` 端口并把 kind 注册进 `kinds` 即生效，
 *    本模块不需要改判据。
 *
 * ## 提示词
 *
 * 三段提示词本体住 `prompts/v3-me-*.md`（新增文件，**不改**任何既有提示词与它们的 sha）：
 * `v3-me-crossover.md` / `v3-me-meta-insight.md` / `v3-me-insight-mapping.md`。
 *
 * ## 调度面签名（与调度方 `V3PopArtifact` 契约对齐）
 *
 * ```ts
 * type V3PopArtifact = { dir: string; portfolio: string; behaviorId: string; mechanism: V3PopMechanism; summary?: string }
 * type V3PopMechanism = "crossover" | "insight-mapping" | "mutation"
 *
 * crossover({ generation, neRound, parents: [V3PopParent, V3PopParent], outDir,
 *             trainingDirsByParent?, summariesByParent? })   → Promise<V3PopArtifact>
 * metaInsight({ generation, history, outDir })                  → Promise<V3PopInsightResult>
 * metaInject({ generation, insight, best, count: 1|2, outDir }) → Promise<readonly V3PopArtifact[]>
 * ```
 *
 * 三条硬约束（都有用例）：
 * 1. `trainingDirsByParent` **只用于折读数摘要**（优先级 `summariesByParent` > `evidenceSummary`
 *    端口 > `parent.readings`），目录字符串**不进提示词**；三者都没有 ⇒ `missing-readings`。
 * 2. `metaInject` **不接受** `trainingDirs`（传了直接 `invalid-input`）：ME2 只吃
 *    insight + 己方卡面 + `h*`，不读证据、不做模拟。
 * 3. 产物一律经 `landV3PopArtifact` 落盘：独占目录（已存在 ⇒ `stale-output`）+ 生产命名
 *    （`plans/general.<tag>.json` + `portfolio.<tag>.json`，General-only）+ 生产 loader 复核
 *    + `v3BehaviorId`。
 */

import { existsSync, readFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { V4_TACTICAL_SURFACE, v4PopulationOperatorAddendum } from "../cli/plan-prompts.js"
import { populationExpressionIssues } from "./v4-population-gate.js"
import { chatCompletion } from "../cli/llm.js"
import { writePortfolioManifest } from "../cli/reflect-portfolio.js"
import { auditNativeV2Shape } from "../cli/rewrite-v3.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { GamePlanV2 } from "../game-plan-v2.js"
import { intentMeshIssues } from "../plan-graft.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { computePlanId, normalizePlanNumericFields, stableStringify, validateGamePlan } from "../validate.js"
import { v3ActorModelOf, type V3ActorModel } from "./v3-actors.js"
import {
  forbiddenPoolTokenOf,
  measureWordsOf,
  rawThoughtMarkerOf,
  V3_THOUGHT_SUMMARY_MAX_WORDS,
  V3_THOUGHT_SUMMARY_MIN_WORDS,
} from "./v3-population-history.js"
import { v3ConfigRunIdentityOf, type V3ConfigV1 } from "./v3-config.js"
import { behaviorIdOf, type V4RunConfigV1 } from "./v4-behavior-id.js"
import { auditV3SandboxRepairs, parseV3ProbCommand } from "../cli/v3-sandbox-correction.js"
import type { V3SandboxCallRecord } from "../cli/v3-sandbox-correction.js"
import { v3RuleSandboxRequestIssues } from "../v3-rule-sandbox.js"
import { V3_PROB_TOOLS } from "../v3-prob-calc.js"
import { parseV3TelemetryCommand, V3_TELEMETRY_MAX_CALLS, V3_TELEMETRY_TOOLS } from "../v3-telemetry.js"

// ── 常量 ──────────────────────────────────────────────────────────────────

/** 静态修错轮数（COR=2 ⇒ 最多 3 次调用：首发 + 2 修） */
export const V3_OPERATOR_STATIC_REPAIRS = 2

/**
 * Tool 臂**每子代**的修错总预算上限（= CLI 侧 `V3_SANDBOX_COR_MAX`，同为 2）。
 *
 * **沙盒回合与静态修错回合共用这一份预算**，不是各给 2：契约要求沙盒"直接接入每个
 * 子代生成后的 COR=2 修复循环"，所以一个子代的额外机会总数恒 ≤ 2。拆成
 * "2 静态 + 2 工具 = 4"会让 Tool 臂比 Mental 臂多一倍修错机会，两臂就不再可比。
 *
 * 副作用是期望的：用它试跑一次，就少一次静态修错；这正是"工具占用生产轮次、
 * 不新增轮次"的口径。
 */
export const V3_OPERATOR_SANDBOX_CALLS = 2

/** TH（公开设计说明）词数下/上限：**单一真源**在 `v3-population-history.ts`（模型侧/验证侧同口径） */
export const V3_THINKING_HISTORY_MIN_WORDS = V3_THOUGHT_SUMMARY_MIN_WORDS
export const V3_THINKING_HISTORY_MAX_WORDS = V3_THOUGHT_SUMMARY_MAX_WORDS

export const V3_CROSSOVER_RESULT_SCHEMA = "v3-crossover/1" as const
export const V3_META_INSIGHT_SCHEMA = "v3-meta-insight/1" as const
export const V3_INSIGHT_MAPPING_SCHEMA = "v3-insight-mapping/1" as const

/** 元认知状态闭集（`MetaInsight.convergence` 只接受这四个） */
export const V3_META_INSIGHT_STATES = [
  "premature-convergence",
  "steady-improvement",
  "oscillation",
  "stagnation",
] as const
export type V3MetaInsightState = (typeof V3_META_INSIGHT_STATES)[number]

/** 决策树的结构键：`MetaInsight` 里**任意深度**出现即视为"写了树"（禁树） */
export const V3_PLAN_TREE_KEYS = [
  "opening",
  "intents",
  "rules",
  "phases",
  "fallback",
  "values",
  "budget",
] as const

/** 谱系/元数据键：比较"实质内容"时剥掉（与 `computePlanId` 的剔除口径一致 + `reason`） */
const SEMANTIC_STRIPPED_KEYS = new Set([
  "planId",
  "parentPlanId",
  "derivedFromPlanId",
  "createdAt",
  "sampling",
  "author",
  "predictions",
  "reason",
])

/** 模型请求沙盒的**唯一**动作名（文本 JSON 协议，不用 OpenAI tools API） */
const SANDBOX_ACTION = "sandbox"

/** 沙盒请求的动作名（`sandbox` 是官方协议；另两个是历史写法，只用于给出更准的拒绝理由） */
const SANDBOX_ACTIONS = new Set([SANDBOX_ACTION, "simulate", "request_modules"])

// ── 错误 ──────────────────────────────────────────────────────────────────

export type V3OperatorErrorCode =
  /** 入参/配置不自洽 */
  | "invalid-input"
  /** 端口没配（缺 env / 缺 provider） */
  | "llm-unavailable"
  /** 模型输出不是合法 JSON */
  | "invalid-json"
  /** 连续 COR=2 次修错后仍不满足静态判据 */
  | "static-check-failed"
  /** 模型请求了本臂没有的能力（Mental 无模拟 / 未注册的沙盒 kind） */
  | "capability-refused"
  /** 候选目录已存在（试验区不读旧产物、不覆盖） */
  | "stale-output"
  /** 落盘后的 portfolio 未通过生产 loader */
  | "invalid-artifact"
  /** 缺少父代读数摘要（盲杂交不接受） */
  | "missing-readings"

export class V3OperatorError extends Error {
  readonly code: V3OperatorErrorCode
  readonly operator: V3OperatorName | undefined
  readonly issues: readonly string[]
  readonly attempts: number | undefined
  /** true 仅用于本次模型候选的内容验收失败；父代与输入装载失败不得设置。 */
  readonly candidateScoped: boolean
  /** 批量算子（如 ME2）在部分候选失败时保留的已通过单体验证候选。 */
  readonly partialArtifacts?: readonly unknown[]
  transcript?: readonly V3OperatorTranscriptRecord[]

  withTranscript(transcript: readonly V3OperatorTranscriptRecord[]): V3OperatorError {
    if (this.transcript !== undefined) return this
    this.transcript = [...transcript]
    return this
  }

  constructor(
    code: V3OperatorErrorCode,
    message: string,
    options: {
      operator?: V3OperatorName
      issues?: readonly string[]
      attempts?: number
      cause?: unknown
      candidateScoped?: boolean
      partialArtifacts?: readonly unknown[]
      transcript?: readonly V3OperatorTranscriptRecord[]
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = "V3OperatorError"
    this.code = code
    this.operator = options.operator
    this.issues = options.issues ?? []
    this.attempts = options.attempts
    this.candidateScoped = options.candidateScoped === true
    if (options.partialArtifacts !== undefined) this.partialArtifacts = options.partialArtifacts
    this.transcript = options.transcript
  }
}

export type V3OperatorName = "crossover" | "metaInsight" | "insightMapping"

// ── LLM 端口 ──────────────────────────────────────────────────────────────

export interface V3OperatorLlmRequest {
  /** Two providers may expose the same model name. Route by registered role, never by that name alone. */
  readonly role: V3ActorModel["role"]
  readonly system: string
  readonly user: string
  readonly model: string
  readonly maxTokens: number
  readonly temperature: number
}

export interface V3OperatorLlmReply {
  readonly content: string
  readonly finishReason?: string
  readonly usage?: Record<string, unknown>
  readonly model?: string
}

/** 与 CLI transcript 兼容的元数据；raw 仅为本次 assistant 内容，不含推理正文。 */
export interface V3OperatorTranscriptRecord {
  readonly turn: number
  readonly command: string
  readonly raw: string
  readonly usage?: Record<string, unknown>
  readonly finishReason?: string
  readonly model?: string
}

/** 逐行写入标准 JSONL；每条追加并 flush，不能因后续算子失败丢历史。 */
export async function appendV3OperatorTranscript(
  path: string,
  records: readonly V3OperatorTranscriptRecord[],
  sequence?: { next: number },
): Promise<void> {
  if (records.length === 0) return
  const { mkdir, appendFile } = await import("node:fs/promises")
  await mkdir(dirname(path), { recursive: true })
  const firstTurn = sequence?.next ?? 1
  const text = records.map((record, index) => JSON.stringify({ ...record, turn: firstTurn + index }) + "\n").join("")
  await appendFile(path, text, "utf8")
  if (sequence !== undefined) sequence.next = firstTurn + records.length
}

/** 失败错误保持原样，同时附上已发生调用的元数据。 */
export async function persistV3OperatorFailureTranscript(outDir: string, error: unknown): Promise<boolean> {
  if (!(error instanceof V3OperatorError) || error.transcript === undefined || error.transcript.length === 0) return false
  await appendV3OperatorTranscript(join(outDir, "operator.transcript.jsonl"), error.transcript)
  return true
}

/** 可注入的 LLM 端口（测试注入脚本化实现；缺省 = `chatCompletion`，走预算台账） */
export type V3OperatorLlmPort = (request: V3OperatorLlmRequest) => Promise<V3OperatorLlmReply>

/** 缺省端口：`chatCompletion`（每次派发都在 `GI_V3_BUDGET_DIR` 台账里先预留再核销） */
export function createChatCompletionPort(base?: Partial<V3OperatorLlmRequest>): V3OperatorLlmPort {
  return async (request) => {
    const result = await chatCompletion({
      system: request.system,
      user: request.user,
      model: base?.model ?? request.model,
      maxTokens: base?.maxTokens ?? request.maxTokens,
      temperature: base?.temperature ?? request.temperature,
    })
    return {
      content: result.content,
      ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
      ...(result.usage !== undefined ? { usage: result.usage } : {}),
      ...(result.model !== undefined ? { model: result.model } : {}),
    }
  }
}

// ── WP4 沙盒扩展点（Tool 臂） ──────────────────────────────────────────────

/** 官方两个工具（闭集；`../v3-rule-sandbox.js` 的 `V3_RULE_SANDBOX_TOOLS` 同词） */
export const V3_OPERATOR_SANDBOX_TOOLS = ["dry_run_opening", "simulate_line"] as const
export type V3OperatorSandboxTool = (typeof V3_OPERATOR_SANDBOX_TOOLS)[number]

/** 概率计算工具池（与 CLI `--v3-prob-tool` 同源，拆池独立记账） */
export const V3_OPERATOR_PROB_TOOLS = V3_PROB_TOOLS
export const V3_OPERATOR_PROB_CALLS = 2
export const V3_OPERATOR_TELEMETRY_TOOLS = V3_TELEMETRY_TOOLS
export const V3_OPERATOR_TELEMETRY_CALLS = V3_TELEMETRY_MAX_CALLS

export const V3_OPERATOR_TELEMETRY_TOOL_SECTION = [
  "",
  "## E_r telemetry (split pool: telemetryCalls <= 2)",
  "Three read-only CPU-only tools query only the audited training replay corpus E_r, never E_test and never a search estimate. They use a separate `telemetryCalls <= 2` budget (not `ruleCOR`, not `probCalls`) and may be called before a draft.",
  "- `query_temporal_aliasing`: cross-round delta_p, per-bucket sample_games and Top-K branches; optional `branchId` / `opponent` filters.",
  "- `query_shadowing_and_oscillation`: real priority shadowing with topShadowers, separate thenMiss-dominated candidates, opening:0-free cycles and intent timing.",
  "- `query_subtree_conflicts`: cross-opponent conflict table and win/loss fork rounds (JS divergence).",
  'Envelope: {"action":"sandbox","tool":"<telemetry tool>","topK":5,"maxChars":6000}. `split_rule` is one logical op for temporal/state branch splitting; `demote_to_intent` is one logical op for moving or copying a global rule into intent-local state. Tier 0 `reflexRules` run before scripts / active-intent rules, phase and global defaults, then fallback.',
].join("\n")

export const V3_OPERATOR_TELEMETRY_CHECKPOINT = [
  "## Telemetry & branch-decoupling checkpoint (telemetry-tool arm only)",
  "Before final, complete at least one accepted E_r telemetry query (`query_temporal_aliasing`, `query_shadowing_and_oscillation`, or `query_subtree_conflicts`) using the independent `telemetryCalls <= 2` pool; each accepted call grants one extra turn without consuming `ruleCOR` or `probCalls`.",
  "When the returned telemetry shows cross-round win-rate divergence (temporal aliasing) or priority shadowing on an existing rule, decouple it cleanly (round/phase/state-gated replacement or intent-local scoping) instead of deleting or micro-patching the aliased rule.",
].join("\n")

/**
 * NE/ME 共用的通用概率检查点。只讲工具与判据，不注入任何卡组、角色或卡牌编号。
 * 仅 probTools 臂追加；Mental / 原 Tool 的提示词与反馈保持逐字节不变。
 */
export const V3_OPERATOR_PROB_CHECKPOINT = [
  "## Probability checkpoint (prob-tool arm only)",
  "Before changing opening, mulligan, tuning, or opponent-threshold gates, use the independent `probCalls <= 2` pool to check the relevant exact probability with `calc_dice_feasibility`, `calc_draw_feasibility`, or `calc_opp_hold_prob`; do not set loose thresholds by intuition.",
  "Before final, complete at least one accepted probability calculation; each accepted call grants one extra turn without consuming `ruleCOR`.",
  "注意，每一个事件的概率都可能会被庞大的状态空间稀释 — verify the joint event instead of assuming that individually plausible components compose.",
  "When the opponent context is `known_deck` and you write or revise an `opp.estimate.*` gate, call `calc_opp_hold_prob` as needed and use the returned probabilities to choose a selective threshold; never infer hidden cards.",
].join("\n")

/** 算子专用工具说明：保留输入契约，但示例只用占位符，不注入具体卡组或卡号。 */
export const V3_OPERATOR_PROB_TOOL_SECTION = [
  "",
  "## Exact probability calculators (split pool: probCalls <= 2)",
  "",
  "Three read-only, exact combinatorial calculators share the `{\"action\":\"sandbox\",\"tool\":...}` envelope under a separate `probCalls <= 2` budget that does not consume `ruleCOR`. They may be called before a draft; each accepted call grants one extra turn.",
  "1. `calc_dice_feasibility`: exact 8-sided dice DP. Input keys: `diceCount`, `rerolls`, `requirements` (`specific` + `element`, `aligned`, or `unaligned`), optional `maxTunings` and `fixedOmni`.",
  '   {"action":"sandbox","tool":"calc_dice_feasibility","diceCount":8,"rerolls":1,"requirements":[{"kind":"aligned","count":3}],"maxTunings":3}',
  "2. `calc_draw_feasibility`: exact opening/mulligan arrival over your own deck. `groups[].defIds` must contain cards from your deck and be disjoint; `combine` is `allOf` or `anyOf`.",
  '   {"action":"sandbox","tool":"calc_draw_feasibility","groups":[{"name":"key","defIds":[<own card defId>],"need":1}],"combine":"allOf","openingDraw":5,"mulligan":true,"extraDraws":0}',
  "3. `calc_opp_hold_prob`: exact hypergeometric hold probability for a `known_deck` opponent. Choose targets from the known deck context and declare `unseen`, `oppHand`, and `revealedCopies` for each scenario.",
  '   {"action":"sandbox","tool":"calc_opp_hold_prob","targets":[{"kind":"card","defId":<opponent card defId>}],"scenarios":[{"label":"opening","unseen":30,"oppHand":5,"revealedCopies":0}]}',
  "Use the returned probabilities to calibrate selective thresholds instead of gates that stay open every turn; `trueZero: true` means the requested target is absent from the known deck.",
].join("\n")

/** Opt-in Tier 0 `reflexRules` and 2B field surface notes (enabled only when telemetryTool or telemetryPush is true). */
export const V3_OPERATOR_REFLEX_SECTION = [
  "",
  "## Tier 0 global reflex rules (`reflexRules`) and extended fields (opt-in)",
  "",
  "`GamePlanV2` may declare a sparse top-level `reflexRules` array for global emergency invariants. Execution order is **Tier 0 `reflexRules` → intent script / active-intent local rules → phase / global default rules → fallback**. Within one layer, rules still follow declared priority order. Keep `reflexRules` sparse (unique `priority`, ordinary `when` / `then` / `reason`, no `insertBefore`) for conditions that must preempt every mode, such as immediate lethal answers or mandatory survival actions.",
  "Extended public fields available when expressing conditions:",
  "- `(self|opponent).active.status.<defId>.var.<name>` (number): exposed variable of a status attached to the active character (absent/unexposed ⇒ unknown ⇒ false).",
  "- `(self|opponent).characters.<charId>.status.<defId>.var.<name>` (number): exposed variable of a status attached to a specific character.",
  "- `(self|opponent).combatStatus.<defId>.var.<name>` (number): exposed variable of a team-wide combat status (e.g. `usage`, `duration`).",
  "- `hand.countCard.<defId>` (number): exact count of copies of that card in your current hand (0 / 1 / 2+).",
].join("\n")

/** Opt-in ME1 timing guardrail fragment (appended only when `me2Guardrails: true`). */
export const V3_OPERATOR_ME1_TIMING_GUARDRAIL = [
  "## Phase-timing invariants (ME2 guardrails, opt-in)",
  "",
  "Do not propose insights or directions that depend on information unavailable at that decision phase:",
  "- Initial `opening.chooseActive` (`R0/seq1`) happens before dice are rolled and before the opponent's initial active character is revealed. Never require `dice.*` or `opponent.active.*` in initial opener selection.",
  "- Post-burst transitions (`post_burst`, `after_burst`, 爆发后) must never be keyed on bare `energy == 0` / `energy <= 0` because every character starts round 1 with 0 energy; require an explicit progress guard such as `plan.flag.*`, `plan.turnFlag.*`, or `round >= 2`.",
].join("\n")

/** Opt-in ME2 timing and minimal-diff invariant guardrail fragment (appended only when `me2Guardrails: true`). */
export const V3_OPERATOR_ME2_GUARDRAIL = [
  "## Phase-timing and invariant-preservation guardrails (ME2 guardrails, opt-in)",
  "",
  "1. **Initial `opening.chooseActive` timing**: never reference `dice.*` or `opponent.active.*` inside `opening.chooseActive[].when`; dice have not been rolled and the opponent's opener is hidden during simultaneous initial selection.",
  "2. **Post-burst intent entry**: for any intent whose id or label indicates post-burst (`post_burst`, `after_burst`, 爆发后), never gate `entry_when` on bare `energy == 0` or `energy <= 0` without a progress guard (`plan.flag.*`, `plan.turnFlag.*`, or `round >= 2` / `round > 1`).",
  "3. **Minimal-diff invariant preservation**: outside rules explicitly targeted by `MetaInsight` directions, preserve `h*`'s default opener, `opening.mulligan`, `opening.reroll`, combo/switch dice thresholds, survival/defense preemption order, and core support intents (`talent_line`, `food_line`, defense) unchanged.",
  "4. **No unconditional `declareEnd` inside `intents[].rules`**: `intent.rules` falls through to `global.rules` automatically when no local rule matches. Never put `when: [] -> then: { action_case: \"declareEnd\" }` inside an intent; keep terminal `declareEnd` only in `global.rules`.",
  "5. **Preserve `global.rules` backbone and `forbid_def_ids`**: preserve `h*`'s `global.rules` backbone and every `elementalTuning` rule's `discard.forbid_def_ids` core-card protection list unless an insight direction explicitly modifies them.",
  "6. **Intent priority hierarchy**: any newly added transition, cleanup, or pivot intent (such as `post_burst_pivot`, `tuning_gate`, or late-round cleanup) must NOT assign an `entry_priority` higher than `h*`'s core setup/engine intents (e.g., `food_line`, `talent_line`, `beidou_charge`, `beidou_burst`, `chongyun_field`), so secondary intents never preempt active combo windows.",
].join("\n")

/** Opt-in strict schema enum reminder (appended only when `strictPlanValidation: true`). */
export const V3_OPERATOR_STRICT_SCHEMA_HINT = [
  "## Strict schema constraints (strictPlanValidation, opt-in)",
  "",
  "- `intents[].kind`: when present, MUST be one of `setup | pivot | convert | burst | survive | exit` (never `defend`, `defense`, `finish`, or `transition`). Otherwise omit `kind`.",
  "- `predictions.keyThreats`: MUST be a JSON array of strings (e.g. `[]`).",
  "- `fallback.policy`: MUST be one of `conservative | baseline | declare_end` (prefer `conservative` or `declare_end`).",
].join("\n")

interface GuardrailAtom {
  readonly field: string
  readonly op: string
  readonly value: unknown
}

function collectGuardrailAtoms(node: unknown, out: GuardrailAtom[]): void {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const item of node) collectGuardrailAtoms(item, out)
    return
  }
  const rec = node as Record<string, unknown>
  if (Array.isArray(rec.anyOf)) collectGuardrailAtoms(rec.anyOf, out)
  if (Array.isArray(rec.allOf)) collectGuardrailAtoms(rec.allOf, out)
  if (typeof rec.field === "string") {
    out.push({ field: rec.field, op: String(rec.op ?? ""), value: rec.value })
  }
}

function isProgressGuardAtom(atom: GuardrailAtom): boolean {
  if (/^plan\.(flag|turnFlag)\./.test(atom.field)) return true
  if (atom.field === "round") {
    const n = Number(atom.value)
    if (atom.op === ">=" && Number.isFinite(n) && n >= 2) return true
    if (atom.op === ">" && Number.isFinite(n) && n >= 1) return true
  }
  return false
}

function isZeroEnergyAtom(atom: GuardrailAtom): boolean {
  return /\.energy$/.test(atom.field) && (atom.op === "==" || atom.op === "<=") && atom.value === 0
}

function collectConjunctParts(
  node: unknown,
  atoms: GuardrailAtom[],
  anyOfGroups: unknown[][],
): void {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const item of node) collectConjunctParts(item, atoms, anyOfGroups)
    return
  }
  const rec = node as Record<string, unknown>
  if (typeof rec.field === "string") {
    atoms.push({ field: rec.field, op: String(rec.op ?? ""), value: rec.value })
  }
  if (Array.isArray(rec.allOf)) {
    collectConjunctParts(rec.allOf, atoms, anyOfGroups)
  }
  if (Array.isArray(rec.anyOf)) {
    anyOfGroups.push(rec.anyOf)
  }
}

function findUnguardedZeroEnergyField(node: unknown, outerHasGuard: boolean): string | null {
  const atoms: GuardrailAtom[] = []
  const anyOfGroups: unknown[][] = []
  collectConjunctParts(node, atoms, anyOfGroups)
  const hasGuard = outerHasGuard || atoms.some(isProgressGuardAtom)
  if (!hasGuard) {
    const hit = atoms.find(isZeroEnergyAtom)
    if (hit !== undefined) return hit.field
  }
  for (const group of anyOfGroups) {
    for (const branch of group) {
      const hit = findUnguardedZeroEnergyField(branch, hasGuard)
      if (hit !== null) return hit
    }
  }
  return null
}

function collectProtectedTuningIds(plan: Record<string, unknown>): Set<string> {
  const out = new Set<string>()
  const visitRules = (rules: unknown): void => {
    if (!Array.isArray(rules)) return
    for (const rule of rules) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue
      const thenObj = (rule as Record<string, unknown>).then
      if (!thenObj || typeof thenObj !== "object" || Array.isArray(thenObj)) continue
      const tr = thenObj as Record<string, unknown>
      if (tr.action_case !== "elementalTuning") continue
      const discard = tr.discard
      if (!discard || typeof discard !== "object" || Array.isArray(discard)) continue
      const forbid = (discard as Record<string, unknown>).forbid_def_ids
      if (!Array.isArray(forbid)) continue
      for (const id of forbid) {
        if (typeof id === "number" || typeof id === "string") out.add(String(id))
      }
    }
  }
  visitRules(plan.rules)
  if (Array.isArray(plan.intents)) {
    for (const intent of plan.intents) {
      if (!intent || typeof intent !== "object" || Array.isArray(intent)) continue
      visitRules((intent as Record<string, unknown>).rules)
    }
  }
  return out
}

/**
 * Pure static validator for opt-in `me2Guardrails`:
 * - Rejects `dice.*` and `opponent.active.*` in `opening.chooseActive[].when` (including nested `anyOf`/`allOf`).
 * - Rejects post-burst intents whose `entry_when` contains `*.energy == 0` / `<= 0` without a `plan.flag.*`, `plan.turnFlag.*`, or `round >= 2` (`round > 1`) progress guard.
 * - Rejects unconditional `when: [] -> declareEnd` inside `intents[].rules` (fallthrough trap).
 * - When `options.hStar` is provided, rejects gutted `global.rules` (< 60% when hStar >= 10) and gutted `elementalTuning.discard.forbid_def_ids` (< 50% retained when hStar union >= 5).
 */
export function me2GuardrailIssues(plan: unknown, options?: { readonly hStar?: unknown }): string[] {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return []
  const rec = plan as Record<string, unknown>
  const issues: string[] = []

  const opening = rec.opening
  if (opening && typeof opening === "object" && !Array.isArray(opening)) {
    const chooseActive = (opening as Record<string, unknown>).chooseActive
    if (Array.isArray(chooseActive)) {
      for (const [idx, rule] of chooseActive.entries()) {
        if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue
        const atoms: GuardrailAtom[] = []
        collectGuardrailAtoms((rule as Record<string, unknown>).when, atoms)
        for (const atom of atoms) {
          if (atom.field.startsWith("dice.") || atom.field.startsWith("opponent.active.")) {
            issues.push(
              `opening.chooseActive[${idx}]: forbidden initial chooseActive field "${atom.field}" (unavailable before roll/reveal)`,
            )
          }
        }
      }
    }
  }

  const intents = rec.intents
  if (Array.isArray(intents)) {
    for (const [idx, intent] of intents.entries()) {
      if (!intent || typeof intent !== "object" || Array.isArray(intent)) continue
      const ir = intent as Record<string, unknown>
      const idText = typeof ir.id === "string" ? ir.id : ""
      const labelText = typeof ir.label === "string" ? ir.label : ""
      const intentTag = idText || labelText || `#${idx}`
      if (/post[_-]?burst|after[_-]?burst|爆发后/i.test(`${idText} ${labelText}`)) {
        const field = findUnguardedZeroEnergyField(ir.entry_when, false)
        if (field !== null) {
          issues.push(
            `intents[${idx}] (${intentTag}): post-burst entry_when uses "${field}" == 0 / <= 0 without a progress guard (plan.flag.*, plan.turnFlag.*, or round >= 2)`,
          )
        }
      }
      if (Array.isArray(ir.rules)) {
        for (const [rIdx, rule] of ir.rules.entries()) {
          if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue
          const rr = rule as Record<string, unknown>
          const thenObj = rr.then
          if (!thenObj || typeof thenObj !== "object" || Array.isArray(thenObj)) continue
          if ((thenObj as Record<string, unknown>).action_case !== "declareEnd") continue
          const when = rr.when
          if (!Array.isArray(when) || when.length === 0) {
            issues.push(
              `intents[${idx}] (${intentTag}).rules[${rIdx}]: unconditional declareEnd inside intent blocks fallthrough to global.rules (keep terminal declareEnd only in global.rules)`,
            )
          }
        }
      }
    }
  }

  const hStar = options?.hStar
  if (hStar && typeof hStar === "object" && !Array.isArray(hStar)) {
    const hRec = hStar as Record<string, unknown>
    if (Array.isArray(hRec.rules) && hRec.rules.length >= 10) {
      const minRules = Math.ceil(hRec.rules.length * 0.6)
      const actualRules = Array.isArray(rec.rules) ? rec.rules.length : 0
      if (actualRules < minRules) {
        issues.push(
          `rules: dropped global.rules backbone (${actualRules} < ${minRules}, h* has ${hRec.rules.length})`,
        )
      }
    }
    const hStarProtected = collectProtectedTuningIds(hRec)
    if (hStarProtected.size >= 5) {
      const minRetained = Math.ceil(hStarProtected.size * 0.5)
      const checkTuningRules = (rules: unknown, prefix: string): void => {
        if (!Array.isArray(rules)) return
        for (const [rIdx, rule] of rules.entries()) {
          if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue
          const thenObj = (rule as Record<string, unknown>).then
          if (!thenObj || typeof thenObj !== "object" || Array.isArray(thenObj)) continue
          const tr = thenObj as Record<string, unknown>
          if (tr.action_case !== "elementalTuning") continue
          const discard = tr.discard
          const forbid = discard && typeof discard === "object" && !Array.isArray(discard)
            ? (discard as Record<string, unknown>).forbid_def_ids
            : undefined
          const retained = new Set<string>()
          if (Array.isArray(forbid)) {
            for (const id of forbid) {
              const key = String(id)
              if (hStarProtected.has(key)) retained.add(key)
            }
          }
          if (retained.size < minRetained) {
            issues.push(
              `${prefix}[${rIdx}]: elementalTuning discard.forbid_def_ids retains ${retained.size}/${hStarProtected.size} protected h* cards (expected >= ${minRetained})`,
            )
          }
        }
      }
      checkTuningRules(rec.rules, "rules")
      if (Array.isArray(intents)) {
        for (const [idx, intent] of intents.entries()) {
          if (!intent || typeof intent !== "object" || Array.isArray(intent)) continue
          const ir = intent as Record<string, unknown>
          const intentTag = (typeof ir.id === "string" && ir.id) || (typeof ir.label === "string" && ir.label) || `#${idx}`
          checkTuningRules(ir.rules, `intents[${idx}] (${intentTag}).rules`)
        }
      }
    }
  }

  return issues
}

/** 可扩展算子工具池分类（便于后续接入只读 telemetry 池） */
export type V3OperatorToolPool = "rule" | "prob" | "telemetry"

export interface V3OperatorToolPoolSpec {
  readonly pool: V3OperatorToolPool
  readonly tools: readonly string[]
  readonly maxCalls: number
  readonly allowPreDraft?: boolean
}

function resolveOperatorPools(port?: V3OperatorRuleSandboxPort): readonly V3OperatorToolPoolSpec[] {
  if (!port) return []
  if (port.pools !== undefined) return port.pools
  return [{
    pool: "rule",
    tools: port.tools,
    maxCalls: port.ruleMaxCalls ?? V3_OPERATOR_SANDBOX_CALLS,
    allowPreDraft: false,
  }]
}

function findPoolSpecForTool(pools: readonly V3OperatorToolPoolSpec[], tool: string): V3OperatorToolPoolSpec | null {
  for (const spec of pools) {
    if (spec.tools.includes(tool)) return spec
  }
  return null
}

/**
 * 一条沙盒命令（模型发出的原文；只做**最小**结构读取，语义校验在引擎侧）。
 *
 * `ownHand` / `ownDice` / `rounds` 一律原样转交引擎：越权载荷（读文件、读状态、
 * 非法轮数）由 `../v3-rule-sandbox.js` 点名拒，本层不重复实现那套判据。
 */
/**
 * 一次试跑的审计记录 = CLI 侧 `V3SandboxCallRecord`（**不另造 schema**）。
 *
 * 这样算子旁档、CLI 侧 harness 旁档、离线 `auditV3ToolArm` 读的是同一份记录形状，
 * `auditV3SandboxRepairs` 的三条判据（实际执行 / 同场景 / 先败后过且草稿确已改过）
 * 不必在算子侧再实现一遍。
 */
export type V3OperatorSandboxAudit = V3SandboxCallRecord

export interface V3OperatorSandboxCommand {
  readonly tool: string
  readonly request: Readonly<Record<string, unknown>>
  readonly pool?: V3OperatorToolPool
}

/**
 * 沙盒回执：只要求"可回注文本"。
 *
 * 算子不解释引擎结论（判据只有引擎那一套），也不根据 `ok` 分支：试试跑出来的东西
 * 一律原样回注，让模型自己看哪步崩了。因此这里不复制一份 `ok`，避免与引擎的
 * `ok` 定义产生第二套口径。
 */
export interface V3OperatorSandboxReply {
  /** 回注给模型的文本（端口负责自身输出口径：不含对手私有面） */
  readonly text: string
  /**
   * 本次试跑的**离线审计记录**（可选）：只写场景、摘要与逐拍结论，
   * **不写**任何路径 / env / 原始 state。算子把它落到候选目录的
   * `sandbox-audit.json`，供人事后读"哪一步崩过、改完有没有重放通过"。
   */
  readonly audit?: V3OperatorSandboxAudit
}

/**
 * Tool 臂的受控沙盒端口（**WP4 实现**）。
 *
 * Mental 臂不传本端口 ⇒ 任何沙盒请求都被拒（"本臂没有沙盒模拟"），且拒绝理由会作为
 * 一条**静态错误**回注给模型（不是静默丢弃）。`tools` 是白名单：请求不在其中 ⇒
 * `capability-refused`（不静默执行任意 payload）。
 */
export interface V3OperatorRuleSandboxPort {
  readonly tools: readonly string[]
  readonly ruleMaxCalls?: number
  readonly pools?: readonly V3OperatorToolPoolSpec[]
  run(input: {
    readonly command: V3OperatorSandboxCommand
    /** 当前工作稿（沙盒的影子跑对象；由算子按调用点提供） */
    readonly draft: unknown
    /** harness 回合（1 基；写进记录 `turn`） */
    readonly turn?: number
    /** 该子代此刻的修错预算**真值**（`used` 含本次；用来回注真实余量，不编 1/2） */
    readonly budget?: { readonly used: number, readonly max: number }
  }): Promise<V3OperatorSandboxReply>
}

/** 沙盒上下文：Tool 臂每次算子调用带上它（同一引擎、不同草稿） */
export interface V3OperatorSandboxContext {
  readonly port: V3OperatorRuleSandboxPort
  /** 该次调用要影子跑的草稿树（crossover = parentA；ME2 = h* 或 null） */
  readonly draft: unknown
}

// ── 纯判据：实质内容 / 结构单元 ────────────────────────────────────────────

export const V3_ME2_NARROW_GLOBAL_RATIO = 0.30
export const V3_ME2_NARROW_MIN_HSTAR_NON_TRIVIAL = 8
export const V3_ME2_NARROW_MIN_NO_HSTAR_NON_TRIVIAL = 4
export const V3_ME2_NARROW_REQUIRED_CORE_CLASSES = ["playCard", "useSkill"] as const

/**
 * Narrow opt-in prompt reminder preventing ME2 global.rules fallback collapse
 * without restricting opening timing, intent decomposition, priorities, or tuning forbid lists.
 */
export const V3_OPERATOR_ME2_NARROW_GLOBAL_GUARD_HINT = [
  "## Global fallback backbone floor (narrow guard, opt-in)",
  "",
  "You are free to change opening choices, timing gates, intent decomposition, tuning lists, and priorities.",
  "Only keep a non-trivial `global.rules` fallback layer so the plan does not stall when no intent matches:",
  "- Excluding `declareEnd` and kill-only `useSkill` (`kills: true` without `skill_def_id`/`skill_type`), keep at least `ceil(0.30 * h*_non_trivial)` rules when `h*` has >= 8 non-trivial global rules (or at least 4 when `h*` is null).",
  "- Keep both `playCard` and `useSkill` coverage in non-trivial `global.rules` whenever `h*` has them.",
].join("\n")

export function isKillOnlyUseSkillRule(rule: Record<string, unknown>): boolean {
  const thenObj = rule.then
  if (!thenObj || typeof thenObj !== "object" || Array.isArray(thenObj)) return false
  const tr = thenObj as Record<string, unknown>
  return tr.action_case === "useSkill"
    && tr.kills === true
    && tr.skill_def_id === undefined
    && tr.skill_type === undefined
}

export function nonTrivialGlobalRulesOf(plan: unknown): Record<string, unknown>[] {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return []
  const rules = (plan as Record<string, unknown>).rules
  if (!Array.isArray(rules)) return []
  return rules.filter((item): item is Record<string, unknown> => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false
    const thenObj = item.then
    if (!thenObj || typeof thenObj !== "object" || Array.isArray(thenObj)) return false
    const ac = (thenObj as Record<string, unknown>).action_case
    if (typeof ac !== "string" || ac.length === 0 || ac === "declareEnd") return false
    if (isKillOnlyUseSkillRule(item)) return false
    return true
  })
}

export function nonTrivialGlobalActionClassesOf(plan: unknown): string[] {
  const classes = new Set<string>()
  for (const rule of nonTrivialGlobalRulesOf(plan)) {
    const ac = (rule.then as Record<string, unknown>).action_case
    if (typeof ac === "string") classes.add(ac)
  }
  return [...classes].sort()
}

/**
 * Pure static check for the narrow ME2 global.rules fallback backbone floor.
 * Intentionally does NOT inspect opening.chooseActive, post-burst entry_when,
 * intents[].rules, intent entry_priority, or elementalTuning discard.forbid_def_ids.
 */
export function me2NarrowGlobalBackboneIssues(
  plan: unknown,
  options?: { readonly hStar?: unknown; readonly ratio?: number },
): string[] {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return []
  const ratio = options?.ratio ?? V3_ME2_NARROW_GLOBAL_RATIO
  const nonTrivial = nonTrivialGlobalRulesOf(plan)
  const classes = new Set(nonTrivialGlobalActionClassesOf(plan))
  const issues: string[] = []

  const hStar = options?.hStar
  if (hStar && typeof hStar === "object" && !Array.isArray(hStar)) {
    const hNonTrivial = nonTrivialGlobalRulesOf(hStar)
    const hClasses = new Set(nonTrivialGlobalActionClassesOf(hStar))
    if (hNonTrivial.length >= V3_ME2_NARROW_MIN_HSTAR_NON_TRIVIAL) {
      const minRules = Math.ceil(hNonTrivial.length * ratio)
      if (nonTrivial.length < minRules) {
        issues.push(
          `rules: global.rules non-trivial fallback backbone collapsed (${nonTrivial.length} < ${minRules}, h* has ${hNonTrivial.length}; floor=${Math.round(ratio * 100)}%, excluding declareEnd and kill-only useSkill)`,
        )
      }
    }
    const missingCore = V3_ME2_NARROW_REQUIRED_CORE_CLASSES.filter(
      (cls) => hClasses.has(cls) && !classes.has(cls),
    )
    if (missingCore.length > 0) {
      issues.push(
        `rules: global.rules missing core non-trivial action class(es) present in h*: ${missingCore.join(", ")} (excluding declareEnd and kill-only useSkill)`,
      )
    }
  } else if (nonTrivial.length < V3_ME2_NARROW_MIN_NO_HSTAR_NON_TRIVIAL) {
    issues.push(
      `rules: global.rules non-trivial fallback backbone collapsed (${nonTrivial.length} < ${V3_ME2_NARROW_MIN_NO_HSTAR_NON_TRIVIAL}, excluding declareEnd and kill-only useSkill)`,
    )
  }

  return issues
}

/**
 * Pure static check preventing crossover children from collapsing global.rules
 * below a narrow floor when both parents have substantive global backbones.
 */
export function crossoverNarrowGlobalBackboneIssues(
  plan: unknown,
  options: { readonly parentA: unknown; readonly parentB: unknown; readonly ratio?: number },
): string[] {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return []
  const aNonTrivial = nonTrivialGlobalRulesOf(options.parentA)
  const bNonTrivial = nonTrivialGlobalRulesOf(options.parentB)
  if (
    aNonTrivial.length < V3_ME2_NARROW_MIN_HSTAR_NON_TRIVIAL
    || bNonTrivial.length < V3_ME2_NARROW_MIN_HSTAR_NON_TRIVIAL
  ) {
    return []
  }
  const ratio = options.ratio ?? V3_ME2_NARROW_GLOBAL_RATIO
  const minParent = Math.min(aNonTrivial.length, bNonTrivial.length)
  const minRules = Math.ceil(minParent * ratio)
  const childNonTrivial = nonTrivialGlobalRulesOf(plan)
  const childClasses = new Set(nonTrivialGlobalActionClassesOf(plan))
  const aClasses = new Set(nonTrivialGlobalActionClassesOf(options.parentA))
  const bClasses = new Set(nonTrivialGlobalActionClassesOf(options.parentB))
  const issues: string[] = []
  if (childNonTrivial.length < minRules) {
    issues.push(
      `rules: crossover global.rules non-trivial fallback backbone collapsed (${childNonTrivial.length} < ${minRules}, parents=${aNonTrivial.length}/${bNonTrivial.length}; floor=${Math.round(ratio * 100)}%, excluding declareEnd and kill-only useSkill)`,
    )
  }
  const missingCore = V3_ME2_NARROW_REQUIRED_CORE_CLASSES.filter(
    (cls) => aClasses.has(cls) && bClasses.has(cls) && !childClasses.has(cls),
  )
  if (missingCore.length > 0) {
    issues.push(
      `rules: crossover global.rules missing core non-trivial action class(es) present in both parents: ${missingCore.join(", ")} (excluding declareEnd and kill-only useSkill)`,
    )
  }
  return issues
}

/** 剥掉谱系元数据与 `reason`（任意深度），并将省略 `when` 与显式空 `when: []` 等价归一，得到"实质内容"规范串 */
export function semanticPlanOf(plan: unknown): string {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip)
    if (value === null || typeof value !== "object") return value
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SEMANTIC_STRIPPED_KEYS.has(key)) continue
      if (key === "when" && Array.isArray(item) && item.length === 0) continue
      out[key] = strip(item)
    }
    return out
  }
  return stableStringify(strip(plan))
}

/**
 * 结构单元索引：`单元路径 → 该单元的实质内容规范串`。
 *
 * 路径口径与提示词 `v3-me-crossover.md` 的表格一致：`opening` / `intent:<id>` /
 * `rule:<priority>`（全局规则）/ `phase:<phaseId>` / `values` / `budget` / `fallback`。
 * **规则只按 priority 定位**：V2 允许意图内也有同号规则，故意图内规则归入 `intent:<id>`
 * 这一个单元，不再单独出路径（避免两处同号路径碰撞）。
 */
export function planUnitIndex(plan: unknown, evolutionV4 = false): Map<string, string> {
  const units = new Map<string, string>()
  if (plan === null || typeof plan !== "object") return units
  const record = plan as Record<string, unknown>
  const put = (path: string, value: unknown): void => {
    units.set(path, semanticPlanOf(value))
  }
  if (evolutionV4) {
    for (const key of ["onDefeatChooseActive", "handPolicy"]) if (record[key] !== undefined) put(key, record[key])
  }
  if (record.opening !== undefined) put("opening", record.opening)
  if (record.fallback !== undefined) put("fallback", record.fallback)
  if (record.values !== undefined) put("values", record.values)
  if (record.budget !== undefined) put("budget", record.budget)
  if (Array.isArray(record.rules)) {
    for (const rule of record.rules) {
      const priority = (rule as { priority?: unknown })?.priority
      if (typeof priority === "number") put(`rule:${priority}`, rule)
    }
  }
  if (Array.isArray(record.intents)) {
    for (const intent of record.intents) {
      const id = (intent as { id?: unknown })?.id
      if (typeof id === "string") put(`intent:${id}`, intent)
    }
  }
  if (Array.isArray(record.phases)) {
    for (const phase of record.phases) {
      const phaseId = (phase as { phaseId?: unknown })?.phaseId
      if (typeof phaseId === "string") put(`phase:${phaseId}`, phase)
    }
  }
  return units
}

/** 词数（拉丁词按空白切；CJK 每字算一个词；数字/符号串按一个词算） */
/**
 * TH 词数：**委托** `v3-population-history.ts` 的 `measureWordsOf`
 * （ASCII 词 + CJK 字符数 ÷ 2.65，四舍五入）。不在这里另算一套——模型侧与验证侧必须同口径。
 */
export function thinkingHistoryWordCount(text: string): number {
  return measureWordsOf(text)
}

/**
 * TH（公开设计说明）判据：空 / 词数不在 200–300 / 命中私有思维链痕迹 / 夹带 V/H 池痕迹 —— 都拒。
 *
 * 后两道闸复用 `v3-population-history.ts` 的 `rawThoughtMarkerOf` / `forbiddenPoolTokenOf`：
 * 份额与词表只有一份，模型侧提示与验证侧判据不会漂移。
 */
export function thinkingHistoryIssue(text: unknown): string | null {
  if (typeof text !== "string" || text.trim().length === 0) return "TH 必须是非空的公开设计说明字符串"
  const words = thinkingHistoryWordCount(text)
  if (words < V3_THINKING_HISTORY_MIN_WORDS || words > V3_THINKING_HISTORY_MAX_WORDS) {
    return `TH 词数 ${words} 不在 ${V3_THINKING_HISTORY_MIN_WORDS}–${V3_THINKING_HISTORY_MAX_WORDS} 之间`
      + "（TH 是公开设计说明，不是私有思维链原文；口径 = ASCII 词 + CJK÷2.65）"
  }
  const thoughtMarker = rawThoughtMarkerOf(text)
  if (thoughtMarker !== undefined) {
    return `TH 命中私有思维链痕迹 /${thoughtMarker}/：TH 只写公开设计说明`
  }
  const poolToken = forbiddenPoolTokenOf(text)
  if (poolToken !== undefined) {
    return `TH 命中受限池痕迹 /${poolToken}/：TH 不得夹带 V/H 读数`
  }
  return null
}

// ── 纯判据：crossover ────────────────────────────────────────────────────

export interface V3OperatorParent {
  readonly planId: string
  readonly plan: GamePlanV1 | GamePlanV2
  /** F 读数摘要（胜率 + 自主指标分项；进提示词）。可缺省：h* 允许没有本代读数 */
  readonly readings?: string
}

export interface V3CrossoverUnitClaim {
  readonly path: string
  readonly from: "parentA" | "parentB" | "novel"
}

export interface V3CrossoverImprovement {
  readonly path: string
  readonly rationale: string
  readonly expectedEffect: string
}

export interface V3CrossoverProvenance {
  readonly units: readonly V3CrossoverUnitClaim[]
  readonly improvements: readonly V3CrossoverImprovement[]
}

export interface V3CrossoverPayload {
  readonly schema: typeof V3_CROSSOVER_RESULT_SCHEMA
  readonly plan: GamePlanV2
  readonly provenance: V3CrossoverProvenance
  /**
   * 候选**公共 TH**（200–300 计量词的设计说明）。持久化进产物 `thoughtSummary`，由共享
   * 历史记录；缺失/越界/命中思维链痕迹都判失败（**不静默补空**）。
   */
  readonly thoughtSummary: string
}

/**
 * crossover 的静态判据（**纯函数**；返回错误清单，空 = 通过）。
 *
 * 抓的是"模型自称做了杂交其实没做"的四类：
 * 1. 只说来源、内容对不上（`from: parentA` 但该单元与 parentA 逐字节不同）；
 * 2. 只有一个父代真贡献（另一个只是被点名）；
 * 3. 没有 novel 改进（全部单元都是复制）；
 * 4. 只改 `reason`（剥掉 `reason` 后与某个父代完全相等）。
 */
export function verifyCrossoverPayload(input: {
  readonly evolutionV4?: boolean
  readonly child: unknown
  readonly parentA: V3OperatorParent
  readonly parentB: V3OperatorParent
}): string[] {
  const issues: string[] = []
  const child = input.child as Partial<V3CrossoverPayload> | null
  if (child === null || typeof child !== "object") return ["输出不是 JSON 对象"]
  if (child.schema !== V3_CROSSOVER_RESULT_SCHEMA) {
    issues.push(`schema 必须是 ${JSON.stringify(V3_CROSSOVER_RESULT_SCHEMA)}（实为 ${JSON.stringify(child.schema ?? null)}）`)
  }
  const plan = child.plan as unknown
  if (plan === null || typeof plan !== "object") {
    return issues.concat("plan 缺失或不是对象")
  }
  // 树本身：原生 V2 + 非空 intents + 无 script（与 V3 慢环同一判据，不自写一套）
  issues.push(...auditNativeV2Shape(plan).map((issue) => `plan: ${issue}`))
  issues.push(...intentMeshIssues(plan as GamePlanV2).map((issue) => `plan: ${issue}`))
  issues.push(...crossoverNarrowGlobalBackboneIssues(plan, { parentA: input.parentA.plan, parentB: input.parentB.plan }).map((issue) => `plan: ${issue}`))

  const childUnits = planUnitIndex(plan, input.evolutionV4)
  const unitsA = planUnitIndex(input.parentA.plan, input.evolutionV4)
  const unitsB = planUnitIndex(input.parentB.plan, input.evolutionV4)

  // ① 只改 reason：剥掉 reason 后与任一父代相等 ⇒ 拒
  const semanticChild = semanticPlanOf(plan)
  const sameAsA = semanticChild === semanticPlanOf(input.parentA.plan)
  const sameAsB = semanticChild === semanticPlanOf(input.parentB.plan)
  if (sameAsA || sameAsB) {
    issues.push(
      `本树剥掉 reason 后与 ${sameAsA ? "parentA" : "parentB"} 完全相同：crossover 必须改结构，`
        + "只改措辞（reason）不算杂交",
    )
  }

  const provenance = child.provenance as Partial<V3CrossoverProvenance> | undefined
  if (provenance === undefined || typeof provenance !== "object") {
    issues.push("provenance 缺失")
    return issues
  }
  const claims = Array.isArray(provenance.units) ? provenance.units : null
  if (claims === null) {
    issues.push("provenance.units 必须是数组")
    return issues
  }
  const claimedPaths = new Set<string>()
  let fromA = 0
  let fromB = 0
  for (const [index, claim] of claims.entries()) {
    const at = `provenance.units[${index}]`
    const path = typeof claim?.path === "string" ? claim.path : ""
    const from = claim?.from
    if (path.length === 0) {
      issues.push(`${at}.path 缺失`)
      continue
    }
    if (claimedPaths.has(path)) issues.push(`${at}.path=${path} 重复声明`)
    claimedPaths.add(path)
    if (from !== "parentA" && from !== "parentB" && from !== "novel") {
      issues.push(`${at}.from 必须是 parentA/parentB/novel（实为 ${JSON.stringify(from ?? null)}）`)
      continue
    }
    const actual = childUnits.get(path)
    if (actual === undefined) {
      issues.push(`${at}.path=${path} 在本树里不存在（声明了不存在的单元）`)
      continue
    }
    if (from === "novel") continue
    const source = from === "parentA" ? unitsA : unitsB
    const expected = source.get(path)
    if (expected === undefined) {
      issues.push(`${at}.path=${path} 声明来自 ${from}，但 ${from} 没有这个单元`)
      continue
    }
    if (expected !== actual) {
      issues.push(`${at}.path=${path} 声明来自 ${from}，但内容与该父代同路径单元不一致（来源造假）`)
      continue
    }
    if (from === "parentA") fromA += 1
    else fromB += 1
  }
  // ② 声明必须完整：本树每个单元都要被归属
  for (const path of childUnits.keys()) {
    if (!claimedPaths.has(path)) issues.push(`provenance.units 漏报单元 ${path}（必须覆盖本树全部单元）`)
  }
  // ③ 两父都必须真贡献
  if (fromA === 0) issues.push("parentA 只被点名、没有任何单元真正取自它（不是 2 父杂交）")
  if (fromB === 0) issues.push("parentB 只被点名、没有任何单元真正取自它（不是 2 父杂交）")

  // ④ 至少一处 novel 改进，且改进单元必须真的不同于两个父代
  const improvements = Array.isArray(provenance.improvements) ? provenance.improvements : null
  if (improvements === null || improvements.length === 0) {
    issues.push("provenance.improvements 至少要有 1 条（至少一处改进）")
    return issues
  }
  for (const [index, item] of improvements.entries()) {
    const at = `provenance.improvements[${index}]`
    const path = typeof item?.path === "string" ? item.path : ""
    if (path.length === 0) {
      issues.push(`${at}.path 缺失`)
      continue
    }
    if (typeof item?.rationale !== "string" || item.rationale.trim().length < 8) {
      issues.push(`${at}.rationale 必须说明依据（引用具体 F 读数）`)
    }
    if (typeof item?.expectedEffect !== "string" || item.expectedEffect.trim().length === 0) {
      issues.push(`${at}.expectedEffect 必须说明预期落在哪个指标上`)
    }
    const actual = childUnits.get(path)
    if (actual === undefined) {
      issues.push(`${at}.path=${path} 在本树里不存在`)
      continue
    }
    const equalsA = unitsA.get(path) === actual
    const equalsB = unitsB.get(path) === actual
    if (equalsA || equalsB) {
      issues.push(
        `${at}.path=${path} 与 ${equalsA ? "parentA" : "parentB"} 的同路径单元完全相同：`
          + "改进必须是重写过的单元（novel），复制不算改进",
      )
    }
  }

  // ⑤ 公共 TH：必需，且必须过词数/痕迹两道闸（缺了不补空——cycle 要真的记 TH）
  const thoughtSummaryIssue = thinkingHistoryIssue(child.thoughtSummary)
  if (thoughtSummaryIssue !== null) issues.push(`thoughtSummary: ${thoughtSummaryIssue}`)
  return issues
}

// ── 纯判据：MetaInsight（禁树）─────────────────────────────────────────────

export interface V3MetaInsightDirection {
  readonly id: string
  readonly name: string
  readonly rationale: string
  readonly changes: readonly string[]
}

export interface V3MetaInsight {
  readonly schema: typeof V3_META_INSIGHT_SCHEMA
  readonly convergence: V3MetaInsightState
  readonly strongComponents: readonly string[]
  readonly blindSpots: readonly string[]
  readonly directions: readonly V3MetaInsightDirection[]
  readonly publicSummary: string
}

const META_INSIGHT_KEYS = new Set([
  "schema",
  "convergence",
  "strongComponents",
  "blindSpots",
  "directions",
  "publicSummary",
])

/**
 * ME1 的静态判据：严格 `MetaInsight`，**任意深度出现树键即拒**（"禁树"）。
 *
 * 为什么在任意深度查：模型很容易在 `directions[].changes` 里塞半棵树（"把 opening 改成
 * {...}"），那等于绕过"第一步只诊断"的分工。
 */
export function metaInsightIssues(raw: unknown): string[] {
  const issues: string[] = []
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return ["输出必须是 JSON 对象"]
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!META_INSIGHT_KEYS.has(key)) issues.push(`未知键 ${JSON.stringify(key)}（MetaInsight 只接受 ${[...META_INSIGHT_KEYS].join(" / ")}）`)
  }
  // 禁树：任意深度的树键
  const treeHits: string[] = []
  const scan = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => scan(item, `${path}[${index}]`))
      return
    }
    if (value === null || typeof value !== "object") return
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const next = path === "" ? key : `${path}.${key}`
      if ((V3_PLAN_TREE_KEYS as readonly string[]).includes(key)) treeHits.push(next)
      scan(item, next)
    }
  }
  scan(raw, "")
  if (treeHits.length > 0) {
    issues.push(`本步只诊断、不写树：输出里出现了决策树键 ${treeHits.slice(0, 4).join(", ")}${treeHits.length > 4 ? " …" : ""}`)
  }
  if (record.schema !== V3_META_INSIGHT_SCHEMA) {
    issues.push(`schema 必须是 ${JSON.stringify(V3_META_INSIGHT_SCHEMA)}`)
  }
  if (!(V3_META_INSIGHT_STATES as readonly unknown[]).includes(record.convergence)) {
    issues.push(`convergence 必须是 ${V3_META_INSIGHT_STATES.join(" / ")} 之一（实为 ${JSON.stringify(record.convergence ?? null)}）`)
  }
  const listOf = (key: "strongComponents" | "blindSpots"): string[] => {
    const value = record[key]
    if (!Array.isArray(value) || value.length === 0) {
      issues.push(`${key} 必须是非空字符串数组`)
      return []
    }
    const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    if (items.length !== value.length) issues.push(`${key} 里必须都是非空字符串`)
    return items
  }
  listOf("strongComponents")
  listOf("blindSpots")
  const directions = Array.isArray(record.directions) ? record.directions : null
  if (directions === null || directions.length === 0 || directions.length > 4) {
    issues.push("directions 必须是 1–4 条")
  } else {
    const seen = new Set<string>()
    for (const [index, item] of directions.entries()) {
      const at = `directions[${index}]`
      const direction = item as Partial<V3MetaInsightDirection> | null
      const id = typeof direction?.id === "string" ? direction.id.trim() : ""
      if (id.length === 0) issues.push(`${at}.id 必须是非空字符串（后续用它标注来源方向）`)
      else if (seen.has(id)) issues.push(`${at}.id=${id} 重复`)
      else seen.add(id)
      if (typeof direction?.name !== "string" || direction.name.trim().length === 0) issues.push(`${at}.name 必填`)
      if (typeof direction?.rationale !== "string" || direction.rationale.trim().length < 8) {
        issues.push(`${at}.rationale 必须给出依据`)
      }
      const changes = direction?.changes
      if (!Array.isArray(changes) || changes.length === 0) issues.push(`${at}.changes 必须是可执行结构改动（非空数组）`)
    }
  }
  const summary = typeof record.publicSummary === "string" ? record.publicSummary.trim() : ""
  if (summary.length < 120) issues.push("publicSummary 至少 120 字（公开设计说明，不要复述内部推理）")
  return issues
}

// ── 纯判据：insight mapping（原生 V2 / 非 legacy mesh）──────────────────────

export interface V3InsightMappingVariant {
  readonly fromInsight: readonly string[]
  readonly variantNote: string
  readonly plan: GamePlanV2
  /** 该变体的公共 TH（200–300 计量词）；持久化进产物 `thoughtSummary`（缺则不补） */
  readonly thoughtSummary: string
}

export interface V3InsightMappingPayload {
  readonly schema: typeof V3_INSIGHT_MAPPING_SCHEMA
  readonly variants: readonly V3InsightMappingVariant[]
}

/** legacy mesh 的标记键（V2 的意图网是 `intents`，旧网用 nodes/edges） */
const LEGACY_MESH_KEYS = ["nodes", "edges"] as const

/**
 * ME2 的静态判据：1–2 棵**原生 V2**，互不相同、都与 `h*` 不同，且落实了 insight 方向。
 *
 * "不是 legacy mesh"的判据是**结构键**：出现 `nodes` / `edges` 即拒；同时要求 `intents`
 * 非空（空 mesh 等于没重写）与无 `script`（本臂 optionSequences 恒 off）。
 */
export function insightMappingIssues(input: {
  readonly payload: unknown
  readonly insight: V3MetaInsight
  readonly hStar: V3OperatorParent | null
}): string[] {
  const issues: string[] = []
  const payload = input.payload as Partial<V3InsightMappingPayload> | null
  if (payload === null || typeof payload !== "object") return ["输出必须是 JSON 对象"]
  if (payload.schema !== V3_INSIGHT_MAPPING_SCHEMA) {
    issues.push(`schema 必须是 ${JSON.stringify(V3_INSIGHT_MAPPING_SCHEMA)}`)
  }
  const variants = Array.isArray(payload.variants) ? payload.variants : null
  if (variants === null || variants.length === 0 || variants.length > 2) {
    return issues.concat("variants 必须是 1–2 棵（ME2 只产出 1–2 个新架构）")
  }
  const insightIds = new Set(input.insight.directions.map((direction) => direction.id))
  const semanticOf: string[] = []
  for (const [index, item] of variants.entries()) {
    const at = `variants[${index}]`
    const variant = item as Partial<V3InsightMappingVariant> | null
    const plan = variant?.plan as unknown
    if (plan === null || typeof plan !== "object") {
      issues.push(`${at}.plan 缺失或不是对象`)
      continue
    }
    issues.push(...auditNativeV2Shape(plan).map((issue) => `${at}.plan: ${issue}`))
    issues.push(...intentMeshIssues(plan as GamePlanV2).map((issue) => `${at}.plan: ${issue}`))
    const record = plan as Record<string, unknown>
    for (const key of LEGACY_MESH_KEYS) {
      if (record[key] !== undefined) {
        issues.push(`${at}.plan.${key} 是 legacy mesh 结构：V3 只接受原生 V2 意图网（intents）`)
      }
    }
    const fromInsight = variant?.fromInsight
    if (!Array.isArray(fromInsight) || fromInsight.length === 0) {
      issues.push(`${at}.fromInsight 必须至少标注一条 directions[].id`)
    } else {
      for (const id of fromInsight) {
        if (typeof id !== "string" || !insightIds.has(id)) {
          issues.push(`${at}.fromInsight 里的 ${JSON.stringify(id)} 不在 insight.directions 中`)
        }
      }
    }
    if (typeof variant?.variantNote !== "string" || variant.variantNote.trim().length < 8) {
      issues.push(`${at}.variantNote 必须说明结构改动（不是措辞改动）`)
    }
    const thoughtIssue = thinkingHistoryIssue(variant?.thoughtSummary)
    if (thoughtIssue !== null) issues.push(`${at}.thoughtSummary: ${thoughtIssue}`)
    semanticOf.push(semanticPlanOf(plan))
  }
  // 变体两两不同（剥掉 reason 后）
  for (let i = 0; i < semanticOf.length; i++) {
    for (let j = i + 1; j < semanticOf.length; j++) {
      if (semanticOf[i] === semanticOf[j]) {
        issues.push(`variants[${i}] 与 variants[${j}] 剥掉 reason 后完全相同：两棵必须是不同架构`)
      }
    }
  }
  // 与 h* 必须结构不同
  if (input.hStar !== null) {
    const hStarSemantic = semanticPlanOf(input.hStar.plan)
    for (let index = 0; index < semanticOf.length; index++) {
      if (semanticOf[index] === hStarSemantic) {
        issues.push(`variants[${index}] 剥掉 reason 后与 h* 完全相同：ME2 要产出新架构，不是复制最优树`)
      }
    }
  }
  return issues
}


/**
 * 把 ME2 的整包错误清单按**候选**归位（下标 = `variants[i]`）。
 *
 * Tool 臂每候选各有一份 COR 预算，所以"哪一棵坏了"必须可判：以 `insightMappingIssues`
 * 已有的前缀 `variants[i]` 归位；其余（schema / 数量 / 与 h* 雷同一类的整包问题）
 * 记 payload 级，由第一棵还有余额的候选承担那次修错。
 *
 * Mental 臂只传 `candidateCount = 1` ⇒ 全部问题落在同一桶，行为与旧的扁平清单一致。
 */
function splitInsightIssues(
  _payload: Record<string, unknown>,
  issues: readonly string[],
  candidateCount: number,
): V3CorrectionValidation {
  const payloadIssues: string[] = []
  const candidateIssues: string[][] = Array.from({ length: Math.max(1, candidateCount) }, () => [])
  for (const issue of issues) {
    const matched = /^variants\[(\d+)\]/.exec(issue)
    if (matched !== null) {
      const index = Number(matched[1])
      if (index >= 0 && index < candidateIssues.length) {
        candidateIssues[index]!.push(issue)
        continue
      }
    }
    payloadIssues.push(issue)
  }
  return { payloadIssues, candidateIssues }
}

// ── 提示词加载与拼装 ──────────────────────────────────────────────────────

function loadPrompt(name: "v3-me-crossover" | "v3-me-meta-insight" | "v3-me-insight-mapping"): string {
  return readFileSync(fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)), "utf-8").replace(/\r\n/g, "\n").trim()
}

/** 提示词本体（缺省从 `prompts/v3-me-*.md` 读；调用方可覆盖） */
export interface V3OperatorPrompts {
  readonly crossover: string
  readonly metaInsight: string
  readonly insightMapping: string
}

/**
 * 提示词本体。
 *
 * `toolArm = false`（缺省 = Mental）⇒ 逐字节就是三段已验收提示词本体，**不拼接任何东西**；
 * `toolArm = true` ⇒ 在 crossover 与 ME2 两段后面追加 `prompts/v3-me-*-tool.md` 的
 * **Tool 专用增量**（沙盒协议、预算、纪律）。三段 Mental 提示词的字节因此永不变，
 * ME1（`metaInsight`）**不追加**：Tool 臂的第一步也只能读压缩历史，不许有工具提示。
 */
export function defaultV3OperatorPrompts(options: { readonly toolArm?: boolean; readonly evolutionV4?: boolean } = {}): V3OperatorPrompts {
  const crossover = loadPrompt("v3-me-crossover")
  const metaInsight = loadPrompt("v3-me-meta-insight")
  const insightMapping = loadPrompt("v3-me-insight-mapping")
  if (options.evolutionV4) {
    return { crossover: `${crossover}\n\n${v4PopulationOperatorAddendum()}`, metaInsight, insightMapping: `${insightMapping}\n\n${V4_TACTICAL_SURFACE}` }
  }
  if (options.toolArm !== true) return { crossover, metaInsight, insightMapping }
  return {
    crossover: `${crossover}\n\n${loadToolAddendum("v3-me-crossover-tool")}`,
    metaInsight,
    insightMapping: `${insightMapping}\n\n${loadToolAddendum("v3-me-insight-mapping-tool")}`,
  }
}

function loadToolAddendum(name: "v3-me-crossover-tool" | "v3-me-insight-mapping-tool"): string {
  return readFileSync(fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)), "utf-8")
    .replace(/\r\n/g, "\n")
    .trim()
}

/** crossover 的 user 消息：只给两个父代树 + 各自 F 读数（不含对手/池/参照） */
export function crossoverUserMessage(input: {
  readonly parentA: V3OperatorParent
  readonly parentB: V3OperatorParent
}): string {
  return [
    "## parentA",
    `planId: ${input.parentA.planId}`,
    ...(input.parentA.readings !== undefined ? [`F 读数: ${input.parentA.readings}`] : ["F 读数: （未提供）"]),
    "```json",
    stableStringify(input.parentA.plan),
    "```",
    "",
    "## parentB",
    `planId: ${input.parentB.planId}`,
    ...(input.parentB.readings !== undefined ? [`F 读数: ${input.parentB.readings}`] : ["F 读数: （未提供）"]),
    "```json",
    stableStringify(input.parentB.plan),
    "```",
  ].join("\n")
}

/** ME1 的 user 消息：**只有**压缩历史（结构化，不含原始思维链） */
export function metaInsightUserMessage(compressedHistory: string): string {
  return ["## compressedHistory", "```text", compressedHistory.trim(), "```"].join("\n")
}

/** ME2 的 user 消息：**只有** insight + 己方完整卡面 + h*（三者之外一律不给） */
export function insightMappingUserMessage(input: {
  readonly insight: V3MetaInsight
  readonly ownCardFaces: string
  readonly hStar: V3OperatorParent | null
}): string {
  const parts = [
    "## insight（上一步的 MetaInsight）",
    "```json",
    stableStringify(input.insight),
    "```",
    "",
    "## ownCardFaces（己方卡组完整卡面）",
    input.ownCardFaces.trim(),
    "",
    "## h*（当前全局最优树；null = 无）",
  ]
  if (input.hStar === null) parts.push("null")
  else parts.push(
    `planId: ${input.hStar.planId}`,
    `F 读数: ${input.hStar.readings ?? "（未提供）"}`,
    "```json",
    stableStringify(input.hStar.plan),
    "```",
  )
  return parts.join("\n")
}

// ── COR=2 静态修错循环 ────────────────────────────────────────────────────

/**
 * Try to split a trimmed string into >=2 top-level concatenated JSON plain objects
 * (e.g. `{"action":"sandbox",...}{"action":"sandbox",...}` or `{sandbox}{schema}`).
 * Returns `null` if any syntax error, non-object token, array, trailing garbage,
 * or fewer than 2 objects is encountered.
 */
export function splitConcatenatedJsonObjects(text: string): Record<string, unknown>[] | null {
  const objects: Record<string, unknown>[] = []
  const n = text.length
  let i = 0
  while (i < n) {
    while (i < n && /\s/.test(text[i]!)) i += 1
    if (i >= n) break
    if (text[i] !== "{") return null
    const start = i
    let depth = 0
    let inString = false
    let escape = false
    for (; i < n; i += 1) {
      const ch = text[i]!
      if (inString) {
        if (escape) escape = false
        else if (ch === "\\") escape = true
        else if (ch === "\"") inString = false
        continue
      }
      if (ch === "\"") inString = true
      else if (ch === "{") depth += 1
      else if (ch === "}") {
        depth -= 1
        if (depth === 0) {
          i += 1
          break
        }
      }
    }
    if (depth !== 0 || inString) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(text.slice(start, i)) as unknown
    } catch {
      return null
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null
    objects.push(parsed as Record<string, unknown>)
  }
  return objects.length >= 2 ? objects : null
}

type ParsedJsonOutcome =
  | { readonly kind: "single"; readonly payload: Record<string, unknown> }
  | { readonly kind: "concat"; readonly objects: readonly Record<string, unknown>[] }

function parseJsonObjectOrConcat(content: string, operator: V3OperatorName, finishReason?: string): ParsedJsonOutcome {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(content)
  const text = (fenced?.[1] ?? content).trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    if (finishReason !== "length") {
      const objects = splitConcatenatedJsonObjects(text)
      if (objects !== null) return { kind: "concat", objects }
    }
    throw new V3OperatorError(
      "invalid-json",
      `${operator}: 模型输出不是合法 JSON（${error instanceof Error ? error.message : String(error)}；finishReason=${finishReason ?? "unknown"}${finishReason === "length" ? "，输出被截断；不接受残缺 JSON" : ""}）`,
      { operator, cause: error },
    )
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new V3OperatorError("invalid-json", `${operator}: 顶层必须是 JSON 对象`, { operator })
  }
  return { kind: "single", payload: parsed as Record<string, unknown> }
}

function parseJsonObject(content: string, operator: V3OperatorName, finishReason?: string): Record<string, unknown> {
  const outcome = parseJsonObjectOrConcat(content, operator, finishReason)
  if (outcome.kind === "concat") {
    throw new V3OperatorError(
      "invalid-json",
      `${operator}: 单轮输出了 ${outcome.objects.length} 个拼接 JSON 对象（每轮只允许输出单个 JSON 对象）`,
      { operator },
    )
  }
  return outcome.payload
}

/** 一次算子调用的**真实修错账**（进产物 `enhancements`，供报告与共享历史归因） */
export interface V3OperatorCorrectionCounts {
  /** LLM 调用次数（1 = 一次过） */
  readonly attempts: number
  /** 真实的静态修复轮数（把不合格输出打回并真的重新生成） */
  readonly repairs: number
  /** 按候选计的静态修复轮数（crossover 恒长度 1；ME2 = 候选数） */
  readonly repairsByCandidate: readonly number[]
  /** 沙盒调用次数（Mental 臂恒 0） */
  readonly sandboxCalls: number
  /** 被拒的沙盒请求数（越权载荷 / 非法轮数 / 预算耗尽 / 本臂无模拟） */
  readonly sandboxRefused: number
  /** Accepted read-only E_r queries (present when the telemetry pool is enabled). */
  readonly telemetryCalls?: number
}

/** 校验结果：payload 级 + 每候选级（下标 = 候选序号；单候选算子恒长度 1） */
export interface V3CorrectionValidation {
  readonly payloadIssues: readonly string[]
  readonly candidateIssues: readonly (readonly string[])[]
}

export interface V3CorrectionLoopResult {
  readonly payload: Record<string, unknown>
  readonly counts: V3OperatorCorrectionCounts
}

/** 沙盒命令的识别：模型这一轮是在**要工具**而不是在给产物 */
function sandboxActionOf(payload: Record<string, unknown>): string | null {
  const action = payload.action
  return typeof action === "string" && SANDBOX_ACTIONS.has(action) ? action : null
}

/**
 * 跑一次"问 → 判据 → 回注错误再问"的循环。
 *
 * 三条预算，互不挪用：
 * - **静态修错**按候选独立计（`budgets[i]`）：Tool 臂每候选 COR=2，一棵坏不拖累另一棵；
 * - **沙盒调用**独立计（`sandboxBudget`）：试跑不占静态修错额度，否则"试一次就少改一次"；
 * - **总调用次数** = `1 + Σbudgets + sandboxBudget`，结构上封死（不会无限重问）。
 *
 * Mental 臂（`budgets = [repairs]`、`sandboxBudget = 0`）的总次数 = `1 + repairs`、
 * 文案与旧实现逐字一致 ⇒ 成本不变。
 *
 * 回注内容只有判据错误句子与沙盒结论，**不带**上一轮模型原文、不带对手/池数据。
 */
async function runCorrectionLoop(input: {
  readonly operator: V3OperatorName
  readonly system: string
  readonly user: string
  readonly model: V3ActorModel
  readonly temperature: number
  readonly llm: V3OperatorLlmPort
  /**
   * 每子代的**修错总预算**（静态修错与沙盒回合共用；`[repairs]` = 单候选共享）。
   *
   * 这是"额外机会总数"的唯一来源：一个子代最多被回注 `budgets[i]` 次，无论那些回合
   * 是"打回重写"还是"用工具试跑"。因此总调用次数上界 = `1 + Σbudgets`。
   */
  readonly budgets: readonly number[]
  readonly sandbox?: V3OperatorSandboxContext
  /** 试跑审计收集器（Tool 臂；算子把它落到候选目录的 `sandbox-audit.json`） */
  readonly audits?: V3OperatorSandboxAudit[]
  readonly validate: (payload: Record<string, unknown>) => V3CorrectionValidation
  /** 调度层提供时逐次记录模型调用元数据；不改变任何内容判据。 */
  readonly transcript?: V3OperatorTranscriptRecord[]
}): Promise<V3CorrectionLoopResult> {
  const initialUser = input.user
  let user = initialUser
  let lastIssues: string[] = []
  const repairsByCandidate = input.budgets.map(() => 0)
  const budgetSum = input.budgets.reduce((sum, value) => sum + value, 0)
  // 额外机会总数 = Σ每子代 COR；沙盒回合在下面从同一份预算里扣，不另开额度
  const pools = resolveOperatorPools(input.sandbox?.port)
  const probPool = pools.find((p) => p.pool === "prob")
  const telemetryPool = pools.find((p) => p.pool === "telemetry")
  const rulePool = pools.find((p) => p.pool === "rule")
  const poolUsed = new Map<V3OperatorToolPool, number>()
  const extraProbBudget = probPool?.maxCalls ?? 0
  const extraTelemetryBudget = telemetryPool?.maxCalls ?? 0
  const baseRuleMax = input.budgets[0] ?? 0
  const extraRuleBonus = baseRuleMax > 0 && rulePool && rulePool.maxCalls > baseRuleMax ? rulePool.maxCalls - baseRuleMax : 0
  const maxAttempts = budgetSum + 1 + extraProbBudget + extraTelemetryBudget + extraRuleBonus
  let sandboxCalls = 0
  let sandboxRefused = 0
  /**
   * 试跑计费的轮转游标。
   *
   * 一条回复里的多次试跑并不天然归属某一棵候选，若一律记到第 0 棵，双产物时
   * 第 1 棵会被活活饿死（"一方吃掉另一方 COR"）。所以按游标轮转，**只落在还有余额的
   * 候选**上；静态修错仍然记到"真正失败的那一棵"（那是语义上确定的归属）。
   */
  let sandboxCursor = 0
  const firstFeedbackCheckpoint = (attempt: number): readonly string[] =>
    attempt === 1 ? [
      ...(probPool !== undefined ? ["", V3_OPERATOR_PROB_CHECKPOINT] : []),
      ...(telemetryPool !== undefined ? ["", V3_OPERATOR_TELEMETRY_TOOL_SECTION] : []),
    ] : []
  const chargeSandbox = (): number => {
    for (let step = 0; step < repairsByCandidate.length; step++) {
      const index = (sandboxCursor + step) % repairsByCandidate.length
      if (repairsByCandidate[index]! < input.budgets[index]!) {
        sandboxCursor = (index + 1) % repairsByCandidate.length
        repairsByCandidate[index] = repairsByCandidate[index]! + 1
        return index
      }
    }
    return -1
  }
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let reply: V3OperatorLlmReply
    try {
      reply = await input.llm({
        system: input.system,
        user,
        role: input.model.role,
        model: input.model.model,
        maxTokens: input.model.maxTokens,
        temperature: input.temperature,
      })
    } catch (error) {
      // 端口自己的错误（缺映射/凭证、能力拒绝）必须原样上抛：伪装成 llm-unavailable 会掩盖配置问题
      if (error instanceof V3OperatorError) throw error
      throw new V3OperatorError(
        "llm-unavailable",
        `${input.operator}: LLM 调用失败（${error instanceof Error ? error.message : String(error)}）`,
        { operator: input.operator, attempts: attempt, cause: error },
      )
    }
    input.transcript?.push({
      turn: attempt,
      command: input.operator,
      raw: reply.content,
      ...(reply.usage !== undefined ? { usage: reply.usage } : {}),
      ...(reply.finishReason !== undefined ? { finishReason: reply.finishReason } : {}),
      ...(reply.model !== undefined ? { model: reply.model } : {}),
    })
    let payload: Record<string, unknown>
    let concatNotice: string | null = null
    try {
      const outcome = parseJsonObjectOrConcat(reply.content, input.operator, reply.finishReason)
      if (outcome.kind === "concat") {
        const first = outcome.objects[0]!
        if (sandboxActionOf(first) !== null && input.sandbox !== undefined) {
          payload = first
          concatNotice = `注意：上一轮输出了 ${outcome.objects.length} 个拼接 JSON 对象，系统仅处理了第 1 个工具请求并忽略了后续对象；每轮回复只能输出单个 JSON 对象。`
        } else {
          const canRepair = attempt < maxAttempts && repairsByCandidate.some((used, index) => used < input.budgets[index]!)
          if (!canRepair) {
            throw new V3OperatorError(
              "invalid-json",
              `${input.operator}: 单轮输出了 ${outcome.objects.length} 个拼接 JSON 对象（每轮只允许输出单个 JSON 对象）`,
              { operator: input.operator, attempts: attempt },
            )
          }
          const chargeIdx = repairsByCandidate.findIndex((used, index) => used < input.budgets[index]!)
          if (chargeIdx >= 0) repairsByCandidate[chargeIdx] = repairsByCandidate[chargeIdx]! + 1
          const msg = `单轮输出了 ${outcome.objects.length} 个拼接 JSON 对象（每轮只允许输出单个 JSON 对象）`
          lastIssues = [msg]
          user = [
            initialUser,
            "",
            `## JSON 协议错误（第 ${attempt} 次，共 ${maxAttempts} 次机会）`,
            `- ${msg}`,
            ...firstFeedbackCheckpoint(attempt),
            "",
            "每轮回复只能输出单个合法 JSON 对象，请重新给出。",
          ].join("\n")
          continue
        }
      } else {
        payload = outcome.payload
      }
    } catch (error) {
      if (error instanceof V3OperatorError) throw error.withTranscript(input.transcript ?? [])
      throw error
    }

    // ① 沙盒命令：本臂有端口的才执行；否则作为一条静态错误回注（不静默丢弃）
    const action = sandboxActionOf(payload)
    if (action !== null) {
      const requestedTool = typeof payload.tool === "string" ? payload.tool : ""
      const matchedPool = findPoolSpecForTool(pools, requestedTool)
      const isSplitProbOrExtended = matchedPool !== null && (matchedPool.pool === "prob" || matchedPool.pool === "telemetry" || (baseRuleMax > 0 && matchedPool.pool === "rule" && matchedPool.maxCalls > baseRuleMax))
      const usedInPool = matchedPool ? (poolUsed.get(matchedPool.pool) ?? 0) : 0
      const budgetExhausted = isSplitProbOrExtended
        ? usedInPool >= matchedPool!.maxCalls
        : repairsByCandidate.every((used, index) => used >= input.budgets[index]!)
      const refusal = await sandboxRefusalOf({
        operator: input.operator,
        action,
        payload,
        sandbox: input.sandbox,
        budgetExhausted,
      })
      if (refusal !== null) {
        sandboxRefused += 1
        lastIssues = [refusal]
        if (attempt === maxAttempts) break
        user = [
          initialUser,
          "",
          `## 沙盒请求被拒（第 ${attempt} 次）`,
          `- ${refusal}`,
          ...(concatNotice !== null ? ["", concatNotice] : []),
          ...firstFeedbackCheckpoint(attempt),
          "",
          "不要请求模拟，直接给出符合契约的 JSON。",
        ].join("\n")
        continue
      }
      let sandboxText: string
      const chargeTarget = repairsByCandidate.findIndex((used, index) => used < input.budgets[index]!)
      const budgetForFeedback = isSplitProbOrExtended && matchedPool
        ? { used: usedInPool + 1, max: matchedPool.maxCalls }
        : chargeTarget < 0
          ? { used: 1, max: 1 }
          : { used: repairsByCandidate[chargeTarget]! + 1, max: input.budgets[chargeTarget]! }
      try {
        const executed = await input.sandbox!.port.run({
          command: { ...sandboxCommandOf(payload), ...(matchedPool ? { pool: matchedPool.pool } : {}) },
          draft: matchedPool?.allowPreDraft ? (input.sandbox!.draft ?? null) : input.sandbox!.draft,
          turn: attempt,
          budget: budgetForFeedback,
        })
        sandboxCalls += 1
        if (matchedPool) poolUsed.set(matchedPool.pool, usedInPool + 1)
        if (!isSplitProbOrExtended) chargeSandbox()
        if (executed.audit !== undefined) input.audits?.push(executed.audit)
        sandboxText = executed.text
      } catch (error) {
        // 引擎侧拒绝（越权载荷 / 非法轮数 / 牌表不符）也是一条可回注的静态错误
        sandboxRefused += 1
        const message = error instanceof Error ? error.message : String(error)
        lastIssues = [message]
        if (attempt === maxAttempts) break
        user = [
          initialUser,
          "",
          `## 沙盒请求被拒（第 ${attempt} 次）`,
          `- ${message}`,
          ...(concatNotice !== null ? ["", concatNotice] : []),
          ...firstFeedbackCheckpoint(attempt),
          "",
          "不要请求越权内容，直接给出符合契约的 JSON。",
        ].join("\n")
        continue
      }
      if (attempt === maxAttempts) {
        lastIssues = ["沙盒调用占满了全部修错轮次：下一步必须直接产出最终 JSON"]
        break
      }
      user = [
        initialUser,
        "",
        "## 沙盒结果（受控；只作静态事实，不是对手隐私）",
        sandboxText,
        ...(concatNotice !== null ? ["", concatNotice] : []),
        ...firstFeedbackCheckpoint(attempt),
        "",
        "据此修正后给出符合契约的 JSON。",
      ].join("\n")
      continue
    }

    // ② 静态判据：payload 级 + 每候选级
    const validation = input.validate(payload)
    const allIssues = [...validation.payloadIssues, ...validation.candidateIssues.flat()]
    if (allIssues.length === 0) {
      return {
        payload,
        counts: {
          attempts: attempt,
          repairs: repairsByCandidate.reduce((sum, value) => sum + value, 0),
          repairsByCandidate: [...repairsByCandidate],
          sandboxCalls,
          sandboxRefused,
          ...(telemetryPool !== undefined ? { telemetryCalls: poolUsed.get("telemetry") ?? 0 } : {}),
        },
      }
    }
    lastIssues = allIssues
    // ③ 这笔修错记在**第一个还有余额的失败候选**上（payload 级问题记到候选 0）
    const failingIndex = validation.candidateIssues.findIndex(
      (issues, index) => issues.length > 0 && repairsByCandidate[index]! < input.budgets[index]!,
    )
    const chargedIndex = validation.payloadIssues.length > 0
      ? repairsByCandidate.findIndex((used, index) => used < input.budgets[index]!)
      : failingIndex
    if (chargedIndex < 0) break
    repairsByCandidate[chargedIndex] = repairsByCandidate[chargedIndex]! + 1
    if (attempt === maxAttempts) break
    user = [
      initialUser,
      "",
      `## 静态判据未通过（第 ${attempt} 次，共 ${maxAttempts} 次机会）`,
      ...allIssues.map((issue) => `- ${issue}`),
      ...firstFeedbackCheckpoint(attempt),
      "",
      "只修这些点，保持既有正确部分；仍然只输出 JSON。",
    ].join("\n")
  }
  throw new V3OperatorError(
    "static-check-failed",
    `${input.operator}: 连续 ${maxAttempts} 次未通过静态判据（COR=${input.budgets[0] ?? 0}）\n`
      + lastIssues.map((issue) => `  - ${issue}`).join("\n"),
    { operator: input.operator, issues: lastIssues, attempts: maxAttempts, transcript: input.transcript },
  )
}

/** 沙盒命令的结构读取（语义校验在引擎侧；这里只挑出官方工具与原始请求） */
function sandboxCommandOf(payload: Record<string, unknown>): V3OperatorSandboxCommand {
  const tool = payload.tool
  return {
    tool: (typeof tool === "string" ? tool : "") as V3OperatorSandboxTool,
    request: payload,
  }
}

/**
 * 沙盒请求的拒绝理由（`null` = 可以执行）。
 *
 * 四类拒绝：本臂没有端口（Mental）/ 工具不在白名单 / 预算耗尽 / 动作名不是 `sandbox`。
 * 全部作为**一条静态错误**回注，让模型知道边界在哪，而不是静默丢掉这一轮。
 */
async function sandboxRefusalOf(input: {
  readonly operator: V3OperatorName
  readonly action: string
  readonly payload: Record<string, unknown>
  readonly sandbox: V3OperatorSandboxContext | undefined
  /** 所有子代的 COR 都用完了（沙盒回合与静态修错共用同一份预算） */
  readonly budgetExhausted: boolean
}): Promise<string | null> {
  if (input.sandbox === undefined) {
    return `${input.action}: 本臂（Mental）没有沙盒模拟：不要请求执行模拟，用静态读数和卡面推理代替`
  }
  const activePools = resolveOperatorPools(input.sandbox.port)
  const registeredTools = activePools.flatMap((p) => p.tools)
  if (input.action !== SANDBOX_ACTION) {
    return `${input.action}: 沙盒协议只接受 action="sandbox"（工具名放 tool 字段：${registeredTools.join(" / ")}）`
  }
  const tool = input.payload.tool
  if (typeof tool !== "string" || !registeredTools.includes(tool)) {
    return `沙盒工具 ${JSON.stringify(tool ?? null)} 不是官方工具或未被本端口注册（可用：${registeredTools.join(" / ") || "（空）"}）`
  }
  const matchedPool = findPoolSpecForTool(activePools, tool)
  if (matchedPool?.pool === "prob") {
    const probParsed = parseV3ProbCommand(input.payload)
    if (!probParsed.ok) {
      return `概率工具请求不合法：${probParsed.issues.join("；")}`
    }
    if (input.budgetExhausted) {
      return `概率工具预算已用尽（probCalls=${matchedPool.maxCalls}）：下一步请使用规则干跑或直接产出最终 JSON`
    }
    return null
  }
  if (matchedPool?.pool === "telemetry") {
    const parsed = parseV3TelemetryCommand(input.payload)
    if (!parsed.ok) return `遥测工具请求不合法：${parsed.issues.join("；")}`
    if (input.budgetExhausted) return `遥测工具预算已用尽（telemetryCalls=${matchedPool.maxCalls}）：下一步请使用规则干跑或直接产出最终 JSON`
    return null
  }
  // 形状闸：**先**用引擎的请求校验点名越权载荷（读文件 / 读状态 / 非法轮数），
  // 再查预算——否则一个恶意载荷会拿到"预算已用尽"这种掩盖真因的答复。
  const shapeIssues = v3RuleSandboxRequestIssues(input.payload)
  if (shapeIssues.length > 0) {
    return `沙盒请求不合法：${shapeIssues.map((issue) => ` ${issue}`).join("；")}`
  }
  if (input.budgetExhausted) {
    const limit = matchedPool?.maxCalls ?? V3_OPERATOR_SANDBOX_CALLS
    return `修错预算已用尽（COR=${limit}）：`
      + "下一步必须直接产出最终 JSON"
  }
  return null
}


/**
 * 把一次算子调用的试跑记录折成**离线可读**的旁档。
 *
 * 形状 = CLI 侧同一份 `v3-sandbox-correction/1` 日志（`{schema, records, breaks, repairEvidence}`），
 * 因此 `auditV3ToolArm` 可以直接读，`auditV3SandboxRepairs` 的三条判据也不必在这里重写：
 * 1. 两次调用都**实际执行**（被拒的没有读数，不参与）；
 * 2. `scenario` 相等（工具 + 版本 + 轮数 + 有序步序 + 手牌/骰面；**不含草稿**）；
 * 3. 前一次某一拍失败（且不是 `engine_limit`），后一次**同一拍**通过，且两次
 *    `draftDigest` **不同**（草稿确实改过——同稿重跑通过不算修复）。
 *
 * 不记原始环境：没有路径、没有 env、没有 state dump。
 */
export function buildSandboxAuditFile(records: readonly V3OperatorSandboxAudit[]): {
  readonly schema: "v3-sandbox-correction/1"
  readonly records: readonly V3OperatorSandboxAudit[]
  readonly repairEvidence: ReturnType<typeof auditV3SandboxRepairs>
} {
  return {
    schema: "v3-sandbox-correction/1",
    records,
    repairEvidence: auditV3SandboxRepairs(records),
  }
}

// ── 产物契约（与调度方的 `V3PopArtifact` 对齐）─────────────────────────────

/** 产物来源算子（写进 artifact，供共享历史与报告归因） */
export type V3PopMechanism = "crossover" | "insight-mapping" | "mutation"

/**
 * 一个种群候选的**产物契约**（调度方按这个形状消费；本模块负责落盘并回填）。
 *
 * - `dir`：该候选独占的干净目录（stage 预留语义：已存在即拒）；
 * - `portfolio`：General-only 的 `PlanPortfolioV1` manifest（`singles: []`，可被生产 loader 装载）；
 * - `behaviorId`：`v3BehaviorId([{route:"general", plan}])`（与 cycle 的"同 behaviorId 不比较"同源）；
 * - `mechanism`：由哪个算子产出；
 * - `summary`：可选人读摘要（不含隐私面）。
 */
export interface V3PopArtifact {
  readonly dir: string
  readonly portfolio: string
  readonly behaviorId: string
  readonly plan: GamePlanV1 | GamePlanV2
  readonly mechanism: V3PopMechanism
  readonly summary?: string
  /**
   * 额外增强字段（进产物不进判据）：本算子在这里挂 `correction`（真实修错账），
   * 落盘为候选目录下的 `correction.json`，供报告与共享历史归因。
   */
  readonly enhancements?: Readonly<Record<string, unknown>>
}

/** 参与杂交 / 作为 `h*` 的父代（`plan` 已装载；`readings` 是 F 读数摘要） */
export interface V3PopParent {
  readonly planId: string
  readonly plan: GamePlanV1 | GamePlanV2
  readonly readings?: string
}

/**
 * `crossover` 的调度入参（**与调度方 V3PopArtifact 承包**）。
 *
 * `trainingDirsByParent` 是"每个父代在本代 E_r 上的证据目录"：本模块**只**拿它去算读数摘要，
 * 目录本身**不进提示词**（"可用证据摘要而不公开完整父文件目录"）。摘要来源三选一：
 * `summariesByParent`（调用方已算好）> `evidenceSummary` 端口（由编排层接 loader）>
 * `parent.readings`；三者都没有 ⇒ `missing-readings`（盲杂交不接受）。
 */
export interface V3PopCrossoverInput {
  readonly generation: number
  readonly neRound: number
  /** 恰好两个父代 */
  readonly parents: readonly V3PopParent[]
  readonly outDir: string
  readonly trainingDirsByParent?: Readonly<Record<string, readonly string[]>>
  readonly summariesByParent?: Readonly<Record<string, string>>
}

/** `metaInsight` 的调度入参：**只有**压缩历史（TH/F/ERR/h*），不写树 */
export interface V3PopMetaInsightInput {
  readonly generation: number
  readonly history: string
  readonly outDir: string
}

/** `metaInject` 的调度入参：**禁止** trainingDirs（ME2 不读证据、不做模拟） */
export interface V3PopMetaInjectInput {
  readonly generation: number
  readonly insight: V3MetaInsight
  readonly best: V3PopParent | null
  /** 期望的变体数（1–2） */
  readonly count: 1 | 2
  readonly outDir: string
}

/** `metaInsight` 的返回：收敛判定 + 结构化结论 + 侧档路径 */
export interface V3PopInsightResult {
  readonly convergence: V3MetaInsightState
  readonly insight: V3MetaInsight
  /** 落盘的侧档（`<outDir>/meta-insight.g<generation>.json`） */
  readonly path: string
  readonly attempts: number
  /** 真实修错账（ME1 恒无沙盒调用：`sandboxCalls = 0`） */
  readonly counts?: V3OperatorCorrectionCounts
}

/** General 层专属判据：种群候选只演化 General（牌组/版本/对手假设必须与臂一致） */
export function generalLayerIssues(plan: unknown, expected: { deckCode: string; gameVersion: string }): string[] {
  const issues = auditNativeV2Shape(plan)
  issues.push(...intentMeshIssues(plan as GamePlanV2))
  if (plan === null || typeof plan !== "object") return issues.concat("plan 不是对象")
  const context = (plan as { context?: unknown }).context
  if (context === null || typeof context !== "object") return issues.concat("plan.context 缺失")
  const ctx = context as { deckCode?: unknown; gameVersion?: unknown; opponent?: { kind?: unknown } }
  if (ctx.deckCode !== expected.deckCode) {
    issues.push(`plan.context.deckCode 与本臂己方牌组不一致（产物不是本臂的 General 层）`)
  }
  if (ctx.gameVersion !== expected.gameVersion) {
    issues.push(`plan.context.gameVersion 是 ${JSON.stringify(ctx.gameVersion ?? null)}，本臂钉住 ${JSON.stringify(expected.gameVersion)}`)
  }
  if (ctx.opponent?.kind !== "unknown_deck") {
    issues.push(`General 层的 context.opponent.kind 必须是 unknown_deck（实为 ${JSON.stringify(ctx.opponent?.kind ?? null)}）`)
  }
  return issues
}

export const DEFAULT_V3_POP_PREDICTIONS = {
  winRateEstimate: 0.5,
  expectedRounds: 5,
  confidence: 0.5,
  keyThreats: [] as string[],
} as const

export const DEFAULT_V3_POP_FALLBACK = {
  policy: "conservative",
} as const

/** 补齐模型无需自行计算的产物元数据，并始终以行为内容重算 planId。 */
export function normalizeV3PopArtifactPlan(
  plan: GamePlanV1 | GamePlanV2,
  options: {
    author?: string
    createdAt?: string
    parentPlanId?: string | null
    context?: GamePlanV1["context"]
    predictions?: GamePlanV1["predictions"]
    fallback?: GamePlanV1["fallback"]
  } = {},
): GamePlanV1 | GamePlanV2 {
  const raw = plan as GamePlanV1 & {
    createdAt?: unknown
    author?: unknown
    parentPlanId?: unknown
    context?: unknown
    predictions?: unknown
    fallback?: unknown
  }
  const context = options.context === undefined
    ? raw.context
    : { ...options.context, ...(raw.context !== null && typeof raw.context === "object" && !Array.isArray(raw.context) ? raw.context : {}) }
  const predictions = raw.predictions !== undefined
    ? raw.predictions
    : options.predictions ?? {
        ...DEFAULT_V3_POP_PREDICTIONS,
        keyThreats: [...DEFAULT_V3_POP_PREDICTIONS.keyThreats],
      }
  const fallback = raw.fallback !== undefined
    ? raw.fallback
    : options.fallback ?? { ...DEFAULT_V3_POP_FALLBACK }
  const normalized = {
    ...raw,
    ...(context !== undefined ? { context } : {}),
    predictions,
    fallback,
    createdAt: typeof raw.createdAt === "string" && raw.createdAt.trim().length > 0
      ? raw.createdAt
      : options.createdAt ?? new Date().toISOString(),
    author: typeof raw.author === "string" && raw.author.trim().length > 0
      ? raw.author
      : options.author ?? "v3-population-operator",
    parentPlanId: typeof raw.parentPlanId === "string" || raw.parentPlanId === null
      ? raw.parentPlanId
      : options.parentPlanId ?? null,
  }
  return { ...normalized, planId: computePlanId(normalized) }
}

/**
 * Pure validator that normalizes omitted operator metadata (`context`, `predictions`, `fallback`,
 * `createdAt`, `author`, `parentPlanId`) and runs full production `validateGamePlan` so errors like
 * `unknown intent kind`, `unknown field`, or malformed `predictions.keyThreats` are caught inside COR.
 */
export function operatorPlanValidationIssues(plan: unknown, config: V3ConfigV1): string[] {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return ["plan: expected an object"]
  const normalized = normalizePlanNumericFields(
    normalizeV3PopArtifactPlan(plan as GamePlanV2, {
      context: { deckCode: config.deckCode, gameVersion: config.gameVersion, opponent: { kind: "unknown_deck" } },
    }),
  )
  const deck = DEFAULT_ASSETS_MANAGER.decode(config.deckCode)
  const data = getData(config.gameVersion as Version)
  const result = validateGamePlan(normalized, { deck, data })
  return result.ok ? [] : result.issues.map((issue) => `${issue.path}: ${issue.message}`)
}

/**
 * 落盘一个候选产物：独占目录 + 生产命名（`plans/general.<tag>.json` + `portfolio.<tag>.json`）
 * + 用生产 loader 复核 + 算 `behaviorId`。
 *
 * **不预创建**：目标目录已存在即 `stale-output`（绝不覆盖、绝不读旧产物）；目录由本函数建。
 */
export async function landV3PopArtifact(input: {
  readonly outDir: string
  readonly candidateId: string
  readonly mechanism: V3PopMechanism
  readonly plan: GamePlanV1 | GamePlanV2
  readonly tag: string
  readonly author?: string
  readonly createdAt?: string
  readonly parentPlanId?: string | null
  /** 本臂确定性上下文；只补模型漏写字段，不覆盖模型已给出的错误值。 */
  readonly context?: GamePlanV1["context"]
  readonly summary?: string
  /** 公共 TH（200–300 计量词）；给了就落 `thought.md`，并由返回值带回给 cycle */
  readonly thoughtSummary?: string
  /** 真实修错账；给了就落 `correction.json`（Tool 臂有沙盒计数，Mental 臂全 0） */
  readonly counts?: V3OperatorCorrectionCounts
  /** 试跑审计；非空就落 `sandbox-audit.json`（离线可读，不含原始环境） */
  readonly audits?: readonly V3OperatorSandboxAudit[]
  /**
   * 本臂受信运行配置（`null` / 缺省 = V3 基线）。
   *
   * 产物上记的 `behaviorId` 必须与 post-freeze 重算同源（都经 `behaviorIdOf`），否则
   * checkpoint 自报身份与重算身份会对不上（post-freeze 会直接 fail closed）。
   */
  readonly identity?: V4RunConfigV1 | null
}): Promise<V3PopArtifact> {
  const outDir = resolve(input.outDir)
  const candidateId = input.candidateId.trim()
  if (candidateId.length === 0 || /[\\/]/.test(candidateId) || candidateId === "." || candidateId === "..") {
    throw new V3OperatorError("invalid-input", `candidateId 非法：${JSON.stringify(input.candidateId)}（不能含分隔符/上跳）`)
  }
  const dir = join(outDir, candidateId)
  if (existsSync(dir)) {
    throw new V3OperatorError("stale-output", `候选目录已存在（${dir}）：种群产物绝不覆盖、绝不读旧产物`)
  }
  const tag = input.tag.trim()
  if (tag.length === 0) throw new V3OperatorError("invalid-input", "tag 必须非空（进产物文件名）")
  const plan = normalizeV3PopArtifactPlan(input.plan, {
    ...(input.author !== undefined ? { author: input.author } : {}),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    ...(input.parentPlanId !== undefined ? { parentPlanId: input.parentPlanId } : {}),
    ...(input.context !== undefined ? { context: input.context } : {}),
  })
  const planPath = join(dir, "plans", `general.${tag}.json`)
  await mkdir(dirname(planPath), { recursive: true })
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, { encoding: "utf-8", flag: "wx" })
  await writePortfolioManifest({
    outDir: dir,
    tag,
    working: { general: plan as GamePlanV1, singles: [] },
  })
  const manifestPath = join(dir, `portfolio.${tag}.json`)
  let loaded
  try {
    loaded = await loadPortfolioWithValidation(manifestPath)
  } catch (error) {
    throw new V3OperatorError(
      "invalid-artifact",
      `候选产物未通过生产 loader（${manifestPath}）：${error instanceof Error ? error.message : String(error)}`,
      { cause: error, candidateScoped: true },
    )
  }
  const behaviorId = behaviorIdOf([{ route: "general", plan: loaded.portfolio.general }], input.identity ?? null)
  // TH 持久化：`thought.md` 是本候选的公共设计说明副本（与产物字段同源，不是第二套口径）
  if (input.thoughtSummary !== undefined) {
    await writeFile(join(dir, "population.operator.json"), JSON.stringify({ planId: loaded.portfolio.generalId, behaviorId, summary: input.thoughtSummary.trim() }) + "\n", { flag: "wx" })
    await writeFile(join(dir, "thought.md"), `${input.thoughtSummary.trim()}
`, { encoding: "utf-8", flag: "wx" })
  }
  if (input.counts !== undefined) {
    await writeFile(
      join(dir, "correction.json"),
      `${JSON.stringify(input.counts, null, 2)}
`,
      { encoding: "utf-8", flag: "wx" },
    )
  }
  if (input.audits !== undefined && input.audits.length > 0) {
    await writeFile(
      join(dir, "sandbox-audit.json"),
      `${JSON.stringify(buildSandboxAuditFile(input.audits), null, 2)}
`,
      { encoding: "utf-8", flag: "wx" },
    )
  }
  return {
    dir,
    portfolio: manifestPath,
    behaviorId,
    plan: loaded.portfolio.general,
    mechanism: input.mechanism,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.thoughtSummary !== undefined ? { thoughtSummary: input.thoughtSummary } : {}),
    ...(input.counts !== undefined ? { enhancements: { correction: input.counts } } : {}),
  }
}

/** 父代读数摘要：`summariesByParent` > `evidenceSummary` 端口 > `parent.readings` > 拒 */
export type V3EvidenceSummaryPort = (input: {
  readonly planId: string
  readonly trainingDirs: readonly string[]
}) => Promise<string>

async function resolveParentReadings(input: {
  readonly parent: V3PopParent
  readonly trainingDirsByParent: Readonly<Record<string, readonly string[]>> | undefined
  readonly summariesByParent: Readonly<Record<string, string>> | undefined
  readonly evidenceSummary: V3EvidenceSummaryPort | undefined
  readonly operator: V3OperatorName
}): Promise<string> {
  const given = input.summariesByParent?.[input.parent.planId]
  if (typeof given === "string" && given.trim().length > 0) return given.trim()
  const dirs = input.trainingDirsByParent?.[input.parent.planId]
  if (input.evidenceSummary !== undefined && dirs !== undefined && dirs.length > 0) {
    const summary = await input.evidenceSummary({ planId: input.parent.planId, trainingDirs: dirs })
    if (summary.trim().length === 0) {
      throw new V3OperatorError(
        "missing-readings",
        `父代 ${input.parent.planId} 的证据摘要为空（evidenceSummary 端口返回空串）`,
        { operator: input.operator },
      )
    }
    return summary.trim()
  }
  if (typeof input.parent.readings === "string" && input.parent.readings.trim().length > 0) {
    return input.parent.readings.trim()
  }
  throw new V3OperatorError(
    "missing-readings",
    `父代 ${input.parent.planId} 没有本代读数摘要：请给 summariesByParent / evidenceSummary 端口`
      + " / parent.readings 之一（盲杂交不接受：那等于不看读数挑优势模块）",
    { operator: input.operator },
  )
}

// ── 工厂 ──────────────────────────────────────────────────────────────────

export interface CreateV3PopulationOperatorsOptions {
  readonly strictV3Control?: boolean
  readonly config: V3ConfigV1
  /** LLM 端口（缺省 = chatCompletion，走预算台账；测试注入脚本化实现） */
  readonly llm?: V3OperatorLlmPort
  /** 提示词覆盖（缺省从 `prompts/v3-me-*.md` 读；`toolArm` 时追加 Tool 专用增量） */
  readonly prompts?: V3OperatorPrompts
  /**
   * 是否 Tool 臂（`v3-tool` / `v3-me-tool`）。缺省 `false` = Mental 臂：
   * 提示词逐字节不变、任何沙盒请求都拒、总调用次数仍是 `1 + repairs`。
   *
   * `true` 时：crossover 与 ME2 的提示词追加 Tool 增量，沙盒按 `sandbox` 上下文原生执行
   * （`dry_run_opening` / `simulate_line`），静态修错**按候选**各给 COR=2。
   * ME1（`metaInsight`）**不受影响**：Tool 臂的第一步也只能读压缩历史，不许用沙盒。
   */
  readonly toolArm?: boolean
  /**
   * 受控沙盒端口（Tool 臂必需；缺省不传 ⇒ 任何沙盒请求都被拒）。
   * Metals 臂传了也不生效（`toolArm !== true` 直接拒）。
   */
  readonly sandbox?: V3OperatorRuleSandboxPort
  /** 静态修错轮数（缺省 COR=2；Mental = 共享预算，Tool = **每候选**预算） */
  readonly repairs?: number
  /** 采样温度（缺省 0.2；结构化 JSON 生成的高温是格式错误主要来源） */
  readonly temperature?: number
  /**
   * 父代读数摘要端口：给 `trainingDirsByParent` 时用它把"本代 E_r 的证据目录"折成摘要
   * （目录本身不进提示词）。编排层在这里接 `loadV3EvolutionEvidence`。
   */
  readonly evidenceSummary?: V3EvidenceSummaryPort
  /**
   * 己方完整卡面（ME2 的三样输入之一）：字符串或惰性函数（编排层用 `renderDeckDetail` 渲染）。
   * `metaInject` 缺它就拒——"ME2 只给 insight + 己方卡面 + h*"这条契约不能靠空串糊过去。
   */
  readonly ownCardFaces?: string | (() => string)
  /**
   * Opt-in ME1/ME2 时序与不变量保护护栏。缺省 `false`：提示词与校验逐字节不变。
   */
  readonly me2Guardrails?: boolean
  /**
   * Opt-in 算子内完整生产校验（`operatorPlanValidationIssues`）。缺省 `false`：行为不变。
   */
  readonly strictPlanValidation?: boolean
  /**
   * Opt-in ME2 窄口径全局回退骨架下限护栏（`me2NarrowGlobalBackboneIssues`）。缺省 `false`：提示词与校验逐字节不变。
   */
  readonly me2NarrowGlobalGuard?: boolean
}

/** 卡面取值：字符串、惰性函数、或未配置（null） */
function renderOwnCardFaces(source: string | (() => string) | undefined): string | null {
  if (source === undefined) return null
  const text = typeof source === "function" ? source() : source
  return typeof text === "string" && text.trim().length > 0 ? text.trim() : null
}

/**
 * 三个算子。**调度面**（与调度方 V3PopArtifact 契约）与**裸算子面**（`*Raw`，纯输出、
 * 不落盘，供单测与上层自由组合）并存：
 *
 * - `crossover({generation, neRound, parents, trainingDirsByParent, outDir})` → `V3PopArtifact`
 * - `metaInsight({generation, history, outDir})` → `V3PopInsightResult`
 * - `metaInject({generation, insight, best, count, outDir})` → `readonly V3PopArtifact[]`
 *   （**不接受** `trainingDirs`：ME2 不读证据、不做模拟）
 */
export interface V3PopulationOperators {
  /** 调度面：2 父杂交 → 落盘候选 */
  crossover(input: V3PopCrossoverInput): Promise<V3PopArtifact>
  /** 调度面：只读压缩历史 → MetaInsight 侧档 */
  metaInsight(input: V3PopMetaInsightInput): Promise<V3PopInsightResult>
  /** 调度面：insight + h* → 1–2 个落盘候选（**禁止** trainingDirs） */
  metaInject(input: V3PopMetaInjectInput): Promise<readonly V3PopArtifact[]>
  /** 裸算子：单父/双父的直接调用（不落盘） */
  crossoverRaw(input: {
    readonly parentA: V3OperatorParent
    readonly parentB: V3OperatorParent
  }): Promise<V3CrossoverPayload & { readonly counts: V3OperatorCorrectionCounts, readonly audits: readonly V3OperatorSandboxAudit[], readonly transcript: readonly V3OperatorTranscriptRecord[] }>
  /** 裸算子：只给压缩历史 */
  metaInsightRaw(input: { readonly compressedHistory: string }): Promise<V3MetaInsight & { readonly counts: V3OperatorCorrectionCounts, readonly audits: readonly V3OperatorSandboxAudit[], readonly transcript: readonly V3OperatorTranscriptRecord[] }>
  /** 裸算子：给定 insight + 己方卡面 + h*，产出 1–2 棵（不落盘） */
  insightMappingRaw(input: {
    readonly count?: 1 | 2
    readonly insight: V3MetaInsight
    readonly ownCardFaces: string
    readonly hStar: V3OperatorParent | null
  }): Promise<V3InsightMappingPayload & { readonly counts: V3OperatorCorrectionCounts, readonly audits: readonly V3OperatorSandboxAudit[], readonly transcript: readonly V3OperatorTranscriptRecord[] }>
}

/**
 * 构造三个算子。
 *
 * 模型解析沿用 `config.models.crossover` / `config.models.metaInsight`（缺省回退 `author`），
 * 与 `v3-config.ts` 的角色口径一致；每次都显式给 `model` 与 `maxTokens`。
 */
export function createV3PopulationOperators(options: CreateV3PopulationOperatorsOptions): V3PopulationOperators {
  if (options === null || typeof options !== "object") {
    throw new V3OperatorError("invalid-input", "createV3PopulationOperators 需要 { config }")
  }
  const config = options.config
  if (typeof config !== "object" || config === null) {
    throw new V3OperatorError("invalid-input", "config 必填（V3ConfigV1）")
  }
  const repairs = options.repairs ?? V3_OPERATOR_STATIC_REPAIRS
  if (!Number.isInteger(repairs) || repairs < 0) {
    throw new V3OperatorError("invalid-input", `repairs 必须是 ≥0 的整数（实为 ${JSON.stringify(options.repairs)}）`)
  }
  const temperature = options.temperature ?? 0.2
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0) {
    throw new V3OperatorError("invalid-input", `temperature 必须是 ≥0 的有限数（实为 ${JSON.stringify(options.temperature)}）`)
  }
  const evolutionV4 = config.arm === "v4-me-mental"
  if ((evolutionV4 || options.strictV3Control) && options.toolArm === true) {
    throw new V3OperatorError("capability-refused", "the expression comparison has two Mental arms; tool access is disabled")
  }
  const toolArm = options.toolArm === true
  const sandboxPort = toolArm ? options.sandbox : undefined
  const hasProbPool = resolveOperatorPools(sandboxPort).some((p) => p.pool === "prob")
  const hasTelemetryPool = resolveOperatorPools(sandboxPort).some((p) => p.pool === "telemetry")
  const basePrompts = options.prompts ?? defaultV3OperatorPrompts({ toolArm: options.toolArm === true, evolutionV4 })
  const probSection = hasProbPool ? V3_OPERATOR_PROB_TOOL_SECTION : ""
  const promptsWithProb: V3OperatorPrompts = probSection
    ? {
        crossover: `${basePrompts.crossover}${probSection}\n\n${V3_OPERATOR_PROB_CHECKPOINT}`,
        metaInsight: basePrompts.metaInsight,
        insightMapping: `${basePrompts.insightMapping}${probSection}\n\n${V3_OPERATOR_PROB_CHECKPOINT}`,
      }
    : basePrompts
  const telemetrySurface = hasTelemetryPool || config.telemetryTool === true || config.telemetryPush === true
  const promptsWithTelemetry: V3OperatorPrompts = hasTelemetryPool
    ? { ...promptsWithProb, crossover: `${promptsWithProb.crossover}${V3_OPERATOR_TELEMETRY_TOOL_SECTION}\n\n${V3_OPERATOR_TELEMETRY_CHECKPOINT}` }
    : promptsWithProb
  const promptsWithReflex: V3OperatorPrompts = telemetrySurface
    ? {
        crossover: `${promptsWithTelemetry.crossover}${V3_OPERATOR_REFLEX_SECTION}`,
        metaInsight: promptsWithTelemetry.metaInsight,
        insightMapping: `${promptsWithTelemetry.insightMapping}${V3_OPERATOR_REFLEX_SECTION}`,
      }
    : promptsWithTelemetry
  const promptsWithGuardrails: V3OperatorPrompts = options.me2Guardrails === true
    ? {
        crossover: promptsWithReflex.crossover,
        metaInsight: `${promptsWithReflex.metaInsight}\n\n${V3_OPERATOR_ME1_TIMING_GUARDRAIL}`,
        insightMapping: `${promptsWithReflex.insightMapping}\n\n${V3_OPERATOR_ME2_GUARDRAIL}`,
      }
    : promptsWithReflex
  const promptsWithStrict: V3OperatorPrompts = options.strictPlanValidation === true
    ? {
        crossover: `${promptsWithGuardrails.crossover}\n\n${V3_OPERATOR_STRICT_SCHEMA_HINT}`,
        metaInsight: promptsWithGuardrails.metaInsight,
        insightMapping: `${promptsWithGuardrails.insightMapping}\n\n${V3_OPERATOR_STRICT_SCHEMA_HINT}`,
      }
    : promptsWithGuardrails
  const prompts: V3OperatorPrompts = options.me2NarrowGlobalGuard === true
    ? {
        crossover: promptsWithStrict.crossover,
        metaInsight: promptsWithStrict.metaInsight,
        insightMapping: `${promptsWithStrict.insightMapping}\n\n${V3_OPERATOR_ME2_NARROW_GLOBAL_GUARD_HINT}`,
      }
    : promptsWithStrict
  const expressionIssues = (raw: unknown): string[] => {
    if (!evolutionV4 && !options.strictV3Control) return []
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["plan: expected an object"]
    // Match landing: restore omitted generated metadata/context, never rewrite behavioral fields.
    const plan = normalizeV3PopArtifactPlan(raw as GamePlanV2, {
      context: { deckCode: config.deckCode, gameVersion: config.gameVersion, opponent: { kind: "unknown_deck" } },
    })
    return populationExpressionIssues(plan, config, options.strictV3Control)
  }
  const llm = options.llm ?? createChatCompletionPort()
  /** 为三个调度面创建独立的逐次调用记录；内容校验和预算计数保持不变。 */
  const newTranscript = (): V3OperatorTranscriptRecord[] => []

  /** 沙盒上下文：只有 Tool 臂 + 端口在场才存在（Mental 恒 `undefined` ⇒ 一律拒） */
  const sandboxOf = (draft: unknown, includeTelemetry = false): V3OperatorSandboxContext | undefined => {
    if (sandboxPort === undefined) return undefined
    if (includeTelemetry || !hasTelemetryPool) return { port: sandboxPort, draft }
    const pools = resolveOperatorPools(sandboxPort).filter((pool) => pool.pool !== "telemetry")
    return {
      port: { ...sandboxPort, tools: pools.flatMap((pool) => pool.tools), pools },
      draft,
    }
  }

  // 先建对象再返回：调度面的三个方法要**复用自己的裸算子**（不复制判据、不重复拼提示词）
  const api: V3PopulationOperators = {
    async crossoverRaw(input) {
      if (!input?.parentA || !input?.parentB) {
        throw new V3OperatorError("invalid-input", "crossover 需要 { parentA, parentB } 两个父代", { operator: "crossover" })
      }
      const model = v3ActorModelOf(config, "crossover")
      const sandbox = sandboxOf(input.parentA.plan, true)
      const audits: V3OperatorSandboxAudit[] = []
      const transcript = newTranscript()
      const result = await runCorrectionLoop({
        operator: "crossover",
        system: prompts.crossover,
        user: crossoverUserMessage(input),
        model,
        temperature,
        llm,
        // 单候选：Mental 与 Tool 都是 COR 轮；差别在 Tool 另有沙盒预算
        budgets: [repairs],
        ...(sandbox !== undefined ? { sandbox } : {}),
        audits,
        transcript,
        validate: (payload) => ({
          payloadIssues: [],
          candidateIssues: [[
            ...verifyCrossoverPayload({ child: payload, parentA: input.parentA, parentB: input.parentB, evolutionV4 }),
            ...expressionIssues(payload.plan),
            ...(options.strictPlanValidation === true ? operatorPlanValidationIssues(payload.plan, config) : []),
          ]],
        }),
      })
      return { ...(result.payload as unknown as V3CrossoverPayload), counts: result.counts, audits, transcript }
    },

    async metaInsightRaw(input) {
      if (typeof input?.compressedHistory !== "string" || input.compressedHistory.trim().length === 0) {
        throw new V3OperatorError("invalid-input", "metaInsight 需要非空的 compressedHistory", { operator: "metaInsight" })
      }
      const model = v3ActorModelOf(config, "metaInsight")
      // ME1 是**只读诊断**：Tool 臂也不给沙盒、不给卡面、不给规则面——结构上不给端口
      const audits: V3OperatorSandboxAudit[] = []
      const transcript = newTranscript()
      const result = await runCorrectionLoop({
        operator: "metaInsight",
        system: prompts.metaInsight,
        user: metaInsightUserMessage(input.compressedHistory),
        model,
        temperature,
        llm,
        budgets: [repairs],
        audits,
        transcript,
        validate: (payload) => ({ payloadIssues: [], candidateIssues: [metaInsightIssues(payload)] }),
      })
      return { ...(result.payload as unknown as V3MetaInsight), counts: result.counts, audits, transcript }
    },

    async insightMappingRaw(input) {
      if (!input?.insight || typeof input.insight !== "object") {
        throw new V3OperatorError("invalid-input", "insightMapping 需要上一步的 insight", { operator: "insightMapping" })
      }
      if (typeof input.ownCardFaces !== "string" || input.ownCardFaces.trim().length === 0) {
        throw new V3OperatorError("invalid-input", "insightMapping 需要己方完整卡面（ownCardFaces）", { operator: "insightMapping" })
      }
      // ME2 属于 rewrite 类调用（`V3ModelsV1` 没有独立的 insightMapping 角色）⇒ 用 rewrite 模型
      const model = v3ActorModelOf(config, "rewrite")
      const count = input.count ?? 1
      const initialUser = insightMappingUserMessage(input) + `\nRequested number of distinct variants: ${count}.`
      // Mental：单一共享预算（旧成本 1+repairs 逐字不变）；Tool：**每候选** COR=2
      const budgets = toolArm ? new Array<number>(count).fill(repairs) : [repairs]
      const sandbox = sandboxOf(input.hStar?.plan ?? null)
      const audits: V3OperatorSandboxAudit[] = []
      const transcript = newTranscript()
      const result = await runCorrectionLoop({
        operator: "insightMapping",
        system: prompts.insightMapping,
        user: initialUser,
        model,
        temperature,
        llm,
        budgets,
        ...(sandbox !== undefined ? { sandbox } : {}),
        audits,
        transcript,
        validate: (payload) => {
          const issues = insightMappingIssues({ payload, insight: input.insight, hStar: input.hStar })
          if ((evolutionV4 || options.strictV3Control) && Array.isArray(payload.variants)) {
            for (const [i, variant] of payload.variants.entries()) {
              issues.push(...expressionIssues(variant?.plan).map(issue => `variants[${i}].plan: ${issue}`))
            }
          }
          if (options.me2Guardrails === true && Array.isArray(payload.variants)) {
            for (const [i, variant] of payload.variants.entries()) {
              issues.push(...me2GuardrailIssues(variant?.plan, { hStar: input.hStar?.plan }).map(issue => `variants[${i}].plan: ${issue}`))
            }
          }
          if (options.strictPlanValidation === true && Array.isArray(payload.variants)) {
            for (const [i, variant] of payload.variants.entries()) {
              issues.push(...operatorPlanValidationIssues(variant?.plan, config).map(issue => `variants[${i}].plan: ${issue}`))
            }
          }
          if (options.me2NarrowGlobalGuard === true && Array.isArray(payload.variants)) {
            for (const [i, variant] of payload.variants.entries()) {
              issues.push(
                ...me2NarrowGlobalBackboneIssues(variant?.plan, { hStar: input.hStar?.plan })
                  .map((issue) => `variants[${i}].plan: ${issue}`),
              )
            }
          }
          if (!Array.isArray(payload.variants) || payload.variants.length !== count) {
            issues.push(`需要 ${count} 个候选。`)
          }
          return splitInsightIssues(payload, issues, budgets.length)
        },
      })
      return { ...(result.payload as unknown as V3InsightMappingPayload), counts: result.counts, audits, transcript }
    },
    // ── 调度面（与调度方 V3PopArtifact 契约对齐）────────────────────────

    async crossover(input) {
      if (input === null || typeof input !== "object") {
        throw new V3OperatorError("invalid-input", "crossover 需要 { generation, neRound, parents, outDir }", { operator: "crossover" })
      }
      if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
        throw new V3OperatorError("invalid-input", `generation 必须是 ≥0 的整数（实为 ${JSON.stringify(input.generation)}）`, { operator: "crossover" })
      }
      if (!Number.isSafeInteger(input.neRound) || input.neRound < 0) {
        throw new V3OperatorError("invalid-input", `neRound 必须是 ≥0 的整数（实为 ${JSON.stringify(input.neRound)}）`, { operator: "crossover" })
      }
      const parents = Array.isArray(input.parents) ? input.parents : []
      if (parents.length !== 2) {
        throw new V3OperatorError(
          "invalid-input",
          `crossover 需要恰好 2 个父代（实为 ${parents.length} 个）：2 父杂交才有 provenance 可谈`,
          { operator: "crossover" },
        )
      }
      const outDir = typeof input.outDir === "string" ? input.outDir.trim() : ""
      if (outDir.length === 0) throw new V3OperatorError("invalid-input", "crossover 需要 outDir", { operator: "crossover" })
      const first = parents[0]!
      const second = parents[1]!
      if (first.planId === second.planId) {
        throw new V3OperatorError("invalid-input", `两个父代 planId 相同（${first.planId}）：同树杂交无意义`, { operator: "crossover" })
      }
      // 读数只在**摘要**上工作：证据目录不進提示词（"可用摘要而不公开完整父文件目录"）
      const readingsA = await resolveParentReadings({
        parent: first,
        trainingDirsByParent: input.trainingDirsByParent,
        summariesByParent: input.summariesByParent,
        evidenceSummary: options.evidenceSummary,
        operator: "crossover",
      })
      const readingsB = await resolveParentReadings({
        parent: second,
        trainingDirsByParent: input.trainingDirsByParent,
        summariesByParent: input.summariesByParent,
        evidenceSummary: options.evidenceSummary,
        operator: "crossover",
      })
      const parentA: V3OperatorParent = { planId: first.planId, plan: first.plan, readings: readingsA }
      const parentB: V3OperatorParent = { planId: second.planId, plan: second.plan, readings: readingsB }
      const result = await api.crossoverRaw({ parentA, parentB })
      const layer = generalLayerIssues(result.plan, { deckCode: config.deckCode, gameVersion: config.gameVersion })
      if (layer.length > 0) {
        throw new V3OperatorError(
          "static-check-failed",
          `crossover: 产出的 General 层不合法（${layer.length} 项）\n${layer.map((issue) => `  - ${issue}`).join("\n")}`,
          { operator: "crossover", issues: layer, attempts: result.counts.attempts },
        )
      }
      const tag = `g${input.generation}-ne${input.neRound}`
      const behaviorPreview = behaviorIdOf([{ route: "general", plan: result.plan }], v3ConfigRunIdentityOf(config))
      const landed = await landV3PopArtifact({
        outDir,
        candidateId: `g${input.generation}-ne${input.neRound}-crossover-${behaviorPreview.slice(0, 8)}`,
        mechanism: "crossover",
        plan: result.plan,
        tag,
        summary: `crossover(${parentA.planId} × ${parentB.planId})：${result.provenance.improvements.length} 处改进；`
          + `COR=${result.counts.repairs}（${result.counts.attempts} 次调用，沙盒 ${result.counts.sandboxCalls} 次）`,
        counts: result.counts,
        ...(result.audits.length > 0 ? { audits: result.audits } : {}),
        identity: v3ConfigRunIdentityOf(config),
      })
      await appendV3OperatorTranscript(join(landed.dir, "operator.transcript.jsonl"), result.transcript)
      return landed
    },

    async metaInsight(input) {
      if (input === null || typeof input !== "object") {
        throw new V3OperatorError("invalid-input", "metaInsight 需要 { generation, history, outDir }", { operator: "metaInsight" })
      }
      if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
        throw new V3OperatorError("invalid-input", `generation 必须是 ≥0 的整数（实为 ${JSON.stringify(input.generation)}）`, { operator: "metaInsight" })
      }
      const outDir = typeof input.outDir === "string" ? input.outDir.trim() : ""
      if (outDir.length === 0) throw new V3OperatorError("invalid-input", "metaInsight 需要 outDir", { operator: "metaInsight" })
      const raw = await api.metaInsightRaw({ compressedHistory: input.history })
      const insight: V3MetaInsight = {
        schema: V3_META_INSIGHT_SCHEMA,
        convergence: raw.convergence,
        strongComponents: raw.strongComponents,
        blindSpots: raw.blindSpots,
        directions: raw.directions,
        publicSummary: raw.publicSummary,
      }
      const path = join(resolve(outDir), `meta-insight.g${input.generation}.json`)
      if (existsSync(path)) {
        throw new V3OperatorError("stale-output", `insight 侧档已存在（${path}）：不覆盖旧产物`, { operator: "metaInsight" })
      }
      await mkdir(dirname(path), { recursive: true })
      await writeFile(
        path,
        `${JSON.stringify({ generation: input.generation, ...insight }, null, 2)}\n`,
        { encoding: "utf-8", flag: "wx" },
      )
      await appendV3OperatorTranscript(join(dirname(path), "operator.transcript.jsonl"), raw.transcript)
      return { convergence: insight.convergence, insight, path, attempts: raw.counts.attempts, counts: raw.counts }
    },

    async metaInject(input) {
      if (input === null || typeof input !== "object") {
        throw new V3OperatorError("invalid-input", "metaInject 需要 { generation, insight, best, count, outDir }", { operator: "insightMapping" })
      }
      // **禁止 trainingDirs**：ME2 只吃 insight + 己方卡面 + h*，不读证据、不做模拟
      const forbidden = Object.keys(input as unknown as Record<string, unknown>)
        .filter((key) => key === "trainingDirs" || key === "trainingDirsByParent")
      if (forbidden.length > 0) {
        throw new V3OperatorError(
          "invalid-input",
          `metaInject 不接受 ${forbidden.join(" / ")}：ME2 不读证据，只吃 insight + 己方卡面 + h*`,
          { operator: "insightMapping" },
        )
      }
      if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
        throw new V3OperatorError("invalid-input", `generation 必须是 ≥0 的整数（实为 ${JSON.stringify(input.generation)}）`, { operator: "insightMapping" })
      }
      if (input.count !== 1 && input.count !== 2) {
        throw new V3OperatorError("invalid-input", `count 只能是 1 或 2（实为 ${JSON.stringify(input.count)}）`, { operator: "insightMapping" })
      }
      const ownCardFaces = renderOwnCardFaces(options.ownCardFaces)
      if (ownCardFaces === null) {
        throw new V3OperatorError(
          "invalid-input",
          "metaInject 需要己方完整卡面：构造时给 ownCardFaces（字符串或返回字符串的函数）",
          { operator: "insightMapping" },
        )
      }
      const outDir = typeof input.outDir === "string" ? input.outDir.trim() : ""
      if (outDir.length === 0) throw new V3OperatorError("invalid-input", "metaInject 需要 outDir", { operator: "insightMapping" })
      const hStar: V3OperatorParent | null = input.best === null || input.best === undefined
        ? null
        : input.best.readings === undefined
          ? { planId: input.best.planId, plan: input.best.plan }
          : { planId: input.best.planId, plan: input.best.plan, readings: input.best.readings }
      const result = await api.insightMappingRaw({ count: input.count, insight: input.insight, ownCardFaces, hStar })
      if (result.variants.length !== input.count) {
        throw new V3OperatorError(
          "static-check-failed",
          `metaInject 请求 ${input.count} 棵、模型产出 ${result.variants.length} 棵（数量必须一致，不静默补齐）`,
          { operator: "insightMapping", attempts: result.counts.attempts },
        )
      }
      const artifacts: V3PopArtifact[] = []
      for (const [index, variant] of result.variants.entries()) {
        const layer = generalLayerIssues(variant.plan, { deckCode: config.deckCode, gameVersion: config.gameVersion })
        if (layer.length > 0) {
          throw new V3OperatorError(
            "static-check-failed",
            `metaInject: variants[${index}] 的 General 层不合法（${layer.length} 项）\n${layer.map((issue) => `  - ${issue}`).join("\n")}`,
            { operator: "insightMapping", issues: layer, attempts: result.counts.attempts },
          )
        }
        const behaviorPreview = behaviorIdOf([{ route: "general", plan: variant.plan }], v3ConfigRunIdentityOf(config))
        // 每棵候选各自的修错账（Tool 臂按候选独立计；沙盒调用总数只挂第 1 棵，
        // 因为一条回复内的试跑不区分是哪一棵在试，重复计入会把总数放大）
        const variantCounts: V3OperatorCorrectionCounts = {
          attempts: result.counts.attempts,
          repairs: result.counts.repairsByCandidate[index] ?? 0,
          repairsByCandidate: [result.counts.repairsByCandidate[index] ?? 0],
          sandboxCalls: index === 0 ? result.counts.sandboxCalls : 0,
          sandboxRefused: index === 0 ? result.counts.sandboxRefused : 0,
        }
        artifacts.push(await landV3PopArtifact({
          outDir,
          candidateId: `g${input.generation}-meta-${behaviorPreview.slice(0, 8)}`,
          mechanism: "insight-mapping",
          plan: variant.plan,
          tag: `g${input.generation}`,
          summary: `${variant.variantNote}；COR=${variantCounts.repairs}（第 ${index + 1} 棵）`,
          counts: variantCounts,
          ...(result.audits.length > 0 ? { audits: result.audits } : {}),
          identity: v3ConfigRunIdentityOf(config),
        }))
      }
      // 两棵候选的 behaviorId 必须不同（同一架构生成两次等于只有一个候选）
      const ids = new Set(artifacts.map((artifact) => artifact.behaviorId))
      if (ids.size !== artifacts.length) {
        throw new V3OperatorError(
          "static-check-failed",
          `metaInject: ${artifacts.length} 棵候选里出现相同 behaviorId（${[...ids].join(", ")}）：不是不同架构`,
          { operator: "insightMapping", attempts: result.counts.attempts },
        )
      }
      await appendV3OperatorTranscript(join(resolve(outDir), "operator.transcript.jsonl"), result.transcript)
      return artifacts
    },
  }
  return api
}
