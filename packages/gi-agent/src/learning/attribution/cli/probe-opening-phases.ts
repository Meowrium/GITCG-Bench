// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * probe-opening-phases — W2.2 调研探针：开局相位（initHands / initActives / roll）
 * 的 canResume 断点分布，以及「从这些断点续打」的可行性实测。
 *
 * 用法（仓库根目录，不要带 NODE_ENV=development）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/probe-opening-phases.ts \
 *     --root output/attribution-testdata [--games 3] [--rollouts 2] [--timeout-ms 20000] \
 *     [--resume true|false]
 *
 * 输出：stdout 一张逐 entry 表 + 逐相位计数 + 续打可行性结果（纯只读探针，不落盘）。
 */

import { readFile, readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { estimatePotential } from "../potential.js"

/** 开局相位（W2.2 关注的非 action 相位）。 */
const OPENING_PHASES = new Set(["initHands", "initActives", "roll"])

async function main() {
  const { values } = parseArgs({
    options: {
      root: { type: "string", default: "output/attribution-testdata" },
      games: { type: "string", default: "3" },
      rollouts: { type: "string", default: "2" },
      "timeout-ms": { type: "string", default: "20000" },
      resume: { type: "string", default: "true" },
      /** 也试续打 canResume=false 的断点（IO 请求中态；仅供可行性研究，不进管线）。 */
      "include-nonresumable": { type: "boolean", default: false },
    },
    strict: true,
  })
  const root = resolve(values.root!)
  const gameLimit = Number.parseInt(values.games!, 10)
  const rollouts = Number.parseInt(values.rollouts!, 10)
  const timeoutMs = Number.parseInt(values["timeout-ms"]!, 10)
  const doResume = values.resume !== "false"
  const includeNonResumable = values["include-nonresumable"]!

  const data = getData(CURRENT_VERSION)
  const dirs = (await readdir(root, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && /^game-\d+$/.test(d.name))
    .map((d) => d.name)
    .sort()
    .slice(0, gameLimit)

  for (const dir of dirs) {
    const rawLog = JSON.parse(await readFile(join(root, dir, "game_state_log.json"), "utf-8"))
    const entries = deserializeGameStateLog(data, rawLog)
    const byPhase = new Map<string, { total: number; resumable: number }>()
    for (const e of entries) {
      const slot = byPhase.get(e.state.phase) ?? { total: 0, resumable: 0 }
      slot.total++
      if (e.canResume) slot.resumable++
      byPhase.set(e.state.phase, slot)
    }
    console.log(`\n== ${dir}: ${entries.length} entries ==`)
    console.log(
      "  相位分布: " +
        [...byPhase.entries()].map(([p, s]) => `${p} ${s.resumable}/${s.total}`).join("  "),
    )
    console.log("  idx  phase       canResume  round  currentTurn")
    entries.slice(0, 14).forEach((e, i) => {
      console.log(
        `  ${String(i).padStart(3)}  ${e.state.phase.padEnd(10)}  ` +
          `${String(e.canResume).padEnd(9)}  ${String(e.state.roundNumber).padEnd(5)}  ${e.state.currentTurn}`,
      )
    })

    // 开局相位断点（首决策点之前的 canResume 断点 = 管线实际纳入的开局段）
    const openingPoints = entries
      .map((e, index) => ({ e, index }))
      .filter(({ e }) => e.canResume && OPENING_PHASES.has(e.state.phase))
    console.log(
      `  开局相位 canResume 断点 ${openingPoints.length} 个：` +
        openingPoints.map((p) => `#${p.index}(${p.e.state.phase})`).join(" "),
    )
    // 开局段 = 首个 action 决策点之前的全部 canResume 断点（= CLI --include-opening 口径）
    const firstAction = entries.findIndex((e) => e.canResume && e.state.phase === "action")
    const openingPrefix = firstAction > 0
      ? entries
          .map((e, index) => ({ e, index }))
          .slice(0, firstAction)
          .filter(({ e }) => e.canResume && OPENING_PHASES.has(e.state.phase))
      : []
    console.log(
      `  开局段（首 action 决策点 #${firstAction} 之前）= ` +
        openingPrefix.map((p) => `#${p.index}(${p.e.state.phase})`).join(" "),
    )
    if (includeNonResumable) {
      const mid = entries
        .map((e, index) => ({ e, index }))
        .slice(0, Math.max(0, firstAction))
        .filter(({ e }) => !e.canResume)
      for (const { e, index } of mid) {
        try {
          const phi = await estimatePotential(e.state, {
            perspective: 0,
            rollouts,
            pairedSeedSet: "opening-probe",
            batchSize: Math.max(1, rollouts),
            stateRef: `${dir}#${index}`,
            timeoutMs,
            data,
          })
          console.log(`    非 canResume #${index} ${e.state.phase} → OK Φ=${phi.win_rate.toFixed(3)} draws=${phi.draws}/${phi.rollouts}`)
        } catch (err) {
          console.log(
            `    非 canResume #${index} ${e.state.phase} → THROW ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    }

    if (!doResume) continue
    for (const { e, index } of openingPoints) {
      const t0 = Date.now()
      try {
        const phi = await estimatePotential(e.state, {
          perspective: 0,
          rollouts,
          pairedSeedSet: "opening-probe",
          batchSize: Math.max(1, rollouts),
          stateRef: `${dir}#${index}`,
          timeoutMs,
          data,
        })
        console.log(
          `    resume #${index} ${e.state.phase} → OK Φ=${phi.win_rate.toFixed(3)} ` +
            `draws=${phi.draws}/${phi.rollouts} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
        )
      } catch (err) {
        console.log(
          `    resume #${index} ${e.state.phase} → THROW ${err instanceof Error ? err.message : String(err)} ` +
            `(${((Date.now() - t0) / 1000).toFixed(1)}s)`,
        )
      }
    }
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
