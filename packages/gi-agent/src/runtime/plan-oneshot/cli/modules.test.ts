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
 * 模块注册表测试：共享模块（fewshot_plan / field_reference）离线可读；
 * reflect 专属模块用临时 fixture run 目录；未知 kind / 非法 id / 大小截断。
 * （card_detail / character_detail 依赖在线卡库数据，不在单测覆盖。）
 */

import { describe, expect, it, beforeAll, afterAll } from "vitest"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import { staticDecode, staticEncode } from "@gi-tcg/assets-manager"
import { createModuleResolver, availableModuleKinds, formatPerMethodDecisions, formatReflectPerMethodLine, MAX_MODULE_CHARS } from "./modules.js"
import { RepositoryAuthorAssets } from "../repository-author-assets.js"
import type { ResolvedPortfolio } from "../portfolio.js"
import type { GamePlanV1 } from "../game-plan-v1.js"

/** 真实红牛：逐字符等于 fewshot 示例计划自己的 `context.deckCode`（同牌组用） */
const HONGNIU = "ApDg6RkOAqCw6ogPCECA9J0PCWDQ/cIPDNEgAsYQDKFgC8kQDLGQDtEQDeEQD9sQDvAA"
/** 真实雷狼：与红牛逐张不同的另一副牌（不同牌组用） */
const LEILANG = "AbDg5QQOAVCw5pcPCUBw9MIPDFAg9sYQDCFgA8kQDDGQDMoQDMGgDdEQDdEQENYRDQAA"

/** 构造最小合法 PlanTraceFile 条目 */
function makeEntry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 0,
    round: 1,
    turn: 0,
    method: "action",
    stateLogIndex: null,
    stateSignature: JSON.stringify({
      roundNumber: 1,
      currentTurn: 0,
      player: [
        {
          activeCharacterId: 101,
          character: [{ id: 101, definitionId: 1306, health: 10, maxHealth: 10, energy: 1, maxEnergy: 3, aura: 0, defeated: false }],
          dice: [8, 1, 2],
          handCard: [{ definitionId: 311502 }],
          summon: [],
          support: [],
        },
        {
          activeCharacterId: 201,
          character: [{ id: 201, definitionId: 1103, health: 7, maxHealth: 10, energy: 2, maxEnergy: 2, aura: 0, defeated: false }],
          dice: [],
          handCard: [],
          summon: [],
          support: [],
        },
      ],
    }),
    phaseId: null,
    candidateCount: 3,
    matchedRule: { scope: "global", priority: 10, reason: "测试规则" },
    fallbackUsed: false,
    chosen: { actionCase: "useSkill", skillDefId: 13061 },
    notes: [],
    thenMiss: [],
    ...over,
  }
}

function makeTrace(entries: Array<Record<string, unknown>>, side: 0 | 1 = 0): Record<string, unknown> {
  const ruleMatched = entries.filter((e) => (e as { matchedRule: unknown }).matchedRule).length
  const fallback = entries.filter((e) => (e as { fallbackUsed: boolean }).fallbackUsed).length
  return {
    version: "PlanTraceV1",
    planId: "testplan0001",
    parentPlanId: null,
    seed: 42,
    deckCodes: ["A", "B"],
    side,
    opponentPolicy: "baseline",
    entries,
    summary: {
      result: "win",
      rounds: 5,
      decisionCounts: { total: entries.length, ruleMatched, fallback },
      coverage: entries.length === 0 ? 0 : ruleMatched / entries.length,
      perRuleHits: { "global:10": ruleMatched },
      perRuleThenMiss: { "global:99": 1 },
    },
  }
}

