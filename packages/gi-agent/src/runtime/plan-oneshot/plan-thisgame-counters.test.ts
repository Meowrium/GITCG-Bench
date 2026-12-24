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
 * L1-10「记忆依赖策略（计数 / 历史）」单测 = 整局计数（F6）三字段：
 * `self.cardPlayedThisGame.<defId>` / `self.tuningsThisGame` / `opp.cardPlayedThisGame.<defId>`。
 *
 * 覆盖（与 `_audit-infra/L1-CHECKLISTS.md` L1-10 的关闭判据一一对应）：
 * ① 字段词表 + 求值（缺省 = **0**，不是 false/undefined；`>= N` 与 `== 0` 都可判）；
 * ② 执行期计数（PlanPlayerIO）：逐次累计、**回合切换不清零**（与 ThisTurn 字段的本质区别）、
 *    对手揭示的**可见性白名单**（who = 对手 + defId > 0 + reason ∈ 打出/可见弃置；
 *    调和 / 溢出（引擎置 defId 0）与抽牌不计；己方自己的 remove 不计）；
 * ③ **执行期 ↔ 静态回放的同事件序一致性**：把执行期产出的真 trace（含 `chosen` /
 *    `infoFlow`）直接喂 `loadReplayCorpus`，逐决策点比较"命中的规则优先级"——回放侧必须
 *    从语料累计出与执行期同一个判定（不是"未设置"的恒假）；
 * ④ 旧语料（无 `chosen` / `infoFlow`）⇒ 三个字段按 0 求值（下界），且**不扰动**不引用
 *    它们的计划的任何回放读数（逐字节同）。
 */

import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, Game, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  ActionValidity, PbDiceType, PbEntityArea, PbMoveEntityReason, PbRemoveEntityReason, createRpcRequest,
} from "@gi-tcg/typings"
import { PlanPlayerIO } from "./plan-player-io.js"
import {
  evaluateWhenCondition, isKnownPlanField, resolvePlanField, type PbViewState, type PlanFieldContext,
} from "./fields.js"
import { loadReplayCorpus, replayPlan, sideFileNames, type ReplayCorpus } from "./plan-replay.js"
import { validateGamePlan } from "./validate.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import type { PlanTraceFile } from "./trace.js"

const data = getData(CURRENT_VERSION)
const DECK = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const deck = DEFAULT_ASSETS_MANAGER.decode(DECK) as DeckConfig
/** 己方驱动牌（牌表内真实 defId：`then.card_def_id` / `self.cardPlayedThisGame.<defId>` 用） */
const CARD = deck.cards[0]
/** 对手侧被揭示的牌（取**另一个** defId：牌表按份列出，前两个条目可能是同一张；同牌表 ⇒ 校验器也不报警） */
const OPP_CARD = deck.cards.find((c) => c !== CARD)!

// ── 合成 fixture ───────────────────────────────────────────────────────

