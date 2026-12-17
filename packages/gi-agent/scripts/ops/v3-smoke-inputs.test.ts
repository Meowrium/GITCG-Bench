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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `v3-smoke-inputs` 的**全新种子**口径测试（纯离线；不建 live run、不联网、不读 secrets）。
 *
 * 钉住的事：
 * 1. fresh 模式的熵来自 crypto（两次独立 run 必不同），**不取时钟**；
 * 2. 四个池块互不重叠、`E1 === V0`、容量 = `per/2`，且全部**避开**历史夹具区 9.1M–9.5M；
 * 3. 池配置能通过 `seed-pools` 的**生产校验器**（`validateSeedPoolsV1`）与 `v3-config` 的
 *    轮次计划校验（`v3RoundScheduleOf`）；
 * 4. 可复现：同一 `entropyHex` / 同一 `deterministicSeed` ⇒ 逐字节相同的池；
 * 5. live 模型拒绝 `deterministicSeed` / `seedEntropyHex`（白名单：只有离线 mock 模型允许）；
 * 6. 端到端两次 run：`receipt.seeds` 不同、可用其熵离线重放出逐字节相同的 `seed-pools.json`。
 */

import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  buildV3SmokeInputs,
  freshSeedPoolsOf,
  isLiveSmokeModel,
  parseV3SmokeInputsArgs,
  seedProvenanceOf,
  SEED_POOLS_FROZEN_AT,
  V3_SMOKE_DEFAULT_MODEL,
  V3_SMOKE_FIXTURE_SEED_REGION,
  V3_SMOKE_FLASH_MODEL,
  type V3SmokeInputs,
} from "./v3-smoke-inputs.js"
import { validateSeedPoolsV1, type SeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { v3RoundScheduleOf } from "../../src/runtime/plan-oneshot/evolution/v3-config.js"

/** 16 进制熵（测试里用固定串，避免依赖随机） */
const ENTROPY_A = "a".repeat(64)
const ENTROPY_B = "b".repeat(64)

function poolsOf(entropyHex: string, per = 2): SeedPoolsV1 {
  return freshSeedPoolsOf({ entropyHex, gamesPerOpponentPerRound: per }).pools
}

function allSeedsOf(pools: SeedPoolsV1): number[] {
  return pools.pools.flatMap((pool) => [...pool.rawSeeds])
}

describe("freshSeedPoolsOf：全新种子的结构口径", () => {
  it("四个池块互不重叠，且 E1 与 V0 逐字节相同（轮换对是唯一例外）", () => {
    const pools = poolsOf(ENTROPY_A)
    const byId = new Map(pools.pools.map((pool) => [pool.id, pool]))
    const e0 = byId.get("E0")!.rawSeeds
    const v0 = byId.get("V0")!.rawSeeds
    const e1 = byId.get("E1")!.rawSeeds
    const v1 = byId.get("V1")!.rawSeeds
    const h = byId.get("H")!.rawSeeds
    expect(e1).toEqual(v0)
    // 除轮换对外，四组集合两两不相交
    const groups = [e0, v0, v1, h]
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const overlap = groups[i]!.filter((seed) => groups[j]!.includes(seed))
        expect(overlap, `组 ${i} 与 ${j} 不应重叠`).toEqual([])
      }
    }
  })

  it("每个池的容量 = ceil(per/2)（两座一对，不对对手数放大）", () => {
    for (const per of [2, 4, 8, 16]) {
      const pools = poolsOf(ENTROPY_A, per)
      for (const pool of pools.pools) {
        expect(pool.rawSeeds, `${pool.id} @per=${per}`).toHaveLength(per / 2)
        expect(pool.derivedSeeds).toHaveLength(pool.rawSeeds.length)
      }
    }
  })

  it("全部种子都是合法 raw seed，且**避开**历史夹具区 9.1M–9.5M", () => {
    const seeds = allSeedsOf(poolsOf(ENTROPY_A))
    expect(seeds.length).toBeGreaterThan(0)
    for (const seed of seeds) {
      expect(Number.isSafeInteger(seed)).toBe(true)
      expect(seed).toBeGreaterThanOrEqual(1)
      expect(seed).toBeLessThanOrEqual(2_147_483_646)
      expect(seed).toBeGreaterThanOrEqual(V3_SMOKE_FIXTURE_SEED_REGION.max)
    }
    // 显式断言"不落在旧区间"，比只比大小更抗将来改常量
    const inFixture = seeds.filter(
      (seed) => seed >= V3_SMOKE_FIXTURE_SEED_REGION.min && seed <= V3_SMOKE_FIXTURE_SEED_REGION.max,
    )
    expect(inFixture).toEqual([])
  })

  it("池配置通过生产校验器（派生重算 + 跨池碰撞 + 可见性）与 V3 轮次计划", () => {
    const pools = poolsOf(ENTROPY_A, 4)
    const check = validateSeedPoolsV1(pools)
    expect(check.errors).toEqual([])
    expect(check.ok).toBe(true)
    const errors: string[] = []
    const schedule = v3RoundScheduleOf(1, pools, errors)
    expect(errors).toEqual([])
    expect(schedule).toEqual({
      rounds: 1,
      coldStart: { evidencePoolId: "E0" },
      entries: [{ round: 1, evidencePoolId: "E1", ratingPoolId: "V0" }],
      finalRatingPoolId: "V1",
      heldoutPoolId: "H",
    })
  })

  it("同一熵 ⇒ 逐字节相同（可复现）；不同熵 ⇒ 不同种子", () => {
    const a1 = freshSeedPoolsOf({ entropyHex: ENTROPY_A, gamesPerOpponentPerRound: 2 })
    const a2 = freshSeedPoolsOf({ entropyHex: ENTROPY_A, gamesPerOpponentPerRound: 2 })
    expect(JSON.stringify(a1.pools)).toBe(JSON.stringify(a2.pools))
    const b = freshSeedPoolsOf({ entropyHex: ENTROPY_B, gamesPerOpponentPerRound: 2 })
    expect(JSON.stringify(a1.pools)).not.toBe(JSON.stringify(b.pools))
    // 两次不同熵的 run 不共用任何 raw seed
    const overlap = allSeedsOf(a1.pools).filter((seed) => allSeedsOf(b.pools).includes(seed))
    expect(overlap).toEqual([])
  })

  it("非法入参 fail closed（熵形态 / 局数）", () => {
    expect(() => freshSeedPoolsOf({ entropyHex: "zz", gamesPerOpponentPerRound: 2 })).toThrow(/entropyHex/)
    expect(() => freshSeedPoolsOf({ entropyHex: "a".repeat(16), gamesPerOpponentPerRound: 2 })).toThrow(/entropyHex/)
    expect(() => freshSeedPoolsOf({ entropyHex: ENTROPY_A, gamesPerOpponentPerRound: 1 })).toThrow(/偶数且 ≥2/)
    expect(() => freshSeedPoolsOf({ entropyHex: ENTROPY_A, gamesPerOpponentPerRound: 3 })).toThrow(/偶数且 ≥2/)
  })
})

