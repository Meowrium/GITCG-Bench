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
 * opening-outcome — **opening 结局读数器（L0，描述层）纯函数**
 * （设计 = `output/laixiao-vs-shuizao-20260921/OPENING-EVIDENCE-DESIGN.md` §3.1）。
 *
 * 一句话：把一局对局的「开局三节（chooseActive / mulligan / reroll）」的**机械后果**
 * 从既有产物里读出来——它只描述"发生了什么"，**不判方向、不判强度**
 * （`# Opening probe` 段里那一行 NOTE 就是这条边界）。
 *
 * 数据源（两条腿，见 `basis` 字段）：
 * 1. **`mutations`（首选）**：`game_state_log.json` 的 `log[k].e` = 「上一条目 → 本条目」的
 *    变异增量（core `log.ts` 的 `e: entry.mutations`；本读数器是这条一直无消费方的流
 *    的第一个真实消费者）。`modifyEntityVar(varName="health")` 只给**结果值**不给差值
 *    ⇒ 维护 `lastHealth` 运行表算差值；**必须用初始状态预置 `lastHealth`**，否则每个角色的
 *    首次掉血会因 `prev === undefined` 被漏计（设计 §3.1 实现要点 2 的实测踩坑）。
 *    一条变异批归属的回合 = 该批**之后**那个快照的 `roundNumber`（`e` 的语义决定）。
 * 2. **`snapshot-diff`（回落）**：旧 run（2026-09-05 前）`e` 恒为空数组 ⇒ 用相邻快照的
 *    角色血量差分（只数**下降**，与变异腿的 direction=decrease 同口径）。
 *
 * 只读、纯函数、零 IO（run 目录读取在 `cli/opening-outcome-io.ts`）。
 * 端点定义与方向预注册在 `opening-probe.ts`（判定层）；本模块**不含任何判定词汇**。
 */

/** opening 三节（与 `plan-patch.ts` 的 `PatchOpeningSection` 同名同序） */
export type OpeningSectionName = "chooseActive" | "mulligan" | "reroll"

/** 掉血归因的数据来源（`none` = 没有任何快照/变异可用） */
export type OpeningOutcomeBasis = "mutations" | "snapshot-diff" | "none"

/** 快照里的角色（结构子集；来源 = 反序列化后的 core GameState） */
export interface OpeningOutcomeCharacterState {
  id: number
  defId: number
  health: number
  alive: number
  /**
   * 角色能量 / 能量上限（core `CharacterState.variables.energy` / `maxEnergy`）。
   * 旧合成输入可缺省 ⇒ 视为"无能量读数"（`energyAtRoundEnd` 落 null），**不补 0**。
   */
  energy?: number
  maxEnergy?: number
  /**
   * 角色身上装备/附着实体的 definition id（如武器 311303）。
   * 旧合成输入可缺省 ⇒ 视为"无可读装备"；**不参与**任何旧端点。
   */
  entityDefIds?: readonly number[]
}

/** 一条"本回合已使用技能"记录（core `PlayerState.roundSkillLog` 的逐角色展开） */
export interface OpeningOutcomeSkillUse {
  /** 施放者角色 definition id */
  defId: number
  skillIds: readonly number[]
}

/** 快照里的玩家（结构子集） */
export interface OpeningOutcomePlayerState {
  who: number
  activeCharacterId: number | null
  dice: readonly number[]
  characters: readonly OpeningOutcomeCharacterState[]
  /** 手牌 defId（判 `keptCardsPlayedR1` 的"留牌"集合用；视角侧可见，对手侧可能为 0） */
  handDefIds: readonly number[]
  /**
   * 战斗状态（core `combatStatuses`）的 definition id——判"重华叠霜领域在 R3 开场仍在"。
   * 旧合成输入可缺省 ⇒ 视为空。
   */
  combatStatusDefIds?: readonly number[]
  /**
   * 本回合已使用技能（core `roundSkillLog`）——只作机制事实读数（回合内是否开 E / 开大）。
   * 旧合成输入可缺省 ⇒ 视为无技能记录。
   */
  roundSkillLog?: readonly OpeningOutcomeSkillUse[]
}

/** 一个状态快照（结构子集） */
export interface OpeningOutcomeSnapshot {
  roundNumber: number
  phase: string
  players: readonly OpeningOutcomePlayerState[]
}

/**
 * 一条已解引用的变异（结构子集）。只消费三类事件：
 * - `modifyEntityVar(varName="health")`：`entityId` + `health` = 该实体本次变异**之后**的血量；
 * - `pushRoundSkillLog`：`callerDefId` + `skillId` = 该回合某角色施放的技能；
 * - `pushPhaseDamageLog` / `pushPhaseReactionLog`：伤害/反应的来源、目标与数值。
 * 其余字段一律不消费；新字段全部可选 ⇒ **旧输入逐字节兼容**。
 */
export interface OpeningOutcomeMutation {
  type: string
  varName?: string | null
  entityId?: number | null
  health?: number | null
  /** `pushRoundSkillLog.caller.definition.id`（施放者角色 defId） */
  callerDefId?: number | null
  /** `pushRoundSkillLog.caller.id`（施放者角色实体 id；用于按当时快照判归属侧） */
  callerId?: number | null
  /** `pushRoundSkillLog.skillId` */
  skillId?: number | null
  /** `pushPhaseDamageLog.damageEvent.sourceWho` */
  damageSourceWho?: number | null
  /** `pushPhaseDamageLog.damageEvent.targetWho` */
  damageTargetWho?: number | null
  /** `pushPhaseDamageLog.damageEvent.damageInfo.value` */
  damageValue?: number | null
  /** `pushPhaseDamageLog.damageEvent.damageInfo.source.definition.id`（伤害来源角色 defId） */
  damageSourceDefId?: number | null
  /** `pushPhaseDamageLog.damageEvent.damageInfo.via.caller.definition.id` */
  damageViaCallerDefId?: number | null
  /** `pushPhaseReactionLog.reactionEvent.reactionInfo.type`（`ReactionType` 数值；106 = 冻结） */
  reactionType?: number | null
  /** `pushPhaseReactionLog.reactionEvent.reactionInfo.target.id`（角色实体 id） */
  reactionTargetId?: number | null
}

/**
 * 本批人类假设涉及的**牌面 id**（A/B 旧读数的兼容剖面；只描述、不判定）。
 *
 * ⚠️ **不是机制事实层的运行前提**（P1-6）：通用事实层
 * （`OpeningMechanicFacts` / `openingMechanicFactsOf`）不读本常量，换牌组照常工作；
 * 本常量只用于把旧命名端点（`chongyunEInR2` 等）从通用事实投影回来，保住既有
 * A/B 读数逐字节可比。新端点请改用 `deriveOpeningMechanicSpec` +
 * `skillUseCountOf` / `equipmentAttachedBeforeRoundOf` / `reactionCountOf` /
 * `combatStatusAtRoundStartOf` / `damageThroughRoundOf` 这些通用量。
 *
 * - 重云 `1104` / 重华叠霜（元素战技）`11042`；领域战斗状态 `111041`（无天赋）/ `111042`（吐纳真定）。
 * - 早柚 `1507` / 狼的末路 `311303`（双手剑武器，装备实体挂在角色 `entities` 上）。
 * - 夜兰 `1209` / 渊图玲珑骰（元素爆发）`12093`。
 * - 冻结反应 = `ReactionType.FROZEN` = `106`。
 */
export const OPENING_MECHANIC_IDS = {
  chongyun: { characterDefId: 1104, elementalSkillId: 11042 },
  sayu: { characterDefId: 1507, wolfsGravestoneDefId: 311303 },
  yelan: { characterDefId: 1209, burstSkillId: 12093 },
  chonghuaFrostFieldDefIds: [111041, 111042],
  frozenReactionType: 106,
} as const

/**
 * 爆发读数目标（P0-3，2026-11-03）：**通用**参数化的"充能—开大"坐标，不写死任何
 * 角色/技能 id。由调用方从计划自身的爆发规则派生（见 `burstTargetOfPlan`），或显式
 * 传入。缺省（null）⇒ `energyAtRoundEnd` 为空对象、`burstRound` 为 null（无读数，
 * **不是** 0）。
 */
export interface OpeningOutcomeBurstTarget {
  /** 爆发角色 definition id（能量读数挂在它身上） */
  characterDefId: number
  /** 爆发技能 definition id（`burstRound` 的判据） */
  burstSkillId: number
}

// ── 机制事实（通用层，P1-6；零硬编码、零判定）────────────────────────────
//
// 目的：把「某角色第 R 回合是否用了某个技能 / 某个装备是否在 R 前装上 / 某种反应
// 是否在窗口内发生」变成**由牌组与卡面数据派生**的查询，而不是写死重云/早柚/夜兰的
// id。事实层只记录真实事件与快照里观察到的东西；换牌组不需要改代码。

/** 一条「本侧角色施放某技能」的聚合事实（按角色 defId × 技能 defId 归组） */
export interface OpeningMechanicSkillUseFact {
  characterDefId: number
  skillId: number
  /** 观测窗口内的总次数（全回合） */
  count: number
  /** 首次施放回合；未观测到不会出现在数组里 */
  firstRound: number
  /** 逐回合次数（只含出现过的回合；缺失回合 = 0，由查询函数按窗口求和） */
  byRound: Readonly<Record<number, number>>
}

