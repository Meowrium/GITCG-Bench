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
 * script-compile 单测（P3 ②）：`comboLines` → `intent.script` 的机械编译。
 *
 * 覆盖（规格 §9 P3 + 附录 B-11 的收窄方向）：
 * - playCard + cardDefId / useSkill + skillDefId（含 anchor schema 的 `cardDefId` 回落）；
 * - 里程碑方向：`at != "before"` ⇒ **下一步**的 checkpoint；`at == "before"` ⇒ 本步；
 *   空 `when`（显式占位）⇒ 不落 checkpoint（并落 note）；末步的 `after` ⇒ 不编译 + note；
 * - `completeWhen` ⇒ **不编译** + note（B-11 的换算未定，不发明）；
 * - 自由文本 action / 字符串 defId / 不在牌表的 defId ⇒ 跳过或整条丢弃（**绝不输出非法脚本**）；
 * - 自检走的是 author 同一条 `validateGamePlan`（用例用「卡不在牌表」正证它真的在跑）；
 * - 机械默认：每步 on_step_miss=fallback-to-rules、有 checkpoint 的步 on_checkpoint_fail
 *   =fallback-to-rules；earliestRound → `round >= N` 入口建议；intentId charset + 唯一化。
 */

import { describe, expect, it } from "vitest"
import { compileComboLines, type ComboCompileContext } from "./script-compile.js"

const CTX: ComboCompileContext = { deck: { characters: [1101, 1102], cards: [311303, 322008, 331801] } }

/** anchor-system.md 的 comboLines 示例形态（逐字对齐 :32-38 的键面） */
function anchorOf(comboLines: unknown[]): unknown {
  return { comboLines }
}

describe("P3 ② comboLines → script：基础编译（then + 里程碑方向）", () => {
  it("playCard/useSkill 逐步翻译；after 里程碑挂下一步、before 里程碑挂本步", () => {
    const result = compileComboLines(anchorOf([{
      name: "wolf_burst",
      sequence: ["equip the weapon", "burst"],
      earliestRound: 2,
      requiredCardDefIds: [311303],
      steps: [
        {
          action: "playCard",
          cardDefId: 311303,
          milestone: { when: [{ field: "self.active.equipped.weapon", op: "==", value: true }], at: "after" },
        },
        {
          action: "useSkill",
          skillDefId: 11012,
          milestone: { when: [{ field: "self.active.energy", op: ">=", value: 2 }], at: "before" },
        },
      ],
      completeWhen: [{ field: "self.active.energy", op: "==", value: 0 }],
      completionWindow: 2,
    }]), CTX)
    expect(result.scripts).toHaveLength(1)
    const compiled = result.scripts[0]
    expect(compiled.name).toBe("wolf_burst")
    expect(compiled.intentId).toBe("combo_wolf_burst")
    expect(compiled.entry_when).toEqual([{ field: "round", op: ">=", value: 2 }])
    expect(compiled.script.steps).toEqual([
      {
        // 步 0 的 "after" 里程碑 ⇒ 挂到**步 1**的 checkpoint；步 0 自身没有 before 里程碑
        then: { action_case: "playCard", card_def_id: 311303 },
        reason: expect.stringContaining("step 0"),
        on_step_miss: "fallback-to-rules",
      },
      {
        checkpoint: [
          { field: "self.active.equipped.weapon", op: "==", value: true },
          { field: "self.active.energy", op: ">=", value: 2 },
        ],
        then: { action_case: "useSkill", skill_def_id: 11012 },
        reason: expect.stringContaining("step 1"),
        on_step_miss: "fallback-to-rules",
        on_checkpoint_fail: "fallback-to-rules",
      },
    ])
    // completeWhen 不编译，但必须显式落 note（B-11 未定）
    expect(compiled.notes.some((n) => n.includes("completeWhen is NOT compiled"))).toBe(true)
    expect(compiled.rationale).toContain("completeWhen")
    expect(compiled.rationale).toContain("earliestRound 2")
  })

  it("useSkill 允许用 cardDefId 携带技能 id（anchor schema 的两个键互为回落）", () => {
    const result = compileComboLines(anchorOf([{
      name: "fallback_keys",
      steps: [{ action: "useSkill", cardDefId: 11012 }],
    }]), CTX)
    expect(result.scripts[0].script.steps[0].then).toEqual({ action_case: "useSkill", skill_def_id: 11012 })
  })

  it("空里程碑占位（when: []）⇒ 不落 checkpoint + note；末步 after 里程碑 ⇒ 不编译 + note", () => {
    const result = compileComboLines(anchorOf([{
      name: "placeholders",
      steps: [
        { action: "playCard", cardDefId: 322008, milestone: { when: [], at: "after" } },
        { action: "useSkill", skillDefId: 11012, milestone: { when: [{ field: "self.active.energy", op: "<", value: 2 }], at: "after" } },
      ],
    }]), CTX)
    const compiled = result.scripts[0]
    expect(compiled.script.steps[0].checkpoint).toBeUndefined()
    expect(compiled.script.steps[1].checkpoint).toBeUndefined() // 末步的 after 没有"下一步"可挂
    expect(compiled.notes.some((n) => n.includes("empty-milestone placeholder"))).toBe(true)
    expect(compiled.notes.some((n) => n.includes("trailing \"after\" milestone"))).toBe(true)
  })

  it("completeWhen 只落 note（不决议、不发明）；未知 at 值按 after 处理并留痕", () => {
    const result = compileComboLines(anchorOf([{
      name: "cwhen",
      steps: [
        { action: "playCard", cardDefId: 322008, milestone: { when: [{ field: "hand.count", op: ">=", value: 1 }], at: "sometime" } },
        { action: "useSkill", skillDefId: 11012 },
      ],
      completeWhen: [{ field: "self.active.energy", op: "==", value: 0 }],
    }]), CTX)
    const compiled = result.scripts[0]
    // 未知 at ⇒ 按 after ⇒ 挂到步 1
    expect(compiled.script.steps[1].checkpoint).toEqual([{ field: "hand.count", op: ">=", value: 1 }])
    expect(compiled.notes.some((n) => n.includes("unknown \"at\" value"))).toBe(true)
    // completeWhen 不是脚本站点，也不该悄悄消失：note + rationale 双双声明它没被编译
    expect(compiled.rationale).toContain("completeWhen")
    expect(compiled.notes.some((n) => n.includes("completeWhen is NOT compiled"))).toBe(true)
    expect(compiled.script).not.toHaveProperty("completeWhen")
    expect(JSON.stringify(compiled.script)).not.toContain("completeWhen")
  })
})

