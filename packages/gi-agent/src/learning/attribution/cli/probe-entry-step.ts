// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * probe-entry-step — W3.1 侦察（定向）：对某个 entry 逐一 step 每个合法候选，
 * 打印 step 落点与后续 entry 的紧凑指纹对照，定位「实际行动推断失败」的成因。
 *
 * 用法：
 *   pnpm exec gnx .../probe-entry-step.ts --run-dir <dir> --entry 4 [--span 5]
 */

import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, deserializeGameStateLog, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ActionValidity } from "@gi-tcg/typings"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import { getCachedLegalActionsWithMeta } from "../../../runtime/adapters/legal-actions-cache.js"

function parseCli() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      entry: { type: "string" },
      span: { type: "string", default: "5" },
    },
    strict: true,
  })
  if (!values["run-dir"] || values.entry == null) {
    console.error("缺少 --run-dir / --entry")
    process.exit(1)
  }
  return {
    runDir: resolve(values["run-dir"]!),
    entry: Number.parseInt(values.entry!, 10),
    span: Number.parseInt(values.span!, 10),
  }
}

function fingerprint(state: GameState): string {
  const players = state.players.map((p) => {
    const hp = p.characters.map((c) => c.variables.health).join("/")
    const alive = p.characters.filter((c) => c.variables.alive).length
    return `hp[${hp}]alive${alive}dice${p.dice.length}hand${p.hands.length}sup${p.supports.length}sum${p.summons.length}`
  })
  return (
    `r${state.roundNumber} ${state.phase} turn=${state.currentTurn} winner=${state.winner ?? "-"} ` +
    `${players[0]} | ${players[1]}`
  )
}

async function main() {
  const cli = parseCli()
  const rawLog = JSON.parse(await readFile(join(cli.runDir, "game_state_log.json"), "utf-8"))
  const data = getData(CURRENT_VERSION)
  const entries = deserializeGameStateLog(data, rawLog)
  const sim = new SimAdapter(data)

  const entry = entries[cli.entry]!
  console.log(`## entry#${cli.entry} ${fingerprint(entry.state)} canResume=${entry.canResume}`)
  console.log(
    `   mutations: ${(entry.mutations ?? []).map((m) => (m as { type?: string }).type).join(",") || "(none)"}`,
  )
  console.log("")
  console.log("### 后续 entry 指纹")
  for (let j = cli.entry + 1; j < Math.min(cli.entry + 1 + cli.span, entries.length); j++) {
    const e = entries[j]!
    console.log(`  #${j} r=${e.canResume ? "y" : "n"} ${fingerprint(e.state)}`)
    console.log(
      `      muts: ${(e.mutations ?? []).map((m) => (m as { type?: string }).type).join(",") || "(none)"}`,
    )
  }

  const meta = await getCachedLegalActionsWithMeta(entry.state)
  const full = meta.full
  console.log("")
  console.log("### 逐候选 step 落点")
  for (let idx = 0; idx < full.length; idx++) {
    const a = full[idx]!
    if (a.validity !== ActionValidity.VALID) continue
    let desc = a.type
    const stepped = await sim.step(entry.state, idx, full)
    console.log(`  #${idx} ${desc} → ${fingerprint(stepped.newState)}`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
