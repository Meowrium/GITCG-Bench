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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `# Script skeleton` 段（方案 B P3）的组装配测试。
 *
 * 分工：核心侧 `script-skeleton.ts` 的 `deriveScriptSkeletons` / `formatScriptSkeletonSection`
 * 与 `script-compile.ts` 的 `compileComboLines` 负责**判据与推导**（各自的单测在核心侧）；
 * 本文件测 **cli 侧组装配**：门控 / 零候选退化 / 两来源拼接与 `source: comboLines` 标注 /
 * 旁档形状 / 锚点 comboLines 的取值闸 + `run-plan-author.ts` 的接线测试。
 *
 * 真牌表夹具（4 副真实分享码）沿用 `mesh-skeleton-section.test.ts` 的做法（推导器输入 =
 * 卡面事实表 + 牌组构成）；零候选态用一张**空表**构造（推导器必然推不出东西）。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { buildCardFaceTable } from "../card-face-table.js"
import { cardCountMapOf } from "../fields.js"
import { deriveScriptSkeletons, type ScriptSkeleton } from "../script-skeleton.js"
import { compileComboLines, type ComboCompileResult } from "../script-compile.js"
import {
  SCRIPT_SKELETON_HEADER,
  anchorWithComboLines,
  buildScriptSkeleton,
  countScriptSkeletonAssembly,
  formatCompiledComboScripts,
} from "./script-skeleton-section.js"

const HERE = dirname(fileURLToPath(import.meta.url))
/** 真实牌表（v4.8.0；与 mesh-skeleton-section.test.ts 同一批夹具码） */
const REAL_DECK = "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA"

function derivedOf(deckCode: string): ScriptSkeleton {
  const decoded = DEFAULT_ASSETS_MANAGER.decode(deckCode)
  return deriveScriptSkeletons({
    deckCode,
    opponent: { kind: "mirror" },
    gameVersion: "v4.8.0",
    table: buildCardFaceTable({ gameVersion: "v4.8.0" }),
    deckCounts: cardCountMapOf(decoded.cards),
    characterDefIds: decoded.characters,
  })
}

/** 零候选骨架（空表 ⇒ 推导器推不出任何东西，但 notes 仍在） */
function emptySkeleton(): ScriptSkeleton {
  const empty = deriveScriptSkeletons({
    deckCode: "EMPTYDECK",
    opponent: { kind: "mirror" },
    gameVersion: "v4.8.0",
    table: buildCardFaceTable({ gameVersion: "v4.8.0" }),
    deckCounts: new Map(),
    characterDefIds: [],
  })
  return empty
}

const compiledResult = (): ComboCompileResult => ({
  scripts: [{
    name: "wolf_burst",
    intentId: "combo_wolf_burst",
    script: { steps: [{ id: "ramp", then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "step 0: ramp", on_step_miss: "fallback-to-rules" }], after_exhausted: "fallback-to-rules" },
    rationale: "compiled from comboLines[0] \"wolf_burst\": 1 step",
    notes: ["completeWhen was not compiled (AND-list vs any-hold success_when)"],
  }],
  notes: [],
})

describe("buildScriptSkeleton：门控与零候选退化（零字节）", () => {
  it("推导器未跑 + 无编译产物 ⇒ 段空串、旁档 null", () => {
    expect(buildScriptSkeleton({ derived: null, compiled: null })).toEqual({ section: "", sidecar: null })
  })

  it("推导器跑过但零候选 ⇒ 段空串（不注入标题）、旁档照落（空候选 + notes）", () => {
    const derived = emptySkeleton()
    expect(derived.candidates).toEqual([])
    const a = buildScriptSkeleton({ derived, compiled: null })
    expect(a.section).toBe("")
    expect(a.sidecar).toEqual({ candidates: [], notes: derived.notes })
  })

  it("零产物的编译结果（scripts: []）不加段；旁档照记 compiled（丢弃原因 = notes，离线可见）", () => {
    const empty: ComboCompileResult = { scripts: [], notes: ["comboLines[1] dropped: the compiled script failed validateGamePlan (1 issue)"] }
    const a = buildScriptSkeleton({ derived: derivedOf(REAL_DECK), compiled: empty })
    expect(a.section).not.toContain("source=comboLines")
    // 编译器**跑过**（anchor 有 comboLines）⇒ 结果逐字进旁档；段里不出块（零候选不注入）
    expect((a.sidecar as { compiled?: ComboCompileResult }).compiled).toEqual(empty)
  })
})

