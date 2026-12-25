// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * WP3 author 侧支持面的**纯函数**判据（不起子进程、不联网）。
 *
 * 钉四类：
 * ① TH 判据与 `v3-population-history` 同源（200–300 计量词 / 拒 CoT / 拒 V/H）；
 * ② 机制排除表与"带过来的 TH"的解析 fail closed（形状错就报错，不猜）；
 * ③ TH 旁档 schema（版本 / 键集 / `measuredWords` 自证 / `planId` 绑定）；
 * ④ argv：三个 `--population-*` 旗标都是 V3-only、模式归属明确、缺省不产段。
 */

import { describe, expect, it } from "vitest"
import {
  behavioralOpeningSignatureOf,
  buildPopulationAuthorNote,
  buildStratifiedDiversityGuidance,
  formatPopulationExcludeSection,
  formatPopulationThForwardSection,
  formatPopulationThoughtSummarySection,
  parsePopulationExclude,
  parsePopulationExcludeEnvelope,
  parsePopulationThForward,
  populationAuthorNoteIssues,
  populationThoughtSummaryIssues,
  V3_POPULATION_AUTHOR_NOTE_SCHEMA,
  V3_POPULATION_AUTHOR_NOTE_KEYS,
  V3_POPULATION_EXCLUDE_SCHEMA,
} from "./population-author-note.js"
import type { GamePlanV2 } from "../game-plan-v2.js"
import { parseArgs, populationPromptSections } from "./run-plan-author.js"
import type { AuthorArgs } from "./run-plan-author.js"
import { measureWordsOf } from "../evolution/v3-population-history.js"

const DECK = "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA"
const OPP = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"

/** 200–300 计量词区间内的正文（ASCII 词，`measureWordsOf` 逐词计数） */
function words(count: number, seed = "axis"): string {
  return Array.from({ length: count }, (_, index) => `${seed}${index % 11}`).join(" ")
}

function v3Argv(extra: readonly string[] = []): string[] {
  return [
    "--deck", DECK,
    "--unknown",
    "--evolution-v3",
    "--sequence-fields", "on",
    "--option-sequences", "off",
    "--turns", "3",
    "--out", "/tmp/out/draft.json",
    ...extra,
  ]
}

/** 最小 AuthorArgs 底座（只给 `populationPromptSections` 用的字段） */
function authorArgs(overrides: Partial<AuthorArgs> = {}): AuthorArgs {
  return { deck: DECK, opponent: { kind: "unknown_deck" }, out: "/tmp/out/draft.json", ...overrides } as AuthorArgs
}

const GOOD_TH = words(250)

describe("population TH 判据（与 v3-population-history 同源）", () => {
  it("计量词区间：200–300 通过，199/301 拒", () => {
    expect(measureWordsOf(words(200))).toBe(200)
    expect(populationThoughtSummaryIssues(words(200))).toEqual([])
    expect(populationThoughtSummaryIssues(words(300))).toEqual([])
    expect(populationThoughtSummaryIssues(GOOD_TH)).toEqual([])
    const short = populationThoughtSummaryIssues(words(199))
    expect(short.join("\n")).toMatch(/199/)
    expect(short.join("\n")).toMatch(/200–300/)
    expect(populationThoughtSummaryIssues(words(301)).join("\n")).toMatch(/301/)
  })

  it("拒收原始思维链（CoT）标记", () => {
    for (const marker of ["<thinking>", "</thinking>", "思考过程", "思维过程", "内心独白", "让我想想", "let me think", "chain of thought", "step-by-step reasoning"]) {
      const text = `${GOOD_TH} ${marker}`
      const issues = populationThoughtSummaryIssues(text)
      expect(issues.length, marker).toBeGreaterThan(0)
      expect(issues.join("\n"), marker).toMatch(/思维链/)
    }
  })

  it("拒收 V/H 池痕迹（heldout / rating / V_n / H_n）", () => {
    for (const token of ["heldout", "rating", "V_1", "H_2"]) {
      const issues = populationThoughtSummaryIssues(`${GOOD_TH} ${token}`)
      expect(issues.length, token).toBeGreaterThan(0)
      expect(issues.join("\n"), token).toMatch(/V\/H/)
    }
  })

  it("空串 / 非字符串一律拒（缺 TH 不能靠空文本蒙混）", () => {
    expect(populationThoughtSummaryIssues("").length).toBeGreaterThan(0)
    expect(populationThoughtSummaryIssues("   ").length).toBeGreaterThan(0)
    expect(populationThoughtSummaryIssues(undefined).length).toBeGreaterThan(0)
    expect(populationThoughtSummaryIssues(42).length).toBeGreaterThan(0)
  })
})

