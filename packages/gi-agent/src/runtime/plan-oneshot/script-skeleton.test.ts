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
 * script-skeleton 单测（P3 ①）：
 * - 合成卡面表：R1/R2/R4 各自的候选形态、纪律不变量（入口零稀缺 / checkpoint 无稀缺堆叠 /
 *   步数 ≤4 / 策略默认 / rationale 含 horizon 配套建议）、零候选 ⇒ 段空串；
 * - 真实数据源：**探针的三副牌 d0/d1/d7**（`output/option-seq-probe-20260930/config.json`
 *   的牌码逐字）各出一版候选快照，并把"纪律不变量"对全部候选机械断言一次（探针的两个
 *   反面教材 qm/d0 入口自锁、ds/d7 checkpoint 空转，正是这两条不变量要挡住的形态）；
 * - 稀缺失配器（`isScarceScriptField` 等）的正反例（推导器与 lint ⑩(e)/(f) 共用）。
 */

import { describe, expect, it } from "vitest"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { buildCardFaceTable, cardFaceEffectOf, type CardFaceDef, type CardFaceTable } from "./card-face-table.js"
import { cardCountMapOf } from "./fields.js"
import {
  countScriptSkeletons,
  deriveScriptSkeletons,
  formatScriptSkeletonSection,
  isScarceCondition,
  isScarceScriptField,
  scarceFieldKeysOfConditions,
  scarceFieldKeysOfSteps,
  scarceThenFieldKeys,
  SCRIPT_SKELETON_HEADER,
  type ScriptSkeleton,
  type ScriptSkeletonCandidate,
  type ScriptSkeletonInput,
} from "./script-skeleton.js"
import type { WhenConditionV1 } from "./game-plan-v1.js"

// ── 合成卡面表（与 mesh-skeleton.test.ts 同一接口层构造，测试不依赖数据源）──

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
    skillOfType: (charDefId, skillType) =>
      (get(charDefId)?.skillIds ?? []).map((id) => byId.get(id)).find((d) => d?.skillType === skillType),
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

// 费用照真实数据形态：元素战技 = 3 同元素骰；普通攻击 = 1 元素 + 2 void；爆发 = 3 元素 + N 能量
// （可用性闸的卡面数据源；空 costs 会让闸推不出来——这正是要测的边界之一）
const skill = (defId: number, skillType: string, element: string, damage: number): CardFaceDef =>
  def({
    defId,
    kind: "skill",
    skillType,
    damage: [{ type: element, value: damage }],
    costs: skillType === "elemental"
      ? [{ element, count: 3 }]
      : [{ element, count: 1 }, { element: "void", count: 2 }],
  })
const burst = (defId: number, element: string, damage: number, energy: number): CardFaceDef =>
  def({ defId, kind: "skill", skillType: "burst", damage: [{ type: element, value: damage }], costs: [{ element, count: 3 }, { element: "energy", count: energy }] })
const char = (defId: number, energy: number, health: number, skillIds: number[]): CardFaceDef =>
  def({ defId, kind: "character", energy, health, skillIds })

/** R1 合成牌组：角色 1001（元素战技 10011 + burst 10012，energy 3） */
function r1Input(): ScriptSkeletonInput {
  const table = fakeTable([
    char(1001, 3, 10, [10011, 10012]),
    skill(10011, "elemental", "pyro", 2),
    burst(10012, "pyro", 5, 3),
  ])
  return { deckCode: "SYNTHR1", opponent: { kind: "mirror" }, table, deckCounts: new Map(), characterDefIds: [1001] }
}

/** R2 合成牌组：1001 挂 pyro（元素战技 10011）→ 1002 的水技能兑现蒸发 */
function r2Input(): ScriptSkeletonInput {
  const table = fakeTable([
    char(1001, 2, 10, [10011, 10012]),
    skill(10011, "elemental", "pyro", 2),
    burst(10012, "pyro", 4, 2),
    char(1002, 2, 10, [10021, 10022]),
    skill(10021, "elemental", "hydro", 2),
    burst(10022, "hydro", 4, 2),
  ])
  return { deckCode: "SYNTHR2", opponent: { kind: "mirror" }, table, deckCounts: new Map(), characterDefIds: [1001, 1002] }
}

