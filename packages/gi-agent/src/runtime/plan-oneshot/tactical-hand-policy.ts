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

import type { ActionMatchContext, RpcAction } from "./action-match.js"
import { evaluateWhenAll, type PlanFieldContext } from "./fields.js"
import type { PlanIntentV2 } from "./game-plan-v2.js"

type Policy = NonNullable<PlanIntentV2["handPolicy"]>
export interface PolicyLayer { active?: Policy; global?: Policy; ctx: PlanFieldContext }

/** Protection is the union of both routed layers. Preferences break ties only within legal rule matches. */
export function resolveHandPolicy(layers: readonly PolicyLayer[], match: Pick<ActionMatchContext, "selfHandCardDefIds">, lockedCardInstances: readonly number[] = []) {
  const locked = new Set(lockedCardInstances)
  const keep = new Set<number>()
  const expired = new Set<number>()
  const entries = [new Map<number, number>(), new Map<number, number>()] as const
  for (const { active, global, ctx } of layers) for (const [tier, policy] of [active, global].entries()) {
    const applies = (rule: NonNullable<Policy["protect"]>[number]) => (rule.lastRound === undefined || ctx.state.roundNumber <= rule.lastRound) && evaluateWhenAll(rule.when, ctx)
    for (const rule of policy?.protect ?? []) if (applies(rule)) keep.add(rule.cardDefId)
    const ranks = entries[tier]!
    for (const rule of policy?.preferDiscard ?? []) if (applies(rule)) {
      const priority = rule.priority ?? 0
      ranks.set(rule.cardDefId, Math.max(ranks.get(rule.cardDefId) ?? -Infinity, priority))
    }
    for (const rule of policy?.latePlayMaxRound ?? []) {
      if (ctx.state.roundNumber > rule.round && evaluateWhenAll(rule.when, ctx)) expired.add(rule.cardDefId)
    }
  }
  // Rank globally within each scope; stable sorting keeps routed-layer/declaration order on a tie.
  const preferences = entries.map(byId => new Map([...byId].sort((a, b) => b[1] - a[1]).map(([id], i) => [id, i])))
  const discard = (a: RpcAction) => a.action?.$case === "elementalTuning" ? match.selfHandCardDefIds.get(a.action.value.removedCardId) : undefined
  return {
    allows(action: RpcAction) {
      if (action.action?.$case === "playCard") return !expired.has(action.action.value.cardDefinitionId)
      if (action.action?.$case !== "elementalTuning") return true
      if (locked.has(action.action.value.removedCardId)) return false
      const id = discard(action)
      return id === undefined ? keep.size === 0 : !keep.has(id)
    },
    compare(a: RpcAction, b: RpcAction) {
      const x = discard(a), y = discard(b)
      if (x === undefined || y === undefined) return 0
      for (const ranks of preferences) {
        const rx = ranks.get(x) ?? Infinity, ry = ranks.get(y) ?? Infinity
        if (rx !== ry) return rx < ry ? -1 : 1
      }
      return 0
    },
  }
}