describe("buildScriptSkeleton：真推导器 + comboLines 编译产物的拼接", () => {
  it("真牌表推导出候选 ⇒ 段含核心侧标题与候选行（单一实现），旁档 = 推导器输出逐字", () => {
    const derived = derivedOf(REAL_DECK)
    expect(derived.candidates.length).toBeGreaterThan(0)
    const a = buildScriptSkeleton({ derived, compiled: null })
    expect(a.section.startsWith(SCRIPT_SKELETON_HEADER)).toBe(true)
    expect(a.section).toContain(derived.candidates[0]!.id)
    expect(a.section).toContain("— why:")
    expect(a.section).toContain("notes (what the deriver could NOT derive")
    expect(a.sidecar).toEqual({ candidates: derived.candidates, notes: derived.notes })
    expect(a.sidecar).not.toHaveProperty("compiled")
  })

  it("编译产物并入段尾并标 `source: comboLines`；旁档 = 推导输出 + compiled 键（逐字）", () => {
    const derived = derivedOf(REAL_DECK)
    const compiled = compiledResult()
    const a = buildScriptSkeleton({ derived, compiled })
    const lines = a.section.split("\n")
    const derivedAt = lines.findIndex((l) => l.startsWith(`- ${derived.candidates[0]!.id} `))
    const compiledAt = lines.findIndex((l) => l.includes("[source=comboLines]"))
    expect(derivedAt).toBeGreaterThan(0)
    expect(compiledAt).toBeGreaterThan(derivedAt)
    expect(lines[compiledAt]).toContain('- combo_wolf_burst [source=comboLines] (from comboLine "wolf_burst") steps=1')
    expect(lines[compiledAt + 1]).toBe(`  ${JSON.stringify(compiled.scripts[0]!.script)}`)
    expect(a.section).toContain("compiled from the strategy anchor's comboLines (source: comboLines")
    expect(a.sidecar).toEqual({ candidates: derived.candidates, notes: derived.notes, compiled })
  })

  it("只有编译产物（推导器未跑）⇒ 段仍出标题 + 编译块（旁档 = {compiled}）", () => {
    const compiled = compiledResult()
    const a = buildScriptSkeleton({ derived: null, compiled })
    expect(a.section.startsWith(`${SCRIPT_SKELETON_HEADER}\n`)).toBe(true)
    expect(a.section).toContain("[source=comboLines]")
    expect(a.sidecar).toEqual({ compiled })
  })

  it("formatCompiledComboScripts：零产物 = 空串；compile notes 逐条落段", () => {
    expect(formatCompiledComboScripts({ scripts: [], notes: ["x"] })).toBe("")
    const withNotes = formatCompiledComboScripts({ ...compiledResult(), notes: ["line 2 dropped: invalid script (1 issue)"] })
    expect(withNotes).toContain("compile notes (steps / keys the compiler refused to invent")
    expect(withNotes).toContain("- line 2 dropped: invalid script (1 issue)")
  })

  it("段内纯英文（prompt 英文纪律）", () => {
    const a = buildScriptSkeleton({ derived: derivedOf(REAL_DECK), compiled: compiledResult() })
    expect(/[\u4e00-\u9fff]/.test(a.section)).toBe(false)
  })

  it("计数：候选 / 步数 / 编译产物（console 行用）", () => {
    const derived = derivedOf(REAL_DECK)
    const counts = countScriptSkeletonAssembly({ derived, compiled: compiledResult() })
    expect(counts.candidates).toBe(derived.candidates.length)
    expect(counts.steps).toBe(derived.candidates.reduce((s, c) => s + c.steps.length, 0))
    expect(counts.compiled).toBe(1)
    expect(countScriptSkeletonAssembly({ derived: null, compiled: null })).toEqual({ candidates: 0, steps: 0, compiled: 0 })
  })
})

describe("anchorWithComboLines：取值闸（无 anchor / 无 comboLines / 空数组 ⇒ null，不调编译器）", () => {
  it("非空 comboLines ⇒ { anchor, comboLines }；其余形态 ⇒ null", () => {
    const hit = anchorWithComboLines('{"comboLines":[{"name":"a"}],"killMath":[]}')
    expect(hit?.comboLines).toEqual([{ name: "a" }])
    expect(hit?.anchor).toMatchObject({ killMath: [] })
    expect(anchorWithComboLines(null)).toBeNull()
    expect(anchorWithComboLines('{"killMath":[]}')).toBeNull()
    expect(anchorWithComboLines('{"comboLines":[]}')).toBeNull()
    expect(anchorWithComboLines('{"comboLines":{}}')).toBeNull()
    expect(anchorWithComboLines("not json")).toBeNull()
  })
})

