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
 * ③（2026-10-10）落盘前「弃牌自相残杀」校验的判据与触发面单测。
 *
 * 取证：`output/l1-integration-battles-20261010/OBSERVATIONS.md` §5.6/§6.5——reflect 轮里
 * merge feedback 的 ⑨b advisory lint 点名了 6 张"会被自己的弃牌选择器烧掉的牌"，模型补了
 * 5 张、**漏 `322008 立本`**，落盘后 20 局实跑把它烧了 1 次（`r1/game-0014 seq27`）。
 *
 * 本文件钉四件事：
 * ① **差集口径**：`checkDiscardBurn`（判据内核 = `discardBurnRisksOf`，与 ⑨b advisory
 *    **同源**）覆盖 forbid 保护内/外、allow 收窄、`duplicates_only`、`prefer`、forbid_tags；
 * ② **retry 触发面**：`runOneShotDrafting` 注入 `burn` ⇒ 命中即回注（独立预算，不占
 *    `--repair` 的 lint 预算），干净稿落盘零 delta；
 * ③ **预算真耗尽仍要落盘** ⇒ 产物写 `sampling.discardBurnRisk`（`markDiscardBurnRiskPlan`）
 *    且 planId 不变（`sampling` 不进内容寻址）；
 * ④ **无风险 ⇒ 零行为差**：无键、prompt 无新回注头、`landPlanArtifacts` 字节不变。
 *
 * 不 mock LLM：`runOneShotDrafting` 的三条判定腿由测试注入（与既有 salvage 单测同族）。
 */

import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { CardFaceTable } from "../card-face-table.js"
import { checkDiscardBurn, lintPlan, DISCARD_BURN_ISSUE_PREFIX, DISCARD_BURN_RETRY_BUDGET, shouldFeedBackDiscardBurn } from "../fields-lint.js"
import type { PlanLintContext } from "../fields-lint.js"
import type { DecisionRuleV1, GamePlanV1 } from "../game-plan-v1.js"
import { computePlanId } from "../validate.js"
import { runAgentLoop } from "./agent-loop.js"
import { landPlanArtifacts, markAdoptionNotePlan, markDiscardBurnRiskPlan, markSalvagePlan } from "./plan-landing.js"
import { runOneShotDrafting } from "./run-plan-author.js"

const cleanups: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "discard-burn-"))
  cleanups.push(dir)
  return dir
}
afterEach(async () => {
  while (cleanups.length > 0) await rm(cleanups.pop()!, { recursive: true, force: true })
})

/** 事故素材里的三张牌（真名见 OBSERVATIONS §5.6）：立本 / 须弥城 / 元素共鸣·热诚之火 */
const LIBEN = 322008
const SUMERU = 321010
const PYRO_RESONANCE = 331302

/** 最小计划骨架（判定腿由测试注入 ⇒ 只需形状自洽） */
function plan(rules: DecisionRuleV1[], over: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "base-plan-id",
    parentPlanId: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    author: "test",
    sampling: { temperature: 0.2, seed: 7 },
    context: { deckCode: "code", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
    ...over,
  }
}

/** 调和规则（discard 由用例给定） */
const tuningRule = (discard?: DecisionRuleV1["then"]["discard"]): DecisionRuleV1 => ({
  priority: 45,
  when: [{ field: "hand.count", op: ">=", value: 6 }],
  then: { action_case: "elementalTuning", ...(discard !== undefined ? { discard } : {}) },
  reason: "tune when the hand is flooded",
})

/** 引用某张牌的规则（引用腿：then.card_def_id） */
const playRule = (cardDefId: number, priority = 54): DecisionRuleV1 => ({
  priority,
  when: [],
  then: { action_case: "playCard", card_def_id: cardDefId },
  reason: "play the card",
})

/** 只提供 `get`（tags）与 `nameOf` 的卡面桩：判据只消费这两项 */
function faceStub(tagsById: Record<number, string[]>): CardFaceTable {
  return {
    get: (id: number) => (tagsById[id] !== undefined ? { tags: tagsById[id] } : undefined),
    nameOf: (id: number) => `Card${id}`,
  } as unknown as CardFaceTable
}

