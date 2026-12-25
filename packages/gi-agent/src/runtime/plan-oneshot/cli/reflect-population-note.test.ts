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
 * `cli/reflect-population-note.ts` 的行为测：判据、取值面、`wx` 落盘、提示词段。
 *
 * 与演员侧的**口径对拍**是本文件的重点之一：`countSentencesOf` 是刻意复刻的
 * （不能反向依赖 `v3-population-actors.ts` —— 那会把子进程/预算模块拖进 reflect CLI 的
 * 启动路径），所以这里直接拿演员侧的 `countSentences` 对一组输入逐字对拍，
 * 一旦两侧口径漂移，这条用例先红。
 */

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { countSentences, v3MutationSummaryIssues, v3PopulationMechanismOf, v3PublicSummaryIssues } from "../evolution/v3-population-actors.js"
import { mechanismSummaryOf } from "../evolution/v3-population-selection.js"
import { measureWordsOf, V3_THOUGHT_SUMMARY_MAX_WORDS, V3_THOUGHT_SUMMARY_MIN_WORDS } from "../evolution/v3-population-history.js"
import {
  assertPopulationMutationNoteAbsent,
  buildPopulationMutationNote,
  composePopulationMutationSystem,
  countSentencesOf,
  extractPopulationMutationNote,
  formatPopulationMutationSection,
  parsePopulationMutationNotePath,
  populationMutationNoteIssues,
  V3_MUTATION_DEFAULT_TURNS,
  V3_POPULATION_MUTATION_NOTE_KEYS,
  writePopulationMutationNote,
} from "./reflect-population-note.js"

// ── 夹具 ──────────────────────────────────────────────────────────────────

/** ASCII 词组成的公共说明（计量词 = 词数，便于精确卡边界） */
function asciiSummary(words: number): string {
  return Array.from({ length: words }, (_, i) => `word${i}`).join(" ")
}

/** 一段像真模型的公共说明（中文，约 208 计量词 ⇒ 落在 200–300 内） */
const CJK_SUMMARY = (
  "本代把开局动作集中到雷电将军的元素战技，理由是首回合的三点雷骰能同时完成附着与充能，"
  + "让爆发窗口稳定提前一回合。同时把收尾规则保留为无条件的结束回合，避免在没有可用资源时继续空转，"
  + "并把调和规则压到最低优先级，保证核心组件牌不会被当成燃料烧掉。这样做的代价是放弃了首回合"
  + "打出两张功能牌的机会，因此下一轮需要观察尾盘的调和配比是否仍然足够，以及对手抢到先手时"
  + "这条链是否会把骰子浪费在无法兑现的预留闸上。第二个取舍是把切人规则从固定换人改成按能量与"
  + "血量双条件的自适应换人，好处是爆发之后的交棒不再依赖某一个角色是否还活着，坏处是判断链变长，"
  + "静态回放里会出现更多需要证据才能确认真假的分支。第三个取舍是保留一条低优先级的杂牌消耗规则，"
  + "只在手里确实没有可用组件时把多余骰子换成调和，这样既不抢占开局链，也不至于在残局里把骰子"
  + "留到回合结束白白浪费。第四个取舍是把意图层的入口条件写成手牌非空即进入，而不是写死某一张"
  + "关键牌的名称，这样在对局开始前不需要知道对手牌组也能走完开局链，代价是意图入口的判断变得更宽，"
  + "需要靠规则优先级把真正要打的动作压在前面。最后说明这条树在什么时候会输：对手在首回合用高节奏"
  + "压制抢走先手，或者关键牌沉底导致爆发窗口整体后移一回合时，这条链的预留闸会把骰子锁在无法兑现"
  + "的动作上，此时应当优先保命并把资源留到第二回合的反打窗口，而不是继续按原计划推进。"
)
/** 一句 / 两句 / 四句 / 五句的变异自述（都 ≥20 字符，避免先被长度判据拦住） */
const MUTATION_TWO_SENTENCES = (
  "把开局规则的骰闸从 3 放宽到 4，让对手压制下的次优手也能打出元素战技。"
  + "意图层的触发条件同时改成手牌非空时恒真，减少开局空转。"
)
const MUTATION_ONE_SENTENCE = "把开局规则的骰闸从三放宽到四，让次优手也能打出元素战技。"
const MUTATION_FOUR_SENTENCES = "第一句改动说明。第二句改动说明。第三句改动说明。第四句改动说明。"
const MUTATION_FIVE_SENTENCES = "第一句改动说明。第二句改动说明。第三句改动说明。第四句改动说明。第五句改动说明。"

