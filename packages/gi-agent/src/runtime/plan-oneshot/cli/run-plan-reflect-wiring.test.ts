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
 * run-plan-reflect 的**源码级接线测试**（2026-09-19 修复批：F9 / M12 / M2 / B10 / M1 / M9）。
 *
 * 为什么是源码级：`run-plan-reflect.ts` 顶层 `await main()`，一 import 就会执行 CLI
 * （parseArgs 直接 process.exit(1)），因此它的 parseArgs 与 main() 内的装配点**无法**
 * 被单测 import。本仓库既有先例 = `agent-loop.test.ts` 的 D1 接线测试
 * （recountArtifactCounters 的调用位置）。行为侧能单测的部分已尽量外移：
 * - 数值旗标解析 → `llm.ts` 的 `resolveMaxTokens` / `parsePositiveIntFlag` /
 *   `parseFiniteNumberFlag`（llm.test.ts 行为测）；
 * - `static lint:` 渲染 → `reflect-portfolio.ts` 的 `formatStaticLintLine`（行为测）；
 * - freeRetry 的轮次语义 → `agent-loop.ts`（agent-loop.test.ts 行为测）。
 * 本文件只钉"这些零件确实被接在 run-plan-reflect 的哪些位置"。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import type { DecisionValueInstance } from "../decision-value.js"
import type { PbViewState } from "../fields.js"
import type { ReplayCorpus, ReplayPoint } from "../plan-replay.js"
import { adoptionFeedbackOf, currentTreeOf, type CurrentTree } from "./decision-value-adoption.js"
import { v3SectionEnabled } from "./v3-evidence-input.js"
import {
  createAdoptionFeedbackResolver,
  witnessContextLoaderOf,
  witnessPointLookupOf,
  type WitnessPointOf,
} from "./decision-value-witness-replay.js"

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "run-plan-reflect.ts"), "utf-8").replace(/\r\n/g, "\n")

describe("F9：未知旗标 fail-fast + 数值旗标校验（接线测试）", () => {
  it("未知旗标在 usage 检查之前拦截（typo 必须被点名，而不是退化成 usage/静默默认值）", () => {
    const knownAt = SRC.indexOf("const KNOWN_REFLECT_FLAGS")
    const unknownAt = SRC.indexOf("!KNOWN_REFLECT_FLAGS.has(a)")
    const exitAt = SRC.indexOf("unknown flag: ${unknownFlags[0]}")
    const usageAt = SRC.indexOf("usage: plan:reflect")
    expect(knownAt).toBeGreaterThan(-1)
    expect(unknownAt).toBeGreaterThan(knownAt)
    expect(exitAt).toBeGreaterThan(unknownAt)
    expect(exitAt).toBeLessThan(usageAt)
    // 旗标全集必须覆盖本 CLI 的全部合法旗标（新增旗标时同步本集合 = 同一处）
    for (const flag of ["--run-dir", "--side", "--out", "--portfolio", "--round", "--evidence", "--temperature", "--seed", "--model", "--eval-suffix", "--turns", "--module-budget", "--per-turn-modules", "--patch", "--max-patch-ops", "--stream", "--max-tokens", "--thinking-effort", "--force", "--no-thinking", "--note-file", "--compression-prompt", "--sequence-fields", "--decision-discipline", "--option-sequences", "--strength-gate", "--v3-telemetry-tool", "--v3-telemetry-push", "--v3-telemetry-require-query"]) {
      expect(SRC, `${flag} 必须在 KNOWN_REFLECT_FLAGS 里`).toContain(`"${flag}"`)
    }
    // 方案 B P1：reflect 的 --option-sequences 是**校验侧**旗标（reflect 恒 v1 ⇒ 无 V2 段），
    // 必须真的进入 validateWithSequence 的选项（只解析不接线 = 静默 no-op）
    expect(SRC).toContain("optionSequences = parseOptionSequencesMode(get(\"option-sequences\"))")
    // 2026-12-04（V3 透传批）：校验点末尾多一个 `args.evolutionV3`（off ⇒ false = 旧行为等价）。
    expect(SRC).toContain("validateWithSequence(prepared.revised, validCtx, args.sequenceFields, args.optionSequences, args.evolutionV3, args.evolutionV4)")
    // 全部校验点（两处 prepared.revised + 三处收尾 finalized/plan）都带同一组尾参；
    // 漏一处 = 该路径静默丢掉 V3 判别 ⇒ 逐调用点机检，而不是只钉一处。
    const validationCallSites = SRC.split("validateWithSequence(").length - 1 - 1 // 减去函数定义那一处
    expect(SRC.match(/args\.sequenceFields, args\.optionSequences, args\.evolutionV3(?:, args\.evolutionV4)?\)/g)).toHaveLength(validationCallSites)
    expect(SRC).toContain("validateWithSequence(fin.plan, validCtxOf(fin.plan), args.sequenceFields, args.optionSequences, args.evolutionV3)")
    // 方案 B P2：同一旗标同时是**提示词侧**门控（⑫ reflect-script-readout）——
    // one-shot 与 harness 两条路径都必须接线（漏一处 = 该路径静默无读数片段）。
    // L1-4（2026-10-09）：证据口径先经 promptVariantMode 翻译成"提示词家族"两值
    // （oracle-lite → oracle 家族）⇒ 断言同时盯住翻译点仍在（否则 oracle-lite 会掉进
    // oracle-free 变体，与其"注入聚合读数"的实际形态矛盾）。
    expect(SRC).toContain("promptVariantMode,")
    expect(SRC).toContain("oneShotSystemPrompt(promptVariantMode(args.evidence), args.compressionPrompt, args.sequenceFields, args.decisionClauses, args.optionSequences, args.evolutionV3, args.evolutionV4 === true, args.v3TelemetryTool === true || args.v3TelemetryPush === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true)")
    expect(SRC).toContain("args.patch, promptVariantMode(args.evidence), args.compressionPrompt, args.sequenceFields, args.decisionClauses, args.optionSequences, args.routeAudit, args.evolutionV3, args.evolutionV4 === true, args.v3TelemetryTool === true || args.v3TelemetryPush === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true)")
  })

  it("--temperature / --turns / --max-tokens 一律走校验通道（不再 Number() 直通）", () => {
    expect(SRC).toContain('parseFiniteNumberFlag("--temperature", get("temperature"), 0.2)')
    expect(SRC).toContain('parsePositiveIntFlag("--turns", get("turns"), 1)')
    // CG-L5-06（2026-10-23）：上限经 `resolveMaxTokensDetail` 解析，数值与出处（cli/env/fallback）
    // 分别写 `sampling.maxTokens` / `sampling.maxTokensSource`。
    expect(SRC).toContain('resolveMaxTokensDetail(get("max-tokens"), get("model"), DEFAULT_REFLECT_MAX_TOKENS)')
    expect(SRC).toContain("maxTokensSource = maxTokensDetail.source")
    // 旧形态（NaN 直通）必须已被替换掉
    expect(SRC).not.toContain('temperature: Number(get("temperature")')
    expect(SRC).not.toContain('turns: Number(get("turns")')
    // 校验块失败即 exit 1（与既有的三个 mode 解析同形态）
    const blockAt = SRC.indexOf('parseFiniteNumberFlag("--temperature"')
    expect(SRC.slice(blockAt, blockAt + 700)).toContain("process.exit(1)")
  })
})

describe("--v3-telemetry-require-query：opt-in 一次性 final 重定向接线（接线测试）", () => {
  it("旗标进入 KNOWN_REFLECT_FLAGS，并与原有两个 telemetry 旗标并列保留", () => {
    expect(SRC).toContain('"--v3-telemetry-tool", "--v3-telemetry-push"')
    const knownFlags = SRC.slice(SRC.indexOf("const KNOWN_REFLECT_FLAGS"), SRC.indexOf("function parseArgs"))
    expect(knownFlags).toContain('"--v3-telemetry-require-query"')
  })

  it("parse 读取旗标、过 assertV3TelemetryGate 并只在 true 时落到 ReflectArgs", () => {
    expect(SRC).toContain('const v3TelemetryRequireQuery = args.includes("--v3-telemetry-require-query")')
    expect(SRC).toContain("assertV3TelemetryGate({ v3TelemetryTool, v3TelemetryPush, v3TelemetryRequireQuery, v3Sandbox, evolutionV3 })")
    expect(SRC).toContain("...(v3TelemetryRequireQuery ? { v3TelemetryRequireQuery } : {})")
  })

  it("checkpoint 段把 requireQuery 传入（缺省 false ⇒ 旧提示词逐字节不变）", () => {
    expect(SRC).toContain("v3TelemetryCheckpointSection(args.v3TelemetryTool === true, args.v3TelemetryRequireQuery === true)")
  })

  it("finalGate 最顶部：一次性重定向只在 telemetryTool+requireQuery+未退回过+0 查询+remaining>=1 时触发", () => {
    const gateAt = SRC.indexOf("finalGate: args.patch")
    expect(gateAt).toBeGreaterThan(-1)
    const redirectAt = SRC.indexOf("telemetryFinalRedirects += 1")
    expect(redirectAt).toBeGreaterThan(gateAt)
    // 必须在 finalGate 的零修订检查 / portfolio 分支之前（先于一切既有裁决）
    const portfolioAt = SRC.indexOf("if (workingPortfolio !== null) {", gateAt)
    expect(portfolioAt).toBeGreaterThan(redirectAt)
    const condition = SRC.slice(gateAt, redirectAt)
    expect(condition).toContain("args.v3TelemetryTool === true")
    expect(condition).toContain("args.v3TelemetryRequireQuery === true")
    expect(condition).toContain("telemetryFinalRedirects === 0")
    expect(condition).toContain("(sandboxHandler?.snapshot().telemetryCallsUsed ?? 0) === 0")
    expect(condition).toContain("(pos?.remaining ?? 0) >= 1")
    const redirectBlock = SRC.slice(gateAt, portfolioAt)
    expect(redirectBlock).toContain('report: "telemetry query required once before finalizing (telemetryCallsUsed=0)"')
    expect(redirectBlock).toContain("Finalization paused once: no E_r telemetry query has been executed yet (telemetryCallsUsed=0/2).")
    expect(redirectBlock).toContain("query_temporal_aliasing")
    expect(redirectBlock).toContain("query_shadowing_and_oscillation")
    expect(redirectBlock).toContain("query_subtree_conflicts")
    expect(redirectBlock).toContain("split_rule")
    expect(redirectBlock).toContain("demote_to_intent")
    // finalGate 签名拿到位置读数
    expect(SRC).toContain("? async (candidate, pos) => {")
  })

  it("telemetryFinalRedirects 在 runAgentLoop 前声明，并按可选键写进 stats.telemetry", () => {
    const declAt = SRC.indexOf("let telemetryFinalRedirects = 0")
    expect(declAt).toBeGreaterThan(-1)
    expect(declAt).toBeLessThan(SRC.indexOf("const outcome = await runAgentLoop<ReflectCandidate>"))
    expect(SRC).toContain("...(args.v3TelemetryRequireQuery === true ? { finalRedirects: telemetryFinalRedirects } : {})")
  })
})

describe("M12：--patch 与 --turns ≤ 1 组合 fail-fast（接线测试）", () => {
  it("启动即拦截，且文案点明需要 --turns ≥ 2", () => {
    const at = SRC.indexOf("if (patch && turns <= 1)")
    expect(at).toBeGreaterThan(-1)
    const block = SRC.slice(at, at + 400)
    expect(block).toContain("--patch 需要 --turns ≥ 2")
    expect(block).toContain("process.exit(1)")
    // 拦截必须早于 harness 分支（turns > 1 才会用 patch 协议），否则等于没拦
    expect(at).toBeLessThan(SRC.indexOf("if (args.turns > 1) {"))
  })
})

describe("M2：overwritePatches 确认闸标 freeRetry（接线测试）", () => {
  it("确认闸返回 freeRetry: true（免费重试），而非普通失败", () => {
    const at = SRC.indexOf("adopting it overwrites the previously merged")
    expect(at).toBeGreaterThan(-1)
    // 同一 return 里必须带 freeRetry
    const start = SRC.lastIndexOf("return { ok: false", at)
    expect(start).toBeGreaterThan(-1)
    expect(SRC.slice(start, at)).toContain("freeRetry: true")
    // 指引必须同时给两条出路（确认重发 / 继续 patch）
    const block = SRC.slice(at, at + 700)
    expect(block).toContain('"overwritePatches": true')
    expect(block).toContain("patch / switch_route")
  })
})

describe("B10：兜底路径不得硬写 adoptedDraftTurn（接线测试）", () => {
  it("run-plan-reflect 全文件零处写 stats.adoptedDraftTurn（只有 agent-loop 的 draft 分支能写）", () => {
    expect(SRC).not.toContain("adoptedDraftTurn =")
    // 兜底仍要把 terminatedBy 改成 turn_cap_draft 并清 error（语义不变）
    const fallbackAt = SRC.indexOf("let finalResult = outcome.result")
    expect(fallbackAt).toBeGreaterThan(-1)
    const block = SRC.slice(fallbackAt, fallbackAt + 2000)
    expect(block).toContain('outcome.stats.terminatedBy = "turn_cap_draft"')
    // patch 兜底 = 产物是累计 patch，不是 draft ⇒ 该键保持缺省
    expect(block).toContain("B10")
  })
})