describe("③ 差集口径：checkDiscardBurn（判据内核与 ⑨b advisory 同源）", () => {
  it("**事故复现**：forbid 清单含另 5 张、缺 322008 ⇒ 确定性报出 322008（且只报它）", () => {
    // plan.r1.json rules[21] 的真实形状：14 项 forbid + prefer ["*"]，引用腿含 322008
    const forbid = [330002, 332001, 332004, 332005, 213031, 311502, 321010, 322017, 312302, 333003, 333009, 333011, 331301, 331302]
    const p = plan([
      tuningRule({ forbid_def_ids: forbid, prefer: ["*"] }),
      playRule(331302),
      playRule(LIBEN), // rules[9].then.card_def_id = 322008（模型漏掉的那张）
      playRule(331301),
      playRule(330002),
    ])
    const burn = checkDiscardBurn(p)
    expect(burn.defIds).toEqual([LIBEN])
    expect(burn.byRule).toHaveLength(1)
    expect(burn.byRule[0]!.path).toBe("rules[0]")
    expect(burn.issues).toHaveLength(1)
    expect(burn.issues[0]!.startsWith(`rules[0].then.discard ${DISCARD_BURN_ISSUE_PREFIX}`)).toBe(true)
    expect(burn.issues[0]!).toContain(String(LIBEN))
    expect(burn.issues[0]!).toContain("rules[2].then.card_def_id") // 引用位置逐条点名
    expect(burn.issues[0]!).toContain("forbid_def_ids")
    // 保护内的牌一律不报（331302 / 330002 / 332001 … 在 forbid 里）
    expect(burn.defIds).not.toContain(PYRO_RESONANCE)
  })

  it("对照组（修好的 forbid 清单：补上 322008）⇒ 空差集（零风险、零键）", () => {
    const fixed = [330002, 332001, 332004, 332005, 213031, 311502, 321010, 322017, 312302, 333003, 333009, 333011, 331301, 331302, LIBEN]
    const p = plan([tuningRule({ forbid_def_ids: fixed, prefer: ["*"] }), playRule(LIBEN), playRule(331302)])
    const burn = checkDiscardBurn(p)
    expect(burn.defIds).toEqual([])
    expect(burn.issues).toEqual([])
    expect(burn.byRule).toEqual([])
    expect(shouldFeedBackDiscardBurn(burn, 0)).toBe(false)
  })

  it("mulligan keep / selectCard choose 也是引用腿（不止 then.card_def_id）", () => {
    const p = plan([tuningRule({ forbid_def_ids: [SUMERU] })], {
      opening: {
        chooseActive: [],
        mulligan: [{ keep: { cardDefId: LIBEN }, reason: "0 费立本是最强开局资源" }],
        reroll: [],
      },
      selectCard: [{ when: [], choose: { cardDefId: SUMERU }, reason: "拿须弥城" }] as unknown as GamePlanV1["selectCard"],
    })
    const burn = checkDiscardBurn(p)
    // 322008 由 mulligan keep 引用且未被 forbid ⇒ 命中；321010 被 forbid 保护 ⇒ 不命中
    expect(burn.defIds).toEqual([LIBEN])
    expect(burn.byRule[0]!.refs[0]!.paths[0]).toBe("opening.mulligan[0].keep.cardDefId")
  })

  it("allow_def_ids / allow_tags 收窄到别的牌 ⇒ 它不可能被选中 ⇒ 空", () => {
    const narrowed = checkDiscardBurn(plan([tuningRule({ allow_def_ids: [332006] }), playRule(LIBEN)]))
    expect(narrowed.defIds).toEqual([])
    const allowed = checkDiscardBurn(plan([tuningRule({ allow_def_ids: [LIBEN] }), playRule(LIBEN)]))
    expect(allowed.defIds).toEqual([LIBEN])
    // 白名单 = allow_def_ids ∪ allow_tags（并集）：命中任一即允许 ⇒ tag 腿放行 ⇒ 命中
    const byTag = checkDiscardBurn(
      plan([tuningRule({ allow_tags: ["item"] }), playRule(LIBEN)]),
      { cardFace: faceStub({ [LIBEN]: ["item"] }) },
    )
    expect(byTag.defIds).toEqual([LIBEN])
  })

  it("`duplicates_only: true` ⇒ 全树不判（只弃冗余副本，与 ⑨b 同一纪律）", () => {
    const burn = checkDiscardBurn(plan([tuningRule({ duplicates_only: true }), playRule(LIBEN)]))
    expect(burn.defIds).toEqual([])
    // 但它对 ⑨b 仍是"有约束"⇒ 不报"无 discard 选择器"
    expect(lintPlan(plan([tuningRule({ duplicates_only: true }), playRule(LIBEN)])).filter((f) => f.kind === "tuning")).toEqual([])
  })

  it("forbid_tags 保护（需要卡面 tags；取不到 tags ⇒ 不判 ⇒ 宁漏）", () => {
    const ctx: PlanLintContext = { cardFace: faceStub({ [LIBEN]: ["item"] }) }
    expect(checkDiscardBurn(plan([tuningRule({ forbid_tags: ["item"] }), playRule(LIBEN)]), ctx).defIds).toEqual([])
    // 无卡面表 ⇒ tag 腿不判 ⇒ 仍报（宁可漏判，不误报）
    expect(checkDiscardBurn(plan([tuningRule({ forbid_tags: ["item"] }), playRule(LIBEN)])).defIds).toEqual([LIBEN])
  })

  it("`prefer` 不缩小风险集（只改排序：未列入 prefer 的牌排最后，仍可被弃）", () => {
    const withStar = checkDiscardBurn(plan([tuningRule({ prefer: ["*"] }), playRule(LIBEN)]))
    expect(withStar.defIds).toEqual([LIBEN])
    const withoutIt = checkDiscardBurn(plan([tuningRule({ prefer: [SUMERU] }), playRule(LIBEN)]))
    expect(withoutIt.defIds).toEqual([LIBEN])
  })

  it("无 discard 选择器（spec 缺省）= 全树引用都在风险面内（引擎弃 hand slot 1）", () => {
    const burn = checkDiscardBurn(plan([tuningRule(), playRule(LIBEN), playRule(SUMERU)]))
    expect(burn.defIds).toEqual([LIBEN, SUMERU].sort((a, b) => a - b))
    expect(burn.issues[0]!).toContain("2 card(s)")
  })

  it("结构性边界：无调和规则 / 无引用 / 意图局部规则同扫", () => {
    // 无调和规则 ⇒ 零
    expect(checkDiscardBurn(plan([playRule(LIBEN)])).defIds).toEqual([])
    // 有调和规则但树里没有任何引用 ⇒ 零
    expect(checkDiscardBurn(plan([tuningRule({ prefer: ["*"] })])).defIds).toEqual([])
    // V2 意图局部规则同样枚举（path = intents[k].rules[i]）
    const withIntents = plan([], {
      intents: [{ id: "burst", rules: [tuningRule({ prefer: ["*"] }), playRule(LIBEN)] }],
    } as unknown as Partial<GamePlanV1>)
    const burn = checkDiscardBurn(withIntents)
    expect(burn.defIds).toEqual([LIBEN])
    expect(burn.byRule[0]!.path).toBe("intents[0].rules[0]")
  })

  it("⑨b advisory 保留不动：判据内核抽出后 message 逐字不变（兼容钉）", () => {
    const p = plan([tuningRule({ forbid_def_ids: [SUMERU], prefer: ["*"] }), playRule(LIBEN)])
    const f = lintPlan(p).filter((x) => x.kind === "tuning")
    expect(f).toHaveLength(1)
    expect(f[0]!.path).toBe("rules[0].then.discard")
    expect(f[0]!.message).toBe(
      `this discard selector can still tune away cards the plan itself needs: ${LIBEN} (referenced by rules[1].then.card_def_id) — add them to forbid_def_ids (or switch to duplicates_only) so the tuning cannot throw away a combo piece; advisory lint, it never blocks the plan`,
    )
    // 同一棵树上：advisory 照报（warning）且差集校验同时命中（可回注/可留痕）——两者同源但**判据面不同**
    expect(checkDiscardBurn(p).defIds).toEqual([LIBEN])
    // 反向：allow 白名单把它排除出可弃集合 ⇒ ⑨b 与差集校验**都不报**（都不可能的弃牌目标）
    const narrowed = plan([tuningRule({ allow_def_ids: [332006], prefer: ["*"] }), playRule(LIBEN)])
    expect(lintPlan(narrowed).filter((x) => x.kind === "tuning")).toEqual([])
    expect(checkDiscardBurn(narrowed).defIds).toEqual([])
  })

  it("回注闸（P0B 默认 budget=0 关闭强迫打回，显式正 budget 仍生效）", () => {
    const hit = checkDiscardBurn(plan([tuningRule({ prefer: ["*"] }), playRule(LIBEN)]))
    expect(DISCARD_BURN_RETRY_BUDGET).toBe(0)
    expect(shouldFeedBackDiscardBurn(hit, 0)).toBe(false)
    expect(shouldFeedBackDiscardBurn(hit, 0, 1)).toBe(true)
    expect(shouldFeedBackDiscardBurn(hit, 1, 1)).toBe(false)
    expect(shouldFeedBackDiscardBurn(hit, 5, 1)).toBe(false)
    expect(shouldFeedBackDiscardBurn(checkDiscardBurn(plan([])), 0, 1)).toBe(false)

    // P0B: discardBurnAdvisory=false 仅静默非空 selector 的 ⑨b 啰嗦提醒，空 selector (⑨a) 仍照报
    const nonEmpty = plan([tuningRule({ forbid_def_ids: [SUMERU], prefer: ["*"] }), playRule(LIBEN)])
    expect(lintPlan(nonEmpty, undefined, { discardBurnAdvisory: false }).filter((x) => x.kind === "tuning")).toEqual([])
    const emptySpec = plan([tuningRule({}), playRule(LIBEN)])
    expect(lintPlan(emptySpec, undefined, { discardBurnAdvisory: false }).filter((x) => x.kind === "tuning")).toHaveLength(1)
  })
})

