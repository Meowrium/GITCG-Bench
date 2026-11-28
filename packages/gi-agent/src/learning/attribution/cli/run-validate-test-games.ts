// Copyright (C) 2026 Meowrium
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
 * Attribution 测试数据校验器 —— 逐局 deserialize round-trip。
 *
 * 对 `output/attribution-testdata/game-NNNN/game_state_log.json` 逐局：
 *   1. JSON 解析 + `v === CURRENT_VERSION` 断言；
 *   2. `deserializeGameStateLog(getData(CURRENT_VERSION), serialized)` 全量还原
 *      （store 引用全部解析、mutation 增量全部还原；任何悬空引用都会抛错）；
 *   3. 统计 entry 数 / `r === true` 数 / `r === true && state.phase === "action"` 数
 *      （判据：≥ MIN_ACTION_RESUMABLE）/ mutation 增量非空条目占比；
 *   4. 与 meta.json 的 self-reported stats 交叉核对（不一致 ⇒ 记 mismatch）。
 *
 * 通过判据：round-trip 成功、v 匹配、action-phase resumable ≥ 20。
 * 结果落 `<dir>/validation-report.json`，并打印逐局一行。
 *
 * 用法：
 *   pnpm exec gnx src/learning/attribution/cli/run-validate-test-games.ts \
 *     --dir output/attribution-testdata
 *
 * 只新增文件，不修改任何已有文件。
 */

import { existsSync } from "node:fs"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CORE_VERSION, CURRENT_VERSION, Game, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

/**
 * `SerializedLog`（core/src/log.ts）未从 `@gi-tcg/core` 的入口再导出，
 * 这里按同形结构本地声明，仅用于读取落盘 JSON。
 */
interface SerializedLogLike {
  v: string
  store: unknown[]
  log: Array<{ s: unknown; e: readonly unknown[]; r: boolean }>
}

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, "../../../../../..")
const DEFAULT_DIR = join(REPO_ROOT, "output", "attribution-testdata")

/** 「canResume && phase === "action"」条目的下界。 */
const MIN_ACTION_RESUMABLE = 20

interface CliArgs {
  dir: string
  quiet: boolean
}

function parseArgs(argv: readonly string[]): CliArgs {
  let dir = DEFAULT_DIR
  let quiet = false
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    switch (flag) {
      case "--dir": {
        const value = argv[i + 1]
        if (value === undefined || value.startsWith("--")) {
          throw new Error("missing value for --dir")
        }
        dir = resolve(process.cwd(), value)
        i++
        break
      }
      case "--quiet":
        quiet = true
        break
      case "--help":
      case "-h":
        console.log(`Usage: run-validate-test-games.ts [--dir <dir>] [--quiet]`)
        process.exit(0)
        break
      default:
        throw new Error(`unknown flag: ${flag}`)
    }
  }
  return { dir, quiet }
}

interface GameCheck {
  game_id: string
  path: string
  ok: boolean
  errors: string[]
  version: string | null
  version_ok: boolean
  entries: number
  can_resume_entries: number
  action_phase_entries: number
  action_phase_resumable_entries: number
  mutations_nonempty_entries: number
  mutations_nonempty_ratio: number
  store_size: number
  log_bytes: number
  deserialize_ms: number
  /** 首个 `r && phase === "action"` 条目能否直接 `new Game(state)` 续跑。 */
  resume_constructible: boolean | null
  meta_stats_match: boolean | null
  winner: 0 | 1 | null | "unknown"
}

