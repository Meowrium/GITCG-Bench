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
 * V4 回合内求解器 —— **真正 end-to-end** 的 PlanPlayerIO 集成测试（`turnSolver` 开启）。
 *
 * 与 `tactical-card-guard.test.ts`（纯单元、探针是 `vi.fn()`）的分工：本文件**不 mock
 * 任何东西**，全部经由 `PlanPlayerIO.rpc(createRpcRequest("action", …))` 的公开 RPC 面驱动，
 * 影子求值走真实 `PlanPlayerIO` 分支（`forkShadow`），产骰枚举走真实引擎
 * （`diceProbeAfter`），归因读真实 `plan_trace` collector。
 *
 * 覆盖（提案 stage2 验收清单的产骰与延后两腿）：
 * 1. **R1 `330002` 磐岩盟契 ×21 结果全 end ⇒ `block`**：后续规则获选、被拦规则**不**写成
 *    `thenMiss` 也**不**出现在 `matchedRule`、`guards` 只一条（不递归）、trace 只一条、下一拍正常；
 * 2. **只有部分骰色能消费 ⇒ `abstain`**（混合路径一律弃权，不阻断原规则：卡照打）；
 * 3. **固定产骰全部被消费 ⇒ `allow`**（`331301` 交织之火 → 下拍 1 费牌消费）；
 * 4. **`331802` 岩与契约延后投资不拦**：R4 雷神 2HP + 申鹤 10HP 满能（提案 L132–134 的
 *    零误杀反例，`game-0001` R4）⇒ `abstain`，卡照打；
 * 5. **反全知**：公开视图完全相同、只置换隐藏信息（对手手牌 / 牌库顺序）⇒ 选择与归因逐字节一致。
 *
 * ## 局面是怎么"控"的（不读任何冻结产物）
 *
 * 全部 fixture 由**真实引擎**产出：`createSeededInitialState`（固定 raw seed ⇒ 固定洗牌与
 * 骰子流）→ 在**可变 GameState 克隆**上做最小强制改写（骰池清零 / 手牌换成目标 defId /
 * 摘掉存骰支援 / 压血）→ 再用 `new Game(state)` **续跑**到下一个 action 决策点，由引擎
 * **自己重算** slate 与 preview。故 RPC 面永远是引擎真形，测试不手搓候选。
 *
 * 不读 `H` / `H_v4`、不读任何 output 目录、不写盘、不调模型。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, StateSymbol, exposeState, type DeckConfig, type GameData, type GameState, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { DiceType, createRpcRequest } from "@gi-tcg/typings"
import { cloneMutableState } from "../../mcts/engine-continuation.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import { diceProbeAfterDetailed } from "./tactical-dice-slate.js"
import type { RpcAction } from "./action-match.js"
import type { PbViewState } from "./fields.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import { TURN_SOLVER_VERSION, type TurnSolverOptions } from "./evolution/turn-solver-config.js"
import type { PlanTraceEntry, PlanTraceFile } from "./trace.js"

// ── 真实牌组（DECK0 含 330002 秘传 + 331301 交织之火 + 331302 热诚之火 + 332004 运筹帷幄）──
const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

/** 提案 L116 的硬边界：最多 3 步、64 节点（本文件用同一份已校验配置，不自己编数字） */
const TURN_SOLVER_ON: TurnSolverOptions = Object.freeze({
  enabled: true,
  version: TURN_SOLVER_VERSION,
  maxDepth: 3,
  maxNodes: 64,
  maxBranches: 4,
})

/** 关闭态（与 `resolveTurnSolverOptions(undefined)` 逐字段同值；预算在关闭态是惰性旋钮） */
const TURN_SOLVER_OFF: TurnSolverOptions = Object.freeze({
  enabled: false,
  version: TURN_SOLVER_VERSION,
  maxDepth: 3,
  maxNodes: 64,
  maxBranches: 4,
})

// 受护栏的卡（与 tactical-card-guard.ts 的 isGuardedPlay 同集合，测试侧只读引用）
const CARD_LEGEND_ROCK = 330002 // 磐岩盟契：0 费秘传，dice===0 才能打，生成 2 个不同基础元素骰
const CARD_COVENANT = 331802 // 岩与契约：3 费延后投资（下回合开始生成 3 万能）
const CARD_WOVEN_PYRO = 331301 // 元素共鸣·交织之火：0 费，生成 1 个火骰（固定产骰）
const CARD_FERVENT_PYRO = 331302 // 元素共鸣·热诚之火：1 火骰（下拍消费面：只有带火骰时才付得起）
const CARD_SUMERU = 321010 // 须弥城（支援）：带 modifyAction2 类行动改造副作用
const CARD_STRATEGIZE = 332004 // 运筹帷幄：1 骰（下拍消费面：任意单骰都付得起）
/** 存骰转化支援：存在时产骰护栏一律弃权（提案模块二的立本/桓那兰那豁免） */
const STORAGE_SUPPORTS = new Set([322008, 321011])

// ── fixture：真实引擎 + 最小强制改写 + 引擎重算 slate ────────────────────────

/** 某一侧手牌里所有卡换成指定 defId（保留实体 id / StateSymbol ⇒ 引擎 id 空间不被污染） */
function forceHand(state: GameState, side: 0 | 1, defIds: readonly number[]): GameState {
  const cloned = cloneMutableState(state)
  const player = cloned.players[side]
  const hands = [...player.hands] as unknown as Array<{ definition: unknown }>
  defIds.forEach((defId, i) => {
    const definition = data.entities.get(defId)
    if (!definition) throw new Error(`fixture: unknown defId ${defId}`)
    if (hands[i] === undefined) throw new Error(`fixture: hand has only ${hands.length} cards, need index ${i}`)
    hands[i] = { ...hands[i], definition }
  })
  ;(player as unknown as { hands: unknown }).hands = hands
  return cloned
}

/** 直接把骰池设成给定骰面（0 骰 = 330002 的打出前提；3 万能 = 331802 的付费前提） */
function setDice(state: GameState, side: 0 | 1, dice: readonly DiceType[]): GameState {
  const cloned = cloneMutableState(state)
  ;(cloned.players[side] as unknown as { dice: DiceType[] }).dice = [...dice]
  return cloned
}

/** 摘掉存骰转化支援（立本 / 桓那兰那）⇒ 护栏的 `storage` 为 false */
function withoutStorage(state: GameState, side: 0 | 1): GameState {
  const cloned = cloneMutableState(state)
  const player = cloned.players[side]
  ;(player as unknown as { supports: unknown[] }).supports = player.supports.filter(
    (s) => !STORAGE_SUPPORTS.has(s.definition.id),
  )
  return cloned
}

/** 压指定角色的 HP（按出战角色顺序取；`energy` 为满能形态用） */
function setCharacterHp(state: GameState, side: 0 | 1, index: number, hp: number): GameState {
  const cloned = cloneMutableState(state)
  const character = cloned.players[side].characters[index]
  if (!character) throw new Error(`fixture: side ${side} has no character #${index}`)
  ;(character.variables as unknown as { health: number }).health = hp
  return cloned
}

