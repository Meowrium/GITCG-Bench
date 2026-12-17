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

import { PbDiceType } from "@gi-tcg/typings"
import type { TacticalGuardTrace } from "./trace.js"
import type { RpcAction } from "./action-match.js"

const woven = [PbDiceType.CRYO, PbDiceType.HYDRO, PbDiceType.PYRO, PbDiceType.ELECTRO, PbDiceType.ANEMO, PbDiceType.GEO, PbDiceType.DENDRO]
const fixed = new Map(woven.map((face, i) => [331101 + 100 * i, face]))
export const guardCardDefId = (id: number) => id === 331802 || id === 330002 || fixed.has(id)
export function isGuardedPlay(action: RpcAction): boolean {
  const play = action.action
  return play?.$case === "playCard" && guardCardDefId(play.value.cardDefinitionId)
}
export function isImmediateDiceProducerPlay(action: RpcAction): boolean {
  const play = action.action
  return play?.$case === "playCard" && (play.value.cardDefinitionId === 330002 || fixed.has(play.value.cardDefinitionId))
}

export function diceOutcomes(card: number): PbDiceType[][] {
  if (card === 330002) return woven.flatMap((a, i) => woven.slice(i + 1).map(b => [a, b]))
  const face = fixed.get(card)
  return face === undefined ? [] : [[face]]
}

/** A payment must contain at least one die unavailable before the generator. Tuning is conversion, not consumption. */
export function spendsGeneratedDie(action: RpcAction, paid: readonly PbDiceType[], prior: readonly PbDiceType[]): boolean {
  if (action.action?.$case === "elementalTuning" || action.action?.$case === "declareEnd" || !action.action) return false
  const remaining = [...prior]
  for (const face of paid) {
    const i = remaining.indexOf(face)
    if (i === -1) return true
    remaining.splice(i, 1)
  }
  return false
}

export type ShadowConsumption = "spend" | "stop" | "unknown"
export async function evaluateCardGuard(input: {
  cardDefId: number
  teamTerminal: boolean
  retainsTurn: boolean
  storage: boolean
  nodesLeft: number
  probe: (added: readonly PbDiceType[]) => Promise<ShadowConsumption>
}): Promise<TacticalGuardTrace> {
  const { cardDefId } = input
  let outcomes = 0
  const finish = (decision: TacticalGuardTrace["decision"], reason: string) => ({ cardDefId, decision, reason, outcomes })
  if (cardDefId === 331802) return input.teamTerminal ? finish("block", "team-terminal-before-payoff") : finish("abstain", "no-team-terminal-proof")
  const pool = diceOutcomes(cardDefId)
  if (!pool.length || !input.retainsTurn) return finish("abstain", "unknown-next-window")
  if (pool.length > input.nodesLeft) return finish("abstain", "node-budget")
  let spend = 0, stop = 0
  for (const added of pool) {
    outcomes++
    let result: ShadowConsumption
    try { result = await input.probe(added) } catch { return finish("abstain", "unsupported-shadow") }
    if (result === "spend") spend++
    if (result === "stop") stop++
  }
  if (spend === pool.length) return finish("allow", "all-outcomes-spend")
  if (stop === pool.length && !input.storage) return finish("block", "all-outcomes-stop")
  return finish("abstain", stop === pool.length ? "dice-storage" : "mixed-or-unverified")
}
