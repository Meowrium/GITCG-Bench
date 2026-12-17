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
 * PlanPlayerIO intent 运行时（P1 验收，设计 §8 P1 行 ①②③④ + §9.2 项 5 的 trace 契约）。
 *
 * 覆盖：
 * - ① 逐步等价：V1 树 vs `intents: []` / 省略 intents 的 V2 树——合成引擎对局**逐字节**
 *   trace diff = 0，且在 ≥2 个 r8 语料（只读 output/seq-tournament-r8-20260915/battles）
 *   的归档计划 + seed 上重跑同样 diff = 0；另一路用 loadReplayCorpus 做静态回放等价。
 * - ② 合成 mesh：entry→edge→verdict 全路径、per-entry 计数在 re-entry 清零、
 *   horizon.max 强制退出、interrupt 优先且不受 min 闸、无出边停留。
 * - ③ never-throw fuzz：条件求值抛异常 ⇒ 指针 null + fallback + trace note
 *   `intent:exception`，引擎行为与无意图树一致（不向引擎抛错）。
 * - ④ portfolio 双树：每层独立指针/计数；层主序 [single.local?, ...single.floor,
 *   general.local?, ...general.floor] 在 trace 键面上可断言。
 * - ⑦ mesh-stats 交叉核对：**真实运行时**产出的 trace 经适配后过
 *   collectMeshStatics + aggregateMeshTraces，entries/edgeFires/verdicts 与手算一致
 *   （P0↔P1 契约）。
 */

import { describe, expect, it } from "vitest"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, PbDiceType, createRpcRequest } from "@gi-tcg/typings"
import { SandboxRunner } from "../../sandbox/runner.js"
import { PolicyPlayerIO } from "../io/policy-player-io.js"
import { BaselinePolicy } from "../policy/baseline-policy.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import { TURN_SOLVER_VERSION } from "./evolution/turn-solver-config.js"
import { formatRuleKey } from "./rule-key.js"
import { loadPlanWithValidation } from "./batch-runner.js"
import { loadReplayCorpus, replayChainPointKeys } from "./plan-replay.js"
import { aggregateMeshTraces, collectMeshStatics, type MeshTraceEntry } from "./mesh-stats.js"
import type { DecisionRuleV1, GamePlanV1, WhenConditionV1 } from "./game-plan-v1.js"
import type { AfterExhaustedV2, AnyGamePlanV1V2, GamePlanV2, PlanIntentV2, ScriptStepV2 } from "./game-plan-v2.js"
import type { PlanTraceFile } from "./trace.js"
import type { RpcAction } from "./action-match.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

// ── 计划构造 ────────────────────────────────────────────────────────────

const rule = (priority: number, then: DecisionRuleV1["then"], extra: Partial<DecisionRuleV1> = {}): DecisionRuleV1 =>
  ({ priority, then, reason: `rule ${priority}`, ...extra })

const basePlan = (over: Partial<GamePlanV1> = {}): GamePlanV1 => ({
  version: "GamePlanV1",
  planId: "intenttest01",
  parentPlanId: null,
  createdAt: "2026-09-15T00:00:00.000Z",
  author: "manual",
  context: { deckCode: DECK0, opponent: { kind: "mirror" } },
  predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: ["测试威胁"] },
  opening: { chooseActive: [], mulligan: [], reroll: [] },
  phases: [],
  rules: [],
  fallback: { policy: "conservative" },
  ...over,
})

const v2 = (intents: PlanIntentV2[] | undefined, over: Partial<GamePlanV1> = {}): GamePlanV2 => {
  const plan = basePlan(over)
  return {
    ...(plan as Omit<GamePlanV1, "version">),
    version: "GamePlanV2",
    ...(intents !== undefined ? { intents } : {}),
  }
}

const cond = (field: string, op: string, value: number | string | boolean): WhenConditionV1 =>
  ({ field, op, value }) as WhenConditionV1

/** 抛异常的 when 项（fuzz 注入：字段 getter 在条件求值时抛） */
const throwingCond = (): WhenConditionV1 =>
  ({ get field(): string { throw new Error("injected-condition-boom") }, op: "==", value: 0 }) as unknown as WhenConditionV1

const intent = (over: Partial<PlanIntentV2> & { id: string }): PlanIntentV2 => ({
  entry_priority: 10,
  rules: [],
  ...over,
})

// ── 合成 rpc 设施（不走引擎，状态可控）──────────────────────────────────

