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
 * 门控搜索的执行期集成测试（路线 A P0）：
 * - **gate off ⇒ trace 逐字节不变**（回归钉住：未开启/未触发时零 delta）；
 * - **never-throw**：内部 state 通道缺失 / provider 抛错 / state 畸形（搜索内部与叶值抛错）
 *   ⇒ 树的选择照常执行 + trace note，绝不向引擎抛错；
 * - **确定性**：同 seed 两次运行 ⇒ 同一选择、同一访问分布；
 * - **agreedWithTree 真假两态**：固定 seed 扫描里两态都出现（与"gate off 的树选择"对比）；
 * - **斩杀触发**：把对手出战压到 1 HP ⇒ `lethal_line` 触发且搜索接管（选了能斩杀的一类动作）。
 *
 * 真实引擎对局：状态经 `reachActionState` 从真实开局推进到首个 action 决策点（同
 * `mcts/ismcts.test.ts` 的手法），RPC slate 由 `legalActions` + `exposeAction` 构造。
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, Game, RANDOM_SEED_DERIVE_VERSION, deriveGameSeeds, exposeState, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { createRpcRequest } from "@gi-tcg/typings"
import { cloneMutableState } from "../../mcts/engine-continuation.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { runPlanBatch } from "./batch-runner.js"
import type { RpcAction } from "./action-match.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import type { SearchGateConfig } from "./search-gate.js"
import type { PlanTraceFile } from "./trace.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

/**
 * 测试用提速配置（K/N 比 P0 缺省小 ⇒ 跑得快）。
 *
 * **时间预算刻意设得很大（不触顶）**：预算一旦触顶，`determinizationsRun` 会随机器负载变化
 * （跑完全量套件时并行度高），搜索结果就不再是"同 seed 同结果"——测试用的是确定性口径，
 * 所以要让预算永不 binding（P0 生产缺省仍是 250ms，见设计文档 §3/§9）。
 */
const FAST_ISMCTS = { determinizations: 4, simulations: 32, timeBudgetMs: 30_000 }

function makePlan(rules: DecisionRuleV1[]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "searchgate01",
    parentPlanId: null,
    createdAt: "2026-09-30T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
  }
}

/**
 * 规则链**必然全未命中**（`plan.flag.search_gate_never` 从不置位）⇒ `tree_fallback` 稳定触发。
 * 注意不能只用 `{action_case:"declareEnd"}` 当"不命中"规则——action 相位里 declareEnd 通常是
 * 合法候选，那条规则会命中，tree_fallback 就不触发了。
 */
const NEVER_HIT_RULES: DecisionRuleV1[] = [
  {
    priority: 1,
    when: [{ field: "plan.flag.search_gate_never", op: "==", value: true }],
    then: { action_case: "declareEnd" },
    reason: "永不命中：该 flag 在测试里从不置位（专门用来逼出 tree_fallback）",
  },
]

function stubResp(method: string, value: Record<string, unknown>) {
  return { response: { $case: method as never, value: value as never } }
}

/**
 * 真实开局推进到**首个 action 决策点**，并同帧捕获：
 * - `state`：内部 `GameState`（`game.state`，rpc 被调用的那一刻就是决策时刻的快照）；
 * - `actions`：引擎真实发出的 RPC slate（`PbAction[]`，含 VALID/DISABLED 标记与 preview）。
 *
 * 手法同 `evaluation/plan-eval/eval-game-nn.ts` 的 `capturePendingRequest`（rpc 永不返回 ⇒
 * 对局悬挂待 GC），保证测试喂给 PlanPlayerIO 的 slate 与真实执行期**逐字同源**。
 */
async function reachActionPoint(seed: number): Promise<{ state: GameState; actions: RpcAction[] } | null> {
  const { initialState } = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  })
  return captureActionPoint(initialState)
}

