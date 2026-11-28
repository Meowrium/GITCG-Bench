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
 * EM 归档通道（`x` / `xs`）单测：**不跑对局**，只验证写读口径本身。
 *
 * 覆盖：
 * ① tee 是纯旁听：`notify` 原样转发、`rpc` 直通、返回值不被改写；
 * ② 切段口径 = 两次 `takeBatch()` 之间的全部 notify，空批返回 `null`（该条目不落 `x`）；
 * ③ 往返一致：`attachEmChannel` → JSON → `readEmChannel` 后逐批逐 case 相同，
 *    且 `definition` 经 core 的 `$$`/`$` 惯例还原成**同一份定义对象**（不是拷贝）；
 * ④ 旧产物（无 `xs`）⇒ `present=false` + 全 `null`，不抛错（additive / 可选）；
 * ⑤ 尾批（最后一个暂停点之后仍有 EM）单列，不混入任何批。
 */

import { describe, expect, it, vi } from "vitest"
import { CURRENT_VERSION, serializeGameStateLog, type Notification, type PlayerIO } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  attachEmChannel,
  countEmCases,
  createEmChannelColumns,
  readEmChannel,
} from "./em-channel.js"

const data = getData(CURRENT_VERSION)

/** 造一条「像 createEntity 那样内嵌实体状态」的 EM，验证 `$$` 习惯的往返 */
function createEntityEm(entityDefId: number, who: 0 | 1) {
  const definition = data.entities.get(entityDefId)
  return {
    mutation: {
      $case: "createEntity" as const,
      value: {
        who,
        where: 3,
        entity: { id: 900001, definition, variables: { usage: 2 }, attachments: [] },
      },
    },
  }
}

function skillUsedEm(callerId: number, callerDefinitionId: number) {
  return {
    mutation: {
      $case: "skillUsed" as const,
      value: {
        who: 0 as const,
        callerId,
        callerDefinitionId,
        skillDefinitionId: 123456,
        skillType: 6,
        triggeredOn: "onEndPhase",
      },
    },
  }
}

function notifyOf(...mutations: unknown[]): Notification {
  return { state: undefined, mutation: mutations as Notification["mutation"] }
}

/** 一个最小的假 IO：记录被转发过来的 notify / rpc */
function fakeIo() {
  const notified: Notification[] = []
  const io: PlayerIO & { pushed: Notification[] } = {
    pushed: notified,
    notify: (notification) => {
      notified.push(notification)
    },
    rpc: async () => {
      throw new Error("unused")
    },
  }
  return io
}

