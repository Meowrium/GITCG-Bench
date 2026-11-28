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
 * seed-pools/1 窄测试：显式原始/派生清单、跨池碰撞（raw 与派生值）、轮换 E_r = V_{r-1}、
 * 访问控制（reflect 只读 E / 评级写 V / 最终分析只读 H）、V 转 E 的标签、可见产物与兼容模式。
 */

import { describe, expect, it } from "vitest"
import { deriveGameSeeds, type GameSeedDerivation } from "@gi-tcg/core"
import {
  allocateRatingBattleSeeds,
  assertSeedPoolReadable,
  assertSeedPoolWritable,
  finalAnalysisSeedsOf,
  findSeedPoolCollisions,
  parseSeedPoolsV1,
  readSeedPool,
  reflectEvidenceSeedsOf,
  ratingSeedsOf,
  seedPoolArtifactTagOf,
  seedPoolBattleCapacityErrors,
  seedPoolLabelAt,
  seedPoolModeOf,
  seedPoolReservationErrors,
  validateSeedPoolsV1,
  SEED_POOLS_LEGACY_NOTE,
  type SeedPoolRole,
  type SeedPoolV1,
  type SeedPoolsV1,
} from "./seed-pools.js"
import {
  createFinalAnalysisRecord,
  recordFinalAnalysisAccess,
  recordHeldoutBasedDecision,
  type FinalAnalysisRecordV1,
} from "./final-analysis.js"

const FROZEN_AT = "2026-11-04T00:00:00.000Z"

function derivationsOf(rawSeeds: readonly number[]): GameSeedDerivation[] {
  return rawSeeds.map((seed) => deriveGameSeeds(seed))
}

function poolOf(
  id: string,
  role: SeedPoolRole,
  round: number | null,
  rawSeeds: readonly number[],
  visibleArtifacts: readonly string[] = [],
): SeedPoolV1 {
  return {
    id,
    role,
    round,
    rawSeeds: [...rawSeeds],
    derivedSeeds: derivationsOf(rawSeeds),
    visibleArtifacts: [...visibleArtifacts],
  }
}

function validConfig(): SeedPoolsV1 {
  return {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: FROZEN_AT,
    pools: [
      poolOf("E1", "evidence", 1, [1001, 1002], ["battles/E1/game-1001"]),
      poolOf("V1", "rating", 1, [2001, 2002]),
      poolOf("E2", "evidence", 2, [2001, 2002], ["battles/V1/game-2001"]),
      poolOf("V2", "rating", 2, [3001, 3002]),
      poolOf("H1", "heldout", null, [9001, 9002]),
    ],
    rotation: [{ round: 2, evidencePoolId: "E2", ratingPoolId: "V1" }],
  }
}

function errorsOf(config: SeedPoolsV1): string[] {
  return validateSeedPoolsV1(config).errors
}

function finalRecordOf(overrides: Partial<FinalAnalysisRecordV1> = {}): FinalAnalysisRecordV1 {
  return {
    ...createFinalAnalysisRecord({
      analysisId: "final-h1",
      heldoutPoolId: "H1",
      deriveVersion: 1,
      heldoutFrozenAt: FROZEN_AT,
      preregisteredAt: "2026-11-04T01:00:00.000Z",
      preregistered: {
        question: "H 上文样本外读数",
        planIds: ["plan-r2"],
        models: ["model-a"],
        analysis: "frozen-plan-rerun",
        decisionRule: "区间跨 0 不下过拟合结论",
      },
      visibleArtifacts: ["heldout/summary.json"],
    }),
    ...overrides,
  }
}

