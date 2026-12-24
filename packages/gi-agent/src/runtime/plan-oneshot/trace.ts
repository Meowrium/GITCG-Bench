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
 * plan_trace.json — 计划执行日志（设计文档 §4）。
 * 与 game_state_log.json 并列落盘；stateLogIndex 的对齐由 oracle 回算侧
 * 按 (round, turn, seq) 顺序完成，执行期不填。
 */

import { createHash } from "node:crypto"
import type { GameSeedDerivation, Version } from "@gi-tcg/core"
import { formatRuleKey, type RuleLayer } from "./rule-key.js"
import type { IntentTransitionReasonV2, IntentVerdictV2, ScriptEventV2, ScriptPolicyV2 } from "./game-plan-v2.js"
// spend-planner P2：`spend` 键的 `reason` 字面集单一来源（纯类型导入，无运行时依赖）
import type { SpendReason } from "./spend-planner.js"
// L1-3/L1-5 K1b：`chosen.scoreBreakdown` 的载荷类型单一来源（纯类型导入，无运行时环）
import type { TieBreakBreakdown } from "./action-match.js"
// WP2 / V3 opt-in：`intent.layer` / `script.layer` 的层槽位键类型（纯类型导入：
// expression/types.ts 不反向依赖本模块，无运行时环）
import type { PlanExprLayerKey } from "./expression/types.js"

/**
 * 执行策略（`intentExecutionPolicy`）的增量 trace 记录。
 *
 * **仅当**调用方显式选择了 `entry-reeval/1` 或 `pre-fallback/1` 且本决策点真的发生
 * 重评切换 / 回落前借用时才落键；缺省 `default` 模式**整个键省略**（旧 trace 逐字节
 * 不变）。字段只作诊断读数，不参与回放状态机。
 */
export interface IntentPolicyTrace {
  policy: "entry-reeval/1" | "pre-fallback/1"
  /** Arm 1：进入规则链前按 `entryOrder` 重评入口并切换了意图 */
  reevalSwitch?: { from: string; to: string }
  /** Arm 2：回落前在独立副本上从其他就绪意图借用一个可执行局部动作 */
  preFallbackBorrow?: {
    /** 借用发生前本层活跃意图（可能为 null） */
    fromIntentId: string | null
    /** 产出该动作的就绪意图 */
    intentId: string
    /** 获选规则键（与 matchedRule 同源） */
    ruleKey: string
    ruleScope: string
    priority: number
    scriptStep?: number
    layer?: string
    candidateCount: number
  }
}

/**
 * lean 模式（traceSignatures="lean"）的签名指针算法：整份 stateSignature 的
 * sha256 前 16 hex（64 位）。同 seed 确定性对局下签名内容唯一，碰撞概率可忽略；
 * 反查（sig-backfill.ts）按 state log 暂停点重算签名后以同算法匹配。
 */
export const SIG_HASH_ALGO = "sha256-16hex" as const

/** 整份 stateSignature → 16 hex 短哈希（lean trace 的指针形态） */
export function sigHashOf(sig: string): string {
  return createHash("sha256").update(sig, "utf-8").digest("hex").slice(0, 16)
}

/**
 * P2-7（mutation 流折叠归因）事件类（见 `PlanTraceEntry.infoFlow` 的口径注释）：
 * - `create`：createEntity（含造牌入手）；
 * - `remove`：removeEntity（弃置/打出/调和/溢出/顶替… 全套因果，reason 非 UNSPECIFIED）；
 * - `move`：moveEntity 的白名单归因（draw / steal / swap / undraw / switch / equip / createSupport）；
 * - `var`：modifyEntityVar（digest 状态行未逐点渲染的变量）；
 * - `more`：**渲染用溢出标记**（不是引擎事件）：本段被 12 项护栏丢弃的事件数。
 */
export type InfoFlowKind = "create" | "remove" | "move" | "var" | "more"

/**
 * 实体区域短名（= core `exposeEntityWhere` 的 PbEntityArea 六值，见 core/src/io.ts:193-209）。
 * UNSPECIFIED 不落键（渲染省略该段）。
 */
export type InfoFlowArea = "character" | "status" | "summon" | "support" | "hand" | "pile"

/**
 * P2-7：infoFlow 单条（捕获时折叠后的最小归因单元）。字段逐一定义：
 * - `kind`：事件类（判别键，含渲染用 `more`）；
 * - `who`：**绝对**玩家侧（0|1）——`create`/`remove` = 实体所有者，`move` = **来源侧**
 *   （fromWho）。`var` 项**不携带**（`ModifyEntityVarEM` 无 who 字段；实体名已可判归属），
 *   `more` 项不携带。渲染侧与 trace 的 `side` 比较 ⇒ `who !== side` 时加 `opp ` 前缀；
 * - `defId`：实体定义 id（**身份唯一来源**；不记名字，渲染侧经 `nameOf` 解析）。
 *   `0` = 引擎脱敏（对手手牌/牌堆 hidden，core/src/io.ts:485-486 把 definitionId 置 0）
 *   ⇒ 渲染 `?`；`more` 项无；
 * - `area`：事件所在区域（`create`/`remove` = 所在区；`move` = **来源区**）；UNSPECIFIED 不落键；
 * - `reason`：因果短名。`move` = draw｜steal｜swap｜undraw｜switch｜equip｜createSupport；
 *   `remove` = disposed｜played｜played-no-effect｜drawn｜tuning｜overflow｜equip-overridden｜
 *   support-overridden｜target-of-support（英文短名与枚举的逐项映射见 plan-player-io.ts 的两张表）；
 * - `toArea` / `toWho`：仅 `move`（落点区 / 落点玩家侧）；
 * - `count`：连续同键事件折叠计数（**缺省 = 1**，JSON 不落 1）；
 * - `varName` / `from` / `to` / `dir`：仅 `var`——变量名、折叠段**首值**（段前已知值；
 *   未知则省略 ⇒ 渲染 `?`）、**末值**、增减向（INCREASE = "up"；`from` 未知时仍可判向，
 *   渲染不重复输出）。
 */
export interface InfoFlowItem {
  kind: InfoFlowKind
  who?: 0 | 1
  defId?: number
  area?: InfoFlowArea
  reason?: string
  toArea?: InfoFlowArea
  toWho?: 0 | 1
  count?: number
  varName?: string
  from?: number
  to?: number
  dir?: "up" | "down"
}

/**
 * L1-10（整局计数 `opp.cardPlayedThisGame.<defId>`）**唯一口径**之一：对手**可见**的
 * "打出 / 弃置" `removeEntity` 原因短名集合（名字域见 {@link InfoFlowItem.reason}）。
 *
 * - `played` / `played-no-effect`（`eventCardPlayed` / `eventCardPlayNoEffect`）：事件牌
 *   从手牌离场即公开——这是"对手打出了这张牌"的可见通道；
 * - `disposed` / `support-overridden` / `equip-overridden` / `target-of-support`：
 *   公开可见的弃置 / 顶替（core/src/io.ts 的 hidden 判据只对 `overflow` /
 *   `elementalTuning` 脱敏 ⇒ 这些原因的 defId 真的看得见）。
 *
 * **不收**：`drawn`（抽牌：牌库 → 手牌的流出，不是打出也不是弃置）、`tuning` /
 * `overflow`（core/src/io.ts:354-357 对**对手**的手牌/牌堆这两种原因把 `definitionId`
 * 置 0 ⇒ 物理不可见，恒 defId = 0；装备顶替的旧装备也走 `overflow`，同属替换废件）。
 *
 * 口径纪律：本集合只覆盖 `removeEntity` 通道；装备 / 支援 / 天赋牌从手牌公开上场走
 * `moveEntity`（见 {@link OPP_REVEALED_PLAY_MOVE_REASONS}），两条通道合起来才是"对手
 * 公开打出 / 弃置"的完整口径（宁少不错：不可见的事件不猜）。
 */
export const OPP_REVEALED_PLAY_REASONS: ReadonlySet<string> = new Set([
  "played", "played-no-effect", "disposed", "support-overridden", "equip-overridden", "target-of-support",
])

/**
 * L1-10（整局计数 `opp.cardPlayedThisGame.<defId>`）**唯一口径**之二：对手从手牌**公开
 * 上场**的 `moveEntity` 原因短名集合（core 的 `MoveEntityM.reason` = equip / createSupport，
 * 与 core/src/io.ts 的 `REASON_MAP` 逐项对应；短名见 plan-player-io.ts 的 move 表）。
 * 装备 / 支援 / 天赋牌打出时由「手牌 → 角色区 / 支援区」的 `moveEntity` 完成（不是
 * `removeEntity`），此前这一通道未被计入 ⇒ 公开信息漏计（任务 6）。
 *
 * **来源区必须是 hand**（判据见 {@link isOppRevealedPlay}）：牌库 / 牌堆 / 场上流转与
 * 衍生附着（`createEntity` 造出的装备 / 支援）不是"从手牌打出"。
 */
export const OPP_REVEALED_PLAY_MOVE_REASONS: ReadonlySet<string> = new Set(["equip", "createSupport"])

/**
 * 单条 infoFlow 项是否为"对手**可见**打出/弃置"（L1-10）。共同前提：`who` = 对手侧且
 * `defId > 0`（引擎已按可见性把不可见的 defId 置 0 ⇒ `> 0` 即"真被揭示"）。事件类分两条通道：
 * ① `remove`：reason ∈ {@link OPP_REVEALED_PLAY_REASONS}（事件牌打出 / 可见弃置 / 顶替）；
 * ② `move`：reason ∈ {@link OPP_REVEALED_PLAY_MOVE_REASONS}、**来源区 = hand** 且落点区 =
 *    character / support（装备 / 支援 / 天赋牌从手牌公开上场）。
 *
 * **单一实现**：执行期计数（plan-player-io 的 mutation 捕获，构造同形项后喂本函数）与
 * 静态回放（新 trace 消费执行期落盘的 `oppCardPlayedDefIds` 精确增量；旧 trace 无该键时
 * 回退从 `infoFlow` 取数）共用本判据，不各写一套。
 */
export function isOppRevealedPlay(item: InfoFlowItem, oppSide: 0 | 1): boolean {
  if (item.who !== oppSide || (item.defId ?? 0) <= 0 || item.reason === undefined) return false
  if (item.kind === "remove") return OPP_REVEALED_PLAY_REASONS.has(item.reason)
  if (item.kind === "move") {
    return item.area === "hand"
      && OPP_REVEALED_PLAY_MOVE_REASONS.has(item.reason)
      && (item.toArea === "character" || item.toArea === "support")
  }
  return false
}

/**
 * 对手可见打出/弃置的**逐副本** defId 清单（L1-10；判据见 {@link isOppRevealedPlay}）。
 * 折叠计数 `count`（缺省 1）展开为逐副本——回放侧据此按牌计数，与执行期"一次事件一次
 * 计数"逐字节同口径。
 */
export function revealedOppCardDefIdsOf(items: readonly InfoFlowItem[], oppSide: 0 | 1): number[] {
  const out: number[] = []
  for (const item of items) {
    if (!isOppRevealedPlay(item, oppSide)) continue
    const defId = item.defId ?? 0
    for (let i = 0, n = Math.max(1, item.count ?? 1); i < n; i++) out.push(defId)
  }
  return out
}

/**
 * PbDiceType 枚举 → 短名（决策证据面**单一来源**，trace 的 `decisionView.dice` 与
 * 证据解码/导出（decision-evidence.ts）共用）：
 * 0 = 引擎脱敏（对手骰面）/未指定；1..7 = 元素（cryo/hydro/pyro/electro/anemo/geo/dendro）；
 * 8 = 万能（omni）。映射与 core `exposeState` 的 `PbDiceType` 编码一致
 * （core/src/io.ts:626-629：本人骰原样，对手骰恒 UNSPECIFIED）。
 */
export const DICE_TYPE_NAMES = [
  "unspecified", "cryo", "hydro", "pyro", "electro", "anemo", "geo", "dendro", "omni",
] as const
export type DiceTypeName = (typeof DICE_TYPE_NAMES)[number]
/** 骰面短名（未知枚举值原样落 `?<n>`：证据解码永不抛错） */
export type DiceFaceName = DiceTypeName | `?${number}`

/** 骰面枚举 → 短名 */
export function diceTypeNameOf(type: number): DiceFaceName {
  return (DICE_TYPE_NAMES as readonly string[])[type] as DiceTypeName | undefined
    ?? `?${type}`
}