describe("机制排除表解析（fail closed）", () => {
  it("合法：空数组 = 初代无排除；非空 = 结构指纹列表", () => {
    expect(parsePopulationExclude(JSON.stringify({ version: V3_POPULATION_EXCLUDE_SCHEMA, mechanisms: [] }))).toEqual([])
    expect(parsePopulationExclude(JSON.stringify({ version: V3_POPULATION_EXCLUDE_SCHEMA, mechanisms: ["a", " b "] })))
      .toEqual(["a", "b"])
  })

  it("非法：坏 JSON / 版本不对 / 非数组 / 空串条目都拒", () => {
    expect(() => parsePopulationExclude("{")).toThrow(/JSON/)
    expect(() => parsePopulationExclude(JSON.stringify({ version: "V2", mechanisms: [] }))).toThrow(/version/)
    expect(() => parsePopulationExclude(JSON.stringify({ version: V3_POPULATION_EXCLUDE_SCHEMA, mechanisms: "x" }))).toThrow(/mechanisms/)
    expect(() => parsePopulationExclude(JSON.stringify({ version: V3_POPULATION_EXCLUDE_SCHEMA, mechanisms: [""] }))).toThrow(/mechanisms\[0\]/)
    expect(() => parsePopulationExclude(JSON.stringify([1, 2]))).toThrow(/对象/)
  })
})

describe("带过来的 TH 解析（只当文本来源，不修文本）", () => {
  it("三种形态都接受：旁档 summary / thoughtSummary / 纯文本", () => {
    expect(parsePopulationThForward(JSON.stringify({ summary: GOOD_TH }))).toBe(GOOD_TH)
    expect(parsePopulationThForward(JSON.stringify({ thoughtSummary: GOOD_TH }))).toBe(GOOD_TH)
    expect(parsePopulationThForward(`\n${GOOD_TH}\n`)).toBe(GOOD_TH)
    expect(parsePopulationThForward(JSON.stringify(GOOD_TH))).toBe(GOOD_TH)
  })

  it("空文件 / 对象里两个键都没有 ⇒ 拒（绝不用占位文本顶替）", () => {
    expect(() => parsePopulationThForward("   ")).toThrow(/空/)
    expect(() => parsePopulationThForward(JSON.stringify({ other: "x" }))).toThrow(/summary/)
    expect(() => parsePopulationThForward(JSON.stringify({ summary: "  " }))).toThrow(/summary/)
  })
})

describe("TH 旁档 schema", () => {
  it("构造：版本 + 自证计量词 + planId；carriedForwardFrom 只在继承路径出现", () => {
    const note = buildPopulationAuthorNote({ summary: GOOD_TH, planId: "abc", model: "m", createdAt: "2026-01-01T00:00:00.000Z" })
    expect(note.version).toBe(V3_POPULATION_AUTHOR_NOTE_SCHEMA)
    expect(note.measuredWords).toBe(250)
    expect(note.planId).toBe("abc")
    // 键集是 schema 的子集（`carriedForwardFrom` 只在继承路径出现）
    const keys = Object.keys(note)
    expect(keys.every((key) => (V3_POPULATION_AUTHOR_NOTE_KEYS as readonly string[]).includes(key))).toBe(true)
    expect(keys).not.toContain("carriedForwardFrom")
    expect(populationAuthorNoteIssues(note, { planId: "abc" })).toEqual([])

    const carried = buildPopulationAuthorNote({ summary: GOOD_TH, planId: "abc", carriedForwardFrom: "/p/population.author.json" })
    expect(carried.carriedForwardFrom).toBe("/p/population.author.json")
    expect(populationAuthorNoteIssues(carried, { planId: "abc" })).toEqual([])
  })

  it("验收：planId 串档 / 未知键 / 自证读数脱钩 / 版本不对都拒", () => {
    const note = buildPopulationAuthorNote({ summary: GOOD_TH, planId: "abc" })
    expect(populationAuthorNoteIssues(note, { planId: "other" }).join("\n")).toMatch(/串档/)
    expect(populationAuthorNoteIssues({ ...note, extra: 1 }).join("\n")).toMatch(/未知键/)
    expect(populationAuthorNoteIssues({ ...note, measuredWords: 12 }).join("\n")).toMatch(/measuredWords/)
    expect(populationAuthorNoteIssues({ ...note, version: "V0" }).join("\n")).toMatch(/version/)
    expect(populationAuthorNoteIssues({ ...note, summary: words(10) }).join("\n")).toMatch(/计量词/)
    expect(populationAuthorNoteIssues([]).join("\n")).toMatch(/JSON 对象/)
  })
})

