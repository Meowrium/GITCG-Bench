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
 * 剩余回合资源规划器（spend-planner）P2 + **P3（第二臂：真背包）** 的执行期集成测试
 * （设计文档 `docs/plans/2026-10-03-spend-planner.md` §5.1 / §6 / §8 P2 + P3 清单）：
 *
 * - **gate off / 未触发 ⇒ trace 逐字节不变**（回归钉住：未开启或门没意见时零 delta）；
 * - **接管**：树/兜底选零值收尾动作（`declareEnd`）而 slate 有付得起的正值动作 ⇒
 *   规划器接管、落 `spend` 键、`agreedWithTree=false`、`bestPayableValue>0`；
 *   规则命中路径上接管 ⇒ **`sets` / `setsTurn` 不置位**（机械证明走"下一拍 flag 规则是否命中"）；
 * - **P3 第二臂**：`unreachable_high_value`（V* == 0 但 k 次调和可解锁正值目标）⇒
 *   接管为调和、**弃树未引用**的那张牌；手牌全被树引用且无副本 ⇒ 弃权不接管；
 *   `tuning_unjustified`（树选调和、任何 k 都解锁不了）⇒ 改写为 declareEnd（`end_unjustified`）；
 *   缺省触发集（只开 `zero_value_choice`）⇒ 两个第二臂场景都不接管（逐字节回归）；
 *   P3 的 `planReferencedDefIds` 收集器单测（四类来源 + 刻意不收的来源）；
 * - **never-throw 四条**：视图缺字段 / `activeElement` 取不到 / 畸形候选 / 规划器抛错
 *   （最后一条用 `vi.doMock` 把 `planSpend` 换成抛错实现，见文件末的独立 describe）；
 * - **§5.1 优先级**：两门同开且规划器接管 ⇒ 搜索**根本没跑**（`attach:false` 下若跑必留
 *   `search:` note）；规划器弃权（门命中但没有可改写的 declareEnd 目标）⇒ 搜索照常接管 +
 *   note `spend:abstain → search`；
 * - **批跑路径**：`runPlanBatch` 不带 `spendGate` ⇒ 落盘 `plan_trace.json` 逐条无 `spend` 键。
 *
 * 真实引擎对局：状态经 `reachActionPoint` / `captureActionPoint` 从真实开局推进到 action
 * 决策点（与 `plan-player-io-search.test.ts` 同一手法），RPC slate 由引擎真实发出；
 * **P3 的第二臂用例例外**——它们用合成 slate + 受控暴露视图（理由见 4b 节头注）。
 */

import { describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, Game, exposeState, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, DiceType, PbPhaseType, createRpcRequest } from "@gi-tcg/typings"
import { cloneMutableState } from "../../mcts/engine-continuation.js"
import { PlanPlayerIO, collectPlanReferencedCardDefIds } from "./plan-player-io.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { runPlanBatch } from "./batch-runner.js"
import type { RpcAction } from "./action-match.js"
import { DICE_TYPE_BY_ELEMENT, ELEMENT_NAMES, elementOfCharacterDefId, type PbViewState } from "./fields.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import type { SearchGateConfig } from "./search-gate.js"
import type { SpendGateConfig } from "./spend-gate.js"
import type { PlanTraceEntry, PlanTraceFile } from "./trace.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

/** 测试用提速配置（同 plan-player-io-search.test.ts：K/N 比缺省小、预算刻意不触顶） */
const FAST_ISMCTS = { determinizations: 4, simulations: 32, timeBudgetMs: 30_000 }

function makePlan(rules: DecisionRuleV1[], policy: "conservative" | "baseline" = "conservative"): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "spendgate01",
    parentPlanId: null,
    createdAt: "2026-10-03T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy },
  }
}

/**
 * 规则链**必然全未命中**（`plan.flag.search_gate_never` 从不置位）⇒ 走 fallback。
 * `conservative` 的第一腿在 declareEnd 存在时恒选它 ⇒ 树的原生选择 = 零值收尾动作，
 * 正是 §3.3 的 P1 接管面。
 */
const NEVER_HIT_RULES: DecisionRuleV1[] = [
  {
    priority: 1,
    when: [{ field: "plan.flag.search_gate_never", op: "==", value: true }],
    then: { action_case: "declareEnd" },
    reason: "永不命中：该 flag 在测试里从不置位（专门用来逼出 fallback 路径）",
  },
]

function stubResp(method: string, value: Record<string, unknown>) {
  return { response: { $case: method as never, value: value as never } }
}

/**
 * 真实开局推进到**首个 action 决策点**。
 *
 * **确定性口径（重要）**：`shuffleSeed` 是 **DeckConfig** 的字段、`randomSeed` 才是
 * `CreateInitialStateConfig` 的字段——把 `shuffleSeed` 写在初始 config 顶层会被引擎忽略
 * （退回 `Math.random()` 洗牌 ⇒ 同一 seed 每次跑出**不同的**手牌与 slate，测试随机 flake）。
 * 这里与生产批跑同口径：raw seed 经 `deriveGameSeeds` 派生 dice 与两副牌 shuffle。
 */
async function reachActionPoint(seed: number): Promise<{ state: GameState; actions: RpcAction[] } | null> {
  const { initialState } = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  })
  return captureActionPoint(initialState)
}

