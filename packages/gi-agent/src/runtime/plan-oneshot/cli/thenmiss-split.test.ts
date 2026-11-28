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
 * thenMiss 三分读数换算 + 零命中分桶的单测（2026-09-13 实验修正；
 * 判据本身在 action-match.ts classifyThenMissKind，口径在
 * docs/oracle-free-harness-metrics.md §3.2/§3.3/§5.4）。
 */

import { describe, expect, it } from "vitest"
import { splitThenMiss, zeroHitBuckets } from "./thenmiss-split.js"

describe("splitThenMiss（perRuleThenMiss × availability × preview-filtered）", () => {
  it("逐键 constraint = 总量 − availability − preview-filtered；只保留 > 0 的 constraint 键", () => {
    const split = splitThenMiss(
      { "global:2": 10, "global:3": 4, "global:4": 7 },
      { "global:2": 9, "global:3": 4 },
      { "global:2": 1, "global:4": 2 },
    )
    expect(split.total).toBe(21)
    expect(split.availabilityTotal).toBe(13)
    expect(split.previewFilteredTotal).toBe(3)
    expect(split.constraintTotal).toBe(5)
    expect(split.constraintByRule).toEqual({ "global:4": 5 })
    expect(split.availabilityByRule).toEqual({ "global:2": 9, "global:3": 4 })
    expect(split.previewFilteredByRule).toEqual({ "global:2": 1, "global:4": 2 })
  })

  it("旧产物（缺 availability / preview-filtered 字段）：两子集计 0，constraint 回落旧口径 = 全部 thenMiss", () => {
    const split = splitThenMiss({ "global:5": 12 }, undefined)
    expect(split.availabilityTotal).toBe(0)
    expect(split.previewFilteredTotal).toBe(0)
    expect(split.previewFilteredByRule).toEqual({})
    expect(split.constraintByRule).toEqual({ "global:5": 12 })
    expect(split.constraintTotal).toBe(12)
    expect(split.source).toBe("missing")
  })

  it("两个关键子集都是真实空映射时来源为 summary，不得误报字段缺失", () => {
    const split = splitThenMiss({ "global:5": 0 }, {}, {})
    expect(split.source).toBe("summary")
    expect(split.availabilityByRule).toEqual({})
    expect(split.previewFilteredByRule).toEqual({})
  })

  it("preview-filtered（kills/damage_min 落空）从 constraint 中吸收，不再算死规则信号", () => {
    // 对账形态：global:1 = kills:true 的宽规则，全部落空都是 preview 过滤
    const split = splitThenMiss({ "global:1": 482 }, {}, { "global:1": 482 })
    expect(split.constraintByRule).toEqual({})
    expect(split.constraintTotal).toBe(0)
    expect(split.previewFilteredTotal).toBe(482)
  })

  it("异常产物（availability + preview-filtered > 总量）不产生负数 constraint（D-10：总量同样钳 0）", () => {
    const split = splitThenMiss({ "global:6": 1 }, { "global:6": 3 }, { "global:6": 2 })
    expect(split.constraintByRule).toEqual({})
    // D-10：未钳制会得到 1-3-2 = -4（负的"死规则计数"），与逐键 constraintByRule 口径不一致
    expect(split.constraintTotal).toBe(0)
    expect(split.total).toBe(1)
  })

  it("空输入：全 0、空映射", () => {
    const split = splitThenMiss(undefined, undefined)
    expect(split).toMatchObject({
      total: 0,
      availabilityTotal: 0,
      previewFilteredTotal: 0,
      constraintTotal: 0,
      constraintByRule: {},
      previewFilteredByRule: {},
    })
  })
})

