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
 * M1 验收：GamePlanV1 校验 + PlanPlayerIO 确定性对局 + trace 产出。
 */

import { beforeAll, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, Game, deserializeGameStateLog, exposeState, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, PbDiceRequirementType, PbDiceType, PbEntityArea, PbModifyDirection, PbMoveEntityReason, PbPhaseType, PbRemoveEntityReason, createRpcRequest } from "@gi-tcg/typings"
import { SandboxRunner } from "../../sandbox/runner.js"
import { PolicyPlayerIO } from "../io/policy-player-io.js"
import { BaselinePolicy } from "../policy/baseline-policy.js"
import { MID_GAME_SWITCH_HANDS_NOTE, PlanPlayerIO } from "./plan-player-io.js"
import { diceTypeNameOf, isEngineDelegatedPick, sigHashOf } from "./trace.js"
import { evaluateWhenCondition, planStateSignature, cardCountMapOf } from "./fields.js"
import { computePlanId, validateGamePlan } from "./validate.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
// L1-3/L1-5 K1b：加权 tie-break 的渲染面（行尾分数分解）单一来源
import { formatChosen } from "./cli/evidence-extract.js"
import { runPlanBatch } from "./batch-runner.js"
import { computePortfolioId, type ResolvedPortfolio } from "./portfolio.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import type { RpcAction } from "./action-match.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

function makePlan(overrides: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "testplan001",
    parentPlanId: null,
    createdAt: "2026-08-22T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "mirror" } },
    predictions: {
      winRateEstimate: 0.5,
      expectedRounds: 6,
      confidence: 0.5,
      keyThreats: ["测试威胁"],
    },
    opening: {
      chooseActive: [{ characterDefId: deck0.characters[0], reason: "首发一号位" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "保留火骰与万能" }],
    },
    phases: [],
    rules: [
      {
        priority: 1,
        when: [],
        then: { action_case: "useSkill", kills: true },
        reason: "能斩必斩",
      },
      {
        priority: 10,
        when: [{ field: "opponent.active.aura", op: "==", value: "none" }],
        then: { action_case: "useSkill", skill_type: "elemental_skill" },
        reason: "无附着优先挂元素",
      },
      {
        priority: 90,
        when: [{ field: "dice.total", op: "<=", value: 2 }],
        then: { action_case: "declareEnd" },
        reason: "骰尽结束回合",
      },
    ],
    fallback: { policy: "conservative" },
    ...overrides,
  }
}

describe("GamePlanV1 validator", () => {
  it("accepts a hand-written valid plan", () => {
    const result = validateGamePlan(makePlan(), { deck: deck0 })
    expect(result.issues).toEqual([])
    expect(result.ok).toBe(true)
  })

  it("rejects unknown when-field", () => {
    const plan = makePlan()
    plan.rules[1].when = [{ field: "self.active.mana", op: ">=", value: 1 }]
    const result = validateGamePlan(plan, { deck: deck0 })
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.path.includes("when") && i.message.includes("unknown field"))).toBe(true)
  })

  it("rejects card_def_id not in deck", () => {
    const plan = makePlan()
    plan.rules.push({
      priority: 20,
      then: { action_case: "playCard", card_def_id: 999999 },
      reason: "不存在的手牌",
    })
    const result = validateGamePlan(plan, { deck: deck0 })
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.message.includes("not in deck"))).toBe(true)
  })

  it("rejects duplicate priority within a chain", () => {
    const plan = makePlan()
    plan.rules.push({
      priority: 10,
      then: { action_case: "declareEnd" },
      reason: "重复优先级",
    })
    const result = validateGamePlan(plan, { deck: deck0 })
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.message.includes("duplicate priority"))).toBe(true)
  })

  it("rejects missing predictions", () => {
    const plan = makePlan()
    ;(plan.predictions as unknown) = undefined
    const result = validateGamePlan(plan, { deck: deck0 })
    expect(result.ok).toBe(false)
  })

  it("computePlanId is content-addressed and stable", () => {
    const a = computePlanId(makePlan())
    const b = computePlanId(makePlan())
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{12}$/)
    const c = computePlanId(makePlan({ author: "someone-else" }))
    expect(c).not.toBe(a)
  })

  it("rejects phaseId containing ':' (breaks ruleRef parsing)", () => {
    const plan = makePlan()
    plan.phases = [{
      phaseId: "late:game",
      when: [{ field: "round", op: ">=", value: 3 }],
      rules: [],
    }]
    const result = validateGamePlan(plan, { deck: deck0 })
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.path.includes("phaseId") && i.message.includes(":"))).toBe(true)
  })

  it("rejects numeric then.target not in a deck (dead rule)", () => {
    const plan = makePlan()
    plan.rules.push({
      priority: 30,
      then: { action_case: "switchActive", target: 999999 },
      reason: "切换到不存在的角色",
    })
    const result = validateGamePlan(plan, { deck: deck0 })
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.path.includes("target") && i.message.includes("not in"))).toBe(true)
  })

  it("accepts numeric then.target referencing a deck character defId", () => {
    const plan = makePlan()
    plan.rules.push({
      priority: 30,
      then: { action_case: "switchActive", target: deck0.characters[1] },
      reason: "切换到二号位",
    })
    const result = validateGamePlan(plan, { deck: deck0 })
    expect(result.ok).toBe(true)
  })

  it("boolean fields coerce numeric literals (alive == 1 is true, not dead)", () => {
    const plan = makePlan()
    plan.rules.push({
      priority: 40,
      when: [{ field: "self.active.alive", op: "==", value: 1 }],
      then: { action_case: "declareEnd" },
      reason: "出战角色存活时结束（恒真条件）",
    })
    const result = validateGamePlan(plan, { deck: deck0 })
    expect(result.ok).toBe(true)
    // 纯函数层面：最小 state 上验证布尔 actual 与数字 expected 的同化
    const fakeState = {
      roundNumber: 2,
      currentTurn: 0,
      player: [
        {
          activeCharacterId: 11,
          character: [{ id: 11, definitionId: deck0.characters[0], defeated: false, health: 10 }],
          dice: [], handCard: [], summon: [], support: [],
        },
        {
          activeCharacterId: 21,
          character: [{ id: 21, definitionId: deck1.characters[0], defeated: false, health: 10 }],
          dice: [], handCard: [], summon: [], support: [],
        },
      ],
    } as never
    const ctx = { state: fakeState, side: 0 as const, phaseId: null, actionsTakenThisTurn: 1, gameData: data }
    expect(evaluateWhenCondition({ field: "self.active.alive", op: "==", value: 1 }, ctx)).toBe(true)
    expect(evaluateWhenCondition({ field: "self.active.alive", op: "==", value: 0 }, ctx)).toBe(false)
    expect(evaluateWhenCondition({ field: "self.active.alive", op: "==", value: true }, ctx)).toBe(true)
  })

  it("opp.hand.hasCardP 语义校验：劝告性警告，不拒", () => {
    const withHasCardP = (defId: number): GamePlanV1 => {
      const plan = makePlan()
      plan.rules.push({
        priority: 50,
        when: [{ field: `opp.hand.hasCardP.${defId}`, op: ">=", value: 0.5 }],
        then: { action_case: "declareEnd" },
        reason: "对手可能握着关键牌时收手",
      })
      return plan
    }
    const inDeck = deck0.cards[0]

    // mirror 上下文 + 提供对手牌表：卡在表内 → 无警告
    const ok = validateGamePlan(withHasCardP(inDeck), { deck: deck0, opponentDeck: deck0 })
    expect(ok.ok).toBe(true)
    expect(ok.warnings).toEqual([])

    // 卡不在对手牌表 → ok 仍为 true，但给"恒假死规则"警告
    const notIn = validateGamePlan(withHasCardP(999999), { deck: deck0, opponentDeck: deck0 })
    expect(notIn.ok).toBe(true)
    expect(notIn.warnings.some((w) => w.message.includes("not in opponent deck"))).toBe(true)

    // 对手牌表未知（未提供 opponentDeck）→ 给"无法校验"警告
    const unknown = validateGamePlan(withHasCardP(inDeck), { deck: deck0 })
    expect(unknown.ok).toBe(true)
    expect(unknown.warnings.some((w) => w.message.includes("opponent deck is unknown"))).toBe(true)
  })

  it("planStateSignature is key-order independent (stable stringify)", () => {
    const a = { roundNumber: 1, b: 2, player: [{ status: 4, id: 7 }] }
    const b = { b: 2, roundNumber: 1, player: [{ id: 7, status: 4 }] }
    expect(planStateSignature(a as never)).toBe(planStateSignature(b as never))
  })
})

describe("PlanPlayerIO smoke (plan vs baseline)", () => {
  async function runGame(seed: number, plan: GamePlanV1) {
    const runner = new SandboxRunner()
    const planIo = new PlanPlayerIO({
      side: 0,
      plan,
      gameData: data,
      trace: { planId: plan.planId, parentPlanId: plan.parentPlanId, side: 0, opponentPolicy: "baseline" },
    })
    const baselineIo = new PolicyPlayerIO({
      side: 1,
      policy: new BaselinePolicy(),
      searchOptions: { enabled: false },
    })
    const result = await runner.runOne(
      [deck0, deck1],
      data,
      [planIo, baselineIo],
      { captureReplay: true, seed },
    )
    return { result, trace: planIo.getTraceFile() }
  }

  it("completes a game with trace + state log, deterministically", async () => {
    const plan = makePlan()
    const g1 = await runGame(4201, plan)
    const g2 = await runGame(4201, plan)

    // 对局完成且结果确定
    expect(g1.result.winner === 0 || g1.result.winner === 1).toBe(true)
    expect(g1.result.rounds).toBeGreaterThan(0)
    expect(g1.result.winner).toBe(g2.result.winner)
    expect(g1.result.rounds).toBe(g2.result.rounds)

    // 动作序列逐点一致
    const seq1 = g1.trace.entries.map((e) => [e.method, e.matchedRule?.priority ?? null, e.chosen])
    const seq2 = g2.trace.entries.map((e) => [e.method, e.matchedRule?.priority ?? null, e.chosen])
    expect(JSON.stringify(seq1)).toBe(JSON.stringify(seq2))

    // trace 覆盖：有 action 决策点，summary 自洽
    const actions = g1.trace.entries.filter((e) => e.method === "action")
    expect(actions.length).toBeGreaterThan(0)
    expect(g1.trace.summary.decisionCounts.total).toBe(g1.trace.entries.length)
    expect(["win", "loss", "draw"]).toContain(g1.trace.summary.result)

    // 规则确实命中过（斩杀/挂元素/结束规则至少其一）
    expect(g1.trace.summary.decisionCounts.ruleMatched).toBeGreaterThan(0)

    // state log 与 trace 并存且可互链（同 round/turn 量级）
    expect(g1.result.replayLogJson).toBeDefined()
    const stateCount = (g1.result.replayLogJson as { store?: unknown[] }).store?.length ?? 0
    expect(stateCount).toBeGreaterThan(0)
    const maxRound = Math.max(...g1.trace.entries.map((e) => e.round))
    expect(maxRound).toBeLessThanOrEqual(g1.result.rounds)

    // 签名对齐不变量：trace 的 action 决策点应能在 state log 中按
    // exposeState(0, state) 签名精确找回（允许少量引擎 pause/notify 边界差异）
    const stateLog = deserializeGameStateLog(data, g1.result.replayLogJson!)
    const logSigs = new Set(
      stateLog
        .filter((e) => e.canResume && e.state.phase === "action")
        .map((e) => planStateSignature(exposeState(0, e.state))),
    )
    const unmatched = actions.filter((a) => a.stateSignature && !logSigs.has(a.stateSignature))
    expect(unmatched.length / actions.length).toBeLessThan(0.1)
  }, 60000)

  it("empty-rules plan exercises fallback on every action", async () => {
    const plan = makePlan({
      rules: [],
      opening: { chooseActive: [], mulligan: [], reroll: [] },
    })
    const { trace } = await runGame(4202, plan)
    const actions = trace.entries.filter((e) => e.method === "action")
    expect(actions.length).toBeGreaterThan(0)
    expect(actions.every((e) => e.fallbackUsed)).toBe(true)
    expect(actions.every((e) => e.fallbackPolicy === "conservative")).toBe(true)
    expect(trace.summary.coverage).toBe(0)
  }, 60000)

  it("L1-3/L1-5 K1b：声明 scoreWeights 的规则在 trace 里落 chosen.scoreBreakdown（且只在声明时落）", async () => {
    const K1B_PRIORITY = 10
    const weighted = makePlan({
      // 价值表：把"元素战技"这份技能声明成局面化价值（经 declared_value 特征进分）
      values: { "defId:17032": { value: 1, perDie: -0.25 } },
      rules: [
        {
          priority: K1B_PRIORITY,
          when: [],
          then: {
            action_case: "useSkill",
            skill_type: "elemental_skill",
            scoreWeights: { damage: 2, cost: -1, clamp: true, killBonus: 3, feature: [{ name: "declared_value", weight: 1 }] },
          },
          reason: "K1b 加权 tie-break 接线",
        },
        { priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "骰尽结束回合" },
      ],
    })
    const g = await runGame(4205, weighted)
    const actions = g.trace.entries.filter((e) => e.method === "action")
    expect(actions.length).toBeGreaterThan(0)
    const k1b = actions.filter((e) => e.matchedRule?.priority === K1B_PRIORITY)
    expect(k1b.length).toBeGreaterThan(0)
    for (const e of k1b) {
      const b = e.chosen?.scoreBreakdown
      expect(b?.mode).toBe("weighted")
      // score = Σ contribution（分解自洽的机械不变量）
      expect(b!.score).toBe(b!.terms.reduce((s, t) => s + t.contribution, 0))
      // 特征序 = 闭词表序（渲染字节与分解同源）
      const order = ["preview_damage", "clamped_damage", "cost", "kills", "clamped_kills", "prefer_reaction", "declared_value", "discard_rank"]
      const idx = b!.terms.map((t) => order.indexOf(t.feature))
      expect(idx).toEqual([...idx].sort((x, y) => x - y))
    }
    // 渲染面：加权路径的行尾带分数分解（单一来源 = formatChosen）
    const rendered = formatChosen(k1b[0].chosen)
    expect(rendered).toContain(" [score ")
    // 未声明 scoreWeights 的规则命中条目**不**落该键（旧形状逐字节兼容）
    for (const e of actions.filter((x) => x.matchedRule?.priority !== K1B_PRIORITY)) {
      expect(e.chosen === null || !("scoreBreakdown" in e.chosen)).toBe(true)
    }
    // 旧计划对照臂：整份 trace 无 scoreBreakdown 键
    const legacy = await runGame(4205, makePlan())
    expect(JSON.stringify(legacy.trace)).not.toContain("scoreBreakdown")
    expect(legacy.trace.entries.every((e) => e.chosen === null || !("scoreBreakdown" in e.chosen))).toBe(true)
  }, 120000)

  it("action 决策点 trace 携带 opp.threat 读数（确定性、仅 action 条目）", async () => {
    const g1 = await runGame(4203, makePlan())
    const g2 = await runGame(4203, makePlan())

    const actions = g1.trace.entries.filter((e) => e.method === "action")
    expect(actions.length).toBeGreaterThan(0)
    // 仓库内 data 源码可读：威胁读数应实际产生（dist 环境下允许整体省略）
    const withThreat = actions.filter((e) => e.threat !== undefined)
    expect(withThreat.length).toBeGreaterThan(0)
    for (const e of withThreat) {
      const t = e.threat!
      if (t.maxDamage !== undefined) expect(typeof t.maxDamage).toBe("number")
      if (t.lethal !== undefined) expect(typeof t.lethal).toBe("boolean")
      if (t.lethalP !== undefined) {
        expect(t.lethalP).toBeGreaterThanOrEqual(0)
        expect(t.lethalP).toBeLessThanOrEqual(1)
      }
      if (t.burstReady !== undefined) expect(typeof t.burstReady).toBe("boolean")
      if (t.burstP !== undefined) {
        expect(t.burstP).toBeGreaterThanOrEqual(0)
        expect(t.burstP).toBeLessThanOrEqual(1)
      }
    }
    // 非 action 条目不携带 threat
    expect(
      g1.trace.entries.filter((e) => e.method !== "action").every((e) => e.threat === undefined),
    ).toBe(true)
    // 同 seed 重跑：threat 读数逐点一致
    const threatSeq = (entries: typeof g1.trace.entries) =>
      JSON.stringify(entries.map((e) => e.threat ?? null))
    expect(threatSeq(g2.trace.entries)).toBe(threatSeq(g1.trace.entries))
  }, 60000)

  it("opp.hand.hasCardP：注入对手牌表后规则命中，未注入时静默不命中", async () => {
    const targetCard = deck1.cards[0]
    const plan = makePlan({
      rules: [
        {
          priority: 1,
          when: [{ field: `opp.hand.hasCardP.${targetCard}`, op: ">=", value: 0 }],
          then: { action_case: "declareEnd" },
          reason: "接线验证：hasCardP 可解析即命中（declareEnd 让对局快速收敛）",
        },
        ...makePlan().rules.map((r) => ({ ...r, priority: r.priority + 10 })),
      ],
    })
    const runWired = async (wired: boolean) => {
      const runner = new SandboxRunner()
      const planIo = new PlanPlayerIO({
        side: 0,
        plan,
        gameData: data,
        opponentDeckCards: wired ? cardCountMapOf(deck1.cards) : undefined,
        trace: { planId: plan.planId, parentPlanId: plan.parentPlanId, side: 0, opponentPolicy: "baseline" },
      })
      const baselineIo = new PolicyPlayerIO({
        side: 1,
        policy: new BaselinePolicy(),
        searchOptions: { enabled: false },
      })
      await runner.runOne([deck0, deck1], data, [planIo, baselineIo], { captureReplay: true, seed: 4204 })
      return planIo.getTraceFile()
    }
    const wired = await runWired(true)
    expect(wired.entries.filter((e) => e.matchedRule?.priority === 1).length).toBeGreaterThan(0)
    const unwired = await runWired(false)
    expect(unwired.entries.every((e) => e.matchedRule?.priority !== 1)).toBe(true)
  }, 60000)
})

// ── 两层组合模式（General+Single portfolio；D1=A 层主序，D2 生效计划）────────
// 合成 notify + rpc（不走真实引擎），精确断言层序、层键与归属。

const generalComboPlan = (overrides: Partial<GamePlanV1> = {}): GamePlanV1 => makePlan({
  planId: "ge0000000001",
  context: { deckCode: DECK0, opponent: { kind: "unknown_deck" } },
  opening: { chooseActive: [], mulligan: [], reroll: [] },
  phases: [],
  rules: [{ priority: 10, then: { action_case: "declareEnd" }, reason: "general 收" }],
  fallback: { policy: "conservative" },
  ...overrides,
})

const singleComboPlan = (overrides: Partial<GamePlanV1> = {}): GamePlanV1 => makePlan({
  planId: "si0000000001",
  context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
  opening: { chooseActive: [], mulligan: [], reroll: [] },
  phases: [],
  rules: [{ priority: 500, then: { action_case: "elementalTuning" }, reason: "single 调和优先" }],
  fallback: { policy: "declare_end" },
  ...overrides,
})

