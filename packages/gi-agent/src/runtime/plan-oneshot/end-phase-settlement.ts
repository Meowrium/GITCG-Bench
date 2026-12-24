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
 * end-phase-settlement — 生产用**结束阶段结算适配器**（`EndPhaseProjection` 的引擎执行臂）：
 *
 * ```ts
 * settleCertifiedCloneEndPhase({ state, ownSide, targetId, targetKind }, gameVersion?)
 * ```
 *
 * 结论口径就是 `turn-solver.ts` 的 {@link EndPhaseSettlement}
 * （`status: "settled" | "unknown"`、`deadInstanceIds` **全量双侧**、`winner: 0 | 1 | null`）。
 * 本模块不另立形状：求解器 `settledGoalReached` 只读这两项，多给或少给都会让调用方各写一份口径。
 *
 * ## 输入
 *
 * `state` 必须是**结束阶段入口状态**（`turn-solver.ts` 的 `endPhaseEntryStateOf` 产物：
 * `phase === "end"`、双方 `declaredEnd` 已清回 `false`、`currentTurn` 已翻转），且只能来自
 * **已认证的公开 action 克隆**上派生出来的分支，不是 live `Game.state`。
 *
 * 两条不做的事：
 *
 * - **不再重新"让双方宣布结束"**。入口状态已经 `phase === "end"`，`new Game(state)` 之后
 *   引擎的相位循环直接进 `endPhase`；反过来再装一套 `declareEnd` 应答等于手工合成一个
 *   "双方又都宣告结束"的**不可复制前置**，那正是本函数要避免的伪造。
 * - **不把静态面当强制结果**。`end-phase-projection.ts` 那种"某方还能行动"的静态预览给的是
 *   上界，不是确定结局；本函数只认引擎在克隆上真跑出来的终局。
 *
 * ## 为什么只有"确定 gameEnd"才 `settled`
 *
 * `core/src/game.ts` 的 `endPhase`（L955-987）顺序是：
 * `onEndPhase` 触发 → 双方各抽 2 张 → `onRoundEnd` → 清 flag → `stepRound`。
 *
 * 公开克隆里**牌堆与敌方手牌不是证据**：它们是视图重建的默认值（空），不是"本局真的没有牌"。
 * 所以"没抽牌"这件事无法从克隆本身证明，任何"抽牌之后"的读数都建立在一个猜出来的事实上。
 * 于是本模块只承认一种读数：**引擎在抽牌步之前就已经分出胜负**。判定点就是**抽牌本身**：
 * `core/src/game.ts` 的 `endPhase` 只通过 `mutator.drawCardsPlain(who, 2)` 动牌堆，本模块在
 * 这个调用**入口**（真正动牌之前）取一次读数：
 *
 * - 此刻 `phase === "gameEnd"`：对局已经收官（`builder/context/skill.ts` L385-402 在伤害
 *   结算内落 `changePhase → gameEnd`，单侧全灭再补 `setWinner`），死集与 `winner` 已是终值
 *   ⇒ `settled`；
 * - 此刻还没收官：抽牌之后的一切都不再是"抽牌前定论" ⇒ `unknown: draw-entered-without-game-end`。
 *
 * 为什么不拿"某一次外层 mutation"当"抽牌前"的事实：终局那两条 mutation 由
 * `SkillContext.mutate` 直发 mutator，**不经过** `Game.mutate`；`Game.mutate` 只看得到之后
 * 清 flag 的那几条——那时 winner 已定，但"终局发生在抽牌前"并**没有**被证明。抽牌入口是
 * 唯一同时满足"确定在抽牌前"与"读得到终局读数"的位置。
 *
 * 代价是抽牌入口不在公开 API 上（`Game.mutator` 是私有字段），所以**取不到就弃权**
 * （`draw-boundary-unavailable`）：拿不到这个边界，本模块没有别的位置能区分
 * "抽牌前定论"与"抽牌后伪证"。
 *
 * 对应的弃权规则（都是"证不出"，不是失败）：
 *
 * - 抽牌入口处还没收官 ⇒ `unknown: draw-entered-without-game-end`；
 * - 整段结束阶段没有任何一方全灭 ⇒ 走不到 gameEnd，同样落到上面这条；
 * - `gameEnd` 落下时**没有**任何一方全灭（回合数上限一类）⇒ `unknown: game-end-without-defeat`；
 * - `winner` 与死集不自洽 ⇒ `unknown: inconsistent-winner`；
 * - 引擎没能走到抽牌入口就到了 `stepRound` ⇒ `unknown: step-round-entered`（引擎变更期的兜底）。
 *
 * ## 当下分支上的独立审计（fail closed，先审后跑）
 *
 * 在**这一份分支状态**上重新取版本，并按用途分别取表（{@link trustedTacticalAuditOf}）——
 * 不给上一层的结论背书，也不接受"上面说审过了"：
 *
 * - `action` 表：双方**每个角色**的 `definition.skills` **全量**（被动并进来的子技能也算）都必须在表里；
 * - `end-phase` 表：双方**每个角色**的被动/触发技能（`skillType === null`）、以及场上
 *   每个实体（召唤物 / 支援 / 出战状态）的 defId 都必须在表里；
 * - 实体变量必须能从视图重建（{@link entityExposureProfileOf}；`hintIcon` 这类展示变量豁免），
 *   否则克隆里的变量是定义初值而不是本局真值；
 * - 场上实体的**触发面**只允许 `onEndPhase` / `onEnter`：前者是审计表的正题，后者在入口
 *   状态上早已触发过、不会在结束阶段重放。`onChangeVariable` / `onRoundEnd` / `onUseSkill`
 *   这类会在结束阶段中途触发、而读集没被本用途审过的，一律弃权（205 雷暴云的 `gainUsage`
 *   读对手手牌身份 + 消费随机数，就是这条挡下来的）；
 * - **唯一的例外：下一回合才生效的成员**（{@link END_PHASE_DELAYED_MEMBERS}）。303182 岩与
 *   契约·生效中只有 `onActionPhase` 一条触发，进入结束阶段时它绝不可能跑；把它当"未审实体"
 *   拒掉会让"打了一张迟效牌"本身把必输证据打成 `unknown`。放行条件三条同时成立：点名在册、
 *   该 def 已在 `action` 表（读集审过）、且它的**全部**非主动触发都是 `onActionPhase`——
 *   缺一条就仍然按未审实体拒。这一类同时**豁免变量重建闸门**：它既然一次都不会执行，它的
 *   变量是初值也影响不到读数（已审的结束阶段实体里没有任何一条读别的实体的变量）。
 * - 角色附着（`character.entities`）与实体附着在场 ⇒ 弃权：公开视图不重建附着。
 *
 * 版本与数据也必须对得上：`state.data` 必须是该版本官方解析结果（{@link sameTacticalDataAs}），
 * 否则引擎会拿另一份定义跑出另一份结局。
 *
 * ## 其余弃权
 *
 * - **任何 RPC**：结束阶段入口不该向任何一方要选择（阵亡补位 `chooseActive`、选牌、重投、
 *   开局三节、衍生骰面…）。出现即弃权，绝不替任何一方代答——代答会让读数随代答策略变化。
 * - **随机**：结束阶段推进了 `state.iterators.random` ⇒ 弃权（反例探测；用它放行是不成立的）。
 * - 引擎报错 / 超时（墙钟只做取消兜底，不是"跑够久就算成功"的判据）。
 *
 * 注意本函数**不读** `pile` / `hands` / flag 来"证明没抽牌"：那些字段在克隆里是重建默认值，
 * 拿它们当证据就是把默认值当真相。抽牌只在结构上被排除（见上"只有确定 gameEnd 才 settled"）。
 */

