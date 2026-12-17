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
 * v3-population-selection 测试：**两个入口 + 七条纪律**，全部 fail closed。
 *
 * 组织：① Top-2 只按真实终局（含"中间指标不得改判"）② 座位/对手完备与 CRN
 * ③ 父子同 schedule ④ Q/C 不混 + Q=16、C=32–48 ⑤ 禁 H ⑥ 公参不得绕过 + 每参照 ≥4 行
 * ⑦ 异构槽与早期指标 ⑧ 调度器入口与 v3-games 入口**同结果**。
 */

import { describe, expect, it } from "vitest"
import {
  mechanismSummaryOf,
  quickConfirmGamesRangeOf,
  rankV3Candidates,
  rankV3Population,
  selectV3Population,
  selectV3PopulationParents,
  V3_CONFIRM_TOTAL_GAMES_MAX,
  V3_CONFIRM_TOTAL_GAMES_MIN,
  V3_MIN_PUBLIC_REF_GATE_ROWS,
  V3_MIN_PUBLIC_REF_SEEDS,
  V3_MIN_PUBLIC_REFS,
  V3_QUICK_TOTAL_GAMES,
  type V3PopGame,
  type V3PopRankingCandidate,
  type V3SelectionCandidate,
} from "./v3-population-selection.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { V3PairedTerminalRow } from "./v3-games.js"

// ── 夹具 ──────────────────────────────────────────────────────────────

/** 最小合法计划：只控制首发与意图 id（机制摘要的两轴） */
function planOf(opener: number, intentIds: readonly string[] = []): GamePlanV1 {
  return {
    version: "GamePlanV2",
    planId: `plan-${opener}-${intentIds.join("-")}`,
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: opener, reason: "r" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
    fallback: { policy: "conservative" },
    intents: intentIds.map((id) => ({ id, entry_priority: 1, rules: [], edges: [] })),
  } as unknown as GamePlanV1
}

/** 一条成对终局（两座各自的胜负；`winner` 为座位号） */
function rowOf(input: {
  roster?: "evolution" | "public"
  opponentId: string
  seed: number
  /** 两座各自的胜者座位号；null = 平局 */
  side0: 0 | 1 | null
  side1: 0 | 1 | null
  pool?: "evidence" | "rating" | "heldout"
  rounds?: number
}): V3PairedTerminalRow {
  const rounds = input.rounds ?? 6
  const sideOf = (planSide: 0 | 1, winner: 0 | 1 | null) => ({
    planSide,
    winner,
    rounds,
    gameDir: `g-${input.opponentId}-${input.seed}-${planSide}`,
    candidateWon: winner !== null && winner === planSide,
  })
  const side0 = sideOf(0, input.side0)
  const side1 = sideOf(1, input.side1)
  const wins = [side0, side1].filter((side) => side.candidateWon).length
  const draws = [side0, side1].filter((side) => side.winner === null).length
  return {
    schema: "plan-evolution-v3-games/1",
    contestId: `c-${input.opponentId}-${input.seed}`,
    groupId: "g",
    roster: input.roster ?? "evolution",
    opponentId: input.opponentId,
    poolId: "E1",
    pool: input.pool ?? "evidence",
    seed: input.seed,
    side0,
    side1,
    candidateWins: wins,
    candidateLosses: 2 - wins - draws,
    draws,
  } as unknown as V3PairedTerminalRow
}

/** 生成训练 roster 读数：`opponents × seeds` 个 seed，每 seed 两座，全部按给定结果 */
function trainingRows(input: {
  opponents: readonly string[]
  seeds: readonly number[]
  /** 每座候选是否赢；缺省全胜 */
  outcome?: "win" | "loss" | "draw"
  /** 逐 seed 覆盖（用于造不同得分） */
  outcomeOf?: (opponentId: string, seed: number) => "win" | "loss" | "draw"
}): V3PairedTerminalRow[] {
  const rows: V3PairedTerminalRow[] = []
  for (const opponentId of input.opponents) {
    for (const seed of input.seeds) {
      const outcome = input.outcomeOf?.(opponentId, seed) ?? input.outcome ?? "win"
      // `winner` 是**座位号**，候选视角胜 = winner === planSide：
      // side0 里候选坐 0 座 ⇒ 胜为 0、负为 1；side1 里候选坐 1 座 ⇒ 胜为 1、负为 0。
      const side0: 0 | 1 | null = outcome === "win" ? 0 : outcome === "loss" ? 1 : null
      const side1: 0 | 1 | null = outcome === "win" ? 1 : outcome === "loss" ? 0 : null
      rows.push(rowOf({ opponentId, seed, side0, side1 }))
    }
  }
  return rows
}

