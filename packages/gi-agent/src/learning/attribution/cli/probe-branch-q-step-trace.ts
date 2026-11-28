// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * probe-branch-q-step-trace — 内联 sim.step 逻辑并打印每次 pause/错误
 */

import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, Game, deserializeGameStateLog, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"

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

  const sim = new SimAdapter(data)
  const legalActions = await sim.legalActions(entry.state)
  const action = legalActions[candidateIndex]
  console.log(`候选 #${candidateIndex}: ${action?.type}, 合法总数 ${legalActions.length}`)

  // 逐候选打印 step 后的 phase/winner
  for (let i = 0; i < legalActions.length; i++) {
    const a = legalActions[i]!
    try {
      const stepped = await sim.step(entry.state, i, legalActions)
      const ns = stepped.newState as GameState
      console.log(
        `  #${i} ${a.type} -> phase=${ns.phase} turn=${ns.currentTurn} winner=${ns.winner} ` +
          `p0HP=${ns.players[0].characters.map((c) => c.variables.health)} p1HP=${ns.players[1].characters.map((c) => c.variables.health)}`,
      )
    } catch (e) {
      console.log(`  #${i} ${a.type} -> STEP 抛错: ${e instanceof Error ? e.message : e}`)
    }
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
