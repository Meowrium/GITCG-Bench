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
 * candidateMatchesSpec 的 skill_def_id 硬过滤单测（纳西妲两个元素战技
 * 17032/17033 为同类型多变体样本；不指定时按 skill_type 匹配、tie-break 不变）；
 * 另含 thenMiss 四分（classifyThenMissKind，2026-09-11 二分 / 2026-09-13 扩
 * preview-filtered / 2026-09-20 P1-5 扩 disabled + 子集归属 thenMissSubsetOf）的
 * 机械判据单测，以及 summarizeAction 的 preview 增量键（P1-5）。
 */

import { describe, expect, it } from "vitest"
import type { GameData } from "@gi-tcg/core"
import { ActionValidity } from "@gi-tcg/typings"
import { candidateMatchesSpec, candidateTieBreakBreakdown, candidateTieBreakScore, classifyThenMissKind, declaredValueOf, summarizeAction as summarizeActionRaw, thenMissSubsetOf, tuningDiscardRankOf, type ThenMissKind, type ActionMatchContext, type RpcAction } from "./action-match.js"
// L1-3/L1-5 K1b：`then.scoreWeights` 的 spec 类型（显式标注避免 `as const` 的 readonly 数组不兼容）
import type { ActionSpecV1 } from "./game-plan-v1.js"

/**
 * 旧形状断言用的薄壳：剥掉 2026-11-18 新增的 `chosen.actionIdentity`。
 *
 * 为什么需要它：本文件此前有一批评测"旧字段形状/键序逐字节不变"的断言
 * （`JSON.stringify` 全等、`toEqual` 全等、`Object.keys` 顺序）。新键**恒落键**是实验
 * 契约的要求（新批次缺它即采集失败），因此旧断言必须显式声明"断言的是旧字段子集"。
 * 这样两类断言都还在：
 * - 本壳 → 旧字段一个没变、相对键序也一个没变；
 * - 文件末尾「2026-11-18 动作身份」块 → 新键存在且内容正确（用 `summarizeActionRaw`）。
 */
function legacyShape<T extends Record<string, unknown>>(value: T): Omit<T, "actionIdentity"> {
  const { actionIdentity: _ignored, ...rest } = value
  return rest
}

const summarizeAction = (
  action: RpcAction,
  matchCtx: ActionMatchContext,
  scoreBreakdown?: Parameters<typeof summarizeActionRaw>[2],
) => legacyShape(summarizeActionRaw(action, matchCtx, scoreBreakdown) as unknown as Record<string, unknown>)

const SKILL_TYPE_INDEX = new Map<number, "normal_attack" | "elemental_skill" | "burst">([
  [17032, "elemental_skill"],
  [17033, "elemental_skill"],
  [17034, "burst"],
])

const ctx: ActionMatchContext = {
  gameData: {} as GameData,
  opponentCharacterIds: new Set<number>(),
  opponentActiveId: undefined,
  defIdByEntityId: new Map<number, number>(),
  // 2026-09-29 `then.discard`：己方手牌实体 id → defId（基础 fixture 无手牌）
  selfHandCardDefIds: new Map<number, number>(),
}

function useSkill(skillDefinitionId: number): RpcAction {
  return {
    action: { $case: "useSkill", value: { skillDefinitionId, targetIds: [], mainDamageTargetId: undefined } },
    preview: [],
  } as unknown as RpcAction
}

describe("candidateMatchesSpec skill_def_id", () => {
  it("指定 17033 只命中真如；不指定时两个变体都可命中", () => {
    const exact = { action_case: "useSkill", skill_def_id: 17033 } as const
    expect(candidateMatchesSpec(exact, useSkill(17033), ctx, SKILL_TYPE_INDEX)).toBe(true)
    expect(candidateMatchesSpec(exact, useSkill(17032), ctx, SKILL_TYPE_INDEX)).toBe(false)

    const byType = { action_case: "useSkill", skill_type: "elemental_skill" } as const
    expect(candidateMatchesSpec(byType, useSkill(17032), ctx, SKILL_TYPE_INDEX)).toBe(true)
    expect(candidateMatchesSpec(byType, useSkill(17033), ctx, SKILL_TYPE_INDEX)).toBe(true)
  })

  it("skill_type + skill_def_id 同时给出：两个过滤都生效", () => {
    const both = { action_case: "useSkill", skill_type: "elemental_skill", skill_def_id: 17033 } as const
    expect(candidateMatchesSpec(both, useSkill(17033), ctx, SKILL_TYPE_INDEX)).toBe(true)
    expect(candidateMatchesSpec(both, useSkill(17032), ctx, SKILL_TYPE_INDEX)).toBe(false)

    // skill_type 与 skill_def_id 冲突 → 不命中（两者都过滤）
    const conflicting = { action_case: "useSkill", skill_type: "burst", skill_def_id: 17033 } as const
    expect(candidateMatchesSpec(conflicting, useSkill(17033), ctx, SKILL_TYPE_INDEX)).toBe(false)
  })

  it("不指定 skill_def_id 时两变体 tie-break 分数相同（现行 tie-break 不变）", () => {
    const spec = { action_case: "useSkill", skill_type: "elemental_skill" } as const
    expect(candidateTieBreakScore(spec, useSkill(17032), ctx))
      .toBe(candidateTieBreakScore(spec, useSkill(17033), ctx))
  })
})

function playCard(cardDefinitionId: number): RpcAction {
  return {
    action: { $case: "playCard", value: { cardDefinitionId, targetIds: [] } },
    preview: [],
  } as unknown as RpcAction
}

function useSkillPreview(skillDefinitionId: number, damage: number, targetId: number): RpcAction {
  return {
    action: { $case: "useSkill", value: { skillDefinitionId, targetIds: [], mainDamageTargetId: targetId } },
    preview: [{ mutation: { $case: "damage", value: { value: damage, targetId, causeDefeated: false, reactionType: 0 } } }],
  } as unknown as RpcAction
}

/** 带卡面 tag 数据的 ctx（⑤ 类目谓词的 availability 判定用） */
function ctxWithTags(entries: Array<[number, string[]]>): ActionMatchContext {
  return {
    gameData: { entities: new Map(entries.map(([id, tags]) => [id, { tags }])) } as unknown as GameData,
    opponentCharacterIds: new Set<number>(),
    opponentActiveId: undefined,
    defIdByEntityId: new Map<number, number>(),
    selfHandCardDefIds: new Map<number, number>(),
  }
}