describe("③ 留痕键：markDiscardBurnRiskPlan（sampling，不进内容寻址）", () => {
  it("写升序去重数组 + planId 不变；与 adoptionNote / salvage 叠加互不抹除", () => {
    const p = plan([tuningRule({ prefer: ["*"] }), playRule(LIBEN)])
    const before = computePlanId(p)
    const marked = markDiscardBurnRiskPlan(p, [SUMERU, LIBEN, LIBEN])
    expect(marked.sampling?.discardBurnRisk).toEqual([SUMERU, LIBEN].sort((a, b) => a - b))
    expect(marked.planId).toBe(before) // sampling 退出内容寻址（H12）
    expect(marked.planId).toBe(computePlanId(marked))
    const stacked = markSalvagePlan(markAdoptionNotePlan(marked, "note-x"))
    expect(stacked.sampling?.discardBurnRisk).toEqual([SUMERU, LIBEN].sort((a, b) => a - b))
    expect(stacked.sampling?.adoptionNote).toBe("note-x")
    expect(stacked.sampling?.salvage).toBe(true)
    expect(stacked.planId).toBe(before)
  })
})

describe("③ 触发面：runOneShotDrafting 的 burn 回注与留痕", () => {
  /** 注入面桩：`burn` 按 planId 决定风险（"risky" ⇒ [322008]，其余 ⇒ 空） */
  function deps(out: string, raws: readonly string[], over: { repair?: number; burnBudget?: number; riskOf?: (p: GamePlanV1) => number[] } = {}) {
    let calls = 0
    const prompts: string[] = []
    const burn = (p: GamePlanV1) => {
      const defIds = over.riskOf ? over.riskOf(p) : p.planId === "risky" ? [LIBEN] : []
      return {
        defIds,
        byRule: defIds.length > 0 ? [{ path: "rules[0]", defIds, refs: [{ defId: defIds[0]!, paths: ["rules[1].then.card_def_id"] }] }] : [],
        issues: defIds.map((d) => `rules[0].then.discard ${DISCARD_BURN_ISSUE_PREFIX} risky card ${d}`),
      }
    }
    return {
      prompts,
      deps: {
        out,
        repair: over.repair ?? 1,
        ...(over.burnBudget !== undefined ? { burnBudget: over.burnBudget } : {}),
        system: "SYS",
        user: "USER",
        seed: 7,
        chat: async (req: { user: string; seed: number | undefined }) => {
          prompts.push(req.user)
          return { content: raws[calls++] ?? "{}" }
        },
        prepare: (parsed: unknown) => ({ plan: parsed as GamePlanV1, dropped: [] as string[] }),
        validate: () => ({ ok: true, issues: [] }),
        lint: () => [],
        burn,
      },
    }
  }

  it("P0B 默认 burnBudget=0 不打回直接落盘+留痕；显式 burnBudget=1 仍回注一次", async () => {
    const dirDefault = await tempDir()
    const outDefault = join(dirDefault, "plan.json")
    const risky = plan([], { planId: "risky" })
    const clean = plan([], { planId: "clean" })
    const hDefault = deps(outDefault, [JSON.stringify(risky), JSON.stringify(clean)])
    await runOneShotDrafting(hDefault.deps)
    expect(hDefault.prompts).toEqual(["USER"])
    const writtenDefault = JSON.parse(await readFile(outDefault, "utf-8")) as GamePlanV1
    expect(writtenDefault.sampling?.discardBurnRisk).toEqual([LIBEN])

    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const h = deps(out, [JSON.stringify(risky), JSON.stringify(clean)], { burnBudget: 1 })
    const outcome = await runOneShotDrafting(h.deps)
    expect(outcome.plan).toBeDefined()
    // 回注：第 2 次尝试的 prompt 含 burn 专用回注头 + 风险 defId
    expect(h.prompts[0]).toBe("USER")
    expect(h.prompts[1]).toContain("its own elemental-tuning discard selector can throw away cards this same plan depends on")
    expect(h.prompts[1]).toContain(String(LIBEN))
    // 干净稿落盘：无留痕键
    const written = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
    expect(written.planId).toBe("clean")
    expect(written.sampling?.discardBurnRisk).toBeUndefined()
  })

  it("预算耗尽仍要落盘 ⇒ 产物写 sampling.discardBurnRisk（末次尝试命中）", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const risky = plan([], { planId: "risky" })
    const h = deps(out, [JSON.stringify(risky), JSON.stringify(risky)], { burnBudget: 1 })
    const outcome = await runOneShotDrafting(h.deps)
    expect(outcome.plan).toBeDefined()
    const written = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.discardBurnRisk).toEqual([LIBEN])
    expect(written.planId).toBe(computePlanId(risky))
  })

  it("repair=0（无任何重试机会）⇒ 不回注，直接落盘 + 留痕", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const risky = plan([], { planId: "risky" })
    const h = deps(out, [JSON.stringify(risky)], { repair: 0, burnBudget: 1 })
    await runOneShotDrafting(h.deps)
    expect(h.prompts).toHaveLength(1)
    const written = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.discardBurnRisk).toEqual([LIBEN])
  })

  it("兜底落盘（更早的合法稿带风险 + 末稿不合法）⇒ 兜底稿同样留痕", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const risky = plan([], { planId: "risky" })
    const h = deps(out, [JSON.stringify(risky), "not json at all"], { repair: 1, burnBudget: 1 })
    // 第 2 次尝试给不出 JSON ⇒ 走 B1 合法稿兜底（attempt 0 那份带风险）
    const outcome = await runOneShotDrafting(h.deps)
    expect(outcome.fellBackToAttempt).toBe(0)
    const written = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.discardBurnRisk).toEqual([LIBEN])
    expect(written.sampling?.salvage).toBe(true)
    expect(written.planId).toBe(computePlanId(risky))
  })

  it("无风险 ⇒ 零 delta：prompt 无新回注头、产物无新键、drafts 快照不变", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const clean = plan([], { planId: "clean" })
    const h = deps(out, [JSON.stringify(clean)])
    const outcome = await runOneShotDrafting(h.deps)
    expect(outcome.plan).toBeDefined()
    expect(h.prompts).toEqual(["USER"])
    const written = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
    expect(written.sampling?.discardBurnRisk).toBeUndefined()
    expect(Object.keys(written.sampling ?? {})).toEqual(["temperature", "seed"])
  })
})