/** 置角色存活位（`exposeState` 的 `defeated = !variables.alive`，见 core/src/io.ts:597） */
function setCharacterAlive(state: GameState, side: 0 | 1, index: number, alive: boolean): GameState {
  const cloned = cloneMutableState(state)
  const character = cloned.players[side].characters[index]
  if (!character) throw new Error(`fixture: side ${side} has no character #${index}`)
  // Engine queries test the numeric variable alive=1, not a JS boolean.
  const vars = character.variables as { alive: number; health: number }
  vars.alive = alive ? 1 : 0
  if (!alive) vars.health = 0
  return cloned
}

/**
 * 把对手压成「仅存 1 人且残血」：这是**己方本回合可确定性终结全部剩余敌方角色**的最小局面
 * （团队终局证明 `targetKind === "team"` 的正例形态），与 R4 的「后台尚有 10 HP 能撑到
 * 下回合」负对照共用同一套判定入口。
 */
function opponentLastStand(state: GameState, hp = 1): GameState {
  const side = state.currentTurn
  const opponent = (1 - side) as 0 | 1
  let next = state
  const count = next.players[opponent].characters.length
  for (let i = 1; i < count; i++) next = setCharacterAlive(next, opponent, i, false)
  next = setCharacterAlive(next, opponent, 0, true)
  return setCharacterHp(next, opponent, 0, hp)
}

function stubResp(method: string, value: Record<string, unknown>) {
  return { response: { $case: method as never, value: value as never } }
}

/**
 * 从任意 state **续跑**并捕获下一个 action 决策点（引擎自己重算 slate / preview）。
 *
 * 与 `plan-player-io-spend.test.ts` 同一手法：拿到 RPC 后**永不返回**把对局挂住，再
 * `terminate()` 回收。两侧 IO 相同 ⇒ 对手侧的 select/switch 也走同一套 stub。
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
          return new Promise(() => {}) // 永不返回：对局悬挂待 terminate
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

/** 真实开局（固定 seed）→ 首个 action 决策点 */
async function openingActionPoint(seed: number): Promise<{ state: GameState; actions: RpcAction[] } | null> {
  const { initialState } = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  })
  return captureActionPoint(initialState)
}

/**
 * 在真实开局上施加 fixture 改写后**重新**跑到 action 决策点。
 *
 * `mutate` 拿到的 state 是首个 action 点的克隆；返回的 slate 由引擎按改写后的局面重算
 * （这也是"独立强制的 fixture"的含义：局面由测试强制，候选由引擎负责）。
 */
async function forcedActionPoint(
  seed: number,
  mutate: (state: GameState) => GameState,
): Promise<{ state: GameState; actions: RpcAction[] }> {
  const base = await openingActionPoint(seed)
  if (!base) throw new Error(`fixture: seed ${seed} 没跑到 action 决策点`)
  const point = await captureActionPoint(mutate(base.state))
  if (!point) throw new Error(`fixture: seed ${seed} 改写后没跑到 action 决策点`)
  return point
}

// ── 审计线 fixture（`TRUSTED_TACTICAL_AUDIT` 只覆盖 v4.0.0 的特定角色/手牌面）──────
//
// 模块一的斩杀证明要求 `certification.full === true`，而 `tactical-public-engine.ts` 的
// fail-closed 审计门把「有未审手牌 / 有场上实体 / 角色装备 / 未审技能」一律算成 blocker。
// 因此**能拿到 full 的局面**必须落在审计表覆盖的版本与角色集上：
// - 版本 `v4.0.0`（`resolveTacticalVersion` 按本局版本核表，不再恒比 CURRENT_VERSION）；
// - 角色 ∈ 凯亚 1103 / 重云 1104 / 烟绯 1308 / 心海 1205 / 可莉 1306；
// - 双方手牌 ⊆ 审计卡面（330002 / 3311xx×7 / 332008 / 331802），或干脆空手；
// - 双方无召唤物 / 支援 / 战斗状态 / 角色装备。
const AUDIT_VERSION = "v4.0.0" as const
const AUDIT_DATA = getData(AUDIT_VERSION)
const AUDIT_DECK: DeckConfig = { characters: [1103, 1104, 1308], cards: [331802, 331802, 331802] }
const AUDIT_DECK_OPPONENT: DeckConfig = { characters: [1103, 1104, 1308], cards: [331802] }

/** 把手牌**整组**换成指定 defId（超出的手牌被丢弃；实体 id 复用已有条目，不新增 id） */
function setHand(state: GameState, side: 0 | 1, defIds: readonly number[]): GameState {
  const cloned = cloneMutableState(state)
  const player = cloned.players[side]
  const existing = [...player.hands] as unknown as Array<{ definition: unknown }>
  if (defIds.length > existing.length) {
    throw new Error(`fixture: hand has ${existing.length} cards, cannot hold ${defIds.length}`)
  }
  const next = defIds.map((defId, i) => {
    const definition = state.data.entities.get(defId)
    if (!definition) throw new Error(`fixture: unknown defId ${defId}`)
    return { ...existing[i]!, definition, attachments: [], variables: Object.fromEntries(Object.entries(definition.varConfigs).map(([name, c]) => [name, c.initialValue])) }
  })
  ;(player as unknown as { hands: unknown }).hands = next
  return cloned
}

/**
 * 按**定义初值**构造一个真实形态的场上实体（召唤物/支援/战斗状态）。
 *
 * 关键：`variables` 必须按 `varConfigs[*].initialValue` 填全——引擎创建实体时就是这么做的，
 * 手搓 `variables: {}` 会让实体变量认证判成 `uncertified-entity-variables`（那是**坏夹具**，
 * 不是生产限制）。`exposeState` 通过 `visibleVarName` 暴露该变量（如奥兹的 `usage`），
 * 因此填全后视图即可精确复现。
 */
function makeFieldEntity(defId: number, id: number): unknown {
  const definition = data.entities.get(defId)
  if (!definition) throw new Error(`fixture: unknown entity defId ${defId}`)
  const variables: Record<string, number> = {}
  for (const [key, config] of Object.entries((definition.varConfigs ?? {}) as Record<string, { initialValue?: number }>)) {
    if (typeof config?.initialValue === "number") variables[key] = config.initialValue
  }
  return { [StateSymbol]: "entity", id, definition, variables, attachments: [] }
}

/** 把双方牌库设成给定张数（`0` = 公开空牌堆：抽牌不产生任何隐藏区差异） */
function setPiles(state: GameState, cards: number): GameState {
  const cloned = cloneMutableState(state)
  for (const player of cloned.players) {
    const pile = [...player.pile].slice(0, cards)
    ;(player as unknown as { pile: unknown[] }).pile = pile
  }
  return cloned
}