/**
 * 决策时刻的己方角色资源读数（P0-3，2026-11-03；= `DecisionView.self[]` 的载荷）。
 *
 * 数据源 = 决策时刻送达的 `PbViewState`（`exposeCharacter`）：`health` / `energy` /
 * `maxEnergy` 直接取引擎暴露值；`status` / `equipment` 取角色**附着实体**
 * （`characters[].entity`）按 `PbEntityType` 分出的 defId 列表（STATUS / EQUIPMENT）。
 * 旧产物没有该键 ⇒ 消费侧按 v1 渲染，不补空数组、不补 0。
 */
export interface DecisionViewCharacter {
  defId: number
  hp: number
  energy: number
  maxEnergy: number
  /** 附着实体里 `PbEntityType.STATUS` 的 defId（决策时刻对本人可见） */
  status: number[]
  /** 附着实体里 `PbEntityType.EQUIPMENT` 的 defId（决策时刻对本人可见） */
  equipment: number[]
}

/**
 * 决策侧**可见**读数（2026-10-26 证据可读性批，= `PlanTraceEntry.decisionView` 的载荷）。
 *
 * **可见性口径（唯一来源 = 引擎 `exposeState(side, state)`，core/src/io.ts:618-647）**：
 * - `dice`：**本人**骰面（含元素/万能；顺序 = 引擎骰序）。对本人恒可见。
 * - `hand`：**本人**手牌 definitionId（顺序 = 引擎手牌序）。对本人恒可见。
 * - `opp`：对手**只落数量**——`exposeState` 对非本人把骰面写成 `UNSPECIFIED`
 *   （= 0）、把对手手牌 definitionId 置 0，故对手骰面种类与手牌构成**在当时就不对本人可见**，
 *   本结构**不携带、也不允许倒填**。
 * - `self` / `remainingActions`（**v2 增量**，P0-3 2026-11-03）：己方角色 hp / energy /
 *   maxEnergy / 附着状态与装备 defId，以及 action 决策点的引擎动作候选数。旧 sidecar
 *   没有 `viewVersion` 键 ⇒ 消费侧按 v1 处理、不渲染这些段（版本门控）。
 *
 * **不泄漏**：本键只落**赛后 trace**（决策已完成、对局结束后才写盘），不进入任何实时决策
 * 输入（规则求值仍只读 `PbViewState`），不参与 `planStateSignature`，不改变对局行为。
 */
export interface DecisionView {
  /**
   * 载荷版本（P0-3）：`2` = 带 `self` / `remainingActions`；缺省 = 旧 v1
   * （只有 dice/hand/opp）。读侧按本键门控渲染，旧产物渲染逐字节不变。
   */
  viewVersion?: 2
  /** 本人骰面短名（长度 = 骰池枚数；解码见 {@link DICE_TYPE_NAMES}） */
  dice: DiceFaceName[]
  /** 本人手牌 definitionId（长度 = 手牌张数；0 = 引擎脱敏，正常不会在本人手牌出现） */
  hand: number[]
  /** 对手**可见计数**（身份不可见：骰面种类 / 手牌构成当时即不可见） */
  opp: { dice: number; hand: number }
  /** v2：己方三名角色的决策时刻资源读数（顺序 = 引擎角色序） */
  self?: DecisionViewCharacter[]
  /**
   * v2：该决策点的引擎动作候选数（`validActions.length`）；只对 `method === "action"`
   * 落键（其它方法的 candidateCount 是手牌/骰子/候选数，语义不同）。缺键 = 未记录。
   */
  remainingActions?: number | null
}

/**
 * mulligan（起手换牌）**实际执行**证据（2026-10-26 证据可读性批，= `PlanTraceEntry.mulligan` 的载荷）。
 *
 * **为什么需要**：换牌 mutation 发生在 switchHands 决策**之后**、下一条条目之前，按
 * `infoFlow` 的归属口径会被记到**下一条**条目（chooseActive）上 ⇒ 只看 switchHands 条目
 * 无法复核"实际换了哪几张"。本键把同一批事件**回写**到 switchHands 条目上（同 seq 可关联），
 * 内容只来自引擎 mutation 流（本人手牌 defId，对本人可见），不是从计划声明倒填。
 *
 * **口径**：
 * - `removedFromHand`：实际从手牌回到牌堆的 defId，按事件序（`moveEntity` reason=switch，
 *   hand→pile，fromWho = 本人）；
 * - `drawnIntoHand`：实际从牌堆换入手牌的 defId，按事件序（pile→hand）；
 * - `matchesRequested`：与 `chosen.removedDefIds`（计划请求换出的 defId 多重集）是否逐副本相等；
 *   `null` = `chosen` 为 null（旧 keep_all 档 / 无规则），请求侧不可判。
 *
 * 落键纪律：仅**起手** switchHands 条目（`isOpeningSwitchHands`）落键；中层 331804
 * 的 switchHands 不落（语义不同，由 notes 标记）。事件流在决策后未能观测（无下一条条目）
 * ⇒ 键省略（不做推测）。
 */
export interface MulliganEvidence {
  removedFromHand: number[]
  drawnIntoHand: number[]
  matchesRequested: boolean | null
}

export interface TacticalGuardTrace {
  candidateIndex?: number
  proposedBy?: Pick<NonNullable<PlanTraceEntry["matchedRule"]>, "scope" | "priority" | "layer" | "layerLabel" | "intentId">
  cardDefId: number
  decision: "block" | "allow" | "abstain"
  reason: string
  outcomes: number
  /** Distinct public certificate gates that prevented an outcome from being verified. */
  probeRefusals?: readonly string[]
}

export interface TacticalSolverTrace {
  version: number
  decision: "rule_chain" | "lethal" | "initiative"
  guards?: TacticalGuardTrace[]
  nodesSpent?: number
  proof?: import("./turn-solver.js").TacticalSolverTrace
  forcedLoss?: import("./turn-solver.js").TacticalSolverTrace
  proofStatus?: "uncertified-view" | "no-eligible-action" | "rpc-mismatch" | "engine-error"
  /** Public certificate exclusions, never private hands, dice faces, seeds, or a raw exception. */
  proofBlockers?: readonly string[]
  revalidation?: "confirmed" | "released"
  initiative?: { intentId: string; layer: string }
}

