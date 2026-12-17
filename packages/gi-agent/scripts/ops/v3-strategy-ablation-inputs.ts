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
 * `v3-strategy-ablation-inputs` — 生成 V3 策略改进四臂消融（A/B/C/D × 雷鹤/雷狼 × 3 复本）的
 * 完整冻结实验输入包（零 LLM 调用）。
 *
 * 用法：
 *   pnpm exec gnx scripts/ops/v3-strategy-ablation-inputs.ts --run-id v3-strategy-ablation-20261214 [--out-root output]
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { loadPlanWithValidation } from "../../src/runtime/plan-oneshot/batch-runner.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import { createFixedR1MechanicMetricSet } from "../../src/runtime/plan-oneshot/metric-presets.js"
import { validateSeedPoolsV1, type SeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { parseCostAuthorization } from "../../src/runtime/plan-oneshot/cli/run-plan-evolve-v3.js"
import {
  validateV3Config,
  v3ComparisonErrors,
  v3ConfigIdOf,
  v3GameCostBreakdownOf,
  type V3ConfigV1,
  type V3OpponentV1,
  type V3StrategyProfile,
} from "../../src/runtime/plan-oneshot/evolution/v3-config.js"
import {
  freshSeedPoolsOf,
  V3_SMOKE_METRIC_IDS,
} from "./v3-smoke-inputs.js"

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const REFS_SOURCE_BASE = join(
  PACKAGE_ROOT,
  "output",
  "tournament-v40-flash-r4-20261105",
  "portfolios",
  "deepseek-flash",
  "v4.0",
)

export const ABLATION_GAME_VERSION = "v4.0.0" as const
export const ABLATION_ROUNDS = 5
export const ABLATION_GAMES_PER_OPPONENT = 64
export const ABLATION_QUICK_GAMES_PER_OPPONENT = 32
export const ABLATION_CAPS = { games: 4608, calls: 256, tokens: 32_000_000 } as const

export const ABLATION_DECKS = [
  {
    key: "leihe",
    label: "雷鹤（重云 / 申鹤 / 雷电将军）",
    deckCode: "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA",
  },
  {
    key: "leilang",
    label: "雷狼（雷泽体系）",
    deckCode: "AbDg5QQOAVCw5pcPCUBw9MIPDFAg9sYQDCFgA8kQDDGQDMoQDMGgDdEQDdEQENYRDQAA",
  },
] as const

export const ABLATION_OPPONENTS = [
  {
    id: "train-water",
    role: "evolution" as const,
    deckIdx: 0,
    expectedPlanId: "d2ab02ed1480",
    deckCode: "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB",
  },
  {
    id: "train-geo",
    role: "evolution" as const,
    deckIdx: 1,
    expectedPlanId: "fc0489cd0372",
    deckCode: "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA",
  },
  {
    id: "pub-a",
    role: "public" as const,
    deckIdx: 3,
    expectedPlanId: "7092429d5b35",
    deckCode: "ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA",
  },
  {
    id: "pub-b",
    role: "public" as const,
    deckIdx: 6,
    expectedPlanId: "2fa71fbc5ee0",
    deckCode: "AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB",
  },
] as const

export const ABLATION_REPS = ["rep1", "rep2", "rep3"] as const

export const ABLATION_ARM_PROFILES = {
  A: "v3_baseline",
  B: "v3_prompt_fix",
  C: "v3_default_opener",
  D: "v3_independent_single",
  D2: "v3_independent_single_fallback",
  D3: "v3_independent_single_per_opponent_gate",
  D4: "v3_staged_independent_single",
} as const satisfies Readonly<Record<string, V3StrategyProfile>>

export type AblationArmKey = keyof typeof ABLATION_ARM_PROFILES

export const ABLATION_ARMS: ReadonlyArray<{ key: AblationArmKey; profile: V3StrategyProfile }> = [
  { key: "A", profile: "v3_baseline" },
  { key: "B", profile: "v3_prompt_fix" },
  { key: "C", profile: "v3_default_opener" },
  { key: "D", profile: "v3_independent_single" },
]

export const ABLATION_COST_POLICY = {
  allowedModels: ["deepseek-flash"],
  allowedEndpointHosts: ["api.deepseek.com"],
  maxCny: null,
  allowNoCnyCap: true,
  pricing: {
    "deepseek-flash": {
      inputCnyPerMillionTokens: 2,
      cachedInputCnyPerMillionTokens: 0.04,
      outputCnyPerMillionTokens: 8,
    },
  },
} as const

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

export function parseAblationInputsArgs(argv: readonly string[]): {
  runId: string
  outRoot: string
  arms?: readonly AblationArmKey[]
  reps?: readonly string[]
} {
  const args = argv.filter((a) => a !== "--")
  let runId: string | undefined
  let outRoot = "output"
  let arms: AblationArmKey[] | undefined
  let reps: string[] | undefined
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!
    const val = args[++i]
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`flag ${flag} requires a value`)
    }
    if (flag === "--run-id") runId = val
    else if (flag === "--out-root") outRoot = val
    else if (flag === "--arms") {
      const items = val.split(",").map((s) => s.trim()).filter(Boolean)
      if (items.length < 2 || items.length > 4) {
        throw new Error(`--arms must list 2 to 4 unique arm keys (got ${val})`)
      }
      for (const k of items) {
        if (!(k in ABLATION_ARM_PROFILES)) {
          throw new Error(`unknown arm key ${k}; allowed: ${Object.keys(ABLATION_ARM_PROFILES).join(", ")}`)
        }
      }
      if (new Set(items).size !== items.length) {
        throw new Error(`--arms contains duplicates: ${val}`)
      }
      arms = items as AblationArmKey[]
    } else if (flag === "--reps") {
      const items = val.split(",").map((s) => s.trim()).filter(Boolean)
      if (items.length === 0 || new Set(items).size !== items.length) {
        throw new Error(`--reps must be a non-empty unique list (got ${val})`)
      }
      reps = items
    } else throw new Error(`unknown flag: ${flag}`)
  }
  if (!runId) {
    throw new Error("usage: v3-strategy-ablation-inputs -- --run-id <id> [--out-root <dir>] [--arms A,C,D4] [--reps rep4,rep5,rep6]")
  }
  return {
    runId,
    outRoot,
    ...(arms !== undefined ? { arms } : {}),
    ...(reps !== undefined ? { reps } : {}),
  }
}

