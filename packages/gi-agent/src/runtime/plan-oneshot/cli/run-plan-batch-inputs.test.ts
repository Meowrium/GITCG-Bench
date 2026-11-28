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
 * plan:batch 装载路径的接口验证（R6）：`main()` 与测试共用
 * `loadPlanBatchRunInputs`，因此这里证明的是 **CLI 真的装载出** General +
 * ResolvedPortfolio（而不是只把 opponent.portfolio 当成配置字符串解析）。
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Version } from "@gi-tcg/core"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { computePlanId } from "../validate.js"
import { loadPlanBatchRunInputs, resolveSymmetricPortfolioVersion } from "./run-plan-batch.js"

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf-8")
}

interface Fixture {
  root: string
  general: GamePlanV1
  single: GamePlanV1
  deckOpp: string
  mainPortfolio: string
  opponentPortfolio: string
  singlePath: string
}

async function writePortfolio(dir: string, generalPlan: string, singles: Array<{ opponentDeckCode: string; label: string; planRef: string }>): Promise<string> {
  const path = join(dir, "portfolio.r0.json")
  await writeJson(path, { version: "PlanPortfolioV1", generalPlan, singles })
  return path
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "plan-batch-inputs-"))
  const example = JSON.parse(await readFile("examples/plans/example-plan.json", "utf-8")) as GamePlanV1
  const general: GamePlanV1 = { ...example, context: { ...example.context, opponent: { kind: "unknown_deck" } } }
  general.planId = computePlanId(general)
  const single: GamePlanV1 = { ...example }
  single.planId = computePlanId(single)
  const deckOpp = single.context.opponent.kind === "known_deck" ? single.context.opponent.deckCode : ""
  for (const side of ["main", "opponent"]) {
    await writeJson(join(root, side, "plans", "general.r0.json"), general)
    await writeJson(join(root, side, "plans", "single.0.r0.json"), single)
  }
  const mainPortfolio = await writePortfolio(join(root, "main"), "plans/general.r0.json", [
    { opponentDeckCode: deckOpp, label: "0", planRef: "plans/single.0.r0.json" },
  ])
  const opponentPortfolio = await writePortfolio(join(root, "opponent"), "plans/general.r0.json", [
    { opponentDeckCode: deckOpp, label: "0", planRef: "plans/single.0.r0.json" },
  ])
  return {
    root,
    general,
    single,
    deckOpp,
    mainPortfolio,
    opponentPortfolio,
    singlePath: join(root, "main", "plans", "single.0.r0.json"),
  }
}

function baseConfig(f: Fixture, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    games: 2,
    seedBase: 100,
    outDir: join(f.root, "run"),
    gameVersion: "v6.3.0",
    ...extra,
  }
}

