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
 * frozen-rerun-rows —— **上游生产者 CLI**：把 plan:batch 的批次产物转成
 * `frozen-plan-rerun/1` 输入 JSON（纯逻辑在 `src/runtime/plan-oneshot/frozen-rerun-rows.ts`）。
 *
 * 补的是 backlog A4 的缺口：`seed-pools rerun --input` 之前只能手写输入 JSON。
 *
 * 用法（cwd = packages/gi-agent）：
 *
 *   pnpm exec gnx scripts/ops/frozen-rerun-rows.ts \
 *     --evidence-run=<plan:batch runDir> --rating-run=<plan:batch runDir> \
 *     --plan=<frozen plan.json> --model=<name> --round=<n> \
 *     --opponent-model=<name> --opponent-round=<n> --matchup=<label> \
 *     --seed-pools=<seed-pools.json> --evidence-pool=<id> --rating-pool=<id> \
 *     --out=<frozen-plan-rerun.input.json> [--write] [--dry-run]
 *
 * 只读 runDir（summary.json / plan.side0.json / summary.side1.json）与 --plan / --seed-pools；
 * 只写 `--out`。缺省 dry-run 只打印摘要，加 `--write` 才落盘。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  buildFrozenRerunRows,
  frozenRerunInputOf,
  type FrozenRerunBatchSource,
} from "../../src/runtime/plan-oneshot/frozen-rerun-rows.js"
import {
  validateFrozenPlanRerun,
  validateFrozenRerunAgainstSeedPools,
} from "../../src/runtime/plan-oneshot/frozen-plan-rerun.js"
import { parseSeedPoolsV1, validateSeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"

const USAGE = [
  "用法：pnpm exec gnx scripts/ops/frozen-rerun-rows.ts",
  "  --evidence-run=<dir> --rating-run=<dir>   plan:batch 的两池 runDir（各含 summary.json）",
  "  --plan=<frozen plan.json> --model=<name> --round=<n>   冻结计划身份（sha256 取该文件字节）",
  "  --opponent-model=<name> --opponent-round=<n>           对手身份（planId 取 runDir 的 summary.side1.json）",
  "  --matchup=<label>                                      矩阵 matchup 标签（两池一致）",
  "  --seed-pools=<config.json> --evidence-pool=<id> --rating-pool=<id>",
  "  --out=<path> [--write] [--dry-run] [--bootstrap-replicates=<n>] [--bootstrap-seed=<n>] [--bootstrap-confidence=<x>]",
].join("\n")

function flagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`
  const inline = argv.find((arg) => arg.startsWith(prefix))
  if (inline !== undefined) return inline.slice(prefix.length)
  const index = argv.indexOf(`--${name}`)
  if (index >= 0) {
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith("--")) return next
  }
  return undefined
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf-8")) as unknown
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

interface RunDirInfo {
  summary: unknown
  planId: string | null
  opponentPlanId: string | null
}

function readRunDir(runDir: string, errors: string[]): RunDirInfo {
  const summaryPath = join(runDir, "summary.json")
  if (!existsSync(summaryPath)) {
    errors.push(`${runDir}: 缺 summary.json（不是 plan:batch 产物目录？）`)
    return { summary: null, planId: null, opponentPlanId: null }
  }
  const summary = readJson(summaryPath)
  const archivedPlanPath = join(runDir, "plan.side0.json")
  const archivedPlan = existsSync(archivedPlanPath) ? (readJson(archivedPlanPath) as { planId?: unknown }) : null
  const side1Path = join(runDir, "summary.side1.json")
  const side1 = existsSync(side1Path) ? (readJson(side1Path) as { planId?: unknown }) : null
  return {
    summary,
    planId: archivedPlan !== null && typeof archivedPlan.planId === "string" ? archivedPlan.planId : null,
    opponentPlanId: side1 !== null && typeof side1.planId === "string" ? side1.planId : null,
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const errors: string[] = []
  const evidenceRun = flagValue(argv, "evidence-run")
  const ratingRun = flagValue(argv, "rating-run")
  const planPath = flagValue(argv, "plan")
  const model = flagValue(argv, "model")
  const roundArg = flagValue(argv, "round")
  const opponentModel = flagValue(argv, "opponent-model")
  const opponentRoundArg = flagValue(argv, "opponent-round")
  const matchup = flagValue(argv, "matchup")
  const seedPoolsPath = flagValue(argv, "seed-pools")
  const evidencePoolId = flagValue(argv, "evidence-pool")
  const ratingPoolId = flagValue(argv, "rating-pool")
  const outPath = flagValue(argv, "out")
  const write = argv.includes("--write")
  const dryRun = argv.includes("--dry-run") || !write

  for (const [name, value] of [
    ["--evidence-run", evidenceRun], ["--rating-run", ratingRun], ["--plan", planPath],
    ["--model", model], ["--round", roundArg], ["--opponent-model", opponentModel],
    ["--opponent-round", opponentRoundArg], ["--matchup", matchup],
    ["--seed-pools", seedPoolsPath], ["--evidence-pool", evidencePoolId],
    ["--rating-pool", ratingPoolId], ["--out", outPath],
  ] as const) {
    if (value === undefined || value.length === 0) errors.push(`缺少 ${name}`)
  }
  const round = Number(roundArg)
  const opponentRound = Number(opponentRoundArg)
  if (!Number.isInteger(round) || round < 0) errors.push(`--round 必须是 ≥0 的整数（实为 ${JSON.stringify(roundArg)}）`)
  if (!Number.isInteger(opponentRound) || opponentRound < 0) errors.push(`--opponent-round 必须是 ≥0 的整数（实为 ${JSON.stringify(opponentRoundArg)}）`)
  if (errors.length > 0) {
    console.error(`[frozen-rerun-rows] ${errors.join("；")}\n${USAGE}`)
    process.exitCode = 1
    return
  }

  // 1) seed-pools 配置：池 id → rawSeeds
  const parsedPools = parseSeedPoolsV1(readJson(resolve(seedPoolsPath!)))
  if (parsedPools.config === null) {
    console.error(`[frozen-rerun-rows] seed-pools 配置结构非法：\n- ${parsedPools.errors.join("\n- ")}`)
    process.exitCode = 1
    return
  }
  const poolsValidation = validateSeedPoolsV1(parsedPools.config)
  if (!poolsValidation.ok) {
    console.error(`[frozen-rerun-rows] seed-pools 配置校验失败：\n- ${poolsValidation.errors.join("\n- ")}`)
    process.exitCode = 1
    return
  }
  const poolOf = (id: string): readonly number[] => {
    const pool = parsedPools.config!.pools.find((entry) => entry.id === id)
    if (pool === undefined) throw new Error(`池 ${id} 不在 seed-pools 配置中`)
    return pool.rawSeeds
  }
  const evidenceSeeds = poolOf(evidencePoolId!)
  const ratingSeeds = poolOf(ratingPoolId!)

  // 2) 两个 runDir 的产物
  const evidenceInfo = readRunDir(resolve(evidenceRun!), errors)
  const ratingInfo = readRunDir(resolve(ratingRun!), errors)
  const planSha256 = sha256OfFile(resolve(planPath!))
  const planJson = readJson(resolve(planPath!)) as { planId?: unknown }
  const planId = typeof planJson.planId === "string" ? planJson.planId : ""
  if (planId.length === 0) errors.push(`${planPath}: 计划缺 planId`)
  for (const [label, info] of [["evidence", evidenceInfo], ["rating", ratingInfo]] as const) {
    if (info.planId !== null && info.planId !== planId) {
      errors.push(`${label} 批次的 plan.side0.json planId=${info.planId} 与 --plan ${planId} 不一致（跑的不是同一份冻结计划）`)
    }
    if (info.opponentPlanId === null) {
      errors.push(`${label} 批次缺 summary.side1.json 的 planId（对手必须是 plan 型）`)
    }
  }
  if (evidenceInfo.opponentPlanId !== null && ratingInfo.opponentPlanId !== null
    && evidenceInfo.opponentPlanId !== ratingInfo.opponentPlanId) {
    errors.push(`两池对手 planId 不一致（证据 ${evidenceInfo.opponentPlanId} / 评级 ${ratingInfo.opponentPlanId}）：矩阵不同源`)
  }
  if (errors.length > 0) {
    console.error(`[frozen-rerun-rows] ${errors.length} 项前置错误：\n- ${errors.join("\n- ")}`)
    process.exitCode = 1
    return
  }

  // 3) 行生成
  const opponentPlanId = evidenceInfo.opponentPlanId!
  const batchOf = (label: string, info: RunDirInfo): FrozenRerunBatchSource => ({
    label,
    summary: info.summary,
    plan: { planId, planSha256, model: model!, round },
    opponent: { model: opponentModel!, round: opponentRound, planId: opponentPlanId },
    matchup: matchup!,
  })
  const build = buildFrozenRerunRows(
    [batchOf("evidence", evidenceInfo), batchOf("rating", ratingInfo)],
    { evidencePoolId: evidencePoolId!, ratingPoolId: ratingPoolId!, evidenceSeeds, ratingSeeds },
  )
  if (build.errors.length > 0) {
    console.error(`[frozen-rerun-rows] 行生成失败：\n- ${build.errors.join("\n- ")}`)
    process.exitCode = 1
    return
  }

  // 4) 装输入并跑两层校验（frozen-plan-rerun + seed-pools 对账）
  const replicatesArg = flagValue(argv, "bootstrap-replicates")
  const seedArg = flagValue(argv, "bootstrap-seed")
  const confidenceArg = flagValue(argv, "bootstrap-confidence")
  const bootstrap = {
    ...(replicatesArg === undefined ? {} : { replicates: Number(replicatesArg) }),
    ...(seedArg === undefined ? {} : { seed: Number(seedArg) }),
    ...(confidenceArg === undefined ? {} : { confidence: Number(confidenceArg) }),
  }
  const input = frozenRerunInputOf(build, {
    frozenPlan: { planId, planSha256, model: model!, round },
    evidencePoolId: evidencePoolId!,
    ratingPoolId: ratingPoolId!,
    ...(Object.keys(bootstrap).length === 0 ? {} : { bootstrap }),
  })
  const validation = validateFrozenPlanRerun(input)
  const poolErrors = validateFrozenRerunAgainstSeedPools(input, parsedPools.config)
  const allErrors = [...validation.errors, ...poolErrors]
  if (allErrors.length > 0) {
    console.error(`[frozen-rerun-rows] 输入未通过校验（${allErrors.length} 项）：\n- ${allErrors.join("\n- ")}`)
    process.exitCode = 1
    return
  }

  console.log(`[frozen-rerun-rows] 行数 ${build.rows.length}（证据 ${build.stats.evidenceGames} / 评级 ${build.stats.ratingGames}）；`
    + `seed 簇 证据 ${build.stats.evidenceSeeds} / 评级 ${build.stats.ratingSeeds}；矩阵格 ${validation.matrix.cellCount}；总 ${validation.matrix.totalGames} 局`)
  console.log(`[frozen-rerun-rows] 每格局数 ${JSON.stringify(validation.matrix.gamesPerCell)}`)
  for (const warning of [...build.warnings, ...validation.warnings]) console.log(`[frozen-rerun-rows] 警告：${warning}`)
  const target = resolve(outPath!)
  if (dryRun) {
    console.log(`[frozen-rerun-rows] dry-run：未写盘（加 --write 写 ${target}）`)
    return
  }
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(input, null, 2)}\n`, "utf-8")
  console.log(`[frozen-rerun-rows] 已写 ${target}`)
}

await main()