import { Game, GiTcgError, type GameData, type GameState, type Version } from "@gi-tcg/core"
import {
  entityExposureProfileOf,
  resolveTacticalVersion,
  sameTacticalDataAs,
  trustedTacticalAuditOf,
} from "./tactical-audit.js"
import type { EndPhaseSettlement, LethalTargetKind } from "./turn-solver.js"

/** 结算目标：整队（敌方全员）或单个角色实例（与求解器的 `LethalTargetKind` 同域） */
export type EndPhaseTargetKind = LethalTargetKind

export interface SettleCertifiedCloneEndPhaseInput {
  /** **结束阶段入口状态**（`endPhaseEntryStateOf` 产物，`phase === "end"`；不是 live 状态） */
  readonly state: GameState
  /** 本方侧（用于确定"敌方"是哪一侧，以及死集的归属） */
  readonly ownSide: 0 | 1
  /** 目标角色实例 id（`targetKind === "team"` 时忽略） */
  readonly targetId: number
  readonly targetKind: EndPhaseTargetKind
}

/**
 * 墙钟兜底（毫秒）。只用于"引擎卡住"时断开——超时一律 `unknown: timeout`，
 * 不参与任何"跑够久就当成功"的推断。
 */
const SETTLEMENT_TIMEOUT_MS = 1_000

