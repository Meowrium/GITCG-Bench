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
 * L1-8（风险/方差偏好）接线测试：`opp.threat.maxDamageWithinActions.<N>` 与后验腿
 * （`opp.threat.lethalPPost` / `opp.threat.burstPPost`）在**真实引擎对局**里
 * ① 过 validate 的字段白名单；② 走 when 求值主路径（规则真实命中）；③ 落 trace 的
 * `threat` 键面并与旧字段**并存**；④ 未注入对手牌表时按文档回落静态口径（不落后验键）。
 *
 * 历史教训（2026-10-04，同 `plan-player-io-opp-estimate.test.ts`）：字段求值上下文在
 * `plan-player-io.ts` 有多个构造点（choosePlanAction 主链的 layerCtxs / fieldContext /
 * intentFieldsForEarlyExit）——只接其中一个会得到「trace 有读数、规则永不命中」的假接通。
 * 本文件用 `perRuleHits` 直接钉「规则真的命中了」。
 *
 * 附带一条**模块通道**读数（同一文件的第一个 describe）：`field_reference` 是 harness
 * 按需模块，长文档走 `cli/modules.ts` 的**无损分段**（`MODULE_SEGMENT_CHARS = 3500`，
 * 优先在换行处切开；全文约 58k 字符 ⇒ 18 段）。默认交付 = 段目录 + 第 1 段，其余段按
 * `{"kind":"field_reference","id":N}` 续读（口径同 `prompts/harness-protocol-author.md`），
 * 因此本批新增的 `opp.threat.*` 词条（文件后段）虽然不在第 1 段里，但**按段可完整读到**，
 * 不存在 4000 字符截断造成的不可达。本 describe 钉住：文件含新词条、按段可逐字还原全文、
 * 默认交付不报 truncated、`opts.maxModuleChars` 不再作用于本模块（该模块的 opt-in 是段号，
 * 不是提高截断上限）。
 */

import { describe, expect, it, beforeAll } from "vitest"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { readFileSync } from "node:fs"
import { SandboxRunner } from "../../sandbox/runner.js"
import { PolicyPlayerIO } from "../io/policy-player-io.js"
import { BaselinePolicy } from "../policy/baseline-policy.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import { cardCountMapOf } from "./fields.js"
import { validateGamePlan } from "./validate.js"
import { createModuleResolver } from "./cli/modules.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import type { PlanTraceFile } from "./trace.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

// ── 模块通道读数（harness 按需模块 field_reference） ─────────────────────

describe("L1-8：field_reference 模块通道（harness 按需模块的分段交付面）", () => {
  it("文件含 L1-8 新词条；默认交付 = 段目录 + 第 1 段；按段请求可逐字读全文且新词条可达", async () => {
    const entries = [
      "opp.threat.maxDamageWithinActions.<N>",
      "opp.threat.lethalPPost",
      "opp.threat.burstPPost",
    ]
    const resolve = createModuleResolver("author")
    const [directory] = await resolve([{ kind: "field_reference" }])
    const raw = readFileSync(
      new URL("./prompts/field-reference.md", import.meta.url),
      "utf-8",
    )
    for (const entry of entries) {
      expect(raw).toContain(entry)
    }
    // 默认交付 = 段目录 + 第 1 段（不是 4000 字符截断）：段数 > 1、不报 truncated
    const count = Number(/field_reference: (\d+) segment/.exec(directory.content)?.[1])
    expect(count).toBeGreaterThan(1)
    expect(directory.content).toContain(`field_reference segment 1/${count}`)
    expect(directory.content).not.toContain("truncated")
    expect(directory.content.length).toBeLessThan(raw.length)
    // 默认交付只是开头，文件后段的 threat 词条本就不在第 1 段里
    expect(directory.content).not.toContain("opp.threat.lethalPPost")

    // 按段请求：段间无信息损失（拼接 = 原文）、任何段都不报截断，且三个新词条都可达
    let restored = ""
    const bodies: string[] = []
    for (let id = 1; id <= count; id++) {
      const [segment] = await resolve([{ kind: "field_reference", id }])
      expect(segment.content).not.toContain("truncated")
      const body = segment.content.slice(segment.content.indexOf("\n\n") + 2)
      bodies.push(body)
      restored += body
    }
    expect(restored).toBe(raw)
    for (const entry of entries) {
      expect(bodies.some((body) => body.includes(entry)), `${entry} 应可通过段号读到`).toBe(true)
    }

    // `maxModuleChars` 是"单模块截断"通道；长文档模块已改为无损分段 ⇒ 不再作用于
    // field_reference（默认交付逐字节不变，opt-in 通道 = 显式段号而非放宽上限）。
    const resolveWide = createModuleResolver("author", {}, { maxModuleChars: 60_000 })
    const [wide] = await resolveWide([{ kind: "field_reference" }])
    expect(wide.content).toBe(directory.content)
    expect(wide.content).not.toContain("truncated")
  })
})

