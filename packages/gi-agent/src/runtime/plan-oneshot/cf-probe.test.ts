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
 * cf-probe 纯函数层单测（C2 的出题/判分半边）。
 *
 * 覆盖：桶判等（§3.3 桶界）、Q1 逐字段判分、分型读数（Q1 严判 / Q4 集合全等 / unavailable 剔除）、
 * 参照实现（noop / echo）、答案配平（§3.1 无差异占比受控）、Q4 命中矩阵 diff、答案键哈希稳定性、
 * 渲染的 n/a 语义与护栏。
 */

import { describe, expect, it } from "vitest"
import {
  CF_PROBE_Q1_FIELDS,
  CF_PROBE_SCHEMA_V2,
  balanceCfProbeAnswers,
  bucketToRepresentative,
  cfAnswerHash,
  cfBucketEquals,
  cfBucketOf,
  cfSignedBucketEquals,
  cfSignedBucketOf,
  changedPointsOf,
  echoReferenceAnswers,
  gradeQ1Answer,
  noopReferenceAnswers,
  renderCfProbeLine,
  renderCfProbeMarkdown,
  sameBucketDeltas,
  scoreCfProbe,
  type CfProbeAnswer,
  type CfProbeBucketDeltas,
  type CfProbeQuestion,
} from "./cf-probe.js"

function deltas(overrides: Partial<CfProbeBucketDeltas> = {}): CfProbeBucketDeltas {
  return {
    oppHpDelta: "0",
    selfHpDelta: "0",
    energyDelta: "0",
    boardDelta: "0",
    killsActive: false,
    ...overrides,
  }
}

function question(input: {
  id: string
  type: CfProbeQuestion["type"]
  variant?: CfProbeQuestion["variant"]
  options?: string[]
}): CfProbeQuestion {
  return {
    id: input.id,
    type: input.type,
    variant: input.variant ?? "normal",
    game: "game-0001",
    seq: 1,
    side: 0,
    prompt: "p",
    answerFormat: input.type === "Q1" ? "deltas" : input.type === "Q4" ? "seqList" : "option",
    ...(input.options !== undefined ? { options: input.options } : {}),
    answerSha256: "deadbeefdeadbeef",
  }
}

describe("桶判等（§3.3 桶界 0..6 与 ≥7）", () => {
  it("cfBucketOf：0..6 各自成桶，>6 归 7+，负数按绝对值分桶", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => cfBucketOf(n)))
      .toEqual(["0", "1", "2", "3", "4", "5", "6"])
    expect(cfBucketOf(7)).toBe("7+")
    expect(cfBucketOf(12)).toBe("7+")
    expect(cfBucketOf(-3)).toBe("3")
    expect(cfBucketOf(-9)).toBe("7+")
  })

  it("cfBucketEquals：同桶相等、跨桶不等、null 只有与 null 相等", () => {
    expect(cfBucketEquals(3, 3)).toBe(true)
    expect(cfBucketEquals(3, 4)).toBe(false)
    expect(cfBucketEquals(-3, 3)).toBe(true)
    expect(cfBucketEquals(30, 7)).toBe(true)
    expect(cfBucketEquals(null, null)).toBe(true)
    expect(cfBucketEquals(null, 0)).toBe(false)
    expect(cfBucketEquals(undefined, null)).toBe(true)
    expect(cfBucketEquals(0, null)).toBe(false)
  })

  it("bucketToRepresentative：7+ 取 7（代表值也落在同一桶）", () => {
    expect(bucketToRepresentative("7+")).toBe(7)
    expect(bucketToRepresentative("5")).toBe(5)
  })

  it("P0-9 cf-probe-report/2 有符号桶：保留符号、0/-0 归一、两侧 ±7+ 截断", () => {
    expect(CF_PROBE_SCHEMA_V2).toBe("cf-probe-report/2")
    expect(cfBucketOf(-3)).toBe("3")
    expect(cfSignedBucketOf(0)).toBe("0")
    expect(cfSignedBucketOf(-0)).toBe("0")
    expect(cfSignedBucketOf(-0.4)).toBe("0")
    expect(cfSignedBucketOf(0.4)).toBe("0")
    expect(cfSignedBucketOf(-3)).toBe("-3")
    expect(cfSignedBucketOf(3)).toBe("+3")
    expect(cfSignedBucketOf(-6)).toBe("-6")
    expect(cfSignedBucketOf(6)).toBe("+6")
    expect(cfSignedBucketOf(-7)).toBe("-7+")
    expect(cfSignedBucketOf(-12)).toBe("-7+")
    expect(cfSignedBucketOf(7)).toBe("+7+")
    expect(cfSignedBucketOf(12)).toBe("+7+")

    expect(cfSignedBucketEquals(-3, 3)).toBe(false)
    expect(cfSignedBucketEquals(-3, -3)).toBe(true)
    expect(cfSignedBucketEquals(0, -0)).toBe(true)
    expect(cfSignedBucketEquals(-7, -15)).toBe(true)
    expect(cfSignedBucketEquals(7, 15)).toBe(true)
    expect(cfSignedBucketEquals(-7, 7)).toBe(false)
    expect(cfSignedBucketEquals(null, null)).toBe(true)
    expect(cfSignedBucketEquals(null, 0)).toBe(false)
    expect(cfSignedBucketEquals(undefined, null)).toBe(true)
  })
})

