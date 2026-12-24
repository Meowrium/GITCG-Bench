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
 * GamePlanV1 的 when 字段求值：对玩家视角 state（Pb State）求值字段路径。
 * 字段白名单见设计文档 §2.2；未知字段在运行时解析为 undefined（条件恒假），
 * 校验期由 validate.ts 直接拒绝。
 */

import type { GameData } from "@gi-tcg/core"
import { ActionValidity, DiceType, type Notification, type ReadonlyDiceRequirement } from "@gi-tcg/typings"
import type { RpcAction } from "./action-match.js"
import type { PlanConditionOp, SimpleWhenConditionV1, WhenConditionV1 } from "./game-plan-v1.js"
import { isAnyOfWhenCondition } from "./game-plan-v1.js"
import { resolveThreatField, shieldTotal, MAX_THREAT_ACTIONS } from "./threat.js"
import { probHoldAtLeastOne } from "./dice-prior.js"
import type { OpponentEstimateSnapshot } from "./opp-estimate.js"
// V4 战术谓词（2026-12-09 提案「场上战术谓词补齐」）的两个共用品：
// - `end-phase-projection.ts` 的**投影内核**（`endPhase.ifBothEndNow.*` 的唯一实现，
//   Stage 2 的 `turn-solver.ts` 复用同一函数与同一证据接口）；
// - `canActOfCharacter` / `isFrozenCharacter`：控制状态的唯一判据（不在本文件另写一份位运算）。
// 依赖方向：end-phase-projection → fields 只有 **type-only** 引用（Pb 视图类型），
// 编译后擦除，故不存在运行时模块环路。
import type { EndPhaseEngineSnapshot } from "./end-phase-engine.js"
import {
  canActOfCharacter,
  endPhaseProjectionInputFromPbView,
  isFrozenCharacter,
  NO_END_PHASE_TRIGGER_WHY,
  projectEndPhaseIfBothEndNow,
  type EndPhaseFacts,
  type EndPhaseProjection,
} from "./end-phase-projection.js"
// L1-6（调和可达性字段）：**只读复用** spend-planner 的三个已导出纯函数——
// `reachableAfterTunings`（引擎口径的逐次调和模拟）· `payableOf`（chooseDice 精确支付）
// · `demandOfCost`（费用 → 骰子多重集 + ENERGY 需求，P1 的 `demandOf` 同源实现）。
// 刻意**不复制语义**：可达性口径的唯一来源仍是 spend-planner（规划器与树共用同一个模拟器）。
//
// 循环依赖说明（有意为之，已验证）：fields ← action-match ← spend-planner ← fields。
// 三个被引用的符号都是 `export function` 声明（**函数声明提升**），故即便处于
// 模块图环路中、被引用模块体尚未求值，绑定也已可用；反向（action-match 读 fields 的
// `ELEMENT_NAMES` / `auraNameOf`）同样只在函数体内取用，无顶层求值顺序风险。
import { demandOfCost, payableOf, reachableAfterTunings } from "./spend-planner.js"

export type PbViewState = NonNullable<Notification["state"]>
export type PbViewCharacter = PbViewState["player"][number]["character"][number]
export type PbViewPlayer = PbViewState["player"][number]

/** 技能类型短名（F2 的 `self.skillUsedThisTurn.<type>` 命名域与 then.skill_type 同域） */
export type SkillTypeName = "normal_attack" | "elemental_skill" | "burst"

/**
 * 稳定序列化：递归按键名排序、丢弃 undefined（与 JSON.stringify 语义一致）。
 * 签名匹配不能依赖对象键序（trace 侧 notify 对象与 eval 侧 exposeState 重建
 * 对象的键序没有任何契约保证）。
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/**
 * 对齐签名：玩家视角 state 的规范化 JSON（键序稳定）。
 * 归一化 PlayerStatus（rpc 决策时刻为 ACTING=4，暂停点为 UNSPECIFIED=0），
 * 其余字段原样。oracle 回算侧用 exposeState(side, engineState) 重算匹配。
 */
export function planStateSignature(state: PbViewState): string {
  return stableStringify({
    ...state,
    player: state.player.map((p) => ({ ...p, status: 0 })),
  })
}

/**
 * B8：回合首位行动者快照的**唯一判定点**（PlanPlayerIO 与单测共用，避免两套语义）。
 *
 * `previousRoundNumber` 初值 = {@link ROUND_FIRST_MOVER_UNSEEN}（还没观察过任何回合）。
 * 返回 `null` = 同一回合、快照不改写（行动窗切换 / 快速动作 / 宣布结束都不改）。
 *
 * 三种 `undefined`（= 不可求值，引用它的原子条件恒假）：
 * 1. `roundNumber === 0`：开局（chooseActive / switchHands / rerollDice）没有回合首位玩家；
 * 2. 首次观察就已在 >= 1 回合（`previousRoundNumber === UNSEEN`）：错过回合开始，不追溯猜；
 * 3. 静态回放根本不调用本函数（不注入快照）。
 */
export const ROUND_FIRST_MOVER_UNSEEN = -1

export function roundFirstMoverSnapshotOf(input: {
  roundNumber: number
  currentTurn: number
  previousRoundNumber: number
}): { roundFirstMover: 0 | 1 | undefined } | null {
  if (input.roundNumber === input.previousRoundNumber) return null
  if (input.roundNumber === 0) return { roundFirstMover: undefined }
  if (input.previousRoundNumber === ROUND_FIRST_MOVER_UNSEEN) return { roundFirstMover: undefined }
  return { roundFirstMover: input.currentTurn === 0 ? 0 : 1 }
}

/** 字段求值上下文 */
export interface PlanFieldContext {
  state: PbViewState
  side: 0 | 1
  /**
   * B8 回合首位行动者快照（**内部字段**，不开放为计划顶层声明，也不单独作为计划字段）。
   *
   * 由 PlanPlayerIO 在**回合开始**（回合号变化、任何行动窗切换之前）从引擎玩家视角的
   * currentTurn 记一次；同一回合后续行动 / 快速动作 / 宣布结束都不改写它。
   * 缺省（**静态回放**、回合 0 开局、或 IO 首次观察时已错过回合开始）⇒ undefined，
   * 此时 self.firstMoverThisRound 求值为 undefined、引用它的原子条件一律为假
   * （不得用决策时刻的 currentTurn 补猜）。
   *
   * 契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md
   */
  roundFirstMover?: 0 | 1
  /** 当前命中阶段 id；无阶段命中时为 "none" */
  phaseId: string | null
  /** 本回合内本方已执行的 action 次数（IO 侧计数） */
  actionsTakenThisTurn: number
  gameData: GameData
  /**
   * 对手牌表（卡牌 defId → 携带张数）：**赛前明牌信息**（明牌表赛制下双方
   * 牌表公开），不是上帝视角——不跟踪对手已打出/弃置的牌，只作先验。
   * 由 batch-runner 按本局实际对手牌表注入；缺省时 opp.hand.hasCardP.* 恒 undefined。
   */
  opponentDeckCards?: ReadonlyMap<number, number>
  /**
   * 对手手牌隐藏信息估计快照（opp-estimate.ts，`opp.estimate.*` 字段组）：
   * 明牌表先验 + 对局内揭示跟踪的逐副本扣减。由 PlanPlayerIO 在决策时刻现算注入；
   * **缺省（未注入对手牌表 / 静态回放无跟踪状态）⇒ opp.estimate.* 恒 undefined**
   * （条件恒假），与 opp.hand.hasCardP.* 的口径一致。
   *
   * L1-8 起同一个快照**另作 threat 后验腿的可选入参**（`opp.threat.lethalPPost` /
   * `opp.threat.burstPPost`）：缺省时这两个字段逐位回落静态 lethalP / burstP。
   */
  opponentEstimate?: OpponentEstimateSnapshot
  /**
   * V4 结束阶段投影的**证据源**（`end-phase-projection.ts` 的 `EndPhaseFacts`）。
   *
   * 注入方式（唯一的挂载点，本文件不做任何数据加载）：
   * - 运行期：`PlanPlayerIO` 在注入 `opponentEstimate` 的同一处构造
   *   `endPhaseFactsOf(gameData, { gameVersion })`（**按局缓存一次**，卡面扫描按版本 memoize）；
   * - 静态回放：`plan-replay.ts` 若能确定版本则同样注入，不确定 ⇒ 不注入。
   *
   * 缺省（未注入）⇒ `endPhase.ifBothEndNow.*` 恒 `undefined`（= 未知，条件恒假），
   * **绝不回落成 0**。与 `opponentDeckCards` / `opponentEstimate` 的缺省口径一致。
   */
  endPhaseFacts?: EndPhaseFacts
  /**
   * V4 结束阶段投影的**引擎臂预计算结果**（`end-phase-engine.ts` 的 `EndPhaseEngineSnapshot`）。
   *
   * 为什么是预计算值而不是函数：字段求值同步，引擎臂是异步（`Game.start()` 与全部 PlayerIO
   * rpc 都是 async）。由注入方在决策时刻之前算好（缓存 key = `planStateSignature(state)`），
   * 这里只做同步读取。
   *
   * 语义优先级：**只要给了本字段，就以它为准**（引擎在同一份认证克隆上真跑过，比静态证据臂
   * 更强）；`status: "unknown"` ⇒ 字段落 `undefined`，**不回落静态臂**——因为回落会让"引擎
   * 说不可判"的场面被静态上界悄悄覆盖，破坏归因。缺省 ⇒ 走静态臂（`endPhaseFacts`）。
   */
  endPhaseSnapshot?: EndPhaseEngineSnapshot
  /**
   * 当前决策点引擎给出的**合法候选**（仅 `validity === ActionValidity.VALID`），
   * 位于 `handPolicy` / 预算闸过滤之前、且与意图私有手牌限制无关。`cand.exists.*`
   * 只消费这份公开候选面，避免入口被自身过滤结果反向决定。
   *
   * 缺省（旧日志、静态回放、opening 钩子、无候选路径）⇒ `cand.exists.*` 一律
   * `undefined`（不可评估，条件恒假但**不得**读成 false 负样本）。
   */
  publicCandidates?: readonly RpcAction[]
  /**
   * 方向五：`cand.exists.*` 的决策点内读数累计器（仅 PlanPlayerIO 注入；旧路径缺省）。
   * 由 `resolveCandExistsField` 就地累加，供 trace/漏斗分析读取；不改任何求值语义。
   */
  candPredicateReads?: CandPredicateReads

