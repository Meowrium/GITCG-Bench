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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `run-v3-strategy-ablation` — V3 策略改进消融的 24 组清单（2 牌组 × 3 复本 × 4 臂）
 * 统一预检（`--dry-run`，默认）与顺序执行入口（`--execute`）。
 * `--execute` 时，若 `OPENAI_BASE_URL` / `OPENAI_API_KEY` 未设定，会自动通过
 * `loadDotEnvFallback()` 读取 `packages/gi-agent/.env` 中的 `DEEPSEEK_URL` /
 * `DEEPSEEK_API_KEY` 并仅在当前进程内桥接到 `OPENAI_BASE_URL` / `OPENAI_API_KEY`。
 *
 * 用法：
 *   pnpm exec gnx scripts/ops/run-v3-strategy-ablation.ts --bundle output/v3-strategy-ablation-20261214 --dry-run [--deck leihe] [--rep rep1] [--arm A]
 */

import { readFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { loadDotEnvFallback } from "../../src/runtime/plan-oneshot/cli/llm.js"
import { evolveV3 } from "../../src/runtime/plan-oneshot/cli/run-plan-evolve-v3.js"
import type { V3StrategyProfile } from "../../src/runtime/plan-oneshot/evolution/v3-config.js"

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

interface ReceiptManifestEntry {
  deck: string
  rep: string
  arm: string
  profile: V3StrategyProfile
  manifestPath: string
  comparisonPath?: string
  configId: string
  totalGames: number
  generalControlGames: number
}

interface AblationReceipt {
  schema: "v3-strategy-ablation-inputs/1"
  runId: string
  manifests: ReceiptManifestEntry[]
}

export interface RunAblationCliOptions {
  bundleDir: string
  execute: boolean
  resume?: boolean
  deck?: string
  rep?: string
  arm?: string
  traceSignatures?: "full" | "lean"
}

export function parseRunAblationArgs(argv: readonly string[]): RunAblationCliOptions {
  const args = argv.filter((a) => a !== "--")
  const usage = "usage: run-v3-strategy-ablation -- --bundle <dir> [--dry-run | --execute [--resume]] [--deck leihe|leilang] [--rep rep1|rep2|rep3] [--arm A|B|C|D] [--trace-signatures full|lean]"
  let bundleDir: string | undefined
  let dryRun = false
  let execute = false
  let resume = false
  let deck: string | undefined
  let rep: string | undefined
  let arm: string | undefined
  let traceSignatures: "full" | "lean" | undefined
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!
    if (flag === "--dry-run") {
      dryRun = true
      continue
    }
    if (flag === "--execute") {
      execute = true
      continue
    }
    if (flag === "--resume") {
      resume = true
      continue
    }
    const val = args[++i]
    if (val === undefined || val.startsWith("--")) throw new Error(usage)
    if (flag === "--bundle") bundleDir = val
    else if (flag === "--deck") deck = val
    else if (flag === "--rep") rep = val
    else if (flag === "--arm") arm = val
    else if (flag === "--trace-signatures") {
      if (traceSignatures !== undefined || (val !== "full" && val !== "lean")) throw new Error(usage)
      traceSignatures = val
    }
    else throw new Error(usage)
  }
  if (!bundleDir || (dryRun && execute) || (resume && !execute)) throw new Error(usage)
  return {
    bundleDir: resolve(PACKAGE_ROOT, bundleDir),
    execute,
    ...(resume ? { resume: true } : {}),
    ...(deck !== undefined ? { deck } : {}),
    ...(rep !== undefined ? { rep } : {}),
    ...(arm !== undefined ? { arm } : {}),
    ...(traceSignatures !== undefined ? { traceSignatures } : {}),
  }
}

