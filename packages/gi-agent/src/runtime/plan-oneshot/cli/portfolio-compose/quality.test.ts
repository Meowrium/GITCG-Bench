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

import { describe, expect, it } from "vitest"
import { assessArtifactQuality } from "../artifact-quality.js"
import { incompleteBattleRounds, portfolioManifestFileName } from "./quality.js"

describe("r0/reflect 正式准入", () => {
  it("代际文件名固定且拒绝非法代次", () => {
    expect(portfolioManifestFileName(0)).toBe("portfolio.r0.json")
    expect(portfolioManifestFileName(3)).toBe("portfolio.r3.json")
    expect(() => portfolioManifestFileName(-1)).toThrow()
  })
  it("turn cap、scope 缺失和初始不可执行统一走共享质量门", () => {
    expect(assessArtifactQuality({ terminatedBy: "turn_cap_draft", plan: { rules: [] } as never }).admissible).toBe(false)
    expect(assessArtifactQuality({ terminatedBy: "final", scopeComplete: false, plan: { rules: [] } as never }).status).toBe("scope-incomplete")
    expect(assessArtifactQuality({ terminatedBy: "final", plan: { rules: [] } as never }).status).toBe("initial-action-unexecutable")
  })
  it("正式导出只拒绝已有部分结果的未完成代", () => {
    const specs = [
      { round: 0, key: "a" }, { round: 0, key: "b" },
      { round: 1, key: "c" }, { round: 2, key: "d" },
    ]
    const done = new Set(["a", "c"])
    expect(incompleteBattleRounds(specs, (key) => done.has(key))).toEqual([0])
  })
})