/** R4 合成牌组：单角色 5 点 burst 打到 10 血下限（斩杀线可达） */
function r4Input(): ScriptSkeletonInput {
  const table = fakeTable([
    char(1001, 3, 8, [10011, 10012]),
    skill(10011, "elemental", "pyro", 2),
    burst(10012, "pyro", 8, 3),
  ])
  return { deckCode: "SYNTHR4", opponent: { kind: "mirror" }, table, deckCounts: new Map(), characterDefIds: [1001] }
}

/** 纪律不变量（探针教训的机械断言；对任何输入的任何候选都必须成立） */
function expectReachabilityDiscipline(skeleton: ScriptSkeleton): void {
  for (const candidate of skeleton.candidates) {
    // 1) 入口**零稀缺**条件（qm/d0 的反面教材）
    for (const cond of candidate.entry_when) {
      expect(isScarceCondition(cond), `${candidate.id} entry has a scarce condition: ${JSON.stringify(cond)}`).toBe(false)
    }
    // 2) checkpoint 不堆稀缺条件（ds/d7 的反面教材）：单步 checkpoint ≤2 条且稀缺 ≤1 条
    for (const step of candidate.steps) {
      const cp = step.checkpoint ?? []
      expect(cp.length, `${candidate.id} step has an over-stacked checkpoint`).toBeLessThanOrEqual(2)
      expect(scarceFieldKeysOfConditions(cp).length, `${candidate.id} checkpoint stacks scarce conditions`).toBeLessThanOrEqual(1)
    }
    // 3) 步数 ≤4（构造期守卫）
    expect(candidate.steps.length).toBeGreaterThan(0)
    expect(candidate.steps.length).toBeLessThanOrEqual(4)
    // 4) 策略默认：每步 on_step_miss ∈ {fallback-to-rules, next-step}（探针主流写法 +
    //    "这一步不需要做 ⇒ 同拍跳下一步" 的换人步）——**绝不**用 abort 缺省把脚本钉死
    for (const step of candidate.steps) expect(["fallback-to-rules", "next-step"]).toContain(step.on_step_miss)
    // 5) rationale 里给 horizon 配套建议 + 每步有非空 reason / then
    expect(candidate.rationale).toContain("horizon.max >=")
    for (const step of candidate.steps) {
      expect(step.reason.length).toBeGreaterThan(0)
      expect(step.then.action_case).toMatch(/^(useSkill|playCard|switchActive)$/)
    }
  }
}

describe("P3 ① 稀缺失配器（推导器与 lint ⑩(e)/(f) 共用）", () => {
  it("稀缺字段词表：手牌/骰色/进度闸/动作史/能量≥2（含 $maxEnergy）", () => {
    for (const f of [
      "hand.hasCard.311303",
      "hand.countWithTag.weapon",
      "hand.201.attached.208",
      "dice.cryo+omni",
      "plan.flag.setup_done",
      "plan.turnFlag.x",
      "self.cardPlayedThisTurn.322008",
      "self.skillUsedThisTurn.burst",
      "self.lastActionCase",
      "opponent.hand.hasCardP.311303",
    ]) {
      expect(isScarceScriptField(f), f).toBe(true)
    }
    for (const f of ["self.active.defId", "opponent.active.aura", "opponent.active.hp", "self.active.hp", "self.supports.count", "round", "self.active.energy"]) {
      expect(isScarceScriptField(f), f).toBe(false)
    }
  })

  it("能量闸只在 N≥2 或 $maxEnergy 时算稀缺", () => {
    const energy = (value: number | string): WhenConditionV1 => ({ field: "self.active.energy", op: ">=", value }) as unknown as WhenConditionV1
    expect(isScarceCondition(energy(2))).toBe(true)
    expect(isScarceCondition(energy(3))).toBe(true)
    expect(isScarceCondition(energy(1))).toBe(false)
    expect(isScarceCondition(energy("$self.active.maxEnergy"))).toBe(true)
  })

  it("anyOf 组内任一成员稀缺即算稀缺；字段键提取去重", () => {
    const group = { anyOf: [{ field: "dice.cryo+omni", op: ">=", value: 3 }, { field: "self.active.defId", op: "==", value: 1001 }] } as unknown as WhenConditionV1
    expect(isScarceCondition(group)).toBe(true)
    expect(scarceFieldKeysOfConditions([group, { field: "hand.hasCard.5", op: "==", value: true } as unknown as WhenConditionV1])).toEqual(["dice.cryo+omni", "hand.hasCard.5"])
  })

  it("then 侧的稀缺键：card_def_id + 调和弃牌选择器", () => {
    expect(scarceThenFieldKeys({ action_case: "playCard", card_def_id: 7 })).toEqual(["hand.hasCard.7"])
    expect(scarceThenFieldKeys({ action_case: "elementalTuning", discard: { allow_def_ids: [1, 2], prefer: [3, "*"] } }))
      .toEqual(["hand.hasCard.1", "hand.hasCard.2", "hand.hasCard.3"])
    expect(scarceThenFieldKeys({ action_case: "useSkill", skill_def_id: 9 })).toEqual([])
  })

  it("逐步稀缺键 = checkpoint + then 的并集（lint ⑩(e) 的口径）", () => {
    expect(scarceFieldKeysOfSteps([
      { then: { action_case: "playCard", card_def_id: 7 }, reason: "r" },
      { checkpoint: [{ field: "self.active.energy", op: ">=", value: 3 } as unknown as WhenConditionV1], then: { action_case: "useSkill", skill_def_id: 1 }, reason: "r" },
    ])).toEqual(["hand.hasCard.7", "self.active.energy"])
  })
})

