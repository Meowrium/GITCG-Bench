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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * state-loader 验收测试。
 *
 * 三层：
 * 1. **纯规则**：`decisionSource` 的互斥判定（含 B8 的 `runtimeGate` 与 chance 声明未知）、
 *    排除原因可多条、主结果接受条件；
 * 2. **纯机检**：谱系保守闭合（自指 / 环 / 缺父 / 首代无证据）、划分泄漏、谱系数量门槛、
 *    `search-behavior-seeds/1` 的解析与不相交、初始状态泄漏、搜索种子派生；
 * 3. **端到端（真实引擎 + 真实产物）**：把一局真实对局的暂停点序列化成
 *    `game_state_log.json`，写一份 `plan_trace.json`，验证 loader 只恢复合格 action 点、
 *    决策来源互斥、被测动作映射到唯一 `actionKey`、`legalActionHash` 非空、以及
 *    版本不一致 / 签名重复 / 签名缺失三类排除。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  CURRENT_VERSION,
  Game,
  exposeState,
  serializeGameStateLog,
  type DeckConfig,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../../sandbox/seeded-game.js"
import { engineExactStep, legalActions } from "../../../mcts/engine-step.js"
import { planStateSignature } from "../../../runtime/plan-oneshot/fields.js"
import { sigHashOf } from "../../../runtime/plan-oneshot/trace.js"
import { ACTION_RPC_STATE_SCHEMA } from "../../../sandbox/runner.js"
import { capturedIdentityFromEngineAction } from "../action-identity/index.js"
import {
  chanceProvidedSelection,
  classifyDecisionSource,
  isPrimaryEligible,
  runtimeGateOf,
} from "./decision-source.js"
import { checkLineageSplitLeakage, evaluateSplitAdequacy, resolveLineageClosure } from "./lineage.js"
import type { ArchivedPlanRecord } from "./lineage.js"
import {
  checkInitialStateLeakage,
  checkSeedPoolDisjointness,
  parseSearchBehaviorSeedPool,
  searchSeedOf,
  splitOfRawSeed,
} from "./seeds.js"
import {
  ACTION_RPC_SIDECAR_FILE,
  buildSidecarStates,
  loadGameStates,
  loadStateCorpus,
  readActionRpcSidecar,
} from "./load.js"

// ─────────────────────────── 1. decisionSource 纯规则 ───────────────────────────

describe("decisionSource：互斥四值与 runtimeGate", () => {
  const base = {
    matchedRule: { scope: "global", priority: 0, reason: "r" },
    fallbackUsed: false,
    chosen: { actionCase: "useSkill" },
    chanceDeclaration: "not-declared",
  } as const

  it("命中规则且无接管 ⇒ rule-native，主结果可用", () => {
    const verdict = classifyDecisionSource({ ...base })
    expect(verdict.decisionSource).toBe("rule-native")
    expect(verdict.runtimeGate).toBe("none")
    expect(verdict.chanceApplied).toBe(false)
    expect(verdict.exclusionReasons).toEqual([])
    expect(isPrimaryEligible(verdict)).toBe(true)
  })

  it("兜底且无 chance 选择 ⇒ fallback（单独报告，不进主结果）", () => {
    const verdict = classifyDecisionSource({
      ...base,
      matchedRule: null,
      fallbackUsed: true,
      fallbackPolicy: "conservative",
    })
    expect(verdict.decisionSource).toBe("fallback")
    expect(verdict.fallbackPolicy).toBe("conservative")
    expect(verdict.exclusionReasons).toEqual([])
    expect(isPrimaryEligible(verdict)).toBe(false)
  })

  it("chance 提供最终选择 ⇒ chance-applied（与是否等于规则选择无关）", () => {
    const verdict = classifyDecisionSource({
      ...base,
      chanceDeclaration: "declared",
      chance: { fallbackReason: null, chosenCandidate: "c1" },
    })
    expect(verdict.decisionSource).toBe("chance-applied")
    expect(verdict.chanceApplied).toBe(true)
    expect(isPrimaryEligible(verdict)).toBe(false)
  })

  it("chance 未提供选择（回退原因非 null 或无选中候选）⇒ 不算 chance-applied", () => {
    for (const chance of [
      { fallbackReason: "no-branch-coverage", chosenCandidate: null },
      { fallbackReason: null, chosenCandidate: null },
    ]) {
      const verdict = classifyDecisionSource({ ...base, chanceDeclaration: "declared", chance })
      expect(verdict.decisionSource).toBe("rule-native")
      expect(verdict.chanceApplied).toBe(false)
    }
    expect(chanceProvidedSelection({ fallbackReason: null, chosenCandidate: "c" })).toBe(true)
    expect(chanceProvidedSelection(undefined)).toBe(false)
  })

  it("计划声明 chance 但读不到是否采用 ⇒ unknown + chance-declaration-unknown", () => {
    const verdict = classifyDecisionSource({ ...base, chanceDeclaration: "unknown" })
    expect(verdict.decisionSource).toBe("unknown")
    expect(verdict.exclusionReasons).toContain("chance-declaration-unknown")
  })

  it("B8：spend / search 接管 ⇒ runtimeGate 单独记，decisionSource 不新增第五值", () => {
    expect(runtimeGateOf({ spend: { gate: ["x"] }, search: { gate: ["y"] } })).toBe("spend")
    expect(runtimeGateOf({ search: { gate: ["y"] } })).toBe("search")
    expect(runtimeGateOf({})).toBe("none")
    const verdict = classifyDecisionSource({ ...base, spend: { gate: ["dominance"] } })
    expect(verdict.runtimeGate).toBe("spend")
    expect(verdict.decisionSource).toBe("rule-native")
    expect(verdict.exclusionReasons[0]).toBe("runtime-gate-applied")
    expect(isPrimaryEligible(verdict)).toBe(false)
  })

  it("chanceApplied 只在无接管时为真", () => {
    const verdict = classifyDecisionSource({
      ...base,
      chanceDeclaration: "declared",
      chance: { fallbackReason: null, chosenCandidate: "c1" },
      search: { gate: ["lethal_line"] },
    })
    expect(verdict.decisionSource).toBe("chance-applied")
    expect(verdict.runtimeGate).toBe("search")
    expect(verdict.chanceApplied).toBe(false)
  })

  it("缺字段 / 组合矛盾 / chosen 为空 ⇒ unknown，且排除原因可多条", () => {
    const missing = classifyDecisionSource({
      matchedRule: undefined,
      fallbackUsed: undefined,
      chosen: { actionCase: "useSkill" },
      chanceDeclaration: "unknown",
    })
    expect(missing.decisionSource).toBe("unknown")
    expect(missing.exclusionReasons).toEqual([
      "missing-decision-fields",
      "chance-declaration-unknown",
    ])

    const contradictory = classifyDecisionSource({
      ...base,
      matchedRule: { scope: "global", priority: 0, reason: "r" },
      fallbackUsed: true,
    })
    expect(contradictory.decisionSource).toBe("unknown")
    expect(contradictory.exclusionReasons).toContain("missing-decision-fields")

    const noChosen = classifyDecisionSource({ ...base, chosen: null })
    expect(noChosen.decisionSource).toBe("unknown")
    expect(noChosen.exclusionReasons).toContain("chosen-null")
  })
})

