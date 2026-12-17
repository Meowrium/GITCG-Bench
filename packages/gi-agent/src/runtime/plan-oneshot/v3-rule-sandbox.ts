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
 * v3-rule-sandbox —— V3-Tool 臂的**确定性规则沙盒**（规则单元测试器，不是策略搜索器）。
 *
 * 上游口径：`docs/records/proposed/architecture/2026-12-04-plan-evolution-v3-pipeline.md`
 * 「推演工具双臂对照设计」；消费侧契约：`cli/v3-sandbox-correction.ts` 的
 * `V3RuleSandboxEngine`（本模块只依赖它的形状）。
 *
 * ## 它回答的一件事
 *
 * 把一段**模型声明的动作序列**（`ActionSpecV1[]`）在**给定手牌与骰面**下、从真实
 * `core.Game` 的 R1 action-start 位置对着**固定空动作木桩**跑 1–2 回合：每一步过不过、
 * 过不了的原因码是什么、**实际**支付了哪几枚骰、双方公开血量 / 能量 / 场上效果怎么变、
 * 草稿树在**同一行动面**上命中了哪条规则。它不做胜率估计、不读对手私有面、不做树搜索。
 *
 * ## 入口
 *
 * ```ts
 * runV3RuleSandbox({ deckCode, gameVersion, draft, request })
 * request = {
 *   tool: "dry_run_opening" | "simulate_line",
 *   opening?: ActionSpecV1[],   // dry_run_opening 的起手序列
 *   line?: ActionSpecV1[],      // simulate_line 的声明线
 *   ownHand: number[],          // 己方手牌 defId（必填：不替模型假设手牌）
 *   ownDice: number[],          // 己方骰面（DiceType 1..8；必填：不替模型假设骰运）
 *   rounds?: 1 | 2,             // 干跑回合上界（缺省 1）
 * }
 * ```
 *
 * 返回 `{ tool, ok, steps, failure? }`；逐步字段见 `V3RuleSandboxStepResult`。
 *
 * ## 模型可见白名单（**唯一口径**，逐字对齐消费侧 `projectV3SandboxResult`）
 *
 * `steps[]` 只有这些键能到模型上下文：
 * `index` / `action` / `ok` / `code` / `paidDice` / `before` / `after` /
 * `ruleKey` / `intentKey` / `scriptKey` / `thenMiss` / `checkpointFail`；
 * `before` / `after` 只有 `hp` / `energy` / `oppHp` / `oppEnergy` / `effects` 能到模型。
 * `ok = true` 时消费侧把 `code` 抹成 null ⇒ 原因码只在失败步可见。
 *
 * 以下键是**本地诊断**（当前投影不回注模型；要让模型看到必须先改消费侧白名单）：
 * `detail`、`executed`、`expectedAction`、`chosenAction`、`diverged`、`requiredCost`、
 * `energyPaid`、`snapshot.dice`、`snapshot.activeDefId`、`snapshot.round`、`thenMissKeys`、
 * `checkpointFailKeys`、`r1EndDice`、`r1EndEnergy`、`r1EndAt`。
 *
 * ## 九条纪律（都有用例钉住）
 *
 * 1. **单一干跑 + 影子归因**：只跑**一局**。同一局里把真实引擎的 `notify` 与 `action`
 *    RPC **原样**喂给 `PlanPlayerIO`（影子臂），取它那次调用的真实 `chosenActionIndex`
 *    与该次产生的 trace 条目。**不**跑第二局再按下标 zip —— 两条独立轨迹的动作一旦
 *    不同，同一拍的规则 / 抢占就不可比，按下标对齐等于伪造归因。
 * 2. **归因只取生产 trace**：`ruleKey` / `intentKey` / `scriptKey` 取影子臂该次调用的
 *    `matchedRule` / `intent` / `script`；`thenMiss` 只取该条目的 `thenMiss` 数组非空；
 *    `checkpointFail` 只取该条目的脚本事件（`checkpoint_fail`）。**不**用
 *    `fallbackUsed` / `matchedRule === null` 冒充这两项。
 * 3. **首发按真实 opening 规则**：R1 action-start 状态由真实 `core.Game` 初态**不可变
 *    构造**（手牌 / 骰面来自请求，phase=action、round=1、currentTurn=0），然后调
 *    `PlanPlayerIO` 的 `chooseActive`（生产开局路径）拿到真正的首发并落到状态上——
 *    不是默认取牌表第一个角色。
 * 4. **支付是真实支付**：每步回给引擎的 `usedDice` 取该候选 `requiredCost` 与**牌面
 *    实际骰**（优先引擎算好的 `autoSelectedDice`，并用 `@gi-tcg/utils` 的 `checkDice`
 *    复核），含异色 / `ALIGNED` / 充能语义；**绝不**凭空填万能骰。`paidDice` = 回给
 *    引擎的那一份 `usedDice`（不是前后净差）。
 * 5. **不假成功、不假失败**：声明步走不通 ⇒ 该步 `ok=false` + 原因码，并**停止**推进
 *    （后面的步不判、不编造步）；序列走完 / 回合上界到 ⇒ 只报真正尝试过的步，绝不把
 *    没执行到的步写成失败。
 * 6. **固定木桩**：对手恒为同一副牌的空动作木桩（每个动作相位直接 `declareEnd`）；
 *    请求里即使出现 `opponentDeckCode` 也**从不使用**；不读对手隐藏手牌 / 冻结树 / 胜率。
 * 7. **请求面闭集**：键名白名单 + 数值范围；读文件 / 读任意状态 / 抽搜索 / 估胜率的
 *    键名**点名拒**；`rounds ∈ {1, 2}`。
 * 8. **手牌只能来自自己的牌表**：`ownHand` 的 defId 必须在 `deckCode` 解出的牌表里，
 *    且多重集不超过携带张数（不许凭空造牌）。
 * 9. **生产必须走真引擎**：缺省即真 `Game` + 生产 `PlanPlayerIO` + 生产匹配器
 *    `candidateMatchesSpec`；`runner` 注入口只给离线单测用，返回值同样过形状校验。
 *
 * ## 已知的位置缺陷（构造 R1 action-start 的代价，读了才知道边界）
 *
 * - 不跑 `initHands` / `onBattleBegin` / `onActionPhase` 事件：只能靠它们生效的卡面 /
 *   天赋在这里不会触发；
 * - 骰面是请求给的（不是 roll 出来的）⇒ 不含骰运；R2 的骰面才由引擎按固定种子 roll；
 * - `currentTurn` 固定 0（本侧 R1 先手）。
 *
 * ## 回合边界审计（`r1EndDice` / `r1EndEnergy`）
 *
 * 结算点固定为「R1 action 相位收束、**尚未**进入 end 相位」：该点骰子没有被弃、没有补摸
 * 2 张、没有触发 `onEndPhase` / `onRoundEnd`。它是引擎自己的相位暂停点
 * （`phase === "end" && roundNumber === 1`），不是沙盒估出来的。整局没有走到这个边界
 * （首步就断 / 更早就截断 / R1 内终局）⇒ 两个键**整个省略**，不报数字。
 * `r1EndDice` = 该点己方持有的骰面（引擎顺序）；`r1EndEnergy` = 该点己方每个角色的
 * `{ characterDefId, energy }`（出战序）。
 */

import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  Game,
  StateSymbol,
  VERSIONS,
  deriveGameSeeds,
  exposeState,
  getVersionBehavior,
  type CharacterState,
  type DeckConfig,
  type EntityDefinition,
  type EntityState,
  type GameData,
  type GameState,
  type PlayerIO,
  type PlayerState,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DiceType, createRpcRequest } from "@gi-tcg/typings"
import { checkDice } from "@gi-tcg/utils"
import {
  buildSkillTypeIndex,
  candidateMatchesSpec,
  type ActionMatchContext,
  type RpcAction,
} from "./action-match.js"
import type { ActionSpecV1 } from "./game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "./game-plan-v2.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import { formatRuleKey } from "./rule-key.js"
import type { PlanTraceEntry } from "./trace.js"

// ── 常量 ──────────────────────────────────────────────────────────────────

/** 沙盒读数的口径版本（改动请求 / 逐步字段语义即断点） */
export const V3_RULE_SANDBOX_SCHEMA_VERSION = "v3-rule-sandbox/1" as const

/** 两个工具（闭集；与消费侧 `V3_SANDBOX_TOOLS` 同词） */
export const V3_RULE_SANDBOX_TOOLS = ["dry_run_opening", "simulate_line"] as const
export type V3RuleSandboxTool = (typeof V3_RULE_SANDBOX_TOOLS)[number]

/** 干跑回合数上界：沙盒是单元测试器，不是对局模拟器 */
export const V3_RULE_SANDBOX_MAX_ROUNDS = 2

/** 单次请求的步数上限（与消费侧 `V3_SANDBOX_MAX_STEPS` 同值） */
export const V3_RULE_SANDBOX_MAX_STEPS = 8

/** 沙盒固定原始种子（**不是**评测种子池的一部分：沙盒只用于修错，不进证据） */
export const V3_RULE_SANDBOX_SEED = 20261204

/** 手牌张数上界（引擎 `maxHandsCount` 同为 10） */
export const V3_RULE_SANDBOX_MAX_HAND = 10

/** 骰数上界（引擎 `maxDiceCount` 同为 16） */
export const V3_RULE_SANDBOX_MAX_DICE = 16

/** 公开效果短令牌上限（与消费侧 `V3_SANDBOX_MAX_EFFECTS` 同值） */
export const V3_RULE_SANDBOX_MAX_EFFECTS = 6

/**
 * 声明盘面（scenario）的回合上界（V4：中盘转换 / 斩杀场景）。
 *
 * 提案阶段三要求沙盒能覆盖「中盘转化与斩杀」，而旧沙盒**固定**在 R1 action-start
 * （`round = 1`、对手满血）。中盘换轴要 `round >= 2` 才能让 `entry_when` 里的
 * `round >= 2` 类条件成立；斩杀要对手出战角色残血。两者都只需要**公开读数**
 * （回合数 / 双方角色 HP 与充能），因此扩展为一组声明值而不是新工具：
 *
 * - 只改公开数值，**不造牌、不给隐藏信息**（对手手牌/牌库仍不可见，木桩仍是空动作）；
 * - 上界 15 与引擎常见对局长度同量级；超出即拒（不截断，避免"配了却没生效"）。
 */
export const V3_RULE_SANDBOX_MAX_SCENARIO_ROUND = 15

/** 声明盘面的角色数上限（双方各自最多 4 名角色） */
export const V3_RULE_SANDBOX_MAX_SCENARIO_CHARACTERS = 4

/**
 * 请求面**明令禁止**的键名：读文件、读任意状态、抽搜索、估胜率。
 *
 * 逐一点名而不是靠"未知键"泛化，是为了让拒绝理由直接告诉模型边界在哪
 * （"沙盒不读文件"比"未知键"更像一条规则）。
 */
export const V3_RULE_SANDBOX_FORBIDDEN_KEYS: Readonly<Record<string, string>> = {
  path: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  file: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  files: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  filePath: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  dir: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  cwd: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  root: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  read: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  readFile: "沙盒不读文件系统：只接受手牌 / 骰面 / 动作线",
  require: "沙盒不执行代码：只接受手牌 / 骰面 / 动作线",
  eval: "沙盒不执行代码：只接受手牌 / 骰面 / 动作线",
  script: "沙盒不执行代码：只接受手牌 / 骰面 / 动作线",
  state: "沙盒不接受外部状态注入：起始状态由牌表与手牌机械构造",
  gameState: "沙盒不接受外部状态注入：起始状态由牌表与手牌机械构造",
  snapshot: "沙盒不接受外部状态注入：起始状态由牌表与手牌机械构造",
  history: "沙盒不接受外部状态注入：起始状态由牌表与手牌机械构造",
  opponentHand: "沙盒不读对手私有面：对手固定为空动作木桩",
  opponentDeck: "沙盒不读对手私有面：对手固定为空动作木桩",
  opponentPlan: "沙盒不读对手私有面：对手固定为空动作木桩",
  opponent: "沙盒不读对手私有面：对手固定为空动作木桩",
  oracle: "沙盒不做胜率估值：只报引擎事实",
  winRate: "沙盒不做胜率估值：只报引擎事实",
  winrate: "沙盒不做胜率估值：只报引擎事实",
  search: "沙盒不做树搜索：只做单线规则结算",
  mcts: "沙盒不做树搜索：只做单线规则结算",
  ismcts: "沙盒不做树搜索：只做单线规则结算",
  budget: "沙盒不读预算 / 证据面：只报引擎事实",
  planEval: "沙盒不读离线评测产物：只报引擎事实",
  metrics: "沙盒不读指标读数：只报引擎事实",
  env: "沙盒不读进程环境：只接受手牌 / 骰面 / 动作线",
  process: "沙盒不读进程环境：只接受手牌 / 骰面 / 动作线",
}

/**
 * 允许的请求键（闭集）。
 *
 * `action` / `reason` / `opponentDeckCode` / `opponent_deck_code` 只为兼容协议信封与
 * 旧客户端而接受，**从不使用**（对手固定木桩；理由只进本地诊断）。
 */
const SANDBOX_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "action",
  "tool",
  "opening",
  "line",
  "ownHand",
  "ownDice",
  "rounds",
  "reason",
  "opponentDeckCode",
  "opponent_deck_code",
  // V4 场景（中盘转换 / 斩杀）：只含公开盘面声明。消费侧在 V4 opt-in 之外**不会**
  // 放行这个键（`parseV3SandboxCommand` 的键闭集是另一层，见 cli/v3-sandbox-correction.ts）
  "scenario",
])

/** 单步允许的键（与消费侧 `ACTION_SPEC_KEYS` 同一闭集） */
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

const ACTION_CASES: ReadonlySet<string> = new Set([
  "useSkill",
  "playCard",
  "switchActive",
  "declareEnd",
  "elementalTuning",
])

const SKILL_TYPES: ReadonlySet<string> = new Set(["normal_attack", "elemental_skill", "burst"])

/**
 * 合法骰面 = 1..8（七元素 + 万能）。
 *
 * 不用 `Object.values(DiceType)`：那个联合里还混着 `Aligned` / `Energy` / `Legend`
 * 这类**需求类型**哨兵（数值上与 8 / 9 / 10 重叠），当骰面用等于接受引擎不认的值。
 */
const SANDBOX_DICE_FACES: ReadonlySet<number> = new Set([
  DiceType.Cryo,
  DiceType.Hydro,
  DiceType.Pyro,
  DiceType.Electro,
  DiceType.Anemo,
  DiceType.Geo,
  DiceType.Dendro,
  DiceType.Omni,
] as unknown as number[])

/** 生产 V3 臂的键面形态：与 `--evolution-v3` 批跑同一套分层意图键 */
const SANDBOX_EVOLUTION_V3 = true

