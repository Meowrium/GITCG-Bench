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
 * nn-baseline-probe — NN（闭源 clean checkpoint）vs BaselinePolicy 强度探针。
 *
 * 用法：pnpm exec gnx scripts/nn-baseline-probe.ts [games=10] [seedBase=310000]
 * 固定 v6.3.0 数据；双方用同一套 v6.3 合法牌表（示例牌表），交替执舵侧。
 * 输出：逐局结果 + 汇总（含 NN 侧模型作答率/错误数）。
 */

import { resolve } from "node:path"
import type { DeckConfig, PlayerIO } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { SandboxRunner } from "../src/sandbox/runner.js"
import { PolicyPlayerIO } from "../src/runtime/io/policy-player-io.js"
import { BaselinePolicy } from "../src/runtime/policy/baseline-policy.js"
import { NnServiceClient } from "../src/runtime/nn-bridge/nn-service-client.js"
import { NnPlayerIO } from "../src/runtime/nn-bridge/nn-player-io.js"

const DECK_CODE = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"

async function main(): Promise<void> {
  const games = Number(process.argv[2] ?? 10)
  const seedBase = Number(process.argv[3] ?? 310000)
  const repoRoot = resolve(import.meta.dirname, "..", "..", "..")
  const bridgeRoot = resolve(repoRoot, "aibridge - 副本", "aibridge - 副本")
  const client = await NnServiceClient.start({
    pythonPath: resolve(bridgeRoot, ".venv", "Scripts", "python.exe"),
    bridgeRoot,
  })
  console.log("[nn] service ready")

  const data = getData("v6.3.0")
  const deck = DEFAULT_ASSETS_MANAGER.decode(DECK_CODE) as DeckConfig
  const runner = new SandboxRunner()

  let nnWins = 0
  let baselineWins = 0
  let draws = 0
  let nnErrors = 0
  let nnModel = 0
  let nnActions = 0
  try {
    for (let i = 0; i < games; i++) {
      const seed = seedBase + i
      const nnSide: 0 | 1 = i % 2 === 1 ? 0 : 1 // 交替执舵侧
      const nnIo = new NnPlayerIO({
        side: nnSide,
        client,
        gameId: `probe:${i}:s${nnSide}`,
        decks: [deck.cards, deck.cards],
        policySeed: seed,
        onError: (msg) => console.warn(`  [nn warn] game${i}: ${msg}`),
      })
      const baselineIo = new PolicyPlayerIO({
        side: (1 - nnSide) as 0 | 1,
        policy: new BaselinePolicy(),
        searchOptions: { enabled: false },
      })
      const ios: [PlayerIO, PlayerIO] = nnSide === 0 ? [nnIo, baselineIo] : [baselineIo, nnIo]
      const result = await runner.runOne([deck, deck], data, ios, { seed })
      await nnIo.dispose()
      nnErrors += nnIo.errorCount
      nnModel += nnIo.modelDecisionCount
      nnActions += nnIo.actionDecisionCount
      const nnWon = result.winner === nnSide
      if (result.winner === null) draws++
      else if (nnWon) nnWins++
      else baselineWins++
      console.log(
        `[${i + 1}/${games}] seed=${seed} nnSide=${nnSide} winner=${result.winner ?? "draw"} ` +
        `rounds=${result.rounds} nn=${nnWon ? "W" : result.winner === null ? "D" : "L"} ` +
        `model=${nnIo.modelDecisionCount}/${nnIo.actionDecisionCount} err=${nnIo.errorCount} ${result.elapsedMs}ms`,
      )
    }
  } finally {
    await client.close()
  }
  console.log(
    `\ndone: NN ${nnWins}W / baseline ${baselineWins}W / ${draws}D ` +
    `nnWinRate=${((nnWins / games) * 100).toFixed(1)}% ` +
    `modelAnswered=${nnModel}/${nnActions} errors=${nnErrors}`,
  )
  process.exit(0)
}

await main()
