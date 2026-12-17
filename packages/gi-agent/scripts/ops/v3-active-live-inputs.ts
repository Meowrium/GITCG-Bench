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

/** Build live V3 inputs from existing active DeepSeek plans; never call a model or play a game. */

import "@gi-tcg/core/builder"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { loadPlanWithValidation } from "../../src/runtime/plan-oneshot/batch-runner.js"
import { createFixedR1MechanicMetricSet } from "../../src/runtime/plan-oneshot/metric-presets.js"
import { validatePlanMetricSet } from "../../src/runtime/plan-oneshot/metric-plan.js"
import {
  validateV3Config,
  v3ComparisonErrors,
  v3GameCostBreakdownOf,
  type V3ConfigV1,
  type V3OpponentV1,
} from "../../src/runtime/plan-oneshot/evolution/v3-config.js"
import { assertSeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import {
  freshSeedPoolsOf,
  seedProvenanceOf,
  V3_SMOKE_METRIC_IDS,
  V3_SMOKE_OUR_DECK,
} from "./v3-smoke-inputs.js"

const PACKAGE_ROOT = resolve(import.meta.dirname, "..", "..")
const REF_ROOT = "output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0"
const REFS = [
  { id: "train", label: "水债", deck: "0", planId: "d2ab02ed1480", deckCode: "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB" },
  { id: "pub-a", label: "火刻", deck: "3", planId: "7092429d5b35", deckCode: "ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA" },
  { id: "pub-b", label: "水凝", deck: "6", planId: "2fa71fbc5ee0", deckCode: "AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB" },
] as const
const POPULATION = { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 } as const
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

interface ActiveLiveInputOptions {
  mode: "single" | "comparison"
  runId: string
  preset?: "legacy" | "multigen" | "multigen-crn32"
  pricingVerifiedAt?: string
  /** 测试注入的独立父目录；CLI 仍固定写 packages/gi-agent/output。 */
  outRoot?: string
}

const USAGE = "usage: v3-active-live-inputs --mode single|comparison --run-id <id> [--preset legacy|multigen|multigen-crn32] [--pricing-verified-at <iso>]"

function argsOf(argv: readonly string[]): ActiveLiveInputOptions {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]!
    const value = argv[++i]
    if (!["--mode", "--run-id", "--preset", "--pricing-verified-at"].includes(key) || !value || values.has(key)) {
      throw new Error(USAGE)
    }
    values.set(key, value)
  }
  const mode = values.get("--mode")
  const runId = values.get("--run-id")
  const preset = values.get("--preset") ?? "legacy"
  const pricingVerifiedAt = values.get("--pricing-verified-at")
  if ((mode !== "single" && mode !== "comparison") || !runId || !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(runId)
    || (preset !== "legacy" && preset !== "multigen" && preset !== "multigen-crn32")
    || (pricingVerifiedAt !== undefined && Number.isNaN(Date.parse(pricingVerifiedAt)))) {
    throw new Error(USAGE)
  }
  if (preset !== "legacy" && (mode !== "comparison" || pricingVerifiedAt === undefined)) {
    throw new Error("multigen presets require comparison mode and an explicit official-pricing verification timestamp")
  }
  return { mode, runId, preset, ...(pricingVerifiedAt === undefined ? {} : { pricingVerifiedAt }) }
}

