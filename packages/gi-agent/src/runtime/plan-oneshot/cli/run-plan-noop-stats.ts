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
 * plan:noop-stats — 读 plan:batch 的 run 目录，输出**零收益施放（no-op cast）读数**
 * （判据纯函数在 ../noop-cast.ts，run 目录读取在 ./noop-cast-io.ts；run 目录解析复用
 * ./chain-stats-io.ts 的 `listGameDirs` / `traceFileNameOf`）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm run plan:noop-stats <runDir> [--out <report.json>] [--side 0|1] [--window 1|3]
 *
 * - 无 `--out`：报告 JSON 打到 stdout（**不写任何文件**，保持 runDir 只读边界）；
 * - 有 `--out`：JSON 落 `<out>`，report.md 落同目录（`<out>` 非 `.json` 结尾时加 `.md` 后缀）；
 * - 诊断行走 stderr。
 *
 * 判据（口径见 ../noop-cast.ts 头注释）：`oppHpDelta < 0`（对手掉血，符号铁律）
 * ∨ `boardDelta > 0`（本侧场面增）∨ `energyDelta > 0`（充能净增，可测时）⇒ 有收益，
 * 三者皆否 = 零收益。窗口缺省单步（三步实测无差，`--window 3` 供复核）。
 *
 * 授权边界：只读 runDir、只写 --out（与 plan:chain-stats / plan:mesh-stats / plan:pattern-stats 同口径）。
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { aggregateNoopCasts, renderNoopCastLine, renderNoopCastMarkdown, type NoopCastSide } from "../noop-cast.js"
import { loadNoopCastRun } from "./noop-cast-io.js"

interface CliArgs {
  runDir: string
  out: string | null
  side: NoopCastSide
  window: 1 | 3
}

const USAGE = "用法：pnpm run plan:noop-stats <runDir> [--out <report.json>] [--side 0|1] [--window 1|3]"

function parseNoopStatsArgs(argv: readonly string[]): CliArgs {
  const args = argv.filter((a) => a !== "--")
  let runDir = ""
  let out: string | null = null
  let side: NoopCastSide = 0
  let window: 1 | 3 = 1
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--out") {
      out = args[++i] ?? ""
      if (out === "") throw new Error(`--out 需要参数\n${USAGE}`)
    } else if (a === "--side") {
      const raw = args[++i]
      if (raw !== "0" && raw !== "1") throw new Error(`--side 需为 0|1，得到：${String(raw)}\n${USAGE}`)
      side = raw === "0" ? 0 : 1
    } else if (a === "--window") {
      const raw = args[++i]
      if (raw !== "1" && raw !== "3") throw new Error(`--window 需为 1|3，得到：${String(raw)}\n${USAGE}`)
      window = raw === "1" ? 1 : 3
    } else if (a.startsWith("--")) {
      throw new Error(`未知参数：${a}\n${USAGE}`)
    } else if (runDir === "") {
      runDir = a
    } else {
      throw new Error(`多余的位置参数：${a}\n${USAGE}`)
    }
  }
  if (runDir === "") throw new Error(USAGE)
  return { runDir, out, side, window }
}

/** markdown 落点：`.json` → 同目录同名 `.md`；其余后缀直接追加 `.md`（不覆盖 report.json） */
function noopStatsMarkdownPath(outPath: string): string {
  return outPath.endsWith(".json") ? `${outPath.slice(0, -".json".length)}.md` : `${outPath}.md`
}

async function main(): Promise<void> {
  const args = parseNoopStatsArgs(process.argv.slice(2))
  const input = await loadNoopCastRun(args.runDir, args.side, { window: args.window })
  const report = aggregateNoopCasts({
    rows: input.games.flatMap((g) => g.rows),
    side: input.side,
    perspective: input.perspective,
    mirroredGames: input.mirroredGames,
    games: input.games.length,
    runDir: input.runDir,
    window: input.window,
    warnings: input.warnings,
  })
  const json = `${JSON.stringify(report, null, 2)}\n`
  const line = `[plan:noop-stats] ${renderNoopCastLine(report)}`
    + ` window=${report.window ?? 1}`
    + `${report.warnings.length > 0 ? ` ⚠ 告警=${report.warnings.length}` : ""}`

  if (args.out === null) {
    process.stdout.write(json)
    console.error(`${line}\n[plan:noop-stats] 无 --out：报告 JSON 已打至 stdout（不落盘）；需要 report.md 请给 --out <report.json>`)
    if (report.warnings.length > 0) for (const w of report.warnings) console.error(`[plan:noop-stats] 告警: ${w}`)
    return
  }
  const outPath = resolve(args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, json, "utf-8")
  const mdPath = noopStatsMarkdownPath(outPath)
  writeFileSync(mdPath, renderNoopCastMarkdown(report), "utf-8")
  console.error(`${line}\n[plan:noop-stats] ${outPath} + ${mdPath}`)
  if (report.warnings.length > 0) for (const w of report.warnings) console.error(`[plan:noop-stats] 告警: ${w}`)
}

try {
  await main()
} catch (e) {
  console.error(`[plan:noop-stats] ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}