describe("P3 ① 合成牌组：R1 / R2 / R4 候选形态", () => {
  it("R1：payoff 前置（能量闸 + next-step）+ 充能步可用性闸（fallback-to-rules），入口只留在场", () => {
    const skeleton = deriveScriptSkeletons(r1Input())
    const r1 = skeleton.candidates.find((c) => c.basedOnRule === "R1")!
    expect(r1).toBeDefined()
    expect(r1.id).toBe("script_r1_1001")
    expect(r1.entry_when).toEqual([{ field: "self.active.defId", op: "==", value: 1001 }])
    expect(r1.steps.map((s) => s.id)).toEqual(["payoff", "charge"])
    // payoff 前置：step0 = 能量全满闸（失败 ⇒ next-step 同拍滑到充能步）
    expect(r1.steps[0].checkpoint).toEqual([{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }])
    expect(r1.steps[0].on_checkpoint_fail).toBe("skip-step") // checkpoint 轴的"滑到下一步"（next-step 只属 on_step_miss）
    expect(r1.after_exhausted).toBe("restart") // 必需件：充能步消费后游标越过末步 ⇒ 复位才能回到 payoff
    // 放宽：只承诺"爆发"这一类（damage_min 附属断言保留）
    expect(r1.steps[0].then).toEqual({ action_case: "useSkill", skill_type: "burst", damage_min: 5 })
    expect(r1.notes.join("\n")).not.toContain("after_exhausted is omitted")
    expect(r1.steps[0].then).not.toHaveProperty("skill_def_id")
    // 充能步：可用性闸（元素费 3 ⇒ dice.pyro+omni >= 3），失败 ⇒ fallback-to-rules（游标冻结）
    expect(r1.steps[1].checkpoint).toEqual([{ field: "dice.pyro+omni", op: ">=", value: 3 }])
    expect(r1.steps[1].on_checkpoint_fail).toBe("fallback-to-rules")
    expect(r1.steps[1].on_step_miss).toBe("fallback-to-rules")
    expect(r1.steps[1].then).toEqual({ action_case: "useSkill", skill_type: "elemental_skill", damage_min: 2 })
    expect(r1.steps[1].then).not.toHaveProperty("skill_def_id")
    // 三出口纪律 + 可用性近似都落在 notes
    expect(r1.notes.some((n) => n.includes("promise a KIND of skill"))).toBe(true)
    expect(r1.notes.some((n) => n.includes("step order = payoff FIRST"))).toBe(true)
    expect(r1.notes.some((n) => n.includes("dice.pyro+omni >= 3"))).toBe(true)
    expectReachabilityDiscipline(skeleton)
  })

  it("R1 入口裁剪：意图级入口的能量闸被移出入口并逐条落 note", () => {
    const skeleton = deriveScriptSkeletons(r1Input())
    const r1 = skeleton.candidates.find((c) => c.basedOnRule === "R1")!
    // mesh 的 burst 窗口入口是 [active, ENERGY_FULL]：裁剪后只剩 active，被剪的写进 notes
    expect(r1.notes.some((n) => n.includes("pruned") && n.includes("self.active.energy"))).toBe(true)
  })

  it("R2：aura → swap → cash（每步钉死行动者），payoff 带 prefer_reaction", () => {
    const skeleton = deriveScriptSkeletons(r2Input())
    const r2 = skeleton.candidates.find((c) => c.basedOnRule === "R2")!
    expect(r2).toBeDefined()
    // 规范序（reactionPairsOf）：aura 取元素索引较小者 ⇒ hydro(1002) → pyro(1001)，反应 = vaporize
    expect(r2.id).toBe("script_r2_hydro_pyro")
    expect(r2.entry_when).toEqual([{ field: "self.active.defId", op: "==", value: 1002 }])
    // 步序 aura → swap → cash：swap 是**可发生的转移**（两个角色不同才需要换人）
    expect(r2.steps.map((s) => s.id)).toEqual(["aura", "swap", "cash"])
    // aura 步：**在场钉死（aura 角色）** + 可用性闸（hydro 费 3），失败 ⇒ fallback-to-rules
    expect(r2.steps[0].checkpoint).toEqual([
      { field: "self.active.defId", op: "==", value: 1002 },
      { field: "dice.hydro+omni", op: ">=", value: 3 },
    ])
    expect(r2.steps[0].on_checkpoint_fail).toBe("fallback-to-rules")
    expect(r2.steps[0].then).toEqual({ action_case: "useSkill", skill_type: "elemental_skill" })
    // swap 步：双向可跳过（已在该角色 ⇒ skip-step；没有合法换人 ⇒ next-step）
    expect(r2.steps[1].checkpoint).toEqual([{ field: "self.active.defId", op: "!=", value: 1001 }])
    expect(r2.steps[1].then).toEqual({ action_case: "switchActive", target: 1001 })
    expect(r2.steps[1].on_step_miss).toBe("next-step")
    expect(r2.steps[1].on_checkpoint_fail).toBe("skip-step")
    // cash 步：窗口（附着）+ **在场钉死（reactor）** 两条合取。旧形态只有
    // [aura 窗口, dice]，`skill_type: elemental_skill` 会被**任何在场角色**满足 ⇒ 用错角色兑现反应。
    // 在场是正确性要求，故费用闸让位（单步 checkpoint 预算 2 条）。
    expect(r2.steps[2].checkpoint).toEqual([
      { field: "opponent.active.aura", op: "==", value: "hydro" },
      { field: "self.active.defId", op: "==", value: 1001 },
    ])
    expect(r2.steps[2].on_checkpoint_fail).toBe("fallback-to-rules")
    // 反应名经 validate.reactionNameToken 归一化（表的 PascalCase `Vaporize` → 词表 `vaporize`）；
    // then 同样放宽为 skill_type（damage_min 保留）
    expect(r2.steps[2].then).toEqual({ action_case: "useSkill", skill_type: "elemental_skill", damage_min: 2, prefer_reaction: ["vaporize"] })
    expectReachabilityDiscipline(skeleton)
  })

  it("R2 可证前提：附着角色的元素战技平放打不出该元素 ⇒ 不提候选 + 明确说明", () => {
    // 角色 1001 的「元素战技」伤害是被条件守卫的（damageGuaranteed = 0，迪希雅 13092 的形态）：
    // 平放首 E 既不造成伤害也不挂附着 ⇒ 「先用它挂火」的前提不成立，这条链不能提。
    const table = fakeTable([
      char(1001, 3, 10, [10011, 10012]),
      char(1002, 4, 10, [10021, 10022]),
      def({ defId: 10011, kind: "skill", skillType: "elemental", costs: [{ element: "pyro", count: 3 }], damage: [{ type: "pyro", value: 1 }], damageGuaranteed: 0 }),
      skill(10012, "burst", "pyro", 5),
      skill(10021, "elemental", "electro", 2),
      skill(10022, "burst", "electro", 4),
    ])
    const skeleton = deriveScriptSkeletons({
      deckCode: "SYNTHCOND",
      opponent: { kind: "mirror" },
      table,
      deckCounts: new Map(),
      characterDefIds: [1001, 1002],
    })
    expect(skeleton.candidates.some((c) => c.basedOnRule === "R2")).toBe(false)
    const note = skeleton.notes.find((n) => n.includes("cannot be shown to apply the pyro aura"))
    expect(note).toBeDefined()
    expect(note).toContain("guaranteed 0")
  })

  it("R4：rotate（双向可跳过）→ kill（hp 窗口 = 上一步之后的状态断言）", () => {
    const skeleton = deriveScriptSkeletons(r4Input())
    const r4 = skeleton.candidates.find((c) => c.basedOnRule === "R4")!
    expect(r4).toBeDefined()
    expect(r4.id).toBe("script_r4_kill")
    expect(r4.steps.map((s) => s.id)).toEqual(["rotate", "kill"])
    expect(r4.steps[0].then).toEqual({ action_case: "switchActive", target: 1001 })
    expect(r4.steps[0].on_checkpoint_fail).toBe("skip-step")
    expect(r4.steps[0].on_step_miss).toBe("next-step")
    expect(r4.steps[1].checkpoint?.[0]).toMatchObject({ field: "opponent.active.hp", op: "<=" })
    // 窗口（非稀缺）+ 可用性（稀缺）：2 条合取仍在纪律阈值内（lint ⑩(f) 从 ≥3 条才报）
    expect(r4.steps[1].checkpoint?.[1]).toEqual({ field: "dice.pyro+omni", op: ">=", value: 3 })
    expect(r4.steps[1].then).toEqual({ action_case: "useSkill", skill_type: "burst", damage_min: 8, kills: true })
    expectReachabilityDiscipline(skeleton)
  })

  it("零候选牌组（无 burst / 无反应对 / 无斩杀线）⇒ candidates 空 + notes 说明 + 段空串", () => {
    const table = fakeTable([char(1001, 0, 10, [10011]), skill(10011, "normal", "physical", 2)])
    const skeleton = deriveScriptSkeletons({ deckCode: "SYNTHNONE", opponent: { kind: "mirror" }, table, deckCounts: new Map(), characterDefIds: [1001] })
    expect(skeleton.candidates).toEqual([])
    expect(skeleton.notes.some((n) => n.includes("no ordered script candidate was derived"))).toBe(true)
    expect(formatScriptSkeletonSection(skeleton)).toBe("")
    expect(countScriptSkeletons(skeleton)).toEqual({ candidates: 0, steps: 0 })
  })

  it("单步退化（有 burst 但无充能腿）⇒ 不产候选 + 显式 note（§6.3 的退化纪律）", () => {
    // burst 但无元素战技充能腿 + 无充能费用卡 ⇒ R1 只有单步（burst）⇒ 按 §6.3 折回 rules
    const table = fakeTable([char(1001, 3, 10, [10012]), burst(10012, "pyro", 5, 3)])
    const skeleton = deriveScriptSkeletons({ deckCode: "SYNTHDEG", opponent: { kind: "mirror" }, table, deckCounts: new Map(), characterDefIds: [1001] })
    expect(skeleton.candidates).toEqual([])
    expect(skeleton.notes.some((n) => n.includes("single-step burst script is the degenerate form"))).toBe(true)
  })
})

