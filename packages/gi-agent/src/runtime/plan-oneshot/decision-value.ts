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
 * decision-value — **收益兑现读数**（提案 A 层）的纯函数内核。
 *
 * 设计合同 = `output/decision-value-counterfactual-20261110/EXPERIMENT-PROTOCOL.md` §3–§4：
 * 五个读数（`generatedButUnusedDice` / `unconsumedBuff` / `unconsumedDefense` /
 * `sequenceOutcome` / `routeOpportunity`）、四态（`observed` / `not_observed` /
 * `undecidable` / `missing`）、逐实例归因（层 + `ruleKey` + `priority` + `seq` 列表）、
 * 外层/内层分母（§4.7）。
 *
 * 三条纪律（协议 §3.1，逐条落到本模块的写法上）：
 *
 * 1. **`undecidable` 不是 0**：无法机械排除的合法动机（防守动机、持续物后续回合产骰、
 *    增益项不可分离）一律 `undecidable` + 理由码，绝不进 `not_observed` 的分子。
 * 2. **`missing` 不是 0**：字段缺失（无暂停点、无窗口、无卡面、旧产物缺键）记 `missing`，
 *    既不进 `observed + not_observed` 分母，也不写成「没有浪费」。
 * 3. **旧产物不得按零浪费处理**：缺 `x`/`xs` 通道时，`e` 与快照差分仍能重建的读数照常算；
 *    重建不出的腿记 `null` 并把该实例标 `undecidable/partial-item` 或 `missing`。
 *
 * 本模块**不做**：不读盘、不接引擎、不做多步推演（那是 decision-value-routes.ts 的 B 层）、
 * 不判「值不值」（权重没有引擎真值，协议 §4.6 明确禁止合成加权标量）。
 *
 * 输入是**事实批次**（`DecisionPointFacts` / `SequenceFacts`）：IO 层（`decision-value-io.ts`）
 * 负责从 run 目录填这些事实，本模块只负责「事实 → 状态 + 理由码 + 见证 + 归因」。
 * 这样单测可以完全不碰磁盘与引擎，且任何一条读数都能逐实例复核。
 */

import { formatRuleKey } from "./rule-key.js"
import type { RuleLayer } from "./rule-key.js"

// ── 读数名 / 状态 / 理由码（闭集）──────────────────────────────────────

/** 五个读数（协议 §4.2–§4.6；顺序 = 报告里的固定顺序） */
export type DecisionValueReadout =
  | "generatedButUnusedDice"
  | "unconsumedBuff"
  | "unconsumedDefense"
  | "sequenceOutcome"
  | "routeOpportunity"

export const DECISION_VALUE_READOUTS: readonly DecisionValueReadout[] = [
  "generatedButUnusedDice",
  "unconsumedBuff",
  "unconsumedDefense",
  "sequenceOutcome",
  "routeOpportunity",
]

/** 四态（协议 §3.1；`missing` 不并入任何分母，也不得记 0） */
export type DecisionValueState = "observed" | "not_observed" | "undecidable" | "missing"

/**
 * 理由码闭集（协议 §4 各条的 `undecidable` 理由码 + `field-absent` +
 * `exception:...` 例外码）。新增理由码必须同时改协议与本数组。
 */
export const DECISION_VALUE_REASON_CODES = [
  "ok",
  "field-absent",
  "no-em-channel",
  "multi-source-interval",
  "persistent-storage-unknown",
  "turn-boundary-unknown",
  "window-unknown",
  "bonus-not-separable",
  "card-face-dynamic",
  "defense-motive",
  "heal-target-unknown",
  "partial-item",
  "truncated",
  "rng-divergent-unresolved",
  "info-hidden",
  "continuation-unresolved",
  "incomparable-actionright",
  "equal-damage",
  "no-em-channel-split",
] as const

export type DecisionValueReasonCode = (typeof DECISION_VALUE_REASON_CODES)[number]

/** 证据来源标（逐实例声明「这个判定靠什么读出来的」） */
export type DecisionValueEvidenceSource = "trace" | "e" | "em" | "snapshot" | "cardFace" | "engine"

// ── 归因（协议 §3.2 / §4.1）────────────────────────────────────────────

export interface DecisionValueAttribution {
  /** `null` = 该实例没有命中任何规则（opening / fallback / 无规则点） */
  layer: RuleLayer | null
  layerLabel: string | null
  ruleKey: string | null
  priority: number | null
  scope: string | null
  /** 动作序列的 `seq` 列表（单点实例 = `[seq]`；序列/路线实例 = 升序列表） */
  seq: number[]
}

/** 分母归属：`inner` = 进该读数的内层分母（可判定面）；`outer-only` = 只进外层分母 */
export type DecisionValueDenominatorClass = "inner" | "outer-only"

export interface DecisionValueInstance {
  /** `<run>/<game>/side<side>/<readout>/<seq>-<seq>…`（同一实例 id 在同批内唯一） */
  instanceId: string
  readout: DecisionValueReadout
  run: string
  game: string
  side: 0 | 1
  /** 主 `seq`（序列读数为首拍；路线读数为该决策点） */
  seq: number
  state: DecisionValueState
  reasonCode: DecisionValueReasonCode
  witness: Record<string, unknown>
  attribution: DecisionValueAttribution
  denominatorClass: DecisionValueDenominatorClass
  evidenceSources: DecisionValueEvidenceSource[]
  /** 例外码（`none` = 无合法例外；只有 `none` 的 `not_observed` 才可作为阻断类，协议 §7.1） */
  exception: string
  note?: string
}

// ── 事实批次（IO 层填；本模块不读盘）────────────────────────────────────

/** 本侧快照事实（骰子/血量/场面；快照缺失的字段一律 `null`，**不补 0**） */
export interface DecisionValueSideFacts {
  dice: number | null
  selfTotalHp: number | null
  oppTotalHp: number | null
  /** 己方全场 HP 已满（治疗窄类判据用；不可判 ⇒ null） */
  selfFullHp: boolean | null
  /** 本侧出战角色充能（不可测 ⇒ null） */
  energy: number | null
  /** 本侧场面实体计数（角色附着 + 召唤物 + 支援 + 出战状态） */
  board: number | null
  /** 对手三名角色身上的元素附着（`AuraType` 数值；不可读 ⇒ null） */
  oppAuras: readonly number[] | null
  /** 本侧拥有的实体 id（角色 + 召唤物 + 支援 + 出战状态 + 角色附着）；不可读 ⇒ null */
  selfOwnerIds?: readonly number[] | null
  /** 对手角色实体 id；不可读 ⇒ null */
  oppCharacterIds?: readonly number[] | null
}

/** 一条变异（`log[k].e` 的宽松读取面；只取本模块判据用到的字段） */
export interface DecisionValueMutation {
  type: string
  reason?: string
  who?: number
  value?: unknown
  oldState?: { id?: number; definition?: { id?: number; type?: string } }
  target?: { id?: number; type?: string; who?: number; cardId?: number; definition?: { id?: number; type?: string } }
  from?: { type?: string; who?: number }
  state?: { id?: number; definition?: { id?: number; type?: string } }
  varName?: string
  direction?: string | null
  damageEvent?: {
    damageInfo?: {
      /** DamageType 数值（物理 0 … 穿透 8；Heal 走 healKind，不在此） */
      type?: number
      value?: number
      source?: { id?: number; definition?: { id?: number } }
      target?: { id?: number; definition?: { id?: number } }
      fromReaction?: unknown
      healKind?: unknown
    }
    fromReaction?: unknown
  }
}

