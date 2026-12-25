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
 * v3-config 测试：**fail closed** 用例矩阵。
 *
 * 组织方式（每条判据一组，正例 + 负例）：
 * 1. 结构解析：未知键/必填/枚举/唯一性/population↔arm 耦合/阶段名（Q 固定 16、C 偶数 32–48）；
 * 2. 轮次计划：E_0 必须存在、V_0..V_rounds、E_1..E_rounds、**轮换含 r=1**、多余轮换、H 唯一；
 * 3. CRN：偶数 ≥2（两座一对）、容量按配对计（/=2，覆盖全部抽种池、不含 H；Me 的 E 池
 *    另需按 round-robin 覆盖 C）、预算门对齐单线真实日程 `(2 + 3 × rounds) × per × roster`、
 *    Me 按 NE/ME 阶段节律给**精确保守上界**（Q 固定 16、C 缺省 32、ME 子代 ≤2）；
 * 4. 访问计划：V 只评级、H 只一次、角色映射；
 * 5. 对照：**逐对**比较 pools/refs/metrics/models/caps、outDir 互异、models 按 fallback 归一、
 *    同架构对连 rounds 也比、跨架构 rounds 可不同、population 只在 Me×Me 之间比；
 * 6. 路径解析：相对 workspace root，空 root 抛错；
 * 7. 冻结凭据：规范序列化幂等、语义等价（省略 vs 显式写同模型/同阶段名）同 id。
 *
 * 全部零 IO：`decodeDeck` 注入桩函数，pool 配置用 `deriveGameSeeds` 现场构造（与
 * seed-pools 测试同口径，派生值必须可重算）。
 */

import { describe, expect, it } from "vitest"
import { deriveGameSeeds, type GameSeedDerivation } from "@gi-tcg/core"
import {
  parseV3Config,
  resolveV3Config,
  validateV3Config,
  v3ArmPartsOf,
  v3ArmRuleCorMax,
  v3ArmUsesProbTool,
  v3ComparisonErrors,
  v3ConfigCanonicalOf,
  v3ConfigIdOf,
  v3ConfigRunIdentityOf,
  v3EffectiveAuthorTurnsOf,
  v3EffectiveFastTurnsOf,
  v3EffectiveRewriteTurnsOf,
  v3EffectiveModelBudgetsOf,
  v3EvolutionOpponentsOf,
  v3GameCostBreakdownOf,
  v3PopulationCostScheduleOf,
  v3PopulationStageOf,
  v3ResolvePathsOf,
  v3RoundScheduleOf,
  v3SeedAccessPlanOf,
  v3StagesOf,
  V3_COLD_START_EVALUATIONS,
  V3_PER_ROUND_EVALUATIONS,
  V3_ARMS,
  V3_EXTRA_ARMS,
  V3_CONFIG_SCHEMA,
  V3_CONFIRM_GAMES_DEFAULT,
  V3_ME_MAX_CHILDREN,
  V3_REWRITE_TURNS_DEFAULT,
  V3_REWRITE_TURNS_MIN,
  V3_QUICK_GAMES,
  V3_SEATS_PER_SEED,
  type V3ConfigV1,
} from "./v3-config.js"
import { parseSeedPoolsV1, validateSeedPoolsV1, type SeedPoolRole, type SeedPoolV1, type SeedPoolsV1 } from "../seed-pools.js"
import { V4_RUN_CONFIG_SCHEMA } from "./v4-behavior-id.js"
import { TURN_SOLVER_VERSION } from "./turn-solver-config.js"

const FROZEN_AT = "2026-12-04T00:00:00.000Z"
const GAME_VERSION = "v6.6.0"

// ── 夹具 ──────────────────────────────────────────────────────────────────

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

function seedsOf(base: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => base + index)
}

/**
 * 两代池配置：E_0 / V_0..V_2 / E_1..E_2 / H，轮换 E_r = V_{r-1} 的种子清单完全相等。
 *
 * 种子段刻意完全不相交（跨池互斥是 seed-pools 的判据，本测试只保证夹具合法）：
 * E_0=30xxxx、V_0/E_1=10xxxx、V_1/E_2=20x000、V_2=40xxxx、H=50xxxx。
 *
 * `seedCount` 缺省 8：Me 的 E 池容量要覆盖 `C=32 场 = 16 对 ÷ 2 个训练对手 = 8 个 seed`
 * 的 round-robin 摊分；测 C=48 时用 12。
 */
function validPools(rounds = 2, seedCount = 8): SeedPoolsV1 {
  const pools: SeedPoolV1[] = [
    poolOf("E0", "evidence", 0, seedsOf(300_000, seedCount)),
    poolOf("V0", "rating", 0, seedsOf(100_000, seedCount)),
    poolOf("E1", "evidence", 1, seedsOf(100_000, seedCount)),
  ]
  const rotation = [{ round: 1, evidencePoolId: "E1", ratingPoolId: "V0" }]
  for (let r = 2; r <= rounds; r++) {
    const rating = `V${r - 1}`
    const evidence = `E${r}`
    const seeds = seedsOf(200_000 + r * 1_000, seedCount)
    pools.push(poolOf(rating, "rating", r - 1, seeds))
    pools.push(poolOf(evidence, "evidence", r, seeds))
    rotation.push({ round: r, evidencePoolId: evidence, ratingPoolId: rating })
  }
  pools.push(poolOf(`V${rounds}`, "rating", rounds, seedsOf(400_000, seedCount)))
  pools.push(poolOf("H", "heldout", null, seedsOf(500_000, seedCount)))
  return {
    schema: "seed-pools/1",
    deriveVersion: deriveGameSeeds(1).deriveVersion,
    frozenAt: FROZEN_AT,
    pools,
    rotation,
  }
}

/** 分享码桩：`deck-<label>-<n>` → n 个角色（默认 3）；其他形态解不出 */
function stubDecode(code: string): { characters: number[]; cards: number[] } | null {
  const m = /^deck-([A-Za-z]+)-(\d)$/.exec(code)
  if (!m) return null
  const n = Number(m[2])
  return { characters: Array.from({ length: n }, (_, i) => 1100 + i), cards: [] }
}

function opponent(id: string, deckLabel: string, planTag: string): Record<string, unknown> {
  return {
    id,
    deckCode: `deck-${deckLabel}-3`,
    planPath: `frozen/plans/${planTag}.json`,
    planId: `plan-${planTag}`,
  }
}

/** 合法 raw 配置（rounds=2、Me 臂）；各用例用 spread 覆盖单点 */
function rawConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: V3_CONFIG_SCHEMA,
    runId: "run-a",
    arm: "v3-me-tool",
    gameVersion: GAME_VERSION,
    rounds: 2,
    deckCode: "deck-ours-3",
    outDir: "output/v3/run-a",
    seedPoolsPath: "configs/seed-pools.json",
    publicOpponents: [opponent("pub-shu", "shu", "pub1"), opponent("pub-huo", "huo", "pub2")],
    evolutionOpponents: [
      { id: "trainA", opponents: [opponent("trA-1", "trA", "tr1"), opponent("trA-2", "trB", "tr2")] },
    ],
    crn: { gamesPerOpponentPerRound: 4, seedsFromEvidencePool: true },
    caps: { games: 100000, calls: 1000, tokens: 10_000_000 },
    models: {
      author: { model: "deepseek-v4" },
      reflect: { model: "deepseek-v4" },
      rewrite: { model: "deepseek-v4" },
      metaInsight: { model: "deepseek-v4" },
      crossover: { model: "deepseek-v4" },
    },
    metrics: { setPath: "configs/metrics.json", metricIds: ["burst_by_r2", "route_hit"] },
    population: { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 },
    comparisonGroup: "cmp1",
    ...over,
  }
}

function parsed(over: Record<string, unknown> = {}): V3ConfigV1 {
  const result = parseV3Config(rawConfig(over))
  if (result.config === null) throw new Error(`fixture invalid: ${result.errors.join("; ")}`)
  return result.config
}

/** 直接解析一个**完整**原始对象（不合并默认值——用于故意删键的用例） */
function parseRaw(raw: Record<string, unknown>): V3ConfigV1 {
  const result = parseV3Config(raw)
  if (result.config === null) throw new Error(`fixture invalid: ${result.errors.join("; ")}`)
  return result.config
}

/** 去掉某些顶层键后的完整原始配置（不回流默认值） */
function rawWithout(...keys: string[]): Record<string, unknown> {
  const raw = rawConfig() as Record<string, unknown>
  for (const key of keys) delete raw[key]
  return raw
}

function errorsOf(
  over: Record<string, unknown> = {},
  pools: SeedPoolsV1 = validPools(),
  rounds = 2,
  rawBase?: Record<string, unknown>,
): string[] {
  const base = rawBase ?? (rawConfig() as Record<string, unknown>)
  const result = resolveV3Config({ ...base, rounds, ...over }, {
    seedPools: pools,
    decodeDeck: stubDecode,
    workspaceRoot: "/ws",
  })
  return result.errors
}

function expectError(over: Record<string, unknown>, pattern: RegExp, pools: SeedPoolsV1 = validPools(), rounds = 2): void {
  const errors = errorsOf(over, pools, rounds)
  expect(errors.length, `期望报错，实际无错误：${JSON.stringify(over).slice(0, 120)}`).toBeGreaterThan(0)
  expect(errors.join("\n")).toMatch(pattern)
}

// ── 1. 正例 ───────────────────────────────────────────────────────────────

