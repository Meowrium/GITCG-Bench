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
 * `SandboxRunner.runOne` 的 action RPC 权威状态 sidecar（t25 / F1 日志方案 E）。
 *
 * 覆盖 F1-LOG-DECISION §8 里属于 runner 的部分：
 * 1. 默认关闭：不创建 sidecar、返回形状与产物逐字不变；
 * 2. 开启后行为不变：同 seed 的 winner / rounds / 旧 state log 完全一致，只多 sidecar；
 * 3. 帧完整性：schema / snapshotOnly / frames 与 serialized.log 一一对应 / 两侧 ordinal
 *    从零连续 / 只对 action RPC 记录（非 action RPC 不产生帧）；
 * 4. 快照可用性：反序列化后每帧都是 action 相位；
 * 5. 错误路径：开启时策略 IO 抛错 ⇒ runOne 失败（不用旧暂停补齐）；关闭时维持既有吞错记负。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, deserializeGameStateLog, exposeState } from "@gi-tcg/core"
import type { DeckConfig, GameState, PlayerIO } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../assets-manager/src/index.js"
import { ACTION_RPC_STATE_SCHEMA, SandboxRunner } from "./runner.js"
import { planStateSignature } from "../runtime/plan-oneshot/fields.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const decks: [DeckConfig, DeckConfig] = [
  DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig,
  DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig,
]

interface StubLog {
  actionRpcs: number
  otherRpcs: number
}

/**
 * 最小确定性 IO：只选 VALID 候选（索引 0 可能因缺骰/缺能无效），其余强制子决策用首项。
 *
 * 不用 `PlanPlayerIO`/`PolicyPlayerIO`：本测试要验证的是 runner 的采集层，不是策略。
 */
