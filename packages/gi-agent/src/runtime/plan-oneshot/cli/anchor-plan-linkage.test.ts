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
 * P10 第一阶段（锚点 ↔ 计划树数值联动读数）纯函数单测：
 * ① `flattenPlanRules` 覆盖 global / phase / intent 局部三段且键走 `formatRuleKey`；
 * ② 技能匹配：`skill_def_id` 精确优先、`skill_type`（含 legacy `normal`/`elemental` 别名）兜底、
 *    出战角色守卫不一致时丢弃、无守卫时 `characterGuard=false`；
 * ③ 无规则引用 ⇒ `referenced=false` / `matchBy="none"` / `ruleCount=0`；
 * ④ `damage_min` / `kills` 提取与 `damageMinValues` 去重排序、`maxDamageMin`、
 *    `damageMinCoversAnchor`（null 语义 = 不可读作 false）、`killsRuleKeys`、`adoptedBy`；
 * ⑤ totals：`adoptionRate`（0 条 ⇒ null）、`matchedRules` 去重、`rulesTotal`/`damageMinRules`/`killsRules`；
 * ⑥ `attachAnchorLinkage` IO：旁档/计划缺失 ⇒ 静默 no-op；正常路径**纯追加**（原字段逐字节保留）；
 *    破损 JSON ⇒ no-op 不抛。
 *
 * 不 mock LLM、不跑 CLI；全部为合成 fixture。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  attachAnchorLinkage,
  computeAnchorPlanLinkage,
  flattenPlanRules,
  linkageEntryOf,
  linkageInputsOf,
  normalizeSkillType,
  whenSummaryOf,
  type AnchorAssertionsSidecarWithLinkage,
} from "./anchor-plan-linkage.js"
import type { AnchorAssertionsSidecar } from "./author-anchor-check.js"
import type { DecisionRuleV1, GamePlanV1 } from "../game-plan-v1.js"

// ── 最小构造器 ────────────────────────────────────────────────────────

function rule(over: Partial<DecisionRuleV1> & { priority: number }): DecisionRuleV1 {
  return { when: [], then: { action_case: "useSkill" }, reason: "", ...over } as DecisionRuleV1
}

function planOf(over: Record<string, unknown> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "PLAN-1",
    parentPlanId: null,
    createdAt: "2026-09-19T00:00:00.000Z",
    author: "test",
    context: { deckCode: "D", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [],
    fallback: { policy: "conservative" },
    ...over,
  } as unknown as GamePlanV1
}

const SAYU = 1507
const CHONGYUN = 1104

function killMathEntry(over: Record<string, unknown> = {}) {
  return {
    index: 0, characterDefId: SAYU, source: "呜呼流·风隐急进", damage: 2,
    skillType: "elemental_skill", skillDefId: null, status: "ok" as const, ...over,
  }
}

const cleanups: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "p10-linkage-"))
  cleanups.push(dir)
  return dir
}
afterEach(async () => {
  while (cleanups.length > 0) await rm(cleanups.pop()!, { recursive: true, force: true })
})

// ── ① 扁平化 ──────────────────────────────────────────────────────────

describe("P10：flattenPlanRules", () => {
  it("覆盖 global / phase / intent 三段，键走 canonical formatRuleKey", () => {
    const plan = planOf({
      rules: [rule({ priority: 5 })],
      phases: [{ phaseId: "mid_game", when: [], rules: [rule({ priority: 20 })] }],
      intents: [{ id: "burst_window", rules: [rule({ priority: 3 })] }],
    })
    const flat = flattenPlanRules(plan)
    expect(flat.map((f) => f.ruleKey)).toEqual(["global:5", "phase:mid_game:20", "intent:burst_window:global:3"])
    expect(flat.map((f) => f.scope)).toEqual(["global", "phase", "intent"])
    expect(flat[1]!.phaseId).toBe("mid_game")
    expect(flat[2]!.intentId).toBe("burst_window")
  })

  it("opening / selectCard 不参与（无 then，不是 useSkill 规则）", () => {
    const plan = planOf({
      opening: { chooseActive: [{ when: [], characterDefId: CHONGYUN, reason: "" }], mulligan: [], reroll: [] },
      selectCard: [{ when: [], card_def_id: 1, reason: "" }],
      rules: [rule({ priority: 1 })],
    })
    expect(flattenPlanRules(plan).map((f) => f.ruleKey)).toEqual(["global:1"])
  })
})

// ── ② 技能匹配 ────────────────────────────────────────────────────────

