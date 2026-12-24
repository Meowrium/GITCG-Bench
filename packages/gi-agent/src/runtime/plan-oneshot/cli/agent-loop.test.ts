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
 * agent-loop 有界循环驱动器测试：mock responder 全离线覆盖
 * 模块请求/草稿校验/定稿/轮次耗尽回退/协议错误/预算闸/效率统计。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { artifactMeshCounters, countZeroChainPlans, formatJsonParseFailureHint, recountArtifactCounters, runAgentLoop, artifactPlansOf, chainFlagKeyOfRuleRef, classifyIssueText, verdictRuleRefWarnings } from "./agent-loop.js"
import { createModuleResolver } from "./modules.js"
import { writeHarnessSidecars } from "./plan-landing.js"
import type { AgentLoopLlmOptions, HarnessChatMessage, ModuleRequest, PayloadCheck, ServedModule } from "./agent-loop.js"
import type { DecisionRuleV1, GamePlanV1 } from "../game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "../game-plan-v2.js"
import { repairBareFinalCommand } from "./llm.js"

const LLM: AgentLoopLlmOptions = { maxTokens: 4096, temperature: 0.2, seed: 100, thinking: false, stream: false }

interface Fixture {
  calls: Array<{ messages: HarnessChatMessage[]; seed?: number }>
}

function makeResponder(script: Array<string | { content?: string; reasoningContent?: string }>, fixture?: Fixture) {
  let i = 0
  return async (messages: HarnessChatMessage[], llm: AgentLoopLlmOptions & { seed?: number }) => {
    fixture?.calls.push({ messages: messages.map((m) => ({ ...m })), seed: llm.seed })
    const step = script[Math.min(i, script.length - 1)]
    i++
    const usage = { prompt_tokens: 10 * i, completion_tokens: i }
    if (typeof step === "string") return { content: step, usage }
    return { content: step.content ?? "", reasoningContent: step.reasoningContent, usage }
  }
}

function makeResolver(served: string[] = []): (reqs: ModuleRequest[]) => Promise<ServedModule[]> {
  return async (reqs) => reqs.map((r) => {
    served.push(r.kind)
    return { key: r.id !== undefined ? `${r.kind}:${r.id}` : r.kind, content: `CONTENT(${r.kind})` }
  })
}

/** 简易校验：payload.good === true 时通过 */
function check(_action: "draft" | "final", payload: unknown): PayloadCheck<{ good: boolean }> {
  const p = payload as { good?: boolean }
  if (p && p.good === true) return { ok: true, issues: [], result: { good: true }, statsNote: "good=true" }
  return { ok: false, issues: ["payload.good 必须为 true"] }
}

const BASE = {
  label: "author" as const,
  system: "SYS",
  initialUser: "USER",
  moduleBudget: 12,
  perTurnModuleLimit: 4,
  llm: LLM,
  check,
}