function viewState(opts: { handCard?: number[]; round?: number; turn?: number } = {}): PbViewState {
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
        handCard: (opts.handCard ?? []).map((definitionId, i) => ({ id: -1 - i, definitionId })),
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

type SyntheticCase = "playCard" | "declareEnd" | "elementalTuning"
const CANDIDATE_ORDER: SyntheticCase[] = ["playCard", "declareEnd", "elementalTuning"]

const candidateOf = (c: SyntheticCase) => ({
  action: c === "playCard"
    ? { $case: "playCard" as const, value: { cardId: 1, cardDefinitionId: CARD, targetIds: [] as number[], willBeEffectless: false } }
    : c === "elementalTuning"
      ? { $case: "elementalTuning" as const, value: { removedCardId: -1, targetDice: PbDiceType.OMNI } }
      : { $case: "declareEnd" as const, value: {} },
  preview: [],
  requiredCost: [],
  autoSelectedDice: [],
  validity: ActionValidity.VALID,
  isFast: false,
})

/** 对手 removeEntity 信封（可见性用例；`who` 缺省 = 对手侧 1） */
const removeEm = (reason: number, opts: { who?: number; defId?: number; entityId?: number; where?: number } = {}) => ({
  mutation: {
    $case: "removeEntity",
    value: {
      who: opts.who ?? 1,
      where: opts.where ?? PbEntityArea.HAND,
      entity: { id: opts.entityId ?? 1, definitionId: opts.defId ?? OPP_CARD },
      reason,
    },
  },
})

/** 对手 moveEntity 信封（任务 6：默认 = 从手牌公开上场；`who` 缺省 = 对手侧 1） */
const moveEm = (reason: number, opts: {
  fromWho?: number
  fromWhere?: number
  toWho?: number
  toWhere?: number
  defId?: number
  entityId?: number
} = {}) => ({
  mutation: {
    $case: "moveEntity",
    value: {
      fromWho: opts.fromWho ?? 1,
      fromWhere: opts.fromWhere ?? PbEntityArea.HAND,
      toWho: opts.toWho ?? 1,
      toWhere: opts.toWhere ?? PbEntityArea.SUPPORT,
      entity: { id: opts.entityId ?? 7, definitionId: opts.defId ?? OPP_CARD },
      reason,
    },
  },
})

function makePlan(rules: GamePlanV1["rules"]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "l11000000001",
    parentPlanId: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    author: "test",
    context: { deckCode: DECK, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
  }
}

/** 三个整局计数闸的优先级（观察点）+ 两条驱动规则（打出 / 调和） */
const GATE = { selfPlay: 1, selfTuning: 2, oppReveal: 3 } as const
const DRIVE = { playCard: 10, tuning: 20 } as const

function counterPlan(): GamePlanV1 {
  return makePlan([
    { priority: GATE.selfPlay, when: [{ field: `self.cardPlayedThisGame.${CARD}`, op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "本局已打出过该牌" },
    { priority: GATE.selfTuning, when: [{ field: "self.tuningsThisGame", op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "本局已调和过" },
    { priority: GATE.oppReveal, when: [{ field: `opp.cardPlayedThisGame.${OPP_CARD}`, op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "对手已可见地打出过该牌" },
    { priority: DRIVE.playCard, when: [{ field: `hand.hasCard.${CARD}`, op: "==", value: true }], then: { action_case: "playCard", card_def_id: CARD }, reason: "驱动：打出手牌里的目标牌" },
    { priority: DRIVE.tuning, when: [{ field: "hand.count", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, reason: "驱动：调和一张牌" },
  ])
}

const ioOf = (plan: GamePlanV1) => new PlanPlayerIO({
  side: 0,
  plan,
  gameData: data,
  trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
})

// ── ① 词表 + 求值 ───────────────────────────────────────────────────────

describe("L1-10 整局计数字段：词表与求值", () => {
  it("三个形态在词表内，且属序列设施（--sequence-fields off 整批拒收）", () => {
    for (const field of [`self.cardPlayedThisGame.${CARD}`, "self.tuningsThisGame", `opp.cardPlayedThisGame.${OPP_CARD}`]) {
      expect(isKnownPlanField(field)).toBe(true)
      expect(isKnownPlanField(field, { sequenceFields: false })).toBe(false)
    }
    // 形态腿：非数字 defId / 大小写 / 多余段一律非法
    expect(isKnownPlanField("self.cardPlayedThisGame.x")).toBe(false)
    expect(isKnownPlanField("self.TuningsThisGame")).toBe(false)
    expect(isKnownPlanField("self.tuningsThisGame.extra")).toBe(false)
    expect(isKnownPlanField("opponent.cardPlayedThisGame.1")).toBe(false)
  })

  it("求值读计数器；缺省（旧语料 / 未注入）= 0 且条件可判（不是 undefined/恒假）", () => {
    const ctx = {
      state: viewState(),
      side: 0,
      phaseId: null,
      actionsTakenThisTurn: 1,
      gameData: data,
      cardPlayedThisGame: new Map([[CARD, 2]]),
      tuningsThisGame: 3,
      oppCardPlayedThisGame: new Map([[OPP_CARD, 1]]),
    } satisfies PlanFieldContext
    expect(resolvePlanField(`self.cardPlayedThisGame.${CARD}`, ctx)).toBe(2)
    expect(resolvePlanField(`self.cardPlayedThisGame.${OPP_CARD}`, ctx)).toBe(0)
    expect(resolvePlanField("self.tuningsThisGame", ctx)).toBe(3)
    expect(resolvePlanField(`opp.cardPlayedThisGame.${OPP_CARD}`, ctx)).toBe(1)

    const empty = { ...ctx, cardPlayedThisGame: undefined, tuningsThisGame: undefined, oppCardPlayedThisGame: undefined }
    expect(resolvePlanField(`self.cardPlayedThisGame.${CARD}`, empty)).toBe(0)
    expect(resolvePlanField("self.tuningsThisGame", empty)).toBe(0)
    expect(resolvePlanField(`opp.cardPlayedThisGame.${OPP_CARD}`, empty)).toBe(0)
    // "还没发生" 与 "读不到" 在计数域上同义 ⇒ `== 0` / `>= 1` 都可判
    expect(evaluateWhenCondition({ field: "self.tuningsThisGame", op: "==", value: 0 }, empty)).toBe(true)
    expect(evaluateWhenCondition({ field: "self.tuningsThisGame", op: ">=", value: 1 }, empty)).toBe(false)
  })

  it("validate：on 放行；off 按未知字段拒收（三字段同一条通道）", () => {
    const ctx = { deck: { characters: deck.characters, cards: deck.cards } }
    for (const field of [`self.cardPlayedThisGame.${CARD}`, "self.tuningsThisGame", `opp.cardPlayedThisGame.${OPP_CARD}`]) {
      const plan = makePlan([{ priority: 1, when: [{ field, op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "t" }])
      expect(validateGamePlan(plan, ctx).ok).toBe(true)
      const off = validateGamePlan(plan, ctx, { sequenceFields: false })
      expect(off.ok).toBe(false)
      expect(off.issues.find((i) => i.path.endsWith(".field"))?.message).toBe(`unknown field: ${field}`)
    }
  })

  it("validate：牌 defId 槽位（己方硬闸 / 对手侧劝告性 warning）", () => {
    // 己方槽位走 `checkCardDefRef`：带版本数据时"查不到"是硬 issue（死条件）
    const ctx = { deck: { characters: deck.characters, cards: deck.cards }, data }
    const bogus = 987654
    const selfPlan = makePlan([{ priority: 1, when: [{ field: `self.cardPlayedThisGame.${bogus}`, op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "t" }])
    const selfResult = validateGamePlan(selfPlan, ctx, { sequenceFields: true })
    expect(selfResult.ok).toBe(false)
    expect(selfResult.issues.some((i) => i.path.endsWith("field") && i.message.includes(`card ${bogus} is not in your deck`))).toBe(true)

    const oppPlan = makePlan([{ priority: 1, when: [{ field: `opp.cardPlayedThisGame.${bogus}`, op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "t" }])
    const known = validateGamePlan(oppPlan, { ...ctx, opponentDeck: { characters: deck.characters, cards: deck.cards } })
    expect(known.ok).toBe(true)
    expect(known.warnings.some((w) => w.message.includes("not in opponent deck"))).toBe(true)
    const unknown = validateGamePlan(oppPlan, ctx)
    expect(unknown.ok).toBe(true)
    expect(unknown.warnings.some((w) => w.message.includes("opponent deck is unknown"))).toBe(true)
  })
})

// ── ②③ 执行期计数 + 执行期/回放同事件序一致性 ───────────────────────────

/**
 * 一步 = 一次 notify（可带 mutation）+ 一次 action rpc（三候选恒齐）。
 * `expect` = 该步**应当命中**的规则优先级（执行期与回放必须一致）。
 */
interface Leg {
  name: string
  steps: Array<{ state: PbViewState; mutation?: unknown[]; expect: number }>
}

const LEGS: Leg[] = [
  {
    // 打出一次 → 整局计数 1；同一回合后续决策命中；**回合键变化后仍命中**（不清零）
    name: "self.cardPlayedThisGame：打出累计、回合切换不清零",
    steps: [
      { state: viewState({ handCard: [CARD] }), expect: DRIVE.playCard },
      { state: viewState({ handCard: [CARD] }), expect: GATE.selfPlay },
      { state: viewState({ handCard: [CARD], round: 2, turn: 1 }), expect: GATE.selfPlay },
      { state: viewState({ handCard: [CARD], round: 3, turn: 1 }), expect: GATE.selfPlay },
    ],
  },
  {
    // 调和一次 → tuningsThisGame 1；后续（含换回合）命中
    name: "self.tuningsThisGame：调和累计、回合切换不清零",
    steps: [
      { state: viewState({ handCard: [OPP_CARD] }), expect: DRIVE.tuning },
      { state: viewState({ handCard: [OPP_CARD] }), expect: GATE.selfTuning },
      { state: viewState({ handCard: [OPP_CARD], round: 2, turn: 1 }), expect: GATE.selfTuning },
    ],
  },
  {
    // 对手可见打出：揭示在**本点求值之前**并入（引擎先送 mutation 再要决策）
    name: "opp.cardPlayedThisGame：对手可见打出（reason=played）+ 揭示先于本点求值",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.EVENT_CARD_PLAYED)], expect: GATE.oppReveal },
      { state: viewState({ handCard: [CARD], round: 2, turn: 1 }), expect: GATE.oppReveal },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：公开可见的弃置（disposed）计入",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.CARD_DISPOSED)], expect: GATE.oppReveal },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：调和（引擎置 defId 0）不计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.ELEMENTAL_TUNING, { defId: 0 })], expect: DRIVE.playCard },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：溢出（defId 0）不计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.OVERFLOW, { defId: 0 })], expect: DRIVE.playCard },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：抽牌（drawn）不计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.EVENT_CARD_DRAWN)], expect: DRIVE.playCard },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：己方自己的打出（who=0）不计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.EVENT_CARD_PLAYED, { who: 0 })], expect: DRIVE.playCard },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：对手从手牌公开打出装备（moveEntity equip）计入，且回合切换不清零",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [moveEm(PbMoveEntityReason.EQUIP, { toWhere: PbEntityArea.CHARACTER, entityId: 11 })], expect: GATE.oppReveal },
      { state: viewState({ handCard: [CARD], round: 2, turn: 1 }), expect: GATE.oppReveal },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：对手从手牌公开打出支援（moveEntity createSupport）计入",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [moveEm(PbMoveEntityReason.CREATE_SUPPORT, { toWhere: PbEntityArea.SUPPORT, entityId: 12 })], expect: GATE.oppReveal },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：隐藏手牌（defId 0）的 moveEntity 不计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [moveEm(PbMoveEntityReason.EQUIP, { toWhere: PbEntityArea.CHARACTER, defId: 0, entityId: 13 })], expect: DRIVE.playCard },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：非手牌来源（牌库）的装备 / 支援附着不计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [
        moveEm(PbMoveEntityReason.EQUIP, { fromWhere: PbEntityArea.PILE, toWhere: PbEntityArea.CHARACTER, entityId: 14 }),
        moveEm(PbMoveEntityReason.CREATE_SUPPORT, { fromWhere: PbEntityArea.PILE, toWhere: PbEntityArea.SUPPORT, entityId: 15 }),
      ], expect: DRIVE.playCard },
    ],
  },
  {
    name: "opp.cardPlayedThisGame：己方从手牌打出装备 / 支援（fromWho=0）不计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [
        moveEm(PbMoveEntityReason.EQUIP, { fromWho: 0, toWho: 0, toWhere: PbEntityArea.CHARACTER, entityId: 16 }),
        moveEm(PbMoveEntityReason.CREATE_SUPPORT, { fromWho: 0, toWho: 0, toWhere: PbEntityArea.SUPPORT, entityId: 17 }),
      ], expect: DRIVE.playCard },
    ],
  },
]

/** 执行期跑一条腿：返回逐决策点的命中优先级（null = 兜底）与真 trace */
async function runLegRuntime(plan: GamePlanV1, leg: Leg) {
  const io = ioOf(plan)
  for (const step of leg.steps) {
    io.notify({ state: step.state, ...(step.mutation !== undefined ? { mutation: step.mutation } : {}) } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: CANDIDATE_ORDER.map(candidateOf) }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
  }
  const trace = io.getTraceFile()
  const fired = trace.entries
    .filter((e) => e.method === "action")
    .map((e) => e.matchedRule?.priority ?? null)
  return { trace, fired }
}

/** 把执行期真 trace 写成单局 fixture 目录后装载回放语料 */
async function corpusOfRuntimeTrace(trace: unknown): Promise<{ corpus: ReplayCorpus; cleanup: () => void }> {
  const runDir = mkdtempSync(join(tmpdir(), "plan-thisgame-"))
  const gameDir = join(runDir, "game-0001")
  mkdirSync(gameDir, { recursive: true })
  writeFileSync(join(gameDir, sideFileNames(0).traceName), JSON.stringify(trace))
  const corpus = await loadReplayCorpus(runDir, 0)
  return { corpus, cleanup: () => rmSync(runDir, { recursive: true, force: true }) }
}

describe("L1-10 整局计数：执行期计数（合成 rpc）", () => {
  for (const leg of LEGS) {
    it(leg.name, async () => {
      const { fired } = await runLegRuntime(counterPlan(), leg)
      expect(fired).toEqual(leg.steps.map((s) => s.expect))
    })
  }
})

describe("L1-10 整局计数：执行期与静态回放同事件序一致", () => {
  for (const leg of LEGS) {
    it(leg.name, async () => {
      const plan = counterPlan()
      const { trace, fired } = await runLegRuntime(plan, leg)
      const { corpus, cleanup } = await corpusOfRuntimeTrace(trace)
      try {
        expect(corpus.points).toHaveLength(leg.steps.length)
        const result = replayPlan(plan, corpus, data)
        const replayed = result.pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop())))
        // 回放从语料累计出的计数必须落在与执行期**同一个**判定上（不是"未设置"恒假）
        expect(replayed).toEqual(fired)
        expect(replayed).toEqual(leg.steps.map((s) => s.expect))
        expect(result.fallbackRate).toBe(0)
      } finally {
        cleanup()
      }
    })
  }
})

// ── ④ 旧语料下界 + 零扰动 ───────────────────────────────────────────────

/** 手写旧形态语料（无 `chosenAction` / `oppRevealedCardDefIds` 两个增量键） */
function legacyCorpus(): ReplayCorpus {
  return {
    side: 0,
    gameCount: 1,
    hasEval: false,
    points: [
      { game: "game-0001", seq: 0, round: 1, turn: 0, state: viewState({ handCard: [CARD] }), traceRule: null },
      { game: "game-0001", seq: 1, round: 1, turn: 0, state: viewState({ handCard: [CARD] }), traceRule: null },
    ],
  }
}

describe("L1-10 整局计数：旧语料下界与零扰动", () => {
  it("旧 ReplayPoint（无新键）⇒ 三字段按 0 求值（驱动规则命中，计数闸不命中）", () => {
    const plan = counterPlan()
    const result = replayPlan(plan, legacyCorpus(), data)
    expect(result.pointKeys).toEqual([`global:${DRIVE.playCard}`, `global:${DRIVE.playCard}`])
  })

  it("引用新字段的语料键不扰动不引用它们的计划（逐字节同）", () => {
    const plain = makePlan([{ priority: 1, when: [{ field: "hand.count", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, reason: "不引用整局计数" }])
    const legacy = legacyCorpus()
    const withKeys: ReplayCorpus = {
      ...legacy,
      points: legacy.points.map((p) => ({
        ...p,
        chosenAction: { actionCase: "elementalTuning" },
        oppRevealedCardDefIds: [OPP_CARD, OPP_CARD],
      })),
    }
    expect(JSON.stringify(replayPlan(plain, withKeys, data))).toBe(JSON.stringify(replayPlan(plain, legacy, data)))
  })
})

// ── ⑤ 任务 6：moveEntity 出牌计数 + 同实体去重（无双计）────────────────────

/** 精确计数闸：区分 1 次 / 2 次 / ≥1 次（同实体去重的判据） */
function exactCounterPlan(): GamePlanV1 {
  return makePlan([
    { priority: 1, when: [{ field: `opp.cardPlayedThisGame.${OPP_CARD}`, op: "==", value: 1 }], then: { action_case: "declareEnd" }, reason: "对手恰好公开打出 1 张" },
    { priority: 2, when: [{ field: `opp.cardPlayedThisGame.${OPP_CARD}`, op: "==", value: 2 }], then: { action_case: "declareEnd" }, reason: "对手恰好公开打出 2 张" },
    { priority: 3, when: [{ field: `opp.cardPlayedThisGame.${OPP_CARD}`, op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "对手已公开打出" },
    { priority: DRIVE.playCard, when: [{ field: `hand.hasCard.${CARD}`, op: "==", value: true }], then: { action_case: "playCard", card_def_id: CARD }, reason: "驱动：打出手牌里的目标牌" },
    { priority: DRIVE.tuning, when: [{ field: "hand.count", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, reason: "驱动：调和一张牌" },
  ])
}

const EXACT_LEGS: Leg[] = [
  {
    // 同一张装备：move 上场计 1 次后，同实体被 remove（target-of-support / 弃置）不再 +1
    name: "同一张装备：move 上场计 1 次后，同实体被 remove 不再计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [moveEm(PbMoveEntityReason.EQUIP, { toWhere: PbEntityArea.CHARACTER, entityId: 31 })], expect: 1 },
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.TARGET_OF_SUPPORT_PLAYED, { where: PbEntityArea.SUPPORT, entityId: 31 })], expect: 1 },
      { state: viewState({ handCard: [CARD], round: 2, turn: 1 }), expect: 1 },
    ],
  },
  {
    // 同 defId 两张不同实体：两张各计 1 次；第一张的移除不再计
    name: "同 defId 两张不同实体：第二张 move 上场计到 2 次，第一张的移除不再计",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [moveEm(PbMoveEntityReason.EQUIP, { toWhere: PbEntityArea.CHARACTER, entityId: 41 })], expect: 1 },
      { state: viewState({ handCard: [CARD] }), mutation: [moveEm(PbMoveEntityReason.EQUIP, { toWhere: PbEntityArea.CHARACTER, entityId: 42 })], expect: 2 },
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.TARGET_OF_SUPPORT_PLAYED, { where: PbEntityArea.CHARACTER, entityId: 41 })], expect: 2 },
    ],
  },
  {
    // 事件牌：单次 remove played 只计 1 次（不因同实体再计）
    name: "事件牌：单次 remove played 只计 1 次",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.EVENT_CARD_PLAYED, { where: PbEntityArea.HAND, entityId: 51 })], expect: 1 },
      { state: viewState({ handCard: [CARD], round: 2, turn: 0 }), expect: 1 },
    ],
  },
  {
    // 装备替换：旧装备 overflow 移除（不计）+ 新装备 move 上场（计 1）⇒ 恰好 1 次
    name: "装备替换：旧装备 overflow 移除 + 新装备 move 上场 ⇒ 恰好 1 次",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [
        removeEm(PbRemoveEntityReason.OVERFLOW, { defId: OPP_CARD, where: PbEntityArea.CHARACTER, entityId: 61 }),
        moveEm(PbMoveEntityReason.EQUIP, { toWhere: PbEntityArea.CHARACTER, entityId: 62 }),
      ], expect: 1 },
    ],
  },
  {
    // 同定义支援顶替：新牌从手牌被 remove（support-overridden，计 1）且旧实体保留（先前已计过）
    name: "同定义支援顶替：remove support-overridden（手牌新牌）与先前 move 累计 2 次",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [moveEm(PbMoveEntityReason.CREATE_SUPPORT, { toWhere: PbEntityArea.SUPPORT, entityId: 71 })], expect: 1 },
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.CREATE_SUPPORT_OVERRIDDEN, { where: PbEntityArea.HAND, entityId: 72 })], expect: 2 },
    ],
  },
  {
    // 旧口径保留：未计过的同 defId 可见弃置仍计 1 次
    name: "未计过的可见弃置仍计 1 次",
    steps: [
      { state: viewState({ handCard: [CARD] }), mutation: [removeEm(PbRemoveEntityReason.CARD_DISPOSED, { where: PbEntityArea.HAND, entityId: 81 })], expect: 1 },
    ],
  },
]

