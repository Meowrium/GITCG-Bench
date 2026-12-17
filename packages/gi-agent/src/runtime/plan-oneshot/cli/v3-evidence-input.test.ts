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
 * v3-evidence-input 窄测试：V3 输入隔离的四个面各钉一组判据。
 *
 * - 参数面：非 V3 恒零拒绝；V3 必填项与关闭通道逐旗标点名（含 `--metric-report` 开放）。
 * - 池面：`seed-pools/1` 既有 machinery 取 E_r，**r=0 的 E_0 合法**、缺代次可诊断。
 * - 证据面：池标签必须是 E_r 本身（V/H 借道被拒）、显式 seed 必须落在 E_r、
 *   `perGame` 逐局身份 (seed, planSide) 必须唯一且全覆盖。
 * - 绑定/段/模块面：metric 报告与逐局记录绑到 E_r 与真实身份；关闭段与拒开模块 kind。
 */

import { describe, expect, it } from "vitest"
import { RANDOM_SEED_DERIVE_VERSION, deriveGameSeeds, type GameSeedDerivation } from "@gi-tcg/core"
import type { PlanMetricGameRecord } from "../metric-report.js"
import {
  V3_CLOSED_CHANNEL_RULES,
  V3_CLOSED_CHANNELS,
  V3_CLOSED_SECTIONS,
  V3_DENIED_MODULE_KINDS,
  auditV3Evidence,
  auditV3MetricBinding,
  v3ClosedChannelNotes,
  v3DeniedModuleKinds,
  v3EvidencePoolOf,
  v3FlagErrors,
  v3SectionEnabled,
  type V3EvidenceGroupInput,
  type V3ReflectFlagInput,
} from "./v3-evidence-input.js"
import type { SeedPoolRole, SeedPoolV1, SeedPoolsV1 } from "../seed-pools.js"

const FROZEN_AT = "2026-11-20T00:00:00.000Z"

function derivationsOf(rawSeeds: readonly number[]): GameSeedDerivation[] {
  return rawSeeds.map((seed) => deriveGameSeeds(seed))
}

function poolOf(
  id: string,
  role: SeedPoolRole,
  round: number | null,
  rawSeeds: readonly number[],
): SeedPoolV1 {
  return {
    id,
    role,
    round,
    rawSeeds: [...rawSeeds],
    derivedSeeds: derivationsOf(rawSeeds),
    visibleArtifacts: [],
  }
}

/** 含初始 E_0、E_1 与 V_1/H_1 的最小合法配置（轮换只对 r≥2 强制） */
function poolsConfig(): SeedPoolsV1 {
  return {
    schema: "seed-pools/1",
    deriveVersion: RANDOM_SEED_DERIVE_VERSION,
    frozenAt: FROZEN_AT,
    pools: [
      poolOf("E0", "evidence", 0, [1001, 1002]),
      poolOf("E1", "evidence", 1, [2001, 2002]),
      poolOf("V1", "rating", 1, [3001, 3002]),
      poolOf("H1", "heldout", null, [9001, 9002]),
    ],
    rotation: [],
  }
}

function groupOf(overrides: Partial<V3EvidenceGroupInput> & { summary?: Record<string, unknown> } = {}): V3EvidenceGroupInput {
  const { summary: summaryOverrides, ...rest } = overrides
  return {
    label: "vs-opp-a",
    dir: "/tmp/runs/vs-opp-a",
    plan: { planId: "plan-r1", version: "GamePlanV2" },
    summary: {
      planId: "plan-r1",
      gameVersion: "v4.0.0",
      games: 2,
      seeds: [2001, 2002],
      seedPool: {
        poolId: "E1",
        pool: "evidence",
        deriveVersion: RANDOM_SEED_DERIVE_VERSION,
        frozenAt: FROZEN_AT,
      },
      deriveVersion: RANDOM_SEED_DERIVE_VERSION,
      perGame: [
        { gameDir: "game-2001", seed: 2001, planSide: 0 },
        { gameDir: "game-2002", seed: 2002, planSide: 0 },
      ],
      ...(summaryOverrides ?? {}),
    },
    ...rest,
  }
}