describe("modules 注册表", () => {
  let runDir: string

  beforeAll(async () => {
    runDir = await mkdtemp(join(tmpdir(), "plan-modules-"))
    const gameDir = join(runDir, "game-000")
    await mkdir(gameDir, { recursive: true })
    const entries = [
      makeEntry({ seq: 0 }),
      makeEntry({
        seq: 1,
        matchedRule: null,
        fallbackUsed: true,
        fallbackPolicy: "conservative",
        chosen: { actionCase: "declareEnd" },
      }),
      makeEntry({ seq: 2, matchedRule: null, chosen: { actionCase: "elementalTuning" }, thenMiss: ["global:99"] }),
    ]
    await writeFile(join(gameDir, "plan_trace.json"), JSON.stringify(makeTrace(entries)), "utf-8")
    await writeFile(join(gameDir, "plan_eval.json"), JSON.stringify({
      points: [
        { seq: 0, round: 1, visitGap: 0.3, isBlunder: true, oracleBest: JSON.stringify({ actionCase: "useSkill", skillDefId: 13062 }), chosen: { actionCase: "useSkill", skillDefId: 13061 }, matchedRule: "global:10" },
        { seq: 1, round: 1, visitGap: 0.01, isBlunder: false, oracleBest: JSON.stringify({ actionCase: "declareEnd" }), chosen: { actionCase: "declareEnd" }, matchedRule: null },
      ],
    }), "utf-8")
  })

  afterAll(async () => {
    await rm(runDir, { recursive: true, force: true })
  })

  it("模块清单：author 仅共享模块，reflect 含 run 目录钻取模块", () => {
    const author = availableModuleKinds("author")
    const reflect = availableModuleKinds("reflect")
    expect(author).toContain("fewshot_plan")
    // Single 起草专用：已定稿 General 全文（分段读取）；reflect 侧不暴露
    expect(author).toContain("general_plan")
    expect(reflect).not.toContain("general_plan")
    expect(author).not.toContain("rule_drilldown")
    for (const k of ["decision_detail", "rule_drilldown", "fallback_detail", "fallback_report", "game_summary"]) {
      expect(reflect).toContain(k)
    }
  })

  it("fewshot_plan / field_reference 离线可读且带形态提示", async () => {
    // 不同牌组（真实雷狼）⇒ 示例照旧可用
    const resolve = createModuleResolver("author", { ownDeckCodes: [LEILANG] })
    const [fewshot, field] = await resolve([{ kind: "fewshot_plan" }, { kind: "field_reference" }])
    expect(fewshot.content).toContain("GamePlanV1")
    expect(fewshot.content).toContain("never copy")
    // 头部两段拼接留空格（2026-09-13 冒烟回归：曾拼出 ").Note:"）
    expect(fewshot.content).toContain("). Note: this is a plan for **a different deck**")
    expect(field.content).toContain("field_reference segment 1/")
  })

  it("fewshot_plan 完整合法且不经过 4000 字符截断", async () => {
    const resolve = createModuleResolver("author", { ownDeckCodes: [LEILANG] })
    const [m] = await resolve([{ kind: "fewshot_plan" }])
    const raw = readFileSync(fileURLToPath(new URL("../prompts/examples/fewshot-plan.json", import.meta.url)), "utf-8")
    expect(() => JSON.parse(raw)).not.toThrow()
    expect(raw.length).toBeGreaterThan(MAX_MODULE_CHARS)
    expect(m.content).toContain(raw.trim())
    expect(m.content).not.toContain("truncated")
  })

  // ── fewshot_plan 同牌组闸（用户确认的最小修复）────────────────────────────
  // 示例计划是一份真实红牛计划；起草红牛时就地送出 = 计划泄漏 + "a different deck" 事实错误。
  it("同牌组（真实红牛）⇒ 拒送示例正文，文案给出卡组码与判据", async () => {
    const raw = readFileSync(fileURLToPath(new URL("../prompts/examples/fewshot-plan.json", import.meta.url)), "utf-8")
    const planId = (JSON.parse(raw) as { planId?: string }).planId!
    const resolve = createModuleResolver("author", { ownDeckCodes: [HONGNIU] })
    const [m] = await resolve([{ kind: "fewshot_plan" }])
    expect(m.key).toBe("fewshot_plan")
    expect(m.content).toContain("fewshot_plan withheld")
    expect(m.content).toContain("this round's own deck")
    // 判据与两条卡组码都在（可核对，不是静默省略）
    expect(m.content).toContain(HONGNIU)
    expect(m.content).toContain("same-deck basis: identical deck code string")
    // 无例文/计划泄漏：正文、planId、规则内容一律不出现
    expect(m.content).not.toContain('```json')
    expect(m.content).not.toContain(planId)
    expect(m.content).not.toContain('"rules"')
    expect(m.content).not.toContain("Arataki Itto")
    expect(m.content).not.toContain(raw.trim())
    expect(m.content).not.toContain("truncated")
    // 给出替代通道，避免模型原地重试
    expect(m.content).toContain("field_reference")
    expect(m.content).toContain("do not request `fewshot_plan` again")
  })

  it("同牌组（编码不同、官方解码等价）⇒ 同样拒送，并说明等价判据", async () => {
    // 角色换序 + 行动牌换序：字符串不同，官方解码后牌表等价
    const decoded = staticDecode(HONGNIU)
    const reordered = staticEncode({
      characters: [decoded.characters[1]!, decoded.characters[0]!, decoded.characters[2]!],
      cards: [...decoded.cards].reverse(),
    })
    expect(reordered).not.toBe(HONGNIU)
    const resolve = createModuleResolver("author", { ownDeckCodes: [reordered] })
    const [m] = await resolve([{ kind: "fewshot_plan" }])
    expect(m.content).toContain("fewshot_plan withheld")
    expect(m.content).toContain("equal decks under the official sharing-code spec")
    expect(m.content).toContain("order-insensitive multiset")
    expect(m.content).not.toContain("```json")
  })

  it("无法核对（未注入己方牌表）⇒ 拒送并明确原因，不默认泄漏", async () => {
    const resolve = createModuleResolver("author")
    const [m] = await resolve([{ kind: "fewshot_plan" }])
    expect(m.content).toContain("fewshot_plan withheld")
    expect(m.content).toContain("could not verify")
    expect(m.content).toContain("no own deckCode in the module context")
    expect(m.content).not.toContain("```json")
  })

  it("不同牌组（真实雷狼）⇒ 示例仍可用，且头部声明已核对", async () => {
    const resolve = createModuleResolver("author", { ownDeckCodes: [LEILANG] })
    const [m] = await resolve([{ kind: "fewshot_plan" }])
    const raw = readFileSync(fileURLToPath(new URL("../prompts/examples/fewshot-plan.json", import.meta.url)), "utf-8")
    expect(m.content).toContain(raw.trim())
    expect(m.content).toContain("verified against this round's own deckCode under the official sharing-code spec")
    expect(m.content).not.toContain("withheld")
  })

  it("多层己方牌表（portfolio reflect）：任一层命中红牛即拒送", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0, ownDeckCodes: [LEILANG, HONGNIU] })
    const [m] = await resolve([{ kind: "fewshot_plan" }])
    expect(m.content).toContain("fewshot_plan withheld")
    expect(m.content).toContain(HONGNIU)
  })

  it("field_reference 与 general_plan 分段可逐字还原，且不报截断", async () => {
    const raw = readFileSync(fileURLToPath(new URL("../prompts/field-reference.md", import.meta.url)), "utf-8")
    const resolve = createModuleResolver("author", { generalPlanText: raw })
    for (const kind of ["field_reference", "general_plan"]) {
      const [directory] = await resolve([{ kind }])
      const count = Number(new RegExp(`${kind}: (\\d+) segment`).exec(directory.content)?.[1])
      expect(count).toBeGreaterThan(1)
      let restored = ""
      for (let id = 1; id <= count; id++) {
        const [segment] = await resolve([{ kind, id }])
        expect(segment.content).not.toContain("truncated")
        restored += segment.content.slice(segment.content.indexOf("\n\n") + 2)
      }
      expect(restored).toBe(raw)
      const [bad] = await resolve([{ kind, id: count + 1 }])
      expect(bad.content).toContain("integer segment number")
    }
  })

  it("general_plan 在非 Single 模式给出可诊断的未装载说明", async () => {
    const resolve = createModuleResolver("author")
    const [m] = await resolve([{ kind: "general_plan" }])
    expect(m.content).toContain("--general-plan")
    expect(m.content).toContain("Single author mode")
  })

  it("未知 kind 返回错误文案块且不抛异常", async () => {
    const resolve = createModuleResolver("author")
    const [m] = await resolve([{ kind: "nonsense" }])
    expect(m.content).toContain("unknown module kind")
    // author 模式请求 reflect 专属模块 = 未知
    const [m2] = await resolve([{ kind: "rule_drilldown", id: "global:10" }])
    expect(m2.content).toContain("unknown module kind")
  })

  // WP1：模块开放限制（denyKinds）是 V3 臂唯一的拒开面。正反两向都钉：
  // 显式 deny 时必须给出「本臂关闭」而不是 unknown（否则模型会改写法重试），
  // 未 deny 时行为与旧解析器逐字等价（默认路径零变）。
  it("denyKinds：被拒开的 kind 返回显式关闭说明，不落到 unknown 分支", async () => {
    const reason = "V3 反思臂不开放执行模拟或外部估值模块"
    const resolve = createModuleResolver("reflect", {}, { denyKinds: ["plan_simulate", "cf_simulate"], denyNote: reason })
    const served = await resolve([{ kind: "plan_simulate" }, { kind: "cf_simulate", id: "game-1@3" }])
    expect(served[0].content).toContain("is closed in this arm")
    expect(served[0].content).toContain(reason)
    expect(served[0].content).not.toContain("unknown module kind")
    expect(served[1].content).toContain("is closed in this arm")
    // 无 denyNote ⇒ 仍给显式关闭说明（不静默收空）
    const bare = createModuleResolver("reflect", {}, { denyKinds: ["plan_simulate"] })
    const [m] = await bare([{ kind: "plan_simulate" }])
    expect(m.content).toBe("(module kind plan_simulate is closed in this arm)")
  })

  it("denyKinds 缺省/空数组时与旧解析器同形（默认路径零变）", async () => {
    const [undefinedOpts] = await createModuleResolver("reflect")([{ kind: "plan_simulate" }])
    const [emptyOpts] = await createModuleResolver("reflect", {}, { denyKinds: [] })([{ kind: "plan_simulate" }])
    // 未 deny ⇒ 仍走原实现（缺语料/上下文 ⇒ notFound 文案），两种写法逐字同源
    expect(undefinedOpts.content).toBe(emptyOpts.content)
    expect(undefinedOpts.content).not.toContain("is closed in this arm")
  })

  it("非法 id：card_detail 的非数字 id 返回未找到", async () => {
    const resolve = createModuleResolver("author")
    const [m] = await resolve([{ kind: "card_detail", id: "abc" }])
    expect(m.content).toContain("id must be a numeric defId")
  })

  it("decision_detail：返回 trace 条目原文 + oracle 回算原文 + 相邻点", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "decision_detail", id: "game-000:0" }])
    expect(m.content).toContain("raw trace entry")
    expect(m.content).toContain("raw oracle recomputation")
    expect(m.content).toContain("13062") // oracle 推荐技能
    expect(m.content).toContain("neighboring decision points")
    // 格式错误与不存在
    const [bad] = await resolve([{ kind: "decision_detail", id: "xyz" }])
    expect(bad.content).toContain("id must have the form game-N:seq")
    const [missing] = await resolve([{ kind: "decision_detail", id: "game-000:77" }])
    expect(missing.content).toContain("no such seq")
  })

  it("rule_drilldown：命中与 thenMiss 分列", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [hit] = await resolve([{ kind: "rule_drilldown", id: "global:10" }])
    expect(hit.content).toContain("hits 1")
    expect(hit.content).toContain("✗")
    const [miss] = await resolve([{ kind: "rule_drilldown", id: "global:99" }])
    expect(miss.content).toContain("thenMiss")
    const [none] = await resolve([{ kind: "rule_drilldown", id: "global:12345" }])
    expect(none.content).toContain("neither matched nor appeared in thenMiss")
  })

  it("fallback_detail：列出全部兜底决策点", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "fallback_detail" }])
    expect(m.content).toContain("(1 total)")
    expect(m.content).toContain("conservative")
  })

  it("fallback_report：按出战角色×回合聚类，含威胁分布与代表行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plan-modules-fbr-"))
    try {
      const gameDir = join(dir, "game-000")
      await mkdir(gameDir, { recursive: true })
      const sig2 = JSON.stringify({
        roundNumber: 2,
        currentTurn: 0,
        player: [
          { activeCharacterId: 102, character: [{ id: 102, definitionId: 1407, health: 6, maxHealth: 10, energy: 2, maxEnergy: 2, aura: 0, defeated: false }], dice: [2, 2, 8, 8], handCard: [{ definitionId: 1 }, { definitionId: 2 }, { definitionId: 3 }, { definitionId: 4 }], summon: [], support: [] },
          { activeCharacterId: 201, character: [{ id: 201, definitionId: 1103, health: 7, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, defeated: false }], dice: [], handCard: [], summon: [], support: [] },
        ],
      })
      const entries = [
        makeEntry({ seq: 0 }),
        makeEntry({ seq: 1, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative", chosen: { actionCase: "declareEnd" } }),
        makeEntry({ seq: 2, matchedRule: null, fallbackUsed: true, fallbackPolicy: "aggressive", chosen: { actionCase: "useSkill", skillDefId: 13061 }, threat: { maxDamage: 10, lethal: true } }),
        makeEntry({ seq: 3, round: 2, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative", chosen: { actionCase: "declareEnd" }, stateSignature: sig2 }),
      ]
      await writeFile(join(gameDir, "plan_trace.json"), JSON.stringify(makeTrace(entries)), "utf-8")
      const resolve = createModuleResolver("reflect", { runDir: dir, side: 0 })
      const [m] = await resolve([{ kind: "fallback_report" }])
      expect(m.content).toContain("4 action decision points in total")
      expect(m.content).toContain("3 of them fallback (no rule matched, so the fallback policy ran) (75.0%)")
      expect(m.content).toContain("clustered into 2 classes")
      expect(m.content).toContain("[2 hits / 66.7%] active")
      expect(m.content).toContain("(1306) × round 1")
      expect(m.content).toContain("斩杀!×1")
      expect(m.content).toContain("(1407) × round 2")
      expect(m.content).toContain("How to judge")
      expect(m.content).toContain("representative: [game-000 seq1]")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("game_summary：结果/覆盖 + 逐决策点", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "game_summary", id: "game-000" }])
    expect(m.content).toContain("result win")
    expect(m.content).toContain("coverage=33.3%")
    const [missing] = await resolve([{ kind: "game_summary", id: "game-999" }])
    expect(missing.content).toContain("no trace file for that game")
  })

  it("模块内容硬上限截断", async () => {
    // 造一个超长 fallback 列表
    const bigDir = await mkdtemp(join(tmpdir(), "plan-modules-big-"))
    try {
      const gameDir = join(bigDir, "game-000")
      await mkdir(gameDir, { recursive: true })
      const many = Array.from({ length: 60 }, (_, i) => makeEntry({
        seq: i,
        matchedRule: null,
        fallbackUsed: true,
        fallbackPolicy: "conservative",
        chosen: { actionCase: "declareEnd" },
      }))
      await writeFile(join(gameDir, "plan_trace.json"), JSON.stringify(makeTrace(many)), "utf-8")
      const resolve = createModuleResolver("reflect", { runDir: bigDir, side: 0 })
      const [m] = await resolve([{ kind: "fallback_detail" }])
      expect(m.content.length).toBeLessThanOrEqual(MAX_MODULE_CHARS + 60)
      expect(m.content).toContain("truncated")
    } finally {
      await rm(bigDir, { recursive: true, force: true })
    }
  })
})