describe("P3 ② 跳过与拒收（绝不输出非法脚本）", () => {
  it("自由文本 action 跳过 + note；字符串 defId 判非法", () => {
    const result = compileComboLines(anchorOf([{
      name: "mixed",
      steps: [
        { action: "play the weapon", cardDefId: 311303 },
        { action: "playCard", cardDefId: "311303" },
        { action: "playCard", cardDefId: 322008 },
      ],
    }]), CTX)
    expect(result.scripts).toHaveLength(1)
    const notes = result.scripts[0].notes.join(" | ")
    expect(notes).toContain("free-text label")
    expect(notes).toContain("needs a numeric cardDefId")
    expect(result.scripts[0].script.steps).toHaveLength(1)
    expect(result.scripts[0].script.steps[0].then).toEqual({ action_case: "playCard", card_def_id: 322008 })
  })

  it("卡不在牌表 ⇒ 自检（author 同一条 validate）拦下，整条丢弃 + issue 落 note", () => {
    const result = compileComboLines(anchorOf([{
      name: "bogus_card",
      steps: [{ action: "playCard", cardDefId: 999999 }],
    }]), CTX)
    expect(result.scripts).toEqual([])
    expect(result.notes.join(" | ")).toContain("FAILED the author-side validation")
    expect(result.notes.join(" | ")).toContain("not in deck")
  })

  it("全部步都不可编译 ⇒ 不产脚本 + 全局 note", () => {
    const result = compileComboLines(anchorOf([{ name: "nothing", steps: [{ action: "teleport" }] }]), CTX)
    expect(result.scripts).toEqual([])
    expect(result.notes.join(" | ")).toContain("every step was skipped")
  })

  it("输入形状防御：无 comboLines / comboLines 非数组 / ctx 缺牌表 ⇒ 空结果 + note（不抛）", () => {
    expect(compileComboLines({}, CTX).scripts).toEqual([])
    expect(compileComboLines({ comboLines: {} }, CTX).notes[0]).toContain("no comboLines array")
    expect(compileComboLines(anchorOf([]), { deck: undefined as never }).notes[0]).toContain("missing a deck")
    expect(compileComboLines(null, CTX).scripts).toEqual([])
    const nullLine = compileComboLines(anchorOf([null, { name: "ok", steps: [{ action: "playCard", cardDefId: 311303 }] }]), CTX)
    expect(nullLine.scripts).toHaveLength(1)
    expect(nullLine.notes.some((n) => n.includes("comboLines[0] is not an object"))).toBe(true)
  })

  it("过长的脚本（>8 步）被自检拦下（步数闸由 validate 负责，编译器不重复实现）", () => {
    const steps = Array.from({ length: 9 }, () => ({ action: "playCard", cardDefId: 322008 }))
    const result = compileComboLines(anchorOf([{ name: "too_long", steps }]), CTX)
    expect(result.scripts).toEqual([])
    expect(result.notes.join(" | ")).toContain("hard limit 8")
  })
})

describe("P3 ② 意图 id 与多行", () => {
  it("id 做 charset 清洗（禁 ':'）+ 同名唯一化；每行独立产物", () => {
    const result = compileComboLines(anchorOf([
      { name: "a:b c", steps: [{ action: "playCard", cardDefId: 311303 }] },
      { name: "a:b c", steps: [{ action: "playCard", cardDefId: 322008 }] },
      { steps: [{ action: "playCard", cardDefId: 331801 }] },
    ]), CTX)
    expect(result.scripts.map((s) => s.intentId)).toEqual(["combo_a_b_c", "combo_a_b_c_2", "combo_combo_2"])
    expect(result.scripts.map((s) => s.name)).toEqual(["a:b c", "a:b c", "combo_2"])
    for (const s of result.scripts) expect(s.intentId).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it("未声明 earliestRound ⇒ 不发明入口（并提示写高命中条件）", () => {
    const result = compileComboLines(anchorOf([{ name: "no_gate", steps: [{ action: "playCard", cardDefId: 311303 }] }]), CTX)
    expect(result.scripts[0].entry_when).toBeUndefined()
    expect(result.scripts[0].notes.some((n) => n.includes("high-hit"))).toBe(true)
  })

  it("每个产物都声明过自检（note 逐字）+ 机械默认写在 rationale 里", () => {
    const result = compileComboLines(anchorOf([{
      name: "provenance",
      steps: [
        { action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "hand.count", op: ">=", value: 1 }], at: "after" } },
        { action: "useSkill", skillDefId: 11012 },
      ],
    }]), CTX)
    const compiled = result.scripts[0]
    expect(compiled.notes[0]).toContain("passed the same validateGamePlan")
    expect(compiled.rationale).toContain("milestone -> checkpoint")
    expect(compiled.rationale).toContain("on_step_miss=fallback-to-rules")
  })
})