const fakeState = (roundNumber: number, diceCount = 8) => ({
  roundNumber,
  currentTurn: 0,
  player: [
    {
      activeCharacterId: 11,
      character: [
        { id: 11, definitionId: deck0.characters[0], defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
        { id: 12, definitionId: deck0.characters[1], defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
        { id: 13, definitionId: deck0.characters[2], defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
      ],
      dice: Array.from({ length: diceCount }, () => 8),
      handCard: [], summon: [], support: [], pileCard: [], declaredEnd: false,
    },
    {
      activeCharacterId: 21,
      character: [
        { id: 21, definitionId: deck1.characters[0], defeated: false, health: 8, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
      ],
      dice: [], handCard: [], summon: [], support: [], pileCard: [], declaredEnd: false,
    },
  ],
})

type SyntheticCase = "useSkill" | "elementalTuning" | "declareEnd"
const candidateOf = (c: SyntheticCase): RpcAction => ({
  action: c === "useSkill"
    ? { $case: "useSkill" as const, value: { skillDefinitionId: 11031, targetIds: [] as number[] } }
    : c === "elementalTuning"
      ? { $case: "elementalTuning" as const, value: { removedCardId: 101, targetDice: PbDiceType.OMNI } }
      : { $case: "declareEnd" as const, value: {} },
  preview: [],
  requiredCost: [],
  autoSelectedDice: [],
  validity: ActionValidity.VALID,
  isFast: false,
}) as unknown as RpcAction

const ioOf = (plan: AnyGamePlanV1V2, opts: { single?: { plan: AnyGamePlanV1V2; label: string }; layered?: boolean } = {}) =>
  new PlanPlayerIO({
    side: 0,
    plan,
    ...(opts.single ? { single: opts.single } : {}),
    ...(opts.layered !== undefined ? { layered: opts.layered } : {}),
    gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
  })

/** notify 合成 state 后发一次 action rpc */
const act = async (
  io: PlanPlayerIO,
  cases: SyntheticCase[],
  opts: { round?: number; diceCount?: number } = {},
): Promise<{ chosen: number; trace: PlanTraceFile }> => {
  io.notify({ state: fakeState(opts.round ?? 1, opts.diceCount ?? 8) } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: cases.map(candidateOf) }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  return { chosen: resp.response.value.chosenActionIndex, trace: io.getTraceFile() }
}

const actionEntries = (trace: PlanTraceFile) => trace.entries.filter((e) => e.method === "action")

describe("V4 roll and defeat RPCs", () => {
  it("previews the General entry without consuming it; independent Single rule is only a fallback", async () => {
    const general = v2([intent({ id: "r1", entry_when: [cond("round", "==", 1)], rules: [rule(1, { action_case: "declareEnd" })] })])
    general.opening.reroll = [{ intentIds: ["r1"], buckets: [{ kind: "anySame", count: 3, priority: 1 }, { kind: "element", element: "hydro", count: 3, priority: 2 }], keepOmni: false, reason: "two buckets" }]
    const single = v2([])
    single.opening.reroll = [{ keepElements: ["omni"], reason: "independent" }]
    const io = ioOf(general, { single: { plan: single, label: "train" } })
    const roll = async (round: number) => {
      const state = fakeState(round)
      state.player[0].dice = [2, 2, 8, 3, 3, 3, 4, 8]
      io.notify({ state } as never)
      const reply = await io.rpc(createRpcRequest("rerollDice", {}))
      if (reply.response?.$case !== "rerollDice") throw new Error("expected reroll")
      return reply.response.value.diceToReroll
    }
    expect(await roll(2)).toEqual([2, 2, 3, 3, 3, 4])
    expect(await roll(1)).toEqual([4, 8])
    expect(await roll(1)).toEqual([4, 8])
    const decision = await act(io, ["useSkill", "declareEnd"])
    expect(actionEntries(decision.trace)[0].intent).toMatchObject({ id: "r1", transition: "entry", actions: 0 })
  })

  it("combines intent and global protection before discard preferences, with actual card entity ids", async () => {
    const general = v2([intent({ id: "combo", handPolicy: { protect: [{ cardDefId: 1001 }], preferDiscard: [{ cardDefId: 1003, priority: 2 }, { cardDefId: 1004, priority: 20 }] } })])
    general.handPolicy = { protect: [{ cardDefId: 1002 }], preferDiscard: [{ cardDefId: 1001, priority: 100 }] }
    general.rules = [rule(1, { action_case: "elementalTuning" }), rule(2, { action_case: "declareEnd" })]
    const io = ioOf(general)
    const state = fakeState(2)
    const handCard = [1001, 1002, 1003, 1004].map((definitionId, i) => ({ definitionId, id: 40 + i }))
    io.notify({ state: { ...state, player: [{ ...state.player[0], handCard }, state.player[1]] } } as never)
    const tune = (removedCardId: number): RpcAction => ({ ...candidateOf("elementalTuning"), action: { $case: "elementalTuning", value: { removedCardId, targetDice: PbDiceType.PYRO } } })
    for (const [ids, expected] of [[[40, 41, 42, 43], 3], [[40, 41], 2]] as const) {
      const reply = await io.rpc(createRpcRequest("action", { action: [...ids.map(tune), candidateOf("declareEnd")] }))
      if (reply.response?.$case !== "action") throw new Error("expected action")
      expect(reply.response.value.chosenActionIndex).toBe(expected)
    }
  })

  it("applies the declared last playable round inclusively, without treating low active HP as a deadline", async () => {
    const plan = v2([])
    plan.handPolicy = { latePlayMaxRound: [{ cardDefId: 331802, round: 4 }] }
    plan.rules = [rule(1, { action_case: "playCard", card_def_id: 331802 }), rule(2, { action_case: "declareEnd" })]
    const io = ioOf(plan)
    for (const [round, expected] of [[4, 0], [5, 1]]) {
      const state = fakeState(round)
      state.player[0].character[0].health = 2
      io.notify({ state } as never)
      const play = { ...candidateOf("declareEnd"), action: { $case: "playCard", value: { cardId: 40, cardDefinitionId: 331802, targetIds: [], willBeEffectless: false } } } as RpcAction
      const reply = await io.rpc(createRpcRequest("action", { action: [play, candidateOf("declareEnd")] }))
      if (reply.response?.$case !== "action") throw new Error("expected action")
      expect(reply.response.value.chosenActionIndex).toBe(expected)
    }
  })

  it("ends for initiative only on the successful intent's opt-in, even after entering a different intent", async () => {
    for (const flagOnA of [true, false]) {
      const plan = v2([
        intent({ id: "A", entry_priority: 100, entry_when: [cond("round", "==", 1)], success_when: [cond("round", "==", 2)], allowEarlyEndForInitiative: flagOnA }),
        intent({ id: "B", entry_when: [cond("round", ">=", 2)], allowEarlyEndForInitiative: !flagOnA, rules: [rule(80, { action_case: "elementalTuning" })] }),
      ])
      const io = new PlanPlayerIO({ side: 0, plan, gameData: data, layered: true,
        turnSolver: { enabled: true, version: TURN_SOLVER_VERSION, maxNodes: 64, maxDepth: 3, maxBranches: 4 },
        trace: { side: 0, planId: plan.planId, parentPlanId: null, opponentPolicy: "baseline" } })
      await act(io, ["declareEnd"], { round: 1 })
      const result = await act(io, ["elementalTuning", "declareEnd"], { round: 2 })
      expect(result.chosen).toBe(flagOnA ? 1 : 0)
      const entries = actionEntries(result.trace)
      expect(entries).toHaveLength(2)
      expect(entries[1].intent?.id).toBe("B")
      if (flagOnA) {
        expect(entries[1].tacticalSolver?.initiative).toEqual({ intentId: "A", layer: "general" })
        expect(entries[1].matchedRule).toBeNull()
      } else expect(entries[1].tacticalSolver?.initiative).toBeUndefined()
    }
  })

  it("uses separate replacement rules only after setup, falling back to the actual opening rule", async () => {
    const plan = v2([])
    plan.opening.chooseActive = [{ characterDefId: deck0.characters[1], reason: "opening" }]
    plan.onDefeatChooseActive = [{ targetDefId: deck0.characters[2], when: [cond("round", "==", 2)], reason: "replacement" }]
    const io = ioOf(plan)
    for (const [round, expectedId, source] of [[0, 12, undefined], [2, 13, "onDefeatChooseActive"], [3, 12, "legacy_opening"]] as const) {
      const state = fakeState(round)
      state.player[0].character[0].defeated = round !== 0
      io.notify({ state } as never)
      const reply = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [12, 13] }))
      if (reply.response?.$case !== "chooseActive") throw new Error("expected replacement")
      expect(reply.response.value.activeCharacterId).toBe(expectedId)
      expect(io.getTraceFile().entries.at(-1)?.defeatReplacement?.source).toBe(source)
    }
  })
})

// ── ② 合成 mesh：entry → edge → verdict ─────────────────────────────────

const setupIntent = (over: Partial<PlanIntentV2> = {}): PlanIntentV2 => intent({
  id: "setup",
  entry_priority: 100,
  entry_when: [cond("round", "<=", 1)],
  horizon: { min: 1 },
  rules: [rule(5, { action_case: "elementalTuning" }, { reason: "setup 铺垫" })],
  next: [{ to: "burst", priority: 10, condition: [cond("round", ">=", 2)] }],
  ...over,
})

const burstIntent = (): PlanIntentV2 => intent({
  id: "burst",
  entry_priority: 50,
  entry_when: [cond("round", ">=", 2)],
  rules: [rule(1, { action_case: "declareEnd" }, { reason: "burst 收" })],
})

const meshPlan = (intents: PlanIntentV2[], globalRules: DecisionRuleV1[] = [rule(50, { action_case: "declareEnd" }, { reason: "global 收" })]) =>
  v2(intents, { rules: globalRules })

describe("② 合成 mesh：entry / edge / verdict / per-entry 计数", () => {
  it("entry → edge：局部规则键 intent:<id>:global:<p>，判据进 summary，层主序 local-first", async () => {
    const io = ioOf(meshPlan([setupIntent(), burstIntent()]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(2) // setup 局部规则（priority 5，elementalTuning）压过全局 declareEnd(50)
    let e = actionEntries(d1.trace)[0]
    expect(e.intent).toEqual({ id: "setup", transition: "entry", from: null, actions: 0, entryPriority: 100 })
    expect(e.intentVerdict).toBeUndefined()
    expect(e.matchedRule).toMatchObject({ scope: "global", priority: 5, layer: "intent", intentId: "setup" })
    expect(d1.trace.summary.perRuleHits).toEqual({ "intent:setup:global:5": 1 })

    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 })
    expect(d2.chosen).toBe(1) // 边 setup→burst（round>=2）⇒ burst 局部 declareEnd
    const entries = actionEntries(d2.trace)
    e = entries[entries.length - 1]
    expect(e.intent).toEqual({ id: "burst", transition: "edge", from: "setup", actions: 0 })
    expect(e.matchedRule).toMatchObject({ layer: "intent", intentId: "burst", priority: 1 })
    expect(d2.trace.summary.perRuleHits).toEqual({ "intent:setup:global:5": 1, "intent:burst:global:1": 1 })
  })

  it("无出边命中 ⇒ 停留（transition null），计数按 per-entry 递增", async () => {
    const io = ioOf(meshPlan([
      setupIntent({ horizon: { min: 1 }, next: [{ to: "burst", priority: 10, condition: [cond("round", ">=", 9)] }] }),
      burstIntent(),
    ]))
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const entries = actionEntries(trace)
    expect(entries.map((e) => e.intent?.id)).toEqual(["setup", "setup", "setup"])
    expect(entries.map((e) => e.intent?.transition)).toEqual(["entry", null, null])
    // actions = 决策时点的 per-entry 计数（0 → 1 → 2）
    expect(entries.map((e) => e.intent?.actions)).toEqual([0, 1, 2])
  })

  it("horizon.max 强制退出 ⇒ 同决策点立即走 C；re-entry 把 per-entry 计数清零（不是累计）", async () => {
    // entry_when 省略 = 恒真 ⇒ 退出后最高优先级入口仍是自己也照样重进（机械语义）
    const io = ioOf(meshPlan([setupIntent({ entry_when: [], horizon: { max: 2 }, next: [] })]))
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 }) // 进入（0）→ 消费 → 1
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 }) // actions 1 < 2 → 停留 → 2
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 3 })
    const e = actionEntries(trace)[2]
    expect(e.intentVerdict).toEqual({ id: "setup", verdict: "max_actions_reached" })
    // 退出 + 同点重进：transition = "entry"，actions 必须是 **0**（累计口径会是 2）
    expect(e.intent).toEqual({ id: "setup", transition: "entry", from: null, actions: 0, entryPriority: 100 })
    // 再一拍：计数从 1 继续（证明上一拍的 2 没有留下）
    const d4 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 4 })
    expect(actionEntries(d4.trace)[3].intent?.actions).toBe(1)
  })

  it("interrupt 先于 success 且不受 horizon.min 闸", async () => {
    const io = ioOf(meshPlan([setupIntent({
      entry_when: [],
      next: [],
      horizon: { min: 5 },
      interrupt_when: [cond("round", ">=", 1)],
      success_when: [cond("round", ">=", 1)],
    })]))
    // A) 只在已有活跃意图时求值 ⇒ 决策 1 只负责进入，决策 2 才判定
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(actionEntries(d1.trace)[0].intentVerdict).toBeUndefined()
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 })
    const e = actionEntries(trace)[1]
    // min=5 未开（actions=1）；success 与 interrupt 同为真 ⇒ interrupt 先（且不被 min 闸）
    expect(e.intentVerdict).toEqual({ id: "setup", verdict: "interrupt" })
    expect(e.intent).toEqual({ id: "setup", transition: "entry", from: null, actions: 0, entryPriority: 100 })
  })

  it("success 先于 fail（min 闸开后同时为真 ⇒ success）", async () => {
    const io = ioOf(meshPlan([setupIntent({
      entry_when: [],
      horizon: { min: 1 },
      success_when: [cond("round", ">=", 2)],
      fail_when: [cond("round", ">=", 2)],
    })]))
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 })
    const e = actionEntries(trace)[1]
    expect(e.intentVerdict).toEqual({ id: "setup", verdict: "success" })
  })

  it("-07：horizon.min 缺省 = 不闸 ⇒ success 在进入后的第一个决策点触发（actions=0）", async () => {
    // 意图不声明 horizon（无 min 也无 max）——旧实现把「min 未声明」读成闸常闭，
    // success_when 在这里会变成死键（永久 stuck）；按 §3.2「缺省 = 无闸」应立刻可触发。
    const noMin = intent({
      id: "setup",
      entry_priority: 100,
      entry_when: [],
      rules: [rule(5, { action_case: "elementalTuning" }, { reason: "不用 horizon 的铺垫" })],
      success_when: [cond("round", ">=", 2)],
    })
    const io = ioOf(meshPlan([noMin]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(actionEntries(d1.trace)[0].intentVerdict).toBeUndefined() // 决策 1 只负责进入
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 })
    const e = actionEntries(trace)[1]
    // min 缺省 ⇒ 判定在 actions>=0 时即可求值（不需要任何 min）
    expect(e.intentVerdict).toEqual({ id: "setup", verdict: "success" })
    // 退出后同点 C) 重新进入（entry_when 恒真）⇒ transition = entry、actions 归零
    expect(e.intent).toMatchObject({ id: "setup", transition: "entry", actions: 0 })
  })

  it("intent 指针/计数是**对局作用域**：round:turn 变化不复位", async () => {
    const io = ioOf(meshPlan([setupIntent({ entry_when: [], horizon: { max: 5 }, next: [] })]))
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 5 })
    const e = actionEntries(trace)[1]
    expect(e.intent?.id).toBe("setup")
    expect(e.intent?.transition).toBeNull()
    expect(e.intent?.actions).toBe(1) // 跨回合继续累加（复位口径只清回合作用域的东西）
  })

  it("无 intents（V1 计划）时 trace 不含 intent 键（旧形状）", async () => {
    const io = ioOf(basePlan({ rules: [rule(50, { action_case: "declareEnd" })] }))
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const e = actionEntries(trace)[0]
    expect(e).not.toHaveProperty("intent")
    expect(e).not.toHaveProperty("intentVerdict")
    expect(e.matchedRule).toMatchObject({ priority: 50 })
    expect(e.matchedRule).not.toHaveProperty("intentId")
  })
})

