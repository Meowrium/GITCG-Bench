// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L3 链层**纯函数**单测：声明装载（三源 / skipped 不静默丢 / declaration_mix 记账）、
 * milestone 谓词形态校核、锚点查找（有序 / 缺失 / 跨轮 / 乱序 ⇒ 不猜）、π 数学
 * （add-α 边界 / log P / 瓶颈步 / 一致性 gap）、报告渲染（六列行 + n/a 不印数 + 护栏）。
 *
 * 引擎侧（决策点抽取 / 反事实 rollout）不在此单测范围。
 */

import { describe, expect, it } from "vitest"

import type { GameData, GameState } from "@gi-tcg/core"
import type { PbViewState } from "../../runtime/plan-oneshot/fields.js"
import {
  bottleneckStep,
  chainConsistencyGap,
  chainInputsOfComboLines,
  chainInputsOfManual,
  ciHalfWidth,
  consistencyGapExceeds,
  findChainAnchors,
  formatChainAttributionReport,
  logPChain,
  logPi,
  naShare,
  parseChainDeclarations,
  parseManualChainsFile,
  piCiTooWide,
  resolveResumeEntry,
  smoothPi,
  validateMilestoneWhen,
  type ChainAnchorDeps,
  type ChainDeclarationInput,
  type ChainDiagnosticsV1,
  type ChainSkip,
  type ChainStepSkip,
} from "./chain-attribution.js"
import type { ChainAttributionV1 } from "./types.js"
import type { ReplayEntry } from "./window-slices.js"

// ── fake 局面：字段用顶层 `round`（resolvePlanField 的白名单字段），
//    故 fake expose 只需给出 roundNumber + 两侧 player 占位。

interface FakeState {
  roundNumber: number
}

function fakeEntry(roundNumber: number, canResume: boolean): ReplayEntry {
  return {
    state: { roundNumber } as unknown as GameState,
    canResume,
  }
}

const fakeDeps: ChainAnchorDeps = {
  expose: (_side, state) =>
    ({ roundNumber: (state as unknown as FakeState).roundNumber, player: [{}, {}] }) as unknown as PbViewState,
  gameData: {} as GameData,
}

const roundAtLeast = (n: number) => [{ field: "round", op: ">=", value: n }]

