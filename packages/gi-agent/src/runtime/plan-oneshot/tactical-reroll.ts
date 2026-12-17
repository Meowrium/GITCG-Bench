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

import { PbDiceType } from "@gi-tcg/typings"
import { DICE_TYPE_BY_ELEMENT, ELEMENT_NAMES, evaluateWhenAll, type ElementName, type PlanFieldContext } from "./fields.js"
import type { RerollRuleV1 } from "./game-plan-v1.js"
import { buildIntentIndex } from "./intent-machine.js"
import type { PlanIntentV2 } from "./game-plan-v2.js"

/** Read the current slot or evaluate entry conditions; never execute exits, edges or script steps here. */
export function peekRerollIntent(intents: readonly PlanIntentV2[] | undefined, current: string | null, ctx: PlanFieldContext): string | null {
  const index = buildIntentIndex(intents)
  if (!index) return null
  if (current !== null && index.byId.has(current)) return current
  return index.entryOrder.find(node => evaluateWhenAll(node.entry_when, ctx))?.id ?? null
}

/** The RPC takes die faces, including multiplicities, not indices of the dice. */
export function diceToReroll(rule: RerollRuleV1, dice: readonly PbDiceType[]): PbDiceType[] {
  if (!rule.buckets?.length) {
    const keep = new Set<number>([PbDiceType.UNSPECIFIED, PbDiceType.OMNI])
    for (const name of rule.keepElements ?? []) keep.add(DICE_TYPE_BY_ELEMENT[name as ElementName | "omni"])
    const rest = dice.filter(d => !keep.has(d))
    return rest.slice(Math.max(0, (rule.minKeep ?? 0) - (dice.length - rest.length)))
  }
  const locked = dice.map(face => face === PbDiceType.UNSPECIFIED)
  const count = (face: PbDiceType) => dice.filter((d, i) => !locked[i] && d === face).length
  const colors = ELEMENT_NAMES.map(name => DICE_TYPE_BY_ELEMENT[name])
  const reserve = (face: PbDiceType, demand: number) => {
    for (let i = 0; i < dice.length && demand > 0; i++) {
      if (!locked[i] && dice[i] === face) {
        locked[i] = true
        demand--
      }
    }
    return demand
  }
  const ordered = [...rule.buckets].sort((a, b) => Number(a.kind === "anySame") - Number(b.kind === "anySame") || (a.priority ?? 0) - (b.priority ?? 0))
  for (const bucket of ordered) {
    const face = bucket.kind === "element" ? DICE_TYPE_BY_ELEMENT[bucket.element as ElementName] : colors.reduce((best, f) => count(f) > count(best) ? f : best)
    reserve(PbDiceType.OMNI, reserve(face, bucket.count))
  }
  const rest = dice.filter((d, i) => !locked[i] && (rule.keepOmni === false || d !== PbDiceType.OMNI))
  return rest.slice(Math.max(0, (rule.minKeep ?? 0) - (dice.length - rest.length)))
}
