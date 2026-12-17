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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * tactical-dice-slate —— 产骰牌打出之后**重新向引擎要一份真实动作 RPC**（三态产骰检查的引擎侧实现）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * 模块二「三态产骰检查与影子求值约束」：打出产骰牌之后，下一拍**引擎实际会下发**的那张表是什么。
 *
 * ## 为什么不是「在旧表上重算费用」
 *
 * 最初的实现是在原动作表上按骰面复算 `validity` / `autoSelectedDice`，把 `preview` 原样留用。
 * 那不是证明，只是看起来像：
 *
 * 1. **`preview` 会陈旧**：`preview` 是 `ActionPreviewer` 在**出牌那一刻**算出来的读数
 *    （`packages/core/src/preview.ts`），加骰 / 消牌 / 卡费变化之后没有任何契约保证它仍然成立。
 *    规则链的 `then.kills` / `then.damage_min` 恰恰读 `preview`：陈旧的 `preview` 会让
 *    合法候选**看起来不满足** then，链子一路落到 `declareEnd`，于是三态聚合得到一个
 *    **假 `block`**（把本该打出的产骰牌拦掉）——这是本模块最不能犯的错。
 * 2. **新 VALID 条目没有 `preview`**：引擎对非 VALID 条目**不算** preview
 *    （`preview.ts` 的 `modifyAndPreview` 在 `validity !== VALID` 时直接返回）。0 骰时那些
 *    `NO_DICE` 的技能/牌被「重算」成 VALID 之后仍然带着空 `preview`，同样是假读数。
 * 3. **骰序会影响选骰**：`chooseDice` 的取骰方向与调和的 `findLast` 都依赖骰池顺序，而引擎
 *    每次 `resetDice` 都会用 `sortDice` 规范化（`packages/core/src/utils.ts`）。手工拼一个
 *    `priorDice + added` 的数组得到的 `autoSelectedDice` 可能与引擎不同，进而让
 *    `spendsGeneratedDie` 的归因翻面。
 *
 * 所以这里**不重算**：把「公开视图 + 本次产骰假设」还原成一份引擎状态，让引擎自己产出
 * 整张动作表（含 `preview`、`autoSelectedDice`、`validity`）。
 *
 * ## 四步（每一步都可证，任何一步不成立就 `null`）
 *
 * 1. **克隆**：`openPublicCloneFromView({view, side, data})`（`tactical-public-engine.ts` 的
 *    生产入口，公开信息投影 + 确定性重建；不读隐藏信息）。
 * 2. **副作用审计**：**对账不能代替安全性**——它只证明"出牌前那张表"，证明不了"加骰之后"。
 *    场上任何实体（双方的角色装备/天赋、战斗状态、召唤物、支援及其附着）只要监听
 *    `onGenerateDice` / `onPlayCard` / `onBeforePlayCard` / `onUseSkill` / `beforeAction` 之类，
 *    或用了 `listenToAll`（`ListenTo.All`），就可能在产骰之后产生本模块看不见的副作用
 *    （存骰支援、立本/桓那兰那、`beforeAction` 类支援）⇒ 直接 `null`。存骰支援弃权是允许的。
 * 3. **对账（本模块的自证步骤）**：在克隆的**出牌前**状态上让引擎重新产出一张表，与调用方
 *    传进来的真实 `actions` 逐条比对（`preview` 也在比对范围内）。不相等 ⇒ 克隆在这张局面
 *    上不可信（或调用方传的不是整张表，例如只给了 VALID 子集）⇒ `null`。
 *    这一步把「克隆忠实度」和「传入表完整性」变成**同一个可执行判据**，也让本模块的
 *    protobuf 序列化在每次调用时都被真引擎的产物校验一次。
 * 4. **产骰后的表**：在克隆状态上只改三处——扣掉根动作打出的牌、骰池换成
 *    `出牌后骰池 + 本次产出`（经引擎 `resetDice` 的 `sortDice` 规范化）、秘传牌置
 *    `legendUsed`——再向引擎要一张表。这张表就是返回值。
 *
 * ## 三处打牌副作用（提案模块二的扣牌 / 秘传 / 调和）
 *
 * - **扣牌**：根牌离开手牌；它的 `playCard` 条目与对应的 `elementalTuning` 条目由引擎自然消失
 *   （调和是「弃一张手牌」，牌不在手里就没有这条）。
 * - **秘传**：`.legend()` 牌被引擎置 `legendUsed = true`（`packages/core/src/game.ts` 的
 *   `playCard` 分支按 `tags.includes("legend")` 判定）；其余秘传牌的 `!legendUsed` 过滤随之
 *   转假，这一点同样由引擎自己算出，不由本模块推断。
 * - **调和**：调和条目引擎对每张手牌恒发（`game.ts` 的 Cards & Elemental Tuning 段），
 *   骰子一到手，可调性由引擎按 `findLast(d => d !== 目标元素 && d !== OMNI)` 判定。
 *
 * ## 已审计的产骰牌（唯一白名单）
 *
 * - `330002` 磐岩盟契（秘传）：`.generateDice("randomElement", 2)` ⇒ 2 枚**互不相同**的
 *   基础元素骰（`packages/data/src/cards/event/legend.ts`）；
 * - `331101/331201/331301/331401/331501/331601/331701` 元素共鸣：交织之冰/水/火/雷/风/岩/草：
 *   `.generateDice(<元素>, 1)` ⇒ 1 枚固定元素骰（`packages/data/src/cards/event/other.ts`）。
 *
 * `added` 与牌面规格不符（枚数 / 互异 / 元素域）一律 `null`：那不是在重算这张牌的产出。
 */

import { CURRENT_VERSION, Game, type GameData, type GameState, type Mutation, type Version } from "@gi-tcg/core"
import { ActionValidity, PbDiceType, PbEntityArea, PbMoveEntityReason, PbPhaseType, PbReactionType, type DiceType } from "@gi-tcg/typings"
import { checkDice } from "@gi-tcg/utils"
import type { ActionInfoWithModification } from "../adapters/internal-types.js"
import { getCachedLegalActionsWithMeta } from "../adapters/legal-actions-cache.js"
import type { RpcAction } from "./action-match.js"
import type { PbViewState } from "./fields.js"
import { demandOfCost } from "./spend-planner.js"
import { resolveTacticalVersion, trustedDiceReadSetOf } from "./tactical-audit.js"
import { openPublicCloneFromView } from "./tactical-public-engine.js"

/** 观察面 schema（改动即口径断点） */
export const DICE_SLATE_SCHEMA = "tactical-dice-slate/1" as const

/**
 * 引擎骰池上限（`packages/core/src/base/state.ts` 的 `maxDiceCount` 缺省值）。
 *
 * 视图（proto `State`）**不携带** `config`。`generateDice` 会按上限截断
 * （`packages/core/src/builder/context/skill.ts`），截断时 `added` 就不再是完整产出，
 * 因此这里取缺省值并把越界一律弃权。
 */