export interface PlanTraceEntry {
  /**
   * 方向一（`thenFallbacks`）**增量可选键**：仅当命中/尝试的规则声明了 `thenFallbacks`
   * 时落键。`optionIndex` = 获选项序号（0 = 首选 `rule.then`，>=1 = 真实备选恢复）；
   * `optionFailures` = 获选前每个失败选项的失败原因（`veto` 战术否决 / `budget` 预算拦截 /
   * `availability` / `preview-filtered` / `disabled` / `constraint` 四类 `classifyThenMissKind`
   * 未匹配）。未声明 `thenFallbacks` 的规则完全省略。
   */
  thenChain?: ThenChainTraceV1
  /**
   * 方向一（`thenFallbacks`）**增量可选键**：整条链全部失败时记录各失败链的父规则键与逐项
   * 失败原因（供漏斗统计）。所有选项均因 `veto` 被挡时不记（沿用 veto 不落 thenMiss 语义）。
   * 未声明 `thenFallbacks` 的规则完全省略。
   */
  thenChainMisses?: ThenChainMissV1[]
  endPhaseSnapshot?: import("./end-phase-engine.js").EndPhaseEngineSnapshot
  seq: number
  round: number
  turn: number
  /**
   * B7-a：环境随机段的执行读数（**增量可选键**；`plan.chance` 缺省或本次未求值时省略
   * ⇒ 旧条目形状逐字节不变）。
   *
   * 字段 = 节点 id、事件种类、精确概率模型标识与版本、枚举结果数与本层预算、声明分支 id 与概率、
   * 各候选 EV、并列裁决后的选中候选、实际命中分支、最终规则键、回退原因（封闭词表）。
   * 口径见 docs/chance-branching.md「执行层」一节。
   */
  chance?: import("./chance-executor.js").ChanceTraceRecord
  /** Opt-in relaxed public-view immediate dice-producer guard readings (`relaxedDiceGuard`). */
  diceGuard?: TacticalGuardTrace[]
  /** Bounded zero-omniscience local search reading (`GamePlanV1.localSearch`). */
  localSearch?: import("./local-search.js").LocalSearchTrace
  method: "action" | "chooseActive" | "switchHands" | "rerollDice" | "selectCard"
  /**
   * 方向五 opt-in 读数：本决策点里 `cand.exists.*` 原子条件的实际评估次数
   * （truthy/falsy/notEvaluable 与逐字段分布）。仅当计划引用 `cand.exists.*`
   * 且求值发生在该点时落键（旧计划 trace 逐字节不变）。
   */
  candPredicateReads?: {
    evaluated: number
    truthy: number
    notEvaluable: number
    byField: Record<string, { evaluated: number; truthy: number; notEvaluable: number }>
  }
  /** 预留：与 game_state_log 暂停点下标的对齐位，执行期恒为 null */
  stateLogIndex: number | null
  /** 决策时刻本玩家视角 state 的 JSON 签名；oracle 侧用 exposeState(side, state) 重算匹配。
   *  lean 模式（traceSignatures="lean"）下省略，改由 sigHash 承载指针。 */
  stateSignature?: string
  /**
   * lean 模式专用：整份 stateSignature 的短哈希（SIG_HASH_ALGO）。
   * 消费侧经 sig-backfill.ts 从同局 game_state_log.json 按签名反查回填；
   * full / 旧格式条目恒无此字段（默认路径逐字节不变）。
   */
  sigHash?: string
  phaseId: string | null
  candidateCount: number
  matchedRule: {
    scope: "phase" | "global" | "opening" | "script"
    /**
     * scope === "global"/"phase"：链上 first-match 优先级；scope === "opening"：恒 0；
     * **scope === "script"：步序**（`script.steps` 数组下标）——该 scope 下本字段
     * **不是**排序键，且与 `scriptStep` 同值（§5.1 口径）。消费侧不得把它当优先级读。
     */
    priority: number
    reason: string
    /**
     * 两层组合模式的层标注（D4）：缺省 = 旧单树模式，汇总键不带层前缀；
     * layer === "single" 时 layerLabel 必设（manifest singles[].label）。
     * 旧 trace 无此字段，消费侧按可选处理（缺省 = 旧行为）。
     *
     * GamePlanV2 intent 局部规则命中时 layer = "intent"（§4.4），并带 intentId；
     * 归因键 = `intent:<intentId>:global:<priority>`（不带 general/single 前缀）。
     */
    layer?: RuleLayer
    layerLabel?: string
    /** layer === "intent" 时的意图 id（§4.4；旧条目无此字段） */
    intentId?: string
    /**
     * 方案 B P1（§5.1）：`scope === "script"` 时的**步序**（`script.steps` 数组下标，
     * 与同条目的 `priority` 同值）。用途 = 让消费侧不必从 `priority` 反推语义
     * （`…:script:<k>` 的 k 也是它）；旧条目/非脚本步无此键 ⇒ 按可选处理。
     */
    scriptStep?: number
  } | null
  fallbackUsed: boolean
  /** Only emitted when a plan opts into the separate defeat replacement section. */
  tacticalSolver?: TacticalSolverTrace
  defeatReplacement?: { source: "onDefeatChooseActive" | "legacy_opening" | "first_candidate"; ruleIndex?: number; layer?: RuleLayer; layerLabel?: string }
  fallbackPolicy?: string
  /**
   * 增量可选键（B5，2026-11-09）：`chooseActive` 兜底分支的**候选角色完整顺序**
   * （引擎给的 candidateIds 逐项映射回角色 defId，数组下标 = 引擎顺序）。
   *
   * 用途 = 计划只写了一个首选角色时，事后仍可回溯「当时可换的人有哪些、顺序如何」——
   * 此前只有 `chosen`，而 `chosen === null` 时连实际换的是谁都读不出来（阵亡后的
   * 角色顺序因此不可审）。解析不出 defId 的项丢弃；整键缺省 = 旧产物形态
   * （逐字节兼容，读侧按可选处理）。
   */
  candidateDefIds?: number[]
  /**
   * 增量可选键（B5，2026-11-09）：`chosen === null` 的**归因原因**（封闭集）。
   *
   * 此前 forced chooseActive 落 `chosen: null` 只是一条无因记录，无法区分「没有 state」
   * 「引擎没给候选」「候选 id 与 state 的 id 域不一致」三种情形。现在分开记录：
   * - `state-unavailable`：决策时刻没有 state（实体不可映射 ⇒ 角色不可回溯）；
   * - `no-candidates`：RPC 候选为空（`chosenId` 只是占位 0，不是真实角色）；
   * - `candidate-not-in-state`：候选实体 id 在 state 的我方角色里找不到。
   *
   * 只在 `chosen === null` 时落键；旧条目无此键 ⇒ 读侧按"未知"处理（不得推断）。
   */
  chosenNullReason?: "state-unavailable" | "no-candidates" | "candidate-not-in-state"
  chosen: {
    actionCase: string
    skillDefId?: number
    cardDefId?: number
    targetDefId?: number
    /**
     * 增量可选键（2026-10-23 P0 读数链路批，= action-match.ts summarizeAction 的
     * 同名字段）：`useSkill` 的**主伤害目标**角色 defId。取数 = `mainDamageTargetId`
     * 经 `ctx.defIdByEntityId` 映射回定义域（解析不出 ⇒ 不落键）。
     *
     * 旧产物的 `targetDefId` 是实体编号（负值），新产物不再写它——该键只留给
     * `switchActive` 的换入角色 defId；读取侧按「缺键 = 旧口径」退化（见
     * evaluation/plan-eval/eval-game.ts 的 chosenEqualsEngine）。
     */
    mainTargetDefId?: number
    /**
     * 增量可选键（2026-10-22「后台料理 / combatFood」探针批，= action-match.ts
     * summarizeAction 的同名字段）：`playCard` 候选自带的**目标角色 defId 列表**
     * （实体 id 经 `defIdByEntityId` 解析回定义域，顺序 = 引擎候选序、已去重）。
     *
     * 用途 = 让"料理喂给了谁"进入 LLM 可见面与审计面：普通 food（`.food()`）为每个
     * 未饱腹我方角色各出一个候选，此前 chosen 只有 `{actionCase, cardDefId, costSum}`
     * ⇒ 后台喂养（`then.target` = 后台角色 defId）读不出目标，reflect 学不到、事后
     * 也审不了。解析不出 / 目标不是角色实体 ⇒ 不落键（旧 trace 形状逐字节兼容；
     * 渲染见 cli/evidence-extract.ts 的 `playCard … →1404` 段）。
     *
     * 2026-10-23 P0 起 `useSkill` 也用同键承载技能自选目标（取数 = 候选 `targetIds`
     * 逐个映射，映射不出则丢弃、空则不落键），渲染形态同 `playCard` 的目标段。
     */
    targetDefIds?: number[]
    previewDamage?: number
    /**
     * 增量可选键（2026-09-19 费用修正传递 P1，a2 = action-match.ts summarizeAction 的
     * 同名字段）：仅本动作打出的是**无效化牌**（playCard 且 `willBeEffectless`，
     * = 手牌附着 208 / `eventEffectless` tag）时落 `true`。c3 默认不匹配这类候选，
     * 故该键只在 `allow_effectless: true` 的规则命中或 fallback 全无效放行时出现；
     * 旧 trace / 普通候选无此键 ⇒ 消费侧按可选处理，形状逐字节兼容。
     */
    effectless?: true
    /**
     * 增量可选键（2026-09-19 P1，a2）：`requiredCost` 各项 count 之和（语义同
     * plan-player-io.ts 的 `costOf`，含 ENERGY）。仅在求和 > 0 时落键——无费用候选
     * 与旧产物形状逐字节一致（先例：previewDamage / threat / flagsSet）。
     */
    costSum?: number
    /**
     * 增量可选键（P1-5，2026-09-20，= action-match.ts summarizeAction 的同名字段）：
     * 本动作**第一个伤害 preview** 的 `DamageEM.damage_type` 短名
     * （physical / cryo / … / piercing / heal）。**有伤害 preview 且类型可命名时恒落**
     * （含默认 physical）；旧 trace / 无伤害 preview 的候选无此键 ⇒ 消费侧按可选处理，
     * 形状逐字节兼容。用途：LLM 知道"这一击打的是什么伤害类型"（元素转换 / 反应前提）。
     */
    previewDamageType?: string
    /**
     * 增量可选键（P1-5，2026-09-20，= action-match.ts summarizeAction 的同名字段）：
     * 本动作 `ApplyAuraEM` preview 的附着元素短名（= 打完后附着的元素）。**仅当存在
     * apply_aura 且元素可命名时落键**；旧 trace 无此键 ⇒ 消费侧按可选处理。
     */
    previewAura?: string
    /**
     * 增量可选键（2026-09-20 P1-4）：`switchHands`（起手换牌 / 中层 331804 复用）本次
     * 实际换出的**牌面 defId** 列表（按手牌序，与 RPC 回包 removedHandIds 各自的手牌
     * 位置一一对应）。旧条目无此键 ⇒ 消费侧按"未知"渲染（`switchHands` 裸词，
     * 逐字节兼容）；**空数组**是有效读数（规则参与但一张没换）。
     */
    removedDefIds?: number[]
    /**
     * 增量可选键（2026-09-29）：**调和实际弃掉的那张牌的 defId**（`then.discard` 的
     * 战绩读数，取数见 action-match.ts 的 summarizeAction）。旧条目无此键 ⇒ 消费侧
     * 按"未知"渲染（裸 `elementalTuning`，逐字节兼容）。
     */
    discardDefId?: number
    /**
     * 增量可选键（2026-09-29）：调和的**目标骰面**短名（cryo/…/dendro/omni）。
     * 骰面由引擎决定（`core/src/utils.ts` 的 `applyAutoSelectedDiceToAction`），
     * 本键是读数。旧条目无此键 ⇒ 渲染退化。
     */
    targetDiceType?: string
    /**
     * 增量可选键（L1-3/L1-5 K1b，2026-10-05）：命中规则声明了 `then.scoreWeights` 时，
     * 本动作在该加权分数函数下的**逐特征分解**（`score` = Σ `terms[].contribution`；
     * 载荷定义单一来源 = action-match.ts 的 `TieBreakBreakdown`）。用途 = 让 digest/reflect
     * 能回答"为什么选它 / 它值多少"（此前只有裸 `previewDamage`）。
     *
     * 未声明 `scoreWeights`（含全部旧产物与旧调用点）⇒ 不落键，`chosen` 形状逐字节兼容；
     * 渲染为行尾 ` [score …]` 段（见 cli/evidence-extract.ts 的 formatScoreBreakdown）。
     */
    scoreBreakdown?: TieBreakBreakdown
    /**
     * 动作身份（2026-11-18，搜索行为识别实验 t12）：`search-behavior-action/1` 采集面对象。
     *
     * 与旧字段的关系：旧字段（`skillDefId` / `cardDefId` / `targetDefIds` / `discardDefId` …）
     * 全部保留可读，本键**只增不减**。区别是旧字段只到定义 id 粒度且会丢非角色目标、去重
     * 目标、丢实例身份；本键保留引擎给出的原始目标实体 id（保序保重复）、主伤害目标、
     * 卡牌/角色实例、调和弃牌实例与目标骰面、完整费用、自动选骰、快速行动与无效化标记。
     *
     * 口径：定义 id / 实体种类 / 区域由恢复状态解析（`action-identity/resolve.ts`），
     * 最终 `actionKey` 由 `action-identity` 统一计算——本键不承载任何派生结论。
     *
     * 实验纪律：**新实验批次缺本键即视为采集失败**（旧产物仍可读，但只能进工程预试）。
     */
    actionIdentity?: import("../../evaluation/search-behavior/action-identity/types.js").CapturedActionIdentityV1
    /**
     * 增量可选键（L1-9 收尾批，2026-10-10）：该动作**实际支付的净骰数**——口径与执行期
     * `plan-player-io.ts` 的 `netDiceSpendOf` **同一函数**（非调和动作的 `usedDice.length`；
     * **调和记 0**——引擎先扣 1 枚再补 1 枚出战元素骰；`declareEnd` 无可选骰 ⇒ 0）。
     *
     * **落键面 = action 决策点的 `chosen`**（恒落，含 0——它是 `chosen` 的通用读数，不是
     * `budget` 专属：未声明 `budget` 段的计划同样落键）；opening 三节
     * （chooseActive / switchHands / rerollDice）与 `selectCard` **不落键**（这些决策不支付
     * 骰子，执行期也不会推进 `diceSpentThisTurn`）⇒ 它们的 `chosen` 形状逐字节不变。
     *
     * 用途 = **静态回放侧的回合计数重建**（plan-replay.ts 的 `counterSnapshotsOf` 按游戏内
     * 回合键累加本键 ⇒ `self.diceSpentThisTurn` 在回放里按**真值**求值，不再是 0 下界）。
     * 旧产物无此键 ⇒ 回放照旧读 0（下界），逐字节不变；`chosen` 为 null 的条目
     * （无 latestState 的兜底条目）同样读 0（方向 = 下界）。
     */
    diceSpent?: number
    /**
     * 增量可选键（L1-9 收尾批，2026-10-10）：**本拍求值前 `diceSpentThisTurn` 已被回合
     * 切换清零**（且清零时计数非 0——归零一个本就是 0 的计数器不携带信息，故不落键）
     * ⇒ 静态回放侧在此点把重建的累计值归零。
     *
     * **为什么必须有它**（实测结论，2026-10-10，`output/l1-9-replay-dicespent-20261010`）：
     * 执行期的复位键是引擎的 `${roundNumber}:${currentTurn}`，而**对手的行动窗口同样会
     * 翻动 currentTurn**（翻走再翻回）。当这一翻**没有落在本侧决策点上**（对手窗口内本侧
     * 无需决策）时，trace 里前后两点的 `round`/`turn` 逐字相同，但执行期已经清零 ⇒
     * 只按"前后两点键是否相同"归零的重建会把两个窗口的花费错误累加（方向 = **上界**，
     * 会制造 `when` 假阳性）。3 局 82 个 action 点对照执行期 `budget.spent` 真值：
     * 仅按键变化归零 ⇒ 51/82 = 62.2% 逐点相等、31 点全部偏大；带本键 ⇒ 82/82。
     *
     * 与 `diceSpent` 同址落键（同一 `recordChosenAction` 返回值）；旧产物无此键 ⇒
     * 回放退化为"回合键变化归零"（旧行为，下界/上界混向，见 plan-replay.ts 文件头）。
     */
    diceSpentReset?: true
  } | null
  /**
   * 决策时刻的 opp.threat.* 派生读数（threat.ts，上界/概率口径）。
   * 仅 method === "action" 的条目可能携带；求值失败或无数据时整个省略
   * （对旧 trace 纯增量，消费侧按可选处理）。用途：让反思证据（fullDigest）
   * 能把 blunder 点与"当时对手威胁读数"关联。
   */
  threat?: {
    maxDamage?: number
    lethal?: boolean
    lethalP?: number
    burstReady?: boolean
    burstP?: number
    maxDamageAfterSwitch?: number
    /**
     * 增量可选键（L1-8，2026-10-09）：多步威胁上界 `opp.threat.maxDamageWithinActions.<N>`
     * 的 N=2 / N=3 读数。N=1 与 `maxDamage` 逐位相等，故不重复落键。旧 trace 无此两键
     * ⇒ 消费侧按可选处理（形状逐字节兼容）。
     */
    maxDamageWithinActions2?: number
    maxDamageWithinActions3?: number
    /**
     * 增量可选键（L1-8，2026-10-09）：后验腿读数（threat.ts 的 `lethalPPost` /
     * `burstPPost`）。**只在对手牌表已注入（后验可得）时落键**——未注入时新字段逐位等于
     * 静态 `lethalP` / `burstP`，落键只会重复既有读数。旧 trace 无此两键 ⇒ 消费侧按可选处理。
     */
    lethalPPost?: number
    burstPPost?: number
  }
  /**
   * 决策时刻的 opp.estimate.* 派生读数（opp-estimate.ts，明牌表先验 + 揭示跟踪口径）。
   * 仅 method === "action" 的条目可能携带；未注入对手牌表或求值失败时整个省略
   * （对旧 trace 纯增量，消费侧按可选处理）。用途：让反思证据（fullDigest）
   * 能把决策点与「当时对手手牌估计读数」关联（与 threat 键同族）。
   */
  oppEstimate?: {
    remaining: Record<"event" | "equipment" | "support" | "food" | "resonance", number>
    response: Record<"heal" | "diceFix" | "swap" | "burst", number>
    revealed: number
    unseen: number
  }
  /** 执行期异常等非致命事件 */
  notes: string[]
  /**
   * 本次决策中被扫描到的"when 全真但 then 零命中"的规则键
   * （如 ["global:30","phase:burst:20"]）。与 matchedRule 互补：
   * perRuleHits=0 且 thenMiss 高 = 条件写对了但动作映射错（死规则）。
   *
   * 口径不变（2026-09-11 二分改造前的产物逐字节兼容）；二分结果另见
   * thenMissAvailability（本字段仍是全集、键序不变）。
   */
  thenMiss?: string[]
  /**
   * thenMiss 的 **availability 子集**（2026-09-11 实验修正，增量可选字段）：
   * 与 thenMiss 同键序、只挑出机械判定为 availability-miss 的条目——
   * 该决策点的合法候选里**根本不存在** then 所指的动作种类/卡/技能
   * （action_case 无同类候选 / playCard 候选无该 card_def_id /
   * useSkill 候选无该 skill_def_id 或 skill_type），即引擎自身的可用性过滤
   * 造成的良性落空，**不是**死规则信号。
   *
   * 分类 = 多重集差：constraint-miss = thenMiss 去掉本列表中的一个同键条目。
   * 旧产物（2026-09-11 之前）无此字段 → 消费侧按"全部未分类"处理（不得当作
   * constraint-miss）；新产物全部 constraint 时该字段省略（JSON 不携带）。
   */
  thenMissAvailability?: string[]
  /**
   * thenMiss 的 **preview-filtered 子集**（2026-09-13 实验修正，增量可选字段）：
   * 与 thenMiss 同键序、只挑出机械判定为 preview-filtered-miss 的条目——then 带
   * preview 类硬过滤（`kills: true` / `damage_min`），**去掉这两个条件后**同类候选
   * 里存在命中，即零命中的唯一原因是"那一刻的预览（斩杀/伤害）不满足"。属时点/
   * 表达力问题，与 availability 同为良性（**不是**死规则信号，不得据此收紧 when）。
   *
   * 分类 = 多重集差：constraint-miss = thenMiss 去掉一个同键 availability 条目与
   * 一个同键 preview-filtered 条目。旧产物无此字段 → 消费侧按 0；新产物该类为空时
   * 该字段省略（JSON 不携带）。判据见 action-match.ts classifyThenMissKind。
   */
  thenMissPreviewFiltered?: string[]
  /**
   * thenMiss 的 **disabled 子集**（P1-5，2026-09-20，增量可选字段）：
   * 与 thenMiss 同键序、只挑出机械判定为 disabled-miss 的条目——同 actionCase 的
   * **全量**候选存在但**全部** `ActionValidity.DISABLED`（= 本侧出战角色被控：冻结 /
   * 石化 / 水泡，`CharacterTag.DISABLE_SKILL` 使引擎为每个主动技能产出假候选，
   * core/src/game.ts:987-993）。属**良性**（引擎按控制位过滤，不是规则写错），
   * 细分出来只为让 reflect 读到"被控导致技能全废"这个可诊断时点信号。
   *
   * **口径（与 constraint 换算的关系，不得各自推导）**：disabled 是 availability 的
   * **嵌套子读数**——凡落本字段的键**同时**落 `thenMissAvailability`（见 action-match.ts
   * thenMissSubsetOf 的单一来源）。因此既有换算
   * `constraint-miss = perRuleThenMiss − perRuleThenMissAvailability − perRuleThenMissPreviewFiltered`
   * **逐字节不变**（disabled 已随 availability 被减掉）；消费侧单独读本字段时**不得**
   * 在 constraint 公式里再减一次。旧产物无此字段 ⇒    * 旧产物无此字段 ⇒ 按"未细分"处理（= 全部归 availability）。
   */
  thenMissDisabled?: string[]
  /**
   * thenMiss 的 **budget 归因子读数**（L1-FIX1，2026-10-10，增量可选字段）：
   * 与 thenMiss 同键序，只挑出"`when` 为真、且该 `then` 在**未过滤**的候选面上至少有一个
   * 匹配候选，但**全部**匹配候选都被执行期骰预算硬闸（`GamePlanV1.budget.perTurn[]`）滤除"
   * 的规则键。
   *
   * **动机（读数污染）**：既有三分的候选面是**已被预算闸滤过的池**（口径刻意不动，见
   * plan-player-io.ts 的选择循环注释）⇒ 预算饥饿会被洗成良性的 availability 落空，反思读到的
   * "thenMiss 质量健康"里混着"规则本身完全没问题、只是被顶层 `budget` 掐死"的那一部分。
   * 本字段把这一部分**单独归因**出来（实测 `output/l1-integration-battles-20261010` 的 budget
   * 臂：`global:33` 155 次 thenMiss 全 avail，其中约 129 次是预算饥饿伪装的）。
   *
   * **判据（机械；单一实现 = plan-player-io.ts 的选择循环）**：本决策点闸确实滤掉了候选
   * （`pool !== rawValidActions`）**且**该 then 在未过滤候选面上有匹配、在过滤后的候选面上
   * 无匹配（= 该规则正处在 thenMiss 分支）。
   *
   * **口径纪律（不得各自推导）**：本字段是**正交叠加归因**，**不是**三分的第四个子集——
   * `constraint-miss = thenMiss − availability − previewFiltered` 逐字面不变，任何换算
   * （chain-stats / mesh-stats / ablate-criteria / thenmiss-split）**不得**把本字段减进去。
   * 与 `thenMissDisabled` 的差别：disabled 是 availability 的**嵌套子集**（必然同时落
   * availability），而本字段既可能与良性分类重叠，也可能与 constraint 分类重叠（例如 `then`
   * 只按 target 谓词指名时，过滤后的池里仍有同类候选 ⇒ 同一 miss 同时被算作 constraint）
   * ⇒ 它只承担"预算饥饿"这一条因果的读数。
   *
   * 无 `budget` 段 / 无配额命中 / 无候选被滤 / 无此类落空 ⇒ **键省略**（旧产物形状逐字节不变）。
   */
  thenMissBudget?: string[]
  /**
   * F1 序列设施：本条目命中的规则**实际置位**的 flag 名单（形如 `game:foo` /
   * `turn:bar`；`game:` = DecisionRuleV1.sets 的对局作用域，`turn:` = setsTurn 的
   * 回合作用域）。仅该规则带 sets/setsTurn 时才落该字段（旧条目与无 flag 的新条目
   * 形状逐字节不变，JSON 不携带空数组）。fallback 条目不置任何 flag，故恒无此字段。
   * 消费侧（证据/反思）可据此把"某规则是铺垫步"与命中率关联。
   */
  flagsSet?: string[]
  /**
   * 增量可选键（P2-7「mutation 流折叠归因行」，2026-09-21）：**上一决策点之后、本决策点
   * 之前**引擎实际发生的 mutation（信息价值白名单 + 捕获时折叠；条目 schema 见 InfoFlowItem）。
   *
   * **归属口径（单一来源 = plan-player-io.ts 的滚动缓冲，不得各自推导）**：缓冲在
   * `PlanPlayerIO.notify` 里随每拍送达的 `notification.mutation` 累积，在本条目写入时
   * 被整体取走（PlanTraceCollector 的 infoFlow 供给器，**唯一装配点**）⇒ 语义 =
   * 「上一决策点（不含其自身动作）之后、本决策点之前，引擎实际发生的事」，归属**本条目**。
   * 因此**对手行动与回合末结算产生的 mutation 也会落进来**——这是特性（它们同样改变了
   * 局面，且此前对 LLM 完全不可见），不是 bug。开局初始化的事件落入**第一条**条目；
   * 最后一条条目之后的残余事件没有归属条目 ⇒ 丢弃（没有下一条可挂）。
   *
   * **捕获白名单**（其余 $case 一律忽略：damage / applyAura / resetDice / handleEvent / …）：
   * - `createEntity` 全部（含造牌入手）；
   * - `removeEntity` 且 reason ≠ UNSPECIFIED（disposed / played / tuning / overflow / 顶替…）；
   * - `moveEntity` 且 reason ∈ {draw, steal, swap, undraw, switch, equip, createSupport}
   *   （equip / createSupport = 装备 / 支援 / 天赋牌从手牌公开上场，同时是 L1-10 对手出牌计数的 move 通道）；
   * - `modifyEntityVar` 除 digest 状态行已逐点渲染的 `health` / `aura` / `alive` 外的全部变量
   *   （重复记录这三者会把真正缺归因的条目挤出 12 项护栏）。
   *
   * **折叠（捕获时做）**：连续同键（kind, who, defId, area, reason, toArea, toWho, varName, dir）
   * 合并为一条、`count` 记次数（缺省 1）；`var` 项记折叠段**首值 → 末值**（首值 = 段前已知值，
   * 未知则省略 ⇒ 渲染 `?`）。实体身份只有 `defId` + `area`，**不含名字**（渲染侧再解析）。
   * 每段至多 12 条真实项，超出部分聚成一条 `{ kind: "more" }` 溢出标记（渲染 `…+N`）。
   *
   * 旧 trace 无此键 ⇒ 消费侧按可选处理（渲染逐字节退化）；本段无白名单事件时**不落键**
   * （JSON 形状与旧产物一致）。纯增量：**不进 finalize 统计**、不进 planStateSignature。
   */
  infoFlow?: InfoFlowItem[]
  /**
   * L1-10（F6）**精确增量键**（任务 6）：上一决策点之后、本决策点之前，对手**新计入**
   * `opp.cardPlayedThisGame.<defId>` 的卡 defId 清单（逐副本）。
   *
   * 本键是执行期计数的**权威增量**（单一来源 = plan-player-io 的 mutation 捕获），与从
   * `infoFlow` 派生的 `revealedOppCardDefIdsOf` 的区别（也是本键存在的原因）：
   * - 已按**实体实例**去重：同一张牌从手牌 `moveEntity` 上场（equip / createSupport）计入
   *   之后，之后同实体被 `removeEntity`（target-of-support / 弃置 / support-overridden…）
   *   不再重复计入；没有本键、只看 infoFlow 的回放没有实体身份可比，会把同一张牌计两次；
   * - 不受 infoFlow 折叠 / 12 项护栏影响（折叠与护栏只作用于证据渲染面）；
   * - 为保持条目键面冻结，空数组**省略不落键**；由顶层 {@link PlanTraceFile.oppCardPlayedExact}
   *   区分"新 trace 精确通道已启用（缺键 = 本段无新计入）"与"旧 trace（回退 `infoFlow`）"。
   *
   * 旧 trace 无此键 ⇒ 消费侧按可选处理；纯增量：不进 finalize 统计、不进 planStateSignature。
   */
  oppCardPlayedDefIds?: number[]
  /**
   * 决策侧**可见**读数（2026-10-26 证据可读性批）：本人骰面短名 + 本人手牌 definitionId
   * + 对手可见计数（载荷与可见性口径见 {@link DecisionView}）。
   *
   * **为什么落 trace**：full 模式的 `stateSignature` 虽含本人骰面/手牌，但它是整份嵌套 JSON
   * （骰面是枚举整数、手牌是实体对象），人类与模型无法直接复核；lean 模式（只落 sigHash）
   * 更会在**决策后**没有可读副本——尤其 rerollDice / 起手 chooseActive 这类暂停点在
   * `game_state_log.json` 里查不到决策时刻的快照（见 sig-backfill.ts 头注的已知覆盖边界）。
   * 本键在**决策时刻**由执行期直接投影（数据源 = 那时送达的 `PbViewState`），不依赖 state log
   * 反查、不依赖后续 action 快照，故对新旧格式都给出同一口径的可复核证据。
   *
   * 旧 trace 无此键 ⇒ 消费侧可回落解码 `stateSignature`（decision-evidence.ts 的
   * `readDecisionView`，覆盖 action/mulligan 等 state log 可还原的点）；`stateSignature`
   * 都没有（lean 未回填）⇒ 无读数（不推测）。纯增量：不进 finalize 统计、不进 signature、
   * 不参与任何实时决策。
   */
  decisionView?: DecisionView
  /**
   * mulligan **实际执行**证据（2026-10-26 证据可读性批）：换出的牌 / 换入的牌 / 与计划
   * 请求的一致性（载荷与口径见 {@link MulliganEvidence}）。仅**起手** switchHands 条目落键。
   *
   * 旧 trace 无此键 ⇒ 消费侧可回落从**下一条**条目的 `infoFlow` 里取 reason=switch 的
   * move 项（decision-evidence.ts 的 `readMulliganEvidence`，口径与 INFO_FLOW_MOVE_REASONS
   * 同源）。纯增量：不进 finalize 统计、不进 signature。
   */
  mulligan?: MulliganEvidence
  /**
   * GamePlanV2 intent 层（2026-09-15 P1，设计 §4.4）：本决策点生效的意图视图。
   * **纯增量可选键**，spread-guard 同 flagsSet——计划无意图（V1 / `intents: []`）
   * 时整个键省略 ⇒ 旧 trace 形状逐字节不变。
   *
   * - `id`：本决策生效的意图（局部规则来源）；null = 全局链决策
   * - `transition`：上一动作引发的转移/判定（entry/edge/四个判定项）；null = 停留
   * - `from`：转移来源意图（entry 为 null）
   * - `actions`：决策时点的 `intentActionsSinceEntry`（per-entry 计数）
   * - `entryPriority`：仅 entry 时给出（溯源）
   *
   * **不进 `planStateSignature`**（签名是 PbViewState 的函数，与计划记忆无关）：
   * 意图状态必须由同一 trace + 同一决策序列在 replay 侧用同一状态机重新推导
   * （§4.5 要点 3，intent-machine.ts 的单一构造点）。
   */
  intent?: {
    id: string | null
    transition: IntentTransitionReasonV2 | null
    from: string | null
    actions: number
    entryPriority?: number
    /**
     * **V3 opt-in 的层归属**（`evolutionV3 === true` 才落键；缺省 ⇒ 旧 trace 形状逐字节不变）。
     *
     * 值 = 产出本意图视图的**层槽位键**（`PlanExprLayerKey`：`"general"` /
     * `single:<label>` / `""` = 旧单树）。为什么必须有它：一个 portfolio 对局里
     * **每层各有一个意图槽位**（`intentSlots` 按 `layerDefs[].slotKey` 分开存），
     * 而旧 trace 的 `intent` 键**不带层**⇒ 事后无法判断这条转移属于 general 还是
     * single。V3 的 `joinV3Slices` 因此只能把「该局最后一条意图」贴到**每一层**的
     * 读数上——那是错的（层间串扰），等价于把每局所有转移分配给每一层。
     *
     * 带上本键后，消费侧可以按 `(gameDir, planSide, layer)` 精确 join：
     * 只有 `intent.layer === 该行 layer` 的条目才配到该层；没有层标记的旧条目
     * 一律 `unknown`，**不**跨层借用、也不退化成"全部层共用"。
     */
    layer?: PlanExprLayerKey
  }
  /**
   * GamePlanV2 判定触发记录（§4.4）：同一决策点至多一条；仅 A) 判定退出时落该键。
   * `verdict` 取词与 mesh-stats 的 `IntentVerdictV2` 字面集**逐字一致**
   * （success/fail/interrupt/max_actions_reached），否则聚合侧静默不计。
   */
  intentVerdict?: { id: string; verdict: IntentVerdictV2 }
  /**
   * 执行策略增量记录（缺省模式省略，旧 trace 逐字节不变）。
   */
  intentPolicy?: IntentPolicyTrace
  /**
   * 方案 B P1（§5.1）：本决策点的**脚本事件**（增量可选键，达到条件才落键）。
   * 与 `intent?{}` / `intentVerdict?{}` 同族：纯增量、**不进计数字段集合**（§5.2 的
   * 显式声明：`decisionCounts` / `coverage` / `perMethod` / `perRule*` 的定义与公式
   * 逐字面不变）、**不进 `planStateSignature`**（§5.4；签名是 `PbViewState` 的函数，
   * 与计划记忆无关——脚本状态必须由同一 trace + 同一决策序列在 replay 侧用同一状态机
   * 重新推导，先例 = `intent?{}`，`trace.ts:293-295`）。
   *
   * 落键条件（执行期装配点 = plan-player-io 的 `scriptTraceKeyAt`）：
   * - 命中脚本步的条目（`matchedRule.scope === "script"`）：`advance`（本步被消费且游标
   *   未越过末步）或 `exhausted`（末步被消费 ⇒ 游标越过末步，恰好一次）；
   * - 脚本步 `then` 零命中的条目：`step_miss`（**照常**进 `thenMiss` 三分类，§5.3）；
   * - D 步 `checkpoint` 不全真：`checkpoint_fail`（**不**记 thenMiss）、已作废：`abort`；
   * - 无脚本事件（含全部无脚本计划）⇒ **键省略**（旧 trace 形状逐字节不变）。
   *
   * 一个决策点至多一个事件（P1：D 步两分支互斥、主循环对每层至多推进一次；
   * "末步被消费"同时满足 advance 与 exhausted 时取 `exhausted`——它携带更少冗余信息，
   * 因为被消费的步序已在 `matchedRule.scriptStep` 上）。
   *
   * P2 起 `policy` 会取 `next-step` / `skip-step` / `fallback-to-rules`（P1 执行期只落
   * `abort`：`abort`/`step_miss` 的 `next-step`/`advance`/`exhausted` 无 policy）。
   */
  /**
   * 路线 A（门控搜索）P0（2026-09-30，设计文档 `docs/plans/2026-09-30-route-a-gated-search.md`）：
   * 本决策点**执行期精确 ISMCTS 接管**的读数（增量可选键；`searchGate` 关闭 / 未触发 /
   * 搜索不可用时**键省略** ⇒ 无搜索的 trace 逐字节不变）。
   *
   * - `gate`：命中的触发开关名（`lethal_line` / `under_threat` / `end_decision` / `tree_fallback`）；
   * - `visits`：搜索根候选的访问分布（均值，下标 = 该点 **VALID 候选序**，与 trace 的 chosen 口径同序）；
   * - `topQ`：访问量最高的根候选的均值叶值（HP-ratio 口径，见 mcts/heuristic-leaf.ts）；
   * - `chosenBySearch`：本条目的动作由搜索选定（**恒 true**；键省略 = 搜索没接管）；
   * - `agreedWithTree`：搜索的选择与树的原生选择是否一致（false = 搜索改写了树的决定，是
   *   最值得读的一类点）；
   * - `dets` / `elapsedMs`：实际跑的确定化数 / 墙钟耗时（时间预算触顶时 dets < 配置值）。
   *
   * **纯增量**：不进 `planStateSignature`（签名是 `PbViewState` 的函数，搜索记忆不在其中）、
   * **不新增任何计数字段**（`decisionCounts` / `coverage` / `perMethod` / `perRule*` 的定义与
   * 公式逐字不变；读数从本键逐条聚合）。
   */
  search?: {
    gate: string[]
    visits: number[]
    topQ: number
    chosenBySearch: true
    agreedWithTree: boolean
    dets: number
    elapsedMs: number
  }
  /**
   * 剩余回合资源规划器（spend-planner）P2（2026-10-03，设计文档
   * `docs/plans/2026-10-03-spend-planner.md` §6）：本决策点**执行期确定性规划器接管**的
   * 读数（增量可选键；`spendGate` 关闭 / 未触发 / 规划器弃权时**键省略** ⇒
   * 无规划器的 trace 逐字节不变）。
   *
   * - `gate`：命中的触发开关名（`zero_value_choice` / `unreachable_high_value` /
   *   `tuning_unjustified` / `tree_fallback` / `dominance`；按 `triggers` 固定键序输出）；
   * - `treeCase`：树/兜底**原生**选中候选的 `actionCase`（如 `"declareEnd"` / `"elementalTuning"`）；
   * - `reason`：规划器的裁决（`payable_positive_value` / `tuning_unlocks_target` /
   *   `end_justified` / `end_unjustified` / `abstain_no_objective`）；
   * - `bestPayableValue`：`V*`（有效伤害口径）；接管点上恒 > 0（P5 判据 2 = 机械可验）；
   * - `targetIndex`：规划器认定的最优目标（接管时 = `chosen` 的 RPC 下标；无则 null）；
   * - `tuningsNeeded` / `handCost`：为解锁目标愿意付出的调和次数 / 手牌数（P1 主臂恒 0）；
   * - `chosenBySpend`：本条目的动作由规划器选定（**恒 true**；键省略 = 规划器没接管）；
   * - `agreedWithTree`：规划器的选择与树/兜底**原生**选择是否一致（false = 规划器改写了
   *   树的决定；比较基准永远是原生选择，不是改写后的动作——与 `search` 同纪律）；
   * - `payableCount` / `slateCount`：本拍可付候选数 / VALID slate 规模（诊断读数）。
   *
   * **纯增量**：不进 `planStateSignature`（签名是 `PbViewState` 的函数，规划器无记忆）、
   * **不新增任何计数字段**（`decisionCounts` / `coverage` / `perMethod` / `perRule*` /
   * `fallbackRate` / `declareEndShare` 的定义与公式逐字不变；读数从本键逐条聚合）。
   * **树的归因不变**：接管时 `matchedRule`（或 `fallbackUsed` + `fallbackPolicy`）仍写树的
   * 结果，只有 `chosen` 与返回给引擎的下标变成规划器的选择。
   */
  spend?: {
    gate: string[]
    treeCase: string
    reason: SpendReason
    bestPayableValue: number
    targetIndex: number | null
    tuningsNeeded: number
    handCost: number
    chosenBySpend: true
    agreedWithTree: boolean
    payableCount: number
    slateCount: number
  }
  /**
   * L1-9（2026-10-09）：本决策点的**骰预算**读数（`GamePlanV1.budget.perTurn[]` 的执行期
   * 硬闸）。**增量可选键**——未声明 `budget` 段 / 该拍没有配额命中 ⇒ **键省略**（旧产物
   * 与无预算计划的 trace 形状逐字节不变）。
   *
   * 语义（执行期唯一实现在 plan-player-io.ts 的 `diceBudgetGateOf`）：命中的配额
   * （首条 `when` 全真者）在本回合该侧**已花骰数**达到上限时，把**净支出 > 0** 的候选
   * 硬滤除（`declareEnd` / 调和不受闸）。
   *
   * - `spent`：本回合己方已花骰数（骰池净支出；**不含本拍**即将执行的动作）；
   * - `max`：命中配额的上限（`budget.perTurn[].diceMax`）；
   * - `entry`：命中条目在"层主序拼接表"（Single 层在前 + General 层）里的下标；
   * - `hit`：硬闸是否打满（true ⇒ 耗骰候选已被滤除）；
   * - `filtered`：被滤除的候选数（`hit: true` 时恒落键；0 = 打满但无可滤候选）。
   *
   * **验收读面**："配额违规" = 条目的 `chosen` 净支出 > 0 且同条目 `budget.hit === true`
   * （闸生效后**不应**再选出耗骰动作；`self.diceSpentThisTurn` 逐条累加即可复算）。
   * 纯增量：不进 `planStateSignature`，不改任何既有计数/覆盖率定义。
   */
  budget?: {
    spent: number
    max: number
    entry: number
    hit: boolean
    filtered?: number
  }
  script?: {
    intent: string
    /** 事件对应的步序（= `script.steps` 下标；`exhausted` / `restart` = `steps.length`） */
    step: number
    event: ScriptEventV2
    /** 仅策略类事件落键（`checkpoint_fail` / `step_miss` 的实际生效策略） */
    policy?: ScriptPolicyV2
    /**
     * P2 增量可选键：该步的 `script.steps[step].id`（**写了才落**，省略 id 的步无该键；
     * `exhausted` / `restart` 的步序越界 ⇒ 也不落）。用途 = 人读/归因时认步。
     */
    id?: string
    /**
     * P2 增量可选键：本决策点该层的**完整事件序列**，**仅当 ≥2 项时落键**
     * （连续 `skip-step` 的 checkpoint_fail 后接终局事件；单事件路径——P1 的全部情形与
     * P2 的普通路径——不落该键 ⇒ 旧条目形状逐字节不变）。上三键 = `events` 的**末项**。
     *
     * 为什么需要它：一个决策点可能同时产生"若干被跳过的步"与"一个终局事件"，
     * 而条目级键是**单数**（§5.1）⇒ 只落末项会把 skip-step 的 checkpoint_fail 读数
     * 整批丢掉（mesh-stats 的 `scripts:` 子节要求逐事件计数）。故这里给出序列，
     * 单数三键仍是"终局事件"的便捷读法。
     */
    events?: Array<{ step: number; event: ScriptEventV2; policy?: ScriptPolicyV2 }>
    /**
     * **V3 opt-in 的层归属**（`evolutionV3 === true` 才落键；缺省 ⇒ 旧 trace 形状逐字节不变）。
     *
     * 口径与 `intent.layer` **逐字同源**：值 = 产出本脚本事件的层槽位键
     * （`PlanExprLayerKey`）。同一决策点上，general 层与 single 层可以各自推进自己的
     * 脚本游标（`intentSlots` 按 `slotKey` 分开存）⇒ 不带层的 `script` 键事后无法
     * 归属到层，V3 的层 join 也就无从做对。
     *
     * 落键纪律：与 `intent.layer` 同时落（同一 `evolutionV3` 开关）；`script.events`
     * 的逐项事件**不**重复带层——它们与单数三键同属本层，层的单一来源是本键。
     */
    layer?: PlanExprLayerKey
  }
}