describe("P10：技能匹配口径", () => {
  it("skill_def_id 精确优先：两侧都有时只认精确相等", () => {
    const plan = planOf({
      rules: [
        rule({ priority: 1, then: { action_case: "useSkill", skill_def_id: 15072, skill_type: "elemental_skill", damage_min: 5 } }),
        rule({ priority: 2, then: { action_case: "useSkill", skill_def_id: 15073, skill_type: "elemental_skill", damage_min: 9 } }),
      ],
    })
    const e = linkageEntryOf(killMathEntry({ skillDefId: 15072 }), plan)
    expect(e.matchBy).toBe("skill_def_id")
    expect(e.ruleKeys).toEqual(["global:1"])
    expect(e.damageMinValues).toEqual([5])
  })

  it("skill_type + 角色兜底：锚点无 skillDefId 时按 skill_type 匹配并核对出战守卫", () => {
    const plan = planOf({
      rules: [
        rule({ priority: 1, when: [{ field: "self.active.defId", op: "==", value: SAYU }], then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 5 } }),
        rule({ priority: 2, when: [{ field: "self.active.defId", op: "==", value: CHONGYUN }], then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 8 } }),
      ],
    })
    const e = linkageEntryOf(killMathEntry(), plan)
    expect(e.matchBy).toBe("skill_type")
    expect(e.ruleKeys).toEqual(["global:1"]) // 角色不一致的第 2 条被丢弃
    expect(e.rules[0]!.characterGuard).toBe(true)
  })

  it("规则无出战守卫 ⇒ 计入但 characterGuard=false（证据弱一档，不是错误）", () => {
    const plan = planOf({
      rules: [rule({ priority: 1, then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 5 } })],
    })
    const e = linkageEntryOf(killMathEntry(), plan)
    expect(e.ruleKeys).toEqual(["global:1"])
    expect(e.rules[0]!.characterGuard).toBe(false)
  })

  it("legacy skillType 别名（normal/elemental）与计划侧三值等价", () => {
    expect(normalizeSkillType("normal")).toBe("normal_attack")
    expect(normalizeSkillType("elemental")).toBe("elemental_skill")
    expect(normalizeSkillType("burst")).toBe("burst")
    expect(normalizeSkillType(null)).toBeNull()
    const plan = planOf({ rules: [rule({ priority: 1, then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 5 } })] })
    const e = linkageEntryOf(killMathEntry({ skillType: "elemental" }), plan)
    expect(e.ruleKeys).toEqual(["global:1"])
  })

  it("非 useSkill 规则不参与匹配", () => {
    const plan = planOf({
      rules: [
        rule({ priority: 1, then: { action_case: "playCard", card_def_id: 311303 } }),
        rule({ priority: 2, then: { action_case: "switchActive", target: SAYU } }),
      ],
    })
    expect(linkageEntryOf(killMathEntry(), plan).ruleCount).toBe(0)
  })
})

// ── ③ 无规则引用 ──────────────────────────────────────────────────────

describe("P10：无规则引用", () => {
  it("树里没有任何同技能规则 ⇒ referenced=false / matchBy=\"none\" / 各计数为 0", () => {
    const plan = planOf({ rules: [rule({ priority: 1, then: { action_case: "useSkill", skill_type: "burst" } })] })
    const e = linkageEntryOf(killMathEntry(), plan)
    expect(e.referenced).toBe(false)
    expect(e.adopted).toBe(false)
    expect(e.matchBy).toBe("none")
    expect(e.ruleCount).toBe(0)
    expect(e.ruleKeys).toEqual([])
    expect(e.adoptedBy).toEqual([])
    expect(e.killsRuleKeys).toEqual([])
    expect(e.maxDamageMin).toBeNull()
    expect(e.damageMinCoversAnchor).toBeNull()
  })
})

// ── ④ damage_min / kills 提取 ─────────────────────────────────────────