export async function buildV3StrategyAblationInputs(opts: {
  runId: string
  outRoot?: string
  arms?: readonly AblationArmKey[]
  reps?: readonly string[]
}) {
  const selectedArmKeys = opts.arms ?? (["A", "B", "C", "D"] as const)
  const selectedArms = selectedArmKeys.map((key) => ({ key, profile: ABLATION_ARM_PROFILES[key] }))
  const selectedReps = opts.reps ?? [...ABLATION_REPS]
  const outRootAbs = resolve(PACKAGE_ROOT, opts.outRoot ?? "output")
  await mkdir(outRootAbs, { recursive: true })
  const dir = join(outRootAbs, opts.runId)
  // 叶子目录必须不存在，绝不静默覆盖旧冻结包
  await mkdir(dir)

  // 1. 校验己方两副牌表均可离线解码为 3 名角色
  for (const deckSpec of ABLATION_DECKS) {
    const decoded = DEFAULT_ASSETS_MANAGER.decode(deckSpec.deckCode)
    if (decoded.characters.length !== 3) {
      throw new Error(`${deckSpec.key} 分享码未解出 3 名角色`)
    }
  }

  // 2. 复制并逐一校验 4 棵冻结对手树
  await mkdir(join(dir, "refs"))
  const files: Record<string, string> = {}
  const writeTracked = async (relPath: string, body: Buffer | string): Promise<string> => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf-8")
    await writeFile(join(dir, relPath), buf, { flag: "wx" })
    const digest = sha256(buf)
    files[relPath] = digest
    return digest
  }

  const frozenOpponents: Array<V3OpponentV1 & { role: "evolution" | "public" }> = []
  for (const spec of ABLATION_OPPONENTS) {
    const srcPath = join(REFS_SOURCE_BASE, String(spec.deckIdx), "plans", "general.r0.json")
    const bytes = await readFile(srcPath)
    const loadedPlan = await loadPlanWithValidation(srcPath)
    if (loadedPlan.planId !== spec.expectedPlanId || computePlanId(loadedPlan) !== spec.expectedPlanId) {
      throw new Error(`对手 ${spec.id} (deck ${spec.deckIdx}) planId 校验失败：期望 ${spec.expectedPlanId}，实为 ${loadedPlan.planId}`)
    }
    if (loadedPlan.context?.deckCode !== spec.deckCode) {
      throw new Error(`对手 ${spec.id} (deck ${spec.deckIdx}) deckCode 不一致`)
    }
    if (loadedPlan.context?.gameVersion !== ABLATION_GAME_VERSION) {
      throw new Error(`对手 ${spec.id} (deck ${spec.deckIdx}) gameVersion 期望 ${ABLATION_GAME_VERSION}，实为 ${String(loadedPlan.context?.gameVersion)}`)
    }
    const relPath = `refs/${spec.id}.r0.json`
    const planSha256 = await writeTracked(relPath, bytes)
    frozenOpponents.push({
      id: spec.id,
      role: spec.role,
      deckCode: spec.deckCode,
      planPath: relPath,
      planId: spec.expectedPlanId,
      planSha256,
    })
  }
  const evolutionRefs = frozenOpponents.filter((o) => o.role === "evolution").map(({ role: _r, ...rest }) => rest)
  const publicRefs = frozenOpponents.filter((o) => o.role === "public").map(({ role: _r, ...rest }) => rest)

  // 3. 构造 3 份独立确定性种子池（各自覆盖 rounds=5、64 局/对手/轮 = 32 raw seeds）
  await mkdir(join(dir, "seed-pools"))
  const poolsByRep = new Map<string, SeedPoolsV1>()
  const usedAcrossReps = new Set<number>()
  for (const rep of selectedReps) {
    const entropyHex = sha256(`v3-strategy-ablation:${opts.runId}:${rep}`)
    const generated = freshSeedPoolsOf({
      entropyHex,
      gamesPerOpponentPerRound: ABLATION_GAMES_PER_OPPONENT,
      rounds: ABLATION_ROUNDS,
    })
    const poolCheck = validateSeedPoolsV1(generated.pools)
    if (!poolCheck.ok) {
      throw new Error(`seed-pools/${rep}.json 校验失败：${poolCheck.errors.join("; ")}`)
    }
    for (const p of generated.pools.pools) {
      for (const s of p.rawSeeds) {
        if (usedAcrossReps.has(s) && p.role !== "evidence") {
          // V 与 E_r 组内共享；跨 rep 不得复用同种子
        }
      }
    }
    for (const p of generated.pools.pools.filter((pool) => pool.role === "rating" || pool.id === "E0" || pool.role === "heldout")) {
      for (const s of p.rawSeeds) {
        if (usedAcrossReps.has(s)) {
          throw new Error(`跨 rep 检测到重复种子 ${s} (${rep})`)
        }
        usedAcrossReps.add(s)
      }
    }
    await writeTracked(`seed-pools/${rep}.json`, json(generated.pools))
    poolsByRep.set(rep, generated.pools)
  }

  // 4. 冻结指标集 + 无人民币上限授权策略
  const metricSet = createFixedR1MechanicMetricSet()
  const metricSetSha = await writeTracked("metric-set.json", json(metricSet))
  parseCostAuthorization(ABLATION_COST_POLICY, ["deepseek-flash"])
  await writeTracked("cost-policy.deepseek-flash.json", json(ABLATION_COST_POLICY))

  // 5. 生成并校验全部 24 份运行清单 + 6 份组内四臂注册单
  await mkdir(join(dir, "manifests"))
  await mkdir(join(dir, "comparisons"))
  const manifestSummary: Array<{
    deck: string
    rep: string
    arm: string
    profile: V3StrategyProfile
    manifestPath: string
    comparisonPath: string
    configId: string
    totalGames: number
    generalControlGames: number
  }> = []

  for (const deck of ABLATION_DECKS) {
    for (const rep of selectedReps) {
      const seedPools = poolsByRep.get(rep)!
      const groupConfigs: V3ConfigV1[] = []
      const groupManifestPaths: string[] = []
      const comparisonGroup = `${opts.runId}-${deck.key}-${rep}`
      const comparisonRel = `comparisons/${deck.key}-${rep}.json`

      for (const armSpec of selectedArms) {
        const config: V3ConfigV1 = {
          schema: "plan-evolution-v3/1",
          runId: `${comparisonGroup}-${armSpec.key}`,
          arm: "v3-mental",
          gameVersion: ABLATION_GAME_VERSION,
          rounds: ABLATION_ROUNDS,
          deckCode: deck.deckCode,
          outDir: `out/${deck.key}/${rep}/${armSpec.key}`,
          seedPoolsPath: `seed-pools/${rep}.json`,
          publicOpponents: publicRefs,
          evolutionOpponents: [{ id: "train-group", opponents: evolutionRefs }],
          crn: { gamesPerOpponentPerRound: ABLATION_GAMES_PER_OPPONENT, seedsFromEvidencePool: true },
          caps: { ...ABLATION_CAPS },
          models: { author: { model: "deepseek-flash" } },
          metrics: {
            setPath: "metric-set.json",
            setSha256: metricSetSha,
            metricIds: [...V3_SMOKE_METRIC_IDS],
          },
          comparisonGroup,
          strategyConfig: {
            profile: armSpec.profile,
            quickGamesPerOpponent: ABLATION_QUICK_GAMES_PER_OPPONENT,
            clusterBySeed: true,
            recordGeneralControl: true,
          },
          notes: `V3 strategy ablation ${deck.key} ${rep} arm ${armSpec.key} (${armSpec.profile})`,
        }
        const checked = validateV3Config(config, { workspaceRoot: dir, seedPools })
        if (!checked.ok) {
          throw new Error(`manifest ${deck.key}-${rep}-${armSpec.key} 校验失败：\n${checked.errors.join("\n")}`)
        }
        const relManifest = `manifests/${deck.key}-${rep}-${armSpec.key}.json`
        await writeTracked(relManifest, json(config))
        const cost = v3GameCostBreakdownOf(config)
        groupConfigs.push(config)
        groupManifestPaths.push(relManifest)
        manifestSummary.push({
          deck: deck.key,
          rep,
          arm: armSpec.key,
          profile: armSpec.profile,
          manifestPath: relManifest,
          comparisonPath: comparisonRel,
          configId: v3ConfigIdOf(config),
          totalGames: cost.total,
          generalControlGames: cost.generalControlGames ?? 0,
        })
      }

      const cmpErrors = v3ComparisonErrors(groupConfigs)
      if (cmpErrors.length > 0) {
        throw new Error(`${comparisonGroup} 对照校验失败：\n${cmpErrors.join("\n")}`)
      }
      await writeTracked(
        comparisonRel,
        json({ schema: "v3-strategy-ablation/1", manifests: groupManifestPaths }),
      )
    }
  }

  await writeTracked(
    "receipt.json",
    json({
      schema: "v3-strategy-ablation-inputs/1",
      runId: opts.runId,
      gameVersion: ABLATION_GAME_VERSION,
      rounds: ABLATION_ROUNDS,
      gamesPerOpponentPerRound: ABLATION_GAMES_PER_OPPONENT,
      quickGamesPerOpponent: ABLATION_QUICK_GAMES_PER_OPPONENT,
      clusterBySeed: true,
      recordGeneralControl: true,
      model: "deepseek-flash",
      decks: ABLATION_DECKS,
      opponents: frozenOpponents,
      manifests: manifestSummary,
      files,
    }),
  )

  return { dir, manifests: manifestSummary, count: manifestSummary.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = parseAblationInputsArgs(process.argv.slice(2))
    const result = await buildV3StrategyAblationInputs(args)
    console.log(json(result))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
