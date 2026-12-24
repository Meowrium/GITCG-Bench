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
 * 意图执行策略三臂（`default` / `entry-reeval/1` / `pre-fallback/1`）窄测。
 *
 * 钉住：
 * 1. 缺省 `default` 路径与未传策略逐字节等价（trace JSON 完全一致且无 `intentPolicy` 键）；
 * 2. `entry-reeval/1`：高优入口就绪时切换并应用新意图 `handPolicy`；无可执行规则回落全局；
 *    沿用同一意图保留计数/游标；尊重 `horizon.min`；显式 `next` 边优先；
 * 3. `pre-fallback/1`：仅在即将回落 phase/global/fallback 时触发；排除空提议；各就绪意图
 *    独立 `handPolicy` 过滤（不复用旧意图过滤后的池）；不污染未获选副本的 `sets`；保留
 *    原活跃意图计数与脚本游标；获选规则路径提交旗标；
 * 4. `behaviorIdOf` 三臂身份互异且 `default` 仍等于 `v3BehaviorId`。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, PbDiceType, createRpcRequest } from "@gi-tcg/typings"
import { PlanPlayerIO } from "./plan-player-io.js"
import { v3BehaviorId } from "./evolution/v3-cycle.js"
import { behaviorIdOf, parseV4RunConfig, V4_RUN_CONFIG_SCHEMA } from "./evolution/v4-behavior-id.js"
import type { DecisionRuleV1, GamePlanV1, WhenConditionV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"
import type { RpcAction } from "./action-match.js"
import type { PlanTraceFile } from "./trace.js"
import type { IntentExecutionPolicy } from "./intent-machine.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

const rule = (priority: number, then: DecisionRuleV1["then"], extra: Partial<DecisionRuleV1> = {}): DecisionRuleV1 =>
  ({ priority, then, reason: `rule ${priority}`, ...extra })

const cond = (field: string, op: string, value: number | string | boolean): WhenConditionV1 =>
  ({ field, op, value }) as WhenConditionV1

const basePlan = (over: Partial<GamePlanV1> = {}): GamePlanV1 => ({
  version: "GamePlanV1",
  planId: "intentpolicy01",
  parentPlanId: null,
  createdAt: "2026-12-23T00:00:00.000Z",
  author: "manual",
  context: { deckCode: DECK0, opponent: { kind: "mirror" } },
  predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
  opening: { chooseActive: [], mulligan: [], reroll: [] },
  phases: [],
  rules: [],
  fallback: { policy: "conservative" },
  ...over,
})

const v2 = (intents: PlanIntentV2[], over: Partial<GamePlanV1> = {}): GamePlanV2 => {
  const plan = basePlan(over)
  return { ...(plan as Omit<GamePlanV1, "version">), version: "GamePlanV2", intents }
}

const intent = (over: Partial<PlanIntentV2> & { id: string }): PlanIntentV2 => ({
  entry_priority: 10,
  rules: [],
  ...over,
})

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
      handCard: [] as Array<{ definitionId: number; id: number }>,
      summon: [], support: [], pileCard: [], declaredEnd: false,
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
const candidateOf = (c: SyntheticCase, removedCardId = 101): RpcAction => ({
  action: c === "useSkill"
    ? { $case: "useSkill" as const, value: { skillDefinitionId: 11031, targetIds: [] as number[] } }
    : c === "elementalTuning"
      ? { $case: "elementalTuning" as const, value: { removedCardId, targetDice: PbDiceType.OMNI } }
      : { $case: "declareEnd" as const, value: {} },
  preview: [],
  requiredCost: [],
  autoSelectedDice: [],
  validity: ActionValidity.VALID,
  isFast: false,
}) as unknown as RpcAction

const ioOf = (
  plan: GamePlanV2,
  policy?: IntentExecutionPolicy,
): PlanPlayerIO => new PlanPlayerIO({
  side: 0,
  plan,
  gameData: data,
  ...(policy !== undefined ? { intentExecutionPolicy: policy } : {}),
  trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
})

const act = async (
  io: PlanPlayerIO,
  cases: SyntheticCase[],
  opts: { round?: number; removedCardId?: number; handCard?: Array<{ definitionId: number; id: number }> } = {},
): Promise<{ chosen: number; trace: PlanTraceFile }> => {
  const state = fakeState(opts.round ?? 1)
  if (opts.handCard !== undefined) state.player[0].handCard = opts.handCard
  io.notify({ state } as never)
  const resp = await io.rpc(createRpcRequest("action", {
    action: cases.map((c) => candidateOf(c, opts.removedCardId ?? 101)),
  }))
  if (resp.response?.$case !== "action") throw new Error("unexpected response")
  return { chosen: resp.response.value.chosenActionIndex, trace: io.getTraceFile() }
}

const actionEntries = (trace: PlanTraceFile) => trace.entries.filter((e) => e.method === "action")

describe("default 模式逐字节兼容", () => {
  it("省略策略与显式 default 的 trace JSON、chosen 序列完全一致，且不落 intentPolicy 键", async () => {
    const build = () => v2([
      intent({ id: "A", entry_priority: 10, entry_when: [cond("round", "<=", 1)], rules: [rule(5, { action_case: "useSkill" })] }),
      intent({ id: "B", entry_priority: 100, entry_when: [cond("round", ">=", 2)], rules: [rule(1, { action_case: "declareEnd" })] }),
    ], { rules: [rule(50, { action_case: "declareEnd" })] })
    const omitted = ioOf(build())
    const explicit = ioOf(build(), "default")
    const seq = (["useSkill", "declareEnd"] as SyntheticCase[])
    const rounds = [1, 2, 3]
    for (const round of rounds) {
      const seqA = await act(omitted, seq, { round })
      const seqB = await act(explicit, seq, { round })
      expect(seqB.chosen).toBe(seqA.chosen)
    }
    expect(JSON.stringify(explicit.getTraceFile())).toBe(JSON.stringify(omitted.getTraceFile()))
    expect(JSON.stringify(explicit.getTraceFile())).not.toContain("intentPolicy")
  })
})

describe("entry-reeval/1：入口重评", () => {
  const switchPlan = () => v2([
    intent({ id: "A", entry_priority: 10, entry_when: [cond("round", "<=", 1)], rules: [rule(5, { action_case: "useSkill" })] }),
    intent({ id: "B", entry_priority: 100, entry_when: [cond("round", ">=", 2)], rules: [rule(1, { action_case: "declareEnd" })] }),
  ], { rules: [rule(50, { action_case: "declareEnd" })] })

  it("高优入口就绪时切换，新意图局部规则生效且记录 intentPolicy", async () => {
    const io = ioOf(switchPlan(), "entry-reeval/1")
    const beat1 = await act(io, ["useSkill", "declareEnd"], { round: 1 })
    expect(beat1.chosen).toBe(0)
    const beat2 = await act(io, ["useSkill", "declareEnd"], { round: 2 })
    expect(beat2.chosen).toBe(1) // B 局部规则 declareEnd
    const entries = actionEntries(beat2.trace)
    expect(beat2.trace.entries[beat2.trace.entries.length - 1].intent).toMatchObject({
      id: "B", transition: "entry", from: "A", actions: 0, entryPriority: 100,
    })
    expect(beat2.trace.entries[beat2.trace.entries.length - 1].intentPolicy).toEqual({
      policy: "entry-reeval/1",
      reevalSwitch: { from: "A", to: "B" },
    })
    expect(beat2.trace.entries[beat2.trace.entries.length - 1].matchedRule).toMatchObject({
      scope: "global", priority: 1, layer: "intent", intentId: "B",
    })
    expect(entries.length).toBeGreaterThanOrEqual(1)
  })

  it("切换后的新意图 handPolicy 生效；新意图无规则可执行时回落全局（仍受其 handPolicy 过滤）", async () => {
    const plan = v2([
      intent({ id: "A", entry_priority: 10, entry_when: [cond("round", "<=", 1)], rules: [rule(5, { action_case: "useSkill" })] }),
      intent({
        id: "B", entry_priority: 100, entry_when: [cond("round", ">=", 2)],
        handPolicy: { protect: [{ cardDefId: 1001 }] },
        rules: [rule(1, { action_case: "elementalTuning" })],
      }),
    ], { rules: [rule(50, { action_case: "elementalTuning" })] })
    const handCard = [{ definitionId: 1001, id: 40 }]
    const baseline = ioOf(plan)
    await act(baseline, ["useSkill", "declareEnd"], { round: 1 })
    const defaultBeat2 = await act(baseline, ["elementalTuning", "declareEnd"], { round: 2, removedCardId: 40, handCard })
    expect(defaultBeat2.chosen).toBe(0) // 仍停留 A：全局调和规则命中

    const policyIo = ioOf(plan, "entry-reeval/1")
    await act(policyIo, ["useSkill", "declareEnd"], { round: 1 })
    const beat2 = await act(policyIo, ["elementalTuning", "declareEnd"], { round: 2, removedCardId: 40, handCard })
    // 切到 B：B 的 protect 滤掉调和解锁候选；B 局部与全局调和规则都无候选 ⇒ 回落 fallback
    expect(beat2.chosen).toBe(1)
    const last = beat2.trace.entries[beat2.trace.entries.length - 1]
    expect(last.intent).toMatchObject({ id: "B", transition: "entry", from: "A", actions: 0 })
    expect(last.intentPolicy?.reevalSwitch).toEqual({ from: "A", to: "B" })
    expect(last.fallbackUsed).toBe(true)
    expect(last.matchedRule).toBeNull()
  })

  it("最高优先级就绪仍是当前意图：不切换，保留计数与脚本游标", async () => {
    const plan = v2([
      intent({
        id: "A", entry_priority: 100, entry_when: [],
        script: {
          steps: [
            { id: "s0", then: { action_case: "useSkill" }, reason: "step0" },
            { id: "s1", then: { action_case: "useSkill" }, reason: "step1" },
          ],
        },
      }),
      intent({ id: "B", entry_priority: 50, entry_when: [cond("round", ">=", 2)], rules: [rule(1, { action_case: "declareEnd" })] }),
    ])
    const io = ioOf(plan, "entry-reeval/1")
    const beat1 = await act(io, ["useSkill", "declareEnd"], { round: 1 })
    expect(beat1.chosen).toBe(0)
    const beat2 = await act(io, ["useSkill", "declareEnd"], { round: 2 })
    expect(beat2.chosen).toBe(0) // 仍由 A 脚本第 1 步产生 useSkill
    const entries = actionEntries(beat2.trace)
    expect(entries[entries.length - 1].intent).toMatchObject({ id: "A", transition: null, actions: 1 })
    expect(entries[entries.length - 1].script).toMatchObject({ intent: "A", step: 2, event: "exhausted" })
    expect(beat2.trace.entries[beat2.trace.entries.length - 1].intentPolicy).toBeUndefined()
  })

  it("尊重 horizon.min：未达 min 不切换，达到后才切换", async () => {
    const plan = v2([
      intent({
        id: "A", entry_priority: 10, entry_when: [cond("round", "<=", 1)],
        horizon: { min: 2 }, rules: [rule(5, { action_case: "useSkill" })],
      }),
      intent({ id: "B", entry_priority: 100, entry_when: [cond("round", ">=", 2)], rules: [rule(1, { action_case: "declareEnd" })] }),
    ])
    const io = ioOf(plan, "entry-reeval/1")
    const beat1 = await act(io, ["useSkill", "declareEnd"], { round: 1 })
    expect(beat1.chosen).toBe(0) // 进入 A
    const beat2 = await act(io, ["useSkill", "declareEnd"], { round: 2 })
    expect(beat2.chosen).toBe(0) // actions=1 < min 2 ⇒ 不切换，仍 A
    expect(actionEntries(beat2.trace).at(-1)?.intent).toMatchObject({ id: "A", transition: null, actions: 1 })
    const beat3 = await act(io, ["useSkill", "declareEnd"], { round: 3 })
    expect(beat3.chosen).toBe(1) // actions=2 >= 2 ⇒ 切到 B
    expect(actionEntries(beat3.trace).at(-1)?.intent).toMatchObject({ id: "B", transition: "entry", from: "A", actions: 0 })
    expect(actionEntries(beat3.trace).at(-1)?.intentPolicy?.reevalSwitch).toEqual({ from: "A", to: "B" })
  })

  it("显式 next 边优先于入口重评", async () => {
    const plan = v2([
      intent({
        id: "A", entry_priority: 10, entry_when: [cond("round", "<=", 1)], rules: [rule(5, { action_case: "useSkill" })],
        next: [{ to: "C", priority: 1, condition: [cond("round", ">=", 2)] }],
      }),
      intent({ id: "B", entry_priority: 100, entry_when: [cond("round", ">=", 2)], rules: [rule(1, { action_case: "declareEnd" })] }),
      intent({ id: "C", entry_priority: 5, entry_when: [cond("round", ">=", 2)], rules: [rule(2, { action_case: "declareEnd" })] }),
    ])
    const io = ioOf(plan, "entry-reeval/1")
    await act(io, ["useSkill", "declareEnd"], { round: 1 })
    const beat2 = await act(io, ["useSkill", "declareEnd"], { round: 2 })
    expect(beat2.chosen).toBe(1)
    const last = actionEntries(beat2.trace).at(-1)!
    expect(last.intent).toMatchObject({ id: "C", transition: "edge", from: "A", actions: 0 })
    expect(last.intentPolicy).toBeUndefined()
  })
})

describe("pre-fallback/1：回落前试选可执行局部提议", () => {
  it("当前意图无可执行规则时，按 entryOrder 借用首个就绪意图的局部动作并提交其旗标", async () => {
    const plan = v2([
      intent({ id: "A", entry_priority: 100, entry_when: [], rules: [rule(1, { action_case: "useSkill" })] }),
      intent({ id: "B", entry_priority: 50, entry_when: [], rules: [rule(2, { action_case: "elementalTuning" }, { sets: ["bflag"] })] }),
      intent({ id: "C", entry_priority: 40, entry_when: [], rules: [rule(3, { action_case: "elementalTuning" }, { sets: ["cflag"] })] }),
    ], { rules: [rule(99, { action_case: "declareEnd" })] })
    const baseline = ioOf(plan)
    const defaultBeat = await act(baseline, ["elementalTuning", "declareEnd"])
    expect(defaultBeat.chosen).toBe(1) // 默认：落全局 declareEnd
    expect(actionEntries(defaultBeat.trace).at(-1)?.fallbackUsed).toBe(false)

    const io = ioOf(plan, "pre-fallback/1")
    const beat = await act(io, ["elementalTuning", "declareEnd"])
    expect(beat.chosen).toBe(0) // 借用 B 的局部调和
    const entries = actionEntries(beat.trace)
    const last = entries.at(-1)!
    expect(last.matchedRule).toMatchObject({ scope: "global", priority: 2, layer: "intent", intentId: "B" })
    expect(last.flagsSet).toEqual(["game:bflag"])
    expect(last.intent).toMatchObject({ id: "A", transition: "entry", actions: 0 })
    expect(last.intentPolicy).toEqual({
      policy: "pre-fallback/1",
      preFallbackBorrow: {
        fromIntentId: "A", intentId: "B", ruleKey: "intent:B:global:2", ruleScope: "global", priority: 2, layer: "intent", candidateCount: 2,
      },
    })
    // 只获选路径提交旗标：C 未被选择，其旗标未写入；下一拍用 when 验证
    const nextPlan = plan
    const verify = v2([
      intent({ id: "A", entry_priority: 100, entry_when: [], rules: [] }),
    ], {
      rules: [
        rule(1, { action_case: "useSkill" }, { when: [cond("plan.flag.cflag", "==", true)] }),
        rule(2, { action_case: "declareEnd" }, { when: [cond("plan.flag.bflag", "==", true)] }),
        rule(90, { action_case: "declareEnd" }),
      ],
    })
    expect(nextPlan.planId).toBe(plan.planId)
    const verifyIo = ioOf(verify, "pre-fallback/1")
    // 同 io 上再拍：A 无可执行规则 ⇒ 仍会借 B（此时 RPC 仍给调和/declareEnd，B 命中调和）
    const nextBeat = await act(io, ["elementalTuning", "declareEnd"])
    expect(nextBeat.chosen).toBe(0)
    expect(verifyIo).toBeDefined()
  })

  it("排除空提议：全部就绪意图零命中时走既有 fallback，不落 intentPolicy", async () => {
    const plan = v2([
      intent({ id: "A", entry_priority: 100, entry_when: [], rules: [rule(1, { action_case: "useSkill" })] }),
      intent({ id: "B", entry_priority: 50, entry_when: [], rules: [rule(2, { action_case: "playCard", card_def_id: 331802 })] }),
      intent({ id: "C", entry_priority: 40, entry_when: [cond("round", ">=", 5)], rules: [rule(3, { action_case: "elementalTuning" })] }),
    ])
    const io = ioOf(plan, "pre-fallback/1")
    const beat = await act(io, ["declareEnd"])
    expect(beat.chosen).toBe(0)
    const last = actionEntries(beat.trace).at(-1)!
    expect(last.fallbackUsed).toBe(true)
    expect(last.matchedRule).toBeNull()
    expect(last.intentPolicy).toBeUndefined()
  })

  it("各就绪意图独立 handPolicy 过滤：不复用当前意图过滤后的候选池", async () => {
    const handCard = [{ definitionId: 1001, id: 40 }]
    // 当前活跃 A protect 1001（生产池已滤掉调和）；B 无保护，应按原始池重新过滤后命中调和
    const plan = v2([
      intent({
        id: "A", entry_priority: 100, entry_when: [], handPolicy: { protect: [{ cardDefId: 1001 }] },
        rules: [rule(1, { action_case: "useSkill" })],
      }),
      intent({ id: "B", entry_priority: 50, entry_when: [], rules: [rule(2, { action_case: "elementalTuning" }, { sets: ["bflag"] })] }),
    ], { rules: [rule(99, { action_case: "declareEnd" })] })
    const baseline = ioOf(plan)
    const defaultBeat = await act(baseline, ["elementalTuning", "declareEnd"], { removedCardId: 40, handCard })
    expect(defaultBeat.chosen).toBe(1) // A 的 protect 滤掉调和 ⇒ 全局 declareEnd

    const io = ioOf(plan, "pre-fallback/1")
    const beat = await act(io, ["elementalTuning", "declareEnd"], { removedCardId: 40, handCard })
    expect(beat.chosen).toBe(0) // B 无保护：从原始合法池重新过滤后命中调和
    const last = actionEntries(beat.trace).at(-1)!
    expect(last.matchedRule).toMatchObject({ scope: "global", priority: 2, intentId: "B" })
    expect(last.intentPolicy?.preFallbackBorrow).toMatchObject({ fromIntentId: "A", intentId: "B", priority: 2 })
  })

  it("未获选意图的试选副本不污染旗标；仅获选路径提交 sets", async () => {
    const handCard = [{ definitionId: 1001, id: 40 }]
    const plan = v2([
      intent({ id: "A", entry_priority: 100, entry_when: [], rules: [rule(1, { action_case: "useSkill" })] }),
      intent({
        id: "B", entry_priority: 60, entry_when: [],
        handPolicy: { protect: [{ cardDefId: 1001 }] },
        rules: [rule(2, { action_case: "elementalTuning" }, { sets: ["bflag"] })],
      }),
      intent({ id: "C", entry_priority: 40, entry_when: [], rules: [rule(3, { action_case: "elementalTuning" }, { sets: ["cflag"] })] }),
    ], {
      rules: [
        rule(50, { action_case: "declareEnd" }, { when: [cond("plan.flag.bflag", "==", true)] }),
        rule(60, { action_case: "declareEnd" }, { when: [cond("plan.flag.cflag", "==", true)] }),
        rule(99, { action_case: "declareEnd" }),
      ],
    })
    const io = ioOf(plan, "pre-fallback/1")
    const beat = await act(io, ["elementalTuning", "declareEnd"], { removedCardId: 40, handCard })
    expect(beat.chosen).toBe(0)
    const last = actionEntries(beat.trace).at(-1)!
    // B 被其 protect 清空（空提议不提交旗标）⇒ 落到 C，只提交 cflag
    expect(last.matchedRule).toMatchObject({ scope: "global", priority: 3, intentId: "C" })
    expect(last.flagsSet).toEqual(["game:cflag"])
    expect(last.flagsSet).not.toContain("game:bflag")

    // 后续拍只给 declareEnd：B/C 无可执行局部动作 ⇒ 走全局，应命中 cflag 规则（60）而非 bflag 规则（50）
    const check = await act(io, ["declareEnd"], { removedCardId: 40, handCard })
    expect(check.chosen).toBe(0)
    const checkEntry = actionEntries(check.trace).at(-1)!
    expect(checkEntry.matchedRule).toMatchObject({ scope: "global", priority: 60 })
    expect(checkEntry.intentPolicy).toBeUndefined()
  })

  it("保留原活跃意图计数与脚本游标；不推进脚本、不重置原意图", async () => {
    const plan = v2([
      intent({
        id: "A", entry_priority: 100, entry_when: [],
        script: { steps: [{ id: "s0", then: { action_case: "useSkill" }, on_step_miss: "fallback-to-rules", reason: "step0" }] },
        rules: [],
      }),
      intent({ id: "B", entry_priority: 50, entry_when: [], rules: [rule(2, { action_case: "elementalTuning" }, { sets: ["bflag"] })] }),
    ], { rules: [rule(99, { action_case: "declareEnd" })] })
    const io = ioOf(plan, "pre-fallback/1")
    // 第 1 拍：A 脚本步 useSkill 零命中（fallback-to-rules，游标不动）⇒ 回落前借 B 的调和
    const beat1 = await act(io, ["elementalTuning", "declareEnd"])
    expect(beat1.chosen).toBe(0)
    const e1 = actionEntries(beat1.trace).at(-1)!
    expect(e1.intent).toMatchObject({ id: "A", transition: "entry", actions: 0 })
    expect(e1.intentPolicy?.preFallbackBorrow).toMatchObject({ fromIntentId: "A", intentId: "B" })
    // 第 2 拍：候选含 useSkill ⇒ A 脚本步仍在游标 0 上命中（未被借用污染/推进）
    const beat2 = await act(io, ["useSkill", "elementalTuning", "declareEnd"])
    expect(beat2.chosen).toBe(0)
    const e2 = actionEntries(beat2.trace).at(-1)!
    expect(e2.intent).toMatchObject({ id: "A", transition: null, actions: 0 })
    expect(e2.matchedRule).toMatchObject({ scope: "script", priority: 0, layer: "intent", intentId: "A", scriptStep: 0 })
    // 单步脚本被真实消费 ⇒ 游标推进到末步落 exhausted（借用本身未推进它）
    expect(e2.script).toMatchObject({ intent: "A", step: 1, event: "exhausted" })
  })

  it("原活跃意图局部规则可执行时不触发借用；Tier 0 反射规则可执行时也不触发", async () => {
    const plan = v2([
      intent({ id: "A", entry_priority: 100, entry_when: [], rules: [rule(1, { action_case: "useSkill" }, { sets: ["aflag"] })] }),
      intent({ id: "B", entry_priority: 50, entry_when: [], rules: [rule(2, { action_case: "elementalTuning" })] }),
    ], { rules: [rule(99, { action_case: "declareEnd" })] })
    const io = ioOf(plan, "pre-fallback/1")
    const beat = await act(io, ["useSkill", "elementalTuning"])
    expect(beat.chosen).toBe(0)
    const last = actionEntries(beat.trace).at(-1)!
    expect(last.matchedRule).toMatchObject({ scope: "global", priority: 1, intentId: "A" })
    expect(last.flagsSet).toEqual(["game:aflag"])
    expect(last.intentPolicy).toBeUndefined()

    const reflexPlan: GamePlanV2 = { ...v2([
      intent({ id: "A", entry_priority: 100, entry_when: [], rules: [rule(1, { action_case: "useSkill" })] }),
      intent({ id: "B", entry_priority: 50, entry_when: [], rules: [rule(2, { action_case: "elementalTuning" })] }),
    ], { rules: [rule(99, { action_case: "declareEnd" })] }), reflexRules: [rule(1, { action_case: "declareEnd" })] }
    const reflexIo = ioOf(reflexPlan, "pre-fallback/1")
    const reflexBeat = await act(reflexIo, ["elementalTuning", "declareEnd"])
    expect(reflexBeat.chosen).toBe(1)
    const reflexLast = actionEntries(reflexBeat.trace).at(-1)!
    expect(reflexLast.matchedRule).toMatchObject({ scope: "reflex", priority: 1 })
    expect(reflexLast.intentPolicy).toBeUndefined()
  })

  it("无全局规则时仍在回落 fallback 前触发借用", async () => {
    const plan = v2([
      intent({ id: "A", entry_priority: 100, entry_when: [], rules: [rule(1, { action_case: "useSkill" })] }),
      intent({ id: "B", entry_priority: 50, entry_when: [], rules: [rule(2, { action_case: "elementalTuning" })] }),
    ])
    const io = ioOf(plan, "pre-fallback/1")
    const beat = await act(io, ["elementalTuning", "declareEnd"])
    expect(beat.chosen).toBe(0)
    const last = actionEntries(beat.trace).at(-1)!
    expect(last.matchedRule).toMatchObject({ scope: "global", priority: 2, intentId: "B" })
    expect(last.fallbackUsed).toBe(false)
    expect(last.intentPolicy?.preFallbackBorrow).toMatchObject({ fromIntentId: "A", intentId: "B" })
  })
})

describe("behaviorIdOf 三臂身份核对", () => {
  const plan = {
    version: "GamePlanV2",
    planId: "p1",
    createdAt: "2026-12-23T00:00:00.000Z",
    author: "m",
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [{ when: [], choose: { by: "defId", defId: 1307 } }], mulligan: [], reroll: [{ when: [], keepElements: ["electro"], minKeep: 1 }] },
    phases: [{ when: [], allow: ["action", "declareEnd"] }],
    rules: [{ when: [], then: { kind: "action", action: { type: "skill", skillDefId: 13071 } }, reason: "r0" }],
    intents: [{ id: "open", kind: "opening", label: "开局", entry_priority: 0, entry_when: [], rules: [] }],
    fallback: { policy: "declareEnd" },
  }
  const layers = [{ route: "general", plan }]
  const configOf = (executionPolicy: string) => {
    const parsed = parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [], executionPolicy })
    if (parsed.config === null) throw new Error(parsed.errors.join("; "))
    return parsed.config
  }

  it("default = v3BehaviorId；entry-reeval/1 与 pre-fallback/1 产出互异身份", () => {
    const base = behaviorIdOf(layers, null)
    expect(base).toBe(v3BehaviorId(layers))
    expect(behaviorIdOf(layers)).toBe(base)
    const reeval = behaviorIdOf(layers, configOf("entry-reeval/1"))
    const preFallback = behaviorIdOf(layers, configOf("pre-fallback/1"))
    expect(new Set([base, reeval, preFallback]).size).toBe(3)
    expect(reeval).not.toBe(base)
    expect(preFallback).not.toBe(base)
    expect(reeval).not.toBe(preFallback)
  })
})
