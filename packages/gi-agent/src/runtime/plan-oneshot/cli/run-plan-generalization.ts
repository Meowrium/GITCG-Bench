// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <https://www.gnu.org/licenses/>.

/**
 * plan:generalization — 泛化读数（G1 规则复现率 / G4 骰面组成位移）的**薄壳**：
 * 从既有批次/trace 产物生产逐局输入（`../generalization-input.ts`），调统计纯函数
 * （`../generalization-stats.ts` / `../dice-stratum.ts`），把报告与输入旁档落盘。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm run plan:generalization -- --readout g1 <batchDir...> --pool rating|heldout
 *                                [--out <report.json>] [--side 0|1] [--min-matched-per-half N]
 *                                [--min-unmatched-per-half N] [--replicates N]
 *                                [--permutations N] [--seed N] [--alpha F]
 *   pnpm run plan:generalization -- --readout g4 <ratingDir...>
 *                                [--evidence <dir>...] [--out <report.json>]
 *                                [--side 0|1] [--min-games-per-arm N]
 *   两者都接受 `--input <sidecar.json>`：跳过生产、直接读已落盘的输入旁档（复现路径）。
 *
 * 产物（无 `--out` 时报告打到 stdout，**不写文件**）：
 * - `<out>`：报告（`plan-generalization-stats/1` 或 `plan-dice-stratum/1`，schema 由模块写）；
 * - `<out>.input.json`：本次**实际**输入旁档（逐局行 + 生产者记账：池标签、跳过原因），
 *   schema = `plan-dice-stratum-input/1`（G4）/ `plan-generalization-input/1`（G1）；
 *   G4 的 `--input` 也接受 legacy `plan-dice-stratum/1` 旁档（字段一致）。
 *
 * 授权边界：只读批次目录、只写 `--out` 与其 `.input.json` 旁档（与 plan:chain-stats /
 * plan:pattern-stats 同口径）。不跑对局、不改任何 trace。
 *
 * 口径硬约束（生产者侧）：
 * - G1 的 `matchedRuleKeys` 只来自 trace 的 `entries[].matchedRule`（逐局二元），**不用**
 *   summary 的 `perRuleHits`（决策点次数）；
 * - G4 的 `initialDice` 只经 `openingDiceOfTrace`（首个 rerollDice 决策点的决策前快照），
 *   取不到就跳过并记原因，不推断。
 */

