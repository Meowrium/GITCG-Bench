// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * run-game-attribution — 单局 ΔΦ 归因驱动 CLI（集成 L0 事件归因 + Φ 估计 + telescoping 校验）
 *
 * 用法（仓库根目录，不要带 NODE_ENV=development，见 potential 模块坑位说明）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/run-game-attribution.ts \
 *     --run-dir output/attribution-testdata/game-0001 \
 *     [--perspective 0|1] [--rollouts 32] [--seed-set attr-v1] \
 *     [--stride 1] [--max-points 0] [--out <dir>] [--include-opening]
 *
 * `--include-opening`（W2.2，缺省 off）：把**首个 action 决策点之前**的 canResume 断点
 * （initHands / initActives / roll，实测可续打）也纳入估值序列 ⇒ Φ(s₀) 前移到开局前，
 * 换牌/出战选择/首轮骰子的方差从首个行动步里拆出（这些区间一律归 environment 桶）。
 *
 * 输出：<out>/report.json（GameAttributionReportV1）+ <out>/report.md（人读摘要）
 */

import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, deserializeGameStateLog } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { computeEventAttribution } from "../event-attribution.js"
import { estimatePotential } from "../potential.js"
import {
  buildGameReport,
  formatGameReport,
  isOpeningPhase,
  type TrajectoryPhiPoint,
} from "../delta-phi.js"
import type { GameAttributionReportV1 } from "../types.js"

function parseCli() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      perspective: { type: "string", default: "0" },
      rollouts: { type: "string", default: "32" },
      "seed-set": { type: "string", default: "attr-v1" },
      stride: { type: "string", default: "1" },
      "max-points": { type: "string", default: "0" },
      out: { type: "string", default: "" },
      "batch-size": { type: "string", default: "8" },
      "include-opening": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
    },
    strict: true,
  })
  if (!values["run-dir"]) {
    console.error("缺少 --run-dir <game 目录（含 game_state_log.json 与 meta.json）>")
    process.exit(1)
  }
  return {
    runDir: resolve(values["run-dir"]!),
    perspective: Number.parseInt(values.perspective!, 10) as 0 | 1,
    rollouts: Number.parseInt(values.rollouts!, 10),
    seedSet: values["seed-set"]!,
    stride: Math.max(1, Number.parseInt(values.stride!, 10)),
    maxPoints: Number.parseInt(values["max-points"]!, 10),
    out: values.out!,
    batchSize: Number.parseInt(values["batch-size"]!, 10),
    includeOpening: values["include-opening"]!,
    quiet: values.quiet!,
  }
}

interface GameMeta {
  game_id?: string
  winner?: 0 | 1 | null
  seed?: number
}