/** 清空双方场上实体（召唤物 / 支援 / 战斗状态）与角色装备（审计门的 blocker 面） */
function stripField(state: GameState): GameState {
  const cloned = cloneMutableState(state)
  for (const player of cloned.players) {
    const mutable = player as unknown as {
      supports: unknown[]
      summons: unknown[]
      combatStatuses: unknown[]
      characters: Array<{ entities: unknown[] }>
    }
    mutable.supports = []
    mutable.summons = []
    mutable.combatStatuses = []
    for (const character of mutable.characters) character.entities = []
  }
  return cloned
}

/** 审计线上的一次真实 action 决策点（v4.0.0 数据 + 审计角色集） */
async function auditedActionPoint(
  seed: number,
  mutate: (state: GameState) => GameState,
): Promise<{ state: GameState; actions: RpcAction[] }> {
  const { initialState } = createSeededInitialState({
    data: AUDIT_DATA,
    decks: [AUDIT_DECK, AUDIT_DECK_OPPONENT] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  })
  const base = await captureActionPoint(initialState)
  if (!base) throw new Error(`fixture: seed ${seed} 没跑到 action 决策点`)
  const point = await captureActionPoint(mutate(base.state))
  if (!point) throw new Error(`fixture: seed ${seed} 改写后没跑到 action 决策点`)
  return point
}

// ── 计划与驱动 ─────────────────────────────────────────────────────────────

interface PlanExtras {
  /** 附加的顶层 V4 字段（handPolicy 等；本文件只用不到，留作扩展位） */
  handPolicy?: unknown
}

function makePlan(rules: DecisionRuleV1[], policy: "conservative" | "baseline" = "conservative", _extras: PlanExtras = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "tacticalguard01",
    parentPlanId: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy },
  }
}

/** 打某张牌（`card_def_id` 精确） */
const playCard = (priority: number, cardDefId: number, reason: string, when?: DecisionRuleV1["when"]): DecisionRuleV1 => ({
  priority,
  ...(when !== undefined ? { when } : {}),
  then: { action_case: "playCard", card_def_id: cardDefId },
  reason,
})

interface GuardRunOptions {
  state: GameState
  actions: RpcAction[]
  rules: DecisionRuleV1[]
  /** 覆盖求解器配置（缺省 = 提案硬边界那一份） */
  turnSolver?: TurnSolverOptions
  /** 覆盖 state 通道（反全知用例注入置换后的隐藏信息） */
  provider?: () => GameState
  /** 就地改写暴露视图 */
  mutateView?: (view: PbViewState) => void
  /** 覆盖 gameData（审计线 fixture 用 v4.0.0 数据） */
  gameData?: GameData
  /** 覆盖本局版本（lethal 腿只有拿到它才可能 full 认证） */
  gameVersion?: Version
}

async function runGuard(opts: GuardRunOptions): Promise<{ chosen: number; trace: PlanTraceFile; entry: PlanTraceEntry }> {
  const side = opts.state.currentTurn
  const io = new PlanPlayerIO({
    side,
    plan: makePlan(opts.rules),
    gameData: opts.gameData ?? data,
    turnSolver: opts.turnSolver ?? TURN_SOLVER_ON,
    trace: { planId: "tacticalguard01", parentPlanId: null, side, opponentPolicy: "baseline", seed: 1,
      ...(opts.gameVersion !== undefined ? { gameVersion: opts.gameVersion } : {}) },
  })
  io.attachGameContext({ data: opts.gameData ?? data, stateProvider: opts.provider ?? (() => opts.state) })
  const view = exposeState(side, opts.state) as PbViewState
  if (opts.mutateView) opts.mutateView(view)
  io.notify({ state: view } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: opts.actions }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  const trace = io.getTraceFile()
  return { chosen: resp.response.value.chosenActionIndex, trace, entry: trace.entries.at(-1)! }
}

/** slate 里某张牌的 playCard 下标（引擎真形；找不到返回 -1） */
function indexOfPlayCard(actions: readonly RpcAction[], cardDefId: number): number {
  return actions.findIndex((a) => a.action?.$case === "playCard" && a.action.value.cardDefinitionId === cardDefId)
}

function indexOfCase(actions: readonly RpcAction[], actionCase: string): number {
  return actions.findIndex((a) => a.action?.$case === actionCase)
}

/** 规则归因键文案（`global:<priority>`；与 trace 的 matchedRule.priority 对账用） */
const ruleRefOf = (priority: number): string => `global:${priority}`

/**
 * **纯净局面**（本轮复核口径）：清掉双方角色附着 / 战斗状态 / 支援 / 召唤，对手空手，
 * 我方手牌精确置为给定集合——只保留决策所必需的行动权、骰池、计划与版本。
 *
 * 为什么必须纯净：产骰副作用的审计已收紧，**任何**带 `modifyAction2` 一类副作用的场上实体
 * 或手牌都会让"下一拍会消费哪些骰"变得不可认证 ⇒ 护栏合理弃权。测试要验的是"确定性消费"
 * 本身，所以局面里不能混进与结论无关的副作用源；这类弃权另由专门用例覆盖（见 1b）。
 */
function cleanPosition(state: GameState, side: 0 | 1, hand: readonly number[], dice: readonly DiceType[], pile = 6): GameState {
  const opponent = (1 - side) as 0 | 1
  let next = stripField(state)
  next = setHand(next, side, hand)
  next = setHand(next, opponent, [])
  next = setPiles(next, pile)
  next = setDice(next, side, dice)
  return withoutStorage(next, side)
}

// ── 1) R1 磐岩盟契：21 结果全 end ⇒ block ───────────────────────────────────

