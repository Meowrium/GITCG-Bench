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
 * `# Intent mesh skeleton` 注入段的渲染测试（P2 交付物 3 的 e2e 冒烟：
 * 骨架 → 段文本快照）。合成卡面表保证逐字节稳定；真实牌只断言关键行存在。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { CardFaceDef, CardFaceTable } from "../card-face-table.js"
import { buildCardFaceTable, cardFaceEffectOf } from "../card-face-table.js"
import { cardCountMapOf } from "../fields.js"
import { deriveMeshSkeleton } from "../mesh-skeleton.js"
import { countMeshSkeleton, formatConditionList, formatMeshSkeletonSection } from "./mesh-skeleton-section.js"

function def(partial: Partial<CardFaceDef> & { defId: number; kind: CardFaceDef["kind"] }): CardFaceDef {
  return { sourceFile: "test.ts", costs: [], damage: [], heal: [], dynamic: false, skillIds: [], creates: [], tags: [], summonHandles: [], ...partial }
}

function fakeTable(defs: readonly CardFaceDef[]): CardFaceTable {
  const byId = new Map(defs.map((d) => [d.defId, d]))
  const get = (defId: number): CardFaceDef | undefined => byId.get(defId)
  return {
    gameVersion: "v4.8.0",
    size: defs.length,
    get,
    skillsOf: (charDefId) => (get(charDefId)?.skillIds ?? []).map((id) => byId.get(id)).filter((d): d is CardFaceDef => d !== undefined),
    skillOfType: (charDefId, skillType) => (get(charDefId)?.skillIds ?? []).map((id) => byId.get(id)).find((d) => d?.skillType === skillType),
    baseDamageOf: (defId) => {
      const d = get(defId)
      if (!d || d.dynamic) return undefined
      return d.damage[0]
    },
    effectOf: (defId) => {
      const d = get(defId)
      return d ? cardFaceEffectOf(d) : undefined
    },
  }
}

describe("formatConditionList", () => {
  it("空数组 = 恒真；多元条件以 ∧ 连接；字符串值加引号", () => {
    expect(formatConditionList([])).toBe("(always true)")
    expect(formatConditionList([{ field: "self.active.hp", op: "<=", value: 4 }])).toBe("self.active.hp <= 4")
    expect(formatConditionList([
      { field: "self.active.defId", op: "==", value: 2203 },
      { field: "opponent.active.aura", op: "==", value: "cryo" },
    ])).toBe('self.active.defId == 2203 ∧ opponent.active.aura == "cryo"')
  })
})

