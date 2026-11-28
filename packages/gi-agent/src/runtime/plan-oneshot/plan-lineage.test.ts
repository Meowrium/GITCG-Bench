// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * plan-lineage 测试：谱系双字段口径 + **跨代链的实际构造**（ANALYSIS D10 修复的验收面）。
 *
 * 覆盖：
 * - `planLineageOf` 的四种判定（首代 / 单轮直接修订 / 多轮中间树 / 零内容修订 + legacy 自指归一）；
 * - `applyPlanLineage` 对模型自带谱系键的清除；
 * - `applyReflectLineage` 保持「planId 只由内容决定」；
 * - **真实构造** A（r0）→ B → C → D（r1）→ E（r2）：用真实的 `applyPlanPatch`（portfolio 重载）
 *   与真实的 `applyReflectLineage`（reflect finalize 的同一入口）走完整链条，断言
 *   `D.parentPlanId = A（已落盘）` 而不是 C（无文件的中间树），`D.derivedFromPlanId = C`，
 *   且沿 parentPlanId 能走完 r2 → r1 → r0 → null（无环）。
 */

import { describe, expect, it } from "vitest"
import type { GamePlanV1 } from "./game-plan-v1.js"
import { computePlanId, normalizePlanNumericFields } from "./validate.js"
import { applyPlanPatch } from "./plan-patch.js"
import { applyFirstGenerationLineage, applyPlanLineage, applyReflectLineage, planLineageOf } from "./plan-lineage.js"

