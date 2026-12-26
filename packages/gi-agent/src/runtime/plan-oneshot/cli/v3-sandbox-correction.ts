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
 * `--v3-sandbox` 的 CLI 适配器：把确定性规则沙盒接进 harness 的**修错回合**。
 *
 * ## 它解决什么
 *
 * V3 四臂对照里 `*-tool`（生产 Tool 臂）本该能**真的试跑**起手与声明线，而不是心算。
 * 本模块就是那条通道：模型在 JSON 命令协议里发一条 `{"action":"sandbox", ...}`，
 * 适配器校验 → 调引擎（`../v3-rule-sandbox.js` 的 `runV3RuleSandbox`）→ 只把**受限但
 * 真实**的公开读数回注。引擎的请求/结果类型直接 `import type` 自该模块（单一真源，
 * 不在这里抄一份会漂移的影子接口）。
 *
 * ## 请求（模型声明的自方事实，闭集）
 *
 * ```
 * {"action":"sandbox","tool":"dry_run_opening","opening":[<action spec>...],
 *  "ownHand":[<卡牌 defId>...],"ownDice":[<骰面 1..8>...],"rounds":1}
 * ```
 *
 * `ownHand` / `ownDice` 必填：干跑必须基于**模型当时声称的手牌与骰面**，否则
 * 「能不能支付」是引擎替模型假设出来的，等于替模型做题。**没有 `opponentDeckCode`**：
 * 对手是同一只固定空动作木桩（四臂同木桩 ⇒ 对照不受对手选择影响），模型不能改。
 *
 * ## 公开读数（白名单投影，`projectV3SandboxResult`）
 *
 * 模型看到的是内核**逐拍明示**的真实读数，不是干巴巴的 ok/code：
 * - 本拍**实付骰面**（`paidDice`，内核 `usedDice` 的那一份）与**骰费数量**（`usedDice`）
 *   ——**不是**前后净差（打牌会返骰、调和会补骰）；
 * - 本拍前后**己方骰面**、双方角色 HP、能量与场上效果（都取内核快照，数组封顶）；
 * - 命中的 `ruleKey` / `intentKey` / `scriptKey`（内核逐拍明示，缺字段才退回解析）；
 * - `thenMiss` / `checkpointFail`（内核逐拍显式布尔；未报告 = `null`）；
 * - **优先级抢占诊断**：`declaredAction`（模型声明的）、`chosenAction`（引擎实际提交的）、
 *   `expectedAction`（影子臂在同一行动面的选择）与 `diverged`（声明与影子臂分歧）。
 *   没有这三格，"声明动作没过"就看不出是被哪个动作抢走了位子；
 * - **`executed`**：本拍是否**真的执行**（`false` = 只判定未执行，读数不能当执行证据）；
 * - 引擎顶层的**位置保真缺口** `unavailable`（如 `opening_dice_effect_not_preserved`）
 *   与收束原因 `ended`——**绝不隐藏**"这一枪位置不保真"这件事。
 *
 * 引擎的 `detail` 原文、`matchedReason`、`requiredCost` 原样、路径、env、完整 state dump、
 * trace 指针**一个都不进模型上下文**：文本只留**枚举形**与**数值**白名单
 * （动作令牌必须落在五值 `action_case` 闭集内，原因码必须是小写蛇形），其余一律
 * `unknown` / `unclassified`；`detail` 只在本地诊断记录里留截断脱敏副本。
 *
 * ## 预算（父线口径）
 *
 * - **每次实际执行的沙盒调用最多补一轮**（`+1` 请求），**总 COR ≤ 2**；
 * - **没调用工具就绝不加轮**（不存在"白给的额外轮次"）；
 * - 补出来的那一轮**追加**在 `maxTurns` 之外，所以修错之后**照样还能 final**。
 *
 * 本模块只负责「一次调用值不值得执行 / 回注什么」；加轮记账在 `agent-loop.ts` 的
 * `sandboxCorrection` 分支（`stats.sandbox.corGranted`）。
 *
 * ## 其它硬纪律
 *
 * 1. **零 IO**：不读盘、不发网络请求、不 import `node:fs` / `node:net`。
 * 2. **不发起 LLM 调用、不碰 `maxTokens`**：工具执行零成本；模型那一轮请求是普通
 *    请求，照旧走 `chatCompletion` 的 `reserveCall`/`settleCall` 同一台账。
 * 3. **不写环境状态给模型**：回注只有公开读数 + COR 用量。
 * 4. **无 `--v3-sandbox` ⇒ 本模块不被构造**：协议无 `sandbox` 命令、提示词无本段、
 *    harness 无 `sandbox` 键 ⇒ Mental 臂既有提示与产物**逐字节不变**。
 *
 * 诊断面（`snapshot()`，只落 harness 旁档、不进模型）：`records` 每次调用、
 * `breaks` **修复序列断裂**（协议拒收 / 预算耗尽 / 引擎异常 / 重复请求无新信息 /
 * 受理后工作稿未变 / 先 line 后 opening / final 已采纳后仍调用）、`checkpoints`
 * 每个检查点的工作稿摘要与预算余量。
 */

import { createHash } from "node:crypto"

import type { ActionSpecV1 } from "../game-plan-v1.js"
import {
  calcDiceFeasibility,
  calcDrawFeasibility,
  calcOppHoldProb,
  deckCountsFromCode,
  V3_PROB_DICE_ELEMENTS,
  V3_PROB_RESPONSE_BUCKETS,
  V3_PROB_TOOLS,
  type CalcDiceFeasibilityInput,
  type CalcDiceFeasibilityResult,
  type CalcDrawFeasibilityInput,
  type CalcDrawFeasibilityResult,
  type CalcOppHoldProbInput,
  type CalcOppHoldProbResult,
  type V3ProbTool,
} from "../v3-prob-calc.js"
import type {
  V3RuleSandboxRequest as EngineRequest,
  V3RuleSandboxResult as EngineResult,
  V3RuleSandboxRunner,
  V3RuleSandboxStepResult as EngineStep,
} from "../v3-rule-sandbox.js"
import { parseRuleKey, parsedIntentIdOf } from "../rule-key.js"
import {
  executeV3TelemetryQuery,
  formatV3TelemetryFeedback,
  parseV3TelemetryCommand,
  V3_TELEMETRY_MAX_CALLS,
  V3_TELEMETRY_TOOLS,
  type V3TelemetryTool,
} from "../v3-telemetry.js"
import type { TemporalTelemetryGame } from "../temporal-telemetry.js"

/** 两个工具（闭集；与引擎 `V3_RULE_SANDBOX_TOOLS` 同词） */
export const V3_SANDBOX_TOOLS = ["dry_run_opening", "simulate_line"] as const
export type V3SandboxTool = (typeof V3_SANDBOX_TOOLS)[number]

/** 三个精确概率工具（闭集；只在 `--v3-prob-tool` 开启时放行） */
export const V3_SANDBOX_PROB_TOOLS = V3_PROB_TOOLS
export type V3SandboxProbTool = V3ProbTool
export type V3SandboxTelemetryTool = V3TelemetryTool
export type V3SandboxAnyTool = V3SandboxTool | V3SandboxProbTool | V3SandboxTelemetryTool

/** COR 上限：整 run 最多 2 次「工具补轮」；硬夹紧，传更大也只给 2 */
export const V3_SANDBOX_COR_MAX = 2
/** 概率计算池上限：独立子池最多 2 次 */
export const V3_SANDBOX_PROB_COR_MAX = 2
/** Read-only training-replay telemetry pool limit. */
export const V3_SANDBOX_TELEMETRY_COR_MAX = V3_TELEMETRY_MAX_CALLS
/** 匹配对照臂（B+）放开后的规则池上限 */
export const V3_SANDBOX_EXTENDED_RULE_COR_MAX = 4
/** 每次工具调用最多补几轮 */
export const V3_SANDBOX_GRANT_PER_CALL = 1

/** 单次请求的动作步数上限（与引擎 `V3_RULE_SANDBOX_MAX_STEPS` 同值） */
export const V3_SANDBOX_MAX_STEPS = 8
/**
 * 单次请求公开给模型的步数上限。
 *
 * 与 `V3_SANDBOX_MAX_STEPS` **同值**：原始最多 8 拍，公开若截到 6 会让第 7/8 拍的断点
 * 完全盲（模型看不到自己那两拍过没过，等于把"能不能收尾"的信息藏掉）。截断只在防御
 * 性场景（引擎回了超过上限的行）触发，并照旧只报标志、不回注尾部。
 */
export const V3_SANDBOX_MAX_PUBLIC_STEPS = 8
/** 公开盘面的角色数上限（双方各自最多 4 个角色） */
export const V3_SANDBOX_MAX_SNAPSHOT_ENTRIES = 4
/** 公开效果短令牌上限 / 单个令牌长度 */
export const V3_SANDBOX_MAX_EFFECTS = 6
export const V3_SANDBOX_MAX_TOKEN_CHARS = 32
/** 手牌声明上限（与引擎 `V3_RULE_SANDBOX_MAX_HAND` 同值：引擎 maxHandsCount = 10） */
export const V3_SANDBOX_MAX_HAND = 10
/** 骰面声明上限（与引擎 `V3_RULE_SANDBOX_MAX_DICE` 同值） */
export const V3_SANDBOX_MAX_DICE = 16
/** V4 场景：回合上界（与引擎 `V3_RULE_SANDBOX_MAX_SCENARIO_ROUND` 同值） */
export const V3_SANDBOX_MAX_SCENARIO_ROUND = 15
/** V4 场景：单侧角色数上限（与引擎 `V3_RULE_SANDBOX_MAX_SCENARIO_CHARACTERS` 同值） */
export const V3_SANDBOX_MAX_SCENARIO_CHARACTERS = 4

/** `reason` / 引擎 detail 在**本地诊断**里的截断长度（不进模型） */
export const V3_SANDBOX_MAX_DETAIL_CHARS = 160

/** 骰面取值域（core `DiceType`：1..7 元素，8 万能） */
const DICE_FACE_MIN = 1
const DICE_FACE_MAX = 8

/** 原因码形状：小写蛇形，长度受限。不满足 ⇒ 投影成 `unclassified`。 */
const SANDBOX_CODE_RE = /^[a-z][a-z0-9_]{0,31}$/
/**
 * 顶层**位置保真缺口**码的形状：与原因码同族但更长
 * （`opening_hand_effect_not_preserved` = 34 字符，按 32 截会把整类缺口吞掉）。
 */
const SANDBOX_POSITION_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/
/** 动作 / 效果令牌形状（短标识；带路径或空格的原文一律不通过） */
const SANDBOX_ACTION_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_.:+-]{0,31}$/
/** rule/intent/script 键：允许更长的层键形态（`general:intent:A:global:3`） */
const SANDBOX_LAYER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:+/-]{0,63}$/

/** 引擎契约（`import type` 自 `../v3-rule-sandbox.js`；这里只做别名，避免抄影子接口） */
export type V3RuleSandboxEngine = V3RuleSandboxRunner
export type V3RuleSandboxRequest = EngineRequest
export type V3RuleSandboxResult = EngineResult
export type V3RuleSandboxStep = EngineStep

/** 引擎不可用（模块缺失 / 没导出 `runV3RuleSandbox` / 导出不是函数） */
export class V3SandboxEngineUnavailableError extends Error {
  constructor(message: string, readonly attempted: readonly string[]) {
    super(message)
    this.name = "V3SandboxEngineUnavailableError"
  }
}

/** 旗标闸错误（`--v3-sandbox` 给了但 `--evolution-v3` 没给） */
export class V3SandboxGateError extends Error {
  constructor(readonly detail: string) {
    super(detail)
    this.name = "V3SandboxGateError"
  }
}

// ── 协议：解析（统一正向 / 拒绝）──────────────────────────────────────────────

/**
 * 协议校验后的声明盘面（V4 场景；中盘转换 / 斩杀）。
 *
 * 与引擎 `V3RuleSandboxScenario` 同形（单一真源在引擎：`import type`，这里不抄影子接口）。
 * 只含**公开**读数：回合数 / 双方角色 HP 与充能 / 谁是对手出战角色。
 */
export type V3SandboxScenarioCommand = NonNullable<EngineRequest["scenario"]>

/** 协议校验后的规范命令 */
export interface V3SandboxCommand {
  tool: V3SandboxTool
  /** 按顺序的动作规格（两个工具共用同一个有序数组） */
  steps: readonly ActionSpecV1[]
  ownHand: readonly number[]
  ownDice: readonly number[]
  rounds: 1 | 2
  /** 声明盘面（只在 `v4Scenarios` 开启时可能出现在这里；缺省省略） */
  scenario?: V3SandboxScenarioCommand
}

/** `parseV3SandboxCommand` 的选项 */
export interface V3SandboxCommandOptions {
  /**
   * V4 场景开关（`--evolution-v4`）。**缺省 false ⇒ `scenario` 按未知键拒收**
   * （旧臂的受理/拒绝口径与错误文案逐字节不变）。
   */
  v4Scenarios?: boolean
}

/** 协议校验结果：正向受理 / 拒绝（拒绝不执行引擎、不消耗 COR、不加轮） */
export type V3SandboxCommandParse =
  | { ok: true; command: V3SandboxCommand }
  | { ok: false; issues: string[] }

/** 每步允许的键（闭集；与引擎 `ACTION_SPEC_KEYS` 同一闭集） */
const ACTION_SPEC_KEYS: ReadonlySet<string> = new Set([
  "action_case",
  "skill_type",
  "skill_def_id",
  "card_def_id",
  "target",
  "card_tag",
  "damage_min",
  "kills",
  "allow_effectless",
  "discard",
])

/** 命令顶层允许的键（闭集；`action` 由协议层吃掉） */
const COMMAND_KEYS: ReadonlySet<string> = new Set([
  "action",
  "tool",
  "opening",
  "line",
  "ownHand",
  "ownDice",
  "rounds",
])

/**
 * V4 场景（`--evolution-v4`）额外放行的键。
 *
 * 刻意**不并进** `COMMAND_KEYS`：旧臂（含 V3 四臂里的 Mental/Tool 两臂）必须继续把
 * `scenario` 当未知键拒收，错误文案也要逐字节不变——否则等于给旧臂悄悄开了一个新面。
 */
const V4_COMMAND_KEYS: ReadonlySet<string> = new Set(["scenario"])

const ACTION_CASES: ReadonlySet<string> = new Set(["useSkill", "playCard", "switchActive", "declareEnd", "elementalTuning"])
const SKILL_TYPES: ReadonlySet<string> = new Set(["normal_attack", "elemental_skill", "burst"])
/**
 * 动作目标段的**枚举白名单**（引擎 `expectedAction` / `chosenAction` 的目标只会是这一类
 * 短枚举或纯 defId）。不在表里的一律不投影——防止把自由文本当目标回注给模型。
 */
