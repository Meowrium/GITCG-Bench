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
 * **patch 断言端到端注入**（打分：reflect 层的 cf 回注与计数，不是只看合并点类型）。
 *
 * 仓库约束：`run-plan-reflect.ts` 顶层 `await main()`，不可 import（既有接线测试先例见
 * run-plan-reflect-wiring.test.ts）。因此端到端证据分两半：
 * 1. **行为侧**：`cfClaimPatchSuffixOf` 是 reflect 合并处唯一调用的装配边界——这里用真实
 *    run 目录 + 真实引擎注入一条**带 counterfactualClaim 的 patch**，断言回注后缀与读数
 *    （hit 路径）+ 四态计数非零；再注一条不存在的干预，断言 no-target 计数。
 * 2. **接线侧**：源码级断言 reflect 的两个合并点确实调用了该函数、并把 evals 汇总进
 *    HarnessStats.counters（否则行为侧再绿也证明不了"环路里真的走到"）。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import { cfClaimCountersOf } from "../cf-claim.js"
import { cfClaimPatchSuffixOf, createCfClaimContext } from "./cf-claim-io.js"
import { simulateCounterfactual, type CfEngine } from "../cf-simulate.js"
import { describeCfAction } from "../cf-probe.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const RUN_DIR = join(HERE, "../../../../output/decision-discipline-markers-ab-20260917/battles/d1-mon-t0-d7-a")
const GROUPS = [{ label: "", dir: RUN_DIR }]

function firstActionSeq(): number {
  const trace = JSON.parse(readFileSync(join(RUN_DIR, "game-0001", "plan_trace.json"), "utf-8")) as {
    entries: Array<{ seq: number; method: string }>
  }
  const entry = trace.entries.find((item) => item.method === "action")
  if (entry === undefined) throw new Error("fixture 没有 action 条目")
  return entry.seq
}

describe("patch 断言注入：回注 + 计数（真实 run 目录 + 真实引擎）", () => {
  it("带 counterfactualClaim 的 patch ⇒ 后缀含回注行，且 cf 计数非零（hit 路径）", async () => {
    const gameData = getData(CURRENT_VERSION)
    const seq = firstActionSeq()
    const at = "game-0001#" + String(seq)
    // 用真实裁决上下文取该点的候选，再拿真值构造一条必然命中的断言
    const ctx = createCfClaimContext({ groups: GROUPS, side: 0, gameData })
    const point = await ctx.resolvePoint(at)
    expect(point).not.toBeNull()
    const engine: CfEngine = ctx.engine
    const actions = await engine.legalActions(point!.state)
    const candidate = actions.find((action) => action.type !== "declareEnd")!
    const described = describeCfAction(candidate)
    const truth = await simulateCounterfactual(
      { entry: { seq }, state: point!.state, side: point!.side },
      { kind: "actionDescription", action: described.description },
      engine,
    )
    expect(truth.feasible).toBe(true)
    const deltas = truth.deltas!

    const result = await cfClaimPatchSuffixOf({
      // **patch 形态**：一条 patch 命令对象里的可选键
      claim: {
        at,
        intervention: {
          type: "action",
          actionCase: described.description.type,
          definitionId: described.description.definitionId,
        },
        prediction: {
          oppHpDelta: deltas.oppHpDelta,
          selfHpDelta: deltas.selfHpDelta,
          boardDelta: deltas.boardDelta,
          killsActive: deltas.killsActive,
        },
      },
      groups: GROUPS,
      side: point!.side,
      loadGameData: async () => gameData,
    })

    expect(result.evaluation).toBeDefined()
    expect(result.evaluation!.status).toBe("hit")
    expect(result.suffix).toContain("counterfactual claims (1)")
    expect(result.suffix).toContain("1 hit / 0 miss / 0 no-target / 0 unparsable")
    // counters：非零且四态之和 = 1
    const counters = cfClaimCountersOf([result.evaluation!])
    expect(counters.cfClaims).toBe(1)
    expect(counters.cfHit).toBe(1)
    expect(counters.cfClaims)
      .toBe(counters.cfHit + counters.cfMiss + counters.cfNoTarget + counters.cfUnparsable)
  }, 180000)

  it("无断言 / 不存在的干预 ⇒ 空后缀 / no-target 计数（不阻断、不伪造）", async () => {
    const gameData = getData(CURRENT_VERSION)
    const empty = await cfClaimPatchSuffixOf({ claim: undefined, groups: GROUPS, side: 0, loadGameData: async () => gameData })
    expect(empty.suffix).toBe("")
    expect(empty.evaluation).toBeUndefined()

    const noTarget = await cfClaimPatchSuffixOf({
      claim: {
        at: "game-0001#" + String(firstActionSeq()),
        intervention: { type: "action", actionCase: "playCard", definitionId: 999999 },
        prediction: { oppHpDelta: -1 },
      },
      groups: GROUPS,
      side: 0,
      loadGameData: async () => gameData,
    })
    expect(noTarget.evaluation!.status).toBe("no-target")
    expect(noTarget.suffix).toContain("0 hit / 0 miss / 1 no-target / 0 unparsable")
    expect(cfClaimCountersOf([noTarget.evaluation!]).cfNoTarget).toBe(1)
  }, 180000)
})

describe("接线：reflect 两个合并点都调用该边界，且 counters 由它汇总（源码级）", () => {
  const SRC = readFileSync(join(HERE, "run-plan-reflect.ts"), "utf-8")

  it("portfolio 与非 portfolio 两处合并点都追加 cf 回注后缀", () => {
    const calls = SRC.split("await cfClaimNoteSuffixOf(parsed.cmd.counterfactualClaim)").length - 1
    expect(calls).toBe(2)
  })

  it("run 结束把 cfClaimCountersOf(cfClaimEvals) 写进 HarnessStats.counters", () => {
    expect(SRC).toContain("cfClaimEvals.push(result.evaluation)")
    expect(SRC).toContain("...cfClaimCountersOf(cfClaimEvals)")
    expect(SRC).toContain("outcome.stats.counters = { ...outcome.stats.counters")
  })
})