async function main() {
  const cli = parseCli()
  const log = (...args: unknown[]) => {
    if (!cli.quiet) console.error("[attr]", ...args)
  }

  const rawLog = JSON.parse(await readFile(join(cli.runDir, "game_state_log.json"), "utf-8"))
  let meta: GameMeta = {}
  try {
    meta = JSON.parse(await readFile(join(cli.runDir, "meta.json"), "utf-8")) as GameMeta
  } catch {
    log("meta.json 缺失，从状态日志推断 game_id / winner")
  }
  const gameId = meta.game_id ?? cli.runDir.split(/[\\/]/).pop() ?? "unknown"

  const data = getData(CURRENT_VERSION)
  const entries = deserializeGameStateLog(data, rawLog)
  log(`反序列化 ${entries.length} 条 entry`)

  // 归因点 = canResume 断点。action 相位 = 决策点（branch-eval 同口径）；
  // `--include-opening` 再把首个决策点之前的开局断点（initHands/initActives/roll）纳进来。
  const resumable = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.canResume)
  const actionPoints = resumable.filter(({ entry }) => entry.state.phase === "action")
  log(`canResume 断点 ${resumable.length} 个（其中 action 决策点 ${actionPoints.length} 个）`)

  const firstActionIdx = resumable.findIndex(({ entry }) => entry.state.phase === "action")
  const openingPoints =
    cli.includeOpening && firstActionIdx > 0
      ? resumable.slice(0, firstActionIdx).filter(({ entry }) => isOpeningPhase(entry.state.phase))
      : []
  if (cli.includeOpening) {
    log(
      `开局段断点 ${openingPoints.length} 个：` +
        (openingPoints.length > 0
          ? openingPoints.map((p) => `#${p.index}(${p.entry.state.phase})`).join(" ")
          : "无（首断点即 action）"),
    )
  }

  const picked = actionPoints.filter((_, i) => i % cli.stride === 0)
  const limitedActions = cli.maxPoints > 0 ? picked.slice(0, cli.maxPoints) : picked
  const limited = [...openingPoints, ...limitedActions]
  if (limited.length < 2) {
    console.error(`可归因点不足（${limited.length} 个），无法构成 ΔΦ 序列`)
    process.exit(1)
  }
  log(`本将估值 ${limited.length} 个点（stride=${cli.stride}，rollouts=${cli.rollouts}）`)

  const warnings: string[] = []
  if (cli.stride > 1 || cli.maxPoints > 0) {
    warnings.push(
      `子采样模式（stride=${cli.stride}, maxPoints=${cli.maxPoints}）：telescoping 只跨被估点闭合，gap 含未估区间的势差折叠`,
    )
  }
  if (cli.includeOpening) {
    warnings.push(
      openingPoints.length > 0
        ? `开局段测量开启（W2.2）：Φ(s₀) = 开局前状态 entry#${openingPoints[0]!.index}（phase=${openingPoints[0]!.entry.state.phase}），` +
          `开局 ${openingPoints.length} 个断点区间归 environment 桶（换牌/出战选择/掷骰不再折进首个行动步）`
        : `开局段测量开启（W2.2）但未找到首个 action 之前的 canResume 开局断点，序列与缺省口径一致`,
    )
  }

  // 逐点 Φ 估计（同一 paired seed set：配对是 ΔΦ 差分的方差控制核心）
  const points: TrajectoryPhiPoint[] = []
  for (let i = 0; i < limited.length; i++) {
    const { entry, index } = limited[i]!
    const t0 = Date.now()
    const phi = await estimatePotential(entry.state, {
      perspective: cli.perspective,
      rollouts: cli.rollouts,
      pairedSeedSet: cli.seedSet,
      batchSize: cli.batchSize,
      stateRef: `${gameId}#${index}`,
      data,
    })
    points.push({
      entryIndex: index,
      round: entry.state.roundNumber,
      currentTurn: entry.state.currentTurn as 0 | 1,
      phase: entry.state.phase,
      actionType: null,
      actionDefinitionId: null,
      phi,
    })
    log(
      `点 ${i + 1}/${limited.length} entry#${index} phase=${entry.state.phase} round=${entry.state.roundNumber} ` +
        `turn=${entry.state.currentTurn} Φ=${phi.win_rate.toFixed(3)} CI=[${phi.ci95[0].toFixed(3)},${phi.ci95[1].toFixed(3)}] ` +
        `(${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    )
  }

  // 终局结果：meta.winner 优先，否则从末条 entry 的 state.winner 读
  const winner = meta.winner ?? entries[entries.length - 1]?.state.winner ?? null
  const finalOutcome = (winner === null ? 0.5 : winner === cli.perspective ? 1 : 0) as 1 | 0 | 0.5

  const eventAttribution = computeEventAttribution(entries, cli.perspective, gameId)

  const report: GameAttributionReportV1 = buildGameReport({
    gameId,
    perspective: cli.perspective,
    refPolicy: "baseline-policy",
    pairedSeedSet: cli.seedSet,
    rolloutsPerState: cli.rollouts,
    phiInitial: points[0]!.phi,
    finalOutcome,
    points,
    eventAttribution,
    warnings: [...warnings, ...eventAttribution.warnings],
  })

  const outDir = cli.out ? resolve(cli.out) : join(cli.runDir, "attribution")
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  await writeFile(join(outDir, "report.md"), `${formatGameReport(report)}\n`, "utf-8")

  console.log(JSON.stringify({
    game_id: report.game_id,
    perspective: report.perspective,
    points: points.length,
    opening_points: openingPoints.length,
    phi_initial: report.phi_initial.win_rate,
    final_outcome: report.final_outcome,
    delta_phi_sum: report.delta_phi_sum,
    telescoping_target: report.telescoping_target,
    telescoping_gap: report.telescoping_gap,
    na_count: report.records.filter((r) => r.is_na).length,
    subject_counts: report.records.reduce<Record<string, number>>((acc, r) => {
      acc[r.subject] = (acc[r.subject] ?? 0) + 1
      return acc
    }, {}),
    out: outDir,
  }, null, 2))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