/** 一条区间变异流 + 前后快照（`before` = 决策暂停点；`atRoundEnd` = 本回合末） */
export interface DecisionValueWindow {
  /** 决策暂停点之后到回合末的变异流（`log[k].e` 按序拼接） */
  mutations: readonly DecisionValueMutation[]
  before: DecisionValueSideFacts
  /** 回合末快照；`null` = 回合边界不可确定（不得当成「回合已结束」） */
  atRoundEnd: DecisionValueSideFacts | null
  /** EM 归档通道是否在场（`x`/`xs`；旧产物 ⇒ false，分项不可分离而非 0） */
  emChannel: boolean
}

/** 卡面事实（按 run 的 `gv` 查表；`null` = 查不到，不得当「无效果」） */
export interface DecisionValueCardFace {
  known: boolean
  /** 卡面自身不造成伤害/治疗，只有增伤/改伤调用 */
  modifierOnly: boolean
  /** 存在非字面量伤害/治疗成分（卡面不可静态判定） */
  dynamic: boolean
  /** 打出后可生成的实体种类（`support` / `summon` / `status` / `attachment` / …） */
  creates: readonly string[]
  healCalls: number
  damageCalls: number
  /** `.decreaseDamage(N)` 的字面量减伤幅度（「下次受到的伤害 -N」）；无该调用 ⇒ null */
  reducesDamageTaken: number | null
  /** `.shield(N[, max])` 的字面量护盾点数；无该调用 ⇒ null */
  shieldPoints: number | null
  /** `.increaseDamage(N)` 的字面量集合（升序去重）；无该调用 ⇒ null */
  bonusDamages: readonly number[] | null
}

export interface DecisionValueEntryFacts {
  seq: number
  round: number
  turn: number
  phaseId: string | null
  method: string
  candidateCount: number
  chosen: {
    actionCase: string
    skillDefId?: number
    cardDefId?: number
    targetDefId?: number
    targetDefIds?: readonly number[]
    costSum?: number
    discardDefId?: number
  } | null
  matchedRule: {
    scope: string
    priority: number
    layer?: RuleLayer
    layerLabel?: string
    intentId?: string
  } | null
  fallbackUsed: boolean
  fallbackPolicy?: string
}

/** 一个决策点的事实批次（IO 层产物；`window === null` ⇒ 该拍无法判，记 missing） */
export interface DecisionPointFacts {
  run: string
  game: string
  side: 0 | 1
  entry: DecisionValueEntryFacts
  window: DecisionValueWindow | null
  cardFace: DecisionValueCardFace | null
}

/** 一个「同回合同侧连续决策点」序列的事实批次（序列读数） */
export interface SequenceFacts {
  run: string
  game: string
  side: 0 | 1
  round: number | null
  /** 序列内全部决策点的 seq（升序） */
  seqs: readonly number[]
  /** 序列内最后一拍命中/兜底的归因（取首拍命中规则；多处命中时取首拍） */
  attribution: DecisionValueAttribution
  window: DecisionValueWindow | null
  /** 序列内实际使用的行动权（决策点数） */
  actionsUsed: number
  /**
   * 序列种类：`turn` = 同回合同侧连续决策点的整回合序列（协议 §4.5 主口径）；
   * `switchCombo` = **显式换人组合**（`switchActive` + 换入角色首条 `useSkill`）单独一条，
   * 与整回合序列并存（t3 finding：此前组合序列没有单独出实例）。
   */
  kind?: "turn" | "switchCombo"
}

// ── 归因构造 ────────────────────────────────────────────────────────────

/**
 * trace 条目 → 归因（**单一拼键口径**：`rule-key.ts` 的 `formatRuleKey`，协议 §3.2）。
 *
 * 未命中规则（`matchedRule === null`）⇒ `ruleKey: null`：这类实例不能作为阻断类
 * （协议 §7.1 要求归因 `ruleKey` 明确），只能在报告里单列。
 */
export function attributionOfEntry(entry: DecisionValueEntryFacts, seqs?: readonly number[]): DecisionValueAttribution {
  const rule = entry.matchedRule
  const seqList = seqs === undefined ? [entry.seq] : [...seqs]
  if (rule === null || rule === undefined) {
    return {
      layer: null,
      layerLabel: null,
      ruleKey: null,
      priority: null,
      scope: null,
      seq: seqList,
    }
  }
  const ruleKey = formatRuleKey({
    scope: rule.scope as Parameters<typeof formatRuleKey>[0]["scope"],
    priority: rule.priority,
    phaseId: entry.phaseId ?? undefined,
    layer: rule.layer,
    layerLabel: rule.layerLabel,
    intentId: rule.intentId,
  })
  return {
    layer: rule.layer ?? null,
    layerLabel: rule.layerLabel ?? null,
    ruleKey,
    priority: rule.priority,
    scope: rule.scope,
    seq: seqList,
  }
}

/** `general` / `single:<label>` / `intent:<id>` / `unknown`（报告聚合键；协议 §6.2 逐层归属） */
export function layerKeyOf(attribution: DecisionValueAttribution): string {
  if (attribution.layer === null) return "unattributed"
  if (attribution.layer === "general") return "general"
  if (attribution.layer === "single") return `single:${attribution.layerLabel ?? "?"}`
  return `intent:${attribution.ruleKey?.split(":")[1] ?? "?"}`
}

function instanceIdOf(
  run: string,
  game: string,
  side: 0 | 1,
  readout: DecisionValueReadout,
  seqs: readonly number[],
): string {
  const seqPart = seqs.length === 0 ? "none" : seqs.join("-")
  return `${run}/${game}/side${side}/${readout}/${seqPart}`
}

// ── 变异流读取（纯函数；`e` 的宽松面）──────────────────────────────────

const DICE_CONSUME_REASONS = new Set(["consume", "elementalTuning", "convert", "absorb"])

interface DiceTimeline {
  /** 生成量（`reason === "generate"` 的正增量之和） */
  generated: number
  /** 生成之后发生的骰子扣减量（consume / tuning / convert / absorb 的负增量绝对值） */
  consumedAfterGeneration: number
  /** 产骰事件个数（同区间 ≥2 ⇒ 归因不唯一） */
  generationEvents: number
  /** 流内推演出的回合末骰子数（无 resetDice 事件时 = 起点） */
  endDice: number
  /** 流里出现过 resetDice 事件 */
  sawDiceReset: boolean
}

/**
 * 骰子时间线（纯函数）：从 `before.dice` 起，按序应用本侧 `resetDice` 事件。
 *
 * `resetDice` 的语义是**整体替换**骰子数组（core `mutation.ts` 的 `resetDice` 分支），
 * 因此每次事件的新长度就是该时刻的骰子总数；生成量取 `generate` 事件的正增量，
 * 消耗量只数**生成之后**的扣减（协议 §4.2 的「从该拍到本回合结束之间」）。
 */
export function diceTimelineOf(window: DecisionValueWindow, side: 0 | 1): DiceTimeline | null {
  const start = window.before.dice
  if (start === null) return null
  let dice = start
  let generated = 0
  let consumedAfterGeneration = 0
  let generationEvents = 0
  let sawDiceReset = false
  for (const m of window.mutations) {
    if (m.type !== "resetDice") continue
    if (m.who !== side) continue
    sawDiceReset = true
    const next = Array.isArray(m.value) ? m.value.length : dice
    const delta = next - dice
    if (m.reason === "generate") {
      if (delta > 0) {
        generated += delta
        generationEvents++
      }
    } else if (generated > 0 && DICE_CONSUME_REASONS.has(m.reason ?? "") && delta < 0) {
      consumedAfterGeneration += -delta
    }
    dice = next
  }
  return { generated, consumedAfterGeneration, generationEvents, endDice: dice, sawDiceReset }
}