describe("formatMeshSkeletonSection（合成骨架 → 段文本快照）", () => {
  const table = fakeTable([
    def({ defId: 1001, kind: "character", health: 6, energy: 2, skillIds: [10011, 10012, 10013] }),
    def({ defId: 10011, kind: "skill", skillType: "normal", damage: [{ type: "Physical", value: 2 }] }),
    def({ defId: 10012, kind: "skill", skillType: "elemental", damage: [{ type: "Cryo", value: 2 }] }),
    def({ defId: 10013, kind: "skill", skillType: "burst", costs: [{ element: "energy", count: 2 }], damage: [{ type: "Cryo", value: 3 }] }),
    def({ defId: 1002, kind: "character", health: 10, energy: 2, skillIds: [10021, 10022] }),
    def({ defId: 10021, kind: "skill", skillType: "normal", damage: [{ type: "Physical", value: 2 }] }),
    def({ defId: 10022, kind: "skill", skillType: "elemental", damage: [{ type: "Hydro", value: 2 }] }),
  ])

  it("段头 + 候选意图行 + 建议规则行 + 边行 + notes 段（逐行形态）", () => {
    const output = deriveMeshSkeleton({
      deckCode: "TESTDECK000000000000000000000000000000000000000000000",
      opponent: { kind: "mirror" },
      table,
      deckCounts: new Map(),
      characterDefIds: [1001, 1002],
    })
    const text = formatMeshSkeletonSection(output)
    const lines = text.split("\n")
    expect(lines[0]).toContain("# Intent mesh skeleton (mechanical candidate intents")
    expect(text).toContain(`candidate intents (${output.intents.length}) — entry_priority is unique across the plan; larger is arbitrated first:`)
    const convertLine = lines.find((l) => l.startsWith("- convert_cryo_hydro "))
    expect(convertLine).toBeDefined()
    expect(convertLine).toContain('kind=convert')
    expect(convertLine).toContain('entry [opponent.active.aura == "cryo"]')
    expect(convertLine).toContain("horizon max=2")
    expect(convertLine).toContain("conf 0.80")
    expect(convertLine).toContain("— why: R2:")
    const useRuleLine = lines.find((l) => l.includes("convert_cryo_hydro.rules[0]"))
    expect(useRuleLine).toBeDefined()
    expect(useRuleLine).toContain('when [self.active.defId == 1002 ∧ opponent.active.aura == "cryo"]')
    expect(useRuleLine).toContain("then {action_case=useSkill, skill_def_id=10022, damage_min=2}")
    const switchRuleLine = lines.find((l) => l.includes("convert_cryo_hydro.rules[1]"))
    expect(switchRuleLine).toBeDefined()
    expect(switchRuleLine).toContain("then {action_case=switchActive, target=1002}")
    expect(text).toContain("- setup_1001 -> burst_1001 [priority 100] when [self.active.energy >= $self.active.maxEnergy]")
    expect(text).toContain('- setup_1001 -> convert_cryo_hydro [priority 90] when [opponent.active.aura == "cryo"]')
    expect(text).toContain("notes (what the deriver could NOT derive")
    expect(text).toContain("- no first-class character-role concept exists")
    // 段内不得残留未替换占位符
    expect(text).not.toMatch(/\{\{[A-Z_]+\}\}/)
    const counts = countMeshSkeleton(output)
    expect(counts.intents).toBe(output.intents.length)
    expect(counts.edges).toBe(output.edges.length)
    expect(counts.rules).toBe(output.intents.reduce((s, i) => s + i.suggestedRules.length, 0))
  })

  it("零候选：一行 zero-state（不产空段）", () => {
    const empty = fakeTable([def({ defId: 1001, kind: "character", health: 10, energy: 2, skillIds: [] })])
    const output = deriveMeshSkeleton({ deckCode: "EMPTYDECK", opponent: { kind: "mirror" }, table: empty, deckCounts: new Map(), characterDefIds: [1001] })
    expect(output.intents).toHaveLength(0)
    const text = formatMeshSkeletonSection(output)
    expect(text).toContain("no candidate intents were derived for this deck")
    expect(text).not.toContain("candidate intents (")
    // M4（2026-11-23）：有因退化只允许「V1 且不带 intents 键」——zero-state 行必须写明
    expect(text).toContain("**without** an `intents` key")
  })

  it("验收 ① 的 4 副真实牌：段文本可渲染且每副含 ≥1 意图行 / ≥1 边行", () => {
    const realTable = buildCardFaceTable({ gameVersion: "v4.8.0" })
    const codes = [
      "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA",
      "E2HxNl8MAUDQxFkMFpAhyWIOCTBw45wOCUDA5J0PCUDR9DQPC2Bg9rYYC6HQC70QE7AA",
      "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA",
      "EUBx0XANARHAlKMZCkExOkgPFECB9IEPGGEQA7MQCzExTIUUGMFQisIYDKEglcQZDGAA",
    ]
    for (const code of codes) {
      const decoded = DEFAULT_ASSETS_MANAGER.decode(code)
      const output = deriveMeshSkeleton({
        deckCode: code,
        opponent: { kind: "mirror" },
        gameVersion: "v4.8.0",
        table: realTable,
        deckCounts: cardCountMapOf(decoded.cards),
        characterDefIds: decoded.characters,
      })
      const text = formatMeshSkeletonSection(output)
      expect(output.intents.length).toBeGreaterThanOrEqual(3)
      expect(text.split("\n").filter((l) => l.startsWith("- ") && !l.startsWith("- no ") && !l.startsWith("- R")).length).toBeGreaterThanOrEqual(4)
      expect(text).toContain("candidate edges (")
      expect(text).not.toContain("@")
    }
  })
})

