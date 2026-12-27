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

import { createHash } from "node:crypto"
import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
// 冷启动纪律：先求值 `core/builder` 再让 `core` 入口求值。源码模式（NODE_ENV=development）
// 下 core 入口先行会让 esbuild 的 `__name` 助手尚未就绪，冷进程直接
// `TypeError: __name is not a function`；本批不改 core，只在入口按安全顺序预热。
import "@gi-tcg/core/builder"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { validatePlanMetricSet } from "../metric-plan.js"
import { computePlanId } from "../validate.js"
import { loadPlanWithValidation } from "../batch-runner.js"
import { reserveV3Output } from "../v3-output.js"
import { V3_ARMS, v3ArmPartsOf, parseV3Config, validateV3Config, v3ComparisonErrors, v3ConfigIdOf, v3EffectiveAuthorTurnsOf, v3EffectiveFastTurnsOf, v3EffectiveRewriteTurnsOf, v3EffectiveModelBudgetsOf, v3ResolvePathsOf, type V3ConfigV1, type V3OpponentV1 } from "../evolution/v3-config.js"
import { BudgetLedger, type BudgetConfigInput } from "../evolution/v3-budget.js"
import { runV3Cycle } from "../evolution/v3-cycle.js"
import { createV3Actors } from "../evolution/v3-actors.js"
import { createV3GamePorts, type V3GamesReserve } from "../evolution/v3-games-ports.js"

export interface V3CliOptions { configPath: string; workspaceRoot: string; execute: boolean; resume?: boolean; costPolicy?: string; comparisonManifest?: string; traceSignatures?: "full" | "lean"; telemetryTool?: boolean; telemetryPush?: boolean; strictPlanValidation?: boolean; stratifiedDiversity?: boolean; includeMechanismTelemetry?: boolean; me2NarrowGlobalGuard?: boolean; allowPartialMe2Admission?: boolean }
export function parseV3EvolutionArgs(args: readonly string[]): V3CliOptions {
  const usage = "usage: plan:evolve-v3 --config <manifest.json> --workspace-root <root> [--execute] [--resume] [--cost-policy <authorization.json>] [--comparison-manifest <four-arms.json>] [--trace-signatures full|lean] [--v3-telemetry-tool] [--v3-telemetry-push] [--strict-plan-validation] [--stratified-diversity] [--include-mechanism-telemetry] [--me2-narrow-global-guard] [--allow-partial-me2-admission]"
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!
    if (key === "--" && i === 0) continue
    if (!["--config", "--workspace-root", "--execute", "--resume", "--cost-policy", "--comparison-manifest", "--trace-signatures", "--v3-telemetry-tool", "--v3-telemetry-push", "--strict-plan-validation", "--stratified-diversity", "--include-mechanism-telemetry", "--me2-narrow-global-guard", "--allow-partial-me2-admission"].includes(key) || values.has(key)) throw new Error(usage)
    const value = key === "--execute" || key === "--resume" || key === "--v3-telemetry-tool" || key === "--v3-telemetry-push" || key === "--strict-plan-validation" || key === "--stratified-diversity" || key === "--include-mechanism-telemetry" || key === "--me2-narrow-global-guard" || key === "--allow-partial-me2-admission" ? "true" : args[++i]
    if (!value || value.startsWith("--")) throw new Error(usage)
    if (key === "--trace-signatures" && value !== "full" && value !== "lean") throw new Error(usage)
    values.set(key, value)
  }
  if (!values.has("--config") || !values.has("--workspace-root")) throw new Error(usage)
  if (values.has("--resume") && !values.has("--execute")) throw new Error(usage)
  return { configPath: resolve(values.get("--config")!), workspaceRoot: resolve(values.get("--workspace-root")!), execute: values.has("--execute"), ...(values.has("--resume") ? { resume: true } : {}), ...(values.has("--cost-policy") ? { costPolicy: resolve(values.get("--cost-policy")!) } : {}), ...(values.has("--comparison-manifest") ? { comparisonManifest: resolve(values.get("--comparison-manifest")!) } : {}), ...(values.has("--trace-signatures") ? { traceSignatures: values.get("--trace-signatures") as "full" | "lean" } : {}), ...(values.has("--v3-telemetry-tool") ? { telemetryTool: true } : {}), ...(values.has("--v3-telemetry-push") ? { telemetryPush: true } : {}), ...(values.has("--strict-plan-validation") ? { strictPlanValidation: true } : {}), ...(values.has("--stratified-diversity") ? { stratifiedDiversity: true } : {}), ...(values.has("--include-mechanism-telemetry") ? { includeMechanismTelemetry: true } : {}), ...(values.has("--me2-narrow-global-guard") ? { me2NarrowGlobalGuard: true } : {}), ...(values.has("--allow-partial-me2-admission") ? { allowPartialMe2Admission: true } : {}) }
}
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex")
const portable = (root: string, file: string) => relative(root, file).split(sep).join("/")