/** 本侧在窗口内的事件事实（一次遍历；各项 `null` = 该项不可判，不是 0） */
export interface WindowEventFacts {
  /** 本侧造成的伤害事件数（`pushPhaseDamageLog`，`healKind` = 非治疗） */
  selfDamageEvents: number
  /** 本侧造成的伤害数值合计（引擎 `e` 侧；治疗事件不计） */
  selfDamageValue: number
  /** 本侧治疗事件数 */
  selfHealEvents: number
  /** 新建召唤物 / 支援 / 角色附着 / 出战状态实体数（`createEntity` / `createAttachment`，who = side） */
  summonsCreated: number
  supportsCreated: number
  attachmentsCreated: number
  combatStatusesCreated: number
  /** 本侧是否在窗口内 `declareEnd`（`setPlayerFlag` 的 declaredEnd） */
  declaredEnd: boolean
  /** 窗口内是否有本侧换人事件（`switchActive`，who = side） */
  switched: boolean
}

function isHealInfo(info: { healKind?: unknown; fromReaction?: unknown } | undefined): boolean {
  if (info === undefined) return false
  if (info.healKind !== undefined && info.healKind !== null) {
    // `HealKind.NOT_A_HEAL = 0`；数值枚举与字符串枚举两种序列化都接受
    if (typeof info.healKind === "number") return info.healKind !== 0
    if (typeof info.healKind === "string") return info.healKind !== "NOT_A_HEAL" && info.healKind !== "notAHeal"
  }
  return false
}

/**
 * 窗口事件事实（纯函数）。`emChannel === false` 时**不在这里**判反应/治疗分项——
 * 那些只有 EM 通道能给（见 {@link windowEmFacts}），本函数只读 `e` 与卡面。
 */
export function windowEventFacts(window: DecisionValueWindow, side: 0 | 1): WindowEventFacts {
  let selfDamageEvents = 0
  let selfDamageValue = 0
  let selfHealEvents = 0
  let summonsCreated = 0
  let supportsCreated = 0
  let attachmentsCreated = 0
  let combatStatusesCreated = 0
  let declaredEnd = false
  let switched = false
  for (const m of window.mutations) {
    switch (m.type) {
      case "pushPhaseDamageLog": {
        const info = m.damageEvent?.damageInfo
        if (info === undefined) break
        if (isHealInfo(info)) {
          selfHealEvents++
        } else {
          selfDamageEvents++
          selfDamageValue += typeof info.value === "number" ? info.value : 0
        }
        break
      }
      case "createEntity": {
        const who = m.target?.who
        if (who !== undefined && who !== side) break
        const where = m.target?.type
        if (where === undefined) break
        if (where === "summons" || where === "SUMMON") summonsCreated++
        else if (where === "supports" || where === "SUPPORT") supportsCreated++
        else if (where === "characterAttachments" || where === "ATTACHMENT") attachmentsCreated++
        else if (where === "combatStatuses" || where === "COMBAT_STATUS") combatStatusesCreated++
        break
      }
      case "createAttachment": {
        const who = m.target?.who
        if (who !== undefined && who !== side) break
        attachmentsCreated++
        break
      }
      case "setPlayerFlag": {
        if (m.who !== side) break
        const flag = (m as unknown as { flagName?: string }).flagName
        if (flag === "declaredEnd" && (m as unknown as { value?: boolean }).value === true) declaredEnd = true
        break
      }
      case "switchActive": {
        if (m.who === side) switched = true
        break
      }
      default:
        break
    }
  }
  return {
    selfDamageEvents,
    selfDamageValue,
    selfHealEvents,
    summonsCreated,
    supportsCreated,
    attachmentsCreated,
    combatStatusesCreated,
    declaredEnd,
    switched,
  }
}

// ── 读数 ①：generatedButUnusedDice（协议 §4.2）──────────────────────────

/** 每点只出一条实例（生成量 ≤ 0 的点不进内层分母，只进外层分母） */
export function generatedButUnusedDiceOf(
  facts: DecisionPointFacts,
): DecisionValueInstance | null {
  const { entry, window, cardFace } = facts
  if (entry.method !== "action" || entry.chosen?.actionCase !== "playCard") return null
  const base = {
    readout: "generatedButUnusedDice" as const,
    run: facts.run,
    game: facts.game,
    side: facts.side,
    seq: entry.seq,
    attribution: attributionOfEntry(entry),
  }
  if (window === null) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "missing",
      reasonCode: "field-absent",
      witness: { why: "no state-log pause / no round-end snapshot for this playCard point" },
      denominatorClass: "outer-only",
      evidenceSources: ["trace"],
      exception: "none",
      note: "旧产物或未对齐：本点无窗口，不参与浪费率统计",
    }
  }
  const diceBefore = window.before.dice
  const timeline = diceTimelineOf(window, facts.side)
  const evidence: DecisionValueEvidenceSource[] = ["trace", "e"]
  if (window.emChannel) evidence.push("em")
  if (cardFace !== null && cardFace.known) evidence.push("cardFace")
  const witness = {
    diceBefore: window.before.dice,
    diceAtRoundEnd: window.atRoundEnd === null ? null : window.atRoundEnd.dice,
    generated: timeline?.generated ?? null,
    consumedAfterGeneration: timeline?.consumedAfterGeneration ?? null,
    generationEvents: timeline?.generationEvents ?? null,
    rolledForwardDice: timeline?.endDice ?? null,
    persistentCreates: cardFace?.creates ?? null,
    cardFaceDynamic: cardFace?.dynamic ?? null,
    cardFaceKnown: cardFace !== null && cardFace.known,
    mutations: window.mutations.length,
  }
  if (timeline === null || diceBefore === null) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "missing",
      reasonCode: "field-absent",
      witness,
      denominatorClass: "outer-only",
      evidenceSources: evidence,
      exception: "none",
      note: "决策点快照无骰子总数（旧产物快照缺键），本点不参与浪费率统计",
    }
  }
  if (timeline.generated <= 0) {
    // 没有净增 ⇒ 不在内层分母（外层照计）；不出实例（避免把「没产骰」读成读数）
    return null
  }
  if (window.mutations.length === 0 && !window.emChannel) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "undecidable",
      reasonCode: "no-em-channel",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "变异流为空且无 EM 通道：生成量来自快照差分，无法归到本动作",
    }
  }
  if (timeline.generationEvents >= 2) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "undecidable",
      reasonCode: "multi-source-interval",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "同区间含 ≥2 个独立产骰源：增量无法唯一归属到本拍",
    }
  }
  if (cardFace !== null && cardFace.dynamic) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "undecidable",
      reasonCode: "persistent-storage-unknown",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "卡面含非字面量成分：无法判定是否为持续物产骰",
    }
  }
  if (window.atRoundEnd === null) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "undecidable",
      reasonCode: "turn-boundary-unknown",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "回合边界不可确定：不能判「本回合结束时仍未被使用」",
    }
  }
  const atEnd = window.atRoundEnd.dice ?? timeline.endDice
  // t3 finding：此前只要「有任何扣减」就判 observed，部分消耗（生成 2 只用掉 1 只）会被误判成兑现。
  // 契约：生成量必须**全部**被扣减，或回合末骰子总数回到生成前水平（含跨回合结转归零）。
  const consumed = timeline.consumedAfterGeneration >= timeline.generated || atEnd <= diceBefore
  if (consumed) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "observed",
      reasonCode: "ok",
      witness: { ...witness, diceAtRoundEnd: atEnd },
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
    }
  }
  const persistent = (cardFace?.creates ?? []).length > 0
  if (persistent) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "undecidable",
      reasonCode: "persistent-storage-unknown",
      witness: { ...witness, diceAtRoundEnd: atEnd },
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "persistent-carry",
      note: "打出物是持续物：其产骰按设计可能发生在后续回合，不得判 not_observed",
    }
  }
  const unused = atEnd - diceBefore
  // t3 finding：生成量没被**全部**扣减时，剩余骰子就是未兑现的部分。只要回合末骰子总数仍
  // 高于生成前水平，就说明有生成骰没被用掉（部分消耗同样算未兑现）。
  const unconsumed = timeline.generated - timeline.consumedAfterGeneration
  const unusedDice = Math.min(unconsumed, unused)
  if (unconsumed > 0 && atEnd > diceBefore) {
    return {
      ...base,
      instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
      state: "not_observed",
      reasonCode: "ok",
      witness: {
        ...witness,
        diceAtRoundEnd: atEnd,
        unusedDice,
        unconsumedGenerated: unconsumed,
        // P3（t11）：净值缺口 = 生成量里**没有体现在回合末净增**的部分（被扣减或被其它
        // 收支抵消）。它把「部分消耗」与「全部骰子未使用」分开：netGap > 0 说明有一部分
        // 生成骰在同回合内已被抵消，不能读成「生成的一只都没用」。
        netGap: Math.max(0, timeline.generated - Math.max(0, atEnd - diceBefore)),
      },
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
    }
  }
  return {
    ...base,
    instanceId: instanceIdOf(facts.run, facts.game, facts.side, "generatedButUnusedDice", [entry.seq]),
    state: "undecidable",
    reasonCode: "turn-boundary-unknown",
    witness: { ...witness, diceAtRoundEnd: atEnd },
    denominatorClass: "inner",
    evidenceSources: evidence,
    exception: "none",
    note: "骰子时间线不足以区分「被使用」与「跨回合结转」",
  }
}

