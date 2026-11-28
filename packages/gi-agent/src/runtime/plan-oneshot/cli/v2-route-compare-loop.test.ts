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
 * `route_compare` 在 harness 协议里的行为测试：**mock responder 全离线**。
 *
 * 复审收口后的口径（与 v2-route-compare.ts 的静态判据分离：这里只测协议/次序/轮次）：
 * ① 受理 → 摘要进 `stats.routeCompare`，transcript 留原文；
 * ② **`--turns` 是真实调用上限**：拒绝/过迟/次序违规都照常消耗轮次，`freeRetries === 0`，
 *    `calls === turns`（不被回问抬高）；
 * ③ 没有受理对照 ⇒ `admitted=false`，终态 `out-of-order` / `too-late` / `missing`；
 * ④ 骨架段**只在受理轮 feedback** 出现，首轮 user 消息不含它；受理反馈不截断；
 * ⑤ 未启用（v1 / reflect / 短 run）⇒ 协议错误且不写 `stats.routeCompare`。
 *
 * 不调用模拟器、不访问网络、不读牌库：payload 里的 defId 只是形状占位。
 */

import { describe, expect, it } from "vitest"
import { runAgentLoop } from "./agent-loop.js"
import type { AgentLoopLlmOptions, HarnessChatMessage, ModuleRequest, PayloadCheck, ServedModule } from "./agent-loop.js"
import { validateRouteCompareCommand, type RouteCompareSubmission } from "./v2-route-compare.js"

const LLM: AgentLoopLlmOptions = { maxTokens: 2048, temperature: 0.2, seed: 7, thinking: false, stream: false }

/** 本次牌组的域（仅测试形状；不来自任何真实牌组） */
const DECK_CHARACTERS = [1302, 1303]
const DECK_CARDS = [332001]
const DECK_SKILLS = [17031]

interface Fixture {
  calls: number
  /** 每次调用前的对话快照（用于检查首轮 user 是否含骨架段） */
  prompts: HarnessChatMessage[][]
}

function makeResponder(script: string[], fixture?: Fixture) {
  let i = 0
  return async (messages: HarnessChatMessage[]) => {
    if (fixture !== undefined) {
      fixture.calls++
      fixture.prompts.push(messages.map((m) => ({ ...m })))
    }
    const step = script[Math.min(i, script.length - 1)]
    i++
    return { content: step, usage: { prompt_tokens: 10, completion_tokens: 2 } }
  }
}

/** 极简 draft/final 校验：`{good:true}` 通过（与真实 GamePlanV1 校验无关） */
function check(_action: "draft" | "final", payload: unknown): PayloadCheck<{ good: boolean }> {
  const p = payload as { good?: boolean } | null
  if (p !== null && typeof p === "object" && p.good === true) return { ok: true, issues: [], result: { good: true }, statsNote: "good=true" }
  return { ok: false, issues: ["payload.good must be true"] }
}

function emptyResolver(): (reqs: ModuleRequest[]) => Promise<ServedModule[]> {
  return async (reqs) => reqs.map((r) => ({ key: r.kind, content: `CONTENT(${r.kind})` }))
}

/** 与 author CLI 同构的 applyRouteCompare（静态 schema + 域校验 → 摘要 + followUp） */
function makeApply(followUp?: string) {
  const accepted: RouteCompareSubmission[] = []
  const applyRouteCompare = async (payload: unknown) => {
    const v = validateRouteCompareCommand(payload, {
      characterDefIds: DECK_CHARACTERS,
      cardDefIds: DECK_CARDS,
      skillDefIds: DECK_SKILLS,
    })
    if (!v.ok || v.submission === null) return { ok: false as const, issues: v.issues }
    accepted.push(v.submission)
    return {
      ok: true as const,
      issues: [] as string[],
      statsNote: `${v.submission.proposals.length} proposals (${v.submission.distinctStructures} distinct structures), selected ${v.submission.selectedRoute}`,
      summary: { selectedRoute: v.submission.selectedRoute, proposals: v.submission.proposals.length, distinctStructures: v.submission.distinctStructures },
      ...(followUp !== undefined ? { followUp } : {}),
    }
  }
  return { applyRouteCompare, accepted }
}