export const ENGINE_MAX_DICE_COUNT = 16

/** 基础元素骰的闭集（与引擎 `generateDice` 的 `randomElement` 域同域：不含万能、不含脱敏） */
export const BASE_DICE_FACES: readonly PbDiceType[] = [
  PbDiceType.CRYO,
  PbDiceType.HYDRO,
  PbDiceType.PYRO,
  PbDiceType.ELECTRO,
  PbDiceType.ANEMO,
  PbDiceType.GEO,
  PbDiceType.DENDRO,
]

/** 产骰牌的**公开规格**：只写「产出什么形状的骰子」，不写「实际掷出什么」 */
export type AuditedDiceProduction =
  | { readonly kind: "distinct"; readonly count: number }
  | { readonly kind: "fixed"; readonly face: PbDiceType; readonly count: number }

export const AUDITED_DICE_PRODUCERS: ReadonlyMap<number, AuditedDiceProduction> = new Map<
  number,
  AuditedDiceProduction
>([
  [330002, { kind: "distinct", count: 2 }],
  ...BASE_DICE_FACES.map(
    (face, index) =>
      [331101 + 100 * index, { kind: "fixed", face, count: 1 }] as [
        number,
        AuditedDiceProduction,
      ],
  ),
])

export function auditedDiceProductionOf(cardDefId: number): AuditedDiceProduction | undefined {
  return AUDITED_DICE_PRODUCERS.get(cardDefId)
}

export function isAuditedDiceProducer(cardDefId: number): boolean {
  return AUDITED_DICE_PRODUCERS.has(cardDefId)
}

// ── 动作表：引擎 info → protobuf `Action` ─────────────────────────────────

/**
 * `ActionInfoWithModification` ⇒ RPC 上的 `Action`。
 *
 * 与 `packages/core/src/io.ts` 的 `exposeAction` 同形（core 未导出它）。**不是**第二个真相
 * 来源：每次调用都会用真引擎在出牌前状态产物校验一次（{@link sameTable}），上游口径一变
 * 就会退化成 `null` 而不是静默算错。
 */
function toRpcAction(info: ActionInfoWithModification): RpcAction {
  const base = {
    requiredCost: [...info.cost.entries()].map(([type, count]) => ({
      type: type as never,
      count,
    })),
    autoSelectedDice: [...info.autoSelectedDice] as PbDiceType[],
    validity: info.validity,
    preview: info.preview ?? [],
    isFast: info.fast,
  }
  switch (info.type) {
    case "useSkill":
      return {
        action: {
          $case: "useSkill",
          value: {
            skillDefinitionId: info.skill.definition.id,
            targetIds: info.targets.map((target) => target.id),
            mainDamageTargetId: info.mainDamageTargetId,
          },
        },
        ...base,
      } as unknown as RpcAction
    case "playCard":
      return {
        action: {
          $case: "playCard",
          value: {
            cardId: info.skill.caller.id,
            cardDefinitionId: info.skill.caller.definition.id,
            targetIds: info.targets.map((target) => target.id),
            willBeEffectless: info.willBeEffectless,
          },
        },
        ...base,
      } as unknown as RpcAction
    case "switchActive":
      return {
        action: {
          $case: "switchActive",
          value: {
            characterId: info.to.id,
            characterDefinitionId: info.to.definition.id,
          },
        },
        ...base,
      } as unknown as RpcAction
    case "elementalTuning":
      return {
        action: {
          $case: "elementalTuning",
          value: {
            removedCardId: info.card.id,
            targetDice: info.result as PbDiceType,
          },
        },
        ...base,
      } as unknown as RpcAction
    case "declareEnd":
      return { action: { $case: "declareEnd", value: {} }, ...base } as unknown as RpcAction
  }
}

/** 让引擎产出「该状态下会下发的那张表」（纯 `availableActions()`，**不**跑相位机） */
export async function rpcTableOf(state: GameState): Promise<RpcAction[]> {
  const { full } = await getCachedLegalActionsWithMeta(state)
  return full.map(toRpcAction)
}

/**
 * 视图里**已知**的实体 id 集合（角色、手牌、牌堆、场上实体及其附着）。
 *
 * 预览里的 id 分三类，必须区别对待：
 * - **本预览自己发号的临时 id**（`createEntity` / `createCharacter` / `createAttachment`
 *   造出来的状态/召唤物/附着）：数字由各自的 `state.iterators.id` 迭代器分配
 *   （`packages/core/src/base/mutation.ts` 的 `value.id = draft.iterators.id--`），克隆与 live
 *   必然不同，**位数都可能不同**。这类 id 不承载语义 ⇒ 按**首次出现顺序**重命名成
 *   `temp#0`、`temp#1`…（alpha-renaming）。判定依据是**预览自己的结构**（它定义了这个 id），
 *   不是"数字恰好不在视图里"——后者会让结果取决于撞号运气（见 {@link createdIdsOf}）。
 * - **已知实例**（`sourceId` / `targetId` / `entityId` / `characterId` / `masterCharacterId` …）
 *   指向双方本来就存在的实体，两边必须**逐值相等**。
 * - **既不在视图里、又不是本预览造的** id：无法认证 ⇒ 调用方必须弃权
 *   （{@link uncertifiableIdsOf}），绝不重命名后当成相等。
 */
function publicIdsOf(state: PbViewState): Set<number> {
  const ids = new Set<number>()
  for (const player of state.player) {
    for (const character of player.character) {
      ids.add(character.id)
      for (const entity of character.entity ?? []) {
        ids.add(entity.id)
        for (const attachment of entity.attachment ?? []) ids.add(attachment.id)
      }
    }
    for (const entity of [...(player.combatStatus ?? []), ...(player.summon ?? []), ...(player.support ?? [])]) {
      ids.add(entity.id)
      for (const attachment of entity.attachment ?? []) ids.add(attachment.id)
    }
    for (const card of player.handCard ?? []) ids.add(card.id)
    for (const card of player.pileCard ?? []) ids.add(card.id)
  }
  return ids
}

/** `xxxId` 形状且**不是**定义 id（定义 id 是稳定数据，不能重命名） */
function isInstanceIdKey(key: string): boolean {
  if (key.toLowerCase().endsWith("definitionid")) return false
  return key === "id" || key === "Id" || key.endsWith("Id")
}

/** 发号型 exposed mutation：`$case` ⇒ 新实体所在的字段名（`prefix.proto` 的 oneof 一一对应） */
const CREATED_ID_PATHS: ReadonlyMap<string, string> = new Map([
  ["createCharacter", "character"],
  ["createEntity", "entity"],
  ["createAttachment", "attachment"],
])