function chainOf(steps: Array<{ at: number; at0?: "before" | "after" }>, extra: Partial<ChainDeclarationInput> = {}): ChainDeclarationInput {
  return {
    chain_id: "c:test",
    label: "test",
    declared_by: "manual",
    declared_by_source: "manual",
    steps: steps.map((s, i) => ({
      step_index: i,
      action: "useSkill",
      card_def_id: null,
      skill_def_id: 1000 + i,
      milestone: { when: roundAtLeast(s.at) as never, ...(s.at0 ? { at: s.at0 } : {}) },
    })),
    completionWindow: 2,
    ...extra,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 谓词校核
// ─────────────────────────────────────────────────────────────────────────────

describe("validateMilestoneWhen（谓词形态机械校核）", () => {
  it("拒收非数组；空数组 = 合法显式占位（W3.4-c 案②）", () => {
    expect(validateMilestoneWhen(undefined)).toEqual({ ok: false, reason: "milestone.when 必须是数组" })
    // 空数组不再是畸形项：语义 = 该步无里程碑（装载期按缺谓词步处理）
    expect(validateMilestoneWhen([])).toEqual({ ok: true, when: [], placeholder: true })
    expect(validateMilestoneWhen(null)).toEqual({ ok: false, reason: "milestone.when 必须是数组" })
    expect(validateMilestoneWhen("x")).toEqual({ ok: false, reason: "milestone.when 必须是数组" })
  })

  it("拒收非法 op / value 类型 / 缺 field", () => {
    const bad = validateMilestoneWhen([{ field: "round", op: "≈", value: 1 }])
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.reason).toContain("op 非法")
    const badValue = validateMilestoneWhen([{ field: "round", op: ">=", value: null }])
    expect(badValue.ok).toBe(false)
    const noField = validateMilestoneWhen([{ op: ">=", value: 1 }])
    expect(noField.ok).toBe(false)
  })

  it("接受 anyOf 析取组（组内逐项同校核；组内空数组仍拒收）", () => {
    const ok = validateMilestoneWhen([{ anyOf: [{ field: "round", op: ">=", value: 2 }, { field: "round", op: "<=", value: 9 }] }])
    expect(ok.ok).toBe(true)
    const bad = validateMilestoneWhen([{ anyOf: [] }])
    expect(bad.ok).toBe(false)
    const nested = validateMilestoneWhen([{ anyOf: [{ anyOf: [] }] }])
    expect(nested.ok).toBe(false)
  })

  it("合法谓词原样返回（保结构、不补键；placeholder=false）", () => {
    const when = [{ field: "self.characters.1306.energy", op: ">=", value: 1 }]
    const result = validateMilestoneWhen(when)
    expect(result).toEqual({ ok: true, when, placeholder: false })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. 声明装载（三源 / skipped / declaration_mix）
// ─────────────────────────────────────────────────────────────────────────────

describe("chainInputsOfComboLines（P-A 扩展后的 comboLines）", () => {
  const line = {
    index: 2,
    name: "烤鸡→蹦蹦炸弹",
    steps: [
      { action: "playCard", cardDefId: 333011, skillDefId: null, milestone: { when: roundAtLeast(1), at: "after" } },
      { action: "useSkill", cardDefId: null, skillDefId: 13062, milestone: { when: roundAtLeast(2) } },
    ],
    completeWhen: roundAtLeast(2),
    completionWindow: 4,
  }

  it("装载成统一输入（chain_id/步字段/completionWindow）", () => {
    const { chains, skipped } = chainInputsOfComboLines([line])
    expect(skipped).toEqual([])
    expect(chains).toHaveLength(1)
    expect(chains[0]!.chain_id).toBe("combo:2:烤鸡→蹦蹦炸弹")
    expect(chains[0]!.declared_by).toBe("comboLine")
    expect(chains[0]!.completionWindow).toBe(4)
    expect(chains[0]!.steps[0]).toMatchObject({ card_def_id: 333011, skill_def_id: null, action: "playCard" })
    expect(chains[0]!.steps[0]!.milestone!.at).toBe("after")
    expect(chains[0]!.steps[1]!.milestone!.at).toBeUndefined()
    expect(chains[0]!.completeWhen).toEqual(roundAtLeast(2))
  })

  it("缺 steps[] / 畸形谓词 / completeWhen 非法 ⇒ 整链 skipped（不静默丢）", () => {
    const noSteps = chainInputsOfComboLines([{ index: 0, name: "空" }])
    expect(noSteps.chains).toEqual([])
    expect(noSteps.skipped[0]!.reason).toContain("无 steps[]")
    const badPredicate = chainInputsOfComboLines([
      { index: 2, name: "坏谓词", steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: [{ field: "round", op: "≈", value: 1 }] } }] },
    ])
    expect(badPredicate.chains).toEqual([])
    expect(badPredicate.skipped[0]!.reason).toContain("op 非法")
    const badComplete = chainInputsOfComboLines([
      { index: 3, name: "坏 completeWhen", steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: roundAtLeast(1) } }], completeWhen: "x" },
    ])
    expect(badComplete.skipped[0]!.reason).toContain("completeWhen 非法")
  })

  // ── W3.4-c 案②：per-step 宽容（装载成功 ≠ 全步锚到）─────────────────────────

  it("链内全部步均无 milestone ⇒ 仍整链 skip（理由照写）", () => {
    const legacy = chainInputsOfComboLines([
      { index: 1, name: "旧旁档", steps: [{ action: "useSkill", skillDefId: 1 }, { action: "playCard", cardDefId: 2 }] },
    ])
    expect(legacy.chains).toEqual([])
    expect(legacy.skipped).toHaveLength(1)
    expect(legacy.skipped[0]!.reason).toContain("全部 2 步均无 milestone")
    expect(legacy.skipped[0]!.reason).toContain("不猜")
    expect(legacy.skipped_steps).toEqual([])
  })

  it("部分谓词链装载成功：2/3（末步缺谓词）不牵连全链，步进 skipped_steps", () => {
    const { chains, skipped, skipped_steps } = chainInputsOfComboLines([
      {
        index: 0,
        name: "LLM 部分谓词链",
        steps: [
          { action: "useSkill", skillDefId: 13032, milestone: { when: roundAtLeast(1), at: "after" } },
          { action: "useSkill", skillDefId: 13033, milestone: { when: roundAtLeast(2) } },
          { action: "playCard", cardDefId: 213031 },
        ],
      },
    ])
    expect(skipped).toEqual([])
    expect(chains).toHaveLength(1)
    expect(chains[0]!.steps).toHaveLength(3)
    expect(chains[0]!.steps[0]!.milestone!.when).toEqual(roundAtLeast(1))
    expect(chains[0]!.steps[1]!.milestone!.when).toEqual(roundAtLeast(2))
    // 缺谓词步仍进链（身份保留），但没有 milestone
    expect(chains[0]!.steps[2]).toMatchObject({ card_def_id: 213031, skill_def_id: null, action: "playCard" })
    expect(chains[0]!.steps[2]!.milestone).toBeUndefined()
    expect(skipped_steps).toEqual([
      { chain_id: "combo:0:LLM 部分谓词链", step_index: 2, reason: "milestone_not_declared" },
    ])
  })

  it("部分谓词链装载成功：1/3（只有首步有谓词）", () => {
    const { chains, skipped_steps } = chainInputsOfComboLines([
      {
        index: 1,
        name: "单谓词链",
        steps: [
          { action: "useSkill", skillDefId: 14032, milestone: { when: roundAtLeast(1) } },
          { action: "playCard", cardDefId: 332006 },
          { action: "useSkill", skillDefId: 13062 },
        ],
      },
    ])
    expect(chains).toHaveLength(1)
    expect(chains[0]!.steps.filter((s) => s.milestone !== undefined)).toHaveLength(1)
    expect(skipped_steps.map((s) => s.step_index)).toEqual([1, 2])
    expect(skipped_steps.every((s) => s.reason === "milestone_not_declared")).toBe(true)
  })

  it("缺谓词步在链中间 ⇒ 该步进 skipped_steps，后续步仍进链（锚定由消费端串联关前缀）", () => {
    const { chains, skipped_steps } = chainInputsOfComboLines([
      {
        index: 2,
        name: "中间缺口",
        steps: [
          { action: "useSkill", skillDefId: 1, milestone: { when: roundAtLeast(1) } },
          { action: "useSkill", skillDefId: 2 },
          { action: "useSkill", skillDefId: 3, milestone: { when: roundAtLeast(3) } },
        ],
      },
    ])
    expect(chains[0]!.steps).toHaveLength(3)
    expect(chains[0]!.steps[2]!.milestone!.when).toEqual(roundAtLeast(3))
    expect(skipped_steps).toEqual([{ chain_id: "combo:2:中间缺口", step_index: 1, reason: "milestone_not_declared" }])
  })

  it("空谓词占位（when: []）= 合法显式占位 ⇒ 载入但按缺谓词步处理（reason 区分）", () => {
    const { chains, skipped, skipped_steps } = chainInputsOfComboLines([
      {
        index: 3,
        name: "占位链",
        steps: [
          { action: "useSkill", skillDefId: 13032, milestone: { when: roundAtLeast(1) } },
          { action: "playCard", cardDefId: 213031, milestone: { when: [], at: "after" } },
        ],
      },
    ])
    expect(skipped).toEqual([])
    expect(chains).toHaveLength(1)
    // 空占位不落成「恒真谓词」：该步 milestone 被归一为缺谓词
    expect(chains[0]!.steps[1]!.milestone).toBeUndefined()
    expect(skipped_steps).toEqual([
      { chain_id: "combo:3:占位链", step_index: 1, reason: "milestone_placeholder_empty" },
    ])
  })

  it("全为占位（无任何非空谓词）仍算「声明了 milestone」⇒ 装载（与全缺声明的旧旁档分列）", () => {
    const { chains, skipped, skipped_steps } = chainInputsOfComboLines([
      { index: 4, name: "全占位", steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: [] } }] },
    ])
    expect(skipped).toEqual([])
    expect(chains).toHaveLength(1)
    expect(skipped_steps[0]!.reason).toBe("milestone_placeholder_empty")
  })

  it("comboLine 源不写作者 ⇒ declared_by_source 恒 null（不猜作者）", () => {
    const { chains } = chainInputsOfComboLines([
      { index: 0, name: "x", steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: roundAtLeast(1) } }] },
    ])
    expect(chains[0]!.declared_by).toBe("comboLine")
    expect(chains[0]!.declared_by_source).toBeNull()
  })

  it("completeWhen 空占位 = 显式「无链级完成谓词」⇒ 不落键（不拒收、也不当恒真）", () => {
    const { chains, skipped } = chainInputsOfComboLines([
      {
        index: 0,
        name: "空 completeWhen",
        steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: roundAtLeast(1) } }],
        completeWhen: [],
      },
    ])
    expect(skipped).toEqual([])
    expect(chains[0]!.completeWhen).toBeUndefined()
  })

  it("completionWindow 缺省 = 2（提案 D4）且标注来源 = default", () => {
    const { chains } = chainInputsOfComboLines([
      { index: 0, name: "x", steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: roundAtLeast(1) } }] },
    ])
    expect(chains[0]!.completionWindow).toBe(2)
    expect(chains[0]!.completionWindowSource).toBe("default")
  })

  it("声明写了 completionWindow ⇒ 来源 = declared（CLI 缺省不覆盖声明）", () => {
    const { chains } = chainInputsOfComboLines(
      [
        {
          index: 0,
          name: "x",
          completionWindow: 4,
          steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: roundAtLeast(1) } }],
        },
      ],
      "comboLine",
      9,
    )
    expect(chains[0]!.completionWindow).toBe(4)
    expect(chains[0]!.completionWindowSource).toBe("declared")
  })

  it("声明未写 ⇒ 取装载缺省（--horizon-rounds 回退）", () => {
    const { chains } = chainInputsOfComboLines(
      [{ index: 0, name: "x", steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: roundAtLeast(1) } }] }],
      "comboLine",
      7,
    )
    expect(chains[0]!.completionWindow).toBe(7)
    expect(chains[0]!.completionWindowSource).toBe("default")
  })
})