/** Q=16 场 = 2 对手 × 4 seed × 2 座 */
const QUICK_OPPONENTS = ["trainA", "trainB"] as const
const QUICK_SEEDS = [101, 102, 103, 104] as const

function quickCandidate(input: {
  candidateId: string
  opener: number
  intentIds?: readonly string[]
  outcomeOf?: (opponentId: string, seed: number) => "win" | "loss" | "draw"
  publicGames?: V3PairedTerminalRow[]
  earlyMetrics?: Record<string, number>
}): V3SelectionCandidate {
  return {
    candidateId: input.candidateId,
    plan: planOf(input.opener, input.intentIds ?? []),
    rows: [
      ...trainingRows({
        opponents: QUICK_OPPONENTS,
        seeds: QUICK_SEEDS,
        ...(input.outcomeOf !== undefined ? { outcomeOf: input.outcomeOf } : {}),
      }),
      ...(input.publicGames ?? []),
    ],
    phase: "quick",
    ...(input.earlyMetrics !== undefined ? { earlyMetrics: input.earlyMetrics } : {}),
  }
}

/** 公共参照读数：2 参照 × 2 seed × 2 座 = 8 行（≥ gate 的 4 行/参照） */
function publicRows(outcome: "win" | "loss" | "draw" = "win"): V3PairedTerminalRow[] {
  const rows: V3PairedTerminalRow[] = []
  for (const opponentId of ["pubA", "pubB"]) {
    for (const seed of [901, 902]) {
      const side0: 0 | 1 | null = outcome === "win" ? 0 : outcome === "loss" ? 1 : null
      const side1: 0 | 1 | null = outcome === "win" ? 1 : outcome === "loss" ? 0 : null
      rows.push(rowOf({ roster: "public", opponentId, seed, side0, side1 }))
  }
  }
  return rows
}

// ── ① Top-2 只按真实终局 ───────────────────────────────────────────────

describe("① Top-2 只按真实终局配对得分", () => {
  it("得分 = 两座胜负（胜1/平0.5/负0），排序稳定", () => {
    const result = selectV3Population({
      phase: "quick",
      k: 3,
      candidates: [
        quickCandidate({ candidateId: "a", opener: 1104, outcomeOf: () => "win" }),
        quickCandidate({ candidateId: "b", opener: 1407, outcomeOf: () => "draw" }),
        quickCandidate({ candidateId: "c", opener: 1107, outcomeOf: () => "loss" }),
        quickCandidate({ candidateId: "d", opener: 1110, intentIds: ["setup"], outcomeOf: () => "win" }),
      ],
    })
    expect(result.errors).toEqual([])
    const byId = new Map(result.rankings.map((item) => [item.candidateId, item]))
    expect(byId.get("a")!.score).toBe(1)
    expect(byId.get("b")!.score).toBe(0.5)
    expect(byId.get("c")!.score).toBe(0)
    // 同分（a 与 d 都是 1）按 id 升序稳定
    expect(result.rankings.map((item) => item.candidateId)).toEqual(["a", "d", "b", "c"])
    expect(result.top2).toEqual(["a", "d"])
  })

  it("早期指标**不参与** Top-2（只影响第 3 槽）", () => {
    const result = selectV3Population({
      phase: "quick",
      k: 3,
      earlyMetricKeys: ["fixed_dealt_r1"],
      candidates: [
        // 低分但早期指标极高 ⇒ 仍进不了 Top-2
        quickCandidate({ candidateId: "low", opener: 1104, outcomeOf: () => "loss", earlyMetrics: { fixed_dealt_r1: 99 } }),
        quickCandidate({ candidateId: "mid", opener: 1407, outcomeOf: () => "draw" }),
        quickCandidate({ candidateId: "high", opener: 1107, outcomeOf: () => "win" }),
        quickCandidate({ candidateId: "alt", opener: 1110, intentIds: ["setup"], outcomeOf: () => "loss" }),
      ],
    })
    expect(result.errors).toEqual([])
    expect(result.top2).toEqual(["high", "mid"])
    expect(result.rankings[0]!.candidateId).toBe("high")
  })
})

