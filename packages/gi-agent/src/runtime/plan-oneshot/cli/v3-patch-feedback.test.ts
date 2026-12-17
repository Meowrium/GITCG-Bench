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
 * v3-patch-feedback 窄测试：V3 的 patch 回注只含「实际应用的 op 数 + 静态阻断诊断」，
 * 任何 base→next 静态回放 / 逐 op 断言 / opening 差值（未实打候选行为的预测）都不得出现。
 *
 * 两段：
 * 1. **纯函数行为**：输出形态、顺序（sequence 前置）、上限与截断计数；
 * 2. **真实 agent-loop 输入面**：用真 `runAgentLoop` + 假模型驱动一次 patch → final，
 *    取「模型下一轮实际收到的最后一条消息」作断言面（不是源码字符串）。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  V3_PATCH_BLOCKING_CAP,
  formatV3PatchFeedback,
  type V3PatchBlockingFinding,
} from "./v3-patch-feedback.js"
import { runAgentLoop, type AgentLoopLlmOptions, type HarnessChatMessage, type ModuleRequest, type PayloadCheck, type ServedModule } from "./agent-loop.js"

/** 反事实/预测类词汇：V3 回注里一个都不能出现（见文件头契约） */
const COUNTERFACTUAL_TOKENS = [
  "static replay verification",
  "hit-surface changes",
  "fallback rate",
  "stillMatched",
  "nowFallback",
  "opening",
  "→",
  "%",
]

function finding(path: string, message: string, kind = "card-face"): V3PatchBlockingFinding {
  return { path, message, kind }
}

describe("formatV3PatchFeedback（纯函数）", () => {
  it("只给 op 数时只有一行", () => {
    expect(formatV3PatchFeedback({ appliedOps: 3 })).toBe("patch applied: 3 op(s)")
  })

  it("无阻断诊断时不落 static lint 行（不送空行）", () => {
    const text = formatV3PatchFeedback({ appliedOps: 1, blocking: [] })
    expect(text).toBe("patch applied: 1 op(s)")
    expect(text).not.toContain("static lint")
  })

  it("阻断诊断按 lint 行渲染（path + message）", () => {
    const text = formatV3PatchFeedback({
      appliedOps: 2,
      blocking: [finding("global:5", "dead rule"), finding("global:7", "bad field")],
    })
    expect(text).toBe("patch applied: 2 op(s)\nstatic lint: global:5 dead rule; global:7 bad field")
  })

  it("sequence 类诊断前置（与 formatStaticLintLine 同口径）", () => {
    const text = formatV3PatchFeedback({
      appliedOps: 1,
      blocking: [finding("global:5", "card face"), finding("global:9", "broken chain", "sequence")],
    })
    expect(text).toContain("global:9 broken chain; global:5 card face")
  })

  it("超出上限时给截断计数（不静默丢）", () => {
    const many = Array.from({ length: V3_PATCH_BLOCKING_CAP + 3 }, (_, i) => finding(`global:${i}`, "x", "card-face"))
    const text = formatV3PatchFeedback({ appliedOps: 1, blocking: many })
    expect(text).toContain(`…(+3 more: card-face 3)`)
  })

  it("非法 op 数按 0 处理（不输出 NaN）", () => {
    expect(formatV3PatchFeedback({ appliedOps: Number.NaN })).toBe("patch applied: 0 op(s)")
    expect(formatV3PatchFeedback({ appliedOps: -2 })).toBe("patch applied: 0 op(s)")
  })

  it("输出里没有任何反事实/预测类词汇", () => {
    const text = formatV3PatchFeedback({
      appliedOps: 4,
      blocking: [finding("global:5", "dead rule"), finding("global:9", "broken chain", "sequence")],
    })
    for (const token of COUNTERFACTUAL_TOKENS) {
      expect(text, `不应出现 ${token}`).not.toContain(token)
    }
  })
})

// ── 真实 agent-loop 输入面 ────────────────────────────────────────────────

const LLM: AgentLoopLlmOptions = { maxTokens: 4096, temperature: 0.2, seed: 100, thinking: false, stream: false }

interface CapturedTurn {
  lastUserContent: string
}

function makeResponder(script: string[], captured: CapturedTurn[]) {
  let i = 0
  return async (messages: HarnessChatMessage[]) => {
    captured.push({ lastUserContent: String(messages.at(-1)?.content ?? "") })
    const content = script[Math.min(i, script.length - 1)]
    i++
    return { content, usage: { prompt_tokens: 10 * i, completion_tokens: i } }
  }
}

function makeResolver(): (reqs: ModuleRequest[]) => Promise<ServedModule[]> {
  return async (reqs) => reqs.map((req) => ({ key: String(req.kind), content: "CONTENT" }))
}