/** 方向一（`thenFallbacks`）单个选项的失败原因（封闭集）。 */
export type ThenChainFailureKindV1 =
  | "veto"
  | "budget"
  | "availability"
  | "preview-filtered"
  | "disabled"
  | "constraint"

export interface ThenChainOptionFailureV1 {
  optionIndex: number
  kind: ThenChainFailureKindV1
}

/** 命中带 `thenFallbacks` 的规则时的选项选择读数。 */
export interface ThenChainTraceV1 {
  optionIndex: number
  totalOptions: number
  optionFailures: ThenChainOptionFailureV1[]
}

/** 带 `thenFallbacks` 的规则整链失败时的归因读数。 */
export interface ThenChainMissV1 {
  ruleKey: string
  totalOptions: number
  optionFailures: ThenChainOptionFailureV1[]
}

export interface PlanDecisionMethodCounts {
  total: number
  ruleMatched: number
  fallback: number
}

export interface PlanTraceSummary {
  result: "win" | "loss" | "draw" | "unfinished"
  rounds: number
  /**
   * 决策点计数（P1-4 读数修复，2026-09-20）：
   * - `total`：全部条目（含 opening 级 chooseActive/switchHands/rerollDice 与 selectCard）。
   *   **口径与旧产物一致**（旧键形状不变）。
   * - `ruleMatched`：命中规则的条目数（口径不变）。
   * - `fallback`：`fallbackUsed` 的条目数，**已剔除 selectCard 引擎代选点**
   *   （`isEngineDelegatedPick`）。这类点按构造必然 fallback（引擎恒选首候选），
   *   计入 fallback 会把"计划规则覆盖缺口"与"引擎代选"混为一谈，结构性抬高兜底率。
   *   恒等式（对同一批条目）：**旧口径 fallback = 新 fallback + selectCard**。
   * - `selectCard`（**增量可选键**，仅 > 0 时落键）：被剔除的引擎代选点数。
   *   旧产物无此键 ⇒ 消费侧按 0 处理 = 旧口径（不做推断）。
   * - `noDecisionSpace`（**增量可选键**，2026-10-26 双口径批，仅 > 0 时落键）：**无选择空间点**
   *   数（判据见 {@link isNoDecisionSpace}：首阶段只有 `candidateCount <= 1` 的 chooseActive）。
   *   这类点按构造没有可选对象（只换人 / 无规则可评估），仍进 `total`，但既不算 ruleMatched
   *   也不算 fallback ⇒ 留在覆盖率分母里会把"强制换人"读成"覆盖缺口"。本键只供解释
   *   `choiceCoverage` 的分母，**不改** `coverage` / `fallback` / `perMethod` / `perRule*` 口径。
   *   旧产物无此键 ⇒ 按 0 处理（= 未识别，与旧口径一致）。
   */
  decisionCounts: { total: number; ruleMatched: number; fallback: number; selectCard?: number; noDecisionSpace?: number }
  /**
   * **历史口径**覆盖率 = `ruleMatched / (total − selectCard)`（P1-4）：分母剔除引擎代选点
   * （selectCard 点上计划规则无从参与，留在分母里会结构性压低覆盖率）。键名/形状不变，
   * 供与既有产物逐字面比较。
   *
   * **不再是首选读数**（2026-10-26 双口径批）：分母仍含"无选择空间点"（如
   * `candidateCount <= 1` 的 chooseActive）⇒ 与 `choiceCoverage` 并读，两者差值 =
   * 无选择空间点造成的低估。分母为 0（全 selectCard 局）时取 0（与旧产物 `total === 0`
   * 的取 0 约定同形）。
   */
  coverage: number
  /**
   * 全决策点口径覆盖率 = `ruleMatched / total`（2026-10-26 双口径批起**恒落键**）。
   * 旧产物仅在 `selectCard > 0` 时落键 ⇒ 旧产物缺键时该值 == `coverage`（因为此时
   * coverage 的分母也等于 total），消费侧按此回落，不做推断。
   */
  coverageAllDecisions?: number
  /**
   * **首选**口径覆盖率 = `ruleMatched / evaluableChoiceDecisions`（2026-10-26 双口径批）。
   * 分母 `evaluableChoiceDecisions = total − selectCard − noDecisionSpace`
   * （两个扣减项见 `decisionCounts`；旧产物缺 `noDecisionSpace` ⇒ 按 0）。
   *
   * 分母为 0 时落 **null**（不是 0：没有可评估选择点时"覆盖率"无定义，写 0 会被读成
   * "规则全没命中"）。旧产物无此键 ⇒ 消费侧按 null 处理（不推断）；可用
   * `decisionCounts` 逐项复算分母，故 null 仍可解释。
   *
   * 与旧指标的恒等关系（同一批条目）：`coverage ≥ choiceCoverage`——差值只来自无选择空间点；
   * 当 `noDecisionSpace = 0` 时两者相等。
   */
  choiceCoverage?: number | null
  /**
   * `ruleMatched / total`；方法级细分见 perMethod。
   * **perMethod 是逐方法原始计数**（按条目机械归属，selectCard 桶内 fallback 照数不误），
   * 与顶层 `fallback`（已剔除 selectCard）口径不同 ⇒ 不得用 perMethod 求和反推顶层数字；
   * 顶层口径的换算：`sum(perMethod[*].fallback) = decisionCounts.fallback + decisionCounts.selectCard`。
   */
  perMethod: Record<string, PlanDecisionMethodCounts>
  /** action-only 原始计数与兜底率；与 perMethod.action 同口径，不混入非 action 决策 */
  actionDecisionCounts?: PlanDecisionMethodCounts
  actionFallbackRate?: number
  /** 非 action 各方法的原始计数；selectCard 保留引擎代选原始值，供单独解释 */
  nonActionDecisionCounts?: Record<string, PlanDecisionMethodCounts>
  /** "global:3" / "phase:burst:1" → 命中次数 */
  perRuleHits: Record<string, number>
  /** "global:3" → when 全真但 then 零命中的次数（死规则探针） */
  perRuleThenMiss: Record<string, number>
  /**
   * perRuleThenMiss 的 availability 子集（2026-09-11 实验修正）：同一规则键 →
   * 机械判定为 availability-miss 的次数（见 PlanTraceEntry.thenMissAvailability）。
   * 并列计数、口径不改：perRuleThenMiss 仍是全集；constraint-miss 计数 =
   * perRuleThenMiss − perRuleThenMissAvailability（逐键，逐键不小于 0）。
   * 旧产物缺该字段 → 消费侧按 0 处理（= 全部归 constraint 的旧口径，不做推断）。
   */
  perRuleThenMissAvailability: Record<string, number>
  /**
   * perRuleThenMiss 的 **preview-filtered 子集**（2026-09-13 实验修正）：同一规则键 →
   * 机械判定为 preview-filtered-miss 的次数（见 PlanTraceEntry.thenMissPreviewFiltered）。
   * 并列计数、口径不改：perRuleThenMiss 仍是全集；constraint-miss 计数 =
   * perRuleThenMiss − perRuleThenMissAvailability − perRuleThenMissPreviewFiltered
   * （逐键，逐键不小于 0）。旧产物缺该字段 → 消费侧按 0 处理（= 全部归 constraint
   * 的旧口径，不做推断）。
   */
  perRuleThenMissPreviewFiltered: Record<string, number>
  /**
   * perRuleThenMiss 的 **disabled 子集**（P1-5，2026-09-20）：同一规则键 → 机械判定为
   * disabled-miss 的次数（见 PlanTraceEntry.thenMissDisabled）。
   *
   * **落键纪律与 availability / preview-filtered 对齐**：`PlanTraceCollector.finalize`
   * **恒落本键**（该类为空时落 `{}`，与两个既有子集同形）。类型上标为可选只是为了让
   * 既有 summary 字面量构造点（测试/旁路）不必逐个补键；消费侧一律 `?? {}` 读取。
   *
   * **嵌套口径（不得各自推导）**：disabled ⊂ availability（`thenMissSubsetOf` 单一来源，
   * 见 action-match.ts）⇒ 既有换算
   * `constraint-miss = perRuleThenMiss − perRuleThenMissAvailability − perRuleThenMissPreviewFiltered`
   * **逐字节不变**；本键**只作细分展示**（"本侧出战角色被控 ⇒ 主动技能全废"的可诊断时点），
   * 消费侧**不得**在 constraint 减除式里再减一次（双重扣减是错误）。
   * 旧产物缺该字段 → 消费侧按 0 处理（= 未细分，全部归 availability）。
   */
  perRuleThenMissDisabled?: Record<string, number>
  /**
   * perRuleThenMiss 的 **budget 归因子集**（L1-FIX1，2026-10-10）：同一规则键 → 机械判定为
   * budget-filtered-miss 的次数（见 PlanTraceEntry.thenMissBudget）。
   *
   * **叠加归因、不参与减除式**：`constraint-miss = perRuleThenMiss −
   * perRuleThenMissAvailability − perRuleThenMissPreviewFiltered` **逐字面不变**，消费侧
   * **不得**把本键当作可减除的第四个子集（与 disabled 的"嵌套子集"语义刻意不同，见
   * PlanTraceEntry.thenMissBudget 的注记）。
   *
   * **落键纪律（与 disabled 刻意不同）**：`PlanTraceCollector.finalize` 只在**非空**时落键
   * ——budget 读数是"有闸才有"的存在性读数，落 `{}` 会让无 `budget` 段的臂凭空多一个键
   * （= 与旧产物字节不一致，跨代可比性断点）。旧产物 / 无 budget 段 ⇒ 整键缺省。
   */
  perRuleThenMissBudget?: Record<string, number>
  /**
   * B7-a：环境随机段（`plan.chance`）的逐局执行计数（**增量可选键**：本局没有任何带
   * `chance` 读数的条目 ⇒ 整键省略，旧产物形状逐字节不变）。
   *
   * 取数 = 逐条目的 `PlanTraceEntry.chance`（落盘的那份读数，不是内存里的执行状态）。
   * 消费纪律：这些是**执行读数**——不是胜率也不是 EV 的替代；`unavailable` 占多数应读成
   * "随机段没接管"，不得把"没有 applied"读成"随机段没有价值"。
   */
  chanceDecisions?: PlanTraceChanceSummary
}

