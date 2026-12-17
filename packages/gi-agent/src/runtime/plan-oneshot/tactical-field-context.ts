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

import type { GameData } from "@gi-tcg/core"
import { endPhaseFactsOf, type EndPhaseFacts } from "./end-phase-projection.js"

const cache = new WeakMap<GameData, Map<string, EndPhaseFacts>>()
/** The trace's game version identifies the card definitions. Older traces without it cannot supply an exact preview. */
export function tacticalFacts(data: GameData, gameVersion?: string): EndPhaseFacts | undefined {
  if (!gameVersion) return undefined
  const group = cache.get(data) ?? new Map<string, EndPhaseFacts>()
  const existing = group.get(gameVersion)
  if (existing) return existing
  cache.set(data, group)
  let facts: EndPhaseFacts | undefined
  const resolve = () => facts ??= endPhaseFactsOf(data, { gameVersion })
  const lazy: EndPhaseFacts = {
    classify: id => resolve().classify(id),
    mayReduceIncomingDamage: id => resolve().mayReduceIncomingDamage(id),
  }
  group.set(gameVersion, lazy)
  return lazy
}
