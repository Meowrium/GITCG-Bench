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
 * L0 事件层机械归因（`action-attribution-spec.md` §三「L0 事件层」）。
 *
 * 输入 = 单局 `game_state_log.json` 反序列化后的 `GameStateLogEntry[]`
 * （`deserializeGameStateLog(data, raw)`：每条的 `state` 是**该条之后**的完整状态快照，
 * `mutations` 是「上一条 → 本条」的内部变异增量流），输出 = `EventAttributionV1`
 * （契约见 `./types.ts`；本模块不改契约文件）。
 *
 * ── mutation 结构的关键事实（读 `core/src/base/mutation.ts` + `core/src/mutator.ts` 得到）──
 *
 * 1. **引擎没有 `damage`/`heal`/`energy` 变异类型**。伤害/治疗/充能全部落在
 *    `{ type: "modifyEntityVar", state, varName, value, direction }`：
 *    - `varName: "health"` + `direction: "decrease"` ⇒ 一次伤害；`state` 是**变异后**的角色状态，
 *      `value` 是钳到 0 之后的新 HP（`StateMutator.damage()`：`max(0, health - value)`）；
 *    - `varName: "health"` + `direction: "increase"` ⇒ 一次治疗（`StateMutator.heal()`，
 *      value 已被 `ModifyHealEventArg` 钳到 `maxHealth - health`）；
 *    - `varName: "energy"` + `direction: "increase"` ⇒ 充能产出（技能 `gainEnergy` / 卡牌效果）；
 *    - `varName: "usage" | "duration" | "usagePerRound*"` + `direction: "decrease"` ⇒
 *      某个召唤物/状态/支援/装备消耗了一次次数 ⇒ 它刚被触发（实体激活标记）；
 *    - `varName: "shield"` + `direction: "decrease"` ⇒ 护盾吸收
 *      （`builder/entity.ts` 的 `shield()` 在 `decreaseDamaged` 里 `addVariable("shield", -n)`，
 *      发生在 health 变异**之前**）。
 *    ⇒ HP / 能量差分必须自己按变异流顺序推；本模块维护 id → 值的滚动表，每条 entry 用快照校验，
 *    漂移则记 warning 并回同步。
 *
 * 2. **伤害/治疗/反应的富语义序列化（2026-09-26 起已修复，W4.2）**：`core/src/log.ts` 的
 *    `serializeImpl` 曾在原型检查前对「非 plain object」一律返回 `null` ⇒ 旧日志里
 *    `pushPhaseDamageLog.damageEvent === null`、`DamageInfo.source` / `sourceDefinitionId` /
 *    `damageType` / `fromReaction` 全部不可读。**commit b890e62d 已落地定制序列化器注册表**
 *    （`core/src/serialization.ts`，`base/skill.ts` 尾部注册 `DamageOrHealEventArg` /
 *    `ReactionEventArg` 白名单字段）⇒ **修复后生成的新日志这些字段可读**。本模块的
 *    机械线索重建链（下述 3/4 条）是为兼容 pre-cutoff 旧日志保留的回退路径；
 *    消费新日志时可直接读 `damageEvent.damageInfo`，后续可立项切换直读。
 *
 * 3. **伤害施加方 side 仍可精确恢复**：`pushPhaseDamageLog` 把事件推进
 *    `players[damageEvent.sourceWho].phaseDamageLog`；比对同一 entry 前后的数组长度即可知道
 *    本 entry 的每个 push 属于哪一方（实测 12 局 295 次伤害事件里 295 次可得施加方，
 *    每 entry 至多 1 个 push）。`StateMutator.damage()` 里 `modifyEntityVar(health, decrease)`
 *    与 `pushPhaseDamageLog` 是相邻的两条 mutate ⇒ push ↔ 伤害事件可 1:1 配对。
 *
 * 4. **来源 defId 只能从「变异流的位置上下文」重建**（本模块的 emitter 状态机）：
 *    - `pushRoundSkillLog { caller, skillId }`：角色主动技能（普攻/战技/爆发）的**技能定义 id**，
 *      由 `skill_executor.finalizeSkill` 在技能自身效果结算**之后**推送 ⇒ 可**回溯**归属
 *      「本帧内、施加方与该技能同侧」的伤害（实测 295 次伤害里 283 次落在同 entry 的 push 上，
 *      且这 283 次的 phaseDamageLog 施加方与 caller 同侧，零例外）。`skillId` 即技能 defId。
 *    - `removeEntity { reason: "eventCardPlayed" }`：事件卡被 `operations.unshift(prependPlayingOp)`
 *      放在效果**之前**移出牌堆 ⇒ `oldState.definition.id` 是随后效果的来源卡 defId。
 *    - `createEntity { target, value }`：新建的召唤物/状态/战斗状态/装备/支援，
 *      `target.who` 给出归属方，`value.definition.id` 给出 defId。
 *    - 实体 `usage`/`duration` 递减 ⇒ 该实体刚被触发，设为本帧 emitter。即使本帧已有技能
 *      emitter 也覆盖：技能**自身**的伤害会被 `pushRoundSkillLog` 的回溯归属拉回技能
 *      （见 `resolvePending` 的匹配规则），不覆盖则末回合召唤物/状态伤害会全部落空。
 *    - 帧边界（`switchTurn` / `clearPhaseLogs` / `clearRoundLogs` / `stepRound` /
 *      `resetDice{reason:"consume"|"elementalTuning"}` / `changePhase{newPhase !== "gameEnd"}`）
 *      ⇒ 未决事件按当前 emitter 结算并清空。**收官（`changePhase → gameEnd`）刻意不作为帧边界**，
 *      理由见第 5 条。
 *    - 每条 entry 结束时也做一次结算（跨 entry 的待决事件不无限滞留）。
 *
 * 5. **斩杀（收官一击）**：`damage()` 在 health → 0 之后紧跟 `alive → 0`；本模块把「前一 HP > 0
 *    且新 HP === 0」的那次伤害记为 ko，`ko_count` 记到该次伤害的来源上。
 *
 *    收官一击的归属曾经不可机械恢复：`finalizeSkill` 在 `ended()` 检查之后才
 *    `pushRoundSkillLog`，而收官一击会在技能自身效果结算期间把 phase 置为 gameEnd ⇒ 提前
 *    return、该技能从不入日志（实测 12 局 12 次斩杀全部如此），收官伤害只能落 `other`
 *    （同 entry 有 `pushPhaseReactionLog` 时落 `reaction`）。core 侧已修复（把 push 挪到
 *    `ended()` 检查之前），但**仅此不够**：`pushRoundSkillLog` 在 mutation 流里排在
 *    `changePhase → gameEnd` 之后，若在 changePhase 处 `boundary()`，待决的收官伤害会先被
 *    `emitter = null` 结掉。故本模块把**收官这一个 changePhase 豁免出帧边界**，让紧随其后的
 *    `pushRoundSkillLog`（收官帧内、`switchTurn` 之前）把收官伤害回溯归属到技能；
 *    即便该帧没有 `switchTurn`，entry 收尾的第 68 条结算也会兜住，未决事件不会跨 entry 滞留。
 *    其余 `changePhase`（→ roll / action / end 等）仍是帧边界，语义不变。
 *
 *    实测（12 局 seeds 10000-10011）：`other` 伤害桶 26/653 = 3.98% → **0/653 = 0.00%**，
 *    `other` 的 ko 10 → 0，totals 各字段不变。
 *
 * ── 口径（damage_dealt / effective_damage / healing_done / energy_given）──
 *
 * - `damage_dealt` = Σ (本次伤害实际扣掉的 HP) + Σ (同一次伤害被护盾吸收的量)
 *   = 经过 `modifyDamage0..3`（含护盾）之后真正落地的伤害。**它是下界**：溢出量
 *   （伤害值 > 目标剩余 HP 的部分）在序列化日志里不存在（`DamageInfo.value` 丢失、
 *   health 被钳到 0），无法计入。
 * - `effective_damage` = Σ (实际扣掉的 HP)：转成了血量损失的伤害（不含被护盾吃掉的）。
 *   契约注释「扣除对已倒角色的溢出」在数据上不可实现（溢出不可观测），故取「扣除护盾吸收」
 *   为其可观测的等价口径；`damage_dealt - effective_damage` = 护盾吸收量（唯一可观测差项）。
 * - `healing_done` = Σ 治疗造成的 HP 增量。
 * - `energy_given` = Σ 角色 `energy` 变量的增量（只增不减，爆发消耗不计）。
 * - **视角**：只聚合 `sourceWho === side` 的事件（side = 伤害施加方 / 治疗与充能来源方）。
 *   同一份日志取 `side=0` 与 `side=1` 互补、互不重复。
 *
 * 纯函数：不读文件、不写文件、不依赖时钟与随机性（可单测）。
 */