describe("engine-only 模块门控（eval 文件存在也只保留 trace 部分）", () => {
  let runDir: string

  beforeAll(async () => {
    // 复用主 fixture 的形态：trace + plan_eval.json 同时在场
    runDir = await mkdtemp(join(tmpdir(), "plan-modules-eo-"))
    const gameDir = join(runDir, "game-000")
    await mkdir(gameDir, { recursive: true })
    const entries = [
      makeEntry({ seq: 0 }),
      makeEntry({ seq: 1, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative", chosen: { actionCase: "declareEnd" } }),
      makeEntry({ seq: 2, matchedRule: null, chosen: { actionCase: "elementalTuning" }, thenMiss: ["global:99"] }),
    ]
    await writeFile(join(gameDir, "plan_trace.json"), JSON.stringify(makeTrace(entries)), "utf-8")
    await writeFile(join(gameDir, "plan_eval.json"), JSON.stringify({
      points: [
        { seq: 0, round: 1, visitGap: 0.3, isBlunder: true, oracleBest: JSON.stringify({ actionCase: "useSkill", skillDefId: 13062 }), chosen: { actionCase: "useSkill", skillDefId: 13061 }, matchedRule: "global:10" },
        { seq: 1, round: 1, visitGap: 0.01, isBlunder: false, oracleBest: JSON.stringify({ actionCase: "declareEnd" }), chosen: { actionCase: "declareEnd" }, matchedRule: null },
      ],
    }), "utf-8")
  })

  afterAll(async () => {
    await rm(runDir, { recursive: true, force: true })
  })

  it("decision_detail：trace 原文在，oracle 回算原文消失", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0, evidence: "engine-only" })
    const [m] = await resolve([{ kind: "decision_detail", id: "game-000:0" }])
    expect(m.content).toContain("raw trace entry")
    expect(m.content).not.toContain("oracle")
    expect(m.content).not.toContain("13062")
    // oracle 口径对照：同一目录读得出（证明是门控而非数据缺失）
    const resolveOracle = createModuleResolver("reflect", { runDir, side: 0 })
    const [m2] = await resolveOracle([{ kind: "decision_detail", id: "game-000:0" }])
    expect(m2.content).toContain("raw oracle recomputation")
  })

  it("rule_drilldown / fallback_detail / game_summary：无 oracle 对照列", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0, evidence: "engine-only" })
    const [hit] = await resolve([{ kind: "rule_drilldown", id: "global:10" }])
    expect(hit.content).toContain("hits 1")
    expect(hit.content).not.toMatch(/oracle|✗|✓/)
    const [fb] = await resolve([{ kind: "fallback_detail" }])
    expect(fb.content).toContain("(1 total)")
    expect(fb.content).not.toMatch(/oracle|✗|✓/)
    const [gs] = await resolve([{ kind: "game_summary", id: "game-000" }])
    expect(gs.content).toContain("result win")
    expect(gs.content).not.toMatch(/oracle|✗|✓/)
    const [miss] = await resolve([{ kind: "rule_drilldown", id: "global:99" }])
    expect(miss.content).toContain("thenMiss")
  })
})

