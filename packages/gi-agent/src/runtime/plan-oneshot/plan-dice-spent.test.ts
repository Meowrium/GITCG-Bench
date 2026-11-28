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
 * L1-9 收尾批（2026-10-10）「budget 闸的回放建模」验收测试
 * （`output/attribution-testdata/_audit-infra/L1-EXECUTION-REPORT.md` 遗留事项 ④）：
 *
 * ① **trace 增记**：action 决策点的 `chosen.diceSpent` 恒落键（增量可选键，含 0）——
 *    口径 = 执行期 `netDiceSpendOf`（非调和动作的 `usedDice.length`；**调和记 0**、
 *    `declareEnd` 记 0）；**未声明 `budget` 段的计划同样落键**（它是 `chosen` 的通用读数，
 *    不是 budget 专属）；opening 三节 / selectCard 的 `chosen` 形状**逐字节不变**。
 * ② **回放重建**：`plan-replay.ts` 的 `counterSnapshotsOf` 按游戏内回合键（`round:turn`）
 *    累加 `chosenAction.diceSpent` ⇒ `self.diceSpentThisTurn` 在静态回放里按**真值**求值；
 *    **旧语料无该键 ⇒ 0 下界、逐字节不变**；**回合键变化归零**（与执行期 `notify()` 同址）。
 *    **归零点必须显式化**：执行期复位键会被**对手行动窗口**翻走再翻回 ⇒ 前后两点的键可能
 *    逐字相同（隐藏窗口切换）⇒ 另落 `chosen.diceSpentReset`（增量可选键，仅"计数非 0 时被
 *    清零"才落；实测 3 局 82 点：只按键变化 62.2% 逐点相等、偏差方向 = 上界，加本键 100%）。
 * ③ **执行期 ↔ 静态回放同事件序一致**：真 trace → `loadReplayCorpus` → `replayPlan`，
 *    逐点比较"命中的规则优先级"（形制参照 L1-10 的 `plan-thisgame-counters.test.ts`）——
 *    把 `chosen.diceSpent` 从语料里剥掉（= 改进前的旧格式）后回放**必然分叉**（读 0 下界），
 *    这正是本批修掉的缺口。
 */

import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, PbDiceType, createRpcRequest } from "@gi-tcg/typings"
import { PlanPlayerIO } from "./plan-player-io.js"
import { PlanTraceCollector, type PlanTraceFile } from "./trace.js"
import type { PbViewState } from "./fields.js"
import {
  loadReplayCorpus, replayPlan, replayPlanWhenTrueRefs, sideFileNames, type ReplayCorpus,
} from "./plan-replay.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"

const data = getData(CURRENT_VERSION)
const DECK = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const deck = DEFAULT_ASSETS_MANAGER.decode(DECK) as DeckConfig
/** 驱动牌（牌表内真实 defId；本批不读卡面，仅用于 `handCard` 形态） */
const CARD = deck.cards[0]

// ── 合成 fixture（与 plan-thisgame-counters.test.ts 同形制，只把"骰耗"参数化）────

function viewState(opts: { round?: number; turn?: number } = {}): PbViewState {
  const mk = (definitionId: number, id: number) => ({
    id, definitionId, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, defeated: false, entity: [],
  })
  return {
    roundNumber: opts.round ?? 1,
    currentTurn: opts.turn ?? 0,
    player: [
      {
        activeCharacterId: 11,
        character: [mk(deck.characters[0], 11), mk(deck.characters[1], 12), mk(deck.characters[2], 13)],
        dice: [8, 8, 3, 3, 3, 3, 3, 3],
        handCard: [{ id: -1, definitionId: CARD }],
        summon: [], support: [], pileCard: [], declaredEnd: false,
      },
      {
        activeCharacterId: 21,
        character: [mk(deck.characters[0], 21)],
        dice: [], handCard: [], summon: [], support: [], pileCard: [], declaredEnd: false,
      },
    ],
  } as unknown as PbViewState
}

type SyntheticCase = "useSkill" | "declareEnd" | "elementalTuning"

/**
 * 候选（`autoSelectedDice` = 该候选回给引擎、被引擎逐枚扣减的那一份 ⇒ 直接控制"这一拍
 * 净花几枚骰子"；调和**故意**带上 1 枚骰子以钉住"调和记 0"这条口径）。
 */