import type { GameStateLogEntry, Mutation } from "@gi-tcg/core"
import type { EventAttributionV1 } from "./types.js"

/** `EventAttributionV1.by_source[].source_kind` 的取值（契约注释里的六类） */
export type AttributionSourceKind =
  | "skill"
  | "card"
  | "summon"
  | "status"
  | "reaction"
  | "other"

export const ATTRIBUTION_SOURCE_KINDS: readonly AttributionSourceKind[] = [
  "skill",
  "card",
  "summon",
  "status",
  "reaction",
  "other",
]

/** 无法定位来源时使用的 defId 哨兵（真实定义 id 恒 ≥ 1000，0 不会撞车） */
export const UNKNOWN_DEFINITION_ID = 0

export type AttributionRow = EventAttributionV1["by_source"][number]

type EventKind = "damage" | "heal" | "energy"

/** 待定来源的事件（在帧边界 / marker 处结算） */
interface PendingEvent {
  kind: EventKind
  /** 伤害：实际扣掉的 HP；治疗：治疗量；充能：充能量 */
  value: number
  /** 本次伤害被护盾吸收的量（伤害事件专用，其余为 0） */
  shield: number
  /** 伤害：由 phaseDamageLog 推出的施加方；治疗/充能：创建时刻 emitter 的方（可能未知） */
  sideHint: 0 | 1 | null
  /** 本次伤害是否把角色 HP 从 >0 打到 0（斩杀） */
  ko: boolean
  entryIndex: number
  /**
   * 事件来源：变异流 / 快照差分补记。
   *
   * `snapshot-gap` 是**防御性兜底**通道：变异流本应完整。历史上它并不完整——`resetState`
   * 覆盖式重置暂停队列，使「上次 pause 以来」的变异从 `log[k].e` 消失（实测 12 局 653 点
   * HP 损失中 48 点不在流内）；该 bug 已由 commit d51520cd 修复（改为追加），修复后差额预期
   * 为 0，此通道仅在「快照与变异流仍不一致」时才会命中。
   */
  origin: "stream" | "snapshot-gap"
}

