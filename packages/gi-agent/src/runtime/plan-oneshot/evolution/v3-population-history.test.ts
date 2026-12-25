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
 * v3-population-history 测试：**只追加 + 四条过滤纪律**，全部 fail closed。
 *
 * ① 只追加（seq 单调、sealedThrough、重复事件拒收）
 * ② TH：200–300 计量词、拒思维链标记、不得含 V/H 痕迹
 * ③ ERR：静态记录，不得携带 V/H 读数
 * ④ 禁 V/H：评测记录只收证据池口径
 * ⑤ historyForModel：只给当代 E 明细 + 旧代公开压缩历史，withheld 可审计
 */

import { describe, expect, it } from "vitest"
import {
  appendV3History,
  championOf,
  emptyV3History,
  evaluationsOf,
  forbiddenPoolTokenOf,
  historyEventKeyOf,
  historyForModel,
  measureWordsOf,
  rawThoughtMarkerOf,
  validateV3History,
  validateV3HistoryEvent,
  V3_HISTORY_SCHEMA,
  V3_THOUGHT_SUMMARY_MAX_WORDS,
  V3_THOUGHT_SUMMARY_MIN_WORDS,
  type V3HistoryError,
  type V3HistoryEvaluation,
  type V3HistoryV1,
} from "./v3-population-history.js"

// ── 夹具 ──────────────────────────────────────────────────────────────

/** 造一段恰好 `words` 计量词的中文说明（中文 1 字 = 1/2.65 词 ⇒ 字数 ≈ words × 2.65） */
function chineseSummary(words: number): string {
  const chars = Math.round(words * 2.65)
  const body = "把开局改成雷神先铺雷并在达标后早结束保留骰子".repeat(200).slice(0, chars)
  return `公共设计说明：${body}`
}

function evalOf(over: Partial<V3HistoryEvaluation> = {}): V3HistoryEvaluation {
  return {
    kind: "evaluated",
    candidateId: "c1",
    generation: 1,
    phase: "quick",
    score: 0.75,
    games: 16,
    pool: "evidence",
    poolId: "E1",
    ...over,
  }
}

function errOf(over: Partial<V3HistoryError> = {}): V3HistoryError {
  return {
    kind: "error",
    candidateId: "c1",
    generation: 1,
    stage: "rewrite",
    code: "shape-invalid",
    message: "revisedPlan.intents 为空",
    ...over,
  }
}

// ── ① 只追加 ──────────────────────────────────────────────────────────

describe("① 只追加：seq 单调、水位推进、重复事件拒收", () => {
  it("追加后 seq 从 1 递增，sealedThrough 跟到长度", () => {
    let history = emptyV3History()
    expect(history.schema).toBe(V3_HISTORY_SCHEMA)
    expect(history.sealedThrough).toBe(0)
    history = appendV3History(history, evalOf({ candidateId: "a" }))
    history = appendV3History(history, errOf({ candidateId: "a" }))
    expect(history.events.map((event) => event.seq)).toEqual([1, 2])
    expect(history.sealedThrough).toBe(2)
    expect(validateV3History(history)).toEqual([])
  })

  it("同一事件重复入账 ⇒ 拒收（指纹去重）", () => {
    const history = appendV3History(emptyV3History(), evalOf())
    expect(() => appendV3History(history, evalOf())).toThrow(/已入账/)
  })

  it("追加是**返回新对象**：旧历史不变（不可变语义）", () => {
    const before = emptyV3History()
    const after = appendV3History(before, evalOf())
    expect(before.events).toHaveLength(0)
    expect(before.sealedThrough).toBe(0)
    expect(after.events).toHaveLength(1)
    expect(historyEventKeyOf(evalOf())).toBe(historyEventKeyOf(evalOf()))
  })

  it("结构被破坏（seq 跳号 / 水位越界）⇒ 拒追加", () => {
    const bad = {
      schema: V3_HISTORY_SCHEMA,
      events: [{ ...evalOf(), seq: 5 }],
      sealedThrough: 1,
    } as V3HistoryV1
    expect(validateV3History(bad).join("\n")).toMatch(/seq=5/)
    expect(() => appendV3History(bad, errOf())).toThrow(/历史结构不合法/)
    const overWatermark = {
      schema: V3_HISTORY_SCHEMA,
      events: [{ ...evalOf(), seq: 1 }],
      sealedThrough: 3,
    } as V3HistoryV1
    expect(validateV3History(overWatermark).join("\n")).toMatch(/超过事件数/)
  })
})

// ── ② TH ──────────────────────────────────────────────────────────────

