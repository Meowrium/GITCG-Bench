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
 * RandomPlayerIO 验收：
 * 1. 同 seed 决策序列逐字节可复现；不同 seed 序列不同；
 * 2. 各 rpc 方法的响应形状能通过 core 的 verifyRpcResponse；
 * 3. 均匀性（粗糙探针）：action 在合法候选上的命中分布不退化、reroll 每颗骰 p≈0.5；
 * 4. 全对局确定性：同 engine seed + 同 random seed → 同 winner/rounds。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, type DeckConfig, type PlayerIO } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  ActionValidity,
  PbDiceType,
  createRpcRequest,
  type Action,
  type Notification,
  type RpcRequest,
} from "@gi-tcg/typings"
import { SandboxRunner } from "../../sandbox/runner.js"
import { PolicyPlayerIO } from "./policy-player-io.js"
import { BaselinePolicy } from "../policy/baseline-policy.js"
import { RandomPlayerIO, mulberry32 } from "./random-player-io.js"

/**
 * 引擎侧响应的**必要字段**校验（core/src/io.ts 的 verifyRpcResponse 同口径）：
 * - action: chosenActionIndex:number + usedDice:number[]
 * - chooseActive: activeCharacterId:number
 * - rerollDice: diceToReroll:number[]
 * - selectCard: selectedDefinitionId:number
 * - switchHands: removedHandIds:number[]
 *
 * 为何在测试内重述：core 的 verifyRpcResponse 不在 `@gi-tcg/core` 公共出口
 * （index.ts 只导出 exposeState 等），跨包直接 import core 源会把 core 的
 * 编译单元拖进本包 tsc program（连带其既有诊断）。此处逐字段复刻同一契约，
 * 并在下方断言里同时核对具体取值（如 usedDice === 抽中候选的 autoSelectedDice）。
 */
function verifyRpcResponseShape(method: string, value: Record<string, unknown>): void {
  const requireNumber = (key: string) => {
    if (typeof value[key] !== "number") throw new Error(`Invalid response of ${method}: no ${key}`)
  }
  const requireNumberArray = (key: string) => {
    const v = value[key]
    if (!Array.isArray(v) || v.some((x) => typeof x !== "number")) {
      throw new Error(`Invalid response of ${method}: no ${key}`)
    }
  }
  switch (method) {
    case "action":
      requireNumber("chosenActionIndex")
      requireNumberArray("usedDice")
      break
    case "chooseActive":
      requireNumber("activeCharacterId")
      break
    case "rerollDice":
      requireNumberArray("diceToReroll")
      break
    case "selectCard":
      requireNumber("selectedDefinitionId")
      break
    case "switchHands":
      requireNumberArray("removedHandIds")
      break
    default:
      throw new Error(`Unknown method: ${method}`)
  }
}

const verifyRpcResponse = (method: string, value: unknown) => {
  verifyRpcResponseShape(method, value as Record<string, unknown>)
}

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

type SyntheticCase = "useSkill" | "playCard" | "switchActive" | "elementalTuning" | "declareEnd"
/** 非 VALID 的干扰项用 DISABLED（typings 的 ActionValidity 无 INVALID 成员） */
const NOT_VALID = ActionValidity.DISABLED

const candidateOf = (c: SyntheticCase, validity = ActionValidity.VALID): Action => ({
  action: c === "useSkill"
    ? {
        $case: "useSkill",
        value: { skillDefinitionId: 11031, targetIds: [], mainDamageTargetId: undefined },
      }
    : c === "playCard"
      ? {
          $case: "playCard",
          value: { cardId: 101, cardDefinitionId: 332001, targetIds: [], willBeEffectless: false },
        }
      : c === "switchActive"
        ? {
            $case: "switchActive",
            value: { characterId: 12, characterDefinitionId: deck0.characters[1]! },
          }
        : c === "elementalTuning"
          ? {
              $case: "elementalTuning",
              value: { removedCardId: 101, targetDice: PbDiceType.OMNI },
            }
          : { $case: "declareEnd", value: {} },
  preview: [],
  requiredCost: [],
  autoSelectedDice: c === "useSkill" ? [PbDiceType.CRYO] : [],
  validity,
  isFast: false,
})

/** 合成 action rpc（含若干非 VALID 干扰项） */
function actionRequest(): RpcRequest {
  const cases: SyntheticCase[] = ["useSkill", "playCard", "switchActive", "elementalTuning", "declareEnd"]
  return createRpcRequest("action", {
    action: [
      candidateOf(cases[0]!, NOT_VALID),
      ...cases.map((c) => candidateOf(c)),
    ],
  })
}

const fakeState = (diceCount = 8): Notification["state"] => ({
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
      dice: [1, 2, 3, 4, 5, 6, 7, 8].slice(0, diceCount),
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
}) as never