/** 一条「本侧角色挂了某实体」的事实（武器/圣遗物/天赋/状态等；不区分装备类别） */
export interface OpeningMechanicAttachedEntityFact {
  characterDefId: number
  entityDefId: number
  /** 首次在快照里看到该附着实体的回合（只看 round ≥ 1 的快照） */
  firstRound: number
}

/** 一条反应事实（按反应类型 × 目标归属侧聚合） */
export interface OpeningMechanicReactionFact {
  reactionType: number
  /** 反应目标属于哪一侧：own = 本侧角色被反应；opponent = 本侧对对手角色造成反应 */
  targetSide: "own" | "opponent"
  count: number
  byRound: Readonly<Record<number, number>>
}

/**
 * 一条伤害事实。伤害按「角色归因」分组：`credit = attribution` 表示键 = 召唤物/技能的
 * 施放者角色（`via.caller.definition.id`，缺失时回落伤害来源 defId）；`credit = source`
 * 只在来源 defId 与归因 defId **不同**时补记一条（同一事件不会被同一 defId 计两次）。
 * 查询函数对同一 defId 求和两条腿，等价于旧 `sayuDealtThroughR3` 的
 * `via === 1507 || source === 1507` 口径。
 */
export interface OpeningMechanicDamageFact {
  defId: number
  credit: "attribution" | "source"
  /** 全回合合计（窗口外也记录，查询函数按窗口过滤） */
  total: number
  byRound: Readonly<Record<number, number>>
}

/**
 * 通用机制事实（第二次读数层的**底层观测**；`OpeningMechanicsRow.facts`）。
 *
 * 全部键都来自真实事件/快照：没有出现的角色、技能、装备、反应就是没有记录；
 * 「局没打到该回合」由查询函数按窗口判 `null`（insufficient），**不补 0**。
 * 旧旁档没有本键 ⇒ 读侧按无通用事实处理（旧的命名端点字段不受影响）。
 */
export interface OpeningMechanicFacts {
  /** 该局到达的最高回合（0 = 没有任何快照） */
  maxRound: number
  /**
   * 变异流里**读到**的伤害/反应事件数（不看归属过滤）。用途 = 把「日志里没有事件」
   * 与「有事件但都不是我方的」分开；两者都不该被读成 measured zero。
   */
  damageEventsSeen: number
  reactionEventsSeen: number
  skillUses: readonly OpeningMechanicSkillUseFact[]
  /** 本侧角色身上出现过的附着实体的首见回合（按角色 × 实体去重） */
  attachedEntities: readonly OpeningMechanicAttachedEntityFact[]
  reactions: readonly OpeningMechanicReactionFact[]
  damage: readonly OpeningMechanicDamageFact[]
  /** 每回合**首个快照**里本侧的战斗状态 defId（键 = 回合号；回合未到达 ⇒ 键不出现） */
  combatStatusAtRoundStart: Readonly<Record<number, readonly number[]>>
}

/** 窗口查询（端点层用；`fromRound`/`toRound` 闭区间，1 基） */
export interface OpeningMechanicWindow {
  fromRound: number
  toRound: number
}

/**
 * 纯函数：某窗口在该局是否**可读**（局至少打到 `toRound`）。不可读 = insufficient，
 * 查询函数返回 null；这是「长时程端点跑前声明、缺数据判 insufficient」的底层判据。
 */
export function mechanicWindowReadableOf(facts: OpeningMechanicFacts, window: OpeningMechanicWindow): boolean {
  return facts.maxRound >= window.toRound && window.fromRound >= 1 && window.toRound >= window.fromRound
}

/** 纯函数：窗口不可读时的 insufficient 理由（可读 ⇒ null） */
export function mechanicInsufficientReasonOf(facts: OpeningMechanicFacts, window: OpeningMechanicWindow): string | null {
  if (window.fromRound < 1 || window.toRound < window.fromRound) {
    return `invalid window [R${window.fromRound}, R${window.toRound}]`
  }
  if (facts.maxRound < window.toRound) {
    return `the game never reached round ${window.toRound} (max round ${facts.maxRound}): the [R${window.fromRound}, R${window.toRound}] window is unreadable, not zero`
  }
  return null
}

function sumRounds(byRound: Readonly<Record<number, number>>, window: OpeningMechanicWindow): number {
  let total = 0
  for (let r = window.fromRound; r <= window.toRound; r++) total += byRound[r] ?? 0
  return total
}

// 旧命名端点的兼容投影用**无窗口门**求和：旧实现按「局是否到 R2/R3」单独设 null，
// 而不是要求整个查询窗口可读（例如 freezeR2R3 在只到 R2 的局返回 0，不是 null）。
// 通用查询（上面那些 export）保持严格窗口语义，两者不混用。
function sumSkillUsesUngated(facts: OpeningMechanicFacts, characterDefId: number, skillId: number, fromRound: number, toRound: number): number {
  let total = 0
  for (const fact of facts.skillUses) {
    if (fact.characterDefId !== characterDefId || fact.skillId !== skillId) continue
    total += sumRounds(fact.byRound, { fromRound, toRound })
  }
  return total
}

function sumReactionsUngated(facts: OpeningMechanicFacts, reactionType: number, targetSide: "own" | "opponent", fromRound: number, toRound: number): number {
  let total = 0
  for (const fact of facts.reactions) {
    if (fact.reactionType !== reactionType || fact.targetSide !== targetSide) continue
    total += sumRounds(fact.byRound, { fromRound, toRound })
  }
  return total
}

function sumDamageUngated(facts: OpeningMechanicFacts, defId: number, fromRound: number, toRound: number): number {
  let total = 0
  for (const fact of facts.damage) {
    if (fact.defId !== defId) continue
    total += sumRounds(fact.byRound, { fromRound, toRound })
  }
  return total
}

/**
 * 纯函数：某角色某技能在窗口内的施放次数。
 * 窗口不可读 ⇒ null（insufficient），**不是 0**。
 */
export function skillUseCountOf(
  facts: OpeningMechanicFacts,
  characterDefId: number,
  skillId: number,
  window: OpeningMechanicWindow,
): number | null {
  if (!mechanicWindowReadableOf(facts, window)) return null
  let total = 0
  for (const fact of facts.skillUses) {
    if (fact.characterDefId !== characterDefId || fact.skillId !== skillId) continue
    total += sumRounds(fact.byRound, window)
  }
  return total
}

/**
 * 纯函数：某角色在 `[1, beforeRound - 1]` 内是否装过某附着实体（1/0）。
 * 窗口不可读（局未打到 `beforeRound - 1`）⇒ null；`beforeRound <= 1` 是空窗口，
 * 按「没有窗口可读」返回 null（调用方应改用快照直接读数）。
 */
export function equipmentAttachedBeforeRoundOf(
  facts: OpeningMechanicFacts,
  characterDefId: number,
  entityDefId: number,
  beforeRound: number,
): number | null {
  if (beforeRound <= 1) return null
  const window = { fromRound: 1, toRound: beforeRound - 1 }
  if (!mechanicWindowReadableOf(facts, window)) return null
  return facts.attachedEntities.some((f) => f.characterDefId === characterDefId && f.entityDefId === entityDefId && f.firstRound >= 1 && f.firstRound <= window.toRound) ? 1 : 0
}

/**
 * 纯函数：某反应类型打在某一侧角色上的窗口内次数。
 * 窗口不可读 ⇒ null（insufficient）。
 */
export function reactionCountOf(
  facts: OpeningMechanicFacts,
  reactionType: number,
  targetSide: "own" | "opponent",
  window: OpeningMechanicWindow,
): number | null {
  if (!mechanicWindowReadableOf(facts, window)) return null
  let total = 0
  for (const fact of facts.reactions) {
    if (fact.reactionType !== reactionType || fact.targetSide !== targetSide) continue
    total += sumRounds(fact.byRound, window)
  }
  return total
}

/**
 * 纯函数：某回合**首个快照**里本侧是否带着某战斗状态（1/0）。
 * 该回合不可读 ⇒ null（insufficient）。
 */
export function combatStatusAtRoundStartOf(
  facts: OpeningMechanicFacts,
  combatStatusDefId: number,
  round: number,
): number | null {
  if (round < 1 || facts.maxRound < round) return null
  const statuses = facts.combatStatusAtRoundStart[round]
  if (statuses === undefined) return null
  return statuses.includes(combatStatusDefId) ? 1 : 0
}

/**
 * 纯函数：某角色（伤害归因或来源 defId）在窗口内对对手角色造成的伤害事件值和。
 * 窗口不可读 ⇒ null（insufficient）。
 */
export function damageThroughRoundOf(
  facts: OpeningMechanicFacts,
  defId: number,
  window: OpeningMechanicWindow,
): number | null {
  if (!mechanicWindowReadableOf(facts, window)) return null
  let total = 0
  for (const fact of facts.damage) {
    if (fact.defId !== defId) continue
    total += sumRounds(fact.byRound, window)
  }
  return total
}