describe("classifyThenMissKind（thenMiss 三分，2026-09-11 二分 / 2026-09-13 扩 preview-filtered）", () => {
  it("availability：合法候选里没有该动作种类", () => {
    // 手上无牌 → 无 playCard 候选；规则 then 指名 playCard → 良性可用性缺失
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008 } as const,
      [useSkill(17032)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("availability")
    // 连候选都为空（validity 过滤后）
    expect(classifyThenMissKind({ action_case: "useSkill" } as const, [], SKILL_TYPE_INDEX, ctx)).toBe("availability")
  })

  it("availability：同种类候选在，但 then 指名的卡/技能不在候选集里", () => {
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 311301 } as const,
      [playCard(322008)], // 候选里只有另一张卡
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("availability")
    expect(classifyThenMissKind(
      { action_case: "useSkill", skill_def_id: 17033 } as const,
      [useSkill(17032)], // 同类型另一变体在，但被指名的 17033 不在（非当前出战角色的技能）
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("availability")
    expect(classifyThenMissKind(
      { action_case: "useSkill", skill_type: "burst" } as const,
      [useSkill(17032)], // 只有元素战技候选项 → 无 burst 技能候选
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("availability")
  })

  it("availability（2026-09-13 新增）：只写类目谓词，候选里没有一张带该 tag 的牌", () => {
    const tagged = ctxWithTags([[322008, ["weapon"]]])
    expect(classifyThenMissKind(
      { action_case: "playCard", card_tag: "food" } as const,
      [playCard(322008)],
      SKILL_TYPE_INDEX,
      tagged,
    )).toBe("availability")
    // require_tag 同逻辑；大小写不敏感
    expect(classifyThenMissKind(
      { action_case: "playCard", require_tag: "FOOD" } as const,
      [playCard(322008)],
      SKILL_TYPE_INDEX,
      tagged,
    )).toBe("availability")
    // 命中 tag 的候选存在 → 不报 availability（落 constraint：分类器不评估 target）
    expect(classifyThenMissKind(
      { action_case: "playCard", card_tag: "weapon" } as const,
      [playCard(322008)],
      SKILL_TYPE_INDEX,
      tagged,
    )).toBe("constraint")
  })

  it("preview-filtered（2026-09-13 新增）：kills / damage_min 是零命中的唯一原因", () => {
    const action = useSkillPreview(17032, 2, 99)
    // damage_min 高于所有候选的 preview 伤害，但去掉 damage_min 后同类候选命中
    expect(classifyThenMissKind(
      { action_case: "useSkill", damage_min: 8 } as const,
      [action],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("preview-filtered")
    // kills 要求但候选打不死 → 去掉 kills 后可命中 → preview-filtered
    expect(classifyThenMissKind(
      { action_case: "useSkill", kills: true } as const,
      [action],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("preview-filtered")
    // 与软偏好无关：prefer_reaction 不过滤，不影响判定
    expect(classifyThenMissKind(
      { action_case: "useSkill", kills: true, prefer_reaction: ["melt"] } as const,
      [action],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("preview-filtered")
  })

  it("constraint：同种类候选存在，被 target 等非 preview 条件筛光", () => {
    // card_def_id 在候选里（同名卡在手），只是 tag 也命中、target 类型条件不满足 → constraint
    const tagged = ctxWithTags([[322008, ["food"]]])
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008, require_tag: "food" } as const,
      [playCard(322008)],
      SKILL_TYPE_INDEX,
      tagged,
    )).toBe("constraint")
  })

  it("宁漏不错：无法机械判定的一律归 constraint（不报 availability / preview-filtered）", () => {
    // target 是动态/对手侧条件——分类函数不评估 target，因此该情形归 constraint
    expect(classifyThenMissKind(
      { action_case: "useSkill", target: "opponent.benched" } as const,
      [useSkill(17032)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("constraint")
    // 缺 ctx（判不出 tag / 无法重匹配 preview 条件）→ constraint
    expect(classifyThenMissKind(
      { action_case: "useSkill", kills: true } as const,
      [useSkillPreview(17032, 2, 99)],
      SKILL_TYPE_INDEX,
    )).toBe("constraint")
    // 卡面 tag 数据缺失（实体不在 gameData）→ 判不出 → constraint
    expect(classifyThenMissKind(
      { action_case: "playCard", card_tag: "food" } as const,
      [playCard(322008)],
      SKILL_TYPE_INDEX,
      ctx, // gameData = {}：entities 缺失
    )).toBe("constraint")
    // preview 条件之外还有别的过滤也筛光（damage_min + target 同时失败）→ 不是唯一原因 → constraint
    expect(classifyThenMissKind(
      { action_case: "useSkill", damage_min: 8, target: "opponent.benched" } as const,
      [useSkillPreview(17032, 2, 99)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("constraint")
  })
})

// ── 无效化候选（willBeEffectless）过滤 + summarizeAction 增量键 ──────────────
// 2026-09-19 费用修正传递 P1（c3 + a1）。核心事实 = 无效化牌（手牌附着 208 /
// `eventEffectless` tag）在 availableActions 里**仍是 validity=VALID 的候选**
// （带 willBeEffectless），引擎执行时才丢弃——匹配层不挡就会出现"规则命中并白打
// 一张无效牌"（白扔一动 + 白扔一牌）。

/** playCard 候选：willBeEffectless 与 requiredCost（每个元素一项 count）可控 */
const playingCard = (cardDefinitionId: number, willBeEffectless: boolean, costCounts: number[] = []): RpcAction => ({
  action: { $case: "playCard", value: { cardId: 1, cardDefinitionId, targetIds: [], willBeEffectless } },
  preview: [],
  requiredCost: costCounts.map((count) => ({ type: 0, count })),
} as unknown as RpcAction)

describe("c3：无效化候选（playCard + willBeEffectless）匹配过滤", () => {
  it("默认不匹配；allow_effectless: true 显式放行", () => {
    const effectless = playingCard(322008, true)
    const normal = playingCard(322008, false)

    // 非无效化候选照旧命中（行为变化面只在无效化场景）
    expect(candidateMatchesSpec({ action_case: "playCard", card_def_id: 322008 }, normal, ctx, SKILL_TYPE_INDEX)).toBe(true)
    // 无效化候选：默认不匹配（无论是否额外写 card_def_id / card_tag）
    expect(candidateMatchesSpec({ action_case: "playCard" }, effectless, ctx, SKILL_TYPE_INDEX)).toBe(false)
    expect(candidateMatchesSpec({ action_case: "playCard", card_def_id: 322008 }, effectless, ctx, SKILL_TYPE_INDEX)).toBe(false)
    // 逃生口：allow_effectless: true 放行（语义 = 明知无效也按它打）
    expect(candidateMatchesSpec({ action_case: "playCard", allow_effectless: true }, effectless, ctx, SKILL_TYPE_INDEX)).toBe(true)
    expect(candidateMatchesSpec({ action_case: "playCard", card_def_id: 322008, allow_effectless: true }, effectless, ctx, SKILL_TYPE_INDEX)).toBe(true)
    // 显式 false 与缺省同口径
    expect(candidateMatchesSpec({ action_case: "playCard", allow_effectless: false }, effectless, ctx, SKILL_TYPE_INDEX)).toBe(false)
    // 非 playCard 候选不受影响（useSkill 无 willBeEffectless 概念）
    expect(candidateMatchesSpec({ action_case: "useSkill" }, useSkill(17032), ctx, SKILL_TYPE_INDEX)).toBe(true)
  })

  it("有效性判定不吃 target 分支：target 命中也要挡无效化候选", () => {
    // targetIds 含对手出战角色（target 条件本可命中）——无效化过滤先于任何条件生效
    const effectless = {
      action: { $case: "playCard", value: { cardId: 1, cardDefinitionId: 322008, targetIds: [99], willBeEffectless: true } },
      preview: [],
      requiredCost: [],
    } as unknown as RpcAction
    const targetCtx: ActionMatchContext = { ...ctx, opponentActiveId: 99 }
    expect(candidateMatchesSpec({ action_case: "playCard", target: "opponent.active" }, effectless, targetCtx, SKILL_TYPE_INDEX)).toBe(false)
    expect(candidateMatchesSpec({ action_case: "playCard", target: "opponent.active", allow_effectless: true }, effectless, targetCtx, SKILL_TYPE_INDEX)).toBe(true)
  })
})

describe("c3：thenMiss 分类把无效化落空归 availability（良性）", () => {
  it("钉死该卡但候选被无效化 → availability（= 该卡此刻不可有效打出）", () => {
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008 } as const,
      [playingCard(322008, true)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("availability")
    // 只有无效化候选 ⇒ sameCase 为空（① 类）：不指定卡的动作种类也归 availability
    expect(classifyThenMissKind(
      { action_case: "playCard" } as const,
      [playingCard(322008, true)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("availability")
    // 无效化候选 + 另一张普通牌：钉死的卡只在无效化候选里 → 仍 availability
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008 } as const,
      [playingCard(322008, true), playingCard(311301, false)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("availability")
  })

  it("allow_effectless: true 时候选重新进 sameCase（不再误报 availability）", () => {
    // 该组合在运行时已命中（candidateMatchesSpec 放行），分类分支实际不可达；
    // 此处只钉住口径：allow_effectless 的规则不为无效化候选报良性可用性缺失。
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008, allow_effectless: true } as const,
      [playingCard(322008, true)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("constraint")
  })

  it("非无效化候选的分类照旧（无行为漂移）", () => {
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008 } as const,
      [playingCard(322008, false)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("constraint")
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 311301 } as const,
      [playingCard(322008, false)],
      SKILL_TYPE_INDEX,
      ctx,
    )).toBe("availability")
  })
})

describe("a1：summarizeAction 的 effectless / costSum 增量可选键", () => {
  it("普通候选不落新键：形状与旧逐字节一致", () => {
    // 无 requiredCost（合成 fixture / 旧调用形态）→ costSum 不落键
    const noCost = summarizeAction(playingCard(322008, false), ctx)
    expect(noCost).toEqual({ actionCase: "playCard", cardDefId: 322008 })
    expect("costSum" in noCost).toBe(false)
    expect("effectless" in noCost).toBe(false)
    expect(JSON.stringify(noCost)).toBe('{"actionCase":"playCard","cardDefId":322008}')

    // useSkill 无费用候选：旧形状（键序也是旧的）
    expect(JSON.stringify(summarizeAction(useSkill(17032), ctx)))
      .toBe('{"actionCase":"useSkill","skillDefId":17032}')
  })

  it("costSum = requiredCost 各项 count 之和（语义同 plan-player-io 的 costOf）", () => {
    expect(summarizeAction(playingCard(322008, false, [2, 1]), ctx))
      .toEqual({ actionCase: "playCard", cardDefId: 322008, costSum: 3 })
    // 求和为 0（空 requirement）→ 不落键
    const zero = summarizeAction(playingCard(322008, false, [0]), ctx)
    expect("costSum" in zero).toBe(false)
  })

  it("effectless 仅在 playCard 且 willBeEffectless 时落 true", () => {
    const e = summarizeAction(playingCard(322008, true, [2]), ctx)
    expect(e).toEqual({ actionCase: "playCard", cardDefId: 322008, costSum: 2, effectless: true })
    expect(e.effectless).toBe(true)
    // 普通 playCard 无该键
    expect("effectless" in summarizeAction(playingCard(322008, false, [2]), ctx)).toBe(false)
  })
})

// ── P1-5（2026-09-20）：preview 非伤害信息（damage_type / apply_aura）────────────
// 背景：damagePreviewsOf 原只取 {value,targetId,causeDefeated,reactionType}，LLM 看不到
// "这一击打的是什么伤害类型 / 打完后给对手挂什么附着"（元素转换与反应前提都依赖它）。

type PreviewMutation = { $case: "damage" | "applyAura"; value: Record<string, unknown> }

/** damage preview 条目（P1-5：damage_type / old_aura / new_aura 可控） */
const dmg = (value: number, extra: Record<string, unknown> = {}): PreviewMutation => ({
  $case: "damage",
  value: { value, targetId: 99, causeDefeated: false, reactionType: 0, damageType: 0, oldAura: 0, newAura: 0, ...extra },
})

/** apply_aura preview 条目 */
const aura = (extra: Record<string, unknown> = {}): PreviewMutation => ({
  $case: "applyAura",
  value: { elementType: 0, targetId: 99, oldAura: 0, newAura: 0, ...extra },
})

/** useSkill 候选：preview 逐条可控（无 targetIds / mainDamageTargetId ⇒ 不落 targetDefId） */
const previewedSkill = (skillDefinitionId: number, mutations: PreviewMutation[]): RpcAction => ({
  action: { $case: "useSkill", value: { skillDefinitionId, targetIds: [] } },
  preview: mutations.map((mutation) => ({ mutation })),
} as unknown as RpcAction)

/** ctx 变体：把 preview 的目标 99 记为对手角色（previewDamage 才会落键） */
const oppCtx: ActionMatchContext = { ...ctx, opponentCharacterIds: new Set([99]) }

describe("P1-5：summarizeAction 的 previewDamageType / previewAura 增量键", () => {
  it("无 preview（旧产物 / 合成 fixture）逐字节退化：两个新键都不落", () => {
    expect(JSON.stringify(summarizeAction(useSkill(17032), ctx))).toBe('{"actionCase":"useSkill","skillDefId":17032}')
    expect(JSON.stringify(summarizeAction(playingCard(322008, false), ctx)))
      .toBe('{"actionCase":"playCard","cardDefId":322008}')
    expect("previewDamageType" in summarizeAction(useSkill(17032), ctx)).toBe(false)
    expect("previewAura" in summarizeAction(useSkill(17032), ctx)).toBe(false)
  })

  it("有伤害 preview 且类型可得名 ⇒ 恒落 previewDamageType（含默认 physical）", () => {
    // 恒落口径（而非"仅在与默认不同时落键"）：physical 本身也是决策信息，
    // 且让消费侧能区分"physical"与"无 preview 读数"
    expect(summarizeAction(previewedSkill(17032, [dmg(2)]), ctx).previewDamageType).toBe("physical")
    expect(summarizeAction(previewedSkill(17032, [dmg(2, { damageType: 3 })]), ctx).previewDamageType).toBe("pyro")
    // 非元素类型同样是合法短名
    expect(summarizeAction(previewedSkill(17032, [dmg(1, { damageType: 8 })]), ctx).previewDamageType).toBe("piercing")
    expect(summarizeAction(previewedSkill(17032, [dmg(1, { damageType: 9 })]), ctx).previewDamageType).toBe("heal")
    // 多目标取第一个可命名者（伤害类型逐目标同源）
    expect(summarizeAction(previewedSkill(17032, [dmg(1, { damageType: 4 }), dmg(2, { damageType: 3 })]), ctx).previewDamageType)
      .toBe("electro")
  })

  it("键序：新键追加在旧键之后（previewDamage → previewDamageType → previewAura）", () => {
    expect(JSON.stringify(summarizeAction(
      previewedSkill(17032, [dmg(2, { damageType: 3 }), aura({ elementType: 3 })]),
      oppCtx,
    ))).toBe('{"actionCase":"useSkill","previewDamage":2,"previewDamageType":"pyro","previewAura":"pyro","skillDefId":17032}')
  })

  it("零值伤害 preview 不做零值过滤：被吸收到 0 的一击仍落类型键（previewDamage 不落）", () => {
    const s = summarizeAction(previewedSkill(17032, [dmg(0, { damageType: 3 })]), oppCtx)
    expect(s.previewDamageType).toBe("pyro")
    expect("previewDamage" in s).toBe(false)
  })

  it("类型不可命名（proto 未来新增枚举值）⇒ 不落键（不渲染 unknown_N 噪声）", () => {
    expect("previewDamageType" in summarizeAction(previewedSkill(17032, [dmg(2, { damageType: 42 })]), ctx)).toBe(false)
    expect("previewAura" in summarizeAction(previewedSkill(17032, [aura({ elementType: 42 })]), ctx)).toBe(false)
  })

  it("apply_aura ⇒ previewAura 落元素短名（element_type → new_aura → old_aura 三档回落）", () => {
    expect(summarizeAction(previewedSkill(17032, [aura({ elementType: 3 })]), ctx).previewAura).toBe("pyro")
    // element_type 不可用（0 = physical，不是可附着元素）⇒ 回落 new_aura
    expect(summarizeAction(previewedSkill(17032, [aura({ newAura: 1 })]), ctx).previewAura).toBe("cryo")
    // 复合附着（AuraType 113 = cryo_dendro）
    expect(summarizeAction(previewedSkill(17032, [aura({ newAura: 113 })]), ctx).previewAura).toBe("cryo_dendro")
    // new=none 且 old 有值（附着被清除）⇒ 回落 old_aura
    expect(summarizeAction(previewedSkill(17032, [aura({ oldAura: 4 })]), ctx).previewAura).toBe("electro")
    // 三处皆不可命名（none）⇒ 不落键
    expect("previewAura" in summarizeAction(previewedSkill(17032, [aura()]), ctx)).toBe(false)
    // 只有伤害 preview（无 apply_aura）⇒ 不落 previewAura
    expect("previewAura" in summarizeAction(previewedSkill(17032, [dmg(2, { damageType: 3 })]), ctx)).toBe(false)
  })
})

// ── P1-5：thenMiss disabled 类（被控：全量候选全 DISABLED）─────────────────────

/** 合成候选：validity 可控（DISABLED = 引擎对 tag disableSkill 角色产出的假候选） */
const namedSkill = (skillDefinitionId: number, validity: ActionValidity): RpcAction => ({
  action: { $case: "useSkill", value: { skillDefinitionId, targetIds: [] } },
  preview: [],
  validity,
} as unknown as RpcAction)

describe("P1-5：thenMiss disabled 类（同 actionCase 全量候选全 DISABLED = 被控）", () => {
  const spec = { action_case: "useSkill", skill_def_id: 17032 } as const

  it("全 DISABLED → disabled（良性；不再落 availability 的“无同类候选”档）", () => {
    expect(classifyThenMissKind(spec, [], SKILL_TYPE_INDEX, ctx, [
      namedSkill(17032, ActionValidity.DISABLED),
      namedSkill(17033, ActionValidity.DISABLED),
    ])).toBe("disabled")
  })

  it("部分 DISABLED + 部分缺骰 → 仍 availability（不满足“全部 DISABLED”）", () => {
    expect(classifyThenMissKind(spec, [], SKILL_TYPE_INDEX, ctx, [
      namedSkill(17032, ActionValidity.DISABLED),
      namedSkill(17032, ActionValidity.NO_DICE),
    ])).toBe("availability")
    // 缺能 / 无目标同理（只要有一个非 DISABLED 就不算被控）
    expect(classifyThenMissKind(spec, [], SKILL_TYPE_INDEX, ctx, [
      namedSkill(17032, ActionValidity.DISABLED),
      namedSkill(17032, ActionValidity.NO_ENERGY),
    ])).toBe("availability")
    expect(classifyThenMissKind(spec, [], SKILL_TYPE_INDEX, ctx, [
      namedSkill(17032, ActionValidity.DISABLED),
      namedSkill(17032, ActionValidity.NO_TARGET),
    ])).toBe("availability")
  })

  it("存在 VALID 同类候选时不走 disabled（判据只对全 DISABLED 生效）", () => {
    // 合法候选里只有 17033（另一变体）⇒ ③ 指名技能缺席 → availability（旧口径）
    expect(classifyThenMissKind(spec, [namedSkill(17033, ActionValidity.VALID)], SKILL_TYPE_INDEX, ctx, [
      namedSkill(17032, ActionValidity.DISABLED),
      namedSkill(17033, ActionValidity.VALID),
    ])).toBe("availability")
  })

  it("allCandidates 缺省（旧调用点）= 现行为：disabled 分支整体跳过", () => {
    // 同一组候选，不传第 5 参 ⇒ 2026-09-19 版口径（availability）
    expect(classifyThenMissKind(spec, [], SKILL_TYPE_INDEX, ctx)).toBe("availability")
  })

  it("按 action_case 分组：其它种类的 DISABLED 候选不参与本判据", () => {
    const withValidity = (action: RpcAction, validity: ActionValidity): RpcAction => ({ ...action, validity })
    // then 指 playCard：同 case 池里只有 NO_DICE（非 DISABLED），另有 useSkill 是 DISABLED。
    // disabled 判据只看同 action_case ⇒ 仍 availability（不被另一类的 DISABLED 带跑）
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008 } as const,
      [],
      SKILL_TYPE_INDEX,
      ctx,
      [withValidity(playingCard(322008, false), ActionValidity.NO_DICE), namedSkill(17032, ActionValidity.DISABLED)],
    )).toBe("availability")
    // 对照组：同 case 池全 DISABLED ⇒ disabled（与另一类无关）
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008 } as const,
      [],
      SKILL_TYPE_INDEX,
      ctx,
      [withValidity(playingCard(322008, false), ActionValidity.DISABLED), namedSkill(17032, ActionValidity.VALID)],
    )).toBe("disabled")
  })

  it("allow_effectless 逃生口的 sameCase 口径在 disabled 判据里同样生效", () => {
    // 全量候选里只有无效化 playCard：默认（不逃）⇒ 排除后 sameCaseAll 为空 ⇒ 不判 disabled；
    // allow_effectless: true ⇒ 纳入后全 VALID（非 DISABLED）⇒ 也不判 disabled。
    const effectless = playingCard(322008, true)
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008 } as const,
      [], SKILL_TYPE_INDEX, ctx, [effectless],
    )).toBe("availability")
    expect(classifyThenMissKind(
      { action_case: "playCard", card_def_id: 322008, allow_effectless: true } as const,
      [], SKILL_TYPE_INDEX, ctx, [effectless],
    )).toBe("availability")
  })
})

describe("P1-5：thenMissSubsetOf 子集归属（constraint 换算不变量）", () => {
  const ALL_KINDS: ThenMissKind[] = ["availability", "preview-filtered", "disabled", "constraint"]

  it("逐类映射与文档口径一致（disabled 是 availability 的嵌套子读数）", () => {
    expect(thenMissSubsetOf("availability")).toEqual({ availability: true, previewFiltered: false, disabled: false })
    expect(thenMissSubsetOf("preview-filtered")).toEqual({ availability: false, previewFiltered: true, disabled: false })
    expect(thenMissSubsetOf("disabled")).toEqual({ availability: true, previewFiltered: false, disabled: true })
    expect(thenMissSubsetOf("constraint")).toEqual({ availability: false, previewFiltered: false, disabled: false })
  })

  it("不变量：每个良性子类恰好被减一次（disabled 不得成为第 3 个减除项）", () => {
    for (const kind of ALL_KINDS) {
      const s = thenMissSubsetOf(kind)
      // constraint 公式 = thenMiss − availability − previewFiltered：减除命中数恒为 0（constraint 自身）
      // 或 1（三个良性子类各恰好一次）；2 = 双重扣减（把 disabled 当并列减除项的 bug）
      const deducted = (s.availability ? 1 : 0) + (s.previewFiltered ? 1 : 0)
      expect(deducted).toBe(kind === "constraint" ? 0 : 1)
      // disabled 必嵌套在 availability 内（否则换算会把它从 constraint 里漏掉或多减）
      if (s.disabled) expect(s.availability).toBe(true)
    }
  })

  it("换算不变量：disabled 落空把 availability 计数 +1，constraint 仍为 0", () => {
    // 模拟 trace summary 的并列计数（口径同 plan-player-io 的收集 + trace.finalize 的换算）
    const simulate = (kinds: ThenMissKind[]) => {
      let availability = 0, previewFiltered = 0, disabled = 0
      for (const kind of kinds) {
        const s = thenMissSubsetOf(kind)
        if (s.availability) availability++
        if (s.previewFiltered) previewFiltered++
        if (s.disabled) disabled++
      }
      const thenMiss = kinds.length
      return {
        thenMiss, availability, previewFiltered, disabled,
        constraint: Math.max(0, thenMiss - availability - previewFiltered),
      }
    }
    expect(simulate(["disabled"])).toEqual({ thenMiss: 1, availability: 1, previewFiltered: 0, disabled: 1, constraint: 0 })
    expect(simulate(["availability"])).toEqual({ thenMiss: 1, availability: 1, previewFiltered: 0, disabled: 0, constraint: 0 })
    expect(simulate(["preview-filtered", "disabled"]))
      .toEqual({ thenMiss: 2, availability: 1, previewFiltered: 1, disabled: 1, constraint: 0 })
    expect(simulate(["constraint"])).toEqual({ thenMiss: 1, availability: 0, previewFiltered: 0, disabled: 0, constraint: 1 })
    // 混合场景：被控 + 真死规则各一 ⇒ constraint 恰好 1（被控不污染死规则读数）
    expect(simulate(["disabled", "constraint"]))
      .toEqual({ thenMiss: 2, availability: 1, previewFiltered: 0, disabled: 1, constraint: 1 })
  })
})

// ── 2026-09-29：`then.discard`（调和弃牌规格）────────────────────────────────

/** 调和候选：removedCardId 是手牌**实体** id（proto ElementalTuningAction），targetDice = 转换目标 */
function tuning(removedCardId: number, targetDice = 3): RpcAction {
  return {
    action: { $case: "elementalTuning", value: { removedCardId, targetDice } },
    preview: [],
  } as unknown as RpcAction
}

/** 带手牌映射 + 卡面 tags 的 ctx */
function discardCtx(
  hand: Array<[entityId: number, defId: number]>,
  tags: Array<[defId: number, tags: string[]]> = [],
): ActionMatchContext {
  return {
    gameData: { entities: new Map(tags.map(([id, t]) => [id, { tags: t }])) } as unknown as GameData,
    opponentCharacterIds: new Set<number>(),
    opponentActiveId: undefined,
    defIdByEntityId: new Map<number, number>(),
    selfHandCardDefIds: new Map(hand),
  }
}

describe("then.discard 的硬过滤腿（调和弃牌规格）", () => {
  const base = { action_case: "elementalTuning" } as const
  it("无 discard 键 ⇒ 匹配层不设限（旧行为逐字节不变）", () => {
    const c = discardCtx([[7, 330002]])
    expect(candidateMatchesSpec(base, tuning(7), c, SKILL_TYPE_INDEX)).toBe(true)
  })

  it("forbid_def_ids / forbid_tags 命中即拒；未命中不拒", () => {
    const c = discardCtx([[7, 330002], [8, 332004]], [[330002, ["item"]], [332004, ["action"]]])
    const byId = { ...base, discard: { forbid_def_ids: [330002] } }
    expect(candidateMatchesSpec(byId, tuning(7), c, SKILL_TYPE_INDEX)).toBe(false)
    expect(candidateMatchesSpec(byId, tuning(8), c, SKILL_TYPE_INDEX)).toBe(true)
    const byTag = { ...base, discard: { forbid_tags: ["item"] } }
    expect(candidateMatchesSpec(byTag, tuning(7), c, SKILL_TYPE_INDEX)).toBe(false)
    expect(candidateMatchesSpec(byTag, tuning(8), c, SKILL_TYPE_INDEX)).toBe(true)
  })

  it("allow_def_ids / allow_tags 是**并集**：任一命中即允许，都不命中即拒", () => {
    const c = discardCtx([[7, 330002], [8, 332004], [9, 331301]], [[330002, ["item"]], [332004, ["action"]], [331301, ["resonance"]]])
    const union = { ...base, discard: { allow_def_ids: [330002], allow_tags: ["action"] } }
    expect(candidateMatchesSpec(union, tuning(7), c, SKILL_TYPE_INDEX)).toBe(true)  // defId 命中
    expect(candidateMatchesSpec(union, tuning(8), c, SKILL_TYPE_INDEX)).toBe(true)  // tag 命中
    expect(candidateMatchesSpec(union, tuning(9), c, SKILL_TYPE_INDEX)).toBe(false) // 都不命中
    const onlyTags = { ...base, discard: { allow_tags: ["resonance"] } }
    expect(candidateMatchesSpec(onlyTags, tuning(9), c, SKILL_TYPE_INDEX)).toBe(true)
    expect(candidateMatchesSpec(onlyTags, tuning(7), c, SKILL_TYPE_INDEX)).toBe(false)
  })

  it("duplicates_only：只有手牌同 defId ≥2 张才允许（单张拒、双张放行）", () => {
    const single = discardCtx([[7, 332004]])
    const dup = discardCtx([[7, 332004], [8, 332004]])
    const spec = { ...base, discard: { duplicates_only: true } } as const
    expect(candidateMatchesSpec(spec, tuning(7), single, SKILL_TYPE_INDEX)).toBe(false)
    expect(candidateMatchesSpec(spec, tuning(7), dup, SKILL_TYPE_INDEX)).toBe(true)
    expect(candidateMatchesSpec(spec, tuning(8), dup, SKILL_TYPE_INDEX)).toBe(true)
  })

  it("解析不出 defId（手牌映射未接）：白名单拒、黑名单不拒、duplicates_only 拒", () => {
    const orphan = discardCtx([])
    expect(candidateMatchesSpec({ ...base, discard: { allow_def_ids: [330002] } }, tuning(7), orphan, SKILL_TYPE_INDEX)).toBe(false)
    expect(candidateMatchesSpec({ ...base, discard: { forbid_def_ids: [330002] } }, tuning(7), orphan, SKILL_TYPE_INDEX)).toBe(true)
    expect(candidateMatchesSpec({ ...base, discard: { duplicates_only: true } }, tuning(7), orphan, SKILL_TYPE_INDEX)).toBe(false)
  })
})

describe("then.discard 的 prefer 排序（同规则多候选）", () => {
  const c = discardCtx([[7, 330002], [8, 332004], [9, 331301]])
  const spec = { action_case: "elementalTuning", discard: { prefer: [330002, 332004, "*"] } } as const
  it("名次 = prefer 下标；通配 * 之后的未列出牌共用通配名次", () => {
    expect(tuningDiscardRankOf(spec.discard.prefer, 330002)).toBe(0)
    expect(tuningDiscardRankOf(spec.discard.prefer, 332004)).toBe(1)
    expect(tuningDiscardRankOf(spec.discard.prefer, 331301)).toBe(2) // 未列出 → 通配下标
  })
  it("分数 = -名次（越大越优），故 prefer 靠前者被选中", () => {
    const s0 = candidateTieBreakScore(spec, tuning(7), c)
    const s1 = candidateTieBreakScore(spec, tuning(8), c)
    const s2 = candidateTieBreakScore(spec, tuning(9), c)
    expect(s0).toBe(0)
    expect(s1).toBe(-1)
    expect(s2).toBe(-2)
    // 模拟 plan-player-io 的排序：score 降序 + 原 index 升序
    const picked = [tuning(9), tuning(8), tuning(7)]
      .map((a, index) => ({ a, index, score: candidateTieBreakScore(spec, a, c) }))
      .sort((x, y) => y.score - x.score || x.index - y.index)[0].a
    expect((picked.action as { value: { removedCardId: number } }).value.removedCardId).toBe(7)
  })
  it("无 prefer ⇒ 全部并列（= 引擎候选序兜底，旧行为不变）", () => {
    const noPrefer = { action_case: "elementalTuning" } as const
    expect(candidateTieBreakScore(noPrefer, tuning(7), c)).toBe(candidateTieBreakScore(noPrefer, tuning(8), c))
  })
  it("无通配时未列出的牌排在全表之后", () => {
    const noWildcard = [330002, 332004]
    expect(tuningDiscardRankOf(noWildcard, 999999)).toBe(2)
  })
})

describe("summarizeAction 的调和读数（弃了哪张牌 / 换成什么骰面）", () => {
  it("落 discardDefId + targetDiceType；解析不出 defId 时只落骰面", () => {
    const c = discardCtx([[7, 332004]])
    expect(summarizeAction(tuning(7, 3), c)).toMatchObject({ actionCase: "elementalTuning", discardDefId: 332004, targetDiceType: "pyro" })
    expect(summarizeAction(tuning(7, 8), c)).toMatchObject({ targetDiceType: "omni" })
    const orphan = discardCtx([])
    const out = summarizeAction(tuning(7, 4), orphan)
    expect(out.discardDefId).toBeUndefined()
    expect(out.targetDiceType).toBe("electro")
  })
})

describe("thenMiss 分类：discard 把候选筛光 = constraint（规则自身过滤，非引擎可用性）", () => {
  it("手牌里有调和候选，但全部被 forbid 挡住 ⇒ constraint", () => {
    const c = discardCtx([[7, 330002], [8, 330002]])
    const spec = { action_case: "elementalTuning", discard: { forbid_def_ids: [330002] } } as const
    expect(classifyThenMissKind(spec, [tuning(7), tuning(8)], SKILL_TYPE_INDEX, c, [tuning(7), tuning(8)])).toBe("constraint")
  })
  it("引擎根本没给调和候选 ⇒ 仍归 availability（良性，旧口径不变）", () => {
    const c = discardCtx([[7, 330002]])
    const spec = { action_case: "elementalTuning", discard: { forbid_def_ids: [330002] } } as const
    expect(classifyThenMissKind(spec, [], SKILL_TYPE_INDEX, c, [])).toBe("availability")
  })
})

// ── L1-3/L1-5 K1b：声明式价值表 + 加权 tie-break ─────────────────────────────
//
// 硬约束的机械证据（本 describe 覆盖）：
// ① **缺省 = 旧路径**：无 `scoreWeights` 时分数逐值等于旧公式、`summarizeAction` 形状
//    逐字节不变（无 `scoreBreakdown` 键）；
// ② **`scoreWeights: {}` ≡ 旧路径数值**（加权模式的隐式权重 = 旧公式的加权化）；
// ③ `damage` / `cost` / `clamp` / `killBonus` / `feature` 的耦合语义（含 clamp 需要 HP）；
// ④ 价值表（`declaredValues`）经 `declared_value` 特征进分；
// ⑤ 分解（terms/contribution）与 `chosen.scoreBreakdown` 渲染面。

/** 对手角色实体 id：100 = 2 血（clamp 会削溢出），101 = 5 血 */
const K1B_CTX: ActionMatchContext = {
  ...ctx,
  opponentCharacterIds: new Set([100, 101]),
  opponentHp: new Map([[100, 2], [101, 5]]),
}

/** 对 100 号（2 血）打 `value` 点：clamp 后 = min(value, 2) */
const hitLowHp = (skillDefinitionId: number, value: number, extra: Record<string, unknown> = {}): RpcAction =>
  previewedSkill(skillDefinitionId, [dmg(value, { targetId: 100, ...extra })])
/** 对 101 号（5 血）打 `value` 点 */
const hitHighHp = (skillDefinitionId: number, value: number, extra: Record<string, unknown> = {}): RpcAction =>
  previewedSkill(skillDefinitionId, [dmg(value, { targetId: 101, ...extra })])

describe("L1-3/L1-5 K1b：缺省 ⇒ 旧路径逐字节（硬约束）", () => {
  it("无 scoreWeights：preview + prefer_reaction 0.5 的旧公式逐值不变", () => {
    const plain = { action_case: "useSkill" } as const
    expect(candidateTieBreakScore(plain, hitHighHp(17032, 3), K1B_CTX)).toBe(3)
    const prefer: ActionSpecV1 = { action_case: "useSkill", prefer_reaction: ["melt"] }
    const melt = hitHighHp(17032, 3, { reactionType: 101 })
    expect(candidateTieBreakScore(prefer, melt, K1B_CTX)).toBe(3.5)
    // 未命中偏好 ⇒ 不 +0.5
    expect(candidateTieBreakScore(prefer, hitHighHp(17032, 3, { reactionType: 102 }), K1B_CTX)).toBe(3)
    // 未声明 ⇒ 分解为 undefined（调用方不落 chosen.scoreBreakdown）
    expect(candidateTieBreakBreakdown(plain, hitHighHp(17032, 3), K1B_CTX)).toBeUndefined()
  })

  it("无 scoreWeights：summarizeAction 形状逐字节不变（无 scoreBreakdown 键）", () => {
    const out = summarizeAction(hitHighHp(17032, 3), K1B_CTX)
    expect(JSON.stringify(out)).toBe('{"actionCase":"useSkill","previewDamage":3,"previewDamageType":"physical","skillDefId":17032}')
    expect("scoreBreakdown" in out).toBe(false)
  })

  it("`scoreWeights: {}` 与旧路径**数值相同**（隐式权重 = 旧公式的加权化）", () => {
    const legacy: ActionSpecV1 = { action_case: "useSkill", prefer_reaction: ["melt"] }
    const weighted: ActionSpecV1 = { ...legacy, scoreWeights: {} }
    const melt = hitHighHp(17032, 3, { reactionType: 101 })
    const noReaction = hitHighHp(17033, 4)
    for (const action of [melt, noReaction, hitLowHp(17032, 5), useSkill(17032)]) {
      expect(candidateTieBreakScore(weighted, action, K1B_CTX)).toBe(candidateTieBreakScore(legacy, action, K1B_CTX))
    }
    // 调和 + prefer 通道同恒等式（调和候选无伤害 preview ⇒ preview/reaction 项恒 0）
    const c = discardCtx([[7, 330002], [8, 332004]])
    const tuningLegacy = { action_case: "elementalTuning", discard: { prefer: [330002, 332004] } } as const
    const tuningWeighted = { ...tuningLegacy, scoreWeights: {} } as const
    expect(candidateTieBreakScore(tuningWeighted, tuning(7), c)).toBe(candidateTieBreakScore(tuningLegacy, tuning(7), c))
    expect(candidateTieBreakScore(tuningWeighted, tuning(8), c)).toBe(candidateTieBreakScore(tuningLegacy, tuning(8), c))
  })

  it("畸形 scoreWeights（非有限权重 / 未知特征名）在任何候选上 never-throw", () => {
    const weird = ({
      action_case: "useSkill",
      scoreWeights: { damage: Number.NaN, cost: Number.POSITIVE_INFINITY, feature: [{ name: "bogus", weight: 3 }, {}] },
    } as unknown) as ActionSpecV1
    expect(() => candidateTieBreakScore(weird, hitHighHp(17032, 3), K1B_CTX)).not.toThrow()
    // damage=NaN ⇒ 回落隐式缺省 1（= 旧公式的 damage 项）；cost=Infinity ⇒ 回落 0
    expect(candidateTieBreakScore(weird, hitHighHp(17032, 3), K1B_CTX)).toBe(3)
  })
})

describe("L1-3/L1-5 K1b：加权和语义（damage/cost/clamp/killBonus）", () => {
  it("killBonus 抬高斩杀候选：`damage: 0` 纯斩杀权重选出低伤害的斩杀动作", () => {
    const weakKill = hitHighHp(17032, 3, { causeDefeated: true }) // 裸伤害 3 + 斩杀
    const strongHit = hitLowHp(17033, 5)                        // 裸伤害 5、不斩杀
    // 旧路径选强打
    expect(candidateTieBreakScore({ action_case: "useSkill" } as const, strongHit, K1B_CTX))
      .toBeGreaterThan(candidateTieBreakScore({ action_case: "useSkill" } as const, weakKill, K1B_CTX))
    // 加权后只看斩杀（damage 权重 0 + killBonus 3）⇒ 选斩杀
    const spec = { action_case: "useSkill", scoreWeights: { damage: 0, killBonus: 3 } } as const
    expect(candidateTieBreakScore(spec, weakKill, K1B_CTX)).toBe(3)
    expect(candidateTieBreakScore(spec, strongHit, K1B_CTX)).toBe(0)
    const picked = [strongHit, weakKill]
      .map((action, index) => ({ action, index, score: candidateTieBreakScore(spec, action, K1B_CTX) }))
      .sort((a, b) => b.score - a.score || a.index - b.index)[0].action
    expect(picked).toBe(weakKill)
  })

  it("clamp：按目标剩余 HP 削溢出 ⇒ 反超裸伤害排名（HP 缺失则退化为裸求和）", () => {
    const overkill = hitLowHp(17032, 5)   // 打 2 血目标：裸 5，clamp 后 2
    const efficient = hitHighHp(17033, 3) // 打 5 血目标：裸 3，clamp 后 3
    // 旧路径（裸伤害）选溢出那一击
    const legacy = { action_case: "useSkill" } as const
    expect(candidateTieBreakScore(legacy, overkill, K1B_CTX)).toBe(5)
    expect(candidateTieBreakScore(legacy, efficient, K1B_CTX)).toBe(3)
    // clamp ⇒ 3 > 2，选有效伤害高的
    const clamped = { action_case: "useSkill", scoreWeights: { clamp: true } } as const
    expect(candidateTieBreakScore(clamped, overkill, K1B_CTX)).toBe(2)
    expect(candidateTieBreakScore(clamped, efficient, K1B_CTX)).toBe(3)
    // HP 缺失（旧调用点 / 静态回放）⇒ 不 clamp：与裸求和的权重一致（damage 权重仍 1）
    const noHp: ActionMatchContext = { ...K1B_CTX, opponentHp: undefined }
    expect(candidateTieBreakScore(clamped, overkill, noHp)).toBe(5)
    expect(candidateTieBreakScore(clamped, efficient, noHp)).toBe(3)
  })

  it("clamp + killBonus：clamp 语义的斩杀判据（累计伤害 ≥ HP）给 bonus", () => {
    // 2 血目标受 2 点：clamp 累计致死（无 causeDefeated 标志）
    const exact = hitLowHp(17032, 2)
    // 5 血目标受 2 点：不致死
    const chip = hitHighHp(17033, 2)
    const noClamp = { action_case: "useSkill", scoreWeights: { killBonus: 3 } } as const
    // 非 clamp 模式只认 causeDefeated ⇒ 两者都 0
    expect(candidateTieBreakScore(noClamp, exact, K1B_CTX)).toBe(2)
    expect(candidateTieBreakScore(noClamp, chip, K1B_CTX)).toBe(2)
    const clamped = { action_case: "useSkill", scoreWeights: { clamp: true, killBonus: 3 } } as const
    expect(candidateTieBreakScore(clamped, exact, K1B_CTX)).toBe(5) // 2 + 3
    expect(candidateTieBreakScore(clamped, chip, K1B_CTX)).toBe(2)  // 无斩杀
  })

  it("cost 权重用 requiredCost 计数和（可与伤害抵消 ⇒ 选便宜动作）", () => {
    const cheap: RpcAction = {
      action: { $case: "useSkill", value: { skillDefinitionId: 17032, targetIds: [] } },
      preview: [{ mutation: dmg(2, { targetId: 101 }) }],
      requiredCost: [{ type: 0, count: 1 }],
    } as unknown as RpcAction
    const pricey: RpcAction = {
      action: { $case: "useSkill", value: { skillDefinitionId: 17033, targetIds: [] } },
      preview: [{ mutation: dmg(3, { targetId: 101 }) }],
      requiredCost: [{ type: 0, count: 3 }],
    } as unknown as RpcAction
    // 旧路径选伤害高但贵的
    const legacy = { action_case: "useSkill" } as const
    expect(candidateTieBreakScore(legacy, pricey, K1B_CTX)).toBe(3)
    // cost 权重 −1.5：cheap = 2 − 1.5 = 0.5；pricey = 3 − 4.5 = −1.5 ⇒ 选便宜
    const spec = { action_case: "useSkill", scoreWeights: { cost: -1.5 } } as const
    expect(candidateTieBreakScore(spec, cheap, K1B_CTX)).toBe(0.5)
    expect(candidateTieBreakScore(spec, pricey, K1B_CTX)).toBe(-1.5)
  })

  it("feature 显式项按名覆盖隐式权重（不叠加）", () => {
    const melt = hitHighHp(17032, 2, { reactionType: 101 })
    const spec = {
      action_case: "useSkill",
      prefer_reaction: ["melt"],
      scoreWeights: { feature: [{ name: "prefer_reaction", weight: 2 }, { name: "preview_damage", weight: 0.5 }] },
    } as ActionSpecV1
    // prefer_reaction 隐式 0.5 被显式 2 覆盖；preview 隐式 1 被显式 0.5 覆盖
    expect(candidateTieBreakScore(spec, melt, K1B_CTX)).toBe(0.5 * 2 + 2 * 1)
  })
})

describe("L1-3/L1-5 K1b：声明式价值表（declared_value 特征）", () => {
  it("defId / tag 键命中求和；perDie 乘 costSum；未声明特征 ⇒ 不进分", () => {
    const c: ActionMatchContext = {
      ...K1B_CTX,
      gameData: { entities: new Map([[332004, { tags: ["food"] }], [330002, { tags: ["item"] }]]) } as unknown as GameData,
      declaredValues: {
        "defId:332004": { value: 4, perDie: -1 },
        "tag:food": { value: 1 },
        "defId:330002": { value: 99 },
        "tag:unknown_tag": { value: 50 },
      },
    }
    const card: RpcAction = {
      action: { $case: "playCard", value: { cardDefinitionId: 332004, targetIds: [] } },
      preview: [],
      requiredCost: [{ type: 0, count: 2 }],
    } as unknown as RpcAction
    // 命中 defId:332004（4 − 1×2 = 2）+ tag:food（1）= 3；其余键不命中
    expect(declaredValueOf(card, c)).toBe(3)
    // 特征未声明 ⇒ 分数与旧路径相同（价值表本身不参与打分）
    const noFeature = { action_case: "playCard", scoreWeights: {} } as const
    expect(candidateTieBreakScore(noFeature, card, c)).toBe(0)
    const withFeature = { action_case: "playCard", scoreWeights: { feature: [{ name: "declared_value", weight: 1 }] } } as const
    expect(candidateTieBreakScore(withFeature, card, c)).toBe(3)
  })

  it("价值表选出'该打的牌'：同规则两张牌，声明价值高者胜出", () => {
    const c: ActionMatchContext = {
      ...K1B_CTX,
      declaredValues: { "defId:332004": { value: 5 }, "defId:330002": { value: -2 } },
    }
    const good: RpcAction = { action: { $case: "playCard", value: { cardDefinitionId: 332004, targetIds: [] } }, preview: [] } as unknown as RpcAction
    const bad: RpcAction = { action: { $case: "playCard", value: { cardDefinitionId: 330002, targetIds: [] } }, preview: [] } as unknown as RpcAction
    const spec = { action_case: "playCard", scoreWeights: { damage: 0, feature: [{ name: "declared_value", weight: 1 }] } } as const
    const picked = [bad, good]
      .map((action, index) => ({ action, index, score: candidateTieBreakScore(spec, action, c) }))
      .sort((x, y) => y.score - x.score || x.index - y.index)[0].action
    expect(picked).toBe(good)
    // 调和弃牌：defId 命中的是"弃掉的那张牌"
    const tuningCtx: ActionMatchContext = { ...c, selfHandCardDefIds: new Map([[7, 332004], [8, 330002]]) }
    expect(declaredValueOf(tuning(7), tuningCtx)).toBe(5)
    expect(declaredValueOf(tuning(8), tuningCtx)).toBe(-2)
  })
})

describe("L1-3/L1-5 K1b：分数分解（terms / contribution）", () => {
  it("terms 按闭词表序；contribution = weight × value；score = Σ contribution", () => {
    const action = hitHighHp(17032, 3, { reactionType: 101 })
    const spec: ActionSpecV1 = { action_case: "useSkill", prefer_reaction: ["melt"], scoreWeights: { damage: 2, killBonus: 3 } }
    const b = candidateTieBreakBreakdown(spec, action, K1B_CTX)!
    expect(b.mode).toBe("weighted")
    expect(b.terms.map((t) => t.feature)).toEqual(["preview_damage", "kills", "prefer_reaction"])
    expect(b.terms).toEqual([
      { feature: "preview_damage", weight: 2, value: 3, contribution: 6 },
      { feature: "kills", weight: 3, value: 0, contribution: 0 },
      { feature: "prefer_reaction", weight: 0.5, value: 1, contribution: 0.5 },
    ])
    expect(b.score).toBe(6.5)
    expect(candidateTieBreakScore(spec, action, K1B_CTX)).toBe(6.5)
  })

  it("clamp 切换特征名（clamped_damage / clamped_kills）；权重 0 的特征不进分解", () => {
    const action = hitLowHp(17032, 2)
    const b = candidateTieBreakBreakdown({ action_case: "useSkill", scoreWeights: { clamp: true, damage: 0, killBonus: 1 } } as const, action, K1B_CTX)!
    expect(b.terms.map((t) => t.feature)).toEqual(["clamped_kills"])
    expect(b.score).toBe(1)
    // 全 0 权重 ⇒ 无项、score 0（渲染为 ` [score 0]`）
    const empty = candidateTieBreakBreakdown({ action_case: "useSkill", scoreWeights: { damage: 0 } } as const, action, K1B_CTX)!
    expect(empty.terms).toEqual([])
    expect(empty.score).toBe(0)
  })

  it("summarizeAction 第三参落 scoreBreakdown（未传 ⇒ 无键，形状逐字节兼容）", () => {
    const action = hitHighHp(17032, 3)
    const spec = { action_case: "useSkill", scoreWeights: { damage: 2 } } as const
    const b = candidateTieBreakBreakdown(spec, action, K1B_CTX)!
    const out = summarizeAction(action, K1B_CTX, b)
    expect(out.scoreBreakdown).toEqual(b)
    // 键序：新键追加在旧键之后（与 previewDamageType/previewAura 同址，skillDefId 仍在最后）
    expect(JSON.stringify(out)).toBe('{"actionCase":"useSkill","previewDamage":3,"previewDamageType":"physical","scoreBreakdown":{"mode":"weighted","score":6,"terms":[{"feature":"preview_damage","weight":2,"value":3,"contribution":6}]},"skillDefId":17032}')
  })
})

// ── 2026-10-22（「后台料理 / combatFood」探针批）：playCard 落 targetDefIds ────────
// 背景（REPORT.md 判定 ③）：C 臂两次"后台喂莲花酥"的 trace `chosen` 仍只有
// `{actionCase:"playCard", cardDefId:333003, costSum:1}` —— 证明目标是不是后台角色，
// 只能靠手动翻下一条 stateSignature。本键把"喂给了谁"落成 defId 读数（与 then.target
// 同域），是这类规则唯一的可见化通道。
describe("2026-10-22：summarizeAction 的 playCard targetDefIds 增量键", () => {
  /** playCard 候选：targetIds 为**引擎实体 id**（`then.target` 的 defId 域由映射换算） */
  const playingCardAt = (cardDefinitionId: number, targetIds: number[], willBeEffectless = false): RpcAction => ({
    action: { $case: "playCard", value: { cardId: 1, cardDefinitionId, targetIds, willBeEffectless } },
    preview: [],
  } as unknown as RpcAction)

  /** 实体 id → defId 映射（与 matchTarget 的数字腿同一来源） */
  const mapCtx = (entries: Array<[number, number]>): ActionMatchContext => ({
    ...ctx,
    defIdByEntityId: new Map(entries),
  })

  it("引擎实体 id 解析回角色 defId（顺序保持 = 引擎候选序）", () => {
    const c = mapCtx([[7, 1404]])
    expect(summarizeAction(playingCardAt(333003, [7]), c).targetDefIds).toEqual([1404])
    // 多目标按 engine targetIds 顺序；一个都解析不出则逐个丢弃（不猜）
    const multi = mapCtx([[7, 1404], [8, 1309]])
    expect(summarizeAction(playingCardAt(333011, [8, 7, 99]), multi).targetDefIds).toEqual([1309, 1404])
  })

  it("同一 defId 只落一次（引擎可能为同一角色多给一条目标腿）", () => {
    const c = mapCtx([[7, 1404], [8, 1404]])
    expect(summarizeAction(playingCardAt(333003, [7, 8]), c).targetDefIds).toEqual([1404])
  })

  it("解析不出（映射未接 / 目标非角色实体）⇒ 不落键：旧形状逐字节兼容", () => {
    const noTargets = summarizeAction(playingCardAt(333011, []), ctx)
    expect(noTargets).toEqual({ actionCase: "playCard", cardDefId: 333011 })
    expect("targetDefIds" in noTargets).toBe(false)
    // 映射缺位（旧的合成调用点）⇒ 不落键，即使 targetIds 非空
    const unmapped = summarizeAction(playingCardAt(333003, [7]), ctx)
    expect("targetDefIds" in unmapped).toBe(false)
    expect(JSON.stringify(unmapped)).toBe('{"actionCase":"playCard","cardDefId":333003}')
  })

  it("与既有键的键序：targetDefIds 在 effectless 之后（旧键位置不变）", () => {
    const c = mapCtx([[7, 1404]])
    const out = summarizeAction(playingCardAt(333003, [7], true), c)
    expect(JSON.stringify(out)).toBe('{"actionCase":"playCard","cardDefId":333003,"effectless":true,"targetDefIds":[1404]}')
  })

  it("useSkill 的 targetDefId 不再写（2026-10-23 起改为 mainTargetDefId / targetDefIds）", () => {
    const skill: RpcAction = {
      action: { $case: "useSkill", value: { skillDefinitionId: 17032, targetIds: [42] } },
      preview: [],
    } as unknown as RpcAction
    expect("targetDefId" in summarizeAction(skill, mapCtx([[42, 1404]]))).toBe(false)
  })
})

// ── 2026-10-23（P0 读数链路）：useSkill 目标落 defId 域 ─────────────────────────
// 背景（审计线三 CG-L3-03）：旧口径把 `mainDamageTargetId ?? targetIds[0]` 的**实体编号**
// （负数）写进 `chosen.targetDefId`，与同一键在 switchActive 分支的 defId 语义冲突，
// 跨局不可比、也无法与 `then.target` 对账。本批改为两个 defId 键。
describe("2026-10-23：summarizeAction 的 useSkill 目标键", () => {
  /** useSkill 候选：targetIds / mainDamageTargetId 都是运行时实体 id */
  const skillAt = (skillDefinitionId: number, targetIds: number[], mainDamageTargetId?: number): RpcAction => ({
    action: {
      $case: "useSkill",
      value: {
        skillDefinitionId,
        targetIds,
        ...(mainDamageTargetId !== undefined ? { mainDamageTargetId } : {}),
      },
    },
    preview: [],
  } as unknown as RpcAction)

  const mapCtx = (entries: Array<[number, number]>): ActionMatchContext => ({
    ...ctx,
    defIdByEntityId: new Map(entries),
  })

  it("主伤害目标经映射落 mainTargetDefId；targetIds 映射落 targetDefIds（去重）", () => {
    const c = mapCtx([[42, 1309], [7, 1404], [8, 1404]])
    const out = summarizeAction(skillAt(17032, [7, 8], 42), c)
    expect(out.mainTargetDefId).toBe(1309)
    expect(out.targetDefIds).toEqual([1404])
    // 旧键在 useSkill 分支退场（只留给 switchActive）
    expect("targetDefId" in out).toBe(false)
    expect(JSON.stringify(out))
      .toBe('{"actionCase":"useSkill","skillDefId":17032,"mainTargetDefId":1309,"targetDefIds":[1404]}')
  })

  it("映射缺失只丢对应键；两键都缺 ⇒ 旧形状逐字节一致", () => {
    const c = mapCtx([[7, 1404]])
    // 主目标 42 未映射 ⇒ mainTargetDefId 不落；targetIds 仍映射
    const partial = summarizeAction(skillAt(17032, [7], 42), c)
    expect("mainTargetDefId" in partial).toBe(false)
    expect(partial.targetDefIds).toEqual([1404])
    // 全部映射失败 + 无目标 ⇒ 与旧产物逐字节一致
    const bare = summarizeAction(skillAt(17032, [], 42), ctx)
    expect(JSON.stringify(bare)).toBe('{"actionCase":"useSkill","skillDefId":17032}')
    // targetIds 非空但全解析不出 ⇒ 空则不落键
    expect("targetDefIds" in summarizeAction(skillAt(17032, [99]), c)).toBe(false)
  })

  it("switchActive 的 targetDefId 口径不变（仍是换入角色 defId）", () => {
    const sw = summarizeAction({
      action: { $case: "switchActive", value: { characterDefinitionId: 1404 } },
      preview: [],
    } as unknown as RpcAction, ctx)
    expect(sw.targetDefId).toBe(1404)
  })
})

// ── 2026-11-18（搜索行为识别实验 t12）：chosen.actionIdentity 采集面对象 ────────
// 背景：旧 `chosen` 只到定义 id 粒度，且丢非角色目标、去重目标、丢实例身份。实验要求
// 动作身份可精确对齐，因此新增 `search-behavior-action/1` 采集面对象：**原始读数**投影，
// 定义 id / 实体种类 / 区域由恢复状态解析，最终 actionKey 由 action-identity 统一计算。
describe("2026-11-18：summarizeAction 的 actionIdentity 采集面对象", () => {
  const captured = (action: RpcAction) => summarizeActionRaw(action, ctx).actionIdentity

  it("五类动作恒落键，且 schemaVersion 固定", () => {
    for (const action of [
      useSkill(17032),
      playingCard(322008, false),
      { action: { $case: "switchActive", value: { characterId: 7, characterDefinitionId: 1404 } }, preview: [] } as unknown as RpcAction,
      { action: { $case: "elementalTuning", value: { removedCardId: 9, targetDice: 3 } }, preview: [] } as unknown as RpcAction,
      { action: { $case: "declareEnd", value: {} }, preview: [] } as unknown as RpcAction,
    ]) {
      const identity = captured(action)
      expect(identity).toBeDefined()
      expect(identity?.schemaVersion).toBe("search-behavior-action/1")
    }
  })

  it("useSkill：技能定义 id + 目标实体 id（保序保重复）+ 主伤害目标；不猜 caller", () => {
    const action = {
      action: {
        $case: "useSkill",
        value: { skillDefinitionId: 17032, targetIds: [42, 43, 42], mainDamageTargetId: 43 },
      },
      preview: [],
      requiredCost: [{ type: 1, count: 2 }, { type: 3, count: 1 }],
      autoSelectedDice: [1, 1, 3],
      isFast: true,
    } as unknown as RpcAction
    const identity = captured(action)
    expect(identity?.actionKind).toBe("useSkill")
    expect(identity?.skillDefinitionId).toBe(17032)
    // 顺序与重复项原样保留（排序/合并只有转移等价测试才能主张）。
    expect(identity?.targetEntityIds).toEqual([42, 43, 42])
    expect(identity?.mainDamageTargetId).toBe(43)
    // RPC 的 useSkill 没有 caller 字段：采集面不得补猜。
    expect(identity?.callerEntityId).toBeUndefined()
    // 完整费用与自动选骰原样保存（顺序不在这里规范化，交给 action-identity）。
    expect(identity?.requiredCost).toEqual([{ type: 1, count: 2 }, { type: 3, count: 1 }])
    expect(identity?.autoSelectedDice).toEqual([1, 1, 3])
    expect(identity?.isFast).toBe(true)
  })

  it("playCard：卡牌定义 id + 手牌实例 id + 目标列表 + 无效化标记", () => {
    const action = playingCard(322008, true, [2])
    const identity = captured(action)
    expect(identity?.actionKind).toBe("playCard")
    expect(identity?.cardDefinitionId).toBe(322008)
    expect(identity?.cardId).toBe(1)
    expect(identity?.willBeEffectless).toBe(true)
    expect(identity?.targetEntityIds).toEqual([])
  })

  it("switchActive / elementalTuning：实例 id 与目标骰面都进采集面", () => {
    const sw = captured({
      action: { $case: "switchActive", value: { characterId: 7, characterDefinitionId: 1404 } },
      preview: [],
    } as unknown as RpcAction)
    expect(sw?.actionKind).toBe("switchActive")
    expect(sw?.characterId).toBe(7)
    expect(sw?.characterDefinitionId).toBe(1404)

    const tuning = captured({
      action: { $case: "elementalTuning", value: { removedCardId: 9, targetDice: 5 } },
      preview: [],
    } as unknown as RpcAction)
    expect(tuning?.actionKind).toBe("elementalTuning")
    expect(tuning?.removedCardId).toBe(9)
    expect(tuning?.targetDice).toBe(5)
  })

  it("declareEnd：只有动作种类，不携带任何实例/目标字段", () => {
    const identity = captured({ action: { $case: "declareEnd", value: {} }, preview: [] } as unknown as RpcAction)
    expect(identity).toEqual({
      schemaVersion: "search-behavior-action/1",
      requiredCost: [],
      autoSelectedDice: [],
      isFast: null,
      actionKind: "declareEnd",
    })
  })

  it("旧字段同时保留可读（新键只增不减）", () => {
    const out = summarizeActionRaw(playingCard(322008, false, [2]), ctx)
    expect(out.actionCase).toBe("playCard")
    expect(out.cardDefId).toBe(322008)
    expect(out.costSum).toBe(2)
    expect(out.actionIdentity?.actionKind).toBe("playCard")
  })
})