// ─────────────────────────── 2. 谱系 / 种子机检 ───────────────────────────

const plan = (over: Partial<ArchivedPlanRecord> & { planId: string }): ArchivedPlanRecord => ({
  parentPlanId: null,
  planContentHash: `hash-${over.planId}`,
  firstGenerationEvidence: true,
  ...over,
})

describe("谱系保守闭合（B9）", () => {
  it("闭合两代链：子计划继承根内容哈希作为 lineageId", () => {
    const closure = resolveLineageClosure([
      plan({ planId: "r0" }),
      plan({ planId: "r1", parentPlanId: "r0" }),
    ])
    expect(closure.lineageIdByPlanId.get("r0")).toBe("hash-r0")
    expect(closure.lineageIdByPlanId.get("r1")).toBe("hash-r0")
    expect(closure.acceptedRoots).toEqual(["r0"])
    expect(closure.diagnostics).toEqual([])
  })

  it("自指 / 缺父 / 缺首代证据 / 环 ⇒ 整份排除", () => {
    const selfRef = resolveLineageClosure([plan({ planId: "a", parentPlanId: "a" })])
    expect(selfRef.lineageIdByPlanId.size).toBe(0)
    expect(selfRef.diagnostics[0].code).toBe("lineage-excluded")

    const missingParent = resolveLineageClosure([plan({ planId: "b", parentPlanId: "ghost" })])
    expect(missingParent.lineageIdByPlanId.size).toBe(0)

    const noEvidence = resolveLineageClosure([plan({ planId: "c", firstGenerationEvidence: false })])
    expect(noEvidence.lineageIdByPlanId.size).toBe(0)
    expect(noEvidence.diagnostics[0].message).toMatch(/first-generation evidence/)

    const cycle = resolveLineageClosure([
      plan({ planId: "x", parentPlanId: "y" }),
      plan({ planId: "y", parentPlanId: "x" }),
    ])
    expect(cycle.lineageIdByPlanId.size).toBe(0)
    expect(cycle.diagnostics.some((d) => d.message.includes("cycle"))).toBe(true)
  })

  it("derivedFromPlanId 指向未归档的中间树 ⇒ 排除（不得静默归并到上一代）", () => {
    const closure = resolveLineageClosure([
      plan({ planId: "r0" }),
      plan({ planId: "r2", parentPlanId: "r0", derivedFromPlanId: "worktree-unarchived" }),
    ])
    expect(closure.lineageIdByPlanId.has("r2")).toBe(false)
  })

  it("划分泄漏：同一 lineageId 出现在两个 split 即冲突", () => {
    const ok = checkLineageSplitLeakage([
      { lineageId: "L1", split: "calibration" },
      { lineageId: "L1", split: "calibration" },
      { lineageId: "L2", split: "test" },
    ])
    expect(ok.ok).toBe(true)

    const leak = checkLineageSplitLeakage([
      { lineageId: "L1", split: "calibration" },
      { lineageId: "L1", split: "test" },
    ])
    expect(leak.ok).toBe(false)
    expect(leak.conflicts[0]).toEqual({ lineageId: "L1", splits: ["calibration", "test"] })
  })

  it("谱系数量门槛：calibration>=1、validation>=1、test>=3、总数>=5", () => {
    expect(evaluateSplitAdequacy({ calibration: ["a"], validation: ["b"], test: ["c", "d", "e"] }).adequate).toBe(true)
    const thin = evaluateSplitAdequacy({ calibration: ["a"], validation: ["b"], test: ["c"] })
    expect(thin.adequate).toBe(false)
    expect(thin.reasons).toContain("test has fewer than 3 provable lineages")
    expect(thin.reasons).toContain("fewer than 5 provable lineages in total")
  })
})

