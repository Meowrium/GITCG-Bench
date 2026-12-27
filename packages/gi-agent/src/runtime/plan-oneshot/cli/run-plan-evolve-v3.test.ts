// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { buildV3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"
import { evolveV3, parseCostAuthorization, parseV3EvolutionArgs, v3RunProviders } from "./run-plan-evolve-v3.js"

describe("V3 production entry", () => {
  it("requires cash authorization for remote execution without leaking or guessing a provider", () => {
    const ref = { model: "fixture", provider: "demo" }
    const refs = { author: ref, reflect: ref, rewrite: ref }
    const env = { V3_PROVIDER_DEMO_BASE_URL: "http://127.0.0.1:3999/v1", DEMO_API_KEY: "loopback-fixture" }
    expect(v3RunProviders(refs, env)).toEqual({ demo: { baseUrl: env.V3_PROVIDER_DEMO_BASE_URL, apiKeyEnv: "DEMO_API_KEY" } })
    const remote = { ...env, V3_PROVIDER_DEMO_BASE_URL: "https://api.example.com/v1" }
    expect(() => v3RunProviders(refs, remote)).toThrow(/cost-policy/)
    expect(() => v3RunProviders(refs, remote, { allowedEndpointHosts: ["example.org"] })).toThrow(/outside/)
    expect(() => v3RunProviders(refs, { OPENAI_BASE_URL: remote.V3_PROVIDER_DEMO_BASE_URL, OPENAI_API_KEY: "unrelated" })).toThrow(/missing/)
  })
  it("defaults to preflight, refuses typos and duplicate flags", () => {
    const flags = ["--config", "fixture.json", "--workspace-root", "."]
    expect(parseV3EvolutionArgs(flags).execute).toBe(false)
    expect(parseV3EvolutionArgs([...flags, "--execute", "--resume"]).resume).toBe(true)
    for (const extra of [["--exec"], ["--execute", "--execute"], ["--resume"], ["--cost-policy"]]) expect(() => parseV3EvolutionArgs([...flags, ...extra])).toThrow()
  })
  it("parses independent telemetry opt-ins without changing legacy defaults", () => {
    const flags = ["--config", "fixture.json", "--workspace-root", "."]
    expect(parseV3EvolutionArgs(flags)).not.toHaveProperty("telemetryTool")
    expect(parseV3EvolutionArgs(flags)).not.toHaveProperty("telemetryPush")
    expect(parseV3EvolutionArgs(flags)).not.toHaveProperty("strictPlanValidation")
    expect(parseV3EvolutionArgs(flags)).not.toHaveProperty("stratifiedDiversity")
    expect(parseV3EvolutionArgs(flags)).not.toHaveProperty("includeMechanismTelemetry")
    expect(parseV3EvolutionArgs([...flags, "--v3-telemetry-tool", "--v3-telemetry-push", "--strict-plan-validation", "--stratified-diversity", "--include-mechanism-telemetry"])).toMatchObject({
      telemetryTool: true,
      telemetryPush: true,
      strictPlanValidation: true,
      stratifiedDiversity: true,
      includeMechanismTelemetry: true,
    })
  })
  it("does not turn an empty price template or broader model set into authorization", () => {
    const policy = { allowedModels: ["flash"], allowedEndpointHosts: ["api.example.com"], maxCny: 10, pricing: { flash: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } } }
    expect(parseCostAuthorization(policy, ["flash"])).toEqual(policy)
    for (const overrides of [{ maxCny: null }, { pricing: {} }, { maxCalls: 999 }, { allowedEndpointHosts: ["api.example.com:8080"] }]) expect(() => parseCostAuthorization({ ...policy, ...overrides }, ["flash"])).toThrow()
    expect(() => parseCostAuthorization(policy, ["another-model"])).toThrow()
  })
  it("binds four cross-architecture rounds to one E0..E8 / V0..V8 / H pool before execution", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "v3-cli-comparison-"))
    try {
      const fixture = await buildV3SmokeInputs({ outRoot: tmp, rounds: 8, gamesPerOpponentPerRound: 48, caps: { games: 10000, tokens: 10000000, calls: 1000 } })
      const arms = ["v3-mental", "v3-tool", "v3-me-mental", "v3-me-tool"]
      const configs = arms.map((arm, i) => ({ ...fixture.config, runId: `experiment-${i}`, outDir: `outputs/${arm}`, arm, rounds: i < 2 ? 8 : 3, comparisonGroup: "experiment", ...(i >= 2 ? { population: { n0: 4, k: 3, npop: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 } } : {}) }))
      const manifests = arms.map(a => `${a}.json`)
      const save = async (file: string, value: unknown) => writeFile(join(fixture.dir, file), JSON.stringify(value))
      for (const [i, file] of manifests.entries()) await save(file, configs[i])
      await save("group.json", { schema: "v3-comparison/1", manifests })
      const options = { workspaceRoot: fixture.dir, configPath: join(fixture.dir, manifests[0]!), execute: false }
      await expect(evolveV3(options)).rejects.toThrow(/requires --comparison-manifest/)
      const comparisonSha256 = new Set<string>()
      for (const [i, arm] of arms.entries()) {
        const checked = await evolveV3({ ...options, configPath: join(fixture.dir, manifests[i]!), comparisonManifest: join(fixture.dir, "group.json") })
        expect(checked).toMatchObject({ executed: false, preflight: { arm, comparisonSha256: expect.stringMatching(/^[0-9a-f]{64}$/) } })
        comparisonSha256.add(checked.preflight!.comparisonSha256!)
      }
      expect(comparisonSha256.size).toBe(1)
      await save(manifests[3]!, { ...configs[3], caps: { ...fixture.config.caps, calls: 999 } })
      await expect(evolveV3({ ...options, comparisonManifest: join(fixture.dir, "group.json") })).rejects.toThrow(/caps/)
      await expect(stat(join(fixture.dir, "outputs"))).rejects.toMatchObject({ code: "ENOENT" })
    } finally { await rm(tmp, { recursive: true, force: true }) }
  })
  it("runs real preflight without output; refuses a changed reference before starting", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "v3-cli-preflight-"))
    try {
      const fixture = await buildV3SmokeInputs({ outRoot: tmp })
      const options = { workspaceRoot: fixture.dir, configPath: fixture.manifestPath, execute: false }
      const checked = await evolveV3(options)
      expect(checked.executed).toBe(false)
      // 冻结回执把**实际生效**的预算写成可读数字（不能只留 configId）：
      // 缺省 authorTurns=9；未写 maxTokens 的角色实际 65536（source=default）。
      expect(checked.preflight?.authorTurns).toBe(9)
      expect(checked.preflight?.fastTurns).toBe(8)
      expect(checked.preflight?.rewriteTurns).toBe(9)
      expect(checked.preflight?.modelBudgets).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "author", maxTokens: 65536, maxTokensSource: "default", modelSource: "config" }),
      ]))
      // 显式 authorTurns 必须进回执（历史"隐式 3 / 隐式 9"同 configId，单看哈希读不出轮数）
      const manifestRaw = JSON.parse(await readFile(fixture.manifestPath, "utf8")) as Record<string, unknown>
      const overriddenPath = join(fixture.dir, "manifest-author-turns-12.json")
      await writeFile(overriddenPath, JSON.stringify({ ...manifestRaw, authorTurns: 12, fastTurns: 12, rewriteTurns: 12 }))
      const overridden = await evolveV3({ ...options, configPath: overriddenPath })
      expect(overridden.preflight?.authorTurns).toBe(12)
      expect(overridden.preflight?.fastTurns).toBe(12)
      expect(overridden.preflight?.rewriteTurns).toBe(12)
      const runPath = join(fixture.dir, fixture.config.outDir)
      await expect(stat(runPath)).rejects.toMatchObject({ code: "ENOENT" })
      const ref = fixture.config.publicOpponents[0]!
      const path = join(fixture.dir, ref.planPath)
      const original = await readFile(path, "utf8")
      await writeFile(path, JSON.stringify({ ...JSON.parse(original), planId: "changed" }))
      await expect(evolveV3(options)).rejects.toThrow(/reference (digest|plan identity) mismatch/)
      await expect(stat(runPath)).rejects.toMatchObject({ code: "ENOENT" })
    } finally { await rm(tmp, { recursive: true, force: true }) }
  })
  it("accepts allowNoCnyCap=true with maxCny=null while rejecting contradictory numeric maxCny", () => {
    const policy = { allowedModels: ["flash"], allowedEndpointHosts: ["api.example.com"], maxCny: null, allowNoCnyCap: true, pricing: { flash: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } } }
    expect(parseCostAuthorization(policy, ["flash"])).toEqual({ allowedModels: ["flash"], allowedEndpointHosts: ["api.example.com"], pricing: { flash: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } } })
    expect(() => parseCostAuthorization({ ...policy, maxCny: 10 }, ["flash"])).toThrow(/requires maxCny/)
    expect(() => parseCostAuthorization({ ...policy, allowNoCnyCap: false }, ["flash"])).toThrow(/requires maxCny/)
    expect(() => parseCostAuthorization({ ...policy, allowNoCnyCap: "yes" }, ["flash"])).toThrow(/invalid cost policy/)
  })
  it("supports v3-strategy-ablation/1 comparison with distinct profiles on identical arm and harness settings", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "v3-ablation-cmp-"))
    try {
      const fixture = await buildV3SmokeInputs({ outRoot: tmp, rounds: 1, gamesPerOpponentPerRound: 8, caps: { games: 1000, tokens: 1000000, calls: 100 } })
      const profiles = ["v3_baseline", "v3_prompt_fix", "v3_default_opener", "v3_staged_independent_single"] as const
      const manifests = profiles.map((profile, idx) => `${profile}.json`)
      for (const [idx, profile] of profiles.entries()) {
        const cfg = {
          ...fixture.config,
          arm: "v3-mental",
          runId: `abl-${idx}`,
          outDir: `out/${profile}`,
          comparisonGroup: "abl-grp",
          strategyConfig: { profile, quickGamesPerOpponent: 4, clusterBySeed: true, recordGeneralControl: true },
        }
        await writeFile(join(fixture.dir, manifests[idx]!), JSON.stringify(cfg))
      }
      await writeFile(join(fixture.dir, "ablation.json"), JSON.stringify({ schema: "v3-strategy-ablation/1", manifests }))
      const shas = new Set<string>()
      for (const file of manifests) {
        const res = await evolveV3({ workspaceRoot: fixture.dir, configPath: join(fixture.dir, file), comparisonManifest: join(fixture.dir, "ablation.json"), execute: false })
        expect(res.executed).toBe(false)
        shas.add(res.preflight!.comparisonSha256!)
      }
      expect(shas.size).toBe(1)
    } finally { await rm(tmp, { recursive: true, force: true }) }
  })
  it("supports --trace-signatures full|lean without breaking comparison configId", async () => {
    const flags = ["--config", "fixture.json", "--workspace-root", "."]
    expect(parseV3EvolutionArgs(flags).traceSignatures).toBeUndefined()
    expect(parseV3EvolutionArgs([...flags, "--trace-signatures", "lean"]).traceSignatures).toBe("lean")
    expect(parseV3EvolutionArgs([...flags, "--trace-signatures", "full"]).traceSignatures).toBe("full")
    expect(() => parseV3EvolutionArgs([...flags, "--trace-signatures", "compact"])).toThrow(/usage:/)
    expect(() => parseV3EvolutionArgs([...flags, "--trace-signatures", "lean", "--trace-signatures", "full"])).toThrow(/usage:/)

    const tmp = await mkdtemp(join(tmpdir(), "v3-cli-lean-"))
    try {
      const fixture = await buildV3SmokeInputs({ outRoot: tmp, rounds: 1, gamesPerOpponentPerRound: 32, caps: { games: 10000, tokens: 10000000, calls: 1000 } })
      const arms = ["v3-mental", "v3-tool", "v3-me-mental", "v3-me-tool"] as const
      const configs = arms.map((arm, i) => ({
        ...fixture.config,
        runId: `lean-cmp-${i}`,
        outDir: `outputs/${arm}`,
        arm,
        comparisonGroup: "lean-cmp",
        ...(i >= 2 ? { population: { n0: 4, k: 3, npop: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 } } : {}),
      }))
      const manifests = arms.map((arm) => `${arm}.json`)
      for (const [i, file] of manifests.entries()) {
        await writeFile(join(fixture.dir, file), JSON.stringify(configs[i]))
      }
      await writeFile(join(fixture.dir, "group.json"), JSON.stringify({ schema: "v3-comparison/1", manifests }))

      const basePreflight = await evolveV3({
        configPath: join(fixture.dir, manifests[0]!),
        workspaceRoot: fixture.dir,
        execute: false,
        comparisonManifest: join(fixture.dir, "group.json"),
      })
      const leanOverridePreflight = await evolveV3({
        configPath: join(fixture.dir, manifests[0]!),
        workspaceRoot: fixture.dir,
        execute: false,
        comparisonManifest: join(fixture.dir, "group.json"),
        traceSignatures: "lean",
      })
      expect(basePreflight.preflight?.traceSignatures).toBe("full")
      expect(leanOverridePreflight.preflight?.traceSignatures).toBe("lean")
      // CLI 覆写不改动 configId / manifestSha256 / comparisonSha256（兼容 --resume 与比较组冻结清单）
      expect(leanOverridePreflight.preflight?.configId).toBe(basePreflight.preflight?.configId)
      expect(leanOverridePreflight.preflight?.manifestSha256).toBe(basePreflight.preflight?.manifestSha256)
      expect(leanOverridePreflight.preflight?.comparisonSha256).toBe(basePreflight.preflight?.comparisonSha256)

      const configLeanPath = join(fixture.dir, "manifest-lean.json")
      await writeFile(configLeanPath, JSON.stringify({ ...fixture.config, traceSignatures: "lean" }))
      const fromConfig = await evolveV3({ configPath: configLeanPath, workspaceRoot: fixture.dir, execute: false })
      expect(fromConfig.preflight?.traceSignatures).toBe("lean")
      const overriddenFull = await evolveV3({ configPath: configLeanPath, workspaceRoot: fixture.dir, execute: false, traceSignatures: "full" })
      expect(overriddenFull.preflight?.traceSignatures).toBe("full")
    } finally { await rm(tmp, { recursive: true, force: true }) }
  })

  it("supports opt-in --me2-narrow-global-guard without injecting key when omitted", () => {
    const base = ["--config", "fixture.json", "--workspace-root", "."]
    const omitted = parseV3EvolutionArgs(base)
    expect("me2NarrowGlobalGuard" in omitted).toBe(false)
    expect(parseV3EvolutionArgs([...base, "--me2-narrow-global-guard"]).me2NarrowGlobalGuard).toBe(true)
  })

  it("supports opt-in --allow-partial-me2-admission without injecting key when omitted", () => {
    const base = ["--config", "fixture.json", "--workspace-root", "."]
    const omitted = parseV3EvolutionArgs(base)
    expect("allowPartialMe2Admission" in omitted).toBe(false)
    expect(parseV3EvolutionArgs([...base, "--allow-partial-me2-admission"]).allowPartialMe2Admission).toBe(true)
  })

  it("P1-5: allows --v3-telemetry-* with --comparison-manifest and rejects population-only flags on single-line arms", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "v3-cli-p15-"))
    try {
      const fixture = await buildV3SmokeInputs({ outRoot: tmp, rounds: 1, gamesPerOpponentPerRound: 32, caps: { games: 10000, tokens: 10000000, calls: 1000 } })
      const arms = ["v3-mental", "v3-tool", "v3-me-mental", "v3-me-tool"] as const
      const configs = arms.map((arm, i) => ({
        ...fixture.config,
        runId: `p15-cmp-${i}`,
        outDir: `outputs/${arm}`,
        arm,
        comparisonGroup: "p15-cmp",
        ...(i >= 2 ? { population: { n0: 4, k: 3, npop: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 } } : {}),
      }))
      const manifests = arms.map((arm) => `${arm}.json`)
      for (const [i, file] of manifests.entries()) {
        await writeFile(join(fixture.dir, file), JSON.stringify(configs[i]))
      }
      await writeFile(join(fixture.dir, "group.json"), JSON.stringify({ schema: "v3-comparison/1", manifests }))

      const base = await evolveV3({
        configPath: join(fixture.dir, manifests[3]!),
        workspaceRoot: fixture.dir,
        execute: false,
        comparisonManifest: join(fixture.dir, "group.json"),
      })
      const withTelemetry = await evolveV3({
        configPath: join(fixture.dir, manifests[3]!),
        workspaceRoot: fixture.dir,
        execute: false,
        comparisonManifest: join(fixture.dir, "group.json"),
        telemetryTool: true,
        telemetryPush: true,
      })
      expect(withTelemetry.preflight?.configId).toBe(base.preflight?.configId)
      expect(withTelemetry.preflight?.comparisonSha256).toBe(base.preflight?.comparisonSha256)
      expect(withTelemetry.preflight).toMatchObject({ telemetryTool: true, telemetryPush: true })

      const mentalBase = await evolveV3({
        configPath: join(fixture.dir, manifests[2]!),
        workspaceRoot: fixture.dir,
        execute: false,
        comparisonManifest: join(fixture.dir, "group.json"),
      })
      const mentalPush = await evolveV3({
        configPath: join(fixture.dir, manifests[2]!),
        workspaceRoot: fixture.dir,
        execute: false,
        comparisonManifest: join(fixture.dir, "group.json"),
        telemetryPush: true,
        allowPartialMe2Admission: true,
      })
      expect(mentalPush.preflight?.configId).toBe(mentalBase.preflight?.configId)
      expect(mentalPush.preflight?.comparisonSha256).toBe(mentalBase.preflight?.comparisonSha256)
      expect(mentalPush.preflight).toMatchObject({ telemetryPush: true, allowPartialMe2Admission: true })

      for (const opt of [
        { strictPlanValidation: true },
        { stratifiedDiversity: true },
        { includeMechanismTelemetry: true },
        { me2NarrowGlobalGuard: true },
        { allowPartialMe2Admission: true },
      ]) {
        await expect(evolveV3({
          configPath: join(fixture.dir, manifests[0]!),
          workspaceRoot: fixture.dir,
          execute: false,
          comparisonManifest: join(fixture.dir, "group.json"),
          ...opt,
        })).rejects.toThrow(/only supported for population arms/)
      }
    } finally { await rm(tmp, { recursive: true, force: true }) }
  })
})