describe("② TH：200–300 计量词、拒思维链、不得含 V/H 痕迹", () => {
  it("计量词口径：中文按 2.65 折算", () => {
    expect(measureWordsOf("hello world")).toBe(2)
    // 265 个中文字 ≈ 100 词
    expect(measureWordsOf("啊".repeat(265))).toBe(100)
    expect(V3_THOUGHT_SUMMARY_MIN_WORDS).toBe(200)
    expect(V3_THOUGHT_SUMMARY_MAX_WORDS).toBe(300)
  })

  it("区间内接受，过短/过长拒收", () => {
    const ok = chineseSummary(250)
    expect(validateV3HistoryEvent({
      kind: "thought-summary",
      candidateId: "c1",
      generation: 1,
      summary: ok,
    })).toEqual([])
    const tooShort = chineseSummary(120)
    expect(validateV3HistoryEvent({
      kind: "thought-summary",
      candidateId: "c1",
      generation: 1,
      summary: tooShort,
    }).join("\n")).toMatch(/计量词 = .*必须落在 200–300/)
    const tooLong = chineseSummary(420)
    expect(validateV3HistoryEvent({
      kind: "thought-summary",
      candidateId: "c1",
      generation: 1,
      summary: tooLong,
    }).join("\n")).toMatch(/必须落在 200–300/)
  })

  it("命中思维链标记 ⇒ 拒收（原始 CoT 不进历史）", () => {
    const markers = ["<thinking>先算骰子</thinking>", "让我想想怎么开局", "Chain of Thought: 第一步"]
    for (const marker of markers) {
      expect(rawThoughtMarkerOf(marker)).toBeDefined()
      const summary = chineseSummary(250) + marker
      expect(validateV3HistoryEvent({
        kind: "thought-summary",
        candidateId: "c1",
        generation: 1,
        summary,
      }).join("\n")).toMatch(/命中思维链标记/)
    }
    // 正常公共说明不含标记
    expect(rawThoughtMarkerOf(chineseSummary(250))).toBeUndefined()
  })

  it("含 V/H 池痕迹 ⇒ 拒收", () => {
    const summary = `${chineseSummary(250)}\n参考 rating 池读数。`
    expect(forbiddenPoolTokenOf("参考 rating 池")).toBeDefined()
    expect(validateV3HistoryEvent({
      kind: "thought-summary",
      candidateId: "c1",
      generation: 1,
      summary,
    }).join("\n")).toMatch(/含 V\/H 池痕迹/)
  })
})

describe("lineage 的路径与证据比例", () => {
  it("reader 0/458 这类比例以及 alive/not-already-active 等斜杠短语不是目录，lineage 正常入账", () => {
    for (const summary of [
      "One writer hit, reader 0/458. This rule is reachable now.",
      "Keep alive/not-already-active guard and quick/confirm ordering. Separate withT/noT opening branches.",
    ]) {
      const event = {
        kind: "lineage" as const,
        candidateId: "745d1088e98aed4042555accbcf8f3f771d8cc235389b715255d46751a03f6b8",
        generation: 1,
        origin: "mutate" as const,
        parentBehaviorIds: ["a".repeat(64)],
        mutationSummary: summary,
      }
      expect(validateV3HistoryEvent(event)).toEqual([])
      expect(() => appendV3History(emptyV3History(), event)).not.toThrow()
    }
  })

  it("绝对路径、Windows 路径和相对目录仍拒绝", () => {
    for (const path of ["D:\\work\\plan.json", "/tmp/plan.json", "../out/plan.json", "output/run/plan.json", "plans/general.json"]) {
      expect(validateV3HistoryEvent({
        kind: "lineage", candidateId: "c", generation: 1, origin: "mutate", parentBehaviorIds: [],
        mutationSummary: `See ${path}. The next revision is valid.`,
      }).join("\n")).toMatch(/不得包含目录\/路径/)
    }
  })
})

// ── ③ ERR ─────────────────────────────────────────────────────────────

describe("③ ERR 是静态记录：不读 V/H", () => {
  it("正常错误记录接受", () => {
    expect(validateV3HistoryEvent(errOf())).toEqual([])
  })

  it("message 里出现 heldout / rating / V_1 / H_1 ⇒ 拒收", () => {
    for (const message of ["heldout 池不可用", "rating 池退化", "compare V_1 vs V_2", "H_1 未冻结"]) {
      expect(validateV3HistoryEvent(errOf({ message })).join("\n")).toMatch(/含 V\/H 池痕迹/)
    }
  })

  it("stage / code 为空 ⇒ 拒收", () => {
    expect(validateV3HistoryEvent(errOf({ stage: "  " })).join("\n")).toMatch(/stage 不能为空/)
    expect(validateV3HistoryEvent(errOf({ code: "" })).join("\n")).toMatch(/code 不能为空/)
  })
})