const SANDBOX_TARGET_ENUMS: ReadonlySet<string> = new Set([
  "opponent.active",
  "opponent.benched",
  "self.active",
  "self.benched",
  "hand",
  "none",
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

/**
 * 协议正向/拒绝的**唯一**入口（纯函数：不碰 IO、不调引擎、不改状态）。
 *
 * 受理条件（全真才受理，任一不满足即整条拒收并逐条回注）：
 * - 顶层键闭集；
 * - `tool` 属闭集，`opening` / `line` **恰好**一个在场并与工具匹配；
 * - 步数 1..`V3_SANDBOX_MAX_STEPS`；每步键闭集、`action_case` 属五值闭集；
 * - `ownHand` 0..10 个正整数 defId；`ownDice` 0..16 个 1..8 骰面；
 * - `rounds` 缺省 1，只允许 1 或 2。
 */
export function parseV3SandboxCommand(raw: unknown, opts: V3SandboxCommandOptions = {}): V3SandboxCommandParse {
  const issues: string[] = []
  if (!isPlainObject(raw)) return { ok: false, issues: ["sandbox command must be a JSON object"] }
  const v4Scenarios = opts.v4Scenarios === true
  const allowedKeys = v4Scenarios ? new Set([...COMMAND_KEYS, ...V4_COMMAND_KEYS]) : COMMAND_KEYS

  const unknownKeys = Object.keys(raw).filter((key) => !allowedKeys.has(key))
  if (unknownKeys.length > 0) {
    // 文案与旧臂逐字节一致（旧臂的 allowed 列表里没有 scenario）
    issues.push(`unexpected sandbox command keys: ${unknownKeys.join(", ")} (allowed: ${[...allowedKeys].filter((k) => k !== "action").join(", ")})`)
  }
  if (raw.action !== undefined && raw.action !== "sandbox") {
    issues.push(`sandbox command "action" must be "sandbox" (got ${JSON.stringify(raw.action)})`)
  }

  const tool = raw.tool
  if (typeof tool !== "string" || !(V3_SANDBOX_TOOLS as readonly string[]).includes(tool)) {
    issues.push(`tool must be one of ${V3_SANDBOX_TOOLS.join(" / ")} (got ${JSON.stringify(tool ?? null)})`)
  }

  const opening = raw.opening
  const line = raw.line
  if (opening !== undefined && line !== undefined) {
    issues.push("submit either opening or line, not both")
  }
  if (tool === "dry_run_opening") {
    if (opening === undefined) issues.push('tool "dry_run_opening" requires an opening array (ordered action specs)')
    if (line !== undefined) issues.push('tool "dry_run_opening" does not take a line array')
  } else if (tool === "simulate_line") {
    if (line === undefined) issues.push('tool "simulate_line" requires a line array (ordered action specs)')
    if (opening !== undefined) issues.push('tool "simulate_line" does not take an opening array')
  }

  const steps: ActionSpecV1[] = []
  const rawSteps = tool === "dry_run_opening" ? opening : tool === "simulate_line" ? line : (opening ?? line)
  if (rawSteps !== undefined) {
    const label = tool === "dry_run_opening" ? "opening" : "line"
    if (!Array.isArray(rawSteps)) {
      issues.push(`${label} must be an array of action specs`)
    } else if (rawSteps.length === 0) {
      issues.push(`${label} must not be empty (one action spec per step, in execution order)`)
    } else if (rawSteps.length > V3_SANDBOX_MAX_STEPS) {
      issues.push(`${label} has ${rawSteps.length} steps; the dry run accepts at most ${V3_SANDBOX_MAX_STEPS} (split the check instead of enumerating a whole game)`)
    } else {
      rawSteps.forEach((step, index) => {
        const parsed = parseSandboxStep(step, `${label}[${index}]`, issues)
        if (parsed !== null) steps.push(parsed)
      })
    }
  }

  const handRaw = raw.ownHand
  const ownHand: number[] = []
  if (handRaw === undefined) {
    issues.push("ownHand is required (the card definition ids you hold right now; the dry run must not assume your hand for you)")
  } else if (!Array.isArray(handRaw)) {
    issues.push("ownHand must be an array of card definition ids")
  } else if (handRaw.length > V3_SANDBOX_MAX_HAND) {
    issues.push(`ownHand has ${handRaw.length} entries; at most ${V3_SANDBOX_MAX_HAND} are accepted (the engine hand limit)`)
  } else {
    handRaw.forEach((id, index) => {
      if (!isPositiveInt(id)) issues.push(`ownHand[${index}] must be a positive integer card definition id`)
      else ownHand.push(id)
    })
  }

  const diceRaw = raw.ownDice
  const ownDice: number[] = []
  if (diceRaw === undefined) {
    issues.push("ownDice is required (the dice faces you hold right now, core DiceType 1..7 element / 8 omni)")
  } else if (!Array.isArray(diceRaw)) {
    issues.push("ownDice must be an array of dice faces")
  } else if (diceRaw.length > V3_SANDBOX_MAX_DICE) {
    issues.push(`ownDice has ${diceRaw.length} entries; at most ${V3_SANDBOX_MAX_DICE} are accepted (the engine dice limit)`)
  } else {
    diceRaw.forEach((face, index) => {
      if (typeof face !== "number" || !Number.isInteger(face) || face < DICE_FACE_MIN || face > DICE_FACE_MAX) {
        issues.push(`ownDice[${index}] must be an integer dice face in ${DICE_FACE_MIN}..${DICE_FACE_MAX} (core DiceType; 8 = omni)`)
      } else {
        ownDice.push(face)
      }
    })
  }

  let rounds: 1 | 2 = 1
  if (raw.rounds !== undefined) {
    if (raw.rounds === 1 || raw.rounds === 2) rounds = raw.rounds
    else issues.push(`rounds must be 1 or 2 (got ${JSON.stringify(raw.rounds)})`)
  }

  // V4 场景（`--evolution-v4` 才可能走到这里）
  let scenario: V3SandboxScenarioCommand | undefined
  if (v4Scenarios && raw.scenario !== undefined) {
    const parsedScenario = parseSandboxScenario(raw.scenario)
    if (parsedScenario.issues.length > 0) issues.push(...parsedScenario.issues)
    else scenario = parsedScenario.scenario
  }

  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    command: {
      tool: tool as V3SandboxTool,
      steps,
      ownHand,
      ownDice,
      rounds,
      ...(scenario !== undefined ? { scenario } : {}),
    },
  }
}

/**
 * `scenario` 的协议校验（V4）。
 *
 * 与引擎 `scenarioIssues` 同口径的**薄前置检查**（引擎仍是权威：它还会 clamp 到
 * `maxHealth` / `maxEnergy`）。这里只把"模型显然写错"的形态挡在引擎之前，好处是
 * 拒收不花 COR、不加轮，且错误消息是模型面英文（与协议其余部分一致）。
 */
function parseSandboxScenario(raw: unknown): { scenario?: V3SandboxScenarioCommand, issues: string[] } {
  const issues: string[] = []
  if (!isPlainObject(raw)) return { issues: ["scenario must be an object ({round?, own?, opponentPublic?})"] }
  const scenarioKeys = new Set(["round", "own", "opponentPublic"])
  for (const key of Object.keys(raw)) {
    if (!scenarioKeys.has(key)) issues.push(`scenario has unknown keys: ${key} (allowed: round, own, opponentPublic)`)
  }
  if (raw.round !== undefined) {
    if (typeof raw.round !== "number" || !Number.isInteger(raw.round) || raw.round < 1 || raw.round > V3_SANDBOX_MAX_SCENARIO_ROUND) {
      issues.push(`scenario.round must be an integer in 1..${V3_SANDBOX_MAX_SCENARIO_ROUND} (got ${JSON.stringify(raw.round)})`)
    }
  }
  const boardOf = (value: unknown, label: string, allowActiveIndex: boolean): { hp?: number[], energy?: number[], activeIndex?: number } | null => {
    if (!isPlainObject(value)) {
      issues.push(`${label} must be an object ({hp?, energy?${allowActiveIndex ? ", activeIndex?" : ""}})`)
      return null
    }
    const allowed = new Set(allowActiveIndex ? ["hp", "energy", "activeIndex"] : ["hp", "energy"])
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) issues.push(`${label} has unknown keys: ${key} (allowed: ${[...allowed].join(", ")})`)
    }
    const out: { hp?: number[], energy?: number[], activeIndex?: number } = {}
    for (const field of ["hp", "energy"] as const) {
      const list = value[field]
      if (list === undefined) continue
      if (!Array.isArray(list)) {
        issues.push(`${label}.${field} must be an array of non-negative integers`)
        continue
      }
      if (list.length > V3_SANDBOX_MAX_SCENARIO_CHARACTERS) {
        issues.push(`${label}.${field} has ${list.length} entries; at most ${V3_SANDBOX_MAX_SCENARIO_CHARACTERS} characters`)
        continue
      }
      const bad = list.findIndex((entry) => typeof entry !== "number" || !Number.isInteger(entry) || entry < 0)
      if (bad >= 0) issues.push(`${label}.${field}[${bad}] must be a non-negative integer`)
      else out[field] = (list as number[]).slice()
    }
    if (allowActiveIndex && value.activeIndex !== undefined) {
      if (typeof value.activeIndex !== "number" || !Number.isInteger(value.activeIndex) || value.activeIndex < 0) {
        issues.push(`${label}.activeIndex must be a non-negative integer`)
      } else if (out.hp !== undefined && value.activeIndex >= out.hp.length) {
        issues.push(`${label}.activeIndex is out of range for hp (${String(value.activeIndex)} >= ${out.hp.length})`)
      } else if (out.hp !== undefined && (out.hp[value.activeIndex] ?? 0) <= 0) {
        issues.push(`${label} declares the opponent active character (activeIndex=${String(value.activeIndex)}) at 0 HP; a lethal-position check needs a living target`)
      } else {
        out.activeIndex = value.activeIndex
      }
    }
    return out
  }
  const scenario: { round?: number, own?: { hp?: number[], energy?: number[] }, opponentPublic?: { hp?: number[], energy?: number[], activeIndex?: number } } = {}
  if (typeof raw.round === "number" && Number.isInteger(raw.round) && raw.round >= 1 && raw.round <= V3_SANDBOX_MAX_SCENARIO_ROUND) {
    scenario.round = raw.round
  }
  if (raw.own !== undefined) {
    const own = boardOf(raw.own, "scenario.own", false)
    if (own !== null) scenario.own = own
  }
  if (raw.opponentPublic !== undefined) {
    const opp = boardOf(raw.opponentPublic, "scenario.opponentPublic", true)
    if (opp !== null) scenario.opponentPublic = opp
  }
  return issues.length > 0 ? { issues } : { scenario, issues }
}

/** 单步协议校验（键闭集 + 类型形状；语义合法性留给引擎） */
function parseSandboxStep(step: unknown, path: string, issues: string[]): ActionSpecV1 | null {
  if (!isPlainObject(step)) {
    issues.push(`${path} must be an object`)
    return null
  }
  const before = issues.length
  const unknownKeys = Object.keys(step).filter((key) => !ACTION_SPEC_KEYS.has(key))
  if (unknownKeys.length > 0) {
    issues.push(`${path} has unknown keys: ${unknownKeys.join(", ")} (allowed: ${[...ACTION_SPEC_KEYS].join(", ")})`)
  }
  const actionCase = step.action_case
  if (typeof actionCase !== "string" || !ACTION_CASES.has(actionCase)) {
    issues.push(`${path}.action_case must be one of ${[...ACTION_CASES].join(" / ")} (got ${JSON.stringify(actionCase ?? null)})`)
  }
  if (step.skill_type !== undefined && (typeof step.skill_type !== "string" || !SKILL_TYPES.has(step.skill_type))) {
    issues.push(`${path}.skill_type must be one of ${[...SKILL_TYPES].join(" / ")}`)
  }
  for (const key of ["skill_def_id", "card_def_id", "damage_min"] as const) {
    if (step[key] !== undefined && !isPositiveInt(step[key])) {
      issues.push(`${path}.${key} must be a positive integer`)
    }
  }
  if (step.target !== undefined) {
    const target = step.target
    const okTarget = (typeof target === "number" && Number.isInteger(target) && target > 0)
      || (typeof target === "string" && SANDBOX_ACTION_TOKEN_RE.test(target))
    if (!okTarget) issues.push(`${path}.target must be a positive integer character id or a short token such as "opponent.active"`)
  }
  if (step.card_tag !== undefined && (typeof step.card_tag !== "string" || !SANDBOX_ACTION_TOKEN_RE.test(step.card_tag))) {
    issues.push(`${path}.card_tag must be a short token (letters, digits, _ . : + -)`)
  }
  if (step.kills !== undefined && typeof step.kills !== "boolean") issues.push(`${path}.kills must be a boolean`)
  if (step.allow_effectless !== undefined && typeof step.allow_effectless !== "boolean") issues.push(`${path}.allow_effectless must be a boolean`)
  if (step.discard !== undefined && !isPlainObject(step.discard)) issues.push(`${path}.discard must be an object`)
  if (issues.length > before) return null

  // 只搬引擎认识的键（未声明字段不复制，防"塞进去就以为生效"）
  const spec: ActionSpecV1 = { action_case: actionCase as ActionSpecV1["action_case"] }
  if (typeof step.skill_type === "string") spec.skill_type = step.skill_type as NonNullable<ActionSpecV1["skill_type"]>
  if (isPositiveInt(step.skill_def_id)) spec.skill_def_id = step.skill_def_id
  if (isPositiveInt(step.card_def_id)) spec.card_def_id = step.card_def_id
  if (step.target !== undefined) spec.target = step.target as NonNullable<ActionSpecV1["target"]>
  if (typeof step.card_tag === "string") spec.card_tag = step.card_tag
  if (isPositiveInt(step.damage_min)) spec.damage_min = step.damage_min
  if (typeof step.kills === "boolean") spec.kills = step.kills
  if (typeof step.allow_effectless === "boolean") spec.allow_effectless = step.allow_effectless
  if (isPlainObject(step.discard)) spec.discard = step.discard as NonNullable<ActionSpecV1["discard"]>
  return spec
}

// ── 受限投影（引擎真实读数 → 模型可见白名单）────────────────────────────────

/**
 * 一拍前后的公开盘面读数。
 *
 * 只收**公开且可核对**的量：双方**总血**、出战角色充能、场上效果短令牌。引擎当前
 * 只结算总血与出战充能（`selfHpBefore/After`、`oppHpBefore/After`、
 * `energyBefore/After`）；`effects` 在该版本恒为空数组——**不凭猜测填充**，等引擎
 * 真的给出效果读数它会自动流过来（投影只做白名单，不做映射发明）。
 */
export interface V3SandboxBoardReading {
  /** 己方骰面（1..7 元素 / 8 万能；内核快照 `dice`，**不**由净差推算） */
  dice: number[]
  /** 己方角色公开 HP（上场顺序） */
  hp: number[]
  /** 己方角色能量 */
  energy: number[]
  /** 对手角色公开 HP */
  oppHp: number[]
  /** 对手角色能量 */
  oppEnergy: number[]
  /** 场上效果短令牌（状态 / 装备 / 召唤物…） */
  effects: string[]
}

/**
 * 模型可见的一拍读数。
 *
 * **只投影内核显式给出的真实值**（内核 `V3RuleSandboxStepResult` 已经把每一样都算好）：
 * - `paidDice` = 内核 `paidDice`（实际支付的那几枚骰面）、`usedDice` = 数量；
 * - `before` / `after` = 内核快照（己方骰面 / 双方 HP / 能量 / 效果）；
 * - `ruleKey` / `intentKey` / `scriptKey` = 内核逐拍显式；
 * - `thenMiss` / `checkpointFail` = 内核逐拍显式布尔（未报告 = `null`）；
 * - **`declaredAction` / `chosenAction` / `expectedAction` / `diverged`** = 优先级抢占的
 *   四格：声明了什么、引擎实际提交了什么、影子臂会选什么、以及两者是否分歧；
 * - **`executed`** = 本拍是否真的执行（`false` = 只判定未执行）。
 */
export interface V3SandboxPublicStep {
  index: number
  /** 该拍所属回合（内核显式读数） */
  round: number | null
  /** 模型声明的动作（`action_case` 或 `action_case:目标`，枚举白名单净化） */
  action: string
  /** 本拍是否被判定为合法 */
  ok: boolean
  code: string | null
  /** 本拍**实付骰面**（内核 `paidDice`；没执行 ⇒ 空数组） */
  paidDice: number[]
  /** 本拍**骰费数量**（内核 `usedDice`；不可测 ⇒ null） */
  usedDice: number | null
  before: V3SandboxBoardReading
  after: V3SandboxBoardReading
  /** 草稿树在**同一行动面**命中的规则键（内核显式） */
  ruleKey: string | null
  intentKey: string | null
  scriptKey: string | null
  thenMiss: boolean | null
  checkpointFail: boolean | null
  /** 模型声明的动作（与 `action` 同源；保留独立字段名以免误读为"已执行"） */
  declaredAction: string
  /** 引擎**实际提交**的动作（`ok=false` 时通常为 null；本拍未执行 ⇒ null） */
  chosenAction: string | null
  /** 影子臂在**同一行动面**会选的动作（诊断优先级抢占） */
  expectedAction: string | null
  /** 声明动作与影子臂选择是否**分歧**（分歧不判失败：工具正是用来试别的线） */
  diverged: boolean | null
  /** 本拍是否**真的执行**（`false` = 只判定未执行；读数不得当执行证据） */
  executed: boolean | null
}