describe("seed-pools/1 解析与基本校验", () => {
  it("合法配置通过；E_r = V_{r-1} 与可见产物都满足", () => {
    const parsed = parseSeedPoolsV1(JSON.parse(JSON.stringify(validConfig())) as unknown)
    expect(parsed.errors).toEqual([])
    expect(parsed.config).not.toBeNull()
    const validation = validateSeedPoolsV1(parsed.config!)
    expect(validation.errors).toEqual([])
    expect(validation.ok).toBe(true)
  })

  it("缺派生清单 / 数量不一致 ⇒ 报错（派生清单必须显式给出）", () => {
    const config = validConfig()
    const broken: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => (pool.id === "E1"
        ? { ...pool, derivedSeeds: pool.derivedSeeds.slice(0, 1) }
        : pool)),
    }
    expect(errorsOf(broken).join("\n")).toMatch(/derivedSeeds 数量/)
  })

  it("派生值与 deriveGameSeeds 重算不一致 ⇒ 报漂移", () => {
    const config = validConfig()
    const broken: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => {
        if (pool.id !== "E1") return pool
        const first = pool.derivedSeeds[0]!
        return {
          ...pool,
          derivedSeeds: [
            { ...first, seeds: { ...first.seeds, dice: first.seeds.dice + 1 } },
            ...pool.derivedSeeds.slice(1),
          ],
        }
      }),
    }
    expect(errorsOf(broken).join("\n")).toMatch(/与 deriveGameSeeds 重算结果不一致/)
  })

  it("rawSeeds 必须严格升序（显式清单可审计）", () => {
    const config = validConfig()
    const broken: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => (pool.id === "H1"
        ? { ...pool, rawSeeds: [9002, 9001], derivedSeeds: derivationsOf([9002, 9001]) }
        : pool)),
    }
    expect(errorsOf(broken).join("\n")).toMatch(/严格升序/)
  })

  it("评级池/封存池不得有可见产物（V 转 E 后在 E 池登记）", () => {
    const config = validConfig()
    const broken: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => (pool.id === "V1"
        ? { ...pool, visibleArtifacts: ["battles/V1/game-2001"] }
        : pool)),
    }
    expect(errorsOf(broken).join("\n")).toMatch(/visibleArtifacts 必须为空/)
  })
})

describe("跨池碰撞（raw 与派生值）", () => {
  it("跨池原始 seed 重叠 ⇒ 报错（轮换对除外）", () => {
    const config = validConfig()
    const broken: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => (pool.id === "V2"
        ? poolOf("V2", "rating", 2, [2001, 3002])
        : pool)),
    }
    const errors = errorsOf(broken).join("\n")
    expect(errors).toMatch(/跨池原始 seed 冲突/)
    expect(errors).toContain("2001")
  })

  it("跨池派生值重叠也判碰撞（不只看 raw seed）", () => {
    const config = validConfig()
    const e1Dice = config.pools.find((pool) => pool.id === "E1")!.derivedSeeds[0]!.seeds.dice
    const broken: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => {
        if (pool.id !== "V2") return pool
        const first = pool.derivedSeeds[0]!
        return {
          ...pool,
          derivedSeeds: [
            { ...first, seeds: { ...first.seeds, dice: e1Dice } },
            ...pool.derivedSeeds.slice(1),
          ],
        }
      }),
    }
    const collisions = findSeedPoolCollisions(broken).filter((item) => item.kind === "derived")
    expect(collisions.some((item) => item.value === e1Dice)).toBe(true)
    const errors = errorsOf(broken).join("\n")
    expect(errors).toMatch(/跨池派生 seed 冲突/)
    // 派生清单同时漂移，两处错误都要报（不静默吞掉）
    expect(errors).toMatch(/与 deriveGameSeeds 重算结果不一致/)
  })

  it("轮换对共享同一批种子不算碰撞，但部分重叠仍是碰撞", () => {
    const valid = validateSeedPoolsV1(validConfig())
    expect(valid.collisions).toEqual([])
    const config = validConfig()
    const broken: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => (pool.id === "E2"
        ? poolOf("E2", "evidence", 2, [2001, 2003])
        : pool)),
    }
    expect(errorsOf(broken).join("\n")).toMatch(/完全相等/)
    const partial = findSeedPoolCollisions(broken).filter(
      (item) => item.kind === "raw"
        && ((item.aPoolId === "E2" && item.bPoolId === "V1") || (item.aPoolId === "V1" && item.bPoolId === "E2")),
    )
    expect(partial.map((item) => item.value)).toContain(2001)
  })
})