describe("多对手证据包（runDirs 分组聚合与组名寻址）", () => {
  let dirA: string
  let dirB: string

  beforeAll(async () => {
    for (const [dir, seq1Chosen] of [[ "a", "declareEnd" ], [ "b", "elementalTuning" ]] as const) {
      const root = await mkdtemp(join(tmpdir(), `plan-modules-multi-${dir}-`))
      const gameDir = join(root, "game-000")
      await mkdir(gameDir, { recursive: true })
      const entries = [
        makeEntry({ seq: 0 }),
        makeEntry({ seq: 1, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative", chosen: { actionCase: seq1Chosen } }),
      ]
      await writeFile(join(gameDir, "plan_trace.json"), JSON.stringify(makeTrace(entries)), "utf-8")
      if (dir === "a") dirA = root
      else dirB = root
    }
  })

  afterAll(async () => {
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
  })

  const ctx = () => ({ side: 0 as const, runDirs: [{ label: "hongniu", dir: dirA }, { label: "shuining", dir: dirB }] })

  it("rule_drilldown / fallback_detail 跨组聚合且分组标头", async () => {
    const resolve = createModuleResolver("reflect", ctx())
    const [hit] = await resolve([{ kind: "rule_drilldown", id: "global:10" }])
    expect(hit.content).toContain("Opponent group hongniu")
    expect(hit.content).toContain("Opponent group shuining")
    expect(hit.content).toContain("hits 2")
    const [fb] = await resolve([{ kind: "fallback_detail" }])
    expect(fb.content).toContain("(2 total)")
    expect(fb.content).toContain("hongniu/game-000")
    expect(fb.content).toContain("shuining/game-000")
  })

  it("decision_detail / game_summary 需要组名前缀；裸 id 返回提示", async () => {
    const resolve = createModuleResolver("reflect", ctx())
    const [bare] = await resolve([{ kind: "decision_detail", id: "game-000:0" }])
    expect(bare.content).toContain("opponent-group prefix")
    expect(bare.content).toContain("hongniu")
    const [qualified] = await resolve([{ kind: "decision_detail", id: "shuining/game-000:1" }])
    expect(qualified.content).toContain("decision point shuining/game-000:1")
    expect(qualified.content).toContain("elementalTuning")
    const [badLabel] = await resolve([{ kind: "game_summary", id: "nobody/game-000" }])
    expect(badLabel.content).toContain("unknown group name")
    const [gs] = await resolve([{ kind: "game_summary", id: "hongniu/game-000" }])
    expect(gs.content).toContain("result win")
  })
})

describe("portfolio 上下文 plan_simulate（Phase 3a 分层矩阵）", () => {
  let dirSingle: string
  let dirGeneral: string

  beforeAll(async () => {
    for (const [tag, routing] of [["single", "single:hongniu"], ["general", "general-only"]] as const) {
      const root = await mkdtemp(join(tmpdir(), `plan-modules-pf-${tag}-`))
      const gameDir = join(root, "game-000")
      await mkdir(gameDir, { recursive: true })
      const entries = [
        makeEntry({ seq: 0, matchedRule: { scope: "global", priority: 10, reason: "通用规则" } }),
        makeEntry({ seq: 1, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative", chosen: { actionCase: "declareEnd" } }),
      ]
      const trace = { ...makeTrace(entries), routing, portfolioId: "pf000000000000" }
      await writeFile(join(gameDir, "plan_trace.json"), JSON.stringify(trace), "utf-8")
      if (tag === "single") dirSingle = root
      else dirGeneral = root
    }
  })

  afterAll(async () => {
    await rm(dirSingle, { recursive: true, force: true })
    await rm(dirGeneral, { recursive: true, force: true })
  })

  it("带 portfolio 上下文：按组路由输出分层矩阵（组标头 + routing + 汇总）", async () => {
    const mkPlan = (opponent: GamePlanV1["context"]["opponent"]): GamePlanV1 => ({
      version: "GamePlanV1",
      planId: "aaaaaaaaaaaa",
      parentPlanId: null,
      createdAt: "2026-08-30T00:00:00Z",
      author: "test",
      context: { deckCode: "ABC", opponent },
      predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 10, then: { action_case: "elementalTuning" }, reason: "通用兜底" }],
      fallback: { policy: "conservative" },
    })
    const general = mkPlan({ kind: "unknown_deck" })
    const single = mkPlan({ kind: "known_deck", deckCode: "DEF" })
    const portfolio: ResolvedPortfolio = {
      manifest: {
        version: "PlanPortfolioV1",
        generalPlan: "general.json",
        singles: [{ opponentDeckCode: "DEF", label: "hongniu", planRef: "single.json" }],
      },
      general,
      generalId: general.planId,
      singles: [{ label: "hongniu", opponentDeckCode: "DEF", planRef: "single.json", plan: single, planId: single.planId }],
      portfolioId: "pf000000000000",
    }
    const resolve = createModuleResolver("reflect", {
      side: 0,
      gameData: getData(CURRENT_VERSION),
      portfolio,
      runDirs: [
        { label: "hongniu", dir: dirSingle, singleLabel: "hongniu" },
        { label: "shuining", dir: dirGeneral },
      ],
    })
    const [m] = await resolve([{ kind: "plan_simulate" }])
    expect(m.content).toContain("Opponent group hongniu")
    expect(m.content).toContain("routing=single:hongniu")
    expect(m.content).toContain("Opponent group shuining")
    expect(m.content).toContain("routing=general-only")
    expect(m.content).toContain("Summary")
    // 组合链组：single 层键出现（single 层规则优先级高于 general 时仍前置）
    expect(m.content).toContain("single:hongniu:global:10")
    // general-only 组：general 层键
    expect(m.content).toContain("general:global:10")
  })
})

/**
 * P1-4（2026-09-20）模块可见面：switchHands / selectCard 从"对 LLM 全不可见"接进
 * game_summary、rule_drilldown、fallback_detail、fallback_report，并附 per-method
 * 分解行渲染（反思 Battle stats 段同一函数）。
 */
describe("P1-4 模块可见面（switchHands / selectCard）与 per-method 分解行", () => {
  let runDir: string

  /** 牌面 defId（真实数据：311502 = 食物，322014 = 支援）；名字随 assets 语言，断言只用数字列 */
  const CARD_A = 311502
  const CARD_B = 322014

  const switchHandsEntry = (over: Record<string, unknown> = {}) => makeEntry({
    seq: 9, method: "switchHands", round: 0, candidateCount: 5,
    matchedRule: null, fallbackUsed: true, fallbackPolicy: "keep_all",
    chosen: { actionCase: "switchHands", removedDefIds: [CARD_A, CARD_B] },
    ...over,
  })
  const selectCardEntry = (over: Record<string, unknown> = {}) => makeEntry({
    seq: 10, method: "selectCard", candidateCount: 3,
    matchedRule: null, fallbackUsed: true, fallbackPolicy: "first_candidate",
    chosen: { actionCase: "selectCard", cardDefId: CARD_A },
    ...over,
  })

  async function writeGame(dir: string, entries: Array<Record<string, unknown>>, summaryOver: Record<string, unknown> = {}): Promise<void> {
    const base = makeTrace(entries)
    const summary = { ...(base.summary as Record<string, unknown>), ...summaryOver }
    await mkdir(join(dir, "game-000"), { recursive: true })
    await writeFile(join(dir, "game-000", "plan_trace.json"), JSON.stringify({ ...base, entries, summary }), "utf-8")
  }

  beforeAll(async () => {
    runDir = await mkdtemp(join(tmpdir(), "plan-modules-p14-"))
    await writeGame(runDir, [
      makeEntry({ seq: 0 }),
      makeEntry({ seq: 1, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative", chosen: { actionCase: "declareEnd" } }),
      switchHandsEntry(),
      switchHandsEntry({
        seq: 8, matchedRule: { scope: "opening", priority: 0, reason: "mulligan rules applied" },
        fallbackUsed: false, fallbackPolicy: undefined,
      }),
      selectCardEntry(),
      selectCardEntry({ seq: 11, candidateCount: 1, chosen: { actionCase: "selectCard", cardDefId: CARD_B } }),
    ], { decisionCounts: { total: 6, ruleMatched: 2, fallback: 2, selectCard: 2 }, coverage: 0.5, coverageAllDecisions: 2 / 6 })
  })

  afterAll(async () => {
    await rm(runDir, { recursive: true, force: true })
  })

  it("game_summary：放行 switchHands / selectCard 行（带候选数与引擎代选说明），旧 action 行不变", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "game_summary", id: "game-000" }])
    // 头部：selectCard 增量读数（旧产物缺键时整段不出现，见下一条）
    expect(m.content).toContain("decision points 6 (rule matched 2, fallback 2, 2 engine-delegated selectCard picks excluded from coverage/fallback (coverage denominator 6 − 2 = 4))")
    expect(m.content).toContain("coverage=50.0%")
    // 逐行：action（旧形态）+ switchHands（opening 归因键）+ selectCard（候选数 + 说明）
    expect(m.content).toContain("[seq0] ")
    expect(m.content).toContain("| opening:0 | chose switchHands removed[")
    // keep_all 档：规则列回落 <fallback>（game_summary 从不渲染 policy 档，与 action 行同形）
    expect(m.content).toContain("| <fallback> | chose switchHands removed[")
    expect(m.content).toContain("| <engine-pick> | chose selectCard ")
    expect(m.content).toContain("(of 3 candidates)")
    expect(m.content).toContain("(of 1 candidates)")
    expect(m.content).toContain("engine-delegated first candidate")
  })

  it("game_summary：旧产物（summary 无 selectCard 键）头部文案与旧版逐字一致", async () => {
    const legacyDir = await mkdtemp(join(tmpdir(), "plan-modules-p14-legacy-"))
    try {
      await writeGame(legacyDir, [makeEntry({ seq: 0, matchedRule: null, fallbackUsed: true, chosen: { actionCase: "declareEnd" } })], {
        decisionCounts: { total: 1, ruleMatched: 0, fallback: 1 },
        coverage: 0,
      })
      const resolve = createModuleResolver("reflect", { runDir: legacyDir, side: 0 })
      const [m] = await resolve([{ kind: "game_summary", id: "game-000" }])
      expect(m.content).toContain("result win, rounds 5, decision points 1 (rule matched 0, fallback 1), coverage=0.0%")
      expect(m.content).not.toContain("engine-delegated selectCard picks excluded")
    } finally {
      await rm(legacyDir, { recursive: true, force: true })
    }
  })

  it("rule_drilldown：opening:0 现在能命中（switchHands 规则参与档）；selectCard 恒无命中", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [hit] = await resolve([{ kind: "rule_drilldown", id: "opening:0" }])
    expect(hit.content).toContain("hits 1")
    expect(hit.content).toContain("switchHands removed[")
    // general:10：两条 action 命中照旧（放行新条目不影响旧命中集合）
    const [actionHit] = await resolve([{ kind: "rule_drilldown", id: "global:10" }])
    expect(actionHit.content).toContain("hits 1")
  })

  it("fallback_detail：switchHands 逐条进清单，selectCard 折叠为一行引擎代选说明", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "fallback_detail" }])
    // 清单 = action 兜底 1 条 + switchHands keep_all 1 条（selectCard 不逐条）
    expect(m.content).toContain("all fallback decision points (2 total):")
    expect(m.content).toContain("keep_all")
    expect(m.content).toContain("switchHands removed[")
    expect(m.content).toContain("2 × selectCard: engine-delegated first candidate")
    expect(m.content).toContain("NOT a rule-coverage gap")
    // selectCard 的 chosen 行不得作为独立条目出现（避免每局多次挤掉真缺口行）
    expect(m.content).not.toContain("<engine-pick>")
  })

  it("fallback_detail：只有代选点兜底时给「无规则缺口」说明行（不误报 full rule coverage）", async () => {
    const onlyDir = await mkdtemp(join(tmpdir(), "plan-modules-p14-only-"))
    try {
      await writeGame(onlyDir, [makeEntry({ seq: 0 }), selectCardEntry()], {
        decisionCounts: { total: 2, ruleMatched: 1, fallback: 0, selectCard: 1 },
        coverage: 1,
      })
      const resolve = createModuleResolver("reflect", { runDir: onlyDir, side: 0 })
      const [m] = await resolve([{ kind: "fallback_detail" }])
      expect(m.content).toContain("no rule-coverage fallback decision points in any game")
      expect(m.content).toContain("1 × selectCard: engine-delegated first candidate")
    } finally {
      await rm(onlyDir, { recursive: true, force: true })
    }
  })

  it("fallback_report：口径仍为 action（代选点不进分母），两类读数在 header 单列", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "fallback_report" }])
    // 分母：2 条 action（1 命中 1 兜底）；switchHands / selectCard 都不进 (active × round) 聚类
    expect(m.content).toContain("2 action decision points in total, 1 of them fallback")
    expect(m.content).toContain("2 × selectCard: engine-delegated first candidate")
    expect(m.content).toContain("1 × switchHands (opening mulligan): fallbackPolicy keep_all")
  })

  it("formatPerMethodDecisions：固定方法序 + 未知方法字典序；空输入空串", () => {
    expect(formatPerMethodDecisions({
      selectCard: { total: 6, ruleMatched: 0, fallback: 6 },
      action: { total: 42, ruleMatched: 30, fallback: 12 },
      zzz: { total: 1, fallback: 1 },
      chooseActive: { total: 1, fallback: 1 },
    })).toBe("action:42/12 chooseActive:1/1 selectCard:6/6 zzz:1/1")
    expect(formatPerMethodDecisions({})).toBe("")
    expect(formatPerMethodDecisions(undefined)).toBe("")
    expect(formatPerMethodDecisions({ switchHands: { total: 2, ruleMatched: 1, fallback: 1 } })).toBe("switchHands:2/1")
  })

  it("formatReflectPerMethodLine：新产物带 selectCard 换算注记；旧产物给显式降级行", () => {
    const line = formatReflectPerMethodLine({
      perMethod: { action: { total: 42, ruleMatched: 30, fallback: 12 }, selectCard: { total: 6, ruleMatched: 0, fallback: 6 } },
      selectCardDecisions: 6,
    })
    expect(line).toContain("Per-method breakdown (decisions/fallback): action:42/12 selectCard:6/6")
    expect(line).toContain("48 − 6 = 42 rule-evaluable decision points")
    expect(line).toContain("does not sum to the coverage/fallback figures above")
    // 批跑级 selectCardDecisions 缺省时回落 perMethod.selectCard.total；总点数 = 桶 total 求和
    expect(formatReflectPerMethodLine({
      perMethod: { action: { total: 3, ruleMatched: 1, fallback: 1 }, selectCard: { total: 1, ruleMatched: 0, fallback: 1 } },
    })).toContain("4 − 1 = 3 rule-evaluable decision points")
    // 无 selectCard 键（旧批跑）但 perMethod 聚合存在 → 通用注记、不出现具体数字
    const legacyLine = formatReflectPerMethodLine({ perMethod: { action: { total: 3, ruleMatched: 1, fallback: 2 } } })
    expect(legacyLine).toContain("action:3/2")
    expect(legacyLine).not.toContain("rule-evaluable decision points")
    // 更旧（summary.json 无 perMethod）→ 显式降级行，不静默省略
    const degraded = formatReflectPerMethodLine({})
    expect(degraded).toContain("unavailable")
    expect(degraded).toContain("older plan:batch")
  })
})

