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
 * RandomPlayerIO — 均匀随机操作 baseline（离线决策树实验的下界对照）。
 *
 * 行为契约：**所有决策点在合法集合上均匀随机**，不做任何启发式评估：
 * - action：从 validity === VALID 的候选里均匀随机挑一个（无 VALID 候选则
 *   退回候选 0，与 PlanPlayerIO/PolicyPlayerIO 的 no_valid_action 兜底同形）；
 *   usedDice = 该候选的 autoSelectedDice，缺失时回退到 PolicyPlayerIO 的同款
 *   兜底（见 pickAutoSelectedDice）；
 * - rerollDice：request 不带骰信息（core rpcReroll 发空 payload），故从最近一次
 *   notify 的 state 取本侧 dice，**每颗骰独立 p=0.5** 决定是否重掷；
 * - chooseActive：从 candidateIds 均匀随机；
 * - switchHands（起手换牌）：对每张手牌独立 p=0.5 决定是否换掉（removedHandIds
 *   取 entity id，与 core rpcSwitchHands 的 handCardEntityIds 同源）；
 * - selectCard：从 candidateDefinitionIds 均匀随机（core 会校验必须在候选内）。
 *
 * 确定性：构造函数接收 seed，内置 mulberry32 PRNG（32 位状态，纯整数运算）。
 * 同 seed + 同请求序列 → 逐字节一致的响应序列；绝不使用 Math.random。
 *
 * 铁律与 PlanPlayerIO/NnPlayerIO 相同：不抛错。空候选一律回退到最小合法响应。
 */

import type { PlayerIO } from "@gi-tcg/core"
import {
  ActionValidity,
  PbDiceType,
  createRpcResponse,
  type Notification,
  type RpcRequest,
  type RpcResponse,
} from "@gi-tcg/typings"
import { mulberry32 } from "./seeded-rng.js"

export { mulberry32 } from "./seeded-rng.js"

type RpcAction = NonNullable<
  NonNullable<RpcRequest["request"]> & { $case: "action" }
>["value"]["action"][number]

export interface RandomPlayerIOOptions {
  side: 0 | 1
  /** 确定性种子：同 seed + 同请求序列 → 同响应序列 */
  seed: number
}

export class RandomPlayerIO implements PlayerIO {
  private readonly side: 0 | 1
  private readonly random: () => number
  /** 最近一次 notify 的公开状态（rerollDice 的骰来源：request payload 为空） */
  private latestState?: Notification["state"]

  constructor(options: RandomPlayerIOOptions) {
    this.side = options.side
    this.random = mulberry32(options.seed)
  }

  notify(notification: Notification): void {
    if (notification.state) {
      this.latestState = notification.state
    }
  }

  async rpc(request: RpcRequest): Promise<RpcResponse> {
    const rpc = request.request
    if (!rpc) {
      throw new Error("Missing RPC request envelope")
    }
    switch (rpc.$case) {
      case "action":
        return createRpcResponse("action", this.chooseAction(rpc.value.action))
      case "chooseActive":
        return createRpcResponse("chooseActive", {
          activeCharacterId: this.pickUniform(rpc.value.candidateIds) ?? 0,
        })
      case "switchHands": {
        const entityIds = rpc.value.handCardEntityIds ?? []
        return createRpcResponse("switchHands", {
          removedHandIds: entityIds.filter(() => this.random() < 0.5),
        })
      }
      case "rerollDice":
        return createRpcResponse("rerollDice", { diceToReroll: this.chooseRerollDice() })
      case "selectCard":
        return createRpcResponse("selectCard", {
          selectedDefinitionId: this.pickUniform(rpc.value.candidateDefinitionIds) ?? 0,
        })
      default: {
        const _exhaustive: never = rpc
        throw new Error(`Unsupported RPC method: ${String(_exhaustive)}`)
      }
    }
  }

  /** [0, n) 均匀整数；n <= 0 → null（调用方给最小合法兜底） */
  private pickIndex(n: number): number | null {
    if (n <= 0) return null
    return Math.min(n - 1, Math.floor(this.random() * n))
  }

  /** 从数组均匀随机取一项；空数组 → null */
  private pickUniform<T>(items: readonly T[]): T | null {
    const index = this.pickIndex(items.length)
    return index === null ? null : items[index]!
  }

  /**
   * action：合法候选上均匀随机。
   * 无 VALID 候选时退回候选 0（与 PolicyPlayerIO 的 fallback 同形）；候选为空
   * 数组时回 index 0 + 空骰（引擎侧会立刻收敛，不抛错）。
   */
  private chooseAction(actions: readonly RpcAction[]): {
    chosenActionIndex: number
    usedDice: PbDiceType[]
  } {
    const validIndices: number[] = []
    for (let i = 0; i < actions.length; i++) {
      if (actions[i]!.validity === ActionValidity.VALID) validIndices.push(i)
    }
    if (validIndices.length === 0) {
      return { chosenActionIndex: 0, usedDice: this.pickAutoSelectedDice(actions[0]) }
    }
    const picked = validIndices[this.pickIndex(validIndices.length)!]!
    return { chosenActionIndex: picked, usedDice: this.pickAutoSelectedDice(actions[picked]) }
  }

  /**
   * usedDice 回退口径（与 PolicyPlayerIO 一致）：优先候选自带的
   * autoSelectedDice；缺失时退回空数组。
   */
  private pickAutoSelectedDice(action: RpcAction | undefined): PbDiceType[] {
    return (action?.autoSelectedDice ?? []) as PbDiceType[]
  }

  /**
   * rerollDice：每颗骰独立 p=0.5 决定是否重掷。骰面从最近一次 notify 的
   * 本侧 dice 读取（core 的 rpcReroll 发空 payload）；重掷列表按 state 中的
   * 骰序返回，保持确定性。无状态可读时返回 []（不重掷）。
   */
  private chooseRerollDice(): PbDiceType[] {
    const dice = (this.latestState?.player[this.side]?.dice ?? []) as PbDiceType[]
    return dice.filter(() => this.random() < 0.5)
  }
}
