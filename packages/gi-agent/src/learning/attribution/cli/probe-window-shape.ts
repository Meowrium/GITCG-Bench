// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * probe-window-shape — W3.1 L1 窗口层前置侦察：把 game_state_log 的
 * canResume 决策点形态 dump 成人读表（回合 / 相位 / 行动方 / 变异摘要）。
 *
 * 用途：确认「窗口切片」在**归因管线自己的数据源**上的可行语义
 * （combat-windows 的历史产物是 runtime-plans 会话产物，本机不存在；
 * L1 必须能从 game_state_log 直接切窗口，故先看形态）。
 *
 * 用法（仓库根目录；不要带 NODE_ENV=development）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/probe-window-shape.ts \
 *     --run-dir output/attribution-testdata/game-0001 [--all] [--json]
 */

import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

function parseCli() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      all: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
  })
  if (!values["run-dir"]) {
    console.error("缺少 --run-dir <game 目录>")
    process.exit(1)
  }
  return { runDir: resolve(values["run-dir"]!), all: values.all!, json: values.json! }
}

async function main() {
  const cli = parseCli()
  const rawLog = JSON.parse(await readFile(join(cli.runDir, "game_state_log.json"), "utf-8"))
  const data = getData(CURRENT_VERSION)
  const entries = deserializeGameStateLog(data, rawLog)

  const rows = entries.map((entry, index) => ({
    index,
    canResume: entry.canResume,
    phase: entry.state.phase,
    round: entry.state.roundNumber,
    currentTurn: entry.state.currentTurn,
    winner: entry.state.winner,
    mutations: entry.mutations?.length ?? 0,
    mutationTypes: (entry.mutations ?? [])
      .slice(0, 4)
      .map((m) => (m as { type?: string }).type ?? "?")
      .join(","),
  }))

  if (cli.json) {
    console.log(JSON.stringify(rows, null, 2))
    return
  }

  const shown = cli.all ? rows : rows.filter((r) => r.canResume)
  console.log(`# ${cli.runDir} —— ${rows.length} 条 entry（canResume ${rows.filter((r) => r.canResume).length}）`)
  console.log("| idx | r? | phase | round | turn | winner | muts | types |")
  console.log("|---|---|---|---|---|---|---|---|")
  for (const r of shown) {
    console.log(
      `| ${r.index} | ${r.canResume ? "y" : "-"} | ${r.phase} | ${r.round} | ${r.currentTurn ?? "-"} | ` +
        `${r.winner ?? "-"} | ${r.mutations} | ${r.mutationTypes} |`,
    )
  }

  // 同行动方连续段统计（窗口切片候选语义：same round + same actor + contiguous action points）
  const actionPoints = rows.filter((r) => r.canResume && r.phase === "action")
  const runs: Array<{ round: number; turn: number; start: number; len: number }> = []
  for (const p of actionPoints) {
    const last = runs[runs.length - 1]
    if (last && last.round === p.round && last.turn === p.currentTurn) {
      last.len += 1
    } else {
      runs.push({ round: p.round, turn: p.currentTurn ?? -1, start: p.index, len: 1 })
    }
  }
  console.log("")
  console.log(
    `## 同行动方连续段（action 决策点）共 ${runs.length} 段；长度分布 ` +
      JSON.stringify(
        runs.reduce<Record<string, number>>((acc, r) => {
          acc[r.len] = (acc[r.len] ?? 0) + 1
          return acc
        }, {}),
      ),
  )
  for (const r of runs) {
    console.log(`- round ${r.round} side ${r.turn} start#${r.start} len=${r.len}`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