describe("P3 ① 段渲染", () => {
  it("标题常量 + 候选/步/note 行形状（零候选 = 空串）", () => {
    expect(SCRIPT_SKELETON_HEADER).toBe("# Script skeleton")
    const skeleton = deriveScriptSkeletons(r1Input())
    const text = formatScriptSkeletonSection(skeleton)
    expect(text.startsWith(SCRIPT_SKELETON_HEADER)).toBe(true)
    expect(text).toContain("reachability discipline")
    expect(text).toContain("script_r1_1001 basedOn=R1 steps 2 entry [self.active.defId == 1001]")
    expect(text).toContain("· step 0 id=payoff checkpoint [self.active.energy >= $self.active.maxEnergy] then {action_case=useSkill, skill_type=burst, damage_min=5}")
    expect(text).toContain("on_step_miss=fallback-to-rules on_checkpoint_fail=skip-step")
    expect(text).toContain("· step 1 id=charge checkpoint [dice.pyro+omni >= 3] then {action_case=useSkill, skill_type=elemental_skill, damage_min=2} on_step_miss=fallback-to-rules on_checkpoint_fail=fallback-to-rules")
    expect(text).toContain("note: pruned")
    expect(text).toContain("— why: R1 (energy ramp -> burst)")
  })
})

// ── 真实数据源：探针的三副牌（d0/d1/d7，牌码逐字取自 probe config）──────────

