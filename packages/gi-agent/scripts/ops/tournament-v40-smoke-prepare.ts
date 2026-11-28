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

/** 冻结两模型、两卡组、r0/r1 真实冒烟的配置与 E/V/H 清单；不调用 LLM、不跑对局。 */

import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { deriveGameSeeds } from "@gi-tcg/core"
import { createFinalAnalysisRecord } from "../../src/runtime/plan-oneshot/final-analysis.js"
import { enumerateBalancedMeasureCells } from "./tournament-measure.js"

const GI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const OUT_REL = "output/tournament-v40-flash-smoke-20261104"
const OUT = resolve(GI_ROOT, OUT_REL)
const FROZEN_AT = "2026-11-04T12:55:00.000Z"
const PREREGISTERED_AT = "2026-11-04T12:56:00.000Z"

interface DeckSource {
  decks: Array<{ deckName?: string; deckCode: string; characters: string[] }>
}

function range(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => first + i)
}

function pool(id: string, role: "rating" | "evidence" | "heldout", round: number | null, rawSeeds: number[]) {
  return {
    id,
    role,
    round,
    rawSeeds,
    visibleArtifacts: [],
    derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)),
  }
}

async function writeFrozen(relativePath: string, value: unknown): Promise<void> {
  const path = join(OUT, relativePath)
  const text = `${JSON.stringify(value, null, 2)}\n`
  await mkdir(dirname(path), { recursive: true })
  if (existsSync(path)) {
    const previous = await readFile(path, "utf-8")
    if (previous !== text) throw new Error(`冻结文件已存在且内容不同：${path}`)
    return
  }
  await writeFile(path, text, { encoding: "utf-8", flag: "wx" })
}

async function main(): Promise<void> {
  const sourcePath = resolve(GI_ROOT, "../benchmark/tree-bench/summoners-decks/4.0.json")
  const source = JSON.parse(await readFile(sourcePath, "utf-8")) as DeckSource
  const decks = source.decks.filter((deck) => typeof deck.deckName === "string" && deck.deckName.length > 0).slice(0, 2)
  if (decks.length !== 2) throw new Error("4.0 中文名卡组不足两套")

  // r0 12 批、r1 20 批；model-tournament 每批需要 2×gamesPerCell=4 个 raw seed。
  const v0 = range(10_000_000, 48)
  const v1 = range(10_100_000, 80)
  const measureCells = enumerateBalancedMeasureCells(["deepseek-flash", "qwen3.8-flash"], 2, 1)
  const h = measureCells.flatMap((cell) => cell.seeds ?? [])
  if (measureCells.length !== 20 || h.length !== 140 || new Set(h).size !== h.length) {
    throw new Error("balanced-v1 冒烟测量种子清单不符合 20 格 / 140 seed 的预注册规模")
  }

  const config = {
    models: [
      {
        name: "deepseek-flash",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-flash",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        maxTokens: 65536,
        reflectMaxTokens: 65536,
        thinkingEffort: "max",
        concurrency: 2,
      },
      {
        name: "qwen3.8-flash",
        baseUrl: "https://llm-ybbsgxztsxp2pt8v.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
        model: "qwen3.8-flash",
        apiKeyEnv: "QWEN_API_KEY",
        maxTokens: 128000,
        reflectMaxTokens: 65536,
        thinkingEffort: "max",
        concurrency: 2,
      },
    ],
    environments: [{ label: "v4.0", gameVersion: "v4.0.0", decks: decks.map((deck) => deck.deckCode) }],
    gamesPerCell: 2,
    rounds: 1,
    evidenceScope: "own-generations",
    seedBase: 20261104,
    outRoot: OUT_REL,
    gameArchive: { stateLogSample: 1.0 },
    concurrency: 4,
    llmConcurrency: 2,
    traceSignatures: "lean",
    evidenceMaxGroups: 4,
    evidenceMaxGamesPerGroup: 18,
    schedule: { crossGeneration: "none", chainGap: 1, selfCross: true },
    seedPoolsFile: `${OUT_REL}/seed-pools.json`,
    seedClusterFile: `${OUT_REL}/seed-clusters.json`,
  }
  const seedPools = {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: FROZEN_AT,
    pools: [pool("V0", "rating", 0, v0), pool("E1", "evidence", 1, v0), pool("V1", "rating", 1, v1), pool("H1", "heldout", null, h)],
    rotation: [{ round: 1, evidencePoolId: "E1", ratingPoolId: "V0" }],
  }
  const seedClusters = {
    schema: "seed-clusters/1",
    clusters: [...v0, ...v1, ...h].map((seed) => ({ id: `seed:${seed}`, seeds: [seed] })),
  }
  const finalAnalysis = createFinalAnalysisRecord({
    analysisId: "tournament-v40-flash-smoke-20261104",
    heldoutPoolId: "H1",
    deriveVersion: 1,
    heldoutFrozenAt: FROZEN_AT,
    preregisteredAt: PREREGISTERED_AT,
    preregistered: {
      question: "两模型两卡组 r0/r1 冒烟是否完整跑通同代、跨代与同 seed 换侧测量，并给出真实存储和吞吐？",
      planIds: [],
      models: ["deepseek-flash", "qwen3.8-flash"],
      analysis: "balanced-v1；同 seed 两座位为同一 cluster；只检查链路、产物身份、覆盖和体积，不作模型强度结论",
      decisionRule: "全部预注册批完成且身份/座位/种子审计通过才判冒烟成功；缺失和失败保持 missing，不按零胜处理",
    },
    visibleArtifacts: [
      `${OUT_REL}/measure/measure.manifest.json`,
      `${OUT_REL}/measure/measure.json`,
      `${OUT_REL}/measure/results.symmetric.json`,
      `${OUT_REL}/measure/results.anchor.json`,
    ],
  })

  await writeFrozen("tournament.json", config)
  await writeFrozen("seed-pools.json", seedPools)
  await writeFrozen("seed-clusters.json", seedClusters)
  await writeFrozen("final-analysis.json", finalAnalysis)
  await writeFrozen("deck-labels.json", decks.map((deck, index) => ({ index, deckName: deck.deckName, characters: deck.characters })))
  await writeFrozen("smoke-plan.json", {
    schema: "tournament-smoke-plan/1",
    frozenAt: PREREGISTERED_AT,
    inLoop: { r0Batches: 12, r1Batches: 20, gamesPerBatch: 4, games: 128 },
    heldout: { design: "balanced-v1", cells: measureCells.length, gamesPerCell: 14, games: 280, seedPairsPerCell: 7 },
    llmUnits: { author: 12, reflect: 4 },
    formalMatrixAuthorized: false,
  })
  console.log(`[smoke-prepare] ${OUT}`)
  console.log("[smoke-prepare] 环内 32 批 / 128 局；H 20 批 / 280 局；author 12；reflect 4；正式矩阵未授权")
}

await main()