describe("② replay-stability：含意图的 mesh 在同 seed 下逐字节可复现（≥2 个 seed 集合）", () => {
  it("同 seed 两次运行的 trace 逐字节相同（种子集合 2 个）", async () => {
    const plan = meshPlan([setupIntent({ entry_when: [], horizon: { max: 3 } }), burstIntent()])
    for (const seed of [9401, 9402]) {
      const a = await runTrace(plan, seed)
      const b = await runTrace(plan, seed)
      expect(JSON.stringify(b)).toBe(JSON.stringify(a))
      expect(actionEntries(a).some((e) => e.intent?.id === "setup")).toBe(true)
    }
  }, 180000)
})

// ── ③ never-throw fuzz ─────────────────────────────────────────────────

describe("③ never-throw fuzz：条件求值抛异常 ⇒ 指针 null + fallback + trace note", () => {
  /** fuzz 树：无全局规则（异常后必然落 fallback），意图层可注入到 C/B/A 任一判定 */
  const fuzzPlan = (intents: PlanIntentV2[]): GamePlanV2 => v2(intents, { rules: [] })
  const cases: SyntheticCase[] = ["useSkill", "declareEnd", "elementalTuning"]

  it("C) 入口条件抛异常", async () => {
    const intents = [intent({ id: "a", entry_when: [throwingCond()], rules: [rule(1, { action_case: "declareEnd" })] })]
    const io = ioOf(fuzzPlan(intents))
    const { chosen, trace } = await act(io, cases, { round: 1 })
    const e = actionEntries(trace)[0]
    expect(e.fallbackUsed).toBe(true)
    expect(e.matchedRule).toBeNull()
    expect(e.intent?.id).toBeNull()
    expect(e.notes.some((n) => n.startsWith("intent:exception:"))).toBe(true)
    // 与无意图树（同 rules）行为逐点一致
    const bare = await act(ioOf(basePlan({ rules: [] })), cases, { round: 1 })
    expect(chosen).toBe(bare.chosen)
    expect(e.chosen).toEqual(actionEntries(bare.trace)[0].chosen)
  })

  it("B) 出边条件抛异常", async () => {
    const intents = [
      intent({ id: "a", entry_when: [], rules: [rule(1, { action_case: "declareEnd" })], next: [{ to: "b", priority: 1, condition: [throwingCond()] }] }),
      intent({ id: "b", entry_when: [], rules: [] }),
    ]
    const io = ioOf(fuzzPlan(intents))
    await act(io, cases, { round: 1 }) // 决策点 1：C) 进入 a（B 在进入前不跑）
    const { chosen, trace } = await act(io, cases, { round: 2 })
    const e = actionEntries(trace)[1]
    expect(e.fallbackUsed).toBe(true)
    expect(e.intent?.id).toBeNull()
    expect(e.notes.some((n) => n.startsWith("intent:exception:"))).toBe(true)
    const bare = await act(ioOf(basePlan({ rules: [] })), cases, { round: 2 })
    expect(chosen).toBe(bare.chosen)
  })

  it("A) 判定条件抛异常", async () => {
    const intents = [intent({ id: "a", entry_when: [], interrupt_when: [throwingCond()], rules: [rule(1, { action_case: "declareEnd" })] })]
    const io = ioOf(fuzzPlan(intents))
    await act(io, cases, { round: 1 })
    const { chosen, trace } = await act(io, cases, { round: 2 })
    const e = actionEntries(trace)[1]
    expect(e.fallbackUsed).toBe(true)
    expect(e.intent?.id).toBeNull()
    expect(e.intentVerdict).toBeUndefined()
    expect(e.notes.some((n) => n.startsWith("intent:exception:"))).toBe(true)
    const bare = await act(ioOf(basePlan({ rules: [] })), cases, { round: 2 })
    expect(chosen).toBe(bare.chosen)
  })
})

// ── ④ portfolio 双树 ───────────────────────────────────────────────────

