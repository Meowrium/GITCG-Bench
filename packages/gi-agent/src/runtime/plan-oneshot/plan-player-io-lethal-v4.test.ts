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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * V4 回合内求解器 —— **斩杀链（模块一）** 的 PlanPlayerIO 端到端窄测。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * 模块一（行动权有界的多步确定性斩杀链）+ 阶段二验收里"行动权/躲切对照"与"零全知不变性"两条。
 *
 * ## 本文件钉住什么（逐条对应验收口径）
 *
 * 1. **开关是唯一差异**：同一真实 RPC slate 上，`turnSolver.enabled=true` 提交**强制两步线
 *    的首步**（`forced_window`，因为对手已 `declaredEnd` ⇒ 行动权强行在我）；`enabled=false`
 *    走**原规则**选出的另一个动作。两臂的唯一差异就是求解器开关。
 * 2. **新状态真实 RPC 重验剩余步骤**：把首步**真的交给引擎执行**（不是手改 state 假装结算完），
 *    在引擎自己算出的下一个 action 决策点上再问一次：必须
 *      - **同目标同实例**（`targetInstanceId` 与首证逐位相同，且等于真实对手出战角色实例 id）；
 *      - `revalidation === "confirmed"`（剩余步骤与首证的 continuation 描述逐字段一致）；
 *      - 计划规则**不冒充命中**（`matchedRule === null`、`fallbackUsed === false`）。
 * 3. **锁后续手牌**：三步线（普攻 → 星天之兆 332008 → 爆发）里，第 2 步要打的牌进
 *    `lockedCards`（`reason: "lethal-chain-required"`）；首步执行后该牌**仍在手上**，且下一
 *    拍重新证明出的剩余链仍以该牌为首步。
 * 4. **余链失效 ⇒ release 交还规则**：扰动**新公开棋面**（把对手出战角色 HP 抬到剩余链打不死
 *    的量级）后，求解器不得沿用旧锁/旧尾步，`revalidation === "released"`、`decision`
 *    退回 `"rule_chain"`、最终动作由计划规则给出。
 * 5. **零全知**：只有隐藏面不同（对手手牌身份、双方牌堆构成顺序、随机种子与游标）而公开视图
 *    逐字节相同的两份局面，必须给出**逐字节相同**的选择与归因。
 * 6. **solver 不访问内部状态**：`attachGameContext({stateProvider})` 注入的通道在求解器开启时
 *    **一次都不会被调用**（用抛错 + 调用计数双证），决策照常成立。
 *
 * ## 边界（不做什么）
 *
 * - **零 mock**：全部经 `new Game(state)` + `PlanPlayerIO.rpc(createRpcRequest("action", …))`
 *   真实 RPC 面；slate 由引擎按局面自己重算，测试不手搓候选、不塞下标、不桩掉求解器。
 * - **不读冻结产物**：不读 `H` / `H_v4` / 任何 `output/` 目录，不写盘、不调模型。
 * - **只用合成公开 fixture**：局面由 `actionPhaseState`（真实引擎 `GameState`）+ 最小强制改写
 *   得到；改写只动**公开可确定**的量（血量/骰/手牌/`declaredEnd`/能量），随后一律
 *   `new Game(改写后 state)` 续跑，由引擎重算 slate 与 preview。
 *
 * ## 前提门（fixture 为什么长这样，不是可随意改的偏好）
 *
 * 视图路径的克隆只有 `certification.full === true` 才会被生产入口
 * （`openTrustedActionClone` → 审计表）授权使用。审计表（`tactical-audit.ts` 的
 * `ACTION_SKILLS` / `ACTION_CARDS`）当前收录的技能角色是
 * **凯亚 1103 / 重云 1104 / 烟绯 1308 / 心海 1205 / 可莉 1306**，手牌为
 * 330002、七张元素共鸣、332008、331802。因此：
 *
 * - 我方必须用上表里的普攻角色。本文件用**重云 1104 的普攻 11041（2 物理）**：两次 4 点，
 *   正好做"两步才倒"；它的读集闭合在视图暴露的 6 个变量里。
 * - **不能用一斗 1605**：其普攻 16051 读 `countOfSkill`（= `roundSkillLog`，公开视图不暴露），
 *   已按读集纪律从审计表排除。换成它会因 `unaudited-skills:16051,...` 拿不到 `full`。
 * - 对手用 `[1308, 1205]`（审计表内的角色）；换成 1315 会因声明了视图暴露不到的
 *   `fightingSpirit` 被 `unexposed-variables` 直接拒绝。
 * - 技能腿双方场上不放实体、己方不留手牌；手牌腿只放一张审计过的 332008。
 */

import { describe, expect, it } from "vitest"
import {
  CURRENT_VERSION,
  Game,
  StateSymbol,
  exposeState,
  type GameState,
  type PlayerState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ActionValidity, DiceType, createRpcRequest } from "@gi-tcg/typings"
import { actionPhaseState } from "./engine-fixture.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import type { RpcAction } from "./action-match.js"
import type { PbViewState } from "./fields.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import { TURN_SOLVER_VERSION, type TurnSolverOptions } from "./evolution/turn-solver-config.js"
import type { PlanTraceEntry, PlanTraceFile } from "./trace.js"

const data = getData(CURRENT_VERSION)

/**
 * 求解器配置取提案的**硬边界**（≤3 步己方动作、≤64 节点、单节点 ≤4 个对手应对）。
 * 数字来自已校验的 `TURN_SOLVER_LIMITS` 上限，测试不另编一套。
 */
const TURN_SOLVER_ON: TurnSolverOptions = Object.freeze({
  enabled: true,
  version: TURN_SOLVER_VERSION,
  maxDepth: 3,
  maxNodes: 64,
  maxBranches: 4,
})

// ── 角色 / 卡 / 技能 defId（走真实数据定义，不留魔数语义）───────────────────

/**
 * 我方：重云 1104。普攻 11041 = 2 点物理（两次即 4 点，够做"两步才倒"）；
 * 爆发 11043 = 7 冰，`costEnergy(3)`。
 *
 * 为什么不用一斗 1605：普攻 16051 读 `countOfSkill`（= `roundSkillLog`，公开视图不暴露），
 * 已被审计表按读集纪律排除。重云三个技能的读集都闭合在视图暴露的 6 个变量里。
 */
const CHONGYUN = 1104
const CHONGYUN_NORMAL = 11041
const CHONGYUN_BURST = 11043

/** 星天之兆 332008：2 费，我方出战角色 +1 充能（filter 要求 `energy < maxEnergy`） */
const CARD_STARSIGNS = 332008

/** 对手：只用审计表内的两个角色（烟绯 1308 / 心海 1205） */
const OPP_FRONT = 1308
const OPP_BACKUP = 1205

// ── fixture：真实引擎 state + 最小强制改写（只动公开可确定的量）──────────────