describe("提示词段（缺省不产段）", () => {
  it("三个旗标都缺省 ⇒ 无任何段（提示词逐字节不变）", () => {
    expect(populationPromptSections(authorArgs())).toEqual([])
  })

  it("排除表：空表也成段，且只列结构指纹", () => {
    const empty = formatPopulationExcludeSection([])
    expect(empty).toMatch(/exclusion list is empty/)
    const listed = formatPopulationExcludeSection(["mech-a", "mech-b"])
    expect(listed).toContain("- mech-a")
    expect(listed).toContain("- mech-b")
    // 纪律：段里不得出现读数/参照树措辞
    expect(listed).not.toMatch(/heldout|rating|V_\d|H_\d/)
  })

  it("TH 要求段包含目标路径与 final-only 纪律", () => {
    const section = formatPopulationThoughtSummarySection("/x/population.author.json")
    expect(section).toContain("/x/population.author.json")
    expect(section).toMatch(/final/)
    expect(section).toMatch(/200–300/)
    expect(section).toMatch(/Drafts do not need it/)
  })

  it("继承段明说不许重写，且整段带入已采纳 TH", () => {
    const section = formatPopulationThForwardSection(GOOD_TH)
    expect(section).toContain(GOOD_TH)
    expect(section).toMatch(/do not rewrite/i)
    expect(section).toMatch(/do not put a `thoughtSummary`/)
  })

  it("初代无排除（空表）也必须**照常**要 TH：空排除段 + TH 要求段同时在场", () => {
    const sections = populationPromptSections(authorArgs({
      populationExclude: [],
      populationAuthorNote: "/o/population.author.json",
    }))
    expect(sections).toHaveLength(2)
    expect(sections[0]).toMatch(/exclusion list is empty/)
    expect(sections[1]).toContain("/o/population.author.json")
    expect(sections.join("\n")).toContain("# Public design note")
  })

  it("forward + note 同时给出 ⇒ 只要继承段（不向模型再要一份 General TH）", () => {
    const sections = populationPromptSections(authorArgs({
      populationThForward: GOOD_TH,
      populationThForwardFile: "/p/population.author.json",
      populationAuthorNote: "/o/population.author.json",
    }))
    expect(sections).toHaveLength(1)
    expect(sections[0]).toContain("carried forward")
    expect(sections.join("\n")).not.toMatch(/Your \*\*final\*\* command must carry/)
  })
})

describe("argv：三个 --population-* 旗标都是 V3-only", () => {
  it("缺 --evolution-v3 一律启动报错（不让旧臂静默带上）", () => {
    expect(() => parseArgs(["--deck", DECK, "--unknown", "--out", "/tmp/o/d.json", "--population-exclude", "/x.json"]))
      .toThrow(/--evolution-v3/)
    expect(() => parseArgs(["--deck", DECK, "--unknown", "--out", "/tmp/o/d.json", "--population-author-note", "/x.json"]))
      .toThrow(/--evolution-v3/)
    expect(() => parseArgs(["--deck", DECK, "--unknown", "--out", "/tmp/o/d.json", "--population-th-forward", "/x.json"]))
      .toThrow(/--evolution-v3/)
  })

  it("模式归属：排除表只给 General；继承 TH 只给 Single", () => {
    const single = ["--general-plan", "/g/general.json", "--opponent-deck", OPP]
    expect(() => parseArgs(v3Argv([...single, "--population-exclude", "/x.json"]))).toThrow(/General 起草/)
    expect(() => parseArgs(v3Argv(["--population-th-forward", "/x.json"]))).toThrow(/Single 起草/)
    // 两条合法组合都要能解析出来
    const general = parseArgs(v3Argv(["--population-exclude", "/x.json", "--population-author-note", "/o/population.author.json"]))
    expect(general.populationExcludeFile).toBe("/x.json")
    expect(general.populationAuthorNote).toBe("/o/population.author.json")
    expect(general.populationThForwardFile).toBeUndefined()
    const singleArgs = parseArgs(v3Argv([...single, "--population-th-forward", "/p/population.author.json"]))
    expect(singleArgs.populationThForwardFile).toBe("/p/population.author.json")
    expect(singleArgs.populationExcludeFile).toBeUndefined()
  })

  it("空路径 / 未知旗标仍然拒（不静默忽略）", () => {
    expect(() => parseArgs(v3Argv(["--population-exclude", "  "]))).toThrow(/非空/)
    expect(() => parseArgs(v3Argv(["--population-exlude", "/x.json"]))).toThrow(/unknown flag/)
  })

  it("旗标缺省时 AuthorArgs 不带任何种群键（下游按 undefined 分支）", () => {
    const args = parseArgs(v3Argv())
    expect("populationExcludeFile" in args).toBe(false)
    expect("populationAuthorNote" in args).toBe(false)
    expect("populationThForwardFile" in args).toBe(false)
    expect(args.populationExclude).toBeUndefined()
    expect(args.populationThForward).toBeUndefined()
  })
})

