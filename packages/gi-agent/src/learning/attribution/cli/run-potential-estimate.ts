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
 * Φ 势函数估计 CLI（action-attribution-spec §2.1）。
 *
 * ```
 * pnpm exec gnx src/learning/attribution/cli/run-potential-estimate.ts \
 *   --log <game_state_log.json> --entry <index> \
 *   [--perspective 0|1] [--rollouts 32] [--seed-set <name>] \
 *   [--batch-size 8] [--bootstrap-iterations 1000] [--timeout-ms 60000] \
 *   [--out-dir output/attribution-testdata] [--out <file>] [--quiet]
 * ```
 *
 * stdout 打 `PotentialEstimateV1` JSON；同时在 `<out-dir>` 落同名文件
 * （`--out` 可指定确切路径）。诊断信息（逐批胜率、耗时）走 stderr。
 */

import { readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  type GameStateLogEntry,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { BaselinePolicy } from "../../../runtime/policy/baseline-policy.js"
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_BOOTSTRAP_ITERATIONS,
  DEFAULT_PAIRED_SEED_SET,
  DEFAULT_REF_POLICY_ID,
  DEFAULT_ROLLOUTS,
  DEFAULT_TIMEOUT_MS,
  batchWinRatesOf,
  estimatePotential,
  deriveSeedSet,
  type RolloutResult,
} from "../potential.js"
import { resolveOutputDir } from "../potential-paths.js"
import type { PotentialEstimateV1 } from "../types.js"

interface CliOptions {
  log: string
  entry: number
  perspective: 0 | 1
  rollouts: number
  seedSet: string
  batchSize: number
  bootstrapIterations: number
  timeoutMs: number
  outDir?: string
  out?: string
  quiet: boolean
}

function parseCli(argv: readonly string[]): CliOptions {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      log: { type: "string" },
      entry: { type: "string" },
      perspective: { type: "string", default: "0" },
      rollouts: { type: "string", default: String(DEFAULT_ROLLOUTS) },
      "seed-set": { type: "string", default: DEFAULT_PAIRED_SEED_SET },
      "batch-size": { type: "string", default: String(DEFAULT_BATCH_SIZE) },
      "bootstrap-iterations": {
        type: "string",
        default: String(DEFAULT_BOOTSTRAP_ITERATIONS),
      },
      "timeout-ms": { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
      "ref-policy": { type: "string", default: DEFAULT_REF_POLICY_ID },
      "out-dir": { type: "string" },
      out: { type: "string" },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    strict: false,
    allowPositionals: false,
  })

  if (values.help) {
    console.log(
      [
        "run-potential-estimate.ts — Φ 势函数估计器",
        "",
        "  --log <path>               game_state_log.json 路径（必需）",
        "  --entry <index>            日志条目下标（必需；须 canResume=true）",
        "  --perspective 0|1          估值视角（默认 0）",
        `  --rollouts <n>             rollout 总数 K（默认 ${DEFAULT_ROLLOUTS}）`,
        `  --seed-set <name>          配对种子集标识（默认 ${DEFAULT_PAIRED_SEED_SET}）`,
        `  --batch-size <n>           bootstrap 的 seed batch 大小（默认 ${DEFAULT_BATCH_SIZE}）`,
        `  --bootstrap-iterations <n> 重抽样次数（默认 ${DEFAULT_BOOTSTRAP_ITERATIONS}）`,
        `  --timeout-ms <n>           单局超时（默认 ${DEFAULT_TIMEOUT_MS}）`,
        "  --ref-policy <id>          参照策略标识（目前仅 baseline-policy）",
        "  --out-dir <dir>            输出目录（默认 <repo>/output/attribution-testdata）",
        "  --out <file>               输出文件确切路径",
        "  --quiet                    不打印诊断信息",
      ].join("\n"),
    )
    process.exit(0)
  }

  const log = values.log as string | undefined
  const entryRaw = values.entry as string | undefined
  if (!log || entryRaw === undefined) {
    throw new Error("--log 与 --entry 为必需参数（--help 看用法）")
  }
  const perspective = Number(values.perspective)
  if (perspective !== 0 && perspective !== 1) {
    throw new Error(`--perspective 必须是 0 或 1，收到 ${String(values.perspective)}`)
  }
  const refPolicy = values["ref-policy"] as string
  if (refPolicy !== DEFAULT_REF_POLICY_ID) {
    throw new Error(
      `--ref-policy 目前只支持 "${DEFAULT_REF_POLICY_ID}"，收到 "${refPolicy}"`,
    )
  }
  const positiveInt = (name: string, raw: string): number => {
    const n = Number(raw)
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`${name} 必须是正整数，收到 ${raw}`)
    }
    return n
  }
  const entry = Number(entryRaw)
  if (!Number.isInteger(entry) || entry < 0) {
    throw new Error(`--entry 必须是非负整数，收到 ${entryRaw}`)
  }

  return {
    log,
    entry,
    perspective: perspective as 0 | 1,
    rollouts: positiveInt("--rollouts", values.rollouts as string),
    seedSet: values["seed-set"] as string,
    batchSize: positiveInt("--batch-size", values["batch-size"] as string),
    bootstrapIterations: positiveInt(
      "--bootstrap-iterations",
      values["bootstrap-iterations"] as string,
    ),
    timeoutMs: positiveInt("--timeout-ms", values["timeout-ms"] as string),
    outDir: values["out-dir"] as string | undefined,
    out: values.out as string | undefined,
    quiet: values.quiet as boolean,
  }
}