describe("em-channel", () => {
  it("① tee 是纯旁听：notify 原样转发、rpc 直通", async () => {
    const columns = createEmChannelColumns()
    const io = fakeIo()
    const rpcSpy = vi.spyOn(io, "rpc").mockResolvedValue({} as never)
    const tee = columns.tee(io)
    const notification = notifyOf(skillUsedEm(1, 2))
    tee.notify(notification)
    // 被包装的 IO 收到的是**同一个** notification 对象，且只收到一次
    expect(io.pushed).toHaveLength(1)
    expect(io.pushed[0]).toBe(notification)
    await tee.rpc({} as never)
    expect(rpcSpy).toHaveBeenCalledTimes(1)
    // 批仍在通道里（tee 不消费）
    expect(columns.trailingCount).toBe(1)
  })

  it("② 切段 = 两次 takeBatch 之间的 notify；空批返回 null", () => {
    const columns = createEmChannelColumns()
    const tee = columns.tee(fakeIo())
    tee.notify(notifyOf(skillUsedEm(1, 2)))
    tee.notify(notifyOf(skillUsedEm(3, 4)))
    tee.notify(notifyOf()) // 空 notify：不产生批，计入 emptyNotifyCalls
    const first = columns.takeBatch()
    expect(first).not.toBeNull()
    expect(first).toHaveLength(2)
    // 取走后无残留 ⇒ 下一个空区间返回 null（该条目不落 x）
    expect(columns.takeBatch()).toBeNull()
    tee.notify(notifyOf(skillUsedEm(5, 6)))
    expect(columns.takeBatch()).toHaveLength(1)
    const header = columns.header(CURRENT_VERSION)
    expect(header.schema).toBe("gi-agent.em-channel/1")
    expect(header.side).toBe(0)
    expect(header.batches).toBe(2)
    expect(header.mutations).toBe(3)
    expect(header.notifyCalls).toBe(4)
    expect(header.emptyNotifyCalls).toBe(1)
    expect(header.cases).toEqual({ skillUsed: 3 })
    expect(header.trailing).toBe(0)
  })

  it("③ 往返一致：definition 经 $$/$ 惯例还原为同一份定义对象", () => {
    const columns = createEmChannelColumns()
    const tee = columns.tee(fakeIo())
    tee.notify(notifyOf(createEntityEm(311308, 0), skillUsedEm(-500001, 311308)))
    const batch0 = columns.takeBatch()
    tee.notify(notifyOf(skillUsedEm(-500002, 312043)))
    const batch1 = columns.takeBatch()
    expect(batch0).not.toBeNull()
    expect(batch1).not.toBeNull()

    const entries = [
      { state: { any: true }, canResume: true, mutations: [] },
      { state: { any: false }, canResume: false, mutations: [] },
    ]
    const product = {
      ...serializeGameStateLog(entries as never),
      gv: CURRENT_VERSION,
    }
    const productWithChannel = attachEmChannel(product, [batch0, batch1], columns)
    // 走一遍真实 JSON（落盘形态）
    const roundTripped = JSON.parse(JSON.stringify(productWithChannel)) as unknown

    const read = readEmChannel(data, roundTripped)
    expect(read.present).toBe(true)
    expect(read.header?.schema).toBe("gi-agent.em-channel/1")
    expect(read.header?.mutations).toBe(3)
    expect(read.batches).toHaveLength(2) // 与 state log 等长
    expect(read.batches[0]).toHaveLength(2)
    expect(read.batches[1]).toHaveLength(1)
    const [createEntity, skillUsed] = read.batches[0] ?? []
    const entity = (createEntity as unknown as { mutation: { value: { entity: { definition: unknown; variables: unknown } } } })
      .mutation.value.entity
    // 同一份定义对象（`$$` + `data.entities.get`），不是拷贝
    expect(entity.definition).toBe(data.entities.get(311308))
    expect((entity.variables as { usage?: number }).usage).toBe(2)
    expect((skillUsed as { mutation: { value: { callerId: number } } }).mutation.value.callerId).toBe(-500001)
    // 写端与读侧计数逐值一致
    expect((read.batches[1]?.[0] as { mutation: { value: { callerId: number } } }).mutation.value.callerId).toBe(-500002)
    const recount = countEmCases(read.batches)
    expect(recount.mutations).toBe(read.header?.mutations)
    expect(recount.cases).toEqual(read.header?.cases)
  })

  it("③b 批与条目索引对齐：第 k 个非空批落在第 k 个带 x 的条目", () => {
    const columns = createEmChannelColumns()
    const tee = columns.tee(fakeIo())
    tee.notify(notifyOf(skillUsedEm(1, 2)))
    const b0 = columns.takeBatch()
    const b1 = columns.takeBatch() // 空条目
    expect(b1).toBeNull()
    tee.notify(notifyOf(skillUsedEm(3, 4), skillUsedEm(5, 6)))
    const b2 = columns.takeBatch()
    const entries = [
      { state: { i: 0 }, canResume: true, mutations: [] },
      { state: { i: 1 }, canResume: false, mutations: [] },
      { state: { i: 2 }, canResume: false, mutations: [] },
    ]
    const product = { ...serializeGameStateLog(entries as never), gv: CURRENT_VERSION }
    const productWithChannel = attachEmChannel(product, [b0, b1, b2], columns)
    expect(productWithChannel.log[0]).toHaveProperty("x")
    expect(productWithChannel.log[1]).not.toHaveProperty("x")
    expect(productWithChannel.log[2]).toHaveProperty("x")
    const read = readEmChannel(data, JSON.parse(JSON.stringify(productWithChannel)) as unknown)
    expect(read.batches).toHaveLength(3)
    expect(read.batches[0]).toHaveLength(1)
    expect(read.batches[1]).toBeNull()
    expect(read.batches[2]).toHaveLength(2)
    // e 原样保留（additive）
    expect(productWithChannel.log[1].e).toEqual([])
  })

  it("④ 旧产物（无 xs）⇒ present=false + 全 null，不抛错", () => {
    const product = { ...serializeGameStateLog([{ state: { a: 1 }, canResume: true }] as never), gv: CURRENT_VERSION }
    const read = readEmChannel(data, product)
    expect(read.present).toBe(false)
    expect(read.header).toBeNull()
    expect(read.batches).toEqual([null])
    expect(read.tail).toBeNull()
  })

  it("⑤ 尾批单列：不混入任何批，header.trailing 计数", () => {
    const columns = createEmChannelColumns()
    const tee = columns.tee(fakeIo())
    tee.notify(notifyOf(skillUsedEm(1, 2)))
    const batch = columns.takeBatch()
    tee.notify(notifyOf(skillUsedEm(3, 4)))
    const tail = columns.takeTrailing()
    expect(tail).toHaveLength(1)
    const entries = [{ state: { i: 0 }, canResume: false, mutations: [] }]
    const product = { ...serializeGameStateLog(entries as never), gv: CURRENT_VERSION }
    const productWithChannel = attachEmChannel(product, [batch, columns.takeBatch()], columns, tail)
    const read = readEmChannel(data, JSON.parse(JSON.stringify(productWithChannel)) as unknown)
    expect(read.batches[0]).toHaveLength(1)
    expect(read.tail).toHaveLength(1)
    expect(read.header?.trailing).toBe(1)
  })
})