describe("search-behavior-seeds/1", () => {
  const rawPool = {
    schemaVersion: "search-behavior-seeds/1",
    deriveVersion: 1,
    frozenAt: "2026-11-18T00:00:00Z",
    entries: [
      { split: "pilot", rawSeeds: [1, 2] },
      { split: "calibration", rawSeeds: [11, 12] },
      { split: "validation", rawSeeds: [21, 22] },
      { split: "test", rawSeeds: [31, 32, 33] },
    ],
  }

  it("解析合法池；四角色闭集与 raw seed 归属可查", () => {
    const pool = parseSearchBehaviorSeedPool(rawPool)
    expect(pool.entries).toHaveLength(4)
    expect(splitOfRawSeed(pool, 11)).toBe("calibration")
    expect(splitOfRawSeed(pool, 33)).toBe("test")
    expect(splitOfRawSeed(pool, 999)).toBeNull()
    expect(checkSeedPoolDisjointness(pool).ok).toBe(true)
  })

  it("非法 schema / 角色 / 重复 seed / 重复 split 直接抛（batch-fatal）", () => {
    expect(() => parseSearchBehaviorSeedPool({ ...rawPool, schemaVersion: "seed-pools/1" })).toThrow(/schemaVersion/)
    expect(() => parseSearchBehaviorSeedPool({
      ...rawPool,
      entries: [{ split: "heldout", rawSeeds: [1] }],
    })).toThrow(/split must be one of/)
    expect(() => parseSearchBehaviorSeedPool({
      ...rawPool,
      entries: [{ split: "test", rawSeeds: [1, 1] }],
    })).toThrow(/duplicate raw seeds/)
    expect(() => parseSearchBehaviorSeedPool({
      ...rawPool,
      entries: [{ split: "test", rawSeeds: [1] }, { split: "test", rawSeeds: [2] }],
    })).toThrow(/more than once/)
  })

  it("跨 split 的 raw seed 重叠被报出来（同 split 内重复允许）", () => {
    const pool = parseSearchBehaviorSeedPool({
      ...rawPool,
      entries: [
        { split: "calibration", rawSeeds: [7] },
        { split: "test", rawSeeds: [7, 8] },
      ],
    })
    const audit = checkSeedPoolDisjointness(pool)
    expect(audit.ok).toBe(false)
    expect(audit.overlaps).toEqual([{ seed: 7, splits: ["calibration", "test"] }])
  })

  it("初始状态跨 split 重复 ⇒ seed-leakage 诊断", () => {
    const leak = checkInitialStateLeakage([
      { split: "calibration", normalizedInitialStateHash: "h1", gameId: "g1" },
      { split: "test", normalizedInitialStateHash: "h1", gameId: "g2" },
      { split: "test", normalizedInitialStateHash: "h2", gameId: "g3" },
    ])
    expect(leak.ok).toBe(false)
    expect(leak.leaks[0].splits).toEqual(["calibration", "test"])
    expect(leak.diagnostics[0].code).toBe("seed-leakage")
  })

  it("搜索种子按 (base, stateId, family) 独立派生且可复现，与对局 seed 无关", () => {
    const a = searchSeedOf({ baseSearchSeed: 5, stateId: "s1", referenceFamily: "greedy" })
    expect(searchSeedOf({ baseSearchSeed: 5, stateId: "s1", referenceFamily: "greedy" })).toBe(a)
    expect(searchSeedOf({ baseSearchSeed: 5, stateId: "s1", referenceFamily: "beam" })).not.toBe(a)
    expect(searchSeedOf({ baseSearchSeed: 5, stateId: "s2", referenceFamily: "greedy" })).not.toBe(a)
    expect(Number.isInteger(a)).toBe(true)
    expect(a).toBeGreaterThanOrEqual(0)
  })
})

// ─────────────────────────── 3. 端到端加载（真实引擎） ───────────────────────────

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function stubIo() {
  return {
    notify: () => {},
    rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
      const m = request.request?.$case
      const r = (c: string, v: Record<string, unknown>) => ({
        response: { $case: c as never, value: v as never },
      })
      if (m === "chooseActive") {
        const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return r("chooseActive", { activeCharacterId: c[0] ?? 0 })
      }
      if (m === "rerollDice") return r("rerollDice", { diceToReroll: [] })
      if (m === "switchHands") return r("switchHands", { removedHandIds: [] })
      if (m === "selectCard") {
        const c = (request.request?.value as { candidateDefinitionIds?: number[] })
          ?.candidateDefinitionIds ?? []
        return r("selectCard", { selectedDefinitionId: c[0] ?? 0 })
      }
      return r("action", { chosenActionIndex: 0, usedDice: [] })
    },
  } as never
}

/** 跑一局短对局，收下所有暂停点（`canResume: true`）。 */
async function collectPauseStates(seed: number): Promise<GameState[]> {
  const data = getData(CURRENT_VERSION)
  const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
  const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
  const initial = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  }).initialState
  const game = new Game(initial)
  const pauses: GameState[] = []
  game.players[0].io = stubIo()
  game.players[1].io = stubIo()
  game.onPause = async (state: GameState) => {
    pauses.push(state)
    if (pauses.filter((s) => s.phase === "action").length >= 3) game.terminate()
  }
  try {
    await game.start()
  } catch {
    // expected terminate
  }
  return pauses
}

interface EntryOverrides {
  stateSignature?: string
  matchedRule?: unknown
  fallbackUsed?: boolean
  chosen?: unknown
  chance?: unknown
  search?: unknown
  spend?: unknown
}

function traceEntry(seq: number, stateSignature: string, over: EntryOverrides = {}) {
  return {
    seq,
    round: 1,
    turn: 0,
    method: "action",
    stateLogIndex: null,
    phaseId: null,
    candidateCount: 3,
    matchedRule: { scope: "global", priority: 0, reason: "test" },
    fallbackUsed: false,
    chosen: { actionCase: "declareEnd" },
    stateSignature,
    ...over,
  }
}

