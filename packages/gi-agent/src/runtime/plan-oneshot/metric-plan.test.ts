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
 * `PlanMetricV1`（`metric-plan.ts`）单元与真实引擎端到端测试。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  type DeckConfig,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { loadPlanWithValidation, runPlanBatch } from "./batch-runner.js"
import { computePlanId } from "./validate.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"
import { openingOutcomeOf, type OpeningOutcomeMutation, type OpeningOutcomeRow, type OpeningOutcomeSnapshot } from "./opening-outcome.js"
import { validateBoundarySnapshotsFile } from "./boundary-snapshots.js"
import { playerPerspectiveResultOf } from "./expression/evaluate.js"
import type { PlanExprNode } from "./expression/types.js"
import {
  PLAN_METRIC_SCHEMA,
  PLAN_METRIC_SET_SCHEMA,
  evaluatePlanMetric,
  extractGameLogSlice,
  metricOutcomeOf,
  planMetricIdOf,
  validatePlanMetric,
  validatePlanMetricSet,
  type PlanMetricV1,
} from "./metric-plan.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const data = getData(CURRENT_VERSION)

function makeV2TestPlan(): GamePlanV2 {
  const base: Omit<GamePlanV1, "version"> = {
    planId: "metric-v2-tmp",
    parentPlanId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["test"] },
    opening: {
      chooseActive: [{ characterDefId: deck0.characters[0], reason: "首发一号位" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "火骰与万能" }],
    },
    phases: [],
    rules: [
      { priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "骰尽结束" },
    ],
    fallback: { policy: "conservative" },
  }
  const intents: PlanIntentV2[] = [
    {
      id: "setup",
      entry_priority: 100,
      entry_when: [],
      horizon: { min: 1 },
      success_when: [{ field: "round", op: ">=", value: 4 }],
      rules: [
        {
          priority: 5,
          when: [],
          then: { action_case: "useSkill", skill_type: "elemental_skill" },
          sets: ["r1Setup"],
          reason: "setup 战技",
        },
      ],
    },
  ]
  const plan: GamePlanV2 = { ...base, version: "GamePlanV2", intents }
  return { ...plan, planId: computePlanId(plan) }
}

function makeMetric(overrides: Partial<PlanMetricV1> = {}): PlanMetricV1 {
  return {
    schema: PLAN_METRIC_SCHEMA,
    id: "r1_active_hp",
    planVersion: "GamePlanV2",
    layer: "",
    checkpoint: { round: 1, at: "round-end" },
    view: "decision-side",
    direction: "higher",
    expression: { kind: "field", field: "self.active.hp" },
    ...overrides,
  }
}

function outcomeSnapshotOf(state: GameState): OpeningOutcomeSnapshot {
  return {
    roundNumber: state.roundNumber,
    phase: state.phase,
    players: state.players.map((p, idx) => ({
      who: idx,
      activeCharacterId: p.activeCharacterId ?? null,
      dice: [...p.dice],
      characters: p.characters.map((c) => ({
        id: c.id,
        defId: c.definition.id,
        health: c.variables.health,
        alive: c.variables.alive,
        energy: c.variables.energy,
        maxEnergy: c.variables.maxEnergy,
        entityDefIds: c.entities.map((e) => e.definition.id),
      })),
      handDefIds: p.hands.map((c) => c.definition.id),
      combatStatusDefIds: p.combatStatuses.map((s) => s.definition.id),
      roundSkillLog: [...p.roundSkillLog.entries()].map(([charEntityId, skillIds]) => ({
        defId: p.characters.find((c) => c.id === charEntityId)?.definition.id ?? charEntityId,
        skillIds: [...skillIds],
      })),
    })),
  }
}

