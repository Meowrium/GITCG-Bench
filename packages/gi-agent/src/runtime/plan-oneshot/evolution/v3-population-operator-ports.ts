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
 * v3-population-operator-ports —— 三个算子（`v3-population-operators.ts`）的**生产装配**。
 *
 * 返回的正是调度端口：`Pick<V3PopPorts, "crossover" | "metaInsight" | "metaInject">`。
 *
 * ## 与裸算子的分工
 *
 * 裸算子只认"已装载的计划 + 已折好的读数摘要"，纯、可离线单测；本文件负责接生产输入：
 *
 * | 端口 | 生产输入 | 本文件做的工作 |
 * |---|---|---|
 * | `crossover` | 两个父 `V3PopArtifact` + 两组训练 dirs | 父级 portfolio loader 取各自 General（并行）→ 本代 `E_g` 证据重算（**按父身份、并行、分开**）→ 摘要 → 算子 → 落盘 |
 * | `metaInsight` | `V3HistoryV1` + 已裁剪的 `modelSection` | 只把 `modelSection` 交给模型（`withheld` 永不进提示词）→ 算子 → 四态映射 |
 * | `metaInject` | insight + `ownFaces` + `h*` | 卡面拼块、h* 只给身份与树（**不夹读数**）→ 算子 → 落盘 1–2 棵 |
 *
 * ## 四条生产纪律
 *
 * 1. **端点/模型显式**：`chatCompletion({ binding: { ledger, baseUrl, apiKey } })`。给了
 *    `binding` 后 `cli/llm.ts` 不 `loadDotEnvFallback()`、不读 `process.env`；本文件同样只读
 *    调用方传入的 `env`，**绝不**改 `process.env`。
 * 2. **provider 缺映射即拒**：`V3_PROVIDER_<NAME>_BASE_URL` + `V3_PROVIDER_<NAME>_API_KEY_ENV`
 *    （缺省 `<NAME>_API_KEY`）；无 provider 时要求 `env.OPENAI_BASE_URL`/`OPENAI_API_KEY`。
 * 3. **证据身份对齐**：`parentTrainingDirs[i]` 只喂第 i 个父；重算记录里必须出现该父 General
 *    的 planId，否则判定证据串父并拒。提示词里只有**摘要**，没有目录。
 * 4. **机制是机械值**：调度层的 `V3PopArtifact` 不带"来源枚举"字段（机制由调度方用
 *    `mechanismSummaryOf(plan)` 从真实计划提取）。本文件只把 `plan` 原样放进产物，并额外用
 *    `topologyHash` 生成候选目录名（同一拓扑不会撞目录）。
 */

import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import getData from "@gi-tcg/data"
import { chatCompletion } from "../cli/llm.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { v3ActorModelOf, type V3ActorModel } from "./v3-actors.js"
import type { BudgetLedger } from "./v3-budget.js"
import { v3ArmPartsOf, v3ArmRuleCorMax, v3ArmUsesProbTool, v3ConfigRunIdentityOf, type V3ConfigV1, type V3ModelRefV1 } from "./v3-config.js"
import type { LoadV3EvolutionEvidenceResult } from "./v3-evolution-loader.js"
import { populationExpressionIssues } from "./v4-population-gate.js"
import { behaviorIdOf } from "./v4-behavior-id.js"
import { loadV3EvolutionEvidence } from "./v3-evolution-loader.js"
import {
  formatRoundEconomyReflectSection,
  isRoundEconomyPanelEnabled,
  loadRoundEconomyGroups,
} from "../cli/reflect-round-economy.js"
import type { V3PopArtifact, V3PopInsight, V3PopPorts } from "./v3-population-cycle.js"
import type { V3HistoryV1 } from "./v3-population-history.js"
import { createEngineRuleSandboxRunner, runV3RuleSandbox, type V3RuleSandboxRunner } from "../v3-rule-sandbox.js"
import {
  digestOf,
  formatV3ProbFeedback,
  formatV3SandboxFeedback,
  parseV3ProbCommand,
  parseV3SandboxCommand,
  projectV3SandboxResult,
  redactSandboxDetail,
} from "../cli/v3-sandbox-correction.js"
import {
  V3_PROB_TOOLS,
  calcDiceFeasibility,
  calcDrawFeasibility,
  calcOppHoldProb,
  deckCountsFromCode,
} from "../v3-prob-calc.js"
import { mechanismSummaryOf } from "./v3-population-selection.js"
import {
  createV3PopulationOperators,
  generalLayerIssues,
  landV3PopArtifact,
  appendV3OperatorTranscript,
  persistV3OperatorFailureTranscript,
  metaInsightIssues,
  normalizeV3PopArtifactPlan,
  semanticPlanOf,
  V3_OPERATOR_PROB_CALLS,
  V3_OPERATOR_SANDBOX_CALLS,
  V3_OPERATOR_SANDBOX_TOOLS,
  V3_OPERATOR_TELEMETRY_CALLS,
  V3_OPERATOR_TELEMETRY_TOOLS,
  V3OperatorError,
  type V3OperatorCorrectionCounts,
  type V3OperatorSandboxAudit,
  type V3OperatorRuleSandboxPort,
  type V3OperatorToolPoolSpec,
  type V3MetaInsight,
  type V3MetaInsightState,
  type V3OperatorLlmPort,
  type V3OperatorParent,
} from "./v3-population-operators.js"
import { executeV3TelemetryQuery, formatV3TelemetryFeedback, parseV3TelemetryCommand } from "../v3-telemetry.js"
import { formatV3TelemetryPush } from "../v3-telemetry.js"
import { loadTemporalTelemetryGames } from "../temporal-telemetry-io.js"
import type { TemporalTelemetryGame } from "../temporal-telemetry.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"