export function bindDeepSeekCredentialsFromDotEnv(
  env: NodeJS.ProcessEnv = process.env,
  loadDotEnv: () => void = loadDotEnvFallback,
): void {
  if (env.OPENAI_BASE_URL?.trim() && env.OPENAI_API_KEY?.trim()) return
  loadDotEnv()
  const deepseekUrl = env.DEEPSEEK_URL?.trim()
  const deepseekKey = env.DEEPSEEK_API_KEY?.trim()
  if (!env.OPENAI_BASE_URL?.trim() && deepseekUrl) {
    env.OPENAI_BASE_URL = deepseekUrl
  }
  if (!env.OPENAI_API_KEY?.trim() && deepseekKey) {
    env.OPENAI_API_KEY = deepseekKey
  }
}

export async function runV3StrategyAblation(opts: RunAblationCliOptions) {
  const receiptPath = join(opts.bundleDir, "receipt.json")
  const receipt = JSON.parse(await readFile(receiptPath, "utf-8")) as AblationReceipt
  if (receipt.schema !== "v3-strategy-ablation-inputs/1" || !Array.isArray(receipt.manifests)) {
    throw new Error(`invalid receipt in ${opts.bundleDir}`)
  }

  const selected = receipt.manifests.filter((entry) => {
    if (opts.deck !== undefined && entry.deck !== opts.deck) return false
    if (opts.rep !== undefined && entry.rep !== opts.rep) return false
    if (opts.arm !== undefined && entry.arm !== opts.arm) return false
    return true
  })
  if (selected.length === 0) {
    throw new Error("no manifests matched the provided filters")
  }

  const costPolicy = join(opts.bundleDir, "cost-policy.deepseek-flash.json")
  const results: Array<{
    deck: string
    rep: string
    arm: string
    profile: V3StrategyProfile
    executed: boolean
    configId?: string
    comparisonSha256?: string
    totalGames: number
    generalControlGames: number
  }> = []

  if (opts.execute) {
    bindDeepSeekCredentialsFromDotEnv()
    if (!process.env.GI_TCG_AUTHOR_ASSETS?.trim()) {
      process.env.GI_TCG_AUTHOR_ASSETS = "repository"
    }
  }

  for (const entry of selected) {
    const res = await evolveV3({
      configPath: join(opts.bundleDir, entry.manifestPath),
      workspaceRoot: opts.bundleDir,
      execute: opts.execute,
      ...(opts.resume ? { resume: true } : {}),
      costPolicy,
      ...(entry.comparisonPath !== undefined ? { comparisonManifest: join(opts.bundleDir, entry.comparisonPath) } : {}),
      ...(opts.traceSignatures !== undefined ? { traceSignatures: opts.traceSignatures } : {}),
    })
    const summaryRow = {
      deck: entry.deck,
      rep: entry.rep,
      arm: entry.arm,
      profile: entry.profile,
      executed: res.executed,
      configId: res.preflight?.configId ?? entry.configId,
      ...(res.preflight?.comparisonSha256 !== undefined ? { comparisonSha256: res.preflight.comparisonSha256 } : {}),
      totalGames: res.preflight?.gameCostUpperBound?.total ?? entry.totalGames,
      generalControlGames: res.preflight?.gameCostUpperBound?.generalControlGames ?? entry.generalControlGames,
    }
    results.push(summaryRow)
    console.log(
      `[${res.executed ? "EXECUTED" : "DRY-RUN"}] ${entry.deck}/${entry.rep}/arm-${entry.arm} `
        + `profile=${entry.profile} configId=${summaryRow.configId} `
        + `totalGames=${summaryRow.totalGames} (gc=${summaryRow.generalControlGames})`,
    )
  }

  const totalPlannedGames = results.reduce((sum, r) => sum + r.totalGames, 0)
  console.log(
    `Summary: ${results.length} manifests ${opts.execute ? "executed" : "preflighted"} `
      + `with 0 errors (aggregate upper-bound games=${totalPlannedGames})`,
  )
  return { count: results.length, execute: opts.execute, totalPlannedGames, results }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const opts = parseRunAblationArgs(process.argv.slice(2))
    await runV3StrategyAblation(opts)
  } catch (error) {
    console.error(`run-v3-strategy-ablation failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