/**
 * B7-a：环境随机段的逐局执行计数（`PlanTraceSummary.chanceDecisions` 的载荷）。
 *
 * 判据（全部机械，取自 trace）：
 * - `applied` / `unavailable` 按 `chance.fallbackReason === null` 二分（`applied` 恒不带
 *   回退原因；`unresolved-branch` 记在 `unavailable` 侧）；
 * - `actualBranchResolved` / `actualBranchUnresolved` 按 `chance.actualBranchId` 判：末条
 *   决策点没有下一次决策点可回填 ⇒ 两个计数都不增（"未回填"与"未命中"是两件事）；
 * - 三个映射都按键排序后落盘（确定性：同一 trace 字节序恒定，不受执行顺序影响）。
 */
export interface PlanTraceChanceSummary {
  /** 带 `chance` 读数的条目数 */
  total: number
  /** `fallbackReason === null`：模型精确可用且 EV 全部可求值（**唯一会改变选点**的一态） */
  applied: number
  /** `fallbackReason !== null`：拒收或未命中分支（一律保持计划原有的非随机选点） */
  unavailable: number
  /** `actualBranchId !== null`：实际结果命中声明分支 */
  actualBranchResolved: number
  /** `actualBranchId === null` 且 `fallbackReason === "unresolved-branch"`：结果未覆盖分支 */
  actualBranchUnresolved: number
  /** 事件种类 → 次数（`diceRoll` / `draw` / `roundFirstMover`） */
  byEventKind: Record<string, number>
  /** 概率模型标识 → 次数 */
  byModel: Record<string, number>
  /** 回退原因 → 次数（`applied` 不计） */
  byFallbackReason: Record<string, number>
}