const candidateOf = (c: SyntheticCase, opt: { skillDice?: number } = {}) => ({
  action: c === "useSkill"
    ? { $case: "useSkill" as const, value: { skillDefinitionId: 11041, targetIds: [] as number[] } }
    : c === "elementalTuning"
      ? { $case: "elementalTuning" as const, value: { removedCardId: -1, targetDice: PbDiceType.OMNI } }
      : { $case: "declareEnd" as const, value: {} },
  preview: [],
  requiredCost: [],
  autoSelectedDice: c === "useSkill"
    ? Array.from({ length: opt.skillDice ?? 0 }, () => PbDiceType.OMNI)
    : c === "elementalTuning"
      ? [PbDiceType.OMNI]
      : [],
  validity: ActionValidity.VALID,
  isFast: false,
})

function makePlan(rules: DecisionRuleV1[]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "l19replay001",
    parentPlanId: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    author: "test",
    context: { deckCode: DECK, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
  }
}

const ioOf = (plan: GamePlanV1, opts: { traceSignatures?: "full" | "lean" } = {}) => new PlanPlayerIO({
  side: 0,
  plan,
  gameData: data,
  // `traceSignatures` 是 **options 级**开关（条目剥签名）；meta 级的同名键负责文件级标记
  // （batch-runner 两处都设，见 batch-runner.ts 的 lean 接线）
  ...(opts.traceSignatures !== undefined ? { traceSignatures: opts.traceSignatures } : {}),
  trace: {
    planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline",
    ...(opts.traceSignatures !== undefined ? { traceSignatures: opts.traceSignatures } : {}),
  },
})

/** 探针（读 `self.diceSpentThisTurn`）+ 驱动（出手，每拍 2 骰） */
const PROBE = 1
const DRIVE = 2
const diceProbePlan = (threshold: number): GamePlanV1 => makePlan([
  { priority: PROBE, when: [{ field: "self.diceSpentThisTurn", op: ">=", value: threshold }], then: { action_case: "declareEnd" }, reason: "本回合已花骰数到阈值 ⇒ 收尾" },
  { priority: DRIVE, then: { action_case: "useSkill" }, reason: "正常出手" },
])

/** 同回合内连打四拍（第 3 拍起 spend=4），再换回合键打一拍 ⇒ 计数必须归零 */
const LEG_STEPS = [
  { name: "t1-1", state: viewState(), expect: DRIVE, spent: 2 },
  { name: "t1-2", state: viewState(), expect: DRIVE, spent: 2 },
  { name: "t1-3", state: viewState(), expect: PROBE, spent: 0 },
  { name: "t1-4", state: viewState(), expect: PROBE, spent: 0 },
  { name: "t2-1", state: viewState({ round: 2 }), expect: DRIVE, spent: 2 },
] as const

/**
 * 执行期跑一条腿（每拍：一次 notify + 一次 action rpc），返回逐拍命中的优先级、
 * 逐拍 `autoSelectedDice` 枚数（= 该拍的期望净支出）与真 trace。
 */