  // ── 序列设施字段的求值状态（F1/F2；全部可选，缺省 = 未设置/false/"none"）──
  /**
   * F1 对局作用域 flag（PlanPlayerIO 的 gameFlags）。仅在**规则被实际选中**时置位，
   * 跨回合持久。缺省（静态回放等场景）= 空集 → `plan.flag.*` 恒 false。
   */
  gameFlags?: ReadonlySet<string>
  /** F1 回合作用域 flag（PlanPlayerIO 的 turnFlags）；回合切换时清零。缺省 = 空集 */
  turnFlags?: ReadonlySet<string>
  /** F2 本回合己方最后选中的动作种类（回合首动为 "none"；缺省 = "none"） */
  lastActionCase?: string
  /** F2 本回合己方已用过的技能类型集合（缺省 = 空集） */
  skillUsedThisTurn?: ReadonlySet<SkillTypeName>
  /** F2 本回合己方已打出过的卡 defId 集合（缺省 = 空集） */
  cardPlayedThisTurn?: ReadonlySet<number>
  /**
   * L1-9：**本回合**己方已花骰数（骰池净支出，口径见下）。作用域 = 回合
   * （与 `cardPlayedThisTurn` / `actionsTakenThisTurn` 同族：turn 键变化即清零，
   * **不是**整局计数），计数点 = plan-player-io 的 `recordChosenAction`（动作被真正
   * 选中才累计，与 F2/F6 同址）。
   *
   * 口径（唯一来源 = 引擎实际扣减面）：每条被选中动作累加**净支付枚数** =
   * 非调和动作的 `usedDice.length`（引擎 `game.ts` 校验 `checkDice` 后逐枚 splice 的
   * 那一份），**调和记 0**（引擎对 elementalTuning 先扣 1 枚、再 `resetDice` 补 1 枚
   * 出战元素骰 ⇒ 骰池净支出为 0；调和的手牌成本由 `hand.count` / `self.tuningsThisGame`
   * 另行表达）。刻意**不用**动作定价（`requiredCost` 计数和）：减费 / 行动级折扣下
   * 定价 ≠ 真实支付。
   *
   * 缺省（**旧语料**的静态回放 / 手工构造 ctx，未注入执行期计数）= **0**（与 F6 计数同族：
   * 计数域上"还没花" 与 "读不到" 是同一件事，且 `>= N` / `== 0` 两种写法都必须可判）。
   * **静态回放不再恒 0**（L1-9 收尾批，2026-10-10）：`plan-replay.ts` 的逐点计数快照按游戏内
   * 回合键累加 trace 的 `chosen.diceSpent`（增量可选键）⇒ 带该键的语料**按真值**求值；
   * 只有旧语料（无该键）与 opening 三节回落本缺省值 0（下界，口径见 plan-replay.ts 文件头）。
   */
  diceSpentThisTurn?: number

  // ── 整局计数（F6 / L1-10；与上面回合作用域字段的**本质区别 = 回合切换不清零**）──
  /**
   * F6 整局计数：本局己方**已打出**的卡 defId → 次数（打出动作的提交点 = plan-player-io
   * 的 `recordChosenAction`，与 `cardPlayedThisTurn` 同址，但**不**随回合键变化清零）。
   * 缺省（旧语料静态回放 / 手工构造 ctx）= 空表 ⇒ `self.cardPlayedThisGame.<defId>` 恒 0。
   */
  cardPlayedThisGame?: ReadonlyMap<number, number>
  /** F6 整局计数：本局己方已执行的调和（elementalTuning）次数。缺省 = 0 */
  tuningsThisGame?: number
  /**
   * F6 整局计数：本局对手**可见**打出/弃置的卡 defId → 次数（逐副本）。
   * 来源 = 引擎 mutation 流的公开揭示（口径唯一来源 = trace.ts 的
   * {@link isOppRevealedPlay}）：`removeEntity` 的事件牌打出 / 可见弃置，以及
   * `moveEntity` 从手牌公开打出装备 / 支援；共同前提 who = 对手、defId > 0。
   * 调和 / 溢出等隐藏来源被引擎把 defId 置 0 ⇒ 不计。缺省 = 空表 ⇒ 该字段恒 0。
   */
  oppCardPlayedThisGame?: ReadonlyMap<number, number>
  /**
   * 严格运行期缺失检查（指标求值使用，缺省 false = 旧行为逐字节不变）：
   * true 时，任何运行期未提供状态的字段（`phase` 为 null、`actionsTakenThisTurn` 非有限数、
   * 序列运行期计数/flag/动作史为 `undefined`、`opp.threat.(lethalPPost|burstPPost)` 缺后验
   * 快照）均返回 `undefined`，不再静默补成 `"none"` / `false` / `0` / 静态先验。
   */
  readonly strictMissingRuntimeFields?: boolean
}

/** `cand.exists.*` 逐字段评估读数（分母 = 被求值的原子条件次数） */
export interface CandPredicateReads {
  evaluated: number
  truthy: number
  notEvaluable: number
  byField: Record<string, { evaluated: number; truthy: number; notEvaluable: number }>
}

/** DeckConfig.cards（每张携带卡一个条目）→ defId 携带张数表 */
export function cardCountMapOf(cards: readonly number[]): Map<number, number> {
  const m = new Map<number, number>()
  for (const id of cards) m.set(id, (m.get(id) ?? 0) + 1)
  return m
}

export const ELEMENT_NAMES = [
  "cryo", "hydro", "pyro", "electro", "anemo", "geo", "dendro",
] as const
export type ElementName = (typeof ELEMENT_NAMES)[number]

/** DiceType 枚举值（= proto）：1..7 元素，8 万能，0 未指定 */
export const DICE_TYPE_BY_ELEMENT: Record<ElementName | "omni", number> = {
  cryo: 1, hydro: 2, pyro: 3, electro: 4, anemo: 5, geo: 6, dendro: 7, omni: 8,
}

/** 角色 definition id 的元素编码：1xyz → x（百位）= 元素（1..7） */
export function elementOfCharacterDefId(definitionId: number): ElementName | undefined {
  const digit = Math.floor((definitionId % 1000) / 100)
  return digit >= 1 && digit <= 7 ? ELEMENT_NAMES[digit - 1] : undefined
}

/** AuraType 枚举值 → 字符串（anemo/geo 不能构成附着） */
export function auraNameOf(aura: number): string {
  switch (aura) {
    case 0: return "none"
    case 1: return "cryo"
    case 2: return "hydro"
    case 3: return "pyro"
    case 4: return "electro"
    case 7: return "dendro"
    case 113: return "cryo_dendro"
    default: return `unknown_${aura}`
  }
}

// ── 字段白名单 ─────────────────────────────────────────────────────────

/** 饱腹状态 defId（core `builder/card.ts` 的 SATIATED_ID；data commons 303300，oneDuration = 仅本回合） */
const SATIATED_STATUS_DEF_ID = 303300

/**
 * 夜魂值变量名（core `builder/entity.ts` 的 `nightsoulsBlessing` → `variableCanAppend("nightsoul", …)`）。
 * 夜魂加持是**附着在角色上的 status 实体**（tag `nightsoulsBlessing`），不是角色自身变量；
 * 双方公开（io.ts exposeState 对实体一视同仁），故两侧都能读。
 */
const NIGHTSOUL_VAR_NAME = "nightsoul"

/**
 * 实体变量名 charset（`…var.<name>`）：数据侧变量名是 JS 标识符风格
 * （`[A-Za-z_][A-Za-z0-9_]*`，实测最长 41 字符 —— commons 侧的
 * `deductEffectHasBeenTriggeredFromThisCard`），故上界取 64 足够宽松。
 */
const ENTITY_VAR_NAME_SRC = "[A-Za-z_][A-Za-z0-9_]{0,63}"

/**
 * 实体变量比较字段（P0-3）：召唤物 / 支援、角色附着与战斗状态的 `.var.<name>`。
 * 模块级编译（无 `g` 旗标 ⇒ 无 lastIndex 状态，白名单 `test` 与求值 `exec` 共用同一实例）：
 * 求值在每次决策的每条 when 上跑，不能每次 new RegExp。
 */
const ENTITY_VAR_FIELD_RE = new RegExp(`^(self|opponent)\\.(summons|supports)\\.(\\d+)\\.var\\.(${ENTITY_VAR_NAME_SRC})$`)
const STATUS_VAR_FIELD_RE = new RegExp(`^(self|opponent)\\.(active|characters\\.(\\d+))\\.status\\.(\\d+)\\.var\\.(${ENTITY_VAR_NAME_SRC})$`)
const COMBAT_STATUS_VAR_FIELD_RE = new RegExp(`^(self|opponent)\\.combatStatus\\.(\\d+)\\.var\\.(${ENTITY_VAR_NAME_SRC})$`)

const STATIC_FIELDS = new Set([
  "round", "turn", "phase", "actionsTakenThisTurn",
  "self.aliveCount", "opponent.aliveCount",
  "dice.total", "dice.omni",
  "hand.count",
  "self.summons.count", "opponent.summons.count",
  "self.supports.count", "opponent.supports.count",
  // 对手可见但内容脱敏的节奏事实（io.ts exposeState：骰子牌面置 UNSPECIFIED、手牌内容隐藏）
  "self.declaredEnd", "opponent.declaredEnd",
  // D1（late-play P2 行动窗口字段，2026-11-09）：本回合我方在本拍之后是否仍有行动窗口的**下界**。
  // 派生定义 = 未宣布结束（双方）× 骰池非空；**不**编码候选级 fast/slow（同一决策点不同候选答案不同，
  // 静态字段无从判断）。保守方向 = 可能为假而仍有零费动作 ⇒ 只作「回合还开着吗」的闸，
  // 作者的候选级时机判断仍归 fields-lint ⑭ play-timing 与 spend-planner 的收益项。
  "self.canActAgainThisTurn",
  "opponent.dice.total", "opponent.hand.count",
  // 对手回合威胁估计（玩家视角派生量：上界/概率而非精确值，语义见 threat.ts 头注）
  "opp.threat.maxDamage", "opp.threat.lethal", "opp.threat.burstReady",
  "opp.threat.burstP", "opp.threat.maxDamageAfterSwitch", "opp.threat.lethalP",
  // L1-8 手牌后验腿（threat.ts）：静态支付概率 ⊕ opp.estimate 手牌后验；
  // **后验不可得（未注入对手牌表 / 旧语料静态回放）⇒ 逐位回落上面的静态字段**。
  "opp.threat.lethalPPost", "opp.threat.burstPPost",
  // 对手手牌隐藏信息估计（opp-estimate.ts，明牌表先验 + 揭示跟踪；未注入牌表时恒假）
  "opp.estimate.revealed", "opp.estimate.unseen",
  // B8 座位字段（座位 = 计划可读的引擎事实；整局不变，不从 seed / 局号 / 先后手反推）。
  // 两者**不受** sequenceFields 影响（进本集合而不是 SEQUENCE_STATIC_FIELDS）。
  // 契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md
  "self.side", "self.firstMoverThisRound",
  // V4（2026-12-09 提案「场上战术谓词补齐」）：条件结束预览的血量字段。
  // 取数 = `ctx.endPhaseFacts` + 公开视图的 0 动作结束阶段投影（end-phase-projection.ts）；
  // 未注入证据源 / 投影弃权 ⇒ undefined（**不是 0**，见该模块文件头的「读数口径」）。
  // 单名静态字段（无槽位），故进本集合而不是 FIELD_PATTERNS。
  "endPhase.ifBothEndNow.opponent.active.projectedHp",
  // 同族的**精度标记**：`projectedHp` 是精确等值还是静态上界。见求值处的长注释——
  // 静态臂（无认证引擎快照）给的是**上界**，把它当精确值写 `==` / `>=` 会做出错误判定，
  // 故单列一个布尔字段让计划能显式区分。
  "endPhase.ifBothEndNow.opponent.active.projectedHpIsExact",
])

/**
 * `cand.exists.*` 的封闭 7 形态白名单（与 validate.ts 的槽位校核逐形态对应）。
 * 顺序/词表即契约：任何未列出的形态都走 `unknown field` 拒收。
 */
export const CAND_EXISTS_PATTERNS: readonly RegExp[] = Object.freeze([
  /^cand\.exists\.skill\.\d+$/,
  /^cand\.exists\.skill\.\d+\.kills$/,
  /^cand\.exists\.skill\.\d+\.killsActive$/,
  /^cand\.exists\.card\.\d+$/,
  /^cand\.exists\.switch\.\d+$/,
  /^cand\.exists\.anyKills$/,
  /^cand\.exists\.anyKillsActive$/,
])

/** 该字段是否属于 `cand.exists.*` 只读候选谓词族 */
export function isCandExistsField(field: string): boolean {
  return CAND_EXISTS_PATTERNS.some((pattern) => pattern.test(field))
}

