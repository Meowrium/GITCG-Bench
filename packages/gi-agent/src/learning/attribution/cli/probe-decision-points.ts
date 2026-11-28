// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * probe-decision-points — W3.1 侦察：判定 state log 里哪些 canResume entry
 * 是**真行动决策点**（存在合法候选、且能机械推断出实际行动）。
 *
 * 用法（仓库根目录；不要带 NODE_ENV=development）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/probe-decision-points.ts \
 *     --run-dir output/attribution-testdata/game-0001 [--from 0] [--to 40] [--json]
 */

import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  serializeGameStateLog,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ActionValidity } from "@gi-tcg/typings"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import { getCachedLegalActionsWithMeta } from "../../../runtime/adapters/legal-actions-cache.js"
import type { ActionInfoWithModification } from "../../../runtime/adapters/internal-types.js"

function parseCli() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      from: { type: "string", default: "0" },
      to: { type: "string", default: "100000" },
      json: { type: "boolean", default: false },
      "max-steps": { type: "string", default: "24" },
    },
    strict: true,
  })
  if (!values["run-dir"]) {
    console.error("缺少 --run-dir")
    process.exit(1)
  }
  return {
    runDir: resolve(values["run-dir"]!),
    from: Number.parseInt(values.from!, 10),
    to: Number.parseInt(values.to!, 10),
    json: values.json!,
    maxSteps: Number.parseInt(values["max-steps"]!, 10),
  }
}

function signatureOf(state: GameState): string {
  return JSON.stringify(serializeGameStateLog([{ state, canResume: true }]))
}

function actionDescriptor(action: ActionInfoWithModification | undefined): string {
  if (!action) return "?"
  switch (action.type) {
    case "useSkill":
      return `useSkill#${action.skill.definition.id}`
    case "playCard":
      return `playCard#${action.skill.caller.definition.id}`
    case "elementalTuning":
      return `tune#${action.card.definition.id}`
    case "switchActive":
      return `switch#${action.to.definition.id}`
    case "declareEnd":
      return "declareEnd"
    default:
      return String((action as { type?: string }).type)
  }
}

async function main() {
  const cli = parseCli()
  const rawLog = JSON.parse(await readFile(join(cli.runDir, "game_state_log.json"), "utf-8"))
  const data = getData(CURRENT_VERSION)
  const entries = deserializeGameStateLog(data, rawLog)
  const sim = new SimAdapter(data)

  const rows: Record<string, unknown>[] = []
  for (let i = cli.from; i < Math.min(cli.to, entries.length); i++) {
    const entry = entries[i]
    if (!entry?.canResume || entry.state.phase !== "action") continue
    const state = entry.state
    const slateMeta = await getCachedLegalActionsWithMeta(state)
    const full = slateMeta.full
    const validFullIndices = full
      .map((a, idx) => (a.validity === ActionValidity.VALID ? idx : -1))
      .filter((idx) => idx >= 0)
    const sig = signatureOf(state)
    // 候选目标 = 后续 4 条**任意** entry（含非 canResume）中首个签名不同者
    const targets: Array<{ j: number; sig: string }> = []
    for (let j = i + 1; j < Math.min(i + 5, entries.length); j++) {
      const cand = entries[j]
      if (!cand) continue
      const s = signatureOf(cand.state)
      if (s !== sig) targets.push({ j, sig: s })
    }
    let actual: number | null = null
    let matchedJ: number | null = null
    for (const idx of validFullIndices.slice(0, cli.maxSteps)) {
      const stepped = await sim.step(state, idx, full)
      const s = signatureOf(stepped.newState)
      const hit = targets.find((t) => t.sig === s)
      if (hit) {
        actual = idx
        matchedJ = hit.j
        break
      }
    }
    rows.push({
      index: i,
      round: state.roundNumber,
      turn: state.currentTurn,
      slate: full.length,
      valid: validFullIndices.length,
      actual,
      actual_desc: actual != null ? actionDescriptor(full[actual]) : null,
      matched_entry: matchedJ,
      target_resumable: matchedJ != null ? entries[matchedJ]?.canResume === true : null,
    })
  }

  if (cli.json) {
    console.log(JSON.stringify(rows, null, 2))
    return
  }
  console.log("| idx | round | turn | slate | valid | actual | desc | →entry | resumable |")
  console.log("|---|---|---|---|---|---|---|---|---|")
  for (const r of rows) {
    console.log(
      `| ${r.index} | ${r.round} | ${r.turn} | ${r.slate} | ${r.valid} | ${r.actual ?? "-"} | ${r.actual_desc ?? "-"} | ` +
        `${r.matched_entry ?? "-"} | ${r.target_resumable ?? "-"} |`,
    )
  }
  const real = rows.filter((r) => r.actual != null)
  console.log(`\n可机械推断实际行动的点：${real.length}/${rows.length}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
