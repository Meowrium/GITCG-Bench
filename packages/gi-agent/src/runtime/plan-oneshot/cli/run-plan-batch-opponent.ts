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

import type { Version } from "@gi-tcg/core"
import { loadPlanWithValidation, type NormalizedBatchOpponent, type PlanBatchConfig } from "../batch-runner.js"
import { loadPortfolioWithValidation } from "../portfolio.js"

export interface LoadedPlanBatchOpponent {
  opponent: PlanBatchConfig["opponent"]
  warnings: string[]
  commonGameVersion?: Version
}

/** CLI 对手装载：planFile 与 portfolio 互斥由 batch-runner 校验，此处只负责解析。 */
export async function loadPlanBatchOpponent(
  spec: NormalizedBatchOpponent,
  opts?: { force?: boolean },
): Promise<LoadedPlanBatchOpponent> {
  switch (spec.type) {
    case "plan": {
      if (spec.portfolio !== undefined) {
        const loaded = await loadPortfolioWithValidation(spec.portfolio, { force: opts?.force === true })
        return {
          opponent: { type: "plan", plan: loaded.portfolio.general, portfolio: loaded.portfolio },
          warnings: loaded.warnings,
          ...(loaded.portfolio.commonGameVersion !== undefined ? { commonGameVersion: loaded.portfolio.commonGameVersion } : {}),
        }
      }
      if (spec.planFile === undefined) throw new Error("opponent.type=plan 缺 planFile / portfolio")
      return { opponent: { type: "plan", plan: await loadPlanWithValidation(spec.planFile) }, warnings: [] }
    }
    case "mirror": return { opponent: { type: "mirror" }, warnings: [] }
    case "random": return { opponent: { type: "random" }, warnings: [] }
    case "nn": return { opponent: { type: "nn" }, warnings: [] }
    default: return { opponent: { type: "baseline" }, warnings: [] }
  }
}
