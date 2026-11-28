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
 * nn-bridge-capture — 抓取引擎首个 action 决策点的玩家视角 notification + rpc
 * 请求样本，供外部 NN policy 服务（aibridge policy_service.py）做端到端冒烟。
 *
 * 用法：pnpm exec gnx scripts/nn-bridge-capture.ts
 * 输出：output/nn-bridge-smoke/capture.json
 *
 * 注意：固定 v6.3.0 数据（外部 NN 仅支持该版本词表）；牌表取自 aibridge
 * generated_decks_v6.3.0.json 的前两套（平台校验过的 v6.3 合法牌表）。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Game, type DeckConfig, type Notification, type PlayerIO, type RpcRequest, type RpcResponse } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

const BRIDGE_ROOT = join(
  import.meta.dirname, "..", "..", "..", "aibridge - 副本", "aibridge - 副本",
)
const OUT_DIR = join(import.meta.dirname, "..", "output", "nn-bridge-smoke")

class CaptureIO implements PlayerIO {
  firstNotification: Notification | null = null
  firstActionRequest: RpcRequest | null = null
  constructor(public readonly side: 0 | 1) {}
  notify(notification: Notification): void {
    this.firstNotification ??= notification
  }
  async rpc(request: RpcRequest): Promise<RpcResponse> {
    const { $case, value } = request.request!
    if ($case === "action" && this.firstActionRequest === null) {
      this.firstActionRequest = request
    }
    // 最小合法响应，保证对局继续推进
    switch ($case) {
      case "action": {
        const candidates = (value as { action: Array<{ validity: number; autoSelectedDice: number[] }> }).action
        const index = candidates.findIndex((c) => c.validity === 0)
        return { response: { $case, value: {
          chosenActionIndex: Math.max(0, index),
          usedDice: candidates[Math.max(0, index)].autoSelectedDice,
        } } } as RpcResponse
      }
      case "chooseActive":
        return { response: { $case, value: {
          activeCharacterId: (value as { candidateIds: number[] }).candidateIds[0],
        } } } as RpcResponse
      case "switchHands":
        return { response: { $case, value: { removedHandIds: [] } } } as RpcResponse
      case "rerollDice":
        return { response: { $case, value: { diceToReroll: [] } } } as RpcResponse
      case "selectCard":
        return { response: { $case, value: {
          selectedDefinitionId: (value as { candidateDefinitionIds: number[] }).candidateDefinitionIds[0],
        } } } as RpcResponse
    }
  }
}

async function main(): Promise<void> {
  const decksPayload = JSON.parse(await readFile(
    join(BRIDGE_ROOT, "generated", "generated_decks_v6.3.0.json"), "utf-8",
  )) as { decks: Array<{ characters: number[]; cards: number[] }> }
  const decks: [DeckConfig, DeckConfig] = [
    { characters: decksPayload.decks[0].characters, cards: decksPayload.decks[0].cards },
    { characters: decksPayload.decks[1].characters, cards: decksPayload.decks[1].cards },
  ]

  const data = getData("v6.3.0")
  const seed = 20260825
  const state = Game.createInitialState({
    decks: [
      { ...decks[0], shuffleSeed: seed + 1 },
      { ...decks[1], shuffleSeed: seed + 2 },
    ],
    data,
    randomSeed: seed,
  })
  const game = new Game(state)
  const io0 = new CaptureIO(0)
  const io1 = new CaptureIO(1)
  game.players[0].io = io0
  game.players[1].io = io1

  // 跑到一方拿到首个 action 请求即停（对局仍在后台挂着，进程退出即弃）
  const deadline = Date.now() + 30_000
  const started = game.start().catch(() => null)
  while (Date.now() < deadline) {
    if (io0.firstActionRequest && io0.firstNotification) break
    if (io1.firstActionRequest && io1.firstNotification) break
    await new Promise((r) => setImmediate(r))
  }
  void started

  const side: 0 | 1 = io0.firstActionRequest ? 0 : 1
  const io = side === 0 ? io0 : io1
  if (!io.firstActionRequest || !io.firstNotification) {
    throw new Error("30s 内未捕获到 action 请求")
  }

  await mkdir(OUT_DIR, { recursive: true })
  const out = {
    side,
    decks: decks.map((d) => d.cards),
    characters: decks.map((d) => d.characters),
    notification: io.firstNotification,
    rpcEvent: {
      type: "rpc",
      id: 1,
      request: io.firstActionRequest,
    },
  }
  const path = join(OUT_DIR, "capture.json")
  await writeFile(path, `${JSON.stringify(out)}\n`, "utf-8")
  console.log(`captured side=${side} -> ${path}`)
  process.exit(0)
}

await main()
