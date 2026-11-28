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
 * reflect-context-section 单测（P1-6）：
 *
 * - 牌表/引用卡面段：整副牌 roster 存在、只有计划引用的 defId 展开、缺卡面数据时
 *   明确降级（不编造数值）、超出上限时给截断行；
 * - 分母：`retained x/y traces` 与 full batch 分开写，消除无分母的 "in total"；
 * - `countRetainedTraceGames`：只数磁盘上真的存在 trace 的 game-* 目录（2/8 形态）。
 *
 * 全部用最小合成 deck/卡面桩与临时目录，不读 output/ 大产物、不跑对局。
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  countRetainedTraceGames,
  formatDeckContextDegradedSection,
  formatDeckContextSection,
  formatTraceRetentionLine,
  formatTraceRetentionLines,
  parseReflectContextMode,
  traceFractionOf,
  traceScopedSuffix,
  type DeckFaceLike,
  type DeckFaceLookup,
  type TraceRetentionReading,
} from "./reflect-context-section.js"

// ── 合成牌表与卡面（虚构 id，证明没有写死重云/早柚/夜兰）──────────────

const FACE_DEFS: readonly DeckFaceLike[] = [
  { defId: 2001, kind: "character", health: 10, energy: 40 },
  { defId: 20012, kind: "skill", skillType: "elemental", costs: [{ element: "electro", count: 3 }], damage: [{ type: "Electro", value: 3 }] },
  { defId: 20013, kind: "skill", skillType: "burst", costs: [{ element: "electro", count: 3 }, { element: "energy", count: 3 }], damage: [{ type: "Electro", value: 5 }] },
  { defId: 300001, kind: "card", creates: ["attachment"], costs: [{ element: "void", count: 3 }], tags: ["weapon"] },
  { defId: 400001, kind: "combatStatus" },
]

const FACE_NAMES: Readonly<Record<number, string>> = {
  2001: "Test Character",
  20012: "Test Elemental Skill",
  20013: "Test Burst",
  300001: "Test Weapon",
  400001: "Test Field",
}

function faceLookupOf(defs: readonly DeckFaceLike[]): DeckFaceLookup {
  const map = new Map(defs.map((d) => [d.defId, d]))
  return {
    get: (defId: number) => map.get(defId),
    nameOf: (defId: number) => FACE_NAMES[defId],
  }
}

const DECK = {
  characterFullInfo: [
    {
      id: 2001,
      name: "Test Character",
      elements: ["electro"],
      weapon: "catalyst",
      nations: ["test"],
      hp: 10,
      maxEnergy: 40,
      skills: [
        { name: "Test Elemental Skill", type: "元素战技", description: "deal 3 electro damage", playCost: [{ type: "GCG_COST_DICE_ELECTRO", count: 3 }], hidden: false },
        { name: "Test Burst", type: "元素爆发", description: "deal 5 electro damage", playCost: [{ type: "GCG_COST_DICE_ELECTRO", count: 3 }], hidden: false },
      ],
    },
  ],
  cards: [
    {
      id: 300001,
      name: "Test Weapon",
      type: "equipment" as const,
      subtype: "weapon",
      tags: ["GCG_TAG_WEAPON"],
      relatedCharacterId: null,
      relatedCharacterTag: null,
      description: "the equipped character deals +1 damage",
      playCost: [{ type: "GCG_COST_DICE_VOID", count: 3 }],
      meaningfulTags: ["武器"],
    },
  ],
}

const PLAN = {
  rules: [
    {
      priority: 1,
      when: [{ field: "self.active.defId", op: "==", value: 2001 }],
      then: { action_case: "useSkill", skill_type: "burst", skill_def_id: 20013 },
      reason: "burst",
    },
    {
      priority: 2,
      when: [{ field: "self.combatStatus.has.400001", op: "==", value: true }],
      then: { action_case: "playCard", card_def_id: 300001, target: 2001 },
      reason: "equip",
    },
  ],
  opening: {
    chooseActive: [{ characterDefId: 2001, reason: "start" }],
    mulligan: [{ keep: { cardDefId: 300001 }, reason: "keep" }],
    reroll: [{ keepElements: ["electro"], reason: "keep" }],
  },
}