export interface SettleCertifiedCloneEndPhaseOptions {
  /** 墙钟兜底（毫秒，缺省 1000）；超时默认返回 `unknown: timeout` */
  readonly timeoutMs?: number
  /** 超时时显式抛错（缺省 false，保留既有调用方行为） */
  readonly failOnTimeout?: boolean
}

/** 结束阶段结算超过墙钟兜底且调用方要求失败时抛出的显式超时错误 */
export class EndPhaseSettlementTimeoutError extends GiTcgError {
  constructor(readonly timeoutMs: number) {
    super(`End-phase settlement timed out after ${timeoutMs} ms`, { omitLogs: true })
  }
}

/**
 * 结束阶段里**允许自行触发**的场上实体事件。
 *
 * - `onEndPhase`：审计表的正题（本用途就是为它建的）；
 * - `onEnter`：入口状态上的实体早已入场，该触发不会在结束阶段重放。
 *
 * 其余触发（`onChangeVariable` / `onRoundEnd` / `onUseSkill` / `onActionPhase` …）要么会在
 * 结束阶段中途跑起来，要么读集没被本用途审过，一律弃权。
 */
const END_PHASE_ENTITY_TRIGGERS: ReadonlySet<string> = new Set(["onEndPhase", "onEnter"])

/**
 * **下一回合才生效**的场上实体：既不在 `end-phase` 表（它们根本不会在结束阶段触发），
 * 又被 `action` 表收录（读集审过）。进入结束阶段时它们不可能跑，因此允许作为条件成员在场。
 *
 * 为什么需要这条：这类实体是**打迟效牌**的产物。若按"未审实体"拒掉，"我方打了一张迟效牌"
 * 这件与胜负无关的事就会把必输证据打成 `unknown`——那是把审计做成了噪声。
 *
 * 只点名收录，且放行前还要在**当下定义**上复核下面三条（缺一条就仍按未审实体拒）：
 *
 * 1. `defId` 在本表；
 * 2. 该 def 在 `action` 表的 `entities` 里（它的读集已被 `action` 用途审过）；
 * 3. 该 def 的**全部**非主动触发都是 `onActionPhase`（= 只可能在下一回合行动相位跑）。
 *
 * 303182 岩与契约·生效中（`331802` 生成）：`type: "combatStatus"`、变量只有 `usage`、
 * 唯一技能是 `303182.01:onActionPhase`；两版同一注册体（`data/entities` 内 `entities`），
 * 现审阅于 `tactical-audit.ts` 的 `ACTION_ENTITIES`。它不读隐藏区，因为它压根不跑。
 *
 * 这一类**不走变量重建闸门**：`usage` 不是视图可见变量（`entityExposureProfileOf` 会判
 * `reconstructible: false`），但既然它一次都不会执行，初值也影响不到读数；已审的结束阶段
 * 实体（奥兹 / 雷暴云 / 望舒客栈 / 西风大教堂 / 立本）没有一条读别的实体的变量。
 */
const END_PHASE_DELAYED_MEMBERS: ReadonlySet<number> = new Set([
  303182, // 岩与契约·生效中（331802 生成）
])

