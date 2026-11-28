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
 * plan:decision-evidence — 决策点**可读证据**导出（2026-10-26 证据可读性批）。
 *
 * 用途：把 plan_trace 的决策点导出成"人 / 模型能直接复核"的行或 JSON：
 * 实际骰子种类、手牌构成、mulligan 实际换出/换入，并保留 side + seq 关联键。
 * 解码口径唯一来源 = `../decision-evidence.ts`（本 CLI 只负责读目录/渲染/落盘）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm run plan:decision-evidence <runDir|gameDir|plan_trace.json> \
 *     [--side 0|1] [--seq 0,3,25] [--format text|json] [--out <path>]
 *
 * - `<runDir>`：遍历 `game-*` 子目录，读其中 `plan_trace*.json`（主侧 + side1）；
 * - `<gameDir>`：直接读该局的 `plan_trace*.json`；
 * - `<plan_trace.json>`：只读该文件（`game_state_log.json` 同目录时可用于 lean 回填）。
 * - `--side`：只导出该侧（缺省 = 每个 trace 自己的 `trace.side`）；
 * - `--seq`：只导出这些 seq（缺省 = 全部）；
 * - 缺省输出到 stdout；`--out` 落盘（只写 --out，runDir 只读）。
 *
 * **可见性**：只导出决策侧本人骰面/手牌；对手只有数量（当时即不可见）。lean trace
 * 的 state log 回填只对**快照与其签名相等**的点生效（rerollDice / 起手 chooseActive
 * 在 state log 里没有决策快照 ⇒ 无读数，绝不拿后续 action 快照冒充）。
 */

import { readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { backfillTraceSignatures } from "../sig-backfill.js"
import type { PlanTraceFile } from "../trace.js"
import {
  DECISION_EVIDENCE_VISIBILITY,
  DECISION_VIEW_SOURCE_NOTE,
  exportDecisionEvidence,
  formatDecisionEvidenceRow,
  type DecisionEvidenceRow,
} from "../decision-evidence.js"

interface CliArgs {
  target: string
  side: 0 | 1 | null
  seqs: number[] | null
  format: "text" | "json"
  out: string | null
}

const USAGE = "用法：pnpm run plan:decision-evidence <runDir|gameDir|plan_trace.json> [--side 0|1] [--seq 0,3] [--format text|json] [--out <path>]"

export function parseDecisionEvidenceArgs(argv: readonly string[]): CliArgs {
  const args = argv.filter((a) => a !== "--")
  let target = ""
  let side: 0 | 1 | null = null
  let seqs: number[] | null = null
  let format: "text" | "json" = "text"
  let out: string | null = null
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--side") {
      const raw = args[++i]
      if (raw !== "0" && raw !== "1") throw new Error(`--side 需为 0|1，得到：${String(raw)}\n${USAGE}`)
      side = raw === "0" ? 0 : 1
    } else if (a === "--seq") {
      const raw = args[++i] ?? ""
      const parsed = raw.split(",").map((s) => Number(s.trim()))
      if (parsed.length === 0 || parsed.some((n) => !Number.isInteger(n) || n < 0)) {
        throw new Error(`--seq 需为逗号分隔的非负整数，得到：${raw}\n${USAGE}`)
      }
      seqs = parsed
    } else if (a === "--format") {
      const raw = args[++i]
      if (raw !== "text" && raw !== "json") throw new Error(`--format 需为 text|json，得到：${String(raw)}\n${USAGE}`)
      format = raw
    } else if (a === "--out") {
      out = args[++i] ?? ""
      if (out === "") throw new Error(`--out 需要参数\n${USAGE}`)
    } else if (a.startsWith("--")) {
      throw new Error(`未知参数：${a}\n${USAGE}`)
    } else if (target === "") {
      target = a
    } else {
      throw new Error(`多余的位置参数：${a}\n${USAGE}`)
    }
  }
  if (target === "") throw new Error(USAGE)
  return { target, side, seqs, format, out }
}