/**
 * 这份预览**自己发号**的实例 id。
 *
 * 只认 `CreateCharacterEM.character` / `CreateEntityEM.entity` / `CreateAttachmentEM.attachment`
 * 三处（`proto/mutation.proto` 的 oneof 里只有这三个 case 会分配新 id，
 * `packages/core/src/base/mutation.ts` 的 `iterators.id--` 也只在这三处）。
 *
 * 为什么必须按结构认、不能按"数字不在视图里"认：live 的 id 迭代器与实体 id 同源同向递减，
 * 在**某个**局面里它发的新号完全可能正好落在既有 id 上（fixture 手写 id 时尤其容易）。
 * 那样 live 侧这个 id 会被当成"已知实例"原样保留，而克隆侧同一个创建的 id 不在视图里会被
 * 重命名 ⇒ 两侧对不上，得到假 `blocked`。反过来，如果两侧都按结构重命名，
 * 这个 id 无论数字是什么都归约到同一个 `temp#k`。
 */
function createdIdsOf(preview: readonly unknown[] | undefined): Set<number> {
  const created = new Set<number>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry)
      return
    }
    if (value === null || typeof value !== "object") return
    const record = value as Record<string, unknown>
    for (const [key, entry] of Object.entries(record)) {
      if (key === "mutation" && entry !== null && typeof entry === "object") {
        const mutation = entry as { $case?: unknown; value?: Record<string, unknown> }
        const field = typeof mutation.$case === "string" ? CREATED_ID_PATHS.get(mutation.$case) : undefined
        const createdEntity = field === undefined ? undefined : mutation.value?.[field]
        if (createdEntity !== null && typeof createdEntity === "object") {
          const id = (createdEntity as Record<string, unknown>).id
          if (typeof id === "number") created.add(id)
        }
      }
      visit(entry)
    }
  }
  visit(preview ?? [])
  return created
}

/**
 * 这份预览里**无法认证**的实例 id：既不在 `knownIds` 里，也不是本预览自己发号的。
 *
 * 返回 `null` = 全部可认证。否则调用方必须弃权（"reconstruct unknowns → abstain"）：这类 id
 * 指向一个上一拍就该存在、但公开视图没有给出来的实体，本模块无法证明它对应同一个对象。
 */
function uncertifiableIdsOf(
  preview: readonly unknown[] | undefined,
  knownIds: ReadonlySet<number>,
): number[] | null {
  const created = createdIdsOf(preview)
  const unknown = new Set<number>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry)
      return
    }
    if (value === null || typeof value !== "object") return
    const record = value as Record<string, unknown>
    for (const [key, entry] of Object.entries(record)) {
      if (typeof entry === "number" && isInstanceIdKey(key) && !knownIds.has(entry) && !created.has(entry)) {
        unknown.add(entry)
      }
      visit(entry)
    }
  }
  visit(preview ?? [])
  return unknown.size === 0 ? null : [...unknown]
}

/**
 * 把一张动作表的预览正规化成**语义等价类**：已知实例 id 原样、本预览自造的临时 id 按首次
 * 出现顺序 alpha-renaming。逐字段全量参与比较（不做"只看长度"这类漏报式弱化）。
 */
function normalizePreview(preview: readonly unknown[] | undefined, knownIds: ReadonlySet<number>): unknown {
  const created = createdIdsOf(preview)
  const aliases = new Map<number, string>()
  const aliasOf = (id: number): string => {
    const existing = aliases.get(id)
    if (existing !== undefined) return existing
    const alias = `temp#${aliases.size}`
    aliases.set(id, alias)
    return alias
  }
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(record)) {
        if (typeof entry === "number" && isInstanceIdKey(key) && created.has(entry)) {
          // 本预览自造的临时 id：alpha-renaming（不丢弃，避免把真差异一起抹掉）。
          out[key] = aliasOf(entry)
          continue
        }
        out[key] = walk(entry)
      }
      return out
    }
    return value
  }
  return walk(preview ?? [])
}

/** Exact RPC semantics. Known instance IDs must survive reconstruction; only
 * IDs allocated by this action's own preview may be renamed. Key insertion
 * order is not protobuf data; action, payment, target and mutation order is. */
export function samePublicRpcSlate(view: PbViewState, live: readonly RpcAction[], rebuilt: readonly RpcAction[]): boolean {
  if (live.length !== rebuilt.length) return false
  const known = publicIdsOf(view)
  const key = (a: RpcAction): string | null => {
    const created = createdIdsOf(a.preview)
    if ([...created].some(id => known.has(id)) || uncertifiableIdsOf(a.preview, known)) return null
    const v = a.action
    if (!v) return null
    const ids = v.$case === "useSkill" ? [...v.value.targetIds, ...(v.value.mainDamageTargetId == null ? [] : [v.value.mainDamageTargetId])]
      : v.$case === "playCard" ? [v.value.cardId, ...v.value.targetIds]
      : v.$case === "switchActive" ? [v.value.characterId] : v.$case === "elementalTuning" ? [v.value.removedCardId] : []
    if (ids.some(id => !known.has(id))) return null
    const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable)
      : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, stable(x)])) : v
    return JSON.stringify(stable({ ...a, preview: normalizePreview(a.preview, known) }))
  }
  return live.every((action, i) => { const k = key(action); return k !== null && k === key(rebuilt[i]!) })
}

// ── 副作用审计（对账**不能**代替安全性）──────────────────────────────────

/**
 * 本路径（打出根牌 → 产骰 → 下一个 `action` RPC）**必然**会触发的事件。
 *
 * **名字一律照 `packages/core/src/base/skill.ts` 的 `EVENT_MAP`（`EventNames`）**，不臆造：
 * 这个集合里出现一个不存在的名字，就等于那条审计永远为假（漏报）；漏掉一个真实名字，就等于
 * 放过一个真会触发的实体（同样漏报）。
 *
 * 出处（`packages/core/src/game.ts`）：
 * - 根 `playCard` 执行前：`onBeforePlayCard` / `onPlayCard`；
 * - 进入该玩家行动相位、**下一个真实动作 RPC 之前**（L736）：`onBeforeAction`；
 * - 动作执行时（L773–777）：`modifyAction0` / `modifyAction1` / `modifyAction2` /
 *   `modifyAction3` / `modifyAction4`——**五个都会跑**，只认 `modifyAction2` 会漏掉
 *   「增骰、减无色」（`modifyAction0`）、「减有色」（`modifyAction1`）、
 *   「蒂玛乌斯 & 瓦格纳」（`modifyAction3`）、「快速行动」（`modifyAction4`）；
 * - 动作结算完成后（L923）：`onAction`；
 * - 产骰：`onGenerateDice`；根牌离手/被弃置：`onDispose`。
 *
 * 已审计的两类产骰牌（330002 的 `generateDice("randomElement", 2)`、3311xx 的
 * `generateDice(<元素>, 1)`）**自身效果只有产骰**，不会创建实体、不抽牌、不切换、不造成
 * 伤害，所以这里不需要把 `onEnter` / `onHandCardInserted` / `modifyDamage*` 等算进来——
 * 它们在这条路径上不会被这两张牌点火。反过来，任何实体只要监听上面任意一个事件，就可能在
 * "加骰之后"产生本模块看不见的副作用 ⇒ 一律弃权。
 */