describe("③ 触发面：agent-loop 的 `pos` 位置读数（回注闸「还有没有下一次机会」的唯一依据）", () => {
  it("逐轮把 turn / remaining 传给 check（末轮 remaining=0 ⇒ 调用方必须放行，不得饿死产物）", async () => {
    const seen: Array<{ turn: number; remaining: number } | undefined> = []
    const script = [
      JSON.stringify({ action: "draft", plan: { good: true } }),
      JSON.stringify({ action: "draft", plan: { good: true } }),
      JSON.stringify({ action: "final", plan: { good: true } }),
    ]
    let i = 0
    const outcome = await runAgentLoop<{ good: boolean }>({
      label: "author",
      system: "SYS",
      initialUser: "USER",
      maxTurns: 3,
      moduleBudget: 1,
      perTurnModuleLimit: 1,
      llm: { maxTokens: 64, temperature: 0.2, thinking: false, stream: false },
      resolveModules: async () => [],
      check: (_action, payload, pos) => {
        seen.push(pos)
        const p = payload as { good?: boolean }
        return p?.good === true
          ? { ok: true, issues: [], result: { good: true } }
          : { ok: false, issues: ["not good"] }
      },
      responder: async () => ({ content: script[Math.min(i++, script.length - 1)]! }),
    })
    expect(outcome.status).toBe("final")
    // 3 轮：turn 1/2/3，remaining 2/1/0（最后一轮必须放行 ⇒ 调用方在 remaining=0 时不回注）
    expect(seen).toEqual([{ turn: 1, remaining: 2 }, { turn: 2, remaining: 1 }, { turn: 3, remaining: 0 }])
  })
})