// ── 真实引擎接线测试 ───────────────────────────────────────────────────

/**
 * 规则布局（priority 越小越先；引擎**首个 when 全真的规则即被选中** ⇒ 命中账只记被选中者）：
 * - `global:1`（后验闸）：`opp.estimate.revealed >= 0` + 三个 L1-8 字段 ⇒ **只在注入对手
 *   牌表的臂命中**——命中即同时证明「后验可得」与「两个 Post 字段 + 多步槽位在 when 主路径
 *   上求值得到定义值（否则规则不成立）」。
 * - `global:2`（恒真语义闸）：三个 L1-8 字段各写一条 `>= 0`，**不带** estimate 腿 ⇒
 *   在未注入对手牌表的臂命中（后验腿回落静态值 = 字段仍为定义值，回落的直接证据）；
 *   注入臂里被 global:1 遮蔽（首真即选），命中账为 0 属预期，不作断言。
 * - `global:90`：骰子耗尽兜底 declareEnd。
 */
const l18Rules: DecisionRuleV1[] = [
  {
    priority: 1,
    when: [
      { field: "opp.estimate.revealed", op: ">=", value: 0 },
      { field: "opp.threat.burstPPost", op: ">=", value: 0 },
      { field: "opp.threat.lethalPPost", op: ">=", value: 0 },
      { field: "opp.threat.maxDamageWithinActions.3", op: ">=", value: 0 },
    ],
    then: { action_case: "useSkill", skill_type: "elemental_skill" },
    reason: "posterior leg (needs the opponent deck list)",
  },
  {
    priority: 2,
    when: [
      { field: "opp.threat.burstPPost", op: ">=", value: 0 },
      { field: "opp.threat.lethalPPost", op: ">=", value: 0 },
      { field: "opp.threat.maxDamageWithinActions.3", op: ">=", value: 0 },
    ],
    then: { action_case: "useSkill", skill_type: "elemental_skill" },
    reason: "L1-8 semantic gate (readings exist => true; fallback arm)",
  },
  { priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "兜底" },
]

const l18Plan = (rules: DecisionRuleV1[]): GamePlanV1 => ({
  version: "GamePlanV1",
  planId: "l18threatpost1",
  parentPlanId: null,
  createdAt: "2026-10-09T00:00:00.000Z",
  author: "manual",
  context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
  predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: ["测试威胁"] },
  opening: { chooseActive: [], mulligan: [], reroll: [] },
  phases: [],
  rules,
  fallback: { policy: "conservative" },
})

async function runGame(plan: GamePlanV1, withOppDeck: boolean, seed = 7711): Promise<PlanTraceFile> {
  const runner = new SandboxRunner()
  const io = new PlanPlayerIO({
    side: 0,
    plan,
    gameData: data,
    ...(withOppDeck ? { opponentDeckCards: cardCountMapOf(deck1.cards) } : {}),
    trace: { planId: plan.planId, parentPlanId: plan.parentPlanId, side: 0, opponentPolicy: "baseline" },
  })
  const baselineIo = new PolicyPlayerIO({ side: 1, policy: new BaselinePolicy(), searchOptions: { enabled: false } })
  await runner.runOne([deck0, deck1], data, [io, baselineIo], { captureReplay: false, seed })
  return io.getTraceFile()
}