describe("v3-config 正例：完整清单通过并解出轮次计划", () => {
  it("v3-me-tool / rounds=2：ok、无 error、schedule 完整、gameCost 三项齐备", () => {
    const result = resolveV3Config(rawConfig(), { seedPools: validPools(), decodeDeck: stubDecode, workspaceRoot: "/ws" })
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.config?.arm).toBe("v3-me-tool")
    // E_0 + E_1=V_0 + E_2=V_1；H 唯一；V_2 最后一代
    expect(result.schedule).toEqual({
      rounds: 2,
      coldStart: { evidencePoolId: "E0" },
      entries: [
        { round: 1, evidencePoolId: "E1", ratingPoolId: "V0" },
        { round: 2, evidencePoolId: "E2", ratingPoolId: "V1" },
      ],
      finalRatingPoolId: "V2",
      heldoutPoolId: "H",
    })
    const cost = result.config ? v3GameCostBreakdownOf(result.config) : null
    expect(cost).not.toBeNull()
    // Me：按真实阶段节律算保守上界（Q=16/C=32 缺省，n0=4/k=3/npop=3，2 个 NE 代，
    // per=4，roster=训练 2 + 公参 2）
    expect(cost!.kind).toBe("population")
    expect(cost!.precision).toBe("exact")
    expect(cost!.bound).toBe("conservative-upper")
    expect(cost!.total).toBe(800)
    expect(cost!.population).toMatchObject({
      quickGames: 16,
      confirmGames: 32,
      initialPopulation: 4,
      parentPool: 3,
      neChildrenPerGeneration: 3,
      meChildrenPerGeneration: 2,
      neGenerations: 2,
      meGenerations: 0,
      coldStartGames: 4 * (32 + 2 * 4), // 160（最坏情况崩溃过滤器 0 淘汰）
      evolutionGames: 2 * (4 + 3) * (32 + 2 * 4), // 560
      singlesValidationGames: 32, // rounds=2 / period=2 ⇒ 仅 g2 一次完整 C 配对验证
      ratingGames: (2 + 1) * 4 * (2 + 2), // 48
      total: 800,
    })
    // Me 的 evaluations 只描述 V 评级流：每代全 roster 一次
    expect(cost!.evaluations).toBe(3)
    expect(cost!.population!.ratingGames).toBe(cost!.evaluations * cost!.gamesPerEvaluation)
  })

  it("四个臂都能解析；Me 臂需要 population、单线臂必须缺席", () => {
    expect(V3_ARMS.map((arm) => v3ArmPartsOf(arm))).toEqual([
      { arm: "v3-mental", line: "single", tool: "mental", population: false },
      { arm: "v3-tool", line: "single", tool: "tool", population: false },
      { arm: "v3-me-mental", line: "me", tool: "mental", population: true },
      { arm: "v3-me-tool", line: "me", tool: "tool", population: true },
    ])
    for (const arm of ["v3-mental", "v3-tool"]) {
      const { population: _drop, ...rest } = rawConfig({ arm }) as Record<string, unknown>
      expect(parseV3Config(rest).config?.arm).toBe(arm)
    }
    for (const arm of ["v3-me-mental", "v3-me-tool"]) {
      expect(parseV3Config(rawConfig({ arm })).config?.arm).toBe(arm)
    }
  })

  it("rounds=1 允许（小额 smoke）但给 warning；轮换 r=1 仍然强制", () => {
    const pools = validPools(1)
    // rounds=1 的池：E_0、V_0、E_1(=V_0)、V_1、H
    const result = resolveV3Config(rawConfig({ rounds: 1 }), { seedPools: pools, decodeDeck: stubDecode })
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.warnings.join("\n")).toMatch(/rounds=1 是小额 smoke/)
    expect(result.schedule?.entries).toEqual([{ round: 1, evidencePoolId: "E1", ratingPoolId: "V0" }])
    expect(result.schedule?.finalRatingPoolId).toBe("V1")
  })

  it("evolutionOpponents 支持多组，扁平化后逐组可追溯", () => {
    const config = parsed({
      evolutionOpponents: [
        { id: "trainA", opponents: [opponent("trA-1", "trA", "tr1"), opponent("trA-2", "trB", "tr2")] },
        { id: "guardB", opponents: [opponent("gd-1", "gdA", "gd1")] },
      ],
    })
    expect(config.evolutionOpponents.map((group) => group.id)).toEqual(["trainA", "guardB"])
    expect(v3EvolutionOpponentsOf(config).map((item) => item.id)).toEqual(["trA-1", "trA-2", "gd-1"])
  })
})

// ── 2. 结构 fail closed ───────────────────────────────────────────────────

describe("v3-config 结构 fail closed", () => {
  it("未知键一律拒绝（顶层与各子对象）", () => {
    expect(parseV3Config(rawConfig({ extraKey: 1 })).errors.join("\n")).toMatch(/extraKey 是未知键/)
    expect(parseV3Config(rawConfig({ crn: { gamesPerOpponentPerRound: 4, seedsFromEvidencePool: true, extra: 1 } })).errors.join("\n"))
      .toMatch(/crn\.extra 是未知键/)
    expect(parseV3Config(rawConfig({ caps: { games: 1, calls: 1, tokens: 1, extra: 1 } })).errors.join("\n"))
      .toMatch(/caps\.extra 是未知键/)
    expect(parseV3Config(rawConfig({
      publicOpponents: [opponent("pub-shu", "shu", "pub1"), { ...opponent("pub-huo", "huo", "pub2"), extra: 1 }],
    })).errors.join("\n")).toMatch(/extra 是未知键/)
  })

  it("schema / arm / runId / rounds 形态", () => {
    expect(parseV3Config(rawConfig({ schema: "v3/0" })).errors.join("\n")).toMatch(/schema 必须是/)
    expect(parseV3Config(rawConfig({ arm: "v3-mental-tool" })).errors.join("\n")).toMatch(/arm 必须是/)
    expect(parseV3Config(rawConfig({ runId: "1bad" })).errors.join("\n")).toMatch(/runId 非法/)
    expect(parseV3Config(rawConfig({ rounds: 0 })).errors.join("\n")).toMatch(/rounds 必须是 ≥1 的整数/)
    expect(parseV3Config(rawConfig({ rounds: 1.5 })).errors.join("\n")).toMatch(/rounds 必须是 ≥1 的整数/)
    expect(parseV3Config(rawConfig({ rewriteTurns: 2 })).errors.join("\n")).toMatch(/rewriteTurns 必须是 ≥3 的整数/)
  })

  it("authorTurns：≥3 的整数；缺省不写（生效 9）", () => {
    expect(parsed({ authorTurns: 9 }).authorTurns).toBe(9)
    expect(parsed({ authorTurns: 12 }).authorTurns).toBe(12)
    expect(parseV3Config(rawConfig({ authorTurns: 2 })).errors.join("\n")).toMatch(/authorTurns 必须是 ≥3 的整数/)
    expect(parseV3Config(rawConfig({ authorTurns: 2.5 })).errors.join("\n")).toMatch(/authorTurns 必须是 ≥3 的整数/)
    expect(parseV3Config(rawConfig({ authorTurns: "9" })).errors.join("\n")).toMatch(/authorTurns 必须是 ≥3 的整数/)
    expect(parsed().authorTurns).toBeUndefined()
  })

  it("fastTurns：默认 8，可覆盖，最低 3", () => {
    expect(parsed().fastTurns).toBeUndefined()
    expect(parsed({ fastTurns: 8 }).fastTurns).toBe(8)
    expect(parsed({ fastTurns: 12 }).fastTurns).toBe(12)
    expect(parseV3Config(rawConfig({ fastTurns: 2 })).errors.join("\n")).toMatch(/fastTurns 必须是 ≥3 的整数/)
    expect(parseV3Config(rawConfig({ fastTurns: 2.5 })).errors.join("\n")).toMatch(/fastTurns 必须是 ≥3 的整数/)
  })

  it("population ↔ arm 耦合（Me 必填、单线必须缺席）", () => {
    const { population: _drop, ...withoutPopulation } = rawConfig() as Record<string, unknown>
    expect(parseV3Config(withoutPopulation).errors.join("\n")).toMatch(/population 必填/)
    expect(parseV3Config(rawConfig({ arm: "v3-tool" })).errors.join("\n")).toMatch(/population 必须缺席/)
  })

  it("population 判据：k≥3、k≤n0、pcEnd≤pcStart", () => {
    expect(parseV3Config(rawConfig({ population: { n0: 4, npop: 3, k: 2, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 } }))
      .errors.join("\n")).toMatch(/k 必须 ≥3/)
    expect(parseV3Config(rawConfig({ population: { n0: 3, npop: 2, k: 4, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 } }))
      .errors.join("\n")).toMatch(/k（4）不得大于 n0（3）/)
    expect(parseV3Config(rawConfig({ population: { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.5, pcEnd: 0.7 } }))
      .errors.join("\n")).toMatch(/pcEnd（0.7）不得大于 pcStart（0.5）/)
    expect(parseV3Config(rawConfig({ population: { n0: 4, npop: 3, k: 3, neRounds: 0, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 } }))
      .errors.join("\n")).toMatch(/neRounds 必须是 ≥1 的整数/)
  })

  it("population 阶段名：Q 固定 16；C 是 32–48 的偶数（缺省 32）", () => {
    const population = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
      n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5, ...over,
    })
    // 缺省：不写字段，语义按 16 / 32 落定
    const defaults = parsed()
    expect(defaults.population?.quickGames).toBeUndefined()
    expect(defaults.population?.confirmGames).toBeUndefined()
    expect(V3_QUICK_GAMES).toBe(16)
    expect(V3_CONFIRM_GAMES_DEFAULT).toBe(32)
    expect(v3StagesOf(defaults.population!)).toEqual({ quickGames: 16, confirmGames: 32 })
    // Q 只接受 16
    expect(parseV3Config(rawConfig({ population: population({ quickGames: 16 }) })).config?.population?.quickGames).toBe(16)
    for (const bad of [15, 32, 17]) {
      expect(parseV3Config(rawConfig({ population: population({ quickGames: bad }) })).errors.join("\n"))
        .toMatch(/quickGames 必须固定为 16/)
    }
    // C 只接受 32–48 的偶数
    for (const bad of [30, 31, 33, 50]) {
      expect(parseV3Config(rawConfig({ population: population({ confirmGames: bad }) })).errors.join("\n"))
        .toMatch(/confirmGames 必须是 32–48 内的偶数/)
    }
    for (const good of [32, 34, 48]) {
      expect(parseV3Config(rawConfig({ population: population({ confirmGames: good }) })).config?.population?.confirmGames).toBe(good)
    }
    expect(v3StagesOf(parsed({ population: population({ confirmGames: 48 }) }).population!))
      .toEqual({ quickGames: 16, confirmGames: 48 })
    // 语义校验也兜底手工构造的配置（绕过 parse 时不得静默接受非法阶段名）
    const handcrafted = parsed()
    const broken: V3ConfigV1 = {
      ...handcrafted,
      population: { ...handcrafted.population!, quickGames: 15, confirmGames: 33 },
    }
    const validation = validateV3Config(broken, { seedPools: validPools(), decodeDeck: stubDecode })
    expect(validation.errors.join("\n")).toMatch(/quickGames（15）必须固定为 16/)
    expect(validation.errors.join("\n")).toMatch(/confirmGames（33）必须是 32–48 内的偶数/)
  })

  it("阶段节律：NE × neRounds 后接 ME × meRounds（与调度器同判据）", () => {
    const population = parsed().population!
    expect([1, 2, 3, 4, 5, 6, 7].map((generation) => v3PopulationStageOf(population, generation)))
      .toEqual(["ne", "ne", "me", "ne", "ne", "me", "ne"])
    // meRounds=0 时全是 NE（防御性；parse 不接受 0）
    expect([1, 2, 3].map((generation) => v3PopulationStageOf({ ...population, meRounds: 0 }, generation)))
      .toEqual(["ne", "ne", "ne"])
  })

  it("Me 臂手工构造却缺 population：校验器报错而不是抛异常，gameCost 为 null", () => {
    const config = parsed()
    const broken: V3ConfigV1 = { ...config }
    delete (broken as { population?: unknown }).population
    const validation = validateV3Config(broken, { seedPools: validPools(), decodeDeck: stubDecode })
    expect(validation.ok).toBe(false)
    expect(validation.errors.join("\n")).toMatch(/population 必填/)
    expect(validation.gameCost).toBeNull()
  })

  it("crn：偶数 ≥2、seedsFromEvidencePool 必须是字面 true", () => {
    expect(parseV3Config(rawConfig({ crn: { gamesPerOpponentPerRound: 1, seedsFromEvidencePool: true } })).errors.join("\n"))
      .toMatch(/必须 ≥2/)
    expect(parseV3Config(rawConfig({ crn: { gamesPerOpponentPerRound: 3, seedsFromEvidencePool: true } })).errors.join("\n"))
      .toMatch(/必须是偶数/)
    expect(parseV3Config(rawConfig({ crn: { gamesPerOpponentPerRound: 4 } })).errors.join("\n"))
      .toMatch(/seedsFromEvidencePool 必须是字面量 true/)
    expect(parseV3Config(rawConfig({ crn: { gamesPerOpponentPerRound: 4, seedsFromEvidencePool: false } })).errors.join("\n"))
      .toMatch(/seedsFromEvidencePool 必须是字面量 true/)
  })

  it("对手 id 全局唯一（public ∪ evolution）、冻结树不得重复", () => {
    expect(parseV3Config(rawConfig({
      evolutionOpponents: [{ id: "g", opponents: [opponent("pub-shu", "x", "x1")] }],
    })).errors.join("\n")).toMatch(/ref id 必须全局唯一/)
    expect(parseV3Config(rawConfig({
      evolutionOpponents: [{ id: "g", opponents: [opponent("other", "x", "pub1")] }],
    })).errors.join("\n")).toMatch(/同一棵冻结树不能出现两次/)
    expect(parseV3Config(rawConfig({
      evolutionOpponents: [{ id: "g", opponents: [{ ...opponent("other", "x", "x2"), planId: "plan-pub1" }] }],
    })).errors.join("\n")).toMatch(/同一棵冻结树不能出现两次/)
    // 组 id 唯一
    expect(parseV3Config(rawConfig({
      evolutionOpponents: [
        { id: "dup", opponents: [opponent("a1", "a", "a1")] },
        { id: "dup", opponents: [opponent("b1", "b", "b1")] },
      ],
    })).errors.join("\n")).toMatch(/组 id 必须唯一/)
  })

  it("路径形态：绝对路径 / `..` / 反斜杠 一律拒绝", () => {
    for (const bad of ["/abs/path.json", "C:/x.json", "a/../b.json", "a\\b.json", "a//b.json"]) {
      expect(parseV3Config(rawConfig({ outDir: bad })).errors.join("\n"), bad).toMatch(/outDir 必须是相对 workspace root 的路径/)
    }
    expect(parseV3Config(rawConfig({
      publicOpponents: [opponent("pub-shu", "shu", "pub1"), { ...opponent("pub-huo", "huo", "pub2"), planPath: "../x.json" }],
    })).errors.join("\n")).toMatch(/planPath 必须是相对 workspace root 的路径/)
  })

  it("sha256 形态（给了才查）", () => {
    expect(parseV3Config(rawConfig({
      metrics: { setPath: "configs/metrics.json", metricIds: ["m1"], setSha256: "xyz" },
    })).errors.join("\n")).toMatch(/setSha256 必须是 64 位小写十六进制/)
    expect(parseV3Config(rawConfig({
      publicOpponents: [
        { ...opponent("pub-shu", "shu", "pub1"), planSha256: "ABC" },
        opponent("pub-huo", "huo", "pub2"),
      ],
    })).errors.join("\n")).toMatch(/planSha256 必须是 64 位小写十六进制/)
  })

  it("metricIds：非空、唯一、匹配 PLAN_METRIC_ID_RE", () => {
    expect(parseV3Config(rawConfig({ metrics: { setPath: "c/m.json", metricIds: [] } })).errors.join("\n"))
      .toMatch(/metricIds 必须是非空数组/)
    expect(parseV3Config(rawConfig({ metrics: { setPath: "c/m.json", metricIds: ["ok", "ok"] } })).errors.join("\n"))
      .toMatch(/metricIds\[1\] 重复/)
    expect(parseV3Config(rawConfig({ metrics: { setPath: "c/m.json", metricIds: ["1bad"] } })).errors.join("\n"))
      .toMatch(/metricIds\[0\] 非法/)
  })

  it("publicOpponents 少于 2 个、evolutionOpponents 缺组/空组 都拒绝", () => {
    expect(parseV3Config(rawConfig({ publicOpponents: [opponent("only", "shu", "p1")] })).errors.join("\n"))
      .toMatch(/publicOpponents 必须 ≥2 个/)
    expect(parseV3Config(rawConfig({ evolutionOpponents: [] })).errors.join("\n"))
      .toMatch(/evolutionOpponents 必须 ≥1 组/)
    expect(parseV3Config(rawConfig({ evolutionOpponents: [{ id: "g", opponents: [] }] })).errors.join("\n"))
      .toMatch(/opponents 必须是 ≥1 项的数组/)
  })
})

