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
 * 种子多样性实验（Φ 估计器的前置实验，结论写进交付报告）。
 *
 * 回答三个问题：
 *  1. 同一 canResume 局面**直接**连续续打 K 局，winner 是否完全雷同？
 *  2. 若雷同，改写 `state.iterators.random`（浅拷贝）注入不同种子后，
 *     winner 是否出现多样性？改造后的局面能否被 `new Game()` 接受？
 *  3. 同一种子重复续打是否稳定复现同一 winner（可复现性 / 配对前提）？
 *
 * 用法：
 *   pnpm exec gnx src/learning/attribution/cli/probe-seed-diversity.ts \
 *     [--log <game_state_log.json>] [--entry <index>] [--games 5] \
 *     [--seed-set <name>] [--out-dir <dir>]
 *
 * 无 `--log` 时脚本会现场用双方 BaselinePolicy 打一局、捕获 state log 落盘
 * （`<out-dir>/probe-source-game/game_state_log.json`）后在其上做实验。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  CURRENT_VERSION,
  Game,
  StateSymbol,
  deserializeGameStateLog,
  serializeGameStateLog,
  type DeckConfig,
  type GameStateLogEntry,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { BaselinePolicy } from "../../../runtime/policy/baseline-policy.js"
import { PolicyPlayerIO } from "../../../runtime/io/policy-player-io.js"
import {
  DEFAULT_TIMEOUT_MS,
  deriveRolloutSeed,
  injectRandomSeed,
  runPairedContinuation,
} from "../potential.js"
import { DEFAULT_OUTPUT_SUBDIR, resolveOutputDir } from "../potential-paths.js"

// 与 plan-player-io.test.ts 同源的两副牌
const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const DEFAULT_OUT_DIR = DEFAULT_OUTPUT_SUBDIR

interface WinnerRow {
  index: number
  seed: number
  winner: 0 | 1 | null
  elapsedMs: number
}