// ── ② 座位/对手完备与 CRN ──────────────────────────────────────────────

describe("② 对手与座位完备 / CRN", () => {
  it("缺一座 ⇒ 报错", () => {
    const broken = quickCandidate({ candidateId: "a", opener: 1104 })
    const rows = broken.rows.filter((row, index) => index !== 0 || row.side0.planSide !== 0)
    // 直接删掉某个 seed 的 side0
    const missing = { ...broken, rows: rows.slice(1) }
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      candidates: [missing, quickCandidate({ candidateId: "b", opener: 1407 })],
    })
    expect(result.errors.join("\n")).toMatch(/两座齐|终局计数与配对结构不符|训练 roster 总场/)
  })

  it("重复配对键 ⇒ 报错", () => {
    const candidate = quickCandidate({ candidateId: "a", opener: 1104 })
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      candidates: [{ ...candidate, rows: [...candidate.rows, candidate.rows[0]!] }],
    })
    expect(result.errors.join("\n")).toMatch(/重复的配对键/)
  })

  it("**跨对手** seed 分布不同是合法的（16 场分 3 对手 = 3/3/2），不得拒", () => {
    // 3 个对手分别 3/3/2 个 seed ⇒ 3×2 + 3×2 + 2×2 = 16 场
    const rows = [
      ...trainingRows({ opponents: ["trainA"], seeds: [11, 12, 13] }),
      ...trainingRows({ opponents: ["trainB"], seeds: [21, 22, 23] }),
      ...trainingRows({ opponents: ["trainC"], seeds: [31, 32] }),
    ]
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      candidates: [{ candidateId: "a", plan: planOf(1104), rows, phase: "quick" }],
    })
    expect(result.errors).toEqual([])
    // 签名逐对手记录，跨对手不要求相等
    expect(result.rankings[0]!.evolution.opponentIds).toEqual(["trainA", "trainB", "trainC"])
    expect(result.rankings[0]!.evolution.seedsByOpponent.trainA).toEqual([11, 12, 13])
    expect(result.rankings[0]!.evolution.seedsByOpponent.trainC).toEqual([31, 32])
    expect(result.rankings[0]!.evolution.games).toBe(16)
  })

  it("**同一对手**跨候选的 seed 不一致 ⇒ 报错（父与子必须打同一批种子）", () => {
    const a = quickCandidate({ candidateId: "a", opener: 1104 })
    // b 在 trainB 上换了一个 seed
    const bRows = trainingRows({ opponents: QUICK_OPPONENTS, seeds: [101, 102, 103, 999] })
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      candidates: [a, { candidateId: "b", plan: planOf(1407), rows: bRows, phase: "quick" }],
    })
    expect(result.errors.join("\n")).toMatch(/父与子必须同 schedule/)
  })

  it("非真实终局（0 回合）⇒ 报错", () => {
    const candidate = quickCandidate({ candidateId: "a", opener: 1104 })
    const rows = candidate.rows.map((row, index) => (index === 0 ? { ...row, side0: { ...row.side0, rounds: 0 } } : row))
    const result = rankV3Candidates({ phase: "quick", k: 3, candidates: [{ ...candidate, rows }] })
    expect(result.errors.join("\n")).toMatch(/不足 1 回合的终局/)
  })
})

// ── ③ 父子同 schedule ─────────────────────────────────────────────────

describe("③ 父与子必须同 schedule", () => {
  it("对手集不同 ⇒ 报错", () => {
    const a = quickCandidate({ candidateId: "a", opener: 1104 })
    const bRows = trainingRows({ opponents: ["trainA", "trainC"], seeds: QUICK_SEEDS })
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      candidates: [a, { candidateId: "b", plan: planOf(1407), rows: bRows, phase: "quick" }],
    })
    expect(result.errors.join("\n")).toMatch(/父与子必须同 schedule/)
  })

  it("seed 集不同 ⇒ 报错", () => {
    const a = quickCandidate({ candidateId: "a", opener: 1104 })
    const bRows = trainingRows({ opponents: QUICK_OPPONENTS, seeds: [201, 202, 203] })
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      candidates: [a, { candidateId: "b", plan: planOf(1407), rows: bRows, phase: "quick" }],
    })
    expect(result.errors.join("\n")).toMatch(/父与子必须同 schedule/)
  })
})