/** 已解析出的来源 */
interface Emitter {
  kind: AttributionSourceKind
  definitionId: number
  who: 0 | 1
}

interface UnattributedBucket {
  events: number
  value: number
  firstEntryIndex: number
}

export type AttributionFallback = "other" | "reaction"

/** entity definition.type → source_kind 映射（角色技能在别处按 `skill` 处理） */
export function sourceKindOfEntityType(type: string): AttributionSourceKind {
  switch (type) {
    case "summon":
      return "summon"
    case "status":
    case "combatStatus":
      return "status"
    case "equipment":
    case "support":
    case "eventCard":
      return "card"
    default:
      return "other"
  }
}

// ── 状态取值小工具（对 unknown 做结构防御，合成测试数据也可用）────────────

interface DefinitionRef {
  id: number
  type: string
}

function definitionOf(value: unknown): DefinitionRef | null {
  if (value === null || typeof value !== "object") return null
  const def = (value as { definition?: unknown }).definition
  if (def === null || typeof def !== "object") return null
  const id = (def as { id?: unknown }).id
  if (typeof id !== "number") return null
  const type = (def as { type?: unknown }).type
  return { id, type: typeof type === "string" ? type : "" }
}

function variablesOf(value: unknown): Record<string, number> | null {
  if (value === null || typeof value !== "object") return null
  const vars = (value as { variables?: unknown }).variables
  if (vars === null || typeof vars !== "object") return null
  return vars as Record<string, number>
}

function idOf(value: unknown): number | null {
  if (value === null || typeof value !== "object") return null
  const id = (value as { id?: unknown }).id
  return typeof id === "number" ? id : null
}

function playersOf(state: unknown): unknown[] {
  const players = (state as { players?: unknown } | null)?.players
  return Array.isArray(players) ? players : []
}

function charactersOf(player: unknown): unknown[] {
  const characters = (player as { characters?: unknown } | null)?.characters
  return Array.isArray(characters) ? characters : []
}

/** 角色/实体 id → 归属方（滚动表：id 永不复用，只增不删） */
type WhoTable = Map<number, 0 | 1>

function indexPlayerAreas(state: unknown, whoTable: WhoTable): void {
  playersOf(state).forEach((player, index) => {
    const who = (index === 0 ? 0 : 1) as 0 | 1
    for (const character of charactersOf(player)) {
      const id = idOf(character)
      if (id !== null) whoTable.set(id, who)
      const entities = (character as { entities?: unknown } | null)?.entities
      if (!Array.isArray(entities)) continue
      for (const entity of entities) {
        const entityId = idOf(entity)
        if (entityId !== null) whoTable.set(entityId, who)
      }
    }
    for (const areaName of ["summons", "supports", "combatStatuses"] as const) {
      const area = (player as Record<string, unknown> | null)?.[areaName]
      if (!Array.isArray(area)) continue
      for (const entity of area) {
        const entityId = idOf(entity)
        if (entityId !== null) whoTable.set(entityId, who)
      }
    }
  })
}

function characterIdsOf(state: unknown): number[] {
  const ids: number[] = []
  for (const player of playersOf(state)) {
    for (const character of charactersOf(player)) {
      const id = idOf(character)
      if (id !== null) ids.push(id)
    }
  }
  return ids
}

function findCharacter(state: unknown, id: number): unknown {
  for (const player of playersOf(state)) {
    for (const character of charactersOf(player)) {
      if (idOf(character) === id) return character
    }
  }
  return null
}

/** `players[w].phaseDamageLog` 长度（伤害事件被推进去时按 sourceWho 分桶） */
export function phaseDamageLogLengths(state: unknown): [number, number] {
  const players = playersOf(state)
  const lengths: [number, number] = [0, 0]
  for (const who of [0, 1] as const) {
    const log = (players[who] as { phaseDamageLog?: unknown } | undefined)
      ?.phaseDamageLog
    lengths[who] = Array.isArray(log) ? log.length : 0
  }
  return lengths
}

// ── phaseDamageLog → 伤害事件施加方 ───────────────────────────────────

export interface DamageLogOwners {
  /** 与 entry 内伤害事件（`health` + `direction:"decrease"`）同序的施加方 */
  owners: (0 | 1 | null)[]
  /** 没配上伤害事件的 `pushPhaseDamageLog` 数 */
  unmatchedPushes: number
  /** 同一 entry 内两侧日志都增长 ⇒ 施加方指派含推断成分 */
  ambiguous: boolean
  /** 日志增长量多于流内伤害事件时剩下的施加方（供「快照差分补记」的事件按序取用） */
  leftoverSides: (0 | 1)[]
  /** 施加方无法由 phaseDamageLog 判定、退化为「伤害打对方」先验的事件数 */
  priorSides: number
}

