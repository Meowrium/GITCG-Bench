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
 * L0 事件层机械归因 CLI（`action-attribution-spec.md` §三「L0 事件层」）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx src/learning/attribution/cli/run-event-attribution.ts \
 *     --log <game_state_log.json 路径> [--side 0|1] [--out <path>] [--game-id <id>]
 *
 * - `--log`（必填）：单局 `game_state_log.json`（`{ gv?, store, log }`；`gv` 缺省取
 *   `CURRENT_VERSION`，与 `plan:batch` 产物一致）；
 * - `--side`（缺省 0）：归因视角 = 伤害施加方 / 治疗与充能来源方；
 * - `--out`：JSON 落该路径（自动建父目录）；缺省把 JSON 打到 stdout；
 * - `--game-id`（缺省 = 日志所在目录名）：写进报告的 `game_id`。
 *
 * 诊断行（warning）走 stderr 的人类可读摘要；结构化 warning 同时进 JSON 的 `warnings`。
 * 未知旗标 / 缺参 / JSON 不可解析 / 反序列化失败 ⇒ 中文报错 + exit 1（不吞错）。
 *
 * 归因口径与 mutation 结构见 `../event-attribution.ts` 头注释。
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"
import { CURRENT_VERSION, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { computeEventAttribution } from "../event-attribution.js"

interface CliArgs {
  logPath: string
  side: 0 | 1
  out: string | null
  gameId: string | null
}

const USAGE =
  "用法：pnpm exec gnx src/learning/attribution/cli/run-event-attribution.ts --log <game_state_log.json> [--side 0|1] [--out <path>] [--game-id <id>]"

export function parseEventAttributionArgs(argv: readonly string[]): CliArgs {
  const args = argv.filter((a) => a !== "--")
  let logPath = ""
  let side: 0 | 1 = 0
  let out: string | null = null
  let gameId: string | null = null
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--log") {
      logPath = args[++i] ?? ""
      if (logPath === "") throw new Error(`--log 需要参数\n${USAGE}`)
    } else if (a === "--side") {
      const raw = args[++i]
      if (raw !== "0" && raw !== "1") {
        throw new Error(`--side 需为 0|1，得到：${String(raw)}\n${USAGE}`)
      }
      side = raw === "0" ? 0 : 1
    } else if (a === "--out") {
      out = args[++i] ?? ""
      if (out === "") throw new Error(`--out 需要参数\n${USAGE}`)
    } else if (a === "--game-id") {
      gameId = args[++i] ?? ""
      if (gameId === "") throw new Error(`--game-id 需要参数\n${USAGE}`)
    } else if (a.startsWith("--")) {
      throw new Error(`未知参数：${a}\n${USAGE}`)
    } else {
      throw new Error(`多余的位置参数：${a}\n${USAGE}`)
    }
  }
  if (logPath === "") throw new Error(USAGE)
  return { logPath, side, out, gameId }
}

/** 从 `game_state_log.json` 的绝对路径推 `game_id`（父目录名；父目录是根时退回文件名） */
export function gameIdFromLogPath(logPath: string): string {
  const dir = dirname(resolve(logPath))
  const name = basename(dir)
  return name === "" || name === "/" ? basename(resolve(logPath)) : name
}

export interface SerializedStateLog {
  gv?: string
  store?: unknown[]
  log?: unknown[]
}

/**
 * 读 + 反序列化一局的 `game_state_log.json`（只读）。
 * @throws 文件不可读 / JSON 不可解析 / 结构不是 `{ store, log }` / 反序列化抛错
 */
export async function loadEntriesFromLogFile(logPath: string) {
  const raw = await readFile(logPath, "utf-8")
  let parsed: SerializedStateLog
  try {
    parsed = JSON.parse(raw) as SerializedStateLog
  } catch (error) {
    throw new Error(`game_state_log.json 不是合法 JSON：${logPath}`, {
      cause: error,
    })
  }
  if (!Array.isArray(parsed.store) || !Array.isArray(parsed.log)) {
    throw new Error(`game_state_log.json 缺 store/log 数组：${logPath}`)
  }
  const version = (parsed.gv ?? CURRENT_VERSION) as Parameters<typeof getData>[0]
  return deserializeGameStateLog(
    getData(version),
    parsed as Parameters<typeof deserializeGameStateLog>[1],
  )
}

async function main(): Promise<void> {
  const args = parseEventAttributionArgs(process.argv.slice(2))
  const logPath = resolve(args.logPath)
  const entries = await loadEntriesFromLogFile(logPath)
  const gameId = args.gameId ?? gameIdFromLogPath(logPath)
  const report = computeEventAttribution(entries, args.side, gameId)
  const json = `${JSON.stringify(report, null, 2)}\n`
  if (args.out !== null) {
    const outPath = resolve(args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, json, "utf-8")
    process.stderr.write(`已写入 ${outPath}\n`)
  } else {
    process.stdout.write(json)
  }
  process.stderr.write(
    `L0 事件归因（side=${args.side}，${entries.length} 条 entry）：来源 ${report.by_source.length} 个，` +
      `总伤害 ${report.totals.damage_dealt}（有效 ${report.totals.effective_damage}）、治疗 ${report.totals.healing_done}、` +
      `充能 ${report.totals.energy_given}、斩杀 ${report.totals.ko_count}；warning ${report.warnings.length} 条\n`,
  )
  for (const warning of report.warnings) {
    process.stderr.write(`  ! ${warning}\n`)
  }
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exit(1)
})