describe("方案 B P1：回放/零命中声明键集必须排除脚本步键（接线测试）", () => {
  it("refs 两分支都走 collectReplayDeclaredRuleKeys（脚本键不进零命中告警 = 无假死脚本）", () => {
    // 切分点（附录 B-3 / §5.4）：trace/verdict 白名单侧用 collectRuleKeys（含脚本键），
    // 回放/零命中侧必须用 collectReplayDeclaredRuleKeys（排除 `intent:<id>:script:<k>`），
    // 否则含脚本计划会出 `hits=0 / thenMiss=0` 的"死脚本"假信号，把模型引向删脚本。
    // 2026-12-04（V3 透传批）：两分支都多传一个 V3 选项对象 `v3`（off 态 = `{}` ⇒ 展开 no-op，
    // 与旧的单参调用逐字节同义；定义见 run-plan-reflect.ts 的 `const v3 = args.evolutionV3 ? … : {}`）。
    expect(SRC).toContain('[...collectReplayDeclaredRuleKeys(g.plan, { kind: "general" }, v3)]')
    expect(SRC).toContain('refs.push(...collectReplayDeclaredRuleKeys(singlePlan, { kind: "single", label: singleLabel }, v3))')
    expect(SRC).toContain("return collectReplayDeclaredRuleKeys(plan)")
    expect(SRC).toContain("const v3 = args.evolutionV3 ? { evolutionV3: true } : {}")
    // 旧形态（脚本键混进零命中告警）必须已消失
    expect(SRC).not.toContain("collectRuleKeys(g.plan")
    expect(SRC).not.toContain("return collectRuleKeys(plan)")
  })
})

describe("M1：零命中拆两类（接线测试）", () => {
  it("shadowedZeroHit 以容忍缺省的形态读取，且从 neverMatched 里剔除", () => {
    expect(SRC).toContain("(buckets as { shadowedZeroHit?: string[] }).shadowedZeroHit ?? []")
    expect(SRC).toContain("buckets.neverMatched.filter((ref) => !shadowedSet.has(ref))")
    expect(SRC).toContain("when satisfiable but always outranked by higher-priority rules (review priority or merge — do NOT treat as dead)")
    // 旧行保留（真正 when 从未为真的规则）——不得整段替换成新行
    expect(SRC).toContain('Zero-hit rule warning (perRuleHits=0 with no then-miss record at all')
    // 静态求值高估方向的免责声明（读 plan.flag.X == false 的规则假阳性）
    expect(SRC).toContain("can over-count rules that read plan.flag.X == false")
  })

  it("whenTrueRefs 证据在**统计段之前**装配（顺序陷阱），且按链形状分派", () => {
    const evidenceAt = SRC.indexOf("const whenTrueRefsByGroup")
    const bucketsAt = SRC.indexOf("const buckets = zeroHitBuckets(")
    const statsAt = SRC.indexOf("const statsParts: string[] =")
    const portfolioRefsAt = SRC.indexOf("whenTrueRefsByGroup[i] = replayWhenTrueRefs(")
    const singleRefsAt = SRC.indexOf("whenTrueRefsByGroup[i] = refs")
    const legacyLoaderAt = SRC.indexOf("const moduleCtxBase = () => ({")
    const harnessAt = SRC.indexOf("if (args.turns > 1) {")
    // 顺序：moduleCtxBase（惰性资源构造依赖）→ whenTrueRefs → 统计段 → harness 分支
    expect(legacyLoaderAt).toBeGreaterThan(-1)
    expect(evidenceAt).toBeGreaterThan(legacyLoaderAt)
    for (const refsAt of [singleRefsAt, portfolioRefsAt]) {
      expect(refsAt).toBeGreaterThan(evidenceAt)
      expect(statsAt).toBeGreaterThan(refsAt)
    }
    expect(bucketsAt).toBeGreaterThan(statsAt)
    expect(harnessAt).toBeGreaterThan(bucketsAt)
    // 证据只在 agentic + engine-only / oracle-lite 臂取（两者同一条"不读逐点"路径；
    // 一-shot / oracle 不为它新增语料装载）
    expect(SRC.slice(evidenceAt, evidenceAt + 400)).toContain("if ((engineOnly || oracleLite) && args.turns > 1) {")
    // 单树 = { general }（无 layered）；portfolio = { general, single?, layered: true }（与 refs 同链形状）
    expect(SRC).toContain("replayPlanWhenTrueRefs(g.plan, corpus, gd)")
    expect(SRC).toContain("replayWhenTrueRefs({")
    expect(SRC).toContain("layered: true,")
    // 求值失败必须降级（不阻断启动）
    expect(SRC).toContain("遮蔽证据（whenTrueRefs）求值失败，回落旧口径")
    // 第 4 参按「有证据才传」传（无证据 = 旧口径）
    expect(SRC).toContain("whenTrueRefsByGroup[i] !== undefined ? { whenTrueRefs: whenTrueRefsByGroup[i] } : undefined")
  })
})

describe("L1-4 oracle-lite 接线测试（只读聚合读数；逐点明细物理不可达）", () => {
  it("三模式取值校验 / 分支断言 / 聚合段注入 / 下游口径翻译 / 与 --eval-suffix 兼容", () => {
    // ① 旗标取值：三值（oracle | oracle-lite | engine-only）
    expect(SRC).toContain('evidenceRaw !== "oracle" && evidenceRaw !== "oracle-lite" && evidenceRaw !== "engine-only"')
    expect(SRC).toContain("[--evidence oracle|oracle-lite|engine-only]")
    // ② 泄漏断言按模式分支（唯一判据在 evidence-extract.checkEvidenceHygiene；此处不许各自实现）
    expect(SRC).toContain("await checkEvidenceHygiene(dir, args.evidence)")
    expect(SRC).not.toContain("await findOracleArtifacts(dir)")
    // ③ 聚合读数段：装配 + 首轮 user 消息注入（非 oracle-lite 臂恒空串 ⇒ 旧臂字节不变）
    expect(SRC).toContain("extractOracleLiteReadout(g.dir, args.side, {")
    // ②b（2026-10-09 收尾批）：portfolio 形态传 options（逐组 × 逐层），单树臂不传 ⇒ 渲染逐字节不变
    expect(SRC).toContain("oracleLiteSection = formatOracleLiteAggregateSection(")
    expect(SRC).toContain("oracleLitePortfolio !== undefined ? { portfolio: oracleLitePortfolio } : undefined")
    expect(SRC).toContain('${oracleLiteSection !== "" ? `${oracleLiteSection}\\n\\n` : ""}')
    // ④ 下游只认两值的组件（modules / plan-replay）必须经**同一翻译点**取口径（零泄漏面）
    expect(SRC).toContain("const pointwiseEvidence = downstreamPointwiseMode(args.evidence)")
    expect(SRC).toContain("evidence: pointwiseEvidence,")
    expect(SRC).toContain("{ evalSuffix: args.evalSuffix, evidence: pointwiseEvidence }")
    // ⑤ 逐点面渲染按三值口径取数（extract* 自己判：oracle-lite ≡ engine-only）
    expect(SRC).toContain("evidence: args.evidence,")
    // ⑥ --eval-suffix 只与 engine-only 互斥（oracle-lite 用它选聚合产物后缀）
    expect(SRC).toContain('if (evidence === "engine-only" && get("eval-suffix") !== undefined) {')
    // ⑦ 与 --strength-gate 正交：闸只接在 finalGate 单树分支，与本臂无引用关系
    expect(SRC).toContain('if (strengthGate === "on" && !patch) {')
  })
})

describe("M10：replay-report JSON 透传语料缺口（接线测试）", () => {
  it("三处 recordPatchReplay 都带 corpusDiagnostics（legacy 单树 / portfolio 逐组 / 换轴）", () => {
    const sites = SRC.split("recordPatchReplay(").length - 1
    expect(sites).toBe(3)
    expect(SRC).toContain("corpusDiagnostics: corpusDiagnosticsRecord(baseReplay.corpusDiagnostics, nextReplay.corpusDiagnostics)")
    expect(SRC).toContain("corpusDiagnostics: portfolioCorpusDiagnosticsRecord(groups.map((g) => ({")
    // 3 处 recordPatchReplay 调用点里至少有 2 处带 corpusDiagnostics 字段（单树 + 换轴同形 + portfolio 一处）
    const withDiagnostics = SRC.split("recordPatchReplay(").filter((chunk) => chunk.slice(0, 900).includes("corpusDiagnostics:")).length
    expect(withDiagnostics).toBeGreaterThanOrEqual(3)
  })
})

describe("M9：portfolio patch 路径的 validate warnings 回注（接线测试）", () => {
  it("分层核验 warnings 与单树同口径上屏（; advisory warnings: …）", () => {
    expect(SRC).toContain("const validationWarnings: string[] = []")
    expect(SRC).toContain("validationWarnings.push(...v.warnings.map((w) => `single:${s.label} ${w.path} ${w.message}`))")
    expect(SRC).toContain("validationWarnings.push(...gv.warnings.map((w) => `general ${w.path} ${w.message}`))")
    expect(SRC).toContain("const warnNote = validationWarnings.length > 0 ? `; advisory warnings: ${validationWarnings.join(\"; \")}` : \"\"")
    // portfolio 的 statsNote 必须真的带上该段（否则收集了也不回注）
    const portfolioReturnAt = SRC.indexOf("merged general rules=")
    expect(portfolioReturnAt).toBeGreaterThan(-1)
    expect(SRC.slice(portfolioReturnAt, portfolioReturnAt + 600)).toContain("${warnNote}")
  })
})

describe("L1-4 强度闸（--strength-gate off|on，缺省 off）接线测试", () => {
  it("旗标走 F9 校验通道：缺省 off；on 必须绑 --patch（否则启动即拦）", () => {
    expect(SRC).toContain('strengthGate = parseStrengthGateMode(get("strength-gate"))')
    const at = SRC.indexOf("if (strengthGate === \"on\" && !patch)")
    expect(at).toBeGreaterThan(-1)
    const block = SRC.slice(at, at + 400)
    expect(block).toContain("--strength-gate on 需要 --patch")
    expect(block).toContain("process.exit(1)")
    // 拦截必须在 harness 分支之前（finalGate 只在 turns > 1 里存在）
    expect(at).toBeLessThan(SRC.indexOf("if (args.turns > 1) {"))
    // usage 必须列该旗标（否则 f9 的 typo 文案指不到正例）
    expect(SRC).toContain("[--strength-gate off|on")
  })

  it("闸接在 finalGate 的两个分支、都在零修订检查之后；rejected 拒、inconclusive 留痕", () => {
    const gateStart = SRC.indexOf("finalGate: args.patch")
    const gateEnd = SRC.indexOf(": undefined,", gateStart)
    expect(gateStart).toBeGreaterThan(-1)
    expect(gateEnd).toBeGreaterThan(gateStart)
    const gateSrc = SRC.slice(gateStart, gateEnd)
    // 单树分支：逐组请求 = reflect 的证据组（多 run-dir 时逐组一个请求）
    expect(gateSrc).toContain("strengthGateRequestsOf({")
    // 2026-10-10 基建缺陷修复：组构造异步化——逐组先从证据 run 目录解析对手牌表再构造请求
    // （baseline 对手的目录推不出对手牌表 ⇒ 修复前闸必然 fail-fast，见 RUN-LOG §4.3）
    expect(gateSrc).toContain("groups: await strengthGateGroupsOf()")
    expect(SRC).toContain("readGateOpponentDeck({ runDir: g.dir, side: args.side, basePlanId: g.plan.planId })")
    // 分支切分点：portfolio 分支 = [portfolio 分支开头, 单树 noRevision 检查)
    const portfolioAt = gateSrc.indexOf("if (workingPortfolio !== null) {")
    const noRevisionAt = gateSrc.indexOf("const noRevision")
    expect(portfolioAt).toBeGreaterThan(-1)
    expect(noRevisionAt).toBeGreaterThan(portfolioAt)
    const portfolioBranch = gateSrc.slice(portfolioAt, noRevisionAt)
    const singleBranch = gateSrc.slice(noRevisionAt)
    // ②a（2026-10-09 收尾批）：portfolio 分支**也**接闸（逐组 × 逐层请求 + 同一条汇总裁决）
    expect(portfolioBranch).toContain("strengthGatePortfolioRequestsOf({")
    expect(portfolioBranch).toContain("groups: await strengthGatePortfolioGroupsOf(current)")
    expect(portfolioBranch).toContain("gateFinalPass({ mode: \"on\", requests: portfolioGate.requests, unchanged: portfolioGate.unchanged })")
    // 零修订（portfolioId 相同）先被拦掉 ⇒ 无测量对象（顺序硬约束）
    expect(portfolioBranch.indexOf("currentId === initialPortfolioId")).toBeLessThan(portfolioBranch.indexOf("gateFinalPass("))
    // 单树分支：零修订（planId 相同）先被拦掉，再跑闸
    expect(singleBranch.indexOf("const noRevision")).toBeLessThan(singleBranch.indexOf("gateFinalPass("))
    // 两个分支都：off 缺省零行为差（连请求都不构造）+ 报告经 appendGateReport 拼接 + rejected 拒
    expect(gateSrc.split(': await gateFinalPass({ mode: "off", requests: [] })').length - 1).toBe(2)
    expect(gateSrc.split("appendGateReport([").length - 1).toBe(2)
    expect(gateSrc.split("if (!strength.pass) return { passed: false, report }").length - 1).toBe(2)
    // 留痕：仅 inconclusive（adoptionNote 缺省 ⇒ 变量保持 null）
    expect(gateSrc.split("strengthGateAdoptionNote = strength.adoptionNote ?? null").length - 1).toBe(2)
    // 闸只在显式 on 时打 console 行（off 臂零新增输出）
    expect(gateSrc).toContain('if (args.strengthGate === "on") {')
    expect(gateSrc).toContain("N≥${STRENGTH_GATE_DEFAULTS.minPairs}")
    // 单树臂的请求构造仍是逐组（不是组×层）；portfolio 层化的请求构造只能在 portfolio 分支里
    expect(singleBranch).toContain("strengthGateRequestsOf({")
    expect(singleBranch).not.toContain("strengthGatePortfolioRequestsOf")
  })

  it("留痕真的进产物：单树走 landReflectAgenticPlan、portfolio 走 landPortfolioOutputs（逐层）", () => {
    expect(SRC).toContain("let strengthGateAdoptionNote: string | null = null")
    const landingAt = SRC.indexOf("await landReflectAgenticPlan(args.out, {")
    expect(landingAt).toBeGreaterThan(-1)
    expect(SRC.slice(landingAt, landingAt + 600)).toContain("...(strengthGateAdoptionNote !== null ? { adoptionNote: strengthGateAdoptionNote } : {})")
    // ②a：portfolio 落盘闸也吃同一变量（逐层写 sampling.adoptionNote；旧告警已随接线删除）
    const portfolioLandingAt = SRC.indexOf("await landPortfolioOutputs({")
    expect(portfolioLandingAt).toBeGreaterThan(-1)
    expect(SRC.slice(portfolioLandingAt, portfolioLandingAt + 800)).toContain("...(strengthGateAdoptionNote !== null ? { adoptionNote: strengthGateAdoptionNote } : {})")
    expect(SRC).not.toContain("[strength-gate warn] portfolio 模式未接强度闸")
  })
})