const fakeActionState = () => ({
  roundNumber: 1,
  currentTurn: 0,
  player: [
    {
      activeCharacterId: 11,
      character: [
        { id: 11, definitionId: deck0.characters[0], defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
        { id: 12, definitionId: deck0.characters[1], defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
        { id: 13, definitionId: deck0.characters[2], defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
      ],
      dice: [8, 8, 3, 3, 3, 3, 3, 3],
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
const candidateOf = (c: SyntheticCase) => ({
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
})

const comboIo = (general: GamePlanV1, single: GamePlanV1 | null, label = "hongniu") =>
  new PlanPlayerIO({
    side: 0,
    plan: general,
    ...(single ? { single: { plan: single, label } } : {}),
    gameData: data,
    trace: {
      planId: general.planId,
      parentPlanId: null,
      side: 0,
      opponentPolicy: "baseline",
      ...(single ? { routing: `single:${label}` as const, portfolioId: "pf0000000000" } : {}),
    },
  })

/** notify 合成 state 后发一次 action rpc，返回 chosenActionIndex */
const actOnce = async (io: PlanPlayerIO, cases: SyntheticCase[]): Promise<number> => {
  io.notify({ state: fakeActionState() } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: cases.map(candidateOf) }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  return resp.response.value.chosenActionIndex
}

describe("两层组合模式（General+Single，合成 rpc）", () => {
  it("D1=A：single 层整体前置——priority 500 仍先于 general 的 10 求值", async () => {
    const io = comboIo(generalComboPlan(), singleComboPlan())
    // 纯 priority 排序会让 general:10 先命中（declareEnd=index 1）；层主序下 single:500 胜出
    const chosen = await actOnce(io, ["useSkill", "declareEnd", "elementalTuning"])
    expect(chosen).toBe(2)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.matchedRule).toMatchObject({
      scope: "global", priority: 500, layer: "single", layerLabel: "hongniu",
    })
    expect(trace.summary.perRuleHits).toEqual({ "single:hongniu:global:500": 1 })
    expect(trace.routing).toBe("single:hongniu")
    expect(trace.portfolioId).toBe("pf0000000000")
  })

  it("insertBefore：Single 规则精确插在 General 目标之前，不抢占更早的 General 规则", async () => {
    const general = generalComboPlan({
      rules: [
        { priority: 1, then: { action_case: "useSkill" }, reason: "general 斩杀" },
        { priority: 20, then: { action_case: "declareEnd" }, reason: "general 收" },
      ],
    })
    const single = singleComboPlan({
      rules: [
        {
          priority: 1,
          insertBefore: "global:20",
          then: { action_case: "elementalTuning" },
          reason: "single 插在 general:global:20 前",
        },
      ],
    })
    // useSkill 存在时 general:global:1 优先命中，不被 single:1 抢占
    const io1 = comboIo(general, single)
    const chosen1 = await actOnce(io1, ["useSkill", "declareEnd", "elementalTuning"])
    expect(chosen1).toBe(0)
    expect(io1.getTraceFile().entries.find((e) => e.method === "action")?.matchedRule).toMatchObject({
      scope: "global", priority: 1, layer: "general",
    })

    // useSkill 不可用时，single:1 在 general:global:20 之前命中并记为 single 层
    const io2 = comboIo(general, single)
    const chosen2 = await actOnce(io2, ["declareEnd", "elementalTuning"])
    expect(chosen2).toBe(1)
    expect(io2.getTraceFile().entries.find((e) => e.method === "action")?.matchedRule).toMatchObject({
      scope: "global", priority: 1, layer: "single", layerLabel: "hongniu",
    })
  })

  it("thenMiss 键带层前缀；single 死规则之后 general 层命中", async () => {
    const single = singleComboPlan({
      rules: [{
        priority: 5,
        then: { action_case: "playCard", card_def_id: deck0.cards[0] },
        reason: "single 死规则：无打牌候选",
      }],
    })
    const io = comboIo(generalComboPlan(), single)
    const chosen = await actOnce(io, ["useSkill", "declareEnd", "elementalTuning"])
    expect(chosen).toBe(1)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.thenMiss).toEqual(["single:hongniu:global:5"])
    // thenMiss 二分：候选集里根本没有 playCard 这种动作 → availability（良性），
    // 计入 thenMissAvailability 子集；summary 并列计数（2026-09-11 实验修正）
    expect(entry.thenMissAvailability).toEqual(["single:hongniu:global:5"])
    expect(entry.matchedRule).toMatchObject({ scope: "global", priority: 10, layer: "general" })
    expect(entry.matchedRule).not.toHaveProperty("layerLabel")
    expect(trace.summary.perRuleThenMiss).toEqual({ "single:hongniu:global:5": 1 })
    expect(trace.summary.perRuleThenMissAvailability).toEqual({ "single:hongniu:global:5": 1 })
    expect(trace.summary.perRuleHits).toEqual({ "general:global:10": 1 })
  })

  it("thenMiss 三分：同种类候选存在但被 target 筛光 → constraint（不进两个良性子集）", async () => {
    // 候选含 useSkill（11031，targetIds 为空），而 then 要求 opponent.benched → 筛光
    const single = singleComboPlan({
      rules: [{
        priority: 5,
        then: { action_case: "useSkill", target: "opponent.benched" },
        reason: "constraint 死规则：同种类候选在，被 target 筛光",
      }],
    })
    const io = comboIo(generalComboPlan(), single)
    const chosen = await actOnce(io, ["useSkill", "declareEnd", "elementalTuning"])
    expect(chosen).toBe(1)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.thenMiss).toEqual(["single:hongniu:global:5"])
    // 全 constraint 时两个增量字段都省略（与旧产物同形态）
    expect(entry.thenMissAvailability).toBeUndefined()
    expect(entry.thenMissPreviewFiltered).toBeUndefined()
    expect(trace.summary.perRuleThenMiss).toEqual({ "single:hongniu:global:5": 1 })
    expect(trace.summary.perRuleThenMissAvailability).toEqual({})
    expect(trace.summary.perRuleThenMissPreviewFiltered).toEqual({})
  })

  it("thenMiss 三分：kills/damage_min 的 preview 落空 → preview-filtered（良性子集，不进 constraint）", async () => {
    // 候选含 useSkill（11031），damage_min 高于其 preview 伤害（preview 为空 → 0）：
    // 去掉 damage_min 后该候选命中 ⇒ 零命中的唯一原因是 preview 过滤（2026-09-13 第三类）
    const single = singleComboPlan({
      rules: [{
        priority: 5,
        then: { action_case: "useSkill", damage_min: 5 },
        reason: "preview 落空：那一刻打不到 5 点",
      }],
    })
    const io = comboIo(generalComboPlan(), single)
    const chosen = await actOnce(io, ["useSkill", "declareEnd", "elementalTuning"])
    expect(chosen).toBe(1)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.thenMiss).toEqual(["single:hongniu:global:5"])
    expect(entry.thenMissPreviewFiltered).toEqual(["single:hongniu:global:5"])
    expect(entry.thenMissAvailability).toBeUndefined()
    expect(trace.summary.perRuleThenMiss).toEqual({ "single:hongniu:global:5": 1 })
    expect(trace.summary.perRuleThenMissAvailability).toEqual({})
    expect(trace.summary.perRuleThenMissPreviewFiltered).toEqual({ "single:hongniu:global:5": 1 })
  })

  it("全层规则未命中后 fallback 取自最终 general（conservative），single 不再遮蔽它", async () => {
    const single = singleComboPlan({ rules: [], fallback: { policy: "declare_end" } })
    const general = generalComboPlan({ rules: [], fallback: { policy: "conservative" } })
    const io = comboIo(general, single)
    // 候选不含 declareEnd：declare_end 找不到目标 → 原地选 validActions[0]；
    // 与 conservative 的区别只能由 fallbackPolicy 字段证明归属
    const chosen = await actOnce(io, ["useSkill", "elementalTuning"])
    expect(chosen).toBe(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.fallbackUsed).toBe(true)
    expect(entry.fallbackPolicy).toBe("conservative")
  })

  it("D2：chooseActive 用 single 的 opening，matchedRule 带层标注", async () => {
    const single = singleComboPlan({
      opening: {
        chooseActive: [{ characterDefId: deck0.characters[1], reason: "single 首发二号位" }],
        mulligan: [],
        reroll: [],
      },
    })
    const general = generalComboPlan({
      opening: {
        chooseActive: [{ characterDefId: deck0.characters[0], reason: "general 首发一号位" }],
        mulligan: [],
        reroll: [],
      },
    })
    const io = comboIo(general, single)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    if (resp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    expect(resp.response.value.activeCharacterId).toBe(12)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "chooseActive")!
    expect(entry.matchedRule).toMatchObject({
      scope: "opening", priority: 0, layer: "single", layerLabel: "hongniu",
    })
    expect(trace.summary.perRuleHits).toEqual({ "single:hongniu:opening:0": 1 })
  })

  it("chooseActive：single 目标不在候选时下探 general；forced first_candidate 记录实际角色", async () => {
    const single = singleComboPlan({
      opening: {
        chooseActive: [{ characterDefId: 999999, reason: "single 目标不存在" }],
        mulligan: [],
        reroll: [],
      },
    })
    const general = generalComboPlan({
      opening: {
        chooseActive: [{ characterDefId: deck0.characters[0], reason: "general 首发" }],
        mulligan: [],
        reroll: [],
      },
    })
    const io = comboIo(general, single)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    if (resp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    expect(resp.response.value.activeCharacterId).toBe(11)
    const entry = io.getTraceFile().entries.find((e) => e.method === "chooseActive")!
    expect(entry.matchedRule).toMatchObject({ scope: "opening", layer: "general", reason: "general 首发" })
    expect(entry.chosen).toEqual({ actionCase: "switchActive", targetDefId: deck0.characters[0] })

    const forced = comboIo(generalComboPlan(), singleComboPlan())
    forced.notify({ state: fakeActionState() } as never)
    const fallbackResp = await forced.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    if (fallbackResp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    expect(fallbackResp.response.value.activeCharacterId).toBe(11)
    const fallback = forced.getTraceFile().entries.find((e) => e.method === "chooseActive")!
    expect(fallback.fallbackPolicy).toBe("first_candidate")
    expect(fallback.chosen).toEqual({ actionCase: "switchActive", targetDefId: deck0.characters[0] })
  })

  // B5（2026-11-09）：forced chooseActive 的 `chosen === null` 归因拆分 + 候选角色完整顺序。
  // 三件事必须能分开读：① 有 state ⇒ chosen 记实际角色并落 candidateDefIds（从未知变可审）；
  // ② 无 state ⇒ state-unavailable；③ id 域不一致 ⇒ candidate-not-in-state；
  // ④ 空候选 ⇒ no-candidates（占位 0 不是真实角色）。旧条目无这些键 ⇒ 读侧按未知。
  it("B5 chooseActive：有 state 时落 candidateDefIds（完整候选顺序），chosen 记实际角色", async () => {
    const io = comboIo(generalComboPlan(), singleComboPlan())
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    if (resp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    expect(resp.response.value.activeCharacterId).toBe(11)
    const entry = io.getTraceFile().entries.find((e) => e.method === "chooseActive")!
    expect(entry.fallbackPolicy).toBe("first_candidate")
    expect(entry.chosen).toEqual({ actionCase: "switchActive", targetDefId: deck0.characters[0] })
    expect(entry.candidateDefIds).toHaveLength(3)
    expect(entry.candidateDefIds?.[0]).toBe(deck0.characters[0])
    expect("chosenNullReason" in entry).toBe(false)
  })

  it("B5 chooseActive：无 state ⇒ chosen=null 且 chosenNullReason=state-unavailable", async () => {
    const io = comboIo(generalComboPlan(), singleComboPlan())
    const resp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    if (resp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    expect(resp.response.value.activeCharacterId).toBe(11)
    const entry = io.getTraceFile().entries.find((e) => e.method === "chooseActive")!
    expect(entry.chosen).toBe(null)
    expect(entry.chosenNullReason).toBe("state-unavailable")
    expect("candidateDefIds" in entry).toBe(false)
  })

  it("B5 chooseActive：候选 id 不在 state 角色里 ⇒ chosen=null 且 chosenNullReason=candidate-not-in-state", async () => {
    const io = comboIo(generalComboPlan(), singleComboPlan())
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [999] }))
    if (resp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    expect(resp.response.value.activeCharacterId).toBe(999)
    const entry = io.getTraceFile().entries.find((e) => e.method === "chooseActive")!
    expect(entry.chosen).toBe(null)
    expect(entry.chosenNullReason).toBe("candidate-not-in-state")
  })

  it("B5 chooseActive：空候选 ⇒ chosen=null 且 chosenNullReason=no-candidates（占位 0 不是角色）", async () => {
    const io = comboIo(generalComboPlan(), singleComboPlan())
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [] }))
    if (resp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    const entry = io.getTraceFile().entries.find((e) => e.method === "chooseActive")!
    expect(entry.chosen).toBe(null)
    expect(entry.chosenNullReason).toBe("no-candidates")
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.fallbackPolicy).toBeUndefined()
  })

  it("mulligan：single 规则未命中时下探 general，removedDefIds 与实际命中层一致", async () => {
    const single = singleComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [{ toss: { cardDefId: 999999 }, reason: "single 未命中" }],
        reroll: [],
      },
    })
    const general = generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [{ toss: { cardDefId: 311502 }, reason: "general 换武器" }],
        reroll: [],
      },
    })
    const io = comboIo(general, single)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("switchHands", {
      handCardDefinitionIds: [311502, 322014], handCardEntityIds: [201, 202],
    }))
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(resp.response.value.removedHandIds).toEqual([201])
    const entry = io.getTraceFile().entries.find((e) => e.method === "switchHands")!
    expect(entry.matchedRule).toMatchObject({ scope: "opening", layer: "general", reason: "mulligan rules applied" })
    expect(entry.chosen).toEqual({ actionCase: "switchHands", removedDefIds: [311502] })
  })

  it("reroll：single when 未命中时下探 general；全部未命中默认全留", async () => {
    const single = singleComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [],
        reroll: [{
          when: [{ field: "round", op: ">=", value: 99 }],
          keepElements: ["pyro"], reason: "single 恒假",
        }],
      },
    })
    const general = generalComboPlan({
      opening: {
        chooseActive: [], mulligan: [], reroll: [{ keepElements: ["omni"], reason: "general 只留万能" }],
      },
    })
    const io = comboIo(general, single)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("rerollDice", {}))
    if (resp.response?.$case !== "rerollDice") throw new Error("unexpected response")
    expect(resp.response.value.diceToReroll).toEqual([3, 3, 3, 3, 3, 3])
    const entry = io.getTraceFile().entries.find((e) => e.method === "rerollDice")!
    expect(entry.matchedRule).toMatchObject({ scope: "opening", layer: "general", reason: "general 只留万能" })

    const keepAll = comboIo(generalComboPlan(), singleComboPlan())
    keepAll.notify({ state: fakeActionState() } as never)
    const keepResp = await keepAll.rpc(createRpcRequest("rerollDice", {}))
    if (keepResp.response?.$case !== "rerollDice") throw new Error("unexpected response")
    expect(keepResp.response.value.diceToReroll).toEqual([])
    const fallback = keepAll.getTraceFile().entries.find((e) => e.method === "rerollDice")!
    expect(fallback.fallbackUsed).toBe(true)
    expect(fallback.fallbackPolicy).toBe("keep_all")
  })

it("省略 opening 的 Single 层：三节按空规则继续求值 General，不抛异常兜底", async () => {
    const single = singleComboPlan()
    delete (single as { opening?: unknown }).opening
    const general = generalComboPlan({
      opening: {
        chooseActive: [{ characterDefId: deck0.characters[1], reason: "general 首发二号位" }],
        mulligan: [{ toss: { cardDefId: 311502 }, reason: "general 换武器" }],
        reroll: [{ keepElements: ["omni"], reason: "general 只留万能" }],
      },
    })
    const io = comboIo(general, single)
    io.notify({ state: fakeActionState() } as never)
    const active = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    if (active.response?.$case !== "chooseActive") throw new Error("unexpected response")
    expect(active.response.value.activeCharacterId).toBe(12)
    const activeEntry = io.getTraceFile().entries.find((e) => e.method === "chooseActive")!
    expect(activeEntry.matchedRule).toMatchObject({ scope: "opening", layer: "general", reason: "general 首发二号位" })
    expect(activeEntry.fallbackUsed).toBe(false)

    const reroll = await io.rpc(createRpcRequest("rerollDice", {}))
    if (reroll.response?.$case !== "rerollDice") throw new Error("unexpected response")
    // 只留万能 ⇒ 六枚火骰进待换（若按异常兜底会得到 keep_all 的空表）
    expect(reroll.response.value.diceToReroll).toEqual([3, 3, 3, 3, 3, 3])
    const rerollEntry = io.getTraceFile().entries.find((e) => e.method === "rerollDice")!
    expect(rerollEntry.matchedRule).toMatchObject({ scope: "opening", layer: "general", reason: "general 只留万能" })
    expect(rerollEntry.fallbackUsed).toBe(false)
    // 全程无异常兜底条目
    expect(io.getTraceFile().entries.every((e) => e.fallbackPolicy !== "exception_default")).toBe(true)
  })

  it("selectCard：single choose 未命中候选时下探 general 并记录 general 层", async () => {
    const single = singleComboPlan({
      selectCard: [{ choose: { cardDefId: 999999 }, reason: "single 未命中" }],
    })
    const general = generalComboPlan({
      selectCard: [{ choose: { cardDefId: 322014 }, reason: "general 拿支援" }],
    })
    const io = comboIo(general, single)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("selectCard", { candidateDefinitionIds: [311502, 322014] }))
    if (resp.response?.$case !== "selectCard") throw new Error("unexpected response")
    expect(resp.response.value.selectedDefinitionId).toBe(322014)
    const entry = io.getTraceFile().entries.find((e) => e.method === "selectCard")!
    expect(entry.matchedRule).toMatchObject({ scope: "opening", layer: "general", reason: "general 拿支援" })
  })

  it("每层独立判定命中 phase；phase 规则键带层前缀与 phaseId", async () => {
    const single = singleComboPlan({
      phases: [{
        phaseId: "burst",
        when: [],
        rules: [{ priority: 3, then: { action_case: "useSkill" }, reason: "single burst 战技" }],
      }],
      rules: [{ priority: 5, then: { action_case: "elementalTuning" }, reason: "single 调和" }],
    })
    const general = generalComboPlan({
      phases: [{
        phaseId: "late",
        when: [{ field: "round", op: ">=", value: 99 }], // 恒假：general 层无命中阶段
        rules: [{
          priority: 1,
          then: { action_case: "playCard", card_def_id: deck0.cards[0] },
          reason: "general late 打牌",
        }],
      }],
    })
    const io = comboIo(general, single)
    const chosen = await actOnce(io, ["useSkill", "declareEnd", "elementalTuning"])
    expect(chosen).toBe(0)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.phaseId).toBe("burst")
    expect(entry.matchedRule).toMatchObject({
      scope: "phase", priority: 3, layer: "single", layerLabel: "hongniu",
    })
    expect(trace.summary.perRuleHits).toEqual({ "single:hongniu:phase:burst:3": 1 })
    // general 的 late 阶段未激活：其阶段规则连 thenMiss 都不应出现（层独立判定的证据）
    expect(entry.thenMiss ?? []).not.toContain("general:phase:late:1")
    expect(trace.summary.perRuleThenMiss).toEqual({})
  })

  it("未命中 fallback 条目的 phaseId = single 层的命中阶段", async () => {
    const single = singleComboPlan({
      phases: [{
        phaseId: "burst",
        when: [],
        rules: [{
          priority: 20,
          when: [{ field: "round", op: ">=", value: 99 }],
          then: { action_case: "useSkill" },
          reason: "永不命中",
        }],
      }],
      rules: [],
      fallback: { policy: "declare_end" },
    })
    const general = generalComboPlan({ rules: [] })
    const io = comboIo(general, single)
    const chosen = await actOnce(io, ["useSkill", "elementalTuning"])
    expect(chosen).toBe(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.matchedRule).toBe(null)
    expect(entry.fallbackUsed).toBe(true)
    expect(entry.fallbackPolicy).toBe("conservative")
    expect(entry.phaseId).toBe("burst")
  })

  it("旧单树模式：matchedRule 无层字段、键保持旧格式、trace 无 routing/portfolioId", async () => {
    const io = comboIo(generalComboPlan(), null)
    const chosen = await actOnce(io, ["useSkill", "declareEnd", "elementalTuning"])
    expect(chosen).toBe(1)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.matchedRule).toMatchObject({ scope: "global", priority: 10 })
    expect(entry.matchedRule).not.toHaveProperty("layer")
    expect(entry.matchedRule).not.toHaveProperty("layerLabel")
    expect(trace.summary.perRuleHits).toEqual({ "global:10": 1 })
    expect(trace.routing).toBeUndefined()
    expect(trace.portfolioId).toBeUndefined()
  })

  // 任务 0 口径：portfolio 模式下 general-only 路由同样全程层化（layer="general"），
  // 保证同一条 general 规则在有/无 single 的组里键一致（D6 跨组归并）。
  const layeredGeneralIo = (general: GamePlanV1) =>
    new PlanPlayerIO({
      side: 0,
      plan: general,
      layered: true,
      gameData: data,
      trace: {
        planId: general.planId,
        parentPlanId: null,
        side: 0,
        opponentPolicy: "baseline",
        routing: "general-only",
        portfolioId: "pf0000000000",
      },
    })

  it("任务 0：layered general-only（无 single）——命中/thenMiss 键带 general: 前缀", async () => {
    const general = generalComboPlan({
      rules: [
        { priority: 5, then: { action_case: "playCard", card_def_id: deck0.cards[0] }, reason: "死规则：无打牌候选" },
        { priority: 10, then: { action_case: "declareEnd" }, reason: "general 收" },
      ],
    })
    const io = layeredGeneralIo(general)
    const chosen = await actOnce(io, ["useSkill", "declareEnd", "elementalTuning"])
    expect(chosen).toBe(1)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.thenMiss).toEqual(["general:global:5"])
    expect(entry.matchedRule).toMatchObject({ scope: "global", priority: 10, layer: "general" })
    expect(entry.matchedRule).not.toHaveProperty("layerLabel")
    expect(trace.summary.perRuleThenMiss).toEqual({ "general:global:5": 1 })
    expect(trace.summary.perRuleHits).toEqual({ "general:global:10": 1 })
    expect(trace.routing).toBe("general-only")
    expect(trace.portfolioId).toBe("pf0000000000")
  })

  it("任务 0：layered general-only 的 opening 条目带 general 层标注", async () => {
    const general = generalComboPlan({
      opening: {
        chooseActive: [{ characterDefId: deck0.characters[1], reason: "general 首发二号位" }],
        mulligan: [],
        reroll: [],
      },
    })
    const io = layeredGeneralIo(general)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    if (resp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    expect(resp.response.value.activeCharacterId).toBe(12)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "chooseActive")!
    expect(entry.matchedRule).toMatchObject({ scope: "opening", priority: 0, layer: "general" })
    expect(trace.summary.perRuleHits).toEqual({ "general:opening:0": 1 })
  })
})