// ── ④ Q/C 不混 + 总场区间 ─────────────────────────────────────────────

describe("④ Q/C 不混，且 Q=16 / C=32–48 是训练 roster 总场", () => {
  it("候选声明的 phase 与 input 不一致 ⇒ 报错", () => {
    const quick = quickCandidate({ candidateId: "a", opener: 1104 })
    const confirmRows = trainingRows({ opponents: QUICK_OPPONENTS, seeds: [1, 2, 3, 4, 5, 6, 7, 8] })
    const result = rankV3Candidates({
      phase: "confirm",
      k: 3,
      candidates: [
        { candidateId: "a", plan: planOf(1104), rows: confirmRows, phase: "confirm" },
        { ...quick },
      ],
    })
    expect(result.errors.join("\n")).toMatch(/混在一起排名|训练 roster 总场/)
  })

  it("quick 必须恰好 16 场（多一座都拒）", () => {
    expect(V3_QUICK_TOTAL_GAMES).toBe(16)
    expect(quickConfirmGamesRangeOf("quick")).toEqual({ min: 16, max: 16 })
    const rows = trainingRows({ opponents: QUICK_OPPONENTS, seeds: [101, 102, 103, 104, 105] }) // 2×5×2=20
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      candidates: [{ candidateId: "a", plan: planOf(1104), rows, phase: "quick" }],
    })
    expect(result.errors.join("\n")).toMatch(/不在 quick 阶段的 16 场区间内/)
  })

  it("confirm 接受 32 与 48 场，拒绝 30 场", () => {
    expect(quickConfirmGamesRangeOf("confirm")).toEqual({ min: V3_CONFIRM_TOTAL_GAMES_MIN, max: V3_CONFIRM_TOTAL_GAMES_MAX })
    const ok32 = trainingRows({ opponents: QUICK_OPPONENTS, seeds: [1, 2, 3, 4, 5, 6, 7, 8] }) // 2×8×2=32
    expect(rankV3Candidates({
      phase: "confirm",
      k: 3,
      candidates: [{ candidateId: "a", plan: planOf(1104), rows: ok32, phase: "confirm" }],
    }).errors).toEqual([])
    const ok48 = trainingRows({ opponents: ["trainA", "trainB", "trainC"], seeds: [1, 2, 3, 4, 5, 6, 7, 8] }) // 3×8×2=48
    expect(rankV3Candidates({
      phase: "confirm",
      k: 3,
      candidates: [{ candidateId: "a", plan: planOf(1104), rows: ok48, phase: "confirm" }],
    }).errors).toEqual([])
    const bad30 = trainingRows({ opponents: QUICK_OPPONENTS, seeds: [1, 2, 3, 4, 5, 6, 7] }) // 2×7×2=28
    expect(rankV3Candidates({
      phase: "confirm",
      k: 3,
      candidates: [{ candidateId: "a", plan: planOf(1104), rows: bad30, phase: "confirm" }],
    }).errors.join("\n")).toMatch(/不在 confirm 阶段的 32–48 场区间内/)
  })
})

// ── ⑤ 禁 H ────────────────────────────────────────────────────────────

describe("⑤ 禁 H（heldout 读数不得进选择）", () => {
  it("行上标 heldout 池 ⇒ 报错", () => {
    const candidate = quickCandidate({ candidateId: "a", opener: 1104 })
    const rows = candidate.rows.map((row, index) => (index === 0 ? { ...row, pool: "heldout" as const } : row))
    const result = rankV3Candidates({ phase: "quick", k: 3, candidates: [{ ...candidate, rows }] })
    expect(result.errors.join("\n")).toMatch(/heldout 池读数/)
  })
})

// ── ⑥ 公参不得绕过 + 硬下限 ──────────────────────────────────────────