describe("B3/B4：覆盖账与落盘来源（接线测试）", () => {
  it("两处覆盖点都先判定稿源再记账（裸 final 不记账、不归零、不改来源）", () => {
    // 判定单点在 replay-report.ts（三分支单测在 replay-report.test.ts）：两处覆盖点各调一次
    expect(SRC.split("classifyFinalAdoption(barePatchFinal, appliedPatchOps)").length - 1).toBe(2)
    let from = 0
    for (let i = 0; i < 2; i++) {
      const at = SRC.indexOf("const adoption = classifyFinalAdoption(barePatchFinal, appliedPatchOps)", from)
      expect(at).toBeGreaterThan(-1)
      const block = SRC.slice(at, at + 400)
      // B4 勘误：记账 / 来源改写 / 归零必须**全部**在 overwriteDraft 分支内（裸 final 一律跳过）
      expect(block).toContain('if (adoption.kind === "overwriteDraft") {')
      expect(block).toContain("overwrittenPatchOps += adoption.coveredAppliedOps")
      expect(block).toContain('finalSource = "overwriteDraft"')
      expect(block).toContain("appliedPatchOps = 0")
      // 记账必须在归零之前（归零后该量就查不到了）
      expect(block.indexOf("overwrittenPatchOps +=")).toBeLessThan(block.indexOf("appliedPatchOps = 0"))
      from = at + 10
    }
    // 旧形态（裸 final 与全量稿同路：无条件记账）必须已被替换掉
    expect(SRC).not.toContain("overwrittenPatchOps += appliedPatchOps")
    // 裸 final 的准入闸走同一判定家族的纯函数（三分支 ② 在此收口：无累计修订 ⇒ 拒收、不落键）
    expect(SRC).toContain("bareFinalHasAccumulatedRevision({")
    expect(SRC).toContain("patchVerdicts: patchVerdicts.length,")
    expect(SRC).toContain("routeSwitchUnits: routeVerdicts.length,")
    expect(SRC).not.toContain("patchVerdicts.length > 0 || appliedPatchOps > 0 || routeVerdicts.length > 0")
    // patch 合并 / 换轴三条塑造工作树的路径都把来源记回 patches
    expect(SRC.split('finalSource = "patches"').length - 1).toBe(3)
  })

  it("收尾把两键写进两处产物；既有 totalAppliedOps 不被本批改写", () => {
    expect(SRC).toContain("recordOverwriteCoverage(replayReport, overwrittenPatchOps, finalSource)")
    expect(SRC).toContain("outcome.stats.overwrittenAppliedOps = overwrittenPatchOps")
    expect(SRC).toContain("outcome.stats.finalSource = finalSource")
    // 既有键保留不动（B3 口径：只加增量键，旧产物兼容）
    expect(SRC).not.toContain("report.totalAppliedOps =")
    // 记账只在 patch 模式（replayReport !== null）且确有修订时落键
    expect(SRC).toContain("if (replayReport !== null && finalSource !== undefined) {")
  })
})

describe("L1-4 解决方案 2：结果指标 claim 的两层求值接线测试", () => {
  it("过程指标仍在合并处即时求值，且**不带结果读数**（合并路径上结果指标只能是 deferred）", () => {
    // 两条 patch 核验路径（portfolio / legacy 单树）都用 evaluateMeshClaims(claims, contexts)
    const sites = SRC.split("evaluateMeshClaims(").length - 1
    expect(sites).toBe(2)
    for (const chunk of SRC.split("evaluateMeshClaims(").slice(1)) {
      expect(chunk.slice(0, 160)).toContain("meshClaimContexts)")
    }
    // 合并热路径上不得出现 `{ result:`（否则就是把配对读数塞进了合并求值）
    expect(SRC).not.toContain("meshClaimContexts, { result:")
    expect(SRC).not.toContain("meshClaimContexts,{ result:")
  })

  it("claim 读取对 op 类型**无过滤**（顶层段 op 的 claim 与规则 op 走同一通道；2026-10-11 修复批②）", () => {
    // 2026-10-11 修复批②：`revise_budget` / `revise_values` 这类**顶层段 op** 是强度修订的唯一
    // 载体（"删/改 budget 配额"此前无 op 可表达 ⇒ 结果指标 claim 结构上无处可挂，实测 27 条
    // verdict claim 全省略、resultClaims 从未产生）。本守卫钉住两条读侧判据：
    // ① run-plan-reflect 两处都按 `appliedOps[].falsifiableClaim` 逐 op 取 claim（**不筛 op 类型**）
    //    ⇒ 新 op 的 claim 自动进同一求值 / 落档链路；
    // ② replay-report 的 `recordResultClaims` 只按 `granularity === "result"` 过滤（不按 op 类型）
    //    ⇒ 顶层段 op 的 `plan.winRate` / `plan.avgRounds` 与规则 op 同待遇（deferred → 回填）。
    const sites = SRC.split("applied.appliedOps.map((o) => o.falsifiableClaim)").length - 1
    expect(sites).toBe(2)
    expect(SRC).not.toMatch(/appliedOps\.filter\([^)]*\.op\s*===/)
    const reportSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "replay-report.ts"), "utf-8")
    const recordAt = reportSrc.indexOf("export function recordResultClaims(")
    expect(recordAt).toBeGreaterThan(-1)
    const body = reportSrc.slice(recordAt, recordAt + 400)
    expect(body).toContain('p.meshClaims ?? []).filter((c) => c.granularity === "result")')
    expect(body).not.toContain(".op ===")
  })

  it("结果指标的第二层：落盘前用配对读数回填（两处 landing 各一次，且逐处传落盘树 planId）", () => {
    expect(SRC).toContain('import { evaluateMeshClaims, formatMeshClaimNote, resultReadingOfGate, type MeshClaimContext } from "../mesh-claims.js"')
    expect(SRC).toContain("recordResultClaims,")
    // 唯一构造点：读数只在「闸裁决所测 planId == 落盘树 planId」时采用（陈旧性闸）
    const helperAt = SRC.indexOf("const backfillResultClaimsOf = (landedPlanId: string | null): void => {")
    expect(helperAt).toBeGreaterThan(-1)
    const helper = SRC.slice(helperAt, helperAt + 600)
    expect(helper).toContain("strengthGateMeasuredPlanId !== null && strengthGateMeasuredPlanId === landedPlanId")
    expect(helper).toContain("fresh ? resultReadingOfGate(strengthGateDecision) : null")
    expect(helper).toContain("recordResultClaims(replayReport,")
    // 两处 writeExtraSidecars 都先回填再写盘（单树 / portfolio）
    const writes = SRC.split("writeExtraSidecars: () => {").length - 1
    expect(writes).toBe(2)
    for (const chunk of SRC.split("writeExtraSidecars: () => {").slice(1)) {
      const head = chunk.slice(0, 500)
      expect(head).toContain("backfillResultClaimsOf(")
      expect(head.indexOf("backfillResultClaimsOf(")).toBeLessThan(head.indexOf("return writeReplayReport("))
    }
    expect(SRC).toContain("backfillResultClaimsOf(finalResult?.revised.planId ?? null)")
    expect(SRC).toContain("backfillResultClaimsOf(finalResult?.workingPortfolio?.general.planId ?? null)")
  })

  it("裁决留痕：闸 decision 与所测 planId 在同一处记录（off ⇒ decision null ⇒ 保持 deferred）", () => {
    expect(SRC).toContain("let strengthGateDecision: StrengthGateDecision | null = null")
    expect(SRC).toContain("let strengthGateMeasuredPlanId: string | null = null")
    // 两个分支（portfolio 层化 / 单树）都在闸裁决处同点记录所测 planId：
    // ②a 起 portfolio 分支也产读数（portfolio 的 `candidate.revised` = general 层树，
    // 与 landing 侧回填锚点 `workingPortfolio.general.planId` 同源）。
    const sites = SRC.split("strengthGateDecision = strength.decision").length - 1
    expect(sites).toBe(2)
    let from = 0
    for (let i = 0; i < 2; i++) {
      const at = SRC.indexOf("strengthGateDecision = strength.decision", from)
      expect(at).toBeGreaterThan(-1)
      const block = SRC.slice(at, at + 300)
      expect(block).toContain("strengthGateMeasuredPlanId = strength.decision === null ? null : candidate.revised.planId")
      // 两处都在 finalGate 内、且都在 appendGateReport 之前（同点记录，不跨点搬运）
      expect(at).toBeGreaterThan(SRC.indexOf("finalGate: args.patch"))
      expect(at).toBeLessThan(SRC.indexOf("appendGateReport([", at))
      from = at + 10
    }
    expect(SRC).toContain("backfillResultClaimsOf(finalResult?.workingPortfolio?.general.planId ?? null)")
  })
})

describe("③ fix3b：弃牌自相残杀回注闸接进 **patch 合并路径**（接线测试）", () => {
  it("applyPatch 签名收 pos；两个合并分支都过同一闸；advisoryIssues 只在不空时落键", () => {
    // 位置读数必须由 agent-loop 传进 patch 回调（否则 `remaining > 0` 判据拿不到读数）
    expect(SRC).toContain("const applyPatchCmd = async (cmd: unknown, pos?: AgentLoopTurnPosition)")
    expect(SRC).toContain('import type { AgentLoopTurnPosition, PayloadCheck, RouteSwitchCommand, VerdictRuleRefScope } from "./agent-loop.js"')
    expect(SRC).toContain('import { patchBurnGate } from "./patch-burn-gate.js"')
    // 闸的唯一入口是局部薄壳（独立预算记账 + console 一行都在这里），两处分支各调一次
    const helperAt = SRC.indexOf("const patchBurnAdvisoryOf = (trees: ReadonlyArray<{ label?: string; plan: GamePlanV1 }>, pos: AgentLoopTurnPosition | undefined): string[] => {")
    expect(helperAt).toBeGreaterThan(-1)
    const helper = SRC.slice(helperAt, helperAt + 500)
    expect(helper).toContain("patchBurnGate({ trees, ctx: lintCtx, pos, used: burnRetries })")
    expect(helper).toContain("burnRetries = gate.used")
    expect(helper).toContain("gate.advisory.length === 0")
    const sites = SRC.split("const burnAdvisory = patchBurnAdvisoryOf(").length - 1
    expect(sites).toBe(2)
    // portfolio 分支逐层（general + single:<label>）；legacy 单树无层前缀（回注行逐字节 = issues）
    expect(SRC).toContain('{ label: "general", plan: genFinal.plan },')
    expect(SRC).toContain("...nextSingles.map((s) => ({ label: `single:${s.label}`, plan: s.plan })),")
    expect(SRC).toContain("patchBurnAdvisoryOf([{ plan: finalized.plan }], pos)")
    // 两条 return 都以「不空才落键」的形态并入回注（无风险 ⇒ 返回对象逐字节不变）
    expect(SRC.split("...(burnAdvisory.length > 0 ? { advisoryIssues: burnAdvisory } : {}),").length - 1).toBe(2)
    // **不阻断**：两处 check 回调（全量稿 / final 载荷）的 burn 回注仍是 ok:false + advisoryIssues，
    // 只有 patch 路径是「合并已成功 + 只回注」——旧三条腿的行文与判据一字未动
    expect(SRC.split("advisoryIssues: burn.issues, lintFindings: lint }").length - 1).toBe(2)
    expect(SRC.split("const burn = checkDiscardBurn(prepared.revised, lintCtx)").length - 1).toBe(3)
  })

  it("落盘留痕臂与 pos 机制不动：markDiscardBurnRisk 仍只在落盘前逐树判定", () => {
    // 留痕臂（落盘点）判据不变：同名函数 + 逐层 portfolio 形态
    expect(SRC).toContain("function markDiscardBurnRisk(plan: GamePlanV1, lintCtx: PlanLintContext): GamePlanV1 {")
    expect(SRC).toContain("const burn = checkDiscardBurn(plan, lintCtx)")
    expect(SRC).toContain("if (burn.defIds.length === 0) return plan")
    // patch 路径的回注闸不得改 ok / 不得碰 appliedPatchOps 与 finalSource（回滚 = 假账）
    const helperAt = SRC.indexOf("const patchBurnAdvisoryOf = ")
    const nextFn = SRC.indexOf("// ── switch_route 换轴状态", helperAt)
    expect(helperAt).toBeGreaterThan(-1)
    const helper = SRC.slice(helperAt, nextFn)
    expect(helper).not.toContain("appliedPatchOps")
    expect(helper).not.toContain("finalSource")
  })
})