/** 一个 action 决策点：引擎状态 + 引擎自己算出的候选动作表 */
interface ActionPoint {
  readonly state: GameState
  readonly actions: readonly RpcAction[]
}

/**
 * 重造对手角色（视图认证前提）。
 *
 * 两个理由缺一不可：`actionPhaseState` 默认对手含 1315，它声明了视图暴露不到的
 * `fightingSpirit`（视图路径直接拒绝）；同时审计表只覆盖 1308/1205 的技能，换成别的角色
 * 会因 `unaudited-skills` 拿不到 `full`。变量一律取该定义自己的初值再按需覆写 HP。
 */
function withOpponentCharacters(
  state: GameState,
  defIds: readonly number[],
  health: readonly number[],
): GameState {
  let nextId = -8_000_000
  const characters = defIds.map((defId, index) => {
    const definition = data.characters.get(defId)
    if (definition === undefined) throw new Error(`fixture: 未知角色 ${defId}`)
    const variables: Record<string, number> = Object.fromEntries(
      Object.entries(definition.varConfigs ?? {}).map(([key, config]) => [
        key,
        (config as { initialValue: number }).initialValue,
      ]),
    )
    const hp = health[index]
    if (hp !== undefined) variables.health = hp
    return {
      [StateSymbol]: "character" as const,
      id: nextId--,
      definition,
      entities: [],
      variables,
    } as unknown as PlayerState["characters"][number]
  })
  const opponent = state.players[1]
  const activeId = characters[0]?.id
  if (activeId === undefined) throw new Error("fixture: 对手至少要有一个角色")
  return {
    ...state,
    players: [
      state.players[0],
      { ...opponent, characters, activeCharacterId: activeId },
    ] as [PlayerState, PlayerState],
  } as GameState
}

/** 按侧打补丁（纯函数：不就地改 `state`） */
function patchPlayer(
  state: GameState,
  who: 0 | 1,
  patch: (player: PlayerState) => PlayerState,
): GameState {
  const players: [PlayerState, PlayerState] = [state.players[0], state.players[1]]
  players[who] = patch(players[who])
  return { ...state, players } as GameState
}

/** 宣布结束（对手 `declaredEnd` ⇒ 引擎在 actionPhase 入口把行动权换回我方 = 强制窗口） */
function withDeclaredEnd(state: GameState, who: 0 | 1, value = true): GameState {
  return patchPlayer(state, who, (player) => ({ ...player, declaredEnd: value }))
}

/** 骰池换成 `count` 个万能骰（万能骰同时充当元素费与白费） */
function withDice(state: GameState, who: 0 | 1, count: number): GameState {
  return patchPlayer(state, who, (player) => ({
    ...player,
    dice: Array.from({ length: count }, () => DiceType.Omni),
  }))
}

/** 指定角色 HP（按数组下标，不改 maxHealth） */
function withHealth(state: GameState, who: 0 | 1, hp: readonly number[]): GameState {
  return patchPlayer(state, who, (player) => ({
    ...player,
    characters: player.characters.map((character, index) => {
      const value = hp[index]
      if (value === undefined) return character
      return { ...character, variables: { ...character.variables, health: value } }
    }),
  }))
}

/** 指定角色充能（星天之兆的 filter 依赖 `energy < maxEnergy`，爆发依赖满能） */
function withEnergy(state: GameState, who: 0 | 1, energy: number): GameState {
  return patchPlayer(state, who, (player) => ({
    ...player,
    characters: player.characters.map((character, index) =>
      index !== 0
        ? character
        : { ...character, variables: { ...character.variables, energy } },
    ),
  }))
}

/** 把指定侧的整副手牌换成这些 defId（实体 id 自造，保留 `StateSymbol` 契约） */
function withHand(state: GameState, who: 0 | 1, defIds: readonly number[]): GameState {
  let nextId = -3_000_000
  const hands = defIds.map((defId) => {
    const definition = data.entities.get(defId)
    if (definition === undefined) throw new Error(`fixture: 未知卡牌 ${defId}`)
    return {
      [StateSymbol]: "entity" as const,
      id: nextId--,
      definition,
      variables: {},
      attachments: [],
    } as unknown as PlayerState["hands"][number]
  })
  return patchPlayer(state, who, (player) => ({ ...player, hands }))
}

// ── 真实引擎驱动：捕获 / 执行一个 action 决策点（零 mock，引擎自己算 slate）─────

function rpcResponse(method: string, value: Record<string, unknown>): never {
  return { response: { $case: method, value: value as never } } as never
}

/** 我方选动作：按引擎给的候选表挑一个下标，并把该候选自带的骰支付原样回传 */
function answerAction(action: RpcAction, index: number): never {
  return rpcResponse("action", {
    chosenActionIndex: index,
    usedDice: [...action.autoSelectedDice],
  })
}

/** 对手/其它 RPC 的省事答复（本文件里对手已 `declaredEnd`，正常不会走到 action） */
function answerOther(request: { request?: { $case?: string; value?: Record<string, unknown> } }): never {
  const method = request.request?.$case ?? ""
  const value = request.request?.value ?? {}
  switch (method) {
    case "chooseActive": {
      const ids = (value.candidateIds as number[] | undefined) ?? []
      return rpcResponse("chooseActive", { activeCharacterId: ids[0] ?? 0 })
    }
    case "selectCard": {
      const ids = (value.candidateDefinitionIds as number[] | undefined) ?? []
      return rpcResponse("selectCard", { selectedDefinitionId: ids[0] ?? 0 })
    }
    case "rerollDice":
      return rpcResponse("rerollDice", { diceToReroll: [] })
    case "switchHands":
      return rpcResponse("switchHands", { removedHandIds: [] })
    default:
      return rpcResponse(method, {})
  }
}

/**
 * 从任意 state **续跑**并捕获下一个我方 action 决策点（引擎自己重算 slate / preview）。
 *
 * 与 `plan-player-io-tactical-guard.test.ts` 同一手法：拿到 RPC 后**永不返回**把对局挂住，
 * 再 `terminate()` 回收（悬挂中的 promise 不会泄漏到下一个用例，因为 Game 已终止）。
 */
async function captureActionPoint(initial: GameState): Promise<ActionPoint> {
  const game = new Game(initial)
  const captured: ActionPoint[] = []
  game.players[1].io = { notify: () => {}, rpc: (request: never) => Promise.resolve(answerOther(request)) } as never
  game.players[0].io = {
    notify: () => {},
    rpc: (request: { request?: { $case?: string; value?: Record<string, unknown> } }) => {
      if (request.request?.$case === "action" && captured.length === 0) {
        const actions = (request.request.value?.action ?? []) as RpcAction[]
        if (actions.length > 0) {
          captured.push({ state: game.state, actions })
          return new Promise(() => {}) // 永不返回：对局悬挂待 terminate
        }
      }
      return Promise.resolve(answerOther(request))
    },
  } as never
  void game.start().catch(() => null)
  for (let i = 0; i < 200_000 && captured.length === 0; i++) await new Promise((resolve) => setImmediate(resolve))
  try {
    game.terminate()
  } catch {
    // 悬挂中的对局被 terminate：预期
  }
  const point = captured[0]
  if (point === undefined) throw new Error("fixture: 没跑到 action 决策点")
  return point
}