/**
 * 从**任意 action 相位 state** 续跑并捕获下一个 action 决策点（`new Game(state)` + start，
 * 同 `evaluation/plan-eval/eval-game-nn.ts` 的 `capturePendingRequest` 手法）。
 * 关键用途：合成局面（如对手出战压到 1 HP）后必须**由引擎自己重算 slate**，否则捕获到的
 * preview 还是旧局面的（`causeDefeated` 不出现 ⇒ lethal_line 触发不了）。
 */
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

/** 给"某一侧的活动角色"压 HP（合成局面的通用手法） */
function setActiveHp(state: GameState, side: 0 | 1, hp: number): GameState {
  const cloned = cloneMutableState(state)
  const player = cloned.players[side]
  const active = player.characters.find((c) => c.id === player.activeCharacterId) ?? player.characters[0]
  if (active) (active.variables as { health: number }).health = hp
  return cloned
}

/** 对手出战压到 1 HP（斩杀触发用的合成局面） */
function setOpponentActiveHp(state: GameState, hp: number): GameState {
  return setActiveHp(state, (1 - state.currentTurn) as 0 | 1, hp)
}

interface RunOptions {
  state: GameState
  actions: RpcAction[]
  searchGate?: SearchGateConfig
  /** 覆盖内部 state 通道（never-throw 用例注入畸形/抛错 provider） */
  provider?: () => GameState
  attach?: boolean
  rules?: DecisionRuleV1[]
}

async function runOnce(opts: RunOptions): Promise<{ chosen: number; trace: PlanTraceFile }> {
  const side = opts.state.currentTurn
  const actions = opts.actions
  const io = new PlanPlayerIO({
    side,
    plan: makePlan(opts.rules ?? NEVER_HIT_RULES),
    gameData: data,
    ...(opts.searchGate !== undefined ? { searchGate: opts.searchGate } : {}),
    trace: { planId: "searchgate01", parentPlanId: null, side, opponentPolicy: "baseline", seed: 1 },
  })
  if (opts.attach !== false) {
    io.attachGameContext({ data, stateProvider: opts.provider ?? (() => opts.state) })
  }
  io.notify({ state: exposeState(side, opts.state) } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: actions }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  return { chosen: resp.response.value.chosenActionIndex, trace: io.getTraceFile() }
}

/** 剔除墙钟读数（`elapsedMs`）后的 search 键（确定性比较用） */
function withoutElapsed(search: NonNullable<PlanTraceFile["entries"][number]["search"]>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(search).filter(([k]) => k !== "elapsedMs"))
}

/** 从 RPC 候选反推一条"只能命中它"的 `then`（用于 agreedWithTree=true 的口径验证） */
function thenSpecOf(action: RpcAction | undefined): { action_case: "useSkill"; skill_def_id: number } | { action_case: "playCard"; card_def_id: number } | { action_case: "declareEnd" } | null {
  const c = action?.action?.$case
  const value = action?.action?.value as { skillDefinitionId?: number; cardDefinitionId?: number } | undefined
  if (c === "useSkill" && typeof value?.skillDefinitionId === "number") return { action_case: "useSkill", skill_def_id: value.skillDefinitionId }
  if (c === "playCard" && typeof value?.cardDefinitionId === "number") return { action_case: "playCard", card_def_id: value.cardDefinitionId }
  if (c === "declareEnd") return { action_case: "declareEnd" }
  return null
}