const FIELD_PATTERNS: readonly RegExp[] = [
  // maxHealth（2026-09-19 P0-3 小字段补齐）：角色 HP 上限，用于"按上限比例判断危险"的闸
  /^(self|opponent)\.active\.(hp|energy|maxEnergy|maxHealth|aura|defId|element|alive|satied)$/,
  /^(self|opponent)\.characters\.\d+\.(hp|energy|maxEnergy|maxHealth|alive|satied|aura)$/,
  /^dice\.(cryo|hydro|pyro|electro|anemo|geo|dendro)$/,
  // 唯一合法的"加法"形态：元素+万能总数（万能骰可抵元素费的精确支付能力）
  /^dice\.(cryo|hydro|pyro|electro|anemo|geo|dendro)\+omni$/,
  /^hand\.hasCard\.\d+$/,
  /^hand\.countCard\.\d+$/,
  /^hand\.countWithTag\.[a-z_]+$/,
  // 对手手牌估牌概率（明牌先验，dice-prior.ts 超几何；注入对手牌表时可用）
  /^opp\.hand\.hasCardP\.\d+$/,
  // L1-8 多步威胁上界（threat.ts 的 maxDamageWithinActions）：N = 计入的对手动作数
  // （N−1 次换人 @1 骰 + 1 次技能）；**N 域单一来源 = threat.ts 的 MAX_THREAT_ACTIONS**
  // （N=1 与 maxDamage 同义、N=2 与 maxDamageAfterSwitch 同义；域外 N 在本通道即拒收，
  // validate.ts 无需另设槽位腿——威胁族字段没有 defId/元素一类槽位）。
  new RegExp(`^opp\\.threat\\.maxDamageWithinActions\\.[1-${MAX_THREAT_ACTIONS}]$`),
  // 对手手牌隐藏信息估计（opp-estimate.ts）：未见证池类别余量 / 关键回应牌持有概率 /
  // 单卡持有概率（揭示跟踪口径，hasCardP 的升级版）
  /^opp\.estimate\.remaining\.(event|equipment|support|food|resonance)$/,
  /^opp\.estimate\.response\.(heal|diceFix|swap|burst)$/,
  /^opp\.estimate\.holdP\.\d+$/,
  // ── V4 战术谓词（2026-12-09 提案「场上战术谓词补齐」）─────────────────────
  // 与上面 F1-F3 组的区别：既不读执行期累计状态，也不读隐藏信息，全部是**当前公开状态的
  // 派生量**（顺位 / 控制状态 / 附着计数 / 条件结束预览），故静态回放逐点可求值，
  // 也不受 `--sequence-fields off` 拒收（它们不是序列设施的一部分）。
  //
  // 顺位下一名存活角色（扩散、穿透与切人顺位判断）。**顺位 = 引擎 `next` 语义**：
  // 该侧角色列表里出战角色之后按序的下一个**存活**角色（循环一圈），全部后台阵亡 ⇒ undefined。
  /^(self|opponent)\.nextActive\.(defId|hp|aura|alive)$/,
  // 统一控制状态：不再要求模型背 `hasStatus.106` 一类隐藏实体编号。
  // `frozen` = 106 号冻结状态在场；`canAct` = 引擎 `CHARACTER_TAG_DISABLE_SKILL` 位为 0。
  /^(self|opponent)\.(active|characters\.\d+)\.(frozen|canAct)$/,
  // 全队附着计数（双冻、群扩、感电价值）。槽位 = 7 个元素名（与 `dice.<element>` 同词表）；
  // 风/岩不能构成附着，故两者恒 0（可证的 0，不是未知）。
  // **复合附着按位拆算**：`AuraType` 的 113 = `(AURA_DENDRO << 4) | AURA_CRYO`（见
  // `typings/src/gen/enums.ts` 的 `CRYO_DENDRO` 注释），故冰草双附着同时计入 `cryo` 与
  // `dendro` 各一（漏算会让"双冻/群扩"判断少一个目标）。
  /^(self|opponent)\.characters\.withAura\.(cryo|hydro|pyro|electro|anemo|geo|dendro)\.count$/,
  // 条件结束预览的支援触发判定（投影内核见 end-phase-projection.ts）
  /^endPhase\.ifBothEndNow\.self\.supports\.\d+\.willTrigger$/,
  // ── 方向五（2026-12-23）：只读候选存在性谓词 `cand.exists.*` ──────────────
  // 封闭 7 形态；只消费引擎给出的合法候选（RPC action 动作体）与官方单步 preview。
  // 缺少 publicCandidates（静态回放 / 旧日志 / opening）时求值为 undefined（不可评估）。
  ...CAND_EXISTS_PATTERNS,
]

/**
 * 序列设施的新增字段白名单（F1/F2/F3）。与基础字段分开存放，使
 * `isKnownPlanField(field, { sequenceFields: false })` 能把它们整批判为未知字段
 * （F5 的 `--sequence-fields off` 拒收通道，与现有非法字段同一条 issue 路径）。
 */
const SEQUENCE_STATIC_FIELDS = new Set([
  // F2：本回合己方最后选中的动作种类（useSkill|playCard|switchActive|declareEnd|elementalTuning|none）
  "self.lastActionCase",
  // L1-9：本回合己方已花骰数（骰池净支出；回合作用域，turn 键变化清零）。单名静态字段
  // （无槽位），故进本集合而不是 SEQUENCE_FIELD_PATTERNS。
  "self.diceSpentThisTurn",
])

/** flag 名 charset（F1）：字母开头，后接字母/数字/下划线，总长 ≤ 32 */
export const PLAN_FLAG_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/

/**
 * L1-6：`…withinTunings.<K>` 的 K 上界（**含 0** 的非负整数域）。
 *
 * K = 允许消耗的调和次数上限（每次调和烧 1 张手牌换 1 枚出战元素骰）。
 * 0 是合法且有意义的（= 不调和，只判当前骰面能否精确支付）；上界 16 只是防笔误的
 * 宽上界（手牌数的现实上界），运行时另被 `min(K, 手牌数)` 夹紧。
 * 域判据 = validate.ts 的槽位腿（`MAX_TUNING_REACH_K`），单一来源即本常量。
 */
export const MAX_TUNING_REACH_K = 16

/**
 * `self.canAfford.<skill defId>.withinTunings.<K>`（求值、旧校验器的槽位腿、布尔字段形状表
 * 与封闭表达式组件共用**同一编译实例**——2026-11 起公开导出，禁止再复制第三份同形正则）
 */
export const CAN_AFFORD_FIELD_RE = /^self\.canAfford\.(\d+)\.withinTunings\.(\d+)$/

/** `dice.canReach.<element>Omni.withinTunings.<K>` */
const CAN_REACH_OMNI_FIELD_RE = /^dice\.canReach\.(cryo|hydro|pyro|electro|anemo|geo|dendro)Omni\.withinTunings\.(\d+)$/

const SEQUENCE_FIELD_PATTERNS: readonly RegExp[] = [
  // F1：计划侧 flag 记忆（game 作用域 / turn 作用域；未设置 = false）
  /^plan\.(flag|turnFlag)\.[A-Za-z][A-Za-z0-9_]{0,31}$/,
  // F2：回合内动作史（技能类型 / 已打出的卡 defId）
  /^self\.skillUsedThisTurn\.(normal_attack|elemental_skill|burst)$/,
  /^self\.cardPlayedThisTurn\.\d+$/,
  // F6（L1-10）：**整局**计数（回合切换不清零）——己方打出过的卡次数 / 己方调和次数 /
  // 对手**可见**打出+弃置的卡次数。缺省（ctx 未注入 / 旧语料静态回放）恒 0（不是 false）。
  /^self\.cardPlayedThisGame\.\d+$/,
  /^self\.tuningsThisGame$/,
  /^opp\.cardPlayedThisGame\.\d+$/,
  // L1-6：**调和可达性**字段（反事实"这一段走不走得完"的硬闸）。与上面三组的本质区别 =
  // 它们不是历史读数，而是**从当前骰面/手牌/出战元素现算的前瞻量**（复用 spend-planner 的
  // 引擎口径调和模拟 + chooseDice 精确支付）⇒ 静态回放可求值、不降级（签名含完整 Pb state）。
  //   self.canAfford.<skill defId>.withinTunings.<K>   (boolean) 模拟 ≤K 次调和后能否**精确支付**该技能
  //   dice.canReach.<element>Omni.withinTunings.<K>    (number)  ≤K 次调和内可达到的 <element>+omni 最大枚数
  /^self\.canAfford\.\d+\.withinTunings\.\d+$/,
  /^dice\.canReach\.(cryo|hydro|pyro|electro|anemo|geo|dendro)Omni\.withinTunings\.\d+$/,
  // F3：实体可观察性（附着状态 / 召唤物 / 支援 / 装备 tag / 护盾 / 手牌附着）
  /^(self|opponent)\.active\.hasStatus\.\d+$/,
  /^(self|opponent)\.characters\.\d+\.hasStatus\.\d+$/,
  /^(self|opponent)\.(summons|supports)\.has\.\d+$/,
  // F3 战斗状态存在性谓词（P0-3）：与 summons/supports.has 同构，读该侧 combatStatuses 区
  /^(self|opponent)\.combatStatus\.has\.\d+$/,
  // F3 实体变量比较（P0-3）：该侧 summon/support 区中 defId 实体的**暴露可见变量**。
  // 引擎每实体只暴露一个 visible 变量（定义里最后声明的那个，io.ts:524-527），
  // 多变量实体的非暴露变量读不到（不存在/不匹配 ⇒ undefined ⇒ 条件不成立）。
  // 正则与求值共用同一编译实例（ENTITY_VAR_FIELD_RE，无 g 旗标 ⇒ 无 lastIndex 状态）。
  ENTITY_VAR_FIELD_RE,
  // 角色附着 / 战斗状态的可见变量，与 summons/supports 的 .var 同口径：
  // 同 defId 多层附着取实体列表里的第一个匹配项；实体或变量不存在 ⇒ undefined。
  STATUS_VAR_FIELD_RE,
  COMBAT_STATUS_VAR_FIELD_RE,
  // F3 夜魂快捷域（P0-3）：角色 entity[] 里 variableName === "nightsoul" 的实体值；
  // 不在场 = 0（夜魂加持离场即夜魂值为 0，语义安全，不是"未知"）。
  /^(self|opponent)\.(active|characters\.\d+)\.nightsoul$/,
  /^(self|opponent)\.(active|characters\.\d+)\.equipped\.[a-z_]+$/,
  /^(self|opponent)\.(active|characters\.\d+)\.shield$/,
  // F3 手牌附着（附着实体的可观察性）：**只有己方**——对手 handCard 的 attachment
  // 在 exposeState 恒为空（hide=true 物理不可见，设计文档 §1 D.2），故无 opponent 形态。
  // 附着 defId 词表见 commons.ts:181-279（201/202/204/206/207/208）。
  /^hand\.attached\.\d+$/,
  /^hand\.\d+\.attached\.\d+$/,
  /^hand\.countAttached\.\d+$/,
]

/** 该字段是否属于序列设施新增字段（F1/F2/F3） */
export function isSequencePlanField(field: string): boolean {
  return SEQUENCE_STATIC_FIELDS.has(field) || SEQUENCE_FIELD_PATTERNS.some((p) => p.test(field))
}

/** 字段白名单判定选项（F5）：`sequenceFields: false` = 序列设施整批视为未知字段 */
export interface PlanFieldKnownOptions {
  /** 缺省 true（= 处理臂）；false = 控制臂，新字段走"未知字段"通道 */
  sequenceFields?: boolean
}

export function isKnownPlanField(field: string, opts?: PlanFieldKnownOptions): boolean {
  if (STATIC_FIELDS.has(field) || FIELD_PATTERNS.some((p) => p.test(field))) return true
  if (opts?.sequenceFields === false) return false
  return isSequencePlanField(field)
}