/**
 * 在真实引擎里**真的执行**首步，并捕获执行后的下一个我方 action 决策点。
 *
 * 这是"新状态真实 RPC 重验"的关键：新 state 由引擎结算得到（HP/骰/能量都是真读数），
 * 不是手改出来的近似。`pick` 只按公开描述选候选下标（与真人从候选里挑动作同构）。
 */
async function executeAndCapture(
  initial: GameState,
  pick: (actions: readonly RpcAction[]) => number,
): Promise<{ before: ActionPoint; after: ActionPoint }> {
  const game = new Game(initial)
  const points: ActionPoint[] = []
  game.players[1].io = { notify: () => {}, rpc: (request: never) => Promise.resolve(answerOther(request)) } as never
  game.players[0].io = {
    notify: () => {},
    rpc: (request: { request?: { $case?: string; value?: Record<string, unknown> } }) => {
      if (request.request?.$case !== "action") return Promise.resolve(answerOther(request))
      const actions = (request.request.value?.action ?? []) as RpcAction[]
      if (actions.length === 0) return new Promise(() => {})
      const point: ActionPoint = { state: game.state, actions }
      points.push(point)
      if (points.length === 1) {
        const index = pick(actions)
        const chosen = actions[index]
        if (chosen === undefined) throw new Error(`fixture: 候选里没有下标 ${index}`)
        return Promise.resolve(answerAction(chosen, index))
      }
      return new Promise(() => {}) // 第二个决策点：捕获后挂住
    },
  } as never
  void game.start().catch(() => null)
  for (let i = 0; i < 400_000 && points.length < 2; i++) await new Promise((resolve) => setImmediate(resolve))
  try {
    game.terminate()
  } catch {
    // 悬挂中的对局被 terminate：预期
  }
  const before = points[0]
  const after = points[1]
  if (before === undefined) throw new Error("fixture: 没跑到首个 action 决策点")
  if (after === undefined) throw new Error("fixture: 首步执行后没跑到下一个 action 决策点")
  return { before, after }
}

// ── 计划与 RPC 驱动 ─────────────────────────────────────────────────────────

/** 一条最简单、可判定的计划：永远宣布结束（关掉求解器时的"原不同行动"） */
const RULES_DECLARE_END: DecisionRuleV1[] = [
  { priority: 1, then: { action_case: "declareEnd" }, reason: "原规则：收尾" },
]

function makePlan(rules: DecisionRuleV1[]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "lethalv4test01",
    parentPlanId: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    author: "manual",
    context: { deckCode: "lethal-v4-fixture", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
  }
}

interface IoOptions {
  side: 0 | 1
  rules?: DecisionRuleV1[]
  turnSolver?: TurnSolverOptions | null
  /** `attachGameContext` 注入的内部状态通道（求解器开启时应**一次都不被调用**） */
  stateProvider?: () => GameState
}

function makeIO(options: IoOptions): PlanPlayerIO {
  const rules = options.rules ?? RULES_DECLARE_END
  const io = new PlanPlayerIO({
    side: options.side,
    plan: makePlan(rules),
    gameData: data,
    ...(options.turnSolver === null || options.turnSolver === undefined
      ? {}
      : { turnSolver: options.turnSolver }),
    trace: {
      planId: "lethalv4test01",
      parentPlanId: null,
      side: options.side,
      opponentPolicy: "baseline",
      seed: 1,
    },
  })
  if (options.stateProvider !== undefined) {
    io.attachGameContext({ data, stateProvider: options.stateProvider })
  }
  return io
}

interface AskResult {
  chosen: number
  trace: PlanTraceFile
  entry: PlanTraceEntry
}

/** 走一次真实 action RPC：notify 视图 → rpc → 取最后一条 trace 条目 */
async function ask(io: PlanPlayerIO, view: PbViewState, actions: readonly RpcAction[]): Promise<AskResult> {
  io.notify({ state: view } as never)
  const response = await io.rpc(createRpcRequest("action", { action: actions as never }))
  if (response.response?.$case !== "action") throw new Error("unexpected response")
  const trace = io.getTraceFile()
  const entry = trace.entries.at(-1)
  if (entry === undefined) throw new Error("no trace entry")
  return { chosen: response.response.value.chosenActionIndex, trace, entry }
}

// ── 断言用的小工具（按公开描述定位候选，不信任下标）──────────────────────────

function indexOfCase(actions: readonly RpcAction[], actionCase: string): number {
  return actions.findIndex((action) => action.action?.$case === actionCase)
}

function indexOfSkill(actions: readonly RpcAction[], skillDefinitionId: number): number {
  return actions.findIndex(
    (action) => action.action?.$case === "useSkill" && action.action.value.skillDefinitionId === skillDefinitionId,
  )
}

function indexOfCard(actions: readonly RpcAction[], cardDefinitionId: number): number {
  return actions.findIndex(
    (action) => action.action?.$case === "playCard" && action.action.value.cardDefinitionId === cardDefinitionId,
  )
}

/** 对手出战角色实例 id（真实引擎读数；"同目标同实例"就是这一位） */
function opponentActiveId(state: GameState): number {
  return state.players[1].activeCharacterId
}

/** 某侧某角色实例的 HP（真实引擎读数） */
function hpOf(state: GameState, who: 0 | 1, id: number): number | undefined {
  const character = state.players[who].characters.find((c) => c.id === id)
  if (character === undefined) return undefined
  return Number((character.variables as Record<string, number>).health)
}

// ── 夹具：强制两步线（重云两次普攻 = 4 点，对手出战 4 HP ⇒ 恰好两步）───────────

/**
 * 强制窗口 + 恰好两步斩杀的局面。
 *
 * - 我方重云（1104）8 万能骰、空手；对手 `[1308, 1205]`、出战 1308 = 4 HP；
 * - 对手 `declaredEnd = true` ⇒ 行动权强行在我，两步之间不会插进对手应对
 *   （`effectiveActorOf` 的语义），故边界是 `forced_window` 而不是全覆盖；
 * - 普攻 11041 = 2 点物理，两步 4 点 = 恰好打空，**第二步才倒**（不是一步斩杀）。
 */
function twoStepLethalFixture(): GameState {
  const base = actionPhaseState({ myCharacters: [CHONGYUN], dice: 8 })
  let next = withOpponentCharacters(base, [OPP_FRONT, OPP_BACKUP], [4, 10])
  next = withDice(next, 0, 8)
  next = withDeclaredEnd(next, 1, true)
  return next
}