describe("P10：damage_min / kills 提取", () => {
  it("adoptedBy / damageMinValues 去重升序 / maxDamageMin / killsRuleKeys", () => {
    const plan = planOf({
      rules: [
        rule({ priority: 1, then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 5 } }),
        rule({ priority: 2, then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 5 } }),
        rule({ priority: 3, then: { action_case: "useSkill", skill_type: "elemental_skill", kills: true } }),
        rule({ priority: 4, then: { action_case: "useSkill", skill_type: "elemental_skill" } }),
      ],
    })
    const e = linkageEntryOf(killMathEntry(), plan)
    expect(e.ruleCount).toBe(4)
    expect(e.damageMinValues).toEqual([5])
    expect(e.maxDamageMin).toBe(5)
    expect(e.adopted).toBe(true)
    expect(e.adoptedBy).toEqual(["global:1", "global:2", "global:3"])
    expect(e.killsRuleKeys).toEqual(["global:3"])
    // 锚点 damage=2、最大阈值 5 > 2 ⇒ 阈值高于锚点账本（本阶段只是读数）
    expect(e.damageMinCoversAnchor).toBe(false)
  })

  it("damageMinCoversAnchor：≤ 锚点数字为 true；锚点 damage 缺失 ⇒ null（不可读作 false）", () => {
    const plan = planOf({ rules: [rule({ priority: 1, then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 2 } })] })
    expect(linkageEntryOf(killMathEntry({ damage: 2 }), plan).damageMinCoversAnchor).toBe(true)
    expect(linkageEntryOf(killMathEntry({ damage: null }), plan).damageMinCoversAnchor).toBeNull()
  })

  it("whenSummaryOf：原子条件渲染 `field op value`，anyOf 组整体渲染", () => {
    const r = rule({
      priority: 1,
      when: [
        { field: "opponent.active.hp", op: "<=", value: 5 },
        { anyOf: [{ field: "dice.cryo+omni", op: ">=", value: 3 }, { field: "dice.anemo+omni", op: ">=", value: 3 }] },
      ],
    })
    expect(whenSummaryOf(r)).toEqual([
      "opponent.active.hp <= 5",
      "anyOf(dice.cryo+omni >= 3 | dice.anemo+omni >= 3)",
    ])
  })
})

// ── ⑤ totals ──────────────────────────────────────────────────────────

describe("P10：totals 聚合读数", () => {
  it("adoptionRate 按条目数计；matchedRules 去重；全树 damageMinRules/killsRules", () => {
    const plan = planOf({
      rules: [
        rule({ priority: 1, then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 5 } }),
        rule({ priority: 2, then: { action_case: "useSkill", skill_type: "burst", kills: true } }),
        rule({ priority: 3, then: { action_case: "playCard", card_def_id: 311303 } }),
      ],
    })
    const entries = [
      { index: 0, characterDefId: SAYU, source: "E", damage: 2, skillType: "elemental_skill", skillDefId: null, status: "ok" as const },
      { index: 1, characterDefId: SAYU, source: "Q", damage: 2, skillType: "burst", skillDefId: null, status: "ok" as const },
      { index: 2, characterDefId: 1104, source: "无引用", damage: 9, skillType: "normal_attack", skillDefId: null, status: "ok" as const },
    ]
    const l = computeAnchorPlanLinkage(plan, entries, { computedAt: "T" })
    expect(l.version).toBe("AnchorLinkageV1")
    expect(l.computedAt).toBe("T")
    expect(l.planId).toBe("PLAN-1")
    expect(l.totals).toEqual({
      killMathEntries: 3,
      referencedEntries: 2,
      adoptedEntries: 2,
      adoptionRate: 2 / 3,
      rulesTotal: 3,
      matchedRules: 2,
      damageMinRules: 1,
      killsRules: 1,
    })
    expect(l.notes.some((n) => n.includes("零判定变化"))).toBe(true)
  })

  it("零 killMath 条目 ⇒ adoptionRate = null（不得读作 0%）", () => {
    const l = computeAnchorPlanLinkage(planOf(), [], { computedAt: "T" })
    expect(l.entries).toEqual([])
    expect(l.totals.killMathEntries).toBe(0)
    expect(l.totals.adoptionRate).toBeNull()
  })

  it("端到端实况形态：两模型 d0 树的读数（damage_min 0 条 / kills 1 条 / 采纳率 0）", () => {
    // 取自 output/sayu-fix-verify-20260919 的真实形态（节选）：锚点 6 条 killMath，树里
    // 唯一带闸的是一条与锚点技能无关的 kills 规则 ⇒ 参照 §P10「锚点数字采纳率 ≈ 0」
    const plan = planOf({
      rules: [
        rule({ priority: 5, when: [{ field: "opponent.active.hp", op: "<=", value: 9 }], then: { action_case: "useSkill", kills: true } }),
        rule({ priority: 41, when: [{ field: "self.active.defId", op: "==", value: SAYU }], then: { action_case: "useSkill", skill_type: "elemental_skill" } }),
      ],
    })
    const entries = [
      { index: 0, characterDefId: 2203, source: "洄涡锋刃", damage: 3, skillType: "elemental_skill", skillDefId: null, status: "ok" as const },
      { index: 1, characterDefId: SAYU, source: "呜呼流·风隐急进", damage: 2, skillType: "elemental_skill", skillDefId: null, status: "ok" as const },
      { index: 2, characterDefId: CHONGYUN, source: "云开星落", damage: 9, skillType: "burst", skillDefId: null, status: "ok" as const },
    ]
    const l = computeAnchorPlanLinkage(plan, entries, { computedAt: "T" })
    expect(l.totals.adoptionRate).toBe(0) // 只有 1 条断言被引用，且它不带任何数值闸
    expect(l.totals.referencedEntries).toBe(1)
    expect(l.totals.adoptedEntries).toBe(0)
    expect(l.entries[1]!.ruleKeys).toEqual(["global:41"])
    expect(l.entries[1]!.adopted).toBe(false)
  })
})