describe("loadGameStates：真实产物的端到端恢复", () => {
  let dir: string
  let pauses: GameState[]
  let side: 0 | 1
  let signatures: string[]
  let chosenIdentity: unknown
  let lineage: ReturnType<typeof resolveLineageClosure>

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-loader-"))
    pauses = await collectPauseStates(20261118)
    side = pauses.find((s) => s.phase === "action")?.currentTurn as 0 | 1 ?? 0
    signatures = pauses.map((state) => planStateSignature(exposeState(side, state)))

    // 取第一个 action 暂停点上的第 0 个合法动作，作为"被测计划选择的动作"。
    const actionState = pauses.find((state) => state.phase === "action") as GameState
    const actions = await legalActions(actionState)
    const identity = capturedIdentityFromEngineAction(actions[0])
    expect(identity).not.toBeNull()
    chosenIdentity = identity

    lineage = resolveLineageClosure([plan({ planId: "p1", planContentHash: "hash-p1" })])
  }, 180000)

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  async function writeGame(
    name: string,
    opts: { traceGameVersion?: string; entries: unknown[] },
  ) {
    const gameDir = join(dir, name)
    await mkdir(gameDir, { recursive: true })
    const serialized = serializeGameStateLog(
      pauses.map((state) => ({ state, canResume: true })),
    ) as unknown as Record<string, unknown>
    await writeFile(join(gameDir, "game_state_log.json"), JSON.stringify({
      v: "0.20.5",
      gv: CURRENT_VERSION,
      ...serialized,
    }))
    await writeFile(join(gameDir, "plan_trace.json"), JSON.stringify({
      version: "PlanTraceV1",
      planId: "p1",
      parentPlanId: null,
      seed: 20261118,
      deckCodes: [DECK0, DECK1],
      side,
      opponentPolicy: "baseline",
      gameVersion: opts.traceGameVersion ?? CURRENT_VERSION,
      entries: opts.entries,
      summary: {
        result: "win",
        rounds: 1,
        decisionCounts: { total: opts.entries.length, ruleMatched: opts.entries.length, fallback: 0 },
        coverage: 1,
        coverageAllDecisions: 1,
        perMethod: {},
        perRuleHits: {},
        perRuleThenMiss: {},
        perRuleThenMissAvailability: {},
        perRuleThenMissPreviewFiltered: {},
        perRuleThenMissDisabled: {},
      },
    }))
    return gameDir
  }

  it("合格 action 点被精确恢复，且被测动作映射到唯一 actionKey", async () => {
    const actionIndex = pauses.findIndex((state) => state.phase === "action")
    const gameDir = await writeGame("game-ok", {
      entries: [traceEntry(0, signatures[actionIndex], {
        chosen: { actionCase: "useSkill", actionIdentity: chosenIdentity },
      })],
    })
    const result = await loadGameStates({
      gameDir,
      split: "calibration",
      lineage,
      seedPool: parseSearchBehaviorSeedPool({
        schemaVersion: "search-behavior-seeds/1",
        deriveVersion: 1,
        frozenAt: null,
        entries: [{ split: "calibration", rawSeeds: [20261118] }],
      }),
      chanceDeclaration: "not-declared",
    })
    // mkdtemp 创建的目录已存在；writeGame 里 mkdir 由 writeFile 隐含失败 → 这里显式建过
    expect(result.rows).toHaveLength(1)
    const row = result.rows[0]
    expect(row.exclusionReasons).toEqual([])
    expect(row.alignmentQuality).toBe("exact")
    expect(row.decisionSource).toBe("rule-native")
    expect(row.runtimeGate).toBe("none")
    expect(row.llmActionKey).toMatch(/^[0-9a-f]{64}$/)
    expect(row.legalActionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(row.lineageId).toBe("hash-p1")
    expect(row.split).toBe("calibration")
    expect(row.source.traceSignatures).toBe("full")
    expect(row.source.stateLogIndex).toBe(actionIndex)
    expect(row.selectedForPrimary).toBe(true)
    expect(row.strata.legalActionCount).toBeGreaterThan(1)
    expect(result.actionEntries).toBe(1)
  }, 180000)

  it("版本不一致 / 签名缺失 / 签名重复 全都带原因排除", async () => {
    const actionIndex = pauses.findIndex((state) => state.phase === "action")
    const sig = signatures[actionIndex]
    const gameDir = await writeGame("game-bad", {
      traceGameVersion: "v3.3.0",
      entries: [
        traceEntry(0, sig, { chosen: { actionCase: "declareEnd", actionIdentity: chosenIdentity } }),
        traceEntry(1, "signature-that-does-not-exist"),
        traceEntry(2, sig),
        traceEntry(3, sig),
      ],
    })
    const result = await loadGameStates({
      gameDir,
      split: "calibration",
      lineage,
      chanceDeclaration: "not-declared",
    })
    const reasons = result.rows.map((row) => row.exclusionReasons)
    // 版本不一致对**所有**条目生效（state log gv 与 trace gameVersion 不同）。
    for (const list of reasons) expect(list).toContain("version-mismatch")
    expect(reasons[1]).toContain("signature-unmatched")
    // 同一签名在 trace 里出现多次 ⇒ 无法唯一配对，绝不按序猜。
    expect(reasons[2]).toContain("ambiguous-signature")
    expect(reasons[3]).toContain("ambiguous-signature")
    expect(result.rows.every((row) => !row.selectedForPrimary)).toBe(true)
    expect(result.diagnostics.some((d) => d.code === "version-mismatch")).toBe(true)
  }, 180000)

  it("缺谱系证据 ⇒ 全部 lineage-unproven，且不进入主结果", async () => {
    const actionIndex = pauses.findIndex((state) => state.phase === "action")
    const gameDir = await writeGame("game-nolineage", {
      entries: [traceEntry(0, signatures[actionIndex], {
        chosen: { actionCase: "useSkill", actionIdentity: chosenIdentity },
      })],
    })
    const result = await loadGameStates({
      gameDir,
      split: "test",
      chanceDeclaration: "not-declared",
    })
    expect(result.rows[0].exclusionReasons).toContain("lineage-unproven")
    expect(result.rows[0].selectedForPrimary).toBe(false)
  }, 180000)

  it("语料级：重复 stateSignature 被整组排除", async () => {
    const actionIndex = pauses.findIndex((state) => state.phase === "action")
    const entry = () => traceEntry(0, signatures[actionIndex], {
      chosen: { actionCase: "useSkill", actionIdentity: chosenIdentity },
    })
    const dirA = await writeGame("corpus-a", { entries: [entry()] })
    const dirB = await writeGame("corpus-b", { entries: [entry()] })
    const corpus = await loadStateCorpus({
      games: [
        { gameDir: dirA, split: "calibration", lineage, chanceDeclaration: "not-declared" },
        { gameDir: dirB, split: "test", lineage, chanceDeclaration: "not-declared" },
      ],
    })
    expect(corpus.duplicateStateSignatures.length).toBeGreaterThan(0)
    expect(corpus.rows.every((row) => !row.selectedForPrimary)).toBe(true)
    expect(corpus.primaryRows).toHaveLength(0)
    expect(corpus.rows[0].exclusionReasons).toContain("duplicate-state-signature")
  }, 240000)
})