/** 最小可算机制指纹的树（`mechanismSummaryOf` 对缺字段宽容，但 opening/intents 要给） */
function makePlan(): Record<string, unknown> {
  return {
    version: "GamePlanV2",
    opening: { chooseActive: [{ characterDefId: 1407 }], mulligan: [], reroll: [] },
    intents: [{ id: "setup" }, { id: "burst" }],
    rules: [{ priority: 10, when: [{ field: "round", op: "==", value: 1 }], then: { action_case: "useSkill" }, reason: "r1" }],
    fallback: { policy: "conservative" },
  }
}

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "reflect-population-note-"))
}

// ── 句数口径（与演员侧对拍）─────────────────────────────────────────────────

describe("countSentencesOf：与演员侧 countSentences 逐字同口径", () => {
  it("一组输入的句数与演员侧完全一致（漂移先红）", () => {
    const corpus = [
      "",
      "   ",
      "一句话没有句号",
      "One. Two.",
      MUTATION_ONE_SENTENCE,
      MUTATION_TWO_SENTENCES,
      MUTATION_FOUR_SENTENCES,
      MUTATION_FIVE_SENTENCES,
      "你好！世界？好的……真的！？",
      "Ends with three dots... and more!!!",
      "Check dice.total and opp.threat.lethalP >= 0.5 in v4.0.0. Keep maxDamageWithinActions.2 intact.",
      "调整 dice.total 阈值至 0.5 以上。保留 opp.threat.lethalP 守卫与 v4.0.0 规则。",
    ]
    for (const text of corpus) {
      expect({ text, n: countSentencesOf(text) }).toEqual({ text, n: countSentences(text) })
    }
    expect(countSentencesOf("Check dice.total and opp.threat.lethalP >= 0.5 in v4.0.0. Keep maxDamageWithinActions.2 intact.")).toBe(2)
    expect(countSentences("调整 dice.total 阈值至 0.5 以上。保留 opp.threat.lethalP 守卫与 v4.0.0 规则。")).toBe(2)
  })
})

// ── 判据 ──────────────────────────────────────────────────────────────────