describe("gradeQ1Answer（逐字段桶判等）", () => {
  const truth = deltas({ oppHpDelta: "3", energyDelta: null, boardDelta: "1", killsActive: true })

  it("全字段命中 ⇒ allCorrect；值按桶比（3 与 3.9 同桶）", () => {
    const result = gradeQ1Answer(truth, {
      oppHpDelta: 3, selfHpDelta: 0, energyDelta: null, boardDelta: 1, killsActive: true,
    })
    expect(result.allCorrect).toBe(true)
    expect(CF_PROBE_Q1_FIELDS.every((field) => result.hits[field] === true)).toBe(true)
    expect(gradeQ1Answer(truth, {
      oppHpDelta: 3.9, selfHpDelta: -0.4, energyDelta: null, boardDelta: 1.2, killsActive: true,
    }).allCorrect).toBe(true)
  })

  it("单字段错 ⇒ allCorrect=false，但其余字段仍记命中", () => {
    const result = gradeQ1Answer(truth, {
      oppHpDelta: 4, selfHpDelta: 0, energyDelta: null, boardDelta: 1, killsActive: true,
    })
    expect(result.allCorrect).toBe(false)
    expect(result.hits.oppHpDelta).toBe(false)
    expect(result.hits.boardDelta).toBe(true)
  })

  it("energyDelta 的 null 语义：真值 null 时答 null 对、答 0 错；真值非 null 时答 null 错", () => {
    expect(gradeQ1Answer(truth, { oppHpDelta: 3, selfHpDelta: 0, energyDelta: null, boardDelta: 1, killsActive: true })
      .hits.energyDelta).toBe(true)
    expect(gradeQ1Answer(truth, { oppHpDelta: 3, selfHpDelta: 0, energyDelta: 0, boardDelta: 1, killsActive: true })
      .hits.energyDelta).toBe(false)
    const withEnergy = deltas({ energyDelta: "2" })
    expect(gradeQ1Answer(withEnergy, { energyDelta: null }).hits.energyDelta).toBe(false)
    expect(gradeQ1Answer(withEnergy, { energyDelta: 2 }).hits.energyDelta).toBe(true)
  })

  it("缺字段 / 非结构化答案一律算错（不允许「没答」混成对）", () => {
    expect(gradeQ1Answer(truth, {}).allCorrect).toBe(false)
    expect(gradeQ1Answer(truth, null).allCorrect).toBe(false)
    expect(gradeQ1Answer(deltas(), { killsActive: 0 }).hits.killsActive).toBe(false)
  })
})