/**
 * 候选签名（内联快照的单一构造点）：
 * `id|rule|entry 条件（∧）|步（id:then[#defId][prefer=…],cpN,miss,cpf?）`
 */
function scriptSignatureOf(candidate: ScriptSkeletonCandidate): string {
  const entry = candidate.entry_when.map((w) => {
    const c = w as { field: string; op: string; value: unknown }
    return `${c.field} ${c.op} ${String(c.value)}`
  }).join(" ∧ ")
  const steps = candidate.steps.map((s) => {
    const then = s.then.action_case
    const defId = s.then.skill_def_id ?? s.then.card_def_id ?? (typeof s.then.target === "number" ? s.then.target : undefined)
    const skillType = s.then.skill_type !== undefined ? `/${s.then.skill_type}` : ""
    const prefer = s.then.prefer_reaction !== undefined ? `[${s.then.prefer_reaction.join("+")}]` : ""
    const cp = s.checkpoint !== undefined
      ? `,cp[${s.checkpoint.map((c) => {
        const w = c as { field: string; op: string; value: unknown }
        return `${w.field}${w.op}${String(w.value)}`
      }).join("&")}]`
      : ""
    const cpf = s.on_checkpoint_fail !== undefined ? `,${s.on_checkpoint_fail}` : ""
    return `${s.id ?? "-"}:${then}${skillType}${defId !== undefined ? `#${defId}` : ""}${prefer}${cp},${s.on_step_miss}${cpf}`
  }).join("; ")
  const tail = candidate.after_exhausted !== undefined ? `|after=${candidate.after_exhausted}` : ""
  return `${candidate.id}|${candidate.basedOnRule}|${entry}|${steps}${tail}`
}