/**
 * 把同一 entry 内的 `pushPhaseDamageLog` 逐条配到它前面那次伤害事件上，并给出施加方。
 *
 * 施加方 = `players[sourceWho].phaseDamageLog` 的增量。同一 entry 里若两侧都增长
 * （实测从未发生），按「伤害多半打在对方角色身上」的先验做**确定性**指派并让调用方记 warning。
 * entry 内出现 `clearPhaseLogs`（相位切换把两个日志都清空）时差分不可信 ⇒ 全部记未知。
 */
export function resolveDamageLogOwners(
  mutations: readonly Mutation[],
  whoTable: WhoTable,
  logBefore: readonly [number, number],
  logAfter: readonly [number, number],
): DamageLogOwners {
  const targetWho: (0 | 1 | null)[] = []
  const pushed: boolean[] = []
  let awaiting = -1
  let unmatchedPushes = 0
  let sawClearPhaseLogs = false
  for (const mutation of mutations) {
    if (mutation.type === "clearPhaseLogs") {
      sawClearPhaseLogs = true
      continue
    }
    if (mutation.type === "modifyEntityVar") {
      if (mutation.varName !== "health" || mutation.direction !== "decrease") {
        continue
      }
      if (definitionOf(mutation.state)?.type !== "character") continue
      const id = idOf(mutation.state)
      targetWho.push(id === null ? null : whoTable.get(id) ?? null)
      pushed.push(false)
      awaiting = targetWho.length - 1
      continue
    }
    if (mutation.type === "pushPhaseDamageLog") {
      if (awaiting < 0 || pushed[awaiting]) {
        unmatchedPushes += 1
        continue
      }
      pushed[awaiting] = true
      awaiting = -1
    }
  }
  const owners: (0 | 1 | null)[] = targetWho.map(() => null)
  /** 无法由 phaseDamageLog 判定时退化：伤害多半打在对方角色身上 ⇒ 施加方 = 目标异侧 */
  const applyPrior = (): number => {
    let count = 0
    for (let slot = 0; slot < owners.length; slot++) {
      if (owners[slot] !== null) continue
      const target = targetWho[slot]
      if (target === null) continue
      owners[slot] = (1 - target) as 0 | 1
      count += 1
    }
    return count
  }
  if (sawClearPhaseLogs) {
    return {
      owners,
      unmatchedPushes,
      ambiguous: false,
      leftoverSides: [],
      priorSides: applyPrior(),
    }
  }
  const d0 = Math.max(0, logAfter[0] - logBefore[0])
  const d1 = Math.max(0, logAfter[1] - logBefore[1])
  const pool: (0 | 1)[] = []
  for (let i = 0; i < d0; i++) pool.push(0)
  for (let i = 0; i < d1; i++) pool.push(1)
  const ambiguous = d0 > 0 && d1 > 0
  // pool 是「本次 entry 内两侧 phaseDamageLog 的增量」多重集：逐个伤害事件确定性取走一个
  // （同值池直接取，多值池优先取「与目标异侧」的那个），剩下的留给快照差分补记的事件。
  for (let slot = 0; slot < pushed.length; slot++) {
    if (!pushed[slot]) continue
    if (pool.length === 0) break
    let pick = pool[0]
    if (pool.some((value) => value !== pool[0])) {
      const target = targetWho[slot]
      const preferred = target === null ? null : ((1 - target) as 0 | 1)
      if (preferred !== null && pool.includes(preferred)) pick = preferred
    }
    owners[slot] = pick
    pool.splice(pool.indexOf(pick), 1)
  }
  return {
    owners,
    unmatchedPushes,
    ambiguous,
    leftoverSides: [...pool],
    priorSides: applyPrior(),
  }
}

// ── 主聚合器 ─────────────────────────────────────────────────────────

const KIND_LABEL: Record<string, string> = {
  damage: "伤害",
  heal: "治疗",
  energy: "充能",
}

const REASON_LABEL: Record<string, string> = {
  "no-emitter": "无 pushRoundSkillLog / 事件卡 / 实体激活标记可定位来源",
  "reaction-log": "同 entry 只有 pushPhaseReactionLog（反应载荷已序列化为 null，反应 defId 不可读）",
  "side-unknown": "来源方不可判定（创建事件时无 emitter 上下文）",
  "snapshot-gap": "该点 HP/能量变化不在变异流里，按前后快照差分补记（防御性兜底；resetState 覆盖式重置丢变异是已修复的历史 bug，见 commit d51520cd，修复后变异流完整、此原因预期不再命中）",
}

export class EventAttributionAccumulator {
  readonly warnings: string[] = []
  private readonly rows = new Map<string, AttributionRow>()
  private readonly unattributed = new Map<string, UnattributedBucket>()
  private readonly whoTable: WhoTable = new Map()
  private readonly health = new Map<number, number>()
  private readonly energy = new Map<number, number>()
  private readonly shields = new Map<number, number>()
  private pending: PendingEvent[] = []
  private pendingShield = 0
  private emitter: Emitter | null = null
  private logBefore: [number, number] = [0, 0]