describe("路线 A P0：gate off ⇒ trace 逐字节不变", () => {
  it("不传 searchGate 与传 {enabled:false} ⇒ 条目 JSON 完全一致（且无 search 键）", async () => {
    const point = (await reachActionPoint(7))!
    const plain = await runOnce(point)
    const disabled = await runOnce({ ...point, searchGate: { enabled: false } })
    expect(disabled.trace.entries).toEqual(plain.trace.entries)
    expect(JSON.stringify(disabled.trace)).toBe(JSON.stringify(plain.trace))
    for (const e of plain.trace.entries) expect(e).not.toHaveProperty("search")
  }, 60000)

  it("开启但无触发（规则命中且无斩杀/威胁）⇒ 同样无 search 键、与关闭态逐字节一致", async () => {
    const point = (await reachActionPoint(7))!
    // 用"匹配一切 useSkill"的规则吃掉规则链（tree_fallback 不触发），并关掉①②④只留③（默认关）
    const hitRules: DecisionRuleV1[] = [{ priority: 1, then: { action_case: "useSkill" }, reason: "总是用技能" }]
    const off = await runOnce({ ...point, rules: hitRules })
    const onButNoTrigger = await runOnce({
      ...point,
      rules: hitRules,
      searchGate: { enabled: true, triggers: { lethal_line: false, under_threat: false, tree_fallback: false }, ismcts: FAST_ISMCTS, seed: 5 },
    })
    expect(point.actions.length).toBeGreaterThan(0)
    expect(onButNoTrigger.chosen).toBe(off.chosen)
    expect(JSON.stringify(onButNoTrigger.trace.entries)).toBe(JSON.stringify(off.trace.entries))
  }, 60000)
})

describe("路线 A P0：never-throw（异常/超时/无通道 ⇒ 树的选择照常）", () => {
  const on: SearchGateConfig = { enabled: true, ismcts: FAST_ISMCTS, seed: 11 }

  it("没有 attachGameContext ⇒ 静默降级 + note（树选择不变）", async () => {
    const point = (await reachActionPoint(7))!
    const tree = await runOnce(point)
    const gated = await runOnce({ ...point, searchGate: on, attach: false })
    expect(gated.chosen).toBe(tree.chosen)
    const entry = gated.trace.entries.at(-1)!
    expect(entry).not.toHaveProperty("search")
    expect(entry.notes?.some((n) => n.includes("search:tree_fallback:skipped (no internal GameState"))).toBe(true)
  }, 60000)

  it("stateProvider 抛错 ⇒ note `search:…:error …`，树选择不变", async () => {
    const point = (await reachActionPoint(7))!
    const tree = await runOnce(point)
    const gated = await runOnce({
      ...point,
      searchGate: on,
      provider: () => { throw new Error("provider boom") },
    })
    expect(gated.chosen).toBe(tree.chosen)
    const entry = gated.trace.entries.at(-1)!
    expect(entry).not.toHaveProperty("search")
    expect(entry.notes?.some((n) => n.includes("search:tree_fallback:error provider boom"))).toBe(true)
  }, 60000)

  it("state 畸形（搜索内部求值异常）⇒ 兜住为 skipped/error note，树选择不变", async () => {
    const point = (await reachActionPoint(7))!
    const tree = await runOnce(point)
    const gated = await runOnce({
      ...point,
      searchGate: on,
      provider: () => ({ players: [undefined, undefined] }) as unknown as GameState,
    })
    expect(gated.chosen).toBe(tree.chosen)
    const entry = gated.trace.entries.at(-1)!
    expect(entry).not.toHaveProperty("search")
    // 引擎把畸形 state 当"无合法动作" ⇒ 搜索早退（skipped）；若它抛错则是 error —— 两者都算兜住
    expect(entry.notes?.some((n) => /^search:tree_fallback:(skipped|error)/.test(n))).toBe(true)
  }, 60000)

  it("叶值/搜索内部抛错（state 上任何属性访问都抛）⇒ note `search:…:error …`，树选择不变", async () => {
    const point = (await reachActionPoint(7))!
    const tree = await runOnce(point)
    const boom = new Proxy({}, {
      get() { throw new Error("leaf boom") },
      has() { throw new Error("leaf boom") },
    }) as unknown as GameState
    const gated = await runOnce({ ...point, searchGate: on, provider: () => boom })
    expect(gated.chosen).toBe(tree.chosen)
    const entry = gated.trace.entries.at(-1)!
    expect(entry).not.toHaveProperty("search")
    expect(entry.notes?.some((n) => n.includes("search:tree_fallback:error leaf boom"))).toBe(true)
  }, 60000)
})