// ── 字段求值 ───────────────────────────────────────────────────────────

function characterField(c: PbViewCharacter | undefined, key: string): number | string | boolean | undefined {
  if (!c) return undefined
  switch (key) {
    case "hp": return c.health
    case "energy": return c.energy
    case "maxEnergy": return c.maxEnergy
    case "maxHealth": return c.maxHealth
    case "aura": return auraNameOf(c.aura)
    case "defId": return c.definitionId
    case "element": return elementOfCharacterDefId(c.definitionId)
    case "alive": return !c.defeated
    case "satied": return (c.entity ?? []).some((e) => e.definitionId === SATIATED_STATUS_DEF_ID)
    // V4 控制状态（唯一判据在 end-phase-projection.ts，本文件不另写一份）：
    // `frozen` = 106 号冻结状态在场（一次性、回合结束移除；免疫冻结的角色上不可能出现，
    // 故免疫角色自然读 false）；`canAct` = 引擎聚合的 `disableSkill` 位为 0
    // （冻结 / 眩晕 / 石化等一切控制类状态自动覆盖，版本新增状态不需要改这里）。
    case "frozen": return isFrozenCharacter({ entities: (c.entity ?? []).map((e) => ({ defId: e.definitionId })) })
    case "canAct": return canActOfCharacter({ tags: c.tags ?? 0 })
    default: return undefined
  }
}

/** 求值单个字段路径；未知字段或引用对象不存在时返回 undefined */
export function resolvePlanField(
  field: string,
  ctx: PlanFieldContext,
): number | string | boolean | undefined {
  const self = ctx.state.player[ctx.side]
  const opponent = ctx.state.player[ctx.side === 0 ? 1 : 0]
  if (!self || !opponent) return undefined

  if (field === "round") return ctx.state.roundNumber
  if (field === "turn") return ctx.state.currentTurn
  if (field === "phase") {
    if (ctx.strictMissingRuntimeFields === true && (ctx.phaseId === null || ctx.phaseId === undefined)) return undefined
    return ctx.phaseId ?? "none"
  }
  if (field === "actionsTakenThisTurn") {
    if (ctx.strictMissingRuntimeFields === true && !Number.isFinite(ctx.actionsTakenThisTurn)) return undefined
    return ctx.actionsTakenThisTurn
  }
  if (field.startsWith("cand.exists.")) return resolveCandExistsField(field, ctx, opponent)

  if (field === "self.aliveCount") return self.character.filter((c) => !c.defeated).length
  if (field === "opponent.aliveCount") return opponent.character.filter((c) => !c.defeated).length

  // ── B8 座位字段 ─────────────────────────────────────────────────────
  // self.side = 本计划当前执舵的**物理座位**（ctx.side）；整局不变。
  if (field === "self.side") return ctx.side
  // self.firstMoverThisRound = 本回合行动阶段首位行动者是否为我方。
  // 数据源只有 IO 侧在**回合开始**记下的快照 ctx.roundFirstMover：
  // - 快照存在 ⇒ 布尔；
  // - 快照不存在（回合 0 开局、或 IO 首次观察时已错过回合开始、或**静态回放**不注入）
  //   ⇒ undefined，再由 evaluateWhenCondition 的「undefined ⇒ false」统一判假。
  // 不得用决策时刻的 currentTurn 补猜：行动窗切换会翻走再翻回它。
  if (field === "self.firstMoverThisRound") {
    return ctx.roundFirstMover === undefined ? undefined : ctx.roundFirstMover === ctx.side
  }

  // ── 序列设施字段（F1/F2/F3）────────────────────────────────────────────
  // 必须排在下面 `(self|opponent)\.active\.(\w+)` / `characters\.<defId>\.(\w+)`
  // 两条通用分支之前：`self.active.shield` 与 `self.characters.<defId>.shield`
  // 会被通用分支吞掉并落进 characterField 的 default（恒 undefined）。
  // ── V4 战术谓词（2026-12-09 提案「场上战术谓词补齐」）────────────────────
  if (field === "endPhase.ifBothEndNow.opponent.active.projectedHp") {
    const snapshot = ctx.endPhaseSnapshot
    if (snapshot !== undefined) {
      // 引擎臂：认证克隆上真跑过的读数；unknown ⇒ undefined（不回落静态臂，见 ctx 字段注释）
      return snapshot.status === "projected" ? snapshot.opponentActiveProjectedHp : undefined
    }
    const projection = endPhaseProjectionOf(ctx)
    // 未注入证据源 / 投影弃权 ⇒ undefined（未知不得当 0；见 end-phase-projection.ts 头注）
    if (projection === undefined || projection.status !== "projected") return undefined
    return projection.opponentActiveProjectedHp
  }
  if (field === "endPhase.ifBothEndNow.opponent.active.projectedHpIsExact") {
    // 精确性的**唯一判据 = 数据来自哪条臂**：
    // - 引擎臂（`ctx.endPhaseSnapshot.status === "projected"`，认证克隆上真跑过）⇒ true；
    // - 静态臂（证据分类 + 上界投影）⇒ **false**：`max(0, hp − Σ已证伤害)` 是上界，
    //   不是精确血量（对方的治疗/减伤/结算顺序都可能抬高它）；
    // - 任一侧弃权 ⇒ undefined（未知，既不当 false 也不当 true）。
    const snapshot = ctx.endPhaseSnapshot
    if (snapshot !== undefined) {
      return snapshot.status === "projected" ? true : undefined
    }
    const projection = endPhaseProjectionOf(ctx)
    if (projection === undefined || projection.status !== "projected") return undefined
    return false
  }
  let v4 = /^endPhase\.ifBothEndNow\.self\.supports\.(\d+)\.willTrigger$/.exec(field)
  if (v4) {
    const defId = Number(v4[1])
    // 引擎臂优先：真跑出来的触发判定；缺席（无法归因）⇒ undefined
    const snapshot = ctx.endPhaseSnapshot
    if (snapshot !== undefined) {
      if (snapshot.status !== "projected") return undefined
      // 实例级归因：只认**本侧**且 defId 相符的条目；命中多于一条（同侧同 defId 多实例，
      // 数据上不应出现）⇒ 归因有歧义 ⇒ undefined，绝不猜
      const rows = (snapshot.supportFired ?? []).filter(
        (row) => row.side === ctx.side && row.defId === defId,
      )
      if (rows.length !== 1) return undefined
      return rows[0].fired
    }
    const facts = ctx.endPhaseFacts
    if (facts === undefined) return undefined
    // 支援不在场 ⇒ 证否（结束阶段没有它可结算的东西）
    if (!(self.support ?? []).some((e) => e.definitionId === defId)) return false
    const effect = facts.classify(defId)
    // 证实：该定义的结束阶段**字面量**触发（`endPhaseDamage` 没有 filter ⇒ 必定结算）
    if (effect.kind === "damage") return true
    // 证否：该定义根本没有结束阶段触发
    if (effect.kind === "none" && effect.why === NO_END_PHASE_TRIGGER_WHY) return false
    // 有结束阶段触发但结算条件不可证（立本式积累/条件）⇒ 未知
    return undefined
  }
  v4 = /^(self|opponent)\.nextActive\.(defId|hp|aura|alive)$/.exec(field)
  if (v4) {
    const player = v4[1] === "self" ? self : opponent
    const next = nextActiveCharacterOf(player)
    // 没有下一名存活角色（全队只剩出战角色）⇒ undefined：不存在「下一名」而不是「第 0 名」
    if (next === undefined) return undefined
    switch (v4[2]) {
      case "defId": return next.definitionId
      case "hp": return next.health
      case "aura": return auraNameOf(next.aura)
      case "alive": return !next.defeated
      default: return undefined
    }
  }
  v4 = /^(self|opponent)\.characters\.withAura\.(cryo|hydro|pyro|electro|anemo|geo|dendro)\.count$/.exec(field)
  if (v4) {
    const player = v4[1] === "self" ? self : opponent
    const targetAura = AURA_BY_ELEMENT[v4[2]]
    // 风/岩不能构成附着 ⇒ 可证的 0（不是未知）
    if (targetAura === undefined) return 0
    return (player.character ?? []).filter((c) => !c.defeated && auraHasElement(c.aura, targetAura)).length
  }

  const seq = resolveSequenceField(field, ctx, self, opponent)
  if (seq !== undefined) return seq

  let m = /^(self|opponent)\.active\.(\w+)$/.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const active = player.character.find((c) => c.id === player.activeCharacterId)
    return characterField(active, m[2])
  }

  const mChar = /^(self|opponent)\.characters\.(\d+)\.(\w+)$/.exec(field)
  if (mChar) {
    const player = mChar[1] === "self" ? self : opponent
    const targetDefId = Number(mChar[2])
    const c = player.character.find((ch) => ch.definitionId === targetDefId)
    return characterField(c, mChar[3])
  }

  if (field === "dice.total") return self.dice.length
  if (field === "dice.omni") return self.dice.filter((d) => d === DICE_TYPE_BY_ELEMENT.omni).length
  m = /^dice\.(\w+)$/.exec(field)
  if (m && (ELEMENT_NAMES as readonly string[]).includes(m[1])) {
    const dt = DICE_TYPE_BY_ELEMENT[m[1] as ElementName]
    return self.dice.filter((d) => d === dt).length
  }
  // dice.<元素>+omni：该元素骰 + 万能骰总数（万能可抵元素费）——元素费用判断的标准字段
  m = /^dice\.(\w+)\+omni$/.exec(field)
  if (m && (ELEMENT_NAMES as readonly string[]).includes(m[1])) {
    const dt = DICE_TYPE_BY_ELEMENT[m[1] as ElementName]
    return self.dice.filter((d) => d === dt || d === DICE_TYPE_BY_ELEMENT.omni).length
  }

  if (field === "hand.count") return self.handCard.length
  m = /^hand\.hasCard\.(\d+)$/.exec(field)
  if (m) {
    const defId = Number(m[1])
    return self.handCard.some((c) => c.definitionId === defId)
  }
  m = /^hand\.countCard\.(\d+)$/.exec(field)
  if (m) {
    const defId = Number(m[1])
    return self.handCard.filter((c) => c.definitionId === defId).length
  }
  m = /^hand\.countWithTag\.([a-z_]+)$/.exec(field)
  if (m) {
    const tag = m[1]
    return self.handCard.filter((c) => {
      const tags = ctx.gameData.entities.get(c.definitionId)?.tags
      return tags?.some((t) => String(t).toLowerCase() === tag) ?? false
    }).length
  }

  // F3 手牌附着（三个字段形态的白名单在 SEQUENCE_FIELD_PATTERNS，使
  // `--sequence-fields off` 整批拒收保持 prompt parity；求值留在 hand 区——
  // resolveSequenceField 对这三个形态无分支、返回 undefined 后落到这里）。
  // 读己方 handCard[].attachment（对手侧恒空，见白名单注释）；语义 = "有没有"，
  // 引用不存在的卡 / 无附着一律 false / 0（附着层数不暴露，按牌计数）。
  m = /^hand\.attached\.(\d+)$/.exec(field)
  if (m) {
    const attDefId = Number(m[1])
    return self.handCard.some((c) => handCardHasAttachment(c, attDefId))
  }
  m = /^hand\.(\d+)\.attached\.(\d+)$/.exec(field)
  if (m) {
    const cardDefId = Number(m[1])
    const attDefId = Number(m[2])
    return self.handCard.some((c) => c.definitionId === cardDefId && handCardHasAttachment(c, attDefId))
  }
  m = /^hand\.countAttached\.(\d+)$/.exec(field)
  if (m) {
    const attDefId = Number(m[1])
    return self.handCard.filter((c) => handCardHasAttachment(c, attDefId)).length
  }

  if (field === "self.summons.count") return self.summon.length
  if (field === "opponent.summons.count") return opponent.summon.length
  if (field === "self.supports.count") return self.support.length
  if (field === "opponent.supports.count") return opponent.support.length

  // 对手节奏事实（牌面/内容在 exposeState 已脱敏，仅数量与标志可见）
  if (field === "self.declaredEnd") return self.declaredEnd ?? false
  if (field === "opponent.declaredEnd") return opponent.declaredEnd ?? false
  // D1：本回合我方是否仍有行动窗口（下界口径，见 STATIC_FIELDS 同名条目与 prompts/field-reference.md）。
  // 三项合取：① 我方未宣布结束；② 对手未宣布结束（对手结束后本回合不再轮到我）；
  // ③ 骰池仍有 ≥ 1 枚（"余骰可达性"的下界；零费动作未建模 ⇒ 可能偏保守）。
  if (field === "self.canActAgainThisTurn") {
    const selfDeclaredEnd = self.declaredEnd ?? false
    const oppDeclaredEnd = opponent.declaredEnd ?? false
    return !selfDeclaredEnd && !oppDeclaredEnd && self.dice.length > 0
  }
  if (field === "opponent.dice.total") return opponent.dice.length
  if (field === "opponent.hand.count") return opponent.handCard.length

  // 对手手牌估牌概率：P(对手手牌持有 ≥1 张该卡) = 1 − C(U−k,h)/C(U,h)，
  // h = 对手手牌数，U = h + 对手牌库剩余（pileCard 长度可见、内容脱敏），
  // k = 该卡在对手牌表的携带张数（赛前明牌先验，不跟踪已打出牌 → 随对局推进偏高估）。
  m = /^opp\.hand\.hasCardP\.(\d+)$/.exec(field)
  if (m) {
    const k = ctx.opponentDeckCards?.get(Number(m[1]))
    if (k === undefined) return undefined // 对手牌表未注入或该卡不在其中
    const h = opponent.handCard.length
    const pile = (opponent.pileCard ?? []).length
    return Math.round(probHoldAtLeastOne(h + pile, h, k) * 1000) / 1000
  }

  // 对手手牌隐藏信息估计（opp-estimate.ts；未注入快照 ⇒ 恒 undefined）
  if (field.startsWith("opp.estimate.")) {
    const snap = ctx.opponentEstimate
    if (!snap) return undefined
    const sub = field.slice("opp.estimate.".length)
    if (sub === "revealed") return snap.revealed
    if (sub === "unseen") return snap.unseen
    let mm = /^remaining\.(event|equipment|support|food|resonance)$/.exec(sub)
    if (mm) return snap.remaining[mm[1] as keyof typeof snap.remaining]
    mm = /^response\.(heal|diceFix|swap|burst)$/.exec(sub)
    if (mm) return snap.response[mm[1] as keyof typeof snap.response]
    mm = /^holdP\.(\d+)$/.exec(sub)
    if (mm) {
      const defId = Number(mm[1])
      const k = snap.remainingCopies.get(defId)
      if (k === undefined) return undefined // 不在对手牌表
      // h 从 state 现取（与 snapshot 构造口径一致）；U = snap.unseen
      return Math.round(probHoldAtLeastOne(snap.unseen, opponent.handCard.length, k) * 1000) / 1000
    }
    return undefined
  }

  // 对手回合威胁估计（上界/概率派生量；threat.ts）
  // L1-8：后验腿（lethalPPost / burstPPost）需要 opp.estimate 快照作可选入参；
  // 快照缺省 ⇒ 这两个字段**逐位回落**静态 lethalP / burstP（跨代可比性）。
  // 其余 threat 字段忽略该入参（旧字段语义逐字节不变）。
  if (field.startsWith("opp.threat.")) {
    const sub = field.slice("opp.threat.".length)
    if (ctx.strictMissingRuntimeFields === true && ctx.opponentEstimate === undefined
      && (sub === "lethalPPost" || sub === "burstPPost")) {
      return undefined
    }
    return resolveThreatField(
      sub, self, opponent, ctx.gameData,
      undefined, undefined, ctx.opponentEstimate,
    )
  }

  return undefined
}