describe("⑥ 新子代不得绕过公共参照", () => {
  it("有冠军时，挑战者缺公参读数 ⇒ 报错", () => {
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      championId: "champ",
      candidates: [
        quickCandidate({ candidateId: "champ", opener: 1104, publicGames: publicRows() }),
        quickCandidate({ candidateId: "child", opener: 1407 }),
      ],
    })
    expect(result.errors.join("\n")).toMatch(/缺公共参照读数.*不得绕过公共参照/)
  })

  it("公参每参照行数 < gate 的 4 行 ⇒ 报错（不可放宽）", () => {
    expect(V3_MIN_PUBLIC_REF_GATE_ROWS).toBe(4)
    expect(V3_MIN_PUBLIC_REF_SEEDS).toBe(2)
    expect(V3_MIN_PUBLIC_REFS).toBe(2)
    // 每个参照只给 1 个 seed（= gate 2 行 < 4）
    const thin: V3PairedTerminalRow[] = [
      rowOf({ roster: "public", opponentId: "pubA", seed: 901, side0: 0, side1: 0 }),
      rowOf({ roster: "public", opponentId: "pubB", seed: 901, side0: 0, side1: 0 }),
    ]
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      championId: "champ",
      candidates: [
        quickCandidate({ candidateId: "champ", opener: 1104, publicGames: thin }),
      ],
    })
    expect(result.errors.join("\n")).toMatch(/低于硬下限 2/)
  })

  it("公参**逐参照**完整：3 个参照各 2 seed 全部通过（跨参照不要求同 seed 数）", () => {
    const rows: V3PairedTerminalRow[] = [
      ...["pubA", "pubB", "pubC"].flatMap((opponentId) => [
        rowOf({ roster: "public", opponentId, seed: 901, side0: 0, side1: 1 }),
        rowOf({ roster: "public", opponentId, seed: 902, side0: 0, side1: 1 }),
      ]),
    ]
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      championId: "champ",
      candidates: [quickCandidate({ candidateId: "champ", opener: 1104, publicGames: rows })],
    })
    expect(result.errors).toEqual([])
    expect(result.rankings[0]!.publicRefs!.opponentIds).toEqual(["pubA", "pubB", "pubC"])
    expect(result.rankings[0]!.publicRefs!.seedsByOpponent.pubA).toEqual([901, 902])
  })

  it("公参在**同一参照**上跨候选 seed 不同 ⇒ 报错", () => {
    const base = publicRows()
    const shifted = base.map((row) =>
      row.opponentId === "pubA" && row.seed === 902 ? { ...row, seed: 903 } : row)
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      championId: "champ",
      candidates: [
        quickCandidate({ candidateId: "champ", opener: 1104, publicGames: base }),
        quickCandidate({ candidateId: "child", opener: 1407, publicGames: shifted }),
      ],
    })
    expect(result.errors.join("\n")).toMatch(/公共参照赛程.*不同/)
  })

  it("公参照数量 < 2 ⇒ 报错", () => {
    const oneRef = [
      rowOf({ roster: "public", opponentId: "pubA", seed: 901, side0: 0, side1: 0 }),
      rowOf({ roster: "public", opponentId: "pubA", seed: 902, side0: 0, side1: 0 }),
    ]
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      championId: "champ",
      candidates: [quickCandidate({ candidateId: "champ", opener: 1104, publicGames: oneRef })],
    })
    expect(result.errors.join("\n")).toMatch(/低于硬下限 2/)
  })

  it("公参照赛程不一致 ⇒ 报错", () => {
    const result = rankV3Candidates({
      phase: "quick",
      k: 3,
      championId: "champ",
      candidates: [
        quickCandidate({ candidateId: "champ", opener: 1104, publicGames: publicRows() }),
        quickCandidate({
          candidateId: "child",
          opener: 1407,
          publicGames: [
            rowOf({ roster: "public", opponentId: "pubA", seed: 903, side0: 0, side1: 0 }),
            rowOf({ roster: "public", opponentId: "pubB", seed: 903, side0: 0, side1: 0 }),
          ],
        }),
      ],
    })
    expect(result.errors.join("\n")).toMatch(/公共参照赛程.*不同/)
  })
})

// ── ⑦ 异构槽 ──────────────────────────────────────────────────────────