describe("端到端（真编译器）：anchor comboLines → compileComboLines → 段 + 旁档", () => {
  it("真牌表 + 真 anchor ⇒ 编译产物进段（source=comboLines）且旁档 compiled 逐字", () => {
    const decoded = DEFAULT_ASSETS_MANAGER.decode(REAL_DECK)
    const cardDefId = decoded.cards[0]!
    const anchor = {
      comboLines: [{
        name: "probe_line",
        steps: [{ action: "playCard", cardDefId }],
      }],
    }
    const compiled = compileComboLines(anchor, { deck: { characters: decoded.characters, cards: decoded.cards } })
    expect(compiled.scripts).toHaveLength(1)
    const a = buildScriptSkeleton({ derived: derivedOf(REAL_DECK), compiled })
    expect(a.section).toContain(`[source=comboLines] (from comboLine "probe_line")`)
    expect(a.section).toContain(JSON.stringify(compiled.scripts[0]!.script))
    expect((a.sidecar as { compiled?: ComboCompileResult }).compiled).toEqual(compiled)
    // 机械补全的默认（探针纪律）：每步 on_step_miss = fallback-to-rules
    expect(compiled.scripts[0]!.script.steps[0]!.on_step_miss).toBe("fallback-to-rules")
  })

  it("anchor 无 comboLines ⇒ 取值闸为 null（不调编译器，段/旁档里没有 compiled）", () => {
    expect(anchorWithComboLines(JSON.stringify({ killMath: [] }))).toBeNull()
    const a = buildScriptSkeleton({ derived: derivedOf(REAL_DECK), compiled: null })
    expect(a.sidecar).not.toHaveProperty("compiled")
  })
})

describe("接线测试（源码级；防「写了但没接」）", () => {
  // 行尾归一：源码级接线测试断言的是"接线存在"，与物理行尾无关（本工作树 run-plan-author.ts 是 CRLF，
  // 而断言里的多行 needle 写成 LF ⇒ 不归一会恒假红）
  const SRC = readFileSync(join(HERE, "run-plan-author.ts"), "utf-8").replace(/\r\n/g, "\n")

  it("门控 = v2 && option-sequences on（与 ⑩ 同嵌套门控），且 V3 显式 opt-in 同关；off/v1/V3 臂不推导、不落旁档、不注入", () => {
    // 旧行为覆盖：V2 且 option-sequences on 时照旧推导 / 落旁档 / 注入（下面各条 needle）。
    // V3 新禁用条件：`--evolution-v3` 的四臂统一关闭机械骨架 ⇒ 门控必须再要求
    // `!args.evolutionV3`（骨架会把开局步序与充能坡道提前算好，污染多轴声明的心算测点）。
    expect(SRC).toContain('if (!args.evolutionV3 && args.strategyForm === "v2" && args.optionSequences === "on") {')
    // 推导器与 mesh skeleton **同一输入对象**（单一事实来源）
    expect(SRC).toContain("const derived = deriveScriptSkeletons(meshInput!)")
    expect(SRC).toContain("const meshOutput: MeshSkeletonOutput = deriveMeshSkeleton(meshInput)")
    // comboLines 取值闸：无 anchor / 无 comboLines ⇒ 不调编译器
    expect(SRC).toContain("const anchor = anchorWithComboLines(anchorJson)")
    expect(SRC).toContain("? compileComboLines(anchor.anchor, {")
    // 旁档路径 + console 行
    expect(SRC).toContain("`${args.out}.script-skeleton.json`")
    expect(SRC).toContain("[script-skeleton] 注入脚本骨架段（")
    // 段注入：`buildUserPrompt` 第 5 实参 + 两个分支都紧跟 meshSection 之后。
    // 2026-11-23 路线对照（V2 首段）后分两态，两条都必须钉住：
    // ① 未启用对照（默认：v1 / 短 run / --candidates）⇒ 骨架段照旧进首轮 user 消息；
    // ② 启用对照 ⇒ 首轮 hold back，改由 `buildRouteCompareFollowUp` 在受理后释放，
    //    并经 `applyRouteCompare` 的 `followUp` 交回 agent-loop（受理轮原样追加）。
    expect(SRC).toContain('routeCompareStage === null ? meshSection : ""')
    expect(SRC).toContain('routeCompareStage === null ? scriptSection : ""')
    expect(SRC).toContain("buildRouteCompareFollowUp([meshSection, scriptSection])")
    expect(SRC).toContain("routeCompareFollowUp.length > 0 ? { followUp: routeCompareFollowUp } : {}")
    expect(SRC.split("if (scriptSection !== \"\") parts.push(scriptSection)").length - 1).toBe(2)
    expect(SRC).toContain('if (meshSection !== "") parts.push(meshSection)\n    // ── 脚本骨架段（P3')
  })

  it("不占模块预算：段只进首轮 user 消息（无模块 kind 注册、无 request_modules 接线）", () => {
    expect(SRC).not.toContain("kind: \"script_skeleton\"")
    expect(SRC).not.toContain("scriptSkeletonModule")
  })
})