function okCheck(): PayloadCheck<{ good: boolean }> {
  return { ok: true, issues: [], result: { good: true } }
}

describe("V3 回注在真实 agent-loop 输入面（模型下一轮实际收到的消息）", () => {
  it("patch 合并后模型只看到 op 数与静态阻断诊断，看不到任何回放/断言/预测", async () => {
    const captured: CapturedTurn[] = []
    const outcome = await runAgentLoop({
      label: "reflect",
      system: "SYS",
      initialUser: "USER",
      moduleBudget: 12,
      perTurnModuleLimit: 4,
      llm: LLM,
      maxTurns: 3,
      resolveModules: makeResolver(),
      check: okCheck,
      applyPatch: async () => ({
        ok: true,
        issues: [],
        // 调用方（V3 臂）注入的就是这个装配器的输出
        statsNote: formatV3PatchFeedback({
          appliedOps: 3,
          blocking: [finding("global:5", "dead rule")],
        }),
      }),
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:5", when: [], reason: "r" }] }),
        JSON.stringify({ action: "final" }),
      ], captured),
    })
    expect(outcome.status).toBe("final")
    // 第 2 次调用 = patch 合并后的下一轮输入（这就是模型的真实输入面）
    const feedback = captured[1]!.lastUserContent
    expect(feedback).toContain("patch merged")
    expect(feedback).toContain("patch applied: 3 op(s)")
    expect(feedback).toContain("static lint: global:5 dead rule")
    for (const token of COUNTERFACTUAL_TOKENS) {
      expect(feedback, `下一轮输入不得含 ${token}`).not.toContain(token)
    }
  })

  it("对照：老口径的 formatPatchVerification 文本会带上回放差值（证明断言面有效）", async () => {
    // 用同一段回注通道喂一条「老口径」样本文本，确认上面的负断言不是恒真（Y 校验）
    const captured: CapturedTurn[] = []
    await runAgentLoop({
      label: "reflect",
      system: "SYS",
      initialUser: "USER",
      moduleBudget: 12,
      perTurnModuleLimit: 4,
      llm: LLM,
      maxTurns: 2,
      resolveModules: makeResolver(),
      check: okCheck,
      applyPatch: async () => ({
        ok: true,
        issues: [],
        statsNote: "static replay verification (corpus 10 points): fallback rate 50.0% → 20.0%",
      }),
      responder: makeResponder([
        JSON.stringify({ action: "patch", ops: [{ op: "revise", ruleRef: "global:5", when: [], reason: "r" }] }),
        JSON.stringify({ action: "final" }),
      ], captured),
    })
    const feedback = captured[1]!.lastUserContent
    // 老文本确实出现在输入面上 ⇒ 若 V3 误用老格式器，上面的负断言一定会红
    expect(feedback).toContain("static replay verification")
    expect(feedback).toContain("fallback rate")
  })
})

// ── reflect 侧接线（源码级：run-plan-reflect.ts 顶层 await main()，不可 import）────────

describe("run-plan-reflect 的 patch 回注接线", () => {
  const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "run-plan-reflect.ts"), "utf-8")

  it("V3 分支用 formatV3PatchFeedback，非 V3 仍用老格式器（默认路径零变）", () => {
    // 三处 patch 回注点（portfolio patch / 单树 patch / switch_route 嫁接）+ finalGate 兜底
    const v3Sites = SRC.split("args.evolutionV3 === true").length - 1
    expect(v3Sites).toBeGreaterThanOrEqual(3)
    expect(SRC).toContain("formatV3PatchFeedback({")
    // 老格式器仍在（非 V3 分支），且与 V3 分支同点：两种格式器不得各自漂移成两套判据
    expect(SRC).toContain("formatPatchVerification({")
    expect(SRC).toContain("formatPortfolioPatchVerification({")
    // op 数取的是**实际应用**的 op 数，不是模型提交数
    expect(SRC).toContain("appliedOps: applied.appliedOps.length")
    expect(SRC).toContain("appliedOps: applied.length")
    // 阻断诊断走 splitLintFindings 的 blocking 桶（advisory 不回注）
    expect(SRC).toContain("blocking: splitLintFindings(lint).blocking")
  })

  it("首轮 patch 引导文案与真实回注一致（V3 不再承诺 static-replay verification）", () => {
    expect(SRC).toContain('? "feeds back the applied op count and the blocking static diagnostics"')
    expect(SRC).toContain(': "feeds back static-replay verification"')
    expect(SRC).toContain("${patchFeedbackPromise}")
  })

  it("离线审计面照旧记录（回放读数只搬走模型输入，不丢审计）", () => {
    expect(SRC).toContain("recordPatchReplay(")
    expect(SRC).toContain("openingReplay: openingDiff,")
  })
})