describe("plan:batch opponent.portfolio 装载", () => {
  it("opponent.portfolio 装载为 General + ResolvedPortfolio（两侧对称）", async () => {
    const f = await fixture()
    try {
      const configPath = join(f.root, "batch.json")
      await writeJson(configPath, baseConfig(f, {
        portfolio: f.mainPortfolio,
        opponent: { type: "plan", portfolio: f.opponentPortfolio },
        opponentDeckCode: f.deckOpp,
      }))
      const inputs = await loadPlanBatchRunInputs({ configPath, force: false, allowOpponentMismatch: false })

      // 主侧 portfolio：General 就是执行计划
      expect(inputs.portfolio?.portfolioId).toHaveLength(12)
      expect(inputs.plan.planId).toBe(f.general.planId)
      expect(inputs.planFilePath).toBeUndefined()

      // 对手侧：配置里的 portfolio 路径真的被解析成 General + ResolvedPortfolio
      expect(inputs.opponent.type).toBe("plan")
      if (inputs.opponent.type !== "plan") throw new Error("unreachable")
      expect(inputs.opponent.plan.planId).toBe(f.general.planId)
      expect(inputs.opponent.portfolio).toBeDefined()
      expect(inputs.opponent.portfolio?.portfolioId).toHaveLength(12)
      expect(inputs.opponent.portfolio?.portfolioId).toBe(inputs.portfolio?.portfolioId)
      expect(inputs.opponent.portfolio?.manifest.version).toBe("PlanPortfolioV1")
      expect(inputs.opponent.portfolio?.manifest.generalPlan).toBe("plans/general.r0.json")
      expect(inputs.opponent.portfolio?.singles).toHaveLength(1)
      expect(inputs.opponent.portfolio?.singles[0]?.planId).toBe(f.single.planId)
      expect(inputs.opponent.portfolio?.singles[0]?.plan.planId).toBe(f.single.planId)
      expect(Array.isArray(inputs.opponent.portfolio?.general.rules)).toBe(true)

      expect(inputs.opponentDeckCode).toBe(f.deckOpp)
      expect(inputs.gameVersion).toBe("v6.3.0")
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  })

  it("opponentDeckCode 缺省时由对手 General 的 context.deckCode 推导", async () => {
    const f = await fixture()
    try {
      const configPath = join(f.root, "batch.json")
      await writeJson(configPath, baseConfig(f, {
        portfolio: f.mainPortfolio,
        opponent: { type: "plan", portfolio: f.opponentPortfolio },
      }))
      const inputs = await loadPlanBatchRunInputs({ configPath, force: false, allowOpponentMismatch: false })
      expect(inputs.opponentDeckCode).toBe(f.general.context.deckCode)
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  })

  it("opponent.planFile 旧单树兼容路径仍可用（不产生 portfolio）", async () => {
    const f = await fixture()
    try {
      const configPath = join(f.root, "batch-legacy.json")
      await writeJson(configPath, baseConfig(f, {
        planFile: f.singlePath,
        opponent: { type: "plan", planFile: f.singlePath },
        opponentDeckCode: f.deckOpp,
      }))
      const inputs = await loadPlanBatchRunInputs({ configPath, force: false, allowOpponentMismatch: false })
      expect(inputs.portfolio).toBeUndefined()
      expect(inputs.planFilePath).toBe(f.singlePath)
      expect(inputs.plan.planId).toBe(f.single.planId)
      expect(inputs.opponent.type).toBe("plan")
      if (inputs.opponent.type !== "plan") throw new Error("unreachable")
      expect(inputs.opponent.plan.planId).toBe(f.single.planId)
      expect(inputs.opponent.portfolio).toBeUndefined()
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  })

  it("planFile 与 portfolio 互斥（主侧与对手侧都 fail-fast）", async () => {
    const f = await fixture()
    try {
      const bothMain = join(f.root, "batch-both-main.json")
      await writeJson(bothMain, baseConfig(f, {
        planFile: f.singlePath,
        portfolio: f.mainPortfolio,
        opponent: { type: "baseline" },
      }))
      await expect(loadPlanBatchRunInputs({ configPath: bothMain, force: false, allowOpponentMismatch: false }))
        .rejects.toThrow(/互斥/)

      const bothOpponent = join(f.root, "batch-both-opponent.json")
      await writeJson(bothOpponent, baseConfig(f, {
        portfolio: f.mainPortfolio,
        opponent: { type: "plan", planFile: f.singlePath, portfolio: f.opponentPortfolio },
      }))
      await expect(loadPlanBatchRunInputs({ configPath: bothOpponent, force: false, allowOpponentMismatch: false }))
        .rejects.toThrow(/互斥/)
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  })

  it("两侧 portfolio 的共同版本冲突 fail-fast，force 放行降级 warning", () => {
    const same = resolveSymmetricPortfolioVersion({ planSide: "v6.3.0" as Version, opponentSide: "v6.3.0" as Version, force: false })
    expect(same.version).toBe("v6.3.0")
    expect(same.warnings).toEqual([])
    const oneSide = resolveSymmetricPortfolioVersion({ planSide: undefined, opponentSide: "v6.3.0" as Version, force: false })
    expect(oneSide.version).toBe("v6.3.0")
    expect(() => resolveSymmetricPortfolioVersion({ planSide: "v6.3.0" as Version, opponentSide: "v4.8.0" as Version, force: false }))
      .toThrow(/不一致/)
    const forced = resolveSymmetricPortfolioVersion({ planSide: "v6.3.0" as Version, opponentSide: "v4.8.0" as Version, force: true })
    expect(forced.version).toBe("v6.3.0")
    expect(forced.warnings).toHaveLength(1)
  })
})
