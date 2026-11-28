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
 * gen-vs-gen 的种子计划（纯函数，可单测；CLI 只负责取参数与跑对局）。
 *
 * 两副牌与骰流分别用 `shuffle` / `dice` 域；**两侧 ISMCTS 搜索都用 `search` 域**，
 * 再按物理侧做与 self-play 同款的固定 XOR（0x1111 / 0x2222）以分离两条搜索流。
 * `policy` 域只留给 Baseline / Random / NN 这类策略玩家，不用于 ISMCTS。
 *
 * 产物必须记录：`deriveVersion`、search 基准、XOR 方案与两侧实际搜索种子，
 * 这样同 raw seed 可以复现，且能核对域没有错配。
 */

import { deriveGameSeeds, type GameSeedDerivation } from "@gi-tcg/core"

/** 与 `run-ismcts-self-play.ts` 的 `makeRecordingIsmctsIo` 相同的侧分离方案。 */
export const GEN_VS_GEN_SEARCH_SEED_SCHEME = "search-axis-xor-side-0x1111/0x2222" as const

/** 物理侧 0 / 1 的搜索种子 XOR 常量（与 self-play 一致）。 */
export const GEN_VS_GEN_SIDE_SEARCH_XOR = [0x1111, 0x2222] as const

export interface GenVsGenSeedPlan {
  readonly rawSeed: number
  readonly derivation: GameSeedDerivation
  /**
   * 两侧 ISMCTS 实际使用的搜索种子（uint32）。它们由 `derivation.seeds.search`
   * 与物理侧 XOR 得到，是 ISMCTS 输入而不是引擎 LCG 种子。
   */
  readonly sideSearchSeeds: Readonly<Record<0 | 1, number>>
}

/**
 * 同 raw seed ⇒ 同清单 + 同两侧搜索种子。`deriveVersion` 随清单一起返回，
 * 调用方负责写进产物。
 */
export function genVsGenSeedPlan(rawSeed: number): GenVsGenSeedPlan {
  const derivation = deriveGameSeeds(rawSeed)
  const search = derivation.seeds.search
  return {
    rawSeed,
    derivation,
    sideSearchSeeds: {
      0: (search ^ GEN_VS_GEN_SIDE_SEARCH_XOR[0]) >>> 0,
      1: (search ^ GEN_VS_GEN_SIDE_SEARCH_XOR[1]) >>> 0,
    },
  }
}
