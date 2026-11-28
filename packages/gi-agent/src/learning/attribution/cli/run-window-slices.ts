// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * run-window-slices — L1 窗口层切片器：从一局的状态日志切出「行动窗口」。
 *
 * 用法（仓库根目录；不要带 NODE_ENV=development）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/run-window-slices.ts \
 *     --run-dir output/attribution-testdata/game-0001 [--out <dir>] \
 *     [--max-steps 6] [--min-steps 2] [--max-candidates 16] [--probe-ambiguity]
 *
 * 输出：<out>/window-slices.json（WindowSliceSetV1）+ window-slices.md（人读表）
 *
 * 口径：窗口 = 同一 round 内同一行动方的真行动序列（combat-windows 的 shouldSplitSequence
 * 判据）；真行动决策点由「存在合法候选 step 后与后续暂停点语义指纹相同」机械判定。
 */

import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import {
  buildWindowSliceSet,
  extractDecisionPoints,
  sliceWindows,
} from "../window-slices.js"
import type { WindowSliceSetV1 } from "../types.js"

function parseCli() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      out: { type: "string", default: "" },
      "max-steps": { type: "string", default: "6" },
      "min-steps": { type: "string", default: "2" },
      "max-candidates": { type: "string", default: "16" },
      "target-span": { type: "string", default: "4" },
      "probe-ambiguity": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
    },
    strict: true,
  })
  if (!values["run-dir"]) {
    console.error("缺少 --run-dir <game 目录（含 game_state_log.json）>")
    process.exit(1)
  }
  return {
    runDir: resolve(values["run-dir"]!),
    out: values.out!,
    maxSteps: Number.parseInt(values["max-steps"]!, 10),
    minSteps: Number.parseInt(values["min-steps"]!, 10),
    maxCandidates: Number.parseInt(values["max-candidates"]!, 10),
    targetSpan: Number.parseInt(values["target-span"]!, 10),
    probeAmbiguity: values["probe-ambiguity"]!,
    quiet: values.quiet!,
  }
}

export function formatWindowSliceSet(set: WindowSliceSetV1): string {
  const lines: string[] = []
  lines.push(`# L1 窗口切片 ${set.game_id}`)
  lines.push("")
  lines.push(
    `来源 state_log_replay ｜ run-dir \`${set.run_dir}\` ｜ ` +
      `action 暂停点 ${set.action_resumable_entries} ｜ 真行动决策点 ${set.decision_points} ｜ 窗口 ${set.windows.length}`,
  )
  lines.push("")
  for (const w of set.windows) {
    lines.push(
      `## ${w.window_id}（round ${w.round} side ${w.side}，${w.steps.length}/${w.decisions_in_round} 步）`,
    )
    lines.push("")
    lines.push("| # | entry | 行动 | slate | 合法 | 命中 entry | 同指纹候选 |")
    lines.push("|---|---|---|---|---|---|---|")
    for (const s of w.steps) {
      lines.push(
        `| ${s.step_index} | #${s.entry_index} | ${s.identity} | ${s.slate_size} | ${s.valid_action_count} | ` +
          `#${s.matched_entry_index} | ${s.ambiguous_candidates} |`,
      )
    }
    if (w.notes.length > 0) {
      lines.push("")
      for (const n of w.notes) lines.push(`- note: ${n}`)
    }
    lines.push("")
  }
  if (set.warnings.length > 0) {
    lines.push("## warnings")
    for (const w of set.warnings) lines.push(`- ${w}`)
  }
  return lines.join("\n")
}

export async function extractWindowSlicesForRunDir(args: {
  runDir: string
  maxSteps: number
  minSteps: number
  maxCandidates: number
  targetSpan: number
  probeAmbiguity: boolean
  onProgress?: (done: number, total: number) => void
}): Promise<{ set: WindowSliceSetV1; gameId: string }> {
  const rawLog = JSON.parse(await readFile(join(args.runDir, "game_state_log.json"), "utf-8"))
  let gameId = args.runDir.split(/[\\/]/).pop() ?? "unknown"
  try {
    const meta = JSON.parse(await readFile(join(args.runDir, "meta.json"), "utf-8")) as {
      game_id?: string
    }
    if (meta.game_id) gameId = meta.game_id
  } catch {
    // meta 可选
  }
  const data = getData(CURRENT_VERSION)
  const entries = deserializeGameStateLog(data, rawLog)
  const sim = new SimAdapter(data)
  const extraction = await extractDecisionPoints(entries, sim, {
    maxCandidatesPerProbe: args.maxCandidates,
    targetSpan: args.targetSpan,
    probeAmbiguity: args.probeAmbiguity,
    onProgress: args.onProgress,
  })
  const windows = sliceWindows(extraction.points, gameId, {
    maxStepsPerWindow: args.maxSteps,
    minStepsPerWindow: args.minSteps,
  })
  const actionResumable = entries.filter(
    (e) => e.canResume && e.state.phase === "action",
  ).length
  return {
    set: buildWindowSliceSet({
      runDir: args.runDir,
      gameId,
      actionResumableEntries: actionResumable,
      extraction,
      windows,
    }),
    gameId,
  }
}

async function main() {
  const cli = parseCli()
  const log = (...args: unknown[]) => {
    if (!cli.quiet) console.error("[window-slices]", ...args)
  }
  const { set } = await extractWindowSlicesForRunDir({
    runDir: cli.runDir,
    maxSteps: cli.maxSteps,
    minSteps: cli.minSteps,
    maxCandidates: cli.maxCandidates,
    targetSpan: cli.targetSpan,
    probeAmbiguity: cli.probeAmbiguity,
    onProgress: (done, total) => {
      if (!cli.quiet && (done % 10 === 0 || done === total)) log(`探测 ${done}/${total}`)
    },
  })
  const outDir = cli.out ? resolve(cli.out) : join(cli.runDir, "window-slices")
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, "window-slices.json"), `${JSON.stringify(set, null, 2)}\n`, "utf-8")
  await writeFile(join(outDir, "window-slices.md"), `${formatWindowSliceSet(set)}\n`, "utf-8")
  console.log(
    JSON.stringify(
      {
        game_id: set.game_id,
        action_resumable_entries: set.action_resumable_entries,
        decision_points: set.decision_points,
        windows: set.windows.length,
        window_shapes: set.windows.map((w) => `${w.window_id}:${w.steps.length}`),
        out: outDir,
      },
      null,
      2,
    ),
  )
}

// 直接执行时才跑 main（供其它 CLI 复用本模块的抽取函数）
if (process.argv[1] && /run-window-slices\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