function auditOf(overrides: {
  round?: number
  groups?: V3EvidenceGroupInput[]
  config?: SeedPoolsV1
} = {}) {
  const config = overrides.config ?? poolsConfig()
  const resolved = v3EvidencePoolOf(config, overrides.round ?? 1)
  expect(resolved.errors).toEqual([])
  expect(resolved.pool).not.toBeNull()
  return auditV3Evidence({
    pool: resolved.pool!,
    deriveVersion: config.deriveVersion,
    frozenAt: config.frozenAt,
    groups: overrides.groups ?? [groupOf()],
  })
}

function flagInput(overrides: Partial<V3ReflectFlagInput> = {}): V3ReflectFlagInput {
  return {
    evolutionV3: true,
    seedPoolsPath: "/tmp/seed-pools.json",
    metricSetPath: "/tmp/metric-set.json",
    round: 1,
    evidence: "engine-only",
    noteFile: undefined,
    evalSuffix: undefined,
    strengthGate: "off",
    routeAudit: "off",
    formalGateFeedback: false,
    finalClosingNudge: false,
    decisionValueEvidence: false,
    decisionValueAdoption: false,
    reflectStats: false,
    reflectMetrics: false,
    reflectStrictValidation: false,
    reflectRepairOnce: false,
    patch: true,
    ...overrides,
  }
}

function metricRecordOf(overrides: Partial<PlanMetricGameRecord> = {}): PlanMetricGameRecord {
  const rawSeed = overrides.rawSeed ?? 2001
  const planSide = overrides.planSide ?? 0
  return {
    planId: "plan-r1",
    planSha256: null,
    planVersion: "GamePlanV2",
    layer: "general",
    model: "test-model",
    deckCode: "DECK0",
    opponentPlanId: "opp-a",
    opponentGeneration: "r0",
    gameVersion: "v4.0.0",
    side: 0,
    planSide,
    rawSeed,
    seedCluster: "cluster-0",
    deriveVersion: RANDOM_SEED_DERIVE_VERSION,
    seedPoolTag: "evidence",
    runDir: "/tmp/runs/vs-opp-a",
    gameDir: `game-${String(rawSeed).padStart(4, "0")}`,
    id: "hp_adv_r1",
    metricId: "m-hp-adv",
    expressionId: "e-hp-adv",
    checkpoint: { round: 1, at: "round-end" },
    view: "decision-side",
    direction: "higher",
    perspective: "player",
    transferable: true,
    status: "measured",
    value: 5,
    outcome: 1,
    rounds: 4,
    ...overrides,
  }
}

// ── 参数面 ────────────────────────────────────────────────────────────────

describe("V3 参数面（v3FlagErrors）", () => {
  it("非 V3 恒零拒绝（默认路径零变）", () => {
    expect(v3FlagErrors(flagInput({ evolutionV3: false, seedPoolsPath: undefined, round: undefined, patch: false }))).toEqual([])
    expect(v3ClosedChannelNotes(false)).toEqual([])
    expect(v3DeniedModuleKinds(false)).toEqual([])
  })

  it("V3 缺 seed-pools / round / patch 逐项点名", () => {
    const errors = v3FlagErrors(flagInput({ seedPoolsPath: undefined, round: undefined, metricSetPath: undefined, patch: false }))
    expect(errors).toHaveLength(4)
    expect(errors[0]).toContain("--seed-pools")
    expect(errors[1]).toContain("--round")
    expect(errors[1]).toContain("E_0")
    expect(errors[2]).toContain("--metric-set")
    expect(errors[3]).toContain("--patch")
  })

  it("V3 完整输入零拒绝", () => {
    expect(v3FlagErrors(flagInput())).toEqual([])
  })

  it("V3 逐旗标关闭外部通道，并注明正向通道归属", () => {
    const errors = v3FlagErrors(flagInput({
      noteFile: "/tmp/notes.md",
      evalSuffix: "nn",
      strengthGate: "on",
      routeAudit: "on",
      formalGateFeedback: true,
      finalClosingNudge: true,
      decisionValueEvidence: true,
      decisionValueAdoption: true,
      reflectStats: true,
      reflectMetrics: true,
      reflectStrictValidation: true,
      reflectRepairOnce: true,
    }))
    for (const channel of V3_CLOSED_CHANNEL_RULES) {
      expect(errors.some((line) => line.startsWith(`${channel.flag} `))).toBe(true)
    }
    // route-audit 的正向通道归 WP2：文案必须说明「先关不开」
    expect(errors.some((line) => line.includes("--route-audit") && line.includes("WP2"))).toBe(true)
  })

  it("仅开单个通道时只报一条（不做汇总式一句）", () => {
    const errors = v3FlagErrors(flagInput({ noteFile: "/tmp/notes.md" }))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("--note-file")
  })

  it("关闭通道清单里不含 metric-report（那是开放且需绑定的通道）", () => {
    expect(V3_CLOSED_CHANNELS).not.toContain("--metric-report")
    expect(V3_CLOSED_CHANNELS).not.toContain("--metric-records")
    // 旗标名清单与富表同源（顺序一致、逐项相等）
    expect([...V3_CLOSED_CHANNELS]).toEqual(V3_CLOSED_CHANNEL_RULES.map((channel) => channel.flag))
  })

  it("审计日志按 WP 归组列出待点亮的正向通道", () => {
    const notes = v3ClosedChannelNotes(true)
    expect(notes[0]).toContain("输入隔离")
    expect(notes.some((line) => line.includes("WP2") && line.includes("--route-audit"))).toBe(true)
    expect(notes.some((line) => line.includes("metric-report"))).toBe(true)
  })
})