// ══════════════════ 4. action RPC 权威状态 sidecar（F1 日志方案 E） ══════════════════
//
// 覆盖 F1-LOG-DECISION §6 的 loader 规则与 §8 的 loader 相关测试项。状态由真实引擎产生
// （`collectPauseStates`），sidecar 由现有 `serializeGameStateLog` 序列化——与采集侧同一
// 条序列化路径，因此能真实检验"序列化往返后签名不变"。

interface SidecarGameOptions {
  side: 0 | 1
  actionStates: GameState[]
  sidecarGameVersion?: string
  traceGameVersion?: string
  schemaVersion?: string
  otherSideStates?: GameState[]
  mutateFrames?: (frames: { side: 0 | 1; actionOrdinal: number }[]) => { side: 0 | 1; actionOrdinal: number }[]
  traceSignatures?: "full" | "lean"
  tamperSignatureAt?: number
  omitOldLog?: boolean
}

describe("action RPC sidecar：loader 消费层", () => {
  let dir: string
  let pauses: GameState[]
  let side: 0 | 1
  let actionStates: GameState[]
  let chosenIdentity: unknown
  let nonActionState: GameState

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sb-sidecar-"))
    pauses = await collectPauseStates(20261118)
    const base = pauses.find((state) => state.phase === "action") as GameState
    expect(base).toBeDefined()
    side = base.currentTurn as 0 | 1
    nonActionState = pauses.find((state) => state.phase !== "action") as GameState
    // 短对局只会暂停一次 action 相位；用真实引擎从该点分叉出多个**互不相同**的 action
    // 状态（各自施加一个合法动作后仍是 action 相位）⇒ 三个不同 ordinal 的签名互不相同。
    const derived: GameState[] = [base]
    for (let actionIndex = 0; actionIndex < 12 && derived.length < 3; actionIndex++) {
      const stepped = await engineExactStep(base, actionIndex)
      if (stepped.actionsApplied !== 1) continue
      if (stepped.state.phase !== "action") continue
      derived.push(stepped.state)
    }
    expect(derived.length).toBeGreaterThanOrEqual(3)
    actionStates = derived
    const actions = await legalActions(actionStates[0])
    chosenIdentity = capturedIdentityFromEngineAction(actions[0])
    expect(chosenIdentity).not.toBeNull()
  }, 180000)

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  const lineageFor = (planId: string) =>
    resolveLineageClosure([plan({ planId, planContentHash: `hash-${planId}` })])

  async function writeSidecarGame(name: string, opts: SidecarGameOptions): Promise<string> {
    const gameDir = join(dir, name)
    await mkdir(gameDir, { recursive: true })
    const baseFrames = opts.actionStates.map((_state, ordinal) => ({
      side: opts.side,
      actionOrdinal: ordinal,
    }))
    const otherFrames = (opts.otherSideStates ?? []).map((_state, ordinal) => ({
      side: (1 - opts.side) as 0 | 1,
      actionOrdinal: ordinal,
    }))
    let frames: { side: 0 | 1; actionOrdinal: number }[] = [...baseFrames, ...otherFrames]
    let states: GameState[] = [...opts.actionStates, ...(opts.otherSideStates ?? [])]
    if (opts.mutateFrames) {
      const mutated = opts.mutateFrames(frames)
      if (mutated.length !== frames.length) {
        const kept = frames
          .map((frame, index) => ({ frame, index }))
          .filter(({ frame }) => mutated.some((m) => m.side === frame.side && m.actionOrdinal === frame.actionOrdinal))
          .map(({ index }) => index)
        states = kept.map((index) => states[index])
      }
      frames = mutated
    }
    const serializedFinal = serializeGameStateLog(
      states.map((state) => ({ state, canResume: false, mutations: [] })),
    ) as unknown as { v: string; store: unknown; log: unknown[] }

    await writeFile(join(gameDir, ACTION_RPC_SIDECAR_FILE), JSON.stringify({
      schemaVersion: opts.schemaVersion ?? ACTION_RPC_STATE_SCHEMA,
      gameVersion: opts.sidecarGameVersion ?? CURRENT_VERSION,
      coreVersion: serializedFinal.v,
      snapshotOnly: true,
      frames,
      serialized: serializedFinal,
    }))

    const sigs = opts.actionStates.map((state) => planStateSignature(exposeState(opts.side, state)))
    // 每个 ordinal 用**该状态自己**的首个合法动作作采集面身份：不同 ordinal 是不同状态，
    // 复用同一份身份会在目标/调用者解析上产生 identity-unresolved（这本身也是正确行为）。
    const identities: unknown[] = []
    for (const state of opts.actionStates) {
      const stateActions = await legalActions(state)
      identities.push(stateActions.length > 0 ? capturedIdentityFromEngineAction(stateActions[0]) : null)
    }
    const entries = opts.actionStates.map((_state, ordinal) => {
      const signature = sigs[ordinal]
      const tampered = opts.tamperSignatureAt === ordinal
      const common = {
        seq: ordinal,
        round: 1,
        turn: 0,
        method: "action",
        stateLogIndex: null,
        phaseId: null,
        candidateCount: 3,
        matchedRule: { scope: "global", priority: 0, reason: "sidecar-test" },
        fallbackUsed: false,
        chosen: { actionCase: "useSkill", actionIdentity: identities[ordinal] },
      }
      if (opts.traceSignatures === "lean") {
        return { ...common, sigHash: tampered ? "deadbeefdeadbeef" : sigHashOf(signature) }
      }
      return { ...common, stateSignature: tampered ? "tampered-signature" : signature }
    })

    await writeFile(join(gameDir, "plan_trace.json"), JSON.stringify({
      version: "PlanTraceV1",
      planId: "p1",
      parentPlanId: null,
      seed: 20261118,
      deckCodes: [DECK0, DECK1],
      side: opts.side,
      opponentPolicy: "baseline",
      gameVersion: opts.traceGameVersion ?? CURRENT_VERSION,
      ...(opts.traceSignatures === "lean" ? { traceSignatures: "lean" } : {}),
      entries,
      summary: {
        result: "win",
        rounds: 1,
        decisionCounts: { total: entries.length, ruleMatched: entries.length, fallback: 0 },
        coverage: 1,
        coverageAllDecisions: 1,
        perMethod: {},
        perRuleHits: {},
        perRuleThenMiss: {},
        perRuleThenMissAvailability: {},
        perRuleThenMissPreviewFiltered: {},
        perRuleThenMissDisabled: {},
      },
    }))

    if (!opts.omitOldLog) {
      // 旧日志只放**一个非 action 暂停点**：既证明 sidecar 不依赖它，也证明它不含目标签名。
      const oldLog = serializeGameStateLog(
        [nonActionState].map((state) => ({ state, canResume: true })),
      ) as unknown as { v: string; store: unknown; log: unknown[] }
      await writeFile(join(gameDir, "game_state_log.json"), JSON.stringify({
        v: oldLog.v,
        gv: CURRENT_VERSION,
        store: oldLog.store,
        log: oldLog.log,
      }))
    }
    return gameDir
  }

  const load = (gameDir: string, extra: Record<string, unknown> = {}) =>
    loadGameStates({
      gameDir,
      split: "calibration",
      lineage: lineageFor("p1"),
      chanceDeclaration: "not-declared",
      expectActionRpcSidecar: true,
      ...extra,
    })

  it("sidecar 往返：整局只用 sidecar，来源字段完整且 stateLogIndex=-1", async () => {
    const gameDir = await writeSidecarGame("sc-ok", { side, actionStates })
    const result = await load(gameDir)
    expect(result.stateSource).toBe("action-rpc-sidecar")
    expect(result.sidecarPresent).toBe(true)
    expect(result.sidecarIneligible).toBe(false)
    expect(result.rows).toHaveLength(actionStates.length)
    for (const [ordinal, row] of result.rows.entries()) {
      expect(row.exclusionReasons).toEqual([])
      expect(row.alignmentQuality).toBe("exact")
      expect(row.source.stateSource).toBe("action-rpc-sidecar")
      expect(row.source.stateLogIndex).toBe(-1)
      expect(row.source.actionStateOrdinal).toBe(ordinal)
      expect(row.source.sidecarSchemaVersion).toBe(ACTION_RPC_STATE_SCHEMA)
      expect(row.source.backfill).toEqual({ attempted: 0, restored: 0, missed: 0 })
      expect(row.stateSignature).not.toBe("")
      expect(row.legalActionHash).toMatch(/^[0-9a-f]{64}$/)
      expect(row.llmActionKey).toMatch(/^[0-9a-f]{64}$/)
      expect(row.selectedForPrimary).toBe(true)
    }
  }, 240000)

  it("旧 game_state_log.json 缺失时仍能精确加载（sidecar 是唯一权威）", async () => {
    const gameDir = await writeSidecarGame("sc-no-oldlog", { side, actionStates, omitOldLog: true })
    const result = await load(gameDir)
    expect(result.sidecarPresent).toBe(true)
    expect(result.rows.every((row) => row.exclusionReasons.length === 0)).toBe(true)
    expect(result.diagnostics.some((d) => d.code === "corpus-error" && d.severity === "warning")).toBe(true)
  }, 240000)

  it("full 与 lean 从同一 sidecar 得到同一状态（lean 不靠旧暂停回填）", async () => {
    const fullDir = await writeSidecarGame("sc-full", { side, actionStates, traceSignatures: "full" })
    const leanDir = await writeSidecarGame("sc-lean", { side, actionStates, traceSignatures: "lean" })
    const full = await load(fullDir)
    const lean = await load(leanDir)
    expect(full.rows.map((row) => row.stateSignature))
      .toEqual(lean.rows.map((row) => row.stateSignature))
    expect(full.rows.map((row) => row.llmActionKey))
      .toEqual(lean.rows.map((row) => row.llmActionKey))
    expect(lean.rows.map((row) => row.legalActionHash))
      .toEqual(full.rows.map((row) => row.legalActionHash))
    expect(lean.rows.every((row) => row.stateSignature.length > 0)).toBe(true)
    expect(lean.rows.every((row) => row.source.backfill.attempted === 0)).toBe(true)
    expect(lean.rows.every((row) => row.exclusionReasons.length === 0)).toBe(true)
  }, 300000)

  it("两侧帧重合不串侧：各 side 只取自己的帧", async () => {
    const otherSide = (1 - side) as 0 | 1
    const gameDir = await writeSidecarGame("sc-both", {
      side,
      actionStates,
      otherSideStates: actionStates,
    })
    const result = await load(gameDir)
    expect(result.side).toBe(side)
    expect(result.rows.every((row) => row.exclusionReasons.length === 0)).toBe(true)
    // 对面 side 的 trace + 只含原 side 帧的 sidecar ⇒ 必须失败而不是串侧。
    const flipped = await writeSidecarGame("sc-flipped", {
      side: otherSide,
      actionStates,
      mutateFrames: (frames) => frames.map((frame) => ({ ...frame, side })),
    })
    const flippedResult = await loadGameStates({
      gameDir: flipped,
      split: "calibration",
      lineage: lineageFor("p1"),
      chanceDeclaration: "not-declared",
      expectActionRpcSidecar: true,
      side: otherSide,
    })
    expect(flippedResult.rows.every((row) => row.exclusionReasons.includes("sidecar-ordinal-missing"))).toBe(true)
    expect(flippedResult.rows.every((row) => row.llmActionKey === null)).toBe(true)
    expect(flippedResult.rows.every((row) => row.source.stateLogIndex === -1)).toBe(true)
  }, 300000)

  it("缺帧 ⇒ sidecar-ordinal-missing，绝不回退旧暂停", async () => {
    const gameDir = await writeSidecarGame("sc-missing-frame", {
      side,
      actionStates,
      mutateFrames: (frames) => frames.filter((_frame, index) => index !== 1),
    })
    const result = await load(gameDir)
    expect(result.sidecarIneligible).toBe(true)
    expect(result.rows).toHaveLength(actionStates.length)
    for (const row of result.rows) {
      expect(row.exclusionReasons).toContain("sidecar-ordinal-missing")
      expect(row.source.stateLogIndex).toBe(-1)
      expect(row.alignmentQuality).toBe("partial")
      expect(row.selectedForPrimary).toBe(false)
      expect(row.stateSignature).toBe("")
    }
    expect(result.exclusionCounts["signature-unmatched"] ?? 0).toBe(0)
  }, 300000)

  it("重复 ordinal ⇒ sidecar-ordinal-duplicate", async () => {
    const gameDir = await writeSidecarGame("sc-dup", {
      side,
      actionStates,
      mutateFrames: (frames) => frames.map((frame, index) =>
        index === 1 ? { ...frame, actionOrdinal: 0 } : frame,
      ),
    })
    const result = await load(gameDir)
    expect(result.rows.every((row) => row.exclusionReasons.includes("sidecar-ordinal-duplicate"))).toBe(true)
    expect(result.rows.every((row) => row.source.stateLogIndex === -1)).toBe(true)
  }, 300000)

  it("版本不符 ⇒ version-mismatch（不是静默兼容）", async () => {
    const gameDir = await writeSidecarGame("sc-version", {
      side,
      actionStates,
      sidecarGameVersion: CURRENT_VERSION,
      traceGameVersion: "v3.3.0",
    })
    const result = await load(gameDir)
    expect(result.rows.every((row) => row.exclusionReasons.includes("version-mismatch"))).toBe(true)
    expect(result.diagnostics.some((d) => d.code === "version-mismatch")).toBe(true)
  }, 300000)

  it("schema 不符 ⇒ sidecar-invalid（整局排除）", async () => {
    const gameDir = await writeSidecarGame("sc-schema", {
      side,
      actionStates,
      schemaVersion: "search-behavior-action-rpc-states/0",
    })
    const result = await load(gameDir)
    expect(result.sidecarIneligible).toBe(true)
    expect(result.rows.every((row) => row.exclusionReasons.includes("sidecar-invalid"))).toBe(true)
    expect(result.diagnostics.some((d) => d.code === "sidecar-invalid")).toBe(true)
  }, 300000)

  it("签名不符 ⇒ 只排除该点 sidecar-signature-mismatch（full 与 lean 各一例）", async () => {
    for (const traceSignatures of ["full", "lean"] as const) {
      const gameDir = await writeSidecarGame(`sc-sig-${traceSignatures}`, {
        side,
        actionStates,
        traceSignatures,
        tamperSignatureAt: 1,
      })
      const result = await load(gameDir)
      expect(result.rows).toHaveLength(actionStates.length)
      expect(result.rows[0].exclusionReasons).toEqual([])
      expect(result.rows[1].exclusionReasons).toEqual(["sidecar-signature-mismatch"])
      expect(result.rows[1].stateSignature).toBe("")
      expect(result.rows[1].llmActionKey).toBeNull()
      expect(result.rows[1].selectedForPrimary).toBe(false)
      const rest = result.rows.filter((_row, index) => index !== 1)
      expect(rest.every((row) => row.exclusionReasons.length === 0)).toBe(true)
      expect(result.rows[1].source.stateLogIndex).toBe(-1)
    }
  }, 300000)

  it("非法 phase ⇒ sidecar-illegal-phase", async () => {
    const withBadPhase = [...actionStates]
    withBadPhase[0] = nonActionState
    const gameDir = await writeSidecarGame("sc-phase", { side, actionStates: withBadPhase })
    const result = await load(gameDir)
    expect(result.rows[0].exclusionReasons).toContain("sidecar-illegal-phase")
    expect(result.rows[0].source.stateLogIndex).toBe(-1)
    expect(result.rows.slice(1).every((row) => row.exclusionReasons.length === 0)).toBe(true)
  }, 300000)

  it("声明采集却缺 sidecar ⇒ 该局不合格、批次 corpusEligible=false、primaryRows 为空", async () => {
    const actionIndex = pauses.findIndex((state) => state.phase === "action")
    const signature = planStateSignature(exposeState(side, pauses[actionIndex]))
    const noSidecar = join(dir, "sc-none")
    await mkdir(noSidecar, { recursive: true })
    const oldLog = serializeGameStateLog(
      [pauses[actionIndex]].map((state) => ({ state, canResume: true })),
    ) as unknown as { v: string; store: unknown; log: unknown[] }
    await writeFile(join(noSidecar, "game_state_log.json"), JSON.stringify({
      v: oldLog.v,
      gv: CURRENT_VERSION,
      store: oldLog.store,
      log: oldLog.log,
    }))
    await writeFile(join(noSidecar, "plan_trace.json"), JSON.stringify({
      version: "PlanTraceV1",
      planId: "p1",
      parentPlanId: null,
      seed: 20261118,
      deckCodes: [DECK0, DECK1],
      side,
      opponentPolicy: "baseline",
      gameVersion: CURRENT_VERSION,
      entries: [{
        seq: 0,
        round: 1,
        turn: 0,
        method: "action",
        stateLogIndex: null,
        phaseId: null,
        candidateCount: 3,
        matchedRule: { scope: "global", priority: 0, reason: "x" },
        fallbackUsed: false,
        chosen: { actionCase: "useSkill", actionIdentity: chosenIdentity },
        stateSignature: signature,
      }],
      summary: {
        result: "win", rounds: 1,
        decisionCounts: { total: 1, ruleMatched: 1, fallback: 0 },
        coverage: 1, coverageAllDecisions: 1, perMethod: {},
        perRuleHits: {}, perRuleThenMiss: {}, perRuleThenMissAvailability: {},
        perRuleThenMissPreviewFiltered: {}, perRuleThenMissDisabled: {},
      },
    }))

    const legacy = await load(noSidecar, { expectActionRpcSidecar: false })
    expect(legacy.stateSource).toBe("pause-log")
    expect(legacy.sidecarIneligible).toBe(false)
    expect(legacy.rows[0].exclusionReasons).toEqual([])
    expect(legacy.rows[0].source.stateSource).toBe("pause-log")
    expect(legacy.rows[0].source.actionStateOrdinal).toBeUndefined()

    const declared = await load(noSidecar)
    expect(declared.stateSource).toBe("action-rpc-sidecar")
    expect(declared.sidecarPresent).toBe(false)
    expect(declared.sidecarIneligible).toBe(true)
    expect(declared.rows[0].exclusionReasons).toContain("sidecar-missing")
    expect(declared.rows[0].selectedForPrimary).toBe(false)

    const corpus = await loadStateCorpus({
      games: [{
        gameDir: noSidecar,
        split: "calibration",
        lineage: lineageFor("p1"),
        chanceDeclaration: "not-declared",
        expectActionRpcSidecar: true,
      }],
    })
    expect(corpus.corpusEligible).toBe(false)
    expect(corpus.corpusInvalidReasons.join(" ")).toContain("no game_action_state_log.json")
    expect(corpus.primaryRows).toHaveLength(0)
    expect(corpus.sourceSummary[0].sidecarExpected).toBe(true)
    expect(corpus.sourceSummary[0].sidecarPresent).toBe(false)

    const okDir = await writeSidecarGame("sc-eligible", { side, actionStates })
    const okCorpus = await loadStateCorpus({
      games: [{
        gameDir: okDir,
        split: "calibration",
        lineage: lineageFor("p1"),
        chanceDeclaration: "not-declared",
        expectActionRpcSidecar: true,
      }],
    })
    expect(okCorpus.corpusEligible).toBe(true)
    expect(okCorpus.corpusInvalidReasons).toEqual([])
    expect(okCorpus.primaryRows.length).toBe(actionStates.length)
    expect(okCorpus.sourceSummary[0].stateSource).toBe("action-rpc-sidecar")

    // 跨 split 重复状态检查在 sidecar 模式下**保持生效**：同一批状态出现在两个 split 时
    // 整组按 duplicate-state-signature 排除（ordinal 只提供决策点身份，不取消泄漏检查）。
    const dupDir = await writeSidecarGame("sc-eligible-dup", { side, actionStates })
    const dupCorpus = await loadStateCorpus({
      games: [
        { gameDir: okDir, split: "calibration", lineage: lineageFor("p1"), chanceDeclaration: "not-declared", expectActionRpcSidecar: true },
        { gameDir: dupDir, split: "test", lineage: lineageFor("p1"), chanceDeclaration: "not-declared", expectActionRpcSidecar: true },
      ],
    })
    expect(dupCorpus.duplicateStateSignatures.length).toBe(actionStates.length)
    expect(dupCorpus.rows.every((row) => row.exclusionReasons.includes("duplicate-state-signature"))).toBe(true)
    expect(dupCorpus.primaryRows).toHaveLength(0)
  }, 300000)

  it("readActionRpcSidecar：absent / invalid / ok 三态分明", async () => {
    expect(await readActionRpcSidecar(join(dir, "nope"))).toEqual({ kind: "absent" })

    const broken = join(dir, "sc-broken")
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, ACTION_RPC_SIDECAR_FILE), "{ not json")
    expect((await readActionRpcSidecar(broken)).kind).toBe("invalid")

    const okDir = await writeSidecarGame("sc-read-ok", { side, actionStates })
    const read = await readActionRpcSidecar(okDir)
    expect(read.kind).toBe("ok")
    if (read.kind !== "ok") throw new Error("unreachable")
    expect(read.sidecar.schemaVersion).toBe(ACTION_RPC_STATE_SCHEMA)
    expect(read.sidecar.snapshotOnly).toBe(true)

    const tooFew = buildSidecarStates(read.sidecar, side, actionStates.length + 1)
    expect(tooFew.ok).toBe(false)
    if (tooFew.ok) throw new Error("unreachable")
    expect(tooFew.reason).toBe("sidecar-ordinal-missing")

    const good = buildSidecarStates(read.sidecar, side, actionStates.length)
    expect(good.ok).toBe(true)
    if (!good.ok) throw new Error("unreachable")
    for (let ordinal = 0; ordinal < actionStates.length; ordinal++) {
      const state = good.stateByOrdinal.get(ordinal)
      expect(state).toBeDefined()
      expect(state?.phase).toBe("action")
    }
  }, 240000)

  it("sidecar 还原的状态签名与合法动作表逐条不变（往返不漂移）", async () => {
    const gameDir = await writeSidecarGame("sc-roundtrip", { side, actionStates })
    const read = await readActionRpcSidecar(gameDir)
    if (read.kind !== "ok") throw new Error("sidecar must be readable")
    const built = buildSidecarStates(read.sidecar, side, actionStates.length)
    if (!built.ok) throw new Error("sidecar must be usable")
    for (let ordinal = 0; ordinal < actionStates.length; ordinal++) {
      const restored = built.stateByOrdinal.get(ordinal) as GameState
      expect(planStateSignature(exposeState(side, restored)))
        .toBe(planStateSignature(exposeState(side, actionStates[ordinal])))
      const before = await legalActions(actionStates[ordinal])
      const after = await legalActions(restored)
      expect(after.length).toBe(before.length)
      expect(after.map((action) => action.type)).toEqual(before.map((action) => action.type))
    }
    // 旧日志里只有一个非 action 暂停点：证明没有回退到旧暂停。
    const rawOldLog = JSON.parse(await readFile(join(gameDir, "game_state_log.json"), "utf-8")) as {
      log: unknown[]
    }
    expect(rawOldLog.log).toHaveLength(1)
  }, 300000)
})