// ── P1-4（2026-09-20）switchHands 的 chosen.removedDefIds 落键 ──────────────
// 换出的**牌面 defId**（此前只有 entityId 进 notes，对读者无意义）；RPC 回包仍是
// removedHandIds（entityId）——两者按手牌平行数组一一对应。
describe("switchHands chosen.removedDefIds（P1-4 增量键）", () => {
  const CARD_A = 311502
  const CARD_B = 322014

  const switchRpc = (io: PlanPlayerIO, defIds: number[], entityIds: number[]) =>
    io.rpc(createRpcRequest("switchHands", { handCardDefinitionIds: defIds, handCardEntityIds: entityIds }))

  it("toss 命中：chosen.removedDefIds 落牌面 defId（RPC 回包仍为 entityId），matchedRule=opening:0", async () => {
    const io = comboIo(generalComboPlan({
      opening: { chooseActive: [], mulligan: [{ toss: { cardDefId: CARD_A }, reason: "换掉 A" }], reroll: [] },
    }), null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await switchRpc(io, [CARD_A, CARD_B], [201, 202])
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(resp.response.value.removedHandIds).toEqual([201])
    const entry = io.getTraceFile().entries.find((e) => e.method === "switchHands")!
    expect(entry.chosen).toEqual({ actionCase: "switchHands", removedDefIds: [CARD_A] })
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.matchedRule).toMatchObject({ scope: "opening", priority: 0 })
    // notes 保持不变（旧字段照旧落 entityId）
    expect(entry.notes).toEqual(["removed: 201"])
  })

  it("keep 压过 toss：空数组是有效读数（规则参与但一张没换）", async () => {
    const io = comboIo(generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [
          { toss: { cardDefId: CARD_A }, reason: "换掉 A" },
          { keep: { cardDefId: CARD_A }, reason: "但又留 A（keep 优先）" },
        ],
        reroll: [],
      },
    }), null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await switchRpc(io, [CARD_A, CARD_B], [201, 202])
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(resp.response.value.removedHandIds).toEqual([])
    const entry = io.getTraceFile().entries.find((e) => e.method === "switchHands")!
    expect(entry.chosen).toEqual({ actionCase: "switchHands", removedDefIds: [] })
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.notes).toEqual([])
  })

  it("旧形态（无 mulligan 规则 / 平行数组长度不一致）：chosen 仍为 null（旧形状逐字节兼容）", async () => {
    const noRules = comboIo(generalComboPlan({ opening: { chooseActive: [], mulligan: [], reroll: [] } }), null)
    noRules.notify({ state: fakeActionState() } as never)
    await switchRpc(noRules, [CARD_A, CARD_B], [201, 202])
    const e1 = noRules.getTraceFile().entries.find((e) => e.method === "switchHands")!
    expect(e1.chosen).toBe(null)
    expect(e1.fallbackUsed).toBe(true)
    expect(e1.fallbackPolicy).toBe("keep_all")

    const mismatch = comboIo(generalComboPlan({
      opening: { chooseActive: [], mulligan: [{ toss: { cardDefId: CARD_A }, reason: "换掉 A" }], reroll: [] },
    }), null)
    mismatch.notify({ state: fakeActionState() } as never)
    await switchRpc(mismatch, [CARD_A, CARD_B], [201])
    const e2 = mismatch.getTraceFile().entries.find((e) => e.method === "switchHands")!
    expect(e2.chosen).toBe(null)
    expect(e2.fallbackPolicy).toBe("keep_all")
  })

  it("selectCard：chosen.cardDefId = 首候选（引擎代选），candidateCount 落条目（P1-4 渲染用）", async () => {
    const io = comboIo(generalComboPlan(), null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("selectCard", { candidateDefinitionIds: [CARD_B, CARD_A] }))
    if (resp.response?.$case !== "selectCard") throw new Error("unexpected response")
    expect(resp.response.value.selectedDefinitionId).toBe(CARD_B)
    const entry = io.getTraceFile().entries.find((e) => e.method === "selectCard")!
    expect(entry.chosen).toEqual({ actionCase: "selectCard", cardDefId: CARD_B })
    expect(entry.candidateCount).toBe(2)
    expect(entry.fallbackPolicy).toBe("first_candidate")
  })
})

// ── P2-8（2026-09-20）mulligan when + 中层 switchHands 隔离 ──────────────────
// 口径：
// - `opening.mulligan[].when` 省略/空 = 恒真（旧形状逐字节兼容）；声明了 when 的规则
//   必须先对当下 state 求值，全真才参与 keep/toss。
// - 起手判据（单一来源 = plan-player-io.ts isOpeningSwitchHands）= 送达 state 的
//   `phase === PbPhaseType.INIT_HANDS`（真实引擎在 core `initHands` 的 notifyAndPause
//   之后紧接 switchHands ⇒ 该拍 phase = INIT_HANDS / roundNumber = 0）；`phase` 缺位
//   （旧合成 notify）fail-open 按起手处理。中层（331804 `.switchCards()`）发生在
//   ACTION 阶段 ⇒ 不套起手规则、走 keep_all 并落英文 note 标记。
describe("P2-8 mulligan when 求值 + 中层 switchHands 隔离", () => {
  const CARD_A = 311502
  const CARD_B = 322014
  const OPENING_STATE = () => ({ ...fakeActionState(), roundNumber: 0, phase: PbPhaseType.INIT_HANDS })
  const MID_GAME_STATE = () => ({ ...fakeActionState(), roundNumber: 3, phase: PbPhaseType.ACTION })

  const switchRpc = (io: PlanPlayerIO, defIds: number[], entityIds: number[]) =>
    io.rpc(createRpcRequest("switchHands", { handCardDefinitionIds: defIds, handCardEntityIds: entityIds }))

  const mulliganEntry = (io: PlanPlayerIO) =>
    io.getTraceFile().entries.find((e) => e.method === "switchHands")!

  it("when 全真（round == 0）：规则参与 keep/toss，命中档形状与旧版一致", async () => {
    const io = comboIo(generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [{
          when: [{ field: "round", op: "==", value: 0 }],
          toss: { cardDefId: CARD_A },
          reason: "起手换掉武器",
        }],
        reroll: [],
      },
    }), null)
    io.notify({ state: OPENING_STATE() } as never)
    const resp = await switchRpc(io, [CARD_A, CARD_B], [201, 202])
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(resp.response.value.removedHandIds).toEqual([201])
    const entry = mulliganEntry(io)
    expect(entry.matchedRule).toEqual({ scope: "opening", priority: 0, reason: "mulligan rules applied" })
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.chosen).toEqual({ actionCase: "switchHands", removedDefIds: [CARD_A] })
    expect(entry.notes).toEqual(["removed: 201"])
  })

  it("when 为假（round == 9）：规则整条不参与 ⇒ keep_all 档（rules 在场但零 engage）", async () => {
    const io = comboIo(generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [{
          when: [{ field: "round", op: "==", value: 9 }],
          toss: { cardDefId: CARD_A },
          reason: "只在中局换武器",
        }],
        reroll: [],
      },
    }), null)
    io.notify({ state: OPENING_STATE() } as never)
    const resp = await switchRpc(io, [CARD_A, CARD_B], [201, 202])
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(resp.response.value.removedHandIds).toEqual([])
    const entry = mulliganEntry(io)
    expect(entry.matchedRule).toBe(null)
    expect(entry.fallbackUsed).toBe(true)
    expect(entry.fallbackPolicy).toBe("keep_all")
    // rules 在场（非"无规则"档）⇒ chosen 是空数组读数而非 null
    expect(entry.chosen).toEqual({ actionCase: "switchHands", removedDefIds: [] })
    expect(entry.notes).toEqual([])
  })

  it("when 与 keep/toss 组合：任一 when 为假的规则对 kept/tossed 零贡献", async () => {
    const io = comboIo(generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [
          { when: [{ field: "round", op: ">=", value: 1 }], toss: { cardDefId: CARD_A }, reason: "中局才换 A" },
          { keep: { cardDefId: CARD_A }, reason: "起手留 A" },
        ],
        reroll: [],
      },
    }), null)
    io.notify({ state: OPENING_STATE() } as never)
    const resp = await switchRpc(io, [CARD_A, CARD_B], [201, 202])
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    // 第一条 when 假不参与；第二条 keep 参与 ⇒ kept = {201}，removed = []
    expect(resp.response.value.removedHandIds).toEqual([])
    const entry = mulliganEntry(io)
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.chosen).toEqual({ actionCase: "switchHands", removedDefIds: [] })
  })

  it("中层 switchHands（phase=ACTION）：不套起手规则、走 keep_all、notes 落隔离标记", async () => {
    const io = comboIo(generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [
          { toss: { cardDefId: CARD_A }, reason: "起手换掉武器" },
          { keep: { cardTag: "food" }, reason: "起手留食物" },
        ],
        reroll: [],
      },
    }), null)
    io.notify({ state: MID_GAME_STATE() } as never)
    const resp = await switchRpc(io, [CARD_A, CARD_B], [201, 202])
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    // 起手规则若被套用会换掉 CARD_A ⇒ 空换出即隔离生效的机械证据
    expect(resp.response.value.removedHandIds).toEqual([])
    const entry = mulliganEntry(io)
    expect(entry.matchedRule).toBe(null)
    expect(entry.fallbackUsed).toBe(true)
    expect(entry.fallbackPolicy).toBe("keep_all")
    expect(entry.chosen).toBe(null)
    expect(entry.notes).toEqual([MID_GAME_SWITCH_HANDS_NOTE])
  })

  it("无 mulligan 规则的计划：中层 switchHands 同样落隔离标记（统一诊断，不读作规则缺口）", async () => {
    const io = comboIo(generalComboPlan({ opening: { chooseActive: [], mulligan: [], reroll: [] } }), null)
    io.notify({ state: MID_GAME_STATE() } as never)
    const resp = await switchRpc(io, [CARD_A, CARD_B], [201, 202])
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(resp.response.value.removedHandIds).toEqual([])
    const entry = mulliganEntry(io)
    expect(entry.notes).toEqual([MID_GAME_SWITCH_HANDS_NOTE])
    expect(entry.fallbackPolicy).toBe("keep_all")
    expect(entry.chosen).toBe(null)
  })

  it("phase 缺位（旧合成 notify）fail-open = 按起手处理（旧行为逐字节兼容）", async () => {
    const io = comboIo(generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [{ toss: { cardDefId: CARD_A }, reason: "起手换掉武器" }],
        reroll: [],
      },
    }), null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await switchRpc(io, [CARD_A, CARD_B], [201, 202])
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(resp.response.value.removedHandIds).toEqual([201])
    expect(mulliganEntry(io).notes).not.toContain(MID_GAME_SWITCH_HANDS_NOTE)
  })

  it("when 可读当下手牌字段（hand.count / hand.hasCard）：起手换牌门控可用", async () => {
    const stateWithHand = () => {
      const s = fakeActionState() as never as { player: Array<Record<string, unknown>> }
      s.player[0] = {
        ...s.player[0],
        handCard: [
          { id: 201, definitionId: CARD_A },
          { id: 202, definitionId: CARD_B },
        ],
      }
      return { ...(s as Record<string, unknown>), roundNumber: 0, phase: PbPhaseType.INIT_HANDS }
    }
    const hit = comboIo(generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [{
          when: [{ field: "hand.hasCard.311502", op: "==", value: true }],
          toss: { cardDefId: CARD_A },
          reason: "手里有武器才换",
        }],
        reroll: [],
      },
    }), null)
    hit.notify({ state: stateWithHand() } as never)
    const a = await switchRpc(hit, [CARD_A, CARD_B], [201, 202])
    if (a.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(a.response.value.removedHandIds).toEqual([201])
    expect(mulliganEntry(hit).fallbackUsed).toBe(false)

    const miss = comboIo(generalComboPlan({
      opening: {
        chooseActive: [],
        mulligan: [{
          when: [{ field: "hand.hasCard.999999", op: "==", value: true }],
          toss: { cardDefId: CARD_A },
          reason: "手里有幻之卡才换",
        }],
        reroll: [],
      },
    }), null)
    miss.notify({ state: stateWithHand() } as never)
    const b = await switchRpc(miss, [CARD_A, CARD_B], [201, 202])
    if (b.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(b.response.value.removedHandIds).toEqual([])
    expect(mulliganEntry(miss).fallbackUsed).toBe(true)
  })

  it("真实引擎：起手 switchHands 判为起手（when 假规则不 engage、非中层形状）", async () => {
    // 真实引擎的回归护栏：若起手判据（phase === INIT_HANDS）在真实 notify 拍上不成立，
    // 首条 switchHands 条目会落中层形状（chosen=null + 隔离 note）⇒ 本用例失败。
    const plan = makePlan({
      opening: {
        chooseActive: [{ characterDefId: deck0.characters[0], reason: "首发一号位" }],
        // when 恒假：规则在场但不 engage ⇒ 起手档的确定性读数 = chosen.removedDefIds []
        mulligan: [{
          when: [{ field: "round", op: ">=", value: 2 }],
          toss: { cardTag: "weapon" },
          reason: "中局才换武器",
        }],
        reroll: [{ keepElements: ["pyro", "omni"], reason: "保留火骰与万能" }],
      },
    })
    const runner = new SandboxRunner()
    const planIo = new PlanPlayerIO({
      side: 0,
      plan,
      gameData: data,
      trace: { planId: plan.planId, parentPlanId: plan.parentPlanId, side: 0, opponentPolicy: "baseline" },
    })
    const baselineIo = new PolicyPlayerIO({
      side: 1,
      policy: new BaselinePolicy(),
      searchOptions: { enabled: false },
    })
    await runner.runOne([deck0, deck1], data, [planIo, baselineIo], { captureReplay: true, seed: 4205 })
    const entry = planIo.getTraceFile().entries.find((e) => e.method === "switchHands")!
    expect(entry).toBeDefined()
    // 起手档（rules 在场、全部 when 假）⇒ chosen = 空数组 + keep_all；中层档会是 chosen=null + note
    expect(entry.notes).not.toContain(MID_GAME_SWITCH_HANDS_NOTE)
    expect(entry.chosen).toEqual({ actionCase: "switchHands", removedDefIds: [] })
    expect(entry.fallbackPolicy).toBe("keep_all")
    // 起手换牌发生在 core initHands（stepRound 之前）⇒ roundNumber 0
    // （field-reference.md 的 "initial switch sees round == 0" 口径由本断言钉住）
    expect(entry.round).toBe(0)
  }, 60000)
})

// ── P2-9（2026-09-20）selectCard 规则求值 ───────────────────────────────────
// choose 语义（单一来源 = plan-player-io.ts matchSelectCardCandidate）：cardDefId 精确
// 优先于 cardTag；两者都不中 = 该规则不命中。命中 = fallbackUsed:false + matchedRule
// （scope "opening" / priority 0 = 计划内无 priority、按数组序的段落作用域）⇒ 该决策点
// 计入 ruleMatched（perRuleHits["opening:0"]）与 coverage 分母；未命中维持
// first_candidate（isEngineDelegatedPick 判据不变 ⇒ 仍剔出 coverage/fallback）。
describe("P2-9 selectCard 规则求值", () => {
  const CARD_A = 311502 // tags: weapon / sword
  const CARD_B = 322014 // tags: ally
  const CARD_C = 333003 // tags: food

  const selectRpc = (io: PlanPlayerIO, ids: number[]) =>
    io.rpc(createRpcRequest("selectCard", { candidateDefinitionIds: ids }))

  const cardEntry = async (plan: GamePlanV1, ids: number[], state: unknown = fakeActionState()) => {
    const io = comboIo(plan, null)
    io.notify({ state } as never)
    const resp = await selectRpc(io, ids)
    if (resp.response?.$case !== "selectCard") throw new Error("unexpected response")
    return { io, selected: resp.response.value.selectedDefinitionId, entry: io.getTraceFile().entries.find((e) => e.method === "selectCard")! }
  }

  it("cardDefId 精确命中 ⇒ 选中该候选、fallbackUsed:false、matchedRule 落 opening:0", async () => {
    const plan = generalComboPlan({
      selectCard: [{ choose: { cardDefId: CARD_B }, reason: "拿 ally 支援" }],
    })
    const { selected, entry } = await cardEntry(plan, [CARD_A, CARD_B])
    expect(selected).toBe(CARD_B)
    expect(entry.matchedRule).toEqual({ scope: "opening", priority: 0, reason: "拿 ally 支援" })
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.fallbackPolicy).toBeUndefined()
    expect(entry.chosen).toEqual({ actionCase: "selectCard", cardDefId: CARD_B })
    expect(entry.candidateCount).toBe(2)
  })

  it("cardTag 命中：取首个 tags 含该 tag 的候选（大小写不敏感）", async () => {
    const plan = generalComboPlan({
      selectCard: [{ choose: { cardTag: "FOOD" }, reason: "拿食物" }],
    })
    const { selected, entry } = await cardEntry(plan, [CARD_A, CARD_C, CARD_B])
    expect(selected).toBe(CARD_C)
    expect(entry.fallbackUsed).toBe(false)
    expect(entry.chosen).toEqual({ actionCase: "selectCard", cardDefId: CARD_C })
  })

  it("cardDefId 与 cardTag 并写：defId 在候选里即精确优先", async () => {
    const plan = generalComboPlan({
      selectCard: [{ choose: { cardDefId: CARD_B, cardTag: "weapon" }, reason: "defId 优先" }],
    })
    const { selected } = await cardEntry(plan, [CARD_A, CARD_B])
    expect(selected).toBe(CARD_B)
  })

  it("cardDefId 不在候选而 cardTag 可命中 ⇒ 退回 tag 匹配", async () => {
    const plan = generalComboPlan({
      selectCard: [{ choose: { cardDefId: 999999, cardTag: "weapon" }, reason: "defId 不在则按 tag" }],
    })
    const { selected, entry } = await cardEntry(plan, [CARD_B, CARD_A])
    expect(selected).toBe(CARD_A)
    expect(entry.fallbackUsed).toBe(false)
  })

  it("多规则顺序：首条 when 为假跳过，第二条命中", async () => {
    const plan = generalComboPlan({
      selectCard: [
        { when: [{ field: "round", op: ">=", value: 5 }], choose: { cardDefId: CARD_C }, reason: "残局拿食物" },
        { when: [{ field: "round", op: "<=", value: 4 }], choose: { cardTag: "ally" }, reason: "前期拿支援" },
        { choose: { cardDefId: CARD_A }, reason: "兜底拿武器" },
      ],
    })
    const { selected, entry } = await cardEntry(plan, [CARD_B, CARD_A, CARD_C])
    expect(selected).toBe(CARD_B)
    expect(entry.matchedRule).toMatchObject({ scope: "opening", priority: 0, reason: "前期拿支援" })
  })

  it("全部规则 choose 都不中候选 ⇒ 维持 first_candidate（引擎代选判据不变）", async () => {
    const plan = generalComboPlan({
      selectCard: [
        { choose: { cardDefId: 999999 }, reason: "不在候选" },
        { choose: { cardTag: "talent" }, reason: "候选里没有 talent" },
      ],
    })
    const { io, selected, entry } = await cardEntry(plan, [CARD_A, CARD_B])
    expect(selected).toBe(CARD_A)
    expect(entry.matchedRule).toBe(null)
    expect(entry.fallbackUsed).toBe(true)
    expect(entry.fallbackPolicy).toBe("first_candidate")
    expect(isEngineDelegatedPick(entry)).toBe(true)
    // summary 口径：代选点仍单列计数（不进 fallback 分子 / 不进 coverage 分母）
    const s = io.getTraceFile().summary
    expect(s.decisionCounts.selectCard).toBe(1)
    expect(s.decisionCounts.fallback).toBe(0)
    expect(s.decisionCounts.ruleMatched).toBe(0)
    expect(s.coverage).toBe(0)
  })

  it("summary 口径：命中点计入 ruleMatched（键 opening:0）与 coverage 分母", async () => {
    const plan = generalComboPlan({
      selectCard: [{ choose: { cardDefId: CARD_B }, reason: "拿 ally 支援" }],
    })
    const { io } = await cardEntry(plan, [CARD_A, CARD_B])
    const s = io.getTraceFile().summary
    expect(s.perRuleHits).toEqual({ "opening:0": 1 })
    expect(s.decisionCounts.ruleMatched).toBe(1)
    expect(s.decisionCounts.total).toBe(1)
    expect(s.decisionCounts.selectCard).toBeUndefined()
    expect(s.coverage).toBe(1)
  })

  it("键形状：无规则 / 空候选列表 ⇒ 旧形态条目（chosen=null / first_candidate）", async () => {
    const noRules = generalComboPlan()
    const a = await cardEntry(noRules, [CARD_A, CARD_B])
    expect(a.selected).toBe(CARD_A)
    expect(a.entry.matchedRule).toBe(null)
    expect(a.entry.fallbackPolicy).toBe("first_candidate")
    expect(a.entry.chosen).toEqual({ actionCase: "selectCard", cardDefId: CARD_A })

    const withRules = generalComboPlan({
      selectCard: [{ choose: { cardDefId: CARD_B }, reason: "拿 ally 支援" }],
    })
    const b = await cardEntry(withRules, [])
    expect(b.selected).toBe(0)
    expect(b.entry.matchedRule).toBe(null)
    expect(b.entry.fallbackPolicy).toBe("first_candidate")
    expect(b.entry.chosen).toBe(null)
  })

  it("when 可读当下 state 的板面字段（dice.total）：真/假两路各自生效", async () => {
    // fakeActionState 的骰池 8 颗 ⇒ dice.total == 8
    const engaged = comboIo(generalComboPlan({
      selectCard: [{ when: [{ field: "dice.total", op: ">=", value: 8 }], choose: { cardDefId: CARD_B }, reason: "板面字段真" }],
    }), null)
    engaged.notify({ state: fakeActionState() } as never)
    const a = await selectRpc(engaged, [CARD_A, CARD_B])
    if (a.response?.$case !== "selectCard") throw new Error("unexpected response")
    expect(a.response.value.selectedDefinitionId).toBe(CARD_B)

    const skipped = comboIo(generalComboPlan({
      selectCard: [{ when: [{ field: "dice.total", op: ">=", value: 99 }], choose: { cardDefId: CARD_B }, reason: "板面字段假" }],
    }), null)
    skipped.notify({ state: fakeActionState() } as never)
    const b = await selectRpc(skipped, [CARD_A, CARD_B])
    if (b.response?.$case !== "selectCard") throw new Error("unexpected response")
    expect(b.response.value.selectedDefinitionId).toBe(CARD_A)
    expect(skipped.getTraceFile().entries.find((e) => e.method === "selectCard")!.fallbackPolicy).toBe("first_candidate")
  })

  it("组合模式：selectCard 规则取自 Single 层（D2）且命中条目带层标注", async () => {
    const single = singleComboPlan({
      selectCard: [{ choose: { cardTag: "ally" }, reason: "single 层拿支援" }],
    })
    const io = comboIo(generalComboPlan(), single)
    io.notify({ state: fakeActionState() } as never)
    const resp = await selectRpc(io, [CARD_A, CARD_B])
    if (resp.response?.$case !== "selectCard") throw new Error("unexpected response")
    expect(resp.response.value.selectedDefinitionId).toBe(CARD_B)
    const entry = io.getTraceFile().entries.find((e) => e.method === "selectCard")!
    expect(entry.matchedRule).toEqual({
      scope: "opening", priority: 0, reason: "single 层拿支援", layer: "single", layerLabel: "hongniu",
    })
    expect(io.getTraceFile().summary.perRuleHits).toEqual({ "single:hongniu:opening:0": 1 })
  })
})