// ── 读数 ②：unconsumedBuff（协议 §4.3）──────────────────────────────────

/**
 * 增益类打出点 → 实例。
 *
 * 判定窗口 = **本回合**（机械派生，不依赖卡面有效期字段）。协议 §4.3 的「有效期无法派生」
 * 在这里的落法：窗口内没有我方伤害事件时，只有在「无持续物、非 dynamic」时才判
 * `not_observed`；窗口内有伤害事件时**不判 observed**（增益项无法从 `e` 分离），
 * 记 `undecidable/bonus-not-separable` 并把伤害数字放进 witness。
 */
export function unconsumedBuffOf(facts: DecisionPointFacts): DecisionValueInstance | null {
  const { entry, window, cardFace } = facts
  if (entry.method !== "action" || entry.chosen?.actionCase !== "playCard") return null
  if (cardFace === null || cardFace.known !== true || cardFace.modifierOnly !== true) return null
  const evidence: DecisionValueEvidenceSource[] = ["trace", "e", "cardFace"]
  const base = {
    readout: "unconsumedBuff" as const,
    run: facts.run,
    game: facts.game,
    side: facts.side,
    seq: entry.seq,
    attribution: attributionOfEntry(entry),
  }
  const id = instanceIdOf(facts.run, facts.game, facts.side, "unconsumedBuff", [entry.seq])
  if (window === null) {
    return {
      ...base,
      instanceId: id,
      state: "missing",
      reasonCode: "field-absent",
      witness: { why: "no window for this buff play" },
      denominatorClass: "outer-only",
      evidenceSources: evidence,
      exception: "none",
      note: "无窗口：不参与兑现率统计",
    }
  }
  const events = windowEventFacts(window, facts.side)
  const witness = {
    cardDefId: entry.chosen.cardDefId ?? null,
    creates: cardFace.creates,
    dynamic: cardFace.dynamic,
    bonusDamages: cardFace.bonusDamages,
    damageEventsInWindow: events.selfDamageEvents,
    damageValueInWindow: events.selfDamageValue,
    healEventsInWindow: events.selfHealEvents,
    emChannel: window.emChannel,
  }
  if (cardFace.dynamic) {
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: "card-face-dynamic",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "卡面含非字面量成分：增益量与有效期不可派生",
    }
  }
  // t3 finding：此前本读数没有 observed 分支。现在按卡面字面量增伤（`.increaseDamage(N)`）
  // 给 observed：**窗口内至少一次我方伤害的数值 ≥ 最小声明增伤**，说明该窗口里有可归给
  // 增伤的实际伤害（下界判据：不主张「这次伤害被该增益加成」，只主张「窗口里出现了不小于
  // 声明增伤幅度的我方伤害」）。没有字面量（bonusDamages 为 null）时仍记 undecidable。
  if (events.selfDamageEvents > 0) {
    const bonuses = cardFace.bonusDamages
    if (bonuses !== null && bonuses.length > 0) {
      const smallestBonus = Math.min(...bonuses)
      if (events.selfDamageValue >= smallestBonus) {
        return {
          ...base,
          instanceId: id,
          state: "observed",
          reasonCode: "ok",
          witness: { ...witness, smallestBonus, separability: "lower-bound-only" },
          denominatorClass: "inner",
          evidenceSources: evidence,
          exception: "none",
          note: "窗口内我方伤害合计 ≥ 卡面最小声明增伤（下界判据，不主张逐次归因）",
        }
      }
    }
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: "bonus-not-separable",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "窗口内有我方伤害，但 e 侧不能把增益项从基础伤害里分离出来（不写 observed）",
    }
  }
  if (cardFace.creates.length > 0) {
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: "persistent-storage-unknown",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "persistent-carry",
      note: "打出物生成持续实体：增益可能在后续回合消费，不得判 not_observed",
    }
  }
  if (window.atRoundEnd === null) {
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: "window-unknown",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "回合末快照缺失：有效期窗口不可确定",
    }
  }
  return {
    ...base,
    instanceId: id,
    state: "not_observed",
    reasonCode: "ok",
    witness,
    denominatorClass: "inner",
    evidenceSources: evidence,
    exception: "none",
  }
}

// ── 读数 ③：unconsumedDefense（协议 §4.4）───────────────────────────────

/**
 * 治疗/减伤打出点 → 实例。
 *
 * **只有窄类才是 `not_observed`**（协议 §4.4）：治疗生效时目标满血、实际恢复 0、
 * 且同一打出物没有生成任何持续物。其余一切（保护核心 / 改斩杀线 / 抢行动权 /
 * 减伤窗口未出现）记 `undecidable/defense-motive`，**不得仅凭「没挨打」判错**。
 */