/** 定义上**非主动**的触发事件（主动技能不会自己触发） */
function autonomousTriggersOf(
  definition: { readonly skills?: readonly { readonly triggerOn: string }[] } | undefined,
): string[] {
  return (definition?.skills ?? [])
    .map((skill) => skill.triggerOn)
    .filter((triggerOn) => triggerOn !== "initiative")
}

/** 是否属于"下一回合才生效"的条件成员（三条同时成立，见 {@link END_PHASE_DELAYED_MEMBERS}） */
function isDelayedEndPhaseMember(
  defId: number,
  definition: { readonly skills?: readonly { readonly triggerOn: string }[] } | undefined,
  auditedActionEntities: ReadonlySet<number>,
): boolean {
  if (!END_PHASE_DELAYED_MEMBERS.has(defId)) return false
  if (!auditedActionEntities.has(defId)) return false
  const triggers = autonomousTriggersOf(definition)
  return triggers.length > 0 && triggers.every((triggerOn) => triggerOn === "onActionPhase")
}

/** 解算前置条件不成立（内部信号；对外只表现为 `unknown` + 原因码） */
class SettlementAbstain extends Error {
  constructor(readonly reasonCode: string) {
    super(reasonCode)
  }
}

type EntryPrecheck = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/**
 * 在**可信克隆的结束阶段入口状态**上真跑一次结束阶段，给出"确定终局"的结算读数。
 *
 * 返回 `settled` 的条件见文件头；其余一律 `unknown` + 原因码（`unknown` 不是失败，是"证不出"）。
 */
export async function settleCertifiedCloneEndPhase(
  input: SettleCertifiedCloneEndPhaseInput,
  gameVersion?: Version,
  options: SettleCertifiedCloneEndPhaseOptions = {},
): Promise<EndPhaseSettlement> {
  const precheck = precheckEndPhaseEntry(input, gameVersion)
  if (!precheck.ok) return { status: "unknown", reason: precheck.reason }
  return runEndPhaseOnce(input, options)
}

// ── 解算前在当下分支上复验 ────────────────────────────────────────────────

function precheckEndPhaseEntry(
  input: SettleCertifiedCloneEndPhaseInput,
  gameVersion: Version | undefined,
): EntryPrecheck {
  const state = input.state
  // 入口形状必须是 endPhaseEntryStateOf 的产物，不是行动相位状态
  if (state.phase !== "end") {
    return { ok: false, reason: `not-end-phase-entry:${String(state.phase)}` }
  }
  if (state.winner !== null) return { ok: false, reason: "game-already-decided" }
  if (wipedSides(state) > 0) return { ok: false, reason: "entry-team-already-dead" }
  if (input.targetKind === "character") {
    const enemy = state.players[input.ownSide === 0 ? 1 : 0]
    if (!enemy.characters.some((character) => character.id === input.targetId)) {
      return { ok: false, reason: "target-not-found" }
    }
  }
  const resolution = resolveTacticalVersion({ gameVersion })
  if (!resolution.ok) return { ok: false, reason: `version-rejected:${resolution.reason}` }
  if (!resolution.audited) {
    return { ok: false, reason: `no-audit-table:${resolution.version}` }
  }
  // 引擎会拿 `state.data` 的定义跑，所以"版本"与"数据"必须对得上，否则跑出来的是另一份结局
  if (!sameTacticalDataAs(state.data, resolution.data)) {
    return { ok: false, reason: "data-version-mismatch" }
  }
  const auditReason = auditBranchForEndPhase(state, resolution.version, resolution.data)
  if (auditReason !== null) return { ok: false, reason: auditReason }
  return { ok: true }
}

/**
 * 在**当下分支状态**上按用途取可信审计表并逐项复验（fail closed）。
 *
 * 返回 `null` = 通过；否则是原因码。顺序固定（先角色后实体，先"未收录"后"重建不出"），
 * 这样同一个分支每次得到同一条原因码。
 */