describe("V4 产骰护栏 end-to-end：330002 磐岩盟契 ×21 全 end ⇒ block", () => {
  /**
   * 局面：R1、己方 0 骰（= 330002 的打出前提）、手牌含 330002、无存骰转化支援。
   * 计划：priority 1 打 330002（受护栏），priority 2 收尾 declareEnd。
   * 下拍：0 骰已变成 2 骰，330002 不再可打（filter 是 dice===0）⇒ 规则链只剩 declareEnd
   * ⇒ 影子求值对**全部 21 种骰色组合**都走 end ⇒ 护栏必须 block。
   */
  const BLOCK_RULES: DecisionRuleV1[] = [
    playCard(1, CARD_LEGEND_ROCK, "R1 0 骰时打磐岩盟契产骰"),
    { priority: 2, then: { action_case: "declareEnd" }, reason: "后续规则：收尾" },
  ]

  const blockPoint = () =>
    forcedActionPoint(11, (state) => cleanPosition(state, 0, [CARD_LEGEND_ROCK], []))

  it("被拦的规则不进 matchedRule、也不进 thenMiss；后续规则获选", async () => {
    const point = await blockPoint()
    const playIndex = indexOfPlayCard(point.actions, CARD_LEGEND_ROCK)
    expect(playIndex).toBeGreaterThanOrEqual(0)
    const endIndex = indexOfCase(point.actions, "declareEnd")
    expect(endIndex).toBeGreaterThanOrEqual(0)

    const { chosen, entry } = await runGuard({ ...point, rules: BLOCK_RULES })
    // ① 选中后续规则的动作，不是被拦的那张牌
    expect(chosen).toBe(endIndex)
    expect(entry.matchedRule?.priority).toBe(2)
    expect(entry.matchedRule?.reason).toBe("后续规则：收尾")
    expect(entry.fallbackUsed).toBe(false)

    // ② 被拦 ≠ thenMiss、≠ 命中：两条通道都不许出现被拦规则的归因键
    expect(entry.thenMiss ?? []).not.toContain(ruleRefOf(1))
    expect(entry.matchedRule?.priority).not.toBe(1)
  })

  it("guards 只一条、decision=block、outcomes=21（枚举完备，不抽样）", async () => {
    const point = await blockPoint()
    const { entry } = await runGuard({ ...point, rules: BLOCK_RULES })
    const solver = entry.tacticalSolver
    expect(solver).toBeDefined()
    expect(solver!.decision).toBe("rule_chain")
    expect(solver!.guards).toHaveLength(1)
    const guard = solver!.guards![0]!
    expect(guard.cardDefId).toBe(CARD_LEGEND_ROCK)
    expect(guard.decision).toBe("block")
    expect(guard.reason).toBe("all-outcomes-stop")
    expect(guard.outcomes).toBe(21)
  })

  it("影子求值不写生产 trace（只一条条目），且不递归调用护栏", async () => {
    const point = await blockPoint()
    const { trace } = await runGuard({ ...point, rules: BLOCK_RULES })
    // 21 个分支的内部决策全部落在影子 collector 里，生产 trace 只有本次决策一条
    expect(trace.entries).toHaveLength(1)
    expect(trace.entries[0]!.method).toBe("action")
    // 只有一条 guard ⇒ 影子分支没有把护栏再套一层（forkShadow 不带 turnSolver）
    expect(trace.entries[0]!.tacticalSolver!.guards).toHaveLength(1)
  })

  it("关闭求解器 ⇒ 不落 tacticalSolver 且照旧打被拦的牌（开关是唯一差异）", async () => {
    const point = await blockPoint()
    const playIndex = indexOfPlayCard(point.actions, CARD_LEGEND_ROCK)
    const off = await runGuard({ ...point, rules: BLOCK_RULES, turnSolver: TURN_SOLVER_OFF })
    // 关闭态：整条求解器路径不参与 ⇒ 条目不落 tacticalSolver，且规则链照旧命中产骰牌
    expect(off.entry).not.toHaveProperty("tacticalSolver")
    expect(off.chosen).toBe(playIndex)
    expect(off.entry.matchedRule?.priority).toBe(1)
    expect(off.trace.entries).toHaveLength(1)
  })

  it("下一拍正常：拿到真实新骰后重新求值，不沿用上一拍的 block", async () => {
    const point = await blockPoint()
    const playIndex = indexOfPlayCard(point.actions, CARD_LEGEND_ROCK)
    // 用引擎把"打出 330002"真的走完，拿到下一拍的真实 RPC
    const afterPlay = await captureActionPoint(mutatePlayed(point.state, CARD_LEGEND_ROCK))
    expect(afterPlay).not.toBeNull()
    // 新局面上 330002 已不可打（骰池非空），护栏对它没有可拦对象
    expect(indexOfPlayCard(afterPlay!.actions, CARD_LEGEND_ROCK)).toBe(-1)
    const next = await runGuard({ ...afterPlay!, rules: BLOCK_RULES })
    expect(next.entry.tacticalSolver?.guards ?? []).toHaveLength(0)
    expect(next.entry.matchedRule?.priority).toBe(2)
    expect(playIndex).toBeGreaterThanOrEqual(0)
  }, 120_000)
})

/** 把"某张牌已打出"落成引擎状态（用于取下一拍真 RPC：走真实 `GameState` 的手牌移除） */
function mutatePlayed(state: GameState, cardDefId: number): GameState {
  const cloned = cloneMutableState(state)
  const player = cloned.players[cloned.currentTurn]
  const hand = [...player.hands]
  const index = hand.findIndex((c) => c.definition.id === cardDefId)
  if (index === -1) throw new Error(`fixture: card ${cardDefId} not in hand`)
  hand.splice(index, 1)
  ;(player as unknown as { hands: unknown }).hands = hand
  return cloned
}

// ── 1b) 副作用实体/手牌进入局面 ⇒ 合理弃权（不是 block）─────────────────────

describe("V4 产骰护栏 end-to-end：纯净局面里加入真实须弥城（modifyAction2）⇒ 弃权", () => {
  /**
   * 与上一节**同一套规则、同一个动作点**，唯一区别 = 我方手牌多一张真实须弥城 321010
   * （带 `modifyAction2` 类行动改造副作用）。这类副作用让"下一拍到底会消费哪些骰"不再
   * 可认证，产骰副作用的审计一旦收紧，护栏就必须**合理弃权**——既不许为它开后门强行 block，
   * 也不许把规范正例改成弃权。本用例钉住的正是这条边界。
   */
  const RULES: DecisionRuleV1[] = [
    playCard(1, CARD_LEGEND_ROCK, "R1 0 骰时打磐岩盟契产骰"),
    { priority: 2, then: { action_case: "declareEnd" }, reason: "后续规则：收尾" },
  ]

  it("仅多一张 321010 ⇒ abstain（对照 1) 的 block）", async () => {
    const pure = await forcedActionPoint(11, (state) => cleanPosition(state, 0, [CARD_LEGEND_ROCK], []))
    const withSideEffect = await forcedActionPoint(11, (state) =>
      cleanPosition(state, 0, [CARD_LEGEND_ROCK, CARD_SUMERU], []),
    )
    // 两张局面里 330002 都真的在候选里（弃权不是"没东西可拦"）
    expect(indexOfPlayCard(pure.actions, CARD_LEGEND_ROCK)).toBeGreaterThanOrEqual(0)
    expect(indexOfPlayCard(withSideEffect.actions, CARD_LEGEND_ROCK)).toBeGreaterThanOrEqual(0)

    const pureRun = await runGuard({ ...pure, rules: RULES })
    const effectRun = await runGuard({ ...withSideEffect, rules: RULES })

    // 对照：纯净局面 block
    expect(pureRun.entry.tacticalSolver?.guards?.[0]?.decision).toBe("block")
    // 加入 321010 后：弃权，且卡照打（规则链命中产骰牌本身）
    const guard = effectRun.entry.tacticalSolver?.guards?.[0]
    expect(guard?.decision).toBe("abstain")
    expect(guard?.decision).not.toBe("block")
    expect(effectRun.chosen).toBe(indexOfPlayCard(withSideEffect.actions, CARD_LEGEND_ROCK))
  })
})

// ── 2) 只有部分骰色能消费 ⇒ abstain ────────────────────────────────────────

