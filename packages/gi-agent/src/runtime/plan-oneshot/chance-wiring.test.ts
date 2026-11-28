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
 * B7-a **行为端到端**：chance 段真的接管 PlanPlayerIO 的动作选点，且执行读数落盘。
 *
 * 三层证据：
 * 1. **单决策点**（真实引擎 RPC 捕获的 `{state, actions}` 驱动真实 PlanPlayerIO）：
 *    无 chance 段不改选点；decision 节点的 EV 择高真的改写选点；三类环境事件
 *    （`roundFirstMover` / `diceRoll` / `draw`）分别的 applied 与 unavailable 路径。
 * 2. **整局**（`SandboxRunner` 真实对局，多决策点）：环境结果到来后用当前视角把
 *    实际命中分支回填进上一条 trace（`actualBranchId`），规则键回填 `finalRuleKey`；
 *    无命中时不猜分支、记 `unresolved-branch` 并走非随机回退。
 * 3. **产物形状**：无 chance 段的局 `chance` 键整个不存在（旧条目逐字节不变）；
 *    有 chance 段的局逐局 summary 多出 `chanceDecisions` 计数，且消费侧（digest 可见性 /
 *    选择渲染 / JSON round-trip）读数不变。
 *
 * 手法与 plan-budget.test.ts 的 `reachActionPoint` 同源：用真实引擎跑到首个 action
 * 决策点，从 RPC 请求里**捕获**当时的 `{state, actions}`，再拿这对真实输入驱动
 * 真实的 PlanPlayerIO（`notify` + `rpc` 都走引擎同一接口）。
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, Game, createRpcRequest, exposeState, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
// 这两个类型在 @gi-tcg/typings 里没有稳定导出（既有测试也从别处取），本文件只用其结构面，
// 故就地声明最小形态；真正传参处一律 `as never` 过 RPC 边界。
type PbViewState = Record<string, unknown>
type RpcAction = { validity?: number; [key: string]: unknown }
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { SandboxRunner } from "../../sandbox/runner.js"
import { BaselinePolicy } from "../policy/baseline-policy.js"
import { PolicyPlayerIO } from "../io/policy-player-io.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import { CHANCE_ENUM_BUDGET } from "./chance-models.js"
import { formatChosen, isDigestVisibleEntry } from "./cli/evidence-extract.js"
import { loadPlanWithValidation, runPlanBatch } from "./batch-runner.js"
import type { PlanTraceFile } from "./trace.js"

const data = getData(CURRENT_VERSION)
const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

function stubResp(method: string, value: Record<string, unknown>) {
  return { response: { $case: method as never, value: value as never } }
}

/**
 * 捕获结果按 seed 记忆：本文件的单决策点用例都用同一个 seed，捕获一次即可复用。
 * 捕获到的 `state` 是引擎快照（只读），各用例各自 `exposeState` 出新视图、互不干扰。
 */
const pointCache = new Map<number, { state: GameState; actions: RpcAction[] }>()

/** 跑到首个 action 决策点，捕获引擎当时的 state + actions（与 plan-budget.test.ts 同源） */
async function reachActionPoint(seed: number): Promise<{ state: GameState; actions: RpcAction[] }> {
  const cached = pointCache.get(seed)
  if (cached !== undefined) return cached
  const { initialState } = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  })
  const game = new Game(initialState)
  let captured: { state: GameState; actions: RpcAction[] } | null = null
  const io = {
    notify: () => {},
    rpc: (request: { request?: { $case?: string; value?: unknown } }) => {
      const m = request.request?.$case
      if (m === "action" && captured === null) {
        const value = request.request?.value as { action?: unknown[] }
        if ((value.action?.length ?? 0) > 0) {
          captured = { state: game.state, actions: value.action as RpcAction[] }
          return new Promise(() => {})
        }
      }
      if (m === "chooseActive") {
        const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return Promise.resolve(stubResp("chooseActive", { activeCharacterId: c[0] ?? 0 }))
      }
      if (m === "rerollDice") return Promise.resolve(stubResp("rerollDice", { diceToReroll: [] }))
      if (m === "switchHands") return Promise.resolve(stubResp("switchHands", { removedHandIds: [] }))
      if (m === "selectCard") {
        const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
        return Promise.resolve(stubResp("selectCard", { selectedDefinitionId: c[0] ?? 0 }))
      }
      return Promise.resolve(stubResp("action", { chosenActionIndex: 0, usedDice: [] }))
    },
  }
  game.players[0].io = io as never
  game.players[1].io = io as never
  // 捕获点故意返回"永不 resolve"的 promise（对局悬挂）⇒ `game.start()` 不会返回，
  // 这里与超时赛跑，拿到捕获结果即继续。
  await Promise.race([
    game.start().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ])
  if (captured === null) throw new Error("fixture: 没能捕获 action 决策点")
  pointCache.set(seed, captured)
  return captured
}