describe("④ portfolio 双树：每层独立指针/计数 + 层主序", () => {
  const generalPlan = v2([intent({
    id: "g",
    entry_priority: 10,
    entry_when: [],
    rules: [rule(900, { action_case: "declareEnd" }, { reason: "general local" })],
  })], { planId: "ge0000000001", rules: [rule(10, { action_case: "declareEnd" }, { reason: "general floor" })] })

  const singlePlan = v2([intent({
    id: "s",
    entry_priority: 20,
    entry_when: [],
    rules: [rule(1, { action_case: "elementalTuning" }, { reason: "single local" })],
  })], { planId: "si0000000001", rules: [rule(500, { action_case: "elementalTuning" }, { reason: "single floor" })] })

  const dualIo = () => ioOf(generalPlan, { single: { plan: singlePlan, label: "hongniu" } })

  it("层主序：single.local(1) 压过 general.local(900)（local-first 不打断 D1=A 层序）", async () => {
    const io = dualIo()
    const { chosen, trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(chosen).toBe(2)
    const e = actionEntries(trace)[0]
    expect(e.matchedRule).toMatchObject({ layer: "intent", intentId: "s", priority: 1 })
    expect(trace.summary.perRuleHits).toEqual({ "intent:s:global:1": 1 })
  })

  it("各层指针/计数独立：single 命中时 general 的计数照常按自己的时间线走", async () => {
    const io = dualIo()
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 })
    expect(actionEntries(d2.trace)[1].intent?.id).toBe("s")
    expect(actionEntries(d2.trace)[1].intent?.actions).toBe(1)
    // 决策 3：single 局部/floor 都无候选可命中（去掉 elementalTuning）⇒ 判定层退到 general
    const d3 = await act(io, ["useSkill", "declareEnd"], { round: 3 })
    expect(d3.chosen).toBe(1)
    const e3 = actionEntries(d3.trace)[2]
    expect(e3.matchedRule).toMatchObject({ layer: "intent", intentId: "g", priority: 900 })
    // general 自己的 per-entry 计数 = 2（两拍消费），与 single 的计数互不干扰
    expect(e3.intent?.id).toBe("g")
    expect(e3.intent?.actions).toBe(2)
    // single 的死规则按 intent 键进 thenMiss（availability：候选集无该类动作）
    expect(e3.thenMiss).toContain("intent:s:global:1")
    expect(d3.trace.summary.perRuleHits).toEqual({
      "intent:s:global:1": 2, "intent:g:global:900": 1,
    })
  })

  it("thenMiss 的 intent 键与 summary 并列计数一致", async () => {
    const io = dualIo()
    const { trace } = await act(io, ["useSkill", "declareEnd"], { round: 1 })
    const e = actionEntries(trace)[0]
    expect(e.thenMiss).toContain("intent:s:global:1")
    expect(trace.summary.perRuleThenMiss["intent:s:global:1"]).toBe(1)
  })
})

// ── ① 逐步等价 ─────────────────────────────────────────────────────────

const runTrace = async (plan: AnyGamePlanV1V2, seed: number): Promise<PlanTraceFile> => {
  const runner = new SandboxRunner()
  const io = new PlanPlayerIO({
    side: 0,
    plan,
    gameData: data,
    trace: { planId: plan.planId, parentPlanId: plan.parentPlanId, side: 0, opponentPolicy: "baseline" },
  })
  const baselineIo = new PolicyPlayerIO({ side: 1, policy: new BaselinePolicy(), searchOptions: { enabled: false } })
  await runner.runOne([deck0, deck1], data, [io, baselineIo], { captureReplay: false, seed })
  return io.getTraceFile()
}

/** V1 树 → V2 孪生（`intents: []` 或省略；仅 version 不同） */
const twin = (plan: GamePlanV1, variant: "empty-array" | "omitted"): GamePlanV2 => {
  const { version: _v, ...rest } = plan
  return {
    ...(rest as Omit<GamePlanV1, "version">),
    version: "GamePlanV2",
    ...(variant === "empty-array" ? { intents: [] } : {}),
  }
}

const R8_ROOT = join(process.cwd(), "output/seq-tournament-r8-20260915/battles")
const R8_DIRS = [join(R8_ROOT, "d0s1", "r0-mirror"), join(R8_ROOT, "d2s1", "r1-vs-r0")]
const r8Available = R8_DIRS.every((d) => existsSync(join(d, "plan.side0.json")))

describe("① 逐步等价：V2 无意图树 ≡ V1 树", () => {
  it("合成引擎对局：intents:[] / 省略 intents 的 trace 与 V1 逐字节相同（多 seed）", async () => {
    const plan = basePlan({
      rules: [
        rule(1, { action_case: "useSkill", kills: true }, { reason: "能斩必斩" }),
        rule(10, { action_case: "useSkill", skill_type: "elemental_skill" }, { when: [cond("opponent.active.aura", "==", "none")] }),
        rule(90, { action_case: "declareEnd" }, { when: [cond("dice.total", "<=", 2)] }),
      ],
      opening: { chooseActive: [{ characterDefId: deck0.characters[0], reason: "首发" }], mulligan: [], reroll: [{ keepElements: ["pyro", "omni"], reason: "留骰" }] },
    })
    for (const seed of [9201, 9202]) {
      const v1Trace = await runTrace(plan, seed)
      expect(actionEntries(v1Trace).length).toBeGreaterThan(3)
      for (const variant of ["empty-array", "omitted"] as const) {
        const v2Trace = await runTrace(twin(plan, variant), seed)
        expect(JSON.stringify(v2Trace)).toBe(JSON.stringify(v1Trace))
      }
    }
  }, 120000)

  it.skipIf(!r8Available)("r8 语料：归档计划 + 归档 seed 重跑，trace diff = 0（≥2 个语料目录）", async () => {
    for (const dir of R8_DIRS) {
      const plan = await loadPlanWithValidation(join(dir, "plan.side0.json"))
      expect(plan.version).toBe("GamePlanV1")
      const seed = (JSON.parse(await readFile(join(dir, "summary.json"), "utf-8")) as {
        perGame: Array<{ seed: number }>
      }).perGame[0].seed
      const v1Trace = await runTrace(plan, seed)
      expect(actionEntries(v1Trace).length).toBeGreaterThan(3)
      const v2Trace = await runTrace(twin(plan as GamePlanV1, "empty-array"), seed)
      expect(JSON.stringify(v2Trace)).toBe(JSON.stringify(v1Trace))
    }
  }, 180000)

  it.skipIf(!r8Available)("r8 语料静态回放：首条命中键序列逐点相同", async () => {
    for (const dir of R8_DIRS) {
      const plan = await loadPlanWithValidation(join(dir, "plan.side0.json")) as GamePlanV1
      const corpus = await loadReplayCorpus(dir, 0, { evidence: "engine-only" })
      expect(corpus.points.length).toBeGreaterThan(0)
      const base = replayChainPointKeys({ general: plan }, corpus, data)
      const empty = replayChainPointKeys({ general: twin(plan, "empty-array") }, corpus, data)
      expect(empty).toEqual(base)
    }
  }, 120000)
})

// ── ⑦ mesh-stats 交叉核对（P0↔P1 契约）────────────────────────────────

/** PlanTraceEntry → MeshTraceEntry（P3 CLI 的适配路径原型） */
const toMeshEntries = (trace: PlanTraceFile): MeshTraceEntry[] =>
  trace.entries.map((e) => ({
    matchedRuleKey: e.matchedRule
      ? formatRuleKey({
          scope: e.matchedRule.scope,
          priority: e.matchedRule.priority,
          phaseId: e.phaseId,
          layer: e.matchedRule.layer,
          layerLabel: e.matchedRule.layerLabel,
          intentId: e.matchedRule.intentId,
        })
      : null,
    thenMiss: e.thenMiss ?? [],
    thenMissAvailability: e.thenMissAvailability ?? [],
    thenMissPreviewFiltered: e.thenMissPreviewFiltered ?? [],
    ...(e.intent !== undefined ? { intent: e.intent } : {}),
    ...(e.intentVerdict !== undefined ? { intentVerdict: e.intentVerdict } : {}),
  }))

