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
 * 玩家视角脱敏（P0-3 的隐私面）。
 *
 * 时点的事实（不是本模块选的）：引擎 `exposeState(who, state)` 对非本人把骰面写成
 * `UNSPECIFIED(0)`、把手牌实体的 `definitionId` 置 0（`packages/core/src/io.ts:618-648`）。
 * 所以"当时的玩家视角"里对手骰面种类与手牌构成**本来就不存在**；证据只能落数量。
 *
 * 本模块做两件事：
 * 1. **防御性重写**：无论上游给什么，写盘前都把对手的骰面数组与手牌 defId 归零，
 *    只保留数量。上游若已按引擎口径脱敏，这一步是恒等变换；若上游泄漏了，这一步
 *    仍然保证落盘内容不含对手私有构成，同时把泄漏写进 `redaction.leaksDetected`。
 * 2. **落盘后复核**：{@link detectPrivateLeaks} 对已落盘证据再查一次，防止手写/旧
 *    工具绕过第 1 步。
 */

import { DICE_TYPE_NAMES, diceTypeNameOf } from "../../../src/runtime/plan-oneshot/trace.js"
import type { RedactionReport, StateSummary } from "./schema.js"

/** 引擎的 `PbDiceType.UNSPECIFIED`（= 对手骰面对本人不可见） */
export const DICE_UNSPECIFIED = 0

type AnyObj = Record<string, unknown>
const isObj = (v: unknown): v is AnyObj => typeof v === "object" && v !== null && !Array.isArray(v)
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** 从 `PbGameState` 形状里取两名玩家；`players` 优先，其次 `player` 单数 */
export function playersOf(state: unknown): unknown[] {
  if (!isObj(state)) return []
  if (Array.isArray(state.players)) return state.players as unknown[]
  if (isObj(state.player)) return [state.player]
  return []
}

const diceNames = (dice: unknown): string[] =>
  asArray(dice).map((d) => diceTypeNameOf(typeof d === "number" ? d : Number(d)))

const handDefIds = (player: AnyObj): number[] =>
  asArray(player.handCard).map((c) => (isObj(c) && typeof c.definitionId === "number" ? c.definitionId : 0))

const characterRows = (player: AnyObj) =>
  asArray(player.character).map((ch) => {
    const row = isObj(ch) ? ch : {}
    const entities = asArray(row.entity)
    const defIdsOf = (type: number) =>
      entities
        .map((e) => (isObj(e) ? e : {}))
        .filter((e) => e.type === type)
        .map((e) => (typeof e.definitionId === "number" ? e.definitionId : 0))
    return {
      defId: typeof row.definitionId === "number" ? row.definitionId : 0,
      hp: typeof row.health === "number" ? row.health : null,
      energy: typeof row.energy === "number" ? row.energy : null,
      maxEnergy: typeof row.maxEnergy === "number" ? row.maxEnergy : null,
      alive: row.defeated === undefined ? null : row.defeated !== true,
      aura: row.aura ?? null,
      status: defIdsOf(2),
      equipment: defIdsOf(6),
    }
  })

/** 对手私有构成是否被写进了证据（返回字段路径描述；空数组 = 干净） */
export function detectPrivateLeaks(state: unknown, viewSide: 0 | 1): string[] {
  const players = playersOf(state)
  const leaks: string[] = []
  players.forEach((p, i) => {
    if (i === viewSide || !isObj(p)) return
    const dice = asArray(p.dice)
    if (dice.some((d) => Number(d) !== DICE_UNSPECIFIED)) {
      leaks.push(`players[${i}].dice: 对手骰面种类可见（应为全 UNSPECIFIED）`)
    }
    const hand = asArray(p.handCard)
    if (hand.some((c) => isObj(c) && Number(c.definitionId ?? 0) !== 0)) {
      leaks.push(`players[${i}].handCard: 对手手牌 definitionId 可见（应为 0）`)
    }
  })
  return leaks
}

const stripOpponentPrivate = (player: AnyObj): AnyObj => ({
  ...player,
  dice: asArray(player.dice).map(() => DICE_UNSPECIFIED),
  handCard: asArray(player.handCard).map((c) => (isObj(c) ? { ...c, definitionId: 0 } : c)),
})

/** 脱敏后的玩家视角 state（结构保持不变，只归零对手私有字段） */
export function redactStateForSide(state: unknown, viewSide: 0 | 1): unknown {
  if (!isObj(state)) return state ?? null
  const leaks = detectPrivateLeaks(state, viewSide)
  const players = playersOf(state).map((p, i) =>
    isObj(p) && i !== viewSide ? stripOpponentPrivate(p) : p,
  )
  const out: AnyObj = { ...state, players }
  if (isObj(state.player)) {
    out.player = players[viewSide] ?? (isObj(state.player) && viewSide === 0 ? state.player : null)
  }
  // 泄漏已按上面统一抹掉；此处保留键以便调用侧读 leaks（不写入 evidence 本身）
  void leaks
  return out
}

/** 从脱敏后的 state 取读数摘要（骰/手牌数量与本人构成、双方角色资源） */
export function stateSummaryOf(state: unknown, viewSide: 0 | 1): StateSummary | null {
  const players = playersOf(state)
  if (players.length === 0) return null
  const self = isObj(players[viewSide]) ? players[viewSide] : {}
  const opp = isObj(players[1 - viewSide]) ? players[1 - viewSide] : {}
  const selfDice = diceNames(self.dice)
  const selfHand = handDefIds(self)
  return {
    phase: isObj(state) ? (state.phase ?? null) : null,
    roundNumber: isObj(state) && typeof state.roundNumber === "number" ? state.roundNumber : null,
    currentTurn: isObj(state) && typeof state.currentTurn === "number" ? state.currentTurn : null,
    selfDice,
    selfDiceTotal: selfDice.length,
    selfHand,
    selfHandCount: selfHand.length,
    oppDiceCount: asArray(opp.dice).length,
    oppHandCount: asArray(opp.handCard).length,
    selfCharacters: characterRows(self),
    oppCharacters: characterRows(opp),
  }
}

/**
 * 一次性完成"脱敏 + 摘要 + 报告"。`sourceLabel` 说明原始 state 是从哪条通道取的
 * （如 `api/mcp/0/state`），写进报告的 note 便于追溯。
 */
export function redactForEvidence(
  state: unknown,
  viewSide: 0 | 1,
  sourceLabel = "api/mcp/<side>/state",
): { stateView: unknown | null; stateSummary: StateSummary | null; report: RedactionReport } {
  if (state === null || state === undefined) {
    return {
      stateView: null,
      stateSummary: null,
      report: {
        viewSide,
        opponentPrivate: "absent",
        leaksDetected: [],
        note: `${sourceLabel}: 本拍没有取得 state`,
      },
    }
  }
  const leaksDetected = detectPrivateLeaks(state, viewSide)
  const stateView = redactStateForSide(state, viewSide)
  const stateSummary = stateSummaryOf(stateView, viewSide)
  const opp = 1 - viewSide
  return {
    stateView,
    stateSummary,
    report: {
      viewSide,
      opponentPrivate: "counts-only",
      leaksDetected,
      note:
        `${sourceLabel}: 本人骰面/手牌原样保留；players[${opp}] 的骰面与手牌 definitionId 按玩家视角归零，只留数量`
        + (leaksDetected.length > 0 ? `（注入前检出 ${leaksDetected.length} 处泄漏，已抹掉）` : ""),
    },
  }
}

/** 骰面短名表（仅供 UI/汇总复用，单一来源 = trace.ts） */
export { DICE_TYPE_NAMES }