function auditBranchForEndPhase(
  state: GameState,
  version: Version,
  data: GameData,
): string | null {
  const actionAudit = trustedTacticalAuditOf(version, "action")
  const endPhaseAudit = trustedTacticalAuditOf(version, "end-phase")
  if (actionAudit === null) return "audit-missing:action"
  if (endPhaseAudit === null) return "audit-missing:end-phase"
  if (actionAudit.version !== version) return "audited-version-mismatch:action"
  if (endPhaseAudit.version !== version) return "audited-version-mismatch:end-phase"

  const auditedSkills = new Set(actionAudit.skills)
  const auditedPassives = new Set(endPhaseAudit.skills)
  const auditedEntities = new Set(endPhaseAudit.entities)
  const auditedActionEntities = new Set(actionAudit.entities)

  const unknownCharacters: number[] = []
  const unauditedSkills: number[] = []
  const unauditedPassives: number[] = []
  const attachedCharacters: number[] = []
  const unauditedEntities: number[] = []
  const uncertifiedEntities: number[] = []
  const attachedEntities: number[] = []
  const unallowedTriggers: string[] = []

  for (const side of [0, 1] as const) {
    const player = state.players[side]
    for (const character of player.characters) {
      const defId = character.definition.id
      const definition = data.characters.get(defId)
      if (definition === undefined) {
        unknownCharacters.push(defId)
        continue
      }
      for (const skill of definition.skills ?? []) {
        // action 表：角色技能全量（被动并进来的子技能也在里面）
        if (!auditedSkills.has(skill.id)) unauditedSkills.push(skill.id)
        // end-phase 表：角色被动/触发技能（结束阶段会自己跑的，正是这一类）
        if (skill.skillType === null && !auditedPassives.has(skill.id)) {
          unauditedPassives.push(skill.id)
        }
      }
      // 角色附着（装备/状态/天赋）：公开视图不重建 ⇒ 有则拒
      if (character.entities.length > 0) attachedCharacters.push(defId)
    }
    for (const entity of [
      ...player.summons,
      ...player.supports,
      ...player.combatStatuses,
    ]) {
      const defId = entity.definition.id
      const definition = data.entities.get(defId) ?? data.attachments.get(defId)
      // "下一回合才生效"的条件成员走 action 表；其余必须在 end-phase 表里
      const delayed = isDelayedEndPhaseMember(defId, definition, auditedActionEntities)
      if (!auditedEntities.has(defId) && !delayed) {
        unauditedEntities.push(defId)
        continue
      }
      if (!delayed) {
        // 变量重建不出来 ⇒ 克隆里的变量是定义初值，不是本局真值
        const profile = entityExposureProfileOf(data, defId)
        if (profile === null || !profile.reconstructible) uncertifiedEntities.push(defId)
      }
      if (entity.attachments.length > 0) attachedEntities.push(defId)
      for (const skill of definition?.skills ?? []) {
        if (skill.triggerOn === "initiative") continue
        if (END_PHASE_ENTITY_TRIGGERS.has(skill.triggerOn)) continue
        // 条件成员唯一的触发是 onActionPhase：结束阶段不可能跑
        if (delayed && skill.triggerOn === "onActionPhase") continue
        unallowedTriggers.push(`${defId}:${skill.triggerOn}`)
      }
    }
  }

  if (unknownCharacters.length > 0) return `unknown-character:${idList(unknownCharacters)}`
  if (unauditedSkills.length > 0) return `unaudited-skills:${idList(unauditedSkills)}`
  if (unauditedPassives.length > 0) return `unaudited-passives:${idList(unauditedPassives)}`
  if (attachedCharacters.length > 0) {
    return `character-attachments-present:${idList(attachedCharacters)}`
  }
  if (unauditedEntities.length > 0) {
    return `unaudited-endphase-entities:${idList(unauditedEntities)}`
  }
  if (uncertifiedEntities.length > 0) {
    return `uncertified-entity-variables:${idList(uncertifiedEntities)}`
  }
  if (attachedEntities.length > 0) return `entity-attachments-present:${idList(attachedEntities)}`
  if (unallowedTriggers.length > 0) {
    return `entity-trigger-not-audited:${[...new Set(unallowedTriggers)].join(",")}`
  }
  return null
}

function idList(ids: readonly number[]): string {
  return [...new Set(ids)].sort((a, b) => a - b).join(",")
}