describe("⑦ mesh-stats 交叉核对（真实运行时 trace）", () => {
  it("entries / edgeFires / verdicts / 规则命中与手算一致", async () => {
    const plan = meshPlan([
      // 声明边保留但不触发（条件恒假）⇒ 边行存在、fires=0、fireRate=0（源意图活跃过，不是 n/a）
      setupIntent({ entry_when: [], horizon: { max: 2 }, next: [{ to: "burst", priority: 10, condition: [cond("round", ">=", 99)] }] }),
      burstIntent(),
    ])
    const io = ioOf(plan)
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 })
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 3 })
    const traces = [toMeshEntries(trace)]

    const model = collectMeshStatics(plan)
    const readout = aggregateMeshTraces(model, traces)

    // 手算：3 个 action 决策点；决策 3 触发 max_actions_reached 并同点重进 setup
    expect(readout.entries).toBe(3)
    const setup = readout.intents.find((i) => i.id === "setup")!
    expect(setup.entries).toBe(2) // 决策 1 的 entry + 决策 3 的 re-entry
    expect(setup.activations).toBe(2)
    expect(setup.decisions).toBe(3)
    expect(setup.verdicts).toEqual({ success: 0, fail: 0, interrupt: 0, maxActions: 1 })
    // per-entry 动作数样本（进入清零口径）：进入1→[0,1]（闭 1）→重进→[0]（闭 0）⇒ 样本 [1, 0]
    expect(setup.actions).toEqual({ samples: 2, min: 0, median: 0.5, max: 1 })
    expect(setup.rules.map((r) => r.ruleRef)).toEqual(["intent:setup:global:5"])
    expect(setup.rules[0].hits).toBe(3)
    const burst = readout.intents.find((i) => i.id === "burst")!
    expect(burst.decisions).toBe(0)
    expect(burst.entries).toBe(0)

    // 声明边 setup→burst 存在但条件恒假 ⇒ fires=0；源意图活跃过 ⇒ fireRate 报 0（非 n/a）
    const edge = readout.edges.find((e) => e.pairKey === "setup->burst")!
    expect(edge.declared).toBe(true)
    expect(edge.fires).toBe(0)
    expect(edge.sourceDecisions).toBe(3)
    expect(edge.fireRate).toBe(0)
    expect(readout.fireRateNa).toBe(0)

    expect(readout.verdictTotals).toEqual({ success: 0, fail: 0, interrupt: 0, maxActions: 1 })
    expect(readout.undeclaredIntents).toEqual([])
    expect(readout.undeclaredEdges).toEqual([])
  })

  it("边触发被计数（entry→edge 序列）", async () => {
    const plan = meshPlan([setupIntent(), burstIntent()])
    const io = ioOf(plan)
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const { trace } = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 })
    const readout = aggregateMeshTraces(collectMeshStatics(plan), [toMeshEntries(trace)])
    const edge = readout.edges.find((e) => e.pairKey === "setup->burst")!
    expect(edge.fires).toBe(1)
    // P3 D-a 修正：分母按**转移前**的活跃意图归属（§6.1「源意图内决策数」）——
    // 触发边的那一拍是源意图 setup 的退出评估，故 setup 的决策数 = 2（进入那一拍 + 点火那一拍）
    // ⇒ fireRate = 1/2。P1 曾以「转移后」口径读到 1/1 并记录给 P3 复核（本用例即该复核点）。
    expect(edge.sourceDecisions).toBe(2)
    expect(edge.fireRate).toBe(0.5)
    const setup = readout.intents.find((i) => i.id === "setup")!
    expect(setup.decisions).toBe(2)
    const burst = readout.intents.find((i) => i.id === "burst")!
    expect(burst.entries).toBe(0)
    expect(burst.edgeIn).toBe(1)
    expect(burst.activations).toBe(1)
    expect(burst.decisions).toBe(0)
  })
})