// An explicitly supplied cash authorization must be complete. In particular an empty
// template is NOT a no-limit authorization. It cannot override the manifest limits.
export function parseCostAuthorization(raw: unknown, requiredModels: string[]): BudgetConfigInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(k => !["allowedEndpointHosts", "allowedModels", "pricing", "maxCny", "allowNoCnyCap"].includes(k))) throw new Error("invalid cost policy")
  const p = raw as Omit<BudgetConfigInput, "maxCny"> & { maxCny?: number | null; allowNoCnyCap?: unknown }
  if (p.allowNoCnyCap !== undefined && typeof p.allowNoCnyCap !== "boolean") throw new Error("invalid cost policy")
  const validPrice = (v: unknown) => typeof v === "number" && v > 0 && Number.isFinite(v)
  const validMaxCny = p.allowNoCnyCap === true ? p.maxCny === null : validPrice(p.maxCny)
  if (!validMaxCny || !Array.isArray(p.allowedModels) || !p.allowedModels.length || !Array.isArray(p.allowedEndpointHosts) || !p.allowedEndpointHosts.length || !p.pricing) throw new Error("cash authorization requires maxCny, exact models, hosts and pricing")
  if (p.allowedEndpointHosts.some(h => typeof h !== "string" || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(h))) throw new Error("use exact endpoint hosts without paths or ports")
  for (const m of requiredModels) if (!p.allowedModels.includes(m)) throw new Error(`model outside cash authorization: ${m}`)
  for (const m of p.allowedModels) {
    const rate = p.pricing[m]
    if (!validPrice(rate?.inputCnyPerMillionTokens) || !validPrice(rate?.outputCnyPerMillionTokens)) throw new Error(`missing positive RMB prices for ${m}`)
  }
  const { maxCny, allowNoCnyCap: _allowNoCnyCap, ...rest } = p
  return typeof maxCny === "number" ? { ...rest, maxCny } : rest
}