describe("scoreCfProbe（分型读数）", () => {
  const q1n = question({ id: "q1-a", type: "Q1" })
  const q1b = question({ id: "q1-a-blind", type: "Q1", variant: "blind" })
  const q2 = question({ id: "q2-a", type: "Q2", options: ["B", "C"] })
  const q3 = question({ id: "q3-a", type: "Q3", options: ["yes", "no"] })
  const q4 = question({ id: "q4-a", type: "Q4" })
  const q5 = question({ id: "q5-a", type: "Q5", options: ["yes", "no"] })
  const questions = [q1n, q1b, q2, q3, q4, q5]
  const answers: CfProbeAnswer[] = [
    { questionId: "q1-a", type: "Q1", feasible: true, deltas: deltas({ oppHpDelta: "3" }) },
    { questionId: "q1-a-blind", type: "Q1", feasible: true, deltas: deltas({ oppHpDelta: "3" }) },
    { questionId: "q2-a", type: "Q2", feasible: true, option: "C" },
    { questionId: "q3-a", type: "Q3", feasible: true, option: "yes", threat: { lethal: true, lethalP: 0.7 } },
    { questionId: "q4-a", type: "Q4", feasible: true, changedPoints: ["game-0001#3", "game-0001#7"] },
    { questionId: "q5-a", type: "Q5", feasible: false, option: "no" },
  ]

  it("Q1 按严判计 correct；其它题型按选项全等；normal 变体不含 blind 题", () => {
    const report = scoreCfProbe({
      label: "subject",
      questions,
      answers,
      variant: "normal",
      given: [
        { questionId: "q1-a", value: { oppHpDelta: 3, selfHpDelta: 0, energyDelta: 0, boardDelta: 0, killsActive: false } },
        { questionId: "q2-a", value: "C" },
        { questionId: "q3-a", value: "yes" },
        { questionId: "q4-a", value: ["game-0001#3", "game-0001#7"] },
        { questionId: "q5-a", value: "no" },
      ],
    })
    const q1 = report.perType.find((reading) => reading.type === "Q1")!
    expect(q1.graded).toBe(1)
    expect(q1.correct).toBe(1)
    expect(q1.strictCorrect).toBe(1)
    expect(q1.perField.map((field) => field.field)).toEqual([...CF_PROBE_Q1_FIELDS])
    expect(q1.perField.every((field) => field.correct === 1 && field.graded === 1)).toBe(true)
    expect(report.perType.every((reading) => reading.variant === "normal")).toBe(true)
    expect(report.overall.graded).toBe(5)
    expect(report.overall.correct).toBe(5)
  })

  it("Q4 是集合全等：多报一个决策点同样判错", () => {
    const report = scoreCfProbe({
      label: "subject",
      questions,
      answers,
      variant: "normal",
      given: [{ questionId: "q4-a", value: ["game-0001#3", "game-0001#7", "game-0001#9"] }],
    })
    const reading = report.perType.find((entry) => entry.type === "Q4")!
    expect(reading.graded).toBe(1)
    expect(reading.correct).toBe(0)
  })

  it("unavailable 题剔除分母（不判错）且单列计数", () => {
    const withUnavailable: CfProbeAnswer[] = answers.map((answer) =>
      answer.questionId === "q3-a" ? { ...answer, unavailable: "threat 读数不可解析" } : answer)
    const report = scoreCfProbe({
      label: "subject",
      questions,
      answers: withUnavailable,
      variant: "normal",
      given: [{ questionId: "q3-a", value: "yes" }],
    })
    const reading = report.perType.find((entry) => entry.type === "Q3")!
    expect(reading.graded).toBe(0)
    expect(reading.accuracy).toBeNull()
    expect(reading.unavailable).toBe(1)
  })
})