/** 计数映射的确定性落盘（键升序；空映射也原样返回 `{}`） */
function sortedCounts(counts: ReadonlyMap<string, number>): Record<string, number> {
  const entries = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return Object.fromEntries(entries) as Record<string, number>
}

/**
 * 逐局/逐批的种子池标签（增量可选键；旧产物无该键 = 未记录）。
 * 只描述 raw seed 来自哪个池与池冻结口径，不改变对局内容。
 */
export interface PlanTraceSeedPoolTag {
  poolId: string
  pool: "evidence" | "rating" | "heldout"
  deriveVersion: number
  frozenAt: string
}

export interface PlanTraceFile {
  version: "PlanTraceV1"
  planId: string
  parentPlanId: string | null
  seed: number | null
  /**
   * 种子池标签（可选；给出 seeds 的批/证据组会写；旧 trace 不落键）。
   * 见 `seed-pools/1`：pool / deriveVersion / frozenAt。
   */
  seedPool?: PlanTraceSeedPoolTag
  /**
   * 种子派生契约版本（`RANDOM_SEED_DERIVE_VERSION`）与本局完整派生清单。
   * 新产物恒携带；旧 trace 无该键 ⇒ 读侧按"未记录"处理。派生清单是
   * `{ dice, shuffle: [p0,p1], search, policy: [p0,p1] }`，据此可核对本局
   * 实际使用的骰流、两副牌序、搜索与策略随机源。
   */
  deriveVersion?: number
  derivedSeeds?: GameSeedDerivation
  deckCodes: [string, string] | null
  side: 0 | 1
  opponentPolicy: string
  /** 两层组合模式的本 run 路由形态（batch-runner 注入）；缺省 = 旧单树 */
  routing?: "general-only" | `single:${string}`
  /** 组合模式的 portfolio 内容哈希（computePortfolioId） */
  portfolioId?: string
  /** portfolio 路由后实际参与执行的层与树；planId 仍保留 General/旧单树身份 */
  executedLayer?: "general" | "single"
  executedPlanId?: string
  /** 对局实际使用的数据版本（batch-runner 注入，与 state log gv 一致；对旧 trace 纯增量） */
  gameVersion?: Version
  /** lean 签名模式标记：省略 = full / 旧格式（内嵌整份签名） */
  traceSignatures?: "lean"
  /** lean 模式的指针算法（与 SIG_HASH_ALGO 一致；仅在 traceSignatures="lean" 时携带） */
  sigHashAlgo?: typeof SIG_HASH_ALGO
  /**
   * L1-10（F6）精确增量通道启用标记：仅在构造了 `takeOppCardPlayedDefIds` 供给器时为 `true`。
   * 条目上的空 `oppCardPlayedDefIds` 会省略不落键（保持条目键面冻结）；回放据此区分
   * "新 trace（缺键 = 本段无新计入，不回退 `infoFlow`）"与"旧 trace（回退 `infoFlow`）"。
   */
  oppCardPlayedExact?: true
  entries: PlanTraceEntry[]
  summary: PlanTraceSummary
  /**
   * 混合策略批次的**逐局归因块**（B7-b 收尾，2026-11-09；增量可选键）。
   *
   * 只有 `plan:mixed-batch` 跑出的对局才落该键；普通 `plan:batch` 产物不落 ⇒ 旧 trace 逐字节不变。
   * 由 CLI 在批跑结束后就地补写（不改 batch-runner 的写入路径），因此**静态 replay 不需要展开
   * 未观察臂**：这里只记录本局**实际**用了哪条臂，不是一份可回放的混合策略状态。
   *
   * 归因纪律：`armPlanId` 是本局真正执行的计划 id（`planId` 字段仍是被测计划的身份），
   * `attributionKey` = `<mixedStrategyId>#<gameIndex>#<rawSeed>` 是跨产物可对齐的稳定键。
   */
  mixedStrategy?: PlanTraceMixedAttribution
}