describe("seedProvenanceOf：熵来源", () => {
  it("缺省 = fresh，用 crypto 熵（两次必不同），不是时钟", () => {
    const a = seedProvenanceOf({})
    const b = seedProvenanceOf({})
    expect(a.source).toBe("fresh")
    expect(a.entropyHex).toMatch(/^[0-9a-f]{64}$/)
    expect(a.deterministicSeed).toBeUndefined()
    expect(a.entropyHex).not.toBe(b.entropyHex)
    // 熵里不含时间戳形态（同一毫秒内两次也不同即为证据）
    expect(a.entropyHex).not.toBe(b.entropyHex)
  })

  it("deterministicSeed ⇒ 稳定派生（同串同熵、异串异熵）", () => {
    const a1 = seedProvenanceOf({ deterministicSeed: "offline-1" })
    const a2 = seedProvenanceOf({ deterministicSeed: "offline-1" })
    const b = seedProvenanceOf({ deterministicSeed: "offline-2" })
    expect(a1.source).toBe("deterministic")
    expect(a1.entropyHex).toBe(a2.entropyHex)
    expect(a1.entropyHex).not.toBe(b.entropyHex)
    expect(a1.deterministicSeed).toBe("offline-1")
  })

  it("seedEntropyHex 直接重放（并标记 replayedEntropy）", () => {
    const p = seedProvenanceOf({ seedEntropyHex: ENTROPY_A })
    expect(p.source).toBe("deterministic")
    expect(p.entropyHex).toBe(ENTROPY_A)
    expect(p.replayedEntropy).toBe(true)
  })

  it("两个复现入口互斥；空串/非法形态 fail closed", () => {
    expect(() => seedProvenanceOf({ deterministicSeed: "x", seedEntropyHex: ENTROPY_A })).toThrow(/只能给一个/)
    expect(() => seedProvenanceOf({ deterministicSeed: "   " })).toThrow(/不能为空/)
    expect(() => seedProvenanceOf({ seedEntropyHex: "not-hex" })).toThrow(/≥32 位小写十六进制/)
  })
})

