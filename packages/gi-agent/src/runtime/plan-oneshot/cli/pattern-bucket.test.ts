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
 * plan:pattern-stats 的路径 → 桶解析单测（cli/pattern-bucket.ts）。
 * 重点：2026-09-13 新增的 flat-plans 形态（`…/plans/<label>.r<N>.json`）与既有
 * portfolio 形态（同样以 `plans/` 为父目录）的优先级、以及"解析不出 → null"的边界。
 */

import { describe, expect, it } from "vitest"
import { bucketKey, parseBucket } from "./pattern-bucket.js"

describe("parseBucket：既有四形态（行为不变）", () => {
  it("anchor-exp：iterate/plans/<model>/<arm>.d<N>.r<M>.json", () => {
    expect(parseBucket("iterate/plans/deepseek-flash/anchor.d3.r2.json")).toEqual({
      form: "anchor-exp", run: "iterate/plans", model: "deepseek-flash", arm: "anchor", deck: "d3", round: 2,
    })
  })

  it("portfolio：<run>/portfolios/<cfg>/<model>/<ver>/<idx>/plans/<general|single>.<label>.r<N>.json", () => {
    expect(parseBucket("runA/portfolios/cfg1/modelX/v1/0/plans/general.r4.json")).toEqual({
      form: "portfolio", run: "runA", model: "modelX", arm: "cfg1", deck: "general", round: 4,
    })
    expect(parseBucket("runA/portfolios/cfg1/modelX/v1/1/plans/single.hongniu.r4.json")).toEqual({
      form: "portfolio", run: "runA", model: "modelX", arm: "cfg1", deck: "single.hongniu", round: 4,
    })
  })

  it("candidates-ab：plans/<model>/<cand|single>.d<N>.json（单代 round=0）", () => {
    expect(parseBucket("plans/modelY/cand.d2.json")).toEqual({
      form: "candidates-ab", run: "plans", model: "modelY", arm: "cand", deck: "d2", round: 0,
    })
  })

  it("baseline 归档：<run>/<model>@r<M>__vs__<arm>/<ver>/<deck>/plan.side<N>.json", () => {
    expect(parseBucket("runB/modelZ@r1__vs__heuristic/v4.0.0/d0/plan.side0.json")).toEqual({
      form: "baseline", run: "runB", model: "modelZ", arm: "heuristic", deck: "v4.0.0/d0", round: 1,
    })
  })
})

describe("parseBucket：flat-plans（2026-09-13 新增，父目录名 = plans）", () => {
  it("<dir>/plans/<label>.r<N>.json → model/arm 哨兵，deck=label，round=N", () => {
    expect(parseBucket("treatment/plans/d1.r0.json")).toEqual({
      form: "flat-plans", run: "treatment", model: "(unknown)", arm: "(flat)", deck: "d1", round: 0,
    })
    expect(parseBucket("control/plans/d0.r2.json")).toEqual({
      form: "flat-plans", run: "control", model: "(unknown)", arm: "(flat)", deck: "d0", round: 2,
    })
  })

  it("扫描根本身就是 plans 目录（rel 只有两层）→ run 回落 \"plans\"", () => {
    expect(parseBucket("plans/d0.r0.json")).toEqual({
      form: "flat-plans", run: "plans", model: "(unknown)", arm: "(flat)", deck: "d0", round: 0,
    })
  })

  it("深层扁平目录：run = plans 之前的相对路径（避免不同 run 误池化）", () => {
    expect(parseBucket("a/b/plans/general.r3.json")?.run).toBe("a/b")
    expect(parseBucket("a/b/plans/general.r3.json")?.round).toBe(3)
  })

  it("label 可含点：贪婪匹配取最后一个 .r<N>.json 后缀", () => {
    expect(parseBucket("x/plans/d0.r1.r2.json")).toMatchObject({ deck: "d0.r1", round: 2 })
  })

  it("portfolio 形态优先：命名不合 portfolio 判据（<ver>/<idx>/plans）时回落 flat-plans", () => {
    // 结构不符 portfolio（parts[1] !== "portfolios"）→ flat-plans（此前落 unbucketed）
    expect(parseBucket("runA/plans/general.r1.json")).toMatchObject({ form: "flat-plans", deck: "general", round: 1 })
  })

  it("非 <label>.r<N>.json 形态 → null（进 unbucketed，不硬塞）", () => {
    expect(parseBucket("treatment/plans/plan.side0.json")).toBeNull()
    expect(parseBucket("treatment/plans/d0.json")).toBeNull()
    expect(parseBucket("treatment/plans/d0.rX.json")).toBeNull()
    expect(parseBucket("treatment/other/d0.r0.json")).toBeNull()
  })
})

describe("bucketKey", () => {
  it("null → unbucketed；有桶 → form|run|model|arm|deck|rN", () => {
    expect(bucketKey(null)).toBe("unbucketed")
    expect(bucketKey(parseBucket("treatment/plans/d1.r0.json"))).toBe("flat-plans|treatment|(unknown)|(flat)|d1|r0")
  })
})