  constructor(readonly side: 0 | 1) {}

  // ── 记账 ──

  private rowOf(kind: string, definitionId: number): AttributionRow {
    const key = `${kind}:${definitionId}`
    let row = this.rows.get(key)
    if (row === undefined) {
      row = {
        definition_id: definitionId,
        source_kind: kind,
        damage_dealt: 0,
        effective_damage: 0,
        healing_done: 0,
        energy_given: 0,
        ko_count: 0,
      }
      this.rows.set(key, row)
    }
    return row
  }

  private accumulate(event: PendingEvent, kind: string, definitionId: number): void {
    const row = this.rowOf(kind, definitionId)
    if (event.kind === "damage") {
      row.damage_dealt += event.value + event.shield
      row.effective_damage += event.value
      if (event.ko) row.ko_count += 1
    } else if (event.kind === "heal") {
      row.healing_done += event.value
    } else {
      row.energy_given += event.value
    }
  }

  private countUnattributed(event: PendingEvent, reason: string): void {
    const key = `${event.kind}|${reason}`
    const bucket = this.unattributed.get(key)
    if (bucket === undefined) {
      this.unattributed.set(key, {
        events: 1,
        value: event.value + event.shield,
        firstEntryIndex: event.entryIndex,
      })
    } else {
      bucket.events += 1
      bucket.value += event.value + event.shield
    }
  }

  /**
   * 结算待决事件：
   * - `target` 的方与事件 `sideHint` 一致（或事件无 `sideHint`）⇒ 记到 target；
   * - 否则 `sideHint` 已知 ⇒ 记到 `other` / `reaction`（该方确实造成了这件事，只是来源不可辨）；
   * - `sideHint` 未知的治疗/充能 ⇒ 丢弃并记 warning（不能凭空归给某一方）。
   */
  private resolvePending(
    target: Emitter | null,
    fallback: AttributionFallback = "other",
  ): void {
    for (const event of this.pending) {
      const matches =
        target !== null &&
        (event.sideHint === null || event.sideHint === target.who)
      if (matches && target !== null) {
        if (target.who === this.side) {
          this.accumulate(event, target.kind, target.definitionId)
        }
        continue
      }
      if (event.sideHint === null) {
        this.countUnattributed(event, "side-unknown")
        continue
      }
      if (event.sideHint !== this.side) continue
      const useFallback: AttributionFallback =
        fallback === "reaction" && event.kind === "damage" ? "reaction" : "other"
      this.accumulate(event, useFallback, UNKNOWN_DEFINITION_ID)
      this.countUnattributed(
        event,
        event.origin === "snapshot-gap"
          ? "snapshot-gap"
          : useFallback === "reaction"
            ? "reaction-log"
            : "no-emitter",
      )
    }
    this.pending = []
    this.pendingShield = 0
  }

  private boundary(): void {
    this.resolvePending(this.emitter)
    this.emitter = null
  }

  private pushEvent(event: PendingEvent): void {
    this.pending.push(event)
  }

  // ── 滚动表维护 ──

  /** entry #0 的初始快照：建 HP / 能量 / 护盾基线（#0 没有「前一条」可差分） */
  seedFromState(state: unknown): void {
    indexPlayerAreas(state, this.whoTable)
    for (const id of characterIdsOf(state)) {
      const vars = variablesOf(findCharacter(state, id))
      if (vars === null) continue
      if (typeof vars.health === "number") this.health.set(id, vars.health)
      if (typeof vars.energy === "number") this.energy.set(id, vars.energy)
    }
    this.indexShields(state)
  }