describe("runAgentLoop", () => {
  it("模块请求 → draft 失败 → draft 通过 → final 定稿 全流程", async () => {
    const served: string[] = []
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 8,
      resolveModules: makeResolver(served),
      responder: makeResponder([
        JSON.stringify({ action: "request_modules", requests: [{ kind: "card_detail", id: 1 }, { kind: "field_reference" }], reason: "核实数值" }),
        JSON.stringify({ action: "draft", plan: { good: false } }),
        JSON.stringify({ action: "draft", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.result).toEqual({ good: true })
    const s = outcome.stats
    expect(s.turns).toBe(4)
    expect(s.moduleRequests.total).toBe(2)
    expect(s.moduleRequests.perKind).toEqual({ card_detail: 1, field_reference: 1 })
    expect(s.moduleRequests.log[0]).toMatchObject({ turn: 1, kind: "card_detail", id: 1, reason: "核实数值" })
    expect(s.drafts).toBe(2)
    expect(s.finalAttempts).toBe(1)
    expect(s.protocolErrors).toBe(0)
    expect(s.tokens.available).toBe(true)
    expect(s.tokens.prompt).toBe(10 + 20 + 30 + 40)
    // 该 fixture 的 usage 不带 prompt_tokens_details ⇒ cached 保持 null，不写 0
    expect(s.tokens.cached).toBe(null)
    expect(s.terminatedBy).toBe("final")
    // 模块内容确实回注进对话
    const moduleMsg = fixture.calls[1].messages.at(-1)
    expect(moduleMsg?.role).toBe("user")
    expect(moduleMsg?.content).toContain("card_detail:1")
    expect(moduleMsg?.content).toContain("CONTENT(field_reference)")
    // 逐轮 seed = base + turnIndex
    expect(fixture.calls.map((c) => c.seed)).toEqual([100, 101, 102, 103])
  })

  it("reflect 显示逐轮预算并禁止最后一轮 request_modules", async () => {
    const served: string[] = []
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      label: "reflect",
      maxTurns: 2,
      showTurnBudget: true,
      disallowFinalTurnModuleRequests: true,
      resolveModules: makeResolver(served),
      responder: makeResponder([
        JSON.stringify({ action: "request_modules", requests: [{ kind: "card_detail" }] }),
        JSON.stringify({ action: "request_modules", requests: [{ kind: "field_reference" }] }),
      ], fixture),
    })
    expect(fixture.calls[0]?.messages[1]?.content).toContain("Turn budget: this is turn 1/2")
    expect(fixture.calls[1]?.messages.at(-1)?.content).toContain("1 turns remain")
    expect(outcome.turns[1]?.feedback).toContain("request_modules is disabled on the final turn")
    expect(outcome.turns[1]?.feedback).toContain("0 turns remain")
    expect(served).toEqual(["card_detail"])
    expect(outcome.stats.protocolErrors).toBe(0)
  })

  it("closingNudge：缺省不追加；提供回调时只在回调返回文本时追加（轮次/裁决不变）", async () => {
    const script = [
      JSON.stringify({ action: "draft", plan: { good: true } }),
      JSON.stringify({ action: "final", plan: { good: true } }),
    ]
    const legacy = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      showTurnBudget: true,
      resolveModules: makeResolver(),
      responder: makeResponder(script),
    })
    expect(legacy.status).toBe("final")
    expect(legacy.turns[0]?.feedback ?? "").not.toContain("BARE FINAL NUDGE")

    const nudged = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      showTurnBudget: true,
      resolveModules: makeResolver(),
      closingNudge: ({ remaining }) => (remaining <= 2 ? "BARE FINAL NUDGE" : null),
      responder: makeResponder(script),
    })
    // 第 1 轮 turn 1/3 → remaining=2 ⇒ 追加；与 Turn budget 行共存
    expect(nudged.turns[0]?.feedback ?? "").toContain("BARE FINAL NUDGE")
    expect(nudged.turns[0]?.feedback ?? "").toContain("Turn budget: this is turn 1/3")
    expect(nudged.status).toBe("final")
    expect(nudged.stats.finalAttempts).toBe(1)
  })

  it("author 缺省保持旧提示与最后一轮模块请求行为", async () => {
    const served: string[] = []
    const fixture: Fixture = { calls: [] }
    await runAgentLoop({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(served),
      responder: makeResponder([
        JSON.stringify({ action: "request_modules", requests: [{ kind: "fewshot_plan" }] }),
      ], fixture),
    })
    expect(fixture.calls[0]?.messages[1]?.content).toBe("USER")
    expect(served).toEqual(["fewshot_plan"])
  })

  it("fewshot_plan 同牌组：拒送原因进本轮 feedback，并随 transcript 落盘留痕", async () => {
    // 真实红牛：fewshot 示例计划自己的牌组 ⇒ 模块层拒送（正文不进对话）
    const HONGNIU = "ApDg6RkOAqCw6ogPCECA9J0PCWDQ/cIPDNEgAsYQDKFgC8kQDLGQDtEQDeEQD9sQDvAA"
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: createModuleResolver("author", { ownDeckCodes: [HONGNIU] }),
      responder: makeResponder([
        JSON.stringify({ action: "request_modules", requests: [{ kind: "fewshot_plan" }] }),
        JSON.stringify({ action: "draft", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    const feedback = outcome.turns[0]?.feedback ?? ""
    expect(feedback).toContain("## fewshot_plan")
    expect(feedback).toContain("fewshot_plan withheld")
    expect(feedback).toContain(HONGNIU)
    // 无例文/计划泄漏：示例 JSON 一行都没进 feedback
    expect(feedback).not.toContain('```json')
    expect(feedback).not.toContain('"version": "GamePlanV1"')
    // transcript.jsonl 里同样留痕（feedback 是 TurnRecord 的字段，sidecar 原样序列化）
    const dir = await mkdtemp(join(tmpdir(), "dsh-fewshot-trace-"))
    try {
      const out = join(dir, "plan.json")
      await writeHarnessSidecars(out, outcome)
      const transcript = readFileSync(`${out}.transcript.jsonl`, "utf-8")
      expect(transcript).toContain("fewshot_plan withheld")
      expect(transcript).not.toContain('\\"version\\": \\"GamePlanV1\\"')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("轮次耗尽回退到最近通过校验的 draft", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { good: true } }),
        JSON.stringify({ action: "request_modules", requests: [{ kind: "fewshot_plan" }] }),
        JSON.stringify({ action: "draft", plan: { good: false } }),
      ]),
    })
    expect(outcome.status).toBe("turn_cap_draft")
    expect(outcome.result).toEqual({ good: true })
    expect(outcome.stats.adoptedDraftTurn).toBe(1)
  })

  it("协议错误：非 JSON / 未知 action / 缺载荷，计入 protocolErrors 且继续", async () => {
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 5,
      resolveModules: makeResolver(),
      responder: makeResponder([
        "这不是 JSON",
        JSON.stringify({ action: "fly_to_moon" }),
        JSON.stringify({ action: "draft" }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.protocolErrors).toBe(3)
    // 协议错误反馈含命令格式提示
    const feedback = fixture.calls[1].messages.at(-1)?.content ?? ""
    expect(feedback).toContain("Protocol error")
  })

  it("单轮模块数上限与全程预算闸", async () => {
    const served: string[] = []
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 4,
      moduleBudget: 2,
      perTurnModuleLimit: 3,
      resolveModules: makeResolver(served),
      responder: makeResponder([
        // 请求 4 个 → 单轮限 3
        JSON.stringify({ action: "request_modules", requests: [{ kind: "a" }, { kind: "b" }, { kind: "c" }, { kind: "d" }] }),
        // 预算只剩 0（上轮已送达 3 > 预算 2？——不：预算闸先切到 2）→ 本轮应 0 个
        JSON.stringify({ action: "request_modules", requests: [{ kind: "e" }] }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ], fixture),
    })
    expect(outcome.status).toBe("final")
    // 预算 2：第一轮请求 4 个先按单轮限 3 截断、再按预算 2 截断 → 送达 2；第二轮预算已尽 → 0
    expect(served).toEqual(["a", "b"])
    const firstFeedback = fixture.calls[1].messages.at(-1)?.content ?? ""
    expect(firstFeedback).toContain("2/2")
    const secondFeedback = fixture.calls[2].messages.at(-1)?.content ?? ""
    expect(secondFeedback).toContain("budget")
  })

  it("轮次耗尽且无任何通过校验的 draft → failed", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder(["garbage", JSON.stringify({ action: "draft", plan: { good: false } })]),
    })
    expect(outcome.status).toBe("failed")
    expect(outcome.result).toBeUndefined()
    expect(outcome.stats.error).toContain("轮次耗尽")
  })

  it("responder 抛错 → failed 且带错误说明", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      responder: async () => { throw new Error("网关 502") },
    })
    expect(outcome.status).toBe("failed")
    expect(outcome.stats.error).toContain("网关 502")
    expect(outcome.stats.turns).toBe(1)
  })

  it("reasoning_content 兜底：content 为空时从 reasoning 提取命令", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: async () => ({
        content: "",
        reasoningContent: `推理过程……\n\`\`\`json\n${JSON.stringify({ action: "final", plan: { good: true } })}\n\`\`\``,
      }),
    })
    expect(outcome.status).toBe("final")
  })

  // ── patch 命令 + 协议错误抢救 + finalGate（2026-08-29 patch 修订模式）──

  function patchCheck(state: { patches: string[] }) {
    return (_action: "draft" | "final", payload: unknown): PayloadCheck<{ good: boolean }> => {
      if (payload === null) {
        // patch 模式裸 final：以累计 patch 为产出
        if (state.patches.length === 0) return { ok: false, issues: ["无累计 patch"] }
        return { ok: true, issues: [], result: { good: true } }
      }
      const p = payload as { good?: boolean }
      if (p && p.good === true) return { ok: true, issues: [], result: { good: true } }
      return { ok: false, issues: ["payload.good 必须为 true"] }
    }
  }

  it("patch 命令：合并成功/被拒绝/裸 final 定稿", async () => {
    const state = { patches: [] as string[] }
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 4,
      resolveModules: makeResolver(),
      check: patchCheck(state),
      applyPatch: async (cmd) => {
        const ops = cmd.ops as Array<{ op: string; ruleRef?: string }>
        if (ops.some((o) => o.ruleRef === "global:999")) {
          return { ok: false, issues: ["ruleRef global:999 在当前树中不存在"] }
        }
        state.patches.push(...ops.map((o) => o.op))
        return { ok: true, issues: [], statsNote: "已合并" }
      },
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:5", when: [], reason: "r" }] }),
        JSON.stringify({ action: "patch", ops: [{ op: "remove", ruleRef: "global:999", reason: "r" }] }),
        JSON.stringify({ action: "final" }),
      ], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.result).toEqual({ good: true })
    const s = outcome.stats
    expect(s.patches).toBe(1)
    expect(state.patches).toEqual(["revise"])
    expect(s.finalAttempts).toBe(1)
    // 被拒绝的 patch 反馈含问题列表与"未做部分应用"
    const rejectedFeedback = fixture.calls[2].messages.at(-1)?.content ?? ""
    expect(rejectedFeedback).toContain("global:999")
    expect(rejectedFeedback).toContain("nothing was partially applied")
    // 裸 final 的反馈为通过
    expect(outcome.turns[2].feedback).toContain("(final passed validation)")
  })

  it("patch 未启用时输出协议错误", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }] }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.protocolErrors).toBe(1)
  })

  // ── switch_route 命令（reflect 换轴，2026-09-08 单元级嫁接）──

  it("switch_route：嫁接成功计数 routeSwitches，被拒计 patchRejected 并留档 stage=patch", async () => {
    const state = { routes: [] as string[] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      applySwitchRoute: async (cmd) => {
        if (cmd.candidateIndex === 9) return { ok: false, issues: ["候选 9 不存在（可选 0/1/2）"] }
        state.routes.push(...(cmd.units as string[]))
        return { ok: true, issues: [], statsNote: "已嫁接 opening" }
      },
      responder: makeResponder([
        JSON.stringify({ action: "switch_route", candidateIndex: 1, units: ["opening"], reason: "路线更贴锚点", falsifiableClaim: "换开局后 fallback 率下降" }),
        JSON.stringify({ action: "switch_route", candidateIndex: 9, units: ["rules"], reason: "r", falsifiableClaim: "c" }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    expect(s.routeSwitches).toBe(1)
    expect(s.patches).toBe(0)
    expect(state.routes).toEqual(["opening"])
    expect(outcome.turns[0].feedback).toContain("switch_route grafted")
    expect(outcome.turns[1].feedback).toContain("候选 9 不存在")
    expect(s.issueHistogram.patchRejected).toBe(1)
    expect(s.rejected[0]).toMatchObject({ stage: "patch", round: 2, reasonCode: "patchRejected" })
    expect(s.counters.droppedAttempts).toBe(1)
  })

  it("switch_route 未启用时输出协议错误", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder([
        JSON.stringify({ action: "switch_route", candidateIndex: 0, units: ["opening"], reason: "r", falsifiableClaim: "c" }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.protocolErrors).toBe(1)
    expect(outcome.turns[0].feedback).toContain("switch_route is not enabled")
  })

  it("switch_route 启用时协议错误提示列出该命令", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      applySwitchRoute: async () => ({ ok: true, issues: [] }),
      responder: makeResponder(["garbage", JSON.stringify({ action: "final", plan: { good: true } })]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.turns[0].feedback).toContain("switch_route")
  })

  it("salvage：漏 action 的 switch_route（顶层 candidateIndex + units）→ 按 switch_route 受理", async () => {
    const state = { routes: [] as string[] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      applySwitchRoute: async (cmd) => {
        state.routes.push(...(cmd.units as string[]))
        return { ok: true, issues: [] }
      },
      responder: makeResponder([
        JSON.stringify({ candidateIndex: 2, units: ["fallback"], reason: "r", falsifiableClaim: "c" }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.salvaged).toBe(1)
    expect(state.routes).toEqual(["fallback"])
  })

  it("salvage：漏写 action 包装但带 result 键 → 按 draft 受理", async () => {
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      responder: makeResponder([
        // r2 实测形态：完整 ReflectPlanResultV1 直接输出，无 action
        JSON.stringify({ result: { revisedPlan: { good: true } } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ], fixture),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    expect(s.salvaged).toBe(1)
    // B5（2026-11-09）：protocolErrors 只记"解析失败且未抢救"，salvage 不再混计进来
    // （旧口径此处同时 +1；跨断点复原旧值 = protocolErrors + salvaged）。
    expect(s.protocolErrors).toBe(0)
    expect(s.drafts).toBe(1)
    // 抢救提示回注进对话
    expect(fixture.calls[1].messages.at(-1)?.content).toContain("auto-salvaged")
  })

  it("B5 计数拆分：未抢救的解析失败只进 protocolErrors，抢救成功只进 salvaged", async () => {
    // 同一 run 里两件事各发生一次：① 纯散文（无法抢救）⇒ protocolErrors++；
    // ② 漏 action 但带完整 result（可抢救）⇒ salvaged++ 且 protocolErrors 不变。
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 4,
      resolveModules: makeResolver(),
      responder: makeResponder([
        "this is not JSON at all, just prose",
        JSON.stringify({ result: { revisedPlan: { good: true } } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    expect(s.protocolErrors).toBe(1)
    expect(s.salvaged).toBe(1)
    // 三项之和不再等于旧口径的单值：旧 sidecar 的 protocolErrors = 现在的两项之和
    expect(s.protocolErrors + s.salvaged).toBe(2)
  })

  it("salvage：漏 action 的 patch（顶层 ops 数组）→ 按 patch 受理", async () => {
    const state = { patches: [] as string[] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      check: patchCheck(state),
      applyPatch: async (cmd) => {
        state.patches.push("ok")
        return { ok: true, issues: [], statsNote: "已合并" }
      },
      responder: makeResponder([
        JSON.stringify({ ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }] }),
        JSON.stringify({ action: "final" }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.salvaged).toBe(1)
    expect(state.patches).toEqual(["ok"])
  })

  it("draft/final 的产物放 result 键同样受理且载荷原样透传（roundT1 回归）", async () => {
    const seen: unknown[] = []
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      check: (_action, payload) => {
        seen.push(payload)
        const p = payload as { revisedPlan?: { good?: boolean } }
        if (p?.revisedPlan?.good === true) return { ok: true, issues: [], result: { good: true } }
        return { ok: false, issues: ["payload.revisedPlan.good 必须为 true"] }
      },
      responder: makeResponder([
        // roundT1 实测形态：{"action":"final","result":{...ReflectPlanResultV1...}}
        JSON.stringify({ action: "draft", result: { version: "ReflectPlanResultV1", revisedPlan: { good: false }, revisedPredictions: { confidence: 0.3 } } }),
        JSON.stringify({ action: "final", result: { version: "ReflectPlanResultV1", revisedPlan: { good: true }, revisedPredictions: { confidence: 0.5 } } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.protocolErrors).toBe(0)
    // result 键载荷（含内嵌 revisedPredictions）原样送达 check
    expect((seen[0] as { revisedPredictions?: { confidence?: number } }).revisedPredictions?.confidence).toBe(0.3)
    expect((seen[1] as { revisedPredictions?: { confidence?: number } }).revisedPredictions?.confidence).toBe(0.5)
  })

  it("协议错误提示注明 result 键可用", async () => {
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder(["garbage", JSON.stringify({ action: "final", plan: { good: true } })], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(fixture.calls[1].messages.at(-1)?.content).toContain(`"result" key`)
  })

  it("finalGate：未通过打回（最多 2 次），第 3 次 final 强制放行", async () => {
    let gateCalls = 0
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 6,
      resolveModules: makeResolver(),
      finalGate: async () => {
        gateCalls++
        return gateCalls <= 2
          ? { passed: false, report: "合并计划与原计划一致——无修订" }
          : { passed: true, report: "ok" }
      },
      responder: makeResponder([
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(gateCalls).toBe(2)
    expect(outcome.stats.gatedFinals).toBe(2)
    expect(outcome.stats.finalAttempts).toBe(3)
  })

  it("finalGate：无 redirectMessage 时旧版打回文案逐字节不变", async () => {
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      finalGate: async () => ({ passed: false, report: "合并计划与原计划一致——无修订" }),
      responder: makeResponder([
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ], fixture),
    })
    expect(outcome.status).toBe("final")
    const feedback = fixture.calls[1]!.messages.at(-1)?.content ?? ""
    expect(feedback).toContain(
      "final passed validation but failed the closing check (attempt 1; the 3rd final is force-accepted):\n"
      + "合并计划与原计划一致——无修订\n"
      + "Confirm it is correct and final again (forced acceptance), or keep revising (2 turns left).",
    )
  })

  it("finalGate redirectMessage：首次 final 退回、不套 forced-acceptance 文案；受理的 telemetry 查询买 +1 轮后二次 final 放行", async () => {
    let gateCalls = 0
    let redirects = 0
    let telemetryAccepted = 0
    const positions: Array<{ turn: number; remaining: number } | undefined> = []
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      label: "reflect",
      maxTurns: 4,
      resolveModules: makeResolver(),
      applySandbox: async (payload: unknown) => {
        const tool = (payload as { tool?: string }).tool
        if (tool === "query_temporal_aliasing") {
          telemetryAccepted += 1
          return { ok: true, feedback: "telemetry reading", pool: "telemetry" as const }
        }
        return { ok: false, feedback: "not a rule tool", pool: "rule" as const }
      },
      sandboxCorrection: { max: 0, telemetryMax: 2 },
      finalGate: async (_result, pos) => {
        gateCalls++
        positions.push(pos)
        if (redirects === 0 && telemetryAccepted === 0 && (pos?.remaining ?? 0) >= 1) {
          redirects += 1
          return {
            passed: false,
            report: "telemetry query required once before finalizing (telemetryCallsUsed=0)",
            redirectMessage: "REDIRECT: run a query first",
          }
        }
        return { passed: true, report: "ok" }
      },
      responder: makeResponder([
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "sandbox", tool: "query_temporal_aliasing" }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(gateCalls).toBe(2)
    expect(redirects).toBe(1)
    expect(outcome.stats.turns).toBe(3)
    expect(outcome.stats.finalAttempts).toBe(2)
    expect(outcome.stats.gatedFinals).toBe(1)
    expect(outcome.stats.sandbox?.telemetryCorGranted).toBe(1)
    expect(positions[0]).toEqual({ turn: 1, remaining: 3 })
    const redirectFeedback = fixture.calls[1]!.messages.at(-1)?.content ?? ""
    expect(redirectFeedback).toContain("REDIRECT: run a query first")
    expect(redirectFeedback).not.toContain("Confirm it is correct and final again (forced acceptance)")
    expect(redirectFeedback).not.toContain("final passed validation but failed the closing check")
    // 查询受理后的第二个 final 直接通过，不再退回
    const secondFinalFeedback = fixture.calls[2]!.messages.at(-1)?.content ?? ""
    expect(secondFinalFeedback).toContain("telemetry reading")
    expect(secondFinalFeedback).not.toContain("REDIRECT: run a query first")
  })

  it("finalGate redirectMessage：remaining === 0 时回调拿到位置但仍不拦截（放行）", async () => {
    let gateCalls = 0
    const positions: Array<{ turn: number; remaining: number } | undefined> = []
    const outcome = await runAgentLoop({
      ...BASE,
      label: "reflect",
      maxTurns: 1,
      resolveModules: makeResolver(),
      finalGate: async (_result, pos) => {
        gateCalls++
        positions.push(pos)
        // 模拟 reflect 的 require-query 条件：remaining >= 1 才退回
        if ((pos?.remaining ?? 0) >= 1) {
          return { passed: false, report: "would redirect", redirectMessage: "REDIRECT" }
        }
        return { passed: true, report: "ok" }
      },
      responder: makeResponder([JSON.stringify({ action: "final", plan: { good: true } })]),
    })
    expect(outcome.status).toBe("final")
    expect(gateCalls).toBe(1)
    expect(positions[0]).toEqual({ turn: 1, remaining: 0 })
    expect(outcome.stats.gatedFinals).toBe(0)
  })

  it("content 为空但思考链含完整命令 JSON：提取为输出并执行（salvaged 计数）", async () => {
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      responder: makeResponder([
        { content: "", reasoningContent: '先内部推演…\n{"action":"request_modules","requests":[{"kind":"card_detail","id":1}]}' },
        JSON.stringify({ action: "final", plan: { good: true } }),
      ], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.result).toEqual({ good: true })
    expect(outcome.stats.reasoningOnly).toEqual({ total: 1, salvaged: 1, failed: 0 })
    // 第二轮调用时，历史里的 assistant 消息应为提取出的 JSON（而非思考全文），不污染上下文
    const secondCall = fixture.calls[1]?.messages ?? []
    const firstAssistant = secondCall.find((m) => m.role === "assistant")
    expect(firstAssistant?.content).toContain('"action":"request_modules"')
    expect(firstAssistant?.content).not.toContain("先内部推演")
  })

  it("content 为空且思考链无有效 JSON：空响应独立计数，不记 JSON 协议错误", async () => {
    const fixture0: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder([
        { content: "", reasoningContent: "纯散文思考,没有任何 JSON 对象或代码块" },
        JSON.stringify({ action: "final", plan: { good: true } }),
      ], fixture0),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.reasoningOnly).toEqual({ total: 1, salvaged: 0, failed: 1 })
    expect(outcome.stats.protocolErrors).toBe(0)
    expect(outcome.stats.responseEvents.emptyResponses).toBe(1)
    expect(outcome.stats.responseEvents.jsonParseFailures).toBe(0)
    // 第二轮调用时，历史里的 assistant 消息是标记文本而非思考全文（不污染上下文）
    const secondCall = fixture0.calls[1]?.messages ?? []
    const firstAssistant = secondCall.find((m) => m.role === "assistant")
    expect(firstAssistant?.content).toContain("[reasoning-only output")
    expect(firstAssistant?.content.length).toBeLessThan(200)
  })

  // ── WP2 P0-4：issue 直方图 + 被拒留档 + counters ──

  it("P0-4：draft 校验未通过的 issues 机械分类进 issueHistogram，rejected 留档（主导类别 + detail ≤200 字），counters 计数", async () => {
    const longIssue = `format 类超长问题：${"x".repeat(300)}`
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 4,
      resolveModules: makeResolver(),
      check: (_action, payload) => {
        const p = payload as { good?: boolean }
        if (p && p.good === true) return { ok: true, issues: [], result: { good: true }, lintFindings: 2 }
        return {
          ok: false,
          issues: ["rules[0]: 引用牌表外 defId 999999（死规则）", "when[0]: unknown field self.mana", longIssue],
          lintFindings: 2,
        }
      },
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { good: false } }),
        JSON.stringify({ action: "draft", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    // lint 逐次校验调用累计：失败稿 2 + 通过稿 2 + final 稿 2 = 6（每次反馈都会报告当前 lint 数）
    expect(s.issueHistogram).toEqual({ deadRule: 1, format: 1, closedSet: 1, lint: 6, cardFace: 0, repetition: 0, sequence: 0, mesh: 0, patchRejected: 0 })
    expect(s.rejected).toHaveLength(1)
    expect(s.rejected[0]).toMatchObject({ stage: "draft", round: 1, reasonCode: "deadRule" })
    expect(s.rejected[0].detail.length).toBeLessThanOrEqual(200)
    expect(s.rejected[0].detail).toContain("死规则")
    // attempt 口径：2 次 draft + 1 次 final = 3，其中首轮校验未通过被丢弃
    // t21 起 counters 增 cf* 五键（counterfactualClaim 四态 + 总数）；此处仅为形状对齐（读数由 cf-claim 单测覆盖）
    expect(s.counters).toEqual({ cfClaims: 0, cfHit: 0, cfMiss: 0, cfNoTarget: 0, cfUnparsable: 0, lintFindings: 6, droppedAttempts: 1, totalAttempts: 3, cardFaceFixed: 0, repetition: 0, repetitionFixed: 0, sequence: 0, sequenceFixed: 0, zeroChainPlans: 0, intents: 0, intentEdges: 0, zeroIntentPlans: 0, authorAttemptedMesh: false, mesh: 0, meshUnreachableEdges: 0, meshOrphanIntents: 0 })
  })

  it("P0-4：patch 被拒计 patchRejected 且 rejected 留档 stage=patch；协议错误轮计 format 并进 droppedAttempts", async () => {
    const state = { patches: [] as string[] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 4,
      resolveModules: makeResolver(),
      check: patchCheck(state),
      applyPatch: async (cmd) => {
        const ops = cmd.ops as Array<{ ruleRef?: string }>
        if (ops.some((o) => o.ruleRef === "global:999")) {
          return { ok: false, issues: ["ruleRef global:999 在当前树中不存在", "同命令重复 ruleRef"] }
        }
        state.patches.push("ok")
        return { ok: true, issues: [], statsNote: "已合并", lintFindings: 1 }
      },
      responder: makeResponder([
        "garbage",
        JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:999" }] }),
        JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:5" }] }),
        JSON.stringify({ action: "final" }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    expect(s.issueHistogram.patchRejected).toBe(2)
    expect(s.issueHistogram.format).toBe(1)
    expect(s.issueHistogram.lint).toBe(1)
    expect(s.rejected).toHaveLength(1)
    expect(s.rejected[0]).toMatchObject({ stage: "patch", round: 2, reasonCode: "patchRejected" })
    expect(s.rejected[0].detail).toContain("global:999")
    // attempt 口径：garbage 协议错误轮 + patch 被拒 + patch 合并 + 裸 final = 4，丢弃 2
    expect(s.counters).toEqual({ cfClaims: 0, cfHit: 0, cfMiss: 0, cfNoTarget: 0, cfUnparsable: 0, lintFindings: 1, droppedAttempts: 2, totalAttempts: 4, cardFaceFixed: 0, repetition: 0, repetitionFixed: 0, sequence: 0, sequenceFixed: 0, zeroChainPlans: 0, intents: 0, intentEdges: 0, zeroIntentPlans: 0, authorAttemptedMesh: false, mesh: 0, meshUnreachableEdges: 0, meshOrphanIntents: 0 })
  })

  it("卡面校核计数：lintFindings 数组按 kind 分桶，cardFaceFixed 统计早前出现且最终采纳稿消失的键", async () => {
    const cf = (path: string, message: string) => ({ kind: "card-face" as const, path, message })
    const chain = (path: string, message: string) => ({ kind: "chain" as const, path, message })
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 4,
      resolveModules: makeResolver(),
      check: (_action, payload) => {
        const p = payload as { draft?: number }
        if (p?.draft === 2) return { ok: true, issues: [], result: p, lintFindings: [cf("rules[1]", "费用记错")] }
        if (p?.draft === 3) return { ok: true, issues: [], result: p, lintFindings: [cf("rules[0]", "仍错"), cf("rules[2]", "新增")] }
        return { ok: false, issues: ["坏稿"], lintFindings: [cf("rules[1]", "费用记错"), chain("rules[3]", "遮蔽")] }
      },
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { draft: 1 } }),
        JSON.stringify({ action: "draft", plan: { draft: 2 } }),
        JSON.stringify({ action: "draft", plan: { draft: 3 } }),
        JSON.stringify({ action: "final", plan: { draft: 3 } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    // lint 逐稿累计 2+1+2+2=7；cardFace 为其中 kind=card-face 的子集 1+1+2+2=6
    expect(s.issueHistogram.lint).toBe(7)
    expect(s.issueHistogram.cardFace).toBe(6)
    // 最终采纳稿（第 3 稿）的键：rules[0]仍错 / rules[2]新增；早前出现过的 rules[1]费用记错已消失 → 1
    expect(s.counters.cardFaceFixed).toBe(1)
    expect(s.counters.lintFindings).toBe(7)
  })

  it("重复模式计数：repetition 进 issueHistogram/counters，repetitionFixed 与 cardFaceFixed 同口径的键差", async () => {
    const rep = (path: string, message: string) => ({ kind: "repetition" as const, path, message })
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 4,
      resolveModules: makeResolver(),
      check: (_action, payload) => {
        const p = payload as { draft?: number }
        if (p?.draft === 2) return { ok: true, issues: [], result: p, lintFindings: [rep("phase:early_game:20", "cross-scope dup")] }
        if (p?.draft === 3) return { ok: true, issues: [], result: p, lintFindings: [rep("global:5", "clone family of 3 rules")] }
        return { ok: false, issues: ["坏稿"], lintFindings: [rep("phase:early_game:20", "cross-scope dup")] }
      },
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { draft: 1 } }),
        JSON.stringify({ action: "draft", plan: { draft: 2 } }),
        JSON.stringify({ action: "draft", plan: { draft: 3 } }),
        JSON.stringify({ action: "final", plan: { draft: 3 } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    // 逐稿累计 1（坏稿）+1（draft2）+1（draft3）+1（final 同稿）= 4（repetition 为 lint 的子集）
    expect(s.issueHistogram.repetition).toBe(4)
    expect(s.counters.repetition).toBe(4)
    expect(s.issueHistogram.lint).toBe(4)
    // 最终采纳稿的键只有 global:5 一条；早前出现过的 phase:early_game:20 已消失 → 1
    expect(s.counters.repetitionFixed).toBe(1)
  })

  it("旗标链计数（2026-09-15）：sequence 进 issueHistogram/counters，sequenceFixed 与 repetitionFixed 同口径的键差", async () => {
    const seq = (path: string, message: string) => ({ kind: "sequence" as const, path, message })
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 4,
      resolveModules: makeResolver(),
      check: (_action, payload) => {
        const p = payload as { draft?: number }
        if (p?.draft === 2) return { ok: true, issues: [], result: p, lintFindings: [seq("global:5", "flag 'game:saturated' is set but never read — dead-end flag (write-without-read)")] }
        if (p?.draft === 3) return { ok: true, issues: [], result: p, lintFindings: [seq("global:8", "same then as global:9 but reads flag 'game:combo' == false vs its == true (inverse-read fallback shadows the chain's net contribution)")] }
        return { ok: false, issues: ["坏稿"], lintFindings: [seq("global:5", "flag 'game:saturated' is set but never read — dead-end flag (write-without-read)")] }
      },
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { draft: 1 } }),
        JSON.stringify({ action: "draft", plan: { draft: 2 } }),
        JSON.stringify({ action: "draft", plan: { draft: 3 } }),
        JSON.stringify({ action: "final", plan: { draft: 3 } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    // 逐稿累计 1（坏稿）+1（draft2）+1（draft3）+1（final 同稿）= 4（sequence 为 lint 的子集）
    expect(s.issueHistogram.sequence).toBe(4)
    expect(s.counters.sequence).toBe(4)
    expect(s.issueHistogram.lint).toBe(4)
    // sequence 不污染其它分桶
    expect(s.issueHistogram.cardFace).toBe(0)
    expect(s.issueHistogram.repetition).toBe(0)
    expect(s.counters.repetitionFixed).toBe(0)
    // 最终采纳稿的键只有 global:8 一条；早前出现过的 global:5 已消失 → 1
    expect(s.counters.sequenceFixed).toBe(1)
  })

  it("advisoryIssues（author 侧 lint 回注，2026-09-13）：进 feedback + droppedAttempts，但不进 issueHistogram 语义桶（防双计）", async () => {
    const rep = (path: string, message: string) => ({ kind: "repetition" as const, path, message })
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      check: (_action, payload) => {
        const p = payload as { draft?: number }
        // 第 1 稿：纯 lint 回注（issues 为空 + advisoryIssues + lintFindings 同一份 finding）
        if (p?.draft === 1) {
          const f = [rep("global:12", "3 cross-scope copies of the same rule")]
          return {
            ok: false,
            issues: [],
            advisoryIssues: ["global:12 3 cross-scope copies of the same rule"],
            lintFindings: f,
          }
        }
        return { ok: true, issues: [], result: p, lintFindings: [] }
      },
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { draft: 1 } }),
        JSON.stringify({ action: "final", plan: { draft: 2 } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    // 回注文本进对话（截断后逐条列出）
    expect(outcome.turns[0].feedback).toContain("passed validation but the static lint gate reported 1 problems")
    expect(outcome.turns[0].feedback).toContain("global:12 3 cross-scope copies of the same rule")
    // 口径：lint/cardFace/repetition 计数一次（来自 lintFindings），不再落 format/deadRule/closedSet
    expect(s.issueHistogram.lint).toBe(1)
    expect(s.issueHistogram.repetition).toBe(1)
    expect(s.issueHistogram.format).toBe(0)
    expect(s.issueHistogram.deadRule).toBe(0)
    expect(s.issueHistogram.closedSet).toBe(0)
    // advisory 回注同样计入被丢弃 attempt（沿用"可修复失败回注"预算口径）
    expect(s.counters.droppedAttempts).toBe(1)
    expect(s.counters.totalAttempts).toBe(2)
    // rejected 留档：issues 为空时 reasonCode 固定 "lint"，detail 为回注原文
    expect(s.rejected).toEqual([
      { stage: "draft", round: 1, reasonCode: "lint", detail: "global:12 3 cross-scope copies of the same rule" },
    ])
  })

  it("issues 与 advisoryIssues 并存：issues 照常分类，advisory 只进 detail/feedback", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: () => ({
        ok: false,
        issues: ["rules[0]: 引用牌表外 defId 999999（死规则）"],
        advisoryIssues: ["rules[3] condition inclusion: when of rules[0] ⊆ this rule"],
        lintFindings: [{ kind: "chain" as const, path: "rules[3]", message: "condition inclusion" }],
      }),
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { draft: 1 } }),
        JSON.stringify({ action: "final", plan: { draft: 2 } }),
      ]),
    })
    const s = outcome.stats
    // issues 走机械分类（死规则 → deadRule），advisory 不参与分类。
    // 两次校验调用（2 次 draft 都回注入相同 issues）→ 各桶逐次累计 = 2
    expect(s.issueHistogram.deadRule).toBe(2)
    expect(s.issueHistogram.format).toBe(0)
    expect(s.issueHistogram.closedSet).toBe(0)
    expect(s.issueHistogram.lint).toBe(2)
    expect(s.rejected.every((r) => r.reasonCode === "deadRule")).toBe(true)
    expect(s.rejected[0].detail).toContain("rules[3] condition inclusion")
    expect(outcome.turns[0].feedback).toContain("failed validation (2 problems)")
  })

  // ── 2026-09-15 第六轮 items ②/④：零链告警列 + 无回放确认落盘修订 ──

  it("零链告警列（②，2026-09-15 第六轮）：定稿产物的旗标链探针（单树 0 链=1 / 有链=0 / 失败=0）", async () => {
    // 无旗标设施的树：flagWriters=0 / flagReaders=0 → flagChains=0（= "设施没被使用"）
    const zeroChain = {
      version: "GamePlanV1",
      rules: [{ priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "no sequence facility" }],
    }
    // 一条正常链（setup 写旗标 → payoff 读同名旗标）：flagChains=1
    const chained = {
      version: "GamePlanV1",
      rules: [
        { priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "setup", sets: ["combo"] },
        { priority: 2, when: [{ field: "plan.flag.combo", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "payoff" },
      ],
    }
    const treeCheck = (_action: "draft" | "final", payload: unknown): PayloadCheck<unknown> => ({ ok: true, issues: [], result: payload })
    const runTree = (payload: unknown, maxTurns = 2) => runAgentLoop<unknown>({
      ...BASE,
      maxTurns,
      resolveModules: makeResolver(),
      check: treeCheck,
      responder: makeResponder([JSON.stringify({ action: "final", plan: payload })]),
    })

    const zero = await runTree(zeroChain)
    expect(zero.status).toBe("final")
    expect(zero.stats.counters.zeroChainPlans).toBe(1)
    // 同一棵树：坏链探针（sequence 直方图）为 0 —— 两列语义分工（没被使用 ≠ 没发现问题）
    expect(zero.stats.issueHistogram.sequence).toBe(0)

    const withChain = await runTree(chained)
    expect(withChain.stats.counters.zeroChainPlans).toBe(0)

    // 无产物（failed）→ 0（不是"1 棵零链树"）
    const failed = await runAgentLoop<unknown>({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(),
      check: treeCheck,
      responder: makeResponder(["garbage"]),
    })
    expect(failed.status).toBe("failed")
    expect(failed.stats.counters.zeroChainPlans).toBe(0)
  })

  it("零链告警列（②）：reflect 单树取 revised（原始稿不计）、portfolio 取 general + 各 single", async () => {
    const zeroChain = (tag: number) => ({
      version: "GamePlanV1",
      rules: [{ priority: tag, when: [{ field: "round", op: "<=", value: tag }], then: { action_case: "declareEnd" }, reason: `tree ${tag}` }],
    })
    const chained = {
      version: "GamePlanV1",
      rules: [
        { priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "setup", sets: ["combo"] },
        { priority: 2, when: [{ field: "plan.flag.combo", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "payoff" },
      ],
    }
    const treeCheck = (_action: "draft" | "final", payload: unknown): PayloadCheck<unknown> => ({ ok: true, issues: [], result: payload })
    const runPayload = (payload: unknown) => runAgentLoop<unknown>({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: treeCheck,
      responder: makeResponder([JSON.stringify({ action: "final", result: payload })]),
    })

    // reflect 单树：只探 revised（finalizeMerged 后的树）；result.revisedPlan 是模型本次原始稿
    // （零链）但语义上不是最终采纳稿 → 不计入
    const single = await runPayload({ result: { version: "ReflectPlanResultV1", revisedPlan: zeroChain(1) }, revised: chained })
    expect(single.status).toBe("final")
    expect(single.stats.counters.zeroChainPlans).toBe(0)
    const singleZero = await runPayload({ result: { version: "ReflectPlanResultV1", revisedPlan: chained }, revised: zeroChain(2) })
    expect(singleZero.stats.counters.zeroChainPlans).toBe(1)

    // portfolio：workingPortfolio = general（有链）+ 两个 single（零链）→ 2
    const portfolio = await runPayload({
      result: { version: "ReflectPlanResultV1" },
      revised: chained,
      workingPortfolio: { general: chained, singles: [{ label: "a", plan: zeroChain(3) }, { label: "b", plan: zeroChain(4) }] },
    })
    expect(portfolio.stats.counters.zeroChainPlans).toBe(2)
    // general 与 revised 同引用 → 按对象身份去重后共 3 棵（不重复计数）
    expect(artifactPlansOf({ revised: chained, workingPortfolio: { general: chained, singles: [{ plan: zeroChain(5) }] } })).toHaveLength(2)
  })

  it("无回放确认落盘修订（④，2026-09-15 第六轮）：final 恒 0 / turn_cap_draft 计已合并 op 总数 / 无 patch=0 / 全量稿覆盖归零", async () => {
    const op = (ruleRef: string) => ({ op: "revise", ruleRef, then: { action_case: "declareEnd" }, reason: "r" })
    const state = { patches: [] as string[] }
    const applyPatchOk = async (cmd: { ops?: unknown }) => {
      state.patches.push(...((cmd.ops as unknown[]) ?? []).map(() => "ok"))
      return { ok: true, issues: [] }
    }

    // ① final 定稿（裸 final 以累计 patch 为产出）→ 恒 0
    const finalized = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      check: patchCheck(state),
      applyPatch: applyPatchOk,
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [op("global:1"), op("global:2")] }),
        JSON.stringify({ action: "final" }),
      ]),
    })
    expect(finalized.status).toBe("final")
    expect(finalized.stats.patches).toBe(1)
    expect(finalized.stats.landedOpsWithoutFinal).toBe(0)
    // 裸 final 的产物仍是累计 patch（产出本身不变，只是本列只在"未定稿"时计数）
    expect(finalized.result).toEqual({ good: true })

    // ② turn_cap_draft + patch（draft 先定过一次，随后 4 条 patch：2+3+1+1）→ 已合并 op 总数 = 7
    const capped = await runAgentLoop({
      ...BASE,
      maxTurns: 5,
      resolveModules: makeResolver(),
      check: patchCheck(state),
      applyPatch: applyPatchOk,
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { good: true } }),
        JSON.stringify({ action: "patch", ops: [op("global:1"), op("global:2")] }),
        JSON.stringify({ action: "patch", ops: [op("global:3"), op("global:4"), op("global:5")] }),
        JSON.stringify({ action: "patch", ops: [op("global:6")] }),
        JSON.stringify({ action: "patch", ops: [op("global:7")] }),
      ]),
    })
    expect(capped.status).toBe("turn_cap_draft")
    expect(capped.stats.patches).toBe(4)
    expect(capped.stats.landedOpsWithoutFinal).toBe(7)

    // ③ 无任何 patch 合并（唯一一条 patch 被拒）→ 0
    const noPatch = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: patchCheck({ patches: [] }),
      applyPatch: async () => ({ ok: false, issues: ["ruleRef global:999 在当前树中不存在"] }),
      responder: makeResponder([
        JSON.stringify({ action: "draft", plan: { good: true } }),
        JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:999" }] }),
      ]),
    })
    expect(noPatch.status).toBe("turn_cap_draft")
    expect(noPatch.stats.patches).toBe(0)
    expect(noPatch.stats.landedOpsWithoutFinal).toBe(0)

    // ④ 全量 draft 覆盖累计 patch（调用方同点 appliedPatchOps = 0）→ 已合并 op 累计归零
    const overwritten = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      check: patchCheck({ patches: [] }),
      applyPatch: applyPatchOk,
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [op("global:1"), op("global:2")] }),
        JSON.stringify({ action: "draft", plan: { good: true } }),
        JSON.stringify({ action: "draft", plan: { good: false } }),
      ]),
    })
    expect(overwritten.status).toBe("turn_cap_draft")
    expect(overwritten.stats.patches).toBe(1)
    expect(overwritten.stats.landedOpsWithoutFinal).toBe(0)
  })
})