describe("metric-plan: 校验与内容寻址", () => {
  it("合法单切片与 deltaSlices 指标通过校验；title / rationale 不改变 metricId", () => {
    const m1 = makeMetric({ title: "A", rationale: "r1" })
    const m2 = makeMetric({ title: "B", rationale: "r2" })
    const r1 = validatePlanMetric(m1)
    const r2 = validatePlanMetric(m2)
    expect(r1.issues).toEqual([])
    expect(r2.issues).toEqual([])
    expect(r1.metricId).toBe(planMetricIdOf(m1))
    expect(r1.metricId).toBe(r2.metricId)

    const delta = validatePlanMetric({
      schema: PLAN_METRIC_SCHEMA,
      id: "delta_hp_r1_r2",
      planVersion: "GamePlanV2",
      layer: "general",
      deltaSlices: [{ round: 1, at: "round-action-start" }, { round: 1, at: "round-end" }],
      view: "decision-side",
      expression: { kind: "field", field: "self.active.hp" },
    })
    expect(delta.issues).toEqual([])
    expect(delta.valueType).toBe("number")
  })

  it("拒收终局 winner、布尔直出、互斥/缺失切片，且遵循各切片机制回合上界", () => {
    // winner 禁止
    const winnerRes = validatePlanMetric(makeMetric({
      expression: { kind: "mechanic", endpoint: "winner" },
    }))
    expect(winnerRes.issues.some((i) => i.code === "forbidden-endpoint")).toBe(true)

    // boolean 表达式未包 indicator ⇒ metric-requires-number
    const boolRes = validatePlanMetric(makeMetric({
      expression: { kind: "field", field: "self.active.alive" },
    }))
    expect(boolRes.issues.some((i) => i.code === "metric-requires-number")).toBe(true)

    // round=1, round-action-start 上界为 0 ⇒ 拒绝 dealtR1 且不触发 invalid-option
    const r1StartMech = validatePlanMetric(makeMetric({
      checkpoint: { round: 1, at: "round-action-start" },
      expression: { kind: "mechanic", endpoint: "dealtR1" },
    }))
    expect(r1StartMech.issues.some((i) => i.code === "invalid-option")).toBe(false)
    expect(r1StartMech.issues.some((i) => i.code === "mechanic-round-exceeded")).toBe(true)

    // round=2, round-action-start 上界为 1 ⇒ 允许 dealtR1 与 equipmentBefore:...:2，拒绝 dealtThroughR3
    const charId = deck0.characters[0]!
    const cardId = deck0.cards[0]!
    const allowR2Start = validatePlanMetric(makeMetric({
      checkpoint: { round: 2, at: "round-action-start" },
      expression: {
        kind: "add",
        operands: [
          { kind: "mechanic", endpoint: "dealtR1" },
          { kind: "mechanic", endpoint: `equipmentBefore:${charId}:${cardId}:2` },
        ],
      },
    }))
    expect(allowR2Start.issues).toEqual([])

    const forbidFutureR2Start = validatePlanMetric(makeMetric({
      checkpoint: { round: 2, at: "round-action-start" },
      expression: { kind: "mechanic", endpoint: "dealtThroughR3" },
    }))
    expect(forbidFutureR2Start.issues.some((i) => i.code === "mechanic-round-exceeded")).toBe(true)

    // 互斥与缺失切片
    const both = validatePlanMetric({
      ...makeMetric(),
      deltaSlices: [{ round: 1, at: "round-action-start" }, { round: 1, at: "round-end" }],
    })
    expect(both.issues.some((i) => i.code === "conflicting-slices")).toBe(true)
  })

  it("deckContext 解析通用机制端点中的未知角色/技能/装备 id（unresolved-mechanic-id）", () => {
    const deckContext = { characters: deck0.characters, cards: deck0.cards, gameData: data }
    const badSkill = validatePlanMetric(
      makeMetric({ expression: { kind: "mechanic", endpoint: "skillUses:9999:99992:1-1" } }),
      { deckContext },
    )
    expect(badSkill.issues.some((i) => i.code === "unresolved-mechanic-id")).toBe(true)

    const validChar = deck0.characters[0]!
    const validSkill = data.characters.get(validChar)!.skills[0]!.id
    const goodSkill = validatePlanMetric(
      makeMetric({ expression: { kind: "mechanic", endpoint: `skillUses:${validChar}:${validSkill}:1-1` } }),
      { deckContext },
    )
    expect(goodSkill.issues).toEqual([])
  })

  it("validatePlanMetricSet 拒收重复指标 id 并对畸形输入永不抛异常", () => {
    const dup = validatePlanMetricSet({
      schema: PLAN_METRIC_SET_SCHEMA,
      metrics: [makeMetric({ id: "same_id" }), makeMetric({ id: "same_id" })],
    })
    expect(dup.issues.some((i) => i.code === "duplicate-metric-id")).toBe(true)
    expect(validatePlanMetric(null).issues.length).toBeGreaterThan(0)
    expect(validatePlanMetricSet(42).issues.length).toBeGreaterThan(0)
  })

  it("metricOutcomeOf 按 1 / 0.5 / 0 映射", () => {
    expect(metricOutcomeOf(0, 0)).toBe(1)
    expect(metricOutcomeOf(1, 0)).toBe(0)
    expect(metricOutcomeOf(null, 0)).toBe(0.5)
    expect(metricOutcomeOf(null, 1)).toBe(0.5)
  })
})