describe("轮换与标签（V 转 E 后不得仍称 heldout）", () => {
  it("E_r = V_{r-1} 缺失或错配 ⇒ 报错", () => {
    const missing: SeedPoolsV1 = { ...validConfig(), rotation: [] }
    expect(errorsOf(missing).join("\n")).toMatch(/缺少轮换声明/)

    const wrongRound = validConfig()
    const broken: SeedPoolsV1 = {
      ...wrongRound,
      rotation: [{ round: 2, evidencePoolId: "E2", ratingPoolId: "V2" }],
    }
    expect(errorsOf(broken).join("\n")).toMatch(/E_2 = V_1/)
  })

  it("V1 在 r1 标 rating，在 r2 标 evidence，从不是 heldout", () => {
    const config = validConfig()
    expect(seedPoolLabelAt(config, "V1", 1)).toBe("rating")
    expect(seedPoolLabelAt(config, "V1", 2)).toBe("evidence")
    expect(seedPoolLabelAt(config, "V1", 3)).toBe("evidence")
    expect(seedPoolLabelAt(config, "V1", 1)).not.toBe("heldout")
    expect(seedPoolLabelAt(config, "V2", 2)).toBe("rating")
    expect(seedPoolLabelAt(config, "E2", 2)).toBe("evidence")
  })

  it("产物标签带 pool/deriveVersion/frozenAt/可见产物", () => {
    const config = validConfig()
    const tag = seedPoolArtifactTagOf(config, "E2", 2001)
    expect(tag).toEqual({
      poolId: "E2",
      pool: "evidence",
      deriveVersion: 1,
      frozenAt: FROZEN_AT,
      rawSeed: 2001,
      visibleArtifacts: ["battles/V1/game-2001"],
    })
    expect(seedPoolArtifactTagOf(config, "V1", 2001).pool).toBe("rating")
    // 同一批 V 种子在 r2 起是证据：标签不得再写 rating/heldout
    expect(seedPoolArtifactTagOf(config, "V1", 2001, 2).pool).toBe("evidence")
    expect(seedPoolArtifactTagOf(config, "V1", 2001, 2).pool).not.toBe("heldout")
  })
})

describe("访问控制（reflect 只读 E / 评级写 V / 最终分析只读 H）", () => {
  it("reflect 读 V/H ⇒ 越权；final-analysis 直接拿 H ⇒ 必须绑定记录", () => {
    const config = validConfig()
    expect(() => assertSeedPoolReadable(config, "V1", "reflect")).toThrow(/越权读取.*reflect 只能读 evidence/)
    expect(() => assertSeedPoolReadable(config, "H1", "reflect")).toThrow(/越权读取/)
    expect(() => assertSeedPoolReadable(config, "V1", "final-analysis")).toThrow(/越权读取/)
    expect(() => assertSeedPoolReadable(config, "E1", "rating")).toThrow(/越权读取/)
    expect(() => assertSeedPoolReadable(config, "H1", "final-analysis")).toThrow(/必须绑定 final-analysis/)
  })

  it("只有评级通道能写池；reflect/最终分析写 ⇒ 越权", () => {
    const config = validConfig()
    expect(assertSeedPoolWritable(config, "V1", "rating").id).toBe("V1")
    expect(() => assertSeedPoolWritable(config, "E1", "reflect")).toThrow(/越权写入/)
    expect(() => assertSeedPoolWritable(config, "H1", "final-analysis")).toThrow(/越权写入/)
  })

  it("按消费者读池：E_r / V_r 正常；H 必须绑定 final-analysis 记录", () => {
    const config = validConfig()
    expect(reflectEvidenceSeedsOf(config, 2).id).toBe("E2")
    expect(ratingSeedsOf(config, 1).id).toBe("V1")
    expect(readSeedPool(config, "reflect", { round: 2 }).rawSeeds).toEqual([2001, 2002])
    expect(() => readSeedPool(config, "reflect", { round: 9 })).toThrow(/找不到 E_9/)
    // 无记录不得读 H；readSeedPool 不提供旁路
    expect(() => readSeedPool(config, "final-analysis", { poolId: "H1" })).toThrow(/必须绑定 final-analysis/)
  })

  it("H 读取绑定记录：校验 + 追加 access；consume 后拒绝", () => {
    const config = validConfig()
    const opened = finalAnalysisSeedsOf(config, finalRecordOf(), {
      at: "2026-11-04T02:00:00.000Z",
      artifacts: ["heldout/summary.json"],
    })
    expect(opened.pool.id).toBe("H1")
    expect(opened.record.accesses).toHaveLength(1)
    expect(opened.record.consumed).toBe(false)

    // 未预注册产物 / 早于预注册时点 ⇒ 拒绝（由 record 校验统一兜住）
    expect(() => finalAnalysisSeedsOf(config, finalRecordOf(), {
      at: "2026-11-04T02:00:00.000Z",
      artifacts: ["heldout/other.json"],
    })).toThrow(/未在预注册|不可用/)

    // 已消费的记录不得再读 H
    const consumed = recordHeldoutBasedDecision(
      recordFinalAnalysisAccess(finalRecordOf(), {
        at: "2026-11-04T02:00:00.000Z",
        artifacts: ["heldout/summary.json"],
      }),
      { at: "2026-11-04T03:00:00.000Z", changes: ["plan"], reason: "看完 H 改计划" },
    )
    expect(() => finalAnalysisSeedsOf(config, consumed, {
      at: "2026-11-04T04:00:00.000Z",
      artifacts: ["heldout/summary.json"],
    })).toThrow(/已消费/)

    // 记录指向非 heldout 池 ⇒ 拒绝
    expect(() => finalAnalysisSeedsOf(config, finalRecordOf({ heldoutPoolId: "V1" }), {
      at: "2026-11-04T02:00:00.000Z",
      artifacts: ["heldout/summary.json"],
    })).toThrow(/不可用|只能引用 heldout/)
  })
})