// ── 3. 轮次计划：E_0 / V / E / 轮换（含 r=1）/ H ──────────────────────────

describe("v3-config 轮次计划 fail closed", () => {
  it("E_0 必须存在（冷启动证据池）", () => {
    const pools = validPools()
    const withoutE0: SeedPoolsV1 = { ...pools, pools: pools.pools.filter((pool) => pool.id !== "E0") }
    expectError({}, /缺 E_0/, withoutE0)
  })

  it("V_0..V_rounds 缺一即报（含最后一代 V_rounds）", () => {
    const pools = validPools()
    const withoutV0: SeedPoolsV1 = { ...pools, pools: pools.pools.filter((pool) => pool.id !== "V0") }
    expectError({}, /缺 V_0/, withoutV0)
    const withoutV2: SeedPoolsV1 = { ...pools, pools: pools.pools.filter((pool) => pool.id !== "V2") }
    expectError({}, /缺 V_2/, withoutV2)
  })

  it("E_1..E_rounds 缺一即报", () => {
    const pools = validPools()
    const withoutE2: SeedPoolsV1 = { ...pools, pools: pools.pools.filter((pool) => pool.id !== "E2") }
    expectError({}, /缺 E_2/, withoutE2)
  })

  it("**轮换含 r=1**：只声明 r=2 也必须报错（seed-pools 自己只强制 r≥2）", () => {
    const pools = validPools()
    const onlyR2: SeedPoolsV1 = { ...pools, rotation: pools.rotation.filter((entry) => entry.round !== 1) }
    const errors = errorsOf({}, onlyR2)
    expect(errors.join("\n")).toMatch(/轮换不完整：缺第 1 代的 rotation 声明/)
    expect(errors.join("\n")).toMatch(/r=1 同样必须声明/)
  })

  it("超出 rounds 但不构成连续完整长周期池的轮换仍拒绝", () => {
    const pools = validPools(1)
    // 这条 r=2 错配 E1/V0，且没有 E2/V1/V2，不能借共享长周期池规则通过。
    const extra = { ...pools, rotation: [...pools.rotation, { round: 2, evidencePoolId: "E1", ratingPoolId: "V0" }] }
    const errors = errorsOf({ rounds: 1 }, extra, 1)
    expect(errors.join("\n")).toMatch(/超出本 run 的演化轮数 1\.\.1/)
    // 连续轮换里跳代同样拒绝，不能只靠“存在更长的 r”就放行。
    const skipped = validPools(3)
    const nonContinuous = { ...skipped, rotation: skipped.rotation.filter((entry) => entry.round !== 2) }
    expect(errorsOf({ rounds: 1 }, nonContinuous, 1).join("\n")).toMatch(/超出本 run 的演化轮数 1\.\.1/)
  })

  it("同一份 E0..E8 / V0..V8 / H 长周期池允许 Single rounds=8 与 Me rounds=3 各取前缀", () => {
    const pools = validPools(8)
    const singleRaw = { ...rawWithout("population"), arm: "v3-mental", runId: "single-8", outDir: "output/single-8", rounds: 8 }
    const meRaw = rawConfig({ arm: "v3-me-tool", runId: "me-3", outDir: "output/me-3", rounds: 3 })
    const single = resolveV3Config(singleRaw, { seedPools: pools, decodeDeck: stubDecode, workspaceRoot: "/ws" })
    const me = resolveV3Config(meRaw, { seedPools: pools, decodeDeck: stubDecode, workspaceRoot: "/ws" })
    expect(single.errors).toEqual([])
    expect(me.errors).toEqual([])
    expect(single.schedule?.entries.map((entry) => entry.round)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(me.schedule?.entries.map((entry) => entry.round)).toEqual([1, 2, 3])
    expect(me.schedule?.finalRatingPoolId).toBe("V3")
    expect(v3SeedAccessPlanOf(me.schedule!).filter((step) => step.consumer === "reflect").map((step) => step.poolId))
      .toEqual(["E0", "E1", "E2", "E3"])
    expect(v3SeedAccessPlanOf(me.schedule!).filter((step) => step.consumer === "rating").map((step) => step.poolId))
      .toEqual(["V0", "V1", "V2", "V3"])
    expect(v3ComparisonErrors([single.config!, me.config!])).toEqual([])
  })

  it("H 恰好一个（缺 / 两个都报）", () => {
    const pools = validPools()
    expectError({}, /缺 H/, { ...pools, pools: pools.pools.filter((pool) => pool.role !== "heldout") })
    expectError({}, /H 必须恰好一个/, {
      ...pools,
      pools: [...pools.pools, poolOf("H2", "heldout", null, [6001, 6002])],
    })
  })

  it("同一代同类池不唯一 ⇒ 歧义报错", () => {
    const pools = validPools()
    expectError({}, /不唯一/, { ...pools, pools: [...pools.pools, poolOf("E0b", "evidence", 0, [7001, 7002])] })
  })

  it("schedule 直接调用也 fail closed（items.length !== rounds ⇒ null）", () => {
    const errors: string[] = []
    const schedule = v3RoundScheduleOf(3, validPools(2), errors)
    expect(schedule).toBeNull()
    expect(errors.join("\n")).toMatch(/缺 V_3|缺 E_3/)
  })
})

// ── 4. 访问计划：V 只评级 / H 只一次 ──────────────────────────────────────

describe("v3-config 访问计划", () => {
  it("reflect 只拿 E、rating 只拿 V、final-analysis 只拿 H（H 出现一次）", () => {
    const result = resolveV3Config(rawConfig(), { seedPools: validPools(), decodeDeck: stubDecode })
    const steps = v3SeedAccessPlanOf(result.schedule!)
    expect(steps.filter((step) => step.consumer === "reflect").map((step) => step.poolId))
      .toEqual(["E0", "E1", "E2"])
    expect(steps.filter((step) => step.consumer === "rating").map((step) => step.poolId))
      .toEqual(["V0", "V1", "V2"])
    expect(steps.filter((step) => step.consumer === "final-analysis")).toEqual([
      { consumer: "final-analysis", round: null, poolId: "H", role: "heldout" },
    ])
    // 每个学生都在自己的角色域内
    for (const step of steps) {
      if (step.consumer === "reflect") expect(step.role).toBe("evidence")
      if (step.consumer === "rating") expect(step.role).toBe("rating")
      if (step.consumer === "final-analysis") expect(step.role).toBe("heldout")
    }
  })

  it("V 被当成证据池（角色错配）⇒ seed-pools 的轮换/角色校验报错，不漏过", () => {
    const pools = validPools()
    // 把 E_1 的 role 改成 rating（同时保留轮换声明）⇒ 轮换要求 evidence 角色
    const mutated: SeedPoolsV1 = {
      ...pools,
      pools: pools.pools.map((pool) => (pool.id === "E1" ? { ...pool, role: "rating" as SeedPoolRole } : pool)),
    }
    const errors = errorsOf({}, mutated)
    expect(errors.join("\n")).toMatch(/E1|不是 evidence|缺 E_1/)
  })
})

// ── 5. CRN：两座口径、容量、预算门三项 ──────────────────────────────────

describe("v3-config CRN 与预算门", () => {
  it("容量按配对计：单线只需 per/2 个 seed；Me 的 E 池还要够 C 的 round-robin", () => {
    expect(V3_SEATS_PER_SEED).toBe(2)
    // 单线：per=4 ⇒ 每个池 2 个 seed 就够（同组种子在所有对手上复用）
    const smallPools = validPools(2, 2)
    expect(errorsOf({}, smallPools, 2, { ...rawWithout("population"), arm: "v3-tool" })).toEqual([])
    // Me：E 池 2 个不够——C=32 场 = 16 对，摊到 2 个训练对手 ⇒ 至少 8 个 seed
    expect(errorsOf({}, smallPools).join("\n")).toMatch(/E0 只有 2 个 raw seed，不足 8 个/)
    // 8 个刚好覆盖（8 seed × 2 对手 = 16 对 = 32 场）
    expect(errorsOf({}, validPools(2, 8))).toEqual([])
    // 少一个（7 个）⇒ 7 × 2 = 14 对 = 28 场 < C=32
    expect(errorsOf({}, validPools(2, 7)).join("\n")).toMatch(/E0 只有 7 个 raw seed，不足 8 个/)
  })

  it("Me 的 E 容量随训练对手数下降（round-robin 摊到全部对手）；单线不因对手数放大", () => {
    // 3 个训练对手 ⇒ ceil(32 / (2×3)) = 6 个 seed 即可
    const six = validPools(2, 6)
    const threeOpponents = rawConfig({
      evolutionOpponents: [{
        id: "trainA",
        opponents: [opponent("a1", "a", "t1"), opponent("a2", "b", "t2"), opponent("a3", "c", "t3")],
      }],
    })
    expect(resolveV3Config(threeOpponents, { seedPools: six, decodeDeck: stubDecode }).errors).toEqual([])
    // 同一份 6-seed 池在 2 个训练对手下不够（ceil(32/(2×2)) = 8）
    expect(errorsOf({}, six).join("\n")).toMatch(/E0 只有 6 个 raw seed，不足 8 个/)
    // 单线不乘对手数：2 个 seed 即可，训练对手 3 个也一样
    expect(errorsOf({}, validPools(2, 2), 2, {
      ...rawWithout("population"),
      arm: "v3-tool",
      evolutionOpponents: [{
        id: "trainA",
        opponents: [opponent("a1", "a", "t1"), opponent("a2", "b", "t2"), opponent("a3", "c", "t3")],
      }],
    })).toEqual([])
  })

  it("单线预算门 = (2 + 3×rounds) × per × roster（与 runV3Cycle 真实日程逐项对齐）", () => {
    // 单线臂：roster = 训练 2 + 公共 2 = 4；per = 4；rounds = 2 ⇒ (2 + 3×2) × 4 × 4 = 128
    const config = parseRaw({ ...rawWithout("population"), arm: "v3-tool" })
    const cost = v3GameCostBreakdownOf(config)
    expect(cost.precision).toBe("exact")
    expect(cost.coldStartEvaluations).toBe(V3_COLD_START_EVALUATIONS)
    expect(cost.perRoundEvaluations).toBe(V3_PER_ROUND_EVALUATIONS)
    expect(cost.evaluations).toBe(V3_COLD_START_EVALUATIONS + V3_PER_ROUND_EVALUATIONS * 2)
    expect(cost.gamesPerEvaluation).toBe(4 * 4)
    expect(cost.total).toBe((2 + 3 * 2) * 4 * (2 + 2))
    // rounds 变化按 3 × per × roster 线性增长
    const oneRound = v3GameCostBreakdownOf(parseRaw({ ...rawWithout("population"), arm: "v3-tool", rounds: 1 }))
    expect(oneRound.total).toBe((2 + 3 * 1) * 4 * (2 + 2))
  })

  it("Me 的保守上界按 NE/ME 阶段逐代计（ME 代子代按 ≤2 的上限）", () => {
    const twoNe = v3GameCostBreakdownOf(parsed())
    // rounds=3：g1 NE、g2 NE、g3 ME ⇒ 2 个 NE 代 + 1 个 ME 代
    const withMe = v3GameCostBreakdownOf(parsed({ rounds: 3 }))
    const schedule = withMe.population!
    expect(schedule.neGenerations).toBe(2)
    expect(schedule.meGenerations).toBe(1)
    expect(schedule.meChildrenPerGeneration).toBe(V3_ME_MAX_CHILDREN)
    // g0：最坏情况崩溃过滤器 0 淘汰 ⇒ 全部 N0 补 C−Q 与公参
    expect(schedule.coldStartGames).toBe(4 * (32 + 2 * 4))
    // 每代上界 = (K+1 + 子代) × (Q + (C−Q) + 公参)
    const perGeneration = (children: number): number => (4 + children) * (32 + 2 * 4)
    expect(schedule.evolutionGames).toBe(2 * perGeneration(3) + perGeneration(2))
    // 多跑一代的增量 = 该代演化上界 + 一次全 roster 评级
    expect(withMe.total - twoNe.total).toBe(perGeneration(2) + 4 * (2 + 2))
    expect(schedule.singlesValidationGames).toBe(32)
    expect(schedule.total).toBe(schedule.coldStartGames + schedule.evolutionGames + schedule.singlesValidationGames + schedule.ratingGames)
    // 回归：2026-12-25 实跑配置（n0=4,k=3,npop=3,ne=1,me=1,rounds=2,Q=16,C=32,pub=2,per=32）
    // 实跑 1856 局，旧公式仅估 1472 局；新公式上界为 1952 局。
    const e2e = v3GameCostBreakdownOf(parsed({
      rounds: 2,
      evolutionOpponents: [{ id: "train-group", opponents: [opponent("train", "t", "t")] }],
      crn: { gamesPerOpponentPerRound: 32, seedsFromEvidencePool: true },
      caps: { games: 3600, calls: 200, tokens: 30_000_000 },
      population: { n0: 4, npop: 3, k: 3, neRounds: 1, meRounds: 1, pcStart: 0.7, pcEnd: 0.5, quickGames: 16, confirmGames: 32 },
    }))
    expect(e2e.population!.coldStartGames).toBe(384)
    expect(e2e.population!.evolutionGames).toBe(672 + 576)
    expect(e2e.population!.ratingGames).toBe(288)
    expect(e2e.population!.singlesValidationGames).toBe(32)
    expect(e2e.total).toBe(1952)
    // 单线臂没有种群日程：显式抛错，不给伪口径
    expect(() => v3PopulationCostScheduleOf(parseRaw({ ...rawWithout("population"), arm: "v3-tool" })))
      .toThrow(/config\.population 缺失/)
  })

  it("Me 预算门：caps 低于保守上界即报（不是等 run 中截断）", () => {
    const total = v3GameCostBreakdownOf(parsed()).total
    const errors = errorsOf({ caps: { games: total - 1, calls: 1000, tokens: 10_000_000 } })
    expect(errors.join("\n")).toMatch(/Me 保守上界/)
    expect(errors.join("\n")).toMatch(new RegExp(`caps\\.games=${total - 1}`))
    expect(errors.join("\n")).toMatch(new RegExp(`≥ ${total}`))
    // 恰好等于上界 ⇒ 通过
    expect(errorsOf({ caps: { games: total, calls: 1000, tokens: 10_000_000 } })).toEqual([])
  })

  it("C=48 需要 12 个 E seed（ceil(48/(2×2))），8 个不够", () => {
    const population = { ...(rawConfig().population as Record<string, unknown>), confirmGames: 48 }
    expect(errorsOf({ population }, validPools(2, 8)).join("\n")).toMatch(/E0 只有 8 个 raw seed，不足 12 个/)
    expect(errorsOf({ population }, validPools(2, 12))).toEqual([])
  })

  it("预算门：超支即报，文案写明日程、系数与 precision 口径", () => {
    const config = parseRaw({ ...rawWithout("population"), arm: "v3-tool" })
    const cost = v3GameCostBreakdownOf(config)
    const errors = errorsOf(
      { caps: { games: cost.total - 1, calls: 1000, tokens: 10_000_000 } },
      validPools(),
      2,
      { ...rawWithout("population"), arm: "v3-tool" },
    )
    expect(errors.join("\n")).toMatch(/超过 caps\.games=/)
    expect(errors.join("\n")).toMatch(/单线真实日程/)
    expect(errors.join("\n")).toMatch(/2 \+ 3 × 2 轮/)
    // 恰好等于 total ⇒ 通过
    expect(errorsOf(
      { caps: { games: cost.total, calls: 1000, tokens: 10_000_000 } },
      validPools(),
      2,
      { ...rawWithout("population"), arm: "v3-tool" },
    )).toEqual([])
  })

  it("公共参照确实进预算（roster 含 publicOpponents，不只是训练对手）", () => {
    const two = v3GameCostBreakdownOf(parseRaw({ ...rawWithout("population"), arm: "v3-tool" }))
    // 训练 2 + 公共 2 = 4 个对手，per=4 ⇒ 每次评估 16 场
    expect(two.gamesPerEvaluation).toBe(4 * (2 + 2))
    // 公共参照加到 4 个 ⇒ roster 6 ⇒ 每次评估 24 场（证明公共参照计入 roster，且不按训练对手算）
    const four = v3GameCostBreakdownOf(parseRaw({
      ...rawWithout("population"),
      arm: "v3-tool",
      publicOpponents: [
        opponent("pub-shu", "shu", "pub1"),
        opponent("pub-huo", "huo", "pub2"),
        opponent("pub-ice", "ice", "pub3"),
        opponent("pub-wind", "wind", "pub4"),
      ],
    }))
    expect(four.gamesPerEvaluation).toBe(4 * (2 + 4))
    expect(four.total).toBeGreaterThan(two.total)
  })

  it("容量腿覆盖全部抽种池（E0/V0/V1/V2/E1/E2），且不含 H", () => {
    // 逐个池把 raw seed 减到 1：E 池要 8 个（C 的 round-robin）、V 池要 2 个（per/2）
    const pools = validPools()
    const thinTargets = ["E0", "V0", "V1", "V2", "E1", "E2"]
    for (const id of thinTargets) {
      const thinned = {
        ...pools,
        pools: pools.pools.map((pool) => (pool.id === id
          ? { ...pool, rawSeeds: [pool.rawSeeds[0]!], derivedSeeds: pool.derivedSeeds.slice(0, 1) }
          : pool)),
      }
      expect(errorsOf({}, thinned).join("\n"), id).toMatch(/只有 1 个 raw seed，不足 (2|8) 个|轮换/)
    }
    // H 只有 1 个 seed ⇒ 不触发容量腿（H 不按训练口径抽种）
    const thinH = {
      ...pools,
      pools: pools.pools.map((pool) => (pool.id === "H" ? poolOf("H", "heldout", null, [5001]) : pool)),
    }
    expect(errorsOf({}, thinH)).toEqual([])
  })
})

// ── 6. 语义 fail closed：版本 / 牌组 / 异构 ──────────────────────────────

describe("v3-config 语义 fail closed", () => {
  it("gameVersion 必须在白名单内", () => {
    expect(errorsOf({ gameVersion: "v9.9.9" }).join("\n")).toMatch(/不在允许版本内/)
  })

  it("己方与对手分享码必须可解码且 3 角色", () => {
    expect(errorsOf({ deckCode: "not-a-code" }).join("\n")).toMatch(/deckCode 无法解码/)
    expect(errorsOf({ deckCode: "deck-ours-2" }).join("\n")).toMatch(/必须解出 3 名角色，实为 2/)
    expect(errorsOf({
      publicOpponents: [
        { id: "pub-shu", deckCode: "deck-shu-2", planPath: "p/1.json", planId: "p1" },
        opponent("pub-huo", "huo", "pub2"),
      ],
    }).join("\n")).toMatch(/必须解出 3 名角色/)
  })

  it("公共矩阵必须异构（≥2 个不同牌组）", () => {
    expect(errorsOf({
      publicOpponents: [
        { id: "pub-a", deckCode: "deck-same-3", planPath: "p/1.json", planId: "p1" },
        { id: "pub-b", deckCode: "deck-same-3", planPath: "p/2.json", planId: "p2" },
      ],
    }).join("\n")).toMatch(/必须异构/)
  })

  it("训练对手不得复用公共参照的冻结树", () => {
    const config = parsed()
    const tampered: V3ConfigV1 = {
      ...config,
      evolutionOpponents: [{
        id: "g",
        opponents: [{ ...config.publicOpponents[0]!, id: "tr-clone", planPath: "frozen/clone.json" }],
      }],
    }
    const validation = validateV3Config(tampered, { seedPools: validPools(), decodeDeck: stubDecode })
    expect(validation.errors.join("\n")).toMatch(/与公共 refs 是同一棵冻结树/)
  })

  it("seed-pools 自身的错误会以 `seed-pools:` 前缀透传（不吞、不重写）", () => {
    const pools = validPools()
    const drifted: SeedPoolsV1 = {
      ...pools,
      pools: pools.pools.map((pool) => (pool.id === "E0"
        ? { ...pool, derivedSeeds: pool.derivedSeeds.slice(0, 1) }
        : pool)),
    }
    expect(errorsOf({}, drifted).join("\n")).toMatch(/seed-pools: .*derivedSeeds/)
  })

  it("输出上限低于缺省 65536 只给 warning（思考 token 计入上限），不阻断", () => {
    const validation = validateV3Config(
      parsed({ models: { author: { model: "deepseek-v4", maxTokens: 24576 } } }),
      { seedPools: validPools(), decodeDeck: stubDecode },
    )
    expect(validation.ok).toBe(true)
    expect(validation.warnings.join("\n")).toMatch(/models\.author\.maxTokens=24576 低于缺省 65536/)
    // 缺省（不写上限）不产生这条 warning
    const defaults = validateV3Config(parsed(), { seedPools: validPools(), decodeDeck: stubDecode })
    expect(defaults.warnings.join("\n")).not.toMatch(/低于缺省/)
  })

  it("caps.tokens 连一次请求的输出上限都盖不住 ⇒ 硬错误（不拖到第一次派发才被台账拒）", () => {
    const errors = errorsOf({ caps: { games: 100000, calls: 1000, tokens: 1000 } }).join("\n")
    expect(errors).toMatch(/caps\.tokens=1000 小于单次输出上限 65536/)
    // 恰好等于单次上限是合法的下界（是否够覆盖输入另行由台账在派发时判）
    expect(errorsOf({ caps: { games: 100000, calls: 1000, tokens: 65536 } }).join("\n")).not.toMatch(/小于单次输出上限/)
  })

  it("telemetry 配置缺省关闭、进入 configId，且 Pull 只允许 Tool 臂", () => {
    const legacy = parsed()
    expect(legacy).not.toHaveProperty("telemetryTool")
    expect(legacy).not.toHaveProperty("telemetryPush")
    const enabled = parsed({ arm: "v3-me-mental", telemetryTool: true, telemetryPush: true })
    expect(v3ConfigIdOf(enabled)).not.toBe(v3ConfigIdOf(legacy))
    expect(validateV3Config(enabled, { seedPools: validPools(), decodeDeck: stubDecode }).errors.join("\n")).toMatch(/telemetryTool 只能在 \*-tool 臂/)
    const tool = parsed({ arm: "v3-me-tool", telemetryTool: true, telemetryPush: true })
    expect(validateV3Config(tool, { seedPools: validPools(), decodeDeck: stubDecode }).errors).not.toContainEqual(expect.stringMatching(/telemetryTool 只能在/))
  })

  it("v3EffectiveModelBudgetsOf / v3EffectiveAuthorTurnsOf：缺省落定成可读数字", () => {
    const budgets = v3EffectiveModelBudgetsOf(parsed())
    expect(budgets.map((budget) => budget.role)).toEqual(["author", "reflect", "rewrite", "metaInsight", "crossover"])
    expect(budgets.every((budget) => budget.maxTokens === 65536 && budget.maxTokensSource === "default")).toBe(true)
    expect(budgets.every((budget) => budget.modelSource === "config")).toBe(true)
    expect(v3EffectiveAuthorTurnsOf(parsed())).toBe(9)
    expect(v3EffectiveAuthorTurnsOf(parsed({ authorTurns: 12 }))).toBe(12)
    expect(() => v3EffectiveAuthorTurnsOf(parsed({ authorTurns: 2 }))).toThrow(/authorTurns/)
    expect(v3EffectiveFastTurnsOf(parsed())).toBe(8)
    expect(v3EffectiveFastTurnsOf(parsed({ fastTurns: 12 }))).toBe(12)
    expect(V3_REWRITE_TURNS_DEFAULT).toBe(9)
    expect(v3EffectiveRewriteTurnsOf(parsed())).toBe(9)
    expect(v3EffectiveRewriteTurnsOf(parsed({ rewriteTurns: 12 }))).toBe(12)
    expect(() => v3EffectiveRewriteTurnsOf(parsed({ rewriteTurns: V3_REWRITE_TURNS_MIN - 1 }))).toThrow(/rewriteTurns/)
  })
})

// ── 7. 对照：共用口径 + 归一 ──────────────────────────────────────────────

describe("v3ComparisonErrors：共用 pools/refs/metrics/models/caps", () => {
  const base = () => parsed()
  const meTwin = (over: Record<string, unknown> = {}) => parsed({ runId: "run-b", outDir: "output/v3/run-b", ...over })

  it("只差 arm/runId/outDir ⇒ 无错误", () => {
    expect(v3ComparisonErrors([base(), meTwin({ arm: "v3-me-mental" })])).toEqual([])
  })

  it("author 起草轮次按生效值公平绑定：省略 = 9，显式 9 等价，不同值报错", () => {
    // 两臂都省略 ⇒ 都取缺省 9，不报
    expect(v3ComparisonErrors([base(), meTwin({ arm: "v3-me-mental" })]).join("\n")).not.toMatch(/authorTurns/)
    // 一侧显式写缺省值 ⇒ 生效值相同，不报
    expect(v3ComparisonErrors([base(), meTwin({ arm: "v3-me-mental", authorTurns: 9 })])).toEqual([])
    // 多给轮次会让"格式纠正"混进臂间差异 ⇒ 报，并点名两侧生效值
    const errors = v3ComparisonErrors([base(), meTwin({ arm: "v3-me-mental", authorTurns: 12 })]).join("\n")
    expect(errors).toMatch(/authorTurns/)
    expect(errors).toMatch(/12/)
    expect(errors).toMatch(/9/)
  })

  it("fastTurns 按生效值绑定四臂：省略与显式 8 等价，不同值报错", () => {
    expect(v3ComparisonErrors([base(), meTwin({ arm: "v3-me-mental", fastTurns: 8 })])).toEqual([])
    const errors = v3ComparisonErrors([base(), meTwin({ arm: "v3-me-mental", fastTurns: 12 })]).join("\n")
    expect(errors).toMatch(/fastTurns/)
    expect(errors).toMatch(/12/)
    expect(errors).toMatch(/8/)
  })

  it("rewriteTurns 缺省与显式 9 等价；四臂生效值不同即拒绝", () => {
    expect(v3ComparisonErrors([base(), meTwin({ arm: "v3-me-mental", rewriteTurns: 9 })])).toEqual([])
    const errors = v3ComparisonErrors([base(), meTwin({ arm: "v3-me-mental", rewriteTurns: 12 })]).join("\n")
    expect(errors).toMatch(/rewriteTurns/)
    expect(errors).toMatch(/12/)
    expect(errors).toMatch(/9/)
  })

  it("caps 不等 / seedPoolsPath 不同 / 对手矩阵不同 / metrics 不同 / 版本不同 都报错", () => {
    expect(v3ComparisonErrors([base(), meTwin({ caps: { games: 999999, calls: 1000, tokens: 10_000_000 } })]).join("\n"))
      .toMatch(/caps/)
    expect(v3ComparisonErrors([base(), meTwin({ seedPoolsPath: "configs/other.json" })]).join("\n"))
      .toMatch(/seedPoolsPath/)
    expect(v3ComparisonErrors([base(), meTwin({
      publicOpponents: [opponent("pub-shu", "shu", "pub1"), opponent("pub-other", "oth", "pub9")],
    })]).join("\n")).toMatch(/publicOpponents/)
    expect(v3ComparisonErrors([base(), meTwin({
      evolutionOpponents: [{ id: "trainA", opponents: [opponent("trA-9", "trZ", "tr9")] }],
    })]).join("\n")).toMatch(/evolutionOpponents/)
    expect(v3ComparisonErrors([base(), meTwin({
      metrics: { setPath: "configs/metrics.json", metricIds: ["other_metric"] },
    })]).join("\n")).toMatch(/metrics/)
    expect(v3ComparisonErrors([base(), meTwin({ gameVersion: "v6.3.0" })]).join("\n")).toMatch(/gameVersion/)
    expect(v3ComparisonErrors([base(), meTwin({ rounds: 3 })]).join("\n")).toMatch(/rounds/)
    expect(v3ComparisonErrors([base(), meTwin({
      crn: { gamesPerOpponentPerRound: 8, seedsFromEvidencePool: true },
    })]).join("\n")).toMatch(/crn/)
  })

  it("models 按 fallback 到 author 归一：省略 reflect/rewrite 与显式写同模型等价", () => {
    const explicit = base() // 五个角色都显式写 deepseek-v4
    const implicit = parsed({
      runId: "run-b",
      outDir: "output/v3/run-b",
      models: { author: { model: "deepseek-v4" } }, // 其余全部回退 author
    })
    expect(v3ComparisonErrors([explicit, implicit])).toEqual([])
    // 换了 author 模型才算差异
    expect(v3ComparisonErrors([explicit, parsed({
      runId: "run-c",
      outDir: "output/v3/run-c",
      models: { author: { model: "other-model" } },
    })])).toEqual(
      expect.arrayContaining([expect.stringContaining("models")]),
    )
  })

  it("population 只在两个 Me 臂之间比：Me × 单线 不报 population 差异", () => {
    const me = base()
    const single = parseRaw({ ...rawWithout("population"), arm: "v3-tool", runId: "run-single", outDir: "output/v3/run-single" })
    // population 天然不同（单线没有），但不应因此报错
    expect(v3ComparisonErrors([me, single])).toEqual([])
    // 两个 Me 臂的 population 不同则必须报
    expect(v3ComparisonErrors([me, meTwin({
      population: { n0: 5, npop: 2, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 },
    })]).join("\n")).toMatch(/population/)
  })

  it("outDir 必须互不相同；无 comparisonGroup 不参与比对", () => {
    expect(v3ComparisonErrors([base(), meTwin({ outDir: "output/v3/run-a" })]).join("\n"))
      .toMatch(/必须独立产物目录/)
    const noGroup = parseRaw(rawWithout("comparisonGroup"))
    expect(v3ComparisonErrors([noGroup, noGroup])).toEqual([])
  })

  it("跨架构 rounds 允许不同；同架构 Mental/Tool 对连 rounds 也必须相等", () => {
    // 跨架构：单线 rounds=3 × Me rounds=2 ⇒ 合法（等预算对齐的是总量，不是轮数）
    const singleThreeRounds = parseRaw({
      ...rawWithout("population"),
      arm: "v3-tool",
      runId: "run-s",
      outDir: "output/v3/run-s",
      rounds: 3,
    })
    expect(v3ComparisonErrors([singleThreeRounds, base()])).toEqual([])
    // 同架构单线对：rounds 不同 ⇒ 报
    const singleA = parseRaw({ ...rawWithout("population"), arm: "v3-mental", runId: "run-sa", outDir: "output/v3/run-sa" })
    const singleB = parseRaw({ ...rawWithout("population"), arm: "v3-tool", runId: "run-sb", outDir: "output/v3/run-sb", rounds: 3 })
    expect(v3ComparisonErrors([singleA, singleB]).join("\n")).toMatch(/rounds/)
    // 同架构 Me 对：rounds 不同 ⇒ 报
    expect(v3ComparisonErrors([base(), meTwin({ rounds: 3 })]).join("\n")).toMatch(/rounds/)
  })

  it("逐对检查：第一个臂是单线时，两个 Me 臂之间的 population 差异也要报", () => {
    // 这一组按 "单线 → Me(A) → Me(B)" 排列；只拿第一个臂当基准的实现会漏掉 MeA × MeB 的比较
    const single = parseRaw({ ...rawWithout("population"), arm: "v3-mental", runId: "run-s", outDir: "output/v3/run-s" })
    const meA = parsed({ arm: "v3-me-mental", runId: "run-ma", outDir: "output/v3/run-ma" })
    const meB = parsed({
      arm: "v3-me-tool",
      runId: "run-mb",
      outDir: "output/v3/run-mb",
      population: { n0: 5, npop: 2, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 },
    })
    const errors = v3ComparisonErrors([single, meA, meB])
    expect(errors.join("\n")).toMatch(/population/)
    expect(errors.join("\n")).toMatch(/v3-me-tool\(run-mb\).*v3-me-mental\(run-ma\)/)
  })
})

// ── 8. 路径解析与冻结凭据 ────────────────────────────────────────────────

describe("v3ResolvePathsOf / v3ConfigIdOf", () => {
  it("所有路径相对 workspace root 拼接；空 root 抛错（不退化到 cwd）", () => {
    const config = parsed()
    const paths = v3ResolvePathsOf(config, "/ws")
    expect(paths.seedPools).toBe("/ws/configs/seed-pools.json")
    expect(paths.metricSet).toBe("/ws/configs/metrics.json")
    expect(paths.outDir).toBe("/ws/output/v3/run-a")
    expect(paths.publicOpponents.map((item) => item.planPath)).toEqual([
      "/ws/frozen/plans/pub1.json",
      "/ws/frozen/plans/pub2.json",
    ])
    expect(paths.evolutionOpponents).toEqual([
      { groupId: "trainA", id: "trA-1", planPath: "/ws/frozen/plans/tr1.json" },
      { groupId: "trainA", id: "trA-2", planPath: "/ws/frozen/plans/tr2.json" },
    ])
    // 尾部分隔符被剥掉，不产生双斜杠
    expect(v3ResolvePathsOf(config, "/ws/").outDir).toBe("/ws/output/v3/run-a")
    expect(() => v3ResolvePathsOf(config, "")).toThrow(/workspaceRoot 必须是非空字符串/)
    expect(() => v3ResolvePathsOf(config, "   ")).toThrow(/workspaceRoot/)
  })

  it("配置 id 是规范序列化的 sha256 前 16 hex，稳定且随语义变化", () => {
    const a = parsed()
    const b = parsed()
    expect(v3ConfigIdOf(a)).toBe(v3ConfigIdOf(b))
    expect(v3ConfigIdOf(a)).toMatch(/^[0-9a-f]{16}$/)
    // 语义变化 ⇒ id 变
    expect(v3ConfigIdOf(a)).not.toBe(v3ConfigIdOf(parsed({ rounds: 3 })))
    expect(v3ConfigIdOf(a)).not.toBe(v3ConfigIdOf(parsed({ caps: { games: 1, calls: 1, tokens: 1 } })))
    // 只是写了冗余键（回退到 author 的显式写法）⇒ 语义等价 ⇒ id 相同
    const explicitModels = parsed({
      models: { author: { model: "deepseek-v4" }, reflect: { model: "deepseek-v4" } },
    })
    const fewerModels = parsed({ models: { author: { model: "deepseek-v4" } } })
    expect(v3ConfigIdOf(explicitModels)).toBe(v3ConfigIdOf(fewerModels))
    // 阶段名同样按缺省归一：省略 confirmGames 与显式写 32 语义等价；改成 48 才是新配置
    const explicitStages = parsed({
      population: { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5, quickGames: 16, confirmGames: 32 },
    })
    expect(v3ConfigIdOf(explicitStages)).toBe(v3ConfigIdOf(a))
    expect(v3ConfigIdOf(parsed({
      population: { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5, confirmGames: 48 },
    }))).not.toBe(v3ConfigIdOf(a))
  })

  it("authorTurns 只在显式写出时进 configId（不回溯改写历史 receipt 的投影）", () => {
    // 显式写不同轮次 ⇒ 语义不同 ⇒ id 不同
    expect(v3ConfigIdOf(parsed({ authorTurns: 12 }))).not.toBe(v3ConfigIdOf(parsed({ authorTurns: 9 })))
    // 省略不写缺省键：历史 run 的 `inputs/preflight.json` 已冻结旧投影，恒写缺省值会让
    // 这些 receipt 重算不一致。等价性由 `v3ComparisonErrors` 按生效值判（上面已钉）。
    expect(v3ConfigIdOf(parsed())).not.toBe(v3ConfigIdOf(parsed({ authorTurns: 9 })))
  })

  it("结构不合法时 resolveV3Config 直接返回结构错误，不做语义校验", () => {
    const result = resolveV3Config({ schema: "wrong" }, { seedPools: validPools(), decodeDeck: stubDecode })
    expect(result.ok).toBe(false)
    expect(result.config).toBeNull()
    expect(result.schedule).toBeNull()
    expect(result.errors.length).toBeGreaterThan(0)
  })
})

// ── 9. 真实 seed-pools 往返：r=1 轮换不是只能 mock ───────────────────────
//
// 上面的夹具直接构造 `SeedPoolsV1`；这一组把同一份池配置**序列化成 JSON 文本**，再走
// `seed-pools.ts` 的**真实**入口 `parseSeedPoolsV1` → `validateSeedPoolsV1`，证明
// 「E_1 = V_0 的 r=1 轮换」是 seed-pools 自己就接受的合法实例（本模块加严的只是
// *完整性*——每个 r 都必须声明，含 r=1——而不是绕过或替代它的判据）。
describe("真实 seed-pools 往返：r=1 轮换是合法可用实例", () => {
  const poolsJson = (rounds: number): unknown => JSON.parse(JSON.stringify(validPools(rounds)))

  it("parseSeedPoolsV1 + validateSeedPoolsV1 接受含 r=1 轮换的池配置", () => {
    const parsedPools = parseSeedPoolsV1(poolsJson(2))
    expect(parsedPools.errors).toEqual([])
    expect(parsedPools.config).not.toBeNull()
    const config = parsedPools.config!
    // r=1 轮换确实被解析进来（且指向 V_0）
    expect(config.rotation).toEqual([
      { round: 1, evidencePoolId: "E1", ratingPoolId: "V0" },
      { round: 2, evidencePoolId: "E2", ratingPoolId: "V1" },
    ])
    const validation = validateSeedPoolsV1(config)
    expect(validation.errors).toEqual([])
    expect(validation.ok).toBe(true)
    expect(validation.collisions).toEqual([])
  })

  it("往返后的池配置可直接喂 validateV3Config（无需 mock，schedule 解得出 r=1）", () => {
    const config = parseSeedPoolsV1(poolsJson(2)).config!
    const result = resolveV3Config(rawConfig(), { seedPools: config, decodeDeck: stubDecode, workspaceRoot: "/ws" })
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.schedule?.entries[0]).toEqual({ round: 1, evidencePoolId: "E1", ratingPoolId: "V0" })
  })

  it("缺 r=1 轮换：seed-pools 会报**碰撞**（E_1 与 V_0 同种子却无轮换声明），V3 config 另给精确措辞", () => {
    const raw = poolsJson(2) as { rotation: Array<{ round: number }> }
    const withoutR1 = { ...raw, rotation: raw.rotation.filter((entry) => entry.round !== 1) }
    const config = parseSeedPoolsV1(withoutR1).config!
    // seed-pools 只对 r≥2 强制轮换；r=1 缺声明时它不会说"轮换不完整"，而是把同种子的
    // E_1/V_0 当**跨池碰撞**（因为轮换对是唯一允许共享种子的例外，声明没了就不是例外）
    const poolValidation = validateSeedPoolsV1(config)
    expect(poolValidation.ok).toBe(false)
    expect(poolValidation.errors.join("\n")).toMatch(/冲突|轮换|碰撞/)
    // V3 config 在此之上给出可执行措辞：缺的是**第 1 代**的 rotation 声明
    const result = resolveV3Config(rawConfig(), { seedPools: config, decodeDeck: stubDecode })
    expect(result.ok).toBe(false)
    expect(result.errors.join("\n")).toMatch(/轮换不完整：缺第 1 代的 rotation 声明/)
  })
})

