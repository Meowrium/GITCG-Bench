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
 * 回合边界快照 sidecar（`boundary-snapshots.ts` + `PlanPlayerIO` + `runPlanBatch`）测试。
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  exposeState,
  type DeckConfig,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  loadPlanWithValidation,
  runPlanBatch,
  validateBatchRuntimeConfig,
} from "./batch-runner.js"
import { computePlanId } from "./validate.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"
import { planStateSignature, type PbViewState } from "./fields.js"
import type { ResolvedPortfolio } from "./portfolio.js"
import {
  PLAN_BOUNDARY_SNAPSHOTS_SCHEMA,
  findBoundarySnapshot,
  reconstructFieldContextFromBoundary,
  serializeBoundaryRuntimeState,
  validateBoundarySnapshotsFile,
  type PlanBoundarySnapshotsFile,
} from "./boundary-snapshots.js"
import { extractGameLogSlice } from "./metric-plan.js"
import { derivePublicEvents, observationOf } from "./evolution/v3-evolution-loader.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

function makeV1Plan(overrides: Partial<GamePlanV1> = {}): GamePlanV1 {
  const base: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "boundary-v1-tmp",
    parentPlanId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["test"] },
    opening: {
      chooseActive: [{ characterDefId: deck0.characters[0], reason: "首发一号位" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "保留火骰与万能" }],
    },
    phases: [],
    rules: [
      {
        priority: 10,
        when: [],
        then: { action_case: "useSkill", skill_type: "elemental_skill" },
        setsTurn: ["usedSkillR1"],
        reason: "放战技并记回合旗标",
      },
      {
        priority: 90,
        when: [{ field: "dice.total", op: "<=", value: 2 }],
        then: { action_case: "declareEnd" },
        setsTurn: ["endWindowFlag"],
        reason: "骰尽结束回合",
      },
    ],
    fallback: { policy: "conservative" },
    ...overrides,
  }
  return { ...base, planId: computePlanId(base) }
}

function makeV2Plan(overrides: Partial<GamePlanV2> = {}): GamePlanV2 {
  const v1 = makeV1Plan()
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
          sets: ["intentGameFlag"],
          reason: "setup 铺垫并置对局旗标",
        },
      ],
    },
  ]
  const plan: GamePlanV2 = { ...v1, version: "GamePlanV2", intents, ...overrides }
  return { ...plan, planId: computePlanId(plan) }
}

function makeV1SinglePlan(): GamePlanV1 {
  const base: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "boundary-single-v1-tmp",
    parentPlanId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK1, opponent: { kind: "known_deck", deckCode: DECK1 } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["test"] },
    opening: {
      chooseActive: [{ characterDefId: deck1.characters[0], reason: "一号位" }],
      mulligan: [],
      reroll: [{ keepElements: ["cryo", "omni"], reason: "冰骰" }],
    },
    phases: [],
    rules: [
      { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "fallback" },
    ],
    fallback: { policy: "conservative" },
  }
  return { ...base, planId: computePlanId(base) }
}