/** 首步（重云普攻）真的执行后：对手出战掉到 2 HP、我方骰 5 个、行动权仍在手 */
async function afterFirstNormalAttack(): Promise<{
  before: ActionPoint
  after: ActionPoint
  chosen: number
}> {
  const point = await captureActionPoint(twoStepLethalFixture())
  const playIndex = indexOfSkill(point.actions, CHONGYUN_NORMAL)
  expect(playIndex).toBeGreaterThanOrEqual(0)
  const driven = await executeAndCapture(point.state, (actions) => indexOfSkill(actions, CHONGYUN_NORMAL))
  return { before: driven.before, after: driven.after, chosen: playIndex }
}

// ── 1) 开关就是唯一差异：on 取强制两步线首步，off 走原不同行动 ─────────────────

describe("V4 斩杀链：turnSolver on 取得强制两步线首步，off 走原不同行动", () => {
  it("on ⇒ decision=lethal、首步 = 普攻 11041、边界 forced_window、两步第二步才倒", async () => {
    const point = await captureActionPoint(twoStepLethalFixture())
    const playIndex = indexOfSkill(point.actions, CHONGYUN_NORMAL)
    expect(playIndex).toBeGreaterThanOrEqual(0)

    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const { chosen, entry } = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)

    // 提交的就是**引擎 slate 里那个真实候选**（不是求解器自造的下标）
    expect(chosen).toBe(playIndex)
    const solver = entry.tacticalSolver
    expect(solver).toBeDefined()
    expect(solver!.decision).toBe("lethal")
    // 证明本身
    const proof = solver!.proof
    expect(proof).toBeDefined()
    expect(proof!.status).toBe("proven")
    expect(proof!.boundary).toBe("forced_window")
    expect(proof!.targetInstanceId).toBe(opponentActiveId(point.state))
    expect(proof!.steps).toHaveLength(2)
    // 首步 = 普攻，且第一击**没有**打倒（两步线而不是一步线）
    expect(proof!.steps[0]!.type).toBe("useSkill")
    expect(proof!.steps[0]!.definitionId).toBe(CHONGYUN_NORMAL)
    expect(proof!.steps[0]!.targetAliveAfter).toBe(true)
    // 第二步才倒，且是同一个目标实例
    expect(proof!.steps[1]!.actor).toBe(0)
    expect(proof!.steps[1]!.targetAliveAfter).toBe(false)
    // 强制窗口没有跨对手行动权 ⇒ 不跑分支
    expect(proof!.branches).toHaveLength(0)
    expect(proof!.responsesExplored).toBe(0)
  }, 120_000)

  it("on ⇒ 计划规则不冒充命中（matchedRule null、fallbackUsed false），归因只落 tacticalSolver", async () => {
    const point = await captureActionPoint(twoStepLethalFixture())
    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const { entry } = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)
    expect(entry.matchedRule).toBeNull()
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.method).toBe("action")
    // 首拍没有 prior ⇒ 不写 revalidation（"confirmed" 只属于重验那拍）
    expect(entry.tacticalSolver!.revalidation).toBeUndefined()
    // 证明成立 ⇒ 不得同时落弃权读数
    expect(entry.tacticalSolver!.proofStatus).toBeUndefined()
  }, 120_000)

  it("off ⇒ 走原规则（declareEnd），且完全不落 tacticalSolver", async () => {
    const point = await captureActionPoint(twoStepLethalFixture())
    const endIndex = indexOfCase(point.actions, "declareEnd")
    expect(endIndex).toBeGreaterThanOrEqual(0)

    const io = makeIO({ side: 0, turnSolver: null })
    const { chosen, entry } = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)

    expect(chosen).toBe(endIndex)
    expect(entry.matchedRule?.priority).toBe(1)
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.tacticalSolver).toBeUndefined()
  }, 120_000)

  it("两臂的唯一差异是开关：on 选中的动作 ≠ off 选中的动作", async () => {
    const point = await captureActionPoint(twoStepLethalFixture())
    const on = await ask(
      makeIO({ side: 0, turnSolver: TURN_SOLVER_ON }),
      exposeState(0, point.state) as PbViewState,
      point.actions,
    )
    const off = await ask(
      makeIO({ side: 0, turnSolver: null }),
      exposeState(0, point.state) as PbViewState,
      point.actions,
    )
    expect(on.chosen).not.toBe(off.chosen)
    expect(point.actions[on.chosen]!.action?.$case).toBe("useSkill")
    expect(point.actions[off.chosen]!.action?.$case).toBe("declareEnd")
  }, 120_000)
})

// ── 2) 新状态真实 RPC 重验剩余步骤：同目标同实例、不冒充规则命中 ───────────────

describe("V4 斩杀链：首步执行后在新状态上用真实 RPC 重验剩余步骤", () => {
  it("重验同一目标实例、剩余一步、revalidation=confirmed", async () => {
    const { before, after } = await afterFirstNormalAttack()
    // 首步真的被引擎结算了：对手出战 4 → 2 HP，我方骰 8 → 5
    const target = opponentActiveId(before.state)
    expect(hpOf(before.state, 1, target)).toBe(4)
    expect(hpOf(after.state, 1, target)).toBe(2)
    expect(after.state.players[0].dice).toHaveLength(5)

    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const first = await ask(io, exposeState(0, before.state) as PbViewState, before.actions)
    expect(first.entry.tacticalSolver!.decision).toBe("lethal")
    const firstProof = first.entry.tacticalSolver!.proof!

    // 同一个 IO 实例 ⇒ pendingProof 带着 target / continuations 进入下一拍
    const second = await ask(io, exposeState(0, after.state) as PbViewState, after.actions)
    const solver = second.entry.tacticalSolver!
    expect(solver.decision).toBe("lethal")
    expect(solver.revalidation).toBe("confirmed")
    expect(solver.proof!.status).toBe("proven")
    // 同目标同实例
    expect(solver.proof!.targetInstanceId).toBe(firstProof.targetInstanceId)
    expect(solver.proof!.targetInstanceId).toBe(opponentActiveId(after.state))
    // 剩余链就是首证的第二段（一步）
    expect(solver.proof!.steps).toHaveLength(1)
    expect(solver.proof!.steps[0]!.type).toBe("useSkill")
    expect(solver.proof!.steps[0]!.definitionId).toBe(CHONGYUN_NORMAL)
    expect(solver.proof!.steps[0]!.targetIds).toEqual(firstProof.steps[1]!.targetIds)
    // 新拍的提交动作 = 引擎 slate 里那一个真实候选
    expect(second.chosen).toBe(indexOfSkill(after.actions, CHONGYUN_NORMAL))
    // 仍然不冒充规则命中
    expect(second.entry.matchedRule).toBeNull()
    expect(second.entry.fallbackUsed).toBe(false)
  }, 180_000)

  it("重验拍提交后目标真的倒下（引擎读数），不是纸上结论", async () => {
    const { after } = await afterFirstNormalAttack()
    const target = opponentActiveId(after.state)
    const driven = await executeAndCapture(after.state, (actions) => indexOfSkill(actions, CHONGYUN_NORMAL))
    expect(hpOf(driven.after.state, 1, target)).toBe(0)
    expect(driven.after.state.players[1].characters.find((c) => c.id === target)?.variables.alive).toBe(0)
  }, 180_000)
})