// ── V4 运行配置（runConfig）：受信身份来源 ────────────────────────────────
//
// 口径：缺省 = V3 基线，规范形态与旧 run **逐字节一致**（configId 不变）；出现即进
// 本臂 configId（身份），但**不进**对照公平性投影（2×2 消融里各臂的求解器/V4 轴本来就不同）。

const RUN_CONFIG_ENABLED = {
  schema: V4_RUN_CONFIG_SCHEMA,
  planFeatures: ["onDefeatChooseActive"],
  turnSolver: { enabled: true, version: TURN_SOLVER_VERSION, maxDepth: 2, maxNodes: 16, maxBranches: 3 },
}

const RUN_CONFIG_PLAN_ONLY = {
  schema: V4_RUN_CONFIG_SCHEMA,
  planFeatures: ["handPolicy"],
  turnSolver: { enabled: false, version: TURN_SOLVER_VERSION, maxDepth: 3, maxNodes: 64, maxBranches: 4 },
}

describe("v3 config：runConfig（V4 受信运行配置）", () => {
  it("缺省 = V3 基线：规范形态不含 runConfig，身份入口给 null", () => {
    const config = parsed()
    expect(config.runConfig).toBeUndefined()
    expect("runConfig" in v3ConfigCanonicalOf(config)).toBe(false)
    expect(v3ConfigRunIdentityOf(config)).toBeNull()
    expect(v3ConfigRunIdentityOf(null)).toBeNull()
    expect(v3ConfigRunIdentityOf(undefined)).toBeNull()
  })

  it("出现即进本臂 configId（身份），且规范形态化后写入", () => {
    const baseline = parsed()
    const withPlanOnly = parsed({ runConfig: RUN_CONFIG_PLAN_ONLY })
    const withSolver = parsed({ runConfig: RUN_CONFIG_ENABLED })
    expect(withPlanOnly.runConfig?.planFeatures).toEqual(["handPolicy"])
    expect(v3ConfigRunIdentityOf(withPlanOnly)).toEqual(withPlanOnly.runConfig)
    // 三个身份互不相同：缺省 / 只开静态能力 / 开求解器
    const ids = new Set([v3ConfigIdOf(baseline), v3ConfigIdOf(withPlanOnly), v3ConfigIdOf(withSolver)])
    expect(ids.size).toBe(3)
    // 求解器预算也进身份：同开关、不同深度 ⇒ 不同 configId
    const deeper = parsed({
      runConfig: { ...RUN_CONFIG_ENABLED, turnSolver: { ...RUN_CONFIG_ENABLED.turnSolver, maxDepth: 3 } },
    })
    expect(v3ConfigIdOf(deeper)).not.toBe(v3ConfigIdOf(withSolver))
  })

  it("非法 runConfig fail closed（错误带 runConfig 前缀）", () => {
    for (const [raw, needle] of [
      [{ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: ["no-such-feature"] }, "未知能力"],
      [{ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [], turnSolver: { enabled: true, version: TURN_SOLVER_VERSION + 1, maxDepth: 1, maxNodes: 2, maxBranches: 1 } }, "turnSolver.version"],
      [{ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [] }, "没有启用任何能力"],
      ["not-an-object", "必须是 JSON 对象"],
    ] as const) {
      const result = parseV3Config(rawConfig({ runConfig: raw }))
      expect(result.config).toBeNull()
      const text = result.errors.join("\n")
      expect(text).toContain("runConfig:")
      expect(text).toContain(needle)
    }
  })

  it("对照公平性不比较 runConfig（2×2 的求解器/V4 轴是实验变量）", () => {
    // 单线臂必须没有 population：先去掉夹具里的 Me 专属键
    const base = { ...(rawConfig() as Record<string, unknown>) }
    delete base.population
    const left = parseRaw({ ...base, arm: "v3-mental", runId: "run-a", outDir: "output/a" })
    const right = parseRaw({
      ...base,
      arm: "v3-tool",
      runId: "run-b",
      outDir: "output/b",
      runConfig: RUN_CONFIG_PLAN_ONLY,
    })
    expect(v3ComparisonErrors([left, right])).toEqual([])
  })
})