// ── P1-7 复核：patch 拒绝的 freeRetry（exact-package 锁）─────────────────────

describe("P1-7：patch 拒绝的 freeRetry 与有界预算", () => {
  const passCheck = (): { ok: true; issues: []; result: { good: boolean } } => ({ ok: true, issues: [], result: { good: true } })

  it("exact-lock 的 patch 拒绝是免费重试：同一 run 改交 bare final ⇒ final（不 salvage）", async () => {
    let patchCalls = 0
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: passCheck,
      applyPatch: async () => {
        patchCalls++
        return patchCalls === 1
          ? { ok: false, freeRetry: true, issues: ["an exact-package commit (useCandidateOps) was accepted in this run … the next command must be a bare final"] }
          : { ok: true, issues: [], statsNote: "merged" }
      },
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:5", reason: "r" }] }),
        JSON.stringify({ action: "final" }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.turns).toBe(1) // 免费重试不推进轮次
    expect(outcome.stats.freeRetries).toBe(1)
    expect(patchCalls).toBe(1)
    const freeFeedback = outcome.turns[0]?.feedback ?? ""
    expect(freeFeedback).toContain("This re-ask is free")
  })

  it("freeRetry 有界：反复同一错误仍按普通失败消耗轮次 ⇒ turn_cap（不无限循环）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      check: passCheck,
      applyPatch: async () => ({ ok: false, freeRetry: true, issues: ["exact-package lock: submit a bare final"] }),
      responder: makeResponder([JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:5", reason: "r" }] })]),
    })
    // 没有通过校验的 draft/final ⇒ 以 failed 结束（不是无限循环）；免费重试只吸收 1 次。
    expect(outcome.status).toBe("failed")
    expect(outcome.stats.freeRetries).toBe(1)
    expect(outcome.stats.turns).toBe(3)
  })

  it("未标 freeRetry 的 patch 拒绝行为不变（普通回注、消耗轮次）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: passCheck,
      applyPatch: async () => ({ ok: false, issues: ["ruleRef global:999 不存在"] }),
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [{ op: "remove", ruleRef: "global:999", reason: "r" }] }),
        JSON.stringify({ action: "final" }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.freeRetries).toBe(0)
    expect(outcome.stats.turns).toBe(2)
  })
})

