// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * run-window-dividend — L1 窗口层实测驱动：窗口切片 × 强制反事实 → 二阶交互红利。
 *
 * 用法（仓库根目录；不要带 NODE_ENV=development）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/run-window-dividend.ts \
 *     --run-dir output/attribution-testdata/game-0001 \
 *     [--rollouts 16] [--seed-set w3-window-v1] [--pair-mode distance] [--max-pairs 6] \
 *     [--max-steps 6] [--min-steps 2] [--long-sequence chunk|first] \
 *     [--budget-rollouts 0] [--max-windows 0] [--slices <window-slices.json>] [--out <dir>]
 *
 * 输出：<out>/window-dividend.json（WindowDividendReportV1）+ window-dividend.md
 *
 * 口径：每窗口按**它自己那一侧**的视角读（actor view）；v(T) = T 中的行动按位置强制、
 * 其余位 π_ref 的 K 局同种子配对胜率；dividend 的 CI = 逐种子配对差分 bootstrap。
 */

import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { estimateDeviationValue, estimateForcedValue } from "../window-counterfactual.js"
import { extractWindowSlicesForRunDir } from "./run-window-slices.js"
import {
  buildWindowDividendReport,
  coalitionKey,
  formatWindowDividendReport,
  secondOrderDividend,
  selectPairs,
  singleReading,
  type CoalitionSample,
} from "../window-dividend.js"
import type {
  ForcedStepV1,
  WindowDividendReportV1,
  WindowSliceSetV1,
  WindowSliceV1,
} from "../types.js"

interface Cli {
  runDir: string
  out: string
  slices: string
  rollouts: number
  batchSize: number
  seedSet: string
  maxSteps: number
  minSteps: number
  longSequence: "chunk" | "first"
  pairMode: "distance" | "adjacent"
  intervention: "actual" | "deviation"
  maxPairs: number
  maxWindows: number
  budgetRollouts: number
  timeoutMs: number
  bootstrapIterations: number
  quiet: boolean
}

function parseCli(): Cli {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      out: { type: "string", default: "" },
      slices: { type: "string", default: "" },
      rollouts: { type: "string", default: "16" },
      "batch-size": { type: "string", default: "4" },
      "seed-set": { type: "string", default: "w3-window-v1" },
      "max-steps": { type: "string", default: "6" },
      "min-steps": { type: "string", default: "2" },
      "long-sequence": { type: "string", default: "chunk" },
      "pair-mode": { type: "string", default: "distance" },
      intervention: { type: "string", default: "actual" },
      "max-pairs": { type: "string", default: "6" },
      "max-windows": { type: "string", default: "0" },
      "budget-rollouts": { type: "string", default: "0" },
      "timeout-ms": { type: "string", default: "45000" },
      "bootstrap-iterations": { type: "string", default: "1000" },
      quiet: { type: "boolean", default: false },
    },
    strict: true,
  })
  if (!values["run-dir"]) {
    console.error("缺少 --run-dir <game 目录（含 game_state_log.json）>")
    process.exit(1)
  }
  const pairMode = values["pair-mode"]!
  if (pairMode !== "distance" && pairMode !== "adjacent") {
    console.error(`--pair-mode 只接受 distance|adjacent，收到 ${pairMode}`)
    process.exit(1)
  }
  const intervention = values.intervention!
  if (intervention !== "actual" && intervention !== "deviation") {
    console.error(`--intervention 只接受 actual|deviation，收到 ${intervention}`)
    process.exit(1)
  }
  const longSequence = values["long-sequence"]!
  if (longSequence !== "chunk" && longSequence !== "first") {
    console.error(`--long-sequence 只接受 chunk|first，收到 ${longSequence}`)
    process.exit(1)
  }
  return {
    runDir: resolve(values["run-dir"]!),
    out: values.out!,
    slices: values.slices!,
    rollouts: Number.parseInt(values.rollouts!, 10),
    batchSize: Number.parseInt(values["batch-size"]!, 10),
    seedSet: values["seed-set"]!,
    maxSteps: Number.parseInt(values["max-steps"]!, 10),
    minSteps: Number.parseInt(values["min-steps"]!, 10),
    longSequence,
    pairMode,
    intervention,
    maxPairs: Number.parseInt(values["max-pairs"]!, 10),
    maxWindows: Number.parseInt(values["max-windows"]!, 10),
    budgetRollouts: Number.parseInt(values["budget-rollouts"]!, 10),
    timeoutMs: Number.parseInt(values["timeout-ms"]!, 10),
    bootstrapIterations: Number.parseInt(values["bootstrap-iterations"]!, 10),
    quiet: values.quiet!,
  }
}

interface WindowEvaluation {
  window: WindowDividendReportV1["windows"][number]
  coalitions: Map<string, CoalitionSample>
}