describe("metric-plan: 真实引擎对局下的只读求值与隔离边界", () => {
  it("端到端求值：无/有 sidecar、全知隔离、提前结束、legacy-when、weighted-sum、V2 intent-is、deltaSlices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "metric-e2e-"))
    try {
      const plan = makeV2TestPlan()
      const file = join(dir, "plan.v2.json")
      writeFileSync(file, JSON.stringify(plan, null, 2), "utf-8")
      const outDir = join(dir, "out")
      await runPlanBatch({
        plan: await loadPlanWithValidation(file),
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 9701,
        outDir,
        captureBoundarySnapshots: true,
      }, data)

      const logRaw = JSON.parse(await readFile(join(outDir, "game-0001", "game_state_log.json"), "utf-8"))
      const entries = deserializeGameStateLog(data, logRaw)
      const boundaryParsed = validateBoundarySnapshotsFile(
        JSON.parse(await readFile(join(outDir, "game-0001", "plan_boundary_snapshots.json"), "utf-8")),
      )
      expect(boundaryParsed.ok).toBe(true)
      if (!boundaryParsed.ok) return
      const boundary = boundaryParsed.file

      // 构造同局 openingOutcomeRow
      const snapshots = entries.map((e) => outcomeSnapshotOf(e.state))
      const mutations: OpeningOutcomeMutation[][] = entries.map(() => [])
      const mechanicsRow: OpeningOutcomeRow = openingOutcomeOf({
        side: 0,
        snapshots,
        mutations,
        firstActiveDefId: deck0.characters[0]!,
        mulliganTossedDefIds: [],
        rerollKeepElements: ["pyro", "omni"],
        playedCardDefIdsR1: [],
        actionsR1: 1,
        winner: null,
        rounds: snapshots[snapshots.length - 1]?.roundNumber ?? 1,
      })

      // 1) 精确切片未到达（第 99 回合）⇒ slice-not-reached
      const missingSlice = evaluatePlanMetric({
        metric: makeMetric({ checkpoint: { round: 99, at: "round-end" } }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })
      expect(missingSlice).toMatchObject({ status: "unavailable", reason: "slice-not-reached", value: null })

      // 2) 无 sidecar 时运行期字段返回 field-unavailable（field 与 legacy-when 均不得落 false/0/"none"），
      //    同时 if 未选中分支的运行期缺失不得传播
      for (const expr of [
        { kind: "field", field: "self.diceSpentThisTurn" },
        { kind: "field", field: "actionsTakenThisTurn" },
        { kind: "field", field: "self.firstMoverThisRound" },
        { kind: "indicator", condition: { kind: "field", field: "self.firstMoverThisRound" } },
        { kind: "field", field: "phase" },
        { kind: "indicator", condition: { kind: "legacy-when", when: [{ field: "plan.flag.r1Setup", op: "==", value: true }] } },
        { kind: "intent", path: "actionsSinceEntry" },
      ] as PlanExprNode[]) {
        const res = evaluatePlanMetric({
          metric: makeMetric({ expression: expr }),
          side: 0,
          entries,
          gameData: data,
        })
        expect(res.status).toBe("unavailable")
      }
      const lazyGuard = evaluatePlanMetric({
        metric: makeMetric({
          expression: {
            kind: "if",
            condition: { kind: "compare", op: ">=", left: { kind: "field", field: "round" }, right: { kind: "literal", value: 1 } },
            then: { kind: "field", field: "self.active.hp" },
            else: { kind: "indicator", condition: { kind: "field", field: "self.firstMoverThisRound" } },
          },
        }),
        side: 0,
        entries,
        gameData: data,
      })
      expect(lazyGuard.status).toBe("measured")

      // 3) 注入 sidecar：运行期字段 + indicator(legacy-when) + V2 intent-is + weighted-sum + mechanic 全可读
      const setupFlag = evaluatePlanMetric({
        metric: makeMetric({
          id: "r1_setup_flag",
          expression: {
            kind: "indicator",
            condition: {
              kind: "legacy-when",
              when: [{ field: "plan.flag.r1Setup", op: "==", value: true }],
            },
          },
        }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })
      expect(setupFlag).toMatchObject({ status: "measured", value: 1, perspective: "player", transferable: true })
      expect(playerPerspectiveResultOf(setupFlag)).toEqual(setupFlag)

      const v2Before = boundary.snapshots.map((s) => s.layers.map((l) => l.intent?.slot))
      const v2Weighted = evaluatePlanMetric({
        metric: makeMetric({
          id: "r1_composite_score",
          expression: {
            kind: "weighted-sum",
            terms: [
              { weight: 2, value: { kind: "indicator", condition: { kind: "intent-is", intentId: "setup" } } },
              { weight: 1, value: { kind: "field", field: "self.active.hp" } },
              { weight: 0.5, value: { kind: "mechanic", endpoint: "dealtR1" } },
            ],
          },
        }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
        mechanicsRow,
      })
      expect(v2Weighted.status).toBe("measured")
      expect(v2Weighted.weightedSums).toHaveLength(1)
      expect(v2Weighted.weightedSums?.[0]?.terms).toHaveLength(3)
      // 求值后 boundary 里的 slot 完全不变
      expect(boundary.snapshots.map((s) => s.layers.map((l) => l.intent?.slot))).toEqual(v2Before)

      // 4) deltaSlices：round=1 action-start → round=1 end 的 r1Setup 置位变化、骰数消耗差及缺切片传播
      const deltaFlag = evaluatePlanMetric({
        metric: makeMetric({
          id: "r1_flag_delta",
          checkpoint: undefined,
          deltaSlices: [{ round: 1, at: "round-action-start" }, { round: 1, at: "round-end" }],
          expression: {
            kind: "indicator",
            condition: { kind: "legacy-when", when: [{ field: "plan.flag.r1Setup", op: "==", value: true }] },
          },
        }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })
      expect(deltaFlag).toMatchObject({ status: "measured", value: 1 })
      expect(Array.isArray(deltaFlag.sliceLogIndex)).toBe(true)

      const startDice = evaluatePlanMetric({
        metric: makeMetric({
          id: "r1_start_dice",
          checkpoint: { round: 1, at: "round-action-start" },
          expression: { kind: "field", field: "dice.total" },
        }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })
      const endDice = evaluatePlanMetric({
        metric: makeMetric({
          id: "r1_end_dice",
          checkpoint: { round: 1, at: "round-end" },
          expression: { kind: "field", field: "dice.total" },
        }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })
      const deltaDice = evaluatePlanMetric({
        metric: makeMetric({
          id: "r1_dice_delta",
          checkpoint: undefined,
          deltaSlices: [{ round: 1, at: "round-action-start" }, { round: 1, at: "round-end" }],
          expression: { kind: "field", field: "dice.total" },
        }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })
      expect(startDice.status).toBe("measured")
      expect(endDice.status).toBe("measured")
      expect(deltaDice.status).toBe("measured")
      expect(deltaDice.value).toBe((endDice.value ?? 0) - (startDice.value ?? 0))
      expect((deltaDice.value ?? 0) < 0).toBe(true)

      const deltaMissing = evaluatePlanMetric({
        metric: makeMetric({
          id: "r1_to_r99_hp",
          checkpoint: undefined,
          deltaSlices: [{ round: 1, at: "round-end" }, { round: 99, at: "round-end" }],
          expression: { kind: "field", field: "self.active.hp" },
        }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })
      expect(deltaMissing).toMatchObject({ status: "unavailable", reason: "slice-not-reached", value: null })

      // 5) 全知视角：perspective="omniscient", transferable=false，playerPerspectiveResultOf 必须拒绝
      const omni = evaluatePlanMetric({
        metric: makeMetric({
          id: "r1_omni_hand",
          view: "omniscient",
          expression: { kind: "field", field: "opponent.hand.count" },
        }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })
      expect(omni).toMatchObject({ status: "measured", perspective: "omniscient", transferable: false })
      expect(playerPerspectiveResultOf(omni)).toBeUndefined()

      // 6) 篡改 sidecar 签名 ⇒ boundary-signature-mismatch；错误层 ⇒ layer-not-found
      const tamperedBoundary = {
        ...boundary,
        snapshots: boundary.snapshots.map((s) => ({ ...s, stateSignature: "{\"bad\":1}" })),
      }
      expect(evaluatePlanMetric({
        metric: makeMetric(),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: tamperedBoundary,
      })).toMatchObject({ status: "unavailable", reason: "boundary-signature-mismatch", value: null })

      expect(evaluatePlanMetric({
        metric: makeMetric({ layer: "general" }),
        side: 0,
        entries,
        gameData: data,
        boundarySnapshots: boundary,
      })).toMatchObject({ status: "unavailable", reason: "layer-not-found", value: null })

      // extractGameLogSlice 不得返回错 phase
      const wrongSlice = extractGameLogSlice(entries, { round: 1, at: "round-end" })
      expect(wrongSlice?.state.phase).toBe("end")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)
})