describe("manual 链装载（--chains）", () => {
  const manual = {
    chains: [
      {
        chain_id: "smoke-1",
        label: "冒烟链",
        steps: [
          { step_index: 0, action: "playCard", card_def_id: 333011, skill_def_id: null, milestone: { when: roundAtLeast(1) } },
          { step_index: 1, action: "useSkill", card_def_id: null, skill_def_id: 14032, milestone: { when: roundAtLeast(2), at: "before" } },
        ],
        completeWhen: roundAtLeast(2),
      },
    ],
  }

  it("裸数组 / {chains:[…]} 两种形态都收，其它形态抛错", () => {
    expect(parseManualChainsFile(manual.chains)).toHaveLength(1)
    expect(parseManualChainsFile(manual)).toHaveLength(1)
    expect(() => parseManualChainsFile({ comboLines: [] })).toThrow()
  })

  it("装载成统一输入（declared_by=manual；step_index/at 保留）", () => {
    const { chains, skipped } = chainInputsOfManual(parseManualChainsFile(manual))
    expect(skipped).toEqual([])
    expect(chains[0]!.chain_id).toBe("smoke-1")
    expect(chains[0]!.declared_by).toBe("manual")
    expect(chains[0]!.steps.map((s) => s.step_index)).toEqual([0, 1])
    expect(chains[0]!.steps[1]!.milestone!.at).toBe("before")
  })

  it("缺 milestone / 既无 id 也无 action / 无 steps ⇒ skipped（逐条给理由）", () => {
    const { skipped } = chainInputsOfManual([
      { chain_id: "a", steps: [{ action: "useSkill", skill_def_id: 1 }] },
      { chain_id: "b", steps: [{ milestone: { when: roundAtLeast(1) } }] },
      { chain_id: "c" },
    ])
    expect(skipped).toHaveLength(3)
    expect(skipped[0]!.reason).toContain("均无 milestone")
    expect(skipped[1]!.reason).toContain("既无 skill_def_id")
    expect(skipped[2]!.reason).toContain("无 steps[]")
  })

  // ── W3.4-c 案②：manual 装载同口径（per-step 宽容 + provenance 透传）──────────

  it("部分谓词链（2/3，末步缺谓词）⇒ 装载 + 步级诊断（不牵连全链）", () => {
    const { chains, skipped, skipped_steps } = chainInputsOfManual([
      {
        chain_id: "w335-llm-c0",
        label: "班尼特速开鼓舞领域",
        declared_by: "llm",
        steps: [
          { step_index: 0, action: "useSkill", skill_def_id: 13032, milestone: { when: roundAtLeast(1), at: "after" } },
          { step_index: 1, action: "useSkill", skill_def_id: 13032, milestone: { when: roundAtLeast(2), at: "after" } },
          { step_index: 2, action: "playCard", card_def_id: 213031 },
        ],
      },
    ])
    expect(skipped).toEqual([])
    expect(chains).toHaveLength(1)
    expect(chains[0]!.steps).toHaveLength(3)
    expect(chains[0]!.steps[2]!.milestone).toBeUndefined()
    expect(skipped_steps).toEqual([{ chain_id: "w335-llm-c0", step_index: 2, reason: "milestone_not_declared" }])
  })

  it("declared_by 三态透传：llm / manual / 缺省（缺省 = manual，旧文件行为不变）", () => {
    const { chains, skipped } = chainInputsOfManual([
      { chain_id: "llm", declared_by: "llm", steps: [{ action: "useSkill", skill_def_id: 1, milestone: { when: roundAtLeast(1) } }] },
      { chain_id: "manual", declared_by: "manual", steps: [{ action: "useSkill", skill_def_id: 2, milestone: { when: roundAtLeast(1) } }] },
      { chain_id: "default", steps: [{ action: "useSkill", skill_def_id: 3, milestone: { when: roundAtLeast(1) } }] },
    ])
    expect(skipped).toEqual([])
    expect(chains.map((c) => c.declared_by_source)).toEqual(["llm", "manual", "manual"])
    // 装载口 declared_by 恒为契约值（types.ts 零改动：契约词表无 llm）
    expect(chains.every((c) => c.declared_by === "manual")).toBe(true)
  })

  it("declared_by 非法值 ⇒ 整链 skipped（不静默降级）", () => {
    const { chains, skipped } = chainInputsOfManual([
      { chain_id: "bad", declared_by: "gpt", steps: [{ action: "useSkill", skill_def_id: 1, milestone: { when: roundAtLeast(1) } }] },
    ])
    expect(chains).toEqual([])
    expect(skipped).toHaveLength(1)
    expect(skipped[0]!.reason).toContain("declared_by 非法")
    expect(skipped[0]!.reason).toContain("manual/llm")
  })

  it("空谓词占位在 manual 侧同口径（reason=milestone_placeholder_empty）", () => {
    const { chains, skipped_steps } = chainInputsOfManual([
      {
        chain_id: "ph",
        steps: [
          { step_index: 0, action: "useSkill", skill_def_id: 1, milestone: { when: roundAtLeast(1) } },
          { step_index: 1, action: "playCard", card_def_id: 2, milestone: { when: [], at: "after" } },
        ],
      },
    ])
    expect(chains).toHaveLength(1)
    expect(chains[0]!.steps[1]!.milestone).toBeUndefined()
    expect(skipped_steps).toEqual([{ chain_id: "ph", step_index: 1, reason: "milestone_placeholder_empty" }])
  })

  it("全部步缺谓词 ⇒ 仍整链 skip（manual 侧）；step_index 显式值进步级诊断", () => {
    const allMissing = chainInputsOfManual([{ chain_id: "m", steps: [{ action: "useSkill", skill_def_id: 1 }] }])
    expect(allMissing.chains).toEqual([])
    expect(allMissing.skipped[0]!.reason).toContain("均无 milestone")
    const explicitIndex = chainInputsOfManual([
      {
        chain_id: "idx",
        steps: [
          { step_index: 7, action: "useSkill", skill_def_id: 1, milestone: { when: roundAtLeast(1) } },
          { step_index: 9, action: "playCard", card_def_id: 2 },
        ],
      },
    ])
    expect(explicitIndex.skipped_steps).toEqual([{ chain_id: "idx", step_index: 9, reason: "milestone_not_declared" }])
  })
})

