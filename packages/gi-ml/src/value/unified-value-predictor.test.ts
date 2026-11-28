// Copyright (C) 2026 Meowrium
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

import { describe, test, expect } from "vitest"
import { predictValue } from "./unified-value-predictor.js"
import type { GbdtTree, GbrlValueArtifact } from "./nonlinear-artifacts.js"
import type { MlValueSample } from "../contracts/index.js"

// ======================== GBRL dispatch ========================
// python/gitcg_ml/train_gbrl_value.py emits artifact_type "gbrl_value.v1" and
// does NOT inline the tree structure (that lives in a sibling
// `.gbrl-trees.json`). predictValue must therefore accept the artifact and
// degrade to clamp01(bias) instead of throwing on an absent `trees` array.
describe("predictValue (gbrl_value.v1)", () => {
  const sample: MlValueSample = {
    sample_id: "s1",
    source: "self_play",
    state_ref: "dp1",
    target_value: 0.5,
    feature_slots: {
      "self.total_health": 15,
      "self.dice_count": 5,
    },
  }

  const trees: GbdtTree[] = [
    {
      nodes: [
        // Numeric split goes left when value <= threshold, so low health (left)
        // scores -1.0 and high health (right) scores +1.0.
        { feature: "self.total_health", threshold: 10, left: 1, right: 2, value: null },
        { feature: null, threshold: null, left: null, right: null, value: -1.0 },
        { feature: null, threshold: null, left: null, right: null, value: 1.0 },
      ],
    },
  ]

  const artifact: GbrlValueArtifact = {
    artifact_type: "gbrl_value.v1",
    artifact_version: "gbrl_direct_value",
    created_at: "2025-01-01",
    model_path: "artifacts/v20.gbrl_model",
    features_path: "artifacts/v20.gbrl_model.features.json",
    bias: 0.4,
    learning_rate: 0.1,
    feature_names: ["self.total_health", "self.dice_count"],
    metadata: {
      dataset_id: "fixture",
      sample_count: 10,
      n_estimators: 1,
      max_depth: 1,
      engine: "gbrl_direct",
    },
  }

  test("without inline trees falls back to clamp01(bias)", () => {
    expect(predictValue(artifact, sample)).toBeCloseTo(0.4, 6)
  })

  test("with merged trees uses the GBDT path", () => {
    // health=15 > 10 → +1.0 ⇒ 0.4 + 0.1 * 1.0 = 0.5
    expect(predictValue({ ...artifact, trees }, sample)).toBeCloseTo(0.5, 6)
  })

  test("bias outside [0, 1] is clamped", () => {
    expect(predictValue({ ...artifact, bias: 1.4 }, sample)).toBe(1)
  })
})