  /**
   * 快照差分补记（**防御性兜底**：变异流本应完整，差额预期为 0）。
   *
   * 历史 bug（**已修复**，commit d51520cd）：`StateMutator.resetState()` 曾把
   * `_mutationsToBePause` **整体覆盖**为新的 mutation 列表（不是追加），于是「上一次 pause
   * 之后、resetState 之前」累积的变异会从 `log[k].e` 里消失，但它们的**效果**仍在
   * `log[k].s` 快照里。实测 12 局共 653 点 HP 损失中 48 点（7.4%）不在变异流内（典型形态：
   * 某 entry 的 `e` 只有相位簿记，而快照里角色掉血/倒下）。d51520cd 把覆盖改为追加
   * （旧变异时序在前、内联技能变异在后）后，pause/notify 变异流完整，本对账自然退化为
   * no-op / 仅兜底（delta 应为 0）。
   *
   * 机制保留的理由 = 防御性对账：一旦快照与变异流再次出现未知的不一致（未来回归、序列化
   * 丢失等），这里仍能把差额补录成待决事件，保证 `damage_dealt` 与真实 HP 变化**闭合**；
   * 因此差额命中即异常信号，值得按 warning 追查，而不是当作常态。
   *
   * 每条 entry 收尾时对角色 HP / 能量做一次快照对账：差额补录成待决事件（走同一套
   * emitter / `other` 兜底）；来源 defId 不可辨，施加方优先取本 entry 未被流内事件用掉的
   * `phaseDamageLog` 增量，其次用「伤害打对方」先验。
   */
  private reconcileWithSnapshot(
    state: unknown,
    entryIndex: number,
    owners: DamageLogOwners,
  ): void {
    const leftover = [...owners.leftoverSides]
    for (const id of characterIdsOf(state)) {
      const fromLogPool = leftover.length > 0
      const character = findCharacter(state, id)
      const vars = variablesOf(character)
      if (vars === null) continue
      const who = this.whoTable.get(id) ?? null
      if (typeof vars.health === "number") {
        const tracked = this.health.get(id)
        if (tracked !== undefined && tracked !== vars.health) {
          const delta = vars.health - tracked
          const fallbackWho = who === null ? null : ((1 - who) as 0 | 1)
          const sideHint = leftover.length > 0 ? leftover.shift()! : fallbackWho
          if (delta < 0) {
            this.pushEvent({
              kind: "damage",
              value: -delta,
              shield: 0,
              sideHint,
              ko: tracked > 0 && vars.health === 0,
              entryIndex,
              origin: "snapshot-gap",
            })
          } else {
            this.pushEvent({
              kind: "heal",
              value: delta,
              shield: 0,
              sideHint: who,
              ko: false,
              entryIndex,
              origin: "snapshot-gap",
            })
          }
          this.warnings.push(
            `entry #${entryIndex}：角色 ${id} 的 HP 从 ${tracked} 变为 ${vars.health}（${delta < 0 ? `伤害 ${-delta}` : `治疗 ${delta}`}）不在变异流内 ⇒ 按快照差分补记（施加方${fromLogPool ? "取自 phaseDamageLog 余量" : "按「伤害打对方」先验推断"}）；来源 defId 不可辨 ⇒ 按当前 emitter 兜底，无 emitter 时归 other`,
          )
          this.health.set(id, vars.health)
        }
      }
      if (typeof vars.energy === "number") {
        const tracked = this.energy.get(id)
        if (tracked !== undefined && tracked !== vars.energy) {
          const delta = vars.energy - tracked
          if (delta > 0) {
            this.warnings.push(
              `entry #${entryIndex}：角色 ${id} 的能量从 ${tracked} 变为 ${vars.energy} 不在变异流内 ⇒ 按快照差分补记充能；来源 defId 不可辨 ⇒ 按当前 emitter 兜底，无 emitter 时归 other`,
            )
            this.pushEvent({
              kind: "energy",
              value: delta,
              shield: 0,
              sideHint: who,
              ko: false,
              entryIndex,
              origin: "snapshot-gap",
            })
          }
          this.energy.set(id, vars.energy)
        }
      }
    }
  }

  /** 记录所有实体当前的护盾值（作为下一条 entry 的基线） */
  private indexShields(state: unknown): void {
    for (const player of playersOf(state)) {
      for (const character of charactersOf(player)) {
        this.indexShieldsOf(character)
      }
      for (const areaName of ["summons", "supports", "combatStatuses"] as const) {
        const area = (player as Record<string, unknown> | null)?.[areaName]
        if (!Array.isArray(area)) continue
        for (const entity of area) this.indexShieldsOf(entity)
      }
    }
  }

  private indexShieldsOf(entity: unknown): void {
    const id = idOf(entity)
    const vars = variablesOf(entity)
    if (id === null || vars === null) return
    if (typeof vars.shield === "number") this.shields.set(id, vars.shield)
    // 角色/装备/支援都可能有 attached 实体（护盾多为角色附属状态）
    const attachments = (entity as { attachments?: unknown } | null)?.attachments
    if (Array.isArray(attachments)) {
      for (const attachment of attachments) this.indexShieldsOf(attachment)
    }
    const entities = (entity as { entities?: unknown } | null)?.entities
    if (Array.isArray(entities)) {
      for (const child of entities) this.indexShieldsOf(child)
    }
  }

  // ── 逐 entry ──