describe("runPlanBatch portfolio 路由", () => {
  const routedPortfolio = (): ResolvedPortfolio => {
    const general = generalComboPlan()
    const single = singleComboPlan({
      rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "single 速收（每动必中）" }],
    })
    return {
      manifest: {
        version: "PlanPortfolioV1",
        generalPlan: "general.json",
        singles: [{ opponentDeckCode: DECK1, label: "hongniu", planRef: "single.json" }],
      },
      general,
      generalId: general.planId,
      singles: [{
        label: "hongniu",
        opponentDeckCode: DECK1,
        planRef: "single.json",
        plan: single,
        planId: single.planId,
      }],
      portfolioId: computePortfolioId({
        generalId: general.planId,
        singles: [{ label: "hongniu", opponentDeckCode: DECK1, planId: single.planId }],
      }),
    }
  }

  it("路由命中 single：组合链键带层前缀，trace 与 portfolio.side0.json 记录 routing/portfolioId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-batch-portfolio-"))
    try {
      const portfolio = routedPortfolio()
      const summary = await runPlanBatch({
        plan: portfolio.general,
        portfolio,
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 9701,
        outDir: dir,
      }, data)
      // single 层的 declareEnd 规则每动必中，general 层永远轮不到
      const hitKeys = Object.keys(summary.perRuleHits)
      expect(hitKeys.some((k) => k.startsWith("single:hongniu:"))).toBe(true)
      expect(hitKeys.some((k) => k.startsWith("general:"))).toBe(false)
      const trace = JSON.parse(await readFile(join(dir, "game-0001", "plan_trace.json"), "utf-8"))
      expect(trace.routing).toBe("single:hongniu")
      expect(trace.portfolioId).toBe(portfolio.portfolioId)
      const archived = JSON.parse(await readFile(join(dir, "portfolio.side0.json"), "utf-8"))
      expect(archived.portfolioId).toBe(portfolio.portfolioId)
      expect(archived.routing).toBe("single:hongniu")
      expect(archived.resolved.generalId).toBe(portfolio.generalId)
      expect(archived.resolved.singles.hongniu).toEqual({
        opponentDeckCode: DECK1,
        planId: portfolio.singles[0].planId,
      })
      // plan.side0.json 继续写 general 计划（旧工具链可读）
      const side0 = JSON.parse(await readFile(join(dir, "plan.side0.json"), "utf-8"))
      expect(side0.planId).toBe(portfolio.generalId)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60000)

  it("路由未命中：routing=general-only，键带 general: 前缀（任务 0 层化口径，D6 跨组归并）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-batch-portfolio-"))
    try {
      const portfolio = routedPortfolio()
      const summary = await runPlanBatch({
        plan: portfolio.general,
        portfolio,
        opponent: { type: "baseline" },
        opponentDeckCode: DECK0, // 不在 singles 里 → General-only
        games: 1,
        seedBase: 9702,
        outDir: dir,
      }, data)
      const hitKeys = Object.keys(summary.perRuleHits)
      // 无 single 前缀（本 run 未路由到 single）；general 规则带 general: 前缀
      // （portfolio 模式恒层化——同一条 general 规则在各对手组键一致）
      expect(hitKeys.some((k) => k.includes("single:"))).toBe(false)
      expect(hitKeys.some((k) => k.startsWith("general:"))).toBe(true)
      expect(hitKeys).toContain("general:global:10")
      const trace = JSON.parse(await readFile(join(dir, "game-0001", "plan_trace.json"), "utf-8"))
      expect(trace.routing).toBe("general-only")
      expect(trace.portfolioId).toBe(portfolio.portfolioId)
      const entry = (trace.entries as Array<{ method: string; matchedRule: { scope: string; priority: number; layer?: string } | null }>)
        .find((e) => e.method === "action")!
      expect(entry.matchedRule).toMatchObject({ scope: "global", priority: 10, layer: "general" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60000)
})

// ── 序列设施（F1 flag 记忆 / F2 回合内动作史 / F3 实体字段 / F4 anyOf）────────
// 仍走合成 notify + rpc（不走真实引擎），精确断言置位/复位/不置位与字段求值。

const seqCard = deck0.cards[0]