// ── 池面 ──────────────────────────────────────────────────────────────────

describe("V3 池面（v3EvidencePoolOf）", () => {
  it("r=0 取初始证据池 E_0（无前驱评级池也合法）", () => {
    const resolved = v3EvidencePoolOf(poolsConfig(), 0)
    expect(resolved.errors).toEqual([])
    expect(resolved.pool?.id).toBe("E0")
    expect(resolved.pool?.rawSeeds).toEqual([1001, 1002])
  })

  it("r=1 取 E_1", () => {
    const resolved = v3EvidencePoolOf(poolsConfig(), 1)
    expect(resolved.pool?.id).toBe("E1")
  })

  it("缺该代次证据池时给出可诊断错误并点名 E_r", () => {
    const resolved = v3EvidencePoolOf(poolsConfig(), 2)
    expect(resolved.pool).toBeNull()
    expect(resolved.errors.join("\n")).toContain("E_2")
  })

  it("配置不合法（轮换不相等）由既有 machinery 拒绝", () => {
    const broken: SeedPoolsV1 = {
      ...poolsConfig(),
      pools: [
        poolOf("E2", "evidence", 2, [2001, 2002]),
        poolOf("V1", "rating", 1, [2001, 3003]),
      ],
      rotation: [{ round: 2, evidencePoolId: "E2", ratingPoolId: "V1" }],
    }
    const resolved = v3EvidencePoolOf(broken, 2)
    expect(resolved.pool).toBeNull()
    expect(resolved.errors.join("\n")).toContain("轮换")
  })
})

// ── 证据面 ────────────────────────────────────────────────────────────────