describe("V4 产骰护栏 end-to-end：只有部分骰色会消费 ⇒ abstain（不阻断原规则）", () => {
  /**
   * 下拍消费面刻意做成**依赖骰色**：priority 2 需要 `dice.pyro >= 1` 才打 331302（1 火骰）。
   * 于是 330002 的 21 种组合里"含火"的那部分走 spend，"不含火"的那部分走 end ⇒ 混合 ⇒
   * 护栏必须 abstain（弃权放行），规则链照常命中 priority 1 的产骰牌。
   */
  const ABSTAIN_RULES: DecisionRuleV1[] = [
    playCard(1, CARD_LEGEND_ROCK, "R1 0 骰时打磐岩盟契产骰"),
    playCard(2, CARD_FERVENT_PYRO, "有火骰时下拍付 1 火骰", [{ field: "dice.pyro", op: ">=", value: 1 }]),
  ]

  const abstainPoint = () =>
    forcedActionPoint(11, (state) => cleanPosition(state, 0, [CARD_LEGEND_ROCK, CARD_FERVENT_PYRO], [], 0))

  it("decision=abstain、卡照打（选中 priority 1 的产骰牌）", async () => {
    const point = await abstainPoint()
    const playIndex = indexOfPlayCard(point.actions, CARD_LEGEND_ROCK)
    expect(playIndex).toBeGreaterThanOrEqual(0)
    const { chosen, entry } = await runGuard({ ...point, rules: ABSTAIN_RULES })
    expect(chosen).toBe(playIndex)
    expect(entry.matchedRule?.priority).toBe(1)
    const guard = entry.tacticalSolver?.guards?.[0]
    expect(guard?.cardDefId).toBe(CARD_LEGEND_ROCK)
    expect(guard?.decision).toBe("abstain")
    expect(guard?.outcomes).toBe(21)
    expect(guard?.reason).toBe("mixed-or-unverified")
  })

  it("混合路径不产生 thenMiss：原规则是被放行后真正命中的", async () => {
    const point = await abstainPoint()
    const { entry } = await runGuard({ ...point, rules: ABSTAIN_RULES })
    expect(entry.thenMiss ?? []).not.toContain(ruleRefOf(1))
    expect(entry.fallbackUsed).toBe(false)
  })
})

// ── 3) 固定产骰全部被消费 ⇒ allow ──────────────────────────────────────────

describe("V4 产骰护栏 end-to-end：固定产骰（331301 交织之火）全被消费 ⇒ allow", () => {
  /**
   * 331301 是**固定**产骰（1 个火骰，单结果）；下拍 priority 2 打 332004（`costSame(1)`）。
   * 0 骰局面下这 1 骰只能来自刚生成的火骰 ⇒ spend 1/1 ⇒ allow（确定放行）。
   *
   * **clean 性**：332004 是 `.drawCards(2)` 的**抽牌**牌，抽牌会引入隐藏区（牌库顺序）。
   * 因此本用例把双方牌库设成**公开空牌堆**（`setPiles(..., 0)`）——抽牌不产生任何隐藏信息，
   * 消费判定只剩"这 1 个骰子确实来自刚生成的固定骰"这一件公开事实，这才是干净的 `allow` 正例。
   * 对照负例见下一节（同一条 331301→332004，但牌库非空 ⇒ 必须 fail closed 成 `abstain`）。
   */
  const ALLOW_RULES: DecisionRuleV1[] = [
    playCard(1, CARD_WOVEN_PYRO, "0 骰时打交织之火产 1 火骰"),
    playCard(2, CARD_STRATEGIZE, "下拍用这 1 骰付运筹帷幄"),
  ]

  const allowPoint = (pileCards = 0) =>
    forcedActionPoint(11, (state) => cleanPosition(state, 0, [CARD_WOVEN_PYRO, CARD_STRATEGIZE], [], pileCards))

  it("decision=allow、outcomes=1（固定骰只枚举唯一结果）、卡照打", async () => {
    const point = await allowPoint()
    const playIndex = indexOfPlayCard(point.actions, CARD_WOVEN_PYRO)
    const pre = await diceProbeAfterDetailed(exposeState(0, point.state), 0, point.actions, point.actions[playIndex]!, [DiceType.Pyro], data)
    expect(pre.ok, JSON.stringify(pre.ok ? null : pre)).toBe(true)
    expect(playIndex).toBeGreaterThanOrEqual(0)
    const { chosen, entry } = await runGuard({ ...point, rules: ALLOW_RULES })
    expect(chosen).toBe(playIndex)
    expect(entry.matchedRule?.priority).toBe(1)
    const guard = entry.tacticalSolver?.guards?.[0]
    expect(guard?.cardDefId).toBe(CARD_WOVEN_PYRO)
    expect(guard?.decision, JSON.stringify(guard)).toBe("allow")
    expect(guard?.reason).toBe("all-outcomes-spend")
    expect(guard?.outcomes).toBe(1)
  })
})

// ── 3b) 抽牌消费面：牌库非空 ⇒ 必须 fail closed（不得当作 allow）────────────

describe("V4 产骰护栏 end-to-end：抽牌型消费面在牌库非空时 fail closed", () => {
  /**
   * 与上一节**同一条链**（331301 → 332004），唯一差别是**牌库非空**：332004 的
   * `.drawCards(2)` 会抽走隐藏区的牌，抽到什么会改变下一拍可选动作（因此也会改变"是否消费"）。
   * 严格口径下这属于「后置 VALID 抽牌的 preview 不可认证」⇒ 一律弃权，**绝不能**当成 allow。
   *
   * 断言口径（按复核意见）：恰 1 条 guard、`decision === "abstain"`，且 `probeRefusals`
   * 含 `hidden-zone-preview`（= 拒绝的理由是隐藏区预览，而不是"跑完了发现真的会消费"）。
   */
  const RULES: DecisionRuleV1[] = [
    playCard(1, CARD_WOVEN_PYRO, "0 骰时打交织之火产 1 火骰"),
    playCard(2, CARD_STRATEGIZE, "下拍付 1 骰打运筹帷幄（会抽 2 张）"),
  ]

  const drawPoint = () =>
    forcedActionPoint(11, (state) => cleanPosition(state, 0, [CARD_WOVEN_PYRO, CARD_STRATEGIZE], [], 6))

  it("牌库非空 ⇒ abstain（不是 allow），probeRefusals 含 hidden-zone-preview", async () => {
    const point = await drawPoint()
    expect(indexOfPlayCard(point.actions, CARD_WOVEN_PYRO)).toBeGreaterThanOrEqual(0)
    const { entry } = await runGuard({ ...point, rules: RULES })
    const guards = entry.tacticalSolver?.guards ?? []
    expect(guards).toHaveLength(1)
    const guard = guards[0]!
    expect(guard.cardDefId).toBe(CARD_WOVEN_PYRO)
    expect(guard.decision).toBe("abstain")
    expect(guard.decision).not.toBe("allow")
    expect(guard.probeRefusals ?? []).toContain("hidden-zone-preview")
  })
})

// ── 4) 331802 岩与契约：R4 延后投资不拦（零误杀反例）───────────────────────