function loadEntries(logPath: string): GameStateLogEntry[] {
  const abs = resolve(process.cwd(), logPath)
  const raw = JSON.parse(readFileSync(abs, "utf-8")) as {
    gv?: string
    store?: unknown[]
    log?: unknown[]
  }
  const data = getData((raw.gv ?? CURRENT_VERSION) as Parameters<typeof getData>[0])
  return deserializeGameStateLog(
    data,
    raw as Parameters<typeof deserializeGameStateLog>[1],
  )
}

async function main(): Promise<void> {
  const opts = parseCli(process.argv.slice(2))
  const absLog = resolve(process.cwd(), opts.log)
  const entries = loadEntries(opts.log)
  if (!Number.isInteger(opts.entry) || opts.entry < 0 || opts.entry >= entries.length) {
    throw new Error(`--entry ${opts.entry} 越界（该日志共 ${entries.length} 条）`)
  }
  const entry = entries[opts.entry]!
  if (!entry.canResume) {
    throw new Error(`entry #${opts.entry} 的 canResume=false，无法作为续打起点`)
  }

  const stateRef = `${dirname(absLog)}#${opts.entry}`
  const seeds = deriveSeedSet(opts.seedSet, opts.rollouts)
  const startedAt = Date.now()
  const rolloutRows: RolloutResult[] = []
  const estimate: PotentialEstimateV1 = await estimatePotential(entry.state, {
    perspective: opts.perspective,
    stateRef,
    rollouts: opts.rollouts,
    pairedSeedSet: opts.seedSet,
    batchSize: opts.batchSize,
    bootstrapIterations: opts.bootstrapIterations,
    timeoutMs: opts.timeoutMs,
    refPolicyId: DEFAULT_REF_POLICY_ID,
    createRefPolicy: () => new BaselinePolicy(),
    onRollout: (r) => rolloutRows.push(r),
  })
  const elapsedMs = Date.now() - startedAt

  const batchRates = batchWinRatesOf(
    rolloutRows.map((r) => r.score),
    opts.batchSize,
  )
  if (!opts.quiet) {
    console.error(
      `[potential] ${basename(absLog)}#${opts.entry} phase=${entry.state.phase} ` +
        `round=${entry.state.roundNumber} perspective=${opts.perspective} ` +
        `seeds=${seeds.length} batches=${batchRates.length}`,
    )
    console.error(
      `[potential] batch win rates = [${batchRates.map((r) => r.toFixed(3)).join(", ")}]`,
    )
    if (batchRates.length < 2) {
      console.error(
        `[potential] 警告：只有 ${batchRates.length} 个 seed batch ⇒ bootstrap CI 退化（全等宽 0）。` +
          `请取 rollouts ≥ 2 × batch-size（默认 batch-size=${DEFAULT_BATCH_SIZE}）。`,
      )
    }
    console.error(
      `[potential] winners = [${rolloutRows
        .map((r) => (r.winner === null ? "null" : r.winner))
        .join(",")}]`,
    )
    console.error(
      `[potential] ${opts.rollouts} rollouts in ${elapsedMs}ms ` +
        `(avg ${(elapsedMs / Math.max(1, opts.rollouts)).toFixed(0)}ms/game)`,
    )
  }

  const json = `${JSON.stringify(estimate, null, 2)}\n`
  const outPath = opts.out
    ? resolve(process.cwd(), opts.out)
    : join(
        resolveOutputDir(opts.outDir),
        `potential-${basename(dirname(absLog))}-e${opts.entry}-p${opts.perspective}-${opts.seedSet}.json`,
      )
  writeFileSync(outPath, json, "utf-8")
  if (!opts.quiet) {
    console.error(`[potential] 落盘 ${outPath}`)
  }
  process.stdout.write(json)
}

await main()