/** 记录序号（1 基；本端口实例内单调，含被拒的调用） */
let sandboxRecordSeq = 0
function nextSeq(): number {
  sandboxRecordSeq += 1
  return sandboxRecordSeq
}

/**
 * 一步的**场景令牌**：动作种类 + 目标（`definitionId`/`target`/`card_tag`）。
 *
 * 只取"这一步要什么"，不取条件/权重那些不影响"能不能走通"的修饰，
 * 让同一件事在不同稿里得到同一个令牌（否则改稿就换了场景，配对全断）。
 */
function stepTokenOf(step: {
  readonly action_case: string
  readonly skill_def_id?: number
  readonly card_def_id?: number
  readonly target?: number | string
  readonly card_tag?: string
}): string {
  const target = step.skill_def_id ?? step.card_def_id ?? step.card_tag ?? step.target ?? ""
  return `${step.action_case}:${String(target)}`
}

// ── 端口类型 ──────────────────────────────────────────────────────────────

/**
 * 带结构的调度层诊断：`V3PopInsight` 的两个字段原样保留，另把 ME1 的完整
 * `V3MetaInsight` 挂在 `structured` 上。运行期只是多一个字段（结构兼容），
 * 但 ME2 靠它拿到**真实**的 directions/blindSpots——本层不得重建任何一行。
 */
export type V3PopInsightWithStructure = V3PopInsight & { readonly structured?: V3MetaInsight }

/** 生产端口的三个方法（签名完全取自调度方的 `V3PopPorts`） */
export type V3PopOperatorPorts = Pick<V3PopPorts, "crossover" | "metaInsight" | "metaInject">

export interface CreateV3PopOperatorPortsOptions {
  readonly strictV3Control?: boolean
  readonly me2Guardrails?: boolean
  readonly strictPlanValidation?: boolean
  readonly me2NarrowGlobalGuard?: boolean
  readonly config: V3ConfigV1
  /** 配置里相对路径的根（`seedPoolsPath` / `metrics.setPath`） */
  readonly workspaceRoot: string
  /** 预算台账（唯一的额度事实源；随 `binding` 交给 `chatCompletion`） */
  readonly ledger: BudgetLedger
  /** 己方卡面文本（ME2 的三样输入之一） */
  readonly ownCardFaces: string
  /** 凭证/端点来源：只读这个对象，缺省 `{}` ⇒ 必须由 provider 映射提供 */
  readonly env?: NodeJS.ProcessEnv
  /** 可注入 LLM 端口（测试；缺省 = `chatCompletion` + ledger binding） */
  readonly llm?: V3OperatorLlmPort
  /** 可注入证据重算（测试；缺省 = 生产 `loadV3EvolutionEvidence`） */
  readonly evidenceLoader?: (input: Parameters<typeof loadV3EvolutionEvidence>[0]) => Promise<LoadV3EvolutionEvidenceResult>
  /** 采样温度（缺省 0.2） */
  readonly temperature?: number
  /** 静态修错轮数（缺省 COR=2；Tool 臂 = **每候选**预算） */
  readonly repairs?: number
  /**
   * Tool 臂的规则沙盒执行器（缺省 = `../v3-rule-sandbox.js` 的真引擎）。
   *
   * 只有 `config.arm` 是 `*-tool` 时才被使用；Mental 臂**不构造**沙盒端口，
   * 因此 ME1/NE 的任何沙盒请求都只会拿到"本臂无模拟"。
   */
  readonly ruleSandboxRunner?: V3RuleSandboxRunner
  /** Test-only telemetry corpus loader; production reads the same audited parent training dirs. */
  readonly telemetryGamesLoader?: (input: {
    readonly plan: AnyGamePlanV1V2
    readonly trainingDirs: readonly string[]
    readonly generation: number
    readonly label: string
  }) => Promise<{ readonly games: TemporalTelemetryGame[]; readonly errors: readonly string[] }>
}

// ── 端点/凭证解析（显式、可测、不碰 process.env）───────────────────────────

function providerKeyOf(provider: string): string {
  return provider.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_")
}

export interface V3ResolvedEndpoint {
  readonly baseUrl: string
  readonly apiKey: string
}

/**
 * 角色端点与凭证：**只读 `env`**，绝不读 `process.env`、绝不 `loadDotEnvFallback`。
 *
 * - 有 `provider`：`V3_PROVIDER_<NAME>_BASE_URL` + `V3_PROVIDER_<NAME>_API_KEY_ENV`（缺省
 *   `<NAME>_API_KEY`）必须齐备，否则拒；
 * - 无 `provider`：`env.OPENAI_BASE_URL` + `env.OPENAI_API_KEY` 必须显式给出。
 */
export function resolveV3PopEndpointOf(ref: V3ModelRefV1, env: NodeJS.ProcessEnv): V3ResolvedEndpoint {
  const read = (name: string): string | null => {
    const raw = env[name]
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null
  }
  const provider = typeof ref.provider === "string" ? ref.provider.trim() : ""
  if (provider.length > 0) {
    const key = providerKeyOf(provider)
    const baseUrl = read(`V3_PROVIDER_${key}_BASE_URL`)
    const apiKeyEnvName = read(`V3_PROVIDER_${key}_API_KEY_ENV`) ?? `${key}_API_KEY`
    const apiKey = read(apiKeyEnvName)
    if (baseUrl === null || apiKey === null) {
      throw new V3OperatorError(
        "capability-refused",
        `provider ${JSON.stringify(provider)} 缺映射：需要 V3_PROVIDER_${key}_BASE_URL 与 `
          + `V3_PROVIDER_${key}_API_KEY_ENV（缺省 ${key}_API_KEY）——生产不许靠 dotenv 或进程全局兜底`,
      )
    }
    return { baseUrl, apiKey }
  }
  const baseUrl = read("OPENAI_BASE_URL")
  const apiKey = read("OPENAI_API_KEY")
  if (baseUrl === null || apiKey === null) {
    throw new V3OperatorError(
      "capability-refused",
      "端点/凭证未显式给出：需要 env.OPENAI_BASE_URL 与 env.OPENAI_API_KEY，"
        + "或给 config.models[*].provider 配 V3_PROVIDER_<NAME>_* 映射（不回落 dotenv / process.env）",
    )
  }
  return { baseUrl, apiKey }
}