describe("reflect 输入完整性与轮次降级接线", () => {
  it("统计段使用官方合并读数、缺失来源说明和 keyStyles", () => {
    expect(SRC).toContain("formatOfficialCombinedStats(officialCombinedStats(")
    expect(SRC).toContain("split.source === \"missing\"")
    expect(SRC).toContain("constraint-miss falls back to thenMiss")
    expect(SRC).toContain("Evidence key styles by source batch:")
  })

  it("范围化覆盖复用单树/portfolio 键域并纳入证据键与共享质量门", () => {
    expect(SRC).toContain("collectReplayDeclaredRuleKeys, collectRuleKeys")
    // 2026-12-04（V3 透传批）：两处 portfolio 键域采集都带 `v3`（off ⇒ `{}` = 旧语义），
    // 单树回落分支保持零参（V3 只对双层组合有层键语义）。
    expect(SRC).toContain("collectRuleKeys(workingPortfolio.general, { kind: \"general\" }, v3)")
    expect(SRC).toContain("collectRuleKeys(s.plan, { kind: \"single\", label: s.label }, v3)")
    expect(SRC).toContain("evidenceRefs: evidenceRuleRefs")
    expect(SRC).toContain("ruleVerdictCoverageIssues(result.ruleVerdicts")
    expect(SRC).toContain("assessArtifactQuality")
    expect(SRC.split("const coverageIssues = verdictCoverageIssuesOf(result)").length - 1).toBe(2)
    expect(SRC.split("if (coverageIssues.length > 0) return { ok: false, issues: coverageIssues, lintFindings: lint }").length - 1).toBe(2)
  })

  it("patch final 可沿用累计树并只补 scoped verdict", () => {
    expect(SRC).toContain("result!.revisedPlan === undefined")
    expect(SRC).toContain("ruleVerdicts: [...patchVerdicts, ...routeVerdicts, ...(partial.ruleVerdicts ?? [])]")
    expect(SRC).toContain("finalResult.result.reviewCoverage = scopedReviewCoverage(")
  })

  it("portfolio opening diff 使用完整 Single→General 回放链", () => {
    expect(SRC.split("baseChain: portfolioChainInputOf").length - 1).toBe(2)
    expect(SRC.split("nextChain: portfolioChainInputOf").length - 1).toBe(2)
  })

  it("reflect 开启轮次提示和末轮模块禁令，patch 兜底显式标降级且不覆盖已有判定", () => {
    expect(SRC).toContain("showTurnBudget: true")
    expect(SRC).toContain("disallowFinalTurnModuleRequests: true")
    expect(SRC).toContain('"turn-cap-patch-salvage"')
    expect(SRC).toContain("ruleVerdicts: [...patchVerdicts, ...routeVerdicts]")
    expect(SRC).toContain('outcome.stats.terminatedBy === "final" ? "scoped-complete" : "turn-cap-patch-salvage"')
  })
})
describe("D10：谱系双字段接线（parentPlanId 指上一代**已发布**计划）", () => {
  it("收尾统一走 plan-lineage 的 applyReflectLineage；不再硬写 parentPlanId = basePlan.planId", () => {
    expect(SRC).toContain('import { applyReflectLineage } from "../plan-lineage.js"')
    const at = SRC.indexOf("function finalizeMerged(")
    expect(at).toBeGreaterThan(-1)
    const block = SRC.slice(at, at + 2600)
    expect(block).toContain("applyReflectLineage(repaired.plan, lineage ?? { publishedPlan: basePlan })")
    // 旧口径的硬写（portfolio 分支的 basePlan 是工作树 ⇒ 父链落在无文件的中间树上）
    expect(block).not.toContain("candidate.parentPlanId = basePlan.planId")
  })

  it("portfolio 的谱系根恒取初始 manifest（publishedLayerPlan），而不是本 run 的工作树", () => {
    expect(SRC).toContain('const publishedLayerPlan = (layer: "general" | `single:${string}`): GamePlanV1 => {')
    // general 层：patch 合并 / 全量稿 / 单层 patch 三处都以初始 general 为父
    expect(SRC).toContain('publishedPlan: publishedLayerPlan("general")')
    expect(SRC).toContain("publishedPlan: publishedLayerPlan(`single:${s.label}`)")
    // 旧口径：把工作树当父代（这两条正是 D10 的成因）
    expect(SRC).not.toContain("finalizeMerged(applied.portfolio.general, workingPortfolio.general, args, validCtxOf(workingPortfolio.general))")
    expect(SRC).not.toContain("finalizeMerged(s.plan, old.plan, args, validCtxOf(old.plan))")
  })

  it("只有被本命令触及的层才重算 planId / 写谱系；未触及层原样写回", () => {
    expect(SRC).toContain("const touchedLayers = new Set(applied.touchedLayers)")
    expect(SRC).toContain('const genFinal = touchedLayers.has("general")')
    expect(SRC).toContain('const fin = touchedLayers.has(`single:${s.label}`)')
    // 两支的 else 腿都必须是「原样 + 空 dropped」，不能悄悄再 finalize 一遍
    const generalAt = SRC.indexOf('const genFinal = touchedLayers.has("general")')
    expect(SRC.slice(generalAt, generalAt + 500)).toContain(": { plan: applied.portfolio.general, dropped: [] as string[] }")
    const singleAt = SRC.indexOf('const fin = touchedLayers.has(')
    expect(SRC.slice(singleAt, singleAt + 700)).toContain(": { plan: s.plan, dropped: [] as string[] }")
  })

  it("单树路径（patch / 换轴 / 全量稿）都把直接工作树 planId 带进谱系", () => {
    const anchor = "workingTreePlanId: workingPlan.planId"
    expect(SRC.split(anchor).length - 1).toBe(4) // 单树 patch、换轴、全量稿、turn-cap 兜底
    // P1-7：单树 patch 路径的 predictions 形参改传 atomicPredictionsOf（只在 atomicSet 命令上生效；
    // 换轴 / 全量稿仍传 undefined，谱系锚点逐字节不变）。
    expect(SRC).toContain("finalizeMerged(applied.plan, plan, args, validCtx, atomicPredictionsOf(plan.predictions), {")
    expect(SRC).toContain("finalizeMerged(grafted, plan, args, validCtx, undefined, {")
    expect(SRC).toContain("prepareRevised(result, plan, args, validCtx, {")
    expect(SRC).toContain("prepareRevised(synthesized, plan, args, validCtx, {")
  })
})

// ── 2026-11-04：P1-7 原子提交（atomicSet）的接线测试 ─────────────────────────
//
// 行为面（整包绑定 / 声明 planId 不符 ⇒ 整组拒绝 / patchSetId 内容寻址）在
// plan-patch.test.ts 与 route-audit.test.ts；本段只钉「服务端真的在推进工作树**之前**
// 判定、两条落盘路径真的写 patchSetId」——顺序错位会让绑定变成事后解释。
describe("P1-7 原子提交接线（atomicSet）", () => {
  it("单树：finalizeMerged → atomicSetCommitOf → validate → 推进 workingPlan（闸在赋值之前）", () => {
    const patchAt = SRC.indexOf("const applyPatchCmd = async")
    // 单树段起点：portfolio 分支也有自己的 finalize / commit，必须从这一段之后检索
    const singleAt = SRC.indexOf("// legacy 单树路径", patchAt)
    expect(singleAt).toBeGreaterThan(patchAt)
    const finalizeAt = SRC.indexOf("finalizeMerged(applied.plan, plan, args, validCtx, atomicPredictionsOf(plan.predictions), {", singleAt)
    const commitAt = SRC.indexOf("const commit = atomicSetCommitOf({", singleAt)
    const validationAt = SRC.indexOf("const validation = validateWithSequence(finalized.plan, validCtx", singleAt)
    const assignAt = SRC.indexOf("workingPlan = finalized.plan", singleAt)
    expect(finalizeAt).toBeGreaterThan(singleAt)
    expect(finalizeAt).toBeGreaterThan(patchAt)
    expect(commitAt).toBeGreaterThan(finalizeAt)
    expect(validationAt).toBeGreaterThan(commitAt)
    expect(assignAt).toBeGreaterThan(validationAt)
    // 拒绝分支：commit 失败直接 return（不推进工作树），且记录只在成功赋值后 push
    expect(SRC).toContain("if (!commit.ok) return { ok: false, issues: commit.errors }")
    expect(SRC.indexOf("atomicPatchSets.push(atomicRecord)", assignAt)).toBeGreaterThan(assignAt)
  })

  it("portfolio：原子判定在逐层 validate 之前、workingPortfolio 赋值之前；只允许一层", () => {
    const patchAt = SRC.indexOf("const applyPatchCmd = async")
    const commitAt = SRC.indexOf("const commit = atomicSetCommitOf({", patchAt)
    const gvAt = SRC.indexOf("const gv = validateWithSequence(genFinal.plan", patchAt)
    const assignAt = SRC.indexOf("workingPortfolio = nextPortfolio", patchAt)
    expect(commitAt).toBeGreaterThan(patchAt)
    expect(gvAt).toBeGreaterThan(commitAt)
    expect(assignAt).toBeGreaterThan(gvAt)
    expect(SRC).toContain("atomicSet commits exactly one tree (one portfolio layer)")
    expect(SRC).toContain("basePlanId: baseLayerPlan.planId")
    expect(SRC).toContain("mergedPlanId: mergedLayerPlan.planId")
  })

  it("predictions 只在 atomicSet 命令上参与合并（普通 patch 的 predictionsOverride 旧行为不动）", () => {
    expect(SRC).toContain("parsed.cmd.atomicSet !== undefined && effectiveCmd.predictions !== undefined")
    expect(SRC).toContain("atomicPredictionsOf(workingPortfolio.general.predictions)")
    expect(SRC).toContain("atomicPredictionsOf(old.plan.predictions)")
    // 普通 patch 的旧闭包仍在：裸 final 以累计 merge 为产出时应用 predictionsOverride
    expect(SRC).toContain("if (effectiveCmd.predictions) predictionsOverride = { ...plan.predictions, ...effectiveCmd.predictions }")
  })

  it("useCandidateOps：reflect 从审计绑定取 ops+predictions，模型 ops 不得出现；闸在合并之前", () => {
    expect(SRC).toContain("parsed.cmd.atomicSet?.useCandidateOps === true")
    expect(SRC).toContain("binding?.ops === undefined || binding.opsSha256 === undefined")
    expect(SRC).toContain("auditedSha !== binding.opsSha256")
    expect(SRC).toContain("ops: audited.cmd.ops,")
    expect(SRC).toContain("routeAuditPatchAttemptOf(effectiveCmd.ops, parsed.cmd.atomicSet, parsed.cmd.predictions)")
    expect(SRC).toContain("applyPlanPatch(workingPortfolio, effectiveCmd, patchAnchorOpts)")
    expect(SRC).toContain("applyPlanPatch(workingPlan, effectiveCmd, patchAnchorOpts)")
    expect(SRC).toContain("if (effectiveCmd.predictions) predictionsOverride")
    // 顺序：payload 解析 → 闸（含 predictions 冲突）→ 合并；顺序错位等于把未核对的 payload 写进树。
    const subAt = SRC.indexOf("parsed.cmd.atomicSet?.useCandidateOps === true")
    const gateAt = SRC.indexOf("routeAuditPatchAttemptOf(effectiveCmd.ops", subAt)
    const mergeAt = SRC.indexOf("applyPlanPatch(workingPortfolio, effectiveCmd, patchAnchorOpts)", subAt)
    expect(subAt).toBeGreaterThan(-1)
    expect(gateAt).toBeGreaterThan(subAt)
    expect(mergeAt).toBeGreaterThan(gateAt)
  })

  it("exact-package 锁：useCandidateOps 成功后置 exactPackageAccepted，最终树必须保持 accepted planId", () => {
    // 两条成功路径都置锁 + 记录 accepted planId/layer。
    expect(SRC.split("routeAuditState.exactPackageAccepted = true").length - 1).toBe(2)
    expect(SRC.split("exactPackageAcceptedRecord = { planId: atomicRecord.planId").length - 1).toBe(2)
    // bare final 之外的分支在 route-audit.ts 的闸里被拒（纯函数机检），这里只钉接线：
    // 两条 final 路径都对 prepare 后的树做 accepted planId 比对。
    expect(SRC.split("exactPackageAcceptedRecord !== null && prepared.revised.planId !== exactPackageAcceptedRecord.planId").length - 1).toBe(1)
    expect(SRC.split("exactPackageAcceptedRecord !== null").length - 1).toBeGreaterThanOrEqual(2)
    expect(SRC).toContain("but this final would land")
    expect(SRC).toContain("submit a bare final (no revisedPlan / revisedPredictions) to keep the accepted tree")
  })

  it("exact 锁覆盖所有带 candidatePlan 的 accepted atomicSet；exact 拒绝都标 freeRetry（有界）", () => {
    // 锁条件 = candidatePlan（手写也锁），不是 useCandidateOps；裸 atomicSet 不锁。
    expect(SRC.split("parsed.cmd.atomicSet?.candidatePlan !== undefined").length - 1).toBe(2)
    // 三处审计闸拒绝（patch / switch_route / final check）在 exact 锁下都是免费重试；
    // agent-loop 用与 check.freeRetry 共用的 maxFreeRetries 有界计数器。
    // exact-lock 的 freeRetry 统一走 helper（`check` 的 full_final 拒绝也包含在内）：三处闸返回
    // + 两处 final accepted-planId 漂移返回。计数器由 agent-loop 的 maxFreeRetries 统一约束。
    expect(SRC).toContain("const exactLockFreeRetry = (): { freeRetry?: true } =>")
    expect(SRC.split("...exactLockFreeRetry()").length - 1).toBe(5)
    const fullFinalAt = SRC.indexOf("kind: \"full_final\"")
    expect(fullFinalAt).toBeGreaterThan(-1)
    expect(SRC.slice(fullFinalAt, fullFinalAt + 800)).toContain("...exactLockFreeRetry()")
    // 两处 final accepted-planId 漂移拒绝也在 issues 之前标 freeRetry（同一轮改交 bare final）。
    const indexes: number[] = []
    let from = 0
    for (;;) {
      const at = SRC.indexOf("the exact-package commit is final:", from)
      if (at === -1) break
      indexes.push(at)
      from = at + 1
    }
    expect(indexes.length).toBe(2)
    for (const at of indexes) {
      expect(SRC.slice(Math.max(0, at - 200), at)).toContain("exactLockFreeRetry()")
    }
  })

  it("accepted patchset sidecar：原子提交成功后立即独立写；不经过 landing / salvage", () => {
    expect(SRC).toContain("acceptedPatchSetPathFor(args.out, portfolio !== null)")
    expect(SRC).toContain("writeAcceptedPatchSetSidecarOf()")
    // 两条成功路径各一次；都在 push 之后（即工作树已推进、立即留痕）。
    expect(SRC.split("await writeAcceptedPatchSetSidecarOf()").length - 1).toBe(2)
    for (const marker of ["workingPlan = finalized.plan", "workingPortfolio = nextPortfolio"]) {
      const at = SRC.indexOf(marker)
      const writeAt = SRC.indexOf("await writeAcceptedPatchSetSidecarOf()", at)
      expect(at, marker).toBeGreaterThan(-1)
      expect(writeAt, marker).toBeGreaterThan(at)
    }
    // 不在 landing 的 afterWrite 里：sidecar 不依赖最终 reflection 是否被写/被 salvage 重写。
    const landingAt = SRC.indexOf("landReflectAgenticPlan(args.out")
    expect(landingAt).toBeGreaterThan(-1)
    expect(SRC.indexOf("await writeAcceptedPatchSetSidecarOf()", landingAt)).toBe(-1)
    // plan-landing 的产物清单/清理不得删除该 sidecar（独立文件名）。
    const landingSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "plan-landing.ts"), "utf-8")
    expect(landingSrc).not.toContain("accepted-patchset")
  })

  it("证据装配带上基线 planId（单树 basePlanId / portfolio 逐层 layerBasePlanIds）", () => {
    const buildAt = SRC.indexOf("routeAuditEvidence = buildRouteAuditEvidence({")
    expect(buildAt).toBeGreaterThan(-1)
    const region = SRC.slice(buildAt, buildAt + 3200)
    expect(region).toContain("basePlanId: plan.planId")
    // D4：复合 parent 的声明 id 必须与内容寻址 id 一致（其它分支不读该键）。
    expect(region).toContain("basePlanIdComputed: computePlanId(plan)")
    expect(region).toContain("layerBasePlanIds: Object.fromEntries([")
    expect(region).toContain("[\"general\", portfolio.general.planId]")
    expect(region).toContain("portfolio.singles.map((s) => [`single:${s.label}`, s.plan.planId]")
    expect(region).toContain("layerBasePlanIdComputed: Object.fromEntries([")
    expect(region).toContain("[\"general\", computePlanId(portfolio.general)]")
    // 基线身份经 buildRouteAuditEvidence 进入证据集合；审计侧的 parent 比对在 route-audit.test.ts 机检。
  })

  it("复合分支不绕过 scoped verdict / final 闸：reflect 里没有 composite 专属早退", () => {
    // reflect 侧唯一允许的 composite 分支判定 = useCandidateOps 的 payload 解析（不是 final 闸旁路）；
    // 出现第二处、或在 finalGate 区域出现，才说明 finalGate / 欠账被分支绕开。
    expect(SRC.split('routeAuditState?.audit?.branch === "composite_rewrite"').length - 1).toBe(1)
    const finalGateAt = SRC.indexOf("finalGate:")
    const finalGateRegion = SRC.slice(finalGateAt, finalGateAt + 8000)
    expect(finalGateRegion).not.toContain("composite_rewrite")
    // 既有两条硬闸仍在：keep 的 finalGate 跳过只在 keep 分支；欠账行三条改树路径同源。
    expect(SRC.split('routeAuditState?.audit?.branch === "keep"').length - 1).toBe(2)
    expect(SRC).toContain("scopedVerdictDebtNote()")
  })

  it("两条 reflection 落盘路径都写 patchSetId / patchSets（无原子提交 ⇒ 不写键）", () => {
    expect(SRC.split("...atomicPatchSetSidecarKeys(),").length - 1).toBe(2)
    const helperAt = SRC.indexOf("const atomicPatchSetSidecarKeys = ():")
    expect(helperAt).toBeGreaterThan(-1)
    const helper = SRC.slice(helperAt, helperAt + 700)
    expect(helper).toContain("atomicPatchSets.length === 0")
    expect(helper).toContain("patchSetId: latest as string")
    expect(helper).toContain("patchSets: atomicPatchSets.map((record) => structuredClone(record))")
  })
})