/** 从任意 action 相位 state 续跑并捕获下一个 action 决策点（引擎自己重算 slate / preview） */
async function captureActionPoint(initial: GameState): Promise<{ state: GameState; actions: RpcAction[] } | null> {
  const game = new Game(initial)
  let captured: { state: GameState; actions: RpcAction[] } | null = null
  const io = {
    notify: () => {},
    rpc: (request: { request?: { $case?: string; value?: unknown } }) => {
      const m = request.request?.$case
      if (m === "action" && captured === null) {
        const value = request.request?.value as { action?: unknown[] }
        if ((value.action?.length ?? 0) > 0) {
          captured = { state: game.state, actions: value.action as RpcAction[] }
          return new Promise(() => {}) // 永不返回：对局悬挂待 GC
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
  void game.start().catch(() => null)
  for (let i = 0; i < 200_000 && captured === null; i++) await new Promise((r) => setImmediate(r))
  try {
    game.terminate()
  } catch {
    // 悬挂中的对局被 terminate：预期
  }
  return captured
}

/** 给某一侧的活动角色压 HP（合成局面） */
function setActiveHp(state: GameState, side: 0 | 1, hp: number): GameState {
  const cloned = cloneMutableState(state)
  const player = cloned.players[side]
  const active = player.characters.find((c) => c.id === player.activeCharacterId) ?? player.characters[0]
  if (active) (active.variables as { health: number }).health = hp
  return cloned
}

/** 对手出战压到 1 HP（`lethal_line` 触发用的合成局面） */
function setOpponentActiveHp(state: GameState, hp: number): GameState {
  return setActiveHp(state, (1 - state.currentTurn) as 0 | 1, hp)
}

interface RunOptions {
  state: GameState
  actions: RpcAction[]
  spendGate?: SpendGateConfig
  searchGate?: SearchGateConfig
  /** 覆盖内部 state 通道（never-throw 用例注入畸形/抛错 provider） */
  provider?: () => GameState
  attach?: boolean
  rules?: DecisionRuleV1[]
  fallbackPolicy?: "conservative" | "baseline"
  /** 覆盖 notify 送达的暴露视图（缺字段 / 缺 activeElement 一类的 never-throw 用例） */
  view?: unknown
  /** 就地改写暴露视图（在 notify 之前；`dice` / `handCard` 一类字段的合成） */
  mutateView?: (view: PbViewState) => void
}

async function runOnce(opts: RunOptions): Promise<{ chosen: number; trace: PlanTraceFile; entry: PlanTraceEntry }> {
  const side = opts.state.currentTurn
  const io = new PlanPlayerIO({
    side,
    plan: makePlan(opts.rules ?? NEVER_HIT_RULES, opts.fallbackPolicy ?? "conservative"),
    gameData: data,
    ...(opts.spendGate !== undefined ? { spendGate: opts.spendGate } : {}),
    ...(opts.searchGate !== undefined ? { searchGate: opts.searchGate } : {}),
    trace: { planId: "spendgate01", parentPlanId: null, side, opponentPolicy: "baseline", seed: 1 },
  })
  if (opts.attach !== false) {
    io.attachGameContext({ data, stateProvider: opts.provider ?? (() => opts.state) })
  }
  const view = (opts.view !== undefined ? opts.view : exposeState(side, opts.state)) as PbViewState
  if (opts.mutateView) opts.mutateView(view)
  io.notify({ state: view } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: opts.actions }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  return { chosen: resp.response.value.chosenActionIndex, trace: io.getTraceFile(), entry: io.getTraceFile().entries.at(-1)! }
}

/** 规划器的 never-throw 说明（异常路径）：条目里不该出现的东西 */
function hasSpendError(entry: PlanTraceEntry): boolean {
  return (entry.notes ?? []).some((n) => n.startsWith("spend:error"))
}

/** 某 actionCase 在 RPC slate 里的下标（= RPC 下标，见 choosePlanAction 的 index 口径） */
function indexOfCase(actions: readonly RpcAction[], actionCase: string): number {
  return actions.findIndex((a) => a.action?.$case === actionCase)
}

// ── 1) 逐字节回归：关闭 / 未触发 ─────────────────────────────────────────

describe("spend-planner P2：gate off / 未触发 ⇒ trace 逐字节不变", () => {
  it("不传 spendGate 与传 {enabled:false} ⇒ 条目 JSON 完全一致（且无 spend 键）", async () => {
    const point = (await reachActionPoint(7))!
    const plain = await runOnce(point)
    const disabled = await runOnce({ ...point, spendGate: { enabled: false } })
    expect(disabled.entry).not.toHaveProperty("spend")
    expect(disabled.chosen).toBe(plain.chosen)
    expect(JSON.stringify(disabled.trace)).toBe(JSON.stringify(plain.trace))
    for (const e of plain.trace.entries) expect(e).not.toHaveProperty("spend")
  }, 60000)

  it("开启但无触发（规则命中 useSkill、treeCase 非零值收尾）⇒ 无 spend 键、与关闭态逐字节一致", async () => {
    const point = (await reachActionPoint(7))!
    // 「匹配一切 useSkill」的规则吃掉规则链（tree 的原生选择 = useSkill ⇒ 超出 §3.3 的接管面）
    const hitRules: DecisionRuleV1[] = [{ priority: 1, then: { action_case: "useSkill" }, reason: "总是用技能" }]
    const off = await runOnce({ ...point, rules: hitRules })
    const onButNoTrigger = await runOnce({ ...point, rules: hitRules, spendGate: { enabled: true } })
    expect(point.actions.length).toBeGreaterThan(0)
    expect(off.entry.matchedRule?.reason).toBe("总是用技能")
    expect(onButNoTrigger.chosen).toBe(off.chosen)
    expect(onButNoTrigger.entry).not.toHaveProperty("spend")
    expect(hasSpendError(onButNoTrigger.entry)).toBe(false)
    expect(JSON.stringify(onButNoTrigger.trace)).toBe(JSON.stringify(off.trace))
  }, 60000)

  it("开启但该点无可付正值动作（畸形 slate：全部零费零伤害）⇒ 门不触发、逐字节一致", async () => {
    const point = (await reachActionPoint(7))!
    // 候选缺 `requiredCost`（preview 留空数组，保持 `summarizeAction` 可读 ⇒ 不触碰既有代码路径）
    // ⇒ demand 空（可付）、value 恒 0 ⇒ V* == 0、门不 fire
    const malformed = point.actions.map((a) => ({
      ...a,
      requiredCost: undefined,
      preview: [],
    })) as unknown as RpcAction[]
    const off = await runOnce({ ...point, actions: malformed })
    const on = await runOnce({ ...point, actions: malformed, spendGate: { enabled: true } })
    expect(on.entry).not.toHaveProperty("spend")
    expect(hasSpendError(on.entry)).toBe(false)
    expect(on.chosen).toBe(off.chosen)
    expect(JSON.stringify(on.trace)).toBe(JSON.stringify(off.trace))
  }, 60000)
})

// ── 2) 接管：树/兜底选零值收尾、slate 有正值可付动作 ──────────────────────

describe("spend-planner P2：接管（`spend` 键 + 归因不变 + sets/setsTurn 纪律）", () => {
  it("fallback 路径：conservative 原生选 declareEnd，规划器接管一个正值可付动作", async () => {
    const point = (await reachActionPoint(7))!
    const declareEndIndex = indexOfCase(point.actions, "declareEnd")
    expect(declareEndIndex).toBeGreaterThanOrEqual(0)
    const off = await runOnce(point)
    expect(off.chosen).toBe(declareEndIndex) // conservative 第一腿
    const on = await runOnce({ ...point, spendGate: { enabled: true } })
    const spend = on.entry.spend
    expect(spend).toBeDefined()
    expect(spend!.gate).toEqual(["zero_value_choice"])
    expect(spend!.treeCase).toBe("declareEnd")
    expect(spend!.reason).toBe("payable_positive_value")
    expect(spend!.bestPayableValue).toBeGreaterThan(0)
    expect(spend!.chosenBySpend).toBe(true)
    expect(spend!.agreedWithTree).toBe(false)
    expect(spend!.targetIndex).toBe(on.chosen)
    expect(spend!.tuningsNeeded).toBe(0)
    expect(spend!.handCost).toBe(0)
    expect(spend!.payableCount).toBeGreaterThanOrEqual(1)
    expect(spend!.slateCount).toBe(point.actions.filter((a) => a.validity === ActionValidity.VALID).length)
    // 树的归因逐字不变（只有 chosen 与返回下标变）
    expect(on.entry.fallbackUsed).toBe(true)
    expect(on.entry.fallbackPolicy).toBe("conservative")
    expect(on.entry.matchedRule).toBeNull()
    expect(on.chosen).not.toBe(off.chosen)
    // 接管的下标落在 RPC slate 内
    expect(on.chosen).toBeGreaterThanOrEqual(0)
    expect(on.chosen).toBeLessThan(point.actions.length)
    expect(point.actions[on.chosen]?.action?.$case).not.toBe("declareEnd")
  }, 60000)

  it("规则命中路径：接管 ⇒ 不置位 sets / setsTurn（用下一拍 flag 规则机械证明）", async () => {
    const point = (await reachActionPoint(7))!
    // priority 0 的规则只在 flag 已置位时命中 ⇒ 第二拍它的命中与否就是"第一拍有没有置位"的读数
    const rules: DecisionRuleV1[] = [
      {
        priority: 0,
        when: [{ field: "plan.flag.spend_takeover_probe", op: "==", value: true }],
        then: { action_case: "declareEnd" },
        reason: "flag 门控规则（只在上一拍真的置位时命中）",
      },
      {
        priority: 1,
        then: { action_case: "declareEnd" },
        sets: ["spend_takeover_probe"],
        setsTurn: ["spend_takeover_probe_turn"],
        reason: "置位规则（声明 sets / setsTurn）",
      },
    ]
    const once = async (opts: SpendGateConfig | undefined) => {
      const io = new PlanPlayerIO({
        side: point.state.currentTurn,
        plan: makePlan(rules),
        gameData: data,
        ...(opts !== undefined ? { spendGate: opts } : {}),
        trace: { planId: "spendgate01", parentPlanId: null, side: point.state.currentTurn, opponentPolicy: "baseline", seed: 1 },
      })
      io.notify({ state: exposeState(point.state.currentTurn, point.state) } as never)
      const first = await io.rpc(createRpcRequest("action", { action: point.actions }))
      const second = await io.rpc(createRpcRequest("action", { action: point.actions }))
      const entries = io.getTraceFile().entries
      return {
        first: entries[0],
        second: entries[1],
        chosen: first.response?.$case === "action" ? first.response.value.chosenActionIndex : -1,
        chosen2: second.response?.$case === "action" ? second.response.value.chosenActionIndex : -1,
      }
    }
    const declareEndIndex = indexOfCase(point.actions, "declareEnd")

    const off = await once(undefined)
    // 关闭态：第一拍置位（flagsSet 落键）、第二拍 flag 规则（priority 0）命中
    expect(off.first.flagsSet).toEqual(["game:spend_takeover_probe", "turn:spend_takeover_probe_turn"])
    expect(off.first.matchedRule?.priority).toBe(1)
    expect(off.second.matchedRule?.priority).toBe(0)
    expect(off.chosen).toBe(declareEndIndex)

    const on = await once({ enabled: true })
    // 接管态：动作被改写 ⇒ 规则**没有真正执行** ⇒ 不置位（flagsSet 键省略）
    expect(on.first.spend?.chosenBySpend).toBe(true)
    expect(on.first.spend?.treeCase).toBe("declareEnd")
    expect(on.first.spend?.agreedWithTree).toBe(false)
    expect(on.first).not.toHaveProperty("flagsSet")
    expect(on.chosen).not.toBe(declareEndIndex)
    // 树的归因不变：仍然是那条 priority 1 的规则"命中"（只是动作被规划器换了）
    expect(on.first.matchedRule?.priority).toBe(1)
    expect(on.first.matchedRule?.reason).toBe("置位规则（声明 sets / setsTurn）")
    // 机械证明 flag 确实没被置位：第二拍 flag 规则（priority 0）**仍未**命中
    expect(on.second.matchedRule?.priority).toBe(1)
    expect(on.second.spend?.chosenBySpend).toBe(true)
    expect(on.chosen2).not.toBe(declareEndIndex)
  }, 60000)
})

// ── 3) agreedWithTree 真假两态（口径 = 与树的**原生**选择比较）────────────

describe("spend-planner P2：agreedWithTree 真假两态", () => {
  /**
   * **取舍说明（为什么真态要用一个"构造口"）**：
   *
   * 缺省触发集（只开 `zero_value_choice`）下接管点上 `agreedWithTree` **恒 false**，且这是
   * 结构性的、不是数据问题：该门要求 `treeCase ∈ {declareEnd, elementalTuning}` 且 `V* > 0`，
   * 而这两类候选的有效伤害恒 0 ⇒ 规划器一旦接管就必定选到**另一个**正值候选
   * （`chosenBySpend=true` 与 `agreedWithTree=true` 在该门下互斥）。已被上面
   * 「接管」用例钉住（`expect(spend.agreedWithTree).toBe(false)`）。
   *
   * 真态因此需要一个**机械构造口**：`fallback.policy = "baseline"`（树的原生选择可能恰好
   * 就是规划器的 argmax 正值候选）+ `triggers.tree_fallback = true`（treeCase 不再是零值
   * 收尾也允许门命中）。⚠️ `tree_fallback` 是设计 §10.1 **已证伪的增益面**（P1 缺省关，
   * 生产不打开）——这里只把它当"让两种取值都可观测"的构造口用，**不是**实验臂建议。
   *
   * 实测（本机，9 个 seed 的首个 action 决策点）：真态（seed 33/47/71/202/303）与假态
   * （seed 7/21/59/101）都出现，故本用例的扫描断言是稳定的机械事实。
   */
  it("可观测两态：agreedWithTree === (规划器选择 === 树的原生选择)，且两态都出现", async () => {
    const seeds = [33, 47, 71, 202, 303, 7, 21, 59, 101]
    let sawAgree = false
    let sawDisagree = false
    for (const seed of seeds) {
      const point = await reachActionPoint(seed)
      if (!point) continue
      // 树的**原生**选择 = 同点、同政策、关 spend 的对照臂
      const tree = await runOnce({ ...point, fallbackPolicy: "baseline" })
      const gated = await runOnce({
        ...point,
        fallbackPolicy: "baseline",
        spendGate: { enabled: true, triggers: { tree_fallback: true } },
      })
      const spend = gated.entry.spend
      if (!spend) continue
      expect(spend.chosenBySpend).toBe(true)
      expect(spend.gate).toEqual(["tree_fallback"])
      expect(spend.treeCase).toBe(tree.entry.chosen?.actionCase)
      // 口径：与树的原生选择比较，不是与被改写后的动作比较
      expect(spend.agreedWithTree).toBe(gated.chosen === tree.chosen)
      if (spend.reason === "payable_positive_value") expect(spend.bestPayableValue).toBeGreaterThan(0)
      if (spend.agreedWithTree) {
        expect(gated.chosen).toBe(tree.chosen)
        sawAgree = true
      } else {
        expect(gated.chosen).not.toBe(tree.chosen)
        sawDisagree = true
      }
    }
    expect(sawAgree).toBe(true)
    expect(sawDisagree).toBe(true)
  }, 300000)
})

// ── 4) §5.1 优先级：spend 先、弃权才 search ───────────────────────────────
describe("spend-planner P2：§5.1 与 searchGate 的优先级", () => {
  const searchOn = (seed: number): SearchGateConfig => ({ enabled: true, ismcts: FAST_ISMCTS, seed })

  it("两门同开 + 规划器接管 ⇒ 搜索根本没跑（无 search 键、无 search note）", async () => {
    const point = (await reachActionPoint(7))!
    const spendOnly = await runOnce({ ...point, spendGate: { enabled: true }, attach: false })
    // attach:false ⇒ 若搜索真的跑了，必留 `search:…:skipped (no internal GameState…)` note
    const both = await runOnce({
      ...point,
      spendGate: { enabled: true },
      searchGate: searchOn(3),
      attach: false,
    })
    expect(both.entry.spend?.chosenBySpend).toBe(true)
    expect(both.entry).not.toHaveProperty("search")
    expect((both.entry.notes ?? []).some((n) => n.includes("search:"))).toBe(false)
    // 接管权没有被搜索抢走（chosen 与"只开 spend"逐点一致）
    expect(both.chosen).toBe(spendOnly.chosen)
  }, 60000)

  it("规划器弃权（门命中但**无改写目标**）+ 搜索门命中 ⇒ 搜索照常接管 + note `spend:abstain → search`", async () => {
    const base = (await reachActionPoint(101))!
    // 对手出战 1 HP ⇒ 由引擎重算 slate/preview ⇒ 斩杀候选出现 ⇒ searchGate 的 lethal_line 命中
    const point = (await captureActionPoint(setOpponentActiveHp(base.state, 1)))!
    expect(point.actions.some((a) => a.action?.$case === "elementalTuning")).toBe(true)
    // 规则命中 elementalTuning（treeCase ∈ P1 接管面）⇒ 第二臂 `tuning_unjustified` 才是"门命中"的来源
    const tuningRules: DecisionRuleV1[] = [
      { priority: 1, then: { action_case: "elementalTuning" }, reason: "总是调和（无理由调和的构造）" },
    ]
    /**
     * **P3 口径修订（2026-10-03）**：`tuning_unjustified` 命中且 slate 里有 `declareEnd` 时，
     * `planSpend` 现在会**接管为 declareEnd**（§8-P3 的改写动作，见本文件 P3 节的
     * 「树选调和 ⇒ declareEnd」用例）——"门命中而规划器弃权"这条路径因此**不再**由
     * "V* == 0 且树选调和"单独构成。
     *
     * P3 下仍能观测到弃权的形态 = **没有可改写的目标**：slate 里没有 declareEnd 候选
     * （引擎无条件产出 declareEnd，这里手工把它从 RPC 候选里剔除）。此时规划器弃权
     * （`choiceIndex === null`、reason 仍是 `end_unjustified`），§5.1 的 note 照旧落键。
     */
    const withoutDeclareEnd = point.actions.filter((a) => a.action?.$case !== "declareEnd")
    const on = await runOnce({
      ...point,
      actions: withoutDeclareEnd,
      rules: tuningRules,
      // 骰池清空（仅暴露视图）⇒ 规划器看到 V* == 0 且调和解不开 ⇒ 弃权（不接管）
      mutateView: (view) => {
        view.player[view.currentTurn as 0 | 1] = { ...view.player[view.currentTurn as 0 | 1], dice: [] }
      },
      spendGate: {
        enabled: true,
        // 第二臂触发（P1 缺省关）：treeCase=elementalTuning && V*==0 && 解锁不了 ⇒ 门命中
        triggers: { tuning_unjustified: true },
      },
      searchGate: searchOn(11),
    })
    expect(on.chosen).toBeGreaterThanOrEqual(0) // 选择仍落在（剔除后的）slate 内
    expect(on.entry).not.toHaveProperty("spend")
    expect(on.entry.notes).toContain("spend:abstain → search")
    // 搜索照常接管（§5.1：弃权才轮到 search），且触发理由是斩杀线
    expect(on.entry).toHaveProperty("search")
    expect(on.entry.search!.gate).toContain("lethal_line")
    expect(on.entry.search!.chosenBySearch).toBe(true)
  }, 60000)
})

// ── 4b) P3：第二臂（真背包）—— `unreachable_high_value` / `tuning_unjustified` ──
//
// **为什么这批用例要用"合成 RPC slate + 受控暴露视图"**：真局里同时满足
// ① `V* == 0`、② 骰池**有且只有一枚**可调面（非出战元素、非万能）、③ 某正值技能经**恰 1 次**
// 调和即可付、④ 手牌里既有被树引用的牌又有未引用的牌 —— 这四个条件的概率很低的组合
// 依赖开局手牌与骰池，扫 seed 不稳定且解释成本高。P3 的两条第二臂读数全是**纯函数层面的
// 机械事实**（可达性 + 弃牌资格），所以这里照「畸形候选」用例的既有手法：**手工构造
// `RpcAction[]` + 就地改写暴露视图**（骰池 / 手牌），真实引擎状态只提供两项公开事实
// （`activeCharacterId` 的元素、对手角色 HP）。slate 的 `validity` 必须是 VALID
// （`choosePlanAction` 只认 VALID 下标，见 `plan-player-io.ts:1011`）。

/** P3 合成 slate 用的手牌：9001 被树引用（`then.card_def_id`）、9002 未被引用 */
const P3_HAND_CARDS = [
  { id: 9001, definitionId: 311502 },
  { id: 9002, definitionId: 213031 },
] as const

/** 合成一个合法候选（`validity: VALID`；`requiredCost` 是原始 `{type,count}[]`） */
function p3Action(
  actionCase: string,
  value: unknown,
  requiredCost: Array<{ type: number; count: number }>,
  preview: unknown[] = [],
): RpcAction {
  return {
    action: { $case: actionCase, value },
    preview,
    requiredCost,
    autoSelectedDice: [],
    validity: ActionValidity.VALID,
    isFast: actionCase === "elementalTuning",
  } as unknown as RpcAction
}

/** 伤害 preview（`damagePreviewsOf` 读的字段，同 spend-planner.test.ts 的夹具口径） */
function p3DamagePreview(value: number, targetId: number) {
  return {
    mutation: {
      $case: "damage",
      value: { value, targetId, causeDefeated: false, reactionType: 0, damageType: 0, oldAura: 0, newAura: 0 },
    },
  }
}

/** 出战角色的骰面（与 `PlanPlayerIO.activeElementOf` 同口径：activeCharacterId → defId → 元素） */
function p3ActiveElement(view: PbViewState): number {
  const self = view.player[view.currentTurn as 0 | 1]
  const active = (self.character ?? []).find((c) => c.id === self.activeCharacterId)
  const element = active !== undefined ? elementOfCharacterDefId(active.definitionId) : undefined
  const diceType = element !== undefined ? DICE_TYPE_BY_ELEMENT[element] : undefined
  return typeof diceType === "number" ? diceType : DiceType.Omni
}

/** 一枚"非出战元素、非万能"的可调骰面（引擎调和挑的就是这种面） */
function p3TunableFace(activeElement: number): number {
  for (const name of ELEMENT_NAMES) {
    const dt = DICE_TYPE_BY_ELEMENT[name]
    if (dt !== activeElement && dt !== DiceType.Omni) return dt
  }
  return DiceType.Cryo
}

interface P3Point {
  state: GameState
  actions: RpcAction[]
  view: PbViewState
  activeElement: number
  /** slate 下标（= 数组下标 = RPC 下标，`runOnce` 回给引擎的就是它） */
  index: { declareEnd: number; referencedTuning: number; unreferencedTuning: number; skill: number }
}

/**
 * 合成 P3 决策点。
 *
 * - `dice: "tunable"`（缺省）= 1 枚万能 + **2 枚可调面** ⇒ 调和 1 次后可付出 `{active: 2}`；
 *   调和前只有 1 枚万能 ⇒ 付不出 ⇒ `V* == 0`（第二臂的前提）。
 * - `dice: "no-tunable"` = 出战元素 + 万能各一枚 ⇒ **没有可调面** ⇒ 调和解锁不了任何目标
 *   （`tuning_unjustified` 的前提）。
 * - `skill: false` ⇒ slate 里不放正值技能（只剩调和 + declareEnd ⇒ `V* == 0`）。
 */
async function p3Point(opts: {
  seed: number
  dice?: "tunable" | "no-tunable"
  skill?: boolean
}): Promise<P3Point> {
  const base = (await reachActionPoint(opts.seed))!
  const side = base.state.currentTurn
  const view = exposeState(side, base.state) as PbViewState
  const activeElement = p3ActiveElement(view)
  const spare = p3TunableFace(activeElement)
  const dice: number[] = opts.dice === "no-tunable"
    ? [activeElement, DiceType.Omni]
    : [DiceType.Omni, spare, spare]
  const self = view.player[side] as unknown as {
    dice: number[]
    handCard: Array<{ id: number; definitionId: number }>
  }
  self.dice = dice
  self.handCard = [...P3_HAND_CARDS]

  const opponentSide = side === 0 ? 1 : 0
  const opponent = view.player[opponentSide]
  const targetId = (opponent.character ?? []).find((c) => c.id === opponent.activeCharacterId)?.id
    ?? opponent.character?.[0]?.id
    ?? 0

  const tuningCost = [{ type: DiceType.Void, count: 1 }]
  const actions: RpcAction[] = [
    p3Action("declareEnd", {}, []),
    p3Action("elementalTuning", { removedCardId: P3_HAND_CARDS[0].id, targetDice: activeElement }, tuningCost),
    p3Action("elementalTuning", { removedCardId: P3_HAND_CARDS[1].id, targetDice: activeElement }, tuningCost),
  ]
  const skillIndex = actions.length
  if (opts.skill !== false) {
    // 正值技能：`{active: 2}` —— 调和前（只有 1 枚万能）付不出，调和 1 次后可付
    actions.push(p3Action(
      "useSkill",
      { skillDefinitionId: 1, targetIds: [], mainDamageTargetId: undefined },
      [{ type: activeElement, count: 2 }],
      [p3DamagePreview(2, targetId)],
    ))
  }
  return {
    state: base.state,
    actions,
    view,
    activeElement,
    index: { declareEnd: 0, referencedTuning: 1, unreferencedTuning: 2, skill: skillIndex },
  }
}

/**
 * 规则链**必然全未命中**（`plan.flag.spend_p3_never` 从不置位）的树；
 * 尾部每条"永不命中"规则各自把一张牌记为**树引用的牌**（P3 弃牌优先级②的判据）。
 */
function p3NeverHitRules(referencedDefIds: readonly number[]): DecisionRuleV1[] {
  const never = [{ field: "plan.flag.spend_p3_never", op: "==" as const, value: true }]
  return [
    { priority: 1, when: never, then: { action_case: "declareEnd" }, reason: "永不命中：逼出 fallback（第二臂的树侧前提）" },
    ...referencedDefIds.map((defId, i) => ({
      priority: 2 + i,
      when: never,
      then: { action_case: "playCard" as const, card_def_id: defId },
      reason: `永不命中：仅把 ${defId} 记为"树引用的牌"`,
    })),
  ]
}

describe("spend-planner P3：计划树引用的卡牌 defId 收集（弃牌优先级②的判据）", () => {
  it("四类来源全收到：then.card_def_id / when 的手牌引用 / 阶段与意图规则 / mulligan keep（toss 不收）", () => {
    const plan = {
      rules: [
        { priority: 1, then: { action_case: "playCard", card_def_id: 311502 }, reason: "r1" },
        { priority: 2, when: [{ field: "hand.hasCard.213031", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "r2" },
        // anyOf 组成员同扫；附着形态（hand.<defId>.attached.<attDefId>）同扫
        {
          priority: 3,
          when: [{ anyOf: [{ field: "hand.hasCard.321006", op: "==", value: true }, { field: "hand.322001.attached.208", op: "==", value: true }] }],
          then: { action_case: "declareEnd" },
          reason: "r3",
        },
      ],
      phases: [{ phaseId: "p1", when: [], rules: [{ priority: 1, then: { action_case: "playCard", card_def_id: 332025 }, reason: "pr" }] }],
      intents: [
        {
          id: "i1",
          entry_priority: 1,
          entry_when: [{ field: "hand.hasCard.330006", op: "==", value: true }],
          rules: [{ priority: 1, then: { action_case: "playCard", card_def_id: 333001 }, reason: "ir" }],
          script: { steps: [{ then: { action_case: "playCard", card_def_id: 301018 }, reason: "s1", checkpoint: [{ field: "hand.hasCard.311303", op: "==", value: true }] }] },
        },
      ],
      opening: {
        chooseActive: [],
        mulligan: [{ keep: { cardDefId: 311502 }, toss: { cardDefId: 322001 }, reason: "m" }],
        reroll: [],
      },
      selectCard: [{ when: [{ field: "hand.hasCard.331802", op: "==", value: true }], choose: { cardDefId: 332023 }, reason: "sc" }],
    }
    const refs = collectPlanReferencedCardDefIds(plan)
    // 注意 322001 仍会出现在这里——它在这份夹具里同时被 `hand.322001.attached.208` 这个
    // **when 正向引用**点到（见 rules[2] 的 anyOf）。toss 单独不贡献引用，见下一个用例。
    expect([...refs].sort((a, b) => a - b)).toEqual([
      213031, 301018, 311303, 311502, 321006, 322001, 330006, 331802, 332025, 333001,
    ])
    // 刻意不收：selectCard 的 `choose.cardDefId`（是 selectCard 的候选卡，不是"手里这张"）
    expect(refs.has(332023)).toBe(false)
    // keep 是正向引用：仍然收
    expect(refs.has(311502)).toBe(true)
  })

  it("P1-1：只有 toss 的计划 ⇒ planRef 为空，keep 仍收", () => {
    const tossed = collectPlanReferencedCardDefIds({
      opening: { chooseActive: [], reroll: [], mulligan: [{ toss: { cardDefId: 322001 }, reason: "换走" }] },
      rules: [],
    })
    expect([...tossed]).toEqual([])
    const kept = collectPlanReferencedCardDefIds({
      opening: { chooseActive: [], reroll: [], mulligan: [{ keep: { cardDefId: 322001 }, reason: "保留" }] },
      rules: [],
    })
    expect([...kept]).toEqual([322001])
  })

  it("never-throw：畸形计划（null / 非对象 / 畸形成员）⇒ 空集合，不抛错", () => {
    expect([...collectPlanReferencedCardDefIds(null)]).toEqual([])
    expect([...collectPlanReferencedCardDefIds("nope")]).toEqual([])
    expect([...collectPlanReferencedCardDefIds({ rules: [null, 3, { then: { card_def_id: "x" } }, { when: [{ field: 5 }] }] })]).toEqual([])
  })
})

describe("spend-planner P3：第二臂 `unreachable_high_value`（真背包：用 k 张手牌买可达性）", () => {
  const armOn: SpendGateConfig = { enabled: true, triggers: { unreachable_high_value: true } }

  it("V* == 0 且 1 次调和可解锁技能 ⇒ 接管为 elementalTuning、弃的是**树未引用**的那张牌", async () => {
    const p3 = await p3Point({ seed: 7 })
    // 树侧（关 spend）：conservative 第一腿选 declareEnd，规则链全未命中
    const off = await runOnce({ state: p3.state, actions: p3.actions, view: p3.view, rules: p3NeverHitRules([311502]) })
    expect(off.chosen).toBe(p3.index.declareEnd)
    expect(off.entry.fallbackUsed).toBe(true)

    const on = await runOnce({
      state: p3.state,
      actions: p3.actions,
      view: p3.view,
      rules: p3NeverHitRules([311502]),
      spendGate: armOn,
    })
    const spend = on.entry.spend
    expect(spend).toBeDefined()
    expect(spend!.gate).toEqual(["unreachable_high_value"])
    expect(spend!.treeCase).toBe("declareEnd")
    expect(spend!.reason).toBe("tuning_unlocks_target")
    expect(spend!.bestPayableValue).toBe(0) // 第二臂的前提：本拍没有正值可付动作
    expect(spend!.tuningsNeeded).toBe(1)
    expect(spend!.handCost).toBe(1)
    expect(spend!.targetIndex).toBe(p3.index.skill)
    expect(spend!.chosenBySpend).toBe(true)
    expect(spend!.agreedWithTree).toBe(false)
    // 接管的正是"弃树未引用那张牌"的调和候选（9001 = defId 311502 被树引用 ⇒ 让位给 9002）
    expect(on.chosen).toBe(p3.index.unreferencedTuning)
    expect(p3.actions[on.chosen]?.action?.$case).toBe("elementalTuning")
    expect(on.entry.chosen?.actionCase).toBe("elementalTuning")
    expect(on.entry.chosen?.discardDefId).toBe(213031)
    // 树的归因逐字不变（只改 chosen 与返回下标）
    expect(on.entry.fallbackUsed).toBe(true)
    expect(on.entry.fallbackPolicy).toBe("conservative")
    expect(on.entry.matchedRule).toBeNull()
  }, 60000)

  it("手牌**全被树引用**且无副本 ⇒ 没有合格弃牌 ⇒ **不接管**（不猜弃哪张）", async () => {
    const p3 = await p3Point({ seed: 7 })
    // 与上一条用例**配对**（同 seed、同骰池、同 slate，只有"树引用了哪几张牌"不同）：
    // 解锁可达性在两臂里一模一样（1 次调和即可付那个技能），唯一变量是弃牌资格
    // ⇒ 本用例的"不接管"只能归因于②③都选不出。
    const off = await runOnce({ state: p3.state, actions: p3.actions, view: p3.view, rules: p3NeverHitRules([311502, 213031]) })
    const on = await runOnce({
      state: p3.state,
      actions: p3.actions,
      view: p3.view,
      // 两张牌都被树引用（各自一张、无副本）⇒ ②③都选不出
      rules: p3NeverHitRules([311502, 213031]),
      spendGate: armOn,
    })
    expect(on.entry).not.toHaveProperty("spend")
    expect(hasSpendError(on.entry)).toBe(false)
    expect((on.entry.notes ?? []).some((n) => n.startsWith("spend:"))).toBe(false)
    // 树的选择照常执行（declareEnd）
    expect(on.chosen).toBe(off.chosen)
    expect(on.chosen).toBe(p3.index.declareEnd)
  }, 60000)

  it("缺省触发集（只开 `zero_value_choice`）⇒ 第二臂场景**不接管**（回归）", async () => {
    const p3 = await p3Point({ seed: 7 })
    const off = await runOnce({ state: p3.state, actions: p3.actions, view: p3.view, rules: p3NeverHitRules([311502]) })
    const on = await runOnce({
      state: p3.state,
      actions: p3.actions,
      view: p3.view,
      rules: p3NeverHitRules([311502]),
      spendGate: { enabled: true },
    })
    expect(on.entry).not.toHaveProperty("spend")
    expect(hasSpendError(on.entry)).toBe(false)
    expect(on.chosen).toBe(off.chosen)
    expect(JSON.stringify(on.trace)).toBe(JSON.stringify(off.trace))
  }, 60000)
})

describe("spend-planner P3：第二臂 `tuning_unjustified`（改写为 declareEnd）", () => {
  it("树选调和、V* == 0、任何 k 都解锁不了 ⇒ 接管为 declareEnd、reason = end_unjustified", async () => {
    const p3 = await p3Point({ seed: 7, dice: "no-tunable", skill: false })
    // 规则命中调和（treeCase = elementalTuning）；本臂缺省关 ⇒ 不接管
    const tuningRules: DecisionRuleV1[] = [
      { priority: 1, then: { action_case: "elementalTuning" }, reason: "总是调和（无理由调和的构造）" },
    ]
    const off = await runOnce({ state: p3.state, actions: p3.actions, view: p3.view, rules: tuningRules })
    expect(p3.actions[off.chosen]?.action?.$case).toBe("elementalTuning")

    const on = await runOnce({
      state: p3.state,
      actions: p3.actions,
      view: p3.view,
      rules: tuningRules,
      spendGate: { enabled: true, triggers: { tuning_unjustified: true } },
    })
    const spend = on.entry.spend
    expect(spend).toBeDefined()
    expect(spend!.gate).toEqual(["tuning_unjustified"])
    expect(spend!.treeCase).toBe("elementalTuning")
    expect(spend!.reason).toBe("end_unjustified")
    expect(spend!.bestPayableValue).toBe(0)
    expect(spend!.tuningsNeeded).toBe(0)
    expect(spend!.handCost).toBe(0)
    // 改写动作 = declareEnd（保住手牌）
    expect(on.chosen).toBe(p3.index.declareEnd)
    expect(on.entry.chosen?.actionCase).toBe("declareEnd")
    // 树的归因不变：仍然记"命中了那条调和规则"
    expect(on.entry.matchedRule?.reason).toBe("总是调和（无理由调和的构造）")
  }, 60000)

  it("同一场景 + 缺省触发集 ⇒ 不改写（回归）", async () => {
    const p3 = await p3Point({ seed: 7, dice: "no-tunable", skill: false })
    const tuningRules: DecisionRuleV1[] = [
      { priority: 1, then: { action_case: "elementalTuning" }, reason: "总是调和" },
    ]
    const off = await runOnce({ state: p3.state, actions: p3.actions, view: p3.view, rules: tuningRules })
    const on = await runOnce({
      state: p3.state,
      actions: p3.actions,
      view: p3.view,
      rules: tuningRules,
      spendGate: { enabled: true },
    })
    expect(on.entry).not.toHaveProperty("spend")
    expect(on.chosen).toBe(off.chosen)
    expect(JSON.stringify(on.trace)).toBe(JSON.stringify(off.trace))
  }, 60000)
})

// ── 5) never-throw ───────────────────────────────────────────────────────

describe("spend-planner P2：never-throw（畸形视图 / 缺 activeElement / 畸形候选）", () => {
  const on: SpendGateConfig = { enabled: true }

  it("视图缺字段（player 只有空对象）⇒ 不抛错、不接管、无 spend 键与 spend:error note", async () => {
    const point = (await reachActionPoint(7))!
    const side = point.state.currentTurn
    const brokenView = {
      roundNumber: 1,
      currentTurn: side,
      phase: PbPhaseType.ACTION,
      player: [{}, {}],
    }
    const off = await runOnce({ ...point, view: brokenView })
    const gated = await runOnce({ ...point, view: brokenView, spendGate: on })
    expect(gated.entry).not.toHaveProperty("spend")
    expect(hasSpendError(gated.entry)).toBe(false)
    // 抛错会落到更外层（`exception:` note）；这里必须与关闭态逐字节一致
    expect(JSON.stringify(gated.trace)).toBe(JSON.stringify(off.trace))
    expect((gated.entry.notes ?? []).some((n) => n.startsWith("exception:"))).toBe(false)
  }, 60000)

  it("activeElement 取不到（activeCharacterId 悬空）+ 空骰池 ⇒ 不抛错、不接管", async () => {
    const point = (await reachActionPoint(7))!
    const declareEndIndex = indexOfCase(point.actions, "declareEnd")
    const strip = (view: PbViewState) => {
      view.player[view.currentTurn as 0 | 1] = {
        ...view.player[view.currentTurn as 0 | 1],
        activeCharacterId: -1, // 取不到出战角色 ⇒ 元素推导失败 ⇒ activeElement = null
        dice: [], // 且没有骰子 ⇒ V* == 0（调和解锁腿也不可用）
      }
    }
    const off = await runOnce({ ...point, mutateView: strip })
    const gated = await runOnce({ ...point, mutateView: strip, spendGate: on })
    expect(gated.entry).not.toHaveProperty("spend")
    expect(hasSpendError(gated.entry)).toBe(false)
    expect(gated.chosen).toBe(off.chosen)
    expect(gated.chosen).toBe(declareEndIndex)
    expect(JSON.stringify(gated.trace)).toBe(JSON.stringify(off.trace))
  }, 60000)

  it("畸形候选（缺 action / 缺 requiredCost / 缺 preview）⇒ 不抛错，坏候选既不入选也不污染整拍", async () => {
    const point = (await reachActionPoint(7))!
    const declareEnd = point.actions.find((a) => a.action?.$case === "declareEnd")
    expect(declareEnd).toBeDefined()
    const malformed: RpcAction[] = [
      // 连 action 都没有（`isEffectlessCandidate` 直接解引用它的候选）
      { validity: ActionValidity.VALID } as unknown as RpcAction,
      // action 缺位但字段齐全
      { validity: ActionValidity.VALID, action: undefined, requiredCost: [], preview: [] } as unknown as RpcAction,
      // 唯一可用的 declareEnd（让 conservative 第一腿有得选）
      { ...declareEnd!, validity: ActionValidity.VALID } as RpcAction,
    ]
    const off = await runOnce({ ...point, actions: malformed })
    const gated = await runOnce({ ...point, actions: malformed, spendGate: on })
    expect(gated.entry).not.toHaveProperty("spend")
    expect(hasSpendError(gated.entry)).toBe(false)
    expect(gated.chosen).toBe(off.chosen)
    expect(gated.chosen).toBe(indexOfCase(malformed, "declareEnd"))
    expect(JSON.stringify(gated.trace)).toBe(JSON.stringify(off.trace))
  }, 60000)
})

// ── 6) 批跑路径（`runPlanBatch`）─────────────────────────────────────────

describe("spend-planner P2：批跑路径不带 spendGate ⇒ 落盘 trace 逐条无 spend 键", () => {
  it("runPlanBatch（合法 slate，含 declareEnd 的 fallback 点）⇒ plan_trace.json 无 spend 键", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spend-off-"))
    try {
      await runPlanBatch({
        plan: makePlan(NEVER_HIT_RULES),
        opponent: { type: "mirror" },
        opponentDeckCode: DECK0,
        games: 1,
        seedBase: 9200,
        outDir: dir,
      })
      const trace = JSON.parse(await readFile(join(dir, "game-0001", "plan_trace.json"), "utf-8")) as PlanTraceFile
      expect(trace.entries.length).toBeGreaterThan(0)
      for (const e of trace.entries) expect(e).not.toHaveProperty("spend")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180000)

  it("runPlanBatch + spendGate ⇒ 真对局里规划器接管并落 spend 键（配置通道端到端）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spend-on-"))
    try {
      await runPlanBatch({
        plan: makePlan(NEVER_HIT_RULES),
        opponent: { type: "mirror" },
        opponentDeckCode: DECK0,
        games: 1,
        seedBase: 9200,
        outDir: dir,
        spendGate: { enabled: true },
      })
      const trace = JSON.parse(await readFile(join(dir, "game-0001", "plan_trace.json"), "utf-8")) as PlanTraceFile
      const taken = trace.entries.filter((e) => e.spend !== undefined)
      expect(taken.length).toBeGreaterThan(0)
      for (const e of taken) {
        expect(e.method).toBe("action")
        expect(e.spend!.chosenBySpend).toBe(true)
        expect(e.spend!.gate.length).toBeGreaterThan(0)
        // P5 判据 2：接管点上 V* > 0（机械事实）
        expect(e.spend!.bestPayableValue).toBeGreaterThan(0)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 300000)
})

// ── 7) 规划器内部抛错（vi.doMock 注入）──────────────────────────────────
//
// `planSpend` 自身是 never-throw 的（顶层 try/catch），所以外层的 `spend:error: …` 兜底
// 只能在"编排层调用规划器时抛错"这一路径上被观测到 —— 用 `vi.doMock` 把它换成抛错实现，
// 再**动态** import 一份全新的 plan-player-io（静态 import 的那份模块注册表不动）。
// 本 describe 与其它用例完全隔离：doMock 只影响随后的动态 import，finally 里 unmock +
// resetModules，其它 describe 用的静态绑定不受影响。
describe("spend-planner P2：never-throw（规划器内部抛错 ⇒ 树/兜底照常）", () => {
  it("planSpend 抛错 ⇒ note `spend:error: …`、不接管、无 spend 键、chosen 仍是树的原生选择", async () => {
    const point = (await reachActionPoint(7))!
    const declareEndIndex = indexOfCase(point.actions, "declareEnd")
    vi.resetModules()
    vi.doMock("./spend-planner.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./spend-planner.js")>()
      return {
        ...actual,
        planSpend: () => {
          throw new Error("planner boom")
        },
      }
    })
    try {
      const { PlanPlayerIO: FreshPlanPlayerIO } = await import("./plan-player-io.js")
      const side = point.state.currentTurn
      const io = new FreshPlanPlayerIO({
        side,
        plan: makePlan(NEVER_HIT_RULES),
        gameData: data,
        spendGate: { enabled: true },
        trace: { planId: "spendgate01", parentPlanId: null, side, opponentPolicy: "baseline", seed: 1 },
      })
      io.notify({ state: exposeState(side, point.state) } as never)
      const resp = await io.rpc(createRpcRequest("action", { action: point.actions }))
      expect(resp.response?.$case).toBe("action")
      const entry = io.getTraceFile().entries.at(-1)!
      expect(entry).not.toHaveProperty("spend")
      expect(entry.notes).toContain("spend:error: planner boom")
      expect(resp.response?.$case === "action" ? resp.response.value.chosenActionIndex : -1).toBe(declareEndIndex)
      expect(entry.fallbackUsed).toBe(true)
      expect(entry.fallbackPolicy).toBe("conservative")
    } finally {
      vi.doUnmock("./spend-planner.js")
      vi.resetModules()
    }
  }, 60000)
})
