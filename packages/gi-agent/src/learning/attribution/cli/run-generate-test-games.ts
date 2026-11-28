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
 * Attribution 测试数据生成器 —— baseline vs baseline 完整对局状态日志。
 *
 * 产出（每局一个目录）：
 *   output/attribution-testdata/game-NNNN/game_state_log.json
 *     = serializeGameStateLog(stateLog) 的原始输出（{ v, store, log }），
 *       log 每条带状态快照 `s`、mutation 增量 `e`、可续跑标记 `r`。
 *   output/attribution-testdata/game-NNNN/meta.json
 *     = { game_id, seed, winner, rounds, entries, elapsed_ms, core_version,
 *         game_data_version, decks[], stats{...} }
 *
 * 采集点 = `game.onPause`（core 的 PauseHandler）：
 *   `(state, mutations, canResume)` —— state 是本次暂停时刻的不可变状态树，
 *   mutations 是自上次暂停以来应用的 mutation 列表 = 序列化的 `e` 字段。
 *
 * 用法（幂等：已存在且 meta 完整则跳过；`--out` 相对当前工作目录解析）：
 *   # 在仓库根目录
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/run-generate-test-games.ts \
 *     --out output/attribution-testdata --games 12 --seed-base 10000
 *
 * 只新增文件，不修改任何已有文件。
 */

import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CORE_VERSION, CURRENT_VERSION, Game, serializeGameStateLog } from "@gi-tcg/core"
import type {
  DeckConfig,
  GameStateLogEntry,
  PlayerIO,
  Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { PolicyPlayerIO } from "../../../runtime/io/policy-player-io.js"
import { BaselinePolicy } from "../../../runtime/policy/baseline-policy.js"

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/** 默认镜像牌组（来自 runtime/plan-oneshot/plan-player-io.test.ts 的 DECK0）。 */
const DEFAULT_DECK_CODE =
  "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"

/** 单局墙钟上限（毫秒）；超时按 draw 收尾并丢弃该局（不落盘 ⇒ 下次重跑）。 */
const GAME_TIMEOUT_MS = 180_000

const HERE = dirname(fileURLToPath(import.meta.url))
/** <repoRoot>/packages/gi-agent/src/learning/attribution/cli → repo root */
const REPO_ROOT = resolve(HERE, "../../../../../..")
const DEFAULT_OUT_DIR = join(REPO_ROOT, "output", "attribution-testdata")

const SCHEMA_VERSION = "attribution-testdata.v1"

// ─────────────────────────────────────────────────────────────────────────────
// CLI args
// ─────────────────────────────────────────────────────────────────────────────

interface CliArgs {
  outDir: string
  games: number
  seedBase: number
  deckA: string
  deckB: string
}

function parseArgs(argv: readonly string[]): CliArgs {
  let outDir = DEFAULT_OUT_DIR
  let games = 8
  let seedBase = 10000
  let deckA = DEFAULT_DECK_CODE
  let deckB = DEFAULT_DECK_CODE

  const readValue = (flag: string, i: number): string => {
    const value = argv[i + 1]
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`missing value for ${flag}`)
    }
    return value
  }
  const readInt = (flag: string, i: number): number => {
    const raw = readValue(flag, i)
    const parsed = Number(raw)
    if (!Number.isInteger(parsed)) {
      throw new Error(`${flag} expects an integer, got: ${raw}`)
    }
    return parsed
  }

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    switch (flag) {
      case "--out":
        outDir = resolve(process.cwd(), readValue(flag, i))
        i++
        break
      case "--games":
        games = readInt(flag, i)
        i++
        break
      case "--seed-base":
        seedBase = readInt(flag, i)
        i++
        break
      case "--deck-a":
        deckA = readValue(flag, i)
        i++
        break
      case "--deck-b":
        deckB = readValue(flag, i)
        i++
        break
      case "--help":
      case "-h":
        printUsage()
        process.exit(0)
        break
      default:
        throw new Error(`unknown flag: ${flag}`)
    }
  }

  if (!isAbsolute(outDir)) {
    outDir = resolve(process.cwd(), outDir)
  }
  if (games <= 0) {
    throw new Error(`--games must be positive, got: ${games}`)
  }
  if (seedBase <= 0 || seedBase >= 2147483647) {
    throw new Error(`--seed-base must be in [1, 2147483646], got: ${seedBase}`)
  }
  if (seedBase + games >= 2147483647) {
    throw new Error(`--seed-base + --games overflows the minstd LCG modulus`)
  }
  return { outDir, games, seedBase, deckA, deckB }
}