// Freeze the complete comparison registration before the first model or game runs.
// A single-arm smoke does not claim to be a comparison and needs no registration.
export async function preflightV3Comparison(path: string, primary: V3ConfigV1, workspaceRoot: string, pools: ReturnType<typeof assertSeedPoolsV1>) {
  const bytes = await readFile(path)
  const request = JSON.parse(bytes.toString("utf8"))
  const routeA = request?.schema === "v4-route-a-comparison/1"
  const ablation = request?.schema === "v3-strategy-ablation/1"
  const meProb = request?.schema === "v3-me-prob-comparison/1"
  const manifestCountValid = ablation || meProb
    ? Array.isArray(request.manifests) && request.manifests.length >= 2 && request.manifests.length <= 4
    : Array.isArray(request.manifests) && request.manifests.length === (routeA ? 2 : 4)
  if ((!routeA && !ablation && !meProb && request?.schema !== "v3-comparison/1") || !manifestCountValid) {
    throw new Error(routeA ? "route A requires two manifests" : ablation ? "strategy ablation requires two to four manifests" : meProb ? "me-prob comparison requires two to four manifests" : "comparison requires four manifests")
  }
  const armCount = (request.manifests as unknown[]).length
  const configs: V3ConfigV1[] = []
  for (const item of request.manifests) {
    if (typeof item !== "string" || !item || isAbsolute(item) || item.split(/[\\/]/).includes("..")) throw new Error("invalid comparison manifest path")
    const parsed = parseV3Config(JSON.parse(await readFile(resolve(workspaceRoot, item), "utf8")))
    if (!parsed.config) throw new Error(parsed.errors.join("\n"))
    if (!primary.comparisonGroup || parsed.config.comparisonGroup !== primary.comparisonGroup) throw new Error("comparison group mismatch")
    const check = validateV3Config(parsed.config, { workspaceRoot, seedPools: pools, trainingOnly: routeA })
    if (!check.ok) throw new Error(check.errors.join("\n"))
    configs.push(parsed.config)
  }
  if (routeA && configs.some(c => c.crn.gamesPerOpponentPerRound < 4)) throw new Error("route A public reference gate needs at least two raw seeds (four CRN games per opponent)")
  if (ablation) {
    if (new Set(configs.map(c => c.runId)).size !== armCount) throw new Error("strategy ablation requires distinct run ids")
    if (new Set(configs.map(c => c.arm)).size !== 1) throw new Error("strategy ablation requires identical arm across manifests")
    if (new Set(configs.map(c => c.strategyConfig?.profile ?? "v3_baseline")).size !== armCount) {
      throw new Error("strategy ablation requires distinct strategyConfig profiles")
    }
  } else if (meProb) {
    const allowedMeArms = new Set(["v3-me-mental", "v3-me-tool", "v3-me-tool-prob", "v3-me-tool-matched"])
    if (new Set(configs.map(c => c.runId)).size !== armCount || new Set(configs.map(c => c.arm)).size !== armCount) {
      throw new Error("me-prob comparison requires distinct arms and run ids")
    }
    if (configs.some(c => !allowedMeArms.has(c.arm))) {
      throw new Error("me-prob comparison only permits v3-me-mental / v3-me-tool / v3-me-tool-prob / v3-me-tool-matched")
    }
  } else {
    const expected = routeA ? ["v3-me-mental", "v4-me-mental"] : V3_ARMS
    if (new Set(configs.map(c => c.runId)).size !== armCount || !expected.every(arm => configs.some(c => c.arm === arm))) throw new Error(routeA ? "route A requires both distinct mental arms" : "comparison requires four distinct arms and run ids")
    if (routeA && configs.some(c => c.arm === "v3-me-mental" && c.runConfig !== undefined)) throw new Error("route A control must use unmodified V3 without runConfig")
  }
  const dirs = configs.map(c => resolve(workspaceRoot, c.outDir))
  for (const [i, a] of dirs.entries()) for (const b of dirs.slice(i + 1)) {
    const nested = (x: string, y: string) => { const r = relative(x, y); return !r || (!isAbsolute(r) && r !== ".." && !r.startsWith(`..${sep}`)) }
    if (nested(a, b) || nested(b, a)) throw new Error("comparison output directories overlap")
  }
  const errs = v3ComparisonErrors(configs)
  if (errs.length) throw new Error(errs.join("\n"))
  if (!configs.some(c => v3ConfigIdOf(c) === v3ConfigIdOf(primary) && c.arm === primary.arm && c.runId === primary.runId && c.outDir === primary.outDir)) throw new Error("primary manifest not in frozen comparison")
  // The list of filenames alone does not commit peer caps or plans: bind all
  // validated manifest bodies, in registration order, to this receipt.
  return { schema: routeA ? "v4-route-a-freeze/1" : ablation ? "v3-strategy-ablation-freeze/1" : meProb ? "v3-me-prob-comparison-freeze/1" : "v3-comparison-freeze/1", group: primary.comparisonGroup, registrationSha256: digest(bytes), sha256: digest(Buffer.from(JSON.stringify(configs))), configs }
}