// ── 错误 ──────────────────────────────────────────────────────────────────

export type V3RuleSandboxErrorCode =
  /** 请求形状 / 范围不合法 */
  | "invalid-request"
  /** 请求是攻击载荷（读文件 / 读状态 / 抽搜索 / 非法轮数） */
  | "request-refused"
  /** 牌表解不出 */
  | "invalid-deck"
  /** 真引擎构造不起来（不支持的版本、数据缺失） */
  | "engine-unavailable"
  /** 引擎执行期失败 */
  | "engine-failed"

export class V3RuleSandboxError extends Error {
  readonly code: V3RuleSandboxErrorCode
  readonly issues: readonly string[]

  constructor(
    code: V3RuleSandboxErrorCode,
    message: string,
    options: { issues?: readonly string[], cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = "V3RuleSandboxError"
    this.code = code
    this.issues = options.issues ?? []
  }
}

// ── 请求 / 结果类型（与消费侧引擎契约对齐） ────────────────────────────────

/**
 * 一侧的**公开**盘面声明（V4 场景用）。取值只有 HP / 充能 —— 这两项在玩家视角里本来就是
 * 公开读数（`opponent.active.hp` / `*.energy` 已在 `fields.ts` 的字段白名单里），
 * 因此声明它们不越"零全知"边界；手牌 / 牌库 / 顺序一概不可声明。
 */
export interface V3RuleSandboxBoardDeclaration {
  readonly hp?: readonly number[]
  readonly energy?: readonly number[]
}

/**
 * 声明盘面（V4 场景：中盘转换 / 斩杀）。
 *
 * 三个键都只影响**干跑起点**，不改变干跑机制（仍是同一局、同一木桩、同一影子归因）：
 * - `round`：把起点的回合数改到 `>= 2`，让 `round >= 2` 的 `entry_when` 成立 ⇒ 能验
 *   "我的中盘 convert 轴到底有没有被激活"；
 * - `own`：己方角色 HP / 充能（充能不够就够不到元素爆发）；
 * - `opponentPublic`：对手角色 HP / 充能 + 谁是出战角色 ⇒ 能验"这条线能不能把我残血的
 *   对手打死"。
 *
 * 缺省（整个键不出现）⇒ 与改动前逐字节等价（R1 action-start + 满血双方）。
 */
export interface V3RuleSandboxScenario {
  /** 干跑起点的回合数（1..`V3_RULE_SANDBOX_MAX_SCENARIO_ROUND`；缺省 1） */
  readonly round?: number
  readonly own?: V3RuleSandboxBoardDeclaration
  /** 对手**公开**盘面（不是 `opponent` 私有面：那个键仍在禁止名单里） */
  readonly opponentPublic?: V3RuleSandboxBoardDeclaration & { readonly activeIndex?: number }
}

/** 一次沙盒请求 */
export interface V3RuleSandboxRequest {
  readonly tool: V3RuleSandboxTool
  /** `tool = "dry_run_opening"` 的起手序列 */
  readonly opening?: readonly ActionSpecV1[]
  /** `tool = "simulate_line"` 的声明线 */
  readonly line?: readonly ActionSpecV1[]
  /** 己方手牌 defId（必填） */
  readonly ownHand: readonly number[]
  /** 己方骰面（`DiceType` 值 1..8；必填） */
  readonly ownDice: readonly number[]
  /** 干跑回合上界（1–2，缺省 1） */
  readonly rounds: 1 | 2
  /**
   * 声明盘面（V4 场景；只由消费侧在 V4 opt-in 时透传）。
   * 整个键缺席 ⇒ 旧行为（R1 action-start + 双方满血）。
   */
  readonly scenario?: V3RuleSandboxScenario
  /** 模型自述目的（只进本地诊断，不回注） */
  readonly reason?: string
}

/**
 * 公开盘面快照。
 *
 * 模型可见 = `hp` / `energy` / `oppHp` / `oppEnergy` / `effects`（消费侧
 * `projectSnapshot` 白名单）；`dice` / `activeDefId` / `round` 是**本地诊断**字段。
 *
 * - `hp` / `energy`：己方角色（出战序）当前生命 / 充能；
 * - `oppHp` / `oppEnergy`：木桩角色的公开读数；
 * - `effects`：场上效果短令牌（`status:<defId>` / `support:<defId>` / `summon:<defId>`，
 *   己方在前，封顶 `V3_RULE_SANDBOX_MAX_EFFECTS` 条）；
 * - `dice`：己方当前骰面（诊断：模型可见面没有这一格，见文件头「模型可见白名单」）。
 */
export interface V3RuleSandboxSnapshot {
  readonly hp: readonly number[]
  readonly energy: readonly number[]
  readonly oppHp: readonly number[]
  readonly oppEnergy: readonly number[]
  readonly effects: readonly string[]
  /** 本地诊断：己方骰面（模型可见面没有这一格） */
  readonly dice: readonly number[]
  /** 本地诊断：己方出战角色 defId */
  readonly activeDefId: number | null
  /** 本地诊断：该快照的回合数 */
  readonly round: number
}

/** 一步读数：公开事实 + 归因 + 本地诊断 */
export interface V3RuleSandboxStepResult {
  /** 在本结果 `steps` 数组里的位置（`dry_run_opening` 的 index 0 = 开局选人那一步） */
  readonly index: number
  /** 该步所在的回合数（引擎读数） */
  readonly round: number
  /** 该步声明的动作（`action_case` 或 `action_case:目标`，与请求那一步逐字对应） */
  readonly action: string
  /** 该步是否真的在那一刻合法**并被引擎接受执行** */
  readonly ok: boolean
  /** 走不通的原因码（`ok = true` 时省略；闭集见 `verdictOf` 注释） */
  readonly code?: string
  /** 原因说明（**只进本地诊断**，投影会丢弃） */
  readonly detail?: string
  /**
   * 本步**实际支付**的骰面 = 回给引擎的那一份 `usedDice`。
   *
   * 取数 = 该候选 `requiredCost` 对照牌面实际骰（含异色 / `ALIGNED` / 充能语义），
   * 优先用引擎自己算好的 `autoSelectedDice` 并用 `checkDice` 复核；**不是**前后净差
   * （打牌会返骰、调和会补骰）。步没执行 ⇒ 空数组。
   * `elementalTuning` 的 `usedDice` 是**被转换的那一枚**（引擎语义：不净消耗）。
   */
  readonly paidDice: readonly number[]
  /** 本步开始时的公开盘面（= 该决策点的权威状态） */
  readonly before: V3RuleSandboxSnapshot
  /** 本步结算完成后的公开盘面（= 该动作后的相位暂停点） */
  readonly after: V3RuleSandboxSnapshot
  /** 草稿树在**同一行动面**命中的规则键（无命中 ⇒ null；不写"其它轨迹"的键） */
  readonly ruleKey: string | null
  /** 命中的意图（`intent:<id>`；非意图局部 ⇒ null） */
  readonly intentKey: string | null
  /** 命中的脚本步（`script:<k>`；该拍无脚本事件 ⇒ null） */
  readonly scriptKey: string | null
  /** 该拍生产 trace 的 `thenMiss` 非空（when 全真但 then 零命中） */
  readonly thenMiss: boolean
  /** 该拍生产 trace 的脚本事件含 `checkpoint_fail` */
  readonly checkpointFail: boolean
  /** 本地诊断：引擎是否真的执行了本步（false = 只判定不执行） */
  readonly executed: boolean
  /** 本地诊断：影子臂在同一行动面的选择（`action_case:目标`） */
  readonly expectedAction: string | null
  /** 本地诊断：本步实际提交给引擎的动作（`ok = false` 时 = null） */
  readonly chosenAction: string | null
  /** 本地诊断：声明动作与影子臂选择是否分歧（分歧不判失败：工具就是用来试别的线） */
  readonly diverged: boolean
  /** 本地诊断：被选中候选的 `requiredCost` 原样读数 */
  readonly requiredCost: readonly { readonly type: number, readonly count: number }[]
  /** 本地诊断：本步的充能消耗（`requiredCost` 里 `ENERGY` 项之和） */
  readonly energyPaid: number
  // ── 派生别名（诊断面；由上面的权威读数直接推出，**不**改变任何判定） ────────
  /**
   * 本步的骰费数量（= 被选中候选 `requiredCost` 里除 `ENERGY` 外之和）。
   *
   * 与 `paidDice` 的关系：`paidDice` 是**哪几枚骰**，本键是**几枚**。两者同源。
   * 调和（`elementalTuning`）的骰费为 0（引擎先扣 1 枚再补 1 枚，不是净消耗）。
   */
  readonly usedDice: number
  /** @deprecated 诊断别名：`before.dice.length` */
  readonly diceBefore: number
  /** @deprecated 诊断别名：`after.dice.length` */
  readonly diceAfter: number
  /** @deprecated 诊断别名：`before.hp` 之和 */
  readonly selfHpBefore: number
  /** @deprecated 诊断别名：`after.hp` 之和 */
  readonly selfHpAfter: number
  /** @deprecated 诊断别名：`before.oppHp` 之和 */
  readonly oppHpBefore: number
  /** @deprecated 诊断别名：`after.oppHp` 之和 */
  readonly oppHpAfter: number
  /** @deprecated 诊断别名：`before` 时点出战角色充能 */
  readonly energyBefore: number | null
  /** @deprecated 诊断别名：`after` 时点出战角色充能 */
  readonly energyAfter: number | null
  /** @deprecated 诊断别名 = `ruleKey` */
  readonly matchedRuleKey: string | null
  /** @deprecated 诊断别名：命中规则的 `reason`（公开设计说明） */
  readonly matchedReason: string | null
}

/** 引擎整包读数 */
export interface V3RuleSandboxResult {
  readonly tool: V3RuleSandboxTool
  /** 全部声明步都合法执行且没有提前收束 */
  readonly ok: boolean
  readonly steps: readonly V3RuleSandboxStepResult[]
  readonly failure?: {
    readonly stepIndex?: number
    readonly code?: string
    readonly detail?: string
  }
  /** 请求的步数（实际判定了几步看 `steps.length`） */
  readonly requestedSteps: number
  /** 干跑到的回合数 */
  readonly playedRounds: number
  /** 收束原因（`unsupported` = 位置不保真，见 `unavailable`） */
  readonly ended: "steps-exhausted" | "round-limit" | "game-over" | "step-failed" | "unsupported"
  /** 草稿树影子臂是否启用（当前恒 true：draft 不是可装载的树直接拒） */
  readonly planArm: boolean
  /**
   * 位置保真度缺口（空/省略 = 这次干跑的位置如实支持）。
   *
   * 目前只有一类：开局事件（`initHands` / `onBattleBegin` / `roll` / `onActionPhase`）改写过
   * 骰面或手牌，而这次请求又声明了不同的值 —— 换成声明值会抹掉那一步的引擎效果。
   * 出现时 `ok = false` 且 `failure.code = "unsupported_position"`：步级判定照给，但整包
   * **不判 ok**（不许把受开局能力影响的声明一概报通过）。
   */
  readonly unavailable?: readonly string[]
  /** 开局位置的审计读数（真引擎开机，不是手搓初态） */
  readonly opening?: {
    readonly base: "engine-boot"
    readonly events: readonly string[]
    readonly activeCharacterDefId: number | null
    readonly engineDealtHand: readonly number[]
    readonly engineRolledDice: readonly number[]
    readonly declaredHandApplied: boolean
    readonly declaredDiceApplied: boolean
    readonly openingTouchedDice: boolean
    readonly openingTouchedHand: boolean
  }
  /**
   * 声明盘面（V4 场景）的应用读数；**省略 = 这次请求没带 `scenario`**（旧行为，R1 满血起跑）。
   *
   * 它是"这一跑站在哪个位置"的机器可读证据：消费侧据此告诉模型"你验的是第 2 回合的
   * 中盘位 / 对手出战 2 HP 的斩杀位"，而不是让模型把声明盘面的结果当成实战读数。
   */
  readonly scenario?: V3SandboxScenarioApplied
  /** 实际使用的手牌 defId（引擎手牌序 = 请求顺序） */
  readonly hand: readonly number[]
  /** 实际使用的起始骰面 */
  readonly dice: readonly number[]
  /** 己方角色 defId（出战序候选） */
  readonly characters: readonly number[]
  /**
   * R1 边界审计：`phase === "end" && roundNumber === 1` 那一点己方持有的骰面
   * （**未弃骰**：end 相位尚未执行）。整局没走到该点 ⇒ 键省略。
   */
  readonly r1EndDice?: readonly number[]
  /**
   * R1 边界审计：同一点己方每个角色的 `{ characterDefId, energy }`（出战序）。
   * 整局没走到该点 ⇒ 键省略。
   */
  readonly r1EndEnergy?: readonly { readonly characterDefId: number, readonly energy: number }[]
  /** R1 边界审计的结算点标签（只有真的取到边界才写） */
  readonly r1EndAt?: "r1-action-phase-end"
  /** 本地诊断：影子臂 trace 里 `thenMiss` 非空的拍（`method:R<round>:<key>`） */
  readonly thenMissKeys: readonly string[]
  /** 本地诊断：影子臂 trace 里脚本 `checkpoint_fail` 的拍 */
  readonly checkpointFailKeys: readonly string[]
  /**
   * @deprecated 诊断别名：影子臂是否启用（当前恒 true）。
   * 保留是因为同批次消费侧仍在读它；语义 = `planArm`。
   */
  readonly draftUsed: boolean
  /** @deprecated 诊断别名 = `thenMissKeys`（生产 trace 的 thenMiss 键） */
  readonly thenMiss: readonly string[]
  /** @deprecated 诊断别名 = `checkpointFailKeys`（生产 trace 的脚本 checkpoint_fail 键） */
  readonly checkpointFails: readonly string[]
  /** 口径护栏（消费侧回注，防误读） */
  readonly guards: readonly string[]
}

/** 沙盒输入（`runV3RuleSandbox` 的唯一入口形状） */
export interface V3RuleSandboxInput {
  /** 己方牌表分享码（与草稿树 `context.deckCode` 同源） */
  readonly deckCode: string
  /** 数据版本（必须是 `VERSIONS` 之一；不支持即拒，不静默降级） */
  readonly gameVersion: string
  /** 当前草稿树（V1 / V2；影子臂的唯一来源） */
  readonly draft: unknown
  readonly request: V3RuleSandboxRequest | unknown
}

/**
 * 可注入的沙盒执行器（离线单测用）。
 *
 * **生产缺省 = 真引擎**（`createEngineRuleSandboxRunner()`）。注入口只是为了脱离引擎
 * 单测请求面 / 回注面；返回值仍会过 `assertEngineResult` 的形状校验。
 */
export type V3RuleSandboxRunner = (input: V3RuleSandboxInput) => V3RuleSandboxResult | Promise<V3RuleSandboxResult>

// ── 基础判定 ──────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

// ── 请求校验（攻击面在这里收口） ──────────────────────────────────────────

/**
 * 严格校验请求面，返回错误清单（空 = 通过）。
 *
 * 顺序有意为之：**先点名禁止键**（读文件 / 读状态 / 抽搜索），再查闭集键，最后查数值
 * 范围——这样"读文件"不会被降级成一条泛泛的"未知键"。
 */
/** 声明盘面的键闭集（`own` / `opponentPublic` 各自允许的键） */
const SCENARIO_BOARD_KEYS: ReadonlySet<string> = new Set(["hp", "energy"])
const SCENARIO_OPPONENT_BOARD_KEYS: ReadonlySet<string> = new Set(["hp", "energy", "activeIndex"])
const SCENARIO_KEYS: ReadonlySet<string> = new Set(["round", "own", "opponentPublic"])

/**
 * 声明盘面（`scenario`）的形状校验。
 *
 * 三条口径：
 * 1. **键闭集**：未列出的键一律拒（含 `opponentHand` / `pile` 这类越权意图）；
 * 2. **数值域**：`round ∈ [1, 15]`、HP / 充能是非负整数、角色数 ≤ 4；
 * 3. **不留死角**：如果声明把对手全部角色都写成 0 HP，这一跑就没有可击杀目标（干跑会
 *    立刻结束），按"非法场景"拒收而不是让它静默产出一个空结果。
 */
function scenarioIssues(raw: unknown): string[] {
  const issues: string[] = []
  if (!isPlainObject(raw)) return ["scenario 必须是 JSON 对象（{round?, own?, opponentPublic?}）"]
  for (const key of Object.keys(raw)) {
    if (V3_RULE_SANDBOX_FORBIDDEN_KEYS[key] !== undefined) {
      issues.push(`scenario 里出现禁止键 ${JSON.stringify(key)}：${V3_RULE_SANDBOX_FORBIDDEN_KEYS[key]}`)
      continue
    }
    if (!SCENARIO_KEYS.has(key)) {
      issues.push(`scenario 的未知键 ${JSON.stringify(key)}（只接受 round / own / opponentPublic）`)
    }
  }
  if (raw.round !== undefined) {
    if (!isPositiveInt(raw.round) || raw.round > V3_RULE_SANDBOX_MAX_SCENARIO_ROUND) {
      issues.push(`scenario.round 必须是 1..${V3_RULE_SANDBOX_MAX_SCENARIO_ROUND} 的整数（实为 ${JSON.stringify(raw.round)}）`)
    }
  }
  for (const side of ["own", "opponentPublic"] as const) {
    const board = raw[side]
    if (board === undefined) continue
    const at = `scenario.${side}`
    if (!isPlainObject(board)) {
      issues.push(`${at} 必须是 JSON 对象（{hp?, energy?${side === "opponentPublic" ? ", activeIndex?" : ""}}）`)
      continue
    }
    const allowed = side === "own" ? SCENARIO_BOARD_KEYS : SCENARIO_OPPONENT_BOARD_KEYS
    for (const key of Object.keys(board)) {
      if (V3_RULE_SANDBOX_FORBIDDEN_KEYS[key] !== undefined) {
        issues.push(`${at} 里出现禁止键 ${JSON.stringify(key)}：${V3_RULE_SANDBOX_FORBIDDEN_KEYS[key]}`)
      } else if (!allowed.has(key)) {
        issues.push(`${at} 的未知键 ${JSON.stringify(key)}（只接受 ${[...allowed].join(" / ")}）`)
      }
    }
    for (const field of ["hp", "energy"] as const) {
      const list = board[field]
      if (list === undefined) continue
      if (!Array.isArray(list)) {
        issues.push(`${at}.${field} 必须是数值数组`)
        continue
      }
      if (list.length > V3_RULE_SANDBOX_MAX_SCENARIO_CHARACTERS) {
        issues.push(`${at}.${field} 有 ${list.length} 项，最多 ${V3_RULE_SANDBOX_MAX_SCENARIO_CHARACTERS} 名角色`)
      }
      for (const [index, value] of list.entries()) {
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
          issues.push(`${at}.${field}[${index}] 必须是非负整数（实为 ${JSON.stringify(value)}）`)
        }
      }
    }
    if (side === "opponentPublic" && board.activeIndex !== undefined) {
      if (!Number.isInteger(board.activeIndex) || (board.activeIndex as number) < 0) {
        issues.push(`scenario.opponentPublic.activeIndex 必须是非负整数（实为 ${JSON.stringify(board.activeIndex)}）`)
      } else if (Array.isArray(board.hp) && (board.activeIndex as number) >= (board.hp as unknown[]).length) {
        issues.push(`scenario.opponentPublic.activeIndex 超出 hp 数组长度（${String(board.activeIndex)} >= ${(board.hp as unknown[]).length}）`)
      } else if (Array.isArray(board.hp) && ((board.hp as number[])[board.activeIndex as number] ?? 0) <= 0) {
        // 出战角色被声明成 0 HP：这一跑没有可攻击的前台，且引擎走上场即阵亡的边界
        issues.push(`scenario.opponentPublic 把出战角色（activeIndex=${String(board.activeIndex)}）声明为 0 HP：斩杀场景要留下一个可击杀的前台，否则干跑立刻收束`)
      }
    }
  }
  return issues
}