export function unconsumedDefenseOf(facts: DecisionPointFacts): DecisionValueInstance | null {
  const { entry, window, cardFace } = facts
  if (entry.method !== "action" || entry.chosen?.actionCase !== "playCard") return null
  const isHealCard = cardFace !== null && cardFace.known === true && cardFace.healCalls > 0
  // t3 finding：此前用「modifierOnly 且 healCalls = 0」当减伤卡，把**纯增伤卡**也拉进
  // unconsumedDefense（外层分母与实例集都被污染）。现在只认卡面上的机械减伤证据：
  // `.decreaseDamage(N)` 或 `.shield(N[, max])` 的字面量调用（card-face-table 的
  // reducesDamageTaken / shieldPoints）。纯增伤（只有 `.increaseDamage`）不再进本读数。
  const isReductionCard = cardFace !== null && cardFace.known === true
    && cardFace.healCalls === 0
    && (cardFace.reducesDamageTaken !== null || cardFace.shieldPoints !== null)
  if (!isHealCard) {
    if (!isReductionCard) return null
    // 减伤类没有「实际吸收伤害」的机械证据来源 ⇒ 一律 advisory/undecidable，不进内层分母
    const id = instanceIdOf(facts.run, facts.game, facts.side, "unconsumedDefense", [entry.seq])
    return {
      readout: "unconsumedDefense",
      run: facts.run,
      game: facts.game,
      side: facts.side,
      seq: entry.seq,
      instanceId: id,
      state: "undecidable",
      reasonCode: "defense-motive",
      witness: {
        cardDefId: entry.chosen.cardDefId ?? null,
        kind: "damage-reduction",
        reducesDamageTaken: cardFace?.reducesDamageTaken ?? null,
        shieldPoints: cardFace?.shieldPoints ?? null,
        creates: cardFace?.creates ?? null,
      },
      attribution: attributionOfEntry(entry),
      denominatorClass: "outer-only",
      evidenceSources: ["trace", "cardFace"],
      exception: "defense-motive",
      note: "减伤/护盾卡：吸收窗口不可机械证明，只作提示",
    }
  }
  const evidence: DecisionValueEvidenceSource[] = ["trace", "e", "cardFace"]
  const base = {
    readout: "unconsumedDefense" as const,
    run: facts.run,
    game: facts.game,
    side: facts.side,
    seq: entry.seq,
    attribution: attributionOfEntry(entry),
  }
  const id = instanceIdOf(facts.run, facts.game, facts.side, "unconsumedDefense", [entry.seq])
  if (window === null) {
    return {
      ...base,
      instanceId: id,
      state: "missing",
      reasonCode: "field-absent",
      witness: { why: "no window for this heal play" },
      denominatorClass: "outer-only",
      evidenceSources: evidence,
      exception: "none",
      note: "无窗口：不参与治疗兑现率统计",
    }
  }
  if (cardFace.dynamic) {
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: "card-face-dynamic",
      witness: { healCalls: cardFace.healCalls, dynamic: true, creates: cardFace.creates },
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
    }
  }
  if (window.atRoundEnd === null || window.before.selfTotalHp === null || window.atRoundEnd.selfTotalHp === null) {
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: "heal-target-unknown",
      witness: {
        selfHpBefore: window.before.selfTotalHp,
        selfHpAfter: window.atRoundEnd === null ? null : window.atRoundEnd.selfTotalHp,
      },
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "治疗目标/血量读数不可得：不得判未兑现",
    }
  }
  const hpDelta = window.atRoundEnd.selfTotalHp - window.before.selfTotalHp
  const events = windowEventFacts(window, facts.side)
  const witness = {
    cardDefId: entry.chosen.cardDefId ?? null,
    healCalls: cardFace.healCalls,
    selfHpBefore: window.before.selfTotalHp,
    selfHpAfter: window.atRoundEnd.selfTotalHp,
    selfHpDelta: hpDelta,
    selfFullHpBefore: window.before.selfFullHp,
    healEvents: events.selfHealEvents,
    creates: cardFace.creates,
  }
  if (hpDelta > 0 || events.selfHealEvents > 0) {
    return {
      ...base,
      instanceId: id,
      state: "observed",
      reasonCode: "ok",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
    }
  }
  const narrow = window.before.selfFullHp === true && hpDelta <= 0 && cardFace.creates.length === 0
  if (narrow) {
    return {
      ...base,
      instanceId: id,
      state: "not_observed",
      reasonCode: "ok",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "窄类：目标满血、实际恢复 0、无持续物生成",
    }
  }
  return {
    ...base,
    instanceId: id,
    state: "undecidable",
    reasonCode: "defense-motive",
    witness,
    denominatorClass: "inner",
    evidenceSources: evidence,
    exception: "defense-motive",
    note: "防守动机（保护核心/改斩杀线/抢行动权/减伤窗口未出现）无法机械排除",
  }
}

// ── 读数 ④：sequenceOutcome（协议 §4.5）────────────────────────────────

export interface SequenceComponents {
  /** 我方来源、打给对手角色、非治疗、**非穿透**的伤害合计（gross；不扣对手治疗） */
  damageToOpponent: number | null
  /** 穿透伤害（单列，不进 damageToOpponent） */
  piercingDamage: number | null
  /** 对手角色总血量的回合窗口净差（对账用；含对手治疗与溢出封顶） */
  netOppHpDelta: number | null
  reactionDamage: number | null
  reactionSplit: "available" | "unavailable"
  /** 新增元素附着数（仅「无附着 → 有附着」；快照缺失 ⇒ null） */
  auraApplied: number | null
  /** 移除的元素附着数（仅「有附着 → 无附着」；**不**计为收益；快照缺失 ⇒ null） */
  auraRemoved: number | null
  summonsCreated: number | null
  supportsCreated: number | null
  attachmentsCreated: number | null
  healSelf: number | null
  energyDelta: number | null
  boardDelta: number | null
  diceSpent: number | null
  energySpent: number | null
  actionsUsed: number
  turnEndedBy: "declareEnd" | "round-transition" | "unknown"
}

/**
 * 分项计算（纯函数）：只用快照差分与 `e`。
 *
 * 口径（t13，选项 b，见协议 §4.5/§15.3）：
 * - **受益判据只取可测分项**：damageToOpponent / 召唤物 / 支援 / 附着 / 治疗 / 充能；
 *   reactionDamage 与 reactionSplit 只是并列展示，缺 EM 通道时为 null，**不构成**
 *   partial-item（旧文把两者写成 partial 判据，已修正）。
 * - auraApplied 由**快照** oppAuras（决策侧投影的对手角色附着向量）差分得出：
 *   统计「从无附着变成有附着」的对手角色数；任一侧快照缺失 ⇒ null（不当 0）。
 * - damageToOpponent = 回合窗口内对手总血量的**净差**（含对手治疗与溢出封顶的效果）；
 *   它不是「我方造成的总伤害」，报告/最终结论不得那样表述（协议 §15.3）。
 */