/**
 * `cand.exists.*` 只读候选存在性谓词（方向五首个公开谓词）。
 *
 * 唯一数据面 = `ctx.publicCandidates`（引擎在本次行动请求给出的 VALID 候选，
 * 位于 `handPolicy` / 预算闸之前）与官方单步 `preview`。**缺候选即不可评估**：
 * `publicCandidates === undefined` 时一律返回 `undefined`，绝不返回 `false`。
 */
function resolveCandExistsField(
  field: string,
  ctx: PlanFieldContext,
  opponent: PbViewPlayer,
): boolean | undefined {
  if (!isCandExistsField(field)) return undefined
  // 缺候选（旧日志 / 静态回放 / opening 钩子）⇒ 不可评估，绝不返回 false。
  if (ctx.publicCandidates === undefined) {
    noteCandRead(ctx, field, "notEvaluable")
    return undefined
  }
  const result = evaluateCandExists(field, ctx, opponent)
  noteCandRead(ctx, field, result === undefined ? "notEvaluable" : result ? "truthy" : "falsy")
  return result
}

function noteCandRead(
  ctx: PlanFieldContext,
  field: string,
  kind: "evaluated" | "truthy" | "falsy" | "notEvaluable",
): void {
  const reads = ctx.candPredicateReads
  if (reads === undefined) return
  if (kind === "evaluated") return
  reads.evaluated += 1
  if (kind === "truthy") reads.truthy += 1
  if (kind === "notEvaluable") reads.notEvaluable += 1
  const entry = (reads.byField[field] ??= { evaluated: 0, truthy: 0, notEvaluable: 0 })
  entry.evaluated += 1
  if (kind === "truthy") entry.truthy += 1
  if (kind === "notEvaluable") entry.notEvaluable += 1
}

function evaluateCandExists(
  field: string,
  ctx: PlanFieldContext,
  opponent: PbViewPlayer,
): boolean | undefined {
  if (field === "cand.exists.anyKills") {
    return validPublicCandidatesOf(ctx).some((action) => previewDefeatsEnemy(action, opponent, false))
  }
  if (field === "cand.exists.anyKillsActive") {
    return validPublicCandidatesOf(ctx).some((action) => previewDefeatsEnemy(action, opponent, true))
  }
  let m = /^cand\.exists\.skill\.(\d+)(?:\.(kills|killsActive))?$/.exec(field)
  if (m) {
    const skillDefId = Number(m[1])
    const mode = m[2]
    return validPublicCandidatesOf(ctx).some((action) => {
      const inner = action.action
      if (!inner || inner.$case !== "useSkill" || inner.value.skillDefinitionId !== skillDefId) return false
      if (mode === undefined) return true
      return previewDefeatsEnemy(action, opponent, mode === "killsActive")
    })
  }
  m = /^cand\.exists\.card\.(\d+)$/.exec(field)
  if (m) {
    const cardDefId = Number(m[1])
    return validPublicCandidatesOf(ctx).some((action) => {
      const inner = action.action
      return !!inner && inner.$case === "playCard" && inner.value.cardDefinitionId === cardDefId
    })
  }
  m = /^cand\.exists\.switch\.(\d+)$/.exec(field)
  if (m) {
    const charDefId = Number(m[1])
    return validPublicCandidatesOf(ctx).some((action) => {
      const inner = action.action
      return !!inner && inner.$case === "switchActive" && inner.value.characterDefinitionId === charDefId
    })
  }
  return undefined
}

/**
 * `cand.exists.*` 的候选面（仅引擎 VALID 动作；保持原序）。
 * 缺候选（`publicCandidates === undefined`）⇒ 返回 `null`（调用方落 undefined）。
 */
function validPublicCandidatesOf(ctx: PlanFieldContext): readonly RpcAction[] {
  const candidates = ctx.publicCandidates
  if (candidates === undefined) return EMPTY_RPC_ACTIONS
  return candidates.filter((action) => action.validity === ActionValidity.VALID)
}

const EMPTY_RPC_ACTIONS: readonly RpcAction[] = Object.freeze([])

/**
 * 单步 `preview` 是否击倒敌方角色（同一动作实例的同一伤害条目）。
 * `activeOnly` = 只认敌方当前出战角色（实体 id = `activeCharacterId`），
 * 避免把后台角色击倒归给前台。
 */
function previewDefeatsEnemy(action: RpcAction, opponent: PbViewPlayer, activeOnly: boolean): boolean {
  const opponentIds = new Set((opponent.character ?? []).map((c) => c.id))
  for (const p of action.preview ?? []) {
    if (p.mutation?.$case !== "damage") continue
    const d = p.mutation.value
    if (d.causeDefeated !== true) continue
    if (!opponentIds.has(d.targetId)) continue
    if (activeOnly && d.targetId !== opponent.activeCharacterId) continue
    return true
  }
  return false
}

// ── 序列设施字段求值（F1/F2/F3） ────────────────────────────────────────
//
// 口径：
// - F1 flag（`plan.flag.*` / `plan.turnFlag.*`）：未设置 = false（ctx 缺省集合同样
//   落 false——静态回放/单测不注入集合时与"从未置位"同义）。
// - F2 动作史（`self.lastActionCase` / `self.skillUsedThisTurn.*` /
//   `self.cardPlayedThisTurn.*`）：ctx 缺省时 = "none" / false。
// - L1-9 本回合已花骰数（`self.diceSpentThisTurn`）：**回合作用域**（与 F2 同族，turn
//   键变化清零），语义 = 骰池**净支出**（Σ 非调和动作的 `usedDice.length`；调和扣 1 补 1
//   ⇒ 记 0）。ctx 缺省时 = **0**（计数域的下界，与 F6 同口径）；**静态回放侧**由
//   plan-replay 从 trace 的 `chosen.diceSpent`（L1-9 收尾批增量键）按游戏内回合键累加
//   重建 ⇒ 带该键的语料按真值求值，只有旧语料与 opening 三节读 0。它同时是执行期
//   `budget.perTurn[]` 硬闸的读数（闸的实现在 plan-player-io.ts，不是 when 求值）。
// - F6 整局计数（`self.cardPlayedThisGame.*` / `self.tuningsThisGame` /
//   `opp.cardPlayedThisGame.*`，L1-10）：与 F2 的动作史**同源但作用域不同**——回合键变化
//   不清零（整局累计）。语义是**计数**（number），ctx 缺省时 = **0**（不是 undefined）：
//   "还没打出过" 与 "读不到" 在计数域上是同一件事（下界），且 `>= N` / `== 0` 两种写法
//   都必须可判。`opp.*` 侧只数**可见**的打出/弃置（口径唯一来源 = trace.ts 的
//   `isOppRevealedPlay`）。
// - F3 实体字段：全部读 Pb view state 的实体列表（character.entity / player.summon /
//   player.support / player.combatStatus），与 satied 同路径；两侧（self|opponent）
//   都可见（io.ts exposeState 对双方实体一视同仁）。**引用对象不存在时返回
//   false/0**（而不是 undefined）：`hasStatus`/`equipped`/`summons.has` 语义上就是
//   "没有这个附着 = false"，护盾合计"角色不在场 = 0"——避免把"查不到"与"字段非法"
//   混为一谈（字段非法由 validate 静态拒收）。
// - F3 手牌附着字段（`hand.attached.*` / `hand.<cardDefId>.attached.*` /
//   `hand.countAttached.*`）：白名单在本文件 SEQUENCE 组（`--sequence-fields off`
//   整批拒收），但**求值在 hand 求值区**（resolveSequenceField 无对应分支）——
//   只有己方能读（对手 handCard 的 attachment 恒空，D.2），口径同上：无附着 /
//   引用不存在的卡 = false/0，按牌计数（不暴露层数）。
// - `characters.<defId>.shield` 只计**该角色自身**实体上的 shield 变量（后台口径）；
//   出战位的合计（角色实体 + 己方 combatStatus shield，与 threat.ts 的 lethal 同源）
//   用 `active.shield`。
// - F3 实体变量比较（召唤物 / 支援 / 角色附着 / 战斗状态的 `.var.<name>`）：
//   读对应实体区中 defId 实体的 `variableName`/`variableValue`。**引擎每实体
//   只暴露一个可见变量**（定义里最后声明的 visible 变量，io.ts:524-527；
//   `usagePerRound*` 一类是 visible:false 的内部变量，不进此通道）。口径：
//   **名字不匹配或实体不存在 ⇒ undefined**（= "没有这个值" ⇒ 条件不成立），
//   与 hasStatus/shield 的 false/0 口径刻意不同——变量比较没有"缺失即 0"的自然解释。
//   同一区域有多层同 defId 附着时，所有区域统一取实体列表中的第一个匹配项。
// - F3 夜魂快捷域（P0-3，`(self|opponent).(active|characters.<defId>).nightsoul`）：
//   夜魂加持 = 角色 entity[] 里 `variableName === "nightsoul"` 的 status 实体；
//   无该实体 ⇒ **0**（不在场 = 夜魂值为 0，与 hasStatus 的 false 同族）。
// ── V4 战术谓词的取数小件（2026-12-09 提案「场上战术谓词补齐」）──────────────

