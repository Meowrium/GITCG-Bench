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
 * `plan:rewrite --evolution-v3`（V2 原生慢环）的纯判据测试。
 *
 * 编排层（`runPortfolioRewriteV3`）跑真实 LLM + 引擎回放，不进单测；本文件钉的是它依赖的
 * **可独立判定的契约**：
 * ① 参数面（必填/禁止/子集选择）；
 * ② 输出目录策略（已存在即拒，含空目录）；
 * ③ 原生 V2 形态（保 version、非空 intents、禁 script、rules 键必填）；
 * ④ 开局轴/首发反事实（General 阶段强制项）；
 * ⑤ 跨层契约（有效首发 + 首发反事实机器契约 + insertBefore 锚点必须落在已定稿 General）；
 * ⑥ 证据面 fail-closed（loader errors / 外传报告核对不等）；
 * ⑦ 失败留痕（无可采纳产物）。
 */

import { mkdtemp, readdir, readFile, rm, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import getData from "@gi-tcg/data"
import type { LoadV3EvolutionEvidenceResult } from "../evolution/v3-evolution-loader.js"
import { portfolioCrossLayerIssues } from "../rule-chain.js"
import { validateGamePlan, type PlanValidationContext } from "../validate.js"
import {
  acceptV3EvolutionEvidence,
  auditNativeV2Shape,
  auditOpeningAxisDiagnosis,
  auditV3PortfolioAssembly,
  auditV3RunDirParentIdentity,
  auditV3FinalizedPlan,
  effectiveOpenerDefIds,
  parseMetricIds,
  planVersionOf,
  reserveV3RewriteOutDir,
  v3FailureRecordJson,
  finalizeNativeV2Plan,
  v3CrossLayerIssues,
  v3LintFeedback,
  v3RewriteLintDecisionOf,
  V3_REWRITE_LINT_FEEDBACK_BUDGET,
  v3RewriteArtifactNames,
  v3RewriteFlagErrors,
  v3StatsNote,
} from "./rewrite-v3.js"
import {
  buildRewriteSystemPrompt,
  buildRewriteSystemPromptV3,
  parseRewriteArgs,
  runPortfolioRewriteV3,
  v3PromptOverrideDrift,
  validateRewritePayload,
} from "./run-plan-rewrite.js"

const VALID_CTX: PlanValidationContext = { deck: { characters: [1104], cards: [332004] } }

/** `run-plan-rewrite.ts` 源码（接线定位断言用；不加载运行期依赖） */
const REWRITE_SRC = await readFile(
  new URL("./run-plan-rewrite.ts", import.meta.url),
  "utf-8",
)

/** 最小 V2 计划骨架（形态判据只关心 version/intents/rules/script 四处） */
function v2Plan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "GamePlanV2",
    planId: "plan-v2",
    context: { deckCode: "deck", opponent: { kind: "unknown_deck" } },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    rules: [],
    fallback: { policy: "conservative" },
    intents: [{ id: "setup", entry_priority: 1000, rules: [] }],
    ...overrides,
  }
}

const COMPLETE_FLAGS = {
  portfolio: "portfolio.json",
  runDirs: ["run-a"],
  out: "out-dir",
  seedPoolsPath: "seed-pools.json",
  round: 0,
  metricSetPath: "metric-set.json",
  metricIds: ["m1"],
  metricReportPath: undefined,
  noteFile: undefined,
}

describe("V3 慢环：参数面（启动即拒，点名旗标）", () => {
  it("全缺时逐项点名（portfolio/run-dir/out/seed-pools/round/metric-set/metric-ids）", () => {
    const errors = v3RewriteFlagErrors({
      portfolio: undefined,
      runDirs: [],
      out: undefined,
      seedPoolsPath: undefined,
      round: undefined,
      metricSetPath: undefined,
      metricIds: undefined,
      metricReportPath: undefined,
      noteFile: undefined,
    })
    expect(errors.length).toBe(7)
    for (const flag of ["--portfolio", "--run-dir", "--out", "--seed-pools", "--round", "--metric-set", "--metric-ids"]) {
      expect(errors.some((e) => e.includes(flag)), flag).toBe(true)
    }
  })

  it("完整参数面通过；---note-file 与空 metric-ids 被点名拒绝", () => {
    expect(v3RewriteFlagErrors(COMPLETE_FLAGS)).toEqual([])
    const withNote = v3RewriteFlagErrors({ ...COMPLETE_FLAGS, noteFile: "notes.md" })
    expect(withNote.length).toBe(1)
    expect(withNote[0]).toContain("--note-file")
    const emptyIds = v3RewriteFlagErrors({ ...COMPLETE_FLAGS, metricIds: [] })
    expect(emptyIds.length).toBe(1)
    expect(emptyIds[0]).toContain("--metric-ids")
  })

  it("`--metric-ids` 解析：去空/去重/保序；未给 = undefined（交给上层判必填）", () => {
    expect(parseMetricIds(undefined)).toBeUndefined()
    expect(parseMetricIds("a, b ,a,,c")).toEqual(["a", "b", "c"])
    expect(parseMetricIds("")).toEqual([])
  })
})