describe("populationMutationNoteIssues：两段自述的采纳判据", () => {
  it("合规的两段（200–300 计量词 + 2–4 句）⇒ 零问题", () => {
    expect(populationMutationNoteIssues({ summary: asciiSummary(220), mutationSummary: MUTATION_TWO_SENTENCES })).toEqual([])
    expect(populationMutationNoteIssues({ summary: CJK_SUMMARY, mutationSummary: MUTATION_FOUR_SENTENCES })).toEqual([])
  })

  it("计量词边界：恰好 200 / 300 合格，199 / 301 拒绝", () => {
    for (const [words, ok] of [[200, true], [300, true], [199, false], [301, false]] as const) {
      const issues = populationMutationNoteIssues({ summary: asciiSummary(words), mutationSummary: MUTATION_TWO_SENTENCES })
      expect({ words, ok, hasIssue: issues.length > 0 }).toEqual({ words, ok, hasIssue: !ok })
    }
    // 中文侧同口径（measureWordsOf：ASCII 词 + CJK ÷ 2.65）
    expect(measureWordsOf(CJK_SUMMARY)).toBeGreaterThanOrEqual(V3_THOUGHT_SUMMARY_MIN_WORDS)
    expect(measureWordsOf(CJK_SUMMARY)).toBeLessThanOrEqual(V3_THOUGHT_SUMMARY_MAX_WORDS)
  })

  it("summary 缺失 / 空串 / 非字符串 ⇒ 点名缺失（不接受代码补写）", () => {
    for (const summary of [undefined, null, "", "   ", 42, {}, []]) {
      const issues = populationMutationNoteIssues({ summary, mutationSummary: MUTATION_TWO_SENTENCES })
      expect(issues.some((issue) => issue.includes("summary（公共设计说明）缺失"))).toBe(true)
    }
  })

  it("summary 命中思维链标记 ⇒ 拒收（CoT 不是公共说明）", () => {
    const withThinking = `${asciiSummary(200)} <thinking>step by step</thinking>`
    const issues = populationMutationNoteIssues({ summary: withThinking, mutationSummary: MUTATION_TWO_SENTENCES })
    expect(issues.some((issue) => issue.includes("思维链标记"))).toBe(true)
    const withCot = `${asciiSummary(200)} let me think about it`
    expect(populationMutationNoteIssues({ summary: withCot, mutationSummary: MUTATION_TWO_SENTENCES })
      .some((issue) => issue.includes("思维链标记"))).toBe(true)
  })

  it("summary / mutationSummary 含 V/H 池痕迹 ⇒ 拒收", () => {
    const heldout = `${asciiSummary(200)} the heldout pool says so`
    expect(populationMutationNoteIssues({ summary: heldout, mutationSummary: MUTATION_TWO_SENTENCES })
      .some((issue) => issue.includes("V/H 池痕迹"))).toBe(true)
    const rating = `${asciiSummary(200)} rating pool H_3 agrees`
    expect(populationMutationNoteIssues({ summary: rating, mutationSummary: MUTATION_TWO_SENTENCES })
      .some((issue) => issue.includes("V/H 池痕迹"))).toBe(true)
    const mutationUse = populationMutationNoteIssues({ summary: asciiSummary(220), mutationSummary: `${MUTATION_TWO_SENTENCES}评级池 V_2 说好。` })
    expect(mutationUse.some((issue) => issue.includes("V/H 池痕迹"))).toBe(true)
  })

  it("mutationSummary 句数不在 2–4 ⇒ 拒收（1 / 5 句都拒）", () => {
    const one = populationMutationNoteIssues({ summary: asciiSummary(220), mutationSummary: MUTATION_ONE_SENTENCE })
    expect(one.some((issue) => issue.includes("2–4 句") && issue.includes("实为 1 句"))).toBe(true)
    const five = populationMutationNoteIssues({ summary: asciiSummary(220), mutationSummary: MUTATION_FIVE_SENTENCES })
    expect(five.some((issue) => issue.includes("2–4 句") && issue.includes("实为 5 句"))).toBe(true)
  })

  it("mutationSummary 过短 / 缺失 ⇒ 拒收（≥20 字符）", () => {
    for (const mutationSummary of [undefined, "", "太短了。", 7]) {
      const issues = populationMutationNoteIssues({ summary: asciiSummary(220), mutationSummary })
      expect(issues.some((issue) => issue.includes("至少 20 字符"))).toBe(true)
    }
  })

  it("mutationSummary 命中思维链标记 / V-H ⇒ 也拒（这版比演员侧更严，理由见文件头）", () => {
    const cot = populationMutationNoteIssues({
      summary: asciiSummary(220),
      mutationSummary: `${MUTATION_TWO_SENTENCES}chain of thought about it.`,
    })
    expect(cot.some((issue) => issue.includes("思维链标记"))).toBe(true)
  })
})

// ── 取值面 ────────────────────────────────────────────────────────────────

describe("extractPopulationMutationNote：只从 final 的两处取，且不许含糊", () => {
  it("result.summary + result.mutationSummary ⇒ ok", () => {
    const extracted = extractPopulationMutationNote({
      summary: CJK_SUMMARY,
      mutationSummary: MUTATION_TWO_SENTENCES,
    })
    expect(extracted).toEqual({ ok: true, note: { summary: CJK_SUMMARY, mutationSummary: MUTATION_TWO_SENTENCES } })
  })

  it("命令顶层 thoughtSummary 可作 summary（agent-loop 的既有透传形态）", () => {
    const extracted = extractPopulationMutationNote({ mutationSummary: MUTATION_TWO_SENTENCES }, CJK_SUMMARY)
    expect(extracted.ok).toBe(true)
    if (extracted.ok) expect(extracted.note.summary).toBe(CJK_SUMMARY)
  })

  it("result.summary 与 thoughtSummary 同时出现且不同 ⇒ 拒（一次 final 只许一份公共说明）", () => {
    const extracted = extractPopulationMutationNote(
      { summary: asciiSummary(220), mutationSummary: MUTATION_TWO_SENTENCES },
      CJK_SUMMARY,
    )
    expect(extracted.ok).toBe(false)
    if (!extracted.ok) expect(extracted.issues.some((issue) => issue.includes("内容不一致"))).toBe(true)
  })

  it("两者相同 ⇒ 不当作矛盾", () => {
    const extracted = extractPopulationMutationNote({ summary: CJK_SUMMARY, mutationSummary: MUTATION_TWO_SENTENCES }, CJK_SUMMARY)
    expect(extracted.ok).toBe(true)
  })

  it("裸 final（payload === null）⇒ 两段都报缺失（逼模型重发一次带自述的 final）", () => {
    const extracted = extractPopulationMutationNote(null)
    expect(extracted.ok).toBe(false)
    if (!extracted.ok) {
      expect(extracted.issues.some((issue) => issue.includes("summary（公共设计说明）缺失"))).toBe(true)
      expect(extracted.issues.some((issue) => issue.includes("mutationSummary"))).toBe(true)
    }
  })

  it("mutationSummary 写在 payload 里才可达（顶层未知键会被 agent-loop 丢掉 ⇒ 这里只认 payload）", () => {
    // 只给 thoughtSummary + 顶层 mutationSummary：mutationSummary 不可达 ⇒ 缺失
    const extracted = extractPopulationMutationNote({}, CJK_SUMMARY)
    expect(extracted.ok).toBe(false)
  })
})