function routeCompareCommand(over: { selectedRoute?: string; firstCharacterB?: number } = {}): string {
  const payload = {
    proposals: [
      {
        id: "route_a",
        firstCharacter: 1302,
        actions: [{ kind: "switchActive", defId: 1302 }, { kind: "useSkill", defId: 17031 }],
        rationale: "fastest pressure line",
        tradeoff: "folds to an early artifact answer",
      },
      {
        id: "route_b",
        firstCharacter: over.firstCharacterB ?? 1303,
        actions: [{ kind: "switchActive", defId: over.firstCharacterB ?? 1303 }, { kind: "playCard", defId: 332001 }],
        rationale: "artifact-first line",
        tradeoff: "one turn slower",
      },
    ],
    selectedRoute: over.selectedRoute ?? "route_a",
  }
  return JSON.stringify({ action: "route_compare", ...payload })
}

const DRAFT = JSON.stringify({ action: "draft", plan: { good: true } })
const FINAL = JSON.stringify({ action: "final", plan: { good: true } })

function base(over: Partial<Parameters<typeof runAgentLoop>[0]> = {}) {
  return {
    label: "author" as const,
    system: "SYS",
    initialUser: "USER",
    moduleBudget: 8,
    perTurnModuleLimit: 2,
    llm: LLM,
    resolveModules: emptyResolver(),
    check,
    ...over,
  }
}

