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
 * M1 跨模块契约测试（2026-09-21）：`plan-replay.ts` 的 `replayWhenTrueRefs` 与
 * `cli/thenmiss-split.ts` 的 `zeroHitBuckets` 的**接线形状**——这正是
 * run-plan-reflect.ts 消费侧要照抄的三步：
 *   ① loadReplayCorpus（本侧语料）
 *   ② replayWhenTrueRefs(plan, corpus, gameData) ⇒「when 曾为真」的规则键集合
 *   ③ zeroHitBuckets(refs, summary.perRuleHits, split, { whenTrueRefs })
 *      ⇒ shadowedZeroHit（可达但恒被截胡）与 neverMatched（when 从未为真）分开
 *
 * 回归背景：d7-ctrl 的 global:62（when = combatStatus.has.113052 && active.defId==1305，
 * 静态 when 真 3 次、hits=0、thenMiss=0）此前落进 neverMatched，反射 prompt 告诉模型
 * 「when never became true」 ⇒ 该轮 patch 直接把这条**可达但恒被遮蔽**的规则删了。
 * 本文件用一个"恒真高优先规则压住恒真低优先规则"的最小 fixture 钉住正确分桶。
 */

import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import { loadReplayCorpus, replayPlan, replayWhenTrueRefs, sideFileNames } from "../plan-replay.js"
import { splitThenMiss, zeroHitBuckets } from "./thenmiss-split.js"
import type { GamePlanV1 } from "../game-plan-v1.js"

const gameData = getData(CURRENT_VERSION)

/** 与 fixture 落盘的批跑聚合读数一致（执行期只由 global:5 作答，global:20 零命中零 thenMiss） */
const FIXTURE_PER_RULE_HITS = { "global:5": 2 }
const FIXTURE_PER_RULE_THEN_MISS = {}

/** 两条恒真规则：priority 5 先命中，priority 20 的 when 恒真但永远轮不到它 */
function shadowPlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "cccccccccccc",
    parentPlanId: null,
    createdAt: "2026-09-21T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      { priority: 5, when: [], then: { action_case: "declareEnd" }, reason: "恒真高优先（执行期作答）" },
      { priority: 20, when: [], then: { action_case: "declareEnd" }, reason: "恒真低优先（恒被截胡）" },
    ],
    fallback: { policy: "conservative" },
  }
}

/** 两局语料：条目 matchedRule 恒为 global:5（执行期作答者），与静态首条命中一致 */
function writeFixture(runDir: string): void {
  const { traceName } = sideFileNames(0)
  for (const [i, game] of ["game-0001", "game-0002"].entries()) {
    const gameDir = join(runDir, game)
    mkdirSync(gameDir, { recursive: true })
    const state = { roundNumber: 3, currentTurn: 1, player: [] }
    const entries = [0, 1].map((seq) => ({
      seq, stateLogIndex: null, round: 3, turn: 1, method: "action", phaseId: null,
      candidateCount: 3, matchedRule: { scope: "global", priority: 5, reason: "执行期作答" },
      fallbackUsed: false, chosen: { actionCase: "declareEnd" }, notes: [],
      stateSignature: JSON.stringify(state),
    }))
    writeFileSync(join(gameDir, traceName), JSON.stringify({
      version: "PlanTraceV1", planId: "cccccccccccc", parentPlanId: null, seed: 900 + i,
      deckCodes: ["ABC", "ABC"], side: 0, opponentPolicy: "baseline", entries,
      summary: {
        result: "win", rounds: 5,
        decisionCounts: { total: 2, ruleMatched: 2, fallback: 0 }, coverage: 1,
        perMethod: { action: { total: 2, ruleMatched: 2, fallback: 0 } },
        perRuleHits: FIXTURE_PER_RULE_HITS, perRuleThenMiss: FIXTURE_PER_RULE_THEN_MISS,
      },
    }))
  }
}

describe("M1 契约：replayWhenTrueRefs ⇒ zeroHitBuckets.shadowedZeroHit", () => {
  it("when 恒真但恒被截胡的规则进 shadowedZeroHit；不传证据则回落 neverMatched（旧口径）", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "shadowed-zero-hit-"))
    try {
      writeFixture(runDir)
      const plan = shadowPlan()
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points).toHaveLength(4)

      // ② 静态回放：global:5 首条命中 4 次；global:20 when 恒真但 hits=0 / shadowed=4
      const replay = replayPlan(plan, corpus, gameData)
      expect(replay.pointKeys).toEqual(["global:5", "global:5", "global:5", "global:5"])
      expect(replay.perRule["global:5"]).toEqual({ hits: 4, shadowed: 0 })
      expect(replay.perRule["global:20"]).toEqual({ hits: 0, shadowed: 4 })
      const whenTrue = replayWhenTrueRefs({ general: plan }, corpus, gameData)
      expect([...whenTrue].sort()).toEqual(["global:20", "global:5"])

      // ③ 分桶：global:20 零命中、无 thenMiss ⇒ 有证据 → 遮蔽桶；无证据 → neverMatched
      const split = splitThenMiss(FIXTURE_PER_RULE_THEN_MISS, {}, {})
      const refs = ["global:5", "global:20"]
      const withEvidence = zeroHitBuckets(refs, FIXTURE_PER_RULE_HITS, split, { whenTrueRefs: whenTrue })
      expect(withEvidence.shadowedZeroHit).toEqual(["global:20"])
      expect(withEvidence.neverMatched).toEqual([])
      const legacy = zeroHitBuckets(refs, FIXTURE_PER_RULE_HITS, split)
      expect(legacy.neverMatched).toEqual(["global:20"])
      expect(legacy.shadowedZeroHit).toEqual([])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})