// ── 方案 B P1：意图脚本的端到端执行（§4.2 D 步 + 主循环脚本分支）──────────────
//
// 覆盖验收 ②（无脚本的 trace 不出现任何脚本面）/ ③（耗尽交回局部链 + exhausted 恰好一次）
// / ④（checkpoint 求值抛错 ⇒ 退化全局链 + `intent:exception:` note，不向引擎抛）
// 与 §4.4 的失败语义（then 零命中 ⇒ 按 on_step_miss；checkpoint 假 ⇒ 交回局部链）。
describe("方案 B P1：脚本推进 / 中止 / 耗尽 / 异常自愈", () => {
  const scriptStep = (over: Partial<ScriptStepV2> = {}): ScriptStepV2 =>
    ({ then: { action_case: "declareEnd" }, reason: "一步", ...over })

  /** 两段脚本意图：第 1 步调和、第 2 步收；局部链只有一条 useSkill（脚本面之后的接管者） */
  const scriptIntent = (over: Partial<PlanIntentV2> = {}): PlanIntentV2 => intent({
    id: "line",
    entry_priority: 100,
    entry_when: [],
    horizon: { max: 5 },
    rules: [rule(50, { action_case: "useSkill" }, { reason: "局部接管" })],
    script: { steps: [scriptStep({ id: "tune", then: { action_case: "elementalTuning" }, reason: "先调" }), scriptStep({ id: "end", reason: "再收" })] },
    ...over,
  })

  it("推进：脚本步压在局部规则之前；游标推进；末步后 exhausted 恰好一次；之后交回局部链", async () => {
    const io = ioOf(v2([scriptIntent()]))
    // 决策 1：脚本第 1 步（elementalTuning，候选下标 2）压过局部 useSkill(50)
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(2)
    let e = actionEntries(d1.trace)[0]
    expect(e.matchedRule).toMatchObject({ scope: "script", priority: 0, scriptStep: 0, layer: "intent", intentId: "line" })
    expect(e.script).toEqual({ intent: "line", step: 0, event: "advance", id: "tune" })
    expect(e.intent?.actions).toBe(0) // 决策时点的 per-entry 计数（消费后 +1）
    expect(d1.trace.summary.perRuleHits).toEqual({ "intent:line:script:0": 1 })

    // 决策 2：脚本第 2 步（declareEnd）⇒ 游标越过末步 ⇒ 该条落 exhausted（不是 advance）
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d2.chosen).toBe(1)
    const entries2 = actionEntries(d2.trace)
    e = entries2[entries2.length - 1]
    expect(e.matchedRule).toMatchObject({ scope: "script", scriptStep: 1, priority: 1 })
    expect(e.script).toEqual({ intent: "line", step: 2, event: "exhausted" })
    expect(e.intent?.actions).toBe(1) // 上一拍消费的动作已提交（脚本步同样计数）
    expect(d2.trace.summary.perRuleHits).toEqual({ "intent:line:script:0": 1, "intent:line:script:1": 1 })

    // 决策 3：脚本已耗尽 ⇒ 交回局部规则链（matchedRule = intent:line:global:50），且**无** script 键
    const d3 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d3.chosen).toBe(0)
    const entries3 = actionEntries(d3.trace)
    e = entries3[entries3.length - 1]
    expect(e.matchedRule).toMatchObject({ scope: "global", priority: 50, layer: "intent", intentId: "line" })
    expect(e.matchedRule).not.toHaveProperty("scriptStep")
    expect(e).not.toHaveProperty("script")
    // exhausted 事件在整个 trace 里**恰好一次**（渡越末步只可能发生一次）
    expect(entries3.filter((x) => x.script?.event === "exhausted")).toHaveLength(1)
    expect(d3.trace.summary.perRuleHits).toMatchObject({ "intent:line:script:0": 1, "intent:line:script:1": 1, "intent:line:global:50": 1 })
  })

  it("then 零命中（缺省 on_step_miss=abort）⇒ 照常记 thenMiss、脚本作废、交回局部链；之后每拍报 abort", async () => {
    const io = ioOf(v2([scriptIntent({
      script: { steps: [scriptStep({ then: { action_case: "playCard", card_def_id: 322008 }, reason: "牌不在候选里" })] },
    })]))
    // 候选里没有 playCard ⇒ 脚本步 then 零命中
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(0) // 局部 useSkill 接管
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "global", priority: 50, intentId: "line" })
    expect(e1.script).toEqual({ intent: "line", step: 0, event: "step_miss", policy: "abort" })
    expect(d1.trace.summary.perRuleThenMiss).toMatchObject({ "intent:line:script:0": 1 })
    expect(d1.trace.summary.perRuleHits["intent:line:script:0"]).toBeUndefined()

    // 已作废：后续决策点直接报 abort（游标冻结在 0），脚本步不再进链
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const entries2 = actionEntries(d2.trace)
    const e2 = entries2[entries2.length - 1]
    expect(e2.matchedRule).toMatchObject({ scope: "global", priority: 50 })
    expect(e2.script).toEqual({ intent: "line", step: 0, event: "abort" })
  })

  it("checkpoint 不全真（缺省 on_checkpoint_fail=abort）⇒ 交回局部链、不记 thenMiss、报 checkpoint_fail", async () => {
    const io = ioOf(v2([scriptIntent({
      script: { steps: [scriptStep({ checkpoint: [cond("round", ">=", 5)], reason: "第 5 回合才做" })] },
    })]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(0)
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "global", priority: 50, intentId: "line" })
    expect(e1.script).toEqual({ intent: "line", step: 0, event: "checkpoint_fail", policy: "abort" })
    // checkpoint 不成立 ⇒ then 从未被求值 ⇒ **不**记 thenMiss（§4.4 的显式口径）
    expect(d1.trace.summary.perRuleThenMiss).toEqual({})
    expect(actionEntries(d1.trace)[0].thenMiss).toEqual([])
  })

  it("checkpoint 全真但 then 零命中 ⇒ step_miss（有 thenMiss）；checkpoint 真值由真实求值器判定", async () => {
    const io = ioOf(v2([scriptIntent({
      script: { steps: [scriptStep({ checkpoint: [cond("round", ">=", 1)], then: { action_case: "playCard", card_def_id: 322008 }, reason: "轮到了但做不了" })] },
    })]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.script).toEqual({ intent: "line", step: 0, event: "step_miss", policy: "abort" })
    expect(e1.thenMiss).toEqual(["intent:line:script:0"])
  })

  it("④ checkpoint 求值抛错 ⇒ 不向引擎抛、退化为兜底决策、note 带 intent:exception:（never-throw）", async () => {
    // 该意图**只有局部规则**（异常后指针被 reset ⇒ 局部链不再进链）⇒ 本决策点退化为既有 fallback
    const io = ioOf(v2([scriptIntent({
      script: { steps: [scriptStep({ checkpoint: [throwingCond()], reason: "炸" })] },
    })]))
    // 不抛：rpc 正常返回（若抛，act 会失败 / 引擎会中断）
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const e1 = actionEntries(d1.trace)[0]
    // 全部层 resetIntentSlot ⇒ 本决策点退化为"无意图"的全局链（此处全局链无规则 ⇒ 既有 fallback）
    expect(e1.intent).toEqual({ id: null, transition: null, from: null, actions: 0 })
    expect(e1.matchedRule).toBeNull()
    expect(e1.fallbackUsed).toBe(true)
    expect(e1.notes.some((n) => n.startsWith("intent:exception:") && n.includes("injected-condition-boom"))).toBe(true)
    expect(e1).not.toHaveProperty("script")
    expect(d1.trace.summary.perRuleHits).toEqual({})
    expect(d1.trace.summary.decisionCounts).toEqual({ total: 1, ruleMatched: 0, fallback: 1 })
  })

  it("④ checkpoint 抛错但**有**全局规则 ⇒ 全局链照常作答（退化 = 无意图，不是死局）", async () => {
    const plan = v2([scriptIntent({
      script: { steps: [scriptStep({ checkpoint: [throwingCond()], reason: "炸" })] },
    })], { rules: [rule(60, { action_case: "useSkill" }, { reason: "全局接管" })] })
    const io = ioOf(plan)
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "global", priority: 60 })
    expect(e1.notes.some((n) => n.startsWith("intent:exception:"))).toBe(true)
    expect(d1.trace.summary.perRuleHits).toEqual({ "global:60": 1 })
  })

  it("no_valid_action 早退：A–C 照跑但**脚本不动**（checkpoint 不求值、作废位不置）", async () => {
    // 用抛错的 checkpoint 做探针：早退路径若求值就会走 exception 分支（note 出现即失败）
    const io = ioOf(v2([scriptIntent({
      script: { steps: [scriptStep({ checkpoint: [throwingCond()], reason: "炸" })] },
    })]))
    io.notify({ state: fakeState(1, 8) } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [] })) // 无候选 ⇒ no_valid_action
    expect(resp.response?.$case).toBe("action")
    const e1 = actionEntries(io.getTraceFile())[0]
    expect(e1.fallbackPolicy).toBe("no_valid_action")
    expect(e1.notes).toEqual([]) // 没有 exception note ⇒ checkpoint 未被求值
    expect(e1.intent?.id).toBe("line") // A–C 照跑（入口进入）
  })

  it("portfolio 组合模式：脚本游标**每层独立**（§4.1；Single 层走完不推进 General 层的游标）", async () => {
    const neverCard = (defId: number, reason: string) => rule(1, { action_case: "playCard", card_def_id: defId }, { reason })
    const singlePlan = v2([intent({
      id: "s",
      entry_priority: 20,
      entry_when: [],
      rules: [neverCard(999999, "single local 永不命中")],
      script: { steps: [scriptStep({ id: "s0", then: { action_case: "elementalTuning" }, reason: "single 一步" })] },
    })], { planId: "si0000000001", rules: [neverCard(999998, "single floor 永不命中")] })
    const generalPlan = v2([intent({
      id: "g",
      entry_priority: 10,
      entry_when: [],
      rules: [neverCard(999997, "general local 永不命中")],
      script: { steps: [scriptStep({ id: "g0", reason: "general 一步" })] },
    })], { planId: "ge0000000001", rules: [neverCard(999996, "general floor 永不命中")] })
    const io = ioOf(generalPlan, { single: { plan: singlePlan, label: "hongniu" } })

    // 决策 1：Single 层的脚本步（elementalTuning）胜出；General 层的游标**不动**。
    // 单步脚本被消费 = advance ∪ exhausted ⇒ 按口径取 exhausted（step = steps.length）
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(2)
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "script", intentId: "s", scriptStep: 0 })
    expect(e1.script).toEqual({ intent: "s", step: 1, event: "exhausted" })
    expect(d1.trace.summary.perRuleHits).toEqual({ "intent:s:script:0": 1 })

    // 决策 2：Single 层已耗尽 ⇒ 轮到 General 层的脚本步（declareEnd），它的游标从 0 开始
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d2.chosen).toBe(1)
    const entries2 = actionEntries(d2.trace)
    const e2 = entries2[entries2.length - 1]
    expect(e2.matchedRule).toMatchObject({ scope: "script", intentId: "g", scriptStep: 0 })
    expect(e2.script).toEqual({ intent: "g", step: 1, event: "exhausted" })
    expect(e2.intent?.id).toBe("g")
    // 两层的键各自独立累计（互不串扰）
    expect(d2.trace.summary.perRuleHits).toEqual({ "intent:s:script:0": 1, "intent:g:script:0": 1 })
  })

  it("② 无脚本的 V2 计划（intents + 局部规则）trace 不含任何脚本面", async () => {
    const io = ioOf(meshPlan([setupIntent({ horizon: { max: 5 } }), burstIntent()]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 2 })
    const entries = [...actionEntries(d1.trace), ...actionEntries(d2.trace)]
    expect(JSON.stringify(entries)).not.toContain("script")
    for (const e of entries) {
      expect(e).not.toHaveProperty("script")
      expect(e.matchedRule).not.toHaveProperty("scriptStep")
    }
    // 键面冻结：无脚本条目的键集合与改动前逐字相同（新增字段一律 spread-guard 省略）
    expect(Object.keys(entries[0]).sort()).toEqual([
      "candidateCount", "chosen", "decisionView", "fallbackUsed", "intent", "matchedRule", "method", "notes",
      "phaseId", "round", "seq", "stateLogIndex", "stateSignature", "thenMiss", "threat", "turn",
    ])
    expect(Object.keys(d2.trace.summary.perRuleHits).some((k) => k.includes(":script:"))).toBe(false)
  })

  it("脚本步命中时条目键面 = 无脚本键面 + script，其余键不变（纯增量）", async () => {
    const io = ioOf(v2([scriptIntent()]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const e = actionEntries(d1.trace)[0]
    expect(Object.keys(e).sort()).toEqual([
      "candidateCount", "chosen", "decisionView", "fallbackUsed", "intent", "matchedRule", "method", "notes",
      "phaseId", "round", "script", "seq", "stateLogIndex", "stateSignature", "thenMiss", "threat", "turn",
    ])
  })
})

