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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * B4 单测：三组分离（正常 final / turn-cap / 近退化）、近退化判据、留存与代次锚点。
 */

import { describe, expect, it } from "vitest"
import { groupHarnessSidecarsOf, harnessGroupOf, HARNESS_GROUPS } from "./harness-grouping.js"
import { assessArtifactQuality } from "./artifact-quality.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"

function planOf(over: Record<string, unknown> = {}) {
  return {
    version: "GamePlanV1",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-11-09T00:00:00.000Z",
    author: "m",
    opening: { chooseActive: [{ characterDefId: 1 }] },
    rules: [
      { priority: 10, when: [{ field: "self.hp", op: ">=", value: 1 }], then: { action_case: "useSkill" }, reason: "r" },
      { priority: 20, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "playCard" }, reason: "r" },
    ],
    fallback: { policy: "declare_end" },
    budget: { perTurn: [{ diceMax: 3 }] },
    ...over,
  } as unknown as AnyGamePlanV1V2
}

describe("harnessGroupOf（三组分离）", () => {
  it("final + 无质量判定（旧 sidecar）⇒ normal-final；turn_cap ⇒ turncap-salvage；failed ⇒ failed", () => {
    expect(harnessGroupOf({ terminatedBy: "final" })).toBe("normal-final")
    expect(harnessGroupOf({ terminatedBy: "turn_cap_draft" })).toBe("turncap-salvage")
    expect(harnessGroupOf({ terminatedBy: "failed" })).toBe("failed")
  })

  it("final 但 artifactQuality.status 为 near-degenerate ⇒ 单列（不进正常 final）", () => {
    const quality = assessArtifactQuality({
      plan: planOf({ rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "r" }] }),
      terminatedBy: "final",
      // 缺省 false ⇒ 只算标志、不放行拒绝；要断言「被拒」必须显式开这个开关
      blockNearDegenerate: true,
    })
    expect(quality.status).toBe("near-degenerate")
    expect(quality.admissible).toBe(false)
    // 关键：terminatedBy 仍是 final，但分组必须把它分出去
    expect(harnessGroupOf({ terminatedBy: "final", artifactQuality: quality })).toBe("near-degenerate")
  })

  it("final 但被其它原因拒（admissible=false 且非近退化）⇒ 落 unknown，不冒充 normal-final", () => {
    const quality = assessArtifactQuality({
      plan: planOf(),
      terminatedBy: "final",
      scopeComplete: false,
    })
    expect(quality.status).toBe("scope-incomplete")
    expect(harnessGroupOf({ terminatedBy: "final", artifactQuality: quality })).toBe("unknown")
  })
})

describe("assessArtifactQuality 的近退化判据（B4）", () => {
  it("只有 1 条规则 ⇒ near-degenerate + admissible=false", () => {
    const quality = assessArtifactQuality({
      plan: planOf({ rules: [{ priority: 1, when: [{ field: "self.hp", op: ">=", value: 1 }], then: { action_case: "useSkill" }, reason: "r" }] }),
      blockNearDegenerate: true,
    })
    expect(quality.nearDegenerate).toBe(true)
    expect(quality.status).toBe("near-degenerate")
    expect(quality.admissible).toBe(false)
    expect(quality.diagnosticOnly).toBe(true)
  })

  it("≥2 条但全部无条件且同一动作 ⇒ near-degenerate", () => {
    const quality = assessArtifactQuality({
      plan: planOf({
        rules: [
          { priority: 1, then: { action_case: "useSkill" }, reason: "a" },
          { priority: 2, then: { action_case: "useSkill" }, reason: "b" },
        ],
      }),
    })
    expect(quality.nearDegenerate).toBe(true)
  })

  it("两条有条件、动作不同 ⇒ 不是近退化（不误伤正常计划）", () => {
    const quality = assessArtifactQuality({ plan: planOf() })
    expect(quality.nearDegenerate).toBe(false)
    expect(quality.status).toBe("final")
    expect(quality.admissible).toBe(true)
  })
})

describe("groupHarnessSidecarsOf（分母口径与代次锚点）", () => {
  it("按代次分桶；无 generation 的旧 sidecar 独立计数，不按目录名猜", () => {
    const report = groupHarnessSidecarsOf([
      { terminatedBy: "final", generation: 4 },
      { terminatedBy: "final", generation: 4 },
      { terminatedBy: "turn_cap_draft", generation: 4 },
      { terminatedBy: "final" }, // 旧 sidecar：无代次
    ])
    expect(report.total).toBe(4)
    // final 共三条：两条带 generation=4、一条旧 sidecar 无代次 ⇒ **都**属 normal-final。
    // 分组只看终止形态；代次缺失只让该份在 byGeneration 里缺位（「未知代次」≠「未知分组」）。
    expect(report.groups["normal-final"]).toBe(3)
    expect(report.groups["turncap-salvage"]).toBe(1)
    expect(report.unknownGeneration).toBe(1)
    expect(report.byGeneration["4"]?.["normal-final"]).toBe(2)
    expect(report.byGeneration["4"]?.["turncap-salvage"]).toBe(1)
    // 无代次那份仍在 normal-final，只是不进任何 byGeneration 桶
    expect(Object.keys(report.byGeneration)).toEqual(["4"])
  })

  it("口径声明必须随数字输出：分母是留存份数、不是跑过的代次；幸存者读数不可反推", () => {
    const report = groupHarnessSidecarsOf([{ terminatedBy: "final", generation: 4 }])
    const text = report.notes.join(" ")
    expect(text).toContain("不可恢复")
    expect(text).toContain("幸存者读数")
    expect(report.notes.length).toBeGreaterThanOrEqual(4)
    expect(HARNESS_GROUPS).toHaveLength(5)
  })
})