// ── P1-7 复核：full final 的 exact-lock / accepted-planId 漂移拒绝也 freeRetry ──

describe("P1-7：full final 被 exact-lock 拒绝后的免费重试", () => {
  it("full final（带 plan）被 check 以 freeRetry 拒绝 ⇒ 同一轮改交 bare final 并通过（不 turncap）", async () => {
    let finalChecks = 0
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      applyPatch: async () => ({ ok: true, issues: [], statsNote: "accepted" }),
      // 模拟 reflect 的 check：第一次 full final 命中 exact-lock / accepted-planId 漂移 → freeRetry；
      // 之后 bare final（payload=null）通过。
      check: async (_action, payload) => {
        if (payload === null) return { ok: true, issues: [], result: { good: true } }
        finalChecks++
        return {
          ok: false,
          freeRetry: true,
          issues: ["the exact-package commit is final: its accepted planId is 34aa6907a07c, but this final would land 2106a021b7b7 — submit a bare final (no revisedPlan / revisedPredictions) to keep the accepted tree"],
        }
      },
      responder: makeResponder([
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "final" }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.turns).toBe(1) // 免费重试不推进轮次
    expect(outcome.stats.freeRetries).toBe(1)
    expect(finalChecks).toBe(1)
    const freeFeedback = outcome.turns[0]?.feedback ?? ""
    expect(freeFeedback).toContain("This re-ask is free")
    expect(freeFeedback).toContain("submit a bare final")
  })

  it("full final 的 freeRetry 同样有界：反复 full final 仍消耗轮次（不无限循环）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      applyPatch: async () => ({ ok: true, issues: [], statsNote: "accepted" }),
      check: async (_action, payload) => payload === null
        ? { ok: true, issues: [], result: { good: true } }
        : { ok: false, freeRetry: true, issues: ["exact-package lock: submit a bare final"] },
      responder: makeResponder([
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.stats.freeRetries).toBe(1)
    expect(outcome.stats.turns).toBe(3)
  })
})

// ── P1-7 复核：bare final 缺尾 `}` 的受限修复 ─────────────────────────────

describe("P1-7：bare final 缺尾 } 的受限修复（不放宽 scoped verdict）", () => {
  const verdicts = Array.from({ length: 24 }, (_, i) => ({ ruleRef: "global:" + (i + 1), verdict: "keep", justification: "evidence" }))
  const fullText = JSON.stringify({ action: "final", result: { predictionPostmortem: "postmortem", ruleVerdicts: verdicts } })
  const truncated = fullText.slice(0, -1)
  const passCheck = (): { ok: true; issues: []; result: { good: boolean } } => ({ ok: true, issues: [], result: { good: true } })
  const baseOpts = {
    ...BASE,
    maxTurns: 1,
    resolveModules: makeResolver(),
    applyPatch: async () => ({ ok: true, issues: [] }),
  }

  it("缺 1 个 } 的 24-verdict final 被补 `}` 解析并进入 check（24 条全保留）", async () => {
    const seen: unknown[] = []
    const outcome = await runAgentLoop({
      ...baseOpts,
      check: (_a, payload) => { seen.push(payload); return passCheck() },
      responder: makeResponder([truncated]),
    })
    expect(outcome.status).toBe("final")
    const payload = seen[0] as { ruleVerdicts?: unknown[]; predictionPostmortem?: string }
    expect(payload.ruleVerdicts).toHaveLength(24)
    expect(payload.predictionPostmortem).toBe("postmortem")
  })

  it("完整合法 JSON 行为不变（不经过修复）", async () => {
    const seen: unknown[] = []
    const outcome = await runAgentLoop({
      ...baseOpts,
      check: (_a, payload) => { seen.push(payload); return passCheck() },
      responder: makeResponder([fullText]),
    })
    expect(outcome.status).toBe("final")
    expect((seen[0] as { ruleVerdicts?: unknown[] }).ruleVerdicts).toHaveLength(24)
  })

  it("修复只解决解析：缺字段 / coverage 不足仍由 check 拒绝", async () => {
    const outcome = await runAgentLoop({
      ...baseOpts,
      check: () => ({ ok: false, issues: ["missing predictionPostmortem", "scoped verdict coverage: 3 in-scope rules unreviewed"] }),
      responder: makeResponder([truncated]),
    })
    expect(outcome.status).toBe("failed")
    expect(outcome.stats.protocolErrors).toBe(0) // 解析成功，是 check 拒绝
  })

  it("非 final 对象 / 尾部散文 / 未闭合数组 / 未闭合字符串 ⇒ 不救（协议错误、不执行命令）", async () => {
    const cases = [
      JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:5", reason: "r" }] }).slice(0, -1),
      truncated + "\n\nDone.",
      '{"action":"final","result":{"ruleVerdicts":[',
      '{"action":"final","result":{"predictionPostmortem":"the output was cut',
    ]
    for (const raw of cases) {
      let patchCalls = 0
      const outcome = await runAgentLoop({
        ...baseOpts,
        applyPatch: async () => { patchCalls++; return { ok: true, issues: [] } },
        check: passCheck,
        responder: makeResponder([raw, JSON.stringify({ action: "final" })]),
      })
      expect(patchCalls, raw.slice(0, 40)).toBe(0)
      expect(outcome.stats.protocolErrors, raw.slice(0, 40)).toBeGreaterThanOrEqual(1)
    }
  })

  it("额外 } / 本就平衡 / 数字·字符串·逗号·冒号处截断都不被这条修复接受", () => {
    expect(repairBareFinalCommand(fullText + "}")).toBeNull()
    expect(repairBareFinalCommand(fullText)).toBeNull()
    // 收紧：最后非空白字符必须是 } 或 ]；半截字面量一律不补。
    expect(repairBareFinalCommand('{"action":"final","result":{"confidence":0')).toBeNull()
    expect(repairBareFinalCommand('{"action":"final","result":')).toBeNull()
    expect(repairBareFinalCommand('{"action":"final","result":{"predictionPostmortem":"pm",')).toBeNull()
    expect(repairBareFinalCommand('{"action":"final","result":{"predictionPostmortem":"pm"')).toBeNull()
    // 真实形态：以 ] 收尾（整段只缺外层 }）仍可修。
    const endsWithBracket = '{"action":"final","result":{"ruleVerdicts":[{"ruleRef":"global:1","verdict":"keep","justification":"e"}]'
    const bracketRepaired = repairBareFinalCommand(endsWithBracket)
    expect(bracketRepaired?.action).toBe("final")
    const repaired = repairBareFinalCommand(truncated)
    expect(repaired?.action).toBe("final")
    expect((repaired?.result as { ruleVerdicts?: unknown[] }).ruleVerdicts).toHaveLength(24)
  })
})

// ── P1-7：patch 命令的 atomicSet 透传 ───────────────────────────────────────