describe("L1-10 × 任务 6：opp.cardPlayedThisGame 的实体去重（无双计）", () => {
  for (const leg of EXACT_LEGS) {
    it(`执行期：${leg.name}`, async () => {
      const { fired } = await runLegRuntime(exactCounterPlan(), leg)
      expect(fired).toEqual(leg.steps.map((s) => s.expect))
    })
  }
  for (const leg of EXACT_LEGS) {
    it(`执行期与静态回放一致：${leg.name}`, async () => {
      const plan = exactCounterPlan()
      const { trace, fired } = await runLegRuntime(plan, leg)
      const { corpus, cleanup } = await corpusOfRuntimeTrace(trace)
      try {
        const result = replayPlan(plan, corpus, data)
        const replayed = result.pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop())))
        expect(replayed).toEqual(fired)
        expect(replayed).toEqual(leg.steps.map((s) => s.expect))
        expect(result.fallbackRate).toBe(0)
      } finally {
        cleanup()
      }
    })
  }
})

describe("L1-10 × 任务 6：影子分支（forkShadow）与主 IO 同口径去重", () => {
  it("forkShadow 拷贝 oppCountedCardEntities：同一实体已计数后，影子分支不再重复计", () => {
    const io = ioOf(exactCounterPlan())
    io.notify({
      state: viewState({ handCard: [CARD] }),
      mutation: [moveEm(PbMoveEntityReason.EQUIP, { toWhere: PbEntityArea.CHARACTER, entityId: 31 })],
    } as never)
    type ShadowProbe = {
      forkShadow(): PlanPlayerIO
      oppCountedCardEntities: Set<number>
      oppCardPlayedThisGame: Map<number, number>
    }
    const shadow = (io as unknown as ShadowProbe).forkShadow()
    const probe = shadow as unknown as ShadowProbe
    expect(probe.oppCountedCardEntities.has(31)).toBe(true)
    expect(probe.oppCardPlayedThisGame.get(OPP_CARD)).toBe(1)
    // 影子分支收到同一实体的后续 remove：已去重 ⇒ 不 +1（若未拷贝集合会变成 2）
    shadow.notify({
      state: viewState({ handCard: [CARD] }),
      mutation: [removeEm(PbRemoveEntityReason.TARGET_OF_SUPPORT_PLAYED, { where: PbEntityArea.CHARACTER, entityId: 31 })],
    } as never)
    expect(probe.oppCardPlayedThisGame.get(OPP_CARD)).toBe(1)
  })
})