function summarize(label: string, rows: readonly WinnerRow[]): void {
  const counts = new Map<string, number>()
  for (const r of rows) {
    const key = r.winner === null ? "null" : String(r.winner)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const dist = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}:${v}`)
    .join(" ")
  const totalMs = rows.reduce((a, r) => a + r.elapsedMs, 0)
  console.log(
    `  ${label.padEnd(32)} winners = [${rows.map((r) => (r.winner === null ? "null" : r.winner)).join(",")}]` +
      ` | dist ${dist} | distinct=${counts.size}` +
      ` | avg ${(totalMs / Math.max(1, rows.length)).toFixed(0)}ms  total ${totalMs}ms`,
  )
}

interface SourceBundle {
  gameDir: string
  entries: GameStateLogEntry[]
}

/** 没有现成日志时：现场打一局、捕获 state log、落盘。 */
async function synthesizeLog(outDir: string, timeoutMs: number): Promise<SourceBundle> {
  const data = getData(CURRENT_VERSION)
  const decks = [
    // 钉死洗牌种子 ⇒ 源日志可复现（否则牌的初始顺序走 Math.random）
    { ...(DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig), shuffleSeed: 20260921 + 1 },
    { ...(DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig), shuffleSeed: 20260921 + 2 },
  ] as const

  const initialState = Game.createInitialState({ data, decks, randomSeed: 20260921 })
  const game = new Game(initialState)
  const log: GameStateLogEntry[] = []
  game.onPause = async (state, mutations, canResume) => {
    log.push({ state, canResume, mutations })
  }
  const ioA = new PolicyPlayerIO({
    side: 0,
    policy: new BaselinePolicy(),
    searchOptions: { enabled: false },
  })
  const ioB = new PolicyPlayerIO({
    side: 1,
    policy: new BaselinePolicy(),
    searchOptions: { enabled: false },
  })
  ioA.attachGameContext({ data, stateProvider: () => game.state })
  ioB.attachGameContext({ data, stateProvider: () => game.state })
  game.players[0].io = ioA
  game.players[1].io = ioB

  let timer: ReturnType<typeof setTimeout> | null = null
  const winner = await Promise.race([
    game.start(),
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), timeoutMs)
    }),
  ])
  if (timer !== null) {
    clearTimeout(timer)
  }
  console.log(
    `[synth] 捕获 ${log.length} 条 state log 快照（winner=${String(winner)}，canResume=${log.filter((e) => e.canResume).length}）`,
  )

  const gameDir = join(outDir, "probe-source-game")
  mkdirSync(gameDir, { recursive: true })
  const raw = { ...serializeGameStateLog(log), gv: CURRENT_VERSION as string }
  const file = join(gameDir, "game_state_log.json")
  writeFileSync(file, `${JSON.stringify(raw)}\n`, "utf-8")
  console.log(`[synth] 落盘 ${file}`)
  return { gameDir, entries: log }
}

/**
 * 选取待实验的 canResume（action 阶段）局面下标。
 *
 * `positions === 1` ⇒ 取 action 条目序列约 25% 处的**中局**局面
 * （此时双方都还有牌可打、剩余随机事件多，最能暴露种子是否真正生效）；
 * `positions > 1` ⇒ 在 action 条目序列的 [10%, 90%] 上等距取样，
 * 用来观察「局面越靠后、种子敏感度越低」的梯度。
 */
function pickEntryIndices(entries: readonly GameStateLogEntry[], positions: number): number[] {
  const actionResume = entries
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.canResume && e.state.phase === "action")
  if (actionResume.length === 0) {
    const anyResume = entries.findIndex((e) => e.canResume)
    if (anyResume < 0) {
      throw new Error("该日志没有任何 canResume 局面")
    }
    return [anyResume]
  }
  const at = (fraction: number) =>
    actionResume[Math.min(actionResume.length - 1, Math.max(0, Math.round(fraction * (actionResume.length - 1))))]!.i
  if (positions <= 1) {
    return [at(0.25)]
  }
  const out: number[] = []
  for (let k = 0; k < positions; k++) {
    const fraction = positions === 1 ? 0.25 : 0.1 + (0.8 * k) / (positions - 1)
    out.push(at(fraction))
  }
  return [...new Set(out)]
}

interface PositionProbe {
  entryIndex: number
  phase: string
  round: number
  turn: number
  iteratorsRandom: number
  armDirect: WinnerRow[]
  armInjected: WinnerRow[]
  armFixedSeed: WinnerRow[]
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      log: { type: "string" },
      entry: { type: "string" },
      games: { type: "string", default: "5" },
      positions: { type: "string", default: "1" },
      "seed-set": { type: "string", default: "probe-set-alpha" },
      "out-dir": { type: "string", default: DEFAULT_OUT_DIR },
      "timeout-ms": { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
    },
    strict: false,
  })

  const games = Number(values.games)
  const positions = Number(values.positions)
  const seedSet = values["seed-set"] as string
  const outDir = resolveOutputDir(values["out-dir"] as string)
  const timeoutMs = Number(values["timeout-ms"])

  let bundle: SourceBundle
  const logPath = values.log as string | undefined
  if (logPath) {
    const abs = resolve(process.cwd(), logPath)
    const raw = JSON.parse(readFileSync(abs, "utf-8")) as {
      gv?: string
      store?: unknown[]
      log?: unknown[]
    }
    const data = getData((raw.gv ?? CURRENT_VERSION) as Parameters<typeof getData>[0])
    const entries = deserializeGameStateLog(
      data,
      raw as Parameters<typeof deserializeGameStateLog>[1],
    )
    console.log(
      `[load] ${abs} → ${entries.length} 条（canResume=${entries.filter((e) => e.canResume).length}）`,
    )
    bundle = { gameDir: dirname(abs), entries }
  } else {
    // repo 内没有可直接消费的 game_state_log.json，故现场造一份。
    bundle = await synthesizeLog(outDir, timeoutMs)
  }

  const entryIndices =
    values.entry !== undefined
      ? [Number(values.entry)]
      : pickEntryIndices(bundle.entries, positions)
  const data = getData(CURRENT_VERSION)
  const fixedSeed = deriveRolloutSeed(seedSet, 0)

  const probes: PositionProbe[] = []
  for (const entryIndex of entryIndices) {
    const entry = bundle.entries[entryIndex]
    if (!entry) {
      throw new Error(`entry ${entryIndex} 越界（共 ${bundle.entries.length} 条）`)
    }
    if (!entry.canResume) {
      throw new Error(`entry ${entryIndex} 的 canResume=false，不能续打`)
    }
    const state = entry.state
    console.log(
      `
[state] entry #${entryIndex} phase=${state.phase} round=${state.roundNumber} turn=${state.currentTurn} ` +
        `iterators.random=${state.iterators.random} id=${state.iterators.id} ` +
        `brand=${String((state as { [StateSymbol]: unknown })[StateSymbol])}`,
    )

    const play = async (seed: number): Promise<0 | 1 | null> => {
      return runPairedContinuation(state, seed, new BaselinePolicy(), new BaselinePolicy(), {
        timeoutMs,
        data,
      })
    }

    // ── 臂 A：直接连续续打（沿用局面自带的 iterators.random）──────────────
    const armDirect: WinnerRow[] = []
    console.log("[arm A] 同一 state 直接连续续打（不注入种子）")
    for (let i = 0; i < games; i++) {
      const started = Date.now()
      const winner = (await play(state.iterators.random)) as 0 | 1 | null
      armDirect.push({
        index: i,
        seed: state.iterators.random,
        winner,
        elapsedMs: Date.now() - started,
      })
    }
    summarize("direct (own iterators.random)", armDirect)

    // ── 臂 B：注入不同派生种子 ─────────────────────────────────────────
    const armInjected: WinnerRow[] = []
    console.log(`[arm B] 注入派生种子 deriveRolloutSeed("${seedSet}", i)`)
    for (let i = 0; i < games; i++) {
      const seed = deriveRolloutSeed(seedSet, i)
      const started = Date.now()
      const winner = (await play(seed)) as 0 | 1 | null
      armInjected.push({ index: i, seed, winner, elapsedMs: Date.now() - started })
    }
    summarize("injected (distinct seeds)", armInjected)
    console.log(`  seeds = [${armInjected.map((r) => r.seed).join(", ")}]`)

    // ── 臂 C：同一种子重复（可复现性 / 配对前提）──────────────────────────
    const armFixedSeed: WinnerRow[] = []
    console.log(`[arm C] 固定种子 seed=${fixedSeed} 重复续打 ${games} 次（可复现性）`)
    for (let i = 0; i < games; i++) {
      const started = Date.now()
      const winner = (await play(fixedSeed)) as 0 | 1 | null
      armFixedSeed.push({ index: i, seed: fixedSeed, winner, elapsedMs: Date.now() - started })
    }
    summarize("fixed seed (repeatability)", armFixedSeed)

    probes.push({
      entryIndex,
      phase: state.phase,
      round: state.roundNumber,
      turn: state.currentTurn,
      iteratorsRandom: state.iterators.random,
      armDirect,
      armInjected,
      armFixedSeed,
    })
  }

  // ── 注入后的 state 结构校验 ─────────────────────────────────────────────
  const probeState = bundle.entries[entryIndices[0]!]!.state
  const injected = injectRandomSeed(probeState, fixedSeed)
  const structural = {
    brandPreserved: (injected as { [StateSymbol]: unknown })[StateSymbol] === "game",
    randomChanged: injected.iterators.random !== probeState.iterators.random,
    idPreserved: injected.iterators.id === probeState.iterators.id,
    originalUntouched: probeState.iterators.random !== injected.iterators.random,
    playersShared: injected.players === probeState.players,
    acceptedByGameCtor: false,
  }
  try {
    new Game(injected)
    structural.acceptedByGameCtor = true
  } catch {
    structural.acceptedByGameCtor = false
  }
  console.log(`
[inject] 结构校验：${JSON.stringify(structural)}`)

  const distinct = (rows: readonly WinnerRow[]) =>
    new Set(rows.map((r) => String(r.winner))).size
  const allTimed = probes.flatMap((p) => [...p.armDirect, ...p.armInjected])
  const report = {
    schema: "seed-diversity-probe.v1",
    log: logPath ?? join(bundle.gameDir, "game_state_log.json"),
    games_per_arm: games,
    seed_set: seedSet,
    fixed_seed: fixedSeed,
    positions: probes,
    structural,
    conclusion: {
      positions_probed: probes.length,
      direct_all_deterministic: probes.every((p) => distinct(p.armDirect) === 1),
      direct_distinct_winners: probes.map((p) => distinct(p.armDirect)),
      injected_distinct_winners: probes.map((p) => distinct(p.armInjected)),
      injection_diversifies: probes.some((p) => distinct(p.armInjected) > distinct(p.armDirect)),
      injection_is_reproducible: probes.every((p) => distinct(p.armFixedSeed) === 1),
      avg_ms_per_game:
        allTimed.reduce((a, r) => a + r.elapsedMs, 0) / Math.max(1, allTimed.length),
    },
  }
  const outPath = join(outDir, "seed-diversity-probe.json")
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}
`, "utf-8")
  console.log(`
[out] ${outPath}`)
  console.log(`[conclusion] ${JSON.stringify(report.conclusion)}`)
}

await main()