/** 模型可见的整包读数 */
export interface V3SandboxPublicResult {
  tool: V3SandboxTool
  ok: boolean
  rounds: 1 | 2
  /** 请求步数（引擎实际执行了几步看 `steps.length`） */
  requestedSteps: number
  steps: V3SandboxPublicStep[]
  firstFailureIndex: number | null
  failureCode: string | null
  truncated: boolean
  /** 引擎口径护栏（原样回注，防模型把干跑当实测） */
  guards: string[]
  /**
   * **位置保真缺口**（内核顶层 `unavailable`；空数组 = 这次位置如实支持）。
   *
   * 例如 `opening_dice_effect_not_preserved` / `opening_hand_effect_not_preserved`：
   * 开局事件改写过骰面或手牌，而请求又声明了别的值。出现时内核 `ok=false` 且
   * `failure.code="unsupported_position"`。
   *
   * **绝不隐藏**：这是"这次干跑的位置不保真"的权威读数，藏掉会让模型把受开局能力
   * 影响的声明当成通过。只按枚举形状白名单投影（小写蛇形码）。
   */
  unavailable: string[]
  /** 收束原因（内核 `ended`；`unsupported` = 位置不保真） */
  ended: string | null
  /**
   * 引擎 trace 的**结果级**事实：走了兜底的拍键（`<action>:R<round>` 形态）。
   *
   * 这是内核自己给出的列表，原样公开；**不**用它反推每一拍的 `thenMiss` 布尔值
   * （逐拍字段只认逐拍显式值）。
   */
  thenMissSteps: string[]
  /** 引擎 trace 的结果级事实：命中为空且非兜底的拍键（`<action>:R<round>:no-rule`） */
  checkpointFailSteps: string[]
  /**
   * V4 声明盘面读数（只有 `v4Scenarios` 且这次请求真的带 `scenario` 时才出现）：
   * 让模型看到"这一跑站在哪个位置"，而不是把声明盘面的结论当成实战读数。
   */
  scenario?: {
    readonly round: number
    readonly ownHp: readonly number[]
    readonly ownEnergy: readonly number[]
    readonly opponentHp: readonly number[]
    readonly opponentEnergy: readonly number[]
    readonly opponentActiveDefId: number | null
  }
}

export interface V3SandboxProjectOptions {
  requestedSteps: number
  rounds?: 1 | 2
  maxPublicSteps?: number
  /** 本次命令的工具名（**以命令为准**：引擎漏填 `tool` 也不影响归因） */
  tool?: V3SandboxTool
  /** V4：投影声明盘面读数（`--evolution-v4` 才 true；缺省不投影 ⇒ 旧臂字段集不变） */
  v4Scenarios?: boolean
}

/**
 * 把引擎读数投影成**受限但真实**的公开读数（纯函数）。
 *
 * 白名单 = 上面 `V3SandboxPublicStep` / `V3SandboxPublicResult` 的字段；引擎的
 * `detail` / `matchedReason` / 未知键 / 嵌套自由对象**全部丢弃**。这是"不把环境状态
 * 写到模型"的最后一道闸：即使引擎把路径或内部 state 塞进返回值，也到不了模型。
 */
/** 整数归一：非整数/非有限 ⇒ null（投影侧一律 null 表示"这一格不可用"） */
function intOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && Number.isFinite(value) ? value : null
}

/**
 * 声明盘面读数的投影（V4）。
 *
 * 只在 `opts.v4Scenarios === true` 且有引擎读数时产出；数值全部过一遍 `intOrNull`，
 * 形状不对就整段丢弃（**不**回退成半份读数）。含 `round`：中盘场景的全部意义就是
 * "这一跑在第 2 回合之后"，模型必须能核对自己验的是哪一回合。
 */
function scenarioProjection(raw: unknown, opts: V3SandboxProjectOptions): { scenario: NonNullable<V3SandboxPublicResult["scenario"]> } | null {
  if (opts.v4Scenarios !== true || !isPlainObject(raw)) return null
  const round = intOrNull(raw.round)
  if (round === null || round < 1) return null
  const numbers = (value: unknown): number[] | null => {
    if (!Array.isArray(value)) return null
    const out: number[] = []
    for (const entry of value) {
      const parsed = intOrNull(entry)
      if (parsed === null || parsed < 0) return null
      out.push(parsed)
    }
    return out.slice(0, V3_SANDBOX_MAX_SCENARIO_CHARACTERS)
  }
  const ownHp = numbers(raw.ownHp)
  const ownEnergy = numbers(raw.ownEnergy)
  const opponentHp = numbers(raw.opponentHp)
  const opponentEnergy = numbers(raw.opponentEnergy)
  if (ownHp === null || ownEnergy === null || opponentHp === null || opponentEnergy === null) return null
  return {
    scenario: {
      round,
      ownHp,
      ownEnergy,
      opponentHp,
      opponentEnergy,
      opponentActiveDefId: intOrNull(raw.opponentActiveDefId),
    },
  }
}

export function projectV3SandboxResult(raw: unknown, opts: V3SandboxProjectOptions): V3SandboxPublicResult {
  const maxPublicSteps = Math.max(1, Math.min(opts.maxPublicSteps ?? V3_SANDBOX_MAX_PUBLIC_STEPS, V3_SANDBOX_MAX_STEPS))
  const container = isPlainObject(raw) ? raw : {}
  const engineTool = container.tool === "dry_run_opening" || container.tool === "simulate_line" ? container.tool : null
  const tool: V3SandboxTool = opts.tool ?? engineTool ?? "dry_run_opening"
  const rawSteps = Array.isArray(container.steps) ? (container.steps as unknown[]) : []
  const seen = new Set<number>()
  const normalized: V3SandboxPublicStep[] = []
  for (const step of rawSteps) {
    if (!isPlainObject(step)) continue
    const rawIndex = step.index
    if (typeof rawIndex !== "number" || !Number.isInteger(rawIndex) || rawIndex < 0) continue
    if (seen.has(rawIndex)) continue
    seen.add(rawIndex)
    normalized.push(projectStep(step, rawIndex))
  }
  normalized.sort((a, b) => a.index - b.index)

  const failure = isPlainObject(container.failure) ? container.failure : null
  const failureFromSteps = normalized.find((step) => !step.ok) ?? null
  const declaredFailureIndex = failure !== null && typeof failure.stepIndex === "number" && Number.isInteger(failure.stepIndex) && failure.stepIndex >= 0
    ? (failure.stepIndex as number)
    : null
  const firstFailureIndex = normalized.length > 0
    ? (failureFromSteps === null ? null : failureFromSteps.index)
    : declaredFailureIndex
  const failureCode = normalized.length > 0
    ? (failureFromSteps === null ? null : failureFromSteps.code)
    : (declaredFailureIndex === null ? null : sanitizeCode(failure?.code))
  const steps = normalized.slice(0, maxPublicSteps)
  const requestedSteps = typeof container.requestedSteps === "number" && Number.isInteger(container.requestedSteps) && container.requestedSteps >= 0
    ? container.requestedSteps
    : Math.max(0, Math.trunc(opts.requestedSteps))
  return {
    tool,
    ok: container.ok === true && firstFailureIndex === null,
    rounds: opts.rounds ?? 1,
    requestedSteps,
    steps,
    firstFailureIndex,
    failureCode,
    truncated: normalized.length > steps.length,
    ...(scenarioProjection(container.scenario, opts) ?? {}),
    guards: stringListOf(container.guards).map((guard) => truncateText(guard, 200)).filter((guard) => guard.length > 0).slice(0, 8),
    // 顶层位置保真缺口：**不隐藏**（枚举形状白名单；其余丢弃，不透原文）
    unavailable: stringListOf(container.unavailable)
      .map((code) => (SANDBOX_POSITION_CODE_RE.test(code.trim()) ? code.trim() : ""))
      .filter((code) => code !== "")
      .slice(0, 8),
    // 收束原因：枚举形状；不合法即 null（原文不外泄）
    ended: typeof container.ended === "string" && SANDBOX_CODE_RE.test(container.ended.trim()) ? container.ended.trim() : null,
    // 结果级 trace 事实原样公开（内核自己给的列表；不用它反推逐拍布尔）
    thenMissSteps: stringListOf(container.thenMiss).map((key) => truncateText(key, 48)).filter((key) => key.length > 0).slice(0, V3_SANDBOX_MAX_STEPS),
    checkpointFailSteps: stringListOf(container.checkpointFails).map((key) => truncateText(key, 48)).filter((key) => key.length > 0).slice(0, V3_SANDBOX_MAX_STEPS),
  }
}

/**
 * 单拍投影：**只搬内核显式字段**，缺项一律 `null`（"未报告"≠ 0 ≠ false）。
 *
 * 这里刻意不做任何算术或前缀匹配：
 * - `paidDice` 取 `usedDice` / `paidDice`（生产响应同源），**不**用骰数净差；
 * - `thenMiss` / `checkpointFail` 取逐拍显式布尔，**不**用 trace 列表反推
 *   （打牌返骰、主动兜底、合法原地都会让反推给出错答案）。
 */
function projectStep(step: Record<string, unknown>, index: number): V3SandboxPublicStep {
  const ok = step.ok === true
  const declared = sanitizeActionToken(step.action)
  const ruleKey = sanitizeLayerKey(step.ruleKey) ?? sanitizeLayerKey(step.matchedRuleKey)
  return {
    index,
    round: finiteNumberOrNull(step.round),
    action: declared,
    ok,
    code: ok ? null : sanitizeCode(step.code),
    // 骰面（真实支付的那几枚）与数量（几枚）都只认内核显式值
    paidDice: sanitizeDiceFaces(step.paidDice),
    usedDice: nonNegativeNumberOrNull(step.usedDice),
    before: boardOf(step.before, step, "Before"),
    after: boardOf(step.after, step, "After"),
    // 三键都由内核逐拍显式给出（旧引擎无之 ⇒ null，不靠推导补）
    ruleKey,
    intentKey: sanitizeIntentKey(step.intentKey) ?? intentKeyOf(ruleKey),
    scriptKey: sanitizeScriptKey(step.scriptKey) ?? scriptKeyOf(ruleKey),
    thenMiss: explicitBooleanOrNull(step.thenMiss),
    checkpointFail: explicitBooleanOrNull(step.checkpointFail),
    // ── 优先级抢占四格（枚举白名单：只认五值 action_case + 短目标令牌）──
    declaredAction: declared,
    chosenAction: sanitizeActionTokenOrNull(step.chosenAction),
    expectedAction: sanitizeActionTokenOrNull(step.expectedAction),
    diverged: explicitBooleanOrNull(step.diverged),
    executed: explicitBooleanOrNull(step.executed),
  }
}

/**
 * 一拍的一侧盘面：优先读内核的**嵌套快照**（己方骰面 / 双方 HP / 能量 / 效果数组）。
 *
 * 旧引擎只有扁平别名（`selfHpBefore` 一类合计值）⇒ 退化成单元素数组，仍然真实
 * （就是那份合计），**不**用净差或插值编造逐角色读数。
 */
function boardOf(snapshot: unknown, step: Record<string, unknown>, suffix: "Before" | "After"): V3SandboxBoardReading {
  if (isPlainObject(snapshot)) {
    return {
      dice: sanitizeDiceFaces(snapshot.dice),
      hp: sanitizeNumbers(snapshot.hp, V3_SANDBOX_MAX_SNAPSHOT_ENTRIES),
      energy: sanitizeNumbers(snapshot.energy, V3_SANDBOX_MAX_SNAPSHOT_ENTRIES),
      oppHp: sanitizeNumbers(snapshot.oppHp, V3_SANDBOX_MAX_SNAPSHOT_ENTRIES),
      oppEnergy: sanitizeNumbers(snapshot.oppEnergy, V3_SANDBOX_MAX_SNAPSHOT_ENTRIES),
      effects: sanitizeEffects(snapshot.effects),
    }
  }
  const flat = (key: string): number[] => {
    const value = finiteNumberOrNull(step[key])
    return value === null ? [] : [value]
  }
  return {
    // 旧引擎没有骰面逐格读数 ⇒ 空数组（不拿数量冒充骰面）
    dice: [],
    hp: flat(`selfHp${suffix}`),
    energy: flat(`energy${suffix}`),
    oppHp: flat(`oppHp${suffix}`),
    oppEnergy: [],
    effects: [],
  }
}

/** 骰面数组（域内取值才保留；引擎给的是真实支付骰面） */
function sanitizeDiceFaces(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  const out: number[] = []
  for (const face of raw) {
    if (typeof face !== "number" || !Number.isInteger(face) || face < DICE_FACE_MIN || face > DICE_FACE_MAX) continue
    out.push(face)
    if (out.length >= V3_SANDBOX_MAX_DICE) break
  }
  return out
}

/** 效果短令牌数组（形状不合法即丢，长度封顶） */
function sanitizeEffects(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((effect): effect is string => typeof effect === "string" && SANDBOX_ACTION_TOKEN_RE.test(effect))
    .slice(0, V3_SANDBOX_MAX_EFFECTS)
}

/** 非负整数数组封顶（数值形状不合法即丢弃该项） */
function sanitizeNumbers(raw: unknown, max: number): number[] {
  if (!Array.isArray(raw)) return []
  const out: number[] = []
  for (const value of raw) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) continue
    out.push(value)
    if (out.length >= max) break
  }
  return out
}

/** 意图键（`intent:<id>` 或裸 id）→ id；形状不合法即 null */
function sanitizeIntentKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const key = raw.trim()
  if (key === "") return null
  const id = key.startsWith("intent:") ? key.slice("intent:".length) : key
  return SANDBOX_ACTION_TOKEN_RE.test(id) ? id : null
}

/** 脚本步键（`script:<k>` 或完整层键）→ 原键；形状不合法即 null */
function sanitizeScriptKey(raw: unknown): string | null {
  const key = sanitizeLayerKey(raw)
  return key !== null && /(?::|^)script:\d+$/.test(key) ? key : null
}

/**
 * 该拍是否命中引擎给的拍键集：**已弃用**。
 *
 * 保留函数名会诱导后来者再写一次"用 trace 列表反推逐拍布尔"，所以直接删掉——
 * WP4 口径修正后逐拍字段只认内核**逐拍显式**值，结果级列表只作为结果级事实公开
 * （见 `V3SandboxPublicResult.thenMissSteps` / `checkpointFailSteps`）。
 */

/** 意图 id：从规则键**如实解析**（`general:intent:<id>:…` / `intent:<id>:…`），解析不出即 null */
function intentKeyOf(ruleKey: string | null): string | null {
  if (ruleKey === null) return null
  try {
    const parsed = parseRuleKey(ruleKey, { evolutionV3: true })
    if (parsed === null) return null
    const intentId = parsedIntentIdOf(parsed)
    return typeof intentId === "string" && SANDBOX_ACTION_TOKEN_RE.test(intentId) ? intentId : null
  } catch {
    return null
  }
}

/**
 * 脚本步键：`ruleKey` 本身就是 `…:script:<n>` 形态时原样返回，否则 null。
 *
 * 判据与 `parseRuleKey` 的脚本步分支同源（必须挂在意图前缀之下才算合法键面），
 * 所以这里只在**已解析出意图**且末段是 `script:<n>` 时才认——不靠正则猜。
 */
function scriptKeyOf(ruleKey: string | null): string | null {
  if (ruleKey === null || intentKeyOf(ruleKey) === null) return null
  return /:script:\d+$/.test(ruleKey) ? ruleKey : null
}

function finiteNumberOrNull(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null
}

/** 非负数值（实付骰数：负数不是有效支付） */
function nonNegativeNumberOrNull(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null
}

/**
 * 严格的"显式布尔"：只认真正的 `true` / `false`，其它一律 `null`（未报告）。
 *
 * 用 `??` / `Boolean()` 会把 `undefined`、`0`、`"no"` 一律折叠成 false，而"未报告"
 * 与"报告为否"在诊断上完全不同（前者是盲区，后者是事实）。
 */
function explicitBooleanOrNull(raw: unknown): boolean | null {
  return raw === true ? true : raw === false ? false : null
}

/** 字符串列表（引擎 `thenMiss` / `checkpointFails` / `guards` 用） */
function stringListOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === "string" && item.trim() !== "")
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.replace(/\r?\n+/g, " ").trim()
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed
}

/**
 * 动作令牌 → 模型可见形态：**枚举白名单 + 数值白名单**，不透明原文。
 *
 * 允许两种形态：
 * 1. `action_case`（五值闭集）；
 * 2. `action_case:目标`，目标段只允许 `opponent.active` / `opponent.benched` /
 *    `self.active` 这类短枚举，或纯十进制 defId（数字）。
 *
 * 其它一律 `unknown`——引擎即使把整段描述、路径或自由文本塞进 `action`，
 * 也到不了模型（这是"不要透完整原文"的执行点）。
 */
function sanitizeActionToken(raw: unknown): string {
  if (typeof raw !== "string") return "unknown"
  const token = raw.trim()
  if (token === "") return "unknown"
  const colon = token.indexOf(":")
  const head = colon < 0 ? token : token.slice(0, colon)
  if (!ACTION_CASES.has(head)) return "unknown"
  if (colon < 0) return head
  const target = token.slice(colon + 1)
  if (/^\d+$/.test(target)) return `${head}:${target}`
  // 目标段还接受**技能类型**（`useSkill:burst` 这类声明形态）与固定短枚举
  if (SKILL_TYPES.has(target)) return `${head}:${target}`
  if (SANDBOX_TARGET_ENUMS.has(target)) return `${head}:${target}`
  return "unknown"
}