describe("boundary-snapshots: 单元测试与 fail-closed 校验", () => {
  it("serializeBoundaryRuntimeState 与 validateBoundarySnapshotsFile 确定序及畸形拒收", () => {
    const rt = serializeBoundaryRuntimeState({
      roundFirstMover: 0,
      actionsTakenThisTurn: 3,
      gameFlags: new Set(["b", "a"]),
      turnFlags: new Set(["t2", "t1"]),
      lastActionCase: "useSkill",
      skillUsedThisTurn: new Set(["elemental_skill", "normal_attack"]),
      cardPlayedThisTurn: new Set([332004, 311303]),
      diceSpentThisTurn: 5,
      cardPlayedThisGame: new Map([[332004, 2], [311303, 1]]),
      tuningsThisGame: 1,
      oppCardPlayedThisGame: new Map([[322008, 1]]),
      opponentEstimate: undefined,
    })
    expect(rt.gameFlags).toEqual(["a", "b"])
    expect(rt.turnFlags).toEqual(["t1", "t2"])
    expect(rt.cardPlayedThisTurn).toEqual([311303, 332004])
    expect(Object.keys(rt.cardPlayedThisGame)).toEqual(["311303", "332004"])

    const bad = validateBoundarySnapshotsFile({ schema: "wrong/1" })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.issues.length).toBeGreaterThan(0)
  })

  it("reconstructFieldContextFromBoundary：签名不匹配 / 缺失层 fail closed", async () => {
    const data = getData(CURRENT_VERSION)
    const dir = mkdtempSync(join(tmpdir(), "boundary-recon-"))
    try {
      const plan = makeV2Plan()
      const file = join(dir, "plan.v2.json")
      writeFileSync(file, JSON.stringify(plan, null, 2), "utf-8")
      const outDir = join(dir, "out")
      await runPlanBatch({
        plan: await loadPlanWithValidation(file),
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 9401,
        outDir,
        captureBoundarySnapshots: true,
      }, data)

      const boundaryRaw = JSON.parse(await readFile(join(outDir, "game-0001", "plan_boundary_snapshots.json"), "utf-8"))
      const validated = validateBoundarySnapshotsFile(boundaryRaw)
      expect(validated.ok).toBe(true)
      if (!validated.ok) return

      const logRaw = JSON.parse(await readFile(join(outDir, "game-0001", "game_state_log.json"), "utf-8"))
      const entries = deserializeGameStateLog(data, logRaw)
      const r1End = extractGameLogSlice(entries, { round: 1, at: "round-end" })
      expect(r1End).not.toBeNull()
      if (r1End === null) return

      const boundaryR1End = findBoundarySnapshot(validated.file, { round: 1, at: "round-end" })
      expect(boundaryR1End).toBeDefined()
      if (boundaryR1End === undefined) return

      const playerView = exposeState(0, r1End.state) as unknown as PbViewState
      // 篡改签名 ⇒ boundary-signature-mismatch
      const tampered = { ...boundaryR1End, stateSignature: "{\"tampered\":true}" }
      expect(reconstructFieldContextFromBoundary({
        state: playerView,
        side: 0,
        gameData: data,
        entry: tampered,
        layer: "",
      })).toEqual({ ok: false, reason: "boundary-signature-mismatch" })

      // 请求不存在的层 ⇒ layer-not-found
      expect(reconstructFieldContextFromBoundary({
        state: playerView,
        side: 0,
        gameData: data,
        entry: boundaryR1End,
        layer: "single:missing",
      })).toEqual({ ok: false, reason: "layer-not-found" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)
})

describe("boundary-snapshots: plan:batch 与真实引擎端到端捕获", () => {
  it("validateBatchRuntimeConfig 校验 captureBoundarySnapshots 为布尔", () => {
    const res = validateBatchRuntimeConfig({
      planFile: "a.json",
      opponent: { type: "baseline" },
      games: 2,
      seedBase: 100,
      outDir: "out",
      captureBoundarySnapshots: "yes",
    } as Record<string, unknown>)
    expect(res.errors.some((e) => e.includes("captureBoundarySnapshots"))).toBe(true)
  })

  it("缺省关零写入、开启零行为漂移，且精确捕获 round-action-start / round-end 与回合清零前状态", async () => {
    const data = getData(CURRENT_VERSION)
    const dir = mkdtempSync(join(tmpdir(), "boundary-batch-"))
    try {
      const plan = makeV2Plan()
      const file = join(dir, "plan.v2.json")
      writeFileSync(file, JSON.stringify(plan, null, 2), "utf-8")
      const loaded = await loadPlanWithValidation(file)

      const offDir = join(dir, "off")
      const onDir = join(dir, "on")

      const offSummary = await runPlanBatch({
        plan: loaded,
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 2,
        seedBase: 9501,
        alternateFirstPlayer: true,
        outDir: offDir,
      }, data)
      const onSummary = await runPlanBatch({
        plan: loaded,
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 2,
        seedBase: 9501,
        alternateFirstPlayer: true,
        outDir: onDir,
        captureBoundarySnapshots: true,
      }, data)

      // 1) 关闭时不落边界文件
      expect(existsSync(join(offDir, "game-0001", "plan_boundary_snapshots.json"))).toBe(false)
      expect(existsSync(join(offDir, "game-0002", "plan_boundary_snapshots.json"))).toBe(false)

      // 2) 开启后零行为漂移：胜负/回合/规则命中/trace 决策完全一致
      expect(onSummary.wins).toBe(offSummary.wins)
      expect(onSummary.losses).toBe(offSummary.losses)
      expect(onSummary.draws).toBe(offSummary.draws)
      expect(onSummary.avgRounds).toBe(offSummary.avgRounds)
      expect(onSummary.perRuleHits).toEqual(offSummary.perRuleHits)

      for (const gDir of ["game-0001", "game-0002"] as const) {
        const offTrace = await readFile(join(offDir, gDir, "plan_trace.json"), "utf-8")
        const onTrace = await readFile(join(onDir, gDir, "plan_trace.json"), "utf-8")
        expect(onTrace).toBe(offTrace)

        const boundaryPath = join(onDir, gDir, "plan_boundary_snapshots.json")
        expect(existsSync(boundaryPath)).toBe(true)
        const boundaryRaw = JSON.parse(await readFile(boundaryPath, "utf-8"))
        const validated = validateBoundarySnapshotsFile(boundaryRaw)
        expect(validated.ok).toBe(true)
        if (!validated.ok) return
        expect(validated.file.schema).toBe(PLAN_BOUNDARY_SNAPSHOTS_SCHEMA)

        const side = validated.file.side
        const logRaw = JSON.parse(await readFile(join(onDir, gDir, "game_state_log.json"), "utf-8"))
        const entries = deserializeGameStateLog(data, logRaw)

        // R1 action-start 与 R1 end 均精确对齐 game_state_log.json 的同一暂停点
        const r1StartLog = extractGameLogSlice(entries, { round: 1, at: "round-action-start" })
        const r1EndLog = extractGameLogSlice(entries, { round: 1, at: "round-end" })
        expect(r1StartLog).not.toBeNull()
        expect(r1EndLog).not.toBeNull()
        const bStart = findBoundarySnapshot(validated.file, { round: 1, at: "round-action-start" })
        const bEnd = findBoundarySnapshot(validated.file, { round: 1, at: "round-end" })
        expect(bStart).toBeDefined()
        expect(bEnd).toBeDefined()
        if (r1StartLog && bStart) {
          expect(bStart.stateSignature).toBe(planStateSignature(exposeState(side, r1StartLog.state) as unknown as PbViewState))
          expect(bStart.runtime.actionsTakenThisTurn).toBe(0)
        }
        if (r1EndLog && bEnd) {
          expect(bEnd.stateSignature).toBe(planStateSignature(exposeState(side, r1EndLog.state) as unknown as PbViewState))
          // round-end 在回合切换清零之前记录：至少保留回合内旗标/动作计数（若有）、对局旗标与 roundFirstMover
          expect(bEnd.runtime.roundFirstMover).toBe(0)
          expect(bEnd.runtime.gameFlags).toContain("intentGameFlag")
          if (bEnd.runtime.lastActionCase === "declareEnd" && bEnd.runtime.actionsTakenThisTurn > 0) {
            expect(bEnd.runtime.turnFlags).toContain("endWindowFlag")
          }
          expect(bEnd.layers[0]?.intent).toBeDefined()
          expect(bEnd.layers[0]?.intent?.activeIntent?.id).toBe("setup")
        }
        const bR2Start = findBoundarySnapshot(validated.file, { round: 2, at: "round-action-start" })
        if (bR2Start) {
          expect(bR2Start.runtime.actionsTakenThisTurn).toBe(0)
          expect(bR2Start.runtime.turnFlags).toEqual([])
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)

  it("混合 V2(general) + V1(single) portfolio 与双 Plan 对战均可独立按层记录边界快照", async () => {
    const data = getData(CURRENT_VERSION)
    const dir = mkdtempSync(join(tmpdir(), "boundary-portfolio-"))
    try {
      const general = makeV2Plan({
        context: { deckCode: DECK0, opponent: { kind: "unknown_deck" } },
      })
      const generalWithId = { ...general, planId: computePlanId(general) }
      const singleV1 = makeV1SinglePlan()
      const oppPlan = makeV1SinglePlan()
      const portfolio: ResolvedPortfolio = {
        manifest: {
          version: "PlanPortfolioV1",
          generalPlan: "general.json",
          singles: [{ label: "oppA", opponentDeckCode: DECK1, planRef: "single.json" }],
        },
        general: generalWithId as unknown as GamePlanV1,
        generalId: generalWithId.planId,
        singles: [
          {
            label: "oppA",
            opponentDeckCode: DECK1,
            planRef: "single.json",
            plan: singleV1,
            planId: singleV1.planId,
          },
        ],
        portfolioId: "mixed-port-01",
      }
      const outDir = join(dir, "out")
      await runPlanBatch({
        plan: generalWithId,
        portfolio,
        opponent: { type: "plan", plan: oppPlan },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 9601,
        outDir,
        captureBoundarySnapshots: true,
      }, data)

      const side0Path = join(outDir, "game-0001", "plan_boundary_snapshots.json")
      const side1Path = join(outDir, "game-0001", "plan_boundary_snapshots.side1.json")
      expect(existsSync(side0Path)).toBe(true)
      expect(existsSync(side1Path)).toBe(true)

      const side0 = validateBoundarySnapshotsFile(JSON.parse(await readFile(side0Path, "utf-8")))
      const side1 = validateBoundarySnapshotsFile(JSON.parse(await readFile(side1Path, "utf-8")))
      expect(side0.ok).toBe(true)
      expect(side1.ok).toBe(true)
      if (!side0.ok || !side1.ok) return

      const r1End = findBoundarySnapshot(side0.file, { round: 1, at: "round-end" })
      expect(r1End).toBeDefined()
      if (r1End === undefined) return
      const singleLayer = r1End.layers.find((l) => l.layer === "single:oppA")
      const generalLayer = r1End.layers.find((l) => l.layer === "general")
      expect(singleLayer?.planVersion).toBe("GamePlanV1")
      expect(singleLayer?.intent).toBeUndefined()
      expect(generalLayer?.planVersion).toBe("GamePlanV2")
      // 混合 portfolio 中 V1 single 不妨碍 V2 general 保存瞬时意图快照
      expect(generalLayer?.intent).toBeDefined()
      expect(generalLayer?.intent?.layer).toBe("general")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)
})

describe("V3 opt-in：己方手牌观察轨迹（真实引擎正负例）", () => {
  const KEY_IN_DECK = 0
  void KEY_IN_DECK

  /** 跑一局 V3 臂（evolutionV3 ⇒ 隐含边界 sidecar + 手牌轨迹） */
  async function runV3Game(input: {
    dir: string
    evolutionV3: boolean
    seedBase: number
  }) {
    const data = getData(CURRENT_VERSION)
    const plan = makeV2Plan()
    const file = join(input.dir, `plan-${String(input.evolutionV3)}.json`)
    writeFileSync(file, JSON.stringify(plan, null, 2), "utf-8")
    const loaded = await loadPlanWithValidation(file)
    const outDir = join(input.dir, input.evolutionV3 ? "v3" : "plain")
    const summary = await runPlanBatch({
      plan: loaded,
      opponent: { type: "baseline" },
      opponentDeckCode: DECK1,
      games: 1,
      seedBase: input.seedBase,
      outDir,
      ...(input.evolutionV3 ? { evolutionV3: true } : {}),
    }, data)
    return { data, outDir, summary }
  }

  it("off 路径：不落 sidecar、不落手牌轨迹（产物与既有逐字节一致）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v3-hand-off-"))
    try {
      const { outDir } = await runV3Game({ dir, evolutionV3: false, seedBase: 9701 })
      expect(existsSync(join(outDir, "game-0001", "plan_boundary_snapshots.json"))).toBe(false)
      // trace 里也不该有层标记（evolutionV3 关）
      const trace = JSON.parse(await readFile(join(outDir, "game-0001", "plan_trace.json"), "utf-8")) as {
        entries: Array<{ intent?: { layer?: string }; script?: { layer?: string } }>
      }
      for (const entry of trace.entries) {
        expect(entry.intent?.layer).toBeUndefined()
        expect(entry.script?.layer).toBeUndefined()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)

  it("on 路径：落 sidecar 且手牌轨迹与引擎手牌一致（只含己方 defId、无 0）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v3-hand-on-"))
    try {
      const { outDir } = await runV3Game({ dir, evolutionV3: true, seedBase: 9702 })
      const path = join(outDir, "game-0001", "plan_boundary_snapshots.json")
      expect(existsSync(path)).toBe(true)
      const validated = validateBoundarySnapshotsFile(JSON.parse(await readFile(path, "utf-8")))
      expect(validated.ok).toBe(true)
      if (!validated.ok) return

      const r1End = findBoundarySnapshot(validated.file, { round: 1, at: "round-end" })
      expect(r1End).toBeDefined()
      const obs = r1End?.runtime.ownHandObservation
      expect(obs).toBeDefined()
      if (obs === undefined) return

      // 1) 视角合法性：只含**己方牌表**里的卡牌 defId（对手隐藏手牌在己方视角没有 defId）
      const ownCards = new Set(deck0.cards)
      for (const defId of obs.seenDefIds) {
        expect(defId, `seen defId ${defId} 必须来自己方牌表`).toBeGreaterThan(0)
        expect(ownCards.has(defId), `seen defId ${defId} 必须在己方牌表内`).toBe(true)
      }
      // 2) 起手手牌非空且都来自己方牌表
      expect(obs.opening.length).toBeGreaterThan(0)
      for (const defId of obs.opening) expect(ownCards.has(defId)).toBe(true)
      // 3) seen = 各流入通道的并集（结构不变量，由校验器保证，这里再钉一次）
      const inflow = new Set([...obs.opening, ...obs.mulliganDrawn, ...obs.drawn, ...obs.created])
      expect(new Set(obs.seenDefIds)).toEqual(inflow)
      // 4) 起手手牌**本体**必须被读成 opening（不是 opening=[] + drawn=起手）
      //    引擎先送空手牌 state、再逐张把起手牌 pile→hand 送来；窗口内流入记 opening
      expect(obs.opening.every((defId) => ownCards.has(defId))).toBe(true)
      // 5) 真实引擎从回合 0 起就在观察 ⇒ 观测完整
      expect(obs.complete).toBe(true)
      expect(obs.missingReasons).toEqual([])
      expect(obs.eventCount).toBe(
        obs.mulliganDrawn.length + obs.mulliganReturned.length + obs.drawn.length + obs.created.length,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)

  it("on 路径：trace 的 intent/script 带层标记（V3 可做逐层 join 的前提）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v3-hand-layers-"))
    try {
      const { outDir } = await runV3Game({ dir, evolutionV3: true, seedBase: 9703 })
      const trace = JSON.parse(await readFile(join(outDir, "game-0001", "plan_trace.json"), "utf-8")) as {
        entries: Array<{ intent?: { layer?: string }; script?: { layer?: string } }>
      }
      const withIntent = trace.entries.filter((entry) => entry.intent !== undefined)
      expect(withIntent.length).toBeGreaterThan(0)
      for (const entry of withIntent) expect(entry.intent?.layer).toBeDefined()
      for (const entry of trace.entries.filter((e) => e.script !== undefined)) {
        expect(entry.script?.layer).toBeDefined()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120000)

  it("三态（真引擎）：真实观测完整 ⇒ 牌表外的关键牌判 false；未开观测 ⇒ 同一条判 unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v3-hand-tri-"))
    try {
      // 一个**不可能**出现在牌表里的 defId：观测完整时它必然 false
      const ABSENT_DEF_ID = 399999
      const data = getData(CURRENT_VERSION)

      /** 读一局的 R1 真实观察（走导出的纯函数 observationOf，不造 E 池夹具） */
      async function readObservationOf(outDir: string) {
        const path = join(outDir, "game-0001", "plan_boundary_snapshots.json")
        if (!existsSync(path)) return null
        const validated = validateBoundarySnapshotsFile(JSON.parse(await readFile(path, "utf-8")))
        if (!validated.ok) return null
        return observationOf(validated.file, validated.file.side)
      }

      // (A) V3 opt-in ⇒ 有完整手牌观测 ⇒ 未在轨迹里 ⇒ false（false 的唯一入口）
      const onDir = mkdtempSync(join(dir, "on-"))
      await runV3Game({ dir: onDir, evolutionV3: true, seedBase: 9704 })
      const onObservation = await readObservationOf(join(onDir, "v3"))
      expect(onObservation).not.toBeNull()
      if (onObservation === null) return
      expect(onObservation.observationComplete).toBe(true)
      expect(onObservation.ownHandObservedDefIds).not.toContain(ABSENT_DEF_ID)

      const onEvents = derivePublicEvents({
        keyCards: [ABSENT_DEF_ID],
        observations: new Map([["/runs/on game-0001", onObservation]]),
        join: [],
        warnings: [],
      })
      const onSeen = onEvents.find((event) => event.kind === "own-key-card-seen-r1")
      expect(onSeen?.observationComplete).toBe(true)
      expect(onSeen?.status).toBe("false")
      // played 与 seen 不互相顶替：从未打出 ⇒ 没有 played 标签
      expect(onEvents.some((event) => event.kind === "own-key-card-played-r1")).toBe(false)

      // (B) 正例：起手里真实出现过的牌 ⇒ seen=true（同一份真引擎观测）
      const observedDefId = onObservation.ownHandObservedDefIds[0]!
      const seenEvents = derivePublicEvents({
        keyCards: [observedDefId],
        observations: new Map([["/runs/on game-0001", onObservation]]),
        join: [],
        warnings: [],
      })
      expect(seenEvents.find((event) => event.kind === "own-key-card-seen-r1")?.status).toBe("true")

      // (C) 只开 captureBoundarySnapshots（未开手牌轨迹）⇒ 同一条只能 unknown
      const offDir = mkdtempSync(join(dir, "off-"))
      const plan = makeV2Plan()
      const planFile = join(offDir, "plan.json")
      writeFileSync(planFile, JSON.stringify(plan, null, 2), "utf-8")
      const loaded = await loadPlanWithValidation(planFile)
      await runPlanBatch({
        plan: loaded,
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 9704,
        outDir: join(offDir, "plain"),
        captureBoundarySnapshots: true,
      }, data)
      const offObservation = await readObservationOf(join(offDir, "plain"))
      expect(offObservation).not.toBeNull()
      if (offObservation === null) return
      expect(offObservation.observationComplete).toBe(false)
      expect(offObservation.ownHandObservedDefIds).toEqual([])

      const offEvents = derivePublicEvents({
        keyCards: [ABSENT_DEF_ID],
        observations: new Map([["/runs/off game-0001", offObservation]]),
        join: [],
        warnings: [],
      })
      const offSeen = offEvents.find((event) => event.kind === "own-key-card-seen-r1")
      expect(offSeen?.status).toBe("unknown")
      expect(offSeen?.observationComplete).toBe(false)
      expect(offSeen?.reason).toContain("观测不完整")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180000)
})