describe("V4 延后投资 end-to-end：331802 岩与契约在 R4 不拦（game-0001 反例形态）", () => {
  /**
   * 提案 L132–134 的反例：R4 雷神只剩 2 HP，但申鹤 10 HP 满能、能撑到 R5 开出爆发 ⇒
   * **不得**拦截纯下回合兑付的 331802。判据是"没有本回合终局证明" ⇒ abstain，而不是
   * "血少就拦"这类启发式（后者会误杀蓄爆）。
   *
   * 局面强制：己方手牌含 331802、骰池 3 万能（付得起 3 费）、出战角色压到 2 HP、
   * 后台角色 10 HP，且**摘掉存骰支援**（否则豁免行走的是 dice-storage 那条，测不到本腿）。
   */
  const DELAYED_RULES: DecisionRuleV1[] = [
    playCard(1, CARD_COVENANT, "R4 延后投资：下回合开始生成 3 万能"),
    { priority: 2, then: { action_case: "declareEnd" }, reason: "后续规则：收尾" },
  ]

  const delayedPoint = () =>
    forcedActionPoint(23, (state) => {
      const side = state.currentTurn
      let next = withoutStorage(forceHand(state, side, [CARD_COVENANT]), side)
      next = setDice(next, side, [DiceType.Omni, DiceType.Omni, DiceType.Omni])
      // 出战角色 2 HP（雷神形态）+ 后台 10 HP（申鹤满血满能形态）
      next = setCharacterHp(next, side, 0, 2)
      next = setCharacterHp(next, side, 1, 10)
      return next
    })

  it("decision=abstain 且 reason 是 no-team-terminal-proof，卡照打", async () => {
    const point = await delayedPoint()
    const playIndex = indexOfPlayCard(point.actions, CARD_COVENANT)
    expect(playIndex).toBeGreaterThanOrEqual(0)
    const { chosen, entry } = await runGuard({ ...point, rules: DELAYED_RULES })
    expect(chosen).toBe(playIndex)
    expect(entry.matchedRule?.priority).toBe(1)
    const guard = entry.tacticalSolver?.guards?.[0]
    expect(guard?.cardDefId).toBe(CARD_COVENANT)
    expect(guard?.decision).toBe("abstain")
    expect(guard?.reason).toBe("no-team-terminal-proof")
  })

  it("收尾规则先命中时护栏根本不介入（没有受护栏候选 ⇒ 无 guards 条目）", async () => {
    const point = await delayedPoint()
    const { entry } = await runGuard({
      ...point,
      rules: [
        { priority: 1, then: { action_case: "declareEnd" }, reason: "先收尾" },
        playCard(2, CARD_COVENANT, "延后投资"),
      ],
    })
    // 收尾规则先命中 ⇒ 护栏根本没有介入（没有候选是受护栏卡）
    expect(entry.tacticalSolver?.guards ?? []).toHaveLength(0)
  })
})

// ── 4b) 331802 正例：己方本回合必杀（团队终局）⇒ 被 teamTerminal 拦下 ────────

describe("V4 延后投资正例：331802 在「本回合必杀」局面被终局证明拦下（与 R4 负对照相对）", () => {
  /**
   * 与上一节**同一张卡、同一套规则**，只改局面：对手被压成仅存 1 人且 1 HP ⇒ 己方存在
   * **确定性终结全部剩余敌方角色**的链（`targetKind === "team"`）。此时模块二必须把
   * 「纯下回合兑付」的 331802 判成 `block / team-terminal-before-payoff`，并把证据
   * **同一拍**落进 `tacticalSolver`：外层 `proof`（模块一斩杀链）与 `guards`（模块二拦截）
   * 共处一条 trace 条目，`decision === "lethal"`。
   *
   * 与 R4 负对照的差别只有局面（对手残血 vs 后台 10 HP 满能），正是提案 L132–134 要求的
   * 「零误杀」边界：判据是本回合终局**证明**，不是血量启发式。
   *
   * **本组当前红是有意为之（生产缺陷，已上报）**：`tactical-audit.ts` 的
   * `resolveTacticalVersion` 用**对象身份**判版本（`input.data !== getData(version)`），而
   * `getData` 每次调用都返回新对象；`plan-player-io.ts` 的 lethal 腿必然把 `this.gameData`
   * 传下去 ⇒ 恒得 `version-rejected:data-version-mismatch` ⇒ `certification.full === false`
   * ⇒ `teamTerminal: true` 不可达。故本组断言的是**规格**：修好该判据（按版本比，而不是
   * 按对象身份比）后应当转绿，无需改本文件。
   */
  const RULES: DecisionRuleV1[] = [
    playCard(1, CARD_COVENANT, "延后投资（本回合可终结 ⇒ 应被拦）"),
    { priority: 2, then: { action_case: "useSkill" }, reason: "斩杀链" },
  ]

  /**
   * 审计线上可认证的必杀局面：v4.0.0 数据、审计角色集、**我方手牌恰为 [331802]**、
   * 对手空手且场上零实体 ⇒ `certification.full === true` 可达；对手压成仅存 1 人 1 HP。
   */
  const lethalPoint = () =>
    auditedActionPoint(23, (state) => {
      const side = state.currentTurn
      let next = stripField(state)
      next = setHand(next, side, [CARD_COVENANT])
      next = setHand(next, (1 - side) as 0 | 1, [])
      next = setDice(next, side, Array.from({ length: 8 }, () => DiceType.Omni))
      return opponentLastStand(next, 1)
    })

  const runAudited = (point: { state: GameState; actions: RpcAction[] }) =>
    runGuard({ ...point, rules: RULES, gameData: AUDIT_DATA, gameVersion: AUDIT_VERSION })

  it("guards=block/team-terminal-before-payoff，且与外层 lethal proof 同一拍", async () => {
    const point = await lethalPoint()
    const playIndex = indexOfPlayCard(point.actions, CARD_COVENANT)
    expect(playIndex).toBeGreaterThanOrEqual(0)

    const { chosen, entry } = await runAudited(point)
    const solver = entry.tacticalSolver
    expect(solver).toBeDefined()

    // ① 模块一真的证明成功，且目标是**整支敌方队伍**
    expect(solver!.decision).toBe("lethal")
    const proof = solver!.proof
    expect(proof).toBeDefined()
    expect(proof!.status).toBe("proven")
    expect(proof!.module).toBe("lethal")
    expect(proof!.targetKind).toBe("team")
    expect(["forced_window", "all_responses_covered"]).toContain(proof!.boundary)

    // ② 模块二用同一拍的终局证明拦下延后投资
    expect(solver!.guards).toHaveLength(1)
    const guard = solver!.guards![0]!
    expect(guard.cardDefId).toBe(CARD_COVENANT)
    expect(guard.decision).toBe("block")
    expect(guard.reason).toBe("team-terminal-before-payoff")

    // ③ 提交的是斩杀链首步，而不是被拦的延后投资牌
    expect(chosen).not.toBe(playIndex)
    expect(entry.matchedRule).toBeNull()
    expect(entry.fallbackUsed).toBe(false)
  })

  it("同一拍内 proof 与 guards 共处一条 trace 条目（证据不是跨拍拼的）", async () => {
    const point = await lethalPoint()
    const { trace, entry } = await runAudited(point)
    expect(trace.entries).toHaveLength(1)
    expect(trace.entries[0]).toBe(entry)
    expect(entry.tacticalSolver!.proof).toBeDefined()
    expect(entry.tacticalSolver!.guards![0]!.decision).toBe("block")
  })

  it("负对照仍成立：同一套规则在「后台能撑到下回合」的局面上不拦（abstain）", async () => {
    // R4 形态：对手健康、己方无本回合终局证明 ⇒ 同一张 331802 必须放行
    const point = await forcedActionPoint(23, (state) => {
      const side = state.currentTurn
      let next = withoutStorage(forceHand(state, side, [CARD_COVENANT]), side)
      next = setDice(next, side, [DiceType.Omni, DiceType.Omni, DiceType.Omni])
      next = setCharacterHp(next, side, 0, 2)
      next = setCharacterHp(next, side, 1, 10)
      return next
    })
    const { chosen, entry } = await runAudited(point)
    expect(chosen).toBe(indexOfPlayCard(point.actions, CARD_COVENANT))
    // 没有斩杀证明 ⇒ 要么没有 proof，要么 proof 未 proven
    expect(entry.tacticalSolver?.proof?.status).not.toBe("proven")
    const guard = entry.tacticalSolver?.guards?.[0]
    expect(guard?.decision ?? "abstain").toBe("abstain")
    expect(guard?.reason ?? "no-team-terminal-proof").toBe("no-team-terminal-proof")
  })
})