// ── ⑥ IO 便利函数 ─────────────────────────────────────────────────────

describe("P10：attachAnchorLinkage", () => {
  function sidecarOf(): AnchorAssertionsSidecar {
    return {
      version: "AnchorAssertionsV1",
      deckCode: "D",
      killMath: [{
        index: 0, characterDefId: SAYU, source: "呜呼流·风隐急进", damage: 2, skillType: "elemental_skill",
        costAssertion: "3anemo", reactionPrereq: null, status: "ok", detail: "",
      }],
      comboLines: [],
      unchecked: [],
      checkedAt: "2026-09-19T00:00:00.000Z",
    }
  }

  it("旁档缺失（未用 --anchor）⇒ 静默 no-op，不写任何文件", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    await writeFile(out, JSON.stringify(planOf()), "utf-8")
    expect(await attachAnchorLinkage(out)).toBe(false)
  })

  it("计划缺失（起草失败不落盘）⇒ no-op，旁档保持逐字节不变", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const before = `${JSON.stringify(sidecarOf(), null, 2)}\n`
    await writeFile(`${out}.anchor-assertions.json`, before, "utf-8")
    expect(await attachAnchorLinkage(out)).toBe(false)
    expect(await readFile(`${out}.anchor-assertions.json`, "utf-8")).toBe(before)
  })

  it("正常路径：纯追加 linkage，原字段逐字段保留", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    await writeFile(out, JSON.stringify(planOf({
      rules: [rule({ priority: 1, when: [{ field: "self.active.defId", op: "==", value: SAYU }], then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 5 } })],
    })), "utf-8")
    await writeFile(`${out}.anchor-assertions.json`, JSON.stringify(sidecarOf()), "utf-8")
    expect(await attachAnchorLinkage(out)).toBe(true)
    const merged = JSON.parse(await readFile(`${out}.anchor-assertions.json`, "utf-8")) as AnchorAssertionsSidecarWithLinkage
    expect(merged.version).toBe("AnchorAssertionsV1")
    expect(merged.killMath).toEqual(sidecarOf().killMath)
    expect(merged.checkedAt).toBe("2026-09-19T00:00:00.000Z")
    expect(merged.linkage?.version).toBe("AnchorLinkageV1")
    expect(merged.linkage?.totals).toMatchObject({ killMathEntries: 1, referencedEntries: 1, adoptedEntries: 1, adoptionRate: 1 })
    expect(merged.linkage?.entries[0]!.ruleKeys).toEqual(["global:1"])
  })

  it("破损 JSON ⇒ no-op 不抛（零判定变化：异常不得影响退出码/产物）", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    await writeFile(out, JSON.stringify(planOf()), "utf-8")
    await writeFile(`${out}.anchor-assertions.json`, "{ not json", "utf-8")
    expect(await attachAnchorLinkage(out)).toBe(false)
    expect(await readFile(`${out}.anchor-assertions.json`, "utf-8")).toBe("{ not json")
  })
})

// ── ⑦ 输入兼容 + 零副作用 ─────────────────────────────────────────────

describe("P10：输入兼容与零副作用", () => {
  it("linkageInputsOf 兼容旧旁档缺 skillDefId/status 增量键", () => {
    const legacy = {
      version: "AnchorAssertionsV1", deckCode: "D", comboLines: [], unchecked: [], checkedAt: "T",
      killMath: [{
        index: 0, characterDefId: SAYU, source: "E", damage: 2, skillType: "elemental",
        costAssertion: "3anemo", reactionPrereq: null, status: "ok" as const, detail: "",
      }],
    } as unknown as AnchorAssertionsSidecar
    const inputs = linkageInputsOf(legacy)
    expect(inputs).toEqual([{
      index: 0, characterDefId: SAYU, source: "E", damage: 2, skillType: "elemental", skillDefId: null, status: "ok",
    }])
  })

  it("纯函数不改入参、可重复调用（确定性：同输入同读数，computedAt 固定）", () => {
    const plan = planOf({ rules: [rule({ priority: 1, then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 5 } })] })
    const snapshot = JSON.stringify(plan)
    const inputs = [killMathEntry()]
    const a = computeAnchorPlanLinkage(plan, inputs, { computedAt: "T" })
    const b = computeAnchorPlanLinkage(plan, inputs, { computedAt: "T" })
    expect(JSON.stringify(plan)).toBe(snapshot)
    expect(a).toEqual(b)
  })
})