function printUsage(): void {
  console.log(`Usage: run-generate-test-games.ts [options]

  --out <dir>       输出目录（缺省 <repoRoot>/output/attribution-testdata）
  --games <n>       对局数（缺省 8）
  --seed-base <n>   首局随机种子；第 i 局 seed = seed-base + i（缺省 10000）
  --deck-a <code>   先手牌组分享码（缺省内置镜像牌组）
  --deck-b <code>   后手牌组分享码（缺省与 --deck-a 相同 ⇒ 镜像对局）
  -h, --help        显示本帮助`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Deck helpers
// ─────────────────────────────────────────────────────────────────────────────

function decodeDeck(code: string): DeckConfig {
  const deck = DEFAULT_ASSETS_MANAGER.decode(code)
  if (!deck || !Array.isArray(deck.characters) || !Array.isArray(deck.cards)) {
    throw new Error(`failed to decode deck code: ${code}`)
  }
  return deck as DeckConfig
}

interface DeckMeta {
  side: 0 | 1
  code: string
  shuffle_seed: number
  characters: number[]
  cards: number[]
  card_count: number
}

function deckMeta(
  side: 0 | 1,
  code: string,
  deck: DeckConfig,
  shuffleSeed: number,
): DeckMeta {
  return {
    side,
    code,
    shuffle_seed: shuffleSeed,
    characters: [...deck.characters],
    cards: [...deck.cards],
    card_count: deck.cards.length,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Single game
// ─────────────────────────────────────────────────────────────────────────────

interface GameRunOutcome {
  winner: 0 | 1 | null
  rounds: number
  elapsedMs: number
  entries: number
  serialized: ReturnType<typeof serializeGameStateLog>
}

function createIo(
  side: 0 | 1,
  game: Game,
): PolicyPlayerIO {
  const io = new PolicyPlayerIO({
    side,
    policy: new BaselinePolicy(),
    searchOptions: { enabled: false },
  })
  io.attachGameContext({
    data: getData(CURRENT_VERSION),
    stateProvider: () => game.state,
  })
  return io
}

async function runOneGame(
  decks: readonly [DeckConfig, DeckConfig],
  seed: number,
): Promise<GameRunOutcome> {
  const data = getData(CURRENT_VERSION)
  const stateLog: GameStateLogEntry[] = []

  const seededDecks = [
    { ...decks[0], shuffleSeed: seed + 1 },
    { ...decks[1], shuffleSeed: seed + 2 },
  ] as const

  const initialState = Game.createInitialState({
    decks: seededDecks,
    data,
    randomSeed: seed,
    versionBehavior: CURRENT_VERSION,
  })

  const game = new Game(initialState)
  // 采集点：state（不可变快照）+ 自上次暂停以来的 mutations + canResume。
  game.onPause = async (state, mutations, canResume) => {
    stateLog.push({ state, canResume, mutations: [...mutations] })
  }

  const ioA: PlayerIO = createIo(0, game)
  const ioB: PlayerIO = createIo(1, game)
  game.players[0].io = ioA
  game.players[1].io = ioB

  const started = performance.now()
  let winner: 0 | 1 | null = null
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<null>((res) => {
    timer = setTimeout(() => {
      timedOut = true
      res(null)
    }, GAME_TIMEOUT_MS)
    timer.unref?.()
  })

  try {
    winner = (await Promise.race([game.start(), timeoutPromise])) as 0 | 1 | null
  } finally {
    if (timer !== null) clearTimeout(timer)
  }

  const elapsedMs = Math.round(performance.now() - started)
  if (timedOut) {
    throw new Error(`game timed out after ${GAME_TIMEOUT_MS}ms`)
  }

  return {
    winner,
    rounds: game.state.roundNumber ?? 0,
    elapsedMs,
    entries: stateLog.length,
    serialized: serializeGameStateLog(stateLog),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Idempotency
// ─────────────────────────────────────────────────────────────────────────────

interface MetaFile {
  schema_version: string
  game_id: string
  seed: number
  winner: 0 | 1 | null
  rounds: number
  entries: number
  elapsed_ms: number
  /**
   * `@gi-tcg/core` 包版本（= 序列化日志顶层的 `v`，如 0.20.5）。
   * 注意与 `game_data_version`（`CURRENT_VERSION`，游戏数据版本，如 v6.6.0）区分：
   * 前者是 `serializeGameStateLog` 写的字段，后者是 `getData()` 的取数版本。
   */
  core_version: string
  game_data_version: Version
  policy: string
  capture: string
  decks: DeckMeta[]
  stats: {
    entries: number
    can_resume_entries: number
    action_phase_entries: number
    action_phase_resumable_entries: number
    mutations_nonempty_entries: number
    log_bytes: number
  }
}

/** 已存在且 meta 完整（meta.json + game_state_log.json 同时存在且键齐）⇒ 跳过。 */
async function isComplete(dir: string, gameId: string, seed: number): Promise<boolean> {
  const metaPath = join(dir, "meta.json")
  const logPath = join(dir, "game_state_log.json")
  if (!existsSync(metaPath) || !existsSync(logPath)) return false
  try {
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Partial<MetaFile>
    return (
      meta.game_id === gameId &&
      meta.seed === seed &&
      meta.winner !== undefined &&
      typeof meta.entries === "number" &&
      meta.entries > 0 &&
      Array.isArray(meta.decks) &&
      meta.decks.length === 2
    )
  } catch {
    return false
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

function pad4(n: number): string {
  return String(n).padStart(4, "0")
}

/**
 * `serializeGameStateLog` 把状态快照写成 store 引用（`{ $: index }`）。
 * 这里沿引用链解析出快照里的 `phase` 字段（纯读取，不改变落盘内容）。
 */
function phaseOfStoreRef(store: readonly unknown[], ref: unknown): string | null {
  let cursor: unknown = ref
  for (let depth = 0; depth < 8; depth++) {
    if (cursor === null || typeof cursor !== "object") return null
    const asRef = cursor as { $?: unknown }
    if (typeof asRef.$ === "number") {
      cursor = store[asRef.$]
      continue
    }
    const phase = (cursor as { phase?: unknown }).phase
    return typeof phase === "string" ? phase : null
  }
  return null
}

async function main(): Promise<void> {
  let args: CliArgs
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[generate-test-games] ${(e as Error).message}`)
    printUsage()
    process.exit(1)
    return
  }

  const deckA = decodeDeck(args.deckA)
  const deckB = decodeDeck(args.deckB)

  await mkdir(args.outDir, { recursive: true })
  console.log(`[generate-test-games] 输出目录: ${args.outDir}`)
  console.log(
    `[generate-test-games] 局数=${args.games} seedBase=${args.seedBase} ` +
      `gameData=${CURRENT_VERSION} core=${CORE_VERSION} policy=baseline-policy search=disabled`,
  )

  const startedAll = performance.now()
  const perGameMs: number[] = []
  let produced = 0
  let skipped = 0
  let failed = 0

  for (let i = 0; i < args.games; i++) {
    const gameId = `game-${pad4(i + 1)}`
    const seed = args.seedBase + i
    const dir = join(args.outDir, gameId)

    if (await isComplete(dir, gameId, seed)) {
      skipped++
      console.log(`[generate-test-games] ${gameId} 已存在且完整，跳过`)
      continue
    }

    await mkdir(dir, { recursive: true })
    const decks = [
      { ...deckA, shuffleSeed: seed + 1 },
      { ...deckB, shuffleSeed: seed + 2 },
    ] as const

    try {
      const outcome = await runOneGame(decks, seed)
      const serialized = outcome.serialized
      const logJson = JSON.stringify(serialized)

      await writeFile(join(dir, "game_state_log.json"), `${logJson}\n`, "utf8")

      let canResumeEntries = 0
      let actionPhaseEntries = 0
      let actionPhaseResumable = 0
      let mutationsNonempty = 0
      for (const entry of serialized.log) {
        const phase = phaseOfStoreRef(serialized.store, entry.s)
        if (entry.r) canResumeEntries++
        if (phase === "action") actionPhaseEntries++
        if (entry.r && phase === "action") actionPhaseResumable++
        if (Array.isArray(entry.e) && entry.e.length > 0) mutationsNonempty++
      }

      const meta: MetaFile = {
        schema_version: SCHEMA_VERSION,
        game_id: gameId,
        seed,
        winner: outcome.winner,
        rounds: outcome.rounds,
        entries: outcome.entries,
        elapsed_ms: outcome.elapsedMs,
        core_version: CORE_VERSION,
        game_data_version: CURRENT_VERSION,
        policy: "baseline-policy",
        capture: "game.onPause(state, mutations, canResume)",
        decks: [
          deckMeta(0, args.deckA, decks[0], seed + 1),
          deckMeta(1, args.deckB, decks[1], seed + 2),
        ],
        stats: {
          entries: serialized.log.length,
          can_resume_entries: canResumeEntries,
          action_phase_entries: actionPhaseEntries,
          action_phase_resumable_entries: actionPhaseResumable,
          mutations_nonempty_entries: mutationsNonempty,
          log_bytes: Buffer.byteLength(logJson, "utf8"),
        },
      }
      await writeFile(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8")

      perGameMs.push(outcome.elapsedMs)
      produced++
      console.log(
        `[generate-test-games] ${gameId} seed=${seed} winner=${outcome.winner} ` +
          `rounds=${outcome.rounds} entries=${serialized.log.length} ` +
          `canResume&action=${actionPhaseResumable} ${outcome.elapsedMs}ms ` +
          `(${(meta.stats.log_bytes / 1024 / 1024).toFixed(1)} MiB)`,
      )
    } catch (e) {
      failed++
      console.error(`[generate-test-games] ${gameId} 失败: ${(e as Error).message}`)
      await writeFile(
        join(dir, "meta.json"),
        `${JSON.stringify(
          {
            schema_version: SCHEMA_VERSION,
            game_id: gameId,
            seed,
            ok: false,
            error: (e as Error).message,
          },
          null,
          2,
        )}\n`,
        "utf8",
      )
    }
  }

  const totalMs = Math.round(performance.now() - startedAll)
  const avgMs =
    perGameMs.length > 0
      ? Math.round(perGameMs.reduce((a, b) => a + b, 0) / perGameMs.length)
      : 0
  console.log(
    `[generate-test-games] 完成: 新产出 ${produced} 局 / 跳过 ${skipped} 局 / 失败 ${failed} 局; ` +
      `单局平均 ${avgMs}ms, 总耗时 ${totalMs}ms`,
  )
  if (failed > 0) {
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error("[generate-test-games] 未捕获异常:", e)
  process.exitCode = 1
})