export function sequenceComponentsOf(
  facts: SequenceFacts,
  opts: { requireReactionSplit?: boolean } = {},
): SequenceComponents {
  const window = facts.window
  if (window === null || window.atRoundEnd === null) {
    return {
      damageToOpponent: null,
      piercingDamage: null,
      netOppHpDelta: null,
      reactionDamage: null,
      reactionSplit: "unavailable",
      auraApplied: null,
      auraRemoved: null,
      summonsCreated: null,
      supportsCreated: null,
      attachmentsCreated: null,
      healSelf: null,
      energyDelta: null,
      boardDelta: null,
      diceSpent: null,
      energySpent: null,
      actionsUsed: facts.actionsUsed,
      turnEndedBy: "unknown",
    }
  }
  const before = window.before
  const after = window.atRoundEnd
  const events = windowEventFacts(window, facts.side)
  const gross = grossDamageOf(window, facts.side, before, after)
  const damageToOpponent = gross === null ? null : gross.damageToOpponent
  const piercingDamage = gross === null ? null : gross.piercingDamage
  const netOppHpDelta = gross === null ? null : gross.netOppHpDelta
  const reactionSplit: "available" | "unavailable" = window.emChannel ? "available" : "unavailable"
  void opts
  const healSelf = before.selfTotalHp === null || after.selfTotalHp === null
    ? null
    : Math.max(0, after.selfTotalHp - before.selfTotalHp)
  const energyDelta = before.energy === null || after.energy === null
    ? null
    : after.energy - before.energy
  const boardDelta = before.board === null || after.board === null ? null : after.board - before.board
  const diceSpent = before.dice === null || after.dice === null ? null : before.dice - after.dice
  const auraChange = auraChangeOfSnapshots(before.oppAuras, after.oppAuras)
  const auraApplied = auraChange === null ? null : auraChange.added
  const auraRemoved = auraChange === null ? null : auraChange.removed
  return {
    damageToOpponent,
    piercingDamage,
    netOppHpDelta,
    // reactionDamage 只有 EM 通道能把反应伤害从总伤害里分出来（`e` 侧折叠进 `pushPhaseDamageLog`）
    // 缺 EM 通道 ⇒ null；**不是** partial-item 判据（受益判据只看可测分项）。
    reactionDamage: null,
    reactionSplit,
    auraApplied,
    auraRemoved,
    summonsCreated: events.summonsCreated,
    supportsCreated: events.supportsCreated,
    attachmentsCreated: events.attachmentsCreated,
    healSelf,
    energyDelta,
    boardDelta,
    diceSpent,
    energySpent: energyDelta === null ? null : Math.max(0, -energyDelta),
    actionsUsed: facts.actionsUsed,
    turnEndedBy: events.declaredEnd ? "declareEnd" : "round-transition",
  }
}

/**
 * 对手角色身上**新增**的元素附着数（快照差分；纯函数）。
 *
 * 输入是两侧的 oppAuras（对手三名角色的 AuraType 数值向量，决策侧投影可见）。
 * 统计「after 有附着且 before 无附着（0 = NONE）」的角色数；向量缺失/长度不一致 ⇒ null
 * （不可判），不补 0。只看新增，不推断反应归属（协议 §4.5）。
 */
/** gross 伤害读数（纯函数；只用 `e` 的 pushPhaseDamageLog 与快照） */
export interface GrossDamageFacts {
  /** 我方来源、对手角色、非治疗、非穿透的伤害合计 */
  damageToOpponent: number
  /** 穿透伤害（单列） */
  piercingDamage: number
  /** 对手总血量净差（对账用） */
  netOppHpDelta: number | null
}

/** 穿透伤害的 DamageType 数值（`DamageType.PIERCING = 8`；core 枚举，不引入 core 依赖） */
export const PIERCING_DAMAGE_TYPE = 8

/**
 * gross 伤害（t13 R2，选项 b 的替代口径）：从 `e` 的 `pushPhaseDamageLog` 逐条累加，
 * 条件 = **我方来源**（`source.id ∈ selfOwnerIds`）× **对手角色目标**（`target.id ∈ oppCharacterIds`）
 * × **非治疗**（无 `healKind`）× **非穿透**（`type !== 8`）；穿透伤害单列到 `piercingDamage`。
 *
 * 与快照净差的关系：`netOppHpDelta = before.oppTotalHp − after.oppTotalHp` 是**净**读数（含对手
 * 治疗与溢出封顶），只作对账；不用它冒充「我方总伤害」。
 *
 * 归因不可得（快照缺实体 id 向量 / 事件缺 source/target/type/value）⇒ 返回 `null`
 * （不可判，不补 0）。
 */
export function grossDamageOf(
  window: DecisionValueWindow,
  side: 0 | 1,
  before: DecisionValueSideFacts,
  after: DecisionValueSideFacts,
): GrossDamageFacts | null {
  const selfIds = before.selfOwnerIds
  const oppIds = before.oppCharacterIds
  if (!Array.isArray(selfIds) || !Array.isArray(oppIds)) return null
  const selfSet = new Set(selfIds)
  const oppSet = new Set(oppIds)
  let damage = 0
  let piercing = 0
  for (const m of window.mutations) {
    if (m.type !== "pushPhaseDamageLog") continue
    const info = m.damageEvent?.damageInfo
    if (info === undefined) continue
    if (isHealInfo(info)) continue
    const sourceId = info.source?.id
    const targetId = info.target?.id
    const damageType = (info as { type?: number }).type
    const value = info.value
    if (typeof sourceId !== "number" || typeof targetId !== "number") return null
    if (typeof damageType !== "number" || typeof value !== "number") return null
    if (!oppSet.has(targetId)) continue
    if (!selfSet.has(sourceId)) continue
    if (damageType === PIERCING_DAMAGE_TYPE) piercing += value
    else damage += value
  }
  const netOppHpDelta = before.oppTotalHp === null || after.oppTotalHp === null
    ? null
    : before.oppTotalHp - after.oppTotalHp
  return { damageToOpponent: damage, piercingDamage: piercing, netOppHpDelta }
}
export interface AuraChange {
  /** 新增附着数（仅「无附着 → 有附着」） */
  added: number
  /** 移除附着数（仅「有附着 → 无附着」） */
  removed: number
}

/**
 * 对手角色附着向量的窗口变化（纯函数）：新增与移除**分开**计数。
 *
 * 只统计决策前已存在角色序位（向量按引擎角色序对齐）；两侧向量缺失或长度不一致 ⇒ null
 * （不可判，**不得**当 0）。新增可计收益；移除只是附着消失，不自动等于收益（t13 R1）。
 */
export function auraChangeOfSnapshots(
  before: readonly number[] | null | undefined,
  after: readonly number[] | null | undefined,
): AuraChange | null {
  if (!Array.isArray(before) || !Array.isArray(after)) return null
  if (before.length !== after.length) return null
  let added = 0
  let removed = 0
  for (let i = 0; i < after.length; i++) {
    const prev = before[i] ?? 0
    const next = after[i] ?? 0
    if (prev === 0 && next !== 0) added++
    else if (prev !== 0 && next === 0) removed++
  }
  return { added, removed }
}

/**
 * 是否存在**可测的**受益分项。
 *
 * 口径（t13 R1）：受益只看可测分项——伤害（gross，不含穿透）、穿透伤害（单列但仍算受益，
 * 因为它真实减少对手 HP）、附着（快照新增）、召唤物/支援/附着物、治疗、充能。
 * `reactionDamage` 只有 EM 通道能给，拿不到时为 null，**不参与**判据（缺失不构成 partial）。
 */
function benefitNonZero(c: SequenceComponents): boolean {
  return (c.damageToOpponent ?? 0) > 0
    || (c.piercingDamage ?? 0) > 0
    || (c.reactionDamage ?? 0) > 0
    || (c.auraApplied ?? 0) > 0
    || (c.summonsCreated ?? 0) > 0
    || (c.supportsCreated ?? 0) > 0
    || (c.attachmentsCreated ?? 0) > 0
    || (c.healSelf ?? 0) > 0
    || (c.energyDelta ?? 0) > 0
}

/**
 * 一条动作序列 → 实例（协议 §4.5：本读数是**测量**，不做价值判断；无合法例外）。
 *
 * `not_observed` = 序列结算完成且全部分项为 0（读数，不是「打法错了」）。
 * 只要任何一个受益分项不可判（`null`）⇒ `undecidable/partial-item`，绝不合成 0。
 */