describe("v3 config：strategyConfig（消融档案 / 两阶段切分 / 聚类 / General 对照）", () => {
  it("缺省 = 旧 V3 逐字节不变：configId 不变且不加 generalControlGames", () => {
    const baseRaw = { ...(rawConfig() as Record<string, unknown>) }
    delete baseRaw.population
    const baseCfg = parseRaw({ ...baseRaw, arm: "v3-mental" })
    expect(baseCfg.strategyConfig).toBeUndefined()
    expect("strategyConfig" in v3ConfigCanonicalOf(baseCfg)).toBe(false)
    const baseCost = v3GameCostBreakdownOf(baseCfg)
    expect(baseCost.generalControlGames).toBeUndefined()

    const withControl = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      strategyConfig: { profile: "v3_baseline", quickGamesPerOpponent: 4, clusterBySeed: true, recordGeneralControl: true },
    })
    const controlCost = v3GameCostBreakdownOf(withControl)
    const per = withControl.crn.gamesPerOpponentPerRound
    const evoCount = v3EvolutionOpponentsOf(withControl).length
    expect(controlCost.generalControlGames).toBe(per * evoCount)
    expect(controlCost.total).toBe(baseCost.total + per * evoCount)
  })

  it("v3ComparisonErrors 允许组内 profile 不同，但要求 quickGamesPerOpponent / clusterBySeed / recordGeneralControl 齐平", () => {
    const baseRaw = { ...(rawConfig() as Record<string, unknown>) }
    delete baseRaw.population
    const armA = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      runId: "arm-a",
      outDir: "output/a",
      strategyConfig: { profile: "v3_baseline", quickGamesPerOpponent: 4, clusterBySeed: true, recordGeneralControl: true },
    })
    const armB = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      runId: "arm-b",
      outDir: "output/b",
      strategyConfig: { profile: "v3_prompt_fix", quickGamesPerOpponent: 4, clusterBySeed: true, recordGeneralControl: true },
    })
    expect(v3ComparisonErrors([armA, armB])).toEqual([])

    const mismatch = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      runId: "arm-c",
      outDir: "output/c",
      strategyConfig: { profile: "v3_default_opener", quickGamesPerOpponent: 8, clusterBySeed: true, recordGeneralControl: true },
    })
    expect(v3ComparisonErrors([armA, mismatch]).join("\n")).toContain("strategyConfig")
  })

  it("quickGamesPerOpponent 非法或 >= gamesPerOpponentPerRound 时 fail closed", () => {
    const baseRaw = { ...(rawConfig() as Record<string, unknown>) }
    delete baseRaw.population
    const badParse = parseV3Config({ ...baseRaw, arm: "v3-mental", strategyConfig: { profile: "unknown_profile" } })
    expect(badParse.config).toBeNull()
    const tooLarge = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      strategyConfig: { profile: "v3_prompt_fix", quickGamesPerOpponent: baseRaw.crn && (baseRaw.crn as { gamesPerOpponentPerRound: number }).gamesPerOpponentPerRound },
    })
    const checked = validateV3Config(tooLarge, { seedPools: validPools(), decodeDeck: stubDecode })
    expect(checked.ok).toBe(false)
    expect(checked.errors.join("\n")).toContain("quickGamesPerOpponent")
  })
})