/**
 * 元素名 → `AuraType` 枚举值（`@gi-tcg/typings` 的 `gen/enums.ts`）。
 *
 * 只收**能构成附着**的五个元素：风与岩不留下附着（core `base/reaction.ts` 的
 * `REACTION_MAP` 无对应行），故两者**不在表里** ⇒ `characters.withAura.<el>.count` 恒 0
 * （这是可证的 0，不是「读不到」）。
 */
const AURA_BY_ELEMENT: Record<string, number> = {
  cryo: 1, hydro: 2, pyro: 3, electro: 4, dendro: 7,
}

/**
 * 附着是否含某元素（含**复合附着**）。
 *
 * `AuraType` 的复合形态只有一种：113 = `(AURA_DENDRO << 4) | AURA_CRYO`（冰草双附着，
 * 见 `typings/src/gen/enums.ts` 的 `CRYO_DENDRO` 注释）。故按 4 位分段拆：低 4 位是第二元素、
 * 高 4 位是第一元素，任一命中即算该元素在场——冰草双附着要同时计入 `cryo` 与 `dendro`，
 * 否则「双冻」「群扩」的目标数会少算。单一附着（1..7）走同一条解码后仍是自身。
 */
function auraHasElement(aura: number, element: number): boolean {
  if (aura === element) return true
  return (aura & 0x0f) === element || ((aura >> 4) & 0x0f) === element
}

/**
 * 顺位下一名存活角色（引擎 `next` 语义，见 `core` 的 `switchActive("… next")`）：
 * 该侧角色列表里出战角色**之后**按序的下一个未阵亡角色，走到队尾则循环回队首。
 * 没有出战角色、或除出战角色外全部阵亡 ⇒ `undefined`（不存在「下一名」）。
 *
 * 为什么按列表序而不是「血量最低/能量最高」：列表序就是引擎的切人顺位（`player.characters`
 * 的数组序即阵亡补位与 `next` 查询的顺位），本字段只暴露这个事实，不做任何策略排序。
 */
function nextActiveCharacterOf(player: PbViewPlayer): PbViewCharacter | undefined {
  const list = player.character ?? []
  const activeIndex = list.findIndex((c) => c.id === player.activeCharacterId)
  if (activeIndex < 0) return undefined
  for (let step = 1; step < list.length; step++) {
    const candidate = list[(activeIndex + step) % list.length]
    if (!candidate.defeated) return candidate
  }
  return undefined
}

/**
 * `endPhase.ifBothEndNow.*` 投影的**按上下文缓存**。
 *
 * 为什么缓存：一次决策里同一条 when 可能被多条规则重复求值（规则链逐条匹配），而投影要
 * 遍历双方全部实体并做分类；`PlanFieldContext` 是每次决策新建的对象，故 WeakMap 缓存随
 * 上下文一起回收，不会跨决策点泄漏。`null` = 已算过但没有证据源（避免重复判空）。
 */
const END_PHASE_PROJECTION_CACHE = new WeakMap<PlanFieldContext, EndPhaseProjection | null>()

/**
 * 取本决策点的结束阶段投影（未注入证据源 ⇒ undefined）。
 *
 * 只读 `ctx.state`（玩家视角 Pb 状态）：投影的输入面完全由公开信息构成，
 * 因此**静态回放**（无引擎、无隐藏信息）与运行期得到的是同一套读数。
 */
function endPhaseProjectionOf(ctx: PlanFieldContext): EndPhaseProjection | undefined {
  const facts = ctx.endPhaseFacts
  if (facts === undefined) return undefined
  const cached = END_PHASE_PROJECTION_CACHE.get(ctx)
  if (cached !== undefined) return cached ?? undefined
  const projection = projectEndPhaseIfBothEndNow(
    endPhaseProjectionInputFromPbView(ctx.state, ctx.side),
    facts,
  )
  END_PHASE_PROJECTION_CACHE.set(ctx, projection)
  return projection
}

function activeCharacterOf(player: PbViewPlayer): PbViewCharacter | undefined {
  return player.character.find((c) => c.id === player.activeCharacterId)
}

function characterByDefIdOf(player: PbViewPlayer, defId: number): PbViewCharacter | undefined {
  return player.character.find((c) => c.definitionId === defId)
}

/** 角色自身实体上的 shield 变量合计（不含 player.combatStatus） */
function ownShieldOf(c: PbViewCharacter | undefined): number {
  return (c?.entity ?? []).reduce((s, e) => s + (e.shield ?? 0), 0)
}

/** 实体的 definition tags（小写比较域，与 hand.countWithTag 同一 gameData.entities 路径） */
function entityHasTag(ctx: PlanFieldContext, definitionId: number, tag: string): boolean {
  const tags = ctx.gameData?.entities?.get(definitionId)?.tags
  return tags?.some((t) => String(t).toLowerCase() === tag) ?? false
}

/**
 * 手牌实体是否带某附着（state.proto 的 `handCard[].attachment`；见白名单处的可见性说明）。
 * `attachment` 键缺失（旧/精简 state、测试桩）按无附着计，不抛错。
 */
function handCardHasAttachment(card: PbViewPlayer["handCard"][number], attDefId: number): boolean {
  return (card.attachment ?? []).some((a) => a.definitionId === attDefId)
}

// ── L1-6：调和可达性（reachability）───────────────────────────────────────
//
// 动机（`_audit-infra/L1-CHECKLISTS.md` L1-6 解决方案 1）：段规划的失败模式之一是
// "调和之后才发现骰面还是不对"。把 spend-planner 已经写好的**可达性**抽象成 when 字段，
// 脚本步/规则就能把"收益动作实际可达"写成**硬闸** ⇒ 段只在走得完时才提交，中途失败率下降。
// 这不是新的可达性口径：模拟器与可付判据**逐字复用** spend-planner（引擎 findLast 口径的
// `reachableAfterTunings` + `chooseDice` 的 `payableOf`），本文件只做"从 Pb view state
// 取数 + 逐 k 迭代"。

/** 技能 defId → 可支付性元组（`self.canAfford.<skill_def_id>` 的求值输入） */
interface SkillAffordability {
  /** 骰子需求（**已剔 ENERGY / LEGEND**，= spend-planner `demandOf` 的同一展开口径） */
  demand: ReadonlyDiceRequirement
  /** ENERGY 需求（单独一列，不混进 `demand`） */
  energy: number
  /** 归属角色 defId（角色技能才有；牌技能 = null，能量按出战角色读） */
  ownerCharacterDefId: number | null
}

/**
 * 技能费用索引（`gameData` → 技能 defId → 费用/归属）的惰性缓存。
 *
 * 为什么需要缓存：一次扫描是 `characters`（146）× 技能 + `entities`（1077）× 技能 ≈ 3.5k
 * 迭代，而字段求值在**每条 when × 每个决策点**上跑。`WeakMap` 以 `GameData` 实例为键
 * （core 的 resolve 结果 `Object.freeze` 且按版本 memoize）⇒ 每个版本数据只扫一次，
 * 不引入跨决策点状态（无 hash 冲突、无内存泄漏）。
 */
const SKILL_AFFORDABILITY_INDEX = new WeakMap<object, Map<number, SkillAffordability>>()

/**
 * 构建（或取缓存）技能费用索引。**只收有 `initiativeSkillConfig` 的技能**——
 * 那是"能作为 useSkill / playCard 动作执行"的技能（被动 / 子技能没有费用，也不是合法动作，
 * 引用它们等于引用一个不存在可达动作）。另只收**整数 id**：字段语法是 `<skill defId>`
 * = `\d+`，而数据侧存在 `100.01` 一类内部嵌套技能 id（`@gi-tcg/data` 的子技能命名），
 * 它们本来就无法被字段引用（表里留着只会白占内存）。
 *
 * 归属同名冲突时 `characters` **先到先得**（角色技能优先于实体携带的同 id 技能）。
 * 任何畸形输入 ⇒ 跳过该条；`gameData` 缺 `characters` ⇒ 返回 null（调用方落 undefined）。
 */
function skillAffordabilityIndex(ctx: PlanFieldContext): ReadonlyMap<number, SkillAffordability> | null {
  const data = ctx.gameData as unknown as {
    characters?: unknown
    entities?: unknown
  } | undefined
  if (!data || typeof data !== "object") return null
  const characters = data.characters as ReadonlyMap<number, unknown> | undefined
  if (!characters || typeof (characters as { values?: unknown }).values !== "function") return null
  const cached = SKILL_AFFORDABILITY_INDEX.get(data)
  if (cached !== undefined) return cached

  const index = new Map<number, SkillAffordability>()
  const addSkills = (skills: unknown, ownerCharacterDefId: number | null): void => {
    if (!Array.isArray(skills)) return
    for (const raw of skills) {
      if (!raw || typeof raw !== "object") continue
      const skill = raw as { id?: unknown; initiativeSkillConfig?: { requiredCost?: unknown } | null }
      const id = skill.id
      if (typeof id !== "number" || !Number.isInteger(id) || index.has(id)) continue
      const config = skill.initiativeSkillConfig
      if (!config || typeof config !== "object") continue
      const { demand, energy } = demandOfCost(config.requiredCost)
      index.set(id, { demand, energy, ownerCharacterDefId })
    }
  }

  for (const [definitionId, character] of characters) {
    if (!character || typeof character !== "object") continue
    addSkills(
      (character as { skills?: unknown }).skills,
      typeof definitionId === "number" && Number.isFinite(definitionId) ? definitionId : null,
    )
  }
  const entities = data.entities as ReadonlyMap<number, unknown> | undefined
  if (entities && typeof (entities as { values?: unknown }).values === "function") {
    for (const entity of entities.values()) {
      if (!entity || typeof entity !== "object") continue
      addSkills((entity as { skills?: unknown }).skills, null)
    }
  }
  SKILL_AFFORDABILITY_INDEX.set(data, index)
  return index
}

/**
 * 调和的目标骰面 = **出战角色的元素**（`DiceType`）。引擎口径：每次调和把"最靠后的非目标
 * 元素、非万能"的那一面换成 `actionInfo.result`（= 出战角色元素，`core/src/utils.ts:679-695`），
 * 与 spend-planner 的 `reachableAfterTunings(dice, k, active, handCount)` 的 `active` 同义。
 * 出战角色缺失 / defId 元素位不可解析 ⇒ `null`（无法模拟调和，调用方退化为"只判 k=0"的下界）。
 */