// ── 2026-10-27：路线级反思分支（--route-audit on）的接线测试 ──────────────────
//
// 判据/渲染的行为面在 route-audit.test.ts / route-audit-evidence.test.ts；本段只钉
// 「这些零件确实接在 run-plan-reflect 的哪些位置」——尤其：旗标进 KNOWN 集合、启动闸、
// 证据段真的进首轮 user 消息、命令回调真的注册、审计记录真的落 reflection sidecar、
// 以及 **off（缺省）路径的零行为差**。
describe("route-audit：路线级反思分支接线（--route-audit on）", () => {
  it("旗标解析 + KNOWN 集合 + 启动闸（必须 --patch 且 --turns ≥ 3）", () => {
    expect(SRC).toContain('"--route-audit"')
    expect(SRC).toContain('routeAudit = parseRouteAuditMode(get("route-audit"))')
    expect(SRC).toContain("[--route-audit off|on (default off;")
    const noPatchAt = SRC.indexOf('if (routeAudit === "on" && !patch) {')
    const turnsAt = SRC.indexOf('if (routeAudit === "on" && turns < 3) {')
    const harnessAt = SRC.indexOf("if (args.turns > 1) {")
    expect(noPatchAt).toBeGreaterThan(-1)
    expect(turnsAt).toBeGreaterThan(noPatchAt)
    // 启动闸必须早于 harness 分支（否则等于没拦）
    expect(turnsAt).toBeLessThan(harnessAt)
    expect(SRC.slice(noPatchAt, noPatchAt + 400)).toContain("process.exit(1)")
    expect(SRC.slice(turnsAt, turnsAt + 400)).toContain("process.exit(1)")
  })

  it("系统提示词按旗标取态（off = 旧 sha 基线；on 才拼接 route-audit 片段）", () => {
    // harness 路径（唯一能接 audit 的路径）必须把 args.routeAudit 透传给 buildReflectSystemPrompt；
    // 2026-12-04（V3 透传批）：末尾再加 `args.evolutionV3`（在 routeAudit **之后**），
    // off ⇒ false ⇒ 与本文件别处钉住的旧 sha 基线一致（见 plan-prompts.test.ts 的 off 态断言）。
    expect(SRC).toContain("args.optionSequences, args.routeAudit, args.evolutionV3, args.evolutionV4 === true, args.v3TelemetryTool === true || args.v3TelemetryPush === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true)")
    expect(SRC).toContain("buildReflectSystemPrompt(true, {")
  })

  it("证据段在首轮 user 消息里（紧随 # Alternative routes），且只在 on 时构造", () => {
    const sectionAt = SRC.indexOf("routeAuditEvidenceSection = formatRouteAuditEvidenceSection(routeAuditEvidence)")
    const userAt = SRC.indexOf("const user = args.v4Stage1Patch")
    expect(sectionAt).toBeGreaterThan(-1)
    expect(userAt).toBeGreaterThan(sectionAt)
    // 装配受 args.routeAudit === "on" 门控（off 不装载、不注入）——外层门控与改动前同形。
    const guardAt = SRC.lastIndexOf('if (args.routeAudit === "on") {', sectionAt)
    expect(guardAt).toBeGreaterThan(-1)
    // 2026-12-04（V3 批）：V3 的闭合是**结构性双闸**——外层 route-audit 门控 + 内层段闸
    // （`--route-audit on` 同时在参数面被拒）。判据表在 v3-evidence-input（由该 WP 的测试钉），
    // 这里只钉 reflect 侧**确实调用了**段闸。
    expect(SRC).toContain('v3SectionEnabled("route-audit-evidence", args.evolutionV3 === true)')
    // flag-off 契约（helper 行为，不依赖任何表内容）：非 V3 恒开 ⇒ 旧注入行为逐字节不变
    expect(v3SectionEnabled("route-audit-evidence", false)).toBe(true)
    // 注入顺序：alternates → route-audit evidence → note
    expect(SRC).toContain('${alternatesSection !== "" ? `${alternatesSection}\\n\\n` : ""}${routeAuditEvidenceSection !== "" ? `${routeAuditEvidenceSection}\\n\\n` : ""}')
    // 首个命令的引导文案在 on 时改成 route_audit
    expect(SRC).toContain('${args.routeAudit === "on" ? "route_audit" : "patch"}')
  })

  it("R3：证据闭集 = 本轮注入的正文（portfolio 不装载 anchor / alternates）", () => {
    // 锚点断言段在 portfolio 明确跳过 ⇒ 证据装配也不读侧档
    expect(SRC).toContain("const anchorRefsByGroup = portfolio === null")
    expect(SRC).toContain("? await loadAnchorRefsForRouteAudit(groups.map((g) => ({ label: g.label, dir: g.dir })), args.side)")
    expect(SRC).toContain(": null")
    // 只有装上时才给组传 anchorRefs（portfolio 下整键省略 ⇒ 空集合）
    expect(SRC).toContain("...(anchorRefsByGroup !== null ? { anchorRefs: anchorRefsByGroup.get(g.label) ?? [] } : {})")
    // 替代路线段在 portfolio 明确跳过 + switch_route 被拒 ⇒ alternates 传 null
    expect(SRC).toContain("alternates: portfolio === null && alternates !== null")
    // 段落装配顺序不变（alternates → route-audit evidence → note）
    expect(SRC).toContain('${alternatesSection !== "" ? `${alternatesSection}\\n\\n` : ""}${routeAuditEvidenceSection !== "" ? `${routeAuditEvidenceSection}\\n\\n` : ""}')
  })

  it("portfolio 的 opening probe 装载带生效层期望（错层组不得进证据集合）", () => {
    // portfolio × route-audit：不再跳过，改成带 layer 期望装载
    expect(SRC).toContain('if (portfolio !== null && args.routeAudit !== "on") {')
    expect(SRC).toContain("layerExpectationOf(g.label)")
    expect(SRC).toContain('layer: "general" as const, planId: plan!.planId')
    expect(SRC).toContain("return { layer: `single:${singleLabel}`, planId: (single?.plan ?? plan!).planId }")
    // 证据装配只读**合法**组（loader 已把错层报告置 null ⇒ 候选为空）
    expect(SRC).toContain("openingProbeGroupsForAudit.find((x) => x.label === g.label)")
    // 单树同样校验报告归属：planId = 本轮 plan.planId（错代/错树 sidecar 不得借壳，F3）
    expect(SRC).toContain("loadOpeningProbeGroups(")
    expect(SRC).toContain("groups.map((g) => ({ label: g.label, dir: g.dir, planId: plan.planId }))")
  })

  it("route_audit 命令回调注册（on 才注册）+ 审计在改树之前定型", () => {
    expect(SRC).toContain('applyRouteAudit: args.routeAudit === "on" ? applyRouteAuditCmd : undefined')
    expect(SRC).toContain("const checked = validateRouteAuditCommand(raw, routeAuditEvidence)")
    expect(SRC).toContain("routeAuditState.audit = checked.audit")
    // 三条改树路径都接闸（patch / switch_route / 全量稿）
    expect(SRC).toContain("const gateIssues = routeAuditGateOf({")
    // patch 路径必须把 entries 与 atomicSet 一起递进闸：opening_rewrite 的首改按
    // section + entries 摘要绑定；composite_rewrite 的首改按 atomicSet.planId + candidatePlan
    // 绑定（P1-7）。两参数缺一 = 闸看不到真实提交面。
    expect(SRC).toContain("routeAuditGateOf(routeAuditPatchAttemptOf(effectiveCmd.ops, parsed.cmd.atomicSet, parsed.cmd.predictions))")
    const patchAt = SRC.indexOf("const applyPatchCmd = async")
    const patchGateAt = SRC.indexOf("routeAuditGateOf(routeAuditPatchAttemptOf(effectiveCmd.ops, parsed.cmd.atomicSet, parsed.cmd.predictions))", patchAt)
    const mergeAt = SRC.indexOf("const applied = applyPlanPatch(workingPortfolio, effectiveCmd, patchAnchorOpts)", patchAt)
    expect(patchGateAt).toBeGreaterThan(patchAt)
    expect(mergeAt).toBeGreaterThan(patchGateAt)
    const switchAt = SRC.indexOf("const applyRouteSwitchCmd = async")
    const switchGateAt = SRC.indexOf("const gateIssues = routeAuditGateOf({", switchAt)
    const graftAt = SRC.indexOf("const { plan: grafted, applied } = applyRouteGraft(", switchAt)
    expect(switchGateAt).toBeGreaterThan(switchAt)
    expect(graftAt).toBeGreaterThan(switchGateAt)
    // check 回调：全量稿/裸 final 都过闸
    expect(SRC).toContain('{ kind: "bare_final" }')
    expect(SRC).toContain('kind: "full_final",')
    // keep 的 planId 不变闸（判据在 route-audit.ts 的纯函数里，本处只求基线 planId）
    expect(SRC).toContain("const keepAuditIssues = (revisedPlanId: string): string[]")
    expect(SRC).toContain("const baselineContentId = workingPortfolio !== null")
    expect(SRC).toContain('return keepBranchPlanIdIssues("keep", baselineContentId, revisedPlanId)')
  })

  it("keep 分支跳过「无修订请再 final」的 finalGate 打回（单树 + portfolio 两处）", () => {
    expect(SRC.split('routeAuditState?.audit?.branch === "keep"').length - 1).toBe(2)
    expect(SRC).toContain("the audit explicitly kept the route, so this is the expected outcome and no strength measurement applies")
  })

  it("审计记录落 reflection sidecar（单树 + portfolio 两处；off ⇒ 不写键）", () => {
    expect(SRC).toContain("routeAudit: routeAuditState.audit")
    const single = SRC.indexOf("${args.out}.reflection.json")
    expect(single).toBeGreaterThan(-1)
    expect(SRC.slice(single - 600, single)).toContain("routeAudit")
    const portfolio = SRC.indexOf('join(args.out, "reflect.reflection.json")')
    expect(portfolio).toBeGreaterThan(-1)
    expect(SRC.slice(portfolio - 700, portfolio)).toContain("routeAudit")
  })

  it("off（缺省）路径零行为差：旧注入点 / 旧命令集不被改动", () => {
    // 旧的两个条件段仍然原样（route-audit 段是插在它们之间的额外段）
    expect(SRC).toContain('${anchorAssertionSection !== "" ? `${anchorAssertionSection}\\n\\n` : ""}')
    expect(SRC).toContain('${noteSection !== "" ? `${noteSection}\\n\\n` : ""}')
    // 旧 arm 仍只接受 patch / switch_route（route_audit 只在 on 时进 actions）
    expect(SRC).toContain("applySwitchRoute: !args.v4Stage1Patch && args.patch && alternates !== null && portfolio === null ? applyRouteSwitchCmd : undefined")
  })
})