// ── ⑥ 真实引擎：对手从手牌打出装备 / 支援 / 事件牌，执行期计数与回放一致 ──

/** 牌表内真实 defId：0 费圣遗物 / 2 费支援 / 0 费事件 */
const REAL_EQUIP_CARD = 312027
const REAL_SUPPORT_CARD = 323001
const REAL_EVENT_CARD = 332003

function stubReply(method: string, value: Record<string, unknown>) {
  return { response: { $case: method as never, value: value as never } }
}

/** 计数闸：首回合对手未出牌 ⇒ priority 2（过）；公开打出恰好 1 张后 ⇒ priority 0（== 1） */
function realEnginePlan(targetDefId: number): GamePlanV1 {
  return makePlan([
    { priority: 0, when: [{ field: `opp.cardPlayedThisGame.${targetDefId}`, op: "==", value: 1 }], then: { action_case: "declareEnd" }, reason: "对手恰好公开打出 1 张" },
    { priority: 1, when: [{ field: `opp.cardPlayedThisGame.${targetDefId}`, op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "对手已公开打出" },
    { priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "过" },
  ])
}

/**
 * 真实 @gi-tcg/core 引擎驱动一局（有界：15 回合内自然结束；最多等 30s 后 terminate）：
 * - side 0 = PlanPlayerIO（计数闸计划），side 1 = 脚本对手（仅首回合从手牌打出一次指定牌，其余 declareEnd）；
 * - 对手牌组 = 3 名角色 + 30 张目标牌（noShuffle ⇒ 起手必有目标牌）。
 */
async function runRealEngineOppCardPlay(targetDefId: number): Promise<{ plan: GamePlanV1; trace: PlanTraceFile; fired: (number | null)[] }> {
  const opponentDeck: DeckConfig = {
    characters: deck.characters,
    cards: Array.from({ length: 30 }, () => targetDefId),
    noShuffle: true,
  }
  const initialState = Game.createInitialState({
    data,
    decks: [{ ...deck, noShuffle: true } as DeckConfig, opponentDeck],
    randomSeed: 20261204,
  })
  const game = new Game(initialState)
  const plan = realEnginePlan(targetDefId)
  const io = new PlanPlayerIO({
    side: 0,
    plan,
    gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
  })
  let opponentPlayed = false
  const opponentIo = {
    notify: () => {},
    rpc: (request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      const value = (request.request?.value ?? {}) as Record<string, unknown>
      if (method === "action") {
        const actions = (value.action ?? []) as Array<{
          validity?: number
          action?: { $case?: string; value?: { cardDefinitionId?: number } }
          autoSelectedDice?: number[]
        }>
        if (!opponentPlayed) {
          const idx = actions.findIndex((a) =>
            a.validity === ActionValidity.VALID
            && a.action?.$case === "playCard"
            && a.action.value?.cardDefinitionId === targetDefId)
          if (idx >= 0) {
            opponentPlayed = true
            return Promise.resolve(stubReply("action", {
              chosenActionIndex: idx,
              usedDice: actions[idx]?.autoSelectedDice ?? [],
            }))
          }
        }
        const endIdx = Math.max(0, actions.findIndex((a) => a.validity === ActionValidity.VALID && a.action?.$case === "declareEnd"))
        return Promise.resolve(stubReply("action", {
          chosenActionIndex: endIdx,
          usedDice: actions[endIdx]?.autoSelectedDice ?? [],
        }))
      }
      if (method === "chooseActive") {
        const candidateIds = (value.candidateIds ?? []) as number[]
        return Promise.resolve(stubReply("chooseActive", { activeCharacterId: candidateIds[0] ?? 0 }))
      }
      if (method === "rerollDice") return Promise.resolve(stubReply("rerollDice", { diceToReroll: [] }))
      if (method === "switchHands") {
        return Promise.resolve(stubReply("switchHands", { removedHandIds: [], handCardDefinitionIds: [], handCardEntityIds: [] }))
      }
      if (method === "selectCard") {
        const ids = (value.candidateDefinitionIds ?? []) as number[]
        return Promise.resolve(stubReply("selectCard", { selectedDefinitionId: ids[0] ?? 0 }))
      }
      return Promise.resolve(stubReply("action", { chosenActionIndex: 0, usedDice: [] }))
    },
  }
  game.players[0].io = {
    notify: (n: unknown) => io.notify(n as never),
    rpc: (request: never) => io.rpc(request),
  } as never
  game.players[1].io = opponentIo as never
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      game.start().catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          try { game.terminate() } catch { /* already ended */ }
          resolve(null)
        }, 30_000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    try { game.terminate() } catch { /* already ended */ }
  }
  const trace = io.getTraceFile()
  const fired = trace.entries
    .filter((e) => e.method === "action")
    .map((e) => e.matchedRule?.priority ?? null)
  return { plan, trace, fired }
}