function activeTuningDiceTypeOf(player: PbViewPlayer): DiceType | null {
  const active = activeCharacterOf(player)
  const element = active ? elementOfCharacterDefId(active.definitionId) : undefined
  return element ? DICE_TYPE_BY_ELEMENT[element] : null
}

/** 己方骰面（Pb view 的 `dice`；缺省 / 畸形 ⇒ 空池） */
function dicePoolOf(player: PbViewPlayer): DiceType[] {
  return Array.isArray(player.dice) ? ([...player.dice] as DiceType[]) : []
}

/** 己方手牌数（= 可消耗的调和份数上界；缺省 / 畸形 ⇒ 0） */
function handCountOf(player: PbViewPlayer): number {
  return Array.isArray(player.handCard) ? player.handCard.length : 0
}

/**
 * ENERGY 腿：该技能的充能需求是否被**该技能所属角色**的当前充能满足（牌技能 / 归属不明
 * ⇒ 读出战角色的充能——引擎对任何动作都从"执行时的出战角色"扣充能，
 * `core/src/utils.ts:704-708`）。ENERGY 需求为 0 ⇒ 恒真。
 *
 * 归属角色不在我方（`characters` 里没有该 defId）⇒ `false`：那不是我们能执行的动作。
 * 注意这只是**充能**腿；骰子腿在上面的 `payableOf`（而 `demand` 里本就没有 ENERGY，
 * 与 spend-planner §10.6 第一条坑的"充能不算骰子重量"同口径）。
 */
function energySatisfiedFor(entry: SkillAffordability, self: PbViewPlayer): boolean {
  if (!(entry.energy > 0)) return true
  const owner = entry.ownerCharacterDefId !== null
    ? characterByDefIdOf(self, entry.ownerCharacterDefId)
    : undefined
  if (entry.ownerCharacterDefId !== null && owner === undefined) return false
  const pool = owner ?? activeCharacterOf(self)
  if (!pool) return false
  const energy = typeof pool.energy === "number" && Number.isFinite(pool.energy) ? pool.energy : 0
  return energy >= entry.energy
}

/**
 * `self.canAfford.<skill_def_id>.withinTunings.<K>`（boolean）。
 *
 * 真 ⟺ **存在** `k ∈ [0, min(K, 手牌数)]` 使得「按引擎口径调和 k 次后的骰面」能**精确支付**
 * 该技能的骰子需求（`chooseDice`，同色/无色/万能一律由权威选骰判定），**且**该技能的
 * ENERGY 需求被满足（见 `energySatisfiedFor`）。k=0 一档恒被检查 ⇒ K=0 的语义就是
 * "现在就能精确支付"（比 `dice.<el>+omni >= n` 更严：后者不表达同色费构成）。
 *
 * 口径与边界（逐条）：
 * - `<skill_def_id>` 是**技能** defId（`#<id>`，`then.skill_def_id` 的同一命名域），不是卡牌
 *   defId；角色技能与牌的 playCard 技能都在索引里，被动/子技能不在（索引只收有费用配置的技能）。
 * - **技能不在索引里 ⇒ `undefined`**（"读不到"，条件恒假；validate 侧对有版本数据的计划
 *   是硬 issue）。"我方不可用 / 充能不足 / 骰子够不着" ⇒ **`false`**（可判的假）。
 * - **没有出战元素**（缺出战角色 / 元素位不可解析）⇒ 只判 k=0 一档（调和无法模拟的下界），
 *   不做任何乐观假设。
 * - **`k > 手牌数` 一律不可达**（每次调和烧 1 张手牌）——手牌数不足时 `reachableAfterTunings`
 *   返回 null，本函数据此**提前收手**（可达性对 k 单调：k 就够不着时更大的 k 也够不着）。
 * - 该闸只说"**这一拍**的骰面/充能在 ≤K 次调和内够得着该技能"，**不含**换人等前置动作的
 *   费用（换人的 1 枚骰子要另写一条规则/字段）；也不读对手隐藏信息（纯己方 state）。
 */
function canAffordWithinTunings(
  skillDefId: number,
  k: number,
  ctx: PlanFieldContext,
  self: PbViewPlayer,
): boolean | undefined {
  const index = skillAffordabilityIndex(ctx)
  if (index === null) return undefined
  const entry = index.get(skillDefId)
  if (entry === undefined) return undefined
  if (!energySatisfiedFor(entry, self)) return false

  const dice = dicePoolOf(self)
  const handCount = handCountOf(self)
  const active = activeTuningDiceTypeOf(self)
  // K 非有限/负数（畸形计划；validate 另有槽位腿）⇒ 夹紧到 0，只在当前骰面上判
  const budget = Number.isFinite(k) && k > 0 ? Math.floor(k) : 0
  const maxK = Math.min(budget, handCount)
  for (let used = 0; used <= maxK; used++) {
    if (used > 0 && active === null) break
    const pool = used === 0 ? dice : reachableAfterTunings(dice, used, active as DiceType, handCount)
    if (pool === null) break
    if (payableOf(entry.demand, pool)) return true
  }
  return false
}

/**
 * `dice.canReach.<element>Omni.withinTunings.<K>`（number）。
 *
 * 值 = **≤K 次调和内可达到的 `<element>` 骰 + 万能骰的最大枚数**（对 k ∈ [0, min(K, 手牌数)]
 * 取最大；k=0 一档恒在，故下界 = 当前枚数）。典型写法：
 * `{"field": "dice.canReach.pyroOmni.withinTunings.2", "op": ">=", "value": 4}`
 * = "两次调和之内凑得出 4 枚火+万能"——这正是"段能不能走完"的硬闸，
 * 而 `dice.pyro+omni >= 4` 只看当前骰面（会漏掉"先调和再爆发"的可达段）。
 *
 * 口径与边界（逐条）：
 * - 与 `dice.<element>+omni` **同域**（元素 + 万能；万能可抵元素费），只是把"调和可达"算进去；
 * - 调和把非目标元素、非万能的骰面换成**出战角色元素**，所以只有当 `<element>` = 出战元素时
 *   枚数才会上升；其它元素取 max 后通常 = 当前枚数（诚实读数，不是"够不着"的假阴性）；
 * - **没有出战元素** ⇒ 只报 k=0 的当前枚数（下界，不做乐观假设）；
 * - 总是返回数字（不返回 undefined）：骰面是己方可见信息，读不到时的下界就是 0 枚以上。
 */
function canReachOmniWithinTunings(element: ElementName, k: number, self: PbViewPlayer): number {
  const target = DICE_TYPE_BY_ELEMENT[element]
  const omni = DICE_TYPE_BY_ELEMENT.omni
  const countOf = (pool: readonly DiceType[]): number =>
    pool.reduce((n, die) => (die === target || die === omni ? n + 1 : n), 0)

  const dice = dicePoolOf(self)
  let best = countOf(dice)
  const active = activeTuningDiceTypeOf(self)
  if (active === null) return best
  const handCount = handCountOf(self)
  const budget = Number.isFinite(k) && k > 0 ? Math.floor(k) : 0
  const maxK = Math.min(budget, handCount)
  for (let used = 1; used <= maxK; used++) {
    const pool = reachableAfterTunings(dice, used, active, handCount)
    if (pool === null) break
    const count = countOf(pool)
    if (count > best) best = count
  }
  return best
}

function resolveSequenceField(
  field: string,
  ctx: PlanFieldContext,
  self: PbViewPlayer,
  opponent: PbViewPlayer,
): boolean | number | string | undefined {
  if (!isSequencePlanField(field)) return undefined

  // ── L1-6：调和可达性（`self.canAfford.…` / `dice.canReach.…`）────────────────
  // 与 F1/F2/F6 的历史读数**不同族**：这两个字段是**从当前 state 现算的前瞻量**
  // （骰面 + 手牌数 + 出战元素），不依赖任何执行期累计状态 ⇒ 静态回放逐点可求值、
  // **不降级**（与 F3 实体字段同族，见 plan-replay.ts 文件头的可求值性分列）。
  let reach = CAN_AFFORD_FIELD_RE.exec(field)
  if (reach) return canAffordWithinTunings(Number(reach[1]), Number(reach[2]), ctx, self)
  reach = CAN_REACH_OMNI_FIELD_RE.exec(field)
  if (reach) return canReachOmniWithinTunings(reach[1] as ElementName, Number(reach[2]), self)

  const strictRuntime = ctx.strictMissingRuntimeFields === true

  // F1：计划侧 flag 记忆（对局 / 回合两个作用域）
  let m = /^plan\.(flag|turnFlag)\.([A-Za-z][A-Za-z0-9_]{0,31})$/.exec(field)
  if (m) {
    const set = m[1] === "flag" ? ctx.gameFlags : ctx.turnFlags
    if (strictRuntime && set === undefined) return undefined
    return set?.has(m[2]) ?? false
  }

  // F2：回合内动作史（回合首动 = "none"）
  if (field === "self.lastActionCase") {
    if (strictRuntime && ctx.lastActionCase === undefined) return undefined
    return ctx.lastActionCase ?? "none"
  }
  // L1-9：本回合已花骰数（回合作用域计数；缺省 = 0，与 F6 计数同族）
  if (field === "self.diceSpentThisTurn") {
    if (strictRuntime && ctx.diceSpentThisTurn === undefined) return undefined
    return ctx.diceSpentThisTurn ?? 0
  }
  m = /^self\.skillUsedThisTurn\.(normal_attack|elemental_skill|burst)$/.exec(field)
  if (m) {
    if (strictRuntime && ctx.skillUsedThisTurn === undefined) return undefined
    return ctx.skillUsedThisTurn?.has(m[1] as SkillTypeName) ?? false
  }
  m = /^self\.cardPlayedThisTurn\.(\d+)$/.exec(field)
  if (m) {
    if (strictRuntime && ctx.cardPlayedThisTurn === undefined) return undefined
    return ctx.cardPlayedThisTurn?.has(Number(m[1])) ?? false
  }

  // F6（L1-10）：整局计数（**回合切换不清零**；缺省 = 0 ⇒ 条件按"还没发生"求值）
  m = /^self\.cardPlayedThisGame\.(\d+)$/.exec(field)
  if (m) {
    if (strictRuntime && ctx.cardPlayedThisGame === undefined) return undefined
    return ctx.cardPlayedThisGame?.get(Number(m[1])) ?? 0
  }
  if (field === "self.tuningsThisGame") {
    if (strictRuntime && ctx.tuningsThisGame === undefined) return undefined
    return ctx.tuningsThisGame ?? 0
  }
  m = /^opp\.cardPlayedThisGame\.(\d+)$/.exec(field)
  if (m) {
    if (strictRuntime && ctx.oppCardPlayedThisGame === undefined) return undefined
    return ctx.oppCardPlayedThisGame?.get(Number(m[1])) ?? 0
  }

  // F3：实体可观察性
  m = /^(self|opponent)\.active\.hasStatus\.(\d+)$/.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const statusId = Number(m[2])
    return (activeCharacterOf(player)?.entity ?? []).some((e) => e.definitionId === statusId)
  }
  m = /^(self|opponent)\.characters\.(\d+)\.hasStatus\.(\d+)$/.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const statusId = Number(m[3])
    return (characterByDefIdOf(player, Number(m[2]))?.entity ?? []).some((e) => e.definitionId === statusId)
  }
  m = /^(self|opponent)\.(summons|supports)\.has\.(\d+)$/.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const list = m[2] === "summons" ? player.summon : player.support
    const defId = Number(m[3])
    return (list ?? []).some((e) => e.definitionId === defId)
  }
  // F3 战斗状态存在性（P0-3）：读该侧 combatStatuses 区（与 summons/supports.has 同构）
  m = /^(self|opponent)\.combatStatus\.has\.(\d+)$/.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const defId = Number(m[2])
    return (player.combatStatus ?? []).some((e) => e.definitionId === defId)
  }
  // F3 实体变量比较（P0-3）：该实体**暴露的可见变量**且名字匹配时取值，
  // 否则 undefined（实体不存在 / 名字不是该实体的暴露变量 ⇒ 条件不成立）。
  m = ENTITY_VAR_FIELD_RE.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const list = m[2] === "summons" ? player.summon : player.support
    const defId = Number(m[3])
    const entity = (list ?? []).find((e) => e.definitionId === defId)
    if (!entity || entity.variableName !== m[4]) return undefined
    return entity.variableValue
  }
  m = STATUS_VAR_FIELD_RE.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const character = m[2] === "active"
      ? activeCharacterOf(player)
      : characterByDefIdOf(player, Number(m[3]))
    const defId = Number(m[4])
    const entity = (character?.entity ?? []).find((e) => e.definitionId === defId)
    if (!entity || entity.variableName !== m[5]) return undefined
    return entity.variableValue
  }
  m = COMBAT_STATUS_VAR_FIELD_RE.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const defId = Number(m[2])
    const entity = (player.combatStatus ?? []).find((e) => e.definitionId === defId)
    if (!entity || entity.variableName !== m[3]) return undefined
    return entity.variableValue
  }
  // F3 夜魂快捷域（P0-3）：角色 entity[] 中 variableName === "nightsoul" 的实体值；不在场 = 0
  m = /^(self|opponent)\.(active|characters\.(\d+))\.nightsoul$/.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const c = m[2] === "active" ? activeCharacterOf(player) : characterByDefIdOf(player, Number(m[3]))
    return (c?.entity ?? []).find((e) => e.variableName === NIGHTSOUL_VAR_NAME)?.variableValue ?? 0
  }
  m = /^(self|opponent)\.(active|characters\.(\d+))\.equipped\.([a-z_]+)$/.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    const tag = m[4]
    const c = m[2] === "active" ? activeCharacterOf(player) : characterByDefIdOf(player, Number(m[3]))
    return (c?.entity ?? []).some((e) => entityHasTag(ctx, e.definitionId, tag))
  }
  m = /^(self|opponent)\.(active|characters\.(\d+))\.shield$/.exec(field)
  if (m) {
    const player = m[1] === "self" ? self : opponent
    if (m[2] === "active") {
      const active = activeCharacterOf(player)
      // 出战位：角色实体 + 己方 combatStatus 的 shield 合计（threat.ts.shieldTotal 复用）
      return active ? shieldTotal(player, active) : 0
    }
    return ownShieldOf(characterByDefIdOf(player, Number(m[3])))
  }

  return undefined
}