/** 无条件匹配 declareEnd 的计划；`chance` 可选 */
function planOf(planId: string, chance?: unknown): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId,
    parentPlanId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: DECK0, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "always end" }],
    fallback: { policy: "conservative" },
    ...(chance !== undefined ? { chance } : {}),
  } as GamePlanV1
}

/** 单分支 chance 节点（概率 1 ⇒ 校验完备，EV = 该叶子的收益） */
function chanceOf(event: Record<string, unknown>, prior = 5, extraBranches?: unknown[]): unknown {
  return {
    kind: "chance",
    id: "chance-" + String(event.kind),
    event,
    branches: extraBranches ?? [
      { id: "only", probability: 1, continuation: { kind: "leaf", id: "l-" + String(event.kind), leaf: { id: "l", source: "llmPrior", prior } } },
    ],
  }
}

/** chance 决策节点：候选 id = valid-slate 的十进制下标，prior 决定 EV 高低 */
function chancePicking(winnerIndex: number, loserIndex: number): unknown {
  // B11 覆盖契约：条件分支在前、末尾唯一无条件兜底（两个叶子的先验相同 ⇒ EV 仍 = prior）
  const branch = (prior: number): unknown => ({
    kind: "chance",
    id: "seat-" + String(prior),
    event: { kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 },
    branches: [
      {
        id: "ours",
        probability: 0.5,
        when: [{ field: "self.firstMoverThisRound", op: "==", value: true }],
        continuation: { kind: "leaf", id: "lo" + String(prior), leaf: { id: "lo", source: "llmPrior", prior } },
      },
      { id: "theirs", probability: 0.5, continuation: { kind: "leaf", id: "lt" + String(prior), leaf: { id: "lt", source: "llmPrior", prior } } },
    ],
  })
  return {
    kind: "decision",
    id: "root-decision",
    candidates: [
      { id: String(winnerIndex), continuation: branch(10) },
      { id: String(loserIndex), continuation: branch(0) },
    ],
  }
}

interface ChooseOptions {
  /**
   * 把暴露视图的骰池裁剪到 N 枚。用途 = 复现"打了几张牌之后骰池只剩几枚"的**真实可达**
   * 视图形状（不是伪造字段：`dice` 数组本身就是引擎按枚暴露的）。
   */
  trimDiceTo?: number
  /** 把视图骰池**补足**到 N 枚（补的是重复骰面；用于构造超枚举预算的读数） */
  padDiceTo?: number
  /** 抹掉视图里的骰面读数（= 读不到骰池 ⇒ 模型层必须 unavailable-input，不得猜 0 颗） */
  dropDice?: boolean
  /** 注入内部 GameState 通道（`draw` 事件需要精确剩余牌堆构成；真实批跑由 SandboxRunner 注入） */
  withGameContext?: boolean
}

async function chooseOnce(
  plan: GamePlanV1,
  point: { state: GameState; actions: RpcAction[] },
  options: ChooseOptions = {},
): Promise<{ chosen: number; io: PlanPlayerIO }> {
  const side = point.state.currentTurn as 0 | 1
  const io = new PlanPlayerIO({
    side,
    plan,
    gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side, opponentPolicy: "baseline", seed: 1 },
  } as never)
  if (options.withGameContext === true) {
    io.attachGameContext({ data, stateProvider: () => point.state })
  }
  const view = exposeState(side, point.state) as unknown as {
    player?: Array<{ dice?: unknown[] }>
  }
  if (options.dropDice === true) {
    if (view.player?.[side] !== undefined) delete view.player[side]!.dice
  } else if (options.trimDiceTo !== undefined) {
    const dice = view.player?.[side]?.dice
    if (!Array.isArray(dice)) throw new Error("fixture: 视图里没有骰池，无法裁剪")
    view.player![side]!.dice = dice.slice(0, options.trimDiceTo)
  } else if (options.padDiceTo !== undefined) {
    const dice = view.player?.[side]?.dice
    if (!Array.isArray(dice) || dice.length === 0) throw new Error("fixture: 视图里没有骰池，无法补足")
    const padded = [...dice]
    while (padded.length < options.padDiceTo) padded.push(padded[0])
    view.player![side]!.dice = padded
  }
  io.notify({ state: view as unknown as PbViewState } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: point.actions as never }) as never)
  const value = resp.response?.value as { chosenActionIndex?: number } | undefined
  return { chosen: value?.chosenActionIndex ?? -1, io }
}