async function evaluateWindow(args: {
  slice: WindowSliceV1
  log: (msg: string) => void
  cli: Cli
  stateAt: (entryIndex: number) => ReturnType<typeof deserializeGameStateLog>[number]["state"]
  data: ReturnType<typeof getData>
  onRollouts: (n: number) => void
}): Promise<WindowEvaluation> {
  const { slice, cli } = args
  const steps = slice.steps.map((s) => s.step_index)
  const pairs = selectPairs(steps, cli.pairMode, cli.maxPairs)
  const coalitionList: number[][] = [[], ...steps.map((s) => [s]), ...pairs.map(([a, b]) => [a, b])]
  const startState = args.stateAt(slice.start_entry_index)
  const coalitions = new Map<string, CoalitionSample>()

  for (const coalition of coalitionList) {
    const forced: ForcedStepV1[] = coalition.map((stepIndex) => {
      const step = slice.steps[stepIndex]!
      return {
        ordinal: stepIndex,
        side: slice.side,
        identity: step.identity,
        round: slice.round,
        entry_index: step.entry_index,
      }
    })
    const t0 = Date.now()
    const common = {
      side: slice.side,
      perspective: slice.side,
      rollouts: cli.rollouts,
      pairedSeedSet: cli.seedSet,
      batchSize: cli.batchSize,
      bootstrapIterations: cli.bootstrapIterations,
      timeoutMs: cli.timeoutMs,
      data: args.data,
      stateRef: `${slice.game_id}#${slice.start_entry_index}#${coalitionKey(coalition)}`,
    } as const
    const estimate =
      cli.intervention === "deviation"
        ? await estimateDeviationValue(startState, {
            ...common,
            deviations: coalition.map((stepIndex) => ({
              ordinal: stepIndex,
              round: slice.round,
              avoidIdentity: slice.steps[stepIndex]!.identity,
            })),
          })
        : await estimateForcedValue(startState, { ...common, forced })
    args.onRollouts(cli.rollouts)
    coalitions.set(coalitionKey(coalition), {
      steps: coalition,
      phi: estimate.phi,
      perSeed: estimate.perSeed,
      forcing: estimate.forcing,
    })
    args.log(
      `  T={${coalitionKey(coalition)}} v=${(estimate.phi.win_rate * 100).toFixed(1)}% ` +
        `${cli.intervention === "deviation" ? "偏离" : "强制"} ${estimate.forcing.applied}/${estimate.forcing.total} ` +
        `(${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    )
  }

  const empty = coalitions.get("∅")!
  const singles = steps.map((s) => {
    const value = coalitions.get(coalitionKey([s]))!
    return singleReading({
      stepIndex: s,
      identity: slice.steps[s]!.identity,
      emptyValue: empty,
      value,
      bootstrapIterations: cli.bootstrapIterations,
    })
  })
  const pairReadings = pairs.map(([i, j]) =>
    secondOrderDividend({
      i,
      j,
      emptyValue: empty,
      iValue: coalitions.get(coalitionKey([i]))!,
      jValue: coalitions.get(coalitionKey([j]))!,
      pairValue: coalitions.get(coalitionKey([i, j]))!,
      bootstrapIterations: cli.bootstrapIterations,
    }),
  )
  const notes = [...slice.notes]
  notes.push(
    `干预方式=${cli.intervention}｜行动对选取：pair-mode=${cli.pairMode}, max-pairs=${cli.maxPairs} ⇒ 评估 ${pairs.length}/${(steps.length * (steps.length - 1)) / 2} 对（机械选取：按距离升序，不看读数）`,
  )
  if (slice.steps.some((s) => (s.long_sequence_offset ?? 0) > 0)) {
    notes.push(
      `本窗口为该 round 该侧序列的第 ${(slice.steps[0]!.long_sequence_offset ?? 0) + 1} 步起（不重叠分段）`,
    )
  }
  return {
    window: {
      window_id: slice.window_id,
      round: slice.round,
      side: slice.side,
      step_count: steps.length,
      included_steps: steps,
      step_identities: slice.steps.map((s) => s.identity),
      baseline_phi: empty.phi,
      singles,
      pairs: pairReadings,
      notes,
    },
    coalitions,
  }
}

async function main() {
  const cli = parseCli()
  const log = (...args: unknown[]) => {
    if (!cli.quiet) console.error("[window-dividend]", ...args)
  }
  const started = Date.now()
  const data = getData(CURRENT_VERSION)
  const rawLog = JSON.parse(await readFile(join(cli.runDir, "game_state_log.json"), "utf-8"))
  const entries = deserializeGameStateLog(data, rawLog)
  let gameId = cli.runDir.split(/[\\/]/).pop() ?? "unknown"
  let metaWarnings: string[] = []
  try {
    const meta = JSON.parse(await readFile(join(cli.runDir, "meta.json"), "utf-8")) as {
      game_id?: string
    }
    if (meta.game_id) gameId = meta.game_id
  } catch {
    metaWarnings.push("meta.json 缺失，game_id 从目录名推断")
  }

  let sliceSet: WindowSliceSetV1
  if (cli.slices) {
    sliceSet = JSON.parse(await readFile(resolve(cli.slices), "utf-8")) as WindowSliceSetV1
    if (sliceSet.schema_version !== "window_slice_set.v1") {
      console.error(`--slices 产物 schema_version 不符：${sliceSet.schema_version}`)
      process.exit(1)
    }
    log(`装载切片产物 ${cli.slices}（${sliceSet.windows.length} 窗口）`)
  } else {
    const extracted = await extractWindowSlicesForRunDir({
      runDir: cli.runDir,
      maxSteps: cli.maxSteps,
      minSteps: cli.minSteps,
      maxCandidates: 16,
      targetSpan: 4,
      probeAmbiguity: false,
      onProgress: (done, total) => {
        if (!cli.quiet && (done % 20 === 0 || done === total)) log(`切片探测 ${done}/${total}`)
      },
    })
    sliceSet = {
      ...extracted.set,
      windows: extracted.set.windows,
    }
  }

  const windowsAll = sliceSet.windows
  const selected =
    cli.maxWindows > 0 ? windowsAll.slice(0, cli.maxWindows) : windowsAll

  const warnings: string[] = [...sliceSet.warnings, ...metaWarnings]
  if (selected.length === 0) {
    warnings.push("没有满足 min-steps 的窗口（该局单侧行动序列都短于阈值）")
  }
  if (selected.length < windowsAll.length) {
    warnings.push(
      `--max-windows=${cli.maxWindows} 截断：本局共 ${windowsAll.length} 个窗口，本次只评估前 ${selected.length} 个（预算控制，非随机）`,
    )
  }

  const stateAt = (entryIndex: number) => entries[entryIndex]!.state
  const evaluations: WindowEvaluation[] = []
  let rolloutsUsed = 0
  let budgetHit = false
  for (const slice of selected) {
    log(`窗口 ${slice.window_id}（${slice.steps.length} 步）`)
    const plannedCoalitions =
      1 +
      slice.steps.length +
      selectPairs(
        slice.steps.map((s) => s.step_index),
        cli.pairMode,
        cli.maxPairs,
      ).length
    if (cli.budgetRollouts > 0 && rolloutsUsed + plannedCoalitions * cli.rollouts > cli.budgetRollouts) {
      warnings.push(
        `预算闸：已用 ${rolloutsUsed} rollouts，下一个窗口需 ${plannedCoalitions * cli.rollouts}，超过 --budget-rollouts=${cli.budgetRollouts} ⇒ 停止（本报告为部分窗口）`,
      )
      budgetHit = true
      break
    }
    const evaluation = await evaluateWindow({
      slice,
      log,
      cli,
      stateAt,
      data,
      onRollouts: (n) => {
        rolloutsUsed += n
      },
    })
    evaluations.push(evaluation)
  }
  if (budgetHit) {
    warnings.push("部分窗口未评估（预算闸），n/a 比例与显著性计数只覆盖已评估部分")
  }

  const report = buildWindowDividendReport({
    gameId,
    intervention: cli.intervention,
    refPolicy: "baseline-policy",
    pairedSeedSet: cli.seedSet,
    rolloutsPerValue: cli.rollouts,
    seedBatchSize: cli.batchSize,
    bootstrapIterations: cli.bootstrapIterations,
    timeoutMs: cli.timeoutMs,
    elapsedMs: Date.now() - started,
    windows: evaluations.map((e) => e.window),
    warnings,
  })

  const outDir = cli.out ? resolve(cli.out) : join(cli.runDir, "window-dividend")
  await mkdir(outDir, { recursive: true })
  await writeFile(
    join(outDir, "window-dividend.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf-8",
  )
  await writeFile(
    join(outDir, "window-dividend.md"),
    `${formatWindowDividendReport(report)}\n`,
    "utf-8",
  )

  console.log(
    JSON.stringify(
      {
        game_id: report.game_id,
        windows: report.totals.windows,
        pairs_evaluated: report.totals.pairs_evaluated,
        pairs_na: report.totals.pairs_na,
        synergy: report.totals.synergy_count,
        interference: report.totals.interference_count,
        coalition_values: report.totals.coalition_values,
        rollouts: report.totals.rollouts,
        intervention: report.intervention ?? "actual",
        forcing_hit_rate: report.guardrails.forcing_hit_rate,
        elapsed_ms: report.totals.elapsed_ms,
        out: outDir,
      },
      null,
      2,
    ),
  )
}

if (process.argv[1] && /run-window-dividend\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