// 单人 1 HP，对手已结束。只有存在可认证的奥兹伤害且本方所有行动都不能自救，才能拦截迟效牌。
describe("V4 延后投资：强制败局（我方必败）⇒ 331802 被 block", () => {
  const RULES: DecisionRuleV1[] = [
    playCard(1, CARD_COVENANT, "迟效牌（我方必败时应被拦）"),
    { priority: 2, then: { action_case: "declareEnd" }, reason: "后续收尾" },
  ]

  /** 我方仅 1 人存活且 1 HP（单人 ⇒ 不能换人）、对手健康且已宣布结束、双方空牌堆、手牌仅 331802、3 万能 */
  const doomedPoint = (withOz: boolean) =>
    auditedActionPoint(23, (state) => {
      const side = state.currentTurn
      const opponent = (1 - side) as 0 | 1
      let next = stripField(state)
      next = setHand(next, side, [CARD_COVENANT])
      next = setHand(next, opponent, [])
      next = setPiles(next, 0)
      next = setDice(next, side, [DiceType.Omni, DiceType.Omni, DiceType.Omni])
      next = setDice(next, opponent, [])
      next = setCharacterAlive(next, side, 1, false)
      next = setCharacterAlive(next, side, 2, false)
      next = setCharacterHp(next, side, 0, 1)
      const cloned = cloneMutableState(next)
      ;(cloned.players[opponent] as unknown as { declaredEnd: boolean }).declaredEnd = true
      if (withOz) {
        // 按定义初值构造（`usage: 2`）——与引擎创建的实体同形，视图可精确暴露
        ;(cloned.players[opponent] as unknown as { summons: unknown[] }).summons = [makeFieldEntity(114011, -900001)]
      }
      return cloned
    })

  const runDoomed = (point: { state: GameState; actions: RpcAction[] }) =>
    runGuard({ ...point, rules: RULES, gameData: AUDIT_DATA, gameVersion: AUDIT_VERSION })

  it("无场上实体：full 认证通过，但无确定性全灭来源 ⇒ end-phase-unsupported（abstain）", async () => {
    const point = await doomedPoint(false)
    const { entry } = await runDoomed(point)
    const solver = entry.tacticalSolver!
    // 认证确实通过（不是 uncertified-view），证明这条分支真的跑到了证明器
    expect(solver.proofStatus).toBeUndefined()
    expect(solver.proof?.status).toBe("unknown")
    expect(solver.proof?.reason).toBe("end-phase-unsupported")
    expect(solver.forcedLoss?.module).toBe("forced-loss")
    expect(solver.forcedLoss?.status).toBe("unknown")
    expect(solver.forcedLoss?.reason).toBe("end-phase-unsupported")
    // 未证明 ⇒ 不得 block
    const guard = solver.guards?.[0]
    expect(guard?.decision).toBe("abstain")
    expect(guard?.reason).toBe("no-team-terminal-proof")
  })

  it("有确定性结束阶段伤害源（真实奥兹 usage=2）⇒ 强制败局 proven 且 331802 被 block", async () => {
    const point = await doomedPoint(true)
    const playIndex = indexOfPlayCard(point.actions, CARD_COVENANT)
    expect(playIndex).toBeGreaterThanOrEqual(0)
    const { chosen, entry } = await runDoomed(point)
    const solver = entry.tacticalSolver!

    // ① 认证通过（奥兹是审计过的实体，变量按定义初值填全）
    expect(solver.proofStatus).toBeUndefined()
    // ② 强制败局被证明，且**不是**我方斩杀
    const forcedLoss = solver.forcedLoss
    expect(forcedLoss).toBeDefined()
    expect(forcedLoss!.module).toBe("forced-loss")
    expect(forcedLoss!.status).toBe("proven")
    // 拦截依据**不是**我方斩杀：外层 lethal 模块没给出 proven（本局我方打不死对手）
    expect(solver.proof?.status).not.toBe("proven")
    // ③ 护栏据此拦下迟效牌，规则链改选后续规则
    const guard = solver.guards?.[0]
    expect(guard?.cardDefId).toBe(CARD_COVENANT)
    expect(guard?.decision).toBe("block")
    expect(guard?.reason).toBe("team-terminal-before-payoff")
    expect(chosen).toBe(indexOfCase(point.actions, "declareEnd"))
    expect(entry.matchedRule?.priority).toBe(2)
  })
})

// ── 5) 反全知：公开视图相同、隐藏信息置换 ⇒ 决策与归因不变 ──────────────────