export function sequenceOutcomeOf(facts: SequenceFacts): DecisionValueInstance {
  const evidence: DecisionValueEvidenceSource[] = ["trace", "e", "snapshot"]
  const id = instanceIdOf(facts.run, facts.game, facts.side, "sequenceOutcome", facts.seqs)
  const base = {
    readout: "sequenceOutcome" as const,
    run: facts.run,
    game: facts.game,
    side: facts.side,
    seq: facts.seqs[0] ?? 0,
    attribution: facts.attribution,
  }
  if (facts.window === null) {
    return {
      ...base,
      instanceId: id,
      state: "missing",
      reasonCode: "field-absent",
      witness: { seqs: facts.seqs, why: "no window for this sequence" },
      denominatorClass: "outer-only",
      evidenceSources: evidence,
      exception: "none",
      note: "无窗口：不参与序列收益统计",
    }
  }
  const components = sequenceComponentsOf(facts)
  // t9 F2：把序列种类写进 witness，聚合侧（section/报告）据此按 kind 分组或过滤，
  // 禁止把 switchCombo 行与 turn 行相加（两者共享回合末窗口，会重复计同一批结算）。
  const witness = {
    ...components,
    seqs: facts.seqs,
    round: facts.round,
    kind: facts.kind ?? "turn",
    emChannel: facts.window.emChannel,
  }
  // 可判性（t13 R1）：
  // - **主可测项**：gross 伤害、召唤物、治疗；
  // - **附着也是受益判据**：快照缺失时 auraApplied/auraRemoved 为 null，不得当 0
  //   ⇒ 整行记 undecidable/partial-item（不是 not_observed）；
  // - reactionDamage 只是可选拆分，缺失不影响可判性。
  const judgeable = components.damageToOpponent !== null
    && components.summonsCreated !== null
    && components.healSelf !== null
    && components.auraApplied !== null
    && components.auraRemoved !== null
  if (!judgeable) {
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: "partial-item",
      witness,
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "存在不可判分项：不合成 0，也不做价值判断",
    }
  }
  return {
    ...base,
    instanceId: id,
    state: benefitNonZero(components) ? "observed" : "not_observed",
    reasonCode: "ok",
    witness,
    denominatorClass: "inner",
    evidenceSources: evidence,
    exception: "none",
  }
}

// ── 读数 ⑤：routeOpportunity（协议 §4.6；路线结算在 decision-value-routes.ts）──

/** 路线比较结论（B 层产出；本读数只把它翻成三态） */
export type RouteComparisonVerdict = "advantage" | "disadvantage" | "incomparable" | "no-alternative" | "undecidable"

export interface RouteComparisonForReadout {
  run: string
  game: string
  side: 0 | 1
  seq: number
  verdict: RouteComparisonVerdict
  /** 实际路线与候选路线的（伤害 + 反应伤害）差；不可比/不可算 ⇒ null */
  damageDelta: number | null
  /** 不可比的理由（`incomparable-actionright` / 截断 / 随机分支…） */
  reason?: string
  /** 候选路线的 `settlementStatus` 计数（witness 用） */
  witness: Record<string, unknown>
}

/**
 * 路线比较 → 实例（协议 §4.6）。
 *
 * - `advantage`（候选 > 实际）/ `disadvantage`（候选 ≤ 实际且可算）都算 `observed`：
 *   本读数的「兑现」= 该点**存在可比较的候选路线**（协议 §3.1 的 observed 定义）。
 * - 所有候选都 `infeasible` ⇒ `not_observed`（该点没有可替代路线，机会成本为 0）。
 * - 截断 / 随机分支不可解析 / 信息不足 ⇒ `undecidable` + 理由码，**不得返回零差**。
 *
 * **用途边界（t3 finding 的落法）**：`R-actual` 只取该决策点的实际动作一拍，而候选模板
 * 可以走到 2–3 拍，行动权不同即 `incomparable`。因此本读数**不能**用来判定「路线优劣」，
 * 也不能在最终报告里声称「某条路线收益更高」；它只回答「该点是否存在可比较的候选路线」，
 * 两侧分项与差值只作并列读数。该边界逐实例写进 witness（`usage` 字段）。
 */
export const ROUTE_READOUT_ONLY_USAGE = "readout-only-not-route-superiority" as const

/**
 * 兼容别名（与 `ROUTE_READOUT_ONLY_USAGE` **同一个值**）：路线读数只能作并列读数，
 * 不得用于「某条路线收益更高」的结论。
 */
export const ROUTE_OPPORTUNITY_USAGE = ROUTE_READOUT_ONLY_USAGE

export function routeOpportunityOf(
  input: RouteComparisonForReadout,
  attribution: DecisionValueAttribution,
): DecisionValueInstance {
  const id = instanceIdOf(input.run, input.game, input.side, "routeOpportunity", [input.seq])
  const base = {
    readout: "routeOpportunity" as const,
    run: input.run,
    game: input.game,
    side: input.side,
    seq: input.seq,
    attribution,
  }
  const evidence: DecisionValueEvidenceSource[] = ["trace", "engine", "snapshot"]
  if (input.verdict === "no-alternative") {
    return {
      ...base,
      instanceId: id,
      state: "not_observed",
      reasonCode: "ok",
      witness: { ...input.witness, damageDelta: null, usage: ROUTE_OPPORTUNITY_USAGE },
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
      note: "全部候选路线 infeasible：机会成本为 0（不是「零差」）",
    }
  }
  if (input.verdict === "undecidable") {
    const reason = (input.reason ?? "truncated") as DecisionValueReasonCode
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: DECISION_VALUE_REASON_CODES.includes(reason) ? reason : "truncated",
      witness: { ...input.witness, damageDelta: null, usage: ROUTE_OPPORTUNITY_USAGE },
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: "none",
    }
  }
  if (input.verdict === "incomparable") {
    return {
      ...base,
      instanceId: id,
      state: "undecidable",
      reasonCode: input.reason === "equal-damage" ? "equal-damage" : "incomparable-actionright",
      witness: { ...input.witness, damageDelta: input.damageDelta, reason: input.reason ?? "incomparable", usage: ROUTE_OPPORTUNITY_USAGE },
      denominatorClass: "inner",
      evidenceSources: evidence,
      exception: input.reason ?? "incomparable",
      note: "候选路线不可比（行动权/截断）：不参与占优判定，分项仍列在 witness",
    }
  }
  return {
    ...base,
    instanceId: id,
    state: "observed",
    reasonCode: "ok",
    witness: { ...input.witness, damageDelta: input.damageDelta, verdict: input.verdict, usage: ROUTE_OPPORTUNITY_USAGE },
    denominatorClass: "inner",
    evidenceSources: evidence,
    exception: "none",
  }
}

// ── 聚合与分母（协议 §4.7）───────────────────────────────────────────────

