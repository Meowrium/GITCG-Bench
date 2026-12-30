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
 * 身份判据单测（P0-3/P2-8 的验收点：拒绝把 armId 当 side0 的 planId）。
 */

import { describe, expect, it } from "vitest"
import {
  armPlansOf,
  checkClaimedPlanIds,
  checkPlanIdentity,
  knownPlanIdsForSide,
  parseArmPath,
  planIdentityOf,
  planSourceOf,
} from "./plan-identity.js"
import {
  ARM_DIR,
  ARM_ID,
  REGISTRY,
  SIDE0_PARENT_ID,
  SIDE0_PLAN_ID,
  SIDE1_PLAN_ID,
  planIdentity,
} from "./fixtures/builders.js"

describe("路径与臂身份", () => {
  it("从 arm-<id> 目录解析臂名，且臂名 = side1 计划 id", () => {
    const p = `${ARM_DIR}/plan.side0.json`
    expect(parseArmPath(p)).toEqual({ armId: ARM_ID, armDir: ARM_DIR })
    expect(ARM_ID).toBe(SIDE1_PLAN_ID)
    expect(ARM_ID).not.toBe(SIDE0_PLAN_ID)
  })

  it("批次来源可检索（去掉 output/ 前缀）", () => {
    expect(planSourceOf(`${ARM_DIR}/plan.side0.json`)).toBe("mixed-batch-drift-t38/arm-c806d796ef42")
    expect(planSourceOf("some/plan.json")).toBe("ad-hoc")
  })
})

describe("checkPlanIdentity", () => {
  it("两侧各自登记的身份通过（side1 只留一条臂名同名的 warning）", () => {
    expect(checkPlanIdentity(planIdentity(0), REGISTRY)).toEqual([])
    const side1 = checkPlanIdentity(planIdentity(1), REGISTRY)
    expect(side1.filter((f) => f.severity === "error")).toEqual([])
    expect(side1.map((f) => f.code)).toEqual(["identity-plan-id-equals-arm-id"])
  })

  it("拒绝把 armId 当成 planId", () => {
    const id = planIdentityOf({
      side: 0,
      path: `${ARM_DIR}/plan.side0.json`,
      planId: ARM_ID,
      parentPlanId: SIDE0_PLAN_ID,
    })
    const codes = checkPlanIdentity(id, REGISTRY).map((f) => f.code)
    expect(codes).toContain("identity-arm-id-as-plan-id")
    expect(codes).toContain("identity-side-plan-mismatch")
  })

  it("拒绝 side0 = c806d796ef42 的错误归属（该 id 是 side1 计划）", () => {
    const id = planIdentityOf({
      side: 0,
      path: `${ARM_DIR}/plan.side0.json`,
      planId: SIDE1_PLAN_ID,
      parentPlanId: SIDE0_PARENT_ID,
    })
    const findings = checkPlanIdentity(id, REGISTRY)
    expect(findings.map((f) => f.code)).toContain("identity-other-side-plan-id")
    const msg = findings.find((f) => f.code === "identity-side-plan-mismatch")?.message ?? ""
    expect(msg).toContain(SIDE0_PLAN_ID)
    expect(msg).toContain("side1 计划")
  })

  it("planId 与登记一致但路径/父 id 不符要报出", () => {
    const id = planIdentityOf({
      side: 0,
      path: `output/other-batch/arm-c806d796ef42/plan.side0.json`,
      planId: SIDE0_PLAN_ID,
      parentPlanId: "deadbeefdead",
    })
    const codes = checkPlanIdentity(id, REGISTRY).map((f) => f.code)
    expect(codes).toContain("identity-plan-path-mismatch")
    expect(codes).toContain("identity-parent-mismatch")
  })

  it("未登记的臂只给 warning，不假装通过", () => {
    const other = armPlansOf(
      "output/another-batch/arm-aaaaaaaaaaaa",
      { planId: "111111111111", parentPlanId: null, deckCode: null, declaredOpponent: null },
      { planId: "222222222222", parentPlanId: null, deckCode: null, declaredOpponent: null },
    )
    const id = planIdentityOf({
      side: 0,
      path: `${ARM_DIR}/plan.side0.json`,
      planId: SIDE0_PLAN_ID,
      parentPlanId: SIDE0_PARENT_ID,
    })
    const findings = checkPlanIdentity(id, [other])
    expect(findings.map((f) => f.code)).toContain("identity-arm-unregistered")
    expect(findings.every((f) => f.code === "identity-arm-unregistered" ? f.severity === "warning" : true)).toBe(true)
  })
})

describe("checkClaimedPlanIds（自由文本错误归属）", () => {
  it("『p0 侧驱动为离线计划 c806d796ef42』在 side 0 记录里报错", () => {
    const text = "p0 侧驱动为离线计划 c806d796ef42 的影子命中（部分拍 FALLBACK）"
    const findings = checkClaimedPlanIds(text, 0, REGISTRY)
    expect(findings.map((f) => f.code)).toContain("identity-side-claimed-other-plan")
    expect(findings[0].message).toContain("臂名（armId）")
  })

  it("同一句话在 side 1 语境下不报错（那是它自己的 planId）", () => {
    expect(checkClaimedPlanIds("侧计划 c806d796ef42", 1, REGISTRY)).toEqual([])
  })

  it("side 0 说自己的 planId 是 2e9c81967922 通过", () => {
    expect(checkClaimedPlanIds("p0 计划 = 2e9c81967922", 0, REGISTRY)).toEqual([])
  })

  it("每侧合法 planId 清单来自登记表", () => {
    expect(knownPlanIdsForSide(REGISTRY, 0)).toEqual([SIDE0_PLAN_ID])
    expect(knownPlanIdsForSide(REGISTRY, 1)).toEqual([SIDE1_PLAN_ID])
  })
})