// ── 收敛修复（2026-10-29）：scoped verdict 欠账提前可见 + 证据闭集同源 ──────────
//
// 真实失败形态（输出目录在 gi-agent 包内，路径相对仓库根）：
// packages/gi-agent/output/route-strength-replicates-20261028/units/A.on.{k1,k2,k3}.r1/
// out/attempt-1/ 下的 harness sidecar 与 transcript。A.on 三个独立种子都在第 7 轮
// （最后一轮）才因 `scoped ruleVerdicts coverage` 被拒，欠 15/21/11 条，于是
// turn_cap_draft → salvage → 不可采纳。两个调用位置是根因：
// ① 证据闭集只装 evidenceRuleRefs，缺了同轮机械派生的零命中告警键 ⇒ 死规则引不了；
// ② 欠账只在 final 被拒时暴露 ⇒ 无轮次可修。

describe("收敛修复：证据闭集并入零命中告警键（与 scoped verdict 必填域同源）", () => {
  it("route-audit 证据闭集 = evidenceRuleRefs ∪ zeroHitWarningRefs", () => {
    expect(SRC).toContain("ruleRefs: [...evidenceRuleRefs, ...zeroHitWarningRefs],")
    // 旧的单一来源不得残留（否则零命中键又掉出闭集）
    expect(SRC).not.toContain("ruleRefs: [...evidenceRuleRefs],")
  })

  it("两个集合都由本轮机械读数派生（同一 run、同一批组）", () => {
    expect(SRC).toContain("const zeroHitWarningRefs = new Set<string>()")
    expect(SRC).toContain("const evidenceRuleRefs = new Set<string>()")
    // 零命中告警键来自三分（constraint / never-matched / shadowed）——不是"所有规则"
    expect(SRC).toContain("for (const ref of buckets.deadByConstraint.map((b) => b.ref)) zeroHitWarningRefs.add(ref)")
    expect(SRC).toContain("for (const ref of neverMatched) zeroHitWarningRefs.add(ref)")
  })
})

describe("收敛修复：改树后回注 scoped verdict 欠账（route-audit / decision-value-adoption）", () => {
  it("欠账判据与覆盖检查同源（pendingScopedReview*），文案由纯函数渲染", () => {
    expect(SRC).toContain("pendingScopedReviewRefs(verdicts, input)")
    expect(SRC).toContain("pendingScopedReviewEntries(verdicts, input)")
    expect(SRC).toContain("const scopedVerdictDebtNote = (extraVerdicts: readonly RuleVerdictLike[] = []): string | null => {")
    // 判定与文案分层：这里只算"还欠哪些键"，文案由两个纯函数各自渲染
    // （审查 F1：文案的截断语义必须可被行为测试覆盖，不能只靠源码字符串断言）
    expect(SRC).toContain("return formatScopedVerdictDebtNote(pendingScopedReviewRefs(verdicts, input))")
    expect(SRC).toContain("formatScopedVerdictDebtEntries(pendingScopedReviewEntries(verdicts, input), { changedRefs: [...changedRefs] })")
    expect(SRC).not.toContain("rules not listed here are not-reviewed")
    // 同一必填域输入：declared / changed(patch+route+本稿判定) / zeroHit / evidence
    expect(SRC).toContain("zeroHitRefs: zeroHitWarningRefs,")
    expect(SRC).toContain("evidenceRefs: evidenceRuleRefs,")
  })

  it("两个开关都 off ⇒ 恒不产生欠账行（早返回 ⇒ 反馈逐字节不变）", () => {
    const at = SRC.indexOf("const scopedVerdictDebtNote = (extraVerdicts: readonly RuleVerdictLike[] = []): string | null => {")
    expect(at).toBeGreaterThan(-1)
    const head = SRC.slice(at, at + 260)
    expect(head).toContain("if (routeAuditState === null && !args.decisionValueAdoption && args.evolutionV3 !== true) return null")
  })

  it("三条改树成功路径都挂上欠账行（portfolio patch + 单树 patch + switch_route，审查 F2）", () => {
    expect(SRC.split("const debtNote = scopedVerdictDebtNote()").length - 1).toBe(3)
    // 欠账行只在非 null 时追加（off 臂 null ⇒ 反馈逐字节不变）
    expect(SRC.split("debtNote !== null ?").length - 1).toBe(3)
    // switch_route 分支的首次变更就是嫁接，之后模型可能直接 final ⇒ 该分支必须也能看到欠账
    const switchAt = SRC.indexOf("const applyRouteSwitchCmd = async")
    const switchEnd = SRC.indexOf("const declaredVerdictRefs =", switchAt)
    const switchBody = SRC.slice(switchAt, switchEnd)
    expect(switchBody).toContain("const debtNote = scopedVerdictDebtNote()")
    expect(switchBody).toContain('debtNote !== null ? `${lastPatchNote}\\n\\n${debtNote}` : lastPatchNote')

  })

  it("惰性字段被忽略时回注 advisory（审计仍被接受、分支不变）", () => {
    expect(SRC).toContain("const advisory = checked.warnings ?? []")
    expect(SRC).toContain("(advisory — ${advisory.join(\"; \")})")
  })
})

/**
 * t2（2026-11-11）：treatment 臂的欠账提前回注接线。
 *
 * 三个必须钉住的边界：
 * ① 渲染通道按开关分流（route-audit 旧文案逐字节不变 / treatment 逐条列全 + 来源）；
 * ② final 前路径只包裹 draft/final 的**拒绝**（`ok` 不变 ⇒ 不能借提前反馈绕过收尾覆盖闸）；
 * ③ 判定输入含本稿提交的判定（与收尾那一次覆盖检查同一批输入）。
 */
describe("t2：欠账提前回注（--decision-value-adoption 的第二个反馈通道）", () => {
  it("渲染分流：route-audit ⇒ 旧文案；adoption ⇒ entries 文案（含来源/全量）", () => {
    const at = SRC.indexOf("const scopedVerdictDebtNote = (extraVerdicts: readonly RuleVerdictLike[] = []): string | null => {")
    const body = SRC.slice(at, at + 1800)
    expect(body).toContain("if (args.decisionValueAdoption || args.evolutionV3 === true) {")
    expect(body).toContain("formatScopedVerdictDebtEntries(pendingScopedReviewEntries(verdicts, input), { changedRefs: [...changedRefs] })")
    expect(body).toContain("return formatScopedVerdictDebtNote(pendingScopedReviewRefs(verdicts, input))")
    // adoption 分支在先 ⇒ 两个开关都开时也用 treatment 文案（route-audit 单独开时逐字节不变）
    expect(body.indexOf("if (args.decisionValueAdoption || args.evolutionV3 === true) {")).toBeLessThan(body.indexOf("formatScopedVerdictDebtNote(pendingScopedReviewRefs"))
    // 判定输入 = 累计 patch/换轴 + 本稿提交（与收尾覆盖检查同源）
    expect(body).toContain("...extraVerdicts")
    expect(body).toContain("...patchVerdicts.filter((v) => v.verdict !== \"keep\").map((v) => v.ruleRef)")
  })

  it("final 前路径：只包裹拒绝，且只在 adoption on 时注入（不改 ok/轮次/硬门）", () => {
    // WP3（`--population-mutation-note`）把自述采纳闸套在**最外层**（它需要在所有既有硬门
    // 都通过之后才看两段自述），故组合形态是 population → 本 wrapper → check 本体：
    // 本 wrapper 的语义与位置（包住 check、只包裹拒绝）不变。
    expect(SRC).toContain("check: withPopulationMutationNoteOf(withScopedVerdictDebtOf(async (_action, payload, pos) => {")
    const at = SRC.indexOf("const withScopedVerdictDebtOf = (")
    expect(at).toBeGreaterThan(-1)
    const body = SRC.slice(at, at + 1200)
    // 通过 = 原样返回（成功路径一个字都不加）
    expect(body).toContain("if (checked.ok || (!args.decisionValueAdoption && args.evolutionV3 !== true)) return checked")
    // 只追加文本，不改 ok
    expect(body).toContain("return { ...checked, issues: [...checked.issues, debt] }")
    // 本稿提交的判定进判定输入（与收尾覆盖检查同批）
    expect(body).toContain("scopedVerdictDebtNote(submittedRuleVerdictsOf(payload))")
    expect(SRC).toContain("const submittedRuleVerdictsOf = (payload: unknown): RuleVerdictLike[] => {")
    // 收尾覆盖闸本身没有被改动（不能被提前反馈替代）
    expect(SRC).toContain("const coverageIssues = verdictCoverageIssuesOf(result)")
    expect(SRC.split("if (coverageIssues.length > 0) return { ok: false, issues: coverageIssues").length - 1).toBe(2)
  })
})

describe("受控恢复（2026-11-06 用户批准 B）：--formal-gate-feedback 接线", () => {
  it("旗标进 KNOWN 集合、缺省 off、非法值启动报错", () => {
    expect(SRC).toContain('"--formal-gate-feedback"')
    expect(SRC).toContain('const formalGateFeedback = formalGateRaw === "on"')
    expect(SRC).toContain("--formal-gate-feedback 只接受 on|off")
    // 只接在 patch harness 上（one-shot 没有 patch/draft/final 验收点）
    expect(SRC).toContain("--formal-gate-feedback on 需要 --patch")
  })

  it("patch 合并后的候选 portfolio 过正式门：在 issues 汇总之前、返回前回注", () => {
    const callAt = SRC.indexOf("formalPortfolioGateIssues({ general: genFinal.plan, singles: nextSingles })")
    const gvAt = SRC.indexOf("const gv = validateWithSequence(genFinal.plan")
    expect(callAt).toBeGreaterThan(gvAt)
    expect(SRC.slice(callAt - 200, callAt)).toContain("args.formalGateFeedback")
  })

  it("draft/final 采纳前过正式门：位于 final 质量闸之后、keepIssues 之前", () => {
    const callAt = SRC.indexOf("formalPortfolioGateIssues(nextPortfolio)")
    const qualityAt = SRC.indexOf('if (_action === "final") {')
    const keepAt = SRC.indexOf("const keepIssues = keepAuditIssues(prepared.revised.planId)")
    expect(callAt).toBeGreaterThan(qualityAt)
    expect(callAt).toBeLessThan(keepAt)
    expect(SRC.slice(callAt - 260, callAt)).toContain("args.formalGateFeedback")
  })
})