/** 最小合法树（内容寻址/合并只看结构，不需要过 validate） */
function tree(overrides: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "placeholder0",
    parentPlanId: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      { priority: 5, when: [{ field: "dice.pyro+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "r5" },
      { priority: 9, when: [], then: { action_case: "declareEnd" }, reason: "r9" },
    ],
    fallback: { policy: "conservative" },
    ...overrides,
  }
}

/** 首代已发布的单树（planId = 内容寻址值） */
function published(first: boolean): GamePlanV1 {
  const p = tree()
  p.planId = computePlanId(p)
  p.parentPlanId = first ? null : "ffffffffffff"
  return p
}

const revise5 = (whenValue: number) => ({
  ops: [{
    op: "revise" as const,
    ruleRef: "general:global:5",
    when: [{ field: "dice.pyro+omni" as const, op: ">=" as const, value: whenValue }],
    reason: `tune ${whenValue}`,
  }],
})

describe("planLineageOf：两字段的四种判定", () => {
  it("首代起草（无上代）⇒ parentPlanId = null 且无 derivedFromPlanId", () => {
    expect(planLineageOf({ publishedPlan: null }, "abc123456789")).toEqual({ parentPlanId: null })
  })

  it("单轮直接修订（工作树就是上代文件）⇒ 只写 parentPlanId", () => {
    const base = published(true)
    expect(planLineageOf({ publishedPlan: base, workingTreePlanId: base.planId }, "next00000001"))
      .toEqual({ parentPlanId: base.planId })
    // 工作树省略等价于「就是上代」
    expect(planLineageOf({ publishedPlan: base }, "next00000001")).toEqual({ parentPlanId: base.planId })
  })

  it("多轮修订（直接工作树是无文件的中间树）⇒ parent = 上代 + derivedFrom = 中间树", () => {
    const base = published(true)
    expect(planLineageOf({ publishedPlan: base, workingTreePlanId: "intermediate" }, "next00000001"))
      .toEqual({ parentPlanId: base.planId, derivedFromPlanId: "intermediate" })
  })

  it("直接工作树与最终树同 planId（route_switch 后未再 patch）⇒ derivedFrom 不自指", () => {
    const base = published(true)
    expect(planLineageOf({ publishedPlan: base, workingTreePlanId: "next00000001" }, "next00000001"))
      .toEqual({ parentPlanId: base.planId })
  })

  it("零内容修订（planId 与上代相同）⇒ 继承上代谱系，不制造自指父链", () => {
    const base = published(true)
    base.parentPlanId = "gen0parent00"
    base.derivedFromPlanId = "gen0working0"
    expect(planLineageOf({ publishedPlan: base, workingTreePlanId: "intermediate" }, base.planId))
      .toEqual({ parentPlanId: "gen0parent00", derivedFromPlanId: "gen0working0" })
  })

  it("legacy 自指（旧口径遗留 parentPlanId === planId）⇒ 继承时归一为 null", () => {
    const base = published(true)
    base.parentPlanId = base.planId // 旧口径在 reflect 无修订时写出自指
    expect(planLineageOf({ publishedPlan: base }, base.planId)).toEqual({ parentPlanId: null })
  })

  it("legacy 自指的直接来源（derivedFromPlanId === planId）⇒ 不继承", () => {
    const base = published(true)
    base.derivedFromPlanId = base.planId
    expect(planLineageOf({ publishedPlan: base }, base.planId)).toEqual({ parentPlanId: null })
  })
})

describe("applyPlanLineage：写字段 + 清除模型自带的谱系键", () => {
  it("有 derivedFromPlanId ⇒ 两个键都写；无 ⇒ 删除（包括模型抄回来 / 上一轮的旧值）", () => {
    const p = tree({ parentPlanId: "staleParent0", derivedFromPlanId: "bogusDerived" })
    applyPlanLineage(p, { parentPlanId: "published001", derivedFromPlanId: "intermediate" })
    expect(p.parentPlanId).toBe("published001")
    expect(p.derivedFromPlanId).toBe("intermediate")

    applyPlanLineage(p, { parentPlanId: "published002" })
    expect(p.parentPlanId).toBe("published002")
    expect("derivedFromPlanId" in p).toBe(false)
  })
})

describe("applyFirstGenerationLineage：首代清掉模型/合并期写下的谱系", () => {
  it("模型抄回的 parent 与凭空写的 derived 都被清除，planId 不变", () => {
    const p = tree({ parentPlanId: "modelCopied00", derivedFromPlanId: "bogusDerived" })
    const before = computePlanId(p)
    applyFirstGenerationLineage(p)
    expect(p.parentPlanId).toBeNull()
    expect("derivedFromPlanId" in p).toBe(false)
    expect(computePlanId(p)).toBe(before)
  })
  it("缺键/null 都是确定的首代结果（重复调用幂等）", () => {
    const p = tree()
    applyFirstGenerationLineage(p)
    applyFirstGenerationLineage(p)
    expect(p.parentPlanId).toBeNull()
    expect("derivedFromPlanId" in p).toBe(false)
  })
})

describe("applyReflectLineage：planId 只由内容决定", () => {
  it("同内容不同谱系 ⇒ planId 相同；谱系字段不改变 planId", () => {
    const a = tree()
    const b = tree()
    applyPlanLineage(a, { parentPlanId: "aaaaaaaaaaaa", derivedFromPlanId: "bbbbbbbbbbbb" })
    applyPlanLineage(b, { parentPlanId: null })
    expect(computePlanId(a)).toBe(computePlanId(b))
    // 内容变化 ⇒ planId 变化（谱系不是唯一被剔除的东西）
    const c = tree({ rules: [{ priority: 5, when: [], then: { action_case: "declareEnd" }, reason: "changed" }] })
    expect(computePlanId(c)).not.toBe(computePlanId(a))
  })

  it("applyReflectLineage 写出的 planId 恒等于内容寻址值，且谱系按锚点落位", () => {
    const base = published(true)
    const next = tree({ rules: [...tree().rules] }) // 先给一点内容差异
    next.rules[0].when = [{ field: "dice.pyro+omni", op: ">=", value: 4 }]
    applyReflectLineage(next, { publishedPlan: base, workingTreePlanId: "intermediate" })
    expect(next.planId).toBe(computePlanId(next))
    expect(next.parentPlanId).toBe(base.planId)
    expect(next.derivedFromPlanId).toBe("intermediate")
  })

  it("applyReflectLineage 在最终树等于直接工作树时省略 derivedFrom，而非写成自身 planId", () => {
    const base = published(true)
    const next = tree({ rules: [...tree().rules] })
    next.rules[0].when = [{ field: "dice.pyro+omni", op: ">=", value: 4 }]
    const workingTreePlanId = computePlanId(next)
    applyReflectLineage(next, { publishedPlan: base, workingTreePlanId })
    expect(next.planId).toBe(workingTreePlanId)
    expect(next.parentPlanId).toBe(base.planId)
    expect(next.derivedFromPlanId).toBeUndefined()
  })
})

describe("跨代链实际构造（A r0 → B 中间树 → C=r1 落盘 → E r2；另有独立三轮 patch 用例）", () => {
  /** 三轮 reflect 收尾的真实构造：patch 合并（plan-patch）+ 谱系收尾（reflect 的同一入口） */
  const reflectPatch = (
    target: { general: GamePlanV1; singles: Array<{ label: string; plan: GamePlanV1 }> },
    ops: ReturnType<typeof revise5>["ops"],
    publishedGeneral: GamePlanV1,
    touched: { workingGeneral: GamePlanV1 },
  ): GamePlanV1 => {
    const applied = applyPlanPatch(target, { ops })
    if (!applied.ok) throw new Error(applied.errors.join("; "))
    // plan-patch 只合并内容、不写谱系（输入树自带的旧值原样携带，不参与本模块语义）；
    // reflect 收尾按「上一代已发布计划 + 直接工作树」覆盖写。这里模拟 finalizeMerged 收尾腿。
    const g = applied.portfolio.general
    return applyReflectLineage(g, { publishedPlan: publishedGeneral, workingTreePlanId: touched.workingGeneral.planId })
  }

  it("r1（=C）的 parentPlanId 恒指已落盘的 A（不是无文件的中间树），derivedFromPlanId 才是直接前驱 B", () => {
    // A = r0 已发布 general 层（有文件）；S = r0 已发布 single 层（本 run 未触及）
    const A = published(true)
    const S = published(true)
    const target0 = { general: A, singles: [{ label: "hongniu", plan: S }] }
    const AplanId = A.planId

    // ── 第 1 条 patch：B = A + op1（合并期 derivedFrom = A，收尾后 parent = A、无 derivedFrom）
    const B = reflectPatch(target0, revise5(5).ops, A, { workingGeneral: A })
    expect(B.planId).not.toBe(AplanId)
    expect(B.derivedFromPlanId).toBeUndefined()
    expect(B.parentPlanId).toBe(AplanId)
    expect(B.planId).toBe(computePlanId(B))
    // A 未被就地改写（不可变性）
    expect(A.planId).toBe(AplanId)
    expect(A.parentPlanId).toBeNull()

    // ── 第 2 条 patch：C = B + op2（合并期 derivedFrom = B；收尾 parent 仍 = A，derivedFrom = B）
    const C = reflectPatch(
      { general: B, singles: [{ label: "hongniu", plan: S }] },
      revise5(2).ops,
      A,
      { workingGeneral: B },
    )
    expect(C.planId).not.toBe(B.planId)
    expect(C.parentPlanId).toBe(AplanId) // ← D10 的核心断言：旧口径这里是 B.planId（无文件）
    expect(C.derivedFromPlanId).toBe(B.planId)
    expect(C.planId).toBe(computePlanId(C))

    // ── 未触及的 Single：原样（本 run 不重算/不写谱系）
    const appliedUntouched = applyPlanPatch({ general: A, singles: [{ label: "hongniu", plan: S }] }, {
      ops: revise5(4).ops,
    })
    expect(appliedUntouched.ok).toBe(true)
    if (!appliedUntouched.ok) return
    expect(appliedUntouched.touchedLayers).toEqual(["general"])
    expect(appliedUntouched.portfolio.singles[0].plan.planId).toBe(S.planId)
    expect(appliedUntouched.portfolio.singles[0].plan.parentPlanId).toBe(S.parentPlanId)
    expect("derivedFromPlanId" in appliedUntouched.portfolio.singles[0].plan).toBe(false)

    // ── r1 落盘 = C（文件承载）。下一代 reflect 以它为「上一代已发布计划」
    const D = C
    // 第 3 条 patch（跨代）：E = D + op3 ⇒ parent = D.planId（r1 落盘 id），单轮 ⇒ 无 derivedFrom
    const E = reflectPatch(
      { general: D, singles: [{ label: "hongniu", plan: S }] },
      revise5(1).ops,
      D,
      { workingGeneral: D },
    )
    expect(E.parentPlanId).toBe(D.planId)
    expect(E.derivedFromPlanId).toBeUndefined()

    // ── 链走查：E → D（r1 文件）→ A（r0 文件）→ null；adorned 的中间树 B 只在 derivedFrom
    const walk: GamePlanV1[] = [E]
    let node: GamePlanV1 | undefined = D
    while (node !== undefined) {
      walk.push(node)
      const next: GamePlanV1 | undefined = node.parentPlanId === null ? undefined
        : [E, D, C, B, A].find((x) => x.planId === node!.parentPlanId)
      node = next
    }
    expect(walk.map((w) => w.planId)).toEqual([E.planId, D.planId, AplanId])
    expect(walk.every((w) => w.parentPlanId !== w.planId)).toBe(true)
    // E 的直接来源 D 与 C 的一致（C = D）；B 无文件，只作为 D.derivedFromPlanId 出现
    expect(D.derivedFromPlanId).toBe(B.planId)
  })

  it("三轮 patch 的每一跳只记直接前一棵树：D.derivedFromPlanId = C（不是最早的 B），parent 恒指 A", () => {
    const A = published(true)
    const AplanId = A.planId
    const S = published(true)
    let working = A
    const intermediates: GamePlanV1[] = []
    for (const next of [4, 3, 2]) {
      const tree = reflectPatch(
        { general: working, singles: [{ label: "hongniu", plan: S }] },
        revise5(next).ops,
        A,
        { workingGeneral: working },
      )
      expect(tree.parentPlanId).toBe(AplanId)
      expect(tree.planId).toBe(computePlanId(tree))
      if (working.planId === AplanId) expect(tree.derivedFromPlanId).toBeUndefined()
      else expect(tree.derivedFromPlanId).toBe(working.planId)
      intermediates.push(tree)
      working = tree
    }
    const [B, C, D] = intermediates as [GamePlanV1, GamePlanV1, GamePlanV1]
    expect(new Set([B.planId, C.planId, D.planId]).size).toBe(3)
    // 直接来源 = 紧邻的前一棵无文件中间树 C；最早那棵 B 不得被写成 D 的来源。
    expect(D.derivedFromPlanId).toBe(C.planId)
    expect(D.derivedFromPlanId).not.toBe(B.planId)
    expect(B.derivedFromPlanId).toBeUndefined()
    expect(C.derivedFromPlanId).toBe(B.planId)
  })

  it("零内容修订（无实际改动就 final）：继承上代谱系，不产生自指父链", () => {
    const A = published(true)
    // 本 run 先经过一次 patch（中间树 B），随后模型提交了一份与 A 逐内容相同的全量稿
    const B = reflectPatch({ general: A, singles: [] }, revise5(3).ops, A, { workingGeneral: A })
    const finalTree = structuredClone(A)
    applyReflectLineage(finalTree, { publishedPlan: A, workingTreePlanId: B.planId })
    expect(finalTree.planId).toBe(A.planId) // 内容与上代相同 ⇒ 同 planId
    expect(finalTree.parentPlanId).toBeNull() // 继承上代（首代 ⇒ null），不是自己
    expect("derivedFromPlanId" in finalTree).toBe(false)
  })
})

// ── P1-7：原子提交（整包）走同一份谱系入口 ──────────────────────────────────

describe("P1-7 原子整包提交的谱系（parentPlanId=被替换计划 / derivedFromPlanId=合并前工作树）", () => {
  /** 整包提交的 op 组：opening + 规则 + 顶段（与复合候选的最小形状同源） */
  const packageOps = () => ({
    ops: [
      { op: "revise_opening" as const, section: "chooseActive" as const, entries: [{ characterDefId: 1306, reason: "cand" }], reason: "package opening" },
      { op: "revise" as const, ruleRef: "global:5", when: [{ field: "dice.pyro+omni" as const, op: ">=" as const, value: 2 }], reason: "package rule" },
      { op: "set_fallback" as const, policy: "declare_end" as const, reason: "package fallback" },
    ],
  })

  it("首改即整包：parentPlanId = 被替换计划；合并前工作树就是它 ⇒ derivedFrom 省略；planId = 合并后内容", () => {
    const base = published(true)
    const applied = applyPlanPatch(base, packageOps())
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const expectedPlanId = computePlanId(normalizePlanNumericFields(structuredClone(applied.plan)))
    // reflect finalize 的顺序：normalize → applyReflectLineage（同一份入口）
    const final = applyReflectLineage(normalizePlanNumericFields(structuredClone(applied.plan)), {
      publishedPlan: base,
      workingTreePlanId: base.planId,
    })
    expect(final.planId).toBe(expectedPlanId)
    expect(final.parentPlanId).toBe(base.planId)
    // 合并前工作树与被替换计划是同一棵 ⇒ 不写 derivedFromPlanId（避免自指链）
    expect(final.derivedFromPlanId).toBeUndefined()
  })

  it("先有局部 patch 的中间树（无文件）再整包提交：parent 仍指上代已发布计划，derived = 中间工作树", () => {
    const base = published(true)
    const first = applyPlanPatch(base, { ops: [{ op: "revise", ruleRef: "global:5", when: [{ field: "dice.pyro+omni", op: ">=", value: 3 }], reason: "tune 3" }] })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const workingTree = applyReflectLineage(normalizePlanNumericFields(structuredClone(first.plan)), {
      publishedPlan: base,
      workingTreePlanId: base.planId,
    })
    const second = applyPlanPatch(workingTree, packageOps())
    expect(second.ok).toBe(true)
    if (!second.ok) return
    const expectedPlanId = computePlanId(normalizePlanNumericFields(structuredClone(second.plan)))
    const final = applyReflectLineage(normalizePlanNumericFields(structuredClone(second.plan)), {
      publishedPlan: base,
      workingTreePlanId: workingTree.planId,
    })
    expect(final.planId).toBe(expectedPlanId)
    expect(final.parentPlanId).toBe(base.planId)
    expect(final.derivedFromPlanId).toBe(workingTree.planId)
    expect(final.derivedFromPlanId).not.toBe(final.planId)
  })
})
