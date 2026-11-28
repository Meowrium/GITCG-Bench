// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import { evolveProducer, type AuthorContext } from "./model-tournament.js"
import type { ResolvedTournament, TournamentConfig } from "./tournament-config.js"
import { loadState, markDone, recordFailure } from "./tournament-state.js"
import {
  keepParentArtifactValid,
  keepParentKeyOf,
  materializeKeepParent,
  parseKeepParentRecovery,
  type KeepParentRecoveryUnit,
} from "./tournament-keep-parent.js"

const deckCode = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const unit: KeepParentRecoveryUnit = { model: "model-a", envLabel: "v4.0", deckIndex: 0, reason: "turn-cap recovery exhausted" }

function planOf(single: boolean): GamePlanV1 {
  const plan: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "",
    parentPlanId: null,
    author: "fixture",
    createdAt: "2026-01-01T00:00:00Z",
    context: {
      deckCode,
      gameVersion: "v4.0.0",
      opponent: single ? { kind: "known_deck", deckCode } : { kind: "unknown_deck" },
    },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: single ? 2 : 1, when: [{ field: "dice.total", op: ">=", value: 0 }], then: { action_case: "declareEnd" }, reason: "fixture" }],
    fallback: { policy: "conservative" },
  }
  plan.planId = computePlanId(plan)
  return plan
}

async function fixture(root: string): Promise<string> {
  const dir = join(root, "portfolios", unit.model, unit.envLabel, String(unit.deckIndex))
  const general = planOf(false)
  const single = planOf(true)
  const manifest = {
    version: "PlanPortfolioV1",
    generalPlan: "plans/general.r0.json",
    singles: [{ opponentDeckCode: deckCode, label: "0", planRef: "plans/single.0.r0.json" }],
    lineage: { generalId: general.planId, singles: { "0": single.planId } },
  }
  await mkdir(join(dir, "plans"), { recursive: true })
  await writeFile(join(dir, "plans/general.r0.json"), JSON.stringify(general))
  await writeFile(join(dir, "plans/single.0.r0.json"), JSON.stringify(single))
  const path = join(dir, "portfolio.r0.json")
  await writeFile(path, JSON.stringify(manifest))
  await loadPortfolioWithValidation(path)
  return path
}

function configOf(root: string): TournamentConfig {
  return {
    models: [{ name: unit.model, baseUrl: "http://127.0.0.1:9/v1", model: unit.model, apiKeyEnv: "UNUSED" }],
    environments: [{ label: unit.envLabel, gameVersion: "v4.0.0", decks: [deckCode] }],
    gamesPerCell: 1,
    rounds: 2,
    evidenceScope: "own-generations",
    seedBase: 7,
    outRoot: root,
    gameArchive: { stateLogSample: 0 },
    schedule: { selfCross: false },
  }
}