describe("分层多样性与行为开局签名（领域无关）", () => {
  it("parsePopulationExcludeEnvelope 保留可选 stratifiedGuidance 且兼容旧格式", () => {
    const legacy = JSON.stringify({ version: V3_POPULATION_EXCLUDE_SCHEMA, mechanisms: ["m1"] })
    expect(parsePopulationExcludeEnvelope(legacy)).toEqual({ version: V3_POPULATION_EXCLUDE_SCHEMA, mechanisms: ["m1"] })
    expect(parsePopulationExclude(legacy)).toEqual(["m1"])

    const withGuide = JSON.stringify({
      version: V3_POPULATION_EXCLUDE_SCHEMA,
      mechanisms: ["m1"],
      stratifiedGuidance: "rotate opener",
    })
    expect(parsePopulationExcludeEnvelope(withGuide).stratifiedGuidance).toBe("rotate opener")
  })

  it("buildStratifiedDiversityGuidance 轮换未覆盖首发且在奇数槽强调跨角色持续状态协同", () => {
    const slot0 = buildStratifiedDiversityGuidance({
      slotIndex: 0,
      totalSlots: 4,
      characterIds: [1101, 1202, 1303],
      previousMechanisms: [],
    })
    expect(slot0).toContain("#1101")
    expect(slot0).toContain("key-card-independent")

    const slot1 = buildStratifiedDiversityGuidance({
      slotIndex: 1,
      totalSlots: 4,
      characterIds: [1101, 1202, 1303],
      previousMechanisms: ["m0"],
      previousOpeners: [1101],
    })
    expect(slot1).toContain("#1303")
    expect(slot1).toContain("persistent-status producer → consumer synergy")
    expect(slot1).not.toMatch(/chongyun|beidou|razor|211041|11042|14053/i)
  })

  it("behavioralOpeningSignatureOf 按真实行为而非意图名区分计划", () => {
    const makeTree = (intentId: string, lead: number, switchTarget: number, skillId: number) => ({
      version: "GamePlanV2",
      opening: { chooseActive: [{ characterDefId: lead }], mulligan: [], reroll: [] },
      rules: [{ priority: 1, when: [], then: { action_case: "switchActive", target: switchTarget }, reason: "sw" }],
      intents: [{
        id: intentId,
        entry_priority: 100,
        entry_when: [],
        rules: [{ priority: 1, when: [], then: { action_case: "useSkill", skill_def_id: skillId }, reason: "sk" }],
      }],
    }) as unknown as GamePlanV2

    const a = behavioralOpeningSignatureOf(makeTree("alpha", 1101, 1202, 11012))
    const renamed = behavioralOpeningSignatureOf(makeTree("beta", 1101, 1202, 11012))
    const different = behavioralOpeningSignatureOf(makeTree("alpha", 1303, 1202, 13033))
    expect(a).toBe(renamed)
    expect(a).not.toBe(different)
  })

  it("formatPopulationExcludeSection 缺省逐字节不变；给出 stratifiedGuidance 时追加段且经 populationPromptSections 透传", () => {
    const without = formatPopulationExcludeSection(["m1"])
    expect(without).not.toContain("## Stratified diversity objective")
    const withBlank = formatPopulationExcludeSection(["m1"], "   ")
    expect(withBlank).toBe(without)

    const withGuide = formatPopulationExcludeSection(["m1"], "Rotate opener #1405")
    expect(withGuide).toContain("## Stratified diversity objective")
    expect(withGuide).toContain("Rotate opener #1405")

    const sections = populationPromptSections(authorArgs({
      populationExclude: ["m1"],
      populationStratifiedGuidance: "Rotate opener #1405",
    }))
    expect(sections).toHaveLength(1)
    expect(sections[0]).toBe(withGuide)
  })
})
