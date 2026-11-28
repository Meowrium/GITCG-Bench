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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * plan:mesh-stats — 读 plan:batch 的 run 目录，输出 **GamePlanV2 意图网的静态 + trace 读数**
 * （设计 §6.1/§6.2/§6.3 的 P3 腿；计算纯函数在 ../mesh-stats.ts，run 目录读取在
 * ./mesh-stats-io.ts，链读数复用 ../chain-stats.ts 的报告模型）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm run plan:mesh-stats <runDir> [--out <report.json>] [--side 0|1]
 *
 * - 无 `--out`：报告 JSON 打到 stdout（**不写任何文件**，保持 runDir 只读边界）；
 * - 有 `--out`：JSON 落 `<out>`，report.md 落同目录（`<out>` 非 `.json` 结尾时加 `.md`），
 *   诊断行走 stderr。report.md 的逐意图/逐边行与 reflect 的 `# Intent mesh` 注入段
 *   **同源同字段**（同一渲染函数）。
 *
 * 两种 run 目录形态**自动分流**（判据 = 有无 `portfolio.side<N>.json`）：
 * - 单树：`plan.side<N>.json` + `summary.json` + `game-<NNNN>/plan_trace.json`；
 * - portfolio：general 树 = 归档的 `plan.side<N>.json`，各 single 树按 sidecar manifest
 *   引用解析（run 目录 → 祖先目录 → 祖先子树有界搜索），逐层跑同一 mesh 判据。
 *
 * 授权边界：只读 runDir、只写 --out（与 plan:chain-stats / plan:pattern-stats 同口径）。
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { meshScriptLines, renderMeshStatsMarkdown } from "../mesh-stats.js"
import { buildMeshReportOf, loadMeshStatsRun } from "./mesh-stats-io.js"
import { renderMeshStatsMarkdownWithScripts } from "./mesh-stats-markdown.js"

interface CliArgs {
  runDir: string
  out: string | null
  side: 0 | 1
}

const USAGE = "用法：pnpm run plan:mesh-stats <runDir> [--out <report.json>] [--side 0|1]"

function parseMeshStatsArgs(argv: readonly string[]): CliArgs {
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
function meshStatsMarkdownPath(outPath: string): string {
  return outPath.endsWith(".json") ? `${outPath.slice(0, -".json".length)}.md` : `${outPath}.md`
}

async function main(): Promise<void> {
  const args = parseMeshStatsArgs(process.argv.slice(2))
  const input = await loadMeshStatsRun(args.runDir, args.side)
  const report = buildMeshReportOf(input)
  const json = `${JSON.stringify(report, null, 2)}\n`
  const c = report.counters
  const scriptCount = report.trace.scripts?.length ?? 0
  const portfolioLine = report.portfolio === undefined
    ? ""
    : ` portfolioId=${report.portfolio.portfolioId ?? "?"}`
      + ` routing=${report.portfolio.routed.mode === "single" ? `single:${report.portfolio.routed.label}` : "general-only"}`
      + ` 层=${report.portfolio.layers.length} zeroIntentLayers=${report.portfolio.zeroIntentLayers}`
      + `${report.portfolio.unresolvedLayers.length > 0 ? ` ⚠ 未装载层=${report.portfolio.unresolvedLayers.length}` : ""}`
  const line = `[plan:mesh-stats] side=${report.side} planId=${report.planId} games=${report.games}`
    + ` 意图=${c.intents} 边=${c.intentEdges} 触发=${c.edgeFires} 不可达边=${c.meshUnreachableEdges} 孤立意图=${c.meshOrphanIntents}`
    + ` zeroIntentPlans=${c.zeroIntentPlans} 链=${report.chains.chains.length} 脚本=${scriptCount}`
    + portfolioLine
    + `${report.zeroIntentPlan ? " ⚠ zeroIntentPlans（该树无意图层）" : ""}`

  if (args.out === null) {
    process.stdout.write(json)
    console.error(`${line}\n[plan:mesh-stats] 无 --out：报告 JSON 已打至 stdout（不落盘）；需要 report.md 请给 --out <report.json>`)
    return
  }
  const outPath = resolve(args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, json, "utf-8")
  const mdPath = meshStatsMarkdownPath(outPath)
  writeFileSync(mdPath, renderMeshStatsMarkdownWithScripts(report), "utf-8")
  console.error(`${line}\n[plan:mesh-stats] ${outPath} + ${mdPath}`)
}

try {
  await main()
} catch (e) {
  console.error(`[plan:mesh-stats] ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}
