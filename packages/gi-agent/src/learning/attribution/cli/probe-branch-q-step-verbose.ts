// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * probe-branch-q-step-verbose — 完整复刻 sim.step 的 stub IO，但打印错误与 pause 序列
 */

import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, Game, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import type { RpcResponse } from "@gi-tcg/typings"
import { chooseDice } from "@gi-tcg/utils"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import { getCachedLegalActionsWithMeta } from "../../../runtime/adapters/legal-actions-cache.js"

async function main() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      entry: { type: "string" },
      candidate: { type: "string" },
    },
    strict: true,
  })
  const runDir = resolve(values["run-dir"]!)
  const entryIndex = Number(values.entry)
  const candidateIndex = Number(values.candidate)

  const data = getData(CURRENT_VERSION)
  const rawLog = JSON.parse(await readFile(`${runDir}/game_state_log.json`, "utf-8"))
  const entries = deserializeGameStateLog(data, rawLog)
  const entry = entries[entryIndex]
  if (!entry) throw new Error(`entry ${entryIndex} missing`)
  const state = entry.state

  const sim = new SimAdapter(data)
  const actions = await sim.legalActions(state)
  const actionInfo = actions[candidateIndex]
  if (!actionInfo) throw new Error(`candidate ${candidateIndex} missing`)
  console.log(`候选 #${candidateIndex}: ${actionInfo.type}`)

  const who = state.currentTurn as 0 | 1
  const game = new Game(state, {
    logger: {
      log: (t: unknown, v: unknown) => console.log(`  [log] ${String(v)}`),
      subLog: (t: unknown, v: unknown) => ({ [Symbol.dispose]: () => {} }),
    },
  } as never)
  let actionSubmitted = false
  const selectedDice = actionInfo.autoSelectedDice?.length
    ? [...actionInfo.autoSelectedDice]
    : state.players[who].dice.filter((_, i) => chooseDice(actionInfo.cost, state.players[who].dice)[i])

  const rpcResp = (method: string, value: unknown): RpcResponse =>
    ({ response: { $case: method, value } }) as unknown as RpcResponse

  const makeIo = (playerWho: 0 | 1) => ({
    notify: (notification: { mutation?: Array<{ mutation?: unknown }> }) => {
      for (const m of notification.mutation ?? []) {
        if (m.mutation) console.log(`  [mut->p${playerWho}]`, JSON.stringify(m.mutation).slice(0, 300))
      }
    },
    rpc: async (request: { request?: { $case?: string; value?: unknown } }): Promise<RpcResponse> => {
      const method = request.request?.$case
      console.log(`  [rpc] who=${playerWho} method=${method}`)
      switch (method) {
        case "action": {
          if (!actionSubmitted && playerWho === who) {
            actionSubmitted = true
            return rpcResp("action", { chosenActionIndex: candidateIndex, usedDice: selectedDice })
          }
          const meta = await getCachedLegalActionsWithMeta(game.state)
          return rpcResp("action", { chosenActionIndex: meta.declareEndIndexFull, usedDice: [] })
        }
        case "chooseActive": {
          const candidates = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
          return rpcResp("chooseActive", { activeCharacterId: candidates[0] ?? 0 })
        }
        case "selectCard": {
          const candidates = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
          return rpcResp("selectCard", { selectedDefinitionId: candidates[0] ?? 0 })
        }
        case "rerollDice":
          return rpcResp("rerollDice", { diceToReroll: [] })
        case "switchHands":
          return rpcResp("switchHands", { removedHandIds: [] })
        default:
          throw new Error(`Unexpected RPC method: ${method}`)
      }
    },
  })
  game.players[0].io = makeIo(0) as never
  game.players[1].io = makeIo(1) as never

  let pauseCount = 0
  game.onIoError = (e) => {
    console.log(`  [IoError] who=${(e as { who?: unknown }).who} msg=${(e as Error).message}`)
  }
  game.onPause = async (pauseState) => {
    pauseCount++
    console.log(`  [pause #${pauseCount}] phase=${pauseState.phase} turn=${pauseState.currentTurn} winner=${pauseState.winner}`)
    if (actionSubmitted && pauseCount > 1) {
      console.log(`  [terminate]`)
      game.terminate()
    }
  }

  try {
    const winner = await game.start()
    console.log(`start() 正常返回 winner=${winner}`)
  } catch (e) {
    console.log(`start() 拒绝: ${e instanceof Error ? `${e.constructor.name}: ${e.message}` : e}`)
  }
  const ns = game.state
  console.log(`final: phase=${ns.phase} winner=${ns.winner}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