/** 固定请求序列（每步带假 state）→ 响应 JSON 序列 */
async function decisionSequence(seed: number, steps = 24): Promise<string> {
  const io = new RandomPlayerIO({ side: 0, seed })
  const out: unknown[] = []
  for (let i = 0; i < steps; i++) {
    io.notify({ state: fakeState() } as never)
    out.push(await io.rpc(actionRequest()))
    out.push(await io.rpc(createRpcRequest("rerollDice", {})))
    out.push(await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] })))
    out.push(await io.rpc(createRpcRequest("switchHands", {
      handCardDefinitionIds: [101, 102, 103, 104],
      handCardEntityIds: [201, 202, 203, 204],
    })))
    out.push(await io.rpc(createRpcRequest("selectCard", { candidateDefinitionIds: [101, 102, 103] })))
  }
  return JSON.stringify(out)
}

describe("RandomPlayerIO 确定性", () => {
  it("同 seed + 同请求序列 → 逐字节一致的决策序列", async () => {
    const a = await decisionSequence(123456)
    const b = await decisionSequence(123456)
    expect(a).toBe(b)
  })

  it("不同 seed → 决策序列不同（PRNG 真的在变）", async () => {
    const a = await decisionSequence(1)
    const b = await decisionSequence(2)
    expect(a).not.toBe(b)
  })

  it("mulberry32 是纯函数：同 seed 同序列，输出落在 [0,1)", () => {
    const r1 = mulberry32(42)
    const r2 = mulberry32(42)
    const seq1 = Array.from({ length: 64 }, () => r1())
    const seq2 = Array.from({ length: 64 }, () => r2())
    expect(seq1).toEqual(seq2)
    expect(seq1.every((v) => v >= 0 && v < 1)).toBe(true)
    expect(new Set(seq1).size).toBeGreaterThan(32)
  })
})

describe("RandomPlayerIO 响应形状（core verifyRpcResponse）", () => {
  it("action 响应通过校验：chosenActionIndex 命中候选且 usedDice 取该候选 autoSelectedDice", async () => {
    const io = new RandomPlayerIO({ side: 0, seed: 7 })
    const req = actionRequest()
    const resp = await io.rpc(req)
    expect(resp.response?.$case).toBe("action")
    const value = (resp.response as { value: { chosenActionIndex: number; usedDice: PbDiceType[] } }).value
    // 抽到的 index 必须真的在请求候选里（引擎只在 VALID 里期望，但索引合法性是硬约束）
    const actions = (req.request as { value: { action: unknown[] } }).value.action
    expect(value.chosenActionIndex).toBeGreaterThanOrEqual(0)
    expect(value.chosenActionIndex).toBeLessThan(actions.length)
    // usedDice 与抽中候选的 autoSelectedDice 同源
    const picked = actions[value.chosenActionIndex] as { autoSelectedDice: number[] }
    expect(value.usedDice).toEqual(picked.autoSelectedDice)
    expect(() => verifyRpcResponse("action", value)).not.toThrow()
  })

  it("chooseActive / rerollDice / selectCard / switchHands 响应均通过校验", async () => {
    const io = new RandomPlayerIO({ side: 0, seed: 7 })
    io.notify({ state: fakeState() } as never)

    const active = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [11, 12, 13] }))
    const activeValue = (active.response as { value: { activeCharacterId: number } }).value
    expect([11, 12, 13]).toContain(activeValue.activeCharacterId)
    expect(() => verifyRpcResponse("chooseActive", activeValue)).not.toThrow()

    const reroll = await io.rpc(createRpcRequest("rerollDice", {}))
    const rerollValue = (reroll.response as { value: { diceToReroll: number[] } }).value
    const dice = fakeState()!.player[0]!.dice as number[]
    expect(rerollValue.diceToReroll.every((d) => dice.includes(d))).toBe(true)
    expect(() => verifyRpcResponse("rerollDice", rerollValue)).not.toThrow()

    const card = await io.rpc(createRpcRequest("selectCard", { candidateDefinitionIds: [101, 102, 103] }))
    const cardValue = (card.response as { value: { selectedDefinitionId: number } }).value
    expect([101, 102, 103]).toContain(cardValue.selectedDefinitionId)
    expect(() => verifyRpcResponse("selectCard", cardValue)).not.toThrow()

    const hands = await io.rpc(createRpcRequest("switchHands", {
      handCardDefinitionIds: [101, 102],
      handCardEntityIds: [201, 202],
    }))
    const handsValue = (hands.response as { value: { removedHandIds: number[] } }).value
    expect(handsValue.removedHandIds.every((id) => [201, 202].includes(id))).toBe(true)
    expect(() => verifyRpcResponse("switchHands", handsValue)).not.toThrow()
  })

  it("空候选/空请求不抛错，回退到最小合法响应", async () => {
    const io = new RandomPlayerIO({ side: 1, seed: 9 })
    const active = await io.rpc(createRpcRequest("chooseActive", { candidateIds: [] }))
    expect((active.response as { value: { activeCharacterId: number } }).value.activeCharacterId).toBe(0)
    const card = await io.rpc(createRpcRequest("selectCard", { candidateDefinitionIds: [] }))
    expect((card.response as { value: { selectedDefinitionId: number } }).value.selectedDefinitionId).toBe(0)
    const reroll = await io.rpc(createRpcRequest("rerollDice", {}))
    expect((reroll.response as { value: { diceToReroll: number[] } }).value.diceToReroll).toEqual([])
    const action = await io.rpc(createRpcRequest("action", { action: [] }))
    expect((action.response as { value: { chosenActionIndex: number } }).value.chosenActionIndex).toBe(0)
    // 候选全为 DISABLED → 退回 index 0
    const invalidReq = createRpcRequest("action", {
      action: [candidateOf("useSkill", NOT_VALID), candidateOf("declareEnd", NOT_VALID)],
    })
    const invalidResp = await io.rpc(invalidReq)
    expect((invalidResp.response as { value: { chosenActionIndex: number } }).value.chosenActionIndex).toBe(0)
  })
})