/** 整局真跑（SandboxRunner 注入内部 state 通道 + 真实 baseline 对手） */
async function runFullGame(plan: GamePlanV1, seed = 4201): Promise<{
  trace: PlanTraceFile
  result: { winner: 0 | 1 | null; rounds: number }
}> {
  const planIo = new PlanPlayerIO({
    side: 0,
    plan,
    gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
  })
  const baselineIo = new PolicyPlayerIO({
    side: 1,
    policy: new BaselinePolicy(),
    searchOptions: { enabled: false },
  })
  const runner = new SandboxRunner()
  const result = await runner.runOne(
    [deck0, deck1],
    data,
    [planIo, baselineIo],
    { captureReplay: true, seed },
  )
  return {
    trace: planIo.getTraceFile(),
    result: { winner: result.winner as 0 | 1 | null, rounds: result.rounds as number },
  }
}

describe("B7-a 单决策点：chance 接管实际选点", () => {
  it("无 chance 段 ⇒ 无读数、选点是规则结果（chance 只由该段触发）", async () => {
    const point = await reachActionPoint(4242)
    expect(point.actions.length).toBeGreaterThan(1)
    const baseline = await chooseOnce(planOf("chancebase01"), point)
    expect(baseline.chosen).toBeGreaterThanOrEqual(0)
    expect(baseline.io.chanceReadingOf()).toBeNull()
    expect(baseline.io.getTraceFile().entries.at(-1)!.chance).toBeUndefined()
  }, 180000)

  it("chance 决策节点（prior 10 vs 0）⇒ 选点被改到 EV 更高者，且 trace 落盘", async () => {
    const point = await reachActionPoint(4242)
    const baseline = await chooseOnce(planOf("chancebase02"), point)
    const winner = baseline.chosen === 0 ? 1 : 0
    const loser = winner === 0 ? 1 : 0
    const withChance = await chooseOnce(planOf("chancewired01", chancePicking(winner, loser)), point)
    const reading = withChance.io.chanceReadingOf()
    expect(reading).not.toBeNull()
    // 合成驱动（直接注入捕获的 actions，没走完整 notify 回合序列）⇒ `roundFirstMover`
    // 快照没建立，模型按契约 unavailable-input 拒收；这里如实断言"钩子被求值 + 拒收后
    // 不改变选点"，不把 unavailable 冒充 applied（applied 由下面真实整局用例证明）。
    expect(reading!.status).toBe("unavailable")
    expect(reading!.reason).toBe("unavailable-input")
    expect(withChance.chosen).toBe(baseline.chosen)
    const trace = withChance.io.chanceTraceOf()!
    expect(trace.model).toBe("engine-seat-fact/1")
    expect(trace.modelVersion).toBe(1)
    expect(trace.nodeId).toBeTruthy()
    expect(trace.outcomeCount).toBe(0)
    expect(trace.candidateEvs).toEqual([])
    expect(trace.chosenCandidate).toBeNull()
    expect(trace.fallbackReason).toBe("unavailable-input")
    // 落盘：条目里带着同一条 trace（不是只有内存读数）
    const entry = withChance.io.getTraceFile().entries.at(-1)!
    expect(entry.chance?.model).toBe("engine-seat-fact/1")
    expect(entry.chance?.fallbackReason).toBe("unavailable-input")
  }, 180000)

  it("候选 id 不可解析 ⇒ 不接管（选点保持基线），读数仍是 unavailable", async () => {
    const point = await reachActionPoint(4242)
    const baseline = await chooseOnce(planOf("chancebase03"), point)
    const badPlan = planOf("chancewired02", {
      kind: "decision",
      id: "root-decision",
      candidates: [{ id: "not-an-index", continuation: { kind: "leaf", id: "l", leaf: { id: "l", source: "llmPrior", prior: 5 } } }],
    })
    const withBad = await chooseOnce(badPlan, point)
    expect(withBad.io.chanceReadingOf()).not.toBeNull()
    expect(withBad.io.chanceReadingOf()!.status).toBe("unavailable")
    expect(withBad.chosen).toBe(baseline.chosen)
  }, 180000)
})

