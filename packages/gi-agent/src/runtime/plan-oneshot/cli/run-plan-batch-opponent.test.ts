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

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { computePlanId } from "../validate.js"
import { loadPlanBatchOpponent } from "./run-plan-batch-opponent.js"

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}
`, "utf-8")
}

describe("plan:batch opponent portfolio 装载", () => {
  it("opponent.portfolio 返回 General 与分层 portfolio，planFile 仍兼容", async () => {
    const root = await mkdtemp(join(tmpdir(), "batch-opponent-portfolio-"))
    try {
      const example = JSON.parse(await readFile("examples/plans/example-plan.json", "utf-8")) as GamePlanV1
      const general = { ...example, context: { ...example.context, opponent: { kind: "unknown_deck" } } } as GamePlanV1
      general.planId = computePlanId(general)
      const single = { ...example }
      single.planId = computePlanId(single)
      const opponentDeckCode = single.context.opponent.kind === "known_deck" ? single.context.opponent.deckCode : ""
      await writeJson(join(root, "plans", "general.r0.json"), general)
      await writeJson(join(root, "plans", "single.0.r0.json"), single)
      const portfolioPath = join(root, "portfolio.r0.json")
      await writeJson(portfolioPath, {
        version: "PlanPortfolioV1",
        generalPlan: "plans/general.r0.json",
        singles: [{ opponentDeckCode, label: "0", planRef: "plans/single.0.r0.json" }],
      })
      const loaded = await loadPlanBatchOpponent({ type: "plan", portfolio: portfolioPath })
      expect(loaded.opponent.type).toBe("plan")
      if (loaded.opponent.type !== "plan") throw new Error("unreachable")
      expect(loaded.opponent.plan.planId).toBe(general.planId)
      expect(loaded.opponent.portfolio?.portfolioId).toHaveLength(12)
      expect(loaded.opponent.portfolio?.singles[0]?.planId).toBe(single.planId)

      const singlePath = join(root, "single.json")
      await writeJson(singlePath, single)
      const legacy = await loadPlanBatchOpponent({ type: "plan", planFile: singlePath })
      expect(legacy.opponent.type).toBe("plan")
      if (legacy.opponent.type !== "plan") throw new Error("unreachable")
      expect(legacy.opponent.plan.planId).toBe(single.planId)
      expect(legacy.opponent.portfolio).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