/** 带实体/召唤物/支援/战斗状态/手牌的可控 state（序列设施字段的取数面） */
const seqState = () => ({
  roundNumber: 1,
  currentTurn: 0,
  player: [
    {
      activeCharacterId: 11,
      character: [
        {
          id: 11, definitionId: deck0.characters[0], defeated: false, health: 10, maxHealth: 10,
          energy: 0, maxEnergy: 2, aura: 0,
          // 状态 303300（satied）+ 装备 311305（weapon tag + shield 3）
          entity: [{ id: -1, definitionId: 303300 }, { id: -2, definitionId: 311305, shield: 3 }],
        },
        { id: 12, definitionId: deck0.characters[1], defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
      ],
      dice: [8, 8, 3, 3, 3, 3, 3, 3],
      handCard: [{ id: 201, definitionId: seqCard }],
      summon: [{ id: -11, definitionId: 303210 }],
      support: [],
      // 战斗状态 +2 shield：出战护盾合计 = 3 + 2 = 5
      combatStatus: [{ id: -12, definitionId: 111031, shield: 2 }],
      pileCard: [],
      declaredEnd: false,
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

/** 合成候选：useSkill(11031=普攻) / playCard(seqCard) / declareEnd */
const seqCandidate = (c: "useSkill" | "playCard" | "declareEnd"): RpcAction => ({
  action: c === "useSkill"
    ? { $case: "useSkill" as const, value: { skillDefinitionId: 11031, targetIds: [] as number[] } }
    : c === "playCard"
      ? { $case: "playCard" as const, value: { cardId: 201, cardDefinitionId: seqCard, targetIds: [] as number[], willBeEffectless: false } }
      : { $case: "declareEnd" as const, value: {} },
  preview: [],
  requiredCost: [],
  autoSelectedDice: [],
  validity: ActionValidity.VALID,
  isFast: false,
})

const seqIo = (plan: GamePlanV1) => new PlanPlayerIO({
  side: 0,
  plan,
  gameData: data,
  trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
})

/** 用给定 state 决策一次（state 省略 = 不发 notify，沿用手上一次的 state） */
const actSeq = async (io: PlanPlayerIO, cases: Array<"useSkill" | "playCard" | "declareEnd">, state?: unknown, round?: number) => {
  if (state !== undefined) io.notify({ state } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: cases.map(seqCandidate) }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  void round
  return resp.response.value.chosenActionIndex
}

describe("序列设施（F1/F2/F3/F4，合成 rpc）", () => {
  it("F1：规则被选中时置位 game/turn flag，trace 落 flagsSet（game:/turn: 分域）", async () => {
    const plan = generalComboPlan({
      rules: [
        { priority: 1, when: [{ field: "actionsTakenThisTurn", op: "==", value: 1 }], then: { action_case: "useSkill" }, sets: ["combo_ready"], setsTurn: ["buff_fed"], reason: "铺垫步（仅首动）" },
        { priority: 2, when: [{ field: "plan.turnFlag.buff_fed", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "payoff（本回合已铺垫）" },
      ],
    })
    const io = seqIo(plan)
    expect(await actSeq(io, ["useSkill", "declareEnd"], seqState())).toBe(0)
    const first = io.getTraceFile().entries[0]
    expect(first.matchedRule).toMatchObject({ priority: 1 })
    expect(first.flagsSet).toEqual(["game:combo_ready", "turn:buff_fed"])

    // 同一回合内（actionsTakenThisTurn 已 =2）：turnFlag 已置位 → payoff 规则命中（不再需要 notify）
    expect(await actSeq(io, ["useSkill", "declareEnd"])).toBe(1)
    const second = io.getTraceFile().entries[1]
    expect(second.matchedRule).toMatchObject({ priority: 2 })
    expect(second.flagsSet).toBeUndefined()
  })

  it("F1：game flag 跨回合持久，turn flag 在回合切换时清零", async () => {
    const plan = generalComboPlan({
      rules: [
        { priority: 1, when: [{ field: "round", op: "==", value: 1 }, { field: "actionsTakenThisTurn", op: "==", value: 1 }], then: { action_case: "useSkill" }, sets: ["combo_ready"], setsTurn: ["buff_fed"], reason: "铺垫步（仅 r1 首动）" },
        { priority: 2, when: [{ field: "plan.turnFlag.buff_fed", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "turn flag payoff" },
        { priority: 3, when: [{ field: "plan.flag.combo_ready", op: "==", value: true }], then: { action_case: "playCard" }, reason: "game flag payoff" },
      ],
    })
    const io = seqIo(plan)
    expect(await actSeq(io, ["useSkill", "declareEnd", "playCard"], seqState())).toBe(0)
    // 同回合第二动：turnFlag 生效（priority 2）
    expect(await actSeq(io, ["useSkill", "declareEnd", "playCard"])).toBe(1)
    // 新回合（r2）：turnFlag 清零、game flag 仍在 → 规则 3 命中（playCard）
    const nextRound = { ...seqState(), roundNumber: 2 }
    expect(await actSeq(io, ["useSkill", "declareEnd", "playCard"], nextRound)).toBe(2)
    const entries = io.getTraceFile().entries
    expect(entries[1].matchedRule).toMatchObject({ priority: 2 })
    expect(entries[2].matchedRule).toMatchObject({ priority: 3 })
    expect(entries[2].flagsSet).toBeUndefined()
  })

  it("F1：从未置位时 flag 条件恒假（rules 全 miss → fallback）", async () => {
    const plan = generalComboPlan({
      rules: [
        { priority: 1, when: [{ field: "plan.flag.combo_ready", op: "==", value: true }], then: { action_case: "useSkill" }, reason: "依赖从未置位的 flag" },
      ],
      fallback: { policy: "declare_end" },
    })
    const io = seqIo(plan)
    expect(await actSeq(io, ["useSkill", "declareEnd"], seqState())).toBe(1)
    const entry = io.getTraceFile().entries[0]
    expect(entry.matchedRule).toBe(null)
    expect(entry.fallbackUsed).toBe(true)
    expect(entry.flagsSet).toBeUndefined()
  })

  it("F1：thenMiss 的规则不置位（sets 只在真被选中时生效）", async () => {
    const plan = generalComboPlan({
      rules: [
        { priority: 1, when: [], then: { action_case: "playCard", card_def_id: deck0.cards[3] }, sets: ["dead_flag"], reason: "thenMiss（候选里没有这张卡）" },
        { priority: 2, when: [{ field: "plan.flag.dead_flag", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "payoff（不应命中）" },
        { priority: 3, when: [], then: { action_case: "useSkill" }, reason: "兜底进攻" },
      ],
    })
    const io = seqIo(plan)
    expect(await actSeq(io, ["useSkill", "declareEnd"], seqState())).toBe(0)
    const entry = io.getTraceFile().entries[0]
    expect(entry.matchedRule).toMatchObject({ priority: 3 })
    expect(entry.thenMiss).toEqual(["global:1"])
    expect(entry.flagsSet).toBeUndefined()
  })

  it("F2：skillUsedThisTurn / cardPlayedThisTurn / lastActionCase 跟踪与回合复位", async () => {
    const cardRule: DecisionRuleV1 = { priority: 1, when: [{ field: `self.cardPlayedThisTurn.${seqCard}`, op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "本回合已打过该卡" }
    const skillRule: DecisionRuleV1 = { priority: 2, when: [{ field: "self.skillUsedThisTurn.normal_attack", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "本回合已用普攻" }
    const lastRule: DecisionRuleV1 = { priority: 3, when: [{ field: "self.lastActionCase", op: "==", value: "elementalTuning" }], then: { action_case: "declareEnd" }, reason: "上一动是调和" }
    const plan = generalComboPlan({
      rules: [
        cardRule, skillRule, lastRule,
        { priority: 4, when: [], then: { action_case: "useSkill" }, reason: "普攻" },
        { priority: 5, when: [], then: { action_case: "playCard" }, reason: "打牌" },
      ],
    })
    const io = seqIo(plan)
    // 第一动：三个动作史规则全 miss（lastActionCase 首动 = "none"）→ 规则 4 普攻
    expect(await actSeq(io, ["useSkill", "playCard", "declareEnd"], seqState())).toBe(0)
    // 第二动（同回合）：skillUsed 命中（priority 2）
    expect(await actSeq(io, ["useSkill", "playCard", "declareEnd"])).toBe(2)
    expect(io.getTraceFile().entries[1].matchedRule).toMatchObject({ priority: 2 })
    // 第三动：lastActionCase 现在 == "declareEnd"（不是 elementalTuning）→ 仍走 skillUsed
    expect(await actSeq(io, ["useSkill", "playCard", "declareEnd"])).toBe(2)
    const summary = io.getTraceFile().summary.perRuleHits
    expect(summary["global:2"]).toBe(2)

    // 新回合：skillUsed 清零 → 规则 2 不再命中；打牌后 cardPlayed 命中
    const io2 = seqIo(plan)
    expect(await actSeq(io2, ["playCard", "declareEnd"], seqState())).toBe(0) // 规则 5 打牌
    expect(await actSeq(io2, ["declareEnd"], { ...seqState(), roundNumber: 9 })).toBe(0) // 规则 1（cardPlayed 已在**上一回合**记录 → 复位后 miss）
    // 上面这笔证明 cardPlayed 回合复位：命中键是 global:1 之外的兜底
    const entries = io2.getTraceFile().entries
    expect(entries[1].matchedRule?.priority).not.toBe(1)
    // 同回合内打牌后才命中 cardPlayed 规则
    const io3 = seqIo(plan)
    expect(await actSeq(io3, ["playCard", "declareEnd"], seqState())).toBe(0)
    expect(await actSeq(io3, ["declareEnd"])).toBe(0)
    expect(io3.getTraceFile().entries[1].matchedRule).toMatchObject({ priority: 1 })
  })

  it("F3：hasStatus / summons.has / equipped.<tag> / shield 字段在真实链上求值", async () => {
    const plan = generalComboPlan({
      rules: [
        { priority: 1, when: [{ field: "self.summons.has.303210", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "召唤物身份" },
        { priority: 2, when: [{ field: "self.active.equipped.weapon", op: "==", value: true }], then: { action_case: "playCard" }, reason: "武器 tag" },
        { priority: 3, when: [{ field: "self.active.hasStatus.303300", op: "==", value: true }, { field: "self.active.shield", op: ">=", value: 5 }], then: { action_case: "useSkill" }, reason: "饱腹 + 护盾合计 ≥5" },
      ],
    })
    const io = seqIo(plan)
    expect(await actSeq(io, ["useSkill", "declareEnd", "playCard"], seqState())).toBe(1)
    expect(io.getTraceFile().entries[0].matchedRule).toMatchObject({ priority: 1 })

    const plan2 = generalComboPlan({
      rules: [
        { priority: 1, when: [{ field: "self.active.equipped.weapon", op: "==", value: true }], then: { action_case: "playCard" }, reason: "武器 tag" },
        { priority: 2, when: [{ field: "self.active.shield", op: ">=", value: 5 }], then: { action_case: "useSkill" }, reason: "护盾合计 ≥5" },
      ],
    })
    const io2 = seqIo(plan2)
    // 无 gameData.entities 条目时 equipped 恒 false（本测试的 data 有 311305 的 weapon tag → true）
    expect(await actSeq(io2, ["useSkill", "playCard"], seqState())).toBe(1)
    expect(io2.getTraceFile().entries[0].matchedRule).toMatchObject({ priority: 1 })
  })

  it("F4：anyOf 链匹配（组内任一真即真），并可与 sets 组合", async () => {
    const plan = generalComboPlan({
      rules: [
        {
          priority: 1,
          when: [
            { field: "actionsTakenThisTurn", op: "==", value: 1 },
            {
              anyOf: [
                { field: "self.summons.has.999999", op: "==", value: true },
                { field: "self.supports.has.999999", op: "==", value: true },
                { field: "self.active.hasStatus.303300", op: "==", value: true },
              ],
            },
          ],
          then: { action_case: "declareEnd" },
          setsTurn: ["anyof_hit"],
          reason: "析取组第三条为真（仅首动）",
        },
        { priority: 2, when: [{ field: "plan.turnFlag.anyof_hit", op: "==", value: true }], then: { action_case: "useSkill" }, reason: "析取铺垫的 payoff" },
      ],
    })
    const io = seqIo(plan)
    expect(await actSeq(io, ["useSkill", "declareEnd"], seqState())).toBe(1)
    const first = io.getTraceFile().entries[0]
    expect(first.matchedRule).toMatchObject({ priority: 1 })
    expect(first.flagsSet).toEqual(["turn:anyof_hit"])
    expect(await actSeq(io, ["useSkill", "declareEnd"])).toBe(0)
    expect(io.getTraceFile().entries[1].matchedRule).toMatchObject({ priority: 2 })
  })

  it("turn 作用域：换手（对手行动）即清零 —— actionsTakenThisTurn / turnFlag / 动作史", async () => {
    // P2-1② 的行为钉住（语义写进 prompts/field-reference.md）：
    // turnKey = `roundNumber:currentTurn`（plan-player-io.ts notify），**任何**换手都会推一次
    // notify（对手行动期间 currentTurn=1）⇒ 我方两次决策之间只要夹了对手一次动作，计数器与
    // 回合作用域状态就归零。"本回合第一次行动"闸在同一个回合内会反复触发（PIPELINE-LIMITS P21）。
    const plan = generalComboPlan({
      rules: [
        {
          priority: 1,
          when: [{ field: "actionsTakenThisTurn", op: "==", value: 1 }],
          then: { action_case: "declareEnd" },
          setsTurn: ["first_action_seen"],
          reason: "本行动段第一次行动（铺垫）",
        },
        { priority: 2, when: [{ field: "plan.turnFlag.first_action_seen", op: "==", value: true }], then: { action_case: "useSkill" }, reason: "turnFlag payoff" },
      ],
    })
    const io = seqIo(plan)
    // ① 我方第一次决策：actionsTakenThisTurn=1 → 规则 1（declareEnd），置 turn flag
    expect(await actSeq(io, ["useSkill", "declareEnd"], seqState())).toBe(1)
    expect(io.getTraceFile().entries[0].flagsSet).toEqual(["turn:first_action_seen"])
    // ② 对手行动（换手：currentTurn=1）→ 回合作用域清零
    io.notify({ state: { ...seqState(), currentTurn: 1 } } as never)
    // ③ 换回我方（currentTurn=0，同一回合）：turnFlag 不再可见，"第一次行动"闸**重新**成立
    expect(await actSeq(io, ["useSkill", "declareEnd"], { ...seqState(), currentTurn: 0 })).toBe(1)
    const entries = io.getTraceFile().entries
    // 第 2 次决策仍命中"本行动段第一次行动"规则（若真按"本回合"语义，应命中 priority 2 的 payoff）
    expect(entries[1].matchedRule).toMatchObject({ priority: 1 })
    expect(entries[1].flagsSet).toEqual(["turn:first_action_seen"])
    // ④ 反面：同一行动段内（不插换手）turnFlag 可见 → payoff 命中
    const io2 = seqIo(plan)
    expect(await actSeq(io2, ["useSkill", "declareEnd"], seqState())).toBe(1)
    expect(await actSeq(io2, ["useSkill", "declareEnd"])).toBe(0)
    expect(io2.getTraceFile().entries[1].matchedRule).toMatchObject({ priority: 2 })
  })
})

// ── fallback 政策语义钉住（P2-1①）──────────────────────────────────────────────
// `conservative` ≡ `declare_end`（declareEnd 存在时）**是设计语义，不是缺陷**：第二腿
// （declareEnd 不可用时取 requiredCost 计数之和最小者）在生产中不可达，因为引擎无条件把
// declareEnd 放进合法候选。裁定（不实现第二腿：会改变全部历史计划在新批跑中的行为、破坏
// 跨代可比性）见 output/nn-anchor-8deck-20260916/analysis/audit/PIPELINE-LIMITS-DISPOSITION.md
// P2-1①；提示词侧同口径 = prompts/plan-schema-spec.md 的 fallback.policy 条目 +
// prompts/author-system.md 的 Planning advice（"exact semantics: declare end directly
// whenever a declareEnd candidate exists"）。本组用例把两腿都构造出来钉住确切行为。

describe("fallback 政策语义钉住（conservative 第一腿 = declareEnd 优先，第二腿 = 仅当其缺席时）", () => {
  /** 合成候选 + 显式 requiredCost（每个 requirement count=1；第二腿按 count 之和升序） */
  const costed = (c: SyntheticCase, ...reqs: PbDiceRequirementType[]) => ({
    ...candidateOf(c),
    requiredCost: reqs.map((type) => ({ type, count: 1 })),
  })

  /** 无任何规则命中（when 恒假）⇒ 必然走 fallback；策略由参数给出 */
  const fallbackPlan = (policy: "conservative" | "declare_end") =>
    generalComboPlan({
      rules: [
        {
          priority: 1,
          when: [{ field: "round", op: ">=", value: 99 }],
          then: { action_case: "useSkill" },
          reason: "恒假闸（本用例只测 fallback 路径）",
        },
      ],
      fallback: { policy },
    })

  /** 发一次 action rpc（候选自带费用），返回 chosenActionIndex */
  const actCosted = async (io: PlanPlayerIO, candidates: RpcAction[]): Promise<number> => {
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: candidates }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    return resp.response.value.chosenActionIndex
  }

  it("第一腿：declareEnd 在候选里 ⇒ 恒选 declareEnd（无视更便宜的动作与候选序）", async () => {
    const io = comboIo(fallbackPlan("conservative"), null)
    // declareEnd 在末位（index 2）；另两个候选各 3 费 / 1 费，都比它"贵"也都不被看一眼
    const chosen = await actCosted(io, [
      costed("useSkill", PbDiceRequirementType.VOID, PbDiceRequirementType.VOID, PbDiceRequirementType.VOID),
      costed("elementalTuning", PbDiceRequirementType.VOID),
      costed("declareEnd"),
    ])
    expect(chosen).toBe(2)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.fallbackUsed).toBe(true)
    expect(entry.fallbackPolicy).toBe("conservative")
    expect(entry.chosen?.actionCase).toBe("declareEnd")
  })

  it("等价性：declareEnd 存在时 conservative 与 declare_end 选同一个候选（≡）", async () => {
    const candidates = [
      costed("elementalTuning", PbDiceRequirementType.VOID),
      costed("declareEnd"),
      costed("useSkill", PbDiceRequirementType.VOID),
    ]
    const cons = await actCosted(comboIo(fallbackPlan("conservative"), null), candidates)
    const decl = await actCosted(comboIo(fallbackPlan("declare_end"), null), candidates)
    expect(cons).toBe(decl)
    expect(cons).toBe(1)
  })

  it("第二腿：declareEnd 缺席时取 requiredCost 计数之和最小者（同分按候选序）", async () => {
    // index 0 = 3 费 useSkill，index 1 = 1 费 elementalTuning ⇒ 最低费用 = index 1（不是 [0]）
    const io = comboIo(fallbackPlan("conservative"), null)
    const chosen = await actCosted(io, [
      costed("useSkill", PbDiceRequirementType.VOID, PbDiceRequirementType.VOID, PbDiceRequirementType.VOID),
      costed("elementalTuning", PbDiceRequirementType.VOID),
    ])
    expect(chosen).toBe(1)
    expect(io.getTraceFile().entries.find((e) => e.method === "action")!.chosen?.actionCase).toBe("elementalTuning")
    // 对照：declare_end 找不到 declareEnd ⇒ 原地落 validActions[0]（index 0）
    expect(await actCosted(comboIo(fallbackPlan("declare_end"), null), [
      costed("useSkill", PbDiceRequirementType.VOID, PbDiceRequirementType.VOID, PbDiceRequirementType.VOID),
      costed("elementalTuning", PbDiceRequirementType.VOID),
    ])).toBe(0)
  })

  it("第二腿的排序口径 = requiredCost 全部 requirement 的 count 之和（energy 计入，非“最省骰”）", async () => {
    // index 0 = 1 energy（count 和 = 1）< index 1 = 2 dice（count 和 = 2）⇒ 取 index 0。
    // 这是 costOf 的现行实现（plan-player-io.ts costOf = requiredCost.reduce(count)），
    // 第二腿生产不可达故无实际影响，此处只把口径钉住（PIPELINE-LIMITS P10 末段的读数）。
    const io = comboIo(fallbackPlan("conservative"), null)
    expect(await actCosted(io, [
      costed("useSkill", PbDiceRequirementType.ENERGY),
      costed("elementalTuning", PbDiceRequirementType.VOID, PbDiceRequirementType.VOID),
    ])).toBe(0)
  })
})

// ── P1 无效化（willBeEffectless）全链路：c4 fallback 避让 + c3 集成 + a1/a2 chosen 键 ──
// 2026-09-19 费用修正传递方案（§2.2(c) c3/c4、§2.2(a) a1/a2）。核心事实：无效化牌
// （手牌附着 208 / `eventEffectless` tag）在 availableActions 里**仍是 validity=VALID
// 的候选**（带 willBeEffectless），引擎执行时才丢弃；此前 harness 会把它当正常牌选中
// = 白扔一动 + 白扔一牌。

/** 恒假闸计划：任何 when 都不真 ⇒ 必然走 fallback（策略由参数给出） */
const effectlessFallbackPlan = (policy: "conservative" | "declare_end") => generalComboPlan({
  rules: [{
    priority: 1,
    when: [{ field: "round", op: ">=", value: 99 }],
    then: { action_case: "useSkill" },
    reason: "恒假闸（本组只测 fallback / thenMiss 路径）",
  }],
  fallback: { policy },
})

/** 合成 playCard 候选：cost = requiredCost 各项 count 之和（语义同 costOf） */
const cardCandidate = (cardDefinitionId: number, willBeEffectless: boolean, cost = 0): RpcAction => ({
  action: {
    $case: "playCard",
    value: { cardId: 1, cardDefinitionId, targetIds: [], willBeEffectless },
  },
  preview: [],
  requiredCost: cost > 0 ? [{ type: PbDiceRequirementType.VOID, count: cost }] : [],
  autoSelectedDice: [],
  validity: ActionValidity.VALID,
  isFast: false,
})

describe("c4：fallback 避开无效化牌（全无效时放行原集合，2026-09-19 P1）", () => {
  const act = async (io: PlanPlayerIO, candidates: RpcAction[]): Promise<number> => {
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: candidates }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    return resp.response.value.chosenActionIndex
  }

  it("conservative 第二腿：declareEnd 缺席时跳过更便宜/更靠前的无效牌", async () => {
    const io = comboIo(effectlessFallbackPlan("conservative"), null)
    // index 0 = 无效化 playCard（1 费，最便宜且在首位）；index 1 = useSkill（3 费）
    const chosen = await act(io, [
      cardCandidate(seqCard, true, 1),
      { ...candidateOf("useSkill"), requiredCost: [
        { type: PbDiceRequirementType.VOID, count: 1 },
        { type: PbDiceRequirementType.VOID, count: 1 },
        { type: PbDiceRequirementType.VOID, count: 1 },
      ] },
    ])
    expect(chosen).toBe(1)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.fallbackUsed).toBe(true)
    expect(entry.chosen?.actionCase).toBe("useSkill")
  })

  it("declare_end 兜底：validActions[0] 是无效牌时顺延到首个普通候选", async () => {
    const io = comboIo(effectlessFallbackPlan("declare_end"), null)
    // 无 declareEnd ⇒ 旧版落 validActions[0]（index 0 = 无效牌）；避让后取 index 1
    expect(await act(io, [cardCandidate(seqCard, true, 1), candidateOf("elementalTuning")])).toBe(1)
  })

  it("全无效时放行原集合：conservative 仍按原候选的 costOf 排序", async () => {
    const io = comboIo(effectlessFallbackPlan("conservative"), null)
    // 两张都是无效化牌（无 declareEnd）→ 池空 ⇒ 放行原集合，按费用升序取 index 1
    const chosen = await act(io, [cardCandidate(seqCard, true, 3), cardCandidate(seqCard, true, 1)])
    expect(chosen).toBe(1)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.chosen).toMatchObject({ actionCase: "playCard", effectless: true, costSum: 1 })
  })

  it("全无效 + declare_end：兜底仍是原集合的 validActions[0]（无更好的选择）", async () => {
    const io = comboIo(effectlessFallbackPlan("declare_end"), null)
    expect(await act(io, [cardCandidate(seqCard, true, 3), cardCandidate(seqCard, true, 1)])).toBe(0)
  })

  it("普通候选取序不变：非无效牌的“最便宜”语义照旧（无行为漂移）", async () => {
    const io = comboIo(effectlessFallbackPlan("conservative"), null)
    expect(await act(io, [
      cardCandidate(seqCard, false, 3),
      cardCandidate(seqCard, false, 1),
    ])).toBe(1)
  })
})

describe("c3 集成：规则钉死无效化牌 → thenMiss 归 availability（良性，2026-09-19 P1）", () => {
  it("then 钉死的卡此刻被无效化 → availability 子集 + fallback 不选它", async () => {
    const general = generalComboPlan({
      rules: [{
        priority: 1,
        then: { action_case: "playCard", card_def_id: seqCard },
        reason: "钉死该卡（本决策点该卡被无效化）",
      }],
    })
    const io = comboIo(general, null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", {
      action: [cardCandidate(seqCard, true, 1), candidateOf("declareEnd")],
    }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    // conservative 第一腿 = declareEnd（无效牌不参与）
    expect(resp.response.value.chosenActionIndex).toBe(1)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.matchedRule).toBeNull()
    expect(entry.thenMiss).toEqual(["global:1"])
    // 良性归类：该卡此刻不可有效打出，不是死规则信号（不进 constraint）
    expect(entry.thenMissAvailability).toEqual(["global:1"])
    expect(entry.thenMissPreviewFiltered).toBeUndefined()
    expect(trace.summary.perRuleThenMissAvailability).toEqual({ "global:1": 1 })
  })

  it("allow_effectless: true 的规则仍能命中该卡（逃生口端到端）", async () => {
    const general = generalComboPlan({
      rules: [{
        priority: 1,
        then: { action_case: "playCard", card_def_id: seqCard, allow_effectless: true },
        reason: "显式接受无效化（逃生口）",
      }],
    })
    const io = comboIo(general, null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", {
      action: [cardCandidate(seqCard, true, 2), candidateOf("declareEnd")],
    }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    expect(resp.response.value.chosenActionIndex).toBe(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.matchedRule).toMatchObject({ scope: "global", priority: 1 })
    expect(entry.fallbackUsed).toBe(false)
    // a1/a2：被选中的无效化牌在 trace 落 effectless + costSum
    expect(entry.chosen).toMatchObject({ actionCase: "playCard", cardDefId: seqCard, costSum: 2, effectless: true })
  })
})

describe("P1-5 集成：被控（DISABLED 假候选）→ thenMiss 落 disabled 子读数（良性，嵌套在 availability 内）", () => {
  /** 合成候选：validity 可控（DISABLED = 引擎对 tag disableSkill 角色产出的假候选） */
  const withValidity = (c: SyntheticCase, validity: ActionValidity) => ({ ...candidateOf(c), validity })

  /** 钉死 11031 这一技能、when 恒真的规则 */
  const disabledRulePlan = (reason: string) => generalComboPlan({
    rules: [{ priority: 1, then: { action_case: "useSkill", skill_def_id: 11031 }, reason }],
  })

  it("同类候选全 DISABLED → disabled + availability 同键（constraint 不变量保持 0）", async () => {
    const io = comboIo(disabledRulePlan("钉死技能（本决策点被控）"), null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", {
      action: [withValidity("useSkill", ActionValidity.DISABLED), candidateOf("declareEnd")],
    }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    // 被控技能不是合法候选 ⇒ 规则不命中，conservative 第一腿取 declareEnd（index 1）
    expect(resp.response.value.chosenActionIndex).toBe(1)
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "action")!
    expect(entry.matchedRule).toBeNull()
    expect(entry.thenMiss).toEqual(["global:1"])
    // P1-5 嵌套口径：disabled 同时落 thenMissDisabled 与 thenMissAvailability
    expect(entry.thenMissAvailability).toEqual(["global:1"])
    expect(entry.thenMissDisabled).toEqual(["global:1"])
    expect(entry.thenMissPreviewFiltered).toBeUndefined()
    // 换算不变量：constraint = thenMiss − availability − previewFiltered = 1 − 1 − 0 = 0
    // （被控不产生假死规则信号；summary 的 disabled 聚合留给 metrics 波）
    expect(trace.summary.perRuleThenMiss).toEqual({ "global:1": 1 })
    expect(trace.summary.perRuleThenMissAvailability).toEqual({ "global:1": 1 })
    expect(trace.summary.perRuleThenMissPreviewFiltered).toEqual({})
  })

  it("部分 DISABLED + 部分缺骰 → 仍 availability（不落 disabled 子读数）", async () => {
    const io = comboIo(disabledRulePlan("钉死技能（被控 + 缺骰混合）"), null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", {
      action: [
        withValidity("useSkill", ActionValidity.DISABLED),
        withValidity("useSkill", ActionValidity.NO_DICE),
        candidateOf("declareEnd"),
      ],
    }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.thenMiss).toEqual(["global:1"])
    expect(entry.thenMissAvailability).toEqual(["global:1"])
    expect(entry.thenMissDisabled).toBeUndefined()
    expect("thenMissDisabled" in entry).toBe(false)
  })

  it("未被控（同类候选 VALID）时 disabled 恒不出现：命中路径照旧", async () => {
    const io = comboIo(disabledRulePlan("正常命中"), null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", {
      action: [candidateOf("useSkill"), candidateOf("declareEnd")],
    }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    expect(resp.response.value.chosenActionIndex).toBe(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.matchedRule).toMatchObject({ scope: "global", priority: 1 })
    expect(entry.thenMiss).toEqual([])
    expect(entry.thenMissDisabled).toBeUndefined()
  })
})

describe("a1/a2：chosen 的 effectless / costSum 增量键（形状钉扎）", () => {
  /**
   * 形状钉扎辅助：`chosen` 自搜索行为识别实验的采集扩展（t12）起多一个
   * `actionIdentity` 对象（schema `search-behavior-action/1`），它与本组用例钉的
   * **旧摘要键的键序与取值**是两件事。这里先剥掉采集对象再逐字节比对，旧三条断言
   * 的语义保持不变；采集对象本身由 `action-match.test.ts` 的
   * 「capturedActionIdentityOf」用例单独钉住。
   */
  const legacyChosenShape = (chosen: unknown): unknown => {
    if (chosen === null || typeof chosen !== "object") return chosen
    const { actionIdentity: _dropped, ...legacy } = chosen as Record<string, unknown>
    return legacy
  }

  const act = async (io: PlanPlayerIO, candidates: RpcAction[]): Promise<number> => {
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: candidates }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    return resp.response.value.chosenActionIndex
  }

  it("无 a1/a2 键场景（无费用 / 非无效化）：只落 2026-09-29 的调和读数键", async () => {
    const io = comboIo(effectlessFallbackPlan("declare_end"), null)
    expect(await act(io, [candidateOf("elementalTuning")])).toBe(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    // 旧形状：只有 actionCase（elementalTuning 无 skill/card/target 摘要键，无 preview）。
    // 2026-09-29 起调和另落 `targetDiceType`（候选自带 targetDice=OMNI ⇒ 恒可命名）；
    // `discardDefId` 需要 ctx 的己方手牌映射，本合成 state 的手牌为空 ⇒ 不落键（边界钉扎）。
    // L1-9 收尾批（2026-10-10）：action 条目恒落 `diceSpent`（本拍净支出；调和记 0；
    // 三个候选的 autoSelectedDice 都是空数组 ⇒ 本组用例一律 0），键序在最后。
    expect(JSON.stringify(legacyChosenShape(entry.chosen))).toBe('{"actionCase":"elementalTuning","targetDiceType":"omni","diceSpent":0}')
    expect(entry.chosen?.discardDefId).toBeUndefined()
  })

  it("普通候选有费用时落 costSum（键序：actionCase → costSum → 摘要键）", async () => {
    const io = comboIo(effectlessFallbackPlan("declare_end"), null)
    expect(await act(io, [
      { ...candidateOf("useSkill"), requiredCost: [{ type: PbDiceRequirementType.VOID, count: 2 }] },
    ])).toBe(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(JSON.stringify(legacyChosenShape(entry.chosen))).toBe('{"actionCase":"useSkill","costSum":2,"skillDefId":11031,"diceSpent":0}')
    // 非无效化候选不落 effectless（undefined，JSON 不携带）
    expect("effectless" in (entry.chosen ?? {})).toBe(false)
  })

  it("fallback 全无效放行时 chosen 落 effectless: true 且 costSum 同源", async () => {
    const io = comboIo(effectlessFallbackPlan("declare_end"), null)
    expect(await act(io, [cardCandidate(seqCard, true, 4)])).toBe(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(JSON.stringify(legacyChosenShape(entry.chosen)))
      .toBe(`{"actionCase":"playCard","costSum":4,"cardDefId":${seqCard},"effectless":true,"diceSpent":0}`)
  })
})

// ── P2-7：mutation 流折叠归因（infoFlow）────────────────────────────────────
// 合成 notify + rpc（不走真实引擎），精确断言白名单 / 折叠 / 段上限 / 归属 flush 时机。

/** infoFlow 用例的最小计划：一条恒真 declareEnd 规则（保证每拍都有 trace 条目产出） */
const infoPlan = (): GamePlanV1 => generalComboPlan({
  planId: "if0000000001",
  rules: [{ priority: 10, then: { action_case: "declareEnd" }, reason: "收" }],
  fallback: { policy: "declare_end" },
})

const infoIo = (plan: GamePlanV1 = infoPlan()) => new PlanPlayerIO({
  side: 0,
  plan,
  gameData: data,
  trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
})

/** ExposedMutation 信封（合成用例不构造完整 EntityState，故整体走宽松类型） */
const em = (kase: string, value: unknown) => ({ mutation: { $case: kase, value } })
const drawEm = (defId: number, over: Record<string, unknown> = {}) => em("moveEntity", {
  fromWho: 0,
  fromWhere: PbEntityArea.PILE,
  toWho: 0,
  toWhere: PbEntityArea.HAND,
  entity: { id: 1, definitionId: defId },
  reason: PbMoveEntityReason.DRAW,
  ...over,
})
const moveEm = (reason: number, over: Record<string, unknown> = {}) => em("moveEntity", {
  fromWho: 0,
  fromWhere: PbEntityArea.PILE,
  toWho: 0,
  toWhere: PbEntityArea.HAND,
  entity: { id: 1, definitionId: 311502 },
  reason,
  ...over,
})
const removeEm = (reason: number, over: Record<string, unknown> = {}) => em("removeEntity", {
  who: 0,
  where: PbEntityArea.SUPPORT,
  entity: { id: 1, definitionId: 321018 },
  reason,
  ...over,
})
const createEm = (defId: number, over: Record<string, unknown> = {}) => em("createEntity", {
  who: 0,
  where: PbEntityArea.SUPPORT,
  entity: { id: 1, definitionId: defId },
  ...over,
})
const varEm = (over: Record<string, unknown> = {}) => em("modifyEntityVar", {
  entityId: 1,
  entityDefinitionId: 321018,
  variableName: "usage",
  variableValue: 2,
  direction: PbModifyDirection.INCREASE,
  ...over,
})

/** notify（可带 mutation）+ 一次 action 决策（恒含 declareEnd 候选） */
const actWith = async (io: PlanPlayerIO, mutation?: unknown[], state?: unknown): Promise<number> => {
  io.notify({
    state: state ?? fakeActionState(),
    ...(mutation !== undefined ? { mutation } : {}),
  } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: [candidateOf("declareEnd")] }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  return resp.response.value.chosenActionIndex
}

describe("P2-7 infoFlow（mutation 流折叠归因，合成 rpc）", () => {
  it("捕获白名单：move 七 reason（5 流转 + equip / createSupport）+ remove(有 reason) + create + modifyEntityVar；其余 $case 与无 reason remove 忽略", async () => {
    const io = infoIo()
    await actWith(io, [
      drawEm(311502),
      moveEm(PbMoveEntityReason.STEAL, { fromWho: 1, fromWhere: PbEntityArea.HAND, toWho: 0, toWhere: PbEntityArea.HAND, entity: { id: 2, definitionId: 312001 } }),
      moveEm(PbMoveEntityReason.SWAP, { fromWho: 1, fromWhere: PbEntityArea.HAND, toWho: 0, toWhere: PbEntityArea.HAND, entity: { id: 3, definitionId: 0 } }),
      moveEm(PbMoveEntityReason.UNDRAW, { fromWhere: PbEntityArea.HAND, toWhere: PbEntityArea.PILE }),
      moveEm(PbMoveEntityReason.SWITCH, { fromWhere: PbEntityArea.HAND, toWhere: PbEntityArea.PILE }),
      // 装备 / 支援 / 天赋牌从手牌公开上场：equip / createSupport 入白名单（任务 6：
      // infoFlow 携带这两类 move 是 L1-10 回放侧计数与执行期同口径的取数来源）
      moveEm(PbMoveEntityReason.EQUIP, { fromWhere: PbEntityArea.HAND, toWhere: PbEntityArea.CHARACTER }),
      moveEm(PbMoveEntityReason.CREATE_SUPPORT),
      moveEm(PbMoveEntityReason.UNSPECIFIED),
      removeEm(PbRemoveEntityReason.CARD_DISPOSED, { entity: { id: 4, definitionId: 321018 } }),
      removeEm(PbRemoveEntityReason.EVENT_CARD_PLAYED, { where: PbEntityArea.HAND, entity: { id: 5, definitionId: 311502 } }),
      // 无因果 reason（core "other"）⇒ 忽略
      removeEm(PbRemoveEntityReason.UNSPECIFIED),
      createEm(322001, { where: PbEntityArea.SUMMON }),
      varEm({ entityId: 6, variableName: "nightsoul", variableValue: 2, entityDefinitionId: 17032 }),
      // digest 状态行已逐点渲染 ⇒ 三个变量排除
      varEm({ entityId: 6, variableName: "health", variableValue: 9, entityDefinitionId: 17032 }),
      varEm({ entityId: 6, variableName: "aura", variableValue: 1, entityDefinitionId: 17032 }),
      varEm({ entityId: 6, variableName: "alive", variableValue: 1, entityDefinitionId: 17032 }),
      // 其余 $case 一律忽略
      em("damage", { damageType: 1, value: 2, targetId: 11 }),
      em("applyAura", { elementType: 1, targetId: 11 }),
      em("resetDice", { who: 0, dice: [], reason: 1 }),
      em("handleEvent", { isClose: false, eventName: "onDamage" }),
      em("switchActive", { who: 0, characterId: 12, characterDefinitionId: 1, fromAction: 0 }),
    ])
    const flow = io.getTraceFile().entries[0].infoFlow!
    expect(flow).toEqual([
      { kind: "move", who: 0, defId: 311502, area: "pile", reason: "draw", toArea: "hand", toWho: 0 },
      { kind: "move", who: 1, defId: 312001, area: "hand", reason: "steal", toArea: "hand", toWho: 0 },
      { kind: "move", who: 1, defId: 0, area: "hand", reason: "swap", toArea: "hand", toWho: 0 },
      { kind: "move", who: 0, defId: 311502, area: "hand", reason: "undraw", toArea: "pile", toWho: 0 },
      { kind: "move", who: 0, defId: 311502, area: "hand", reason: "switch", toArea: "pile", toWho: 0 },
      { kind: "move", who: 0, defId: 311502, area: "hand", reason: "equip", toArea: "character", toWho: 0 },
      { kind: "move", who: 0, defId: 311502, area: "pile", reason: "createSupport", toArea: "hand", toWho: 0 },
      { kind: "remove", who: 0, defId: 321018, area: "support", reason: "disposed" },
      { kind: "remove", who: 0, defId: 311502, area: "hand", reason: "played" },
      { kind: "create", who: 0, defId: 322001, area: "summon" },
      { kind: "var", defId: 17032, varName: "nightsoul", to: 2, dir: "up" },
    ])
  })

  it("折叠：连续同键（kind/who/defId/area/reason/方向）合并 count；换键或回头即新条目", async () => {
    const io = infoIo()
    await actWith(io, [
      drawEm(311502),
      drawEm(311502),
      drawEm(311502),
      drawEm(311503),
      drawEm(311502),
      removeEm(PbRemoveEntityReason.CARD_DISPOSED, { entity: { definitionId: 321018 } }),
      removeEm(PbRemoveEntityReason.CARD_DISPOSED, { entity: { definitionId: 321018 } }),
      removeEm(PbRemoveEntityReason.OVERFLOW, { entity: { definitionId: 321018 }, where: PbEntityArea.HAND }),
    ])
    const flow = io.getTraceFile().entries[0].infoFlow!
    expect(flow).toEqual([
      { kind: "move", who: 0, defId: 311502, area: "pile", reason: "draw", toArea: "hand", toWho: 0, count: 3 },
      { kind: "move", who: 0, defId: 311503, area: "pile", reason: "draw", toArea: "hand", toWho: 0 },
      { kind: "move", who: 0, defId: 311502, area: "pile", reason: "draw", toArea: "hand", toWho: 0 },
      // 同 (kind,defId) 但 reason / area 不同 ⇒ 不合并
      { kind: "remove", who: 0, defId: 321018, area: "support", reason: "disposed", count: 2 },
      { kind: "remove", who: 0, defId: 321018, area: "hand", reason: "overflow" },
    ])
  })

  it("var：记折叠段首值→末值；同值回写不入账（变量表照常前移）；from 未知 ⇒ 省略键", async () => {
    const io = infoIo()
    await actWith(io, [
      // createEntity 的 visible 初值种入变量表 ⇒ 段首值 = 2
      em("createEntity", {
        who: 0,
        where: PbEntityArea.SUPPORT,
        entity: { id: 7, definitionId: 321018, variableName: "usage", variableValue: 2 },
      }),
      varEm({ entityId: 7, variableName: "usage", variableValue: 4, direction: PbModifyDirection.INCREASE }),
      // 同值回写（引擎重算回写）⇒ 不入账，但变量表前移到 4
      varEm({ entityId: 7, variableName: "usage", variableValue: 4, direction: PbModifyDirection.INCREASE }),
      varEm({ entityId: 7, variableName: "usage", variableValue: 7, direction: PbModifyDirection.INCREASE }),
      // from 未知（本局首见）⇒ 不落 from 键
      varEm({ entityId: 8, variableName: "experience", variableValue: 0, direction: PbModifyDirection.UNSPECIFIED }),
      // 方向不同 ⇒ 独立条目（不并入上面的 up 段）
      varEm({ entityId: 7, variableName: "usage", variableValue: 5, direction: PbModifyDirection.DECREASE }),
    ])
    const flow = io.getTraceFile().entries[0].infoFlow!
    expect(flow).toEqual([
      { kind: "create", who: 0, defId: 321018, area: "support" },
      { kind: "var", defId: 321018, varName: "usage", from: 2, to: 7, dir: "up", count: 2 },
      { kind: "var", defId: 321018, varName: "experience", to: 0 },
      { kind: "var", defId: 321018, varName: "usage", from: 7, to: 5, dir: "down" },
    ])
    expect("from" in flow[2]).toBe(false)
  })

  it("段上限 12 项：超出只累计，flush 时聚成一条 kind=more 溢出标记", async () => {
    const io = infoIo()
    await actWith(io, Array.from({ length: 14 }, (_, i) => createEm(1000 + i, { entity: { id: 100 + i, definitionId: 1000 + i } })))
    const flow = io.getTraceFile().entries[0].infoFlow!
    expect(flow).toHaveLength(13)
    expect(flow[11]).toEqual({ kind: "create", who: 0, defId: 1011, area: "support" })
    expect(flow[12]).toEqual({ kind: "more", count: 2 })
  })

  it("归属：缓冲 flush 进下一条条目（上一决策点之后、本决策点之前）；末条之后的残余丢弃", async () => {
    const io = infoIo()
    await actWith(io, [createEm(322001)])
    await actWith(io, [createEm(322002)])
    await actWith(io)  // 本段无白名单事件 ⇒ 不落键
    const entries = io.getTraceFile().entries
    expect(entries[0].infoFlow).toEqual([{ kind: "create", who: 0, defId: 322001, area: "support" }])
    expect(entries[1].infoFlow).toEqual([{ kind: "create", who: 0, defId: 322002, area: "support" }])
    expect(entries[2]).not.toHaveProperty("infoFlow")
    // 对局末尾（最后一条条目之后）的残余没有归属条目 ⇒ 丢弃，不得回填到上一条
    io.notify({ state: fakeActionState(), mutation: [createEm(322003)] } as never)
    const after = io.getTraceFile().entries
    expect(after).toHaveLength(3)
    expect(after.every((e) => (e.infoFlow ?? []).every((i) => i.defId !== 322003))).toBe(true)
  })

  it("var 项归属：who 经同拍 state 索引解析（解不出则省略键，不猜）", async () => {
    const io = infoIo()
    await actWith(io, [
      varEm({ entityId: 11, entityDefinitionId: deck0.characters[0], variableName: "energy", variableValue: 1 }),
      varEm({ entityId: 21, entityDefinitionId: deck1.characters[0], variableName: "energy", variableValue: 1 }),
      varEm({ entityId: 999, entityDefinitionId: 12345, variableName: "energy", variableValue: 1 }),
    ], seqState())
    const flow = io.getTraceFile().entries[0].infoFlow!
    expect(flow[0].who).toBe(0)
    expect(flow[1].who).toBe(1)
    expect("who" in flow[2]).toBe(false)
  })

  it("无 mutation / 畸形 mutation：不落键且绝不向引擎抛错（never-throw）", async () => {
    const io = infoIo()
    // 老形态 notify（只有 state）⇒ 无 infoFlow 键（旧产物形状逐字节一致）
    expect(await actWith(io)).toBe(0)
    const bare = io.getTraceFile().entries[0]
    expect(Object.keys(bare)).not.toContain("infoFlow")
    // 畸形 mutation（value 为 null）：捕获异常被吞，决策照常
    expect(await actWith(io, [{ mutation: { $case: "createEntity", value: null } }])).toBe(0)
    expect(await actWith(io, [{ mutation: undefined }, { mutation: { $case: "modifyEntityVar", value: null } }])).toBe(0)
    expect(io.getTraceFile().entries).toHaveLength(3)
  })

  it("真实引擎：infoFlow 落盘、逐字节确定性，且不含 health/aura/alive 变量项", async () => {
    const run = async (seed: number) => {
      const runner = new SandboxRunner()
      const plan = makePlan()
      const io = new PlanPlayerIO({
        side: 0, plan, gameData: data,
        trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
      })
      const opp = new PolicyPlayerIO({ side: 1, policy: new BaselinePolicy(), searchOptions: { enabled: false } })
      await runner.runOne([deck0, deck1], data, [io, opp], { captureReplay: true, seed })
      return io.getTraceFile()
    }
    const t1 = await run(4211)
    const t2 = await run(4211)
    expect(t1.entries.length).toBeGreaterThan(3)
    const withFlow = t1.entries.filter((e) => e.infoFlow !== undefined)
    expect(withFlow.length).toBeGreaterThan(0)
    // 只出白名单五类（more 仅溢出时出现）
    const kinds = new Set(withFlow.flatMap((e) => e.infoFlow!.map((i) => i.kind)))
    expect([...kinds].every((k) => ["create", "remove", "move", "var", "more"].includes(k))).toBe(true)
    expect(kinds.has("move")).toBe(true)
    // 同 seed 的 trace 逐字节相同（归因缓冲不影响决策）
    expect(JSON.stringify(t1.entries)).toBe(JSON.stringify(t2.entries))
    // 排除面：health / aura / alive 永不入账
    const varNames = new Set(withFlow.flatMap((e) => e.infoFlow!.filter((i) => i.kind === "var").map((i) => i.varName)))
    expect(varNames.has("health")).toBe(false)
    expect(varNames.has("aura")).toBe(false)
    expect(varNames.has("alive")).toBe(false)
  }, 60000)
})

// ── 2026-10-26 证据可读性批：decisionView（决策时刻本人骰面/手牌）+ mulligan 实际执行 ──
// 口径：
// - decisionView 在**决策时刻**由执行期投影（数据源 = 该拍送达的 PbViewState），与 full 模式的
//   stateSignature 逐点一致；lean 模式下同样落键（只落 sigHash 时仍可读）。
// - mulligan 的实际换出/换入来自引擎 mutation 流（决策后回写），与 chosen.removedDefIds 可对账。
describe("决策证据：decisionView 与 mulligan 实际换牌（合成 rpc）", () => {
  const EVIDENCE_STATE = () => ({ ...fakeActionState(), roundNumber: 0, phase: PbPhaseType.INIT_HANDS })

  it("decisionView：本人骰面短名 + 手牌 defId + 对手可见计数（合成 rerollDice 点）", async () => {
    const io = comboIo(generalComboPlan(), null)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("rerollDice", { dice: [] }))
    if (resp.response?.$case !== "rerollDice") throw new Error("unexpected response")
    const entry = io.getTraceFile().entries.find((e) => e.method === "rerollDice")!
    // fakeActionState 的本人骰 = [8,8,3,3,3,3,3,3] ⇒ omni×2 + pyro×6
    // P0-3：新 sidecar 带 viewVersion 2 与己方角色资源读数；rerollDice 不是 action 决策点
    // ⇒ remainingActions 不落键（其它方法的 candidateCount 语义不同，见 decisionViewOf）
    expect(entry.decisionView).toEqual({
      viewVersion: 2,
      dice: ["omni", "omni", "pyro", "pyro", "pyro", "pyro", "pyro", "pyro"],
      hand: [],
      opp: { dice: 0, hand: 0 },
      self: [
        { defId: deck0.characters[0], hp: 10, energy: 0, maxEnergy: 2, status: [], equipment: [] },
        { defId: deck0.characters[1], hp: 10, energy: 0, maxEnergy: 2, status: [], equipment: [] },
        { defId: deck0.characters[2], hp: 10, energy: 0, maxEnergy: 2, status: [], equipment: [] },
      ],
    })
    // 不落 stateSignature 之外的任何新信息：signature 仍是 planStateSignature(state)
    expect(entry.stateSignature).toBe(planStateSignature(fakeActionState() as never))
  })

  it("畸形 / 缺字段视图：decisionView 整键缺省或只缺 v2 的 self 段（不补空池、不伪造角色）", async () => {
    // ① 本人与对手都只有空对象：连 v1 核心（骰面 / 手牌 / 对手计数）都不可得
    // ⇒ 整键缺省。不用空数组 / 0 顶替（否则读出来是"当时确实没有骰子/手牌"）。
    const broken = comboIo(generalComboPlan(), null)
    broken.notify({ state: { roundNumber: 1, currentTurn: 0, player: [{}, {}] } } as never)
    await broken.rpc(createRpcRequest("rerollDice", { dice: [] }))
    const brokenEntry = broken.getTraceFile().entries.at(-1)!
    expect(brokenEntry.method).toBe("rerollDice")
    expect("decisionView" in brokenEntry).toBe(false)
    expect((brokenEntry.notes ?? []).some((n) => n.startsWith("exception:"))).toBe(false)

    // ② 骰面 / 手牌齐、角色数组缺失：v1 核心如实落键，v2 的 self 段**省略**
    // （不补 []——空列表会被读成"当时确实没有角色"）。
    const state = fakeActionState()
    delete (state.player[0] as { character?: unknown }).character
    const partial = comboIo(generalComboPlan(), null)
    partial.notify({ state } as never)
    await partial.rpc(createRpcRequest("rerollDice", { dice: [] }))
    const partialView = partial.getTraceFile().entries.at(-1)!.decisionView!
    expect(partialView.viewVersion).toBe(2)
    expect(partialView.dice).toEqual(["omni", "omni", "pyro", "pyro", "pyro", "pyro", "pyro", "pyro"])
    expect(partialView.hand).toEqual([])
    expect(partialView.opp).toEqual({ dice: 0, hand: 0 })
    expect("self" in partialView).toBe(false)
  })

  it("mulligan 实际执行：决策后的 switch moves 回写到 switchHands 条目（含一致性判定）", async () => {
    const CARD_A = 311502
    const CARD_B = 322014
    const io = comboIo(generalComboPlan({
      opening: { chooseActive: [], mulligan: [{ toss: { cardDefId: CARD_A }, reason: "换掉 A" }], reroll: [] },
    }), null)
    io.notify({ state: EVIDENCE_STATE() } as never)
    const resp = await io.rpc(createRpcRequest("switchHands", {
      handCardDefinitionIds: [CARD_A, CARD_B],
      handCardEntityIds: [201, 202],
    }))
    if (resp.response?.$case !== "switchHands") throw new Error("unexpected response")
    expect(resp.response.value.removedHandIds).toEqual([201])
    // 引擎执行换牌：A 回牌堆、新牌 B 入手（mutation 在决策**之后**到达）
    io.notify({
      state: { ...EVIDENCE_STATE(), roundNumber: 0 },
      mutation: [
        moveEm(PbMoveEntityReason.SWITCH, { fromWhere: PbEntityArea.HAND, toWhere: PbEntityArea.PILE, entity: { id: 201, definitionId: CARD_A } }),
        moveEm(PbMoveEntityReason.SWITCH, { fromWhere: PbEntityArea.PILE, toWhere: PbEntityArea.HAND, entity: { id: 203, definitionId: CARD_B } }),
        // 对手侧换牌（defId 已被引擎脱敏为 0）不得进本人证据
        moveEm(PbMoveEntityReason.SWITCH, { fromWho: 1, toWho: 1, fromWhere: PbEntityArea.HAND, toWhere: PbEntityArea.PILE, entity: { id: 301, definitionId: 0 } }),
      ],
    } as never)
    // 下一条决策（chooseActive）写入时回写上一 switchHands 条目
    await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    const trace = io.getTraceFile()
    const entry = trace.entries.find((e) => e.method === "switchHands")!
    expect(entry.mulligan).toEqual({ removedFromHand: [CARD_A], drawnIntoHand: [CARD_B], matchesRequested: true })
    // infoFlow 的归属不变（换牌事件仍归下一条条目）
    expect(trace.entries.find((e) => e.method === "chooseActive")!.infoFlow?.filter((i) => i.reason === "switch")).toHaveLength(3)
  })

  it("mulligan 无换牌（keep_all / 规则零 engage）：空读数是有效读数，不是缺证据", async () => {
    const io = comboIo(generalComboPlan(), null)
    io.notify({ state: EVIDENCE_STATE() } as never)
    await io.rpc(createRpcRequest("switchHands", { handCardDefinitionIds: [311502], handCardEntityIds: [201] }))
    await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12] }))
    const entry = io.getTraceFile().entries.find((e) => e.method === "switchHands")!
    // chosen = null（无 mulligan 规则）⇒ 请求侧不可判
    expect(entry.mulligan).toEqual({ removedFromHand: [], drawnIntoHand: [], matchesRequested: null })
  })

  it("中层 switchHands（331804 类）不落 mulligan 键（语义不同，由 notes 标记）", async () => {
    const io = comboIo(generalComboPlan(), null)
    io.notify({ state: { ...fakeActionState(), roundNumber: 3, phase: PbPhaseType.ACTION } } as never)
    await io.rpc(createRpcRequest("switchHands", { handCardDefinitionIds: [311502], handCardEntityIds: [201] }))
    await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12] }))
    const entry = io.getTraceFile().entries.find((e) => e.method === "switchHands")!
    expect(entry.notes).toEqual([MID_GAME_SWITCH_HANDS_NOTE])
    expect("mulligan" in entry).toBe(false)
  })
})

describe("决策证据：真实引擎对局（decisionView 决策时刻捕获 / lean 不丢证据）", () => {
  const runEvidenceGame = async (seed: number, plan: GamePlanV1, traceSignatures?: "full" | "lean") => {
    const runner = new SandboxRunner()
    const planIo = new PlanPlayerIO({
      side: 0,
      plan,
      gameData: data,
      ...(traceSignatures !== undefined ? { traceSignatures } : {}),
      trace: { planId: plan.planId, parentPlanId: plan.parentPlanId, side: 0, opponentPolicy: "baseline" },
    })
    const baselineIo = new PolicyPlayerIO({
      side: 1,
      policy: new BaselinePolicy(),
      searchOptions: { enabled: false },
    })
    const result = await runner.runOne([deck0, deck1], data, [planIo, baselineIo], { captureReplay: true, seed })
    return { result, trace: planIo.getTraceFile() }
  }

  /**
   * 起手换牌一定真的换：为牌表里的每张卡各写一条 toss 规则（同一层内 keep/toss 取并集）
   * ⇒ 起手 5 张全部命中换出。用 defId 而不是 cardTag：tag 只覆盖部分卡（weapon/food），
   * 起手手牌是否含该类卡不确定，会让测试退化成"零 engage 的 keep_all"。
   */
  const mulliganPlan = () => makePlan({
    opening: {
      chooseActive: [],
      mulligan: deck0.cards.map((cardDefId) => ({ toss: { cardDefId }, reason: `换掉 ${cardDefId}` })),
      reroll: [],
    },
  })

  it("full 模式：decisionView 与 stateSignature 的本人投影逐点一致（含 rerollDice）", async () => {
    const { trace } = await runEvidenceGame(4206, makePlan())
    expect(trace.entries.length).toBeGreaterThan(10)
    for (const e of trace.entries) {
      expect(e.decisionView).toBeDefined()
      const sig = JSON.parse(e.stateSignature!) as { player: Array<{ dice: number[]; handCard: Array<{ definitionId: number }> }> }
      // 决策时刻投影 == 签名里的本人行（证明不是从后续 action 快照倒填）
      expect(e.decisionView!.dice).toEqual(sig.player[0]!.dice.map((d) => diceTypeNameOf(d)))
      expect(e.decisionView!.hand).toEqual(sig.player[0]!.handCard.map((c) => c.definitionId))
      // t21（F1-DECISION §5.4）：action 条目的签名改取**权威 RPC 状态**，`decisionView`
      // 仍是最后一次 notify 的读数。reroll 边界上两者可以合法地不同（权威状态的对手
      // 手牌/牌库/支援/骰子数可能领先于 notify 视图），因此对手计数**只对非 action
      // 条目**断言一致——那是两者同源（latestState）的定义性结论。
      if (e.method !== "action") {
        expect(e.decisionView!.opp).toEqual({
          dice: sig.player[1]!.dice.length,
          hand: sig.player[1]!.handCard.length,
        })
      }
    }
    // rerollDice 决策点确实有骰面（8 枚；规则求值在决策时刻可见）
    const rerolls = trace.entries.filter((e) => e.method === "rerollDice")
    expect(rerolls.length).toBeGreaterThan(0)
    expect(rerolls.every((e) => e.decisionView!.dice.length === 8)).toBe(true)
  }, 120000)

  it("lean 模式：不内嵌 stateSignature，但 decisionView 仍在（证据不依赖 state log 反查）", async () => {
    const full = await runEvidenceGame(4207, makePlan())
    const lean = await runEvidenceGame(4207, makePlan(), "lean")
    expect(lean.trace.entries.every((e) => e.stateSignature === undefined && e.sigHash !== undefined)).toBe(true)
    // 同 seed ⇒ 决策序列一致；decisionView 逐点等于 full 模式
    expect(lean.trace.entries.map((e) => e.seq)).toEqual(full.trace.entries.map((e) => e.seq))
    for (const e of lean.trace.entries) {
      expect(e.decisionView).toEqual(full.trace.entries[e.seq]!.decisionView)
    }
  }, 120000)

  it("mulligan 实际换出/换入：真实引擎事件与 chosen.removedDefIds 逐副本一致", async () => {
    const { trace } = await runEvidenceGame(4208, mulliganPlan())
    const entry = trace.entries.find((e) => e.method === "switchHands")!
    expect(entry.mulligan).toBeDefined()
    const m = entry.mulligan!
    // 真实引擎一定发生了换牌（toss event 牌）；换出/换入数量相等、无重复循环
    expect(m.removedFromHand.length).toBeGreaterThan(0)
    expect(m.drawnIntoHand.length).toBe(m.removedFromHand.length)
    expect(m.matchesRequested).toBe(true)
    // 与声明一致：chosen.removedDefIds 就是实际换出的 defId 多重集
    expect([...m.removedFromHand].sort()).toEqual([...entry.chosen!.removedDefIds!].sort())
    // 手牌转移闭环（多重集）：换牌前 − 实际换出 + 实际换入 == 换牌后的手牌
    const next = trace.entries[entry.seq + 1]!
    const expected = [...entry.decisionView!.hand]
    for (const defId of m.removedFromHand) {
      const i = expected.indexOf(defId)
      expect(i).toBeGreaterThanOrEqual(0) // 换出的牌必须原本就在手上（不是倒填）
      expected.splice(i, 1)
    }
    expected.push(...m.drawnIntoHand)
    const sortIds = (ids: readonly number[]) => [...ids].sort((a, b) => a - b)
    expect(sortIds(expected)).toEqual(sortIds(next.decisionView!.hand))
  }, 120000)
})

// ── t21 / F1 裁定方案 A：action 条目的 stateSignature 取权威 RPC 状态 ──────────────

/**
 * 从种子起步跑到第一个 action 决策点，返回该时刻的**权威 GameState**。
 *
 * 用途：给 `attachGameContext` 的 `stateProvider` 提供真实引擎状态（`exposeState`
 * 需要结构完整的 `GameState`）。与 `plan-player-io-search.test.ts` 的
 * `reachActionPoint` 同一手法，但只保留 state。
 */
async function reachActionState(seed: number): Promise<GameState | null> {
  const deckA = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
  const deckB = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
  const { initialState } = createSeededInitialState({
    data,
    decks: [deckA, deckB] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  })
  const game = new Game(initialState)
  let captured: GameState | null = null
  const stub = {
    notify: () => {},
    rpc: (request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      const resp = (c: string, v: Record<string, unknown>) => ({
        response: { $case: c as never, value: v as never },
      })
      if (method === "action" && captured === null) {
        const value = request.request?.value as { action?: unknown[] }
        if ((value.action?.length ?? 0) > 0) {
          captured = game.state
          return new Promise(() => {}) // 永不返回：对局悬挂待 GC
        }
      }
      if (method === "chooseActive") {
        const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return Promise.resolve(resp("chooseActive", { activeCharacterId: c[0] ?? 0 }))
      }
      if (method === "rerollDice") return Promise.resolve(resp("rerollDice", { diceToReroll: [] }))
      if (method === "switchHands") return Promise.resolve(resp("switchHands", { removedHandIds: [] }))
      if (method === "selectCard") {
        const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
        return Promise.resolve(resp("selectCard", { selectedDefinitionId: c[0] ?? 0 }))
      }
      return Promise.resolve(resp("action", { chosenActionIndex: 0, usedDice: [] }))
    },
  }
  game.players[0].io = stub as never
  game.players[1].io = stub as never
  void game.start().catch(() => null)
  for (let i = 0; i < 200_000 && captured === null; i++) await new Promise((r) => setImmediate(r))
  try {
    game.terminate()
  } catch {
    /* already terminated */
  }
  return captured
}

/** 建一个可注入权威状态通道 / lean 模式的组合模式 IO。 */
function ioWithProvider(args: { provider?: () => GameState; lean?: boolean }): PlanPlayerIO {
  const io = new PlanPlayerIO({
    side: 0,
    plan: generalComboPlan(),
    single: { plan: singleComboPlan(), label: "hongniu" },
    gameData: data,
    ...(args.lean === true ? { traceSignatures: "lean" as const } : {}),
    trace: {
      planId: generalComboPlan().planId,
      parentPlanId: null,
      side: 0,
      opponentPolicy: "baseline",
      routing: "single:hongniu",
      portfolioId: "pf0000000000",
    },
  })
  if (args.provider !== undefined) io.attachGameContext({ data, stateProvider: args.provider })
  return io
}

const ACTION_CASES: SyntheticCase[] = ["useSkill", "declareEnd", "elementalTuning"]

async function actWithView(io: PlanPlayerIO, view: unknown): Promise<number> {
  io.notify({ state: view } as never)
  const resp = await io.rpc(createRpcRequest("action", { action: ACTION_CASES.map(candidateOf) }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  return resp.response.value.chosenActionIndex
}

describe("t21：action stateSignature 取权威 RPC 状态（F1 方案 A）", () => {
  let authoritative: GameState
  let otherAuthoritative: GameState

  beforeAll(async () => {
    const a = await reachActionState(2024)
    const b = await reachActionState(101)
    if (a === null || b === null) throw new Error("failed to reach an action state")
    authoritative = a
    otherAuthoritative = b
  }, 120000)

  const sigOfState = (state: GameState): string => planStateSignature(exposeState(0, state))

  it("权威状态与 notify 视图不同 ⇒ action 签名取权威状态（不用 latestState 中间态）", async () => {
    const io = ioWithProvider({ provider: () => authoritative })
    // notify 视图故意给一个**不同的**状态（模拟 reroll 边界上 latestState 与权威暂停点不同）
    await actWithView(io, exposeState(0, otherAuthoritative))
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.stateSignature).toBe(sigOfState(authoritative))
    expect(entry.stateSignature).not.toBe(sigOfState(otherAuthoritative))
  }, 120000)

  it("decisionView 仍取最新 notify 视图（latestState 未被覆盖）", async () => {
    const io = ioWithProvider({ provider: () => authoritative })
    await actWithView(io, exposeState(0, otherAuthoritative))
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    const otherDice = otherAuthoritative.players[0]!.dice.map((d) => diceTypeNameOf(d))
    expect(entry.decisionView?.dice).toEqual(otherDice)
    const authDice = authoritative.players[0]!.dice.map((d) => diceTypeNameOf(d))
    if (JSON.stringify(authDice) !== JSON.stringify(otherDice)) {
      expect(entry.decisionView?.dice).not.toEqual(authDice)
    }
  }, 120000)

  it("无 stateProvider ⇒ 保留旧行为（签名仍取 latestState 视图）", async () => {
    const io = ioWithProvider({})
    await actWithView(io, exposeState(0, otherAuthoritative))
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.stateSignature).toBe(sigOfState(otherAuthoritative))
    expect(entry.stateSignature).not.toBe(sigOfState(authoritative))
  }, 120000)

  it("lean 模式写同一来源的 sigHash（与 full 完整签名可互相验证）", async () => {
    const io = ioWithProvider({ provider: () => authoritative, lean: true })
    await actWithView(io, exposeState(0, otherAuthoritative))
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.stateSignature).toBeUndefined()
    expect(entry.sigHash).toBe(sigHashOf(sigOfState(authoritative)))
    expect(entry.sigHash).not.toBe(sigHashOf(sigOfState(otherAuthoritative)))
  }, 120000)

  it("非 action 条目维持旧签名行为（provider 只作用于 action）", async () => {
    const io = ioWithProvider({ provider: () => authoritative })
    io.notify({ state: exposeState(0, otherAuthoritative) } as never)
    const resp = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    if (resp.response?.$case !== "chooseActive") throw new Error("unexpected response")
    const entry = io.getTraceFile().entries.find((e) => e.method === "chooseActive")!
    expect(entry.stateSignature).toBe(sigOfState(otherAuthoritative))
  }, 120000)

  it("执行行为不变：有/无 provider 的选择、规则、fallback、chosen 完全一致，只有签名不同", async () => {
    const withProvider = ioWithProvider({ provider: () => authoritative })
    const chosenWith = await actWithView(withProvider, exposeState(0, otherAuthoritative))
    const withoutProvider = ioWithProvider({})
    const chosenWithout = await actWithView(withoutProvider, exposeState(0, otherAuthoritative))
    expect(chosenWith).toBe(chosenWithout)

    const entryWith = withProvider.getTraceFile().entries.find((e) => e.method === "action")!
    const entryWithout = withoutProvider.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entryWith.matchedRule).toEqual(entryWithout.matchedRule)
    expect(entryWith.fallbackUsed).toBe(entryWithout.fallbackUsed)
    expect(entryWith.fallbackPolicy).toBe(entryWithout.fallbackPolicy)
    expect(entryWith.chosen).toEqual(entryWithout.chosen)
    expect(entryWith.candidateCount).toBe(entryWithout.candidateCount)
    expect(entryWith.decisionView).toEqual(entryWithout.decisionView)
    expect(entryWith.stateSignature).not.toBe(entryWithout.stateSignature)
    const stripSignature = (e: Record<string, unknown>) => {
      const { stateSignature: _signature, sigHash: _hash, ...rest } = e
      return rest
    }
    expect(stripSignature(entryWith as unknown as Record<string, unknown>))
      .toEqual(stripSignature(entryWithout as unknown as Record<string, unknown>))
  }, 120000)

  it("provider 抛错 ⇒ 回退 latestState 签名，且决策不失败", async () => {
    const io = ioWithProvider({
      provider: () => {
        throw new Error("synthetic provider failure")
      },
    })
    const chosen = await actWithView(io, exposeState(0, otherAuthoritative))
    expect(chosen).toBeGreaterThanOrEqual(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.stateSignature).toBe(sigOfState(otherAuthoritative))
  }, 120000)

  it("真实对局：修复后每个 action 签名都能在同局 state log 的暂停点里精确找到", async () => {
    // 这条是 F1 修复的**判据本身**（loader 的对齐规则）：action 签名取权威 RPC 状态后，
    // 它必须等于日志里某个 `canResume && phase==='action'` 暂停点的签名。修复前该断言在
    // reroll 边界上会失败（trace 视图是日志里不存在的中间态）。
    const runner = new SandboxRunner()
    const planIo = new PlanPlayerIO({
      side: 0,
      plan: generalComboPlan(),
      gameData: data,
      trace: {
        planId: generalComboPlan().planId,
        parentPlanId: null,
        side: 0,
        opponentPolicy: "baseline",
      },
    })
    const baselineIo = new PolicyPlayerIO({
      side: 1,
      policy: new BaselinePolicy(),
      searchOptions: { enabled: false },
    })
    const deckA = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
    const deckB = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
    const result = await runner.runOne([deckA, deckB], data, [planIo, baselineIo], {
      captureReplay: true,
      seed: 4210,
    })
    const log = deserializeGameStateLog(
      data,
      result.replayLogJson as Parameters<typeof deserializeGameStateLog>[1],
    )
    const pauseSignatures = new Set(
      log
        .filter((entry) => entry.canResume && entry.state.phase === "action")
        .map((entry) => planStateSignature(exposeState(0, entry.state))),
    )
    const actions = planIo.getTraceFile().entries.filter((e) => e.method === "action")
    expect(actions.length).toBeGreaterThan(0)
    const unmatched = actions.filter((e) => !pauseSignatures.has(e.stateSignature!))
    expect(unmatched.map((e) => e.seq)).toEqual([])
  }, 180000)
})