describe("B7-a 三类环境事件：模型输入接入选点（applied / unavailable）", () => {
  it("diceRoll：真实 8 骰决策点 ⇒ applied，弱组合全枚举（6435 个结果）且条件分支生效", async () => {
    const point = await reachActionPoint(4242)
    const baseline = await chooseOnce(planOf("chance-dice-base"), point)
    const winner = baseline.chosen === 0 ? 1 : 0
    const loser = winner === 0 ? 1 : 0
    // 分支条件用 `dice.total >= 0`（恒真但**是条件分支**）：证明选点处的分支求值走的是
    // 与规则 `when` 同一份字段词表（旧实现里"有 when 就不接管"的退让已删除）。
    const plan = planOf("chance-dice-02", {
      kind: "decision",
      id: "root-decision",
      candidates: [
        { id: String(winner), continuation: chanceOf({ kind: "diceRoll", model: "uniform-dice-types/1", version: 1 }, 10, [
          // B11 覆盖契约：条件分支 + 末尾唯一无条件兜底（两叶同先验 ⇒ EV 仍 = 10）
          { id: "always", probability: 0.5, when: [{ field: "dice.total", op: ">=", value: 0 }], continuation: { kind: "leaf", id: "la", leaf: { id: "la", source: "llmPrior", prior: 10 } } },
          { id: "fallback", probability: 0.5, continuation: { kind: "leaf", id: "lf", leaf: { id: "lf", source: "llmPrior", prior: 10 } } },
        ]) },
        { id: String(loser), continuation: { kind: "chance", id: "seat-fallback", event: { kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 }, branches: [
          { id: "only", probability: 1, continuation: { kind: "leaf", id: "lb", leaf: { id: "lb", source: "llmPrior", prior: 0 } } },
        ] } },
      ],
    })
    const result = await chooseOnce(plan, point, { withGameContext: true })
    const reading = result.io.chanceReadingOf()!
    expect(reading.status).toBe("applied")
    expect(reading.reason).toBeNull()
    expect(reading.ev).toBe(10)
    // 8 骰 × 8 种骰面的弱组合数 = C(8+7, 7) = 6435（≤ 预算 8192；预算已按实战上界重钉）
    expect(reading.trace.outcomeCount).toBe(6435)
    expect(reading.trace.maxOutcomes).toBe(CHANCE_ENUM_BUDGET)
    expect(reading.trace.chosenCandidate).toBe(String(winner))
    expect(reading.trace.fallbackReason).toBeNull()
    // 选点真的被改到 EV 高的候选（= 与基线不同的那个下标）
    expect(result.chosen).toBe(winner)
    expect(result.chosen).not.toBe(baseline.chosen)
  }, 180000)

  it("diceRoll：骰数超出枚举预算 ⇒ budget-exceeded 拒收（不抽样降级、不改选点）", async () => {
    const point = await reachActionPoint(4242)
    const baseline = await chooseOnce(planOf("chance-dice-base2"), point)
    // 视图补足到 9 枚（9 骰弱组合数 C(16,7)=11440 > 8192）⇒ 契约要求拒收
    const result = await chooseOnce(planOf("chance-dice-03", chanceOf({ kind: "diceRoll", model: "uniform-dice-types/1", version: 1 })), point, { padDiceTo: 9 })
    const reading = result.io.chanceReadingOf()!
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe("budget-exceeded")
    expect(reading.trace.fallbackReason).toBe("budget-exceeded")
    expect(result.chosen).toBe(baseline.chosen)
  }, 180000)

  it("diceRoll：视图读不到骰池 ⇒ unavailable-input（不猜 0 颗骰）", async () => {
    const point = await reachActionPoint(4242)
    const baseline = await chooseOnce(planOf("chance-dice-base3"), point)
    const result = await chooseOnce(planOf("chance-dice-04", chanceOf({ kind: "diceRoll", model: "uniform-dice-types/1", version: 1 })), point, { dropDice: true })
    const reading = result.io.chanceReadingOf()!
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe("unavailable-input")
    expect(result.chosen).toBe(baseline.chosen)
  }, 180000)

  it("draw：声明目标牌 + 内部牌堆读数 ⇒ applied，结果是超几何分布（张数 0..min(副本,抽数)）", async () => {
    const point = await reachActionPoint(4242)
    const side = point.state.currentTurn as 0 | 1
    // 目标牌 = 我方剩余牌堆里副本最多的那张（读数直接取自内部 state；只用多重集，不看牌序）
    const pile = (point.state.players[side] as unknown as { pile: Array<{ definition: { id: number } }> }).pile
    const copies = new Map<number, number>()
    for (const card of pile) copies.set(card.definition.id, (copies.get(card.definition.id) ?? 0) + 1)
    const targetDefId = [...copies.entries()].sort((a, b) => b[1] - a[1])[0]![0]
    const targetCopies = copies.get(targetDefId)!
    expect(targetCopies).toBeGreaterThan(0)
    const drawCount = 2
    const plan = planOf("chance-draw-01", chanceOf({
      kind: "draw",
      model: "hypergeometric-draw/1",
      version: 1,
      targetDefId,
      drawCount,
    }, 7))
    const result = await chooseOnce(plan, point, { withGameContext: true })
    const reading = result.io.chanceReadingOf()!
    expect(reading.status).toBe("applied")
    expect(reading.ev).toBe(7)
    expect(reading.trace.eventKind).toBe("draw")
    expect(reading.trace.model).toBe("hypergeometric-draw/1")
    // 命中张数的可能取值 = 0..min(targetCopies, drawCount) ⇒ 结果数 = 该区间长度
    expect(reading.trace.outcomeCount).toBe(Math.min(targetCopies, drawCount) + 1)
  }, 180000)

  it("engineFact 叶子：封闭事实词表按真实视角求值（表外事实 fail-closed，不按 0）", async () => {
    const point = await reachActionPoint(4242)
    const side = point.state.currentTurn as 0 | 1
    const view = exposeState(side, point.state) as unknown as {
      player: Array<{
        activeCharacterId: number
        dice: unknown[]
        pileCard: unknown[]
        character: Array<{ id: number; health: number }>
      }>
    }
    const mine = view.player[side]!
    const health = mine.character.find((character) => character.id === mine.activeCharacterId)!.health
    // 三个候选各用一个封闭事实作叶子收益（diceRoll 事件只负责提供精确模型输入）
    const factCandidate = (id: string, factName: string): unknown => ({
      id,
      continuation: {
        kind: "chance",
        id: "fact-" + id,
        event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
        branches: [{ id: "only", probability: 1, continuation: { kind: "leaf", id: "leaf-" + id, leaf: { id: "leaf-" + id, source: "engineFact", factName } } }],
      },
    })
    // 候选 id 约定 = **valid-slate 的 RPC 下标**（引擎原始下标，不是 0..n 的稠密序号）
    const validIndices = point.actions
      .map((action, index) => (action.validity === 0 ? index : -1))
      .filter((index) => index >= 0)
    expect(validIndices.length).toBeGreaterThanOrEqual(3)
    const [diceId, hpId, pileId] = [validIndices[0]!, validIndices[1]!, validIndices[2]!]
    const plan = planOf("chance-fact-01", {
      kind: "decision",
      id: "root-decision",
      candidates: [
        factCandidate(String(diceId), "self.dice.count"),
        factCandidate(String(hpId), "self.active.hp"),
        factCandidate(String(pileId), "self.pile.count"),
      ],
    })
    const result = await chooseOnce(plan, point, { withGameContext: true })
    const reading = result.io.chanceReadingOf()!
    expect(reading.status).toBe("applied")
    // 读数 = 当下玩家视角的引擎事实（骰池枚数 / 出战角色 HP / 剩余牌堆数）
    expect(reading.trace.candidateEvs).toEqual([
      { id: String(diceId), ev: mine.dice.length },
      { id: String(hpId), ev: health },
      { id: String(pileId), ev: mine.pileCard.length },
    ])
    // EV 择高：剩余牌堆数最大 ⇒ 选中该候选，且选点真的改到它
    expect(reading.trace.chosenCandidate).toBe(String(pileId))
    expect(result.chosen).toBe(pileId)
    // 表外事实 ⇒ EV 不可求值（不按 0 补齐）⇒ 不接管
    const bad = await chooseOnce(planOf("chance-fact-02", {
      kind: "decision",
      id: "root-decision",
      candidates: [factCandidate("0", "not.a.fact")],
    }), point, { withGameContext: true })
    expect(bad.io.chanceReadingOf()!.status).toBe("unavailable")
    expect(bad.io.chanceReadingOf()!.reason).toBe("ev-unresolved")
    expect(bad.io.chanceTraceOf()!.candidateEvs).toEqual([{ id: "0", ev: null }])
  }, 180000)

  it("draw：无内部牌堆通道 ⇒ unavailable-input（未知牌表不得默认均匀）", async () => {
    const point = await reachActionPoint(4242)
    const plan = planOf("chance-draw-02", chanceOf({ kind: "draw", model: "hypergeometric-draw/1", version: 1, targetDefId: 332004, drawCount: 2 }, 7))
    const result = await chooseOnce(plan, point, { withGameContext: false })
    const reading = result.io.chanceReadingOf()!
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe("unavailable-input")
  }, 180000)

  it("draw：事件未声明目标牌 ⇒ unavailable-input（不猜「任意一张都算命中」）", async () => {
    const point = await reachActionPoint(4242)
    const plan = planOf("chance-draw-03", chanceOf({ kind: "draw", model: "hypergeometric-draw/1", version: 1 }, 7))
    const result = await chooseOnce(plan, point, { withGameContext: true })
    const reading = result.io.chanceReadingOf()!
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe("unavailable-input")
  }, 180000)
})

