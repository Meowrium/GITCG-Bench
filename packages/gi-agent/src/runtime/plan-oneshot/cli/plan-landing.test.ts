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
 * 落盘闸回归测试（P2-3 author / P2-4 reflect）。
 *
 * 被测事实 = 「产物语义不能自相矛盾」，故本文件走**真实文件系统**：真跑 `runAgentLoop`
 * （mock responder，全离线）拿到 `failed` / `turn_cap_draft` / `final` 三种 outcome，
 * 再经落盘闸落盘，逐项断言文件存在性与 sidecar 标注：
 *
 * ① `terminatedBy=failed` ⇒ **plan 文件不存在**（含预置的「上一代遗留产物」被清掉，
 *    否则「失败记录 + 可用 plan」会在同一路径混读）+ exit 非 0 + harness.json 标
 *    `planWritten: false`（sidecar 保留为诊断证据）；
 * ② `terminatedBy=turn_cap_draft` ⇒ 落盘且**双点标 salvage**（plan.sampling.salvage
 *    与 harness.json 的 salvage），planId 按标注后内容重算（内容寻址不变量）；
 * ③ `terminatedBy=final` ⇒ 正常落盘、不标 salvage（旧产物无该键 ⇒ 读侧缺省 false）。
 *
 * P2-4 增量（reflect 路径，见文件末 describe）：
 * ④ `landReflectAgenticPlan` 同 ①②③ 语义（单树形态）；`failed` 语义优先于产物可用性；
 * ⑤ **patch 兜底形态**：`outcome.status === "failed"` 但 `stats.terminatedBy` 被兜底
 *    重设为 `turn_cap_draft`（+ 合成产物）⇒ 照常落盘并标 salvage——判据取
 *    `stats.terminatedBy` 而非 `outcome.status`，否则兜底落盘会被误判成失败；
 * ⑥ 目录多产物形态（portfolio）：`failed` ⇒ 逐产物清理，`isInput`（= manifest 引用的
 *    输入计划文件）跳过并回报；`turn_cap_draft` ⇒ **逐产物**标注 + 逐产物 planId 重算。
 */

import { afterEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { runAgentLoop } from "./agent-loop.js"
import type { AgentLoopLlmOptions, AgentLoopOutcome, HarnessChatMessage } from "./agent-loop.js"
import {
  landAgenticPlan,
  landPlanArtifacts,
  landReflectAgenticPlan,
  markAdoptionNotePlan,
  markSalvagePlan,
  removeStalePlanArtifact,
  salvageLandingRequested,
  writeHarnessSidecars,
} from "./plan-landing.js"
import { computePlanId } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"

const LLM: AgentLoopLlmOptions = { maxTokens: 4096, temperature: 0.2, seed: 7, thinking: false, stream: false }

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 每个用例一个独立临时目录，返回 `<dir>/<name>` 产物路径 */
function tempOut(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "plan-landing-"))
  tempDirs.push(dir)
  return join(dir, name)
}

/** 每个用例一个独立临时目录（目录形态产物用），返回目录本身 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "plan-landing-dir-"))
  tempDirs.push(dir)
  return dir
}

/** 最小可用 GamePlanV1（字段集够 computePlanId 与 JSON 落盘用） */
function makePlan(overrides: Partial<GamePlanV1> = {}): GamePlanV1 {
  const plan: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "",
    parentPlanId: null,
    createdAt: "2026-09-17T00:00:00.000Z",
    author: "test",
    sampling: { temperature: 0.2, seed: 7 },
    context: { deckCode: "DECK", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.3, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "initial action fixture" }],
    fallback: { policy: "baseline" },
    ...overrides,
  }
  plan.planId = computePlanId(plan)
  return plan
}

/** mock responder：按脚本逐轮吐 JSON 命令；脚本为函数时直接调用（用于模拟 LLM 调用失败） */
function scriptedResponder(
  script: Array<string | ((messages: HarnessChatMessage[]) => { content: string; reasoningContent?: string })>,
) {
  let i = 0
  return async (messages: HarnessChatMessage[]) => {
    const step = script[Math.min(i, script.length - 1)]
    i++
    if (typeof step === "function") return step(messages)
    return { content: step }
  }
}