// ── 在克隆上真跑一次结束阶段，只在终局处取读数 ────────────────────────────

async function runEndPhaseOnce(
  input: SettleCertifiedCloneEndPhaseInput,
  options: SettleCertifiedCloneEndPhaseOptions,
): Promise<EndPhaseSettlement> {
  const ready = Promise.withResolvers<EndPhaseSettlement>()
  const timeoutMs = options.timeoutMs ?? SETTLEMENT_TIMEOUT_MS
  let concluded = false
  let game: Game | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  const conclude = (settle: () => void): void => {
    if (concluded) return
    concluded = true
    if (timer !== undefined) clearTimeout(timer)
    try {
      game?.terminate()
    } catch {
      /* 已终止 */
    }
    settle()
  }
  const finish = (result: EndPhaseSettlement): void => conclude(() => ready.resolve(result))
  const fail = (error: EndPhaseSettlementTimeoutError): void => conclude(() => ready.reject(error))

  timer = setTimeout(() => {
    if (options.failOnTimeout === true) {
      fail(new EndPhaseSettlementTimeoutError(timeoutMs))
      return
    }
    finish({ status: "unknown", reason: "timeout" })
  }, timeoutMs)
  const unrefable = timer as unknown as { unref?: () => void }
  unrefable.unref?.()

  try {
    game = new Game(input.state)
    installEndPhaseHooks(game, finish)
    void game.start().then(
      () => finish({ status: "unknown", reason: "not-settled" }),
      (error: unknown) =>
        finish({
          status: "unknown",
          reason: `not-settled:${String((error as Error)?.message ?? error).slice(0, 160)}`,
        }),
    )
    return await ready.promise
  } catch (error) {
    if (error instanceof EndPhaseSettlementTimeoutError) throw error
    if (error instanceof SettlementAbstain) {
      return { status: "unknown", reason: error.reasonCode }
    }
    return { status: "unknown", reason: `game-error:${(error as Error)?.message ?? String(error)}` }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    try {
      game?.terminate()
    } catch {
      /* 已终止 */
    }
  }
}

/**
 * 装边界：**唯一的权威判定点是抽牌入口**（`mutator.drawCardsPlain` 的调用入口），
 * 其余两个只做弃权兜底。
 *
 * 1. 抽牌入口（{@link installDrawBoundary}）：真正动牌堆之前读一次
 *    `(phase, winner, 死集)`；已收官 ⇒ `settled`，未收官 ⇒ `draw-entered-without-game-end`。
 * 2. `game.mutate` 的 `stepRound`：引擎若在没经过抽牌入口的情况下走到下一回合（引擎变更），
 *    读数就不再是"抽牌前定论" ⇒ `step-round-entered`。
 * 3. `io.rpc`：任何"要某一方做选择"的时机，一律弃权（不代答）。
 *
 * 为什么不把"某一次外层 mutation / notify"当判定点：终局那两条 mutation 由
 * `SkillContext.mutate` 直发 mutator，不经过 `Game.mutate`；而 notify 是否在那一刻发出、
 * 发几次，都是引擎实现细节。抽牌入口是唯一同时保证"确定在抽牌之前"与"能读到终局读数"
 * 的位置——也是"未抽牌"这个前提本身被观察到的地方。
 */