describe("V4 反全知 end-to-end：隐藏信息置换不改变选择与归因", () => {
  /**
   * 提案硬边界 1（严格玩家视角与零全知不变性）：只置换**对方隐藏信息**——对手手牌顺序
   * 与牌库顺序（两者都在我方公开视图之外），公开视图逐字节不变 ⇒ 选择下标与
   * `tacticalSolver` 归因必须完全一致。
   */
  const RULES: DecisionRuleV1[] = [
    playCard(1, CARD_LEGEND_ROCK, "R1 0 骰时打磐岩盟契产骰"),
    { priority: 2, then: { action_case: "declareEnd" }, reason: "后续规则：收尾" },
  ]

  /** 只动对手的隐藏区（手牌顺序 + 牌库顺序），返回新 state */
  function permuteHiddenInfo(state: GameState): GameState {
    const cloned = cloneMutableState(state)
    const opponent = cloned.players[1 - cloned.currentTurn]
    ;(opponent as { hands: unknown }).hands = [...opponent.hands].reverse()
    ;(opponent as { pile: unknown }).pile = [...opponent.pile].reverse()
    return cloned
  }

  it("same public view + permuted hidden cards ⇒ 同一 chosenIndex、同一 guard 归因", async () => {
    const point = await forcedActionPoint(11, (state) => cleanPosition(state, 0, [CARD_LEGEND_ROCK], []))
    // 置换后的局面单独续跑一次，确保 slate 仍是引擎真形
    const permuted = await captureActionPoint(permuteHiddenInfo(point.state))
    expect(permuted).not.toBeNull()

    const baseline = await runGuard({ ...point, rules: RULES })
    const variant = await runGuard({ ...permuted!, rules: RULES })

    expect(variant.chosen).toBe(baseline.chosen)
    expect(JSON.stringify(variant.entry.tacticalSolver)).toBe(JSON.stringify(baseline.entry.tacticalSolver))
    expect(variant.entry.matchedRule?.priority).toBe(baseline.entry.matchedRule?.priority)
    // 两侧内容是同一决策：block
    expect(baseline.entry.tacticalSolver?.guards?.[0]?.decision).toBe("block")
  })

  it("两种不同顶牌的真引擎 preview 不同；未读取摸牌候选的规则都 block，选它则弃权", async () => {
    const make = (top: number) => forcedActionPoint(11, state => {
      const s = cleanPosition(state, 0, [CARD_LEGEND_ROCK, CARD_STRATEGIZE], [])
      const player = s.players[0]
      const template = player.pile[0]!
      return { ...s, players: [{ ...player, pile: [{ ...template, definition: s.data.entities.get(top)!, variables: {}, attachments: [] }, ...player.pile.slice(1)] }, s.players[1]] } as GameState
    })
    const a = await make(CARD_WOVEN_PYRO), b = await make(CARD_STRATEGIZE)
    expect(a.actions[indexOfPlayCard(a.actions,CARD_STRATEGIZE)]!.preview).not.toEqual(b.actions[indexOfPlayCard(b.actions,CARD_STRATEGIZE)]!.preview)
    for (const point of [a,b]) {
      let reads = 0
      const root = point.actions[indexOfPlayCard(point.actions,CARD_LEGEND_ROCK)]!
      const result = await diceProbeAfterDetailed(exposeState(0,point.state), 0, point.actions, root, [DiceType.Pyro,DiceType.Cryo], data, CURRENT_VERSION, {onUncertainRead: () => { reads++ }})
      expect(result.ok).toBe(true)
      if (!result.ok) throw Error(result.refusal)
      expect(reads).toBe(0)
      const drawRow = result.surface.actions[indexOfPlayCard(result.surface.actions,CARD_STRATEGIZE)]!
      expect(drawRow.preview).toEqual([]) // no real draw payload crossed the boundary
      expect(reads).toBe(1)
      const end = await runGuard({...point,rules:RULES})
      expect(end.entry.tacticalSolver?.guards?.[0]).toMatchObject({decision:"block",outcomes:21})
      const draw = await runGuard({...point,rules:[playCard(1,CARD_LEGEND_ROCK,"produce"),playCard(2,CARD_STRATEGIZE,"draw")]})
      expect(draw.entry.tacticalSolver?.guards?.[0]).toMatchObject({decision:"abstain",probeRefusals:["hidden-zone-preview"]})
    }
  })

  it("对手手牌内容和随机数游标不同、公开输入相同 ⇒ 同一 21 分支拦截且不取私有状态", async () => {
    const point = await forcedActionPoint(11, state => setHand(setDice(setHand(stripField(state), 0, [CARD_LEGEND_ROCK]), 0, []), 1, [CARD_STRATEGIZE]))
    const altered = setHand(point.state, 1, [CARD_WOVEN_PYRO])
    const variant = { ...altered, iterators: { ...altered.iterators, random: point.state.iterators.random + 17 } }
    expect(variant.players[1].hands[0]!.definition.id).not.toBe(point.state.players[1].hands[0]!.definition.id)
    expect(exposeState(0, variant)).toEqual(exposeState(0, point.state))
    let privateReads = 0
    const forbidden = () => { privateReads++; throw new Error("solver read private state") }
    const baseline = await runGuard({ ...point, provider: forbidden, rules: RULES })
    const mutated = await runGuard({ ...point, state: variant, provider: forbidden, rules: RULES })
    expect(mutated.chosen).toBe(baseline.chosen)
    expect(mutated.entry.tacticalSolver).toEqual(baseline.entry.tacticalSolver)
    expect(privateReads).toBe(0)
    expect(baseline.entry.tacticalSolver?.guards?.[0]).toMatchObject({ decision: "block", outcomes: 21 })
  })
})

describe("thenFallbacks × 战术否决归因", () => {
  const point = () =>
    forcedActionPoint(11, (state) => cleanPosition(state, 0, [CARD_LEGEND_ROCK], []))

  it("首选被战术否决 ⇒ 次选恢复；optionFailures=veto，flags 只写次选自身", async () => {
    const p = await point()
    const playIndex = indexOfPlayCard(p.actions, CARD_LEGEND_ROCK)
    const endIndex = indexOfCase(p.actions, "declareEnd")
    expect(playIndex).toBeGreaterThanOrEqual(0)
    expect(endIndex).toBeGreaterThanOrEqual(0)
    const rules: DecisionRuleV1[] = [{
      priority: 1,
      when: [],
      then: { action_case: "playCard", card_def_id: CARD_LEGEND_ROCK },
      sets: ["blockedParent"],
      thenFallbacks: [{ then: { action_case: "declareEnd" }, sets: ["fallbackFlag"] }],
      reason: "被护栏拦下的首选 + 收尾备选",
    }]
    const { chosen, entry } = await runGuard({ ...p, rules })
    expect(chosen).toBe(endIndex)
    expect(entry.matchedRule?.priority).toBe(1)
    expect(entry.thenChain).toEqual({
      optionIndex: 1,
      totalOptions: 2,
      optionFailures: [{ optionIndex: 0, kind: "veto" }],
    })
    expect(entry.flagsSet).toEqual(["game:fallbackFlag"])
    expect(entry.thenMiss ?? []).not.toContain(ruleRefOf(1))
    expect(entry.thenChainMisses).toBeUndefined()
  })

  it("全链均被战术否决 ⇒ 不记 thenMiss / thenChainMisses，后续规则获选", async () => {
    const p = await point()
    const endIndex = indexOfCase(p.actions, "declareEnd")
    const rules: DecisionRuleV1[] = [
      {
        priority: 1,
        when: [],
        then: { action_case: "playCard", card_def_id: CARD_LEGEND_ROCK },
        thenFallbacks: [{ then: { action_case: "playCard", card_def_id: CARD_LEGEND_ROCK } }],
        reason: "整链都被护栏拦下",
      },
      { priority: 2, then: { action_case: "declareEnd" }, reason: "后续规则获选" },
    ]
    const { chosen, entry } = await runGuard({ ...p, rules })
    expect(chosen).toBe(endIndex)
    expect(entry.matchedRule?.priority).toBe(2)
    expect(entry.thenMiss ?? []).not.toContain(ruleRefOf(1))
    expect(entry.thenChainMisses).toBeUndefined()
  })
})