export function v3RuleSandboxRequestIssues(raw: unknown): string[] {
  const issues: string[] = []
  if (!isPlainObject(raw)) return ["请求必须是 JSON 对象（{tool, opening|line, ownHand, ownDice}）"]
  for (const [key, reason] of Object.entries(V3_RULE_SANDBOX_FORBIDDEN_KEYS)) {
    if (Object.hasOwn(raw, key)) issues.push(`请求里出现禁止键 ${JSON.stringify(key)}：${reason}`)
  }
  for (const key of Object.keys(raw)) {
    if (V3_RULE_SANDBOX_FORBIDDEN_KEYS[key] !== undefined) continue
    if (!SANDBOX_REQUEST_KEYS.has(key)) {
      issues.push(`未知键 ${JSON.stringify(key)}（只接受 ${[...SANDBOX_REQUEST_KEYS].join(" / ")}）`)
    }
  }
  const tool = raw.tool
  if (typeof tool !== "string" || !(V3_RULE_SANDBOX_TOOLS as readonly string[]).includes(tool)) {
    issues.push(`tool 必须是 ${V3_RULE_SANDBOX_TOOLS.join(" / ")} 之一（实为 ${JSON.stringify(tool ?? null)}）`)
    return issues
  }
  const opening = raw.opening
  const line = raw.line
  if (opening !== undefined && line !== undefined) issues.push("opening 与 line 只能给一个")
  if (tool === "dry_run_opening") {
    if (opening === undefined) issues.push('tool "dry_run_opening" 需要 opening（有序动作规格数组）')
    if (line !== undefined) issues.push('tool "dry_run_opening" 不接受 line')
  } else {
    if (line === undefined) issues.push('tool "simulate_line" 需要 line（有序动作规格数组）')
    if (opening !== undefined) issues.push('tool "simulate_line" 不接受 opening')
  }
  const stepsRaw = tool === "dry_run_opening" ? opening : line
  const label = tool === "dry_run_opening" ? "opening" : "line"
  if (stepsRaw !== undefined) {
    if (!Array.isArray(stepsRaw)) {
      issues.push(`${label} 必须是动作规格数组`)
    } else if (stepsRaw.length === 0) {
      issues.push(`${label} 必须非空（一步一个动作规格，按执行序）`)
    } else if (stepsRaw.length > V3_RULE_SANDBOX_MAX_STEPS) {
      issues.push(`${label} 有 ${stepsRaw.length} 步，最多 ${V3_RULE_SANDBOX_MAX_STEPS} 步（分批验，不要整局穷举）`)
    } else {
      for (const [index, step] of stepsRaw.entries()) issues.push(...sandboxStepIssues(step, `${label}[${index}]`))
    }
  }
  issues.push(...numberListIssues(raw.ownHand, "ownHand", V3_RULE_SANDBOX_MAX_HAND, false, true))
  issues.push(...numberListIssues(raw.ownDice, "ownDice", V3_RULE_SANDBOX_MAX_DICE, true, true))
  if (raw.rounds !== undefined && raw.rounds !== 1 && raw.rounds !== 2) {
    issues.push(`rounds 只能是 1 或 2（实为 ${JSON.stringify(raw.rounds)}）：沙盒干跑 1–2 回合`)
  }
  if (raw.scenario !== undefined) issues.push(...scenarioIssues(raw.scenario))
  if (raw.reason !== undefined && typeof raw.reason !== "string") issues.push("reason 必须是字符串")
  return issues
}

/** 单步协议校验（键闭集 + 类型形状；语义合法性留给引擎） */
function sandboxStepIssues(step: unknown, at: string): string[] {
  const issues: string[] = []
  if (!isPlainObject(step)) return [`${at} 必须是对象`]
  for (const key of Object.keys(step)) {
    if (V3_RULE_SANDBOX_FORBIDDEN_KEYS[key] !== undefined) {
      issues.push(`${at} 里出现禁止键 ${JSON.stringify(key)}：${V3_RULE_SANDBOX_FORBIDDEN_KEYS[key]}`)
    } else if (!ACTION_SPEC_KEYS.has(key)) {
      issues.push(`${at}.${key} 不是动作规格字段（只接受 ${[...ACTION_SPEC_KEYS].join(" / ")}）`)
    }
  }
  const actionCase = step.action_case
  if (typeof actionCase !== "string" || !ACTION_CASES.has(actionCase)) {
    issues.push(`${at}.action_case 必须是 ${[...ACTION_CASES].join(" / ")} 之一（实为 ${JSON.stringify(actionCase ?? null)}）`)
    return issues
  }
  if (step.skill_type !== undefined && (typeof step.skill_type !== "string" || !SKILL_TYPES.has(step.skill_type))) {
    issues.push(`${at}.skill_type 必须是 ${[...SKILL_TYPES].join(" / ")} 之一`)
  }
  for (const key of ["skill_def_id", "card_def_id", "damage_min"] as const) {
    if (step[key] !== undefined && !isPositiveInt(step[key])) issues.push(`${at}.${key} 必须是正整数`)
  }
  if (step.target !== undefined) {
    const target = step.target
    const ok = isPositiveInt(target) || (typeof target === "string" && target.trim().length > 0)
    if (!ok) issues.push(`${at}.target 必须是正整数角色 / 支援 defId，或非空字符串枚举`)
  }
  if (step.card_tag !== undefined && (typeof step.card_tag !== "string" || step.card_tag.trim().length === 0)) {
    issues.push(`${at}.card_tag 必须是非空字符串`)
  }
  if (step.kills !== undefined && typeof step.kills !== "boolean") issues.push(`${at}.kills 必须是布尔`)
  if (step.allow_effectless !== undefined && typeof step.allow_effectless !== "boolean") {
    issues.push(`${at}.allow_effectless 必须是布尔`)
  }
  if (step.discard !== undefined && !isPlainObject(step.discard)) issues.push(`${at}.discard 必须是对象`)
  return issues
}

/** 数值数组校验（`diceFaces` = 取值域 1..8；`required` = 必须给） */
function numberListIssues(
  value: unknown,
  name: string,
  max: number,
  diceFaces: boolean,
  required: boolean,
): string[] {
  const issues: string[] = []
  if (value === undefined) {
    if (required) issues.push(`${name} 必填（沙盒不替你假设${name === "ownHand" ? "手牌" : "骰面"}）`)
    return issues
  }
  if (!Array.isArray(value)) return [`${name} 必须是数组`]
  if (value.length > max) issues.push(`${name} 最多 ${max} 项（实为 ${value.length}）`)
  for (const [index, item] of value.entries()) {
    if (!isPositiveInt(item)) {
      issues.push(`${name}[${index}] 必须是正整数（实为 ${JSON.stringify(item)}）`)
      continue
    }
    if (diceFaces && !SANDBOX_DICE_FACES.has(item)) {
      issues.push(`${name}[${index}]=${item} 不是合法骰面（只接受 ${[...SANDBOX_DICE_FACES].join(" / ")}；8 = 万能）`)
    }
  }
  return issues
}

/** 校验并返回**规整后**的请求 */
export function parseV3RuleSandboxRequest(raw: unknown): V3RuleSandboxRequest {
  const issues = v3RuleSandboxRequestIssues(raw)
  if (issues.length > 0) {
    const code = issues.some((issue) => issue.includes("禁止键") || issue.includes("rounds 只能是"))
      ? "request-refused"
      : "invalid-request"
    throw new V3RuleSandboxError(
      code,
      `沙盒请求不合法（${issues.length} 项）：\n${issues.map((issue) => `  - ${issue}`).join("\n")}`,
      { issues },
    )
  }
  const record = raw as Record<string, unknown>
  const tool = record.tool as V3RuleSandboxTool
  const steps = (tool === "dry_run_opening" ? record.opening : record.line) as ActionSpecV1[]
  return {
    tool,
    ...(tool === "dry_run_opening" ? { opening: normalizeSpecs(steps) } : { line: normalizeSpecs(steps) }),
    ownHand: (record.ownHand as number[]).slice(),
    ownDice: (record.ownDice as number[]).slice(),
    rounds: (record.rounds as 1 | 2 | undefined) ?? 1,
    ...(record.scenario !== undefined ? { scenario: normalizeScenario(record.scenario as Record<string, unknown>) } : {}),
    ...(record.reason !== undefined ? { reason: record.reason as string } : {}),
  }
}

/**
 * 只搬引擎认识的键（`scenario` 的逐层白名单）。
 * 与 `normalizeSpecs` 同一条纪律：未声明的字段不复制，防"塞进去就以为生效"。
 */
function normalizeScenario(raw: Record<string, unknown>): V3RuleSandboxScenario {
  const board = (value: unknown): V3RuleSandboxBoardDeclaration | undefined => {
    if (!isPlainObject(value)) return undefined
    const out: { hp?: readonly number[], energy?: readonly number[] } = {}
    if (Array.isArray(value.hp)) out.hp = (value.hp as number[]).slice()
    if (Array.isArray(value.energy)) out.energy = (value.energy as number[]).slice()
    return out
  }
  const scenario: { round?: number, own?: V3RuleSandboxBoardDeclaration, opponentPublic?: V3RuleSandboxBoardDeclaration & { activeIndex?: number } } = {}
  if (typeof raw.round === "number") scenario.round = raw.round
  const own = board(raw.own)
  if (own !== undefined) scenario.own = own
  if (isPlainObject(raw.opponentPublic)) {
    const opp = board(raw.opponentPublic) ?? {}
    const activeIndex = raw.opponentPublic.activeIndex
    scenario.opponentPublic = typeof activeIndex === "number" ? { ...opp, activeIndex } : opp
  }
  return scenario
}