/**
 * 机制事实读数（第二次读数层；**全部是描述量、零判定词汇**）。
 *
 * 回合归因口径（与旧端点分开、各自自证）：
 * - `dealtThroughR3` / `dealtByRound` 沿用 `dealtR1` 的**批归属回合**口径
 *   （一批变异归属该批之后那个快照的 `roundNumber`）⇒ `dealtR1` 与
 *   `dealtThroughR3` 可逐项相加核对，旧读数不变；
 * - 技能/反应是**相位内离散事件**，用 `stepRound` 在批内的位置精确归回合
 *   （`mutationRoundsOf`）：`stepRound` 之后的变异属于新回合。
 *
 * 不可读 = `null`（局在窗口出现前就结束），**不是 0**：配对时会被剔除并计数，
 * 不把"没打到 R3"当成"R3 机制没发生"。
 */
export interface OpeningMechanicsRow {
  /** 对对手角色的累计生命下降（R1..R3；批归属回合口径，游戏更短则只累计实际回合） */
  dealtThroughR3: number
  /** 逐回合（R1/R2/R3，缺失回合 = 0）对对手角色的生命下降——描述列，不是端点 */
  dealtByRound: readonly number[]
  /** 重云在 R2 施放重华叠霜（11042）的次数；局未到 R2 ⇒ null */
  chongyunEInR2: number | null
  /** R3 **首个快照**时己方重华叠霜领域（111041/111042）仍在场（0/1）；局未到 R3 ⇒ null */
  frostFieldAtR3Start: number | null
  /** 早柚在 R1/R2 任一时点装备狼的末路（311303）（0/1） */
  sayuWolfBeforeR3: number
  /** 早柚作为伤害来源、对对手造成的伤害事件值和（R1..R3；伤害事件口径，非血量差分） */
  sayuDealtThroughR3: number
  /** R2–R3 对手角色实际触发冻结反应（106）的次数；局未到 R2 ⇒ null */
  freezeR2R3: number | null
  /** 夜兰在 R1/R2 施放渊图玲珑骰（12093）的次数（"T2 结束前开大"）；局未到 R2 ⇒ null */
  yelanBurstByT2End: number | null
  /**
   * **通用量**（P0-3）：目标爆发角色在每回合**末快照**的能量，键 = 回合号。
   *
   * 口径：
   * - 值 = 该回合最后一个快照里该角色的 `variables.energy`（决策后状态，不是决策时刻）；
   * - 该回合已到达但角色缺席 / 无能量读数 ⇒ `null`（**不补 0**）；
   * - 该回合从未到达 ⇒ 键不出现（无读数；`notes` 另写窗口不可读）；
   * - 未给 `burstTarget` ⇒ 空对象（无读数）。
   *
   * **增量可选键**：本键之前写下的旧产物没有它 ⇒ 读侧按无读数（null）处理，不补 0。
   */
  energyAtRoundEnd?: Readonly<Record<number, number | null>>
  /**
   * **通用量**（P0-3）：目标爆发角色首次施放其爆发技能的回合；未观测到 ⇒ null。
   * 只认**本人侧**的 `pushRoundSkillLog`（caller 归属按批后快照判定），不推断。
   * **增量可选键**：旧产物没有它 ⇒ 读侧按无读数（null）处理。
   */
  burstRound?: number | null
  /**
   * **通用机制事实**（P1-6）：从真实事件/快照读出的、不写死任何角色/技能/装备/反应
   * id 的观测层（见 `OpeningMechanicFacts`）。端点层用它做按牌组派生的查询
   * （`deriveOpeningMechanicSpec` + `skillUseCountOf` 等）。
   *
   * **增量可选键**：旧旁档没有它 ⇒ 读侧按无通用事实处理；本模块新产出恒写。
   */
  facts?: OpeningMechanicFacts
  /** 读数口径备注（哪些窗口不可读 / 哪条腿不可用） */
  notes: readonly string[]
}

/** 读数器输入（一局）——`trace`/`summary` 侧的字段由 IO 层抽取后传进来 */
export interface OpeningOutcomeInput {
  /** 该局实际执舵侧（= trace.side；缺省由 IO 层回落 `--side`） */
  side: 0 | 1
  snapshots: readonly OpeningOutcomeSnapshot[]
  /** 逐快照的变异增量（`mutations[k]` = 生成 `snapshots[k]` 的那一批） */
  mutations: readonly (readonly OpeningOutcomeMutation[])[]
  /** 开局 `chooseActive` 的执行结果（trace `chosen.targetDefId`；不可得 = null） */
  firstActiveDefId: number | null
  /** `mulligan` 换出的牌 defId 列表（trace `switchHands` 的 `chosen.removedDefIds`；不可得 = null） */
  mulliganTossedDefIds: readonly number[] | null
  /** 当前计划 `opening.reroll[].keepElements`（骰面可用率的**口径来源**；缺省 = 仅 omni 可用） */
  rerollKeepElements?: readonly string[]
  /** 第 1 回合打出的牌 defId（trace action 条目按序；`keptCardsPlayedR1` 的分子侧） */
  playedCardDefIdsR1?: readonly number[]
  /** 第 1 回合的 action 决策数（trace；描述列） */
  actionsR1?: number
  winner?: 0 | 1 | null
  rounds?: number | null
  /** 爆发读数目标（P0-3；缺省 = 无 `energyAtRoundEnd` / `burstRound` 读数） */
  burstTarget?: OpeningOutcomeBurstTarget | null
}

/** 一局的 opening 结局读数（全部端点；描述层，无判定） */
export interface OpeningOutcomeRow {
  side: 0 | 1
  /** 开局出战角色的 defId（trace；不可得 = null） */
  firstActiveDefId: number | null
  /** 开局出战角色的实体 id（按 `firstActiveDefId` 在首个快照里定位；定位不到 = null） */
  firstActiveEntityId: number | null
  /** 第 1 回合己方角色掉血总量（变异腿或快照差分腿） */
  hurtR1: number
  /** 第 1 回合对手角色掉血总量（同一归因） */
  dealtR1: number
  /** 第 1 回合末出战角色 HP / defId */
  actHpEndR1: number | null
  actDefEndR1: number | null
  /** 第 1 回合末己方余骰数 / 其中"可用"数（可用 = omni ∪ 计划 keepElements） */
  diceLeftR1: number | null
  diceUsableR1: number | null
  /** 第 1 回合末己方骰面（描述用） */
  diceFacesR1: readonly number[] | null
  /** 首发首次被换下的回合（无 = null） */
  leftFieldRound: number | null
  /** 首发首次被打倒的回合（无 = null） */
  defeatedRound: number | null
  /** 留牌里在第 1 回合实际打出的张数（多重集扣减；换牌未知 = null） */
  keptCardsPlayedR1: number | null
  /** 本局换出的牌 defId（trace switchHands 的 `chosen.removedDefIds`；不可得 = null） */
  mulliganTossedDefIds: readonly number[] | null
  /** 本局换出的牌数（trace 不可得 = null） */
  mulliganTossedCount: number | null
  /** 第 1 回合 action 决策数 */
  actionsR1: number | null
  winner: 0 | 1 | null
  rounds: number | null
  /** 掉血归因走的是哪条腿 */
  basis: OpeningOutcomeBasis
  /** 机制事实（第二次读数层；只描述、无判定；旧端点完全不受影响） */
  mechanics: OpeningMechanicsRow
}

// ── 骰面口径（reroll 端点的"可用"定义）───────────────────────────────

/**
 * core `DiceType`（@gi-tcg/typings）的**名字 ↔ 数值**表。刻意**不 import** typings：
 * 本模块要能在最小合成输入上单测，且 opening.reroll.keepElements 的词表就是这些名字。
 */
export const OPENING_DICE_TYPE_BY_NAME: Readonly<Record<string, number>> = {
  unspecified: 0,
  cryo: 1,
  hydro: 2,
  pyro: 3,
  electro: 4,
  anemo: 5,
  geo: 6,
  dendro: 7,
  omni: 8,
}

/** omni（万能骰）：恒可用 */
export const OPENING_DICE_OMNI = 8

/**
 * 纯函数：骰面是否"可用"。
 * 口径 = omni ∪ 计划 `opening.reroll.keepElements`（**计划自证的"值得留"的面**）——
 * 未给 keepElements 时退化为 omni-only。非法名字忽略（不抛）。
 */
export function diceFaceUsable(face: number, keepElements: readonly string[] = []): boolean {
  if (face === OPENING_DICE_OMNI) return true
  for (const name of keepElements) {
    if (OPENING_DICE_TYPE_BY_NAME[name.trim().toLowerCase()] === face) return true
  }
  return false
}

// ── 内部小工具 ────────────────────────────────────────────────────────

function playersOf(snapshot: OpeningOutcomeSnapshot | undefined): readonly OpeningOutcomePlayerState[] {
  return snapshot === undefined ? [] : snapshot.players
}

function meOf(snapshot: OpeningOutcomeSnapshot | undefined, side: 0 | 1): OpeningOutcomePlayerState | null {
  for (const p of playersOf(snapshot)) {
    if (p.who === side) return p
  }
  // who 缺失的合成输入：按下标回落（与 core 的 players[i].who === i 一致）
  return playersOf(snapshot)[side] ?? null
}

function ownerOf(snapshot: OpeningOutcomeSnapshot, entityId: number): number | null {
  for (const p of playersOf(snapshot)) {
    if (p.characters.some((c) => c.id === entityId)) return p.who
  }
  return null
}

/**
 * 第 1 回合末快照：优先 `phase === "end"` 的第一个，否则 `roundNumber === 1` 的最后一个
 * （口径 = 设计 §3.1 端点表"最后一个 roundNumber===1 的快照（end 优先）"）。
 */