describe("route_compare 协议行为", () => {
  it("受理 → 摘要进 stats.routeCompare，transcript 留原文，然后 draft/final（3 轮 = 3 次调用）", async () => {
    const fixture: Fixture = { calls: 0, prompts: [] }
    const { applyRouteCompare } = makeApply()
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 3,
      applyRouteCompare,
      responder: makeResponder([routeCompareCommand(), DRAFT, FINAL], fixture),
    })
    expect(outcome.status).toBe("final")
    // --turns 是真实调用上限：3 轮恰好 3 次调用，回问不抬高
    expect(outcome.stats.turns).toBe(3)
    expect(fixture.calls).toBe(3)
    expect(outcome.stats.freeRetries).toBe(0)
    expect(outcome.stats.routeCompare).toEqual({
      submitted: 1,
      rejected: 0,
      earlyDrafts: 0,
      lateRefusals: 0,
      accepted: true,
      admitted: true,
      status: "accepted",
      submittedAtTurn: 1,
      selectedRoute: "route_a",
      proposals: 2,
      distinctStructures: 2,
    })
    expect(outcome.stats.drafts).toBe(1)
    expect(outcome.stats.finalAttempts).toBe(1)
    expect(outcome.turns.map((t) => t.command)).toEqual(["route_compare", "draft", "final"])
    expect(outcome.turns[0].raw).toContain("selectedRoute")
    expect(outcome.turns[0].feedback).toContain("route_compare accepted")
    expect(outcome.turns[0].feedback).toContain("Next: submit draft, then final")
    // 对照占 1 轮（不是免费命令）
    expect(outcome.turns[0].freeRetry).toBeUndefined()
  })

  it("空正文不能从其他响应字段提交路线或释放骨架", async () => {
    const { applyRouteCompare, accepted } = makeApply("FOLLOW_UP_ONLY_AFTER_ACCEPTANCE")
    const history: string[] = []
    const outcome = await runAgentLoop({
      ...base(), maxTurns: 3, applyRouteCompare,
      responder: async (messages) => {
        history.push(JSON.stringify(messages))
        return { content: "", reasoningContent: routeCompareCommand(), finishReason: "length" }
      },
    })
    expect(accepted).toHaveLength(0)
    expect(outcome.stats.routeCompare).toMatchObject({ status: "missing", accepted: false, admitted: false })
    expect(outcome.stats.responseEvents.emptyResponses).toBe(3)
    expect(outcome.stats.reasoningOnly.salvaged).toBe(0)
    expect(outcome.turns.every(t => t.raw === "" && t.command === null && t.reasoning === undefined)).toBe(true)
    expect(history).toHaveLength(3)
    expect(history.join("")).not.toContain("FOLLOW_UP_ONLY_AFTER_ACCEPTANCE")
    expect(history.join("")).not.toContain("fastest pressure line")
  })

  it("可见提案保留，但后续不可见的 draft 或 final 不作为计划", async () => {
    const { applyRouteCompare, accepted } = makeApply()
    const script = [
      { content: routeCompareCommand(), reasoningContent: "OFFLINE_SENTINEL" },
      { content: "", reasoningContent: DRAFT },
      { content: "", reasoningContent: FINAL },
    ]
    const outcome = await runAgentLoop({
      ...base(), maxTurns: 3, applyRouteCompare, responder: async () => script.shift()!,
    })
    expect(accepted).toHaveLength(1)
    expect(outcome.stats.routeCompare?.selectedRoute).toBe("route_a")
    expect(outcome.result).toBeUndefined()
    expect(outcome.status).toBe("failed")
    expect(outcome.turns.map(t => t.command)).toEqual(["route_compare", null, null])
    expect(outcome.turns.every(t => t.reasoning === undefined)).toBe(true)
  })

  it("骨架段只在受理轮 feedback 出现；首轮 user 消息不含它（首轮给原始牌面）", async () => {
    const fixture: Fixture = { calls: 0, prompts: [] }
    const marker = "SKELETON-" + "X".repeat(5000)
    const { applyRouteCompare } = makeApply(marker)
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 3,
      applyRouteCompare,
      responder: makeResponder([routeCompareCommand(), DRAFT, FINAL], fixture),
    })
    expect(outcome.status).toBe("final")
    // 首轮调用（对照轮）的对话里没有任何骨架段
    const firstPrompt = fixture.prompts[0]
    expect(firstPrompt.some((m) => m.content.includes("SKELETON-"))).toBe(false)
    // 受理反馈整段释放，不截断
    expect(outcome.turns[0].feedback).toContain(marker)
    expect(outcome.turns[0].feedback.length).toBeGreaterThan(5000)
    // 之后的调用能看到它（对话历史）
    const secondPrompt = fixture.prompts[1]
    expect(secondPrompt.some((m) => m.content.includes(marker))).toBe(true)
  })

  it("三轮首轮字符串 ID 被拒，不邀请无法受理的重交；之后的草稿只作诊断", async () => {
    const fixture: Fixture = { calls: 0, prompts: [] }
    const { applyRouteCompare } = makeApply()
    const quotedIds = routeCompareCommand().replace(/("(?:firstCharacter|defId)":)(\d+)/g, '$1"$2"')
    const outcome = await runAgentLoop({
      ...base(), maxTurns: 3, applyRouteCompare,
      responder: makeResponder([quotedIds, DRAFT, FINAL], fixture),
    })
    const feedback = fixture.prompts[1].at(-1)!.content
    expect(feedback).toContain("firstCharacter must be a positive integer")
    expect(feedback).toContain("defId must be a positive integer")
    expect(feedback).not.toContain("Emit a corrected route_compare")
    expect(feedback).toContain("Do not resubmit")
    expect(feedback).toContain("NOT admitted as a discovery")
    expect(feedback).toContain("diagnostic")
    expect(outcome.stats.routeCompare).toMatchObject({ rejected: 1, submitted: 0, lateRefusals: 0, admitted: false })
    expect(outcome.stats.freeRetries).toBe(0)
    expect(fixture.calls).toBe(3)
  })

  it("被拒 → rejected 计数 + 逐条问题回注；纠正后受理（被拒不消耗额外调用）", async () => {
    const { applyRouteCompare } = makeApply()
    const bad = JSON.stringify({
      action: "route_compare",
      proposals: [{ id: "route_a", firstCharacter: 1302, actions: [{ kind: "useSkill", defId: 17031 }], rationale: "only one", tradeoff: "none" }],
      selectedRoute: "route_a",
    })
    const fixture: Fixture = { calls: 0, prompts: [] }
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 4,
      applyRouteCompare,
      responder: makeResponder([bad, routeCompareCommand(), DRAFT, FINAL], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(fixture.calls).toBe(4)
    expect(outcome.stats.freeRetries).toBe(0)
    expect(outcome.stats.routeCompare).toMatchObject({ submitted: 1, rejected: 1, accepted: true, admitted: true, status: "accepted" })
    expect(outcome.turns[0].feedback).toContain("route_compare rejected")
    expect(outcome.turns[0].feedback).toContain("at least 2 proposals")
    expect(fixture.prompts[1].at(-1)!.content).toContain("Emit a corrected route_compare on the next turn")
    // 被拒的对照不改工作树 ⇒ 不计被丢弃 attempt；attempt 只来自 draft + final
    expect(outcome.stats.counters.totalAttempts).toBe(2)
    expect(outcome.stats.counters.droppedAttempts).toBe(0)
  })

  it("先交 draft → 拒绝且**消耗轮次**（不免费回问），终态 out-of-order 且不准入", async () => {
    const fixture: Fixture = { calls: 0, prompts: [] }
    const { applyRouteCompare } = makeApply()
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 3,
      applyRouteCompare,
      responder: makeResponder([DRAFT, routeCompareCommand(), FINAL], fixture),
    })
    expect(fixture.calls).toBe(3)
    expect(outcome.stats.turns).toBe(3)
    expect(outcome.stats.freeRetries).toBe(0)
    // t1 draft 先于任何对照尝试 ⇒ 次序违规；t2 补交时只剩 1 轮 ⇒ 过迟。
    expect(outcome.stats.routeCompare).toMatchObject({ earlyDrafts: 1, lateRefusals: 1, accepted: false, admitted: false, status: "out-of-order" })
    // 第一次 draft 被次序闸拒绝：`stats.drafts` 沿用既有口径（计 draft 命令，含被拒），
    // 但它没有进入校验 ⇒ 计入 droppedAttempts。
    expect(outcome.stats.drafts).toBe(1)
    expect(outcome.turns[0].command).toBe("draft")
    expect(outcome.turns[0].freeRetry).toBeUndefined()
    expect(outcome.turns[0].feedback).toContain("rejected before any comparison")
    expect(outcome.turns[0].feedback).toContain("2 turns left")
    expect(outcome.turns[0].feedback).not.toMatch(/Submit `?route_compare/i)
    expect(outcome.turns[0].feedback).toContain("NOT admitted as a discovery")
    expect(outcome.stats.counters.droppedAttempts).toBeGreaterThanOrEqual(1)
  })

  it("轮次不够时拒绝受理且**消耗轮次**：too-late、不准入，调用数不超上限", async () => {
    const fixture: Fixture = { calls: 0, prompts: [] }
    const { applyRouteCompare } = makeApply()
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 3,
      applyRouteCompare,
      responder: makeResponder([
        JSON.stringify({ action: "request_modules", requests: [{ kind: "card_detail", id: 1 }] }),
        routeCompareCommand(),
        DRAFT,
        FINAL,
      ], fixture),
    })
    expect(fixture.calls).toBe(3)
    expect(outcome.stats.turns).toBe(3)
    expect(outcome.stats.freeRetries).toBe(0)
    expect(outcome.turns[0].feedback).toContain("Module request not served")
    expect(outcome.turns[0].feedback).toContain("NOT admitted as a discovery")
    expect(outcome.turns[0].feedback).not.toMatch(/submit `?route_compare/i)
    expect(outcome.stats.moduleRequests.total).toBe(0)
    expect(outcome.turns[0].feedback).not.toContain("CONTENT(")
    // 已尝试过对照（过迟）⇒ 之后的 draft 允许走正常校验（产物仅作诊断证据）
    expect(outcome.stats.routeCompare).toMatchObject({ submitted: 0, accepted: false, admitted: false, lateRefusals: 1, status: "too-late" })
    expect(outcome.stats.drafts).toBe(1)
    const refused = outcome.turns[1]
    expect(refused.command).toBe("route_compare")
    expect(refused.freeRetry).toBeUndefined()
    expect(refused.feedback).toContain("must leave one turn for the draft and one for the final")
    expect(refused.feedback).toContain("NOT admitted as a discovery")
  })

  it("首个受理即绑定：重复提交只计 rejected，不覆盖第一次", async () => {
    const fixture: Fixture = { calls: 0, prompts: [] }
    const { applyRouteCompare, accepted } = makeApply()
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 4,
      applyRouteCompare,
      responder: makeResponder([routeCompareCommand(), routeCompareCommand({ selectedRoute: "route_b" }), DRAFT, FINAL], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(fixture.calls).toBe(4)
    expect(accepted).toHaveLength(1)
    expect(accepted[0].selectedRoute).toBe("route_a")
    expect(outcome.stats.routeCompare).toMatchObject({ submitted: 1, rejected: 1, accepted: true })
    expect(outcome.turns[1].feedback).toContain("already accepted")
    expect(outcome.turns[1].feedback).toContain("binding")
  })

  it("对照随后补交也不能洗白次序违规（严格准入）", async () => {
    const fixture: Fixture = { calls: 0, prompts: [] }
    const { applyRouteCompare } = makeApply()
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 4,
      applyRouteCompare,
      responder: makeResponder([DRAFT, routeCompareCommand(), DRAFT, FINAL], fixture),
    })
    expect(outcome.status).toBe("final")
    expect(fixture.calls).toBe(4)
    expect(outcome.stats.routeCompare).toMatchObject({ accepted: true, admitted: false, earlyDrafts: 1, status: "out-of-order" })
  })

  it("未启用（v1 / reflect / 短 run）⇒ 协议错误且不写 stats.routeCompare", async () => {
    const outcome = await runAgentLoop({
      ...base(),
      maxTurns: 2,
      responder: makeResponder([routeCompareCommand(), DRAFT]),
    })
    expect(outcome.status).toBe("turn_cap_draft")
    expect(outcome.stats.routeCompare).toBeUndefined()
    expect(outcome.stats.protocolErrors).toBe(1)
    expect(outcome.turns[0].command).toBe("route_compare")
    expect(outcome.turns[0].feedback).toContain("route_compare is not enabled")
    expect(outcome.turns[0].feedback).not.toContain('"action":"route_compare"')
  })

  it("受理后的 draft/final 与既有路径逐字同形（不因对照改变校验语义）", async () => {
    const { applyRouteCompare } = makeApply()
    const withoutCompare = await runAgentLoop({
      ...base(),
      maxTurns: 3,
      responder: makeResponder([DRAFT, FINAL]),
    })
    const withCompare = await runAgentLoop({
      ...base(),
      maxTurns: 3,
      applyRouteCompare,
      responder: makeResponder([routeCompareCommand(), DRAFT, FINAL]),
    })
    expect(withCompare.status).toBe(withoutCompare.status)
    expect(withCompare.result).toEqual(withoutCompare.result)
    expect(withCompare.turns.at(-1)?.feedback).toBe(withoutCompare.turns.at(-1)?.feedback)
    expect(withCompare.stats.drafts).toBe(withoutCompare.stats.drafts)
    expect(withCompare.stats.finalAttempts).toBe(withoutCompare.stats.finalAttempts)
  })
})