/** 只搬引擎认识的键（未声明字段不复制，防"塞进去就以为生效"） */
function normalizeSpecs(steps: readonly ActionSpecV1[]): ActionSpecV1[] {
  return steps.map((step) => {
    const spec: ActionSpecV1 = { action_case: step.action_case }
    if (step.skill_type !== undefined) spec.skill_type = step.skill_type
    if (step.skill_def_id !== undefined) spec.skill_def_id = step.skill_def_id
    if (step.card_def_id !== undefined) spec.card_def_id = step.card_def_id
    if (step.target !== undefined) spec.target = step.target
    if (step.card_tag !== undefined) spec.card_tag = step.card_tag
    if (step.damage_min !== undefined) spec.damage_min = step.damage_min
    if (step.kills !== undefined) spec.kills = step.kills
    if (step.allow_effectless !== undefined) spec.allow_effectless = step.allow_effectless
    if (step.discard !== undefined) spec.discard = step.discard
    if (step.prefer_reaction !== undefined) spec.prefer_reaction = step.prefer_reaction
    if (step.require_tag !== undefined) spec.require_tag = step.require_tag
    if (step.scoreWeights !== undefined) spec.scoreWeights = step.scoreWeights
    return spec
  })
}

// ── 草稿树 / 牌表 ─────────────────────────────────────────────────────────

/** 单棵树是否可装载（V1 / V2）：版本字面量 + context + 规则或意图 */
function isSandboxPlanLike(value: unknown): value is AnyGamePlanV1V2 {
  if (!isPlainObject(value)) return false
  const version = value.version
  if (version !== "GamePlanV1" && version !== "GamePlanV2") return false
  if (!isPlainObject(value.context)) return false
  return Array.isArray(value.rules) || Array.isArray(value.intents)
}

/** 解析后的草稿：General 树 + 可选的 Single 层（组合加载交给 PlanPlayerIO） */
export interface V3SandboxDraftResolved {
  readonly plan: AnyGamePlanV1V2
  readonly single?: { readonly plan: AnyGamePlanV1V2, readonly label: string }
}

/**
 * 解析 `draft`。接受两种形状（都在内存里，**不读路径**）：
 *
 * 1. 单棵树：`GamePlanV1` / `GamePlanV2`；
 * 2. 组合草稿：`{ general: <树>, single?: <树> | { plan: <树>, label?: string } }`
 *    —— Single 层与 General 的合成**完全交给** `PlanPlayerIO` 的 `single` 选项
 *    （opener / rules / intent 的继承与层主序由它负责，本模块不重写组合语义）。
 *
 * 返回 null = 形状不合法（调用方用 `v3SandboxDraftIssues` 拿具体缺哪一项）。
 */
export function resolveV3SandboxDraft(draft: unknown): V3SandboxDraftResolved | null {
  if (isSandboxPlanLike(draft)) return { plan: draft }
  if (!isPlainObject(draft)) return null
  const general = draft.general
  if (!isSandboxPlanLike(general)) return null
  const rawSingle = draft.single
  if (rawSingle === undefined || rawSingle === null) return { plan: general }
  if (isSandboxPlanLike(rawSingle)) return { plan: general, single: { plan: rawSingle, label: "single" } }
  if (!isPlainObject(rawSingle) || !isSandboxPlanLike(rawSingle.plan)) return null
  const label = typeof rawSingle.label === "string" && rawSingle.label.trim().length > 0
    ? rawSingle.label.trim()
    : "single"
  return { plan: general, single: { plan: rawSingle.plan, label } }
}

/** 草稿形状问题清单（空 = 通过）；组合草稿缺 general / single 不合法要**明说** */
export function v3SandboxDraftIssues(draft: unknown): string[] {
  if (resolveV3SandboxDraft(draft) !== null) return []
  if (!isPlainObject(draft)) return ["draft 必须是 GamePlanV1 / GamePlanV2 对象，或 {general, single} 组合草稿"]
  if (draft.general === undefined) {
    return ["draft 既不是可装载的 GamePlan（缺 version / context / rules|intents），也没有 general 键："
      + "要么直接给一棵树，要么给 {general: <树>, single?: <树> | {plan: <树>, label?}}"]
  }
  if (!isSandboxPlanLike(draft.general)) {
    return ["draft.general 不是可装载的 GamePlan（需要 version=\"GamePlanV1\"|\"GamePlanV2\"、context、rules 或 intents）"]
  }
  const single = draft.single
  if (single !== null && single !== undefined && !isSandboxPlanLike(single) && !isPlainObject(single)) {
    return ["draft.single 不是可装载的 GamePlan，也不是 {plan, label?} 包装"]
  }
  if (isPlainObject(single) && single.plan !== undefined && !isSandboxPlanLike(single.plan)) {
    return ["draft.single.plan 不是可装载的 GamePlan"]
  }
  return ["draft.single 既不完整也不为空：组合草稿必须给 {general: <树>, single?: <树> | {plan: <树>, label?}}"]
}

/** 草稿树是否可装载（V1 / V2 / 组合草稿） */
export function v3SandboxDraftIsPlanLike(draft: unknown): draft is AnyGamePlanV1V2 {
  return resolveV3SandboxDraft(draft) !== null
}

function resolveVersion(gameVersion: string): Version {
  const found = (VERSIONS as readonly string[]).includes(gameVersion) ? (gameVersion as Version) : null
  if (found === null) {
    throw new V3RuleSandboxError(
      "engine-unavailable",
      `不支持的 gameVersion ${JSON.stringify(gameVersion)}：只接受已发布的 ${VERSIONS.length} 个版本之一`,
    )
  }
  return found
}