// ── 落盘 ──────────────────────────────────────────────────────────────────

describe("writePopulationMutationNote：精确三键 + wx 不覆盖", () => {
  it("写出 { summary, mutationSummary, mechanism }，mechanism = 实树的 mechanismSummaryOf().summaryLine", async () => {
    const root = await tempRoot()
    const notePath = join(root, "child", "population.mutation.json")
    const plan = makePlan()
    await writePopulationMutationNote({
      notePath,
      summary: CJK_SUMMARY,
      mutationSummary: MUTATION_TWO_SENTENCES,
      plan,
    })
    const raw = await readFile(notePath, "utf-8")
    expect(raw.endsWith("\n")).toBe(true)
    const note = JSON.parse(raw) as Record<string, unknown>
    // 键集**恰好**是演员侧读取的三个键（多一个都算形状漂移）
    expect(Object.keys(note).sort()).toEqual([...V3_POPULATION_MUTATION_NOTE_KEYS].sort())
    expect(note.summary).toBe(CJK_SUMMARY)
    expect(note.mutationSummary).toBe(MUTATION_TWO_SENTENCES)
    expect(note.mechanism).toBe(mechanismSummaryOf(plan as never).summaryLine)
    // 三键都是非空字符串（演员侧 readNote 按 string 读）
    for (const key of V3_POPULATION_MUTATION_NOTE_KEYS) expect(typeof note[key]).toBe("string")
  })

  it("写出的旁档能过**消费者（演员侧）**的判据：两段文本 + mechanism 指纹同源", async () => {
    const root = await tempRoot()
    const notePath = join(root, "population.mutation.json")
    const plan = makePlan()
    await writePopulationMutationNote({ notePath, summary: CJK_SUMMARY, mutationSummary: MUTATION_TWO_SENTENCES, plan })
    const note = JSON.parse(await readFile(notePath, "utf-8")) as { summary: string; mutationSummary: string; mechanism: string }
    // 演员 runMutate 的两条终审（v3PublicSummaryIssues / v3MutationSummaryIssues）必须都放行
    expect(v3PublicSummaryIssues(note.summary)).toEqual([])
    expect(v3MutationSummaryIssues(note.mutationSummary)).toEqual([])
    // 演员的机制指纹判据（note.mechanism === v3PopulationMechanismOf(child.general)）必须一致
    expect(note.mechanism).toBe(v3PopulationMechanismOf(plan))
  })

  it("目标已存在 ⇒ 抛错且**不改写**（wx；已写入的正文逐字节不变）", async () => {
    const root = await tempRoot()
    const notePath = join(root, "population.mutation.json")
    await mkdir(dirname(notePath), { recursive: true })
    await writeFile(notePath, "{\"summary\":\"old\"}\n", "utf-8")
    await expect(writePopulationMutationNote({
      notePath,
      summary: CJK_SUMMARY,
      mutationSummary: MUTATION_TWO_SENTENCES,
      plan: makePlan(),
    })).rejects.toThrow()
    expect(await readFile(notePath, "utf-8")).toBe("{\"summary\":\"old\"}\n")
  })

  it("自述不达标 ⇒ 拒绝落盘（写之前再校验一遍），且不产生文件", async () => {
    const root = await tempRoot()
    const notePath = join(root, "population.mutation.json")
    await expect(writePopulationMutationNote({
      notePath,
      summary: "太短。",
      mutationSummary: MUTATION_ONE_SENTENCE,
      plan: makePlan(),
    })).rejects.toThrow(/自述不达标/)
    await expect(readFile(notePath, "utf-8")).rejects.toThrow()
  })

  it("buildPopulationMutationNote：缺 mechanism ⇒ 只写两键（演员侧 mechanism 是可选的）", () => {
    const note = buildPopulationMutationNote({ summary: CJK_SUMMARY, mutationSummary: MUTATION_TWO_SENTENCES })
    expect(Object.keys(note)).toEqual(["summary", "mutationSummary"])
  })
})