// ── 方案 B P2：策略值全开的端到端路径（next-step / skip-step / fallback-to-rules / restart）──
describe("方案 B P2：策略值全路径 + 三个耗尽落点 + restart", () => {
  const p2step = (over: Partial<ScriptStepV2> = {}): ScriptStepV2 =>
    ({ then: { action_case: "declareEnd" }, reason: "一步", ...over })
  /** 局部规则 = 兜底 useSkill（脚本步失败/耗尽后的接管者） */
  const p2Intent = (steps: ScriptStepV2[], over: Partial<PlanIntentV2> = {}): PlanIntentV2 => intent({
    id: "line",
    entry_priority: 100,
    entry_when: [],
    horizon: { max: 9 },
    rules: [rule(50, { action_case: "useSkill" }, { reason: "局部接管" })],
    script: { steps },
    ...over,
  })

  it("next-step（落点①后段）：step_miss 推过末步 ⇒ 同拍 exhausted，序列落 events 键", async () => {
    const io = ioOf(v2([p2Intent([p2step({ id: "a", then: { action_case: "playCard", card_def_id: 322008 }, on_step_miss: "next-step" })])]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    // 本拍没有 playCard 候选 ⇒ step_miss(next-step) ⇒ 游标 0→1 = steps.length ⇒ 同拍 exhausted
    expect(d1.chosen).toBe(0) // 局部 useSkill 接管
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "global", priority: 50 })
    expect(e1.script).toEqual({
      intent: "line",
      step: 1,
      event: "exhausted",
      events: [
        { step: 0, event: "step_miss", policy: "next-step" },
        { step: 1, event: "exhausted" },
      ],
    })
    expect(e1.thenMiss).toEqual(["intent:line:script:0"])
    // 下一拍：已耗尽 ⇒ 交回局部链且**无** script 键（不重复报）
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const entries2 = actionEntries(d2.trace)
    const e2 = entries2[entries2.length - 1]
    expect(e2.matchedRule).toMatchObject({ scope: "global", priority: 50 })
    expect(e2).not.toHaveProperty("script")
  })

  it("next-step（未过末步）：游标推进到下一步，下一步在下个决策点胜出", async () => {
    const io = ioOf(v2([p2Intent([
      p2step({ id: "a", then: { action_case: "playCard", card_def_id: 322008 }, on_step_miss: "next-step" }),
      p2step({ id: "b", then: { action_case: "elementalTuning" } }),
    ])]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(0) // 第 1 拍：步 a 零命中 ⇒ 局部 useSkill
    expect(actionEntries(d1.trace)[0].script).toEqual({ intent: "line", step: 0, event: "step_miss", policy: "next-step", id: "a" })
    // 第 2 拍：游标已推进到步 b（id=b）⇒ 步 b（elementalTuning，候选下标 2）胜出
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d2.chosen).toBe(2)
    const entries2 = actionEntries(d2.trace)
    const e2 = entries2[entries2.length - 1]
    expect(e2.matchedRule).toMatchObject({ scope: "script", scriptStep: 1 })
    // 本拍只有终局事件（D 无 skip）⇒ 单数三键、**无** `events` 键；步序 2 越界 ⇒ 无 id
    expect(e2.script).toEqual({ intent: "line", step: 2, event: "exhausted" })
  }, 30_000)

  it("fallback-to-rules：游标不动 ⇒ 同一个零命中步在每个决策点重试；脚本保持存活", async () => {
    const io = ioOf(v2([p2Intent([p2step({ id: "a", then: { action_case: "playCard", card_def_id: 322008 }, on_step_miss: "fallback-to-rules" })])]))
    await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const entries = actionEntries(d2.trace)
    expect(entries.map((e) => e.script?.event)).toEqual(["step_miss", "step_miss"])
    expect(entries.map((e) => e.script?.policy)).toEqual(["fallback-to-rules", "fallback-to-rules"])
    // 游标始终停在步 0（每次都从同一步重试），且记了 thenMiss（与 abort 型的区别在游标与存活）
    expect(entries.map((e) => e.matchedRule?.priority)).toEqual([50, 50])
    expect(d2.trace.summary.perRuleThenMiss).toEqual({ "intent:line:script:0": 2 })
  }, 30_000)

  it("skip-step（D 步同拍继续）：被跳过的步不进链，下一步直接胜出", async () => {
    const io = ioOf(v2([p2Intent([
      p2step({ id: "gated", checkpoint: [cond("round", ">=", 5)], then: { action_case: "elementalTuning" }, on_checkpoint_fail: "skip-step" }),
      p2step({ id: "next", then: { action_case: "declareEnd" } }),
    ])]))
    // round 1 ⇒ 步 0 的 checkpoint 假 → skip-step → 步 1（declareEnd）在本拍被压入链头并胜出
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(1)
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "script", scriptStep: 1 })
    expect(e1.script).toEqual({
      intent: "line",
      step: 2,
      event: "exhausted",
      events: [
        { step: 0, event: "checkpoint_fail", policy: "skip-step" },
        { step: 2, event: "exhausted" },
      ],
    })
    expect(d1.trace.summary.perRuleThenMiss).toEqual({}) // checkpoint 不成立 ⇒ 不记 thenMiss
  }, 30_000)

  it("skip-step 尾部全跳（落点③）：D 步落 exhausted、本拍交回局部链、序列落 events", async () => {
    const io = ioOf(v2([p2Intent([p2step({ id: "gated", checkpoint: [cond("round", ">=", 5)], on_checkpoint_fail: "skip-step" })])]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(0)
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "global", priority: 50 })
    expect(e1.script).toEqual({
      intent: "line",
      step: 1,
      event: "exhausted",
      events: [
        { step: 0, event: "checkpoint_fail", policy: "skip-step" },
        { step: 1, event: "exhausted" },
      ],
    })
    // 已耗尽 ⇒ 下一拍无 script 键
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(actionEntries(d2.trace).at(-1)).not.toHaveProperty("script")
  }, 30_000)
})