// ── 字段静态类型（公开只读接口，2026-11 从 validate.ts 提炼）──────────────
//
// 为什么放在这里：字段白名单（`isKnownPlanField`）与字段求值（`resolvePlanField`）
// 都在本文件，字段的**静态类型**是同一张表的第三个投影。此前它只以私有形态存在于
// validate.ts（`strictFieldType` / `BOOLEAN_FIELD_PATTERNS`），新的封闭表达式组件
// 又需要同一份结论 ⇒ 提炼到本文件形成**单一来源**，旧校验器与新组件共同调用；
// 提炼只移动声明，字段白名单、字段取值与旧条件校验的行为逐字节不变。

/** 字段的静态类型（= `resolvePlanField` 的返回类型投影） */
export type PlanFieldType = "boolean" | "number" | "string"

/**
 * 布尔语义字段的**形状镜像表**（H11，2026-09-20；2026-11 从 validate.ts 提炼到本文件）。
 *
 * 下列字段在 `resolvePlanField` / `resolveSequenceField` / `resolveThreatField` 里返回
 * **boolean**，而运行时的 `compare()`（本文件下半部）只做
 * ① 数字字符串 → number、② boolean ↔ number 两种同化，**没有 boolean ↔ string
 * 同化** ⇒ 字面量 `"true"` / `"false"` 走 `actual === expected` 恒假 = 静默死条件
 * （LLM 常见形态 `{"field":"plan.flag.x","op":"==","value":"true"}`）。
 *
 * 同步纪律：本表是**求值分支的只读形状镜像**，命中以下分支之一即布尔：
 *   characterField 的 `alive` / `satied`；`hand.hasCard.<id>`；
 *   `hand.attached.<id>` / `hand.<cardDefId>.attached.<id>`；
 *   `(self|opponent).declaredEnd`；`plan.(flag|turnFlag).<name>`；
 *   `self.skillUsedThisTurn.<type>`；`self.cardPlayedThisTurn.<defId>`；
 *   `*.hasStatus.<id>`；`*.(summons|supports).has.<id>`；`*.combatStatus.has.<id>`；
 *   `*.equipped.<tag>`；`opp.threat.lethal` / `opp.threat.burstReady`；
 *   `self.canAfford.<skill defId>.withinTunings.<K>`（L1-6）。
 * 改本文件的布尔分支时必须同步本表（对账用例见 validate-robustness.test.ts 与
 * expression/ 的字段类型用例）。
 *
 * **冻结**：该表是旧校验器（H11 文案）与封闭表达式组件的共同判据。若允许同进程
 * `push`/`splice`，任一调用方都能悄悄改变另一方的校验行为（跨模块的隐藏耦合）。
 * `Object.freeze` 只冻结数组结构；表内 RegExp 均无 `g` 旗标、无 `lastIndex` 状态。
 */
export const BOOLEAN_FIELD_PATTERNS: readonly RegExp[] = Object.freeze([
  /^(self|opponent)\.active\.(alive|satied)$/,
  /^(self|opponent)\.characters\.\d+\.(alive|satied)$/,
  /^hand\.hasCard\.\d+$/,
  /^hand\.attached\.\d+$/,
  /^hand\.\d+\.attached\.\d+$/,
  /^(self|opponent)\.declaredEnd$/,
  /^plan\.(flag|turnFlag)\.[A-Za-z][A-Za-z0-9_]{0,31}$/,
  /^self\.skillUsedThisTurn\.(normal_attack|elemental_skill|burst)$/,
  /^self\.cardPlayedThisTurn\.\d+$/,
  /^(self|opponent)\.(active|characters\.\d+)\.hasStatus\.\d+$/,
  /^(self|opponent)\.(summons|supports)\.has\.\d+$/,
  /^(self|opponent)\.combatStatus\.has\.\d+$/,
  /^(self|opponent)\.(active|characters\.\d+)\.equipped\.[a-z_]+$/,
  /^opp\.threat\.(lethal|burstReady)$/,
  // L1-6：调和可达性（`self.canAfford.…` 返回 boolean；`dice.canReach.…` 返回 number，不入表）
  CAN_AFFORD_FIELD_RE,
  // V4（2026-12-09）：控制状态与顺位/结束预览的布尔位
  /^(self|opponent)\.(active|characters\.\d+)\.(frozen|canAct)$/,
  /^(self|opponent)\.nextActive\.alive$/,
  /^endPhase\.ifBothEndNow\.self\.supports\.\d+\.willTrigger$/,
  /^endPhase\.ifBothEndNow\.opponent\.active\.projectedHpIsExact$/,
  ...CAND_EXISTS_PATTERNS,
])

/** 该字段是否为布尔语义（见 BOOLEAN_FIELD_PATTERNS 的同步纪律） */
export function isBooleanPlanField(field: string): boolean {
  return BOOLEAN_FIELD_PATTERNS.some((re) => re.test(field))
}

/**
 * 字段的静态类型（**只对已通过 `isKnownPlanField` 的字段有意义**）。
 *
 * 特别地：实体变量名恰好叫 `aura`、或 flag 恰好叫 `phase` 时，它不是角色的 aura /
 * 当前阶段 id —— 调用方必须先过白名单再问类型（旧校验器的同一纪律）。
 */
export function strictFieldType(field: string): PlanFieldType {
  if (isBooleanPlanField(field) || field === "self.firstMoverThisRound" || field === "self.canActAgainThisTurn") return "boolean"
  if (
    field === "phase" || field === "self.lastActionCase"
    // V4：顺位的下一名角色的附着与元素同样是字符串域（与 active/characters 的 aura/element 同口径）
    || /^(self|opponent)\.nextActive\.aura$/.test(field)
    || /^(self|opponent)\.(active|characters\.\d+)\.(aura|element)$/.test(field)
  ) return "string"
  return "number"
}

// ── 条件求值 ───────────────────────────────────────────────────────────

function compare(actual: number | string | boolean, op: PlanConditionOp, expected: number | string | boolean): boolean {
  // LLM 常把数字写成字符串（"1605"）：==/!= 时若 actual 为数字且 expected 为数值字符串，做数值同化
  if ((op === "==" || op === "!=") && typeof actual === "number" && typeof expected === "string") {
    const t = expected.trim()
    if (t !== "" && !Number.isNaN(Number(t))) expected = Number(t)
  }
  // LLM 可能对布尔字段写 1/0（"alive == 1"）：做布尔同化，避免恒假死规则
  if (typeof actual === "boolean" && typeof expected === "number") {
    expected = expected !== 0
  }
  switch (op) {
    case "==": return actual === expected
    case "!=": return actual !== expected
  }
  if (typeof actual !== "number" || typeof expected !== "number") return false
  switch (op) {
    case "<=": return actual <= expected
    case ">=": return actual >= expected
    case "<": return actual < expected
    case ">": return actual > expected
  }
}

/**
 * 求值单条 when 项。`value` 为 "$field.path" 时动态引用另一字段。
 * 任一侧解析失败（undefined）→ false。
 *
 * F4：项为 `{ anyOf: [...] }` 析取组时，**组内任一成员为真即整组为真**；外层
 * when 数组仍是合取（evaluateWhenAll 逐项 every）。成员按 SimpleWhenConditionV1
 * 校验（validate 拒收嵌套），这里用同一函数递归求值——运行期出现嵌套时按
 * 普通字段解析失败落 false（防御，不抛错）。
 */
export function evaluateWhenCondition(
  cond: WhenConditionV1 | SimpleWhenConditionV1,
  ctx: PlanFieldContext,
): boolean {
  if (isAnyOfWhenCondition(cond)) {
    return cond.anyOf.some((member) => evaluateWhenCondition(member, ctx))
  }
  const actual = resolvePlanField(cond.field, ctx)
  if (actual === undefined) return false
  let expected = cond.value
  if (typeof expected === "string" && expected.startsWith("$")) {
    const ref = resolvePlanField(expected.slice(1), ctx)
    if (ref === undefined) return false
    expected = ref
  }
  return compare(actual, cond.op, expected)
}

export function evaluateWhenAll(
  when: readonly WhenConditionV1[] | undefined,
  ctx: PlanFieldContext,
): boolean {
  if (!when || when.length === 0) return true
  return when.every((c) => evaluateWhenCondition(c, ctx))
}

/**
 * any-hold 求值器（GamePlanV2 的 success/fail/interrupt 判定用，2026-09-15 P1）：
 * 任一条件为真即真；**省略/空数组 = false**（与 evaluateWhenAll 的恒真相反——
 * 未声明判定就是不触发）。语义逐字对齐显式网 `matchesAny`
 * （FragmentResolver.ts:310-311：`conditions.some(evaluateCondition)`）；
 * `entry_when` / 边 `condition` 仍走 evaluateWhenAll（恒真，合取）。
 */
export function evaluateWhenAny(
  when: readonly WhenConditionV1[] | undefined,
  ctx: PlanFieldContext,
): boolean {
  if (!when || when.length === 0) return false
  return when.some((c) => evaluateWhenCondition(c, ctx))
}