export const PATH_TRIGGERS: ReadonlySet<string> = new Set([
  "onBeforePlayCard",
  "onPlayCard",
  "onBeforeAction",
  "replaceAction",
  "modifyAction0",
  "modifyAction1",
  "modifyAction2",
  "modifyAction3",
  "modifyAction4",
  "onAction",
  "onGenerateDice",
  "onDispose",
])

/**
 * 会在本路径上改变 **extension 状态**（`extensions[].state`，视图与克隆都不携带其现值）的
 * 事件子集：`mutateWhen(...)` 的注册事件里，与上面路径相交的那些。
 *
 * 实测 `packages/data/src` 里带 `mutateWhen` 的事件共 6 种：`onDamageOrHeal`×4、
 * `onPlayCard`×3、`onDispose`×2、`onRoundEnd`×1、`onActionPhase`×1、`onAction`×1。
 * 其中 `onPlayCard` / `onDispose` / `onAction` 落在本路径上 ⇒ 它们会改写本模块重建不出的
 * extension 状态（克隆里 `extensions[].state` 只是定义初值）。
 */
export const EXTENSION_PATH_TRIGGERS: ReadonlySet<string> = new Set([
  "onBeforePlayCard",
  "onPlayCard",
  // `game.ts` L736：下一个真实动作 RPC 之前必触发，extension 也可能在此改写历史。
  "onBeforeAction",
  "replaceAction",
  "modifyAction0",
  "modifyAction1",
  "modifyAction2",
  "modifyAction3",
  "modifyAction4",
  "onAction",
  "onDispose",
])

/**
 * 一个已构建技能定义里**真正影响"会不会被触发"**的字段。
 *
 * 口径（照 `packages/core/src/base/skill.ts` 的定义类型，不猜）：
 * - 主动技能：`triggerOn === "initiative"`（`InitiativeSkillDefinition`）。它不是触发式技能，
 *   只在被主动选取时执行 ⇒ 与"出牌之后会不会自己冒出来"无关，必须跳过。
 * - 触发式技能：`triggerOn` 是 `EventNames` 里的字符串，命中本路径的事件集才可疑。
 * - `listenTo` **不在已构建的定义里**（`TriggeredSkillDefinition` 只有
 *   `type/id/ownerType/skillType/triggerOn/initiativeSkillConfig/filter/action/usagePerRoundVariableName`），
 *   它只是 builder 用来生成 `filter` 的入参（`ListenTo.All` 会被翻译成 filter 里的目标范围）。
 *   因此**不能**按 `skill.listenTo` 审计——那个字段恒 `undefined`，按它判会变成永不弃权的漏报。
 */
/** Check all definitions, never an opponent's cards. A self-subject listener cannot
 * fire for an untouched hidden card. Callers must separately prove that the
 * subject of a discard/insert event is NOT such a card. An exposed attachment
 * is unsupported; for redacted attachments the registry, not the empty array
 * in exposeEntity(hide=true), bounds the possible listeners. */
export function hasInertHiddenCardListeners(data: GameData, version: Version, events: ReadonlySet<string>): boolean {
  return inertHiddenListeners(data, version, events, false)
}

function inertHiddenListeners(data: GameData, version: Version, events: ReadonlySet<string>, onlySelfSwitches: boolean): boolean {
  const resolution = resolveTacticalVersion({ data, gameVersion: version })
  if (!resolution.ok || !resolution.audited) return false
  for (const def of data.entities.values()) {
    if (!["eventCard", "support", "equipment"].includes(def.type)) continue
    for (const s of def.skills) {
      if (s.triggerOn === "initiative" || !events.has(s.triggerOn)) continue
      if (onlySelfSwitches && s.triggerOn === "onSwitchActive" && s.hiddenZoneFilter === "ownSwitchInHand") continue
      if (s.hiddenZoneFilter !== "excluded" && s.hiddenZoneFilter !== "onlyEventSubject") return false
    }
  }
  return ![...data.attachments.values()].some(a => a.skills.some(s => events.has(s.triggerOn)))
}

// Only these active skills have been checked here: Raiden, Klee and Nilou
// depend on the public board (Klee: talent, Nilou: team elements); none draws,
// reads skill history, or has a plunging-dependent cost/filter/preview.
const PREVIEW_SKILLS = new Set([14071,14072,14073,13061,13062,13063,12081,12082,12083])
const PREVIEW_CARDS = new Set([...AUDITED_DICE_PRODUCERS.keys(), 331102,331302,332004,332023])
// Eye: modifies own burst; Chakra: visible chakra and public equipment; mimic,
// wharf and Timmie: no action-window effect. Sumeru's cost filter checks the
// skill/talent's side BEFORE consulting that side's hand/dice counts.
const PREVIEW_FIELD = new Set([114071,114072,122012,321001,321010,322007])
function previewReadScope(view: PbViewState, data: GameData, version: Version, actions: readonly RpcAction[]): string | undefined {
  for (const action of actions) {
    const v = action.action
    if (v?.$case === "playCard" && !PREVIEW_CARDS.has(v.value.cardDefinitionId)) return `card:${v.value.cardDefinitionId}`
    if (v?.$case === "useSkill" && !PREVIEW_SKILLS.has(v.value.skillDefinitionId)) return `skill:${v.value.skillDefinitionId}`
  }
  for (const p of view.player) {
    // Passive skills that run on battle begin cannot be reached by these
    // previews; revive is not an effect of any admitted skill or card.
    for (const c of p.character) {
      if (data.characters.get(c.definitionId)?.skills.some(s => s.triggerOn !== "initiative" && s.triggerOn !== "onBattleBegin" && s.triggerOn !== "onRevive")) return `passive:${c.definitionId}`
      // Fatui Agent's Stealth reads public damage type and its visible usage.
      const unsupported = c.entity.find(e => ![114072,123011,123012].includes(e.definitionId))
      if (unsupported) return `unaudited character equipment/status:${unsupported.definitionId}`
    }
    if ([...p.support, ...p.summon, ...p.combatStatus].some(e => !PREVIEW_FIELD.has(e.definitionId))) return "unaudited field entity"
  }
  // Use the registry's own trigger names rather than guessing event spelling.
  // The admitted actions do not end/advance the phase (even declareEnd is
  // previewed only, by ActionPreviewer); the Strategize preview is opaque.
  const events = new Set<string>([...data.entities.values(), ...data.attachments.values()].flatMap(d => d.skills.map(s => s.triggerOn)))
  for (const s of ["onEndPhase", "onActionPhase", "onRoundEnd", "onBattleBegin"]) events.delete(s)
  return inertHiddenListeners(data, version, events, true) ? undefined : "hidden preview listener"
}