describe("⑦ 第 3 槽 = 异构保护槽（首发/意图拓扑 + 早期指标优先）", () => {
  it("优先挑与 Top-2 拓扑都不同的", () => {
    const result = selectV3Population({
      phase: "quick",
      k: 3,
      candidates: [
        quickCandidate({ candidateId: "t1", opener: 1104, outcomeOf: () => "win" }),
        quickCandidate({ candidateId: "t2", opener: 1407, outcomeOf: () => "win" }),
        // 与 t1 同拓扑（同首发、同意图）；分数低于 Top-2，且**不是**异构
        quickCandidate({ candidateId: "clone", opener: 1104, outcomeOf: () => "draw" }),
        // 异构：不同首发 + 不同意图
        quickCandidate({ candidateId: "diff", opener: 1110, intentIds: ["setup"], outcomeOf: () => "loss" }),
      ],
    })
    expect(result.errors).toEqual([])
    expect(result.top2).toEqual(["t1", "t2"])
    expect(result.heterogeneity.candidateId).toBe("diff")
    expect(result.pool).toEqual(["t1", "t2", "diff"])
    expect(result.heterogeneity.reason).toMatch(/与 Top-2 均不同/)
  })

  it("同分异构候选之间按早期指标优先", () => {
    const result = selectV3Population({
      phase: "quick",
      k: 3,
      earlyMetricKeys: ["fixed_dealt_r1", "fixed_dice_left_r1"],
      candidates: [
        quickCandidate({ candidateId: "t1", opener: 1104, outcomeOf: () => "win" }),
        quickCandidate({ candidateId: "t2", opener: 1407, outcomeOf: () => "win" }),
        quickCandidate({
          candidateId: "altA",
          opener: 1110,
          intentIds: ["setup"],
          outcomeOf: () => "loss",
          earlyMetrics: { fixed_dealt_r1: 10, fixed_dice_left_r1: 2 },
        }),
        quickCandidate({
          candidateId: "altB",
          opener: 1111,
          intentIds: ["setup2"],
          outcomeOf: () => "loss",
          earlyMetrics: { fixed_dealt_r1: 12, fixed_dice_left_r1: 1 },
        }),
      ],
    })
    expect(result.errors).toEqual([])
    // altB 首个指标更高 ⇒ 进槽（即使终局得分相同）
    expect(result.heterogeneity.candidateId).toBe("altB")
  })

  it("没有异构候选 ⇒ 取最高分并留痕（不伪造异构）", () => {
    const result = selectV3Population({
      phase: "quick",
      k: 3,
      candidates: [
        quickCandidate({ candidateId: "t1", opener: 1104, intentIds: ["setup"], outcomeOf: () => "win" }),
        quickCandidate({ candidateId: "t2", opener: 1407, intentIds: ["setup"], outcomeOf: () => "win" }),
        quickCandidate({ candidateId: "same1", opener: 1104, intentIds: ["setup"], outcomeOf: () => "draw" }),
        quickCandidate({ candidateId: "same2", opener: 1407, intentIds: ["setup"], outcomeOf: () => "loss" }),
      ],
    })
    expect(result.errors).toEqual([])
    expect(result.heterogeneity.candidateId).toBe("same1")
    expect(result.notes.join("\n")).toMatch(/没有真正的异构候选/)
  })

  it("k 太小 ⇒ 报错（K≥3）", () => {
    const result = selectV3Population({
      phase: "quick",
      k: 2,
      candidates: [quickCandidate({ candidateId: "a", opener: 1104 })],
    })
    expect(result.errors.join("\n")).toMatch(/k 必须是 ≥3/)
  })
})

// ── ⑧ 两个入口同结果 ──────────────────────────────────────────────────