/** 混合策略批次的逐局归因块（见 {@link PlanTraceFile.mixedStrategy}） */
export interface PlanTraceMixedAttribution {
  mixedStrategyId: string
  strategyVersion: number
  strategyLabel: string
  /** 该臂在混合策略里的下标（规范臂序 = planId 升序） */
  armIndex: number
  /** 本局实际执行的臂计划 id */
  armPlanId: string
  /** 本局在批次内的序号（0 起，与 summary 的 perGame 同源） */
  gameIndex: number
  /** 本局的 raw seed（与顶层 seed 同值；显式带出便于只读该块完成归因） */
  rawSeed: number
  /** 本局被测计划实际执舵侧 */
  planSide: 0 | 1
  /** `<mixedStrategyId>#<gameIndex>#<rawSeed>` */
  attributionKey: string
}

export interface PlanTraceMeta {
  planId: string
  parentPlanId: string | null
  side: 0 | 1
  opponentPolicy: string
  seed?: number | null
  /** 种子派生契约版本与本局派生清单（batch-runner 注入；见 PlanTraceFile 同名字段） */
  deriveVersion?: number
  derivedSeeds?: GameSeedDerivation
  /** 种子池标签（batch-runner 注入；旧路径不传 ⇒ trace 不落键） */
  seedPool?: PlanTraceSeedPoolTag
  deckCodes?: [string, string] | null
  /** 两层组合模式的本 run 路由形态；缺省 = 旧单树（trace 文件不写该字段） */
  routing?: "general-only" | `single:${string}`
  portfolioId?: string
  executedLayer?: "general" | "single"
  executedPlanId?: string
  gameVersion?: Version
  /** "lean" = 条目不内嵌整份签名（sigHash 指针）；缺省 = full（逐字节不变） */
  traceSignatures?: "full" | "lean"
}

/**
 * P1-4（2026-09-20）判据单一来源：该条目是否为**引擎代选点**（selectCard 的
 * `first_candidate` 兜底）。这类决策点没有计划规则参与的余地——plan-player-io.ts 的
 * `chooseCard` 对所有 selectCard RPC 恒选第一候选——因此：
 * - 统计侧（trace finalize / batch-runner 聚合）不计入 fallback、不进 coverage 分母；
 * - 证据侧（fullDigest / modules）渲染为一行"引擎代选"说明而非规则缺口。
 * **例外**：`exception_default` 等其它 policy 的 selectCard 条目**不算**代选点
 * （执行期异常是真实失败信号，照旧计入 fallback / 照旧不进 LLM 可见面）。
 */
export function isEngineDelegatedPick(
  e: Pick<PlanTraceEntry, "method" | "fallbackPolicy">,
): boolean {
  return e.method === "selectCard" && e.fallbackPolicy === "first_candidate"
}

/**
 * defId 多重集相等（逐副本、顺序无关）：mulligan 的"请求换出 vs 实际换出"判据
 * （唯一实现 = 本文件；执行期 plan-player-io 与解码侧 decision-evidence 共用，防两处漂移）。
 * 不用 Set：同一张牌带两个副本时 `[311502,311502]` 与 `[311502]` 必须判不同。
 */
export function sameDefIdMultiset(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  const sa = [...a].sort((x, y) => x - y)
  const sb = [...b].sort((x, y) => x - y)
  return sa.every((v, i) => v === sb[i])
}

/**
 * 双口径批（2026-10-26）判据单一来源：该条目是否为**无选择空间点**
 * （`unnecessary-decision` 点：构造上不存在可选对象，规则无从参与）。
 *
 * **首阶段范围（刻意收窄，不得推广）**：只有 `candidateCount <= 1` 的 `chooseActive`。
 * 依据 = plan-player-io.ts 的 chooseActiveCharacter：候选数 > 1 才进规则链，
 * `<= 1` 时直接取首候选并落 `fallbackUsed: false` + 无 `fallbackPolicy`（不是兜底，也不是规则命中）。
 *
 * **刻意不含**：
 * - `switchHands` / `rerollDice`：它们的 `candidateCount` 是**手牌张数 / 骰子枚数**，
 *   不是"可选对象个数"——换牌/换骰的选择空间由 removed 子集决定，候选数 1 不代表无空间；
 * - `action`：候选数 1 也可能是真实决策（费用/目标自动选定面另算），本批不定义、不推广。
 *
 * **异常档不入本判据**（`fallbackUsed` 为 true 的条目一律不算）：`exception_default` 是真实
 * 失败信号，把它洗成"无选择空间"会掩盖执行缺陷。
 */
export function isNoDecisionSpace(
  e: Pick<PlanTraceEntry, "method" | "candidateCount" | "fallbackUsed">,
): boolean {
  return e.method === "chooseActive" && e.candidateCount <= 1 && !e.fallbackUsed
}

export class PlanTraceCollector {
  private seq = 0
  private readonly entries: PlanTraceEntry[] = []

  constructor(
    private readonly meta: PlanTraceMeta,
    /**
     * infoFlow 供给器（P2-7，可选）：每次 `add` 写入前调用一次，返回**非空**数组时以
     * 增量可选键 `infoFlow` 落盘，返回 undefined / 空数组时键省略（旧产物形状逐字节不变）。
     *
     * 单一装配点 = 本方法：任何条目（含 `exceptionEntry` 一类直连 `collector.add` 的兜底
     * 条目）都拿到同一决策区间的归因，调用侧无需逐处接线，PlanPlayerIO 的 chooseMulligan /
     * chooseCard 等路径也不必改动。不传 = 旧行为（无 infoFlow 键）。
     */
    private readonly takeInfoFlow?: () => InfoFlowItem[] | undefined,
    /**
     * L1-10 对手出牌计数（精确增量）供给器（任务 6，可选）：每次 `add` 写入前调用一次，
     * 返回**非空**数组时以增量可选键 `oppCardPlayedDefIds` 落盘；空数组或 undefined 时省略
     * 条目键（保持条目键面冻结），由 `finalize()` 写入顶层 `oppCardPlayedExact: true` 区分
     * 新旧 trace。执行期 = PlanPlayerIO 的去重后计数增量缓冲（唯一装配点）。
     */
    private readonly takeOppCardPlayedDefIds?: () => number[] | undefined,
  ) {}

  /**
   * 写入一条条目并返回**已入库的对象引用**（2026-10-26 证据可读性批）。
   *
   * 返回值用途：mulligan 的换牌 mutation 发生在决策**之后**——执行期（plan-player-io）在
   * 下一条条目写入前把实际换出/换入回写到上一 switchHands 条目上（`PlanTraceEntry.mulligan`）。
   * 返回引用让回写落在真正入库的对象上（`add` 会重建对象，改入参副本是无效的）。
   * 既有调用点忽略返回值 ⇒ 行为逐字节不变（纯增量）。
   */
  add(entry: Omit<PlanTraceEntry, "seq" | "stateLogIndex" | "notes" | "thenMiss" | "thenMissAvailability" | "thenMissPreviewFiltered" | "thenMissDisabled" | "thenMissBudget" | "thenChain" | "thenChainMisses" | "flagsSet" | "infoFlow" | "oppCardPlayedDefIds" | "intent" | "intentVerdict" | "intentPolicy" | "script" | "search" | "spend" | "candPredicateReads"> & { notes?: string[]; thenMiss?: string[]; thenMissAvailability?: string[]; thenMissPreviewFiltered?: string[]; thenMissDisabled?: string[]; thenMissBudget?: string[]; thenChain?: PlanTraceEntry["thenChain"]; thenChainMisses?: PlanTraceEntry["thenChainMisses"]; flagsSet?: string[]; infoFlow?: InfoFlowItem[]; oppCardPlayedDefIds?: number[]; intent?: PlanTraceEntry["intent"]; intentVerdict?: PlanTraceEntry["intentVerdict"]; intentPolicy?: PlanTraceEntry["intentPolicy"]; script?: PlanTraceEntry["script"]; search?: PlanTraceEntry["search"]; spend?: PlanTraceEntry["spend"]; candPredicateReads?: PlanTraceEntry["candPredicateReads"] }): PlanTraceEntry {
    // thenMissAvailability / thenMissPreviewFiltered / thenMissDisabled / flagsSet / infoFlow /
    // intent / intentVerdict / script / search / spend 为增量可选字段：空数组/undefined 不落盘
    // （全 constraint 的条目、未置 flag 的条目、无归因的条目、无意图层的条目、无脚本事件
    // 的条目、未接管的搜索/规划器条目与旧产物同形态）
    const { thenMissAvailability = [], thenMissPreviewFiltered = [], thenMissDisabled = [], thenMissBudget = [], thenChain, thenChainMisses = [], flagsSet = [], infoFlow: explicitInfoFlow, oppCardPlayedDefIds: explicitOppCardPlayedDefIds, intent, intentVerdict, intentPolicy, script, search, spend, candPredicateReads, ...rest } = entry
    // infoFlow 唯一取数点：显式传入优先（测试/旁路），否则问供给器（执行期 = PlanPlayerIO 缓冲）
    const infoFlow = explicitInfoFlow ?? this.takeInfoFlow?.()
    // L1-10 精确增量唯一取数点：显式传入优先（测试/旁路），否则问供给器（执行期 = PlanPlayerIO）
    const oppCardPlayedDefIds = explicitOppCardPlayedDefIds ?? this.takeOppCardPlayedDefIds?.()
    const stored: PlanTraceEntry = {
      seq: this.seq++,
      stateLogIndex: null,
      notes: rest.notes ?? [],
      thenMiss: rest.thenMiss ?? [],
      ...rest,
      ...(intent !== undefined ? { intent } : {}),
      ...(intentVerdict !== undefined ? { intentVerdict } : {}),
      ...(intentPolicy !== undefined ? { intentPolicy } : {}),
      ...(script !== undefined ? { script } : {}),
      ...(search !== undefined ? { search } : {}),
      ...(spend !== undefined ? { spend } : {}),
      ...(candPredicateReads !== undefined ? { candPredicateReads } : {}),
      ...(thenChain !== undefined ? { thenChain } : {}),
      ...(thenChainMisses !== undefined && thenChainMisses.length > 0 ? { thenChainMisses } : {}),
      ...(thenMissAvailability.length > 0 ? { thenMissAvailability } : {}),
      ...(thenMissPreviewFiltered.length > 0 ? { thenMissPreviewFiltered } : {}),
      ...(thenMissDisabled.length > 0 ? { thenMissDisabled } : {}),
      // L1-FIX1：budget 归因子读数（空 ⇒ 键省略，旧产物形状逐字节不变；键位紧随 disabled）
      ...(thenMissBudget.length > 0 ? { thenMissBudget } : {}),
      ...(flagsSet.length > 0 ? { flagsSet } : {}),
      ...(infoFlow !== undefined && infoFlow.length > 0 ? { infoFlow } : {}),
      // 任务 6：空数组省略以保持条目键面冻结；顶层 oppCardPlayedExact: true 区分新旧 trace
      ...(oppCardPlayedDefIds !== undefined && oppCardPlayedDefIds.length > 0 ? { oppCardPlayedDefIds } : {}),
    }
    this.entries.push(stored)
    return stored
  }