// ── P2-7：infoFlow 归因段接进四个模块文本化器 ──────────────────────────────

describe("P2-7 infoFlow 接进模块文本化器（game_summary / decision_detail / fallback_detail / rule_drilldown）", () => {
  let runDir: string

  // 三个可辨识的归因段（断言只用与名字/defId 无关的片段：reason / ×N / varName 值）
  const FLOW_DISPOSED = [{ kind: "remove", who: 0, defId: 321018, area: "support", reason: "disposed" }]
  const FLOW_DRAW2 = [{ kind: "create", who: 0, defId: 311502, area: "hand", count: 2 }]
  const FLOW_VAR = [{ kind: "var", defId: 322014, varName: "usage", from: 1, to: 0, dir: "down" }]

  beforeAll(async () => {
    runDir = await mkdtemp(join(tmpdir(), "plan-modules-p27-"))
    await mkdir(join(runDir, "game-000"), { recursive: true })
    const entries = [
      // 0：规则命中 + 归因段（rule_drilldown 命中行 / game_summary / decision_detail 邻居）
      makeEntry({ seq: 0, infoFlow: FLOW_DISPOSED }),
      // 1：兜底 + thenMiss（fallback_detail 行 / rule_drilldown 落空行）
      makeEntry({
        seq: 1, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative",
        chosen: { actionCase: "declareEnd" }, thenMiss: ["global:99"], infoFlow: FLOW_DRAW2,
      }),
      // 2：规则命中 + thenMiss + 变量归因（命中行与落空行的段互不串扰）
      makeEntry({ seq: 2, thenMiss: ["global:99"], infoFlow: FLOW_VAR }),
      // 3：旧产物形态（无 infoFlow 键）⇒ 行必须逐字节退化为旧形态
      makeEntry({ seq: 3 }),
    ]
    const trace = makeTrace(entries)
    await writeFile(join(runDir, "game-000", "plan_trace.json"), JSON.stringify({ ...trace, entries }), "utf-8")
  })

  afterAll(async () => {
    await rm(runDir, { recursive: true, force: true })
  })

  const flowLines = (content: string) => content.split("\n").filter((l) => l.includes("between:"))
  /** 取含指定 seq 号的模块行（`[seqN]` 前缀） */
  const lineOf = (content: string, seq: number) => content.split("\n").find((l) => l.startsWith(`[seq${seq}]`))!
  /** 取含 `seqN]` 的模块行（fallback_detail 行带 game 名前缀，行首不是 `[seqN]`） */
  const lineWithSeq = (content: string, seq: number) => content.split("\n").find((l) => l.includes(`seq${seq}]`))!

  it("game_summary：三条带归因段的行 + 无键行逐字节退化", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "game_summary", id: "game-000" }])
    expect(lineOf(m.content, 0)).toContain("| between: -support[")
    expect(lineOf(m.content, 0)).toContain("(disposed)")
    expect(lineOf(m.content, 1)).toContain("| between: +hand[")
    expect(lineOf(m.content, 1)).toContain("×2")
    expect(lineOf(m.content, 2)).toContain("| between: var ")
    expect(lineOf(m.content, 2)).toContain(".usage 1→0")
    // 旧产物行：无 between 段，其余列与既有形态一致
    const seq3 = lineOf(m.content, 3)
    expect(seq3).not.toContain("between:")
    expect(seq3).toContain("| chose useSkill ")
    expect(flowLines(m.content)).toHaveLength(3)
  })

  it("decision_detail：邻居条目行带归因段；本条目的 infoFlow 仍在 raw trace entry JSON 里", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "decision_detail", id: "game-000:1" }])
    expect(m.content).toContain("neighboring decision points:")
    // 邻居 = seq0（-support…disposed）与 seq2（var …usage 1→0）
    expect(m.content).toContain("- [seq0 action] ")
    expect(m.content).toContain("(disposed)")
    expect(m.content).toContain("- [seq2 action] ")
    expect(m.content).toContain(".usage 1→0")
    // 本条目（seq1）的 infoFlow 原样在 raw JSON 中（JSON.stringify 保留增量键）
    expect(m.content).toContain(`"infoFlow":[{"kind":"create"`)
    expect(flowLines(m.content)).toHaveLength(2)
  })

  it("fallback_detail：兜底行带归因段（formatFallbackLine 单一构造点）", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    const [m] = await resolve([{ kind: "fallback_detail" }])
    const line = lineWithSeq(m.content, 1)
    expect(line).toContain("| fallback (conservative) ")
    expect(line).toContain("| between: +hand[")
    expect(line).toContain("×2")
    // 唯一的兜底条目 ⇒ 恰好一行带段
    expect(flowLines(m.content)).toHaveLength(1)
  })

  it("rule_drilldown：命中行与落空行都带归因段（同位置同一函数）", async () => {
    const resolve = createModuleResolver("reflect", { runDir, side: 0 })
    // global:10 命中 seq0 / seq2 / seq3（seq3 无键 ⇒ 不带段）
    const [hit] = await resolve([{ kind: "rule_drilldown", id: "global:10" }])
    expect(hit.content).toContain("hits 3")
    expect(hit.content).toContain("(disposed)")
    expect(hit.content).toContain(".usage 1→0")
    expect(flowLines(hit.content)).toHaveLength(2)
    // global:99 落空 seq1 / seq2 ⇒ 两行都带段
    const [miss] = await resolve([{ kind: "rule_drilldown", id: "global:99" }])
    expect(miss.content).toContain("thenMiss records:")
    expect(miss.content).toContain("thenMiss (when all true but then zero hits) | between: +hand[")
    expect(miss.content).toContain("thenMiss (when all true but then zero hits) | between: var ")
    expect(flowLines(miss.content)).toHaveLength(2)
  })
})