function roundOneEndSnapshot(snapshots: readonly OpeningOutcomeSnapshot[]): OpeningOutcomeSnapshot | null {
  let last: OpeningOutcomeSnapshot | null = null
  for (const s of snapshots) {
    if (s.roundNumber !== 1) continue
    if (s.phase === "end") return s
    last = s
  }
  return last
}

/**
 * 手牌参照快照：**第一个己方手牌非空的快照**。
 *
 * ⚠️ 不能用 `snapshots[0]`：run 目录的首个快照是 `phase=initHands` 的**发牌之前**状态
 * （`hands: []`，实测 8/8）⇒ 若以它当"初始手牌"，留牌多重集恒空、`keptCardsPlayedR1`
 * **恒 0**（本读数器的第二个实测踩坑；第一个是 §3.1 的 `lastHealth` 预置）。
 * 首个非空手牌快照 = 发牌后（5 张），换牌动的是这批牌。
 */
function handSnapshotOf(
  snapshots: readonly OpeningOutcomeSnapshot[],
  side: 0 | 1,
): OpeningOutcomePlayerState | null {
  for (const s of snapshots) {
    const me = meOf(s, side)
    if (me !== null && me.handDefIds.length > 0) return me
  }
  return null
}

/** 多重集扣减：available 里逐个消费 played，返回被覆盖的个数 */
function consumeAgainst(available: Map<number, number>, played: readonly number[]): number {
  let hit = 0
  for (const defId of played) {
    const left = available.get(defId) ?? 0
    if (left <= 0) continue
    available.set(defId, left - 1)
    hit++
  }
  return hit
}

/** 纯函数：手牌 defId 与换出 defId 列表 → 留牌多重集 */
function keptMultisetOf(
  handDefIds: readonly number[],
  tossedDefIds: readonly number[],
): Map<number, number> {
  const kept = new Map<number, number>()
  for (const defId of handDefIds) kept.set(defId, (kept.get(defId) ?? 0) + 1)
  for (const defId of tossedDefIds) {
    const left = kept.get(defId) ?? 0
    if (left <= 0) continue
    kept.set(defId, left - 1)
  }
  return kept
}

/** 掉血累加器（一条腿的中间状态）：逐回合桶，`hurt` = 己方角色掉血、`dealt` = 对手角色掉血 */
interface DamageTally {
  hurt: Map<number, number>
  dealt: Map<number, number>
}

function tallyAdd(map: Map<number, number>, round: number, delta: number): void {
  map.set(round, (map.get(round) ?? 0) + delta)
}

/** 变异腿：逐快照批消费 `modifyEntityVar(health)` 差值（`lastHealth` 预置初始血量） */
function tallyByMutations(input: OpeningOutcomeInput): DamageTally {
  const lastHealth = new Map<number, number>()
  for (const p of playersOf(input.snapshots[0])) {
    for (const c of p.characters) lastHealth.set(c.id, c.health)
  }
  const tally: DamageTally = { hurt: new Map(), dealt: new Map() }
  input.snapshots.forEach((snapshot, k) => {
    for (const mut of input.mutations[k] ?? []) {
      if (mut.type !== "modifyEntityVar" || mut.varName !== "health") continue
      const id = mut.entityId
      const now = mut.health
      if (id === null || id === undefined || typeof now !== "number") continue
      const prev = lastHealth.get(id)
      lastHealth.set(id, now)
      if (prev === undefined) continue
      const delta = prev - now
      if (delta <= 0) continue
      // 回合归属沿用旧口径：该批变异归属**之后那个快照**的 roundNumber（dealtR1 逐字节不变）
      const who = ownerOf(snapshot, id)
      if (who === null) continue
      if (who === input.side) tallyAdd(tally.hurt, snapshot.roundNumber, delta)
      else tallyAdd(tally.dealt, snapshot.roundNumber, delta)
    }
  })
  return tally
}

/** 快照差分腿：相邻快照的逐角色血量下降（本批归属**后一个**快照，与变异腿同口径） */
function tallyBySnapshotDiff(input: OpeningOutcomeInput): DamageTally {
  const tally: DamageTally = { hurt: new Map(), dealt: new Map() }
  let prev = input.snapshots[0]
  if (prev === undefined) return tally
  for (let k = 1; k < input.snapshots.length; k++) {
    const cur = input.snapshots[k] as OpeningOutcomeSnapshot
    const prevHealth = new Map<number, { health: number; who: number }>()
    for (const p of playersOf(prev)) {
      for (const c of p.characters) prevHealth.set(c.id, { health: c.health, who: p.who })
    }
    for (const p of playersOf(cur)) {
      for (const c of p.characters) {
        const before = prevHealth.get(c.id)
        if (before === undefined) continue
        const delta = before.health - c.health
        if (delta <= 0) continue
        // 归属按**当时**的所有者（角色不换主人；用 cur 的 p.who 与 before 交叉核对）
        const who = p.who === before.who ? p.who : before.who
        if (who === input.side) tallyAdd(tally.hurt, cur.roundNumber, delta)
        else tallyAdd(tally.dealt, cur.roundNumber, delta)
      }
    }
    prev = cur
  }
  return tally
}

// ── 机制事实（第二次读数层；只描述、零判定）─────────────────────────────

/**
 * 纯函数：变异流逐条回合归属（`stepRound` 之后的变异属于**新**回合）。
 *
 * 只用于**相位内离散事件**（技能施放 / 反应触发）：这些事件落在某个相位里，
 * 同批若以 `stepRound` 收尾，则 `stepRound` 之前的属于旧回合。伤害血量读数
 * 不走这条（沿用 `dealtR1` 的批归属口径，见 `tallyByMutations` 注释）。
 */
export function mutationRoundsOf(
  snapshots: readonly OpeningOutcomeSnapshot[],
  mutations: readonly (readonly OpeningOutcomeMutation[])[],
): number[][] {
  const out: number[][] = []
  const lastRound = snapshots.length === 0 ? 0 : snapshots[snapshots.length - 1]!.roundNumber
  for (let k = 0; k < mutations.length; k++) {
    const batch = mutations[k] ?? []
    let stepRounds = 0
    for (const m of batch) if (m.type === "stepRound") stepRounds++
    const after = snapshots[k]?.roundNumber ?? lastRound
    let round = after - stepRounds
    const rounds: number[] = []
    for (const m of batch) {
      if (m.type === "stepRound") {
        round += 1
        rounds.push(round)
        continue
      }
      rounds.push(round)
    }
    out.push(rounds)
  }
  return out
}

function maxRoundOf(snapshots: readonly OpeningOutcomeSnapshot[]): number {
  let max = 0
  for (const s of snapshots) if (s.roundNumber > max) max = s.roundNumber
  return max
}

/** 纯函数：该局在 `round` 窗口内是否可读（局未打到该回合 ⇒ 机制事实不可读 = null） */
function windowReadable(maxRound: number, round: number): boolean {
  return maxRound >= round
}

/**
 * 纯函数（P0-3）：目标爆发角色逐回合**末快照**的能量。
 *
 * - 只读快照（`variables.energy` 的引擎暴露值），不做任何推算；
 * - 每回合取**最后一个** `roundNumber === r` 的快照（决策后状态）；
 * - 角色缺席 / 旧合成输入无 energy 键 ⇒ `null`（不补 0）；
 * - 回合从未到达 ⇒ 键不出现（无读数）。
 */
export function energyAtRoundEndOf(
  snapshots: readonly OpeningOutcomeSnapshot[],
  side: 0 | 1,
  target: OpeningOutcomeBurstTarget,
): Record<number, number | null> {
  const out: Record<number, number | null> = {}
  const maxRound = maxRoundOf(snapshots)
  for (let r = 1; r <= maxRound; r++) out[r] = null
  for (const s of snapshots) {
    if (s.roundNumber < 1) continue
    const me = meOf(s, side)
    if (me === null) continue
    const ch = me.characters.find((c) => c.defId === target.characterDefId)
    if (ch === undefined) continue
    out[s.roundNumber] = ch.energy ?? null
  }
  return out
}

/**
 * 纯函数（P0-3）：目标爆发角色首次施放爆发技能的回合（只认本人侧、只认真实事件）。
 *
 * 事件 = `pushRoundSkillLog`（caller defId + skillId），回合归属走 `mutationRoundsOf`
 * 的精确口径；归属侧按批后快照的 `ownerOf(caller.id)` 判定（镜像局两侧同角色）。
 * 未观测到 ⇒ null（不是 0）。
 */
export function burstRoundOf(
  input: OpeningOutcomeInput,
  target: OpeningOutcomeBurstTarget,
): number | null {
  const rounds = mutationRoundsOf(input.snapshots, input.mutations)
  let first: number | null = null
  input.mutations.forEach((batch, k) => {
    const batchRounds = rounds[k] ?? []
    batch.forEach((mut, j) => {
      if (mut.type !== "pushRoundSkillLog") return
      if (mut.callerDefId !== target.characterDefId || mut.skillId !== target.burstSkillId) return
      const callerId = mut.callerId ?? null
      const snapshot = input.snapshots[k]
      const owner = callerId === null || snapshot === undefined ? null : ownerOf(snapshot, callerId)
      if (owner !== input.side) return
      const round = batchRounds[j] ?? null
      if (round === null) return
      if (first === null || round < first) first = round
    })
  })
  return first
}

