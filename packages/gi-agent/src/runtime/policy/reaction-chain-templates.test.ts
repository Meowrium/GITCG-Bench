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

import { describe, expect, it } from "vitest"
import type { ObservationV1 } from "@gi-tcg/ml/contracts"
import { matchReactionChainTemplates } from "./reaction-chain-templates.js"

describe("P0-1a — matchReactionChainTemplates static ESM element map", () => {
  it("matches executable reaction chain for 1301 (Diluc/pyro) + 1203 (Mona/hydro)", () => {
    const observation = {
      self: {
        characters: [
          { definition_id: 1301, alive: true, is_active: true, aura: null },
          { definition_id: 1203, alive: true, is_active: false, aura: null },
        ],
      },
      opponent: {
        characters: [
          { definition_id: 1101, alive: true, is_active: true, aura: 2 }, // hydro aura
        ],
      },
    } as unknown as ObservationV1

    const matches = matchReactionChainTemplates(observation)
    expect(matches.length).toBeGreaterThanOrEqual(1)
    expect(matches.some((m) => m.executable && m.completed_steps > 0)).toBe(true)
  })
})