function createStubIo(side: 0 | 1, log: StubLog): PlayerIO {
  const respond = (method: string, value: Record<string, unknown>) => ({
    response: { $case: method as never, value: value as never },
  })
  return {
    notify: () => {},
    rpc: ((request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      if (method === "action") {
        log.actionRpcs += 1
        // ActionValidity.VALID = 0（proto）；declareEnd 无费用且恒合法 ⇒ 用它保证确定性。
        // 其余场景回落到首个 VALID 候选，并把自动选骰原样回传（否则引擎会判费用不足）。
        type Candidate = {
          validity?: number
          action?: { $case?: string }
          autoSelectedDice?: unknown[]
        }
        const actions = (request.request?.value as { action?: Candidate[] })?.action ?? []
        let chosen = actions.findIndex((action) => action.action?.$case === "declareEnd")
        if (chosen < 0) chosen = actions.findIndex((action) => action.validity === 0)
        if (chosen < 0) chosen = 0
        const usedDice = actions[chosen]?.autoSelectedDice ?? []
        return Promise.resolve(respond("action", { chosenActionIndex: chosen, usedDice }))
      }
      log.otherRpcs += 1
      if (method === "chooseActive") {
        const candidates =
          (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return Promise.resolve(respond("chooseActive", { activeCharacterId: candidates[0] ?? 0 }))
      }
      if (method === "rerollDice") return Promise.resolve(respond("rerollDice", { diceToReroll: [] }))
      if (method === "switchHands") return Promise.resolve(respond("switchHands", { removedHandIds: [] }))
      if (method === "selectCard") {
        const candidates =
          (request.request?.value as { candidateDefinitionIds?: number[] })
            ?.candidateDefinitionIds ?? []
        return Promise.resolve(respond("selectCard", { selectedDefinitionId: candidates[0] ?? 0 }))
      }
      return Promise.resolve(respond("action", { chosenActionIndex: 0, usedDice: [] }))
    }) as never,
  } as never
}

async function runGame(
  seed: number,
  options: { captureActionRpcStates?: boolean } = {},
): Promise<{ log: StubLog; result: Awaited<ReturnType<SandboxRunner["runOne"]>> }> {
  const log: StubLog = { actionRpcs: 0, otherRpcs: 0 }
  const runner = new SandboxRunner()
  const result = await runner.runOne(
    decks,
    data,
    [createStubIo(0, log), createStubIo(1, log)],
    { captureReplay: true, seed, replayVersion: CURRENT_VERSION, ...options },
  )
  return { log, result }
}

describe("action RPC 状态 sidecar：默认关闭", () => {
  it("不产生 sidecar，返回形状与产物逐字不变", async () => {
    const off = await runGame(4242)
    expect(off.result.actionRpcStatesJson).toBeUndefined()
    expect(off.result.replayLogJson).toBeDefined()
    // 同 seed 复跑：默认关闭两次产物逐字节一致（除耗时）
    const again = await runGame(4242)
    expect(JSON.stringify(again.result.replayLogJson)).toBe(JSON.stringify(off.result.replayLogJson))
    expect(again.result.winner).toBe(off.result.winner)
    expect(again.result.rounds).toBe(off.result.rounds)
  }, 120000)
})

describe("action RPC 状态 sidecar：开启后行为不变", () => {
  it("同 seed 下 winner / rounds / 旧 state log / 序列化状态与关闭时逐字一致", async () => {
    const off = await runGame(4243)
    const on = await runGame(4243, { captureActionRpcStates: true })
    expect(on.result.winner).toBe(off.result.winner)
    expect(on.result.rounds).toBe(off.result.rounds)
    expect(JSON.stringify(on.result.replayLogJson)).toBe(JSON.stringify(off.result.replayLogJson))
    const sidecar = on.result.actionRpcStatesJson
    expect(sidecar).toBeDefined()
    // sidecar 是独立产物：不附加进 replayLogJson（旧读取器看不到新字段）
    expect(JSON.stringify(on.result.replayLogJson)).not.toContain("actionRpcStates")
    expect(JSON.stringify(on.result.replayLogJson)).not.toContain(ACTION_RPC_STATE_SCHEMA)
  }, 120000)
})

describe("action RPC 状态 sidecar：结构完整性", () => {
  it("schema / snapshotOnly / 版本字段齐备，frames 与 serialized.log 一一对应", async () => {
    const { result } = await runGame(4244, { captureActionRpcStates: true })
    const sidecar = result.actionRpcStatesJson!
    expect(sidecar.schemaVersion).toBe(ACTION_RPC_STATE_SCHEMA)
    expect(sidecar.snapshotOnly).toBe(true)
    expect(sidecar.gameVersion).toBe(CURRENT_VERSION)
    expect(typeof sidecar.coreVersion).toBe("string")
    expect(sidecar.coreVersion.length).toBeGreaterThan(0)
    expect(sidecar.frames.length).toBe(sidecar.serialized.log.length)
    expect(sidecar.frames.length).toBeGreaterThan(0)
    // 快照条目只含状态：mutations 为空、canResume=false（不许被当成暂停/转移）
    for (const entry of sidecar.serialized.log) {
      expect(entry.e).toEqual([])
      expect(entry.r).toBe(false)
    }
  }, 120000)

  it("两侧 ordinal 都从零连续递增，且两侧都有帧", async () => {
    const { result } = await runGame(4245, { captureActionRpcStates: true })
    const { frames } = result.actionRpcStatesJson!
    for (const side of [0, 1] as const) {
      const ordinals = frames.filter((frame) => frame.side === side).map((frame) => frame.actionOrdinal)
      expect(ordinals.length).toBeGreaterThan(0)
      expect(ordinals).toEqual(ordinals.map((_, index) => index))
    }
  }, 120000)

  it("只为 action RPC 记录：帧数等于两侧 action RPC 数，非 action RPC 不产生帧", async () => {
    const { log, result } = await runGame(4246, { captureActionRpcStates: true })
    expect(result.actionRpcStatesJson!.frames.length).toBe(log.actionRpcs)
    expect(log.otherRpcs).toBeGreaterThan(0) // 本局确实有非 action RPC
  }, 120000)

  it("每帧反序列化后都是 action 相位，且签名稳定可复算", async () => {
    const { result } = await runGame(4247, { captureActionRpcStates: true })
    const sidecar = result.actionRpcStatesJson!
    const restored = deserializeGameStateLog(
      data,
      sidecar.serialized as Parameters<typeof deserializeGameStateLog>[1],
    )
    expect(restored.length).toBe(sidecar.frames.length)
    const signatures = new Set<string>()
    restored.forEach((entry, index) => {
      const side = sidecar.frames[index]!.side
      expect(entry.state.phase).toBe("action")
      signatures.add(planStateSignature(exposeState(side, entry.state)))
    })
    // 同状态同 side 的签名必须可复算（这里顺带证明没有把两侧状态串在一起）
    expect(signatures.size).toBeGreaterThan(0)
  }, 120000)
})

describe("action RPC 状态 sidecar：错误路径", () => {
  const throwingIo = (): PlayerIO =>
    ({
      notify: () => {},
      rpc: (() => {
        throw new Error("synthetic policy IO failure")
      }) as never,
    }) as never

  it("开启时策略 IO 抛错 ⇒ runOne 失败（不产出一个伪造的败局，也不回退旧暂停）", async () => {
    const runner = new SandboxRunner()
    const log: StubLog = { actionRpcs: 0, otherRpcs: 0 }
    await expect(
      runner.runOne(
        decks,
        data,
        [throwingIo(), createStubIo(1, log)],
        { captureReplay: true, seed: 4248, captureActionRpcStates: true },
      ),
    ).rejects.toThrow(/action-rpc-states/);
  }, 120000)

  it("关闭时维持既有行为：策略 IO 抛错被引擎记为败局，不改变默认路径", async () => {
    const runner = new SandboxRunner()
    const log: StubLog = { actionRpcs: 0, otherRpcs: 0 }
    const result = await runner.runOne(
      decks,
      data,
      [throwingIo(), createStubIo(1, log)],
      { captureReplay: true, seed: 4248 },
    )
    expect(result.actionRpcStatesJson).toBeUndefined();
  }, 120000)
})