describe("V3 慢环：输出目录策略（reserveV3Output 口径）", () => {
  it("不存在的目录可预留；已存在（**含空目录**）即拒 EEXIST", async () => {
    const root = await mkdtemp(join(tmpdir(), "rw-v3-out-"))
    try {
      const fresh = join(root, "fresh")
      await expect(reserveV3RewriteOutDir(fresh)).resolves.toBeUndefined()
      // 预留后目录存在但为空 ⇒ 再次预留必须被拒（同一个 out 不允许两个人写）
      await expect(reserveV3RewriteOutDir(fresh)).rejects.toMatchObject({ code: "EEXIST" })
      const withFile = join(root, "with-file")
      await mkdir(withFile)
      await expect(reserveV3RewriteOutDir(withFile)).rejects.toMatchObject({ code: "EEXIST" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("产物命名在 `rewrite.v3.` 命名空间（与旧臂 `rewrite.general.*` 不同名，可并存）", () => {
    const names = v3RewriteArtifactNames()
    expect(names.generalPrompt).toBe("rewrite.v3.general.prompt.txt")
    expect(names.generalResult).toBe("rewrite.v3.general.result.json")
    expect(names.singleResult("hongniu")).toBe("rewrite.v3.single.hongniu.result.json")
    expect(names.summary).toBe("rewrite.v3.summary.json")
    for (const name of [names.generalPrompt, names.generalResult, names.summary, names.singlePrompt("x")]) {
      expect(name.startsWith("rewrite.v3.")).toBe(true)
      expect(name.startsWith("rewrite.general.")).toBe(false)
    }
  })

  it("失败留痕注明 adoptable=false 且写明阶段与原因", () => {
    const json = JSON.parse(v3FailureRecordJson({ stage: "singles", error: "boom", poolId: "E0", round: 0 })) as Record<string, unknown>
    expect(json.version).toBe("RewriteV3FailureV1")
    expect(json.stage).toBe("singles")
    expect(json.error).toBe("boom")
    expect(json.poolId).toBe("E0")
    expect(json.adoptable).toBe(false)
    expect(String(json.note)).toContain("没有 plans/")
  })
})

describe("V3 慢环：原生 V2 形态判据", () => {
  it("非 GamePlanV2 直接拒（旧臂才写回 V1）", () => {
    const issues = auditNativeV2Shape(v2Plan({ version: "GamePlanV1" }))
    expect(issues.some((i) => i.includes("GamePlanV2"))).toBe(true)
  })

  it("空 intents / 缺 rules 键 / 带 script 三处各自点名", () => {
    expect(auditNativeV2Shape(v2Plan({ intents: [] })).some((i) => i.includes("非空 intents"))).toBe(true)
    expect(
      auditNativeV2Shape(v2Plan({ intents: [{ id: "a", entry_priority: 1000 }] })).some((i) => i.includes("rules")),
    ).toBe(true)
    expect(
      auditNativeV2Shape(v2Plan({ intents: [{ id: "a", entry_priority: 1000, rules: [], script: { steps: [] } }] })).some(
        (i) => i.includes("script"),
      ),
    ).toBe(true)
  })

  it("合法原生 V2 通过", () => {
    expect(auditNativeV2Shape(v2Plan())).toEqual([])
    expect(auditNativeV2Shape(v2Plan({ intents: [{ id: "a", entry_priority: 1000, rules: [] }, { id: "b", entry_priority: 900, rules: [] }] }))).toEqual([])
  })

  it("定稿闸把形态问题与校验问题合并返回（V1 计划必红）", () => {
    const issues = auditV3FinalizedPlan({
      candidate: { plan: v2Plan({ version: "GamePlanV1" }) as never, dropped: [], advisories: [] },
      validCtx: VALID_CTX,
    })
    expect(issues.some((i) => i.includes("GamePlanV2"))).toBe(true)
  })

  it("planVersionOf：缺省按 V1 读，V2 如实返回", () => {
    expect(planVersionOf({})).toBe("GamePlanV1")
    expect(planVersionOf(v2Plan())).toBe("GamePlanV2")
    expect(planVersionOf(null)).toBe("GamePlanV1")
  })
})

describe("V3 慢环：开局轴/首发反事实（General 阶段强制项）", () => {
  const base = {
    evidenceRef: "game-0001",
    observedAction: "kept 1104 active",
    counterfactualAction: "start 1407 instead",
    expectedMechanismShift: "burst one round earlier",
    structuralChange: "replace opening.chooseActive",
  }
  const issue = (items: readonly Record<string, unknown>[]) =>
    auditOpeningAxisDiagnosis(items as never)

  it("缺少 axisKind=opening 条目即拒（旧口径的决策点级反事实不算）", () => {
    expect(issue([base, { ...base, axisKind: "decision" }]).some((i) => i.includes('axisKind="opening"'))).toBe(true)
  })

  it("opening 条目缺 candidateOpenerDefIds / expectedOpeningLedger 各自点名", () => {
    const noCandidates = issue([{ ...base, axisKind: "opening", expectedOpeningLedger: "3 dice → burst" }])
    expect(noCandidates.some((i) => i.includes("candidateOpenerDefIds"))).toBe(true)
    const noLedger = issue([{ ...base, axisKind: "opening", candidateOpenerDefIds: [1407] }])
    expect(noLedger.some((i) => i.includes("expectedOpeningLedger"))).toBe(true)
  })

  it("完整条目通过", () => {
    expect(
      issue([{ ...base, axisKind: "opening", candidateOpenerDefIds: [1407], expectedOpeningLedger: "R1 8 dice → burst at R2 start" }]),
    ).toEqual([])
  })
})

describe("V3 慢环：跨层契约（判据 = rule-chain 的 portfolioCrossLayerIssues，不重复实现）", () => {
  const general = {
    version: "GamePlanV2",
    opening: { chooseActive: [{ characterDefId: 1104, reason: "opener" }] },
    rules: [{ priority: 10 }, { priority: 20 }],
    phases: [{ phaseId: "early_game", rules: [{ priority: 5 }] }],
    intents: [{ id: "setup", rules: [{ priority: 100 }] }],
  }
  const singleWith = (chooseActive: unknown, rules: unknown = []) => ({
    version: "GamePlanV2",
    opening: { chooseActive },
    rules,
    intents: [{ id: "adapt", rules: [] }],
  })

  it("有效首发 = General chooseActive 的 defId 集合（去重保序）", () => {
    expect(effectiveOpenerDefIds(general)).toEqual([1104])
    expect(
      effectiveOpenerDefIds({ opening: { chooseActive: [{ characterDefId: 3 }, { characterDefId: 1 }, { characterDefId: 3 }, {}] } }),
    ).toEqual([3, 1])
    expect(effectiveOpenerDefIds({})).toEqual([])
  })

  it("首发与 General 相同且 when/reason 一致 ⇒ 判为重复声明（同首发重复拒）", () => {
    // 与 General 那条 (characterDefId=1104, when 缺省) 完全相同 ⇒ duplicates-general
    const issues = v3CrossLayerIssues(general, singleWith([{ characterDefId: 1104, reason: "inherit" }]), "single:hongniu")
    expect(issues.join("\n")).toContain("single-first-move-duplicates-general")
  })

  it("首发留空（继承 General）⇒ 无问题", () => {
    expect(v3CrossLayerIssues(general, singleWith([]), "single:hongniu")).toEqual([])
  })

  it("换首发：缺 when ⇒ 拒绝（无条件改写首发不允许）", () => {
    const issues = v3CrossLayerIssues(
      general,
      singleWith([{ characterDefId: 1407, reason: "counterfactual: 1104 enables burst" }]),
      "single:hongniu",
    )
    expect(issues.join("\n")).toContain("single-first-move-unconditional")
  })

  it("`counterfactual:` 是 **contains**（前缀不是 first 也合法）；完全没有才拒", () => {
    const prefixNotFirst = v3CrossLayerIssues(
      general,
      singleWith([
        {
          characterDefId: 1407,
          when: [{ field: "self.active.defId", op: "==", value: 1104 }],
          // 标记出现在句中——按 rule-chain 的契约（contains）这是合法的
          reason: "evidence 3/16 games: counterfactual: 1104 ramps while 1407 opens the burst line",
        },
      ]),
      "single:hongniu",
    )
    expect(prefixNotFirst).toEqual([])

    const noMarker = v3CrossLayerIssues(
      general,
      singleWith([
        { characterDefId: 1407, when: [{ field: "self.active.defId", op: "==", value: 1104 }], reason: "generally better opener" },
      ]),
      "single:hongniu",
    )
    expect(noMarker.join("\n")).toContain("single-first-move-without-basis")
  })

  it("reason 未点名 General 首发 defId ⇒ 单独一类（comparison）", () => {
    const issues = v3CrossLayerIssues(
      general,
      singleWith([
        { characterDefId: 1407, when: [{ field: "self.active.defId", op: "==", value: 1104 }], reason: "counterfactual: tempo is better" },
      ]),
      "single:hongniu",
    )
    expect(issues.join("\n")).toContain("single-first-move-without-comparison")
  })

  it("insertBefore 指向 General 不存在的 intent/phase ⇒ 判为 unresolved（合并链会静默丢弃）", () => {
    const badIntent = v3CrossLayerIssues(
      general,
      singleWith([], [{ priority: 1, insertBefore: "intent:nope:10" }]),
      "single:hongniu",
    )
    expect(badIntent.join("\n")).toContain("single-insert-before-unresolved")

    const badPhase = v3CrossLayerIssues(
      general,
      singleWith([], [{ priority: 1, insertBefore: "phase:mid_game:5" }]),
      "single:hongniu",
    )
    expect(badPhase.join("\n")).toContain("single-insert-before-unresolved")
  })

  it("合法锚点（global / 已声明 phase / 已声明 intent）⇒ 无问题", () => {
    for (const anchor of ["global:20", "phase:early_game:5", "intent:setup:100"]) {
      const issues = v3CrossLayerIssues(general, singleWith([], [{ priority: 1, insertBefore: anchor }]), "single:hongniu")
      expect(issues, anchor).toEqual([])
    }
  })

  it("V3 链序下，Single 地板规则**无锚点**不再判 preempts（这正是与旧臂的差别）", () => {
    const issues = v3CrossLayerIssues(general, singleWith([], [{ priority: 1 }]), "single:hongniu")
    expect(issues).toEqual([])
    // 反证：同一输入在旧臂口径下（evolutionV3 缺省）会被报 preempts
    const legacy = portfolioCrossLayerIssues(
      { general: general as never, singles: [{ label: "hongniu", plan: singleWith([], [{ priority: 1 }]) as never }] },
    )
    expect(legacy.some((issue) => issue.code === "single-unanchored-preempts-general-intent")).toBe(true)
  })

  it("定稿闸把跨层问题并入（用已定稿 General 调同函数）", () => {
    const issues = auditV3FinalizedPlan({
      candidate: { plan: singleWith([{ characterDefId: 1407, reason: "no marker" }]) as never, dropped: [], advisories: [] },
      validCtx: VALID_CTX,
      general,
      singleLabel: "single:hongniu",
    })
    expect(issues.join("\n")).toContain("single-first-move-unconditional")
  })
})

describe("V3 慢环：lint 分流与模型面（观测不反馈、模拟不入 Mental）", () => {
  const finding = (path: string, message: string, advisory?: boolean) => ({ path, message, ...(advisory === true ? { advisory: true } : {}) })

  it("只有 blocking 桶回注模型；advisory（风格观测）一律不回注", () => {
    const feedback = v3LintFeedback([
      finding("rules[1]", "contradiction: dice.total >= 3 and <= 2", false),
      finding("rules[2]", "clone family: identical when/then as rules[1]", true),
      finding("rules[3]", "numbering redundancy", true),
    ])
    expect(feedback).toHaveLength(1)
    expect(feedback[0]).toContain("contradiction")
    expect(feedback.join("\n")).not.toContain("clone family")
    expect(feedback.join("\n")).not.toContain("numbering redundancy")
  })

  it("全是 advisory ⇒ 回注为空（不触发打回）", () => {
    expect(v3LintFeedback([finding("rules[1]", "clone family", true)])).toEqual([])
  })

  it("r7 两条 advisory 形状不阻断；真实 blocking 至多回注一次，末轮不打回", () => {
    const advisory = [
      finding("rules[1]", "event card rule without timing gate — advisory lint, it never blocks the plan", true),
      finding("rules[2]", "over-constrained when (7 conjuncts >= 7) — advisory lint, it never blocks the plan", true),
    ]
    expect(v3RewriteLintDecisionOf({ lint: advisory, used: 0, remaining: 3 })).toEqual({ issues: [], reject: false })
    expect(v3RewriteLintDecisionOf({ lint: advisory, used: 0, remaining: 0 })).toEqual({ issues: [], reject: false })

    const blocking = [finding("rules[0].when", "contradiction: dice.total >= 3 and <= 2", false)]
    expect(v3RewriteLintDecisionOf({ lint: blocking, used: 0, remaining: 3 })).toMatchObject({ reject: true })
    expect(v3RewriteLintDecisionOf({ lint: blocking, used: V3_REWRITE_LINT_FEEDBACK_BUDGET, remaining: 3 })).toMatchObject({ reject: false })
    expect(v3RewriteLintDecisionOf({ lint: blocking, used: 0, remaining: 0 })).toMatchObject({ reject: false })
  })

  it("statsNote 只含静态形态与计数：无 replay 读数、无 lint 文案、无证据数字", () => {
    const note = v3StatsNote({ targetLayer: "general", planVersion: "GamePlanV2", rules: 12, phases: 2, intents: 3 })
    expect(note).toBe("general rewritten (GamePlanV2: 12 rules / 2 phases / 3 intents)")
    for (const banned of ["static replay", "action-change", "fallback ", "lint", "%"]) {
      expect(note, banned).not.toContain(banned)
    }
  })

  it("接线：V3 的 lintPlan 传 evolutionV3:true，statsNote 走静态 helper（源码定位）", () => {
    // lint 分流的两个入口都在 V3 分支里（旧臂的 statsNote 不动）
    expect(REWRITE_SRC).toContain("evolutionV3: true,")
    expect(REWRITE_SRC).toContain("v3RewriteLintDecisionOf({ lint, used, remaining: position?.remaining ?? 0 })")
    expect(REWRITE_SRC).toContain("statsNote: v3StatsNote({")
    // 模型面的 statsNote 里不得再拼 diffText（离线回放只留旁档）
    const v3Start = REWRITE_SRC.indexOf("export async function runPortfolioRewriteV3")
    const v3Body = REWRITE_SRC.slice(v3Start)
    expect(v3Body).not.toContain("diffText")
    expect(v3Body).not.toContain("static replay action-change")
    // 离线 replayDiff 仍然产出，但只进 result 旁档
    expect(v3Body).toContain("replayDiff,")
  })

  it("实际栈（mock responder）：证据面 fail-closed 时零模型调用、零可采纳产物、留痕无模拟文本", async () => {
    const root = await mkdtemp(join(tmpdir(), "rw-v3-stack-"))
    try {
      const outDir = join(root, "out")
      const args = {
        portfolio: join(root, "missing-portfolio.json"),
        runDirs: [join(root, "missing-run")],
        out: outDir,
        side: 0 as const,
        tag: "rw0",
        turns: 6,
        moduleBudget: 12,
        perTurnModules: 4,
        singleConcurrency: 2,
        model: undefined,
        maxTokens: 65536,
        maxTokensSource: "fallback" as const,
        thinkingEffort: undefined,
        temperature: 0.2,
        seed: undefined,
        stream: false,
        thinking: true,
        gameVersion: undefined,
        noteFile: undefined,
        evolutionV3: true,
        seedPoolsPath: join(root, "seed-pools.json"),
        round: 0,
        metricSetPath: join(root, "metric-set.json"),
        metricIds: ["m1"],
        metricReportPath: undefined,
      } as never
      let responderCalls = 0
      const responder = (async () => {
        responderCalls++
        throw new Error("responder must not be reached: evidence stage fails closed first")
      }) as never
      await expect(runPortfolioRewriteV3(args, { responder })).rejects.toThrow()
      expect(responderCalls).toBe(0)
      // 失败留痕在、可采纳产物为零
      const failure = JSON.parse(await readFile(join(outDir, "rewrite.v3.failed.json"), "utf-8")) as Record<string, unknown>
      expect(failure.adoptable).toBe(false)
      // 失败阶段可以是 evidence（loader 报错）或更早的 init（输入文件缺失）——两者都属 fail-closed
      expect(["init", "evidence"]).toContain(failure.stage)
      const names = await readdir(outDir)
      expect(names.some((n) => n.startsWith("portfolio."))).toBe(false)
      expect(names.includes("plans")).toBe(false)
      const summary = JSON.stringify(failure)
      for (const banned of ["static replay", "action-change", "replayDiff", "lint="]) {
        expect(summary, banned).not.toContain(banned)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("V3 慢环：证据面 fail-closed（统一 loader 的输出消费）", () => {
  const baseResult = (overrides: Partial<LoadV3EvolutionEvidenceResult> = {}): LoadV3EvolutionEvidenceResult => ({
    report: { metrics: [] } as never,
    records: [],
    slices: [],
    join: [],
    publicEvents: [],
    promptSection: "# E_r metric evidence\n\n- demo",
    suppliedReportCheck: null,
    metricSetId: "metric-set-abc",
    poolId: "pool-E0",
    keyCards: [],
    keyCardsSource: "none",
    warnings: [],
    errors: [],
    ...overrides,
  })

  it("loader errors 非空 ⇒ 抛错（绝不静默给空报告）", () => {
    expect(() => acceptV3EvolutionEvidence(baseResult({ errors: ["记录绑定失败：x"] }))).toThrow(/fail closed/)
  })

  it("外传报告核对不等 ⇒ 抛错并点名条数（自报值不采用）", () => {
    expect(() =>
      acceptV3EvolutionEvidence(baseResult({ suppliedReportCheck: { ok: false, diffs: ["coverage.measured 2 != 3"] } })),
    ).toThrow(/不一致/)
  })

  it("通过时回传 promptSection/池绑定/计数（数字由 loader 渲染，本层不改写）", () => {
    const accepted = acceptV3EvolutionEvidence(
      baseResult({ records: [{}, {}] as never, slices: [{}] as never, suppliedReportCheck: { ok: true, diffs: [] } }),
    )
    expect(accepted.promptSection).toContain("# E_r metric evidence")
    expect(accepted.metricSetId).toBe("metric-set-abc")
    expect(accepted.poolId).toBe("pool-E0")
    expect(accepted.recordsCount).toBe(2)
    expect(accepted.slicesCount).toBe(1)
    expect(accepted.reportCheck).toEqual({ ok: true, diffs: [] })
  })
})

describe("V3 慢环：通用 prompt 的 V3-only 覆盖（不动旧臂字节）", () => {
  it("覆盖锚点零漂移（基础模板改措辞而未同步 ⇒ 这里红）", () => {
    expect(v3PromptOverrideDrift()).toEqual([])
  })

  it("V3 系统提示词剔除「把 opp.hand/opp.estimate 用作开局条件」的混淆文案；旧臂原句保留", () => {
    const opts = { maxTurns: 6, moduleBudget: 12, perTurnModules: 4 }
    const legacy = buildRewriteSystemPrompt(opts)
    const v3 = buildRewriteSystemPromptV3(opts)
    // 旧臂：原句逐字仍在（旧字节不变）
    expect(legacy).toContain(
      "`when` may reference opponent `defId`s via `opp.estimate.*` / `opp.hand.hasCardP.*` / `opponent.*` in `single:<label>` layers.",
    )
    expect(legacy).toContain("`opp.estimate.*` / `opponent.characters.*` reads, and priority overrides")
    // V3：两句都已替换，且明确"不得作为开局条件"
    expect(v3).not.toContain("via `opp.estimate.*` / `opp.hand.hasCardP.*`")
    expect(v3).not.toContain("`opp.estimate.*` / `opponent.characters.*` reads, and priority overrides")
    expect(v3).toContain("must **not** condition a Single `opening.chooseActive` entry")
    expect(v3).toContain("may inform a defensive rule's `when`")
  })

  it("V3 系统提示词仍带 v2 mesh spec 与 V3 契约段（覆盖不破坏装配）", () => {
    const v3 = buildRewriteSystemPromptV3({ maxTurns: 6, moduleBudget: 12, perTurnModules: 4 })
    expect(v3).toContain("# GamePlanV2 intent layer")
    expect(v3).toContain("# V3 slow-rewrite contract (native `GamePlanV2`)")
    expect(v3).not.toMatch(/@@[A-Z_]+@@/)
    // 旧臂仍是 v1 形态（没有 mesh spec 段）
    expect(buildRewriteSystemPrompt({ maxTurns: 6, moduleBudget: 12, perTurnModules: 4 })).not.toContain(
      "# GamePlanV2 intent layer",
    )
  })
})

describe("V3 慢环：载荷解析必须保留开局轴字段（2026-12-05 真实接线缺陷回归）", () => {
  const diagItem = (overrides: Record<string, unknown> = {}) => ({
    evidenceRef: "game-0001 round 1",
    observedAction: "kept 1104 active",
    counterfactualAction: "start 1407 and burst one round earlier",
    expectedMechanismShift: "R2 burst lands before the opponent stabilises",
    structuralChange: "rewrite opening.chooseActive + first intent",
    ...overrides,
  })
  const rawPayload = () => ({
    version: "RewritePlanResultV1",
    targetLayer: "general",
    basePlanId: "base-plan",
    architectureSummary: "clean-sheet V2 mesh: ramp axis, burst window, defensive pivot; opening axis moved to 1407",
    counterfactualDiagnosis: [
      diagItem({ axisKind: "opening", candidateOpenerDefIds: [1407], expectedOpeningLedger: "R1 6 dice -> R2 burst" }),
      diagItem({ axisKind: "decision" }),
    ],
    revisedPlan: v2Plan(),
  })

  it("V3 解析保留 axisKind / candidateOpenerDefIds / expectedOpeningLedger，且 auditOpeningAxisDiagnosis 受理", () => {
    const checked = validateRewritePayload(rawPayload(), "general", { evolutionV3: true })
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const opening = checked.payload.counterfactualDiagnosis.find((item) => item.axisKind === "opening")
    expect(opening).toBeDefined()
    expect(opening!.candidateOpenerDefIds).toEqual([1407])
    expect(opening!.expectedOpeningLedger).toContain("R2 burst")
    // 关键回归：受理（此前字段被剥离 ⇒ 这里必然非空、General 阶段永远过不去）
    expect(auditOpeningAxisDiagnosis(checked.payload.counterfactualDiagnosis)).toEqual([])
  })

  it("旧臂（不传 options）仍逐字段剥离三字段 ⇒ 旧行为不变（并因此会拒绝开局轴缺失）", () => {
    const legacy = validateRewritePayload(rawPayload(), "general")
    expect(legacy.ok).toBe(true)
    if (!legacy.ok) return
    for (const item of legacy.payload.counterfactualDiagnosis) {
      expect(item.axisKind).toBeUndefined()
      expect(item.candidateOpenerDefIds).toBeUndefined()
      expect(item.expectedOpeningLedger).toBeUndefined()
    }
    expect(auditOpeningAxisDiagnosis(legacy.payload.counterfactualDiagnosis).length).toBeGreaterThan(0)
  })

  it("V3 非法值点名拒绝（axisKind 枚举 / candidateOpenerDefIds 正整数 / ledger 非空）", () => {
    const bad = rawPayload() as Record<string, unknown>
    const items = bad.counterfactualDiagnosis as Record<string, unknown>[]
    items[0] = { ...items[0], axisKind: "opener", candidateOpenerDefIds: [0, "1407"], expectedOpeningLedger: "  " }
    const checked = validateRewritePayload(bad, "general", { evolutionV3: true })
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    const joined = checked.issues.join(String.fromCharCode(10))
    expect(joined).toContain("axisKind must be")
    expect(joined).toContain("candidateOpenerDefIds")
    expect(joined).toContain("expectedOpeningLedger")
  })

  it("生产 check 路径（解析 → 轴诊断 → 原生 V2 定稿 → 定稿闸）不再因轴字段缺失而拒", () => {
    const checked = validateRewritePayload(rawPayload(), "general", { evolutionV3: true })
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(auditOpeningAxisDiagnosis(checked.payload.counterfactualDiagnosis)).toEqual([])
    const finalized = finalizeNativeV2Plan({
      rawPlan: checked.payload.revisedPlan,
      basePlan: v2Plan() as never,
      predictions: checked.payload.predictions,
      validCtx: VALID_CTX,
      gameVersion: undefined as never,
      args: {
        temperature: 0.2,
        seed: undefined,
        maxTokens: 65536,
        maxTokensSource: "fallback",
        thinkingEffort: undefined,
        stream: false,
        model: undefined,
      } as never,
    })
    expect(planVersionOf(finalized.plan)).toBe("GamePlanV2")
    const issues = auditV3FinalizedPlan({ candidate: finalized, validCtx: VALID_CTX }).join(String.fromCharCode(10))
    for (const banned of ["axisKind", "candidateOpenerDefIds", "expectedOpeningLedger"]) {
      expect(issues).not.toContain(banned)
    }
  })
})

describe("V3 慢环：发布前整树自检（全层 V2 / 同 deck·version / 父链）", () => {
  const layer = (overrides: Record<string, unknown> = {}) => ({
    ...v2Plan(),
    context: { deckCode: "deckA", gameVersion: "v6.3.0", opponent: { kind: "unknown_deck" } },
    parentPlanId: "base-general",
    ...overrides,
  })
  const base = {
    general: layer({ planId: "new-general" }),
    singles: [{ label: "a", plan: layer({ planId: "new-a", parentPlanId: "base-a" }) }],
    expectedDeckCode: "deckA",
    expectedGameVersion: "v6.3.0",
    acceptableParentsByLayer: { general: ["base-general"], "single:a": ["base-a"] },
  }

  it("全层 V2 + 同 deck/version + 父链正确 ⇒ 通过", () => {
    expect(auditV3PortfolioAssembly(base)).toEqual([])
  })

  it("任一层退回 V1 ⇒ 拒（V3 产物必须整树原生 V2）", () => {
    const issues = auditV3PortfolioAssembly({
      ...base,
      singles: [{ label: "a", plan: layer({ version: "GamePlanV1", parentPlanId: "base-a" }) }],
    })
    expect(issues.join(String.fromCharCode(10))).toContain("single:a")
    expect(issues.join(String.fromCharCode(10))).toContain("GamePlanV2")
  })

  it("deckCode / gameVersion 不一致 ⇒ 拒（跨层契约的前提被破坏）", () => {
    const deckMismatch = auditV3PortfolioAssembly({
      ...base,
      singles: [{ label: "a", plan: layer({ parentPlanId: "base-a", context: { deckCode: "deckB", gameVersion: "v6.3.0" } }) }],
    })
    expect(deckMismatch.join(String.fromCharCode(10))).toContain("deckCode")

    const versionDrift = auditV3PortfolioAssembly({
      ...base,
      expectedGameVersion: undefined,
      singles: [{ label: "a", plan: layer({ parentPlanId: "base-a", context: { deckCode: "deckA", gameVersion: "v6.5.0" } }) }],
    })
    expect(versionDrift.join(String.fromCharCode(10))).toContain("gameVersion 不一致")
  })

  it("父链指错 ⇒ 拒；零内容修订（继承 base 自己的 parent）⇒ 通过", () => {
    const wrong = auditV3PortfolioAssembly({
      ...base,
      singles: [{ label: "a", plan: layer({ parentPlanId: "some-other-plan" }) }],
    })
    expect(wrong.join(String.fromCharCode(10))).toContain("未指向本次输入的父")

    const zeroRevision = auditV3PortfolioAssembly({
      ...base,
      acceptableParentsByLayer: { general: ["base-general"], "single:a": ["base-a", "grandparent-a"] },
      singles: [{ label: "a", plan: layer({ parentPlanId: "grandparent-a" }) }],
    })
    expect(zeroRevision).toEqual([])
  })
})

describe("V3 慢环：run dirs 必须属于当前父 portfolio（不接受别的 arm 的 E）", () => {
  const norm = (path: string) => path.replaceAll(String.fromCharCode(92), "/")
  /** 真实 `PlanTraceFile` 形状：`portfolioId` 在**顶层**（不是 trace 子对象） */
  const traceFile = (portfolioId: string | undefined, overrides: Record<string, unknown> = {}) => ({
    version: "PlanTraceV1",
    planId: "plan-abc",
    parentPlanId: null,
    seed: 12345,
    deckCodes: ["APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA", "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"],
    side: 0,
    opponentPolicy: "plan",
    routing: "general-only",
    executedLayer: "general",
    executedPlanId: "plan-abc",
    gameVersion: "v6.3.0",
    entries: [],
    ...(portfolioId === undefined ? {} : { portfolioId }),
    ...overrides,
  })
  const runDirTree = (files: Record<string, unknown>) => {
    const entries = Object.entries(files).map(([key, value]) => [norm(key), value] as const)
    return {
      readdirFn: async (path: string) => {
        const prefix = norm(path) + "/"
        const names = new Set<string>()
        for (const [key] of entries) {
          if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split("/")[0]!)
        }
        return [...names]
      },
      readText: async (path: string) => {
        const hit = entries.find(([key]) => key === norm(path))
        return hit === undefined ? null : JSON.stringify(hit[1])
      },
    }
  }

  it("全部对局的**顶层** portfolioId 与当前父一致 ⇒ 通过", async () => {
    const tree = runDirTree({
      "/run0/game-0001/plan_trace.json": traceFile("p-current"),
      "/run0/game-0002/plan_trace.json": traceFile("p-current"),
    })
    expect(
      await auditV3RunDirParentIdentity({ runDirs: ["/run0"], side: 0, expectedPortfolioId: "p-current", ...tree }),
    ).toEqual([])
  })

  it("**不抽样**：第 9 局指向别的 arm 也必须拒（逐局全量核对）", async () => {
    const files: Record<string, unknown> = {}
    for (let i = 1; i <= 9; i++) {
      files[`/run0/game-${String(i).padStart(4, "0")}/plan_trace.json`] = traceFile(i === 9 ? "p-other-arm" : "p-current")
    }
    const tree = runDirTree(files)
    const issues = await auditV3RunDirParentIdentity({ runDirs: ["/run0"], side: 0, expectedPortfolioId: "p-current", ...tree })
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("game-0009")
    expect(issues[0]).toContain("p-other-arm")
    expect(issues[0]).toContain("p-current")
  })

  it("按 summary.perGame 行全量核对（给了行就按行定位局目录）", async () => {
    const tree = runDirTree({
      "/run1/game-0001/plan_trace.json": traceFile("p-current"),
      "/run1/game-0002/plan_trace.json": traceFile("p-other-arm"),
      "/run1/game-0003/plan_trace.json": traceFile("p-other-arm"),
    })
    const issues = await auditV3RunDirParentIdentity({
      runDirs: ["/run1"],
      side: 0,
      expectedPortfolioId: "p-current",
      perGameByRunDir: {
        "/run1": [
          { gameDir: "game-0001", seed: 1, planSide: 0 },
          { gameDir: "game-0002", seed: 2, planSide: 1 },
        ],
      },
      ...tree,
    })
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("game-0002")
  })

  it("perGame 行缺 gameDir ⇒ 报不可逐局核对", async () => {
    const tree = runDirTree({ "/run2/game-0001/plan_trace.json": traceFile("p-current") })
    const issues = await auditV3RunDirParentIdentity({
      runDirs: ["/run2"],
      side: 0,
      expectedPortfolioId: "p-current",
      perGameByRunDir: { "/run2": [{ seed: 1 }, { gameDir: "game-0001", seed: 2 }] },
      ...tree,
    })
    expect(issues.join(String.fromCharCode(10))).toContain("缺 gameDir")
  })

  it("顶层 portfolioId 缺失 / 无对局目录 ⇒ fail closed；单局齐全 ⇒ 通过", async () => {
    const missingId = runDirTree({ "/run3/game-0001/plan_trace.json": traceFile(undefined) })
    const idIssues = await auditV3RunDirParentIdentity({ runDirs: ["/run3"], side: 0, expectedPortfolioId: "p", ...missingId })
    expect(idIssues.join(String.fromCharCode(10))).toContain("缺顶层 portfolioId")

    const emptyDir = runDirTree({})
    const emptyIssues = await auditV3RunDirParentIdentity({ runDirs: ["/run4"], side: 0, expectedPortfolioId: "p", ...emptyDir })
    expect(emptyIssues.join(String.fromCharCode(10))).toContain("没有任何对局目录")

    const single = runDirTree({ "/run5/game-0001/plan_trace.json": traceFile("p") })
    expect(await auditV3RunDirParentIdentity({ runDirs: ["/run5"], side: 0, expectedPortfolioId: "p", ...single })).toEqual([])
  })

  it("side 1 读 plan_trace.side1.json（与既有读者同一套口径）", async () => {
    const tree = runDirTree({
      "/run6/game-0001/plan_trace.side1.json": traceFile("p-side1"),
      "/run6/game-0001/plan_trace.json": traceFile("p-side0"),
    })
    expect(
      await auditV3RunDirParentIdentity({ runDirs: ["/run6"], side: 1, expectedPortfolioId: "p-side1", ...tree }),
    ).toEqual([])
    const issues = await auditV3RunDirParentIdentity({ runDirs: ["/run6"], side: 0, expectedPortfolioId: "p-side1", ...tree })
    expect(issues.join(String.fromCharCode(10))).toContain("p-side0")
  })
})

describe("V3 rewrite combatFood then.target 与版本数据上下文一致性", () => {
  it("validCtx 传入 v4.0.0 GameData 后 auditV3FinalizedPlan 在定稿闸直接拦截 combatFood target，与正式校验一致", () => {
    const gd = getData("v4.0.0")
    const legacyCtxWithoutData: PlanValidationContext = {
      deck: { characters: [1104, 1107, 1407], cards: [331102] },
    }
    const validCtxWithData: PlanValidationContext = {
      ...legacyCtxWithoutData,
      data: gd,
    }
    const basePlan = {
      version: "GamePlanV2",
      planId: "base00000001",
      parentPlanId: null,
      createdAt: "2026-12-15T00:00:00.000Z",
      author: "test",
      context: {
        deckCode: "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA",
        opponent: { kind: "unknown_deck" },
        gameVersion: "v4.0.0",
      },
      predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [{ characterDefId: 1104, reason: "opener" }], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
      intents: [],
      fallback: { policy: "conservative" },
    } as never

    const rawPlan = {
      version: "GamePlanV2",
      opening: { chooseActive: [{ characterDefId: 1104, reason: "opener" }], mulligan: [], reroll: [] },
      phases: [],
      intents: [
        {
          id: "core",
          entry_priority: 10,
          entry_when: [],
          rules: [
            {
              priority: 5,
              when: [{ field: "hand.hasCard.331102", op: "==", value: true }],
              then: { action_case: "playCard", card_def_id: 331102, target: 1104 },
              reason: "combatFood with spurious target",
            },
          ],
          next: [],
        },
      ],
      rules: [{ priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
      fallback: { policy: "conservative" },
    }

    const finalized = finalizeNativeV2Plan({
      rawPlan,
      basePlan,
      validCtx: validCtxWithData,
      gameVersion: "v4.0.0",
      args: { temperature: 0.2, seed: undefined, maxTokens: 65536, maxTokensSource: "fallback", thinkingEffort: "max", stream: true, model: undefined } as never,
    })

    // 未带 data 时闸口会漏过该死规则，落盘时才被 loadPortfolioWithValidation 炸掉
    expect(auditV3FinalizedPlan({ candidate: finalized, validCtx: legacyCtxWithoutData })).toEqual([])
    // 带上 GameData 后定稿闸直接在环内拦截并提示模型删掉 then.target
    const caught = auditV3FinalizedPlan({ candidate: finalized, validCtx: validCtxWithData }).join("\n")
    expect(caught).toContain("has no per-target candidates")
    expect(validateGamePlan(finalized.plan, validCtxWithData).ok).toBe(false)
  })

  it("parseRewriteArgs 校验 --promote-independent 必须配合 --evolution-v3 且非空", () => {
    const ok = parseRewriteArgs([
      "--portfolio", "p.json",
      "--run-dir", "r1",
      "--out", "out",
      "--evolution-v3",
      "--promote-independent", "train-water",
    ])
    expect(ok.promoteIndependent).toBe("train-water")
    expect(() =>
      parseRewriteArgs(["--portfolio", "p.json", "--run-dir", "r1", "--out", "out", "--promote-independent", "train-water"]),
    ).toThrow(/--promote-independent/)
    expect(() =>
      parseRewriteArgs(["--portfolio", "p.json", "--run-dir", "r1", "--out", "out", "--evolution-v3", "--promote-independent", "  "]),
    ).toThrow(/--promote-independent/)
  })
})