  handleEntry(entryIndex: number, entry: GameStateLogEntry): void {
    const state: unknown = entry.state
    if (entryIndex === 0) this.seedFromState(state)
    indexPlayerAreas(state, this.whoTable)

    const mutations = entry.mutations ?? []
    const logAfter = phaseDamageLogLengths(state)
    const owners = resolveDamageLogOwners(
      mutations,
      this.whoTable,
      this.logBefore,
      logAfter,
    )
    if (owners.unmatchedPushes > 0) {
      this.warnings.push(
        `entry #${entryIndex}：${owners.unmatchedPushes} 次 pushPhaseDamageLog 未配到伤害事件（已忽略）`,
      )
    }
    if (owners.priorSides > 0) {
      this.warnings.push(
        `entry #${entryIndex}：${owners.priorSides} 次伤害的施加方无法由 phaseDamageLog 判定（含 clearPhaseLogs 或日志增量不足）⇒ 按「伤害打对方」先验推断`,
      )
    }
    if (owners.ambiguous) {
      this.warnings.push(
        `entry #${entryIndex}：同一 entry 内双方 phaseDamageLog 均增长 ⇒ 施加方按下标推断（该 entry 伤害事件 >1，含推断成分）`,
      )
    }
    const hasReactionLog = mutations.some(
      (mutation) => mutation.type === "pushPhaseReactionLog",
    )

    let cursor = 0
    for (const mutation of mutations) {
      switch (mutation.type) {
        case "modifyEntityVar": {
          if (this.handleModifyVar(mutation, entryIndex, owners, cursor)) {
            cursor += 1
          }
          break
        }
        case "pushRoundSkillLog": {
          const callerId = idOf(mutation.caller)
          const who = callerId === null ? null : this.whoTable.get(callerId) ?? null
          if (who === null) {
            this.warnings.push(
              `entry #${entryIndex}：pushRoundSkillLog 的 caller（id=${String(callerId)}）不在角色索引里 ⇒ 技能 ${mutation.skillId} 的来源方不可判（落 other）`,
            )
            this.resolvePending(null)
            this.emitter = null
            break
          }
          this.resolvePending({ kind: "skill", definitionId: mutation.skillId, who })
          this.emitter = { kind: "skill", definitionId: mutation.skillId, who }
          break
        }
        case "removeEntity": {
          if (mutation.reason !== "eventCardPlayed") break
          const def = definitionOf(mutation.oldState)
          const fromWho = (mutation.from as { who?: unknown } | undefined)?.who
          const who = fromWho === 0 || fromWho === 1 ? fromWho : null
          this.resolvePending(null)
          if (def !== null && who !== null) {
            this.emitter = { kind: "card", definitionId: def.id, who }
          }
          break
        }
        case "createEntity":
        case "moveEntity": {
          if (
            mutation.type === "moveEntity" &&
            mutation.reason !== "equip" &&
            mutation.reason !== "createSupport"
          ) {
            break
          }
          const emitter = this.emitterForEntity(mutation.value)
          if (emitter !== null && emitter.kind !== "other") this.emitter = emitter
          this.indexShieldsOf(mutation.value)
          break
        }
        case "createCharacter": {
          const id = idOf(mutation.value)
          if (id === null) break
          this.whoTable.set(id, mutation.who)
          const vars = variablesOf(mutation.value)
          if (vars !== null && typeof vars.health === "number") {
            this.health.set(id, vars.health)
          }
          break
        }
        case "resetDice": {
          if (mutation.reason === "consume" || mutation.reason === "elementalTuning") {
            this.boundary()
          }
          break
        }
        case "switchTurn":
        case "clearPhaseLogs":
        case "clearRoundLogs":
        case "stepRound": {
          this.boundary()
          break
        }
        case "changePhase": {
          // 收官（→ gameEnd）不是帧边界：收官一击的 `pushRoundSkillLog` 在同一 entry 内
          // 紧随其后（`changePhase → setWinner → pushRoundSkillLog → switchTurn`），
          // 若在此处 boundary() 会先把待决的收官伤害用 null emitter 结掉 ⇒ 落 other
          // （见头注第 5 条）。gameEnd 是终态相位，其后不会再产生新的行动帧，
          // 延后到随后的 switchTurn / entry 收尾结算不会让事件跨帧滞留。
          // 其余 changePhase（→ roll / action / end 等）保持帧边界语义不变。
          if (mutation.newPhase !== "gameEnd") {
            this.boundary()
          }
          break
        }
        default:
          break
      }
    }
    this.reconcileWithSnapshot(state, entryIndex, owners)
    this.resolvePending(this.emitter, hasReactionLog ? "reaction" : "other")
    this.logBefore = logAfter
    this.indexShields(state)
  }

  private emitterForEntity(state: unknown): Emitter | null {
    const def = definitionOf(state)
    const id = idOf(state)
    if (def === null || id === null) return null
    const who = this.whoTable.get(id)
    if (who === undefined) return null
    return { kind: sourceKindOfEntityType(def.type), definitionId: def.id, who }
  }