// ── 3) 扰动新公开棋面令余链无效 ⇒ release，交还规则 ───────────────────────────

describe("V4 斩杀链：扰动新公开棋面令余链无效 ⇒ release 交还规则", () => {
  /**
   * 扰动只动**公开可确定**的量：把对手出战角色的 HP 从 2 抬回 10（HP 是公开读数）。
   * 剩余 5 骰只够再打一发普攻（3 骰，2 点），打不空 10 HP ⇒ 余链不成立。
   */
  it("revalidation=released、decision 退回 rule_chain、最终动作由规则给出", async () => {
    const { before, after } = await afterFirstNormalAttack()
    const target = opponentActiveId(after.state)
    const perturbed = withHealth(after.state, 1, [10, 10])
    const point = await captureActionPoint(perturbed)
    expect(hpOf(point.state, 1, target)).toBe(10)

    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const first = await ask(io, exposeState(0, before.state) as PbViewState, before.actions)
    expect(first.entry.tacticalSolver!.decision).toBe("lethal")

    const released = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)
    const solver = released.entry.tacticalSolver!
    // 旧锁/旧尾步不得被沿用：本拍明确是"释放"
    expect(solver.revalidation).toBe("released")
    expect(solver.decision).toBe("rule_chain")
    expect(solver.decision).not.toBe("lethal")
    // 证明没有成立（若落了证明读数，状态必须是未证成）
    expect(solver.proof?.status ?? "unknown").not.toBe("proven")
    // 动作交还给计划规则
    const endIndex = indexOfCase(point.actions, "declareEnd")
    expect(released.chosen).toBe(endIndex)
    expect(released.entry.matchedRule?.priority).toBe(1)
    expect(released.entry.fallbackUsed).toBe(false)
  }, 180_000)

  it("扰动前的首证与扰动后的新拍是两次独立证明（不是复用同一份 proof）", async () => {
    const { before, after } = await afterFirstNormalAttack()
    const perturbed = await captureActionPoint(withHealth(after.state, 1, [10, 10]))
    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const first = await ask(io, exposeState(0, before.state) as PbViewState, before.actions)
    const second = await ask(io, exposeState(0, perturbed.state) as PbViewState, perturbed.actions)
    expect(first.entry.tacticalSolver!.proof).not.toBe(second.entry.tacticalSolver!.proof)
    expect(first.entry.tacticalSolver!.proof!.status).toBe("proven")
    expect(second.entry.tacticalSolver!.proof!.status).not.toBe("proven")
  }, 180_000)
})

// ── 4) 零全知：隐藏面置换不影响同一公开输入 ───────────────────────────────────

describe("V4 斩杀链：隐藏对手手牌 / 双方牌序 / seed 游标置换不影响同一公开输入", () => {
  /**
   * 两份局面**公开视图逐字节相同**，只有隐藏面不同：
   * - 对手手牌换成不同 defId（视图里按 `definitionId: 0` 隐藏，只留张数与实体 id）；
   * - 双方牌堆按位置换构成（视图里牌堆条目一律隐藏）；
   * - `config.randomSeed` 与 `iterators.random`（视图根本不暴露）。
   */
  function hiddenVariant(state: GameState, variant: 0 | 1): GameState {
    const pileDefIds = variant === 0 ? [332004, 332006, 332007] : [332007, 332004, 332006]
    const oppHandDefIds = variant === 0 ? [332004, 332005] : [332006, 332007]
    const withPile = (base: GameState, who: 0 | 1): GameState =>
      patchPlayer(base, who, (player) => {
        const pile = pileDefIds.map((defId, index) => {
          const definition = data.entities.get(defId)
          if (definition === undefined) throw new Error(`fixture: 未知卡牌 ${defId}`)
          return {
            [StateSymbol]: "entity" as const,
            id: -4_000_000 - index,
            definition,
            variables: {},
            attachments: [],
          } as unknown as PlayerState["pile"][number]
        })
        return { ...player, pile, initialPile: [] }
      })
    // 对手手牌：同样两张、同实体 id，只有 defId 不同（视图里两者都不可见）
    const withOpponentHand = (base: GameState): GameState =>
      patchPlayer(base, 1, (player) => {
        const hands = oppHandDefIds.map((defId, index) => {
          const definition = data.entities.get(defId)
          if (definition === undefined) throw new Error(`fixture: 未知卡牌 ${defId}`)
          return {
            [StateSymbol]: "entity" as const,
            id: -5_000_000 - index,
            definition,
            variables: {},
            attachments: [],
          } as unknown as PlayerState["hands"][number]
        })
        return { ...player, hands }
      })
    let next = withPile(withPile(state, 0), 1)
    next = withOpponentHand(next)
    // 种子与游标：视图不暴露；置换它们不得改变任何决策
    return {
      ...next,
      config: { ...next.config, randomSeed: variant === 0 ? 12345 : 987654 },
      iterators: { ...next.iterators, random: variant === 0 ? 1 : 424242 },
    } as GameState
  }

  it("两份视图逐字节相同（隐藏面没有泄漏进公开投影）", async () => {
    const series = await captureActionPoint(twoStepLethalFixture())
    const a = hiddenVariant(series.state, 0)
    const b = hiddenVariant(series.state, 1)
    expect(JSON.stringify(exposeState(0, a))).toBe(JSON.stringify(exposeState(0, b)))
    // 隐藏面确实不同（否则这条用例等于没测）
    expect(a.players[1].hands.map((c) => c.definition.id)).not.toEqual(b.players[1].hands.map((c) => c.definition.id))
    expect(a.config.randomSeed).not.toBe(b.config.randomSeed)
    expect(a.iterators.random).not.toBe(b.iterators.random)
  }, 180_000)

  it("同一公开输入 ⇒ 选择与归因逐字节相同", async () => {
    const series = await captureActionPoint(twoStepLethalFixture())
    const a = await captureActionPoint(hiddenVariant(series.state, 0))
    const b = await captureActionPoint(hiddenVariant(series.state, 1))
    expect(JSON.stringify(exposeState(0, a.state))).toBe(JSON.stringify(exposeState(0, b.state)))

    const ioA = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const ioB = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const resultA = await ask(ioA, exposeState(0, a.state) as PbViewState, a.actions)
    const resultB = await ask(ioB, exposeState(0, b.state) as PbViewState, b.actions)

    expect(resultA.chosen).toBe(resultB.chosen)
    expect(JSON.stringify(resultA.entry.tacticalSolver)).toBe(JSON.stringify(resultB.entry.tacticalSolver))
    expect(resultA.entry.matchedRule).toEqual(resultB.entry.matchedRule)
    // 而且这一拍确实是斩杀拍（不是"两边都弃权所以相等"）
    expect(resultA.entry.tacticalSolver!.decision).toBe("lethal")
  }, 180_000)
})