function isActiveSkillTrigger(triggerOn: unknown): boolean {
  return triggerOn === "initiative"
}

/**
 * 该定义的触发式技能里，第一个命中 `triggers` 的（诊断标签 `定义id:事件`）；没有则 `null`。
 *
 * 只看 `triggerOn`，不碰 `listenTo`（理由见 {@link isActiveSkillTrigger}）。
 */
function unprovenTriggerOf(
  definition: { readonly id: number; readonly skills?: readonly unknown[] },
  triggers: ReadonlySet<string>,
): string | null {
  for (const skill of definition.skills ?? []) {
    const record = skill as { triggerOn?: unknown }
    if (isActiveSkillTrigger(record.triggerOn)) continue // 主动技能，不是触发
    if (typeof record.triggerOn === "string" && triggers.has(record.triggerOn)) {
      return `${definition.id}:${record.triggerOn}`
    }
  }
  return null
}

/**
 * 从**原始公开视图**取"此刻真的在场/在手"的定义 id 集合。
 *
 * 行动克隆重建可认证的角色装备/状态及其变量；审计先以原始视图为准，
 * 再检查克隆的变量/附着认证结果，不把“投影里没有”当成原局面没有。
 */
function presentDefinitionIdsOf(view: PbViewState): { ids: Set<number>; attachments: Set<number> } {
  const ids = new Set<number>()
  const attachments = new Set<number>()
  const collectEntity = (entity: {
    definitionId?: number
    attachment?: readonly { definitionId?: number }[]
  }): void => {
    if (typeof entity.definitionId === "number" && entity.definitionId !== 0) {
      ids.add(entity.definitionId)
    }
    for (const attachment of entity.attachment ?? []) {
      if (typeof attachment.definitionId === "number" && attachment.definitionId !== 0) {
        attachments.add(attachment.definitionId)
      }
    }
  }
  for (const player of view.player ?? []) {
    for (const character of player.character ?? []) {
      if (typeof character.definitionId === "number" && character.definitionId !== 0) {
        ids.add(character.definitionId)
      }
      for (const entity of character.entity ?? []) collectEntity(entity)
    }
    for (const entity of [...(player.combatStatus ?? []), ...(player.summon ?? []), ...(player.support ?? [])]) {
      collectEntity(entity)
    }
    // 对手手牌的定义和附着数组均会被脱敏；缺失不能证明无附着。
    // 未知手牌与附着的可能触发面由版本数据注册表另行校验。
    for (const card of player.handCard ?? []) collectEntity(card)
  }
  return { ids, attachments }
}

/**
 * 场上/手牌的定义复查：**任何**可能在本路径上被触发、或会读本模块重建不出的私有状态的
 * 定义，都返回诊断标签（调用方据此弃权）。
 *
 * 覆盖四类（缺一即漏报）：角色定义本身（被动/天赋）、角色装备与状态（视图 `character.entity`）、
 * 场实体（战斗状态/召唤物/支援及其附着）、以及**持牌**（含其附着）。
 *
 * 返回 `null` = 无可证副作用。
 */
function unprovenSideEffectOf(
  view: PbViewState,
  data: GameData,
  costOnlyDefIds: readonly number[],
): string | null {
  const { ids, attachments } = presentDefinitionIdsOf(view)
  const costOnly = new Set(costOnlyDefIds)
  // 悬空/未识别的定义一律 fail closed：连"它会不会监听"都答不出来。
  for (const definitionId of [...ids, ...attachments]) {
    const known =
      data.entities.get(definitionId) !== undefined ||
      data.characters.get(definitionId) !== undefined ||
      data.attachments.get(definitionId) !== undefined
    if (!known) return `${definitionId}:unknown-definition`
  }
  for (const definitionId of ids) {
    const definition =
      data.characters.get(definitionId) ?? data.entities.get(definitionId) ?? data.attachments.get(definitionId)
    if (definition === undefined) return `${definitionId}:unknown-definition`
    // 1) 监听本路径事件 ⇒ 可能在加骰之后产生看不见的副作用。
    const trigger = unprovenTriggerOf(definition as { id: number; skills?: readonly unknown[] }, PATH_TRIGGERS)
    // place.ts: Sumeru City's only modifyAction2 requires a skill or talent.
    // Neither generator matches it. Leave it in the clone so that qualifying
    // candidates on BOTH slates still pay their real, possibly discounted cost.
    if (trigger !== null && !(definitionId === 321010 && trigger === "321010:modifyAction2")) return trigger
    // 本路径暂不覆盖这些改费附着，不能用根表对账证明未来费用相同。
    if (costOnly.has(definitionId)) return `${definitionId}:cost-only-not-reconstructed`
    // 3) 消费 **隐藏 extension 状态**的在场定义 ⇒ 不可证，一律弃权。
    //    不能假设"定义初值可靠"：extension 状态在整局里累积（例如"本局打出过的行动牌"），
    //    即使它只在别的时机 `mutateWhen`，生产的动作/预览也可能依赖这段**历史**；而视图与
    //    克隆都不携带 `extensions[].state` 的现值，出牌前表对账也证明不了产骰之后。
    const extensionId = associatedExtensionIdOf(definition as { skills?: readonly unknown[] })
    if (extensionId !== null) return `${definitionId}:hidden-extension-state:${extensionId}`
  }
  for (const definitionId of attachments) {
    const definition = data.attachments.get(definitionId) ?? data.entities.get(definitionId)
    if (definition === undefined) return `${definitionId}:unknown-definition`
    const trigger = unprovenTriggerOf(definition as { id: number; skills?: readonly unknown[] }, PATH_TRIGGERS)
    if (trigger !== null) return trigger
    if (costOnly.has(definitionId)) return `${definitionId}:cost-only-not-reconstructed`
    const extensionId = associatedExtensionIdOf(definition as { skills?: readonly unknown[] })
    if (extensionId !== null) return `${definitionId}:hidden-extension-state:${extensionId}`
  }
  return null
}

/** 该定义是否关联了 extension（`SkillDefinitionBase.associatedExtensionId`） */
function associatedExtensionIdOf(definition: { readonly skills?: readonly unknown[] }): number | null {
  for (const skill of definition.skills ?? []) {
    const record = skill as { associatedExtensionId?: unknown }
    if (typeof record.associatedExtensionId === "number" && record.associatedExtensionId !== 0) {
      return record.associatedExtensionId
    }
  }
  return null
}