describe("路线 A P0：确定性 + agreedWithTree 两态 + 斩杀触发", () => {
  const gate = (seed: number): SearchGateConfig => ({ enabled: true, ismcts: FAST_ISMCTS, seed })

  it("同 seed 两次运行 ⇒ 同一选择、同一 visits（确定性的锚）", async () => {
    const point = (await reachActionPoint(7))!
    const a = await runOnce({ ...point, searchGate: gate(4242) })
    const b = await runOnce({ ...point, searchGate: gate(4242) })
    expect(b.chosen).toBe(a.chosen)
    const ea = a.trace.entries.at(-1)!
    const eb = b.trace.entries.at(-1)!
    expect(ea).toHaveProperty("search")
    expect(ea.search?.chosenBySearch).toBe(true)
    // elapsedMs 是墙钟读数，确定性比较里剔除（其余键必须逐字相同：gate/visits/topQ/dets/agreedWithTree）
    expect(withoutElapsed(eb.search!)).toEqual(withoutElapsed(ea.search!))
  }, 90000)

  it("固定 seed 扫描：分歧态出现，且 agreedWithTree 与 gate-off 的树选择逐点一致", async () => {
    const seeds = [7, 21, 33, 47, 59, 71]
    let sawDisagree = false
    for (const seed of seeds) {
      const point = await reachActionPoint(seed)
      if (!point) continue
      const tree = await runOnce(point)
      const gated = await runOnce({ ...point, searchGate: gate(1000 + seed) })
      const entry = gated.trace.entries.at(-1)!
      if (!entry.search) continue // 该点没触发（例如只有 1 个合法动作）
      expect(entry.search.agreedWithTree).toBe(gated.chosen === tree.chosen)
      expect(entry.search.visits.length).toBeGreaterThan(0)
      expect(entry.search.dets).toBeGreaterThanOrEqual(0)
      expect(entry.search.elapsedMs).toBeGreaterThanOrEqual(0)
      if (entry.search.agreedWithTree) expect(gated.chosen).toBe(tree.chosen)
      else sawDisagree = true
    }
    expect(sawDisagree).toBe(true)
  }, 180000)

  it("agreedWithTree=true：把树的选择钉到搜索结果上（同决策点、同 seed；走 under_threat 触发）", async () => {
    const base = (await reachActionPoint(7))!
    // 自己活动角色 1 HP ⇒ opp.threat.lethal = true ⇒ **规则命中路径**也会触发搜索
    // （这样"树命中规则"与"搜索接管"能同时成立，才有 agreedWithTree=true 的可观测态）
    const point = (await captureActionPoint(setActiveHp(base.state, base.state.currentTurn, 1)))!
    const gateOn = gate(9001)
    // 第一拍：树全未命中（NEVER_HIT_RULES）⇒ 搜索接管，读出它选的是哪一个候选
    const searched = await runOnce({ ...point, searchGate: gateOn })
    const idx = searched.chosen
    const firstEntry = searched.trace.entries.at(-1)
    expect(firstEntry?.search?.chosenBySearch).toBe(true)
    expect(firstEntry?.search?.gate).toContain("under_threat")
    const act = point.actions[idx]
    const then = thenSpecOf(act)
    expect(then).not.toBeNull()
    // 第二拍：同一决策点、同一 seed，但规则链**恰好命中那一拍** ⇒ 树与搜索的选择相同
    const pinned = await runOnce({
      ...point,
      rules: [{ priority: 1, then: then!, reason: "把树的选择钉到搜索结果上（agreedWithTree=true 的口径验证）" }],
      searchGate: gateOn,
    })
    const pinnedEntry = pinned.trace.entries.at(-1)
    expect(pinnedEntry?.search?.gate).toContain("under_threat")
    expect(pinnedEntry?.search?.agreedWithTree).toBe(true)
    expect(pinned.chosen).toBe(idx)
  }, 90000)

  it("斩杀局面：lethal_line 触发 + 搜索接管选择了一个伤害类动作", async () => {
    const seeds = [101, 202, 303]
    let checked = 0
    for (const seed of seeds) {
      const base = await reachActionPoint(seed)
      if (!base) continue
      // 合成 1 HP 局面后**由引擎重算 slate**（preview 里的 causeDefeated 才会出现）
      const point = await captureActionPoint(setOpponentActiveHp(base.state, 1))
      if (!point) continue
      if (!point.actions.some((a) => a.action?.$case === "useSkill")) continue
      const tree = await runOnce(point)
      const gated = await runOnce({ ...point, searchGate: gate(2000 + seed) })
      const entry = gated.trace.entries.at(-1)!
      // 只有真正存在斩杀候选的局面才验证 lethal_line；其余 seed 可能没有伤害类合法动作
      // （搜索仍会因 tree_fallback 触发），那类局面不参与本用例的断言。
      if (!entry.search?.gate.includes("lethal_line")) continue
      // 接管后的选择必须落在 slate 内，且是技能类（1 HP 局面只有技能能兑现斩杀）
      expect(gated.chosen).toBeGreaterThanOrEqual(0)
      expect(gated.chosen).toBeLessThan(point.actions.length)
      expect(point.actions[gated.chosen]?.action?.$case).toBe("useSkill")
      // 与 gate-off 的树选择逐点一致（口径一致性）
      expect(entry.search.agreedWithTree).toBe(gated.chosen === tree.chosen)
      checked++
    }
    expect(checked).toBeGreaterThanOrEqual(1)
  }, 180000)
})