describe("parseChainDeclarations（统一装载 + declaration_mix 记账）", () => {
  const comboLines = [
    { index: 0, name: "LLM 链", steps: [{ action: "useSkill", skillDefId: 1, milestone: { when: roundAtLeast(1) } }] },
    { index: 1, name: "旧链无里程碑", steps: [{ action: "useSkill", skillDefId: 2 }] },
  ]
  const manualRaw = {
    chains: [
      {
        chain_id: "m1",
        label: "手工链",
        steps: [
          { action: "useSkill", skill_def_id: 3, card_def_id: null, milestone: { when: roundAtLeast(1) } },
          { action: "useSkill", skill_def_id: 4, card_def_id: null, milestone: { when: roundAtLeast(2) } },
        ],
      },
    ],
  }

  it("三源分账（comboLine / manual / intent_mesh 占位）+ skipped 计数", () => {
    const parsed = parseChainDeclarations({ comboLines, manualRaw, intentMeshChains: 3 })
    expect(parsed.chains).toHaveLength(2)
    expect(parsed.declaration_mix).toMatchObject({
      combo_line_chains: 1,
      combo_line_steps: 1,
      manual_chains: 1,
      manual_steps: 2,
      intent_mesh_chains: 3,
      skipped: 1,
    })
    expect(parsed.skipped[0]!.source).toBe("comboLine")
  })

  it("skipped 一律进 warnings（不静默丢）+ intent_mesh 占位显式 warning", () => {
    const parsed = parseChainDeclarations({ comboLines, manualRaw, intentMeshChains: 3 })
    expect(parsed.warnings.some((w) => w.includes("旧链无里程碑"))).toBe(true)
    expect(parsed.warnings.some((w) => w.includes("intent_mesh"))).toBe(true)
  })

  it("不给 manualRaw ⇒ 只有 comboLine 源（manual 计 0，不伪造）", () => {
    const parsed = parseChainDeclarations({ comboLines })
    expect(parsed.declaration_mix.manual_chains).toBe(0)
    expect(parsed.chains).toHaveLength(1)
  })

  it("defaultCompletionWindow 贯通两源（comboLine 与 manual 同步回退）", () => {
    const parsed = parseChainDeclarations({ comboLines, manualRaw, defaultCompletionWindow: 5 })
    expect(parsed.chains.map((c) => c.completionWindow)).toEqual([5, 5])
    expect(parsed.chains.every((c) => c.completionWindowSource === "default")).toBe(true)
  })

  // ── W3.4-c 案② 增量键：chains_with_partial_milestones / 分源计数 / skipped_steps ──

  const partialComboLines = [
    {
      index: 0,
      name: "LLM 部分链",
      steps: [
        { action: "useSkill", skillDefId: 13032, milestone: { when: roundAtLeast(1) } },
        { action: "playCard", cardDefId: 213031 },
      ],
    },
    { index: 1, name: "全缺链", steps: [{ action: "useSkill", skillDefId: 2 }] },
  ]

  it("chains_with_partial_milestones = 装载链中 ≥1 步缺谓词的条数（不含整链 skip 者）", () => {
    const parsed = parseChainDeclarations({
      comboLines: partialComboLines,
      manualRaw: {
        chains: [
          {
            chain_id: "full",
            declared_by: "manual",
            steps: [{ action: "useSkill", skill_def_id: 9, milestone: { when: roundAtLeast(1) } }],
          },
        ],
      },
    })
    expect(parsed.declaration_mix.chains_with_partial_milestones).toBe(1)
    expect(parsed.chains.map((c) => c.chain_id)).toEqual(["combo:0:LLM 部分链", "full"])
    expect(parsed.declaration_mix.skipped).toBe(1)
  })

  it("per-declared_by 分源计数（manual / llm；comboLine 未标注两边都不计）", () => {
    const parsed = parseChainDeclarations({
      comboLines: partialComboLines,
      manualRaw: {
        chains: [
          { chain_id: "l1", declared_by: "llm", steps: [{ action: "useSkill", skill_def_id: 1, milestone: { when: roundAtLeast(1) } }] },
          {
            chain_id: "l2",
            declared_by: "llm",
            steps: [
              { action: "useSkill", skill_def_id: 2, milestone: { when: roundAtLeast(1) } },
              { action: "playCard", card_def_id: 3 },
            ],
          },
          { chain_id: "m1", steps: [{ action: "playCard", card_def_id: 4, milestone: { when: roundAtLeast(1) } }] },
        ],
      },
    })
    expect(parsed.declaration_mix.declared_by_llm_chains).toBe(2)
    expect(parsed.declaration_mix.declared_by_llm_steps).toBe(3)
    expect(parsed.declaration_mix.declared_by_manual_chains).toBe(1)
    expect(parsed.declaration_mix.declared_by_manual_steps).toBe(1)
    // 装载链总数 4：comboLine 1（另 1 条全缺谓词被整链 skip）+ manual 3
    expect(parsed.chains).toHaveLength(4)
    expect(parsed.declaration_mix.chains_with_partial_milestones).toBe(2)
  })

  it("skipped_steps 汇总两源 + 每条进步级 warning（「装载成功 ≠ 全步锚到」）", () => {
    const parsed = parseChainDeclarations({
      comboLines: partialComboLines,
      manualRaw: {
        chains: [
          {
            chain_id: "m-partial",
            label: "手工部分链",
            steps: [
              { action: "useSkill", skill_def_id: 5, milestone: { when: roundAtLeast(1) } },
              { action: "playCard", card_def_id: 6 },
            ],
          },
        ],
      },
    })
    expect(parsed.skipped_steps).toEqual([
      { chain_id: "combo:0:LLM 部分链", step_index: 1, reason: "milestone_not_declared" },
      { chain_id: "m-partial", step_index: 1, reason: "milestone_not_declared" },
    ])
    expect(parsed.warnings.filter((w) => w.includes("缺谓词")).length).toBe(2)
    expect(parsed.warnings.some((w) => w.includes("装载成功 ≠ 全步锚到"))).toBe(true)
    expect(parsed.warnings.some((w) => w.includes("全缺链"))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. 锚点查找
// ─────────────────────────────────────────────────────────────────────────────

describe("resolveResumeEntry", () => {
  it("取首个 canResume 条目（≥ from）；无则 null", () => {
    const entries = [fakeEntry(1, false), fakeEntry(1, true), fakeEntry(2, true)]
    expect(resolveResumeEntry(entries, 0)).toBe(1)
    expect(resolveResumeEntry(entries, 2)).toBe(2)
    expect(resolveResumeEntry(entries, 3)).toBeNull()
  })
})

describe("findChainAnchors（milestone 首次成立 + 串联有序）", () => {
  it("按序锚定：milestone_i 成立后才观测 i+1", () => {
    const entries = [fakeEntry(1, true), fakeEntry(2, true), fakeEntry(3, true)]
    const chain = chainOf([{ at: 2 }, { at: 3 }])
    const result = findChainAnchors(entries, chain, 0, fakeDeps)
    expect(result.anchors.map((a) => a.entry_index)).toEqual([1, 2])
    expect(result.anchors.every((a) => a.anchored)).toBe(true)
    expect(result.anchored_prefix).toBe(2)
    expect(result.matched_steps).toBe(2)
  })

  it("里程碑只在锚之前成立（乱序声明）⇒ 不拿它当锚、不猜（anchor_unreached）", () => {
    // round 序列 1,5,2：m1（round>=2）在 #1 首次成立 ⇒ 锚 = #1；
    // m2（round<=1）只在 #0 成立（锚之前）⇒ 锚后没有任何条目满足 m2 ⇒ anchor_unreached。
    const entries = [fakeEntry(1, true), fakeEntry(5, true), fakeEntry(2, true)]
    const chain: ChainDeclarationInput = {
      chain_id: "c:test",
      label: "test",
      declared_by: "manual",
      declared_by_source: "manual",
      completionWindow: 2,
      steps: [
        { step_index: 0, action: "useSkill", card_def_id: null, skill_def_id: 1000, milestone: { when: roundAtLeast(2) as never } },
        { step_index: 1, action: "useSkill", card_def_id: null, skill_def_id: 1001, milestone: { when: [{ field: "round", op: "<=", value: 1 }] as never } },
      ],
    }
    const result = findChainAnchors(entries, chain, 0, fakeDeps)
    expect(result.anchors[0]!.entry_index).toBe(1)
    expect(result.anchors[1]!.anchored).toBe(false)
    expect(result.anchors[1]!.na_reason).toBe("anchor_unreached")
    expect(result.anchored_prefix).toBe(1)
    expect(result.matched_steps).toBe(1)
  })

  it("首锚缺失 ⇒ 该步及之后全部 anchor_unreached（不继续扫描）", () => {
    const entries = [fakeEntry(1, true), fakeEntry(2, true)]
    const chain = chainOf([{ at: 5 }, { at: 2 }])
    const result = findChainAnchors(entries, chain, 0, fakeDeps)
    expect(result.anchors.map((a) => a.anchored)).toEqual([false, false])
    expect(result.anchors.every((a) => a.na_reason === "anchor_unreached")).toBe(true)
    expect(result.anchored_prefix).toBe(0)
  })

  it("语义锚与可续打落点分开记（canResume 前移 ⇒ resume_delta_entries）", () => {
    const entries = [fakeEntry(1, false), fakeEntry(2, false), fakeEntry(2, true), fakeEntry(3, true)]
    const chain = chainOf([{ at: 2 }, { at: 3 }])
    const result = findChainAnchors(entries, chain, 0, fakeDeps)
    expect(result.anchors[0]).toMatchObject({ entry_index: 1, resume_entry_index: 2, resume_delta_entries: 1, anchored: true })
    expect(result.anchors[1]).toMatchObject({ entry_index: 3, resume_entry_index: 3, resume_delta_entries: 0 })
  })

  it("语义锚之后无 canResume ⇒ 记 anchor_unreached + warning 说明机械原因", () => {
    const entries = [fakeEntry(2, false), fakeEntry(2, false)]
    const chain = chainOf([{ at: 2 }])
    const result = findChainAnchors(entries, chain, 0, fakeDeps)
    expect(result.anchors[0]!.anchored).toBe(false)
    expect(result.anchors[0]!.na_reason).toBe("anchor_unreached")
    expect(result.anchors[0]!.entry_index).toBe(0)
    expect(result.warnings.some((w) => w.includes("无 canResume"))).toBe(true)
  })

  it("给 sideDecisionEntryIndices ⇒ 算出链起点 s₀（首锚之前的最后一个本侧决策点）", () => {
    const entries = [fakeEntry(1, true), fakeEntry(1, true), fakeEntry(2, true), fakeEntry(3, true)]
    const chain = chainOf([{ at: 2 }, { at: 3 }])
    const result = findChainAnchors(entries, chain, 0, { ...fakeDeps, sideDecisionEntryIndices: [0, 2] })
    expect(result.start_entry_index).toBe(0)
    const resultNoDecision = findChainAnchors(entries, chain, 0, { ...fakeDeps, sideDecisionEntryIndices: [] })
    expect(resultNoDecision.start_entry_index).toBeNull()
    expect(resultNoDecision.warnings.some((w) => w.includes("s₀"))).toBe(true)
  })

  it("同一局面同时满足两个里程碑 ⇒ 按已成立读（不跳过、不重复扫描）", () => {
    const entries = [fakeEntry(1, true), fakeEntry(5, true)]
    const chain = chainOf([{ at: 5 }, { at: 2 }])
    const result = findChainAnchors(entries, chain, 0, fakeDeps)
    expect(result.anchors.map((a) => a.entry_index)).toEqual([1, 1])
    expect(result.anchored_prefix).toBe(2)
  })

  it("无 milestone 谓词的步 ⇒ anchor_unreached + warning（W3.4-c 后为**正常路径**：装载门 per-step 宽容）", () => {
    const chain: ChainDeclarationInput = {
      chain_id: "c",
      label: "l",
      declared_by: "manual",
      declared_by_source: "llm",
      completionWindow: 2,
      steps: [
        { step_index: 0, action: "useSkill", card_def_id: null, skill_def_id: 1, milestone: { when: roundAtLeast(2) as never } },
        { step_index: 1, action: "useSkill", card_def_id: null, skill_def_id: 2 },
      ],
    }
    const result = findChainAnchors([fakeEntry(2, true)], chain, 0, fakeDeps)
    expect(result.anchors[0]!.anchored).toBe(true)
    expect(result.anchors[1]!.anchored).toBe(false)
    expect(result.warnings.some((w) => w.includes("无 milestone"))).toBe(true)
    expect(result.anchored_prefix).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. π 数学
// ─────────────────────────────────────────────────────────────────────────────

describe("smoothPi / logPi / logPChain", () => {
  it("add-α 边界：0 成功不是 0、全成功不是 1（log 空间可比）", () => {
    expect(smoothPi(0, 10)).toBeCloseTo(0.5 / 11, 10)
    expect(smoothPi(10, 10)).toBeCloseTo(10.5 / 11, 10)
    expect(smoothPi(0, 4, 0.5)).toBeGreaterThan(0)
    expect(smoothPi(4, 4, 0.5)).toBeLessThan(1)
  })

  it("add-α 中点 / 单调性", () => {
    expect(smoothPi(5, 10)).toBeCloseTo(5.5 / 11, 10)
    expect(smoothPi(3, 10)).toBeLessThan(smoothPi(4, 10))
  })

  it("非法输入抛错（不发明读数）", () => {
    expect(() => smoothPi(1, 0)).toThrow()
    expect(() => smoothPi(5, 10)).not.toThrow()
    expect(() => smoothPi(11, 10)).toThrow()
    expect(() => smoothPi(-1, 10)).toThrow()
    expect(() => smoothPi(1, 10, -1)).toThrow()
  })

  it("logPi 对 0 抛错（add-α 保证 >0，不返回 -Infinity）", () => {
    expect(logPi(1)).toBe(0)
    expect(() => logPi(0)).toThrow()
  })

  it("logPChain 任一步 n/a ⇒ 整链 null；否则 = Σ log π̂_i", () => {
    expect(logPChain([1, 1])).toBeCloseTo(0, 12)
    expect(logPChain([0.5, null, 0.5])).toBeNull()
    expect(logPChain([])).toBeNull()
    expect(logPChain([0.5, 0.5])).toBeCloseTo(2 * Math.log(0.5), 12)
  })
})

describe("ciHalfWidth / piCiTooWide", () => {
  it("半宽与容忍（缺省 25pp）", () => {
    expect(ciHalfWidth([0.4, 0.6])).toBeCloseTo(0.1, 12)
    expect(piCiTooWide([0.4, 0.6])).toBe(false)
    expect(piCiTooWide([0.0, 1.0])).toBe(true)
    expect(piCiTooWide([0.3, 0.8], 0.2)).toBe(true)
    expect(piCiTooWide([0.4, 0.7], 0.2)).toBe(false)
    expect(piCiTooWide(null)).toBe(true)
  })
})

describe("bottleneckStep / chainConsistencyGap / naShare", () => {
  it("瓶颈步 = argmax(necessity × irreplaceability)；n/a 步不参与", () => {
    expect(
      bottleneckStep([
        { step_index: 0, necessity: 0.5, irreplaceability: 0.5 },
        { step_index: 1, necessity: 1.0, irreplaceability: 1.0 },
        { step_index: 2, necessity: 0.9, irreplaceability: 0.9 },
      ]),
    ).toBe(1)
    expect(
      bottleneckStep([
        { step_index: 0, necessity: null, irreplaceability: 1 },
        { step_index: 1, necessity: 1, irreplaceability: null },
      ]),
    ).toBeNull()
  })

  it("并列取 step_index 最小者（确定性）", () => {
    expect(
      bottleneckStep([
        { step_index: 3, necessity: 0.5, irreplaceability: 0.5 },
        { step_index: 1, necessity: 0.5, irreplaceability: 0.5 },
      ]),
    ).toBe(1)
  })

  it("一致性 gap 与容忍判定（null 传播）", () => {
    expect(chainConsistencyGap(-1.0, -0.8)).toBeCloseTo(-0.2, 12)
    expect(chainConsistencyGap(null, -0.8)).toBeNull()
    expect(chainConsistencyGap(-1.0, null)).toBeNull()
    expect(consistencyGapExceeds(0.2, 0.5)).toBe(false)
    expect(consistencyGapExceeds(-0.7, 0.5)).toBe(true)
    expect(consistencyGapExceeds(null, 0.5)).toBe(false)
  })

  it("n/a 占比", () => {
    expect(naShare([true, false, true, false])).toBe(0.5)
    expect(naShare([])).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. 报告渲染
// ─────────────────────────────────────────────────────────────────────────────

function makeReport(): ChainAttributionV1 & ChainDiagnosticsV1 {
  const skipped: ChainSkip[] = [{ chain_id: "combo:1:x", label: "旧旁档", source: "comboLine", reason: "第 0 步无 milestone" }]
  const skippedSteps: ChainStepSkip[] = [{ chain_id: "smoke-1", step_index: 1, reason: "milestone_not_declared" }]
  return {
    schema_version: "chain_attr.v1",
    chain_id: "smoke-1",
    declared_by: "manual",
    steps: [
      {
        step_index: 0,
        pi_i: 0.5,
        pi_i_ci95: [0.25, 0.75],
        necessity: 0.4,
        irreplaceability: 1,
        substitutes: 0,
        milestone_segment: "#4→#10",
      },
      {
        step_index: 1,
        pi_i: null,
        pi_i_ci95: null,
        necessity: null,
        irreplaceability: null,
        substitutes: 0,
        milestone_segment: null,
      },
    ],
    log_p_chain: null,
    v_payoff: null,
    bottleneck_step: 0,
    generated_at: "2026-09-27T00:00:00.000Z",
    run_dir: "run",
    assertions_path: "a.json",
    chains_path: "chains.manual.json",
    game_selection: { strategy: "s", chosen: "game-0001", reason: "r" },
    chain_selection: { strategy: "s", chosen: "smoke-1", reason: "r" },
    games: [
      { game_dir: "game-0001", side: 0, seed: 10000, entries: 119, anchored_prefix: 2, matched_steps: 2, start_entry_index: 4, anchors: [] },
    ],
    declaration_mix: {
      combo_line_chains: 0,
      combo_line_steps: 0,
      manual_chains: 1,
      manual_steps: 2,
      intent_mesh_chains: 0,
      skipped: 1,
      chains_with_partial_milestones: 1,
      declared_by_manual_chains: 0,
      declared_by_manual_steps: 0,
      declared_by_llm_chains: 1,
      declared_by_llm_steps: 2,
      combo_line_source_path: "a.json",
      manual_source_path: "chains.manual.json",
    },
    skipped_declarations: skipped,
    skipped_steps: skippedSteps,
    declared_by_source: "llm",
    anchors: [
      { step_index: 0, entry_index: 10, resume_entry_index: 11, round: 1, phase: "action", resume_delta_entries: 1, anchored: true, na_reason: null },
      { step_index: 1, entry_index: null, resume_entry_index: null, round: null, phase: null, resume_delta_entries: null, anchored: false, na_reason: "anchor_unreached" },
    ],
    step_diagnostics: [
      {
        step_index: 0,
        action: "playCard",
        identity: "playCard#333011",
        milestone_at: "after",
        anchor_entry_index: 10,
        anchor_resume_entry_index: 11,
        anchor_round: 1,
        milestone_segment: "#4→#10",
        na: false,
        na_reasons: [],
        pi_raw: 0.5,
        pi_successes: 2,
        pi_rollouts: 4,
        pi_ci95: [0.25, 0.75],
        pi_ci_half_width: 0.25,
        pi_ci_batch_size: 2,
        log_pi: Math.log(0.5),
        decision_entry_index: 9,
        decision_round: 1,
        candidates_total: 10,
        candidates_resolved: 9,
        p_a: 0.75,
        p_b: 0.6,
        p_a_step: 0.75,
        p_b_step: 0.6,
        paired_diff: 0.15,
        paired_diff_ci95: [-0.25, 0.5],
        ref_pick_rate: 0.25,
        substitutes: 0,
        keeps: [],
        sub_misses: { ambiguous: 1 },
        tau_sub: 0.25,
        sub_rollouts_per_candidate: 4,
        forcing: { applied: 4, total: 4, misses: {} },
        elapsed_ms: 1234,
      },
      {
        step_index: 1,
        action: "useSkill",
        identity: "useSkill#13062",
        milestone_at: "after",
        anchor_entry_index: null,
        anchor_resume_entry_index: null,
        anchor_round: null,
        milestone_segment: null,
        na: true,
        na_reasons: ["anchor_unreached"],
        pi_raw: null,
        pi_successes: null,
        pi_rollouts: null,
        pi_ci95: null,
        pi_ci_half_width: null,
        pi_ci_batch_size: null,
        log_pi: null,
        decision_entry_index: null,
        decision_round: null,
        candidates_total: null,
        candidates_resolved: null,
        p_a: null,
        p_b: null,
        p_a_step: null,
        p_b_step: null,
        paired_diff: null,
        paired_diff_ci95: null,
        ref_pick_rate: null,
        substitutes: 0,
        keeps: [],
        sub_misses: {},
        tau_sub: null,
        sub_rollouts_per_candidate: null,
        forcing: { applied: 0, total: 0, misses: {} },
        elapsed_ms: null,
      },
    ],
    decision_points: [],
    na_reasons: ["step 1: anchor_unreached"],
    ref_pick_rate: [0.25, null],
    consistency_check: {
      holistic_completion_rate: null,
      holistic_ci95: null,
      log_p_holistic: null,
      log_p_per_step: null,
      gap: null,
      tolerance: 0,
      pass: null,
      na_reason: "horizon 内全链完成率 = 0（holistic）⇒ 一致性机检 n/a（提案 D8）",
      notes: [],
    },
    mirror_check: {
      pair_game: "game-0002",
      pair_seed: 10000,
      chosen_seed: 10000,
      chosen_side: 0,
      pair_side: 1,
      same_seed: true,
      pair_anchored_prefix: 1,
      status: "anchor_only",
      note: "本轮只做锚点镜像读数",
    },
    guardrails: {
      rollouts_per_pi: 64,
      sub_rollouts_per_candidate: 32,
      paired_seed_set: "chain-v1",
      ref_policy: "baseline-policy",
      batch_size: 16,
      bootstrap_iterations: 1000,
      horizon_rounds: 2,
      horizon_source: "声明未写 completionWindow ⇒ 取缺省 --horizon-rounds=2",
      pi_ci_tol: 0.25,
      sub_threshold: null,
      sub_threshold_source: "缺省 = P_A 的 95% CI 下界（提案 D5）",
      pi_alpha: 0.5,
      ci_note: "CI = seed-batch 百分位 bootstrap（退化零宽 ≠ 精度证明）",
      na_share: 0.5,
      na_reasons: ["step 1: anchor_unreached"],
      discipline: "归因读数不是强度证据",
    },
    epoch: {
      rollouts_per_pi: 64,
      sub_rollouts_per_candidate: 32,
      rollouts: 1234,
      steps: 2,
      chains_loaded: 1,
      harvest_samples: 3,
      budget_rollouts: 5000,
    },
    payoff_check: {
      samples: 3,
      phi_start: 0.5,
      phi_complete_mean: 0.25,
      start_rollouts: 16,
      per_sample: [{ index: 0, win_rate: 0.25, ci95: [0.1, 0.4], rollouts: 16 }],
      na_reason: null,
    },
    elapsed_ms: 61_000,
    dry_run: false,
    warnings: ["warning-sample"],
  }
}

describe("formatChainAttributionReport", () => {
  const md = formatChainAttributionReport(makeReport())

  it("六列行形态（step | π_i (CI) | necessity | irreplaceability | Δlog P 贡献 | 里程碑段归属）", () => {
    expect(md).toContain("| step | π_i (95% CI) | necessity | irreplaceability | Δlog P 贡献 | 里程碑段归属 |")
    const row0 = md.split("\n").find((l) => l.startsWith("| 0 |"))!
    expect(row0).toContain("50.0%")
    expect(row0).toContain("[25.0%, 75.0%]")
    expect(row0).toContain("#4→#10")
  })

  it("n/a 印 n/a 不印数（行与尾部都不伪造 0）", () => {
    const row1 = md.split("\n").find((l) => l.startsWith("| 1 |"))!
    expect(row1).toMatch(/^\| 1 \| n\/a \(n\/a\) \| n\/a \| n\/a \| n\/a \| n\/a \|$/)
    expect(md).toContain("- log P(链) = Σ log π̂_i = n/a")
    expect(md).toContain("- V_payoff = n/a")
    expect(md).toContain("瓶颈步 = 0")
  })

  it("护栏小节齐全（K/K′/种子集/π_ref/horizon/n-a 占比/镜像/一致性/纪律声明）", () => {
    expect(md).toContain("## 口径护栏（spec §七）")
    expect(md).toContain("K=64")
    expect(md).toContain("K′=32")
    expect(md).toContain("chain-v1")
    expect(md).toContain("baseline-policy")
    expect(md).toContain("horizon=2 轮")
    expect(md).toContain("n/a 占比 50.0%")
    expect(md).toContain("镜像检验：anchor_only")
    expect(md).toContain("同种子=是")
    expect(md).toContain("一致性机检（L3，提案 D7）")
    expect(md).toContain("归因读数不是强度证据")
  })

  it("声明分账 / 跳过声明表 / 逐局扫描 / warnings 都落档", () => {
    expect(md).toContain("comboLine 0 条（0 步）")
    expect(md).toContain("manual 1 条（2 步）")
    expect(md).toContain("旧旁档")
    expect(md).toContain("| game-0001 | 0 | 10000 | 119 | 2 | 2 | 4 |")
    expect(md).toContain("## warnings")
    expect(md).toContain("warning-sample")
    expect(md).toContain("rollout 1234（预算 5000）")
  })

  // ── W3.4-c 案②：装载摘要 / 步级诊断 / provenance 都要在报告里可见 ──────────

  it("装载摘要行：装载 N 链（其中 M 条部分谓词）、步级跳过 K 步、整链跳过 S 条", () => {
    expect(md).toContain("装载 1 链（其中 1 条**部分谓词**）、步级跳过 1 步、整链跳过 1 条")
    expect(md).toContain("作者 provenance 分账：manual 0 条（0 步）｜ llm 1 条（2 步）｜ 未标注 0 条")
  })

  it("步级跳过表 + 「装载成功 ≠ 全步锚到」说明（steps 段与分账段各一处）", () => {
    expect(md).toContain("| 步级跳过（缺谓词） | 链 | step | 理由 |")
    expect(md).toContain("| 步级跳过 | smoke-1 | 1 | milestone_not_declared |")
    expect(md).toContain("装载成功 ≠ 全步锚到")
    // 选中链的步级说明落在逐步归因段
    const stepsSection = md.split("## 逐步归因")[1]!.split("## 尾部汇总")[0]!
    expect(stepsSection).toContain("step 1（milestone_not_declared）")
    expect(stepsSection).toContain("装载成功 ≠ 全步锚到")
  })

  it("作者 provenance 进报告头（装载口 declared_by 与作者身份并列印，不混同）", () => {
    expect(md).toContain("声明来源 `manual`（作者 provenance `llm`）")
  })

  it("未标注 provenance 时报告头不印 provenance 子句（分账行照旧给 0/0）", () => {
    const noProvenance = formatChainAttributionReport({ ...makeReport(), declared_by_source: null })
    expect(noProvenance).toContain("声明来源 `manual` ｜ run")
    const header = noProvenance.split("\n").find((l) => l.startsWith("声明来源"))!
    expect(header).not.toContain("作者 provenance")
  })

  it("dry-run 标记进尾行", () => {
    const dry = formatChainAttributionReport({ ...makeReport(), dry_run: true })
    expect(dry).toContain("dry-run（未跑任何 rollout）")
  })
})