/**
 * 纯函数：一局 → **通用机制事实**（P1-6；不写死任何角色/技能/装备/反应 id）。
 *
 * 只消费真实日志：
 * - 技能 / 反应走 `mutationRoundsOf` 的精确回合归属（`stepRound` 之后属于新回合）；
 * - 伤害沿用 `dealtR1` 的批归属回合口径，且只收本侧→对手角色的事件；
 * - 附着实体与战斗状态取快照首见回合（round ≥ 1）；旧合成输入缺键 ⇒ 不记录。
 *
 * 归属侧一律按批后快照的 `ownerOf` 判（镜像局两侧同角色，不判归属会把对手的
 * 技能/反应算成我方的）。`round` 不裁剪：窗口过滤交给查询函数（`[1, R]` 口径）。
 */
export function openingMechanicFactsOf(input: OpeningOutcomeInput): OpeningMechanicFacts {
  const maxRound = maxRoundOf(input.snapshots)
  const skillUses = new Map<string, { characterDefId: number; skillId: number; count: number; firstRound: number; byRound: Map<number, number> }>()
  const attached = new Map<string, OpeningMechanicAttachedEntityFact>()
  const reactions = new Map<string, { reactionType: number; targetSide: "own" | "opponent"; count: number; byRound: Map<number, number> }>()
  const damage = new Map<string, { defId: number; credit: "attribution" | "source"; total: number; byRound: Map<number, number> }>()
  const combatStatusAtRoundStart: Record<number, number[]> = {}
  let damageEventsSeen = 0
  let reactionEventsSeen = 0

  const bump = (map: Map<number, number>, round: number, value: number): void => {
    map.set(round, (map.get(round) ?? 0) + value)
  }
  const roundRecordOf = (map: Map<number, number>): Record<number, number> => {
    const out: Record<number, number> = {}
    for (const [round, value] of [...map.entries()].sort((a, b) => a[0] - b[0])) out[round] = value
    return out
  }

  // 快照侧：附着实体首见回合 + 每回合首个快照的本侧战斗状态
  for (const s of input.snapshots) {
    if (s.roundNumber < 1) continue
    const me = meOf(s, input.side)
    if (me === null) continue
    if (combatStatusAtRoundStart[s.roundNumber] === undefined) {
      combatStatusAtRoundStart[s.roundNumber] = [...(me.combatStatusDefIds ?? [])]
    }
    for (const c of me.characters) {
      for (const entityDefId of c.entityDefIds ?? []) {
        const key = `${c.defId}:${entityDefId}`
        const prev = attached.get(key)
        if (prev === undefined || s.roundNumber < prev.firstRound) {
          attached.set(key, { characterDefId: c.defId, entityDefId, firstRound: s.roundNumber })
        }
      }
    }
  }

  const rounds = mutationRoundsOf(input.snapshots, input.mutations)
  input.mutations.forEach((batch, k) => {
    const batchRounds = rounds[k] ?? []
    const snapshot = input.snapshots[k]
    batch.forEach((mut, j) => {
      const round = batchRounds[j] ?? 0
      if (mut.type === "pushRoundSkillLog") {
        const callerDefId = mut.callerDefId ?? null
        const skillId = mut.skillId ?? null
        if (callerDefId === null || skillId === null) return
        const callerId = mut.callerId ?? null
        const owner = callerId === null || snapshot === undefined ? null : ownerOf(snapshot, callerId)
        if (owner !== input.side) return
        const key = `${callerDefId}:${skillId}`
        const prev = skillUses.get(key)
        if (prev === undefined) {
          skillUses.set(key, { characterDefId: callerDefId, skillId, count: 1, firstRound: round, byRound: new Map([[round, 1]]) })
        } else {
          prev.count++
          if (round < prev.firstRound) prev.firstRound = round
          bump(prev.byRound, round, 1)
        }
        return
      }
      if (mut.type === "pushPhaseDamageLog") {
        damageEventsSeen++
        const sourceWho = mut.damageSourceWho ?? null
        const targetWho = mut.damageTargetWho ?? null
        const value = mut.damageValue ?? null
        if (sourceWho === null || targetWho === null || value === null) return
        if (sourceWho !== input.side || targetWho === input.side) return
        const sourceDefId = mut.damageSourceDefId ?? null
        const viaDefId = mut.damageViaCallerDefId ?? null
        const attribution = viaDefId ?? sourceDefId
        if (attribution !== null) {
          const key = `${attribution}:attribution`
          const prev = damage.get(key)
          if (prev === undefined) damage.set(key, { defId: attribution, credit: "attribution", total: value, byRound: new Map([[round, value]]) })
          else {
            prev.total += value
            bump(prev.byRound, round, value)
          }
        }
        // 同一事件的来源 defId 与归因 defId 不同 ⇒ 补记来源键（同键不重复记）
        if (sourceDefId !== null && sourceDefId !== attribution) {
          const key = `${sourceDefId}:source`
          const prev = damage.get(key)
          if (prev === undefined) damage.set(key, { defId: sourceDefId, credit: "source", total: value, byRound: new Map([[round, value]]) })
          else {
            prev.total += value
            bump(prev.byRound, round, value)
          }
        }
        return
      }
      if (mut.type === "pushPhaseReactionLog") {
        reactionEventsSeen++
        const reactionType = mut.reactionType ?? null
        const targetId = mut.reactionTargetId ?? null
        if (reactionType === null || targetId === null || snapshot === undefined) return
        const owner = ownerOf(snapshot, targetId)
        if (owner === null) return
        const targetSide: "own" | "opponent" = owner === input.side ? "own" : "opponent"
        const key = `${reactionType}:${targetSide}`
        const prev = reactions.get(key)
        if (prev === undefined) {
          reactions.set(key, { reactionType, targetSide, count: 1, byRound: new Map([[round, 1]]) })
        } else {
          prev.count++
          bump(prev.byRound, round, 1)
        }
      }
    })
  })

  return {
    maxRound,
    damageEventsSeen,
    reactionEventsSeen,
    skillUses: [...skillUses.values()].map((f) => ({
      characterDefId: f.characterDefId,
      skillId: f.skillId,
      count: f.count,
      firstRound: f.firstRound,
      byRound: roundRecordOf(f.byRound),
    })),
    attachedEntities: [...attached.values()].sort((a, b) => a.firstRound - b.firstRound || a.characterDefId - b.characterDefId || a.entityDefId - b.entityDefId),
    reactions: [...reactions.values()].map((f) => ({
      reactionType: f.reactionType,
      targetSide: f.targetSide,
      count: f.count,
      byRound: roundRecordOf(f.byRound),
    })),
    damage: [...damage.values()].map((f) => ({
      defId: f.defId,
      credit: f.credit,
      total: f.total,
      byRound: roundRecordOf(f.byRound),
    })),
    combatStatusAtRoundStart,
  }
}

/**
 * 纯函数：一局 → 机制事实读数。
 *
 * `dealtThroughR3` / `dealtByRound` 复用掉血桶（批次归属回合口径）；旧命名端点
 * （`chongyunEInR2` 等）从通用事实按 `OPENING_MECHANIC_IDS` **兼容剖面**投影，
 * 数值与旧实现逐字节一致；通用量（`facts`）不依赖该剖面。
 */