describe("formatDeckContextSection（牌表 + 规则引用卡面）", () => {
  it("段头/roster 存在；只展开计划引用的卡与技能；缺卡面数据明确降级", () => {
    const text = formatDeckContextSection({
      deckCode: "TESTDECK",
      gameVersion: "v9.9.9",
      deck: DECK,
      plan: {
        ...PLAN,
        rules: [
          ...PLAN.rules,
          // 引用一个本地卡面表里没有的 id：必须降级，不得编造
          { priority: 3, when: [], then: { action_case: "useSkill", skill_def_id: 29999 }, reason: "unknown" },
        ],
      },
      face: faceLookupOf(FACE_DEFS),
    })
    expect(text).toContain("# Deck and referenced card faces")
    expect(text).toContain("Deck roster")
    expect(text).toContain("Characters:")
    expect(text).toContain("2001 Test Character | electro | HP 10 | max energy 40")
    expect(text).toContain("Cards (with copy counts):")
    expect(text).toContain("300001 Test Weapon ×1 | equipment/weapon | cost 3void")
    expect(text).toContain("Referenced by the plan")
    expect(text).toContain("- skill 20013 Test Burst | owner Test Character (2001) | type burst")
    expect(text).toContain("- card 300001 Test Weapon")
    expect(text).toContain("the equipped character deals +1 damage")
    expect(text).toContain("- combatStatus 400001 Test Field")
    // 未解析：明确写 unknown、不得出现编造数值
    expect(text).toContain("- 29999: no card-face data in the local source fact table")
    expect(text).toContain("do not infer or guess them")
    expect(text).toContain("Reference coverage:")
  })

  it("引用数超过上限时给显式截断行（不是静默丢）", () => {
    const rules = Array.from({ length: 8 }, (_, k) => ({
      priority: k + 1,
      when: [],
      then: { action_case: "useSkill", skill_def_id: 20012 + k },
      reason: "",
    }))
    const text = formatDeckContextSection({
      deckCode: "TESTDECK",
      gameVersion: "v9.9.9",
      deck: DECK,
      plan: { rules },
      face: faceLookupOf(FACE_DEFS),
      maxDetailedEntries: 2,
    })
    expect(text).toContain("more referenced defId(s) omitted from this detail list")
    expect(text).toContain("must not be invented")
  })

  it("牌表上下文不可用时给降级段（不阻断、不编造）", () => {
    const text = formatDeckContextDegradedSection("decode failed: bad code")
    expect(text).toContain("Deck context unavailable")
    expect(text).toContain("Do not invent card values")
  })
})

// ── 分母标注 ─────────────────────────────────────────────────────────────

describe("trace 分母（retained x/y traces vs full batch）", () => {
  const reading: TraceRetentionReading = { label: "this evidence run directory", retained: 2, batch: 8 }

  it("2/8：retained 与 batch 分写，明确 trace 段只覆盖 2 局", () => {
    expect(traceFractionOf(reading)).toBe("2/8")
    expect(traceScopedSuffix(reading)).toBe("retained 2/8 traces")
    const line = formatTraceRetentionLine(reading)
    expect(line).toContain("2/8")
    expect(line).toContain("the batch ran 8 game(s)")
    expect(line).toContain("only 2 trace file(s)")
    expect(line).not.toMatch(/in total(?! of)/i)
  })

  it("8/8：全量 trace ⇒ 明写覆盖 full batch", () => {
    const line = formatTraceRetentionLine({ ...reading, retained: 8 })
    expect(line).toContain("8/8")
    expect(line).toContain("cover the full batch")
  })

  it("batch 未记录 ⇒ n/a，不写 0", () => {
    const line = formatTraceRetentionLine({ ...reading, retained: 2, batch: 0 })
    expect(line).toContain("n/a")
    expect(line).not.toContain("the batch ran 0")
  })

  it("多组：合计 + 逐组分母（交叉对手证据包）", () => {
    const line = formatTraceRetentionLines([
      { label: "opp-a", retained: 2, batch: 8 },
      { label: "opp-b", retained: 1, batch: 4 },
    ])
    expect(line).toContain("3/12")
    expect(line).toContain("opp-a=2/8")
    expect(line).toContain("opp-b=1/4")
  })

  it("开关：缺省 on，非法值 fail-fast", () => {
    expect(parseReflectContextMode(undefined)).toBe("on")
    expect(parseReflectContextMode("on")).toBe("on")
    expect(parseReflectContextMode("off")).toBe("off")
    expect(() => parseReflectContextMode("maybe")).toThrow(/--reflect-context/)
  })
})