describe("受控恢复 B3：--final-closing-nudge 接线", () => {
  it("旗标/依赖/回调逐项接线；legacy 缺省不启用", () => {
    expect(SRC).toContain('"--final-closing-nudge"')
    expect(SRC).toContain('const finalClosingNudge = closingNudgeRaw === "on"')
    expect(SRC).toContain("--final-closing-nudge on 需要 --formal-gate-feedback on + --patch")
    expect(SRC).toContain("let formalGatePassed = true")
    // 两处正式门结果都更新 formalGatePassed（工作树是否通过正式门的唯一判据）
    expect((SRC.match(/formalGatePassed = formalIssues.length === 0/g) ?? []).length).toBe(2)
    // 回调只在开关开启时提供（缺省 undefined ⇒ agent-loop 不追加任何文本）
    expect(SRC).toContain("args.finalClosingNudge")
    expect(SRC).toContain("closingNudgeText({ remaining, formalGatePassed })")
  })

  it("agent-loop：closingNudge 只在回调返回非空文本时追加到反馈（默认不追加）", () => {
    const agentLoop = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "agent-loop.ts"), "utf-8")
    expect(agentLoop).toContain("closingNudge?: (info: { turn: number; remaining: number }) => string | null")
    expect(agentLoop).toContain("const nudge = opts.closingNudge?.({ turn, remaining }) ?? null")
    expect(agentLoop).toContain("return nudge !== null && nudge.length > 0 ? `${base}")
  })
})

/**
 * t1（2026-11-11）：patch 锚点反馈的接线。
 *
 * 口径：**当前 general/single 工作树**的有效引用索引，只在 treatment 臂的 D 层开关
 * （`--decision-value-adoption on`）时构建；off ⇒ `undefined` ⇒ parse/apply 的全部错误文案
 * 逐字节等于旧实现。索引只喂给「被拒绝时的错误文案」，不新增轮次、不改原子性。
 */
describe("t1：patch 锚点反馈接线（--decision-value-adoption 的第二个反馈通道）", () => {
  it("索引由活的工作树按命令重建；off 臂根本不构建（`undefined`）", () => {
    // 2026-12-04（V3 透传批）：V3 臂同样需要锚点反馈（其 patch 面向意图/层键更宽），
    // 故条件扩成 `decisionValueAdoption || evolutionV3`；off 臂仍是同一 `undefined`。
    expect(SRC).toContain("const patchAnchorIndex: PatchAnchorIndex | undefined = args.decisionValueAdoption || args.evolutionV3")
    // 取数 = 当前 general/single 工作树（portfolio 优先，单树回落到 workingPlan）；第二参 = V3 选项
    expect(SRC).toContain("patchAnchorIndexOf(workingPortfolio ?? workingPlan, v3)")
    expect(SRC).toContain(": undefined")
    // 构造点必须在 parse 之前（同一条命令的 parse/apply 用同一份快照）
    const buildAt = SRC.indexOf("const patchAnchorIndex: PatchAnchorIndex | undefined")
    const parseAt = SRC.indexOf("parsePlanPatchCommand(cmd, {", buildAt)
    expect(buildAt).toBeGreaterThan(-1)
    expect(parseAt).toBeGreaterThan(buildAt)
  })

  it("索引同时喂给 parse（形态级错误）与 apply（闭集/插入锚点错误）", () => {
    expect(SRC).toContain("...(patchAnchorIndex !== undefined ? { anchorIndex: patchAnchorIndex } : {})")
    // maxOps 等旧参数不变（关闭时不改变任何解析语义）
    expect(SRC).toContain("maxOps: args.maxPatchOps,")
    // 2026-12-04（V3 透传批）：`patchAnchorOpts` 现在也展开 `...v3`（off ⇒ 空对象），
    // 故声明从显式类型注解改成对象字面量；"空对象 = 旧文案逐字节不变"的语义不变。
    const optsAt = SRC.indexOf("const patchAnchorOpts = {")
    expect(SRC).toContain('const patchFlags = { ...v3, ...(args.evolutionV4 ? { evolutionV4: true } : {}), ...(args.v4Stage1Patch ? { frozenPatchMode: "stage1" as const } : {}) }')
    expect(SRC.slice(optsAt, optsAt + 400)).toContain("...patchFlags,")
    const portfolioApplyAt = SRC.indexOf("applyPlanPatch(workingPortfolio, effectiveCmd, patchAnchorOpts)")
    const singleApplyAt = SRC.indexOf("applyPlanPatch(workingPlan, effectiveCmd, patchAnchorOpts)")
    expect(optsAt).toBeGreaterThan(-1)
    expect(portfolioApplyAt).toBeGreaterThan(optsAt)
    expect(singleApplyAt).toBeGreaterThan(optsAt)
    // 两个分支都必须带（漏一处 = 该路径静默回到旧文案）
    expect(SRC.split("applyPlanPatch(workingPortfolio, effectiveCmd, patchAnchorOpts)").length - 1).toBe(1)
    expect(SRC.split("applyPlanPatch(workingPlan, effectiveCmd, patchAnchorOpts)").length - 1).toBe(1)
    // 服务端候选 payload 的二次解析（审计面）不受影响：它仍只带 maxOps
    expect(SRC).toContain("parsePlanPatchCommand(\n          {\n            ops: binding.ops,")
  })

  it("开关声明把两个反馈通道写在一起（D 层 = draft/final 采纳反馈 + patch 锚点反馈）", () => {
    const fieldAt = SRC.indexOf("--decision-value-adoption on|off")
    expect(fieldAt).toBeGreaterThan(-1)
    const doc = SRC.slice(fieldAt, fieldAt + 1200)
    expect(doc).toContain("patch 被拒绝时的**锚点反馈**")
    expect(doc).toContain("只诊断、不替模型")
    // 不新增旗标：旗标全集不变（避免实验臂定义/文档名册漂移）
    expect(SRC).not.toContain('"--patch-anchor-feedback"')
  })
})

// ── t9/F2：D 层采纳反馈接线的**可执行**测试 ─────────────────────────────────
//
// 背景：`run-plan-reflect.ts` 顶层 `await main()`（一 import 就执行 CLI），所以本文件其余
// 用例只能读源码字符串。t9 起把 `adoptionFeedbackForTree` 的接线逻辑（off 门控 / baseline
// 短路 / 一次性装载 / 抛错降级 / 逐条证明日志）搬进 `decision-value-witness-replay.ts` 的
// `createAdoptionFeedbackResolver`，本段用**注入的 loader** 把四条行为做成可执行用例；
// 源码侧再钉住「run-plan-reflect 确实用这个 resolver 而不是各自实现」。

describe("t9/F2：adoptionFeedbackForTree 接线（可执行，注入 loader）", () => {
  const gameData = getData(CURRENT_VERSION)

  /** 最小状态：本侧骰面 + 角色齐全（closure 求值只用到 dice.total） */
  function wiringState(dice: number[]): PbViewState {
    const mk = (definitionId: number, id: number) => ({
      id, definitionId, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, defeated: false,
    })
    const sideOf = (ids: [number, number, number], defIds: [number, number, number]) => ({
      activeCharacterId: ids[0],
      character: [mk(defIds[0], ids[0]), mk(defIds[1], ids[1]), mk(defIds[2], ids[2])],
      dice: [] as number[],
      handCard: [], summon: [], support: [], combatStatus: [],
      declaredEnd: false, initiativeSkill: [], legendUsed: false, pileCard: [],
    })
    return {
      roundNumber: 4,
      currentTurn: 0,
      player: [
        { ...sideOf([-1, -2, -3], [1605, 1309, 1602]), dice },
        sideOf([-4, -5, -6], [2301, 2302, 2303]),
      ],
    } as unknown as PbViewState
  }

  function corpusOf(game: string, seq: number, opts: { dice: number[]; traceRule: string | null }): ReplayCorpus {
    return {
      side: 0,
      gameCount: 1,
      points: [{
        game,
        seq,
        round: 4,
        turn: 0,
        side: 0,
        traceRule: opts.traceRule,
        state: wiringState(opts.dice),
      } as unknown as ReplayPoint],
      hasEval: false,
    }
  }

  /** 一条可关闭的 finding（rule 19 的修订 when 在骰数 1 处为假） */
  function finding(seq: number): DecisionValueInstance {
    return {
      instanceId: `run-a/game-0001/side0/generatedButUnusedDice/${seq}`,
      readout: "generatedButUnusedDice",
      run: "run-a",
      game: "game-0001",
      side: 0,
      seq,
      state: "not_observed",
      reasonCode: "ok",
      witness: { generated: 1, diceBefore: 1, diceAtRoundEnd: 2, cardDefId: 330002 },
      attribution: {
        layer: "general",
        layerLabel: null,
        ruleKey: "general:global:19",
        priority: 19,
        scope: "global",
        seq: [seq],
      },
      denominatorClass: "inner",
      evidenceSources: ["trace"],
      exception: "none",
    }
  }

  const RULE_WHEN = [{ field: "dice.total", op: ">=", value: 2 }]
  const closingTree = (): CurrentTree => currentTreeOf({
    general: { rules: [{ priority: 19, when: RULE_WHEN, then: { action_case: "playCard", card_def_id: 330002 } }] },
  })
  const removingTree = (): CurrentTree => currentTreeOf({
    general: { rules: [{ priority: 18, when: RULE_WHEN, then: { action_case: "playCard", card_def_id: 330002 } }] },
  })
  const lookupFrom = (corpora: Array<{ run: string; corpus: ReplayCorpus }>): WitnessPointOf =>
    witnessPointLookupOf(corpora, gameData)

  it("(i) off / 未装载 ⇒ 返回 null 且**不触发**任何装载", async () => {
    let loads = 0
    const loader = async (): Promise<WitnessPointOf | null> => {
      loads++
      return null
    }
    const offResolver = createAdoptionFeedbackResolver({
      enabled: false, instances: [finding(7)], feedbackOf: adoptionFeedbackOf, loadWitnessContext: loader, log: () => {},
    })
    expect(await offResolver(closingTree())).toBeNull()
    const unloadedResolver = createAdoptionFeedbackResolver({
      enabled: true, instances: null, feedbackOf: adoptionFeedbackOf, loadWitnessContext: loader, log: () => {},
    })
    expect(await unloadedResolver(closingTree())).toBeNull()
    expect(loads).toBe(0)
  })

  it("(ii) 有阻断候选 ⇒ 恰好装载一次（缓存 Promise 复用）；无候选 ⇒ 不装载", async () => {
    let loads = 0
    const lookup = lookupFrom([{ run: "run-a", corpus: corpusOf("game-0001", 7, { dice: [1], traceRule: "general:global:19" }) }])
    const resolver = createAdoptionFeedbackResolver({
      enabled: true,
      instances: [finding(7)],
      feedbackOf: adoptionFeedbackOf,
      loadWitnessContext: async () => {
        loads++
        return lookup
      },
      log: () => {},
    })
    const first = await resolver(closingTree())
    const second = await resolver(closingTree())
    expect(first?.resolved.map((resolved) => resolved.reason)).toEqual(["condition-excludes-witness"])
    expect(second?.resolved.map((resolved) => resolved.reason)).toEqual(["condition-excludes-witness"])
    expect(loads).toBe(1)
    // 无阻断候选（规则已删 ⇒ baseline 里就关闭了）⇒ 条件路径无事可做，不装载
    const noCandidate = createAdoptionFeedbackResolver({
      enabled: true,
      instances: [finding(7)],
      feedbackOf: adoptionFeedbackOf,
      loadWitnessContext: async () => {
        loads++
        return lookup
      },
      log: () => {},
    })
    const removed = await noCandidate(removingTree())
    expect(removed?.resolved.map((resolved) => resolved.reason)).toEqual(["rule-removed"])
    expect(loads).toBe(1)
  })

  it("(iii) 装载抛错 ⇒ 输出与「只给 currentTree」的 baseline 逐字节相同，并留一条 warn", async () => {
    const instances = [finding(7)]
    const tree = closingTree()
    const baseline = adoptionFeedbackOf({ instances, currentTree: tree })
    const warns: string[] = []
    const resolver = createAdoptionFeedbackResolver({
      enabled: true,
      instances,
      feedbackOf: adoptionFeedbackOf,
      loadWitnessContext: async () => {
        throw new Error("corpus unavailable")
      },
      log: () => {},
      warn: (message) => warns.push(message),
    })
    const planted = await resolver(tree)
    expect(planted).toBeDefined()
    expect(JSON.stringify(planted)).toBe(JSON.stringify(baseline))
    expect(warns.length).toBe(1)
    expect(warns[0]).toContain("witness replay 上下文不可用")
    expect(warns[0]).toContain("corpus unavailable")
    // 第二次调用复用失败的缓存：不重新装载（与生产"每 run 最多读一次"同口径）
    const again = await resolver(tree)
    expect(JSON.stringify(again)).toBe(JSON.stringify(baseline))
    expect(warns.length).toBe(1)
  })

  it("(iv) 每条 condition-excludes-witness 关闭都写出 `[decision-value] 逐条证明 …` 日志行", async () => {
    const instances = [finding(7), finding(11)]
    const lookup = lookupFrom([{
      run: "run-a",
      corpus: {
        side: 0,
        gameCount: 1,
        points: [
          { game: "game-0001", seq: 7, round: 4, turn: 0, side: 0, traceRule: "general:global:19", state: wiringState([1]) },
          { game: "game-0001", seq: 11, round: 5, turn: 1, side: 0, traceRule: "general:global:19", state: wiringState([1]) },
        ].map((point) => point as unknown as ReplayPoint),
        hasEval: false,
      },
    }])
    const lines: string[] = []
    const resolver = createAdoptionFeedbackResolver({
      enabled: true,
      instances,
      feedbackOf: adoptionFeedbackOf,
      loadWitnessContext: async () => lookup,
      log: (message) => lines.push(message),
    })
    const feedback = await resolver(closingTree())
    const condition = feedback!.resolved.filter((resolved) => resolved.reason === "condition-excludes-witness")
    expect(condition.length).toBe(2)
    const proofLines = lines.filter((line) => line.includes("[decision-value] 逐条证明"))
    expect(proofLines.length).toBe(condition.length)
    for (const resolved of condition) {
      const line = proofLines.find((candidate) => candidate.includes(resolved.instanceId))
      expect(line, resolved.instanceId).toBeDefined()
      expect(line).toContain("when=")
      expect(line).toContain("traceRule=general:global:19")
    }
    // 摘要行同时按 reason 分项（smoke 报告按 reason 归因的日志口径）
    const summary = lines.find((line) => line.includes("采纳反馈：本轮按当前树关闭"))
    expect(summary).toContain("general:global:19:condition-excludes-witness")
    // 只走 rule-removed 的一轮没有"逐条证明"行（日志不被无关关闭刷屏）
    const removedLines: string[] = []
    const removedResolver = createAdoptionFeedbackResolver({
      enabled: true,
      instances: [finding(7)],
      feedbackOf: adoptionFeedbackOf,
      loadWitnessContext: async () => lookup,
      log: (message) => removedLines.push(message),
    })
    await removedResolver(removingTree())
    expect(removedLines.some((line) => line.includes("逐条证明"))).toBe(false)
  })

  it("witnessContextLoaderOf：run = 目录 basename，缺语料的组被跳过；全缺 ⇒ null", async () => {
    const lookup = await witnessContextLoaderOf({
      groups: [{ label: "g1", dir: "/tmp/evidence/ds-d4" }, { label: "g2", dir: "/tmp/evidence/qw-d4" }],
      loadCorpus: async (group) => (group.label === "g1"
        ? corpusOf("game-0001", 7, { dice: [1], traceRule: "general:global:19" })
        : null),
      gameData,
    })
    expect(lookup).not.toBeNull()
    // 实例的 run = run 目录名（D 层读数与语料索引共用同一来源）
    const landed = { ...finding(7), run: "ds-d4", instanceId: "ds-d4/game-0001/side0/generatedButUnusedDice/7" }
    expect(lookup!(landed)?.run).toBe("ds-d4")
    expect(lookup!(landed)?.seq).toBe(7)
    // run 不匹配 ⇒ 对齐失败（保持阻断，不跨 run 猜）
    expect(lookup!(finding(7))).toBeNull()
    expect(await witnessContextLoaderOf({
      groups: [{ label: "g1", dir: "/tmp/evidence/ds-d4" }],
      loadCorpus: async () => null,
      gameData,
    })).toBeNull()
  })

  it("源码接线：run-plan-reflect 使用 resolver + loader（不再各自实现缓存/日志）", () => {
    expect(SRC).toContain("const adoptionFeedbackForTree = createAdoptionFeedbackResolver({")
    expect(SRC).toContain("enabled: args.decisionValueAdoption,")
    expect(SRC).toContain("feedbackOf: adoptionFeedbackOf,")
    expect(SRC).toContain("loadWitnessContext: async (): Promise<WitnessPointOf | null> => {")
    expect(SRC).toContain("witnessContextLoaderOf({")
    expect(SRC).toContain("log: (message) => console.log(message)")
    // 旧的本地实现（自持 promise + 自打日志）已删除：缓存/降级只在一个地方
    expect(SRC).not.toContain("witnessPointOfPromise")
    expect(SRC).not.toContain("ensureWitnessPointOf")
    // 两处关门都 await 同一 resolver（portfolio 全量稿 + 单树全量稿）
    expect(SRC.split("await adoptionFeedbackForTree(").length - 1).toBe(2)
    expect(SRC).toContain('"insertBefore": "global:<priority>"')
  })
})