describe("V3 证据面（auditV3Evidence）", () => {
  it("E_r 对齐的两组证据审核通过", () => {
    const audit = auditOf({
      groups: [
        groupOf(),
        groupOf({
          label: "vs-opp-b",
          dir: "/tmp/runs/vs-opp-b",
          summary: {
            perGame: [
              { gameDir: "game-2001", seed: 2001, planSide: 1 },
              { gameDir: "game-2002", seed: 2002, planSide: 1 },
            ],
          },
        }),
      ],
    })
    expect(audit.errors).toEqual([])
    expect(audit.ok).toBe(true)
    expect(audit.visibleSeeds).toEqual([2001, 2002])
    expect(audit.games).toBe(4)
    expect(audit.notes.join("\n")).toContain("E1")
    expect(audit.groups.every((group) => group.identityComplete)).toBe(true)
  })

  it("缺池标签的旧产物不可用作 V3 证据", () => {
    const audit = auditOf({ groups: [groupOf({ summary: { seedPool: undefined } })] })
    expect(audit.ok).toBe(false)
    expect(audit.errors.join("\n")).toContain("缺 seedPool 池标签")
  })

  it("V 池产物借道被拒（点名评级池）", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          seedPool: {
            poolId: "V1",
            pool: "rating",
            deriveVersion: RANDOM_SEED_DERIVE_VERSION,
            frozenAt: FROZEN_AT,
          },
        },
      })],
    })
    expect(audit.ok).toBe(false)
    const joined = audit.errors.join("\n")
    expect(joined).toContain("V1")
    expect(joined).toContain("评级池 V")
    expect(joined).toContain("只接受 evidence 池标签")
  })

  it("H 池产物借道被拒（点名封存池）", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          seedPool: {
            poolId: "H1",
            pool: "heldout",
            deriveVersion: RANDOM_SEED_DERIVE_VERSION,
            frozenAt: FROZEN_AT,
          },
        },
      })],
    })
    expect(audit.errors.join("\n")).toContain("封存池 H")
  })

  it("派生版本/冻结时点不一致即拒（跨批混用）", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          seedPool: {
            poolId: "E1",
            pool: "evidence",
            deriveVersion: RANDOM_SEED_DERIVE_VERSION + 1,
            frozenAt: "2026-11-01T00:00:00.000Z",
          },
        },
      })],
    })
    const joined = audit.errors.join("\n")
    expect(joined).toContain("deriveVersion")
    expect(joined).toContain("frozenAt")
  })

  it("显式 seed 越出 E_r 即拒", () => {
    const audit = auditOf({
      groups: [groupOf({ summary: { seeds: [2001, 7777] } })],
    })
    expect(audit.errors.join("\n")).toContain("7777")
    expect(audit.ok).toBe(false)
  })

  it("缺显式 seeds 清单即拒（逐局身份无法说清）", () => {
    const audit = auditOf({ groups: [groupOf({ summary: { seeds: undefined } })] })
    expect(audit.errors.join("\n")).toContain("缺显式 seeds")
  })

  it("局数与 seed 数不一致即拒", () => {
    const audit = auditOf({ groups: [groupOf({ summary: { games: 3 } })] })
    expect(audit.errors.join("\n")).toContain("summary.games=3")
  })

  it("seatPairs 时局数 = 2 × seed 数", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          games: 4,
          seatPairs: true,
          perGame: [
            { gameDir: "game-2001", seed: 2001, planSide: 0 },
            { gameDir: "game-2001-b", seed: 2001, planSide: 1 },
            { gameDir: "game-2002", seed: 2002, planSide: 0 },
            { gameDir: "game-2002-b", seed: 2002, planSide: 1 },
          ],
        },
      })],
    })
    expect(audit.errors).toEqual([])
    expect(audit.groups[0]!.identityComplete).toBe(true)
  })

  it("重复训练样本 (seed, planSide) 即拒——换 gameDir 也算重复", () => {
    // 冻结契约：重复判据 = (seed, planSide)，与 gameDir 无关。同 seed 同座次换一个目录名
    // 复制一份，仍是同一训练样本被数两次（有效样本量不得虚报）。gameDir 只进绑定三元组。
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          perGame: [
            { gameDir: "game-2001", seed: 2001, planSide: 0 },
            { gameDir: "game-2001-copy", seed: 2001, planSide: 0 },
          ],
        },
      })],
    })
    expect(audit.errors.join("\n")).toContain("重复训练样本")
    expect(audit.errors.join("\n")).toContain("换 gameDir 复制也仍是同一样本")
    expect(audit.groups[0]!.identityComplete).toBe(false)
  })

  it("完全相同的逐局行也按重复样本拒", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          perGame: [
            { gameDir: "game-2001", seed: 2001, planSide: 0 },
            { gameDir: "game-2001", seed: 2001, planSide: 0 },
          ],
        },
      })],
    })
    expect(audit.errors.join("\n")).toContain("重复训练样本")
  })

  it("seatPairs 座位不全即拒（同 seed 两座必须各一局）", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          games: 4,
          seatPairs: true,
          perGame: [
            { gameDir: "game-2001", seed: 2001, planSide: 0 },
            { gameDir: "game-2002", seed: 2002, planSide: 0 },
            { gameDir: "game-2002-b", seed: 2002, planSide: 1 },
            // seed 2001 缺 planSide 1
          ],
        },
      })],
    })
    const joined = audit.errors.join("\n")
    expect(joined).toContain("座位不全")
    expect(joined).toContain("planSide 1")
    expect(audit.groups[0]!.identityComplete).toBe(false)
  })

  it("未开 seatPairs 时每 seed 只能一局（多出一条即拒）", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          games: 3,
          perGame: [
            { gameDir: "game-2001", seed: 2001, planSide: 0 },
            { gameDir: "game-2001-b", seed: 2001, planSide: 1 },
            { gameDir: "game-2002", seed: 2002, planSide: 0 },
          ],
        },
      })],
    })
    expect(audit.errors.join("\n")).toContain("应为 1")
  })

  it("审核读数暴露逐局身份元组（供 metric 绑定精确匹配）", () => {
    const audit = auditOf()
    expect(audit.errors).toEqual([])
    expect(audit.groups[0]!.gameIdentities).toEqual([
      { dir: "/tmp/runs/vs-opp-a", planId: "plan-r1", label: "vs-opp-a", seed: 2001, planSide: 0, gameDir: "game-2001" },
      { dir: "/tmp/runs/vs-opp-a", planId: "plan-r1", label: "vs-opp-a", seed: 2002, planSide: 0, gameDir: "game-2002" },
    ])
  })

  it("perGame 缺 gameDir 即拒（逐局身份需要三元组）", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: {
          perGame: [
            { gameDir: "game-2001", seed: 2001, planSide: 0 },
            { seed: 2002, planSide: 0 },
          ],
        },
      })],
    })
    expect(audit.errors.join("\n")).toContain("gameDir 缺失")
    expect(audit.groups[0]!.identityComplete).toBe(false)
  })

  it("perGame 未覆盖声明的 seed 即拒", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: { perGame: [{ gameDir: "game-2001", seed: 2001, planSide: 0 }] },
      })],
    })
    expect(audit.errors.join("\n")).toContain("未覆盖")
  })

  it("perGame 行数少于 games 即拒", () => {
    const audit = auditOf({
      groups: [groupOf({
        summary: { games: 2, perGame: [{ gameDir: "game-2001", seed: 2001, planSide: 0 }] },
      })],
    })
    expect(audit.errors.join("\n")).toContain("summary.perGame 有 1 行")
  })

  it("summary.planId 与计划文件 planId 不一致即拒（错批/跨代）", () => {
    const audit = auditOf({
      groups: [groupOf({ plan: { planId: "plan-r2" } })],
    })
    expect(audit.errors.join("\n")).toContain("与计划文件 planId=plan-r2 不一致")
  })

  it("缺计划身份与缺 gameVersion 都点名", () => {
    const audit = auditOf({
      groups: [groupOf({ plan: undefined, summary: { gameVersion: undefined } })],
    })
    const joined = audit.errors.join("\n")
    expect(joined).toContain("缺计划文件身份")
    expect(joined).toContain("未标注 gameVersion")
  })

  it("空证据集即拒", () => {
    const audit = auditOf({ groups: [] })
    expect(audit.errors.join("\n")).toContain("V3 证据为空")
  })
})