describe("V4 direct RPC damage certificate", () => {
  it("certifies the same lethal normal attack with different hidden hands, pile order and RNG", async () => {
    const root = withDeclaredEnd(withOpponentCharacters(actionPhaseState({ myCharacters: [1407] }), [1203, 2301], [2, 10]), 1, true)
    async function play(variant: boolean) {
      const hand = withHand(root, 1, variant ? [332005, 332004] : [332006, 332007])
      const state = patchPlayer(hand, 0, p => ({ ...p, pile: (variant ? [...hand.players[1].hands].reverse() : hand.players[1].hands).map((c, i) => ({ ...c, id: -7_000_000 - i })) }))
      const point = await captureActionPoint({ ...state, iterators: { ...state.iterators, random: variant ? 82 : 42 } })
      const view = exposeState(0, point.state)
      const result = await ask(makeIO({ side: 0, turnSolver: TURN_SOLVER_ON, stateProvider: () => { throw new Error("not public") } }), view, point.actions)
      expect(result.chosen).toBe(indexOfSkill(point.actions, 14071))
      expect(result.entry.tacticalSolver?.proof).toMatchObject({ status: "proven", note: "certified-live-rpc-preview", targetKind: "character", targetInstanceId: view.player[1].activeCharacterId })
      const executed = await executeAndCapture(point.state, actions => indexOfSkill(actions, 14071))
      expect(executed.after.state.players[1].characters.find(c => c.id === view.player[1].activeCharacterId)?.variables.alive).toBe(0)
      return JSON.stringify({ view, proof: result.entry.tacticalSolver, chosen: result.chosen })
    }
    expect(await play(false)).toBe(await play(true))
  })

  it("rejects an incomplete lethal preview, a prohibited candidate, and an unaudited skill", async () => {
    const { previewLethal } = await import("./tactical-preview-lethal.js")
    const { tacticalBudgetOf } = await import("./turn-solver.js")
    const root = withOpponentCharacters(actionPhaseState({ myCharacters: [1407] }), [1203, 2301], [2, 10])
    const point = await captureActionPoint(root)
    const view = exposeState(0, point.state)
    const candidate = point.actions[indexOfSkill(point.actions, 14071)]
    const run = (candidates: readonly RpcAction[]) => previewLethal({ view, side: 0, data, budget: tacticalBudgetOf(TURN_SOLVER_ON), candidates: candidates.map((action, index) => ({ index, action })) })
    expect(run([candidate])).toBeDefined()
    expect(run([])).toBeUndefined()
    expect(run([{ ...candidate, preview: candidate.preview.filter(p => p.mutation?.$case !== "modifyEntityVar" || p.mutation.value.variableName !== "health") }])).toBeUndefined()
    if (candidate.action?.$case !== "useSkill") throw new Error("not a skill")
    expect(run([{ ...candidate, action: { $case: "useSkill", value: { ...candidate.action.value, skillDefinitionId: 22013 } } }])).toBeUndefined()
    // Keep the very same lethal-looking slate while making a real immunity status
    // visible. Even a favorable preview cannot bypass the zero-health listener audit.
    const def = data.entities.get(124014)!
    const immune = patchPlayer(point.state, 1, p => ({ ...p, characters: p.characters.map(c => c.id !== p.activeCharacterId ? c : {
      ...c, entities: [...c.entities, { [StateSymbol]: "entity", definition: def, variables: {}, attachments: [], id: -10_000_000 }],
    }) }))
    const immunePoint = await captureActionPoint(immune)
    const protectedView = exposeState(0, immunePoint.state)
    for (const attack of [candidate, immunePoint.actions[indexOfSkill(immunePoint.actions, 14071)]]) {
      const guarded = previewLethal({ view: protectedView, side: 0, data, candidates: [{ index: 0, action: attack }], budget: tacticalBudgetOf(TURN_SOLVER_ON) })
      expect(guarded).toBeUndefined()
    }
  })
})

// ── 5) solver 不访问内部状态：stateProvider 抛错且从不被调用 ────────────────────

describe("V4 斩杀链：stateProvider 证明求解器不访问引擎内部状态", () => {
  it("注入的 stateProvider 一次都不被调用（抛错也不影响决策）", async () => {
    const point = await captureActionPoint(twoStepLethalFixture())
    let calls = 0
    const io = makeIO({
      side: 0,
      turnSolver: TURN_SOLVER_ON,
      stateProvider: () => {
        calls += 1
        throw new Error("synthetic: solver must not read the internal GameState")
      },
    })
    const { chosen, entry } = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)

    // 通道从未被触碰 ⇒ 求解器只吃公开视图
    expect(calls).toBe(0)
    expect(chosen).toBe(indexOfSkill(point.actions, CHONGYUN_NORMAL))
    expect(entry.tacticalSolver!.decision).toBe("lethal")
    expect(entry.matchedRule).toBeNull()
  }, 120_000)

  it("有 / 无（抛错的）provider 时决策与归因完全相同", async () => {
    const point = await captureActionPoint(twoStepLethalFixture())
    const without = await ask(
      makeIO({ side: 0, turnSolver: TURN_SOLVER_ON }),
      exposeState(0, point.state) as PbViewState,
      point.actions,
    )
    let calls = 0
    const withThrowing = await ask(
      makeIO({
        side: 0,
        turnSolver: TURN_SOLVER_ON,
        stateProvider: () => {
          calls += 1
          throw new Error("synthetic: solver must not read the internal GameState")
        },
      }),
      exposeState(0, point.state) as PbViewState,
      point.actions,
    )
    expect(calls).toBe(0)
    expect(withThrowing.chosen).toBe(without.chosen)
    expect(JSON.stringify(withThrowing.entry.tacticalSolver)).toBe(JSON.stringify(without.entry.tacticalSolver))
    expect(withThrowing.entry.stateSignature).toBe(without.entry.stateSignature)
    // 两臂都必须真的**走到斩杀**，否则"相同"只是因为两边都没决策（空洞相等）
    expect(without.entry.tacticalSolver!.decision).toBe("lethal")
    expect(withThrowing.entry.tacticalSolver!.decision).toBe("lethal")
  }, 120_000)

  it("对照：关掉求解器时通道照常被使用（说明上面的 0 次是开关语义，不是通道本身坏了）", async () => {
    const point = await captureActionPoint(twoStepLethalFixture())
    let calls = 0
    const io = makeIO({
      side: 0,
      turnSolver: null,
      stateProvider: () => {
        calls += 1
        return point.state
      },
    })
    await ask(io, exposeState(0, point.state) as PbViewState, point.actions)
    expect(calls).toBeGreaterThan(0)
  }, 120_000)
})