/** 三副牌的候选 id 快照（机械读数；改动推导规则/数据版本时两者一起更新） */
const EXPECTED_CANDIDATE_IDS: Record<string, string[]> = {
  // qm/d0 自锁的那副牌：本推导器给出 3 条 R1 充能线 + 3 条 R2 反应线 + 1 条 R4 斩杀线
  d0: ["script_r1_1104", "script_r1_1507", "script_r1_2203", "script_r2_cryo_hydro", "script_r2_cryo_anemo", "script_r2_hydro_anemo", "script_r4_kill"],
  // d1（迪希雅/夏沃蕾/赛诺）：**只有 3 条 R1**。pyro→electro 那条 R2 被撤掉——
  // 迪希雅 13092 在没有净焰剑狱领域时首 E 不造成伤害、也不挂火（damageGuaranteed = 0），
  // 「先用它挂火再让赛诺超载」的前提不可证 ⇒ 不提候选（见 notes 的显式说明）。
  d1: ["script_r1_1309", "script_r1_1313", "script_r1_1404"],
  d7: ["script_r1_1111", "script_r1_1209", "script_r1_1305", "script_r2_cryo_hydro", "script_r2_cryo_pyro", "script_r2_hydro_pyro"],
}

/**
 * 三副牌的**逐字段候选签名**（内联快照；`scriptSignatureOf` 生成）。
 * 随推导规则 / 卡面数据版本变化会失败——这是刻意的钉住（探针三副牌的可达性证据）。
 *
 * 2026-11 审计修订后 R2 的形态：`aura:…cp[self.active.defId==auraChar&dice…]` →
 * `swap:switchActive#reactor` → `cash:…cp[opponent.active.aura==aura&self.active.defId==reactor]`。
 */