describe("⑧ 调度器入口与 v3-games 入口给出同一结论", () => {
  /** 把成对行摊平成调度器口径的逐座终局 */
  function gamesOf(rows: readonly V3PairedTerminalRow[], roster: "evolution" | "public" = "evolution"): V3PopGame[] {
    const games: V3PopGame[] = []
    for (const row of rows) {
      if (row.roster !== roster) continue
      games.push(
        { opponentId: row.opponentId, seed: row.seed, planSide: 0, winner: row.side0.winner, rounds: row.side0.rounds },
        { opponentId: row.opponentId, seed: row.seed, planSide: 1, winner: row.side1.winner, rounds: row.side1.rounds },
      )
    }
    return games
  }

  const rowCandidates = [
    quickCandidate({ candidateId: "t1", opener: 1104, outcomeOf: () => "win", publicGames: publicRows() }),
    quickCandidate({ candidateId: "t2", opener: 1407, outcomeOf: () => "draw", publicGames: publicRows() }),
    quickCandidate({
      candidateId: "diff",
      opener: 1110,
      intentIds: ["setup"],
      outcomeOf: () => "loss",
      publicGames: publicRows(),
    }),
  ]

  it("同一批读数：rankings / top2 / pool / 异构槽完全一致", () => {
    const viaRows = selectV3Population({ phase: "quick", k: 3, championId: "t1", candidates: rowCandidates })
    const popCandidates: V3PopRankingCandidate[] = rowCandidates.map((candidate) => ({
      behaviorId: candidate.candidateId,
      stage: "quick",
      games: gamesOf(candidate.rows),
      publicGames: gamesOf(candidate.rows, "public"),
      plan: candidate.plan,
    }))
    const viaPop = selectV3PopulationParents({ phase: "quick", k: 3, championId: "t1", candidates: popCandidates })
    expect(viaRows.errors).toEqual([])
    expect(viaPop.errors).toEqual([])
    expect(viaPop.top2).toEqual(viaRows.top2)
    expect(viaPop.pool).toEqual(viaRows.pool)
    expect(viaPop.heterogeneity.candidateId).toBe(viaRows.heterogeneity.candidateId)
    expect(viaPop.rankings.map((item) => [item.candidateId, item.score, item.games]))
      .toEqual(viaRows.rankings.map((item) => [item.candidateId, item.score, item.games]))
  })

  it("调度器口径也照样查 Q 场次与公参硬下限", () => {
    const popCandidates: V3PopRankingCandidate[] = [
      {
        behaviorId: "short",
        stage: "quick",
        games: gamesOf(trainingRows({ opponents: QUICK_OPPONENTS, seeds: [1, 2, 3] })), // 2×3×2=12 ≠ 16
      },
    ]
    const result = rankV3Population({ phase: "quick", k: 3, candidates: popCandidates })
    expect(result.errors.join("\n")).toMatch(/不在 quick 阶段的 16 场区间内/)
  })

  it("调度器口径缺一座 ⇒ 报错", () => {
    const games = gamesOf(trainingRows({ opponents: QUICK_OPPONENTS, seeds: QUICK_SEEDS }))
    const broken = games.slice(1) // 删掉 trainA/101 的 side0
    const result = rankV3Population({
      phase: "quick",
      k: 3,
      candidates: [{ behaviorId: "a", stage: "quick", games: broken }],
    })
    expect(result.errors.join("\n")).toMatch(/两座齐|终局计数与配对结构不符|训练 roster 总场/)
  })
})

// ── 机制摘要 ──────────────────────────────────────────────────────────

describe("mechanismSummaryOf：只认首发与意图拓扑两轴", () => {
  it("同首发 + 同意图 ⇒ 同 topologyHash；改一首发或加意图 ⇒ 变", () => {
    const a = mechanismSummaryOf(planOf(1104, ["setup"]))
    const b = mechanismSummaryOf(planOf(1104, ["setup"]))
    const c = mechanismSummaryOf(planOf(1407, ["setup"]))
    const d = mechanismSummaryOf(planOf(1104, ["setup", "burst"]))
    expect(a.topologyHash).toBe(b.topologyHash)
    expect(a.topologyHash).not.toBe(c.topologyHash)
    expect(a.topologyHash).not.toBe(d.topologyHash)
    expect(a.openerDefIds).toEqual([1104])
    expect(a.intentIds).toEqual(["setup"])
  })

  it("意图集合无序：顺序不同不算换拓扑", () => {
    const a = mechanismSummaryOf(planOf(1104, ["a", "b"]))
    const b = mechanismSummaryOf(planOf(1104, ["b", "a"]))
    expect(a.topologyHash).toBe(b.topologyHash)
  })

  it("改规则条数/阈值不算换拓扑（只作摘要读数）", () => {
    const base = planOf(1104)
    const moreRules = { ...base, rules: [...base.rules, { priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "x" }] } as GamePlanV1
    expect(mechanismSummaryOf(base).topologyHash).toBe(mechanismSummaryOf(moreRules).topologyHash)
    expect(mechanismSummaryOf(base).ruleCount).not.toBe(mechanismSummaryOf(moreRules).ruleCount)
  })
})