// ── 6) 锁后续手牌：三步线（普攻 → 星天之兆 → 爆发）─────────────────────────────

describe("V4 斩杀链：锁后续手牌（普攻 → 星天之兆 332008 → 重云爆发）", () => {
  /**
   * 局面（真实引擎 + 公开可确定的强制）：
   * - 我方重云 1104，出战、8 万能骰、**充能 1/3**、手牌恰好一张 332008；
   * - 对手 `[1308, 1205]`，出战 1308 = 9 HP，`declaredEnd = true`；
   * - 三步线：普攻 11041（2 物理，充能 1→2）→ 星天之兆（+1 充能 → 3 满）→ 爆发 11043
   *   （7 冰）。合计 9 点 = 恰好打空。
   * - 骰：3 + 2 + 3 = 8，与骰池恰好相等 ⇒ 链上每一步都必须真的付得起，不能靠剩余骰蒙。
   *
   * 这条腿的**前提**是审计表把 332008 收进 `cards`、把 11041/11042/11043 收进 `skills`；
   * 未落地时这里会因 `full === false` 而失败（真实的生产口径信号，不放宽）。
   */
  function lockChainFixture(): GameState {
    const base = actionPhaseState({ myCharacters: [CHONGYUN], dice: 8 })
    let next = withOpponentCharacters(base, [OPP_FRONT, OPP_BACKUP], [9, 10])
    next = withDice(next, 0, 8)
    next = withEnergy(next, 0, 1)
    next = withHand(next, 0, [CARD_STARSIGNS])
    next = withDeclaredEnd(next, 1, true)
    return next
  }

  it("不能依赖手牌策略禁止的星天之兆来证明首步普攻", async () => {
    const point = await captureActionPoint({ ...lockChainFixture(), roundNumber: 3 })
    const io = new PlanPlayerIO({ side: 0, plan: { ...makePlan(RULES_DECLARE_END), version: "GamePlanV2", intents: [],
      handPolicy: { latePlayMaxRound: [{ cardDefId: CARD_STARSIGNS, round: 2 }] } }, gameData: data, turnSolver: TURN_SOLVER_ON,
      trace: { planId: "lethalv4test01", parentPlanId: null, side: 0, opponentPolicy: "baseline", seed: 1 } })
    const result = await ask(io, exposeState(0, point.state), point.actions)
    expect(result.entry.tacticalSolver?.decision).toBe("rule_chain")
    expect(result.chosen).toBe(indexOfCase(point.actions, "declareEnd"))
  })

  it("首证三步、第 2 步是星天之兆、它进 lockedCards（lethal-chain-required）", async () => {
    const point = await captureActionPoint(lockChainFixture())
    // 充能 1 时爆发**在候选表里但不可提交**（引擎自己标 NO_ENERGY），星天之兆可打
    const burstIndex = indexOfSkill(point.actions, CHONGYUN_BURST)
    expect(burstIndex).toBeGreaterThanOrEqual(0)
    expect(point.actions[burstIndex]!.validity).toBe(ActionValidity.NO_ENERGY)
    const starsignsIndex = indexOfCard(point.actions, CARD_STARSIGNS)
    expect(starsignsIndex).toBeGreaterThanOrEqual(0)
    expect(point.actions[starsignsIndex]!.validity).toBe(ActionValidity.VALID)

    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const { chosen, entry } = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)
    const solver = entry.tacticalSolver!
    // 这份局面要求认证审计面覆盖重云技能与 332008；未覆盖时生产会落 uncertified-view
    expect(
      solver.proof?.status ?? solver.proofStatus ?? "none",
      "认证审计面未覆盖该局面时无法走到证明（blockers 见 openTrustedActionClone().certification）",
    ).toBe("proven")
    expect(solver.decision).toBe("lethal")
    const proof = solver.proof!
    expect(proof.boundary).toBe("forced_window")
    // 链首是普攻（不是那张牌）
    expect(proof.steps[0]!.type).toBe("useSkill")
    expect(proof.steps[0]!.definitionId).toBe(CHONGYUN_NORMAL)
    expect(chosen).toBe(indexOfSkill(point.actions, CHONGYUN_NORMAL))
    // 三步链：普攻 → 星天之兆 → 爆发
    expect(proof.steps).toHaveLength(3)
    expect(proof.steps[1]!.type).toBe("playCard")
    expect(proof.steps[1]!.definitionId).toBe(CARD_STARSIGNS)
    expect(proof.steps[2]!.type).toBe("useSkill")
    expect(proof.steps[2]!.definitionId).toBe(CHONGYUN_BURST)
    expect(proof.steps[2]!.targetAliveAfter).toBe(false)
    // 后续步要打的牌被锁住（执行层调和时不得弃掉）
    expect(proof.lockedCards).toHaveLength(1)
    expect(proof.lockedCards[0]!.defId).toBe(CARD_STARSIGNS)
    expect(proof.lockedCards[0]!.reason).toBe("lethal-chain-required")
    expect(proof.lockedCards[0]!.cardId).toBe(proof.steps[1]!.cardId)
    // 不冒充规则命中
    expect(entry.matchedRule).toBeNull()
  }, 180_000)

  it("首步执行后锁牌仍在手上，新一拍的剩余链以该牌为首步且 revalidation=confirmed", async () => {
    const point = await captureActionPoint(lockChainFixture())
    const driven = await executeAndCapture(point.state, (actions) => indexOfSkill(actions, CHONGYUN_NORMAL))
    // 首步真的结算：对手 9 → 7 HP；重云充能 1 → 2（技能使用后 +1）
    const target = opponentActiveId(point.state)
    expect(hpOf(driven.after.state, 1, target)).toBe(7)
    expect(driven.after.state.players[0].characters[0]!.variables.energy).toBe(2)
    // 锁牌没有被这次出招消耗掉（仍在手上）
    expect(driven.after.state.players[0].hands.map((c) => c.definition.id)).toContain(CARD_STARSIGNS)

    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const first = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)
    expect(
      first.entry.tacticalSolver!.proof?.status ?? first.entry.tacticalSolver!.proofStatus ?? "none",
      "认证审计面未覆盖该局面时无法走到证明（blockers 见 openTrustedActionClone().certification）",
    ).toBe("proven")
    const firstProof = first.entry.tacticalSolver!.proof!
    const lockInstance = firstProof.lockedCards[0]!.cardId

    const second = await ask(io, exposeState(0, driven.after.state) as PbViewState, driven.after.actions)
    const solver = second.entry.tacticalSolver!
    expect(solver.decision).toBe("lethal")
    expect(solver.revalidation).toBe("confirmed")
    // 同目标同实例
    expect(solver.proof!.targetInstanceId).toBe(firstProof.targetInstanceId)
    // 剩余链的首步就是那张被锁的牌（同一张实例）
    expect(solver.proof!.steps[0]!.type).toBe("playCard")
    expect(solver.proof!.steps[0]!.cardId).toBe(lockInstance)
    expect(solver.proof!.steps[0]!.definitionId).toBe(CARD_STARSIGNS)
    expect(second.chosen).toBe(indexOfCard(driven.after.actions, CARD_STARSIGNS))
    expect(second.entry.matchedRule).toBeNull()
  }, 240_000)
})