describe("P1-7：patch 命令的 atomicSet 透传与复合分支提示", () => {
  const passCheck = (): { ok: true; issues: []; result: { good: boolean } } => ({ ok: true, issues: [], result: { good: true } })
  const ATOMIC = {
    planId: "a".repeat(12),
    candidatePlan: { sha256: "b".repeat(64), planId: "a".repeat(12), parentPlanId: null, diffSummary: { opening: 1, rules: 2 } },
  }

  it("action=patch 的 atomicSet 原样进 applyPatch（形状校验归 plan-patch，驱动器不吞键）", async () => {
    const seen: unknown[] = []
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: passCheck,
      applyPatch: async (cmd) => {
        seen.push(cmd.atomicSet)
        return { ok: true, issues: [], statsNote: "已合并" }
      },
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }], atomicSet: ATOMIC }),
        JSON.stringify({ action: "final" }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(seen).toEqual([ATOMIC])
  })

  it("漏 action 包装的抢救 patch 同样保留 atomicSet（不静默降级为普通 patch）", async () => {
    const seen: unknown[] = []
    await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: passCheck,
      applyPatch: async (cmd) => {
        seen.push(cmd.atomicSet)
        return { ok: true, issues: [], statsNote: "已合并" }
      },
      responder: makeResponder([
        JSON.stringify({ ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }], atomicSet: { planId: "c".repeat(12) } }),
        JSON.stringify({ action: "final" }),
      ]),
    })
    expect(seen).toEqual([{ planId: "c".repeat(12) }])
  })

  it("协议错误提示的 branch 列表含 composite_rewrite（新分支可被模型发现）", async () => {
    const fixture: Fixture = { calls: [] }
    await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: passCheck,
      applyRouteAudit: async () => ({ ok: true, issues: [] }),
      responder: makeResponder([
        "not json at all",
        JSON.stringify({ action: "final" }),
      ], fixture),
    })
    const feedback = fixture.calls[1]?.messages.at(-1)?.content ?? ""
    expect(feedback).toContain("composite_rewrite")
  })
})

// ── ruleVerdicts 链级 ruleRef（2026-09-15 第六轮 item ① 规格 B）──────────────

function verdictPlan(over: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "verdictRefs01",
    parentPlanId: null,
    createdAt: "2026-09-15T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [],
    fallback: { policy: "conservative" },
    ...over,
  }
}

/** 写侧：global:11 写 turn 作用域旗标 prep */
const CHAIN_WRITER: DecisionRuleV1 = {
  priority: 11,
  when: [],
  then: { action_case: "useSkill", skill_type: "elemental_skill" },
  setsTurn: ["prep"],
  reason: "chain writer",
}

/** 读侧：global:12 要求 turn:prep == true */
const CHAIN_READER: DecisionRuleV1 = {
  priority: 12,
  when: [{ field: "plan.turnFlag.prep", op: "==", value: true }],
  then: { action_case: "declareEnd" },
  reason: "chain reader",
}

describe("verdictRuleRefWarnings（ruleVerdicts 的链级 ruleRef，规格 B）", () => {
  it("chainFlagKeyOfRuleRef：只认 chain:turn:<name> / chain:game:<name>（name charset 同旗标名）", () => {
    expect(chainFlagKeyOfRuleRef("chain:turn:prep")).toBe("turn:prep")
    expect(chainFlagKeyOfRuleRef("chain:game:combo")).toBe("game:combo")
    // 非法形态（大小写 / 数字开头 / 多余段 / 缺作用域 / 层前缀）都不进链分支
    for (const ref of ["chain:prep", "chain:TURN:prep", "chain:turn:9bad", "chain:turn:prep:extra", "chain:turn:", "general:chain:turn:prep", "global:11"]) {
      expect(chainFlagKeyOfRuleRef(ref)).toBeNull()
    }
  })

  it("合法：当前工作树解得到同名链（writer 或 reader 侧均可）→ 无警告；闭集 ref 照常通过", () => {
    const p = verdictPlan({ rules: [CHAIN_WRITER, CHAIN_READER] })
    const warnings = verdictRuleRefWarnings(
      [{ ruleRef: "chain:turn:prep" }, { ruleRef: "global:11" }, { ruleRef: "global:12" }],
      { scopes: [{ basePlan: p, currentPlan: p }] },
    )
    expect(warnings).toEqual([])
    // 只有读侧的 orphan 旗标同样算"解得到同名链"（写侧/读侧任一存在即可）
    const orphanOnly = verdictPlan({
      rules: [{ priority: 7, when: [{ field: "plan.flag.orphan", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "reader only" }],
    })
    expect(verdictRuleRefWarnings([{ ruleRef: "chain:game:orphan" }], { scopes: [{ basePlan: orphanOnly, currentPlan: orphanOnly }] })).toEqual([])
  })

  it("幻觉：链名不在当前工作树 → 警告，且按 closedSet 分类（与「ruleRef 不在原计划」同通道）", () => {
    const p = verdictPlan({ rules: [CHAIN_WRITER] })
    const chainWarning = verdictRuleRefWarnings([{ ruleRef: "chain:turn:nope" }], { scopes: [{ basePlan: p, currentPlan: p }] })[0]
    expect(chainWarning).toContain('chain ruleRef "chain:turn:nope"')
    expect(chainWarning).toContain("unknown key/chain name in the current plan")
    expect(classifyIssueText(chainWarning)).toBe("closedSet")
    // 非链级幻觉沿用既有措辞；该英文措辞在 classifyIssueText 里落 format（既有行为：
    // closedSet 的中文模式只匹配「不在原计划/封闭集合/层前缀」等中文 issue 文本），
    // 链级文案刻意带 "unknown key" 以落进 closedSet，与中文 ruleRef 回注同桶。
    const plainWarning = verdictRuleRefWarnings([{ ruleRef: "global:99" }], { scopes: [{ basePlan: p, currentPlan: p }] })[0]
    expect(plainWarning).toContain('ruleRef "global:99" is not in the base plan')
    expect(classifyIssueText(plainWarning)).toBe("format")
  })

  it("作用域错：同名但作用域不符（game vs turn）→ 警告", () => {
    const turnScoped = verdictPlan({ rules: [CHAIN_WRITER] })
    expect(verdictRuleRefWarnings([{ ruleRef: "chain:game:prep" }], { scopes: [{ basePlan: turnScoped, currentPlan: turnScoped }] })).toHaveLength(1)
    const gameScoped = verdictPlan({
      rules: [{ priority: 3, when: [], then: { action_case: "declareEnd" }, sets: ["prep"], reason: "game-scope writer" }],
    })
    expect(verdictRuleRefWarnings([{ ruleRef: "chain:turn:prep" }], { scopes: [{ basePlan: gameScoped, currentPlan: gameScoped }] })).toHaveLength(1)
    expect(verdictRuleRefWarnings([{ ruleRef: "chain:game:prep" }], { scopes: [{ basePlan: gameScoped, currentPlan: gameScoped }] })).toEqual([])
  })

  it("链名解析用当前工作树（patch 合并后链可能已变）：base 无/current 有 → 通过；base 有/current 删 → 警告", () => {
    const noChain = verdictPlan({ rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "no flags" }] })
    const lateWriter: DecisionRuleV1 = {
      priority: 13,
      when: [],
      then: { action_case: "elementalTuning" },
      setsTurn: ["late"],
      reason: "late writer (added by a patch)",
    }
    const withLate = verdictPlan({ rules: [CHAIN_WRITER, lateWriter] })
    // patch 合并后新增的链：base 解不到、current 解得到 → 合法（拿初始树判定会误报幻觉）
    expect(verdictRuleRefWarnings([{ ruleRef: "chain:turn:late" }], { scopes: [{ basePlan: noChain, currentPlan: withLate }] })).toEqual([])
    expect(verdictRuleRefWarnings([{ ruleRef: "chain:turn:late" }], { scopes: [{ basePlan: noChain }] })).toHaveLength(1)
    // patch 合并后删掉的链：base 有、current 无 → 警告
    expect(verdictRuleRefWarnings([{ ruleRef: "chain:turn:prep" }], { scopes: [{ basePlan: withLate, currentPlan: noChain }] })).toHaveLength(1)
  })

  it("方案 B：脚本步 ruleRef（intent:<id>:script:<k>）在 trace/verdict 白名单内（K3 零改动实证）", () => {
    // 白名单侧用 `collectRuleKeys`（缺省含脚本键）⇒ 真出现过的脚本步键不得被报成未知 ruleRef；
    // 回放/零命中侧走 `collectReplayDeclaredRuleKeys`（排除脚本键，见 run-plan-reflect.ts）。
    const withScript: GamePlanV2 = {
      ...verdictPlan({ rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "global rule" }] }),
      version: "GamePlanV2",
      intents: [{
        id: "burst_setup",
        kind: "setup",
        entry_when: [],
        entry_priority: 1000,
        rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "intent-local rule" }],
        script: { steps: [{ id: "s1", then: { action_case: "declareEnd" }, reason: "step 1" }], after_exhausted: "fallback-to-rules" },
        evidence: { source: "author", confidence: 0.5 },
      }],
    }
    // V2 树的 `version` 字面量与 V1 不同 ⇒ 这里断言成 V1（白名单侧只读 rules/phases/intents，
    // 即 `RuleKeyPlanView` 的键面，与 version 无关）
    const scopes = [{ basePlan: withScript as unknown as GamePlanV1, currentPlan: withScript as unknown as GamePlanV1 }]
    // 存在的步键（k = 数组下标）与意图局部规则键都放行
    expect(verdictRuleRefWarnings(
      [{ ruleRef: "intent:burst_setup:script:0" }, { ruleRef: "intent:burst_setup:global:1" }],
      { scopes },
    )).toEqual([])
    // 越界步键仍是闭集外（键面精确，不是"任何 script 键都放行"）
    const w = verdictRuleRefWarnings([{ ruleRef: "intent:burst_setup:script:9" }], { scopes })[0]
    expect(w).toContain('ruleRef "intent:burst_setup:script:9" is not in the base plan')
  })

  it("portfolio 逐层：闭集带层前缀，链名跨层并集", () => {
    const general = verdictPlan({ planId: "pfGeneral01", rules: [{ priority: 5, when: [], then: { action_case: "declareEnd" }, reason: "clean" }] })
    const single = verdictPlan({ planId: "pfSingle001", rules: [CHAIN_WRITER] })
    const scopes = [
      { basePlan: general, currentPlan: general, layer: { kind: "general" as const } },
      { basePlan: single, currentPlan: single, layer: { kind: "single" as const, label: "hongniu" } },
    ]
    expect(verdictRuleRefWarnings([{ ruleRef: "general:global:5" }, { ruleRef: "single:hongniu:global:11" }], { scopes })).toEqual([])
    // 链只存在于 single 层：portfolio 合并视角下仍合法（跨层同一 flag 集）
    expect(verdictRuleRefWarnings([{ ruleRef: "chain:turn:prep" }], { scopes })).toEqual([])
    // 缺层前缀的旧式键在 portfolio 下仍是闭集外
    expect(verdictRuleRefWarnings([{ ruleRef: "global:5" }], { scopes })).toHaveLength(1)
  })

  it("patch 模式放行合成 ref（注入判据含层前缀）；缺 ruleRef / 空串仍报", () => {
    const p = verdictPlan({ rules: [CHAIN_WRITER] })
    const opts = { scopes: [{ basePlan: p, currentPlan: p }], patchMode: true }
    expect(verdictRuleRefWarnings([{ ruleRef: "add:global:99" }, { ruleRef: "fallback" }], opts)).toEqual([])
    expect(verdictRuleRefWarnings([{ ruleRef: "general:fallback" }], opts)).toHaveLength(1)
    expect(verdictRuleRefWarnings([{ ruleRef: "general:fallback" }], {
      ...opts,
      isSyntheticRef: (ref) => ref === "general:fallback",
    })).toEqual([])
    expect(verdictRuleRefWarnings([{ ruleRef: "" }, {}], opts)).toEqual([
      "ruleVerdicts[0]: missing ruleRef",
      "ruleVerdicts[1]: missing ruleRef",
    ])
  })
})