// ── 证据重算 → 摘要（按父身份、并行、分开）─────────────────────────────────

/** 一个父代在本代 `E_g` 上的读数摘要（**目录不进提示词**） */
export function summariseV3PopEvidence(input: {
  readonly poolId: string | null
  readonly generation: number
  readonly records: LoadV3EvolutionEvidenceResult["records"]
  readonly report: LoadV3EvolutionEvidenceResult["report"]
}): string {
  const measured = input.report.metrics.map(m => {
    const n = m.distribution.measuredN
    const mean = n > 0 && m.distribution.mean !== null ? m.distribution.mean.toFixed(3) : "unavailable"
    return `${m.id} mean=${mean} (n=${n}; unavailable=${m.coverage.unavailable}; auc=${m.auc.estimate?.toFixed(3) ?? "unavailable"})`
  })
  const outcomes = new Map<string, number>()
  for (const row of input.records) {
    if (!row.runDir || !row.gameDir || ![0, 0.5, 1].includes(row.outcome)) continue
    const key = JSON.stringify([row.runDir, row.gameDir, row.planSide])
    if (outcomes.has(key) && outcomes.get(key) !== row.outcome) throw new V3OperatorError("missing-readings", "conflicting terminal outcomes for one training game")
    outcomes.set(key, row.outcome)
  }
  const values = [...outcomes.values()]
  const perMetric = measured.length > 0 ? measured.join(", ") : "（无可用指标读数）"
  return [
    `E_g(round=${input.generation}, pool=${input.poolId ?? "unpooled"})`,
    `records=${input.records.length}`,
    `training games=${values.length}, W/D/L=${[1, 0.5, 0].map(n => values.filter(v => v === n).length).join("/")}`,
    `metrics: ${perMetric}`,
  ].join("；")
}

/** 重算结果必须能对上该父的 General planId（否则两父证据串了 / 目录拿错了） */
export function assertV3PopEvidenceIdentity(input: {
  readonly parentLabel: string
  readonly expectedPlanId: string
  readonly records: LoadV3EvolutionEvidenceResult["records"]
}): void {
  if (input.records.length === 0) {
    throw new V3OperatorError(
      "missing-readings",
      `父代 ${input.parentLabel} 的本代证据为空：没有逐局记录就无法证明读数来自该父`,
    )
  }
  const planIds = new Set(input.records.map((record) => record.planId))
  if (planIds.size !== 1 || !planIds.has(input.expectedPlanId)) {
    throw new V3OperatorError(
      "missing-readings",
      `父代 ${input.parentLabel} 的本代证据不属于它：重算记录的 planId=[${[...planIds].join(", ")}]，`
        + `该父 General 是 ${input.expectedPlanId}（证据串父或目录拿错，拒绝）`,
    )
  }
}

// ── MetaInsight ↔ V3PopInsight 映射 ───────────────────────────────────────

/** 算子层四态 → 调度层四态（映射点唯一） */
export const V3_META_INSIGHT_TO_POP_CONVERGENCE: Readonly<Record<V3MetaInsightState, V3PopInsight["convergence"]>> = {
  "premature-convergence": "premature",
  "steady-improvement": "steady",
  "oscillation": "oscillating",
  "stagnation": "stalled",
}

/** 反向映射（调度层 → 算子层），`metaInject` 复用诊断时用 */
export function metaInsightStateOfPop(convergence: V3PopInsight["convergence"]): V3MetaInsightState {
  const found = (Object.keys(V3_META_INSIGHT_TO_POP_CONVERGENCE) as V3MetaInsightState[])
    .find((state) => V3_META_INSIGHT_TO_POP_CONVERGENCE[state] === convergence)
  return found ?? "stagnation"
}

/** 结构化诊断压成调度层一行 `insight`（结构化原文另存 sidecar） */
export function popInsightTextOf(insight: V3MetaInsight): string {
  return [
    insight.publicSummary,
    `强组件：${insight.strongComponents.join("；")}`,
    `盲区：${insight.blindSpots.join("；")}`,
    `方向：${insight.directions.map((direction) => `${direction.id}=${direction.name}`).join("；")}`,
  ].join("\n")
}

// ── 工厂 ──────────────────────────────────────────────────────────────────

/**
 * 生产端口装配。返回 `Pick<V3PopPorts, "crossover" | "metaInsight" | "metaInject">`，
 * 可直接塞进 `runV3PopulationCycle({ ports })`。
 *
 * 构造参数按约定：`{ config, workspaceRoot, ledger, ownCardFaces }`；另有可选的注入面
 * `env` / `llm` / `evidenceLoader` / `temperature` / `repairs`（测试与审计用）。
 */