export function openingMechanicsOf(input: OpeningOutcomeInput, tally: DamageTally): OpeningMechanicsRow {
  const notes: string[] = []
  const facts = openingMechanicFactsOf(input)
  const maxRound = facts.maxRound
  const dealtByRound = [1, 2, 3].map((round) => tally.dealt.get(round) ?? 0)
  const dealtThroughR3 = dealtByRound.reduce((a, b) => a + b, 0)

  // 旧命名端点 = 通用事实 × 兼容剖面（`OPENING_MECHANIC_IDS`）。窗口口径与旧实现一致：
  // 局未到 R2/R3 ⇒ null；sayuWolfBeforeR3 是 R3 前的 0/1（旧实现不按窗口判 null）。
  const legacy = OPENING_MECHANIC_IDS
  const chongyunEInR2 = maxRound >= 2
    ? sumSkillUsesUngated(facts, legacy.chongyun.characterDefId, legacy.chongyun.elementalSkillId, 2, 2)
    : null
  // 旧口径：R3 不可读 ⇒ null；R3 首快照没有本侧玩家 ⇒ null（不是 0）
  const statusesAtR3Start = facts.combatStatusAtRoundStart[3]
  const frostFieldAtR3Start = maxRound < 3 || statusesAtR3Start === undefined
    ? null
    : (statusesAtR3Start.some((defId) => (legacy.chonghuaFrostFieldDefIds as readonly number[]).includes(defId)) ? 1 : 0)
  const sayuWolfBeforeR3 = facts.attachedEntities.some((f) =>
    f.characterDefId === legacy.sayu.characterDefId
    && f.entityDefId === legacy.sayu.wolfsGravestoneDefId
    && f.firstRound >= 1
    && f.firstRound < 3) ? 1 : 0
  const sayuDealtThroughR3 = sumDamageUngated(facts, legacy.sayu.characterDefId, 1, 3)
  const freezeR2R3 = maxRound >= 2
    ? sumReactionsUngated(facts, legacy.frozenReactionType, "opponent", 2, 3)
    : null
  const yelanBurstByT2End = maxRound >= 2
    ? sumSkillUsesUngated(facts, legacy.yelan.characterDefId, legacy.yelan.burstSkillId, 0, 2)
    : null

  const damageEventsRead = facts.damageEventsSeen > 0
  const reactionEventsRead = facts.reactionEventsSeen > 0
  if (!damageEventsRead) {
    notes.push("no damage events in the mutation stream: the damage facts are empty (a lower bound, not a measured zero)")
  }
  if (!reactionEventsRead) {
    notes.push("no reaction events in the mutation stream: reaction reads are 0 only because nothing was logged")
  }
  if (!windowReadable(maxRound, 2)) {
    notes.push(`the game never reached round 2 (max round ${maxRound}): round-2 window facts are null, not 0`)
  }
  if (!windowReadable(maxRound, 3)) {
    notes.push(`the game never reached round 3 (max round ${maxRound}): round-3 window facts are null, not 0`)
  }
  // P0-3：通用爆发读数（无目标 ⇒ 空对象 / null，不补 0）
  const burstTarget = input.burstTarget ?? null
  if (burstTarget === null) {
    notes.push("no burst target was derived or supplied: energyAtRoundEnd is empty and burstRound is null (not 0)")
  } else if (!windowReadable(maxRound, 2)) {
    notes.push(`burst target ${burstTarget.characterDefId}: round-2 energy window unreadable (max round ${maxRound}), not 0`)
  }

  return {
    dealtThroughR3,
    dealtByRound,
    chongyunEInR2,
    frostFieldAtR3Start,
    sayuWolfBeforeR3,
    sayuDealtThroughR3,
    freezeR2R3,
    yelanBurstByT2End,
    energyAtRoundEnd: burstTarget === null ? {} : energyAtRoundEndOf(input.snapshots, input.side, burstTarget),
    burstRound: burstTarget === null ? null : burstRoundOf(input, burstTarget),
    facts,
    notes,
  }
}


// ── 机制端点集的牌组/卡面派生（P1-6；不写死重云/早柚/夜兰）────────────────

/** 卡面事实的**结构子集**（入参可传 `CardFaceTable` 的 `get`；本模块不依赖它） */
export interface OpeningMechanicFaceLike {
  defId: number
  /** character / skill / card / summon / status / combatStatus / attachment / extension */
  kind: string
  /** 仅 kind=skill：normal / elemental / burst / passive / technique */
  skillType?: string
  /** 仅 kind=character：该角色的技能 defId */
  skillIds?: readonly number[]
  /** 打出/触发后生成的实体类别（attachment = 装备/附着实体的来源） */
  creates?: readonly string[]
  tags?: readonly string[]
}

/** 卡面查找面（`CardFaceTable` 满足本接口；测试可传最小桩） */
export interface OpeningMechanicFaceLookup {
  get(defId: number): OpeningMechanicFaceLike | undefined
}

/** 计划里实际引用到的牌面 id（从规则/opening/selectCard/values 派生；不猜） */
export interface OpeningMechanicPlanRefs {
  /** 全部引用到的 defId（牌/技能/角色/战斗状态；按出现去重） */
  referencedDefIds: readonly number[]
  skillDefIds: readonly number[]
  cardDefIds: readonly number[]
  characterDefIds: readonly number[]
  /** `then.prefer_reaction` 里的反应名（计划自证的反应面） */
  reactionNames: readonly string[]
  /** playCard 的数值 target（装备/支援的目标；用于把装备挂到角色） */
  cardTargets: readonly { cardDefId: number; targetDefId: number }[]
}

/** 本侧牌组身份（由调用方 decode(deckCode) 得到；本模块不读资产） */
export interface OpeningMechanicDeckRefs {
  characterDefIds: readonly number[]
  cardDefIds: readonly number[]
}

export interface OpeningMechanicCharacterSpec {
  characterDefId: number
  elementalSkillIds: readonly number[]
  burstSkillIds: readonly number[]
  /** 牌面数据缺失（不猜该角色的技能） */
  unresolved: boolean
}

export interface OpeningMechanicPlanSkillSpec {
  skillDefId: number
  /** 该技能属于哪个本侧角色（解析不出 = null，不猜） */
  characterDefId: number | null
  skillType: string | null
}

export interface OpeningMechanicEquipmentSpec {
  equipmentDefId: number
  /** 目标角色（计划 playCard 的数值 target；未声明 = null） */
  characterDefId: number | null
}

/**
 * 机制端点集的**牌组/卡面派生结果**（跑前声明用）：由本侧牌组 + 计划引用 + 卡面事实
 * 派生角色技能、装备与战斗状态面；反应类型由计划声明的反应名经调用方映射得到。
 * 缺卡面数据的 defId 进 `unresolvedDefIds` 并在 `notes` 明写降级，**不编造**。
 */
