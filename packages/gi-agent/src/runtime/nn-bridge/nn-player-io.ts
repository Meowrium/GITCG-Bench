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
 * NnPlayerIO — 以外部 NN policy 服务（闭源 clean_genius_AI 冻结 checkpoint，
 * 经 aibridge policy_service 接入）执舵一侧的 PlayerIO。
 *
 * 铁律与 PlanPlayerIO 相同：绝不向引擎抛错。任何服务异常/非法响应都落
 * errorCount 并回退到最小合法响应（首个 VALID 候选 + autoSelectedDice 等）。
 *
 * notify  fire-and-forget 但按序：所有通知经每局一条 promise 链串行化，
 * 保证 decide 之前的状态都已送达服务。rpc 等待该链后排发 decide。
 */

import { ActionValidity, type Notification, type RpcRequest, type RpcResponse, createRpcResponse } from "@gi-tcg/typings"
import type { PlayerIO } from "@gi-tcg/core"
import type { NnServiceClient } from "./nn-service-client.js"

interface ActionCandidateView {
  validity: ActionValidity
  autoSelectedDice: number[]
}

export interface NnPlayerIOOptions {
  side: 0 | 1
  client: NnServiceClient
  /** 服务端会话 id（须全局唯一，例如 `${runId}:game${i}:side${side}`） */
  gameId: string
  /** 双方牌表（30 张卡牌 defId 数组），按 side0/side1 顺序 */
  decks: [readonly number[], readonly number[]]
  /** 服务端 tie-break 用的确定性种子（默认 0） */
  policySeed?: number
  onError?: (message: string) => void
}

export class NnPlayerIO implements PlayerIO {
  private readonly side: 0 | 1
  private readonly client: NnServiceClient
  private readonly gameId: string
  private readonly onError?: (message: string) => void
  private chain: Promise<unknown>
  private rpcCounter = 0
  /** 服务调用失败次数（fallback 触发次数），供 batch 汇总诊断 */
  errorCount = 0
  /** 模型实际作答（usedModelSelection 非 falsy）的 action 决策数 */
  modelDecisionCount = 0
  /** action 决策总数 */
  actionDecisionCount = 0

  constructor(options: NnPlayerIOOptions) {
    this.side = options.side
    this.client = options.client
    this.gameId = options.gameId
    this.onError = options.onError
    this.chain = options.client.init(
      options.gameId,
      options.side,
      options.decks,
      options.policySeed ?? 0,
    )
  }

  private recordError(message: string): void {
    this.errorCount++
    this.onError?.(message)
  }

  notify(notification: Notification): void {
    this.chain = this.chain
      .then(() => this.client.notify(
        this.gameId,
        notification.state ?? null,
        notification.mutation ?? [],
      ))
      .catch((e: unknown) => {
        this.recordError(`notify failed: ${e instanceof Error ? e.message : String(e)}`)
      })
  }

  async rpc(request: RpcRequest): Promise<RpcResponse> {
    const oneof = request.request
    if (!oneof) throw new Error("empty rpc request")
    const method = oneof.$case
    await this.chain.catch(() => {})
    try {
      const out = await this.client.decide(this.gameId, request, ++this.rpcCounter)
      if (method === "action") {
        this.actionDecisionCount++
        // action 路径不置 used_model_selection（仅 chooseActive/switchHands 置），
        // 以"有排序候选且无错误"作为模型实际作答的信号
        if ((out.ranking?.candidate_count ?? 0) > 0 && !out.ranking?.error) {
          this.modelDecisionCount++
        }
      }
      return this.validateResponse(method, oneof.value, out.response)
    } catch (e) {
      this.recordError(
        `decide(${method}) failed: ${e instanceof Error ? e.message : String(e)}`,
      )
      return this.fallbackResponse(method, oneof.value)
    }
  }

  /** 校验服务响应；任何不符都回退到最小合法响应（不抛给引擎） */
  private validateResponse(method: string, payload: unknown, response: unknown): RpcResponse {
    try {
      const value = (response as { response?: { value?: unknown } })?.response?.value
      if (method === "action") {
        const candidates = (payload as { action: ActionCandidateView[] }).action
        const v = value as { chosenActionIndex?: unknown; usedDice?: unknown }
        if (
          typeof v?.chosenActionIndex === "number" &&
          Number.isInteger(v.chosenActionIndex) &&
          v.chosenActionIndex >= 0 &&
          v.chosenActionIndex < candidates.length &&
          candidates[v.chosenActionIndex].validity === ActionValidity.VALID &&
          Array.isArray(v.usedDice) &&
          v.usedDice.every((d) => typeof d === "number")
        ) {
          return response as RpcResponse
        }
        throw new Error(`invalid action response: ${JSON.stringify(value)}`)
      }
      if (method === "chooseActive") {
        const { candidateIds } = payload as { candidateIds: number[] }
        const v = value as { activeCharacterId?: unknown }
        if (typeof v?.activeCharacterId === "number" && candidateIds.includes(v.activeCharacterId)) {
          return response as RpcResponse
        }
        throw new Error("invalid chooseActive response")
      }
      if (method === "switchHands") {
        const v = value as { removedHandIds?: unknown }
        if (Array.isArray(v?.removedHandIds) && v.removedHandIds.every((d) => typeof d === "number")) {
          return response as RpcResponse
        }
        throw new Error("invalid switchHands response")
      }
      if (method === "rerollDice") {
        const v = value as { diceToReroll?: unknown }
        if (Array.isArray(v?.diceToReroll) && v.diceToReroll.every((d) => typeof d === "number")) {
          return response as RpcResponse
        }
        throw new Error("invalid rerollDice response")
      }
      if (method === "selectCard") {
        const { candidateDefinitionIds } = payload as { candidateDefinitionIds: number[] }
        const v = value as { selectedDefinitionId?: unknown }
        if (typeof v?.selectedDefinitionId === "number" && candidateDefinitionIds.includes(v.selectedDefinitionId)) {
          return response as RpcResponse
        }
        throw new Error("invalid selectCard response")
      }
      throw new Error(`unsupported method ${method}`)
    } catch (e) {
      this.recordError(e instanceof Error ? e.message : String(e))
      return this.fallbackResponse(method, payload)
    }
  }

  private fallbackResponse(method: string, payload: unknown): RpcResponse {
    switch (method) {
      case "action": {
        const candidates = (payload as { action: ActionCandidateView[] }).action
        const index = candidates.findIndex((c) => c.validity === ActionValidity.VALID)
        const chosen = Math.max(0, index)
        return createRpcResponse("action", {
          chosenActionIndex: chosen,
          usedDice: candidates[chosen]?.autoSelectedDice ?? [],
        })
      }
      case "chooseActive":
        return createRpcResponse("chooseActive", {
          activeCharacterId: (payload as { candidateIds: number[] }).candidateIds[0],
        })
      case "switchHands":
        return createRpcResponse("switchHands", { removedHandIds: [] })
      case "rerollDice":
        return createRpcResponse("rerollDice", { diceToReroll: [] })
      case "selectCard":
        return createRpcResponse("selectCard", {
          selectedDefinitionId: (payload as { candidateDefinitionIds: number[] }).candidateDefinitionIds[0],
        })
      default:
        throw new Error(`no fallback for rpc method ${method}`)
    }
  }

  /** 对局结束后调用：释放服务端会话（幂等，失败静默） */
  async dispose(): Promise<void> {
    await this.chain.catch(() => {})
    await this.client.closeSession(this.gameId)
  }
}