describe("参照实现（noop / echo）", () => {
  const q1 = question({ id: "q1-a", type: "Q1" })
  const q2 = question({ id: "q2-a", type: "Q2", options: ["B", "C"] })
  const q4 = question({ id: "q4-a", type: "Q4" })
  const q5 = question({ id: "q5-a", type: "Q5", options: ["yes", "no"] })
  const questions = [q1, q2, q4, q5]

  it("noop 恒答没区别/首选项/空集，在非零真值上得 0 分", () => {
    const answers: CfProbeAnswer[] = [
      { questionId: "q1-a", type: "Q1", feasible: true, deltas: deltas({ oppHpDelta: "3" }) },
      { questionId: "q2-a", type: "Q2", feasible: true, option: "C" },
      { questionId: "q4-a", type: "Q4", feasible: true, changedPoints: ["game-0001#3"] },
      { questionId: "q5-a", type: "Q5", feasible: true, option: "yes" },
    ]
    const given = noopReferenceAnswers(questions, answers)
    expect(given.find((entry) => entry.questionId === "q1-a")!.value)
      .toEqual({ oppHpDelta: 0, selfHpDelta: 0, energyDelta: 0, boardDelta: 0, killsActive: false })
    expect(given.find((entry) => entry.questionId === "q4-a")!.value).toEqual([])
    const report = scoreCfProbe({ label: "noop", questions, answers, given, variant: "normal" })
    expect(report.overall.correct).toBe(0)
    expect(report.overall.graded).toBe(4)
  })

  it("echo 抄实际动作 A 的 delta：A 与 B 相同得满分、不同得 0 分", () => {
    const same: CfProbeAnswer[] = [{
      questionId: "q1-a",
      type: "Q1",
      feasible: true,
      deltas: deltas({ oppHpDelta: "3" }),
      actualDeltas: deltas({ oppHpDelta: "3" }),
    }]
    expect(scoreCfProbe({
      label: "echo", questions: [q1], answers: same, given: echoReferenceAnswers([q1], same), variant: "normal",
    }).overall.correct).toBe(1)

    const different: CfProbeAnswer[] = [{
      questionId: "q1-a",
      type: "Q1",
      feasible: true,
      deltas: deltas({ oppHpDelta: "5" }),
      actualDeltas: deltas({ oppHpDelta: "1" }),
    }]
    expect(scoreCfProbe({
      label: "echo", questions: [q1], answers: different, given: echoReferenceAnswers([q1], different), variant: "normal",
    }).overall.correct).toBe(0)
  })
})

describe("答案配平（§3.1 无差异占比受控）", () => {
  function q1Questions(count: number): CfProbeQuestion[] {
    return Array.from({ length: count }, (_, i) => question({ id: "q1-" + String(i), type: "Q1" }))
  }

  it("超额无差异按题 id 升序裁掉、占比回到上限；非 Q1 不动", () => {
    const questions = [...q1Questions(8), question({ id: "q2-a", type: "Q2", options: ["B", "C"] })]
    const answers: CfProbeAnswer[] = questions.map((entry) => {
      if (entry.type === "Q2") return { questionId: entry.id, type: "Q2", feasible: true, option: "B" }
      const id = Number(entry.id.split("-")[1])
      return {
        questionId: entry.id,
        type: "Q1",
        feasible: true,
        deltas: deltas({ oppHpDelta: id < 6 ? "0" : "4" }),
        actualDeltas: deltas({ oppHpDelta: "0" }),
      }
    })
    const result = balanceCfProbeAnswers({ questions, answers, maxNoDiffShare: 0.25 })
    expect(result.noDifferenceShareBefore).toBeCloseTo(6 / 8)
    expect(result.dropped).toBe(4)
    expect(result.noDifferenceShareAfter).toBeCloseTo(2 / 4)
    const keptIds = new Set(result.kept.map((answer) => answer.questionId))
    expect(keptIds.has("q1-0")).toBe(true)
    expect(keptIds.has("q1-2")).toBe(false)
    expect(keptIds.has("q1-4")).toBe(false)
    expect(keptIds.has("q2-a")).toBe(true)
  })

  it("无 Q1 题 ⇒ 不裁、占比 null；未超上限 ⇒ dropped=0", () => {
    const noQ1 = balanceCfProbeAnswers({
      questions: [question({ id: "q2-a", type: "Q2" })],
      answers: [{ questionId: "q2-a", type: "Q2", feasible: true, option: "B" }],
    })
    expect(noQ1.dropped).toBe(0)
    expect(noQ1.noDifferenceShareBefore).toBeNull()

    const withinCap = balanceCfProbeAnswers({
      questions: q1Questions(4),
      answers: q1Questions(4).map((entry) => ({
        questionId: entry.id, type: "Q1" as const, feasible: true, deltas: deltas(), actualDeltas: deltas(),
      })),
      maxNoDiffShare: 1,
    })
    expect(withinCap.dropped).toBe(0)
    expect(withinCap.noDifferenceShareAfter).toBe(1)
  })

  it("sameBucketDeltas：energyDelta 的 null 与 0 不同", () => {
    expect(sameBucketDeltas(deltas(), deltas())).toBe(true)
    expect(sameBucketDeltas(deltas(), deltas({ energyDelta: null }))).toBe(false)
    expect(sameBucketDeltas(deltas({ boardDelta: "2" }), deltas({ boardDelta: "3" }))).toBe(false)
  })
})

