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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * late-play 的两条 A 类判据通道（D4）单测：**证明「通道在场 ⇒ 读数不再是 n/a」**。
 *
 * 通道 1「非伤害效果触发事件」：引擎把抽牌/产骰/充能/挂状态都写成**结果**变异
 * （`moveEntity` / `resetDice` / `createEntity` / `modifyEntityVar`），只有伤害走 `pushPhaseDamageLog`；
 * `emChannel`（`game_state_log.json` 的 `x` / `xs`）把 `notify` 侧的 EM 原样归档，治疗（`damage` 且
 * `healKind ≠ 0`）、挂状态（`modifyEntityVar`）、挂附属（`createAttachment`）因此可按**卡实例**归属。
 *
 * 通道 2「状态/召唤物触发技能使用事件」：`skillUsed` 带 `callerId`，引擎对附属触发写的是**所属卡实例**
 * （`skill_executor` 的 `callerArea.cardId`），故按实例归属。
 *
 * 本文件只测归属内核（`emChannelLegOf`，纯函数）；文件读盘链路由 `analyzeLatePlay` 承担，
 * 本批零对局 ⇒ 不伪造 run 目录。
 */

import { describe, expect, it } from "vitest"
import { emChannelLegOf } from "./late-play.js"
import type { EmBatch } from "../../sandbox/em-channel.js"

/** 一条 EM：`{ mutation: { $case, value } }`（与 `em-channel.ts` 的归档形态一致） */
function emOf(caseName: string, value: Record<string, unknown>) {
  return { mutation: { $case: caseName, value } }
}

/** 一批 EM（`EmBatch` = 一批 `notify` 的送达拼接） */
function batchOf(...ems: unknown[]): EmBatch {
  return ems as unknown as EmBatch
}

/** 打出卡实例 = 500，派生实例（召唤物/附属）= 501 */
const CARD = 500
const DERIVED = 501

describe("emChannelLegOf —— 通道在场时读数不是 n/a（D4）", () => {
  it("通道 2：skillUsed 按 callerId 归到卡实例（状态/召唤物触发技能使用）", () => {
    const batches = [
      null, // 打出前的批（应被排除）
      batchOf(
        emOf("skillUsed", { callerId: CARD, skillId: 11043 }), // 附属触发 ⇒ callerId = 卡实例
        emOf("skillUsed", { callerId: 999, skillId: 11043 }), // 无关实例 ⇒ 不归属
      ),
      null,
    ]
    const leg = emChannelLegOf(batches, 0, 2, CARD, [DERIVED], true)
    expect(leg.available).toBe(true)
    // 窗口内 2 条 EM 都数进 windowEms（窗口是上界口径），但只有 1 条归属
    expect(leg.windowEms).toBe(2)
    expect(leg.attributed).toBe(1)
    expect(leg.skillUsed).toBe(1)
  })

  it("通道 1：治疗（damage 且 healKind ≠ 0）按 sourceId 归属，与伤害分开计", () => {
    const batches = [
      null,
      batchOf(
        emOf("damage", { sourceId: CARD, healKind: 3, value: 2 }), // 治疗 ⇒ 非伤害效果
        emOf("damage", { sourceId: CARD, healKind: 0, value: 2 }), // 伤害
      ),
      null,
    ]
    const leg = emChannelLegOf(batches, 0, 2, CARD, [DERIVED], true)
    expect(leg.attributed).toBe(2)
    expect(leg.heal).toBe(1)
    expect(leg.damage).toBe(1)
  })

  it("通道 1：挂状态（modifyEntityVar）与挂附属（createAttachment）也按卡实例归属", () => {
    const batches = [
      null,
      batchOf(
        emOf("modifyEntityVar", { entityId: CARD }), // 给卡实例挂状态
        emOf("createAttachment", { masterCardId: CARD, attachment: { id: 777 } }),
        emOf("applyAura", { targetId: DERIVED }), // 派生实例命中 ⇒ other
      ),
      null,
    ]
    const leg = emChannelLegOf(batches, 0, 2, CARD, [DERIVED], true)
    expect(leg.attributed).toBe(3)
    expect(leg.modifyEntityVar).toBe(1)
    expect(leg.createAttachment).toBe(1)
    expect(leg.other).toBe(1)
  })

  it("handleEvent 计入窗口可观测面但**不归属**（无源 id）", () => {
    const batches = [null, batchOf(emOf("handleEvent", { eventId: 1, phase: "close" })), null]
    const leg = emChannelLegOf(batches, 0, 2, CARD, [DERIVED], true)
    expect(leg.windowEms).toBe(1)
    expect(leg.windowHandleEvents).toBe(1)
    expect(leg.attributed).toBe(0)
  })

  it("认出卡实例自身的那条 move/remove 计入 identificationEms，不冒充效果归属", () => {
    const batches = [null, batchOf(emOf("moveEntity", { entity: { id: CARD } })), null]
    const leg = emChannelLegOf(batches, 0, 2, CARD, [DERIVED], true)
    expect(leg.identificationEms).toBe(1)
    expect(leg.attributed).toBe(0)
  })

  it("窗口边界：打出之前与回合结束之后批次里的 EM 都不计入", () => {
    const batches = [
      batchOf(emOf("skillUsed", { callerId: CARD })), // index 0 = beforeIndex，排除
      batchOf(emOf("skillUsed", { callerId: CARD })), // index 1，计入
      batchOf(emOf("skillUsed", { callerId: CARD })), // index 2 = roundEndIndex，计入
      batchOf(emOf("skillUsed", { callerId: CARD })), // index 3，越界排除
    ]
    const leg = emChannelLegOf(batches, 0, 2, CARD, [DERIVED], true)
    expect(leg.attributed).toBe(2)
    expect(leg.skillUsed).toBe(2)
  })

  it("available = false（旧产物 / 通道关的批）⇒ 全 0 且标 available: false（上层据此标 n/a，不冒充 0 命中）", () => {
    const batches = [null, batchOf(emOf("skillUsed", { callerId: CARD })), null]
    const leg = emChannelLegOf(batches, 0, 2, CARD, [DERIVED], false)
    expect(leg.available).toBe(false)
    expect(leg.windowEms).toBe(0)
    expect(leg.attributed).toBe(0)
    expect(leg.skillUsed).toBe(0)
  })

  it("没有卡实例（cardInstanceId = null）⇒ 窗口仍可数，但一条也不归属", () => {
    const batches = [null, batchOf(emOf("skillUsed", { callerId: CARD })), null]
    const leg = emChannelLegOf(batches, 0, 2, null, [], true)
    expect(leg.windowEms).toBe(1)
    expect(leg.attributed).toBe(0)
  })
})
