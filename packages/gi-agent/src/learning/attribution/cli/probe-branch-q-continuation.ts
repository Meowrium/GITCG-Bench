// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * probe-branch-q-continuation — 调试：step 某候选后直接续打，打印真实错误
 */

import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, Game, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import { BaselinePolicy } from "../../../runtime/policy/baseline-policy.js"
import { PolicyPlayerIO } from "../../../runtime/io/policy-player-io.js"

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
  console.log(`候选 #${candidateIndex}: ${action?.type}`)
  const stepped = await sim.step(entry.state, candidateIndex, legalActions)
  const ns = stepped.newState
  console.log(`stepped: phase=${ns.phase} round=${ns.roundNumber} turn=${ns.currentTurn} winner=${ns.winner}`)
  console.log(`  p0 HP=${ns.players[0].characters.map((c) => c.variables.health)} dice=${ns.players[0].dice.length} hand=${ns.players[0].hands.length}`)
  console.log(`  p1 HP=${ns.players[1].characters.map((c) => c.variables.health)} dice=${ns.players[1].dice.length} hand=${ns.players[1].hands.length}`)

  const game = new Game(ns)
  const ioA = new PolicyPlayerIO({ side: 0, policy: new BaselinePolicy(), searchOptions: { enabled: false } })
  const ioB = new PolicyPlayerIO({ side: 1, policy: new BaselinePolicy(), searchOptions: { enabled: false } })
  ioA.attachGameContext({ data, stateProvider: () => game.state })
  ioB.attachGameContext({ data, stateProvider: () => game.state })
  game.players[0].io = ioA
  game.players[1].io = ioB

  try {
    const winner = await Promise.race([
      game.start(),
      new Promise<null>((res) => setTimeout(() => res(null), 20_000)),
    ])
    console.log(`winner=${winner}`)
  } catch (e) {
    console.error(`续打抛错:`, e instanceof Error ? e.message : e)
    if (e instanceof Error && e.stack) console.error(e.stack.split("\n").slice(0, 8).join("\n"))
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