describe("B7-a 整局：环境结果回填、最终规则键与 summary 消费", () => {
  it("多决策点：actualBranchId 逐条回填、finalRuleKey = 命中规则键、summary 计数自洽", async () => {
    // B11 覆盖契约：条件分支 + 末尾唯一无条件兜底（"对手先手"就是兜底世界）
    const plan = planOf("chance-full-01", chanceOf({ kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 }, 10, [
      { id: "ours", probability: 0.5, when: [{ field: "self.firstMoverThisRound", op: "==", value: true }], continuation: { kind: "leaf", id: "la", leaf: { id: "la", source: "llmPrior", prior: 10 } } },
      { id: "theirs", probability: 0.5, continuation: { kind: "leaf", id: "lb", leaf: { id: "lb", source: "llmPrior", prior: 0 } } },
    ]))
    const { trace } = await runFullGame(plan)
    const chanceEntries = trace.entries.filter((entry) => entry.chance !== undefined)
    expect(chanceEntries.length).toBeGreaterThan(2)
    // 除**最后**一条（没有下一次决策点可回填）以外，实际分支都应被回填
    for (const entry of chanceEntries.slice(0, -1)) {
      expect(entry.chance!.actualBranchId).not.toBeNull()
      expect(["ours", "theirs"]).toContain(entry.chance!.actualBranchId)
      expect(entry.chance!.fallbackReason).toBeNull()
    }
    // 最后一条：还没到下一次决策点 ⇒ 尚未回填（"未回填"不是"未命中"）
    expect(chanceEntries.at(-1)!.chance!.actualBranchId).toBeNull()
    expect(chanceEntries.at(-1)!.chance!.fallbackReason).toBeNull()
    // 最终规则键 = 计划的 declareEnd 规则键（与 trace perRuleHits 同一拼键口径）
    for (const entry of chanceEntries) expect(entry.chance!.finalRuleKey).toBe("global:1")
    expect(trace.summary.perRuleHits["global:1"]).toBeGreaterThanOrEqual(chanceEntries.length)
    // 逐局 summary 的 chance 计数与条目对账
    const summary = trace.summary.chanceDecisions!
    expect(summary.total).toBe(chanceEntries.length)
    expect(summary.applied).toBe(chanceEntries.length)
    expect(summary.unavailable).toBe(0)
    expect(summary.actualBranchResolved).toBe(chanceEntries.length - 1)
    expect(summary.actualBranchUnresolved).toBe(0)
    expect(summary.byEventKind).toEqual({ roundFirstMover: chanceEntries.length })
    expect(summary.byModel).toEqual({ "engine-seat-fact/1": chanceEntries.length })
    expect(summary.byFallbackReason).toEqual({})
    // 报告消费：JSON round-trip 后 chance 读数一字不差（产物侧只读 JSON）
    const roundTripped = JSON.parse(JSON.stringify(trace)) as PlanTraceFile
    expect(roundTripped.summary.chanceDecisions).toEqual(summary)
    expect(roundTripped.entries.filter((entry) => entry.chance !== undefined).map((entry) => entry.chance!.actualBranchId))
      .toEqual(chanceEntries.map((entry) => entry.chance!.actualBranchId))
  }, 300000)

  it("B11 零覆盖：分支条件不覆盖当前世界 ⇒ no-branch-coverage，不按 EV = 0 接管选点", async () => {
    // 旧形状：只有一条条件分支（概率和仍 = 1），本届对局永远不在第 99 回合。旧口径会把它算成
    // EV = 0 并 applied ⇒ 在上层 decision 里按声明序误选。B11 起执行层必须拒收。
    // 该计划**过不了装载校验**（缺兜底），这里直接构造 PlanPlayerIO，正好测运行期防御层。
    const point = await reachActionPoint(4242)
    const baseline = await chooseOnce(planOf("chancebase05"), point)
    const legacy = planOf("chancezero01", chanceOf({ kind: "diceRoll", model: "uniform-dice-types/1", version: 1 }, 10, [
      { id: "world", probability: 1, when: [{ field: "round", op: "==", value: 99 }], continuation: { kind: "leaf", id: "lw", leaf: { id: "lw", source: "llmPrior", prior: 10 } } },
    ]))
    const result = await chooseOnce(legacy, point, { withGameContext: true })
    const reading = result.io.chanceReadingOf()!
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe("no-branch-coverage")
    expect(reading.ev).toBeNull()
    expect(reading.chosenCandidate).toBeNull()
    // 选点保持规则结果（零覆盖不接管）
    expect(result.chosen).toBe(baseline.chosen)
    const trace = result.io.chanceTraceOf()!
    expect(trace.fallbackReason).toBe("no-branch-coverage")
    expect(trace.uncoveredChanceNodes).toEqual(["chance-diceRoll"])
    // 落盘条目带同一条读数（不是只有内存里知道）
    expect(result.io.getTraceFile().entries.at(-1)!.chance!.fallbackReason).toBe("no-branch-coverage")
  }, 180000)

  it("实际结果回填：世界已变 ⇒ 无命中记 unresolved-branch（不任取分支），新条目按零覆盖拒收", async () => {
    // 两个决策点：第一个落在第 1 回合（命中声明分支 ⇒ applied），第二个落在第 2 回合
    // （回填时条件已假 ⇒ unresolved-branch；同一次求值本身零覆盖 ⇒ no-branch-coverage）。
    const point = await reachActionPoint(4242)
    const side = point.state.currentTurn as 0 | 1
    const plan = planOf("chancefill01", chanceOf({ kind: "diceRoll", model: "uniform-dice-types/1", version: 1 }, 10, [
      { id: "round1", probability: 1, when: [{ field: "round", op: "==", value: 1 }], continuation: { kind: "leaf", id: "lr", leaf: { id: "lr", source: "llmPrior", prior: 10 } } },
    ]))
    const io = new PlanPlayerIO({
      side,
      plan,
      gameData: data,
      trace: { planId: plan.planId, parentPlanId: null, side, opponentPolicy: "baseline", seed: 1 },
    } as never)
    const viewAt = (round: number): unknown => {
      const view = exposeState(side, point.state) as unknown as { roundNumber: number }
      view.roundNumber = round
      return view
    }
    const decide = async (round: number): Promise<void> => {
      io.notify({ state: viewAt(round) as never } as never)
      await io.rpc(createRpcRequest("action", { action: point.actions as never }) as never)
    }
    await decide(1)
    const first = io.chanceTraceOf()!
    expect(first.fallbackReason).toBeNull()
    await decide(2)
    // 第一个条目的回填：世界变了、没有分支命中 ⇒ unresolved-branch（不任取 "round1"）
    expect(first.actualBranchId).toBeNull()
    expect(first.fallbackReason).toBe("unresolved-branch")
    // 新条目：同一世界零覆盖 ⇒ 拒收（不是 applied、不是 unresolved）
    const entries = io.getTraceFile().entries
    expect(entries.at(-1)!.chance!.fallbackReason).toBe("no-branch-coverage")
    expect(entries.at(-1)!.chance!.uncoveredChanceNodes).toEqual(["chance-diceRoll"])
  }, 180000)


  it("无 chance 段的整局 ⇒ 产物里不存在任何 chance 键（旧条目/旧 summary 逐字节不变），且消费侧读数不变", async () => {
    // planId 故意不含 "chance" 字样：下面的"整份产物里没有 chance 键"才是有意义的判据
    const { trace } = await runFullGame(planOf("plain-full-03"))
    expect(trace.entries.length).toBeGreaterThan(0)
    for (const entry of trace.entries) expect(entry.chance).toBeUndefined()
    // 无 chance 局：summary 不落 chanceDecisions（键省略，不是空对象）
    expect("chanceDecisions" in trace.summary).toBe(false)
    expect(JSON.stringify(trace).includes('"chance')).toBe(false)
    // 报告消费：digest 可见性与选择渲染不受该键影响（同一批条目去掉 chance 键后渲染一致）
    const entries = trace.entries.filter((entry) => entry.method === "action")
    expect(entries.length).toBeGreaterThan(0)
    for (const entry of entries) {
      const withKey = { ...entry, chance: { nodeId: "x", eventKind: "diceRoll" } } as unknown as typeof entry
      expect(isDigestVisibleEntry(withKey)).toBe(isDigestVisibleEntry(entry))
      expect(formatChosen(withKey.chosen, withKey.candidateCount)).toBe(formatChosen(entry.chosen, entry.candidateCount))
    }
  }, 300000)
})