// ── 旗标面 ────────────────────────────────────────────────────────────────

describe("--population-mutation-note 的路径面", () => {
  it("空值 / 误把下一条旗标当路径 ⇒ 抛错（不静默用默认路径）", () => {
    expect(() => parsePopulationMutationNotePath(undefined)).toThrow(/需要文件路径参数/)
    expect(() => parsePopulationMutationNotePath("   ")).toThrow(/需要文件路径参数/)
    expect(() => parsePopulationMutationNotePath("--turns")).toThrow(/需要文件路径参数/)
  })

  it("相对路径解析成绝对路径", () => {
    expect(parsePopulationMutationNotePath("out/population.mutation.json")).toBe(resolve("out/population.mutation.json"))
  })

  it("启动预检：目标已存在 ⇒ 抛错（不复用旧产物）", async () => {
    const root = await tempRoot()
    const notePath = join(root, "note.json")
    expect(() => assertPopulationMutationNoteAbsent(notePath)).not.toThrow()
    await writeFile(notePath, "{}", "utf-8")
    expect(() => assertPopulationMutationNoteAbsent(notePath)).toThrow(/目标已存在/)
  })

  it("mutation 面的缺省轮次预算 ≥ 2（否则 --patch 启动即被既有判据拦下）", () => {
    expect(V3_MUTATION_DEFAULT_TURNS).toBeGreaterThanOrEqual(2)
  })
})

// ── 提示词段 ──────────────────────────────────────────────────────────────

describe("formatPopulationMutationSection：要求段把三件事说清", () => {
  const section = formatPopulationMutationSection("/tmp/out/population.mutation.json")

  it("点名 result 里的两个键与裸 final 的后果", () => {
    expect(section).toContain("result")
    expect(section).toContain("`summary`")
    expect(section).toContain("`mutationSummary`")
    expect(section).toContain("200–300")
    expect(section).toContain("2–4 sentences")
    // 裸 final 没地方放自述 ⇒ 明写会被打回
    expect(section).toContain("bare")
  })

  it("把落盘目标路径原样写进段里（可审计）", () => {
    expect(section).toContain("/tmp/out/population.mutation.json")
  })

  it("明确只认被采纳的 final（draft 里写不算数）", () => {
    expect(section).toMatch(/Drafts do not need either field/)
    expect(section).toMatch(/only the accepted final/)
  })
})

// ── 系统提示词装配：唯一开关点，两个分支都按数据钉 ────────────────────────────

describe("composePopulationMutationSystem：缺省逐字节不变 / 在场拼在末尾", () => {
  const BASE = "# SYSTEM\n\nbase prompt body\n\n# RULES\nkeep it"
  const NOTE_PATH = "D:/runs/m1/out/population.mutation.json"

  it("缺省（未传本旗标）⇒ 原样返回 buildSystem，一个字节都不加", () => {
    expect(composePopulationMutationSystem(BASE, undefined)).toBe(BASE)
  })

  it("在场 ⇒ buildSystem + 空行 + 自述段，且段内点名的落盘路径就是实参", () => {
    const composed = composePopulationMutationSystem(BASE, NOTE_PATH)
    const section = formatPopulationMutationSection(NOTE_PATH)
    // 逐字节：基础提示词前缀 + 恰好一个空行 + 自述段收尾
    expect(composed).toBe(`${BASE}\n\n${section}`)
    expect(composed.startsWith(`${BASE}\n\n`)).toBe(true)
    expect(composed.endsWith(section)).toBe(true)
    // 数据面：段里点名的旁档路径与实参一致（演员据此把自述写到同一处）
    expect(section).toContain("# Mutation self-report (accepted final only)")
    expect(composed.endsWith(`The accepted note is written to: ${NOTE_PATH}`)).toBe(true)
  })

  it("自述段不进基础提示词（开关关闭时不含任何 mutation 字样）", () => {
    expect(composePopulationMutationSystem(BASE, undefined)).not.toContain("Mutation self-report")
  })
})