describe("mechanismSummaryOf：结构拓扑（不是 id 名字）", () => {
  type Plan = Parameters<typeof mechanismSummaryOf>[0]
  const basePlan = (): Record<string, unknown> => ({
    version: "GamePlanV2",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    author: "fixture",
    context: { gameVersion: "v6.3.0", deckCode: "AAAA", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: 1407, reason: "a" }, { characterDefId: 1107, reason: "b" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 10, when: [], then: { action_case: "useSkill", skill_def_id: 14072 }, reason: "r" }],
    intents: [
      {
        id: "open",
        entry_priority: 100,
        entry_when: [],
        rules: [{ priority: 1, when: [], then: { action_case: "useSkill", skill_def_id: 14072 }, reason: "x" }],
        next: [{ to: "branch", priority: 1, condition: [] }],
      },
      {
        id: "branch",
        entry_priority: 10,
        entry_when: [{ field: "hand.count", op: ">=", value: 5 }],
        rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "y" }],
      },
    ],
    fallback: { policy: "conservative" },
  })
  const hashOf = (plan: Record<string, unknown>): string => mechanismSummaryOf(plan as unknown as Plan).topologyHash

  it("重命名意图 / 改 reason / 只调阈值 ⇒ 同指纹（同构不冒充新机制）", () => {
    const base = basePlan()
    const renamed = basePlan()
    ;(renamed.intents as Record<string, unknown>[])[0]!.id = "opening-renamed"
    ;(renamed.intents as Record<string, unknown>[])[1]!.id = "branch-renamed"
    expect(hashOf(renamed)).toMatch(/^[0-9a-f]{12}$/)
    expect(hashOf(renamed)).toBe(hashOf(base))

    const prose = basePlan()
    ;(prose.rules as Record<string, unknown>[])[0]!.reason = "完全不同的说明文字"
    ;(prose.intents as Record<string, unknown>[])[0]!.reason = "another prose"
    expect(hashOf(prose)).toBe(hashOf(base))

    // 只调阈值（同字段同算子、值不同）⇒ 仍是快环精修
    const tuned = basePlan()
    ;((tuned.intents as Record<string, unknown>[])[1]!.entry_when as Record<string, unknown>[])[0]!.value = 3
    expect(hashOf(tuned)).toBe(hashOf(base))
  })

  it("首发顺序 / 入口有无 / 出边 / 规则动作真的不同 ⇒ 指纹不同", () => {
    const base = basePlan()

    const swapped = basePlan()
    ;(swapped.opening as Record<string, unknown>).chooseActive = [
      { characterDefId: 1107, reason: "b" },
      { characterDefId: 1407, reason: "a" },
    ]
    expect(hashOf(swapped)).not.toBe(hashOf(base))

    // 去掉入口 = 从"有门"变成"恒真"，是结构变化
    const noEntry = basePlan()
    delete (noEntry.intents as Record<string, unknown>[])[1]!.entry_when
    expect(hashOf(noEntry)).not.toBe(hashOf(base))

    // 出边目标变了 = 意图网变了
    const rerouted = basePlan()
    ;(((rerouted.intents as Record<string, unknown>[])[0]!.next as Record<string, unknown>[])[0]!).to = "burst"
    expect(hashOf(rerouted)).not.toBe(hashOf(base))

    // 删掉出边 = 网变了
    const noEdge = basePlan()
    delete (noEdge.intents as Record<string, unknown>[])[0]!.next
    expect(hashOf(noEdge)).not.toBe(hashOf(base))

    // 换 rule-action（技能/卡牌指认）= 动作集变了
    const otherSkill = basePlan()
    ;(((otherSkill.intents as Record<string, unknown>[])[0]!.rules as Record<string, unknown>[])[0]!).then = { action_case: "useSkill", skill_def_id: 14073 }
    expect(hashOf(otherSkill)).not.toBe(hashOf(base))

    const otherCard = basePlan()
    ;(((otherCard.intents as Record<string, unknown>[])[0]!.rules as Record<string, unknown>[])[0]!).then = { action_case: "playCard", card_def_id: 333002, target: 1407 }
    expect(hashOf(otherCard)).not.toBe(hashOf(base))

    // 顶层规则动作变了也进指纹
    const topAction = basePlan()
    ;(topAction.rules as Record<string, unknown>[])[0]!.then = { action_case: "declareEnd" }
    expect(hashOf(topAction)).not.toBe(hashOf(base))
  })

  it("意图条数（重数）是结构事实：多加一个意图 ⇒ 指纹不同", () => {
    const base = basePlan()
    const extra = basePlan()
    ;(extra.intents as Record<string, unknown>[]).push({
      id: "extra",
      entry_priority: 5,
      entry_when: [],
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "z" }],
    })
    expect(hashOf(extra)).not.toBe(hashOf(base))
  })
})