describe("v3 config：traceSignatures（轻量输出模式）", () => {
  it("parseV3Config 接受 full/lean 且缺省省略；拒绝非法取值", () => {
    const baseCfg = parsed()
    expect(baseCfg.traceSignatures).toBeUndefined()
    expect("traceSignatures" in v3ConfigCanonicalOf(baseCfg)).toBe(false)

    const leanCfg = parsed({ traceSignatures: "lean" })
    expect(leanCfg.traceSignatures).toBe("lean")
    expect(v3ConfigCanonicalOf(leanCfg).traceSignatures).toBe("lean")

    const fullCfg = parsed({ traceSignatures: "full" })
    expect(fullCfg.traceSignatures).toBe("full")

    for (const bad of ["compact", "", 123, true]) {
      const rejected = parseV3Config(rawConfig({ traceSignatures: bad }))
      expect(rejected.config).toBeNull()
      expect(rejected.errors.join("\n")).toContain("traceSignatures")
    }
  })

  it("validateV3Config 拦截手工构造的非法 traceSignatures", () => {
    const forged = { ...parsed(), traceSignatures: "compact" as unknown as "lean" }
    const checked = validateV3Config(forged, { seedPools: validPools(), decodeDeck: stubDecode })
    expect(checked.ok).toBe(false)
    expect(checked.errors.join("\n")).toContain("traceSignatures")
  })

  it("v3ConfigIdOf 省略保持旧 id、显式写入会区分；v3ComparisonErrors 不因 traceSignatures 拒收", () => {
    const omitted = parsed()
    const lean = parsed({ traceSignatures: "lean" })
    expect(v3ConfigIdOf(omitted)).not.toBe(v3ConfigIdOf(lean))

    const twinLean = parsed({ arm: "v3-me-mental", runId: "run-b", outDir: "output/v3/run-b", traceSignatures: "lean" })
    const twinOmitted = parsed({ arm: "v3-me-mental", runId: "run-c", outDir: "output/v3/run-c" })
    expect(v3ComparisonErrors([omitted, twinLean])).toEqual([])
    expect(v3ComparisonErrors([lean, twinOmitted])).toEqual([])
  })

  it("v3_independent_single_fallback 必须显式启用 recordGeneralControl", () => {
    const baseRaw = { ...(rawConfig() as Record<string, unknown>) }
    delete baseRaw.population
    const valid = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      strategyConfig: { profile: "v3_independent_single_fallback", quickGamesPerOpponent: 2, clusterBySeed: true, recordGeneralControl: true },
    })
    expect(validateV3Config(valid, { seedPools: validPools(), decodeDeck: stubDecode })).toMatchObject({ ok: true })

    const missingGc = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      strategyConfig: { profile: "v3_independent_single_fallback", quickGamesPerOpponent: 2, clusterBySeed: true },
    })
    const checked = validateV3Config(missingGc, { seedPools: validPools(), decodeDeck: stubDecode })
    expect(checked.ok).toBe(false)
    expect(checked.errors.join("\n")).toContain("recordGeneralControl")

    const validD3 = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      strategyConfig: { profile: "v3_independent_single_per_opponent_gate", quickGamesPerOpponent: 2, clusterBySeed: true, recordGeneralControl: true },
    })
    expect(validateV3Config(validD3, { seedPools: validPools(), decodeDeck: stubDecode })).toMatchObject({ ok: true })
    const missingGcD3 = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      strategyConfig: { profile: "v3_independent_single_per_opponent_gate", quickGamesPerOpponent: 2, clusterBySeed: true },
    })
    expect(validateV3Config(missingGcD3, { seedPools: validPools(), decodeDeck: stubDecode }).ok).toBe(false)
  })

  it("v3_staged_independent_single 校验 recordGeneralControl / promotionStartRound 且与 A/C 可比", () => {
    const baseRaw = { ...(rawConfig() as Record<string, unknown>) }
    delete baseRaw.population
    const pools = validPools(5)
    const armA = parseRaw({
      ...baseRaw,
      runId: "cmp-a",
      outDir: "output/v3/a",
      arm: "v3-mental",
      rounds: 5,
      comparisonGroup: "grp-d4",
      strategyConfig: { profile: "v3_baseline", quickGamesPerOpponent: 2, clusterBySeed: true, recordGeneralControl: true },
    })
    const armC = parseRaw({
      ...baseRaw,
      runId: "cmp-c",
      outDir: "output/v3/c",
      arm: "v3-mental",
      rounds: 5,
      comparisonGroup: "grp-d4",
      strategyConfig: { profile: "v3_default_opener", quickGamesPerOpponent: 2, clusterBySeed: true, recordGeneralControl: true },
    })
    const armD4 = parseRaw({
      ...baseRaw,
      runId: "cmp-d4",
      outDir: "output/v3/d4",
      arm: "v3-mental",
      rounds: 5,
      comparisonGroup: "grp-d4",
      strategyConfig: {
        profile: "v3_staged_independent_single",
        quickGamesPerOpponent: 2,
        clusterBySeed: true,
        recordGeneralControl: true,
        promotionStartRound: 3,
      },
    })
    expect(validateV3Config(armD4, { seedPools: pools, decodeDeck: stubDecode })).toMatchObject({ ok: true })
    expect(v3ComparisonErrors([armA, armC, armD4])).toEqual([])

    const missingGcD4 = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      rounds: 5,
      strategyConfig: { profile: "v3_staged_independent_single", quickGamesPerOpponent: 2, clusterBySeed: true },
    })
    expect(validateV3Config(missingGcD4, { seedPools: pools, decodeDeck: stubDecode }).ok).toBe(false)

    const outOfRangeStart = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      rounds: 5,
      strategyConfig: { profile: "v3_staged_independent_single", quickGamesPerOpponent: 2, clusterBySeed: true, recordGeneralControl: true, promotionStartRound: 6 },
    })
    expect(validateV3Config(outOfRangeStart, { seedPools: pools, decodeDeck: stubDecode }).ok).toBe(false)

    const wrongProfileStart = parseRaw({
      ...baseRaw,
      arm: "v3-mental",
      rounds: 5,
      strategyConfig: { profile: "v3_default_opener", quickGamesPerOpponent: 2, clusterBySeed: true, recordGeneralControl: true, promotionStartRound: 3 },
    })
    expect(validateV3Config(wrongProfileStart, { seedPools: pools, decodeDeck: stubDecode }).ok).toBe(false)
  })
})