// ── D1（设计 §6.3，2026-09-15）：零链探针必须在 patch 兜底**之后**重算 ──────────
//
// 缺陷形态（r8 d2s1-r2）：`finish()` 把 zeroChainPlans 冻结在循环内的 draft 产物上；
// reflect 的 turn_cap 兜底在循环之后才以累计 patch 重建落地产物（可能补出链）⇒ sidecar
// 与真值脱节。修复 = 产物定型后调用 recountArtifactCounters（唯一调用点 =
// cli/run-plan-reflect.ts 的兜底之后、sidecar 落盘之前）。
describe("D1 修复：zeroChainPlans 按落地树重算（patch 兜底）", () => {
  /** 无旗标设施的树（flagChains = 0） */
  const zeroChainTree = (tag: number): GamePlanV1 => verdictPlan({
    rules: [{ priority: tag, when: [{ field: "round", op: "<=", value: tag }], then: { action_case: "declareEnd" }, reason: `zero-chain tree ${tag}` }],
  })
  /** 一条链（setup 写旗标 → payoff 读同名旗标）：flagChains = 1 */
  const chainedTree = (tag = 1): GamePlanV1 => verdictPlan({
    rules: [
      { priority: tag, when: [{ field: "round", op: "<=", value: tag }], then: { action_case: "elementalTuning" }, reason: "setup", sets: ["combo"] },
      { priority: tag + 1, when: [{ field: "plan.flag.combo", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "payoff" },
    ],
  })
  const treeCheck = (_action: "draft" | "final", payload: unknown): PayloadCheck<unknown> => ({ ok: true, issues: [], result: payload })
  /** 循环内提交一棵 draft（maxTurns=1 ⇒ 轮次耗尽回退到该 draft） */
  const runDraft = (payload: unknown) => runAgentLoop<unknown>({
    ...BASE,
    maxTurns: 1,
    resolveModules: makeResolver(),
    check: treeCheck,
    responder: makeResponder([JSON.stringify({ action: "draft", plan: payload })]),
  })
  /** reflect 侧的落地产物形状（legacy 单树 = revised；portfolio = workingPortfolio） */
  const legacyLanded = (plan: GamePlanV1) => ({ result: { version: "ReflectPlanResultV1" }, revised: plan })

  it("draft 零链 + 兜底补丁补出链 ⇒ 计数器反映落地树（0），不再停留在 draft 的 1", async () => {
    const outcome = await runDraft(zeroChainTree(1))
    expect(outcome.status).toBe("turn_cap_draft")
    // 旧行为（缺陷值）：finish() 冻结在 draft 上 = 1
    expect(outcome.stats.counters.zeroChainPlans).toBe(1)
    // 兜底落地（补丁把链补出来）→ 重算
    const landed = legacyLanded(chainedTree())
    recountArtifactCounters(outcome.stats, landed)
    expect(outcome.stats.counters.zeroChainPlans).toBe(0)
    expect(outcome.stats.counters.zeroChainPlans).toBe(countZeroChainPlans(landed))
  })

  it("反向：draft 有链 + 兜底落地零链 ⇒ 重算后为 1（双向都对，不是单向补丁）", async () => {
    const outcome = await runDraft(chainedTree())
    expect(outcome.stats.counters.zeroChainPlans).toBe(0)
    const landed = legacyLanded(zeroChainTree(2))
    recountArtifactCounters(outcome.stats, landed)
    expect(outcome.stats.counters.zeroChainPlans).toBe(1)
    expect(outcome.stats.counters.zeroChainPlans).toBe(countZeroChainPlans(landed))
  })

  it("portfolio 兜底：workingPortfolio 逐树计数（general 有链 + 1 zero-chain single ⇒ 1）", async () => {
    const outcome = await runDraft(zeroChainTree(3))
    expect(outcome.stats.counters.zeroChainPlans).toBe(1)
    const landed = {
      result: { version: "ReflectPlanResultV1" },
      revised: chainedTree(),
      workingPortfolio: { general: chainedTree(), singles: [{ label: "a", plan: zeroChainTree(4) }] },
    }
    recountArtifactCounters(outcome.stats, landed)
    expect(outcome.stats.counters.zeroChainPlans).toBe(1)
    expect(outcome.stats.counters.zeroChainPlans).toBe(countZeroChainPlans(landed))
  })

  it("未触发兜底 / 无产物：重算幂等（final 用同一产物，failed = 0）", async () => {
    const zero = await runDraft(zeroChainTree(5))
    recountArtifactCounters(zero.stats, zero.result)
    expect(zero.stats.counters.zeroChainPlans).toBe(1)
    recountArtifactCounters(zero.stats, undefined)
    expect(zero.stats.counters.zeroChainPlans).toBe(0)

    const finalized = await runAgentLoop<unknown>({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(),
      check: treeCheck,
      responder: makeResponder([JSON.stringify({ action: "final", plan: chainedTree() })]),
    })
    expect(finalized.status).toBe("final")
    expect(finalized.stats.counters.zeroChainPlans).toBe(0)
    recountArtifactCounters(finalized.stats, finalized.result)
    expect(finalized.stats.counters.zeroChainPlans).toBe(0)
  })

  it("接线测试：run-plan-reflect 的兜底之后、sidecar 落盘之前必须调用 recountArtifactCounters", () => {
    // run-plan-reflect.ts 顶层 `await main()`，无法 import 单测（会执行 CLI）⇒ 用源码级
    // 守卫钉住 D1 的调用位置。若日后重命名，请把守卫一并更新，但**不要**删掉这次调用。
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "run-plan-reflect.ts"), "utf-8")
    const fallbackAt = src.indexOf("let finalResult = outcome.result")
    const recountAt = src.indexOf("recountArtifactCounters(outcome.stats, finalResult)")
    const sidecarAt = src.indexOf("reflect.harness.json")
    expect(fallbackAt).toBeGreaterThan(-1)
    expect(recountAt).toBeGreaterThan(-1)
    expect(recountAt).toBeGreaterThan(fallbackAt)
    expect(recountAt).toBeLessThan(sidecarAt)
  })

  // ── H7（2026-09-19）：finish_reason 落 transcript/harness + 截断 JSON 抢救 ──
  it("H7：finish_reason 进 transcript 与 harness 直方图；缺一个 } 的 final 命令被救回", async () => {
    const intact = JSON.stringify({ action: "final", plan: { good: true } })
    const seen: unknown[] = []
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: (action, payload) => {
        seen.push(payload)
        return check(action, payload)
      },
      responder: async () => ({
        content: intact.slice(0, -1), // 只少最后一个右花括号（d0-cf 第 4 轮实测形态）
        usage: { prompt_tokens: 5, completion_tokens: 5 },
        finishReason: "length",
      }),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.result).toEqual({ good: true })
    // 抢救成功 ⇒ 不再是协议错误
    expect(outcome.stats.protocolErrors).toBe(0)
    expect(seen).toEqual([{ good: true }])
    // finish_reason 双落点：transcript 逐轮 + harness 直方图
    expect(outcome.turns[0].finishReason).toBe("length")
    expect(outcome.stats.finishReasons).toEqual({ length: 1 })
    expect(outcome.stats.turns).toBe(1)
  })

  it("H7：端点不给 finish_reason 时 transcript 缺省、直方图缺省（不写空对象）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(),
      responder: makeResponder([JSON.stringify({ action: "final", plan: { good: true } })]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.turns[0].finishReason).toBeUndefined()
    expect(outcome.stats.finishReasons).toBeUndefined()
  })

  it("H7：finish_reason 按轮累计直方图（多轮 stop + 一次 length）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      responder: (() => {
        let i = 0
        const script = [
          { content: JSON.stringify({ action: "draft", plan: { good: false } }), finishReason: "stop" },
          { content: "not json at all", finishReason: "length" },
          { content: JSON.stringify({ action: "final", plan: { good: true } }), finishReason: "stop" },
        ]
        return async () => {
          const step = script[Math.min(i, script.length - 1)]
          i++
          return { content: step.content, usage: { prompt_tokens: 1, completion_tokens: 1 }, finishReason: step.finishReason }
        }
      })(),
    })
    expect(outcome.stats.finishReasons).toEqual({ stop: 2, length: 1 })
    // length 那一轮确实走了协议错误路径 —— 正是 H7 要能区分出来的形态
    expect(outcome.stats.protocolErrors).toBe(1)
    expect(outcome.turns[1].finishReason).toBe("length")
    expect(outcome.turns[1].command).toBeNull()
  })

  // ── M2（2026-09-19）：freeRetry 的自确认闸不消耗轮次 ──
  it("M2：freeRetry 的失败回注但退回轮次（同 turn 号重问，不计 turns/remaining）", async () => {
    let calls = 0
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: () => {
        calls++
        if (calls === 1) {
          return { ok: false, freeRetry: true, issues: ["this draft overwrites the previously merged 3 patch ops — resubmit with overwritePatches: true"] }
        }
        return { ok: true, issues: [], result: { good: true } }
      },
      responder: makeResponder([
        JSON.stringify({ action: "final", plan: { good: true } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    // 2 次 LLM 调用，但只有 1 个计费轮次；两条 transcript 记录同 turn 号
    expect(calls).toBe(2)
    expect(outcome.stats.turns).toBe(1)
    expect(outcome.stats.freeRetries).toBe(1)
    expect(outcome.turns.map((t) => t.turn)).toEqual([1, 1])
    expect(outcome.turns[0].freeRetry).toBe(true)
    expect(outcome.turns[0].feedback).toContain("does not consume a turn")
    // 免费 ≠ 不计账：仍是一次被丢弃的 attempt
    expect(outcome.stats.counters.droppedAttempts).toBe(1)
    expect(outcome.stats.counters.totalAttempts).toBe(2)
  })

  it("M2 有界：连续 freeRetry 只免费 maxFreeRetries 次，之后按普通失败消耗轮次", async () => {
    let calls = 0
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: () => {
        calls++
        return { ok: false, freeRetry: true, issues: [`always rejected (#${calls})`] }
      },
      responder: makeResponder([JSON.stringify({ action: "draft", plan: { good: false } })]),
    })
    expect(outcome.status).toBe("failed")
    expect(calls).toBe(3) // 第 1 次免费 + 第 2/3 次各吃一轮
    expect(outcome.stats.turns).toBe(2)
    expect(outcome.stats.freeRetries).toBe(1)
    expect(outcome.turns.map((t) => t.turn)).toEqual([1, 1, 2])
    expect(outcome.turns[0].freeRetry).toBe(true)
    expect(outcome.turns[1].freeRetry).toBeUndefined()
  })

  it("M2：maxFreeRetries=0 时 freeRetry 不生效（照常消耗轮次）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 1,
      maxFreeRetries: 0,
      resolveModules: makeResolver(),
      check: () => ({ ok: false, freeRetry: true, issues: ["rejected"] }),
      responder: makeResponder([JSON.stringify({ action: "draft", plan: { good: false } })]),
    })
    expect(outcome.status).toBe("failed")
    expect(outcome.stats.freeRetries).toBe(0)
    expect(outcome.turns.map((t) => t.turn)).toEqual([1])
  })

  it("响应事件分离：provider refusal / empty / JSON failure / salvage / 内部异常", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 6,
      resolveModules: makeResolver(),
      check: (_action, payload) => {
        const p = payload as { good?: unknown }
        if (p?.good === "throw") throw new Error("callback exploded")
        return { ok: true, issues: [], result: { good: true } }
      },
      responder: (() => {
        const script = [
          { content: "The request was rejected because it was considered high risk", finishReason: "content_filter" },
          { content: "" },
          { content: "not json", finishReason: "stop" },
          { content: JSON.stringify({ result: { good: true } }), finishReason: "stop" },
          { content: JSON.stringify({ action: "draft", plan: { good: "throw" } }), finishReason: "stop" },
          { content: JSON.stringify({ action: "final", plan: { good: true } }), finishReason: "stop" },
        ]
        let i = 0
        return async () => script[Math.min(i++, script.length - 1)]
      })(),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.responseEvents).toMatchObject({
      providerRefusals: 1,
      emptyResponses: 1,
      jsonParseFailures: 1,
      successfulSalvages: 1,
      commandExceptions: 1,
    })
    // B5（2026-11-09）计数拆分：抢救成功不再计入 protocolErrors（只计 salvaged），
    // 因此本用例的 1 次 salvage 不再让 protocolErrors 从 1 变 2 —— 旧口径值由下面两断言之和复原。
    expect(outcome.stats.protocolErrors).toBe(1)
    expect(outcome.stats.salvaged).toBe(1)
    expect(outcome.stats.protocolErrors + outcome.stats.salvaged).toBe(2)
    expect(outcome.stats.issueHistogram.format).toBe(1)
    expect(outcome.turns[0].responseEvents).toContain("provider_refusal")
    expect(outcome.turns[0].feedback).toContain("Provider refusal")
    expect(outcome.turns[1].responseEvents).toContain("empty_response")
    expect(outcome.turns[2].responseEvents).toContain("json_parse_failure")
    expect(outcome.turns[3].responseEvents).toContain("successful_salvage")
    expect(outcome.turns[4].responseEvents).toContain("command_exception")
    expect(outcome.turns[4].feedback).toContain("Internal command error")
  })

  it("message.refusal 与 finish_reason=safety 都归 provider refusal，不落入空响应", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      responder: (() => {
        const script: Array<{ content: string; refusal?: string; finishReason?: string }> = [
          { content: "", refusal: "blocked by policy" },
          { content: "", finishReason: "safety" },
          { content: JSON.stringify({ action: "final", plan: { good: true } }), finishReason: "stop" },
        ]
        let i = 0
        return async () => script[Math.min(i++, script.length - 1)]
      })(),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.responseEvents).toMatchObject({
      providerRefusals: 2,
      emptyResponses: 0,
      jsonParseFailures: 0,
      commandProtocolErrors: 0,
    })
    expect(outcome.stats.protocolErrors).toBe(0)
    expect(outcome.turns[0].responseEvents).toContain("provider_refusal")
    expect(outcome.turns[0].feedback).toContain("refusal=")
    expect(outcome.turns[0].feedback).toContain("blocked by policy")
    expect(outcome.turns[0].feedback).not.toContain("Empty response")
    expect(outcome.turns[1].feedback).toContain("finish_reason=safety")
  })

  it("refusal 为空白串时仍按普通空响应处理（不伪造拒答）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: (() => {
        const script = [
          { content: "", refusal: "   " },
          { content: JSON.stringify({ action: "final", plan: { good: true } }), finishReason: "stop" },
        ]
        let i = 0
        return async () => script[Math.min(i++, script.length - 1)]
      })(),
    })
    expect(outcome.stats.responseEvents).toMatchObject({ providerRefusals: 0, emptyResponses: 1 })
    expect(outcome.turns[0].responseEvents).toContain("empty_response")
  })

  it("usage 整轮与字段缺失均记未知；已知字段只累计真实读数", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      responder: (() => {
        const script = [
          { content: JSON.stringify({ action: "draft", plan: { good: true } }), finishReason: "stop" },
          { content: JSON.stringify({ action: "draft", plan: { good: true } }), finishReason: "stop", usage: { prompt_tokens: 5 } },
          { content: JSON.stringify({ action: "final", plan: { good: true } }), finishReason: "stop", usage: { prompt_tokens: 7, completion_tokens: 2, reasoning_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } },
        ]
        let i = 0
        return async () => script[Math.min(i++, script.length - 1)]
      })(),
    })
    expect(outcome.stats.tokens).toEqual({
      prompt: 12,
      completion: 2,
      reasoning: 3,
      // 只有第三轮给了 prompt_tokens_details.cached_tokens；前两轮属"没给"而非"给了 0"
      cached: 4,
      available: true,
      unknown: { responses: 1, prompt: 1, completion: 2, reasoning: 2, cached: 2 },
    })
  })

  it("finish_reason 缺失单列未知，不写成 stop", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(),
      responder: makeResponder([JSON.stringify({ action: "final", plan: { good: true } })]),
    })
    expect(outcome.stats.responseEvents.finishReasonUnknown).toBe(1)
    expect(outcome.stats.finishReasons).toBeUndefined()
    expect(outcome.turns[0].responseEvents).toContain("finish_reason_unknown")
  })

  it("action 同级出现 plan 字段时报告真实结构错位", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder([
        JSON.stringify({ action: "final", opening: {}, phases: [], rules: [], fallback: { policy: "conservative" } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.turns[0].feedback).toContain("action level (depth 0)")
    expect(outcome.turns[0].feedback).toContain("plan-placement error, not a zero-rule plan")
    expect(outcome.turns[0].feedback).not.toContain("plan has zero rules")
    // 错位是「放错位置」而不是「产物残缺」：不走 salvage（否则会把错位稿当 draft 受理，
    // 掩盖真实的结构诊断），只计协议错误。
    expect(outcome.stats.salvaged).toBe(0)
    expect(outcome.turns[0].responseEvents).toContain("command_protocol_error")
    expect(outcome.stats.responseEvents.commandProtocolErrors).toBe(1)
  })

  it("错误深度的 plan 字段报告实际路径，不只报零规则", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder([
        JSON.stringify({ action: "final", plan: { predictions: { opening: {}, phases: [], rules: [], fallback: { policy: "conservative" } } } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.turns[0].feedback).toContain("$.plan.predictions (depth 2)")
    expect(outcome.turns[0].feedback).toContain("plan-placement error, not a zero-rule plan")
    expect(outcome.turns[0].feedback).not.toContain("plan has zero rules")
  })

  it("depth-0 的 V2 intents 同样按结构错位报（不是零规则稿）", async () => {
    // 回归：PLAN_SHAPE_KEYS 旧集合缺 `intents` ⇒ 只把意图网留在 action 同级的 V2 稿
    // 不被识别成「放错位置」，模型收到的是「缺 plan / 零规则」这类错诊断。
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder([
        JSON.stringify({ action: "final", intents: [{ id: "setup", entry_priority: 1, rules: [] }], rules: [] }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.turns[0].feedback).toContain("action level (depth 0)")
    expect(outcome.turns[0].feedback).toContain("intents")
    expect(outcome.turns[0].feedback).toContain("plan-placement error, not a zero-rule plan")
    expect(outcome.turns[0].feedback).not.toContain("plan has zero rules")
  })

  it("嵌套的 V2 意图网片段（无 opening）也报实际路径", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder([
        JSON.stringify({ action: "final", plan: { predictions: { intents: [{ id: "setup", entry_priority: 1, rules: [] }], rules: [] } } }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.turns[0].feedback).toContain("$.plan.predictions (depth 2)")
    expect(outcome.turns[0].feedback).toContain("intents")
    expect(outcome.turns[0].feedback).toContain("plan-placement error, not a zero-rule plan")
    expect(outcome.turns[0].feedback).not.toContain("plan has zero rules")
  })

  it("switch_route 的 unit 提示与校验集一致：含 intent:<intentId>", async () => {
    // 回归：route-audit 的 ROUTE_SWITCH_UNIT_RE 与 plan-graft 都接受 intent:<id>，
    // 但协议提示只列 opening / fallback / rules / phase:<phaseId> ⇒ 模型不会去用意图单元。
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      applySwitchRoute: async () => ({ ok: true, issues: [] }),
      responder: makeResponder([
        JSON.stringify({ action: "bogus" }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.turns[0].feedback).toContain("phase:<phaseId>")
    expect(outcome.turns[0].feedback).toContain("intent:<intentId>")
  })
})

// ── P2 交付物 6（设计 §6.3 网状腿）：意图网计数器 = 落地树的机械读数 ────────────
//
// 口径分工（与 zeroChainPlans 同法）：
// - `intents` / `intentEdges` = 产物树内的意图数 / 声明边数；
// - `zeroIntentPlans` = 产物「意图数 = 0」的树计数（读「设施有没有被用」）；
// - `authorAttemptedMesh` = 生成侧一等采用读数（≥1 意图 **且** ≥1 边）。
describe("mesh 计数器（intents / intentEdges / zeroIntentPlans / authorAttemptedMesh）", () => {
  /** 两意图一链条（setup → burst，条件可观测） */
  const meshIntents = (): PlanIntentV2[] => [
    {
      id: "setup_a",
      kind: "setup",
      entry_when: [{ field: "self.active.energy", op: "<", value: "$self.active.maxEnergy" }],
      entry_priority: 10,
      rules: [{ priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "ramp" }],
      next: [{ condition: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }], to: "burst_a", priority: 100 }],
      evidence: { source: "skeleton", confidence: 0.9 },
    },
    {
      id: "burst_a",
      kind: "burst",
      entry_when: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }],
      entry_priority: 9,
      horizon: { max: 1 },
      rules: [{ priority: 1, when: [], then: { action_case: "useSkill", skill_type: "burst" }, reason: "burst" }],
      evidence: { source: "skeleton", confidence: 0.9 },
    },
  ]
  /** V1 树（无意图层） */
  const v1Tree = (tag: number): GamePlanV1 => verdictPlan({
    rules: [{ priority: tag, when: [{ field: "round", op: "<=", value: tag }], then: { action_case: "declareEnd" }, reason: `v1 tree ${tag}` }],
  })
  /** V2 树（带意图网 + 声明边） */
  const v2MeshTree = (tag: number): GamePlanV2 => ({
    ...verdictPlan({ rules: [{ priority: tag, when: [], then: { action_case: "declareEnd" }, reason: `v2 tree ${tag}` }] }),
    version: "GamePlanV2",
    intents: meshIntents(),
  })
  /** V2 树但零意图（显式 [] 与键省略两种形态） */
  const v2ZeroIntentTree = (tag: number, mode: "empty" | "omitted"): GamePlanV2 => {
    const base: GamePlanV2 = { ...verdictPlan({ rules: [{ priority: tag, when: [], then: { action_case: "declareEnd" }, reason: "v2 zero" }] }), version: "GamePlanV2" }
    return mode === "empty" ? { ...base, intents: [] } : base
  }

  it("纯函数读数：V1 树 = 零意图一树；V2 mesh 树 = 意图/边/尝试齐备", () => {
    expect(artifactMeshCounters(v1Tree(1))).toEqual({ intents: 0, intentEdges: 0, zeroIntentPlans: 1, authorAttemptedMesh: false, meshUnreachableEdges: 0, meshOrphanIntents: 0 })
    expect(artifactMeshCounters(v2MeshTree(1))).toEqual({ intents: 2, intentEdges: 1, zeroIntentPlans: 0, authorAttemptedMesh: true, meshUnreachableEdges: 0, meshOrphanIntents: 0 })
    // 有意图无边：产物不空白但生成侧未成网（两读数分列）
    const intentsNoEdge: GamePlanV2 = {
      ...v2MeshTree(2),
      intents: [{ id: "solo", entry_when: [{ field: "self.active.hp", op: "<=", value: 4 }], entry_priority: 1, rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "solo" }] }],
    }
    expect(artifactMeshCounters(intentsNoEdge)).toEqual({ intents: 1, intentEdges: 0, zeroIntentPlans: 0, authorAttemptedMesh: false, meshUnreachableEdges: 0, meshOrphanIntents: 0 })
  })

  it("V2 零意图（[] 与省略两形态）都计 zeroIntentPlans；无产物 = 全 0", () => {
    expect(artifactMeshCounters(v2ZeroIntentTree(1, "empty")).zeroIntentPlans).toBe(1)
    expect(artifactMeshCounters(v2ZeroIntentTree(2, "omitted")).zeroIntentPlans).toBe(1)
    expect(artifactMeshCounters(undefined)).toEqual({ intents: 0, intentEdges: 0, zeroIntentPlans: 0, authorAttemptedMesh: false, meshUnreachableEdges: 0, meshOrphanIntents: 0 })
  })

  it("P3：落地树的 meshUnreachableEdges / meshOrphanIntents（§6.3 两读数，D1 重算路径）", () => {
    // 被恒真边遮蔽的死边（1）+ 孤立意图（1）；不可达意图为空（各入口都可仲裁到）
    const dirty: GamePlanV2 = {
      ...verdictPlan({ rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "floor" }] }),
      version: "GamePlanV2",
      intents: [
        {
          id: "src",
          entry_priority: 9,
          entry_when: [{ field: "round", op: ">=", value: 1 }],
          rules: [],
          next: [
            { condition: [], to: "dst", priority: 10 },
            { condition: [{ field: "round", op: ">=", value: 4 }], to: "dst", priority: 1 },
          ],
        },
        { id: "dst", entry_priority: 5, entry_when: [{ field: "round", op: ">=", value: 1 }], rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "d" }] },
        { id: "lonely", entry_priority: 3, entry_when: [{ field: "round", op: ">=", value: 1 }], rules: [] },
      ],
    }
    expect(artifactMeshCounters(dirty)).toMatchObject({ intents: 3, intentEdges: 2, meshUnreachableEdges: 1, meshOrphanIntents: 1 })
    // recountArtifactCounters 按落地树重算这两个读数（与 zeroChainPlans/zeroIntentPlans 同址）
    const stats = { counters: { zeroChainPlans: 0, intents: 0, intentEdges: 0, zeroIntentPlans: 0, authorAttemptedMesh: false, meshUnreachableEdges: 0, meshOrphanIntents: 0 } } as unknown as Parameters<typeof recountArtifactCounters>[0]
    recountArtifactCounters(stats, { revised: dirty })
    expect(stats.counters).toMatchObject({ intents: 3, intentEdges: 2, meshUnreachableEdges: 1, meshOrphanIntents: 1 })
    recountArtifactCounters(stats, undefined)
    expect(stats.counters).toMatchObject({ intents: 0, intentEdges: 0, meshUnreachableEdges: 0, meshOrphanIntents: 0 })
  })

  it("artifactPlansOf 接受 GamePlanV2（链探针与 mesh 探针读同一棵树）", () => {
    expect(artifactPlansOf(v2MeshTree(1))).toHaveLength(1)
    expect(artifactPlansOf({ result: { version: "ReflectPlanResultV1" }, revised: v2MeshTree(2) })).toHaveLength(1)
    // portfolio：探到 workingPortfolio 即返回（revised 不重复计）⇒ general(2 意图) + 1 zero-intent single
    const counters = artifactMeshCounters({
      result: { version: "ReflectPlanResultV1" },
      revised: v2MeshTree(3),
      workingPortfolio: { general: v2MeshTree(4), singles: [{ label: "a", plan: v2ZeroIntentTree(5, "empty") }] },
    })
    expect(counters.intents).toBe(2)
    expect(counters.intentEdges).toBe(1)
    expect(counters.zeroIntentPlans).toBe(1)
    expect(counters.authorAttemptedMesh).toBe(true)
  })

  it("runAgentLoop（author finish 路径）：final 落 V2 mesh 树 ⇒ 计数器反映落地树", async () => {
    const outcome = await runAgentLoop<unknown>({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(),
      check: (_action, payload) => ({ ok: true, issues: [], result: payload }),
      responder: makeResponder([JSON.stringify({ action: "final", plan: v2MeshTree(1) })]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.counters.intents).toBe(2)
    expect(outcome.stats.counters.intentEdges).toBe(1)
    expect(outcome.stats.counters.zeroIntentPlans).toBe(0)
    expect(outcome.stats.counters.authorAttemptedMesh).toBe(true)
  })

  it("D1 重算路径：patch 兜底把零意图 draft 换成 mesh 树（以及反向）都按落地树重算", async () => {
    const runDraft = (payload: unknown) => runAgentLoop<unknown>({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(),
      check: (_action, p) => ({ ok: true, issues: [], result: p }),
      responder: makeResponder([JSON.stringify({ action: "draft", plan: payload })]),
    })
    // draft 零意图（V1）→ 兜底落 V2 mesh 树
    const outcome = await runDraft(v1Tree(1))
    expect(outcome.status).toBe("turn_cap_draft")
    expect(outcome.stats.counters).toMatchObject({ intents: 0, intentEdges: 0, zeroIntentPlans: 1, authorAttemptedMesh: false })
    const landed = { result: { version: "ReflectPlanResultV1" }, revised: v2MeshTree(2) }
    recountArtifactCounters(outcome.stats, landed)
    expect(outcome.stats.counters).toMatchObject({ intents: 2, intentEdges: 1, zeroIntentPlans: 0, authorAttemptedMesh: true })
    expect(outcome.stats.counters.intents).toBe(artifactMeshCounters(landed).intents)

    // 反向：draft 有 mesh → 兜底换成零意图 V2 树
    const reverse = await runDraft(v2MeshTree(3))
    expect(reverse.stats.counters.authorAttemptedMesh).toBe(true)
    recountArtifactCounters(reverse.stats, { revised: v2ZeroIntentTree(4, "omitted") })
    expect(reverse.stats.counters).toMatchObject({ intents: 0, intentEdges: 0, zeroIntentPlans: 1, authorAttemptedMesh: false })
  })

  // ── route_audit 命令（--route-audit on 的路线级反思分支，2026-10-27）──

  it("route_audit：未启用时输出协议错误（不静默吞掉命令）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: makeResponder([
        JSON.stringify({ action: "route_audit", branch: "keep", reason: "r" }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.protocolErrors).toBe(1)
    expect(outcome.turns[0].feedback).toContain("route_audit is not enabled")
  })

  it("route_audit：通过 ⇒ 回注分支摘要 + 统计 submitted/branch；被拒 ⇒ 回注 issues 且计 rejected", async () => {
    const seen: unknown[] = []
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 3,
      resolveModules: makeResolver(),
      applyRouteAudit: async (cmd) => {
        seen.push(cmd)
        if (cmd.branch === "nope") return { ok: false, issues: ["branch must be one of keep|local_revision|..."] }
        return { ok: true, issues: [], statsNote: "branch=keep; opening=keep / resourceAxis=keep / winCondition=keep" }
      },
      responder: makeResponder([
        JSON.stringify({ action: "route_audit", branch: "nope", reason: "r" }),
        JSON.stringify({ action: "route_audit", branch: "keep", reason: "r" }),
        JSON.stringify({ action: "final", plan: { good: true } }),
      ]),
    })
    expect(outcome.status).toBe("final")
    const s = outcome.stats
    expect(s.routeAudit).toEqual({ submitted: 1, rejected: 1, branch: "keep" })
    expect(outcome.turns[0].feedback).toContain("route_audit rejected (1 problems, nothing was changed)")
    expect(outcome.turns[1].feedback).toContain("route_audit accepted — branch=keep")
    expect(outcome.turns[1].feedback).toContain("The branch is now binding")
    // 审计命令不修改工作树 ⇒ 不计 droppedAttempts（与 request_modules 同档）
    expect(s.counters.droppedAttempts).toBe(0)
    expect(seen).toHaveLength(2)
  })

  it("route_audit off（未提供回调）时 stats 不写 routeAudit 键（旧产物形状不变）", async () => {
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(),
      responder: makeResponder([JSON.stringify({ action: "final", plan: { good: true } })]),
    })
    expect(outcome.stats.routeAudit).toBeUndefined()
    expect(Object.keys(JSON.parse(JSON.stringify(outcome.stats)))).not.toContain("routeAudit")
  })

  it("harness sidecar 形状：counters 键齐备（落盘 JSON 可离线读四读数）", async () => {
    const outcome = await runAgentLoop<unknown>({
      ...BASE,
      maxTurns: 1,
      resolveModules: makeResolver(),
      check: (_action, payload) => ({ ok: true, issues: [], result: payload }),
      responder: makeResponder([JSON.stringify({ action: "final", plan: v2MeshTree(1) })]),
    })
    const json = JSON.parse(JSON.stringify(outcome.stats)) as { counters: Record<string, unknown> }
    expect(Object.keys(json.counters).sort()).toEqual([
      "authorAttemptedMesh", "cardFaceFixed", "cfClaims", "cfHit", "cfMiss", "cfNoTarget", "cfUnparsable",
      "droppedAttempts", "intentEdges", "intents",
      "lintFindings", "mesh", "meshOrphanIntents", "meshUnreachableEdges", "repetition",
      "repetitionFixed", "sequence", "sequenceFixed",
      "totalAttempts", "zeroChainPlans", "zeroIntentPlans",
    ])
  })
})