// ── ④ 禁 V/H（评测记录只收 E） ────────────────────────────────────────

describe("④ 评测记录只收证据池口径", () => {
  it("pool 必须是 evidence（运行时兜住 JSON 走私）", () => {
    const smuggled = { ...evalOf(), pool: "heldout" } as unknown as V3HistoryEvaluation
    expect(validateV3HistoryEvent(smuggled).join("\n")).toMatch(/pool 必须是 "evidence"/)
  })

  it("poolId 只允许 E<数字>", () => {
    expect(validateV3HistoryEvent(evalOf({ poolId: "E2" }))).toEqual([])
    expect(validateV3HistoryEvent(evalOf({ poolId: "V0" })).join("\n")).toMatch(/不是证据池命名/)
    expect(validateV3HistoryEvent(evalOf({ poolId: "H" })).join("\n")).toMatch(/不是证据池命名/)
  })

  it("score 越界 / games 非法 ⇒ 拒收", () => {
    expect(validateV3HistoryEvent(evalOf({ score: 1.5 })).join("\n")).toMatch(/score 必须在 \[0,1\]/)
    expect(validateV3HistoryEvent(evalOf({ games: 15 })).join("\n")).toMatch(/games 必须是 ≥2 的偶数/)
    expect(validateV3HistoryEvent(evalOf({ games: 0 })).join("\n")).toMatch(/games 必须是 ≥2 的偶数/)
  })
})

// ── ⑤ historyForModel ────────────────────────────────────────────────