describe("prob-tool 与 matched-COR 臂（V3_EXTRA_ARMS）", () => {
  it("v3ArmPartsOf / v3ArmUsesProbTool / v3ArmRuleCorMax 与 comparison 兼容", () => {
    expect(V3_EXTRA_ARMS).toContain("v3-me-tool-prob")
    expect(V3_EXTRA_ARMS).toContain("v3-me-tool-matched")

    expect(v3ArmPartsOf("v3-me-tool-prob")).toEqual({ arm: "v3-me-tool-prob", line: "me", tool: "tool", population: true })
    expect(v3ArmPartsOf("v3-me-tool-matched")).toEqual({ arm: "v3-me-tool-matched", line: "me", tool: "tool", population: true })
    expect(v3ArmPartsOf("v3-tool-prob")).toEqual({ arm: "v3-tool-prob", line: "single", tool: "tool", population: false })
    expect(v3ArmPartsOf("v3-tool-matched")).toEqual({ arm: "v3-tool-matched", line: "single", tool: "tool", population: false })

    expect(v3ArmUsesProbTool("v3-me-tool")).toBe(false)
    expect(v3ArmUsesProbTool("v3-me-tool-prob")).toBe(true)
    expect(v3ArmUsesProbTool("v3-me-tool-matched")).toBe(false)

    expect(v3ArmRuleCorMax("v3-me-tool")).toBe(2)
    expect(v3ArmRuleCorMax("v3-me-tool-prob")).toBe(2)
    expect(v3ArmRuleCorMax("v3-me-tool-matched")).toBe(4)

    const meTool = parsed({ arm: "v3-me-tool", runId: "me-tool", outDir: "output/v3/me-tool" })
    const meToolProb = parsed({ arm: "v3-me-tool-prob", runId: "me-tool-prob", outDir: "output/v3/me-tool-prob" })
    const meToolMatched = parsed({ arm: "v3-me-tool-matched", runId: "me-tool-matched", outDir: "output/v3/me-tool-matched" })
    expect(meToolProb.arm).toBe("v3-me-tool-prob")
    expect(meToolMatched.arm).toBe("v3-me-tool-matched")
    expect(v3ComparisonErrors([meTool, meToolProb, meToolMatched])).toEqual([])
  })
})