// ── 方案 B P2：restart（耗尽归零重跑）与 P1 兼容回归 ─────────────────────
describe("方案 B P2：restart 与 after_exhausted 缺省兼容", () => {
  const p2step = (over: Partial<ScriptStepV2> = {}): ScriptStepV2 =>
    ({ then: { action_case: "declareEnd" }, reason: "一步", ...over })
  const restartIntent = (after: AfterExhaustedV2 | undefined): PlanIntentV2 => intent({
    id: "line",
    entry_priority: 100,
    entry_when: [],
    horizon: { max: 9 },
    rules: [rule(50, { action_case: "useSkill" }, { reason: "局部接管" })],
    script: {
      steps: [p2step({ id: "cash", then: { action_case: "elementalTuning" } })],
      ...(after !== undefined ? { after_exhausted: after } : {}),
    },
  })

  it("restart：末步被消费 ⇒ 落 restart（不是 exhausted）且游标归零 ⇒ 下一步循环重跑", async () => {
    const io = ioOf(v2([restartIntent("restart")]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(2) // 步 0（elementalTuning）
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "script", scriptStep: 0 })
    expect(e1.script).toEqual({ intent: "line", step: 1, event: "restart" })
    // 第二拍：游标已归零 ⇒ **同一步再次**被消费（循环重跑），再次 restart
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d2.chosen).toBe(2)
    const entries2 = actionEntries(d2.trace)
    const e2 = entries2[entries2.length - 1]
    expect(e2.script).toEqual({ intent: "line", step: 1, event: "restart" })
    // 同一个脚本步键被命中两次（restart 让脚本跑了两轮）
    expect(d2.trace.summary.perRuleHits).toEqual({ "intent:line:script:0": 2 })
    expect(Object.values(d2.trace.summary.perRuleHits)).not.toContain(0)
    expect(entries2.filter((e) => e.script?.event === "restart")).toHaveLength(2)
    expect(entries2.some((e) => e.script?.event === "exhausted")).toBe(false)
  }, 30_000)

  it("after_exhausted 省略 ≡ \"fallback-to-rules\"（P1 逐字节兼容回归）", async () => {
    const omitted = ioOf(v2([restartIntent(undefined)]))
    const explicit = ioOf(v2([restartIntent("fallback-to-rules")]))
    const cases: Array<"useSkill" | "declareEnd" | "elementalTuning">[] = [
      ["useSkill", "declareEnd", "elementalTuning"],
      ["useSkill", "declareEnd"],
      ["useSkill", "declareEnd", "elementalTuning"],
    ]
    for (const c of cases) {
      const a = await act(omitted, c, { round: 1 })
      const b = await act(explicit, c, { round: 1 })
      expect(JSON.stringify(actionEntries(a.trace))).toBe(JSON.stringify(actionEntries(b.trace)))
    }
    // 缺省路径与 P1 的语义一致：末步被消费 ⇒ exhausted（步序 = steps.length）
    const trace = omitted.getTraceFile()
    const exhausted = actionEntries(trace).filter((e) => e.script?.event === "exhausted")
    expect(exhausted).toHaveLength(1)
    expect(exhausted[0].script).toEqual({ intent: "line", step: 1, event: "exhausted" })
  }, 60_000)

  it("restart + checkpoint 恒假 + skip-step ⇒ 同拍只 restart 一次（不自旋）", async () => {
    const io = ioOf(v2([intent({
      id: "line",
      entry_priority: 100,
      entry_when: [],
      horizon: { max: 9 },
      rules: [rule(50, { action_case: "useSkill" }, { reason: "局部接管" })],
      script: {
        steps: [p2step({ id: "gated", checkpoint: [cond("round", ">=", 5)], then: { action_case: "elementalTuning" }, on_checkpoint_fail: "skip-step" })],
        after_exhausted: "restart",
      },
    })]))
    const d1 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    expect(d1.chosen).toBe(0) // 本拍脚本不可用（全跳 + restart）⇒ 局部链接管
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.script).toEqual({
      intent: "line",
      step: 1,
      event: "restart",
      events: [
        { step: 0, event: "checkpoint_fail", policy: "skip-step" },
        { step: 1, event: "restart" },
      ],
    })
    // 下一拍：游标已归零 ⇒ 再次走同一序列（每拍恰好一次 restart，不死循环）
    const d2 = await act(io, ["useSkill", "declareEnd", "elementalTuning"], { round: 1 })
    const entries2 = actionEntries(d2.trace)
    const e2 = entries2[entries2.length - 1]
    expect(e2.script?.event).toBe("restart")
    expect(entries2.filter((e) => e.script?.event === "restart")).toHaveLength(2)
  }, 30_000)
})

// ── P3 微迭代：骨架新形态（payoff 前置 + 可用性闸）的三个出口 ──────────────────
//
// 形态逐字取自 `deriveScriptSkeletons` 的 R1 候选（tests: script-skeleton.test.ts）：
//   step0 payoff：cp [energy >= $maxEnergy]，on_checkpoint_fail=skip-step（同拍滑到 step1）
//   step1 charge：cp [dice.total >= 3]，on_checkpoint_fail=fallback-to-rules（游标冻结）
//   after_exhausted: "restart"（充能步消费后游标越过末步 ⇒ 复位回 payoff）
describe("P3 微迭代：payoff 前置的三出口（直接爆发 / 滑到充能 / 让位冻结）", () => {
  const chargeable = (over: Partial<ScriptStepV2> = {}): ScriptStepV2 => ({
    then: { action_case: "useSkill", skill_type: "normal_attack" },
    reason: "骨架 R1 形态",
    on_step_miss: "fallback-to-rules",
    ...over,
  })
  const skeletonPlan = (): GamePlanV2 => v2([intent({
    id: "line",
    entry_priority: 100,
    entry_when: [],
    horizon: { max: 9 },
    rules: [rule(50, { action_case: "declareEnd" }, { reason: "局部接管" })],
    script: {
      steps: [
        chargeable({
          id: "payoff",
          checkpoint: [cond("self.active.energy", ">=", "$self.active.maxEnergy")],
          on_checkpoint_fail: "skip-step",
        }),
        chargeable({
          id: "charge",
          checkpoint: [cond("dice.total", ">=", 3)],
          on_checkpoint_fail: "fallback-to-rules",
        }),
      ],
      after_exhausted: "restart",
    },
  })])
  /** 能量可调的合成 state（fakeState 的 energy 恒 0） */
  const stateWithEnergy = (energy: number, dice: number): unknown => {
    const s = fakeState(1, dice) as { player: Array<{ character: Array<{ energy: number; maxEnergy: number }> }> }
    s.player[0].character[0].energy = energy
    return s
  }
  const actWith = async (io: PlanPlayerIO, energy: number, dice: number): Promise<{ chosen: number; trace: PlanTraceFile }> => {
    io.notify({ state: stateWithEnergy(energy, dice) } as never)
    const resp = await io.rpc(createRpcRequest("action", {
      action: (["useSkill", "declareEnd", "elementalTuning"] as SyntheticCase[]).map((c) => candidateOf(c)),
    }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    return { chosen: resp.response.value.chosenActionIndex, trace: io.getTraceFile() }
  }

  it("出口①（直接爆发）：能量已满 ⇒ payoff 被消费（step 0）", async () => {
    const io = ioOf(skeletonPlan())
    const d1 = await actWith(io, 2, 8)
    expect(d1.chosen).toBe(0) // useSkill
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "script", scriptStep: 0 })
    expect(e1.script).toEqual({ intent: "line", step: 0, event: "advance", id: "payoff" })
  })

  it("出口②（滑到充能）：能量没满 + 骰子够 ⇒ 同拍 skip-step 滑到 charge（step 1），消费后 restart 复位", async () => {
    const io = ioOf(skeletonPlan())
    const d1 = await actWith(io, 0, 8)
    expect(d1.chosen).toBe(0) // 充能步也是 useSkill
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "script", scriptStep: 1 })
    // 同拍序列：payoff 的 checkpoint 失败（skip-step）→ 充能步被消费 → 游标越过末步 ⇒ restart
    expect(e1.script).toEqual({
      intent: "line",
      step: 2,
      event: "restart",
      events: [
        { step: 0, event: "checkpoint_fail", policy: "skip-step" },
        { step: 2, event: "restart" },
      ],
    })
    // 复位后：下一拍能量已可满（本用例仍给 0）⇒ 仍然先看 payoff（skip-step 再滑）而不是死住
    const d2 = await actWith(io, 0, 8)
    const e2 = actionEntries(d2.trace)[1]
    expect(e2.matchedRule).toMatchObject({ scope: "script", scriptStep: 1 })
  })

  it("出口③（让位冻结）：能量没满 + 骰子不够 ⇒ 充能步 checkpoint 失败 ⇒ fallback-to-rules，游标冻结在 step 1", async () => {
    const io = ioOf(skeletonPlan())
    const d1 = await actWith(io, 0, 2) // 2 骰 < 3 ⇒ dice.total >= 3 不成立
    expect(d1.chosen).toBe(1) // 局部 declareEnd 接管
    const e1 = actionEntries(d1.trace)[0]
    expect(e1.matchedRule).toMatchObject({ scope: "global", priority: 50 })
    // 同拍两个事件：payoff 的 checkpoint 失败（skip-step，把游标推到充能步）+ 充能步失败（fallback-to-rules）
    expect(e1.script).toEqual({
      intent: "line",
      step: 1,
      event: "checkpoint_fail",
      policy: "fallback-to-rules",
      id: "charge",
      events: [
        { step: 0, event: "checkpoint_fail", policy: "skip-step" },
        { step: 1, event: "checkpoint_fail", policy: "fallback-to-rules" },
      ],
    })
    // "冻结" = **不消费任何步**：本拍没有步被压入链头 ⇒ skip-step 的游标推进不提交
    // ⇒ 下一拍从游标 0 重新走整条线（payoff 的闸再看一次：能量一旦满了就立刻爆发），
    // 而不是死在同一子步上、也不会作废脚本。
    const d2 = await actWith(io, 0, 2)
    const e2 = actionEntries(d2.trace)[1]
    expect(e2.script).toEqual(e1.script)
    expect(e2.matchedRule).toMatchObject({ scope: "global", priority: 50 })
    // 游标确实没有前进：第三步仍然是同一条两事件序列（整条线每拍重试）
    const d3 = await actWith(io, 0, 2)
    expect(actionEntries(d3.trace)[2].script).toEqual(e1.script)
  })
})
