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
 * cf-claim 装配层单测（`cli/cf-claim-io.ts`）：`at` 解析口径 + 真实 run 目录的决策点定位。
 *
 * 用仓内既有 markers run 目录（只读）验证：`<game>#<seq>` 能解析出完整状态与逐局 side；
 * 坏 seq / 未知 label / 无 `#` 一律 null（⇒ cf-claim 记 no-target，不猜状态）。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import { createCfClaimContext } from "./cf-claim-io.js"
import { evaluateCounterfactualClaim } from "../cf-claim.js"

const RUN_DIR = join(process.cwd(), "packages/gi-agent/output/decision-discipline-markers-ab-20260917/battles/d1-mon-t0-d7-a")

function firstActionSeq(): number {
  const trace = JSON.parse(readFileSync(join(RUN_DIR, "game-0001", "plan_trace.json"), "utf-8")) as {
    entries: Array<{ seq: number; method: string }>
  }
  const entry = trace.entries.find((item) => item.method === "action")
  if (entry === undefined) throw new Error("fixture 没有 action 条目")
  return entry.seq
}

function contextOf(side: 0 | 1 = 0) {
  return createCfClaimContext({
    groups: [{ label: "", dir: RUN_DIR }],
    side,
    gameData: getData(CURRENT_VERSION),
  })
}

describe("createCfClaimContext（at 解析 + 真实底座定位）", () => {
  it("合法 <game>#<seq> ⇒ 解析出完整状态与逐局 side", async () => {
    const ctx = contextOf()
    const seq = firstActionSeq()
    const point = await ctx.resolvePoint("game-0001#" + String(seq))
    expect(point).not.toBeNull()
    expect(point!.state).toBeDefined()
    expect([0, 1]).toContain(point!.side)
  }, 120000)

  it("坏 seq / 未知 label / 缺 # / 不存在的局 ⇒ null（no-target 路径，不猜状态）", async () => {
    const ctx = contextOf()
    for (const at of ["game-0001#99999", "nope/game-0001#1", "bad", "game-missing#1", "#5"]) {
      expect(await ctx.resolvePoint(at)).toBeNull()
    }
  }, 120000)

  it("装配后的上下文能驱动真实裁决：不存在的干预动作 ⇒ no-target（不是 unparsable）", async () => {
    const ctx = contextOf()
    const seq = firstActionSeq()
    const result = await evaluateCounterfactualClaim({
      at: "game-0001#" + String(seq),
      intervention: { type: "action", actionCase: "playCard", definitionId: 999999 },
      prediction: { oppHpDelta: -1 },
    }, ctx)
    expect(result.status).toBe("no-target")
  }, 120000)
})