// ── 逐局渲染视角：trace.side ?? ctx.side（alternateFirstPlayer 交替局）────────

describe("逐局渲染视角（trace.side 优先；alternateFirstPlayer 交替局）", () => {
  /**
   * 视角可辨的最小签名：player0（请求侧 0）手牌 2 / 存活 2 / 骰 electro2+omni1，
   * player1（请求侧 1）手牌 0 / 存活 1 / 无骰。断言一律只用两侧不对等的列
   * （`hand N | opp hand N` / `alive NvM` / `dice[…]` / 聚类 defId），不依赖卡名。
   */
  const SIDE_SIG = JSON.stringify({
    roundNumber: 3,
    currentTurn: 1,
    player: [
      {
        activeCharacterId: 1,
        character: [
          { id: 1, definitionId: 1407, health: 8, maxHealth: 10, energy: 2, maxEnergy: 3, aura: 0, defeated: false },
          { id: 3, definitionId: 1403, health: 6, maxHealth: 10, energy: 0, maxEnergy: 3, aura: 0, defeated: false },
        ],
        dice: [4, 4, 8],
        handCard: [{ definitionId: 311502 }, { definitionId: 311503 }],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
      },
      {
        activeCharacterId: 2,
        character: [
          { id: 2, definitionId: 1103, health: 7, maxHealth: 10, energy: 2, maxEnergy: 2, aura: 1, defeated: false },
          { id: 4, definitionId: 1104, health: 0, maxHealth: 10, energy: 0, maxEnergy: 3, aura: 0, defeated: true },
        ],
        dice: [],
        handCard: [],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
      },
    ],
  })
  /** infoFlow 的 `who` 归属只能由渲染侧决定：`who: 0` 在执舵侧 1 的局里 = 对手事件（`opp ` 前缀） */
  const FLOW_WHO0 = [{ kind: "create", who: 0, defId: 311502, area: "hand", count: 2 }]

  const dirs: string[] = []
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true })
  })

  /** 写一个最小 run 目录；`side === undefined` ⇒ 删掉 trace 的 `side` 键（旧产物形态） */
  async function writeRunDir(games: Array<{ game: string; side?: 0 | 1 }>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "plan-modules-side-"))
    dirs.push(dir)
    for (const g of games) {
      await mkdir(join(dir, g.game), { recursive: true })
      const entries = [
        makeEntry({ seq: 0, stateSignature: SIDE_SIG, infoFlow: FLOW_WHO0 }),
        makeEntry({
          seq: 1,
          stateSignature: SIDE_SIG,
          matchedRule: null,
          fallbackUsed: true,
          fallbackPolicy: "conservative",
          chosen: { actionCase: "declareEnd" },
        }),
      ]
      const trace = makeTrace(entries, g.side ?? 0)
      if (g.side === undefined) delete trace.side
      await writeFile(join(dir, g.game, "plan_trace.json"), JSON.stringify(trace), "utf-8")
    }
    return dir
  }

  const serve = async (dir: string, req: { kind: string; id?: string }) =>
    (await createModuleResolver("reflect", { runDir: dir, side: 0, evidence: "engine-only" })([req]))[0].content

  it("seat0 局（trace.side = 0 = ctx.side）逐字节不变，且与 trace.side 缺失（旧产物）输出全等", async () => {
    // 显式 side=0 vs 无 side 键 = 修复前代码恒走的那条路（恒用 ctx.side）⇒ 全等即"seat0 逐字节不变"
    const explicit = await writeRunDir([{ game: "game-0001", side: 0 }])
    const legacy = await writeRunDir([{ game: "game-0001" }])
    const reqs: Array<{ kind: string; id?: string }> = [
      { kind: "game_summary", id: "game-0001" },
      { kind: "decision_detail", id: "game-0001:0" },
      { kind: "fallback_detail" },
      { kind: "fallback_report" },
      { kind: "rule_drilldown", id: "global:10" },
    ]
    for (const req of reqs) {
      const a = await serve(explicit, req)
      const b = await serve(legacy, req)
      expect(a).toBe(b)
      // 且确实是请求侧 0 的视角（不因修复而变）
      expect(a).toContain("hand 2[311502,311503] | opp hand 0")
      expect(a).toContain("alive 2v1")
    }
  })

  it("seat1 局（trace.side = 1 ≠ ctx.side）逐模块翻正 our/opp 归属", async () => {
    const seat1 = await writeRunDir([{ game: "game-0002", side: 1 }])
    const legacy = await writeRunDir([{ game: "game-0002" }]) // 无 side ⇒ 旧口径（ctx.side=0）
    const reqs: Array<{ kind: string; id?: string }> = [
      { kind: "game_summary", id: "game-0002" },
      { kind: "decision_detail", id: "game-0002:0" },
      { kind: "fallback_detail" },
      { kind: "fallback_report" },
      { kind: "rule_drilldown", id: "global:10" },
    ]
    for (const req of reqs) {
      const fixed = await serve(seat1, req)
      const wrong = await serve(legacy, req)
      // 翻正：执舵侧（player1）成为 our
      expect(fixed).toContain("hand 0 | opp hand 2")
      expect(fixed).toContain("alive 1v2")
      expect(fixed).not.toContain("hand 2[311502,311503] | opp hand 0")
      // 旧口径（tie 到请求侧）确实相反 ⇒ 本断言证明的是"变了且变对了"
      expect(wrong).toContain("hand 2[311502,311503] | opp hand 0")
      expect(fixed).not.toBe(wrong)
    }
    // fallback_report 的聚类键"我方出战角色"随视角取到正确一侧（player1 的出战 defId 1103）
    expect(await serve(seat1, { kind: "fallback_report" })).toContain("(1103)")
    expect(await serve(legacy, { kind: "fallback_report" })).toContain("(1407)")
  })

  it("infoFlow 归因段的 opp 前缀同样按该局执舵侧（formatInfoFlow 的 side 入参）", async () => {
    const seat0 = await writeRunDir([{ game: "game-0001", side: 0 }])
    const seat1 = await writeRunDir([{ game: "game-0002", side: 1 }])
    // who=0 的事件：执舵侧 0 的局 = 本侧事件（无前缀）；执舵侧 1 的局 = 对手事件（`opp ` 前缀）
    expect(await serve(seat0, { kind: "game_summary", id: "game-0001" })).toContain("between: +hand[")
    expect(await serve(seat1, { kind: "game_summary", id: "game-0002" })).toContain("between: opp +hand[")
  })

  it("同一 run 目录内逐局解析（混合 0/1）：各局行各按自己的执舵侧", async () => {
    const mixed = await writeRunDir([{ game: "game-0001", side: 0 }, { game: "game-0002", side: 1 }])
    const details = (await serve(mixed, { kind: "fallback_detail" })).split("\n")
    const lineOfGame = (game: string) => details.find((l) => l.startsWith(`[${game} seq`))!
    expect(lineOfGame("game-0001")).toContain("hand 2[311502,311503] | opp hand 0")
    expect(lineOfGame("game-0002")).toContain("hand 0 | opp hand 2")
    // 同一 drilldown 的两条命中行（各局一行）分属两个视角
    const hits = (await serve(mixed, { kind: "rule_drilldown", id: "global:10" })).split("\n")
    const hitOfGame = (game: string) => hits.find((l) => l.startsWith(`[${game} `))!
    expect(hitOfGame("game-0001")).toContain("hand 2[311502,311503] | opp hand 0")
    expect(hitOfGame("game-0002")).toContain("hand 0 | opp hand 2")
  })

  it("RepositoryAuthorAssets(v4.0.0) 可离线响应 character_detail:1104 与 card_detail", async () => {
    const dir = await writeRunDir([{ game: "game-0001", side: 0 }])
    const resolve = createModuleResolver("reflect", {
      runDir: dir,
      side: 0,
      evidence: "engine-only",
      assets: new RepositoryAuthorAssets("v4.0.0"),
      gameData: getData("v4.0.0"),
    })
    const served = await resolve([
      { kind: "character_detail", id: 1104 },
      { kind: "card_detail", id: 322007 },
    ])
    expect(served).toHaveLength(2)
    expect(served[0]!.content).toContain("1104")
    expect(served[0]!.content).toContain("重云")
    expect(served[0]!.content).not.toContain("not found")
    expect(served[0]!.content).not.toContain("not iterable")
    expect(served[1]!.content).toContain("322007")
    expect(served[1]!.content).not.toContain("not found")
  })
})