/** 可空版本（`chosenAction` / `expectedAction`：内核给 null 就保持 null） */
function sanitizeActionTokenOrNull(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  const token = sanitizeActionToken(raw)
  return token === "unknown" ? null : token
}

/** 原因码：形状不合法即 `unclassified` */
function sanitizeCode(raw: unknown): string {
  if (typeof raw !== "string") return "unclassified"
  const code = raw.trim()
  if (!SANDBOX_CODE_RE.test(code)) return "unclassified"
  return code
}

/** 层键（rule/intent/script）：形状不合法即 null（不回注原文） */
function sanitizeLayerKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const key = raw.trim()
  if (key === "" || !SANDBOX_LAYER_KEY_RE.test(key)) return null
  return key
}

/**
 * 本地诊断用的文本脱敏：截断 + 去盘符/家目录样式路径 + 去 env 赋值/密钥样式。
 *
 * **只用于 `records` 旁档**，返回值永远不进模型上下文。
 */
export function redactSandboxDetail(raw: unknown, maxChars = V3_SANDBOX_MAX_DETAIL_CHARS): string | undefined {
  if (typeof raw !== "string") return undefined
  let text = raw.replace(/\r?\n+/g, " ").trim()
  if (text === "") return undefined
  text = text.replace(/[A-Za-z]:\\[^\s"']+/g, "<path>")
  text = text.replace(/(?:~|\.{1,2})?\/[^\s"']+/g, "<path>")
  text = text.replace(/\b[A-Z][A-Z0-9_]{2,}=[^\s"']+/g, "<env>")
  text = text.replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "<key>")
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}…`
  return text
}

// ── 回注文本（模型可见）──────────────────────────────────────────────────────

/**
 * Tool 臂的系统提示词段（**只在 `--v3-sandbox` 生效时追加**）。
 *
 * 缺省路径不调用本函数 ⇒ Mental 臂的既有提示词逐字节不变（这是"不改 Mental 的既有
 * 有效提示"的结构性保证：不是条件拼接，而是根本不进入拼接）。段内只讲协议与纪律，
 * 不含任何环境状态。
 */
/**
 * 沙盒系统提示词段（V3 原文；**逐字节不变**）。
 *
 * V4 的声明盘面段由 `v4SandboxScenarioSection()` **另行追加**：把两段解耦而不是给本函数加开关，
 * 好处是三处生产入口的 `v3SandboxSystemSection()` 调用形态（及其接线断言）保持不变。
 */
export function v3SandboxSystemSection(): string {
  return sandboxBaseSectionLines().join("\n")
}

/**
 * V4 声明盘面段（`--evolution-v4` 且沙盒开启时追加）。
 *
 * `false` ⇒ 返回**空串**（调用方直接拼接也不会多一个空行 ⇒ 旧臂字节不变）。
 */
export function v4SandboxScenarioSection(v4Scenarios: boolean): string {
  return v4Scenarios ? [...V4_SCENARIO_SECTION_LINES].join("\n") : ""
}

/**
 * 概率计算工具提示词段（`--v3-prob-tool` 且沙盒开启时追加）。
 *
 * `false` ⇒ 返回**空串**（Mental 与基线 Tool 臂逐字节不变）。
 */
export function v3ProbToolSystemSection(probTools: boolean): string {
  return probTools ? [...V3_PROB_SECTION_LINES].join("\n") : ""
}

/**
 * Harness-generated probability checkpoint (prob-tool arm only), identical to
 * `V3_OPERATOR_PROB_CHECKPOINT` used by the in-process population operators.
 * Injected by `plan:reflect` when `--v3-prob-tool` is on so that mutate drafts
 * receive the same checkpoint without opening the closed `--note-file` channel.
 */
export function v3ProbCheckpointSection(probTools: boolean): string {
  return probTools ? [...V3_PROB_CHECKPOINT_LINES].join("\n") : ""
}

/** Pull-based E_r telemetry instructions; false is the byte-identical legacy arm. */
export function v3TelemetryToolSystemSection(telemetryTools: boolean): string {
  return telemetryTools ? [...V3_TELEMETRY_SECTION_LINES].join("\n") : ""
}

/** Tier 1 telemetry & branch-decoupling checkpoint (telemetry-tool arm only). */
export function v3TelemetryCheckpointSection(telemetryTools: boolean, requireQuery = false): string {
  if (!telemetryTools) return ""
  const base = [...V3_TELEMETRY_CHECKPOINT_LINES].join("\n")
  if (!requireQuery) return base
  return `${base}\nIf the first \`final\` attempt is made with telemetryCallsUsed === 0 and turns remain, the harness bounces it back once and requires at least one \`query_*\` telemetry call first.`
}

/** Branch-decoupling guidance appended to pushed E_r telemetry summaries (telemetry-push arm only). */
export function v3TelemetryPushGuidanceSection(telemetryPush: boolean): string {
  return telemetryPush ? [...V3_TELEMETRY_PUSH_GUIDANCE_LINES].join("\n") : ""
}

/** 基础沙盒段（V3 原文，逐字节不变；`v3SandboxSystemSection` 的缺省形态就是它） */
function sandboxBaseSectionLines(): readonly string[] {
  return [
    "# Rule sandbox (dry run tool)",
    "",
    `This arm can call one deterministic rule sandbox twice at most (COR <= 2). Each accepted call buys exactly one extra request beyond the base turn budget; the base draft / final turns are preserved. A rejected call buys none. Sandbox use is optional and is never a precondition for final acceptance.`,
    "",
    "Emit exactly one such command per turn:",
    '{"action":"sandbox","tool":"dry_run_opening","opening":[<action spec>,...],"ownHand":[<card defId>,...],"ownDice":[<dice face 1..8>,...],"rounds":1}',
    '{"action":"sandbox","tool":"simulate_line","line":[<action spec>,...],"ownHand":[...],"ownDice":[...],"rounds":1|2}',
    "",
    "Discipline:",
    "- `ownHand` and `ownDice` are required: the dry run settles payment against the hand and dice YOU declare, and never assumes them for you.",
    "- `action spec` uses the same `then` vocabulary as the plan (action_case, skill_type, skill_def_id, card_def_id, target, card_tag, damage_min, kills, discard). At most 8 steps per call.",
    "- The opponent is a fixed inert dummy shared by every arm; you cannot choose it, rank it, or pass any opponent state.",
    "- The sandbox reports legality, real dice payment, public HP / energy and the rule key your draft tree matched. It is NOT a measured match: never cite it as win-rate or strength evidence.",
    "- The sandbox never modifies your plan. After the reading, submit draft / final as usual.",
    "",
    "Recommended checkpoints (guidance, not an acceptance gate):",
    "- After route_compare is accepted, submit a complete draft first; then use dry_run_opening on that draft's opening branch to verify its action order, dice payment and matched rule keys. Calling the sandbox before any draft returns draft_unavailable without running the engine or spending COR.",
    "- After a validation rejection, an unexpected thenMiss, or a checkpoint failure, use simulate_line on the failing sequence before resubmitting draft / final; fix the reported break instead of repeating the same JSON.",
    "- Do not spend a call to confirm something you already know. Skipping the sandbox does not reject an otherwise valid final.",
  ]
}

/**
 * V4 场景段（`--evolution-v4` 才有）：只追加，不改基础段任何一行
 * ⇒ 旧臂（含 V3 四臂）的系统提示词逐字节不变。
 */
const V4_SCENARIO_SECTION_LINES: readonly string[] = [
  "",
  "## Declared position (this V4 arm only)",
  "",
  "Both tools accept an optional `scenario` object that moves the dry run start position. It only declares **public** values — the round number and both sides' visible HP / energy — never hidden information:",
  '{"action":"sandbox","tool":"simulate_line","line":[...],"ownHand":[...],"ownDice":[...],"rounds":2,"scenario":{"round":2,"own":{"hp":[10,8,8],"energy":[2,0,1]},"opponentPublic":{"hp":[3,4,4],"energy":[0,2,0],"activeIndex":0}}}',
  "",
  "- `scenario.round` (1..15) is the decisive field for mid-game questions: several intents only become enterable at `round >= 2`, so without it a dry run cannot tell you whether your mid-game switch actually takes over. The per-step `intentKey` then names the intent that was active.",
  "- `scenario.opponentPublic.hp` / `.energy` / `.activeIndex` declare the opponent's visible characters in active order, which is what a lethal-position check needs: set the opponent active character to its remaining HP and dry-run your kill line; the after-step `oppHp` shows whether it actually died. `activeIndex` must point at a character with more than 0 HP.",
  "- `scenario.own.hp` / `.energy` declare your own characters (for example energy that is still short of a burst).",
  "- Declared values are the **start position of a dry run**, not a match reading: they are clamped to each character's printed maxima, the opponent is still the inert dummy, and neither hand nor pile changes. Never cite a declared-position result as a measured win-rate.",
  "- Use it to answer exactly two questions: does my `convert` intent take over once round 2 starts, and does this line actually kill a low-HP active.",
]

const V3_PROB_SECTION_LINES: readonly string[] = [
  "",
  "## Exact probability calculators (split pool: probCalls <= 2)",
  "",
  "注意，每一个事件的概率都可能会被庞大的状态空间稀释 — avoid over-conditioning a single rule or opening line on rare joint events without checking their combined probability, and compare alternatives before discarding or committing to a line.",
  "",
  "Three read-only, exact combinatorial calculators share the `{\"action\":\"sandbox\",\"tool\":...}` command envelope under a **separate budget (`probCalls <= 2`)** that does NOT consume your `ruleCOR <= 2` dry-run quota. Unlike `dry_run_opening` / `simulate_line`, probability tools **do NOT require a draft first** — you can call them before or right after `route_compare` to guide opening character priority, mulligan keep/toss, dice/tuning thresholds, and opponent-hand gates. Each accepted call grants 1 extra turn beyond the base budget.",
  "",
  "1. `calc_dice_feasibility` (exact 8-sided dice DP, 0..2 rerolls, tuning distribution `P(tunings <= m)` & `E[tunings]`):",
  '   {"action":"sandbox","tool":"calc_dice_feasibility","diceCount":8,"rerolls":1,"requirements":[{"kind":"aligned","count":3}],"maxTunings":3,"fixedOmni":0}',
  '   (`requirements[].kind`: `"specific"` with `"element"` in cryo/hydro/pyro/electro/anemo/geo/dendro, `"aligned"` for same-color, `"unaligned"` for any-color; 1..3 entries.)',
  "",
  "2. `calc_draw_feasibility` (exact opening + `switchHands` mulligan arrival + failure bottleneck breakdown over your `deckCode`):",
  '   {"action":"sandbox","tool":"calc_draw_feasibility","groups":[{"name":"talent","defIds":[211041],"need":1},{"name":"res","defIds":[331401,331402],"need":1}],"combine":"allOf","openingDraw":5,"mulligan":true,"extraDraws":0}',
  "   (`defIds` must belong to your deck and be disjoint across groups; `combine`: `\"allOf\" | \"anyOf\"`.)",
  "",
  "3. `calc_opp_hold_prob` (exact hypergeometric `P(hold >= 1)` across opening/mid/late scenarios; requires `known_deck` opponent):",
  '   {"action":"sandbox","tool":"calc_opp_hold_prob","targets":[{"kind":"card","defId":333002},{"kind":"bucket","bucket":"heal"},{"kind":"bucket","bucket":"diceFix"}],"scenarios":[{"label":"r1_open","unseen":30,"oppHand":5,"revealedCopies":0},{"label":"r2_mid","unseen":22,"oppHand":6,"revealedCopies":0}]}',
  "   (Use `scenarios` output to calibrate selective thresholds instead of setting gates that stay open every turn; `trueZero: true` means 0 copies in the opponent deck.)",
]

const V3_PROB_CHECKPOINT_LINES: readonly string[] = [
  "",
  "## Probability checkpoint (prob-tool arm only)",
  "Before changing opening, mulligan, tuning, or opponent-threshold gates, use the independent `probCalls <= 2` pool to check the relevant exact probability with `calc_dice_feasibility`, `calc_draw_feasibility`, or `calc_opp_hold_prob`; do not set loose thresholds by intuition.",
  "Before final, complete at least one accepted probability calculation; each accepted call grants one extra turn without consuming `ruleCOR`.",
  "注意，每一个事件的概率都可能会被庞大的状态空间稀释 — verify the joint event instead of assuming that individually plausible components compose.",
  "When the opponent context is `known_deck` and you write or revise an `opp.estimate.*` gate, call `calc_opp_hold_prob` as needed and use the returned probabilities to choose a selective threshold; never infer hidden cards.",
]

const V3_TELEMETRY_SECTION_LINES: readonly string[] = [
  "",
  "## Training-replay telemetry (split pool: telemetryCalls <= 2)",
  "",
  "Three read-only, CPU-only query tools inspect only the current training replay pool E_r. They never query E_test, run a search, estimate a position, or start a game. They share a separate `telemetryCalls <= 2` budget that does NOT consume `ruleCOR` or `probCalls`, and they may be called before a draft. Each accepted call grants one extra turn.",
  '1. {"action":"sandbox","tool":"query_temporal_aliasing","branchId":"<optional branch key>","opponent":"<optional training opponent>"} — cross-round delta_p, per-bucket sample_games and Top-K anomalous branches.',
  '2. {"action":"sandbox","tool":"query_shadowing_and_oscillation"} — true priority shadowing with topShadowers, separate thenMiss-dominated candidates, opening:0-free oscillations and intent first_entry_round / mean_dwell_steps.',
  '3. {"action":"sandbox","tool":"query_subtree_conflicts"} — cross-opponent win-rate conflicts and win/loss trajectory fork rounds (JS divergence).',
  "Optional `branchId` / `opponent` filters and `topK` (1..10) are supported. Every response is capped by `maxChars` (default and maximum 6000). Use `split_rule` for genuine temporal aliasing and `demote_to_intent` when a global rule needs intent-local state; do not treat thenMiss-dominated rows as priority-shadowing evidence.",
]

const V3_TELEMETRY_CHECKPOINT_LINES: readonly string[] = [
  "",
  "## Telemetry & branch-decoupling checkpoint (telemetry-tool arm only)",
  "Before submitting your patch or final revision, complete at least one accepted E_r telemetry query (`query_temporal_aliasing`, `query_shadowing_and_oscillation`, or `query_subtree_conflicts`) using the independent `telemetryCalls <= 2` pool; each accepted call grants one extra turn without consuming `ruleCOR` or `probCalls`.",
  "When the returned telemetry shows cross-round win-rate divergence (temporal aliasing) or priority shadowing on an existing rule, prefer a single atomic `split_rule` (to gate by round/phase/state) or `demote_to_intent` (to scope a global rule inside an intent) instead of deleting or micro-patching the aliased rule.",
]

const V3_TELEMETRY_PUSH_GUIDANCE_LINES: readonly string[] = [
  "",
  "## Branch-decoupling guidance (telemetry-push arm only)",
  "When the pushed E_r temporal telemetry summary above highlights cross-round win-rate divergence (temporal aliasing) or priority shadowing on an existing rule, prefer a single atomic `split_rule` (to gate by round/phase/state) or `demote_to_intent` (to scope a global rule inside an intent) instead of deleting or micro-patching the aliased rule.",
]



/**
 * 生成回注给模型的受限反馈（纯函数、确定性、无环境状态）。
 *
 * 每拍一行 `N. <action> -> ok|<code>`：这是**协议的一部分**（调用方/测试按
 * `-> ok` 读回注），改格式等于改协议。末尾三条纪律声明防止模型把干跑当实测证据，
 * 并明确"修错后仍可 final"。
 */
export function formatV3SandboxFeedback(
  publicResult: V3SandboxPublicResult,
  budget: { used: number; max: number },
): string {
  const head = `Sandbox ${publicResult.tool} (deterministic rule dry run, rounds=${publicResult.rounds}; legality, payment and public board only): ${publicResult.requestedSteps} step(s) requested, ${publicResult.steps.length} reported.`
  const lines = publicResult.steps.map((step) => `  ${formatStepLine(step)}`)
  const verdictLine = publicResult.ok
    ? "Verdict: every reported step is legal and affordable on the declared sequence."
    : publicResult.firstFailureIndex === null
      ? `Verdict: the engine reported a failure without a per-step reading (${publicResult.failureCode ?? "unclassified"}).`
      : `Verdict: first failure at step ${publicResult.firstFailureIndex + 1} (${publicResult.failureCode ?? "unclassified"}). Fix that step first; later steps are not re-judged against a corrected sequence.`
  const truncatedLine = publicResult.truncated
    ? `Only the first ${publicResult.steps.length} step reading(s) are shown; the tail was not re-judged.`
    : null
  const guardLines = publicResult.guards.length === 0 ? [] : publicResult.guards.map((guard) => `  - ${guard}`)
  // 结果级 trace 事实：内核自己给的列表，原样公开（不反推逐拍布尔）
  const traceLines = [
    // 顶层位置保真缺口：**必须让模型看到**（否则它会以为这一枪把整棵树都验过了）
    ...(publicResult.unavailable.length === 0
      ? []
      : [
          `POSITION NOT FIDELITY-PRESERVING (engine reported ${publicResult.unavailable.join(", ")}): the declared hand/dice differ from what the opening events produced, so this run's per-step verdicts must NOT be read as "the whole line holds".`,
        ]),
    ...(publicResult.ended === null || publicResult.ended === "steps-exhausted"
      ? []
      : [`Engine stopped early (ended=${publicResult.ended}); steps after the stop were not judged.`]),
    ...(publicResult.thenMissSteps.length === 0
      ? []
      : [`Draft-tree fallback beats (engine trace): ${publicResult.thenMissSteps.join(", ")}`]),
    ...(publicResult.checkpointFailSteps.length === 0
      ? []
      : [`Draft-tree beats with no rule match (engine trace): ${publicResult.checkpointFailSteps.join(", ")}`]),
  ]
  const discipline = [
    "This is a rule dry run over the hand and dice you declared, not a measured match: it must NOT be cited as win-rate or strength evidence, and it does not modify your plan.",
    "After a sandbox call you still submit draft / final normally: the extra request only exists because you spent a call, it never replaces your final turn.",
    `Sandbox calls used: ${budget.used}/${budget.max} (${Math.max(0, budget.max - budget.used)} left in this run).`,
  ]
  const parts = [
    head,
    ...lines,
    verdictLine,
    ...(truncatedLine === null ? [] : [truncatedLine]),
    ...traceLines,
    ...(guardLines.length === 0 ? [] : ["Engine guardrails:", ...guardLines]),
    ...discipline,
  ]
  return parts.join("\n")
}

/** 单拍一行：`N. action -> verdict` + 真实结算 + 公开盘面 + 命中键 */
function formatStepLine(step: V3SandboxPublicStep): string {
  const verdict = step.ok ? "ok" : (step.code ?? "failed")
  const action = step.action === "unknown" ? "action?" : step.action
  // 只判定未执行 ⇒ 明写，不让"过了"被当成执行证据
  const simulatedOnly = step.executed === false ? " (not executed — simulated verdict only)" : ""
  const facts: string[] = []
  // 骰面（真实支付的那几枚）与数量（几枚）都只在**内核显式给出**时写
  if (step.paidDice.length > 0) facts.push(`paid [${step.paidDice.join(",")}]`)
  if (step.usedDice !== null) facts.push(`cost ${step.usedDice} dice`)
  // 己方骰面前后（诊断"能不能付"，不是净差）
  const selfDice = formatArrayPrePost(step.before.dice, step.after.dice)
  if (selfDice !== null) facts.push(`dice ${selfDice}`)
  const selfHp = formatArrayPrePost(step.before.hp, step.after.hp)
  if (selfHp !== null) facts.push(`selfHp ${selfHp}`)
  const oppHp = formatArrayPrePost(step.before.oppHp, step.after.oppHp)
  if (oppHp !== null) facts.push(`oppHp ${oppHp}`)
  const energy = formatArrayPrePost(step.before.energy, step.after.energy)
  if (energy !== null) facts.push(`energy ${energy}`)
  const oppEnergy = formatArrayPrePost(step.before.oppEnergy, step.after.oppEnergy)
  if (oppEnergy !== null) facts.push(`oppEnergy ${oppEnergy}`)
  if (step.after.effects.length > 0) facts.push(`effects=${step.after.effects.join(",")}`)
  if (step.round !== null) facts.push(`round=${step.round}`)
  facts.push(step.ruleKey === null ? "rule=none" : `rule=${step.ruleKey}`)
  if (step.intentKey !== null) facts.push(`intent=${step.intentKey}`)
  if (step.scriptKey !== null) facts.push(`script=${step.scriptKey}`)
  // 逐拍只有内核显式报告才写；未报告 = 不写（不冒充 false）
  if (step.thenMiss !== null) facts.push(`thenMiss=${step.thenMiss ? "yes" : "no"}`)
  if (step.checkpointFail !== null) facts.push(`checkpointFail=${step.checkpointFail ? "yes" : "no"}`)
  // ── 优先级抢占：只有真出现分歧时才写，避免每行噪声 ──
  if (step.diverged === true) {
    const chosen = step.chosenAction ?? "none"
    const expected = step.expectedAction ?? "none"
    facts.push(`PREEMPTED chosen=${chosen} shadowExpected=${expected}`)
  } else if (step.diverged === false && step.chosenAction !== null) {
    facts.push(`chosen=${step.chosenAction}`)
  }
  return `${step.index + 1}. ${action} -> ${verdict}${simulatedOnly}${facts.length > 0 ? ` [${facts.join("; ")}]` : ""}`
}

/** 数组读数：`12/9->11/9`；前后相同只写一次；两侧都空 ⇒ null */
function formatArrayPrePost(before: readonly number[], after: readonly number[]): string | null {
  if (before.length === 0 && after.length === 0) return null
  const left = before.length === 0 ? "?" : before.join("/")
  const right = after.length === 0 ? "?" : after.join("/")
  return left === right ? left : `${left}->${right}`
}

/** 协议拒绝时的回注文本（统一协议负向分支；不含任何引擎输出） */
export function formatV3SandboxRefusal(issues: readonly string[], budget: { used: number; max: number }): string {
  return [
    `Sandbox command refused (${issues.length} problem(s); nothing was executed, so no observation was produced and no corrective turn was granted):`,
    ...issues.map((issue) => `- ${issue}`),
    "Emit a corrected sandbox command, or go back to draft / final / request_modules.",
    `Sandbox calls used: ${budget.used}/${budget.max}.`,
  ].join("\n")
}

// ── 引擎懒加载 ────────────────────────────────────────────────────────────────

/** 兄弟模块的相对位置（变量化是为了不被迫在它落地前静态解析） */
const ENGINE_MODULE_SPECIFIERS = ["../v3-rule-sandbox.js", "../v3-rule-sandbox.ts"] as const

let enginePromise: Promise<V3RuleSandboxEngine> | null = null

/**
 * 懒加载引擎（进程内缓存；失败不缓存，便于重试时给出同样的诊断）。
 *
 * 用**变量 specifier** 动态 import：`tsc`/`vitest` 不因引擎自身的临时编译问题把
 * 本模块一起钉死，落地/修好后同一行代码自动接上（`gnx`/tsx 的解析钩子对动态
 * import 同样生效，`.js` → `.ts` 的源码映射与静态 import 一致）。
 */
export function resolveV3RuleSandboxEngine(): Promise<V3RuleSandboxEngine> {
  if (enginePromise === null) {
    enginePromise = loadV3RuleSandboxEngine().catch((error: unknown) => {
      enginePromise = null
      throw error
    })
  }
  return enginePromise
}

async function loadV3RuleSandboxEngine(): Promise<V3RuleSandboxEngine> {
  const failures: string[] = []
  for (const specifier of ENGINE_MODULE_SPECIFIERS) {
    try {
      const mod = (await import(specifier)) as Record<string, unknown>
      const fn = mod.runV3RuleSandbox
      if (typeof fn !== "function") {
        failures.push(`${specifier}: module loaded but it does not export a runV3RuleSandbox function`)
        continue
      }
      return fn as V3RuleSandboxEngine
    } catch (error) {
      failures.push(`${specifier}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new V3SandboxEngineUnavailableError(
    `--v3-sandbox is on but the rule sandbox engine could not be loaded (runV3RuleSandbox from ../v3-rule-sandbox.js). ${failures.join(" | ")}`,
    ENGINE_MODULE_SPECIFIERS,
  )
}

/** 测试/种群算子用：清掉进程内缓存（不改任何全局状态，仅重置本模块的 promise） */
export function resetV3RuleSandboxEngineCache(): void {
  enginePromise = null
}

// ── 两层工作闭包 → Single 有效组合（纯函数）────────────────────────────────

/**
 * 从**两层工作闭包**里取出当前目标层的有效组合（纯函数，零 IO；种群算子可直接复用）。
 *
 * 判据 = **身份**：当前工作稿 `current` 与 `general` 同一棵 ⇒ 此刻在改 General 层，
 * 没有 Single 组合可喂（返回 null，走单树语义）。否则它必须**确实是某一 Single 层**
 * 的工作树 ⇒ 返回 `{ general, single: current }`，让内核用真实 General 解析
 * `opening.chooseActive: []` 的继承。
 *
 * 刻意**不**用"opening 为空 ⇒ 当作继承"去猜层归属：层归属只能由调用方的闭包结构给出，
 * 猜出来的继承等于替模型假设首发（正是"牌表首位冒充"要防的那类错误）。游离对象一律
 * 返回 null（不喂、不猜）。
 */
export function layeredDraftOf(input: {
  /** 已定稿 / 工作中的 General 树 */
  general: unknown
  /** 除 General 外的 Single 层（工作树列表，按身份比对） */
  singles: readonly unknown[]
  /** 当前目标层的工作树 */
  current: unknown
}): { general: unknown; single: unknown } | null {
  const current = input.current
  if (current === null || current === undefined) return null
  if (current === input.general) return null
  if (!input.singles.some((single) => single === current)) return null
  return { general: input.general, single: current }
}

// ── 旗标闸（纯函数）──────────────────────────────────────────────────────────

export interface V3SandboxGateFlags {
  /** 命令行是否给了 `--v3-sandbox` */
  v3Sandbox: boolean
  /** 命令行是否给了 `--evolution-v3` */
  evolutionV3: boolean
}

export interface V3ProbToolGateFlags extends V3SandboxGateFlags {
  /** 命令行是否给了 `--v3-prob-tool` */
  v3ProbTool: boolean
}

export interface V3TelemetryGateFlags extends V3SandboxGateFlags {
  readonly v3TelemetryTool: boolean
  readonly v3TelemetryPush: boolean
  /** 命令行是否给了 `--v3-telemetry-require-query`（opt-in；缺省 = 旧行为） */
  readonly v3TelemetryRequireQuery?: boolean
}

/** 本 run 是否真的启用沙盒（两旗标同时在场） */
export function v3SandboxCorrectionEnabled(flags: V3SandboxGateFlags): boolean {
  return flags.v3Sandbox && flags.evolutionV3
}

/**
 * 旗标闸：`--v3-sandbox` 只在 `--evolution-v3` 下有意义。
 *
 * 给了沙盒却没给 V3 ⇒ **启动即失败**，不静默降级：降级会让这个进程变成"看起来是
 * Tool 臂、其实是 Mental 臂"，四臂对照的归因当场作废，而且这种作废在产物里看不出来。
 */
export function assertV3SandboxGate(flags: V3SandboxGateFlags): void {
  if (flags.v3Sandbox && !flags.evolutionV3) {
    throw new V3SandboxGateError(
      "--v3-sandbox requires --evolution-v3: the sandbox exists only for the production Tool arm of the V3 four-arm comparison. Without --evolution-v3 there is no Mental twin to compare against, so silently degrading to the Mental arm would invalidate the comparison.",
    )
  }
}

/**
 * 旗标闸：`--v3-prob-tool` 必须同时给 `--evolution-v3` 与 `--v3-sandbox`。
 */
export function assertV3ProbToolGate(flags: V3ProbToolGateFlags): void {
  if (flags.v3ProbTool && (!flags.evolutionV3 || !flags.v3Sandbox)) {
    throw new V3SandboxGateError(
      "--v3-prob-tool requires --evolution-v3 and --v3-sandbox: probability tools run as a split-pool extension of the V3 sandbox.",
    )
  }
}

export function assertV3TelemetryGate(flags: V3TelemetryGateFlags): void {
  if (flags.v3TelemetryRequireQuery && !flags.v3TelemetryTool) {
    throw new V3SandboxGateError("--v3-telemetry-require-query requires --v3-telemetry-tool (which requires --evolution-v3 and --v3-sandbox).")
  }
  if (flags.v3TelemetryTool && (!flags.evolutionV3 || !flags.v3Sandbox)) {
    throw new V3SandboxGateError("--v3-telemetry-tool requires --evolution-v3 and --v3-sandbox: telemetry queries run as a read-only split pool of the V3 sandbox.")
  }
  if (flags.v3TelemetryPush && !flags.evolutionV3) {
    throw new V3SandboxGateError("--v3-telemetry-push requires --evolution-v3: the filtered summary is assembled only from the audited E_r reflection corpus.")
  }
}

/** COR 上限夹紧（纯函数；对外暴露便于种群算子预检预算） */
export function v3SandboxCorrectionBudget(maxCalls?: number, allowExtendedRuleMax = false): number {
  const cap = allowExtendedRuleMax ? V3_SANDBOX_EXTENDED_RULE_COR_MAX : V3_SANDBOX_COR_MAX
  if (maxCalls === undefined || !Number.isFinite(maxCalls)) return V3_SANDBOX_COR_MAX
  return Math.max(0, Math.min(Math.trunc(maxCalls), cap))
}

/** 概率池 COR 上限夹紧 */
export function v3SandboxProbBudget(maxCalls?: number): number {
  if (maxCalls === undefined || !Number.isFinite(maxCalls)) return V3_SANDBOX_PROB_COR_MAX
  return Math.max(0, Math.min(Math.trunc(maxCalls), V3_SANDBOX_PROB_COR_MAX))
}

export function v3SandboxTelemetryBudget(maxCalls?: number): number {
  if (maxCalls === undefined || !Number.isFinite(maxCalls)) return V3_SANDBOX_TELEMETRY_COR_MAX
  return Math.max(0, Math.min(Math.trunc(maxCalls), V3_SANDBOX_TELEMETRY_COR_MAX))
}

// ── 诊断记录 ─────────────────────────────────────────────────────────────────

/** 逐拍判定（受限三格：序号 / 过没过 / 原因码）——审计与算子旁档共用这一形状 */
export interface V3SandboxScenarioStep {
  index: number
  ok: boolean
  code: string | null
}

/** 一次沙盒命令的诊断记录（本地旁档；**不进模型上下文**） */
export interface V3SandboxCallRecord {
  /** 1 基序号（按命令到达顺序，含被拒的） */
  seq: number
  /** harness 回合（1 基）；无法得知时 0 */
  turn: number
  tool: V3SandboxAnyTool | null
  /** 所属池（仅开启 probTools 或概率调用时标注） */
  pool?: "rule" | "prob" | "telemetry"
  /**
   * **场景指纹**：工具 + 有序步序 + 自方假设（`ownHand` / `ownDice` / `rounds`）。
   *
   * **不含草稿**——同一场景换一棵草稿树重跑，指纹相等，这正是"改稿后重查同一件事"
   * 能被机械识别的锚点（离线审计与算子旁档都按它分组）。
   */
  scenario: string
  /** 逐拍判定（被拒 = 空数组；**只有实际执行过才有读数**） */
  steps: V3SandboxScenarioStep[]
  /** 是否实际执行了引擎（协议拒收 / 预算耗尽 / 引擎异常 = false） */
  accepted: boolean
  /** 拒绝码或引擎首挫码（形状已净化；`null` = 全过） */
  code: string | null
  requestedSteps: number
  reportedSteps: number
  firstFailureIndex: number | null
  /** 引擎原始 detail 的**截断脱敏**副本（本地诊断；不进模型） */
  detailRedacted: string | null
  /** 参与本次调用的工作稿摘要（`null` = 取不到工作稿） */
  draftDigest: string | null
  wallMs: number
}

/** 修复序列断裂码（诊断用；每条都有明确归因） */
export type V3SandboxSequenceBreakCode =
  | "protocol_rejected"
  | "budget_exhausted"
  | "engine_error"
  | "repeated_request"
  | "draft_unchanged"
  | "line_before_opening"
  | "after_accepted_final"
  /**
   * 该层**暂不可用**：Single 组合（General + Single）没能被内核装载。
   *
   * 与 `engine_error` 的差别：引擎没坏、命令也合法，只是这一层现在还验不了。
   * 因此不消耗 COR、不加轮，回注里明说"不是你的计划写错"。
   */
  | "unavailable"

/** 一条修复序列断裂记录 */
export interface V3SandboxSequenceBreak {
  seq: number
  turn: number
  code: V3SandboxSequenceBreakCode
  note: string
}

/** 一个检查点：每次实际执行时的预算余量与工作稿摘要 */
export interface V3SandboxCheckpoint {
  seq: number
  turn: number
  tool: V3SandboxTool
  draftDigest: string | null
  callsUsed: number
  callsLeft: number
  firstFailureIndex: number | null
  failureCode: string | null
}

/** 一个 run 的沙盒诊断快照（落 harness 旁档；schema 变更 = 口径断点） */
export interface V3SandboxCorrectionSnapshot {
  schema: "v3-sandbox-correction/1"
  maxCalls: number
  /** 实际执行（消耗 COR）的次数 */
  callsUsed: number
  accepted: number
  rejected: number
  toolCalls: Record<V3SandboxTool, number>
  /** 概率池增量字段（未开启 probTools 时省略，旧产物逐字节不变） */
  probMaxCalls?: number
  probCallsUsed?: number
  probToolCalls?: Record<V3SandboxProbTool, number>
  telemetryMaxCalls?: number
  telemetryCallsUsed?: number
  telemetryToolCalls?: Record<V3SandboxTelemetryTool, number>
  records: V3SandboxCallRecord[]
  breaks: V3SandboxSequenceBreak[]
  checkpoints: V3SandboxCheckpoint[]
  /**
   * 真修复审计（与离线审计 `auditV3SandboxRepairs` **同源同形**）。
   *
   * 离线审计与算子旁档都读这一段：判据只在 `auditV3SandboxRepairs` 里写一次，两边
   * 不会各算一套。审计侧只消费本快照，**不接收训练目录**。
   */
  repairAudit: V3SandboxRepairAudit
}

/** `apply` 的返回（结构上满足 harness 的 `SandboxApplyResult`） */
export interface V3SandboxApplyResult {
  ok: boolean
  feedback: string
  record: V3SandboxCallRecord
  pool?: "rule" | "prob" | "telemetry"
}

export interface V3SandboxCorrectionDeps {
  deckCode: string
  gameVersion: string
  /**
   * 当前工作稿的读取闭包（每次调用现取）：路由层用它同时喂引擎 `draft` 与检查点摘要。
   * 适配器**不缓存**计划内容、不落盘、不改写。
   */
  draft: () => unknown
  /**
   * **Single 层的有效组合**（General + Single）：给了就按组合语义喂引擎。
   *
   * 为什么需要：Single 层的 `opening.chooseActive: []` 语义是**继承真实 General 的首发**，
   * 不是"用牌表首位冒充"。只喂 Single 单树时，引擎看不到 General，`[]` 就无从解释——
   * 要么退化成只验线（静默撒谎），要么把首位当首发（错答案）。
   *
   * 返回 `null` = 本 run 不是 Single 层（或取不到 General）⇒ 退回单树语义。
   *
   * **自验证**：组合喂下去之后看引擎的 `draftUsed`。引擎没吃下组合（`false`）⇒ 本模块
   * 判定该层**暂不可用**（`unavailable`）：退还 COR、不加轮、**不归因模型**——绝不把
   * "内核还不支持组合"报成模型写错。
   */
  layeredDraft?: () => { general: unknown; single: unknown } | null
  /**
   * V4 声明盘面（`--evolution-v4`）：`true` ⇒ 命令额外接受 `scenario`（中盘转换 / 斩杀）并把
   * 应用读数投影给模型。缺省 false ⇒ `scenario` 仍按未知键拒收、投影不多任何字段。
   */
  v4Scenarios?: boolean
  /** 概率计算工具开关（`--v3-prob-tool`）；缺省 false ⇒ 闭集与既有提示词逐字节不变 */
  probTools?: boolean
  /** 概率池调用上限（probTools=true 时缺省 `V3_SANDBOX_PROB_COR_MAX=2`） */
  probMaxCalls?: number
  /** Pull telemetry tools over an already audited E_r replay corpus. */
  telemetryTools?: boolean
  telemetryGames?: readonly TemporalTelemetryGame[]
  telemetryMaxCalls?: number
  /** 放宽规则池上限到 4（供匹配对照臂 B+ 使用；缺省 false 仍夹紧到 2） */
  allowExtendedRuleMax?: boolean
  /** 对手牌表分享码（仅给 `calc_opp_hold_prob` 使用；规则沙盒永不读取它） */
  opponentDeckCode?: string | null
  /** 引擎覆盖（测试/种群算子注入）；缺省走 `resolveV3RuleSandboxEngine()` 懒加载 */
  engine?: V3RuleSandboxEngine
  /** COR 上限（缺省 = `V3_SANDBOX_COR_MAX`，默认硬夹紧到 [0, 2]） */
  maxCalls?: number
  /** 单次请求步数上限（缺省 8；夹紧到 [1, 8]） */
  maxSteps?: number
  /** 公开步数上限（缺省 6；夹紧到 [1, 8]） */
  maxPublicSteps?: number
  /** 计时注入（测试用；缺省 `Date.now`） */
  now?: () => number
}

/** 适配器实例（`apply` 直接挂到 `AgentLoopOptions.applySandbox`） */
export interface V3SandboxCorrectionHandler {
  readonly apply: (raw: unknown, pos?: { turn?: number; remaining?: number }) => Promise<V3SandboxApplyResult>
  /** 调用方在 final 被采纳时通报（用于 `after_accepted_final` 断裂检测） */
  markFinalAccepted: (turn: number) => void
  readonly maxCalls: number
  readonly probMaxCalls: number
  readonly telemetryMaxCalls: number
  /** 只读视图（元素是快照副本） */
  snapshot: () => V3SandboxCorrectionSnapshot
}

/**
 * 构造修错回合适配器。
 *
 * 语义（与 harness 的 `applySandbox` 契约一致）：
 * - **受理** ⇒ 调引擎、回注受限但真实的公开读数、消耗 1 次 COR、记一条检查点；
 *   harness 据此**追加 1 轮**（总 COR ≤ 2；追加在 `maxTurns` 之外，定稿机会不被挤掉）；
 * - **拒绝** ⇒ 不调引擎、逐条回注问题、**不消耗 COR**（也不加轮）；
 * - 预算耗尽 / 重复请求 / 引擎异常 ⇒ 拒绝并记一条断裂，模型照常可在本回合改稿。
 *
 * 本函数零 IO：只做纯校验 + 调注入的引擎 + 记内存诊断。
 */
export function createV3SandboxCorrection(deps: V3SandboxCorrectionDeps): V3SandboxCorrectionHandler {
  const maxCalls = v3SandboxCorrectionBudget(deps.maxCalls, deps.allowExtendedRuleMax === true)
  const probToolsEnabled = deps.probTools === true
  const probMaxCalls = probToolsEnabled ? v3SandboxProbBudget(deps.probMaxCalls) : 0
  const telemetryToolsEnabled = deps.telemetryTools === true
  const telemetryMaxCalls = telemetryToolsEnabled ? v3SandboxTelemetryBudget(deps.telemetryMaxCalls) : 0
  const telemetryGames = deps.telemetryGames ?? []
  const maxSteps = Math.max(1, Math.min(Math.trunc(deps.maxSteps ?? V3_SANDBOX_MAX_STEPS), V3_SANDBOX_MAX_STEPS))
  const maxPublicSteps = Math.max(1, Math.min(Math.trunc(deps.maxPublicSteps ?? V3_SANDBOX_MAX_PUBLIC_STEPS), V3_SANDBOX_MAX_STEPS))
  const now = deps.now ?? (() => Date.now())
  const v4Scenarios = deps.v4Scenarios === true

  const records: V3SandboxCallRecord[] = []
  const breaks: V3SandboxSequenceBreak[] = []
  const checkpoints: V3SandboxCheckpoint[] = []
  const toolCalls: Record<V3SandboxTool, number> = { dry_run_opening: 0, simulate_line: 0 }
  const probToolCalls: Record<V3SandboxProbTool, number> = {
    calc_dice_feasibility: 0,
    calc_draw_feasibility: 0,
    calc_opp_hold_prob: 0,
  }
  const telemetryToolCalls: Record<V3SandboxTelemetryTool, number> = {
    query_temporal_aliasing: 0,
    query_shadowing_and_oscillation: 0,
    query_subtree_conflicts: 0,
  }
  const seenRequests = new Set<string>()
  let callsUsed = 0
  let probCallsUsed = 0
  let telemetryCallsUsed = 0
  let accepted = 0
  let rejected = 0
  let seq = 0
  let lastAcceptedDraftDigest: string | null = null
  let finalAcceptedTurn: number | null = null
  let cachedOwnDeckCards: ReadonlyMap<number, number> | null | undefined
  let cachedOppDeckCards: ReadonlyMap<number, number> | null | undefined

  const getOwnDeckCards = (): ReadonlyMap<number, number> | null => {
    if (cachedOwnDeckCards !== undefined) return cachedOwnDeckCards
    try {
      cachedOwnDeckCards = deckCountsFromCode(deps.deckCode)
    } catch {
      cachedOwnDeckCards = null
    }
    return cachedOwnDeckCards
  }

  const getOppDeckCards = (): ReadonlyMap<number, number> | null => {
    if (cachedOppDeckCards !== undefined) return cachedOppDeckCards
    const code = deps.opponentDeckCode?.trim()
    if (!code) {
      cachedOppDeckCards = null
      return null
    }
    try {
      cachedOppDeckCards = deckCountsFromCode(code)
    } catch {
      cachedOppDeckCards = null
    }
    return cachedOppDeckCards
  }

  /**
   * 工作稿只**读一次**并复用（摘要与引擎入参必须同源，否则检查点记录的那棵树和
   * 真正被运行的那棵树可能不同）。
   *
   * provider 自己抛错时**不判失败**：引擎明确容忍"装不上的草稿"（降级为只验线、
   * `draftUsed=false`），把一次可用的工具调用退化成 engine_error 只会白花模型这一轮。
   * 这里传 `undefined` 并让摘要为 `null`——不猜内容、不掩盖（record 里看得出没草稿）。
   */
  const readDraft = (): { draft: unknown; digest: string | null } => {
    try {
      const draft = deps.draft()
      return { draft, digest: digestOf(draft) }
    } catch {
      return { draft: undefined, digest: null }
    }
  }

  const pushBreak = (turn: number, code: V3SandboxSequenceBreakCode, note: string): void => {
    breaks.push({ seq, turn, code, note })
  }

  const reject = (
    turn: number,
    started: number,
    entry: {
      tool: V3SandboxAnyTool | null
      pool?: "rule" | "prob" | "telemetry"
      code: string
      requestedSteps: number
      draftDigest: string | null
      issues: string[]
      breakCode: V3SandboxSequenceBreakCode
      breakNote: string
      detailRedacted?: string | null
      /** 尽力而得的场景指纹（协议就拒的话拿不到完整命令 ⇒ 空串） */
      scenario?: string
    },
  ): V3SandboxApplyResult => {
    rejected += 1
    pushBreak(turn, entry.breakCode, entry.breakNote)
    const pool = entry.pool
    const record: V3SandboxCallRecord = {
      seq,
      turn,
      tool: entry.tool,
      ...(pool !== undefined ? { pool } : {}),
      scenario: entry.scenario ?? "",
      // 被拒 = 引擎没跑过，逐拍读数必须为空（否则审计会拿"没执行"当"执行了"）
      steps: [],
      accepted: false,
      code: entry.code,
      requestedSteps: entry.requestedSteps,
      reportedSteps: 0,
      firstFailureIndex: null,
      detailRedacted: entry.detailRedacted ?? null,
      draftDigest: entry.draftDigest,
      wallMs: Math.max(0, now() - started),
    }
    records.push(record)
    const feedback = pool === "telemetry"
      ? [
          `Telemetry command refused (${entry.issues.length} problem(s); no telemetryCall was spent):`,
          ...entry.issues.map((issue) => `- ${issue}`),
          `Telemetry calls used: ${telemetryCallsUsed}/${telemetryMaxCalls}; ruleCOR=${callsUsed}/${maxCalls}; probCalls=${probCallsUsed}/${probMaxCalls}.`,
        ].join("\n")
      : pool === "prob"
      ? formatV3ProbRefusal(entry.issues, { probUsed: probCallsUsed, probMax: probMaxCalls, ruleUsed: callsUsed, ruleMax: maxCalls })
      : formatV3SandboxRefusal(entry.issues, { used: callsUsed, max: maxCalls })
    return { ok: false, feedback, record, ...(pool !== undefined ? { pool } : {}) }
  }

  const applyProbTool = (raw: unknown, turn: number, started: number): V3SandboxApplyResult => {
    const parsed = parseV3ProbCommand(raw)
    if (!parsed.ok) {
      return reject(turn, started, {
        tool: toolNameOfRaw(raw, true),
        pool: "prob",
        code: "protocol",
        requestedSteps: 0,
        draftDigest: null,
        issues: parsed.issues,
        breakCode: "protocol_rejected",
        breakNote: `${parsed.issues.length} prob protocol problem(s); nothing executed`,
        detailRedacted: redactSandboxDetail(parsed.issues.join("; ")) ?? null,
      })
    }
    const cmd = parsed.command
    if (finalAcceptedTurn !== null) {
      return reject(turn, started, {
        tool: cmd.tool,
        pool: "prob",
        code: "after_accepted_final",
        requestedSteps: 0,
        draftDigest: null,
        issues: ["a final plan was already accepted, so the sandbox is closed for this run; the accepted final stands unchanged"],
        breakCode: "after_accepted_final",
        breakNote: `a final was already accepted at turn ${finalAcceptedTurn}`,
      })
    }
    if (probCallsUsed >= probMaxCalls) {
      return reject(turn, started, {
        tool: cmd.tool,
        pool: "prob",
        code: "budget_exhausted",
        requestedSteps: 0,
        draftDigest: null,
        issues: [`probability calculator budget exhausted (${probCallsUsed}/${probMaxCalls}); rule sandbox calls remaining: ${Math.max(0, maxCalls - callsUsed)}/${maxCalls}`],
        breakCode: "budget_exhausted",
        breakNote: `${probCallsUsed}/${probMaxCalls} prob calls already used`,
      })
    }
    const requestKey = probRequestKeyOf(cmd)
    const callKey = `prob#${requestKey}`
    if (seenRequests.has(callKey)) {
      return reject(turn, started, {
        tool: cmd.tool,
        pool: "prob",
        code: "repeated_request",
        requestedSteps: 0,
        draftDigest: null,
        scenario: requestKey,
        issues: ["this exact probability calculation was already executed; the calculator is deterministic and independent of the draft, so repeating it returns identical numbers"],
        breakCode: "repeated_request",
        breakNote: "identical probability request; carries no new information",
      })
    }

    let calcResult: CalcDiceFeasibilityResult | CalcDrawFeasibilityResult | CalcOppHoldProbResult
    if (cmd.tool === "calc_dice_feasibility") {
      calcResult = calcDiceFeasibility(cmd.input)
    } else if (cmd.tool === "calc_draw_feasibility") {
      const ownDeck = getOwnDeckCards()
      if (ownDeck === null) {
        return reject(turn, started, {
          tool: cmd.tool,
          pool: "prob",
          code: "invalid_deck",
          requestedSteps: 0,
          draftDigest: null,
          scenario: requestKey,
          issues: ["could not decode own deckCode for calc_draw_feasibility; no call was spent"],
          breakCode: "unavailable",
          breakNote: "failed to decode own deckCode",
        })
      }
      calcResult = calcDrawFeasibility(cmd.input, ownDeck, { gameVersion: deps.gameVersion })
    } else {
      calcResult = calcOppHoldProb(cmd.input, getOppDeckCards())
    }

    if (!calcResult.ok) {
      return reject(turn, started, {
        tool: cmd.tool,
        pool: "prob",
        code: calcResult.code,
        requestedSteps: 0,
        draftDigest: null,
        scenario: requestKey,
        issues: [`${calcResult.code}: ${calcResult.detail}`],
        breakCode: calcResult.code === "unavailable_input" ? "unavailable" : "protocol_rejected",
        breakNote: redactSandboxDetail(calcResult.detail) ?? calcResult.code,
        detailRedacted: redactSandboxDetail(calcResult.detail) ?? null,
      })
    }

    probCallsUsed += 1
    probToolCalls[cmd.tool] += 1
    seenRequests.add(callKey)
    accepted += 1
    const record: V3SandboxCallRecord = {
      seq,
      turn,
      tool: cmd.tool,
      pool: "prob",
      scenario: requestKey,
      steps: [],
      accepted: true,
      code: null,
      requestedSteps: 0,
      reportedSteps: 0,
      firstFailureIndex: null,
      detailRedacted: null,
      draftDigest: null,
      wallMs: Math.max(0, now() - started),
    }
    records.push(record)
    return {
      ok: true,
      pool: "prob",
      feedback: formatV3ProbFeedback(calcResult, { probUsed: probCallsUsed, probMax: probMaxCalls, ruleUsed: callsUsed, ruleMax: maxCalls }),
      record,
    }
  }

  const apply: V3SandboxCorrectionHandler["apply"] = async (raw, pos) => {
    seq += 1
    const turn = typeof pos?.turn === "number" && Number.isInteger(pos.turn) && pos.turn > 0 ? pos.turn : 0
    const started = now()

    if (telemetryToolsEnabled && isPlainObject(raw) && typeof raw.tool === "string" && (V3_TELEMETRY_TOOLS as readonly string[]).includes(raw.tool)) {
      const parsedTelemetry = parseV3TelemetryCommand(raw)
      if (!parsedTelemetry.ok) {
        return reject(turn, started, {
          tool: toolNameOfRaw(raw, false, true), pool: "telemetry", code: "protocol", requestedSteps: 0,
          draftDigest: null, issues: [...parsedTelemetry.issues], breakCode: "protocol_rejected",
          breakNote: `${parsedTelemetry.issues.length} telemetry protocol problem(s); nothing executed`,
        })
      }
      const command = parsedTelemetry.command
      const requestKey = digestOf(command) ?? JSON.stringify(command)
      if (finalAcceptedTurn !== null) {
        return reject(turn, started, {
          tool: command.tool, pool: "telemetry", code: "after_accepted_final", requestedSteps: 0,
          draftDigest: null, scenario: requestKey,
          issues: ["a final plan was already accepted; telemetry is closed for this run"],
          breakCode: "after_accepted_final", breakNote: `a final was already accepted at turn ${finalAcceptedTurn}`,
        })
      }
      if (telemetryCallsUsed >= telemetryMaxCalls) {
        return reject(turn, started, {
          tool: command.tool, pool: "telemetry", code: "budget_exhausted", requestedSteps: 0,
          draftDigest: null, scenario: requestKey,
          issues: [`telemetry budget exhausted (${telemetryCallsUsed}/${telemetryMaxCalls}); ruleCOR and probCalls are unchanged`],
          breakCode: "budget_exhausted", breakNote: `${telemetryCallsUsed}/${telemetryMaxCalls} telemetry calls already used`,
        })
      }
      const callKey = `telemetry#${requestKey}`
      if (seenRequests.has(callKey)) {
        return reject(turn, started, {
          tool: command.tool, pool: "telemetry", code: "repeated_request", requestedSteps: 0,
          draftDigest: null, scenario: requestKey,
          issues: ["this exact telemetry query was already executed; the E_r corpus is immutable within this reflection run"],
          breakCode: "repeated_request", breakNote: "identical telemetry request; carries no new information",
        })
      }
      const text = executeV3TelemetryQuery(telemetryGames, command)
      telemetryCallsUsed += 1
      telemetryToolCalls[command.tool] += 1
      seenRequests.add(callKey)
      accepted += 1
      const record: V3SandboxCallRecord = {
        seq, turn, tool: command.tool, pool: "telemetry", scenario: requestKey,
        steps: [], accepted: true, code: null, requestedSteps: 0, reportedSteps: 0,
        firstFailureIndex: null, detailRedacted: null, draftDigest: null,
        wallMs: Math.max(0, now() - started),
      }
      records.push(record)
      return {
        ok: true,
        pool: "telemetry",
        feedback: formatV3TelemetryFeedback(text, telemetryCallsUsed, telemetryMaxCalls, command.maxChars),
        record,
      }
    }
    if (probToolsEnabled && isPlainObject(raw) && typeof raw.tool === "string" && (V3_PROB_TOOLS as readonly string[]).includes(raw.tool)) {
      return applyProbTool(raw, turn, started)
    }

    const parsed = parseV3SandboxCommand(raw, { v4Scenarios })

    if (!parsed.ok) {
      return reject(turn, started, {
        tool: toolNameOfRaw(raw, false, telemetryToolsEnabled),
        code: "protocol",
        requestedSteps: requestedStepsOfRaw(raw, maxSteps),
        draftDigest: null,
        issues: parsed.issues,
        breakCode: "protocol_rejected",
        breakNote: `${parsed.issues.length} protocol problem(s); nothing executed`,
        detailRedacted: redactSandboxDetail(parsed.issues.join("; ")) ?? null,
      })
    }

    const command = parsed.command
    const requestedSteps = command.steps.length
    if (requestedSteps > maxSteps) {
      return reject(turn, started, {
        tool: command.tool,
        code: "protocol",
        requestedSteps,
        draftDigest: null,
        issues: [`${command.tool} has ${requestedSteps} steps; the dry run accepts at most ${maxSteps}`],
        breakCode: "protocol_rejected",
        breakNote: "step budget exceeded",
      })
    }

    const { draft: workingDraft, digest: draftDigest } = readDraft()
    /**
     * Single 层的有效组合（General + Single）。
     *
     * 取到就传组合信封；引擎没吃下（`draftUsed === false`）⇒ 该层**暂不可用**：
     * 退还 COR、不加轮、**不归因模型**（见 `layeredDraft` 的注释）。
     * `null` ⇒ 非 Single 层，按单树语义走。
     */
    let layeredDraft: { general: unknown; single: unknown } | null = null
    try {
      layeredDraft = deps.layeredDraft?.() ?? null
    } catch {
      layeredDraft = null
    }
    const engineDraft: unknown = layeredDraft ?? workingDraft

    if (finalAcceptedTurn !== null) {
      return reject(turn, started, {
        tool: command.tool,
        code: "after_accepted_final",
        requestedSteps,
        draftDigest,
        issues: ["a final plan was already accepted, so the sandbox is closed for this run; the accepted final stands unchanged"],
        breakCode: "after_accepted_final",
        breakNote: `a final was already accepted at turn ${finalAcceptedTurn}`,
      })
    }

    if (callsUsed >= maxCalls) {
      return reject(turn, started, {
        tool: command.tool,
        code: "budget_exhausted",
        requestedSteps,
        draftDigest,
        issues: [`sandbox call budget exhausted (${callsUsed}/${maxCalls}); no further dry runs are available in this run`],
        breakCode: "budget_exhausted",
        breakNote: `${callsUsed}/${maxCalls} sandbox calls already used`,
      })
    }

    /**
     * 判重键 = 请求指纹 **+ 草稿摘要**。
     *
     * 为什么必须带草稿：`draft` 是引擎入参（草稿树影子跑），**同一请求在不同草稿上会
     * 给出不同读数**——"失败 → 改稿 → 重跑同一请求"正是修错回合唯一有意义的闭环
     * （父线要计真修复，靠的就是这一步）。只按请求判重会把这条闭环拦死，让模型只能
     * 换请求才能再问，等于强迫它改问题而不是改稿。
     *
     * 反过来，"同一请求 + 同一草稿"确实零新信息（确定性引擎 ⇒ 逐字节相同读数），
     * 才该拒。
     */
    const requestKey = requestKeyOf(command)
    const callKey = `${requestKey}#${draftDigest ?? "no-draft"}`
    if (seenRequests.has(callKey)) {
      return reject(turn, started, {
        tool: command.tool,
        code: "repeated_request",
        requestedSteps,
        draftDigest,
        issues: ["this exact request was already executed against this same draft; the sandbox is deterministic, so an identical pair returns the identical reading. Change the draft (that is the point of a correction round) or change which sequence you want checked"],
        breakCode: "repeated_request",
        breakNote: "identical request on an unchanged draft; it carries no new information",
      })
    }

    // 修复序列诊断（**只记不断**）：先 line 后 opening 说明跳过了起手校验。
    if (command.tool === "simulate_line" && toolCalls.dry_run_opening === 0) {
      pushBreak(turn, "line_before_opening", "simulate_line executed before any dry_run_opening")
    }
    if (lastAcceptedDraftDigest !== null && draftDigest !== null && lastAcceptedDraftDigest === draftDigest) {
      pushBreak(turn, "draft_unchanged", "an accepted dry run was followed by another call with an unchanged draft")
    }

    if (engineDraft === undefined) {
      return reject(turn, started, {
        tool: command.tool,
        code: "draft_unavailable",
        requestedSteps,
        draftDigest,
        issues: ["no draft tree has been submitted yet. Submit a complete draft first, then call the sandbox on that draft; nothing was executed and no COR was spent"],
        breakCode: "unavailable",
        breakNote: "sandbox called before a draft existed; the engine was not invoked",
        detailRedacted: "draft_unavailable: submit a complete draft before dry_run_opening",
      })
    }

    let result: V3RuleSandboxResult
    try {
      const engine = deps.engine ?? await resolveV3RuleSandboxEngine()
      result = await engine({
        deckCode: deps.deckCode,
        gameVersion: deps.gameVersion,
        draft: engineDraft,
        request: {
          tool: command.tool,
          ...(command.tool === "dry_run_opening" ? { opening: command.steps } : { line: command.steps }),
          ownHand: command.ownHand,
          ownDice: command.ownDice,
          rounds: command.rounds,
          // V4 声明盘面（中盘转换 / 斩杀）：只在命令真的带着它时透传，缺省不出现
          ...(command.scenario !== undefined ? { scenario: command.scenario } : {}),
        },
      })
    } catch (error) {
      return reject(turn, started, {
        tool: command.tool,
        code: "engine_error",
        requestedSteps,
        draftDigest,
        issues: ["the rule sandbox failed to execute this request; nothing was learned and no call was spent. Do not retry the identical request — correct the command or proceed without it"],
        breakCode: "engine_error",
        breakNote: error instanceof Error ? error.name : "non-error throw",
        detailRedacted: redactSandboxDetail(error instanceof Error ? error.message : String(error)) ?? null,
      })
    }

    /**
     * Single 层自验证：我们把 `{general, single}` 组合喂下去了，但引擎回 `draftUsed=false`
     * ⇒ 这版内核没吃下组合（或组合形状不合它的判据）。
     *
     * 这时**不能**把读数当真回注（它会退化成"只验线"，而模型以为验了整棵树），也**不能**
     * 报成模型的错（命令是合法的）。正确处理 = `unavailable`：退还 COR、不加轮、明说
     * "这一层暂时验不了，别把它当你的问题"。
     */
    if (layeredDraft !== null && (result as { draftUsed?: unknown }).draftUsed === false) {
      return reject(turn, started, {
        tool: command.tool,
        code: "unavailable",
        requestedSteps,
        draftDigest,
        issues: [
          "this layer's effective General + Single combination could not be loaded by the sandbox kernel, so the draft tree was NOT evaluated (only the bare line could have been). No call was spent and this is not your plan being wrong.",
          "Submit draft / final as usual; if you need a reading for this layer, re-check the line only and treat it as legality/cost evidence, not as a whole-tree check",
        ],
        breakCode: "unavailable",
        breakNote: "layered general+single draft was not loaded by the kernel (draftUsed=false)",
      })
    }

    // 受理：消耗 COR、记检查点、回注受限但真实的公开读数
    callsUsed += 1
    toolCalls[command.tool] += 1
    seenRequests.add(callKey)
    accepted += 1
    const publicResult = projectV3SandboxResult(result, {
      requestedSteps,
      rounds: command.rounds,
      maxPublicSteps,
      tool: command.tool,
      v4Scenarios,
    })
    const record: V3SandboxCallRecord = {
      seq,
      turn,
      tool: command.tool,
      scenario: requestKey,
      // 逐拍判定：受限三格，来自**已投影**的公开读数（与模型看到的一致，审计可复算）
      steps: publicResult.steps.map((step) => ({ index: step.index, ok: step.ok, code: step.ok ? null : step.code })),
      accepted: true,
      code: publicResult.failureCode,
      requestedSteps,
      reportedSteps: publicResult.steps.length,
      firstFailureIndex: publicResult.firstFailureIndex,
      detailRedacted: engineDetailOf(result) ?? null,
      draftDigest,
      wallMs: Math.max(0, now() - started),
    }
    records.push(record)
    checkpoints.push({
      seq,
      turn,
      tool: command.tool,
      draftDigest,
      callsUsed,
      callsLeft: Math.max(0, maxCalls - callsUsed),
      firstFailureIndex: publicResult.firstFailureIndex,
      failureCode: publicResult.failureCode,
    })
    lastAcceptedDraftDigest = draftDigest
    return {
      ok: true,
      feedback: formatV3SandboxFeedback(publicResult, { used: callsUsed, max: maxCalls }),
      record,
    }
  }

  return {
    apply,
    markFinalAccepted: (turn: number) => {
      finalAcceptedTurn = Number.isInteger(turn) && turn > 0 ? turn : 0
    },
    maxCalls,
    probMaxCalls,
    telemetryMaxCalls,
    snapshot: () => {
      const recordsCopy = records.map((record) => ({ ...record, steps: record.steps.map((step) => ({ ...step })) }))
      return {
        schema: "v3-sandbox-correction/1",
        maxCalls,
        callsUsed,
        accepted,
        rejected,
        toolCalls: { ...toolCalls },
        ...(probToolsEnabled
          ? {
              probMaxCalls,
              probCallsUsed,
              probToolCalls: { ...probToolCalls },
            }
          : {}),
        ...(telemetryToolsEnabled
          ? {
              telemetryMaxCalls,
              telemetryCallsUsed,
              telemetryToolCalls: { ...telemetryToolCalls },
            }
          : {}),
        records: recordsCopy,
        breaks: breaks.map((entry) => ({ ...entry })),
        checkpoints: checkpoints.map((entry) => ({ ...entry })),
        repairAudit: auditV3SandboxRepairs(recordsCopy),
      }
    },
  }
}

/** 工作稿摘要（sha256 前 32 hex；取不到 = null）。只做指纹，不解析语义。 */
export function digestOf(value: unknown): string | null {
  try {
    return createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex").slice(0, 32)
  } catch {
    return null
  }
}

// ── 真修复审计（离线审计 与 算子旁档 共用同一判据）──────────────────────────

/** 一次"改稿后重查同一拍"的修复回合 */
export interface V3SandboxRepairEpisode {
  scenario: string
  tool: V3SandboxTool | null
  /** 首次失败的那次调用序号 */
  failedSeq: number
  failedStepIndex: number
  failedCode: string
  failedDraftDigest: string | null
  /** 改稿后同场景重跑、同一拍转为通过的那次调用序号 */
  repairedSeq: number
  repairedDraftDigest: string | null
}

/** 同场景重跑但**没有**修好的配对（审计要看得出"跑了没修"） */
export interface V3SandboxUnresolvedEpisode {
  scenario: string
  failedSeq: number
  failedStepIndex: number
  failedCode: string
  lastSeq: number
  lastDraftDigest: string | null
  /** 重跑过几次（同场景已执行调用数 - 1） */
  reruns: number
}

/** 真修复审计结果（schema 变更 = 口径断点） */
export interface V3SandboxRepairAudit {
  schema: "v3-sandbox-repair-audit/1"
  /** 实际执行过的调用数（被拒的不算） */
  executed: number
  /** 同场景重跑过的场景数（= 可判修复的分母） */
  rerunScenarios: number
  /** **真修复**次数：同场景首败（非 engine_limit）→ 改稿 → 同一拍转通过 */
  repaired: number
  /** 同场景重跑但仍未修好的场景数 */
  unresolved: number
  episodes: V3SandboxRepairEpisode[]
  unresolvedEpisodes: V3SandboxUnresolvedEpisode[]
  /** 口径说明（审计报告直接引用；避免把"重跑通过"误读成"修复"） */
  rule: string
}

/** 引擎自身限制码：它不代表计划错，因此**不得**作为修复回合的起点 */
const NON_REPAIRABLE_CODES: ReadonlySet<string> = new Set(["engine_limit"])

/**
 * 真修复审计（纯函数：只吃 `records`，不读盘、不碰训练目录）。
 *
 * 判据（三条同时成立才计一次修复）：
 * 1. **实际执行**：两次调用都是 `accepted`（被拒的调用没有读数，不参与）；
 * 2. **同场景**：`scenario` 相等（工具 + 步序 + 自方假设；**不含草稿**）；
 * 3. **先败后过**：前一次在某一拍失败且原因码**不是** `engine_limit`，后一次
 *    **同一拍**转为通过，且两次的工作稿摘要**不同**（草稿确实改过——同一棵树重跑
 *    通过不算修复，那只是不确定性）。
 *
 * 每次失败最多配对一次（先到先配）；`COR = 2` 正好给出"一败一修"的最小闭环。
 * 本函数只看记录数组，**不接收任何目录/路径**：审计侧不得把训练目录传进来。
 */
export function auditV3SandboxRepairs(records: readonly V3SandboxCallRecord[]): V3SandboxRepairAudit {
  const executed = records.filter((record) => record.accepted && record.scenario !== "" && record.pool !== "prob" && record.pool !== "telemetry")
  const byScenario = new Map<string, V3SandboxCallRecord[]>()
  for (const record of executed) {
    const bucket = byScenario.get(record.scenario)
    if (bucket === undefined) byScenario.set(record.scenario, [record])
    else bucket.push(record)
  }
  const episodes: V3SandboxRepairEpisode[] = []
  const unresolvedEpisodes: V3SandboxUnresolvedEpisode[] = []
  let rerunScenarios = 0
  for (const [scenario, bucket] of byScenario) {
    if (bucket.length < 2) continue
    rerunScenarios += 1
    const used = new Set<number>()
    for (let i = 0; i < bucket.length; i++) {
      const failed = bucket[i]!
      if (used.has(failed.seq)) continue
      const failedStep = failed.steps.find((step) => !step.ok) ?? null
      if (failedStep === null) continue
      if (failedStep.code !== null && NON_REPAIRABLE_CODES.has(failedStep.code)) continue
      // 找后续同场景、同一拍转为通过、且草稿确实改过的调用
      const repaired = bucket.slice(i + 1).find((later) => later.seq !== failed.seq
        && !used.has(later.seq)
        && later.draftDigest !== failed.draftDigest
        && later.steps.some((step) => step.index === failedStep.index && step.ok))
      if (repaired !== undefined) {
        used.add(failed.seq)
        used.add(repaired.seq)
        episodes.push({
          scenario,
          tool: failed.tool === "dry_run_opening" || failed.tool === "simulate_line" ? failed.tool : null,
          failedSeq: failed.seq,
          failedStepIndex: failedStep.index,
          failedCode: failedStep.code ?? "unclassified",
          failedDraftDigest: failed.draftDigest,
          repairedSeq: repaired.seq,
          repairedDraftDigest: repaired.draftDigest,
        })
      } else {
        const last = bucket[bucket.length - 1]!
        unresolvedEpisodes.push({
          scenario,
          failedSeq: failed.seq,
          failedStepIndex: failedStep.index,
          failedCode: failedStep.code ?? "unclassified",
          lastSeq: last.seq,
          lastDraftDigest: last.draftDigest,
          reruns: bucket.length - 1,
        })
      }
    }
  }
  return {
    schema: "v3-sandbox-repair-audit/1",
    executed: executed.length,
    rerunScenarios,
    repaired: episodes.length,
    unresolved: unresolvedEpisodes.length,
    episodes,
    unresolvedEpisodes,
    rule: "a repair counts only when an actually executed call (accepted) failed a step with a code other than engine_limit, and a later call of the SAME scenario (tool + step sequence + ownHand/ownDice/rounds, draft excluded) turned that same step to ok with a DIFFERENT draft digest; a rerun on an unchanged draft is not a repair",
  }
}

/** 请求指纹（工具 + 有序动作序列 + 声明的手牌/骰面/回合）；用于重复请求检测 */
function requestKeyOf(command: V3SandboxCommand): string {
  return JSON.stringify([
    command.tool,
    command.steps.map((step) => [
      step.action_case,
      step.skill_type ?? null,
      step.skill_def_id ?? null,
      step.card_def_id ?? null,
      step.target ?? null,
      step.card_tag ?? null,
      step.damage_min ?? null,
      step.kills ?? null,
      step.discard ?? null,
    ]),
    [...command.ownHand],
    [...command.ownDice],
    command.rounds,
  ])
}

/** 从引擎读数里取首个 detail（脱敏截断；本地诊断用） */
function engineDetailOf(result: V3RuleSandboxResult): string | null {
  const failureDetail = (result as { failure?: { detail?: unknown } }).failure?.detail
  const fromFailure = redactSandboxDetail(failureDetail)
  if (fromFailure !== undefined) return fromFailure
  for (const step of result.steps) {
    if (step.ok) continue
    const redacted = redactSandboxDetail((step as { detail?: unknown }).detail)
    if (redacted !== undefined) return redacted
  }
  return null
}

/** 尽力从原始命令里取工具名（协议拒收时也可能拿到，用于归因） */
function toolNameOfRaw(raw: unknown, allowProb: boolean, allowTelemetry = false): V3SandboxAnyTool | null {
  if (!isPlainObject(raw)) return null
  if (raw.tool === "dry_run_opening" || raw.tool === "simulate_line") return raw.tool
  if (allowProb && typeof raw.tool === "string" && (V3_PROB_TOOLS as readonly string[]).includes(raw.tool)) {
    return raw.tool as V3SandboxProbTool
  }
  if (allowTelemetry && typeof raw.tool === "string" && (V3_TELEMETRY_TOOLS as readonly string[]).includes(raw.tool)) {
    return raw.tool as V3SandboxTelemetryTool
  }
  return null
}

/** 尽力从原始命令里取请求步数（协议拒收时用于诊断） */
function requestedStepsOfRaw(raw: unknown, maxSteps: number): number {
  if (!isPlainObject(raw)) return 0
  const steps = raw.opening ?? raw.line
  return Array.isArray(steps) ? Math.min(steps.length, maxSteps) : 0
}

// ── 概率计算工具协议解析与格式化 ───────────────────────────────────────────

type ParsedV3ProbCommand =
  | { readonly tool: "calc_dice_feasibility"; readonly input: CalcDiceFeasibilityInput }
  | { readonly tool: "calc_draw_feasibility"; readonly input: CalcDrawFeasibilityInput }
  | { readonly tool: "calc_opp_hold_prob"; readonly input: CalcOppHoldProbInput }

const DICE_PROB_KEYS: ReadonlySet<string> = new Set([
  "action", "tool", "reason", "diceCount", "rerolls", "requirements", "maxTunings", "fixedOmni",
])
const DRAW_PROB_KEYS: ReadonlySet<string> = new Set([
  "action", "tool", "reason", "groups", "combine", "openingDraw", "mulligan", "extraDraws", "poolExcludeDefIds",
])
const OPP_PROB_KEYS: ReadonlySet<string> = new Set([
  "action", "tool", "reason", "targets", "scenarios", "opponentId", "deckCode",
])

export function parseV3ProbCommand(
  raw: unknown,
): { ok: true; command: ParsedV3ProbCommand } | { ok: false; issues: string[] } {
  const issues: string[] = []
  if (!isPlainObject(raw)) return { ok: false, issues: ["probability command must be a JSON object"] }
  if (raw.action !== undefined && raw.action !== "sandbox") {
    issues.push(`sandbox command "action" must be "sandbox" (got ${JSON.stringify(raw.action)})`)
  }
  const tool = raw.tool
  if (tool === "calc_dice_feasibility") {
    const unknown = Object.keys(raw).filter((k) => !DICE_PROB_KEYS.has(k))
    if (unknown.length > 0) issues.push(`unexpected keys for calc_dice_feasibility: ${unknown.join(", ")}`)
    if (!Array.isArray(raw.requirements) || raw.requirements.length === 0 || raw.requirements.length > 3) {
      issues.push("requirements must be an array of 1..3 requirement objects")
    } else {
      raw.requirements.forEach((r, idx) => {
        if (!isPlainObject(r)) {
          issues.push(`requirements[${idx}] must be an object`)
          return
        }
        if (r.kind === "specific") {
          if (typeof r.element !== "string" || !(V3_PROB_DICE_ELEMENTS as readonly string[]).includes(r.element)) {
            issues.push(`requirements[${idx}].element must be one of ${V3_PROB_DICE_ELEMENTS.join("/")}`)
          }
        } else if (r.kind !== "aligned" && r.kind !== "unaligned") {
          issues.push(`requirements[${idx}].kind must be specific, aligned, or unaligned`)
        }
        if (!isPositiveInt(r.count) || r.count > 12) issues.push(`requirements[${idx}].count must be an integer in 1..12`)
      })
    }
    if (issues.length > 0) return { ok: false, issues }
    return {
      ok: true,
      command: {
        tool,
        input: {
          ...(raw.diceCount !== undefined ? { diceCount: raw.diceCount as number } : {}),
          ...(raw.rerolls !== undefined ? { rerolls: raw.rerolls as 0 | 1 | 2 } : {}),
          requirements: raw.requirements as CalcDiceFeasibilityInput["requirements"],
          ...(raw.maxTunings !== undefined ? { maxTunings: raw.maxTunings as number } : {}),
          ...(raw.fixedOmni !== undefined ? { fixedOmni: raw.fixedOmni as number } : {}),
        },
      },
    }
  }
  if (tool === "calc_draw_feasibility") {
    const unknown = Object.keys(raw).filter((k) => !DRAW_PROB_KEYS.has(k))
    if (unknown.length > 0) issues.push(`unexpected keys for calc_draw_feasibility: ${unknown.join(", ")}`)
    if (!Array.isArray(raw.groups) || raw.groups.length === 0 || raw.groups.length > 3) {
      issues.push("groups must be an array of 1..3 group objects ({name, defIds, need})")
    }
    if (raw.mulligan !== undefined && typeof raw.mulligan !== "boolean") {
      issues.push("mulligan must be a boolean")
    }
    if (issues.length > 0) return { ok: false, issues }
    return {
      ok: true,
      command: {
        tool,
        input: {
          groups: raw.groups as CalcDrawFeasibilityInput["groups"],
          ...(raw.combine !== undefined ? { combine: raw.combine as "allOf" | "anyOf" } : {}),
          ...(raw.openingDraw !== undefined ? { openingDraw: raw.openingDraw as number } : {}),
          ...(typeof raw.mulligan === "boolean" ? { mulligan: raw.mulligan } : {}),
          ...(raw.extraDraws !== undefined ? { extraDraws: raw.extraDraws as number } : {}),
          ...(raw.poolExcludeDefIds !== undefined ? { poolExcludeDefIds: raw.poolExcludeDefIds as number[] } : {}),
        },
      },
    }
  }
  if (tool === "calc_opp_hold_prob") {
    const unknown = Object.keys(raw).filter((k) => !OPP_PROB_KEYS.has(k))
    if (unknown.length > 0) issues.push(`unexpected keys for calc_opp_hold_prob: ${unknown.join(", ")}`)
    if (!Array.isArray(raw.targets) || raw.targets.length === 0 || raw.targets.length > 6) {
      issues.push("targets must be an array of 1..6 target objects")
    } else {
      raw.targets.forEach((t, idx) => {
        if (!isPlainObject(t)) {
          issues.push(`targets[${idx}] must be an object`)
          return
        }
        if (t.kind === "card") {
          if (!isPositiveInt(t.defId)) issues.push(`targets[${idx}].defId must be a positive integer`)
        } else if (t.kind === "bucket") {
          if (typeof t.bucket !== "string" || !(V3_PROB_RESPONSE_BUCKETS as readonly string[]).includes(t.bucket)) {
            issues.push(`targets[${idx}].bucket must be one of ${V3_PROB_RESPONSE_BUCKETS.join("/")}`)
          }
        } else {
          issues.push(`targets[${idx}].kind must be card or bucket`)
        }
      })
    }
    if (issues.length > 0) return { ok: false, issues }
    return {
      ok: true,
      command: {
        tool,
        input: {
          targets: raw.targets as CalcOppHoldProbInput["targets"],
          ...(typeof raw.opponentId === "string" && raw.opponentId.length > 0 ? { opponentId: raw.opponentId } : {}),
          ...(typeof raw.deckCode === "string" && raw.deckCode.length > 0 ? { deckCode: raw.deckCode } : {}),
          ...(raw.scenarios !== undefined ? { scenarios: raw.scenarios as CalcOppHoldProbInput["scenarios"] } : {}),
        },
      },
    }
  }
  return { ok: false, issues: [`tool must be one of ${V3_PROB_TOOLS.join(" / ")}`] }
}

function probRequestKeyOf(cmd: ParsedV3ProbCommand): string {
  return JSON.stringify([cmd.tool, cmd.input])
}

function fmtPct(p: number): string {
  return `${(p * 100).toFixed(2)}%`
}

function formatV3ProbRefusal(
  issues: readonly string[],
  budget: { probUsed: number; probMax: number; ruleUsed: number; ruleMax: number },
): string {
  return [
    `Probability calculator command refused (${issues.length} problem(s); nothing was executed and no probCall was spent):`,
    ...issues.map((issue) => `- ${issue}`),
    "Emit a corrected probability command, or continue with draft / final / rule sandbox / request_modules.",
    `Prob calls used: ${budget.probUsed}/${budget.probMax}; Rule sandbox calls used: ${budget.ruleUsed}/${budget.ruleMax}.`,
  ].join("\n")
}

export function formatV3ProbFeedback(
  result: Extract<CalcDiceFeasibilityResult | CalcDrawFeasibilityResult | CalcOppHoldProbResult, { readonly ok: true }>,
  budget: { probUsed: number; probMax: number; ruleUsed: number; ruleMax: number },
): string {
  const lines: string[] = []
  if (result.tool === "calc_dice_feasibility") {
    lines.push(
      `Prob calc_dice_feasibility (${result.modelVersion}; dice=${result.diceCount}, rerolls=${result.rerolls}, fixedOmni=${result.fixedOmni}, totalReq=${result.totalRequiredDice}):`,
      `  pDirect (0 rerolls, 0 tunings): ${fmtPct(result.pDirect)}`,
      `  pAfterReroll (${result.rerolls} reroll(s), 0 tunings): ${fmtPct(result.pAfterReroll)}`,
      `  tuningDist P(tunings <= m): ${result.tuningDist.map((e) => `m=${e.maxTunings}:${fmtPct(e.probability)}`).join(", ")} | E[tunings]=${result.expectedTunings === null ? "n/a" : result.expectedTunings}`,
      `  Policy: ${result.rerollPolicyNote}`,
      `  Basis: ${result.basisNote}`,
    )
  } else if (result.tool === "calc_draw_feasibility") {
    const autoPart = result.autoOpeningDefIds.length > 0 ? `, autoOpening=[${result.autoOpeningDefIds.join(",")}]` : ""
    lines.push(
      `Prob calc_draw_feasibility (${result.modelVersion}; deckSize=${result.deckSize}, openingDraw=${result.openingDraw}${autoPart}, mulligan=${result.mulligan}, extraDraws=${result.extraDraws}, combine=${result.combine}):`,
      `  pBeforeMulligan: ${fmtPct(result.pBeforeMulligan)} | pAfterMulligan: ${fmtPct(result.pAfterMulligan)} | pFinal: ${fmtPct(result.pFinal)}`,
      ...result.marginals.map((m) => `  group "${m.name}" (copies=${m.copiesInDeck}, need=${m.need}): open=${fmtPct(m.pBeforeMulligan)}, final=${fmtPct(m.pFinal)}`),
      ...result.failureBreakdown.map((f) => `  bottleneck "${f.name}": missProb=${fmtPct(f.missProb)}, shareOfTotalFailure=${(f.shareOfTotalFailure * 100).toFixed(1)}%, soleBottleneck=${fmtPct(f.soleBottleneckProb)}`),
      `  Policy: ${result.mulliganPolicyNote}`,
    )
  } else {
    lines.push(`Prob calc_opp_hold_prob (${result.modelVersion}; exact hypergeometric over known opponent deck):`)
    for (const t of result.targets) {
      const zeroTag = t.trueZero ? " [TRUE ZERO: 0 copies in opponent deck]" : ""
      const scText = t.scenarios.map((s) =>
        `${s.label}(unseen=${s.unseen},hand=${s.oppHand},rem=${s.remainingCopies}):holdP=${fmtPct(s.holdP)},field=${s.runtimeFieldP}${s.anyMemberP !== undefined ? `,any=${fmtPct(s.anyMemberP)}` : ""}`,
      ).join(" | ")
      lines.push(`  ${t.kind} ${t.id} (deckCopies=${t.deckCopies})${zeroTag}: ${scText}`)
    }
    lines.push(`  Basis: ${result.basisNote}`)
  }
  lines.push(
    "This is an exact combinatorial calculation over public assumptions, not a measured match win-rate.",
    `Prob calls used: ${budget.probUsed}/${budget.probMax} (${Math.max(0, budget.probMax - budget.probUsed)} left); Rule sandbox calls used: ${budget.ruleUsed}/${budget.ruleMax}.`,
  )
  return lines.join("\n")
}