describe("兼容与外部预留", () => {
  it("未给路径 = legacy；给路径 = pools；旧口径文案存在", () => {
    expect(seedPoolModeOf(undefined)).toBe("legacy")
    expect(seedPoolModeOf(null)).toBe("legacy")
    expect(seedPoolModeOf("   ")).toBe("legacy")
    expect(seedPoolModeOf("configs/seed-pools.json")).toBe("pools")
    expect(SEED_POOLS_LEGACY_NOTE).toContain("legacy")
  })

  it("opening-phase / experiment-tier 预留种子与池重叠 ⇒ 报错", () => {
    const config = validConfig()
    const errors = seedPoolReservationErrors(config, [
      { label: "opening-phase:exploration", seeds: [1001, 7001] },
      { label: "experiment-tier:T2", seeds: [9001] },
    ])
    expect(errors.length).toBeGreaterThanOrEqual(2)
    expect(errors.join("\n")).toMatch(/opening-phase:exploration 的raw seed 1001 与池 E1/)
    expect(errors.join("\n")).toMatch(/experiment-tier:T2 的raw seed 9001 与池 H1/)
  })

  it("预留 seed 的六路派生值也与池 raw/派生值对账", () => {
    const config = validConfig()
    const reservationSeed = 7001
    const reservationDice = deriveGameSeeds(reservationSeed).seeds.dice
    const withCollision: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => {
        if (pool.id !== "V2") return pool
        const first = pool.derivedSeeds[0]!
        return {
          ...pool,
          derivedSeeds: [
            { ...first, seeds: { ...first.seeds, dice: reservationDice } },
            ...pool.derivedSeeds.slice(1),
          ],
        }
      }),
    }
    const errors = seedPoolReservationErrors(withCollision, [
      { label: "model-tournament:author", seeds: [reservationSeed] },
    ])
    expect(errors.join("\n")).toMatch(/派生值 dice/)
    expect(errors.join("\n")).toMatch(/V2/)
  })
})

describe("评级批分配（种子池启用时）", () => {
  function configWithRatingSeeds(): SeedPoolsV1 {
    const config = validConfig()
    return {
      ...config,
      pools: config.pools.map((pool) => (pool.id === "V2"
        ? poolOf("V2", "rating", 2, [3001, 3002, 3003, 3004])
        : pool)),
    }
  }

  it("按批 key 码位序切片；seedBase = 本批首 seed，不是旧派生值", () => {
    const config = configWithRatingSeeds()
    const a = allocateRatingBattleSeeds(config, {
      round: 2,
      batchKey: "batch-b",
      roundBatchKeys: ["batch-b", "batch-a"],
      seedsPerBatch: 2,
    })
    // 排序后 batch-a 取前 2 个、batch-b 取后 2 个
    expect(a.seeds).toEqual([3003, 3004])
    expect(a.seedBase).toBe(3003)
    expect(a.poolId).toBe("V2")
    const b = allocateRatingBattleSeeds(config, {
      round: 2,
      batchKey: "batch-a",
      roundBatchKeys: ["batch-b", "batch-a"],
      seedsPerBatch: 2,
    })
    expect(b.seeds).toEqual([3001, 3002])
  })

  it("容量不足 / 缺池 / 批 key 不在清单 ⇒ 报错", () => {
    const config = configWithRatingSeeds()
    expect(() => allocateRatingBattleSeeds(config, {
      round: 2,
      batchKey: "batch-c",
      roundBatchKeys: ["batch-a", "batch-b", "batch-c"],
      seedsPerBatch: 2,
    })).toThrow(/需要 6 个/)
    expect(seedPoolBattleCapacityErrors(config, { round: 2, batchCount: 3, seedsPerBatch: 2 }).join("\n"))
      .toMatch(/只有 4 个/)
    expect(seedPoolBattleCapacityErrors(config, { round: 9, batchCount: 1, seedsPerBatch: 2 }).join("\n"))
      .toMatch(/缺该代次/)
    expect(() => allocateRatingBattleSeeds(config, {
      round: 2,
      batchKey: "unknown",
      roundBatchKeys: ["batch-a", "batch-b"],
      seedsPerBatch: 2,
    })).toThrow(/不在第 2 代的批清单中/)
  })
})