async function runLeg(plan: GamePlanV1, steps: readonly { state: PbViewState }[], skillDice = 2): Promise<{
  fired: number[]
  trace: PlanTraceFile
}> {
  const io = ioOf(plan)
  const fired: number[] = []
  for (const step of steps) {
    io.notify({ state: step.state } as never)
    const resp = await io.rpc(createRpcRequest("action", {
      action: [
        candidateOf("useSkill", { skillDice }),
        candidateOf("declareEnd"),
        candidateOf("elementalTuning"),
      ] as never[],
    }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    fired.push(resp.response.value.chosenActionIndex === 0 ? DRIVE : PROBE)
  }
  return { fired, trace: io.getTraceFile() }
}

/** 把真 trace 写成单局 fixture 目录后装载回放语料（可选：剥掉 `chosen.diceSpent` = 旧格式） */
async function corpusOfTrace(
  trace: PlanTraceFile,
  opts: { stripDiceSpent?: boolean } = {},
): Promise<{ corpus: ReplayCorpus; cleanup: () => void }> {
  const runDir = mkdtempSync(join(tmpdir(), "plan-dicespent-"))
  const gameDir = join(runDir, "game-0001")
  mkdirSync(gameDir, { recursive: true })
  const onDisk: PlanTraceFile = opts.stripDiceSpent === true
    ? {
      ...trace,
      entries: trace.entries.map((e) => (e.chosen === null || e.chosen === undefined
        ? e
        : { ...e, chosen: (() => { const { diceSpent: _drop, ...rest } = e.chosen!; return rest })() })),
    }
    : trace
  writeFileSync(join(gameDir, sideFileNames(0).traceName), JSON.stringify(onDisk), "utf-8")
  const corpus = await loadReplayCorpus(runDir, 0)
  return { corpus, cleanup: () => rmSync(runDir, { recursive: true, force: true }) }
}

const actionEntriesOf = (trace: PlanTraceFile) => trace.entries.filter((e) => e.method === "action")

// ── ① trace 增记：chosen.diceSpent 落键 ─────────────────────────────────

describe("L1-9 收尾：`chosen.diceSpent` 落键", () => {
  it("逐拍落键（2 / 2 / 0 / 0 / 2），declareEnd 记 0，**未声明 budget 段同样落键**", async () => {
    const plan = diceProbePlan(4) // 注意：本计划**不声明** `budget` 段
    const { fired, trace } = await runLeg(plan, LEG_STEPS)
    expect(fired).toEqual(LEG_STEPS.map((s) => s.expect))
    expect(actionEntriesOf(trace).map((e) => e.chosen?.diceSpent)).toEqual(LEG_STEPS.map((s) => s.spent))
    // `diceSpentReset` 只在"计数非 0 时被回合切换清零"的那一拍落键（第 5 拍 = 换回合）
    expect(actionEntriesOf(trace).map((e) => e.chosen?.diceSpentReset))
      .toEqual([undefined, undefined, undefined, undefined, true])
    // 通用读数：与 budget 无关（未声明 budget ⇒ 无 budget 读数键，但 diceSpent 照落）
    for (const e of actionEntriesOf(trace)) {
      expect(e).not.toHaveProperty("budget")
      expect(e.chosen).toHaveProperty("diceSpent")
    }
  })

  it("调和记 0（候选自带 1 枚骰子也不计）；useSkill 记 `usedDice.length`", async () => {
    const plan = makePlan([
      { priority: 1, when: [{ field: "self.tuningsThisGame", op: ">=", value: 1 }], then: { action_case: "useSkill" }, reason: "调和过就出手" },
      { priority: 2, then: { action_case: "elementalTuning" }, reason: "先调和" },
    ])
    const io = ioOf(plan)
    io.notify({ state: viewState() } as never)
    // 第一拍：调和（候选自带 1 枚骰子 ⇒ 引擎面净 0）
    let resp = await io.rpc(createRpcRequest("action", {
      action: [candidateOf("useSkill", { skillDice: 2 }), candidateOf("elementalTuning"), candidateOf("declareEnd")] as never[],
    }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(1)
    io.notify({ state: viewState() } as never)
    // 第二拍：出手（2 骰）
    resp = await io.rpc(createRpcRequest("action", {
      action: [candidateOf("useSkill", { skillDice: 2 }), candidateOf("elementalTuning"), candidateOf("declareEnd")] as never[],
    }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(0)
    expect(actionEntriesOf(io.getTraceFile()).map((e) => e.chosen?.diceSpent)).toEqual([0, 2])
  })

  it("兜底路径（fallback）同口径落键（净支出 = 兜底选中动作的 usedDice 枚数）", async () => {
    // 规则 when 恒假 ⇒ 走 fallback；`conservative` 第一腿找 declareEnd（本 slate 刻意不含它）
    // ⇒ 第二腿按 requirement count 排序取首个（useSkill，3 骰）
    const plan = makePlan([{ priority: 1, when: [{ field: "plan.flag.never_set", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "永不命中" }])
    const io = ioOf(plan)
    io.notify({ state: viewState() } as never)
    const resp = await io.rpc(createRpcRequest("action", {
      action: [candidateOf("useSkill", { skillDice: 3 }), candidateOf("elementalTuning")] as never[],
    }))
    expect(resp.response?.$case).toBe("action")
    const entries = actionEntriesOf(io.getTraceFile())
    expect(entries).toHaveLength(1)
    expect(entries[0].fallbackUsed).toBe(true)
    expect(entries[0].chosen?.actionCase).toBe("useSkill")
    expect(entries[0].chosen?.diceSpent).toBe(3)
  })

  it("opening 三节 / selectCard 的 `chosen` 形状不变（不落 `diceSpent`）", async () => {
    const plan = makePlan([{ priority: 1, then: { action_case: "useSkill" }, reason: "t" }])
    const io = ioOf(plan)
    const state = viewState()
    io.notify({ state } as never)
    const openResp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    expect(openResp.response?.$case).toBe("chooseActive")
    const mulliganResp = await io.rpc(createRpcRequest("switchHands", { handCardDefinitionIds: [CARD], handCardEntityIds: [-1] }))
    expect(mulliganResp.response?.$case).toBe("switchHands")
    const rerollResp = await io.rpc(createRpcRequest("rerollDice", {}))
    expect(rerollResp.response?.$case).toBe("rerollDice")
    for (const e of io.getTraceFile().entries) {
      if (e.method === "action") continue
      // opening / selectCard 条目的 chosen 不带该键（旧形状逐字节不变）
      if (e.chosen !== null && e.chosen !== undefined) expect(e.chosen).not.toHaveProperty("diceSpent")
    }
  })

  it("lean trace（`traceSignatures: \"lean\"`）不剥 `chosen.diceSpent`", async () => {
    const plan = makePlan([{ priority: 1, then: { action_case: "useSkill" }, reason: "t" }])
    const io = ioOf(plan, { traceSignatures: "lean" })
    io.notify({ state: viewState() } as never)
    await io.rpc(createRpcRequest("action", {
      action: [candidateOf("useSkill", { skillDice: 2 }), candidateOf("declareEnd")] as never[],
    }))
    const trace = io.getTraceFile()
    expect(trace.traceSignatures).toBe("lean")
    const entry = actionEntriesOf(trace)[0]
    expect(entry.stateSignature).toBeUndefined()   // lean 只剥签名
    expect(entry.sigHash).toBeDefined()
    expect(entry.chosen?.diceSpent).toBe(2)        // 计数键照常落盘
  })

  it("collector 层（不经过 PlanPlayerIO）也原样透传该键", () => {
    const collector = new PlanTraceCollector(
      { planId: "x", parentPlanId: null, side: 0, opponentPolicy: "baseline", traceSignatures: "lean" },
    )
    collector.add({
      round: 1, turn: 0, method: "action", phaseId: null, candidateCount: 2,
      matchedRule: null, fallbackUsed: false, chosen: { actionCase: "useSkill", skillDefId: 11041, diceSpent: 3 },
      notes: [],
    })
    const trace = collector.finalize("unfinished", 1)
    expect(trace.entries[0].chosen?.diceSpent).toBe(3)
  })
})

// ── ②③ 回放重建 + 执行期↔回放同事件序一致 ──────────────────────────────

describe("L1-9 收尾：回放重建 `self.diceSpentThisTurn`", () => {
  it("新语料（含 `chosen.diceSpent`）⇒ 回放与执行期逐点同判定（含换回合归零）", async () => {
    const plan = diceProbePlan(4)
    const { fired, trace } = await runLeg(plan, LEG_STEPS)
    const { corpus, cleanup } = await corpusOfTrace(trace)
    try {
      expect(corpus.points).toHaveLength(LEG_STEPS.length)
      const result = replayPlan(plan, corpus, data)
      const replayed = result.pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop())))
      expect(replayed).toEqual(fired)
      // 第五拍（换回合键）必须归零 ⇒ 命中驱动规则而不是探针
      expect(replayed[4]).toBe(DRIVE)
      expect(replayed).toEqual(LEG_STEPS.map((s) => s.expect))
      expect(replayPlanWhenTrueRefs(plan, corpus, data).has(`global:${PROBE}`)).toBe(true)
    } finally {
      cleanup()
    }
  })

  it("旧语料（剥掉该键 = 改进前格式）⇒ 读 0 下界，回放与执行期**分叉**（缺口本身）", async () => {
    const plan = diceProbePlan(4)
    const { fired, trace } = await runLeg(plan, LEG_STEPS)
    const { corpus, cleanup } = await corpusOfTrace(trace, { stripDiceSpent: true })
    try {
      const result = replayPlan(plan, corpus, data)
      const replayed = result.pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop())))
      // 探针恒不命中（回放读 0）⇒ 与执行期分叉：这正是本批修掉的缺口
      expect(replayed).toEqual([DRIVE, DRIVE, DRIVE, DRIVE, DRIVE])
      expect(replayed).not.toEqual(fired)
      expect(replayPlanWhenTrueRefs(plan, corpus, data).has(`global:${PROBE}`)).toBe(false)
      expect(result.perRule[`global:${PROBE}`]).toBeUndefined()
    } finally {
      cleanup()
    }
  })

  it("旧语料下界 + 零扰动：不引用该字段的计划，带键/无键两语料读数逐字节相同", async () => {
    const plan = makePlan([{ priority: 1, when: [{ field: "hand.count", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, reason: "不引用骰计" }])
    const { trace } = await runLeg(diceProbePlan(4), LEG_STEPS)
    const withKeys = await corpusOfTrace(trace)
    const withoutKeys = await corpusOfTrace(trace, { stripDiceSpent: true })
    try {
      expect(JSON.stringify(replayPlan(plan, withKeys.corpus, data)))
        .toBe(JSON.stringify(replayPlan(plan, withoutKeys.corpus, data)))
    } finally {
      withKeys.cleanup()
      withoutKeys.cleanup()
    }
  })

  it("手写语料：逐点错峰累加（0/2/4），`== N` / `>= N` 都可判", () => {
    const plan = makePlan([
      { priority: 1, when: [{ field: "self.diceSpentThisTurn", op: "==", value: 2 }], then: { action_case: "declareEnd" }, reason: "恰好 2" },
      { priority: 2, when: [{ field: "self.diceSpentThisTurn", op: ">=", value: 4 }], then: { action_case: "declareEnd" }, reason: "至少 4" },
      { priority: 3, then: { action_case: "useSkill" }, reason: "出手" },
    ])
    const point = (seq: number, diceSpent?: number, round = 1) => ({
      game: "game-0001", seq, round, turn: 0, state: viewState({ round }),
      traceRule: null as string | null,
      ...(diceSpent !== undefined ? { chosenAction: { actionCase: "useSkill", skillDefId: 11041, diceSpent } } : {}),
    })
    const corpus: ReplayCorpus = {
      side: 0, gameCount: 1, hasEval: false,
      // 点 1 求值前 spend=0；点 2 前 =2；点 3 前 =4；点 4 换回合键 ⇒ 归零
      points: [point(0, 2), point(1, 2), point(2, 2), point(3, 2, 2)],
    }
    const keys = replayPlan(plan, corpus, data).pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop())))
    expect(keys).toEqual([3, 1, 2, 3])
    // 无键（旧语料）⇒ 全 0 下界 ⇒ 恒命中驱动规则
    const legacy: ReplayCorpus = { ...corpus, points: corpus.points.map(({ chosenAction: _drop, ...p }) => p) }
    expect(replayPlan(plan, legacy, data).pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop()))))
      .toEqual([3, 3, 3, 3])
  })

  it("隐藏对手窗口（`diceSpentReset: true`，同 `round:turn` 键）⇒ 显式归零，不误累加", () => {
    // 执行期复位键是 `${round}:${currentTurn}`：对手行动窗口会把它翻走再翻回，而两次本侧
    // 决策点在 trace 里键逐字相同 ⇒ 只按键变化归零会把两个窗口的花费加在一起（上界偏差）。
    const plan = makePlan([
      { priority: 1, when: [{ field: "self.diceSpentThisTurn", op: "==", value: 0 }], then: { action_case: "declareEnd" }, reason: "窗口首拍" },
      { priority: 2, when: [{ field: "self.diceSpentThisTurn", op: ">=", value: 2 }], then: { action_case: "declareEnd" }, reason: "已花过 2" },
      { priority: 3, then: { action_case: "useSkill" }, reason: "出手" },
    ])
    const point = (seq: number, diceSpent: number, reset?: true) => ({
      game: "game-0001", seq, round: 1, turn: 0, state: viewState(),
      traceRule: null as string | null,
      chosenAction: {
        actionCase: "useSkill", skillDefId: 11041, diceSpent,
        ...(reset === true ? { diceSpentReset: true as const } : {}),
      },
    })
    // 点 0/1 同窗口（spend 0 → 2）；点 2 带显式归零 ⇒ 读 0（不是 4）
    const keysOf = (points: ReturnType<typeof point>[]) =>
      replayPlan(plan, { side: 0, gameCount: 1, hasEval: false, points }, data)
        .pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop())))
    expect(keysOf([point(0, 2), point(1, 2), point(2, 2, true)])).toEqual([1, 2, 1])
    // 缺该键（本批中间态语料）⇒ 退化为按键变化归零 ⇒ 第三点读到 4（上界偏差，方向钉扎）
    expect(keysOf([point(0, 2), point(1, 2), point(2, 2)])).toEqual([1, 2, 2])
  })
})