const EXPECTED_SCRIPT_SIGNATURES: Record<string, string[]> = {
  d0: [
    "script_r1_1104|R1|self.active.defId == 1104|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.cryo+omni>=3],fallback-to-rules,fallback-to-rules|after=restart",
    "script_r1_1507|R1|self.active.defId == 1507|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.anemo+omni>=3],fallback-to-rules,fallback-to-rules|after=restart",
    "script_r1_2203|R1|self.active.defId == 2203|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.hydro+omni>=3],fallback-to-rules,fallback-to-rules|after=restart",
    "script_r2_cryo_hydro|R2|self.active.defId == 1104|aura:useSkill/elemental_skill,cp[self.active.defId==1104&dice.cryo+omni>=3],fallback-to-rules,fallback-to-rules; swap:switchActive#2203,cp[self.active.defId!=2203],next-step,skip-step; cash:useSkill/elemental_skill[frozen],cp[opponent.active.aura==cryo&self.active.defId==2203],fallback-to-rules,fallback-to-rules",
    "script_r2_cryo_anemo|R2|self.active.defId == 1104|aura:useSkill/elemental_skill,cp[self.active.defId==1104&dice.cryo+omni>=3],fallback-to-rules,fallback-to-rules; swap:switchActive#1507,cp[self.active.defId!=1507],next-step,skip-step; cash:useSkill/elemental_skill[swirl_cryo],cp[opponent.active.aura==cryo&self.active.defId==1507],fallback-to-rules,fallback-to-rules",
    "script_r2_hydro_anemo|R2|self.active.defId == 2203|aura:useSkill/elemental_skill,cp[self.active.defId==2203&dice.hydro+omni>=3],fallback-to-rules,fallback-to-rules; swap:switchActive#1507,cp[self.active.defId!=1507],next-step,skip-step; cash:useSkill/elemental_skill[swirl_hydro],cp[opponent.active.aura==hydro&self.active.defId==1507],fallback-to-rules,fallback-to-rules",
    // 斩杀窗口 = **单动作**保底（7），不是全队相加（旧值 12）
    "script_r4_kill|R4|opponent.active.hp <= 7|rotate:switchActive#1104,cp[self.active.defId!=1104],next-step,skip-step; kill:useSkill/burst,cp[opponent.active.hp<=7&dice.cryo+omni>=3],fallback-to-rules,fallback-to-rules",
  ],
  d1: [
    "script_r1_1309|R1|self.active.defId == 1309|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.pyro+omni>=3],fallback-to-rules,fallback-to-rules|after=restart",
    "script_r1_1313|R1|self.active.defId == 1313|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.pyro+omni>=3],fallback-to-rules,fallback-to-rules|after=restart",
    "script_r1_1404|R1|self.active.defId == 1404|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.electro+omni>=3],fallback-to-rules,fallback-to-rules|after=restart",
  ],
  d7: [
    "script_r1_1111|R1|self.active.defId == 1111|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.cryo+omni>=3],fallback-to-rules,fallback-to-rules|after=restart",
    "script_r1_1209|R1|self.active.defId == 1209|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.hydro+omni>=3],fallback-to-rules,fallback-to-rules|after=restart",
    "script_r1_1305|R1|self.active.defId == 1305|payoff:useSkill/burst,cp[self.active.energy>=$self.active.maxEnergy],fallback-to-rules,skip-step; charge:useSkill/elemental_skill,cp[dice.pyro+omni>=1],fallback-to-rules,fallback-to-rules|after=restart",
    "script_r2_cryo_hydro|R2|self.active.defId == 1111|aura:useSkill/elemental_skill,cp[self.active.defId==1111&dice.cryo+omni>=3],fallback-to-rules,fallback-to-rules; swap:switchActive#1209,cp[self.active.defId!=1209],next-step,skip-step; cash:useSkill/elemental_skill[frozen],cp[opponent.active.aura==cryo&self.active.defId==1209],fallback-to-rules,fallback-to-rules",
    "script_r2_cryo_pyro|R2|self.active.defId == 1111|aura:useSkill/elemental_skill,cp[self.active.defId==1111&dice.cryo+omni>=3],fallback-to-rules,fallback-to-rules; swap:switchActive#1305,cp[self.active.defId!=1305],next-step,skip-step; cash:useSkill/elemental_skill[melt],cp[opponent.active.aura==cryo&self.active.defId==1305],fallback-to-rules,fallback-to-rules",
    "script_r2_hydro_pyro|R2|self.active.defId == 1209|aura:useSkill/elemental_skill,cp[self.active.defId==1209&dice.hydro+omni>=3],fallback-to-rules,fallback-to-rules; swap:switchActive#1305,cp[self.active.defId!=1305],next-step,skip-step; cash:useSkill/elemental_skill[vaporize],cp[opponent.active.aura==hydro&self.active.defId==1305],fallback-to-rules,fallback-to-rules",
  ],
}

const PROBE_DECKS = [
  { label: "d0", code: "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA", note: "qm/d0 的入口自锁就发生在这副牌上" },
  { label: "d1", code: "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA", note: "探针里唯一跑出全谱系事件（含 exhausted）的树所在牌组" },
  { label: "d7", code: "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA", note: "ds/d7 的 checkpoint 空转发生在这副牌上" },
] as const