// ── 只读计数：磁盘上实际存在的 trace ─────────────────────────────────────

describe("countRetainedTraceGames（summary N 与磁盘 trace 的分母差异）", () => {
  const root = join(tmpdir(), `reflect-context-test-${process.pid}-${Date.now()}`)
  afterAll(async () => { await rm(root, { recursive: true, force: true }) })

  it("只数有本侧 trace 的 game-* 目录（2/8 形态）", async () => {
    await mkdir(join(root, "game-0001"), { recursive: true })
    await mkdir(join(root, "game-0002"), { recursive: true })
    await mkdir(join(root, "game-0003"), { recursive: true })
    await writeFile(join(root, "game-0001", "plan_trace.json"), "{}", "utf-8")
    await writeFile(join(root, "game-0002", "plan_trace.json"), "{}", "utf-8")
    // game-0003 只有对手侧 trace：本侧保留数不该把它算进来
    await writeFile(join(root, "game-0003", "plan_trace.side1.json"), "{}", "utf-8")
    await writeFile(join(root, "summary.json"), "{}", "utf-8")
    expect(await countRetainedTraceGames(root, 0)).toBe(2)
    expect(await countRetainedTraceGames(root, 1)).toBe(1)
  })

  it("目录不存在 ⇒ 0（不抛错、不补数）", async () => {
    expect(await countRetainedTraceGames(join(root, "missing"), 0)).toBe(0)
  })
})

// ── 费用渲染：未知不冒充免费（复核 Medium）──────────────────────────────

describe("costTextOf（未知费用显示 ?/unknown，不写 0）", () => {
  const renderCard = (defId: number, costs: DeckFaceLike["costs"]): string => {
    const face: DeckFaceLike = { defId, kind: "card", costs }
    return formatDeckContextSection({
      deckCode: "TESTDECK",
      gameVersion: "v9.9.9",
      deck: DECK,
      plan: {
        rules: [
          { priority: 1, when: [], then: { action_case: "playCard", card_def_id: defId }, reason: "referenced" },
        ],
      },
      face: faceLookupOf([...FACE_DEFS, face]),
    })
  }

  it("costs 缺省 ⇒ unknown（不是 0）", () => {
    const text = renderCard(300010, undefined)
    expect(text).toContain("- card 300010 #300010 | kind card | cost unknown")
    expect(text).not.toContain("- card 300010 #300010 | kind card | cost 0")
  })

  it("明确空费用 ⇒ 0（真免费）", () => {
    expect(renderCard(300011, [])).toContain("| cost 0")
  })

  it("单项缺 count ⇒ ?<element>，不把缺字段当 0", () => {
    const text = renderCard(300012, [{ element: "void" }])
    expect(text).toContain("| cost ?void")
    expect(text).not.toContain("| cost 0void")
  })

  it("单项缺 element ⇒ <count>?；显式 count=0 仍写 0", () => {
    expect(renderCard(300013, [{ count: 3 }])).toContain("| cost 3?")
    expect(renderCard(300014, [{ count: 0, element: "void" }])).toContain("| cost 0void")
  })
})