// ── 主入口 ────────────────────────────────────────────────────────────────

/** 产骰之后的面 */
export interface DiceProbeSurface {
  /** 产骰之后的玩家视角状态（只有骰池 / 手牌 / 秘传标志三处变化） */
  readonly state: PbViewState
  /** 产骰之后**引擎会下发**的那张表（含 preview，条目顺序 = 引擎枚举顺序） */
  readonly actions: RpcAction[]
  /**
   * 根动作付完费、产骰**之前**的骰池。
   *
   * 调用方据此判断「下一拍用掉的是不是刚产出的骰子」（`tactical-card-guard.ts` 的
   * `spendsGeneratedDie`）：支付里出现 `priorDice` 里没有的面 ⇒ 必然消费了一枚新骰。
   */
  readonly priorDice: PbDiceType[]
}

function countOf(dice: readonly PbDiceType[], face: PbDiceType): number {
  return dice.filter((entry) => entry === face).length
}

/** 多重集删除：删不掉 ⇒ `null`（不猜） */
function removeFaces(pool: readonly PbDiceType[], remove: readonly PbDiceType[]): PbDiceType[] | null {
  const remaining = [...pool]
  for (const face of remove) {
    const index = remaining.indexOf(face)
    if (index < 0) return null
    remaining.splice(index, 1)
  }
  return remaining
}

/** `added` 是否恰好是牌面规格的一种产出（枚数、互异、元素域三项都要对上） */
function matchesProduction(
  production: AuditedDiceProduction,
  added: readonly PbDiceType[],
): boolean {
  if (added.length !== production.count) return false
  if (production.kind === "fixed") return added.every((face) => face === production.face)
  if (!added.every((face) => BASE_DICE_FACES.includes(face))) return false
  return new Set(added).size === added.length
}

/**
 * 弃权门闭集（诊断用）。**每一道门都对应下面 {@link diceProbeAfterDetailed} 里的一处
 * `return refuse(...)`**；抛错的门按 `engine-error` 归纳。
 *
 * 生产调用方只看 `undefined`/`null`；诊断（单测、trace）用这个名字定位"到底是哪道门拒绝"，
 * 免得靠猜。
 */
export type DiceProbeRefusal =
  | "bad-side"
  | "not-action-phase"
  | "not-my-turn"
  | "game-ended"
  | "self-declared-end"
  | "root-not-play-card"
  | "root-not-valid"
  | "root-effectless"
  | "root-targeted"
  | "root-not-audited-producer"
  | "production-spec-mismatch"
  | "root-definition-missing"
  | "legend-already-used"
  | "root-card-not-in-hand"
  | "payment-exceeds-pool"
  | "payment-does-not-satisfy-cost"
  | "dice-overflow"
  | "no-audited-dice-version"
  | "producer-not-in-read-set"
  | "version-not-certifiable"
  | `clone-rejected:${string}`
  | "unproven-side-effect"
  | "hand-attachments-present"
  | "opponent-hand-unprovable"
  | "before-table-mismatch"
  | "hidden-zone-preview"
  | "uncertifiable-preview-id"
  | "post-state-rejected"
  | "engine-error"

export type DiceProbeResult =
  | { readonly ok: true; readonly surface: DiceProbeSurface }
  | { readonly ok: false; readonly refusal: DiceProbeRefusal; readonly detail?: string }

/**
 * 产骰牌打出之后，重新向引擎要一份**真实动作 RPC**（含 preview）与三个打牌副作用。
 *
 * 入参口径（缺一即 `null`，绝不"尽力而为"）：
 * - `state`：该动作表对应的**当拍玩家视角**（`phase = ACTION`、`currentTurn = side`、
 *   该侧未 `declaredEnd`、对局未结束）；
 * - `actions`：引擎在该拍下发过的**整张**表（`rpc.value.action`，含不可行条目）；
 *   只给 VALID 子集会被对账步骤拒绝；
 * - `played`：该拍实际提交的**根** `playCard` 动作（`validity === VALID`）；
 * - `added`：本次产出的骰面（外层枚举的假设；`330002` = 2 枚互异基础元素骰）；
 * - `gameData`：静态数据（读牌面 `legend` 标签与实体定义）。
 *
 * 返回 `null` 表示「不可证明」，调用方必须按 `unknown` 处理（`turn-solver` 的弃权臂）。
 */
export async function diceProbeAfter(
  state: PbViewState,
  side: 0 | 1,
  actions: readonly RpcAction[],
  played: RpcAction,
  added: readonly PbDiceType[],
  gameData: GameData,
  gameVersion?: Version,
): Promise<DiceProbeSurface | null> {
  const result = await diceProbeAfterDetailed(state, side, actions, played, added, gameData, gameVersion)
  return result.ok ? result.surface : null
}

/** {@link diceProbeAfter} 的诊断形态：与生产入口同一实现，额外回传拒绝门 */
export async function diceProbeAfterDetailed(
  state: PbViewState,
  side: 0 | 1,
  actions: readonly RpcAction[],
  played: RpcAction,
  added: readonly PbDiceType[],
  gameData: GameData,
  gameVersion?: Version,
  shadowPreviewObserver?: { readonly onUncertainRead: () => void },
): Promise<DiceProbeResult> {
  return runDiceProbeAfter(state, side, actions, played, added, gameData, gameVersion, shadowPreviewObserver, true)
}

/**
 * Zero-omniscience relaxed dice probe for opt-in heuristic gating: builds the
 * same deterministic public clone and engine post-play action slate, without
 * failing closed on un-audited entity/skill/preview whitelists.
 */
export async function diceProbeAfterRelaxed(
  state: PbViewState,
  side: 0 | 1,
  actions: readonly RpcAction[],
  played: RpcAction,
  added: readonly PbDiceType[],
  gameData: GameData,
  gameVersion?: Version,
  shadowPreviewObserver?: { readonly onUncertainRead: () => void },
): Promise<DiceProbeResult> {
  return runDiceProbeAfter(state, side, actions, played, added, gameData, gameVersion, shadowPreviewObserver, false)
}