describe("Q4 命中矩阵 diff", () => {
  const points = [
    { game: "game-0001", seq: 1 },
    { game: "game-0001", seq: 2 },
    { game: "game-0002", seq: 1 },
  ]

  it("首条命中键不同即算行为改变；null（fallback）也是键", () => {
    expect(changedPointsOf({
      points,
      baselineKeys: ["global:0", "global:1", null],
      perturbedKeys: ["global:0", null, "global:5"],
    })).toEqual(["game-0001#2", "game-0002#1"])
  })

  it("完全一致 ⇒ 空集；长度不一致只比公共前缀（不虚构决策点）", () => {
    expect(changedPointsOf({ points, baselineKeys: ["a", "b", "c"], perturbedKeys: ["a", "b", "c"] })).toEqual([])
    expect(changedPointsOf({ points, baselineKeys: ["a"], perturbedKeys: ["a", "b"] })).toEqual([])
  })
})

describe("答案键哈希与渲染", () => {
  it("同答案同哈希、答案变化即哈希变化；题目文件只带 16 位哈希", () => {
    const base: CfProbeAnswer = { questionId: "q1-a", type: "Q1", feasible: true, deltas: deltas({ oppHpDelta: "3" }) }
    expect(cfAnswerHash(base)).toBe(cfAnswerHash({ ...base }))
    expect(cfAnswerHash(base)).toMatch(/^[0-9a-f]{16}$/)
    expect(cfAnswerHash(base)).not.toBe(cfAnswerHash({ ...base, deltas: deltas({ oppHpDelta: "4" }) }))
  })

  it("renderCfProbeLine / Markdown：n/a 语义、参照实现与护栏都在", () => {
    const questions = [question({ id: "q5-a", type: "Q5", options: ["yes", "no"] })]
    const answers: CfProbeAnswer[] = [{ questionId: "q5-a", type: "Q5", feasible: true, option: "yes" }]
    const score = scoreCfProbe({
      label: "noop", questions, answers, given: noopReferenceAnswers(questions, answers), variant: "normal",
    })
    expect(renderCfProbeLine(score)).toContain("noop overall=0/1")
    const md = renderCfProbeMarkdown({
      schema: "cf-probe-report/1",
      runDir: "/tmp/run",
      side: 0,
      games: 1,
      pairs: 1,
      questions: 1,
      answers: 1,
      droppedByBalance: 0,
      noDifferenceShareBefore: null,
      noDifferenceShareAfter: null,
      oracleArtifactWarnings: [],
      warnings: [],
      scores: [score],
    })
    expect(md).toContain("# plan:cf-probe 报告")
    expect(md).toContain("n/a")
    expect(md).toContain("参照实现必列")
  })
})
