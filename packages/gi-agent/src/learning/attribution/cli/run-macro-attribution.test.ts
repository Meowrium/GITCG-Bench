// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L2 宏行动层 CLI 的**纯函数**单测：声明读取 → 折叠落点 → 联盟强制 → 截断 Shapley 的
 * 逐种子展开 → 报告渲染。引擎侧（提取决策点 / 反事实 rollout）不在此单测范围。
 */

import { describe, expect, it } from "vitest"

import { subsetKey, truncatedShapleyFromValues } from "../macro-attribution.js"
import {
  forcedStepsForCoalition,
  foldRowOf,
  formatMacroAttributionReport,
  identicalSeries,
  macroIdOf,
  macroInputsOfComboLines,
  markLooseFolds,
  meanAndSigma,
  milestonesOfComboLines,
  ordinalTableOf,
  parseExtraComboLinesFile,
  shapleyPerSeed,
  type GlobalDecision,
  type MacroAttributionReportV1,
  type MacroFoldRow,
} from "./run-macro-attribution.js"

const decisions: GlobalDecision[] = [
  { entry_index: 4, identity: "useSkill#13062", def_id: 13062, round: 1, actor: 0 },
  { entry_index: 9, identity: "tune#330002", def_id: 330002, round: 1, actor: 0 },
  { entry_index: 10, identity: "useSkill#13062", def_id: 13062, round: 1, actor: 1 },
  { entry_index: 18, identity: "playCard#331301", def_id: 331301, round: 2, actor: 0 },
  { entry_index: 20, identity: "switch#1403", def_id: 1403, round: 2, actor: 0 },
]
const sideTrace = decisions.filter((d) => d.actor === 0)

describe("macroInputsOfComboLines", () => {
  it("skillDefId ⇒ 唯一身份 useSkill#<id>；cardDefId-only ⇒ identity 留 null（不伪造）", () => {
    const { macros, skipped } = macroInputsOfComboLines([
      {
        index: 0,
        name: "超载连锁",
        steps: [
          { action: "playCard", cardDefId: 331302, skillDefId: null },
          { action: "useSkill", cardDefId: null, skillDefId: 14032 },
        ],
        diceCost: "1pyro+3electro",
      },
    ])
    expect(skipped).toEqual([])
    expect(macros).toHaveLength(1)
    expect(macros[0]!.macro_id).toBe("combo:0:超载连锁")
    expect(macros[0]!.declared_by).toBe("comboLine")
    expect(macros[0]!.steps).toEqual([
      { def_id: 331302, identity: null, text: "playCard#331302" },
      { def_id: 14032, identity: "useSkill#14032", text: "useSkill#14032" },
    ])
  })

  it("text 是 action#defId 而非裸 action（裸 action 会命中任意同 action 决策点）", () => {
    const { macros } = macroInputsOfComboLines([
      { index: 1, name: "x", steps: [{ action: "playCard", cardDefId: 331301 }] },
    ])
    expect(macros[0]!.steps[0]!.text).toBe("playCard#331301")
    expect(macros[0]!.steps[0]!.text).not.toBe("playCard")
  })

  it("无 steps[] ⇒ 进 skipped（不静默丢）", () => {
    const { macros, skipped } = macroInputsOfComboLines([
      { index: 2, name: "无步骤combo" },
      { index: 3, name: "空数组", steps: [] },
    ])
    expect(macros).toEqual([])
    expect(skipped).toHaveLength(2)
    expect(skipped[0]!.reason).toContain("无 steps[]")
  })

  it("某一步两个 id 都缺（如 switchActive）⇒ 整条 comboLine 进 skipped", () => {
    const { macros, skipped } = macroInputsOfComboLines([
      {
        index: 4,
        name: "含换人步",
        steps: [
          { action: "useSkill", skillDefId: 13062 },
          { action: "switchActive", cardDefId: null, skillDefId: null },
        ],
      },
    ])
    expect(macros).toEqual([])
    expect(skipped[0]!.reason).toContain("第 1 步")
  })

  it("index 缺席 ⇒ 用数组下标；name 缺席 ⇒ combo-<index>", () => {
    const { macros } = macroInputsOfComboLines([
      { name: "a", steps: [{ action: "useSkill", skillDefId: 1 }] },
      { steps: [{ action: "useSkill", skillDefId: 2 }] },
    ])
    expect(macros.map((m) => m.macro_id)).toEqual(["combo:0:a", "combo:1:combo-1"])
    expect(macroIdOf(7, "n")).toBe("combo:7:n")
  })

  it("declaredBy=manual ⇒ declared_by 与 macro_id 前缀都改（与 LLM 产物分开记账）", () => {
    const { macros } = macroInputsOfComboLines(
      [{ name: "手工宏", steps: [{ action: "useSkill", skillDefId: 14032 }, { action: "useSkill", skillDefId: 13062 }] }],
      "manual",
    )
    expect(macros[0]!.declared_by).toBe("manual")
    expect(macros[0]!.macro_id).toBe("manual:0:手工宏")
  })
})