export interface OpeningMechanicSpec {
  characters: readonly OpeningMechanicCharacterSpec[]
  planSkills: readonly OpeningMechanicPlanSkillSpec[]
  equipment: readonly OpeningMechanicEquipmentSpec[]
  combatStatusDefIds: readonly number[]
  reactionTypes: readonly number[]
  unresolvedDefIds: readonly number[]
  unresolvedReactionNames: readonly string[]
  notes: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function numbersOf(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const out: number[] = []
  for (const item of value) if (typeof item === "number" && Number.isFinite(item)) out.push(item)
  return out
}

/** 规则 when 条件里的 defId 引用（`hand.hasCard.<id>` / `*.defId == <id>` / 实体存在谓词） */
function collectConditionRefs(value: unknown, acc: { cards: Set<number>; characters: Set<number>; defIds: Set<number> }): void {
  const cond = asRecord(value)
  if (cond === null) return
  const field = cond.field
  const expected = cond.value
  if (typeof field !== "string") return
  const hasCard = /^hand\.hasCard\.(\d+)$/.exec(field)
  if (hasCard !== null) {
    acc.cards.add(Number(hasCard[1]))
    return
  }
  // 实体存在性谓词：hasStatus / combatStatus.has / summons.has / supports.has / equipped
  const entity = /^(?:self|opponent)\.(?:active|characters\.\d+)\.(?:hasStatus|equipped)\.(\d+)$/.exec(field)
    ?? /^(?:self|opponent)\.(?:combatStatus|summons|supports)\.has\.(\d+)$/.exec(field)
  if (entity !== null) {
    acc.defIds.add(Number(entity[1]))
    return
  }
  if (field.endsWith(".defId") && typeof expected === "number" && Number.isFinite(expected)) {
    acc.characters.add(expected)
  }
}

function collectActionSpecRefs(value: unknown, acc: {
  cards: Set<number>
  skills: Set<number>
  characters: Set<number>
  defIds: Set<number>
  cardTargets: Array<{ cardDefId: number; targetDefId: number }>
  reactionNames: Set<string>
}): void {
  const then = asRecord(value)
  if (then === null) return
  if (typeof then.skill_def_id === "number") acc.skills.add(then.skill_def_id)
  if (typeof then.card_def_id === "number") acc.cards.add(then.card_def_id)
  if (typeof then.target === "number" && Number.isFinite(then.target)) {
    if (then.action_case === "useSkill" || then.action_case === "switchActive") acc.characters.add(then.target)
    if (then.action_case === "playCard" && typeof then.card_def_id === "number") {
      acc.cardTargets.push({ cardDefId: then.card_def_id, targetDefId: then.target })
    }
  }
  const discard = asRecord(then.discard)
  if (discard !== null) {
    for (const key of ["allow_def_ids", "forbid_def_ids"] as const) {
      for (const id of numbersOf(discard[key])) acc.cards.add(id)
    }
    for (const id of numbersOf(discard.prefer)) acc.cards.add(id)
  }
  if (Array.isArray(then.prefer_reaction)) {
    for (const name of then.prefer_reaction) if (typeof name === "string" && name.trim() !== "") acc.reactionNames.add(name.trim())
  }
}

function collectRuleRefs(rule: unknown, acc: {
  cards: Set<number>
  skills: Set<number>
  characters: Set<number>
  defIds: Set<number>
  cardTargets: Array<{ cardDefId: number; targetDefId: number }>
  reactionNames: Set<string>
}): void {
  const rec = asRecord(rule)
  if (rec === null) return
  collectActionSpecRefs(rec.then, acc)
  if (Array.isArray(rec.when)) for (const cond of rec.when) collectConditionRefs(cond, acc)
}

/**
 * 纯函数：从计划 JSON 收集**实际引用**的牌面 id（牌 / 技能 / 角色 / 反应名）。
 *
 * 面 = `rules[]` + `phases[].rules[]` 的 `then`/`when`、`opening` 三节、`selectCard`、
 * `values` 的 `defId:` 键。只收结构上明确是 defId 的位置，不把 priority/数值当 id。
 */
export function collectOpeningMechanicPlanRefs(plan: unknown): OpeningMechanicPlanRefs {
  const acc = {
    cards: new Set<number>(),
    skills: new Set<number>(),
    characters: new Set<number>(),
    defIds: new Set<number>(),
    cardTargets: [] as Array<{ cardDefId: number; targetDefId: number }>,
    reactionNames: new Set<string>(),
  }
  const root = asRecord(plan)
  if (root !== null) {
    if (Array.isArray(root.rules)) for (const rule of root.rules) collectRuleRefs(rule, acc)
    if (Array.isArray(root.phases)) {
      for (const phase of root.phases) {
        const rec = asRecord(phase)
        if (rec !== null && Array.isArray(rec.rules)) for (const rule of rec.rules) collectRuleRefs(rule, acc)
      }
    }
    // GamePlanV2 的意图层也承载规则（reflect 的牌面上下文不应漏掉 v2 树的引用）
    if (Array.isArray(root.intents)) {
      for (const intent of root.intents) {
        const rec = asRecord(intent)
        if (rec !== null && Array.isArray(rec.rules)) for (const rule of rec.rules) collectRuleRefs(rule, acc)
      }
    }
    const opening = asRecord(root.opening)
    if (opening !== null) {
      if (Array.isArray(opening.chooseActive)) {
        for (const entry of opening.chooseActive) {
          const rec = asRecord(entry)
          if (rec !== null && typeof rec.characterDefId === "number") acc.characters.add(rec.characterDefId)
        }
      }
      if (Array.isArray(opening.mulligan)) {
        for (const entry of opening.mulligan) {
          const rec = asRecord(entry)
          if (rec === null) continue
          for (const key of ["keep", "toss"] as const) {
            const spec = asRecord(rec[key])
            if (spec !== null && typeof spec.cardDefId === "number") acc.cards.add(spec.cardDefId)
          }
        }
      }
    }
    if (Array.isArray(root.selectCard)) {
      for (const entry of root.selectCard) {
        const rec = asRecord(entry)
        const choose = rec === null ? null : asRecord(rec.choose)
        if (choose !== null && typeof choose.cardDefId === "number") acc.cards.add(choose.cardDefId)
      }
    }
    const values = asRecord(root.values)
    if (values !== null) {
      for (const key of Object.keys(values)) {
        const match = /^defId:(\d+)$/.exec(key)
        if (match !== null) acc.cards.add(Number(match[1]))
      }
    }
  }
  const referenced = new Set<number>([...acc.cards, ...acc.skills, ...acc.characters, ...acc.defIds])
  return {
    referencedDefIds: [...referenced].sort((a, b) => a - b),
    skillDefIds: [...acc.skills].sort((a, b) => a - b),
    cardDefIds: [...acc.cards].sort((a, b) => a - b),
    characterDefIds: [...acc.characters].sort((a, b) => a - b),
    reactionNames: [...acc.reactionNames].sort(),
    cardTargets: acc.cardTargets,
  }
}

/**
 * 纯函数：牌组 + 计划引用 + 卡面事实 → 机制端点集（跑前声明；换牌组不改代码）。
 *
 * 派生面：
 * - **角色技能**：本侧三名角色的卡面 `skillIds` 按 `skillType` 分元素战技 / 爆发；
 * - **计划技能**：计划 `then.skill_def_id` 引用的技能，按「属于哪个本侧角色」解析；
 * - **装备**：牌组/计划引用到的牌里，卡面 `creates` 含 `attachment` 的牌；目标角色取
 *   `playCard` 的数值 `target`（未声明 = null）；
 * - **战斗状态**：计划引用到的 defId 里卡面 `kind === "combatStatus"` 的；
 * - **反应**：计划 `prefer_reaction` 的名字经 `reactionTypeOfName` 映射为数值。
 *
 * 缺卡面数据的 id / 名字进 `unresolved*` 与 `notes`（降级说明），**不编造**。
 */
export function deriveOpeningMechanicSpec(input: {
  deck: OpeningMechanicDeckRefs
  plan: OpeningMechanicPlanRefs
  face: OpeningMechanicFaceLookup
  /** 反应名 → ReactionType 数值（调用方按 core 词表提供；缺省 = 不映射） */
  reactionTypeOfName?: (name: string) => number | null
}): OpeningMechanicSpec {
  const unresolved = new Set<number>()
  const characters: OpeningMechanicCharacterSpec[] = []
  for (const characterDefId of input.deck.characterDefIds) {
    const face = input.face.get(characterDefId)
    if (face === undefined) {
      unresolved.add(characterDefId)
      characters.push({ characterDefId, elementalSkillIds: [], burstSkillIds: [], unresolved: true })
      continue
    }
    const elemental: number[] = []
    const burst: number[] = []
    for (const skillDefId of face.skillIds ?? []) {
      const skillFace = input.face.get(skillDefId)
      if (skillFace === undefined) {
        unresolved.add(skillDefId)
        continue
      }
      if (skillFace.skillType === "elemental") elemental.push(skillDefId)
      else if (skillFace.skillType === "burst") burst.push(skillDefId)
    }
    characters.push({ characterDefId, elementalSkillIds: elemental, burstSkillIds: burst, unresolved: false })
  }
  const charSkills = new Map<number, number[]>()
  for (const ch of characters) {
    for (const skillId of [...ch.elementalSkillIds, ...ch.burstSkillIds]) {
      const list = charSkills.get(skillId)
      if (list === undefined) charSkills.set(skillId, [ch.characterDefId])
      else list.push(ch.characterDefId)
    }
  }
  const planSkills: OpeningMechanicPlanSkillSpec[] = input.plan.skillDefIds.map((skillDefId) => {
    const face = input.face.get(skillDefId)
    if (face === undefined) unresolved.add(skillDefId)
    const owners = charSkills.get(skillDefId) ?? []
    return {
      skillDefId,
      characterDefId: owners.length === 1 ? owners[0]! : null,
      skillType: face?.skillType ?? null,
    }
  })
  const equipment: OpeningMechanicEquipmentSpec[] = []
  const equipmentCandidates = new Set<number>([...input.deck.cardDefIds, ...input.plan.cardDefIds])
  for (const cardDefId of [...equipmentCandidates].sort((a, b) => a - b)) {
    const face = input.face.get(cardDefId)
    if (face === undefined) {
      unresolved.add(cardDefId)
      continue
    }
    if (!(face.creates ?? []).includes("attachment")) continue
    const target = input.plan.cardTargets.find((t) => t.cardDefId === cardDefId)?.targetDefId ?? null
    equipment.push({ equipmentDefId: cardDefId, characterDefId: target })
  }
  const combatStatusDefIds: number[] = []
  for (const defId of input.plan.referencedDefIds) {
    const face = input.face.get(defId)
    if (face === undefined) {
      unresolved.add(defId)
      continue
    }
    if (face.kind === "combatStatus") combatStatusDefIds.push(defId)
  }
  const reactionTypes: number[] = []
  const unresolvedReactionNames: string[] = []
  for (const name of input.plan.reactionNames) {
    const type = input.reactionTypeOfName?.(name) ?? null
    if (type === null) unresolvedReactionNames.push(name)
    else if (!reactionTypes.includes(type)) reactionTypes.push(type)
  }
  const notes: string[] = []
  if (unresolved.size > 0) {
    notes.push(`no local card-face data for ${unresolved.size} referenced defId(s) (${[...unresolved].sort((a, b) => a - b).slice(0, 12).join(", ")}${unresolved.size > 12 ? ", …" : ""}): those watches are omitted rather than guessed`)
  }
  if (unresolvedReactionNames.length > 0) {
    notes.push(`no ReactionType mapping for plan-declared reaction name(s) ${unresolvedReactionNames.join(", ")}: those reaction watches are omitted rather than guessed`)
  }
  if (characters.some((c) => c.unresolved)) {
    notes.push("at least one own-deck character has no card-face data: its skill watches are empty (not inferred)")
  }
  return {
    characters,
    planSkills,
    equipment,
    combatStatusDefIds,
    reactionTypes,
    unresolvedDefIds: [...unresolved].sort((a, b) => a - b),
    unresolvedReactionNames,
    notes,
  }
}

/** 首发的换下回合 / 阵亡回合（首发出战角色的轨迹） */
function trajectoryOf(
  input: OpeningOutcomeInput,
  firstEntityId: number | null,
): { leftFieldRound: number | null; defeatedRound: number | null } {
  let leftFieldRound: number | null = null
  let defeatedRound: number | null = null
  for (const s of input.snapshots) {
    if (s.roundNumber < 1) continue
    const me = meOf(s, input.side)
    if (me === null) continue
    if (leftFieldRound === null && firstEntityId !== null && me.activeCharacterId !== firstEntityId) {
      leftFieldRound = s.roundNumber
    }
    if (defeatedRound === null && firstEntityId !== null) {
      const ch = me.characters.find((c) => c.id === firstEntityId)
      if (ch !== undefined && (ch.alive === 0 || ch.health <= 0)) defeatedRound = s.roundNumber
    }
  }
  return { leftFieldRound, defeatedRound }
}

// ── 主入口 ────────────────────────────────────────────────────────────

/**
 * 纯函数：一局 → opening 结局读数。
 *
 * 归因腿的选法：**只要有任何一个非空变异批**就走 `mutations`（新 run 的正常形态），
 * 全部为空才回落 `snapshot-diff`（2026-09-05 前的旧 run）；两者都取不到（无快照）⇒ `none`。
 * 这样"混合形态"（部分条目有 `e`）不会被静默漏计。
 */
export function openingOutcomeOf(input: OpeningOutcomeInput): OpeningOutcomeRow {
  const snapshots = input.snapshots
  const hasMutations = input.mutations.some((batch) => batch.length > 0)
  const tally: DamageTally = snapshots.length === 0
    ? { hurt: new Map(), dealt: new Map() }
    : hasMutations
      ? tallyByMutations(input)
      : tallyBySnapshotDiff(input)
  const basis: OpeningOutcomeBasis = snapshots.length === 0 ? "none" : hasMutations ? "mutations" : "snapshot-diff"

  // 首发实体：trace 的 defId 优先；不可得则回落到 R1 第一个快照的出战角色
  const head = snapshots[0]
  let firstActiveEntityId: number | null = null
  if (input.firstActiveDefId !== null && head !== undefined) {
    const me = meOf(head, input.side)
    firstActiveEntityId = me?.characters.find((c) => c.defId === input.firstActiveDefId)?.id ?? null
  }
  if (firstActiveEntityId === null) {
    for (const s of snapshots) {
      if (s.roundNumber < 1) continue
      const me = meOf(s, input.side)
      if (me !== null && me.activeCharacterId !== null) {
        firstActiveEntityId = me.activeCharacterId
        break
      }
    }
  }

  const endR1 = roundOneEndSnapshot(snapshots)
  const meEnd = meOf(endR1 ?? undefined, input.side)
  const actEnd = meEnd === null || meEnd.activeCharacterId === null
    ? null
    : meEnd.characters.find((c) => c.id === meEnd.activeCharacterId) ?? null
  const diceFacesR1 = meEnd === null ? null : [...meEnd.dice]
  const keepElements = input.rerollKeepElements ?? []

  const { leftFieldRound, defeatedRound } = trajectoryOf(input, firstActiveEntityId)

  // keptCardsPlayedR1：留牌多重集（**首个手牌非空快照**的手牌 − 换出）× R1 打出的牌
  // （`playedCardDefIdsR1` 由 IO 层只收 `playCard`——`elementalTuning` 是弃牌不是打出）
  let keptCardsPlayedR1: number | null = null
  if (input.mulliganTossedDefIds !== null) {
    const handPlayer = handSnapshotOf(snapshots, input.side)
    if (handPlayer !== null) {
      keptCardsPlayedR1 = consumeAgainst(
        keptMultisetOf(handPlayer.handDefIds, input.mulliganTossedDefIds),
        input.playedCardDefIdsR1 ?? [],
      )
    }
  }

  return {
    side: input.side,
    firstActiveDefId: input.firstActiveDefId,
    firstActiveEntityId,
    hurtR1: tally.hurt.get(1) ?? 0,
    dealtR1: tally.dealt.get(1) ?? 0,
    actHpEndR1: actEnd === null ? null : actEnd.health,
    actDefEndR1: actEnd === null ? null : actEnd.defId,
    diceLeftR1: diceFacesR1 === null ? null : diceFacesR1.length,
    diceUsableR1: diceFacesR1 === null ? null : diceFacesR1.filter((f) => diceFaceUsable(f, keepElements)).length,
    diceFacesR1,
    leftFieldRound,
    defeatedRound,
    keptCardsPlayedR1,
    mulliganTossedDefIds: input.mulliganTossedDefIds === null ? null : [...input.mulliganTossedDefIds],
    mulliganTossedCount: input.mulliganTossedDefIds === null ? null : input.mulliganTossedDefIds.length,
    actionsR1: input.actionsR1 ?? null,
    winner: input.winner ?? null,
    rounds: input.rounds ?? null,
    basis,
    mechanics: openingMechanicsOf(input, tally),
  }
}

// ── 队列聚合（L0 描述层"分布表"）──────────────────────────────────────

/** 一个首发 cohort 的分布读数（全部是描述量；**不是缺陷判定**） */
export interface OpeningOutcomeCohort {
  firstActiveDefId: number | null
  games: number
  wins: number
  hurtR1: readonly number[]
  dealtR1: readonly number[]
  hpEndR1: readonly number[]
  diceLeftR1: readonly number[]
  /** 第 4 回合（含）前被换下的局数 */
  leftFieldByRound4: number
  /** 第 6 回合（含）前倒下的局数 */
  defeatedByRound6: number
  /** 逐局读数（按下标与 `games` 同序） */
}

export interface OpeningOutcomeProfile {
  games: number
  wins: number
  losses: number
  /** 逐局读数（保序） */
  rows: readonly OpeningOutcomeRow[]
  /** 按 `firstActiveDefId` 分组的队列（保序：首见顺序） */
  cohorts: readonly OpeningOutcomeCohort[]
  /** 掉血归因的腿（逐局取值集合；混合形态会同时出现两值） */
  bases: readonly OpeningOutcomeBasis[]
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null
  const sorted = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] as number : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

/** 中位数（描述列渲染用；空 = null） */
export function medianOf(xs: readonly number[]): number | null {
  return median(xs)
}

/**
 * 纯函数：逐局读数 → 队列分布表（L0 的唯一聚合）。
 *
 * **口径护栏（写进段文案）**：单队列描述读数在 8–16 局上判别力为零
 * （设计 §4.1 实测：`R1 受伤 ≥4` 的 2 局 1W/1L、`<4` 的 6 局 3W/3L），
 * 且"阵亡 ↔ 输"是**处理后混淆**（输 ⟺ 被杀）。本函数只产出描述量。
 */
export function summarizeOpeningOutcomes(rows: readonly OpeningOutcomeRow[]): OpeningOutcomeProfile {
  const order: (number | null)[] = []
  const byCohort = new Map<number | null, OpeningOutcomeRow[]>()
  for (const row of rows) {
    const key = row.firstActiveDefId
    if (!byCohort.has(key)) {
      byCohort.set(key, [])
      order.push(key)
    }
    ;(byCohort.get(key) as OpeningOutcomeRow[]).push(row)
  }
  const cohorts: OpeningOutcomeCohort[] = order.map((key) => {
    const group = byCohort.get(key) as OpeningOutcomeRow[]
    const hp = group.map((r) => r.actHpEndR1).filter((v): v is number => v !== null)
    return {
      firstActiveDefId: key,
      games: group.length,
      wins: group.filter((r) => r.winner === r.side).length,
      hurtR1: group.map((r) => r.hurtR1),
      dealtR1: group.map((r) => r.dealtR1),
      hpEndR1: hp,
      diceLeftR1: group.map((r) => r.diceLeftR1).filter((v): v is number => v !== null),
      leftFieldByRound4: group.filter((r) => r.leftFieldRound !== null && r.leftFieldRound <= 4).length,
      defeatedByRound6: group.filter((r) => r.defeatedRound !== null && r.defeatedRound <= 6).length,
    }
  })
  return {
    games: rows.length,
    wins: rows.filter((r) => r.winner === r.side).length,
    losses: rows.filter((r) => r.winner !== null && r.winner !== r.side).length,
    rows: [...rows],
    cohorts,
    bases: [...new Set(rows.map((r) => r.basis))],
  }
}

// ── opening 决策点的**可度量覆盖**账（trace × 快照签名）────────────────

/** 逐决策方法的覆盖账（`matched` = 能对齐到状态快照的条数） */
export interface OpeningPointCoverage {
  method: OpeningSectionName | "switchHands"
  /** trace 条目数 */
  entries: number
  /** 对齐到快照（= 该点可度量）的条数 */
  matched: number
}

/** 对齐所需的最小 trace 条目形状 */
export interface OpeningPointAlignEntry {
  method: string
  sigHash?: string
  stateSignature?: string
}

/**
 * 纯函数：opening 三类决策点 × 快照签名哈希序列 → 逐方法覆盖账。
 *
 * 口径与 `noop-cast-io.ts` 的 `alignNoopCastActions` 同源（lean = `sigHash` 指针；
 * full = 就地哈希 `stateSignature`；同哈希 FIFO 消费、不重复用同一快照）。
 * 设计 §4.1 实测：lean trace 下 `rerollDice` 恒 **0/48**（roll 暂停点快照先于掷骰
 * mutation，哈希自证匹配不到）⇒ "not measurable ≠ 无变化"。
 */
export function alignOpeningPoints(
  entries: readonly OpeningPointAlignEntry[],
  viewHashes: readonly string[],
  hashOf: (stateSignature: string) => string,
): OpeningPointCoverage[] {
  const queues = new Map<string, number[]>()
  viewHashes.forEach((hash, index) => {
    const q = queues.get(hash)
    if (q === undefined) queues.set(hash, [index])
    else q.push(index)
  })
  const out: OpeningPointCoverage[] = []
  const byMethod = new Map<string, OpeningPointCoverage>()
  for (const entry of entries) {
    if (entry.method !== "chooseActive" && entry.method !== "switchHands" && entry.method !== "rerollDice") continue
    const method = entry.method === "rerollDice" ? "reroll" : entry.method
    let acc = byMethod.get(method)
    if (acc === undefined) {
      acc = { method: method as OpeningPointCoverage["method"], entries: 0, matched: 0 }
      byMethod.set(method, acc)
      out.push(acc)
    }
    acc.entries++
    const hash = entry.sigHash !== undefined && entry.sigHash !== ""
      ? entry.sigHash
      : entry.stateSignature !== undefined && entry.stateSignature !== ""
        ? hashOf(entry.stateSignature)
        : undefined
    if (hash === undefined) continue
    const index = queues.get(hash)?.shift()
    if (index === undefined) continue
    acc.matched++
  }
  return out
}
