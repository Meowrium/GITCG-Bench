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

import { describe, expect, it } from "vitest"
import type { AnyGamePlanV1V2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import {
  collectProtectedForbidIds,
  formatPairedReplayMarkdown,
  parseFaceNames,
  restoreTuningForbidDefIds,
  stripUnconditionalIntentDeclareEnd,
  summarizeStats,
} from "./me2-scenario1-ablation-and-replays.js"

function basePlan(): AnyGamePlanV1V2 {
  return {
    version: "GamePlanV2",
    planId: "orig",
    parentPlanId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    author: "test",
    context: { gameVersion: "v4.0.0", deckCode: "D", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: 46,
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "elementalTuning", discard: { forbid_def_ids: [101, 102], prefer: ["*"] } },
        reason: "tune",
      },
      { priority: 99, when: [], then: { action_case: "declareEnd" }, reason: "end" },
    ],
    intents: [
      {
        id: "post_burst_pivot",
        entry_priority: 100,
        entry_when: [{ field: "round", op: ">=", value: 2 }],
        rules: [
          { priority: 1, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill" }, reason: "s" },
          { priority: 9, when: [{ field: "dice.total", op: "==", value: 0 }], then: { action_case: "declareEnd" }, reason: "cond-end" },
          { priority: 95, when: [], then: { action_case: "declareEnd" }, reason: "trap" },
        ],
      },
    ],
    fallback: { policy: "conservative" },
  } as unknown as AnyGamePlanV1V2
}

describe("me2-scenario1-ablation-and-replays helpers", () => {
  it("stripUnconditionalIntentDeclareEnd removes only unconditional declareEnd inside intents", () => {
    const src = basePlan()
    const { plan, removed } = stripUnconditionalIntentDeclareEnd(src)
    expect(removed).toEqual([{ intentId: "post_burst_pivot", priority: 95 }])
    const v2 = plan as { intents: Array<{ rules: Array<{ priority: number }> }>; rules: Array<{ priority: number }> }
    expect(v2.intents[0]!.rules.map((r) => r.priority)).toEqual([1, 9])
    expect(v2.rules.map((r) => r.priority)).toEqual([46, 99])
  })

  it("collectProtectedForbidIds and restoreTuningForbidDefIds restore missing protected cards", () => {
    const hStar = basePlan()
    const protectedIds = [101, 102, 203, 204]
    expect(collectProtectedForbidIds(hStar)).toEqual([101, 102])
    const { plan, patchedRules } = restoreTuningForbidDefIds(hStar, protectedIds)
    expect(patchedRules).toEqual(["rules[0](p=46):+2"])
    expect(collectProtectedForbidIds(plan)).toEqual([101, 102, 203, 204])
  })

  it("summarizeStats computes exact delta, counts, and phases", () => {
    const s = summarizeStats([
      { seed: 1, seat: 0, pool: "train", base: "W", candidate: "L", phase: "调和" },
      { seed: 1, seat: 1, pool: "train", base: "W", candidate: "L", phase: "出牌顺序或目标" },
      { seed: 2, seat: 0, pool: "pub-a", base: "L", candidate: "W" },
      { seed: 2, seat: 1, pool: "pub-a", base: "W", candidate: "W" },
    ])
    expect(s.WL).toBe(2)
    expect(s.LW).toBe(1)
    expect(s.WW).toBe(1)
    expect(s.delta).toBeCloseTo(-25, 5)
    expect(s.phases).toEqual({ 调和: 1, 出牌顺序或目标: 1 })
    expect(s.ci[0]).toBeLessThanOrEqual(s.ci[1])
  })

  it("parseFaceNames and formatPairedReplayMarkdown render Chinese names and divergence marker", () => {
    const names = parseFaceNames("### 雷泽 (1402)\n- **刘苏** [322009]\n- 吐纳真定 (211041)")
    expect(names.get(1402)).toBe("雷泽")
    expect(names.get(322009)).toBe("刘苏")
    expect(names.get(211041)).toBe("吐纳真定")
    const md = formatPairedReplayMarkdown({
      title: "测试对局",
      treeId: "t1",
      variant: "patch-AB",
      pool: "train",
      seed: 1700400001,
      seat: 0,
      basePlanId: "b1",
      candPlanId: "c1",
      baseOutcome: "W",
      candOutcome: "L",
      baseFrames: [{
        seq: 0, round: 1, method: "action", action: "playCard:322009", response: "{}", ruleKey: "general:global:10",
        reason: "play ally", activeIntent: null, active: [1402, 1402], hp: [[10], [10]], energy: [[0], [0]], dice: ["electro"], hand: [322009, 211041],
      }],
      candFrames: [{
        seq: 0, round: 1, method: "action", action: "elementalTuning:211041", response: "{}", ruleKey: "intent:t:global:5",
        reason: "tune", activeIntent: "t", active: [1402, 1402], hp: [[10], [10]], energy: [[0], [0]], dice: ["electro"], hand: [322009, 211041],
      }],
      firstDiffIndex: 0,
      category: "调和",
      names,
      whySelected: "demo",
    })
    expect(md).toContain("雷泽(1402)")
    expect(md).toContain("打出 刘苏(322009)")
    expect(md).toContain("调和弃牌 吐纳真定(211041)")
    expect(md).toContain("**★**")
  })
})