describe("parseExtraComboLinesFile", () => {
  it("裸数组与 {comboLines:[…]} 两种形态都收", () => {
    const one = [{ name: "a", steps: [{ action: "useSkill", skillDefId: 1 }] }]
    expect(parseExtraComboLinesFile(one)).toEqual(one)
    expect(parseExtraComboLinesFile({ comboLines: one })).toEqual(one)
  })

  it("其它形态抛错（不静默当空集）", () => {
    expect(() => parseExtraComboLinesFile({ lines: [] })).toThrow(/裸数组或 \{comboLines/)
    expect(() => parseExtraComboLinesFile(null)).toThrow(/裸数组或 \{comboLines/)
  })
})

describe("ordinalTableOf", () => {
  it("只数本侧、只数起点之后的决策，序号从 0 起", () => {
    const table = ordinalTableOf(decisions, 0, 9)
    expect([...table.entries()]).toEqual([
      [9, 0],
      [18, 1],
      [20, 2],
    ])
  })

  it("起点即首个决策点 ⇒ 该点 ordinal 0（rollout 起点第一次 choose 的口径）", () => {
    expect(ordinalTableOf(decisions, 0, 4).get(4)).toBe(0)
  })

  it("对手侧另算（side 1）", () => {
    expect([...ordinalTableOf(decisions, 1, 0).entries()]).toEqual([[10, 0]])
  })

  it("乱序输入也按 entry_index 排（序号表不依赖入参顺序）", () => {
    const shuffled = [decisions[4]!, decisions[0]!, decisions[3]!]
    expect([...ordinalTableOf(shuffled, 0, 4).entries()]).toEqual([
      [4, 0],
      [18, 1],
      [20, 2],
    ])
  })
})

describe("foldRowOf", () => {
  const combo = {
    macro_id: "combo:0:combo",
    label: "挂火→铺场",
    declared_by: "comboLine" as const,
    steps: [
      { def_id: 13062, identity: "useSkill#13062", text: "useSkill#13062" },
      { def_id: 331301, identity: null, text: "playCard#331301" },
    ],
  }

  it("命中落点带 entry/round/ordinal，且 action 词一致", () => {
    const row = foldRowOf(combo, sideTrace, ordinalTableOf(decisions, 0, 4))!
    expect(row.matched_steps).toBe(2)
    expect(row.complete).toBe(true)
    expect([row.from_entry_index, row.to_entry_index]).toEqual([4, 18])
    expect(row.matched_entries).toEqual([
      { step_index: 0, entry_index: 4, identity: "useSkill#13062", round: 1, ordinal: 0, action_matches: true },
      { step_index: 1, entry_index: 18, identity: "playCard#331301", round: 2, ordinal: 2, action_matches: true },
    ])
  })

  it("单步命中不算宏（≥2 步才算折叠成功）", () => {
    const single = { ...combo, steps: [combo.steps[0]!] }
    expect(foldRowOf(single, sideTrace, new Map())).toBeNull()
  })

  it("defId 腿命中但 action 词不同 ⇒ action_matches=false（口径精度的显式读数）", () => {
    const asTune = {
      ...combo,
      steps: [{ def_id: 331301, identity: null, text: "tune#331301" }, combo.steps[0]!],
    }
    // 声明顺序 tune→useSkill，轨迹里 playCard#331301(18) 在 useSkill#13062(4) 之后 ⇒ 不可折叠
    expect(foldRowOf(asTune, sideTrace, new Map())).toBeNull()
    const swapped = { ...asTune, steps: [...asTune.steps].reverse() }
    const row = foldRowOf(swapped, sideTrace, new Map())!
    expect(row.matched_entries[1]!.identity).toBe("playCard#331301")
    expect(row.matched_entries[1]!.action_matches).toBe(false)
  })

  it("ordinal 表缺该 entry ⇒ ordinal 为 null（消费侧据此记 n/a）", () => {
    const row = foldRowOf(combo, sideTrace, new Map())!
    expect(row.matched_entries.map((m) => m.ordinal)).toEqual([null, null])
  })
})

describe("markLooseFolds", () => {
  const row = (traceSteps: number): MacroFoldRow => ({
    macro_id: "m",
    label: "m",
    declared_by: "comboLine",
    declared_steps: 2,
    matched_steps: 2,
    from_entry_index: 1,
    to_entry_index: 2,
    trace_steps: traceSteps,
    complete: true,
    matched_entries: [],
  })

  it("跨度 > 阈值才标 loose；只标不丢（读数照报）", () => {
    const marked = markLooseFolds([row(12), row(13), row(2)], 12)
    expect(marked.map((r) => r.loose)).toEqual([false, true, false])
    expect(marked).toHaveLength(3)
    expect(marked[1]!.matched_steps).toBe(2)
  })

  it("不就地改原对象（纯函数）", () => {
    const input = [row(99)]
    markLooseFolds(input, 12)
    expect(input[0]!.loose).toBeUndefined()
  })
})

describe("forcedStepsForCoalition", () => {  const folds = new Map<string, MacroFoldRow>([
    [
      "m1",
      {
        macro_id: "m1",
        label: "m1",
        declared_by: "comboLine",
        declared_steps: 2,
        matched_steps: 2,
        from_entry_index: 4,
        to_entry_index: 9,
        trace_steps: 2,
        complete: true,
        matched_entries: [
          { step_index: 0, entry_index: 4, identity: "useSkill#13062", round: 1, ordinal: 0, action_matches: true },
          { step_index: 1, entry_index: 9, identity: "tune#330002", round: 1, ordinal: 1, action_matches: true },
        ],
      },
    ],
    [
      "m2",
      {
        macro_id: "m2",
        label: "m2",
        declared_by: "comboLine",
        declared_steps: 1,
        matched_steps: 1,
        from_entry_index: 9,
        to_entry_index: 18,
        trace_steps: 3,
        complete: false,
        matched_entries: [
          { step_index: 0, entry_index: 9, identity: "tune#330002", round: 1, ordinal: 1, action_matches: true },
          { step_index: 1, entry_index: 18, identity: "playCard#331301", round: 2, ordinal: 2, action_matches: true },
        ],
      },
    ],
  ])

  it("联盟 = 各宏命中落点的并集，按 ordinal 去重升序", () => {
    const { forced, unavailable } = forcedStepsForCoalition({ units: ["m1", "m2"], folds, side: 0 })
    expect(unavailable).toEqual([])
    expect(forced.map((f) => f.ordinal)).toEqual([0, 1, 2])
    expect(forced[0]).toEqual({ ordinal: 0, side: 0, identity: "useSkill#13062", round: 1, entry_index: 4 })
  })

  it("空联盟 ⇒ 无强制步（= v(∅) 的 π_ref 纯续打）", () => {
    expect(forcedStepsForCoalition({ units: [], folds, side: 0 }).forced).toEqual([])
  })

  it("未知单元 / ordinal 不可解析 / round 缺失 都进 unavailable（不被静默丢）", () => {
    const broken = new Map(folds)
    broken.set("m3", {
      ...folds.get("m1")!,
      macro_id: "m3",
      matched_entries: [
        { step_index: 0, entry_index: 4, identity: "useSkill#13062", round: -1, ordinal: 0, action_matches: true },
        { step_index: 1, entry_index: 9, identity: "tune#330002", round: 1, ordinal: null, action_matches: true },
      ],
    })
    const { forced, unavailable } = forcedStepsForCoalition({
      units: ["nope", "m3"],
      folds: broken,
      side: 0,
    })
    expect(forced).toEqual([])
    expect(unavailable).toHaveLength(3)
    expect(unavailable[0]).toContain("nope:无折叠")
    expect(unavailable.some((u) => u.includes("round 缺失"))).toBe(true)
    expect(unavailable.some((u) => u.includes("ordinal 不可解析"))).toBe(true)
  })
})

describe("shapleyPerSeed", () => {
  const units = ["a", "b"]
  const perSeedValues = new Map<string, number[]>([
    [subsetKey([]), [0, 0]],
    [subsetKey(["a"]), [1, 0]],
    [subsetKey(["b"]), [0, 1]],
    [subsetKey(["a", "b"]), [1, 1]],
  ])
  const permutations = [
    ["a", "b"],
    ["b", "a"],
  ]

  it("逐种子均值 ≡ truncatedShapleyFromValues 的单元值（同一估计量）", () => {
    const values = new Map<string, number>([
      [subsetKey([]), 0],
      [subsetKey(["a"]), 0.5],
      [subsetKey(["b"]), 0.5],
      [subsetKey(["a", "b"]), 1],
    ])
    const settled = truncatedShapleyFromValues({ units, values, permutations })
    const perSeed = shapleyPerSeed({ units, perSeedValues, permutations })
    for (const u of units) {
      const series = perSeed.get(u)!
      const { mean } = meanAndSigma(series)
      expect(mean).toBeCloseTo(settled.shapley.get(u)!, 12)
    }
    expect(perSeed.get("a")).toEqual([1, 0])
    expect(perSeed.get("b")).toEqual([0, 1])
    expect(settled.efficiencyGap).toBeCloseTo(0, 12)
  })

  it("缺联盟值 / 逐种子长度不一致 ⇒ 抛错（不静默补 0）", () => {
    expect(() =>
      shapleyPerSeed({
        units,
        perSeedValues: new Map([[subsetKey([]), [0, 0]]]),
        permutations,
      }),
    ).toThrow(/缺联盟逐种子值/)
    expect(() =>
      shapleyPerSeed({
        units,
        perSeedValues: new Map([
          [subsetKey([]), [0, 0]],
          [subsetKey(["a"]), [1, 0, 1]],
          [subsetKey(["b"]), [0, 1]],
          [subsetKey(["a", "b"]), [1, 1]],
        ]),
        permutations,
      }),
    ).toThrow(/长度不一致/)
  })

  it("置换数为 0 ⇒ 全 0 序列（不是 NaN）", () => {
    const perSeed = shapleyPerSeed({ units, perSeedValues, permutations: [] })
    expect(perSeed.get("a")).toEqual([])
  })
})

describe("meanAndSigma / identicalSeries", () => {
  it("均值与样本标准差", () => {
    expect(meanAndSigma([])).toEqual({ mean: 0, sigma: 0 })
    expect(meanAndSigma([1])).toEqual({ mean: 1, sigma: 0 })
    const { mean, sigma } = meanAndSigma([1, 0])
    expect(mean).toBeCloseTo(0.5, 12)
    expect(sigma).toBeCloseTo(Math.SQRT1_2, 12)
  })

  it("逐元素相同才判零扰动（长度不同不判）", () => {
    expect(identicalSeries([0, 1], [0, 1])).toBe(true)
    expect(identicalSeries([0, 1], [0, 1, 0])).toBe(false)
    expect(identicalSeries([0, 1], [0, 0])).toBe(false)
  })
})

describe("formatMacroAttributionReport", () => {
  const report: MacroAttributionReportV1 = {
    schema_version: "macro_attr.v1",
    generated_at: "T",
    game_id: "game-0001",
    perspective: 0,
    ref_policy: "baseline-policy",
    paired_seed_set: "s",
    decl_source: "a.json",
    units: [],
    shapley: [{ unit_id: "m1", value: 0.25, ci95: [0.1, 0.4], permutations: 4 }],
    efficiency_check: { units_total: 1, trace_delta_phi_total: null, gap: 0 },
    warnings: ["w1"],
    run_dir: "run",
    assertions_path: "a.json",
    decl_combo_lines: 1,
    decl_macros: 1,
    declaration_mix: {
      llm_combo_lines: 1,
      llm_macros: 1,
      manual_combo_lines: 0,
      manual_macros: 0,
      extra_combo_lines_path: null,
    },
    skipped_declarations: [],
    game_selection: { strategy: "auto", chosen: "game-0001", reason: "r" },
    games: [
      {
        game_dir: "game-0001",
        side: 0,
        decision_points: 5,
        side_decision_points: 4,
        foldable: 1,
        complete: 1,
        matched_steps: 2,
        folds: [],
      },
    ],
    macro_side: 0,
    macro_start_entry_index: 4,
    folds: [],
    coalitions: [
      {
        subset: "∅",
        units: [],
        value: 0.5,
        per_seed: [0, 1],
        ci95: [0.25, 0.75],
        forcing: { applied: 0, total: 0, misses: {} },
        forcing_complete: true,
        zero_perturbation: false,
        na: false,
        na_reasons: [],
      },
    ],
    unit_readings: [
      {
        unit_id: "m1",
        label: "宏A",
        value: 0,
        ci95: [-0.2, 0.2],
        permutations: 4,
        per_seed: [0, 0],
        sigma_d: 0,
        na: true,
        na_reasons: ["φ 的逐种子配对差分 95% CI 跨 0（子噪声）"],
      },
    ],
    fold_summary: {
      declared_steps: 2,
      matched_steps: 2,
      hit_rate: 1,
      macros_declared: 1,
      macros_folded: 1,
      macros_complete: 1,
    },
    no_perturbation_coalitions: 0,
    epoch: { rollouts_per_value: 8, coalitions: 1, rollouts: 8, permutations: 4 },
    elapsed_ms: 1,
    dry_run: false,
  }

  it("含四个必需小节 + n/a 不写成 0", () => {
    const md = formatMacroAttributionReport(report)
    for (const section of [
      "## 折叠命中",
      "## 截断 Shapley（宏单元）",
      "## 联盟值",
      "## 效率公理机检",
      "## 口径护栏",
    ]) {
      expect(md).toContain(section)
    }
    expect(md).toContain("| 宏A | n/a |")
    expect(md).toContain("子噪声")
    expect(md).toContain("warning: w1")
    expect(md).toContain("Σφ − (v(N) − v(∅)) = 0.000e+0")
  })

  it("dry-run（无联盟/无单元）也渲染得出（不崩、不编造读数）", () => {
    const md = formatMacroAttributionReport({
      ...report,
      coalitions: [],
      unit_readings: [],
      efficiency_check: { units_total: 1, trace_delta_phi_total: null, gap: null },
      dry_run: true,
    })
    expect(md).toContain("（dry-run：未评估任何联盟）")
    expect(md).toContain("（未结算：dry-run 或值表不齐）")
    expect(md).toContain("= n/a")
  })
})

// ── P-A（2026-09-27）：milestone 谓词抽取（L3 消费入口）─────────────────────
describe("milestonesOfComboLines", () => {
  it("只收带谓词的 comboLine；macro_id 与 macroInputsOfComboLines 同源；无谓词 ⇒ 不进列表", () => {
    const lines = [
      {
        index: 0, name: "链A",
        steps: [
          { action: "playCard", cardDefId: 331302, milestone: { when: [{ field: "self.active.energy", op: "==", value: 3 }] } },
          { action: "useSkill", skillDefId: 14032 },
        ],
        completeWhen: [{ field: "self.active.energy", op: ">=", value: 3 }],
        completionWindow: 2,
      },
      { index: 1, name: "无谓词", steps: [{ action: "useSkill", skillDefId: 14032 }] },
    ]
    const out = milestonesOfComboLines(lines)
    expect(out).toHaveLength(1)
    expect(out[0]!.macro_id).toBe("combo:0:链A")
    expect(out[0]!.steps).toEqual([{
      step_index: 0,
      action: "playCard",
      cardDefId: 331302,
      skillDefId: null,
      milestone: { when: [{ field: "self.active.energy", op: "==", value: 3 }] },
    }])
    expect(out[0]!.completeWhen).toEqual([{ field: "self.active.energy", op: ">=", value: 3 }])
    expect(out[0]!.completionWindow).toBe(2)
    // 新可选键对既有折叠口径零影响（同输入 ⇒ 同 macros）
    const { macros } = macroInputsOfComboLines(lines)
    expect(macros.map((m) => m.macro_id)).toEqual(["combo:0:链A", "combo:1:无谓词"])
  })

  it("只有 completeWhen（无 step milestone）也进列表；`at` 缺省不伪造", () => {
    const out = milestonesOfComboLines([
      { name: "仅完成谓词", steps: [{ action: "useSkill", skillDefId: 14032 }], completeWhen: [{ anyOf: [{ field: "hand.count", op: ">=", value: 2 }] }] },
    ])
    expect(out).toHaveLength(1)
    expect(out[0]!.steps).toEqual([])
    expect(out[0]!.completeWhen).toEqual([{ anyOf: [{ field: "hand.count", op: ">=", value: 2 }] }])
    expect(out[0]!.completionWindow).toBeNull()
  })
})