// ── 段面与模块面 ──────────────────────────────────────────────────────────

describe("V3 段面与模块面", () => {
  it("非 V3 全部段可用（默认路径零变）", () => {
    for (const entry of V3_CLOSED_SECTIONS) {
      expect(v3SectionEnabled(entry.section, false)).toBe(true)
    }
  })

  it("V3 下关闭表内的段一律不可用", () => {
    for (const entry of V3_CLOSED_SECTIONS) {
      expect(v3SectionEnabled(entry.section, true)).toBe(false)
    }
    expect(V3_CLOSED_SECTIONS.map((entry) => entry.section)).toEqual([
      "opening-probe",
      "branch-q-scan",
      "alternates",
      "route-audit-evidence",
      "decision-value",
      "oracle-lite",
      "eval-summary",
    ])
  })

  it("V3 拒开执行模拟类模块，非 V3 不拒", () => {
    expect(v3DeniedModuleKinds(true)).toEqual(["plan_simulate", "cf_simulate"])
    expect(v3DeniedModuleKinds(false)).toEqual([])
    expect(V3_DENIED_MODULE_KINDS).toContain("cf_simulate")
  })
})

// ── 指标绑定面 ────────────────────────────────────────────────────────────

describe("V3 指标绑定（auditV3MetricBinding）", () => {
  // 已审核组（默认夹具）：负例都从这份真实身份集合出发——
  // identities = (dir=/tmp/runs/vs-opp-a, seed=2001, planSide=0, gameDir=game-2001)
  //            + (dir=/tmp/runs/vs-opp-a, seed=2002, planSide=0, gameDir=game-2002)
  function bindingOf(overrides: Partial<Parameters<typeof auditV3MetricBinding>[0]> = {}) {
    const audit = auditOf()
    expect(audit.ok).toBe(true)
    return auditV3MetricBinding({
      side: 0,
      round: 1,
      evidencePoolId: "E1",
      evidenceSeeds: [2001, 2002],
      deriveVersion: RANDOM_SEED_DERIVE_VERSION,
      reportData: { poolId: "E1", generation: 1, seedUse: "evidence", games: 2 },
      groups: audit.groups,
      records: [metricRecordOf({ rawSeed: 2001 }), metricRecordOf({ rawSeed: 2002 })],
      slices: [{ rawSeed: 2001, planSide: 0, runDirLabel: "vs-opp-a" }],
      ...overrides,
    })
  }

  it("同 E_r 且逐局身份元组精确命中时通过绑定", () => {
    const binding = bindingOf()
    expect(binding.errors).toEqual([])
    expect(binding.ok).toBe(true)
    expect(binding.notes.join("\n")).toContain("E1")
  })

  // ── 报告级 ──────────────────────────────────────────────────────────────
  it("poolId 缺省即拒（WP2 必须写入）", () => {
    const binding = bindingOf({ reportData: { poolId: null, generation: 1, seedUse: "evidence", games: 2 } })
    expect(binding.errors.join("\n")).toContain("poolId")
    expect(binding.errors.join("\n")).toContain("WP2")
  })

  it("poolId 不是本轮 E_r 即拒", () => {
    const binding = bindingOf({ reportData: { poolId: "E0", generation: 1, seedUse: "evidence", games: 2 } })
    expect(binding.errors.join("\n")).toContain("不是本轮证据池 E1")
  })

  it("generation 缺省或不等于本轮即拒", () => {
    const missing = bindingOf({ reportData: { poolId: "E1", generation: null, seedUse: "evidence", games: 2 } })
    expect(missing.errors.join("\n")).toContain("generation")
    const wrong = bindingOf({ reportData: { poolId: "E1", generation: 0, seedUse: "evidence", games: 2 } })
    expect(wrong.errors.join("\n")).toContain("不是本轮 r=1")
  })

  it("seedUse 只接受 evidence（metric-confirmation 属另一池确认批）", () => {
    const binding = bindingOf({
      reportData: { poolId: "E1", generation: 1, seedUse: "metric-confirmation", games: 2 },
    })
    expect(binding.errors.join("\n")).toContain("只接受 evidence")
  })

  it("报告局数与本臂已审核局数不一致即拒", () => {
    const binding = bindingOf({ reportData: { poolId: "E1", generation: 1, seedUse: "evidence", games: 5 } })
    expect(binding.errors.join("\n")).toContain("已审核证据局数 2")
  })

  it("缺逐局记录即拒（fail closed：只有报告无法证明来源）", () => {
    const binding = bindingOf({ records: null })
    expect(binding.errors.join("\n")).toContain("逐局记录")
    expect(binding.ok).toBe(false)
  })

  it("证据组逐局身份未通过审核时拒绝绑定（不在未核实身份上做绑定）", () => {
    const broken = auditV3Evidence({
      pool: v3EvidencePoolOf(poolsConfig(), 1).pool!,
      deriveVersion: RANDOM_SEED_DERIVE_VERSION,
      frozenAt: FROZEN_AT,
      // 缺 gameDir ⇒ identityComplete=false
      groups: [groupOf({ summary: { perGame: [{ seed: 2001, planSide: 0 }, { seed: 2002, planSide: 0 }] } })],
    })
    expect(broken.ok).toBe(false)
    const binding = bindingOf({ groups: broken.groups })
    expect(binding.errors.join("\n")).toContain("identityComplete=false")
  })

  // ── 逐局身份：笛卡尔拼接 / 换座 / 换目录 ────────────────────────────────
  it("拼接（字段各自合法但元组从未发生）即拒", () => {
    // seed / planId / dir 都合法，但 gameDir=game-9999 不在 perGame 里 ⇒ 该局不存在
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 2001, gameDir: "game-9999" }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("不在已审核证据里")
    expect(binding.errors.join("\n")).toContain("不接受拼接或换座记录")
  })

  it("换座即拒：同 seed 换成 planSide=1 不是已审核的那一局", () => {
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 2001, planSide: 1 }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("planSide=1")
    expect(binding.errors.join("\n")).toContain("不在已审核证据里")
  })

  it("同名目录伪装即拒：basename 相同但完整路径不同", () => {
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 2001, runDir: "/tmp/other/vs-opp-a" }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("/tmp/other/vs-opp-a 不是本臂已审核的 run 目录")
  })

  it("只给 basename 的 runDir fail closed（无法证明来源）", () => {
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 2001, runDir: "vs-opp-a" }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("只有目录名（basename）")
  })

  it("同一局复制多份占数即拒（一条身份只能被认领一次）", () => {
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 2001 }),
        // 同一局（同 dir/seed/planSide/gameDir）换一个 metricId 再写一份
        metricRecordOf({ rawSeed: 2001, metricId: "m-other", id: "other_metric" }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("重复认领同一逐局身份")
    expect(binding.errors.join("\n")).toContain("同一局复制多份不能当额外证据")
  })

  it("覆盖不全即拒（只覆盖子集不能冒充全量）", () => {
    const binding = bindingOf({ records: [metricRecordOf({ rawSeed: 2001 })] })
    expect(binding.errors.join("\n")).toContain("未覆盖 1 条已审核逐局身份")
  })

  it("planId 与该局所属组不一致即拒", () => {
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 2001, planId: "plan-other" }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("与该局所属组计划身份 plan-r1 不一致")
  })

  it("逐局记录的 V/H 池标签即拒", () => {
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 2001, seedPoolTag: "rating" }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("V/H 读数不得进入反思")
  })

  it("planSide / side 越界逐项点名", () => {
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 2001, side: 1 }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("与本侧 --side 0 不一致")
  })

  it("seed 越出证据池即拒", () => {
    const binding = bindingOf({
      records: [
        metricRecordOf({ rawSeed: 8888, gameDir: "game-8888" }),
        metricRecordOf({ rawSeed: 2002 }),
      ],
    })
    expect(binding.errors.join("\n")).toContain("8888 不属于证据池 E1")
  })

  // ── 注入切片 ────────────────────────────────────────────────────────────
  it("切片 seed / 组名越界即拒", () => {
    const binding = bindingOf({
      slices: [{ rawSeed: 9999, planSide: 0, runDirLabel: "vs-opp-zzz" }],
    })
    const joined = binding.errors.join("\n")
    expect(joined).toContain("vs-opp-zzz 不在本臂已审核的证据组内")
  })

  it("切片换座（同组内 seed 存在但 planSide 不匹配）即拒", () => {
    const binding = bindingOf({
      slices: [{ rawSeed: 2001, planSide: 1, runDirLabel: "vs-opp-a" }],
    })
    expect(binding.errors.join("\n")).toContain("已审核逐局身份里不存在（换座或外来切片）")
  })

  it("切片命中已审核身份时通过", () => {
    const binding = bindingOf({
      slices: [
        { rawSeed: 2001, planSide: 0, runDirLabel: "vs-opp-a" },
        { rawSeed: 2002, planSide: 0, runDirLabel: "vs-opp-a" },
      ],
    })
    expect(binding.errors).toEqual([])
  })
})
