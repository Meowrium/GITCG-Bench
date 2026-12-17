// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { buildV3ActiveLiveInputs } from "./v3-active-live-inputs.js"

describe("v3-active-live-inputs presets", () => {
  it("multigen-crn32：共享七轮种子池、CRN=32、C=48、两臂均 2208 局、缓存三档价格", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-crn32-inputs-"))
    try {
      const built = await buildV3ActiveLiveInputs({
        mode: "comparison", runId: "scheme-b", preset: "multigen-crn32", pricingVerifiedAt: "2026-12-06T00:00:00+08:00", outRoot: root,
      })
      expect(built.configs.map((config) => config.rounds)).toEqual([7, 7, 3, 3])
      for (const config of built.configs) {
        expect(config.crn).toEqual({ gamesPerOpponentPerRound: 32, seedsFromEvidencePool: true })
        expect(config.caps).toEqual({ games: 2304, calls: 180, tokens: 24_000_000 })
        expect(config.authorTurns).toBeUndefined()
        expect(config.fastTurns).toBeUndefined()
        if (config.arm.startsWith("v3-me-")) {
          expect(config.population).toMatchObject({ n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, quickGames: 16, confirmGames: 48 })
        }
      }
      const receipt = JSON.parse(await readFile(join(built.dir, "receipt.json"), "utf8"))
      expect(receipt.costs.map((cost: any) => cost.total)).toEqual([2208, 2208, 2208, 2208])
      const pools = JSON.parse(await readFile(join(built.dir, "seed-pools.json"), "utf8"))
      expect(pools.rotation.map((entry: any) => entry.round)).toEqual([1, 2, 3, 4, 5, 6, 7])
      expect(pools.pools.every((pool: any) => pool.rawSeeds.length >= 24)).toBe(true)
      const authorization = JSON.parse(await readFile(join(built.dir, "authorization.json"), "utf8"))
      expect(authorization.totalMaxCny).toBe(84)
      expect(authorization.pricing).toEqual({ inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 })
      const policy = JSON.parse(await readFile(join(built.dir, "policies/v3-me-tool.json"), "utf8"))
      expect(policy.maxCny).toBe(22)
      expect(policy.pricing["deepseek-flash"].cachedInputCnyPerMillionTokens).toBe(0.04)
      const preregistration = JSON.parse(await readFile(join(built.dir, "preregistration.json"), "utf8"))
      expect(preregistration.analysis).toContain("r0..r7 and g0..g3")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("legacy 单臂仍是一轮且不带缓存价格配置", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-legacy-inputs-"))
    try {
      const built = await buildV3ActiveLiveInputs({ mode: "single", runId: "legacy", outRoot: root })
      expect(built.configs).toHaveLength(1)
      expect(built.configs[0]?.rounds).toBe(1)
      expect(built.configs[0]?.crn.gamesPerOpponentPerRound).toBe(2)
      const policy = JSON.parse(await readFile(join(built.dir, "cost-policy.flash.json"), "utf8"))
      expect(policy.pricing["deepseek-flash"]).toEqual({ inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