describe("live 模型拒绝 deterministic 参数", () => {
  it("只有离线 mock 模型不是 live", () => {
    expect(isLiveSmokeModel(V3_SMOKE_DEFAULT_MODEL)).toBe(false)
    expect(isLiveSmokeModel(V3_SMOKE_FLASH_MODEL)).toBe(true)
    expect(isLiveSmokeModel("any-other-model")).toBe(true)
  })

  it("live 模型 + deterministicSeed/seedEntropyHex ⇒ 构造前就抛", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-smoke-live-"))
    try {
      await expect(buildV3SmokeInputs({
        outRoot: root,
        runId: "live-det",
        model: V3_SMOKE_FLASH_MODEL,
        deterministicSeed: "repro",
      })).rejects.toThrow(/不接受 deterministic/)
      await expect(buildV3SmokeInputs({
        outRoot: root,
        runId: "live-ent",
        model: V3_SMOKE_FLASH_MODEL,
        seedEntropyHex: ENTROPY_A,
      })).rejects.toThrow(/不接受 deterministic/)
      // 离线模型则允许（下面端到端用例覆盖；这里只查不抛 deterministic 相关错误）
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("端到端：两次独立 run 的种子互异 + 可离线重放", () => {
  let root: string
  let runA: V3SmokeInputs
  let runB: V3SmokeInputs

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "v3-smoke-seeds-"))
    runA = await buildV3SmokeInputs({ outRoot: join(root, "a"), runId: "run-a" })
    runB = await buildV3SmokeInputs({ outRoot: join(root, "b"), runId: "run-b" })
  }, 120_000)

  afterAll(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  })

  it("两次 run 的熵与全部种子互不相同（实战全新种子）", () => {
    expect(runA.seeds.source).toBe("fresh")
    expect(runB.seeds.source).toBe("fresh")
    expect(runA.seeds.entropyHex).toMatch(/^[0-9a-f]{64}$/)
    expect(runA.seeds.entropyHex).not.toBe(runB.seeds.entropyHex)
    const seedsA = Object.values(runA.seeds.rawSeeds).flat()
    const seedsB = Object.values(runB.seeds.rawSeeds).flat()
    expect(seedsA.length).toBeGreaterThan(0)
    expect(seedsA.filter((seed) => seedsB.includes(seed))).toEqual([])
    // 都不在历史夹具区
    for (const seed of [...seedsA, ...seedsB]) {
      expect(seed < V3_SMOKE_FIXTURE_SEED_REGION.min || seed > V3_SMOKE_FIXTURE_SEED_REGION.max).toBe(true)
    }
    expect(runA.seeds.fixtureRegionAvoided).toBe(true)
    expect(runA.seeds.attempts).toBeGreaterThanOrEqual(1)
  })

  it("落盘的 seed-pools.json 与回执 rawSeeds 一致，且通过 seed-pools 校验", async () => {
    const raw = JSON.parse(await readFile(runA.seedPoolsPath, "utf-8")) as SeedPoolsV1
    const check = validateSeedPoolsV1(raw)
    expect(check.errors).toEqual([])
    const byId = new Map(raw.pools.map((pool) => [pool.id, pool]))
    for (const [id, seeds] of Object.entries(runA.seeds.rawSeeds)) {
      expect(byId.get(id)!.rawSeeds, id).toEqual(seeds)
    }
    // frozenAt 是元数据（真实 run 起始时间），不是生成器里的占位值
    expect(raw.frozenAt).not.toBe(SEED_POOLS_FROZEN_AT)
    expect(Number.isNaN(Date.parse(raw.frozenAt))).toBe(false)
  })

  it("用回执里的熵离线重放 ⇒ 逐字节相同的 seed-pools.json（reproducible testimony）", async () => {
    const original = await readFile(runA.seedPoolsPath, "utf-8")
    const replay = await buildV3SmokeInputs({
      outRoot: join(root, "replay"),
      runId: "run-a-replay",
      seedEntropyHex: runA.seeds.entropyHex,
    })
    const replayed = await readFile(replay.seedPoolsPath, "utf-8")
    // 只有 frozenAt（元数据）不同；种子与派生值必须逐字节相同
    const strip = (text: string): string => JSON.stringify({ ...JSON.parse(text), frozenAt: "#" })
    expect(strip(replayed)).toBe(strip(original))
    expect(replay.seeds.source).toBe("deterministic")
    expect(replay.seeds.replayedEntropy).toBe(true)
    expect(replay.seeds.rawSeeds).toEqual(runA.seeds.rawSeeds)
  }, 120_000)

  it("deterministicSeed 也可复现，且与 fresh 的种子空间不冲突", async () => {
    const first = await buildV3SmokeInputs({ outRoot: join(root, "det1"), runId: "det-1", deterministicSeed: "repro-42" })
    const second = await buildV3SmokeInputs({ outRoot: join(root, "det2"), runId: "det-2", deterministicSeed: "repro-42" })
    expect(first.seeds.rawSeeds).toEqual(second.seeds.rawSeeds)
    expect(first.seeds.deterministicSeed).toBe("repro-42")
    // 与 fresh run 不共用种子
    const fresh = Object.values(runA.seeds.rawSeeds).flat()
    expect(Object.values(first.seeds.rawSeeds).flat().filter((seed) => fresh.includes(seed))).toEqual([])
  }, 120_000)
})

describe("CLI 旗标", () => {
  it("解析 --deterministic-seed / --seed-entropy", () => {
    expect(parseV3SmokeInputsArgs(["--deterministic-seed", "abc"]).deterministicSeed).toBe("abc")
    expect(parseV3SmokeInputsArgs(["--seed-entropy", ENTROPY_A]).seedEntropyHex).toBe(ENTROPY_A)
    // 未给则不出现在选项里（不污染缺省路径）
    const bare = parseV3SmokeInputsArgs([])
    expect(bare.deterministicSeed).toBeUndefined()
    expect(bare.seedEntropyHex).toBeUndefined()
  })

  it("未知旗标仍按 usage 拒绝", () => {
    expect(() => parseV3SmokeInputsArgs(["--nope", "x"])).toThrow(/usage/)
  })
})