  get size(): number {
    return this.entries.length
  }

  finalize(result: PlanTraceSummary["result"], rounds: number): PlanTraceFile {
    const perMethod: Record<string, { total: number; ruleMatched: number; fallback: number }> = {}
    const perRuleHits: Record<string, number> = {}
    const perRuleThenMiss: Record<string, number> = {}
    const perRuleThenMissAvailability: Record<string, number> = {}
    const perRuleThenMissPreviewFiltered: Record<string, number> = {}
    // P1-5：disabled 是 availability 的**嵌套子读数**（不是并列扣减项）——并列落键只作细分
    // 展示，constraint 换算仍只用 availability / previewFiltered（双重扣减是错误）
    const perRuleThenMissDisabled: Record<string, number> = {}
    // L1-FIX1：budget 归因子读数（非空才落键 —— 见 PlanTraceSummary.perRuleThenMissBudget）
    const perRuleThenMissBudget: Record<string, number> = {}
    // B7-a：环境随机段执行读数（仅本局有条目才落键；无 chance 段的臂形状逐字节不变）
    const chanceByEventKind = new Map<string, number>()
    const chanceByModel = new Map<string, number>()
    const chanceByFallbackReason = new Map<string, number>()
    let chanceTotal = 0
    let chanceApplied = 0
    let chanceActualResolved = 0
    let chanceActualUnresolved = 0
    const bump = (counts: Map<string, number>, key: string): void => {
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    let ruleMatched = 0
    let fallback = 0
    // P1-4：引擎代选点（selectCard first_candidate）单列计数，不进 fallback（口径见 PlanTraceSummary）
    let selectCard = 0
    // 双口径批：无选择空间点（判据见 isNoDecisionSpace）单列计数，只进 choiceCoverage 分母的扣减
    let noDecisionSpace = 0
    for (const e of this.entries) {
      const bucket = (perMethod[e.method] ??= { total: 0, ruleMatched: 0, fallback: 0 })
      bucket.total++
      if (e.matchedRule) {
        ruleMatched++
        bucket.ruleMatched++
        // 阶段规则键含 phaseId，避免跨阶段同 priority 碰撞（与反思 ruleRef 格式一致）；
        // 组合模式条目带 layer 时键带层前缀（拼键统一走 rule-key.ts，旧格式逐字节不变）。
        // 方案 B P1：scope = "script" 时 priority 是**步序** ⇒ 键 `intent:<id>:script:<k>`
        // （`<k>` = 被消费的步序；该 scope 下本函数只是把 trace 的字段原样拼成 canonical 键）。
        const key = formatRuleKey({
          scope: e.matchedRule.scope,
          priority: e.matchedRule.priority,
          phaseId: e.phaseId,
          layer: e.matchedRule.layer,
          layerLabel: e.matchedRule.layerLabel,
          // intent 局部规则（§4.4）：layer = "intent" + intentId ⇒ `intent:<id>:global:<p>`
          intentId: e.matchedRule.intentId,
        })
        perRuleHits[key] = (perRuleHits[key] ?? 0) + 1
      }
      for (const key of e.thenMiss ?? []) {
        perRuleThenMiss[key] = (perRuleThenMiss[key] ?? 0) + 1
      }
      // availability 子集并列计数（旧产物无该字段 → 不增；口径见 PlanTraceEntry 注释）
      for (const key of e.thenMissAvailability ?? []) {
        perRuleThenMissAvailability[key] = (perRuleThenMissAvailability[key] ?? 0) + 1
      }
      // preview-filtered 子集并列计数（2026-09-13；旧产物无该字段 → 不增）
      for (const key of e.thenMissPreviewFiltered ?? []) {
        perRuleThenMissPreviewFiltered[key] = (perRuleThenMissPreviewFiltered[key] ?? 0) + 1
      }
      // disabled 子集并列计数（P1-5；嵌套在 availability 内，单独计数只为细分展示）
      for (const key of e.thenMissDisabled ?? []) {
        perRuleThenMissDisabled[key] = (perRuleThenMissDisabled[key] ?? 0) + 1
      }
      // L1-FIX1：budget 归因子集并列计数（叠加归因；旧产物无该字段 → 不增）
      for (const key of e.thenMissBudget ?? []) {
        perRuleThenMissBudget[key] = (perRuleThenMissBudget[key] ?? 0) + 1
      }
      // perMethod 桶保持逐方法**原始**计数（selectCard 桶内 fallback 照数）——口径不变，
      // 顶层 fallback 才剔代选点（换算见 PlanTraceSummary.perMethod 注释）
      if (e.fallbackUsed) {
        bucket.fallback++
        if (isEngineDelegatedPick(e)) selectCard++
        else fallback++
      }
      // 无选择空间点：与 fallback 正交（这类点 fallbackUsed=false），只影响 choiceCoverage 分母
      if (isNoDecisionSpace(e)) noDecisionSpace++
      // B7-a：环境随机段执行读数（键省略 = 本条目没有 chance 面，不计数）
      if (e.chance !== undefined) {
        chanceTotal++
        if (e.chance.fallbackReason === null) {
          chanceApplied++
        } else {
          bump(chanceByFallbackReason, e.chance.fallbackReason)
          if (e.chance.fallbackReason === "unresolved-branch") chanceActualUnresolved++
        }
        if (e.chance.actualBranchId !== null) chanceActualResolved++
        bump(chanceByEventKind, e.chance.eventKind)
        bump(chanceByModel, e.chance.model)
      }
    }
    const total = this.entries.length
    const actionDecisionCounts = perMethod.action ?? { total: 0, ruleMatched: 0, fallback: 0 }
    const nonActionDecisionCounts = Object.fromEntries(
      Object.entries(perMethod).filter(([method]) => method !== "action"),
    )
    // coverage 分母剔除引擎代选点（selectCard 点上规则无从参与）；分母 0 取 0
    const evaluable = total - selectCard
    // 双口径批：choiceCoverage 分母再剔除无选择空间点（选择空间为空时规则无从参与）；
    // 分母 0 ⇒ null（"无定义"，不写 0——0 会被读成"规则全没命中"）。
    const evaluableChoice = evaluable - noDecisionSpace
    return {
      version: "PlanTraceV1",
      planId: this.meta.planId,
      parentPlanId: this.meta.parentPlanId,
      seed: this.meta.seed ?? null,
      // 种子派生清单（旧 meta 未注入 ⇒ 两键均省略，旧 trace 形状不变）
      ...(this.meta.deriveVersion !== undefined ? { deriveVersion: this.meta.deriveVersion } : {}),
      ...(this.meta.derivedSeeds !== undefined ? { derivedSeeds: this.meta.derivedSeeds } : {}),
      ...(this.meta.seedPool !== undefined ? { seedPool: this.meta.seedPool } : {}),
      deckCodes: this.meta.deckCodes ?? null,
      side: this.meta.side,
      opponentPolicy: this.meta.opponentPolicy,
      // 组合模式路由元信息（旧单树模式缺省，JSON 落盘不携带）
      ...(this.meta.routing !== undefined ? { routing: this.meta.routing } : {}),
      ...(this.meta.portfolioId !== undefined ? { portfolioId: this.meta.portfolioId } : {}),
      ...(this.meta.executedLayer !== undefined ? { executedLayer: this.meta.executedLayer } : {}),
      ...(this.meta.executedPlanId !== undefined ? { executedPlanId: this.meta.executedPlanId } : {}),
      ...(this.meta.gameVersion !== undefined ? { gameVersion: this.meta.gameVersion } : {}),
      // lean 签名模式（锦标赛产物瘦身）：缺省 full 不落任何新字段（旧格式逐字节不变）
      ...(this.meta.traceSignatures === "lean" ? { traceSignatures: "lean" as const, sigHashAlgo: SIG_HASH_ALGO } : {}),
      // 任务 6：供给器存在时写入顶层精确通道标记（条目空数组省略，保持条目键面冻结）
      ...(this.takeOppCardPlayedDefIds !== undefined ? { oppCardPlayedExact: true as const } : {}),
      entries: this.entries,
      summary: {
        result,
        rounds,
        // selectCard / noDecisionSpace 为增量可选键：为 0 时不落键（旧形态对局的 JSON 形状不变）
        decisionCounts: {
          total,
          ruleMatched,
          fallback,
          ...(selectCard > 0 ? { selectCard } : {}),
          ...(noDecisionSpace > 0 ? { noDecisionSpace } : {}),
        },
        // 历史口径（分母 = total − selectCard），保留供跨代逐字面比较
        coverage: evaluable > 0 ? ruleMatched / evaluable : 0,
        // 全决策点口径：恒落键（新产物）；旧产物缺键时 == coverage，见类型注释的回落口径
        coverageAllDecisions: total > 0 ? ruleMatched / total : 0,
        // 首选口径（分母 = total − selectCard − noDecisionSpace）；分母 0 ⇒ null
        choiceCoverage: evaluableChoice > 0 ? ruleMatched / evaluableChoice : null,
        perMethod,
        actionDecisionCounts,
        actionFallbackRate: actionDecisionCounts.total > 0 ? actionDecisionCounts.fallback / actionDecisionCounts.total : 0,
        nonActionDecisionCounts,
        perRuleHits,
        perRuleThenMiss,
        perRuleThenMissAvailability,
        perRuleThenMissPreviewFiltered,
        perRuleThenMissDisabled,
        // L1-FIX1：budget 归因（空 ⇒ 整键省略；无 budget 段的臂形状与旧产物逐字节一致）
        ...(Object.keys(perRuleThenMissBudget).length > 0 ? { perRuleThenMissBudget } : {}),
        // B7-a：环境随机段计数（本局没有任何 chance 读数 ⇒ 整键省略，旧形状逐字节不变）
        ...(chanceTotal > 0
          ? {
            chanceDecisions: {
              total: chanceTotal,
              applied: chanceApplied,
              unavailable: chanceTotal - chanceApplied,
              actualBranchResolved: chanceActualResolved,
              actualBranchUnresolved: chanceActualUnresolved,
              byEventKind: sortedCounts(chanceByEventKind),
              byModel: sortedCounts(chanceByModel),
              byFallbackReason: sortedCounts(chanceByFallbackReason),
            },
          }
          : {}),
      },
    }
  }
}