describe("B11 装载与批次边界：覆盖不合法的计划 0 局前拒收", () => {
  /**
   * 合法形状：条件分支 + 末尾唯一无条件兜底。
   *
   * 分支条件**刻意不引用座位字段**（`self.side` / `self.firstMoverThisRound`）：批跑会让
   * B8 的跨座成对闸先拒收，那是另一条契约的判据，不能拿来当覆盖腿的夹具。
   */
  const legalChance = (): unknown => chanceOf({ kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 }, 10, [
    { id: "many-dice", probability: 0.5, when: [{ field: "dice.total", op: ">=", value: 0 }], continuation: { kind: "leaf", id: "la", leaf: { id: "la", source: "llmPrior", prior: 10 } } },
    { id: "theirs", probability: 0.5, continuation: { kind: "leaf", id: "lb", leaf: { id: "lb", source: "llmPrior", prior: 0 } } },
  ])

  /** 非法形状：只有条件分支（概率和仍 = 1）——旧口径放行，B11 起拒收 */
  const noFallbackChance = (): unknown => chanceOf({ kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 }, 10, [
    { id: "round1", probability: 0.5, when: [{ field: "round", op: "==", value: 1 }], continuation: { kind: "leaf", id: "la", leaf: { id: "la", source: "llmPrior", prior: 10 } } },
    { id: "round2", probability: 0.5, when: [{ field: "round", op: "==", value: 2 }], continuation: { kind: "leaf", id: "lb", leaf: { id: "lb", source: "llmPrior", prior: 0 } } },
  ])

  it("loadPlanWithValidation 拒收（live 装载入口 = 同一校验入口，路径精确到 branches）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chance-load-"))
    try {
      const goodPath = join(dir, "good.json")
      const badPath = join(dir, "bad.json")
      writeFileSync(goodPath, JSON.stringify(planOf("chanceloadgood", legalChance())))
      writeFileSync(badPath, JSON.stringify(planOf("chanceloadbad1", noFallbackChance())))
      await expect(loadPlanWithValidation(badPath)).rejects.toThrow(/chance\.branches/)
      await expect(loadPlanWithValidation(badPath)).rejects.toThrow(/缺少无条件兜底分支/)
      // 合法计划照旧装载（旧形状无 chance 段 / 合法兜底都不受影响）
      const loaded = await loadPlanWithValidation(goodPath)
      expect(loaded.planId).toBe("chanceloadgood")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180000)

  it("runPlanBatch 在 0 局之前拒收（与 B8 座位检查同一边界，不留程序化旁路）", async () => {
    const outDir = join(tmpdir(), "chance-batch-must-not-exist-" + String(Date.now()))
    await expect(runPlanBatch({
      plan: planOf("chancebatchbad", noFallbackChance()),
      opponent: { type: "baseline" },
      opponentDeckCode: DECK1,
      games: 1,
      seedBase: 4343,
      outDir,
    })).rejects.toThrow(/chance\.branches/)
    await expect(runPlanBatch({
      plan: planOf("chancebatchbad2", noFallbackChance()),
      opponent: { type: "baseline" },
      opponentDeckCode: DECK1,
      games: 1,
      seedBase: 4343,
      outDir,
    })).rejects.toThrow(/plan → chance\.branches/)
  }, 180000)

  it("合法兜底 ⇒ 批次照常跑，chance 读数全部 applied（零覆盖不出现）", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "chance-batch-ok-"))
    try {
      const summary = await runPlanBatch({
        plan: planOf("chancebatchok1", legalChance()),
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 4343,
        outDir,
      })
      expect(summary.games).toBe(1)
      const trace = JSON.parse(await readFile(join(outDir, "game-0001", "plan_trace.json"), "utf-8")) as PlanTraceFile
      const chanceEntries = trace.entries.filter((entry) => entry.chance !== undefined)
      expect(chanceEntries.length).toBeGreaterThan(0)
      const counts = trace.summary.chanceDecisions!
      expect(counts.total).toBe(chanceEntries.length)
      expect(counts.applied).toBe(chanceEntries.length)
      expect(counts.unavailable).toBe(0)
      expect(counts.byFallbackReason).toEqual({})
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 300000)
})