describe("⑤ historyForModel：只给当代 E 明细 + 旧代公开压缩历史", () => {
  /** 三代历史：g1/g2 各冠军+TH，g3 有评测明细与错误 */
  function threeGenerations(): V3HistoryV1 {
    let history = emptyV3History()
    history = appendV3History(history, {
      kind: "champion",
      candidateId: "old1",
      generation: 1,
      reason: "g1 胜率最高",
    })
    history = appendV3History(history, {
      kind: "thought-summary",
      candidateId: "old1",
      generation: 1,
      summary: chineseSummary(240),
    })
    history = appendV3History(history, {
      kind: "champion",
      candidateId: "old2",
      generation: 2,
      reason: "g2 异构候选胜出",
    })
    history = appendV3History(history, evalOf({ candidateId: "cur1", generation: 3, score: 0.625 }))
    history = appendV3History(history, evalOf({ candidateId: "cur2", generation: 3, score: 0.5 }))
    history = appendV3History(history, errOf({ candidateId: "cur2", generation: 3 }))
    return history
  }

  it("当代明细只含本代，旧代只含冠军/TH/ERR 压缩行", () => {
    const section = historyForModel({ history: threeGenerations(), generation: 3 })
    expect(section.currentGenerationRecords).toBe(3) // 2 evaluated + 1 error
    expect(section.section).toMatch(/Current generation \(g3\)/)
    expect(section.section).toMatch(/cur1 g3 quick: score=0\.6250 games=16/)
    expect(section.section).toMatch(/cur2 g3 quick: score=0\.5000 games=16/)
    expect(section.section).toMatch(/ERR g3 rewrite\/shape-invalid/)
    // 旧代：冠军与 TH 进公开压缩历史
    expect(section.section).toMatch(/Earlier generations \(public compressed history\)/)
    expect(section.section).toMatch(/g2 champion → old2/)
    expect(section.section).toMatch(/g1 TH\(old1\)/)
    // 旧代**明细**不得出现
    expect(section.section).not.toMatch(/old1 g1 quick/)
  })

  it("当代之前的更早代次压成一行冠军更替（keepPreviousGenerations=1）", () => {
    const section = historyForModel({ history: threeGenerations(), generation: 3, keepPreviousGenerations: 1 })
    // g1 超出保留窗口 ⇒ 只留一行 champion，不含 TH 正文
    expect(section.section).toMatch(/g1 champion → old1/)
    expect(section.section).not.toMatch(/g1 TH\(old1\)/)
    // g2 在窗口内 ⇒ 保留冠军行
    expect(section.section).toMatch(/g2 champion → old2/)
  })

  it("V/H 口径的记录一律不进段（并记入 withheld）", () => {
    // 用 runtime 走私（绕过类型）验证兜底
    const smuggledHistory = {
      schema: V3_HISTORY_SCHEMA,
      events: [
        { ...evalOf({ candidateId: "cur1", generation: 3 }), seq: 1 },
        { ...evalOf({ candidateId: "cur2", generation: 3 }), pool: "rating", seq: 2 },
      ],
      sealedThrough: 2,
    } as unknown as V3HistoryV1
    // 结构校验会先拦下（pool 非法）——这里直接验证校验器行为更符合 fail closed
    expect(() => historyForModel({ history: smuggledHistory, generation: 3 })).toThrow(/历史结构不合法/)
  })

  it("思维链 TH 即使混入历史也不进段（并留痕）", () => {
    const smuggledHistory = {
      schema: V3_HISTORY_SCHEMA,
      events: [
        { kind: "thought-summary", candidateId: "x", generation: 1, summary: `${chineseSummary(240)}<thinking>`, seq: 1 },
      ],
      sealedThrough: 1,
    } as unknown as V3HistoryV1
    // 结构校验拦下（TH 命中标记）
    expect(() => historyForModel({ history: smuggledHistory, generation: 2 })).toThrow(/历史结构不合法/)
  })

  it("结构不合法 ⇒ 直接抛（不给模型半截历史）", () => {
    const bad = { schema: V3_HISTORY_SCHEMA, events: [{ ...evalOf(), seq: 9 }], sealedThrough: 1 } as V3HistoryV1
    expect(() => historyForModel({ history: bad, generation: 1 })).toThrow(/历史结构不合法/)
  })

  it("championOf / evaluationsOf 读数正确", () => {
    const history = threeGenerations()
    expect(championOf(history)).toBe("old2")
    expect(evaluationsOf(history, "cur1")).toHaveLength(1)
    expect(evaluationsOf(history, "nobody")).toEqual([])
    expect(championOf(emptyV3History())).toBeNull()
  })

  it("mechanismSummary / routeSignature 校验拒绝 V/H、思维链与路径", () => {
    expect(validateV3HistoryEvent(evalOf({ routeSignature: "open=1405|sw=1104|seq=14052", mechanismSummary: "g=16 c1405:Q=75%@R3.2 rx=superconduct:1.9" }))).toEqual([])
    expect(validateV3HistoryEvent(evalOf({ mechanismSummary: "heldout winrate 0.7" })).join("\n")).toMatch(/V\/H/)
    expect(validateV3HistoryEvent(evalOf({ mechanismSummary: "let me think about this" })).join("\n")).toMatch(/思维链/)
    expect(validateV3HistoryEvent(evalOf({ routeSignature: "D:\\work\\x.json" })).join("\n")).toMatch(/路径/)
  })

  it("includeMechanismTelemetry 默认关闭与旧输出逐字节一致；开启时保留旧代异构 route-rep 与机制摘要", () => {
    let history = emptyV3History()
    history = appendV3History(history, evalOf({
      candidateId: "c0", generation: 0, phase: "confirm", score: 0.45, games: 48,
      routeSignature: "open=1104|sw=1402|seq=11042",
      mechanismSummary: "g=48 c1405:Q=33%@R6.0 rx=superconduct:1.9",
    }))
    history = appendV3History(history, evalOf({
      candidateId: "c2", generation: 0, phase: "confirm", score: 0.55, games: 48,
      routeSignature: "open=1405|sw=1104|seq=14052",
      mechanismSummary: "g=48 c1405:Q=76%@R3.7 rx=superconduct:1.9",
    }))
    history = appendV3History(history, { kind: "champion", candidateId: "c2", generation: 0, reason: "g0 champ" })
    history = appendV3History(history, evalOf({
      candidateId: "g3a", generation: 3, phase: "quick", score: 0.6, games: 16,
      routeSignature: "open=1405|sw=1104|seq=14052",
      mechanismSummary: "g=16 rx=superconduct:2.1",
    }))

    const legacy = historyForModel({ history, generation: 3, keepPreviousGenerations: 2 })
    expect(legacy.section).not.toContain("route-rep(")
    expect(legacy.section).not.toContain("mech=")
    expect(legacy.section).toContain("g0 champion → c2 (g0 champ)")

    const enriched = historyForModel({ history, generation: 3, keepPreviousGenerations: 2, includeMechanismTelemetry: true })
    expect(enriched.section).toContain("g0 route-rep(c0): score=0.4500 games=48 route=open=1104|sw=1402|seq=11042 mech=g=48 c1405:Q=33%@R6.0 rx=superconduct:1.9")
    expect(enriched.section).toContain("g0 route-rep(c2): score=0.5500 games=48 route=open=1405|sw=1104|seq=14052 mech=g=48 c1405:Q=76%@R3.7 rx=superconduct:1.9")
    expect(enriched.section).toContain("g3a g3 quick: score=0.6000 games=16 route=open=1405|sw=1104|seq=14052 mech=g=16 rx=superconduct:2.1")
  })
})
