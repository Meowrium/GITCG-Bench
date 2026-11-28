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

import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { parseFiniteNumberFlag, parsePositiveIntFlag, resolveMaxTokensDetail } from "../llm.js"
import { runPortfolioCompose, type PortfolioComposeOptions } from "./compose.js"

/** 组合审查系统提示词（src/runtime/plan-oneshot/prompts/portfolio-compose/system.md；相对本文件的 cli/portfolio-compose/ 上两级） */
export const SYSTEM_PROMPT_URL = new URL("../../prompts/portfolio-compose/system.md", import.meta.url)

export function parsePortfolioComposeArgs(argv: readonly string[]): PortfolioComposeOptions {
  const args = argv.filter((arg) => arg !== "--")
  const get = (name: string): string | undefined => {
    const index = args.indexOf(`--${name}`)
    return index >= 0 ? args[index + 1] : undefined
  }
  const portfolioPath = get("portfolio")
  const outDir = get("out")
  if (!portfolioPath || !outDir) {
    throw new Error("usage: plan:compose -- --portfolio <draft.json> --out <dir> [--turns 4] [--seed N] [--model name] [--max-tokens N] [--thinking-effort level] [--stream]")
  }
  const model = get("model")
  const maxTokens = resolveMaxTokensDetail(get("max-tokens"), model, 65536)
  return {
    portfolioPath,
    outDir,
    turns: parsePositiveIntFlag("--turns", get("turns"), 4),
    moduleBudget: parsePositiveIntFlag("--module-budget", get("module-budget"), 12),
    perTurnModules: parsePositiveIntFlag("--per-turn-modules", get("per-turn-modules"), 3),
    maxPatchOps: parsePositiveIntFlag("--max-patch-ops", get("max-patch-ops"), 8),
    maxTokens: maxTokens.value,
    maxTokensSource: maxTokens.source,
    temperature: parseFiniteNumberFlag("--temperature", get("temperature"), 0.2),
    ...(get("seed") !== undefined ? { seed: parseFiniteNumberFlag("--seed", get("seed"), 0) } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(get("thinking-effort") !== undefined ? { thinkingEffort: get("thinking-effort") } : {}),
    thinking: !args.includes("--no-thinking"),
    stream: args.includes("--stream"),
  }
}

async function main(): Promise<void> {
  try {
    const args = parsePortfolioComposeArgs(process.argv.slice(2))
    if (args.turns < 2) throw new Error("组合审查要求 --turns ≥ 2")
    const systemPrompt = await readFile(SYSTEM_PROMPT_URL, "utf-8")
    const result = await runPortfolioCompose(args, systemPrompt)
    if (!result.landing.planWritten) {
      console.error(`组合审查未获正式产物：${result.outcome.stats.error ?? result.outcome.stats.terminatedBy}`)
      process.exitCode = 1
      return
    }
    console.log(`OK: portfolio.r0.json + portfolio.json（terminatedBy=${result.outcome.stats.terminatedBy}）`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) await main()