/** Resolve child provider bindings before reserving the output directory. A model
 * gateway on the network is never implicitly authorized by the mere presence of an API key. */
export function v3RunProviders(models: V3ConfigV1["models"], env: NodeJS.ProcessEnv, cash?: BudgetConfigInput) {
  const providers: Record<string, { baseUrl: string; apiKeyEnv: string }> = Object.create(null)
  for (const ref of Object.values(models)) {
    const key = ref.provider?.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_")
    const baseUrl = (key ? env[`V3_PROVIDER_${key}_BASE_URL`] : env.OPENAI_BASE_URL)?.trim()
    const apiKeyEnv = key ? env[`V3_PROVIDER_${key}_API_KEY_ENV`]?.trim() || `${key}_API_KEY` : "OPENAI_API_KEY"
    if (!baseUrl || !env[apiKeyEnv]?.trim()) throw new Error(`missing explicit endpoint or credentials for model ${ref.model}`)
    const url = new URL(baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("invalid model endpoint")
    if (!cash && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) throw new Error("remote model execution requires an explicit --cost-policy")
    if (cash && (url.protocol !== "https:" || url.port || !cash.allowedEndpointHosts?.includes(url.hostname))) throw new Error("endpoint is outside cash authorization")
    if (ref.provider) providers[ref.provider] = { baseUrl, apiKeyEnv }
  }
  return providers
}

/**
 * Build the training-side games reserve hook for one ledger.
 *
 * Contract (see `evolution/v3-games-ports.ts#V3GamesReservation`):
 * - reserve first, then run — a refusal throws, so no game is ever played unbudgeted;
 * - `settlePlayed(n)` settles the **actual** billed games (success path only);
 * - `holdFailed()` is a deliberate **conservative hold**: no settle and no release, so the
 *   reservation stays open and counts at its upper bound in `committed`. Releasing on failure
 *   would be unsafe: batches run concurrently, so other games of the same batch may still be
 *   in flight when the first one fails.
 */
export function createV3GameReserve(ledger: BudgetLedger): V3GamesReserve {
  return async (count: number) => {
    const reservation = await ledger.reserveGames({ count, reason: "V3 tournament dispatch" })
    if (!reservation.ok) throw new Error(reservation.detail)
    return {
      reserved: count,
      async settlePlayed(played: number): Promise<void> {
        // Clamp instead of trusting the caller: a wrong count must not corrupt the ledger.
        const actual = Number.isSafeInteger(played) ? Math.min(Math.max(played, 0), count) : count
        await ledger.settleGames(reservation.reservationId, actual)
      },
      async holdFailed(): Promise<void> {
        // Intentionally empty: leaving the reservation open IS the conservative hold.
        // (No `releaseGames`: that would refund games that may still be in flight.)
      },
    }
  }
}

export async function evolveV3(options: V3CliOptions) {
  const { config: parsedConfig, errors } = parseV3Config(JSON.parse(await readFile(options.configPath, "utf8")))
  if (!parsedConfig || errors.length) throw new Error(errors.join("\n"))
  const configIn: V3ConfigV1 = {
    ...parsedConfig,
    ...(options.telemetryTool === true ? { telemetryTool: true } : {}),
    ...(options.telemetryPush === true ? { telemetryPush: true } : {}),
  }
  const paths = v3ResolvePathsOf(configIn, options.workspaceRoot)
  const seedBytes = await readFile(paths.seedPools)
  const poolConfig = assertSeedPoolsV1(JSON.parse(seedBytes.toString("utf8")))
  const isPopulationArm = v3ArmPartsOf(configIn.arm).population
  if (!isPopulationArm) {
    const unsupportedFlags: string[] = []
    if (options.strictPlanValidation === true) unsupportedFlags.push("--strict-plan-validation")
    if (options.stratifiedDiversity === true) unsupportedFlags.push("--stratified-diversity")
    if (options.includeMechanismTelemetry === true) unsupportedFlags.push("--include-mechanism-telemetry")
    if (options.me2NarrowGlobalGuard === true) unsupportedFlags.push("--me2-narrow-global-guard")
    if (options.allowPartialMe2Admission === true) unsupportedFlags.push("--allow-partial-me2-admission")
    if (unsupportedFlags.length > 0) {
      throw new Error(`flag(s) ${unsupportedFlags.join(", ")} are only supported for population arms (arm=${configIn.arm})`)
    }
  }
  // Compare against parsedConfig before applying CLI-only telemetry overrides so
  // --v3-telemetry-* flags do not break --comparison-manifest configId identity.
  const comparison = options.comparisonManifest ? await preflightV3Comparison(options.comparisonManifest, parsedConfig, options.workspaceRoot, poolConfig) : null
  const routeA = comparison?.schema === "v4-route-a-freeze/1"
  if (configIn.arm === "v4-me-mental" && !routeA) throw new Error("v4-me-mental requires route A registration")
  const validation = validateV3Config(configIn, { workspaceRoot: options.workspaceRoot, seedPools: poolConfig, trainingOnly: routeA })
  if (!validation.ok) throw new Error(validation.errors.join("\n"))
  const metricBytes = await readFile(paths.metricSet)
  if (configIn.metrics.setSha256 && digest(metricBytes) !== configIn.metrics.setSha256) throw new Error("metric set SHA256 mismatch")
  const metricCheck = validatePlanMetricSet(JSON.parse(metricBytes.toString("utf8")))
  if (!metricCheck.metricSet || metricCheck.issues.length) throw new Error(`invalid metric set: ${metricCheck.issues.map(i => i.message).join("; ")}`)
  const ids = new Set(metricCheck.metricSet.metrics.map(m => m.id))
  for (const id of configIn.metrics.metricIds) if (!ids.has(id)) throw new Error(`metric id missing from frozen set: ${id}`)
  const frozen = new Map<string, Buffer>()
  const opponents = [...configIn.publicOpponents, ...configIn.evolutionOpponents.flatMap(g => g.opponents)]
  for (const ref of opponents) {
    const referencePath = resolve(options.workspaceRoot, ref.planPath)
    const bytes = await readFile(referencePath)
    if (ref.planSha256 && digest(bytes) !== ref.planSha256) throw new Error(`reference digest mismatch: ${ref.id}`)
    const plan = JSON.parse(bytes.toString("utf8"))
    if (plan.planId !== ref.planId || computePlanId(plan) !== ref.planId || plan.context?.deckCode !== ref.deckCode) throw new Error(`reference plan identity mismatch: ${ref.id}`)
    if (plan.context.gameVersion !== configIn.gameVersion) throw new Error(`reference game version mismatch: ${ref.id}`)
    await loadPlanWithValidation(referencePath)
    frozen.set(ref.id, bytes)
  }
  if (configIn.comparisonGroup && !options.comparisonManifest) throw new Error("a registered comparison group requires --comparison-manifest")
  const manifestBytes = Buffer.from(JSON.stringify(configIn, null, 2))
  // 冻结回执必须写明**实际生效**的预算，而不只是一个内容哈希：`configId` 为兼容历史
  // 只在显式写出 authorTurns 时入投影，单看哈希无法区分"隐式 3 / 隐式 9"，也无法知道
  // 未写 maxTokens 的角色实际用了 65536。这份 receipt 由 `--execute` 原样落到
  // `<outDir>/inputs/preflight.json`，是事后复核轮数与 token 上限的唯一凭据。
  const effectiveAuthorTurns = v3EffectiveAuthorTurnsOf(configIn)
  const effectiveFastTurns = v3EffectiveFastTurnsOf(configIn)
  const effectiveRewriteTurns = v3EffectiveRewriteTurnsOf(configIn)
  const effectiveModelBudgets = v3EffectiveModelBudgetsOf(configIn)
  const effectiveTraceSignatures = options.traceSignatures ?? configIn.traceSignatures ?? "full"
  const record = { arm: configIn.arm, authorTurns: effectiveAuthorTurns, fastTurns: effectiveFastTurns, rewriteTurns: effectiveRewriteTurns, modelBudgets: effectiveModelBudgets, traceSignatures: effectiveTraceSignatures, ...(options.telemetryTool === true ? { telemetryTool: true } : {}), ...(options.telemetryPush === true ? { telemetryPush: true } : {}), ...(options.strictPlanValidation === true ? { strictPlanValidation: true } : {}), ...(options.stratifiedDiversity === true ? { stratifiedDiversity: true } : {}), ...(options.includeMechanismTelemetry === true ? { includeMechanismTelemetry: true } : {}), ...(options.me2NarrowGlobalGuard === true ? { me2NarrowGlobalGuard: true } : {}), ...(options.allowPartialMe2Admission === true ? { allowPartialMe2Admission: true } : {}), ...(comparison ? { comparisonSha256: comparison.sha256 } : {}), configId: v3ConfigIdOf(parsedConfig), manifestSha256: digest(manifestBytes), gameCostUpperBound: validation.gameCost, poolSha256: digest(seedBytes), metricSha256: digest(metricBytes), referenceSha256: Object.fromEntries(Array.from(frozen, ([id, bytes]) => [id, digest(bytes)])), caps: configIn.caps, warnings: validation.warnings }
  const policy = options.costPolicy ? parseCostAuthorization(JSON.parse(await readFile(options.costPolicy, "utf8")), Object.values(configIn.models).map(ref => ref.model)) : {}
  if (!options.execute) return { preflight: record, executed: false }
  const providers = v3RunProviders(configIn.models, process.env, options.costPolicy ? policy : undefined)
  const inputs = join(paths.outDir, "inputs")
  const summaryPath = join(paths.outDir, "training-summary.json")
  const resumingExisting = options.resume === true && (await access(paths.outDir).then(() => true, () => false))
  const refMap = new Map<string, V3OpponentV1>()
  if (resumingExisting) {
    if (await access(summaryPath).then(() => true, () => false)) {
      return { executed: true, result: JSON.parse(await readFile(summaryPath, "utf8")) }
    }
    if (v3ArmPartsOf(configIn.arm).population) {
      throw new Error("resume is not supported for population arms")
    }
    const saved = JSON.parse(await readFile(join(inputs, "preflight.json"), "utf8")) as {
      configId?: string
      manifestSha256?: string
      comparisonSha256?: string
    }
    if (
      saved.configId !== record.configId
      || saved.manifestSha256 !== record.manifestSha256
      || (saved.comparisonSha256 ?? undefined) !== (record.comparisonSha256 ?? undefined)
    ) {
      throw new Error(`resume preflight mismatch in ${paths.outDir}`)
    }
    for (const ref of opponents) {
      const path = join(inputs, `ref-${ref.id}.json`)
      await access(path)
      refMap.set(ref.id, { ...ref, planPath: portable(options.workspaceRoot, path), planSha256: record.referenceSha256[ref.id] })
    }
  } else {
    await reserveV3Output(paths.outDir, "directory")
    await mkdir(inputs)
    if (comparison) await writeFile(join(inputs, "comparison.json"), JSON.stringify(comparison, null, 2), { flag: "wx" })
    await Promise.all([["seed-pools.json", seedBytes], ["metrics.json", metricBytes], ["manifest.json", manifestBytes], ["preflight.json", JSON.stringify(record, null, 2)]].map(([name, bytes]) => writeFile(join(inputs, String(name)), bytes!, { flag: "wx" })))
    for (const ref of opponents) {
      const path = join(inputs, `ref-${ref.id}.json`)
      await writeFile(path, frozen.get(ref.id)!, { flag: "wx" })
      refMap.set(ref.id, { ...ref, planPath: portable(options.workspaceRoot, path), planSha256: record.referenceSha256[ref.id] })
    }
  }
  const config = { ...configIn, publicOpponents: configIn.publicOpponents.map(r => refMap.get(r.id)!), evolutionOpponents: configIn.evolutionOpponents.map(g => ({ ...g, opponents: g.opponents.map(r => refMap.get(r.id)!) })), seedPoolsPath: portable(options.workspaceRoot, join(inputs, "seed-pools.json")), metrics: { ...configIn.metrics, setPath: portable(options.workspaceRoot, join(inputs, "metrics.json")), setSha256: record.metricSha256 } }
  const dir = paths.outDir
  const budgetDir = join(dir, "budget")
  const ledger = await BudgetLedger.init({ ...policy, dir: budgetDir, maxCalls: config.caps.calls, maxTokens: config.caps.tokens, maxGames: config.caps.games })
  if (resumingExisting) {
    await ledger.reapStaleReservations(0)
  }
  // Training accounting: reserve BEFORE the batch runs and settle AFTER it, from the actual
  // number of games billed. The old shape settled the full allocation at reserve time, which
  // reported games that were never played as `gamesSettled` whenever the batch failed.
  const reserve = createV3GameReserve(ledger)
  const common = { ...(routeA ? { operatorSeedKey: config.comparisonGroup! } : {}), config, workspaceRoot: options.workspaceRoot, seedPools: poolConfig, runDir: dir, budgetDir, ledger, reserve, providers, metricSet: metricCheck.metricSet, traceSignatures: effectiveTraceSignatures }
  const cycleOptions = config.strategyConfig !== undefined || options.resume === true
    ? {
        ...(config.strategyConfig?.quickGamesPerOpponent !== undefined
          ? {
              quickGamesPerOpponent: config.strategyConfig.quickGamesPerOpponent,
              fullGamesPerOpponent: config.crn.gamesPerOpponentPerRound,
            }
          : {}),
        ...(config.strategyConfig?.clusterBySeed === true ? { clusterBySeed: true } : {}),
        ...(config.strategyConfig?.recordGeneralControl === true ? { recordGeneralControl: true } : {}),
        ...(config.strategyConfig?.profile === "v3_independent_single_fallback"
          || config.strategyConfig?.profile === "v3_independent_single_per_opponent_gate"
          || config.strategyConfig?.profile === "v3_staged_independent_single"
          ? { fallbackNegativeSinglesToGeneral: true }
          : {}),
        ...(config.strategyConfig?.profile === "v3_independent_single_per_opponent_gate"
          || config.strategyConfig?.profile === "v3_staged_independent_single"
          ? { perOpponentAdoption: true }
          : {}),
        ...(config.strategyConfig?.profile === "v3_staged_independent_single"
          ? {
              stagedPromotion: {
                startRound: config.strategyConfig.promotionStartRound ?? (config.rounds >= 3 ? 3 : config.rounds),
                maxWinRate: 0.65,
              },
            }
          : {}),
        ...(options.resume === true ? { resume: true } : {}),
      }
    : undefined
  const result = v3ArmPartsOf(config.arm).population
    ? await (await import("../evolution/v3-population-runtime.js")).runV3PopulationExperiment({
        ...common,
        ...(options.strictPlanValidation === true ? { strictPlanValidation: true } : {}),
        ...(options.stratifiedDiversity === true ? { stratifiedDiversity: true } : {}),
        ...(options.includeMechanismTelemetry === true ? { includeMechanismTelemetry: true } : {}),
        ...(options.me2NarrowGlobalGuard === true ? { me2NarrowGlobalGuard: true } : {}),
        ...(options.allowPartialMe2Admission === true ? { allowPartialMe2Admission: true } : {}),
      })
    : await runV3Cycle({
        rounds: config.rounds,
        seedPools: poolConfig,
        outDir: dir,
        ports: { ...createV3Actors(common), ...createV3GamePorts(common), usage: async () => (await ledger.snapshot()).committed },
        ...(cycleOptions !== undefined ? { options: cycleOptions } : {}),
      })
  await writeFile(summaryPath, JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
  return { executed: true, result }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await evolveV3(parseV3EvolutionArgs(process.argv.slice(2))), null, 2)) }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