const actionEntriesOf = (trace: PlanTraceFile) => trace.entries.filter((e) => e.method === "action")
const threatEntriesOf = (trace: PlanTraceFile) =>
  actionEntriesOf(trace).map((e) => e.threat).filter((t): t is NonNullable<typeof t> => t !== undefined)

let withDeck: PlanTraceFile
let noDeck: PlanTraceFile

describe("opp.threat.* L1-8 接线测试（真实引擎对局）", () => {
  beforeAll(async () => {
    const plan = l18Plan(l18Rules)
    // ① 白名单腿：新字段过 validate（含 when 字段存在性）
    const validation = validateGamePlan(plan, { deck: deck0 })
    expect(validation.issues).toEqual([])
    expect(validation.ok).toBe(true)
    ;[withDeck, noDeck] = await Promise.all([runGame(plan, true), runGame(plan, false)])
  }, 180_000)

  it("注入对手牌表 ⇒ 后验腿字段走通求值主路径（global:1 命中即三字段全定义）且 trace 与旧字段并存", () => {
    expect(withDeck.summary.perRuleHits["global:1"] ?? 0).toBeGreaterThan(0)
    const threats = threatEntriesOf(withDeck)
    expect(threats.length).toBeGreaterThan(0)
    const withPost = threats.filter((t) => t.burstPPost !== undefined && t.lethalPPost !== undefined)
    expect(withPost.length).toBeGreaterThan(0)
    const t = withPost[0]
    // 与旧字段并存
    expect(t.burstP).toBeDefined()
    expect(t.lethalP).toBeDefined()
    expect(t.maxDamage).toBeDefined()
    expect(t.maxDamageAfterSwitch).toBeDefined()
    // 多步上界键：N=2 与 maxDamageAfterSwitch 逐位相等，N=3 不低于 maxDamage
    for (const x of withPost) {
      expect(x.maxDamageWithinActions2).toBe(x.maxDamageAfterSwitch)
      expect(x.maxDamageWithinActions3).toBeGreaterThanOrEqual(x.maxDamage ?? 0)
      // 后验腿只上调（文档口径：静态值是下偏估计，后验回到上界一侧）
      if (x.burstP !== undefined && x.burstPPost !== undefined) expect(x.burstPPost).toBeGreaterThanOrEqual(x.burstP)
      if (x.lethalP !== undefined && x.lethalPPost !== undefined) expect(x.lethalPPost).toBeGreaterThanOrEqual(x.lethalP)
      expect(x.burstPPost).toBeLessThanOrEqual(1)
      expect(x.lethalPPost).toBeLessThanOrEqual(1)
    }
  })

  it("未注入对手牌表（未注入的臂 / 旧语料静态回放口径）⇒ 后验闸不成立，恒真语义闸命中（回落静态值）", () => {
    // 后验不可得：Post 字段回落静态值（故 global:1 的 estimate 腿恒假）
    expect(noDeck.summary.perRuleHits["global:1"] ?? 0).toBe(0)
    expect(noDeck.summary.perRuleHits["global:2"] ?? 0).toBeGreaterThan(0)
    expect(actionEntriesOf(noDeck).every((e) => e.threat?.burstPPost === undefined)).toBe(true)
    expect(actionEntriesOf(noDeck).every((e) => e.threat?.lethalPPost === undefined)).toBe(true)
    // 但静态族与多步上界照常落键（回到旧产物形状 + 新槽位键）
    const threats = threatEntriesOf(noDeck)
    expect(threats.length).toBeGreaterThan(0)
    expect(threats.some((t) => t.burstP !== undefined && t.maxDamageWithinActions3 !== undefined)).toBe(true)
    expect(actionEntriesOf(noDeck).every((e) => e.oppEstimate === undefined)).toBe(true)
  })
})