describe("L1-10 × 任务 6：真实引擎对手出牌计数（装备 / 支援 / 事件）", () => {
  const cases: Array<[string, number]> = [
    ["装备（0 费圣遗物，moveEntity equip）", REAL_EQUIP_CARD],
    ["支援（2 费支援，moveEntity createSupport）", REAL_SUPPORT_CARD],
    ["事件（0 费事件，removeEntity played）", REAL_EVENT_CARD],
  ]
  for (const [name, defId] of cases) {
    it(`${name}：首回合后恰好计 1 次，且执行期与静态回放一致`, async () => {
      const { plan, trace, fired } = await runRealEngineOppCardPlay(defId)
      expect(fired[0]).toBe(2)
      expect(fired.length).toBeGreaterThan(1)
      // 对手只打出一次 ⇒ 之后每个决策点都应命中精确「== 1」闸（priority 0）
      expect(fired.slice(1).every((p) => p === 0)).toBe(true)
      const { corpus, cleanup } = await corpusOfRuntimeTrace(trace)
      try {
        const result = replayPlan(plan, corpus, data)
        const replayed = result.pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop())))
        expect(replayed).toEqual(fired)
        expect(result.fallbackRate).toBe(0)
      } finally {
        cleanup()
      }
    }, 60_000)
  }
})