describe("author CLI 接线测试（源码级；防「写了但没接」）", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "run-plan-author.ts"), "utf-8")

  it("v2 路径必须：推导骨架 → 落 <out>.mesh-skeleton.json → 注入段（buildUserPrompt 收到 meshSection）", () => {
    expect(src).toContain("deriveMeshSkeleton(")
    expect(src).toContain("formatMeshSkeletonSection(meshOutput)")
    expect(src).toContain("${args.out}.mesh-skeleton.json")
    // V2 旧行为不变（v2 臂照旧推导/落旁档/注入），但 V3（`--evolution-v3`，显式 opt-in）
    // **四臂统一关闭机械骨架**：门控必须同时要求 `!args.evolutionV3`，否则 V3 臂会重新
    // 注入提前算好的步序与充能坡道，把「心算能力」测成「对骨架文本的复写能力」。
    expect(src).toContain('if (!args.evolutionV3 && args.strategyForm === "v2") {')
    // P3 起 buildUserPrompt 多一个 `scriptSection` 实参（脚本骨架段，紧跟 mesh 段之后）。
    // 2026-11-23 路线对照（V2 首段）后拆成两态，两条都必须钉住：
    // ① **未启用对照**（默认：v1 / 短 run / --candidates）⇒ 骨架段照旧进首轮 user 消息
    //    （旧形态逐字节不变）；
    // ② **启用对照** ⇒ 首轮 hold back 两段，改由 `buildRouteCompareFollowUp` 在
    //    `route_compare` 受理后释放（见 mainAgentic 的 followUp 接线）。
    expect(src).toContain('routeCompareStage === null ? meshSection : ""')
    expect(src).toContain('routeCompareStage === null ? scriptSection : ""')
    expect(src).toContain("buildRouteCompareFollowUp([meshSection, scriptSection])")
    expect(src).toContain("if (meshSection !== \"\") parts.push(meshSection)")
  })

  it("strategyForm 必须透传到系统提示词构造与指令句（v1 缺省 = 今日形态）", () => {
    expect(src).toContain("strategyForm: args.strategyForm")
    // 方案 B：one-shot 的**实发**系统提示词必须带上 decisionClauses（2026-09-30 修复：
    // 此前漏传 ⇒ `--decision-discipline on` 时旁档与实发不一致）与 optionSequences（P1/P2），
    // 以及演化形态开关 evolutionV3（`--evolution-v3` 的系统提示词变体；缺省 false = 旧形态）
    expect(src).toContain("authorSystemPrompt(args.compressionPrompt, args.sequenceFields, args.strategyForm, args.decisionClauses, args.optionSequences, args.evolutionV3)")
    // 校验侧必须同源（只解析不接线 = off 臂静默放行脚本 / on 臂静默拒收）
    expect(src).toContain("optionSequences: args.optionSequences === \"on\"")
    // M4：起草 V2 的版本契约也必须同源接线（V1+intents 静默忽略 ⇒ hard issue 回注）
    expect(src).toContain("intentsRequireV2: args.strategyForm === \"v2\"")
    expect(src).toContain('const optionSequences = parseOptionSequencesMode(get("option-sequences"))')
    expect(src).toContain('if (args.strategyForm === "v1")')
    expect(src).toContain("Write a GamePlanV1 for ${scope}")
    expect(src).toContain("Write a GamePlanV2 for ${scope}")
  })
})