/** 名字解析（资产表取不到时退化为 defId 数字；0 = 引擎脱敏 ⇒ `?`） */
function nameOf(defId: number | undefined): string {
  if (defId === undefined || defId === 0) return "?"
  try {
    return DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)
  } catch {
    return String(defId)
  }
}

const TRACE_FILE_RE = /^plan_trace(\..+)?\.json$/

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function traceFilesIn(dir: string): Promise<string[]> {
  try {
    const names = await readdir(dir)
    return names.filter((n) => TRACE_FILE_RE.test(n)).sort().map((n) => join(dir, n))
  } catch {
    return []
  }
}

/** 目标 → trace 文件清单（runDir → game-* 逐个；gameDir → 本目录；文件 → 自身） */
export async function collectTraceFiles(target: string): Promise<string[]> {
  const path = resolve(target)
  if (!(await isDirectory(path))) return [path]
  const own = await traceFilesIn(path)
  if (own.length > 0) return own
  let out: string[] = []
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isDirectory() || !entry.name.startsWith("game-")) continue
    out = out.concat(await traceFilesIn(join(path, entry.name)))
  }
  return out
}

interface TraceEvidenceFile {
  trace: string
  side: 0 | 1
  planId: string
  rows: DecisionEvidenceRow[]
}

async function loadTraceEvidence(
  traceFile: string,
  args: Pick<CliArgs, "side" | "seqs">,
): Promise<TraceEvidenceFile | null> {
  const trace = JSON.parse(await readFile(traceFile, "utf-8")) as PlanTraceFile
  // --side 过滤按**该 trace 的执舵侧**（trace.side）：alternateFirstPlayer 下文件角色名
  // 与座位号不同名，"只导出该侧"必须读 trace.side 而不是文件后缀。
  if (args.side !== null && trace.side !== args.side) return null
  // lean trace 的签名回填（只对"快照与签名相等"的点生效；reroll/起手 chooseActive 无快照 ⇒ 不填）
  await backfillTraceSignatures(dirname(traceFile), trace)
  const rows = exportDecisionEvidence(trace, args.seqs === null ? {} : { seqs: args.seqs })
  return { trace: traceFile, side: trace.side, planId: trace.planId, rows }
}

async function main(): Promise<void> {
  const args = parseDecisionEvidenceArgs(process.argv.slice(2))
  const files = await collectTraceFiles(args.target)
  if (files.length === 0) throw new Error(`找不到 plan_trace*.json：${args.target}\n${USAGE}`)
  const loaded: TraceEvidenceFile[] = []
  for (const f of files) {
    const evidence = await loadTraceEvidence(f, args)
    if (evidence !== null) loaded.push(evidence)
  }
  if (loaded.length === 0) {
    throw new Error(`--side ${args.side} 在该目标下没有匹配的 trace（按 trace.side 过滤）\n${USAGE}`)
  }
  const rows = loaded.flatMap((f) => f.rows.map((row) => ({ trace: f.trace, ...row })))
  if (args.format === "json") {
    const json = `${JSON.stringify({ visibility: DECISION_EVIDENCE_VISIBILITY, viewSourceNote: DECISION_VIEW_SOURCE_NOTE, traces: loaded, rows }, null, 2)}\n`
    await emit(json, args.out)
    return
  }
  const lines: string[] = [
    `# decision evidence | ${DECISION_EVIDENCE_VISIBILITY}`,
    `# source note | ${DECISION_VIEW_SOURCE_NOTE}`,
  ]
  for (const f of loaded) {
    lines.push(`## ${f.trace} (side=${f.side} planId=${f.planId} rows=${f.rows.length})`)
    for (const row of f.rows) lines.push(formatDecisionEvidenceRow(row, nameOf))
  }
  await emit(`${lines.join("\n")}\n`, args.out)
}

async function emit(text: string, out: string | null): Promise<void> {
  if (out === null) {
    process.stdout.write(text)
    return
  }
  const path = resolve(out)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, "utf-8")
  console.error(`[plan:decision-evidence] ${path}`)
}

try {
  await main()
} catch (e) {
  console.error(`[plan:decision-evidence] ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}