function installEndPhaseHooks(
  game: Game,
  finish: (result: EndPhaseSettlement) => void,
): void {
  const initialRandom = game.state.iterators.random
  const originalMutate = game.mutate.bind(game)
  let concluded = false

  const conclude = (result: EndPhaseSettlement): void => {
    if (concluded) return
    concluded = true
    finish(result)
  }

  const conclusionOf = (state: GameState): EndPhaseSettlement => {
    if (state.iterators.random !== initialRandom) {
      // 结束阶段推进了随机数 ⇒ 读数依赖不可复现的分支，不能当确定结局
      return { status: "unknown", reason: "random-consumed" }
    }
    const wiped = wipedSides(state)
    if (wiped === 0) return { status: "unknown", reason: "game-end-without-defeat" }
    const expected: 0 | 1 | null =
      wiped === 2 ? null : everyCharacterDead(state.players[0]) ? 1 : 0
    const winner = state.winner ?? null
    if (winner !== expected) {
      // 引擎判定的胜者与死集对不上 ⇒ 不猜，弃权
      return { status: "unknown", reason: "inconsistent-winner" }
    }
    return { status: "settled", deadInstanceIds: deadCharacterIds(state), winner }
  }

  for (const who of [0, 1] as const) {
    game.players[who].io.rpc = async (request: unknown) => {
      const req = request as { request?: { $case?: string } } | null
      const method = req?.request?.$case ?? ""
      // 先落结论再抛：异常在引擎里可能被包一层，靠返回值记录才稳
      conclude({ status: "unknown", reason: `rpc:${method}` })
      throw new SettlementAbstain(`rpc:${method}`)
    }
  }

  const boundary = installDrawBoundary(game, () => {
    if (concluded) return
    const state = game.state
    if (state.phase === "gameEnd") {
      conclude(conclusionOf(state))
      return
    }
    if (state.phase === "end") {
      // 抽牌入口处还没收官：抽牌之后的一切都不能再当"抽牌前定论"
      conclude({ status: "unknown", reason: "draw-entered-without-game-end" })
    }
    // 其它相位的抽牌不属于本函数的结束阶段（本函数从 "end" 起步），不据此下结论
  })
  if (!boundary) {
    conclude({ status: "unknown", reason: "draw-boundary-unavailable" })
    return
  }

  game.mutate = (mutation: Parameters<Game["mutate"]>[0]) => {
    originalMutate(mutation)
    if (concluded) return
    if ((mutation as { type?: string }).type !== "stepRound") return
    // 抽牌入口没被走到却到了下一回合：拿不到"抽牌前"这个前提 ⇒ 弃权
    conclude({ status: "unknown", reason: "step-round-entered" })
  }
}

/** `mutator.drawCardsPlain` 的形状（只声明本模块要包的那一段） */
type DrawCardsPlain = (who: 0 | 1, count: number) => unknown

/**
 * 在**抽牌入口**装监听：`core/src/game.ts` 的 `endPhase` 只通过
 * `this.mutator.drawCardsPlain(who, 2)` 动牌堆，因此在这个调用**入口**取读数就严格早于
 * 任何一张牌进入手牌。
 *
 * `Game.mutator` 是私有字段，所以这里只能结构性地取；取不到（引擎改名/改私有形状）就返回
 * `false`，调用方据此**弃权**——没有这个边界就没有任何位置能区分"抽牌前定论"与"抽牌后伪证"。
 *
 * 监听器先跑、再调原始实现：读数取自调用**入口**，`terminate()` 之后原始抽牌也不会影响
 * 已经取到的终值（死集是 id 数组、winner 是标量，都是拷贝）。
 */
function installDrawBoundary(game: Game, onDraw: () => void): boolean {
  const mutator = (game as unknown as { mutator?: { drawCardsPlain?: DrawCardsPlain } }).mutator
  if (mutator === undefined || typeof mutator.drawCardsPlain !== "function") return false
  const original = mutator.drawCardsPlain.bind(mutator)
  mutator.drawCardsPlain = (who: 0 | 1, count: number) => {
    onDraw()
    return original(who, count)
  }
  return true
}

// ── 读数 ──────────────────────────────────────────────────────────────────

/** 结算后的**全量死集**（双方都列，按侧别 + 角色顺序） */
function deadCharacterIds(state: GameState): number[] {
  const ids: number[] = []
  for (const side of [0, 1] as const) {
    for (const character of state.players[side].characters) {
      if (Number(character.variables.alive) === 0) ids.push(character.id)
    }
  }
  return ids
}

function everyCharacterDead(player: GameState["players"][0]): boolean {
  return player.characters.every((character) => Number(character.variables.alive) === 0)
}

/** 无存活角色的侧数（0 / 1 / 2） */
function wipedSides(state: GameState): number {
  let count = 0
  for (const side of [0, 1] as const) {
    if (everyCharacterDead(state.players[side])) count += 1
  }
  return count
}
