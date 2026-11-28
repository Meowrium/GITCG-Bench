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

/** rung-table（C6）机器件表：七段封闭词表、rung 标注、P0–P3 状态、C8 边界。 */

import { describe, expect, it } from "vitest"
import {
  C8_BOUNDARY,
  EVIDENCE_RUNG_ROWS,
  RUNG_PIECE_ROWS,
  RUNG_TABLE_GUARDS,
  evidenceRowsByRung,
  piecesOfPhase,
  renderRungTableLine,
  renderRungTableMarkdown,
  requiresActualSegments,
} from "./rung-table.js"

describe("证据段层级表（§4.2 件①）", () => {
  it("七段封闭词表：段名与 §4.2 逐字一致", () => {
    expect(EVIDENCE_RUNG_ROWS.map((row) => row.segment)).toEqual([
      "# Card-face checks",
      "# Repetition stats",
      "# Intent mesh",
      "# Opening probe",
      "fallback_report",
      "threat",
      "thenMiss",
    ])
  })

  it("只有 thenMiss 是 rung 2 + requiresActual（静态回放不可复算）", () => {
    const rung2 = evidenceRowsByRung(2)
    expect(rung2.map((row) => row.segment)).toEqual(["thenMiss"])
    expect(requiresActualSegments().map((row) => row.segment)).toEqual(["thenMiss"])
    expect(rung2[0]!.requiresActual).toBe(true)
    // 其余六段都是 rung 1 且静态可复算
    expect(evidenceRowsByRung(1)).toHaveLength(6)
    expect(evidenceRowsByRung(1).every((row) => !row.requiresActual)).toBe(true)
  })

  it("每段都有读法纪律（禁止把匹配率当强度证据）", () => {
    expect(EVIDENCE_RUNG_ROWS.every((row) => row.caution.length > 10)).toBe(true)
  })
})

describe("阶段表（§4.8 P0–P3 + v2）", () => {
  it("P0 三件（rung-table / cf-simulate / plan:cf-probe）都是 implemented", () => {
    expect(piecesOfPhase("P0").map((row) => row.status).every((status) => status === "implemented" || status === "partial")).toBe(true)
    expect(piecesOfPhase("P0").filter((row) => row.status === "implemented")).toHaveLength(3)
  })

  it("P2/P3 如实标 missing，C8/C5 标 design-only（不冒充已跑）", () => {
    // P2 有两行：cf_simulate 模块（已实现）与「正式样本量 × 4 模型对比」（缺）
    expect(piecesOfPhase("P2").find((row) => row.piece.includes("样本量"))!.status).toBe("missing")
    expect(piecesOfPhase("P2").find((row) => row.piece.includes("cf_simulate"))!.status).toBe("implemented")
    expect(piecesOfPhase("P3").every((row) => row.status === "missing")).toBe(true)
    expect(piecesOfPhase("v2").map((row) => row.status)).toEqual(["design-only", "design-only"])
  })

  it("C8 边界四条齐备且点名「design-only」", () => {
    expect(C8_BOUNDARY).toHaveLength(4)
    expect(C8_BOUNDARY.join("\n")).toContain("design-only")
    expect(C8_BOUNDARY.join("\n")).toContain("cf_simulate")
  })

  it("渲染：摘要行 + markdown 三段（护栏 / 证据段 / 阶段 / C8）", () => {
    const line = renderRungTableLine()
    expect(line).toContain("segments=7")
    expect(line).toContain("requiresActual=1")
    const md = renderRungTableMarkdown()
    expect(md).toContain("# 能力阶梯机器件表")
    expect(md).toContain("强度 NOT adjudicated here")
    expect(md).toContain("## 证据段层级表")
    expect(md).toContain("## 阶段表")
    expect(md).toContain("## C8 主动取证")
    expect(RUNG_TABLE_GUARDS.length).toBeGreaterThanOrEqual(5)
    expect(RUNG_PIECE_ROWS.length).toBeGreaterThanOrEqual(10)
  })
})