describe("③ 落盘闸：landPlanArtifacts 的字节形态（无风险零 delta）", () => {
  it("无风险树逐字节不变；带风险树只在 sampling 增一键", async () => {
    const dir = await tempDir()
    const clean = plan([tuningRule({ prefer: ["*"] }), playRule(LIBEN)])
    const noKey = join(dir, "clean.json")
    await landPlanArtifacts({ products: [{ path: noKey, plan: clean }], salvage: false })
    const writtenClean = JSON.parse(await readFile(noKey, "utf-8")) as GamePlanV1
    expect(JSON.stringify(writtenClean)).toBe(JSON.stringify(clean))
    // 带风险 ⇒ 调用方（author/reflect 的落盘前检查点）已标注；此处钉标注后形态仍可落盘
    const riskyPath = join(dir, "risky.json")
    const burn = checkDiscardBurn(clean)
    expect(burn.defIds).toEqual([LIBEN])
    await landPlanArtifacts({ products: [{ path: riskyPath, plan: markDiscardBurnRiskPlan(clean, burn.defIds) }], salvage: true })
    const writtenRisky = JSON.parse(await readFile(riskyPath, "utf-8")) as GamePlanV1
    expect(writtenRisky.sampling?.discardBurnRisk).toEqual([LIBEN])
    expect(writtenRisky.sampling?.salvage).toBe(true)
  })
})