/**
 * WP4：修错回合（`--v3-sandbox`）的驱动器侧语义。
 *
 * 三条纪律各自钉一个反例：
 * ① **没调用就不加轮**：不给 applySandbox / 给了但没发 sandbox 命令 ⇒ 轮次与改动前一致；
 * ② **受理才 +1**：受理的调用换来一轮（夹紧 ≤2）；被拒的调用一轮都不换；
 * ③ **修错后仍能 final**：追加轮写在 maxTurns 之外，用满 COR 之后仍能交出 final，
 *    且 `remaining` 仍按生产轮次算（工具轮恒 0），既有闸口判定不被污染。
 */
describe("runAgentLoop · sandbox correction rounds (WP4)", () => {
  /** 只认 payload.good === true 的校验（与文件内 check 同口径） */
  const draftGood = JSON.stringify({ action: "draft", plan: { good: true } })
  const draftBad = JSON.stringify({ action: "draft", plan: { good: false } })
  const finalGood = JSON.stringify({ action: "final", plan: { good: true } })
  const sandboxCmd = JSON.stringify({
    action: "sandbox",
    tool: "dry_run_opening",
    opening: [{ action_case: "useSkill" }],
    ownHand: [1],
    ownDice: [3],
  })

  it("① 不给 applySandbox ⇒ 协议里没有 sandbox，轮次与产物键都不变", async () => {
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      responder: makeResponder([sandboxCmd, finalGood], fixture),
      resolveModules: makeResolver(),
    } as never)
    expect(fixture.calls).toHaveLength(2)
    expect(outcome.status).toBe("final")
    // Mental 臂：无 sandbox 统计键（旁档里连键都没有）
    expect(outcome.stats.sandbox).toBeUndefined()
    // 第一轮是协议错误（unknown action），不是沙盒受理
    expect(outcome.stats.protocolErrors).toBe(1)
  })

  it("② 给 applySandbox 但模型不调用 ⇒ 不加任何轮（未调用不能白加）", async () => {
    const fixture: Fixture = { calls: [] }
    let applied = 0
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      applySandbox: async () => { applied++; return { ok: true, feedback: "would be served" } },
      sandboxCorrection: { max: 2 },
      responder: makeResponder([draftBad, finalGood], fixture),
      resolveModules: makeResolver(),
    } as never)
    expect(applied).toBe(0)
    expect(fixture.calls).toHaveLength(2)
    expect(outcome.stats.sandbox?.corGranted).toBe(0)
    expect(outcome.stats.sandbox?.callsAccepted).toBe(0)
  })

  it("③ 受理的调用换来一轮：两轮预算 + 1 次工具 = 3 次请求，且仍能 final", async () => {
    const fixture: Fixture = { calls: [] }
    const seen: number[] = []
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      applySandbox: async (_payload: unknown, pos?: { turn: number; remaining: number }) => {
        seen.push(pos?.turn ?? 0)
        return { ok: true, feedback: "Sandbox dry_run_opening ...\nVerdict: ok" }
      },
      sandboxCorrection: { max: 2 },
      responder: makeResponder([sandboxCmd, draftGood, finalGood], fixture),
      resolveModules: makeResolver(),
    } as never)
    expect(outcome.status).toBe("final")
    // 工具换来的那一轮真的发生了（3 次请求 > maxTurns=2）
    expect(fixture.calls).toHaveLength(3)
    expect(seen).toEqual([1])
    expect(outcome.stats.sandbox?.callsAccepted).toBe(1)
    expect(outcome.stats.sandbox?.corGranted).toBe(1)
    // 工具命令与 request_modules 同档：不计 attempt
    expect(outcome.stats.counters.droppedAttempts).toBe(0)
  })

  it("④ 被拒的调用不换轮：ok=false ⇒ 请求次数仍等于 maxTurns", async () => {
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      applySandbox: async () => ({ ok: false, feedback: "refused" }),
      sandboxCorrection: { max: 2 },
      responder: makeResponder([sandboxCmd, finalGood], fixture),
      resolveModules: makeResolver(),
    } as never)
    expect(fixture.calls).toHaveLength(2)
    expect(outcome.stats.sandbox?.callsRejected).toBe(1)
    expect(outcome.stats.sandbox?.corGranted).toBe(0)
  })

  it("⑤ COR 硬夹紧到 2：连发三次工具也只加两轮，且第 3 次之后 final 仍能落地", async () => {
    const fixture: Fixture = { calls: [] }
    // 预算推演：maxTurns=2；turn1 工具(+1 ⇒ 上限 3)、turn2 工具(+1 ⇒ 上限 4)、
    // turn3 工具（COR 已用满 ⇒ 协议拒绝、不加轮）、turn4 final。
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      applySandbox: async () => ({ ok: true, feedback: "served" }),
      // 传 99 也必须夹到 2（驱动器侧再夹一次）
      sandboxCorrection: { max: 99 },
      responder: makeResponder([sandboxCmd, sandboxCmd, sandboxCmd, finalGood], fixture),
      resolveModules: makeResolver(),
    } as never)
    expect(outcome.stats.sandbox?.corMax).toBe(2)
    expect(outcome.stats.sandbox?.callsAccepted).toBe(2)
    expect(outcome.stats.sandbox?.corGranted).toBe(2)
    // 第 3 次工具命令发生在超预算轮：不作数为 sandbox 命令（协议层已不列它）
    expect(outcome.stats.protocolErrors).toBe(1)
    // 修错之后仍能 final
    expect(outcome.status).toBe("final")
  })

  it("⑥ 追加轮的 remaining 仍是 0（既有闸口判定不被工具污染）", async () => {
    const positions: Array<{ turn: number; remaining: number }> = []
    const fixture: Fixture = { calls: [] }
    await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      applySandbox: async (_payload: unknown, pos?: { turn: number; remaining: number }) => {
        positions.push({ turn: pos?.turn ?? -1, remaining: pos?.remaining ?? -1 })
        return { ok: true, feedback: "served" }
      },
      sandboxCorrection: { max: 2 },
      // 第 1 轮工具；第 2 轮工具（生产轮已满）；随后 final
      responder: makeResponder([sandboxCmd, sandboxCmd, finalGood], fixture),
      resolveModules: makeResolver(),
    } as never)
    // 第 2 次工具发生在 turn=2（生产轮最后一轮）⇒ remaining=0，而不是被追加轮抬高
    expect(positions).toEqual([{ turn: 1, remaining: 1 }, { turn: 2, remaining: 0 }])
  })

  it("⑦ 拆池 COR（rule<=2 + prob<=2）：两种工具各受理 2 次合计追加 4 轮，且第 3 次 prob 不再加轮", async () => {
    const probCmd = JSON.stringify({
      action: "sandbox",
      tool: "calc_dice_feasibility",
      requirements: [{ kind: "aligned", count: 3 }],
    })
    const fixture: Fixture = { calls: [] }
    let acceptedProb = 0
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      applySandbox: async (payload: unknown) => {
        const tool = (payload as { tool?: string }).tool
        if (tool === "calc_dice_feasibility") {
          if (acceptedProb >= 2) return { ok: false, pool: "prob", feedback: "prob budget exhausted" }
          acceptedProb += 1
          return { ok: true, pool: "prob", feedback: "prob ok" }
        }
        return { ok: true, pool: "rule", feedback: "rule ok" }
      },
      sandboxCorrection: { max: 2, probMax: 2 },
      // 2 prob + 2 rule + 1 rejected prob + draft + final = 7 requests (base 2 + 4 granted COR = 6 max, turn7?! Wait: maxTurns=2 + 4 COR = 6! Wait: rejected prob doesn't grant turn so use 6 turns: prob, prob, rule, rule, draft, final = 6!)
      responder: makeResponder([probCmd, probCmd, sandboxCmd, sandboxCmd, draftGood, finalGood], fixture),
      resolveModules: makeResolver(),
    } as never)
    expect(outcome.status).toBe("final")
    expect(fixture.calls).toHaveLength(6)
    expect(outcome.stats.sandbox?.probCorMax).toBe(2)
    expect(outcome.stats.sandbox?.probCorGranted).toBe(2)
    expect(outcome.stats.sandbox?.ruleCorMax).toBe(2)
    expect(outcome.stats.sandbox?.ruleCorGranted).toBe(2)
    expect(outcome.stats.sandbox?.corMax).toBe(4)
    expect(outcome.stats.sandbox?.corGranted).toBe(4)
  })

  it("⑧ matched 控制臂（allowExtendedRuleMax: true, max: 4）：rule COR 放宽到 4", async () => {
    const fixture: Fixture = { calls: [] }
    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 1,
      applySandbox: async () => ({ ok: true, pool: "rule", feedback: "rule ok" }),
      sandboxCorrection: { max: 4, allowExtendedRuleMax: true },
      responder: makeResponder([sandboxCmd, sandboxCmd, sandboxCmd, sandboxCmd, finalGood], fixture),
      resolveModules: makeResolver(),
    } as never)
    expect(outcome.status).toBe("final")
    expect(fixture.calls).toHaveLength(5)
    expect(outcome.stats.sandbox?.corMax).toBe(4)
    expect(outcome.stats.sandbox?.ruleCorMax).toBe(4)
    expect(outcome.stats.sandbox?.ruleCorGranted).toBe(4)
    expect(outcome.stats.sandbox?.corGranted).toBe(4)
  })
})

