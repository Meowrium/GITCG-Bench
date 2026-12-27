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

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { DICE_ZERO } from "./dice-vector.js"
import type { ActionPhaseSnapshot } from "./state-snapshot.js"
import { createGbdtValueFn } from "./value-features.js"

function makeSnapshot(who: 0 | 1): ActionPhaseSnapshot {
  return {
    who,
    chars: [
      {
        id: who * 10 + 1,
        definitionId: 1101,
        hp: 10,
        maxHp: 10,
        energy: 0,
        maxEnergy: 2,
        alive: true,
        aura: 0,
        equipDefIds: [],
      },
    ],
    activeIdx: 0,
    dice: DICE_ZERO,
    handDefIds: [],
    supports: [],
    summons: [],
    combatStatuses: [],
    declaredEnd: false,
    roundNumber: 1,
  }
}

describe("P0-1c: createGbdtValueFn GBRL ESM loading", () => {
  it("falls back cleanly when trees JSON is missing and loads GBRL trees via static ESM readFileSync", () => {
    const dir = mkdtempSync(join(tmpdir(), "gi-agent-gbrl-"))
    try {
      const modelPath = join(dir, "sample.gbrl_model")
      const treesPath = join(dir, "sample.gbrl-trees.json")
      const selfSnap = makeSnapshot(0)
      const oppSnap = makeSnapshot(1)

      const artifact = {
        artifact_type: "gbrl_value.v1",
        model_path: modelPath,
        features_path: join(dir, "features.json"),
        bias: 0.25,
        feature_names: [],
      }

      // Missing trees JSON: must not throw ReferenceError: require is not defined
      const missingFn = createGbdtValueFn(artifact)
      expect(missingFn).not.toBeNull()
      expect(Number.isFinite(missingFn!(selfSnap, oppSnap))).toBe(true)

      // Present trees JSON: loads via static ESM readFileSync and evaluates ensemble
      writeFileSync(
        treesPath,
        JSON.stringify({
          bias: 1.25,
          feature_names: ["__nonexistent__"],
          trees: [
            {
              depth: 1,
              levels: [{ feature_idx: 0, threshold: 0.5 }],
              leaves: [0.5, -0.5],
            },
          ],
        }),
        "utf8",
      )

      const loadedFn = createGbdtValueFn(artifact)
      expect(loadedFn).not.toBeNull()
      expect(loadedFn!(selfSnap, oppSnap)).toBeCloseTo(1.75, 10)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