describe("Step 4：--metric-report / --metric-records 冻结指标报告接入（接线测试）", () => {
  it("旗标白名单、usage 与成对参数 fail-fast 均已接线", () => {
    expect(SRC).toContain('"--metric-report", "--metric-records"')
    expect(SRC).toContain("[--metric-report <metric-report.json>] [--metric-records <metric-records.json>]")
    const standaloneAt = SRC.indexOf("if (metricRecordsPath !== undefined && metricReportPath === undefined)")
    expect(standaloneAt).toBeGreaterThan(-1)
    expect(SRC.slice(standaloneAt, standaloneAt + 220)).toContain("process.exit(1)")
  })

  it("指标报告只在开启时加载且早于 LLM 调用；不进 route_audit 闭集、planId 或任何门控", () => {
    const loadAt = SRC.indexOf("await loadMetricReportEvidenceForReflect(")
    const userPromptAt = SRC.indexOf("const user = ")
    expect(loadAt).toBeGreaterThan(-1)
    expect(loadAt).toBeLessThan(userPromptAt)
    expect(SRC).toContain('${metricReportSection !== "" ? `${metricReportSection}\\n\\n` : ""}')

    const routeAuditBuildAt = SRC.indexOf("routeAuditEvidence = buildRouteAuditEvidence(")
    const routeAuditBuildEnd = SRC.indexOf("routeAuditEvidenceSection =", routeAuditBuildAt)
    expect(routeAuditBuildAt).toBeGreaterThan(-1)
    expect(routeAuditBuildEnd).toBeGreaterThan(routeAuditBuildAt)
    expect(SRC.slice(routeAuditBuildAt, routeAuditBuildEnd)).not.toContain("metricReport")

    expect(SRC.split("metricReport: metricReportEvidence.sidecarMeta").length - 1).toBe(4)
  })
})

describe("2026-12-02 萎缩止血接线：reflect 默认关去重 + opp.estimate/小样本 single 零命中豁免", () => {
  it("--compression-prompt 缺省为 off 且 usage 与解析校验对齐", () => {
    expect(SRC).toContain('[--compression-prompt on|off (default off)]')
    expect(SRC).toContain('compressionPrompt = rawCompressionPrompt === undefined ? "off" : parseCompressionPromptMode(rawCompressionPrompt)')
  })

  it("opp.estimate.* 规则从 neverMatched / zeroHitWarningRefs 中拆分出来单独提示，且小样本 N<=16 带 single 豁免提示", () => {
    expect(SRC).toContain("oppEstimateGatedRuleKeysOf(")
    expect(SRC).toContain("const nonShadowedNeverMatched = buckets.neverMatched.filter((ref) => !shadowedSet.has(ref))")
    expect(SRC).toContain("const estimateGatedNeverMatched = nonShadowedNeverMatched.filter((ref) => estimateGatedSet.has(ref))")
    expect(SRC).toContain("const neverMatched = nonShadowedNeverMatched.filter((ref) => !estimateGatedSet.has(ref))")
    expect(SRC).toContain("Zero-hit rules gated by opp.estimate.*")
    expect(SRC).toContain("situational single:<label>:* rules may legitimately stay keep as insufficient-sample")
  })
})

// ── 2026-12-04：演化形态 V3（--evolution-v3）的启动闸与输入隔离接线 ──────────────
//
// 判据本体（拒绝清单、关闭段表、模块开放限制）在 v3-evidence-input.test.ts 的行为测里；
// 本段只钉「这些判定确实接在 run-plan-reflect 的哪些位置」——旗标白名单、evidence 缺省翻转、
// 组合闸 fail-fast 的位置、输入隔离判定的调用点与零静默 no-op，以及**非 V3 路径的旧口径不变**。
describe("V3：--evolution-v3 启动闸与输入隔离接线", () => {
  it("旗标进 KNOWN 集合与 usage；--seed-pools 成对解析", () => {
    expect(SRC).toContain('"--evolution-v3"')
    expect(SRC).toContain("[--evolution-v3 --seed-pools <seed-pools.json> (V3 input isolation: evidence must be audited against E_r)]")
    expect(SRC).toContain('const seedPoolsPath = get("seed-pools")')
  })

  it("evidence 缺省随旗标翻转：V3 恒 engine-only，非 V3 仍是 oracle（旧口径不变）", () => {
    // 缺省值由三目决定 ⇒ off 臂读到的是同一行里的 "oracle" 分支，不是另写一处
    expect(SRC).toContain('const evidenceRaw = get("evidence") ?? (evolutionV3 ? "engine-only" : "oracle")')
    // 显式传 --evidence 时仍以显式值为准（get 优先），组合闸负责拒绝非 engine-only
    expect(SRC).toContain('get("evidence") ??')
  })

  it("组合闸：patch + engine-only + sequence-fields on + option-sequences off，且早于 harness 分支", () => {
    const gateAt = SRC.indexOf('if (evolutionV3 && (evidenceRaw !== "engine-only" || optionSequences !== "off" || sequenceFields !== "on" || !patch)) {')
    expect(gateAt).toBeGreaterThan(-1)
    const block = SRC.slice(gateAt, gateAt + 400)
    expect(block).toContain("throw new Error(\"--evolution-v3 requires --patch, engine-only evidence, sequence fields on and option sequences off\")")
    // 必须早于 harness 分支（否则 V3 会先跑进不支持它的路径）
    expect(gateAt).toBeLessThan(SRC.indexOf("if (args.turns > 1) {"))
    // 旗标解析本身在闸之前
    expect(SRC.indexOf('const evolutionV3 = args.includes("--evolution-v3")')).toBeLessThan(gateAt)
  })

  it("输入隔离判定真的接线：一次列全、失败 exit 1，且非 V3 零拒绝（不静默 no-op）", () => {
    // 判定清单是一次性组装的数组：`v3FlagErrors(...)` 的判定 + V3 的 `--metric-ids` 必填腿
    const callAt = SRC.indexOf("const v3FlagProblems = [")
    expect(callAt).toBeGreaterThan(-1)
    // 判定放在所有旗标解析完之后（V3 依赖的 seed-pools / round / 各 mode 都已就绪）
    expect(callAt).toBeGreaterThan(SRC.indexOf('const seedPoolsPath = get("seed-pools")'))
    expect(callAt).toBeGreaterThan(SRC.indexOf("const strictReflectFlagsResult = strictReflectFlags("))
    const block = SRC.slice(callAt, callAt + 1200)
    // seed-pools 只在 V3 时进判定（非 V3 传 undefined ⇒ 判定函数恒空）
    expect(block).toContain("seedPoolsPath: evolutionV3 ? seedPoolsPath : undefined")
    expect(block).toContain("round: roundRaw !== undefined ? Number(roundRaw) : undefined")
    // `--metric-ids` 在 V3 下必填（与 plan:rewrite 的 V3 参数面同口径），且同批汇入同一份错误清单
    expect(block).toContain("...(evolutionV3 ? v3MetricIdsFlagProblems({ metricIds }) : [])")
    // 失败面：一次性列全 + exit 1（不静默降级成普通臂）
    const failAt = SRC.indexOf('console.error("--evolution-v3 输入隔离校验失败：")')
    expect(failAt).toBeGreaterThan(callAt)
    expect(SRC.slice(failAt, failAt + 300)).toContain("process.exit(1)")
    // 通过后打印关闭通道清单（启动审计面；非 V3 恒空，见 v3-evidence-input.test.ts）
    expect(SRC).toContain("for (const note of v3ClosedChannelNotes(evolutionV3)) console.log(note)")
  })

  it("外传逐局记录在 V3 下只作核对：与同次 loader 重算结果做多集合比对（旧绑定审核已停用）", () => {
    // 旧口径（一条身份只认领一次 ⇒ 同一局的不同指标被误判重复）不得再出现在 production 路径
    expect(SRC).not.toContain("auditV3MetricBinding({")
    expect(SRC).not.toContain("auditV3MetricBinding,")
    // 新口径：读外传 records → 与同一次 loader 调用重算出的 evolution.records 比
    const compareAt = SRC.indexOf("compareV3MetricRecords({ supplied: supplied.records, recomputed: evolution.records })")
    expect(compareAt).toBeGreaterThan(-1)
    // 「无法核对」与「核对不等」都必须 fail closed（V3 不猜）
    const block = SRC.slice(compareAt, compareAt + 1200)
    expect(block).toContain("process.exitCode = 1")
    expect(block).toContain("return")
    // 未给 --metric-records 时正常直接提取（只做报告级核对，不要求记录文件）
    expect(SRC).toContain("[v3] 外传 --metric-report 只做报告级核对（未给 --metric-records）：逐局记录以本轮重算为准")
  })

  it("V3 臂的输入面按段关闭：段闸一律走 v3SectionEnabled(..., args.evolutionV3 === true)", () => {
    // 本文件里真正有段闸的四个段（关闭段清单的权威表在 v3-evidence-input.ts）
    for (const section of ["opening-probe", "branch-q-scan", "decision-value", "alternates"]) {
      expect(SRC, `${section} 必须有段闸`).toContain(`v3SectionEnabled("${section}", args.evolutionV3 === true)`)
    }
    // route-audit 证据段同样接了段闸（判据表在 v3-evidence-input，表内容由该 WP 的测试钉；
    // 这里只钉 reflect 侧确实调用了它，避免"判据存在但没人用"的静默失效）
    expect(SRC).toContain('v3SectionEnabled("route-audit-evidence", args.evolutionV3 === true)')
    // flag-off 契约（helper 行为，不依赖表内容）：非 V3 恒开 ⇒ 旧注入行为逐字节不变
    for (const section of ["opening-probe", "branch-q-scan", "alternates", "route-audit-evidence"] as const) {
      expect(v3SectionEnabled(section, false), section).toBe(true)
    }
  })
})