describe("P3 ① 真实三副牌（探针 d0/d1/d7）：候选快照 + 纪律不变量", () => {
  const table = buildCardFaceTable({ gameVersion: "v6.6.0" })
  for (const deck of PROBE_DECKS) {
    it(`${deck.label}：出候选 + 入口零稀缺 + checkpoint 不堆稀缺 + 步数 ≤4（${deck.note}）`, () => {
      const decoded = DEFAULT_ASSETS_MANAGER.decode(deck.code)
      const skeleton = deriveScriptSkeletons({
        deckCode: deck.code,
        opponent: { kind: "mirror" },
        gameVersion: "v6.6.0",
        table,
        deckCounts: cardCountMapOf(decoded.cards),
        characterDefIds: decoded.characters,
      })
      expect(skeleton.candidates.length).toBeGreaterThanOrEqual(1)
      expectReachabilityDiscipline(skeleton)
      // 候选 id 稳定 + basedOnRule 落在封闭集
      for (const c of skeleton.candidates) {
        expect(c.id).toMatch(/^script_r[124]_/)
        expect(["R1", "R2", "R4"]).toContain(c.basedOnRule)
      }
      // 段渲染非空且含标题
      expect(formatScriptSkeletonSection(skeleton).startsWith(SCRIPT_SKELETON_HEADER)).toBe(true)
      // 候选 id 清单逐字钉住（人读清单）
      expect(skeleton.candidates.map((c) => c.id)).toEqual(EXPECTED_CANDIDATE_IDS[deck.label])
      // 逐字段签名逐字钉住（**内联**，不用 vitest 快照：`.gitignore` 的 `_*` 会把
      // `__snapshots__/` 整个忽略掉 ⇒ 快照文件进不了库，CI（缺快照即失败）不可用）
      expect(skeleton.candidates.map(scriptSignatureOf)).toEqual(EXPECTED_SCRIPT_SIGNATURES[deck.label])
    })
  }
})

// ── P3 微迭代：可用性闸的三条分支（元素费 / 无色费 / 同色费）──────────────────
describe("P3 微迭代：可用性闸的分支（dice.<elem>+omni / dice.total / same 近似）", () => {
  it("无色费（普通攻击 1 元素 + 2 void）⇒ dice.total >= 总骰数（并注明元素成分未检查）", () => {
    // 该角色只有 burst + 普通攻击（无元素战技）⇒ 充能腿回落普通攻击
    const table = fakeTable([
      char(1001, 3, 10, [10011, 10012]),
      skill(10011, "normal", "pyro", 2),
      burst(10012, "pyro", 5, 3),
    ])
    const skeleton = deriveScriptSkeletons({ deckCode: "SYNTHVOID", opponent: { kind: "mirror" }, table, deckCounts: new Map(), characterDefIds: [1001] })
    const r1 = skeleton.candidates.find((c) => c.basedOnRule === "R1")!
    expect(r1.steps.map((s) => s.id)).toEqual(["payoff", "charge"])
    expect(r1.steps[1].checkpoint).toEqual([{ field: "dice.total", op: ">=", value: 3 }])
    expect(r1.notes.some((n) => n.includes("dice.total >= 3") && n.includes("NOT checked"))).toBe(true)
  })

  it("同色费（充能费用卡 same N）⇒ 用该角色元素近似 dice.<elem>+omni >= N", () => {
    const table = fakeTable([
      char(1001, 3, 10, [10012]),
      burst(10012, "pyro", 5, 3),
      def({ defId: 9001, kind: "card", costs: [{ element: "same", count: 2 }, { element: "energy", count: 1 }] }),
    ])
    const skeleton = deriveScriptSkeletons({
      deckCode: "SYNTHSAME",
      opponent: { kind: "mirror" },
      table,
      deckCounts: new Map([[9001, 2]]),
      characterDefIds: [1001],
    })
    const r1 = skeleton.candidates.find((c) => c.basedOnRule === "R1")!
    expect(r1.steps[1].then).toEqual({ action_case: "playCard", card_def_id: 9001 })
    expect(r1.steps[1].checkpoint).toEqual([{ field: "dice.pyro+omni", op: ">=", value: 2 }])
    expect(r1.notes.some((n) => n.includes("same-color die/dice approximated"))).toBe(true)
  })

  it("费用全是能量 / 推不出支付元素 ⇒ 不落 checkpoint（可用性交回 then）", () => {
    // 元素战技费用为空（畸形/特殊技能）⇒ 闸推不出 ⇒ charge 步无 checkpoint ⇒ 恒真
    const table = fakeTable([
      char(1001, 3, 10, [10011, 10012]),
      def({ defId: 10011, kind: "skill", skillType: "elemental", damage: [{ type: "pyro", value: 2 }], costs: [] }),
      burst(10012, "pyro", 5, 3),
    ])
    const skeleton = deriveScriptSkeletons({ deckCode: "SYNTHNOGATE", opponent: { kind: "mirror" }, table, deckCounts: new Map(), characterDefIds: [1001] })
    const r1 = skeleton.candidates.find((c) => c.basedOnRule === "R1")!
    expect(r1.steps[1].checkpoint).toBeUndefined()
    expect(r1.steps[1].on_checkpoint_fail).toBeUndefined()
    expect(r1.notes.some((n) => n.includes("no availability gate could be derived"))).toBe(true)
  })
})