export interface ReadoutDenominators {
  readout: DecisionValueReadout
  /** 外层分母（该读数「合法实例总数」：可判 + 不可判 + 缺失） */
  eligibleOuter: number
  /** 内层分母（可判定面：`denominatorClass === "inner"`） */
  eligibleInner: number
  observed: number
  notObserved: number
  undecidable: number
  missing: number
  /** `notObserved / (observed + notObserved)`；分母为 0 ⇒ null（不是 0） */
  rate: number | null
  /** `undecidable / eligibleOuter`；外层为 0 ⇒ null */
  undecidableShare: number | null
  /** `eligibleInner / eligibleOuter`；外层为 0 ⇒ null */
  coverage: number | null
  undecidableReasons: Record<string, number>
  /** 逐层分解（协议 §6.2：只有合计没有分层视为实现未完成） */
  byLayer: Record<string, { eligibleOuter: number; eligibleInner: number; observed: number; notObserved: number; undecidable: number; missing: number }>
  /**
   * 本批**未能对齐到 state-log 暂停点的 `method=action` 条目数**（t3 finding：此前这类点被
   * 静默丢掉，外层分母因此只是下界）。
   *
   * 口径：只计数，不进任何分子分母——它不在可判定面里，也不是 `missing` 实例（没有字段可
   * 填、连状态都没有）。报告必须与 `eligibleOuter` 并列读：真实外层分母 ≥ `eligibleOuter`
   * + `unalignedActionPoints`，因此任何「浪费率」在未对齐点较多时都只是**下界读数**。
   */
  unalignedActionPoints: number
  /**
   * 逐序列种类的分组读数（**只对 `sequenceOutcome` 产出**）。
   *
   * `turn` 行 = 主口径（与上面的 totals 一致）；`switchCombo` 行 = 显式换人组合的独立分组。
   * `includedInTotals` 逐组标明是否进 totals：**switchCombo 恒为 false**，禁止把两组相加
   * （两组共享回合末窗口，见协议 §15.1；t11 P1）。
   */
  byKind?: Record<string, {
    eligibleInner: number
    observed: number
    notObserved: number
    undecidable: number
    missing: number
    rate: number | null
    includedInTotals: boolean
  }>
}

export interface DecisionValueOuterCounts {
  /** 读数 → 外层分母（IO 层数出来的合法决策点/序列数；含未出实例的点） */
  [readout: string]: number
}

/**
 * 逐读数分母汇总（纯函数）。
 *
 * 三条硬口径：
 * - `rate` 的分母 = `observed + notObserved`（**`undecidable` 与 `missing` 不进**）；
 * - `coverage` = 内层 / 外层；`undecidableShare` = 不可判 / 外层；
 * - 汇聚只加计数、后算比率（不得先算比率再加总）。
 */
export function summarizeDecisionValue(
  instances: readonly DecisionValueInstance[],
  outerCounts: DecisionValueOuterCounts = {},
  opts: { unalignedActionPoints?: number } = {},
): ReadoutDenominators[] {
  // 保留键：IO 层把未对齐计数塞进 outerCounts，调用方无需改签名即可带进 denominators。
  const reserved = Number(outerCounts.__unalignedActionPoints ?? 0)
  const unalignedActionPoints = Math.max(
    0,
    Math.trunc(opts.unalignedActionPoints ?? (Number.isFinite(reserved) ? reserved : 0)),
  )
  return DECISION_VALUE_READOUTS.map((readout) => {
    // P1（t11）：`sequenceOutcome` 的主口径只看 `witness.kind = "turn"` 的整回合序列。
    // `switchCombo` 行与整回合行共享回合末窗口，进主分母会把同一段结算重复计入
    // （协议 §15.1）。组合行仍保留为独立实例与独立分组（`byKind`），但**不进**任何合计。
    const sequenceRows = instances.filter((i) => i.readout === "sequenceOutcome")
    const kindOf = (i: DecisionValueInstance): string =>
      typeof i.witness["kind"] === "string" ? (i.witness["kind"] as string) : "turn"
    const rows = readout === "sequenceOutcome"
      ? sequenceRows.filter((i) => kindOf(i) === "turn")
      : instances.filter((i) => i.readout === readout)
    const observed = rows.filter((i) => i.state === "observed").length
    const notObserved = rows.filter((i) => i.state === "not_observed").length
    const undecidable = rows.filter((i) => i.state === "undecidable").length
    const missing = rows.filter((i) => i.state === "missing").length
    const eligibleInner = rows.filter((i) => i.denominatorClass === "inner").length
    const outerDeclared = outerCounts[readout]
    const eligibleOuter = Math.max(outerDeclared ?? 0, rows.length)
    const decided = observed + notObserved
    const reasons: Record<string, number> = {}
    for (const row of rows) {
      if (row.state !== "undecidable") continue
      reasons[row.reasonCode] = (reasons[row.reasonCode] ?? 0) + 1
    }
    const byLayer: ReadoutDenominators["byLayer"] = {}
    for (const row of rows) {
      const key = layerKeyOf(row.attribution)
      const cell = byLayer[key] ?? { eligibleOuter: 0, eligibleInner: 0, observed: 0, notObserved: 0, undecidable: 0, missing: 0 }
      cell.eligibleOuter++
      if (row.denominatorClass === "inner") cell.eligibleInner++
      if (row.state === "observed") cell.observed++
      else if (row.state === "not_observed") cell.notObserved++
      else if (row.state === "undecidable") cell.undecidable++
      else cell.missing++
      byLayer[key] = cell
    }
    let byKind: ReadoutDenominators["byKind"]
    if (readout === "sequenceOutcome") {
      const groups: NonNullable<ReadoutDenominators["byKind"]> = {}
      for (const row of sequenceRows) {
        const kind = kindOf(row)
        const cell = groups[kind] ?? {
          eligibleInner: 0,
          observed: 0,
          notObserved: 0,
          undecidable: 0,
          missing: 0,
          rate: null,
          includedInTotals: kind === "turn",
        }
        if (row.denominatorClass === "inner") cell.eligibleInner++
        if (row.state === "observed") cell.observed++
        else if (row.state === "not_observed") cell.notObserved++
        else if (row.state === "undecidable") cell.undecidable++
        else cell.missing++
        groups[kind] = cell
      }
      for (const cell of Object.values(groups)) {
        const decidedGroup = cell.observed + cell.notObserved
        cell.rate = decidedGroup === 0 ? null : cell.notObserved / decidedGroup
      }
      byKind = groups
    }
    return {
      readout,
      eligibleOuter,
      eligibleInner,
      observed,
      notObserved,
      undecidable,
      missing,
      ...(byKind !== undefined ? { byKind } : {}),
      rate: decided === 0 ? null : notObserved / decided,
      undecidableShare: eligibleOuter === 0 ? null : undecidable / eligibleOuter,
      coverage: eligibleOuter === 0 ? null : eligibleInner / eligibleOuter,
      undecidableReasons: reasons,
      byLayer,
      unalignedActionPoints,
    }
  })
}

/** 逐实例报告形状（`process-readouts/<cell>/instances.json`；schema 版本进产物，便于审查者比对） */
export interface DecisionValueReport {
  schema: "gi-agent.decision-value/1"
  cell: string | null
  arm: string | null
  side: 0 | 1
  runDirs: string[]
  instances: DecisionValueInstance[]
  denominators: ReadoutDenominators[]
  /** 外层分母来源说明（哪些点没出实例：`not-in-inner-denominator` / `method-not-action` …） */
  outerCounts: DecisionValueOuterCounts
  warnings: string[]
}

export const DECISION_VALUE_SCHEMA = "gi-agent.decision-value/1" as const

/** 单条实例的一行人读形态（CLI/报告共用；顺序 = 可追溯字段） */
export function formatDecisionValueInstance(instance: DecisionValueInstance): string {
  const a = instance.attribution
  const layer = a.layer === null ? "-" : a.layer === "single" ? `single:${a.layerLabel ?? "?"}` : a.layer
  const parts = [
    instance.instanceId,
    instance.state,
    instance.reasonCode,
    `layer=${layer}`,
    `rule=${a.ruleKey ?? "-"}`,
    `prio=${a.priority ?? "-"}`,
    `seq=[${a.seq.join(",")}]`,
    `denom=${instance.denominatorClass}`,
    `src=${instance.evidenceSources.join("+")}`,
    `witness=${JSON.stringify(instance.witness)}`,
  ]
  if (instance.note !== undefined) parts.push(`note=${instance.note}`)
  return parts.join(" | ")
}
