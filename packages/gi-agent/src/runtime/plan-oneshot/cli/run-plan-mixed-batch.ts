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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * `plan:mixed-batch` —— 对手混合策略的批次入口（B7-b 收尾）。
 *
 * 与 `plan:batch` 的关系：**同一条引擎对局路径**（都走 `runPlanBatch`），差别只在对手怎么定：
 * `plan:batch` 整批一个对手，本命令按 `deriveMixedDraw` 逐局从混合策略里选一支臂。
 * 判定与拼装全部在 `mixed-strategy-batch.ts`（纯函数）；本文件只做三件事：读配置、读计划文件、
 * 按臂分组调用 `runPlanBatch`。
 *
 * 用法：
 *   pnpm exec gnx src/runtime/plan-oneshot/cli/run-plan-mixed-batch.ts <config.json> [--allow-opponent-mismatch]
 *
 * 配置（最小集）：planFile（我方计划）、opponentDeckCode、games、seedBase、outDir、
 * mixedStrategy{strategy, planFiles}；可选 alternateFirstPlayer / gameVersion / concurrency / traceSignatures。
 *
 * 产物：
 * - `<outDir>/mixed-strategy.json`：`mixed-strategy-batch/1` 汇总块（mixedStrategyId、策略版本、
 *   各臂 games 分桶、逐局 armPlanId/gameIndex/rawSeed/归因键），另附每臂的 summary 路径；
 * - `<outDir>/arm-<planId>/summary.json`：该臂的 `plan:batch` 产物（读数不跨臂合并）。
 *
 * 明确不做：不实现 PSRO 求解、不接 NN/ISMCTS、不把 exploitability 当绝对强度；
 * 静态 replay 不展开未观察臂；`seatPairs` 不支持（每臂只跑分到局的 seed，与「每 seed 两局」的
 * 展开式冲突，因而 fail-fast 而不是静默退化）。
 */

import { readFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { expandBatchGameSlots, loadPlanWithValidation, runPlanBatch } from "../batch-runner.js"
import { parseGameVersion } from "../version.js"
import {
  MIXED_BATCH_CONFIG_KEY,
  mixedBatchTraceBlockOfFields,
  runMixedBatchOrchestration,
  validateMixedBatchConfig,
  withMixedBatchTraceBlock,
} from "../mixed-strategy-batch.js"
import type { PlanTraceMixedAttribution } from "../trace.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { "allow-opponent-mismatch": { type: "boolean", default: false } },
    allowPositionals: true,
    strict: false,
  })
  const configPath = positionals[0]
  if (configPath === undefined) fail("usage: run-plan-mixed-batch <config.json> [--allow-opponent-mismatch]")
  const allowOpponentMismatch = values["allow-opponent-mismatch"] === true

  const raw = asRecord(JSON.parse(await readFile(configPath, "utf-8")))
  if (raw === null) fail("config 必须是 JSON 对象")

  const errors: string[] = []
  const planFile = raw.planFile
  if (typeof planFile !== "string" || planFile.length === 0) errors.push("config.planFile 必须是非空字符串")
  const opponentDeckCode = raw.opponentDeckCode
  if (typeof opponentDeckCode !== "string" || opponentDeckCode.length === 0) errors.push("config.opponentDeckCode 必须是非空字符串")
  const games = raw.games
  if (!Number.isInteger(games) || (games as number) < 1) errors.push("config.games 必须是正整数")
  const seedBase = raw.seedBase
  if (!Number.isInteger(seedBase)) errors.push("config.seedBase 必须是整数")
  const outDir = raw.outDir
  if (typeof outDir !== "string" || outDir.length === 0) errors.push("config.outDir 必须是非空字符串")
  if (raw.alternateFirstPlayer !== undefined && typeof raw.alternateFirstPlayer !== "boolean") {
    errors.push("config.alternateFirstPlayer 必须是布尔")
  }
  if (raw.seatPairs !== undefined) {
    errors.push("不支持 config.seatPairs：每臂只跑分到局的 seed，与「每 seed 两局」的展开式冲突；请用 games/seedBase 指定局数")
  }
  const mixedValidation = validateMixedBatchConfig(raw[MIXED_BATCH_CONFIG_KEY])
  errors.push(...mixedValidation.errors)
  if (errors.length > 0) {
    console.error("mixed-batch 配置校验失败：")
    for (const message of errors) console.error("  - " + message)
    process.exit(1)
  }

  const gameVersion = parseGameVersion(typeof raw.gameVersion === "string" ? raw.gameVersion : undefined)
  if (raw.gameVersion !== undefined && gameVersion === undefined) {
    fail("config.gameVersion 不是已知的数据版本：" + JSON.stringify(raw.gameVersion))
  }
  const concurrency = Number.isInteger(raw.concurrency) && (raw.concurrency as number) > 0
    ? raw.concurrency as number
    : undefined
  const traceSignatures = raw.traceSignatures === "lean" ? "lean" as const : undefined

  const plan = await loadPlanWithValidation(planFile as string) as AnyGamePlanV1V2
  const slots = expandBatchGameSlots({
    games: games as number,
    seedBase: seedBase as number,
    alternateFirstPlayer: raw.alternateFirstPlayer === true,
  })
  const armCount = (raw.mixedStrategy as { strategy?: { arms?: unknown[] } }).strategy?.arms?.length ?? 0
  console.log(
    "[mixed-batch] planFile=" + planFile + " games=" + String(games) + " seedBase=" + String(seedBase)
    + " arms=" + String(armCount),
  )

  const result = await runMixedBatchOrchestration({
    config: raw[MIXED_BATCH_CONFIG_KEY],
    slots,
    seedBase: seedBase as number,
    allowOpponentMismatch,
    loadPlan: (path) => {
      // 编排器的 loadPlan 是同步契约，故这里同步读原始 JSON 并取**文件内容里的** planId 作实际值；
      // 与声明臂一致才算没漂移。我方计划已由 loadPlanWithValidation 校验。
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as { planId?: unknown }
      const planId = typeof parsed.planId === "string" ? parsed.planId : ""
      return { plan: parsed, planId }
    },
    runBatch: async ({ planId, plan: armPlan, seeds }) => {
      const armOutDir = join(outDir as string, "arm-" + planId)
      await mkdir(armOutDir, { recursive: true })
      const summary = await runPlanBatch({
        plan,
        opponent: { type: "plan", plan: armPlan as AnyGamePlanV1V2 },
        opponentDeckCode: opponentDeckCode as string,
        games: seeds.length,
        seedBase: seedBase as number,
        seeds,
        alternateFirstPlayer: raw.alternateFirstPlayer === true,
        outDir: armOutDir,
        ...(gameVersion !== undefined ? { gameVersion } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(traceSignatures !== undefined ? { traceSignatures } : {}),
        onGameDone: (line) => console.log("[" + planId + "] " + line),
      })
      return summary
    },
  })

  for (const warning of result.warnings) console.log("[warn] " + warning)
  if (!result.ok) {
    console.error("mixed-batch 未开跑：")
    for (const message of result.errors) console.error("  - " + message)
    process.exit(1)
  }

  // 把 mixedStrategy 增量键写进**每臂的 summary.json**（就地补写；不改 batch-runner 的写入路径，
  // 旧读侧忽略未知键 ⇒ 向后兼容）。逐局归因取自 result.report（单一来源，不二次推导）。
  const report = result.report!
  for (const arm of result.armRuns) {
    const summaryPath = join(outDir as string, "arm-" + arm.planId, "summary.json")
    try {
      const onDisk = asRecord(JSON.parse(await readFile(summaryPath, "utf-8")))
      if (onDisk === null) continue
      onDisk.mixedStrategy = {
        mixedStrategyId: report.mixedStrategyId,
        strategyVersion: report.strategyVersion,
        strategyLabel: report.strategyLabel,
        armPlanId: arm.planId,
        armGames: arm.games,
        perGame: report.perGame.filter((game) => game.armPlanId === arm.planId),
      }
      await writeFile(summaryPath, JSON.stringify(onDisk, null, 2) + "\n", "utf-8")
      // 逐局 trace 归因（B7-b 收尾）：单看一局的 plan_trace.json 就能完成归因，
      // 不必回查批次 summary。**只写本局实际跑过的臂**：没有对局的局目录不存在，
      // 未运行的臂不产生任何逐局记录（静态 replay 也照旧不展开未观察臂）。
      const perGameRows = Array.isArray((onDisk as { perGame?: unknown }).perGame)
        ? (onDisk as { perGame: Array<{ seed?: number; planSide?: 0 | 1; gameDir?: string }> }).perGame
        : []
      let traced = 0
      for (const row of perGameRows) {
        if (typeof row.gameDir !== "string" || typeof row.seed !== "number") continue
        const fields = report.perGame.find(
          (game) => game.armPlanId === arm.planId && game.rawSeed === row.seed && game.planSide === row.planSide,
        )
        if (fields === undefined) continue
        const tracePath = join(outDir as string, "arm-" + arm.planId, row.gameDir, "plan_trace.json")
        try {
          const trace = asRecord(JSON.parse(await readFile(tracePath, "utf-8")))
          if (trace === null) continue
          const withBlock = withMixedBatchTraceBlock(
            trace as { planId: string; seed: number | null; mixedStrategy?: PlanTraceMixedAttribution },
            mixedBatchTraceBlockOfFields(fields),
          )
          await writeFile(tracePath, JSON.stringify(withBlock, null, 2) + "\n", "utf-8")
          traced += 1
        } catch (error) {
          console.warn("[warn] 未能把 mixedStrategy 写进 " + tracePath + "：" + (error as Error).message)
        }
      }
      if (traced > 0) console.log("[" + arm.planId + "] 逐局 trace 归因写入 " + String(traced) + " 局")
    } catch (error) {
      console.warn("[warn] 未能把 mixedStrategy 写进 " + summaryPath + "：" + (error as Error).message)
    }
  }

  await mkdir(outDir as string, { recursive: true })
  const reportPath = join(outDir as string, "mixed-strategy.json")
  await writeFile(
    reportPath,
    JSON.stringify({
      ...result.report,
      armRuns: result.armRuns.map((arm) => ({
        planId: arm.planId,
        games: arm.games,
        seeds: arm.seeds,
        summaryDir: join(outDir as string, "arm-" + arm.planId),
      })),
    }, null, 2) + "\n",
    "utf-8",
  )
  console.log("")
  for (const arm of result.armRuns) {
    const summary = arm.summary as { wins?: number; losses?: number; draws?: number; games?: number }
    console.log(
      "  arm " + arm.planId + " games=" + String(arm.games)
      + " " + String(summary.wins ?? 0) + "W/" + String(summary.losses ?? 0) + "L/" + String(summary.draws ?? 0) + "D",
    )
  }
  console.log("[out] " + reportPath)
}

await main()