import { mkdirSync, writeFileSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import {
  GENERALIZATION_STATS_SCHEMA,
  parseGeneralizationInput,
  computeGeneralizationStats,
  DEFAULT_MIN_MATCHED_PER_HALF,
  DEFAULT_MIN_UNMATCHED_PER_HALF,
  DEFAULT_BOOTSTRAP_REPLICATES,
  DEFAULT_PERMUTATIONS,
  DEFAULT_GENERALIZATION_SEED,
  DEFAULT_ALPHA,
} from "../generalization-stats.js"
import {
  DICE_STRATUM_INPUT_SCHEMA,
  DICE_STRATUM_SCHEMA,
  parseDiceStratumInput,
  computeDiceStratumShift,
  DEFAULT_MIN_GAMES_PER_ARM,
} from "../dice-stratum.js"
import {
  diceStratumInputOf,
  generalizationInputOf,
  type GeneralizationProducerNotes,
  type GeneralizationSourceSpec,
} from "../generalization-input.js"

const USAGE =
  "用法：pnpm run plan:generalization -- --readout g1 <batchDir...> --pool rating|heldout [--out <report.json>] [--side 0|1] [--min-matched-per-half N] [--min-unmatched-per-half N] [--replicates N] [--permutations N] [--seed N] [--alpha F] | "
  + "--readout g4 <ratingDir...> [--evidence <dir>...] [--out <report.json>] [--side 0|1] [--min-games-per-arm N] | "
  + "任意 readout 均可用 --input <sidecar.json> 直接读输入旁档"

export interface GeneralizationCliArgs {
  readout: "g1" | "g4"
  /** 生产输入用的源目录（g1 = 评级批次；g4 = 评级批次） */
  dirs: string[]
  /** g4 的证据池目录（只判「该骰面组合是否出现过」） */
  evidenceDirs: string[]
  out: string | null
  side: 0 | 1
  pool: string | null
  input: string | null
  minMatchedPerHalf: number
  minUnmatchedPerHalf: number
  replicates: number
  permutations: number
  seed: number
  alpha: number
  minGamesPerArm: number
}

function numberArg(flag: string, raw: string | undefined): number {
  const value = Number(raw)
  if (raw === undefined || raw === "" || !Number.isFinite(value)) {
    throw new Error(`${flag} 需要数值参数，得到：${String(raw)}\n${USAGE}`)
  }
  return value
}

export function parseGeneralizationArgs(argv: readonly string[]): GeneralizationCliArgs {
  const args = argv.filter((a) => a !== "--")
  const out: GeneralizationCliArgs = {
    readout: "g1",
    dirs: [],
    evidenceDirs: [],
    out: null,
    side: 0,
    pool: null,
    input: null,
    minMatchedPerHalf: DEFAULT_MIN_MATCHED_PER_HALF,
    minUnmatchedPerHalf: DEFAULT_MIN_UNMATCHED_PER_HALF,
    replicates: DEFAULT_BOOTSTRAP_REPLICATES,
    permutations: DEFAULT_PERMUTATIONS,
    seed: DEFAULT_GENERALIZATION_SEED,
    alpha: DEFAULT_ALPHA,
    minGamesPerArm: DEFAULT_MIN_GAMES_PER_ARM,
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    switch (a) {
      case "--readout": {
        const raw = args[++i]
        if (raw !== "g1" && raw !== "g4") throw new Error(`--readout 需为 g1|g4，得到：${String(raw)}\n${USAGE}`)
        out.readout = raw
        break
      }
      case "--out":
        out.out = args[++i] ?? ""
        if (out.out === "") throw new Error(`--out 需要参数\n${USAGE}`)
        break
      case "--side": {
        const raw = args[++i]
        if (raw !== "0" && raw !== "1") throw new Error(`--side 需为 0|1，得到：${String(raw)}\n${USAGE}`)
        out.side = raw === "0" ? 0 : 1
        break
      }
      case "--pool": {
        const raw = args[++i] ?? ""
        if (raw !== "rating" && raw !== "heldout") {
          throw new Error(`--pool 只接受 rating|heldout（口径：G1 不用证据池的结局分；本次 ${JSON.stringify(raw)}）\n${USAGE}`)
        }
        out.pool = raw
        break
      }
      case "--input":
        out.input = args[++i] ?? ""
        if (out.input === "") throw new Error(`--input 需要参数\n${USAGE}`)
        break
      case "--evidence": {
        const dir = args[++i]
        if (dir === undefined || dir.startsWith("--")) throw new Error(`--evidence 需要目录\n${USAGE}`)
        out.evidenceDirs.push(dir)
        break
      }
      case "--min-matched-per-half":
        out.minMatchedPerHalf = numberArg(a, args[++i])
        break
      case "--min-unmatched-per-half":
        out.minUnmatchedPerHalf = numberArg(a, args[++i])
        break
      case "--replicates":
        out.replicates = numberArg(a, args[++i])
        break
      case "--permutations":
        out.permutations = numberArg(a, args[++i])
        break
      case "--seed":
        out.seed = numberArg(a, args[++i])
        break
      case "--alpha":
        out.alpha = numberArg(a, args[++i])
        break
      case "--min-games-per-arm":
        out.minGamesPerArm = numberArg(a, args[++i])
        break
      default:
        if (a.startsWith("--")) throw new Error(`未知参数：${a}\n${USAGE}`)
        out.dirs.push(a)
    }
  }
  if (out.input === null && out.dirs.length === 0) throw new Error(USAGE)
  // 口径硬约束：G1 的结局分只能来自评级池或封存池（证据池的结局分不进 G1）。
  // 生产路径必须显式声明，避免把任意归档批次默认当成评级池。
  if (out.readout === "g1" && out.input === null && out.pool === null) {
    throw new Error(`--readout g1 必须显式声明 --pool rating|heldout（不默认：证据池的结局分不得进 G1）\n${USAGE}`)
  }
  if (out.readout === "g4" && out.input === null && out.evidenceDirs.length === 0) {
    throw new Error(`--readout g4 需要至少一个 --evidence 目录（seen/unseen 的判定池）\n${USAGE}`)
  }
  return out
}

function sourceSpecs(dirs: readonly string[], side: 0 | 1, pool: string | null, label?: string): GeneralizationSourceSpec[] {
  return dirs.map((dir) => ({
    dir,
    side,
    ...(pool !== null ? { pool } : {}),
    ...(label !== undefined ? { label } : {}),
  }))
}

function writeOut(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf-8")
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf-8")) as unknown
}

function inputSidecarPathOf(outPath: string): string {
  return outPath.endsWith(".json")
    ? outPath.slice(0, -".json".length) + ".input.json"
    : outPath + ".input.json"
}

export async function runGeneralizationCli(argv: readonly string[]): Promise<number> {
  const args = parseGeneralizationArgs(argv)
  if (args.readout === "g1") {
    let input
    let notes: GeneralizationProducerNotes | undefined
    if (args.input !== null) {
      const parsed = parseGeneralizationInput(readJsonFile(args.input))
      if (parsed.input === null) {
        throw new Error(`--input 不是合法的 plan-generalization-input/1：${parsed.errors.join("; ")}`)
      }
      input = parsed.input
    } else {
      const produced = await generalizationInputOf(sourceSpecs(args.dirs, args.side, args.pool))
      input = produced.input
      notes = produced.notes
    }
    const report = computeGeneralizationStats(input, {
      minMatchedPerHalf: args.minMatchedPerHalf,
      minUnmatchedPerHalf: args.minUnmatchedPerHalf,
      replicates: args.replicates,
      permutations: args.permutations,
      seed: args.seed,
      alpha: args.alpha,
    })
    const payload = notes === undefined ? report : { ...report, producer: notes }
    if (args.out === null) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n")
    } else {
      writeOut(args.out, payload)
      writeOut(inputSidecarPathOf(args.out), notes === undefined ? input : { ...input, producer: notes })
      console.log(`${GENERALIZATION_STATS_SCHEMA} 报告 → ${args.out}`)
      console.log(`输入旁档 → ${inputSidecarPathOf(args.out)}（${input.games.length} 局）`)
    }
    return 0
  }

  let input
  let notes: GeneralizationProducerNotes | undefined
  if (args.input !== null) {
    const parsed = parseDiceStratumInput(readJsonFile(args.input))
    if (parsed.input === null) {
      // 报错点名**规范输入 schema**（t33：早前只认报告 schema，导致自己写出的旁档被自己拒收）
      throw new Error(
        `--input 不是合法的 G4 输入旁档（schema 应为 ${DICE_STRATUM_INPUT_SCHEMA}，兼容 ${DICE_STRATUM_SCHEMA}）：`
        + parsed.errors.join("; "),
      )
    }
    input = parsed.input
  } else {
    const produced = await diceStratumInputOf(
      sourceSpecs(args.dirs, args.side, "rating"),
      sourceSpecs(args.evidenceDirs, args.side, "evidence"),
    )
    input = produced.input
    notes = produced.notes
  }
  const report = computeDiceStratumShift(input, { minGamesPerArm: args.minGamesPerArm })
  const payload = notes === undefined ? report : { ...report, producer: notes }
  if (args.out === null) {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n")
  } else {
    writeOut(args.out, payload)
    // 输入旁档一律带规范 schema 自描述：生产者路径已带；`--input` 复算路径（parser 剥掉 schema）在此补回
    writeOut(
      inputSidecarPathOf(args.out),
      { ...input, schema: DICE_STRATUM_INPUT_SCHEMA, ...(notes === undefined ? {} : { producer: notes }) },
    )
    console.log(`${DICE_STRATUM_SCHEMA} 报告 → ${args.out}`)
    console.log(`输入旁档 → ${inputSidecarPathOf(args.out)}（rating ${input.ratingGames.length} 局 / evidence ${input.evidenceGames.length} 局）`)
  }
  return 0
}

/**
 * 仅当本文件被直接执行时跑 CLI（被单测 / 其他模块 import 时不跑）。
 * 与 run-plan-gate.ts / run-plan-select.ts / run-plan-author.ts 同一守卫写法。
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
  try {
    await runGeneralizationCli(process.argv.slice(2))
  } catch (error) {
    console.error(`[plan:generalization] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
