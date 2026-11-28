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
 * plan:chain-stats — 读 plan:batch 的 run 目录，输出**旗标链净贡献指标**
 * （第三轮实验提出的首要判据扩展；计算纯函数在 ../chain-stats.ts，run 目录读取在
 * ./chain-stats-io.ts）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm run plan:chain-stats <runDir> [--out <report.json>] [--side 0|1]
 *
 * - 无 `--out`：报告 JSON 打到 stdout（**不写任何文件**，保持 runDir 只读边界）；
 * - 有 `--out`：JSON 落 `<out>`，report.md 落同目录（`<out>` 非 `.json` 结尾时加
 *   `.md` 后缀），诊断行走 stderr。
 *
 * 两种 run 目录形态**自动分流**（判据 = run 目录有无 `portfolio.side<N>.json`）：
 * - 单树（v1）：`plan.side<N>.json` + `summary.json` + `game-<NNNN>/plan_trace.json`，行为逐字节不变；
 * - portfolio（两层组合）：general 树 = 归档的 `plan.side<N>.json`，各 single 树按 sidecar
 *   的 manifest 引用解析（run 目录 → 祖先目录 → 祖先子树有界搜索，见 chain-stats-io.ts）；
 *   各层分别跑同一链判据（ruleRef 带层前缀），链按旗标名跨层合并并标注 crossLayer。
 *
 * 授权边界：只读 runDir、只写 --out（与 plan:pattern-stats / plan:organize-export 同口径）。
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import {
  buildChainStatsPortfolioReport,
  buildChainStatsReport,
  renderChainStatsMarkdown,
  type ChainStatsReport,
} from "../chain-stats.js"
import { loadChainStatsRun } from "./chain-stats-io.js"

interface CliArgs {
  runDir: string
  out: string | null
  side: 0 | 1
}

const USAGE = "用法：pnpm run plan:chain-stats <runDir> [--out <report.json>] [--side 0|1]"

function parseChainStatsArgs(argv: readonly string[]): CliArgs {
  const args = argv.filter((a) => a !== "--")
  let runDir = ""
  let out: string | null = null
  let side: 0 | 1 = 0
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--out") {
      out = args[++i] ?? ""
      if (out === "") throw new Error(`--out 需要参数\n${USAGE}`)
    } else if (a === "--side") {
      const raw = args[++i]
      if (raw !== "0" && raw !== "1") throw new Error(`--side 需为 0|1，得到：${String(raw)}\n${USAGE}`)
      side = raw === "0" ? 0 : 1
    } else if (a.startsWith("--")) {
      throw new Error(`未知参数：${a}\n${USAGE}`)
    } else if (runDir === "") {
      runDir = a
    } else {
      throw new Error(`多余的位置参数：${a}\n${USAGE}`)
    }
  }
  if (runDir === "") throw new Error(USAGE)
  return { runDir, out, side }
}

/** markdown 落点：`.json` → 同目录同名 `.md`；其余后缀直接追加 `.md`（不覆盖 report.json） */
function chainStatsMarkdownPath(outPath: string): string {
  return outPath.endsWith(".json") ? `${outPath.slice(0, -".json".length)}.md` : `${outPath}.md`
}

/** 报告构造：单树 / portfolio 两条路径（计数口径相同，仅静态模型与增量键不同） */
function buildReport(input: Awaited<ReturnType<typeof loadChainStatsRun>>): ChainStatsReport {
  const common = {
    runDir: input.runDir,
    side: input.side,
    traces: input.gameTraces.map((g) => g.entries),
    games: input.gameTraces.length,
    summary: input.summary,
    warnings: input.warnings,
  }
  if (input.mode === "portfolio") {
    return buildChainStatsPortfolioReport({
      ...common,
      trees: input.trees,
      portfolioId: input.portfolioId,
      routing: input.routing,
      unresolvedLayers: input.unresolvedSingles,
    })
  }
  return buildChainStatsReport({ ...common, plan: input.plan })
}

async function main(): Promise<void> {
  const args = parseChainStatsArgs(process.argv.slice(2))
  const input = await loadChainStatsRun(args.runDir, args.side)
  const report = buildReport(input)
  const json = `${JSON.stringify(report, null, 2)}\n`
  const t = report.totals
  const portfolioLine = report.portfolio === undefined
    ? ""
    : ` portfolioId=${report.portfolio.portfolioId ?? "?"}`
      + ` routing=${report.portfolio.routed.mode === "single" ? `single:${report.portfolio.routed.label}` : "general-only"}`
      + ` 层=${report.portfolio.layers.length} zeroChainLayers=${report.portfolio.zeroChainLayers}`
      + `${report.portfolio.unresolvedLayers.length > 0 ? ` ⚠ 未装载层=${report.portfolio.unresolvedLayers.length}` : ""}`
  const line = `[plan:chain-stats] side=${report.side} planId=${report.planId} games=${report.games} 链=${report.chains.length}`
    + ` flagsSet=${t.flagsSet} deadEnd=${t.deadEndFlags} orphan=${t.orphanReads} diluted=${t.dilutedReaders} inversePairs=${t.inversePairs}`
    + portfolioLine
    + `${report.zeroChainPlan
      ? report.portfolio === undefined
        ? " ⚠ zeroChainPlan（该树无旗标链，0链计数+1）"
        : " ⚠ zeroChainPlan（组合无旗标链，0链计数+1）"
      : ""}`

  if (args.out === null) {
    process.stdout.write(json)
    console.error(`${line}\n[plan:chain-stats] 无 --out：报告 JSON 已打至 stdout（不落盘）；需要 report.md 请给 --out <report.json>`)
    return
  }
  const outPath = resolve(args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, json, "utf-8")
  const mdPath = chainStatsMarkdownPath(outPath)
  writeFileSync(mdPath, renderChainStatsMarkdown(report), "utf-8")
  console.error(`${line}\n[plan:chain-stats] ${outPath} + ${mdPath}`)
}

try {
  await main()
} catch (e) {
  console.error(`[plan:chain-stats] ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}
