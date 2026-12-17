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
import { planMetricSetIdOf, validatePlanMetricSet } from "./metric-plan.js"
import {
  FIXED_R1_MECHANIC_PRESET_ID,
  FIXED_R1_MECHANIC_SPECS,
  createFixedR1MechanicMetricSet,
} from "./metric-presets.js"

describe("metric-presets (Arm B fixed mechanism set)", () => {
  it("produces valid deterministic player-view metrics matching §6.1 endpoints for V1 and V2", () => {
    expect(FIXED_R1_MECHANIC_PRESET_ID).toBe("fixed-r1-mechanics-v1")
    expect(FIXED_R1_MECHANIC_SPECS.map((s) => ({ endpoint: s.endpoint, direction: s.direction }))).toEqual([
      { endpoint: "dealtR1", direction: "higher" },
      { endpoint: "hurtR1", direction: "lower" },
      { endpoint: "actHpEndR1", direction: "higher" },
      { endpoint: "diceLeftR1", direction: "lower" },
      { endpoint: "diceUsableR1", direction: "higher" },
    ])

    for (const planVersion of ["GamePlanV1", "GamePlanV2"] as const) {
      const a = createFixedR1MechanicMetricSet({ planVersion, layer: "general" })
      const b = createFixedR1MechanicMetricSet({ planVersion, layer: "general" })
      expect(a).toEqual(b)
      expect(planMetricSetIdOf(a.metrics)).toBe(planMetricSetIdOf(b.metrics))
      const validation = validatePlanMetricSet(a)
      expect(validation.issues).toEqual([])
      expect(validation.metricSetId).toBe(planMetricSetIdOf(a.metrics))
      expect(a.metrics.every((m) => m.view === "decision-side")).toBe(true)
      expect(a.metrics.every((m) => m.checkpoint?.round === 1 && m.checkpoint.at === "round-end")).toBe(true)
    }
  })
})