export async function buildV3ActiveLiveInputs(options: ActiveLiveInputOptions) {
  const multigen = options.preset === "multigen" || options.preset === "multigen-crn32"
  const crn32 = options.preset === "multigen-crn32"
  const dir = join(options.outRoot ?? join(PACKAGE_ROOT, "output"), options.runId)
  const seeds = seedProvenanceOf({})
  // 方案 B：C=48 需要每池 24 个 raw seed；CRN=32 每次评级消费其中 16 对。
  // 单线使用 E0..E7/V0..V7，种群使用同一日程的 E0..E3/V0..V3 前缀。
  const generated = freshSeedPoolsOf({
    entropyHex: seeds.entropyHex,
    gamesPerOpponentPerRound: crn32 ? 48 : 32,
    rounds: crn32 ? 7 : multigen ? 8 : 1,
  })
  const seedPools = { ...generated.pools, frozenAt: new Date().toISOString() }
  const poolCheck = assertSeedPoolsV1(seedPools)
  const metricSet = createFixedR1MechanicMetricSet({ planVersion: "GamePlanV2", layer: "general" })
  const metricCheck = validatePlanMetricSet(metricSet)
  if (!metricCheck.metricSet || metricCheck.issues.length) throw new Error("invalid fixed metric set")

  const refs: V3OpponentV1[] = []
  const refBodies: { id: string; bytes: Buffer; source: string; label: string }[] = []
  for (const ref of REFS) {
    const source = `${REF_ROOT}/${ref.deck}/plans/general.r0.json`
    const bytes = await readFile(join(PACKAGE_ROOT, source))
    const plan = await loadPlanWithValidation(join(PACKAGE_ROOT, source))
    if (plan.author !== "deepseek-flash" || plan.context.gameVersion !== "v4.0.0") throw new Error(`bad reference identity: ${ref.id}`)
    if (!JSON.stringify(plan).includes('"action_case":"useSkill"')) throw new Error(`passive reference rejected: ${ref.id}`)
    if (plan.planId !== computePlanId(plan) || plan.planId !== ref.planId || plan.context.deckCode !== ref.deckCode) {
      throw new Error(`reference planId/deckCode mismatch: ${ref.id}`)
    }
    refs.push({ id: ref.id, deckCode: plan.context.deckCode, planPath: `refs/${ref.id}.r0.json`, planId: plan.planId, planSha256: sha256(bytes) })
    refBodies.push({ id: ref.id, bytes, source, label: ref.label })
  }
  if (new Set(refs.map(ref => ref.deckCode)).size !== 3) throw new Error("active opponent decks must be heterogeneous")

  const comparison = options.mode === "comparison"
  const caps = crn32
    ? { games: 2304, calls: 180, tokens: 24_000_000 }
    : multigen
      ? { games: 1408, calls: 180, tokens: 24_000_000 }
      : comparison ? { games: 624, calls: 128, tokens: 16_000_000 } : { games: 32, calls: 24, tokens: 4_000_000 }
  const arms = comparison ? ["v3-mental", "v3-tool", "v3-me-mental", "v3-me-tool"] as const : ["v3-mental"] as const
  const configs = arms.map(arm => {
    const config: V3ConfigV1 = {
      schema: "plan-evolution-v3/1",
      runId: comparison ? `${options.runId}-${arm}` : options.runId,
      arm,
      gameVersion: "v4.0.0",
      rounds: crn32 ? (arm.startsWith("v3-me-") ? 3 : 7) : multigen ? (arm.startsWith("v3-me-") ? 3 : 8) : 1,
      deckCode: V3_SMOKE_OUR_DECK,
      outDir: comparison ? `out/${arm}` : "out",
      seedPoolsPath: "seed-pools.json",
      publicOpponents: refs.filter(ref => ref.id !== "train"),
      evolutionOpponents: [{ id: "train-group", opponents: refs.filter(ref => ref.id === "train") }],
      crn: { gamesPerOpponentPerRound: crn32 ? 32 : comparison ? 16 : 2, seedsFromEvidencePool: true },
      caps,
      models: { author: { model: "deepseek-flash" } },
      metrics: { setPath: "metric-set.json", metricIds: [...V3_SMOKE_METRIC_IDS] },
      ...(arm.startsWith("v3-me-") ? { population: crn32 ? { ...POPULATION, quickGames: 16, confirmGames: 48 } : POPULATION } : {}),
      ...(comparison ? { comparisonGroup: options.runId } : {}),
      notes: "Official deepseek-flash; active frozen water-debt training tree plus active frozen fire-keqing and hydro-geo public trees; no passive smoke references.",
    }
    const check = validateV3Config(config, { workspaceRoot: dir, seedPools: poolCheck })
    if (!check.ok) throw new Error(`${arm}: ${check.errors.join("\n")}`)
    return config
  })
  if (comparison) {
    const errors = v3ComparisonErrors(configs)
    if (errors.length) throw new Error(errors.join("\n"))
  }
  if (crn32) {
    for (const config of configs) {
      const cost = v3GameCostBreakdownOf(config)
      if (cost.total !== 2208) throw new Error(`${config.arm}: scheme B requires exactly 2208 games, got ${cost.total}`)
    }
    for (const pool of seedPools.pools) {
      if (pool.rawSeeds.length < 24) throw new Error(`${pool.id}: scheme B requires at least 24 raw seeds, got ${pool.rawSeeds.length}`)
    }
  }

  await mkdir(dir)
  const files: Record<string, string> = {}
  const write = async (path: string, body: string | Buffer): Promise<void> => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8")
    await writeFile(join(dir, path), bytes, { flag: "wx" })
    files[path] = sha256(bytes)
  }
  await mkdir(join(dir, "refs"))
  for (const ref of refBodies) await write(`refs/${ref.id}.r0.json`, ref.bytes)
  await write("seed-pools.json", json(seedPools))
  await write("metric-set.json", json(metricSet))
  const policyFor = (maxCny: number) => ({
    allowedModels: ["deepseek-flash"],
    allowedEndpointHosts: ["api.deepseek.com"],
    maxCny,
    pricing: { "deepseek-flash": { inputCnyPerMillionTokens: 2, ...(crn32 ? { cachedInputCnyPerMillionTokens: 0.04 } : {}), outputCnyPerMillionTokens: 8 } },
  })
  if (comparison) {
    const cnyCaps = multigen
      ? { "v3-mental": 20, "v3-tool": 20, "v3-me-mental": 22, "v3-me-tool": 22 } as const
      : { "v3-mental": 8, "v3-tool": 10, "v3-me-mental": 15, "v3-me-tool": 17 } as const
    const totalMaxCny = Object.values(cnyCaps).reduce((sum, value) => sum + value, 0)
    await mkdir(join(dir, "policies"))
    for (const config of configs) await write(`policies/${config.arm}.json`, json(policyFor(cnyCaps[config.arm])))
    await write("authorization.json", json({
      schema: "v3-active-live-authorization/1",
      currency: "CNY",
      perArmMaxCny: cnyCaps,
      totalMaxCny,
      execution: "sequential; each arm fails closed at its own cap; no cap increase is authorized",
      model: "deepseek-flash",
      allowedEndpointHosts: ["api.deepseek.com"],
      pricing: policyFor(0).pricing["deepseek-flash"],
      pricingBasis: crn32
        ? "official peak-period rates per million tokens: uncached input=2, cached input=0.04, output=8; reserveCall always uses uncached input=2, settleCall uses cached=0.04 only for a self-consistent usage split"
        : "official peak-period, cache-miss upper rates; off-peak or cache-hit discounts are not assumed",
      pricingSource: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing",
      pricingVerifiedAt: options.pricingVerifiedAt ?? null,
    }))
  } else {
    await write("cost-policy.flash.json", json(policyFor(10)))
  }
  if (comparison) {
    await mkdir(join(dir, "manifests"))
    for (const config of configs) await write(`manifests/${config.arm}.json`, json(config))
    await write("comparison.json", json({ schema: "v3-comparison/1", manifests: configs.map(config => `manifests/${config.arm}.json`) }))
    if (multigen) {
      await write("preregistration.json", json({
        question: "四臂全部已发布 checkpoint 在封存 H 池上的等预算强度轨迹是否不同",
        planIds: [],
        models: ["deepseek-flash"],
        analysis: `final-analysis/1 one-shot H over every published checkpoint (${crn32 ? "r0..r7" : "r0..r8"} and g0..g3), compared on cumulative games and cumulative tokens`,
        decisionRule: "Report per-opponent and overall paired intervals with exact sample sizes; do not claim significance from overlapping intervals or from generation counts alone",
        preregisteredAt: options.pricingVerifiedAt,
      }))
    }
  } else {
    await write("manifest.json", json(configs[0]!))
  }
  await write("receipt.json", json({
    schema: "v3-active-live-inputs/1",
    mode: options.mode,
    preset: options.preset ?? "legacy",
    runId: options.runId,
    model: "deepseek-flash",
    pricingVerifiedAt: options.pricingVerifiedAt ?? null,
    pricingSource: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing",
    seeds,
    refs: refBodies.map((ref, index) => ({ id: ref.id, label: ref.label, source: ref.source, sha256: files[`refs/${ref.id}.r0.json`], planId: refs[index]!.planId, deckCode: refs[index]!.deckCode })),
    costs: configs.map(config => ({ arm: config.arm, ...v3GameCostBreakdownOf(config) })),
    files,
  }))
  return { dir, configs, comparisonPath: comparison ? join(dir, "comparison.json") : null }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await buildV3ActiveLiveInputs(argsOf(process.argv.slice(2)))
    console.log(json(result))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