async function runDiceProbeAfter(
  state: PbViewState,
  side: 0 | 1,
  actions: readonly RpcAction[],
  played: RpcAction,
  added: readonly PbDiceType[],
  gameData: GameData,
  gameVersion: Version | undefined,
  shadowPreviewObserver: { readonly onUncertainRead: () => void } | undefined,
  strict: boolean,
): Promise<DiceProbeResult> {
  const refuse = (refusal: DiceProbeRefusal, detail?: string): DiceProbeResult => {
    return detail === undefined ? { ok: false, refusal } : { ok: false, refusal, detail }
  }

  if (side !== 0 && side !== 1) return refuse("bad-side")
  if (state.phase !== PbPhaseType.ACTION) return refuse("not-action-phase")
  if (state.currentTurn !== side) return refuse("not-my-turn")
  if (state.winner !== undefined && state.winner !== null) return refuse("game-ended")
  const player = state.player?.[side]
  const opponent = state.player?.[1 - side]
  if (!player || !opponent) return refuse("bad-side")
  // 引擎只向「未宣布结束」的一方索要动作（`packages/core/src/game.ts` 的 `actionPhase`）。
  if (player.declaredEnd) return refuse("self-declared-end")

  // ── 根动作：必须是审计过的产骰牌，且没有目标 / 没有被无效化 / 本身可执行 ──
  const play = played.action
  if (play?.$case !== "playCard") return refuse("root-not-play-card")
  if (played.validity !== ActionValidity.VALID) return refuse("root-not-valid")
  if (play.value.willBeEffectless === true) return refuse("root-effectless")
  if ((play.value.targetIds ?? []).length > 0) return refuse("root-targeted")
  const cardDefId = play.value.cardDefinitionId
  const cardId = play.value.cardId
  const production = AUDITED_DICE_PRODUCERS.get(cardDefId)
  if (!production) return refuse("root-not-audited-producer")
  if (!matchesProduction(production, added)) return refuse("production-spec-mismatch")

  const definition = gameData.entities.get(cardDefId)
  if (!definition) return refuse("root-definition-missing")
  const isLegend = definition.tags.includes("legend")
  if (isLegend && player.legendUsed) return refuse("legend-already-used")

  if (strict) {
    // ── 手牌附着：单独弃权（不要靠 `definitionId === 0` 判附着）──
    // 视图的对手手牌只保留张数/占位，**牌面不可见**（`definitionId === 0`），附着的主牌身份因此
    // 也是未知的；而手牌附着会把触发式技能带进手牌区（`enableHandTriggering`），属于本模块重建
    // 不出的私有面。这里按 `attachment` 字段本身判，而不是按 defId 是否为 0。
    for (const [index, each] of state.player.entries()) {
      for (const card of each.handCard ?? []) {
        const attachments = card.attachment ?? []
        if (attachments.length === 0) continue
        return refuse(
          "hand-attachments-present",
          `player${index} card=${card.id} attachments=${attachments.length} defIds=${attachments
            .map((attachment) => attachment.definitionId)
            .slice(0, 4)
            .join(",")}`,
        )
      }
    }

    // No private card is inserted/discarded by either audited generator. Only
    // its own (public) subject can respond through a self-dispose filter.
    if (!hasInertHiddenCardListeners(gameData, gameVersion ?? CURRENT_VERSION, PATH_TRIGGERS)) {
      return refuse("opponent-hand-unprovable")
    }
  }

  // ── 根牌必须还在手里（否则传入的 state 不是这张表对应的那一刻）──
  const handCard = player.handCard.find((card) => card.id === cardId)
  if (!handCard || handCard.definitionId !== cardDefId) return refuse("root-card-not-in-hand")

  // ── 根动作的费用必须真是它自己 `requiredCost` 的一次支付，且骰池里真有这些面 ──
  const diceBefore = [...player.dice] as PbDiceType[]
  const paid = [...((played.autoSelectedDice ?? []) as PbDiceType[])]
  const priorDice = removeFaces(diceBefore, paid)
  if (priorDice === null) return refuse("payment-exceeds-pool")
  const { demand } = { demand: demandOfRpcCost(played) }
  if (!satisfiesCost(played, demand)) return refuse("payment-does-not-satisfy-cost")

  // ── 骰池上限：`generateDice` 会截断，截断时 `added` 就不是完整产出 ──
  if (priorDice.length + added.length > ENGINE_MAX_DICE_COUNT) return refuse("dice-overflow")

  const effectiveVersion = gameVersion ?? CURRENT_VERSION
  let readSet: ReturnType<typeof trustedDiceReadSetOf> = null
  if (strict) {
    // ── 0) 版本闸：产骰侧**只有已审计版本**才有读集（`tactical-audit.ts` 是唯一真源）──
    // 读集声明的是"这些 def 在产骰这条路径上是否只读公开状态"。没有读集 ⇒ 没有"本模块自己
    // 逐项自证"这回事（那等于调用方自带白名单），直接弃权。
    readSet = trustedDiceReadSetOf(effectiveVersion)
    if (readSet === null) return refuse("no-audited-dice-version", String(effectiveVersion))
    if (!readSet.producers.includes(cardDefId)) return refuse("producer-not-in-read-set", String(cardDefId))
  }

  // ── 1) 公开视图 ⇒ 确定性克隆 ──
  const opened = openPublicCloneFromView({
    view: state,
    side,
    data: gameData,
    purpose: "action",
    ...(gameVersion === undefined ? {} : { gameVersion }),
  })
  if (!opened.ok) return refuse(`clone-rejected:${opened.reason}`, opened.detail)
  const versionBlocker = opened.certification.blockers.find(
    (blocker) => blocker.startsWith("version-rejected:") || (strict && blocker.startsWith("no-audit-table:")),
  )
  if (versionBlocker !== undefined) return refuse("version-not-certifiable", versionBlocker)
  if (!actions.includes(played)) return refuse("before-table-mismatch", "root not in live slate")

  if (strict) {
    const unproven = unprovenSideEffectOf(state, gameData, readSet!.costOnly)
    if (unproven !== null) return refuse("unproven-side-effect", unproven)
    const previewScope = previewReadScope(state, gameData, effectiveVersion, actions)
    if (previewScope) return refuse("unproven-side-effect", previewScope)
    const blocker = opened.certification.blockers.find(b => ["uncertified-entity-variables", "character-attachments-present", "unaudited-attachments", "unexposed-mona-switch-counter"].includes(b))
    if (blocker) return refuse("unproven-side-effect", blocker)
  }

  // ── 2) 对账与产骰后的表 ──
  const viewIds = publicIdsOf(state)
  let afterTable: RpcAction[]
  let postDice: PbDiceType[]
  const isUncertainDraw = (a: RpcAction) => player.pileCard.length > 0 && a.action?.$case === "playCard" && a.action.value.cardDefinitionId === 332004
  const stripDraws = (a: RpcAction): RpcAction => !isUncertainDraw(a) ? a : ({ ...a, preview: a.preview.filter(({ mutation: m }) => !(m?.$case === "moveEntity" && m.value.fromWho === side && m.value.fromWhere === PbEntityArea.PILE && m.value.toWho === side && m.value.toWhere === PbEntityArea.HAND && m.value.reason === PbMoveEntityReason.DRAW)) })
  try {
    const beforeTable = strict ? await rpcTableOf(opened.clone.state) : undefined
    // ── 3) 产骰后的表（先算：它是"某个动作在下一拍还能不能用"的唯一依据）──
    const post = postPlayState(opened.clone.state as GameState, side, priorDice, added, cardId, isLegend)
    if (post === null) return refuse("post-state-rejected")
    postDice = post.dice
    afterTable = await rpcTableOf(post.state)
    if (strict) {
      if (afterTable.some(a => a.action?.$case === "useSkill" && !PREVIEW_SKILLS.has(a.action.value.skillDefinitionId) || a.action?.$case === "playCard" && !PREVIEW_CARDS.has(a.action.value.cardDefinitionId))) return refuse("unproven-side-effect", "post slate outside preview audit")
      if (afterTable.some(a => a.preview.some(({ mutation: m }) =>
        (m?.$case === "switchActive" && m.value.who !== side) ||
        (m?.$case === "damage" && m.value.causeDefeated) ||
        ((m?.$case === "damage" || m?.$case === "applyAura") && m.value.reactionType === PbReactionType.OVERLOADED)))) {
        return refuse("unproven-side-effect", "preview may require opponent switch")
      }
      const mayOmitDraw = shadowPreviewObserver !== undefined
      const projected = mayOmitDraw ? actions.map(stripDraws) : actions
      if (!samePublicRpcSlate(state, projected, beforeTable!)) {
        return refuse(actions.some(isUncertainDraw) && !mayOmitDraw ? "hidden-zone-preview" : "before-table-mismatch", "strict ordered slate, preview or instance id mismatch")
      }
      const postIds = new Set(viewIds)
      postIds.delete(cardId)
      for (const a of afterTable) {
        if ([...createdIdsOf(a.preview)].some(id => postIds.has(id)) || uncertifiableIdsOf(a.preview, postIds)) {
          return refuse("uncertifiable-preview-id")
        }
      }
      const postDraw = afterTable.some(a => a.validity === ActionValidity.VALID && isUncertainDraw(a))
      if (postDraw && !shadowPreviewObserver) return refuse("hidden-zone-preview", "Strategize")
    }
    if (shadowPreviewObserver) afterTable = afterTable.map(a => !isUncertainDraw(a) ? a : ({
      ...a, get preview() { shadowPreviewObserver.onUncertainRead(); return [] },
    }))
  } catch {
    return refuse("engine-error")
  }

  return {
    ok: true,
    surface: {
      state: postPlayView(state, side, postDice, cardId, isLegend),
      actions: afterTable,
      priorDice,
    },
  }
}