  /**
   * 处理一条 `modifyEntityVar`。
   * @returns 该变异是否是一次伤害事件（调用方据此推进 phaseDamageLog 施加方游标）
   */
  private handleModifyVar(
    mutation: Extract<Mutation, { type: "modifyEntityVar" }>,
    entryIndex: number,
    owners: DamageLogOwners,
    cursor: number,
  ): boolean {
    const id = idOf(mutation.state)
    const def = definitionOf(mutation.state)
    const vars = variablesOf(mutation.state)
    if (id === null || def === null || vars === null) return false

    if (def.type !== "character") {
      if (mutation.varName === "shield" && typeof vars.shield === "number") {
        const previous = this.shields.get(id)
        if (
          mutation.direction === "decrease" &&
          previous !== undefined &&
          previous > vars.shield
        ) {
          this.pendingShield += previous - vars.shield
        }
        this.shields.set(id, vars.shield)
        return false
      }
      if (
        mutation.direction === "decrease" &&
        (mutation.varName === "usage" ||
          mutation.varName === "duration" ||
          mutation.varName.startsWith("usagePerRound"))
      ) {
        const emitter = this.emitterForEntity(mutation.state)
        if (emitter !== null) this.emitter = emitter
      }
      return false
    }

    if (mutation.varName === "health" && typeof vars.health === "number") {
      const previous = this.health.get(id)
      this.health.set(id, vars.health)
      if (mutation.direction === "decrease") {
        if (previous === undefined) {
          this.warnings.push(
            `entry #${entryIndex}：角色 ${id} 的 HP 基线缺失 ⇒ 该次伤害量按 0 记（仍占用施加方配对位）`,
          )
        }
        this.pushEvent({
          kind: "damage",
          value: previous === undefined ? 0 : Math.max(0, previous - vars.health),
          shield: this.pendingShield,
          sideHint: owners.owners[cursor] ?? null,
          ko: previous !== undefined && previous > 0 && vars.health === 0,
          entryIndex,
          origin: "stream",
        })
        this.pendingShield = 0
        return true
      }
      if (previous === undefined) return false
      if (mutation.direction === "increase") {
        this.pushEvent({
          kind: "heal",
          value: Math.max(0, vars.health - previous),
          shield: 0,
          sideHint: this.emitter?.who ?? null,
          ko: false,
          entryIndex,
          origin: "stream",
        })
      }
      return false
    }

    if (mutation.varName === "energy" && typeof vars.energy === "number") {
      const previous = this.energy.get(id)
      this.energy.set(id, vars.energy)
      if (
        previous !== undefined &&
        mutation.direction === "increase" &&
        vars.energy > previous
      ) {
        this.pushEvent({
          kind: "energy",
          value: vars.energy - previous,
          shield: 0,
          sideHint: this.emitter?.who ?? null,
          ko: false,
          entryIndex,
          origin: "stream",
        })
      }
    }
    return false
  }

  // ── 收尾 ──

  private unattributedWarnings(): string[] {
    const lines: string[] = []
    const keys = [...this.unattributed.keys()].sort()
    for (const key of keys) {
      const bucket = this.unattributed.get(key)!
      const [kind, reason] = key.split("|")
      const disposition =
        reason === "side-unknown"
          ? "已忽略（不计入任何一侧）"
          : `已计入 ${reason === "reaction-log" ? "reaction" : "other"}`
      lines.push(
        `${bucket.events} 个${KIND_LABEL[kind] ?? kind}事件（合计 ${bucket.value} 点）无法机械归因到来源：${disposition}（首个 entry #${bucket.firstEntryIndex}）；原因：${REASON_LABEL[reason] ?? reason}`,
      )
    }
    return lines
  }

  /** 产出 `EventAttributionV1`（先结算残留待决事件，再汇总 totals） */
  finish(gameId: string): EventAttributionV1 {
    this.resolvePending(this.emitter)
    const bySource = [...this.rows.values()]
      .filter(
        (row) =>
          row.damage_dealt !== 0 ||
          row.effective_damage !== 0 ||
          row.healing_done !== 0 ||
          row.energy_given !== 0 ||
          row.ko_count !== 0,
      )
      .sort((a, b) => {
        if (b.damage_dealt !== a.damage_dealt) {
          return b.damage_dealt - a.damage_dealt
        }
        if (b.effective_damage !== a.effective_damage) {
          return b.effective_damage - a.effective_damage
        }
        if (a.source_kind !== b.source_kind) {
          return a.source_kind < b.source_kind ? -1 : 1
        }
        return a.definition_id - b.definition_id
      })
    const totals: EventAttributionV1["totals"] = {
      damage_dealt: 0,
      effective_damage: 0,
      healing_done: 0,
      energy_given: 0,
      ko_count: 0,
    }
    for (const row of bySource) {
      totals.damage_dealt += row.damage_dealt
      totals.effective_damage += row.effective_damage
      totals.healing_done += row.healing_done
      totals.energy_given += row.energy_given
      totals.ko_count += row.ko_count
    }
    return {
      schema_version: "event_attr.v1",
      game_id: gameId,
      side: this.side,
      by_source: bySource,
      totals,
      warnings: [
        ...this.warnings,
        ...this.unattributedWarnings(),
        "口径：damage_dealt = Σ(实际扣减 HP + 护盾吸收量)，溢出不可观测 ⇒ 为下界；effective_damage = Σ(实际扣减 HP)；两者之差 = 护盾吸收量",
      ],
    }
  }
}

/**
 * L0 事件层机械归因（纯函数）。
 *
 * @param entries `deserializeGameStateLog(data, raw)` 的输出（按时间序，不可为空以外的假设）
 * @param side    归因视角 = 伤害施加方 / 治疗与充能来源方
 * @param gameId  局标识（写进报告；调用方自定，如所在目录名）
 */
export function computeEventAttribution(
  entries: readonly GameStateLogEntry[],
  side: 0 | 1,
  gameId: string,
): EventAttributionV1 {
  const accumulator = new EventAttributionAccumulator(side)
  if (entries.length === 0) {
    accumulator.warnings.push("状态日志为空（0 条 entry）：无法归因")
  } else if ((entries[0].mutations?.length ?? 0) > 0) {
    accumulator.warnings.push(
      `entry #0 带 ${entries[0].mutations?.length ?? 0} 条变异，但首条 entry 没有「前一条」可差分 ⇒ 该条的 HP/能量增量不可观测（已跳过增量计算）`,
    )
  }
  entries.forEach((entry, index) => accumulator.handleEntry(index, entry))
  return accumulator.finish(gameId)
}