// ── 7) 结束阶段斩杀对照：生产 action 克隆里强制 declareEnd → 认证 endPhase 投影 ─────

describe("V4 结束阶段斩杀对照：action 克隆强制 declareEnd 由认证 endPhase 投影结算", () => {
  /**
   * 局面（干净、全审计、无抽牌风险）：
   * - 我方重云 1104（审计角色）、**原版奥兹 114011** 在召唤区、0 骰、空手、牌堆空；
   * - 对手**只剩一名**角色 1308（1 HP）、`declaredEnd = true`、空手、牌堆空；
   * - 于是"我方 `declareEnd`"是双方都已结束 ⇒ 引擎紧接着跑结束阶段，奥兹的
   *   `endPhaseDamage(Electro, 1)` 打 1 点 ⇒ 最后一名敌人倒下 ⇒ 终局。
   *
   * 这条线只能由**生产接线**成立：`canSettle`（双方牌堆空 + 敌方空手）为真时
   * `PlanPlayerIO` 才把 `endPhase.settle = settleCertifiedCloneEndPhase` 注入求解器，
   * 求解器才敢把 `declareEnd` 当链的一步并把结算读数写进该步的 `endPhaseSettlement`。
   */
  const OZ = 114011

  function endPhaseLethalFixture(options: { opponentDeclaredEnd: boolean }): GameState {
    const base = actionPhaseState({ myCharacters: [CHONGYUN], dice: 0, mySummons: [OZ] })
    // 对手只剩一人、1 HP（奥兹 1 点雷伤恰好打空）
    let next = withOpponentCharacters(base, [OPP_FRONT], [1])
    next = withDice(next, 0, 0)
    next = withDice(next, 1, 0)
    next = withDeclaredEnd(next, 0, false)
    next = withDeclaredEnd(next, 1, options.opponentDeclaredEnd)
    return next
  }

  it("对手已结束 ⇒ 提交 declareEnd，proof.steps 带 endPhaseSettlement（winner 我方）且实体单体正确", async () => {
    const point = await captureActionPoint(endPhaseLethalFixture({ opponentDeclaredEnd: true }))
    const endIndex = indexOfCase(point.actions, "declareEnd")
    expect(endIndex).toBeGreaterThanOrEqual(0)
    // 0 骰 + 空手 ⇒ 唯一**可提交**的动作是 declareEnd（技能仍会列出但 validity=NO_DICE）
    // 也就是说这条线只可能由结束阶段收尾，不存在"行动相位内打死"的替代解释
    const committable = point.actions.filter((action) => action.validity === ActionValidity.VALID)
    expect(committable.map((action) => action.action?.$case)).toEqual(["declareEnd"])

    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const { chosen, entry } = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)
    const solver = entry.tacticalSolver!
    /**
     * 断言的**是生产口径**：这条线成立要求认证投影给出 `settled`。
     *
     * 现状实测（不是推测）：`settleCertifiedCloneEndPhase` 在本 fixture 上直接返回
     * `{status:"unknown", reason:"unexpected-game-end-shape"}`，于是求解器把 declareEnd 记为
     * `end-phase-unsupported`、`proof.status === "unknown"`。原因是引擎在本局面下进入
     * `gameEnd` 后**没有再发 `setWinner`**，而是连发 `setPlayerFlag`（实测序列：
     * `setPlayerFlag ×4 → clearRoundLogs → stepRound`，首次观测时 `wiped=1` 且
     * `winner` 已一致为 0）。投影的状态机要求"非 setWinner 的 gameEnd 观测只允许出现一次、
     * 之后必须等到 setWinner"，第二次就弃权。
     */
    expect(
      solver.proof?.status ?? solver.proofStatus ?? "none",
      "认证 endPhase 投影未给出 settled（实测 reason 见上）⇒ 这条线只能落 end-phase-unsupported",
    ).toBe("proven")

    expect(chosen).toBe(endIndex)
    expect(solver.decision).toBe("lethal")
    const proof = solver.proof!
    // 结论**依赖**结束阶段结算
    expect(proof.endPhase).toBe("included")
    // 链末一步是 declareEnd，且该步携带结算读数
    const last = proof.steps.at(-1)!
    expect(last.type).toBe("declareEnd")
    const settlement = last.endPhaseSettlement
    expect(settlement).toBeDefined()
    // 终局判给结算方
    expect(settlement!.winner).toBe(0)
    expect(settlement!.goalReached).toBe(true)
    // 实体单体正确：死的**只有**那一名单体敌人实例
    const enemyIds = point.state.players[1].characters.map((c) => c.id)
    expect(enemyIds).toHaveLength(1)
    expect(settlement!.deadInstanceIds).toEqual([enemyIds[0]!])
    // 该步的击杀读数取"结算之后"，不是宣布结束那一刻
    expect(last.targetAliveAfter).toBe(false)
    expect(last.targetHpAfter).toBe(0)
    expect(last.opponentsAliveAfter).toBe(0)
    // 不冒充规则命中
    expect(entry.matchedRule).toBeNull()
  }, 240_000)

  it("对手仍能行动 ⇒ 没有这条 endPhase 强证据（declareEnd 之后是对手一拍，不是结束阶段）", async () => {
    const point = await captureActionPoint(endPhaseLethalFixture({ opponentDeclaredEnd: false }))
    const endIndex = indexOfCase(point.actions, "declareEnd")
    expect(endIndex).toBeGreaterThanOrEqual(0)

    const io = makeIO({ side: 0, turnSolver: TURN_SOLVER_ON })
    const { chosen, entry } = await ask(io, exposeState(0, point.state) as PbViewState, point.actions)
    const solver = entry.tacticalSolver
    // 该局面除 declareEnd 外无合法动作、对手又未结束 ⇒ 求解器根本不进候选
    expect(solver).toBeDefined()
    expect(solver!.decision).not.toBe("lethal")
    expect(solver!.decision).toBe("rule_chain")
    expect(solver!.proofStatus).toBe("no-eligible-action")
    // 没有证明，也就没有任何 endPhaseSettlement 读数
    expect(solver!.proof).toBeUndefined()
    // 动作交还计划规则
    expect(chosen).toBe(endIndex)
    expect(entry.matchedRule?.priority).toBe(1)
  }, 240_000)
})