describe("keep-parent 受控降级", () => {
  it("从 r0 物化 r1/r2，保留计划字节并记录独立审计，不冒充正常 reflect", async () => {
    const root = await mkdtemp(join(tmpdir(), "keep-parent-artifact-"))
    try {
      const sourceManifest = await fixture(root)
      const portfolioDir = dirname(sourceManifest)
      const r1 = await materializeKeepParent({ portfolioDir, targetRound: 1, unit, approvedAt: "2026-11-28T00:00:00Z", approvedBy: "test" })
      const r2 = await materializeKeepParent({ portfolioDir, targetRound: 2, unit, approvedAt: "2026-11-28T00:00:00Z", approvedBy: "test" })
      expect(r1.normalReflectPassed).toBe(false)
      expect(r2.normalReflectPassed).toBe(false)
      expect(r1.sourcePlans["plans/general.r0.json"]).toBe(r1.targetPlans["plans/general.r1.json"])
      expect(r1.sourcePlans["plans/single.0.r0.json"]).toBe(r1.targetPlans["plans/single.0.r1.json"])
      expect(keepParentArtifactValid(portfolioDir, 1, keepParentKeyOf(unit.model, unit.envLabel, unit.deckIndex, 1))).toBe(true)
      expect(keepParentArtifactValid(portfolioDir, 2, keepParentKeyOf(unit.model, unit.envLabel, unit.deckIndex, 2))).toBe(true)
      const target = JSON.parse(await readFile(join(portfolioDir, "portfolio.r2.json"), "utf8")) as { generalPlan: string; singles: Array<{ planRef: string }> }
      expect(target.generalPlan).toBe("plans/general.r2.json")
      expect(target.singles[0]!.planRef).toBe("plans/single.0.r2.json")
      const { portfolio: loaded } = await loadPortfolioWithValidation(join(portfolioDir, "portfolio.r2.json"))
      const { portfolio: source } = await loadPortfolioWithValidation(sourceManifest)
      expect(loaded.general.planId).toBe(source.general.planId)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("配置校验拒绝未列出的模型和错误配置哈希", () => {
    const root = "/tmp/keep-parent-config"
    const config = configOf(root)
    const env = { label: unit.envLabel, gameVersion: "v4.0.0" as const, decks: [deckCode], deckSummaries: [] } as unknown as ResolvedTournament["envs"][number]
    const valid = parseKeepParentRecovery({
      schema: "recovery-keep-parent/1",
      approvedAt: "2026-11-28T00:00:00Z",
      approvedBy: "test",
      sourceRound: 0,
      rounds: [1, 2],
      units: [unit],
      configSha256Before: "abc",
      note: "test",
    }, "abc", config, [env])
    expect(valid.errors).toEqual([])
    const invalid = parseKeepParentRecovery({
      schema: "recovery-keep-parent/1",
      approvedAt: "2026-11-28T00:00:00Z",
      approvedBy: "test",
      sourceRound: 0,
      rounds: [1, 2],
      units: [{ ...unit, model: "other" }],
      configSha256Before: "wrong",
      note: "test",
    }, "abc", config, [env])
    expect(invalid.errors.join("\n")).toMatch(/model 不存在/)
    expect(invalid.errors.join("\n")).toMatch(/configSha256Before/)
  })

  it("evolve 只清除活动失败，不增加 state.done，也不读取证据或调用 LLM", async () => {
    const root = await mkdtemp(join(tmpdir(), "keep-parent-evolve-"))
    try {
      const manifestPath = await fixture(root)
      const config = configOf(root)
      const env = { label: unit.envLabel, gameVersion: "v4.0.0" as const, decks: [deckCode], deckSummaries: [] } as unknown as ResolvedTournament["envs"][number]
      const configPath = join(root, "tournament.json")
      const statePath = join(root, "state.json")
      const state = await loadState(statePath, configPath)
      markDone(state, `author|${unit.model}|${unit.envLabel}|manifest|${unit.deckIndex}`)
      const key = keepParentKeyOf(unit.model, unit.envLabel, unit.deckIndex, 1)
      recordFailure(state, key, "evolve", "turncap-salvage")
      const parsed = parseKeepParentRecovery({
        schema: "recovery-keep-parent/1",
        approvedAt: "2026-11-28T00:00:00Z",
        approvedBy: "test",
        sourceRound: 0,
        rounds: [1, 2],
        units: [unit],
        configSha256Before: "abc",
        note: "test",
      }, "abc", config, [env])
      expect(parsed.errors).toEqual([])
      const ctx: AuthorContext = {
        config,
        resolved: { config, envs: [env] },
        configPath,
        giRoot: root,
        outRoot: root,
        benchmarkRoot: root,
        treeBenchRoot: root,
        statePath,
        state,
        roundFilter: 1,
        denseSubset: undefined,
        keepParentRecovery: parsed.recovery,
      }
      let evidenceCalls = 0
      await evolveProducer(ctx, {
        evidence: async () => {
          evidenceCalls++
          return { groups: [], totalGames: 0 }
        },
      })
      expect(evidenceCalls).toBe(0)
      expect(state.done[key]).toBeUndefined()
      expect(state.failures).toEqual([])
      expect(keepParentArtifactValid(dirname(manifestPath), 1, key)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
