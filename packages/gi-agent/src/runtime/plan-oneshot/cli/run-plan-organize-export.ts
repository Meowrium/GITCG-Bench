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
 * plan:organize-export — organizer 证据导出器 CLI（WP4 件 1）。
 *
 * 用法：pnpm run plan:organize-export -- --run-dir <dir> --out <evidencePack目录> [--games all|N|outliers] [--outliers]
 *       [--max-lines 2000] [--max-chars 200000]
 *
 * 输入：一个 plan:batch run 目录（game-NNNN/plan_trace.json、plan_trace.side1.json、
 * summary.json、summary.side1.json、game_state_log.json）。
 * 输出五件：fullDigest.txt / stateSignatures.jsonl / draw-sequence.md / outliers.json / side1/
 * （另附 plan.side0.json + manifest.json；详见 ../organize-export.ts 头注释与 WP4 规格 §2）。
 *
 * 上限口径：单局不截断；总行/总字符上限独立于 reflect 的 prompt 预算（3/局、8/run、420 行）。
 * 隔离红线：只读 --run-dir，只写 --out（验收 6：对 run 目录做前后清单对比应零差异）。
 *
 * 2026-09-20（工具链审计修复批 F9）：
 * - **未知旗标 / 多余位置参数报错退出**（此前 `argv.indexOf` 静默忽略）；
 * - **数值边界 fail-fast**：`--max-lines abc` 此前 → NaN ⇒ 截断判断恒假（digest 无界膨胀），
 *   `--max-lines 0` / 负数 ⇒ 恒真（空 digest）——两向都是**静默失真**，故改为启动报错。
 * 解析收敛到可单测的 `parseArgs(argv)`（默认取 `process.argv`），CLI 薄壳只做 IO。
 */

import { buildEvidencePack, DEFAULT_MAX_CHARS, DEFAULT_MAX_LINES } from "./organize-export.js"
import { parsePositiveIntFlag } from "./llm.js"

export interface CliArgs {
  runDir: string
  out: string
  games: "all" | number | "outliers"
  maxLines: number
  maxChars: number
}

/**
 * 纯函数：解析 plan:organize-export 的 argv（默认取 `process.argv`）。
 * 错误一律抛错（调用方 main() 统一 stderr + exit 1）。
 */
export function parseArgs(argv: readonly string[] = process.argv.slice(2)): CliArgs {
  const args = argv.filter((a) => a !== "--")
  // F9：旗标白名单（值一律跟在已知带值旗标之后；值本身可含 `--` 前缀）
  const VALUE_FLAGS = new Set(["--run-dir", "--out", "--games", "--max-lines", "--max-chars"])
  const BOOLEAN_FLAGS = new Set(["--outliers"])
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith("--")) throw new Error(`unexpected positional argument: ${a}`)
    if (VALUE_FLAGS.has(a)) {
      i++ // 跳过该旗标的值
    } else if (!BOOLEAN_FLAGS.has(a)) {
      throw new Error(`unknown flag: ${a}`)
    }
  }
  const get = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : undefined
  }
  const runDir = get("run-dir") ?? ""
  const out = get("out")
  const hasOutliersFlag = args.includes("--outliers")
  const gamesRaw = get("games") ?? (hasOutliersFlag ? "outliers" : "all")
  let games: "all" | number | "outliers"
  if (gamesRaw === "all" || gamesRaw === "outliers") games = gamesRaw
  else {
    const n = Number(gamesRaw)
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`--games 需为 all | 正整数 | outliers，得到: ${gamesRaw}`)
    }
    games = n
  }
  if (!runDir || !out) {
    throw new Error("usage: pnpm run plan:organize-export -- --run-dir <dir> --out <evidencePack目录> [--games all|N|outliers] [--outliers] [--max-lines 2000] [--max-chars 200000]")
  }
  return {
    runDir,
    out,
    games,
    // F9 数值边界（2026-09-21 与 `cli/llm.ts` 的共享助手统一，文案同源）：
    // `--max-lines abc` 此前 → NaN ⇒ 截断判断恒假（digest 无界膨胀）；`0` / 负数 ⇒ 恒真（空 digest）。
    maxLines: parsePositiveIntFlag("--max-lines", get("max-lines"), DEFAULT_MAX_LINES),
    maxChars: parsePositiveIntFlag("--max-chars", get("max-chars"), DEFAULT_MAX_CHARS),
  }
}

async function main(): Promise<void> {
  let args: CliArgs
  try {
    args = parseArgs()
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  console.log(`[organize-export] runDir=${args.runDir} out=${args.out} games=${String(args.games)} maxLines=${args.maxLines} maxChars=${args.maxChars}`)
  const result = await buildEvidencePack({
    runDir: args.runDir,
    outDir: args.out,
    games: args.games,
    maxLines: args.maxLines,
    maxChars: args.maxChars,
  })
  for (const f of result.files) console.log(`  写出 ${f}`)
  console.log(
    `[organize-export] 完成：${result.gamesSelected.length}/${result.gamesAll.length} 局`
    + ` ｜ side1=${result.side1Present ? "有" : "无"}`
    + ` ｜ fullDigest ${result.fullDigest.lines} 行 / ${result.fullDigest.chars} 字符`
    + ` ｜ 省略 ${result.omittedGames.length} 局`
    + ` ｜ 对齐警告 ${result.alignmentWarnings.length} 条`,
  )
  if (result.omittedGames.length > 0) {
    console.warn(`[organize-export] 因总上限省略的局：${result.omittedGames.join(", ")}（可调 --max-lines/--max-chars）`)
  }
}

/**
 * 仅当本文件被直接执行时跑 CLI（被单测 import 时不跑）。
 * 与 `run-plan-gate.ts` / `run-plan-select.ts` / `run-plan-arena.ts` 同一守卫写法。
 */
const isMainModule = typeof (import.meta as { main?: boolean }).main === "boolean"
  ? (import.meta as { main: boolean }).main
  : (() => {
      try {
        const argv1 = process.argv[1]
        if (!argv1) return false
        const here = new URL(import.meta.url).pathname
        const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
        return norm(here) === norm(argv1.replace(/\\/g, "/"))
      } catch {
        return false
      }
    })()

if (isMainModule) {
  await main()
}