// ── WP1：V3 显式 opt-in（跨层防截胡 + 分层意图键）────────────────────────────
// 缺省 = 旧行为逐字节不变（同一 fixture 不传开关的那一臂即回归基线）。
describe("WP1 evolutionV3：跨层防截胡 + 分层意图键（显式 opt-in）", () => {
  /** general 带一个活跃意图（局部规则 = useSkill），single 一条**无锚点** floor 规则（调和） */
  const v3Plans = () => {
    const general = {
      ...makePlan({
        planId: "ge0000000001",
        context: { deckCode: DECK0, opponent: { kind: "unknown_deck" } },
        opening: { chooseActive: [], mulligan: [], reroll: [] },
        rules: [{ priority: 50, then: { action_case: "declareEnd" as const }, reason: "general floor" }],
        fallback: { policy: "conservative" as const },
      }),
      version: "GamePlanV2" as const,
      intents: [{
        id: "open",
        entry_priority: 100,
        entry_when: [],
        rules: [{ priority: 1, then: { action_case: "useSkill" as const }, reason: "general 意图：先开技能" }],
        next: [],
      }],
    } as unknown as GamePlanV1
    const single = makePlan({
      planId: "si0000000001",
      context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      rules: [{ priority: 500, then: { action_case: "elementalTuning" as const }, reason: "single 无锚点：调和" }],
      fallback: { policy: "declare_end" as const },
    })
    return { general, single }
  }

  const layeredIo = (evolutionV3: boolean): PlanPlayerIO => {
    const { general, single } = v3Plans()
    return new PlanPlayerIO({
      side: 0,
      plan: general,
      single: { plan: single, label: "hongniu" },
      evolutionV3,
      gameData: data,
      trace: {
        planId: general.planId,
        parentPlanId: null,
        side: 0,
        opponentPolicy: "baseline",
        routing: "single:hongniu",
        portfolioId: "pf0000000000",
      },
    })
  }

  it("缺省：Single 无锚点规则整层前置，抢在 General 活跃意图之前（旧行为基线）", async () => {
    const io = layeredIo(false)
    const chosen = await actOnce(io, ["useSkill", "elementalTuning", "declareEnd"])
    expect(chosen).toBe(1) // elementalTuning
    const trace = io.getTraceFile()
    expect(trace.entries.find((e) => e.method === "action")?.matchedRule).toMatchObject({
      scope: "global", priority: 500, layer: "single", layerLabel: "hongniu",
    })
    expect(trace.summary.perRuleHits).toEqual({ "single:hongniu:global:500": 1 })
  })

  it("V3：General 活跃意图序列不再被 Single 无锚点规则截胡（同一 fixture，仅换开关）", async () => {
    const io = layeredIo(true)
    const chosen = await actOnce(io, ["useSkill", "elementalTuning", "declareEnd"])
    expect(chosen).toBe(0) // useSkill = general 意图局部规则
    const trace = io.getTraceFile()
    expect(trace.entries.find((e) => e.method === "action")?.matchedRule).toMatchObject({
      scope: "global", priority: 1, layer: "general", intentId: "open",
    })
    // 分层意图键（与 collectRuleKeys({ evolutionV3: true }) 同源）
    expect(trace.summary.perRuleHits).toEqual({ "general:intent:open:global:1": 1 })
  })

  it("V3：thenMiss 的意图键同样带归属层前缀；缺省保持无前缀", async () => {
    const { general } = v3Plans()
    // general-only 层化链：意图局部规则先求值，候选里没有 useSkill ⇒ 零命中并落 thenMiss
    const make = (evolutionV3: boolean) => new PlanPlayerIO({
      side: 0,
      layered: true,
      plan: general,
      evolutionV3,
      gameData: data,
      trace: { planId: general.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
    })
    const legacy = make(false)
    await actOnce(legacy, ["elementalTuning", "declareEnd"])
    expect(legacy.getTraceFile().summary.perRuleThenMiss).toEqual({ "intent:open:global:1": 1 })

    const v3 = make(true)
    await actOnce(v3, ["elementalTuning", "declareEnd"])
    expect(v3.getTraceFile().summary.perRuleThenMiss).toEqual({ "general:intent:open:global:1": 1 })
  })

  it("V3：Single 层的意图局部规则键带 single:<label>: 前缀", async () => {
    const single = {
      ...makePlan({
        planId: "si0000000001",
        context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
        opening: { chooseActive: [], mulligan: [], reroll: [] },
        rules: [{ priority: 500, then: { action_case: "declareEnd" as const }, reason: "single floor" }],
        fallback: { policy: "declare_end" as const },
      }),
      version: "GamePlanV2" as const,
      intents: [{
        id: "switch",
        entry_priority: 100,
        entry_when: [],
        rules: [{ priority: 2, then: { action_case: "elementalTuning" as const }, reason: "single 意图" }],
        next: [],
      }],
    } as unknown as GamePlanV1
    const general = makePlan({
      planId: "ge0000000001",
      context: { deckCode: DECK0, opponent: { kind: "unknown_deck" } },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      rules: [{ priority: 50, then: { action_case: "declareEnd" as const }, reason: "general floor" }],
      fallback: { policy: "conservative" as const },
    })
    const io = new PlanPlayerIO({
      side: 0,
      plan: general,
      single: { plan: single, label: "hongniu" },
      evolutionV3: true,
      gameData: data,
      trace: { planId: general.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline", routing: "single:hongniu", portfolioId: "pf0000000000" },
    })
    const chosen = await actOnce(io, ["useSkill", "elementalTuning", "declareEnd"])
    expect(chosen).toBe(1)
    expect(io.getTraceFile().summary.perRuleHits).toEqual({ "single:hongniu:intent:switch:global:2": 1 })
  })

  it("V3：显式 insertBefore 仍精确生效（锚在 General floor 之前）", async () => {
    const { general, single } = v3Plans()
    const anchoredSingle = { ...single, rules: [{ priority: 7, insertBefore: "global:50", then: { action_case: "elementalTuning" as const }, reason: "anchored" }] }
    const io = new PlanPlayerIO({
      side: 0,
      plan: general,
      single: { plan: anchoredSingle, label: "hongniu" },
      evolutionV3: true,
      gameData: data,
      trace: { planId: general.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline", routing: "single:hongniu", portfolioId: "pf0000000000" },
    })
    // general 意图 useSkill 仍先命中（head 未被破坏），锚点规则不抢它
    expect(await actOnce(io, ["useSkill", "elementalTuning", "declareEnd"])).toBe(0)
    expect(io.getTraceFile().summary.perRuleHits).toEqual({ "general:intent:open:global:1": 1 })
  })

  it("mode='independent'：只运行 Single 自包含链，完全不退回 General", async () => {
    const { general } = v3Plans()
    const indepSingle = {
      ...makePlan({
        planId: "si0000000009",
        context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
        opening: { chooseActive: [{ characterDefId: 1104, reason: "independent opener" }], mulligan: [], reroll: [] },
        rules: [{ priority: 500, then: { action_case: "declareEnd" as const }, reason: "independent floor only" }],
        fallback: { policy: "declare_end" as const },
      }),
      version: "GamePlanV2" as const,
      intents: [],
    } as unknown as GamePlanV1
    const io = new PlanPlayerIO({
      side: 0,
      plan: general,
      single: { plan: indepSingle, label: "indep", mode: "independent" },
      evolutionV3: true,
      gameData: data,
      trace: { planId: general.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline", routing: "single:indep", portfolioId: "pf0000000000" },
    })
    // general 的意图（useSkill）与 floor 均不得被执行，只命中 independent Single 的 declareEnd (index 2)
    expect(await actOnce(io, ["useSkill", "elementalTuning", "declareEnd"])).toBe(2)
    expect(io.getTraceFile().summary.perRuleHits).toEqual({ "single:indep:global:500": 1 })
  })
})

describe("Tier 0 reflexRules 执行", () => {
  const reflexPlan = (reflexRules?: DecisionRuleV1[]): GamePlanV1 => ({
    ...makePlan({
      rules: [{ priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "floor" }],
      opening: { chooseActive: [], mulligan: [], reroll: [] },
    }),
    version: "GamePlanV2",
    ...(reflexRules !== undefined ? { reflexRules } : {}),
    intents: [{
      id: "survive_lethal",
      entry_priority: 100,
      entry_when: [],
      rules: [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "intent local" }],
    }],
  } as unknown as GamePlanV1)

  const ioOf = (plan: GamePlanV1): PlanPlayerIO => new PlanPlayerIO({
    side: 0,
    plan,
    layered: true,
    evolutionV3: true,
    gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
  })

  it("survive_lethal 活跃时击倒规则抢占局部规则，保留意图计数并写入同源归因", async () => {
    const io = ioOf(reflexPlan([{ priority: 1, when: [], then: { action_case: "useSkill", kills: true }, reason: "Tier 0 kill" }]))
    io.notify({ state: fakeActionState() } as never)
    const kill = {
      ...candidateOf("useSkill"),
      preview: [{ mutation: { $case: "damage", value: { targetId: 21, value: 10, causeDefeated: true } } }],
    } as unknown as RpcAction
    const response = await io.rpc(createRpcRequest("action", { action: [kill, candidateOf("declareEnd")] }))
    expect(response.response?.$case === "action" && response.response.value.chosenActionIndex).toBe(0)
    const first = io.getTraceFile().entries[0]
    expect(first.matchedRule).toMatchObject({ scope: "reflex", priority: 1, layer: "general" })
    expect(first.intent).toMatchObject({ id: "survive_lethal", actions: 0 })
    expect(io.getTraceFile().summary.perRuleHits).toEqual({ "general:reflex:1": 1 })

    expect(await actOnce(io, ["declareEnd"])).toBe(0)
    const second = io.getTraceFile().entries[1]
    expect(second.matchedRule).toMatchObject({ scope: "global", priority: 10, layer: "general", intentId: "survive_lethal" })
    expect(second.intent).toMatchObject({ id: "survive_lethal", actions: 1 })
    expect(second.thenMiss).toEqual(["general:reflex:1"])
  })

  it("省略与空 reflexRules 的执行 trace 逐字节相同", async () => {
    const omitted = ioOf(reflexPlan())
    const empty = ioOf(reflexPlan([]))
    expect(await actOnce(omitted, ["declareEnd"])).toBe(0)
    expect(await actOnce(empty, ["declareEnd"])).toBe(0)
    expect(JSON.stringify(empty.getTraceFile())).toBe(JSON.stringify(omitted.getTraceFile()))
  })
})

// ── 方向五：cand.exists.* 经 PlanPlayerIO 注入 publicCandidates（handPolicy 之前）──
describe("cand.exists.* 运行时：候选取自引擎 VALID 面且不受 handPolicy 循环污染", () => {
  const candPlan = (entryWhen: unknown): GamePlanV1 => ({
    ...generalComboPlan(),
    version: "GamePlanV2",
    intents: [{
      id: "cand_entry",
      entry_priority: 100,
      entry_when: entryWhen,
      rules: [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "intent local" }],
    }],
    rules: [{ priority: 50, then: { action_case: "declareEnd" }, reason: "global fallback rule" }],
  } as unknown as GamePlanV1)

  const ioOf = (plan: GamePlanV1) => new PlanPlayerIO({
    side: 0, plan, layered: true, evolutionV3: true, gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
  })

  it("entry_when 命中 cand.exists.card.<id>：进入意图（候选面含该 playCard）", async () => {
    const plan = candPlan([{ field: `cand.exists.card.${seqCard}`, op: "==", value: true }])
    const io = ioOf(plan)
    io.notify({ state: { ...fakeActionState(), roundNumber: 3 } } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [seqCandidate("playCard"), seqCandidate("declareEnd")] }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(1)
    expect(io.getTraceFile().entries[0].intent?.id).toBe("cand_entry")
  })

  it("handPolicy 的 latePlayMaxRound 把 playCard 过滤掉后，entry_when 仍按引擎候选求值为真（不被自身过滤反噬）", async () => {
    const plan = {
      ...candPlan([{ field: `cand.exists.card.${seqCard}`, op: "==", value: true }]),
      handPolicy: { latePlayMaxRound: [{ cardDefId: seqCard, round: 0 }] },
    } as unknown as GamePlanV1
    const io = ioOf(plan)
    io.notify({ state: { ...fakeActionState(), roundNumber: 3 } } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [seqCandidate("playCard"), seqCandidate("declareEnd")] }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(1)
    const entry = io.getTraceFile().entries[0]
    // 意图入口已消费引擎候选面（handPolicy 尚未过滤），进入后其局部规则仍执行
    expect(entry.intent?.id).toBe("cand_entry")
  })

  it("引擎候选里没有该技能 ⇒ entry_when 为假，意图不进入", async () => {
    const plan = candPlan([{ field: "cand.exists.skill.9999999", op: "==", value: true }])
    const io = ioOf(plan)
    io.notify({ state: { ...fakeActionState(), roundNumber: 3 } } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [seqCandidate("useSkill"), seqCandidate("declareEnd")] }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(1)
    expect(io.getTraceFile().entries[0].intent?.id ?? null).not.toBe("cand_entry")
  })

  it("未引用 cand.exists.* 的旧计划：trace 不含候选相关新键（逐字节不变基线）", async () => {
    const io = ioOf(candPlan([{ field: "round", op: ">=", value: 1 }]))
    io.notify({ state: { ...fakeActionState(), roundNumber: 3 } } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [seqCandidate("declareEnd")] }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(0)
    const text = JSON.stringify(io.getTraceFile())
    expect(text).not.toContain("publicCandidates")
    expect(text).not.toContain("cand.exists")
  })
})

describe("cand.exists.* opt-in trace 读数（candPredicateReads）", () => {
  const ioOf = (plan: GamePlanV1) => new PlanPlayerIO({
    side: 0, plan, layered: true, evolutionV3: true, gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
  })
  const planWith = (when: unknown) => ({
    ...generalComboPlan(),
    version: "GamePlanV2",
    rules: [{ priority: 10, when, then: { action_case: "declareEnd" }, reason: "cand rule" }],
  } as unknown as GamePlanV1)

  it("引用 cand.exists.* 的计划落 candPredicateReads（evaluated/truthy/notEvaluable 与 byField）", async () => {
    const plan = planWith([{ field: `cand.exists.card.${seqCard}`, op: "==", value: false }])
    const io = ioOf(plan)
    io.notify({ state: { ...fakeActionState(), roundNumber: 3 } } as never)
    await io.rpc(createRpcRequest("action", { action: [seqCandidate("playCard"), seqCandidate("declareEnd")] }))
    const entry = io.getTraceFile().entries[0]
    expect(entry.candPredicateReads?.evaluated).toBe(1)
    // 字段本身为真（该卡牌候选存在），条件 `== false` 才使其不命中
    expect(entry.candPredicateReads?.truthy).toBe(1)
    expect(entry.candPredicateReads?.notEvaluable).toBe(0)
    expect(entry.candPredicateReads?.byField[`cand.exists.card.${seqCard}`]).toEqual({ evaluated: 1, truthy: 1, notEvaluable: 0 })
  })

  it("未引用 cand.exists.* 的旧计划不落 candPredicateReads（trace 形状不变）", async () => {
    const plan = planWith([{ field: "round", op: ">=", value: 1 }])
    const io = ioOf(plan)
    io.notify({ state: { ...fakeActionState(), roundNumber: 3 } } as never)
    await io.rpc(createRpcRequest("action", { action: [seqCandidate("declareEnd")] }))
    expect(io.getTraceFile().entries[0].candPredicateReads).toBeUndefined()
  })
})

// ── 方向一（thenFallbacks）：规则内动作备选链执行语义与归因 ─────────────────────
describe("thenFallbacks：规则内动作备选链执行语义与归因", () => {
  const ioOf = (plan: GamePlanV1) => new PlanPlayerIO({
    side: 0,
    plan,
    gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
  })
  const chainPlan = (rules: DecisionRuleV1[], budget?: GamePlanV1["budget"]): GamePlanV1 => makePlan({
    planId: "thenchain0001",
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
    ...(budget !== undefined ? { budget } : {}),
  })
  const skillCandidate = (validity = ActionValidity.VALID, dice = 0): RpcAction => ({
    ...candidateOf("useSkill"),
    autoSelectedDice: Array.from({ length: dice }, () => PbDiceType.OMNI),
    validity,
  })
  const declareEndCandidate = (): RpcAction => candidateOf("declareEnd")

  it("首选命中：optionIndex=0，optionFailures 为空，规则自身 sets 生效", async () => {
    const plan = chainPlan([{
      priority: 1,
      when: [],
      then: { action_case: "useSkill" },
      sets: ["preferred"],
      thenFallbacks: [{ then: { action_case: "declareEnd" }, sets: ["fallback"] }],
      reason: "首选命中",
    }])
    const io = ioOf(plan)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [skillCandidate(), declareEndCandidate()] }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(0)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.thenChain).toEqual({ optionIndex: 0, totalOptions: 2, optionFailures: [] })
    expect(entry.flagsSet).toEqual(["game:preferred"])
  })

  it("次选恢复：optionIndex=1，不写入首选 sets/setsTurn，只写次选自身 sets/setsTurn", async () => {
    const plan = chainPlan([
      {
        priority: 1,
        when: [{ field: "self.lastActionCase", op: "==", value: "none" }],
        then: { action_case: "useSkill", skill_def_id: 999999 },
        sets: ["parentGame"],
        setsTurn: ["parentTurn"],
        thenFallbacks: [{
          then: { action_case: "declareEnd" },
          sets: ["fallbackGame"],
          setsTurn: ["fallbackTurn"],
          reason: "首选技能不在候选里",
        }],
        reason: "首选失败后次选恢复",
      },
      {
        priority: 2,
        when: [{ field: "plan.flag.parentGame", op: "==", value: true }],
        then: { action_case: "declareEnd" },
        reason: "不应命中（父规则旗标未写）",
      },
      {
        priority: 3,
        when: [{ field: "plan.flag.fallbackGame", op: "==", value: true }],
        then: { action_case: "elementalTuning" },
        reason: "应命中（次选旗标已写）",
      },
    ])
    const io = ioOf(plan)
    io.notify({ state: fakeActionState() } as never)
    const first = await io.rpc(createRpcRequest("action", { action: [skillCandidate(), declareEndCandidate()] }))
    expect(first.response?.$case === "action" && first.response.value.chosenActionIndex).toBe(1)
    const entry1 = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry1.matchedRule).toMatchObject({ scope: "global", priority: 1 })
    expect(entry1.thenChain).toEqual({
      optionIndex: 1,
      totalOptions: 2,
      optionFailures: [{ optionIndex: 0, kind: "availability" }],
    })
    expect(entry1.flagsSet).toEqual(["game:fallbackGame", "turn:fallbackTurn"])
    // 第二拍：父规则旗标未写 ⇒ priority 2 不命中；次选旗标已写 ⇒ priority 3 命中
    io.notify({ state: fakeActionState() } as never)
    const second = await io.rpc(createRpcRequest("action", { action: [declareEndCandidate(), candidateOf("elementalTuning")] }))
    expect(second.response?.$case === "action" && second.response.value.chosenActionIndex).toBe(1)
    expect(io.getTraceFile().entries.at(-1)!.matchedRule).toMatchObject({ scope: "global", priority: 3 })
  })

  it("预算拦截：首选被 budget 硬闸滤掉归因 budget，次选恢复", async () => {
    const plan = chainPlan([
      {
        priority: 1,
        when: [],
        then: { action_case: "useSkill" },
        thenFallbacks: [{ then: { action_case: "declareEnd" } }],
        reason: "首选耗骰被预算拦住",
      },
    ], { perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax: 0 }] })
    const io = ioOf(plan)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [skillCandidate(ActionValidity.VALID, 1), declareEndCandidate()] }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(1)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.thenChain?.optionIndex).toBe(1)
    expect(entry.thenChain?.optionFailures).toEqual([{ optionIndex: 0, kind: "budget" }])
  })

  it("普通未匹配四类归因：constraint / preview-filtered / disabled / availability", async () => {
    const cases: Array<{
      name: string
      preferred: DecisionRuleV1["then"]
      candidates: RpcAction[]
      expected: string
    }> = [
      {
        name: "constraint",
        preferred: { action_case: "useSkill", target: "opponent.benched" },
        candidates: [skillCandidate(), declareEndCandidate()],
        expected: "constraint",
      },
      {
        name: "preview-filtered",
        preferred: { action_case: "useSkill", damage_min: 99 },
        candidates: [skillCandidate(), declareEndCandidate()],
        expected: "preview-filtered",
      },
      {
        name: "disabled",
        preferred: { action_case: "useSkill" },
        candidates: [skillCandidate(ActionValidity.DISABLED), declareEndCandidate()],
        expected: "disabled",
      },
      {
        name: "availability",
        preferred: { action_case: "playCard", card_def_id: deck0.cards[0] },
        candidates: [skillCandidate(), declareEndCandidate()],
        expected: "availability",
      },
    ]
    for (const testCase of cases) {
      const plan = chainPlan([{
        priority: 1,
        when: [],
        then: testCase.preferred,
        thenFallbacks: [{ then: { action_case: "declareEnd" } }],
        reason: `失败归因 ${testCase.name}`,
      }])
      const io = ioOf(plan)
      io.notify({ state: fakeActionState() } as never)
      const resp = await io.rpc(createRpcRequest("action", { action: testCase.candidates }))
      expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex, testCase.name).toBe(1)
      const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
      expect(entry.thenChain?.optionIndex, testCase.name).toBe(1)
      expect(entry.thenChain?.optionFailures, testCase.name).toEqual([{ optionIndex: 0, kind: testCase.expected }])
    }
  })

  it("整链失败：按父规则键记 thenMiss，并落 thenChainMisses（逐项原因保留）", async () => {
    const plan = chainPlan([
      {
        priority: 1,
        when: [],
        then: { action_case: "playCard", card_def_id: deck0.cards[0] },
        thenFallbacks: [{ then: { action_case: "useSkill", skill_def_id: 999999 } }],
        reason: "整链失败",
      },
      { priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "后续命中" },
    ])
    const io = ioOf(plan)
    io.notify({ state: fakeActionState() } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [skillCandidate(), declareEndCandidate()] }))
    expect(resp.response?.$case === "action" && resp.response.value.chosenActionIndex).toBe(1)
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry.matchedRule).toMatchObject({ scope: "global", priority: 2 })
    expect(entry.thenMiss).toContain("global:1")
    expect(entry.thenChainMisses).toEqual([{
      ruleKey: "global:1",
      totalOptions: 2,
      optionFailures: [
        { optionIndex: 0, kind: "availability" },
        { optionIndex: 1, kind: "availability" },
      ],
    }])
  })

  it("未声明 thenFallbacks 的旧计划条目不含 thenChain / thenChainMisses（形状逐字节不变）", async () => {
    const plan = chainPlan([{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "旧规则" }])
    const io = ioOf(plan)
    io.notify({ state: fakeActionState() } as never)
    await io.rpc(createRpcRequest("action", { action: [declareEndCandidate()] }))
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    expect(entry).not.toHaveProperty("thenChain")
    expect(entry).not.toHaveProperty("thenChainMisses")
  })
})