/** 解己方牌表（分享码 → 角色 / 卡牌 defId；纯解码，不拉网络数据） */
export function decodeV3SandboxDeck(deckCode: string): DeckConfig {
  let decoded: unknown
  try {
    decoded = DEFAULT_ASSETS_MANAGER.decode(deckCode)
  } catch (error) {
    throw new V3RuleSandboxError(
      "invalid-deck",
      `牌表分享码解不出（${JSON.stringify(deckCode.slice(0, 16))}…）：`
        + `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  const record = decoded as { characters?: unknown, cards?: unknown } | null
  const characters = Array.isArray(record?.characters) ? (record.characters as number[]) : null
  const cards = Array.isArray(record?.cards) ? (record.cards as number[]) : null
  if (characters === null || cards === null) {
    throw new V3RuleSandboxError("invalid-deck", "牌表分享码解出的形状不对（缺 characters / cards）")
  }
  if (characters.length !== 3) {
    throw new V3RuleSandboxError("invalid-deck", `牌表必须是 3 个角色（实为 ${characters.length}）`)
  }
  return { characters, cards: cards.filter((id) => id !== 0) }
}

/**
 * 手牌只能来自己方牌表（**多重集**约束）。牌表里同一张牌可能带两张，
 * 因此按副本数比：要 3 张而牌表只有 2 张 ⇒ 拒。
 */
export function v3RuleSandboxHandIssues(hand: readonly number[], deck: DeckConfig): string[] {
  const issues: string[] = []
  const owned = new Map<number, number>()
  for (const card of deck.cards) owned.set(card, (owned.get(card) ?? 0) + 1)
  const used = new Map<number, number>()
  for (const [index, card] of hand.entries()) {
    const total = owned.get(card) ?? 0
    if (total === 0) {
      issues.push(`ownHand[${index}]=${card} 不在己方牌表里：沙盒不许凭空造牌`)
      continue
    }
    const taken = (used.get(card) ?? 0) + 1
    used.set(card, taken)
    if (taken > total) {
      issues.push(`ownHand[${index}]=${card} 超过牌表携带张数（牌表 ${total} 张，请求里已出现 ${taken} 次）`)
    }
  }
  return issues
}

// ── 文本渲染（离线阅读用；模型面由消费侧投影负责） ────────────────────────

const SANDBOX_GUARDS: readonly string[] = [
  "沙盒只报引擎事实：每步过没过、原因码、实际支付的骰面、公开血量 / 能量 / 场上效果、命中的规则键；不报胜率、不给建议、不做树搜索。",
  "对手是固定空动作木桩（每个动作相位直接结束回合）：读数只反映己方序列，不是对局预测。",
  "手牌与骰面由请求指定：结论只对「这套手牌 + 这组骰面」成立，不是发牌期望。",
  "首发按草稿树的真实 opening 规则在同一 R1 action-start 位置选出，不是牌表第一个角色。",
  "ok=false 表示该步在那一刻不是可执行候选：code 给机械原因（缺牌 / 缺骰 / 缺能 / 无目标 / 该相位没有这种动作）；后面的步没有被判定。",
  "ruleKey / intentKey / scriptKey / thenMiss / checkpointFail 取草稿树在同一行动面的生产 trace；分歧时 expectedAction 与 chosenAction 不同，但工具就是用来试别的线，分歧不判失败。",
  "r1EndDice / r1EndEnergy 只在真的走到 R1 action 相位收束点（未弃骰、未摸牌）时才报告。",
]

/**
 * 声明盘面（`scenario`）专属口径：**只在场景真的被应用时**追加到 `guards` 末尾
 * （缺省不出现 ⇒ 旧臂的 guards 数组逐字节不变）。
 */
const SCENARIO_GUARD =
  "scenario 声明的是**干跑起点**（回合数 / 双方角色公开 HP 与充能），不是实战读数：读数只对这组声明值成立；对手仍是空动作木桩，手牌与牌库不受 scenario 影响。"

/** 把读数渲染成离线阅读文本（**不是**模型面；模型面由消费侧投影决定） */
export function renderV3RuleSandboxResult(
  result: V3RuleSandboxResult,
  options: { readonly includeFacts?: boolean } = {},
): string {
  const includeFacts = options.includeFacts ?? true
  const lines: string[] = []
  lines.push(
    `沙盒（${result.tool}）：己方角色=${result.characters.join("/")} `
      + `手牌=${result.hand.join("/") || "（空）"} 骰面=${result.dice.join("/") || "（空）"} `
      + `回合上界=${result.playedRounds} 收束=${result.ended}`,
  )
  lines.push("逐步：")
  if (result.steps.length === 0) lines.push("  （没有走到任何动作决策点）")
  for (const step of result.steps) {
    const verdict = step.ok ? "通过" : `不通过（${step.code ?? "unclassified"}）`
    const base = `  #${step.index} R${step.round} 声明 ${step.action} ⇒ ${verdict}`
    if (!includeFacts) {
      lines.push(base)
      continue
    }
    const facts = [
      `支付 ${step.paidDice.length === 0 ? "-" : `[${step.paidDice.join(",")}]`}`,
      `骰 ${step.before.dice.length}→${step.after.dice.length}`,
      `己血 ${sum(step.before.hp)}→${sum(step.after.hp)}`,
      `对血 ${sum(step.before.oppHp)}→${sum(step.after.oppHp)}`,
      `充能 ${sum(step.before.energy)}→${sum(step.after.energy)}`,
      step.ruleKey === null ? "命中 无规则（兜底）" : `命中 ${step.ruleKey}`,
    ]
    if (step.thenMiss) facts.push("thenMiss")
    if (step.checkpointFail) facts.push("checkpointFail")
    if (step.diverged) facts.push(`分歧（树要 ${step.expectedAction ?? "?"}）`)
    lines.push(`${base}；${facts.join("；")}`)
  }
  if (result.failure !== undefined) {
    const at = result.failure.stepIndex === undefined ? "" : `第 ${result.failure.stepIndex} 步 `
    lines.push(`首个断裂：${at}${result.failure.code ?? "unclassified"}`)
  }
  if (result.r1EndDice !== undefined || result.r1EndEnergy !== undefined) {
    lines.push(
      `R1 收束点（未弃骰）：骰面=${(result.r1EndDice ?? []).join("/") || "-"} `
        + `充能=${(result.r1EndEnergy ?? []).map((entry) => `${entry.characterDefId}:${entry.energy}`).join("/") || "-"}`,
    )
  }
  lines.push("口径：")
  for (const guard of result.guards) lines.push(`  - ${guard}`)
  return lines.join("\n").trim()
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

// ── 入口 ──────────────────────────────────────────────────────────────────

/**
 * 跑一次沙盒。
 *
 * **生产缺省走真引擎**（`createEngineRuleSandboxRunner()`）；`runner` 只给离线单测注入。
 */
export async function runV3RuleSandbox(
  options: V3RuleSandboxInput & { readonly runner?: V3RuleSandboxRunner },
): Promise<V3RuleSandboxResult> {
  if (!isPlainObject(options)) {
    throw new V3RuleSandboxError("invalid-request", "runV3RuleSandbox 需要 { deckCode, gameVersion, draft, request }")
  }
  const deckCode = typeof options.deckCode === "string" ? options.deckCode.trim() : ""
  if (deckCode.length === 0) throw new V3RuleSandboxError("invalid-deck", "deckCode 必须非空（己方牌表分享码）")
  const gameVersion = typeof options.gameVersion === "string" ? options.gameVersion.trim() : ""
  if (gameVersion.length === 0) throw new V3RuleSandboxError("engine-unavailable", "gameVersion 必须非空")
  // 版本闸放在入口：注入了 runner 也不许跳过"不支持的版本"
  resolveVersion(gameVersion)
  const request = parseV3RuleSandboxRequest(options.request)
  // 牌表解码也放在入口（坏分享码是环境错误，不是模型错误）
  decodeV3SandboxDeck(deckCode)
  if (!v3SandboxDraftIsPlanLike(options.draft)) {
    const draftIssues = v3SandboxDraftIssues(options.draft)
    throw new V3RuleSandboxError(
      "invalid-request",
      `draft 不是可装载的草稿（${draftIssues.join("；")}）：沙盒用它在同一行动面做影子归因，没有树就没有归因`,
      { issues: draftIssues },
    )
  }
  const input: V3RuleSandboxInput = { deckCode, gameVersion, draft: options.draft, request }
  const runner = options.runner ?? createEngineRuleSandboxRunner()
  const result = await runner(input)
  assertEngineResult(result, request)
  return result
}

/** 注入 runner 的返回值也要过同一套形状校验（不许绕开读数契约） */
function assertEngineResult(result: V3RuleSandboxResult, request: V3RuleSandboxRequest): void {
  const issues: string[] = []
  if (!isPlainObject(result)) throw new V3RuleSandboxError("engine-failed", "沙盒返回不是对象")
  const record = result as unknown as Record<string, unknown>
  if (record.tool !== request.tool) issues.push(`返回 tool 与请求不一致（${String(record.tool)} vs ${request.tool}）`)
  if (typeof record.ok !== "boolean") issues.push("ok 必须是布尔")
  if (!Array.isArray(record.steps)) issues.push("steps 必须是数组")
  if (typeof record.requestedSteps !== "number") issues.push("requestedSteps 必须是数字")
  if (typeof record.playedRounds !== "number") {
    issues.push("playedRounds 必须是数字")
  } else if (record.playedRounds > request.rounds) {
    issues.push(`跑了 ${record.playedRounds} 回合，超过请求的 ${request.rounds} 回合（沙盒不得超跑）`)
  }
  if (Array.isArray(record.steps)) {
    const steps = record.steps as unknown[]
    const declared = requestStepsOf(request)
    if (steps.length > declared + 1) {
      issues.push(`steps 有 ${steps.length} 项，超过声明步数 ${declared}（+ 至多 1 步开局选人）`)
    }
    for (const [index, step] of steps.entries()) {
      if (!isPlainObject(step)) {
        issues.push(`steps[${index}] 必须是对象`)
        continue
      }
      if (!Number.isInteger(step.index)) issues.push(`steps[${index}].index 必须是整数`)
      if (!Number.isInteger(step.round)) issues.push(`steps[${index}].round 必须是整数`)
      if (typeof step.action !== "string" || step.action.length === 0) issues.push(`steps[${index}].action 必须是非空字符串`)
      if (typeof step.ok !== "boolean") issues.push(`steps[${index}].ok 必须是布尔`)
      if (step.ok === false && typeof step.code !== "string") issues.push(`steps[${index}] 不通过时必须给 code`)
      if (!Array.isArray(step.paidDice)) issues.push(`steps[${index}].paidDice 必须是数组`)
      for (const key of ["before", "after"] as const) {
        if (!isPlainObject(step[key])) issues.push(`steps[${index}].${key} 必须是对象`)
      }
      for (const key of ["ruleKey", "intentKey", "scriptKey"] as const) {
        if (step[key] !== null && typeof step[key] !== "string") issues.push(`steps[${index}].${key} 必须是字符串或 null`)
      }
      for (const key of ["thenMiss", "checkpointFail"] as const) {
        if (typeof step[key] !== "boolean") issues.push(`steps[${index}].${key} 必须是布尔`)
      }
    }
  }
  if (issues.length > 0) {
    throw new V3RuleSandboxError(
      "engine-failed",
      `沙盒读数不合契约（${issues.length} 项）：\n${issues.map((issue) => `  - ${issue}`).join("\n")}`,
      { issues },
    )
  }
}

function requestStepsOf(request: V3RuleSandboxRequest): number {
  return (request.tool === "dry_run_opening" ? request.opening : request.line)?.length ?? 0
}

// ── 真引擎 runner ─────────────────────────────────────────────────────────

function defIdOf(entity: EntityState | CharacterState | undefined): number | null {
  if (entity === undefined) return null
  const id = Number((entity.definition as { id?: number }).id)
  return Number.isFinite(id) ? id : null
}

function healthOf(character: CharacterState): number {
  const health = Number((character.variables as Record<string, number>).health)
  return Number.isFinite(health) ? health : 0
}

function energyValueOf(character: CharacterState): number {
  const energy = Number((character.variables as Record<string, number>).energy)
  return Number.isFinite(energy) ? energy : 0
}

function activeCharacterOf(state: GameState, who: 0 | 1): CharacterState | null {
  const player = state.players[who]
  return player.characters.find((character) => character.id === player.activeCharacterId) ?? null
}

function totalHpOf(state: GameState, who: 0 | 1): number {
  return state.players[who].characters.reduce((total, character) => total + healthOf(character), 0)
}

function activeEnergyOf(state: GameState, who: 0 | 1): number | null {
  const active = activeCharacterOf(state, who)
  return active === null ? null : energyValueOf(active)
}

/** 场上效果短令牌（己方在前；形状受消费侧 effects 白名单约束） */
function effectsOf(state: GameState): string[] {
  const tokens: string[] = []
  for (const who of [0, 1] as const) {
    const player = state.players[who]
    for (const entity of player.combatStatuses) {
      const defId = defIdOf(entity)
      if (defId !== null) tokens.push(`status:${defId}`)
    }
    for (const entity of player.supports) {
      const defId = defIdOf(entity)
      if (defId !== null) tokens.push(`support:${defId}`)
    }
    for (const entity of player.summons) {
      const defId = defIdOf(entity)
      if (defId !== null) tokens.push(`summon:${defId}`)
    }
  }
  return [...new Set(tokens)].slice(0, V3_RULE_SANDBOX_MAX_EFFECTS)
}

/** 公开盘面快照（只读权威 `GameState`，不做估算） */
function snapshotOf(state: GameState): V3RuleSandboxSnapshot {
  const me = state.players[0]
  const opp = state.players[1]
  return {
    hp: me.characters.map(healthOf),
    energy: me.characters.map(energyValueOf),
    oppHp: opp.characters.map(healthOf),
    oppEnergy: opp.characters.map(energyValueOf),
    effects: effectsOf(state),
    dice: [...me.dice],
    activeDefId: defIdOf(activeCharacterOf(state, 0) ?? undefined),
    round: state.roundNumber,
  }
}

/**
 * 把请求里的手牌 / 骰面落到**已经开好局的 R1 action-start 位置**上（不可变构造）。
 *
 * 该位置来自真引擎开机（`initHands` / `initActives` / `roll` / `onActionPhase` 全跑过），
 * 因此开局被动（`onBattleBegin` 等）产生的状态**原样保留**：本函数只替换
 * ① 手牌（按多重集从「牌堆 + 原手牌」换成声明 defId，总数不变）
 * ② 骰面（换成声明骰面）。
 * 不重跑任何开局事件，也不改相位 / 回合 / 出战角色。
 */
/**
 * 声明盘面的应用结果（诊断面：让消费侧能回注"这一跑到底站哪个位置"）。
 * `applied = false` ⇒ 请求没带 `scenario`（旧行为）。
 */
export interface V3SandboxScenarioApplied {
  readonly applied: boolean
  /** 应用后的回合数 */
  readonly round: number
  /** 应用后的己方角色 HP / 充能（出战序；与快照同口径） */
  readonly ownHp: readonly number[]
  readonly ownEnergy: readonly number[]
  /** 应用后的对手公开 HP / 充能（出战序） */
  readonly opponentHp: readonly number[]
  readonly opponentEnergy: readonly number[]
  /** 应用后的对手出战角色 defId（`activeIndex` 解析结果） */
  readonly opponentActiveDefId: number | null
}

export function applyV3SandboxDeclaredInputs(
  state: GameState,
  request: V3RuleSandboxRequest,
  data: GameData,
): { state: GameState, hand: readonly number[], dice: readonly number[], scenario: V3SandboxScenarioApplied } {
  const me = state.players[0]
  let nextId = state.iterators.id
  const entityOf = (definition: EntityDefinition): EntityState => ({
    [StateSymbol]: "entity",
    id: nextId--,
    definition,
    variables: Object.fromEntries(
      Object.entries(definition.varConfigs).map(([key, config]) => [key, config.initialValue]),
    ),
    attachments: [],
  } as EntityState)

  const nextHand: EntityState[] = []
  for (const defId of request.ownHand) {
    const definition = data.entities.get(defId)
    if (definition === undefined) {
      throw new V3RuleSandboxError("invalid-deck", `手牌 ${defId} 在本版本数据里不存在`)
    }
    nextHand.push(entityOf(definition))
  }
  // 从「牌堆 + 原手牌」里扣掉声明的多重集（保持牌总数语义不变）
  const need = new Map<number, number>()
  for (const defId of request.ownHand) need.set(defId, (need.get(defId) ?? 0) + 1)
  const remainingPile: EntityState[] = []
  for (const entity of [...me.pile, ...me.hands]) {
    const definitionId = defIdOf(entity)
    const wanted = definitionId === null ? 0 : (need.get(definitionId) ?? 0)
    if (wanted > 0) {
      need.set(definitionId!, wanted - 1)
      continue
    }
    remainingPile.push(entity)
  }
  const dice = request.ownDice.slice(0, V3_RULE_SANDBOX_MAX_DICE)
  const patchedMe: PlayerState = {
    ...me,
    hands: nextHand,
    pile: remainingPile,
    dice: [...dice],
    declaredEnd: false,
    defeatedSwitching: false,
    canCharged: dice.length % 2 === 0,
  }
  // ── V4 声明盘面（中盘转换 / 斩杀）：只改**公开**数值 ─────────────────────
  //
  // 纪律：① 只改回合数与双方角色的 HP / 充能（这些在玩家视角里是公开读数）；
  // ② 手牌 / 牌库 / 骰面 / 出牌权一概不动（对手木桩仍是空动作）；
  // ③ 数值 clamp 到该角色的 `maxHealth` / `maxEnergy`，不造出引擎不可能的状态。
  const scenario = request.scenario
  const clampTo = (value: number, max: number): number => (max > 0 ? Math.max(0, Math.min(value, max)) : Math.max(0, value))
  const patchCharacters = (
    characters: readonly CharacterState[],
    declaration: { readonly hp?: readonly number[], readonly energy?: readonly number[] } | undefined,
  ): readonly CharacterState[] => {
    if (declaration === undefined) return characters
    return characters.map((character, index) => {
      const variables = character.variables as Record<string, number>
      const next: Record<string, number> = { ...variables }
      let changed = false
      const declaredHp = declaration.hp?.[index]
      if (declaredHp !== undefined) {
        next.health = clampTo(declaredHp, Number(variables.maxHealth ?? 0))
        changed = true
      }
      const declaredEnergy = declaration.energy?.[index]
      if (declaredEnergy !== undefined) {
        next.energy = clampTo(declaredEnergy, Number(variables.maxEnergy ?? 0))
        changed = true
      }
      return changed ? ({ ...character, variables: next } as unknown as CharacterState) : character
    })
  }
  const ownCharacters = patchCharacters(patchedMe.characters, scenario?.own)
  const opponentCharacters = patchCharacters(state.players[1].characters, scenario?.opponentPublic)
  const declaredActiveIndex = scenario?.opponentPublic?.activeIndex
  const opponentActiveCharacter = declaredActiveIndex !== undefined
    ? opponentCharacters[declaredActiveIndex] ?? null
    : opponentCharacters.find((character) => character.id === state.players[1].activeCharacterId) ?? null
  // 只允许把出战角色切到**仍有 HP** 的角色（声明成 0 HP 的出战位会被校验拒收，这里是二道闸）
  const opponentActiveId = opponentActiveCharacter !== null && healthOf(opponentActiveCharacter) > 0
    ? opponentActiveCharacter.id
    : state.players[1].activeCharacterId
  const nextRound = scenario?.round !== undefined
    ? scenario.round
    : state.roundNumber
  const patchedOpponent: PlayerState = (declaredActiveIndex !== undefined || scenario?.opponentPublic !== undefined)
    ? ({ ...state.players[1], characters: opponentCharacters, activeCharacterId: opponentActiveId } as unknown as PlayerState)
    : state.players[1]
  const patched = {
    ...state,
    roundNumber: nextRound,
    iterators: { ...state.iterators, id: nextId },
    players: [{ ...patchedMe, characters: ownCharacters }, patchedOpponent] as const,
  } as unknown as GameState
  const appliedOpponentActive = activeCharacterOf(patched, 1)
  return {
    state: patched,
    hand: nextHand.map((entity) => defIdOf(entity) ?? 0),
    dice,
    scenario: {
      applied: scenario !== undefined,
      round: nextRound,
      ownHp: patched.players[0].characters.map(healthOf),
      ownEnergy: patched.players[0].characters.map(energyValueOf),
      opponentHp: patched.players[1].characters.map(healthOf),
      opponentEnergy: patched.players[1].characters.map(energyValueOf),
      opponentActiveDefId: appliedOpponentActive === null ? null : defIdOf(appliedOpponentActive),
    },
  }
}

/**
 * 影子臂的 `PlanPlayerIO`（生产执行面：与批跑同一套层化键形态）。
 *
 * 组合草稿（`{general, single}`）**直接交给** `PlanPlayerIO.single`：opener / rules /
 * intent 的层主序与继承由它负责，本模块不重写组合语义（纪律：不另造策略）。
 */
function createSandboxPlanIo(options: {
  draft: V3SandboxDraftResolved
  data: GameData
  deckCode: string
  version: Version
  searchSeed: number
}): PlanPlayerIO {
  const planId = typeof (options.draft.plan as { planId?: unknown }).planId === "string"
    ? (options.draft.plan as { planId: string }).planId
    : "sandbox-draft"
  return new PlanPlayerIO({
    side: 0,
    plan: options.draft.plan,
    ...(options.draft.single === undefined ? {} : { single: options.draft.single }),
    layered: true,
    evolutionV3: SANDBOX_EVOLUTION_V3,
    gameData: options.data,
    searchSeed: options.searchSeed,
    trace: {
      planId,
      parentPlanId: null,
      side: 0,
      opponentPolicy: "sandbox-inert",
      seed: V3_RULE_SANDBOX_SEED,
      deckCodes: [options.deckCode, options.deckCode],
      gameVersion: options.version,
    },
  })
}

/** 开局捕获哨兵：首个 `action` RPC 处抛出，让引擎按"IO 中断"收尾（不做任何动作） */
class SandboxOpeningCaptured extends Error {
  constructor() {
    super("v3-rule-sandbox: opening position captured")
    this.name = "SandboxOpeningCaptured"
  }
}

/** 真引擎开机读数 */
interface SandboxBootOutcome {
  /** 首个 action RPC 的冻结状态 = 真正的 R1 action-start 位置（开局事件全部跑过） */
  readonly actionStart: GameState
  /** roll 相位结束后、`onActionPhase` 之前的位置（用来判定开局事件有没有动骰 / 手牌） */
  readonly rollEnd: GameState | null
  /** 真实 opening 的 `chooseActive` trace 条目（生产开局规则） */
  readonly openingEntry: PlanTraceEntry | null
  /** 引擎实际发到的手牌 defId（诊断） */
  readonly engineDealtHand: readonly number[]
  /** 引擎实际 roll 出的骰面（诊断） */
  readonly engineRolledDice: readonly number[]
}

/**
 * 用真引擎**正常开机**：`initHands`（发牌 / 起手换牌）→ `initActives`
 * （`chooseActive` + `onBattleBegin`）→ `roll`（掷骰 + 重投）→ `onActionPhase`，
 * 然后在**首个 `action` RPC** 处捕获冻结状态并中断。
 *
 * 为什么这样：`onBattleBegin` / `onActionPhase` 会改写状态（愿力、被动、开局增益）。
 * 自己拼一个 `phase: "action"` 的初态会把这些全漏掉，于是"雷神愿力/被动"一类的开局
 * 能力失真。这里让引擎自己把这些跑完，只取结果位置。
 *
 * 中断方式：在 `action` RPC 里抛哨兵 —— 引擎把它包成 `GiTcgIoError`，按"该侧 IO 中断"
 * 收尾（`gotWinner`），不会执行任何动作；在此之前捕获的 `state` 是不可变快照，不受后续
 * `gameEnd` 迁移影响。
 */
async function bootSandboxOpeningPosition(options: {
  readonly data: GameData
  readonly version: Version
  readonly decks: readonly [DeckConfig, DeckConfig]
  readonly planIo: PlanPlayerIO
  readonly randomSeed: number
}): Promise<SandboxBootOutcome> {
  let base: GameState
  try {
    base = Game.createInitialState({
      data: options.data,
      decks: options.decks,
      randomSeed: options.randomSeed,
      versionBehavior: getVersionBehavior(options.version),
    })
  } catch (error) {
    throw new V3RuleSandboxError(
      "engine-unavailable",
      `构造初始状态失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  const game = new Game(base)
  const captured: {
    actionStart: GameState | null
    rollEnd: GameState | null
    openingEntry: PlanTraceEntry | null
  } = { actionStart: null, rollEnd: null, openingEntry: null }

  const io: PlayerIO = {
    notify: (notification: unknown) => {
      options.planIo.notify(notification as never)
    },
    rpc: async (request: unknown) => {
      const method = (request as { request?: { $case?: string } }).request?.$case ?? ""
      if (method === "action") {
        captured.actionStart ??= game.state
        throw new SandboxOpeningCaptured()
      }
      const before = options.planIo.getTraceFile().entries.length
      const response = await options.planIo.rpc(request as never)
      if (method === "chooseActive") {
        const entries = options.planIo.getTraceFile().entries
        if (entries.length > before) captured.openingEntry = entries[entries.length - 1]!
      }
      return response
    },
  } as unknown as PlayerIO

  game.players[0].io = io
  game.players[1].io = inertPlayerIo()
  game.onPause = async (state, mutations, canResume) => {
    if (captured.rollEnd === null && state.phase === "action" && state.roundNumber === 1) {
      // 相位循环在 `changePhase("action")` 之后、调用 actionPhase 之前暂停 ⇒
      // 这里是 roll 已结算、`onActionPhase` 尚未触发的真实位置。
      void mutations
      void canResume
      captured.rollEnd = state
    }
  }
  try {
    await game.start()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 哨兵被引擎包成 GiTcgIoError 后按"IO 中断"收尾，正常路径不应抛；其它错误上抛
    if (!/terminat|abort|cancel|v3-rule-sandbox/i.test(message)) {
      throw new V3RuleSandboxError("engine-failed", `开局开机失败：${message}`, { cause: error })
    }
  }
  if (captured.actionStart === null) {
    throw new V3RuleSandboxError(
      "engine-failed",
      "开局没有走到任何 action 决策点（引擎在开局阶段就结束/异常），无法构造 R1 action-start 位置",
    )
  }
  const rollEnd = captured.rollEnd
  return {
    actionStart: captured.actionStart,
    rollEnd,
    openingEntry: captured.openingEntry,
    engineDealtHand: (rollEnd ?? captured.actionStart).players[0].hands.map((entity) => defIdOf(entity) ?? 0),
    engineRolledDice: [...(rollEnd ?? captured.actionStart).players[0].dice],
  }
}

/** 骰面多重集是否相同 */
function sameDice(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  const left = [...a].sort((x, y) => x - y)
  const right = [...b].sort((x, y) => x - y)
  return left.every((face, index) => face === right[index])
}

/** 手牌 defId 多重集是否相同 */
function sameHand(a: readonly number[], b: readonly number[]): boolean {
  return sameDice(a, b)
}

function handDefIdsOf(state: GameState): number[] {
  return state.players[0].hands.map((entity) => defIdOf(entity) ?? 0)
}

/**
 * 开局保真度分类（纯函数；运行期与单测共用同一实现）。
 *
 * 判据只有一条：**开局事件改写过骰 / 手牌**（`rollEnd → actionStart` 有变化）**且**
 * 本请求声明的对应值与开局位不同 —— 这时把声明值贴上去会抹掉那一步引擎效果，
 * 该位置就不保真，必须报 `unavailable` 而不是 `ok`。
 *
 * 反之（开局没动过骰 / 手牌）声明值只是替换"引擎发的牌 / 掷的骰"，不影响任何
 * 已经生效的开局被动 ⇒ 不报缺口。
 */
export function v3SandboxOpeningFidelityOf(input: {
  readonly rollEndDice: readonly number[]
  readonly actionStartDice: readonly number[]
  readonly declaredDice: readonly number[]
  readonly rollEndHand: readonly number[]
  readonly actionStartHand: readonly number[]
  readonly declaredHand: readonly number[]
}): { openingTouchedDice: boolean, openingTouchedHand: boolean, unavailable: string[] } {
  const openingTouchedDice = !sameDice(input.rollEndDice, input.actionStartDice)
  const openingTouchedHand = !sameHand(input.rollEndHand, input.actionStartHand)
  const unavailable: string[] = []
  if (openingTouchedDice && !sameDice(input.declaredDice, input.actionStartDice)) {
    unavailable.push("opening_dice_effect_not_preserved")
  }
  if (openingTouchedHand && !sameHand(input.declaredHand, input.actionStartHand)) {
    unavailable.push("opening_hand_effect_not_preserved")
  }
  return { openingTouchedDice, openingTouchedHand, unavailable }
}

function rpcResponse(method: string, value: Record<string, unknown>) {
  return { response: { $case: method, value: value as never } } as never
}

interface SandboxActionEntry {
  action?: {
    $case?: string
    value?: {
      skillDefinitionId?: number
      cardDefinitionId?: number
      cardId?: number
      removedCardId?: number
      targetDice?: number
      targetIds?: number[]
    }
  }
  validity?: number
  requiredCost?: Array<{ type?: number, count?: number }>
  autoSelectedDice?: number[]
}

/** 空动作木桩：每个动作相位直接结束回合，选择类 RPC 一律取首个候选 */
function inertPlayerIo(): PlayerIO {
  return {
    notify: () => {},
    rpc: async (request: unknown) => {
      const req = request as { request?: { $case?: string, value?: Record<string, unknown> } }
      const method = req.request?.$case ?? ""
      const value = req.request?.value ?? {}
      switch (method) {
        case "action": {
          const actions = (value.action as SandboxActionEntry[] | undefined) ?? []
          const index = actions.findIndex((entry) => entry.action?.$case === "declareEnd")
          return rpcResponse("action", { chosenActionIndex: index >= 0 ? index : 0, usedDice: [] })
        }
        case "chooseActive": {
          const ids = (value.candidateIds as number[] | undefined) ?? []
          return rpcResponse("chooseActive", { activeCharacterId: ids[0] ?? 0 })
        }
        case "switchHands":
          return rpcResponse("switchHands", { removedHandIds: [] })
        case "rerollDice":
          return rpcResponse("rerollDice", { diceToReroll: [] })
        case "selectCard": {
          const ids = (value.candidateDefinitionIds as number[] | undefined) ?? []
          return rpcResponse("selectCard", { selectedDefinitionId: ids[0] ?? 0 })
        }
        default:
          return rpcResponse(method, {})
      }
    },
  } as unknown as PlayerIO
}

/** 从权威状态构造生产匹配上下文（与 `plan-player-io` 的 buildMatchContext 同口径） */
export function v3SandboxMatchContextOf(state: GameState, data: GameData): {
  ctx: ActionMatchContext
  skillTypeIndex: ReadonlyMap<number, "normal_attack" | "elemental_skill" | "burst">
} {
  const defIdByEntityId = new Map<number, number>()
  const opponentCharacterIds = new Set<number>()
  for (const who of [0, 1] as const) {
    for (const character of state.players[who].characters) {
      const defId = defIdOf(character)
      if (defId === null) continue
      defIdByEntityId.set(character.id, defId)
      if (who === 1) opponentCharacterIds.add(character.id)
    }
    // P4：支援实体 id → 支援 defId（支援顶替目标用；召唤物 / 状态**不**收）
    for (const support of state.players[who].supports) {
      const defId = defIdOf(support)
      if (defId !== null) defIdByEntityId.set(support.id, defId)
    }
  }
  const selfHandCardDefIds = new Map<number, number>()
  for (const entity of state.players[0].hands) {
    const defId = defIdOf(entity)
    if (defId !== null) selfHandCardDefIds.set(entity.id, defId)
  }
  return {
    ctx: {
      gameData: data,
      opponentCharacterIds,
      opponentActiveId: state.players[1].activeCharacterId,
      defIdByEntityId,
      selfHandCardDefIds,
    },
    skillTypeIndex: buildSkillTypeIndex(data),
  }
}

/** 一次动作决策的匹配结论 */
interface StepVerdict {
  readonly ok: boolean
  readonly code?: string
  readonly detail?: string
  /** 命中的候选在动作表里的下标（`ok = false` ⇒ -1） */
  readonly actionIndex: number
  /** 被选中候选（`ok = false` ⇒ null） */
  readonly candidate: SandboxActionEntry | null
}

/**
 * 用**生产匹配器** `candidateMatchesSpec` 在引擎动作表里找这一步的候选。
 *
 * 原因码只报机械可判的事实：
 * - `wrong_phase`：该决策点根本没有这种 `action_case` 的候选；
 * - `unaffordable`：有候选但**全部**不可行（骰 / 能不足、被控），或候选存在但当前
 *   骰面付不出 `requiredCost`；
 * - `unknown_card` / `unknown_skill`：规格里的 defId 不在手牌 / 技能表里；
 * - `target_illegal`：候选存在且可行，但没有一个满足规格的 target / 伤害 / 弃牌约束。
 */
function verdictOf(input: {
  readonly spec: ActionSpecV1
  readonly actions: readonly SandboxActionEntry[]
  readonly ctx: ActionMatchContext
  readonly skillTypeIndex: ReadonlyMap<number, "normal_attack" | "elemental_skill" | "burst">
}): StepVerdict {
  const spec = input.spec
  const actions = input.actions
  const caseOf = (entry: SandboxActionEntry) => entry.action?.$case
  const sameCase = actions
    .map((entry, index) => ({ entry, index }))
    .filter((item) => caseOf(item.entry) === spec.action_case)
  if (sameCase.length === 0) {
    return {
      ok: false,
      code: "wrong_phase",
      detail: `该决策点没有 ${spec.action_case} 的候选（可选：${actions.map((entry) => caseOf(entry) ?? "?").join(", ") || "（空）"}）`,
      actionIndex: -1,
      candidate: null,
    }
  }
  if (spec.action_case === "playCard" && spec.card_def_id !== undefined) {
    const held = [...input.ctx.selfHandCardDefIds.values()]
    if (!held.includes(spec.card_def_id)) {
      return {
        ok: false,
        code: "unknown_card",
        detail: `手牌里没有 card_def_id=${spec.card_def_id}（当前手牌：${held.join("/") || "（空）"}）`,
        actionIndex: -1,
        candidate: null,
      }
    }
  }
  if (spec.action_case === "useSkill" && spec.skill_def_id !== undefined && !input.skillTypeIndex.has(spec.skill_def_id)) {
    return {
      ok: false,
      code: "unknown_skill",
      detail: `技能表里没有 skill_def_id=${spec.skill_def_id}`,
      actionIndex: -1,
      candidate: null,
    }
  }
  const matched = sameCase.find((item) => candidateMatchesSpec(
    spec,
    item.entry as unknown as RpcAction,
    input.ctx,
    input.skillTypeIndex,
  ))
  if (matched === undefined) {
    // 没有任何候选满足规格：区分"全不可行"与"可行但被规格过滤"
    const viable = sameCase.filter((item) => (item.entry.validity ?? 0) === 0)
    if (viable.length === 0) {
      return {
        ok: false,
        code: "unaffordable",
        detail: `${spec.action_case} 的候选全部不可行（validity=${sameCase.map((item) => item.entry.validity ?? "?").join("/")}）`,
        actionIndex: -1,
        candidate: null,
      }
    }
    return {
      ok: false,
      code: "target_illegal",
      detail: `有 ${viable.length} 个可行 ${spec.action_case} 候选，但没有一个满足本步规格（target / 伤害 / 弃牌约束）`,
      actionIndex: -1,
      candidate: null,
    }
  }
  return { ok: true, actionIndex: matched.index, candidate: matched.entry }
}

/** 一份真实支付方案 */
interface PaymentPlan {
  /** 回给引擎的 `usedDice`（真实骰面） */
  readonly dice: number[]
  /** 充能消耗（不是骰子，进 `energyPaid`） */
  readonly energy: number
  /** 该候选的 `requiredCost`（原样，诊断用） */
  readonly requiredCost: { type: number, count: number }[]
}

/**
 * 真实支付：**不**凭空填万能骰。
 *
 * 1. 优先用引擎自己算好的 `autoSelectedDice`（`applyAutoSelectedDiceToAction` 的产物，
 *    已按 `requiredCost` 做过元素 / `ALIGNED` / 充能校验），再用同一份
 *    `@gi-tcg/utils` 的 `checkDice` 复核；
 * 2. 引擎没给（或复核不过）时，按 `requiredCost` 对**牌面实际骰**做确定性选择：
 *    同色优先、其次万能、最后无色（`VOID`）；
 * 3. 选不出来 / 复核不过 ⇒ null（该步 `unaffordable`，绝不回一个引擎会拒的方案）。
 */
function realPaymentOf(candidate: SandboxActionEntry, player: PlayerState): PaymentPlan | null {
  const requiredCost = (candidate.requiredCost ?? [])
    .map((cost) => ({ type: Number(cost.type ?? 0), count: Number(cost.count ?? 0) }))
    .filter((cost) => cost.count > 0)
  const requirement = new Map<number, number>()
  for (const cost of requiredCost) requirement.set(cost.type, (requirement.get(cost.type) ?? 0) + cost.count)
  const energy = requirement.get(DiceType.Energy) ?? 0
  const diceRequirement = new Map(requirement)
  diceRequirement.delete(DiceType.Energy)
  const required = diceRequirement as unknown as ReadonlyMap<DiceType, number>
  const auto = (candidate.autoSelectedDice ?? []).map((die) => Number(die))
  if (auto.length > 0 && checkDice(required, auto as DiceType[])) {
    return { dice: auto, energy, requiredCost }
  }
  if (diceRequirement.size === 0) return { dice: [], energy, requiredCost }
  if (diceRequirement.has(DiceType.Legend)) return null
  const planned = planDiceFromRequirement(diceRequirement, player.dice)
  if (planned === null) return null
  if (!checkDice(required, planned as DiceType[])) return null
  return { dice: planned, energy, requiredCost }
}

/**
 * 按 `requiredCost` 从**牌面实际骰**里确定性选一组（同色 → 万能 → 无色）。
 *
 * `ALIGNED`（需求类型 8，= 出战角色元素）要求所选骰**同色**（或同色 + 万能），与
 * `@gi-tcg/utils` 的 `checkDice` 同语义；这里只负责"选得出"，合法性由调用方的
 * `checkDice` 复核兜住。
 */
function planDiceFromRequirement(
  requirementIn: ReadonlyMap<number, number>,
  dice: readonly number[],
): number[] | null {
  let requirement = new Map(requirementIn)
  const pool = dice.map((face) => Number(face))
  const picked: number[] = []
  const take = (predicate: (face: number) => boolean, count: number): boolean => {
    let taken = 0
    for (let index = 0; index < pool.length && taken < count;) {
      const face = pool[index]!
      if (predicate(face)) {
        picked.push(face)
        pool.splice(index, 1)
        taken += 1
      } else {
        index += 1
      }
    }
    return taken === count
  }
  const aligned = requirement.get(DiceType.Aligned)
  if (aligned !== undefined) {
    const faces = [...new Set(pool.filter((face) => face !== DiceType.Omni))]
    let chosen: number | null = null
    for (const face of faces) {
      if (pool.filter((item) => item === face).length >= aligned) {
        chosen = face
        break
      }
    }
    if (chosen === null) {
      // 允许"同色 + 万能"：先取一面，再用万能补缺口
      for (const face of faces) {
        if (take((item) => item === face, 1)) {
          chosen = face
          break
        }
      }
      if (chosen === null) return null
      if (!take((item) => item === DiceType.Omni, aligned - picked.length)) return null
    } else if (!take((item) => item === chosen, aligned)) {
      return null
    }
    requirement = new Map([...requirement].filter(([type]) => type !== DiceType.Aligned))
  }
  for (const [type, count] of [...requirement].sort((a, b) => a[0] - b[0])) {
    if (type === DiceType.Void) {
      if (!take(() => true, count)) return null
      continue
    }
    if (type === DiceType.Energy) continue
    if (type > 7) return null
    const exact = pool.filter((face) => face === type).length
    if (exact > 0 && !take((face) => face === type, exact)) return null
    if (!take((face) => face === DiceType.Omni, count - exact)) return null
  }
  return picked
}

/** 影子臂一次决策的读数（该次调用产生的 trace 条目） */
interface ShadowDecision {
  readonly entry: PlanTraceEntry | null
  readonly chosenAction: string | null
  readonly error: string | null
}

/**
 * 影子臂：同一份 notify、同一个 RPC 请求，取它真实的 `chosenActionIndex` 与 trace 条目。
 *
 * `notify` 已由包装层逐拍转发（同一行动面），所以它看到的位置与真实引擎一致。
 */
async function askShadow(
  planIo: PlanPlayerIO,
  request: unknown,
  data: GameData,
  state: GameState,
): Promise<ShadowDecision> {
  try {
    const before = planIo.getTraceFile().entries.length
    const response = await planIo.rpc(request as never) as {
      response?: { $case?: string, value?: { chosenActionIndex?: number } }
    }
    const entries = planIo.getTraceFile().entries
    const entry = entries.length > before ? entries[entries.length - 1]! : null
    const index = Number(response?.response?.value?.chosenActionIndex ?? -1)
    const actions = (request as { request?: { value?: { action?: SandboxActionEntry[] } } }).request?.value?.action ?? []
    const chosen = index >= 0 ? actions[index] : undefined
    const chosenAction = chosen === undefined
      ? null
      : actionTokenOfCandidate(chosen, v3SandboxMatchContextOf(state, data).ctx)
    return { entry, chosenAction, error: null }
  } catch (error) {
    return { entry: null, chosenAction: null, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 归因三键 + 两项 trace 事实（**只**取该条目的生产读数） */
function attributionOf(entry: PlanTraceEntry | null): {
  ruleKey: string | null
  intentKey: string | null
  scriptKey: string | null
  thenMiss: boolean
  checkpointFail: boolean
} {
  if (entry === null) {
    return { ruleKey: null, intentKey: null, scriptKey: null, thenMiss: false, checkpointFail: false }
  }
  const matched = entry.matchedRule
  const ruleKey = matched === null
    ? null
    : formatRuleKey({
      scope: matched.scope,
      priority: matched.priority,
      phaseId: matched.scope === "phase" ? (entry.phaseId ?? null) : null,
      layer: matched.layer,
      layerLabel: matched.layerLabel ?? null,
      intentId: matched.intentId ?? null,
    })
  const intentId = matched?.intentId ?? entry.intent?.id ?? null
  const script = entry.script
  const events = script?.events ?? []
  return {
    ruleKey,
    intentKey: intentId === null ? null : `intent:${intentId}`,
    scriptKey: script === undefined ? null : `script:${script.step}`,
    // 纪律 2：thenMiss 只认生产 trace 的 thenMiss 数组；checkpointFail 只认脚本事件
    thenMiss: (entry.thenMiss?.length ?? 0) > 0,
    checkpointFail: script !== undefined
      && (script.event === "checkpoint_fail" || events.some((event) => event.event === "checkpoint_fail")),
  }
}

/** 引擎候选 → 短令牌（`useSkill:14012` / `playCard:321001` / `switchActive:2301` / `declareEnd`） */
function actionTokenOfCandidate(entry: SandboxActionEntry, ctx: ActionMatchContext): string {
  const inner = entry.action
  const caseName = inner?.$case ?? "unknown"
  if (caseName === "declareEnd") return "declareEnd"
  if (caseName === "useSkill") {
    const skillId = Number(inner?.value?.skillDefinitionId ?? 0)
    return skillId > 0 ? `useSkill:${skillId}` : "useSkill"
  }
  if (caseName === "playCard") {
    const cardId = Number(inner?.value?.cardDefinitionId ?? inner?.value?.cardId ?? 0)
    const defId = ctx.selfHandCardDefIds.get(cardId) ?? cardId
    return defId > 0 ? `playCard:${defId}` : "playCard"
  }
  if (caseName === "elementalTuning") {
    const removed = Number(inner?.value?.removedCardId ?? 0)
    const defId = ctx.selfHandCardDefIds.get(removed) ?? 0
    return defId > 0 ? `elementalTuning:${defId}` : "elementalTuning"
  }
  if (caseName === "switchActive") {
    const target = Number((inner?.value?.targetIds ?? [])[0] ?? 0)
    const defId = ctx.defIdByEntityId.get(target) ?? target
    return defId > 0 ? `switchActive:${defId}` : "switchActive"
  }
  return caseName
}

function actionLabelOf(spec: ActionSpecV1): string {
  const target = spec.skill_def_id ?? spec.card_def_id ?? spec.card_tag ?? spec.target
  return target === undefined ? spec.action_case : `${spec.action_case}:${String(target)}`
}

/** 真引擎 runner：一局真实 `Game` + 生产 `PlanPlayerIO` 影子臂 + 生产匹配器 */
export function createEngineRuleSandboxRunner(): V3RuleSandboxRunner {
  return async (rawInput) => {
    const input = rawInput as V3RuleSandboxInput
    const request = parseV3RuleSandboxRequest(input.request)
    const version = resolveVersion(input.gameVersion)
    let data: GameData
    try {
      data = getData(version) as GameData
    } catch (error) {
      throw new V3RuleSandboxError(
        "engine-unavailable",
        `取不到 ${version} 的引擎数据：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
    const ownDeck = decodeV3SandboxDeck(input.deckCode)
    if (!v3SandboxDraftIsPlanLike(input.draft)) {
      throw new V3RuleSandboxError("invalid-request", "draft 必须是可装载的 GamePlan（V1 / V2）")
    }
    const specs = request.tool === "dry_run_opening" ? (request.opening ?? []) : (request.line ?? [])
    const emptyResult = (code: string, detail: string): V3RuleSandboxResult => ({
      tool: request.tool,
      ok: false,
      steps: [],
      failure: { stepIndex: 0, code, detail },
      requestedSteps: specs.length,
      playedRounds: 0,
      ended: "step-failed",
      planArm: true,
      hand: request.ownHand.slice(),
      dice: request.ownDice.slice(),
      characters: ownDeck.characters,
      thenMissKeys: [],
      checkpointFailKeys: [],
      draftUsed: true,
      thenMiss: [],
      checkpointFails: [],
      guards: SANDBOX_GUARDS,
    })
    const handIssues = v3RuleSandboxHandIssues(request.ownHand, ownDeck)
    if (handIssues.length > 0) {
      return emptyResult("hand_not_in_deck", `指定手牌不合法（${handIssues.length} 项）：${handIssues.join("；")}`)
    }
    for (const defId of request.ownHand) {
      if (data.entities.get(defId) === undefined) {
        return emptyResult("unknown_card", `手牌 ${defId} 在本版本数据里不存在`)
      }
    }

    const seeds = deriveGameSeeds(V3_RULE_SANDBOX_SEED)
    const ownDeckConfig: DeckConfig = { characters: ownDeck.characters, cards: ownDeck.cards, noShuffle: true }

    // ① 真引擎**正常开机**：initHands → initActives(chooseActive + onBattleBegin) → roll →
    //    onActionPhase，并在首个 action RPC 处捕获 R1 action-start 的冻结状态。
    //    这样开局被动（愿力 / onBattleBegin 一类）按真实引擎生效，不是手搓初态能替代的。
    const resolvedDraft = resolveV3SandboxDraft(input.draft)!
    const planIo = createSandboxPlanIo({
      draft: resolvedDraft,
      data,
      deckCode: input.deckCode,
      version,
      searchSeed: seeds.seeds.search,
    })
    const boot = await bootSandboxOpeningPosition({
      data,
      version,
      decks: [ownDeckConfig, ownDeckConfig],
      planIo,
      randomSeed: seeds.seeds.dice,
    })

    // ② 在**已开局位置**上落声明手牌 / 骰面（不重跑开局事件）
    const applied = applyV3SandboxDeclaredInputs(boot.actionStart, request, data)
    planIo.notify({ state: exposeState(0, applied.state), mutation: [] })

    // ③ 开局保真度审计：开局事件若改过骰 / 手牌，声明值就会抹掉那一步效果 ⇒ 明确 unavailable
    const rollEnd = boot.rollEnd ?? boot.actionStart
    const openingAudit = v3SandboxOpeningFidelityOf({
      rollEndDice: rollEnd.players[0].dice,
      actionStartDice: boot.actionStart.players[0].dice,
      declaredDice: request.ownDice,
      rollEndHand: handDefIdsOf(rollEnd),
      actionStartHand: handDefIdsOf(boot.actionStart),
      declaredHand: request.ownHand,
    })
    const unavailable = openingAudit.unavailable
    const openingInfo = {
      base: "engine-boot" as const,
      events: ["initHands", "initActives", "onBattleBegin", "roll", "onActionPhase"] as const,
      activeCharacterDefId: defIdOf(activeCharacterOf(boot.actionStart, 0) ?? undefined),
      engineDealtHand: boot.engineDealtHand,
      engineRolledDice: boot.engineRolledDice,
      declaredHandApplied: true,
      declaredDiceApplied: true,
      openingTouchedDice: openingAudit.openingTouchedDice,
      openingTouchedHand: openingAudit.openingTouchedHand,
    }

    const steps: V3RuleSandboxStepResult[] = []
    if (request.tool === "dry_run_opening") {
      const attribution = attributionOf(boot.openingEntry)
      const openingLabel = `chooseActive:${openingInfo.activeCharacterDefId ?? 0}`
      steps.push({
        index: 0,
        round: 1,
        action: openingLabel,
        ok: true,
        paidDice: [],
        // before = roll 结束（onActionPhase 之前）；after = 应用声明手牌 / 骰面之后的实际开局位
        // ⇒ 与下一步的 before 连续（口径见 `V3RuleSandboxStepResult.after`）
        before: snapshotOf(rollEnd),
        after: snapshotOf(applied.state),
        ruleKey: attribution.ruleKey,
        intentKey: attribution.intentKey,
        scriptKey: attribution.scriptKey,
        thenMiss: attribution.thenMiss,
        checkpointFail: attribution.checkpointFail,
        executed: true,
        expectedAction: null,
        chosenAction: openingLabel,
        diverged: false,
        requiredCost: [],
        energyPaid: 0,
        usedDice: 0,
        diceBefore: rollEnd.players[0].dice.length,
        diceAfter: boot.actionStart.players[0].dice.length,
        selfHpBefore: totalHpOf(rollEnd, 0),
        selfHpAfter: totalHpOf(boot.actionStart, 0),
        oppHpBefore: totalHpOf(rollEnd, 1),
        oppHpAfter: totalHpOf(boot.actionStart, 1),
        energyBefore: activeEnergyOf(rollEnd, 0),
        energyAfter: activeEnergyOf(boot.actionStart, 0),
        matchedRuleKey: attribution.ruleKey,
        matchedReason: boot.openingEntry?.matchedRule?.reason ?? null,
      })
    }

    const run = await runSandboxGame({
      state: applied.state,
      rounds: request.rounds,
      // V4 声明盘面：起点可能是 R2+，回合上界按**相对**起点算（旧行为 startRound=1 时不变）
      startRound: applied.scenario.round,
      specs,
      planIo,
      data,
      steps,
    })
    const openingOffset = request.tool === "dry_run_opening" ? 1 : 0
    const declaredSteps = run.steps.length - openingOffset
    const firstFailure = run.steps.find((step) => !step.ok) ?? null
    const exhausted = run.specStepsAttempted >= specs.length && declaredSteps >= specs.length
    const failure = firstFailure !== null
      ? {
        stepIndex: firstFailure.index,
        ...(firstFailure.code === undefined ? {} : { code: firstFailure.code }),
        ...(firstFailure.detail === undefined ? {} : { detail: firstFailure.detail }),
      }
      : exhausted && unavailable.length === 0
        ? undefined
        : unavailable.length > 0
          // 位置本身不保真（开局事件改过骰 / 手牌，声明值会抹掉那一步效果）⇒ 不许报 ok
          ? {
            stepIndex: openingOffset,
            code: "unsupported_position",
            detail: `这次干跑的位置不保真（${unavailable.join(", ")}）：开局事件改写过骰 / 手牌，`
              + `声明的对应值会抹掉那一步的引擎效果。步级判定仍按真实引擎给出，但整包不判 ok`,
          }
          : {
            stepIndex: declaredSteps + openingOffset,
            code: run.roundLimitHit ? "round_limit" : "line_not_reached",
            detail: run.roundLimitHit
              ? `声明线有 ${specs.length} 步，但在 rounds=${request.rounds} 内只走到第 ${declaredSteps} 步：加到更多回合或缩短线`
              : `声明线有 ${specs.length} 步，只走到第 ${declaredSteps} 步（对局在之前收束）`,
          }
    return {
      tool: request.tool,
      ok: firstFailure === null && exhausted && unavailable.length === 0,
      steps: run.steps,
      ...(failure === undefined ? {} : { failure }),
      ...(unavailable.length === 0 ? {} : { unavailable }),
      opening: openingInfo,
      ...(applied.scenario.applied ? { scenario: applied.scenario } : {}),
      requestedSteps: specs.length,
      playedRounds: run.playedRounds,
      ended: firstFailure !== null
        ? "step-failed"
        : unavailable.length > 0
          ? "unsupported"
          : exhausted
            ? "steps-exhausted"
            : run.winner !== null
              ? "game-over"
              : "round-limit",
      planArm: true,
      hand: applied.hand,
      dice: applied.dice,
      characters: ownDeck.characters,
      ...(run.r1EndDice === undefined ? {} : { r1EndDice: run.r1EndDice }),
      ...(run.r1EndEnergy === undefined ? {} : { r1EndEnergy: run.r1EndEnergy }),
      ...(run.r1EndDice === undefined ? {} : { r1EndAt: "r1-action-phase-end" as const }),
      thenMissKeys: run.thenMissKeys,
      checkpointFailKeys: run.checkpointFailKeys,
      draftUsed: true,
      thenMiss: run.thenMissKeys,
      checkpointFails: run.checkpointFailKeys,
      guards: applied.scenario.applied ? [...SANDBOX_GUARDS, SCENARIO_GUARD] : SANDBOX_GUARDS,
    }
  }
}

/** 一局干跑的读数 */
interface SandboxRunOutcome {
  readonly steps: V3RuleSandboxStepResult[]
  readonly specStepsAttempted: number
  readonly playedRounds: number
  readonly roundLimitHit: boolean
  readonly winner: 0 | 1 | null
  readonly finalState: GameState
  readonly r1EndDice?: readonly number[]
  readonly r1EndEnergy?: readonly { characterDefId: number, energy: number }[]
  readonly thenMissKeys: readonly string[]
  readonly checkpointFailKeys: readonly string[]
}

/**
 * 跑一局真实引擎干跑（**单局 + 影子臂**）。
 *
 * 己方 IO：
 * - `notify` 原样转发给影子 `PlanPlayerIO`（**同一行动面**）；
 * - `action`：先让影子臂在同一请求上真实决策（拿 `chosenActionIndex` 与 trace 条目），
 *   再按声明规格匹配并执行；`usedDice` = `realPaymentOf` 算出的真实支付；
 * - 其它 RPC（chooseActive / switchHands / rerollDice / selectCard）直接交给影子臂，
 *   保证计划状态机与真实批跑一致。
 *
 * 截断：`onPause` 里 `roundNumber > rounds` ⇒ 终止；声明步失败 ⇒ 立即终止（后面的步不判）。
 */
async function runSandboxGame(options: {
  readonly state: GameState
  readonly rounds: 1 | 2
  /**
   * 干跑起点的回合数（V4 `scenario.round`；缺省/旧行为 = 1）。
   *
   * `rounds` 的原义是「从起点起跑几个回合」。旧沙盒起点恒为 R1，所以两者混同；
   * 声明盘面把起点抬到 R2 之后，必须把它换成**相对**上界 `startRound + rounds - 1`，
   * 否则中盘场景一走第一步就撞 `round_limit`（实测如此）。`startRound = 1` 时
   * `1 + rounds - 1 === rounds` ⇒ 旧行为逐值不变。
   */
  readonly startRound?: number
  readonly specs: readonly ActionSpecV1[]
  readonly planIo: PlanPlayerIO
  readonly data: GameData
  readonly steps: readonly V3RuleSandboxStepResult[]
}): Promise<SandboxRunOutcome> {
  const planIo = options.planIo
  const specs = options.specs
  const startRound = options.startRound ?? 1
  /** 相对上界 → 绝对回合上界（`startRound = 1` 时等于 `options.rounds`，旧行为不变） */
  const roundLimit = options.rounds + startRound - 1
  const pendingSteps: V3RuleSandboxStepResult[] = []
  const thenMissKeys: string[] = []
  const checkpointFailKeys: string[] = []
  let cursor = 0
  let pending: { draft: MutableStep } | null = null
  let aborted = false
  let r1EndDice: readonly number[] | undefined
  let r1EndEnergy: readonly { characterDefId: number, energy: number }[] | undefined
  const gameHolder: { current: Game | null } = { current: null }

  const finalizePending = (state: GameState): void => {
    if (pending === null) return
    pending.draft.after = snapshotOf(state)
    pending.draft.compat.diceAfter = state.players[0].dice.length
    pending.draft.compat.selfHpAfter = totalHpOf(state, 0)
    pending.draft.compat.oppHpAfter = totalHpOf(state, 1)
    pending.draft.compat.energyAfter = activeEnergyOf(state, 0)
    pendingSteps.push(pending.draft.toStep())
    pending = null
  }

  const recordShadowKeys = (entry: PlanTraceEntry | null): void => {
    if (entry === null) return
    for (const key of entry.thenMiss ?? []) thenMissKeys.push(`${entry.method}:R${entry.round}:${key}`)
    const script = entry.script
    const events = script?.events ?? []
    if (script !== undefined && (script.event === "checkpoint_fail" || events.some((event) => event.event === "checkpoint_fail"))) {
      checkpointFailKeys.push(`${entry.method}:R${entry.round}:${script.intent}:${script.step}`)
    }
  }

  const armIo: PlayerIO = {
    notify: (notification: unknown) => {
      planIo.notify(notification as never)
    },
    rpc: async (request: unknown) => {
      const req = request as { request?: { $case?: string, value?: Record<string, unknown> } }
      const method = req.request?.$case ?? ""
      if (method !== "action") {
        // 其它决策面交给真计划臂（与批跑同一执行面），沙盒不另造策略
        return planIo.rpc(request as never)
      }
      const game = gameHolder.current
      const state = game?.state ?? null
      if (game === null || state === null) {
        return rpcResponse("action", { chosenActionIndex: 0, usedDice: [] })
      }
      if (state.roundNumber > roundLimit) {
        game.terminate()
        return rpcResponse("action", { chosenActionIndex: 0, usedDice: [] })
      }
      // 上一步结算完成 ⇒ 先落它的 after（该决策点的权威状态）
      finalizePending(state)
      const actions = (req.request?.value?.action as SandboxActionEntry[] | undefined) ?? []
      const endIndex = findDeclareEnd(actions)
      if (aborted) {
        return rpcResponse("action", { chosenActionIndex: endIndex >= 0 ? endIndex : 0, usedDice: [] })
      }
      const spec = specs[cursor]
      if (spec === undefined) {
        // 声明序列走完：收尾（宣布结束，把回合让出去），不再记步
        return rpcResponse("action", { chosenActionIndex: endIndex >= 0 ? endIndex : 0, usedDice: [] })
      }
      cursor += 1
      const { ctx, skillTypeIndex } = v3SandboxMatchContextOf(state, options.data)
      // 影子臂：同一份请求、同一个位置（先问，再执行；顺序固定保证确定性）
      const shadow = await askShadow(planIo, request, options.data, state)
      const attribution = attributionOf(shadow.entry)
      recordShadowKeys(shadow.entry)
      let verdict = verdictOf({ spec, actions, ctx, skillTypeIndex })
      let payment: PaymentPlan | null = null
      if (verdict.ok && verdict.candidate !== null) {
        payment = realPaymentOf(verdict.candidate, state.players[0])
        if (payment === null) {
          verdict = {
            ok: false,
            code: "unaffordable",
            detail: `${spec.action_case} 的候选存在但当前骰面 / 充能付不出 requiredCost（不替你借骰）`,
            actionIndex: -1,
            candidate: null,
          }
        }
      }
      const before = snapshotOf(state)
      const chosenToken = verdict.ok && verdict.candidate !== null
        ? actionTokenOfCandidate(verdict.candidate, ctx)
        : null
      const diverged = shadow.chosenAction !== null && chosenToken !== null && shadow.chosenAction !== chosenToken
      const draft: MutableStep = {
        index: 0,
        round: state.roundNumber,
        action: actionLabelOf(spec),
        ok: verdict.ok,
        ...(verdict.code === undefined ? {} : { code: verdict.code }),
        ...(verdict.detail === undefined ? {} : { detail: verdict.detail }),
        paidDice: verdict.ok ? (payment?.dice ?? []) : [],
        before,
        after: before,
        ruleKey: attribution.ruleKey,
        intentKey: attribution.intentKey,
        scriptKey: attribution.scriptKey,
        thenMiss: attribution.thenMiss,
        checkpointFail: attribution.checkpointFail,
        executed: verdict.ok,
        expectedAction: shadow.chosenAction,
        chosenAction: verdict.ok ? chosenToken : null,
        diverged,
        requiredCost: payment?.requiredCost ?? [],
        energyPaid: payment?.energy ?? 0,
        matchedReason: shadow.entry?.matchedRule?.reason ?? null,
        compat: {
          diceBefore: state.players[0].dice.length,
          selfHpBefore: totalHpOf(state, 0),
          oppHpBefore: totalHpOf(state, 1),
          energyBefore: activeEnergyOf(state, 0),
          diceAfter: state.players[0].dice.length,
          selfHpAfter: totalHpOf(state, 0),
          oppHpAfter: totalHpOf(state, 1),
          energyAfter: activeEnergyOf(state, 0),
        },
        toStep(): V3RuleSandboxStepResult {
          return {
            index: 0,
            round: this.round,
            action: this.action,
            ok: this.ok,
            ...(this.code === undefined ? {} : { code: this.code }),
            ...(this.detail === undefined ? {} : { detail: this.detail }),
            paidDice: this.paidDice,
            before: this.before,
            after: this.after,
            ruleKey: this.ruleKey,
            intentKey: this.intentKey,
            scriptKey: this.scriptKey,
            thenMiss: this.thenMiss,
            checkpointFail: this.checkpointFail,
            executed: this.executed,
            expectedAction: this.expectedAction,
            chosenAction: this.chosenAction,
            diverged: this.diverged,
            requiredCost: this.requiredCost,
            energyPaid: this.energyPaid,
            usedDice: diceCostOf(this.requiredCost),
            diceBefore: this.compat.diceBefore,
            diceAfter: this.compat.diceAfter,
            selfHpBefore: this.compat.selfHpBefore,
            selfHpAfter: this.compat.selfHpAfter,
            oppHpBefore: this.compat.oppHpBefore,
            oppHpAfter: this.compat.oppHpAfter,
            energyBefore: this.compat.energyBefore,
            energyAfter: this.compat.energyAfter,
            matchedRuleKey: this.ruleKey,
            matchedReason: this.matchedReason,
          }
        },
      }
      pending = { draft }
      if (!verdict.ok) {
        // 断点：不执行、不假装跳过；立即终止，后面的步不判
        aborted = true
        return rpcResponse("action", { chosenActionIndex: endIndex >= 0 ? endIndex : 0, usedDice: [] })
      }
      return rpcResponse("action", {
        chosenActionIndex: verdict.actionIndex,
        usedDice: payment?.dice ?? [],
      })
    },
  } as unknown as PlayerIO

  let game: Game
  try {
    game = new Game(options.state)
  } catch (error) {
    throw new V3RuleSandboxError(
      "engine-unavailable",
      `引擎构造失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  gameHolder.current = game
  game.players[0].io = armIo
  game.players[1].io = inertPlayerIo()

  let winner: 0 | 1 | null = null
  let roundLimitHit = false
  const originalOnPause = game.onPause
  game.onPause = async (state, mutations, canResume) => {
    if (originalOnPause) await originalOnPause(state, mutations, canResume)
    // 上一步的结算点：相位暂停点 = 该动作效果全部结算完的位置
    finalizePending(state)
    // R1 边界：action 相位刚收束、end 相位尚未执行（未弃骰 / 未摸牌）
    if (r1EndDice === undefined && state.roundNumber === 1 && state.phase === "end") {
      r1EndDice = [...state.players[0].dice]
      r1EndEnergy = state.players[0].characters.map((character) => ({
        characterDefId: defIdOf(character) ?? 0,
        energy: energyValueOf(character),
      }))
    }
    if (aborted || state.roundNumber > roundLimit) {
      if (state.roundNumber > roundLimit) roundLimitHit = true
      game.terminate()
    }
  }

  try {
    winner = await game.start()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/terminat|abort|cancel/i.test(message)) {
      throw new V3RuleSandboxError("engine-failed", `引擎执行失败：${message}`, { cause: error })
    }
  }
  const finalState = game.state ?? options.state
  finalizePending(finalState)
  // 编号：开局步（若有）恒 0，其后按真实尝试顺序
  const ordered = [...options.steps, ...pendingSteps]
  const steps = ordered.map((step, index) => ({ ...step, index }))
  return {
    steps,
    specStepsAttempted: cursor,
    playedRounds: Math.min(Math.max(0, (finalState.roundNumber ?? 0) - startRound + 1), options.rounds),
    roundLimitHit,
    winner,
    finalState,
    ...(r1EndDice === undefined ? {} : { r1EndDice }),
    ...(r1EndEnergy === undefined ? {} : { r1EndEnergy }),
    thenMissKeys,
    checkpointFailKeys,
  }
}

/** 可变步骤草稿（`after` 在结算点回填；编号在收束后统一补） */
interface MutableStep {
  index: number
  round: number
  action: string
  ok: boolean
  code?: string
  detail?: string
  paidDice: readonly number[]
  before: V3RuleSandboxSnapshot
  after: V3RuleSandboxSnapshot
  ruleKey: string | null
  intentKey: string | null
  scriptKey: string | null
  thenMiss: boolean
  checkpointFail: boolean
  executed: boolean
  expectedAction: string | null
  chosenAction: string | null
  diverged: boolean
  requiredCost: readonly { readonly type: number, readonly count: number }[]
  energyPaid: number
  matchedReason: string | null
  /** 派生别名的原始读数（before 在记录时取，after 在结算点回填） */
  compat: {
    diceBefore: number
    selfHpBefore: number
    oppHpBefore: number
    energyBefore: number | null
    diceAfter: number
    selfHpAfter: number
    oppHpAfter: number
    energyAfter: number | null
  }
  toStep(): V3RuleSandboxStepResult
}

/** 骰费数量（`requiredCost` 除 `ENERGY` 外之和；调和 = 0） */
function diceCostOf(requiredCost: readonly { readonly type: number, readonly count: number }[]): number {
  return requiredCost.reduce((total, cost) => total + (cost.type === DiceType.Energy ? 0 : cost.count), 0)
}

function findDeclareEnd(actions: readonly SandboxActionEntry[]): number {
  return actions.findIndex((entry) => entry.action?.$case === "declareEnd")
}