describe("formatJsonParseFailureHint 与 JSON 解析报错定位片段", () => {
  it("直接携带 position 的 JSON 语法错误会给出错误点上下文片段", () => {
    const prefix = "a".repeat(160)
    const raw = `\`\`\`json\n{"action":"draft","pad":"${prefix}","when":[{"field":"anyOf":[{"field":"dice.total"}]}]}\n\`\`\``
    const hint = formatJsonParseFailureHint(raw, "Expected ',' or '}' after property value in JSON at position 214")
    expect(hint).toContain("Syntax location:")
    expect(hint).toContain("<<< ERROR HERE >>>")
    expect(hint).toContain("anyOf")
  })

  it("缺闭合引号触发 no brace-balanced JSON object found 时回退定位真实引号缺口", async () => {
    const broken = `{"action":"final","plan":{"rules":[{"priority":10,"when":[{"field":"hand.hasCard.322007,"op":"==","value":true}],"then":{"action_case":"declareEnd"}}]}}`
    const hint = formatJsonParseFailureHint(broken, "no brace-balanced JSON object found in the output")
    expect(hint).toContain("Syntax location (")
    expect(hint).toContain("<<< ERROR HERE >>>")
    expect(hint).toContain("hand.hasCard.322007")

    const outcome = await runAgentLoop({
      ...BASE,
      maxTurns: 2,
      resolveModules: makeResolver(),
      responder: (() => {
        const script = [
          { content: broken, finishReason: "stop" },
          { content: JSON.stringify({ action: "final", plan: { good: true } }), finishReason: "stop" },
        ]
        let i = 0
        return async () => script[Math.min(i++, script.length - 1)]
      })(),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.responseEvents.jsonParseFailures).toBe(1)
    expect(outcome.turns[0]!.feedback).toContain("Protocol error: no brace-balanced JSON object found in the output")
    expect(outcome.turns[0]!.feedback).toContain("<<< ERROR HERE >>>")
    expect(outcome.turns[0]!.feedback).toContain("hand.hasCard.322007")
  })

  it("非 JSON 散文输出不伪造片段（返回空串）", () => {
    expect(formatJsonParseFailureHint("not json at all", "no JSON object found in the output")).toBe("")
  })
})