// ── 端到端：config.searchGate 透传 + SandboxRunner 自动装配内部 state 通道 ────────
describe("路线 A P0：真对局端到端（batch 路径）", () => {
  it("runPlanBatch + searchGate ⇒ 执行期真的触发搜索，trace 落 search 键（通道由 SandboxRunner 自动装配）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "route-a-gated-"))
    try {
      await runPlanBatch({
        plan: makePlan(NEVER_HIT_RULES), // 规则链必然全未命中 ⇒ tree_fallback 稳定触发
        opponent: { type: "mirror" },
        opponentDeckCode: DECK0,
        games: 1,
        seedBase: 9200,
        outDir: dir,
        // 端到端只看"通道接没接上"：把预算压到极小（K=1/N=4/40ms），一局才跑得完
        searchGate: { enabled: true, ismcts: { determinizations: 1, simulations: 4, timeBudgetMs: 40 }, seed: 77 },
      })
      const trace = JSON.parse(await readFile(join(dir, "game-0001", "plan_trace.json"), "utf-8")) as PlanTraceFile
      const searched = trace.entries.filter((e) => e.search !== undefined)
      // 种子派生产物契约：trace 顶层记录版本 + 完整清单，且与 raw seed 的派生结果一致
      expect(trace.deriveVersion).toBe(RANDOM_SEED_DERIVE_VERSION)
      expect(trace.derivedSeeds).toEqual(deriveGameSeeds(9200))
      const summary = JSON.parse(await readFile(join(dir, "summary.json"), "utf-8")) as {
        deriveVersion?: number
        perGame: { seed: number; derivedSeeds?: unknown }[]
      }
      expect(summary.deriveVersion).toBe(RANDOM_SEED_DERIVE_VERSION)
      expect(summary.perGame[0]?.seed).toBe(9200)
      expect(summary.perGame[0]?.derivedSeeds).toEqual(deriveGameSeeds(9200))
      // 实测读数（本机 1 局，K=1/N=4/40ms）：116 条目 / 100 触发（tree_fallback 100、lethal_line 3）、
      // agreedWithTree 14/100、单点最大耗时 271ms、dets ∈ {0,1} —— 见设计文档 §9 的风险讨论。
      expect(searched.length).toBeGreaterThan(0)
      for (const e of searched) {
        expect(e.search!.chosenBySearch).toBe(true)
        expect(e.search!.gate.length).toBeGreaterThan(0)
        expect(e.method).toBe("action") // 只对 action 决策点触发
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180000)

  it("同一对局不带 searchGate ⇒ trace 无 search 键（batch 路径同样零 delta）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "route-a-off-"))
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
      for (const e of trace.entries) expect(e).not.toHaveProperty("search")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180000)
})