async function main(): Promise<void> {
  let args: CliArgs
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[validate-test-games] ${(e as Error).message}`)
    process.exit(1)
    return
  }

  if (!existsSync(args.dir)) {
    console.error(`[validate-test-games] 目录不存在: ${args.dir}`)
    process.exit(1)
    return
  }

  const data = getData(CURRENT_VERSION)
  const dirents = await readdir(args.dir, { withFileTypes: true })
  const gameDirs = dirents
    .filter((d) => d.isDirectory() && /^game-\d+$/.test(d.name))
    .map((d) => d.name)
    .sort()

  if (gameDirs.length === 0) {
    console.error(`[validate-test-games] 未找到 game-NNNN 目录: ${args.dir}`)
    process.exit(1)
    return
  }

  const checks: GameCheck[] = []
  for (const gameId of gameDirs) {
    checks.push(await checkOne(args.dir, gameId, data))
  }

  const report = {
    schema_version: "attribution-testdata-validation.v1",
    dir: args.dir,
    core_version: CORE_VERSION,
    game_data_version: CURRENT_VERSION,
    min_action_resumable: MIN_ACTION_RESUMABLE,
    games: checks.length,
    passed: checks.filter((c) => c.ok).length,
    failed: checks.filter((c) => !c.ok).length,
    totals: {
      entries: checks.reduce((a, c) => a + c.entries, 0),
      action_phase_resumable_entries: checks.reduce(
        (a, c) => a + c.action_phase_resumable_entries,
        0,
      ),
    },
    checks,
  }

  await writeFile(
    join(args.dir, "validation-report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  )

  if (!args.quiet) {
    for (const c of checks) {
      const flag = c.ok ? "PASS" : "FAIL"
      console.log(
        `[validate] ${flag} ${c.game_id} winner=${c.winner} entries=${c.entries} ` +
          `r=true:${c.can_resume_entries} r&action:${c.action_phase_resumable_entries} ` +
          `mut非空:${(c.mutations_nonempty_ratio * 100).toFixed(1)}% ` +
          `store=${c.store_size} resume=${String(c.resume_constructible)} ` +
          `${(c.log_bytes / 1024 / 1024).toFixed(1)}MiB ${c.deserialize_ms}ms` +
          (c.meta_stats_match === false ? " [meta stats mismatch]" : "") +
          (c.errors.length > 0 ? ` errors=${JSON.stringify(c.errors)}` : ""),
      )
    }
    console.log(
      `[validate] 汇总: ${report.passed}/${report.games} 局通过 ` +
        `(判据: round-trip ok + v===${CORE_VERSION} + r&action>=${MIN_ACTION_RESUMABLE}); ` +
        `报告: ${join(args.dir, "validation-report.json")}`,
    )
  }

  if (report.failed > 0) {
    process.exitCode = 1
  }
}

async function checkOne(
  dir: string,
  gameId: string,
  data: ReturnType<typeof getData>,
): Promise<GameCheck> {
  const gameDir = join(dir, gameId)
  const logPath = join(gameDir, "game_state_log.json")
  const metaPath = join(gameDir, "meta.json")
  const errors: string[] = []

  const base: GameCheck = {
    game_id: gameId,
    path: logPath,
    ok: false,
    errors,
    version: null,
    version_ok: false,
    entries: 0,
    can_resume_entries: 0,
    action_phase_entries: 0,
    action_phase_resumable_entries: 0,
    mutations_nonempty_entries: 0,
    mutations_nonempty_ratio: 0,
    store_size: 0,
    log_bytes: 0,
    deserialize_ms: 0,
    resume_constructible: null,
    meta_stats_match: null,
    winner: "unknown",
  }

  if (!existsSync(logPath)) {
    errors.push("game_state_log.json missing")
    return base
  }

  const raw = await readFile(logPath, "utf8")
  base.log_bytes = Buffer.byteLength(raw, "utf8")

  let serialized: SerializedLogLike
  try {
    serialized = JSON.parse(raw) as SerializedLogLike
  } catch (e) {
    errors.push(`JSON parse failed: ${(e as Error).message}`)
    return base
  }

  base.version = typeof serialized.v === "string" ? serialized.v : null
  // `serializeGameStateLog` 写的是 `CORE_VERSION`（@gi-tcg/core 包版本，如 0.20.5），
  // 不是 `CURRENT_VERSION`（游戏数据版本，如 v6.6.0）—— 两者必须分开核对。
  base.version_ok = serialized.v === CORE_VERSION
  if (!base.version_ok) {
    errors.push(`core version mismatch: ${String(serialized.v)} !== ${CORE_VERSION}`)
  }
  if (!Array.isArray(serialized.store) || !Array.isArray(serialized.log)) {
    errors.push("malformed serialized log (store/log not arrays)")
    return base
  }
  base.store_size = serialized.store.length

  // ── round-trip：任何悬空 store 引用 / 未知 defId 都会在这里抛错 ──
  const started = performance.now()
  try {
    const restored = deserializeGameStateLog(
      data,
      serialized as Parameters<typeof deserializeGameStateLog>[1],
    )
    base.deserialize_ms = Math.round(performance.now() - started)
    base.entries = restored.length

    for (const entry of restored) {
      if (entry.canResume) base.can_resume_entries++
      const phase = entry.state?.phase
      if (phase === "action") base.action_phase_entries++
      if (entry.canResume && phase === "action") {
        base.action_phase_resumable_entries++
      }
      if (entry.mutations !== undefined && entry.mutations.length > 0) {
        base.mutations_nonempty_entries++
      }
      // 还原出的状态必须是带 StateSymbol 烙印的活状态（可用于续跑）
      if (entry.state === null || typeof entry.state !== "object") {
        errors.push("restored entry has no state object")
        break
      }
    }
    base.mutations_nonempty_ratio =
      base.entries > 0 ? base.mutations_nonempty_entries / base.entries : 0

    // ── 续跑可用性：首个 r && phase==="action" 的条目直接喂给 `new Game(state)` ──
    const resumable = restored.find(
      (entry) => entry.canResume && entry.state?.phase === "action",
    )
    if (resumable === undefined) {
      base.resume_constructible = false
      errors.push('no entry with canResume===true && state.phase==="action"')
    } else {
      try {
        const resumed = new Game(resumable.state)
        base.resume_constructible = resumed.state.phase === "action"
        if (!base.resume_constructible) {
          errors.push(
            `new Game(restored state) phase=${String(resumed.state.phase)} !== "action"`,
          )
        }
      } catch (e) {
        base.resume_constructible = false
        errors.push(`new Game(restored state) threw: ${(e as Error).message}`)
      }
    }
  } catch (e) {
    base.deserialize_ms = Math.round(performance.now() - started)
    errors.push(`deserialize failed: ${(e as Error).message}`)
    return base
  }

  // ── 与落盘 meta 交叉核对 ──
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8")) as {
        winner?: 0 | 1 | null
        core_version?: string
        game_data_version?: string
        stats?: {
          entries?: number
          can_resume_entries?: number
          action_phase_resumable_entries?: number
          mutations_nonempty_entries?: number
        }
      }
      base.winner = meta.winner ?? "unknown"
      // meta.core_version 必须等于日志顶层的 `v`（= CORE_VERSION）
      if (meta.core_version !== undefined && meta.core_version !== serialized.v) {
        errors.push(
          `meta.core_version ${meta.core_version} !== log v ${String(serialized.v)}`,
        )
      }
      // meta.game_data_version 必须等于本次取数用的 CURRENT_VERSION
      if (
        meta.game_data_version !== undefined &&
        meta.game_data_version !== CURRENT_VERSION
      ) {
        errors.push(
          `meta.game_data_version ${meta.game_data_version} !== ${CURRENT_VERSION}`,
        )
      }
      const s = meta.stats
      if (s === undefined) {
        base.meta_stats_match = null
      } else {
        base.meta_stats_match =
          s.entries === base.entries &&
          s.can_resume_entries === base.can_resume_entries &&
          s.action_phase_resumable_entries === base.action_phase_resumable_entries &&
          s.mutations_nonempty_entries === base.mutations_nonempty_entries
        if (!base.meta_stats_match) {
          errors.push(
            `meta stats mismatch: meta=${JSON.stringify(s)} actual=` +
              JSON.stringify({
                entries: base.entries,
                can_resume_entries: base.can_resume_entries,
                action_phase_resumable_entries: base.action_phase_resumable_entries,
                mutations_nonempty_entries: base.mutations_nonempty_entries,
              }),
          )
        }
      }
    } catch (e) {
      errors.push(`meta.json unreadable: ${(e as Error).message}`)
    }
  } else {
    errors.push("meta.json missing")
  }

  if (base.action_phase_resumable_entries < MIN_ACTION_RESUMABLE) {
    errors.push(
      `r&action entries ${base.action_phase_resumable_entries} < ${MIN_ACTION_RESUMABLE}`,
    )
  }

  base.ok = errors.length === 0
  return base
}

main().catch((e) => {
  console.error("[validate-test-games] 未捕获异常:", e)
  process.exitCode = 1
})