// ── 根动作费用（复用引擎的骰面判定原语）──────────────────────────────────

/** RPC `requiredCost` ⇒ 需求多重集；`demandOfCost` 是 ENERGY 单列 / LEGEND 丢弃的唯一来源 */
function demandOfRpcCost(action: RpcAction): ReadonlyMap<DiceType, number> {
  return demandOfCost(action.requiredCost).demand
}

/** 支付是否满足该需求（`checkDice` = 引擎自动选骰的同一判据，`spend-planner` 亦同源） */
function satisfiesCost(action: RpcAction, demand: ReadonlyMap<DiceType, number>): boolean {
  const paid = [...((action.autoSelectedDice ?? []) as PbDiceType[])] as unknown as DiceType[]
  return checkDice(demand, paid)
}

// ── 产骰后的引擎状态 ──────────────────────────────────────────────────────

/**
 * 在克隆状态上落三处副作用，交给引擎自己规范化骰序。
 *
 * 骰池走 `resetDice` mutation（`packages/core/src/base/mutation.ts` 的处理器会调
 * `sortDice`）——**不**自己复刻排序口径：顺序会影响 `chooseDice` 的取骰方向与调和的
 * `findLast`，进而影响 `autoSelectedDice` / `spendsGeneratedDie` 的归因。
 *
 * 返回 `null` ⇒ 引擎拒绝这次变更（例如 `resetDice` 之后骰池不合法）。
 */
function postPlayState(
  cloneState: GameState,
  side: 0 | 1,
  priorDice: readonly PbDiceType[],
  added: readonly PbDiceType[],
  cardId: number,
  isLegend: boolean,
): { state: GameState; dice: PbDiceType[] } | null {
  const game = new Game(cloneState)
  try {
    const dice = [...priorDice, ...added] as unknown as DiceType[]
    const mutation: Mutation = {
      type: "resetDice",
      who: side,
      value: dice,
      reason: "generate",
    }
    game.mutate(mutation)
    const mutated = game.state
    const players = [...mutated.players] as unknown as [
      (typeof mutated.players)[0],
      (typeof mutated.players)[1],
    ]
    const self = mutated.players[side]
    players[side] = {
      ...self,
      canCharged: self.dice.length % 2 === 0, // actionPhase sets this before the next RPC
      hands: self.hands.filter((card) => card.id !== cardId),
      legendUsed: isLegend ? true : self.legendUsed,
    }
    return {
      state: { ...mutated, players } as GameState,
      // `resetDice` 已由引擎 `sortDice` 规范化，这里带出去给视图用（顺序即引擎顺序）。
      dice: [...self.dice] as unknown as PbDiceType[],
    }
  } catch {
    return null
  } finally {
    game.terminate()
  }
}

// ── 产骰后的玩家视角 ──────────────────────────────────────────────────────

/**
 * 从**入参视图**推出产骰之后的视图：只动骰池 / 手牌 / 秘传标志。
 *
 * `dice` 取的是引擎在产骰后状态上规范化（`resetDice` → `sortDice`）的结果，因此本视图的
 * 骰序与引擎一致；不重新 `exposeState` 克隆的原因见下：克隆的牌堆与对手手牌是按公开信息
 * 清空的，重投影会把调用方视图里本来就有的脱敏信息（牌堆张数、对手手牌张数）抹掉，破坏
 * 下游 `planStateSignature` 的对账。
 */
function postPlayView(
  state: PbViewState,
  side: 0 | 1,
  dice: readonly PbDiceType[],
  cardId: number,
  isLegend: boolean,
): PbViewState {
  const player = state.player[side]
  const nextPlayer = {
    ...player,
    dice: [...dice] as PbDiceType[],
    handCard: player.handCard.filter((card) => card.id !== cardId),
    legendUsed: isLegend ? true : player.legendUsed,
  } as typeof player
  const players = [...state.player] as PbViewState["player"]
  players[side] = nextPlayer
  return { ...state, player: players }
}

/** 导出给单测/诊断：一张表里 `VALID` 的条目数 */
export function validCountOf(actions: readonly RpcAction[]): number {
  return actions.filter((action) => action.validity === ActionValidity.VALID).length
}

/** 导出给单测/诊断：表里某张牌的 `playCard` 条目 */
export function playCardEntryOf(
  actions: readonly RpcAction[],
  cardDefId: number,
): RpcAction | undefined {
  return actions.find(
    (action) => action.action?.$case === "playCard" && action.action.value.cardDefinitionId === cardDefId,
  )
}