describe("RandomPlayerIO 随机性探针（粗糙但能抓退化）", () => {
  it("action 在合法候选上分布不退化：1000 次覆盖全部 5 个合法 index（0 号非 VALID 从不被选）", async () => {
    const io = new RandomPlayerIO({ side: 0, seed: 20260910 })
    const hits = new Map<number, number>()
    for (let i = 0; i < 1000; i++) {
      const resp = await io.rpc(actionRequest())
      const idx = (resp.response as { value: { chosenActionIndex: number } }).value.chosenActionIndex
      hits.set(idx, (hits.get(idx) ?? 0) + 1)
    }
    // 0 号候选 validity = DISABLED：合法集合是 1..5，故 0 号一次都不该被抽中
    expect(hits.get(0) ?? 0).toBe(0)
    for (const i of [1, 2, 3, 4, 5]) {
      expect(hits.get(i) ?? 0).toBeGreaterThan(100)
    }
  })

  it("rerollDice 每颗骰独立 p=0.5：8 颗骰 2000 次的单骰重掷率落在 [0.45, 0.55]", async () => {
    const io = new RandomPlayerIO({ side: 0, seed: 555 })
    io.notify({ state: fakeState() } as never)
    const counts = new Array<number>(8).fill(0)
    const trials = 2000
    for (let i = 0; i < trials; i++) {
      const resp = await io.rpc(createRpcRequest("rerollDice", {}))
      const value = (resp.response as { value: { diceToReroll: number[] } }).value
      // 每颗骰面互不相同（1..8），按值定位是第几颗
      for (const d of value.diceToReroll) counts[d - 1]!++
    }
    for (const c of counts) {
      const p = c / trials
      expect(p).toBeGreaterThan(0.45)
      expect(p).toBeLessThan(0.55)
    }
  })

  it("switchHands 每张手牌独立 p=0.5：换牌率落在 [0.4, 0.6]", async () => {
    const io = new RandomPlayerIO({ side: 0, seed: 777 })
    let removed = 0
    const trials = 1000
    for (let i = 0; i < trials; i++) {
      const resp = await io.rpc(createRpcRequest("switchHands", {
        handCardDefinitionIds: [101, 102, 103, 104],
        handCardEntityIds: [201, 202, 203, 204],
      }))
      removed += (resp.response as { value: { removedHandIds: number[] } }).value.removedHandIds.length
    }
    const p = removed / (trials * 4)
    expect(p).toBeGreaterThan(0.4)
    expect(p).toBeLessThan(0.6)
  })
})

describe("RandomPlayerIO 全对局 smoke（random vs baseline）", () => {
  async function runGame(randomSeed: number, engineSeed: number) {
    const runner = new SandboxRunner()
    const randomIo = new RandomPlayerIO({ side: 0, seed: randomSeed })
    const baselineIo: PlayerIO = new PolicyPlayerIO({
      side: 1,
      policy: new BaselinePolicy(),
      searchOptions: { enabled: false },
    })
    return await runner.runOne([deck0, deck1], data, [randomIo, baselineIo], { captureReplay: true, seed: engineSeed })
  }

  it("同 engine seed + 同 random seed → 同 winner/rounds（随机侧完全确定）", async () => {
    const g1 = await runGame(31337, 8801)
    const g2 = await runGame(31337, 8801)
    expect(g1.winner).toBe(g2.winner)
    expect(g1.rounds).toBe(g2.rounds)
  }, 120000)

  it("棋盘能跑完整局（winner 非 undefined、rounds > 0、state log 非空）", async () => {
    const g = await runGame(31337, 8802)
    expect([0, 1, null]).toContain(g.winner)
    expect(g.rounds).toBeGreaterThan(0)
    expect(((g.replayLogJson as { store?: unknown[] }).store?.length ?? 0)).toBeGreaterThan(0)
  }, 120000)
})