describe("plan-landing（author agentic 落盘闸）", () => {
  it("terminatedBy=failed ⇒ plan 不落盘（既有遗留产物一并清掉）+ exit 1 + harness.json 记 planWritten=false", async () => {
    const out = tempOut("plan.json")
    // 预置「上一代/并发进程」留在该路径的产物：失败路径必须清掉它——否则
    // 「harness.json 记 failed + 同路径可用 plan」正是 mon d7 t1 的自相矛盾形态
    writeFileSync(out, `${JSON.stringify(makePlan(), null, 2)}\n`, "utf-8")

    const outcome = await runAgentLoop<GamePlanV1>({
      label: "author",
      system: "SYS",
      initialUser: "USER",
      maxTurns: 3,
      moduleBudget: 12,
      perTurnModuleLimit: 4,
      llm: LLM,
      resolveModules: async () => [],
      check: () => ({ ok: true, issues: [], result: makePlan() }),
      responder: scriptedResponder([() => { throw new Error("simulated LLM failure") }]),
    })
    expect(outcome.status).toBe("failed")

    const landing = await landAgenticPlan(out, outcome)
    expect(landing.exitCode).toBe(1)
    expect(landing.planWritten).toBe(false)
    expect(landing.salvage).toBe(false)
    expect(landing.removedPriorArtifact).toBe(true) // 预置的遗留产物被删除
    expect(existsSync(out)).toBe(false) // 验收 ①：失败即不落盘

    // sidecar 保留为诊断证据，且必须自证「本 run 没写出过产物」
    expect(existsSync(`${out}.harness.json`)).toBe(true)
    expect(existsSync(`${out}.transcript.jsonl`)).toBe(true)
    const sidecar = JSON.parse(readFileSync(`${out}.harness.json`, "utf-8")) as {
      terminatedBy: string
      planWritten?: boolean
      salvage?: boolean
      error?: string
    }
    expect(sidecar.terminatedBy).toBe("failed")
    expect(sidecar.planWritten).toBe(false)
    expect(sidecar.salvage).toBe(false)
    expect(sidecar.error).toContain("simulated LLM failure")
  })

  it("terminatedBy=turn_cap_draft ⇒ 落盘 + 双点标 salvage（plan.sampling.salvage 与 harness.json）；salvage 标注不再改变 planId（sampling 退出内容寻址）", async () => {
    const out = tempOut("plan.json")
    const draft = makePlan()
    const outcome = await runAgentLoop<GamePlanV1>({
      label: "author",
      system: "SYS",
      initialUser: "USER",
      maxTurns: 1, // 单轮即耗尽 ⇒ 轮次回退到该轮通过校验的 draft
      moduleBudget: 12,
      perTurnModuleLimit: 4,
      llm: LLM,
      resolveModules: async () => [],
      check: () => ({ ok: true, issues: [], result: draft }),
      responder: scriptedResponder([JSON.stringify({ action: "draft", plan: { version: "GamePlanV1" } })]),
    })
    expect(outcome.status).toBe("turn_cap_draft")
    expect(outcome.stats.adoptedDraftTurn).toBe(1)

    const landing = await landAgenticPlan(out, outcome)
    expect(landing.exitCode).toBe(1)
    expect(landing.planWritten).toBe(true)
    expect(landing.salvage).toBe(true) // 验收 ②：诊断 plan 落盘即标，但不准正式准入
    expect(landing.admissible).toBe(false)
    expect(landing.diagnosticOnly).toBe(true)
    expect(existsSync(out)).toBe(true)

    const written = JSON.parse(readFileSync(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.salvage).toBe(true)
    // 2026-09-20 H12：sampling 退出内容寻址 ⇒ 标注后重算的 planId 与标注前**相同**
    // （不变量仍是「文件内 planId 与行为内容一致」，而 salvage 是落盘语义不是行为内容）
    expect(written.planId).toBe(computePlanId(written))
    expect(written.planId).toBe(draft.planId)
    // 标注只加 provenance 键，不动机体
    expect({ ...written, planId: "", sampling: undefined }).toEqual({ ...draft, planId: "", sampling: undefined })

    const sidecar = JSON.parse(readFileSync(`${out}.harness.json`, "utf-8")) as {
      terminatedBy: string
      planWritten?: boolean
      salvage?: boolean
    }
    expect(sidecar.terminatedBy).toBe("turn_cap_draft")
    expect(sidecar.planWritten).toBe(true)
    expect(sidecar.salvage).toBe(true) // sidecar 与产物同点装配
  })

  it("terminatedBy=final ⇒ 正常落盘、不标 salvage（旧产物无该键的对照：缺省即 false）", async () => {
    const out = tempOut("plan.json")
    const draft = makePlan()
    const outcome = await runAgentLoop<GamePlanV1>({
      label: "author",
      system: "SYS",
      initialUser: "USER",
      maxTurns: 2,
      moduleBudget: 12,
      perTurnModuleLimit: 4,
      llm: LLM,
      resolveModules: async () => [],
      check: () => ({ ok: true, issues: [], result: draft }),
      responder: scriptedResponder([JSON.stringify({ action: "final", plan: { version: "GamePlanV1" } })]),
    })
    expect(outcome.status).toBe("final")

    const landing = await landAgenticPlan(out, outcome)
    expect(landing.exitCode).toBe(0)
    expect(landing.planWritten).toBe(true)
    expect(landing.salvage).toBe(false)
    expect(landing.plan?.planId).toBe(draft.planId) // 未标注 ⇒ planId 原样

    const written = JSON.parse(readFileSync(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.salvage).toBeUndefined()
    const sidecar = JSON.parse(readFileSync(`${out}.harness.json`, "utf-8")) as { planWritten?: boolean; salvage?: boolean }
    expect(sidecar.planWritten).toBe(true)
    expect(sidecar.salvage).toBe(false)
  })

  it("markSalvagePlan：legacy 产物无 sampling 时也标得上（不伪造 temperature）；无既有产物时删除不报错", async () => {
    const bare = makePlan()
    delete (bare as { sampling?: unknown }).sampling
    const marked = markSalvagePlan(bare)
    expect(marked.sampling?.salvage).toBe(true)
    expect(marked.planId).toBe(computePlanId(marked))

    const missing = await removeStalePlanArtifact(tempOut("nothing-here.json"))
    expect(missing).toEqual({ removed: false })
  })
})

/** 失败路径夹具：mock responder 直接抛错 ⇒ outcome.status/terminatedBy = failed */
async function failedOutcome(): Promise<AgentLoopOutcome<GamePlanV1>> {
  return await runAgentLoop<GamePlanV1>({
    label: "reflect",
    system: "SYS",
    initialUser: "USER",
    maxTurns: 3,
    moduleBudget: 12,
    perTurnModuleLimit: 4,
    llm: LLM,
    resolveModules: async () => [],
    check: () => ({ ok: true, issues: [], result: makePlan() }),
    responder: scriptedResponder([() => { throw new Error("simulated LLM failure") }]),
  })
}

/** 轮次耗尽夹具：单轮 maxTurns ⇒ turn_cap_draft（采用该轮通过校验的 draft） */
async function turnCapOutcome(draft: GamePlanV1): Promise<AgentLoopOutcome<GamePlanV1>> {
  return await runAgentLoop<GamePlanV1>({
    label: "reflect",
    system: "SYS",
    initialUser: "USER",
    maxTurns: 1,
    moduleBudget: 12,
    perTurnModuleLimit: 4,
    llm: LLM,
    resolveModules: async () => [],
    check: () => ({ ok: true, issues: [], result: draft }),
    responder: scriptedResponder([JSON.stringify({ action: "draft", plan: { version: "GamePlanV1" } })]),
  })
}

interface LandingSidecar {
  terminatedBy: string
  planWritten?: boolean
  salvage?: boolean
  error?: string
}

describe("落盘闸（reflect 路径；P2-4）", () => {
  it("agentic failed ⇒ 无 plan + 旧产物被清 + exit 1 + sidecar planWritten=false（与 author 同口径）", async () => {
    const out = tempOut("plan.r1.json")
    // 预置上一代/并发进程留在该路径的产物：失败路径必须清掉它
    writeFileSync(out, `${JSON.stringify(makePlan({ author: "stale" }), null, 2)}\n`, "utf-8")

    const outcome = await failedOutcome()
    expect(outcome.status).toBe("failed")

    const landing = await landReflectAgenticPlan(out, { outcome })
    expect(landing.exitCode).toBe(1)
    expect(landing.planWritten).toBe(false)
    expect(landing.salvage).toBe(false)
    expect(landing.removedPaths).toEqual([out])
    expect(landing.written).toEqual([])
    expect(existsSync(out)).toBe(false) // 验收 ①：失败即不落盘

    // sidecar 保留为诊断证据，且必须自证「本 run 没写出过产物」
    const sidecar = JSON.parse(readFileSync(`${out}.harness.json`, "utf-8")) as LandingSidecar
    expect(sidecar.terminatedBy).toBe("failed")
    expect(sidecar.planWritten).toBe(false)
    expect(sidecar.salvage).toBe(false)
    expect(sidecar.error).toContain("simulated LLM failure")
    expect(existsSync(`${out}.transcript.jsonl`)).toBe(true)
  })

  it("agentic turn_cap_draft ⇒ 落盘 + 双点标 salvage + planId 按文件内容重算（afterWrite 仅成功路径）", async () => {
    const out = tempOut("plan.r1.json")
    const draft = makePlan()
    const outcome = await turnCapOutcome(draft)
    expect(outcome.status).toBe("turn_cap_draft")

    let afterWriteCalled = false
    const landing = await landReflectAgenticPlan(out, {
      outcome,
      revised: outcome.result,
      afterWrite: async () => {
        afterWriteCalled = true
        writeFileSync(`${out}.reflection.json`, "{}\n", "utf-8")
      },
    })
    expect(landing.exitCode).toBe(1)
    expect(landing.planWritten).toBe(true)
    expect(landing.salvage).toBe(true)
    expect(landing.admissible).toBe(false)
    expect(afterWriteCalled).toBe(false)

    const written = JSON.parse(readFileSync(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.salvage).toBe(true)
    // 2026-09-20 H12：sampling 退出内容寻址 ⇒ 标注前后 planId 相同（见上一条用例说明）
    expect(written.planId).toBe(computePlanId(written))
    expect(written.planId).toBe(draft.planId)
    // turn-cap 只能诊断：afterWrite（reflect.reflection.json / portfolio manifest 推进）
    // 只在 admissible 时执行，故本形态下该旁档**必须缺席**（与上面 afterWriteCalled=false 同判据）。
    expect(existsSync(`${out}.reflection.json`)).toBe(false)

    const sidecar = JSON.parse(readFileSync(`${out}.harness.json`, "utf-8")) as LandingSidecar
    expect(sidecar.terminatedBy).toBe("turn_cap_draft")
    expect(sidecar.planWritten).toBe(true)
    expect(sidecar.salvage).toBe(true)
  })

  it("patch 兜底：outcome.status=failed 但 stats.terminatedBy 被重设为 turn_cap_draft ⇒ 照常落盘并标 salvage", async () => {
    const out = tempOut("plan.r1.json")
    writeFileSync(out, `${JSON.stringify(makePlan({ author: "stale" }), null, 2)}\n`, "utf-8")

    const outcome = await failedOutcome()
    expect(outcome.status).toBe("failed")
    // ← run-plan-reflect 的 --patch 兜底：循环之后合成产物并重设 stats.terminatedBy
    //（outcome.status 仍是循环返回的 "failed"，这正是本条测试的判据点）
    outcome.stats.terminatedBy = "turn_cap_draft"
    outcome.stats.adoptedDraftTurn = outcome.stats.turns
    const synthesized = makePlan({ author: "synthesized" })

    const landing = await landReflectAgenticPlan(out, { outcome, revised: synthesized })
    expect(outcome.status).toBe("failed") // 循环返回的状态不变（判据必须取 stats.terminatedBy）
    expect(landing.planWritten).toBe(true)
    expect(landing.salvage).toBe(true)
    expect(landing.removedPaths).toEqual([]) // 落盘 ⇒ 不清理

    const written = JSON.parse(readFileSync(out, "utf-8")) as GamePlanV1
    expect(written.author).toBe("synthesized")
    expect(written.sampling?.salvage).toBe(true)
    // 2026-09-20 H12：sampling 退出内容寻址 ⇒ 标注前后 planId 相同（行为内容没变）
    expect(written.planId).toBe(computePlanId(written))
    expect(written.planId).toBe(synthesized.planId)
    const sidecar = JSON.parse(readFileSync(`${out}.harness.json`, "utf-8")) as LandingSidecar
    expect(sidecar.terminatedBy).toBe("turn_cap_draft")
    expect(sidecar.salvage).toBe(true)
  })

  it("failed 语义优先于产物可用性：terminatedBy=failed 时即便递了树也不落盘（旧产物照清）", async () => {
    const out = tempOut("plan.r1.json")
    writeFileSync(out, `${JSON.stringify(makePlan({ author: "stale" }), null, 2)}\n`, "utf-8")
    const outcome = await failedOutcome()

    const landing = await landReflectAgenticPlan(out, { outcome, revised: makePlan({ author: "should-not-land" }) })
    expect(landing.planWritten).toBe(false)
    expect(landing.exitCode).toBe(1)
    expect(existsSync(out)).toBe(false)
  })

  it("salvageLandingRequested：仅 turn_cap_draft 触发（final / failed 均否）", () => {
    expect(salvageLandingRequested("turn_cap_draft")).toBe(true)
    expect(salvageLandingRequested("final")).toBe(false)
    expect(salvageLandingRequested("failed")).toBe(false)
  })

  it("目录多产物（portfolio 形态）：failed ⇒ 逐产物清理 + isInput 跳过并回报；salvage ⇒ 逐产物标注", async () => {
    const dir = tempDir()
    const general = join(dir, "plans/general.r2.json")
    const single = join(dir, "plans/single.hongniu.r2.json")
    const inputPlan = join(dir, "plans/general.r1.json") // manifest 引用的输入（原位重跑同 tag 时与产物重合）
    mkdirSync(dirname(general), { recursive: true })
    writeFileSync(general, `${JSON.stringify(makePlan({ author: "stale-general" }), null, 2)}\n`, "utf-8")
    writeFileSync(single, `${JSON.stringify(makePlan({ author: "stale-single" }), null, 2)}\n`, "utf-8")
    writeFileSync(inputPlan, `${JSON.stringify(makePlan({ author: "input" }), null, 2)}\n`, "utf-8")

    // 验收 ⑥a：失败 ⇒ 本次本会写出的产物清掉；输入路径跳过（删它会让 manifest 悬空）
    const failed = await landPlanArtifacts({
      products: [{ path: general }, { path: single }, { path: inputPlan, isInput: true }],
      salvage: false,
    })
    expect(failed.planWritten).toBe(false)
    expect(failed.exitCode).toBe(1)
    expect(failed.removedPaths).toEqual([general, single])
    expect(failed.keptInputPaths).toEqual([inputPlan])
    expect(existsSync(general)).toBe(false)
    expect(existsSync(single)).toBe(false)
    expect(existsSync(inputPlan)).toBe(true)
    expect(JSON.parse(readFileSync(inputPlan, "utf-8")).author).toBe("input")

    // 验收 ⑥b：turn_cap_draft 兜底 ⇒ 逐产物标 salvage + 逐产物 planId 重算
    const marked = await landPlanArtifacts({
      products: [{ path: general, plan: makePlan({ author: "general" }) }, { path: single, plan: makePlan({ author: "single" }) }],
      salvage: true,
    })
    expect(marked.planWritten).toBe(true)
    expect(marked.salvage).toBe(true)
    for (const p of [general, single]) {
      const plan = JSON.parse(readFileSync(p, "utf-8")) as GamePlanV1
      expect(plan.sampling?.salvage).toBe(true)
      expect(plan.planId).toBe(computePlanId(plan))
    }
  })
})

describe("放行留痕 adoptionNote（L1-4 强度闸；增量可选键）", () => {
  it("给 note ⇒ 落 `sampling.adoptionNote` 且 planId 不变（sampling 不进内容寻址）；结果回引该键", async () => {
    const out = tempOut("plan.json")
    const plan = makePlan()
    const note = "inconclusive-adopted-without-strength-evidence (strength-gate: d0:inconclusive(n=20))"
    const result = await landPlanArtifacts({ products: [{ path: out, plan }], salvage: false, adoptionNote: note })
    expect(result.planWritten).toBe(true)
    expect(result.adoptionNote).toBe(note)
    const written = JSON.parse(readFileSync(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.adoptionNote).toBe(note)
    // 行为内容不动：机体逐字段等于原树（只多 sampling 一个键）+ planId 不变
    expect(written.planId).toBe(plan.planId)
    expect(written.planId).toBe(computePlanId(written))
    expect({ ...written, sampling: undefined }).toEqual({ ...plan, sampling: undefined })
  })

  it("不给 note（缺省 / off 臂）⇒ 产物无该键且逐字节不变（旧产物形态）", async () => {
    const out = tempOut("plan.json")
    const plan = makePlan()
    const result = await landPlanArtifacts({ products: [{ path: out, plan }], salvage: false })
    expect(result.adoptionNote).toBeUndefined()
    expect(readFileSync(out, "utf-8")).toBe(`${JSON.stringify(plan, null, 2)}\n`)
    expect((JSON.parse(readFileSync(out, "utf-8")) as GamePlanV1).sampling?.adoptionNote).toBeUndefined()
  })

  it("与 salvage 叠加：两个 provenance 键同时落、planId 仍按行为内容（= 原树）", async () => {
    const out = tempOut("plan.json")
    const plan = makePlan()
    const result = await landPlanArtifacts({
      products: [{ path: out, plan }],
      salvage: true,
      adoptionNote: "inconclusive-adopted-without-strength-evidence (strength-gate: g:inconclusive(n=20))",
    })
    expect(result.salvage).toBe(true)
    const written = JSON.parse(readFileSync(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.salvage).toBe(true)
    expect(written.sampling?.adoptionNote).toContain("strength-gate")
    expect(written.planId).toBe(computePlanId(written))
    expect(written.planId).toBe(plan.planId)
  })

  it("失败路径（无产物）⇒ 不落任何键（note 只在真写出时生效）", async () => {
    const out = tempOut("plan.json")
    const result = await landPlanArtifacts({ products: [{ path: out }], salvage: false, adoptionNote: "x" })
    expect(result.planWritten).toBe(false)
    expect(result.adoptionNote).toBeUndefined()
    expect(existsSync(out)).toBe(false)
  })

  it("markAdoptionNotePlan：纯函数标注（不改机体、重算后 planId 恒等）", () => {
    const plan = makePlan()
    const marked = markAdoptionNotePlan(plan, "note-1")
    expect(marked.sampling?.adoptionNote).toBe("note-1")
    expect(marked.planId).toBe(plan.planId)
    expect({ ...marked, sampling: undefined }).toEqual({ ...plan, sampling: undefined })
  })
})

describe("思维链另行落档（writeHarnessSidecars；2026-09-21，不影响当前管线）", () => {
  it("reasoning 键剥除后 transcript 逐字节不变；有思维链 ⇒ 另写 .reasoning.jsonl", async () => {
    const out = tempOut("plan.json")
    const thinking = "…reasoning: 若第 2 回合不调骰而直接开战技，则骰子刚好够…"
    const stats = { label: "t", model: "m", turns: 2, terminatedBy: "final", moduleRequests: { total: 0, perKind: {}, log: [] } } as never
    const t0 = { turn: 0, raw: "{\"command\":\"final\"}", command: "final", feedback: "(final passed validation)", latencyMs: 100 }
    const t1 = { turn: 1, raw: "…", command: "final", feedback: "(final passed validation)", latencyMs: 200, finishReason: "stop", reasoning: thinking }
    await writeHarnessSidecars(out, { stats, turns: [t0, t1] })
    // transcript：剥除 reasoning 后与「该键不存在」逐字节一致
    const { reasoning: _r, ...t1Stripped } = t1
    expect(readFileSync(`${out}.transcript.jsonl`, "utf-8")).toBe(`${JSON.stringify(t0)}\n${JSON.stringify(t1Stripped)}\n`)
    // reasoning 旁档：只有带思维链的行；剥掉 raw/feedback，留元数据 + 全文
    const lines = readFileSync(`${out}.reasoning.jsonl`, "utf-8").trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(1)
    expect(lines[0].turn).toBe(1)
    expect(lines[0].reasoning).toBe(thinking)
    expect(lines[0].reasoningChars).toBe(thinking.length)
    expect(lines[0].raw).toBeUndefined()
    expect(lines[0].feedback).toBeUndefined()
    expect(lines[0].finishReason).toBe("stop")
  })

  it("无思维链 ⇒ 不写 .reasoning.jsonl（不留空文件），transcript 原样", async () => {
    const out = tempOut("plan.json")
    const stats = { label: "t", model: "m", turns: 1, terminatedBy: "final", moduleRequests: { total: 0, perKind: {}, log: [] } } as never
    const t0 = { turn: 0, raw: "…", command: "final", feedback: "(final passed validation)", latencyMs: 100 }
    await writeHarnessSidecars(out, { stats, turns: [t0] })
    expect(readFileSync(`${out}.transcript.jsonl`, "utf-8")).toBe(`${JSON.stringify(t0)}\n`)
    expect(existsSync(`${out}.reasoning.jsonl`)).toBe(false)
  })
})