export function createV3PopulationOperatorPorts(
  options: CreateV3PopOperatorPortsOptions,
): V3PopOperatorPorts {
  const config = options.config
  const workspaceRoot = options.workspaceRoot
  const env = options.env ?? {}
  const temperature = options.temperature ?? 0.2
  const evidenceLoader = options.evidenceLoader ?? loadV3EvolutionEvidence

  const roleRefs: Record<V3ActorModel["role"], V3ModelRefV1> = {
    author: config.models.author,
    reflect: config.models.reflect ?? config.models.author,
    rewrite: config.models.rewrite ?? config.models.author,
    metaInsight: config.models.metaInsight ?? config.models.author,
    crossover: config.models.crossover ?? config.models.author,
  }

  /** 缺省 LLM 端口：ledger binding + 显式端点/凭证（不碰 dotenv / process.env） */
  const llm: V3OperatorLlmPort = options.llm ?? (async (request) => {
    const role = request.role
    if (!roleRefs[role] || v3ActorModelOf(config, role).model !== request.model) throw new V3OperatorError("capability-refused", "operator role does not match the registered model")
    const endpoint = resolveV3PopEndpointOf(roleRefs[role]!, env)
    const result = await chatCompletion({
      system: request.system,
      user: request.user,
      model: request.model,
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      stream: true,
      binding: { ledger: options.ledger, baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey },
    })
    return {
      content: result.content,
      ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}),
      ...(result.usage !== undefined ? { usage: result.usage } : {}),
      ...(result.model !== undefined ? { model: result.model } : {}),
    }
  })

  const toolArm = v3ArmPartsOf(config.arm).tool === "tool"
  const ruleMaxCalls = v3ArmRuleCorMax(config.arm)
  const probEnabled = v3ArmUsesProbTool(config.arm)
  const telemetryEnabled = config.telemetryTool === true
  const telemetryLoadEnabled = telemetryEnabled || config.telemetryPush === true
  const pools: V3OperatorToolPoolSpec[] = toolArm
    ? [
        { pool: "rule", tools: [...V3_OPERATOR_SANDBOX_TOOLS], maxCalls: ruleMaxCalls, allowPreDraft: false },
        ...(probEnabled ? [{ pool: "prob" as const, tools: [...V3_PROB_TOOLS], maxCalls: V3_OPERATOR_PROB_CALLS, allowPreDraft: true }] : []),
        ...(telemetryEnabled ? [{ pool: "telemetry" as const, tools: [...V3_OPERATOR_TELEMETRY_TOOLS], maxCalls: V3_OPERATOR_TELEMETRY_CALLS, allowPreDraft: true }] : []),
      ]
    : []
  const probToolSet = new Set<string>(V3_PROB_TOOLS)
  const telemetryToolSet = new Set<string>(V3_OPERATOR_TELEMETRY_TOOLS)
  let activeTelemetryGames: TemporalTelemetryGame[] = []
  let cachedOwnDeckCards: ReadonlyMap<number, number> | null | undefined
  let cachedOppDeckCards: ReadonlyMap<number, number> | null | undefined
  const getOwnDeckCards = (): ReadonlyMap<number, number> | null => {
    if (cachedOwnDeckCards !== undefined) return cachedOwnDeckCards
    try { cachedOwnDeckCards = deckCountsFromCode(config.deckCode) } catch { cachedOwnDeckCards = null }
    return cachedOwnDeckCards
  }
  const getOppDeckCards = (target?: { opponentId?: string; deckCode?: string }): ReadonlyMap<number, number> | null => {
    const evoOpps = config.evolutionOpponents.flatMap((g) => g.opponents)
    if (target?.opponentId !== undefined) {
      const match = evoOpps.find((opp) => opp.id === target.opponentId)
      if (match === undefined) return null
      try { return deckCountsFromCode(match.deckCode) } catch { return null }
    }
    if (target?.deckCode !== undefined) {
      const match = evoOpps.find((opp) => opp.deckCode === target.deckCode)
      if (match === undefined) return null
      try { return deckCountsFromCode(match.deckCode) } catch { return null }
    }
    if (cachedOppDeckCards !== undefined) return cachedOppDeckCards
    if (evoOpps.length !== 1) { cachedOppDeckCards = null; return null }
    try { cachedOppDeckCards = deckCountsFromCode(evoOpps[0]!.deckCode) } catch { cachedOppDeckCards = null }
    return cachedOppDeckCards
  }
  const ruleSandboxRunner = options.ruleSandboxRunner ?? createEngineRuleSandboxRunner()
  /**
   * Tool 臂的沙盒端口：支持规则干跑池（`ruleCOR <= 2/4`）与可选精确概率池（`probCalls <= 2`，草稿前可调）。
   */
  const sandbox: V3OperatorRuleSandboxPort | undefined = toolArm
    ? {
      tools: pools.flatMap((p) => p.tools),
      ruleMaxCalls,
      pools,
      run: async (input) => {
        if (telemetryEnabled && telemetryToolSet.has(input.command.tool)) {
          const parsed = parseV3TelemetryCommand(input.command.request)
          if (!parsed.ok) {
            throw new V3OperatorError("invalid-input", `遥测工具命令不合法：${parsed.issues.join("；")}`, { operator: undefined, issues: [...parsed.issues] })
          }
          const startedAt = performance.now()
          const text = executeV3TelemetryQuery(activeTelemetryGames, parsed.command)
          return {
            text: formatV3TelemetryFeedback(text, input.budget?.used ?? 1, input.budget?.max ?? V3_OPERATOR_TELEMETRY_CALLS, parsed.command.maxChars),
            audit: {
              seq: nextSeq(),
              turn: input.turn ?? 0,
              tool: parsed.command.tool,
              pool: "telemetry",
              scenario: digestOf(parsed.command) ?? "",
              steps: [],
              accepted: true,
              code: null,
              requestedSteps: 0,
              reportedSteps: 0,
              firstFailureIndex: null,
              detailRedacted: null,
              draftDigest: null,
              wallMs: Math.round(performance.now() - startedAt),
            },
          }
        }
        if (probEnabled && probToolSet.has(input.command.tool)) {
          const parsedProb = parseV3ProbCommand(input.command.request)
          if (!parsedProb.ok) {
            throw new V3OperatorError("invalid-input", `概率工具命令不合法：${parsedProb.issues.join("；")}`, { operator: undefined, issues: parsedProb.issues })
          }
          const startedAt = performance.now()
          const cmd = parsedProb.command
          const calcRes = cmd.tool === "calc_dice_feasibility"
            ? calcDiceFeasibility(cmd.input)
            : cmd.tool === "calc_draw_feasibility"
              ? (() => {
                  const own = getOwnDeckCards()
                  if (own === null) throw new V3OperatorError("invalid-input", "无法解码己方牌表，不能执行 calc_draw_feasibility", { operator: undefined })
                  return calcDrawFeasibility(cmd.input, own, { gameVersion: config.gameVersion })
                })()
              : calcOppHoldProb(cmd.input, getOppDeckCards(cmd.input))
          const wallMs = Math.round(performance.now() - startedAt)
          if (!calcRes.ok) {
            throw new V3OperatorError("invalid-input", `${calcRes.code}: ${calcRes.detail}`, { operator: undefined })
          }
          return {
            text: formatV3ProbFeedback(calcRes, {
              probUsed: input.budget?.used ?? 1,
              probMax: input.budget?.max ?? V3_OPERATOR_PROB_CALLS,
              ruleUsed: 0,
              ruleMax: ruleMaxCalls,
            }),
            audit: {
              seq: nextSeq(),
              turn: input.turn ?? 0,
              tool: cmd.tool,
              pool: "prob",
              scenario: digestOf([cmd.tool, cmd.input]) ?? "",
              steps: [],
              accepted: true,
              code: null,
              requestedSteps: 0,
              reportedSteps: 0,
              firstFailureIndex: null,
              detailRedacted: null,
              draftDigest: input.draft === null || input.draft === undefined ? null : (digestOf(input.draft) ?? null),
              wallMs,
            },
          }
        }
        // ① 协议层：把模型那条命令解析成规范命令（**丢掉 `action` 信封**，闭集校验）
        const parsed = parseV3SandboxCommand(input.command.request)
        if (!parsed.ok) {
          throw new V3OperatorError(
            "invalid-input",
            `沙盒命令不合法（${parsed.issues.length} 项）：${parsed.issues.join("；")}`,
            { operator: undefined, issues: parsed.issues },
          )
        }
        const command = parsed.command
        // ② 引擎：只吃载荷，`{tool, opening|line, ownHand, ownDice, rounds}`
        const startedAt = performance.now()
        const result = await runV3RuleSandbox({
          deckCode: config.deckCode,
          gameVersion: config.gameVersion,
          draft: input.draft,
          request: {
            tool: command.tool,
            ...(command.tool === "dry_run_opening" ? { opening: command.steps } : { line: command.steps }),
            ownHand: command.ownHand,
            ownDice: command.ownDice,
            rounds: command.rounds,
          },
          runner: ruleSandboxRunner,
        })
        const wallMs = Math.round(performance.now() - startedAt)
        // ③ 公开面：走 CLI 的**白名单结构化投影**再格式化（不是把引擎原文直接回注）
        const projected = projectV3SandboxResult(result, {
          requestedSteps: command.steps.length,
          rounds: command.rounds,
          tool: command.tool,
        })
        // ④ 记录：形状 = CLI 侧 `V3SandboxCallRecord`（离线审计同一判据）
        //
        // `scenario` 只含**可比事实**：工具 + 版本 + 轮数 + 有序步序 + 己方手牌/骰面。
        // 刻意**不含草稿**——改稿重跑要靠 `scenario` 相等才配得上对，草稿用 `draftDigest` 分辨。
        const draftDigest = input.draft === null || input.draft === undefined
          ? null
          : (digestOf(input.draft) ?? null)
        const scenario = digestOf([
          command.tool,
          config.gameVersion,
          command.rounds,
          command.steps.map((step) => stepTokenOf(step)),
          command.ownHand.slice(),
          command.ownDice.slice(),
        ]) ?? ""
        const steps = projected.steps.map((step) => ({
          index: step.index,
          ok: step.ok,
          code: step.code,
        }))
        const firstFailure = steps.find((step) => !step.ok) ?? null
        const failureDetail = typeof result.failure?.detail === "string" ? result.failure.detail : null
        return {
          text: formatV3SandboxFeedback(projected, input.budget ?? { used: 1, max: V3_OPERATOR_SANDBOX_CALLS }),
          audit: {
            seq: nextSeq(),
            turn: input.turn ?? 0,
            tool: command.tool,
            scenario,
            steps,
            accepted: true,
            code: firstFailure === null ? null : (firstFailure.code ?? null),
            requestedSteps: command.steps.length,
            reportedSteps: steps.length,
            firstFailureIndex: projected.firstFailureIndex,
            detailRedacted: failureDetail === null ? null : redactSandboxDetail(failureDetail, 160) ?? null,
            draftDigest,
            wallMs,
          },
        }
      },
    }
    : undefined

  const operators = createV3PopulationOperators({
    config,
    strictV3Control: options.strictV3Control,
    llm,
    ownCardFaces: options.ownCardFaces,
    temperature,
    ...(toolArm ? { toolArm: true } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(options.repairs !== undefined ? { repairs: options.repairs } : {}),
    ...(options.me2Guardrails === true ? { me2Guardrails: true } : {}),
    ...(options.strictPlanValidation === true ? { strictPlanValidation: true } : {}),
    ...(options.me2NarrowGlobalGuard === true ? { me2NarrowGlobalGuard: true } : {}),
  })

  /** 父/最优产物 → 已装载 General（父级 portfolio loader） */
  const loadGeneralOf = async (artifact: V3PopArtifact, label: string): Promise<{
    planId: string
    plan: V3OperatorParent["plan"]
  }> => {
    try {
      const loaded = await loadPortfolioWithValidation(artifact.portfolio)
      const plan = loaded.portfolio.general
      const issues = [...generalLayerIssues(plan, config), ...populationExpressionIssues(plan, config, options.strictV3Control)]
      if (issues.length || loaded.portfolio.singles.length || behaviorIdOf([{ route: "general", plan }], v3ConfigRunIdentityOf(config)) !== artifact.behaviorId) throw new Error(`expected a matching General-only parent: ${issues.join("; ")}`)
      return { planId: loaded.portfolio.generalId, plan }
    } catch (error) {
      throw new V3OperatorError(
        "invalid-artifact",
        `${label} 的 portfolio 装载失败（${artifact.portfolio}）：`
          + `${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  /** 单父的本代读数摘要：该父自己的 dirs、自己的身份 */
  const summaryOfParent = async (input: {
    readonly planId: string
    readonly plan: AnyGamePlanV1V2
    readonly trainingDirs: readonly string[]
    readonly generation: number
    readonly label: string
  }): Promise<{ summary: string; telemetryGames: TemporalTelemetryGame[] }> => {
    if (!Array.isArray(input.trainingDirs) || input.trainingDirs.length === 0) {
      throw new V3OperatorError(
        "missing-readings",
        `${input.label} 没有本代训练目录（parentTrainingDirs 必须与 parents 一一对应且非空）`,
      )
    }
    const loaded = await evidenceLoader({
      runDirs: [...input.trainingDirs],
      side: 0,
      round: input.generation,
      seedPoolsPath: resolve(workspaceRoot, config.seedPoolsPath),
      metricSetPath: resolve(workspaceRoot, config.metrics.setPath),
      metricIds: [...config.metrics.metricIds],
    })
    if (loaded.errors.length > 0) {
      throw new V3OperatorError(
        "missing-readings",
        `${input.label} 的本代证据重算失败（${loaded.errors.length} 项）：\n`
          + loaded.errors.slice(0, 6).map((issue) => `  - ${issue}`).join("\n"),
      )
    }
    assertV3PopEvidenceIdentity({ parentLabel: input.label, expectedPlanId: input.planId, records: loaded.records })
    const baseSummary = summariseV3PopEvidence({
      poolId: loaded.poolId,
      generation: input.generation,
      records: loaded.records,
      report: loaded.report,
    })
    let summary = baseSummary
    if (isRoundEconomyPanelEnabled()) {
      const econGroups = await loadRoundEconomyGroups(
        input.trainingDirs.map((dir) => ({ label: basename(dir), dir })),
        0,
        getData(config.gameVersion as Parameters<typeof getData>[0]),
      )
      const econText = formatRoundEconomyReflectSection(econGroups, { maxChars: 1600 })
      summary = `${baseSummary}\n\n${econText}`
    }
    if (!telemetryLoadEnabled) return { summary, telemetryGames: [] }
    const telemetry = options.telemetryGamesLoader !== undefined
      ? await options.telemetryGamesLoader({
          plan: input.plan,
          trainingDirs: input.trainingDirs,
          generation: input.generation,
          label: input.label,
        })
      : await (async () => {
          const groups = await Promise.all(input.trainingDirs.map(async (dir) => {
            const summaryPath = join(dir, "summary.json")
            const summary = JSON.parse(await readFile(summaryPath, "utf8")) as Record<string, unknown>
            return { dir, label: basename(dir), plan: input.plan, summary }
          }))
          return loadTemporalTelemetryGames({ groups, side: 0, gameData: getData(config.gameVersion as Parameters<typeof getData>[0]) })
        })()
    if (telemetry.errors.length > 0) {
      throw new V3OperatorError("missing-readings", `${input.label} 的 E_r 遥测装载失败：${telemetry.errors.join("；")}`)
    }
    return { summary, telemetryGames: [...telemetry.games] }
  }

  /**
   * 落盘并转成调度层产物（**不带来源枚举**：机制由 `plan` 机械提取）。
   *
   * `summary` 与 `thoughtSummary` 分工不同、都要真的写到磁盘上：
   * - `summary`：一行/几行**来源与改进摘要**（crossover 的双父 provenance、ME2 的 variantNote）；
   * - `thoughtSummary`：模型给的 200–300 计量词公开设计说明（cycle 据此记 TH）。
   */
  const land = async (input: {
    readonly outDir: string
    readonly candidateId: string
    readonly tag: string
    readonly plan: V3OperatorParent["plan"]
    readonly origin: "crossover" | "insight-mapping"
    readonly summary?: string
    readonly thoughtSummary: string
    readonly contributions?: V3PopArtifact["contributions"]
    readonly provenance?: readonly string[]
    /** 真实修错账（Tool 臂含沙盒计数）；给了就落 `correction.json` */
    readonly counts?: V3OperatorCorrectionCounts
    /** 试跑记录（Tool 臂）；非空就落 `sandbox-audit.json`（CLI 同一份契约） */
    readonly audits?: readonly V3OperatorSandboxAudit[]
  }): Promise<V3PopArtifact> => {
    const context = { deckCode: config.deckCode, gameVersion: config.gameVersion, opponent: { kind: "unknown_deck" as const } }
    const plan = normalizeV3PopArtifactPlan(input.plan, { context })
    const layerIssues = generalLayerIssues(plan, config)
    if (layerIssues.length) throw new V3OperatorError("invalid-artifact", layerIssues.join("; "), { candidateScoped: true })
    const landed = await landV3PopArtifact({
      outDir: input.outDir,
      candidateId: input.candidateId,
      mechanism: input.origin,
      ...(config.arm === "v4-me-mental" ? { identity: v3ConfigRunIdentityOf(config) } : {}),
      plan,
      context,
      tag: input.tag,
      author: v3ActorModelOf(config, input.origin === "crossover" ? "crossover" : "rewrite").model,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      thoughtSummary: input.thoughtSummary,
      ...(input.counts !== undefined ? { counts: input.counts } : {}),
      ...(input.audits !== undefined && input.audits.length > 0 ? { audits: input.audits } : {}),
    })
    return {
      behaviorId: landed.behaviorId,
      dir: landed.dir,
      portfolio: landed.portfolio,
      plan: landed.plan as V3PopArtifact["plan"],
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      thoughtSummary: input.thoughtSummary,
      ...(input.contributions !== undefined ? { contributions: input.contributions } : {}),
      ...(input.provenance !== undefined ? { enhancements: { provenance: input.provenance } } : {}),
    }
  }

  return {
    async crossover(input) {
      const [first, second] = input.parents
      // ① 两父 General 并行装载（各自 portfolio，互不共享目录）
      const [parentA, parentB] = await Promise.all([
        loadGeneralOf(first, "parentA"),
        loadGeneralOf(second, "parentB"),
      ])
      // ② 两父本代证据并行重算（**各自**的 dirs；摘要而非目录进提示词）
      const [readingsA, readingsB] = await Promise.all([
        summaryOfParent({
          planId: parentA.planId,
          plan: parentA.plan,
          trainingDirs: input.parentTrainingDirs[0],
          generation: input.generation,
          label: "parentA",
        }),
        summaryOfParent({
          planId: parentB.planId,
          plan: parentB.plan,
          trainingDirs: input.parentTrainingDirs[1],
          generation: input.generation,
          label: "parentB",
        }),
      ])
      activeTelemetryGames = [...readingsA.telemetryGames, ...readingsB.telemetryGames]
      const pushA = config.telemetryPush === true
        ? `\n\n# Temporal telemetry (filtered E_r summary)\n${formatV3TelemetryPush(readingsA.telemetryGames)}`
        : ""
      const pushB = config.telemetryPush === true
        ? `\n\n# Temporal telemetry (filtered E_r summary)\n${formatV3TelemetryPush(readingsB.telemetryGames)}`
        : ""
      let result: Awaited<ReturnType<typeof operators.crossoverRaw>>
      try {
        result = await operators.crossoverRaw({
          parentA: { planId: parentA.planId, plan: parentA.plan, readings: `${readingsA.summary}${pushA}` },
          parentB: { planId: parentB.planId, plan: parentB.plan, readings: `${readingsB.summary}${pushB}` },
        })
      } finally {
        activeTelemetryGames = []
      }
      const topology = mechanismSummaryOf(result.plan as never).topologyHash
      try {
        const artifact = await land({
          outDir: input.outDir,
          candidateId: `g${input.generation}-ne${input.neRound}-crossover-${topology}`,
          tag: `g${input.generation}-ne${input.neRound}`,
          plan: result.plan,
          origin: "crossover",
          thoughtSummary: result.thoughtSummary,
          summary: `improvements: ${result.provenance.improvements.map((item) => item.path).join(", ") || "（无）"}；`
            + `COR=${result.counts.repairs}（${result.counts.attempts} 次调用，沙盒 ${result.counts.sandboxCalls} 次）`,
          counts: result.counts,
          ...(result.audits.length > 0 ? { audits: result.audits } : {}),
          contributions: [
            { parentBehaviorId: first.behaviorId, modules: result.provenance.units.filter(u => u.from === "parentA").map(u => u.path) },
            { parentBehaviorId: second.behaviorId, modules: result.provenance.units.filter(u => u.from === "parentB").map(u => u.path) },
          ],
          provenance: [
            `parentA(${parentA.planId.slice(0, 12)}): ${result.provenance.units.filter((unit) => unit.from === "parentA").map((unit) => unit.path).join(", ") || "（无）"}`,
            `parentB(${parentB.planId.slice(0, 12)}): ${result.provenance.units.filter((unit) => unit.from === "parentB").map((unit) => unit.path).join(", ") || "（无）"}`,
          ],
        })
        await appendV3OperatorTranscript(join(artifact.dir, "operator.transcript.jsonl"), result.transcript)
        return artifact
      } catch (error) {
        if (error instanceof V3OperatorError) error.withTranscript(result.transcript)
        throw error
      }
    },

    async metaInsight(input) {
      // 只把调度方已裁剪的 `modelSection` 交给模型：`withheld` 永不进提示词
      const modelSection = input.modelSection.trim()
      if (modelSection.length === 0) {
        throw new V3OperatorError("invalid-input", "metaInsight 需要非空的 modelSection（已裁剪的模型可读段）")
      }
      const result = await operators.metaInsight({
        generation: input.generation,
        history: modelSection,
        outDir: input.outDir,
      })
      return {
        convergence: V3_META_INSIGHT_TO_POP_CONVERGENCE[result.convergence],
        insight: popInsightTextOf(result.insight),
        // **结构原样带出**：ME1 的完整产物挂在这里，ME2 只校验透传，绝不重建
        structured: result.insight,
      } as V3PopInsightWithStructure
    },

    async metaInject(input) {
      const faces = input.ownFaces.map((face) => face.trim()).filter((face) => face.length > 0)
      if (faces.length === 0) {
        throw new V3OperatorError("invalid-input", "metaInject 需要非空 ownFaces（己方完整卡面）")
      }
      if (input.count !== 1 && input.count !== 2) {
        throw new V3OperatorError("invalid-input", `metaInject 的 count 只能是 1 或 2（实为 ${JSON.stringify(input.count)}）`)
      }
      // ME1 的**同一份结构**：只做校验与透传，绝不重建、绝不补造任何一行
      const carried = (input.insight as V3PopInsightWithStructure).structured
      if (carried === undefined) {
        throw new V3OperatorError(
          "invalid-input",
          "metaInject 收到的 insight 不含 structured：ME1 的结构必须原样传下来"
            + "（本层拒绝伪造诊断——没有结构就不做 ME2）",
        )
      }
      const structureIssues = metaInsightIssues(carried)
      if (structureIssues.length > 0) {
        throw new V3OperatorError(
          "invalid-input",
          `metaInject 收到的 structured 不是合法 MetaInsight（${structureIssues.length} 项）：\n`
            + structureIssues.slice(0, 6).map((issue) => `  - ${issue}`).join("\n"),
          { issues: structureIssues },
        )
      }
      const insight = carried as V3MetaInsight
      // `best` 只给身份与树：**不夹读数**（ME2 不读对局证据）；planId 取真实 General 的 planId
      const bestLoaded = input.best === null ? null : await loadGeneralOf(input.best, "best")
      const hStar = input.best === null || bestLoaded === null
        ? null
        : { planId: bestLoaded.planId, plan: bestLoaded.plan }
      const result = await operators.insightMappingRaw({
        count: input.count,
        insight,
        ownCardFaces: faces.join("\n"),
        hStar,
      })
      try {
        if (result.variants.length !== input.count) {
          throw new V3OperatorError(
            "static-check-failed",
            `metaInject 请求 ${input.count} 棵、模型产出 ${result.variants.length} 棵（数量必须一致，不静默补齐）`,
          )
        }
        const uniqueArtifacts: V3PopArtifact[] = []
        const seenBehaviors = new Set<string>()
        const slotFailures: Array<{ index: number; code: V3OperatorError["code"]; message: string }> = []
        const transcriptSequence = { next: 1 }
        for (const [index, variant] of result.variants.entries()) {
          const topology = mechanismSummaryOf(variant.plan as never).topologyHash
          let landed: V3PopArtifact
          try {
            landed = await land({
              outDir: input.outDir,
              candidateId: `g${input.generation}-meta-${index + 1}-${topology}`,
              tag: `g${input.generation}`,
              plan: variant.plan,
              origin: "insight-mapping",
              thoughtSummary: variant.thoughtSummary,
              summary: `${variant.variantNote}；COR=${result.counts.repairsByCandidate[index] ?? 0}（第 ${index + 1} 棵）`,
              ...(result.audits.length > 0 ? { audits: result.audits } : {}),
              counts: {
                attempts: result.counts.attempts,
                repairs: result.counts.repairsByCandidate[index] ?? 0,
                repairsByCandidate: [result.counts.repairsByCandidate[index] ?? 0],
                sandboxCalls: index === 0 ? result.counts.sandboxCalls : 0,
                sandboxRefused: index === 0 ? result.counts.sandboxRefused : 0,
              },
            })
          } catch (error) {
            if (error instanceof V3OperatorError && error.candidateScoped) {
              slotFailures.push({ index, code: error.code, message: error.message })
              continue
            }
            if (error instanceof V3OperatorError) error.withTranscript(result.transcript)
            throw error
          }
          if (seenBehaviors.has(landed.behaviorId)) {
            slotFailures.push({
              index,
              code: "static-check-failed",
              message: `metaInject: 第 ${index + 1} 棵候选与已有候选出现相同 behaviorId（${landed.behaviorId}）：不是不同架构`,
            })
            continue
          }
          seenBehaviors.add(landed.behaviorId)
          uniqueArtifacts.push(landed)
        }
        if (slotFailures.length > 0) {
          const first = slotFailures[0]!
          throw new V3OperatorError(
            first.code,
            slotFailures.map((failure) => `slot ${failure.index + 1}: ${failure.message}`).join("；"),
            {
              operator: "insightMapping",
              issues: slotFailures.map((failure) => failure.message),
              attempts: result.counts.attempts,
              candidateScoped: true,
              ...(uniqueArtifacts.length > 0 ? { partialArtifacts: uniqueArtifacts } : {}),
              transcript: result.transcript,
            },
          )
        }
        await appendV3OperatorTranscript(join(input.outDir, "operator.transcript.jsonl"), result.transcript, transcriptSequence)
        return uniqueArtifacts
      } catch (error) {
        if (error instanceof V3OperatorError) error.withTranscript(result.transcript)
        throw error
      }
    },
  }
}

/** 短名别名（同一实现的另一导出；调度方按长名 `createV3PopulationOperatorPorts` 调用） */
export const createV3PopOperatorPorts = createV3PopulationOperatorPorts

/** 写一份 insight sidecar（供报告/审计；不进模型） */
export async function writeV3PopInsightSidecar(input: {
  readonly outDir: string
  readonly generation: number
  readonly insight: V3PopInsight
  readonly history?: V3HistoryV1
}): Promise<string> {
  const path = resolve(input.outDir, `meta-insight.g${input.generation}.json`)
  if (existsSync(path)) {
    throw new V3OperatorError("stale-output", `insight 侧档已存在（${path}）：不覆盖旧产物`)
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(
    path,
    `${JSON.stringify({ generation: input.generation, ...input.insight }, null, 2)}\n`,
    { encoding: "utf-8", flag: "wx" },
  )
  return path
}