describe("zeroHitBuckets（零命中告警口径：constraint 才是死规则）", () => {
  const split = splitThenMiss(
    { "global:1": 30, "global:2": 5, "global:3": 8 },
    { "global:1": 30, "global:2": 5 },
  )
  const hits = { "global:1": 0, "global:2": 0, "global:3": 0, "global:4": 3, "global:5": 0 }

  it("deadByConstraint：perRuleHits=0 且 constraint>0（按 constraint 降序）", () => {
    const buckets = zeroHitBuckets(["global:1", "global:2", "global:3", "global:4", "global:5"], hits, split)
    // global:1 全 availability → 良性；global:2 全 availability → 良性；global:3 全 constraint → 死规则
    expect(buckets.deadByConstraint).toEqual([{ ref: "global:3", constraint: 8 }])
  })

  it("benignZeroHit：只吃 availability 的零命中规则（不告警、不当作缺陷）", () => {
    const buckets = zeroHitBuckets(["global:1", "global:2", "global:3", "global:4", "global:5"], hits, split)
    expect(buckets.benignZeroHit).toEqual(["global:1", "global:2"])
  })

  it("benignZeroHit：只吃 preview-filtered 的零命中规则同样良性（2026-09-13 第三类）", () => {
    const previewSplit = splitThenMiss({ "global:7": 90 }, {}, { "global:7": 90 })
    const buckets = zeroHitBuckets(["global:7"], { "global:7": 0 }, previewSplit)
    expect(buckets.benignZeroHit).toEqual(["global:7"])
    expect(buckets.deadByConstraint).toEqual([])
    expect(buckets.neverMatched).toEqual([])
  })

  it("neverMatched：零命中且无任何 thenMiss 记录（when 从未为真）", () => {
    const buckets = zeroHitBuckets(["global:1", "global:2", "global:3", "global:4", "global:5"], hits, split)
    expect(buckets.neverMatched).toEqual(["global:5"])
    // global:4 有命中 → 不进任何桶
    expect([...buckets.neverMatched, ...buckets.benignZeroHit, ...buckets.deadByConstraint.map((b) => b.ref)]).not.toContain("global:4")
  })

  it("混类规则（同一键既有 availability 又有 constraint）按 constraint 计入死规则桶", () => {
    const mixed = splitThenMiss({ "global:9": 10 }, { "global:9": 4 })
    const buckets = zeroHitBuckets(["global:9"], { "global:9": 0 }, mixed)
    expect(buckets.deadByConstraint).toEqual([{ ref: "global:9", constraint: 6 }])
    expect(buckets.benignZeroHit).toEqual([])
  })
})

/**
 * M1（2026-09-21）：零命中且无 thenMiss 的规则分两种成因——`when` 从未为真（真不可达）
 * vs `when` 为真但每次都被更早规则截胡（执行期扫描在首条 then 命中处 return ⇒ 永远不
 * 进 perRuleThenMiss）。判据 = 消费侧离线静态回放出的 whenTrueRefs（plan-replay.ts 的
 * replayWhenTrueRefs）；缺省不传 ⇒ 全部回落 neverMatched（旧口径逐字节兼容）。
 */
describe("zeroHitBuckets × shadowedZeroHit（M1 遮蔽桶）", () => {
  // global:1 全 availability（良性）、global:3 有 constraint（死规则）、
  // global:5 = 零命中无 thenMiss（成因待定）、global:4 有命中
  const split = splitThenMiss({ "global:1": 30, "global:3": 8 }, { "global:1": 30 })
  const hits = { "global:1": 0, "global:3": 0, "global:4": 3, "global:5": 0, "global:6": 0 }
  const refs = ["global:1", "global:3", "global:4", "global:5", "global:6"]

  it("whenTrueRefs 命中 ⇒ 进 shadowedZeroHit，不再进 neverMatched", () => {
    const buckets = zeroHitBuckets(refs, hits, split, { whenTrueRefs: new Set(["global:6"]) })
    expect(buckets.shadowedZeroHit).toEqual(["global:6"])
    expect(buckets.neverMatched).toEqual(["global:5"])
    expect(buckets.deadByConstraint).toEqual([{ ref: "global:3", constraint: 8 }])
    expect(buckets.benignZeroHit).toEqual(["global:1"])
  })

  it("缺省（旧 trace / 无回放语料）⇒ shadowedZeroHit 恒空、语义与改动前逐字节一致", () => {
    const noOpts = zeroHitBuckets(refs, hits, split)
    expect(noOpts.shadowedZeroHit).toEqual([])
    expect(noOpts.neverMatched).toEqual(["global:5", "global:6"])
    const empty = zeroHitBuckets(refs, hits, split, { whenTrueRefs: new Set<string>() })
    expect(empty).toEqual(noOpts)
  })

  it("constraint / availability 优先于遮蔽桶（同一规则不会被两处计）", () => {
    const buckets = zeroHitBuckets(refs, hits, split, { whenTrueRefs: new Set(["global:1", "global:3", "global:5"]) })
    // 良性 / 死规则不被遮蔽桶抢走；只有"零命中无 thenMiss"那条才进遮蔽桶
    expect(buckets.shadowedZeroHit).toEqual(["global:5"])
    expect(buckets.deadByConstraint).toEqual([{ ref: "global:3", constraint: 8 }])
    expect(buckets.benignZeroHit).toEqual(["global:1"])
    // global:6 不在证据集合里 ⇒ 仍回落 neverMatched（不推断）
    expect(buckets.neverMatched).toEqual(["global:6"])
  })

  it("有命中的规则不进任何桶（即使 whenTrueRefs 命中）", () => {
    const buckets = zeroHitBuckets(refs, hits, split, { whenTrueRefs: new Set(["global:4"]) })
    expect(buckets.shadowedZeroHit).toEqual([])
  })
})
