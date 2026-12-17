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
 * 排查线二 B1：candidateMatchesSpec 的每条硬过滤单独验证。
 *
 * 真实候选的来源（BRIEF 允许捕获状态或最小状态）：
 * - 主 fixture = `output/plan-oneshot/heuristic-baseline-20260910/deepseek-flash@r2__vs__heuristic/
 *   v4.0/0-vs-0/game-0001/game_state_log.json`：`deserializeGameStateLog` 取全部
 *   `canResume && phase === "action"` 暂停点，逐点调用 `mcts/engine-step.ts` 的 `legalActions`，
 *   再把 `ActionInfoWithModification` 转成与 core `exposeAction` 同形的 RpcAction
 *   （含 `mainDamageTargetId` / `willBeEffectless`；`expose-actions.ts` 的转换器缺这两个字段，
 *   所以本文件自带同样三行映射）。匹配上下文按 `plan-player-io.ts` 的 buildMatchContext
 *   从 `exposeState` 现算：实体 id → defId、己方手牌映射、对手角色表与出战角色。
 * - `allow_effectless` 的候选在抽样的 3261 个决策点里没有出现（引擎只因手牌附着 208 /
 *   eventEffectless tag 才产出），故该腿用一条按 core 形状构造的 playCard 候选，
 *   并在用例名里注明「构造候选」。
 *
 * vitest 4.1.6 运行时没有 `it.failing`（BRIEF 假设 vitest 4 支持；本机 4.1.6 的 runner
 * 只暴露 `fails` 选项、没有 failing 方法），所以「当前行为与期望不符」的用例写成普通 `it`，
 * 断言**当前**行为并在名字里带 CG-L2-NN；期望行为写进 FINDINGS-line2.md。
 */

import { beforeAll, describe, expect, it } from "vitest"
import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  exposeState,
  type DeckConfig,
  type GameState,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { legalActions } from "../../mcts/engine-step.js"
import type { ActionInfoWithModification } from "../adapters/internal-types.js"
import {
  buildSkillTypeIndex,
  candidateMatchesSpec,
  type ActionMatchContext,
  type RpcAction,
} from "./action-match.js"
import { validateGamePlan } from "./validate.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"

// ── 真实候选 fixture ────────────────────────────────────────────────

const CORPUS_FILE = "output/plan-oneshot/heuristic-baseline-20260910/deepseek-flash@r2__vs__heuristic/v4.0/0-vs-0/game-0001/game_state_log.json"

interface Slate {
  entry: number
  side: 0 | 1
  actions: RpcAction[]
  ctx: ActionMatchContext
}

/** 与 core `exposeAction` 同形的转换（补 mainDamageTargetId / willBeEffectless） */
function toRpcAction(a: ActionInfoWithModification): RpcAction {
  const base = {
    requiredCost: [],
    autoSelectedDice: [],
    validity: a.validity,
    preview: ((a as { preview?: unknown[] }).preview ?? []) as unknown[],
    isFast: a.fast,
  }
  switch (a.type) {
    case "useSkill":
      return {
        action: {
          $case: "useSkill",
          value: {
            skillDefinitionId: a.skill.definition.id,
            targetIds: a.targets.map((t) => t.id),
            mainDamageTargetId: a.mainDamageTargetId,
          },
        },
        ...base,
      } as unknown as RpcAction
    case "playCard":
      return {
        action: {
          $case: "playCard",
          value: {
            cardId: a.skill.caller.id,
            cardDefinitionId: a.skill.caller.definition.id,
            targetIds: a.targets.map((t) => t.id),
            willBeEffectless: a.willBeEffectless,
          },
        },
        ...base,
      } as unknown as RpcAction
    case "switchActive":
      return {
        action: {
          $case: "switchActive",
          value: { characterId: a.to.id, characterDefinitionId: a.to.definition.id },
        },
        ...base,
      } as unknown as RpcAction
    case "elementalTuning":
      return {
        action: { $case: "elementalTuning", value: { removedCardId: a.card.id, targetDice: a.result as number } },
        ...base,
      } as unknown as RpcAction
    default:
      return { action: { $case: "declareEnd", value: {} }, ...base } as unknown as RpcAction
  }
}

function buildCtx(state: GameState, gameData: ReturnType<typeof getData>): ActionMatchContext {
  const side = state.currentTurn
  const pbs = exposeState(side, state)
  const self = pbs.player[side]
  const opponent = pbs.player[side === 0 ? 1 : 0]
  const defIdByEntityId = new Map<number, number>()
  for (const player of [self, opponent]) {
    for (const character of player?.character ?? []) defIdByEntityId.set(character.id, character.definitionId)
  }
  // P4 方案 A：与生产侧 buildMatchContext 同口径，支援实体也进映射（角色在前、支援在后）
  for (const player of [self, opponent]) {
    for (const support of player?.support ?? []) defIdByEntityId.set(support.id, support.definitionId)
  }
  const selfHandCardDefIds = new Map<number, number>()
  for (const card of self?.handCard ?? []) {
    if (card.id !== undefined && card.definitionId !== undefined) selfHandCardDefIds.set(card.id, card.definitionId)
  }
  return {
    gameData,
    opponentCharacterIds: new Set((opponent?.character ?? []).map((c) => c.id)),
    opponentActiveId: opponent?.activeCharacterId,
    defIdByEntityId,
    selfHandCardDefIds,
  }
}

let data: ReturnType<typeof getData>
let skillTypeIndex: ReturnType<typeof buildSkillTypeIndex>
const slates: Slate[] = []

beforeAll(async () => {
  const raw = JSON.parse(await readFile(CORPUS_FILE, "utf8")) as { gv?: Version }
  data = getData(raw.gv ?? CURRENT_VERSION)
  skillTypeIndex = buildSkillTypeIndex(data)
  const entries = deserializeGameStateLog(data, raw as never)
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (!entry.canResume || entry.state.phase !== "action") continue
    const state = entry.state as GameState
    const actions = (await legalActions(state)).map(toRpcAction)
    if (actions.length === 0) continue
    slates.push({ entry: i, side: state.currentTurn, actions, ctx: buildCtx(state, data) })
  }
})

function specMatches(spec: Parameters<typeof candidateMatchesSpec>[0], slate: Slate): RpcAction[] {
  return slate.actions.filter((action) => candidateMatchesSpec(spec, action, slate.ctx, skillTypeIndex))
}

function firstSlate(pred: (slate: Slate) => boolean): Slate {
  const found = slates.find(pred)
  expect(found, "真实语料 fixture 里找不到满足条件的决策点").toBeDefined()
  return found!
}

function actionCaseOf(action: RpcAction): string {
  return action.action?.$case ?? "?"
}

function previewDamage(action: RpcAction): number {
  let total = 0
  for (const m of (action as unknown as { preview?: unknown[] }).preview ?? []) {
    const mm = m as { mutation?: { $case?: string; value?: { value?: number } } }
    if (mm.mutation?.$case === "damage") total += mm.mutation.value?.value ?? 0
  }
  return total
}

// ── 最小规格的校验 fixture（B3/B4） ────────────────────────────────

const VALIDATE_DECK = "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA"
const validateData = getData("v4.8.0" as Version)
const validateDeck = DEFAULT_ASSETS_MANAGER.decode(VALIDATE_DECK) as DeckConfig

function makePlan(rules: DecisionRuleV1[], gameVersion = "v4.8.0"): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "matcherfacets",
    parentPlanId: null,
    createdAt: "2026-10-23T00:00:00.000Z",
    author: "audit",
    context: { deckCode: VALIDATE_DECK, opponent: { kind: "mirror" }, gameVersion },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
  }
}

function validateThen(then: DecisionRuleV1["then"], when: DecisionRuleV1["when"] = []): ReturnType<typeof validateGamePlan> {
  return validateGamePlan(makePlan([{ priority: 1, when, then, reason: "fixture" }]), {
    deck: validateDeck,
    data: validateData,
    opponentDeck: validateDeck,
  })
}

/**
 * 指定版本 / 牌表的 `then` 校验（武器类型腿与牌技能归属腿需要专用牌表与数据版本）。
 * 牌表只用于 defId 归属与角色 tag；`context.deckCode` 仍是解码用的分享码（校验不交叉核对）。
 */
function validateThenOn(
  opts: { deck: { characters: number[]; cards: number[] }; data: ReturnType<typeof getData>; gameVersion: string },
  then: DecisionRuleV1["then"],
  when: DecisionRuleV1["when"] = [],
): ReturnType<typeof validateGamePlan> {
  return validateGamePlan(makePlan([{ priority: 1, when, then, reason: "fixture" }], opts.gameVersion), {
    deck: opts.deck,
    data: opts.data,
    opponentDeck: opts.deck,
  })
}

function issuePaths(result: ReturnType<typeof validateGamePlan>): string[] {
  return result.issues.map((issue) => issue.path)
}

const SATIED_ACTIVE = [{ field: "self.active.satied", op: "==" as const, value: false }]

// ── B1：逐项可满足性 ───────────────────────────────────────────────

describe("B1 action_case", () => {
  it("action_case：真实候选里 useSkill 与 playCard 各能选中，declareEnd 只选中自己那类", () => {
    const skillSlate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "useSkill"))
    expect(specMatches({ action_case: "useSkill" }, skillSlate).length).toBeGreaterThan(0)
    expect(specMatches({ action_case: "useSkill" }, skillSlate).every((a) => actionCaseOf(a) === "useSkill")).toBe(true)

    const cardSlate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "playCard"))
    expect(specMatches({ action_case: "playCard" }, cardSlate).length).toBeGreaterThan(0)

    const endSlate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "declareEnd"))
    const matched = specMatches({ action_case: "declareEnd" }, endSlate)
    expect(matched.length).toBeGreaterThan(0)
    expect(postEvery(matched, "declareEnd")).toBe(true)
  })

  it("action_case：未知取值被 validateGamePlan 拒绝", () => {
    const result = validateThen({ action_case: "bogus" as never })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.action_case")
  })
})

function postEvery(actions: RpcAction[], expected: string): boolean {
  return actions.every((a) => actionCaseOf(a) === expected)
}

describe("B1 allow_effectless（构造候选）", () => {
  const effectless = {
    action: { $case: "playCard", value: { cardId: 7, cardDefinitionId: 333006, targetIds: [], willBeEffectless: true } },
    preview: [],
  } as unknown as RpcAction

  it("allow_effectless：缺省过滤无效化候选，true 时选中（构造候选，语料抽样 3261 个决策点无一例）", () => {
    const fakeSlate: Slate = { entry: -1, side: 0, actions: [effectless], ctx: slates[0]!.ctx }
    expect(specMatches({ action_case: "playCard" }, fakeSlate)).toHaveLength(0)
    expect(specMatches({ action_case: "playCard", allow_effectless: true }, fakeSlate)).toHaveLength(1)
  })

  it("allow_effectless：写在 useSkill 上被 validateGamePlan 拒绝", () => {
    const result = validateThen({ action_case: "useSkill", allow_effectless: true })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.allow_effectless")
  })
})

describe("B1 discard 三条腿（真实调和候选 + 真实手牌映射）", () => {
  function tuningSlate(): Slate {
    return firstSlate((s) => {
      if (!s.actions.some((a) => actionCaseOf(a) === "elementalTuning")) return false
      const counts = new Map<number, number>()
      for (const defId of s.ctx.selfHandCardDefIds.values()) counts.set(defId, (counts.get(defId) ?? 0) + 1)
      return [...counts.values()].some((n) => n >= 2)
    })
  }

  it("discard.forbid_def_ids：黑名单拒掉指名的弃牌候选，黑名单外的仍能选中", () => {
    const slate = tuningSlate()
    const tunings = slate.actions.filter((a) => actionCaseOf(a) === "elementalTuning")
    const removedDefIds = tunings.map((a) => slate.ctx.selfHandCardDefIds.get(
      (a.action as { value: { removedCardId: number } }).value.removedCardId,
    ))
    const forbidden = removedDefIds.find((d): d is number => d !== undefined && removedDefIds.filter((x) => x === d).length > 1)!
    const other = removedDefIds.find((d): d is number => d !== undefined && d !== forbidden)
    expect(forbidden).toBeDefined()
    expect(other).toBeDefined()
    expect(specMatches({ action_case: "elementalTuning", discard: { forbid_def_ids: [forbidden] } }, slate).length)
      .toBeGreaterThan(0)
    expect(specMatches({ action_case: "elementalTuning", discard: { forbid_def_ids: [forbidden] } }, slate)
      .every((a) => slate.ctx.selfHandCardDefIds.get((a.action as { value: { removedCardId: number } }).value.removedCardId) !== forbidden)).toBe(true)
  })

  it("discard.allow_def_ids：白名单只放行指名的弃牌候选", () => {
    const slate = tuningSlate()
    const tunings = slate.actions.filter((a) => actionCaseOf(a) === "elementalTuning")
    const allowedDefId = slate.ctx.selfHandCardDefIds.get(
      (tunings[0]!.action as { value: { removedCardId: number } }).value.removedCardId,
    )!
    const matched = specMatches({ action_case: "elementalTuning", discard: { allow_def_ids: [allowedDefId] } }, slate)
    expect(matched.length).toBeGreaterThan(0)
    expect(matched.every((a) => slate.ctx.selfHandCardDefIds.get((a.action as { value: { removedCardId: number } }).value.removedCardId) === allowedDefId)).toBe(true)
    expect(specMatches({ action_case: "elementalTuning", discard: { allow_def_ids: [999999] } }, slate)).toHaveLength(0)
  })

  it("discard.duplicates_only：只放行手牌里 ≥2 份的弃牌候选", () => {
    const slate = tuningSlate()
    const counts = new Map<number, number>()
    for (const defId of slate.ctx.selfHandCardDefIds.values()) counts.set(defId, (counts.get(defId) ?? 0) + 1)
    const matched = specMatches({ action_case: "elementalTuning", discard: { duplicates_only: true } }, slate)
    expect(matched.length).toBeGreaterThan(0)
    for (const action of matched) {
      const defId = slate.ctx.selfHandCardDefIds.get((action.action as { value: { removedCardId: number } }).value.removedCardId)
      expect(defId).toBeDefined()
      expect(counts.get(defId!)).toBeGreaterThanOrEqual(2)
    }
  })

  it("discard：写在非 elementalTuning 上被 validateGamePlan 拒绝", () => {
    const result = validateThen({ action_case: "useSkill", discard: { duplicates_only: true } })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.discard")
  })
})

describe("B1 skill_type / skill_def_id", () => {
  it("skill_type：真实技能按类型选中（normal_attack），错类型不选中", () => {
    const slate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "useSkill" && previewDamage(a) > 0))
    const normal = specMatches({ action_case: "useSkill", skill_type: "normal_attack" }, slate)
    expect(normal.length).toBeGreaterThan(0)
    expect(normal.every((a) => skillTypeIndex.get((a.action as { value: { skillDefinitionId: number } }).value.skillDefinitionId) === "normal_attack")).toBe(true)
    expect(specMatches({ action_case: "useSkill", skill_type: "burst" }, slate)).toHaveLength(0)
  })

  it("skill_type：未知取值被 validateGamePlan 拒绝", () => {
    const result = validateThen({ action_case: "useSkill", skill_type: "bogus" as never })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.skill_type")
  })

  it("skill_def_id：真实技能 id 选中，另一 id 不选中", () => {
    const slate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "useSkill"))
    const skillId = (slate.actions.find((a) => actionCaseOf(a) === "useSkill")!.action as { value: { skillDefinitionId: number } }).value.skillDefinitionId
    const matched = specMatches({ action_case: "useSkill", skill_def_id: skillId }, slate)
    expect(matched.length).toBeGreaterThan(0)
    expect(matched.every((a) => (a.action as { value: { skillDefinitionId: number } }).value.skillDefinitionId === skillId)).toBe(true)
    expect(specMatches({ action_case: "useSkill", skill_def_id: skillId + 1 }, slate)).toHaveLength(0)
  })

  it("skill_def_id：写在 playCard 上被 validateGamePlan 拒绝（构造上不可能匹配）", () => {
    const result = validateThen({ action_case: "playCard", skill_def_id: 14071 })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.skill_def_id")
  })
})

describe("B1 target", () => {
  it("target：playCard 数字 target 选中真实候选（333006 → 我方 1407）", () => {
    const slate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "playCard"
      && (a.action as { value: { cardDefinitionId: number; targetIds: number[] } }).value.cardDefinitionId === 333006
      && (a.action as { value: { targetIds: number[] } }).value.targetIds.length > 0))
    const candidate = slate.actions.find((a) => actionCaseOf(a) === "playCard"
      && (a.action as { value: { cardDefinitionId: number } }).value.cardDefinitionId === 333006
      && (a.action as { value: { targetIds: number[] } }).value.targetIds.length > 0)!
    const targetId = (candidate.action as { value: { targetIds: number[] } }).value.targetIds[0]!
    const targetDefId = slate.ctx.defIdByEntityId.get(targetId)!
    expect(specMatches({ action_case: "playCard", card_def_id: 333006, target: targetDefId }, slate).length).toBeGreaterThan(0)
    expect(specMatches({ action_case: "playCard", card_def_id: 333006, target: 9999 }, slate)).toHaveLength(0)
  })

  it("target：opponent.active 选中真实 useSkill（mainDamageTargetId = 对手出战）", () => {
    const slate = firstSlate((s) => s.ctx.opponentActiveId !== undefined
      && s.actions.some((a) => actionCaseOf(a) === "useSkill"
        && (a.action as { value: { mainDamageTargetId?: number } }).value.mainDamageTargetId === s.ctx.opponentActiveId))
    expect(specMatches({ action_case: "useSkill", target: "opponent.active" }, slate).length).toBeGreaterThan(0)
  })

  it("target：switchActive 数字 target 选中真实换人候选", () => {
    const slate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "switchActive"))
    const candidate = slate.actions.find((a) => actionCaseOf(a) === "switchActive")!
    const defId = (candidate.action as { value: { characterDefinitionId: number } }).value.characterDefinitionId
    expect(specMatches({ action_case: "switchActive", target: defId }, slate).length).toBeGreaterThan(0)
    expect(specMatches({ action_case: "switchActive", target: 9999 }, slate)).toHaveLength(0)
  })

  it("target：引用字符串被 validateGamePlan 拒绝（B3-3）", () => {
    const result = validateThen({ action_case: "playCard", card_def_id: 333003, target: "$self.active.defId" as never }, SATIED_ACTIVE)
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.target")
  })

  it("target：双方牌组外的数字 target 被 validateGamePlan 拒绝", () => {
    const result = validateThen({ action_case: "useSkill", target: 999999 })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.target")
  })
})

describe("B1 damage_min / kills", () => {
  it("damage_min：真实 useSkill 的 preview 伤害能过阈值，高阈值不选中", () => {
    const slate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "useSkill" && previewDamage(a) >= 2))
    const candidate = slate.actions.find((a) => actionCaseOf(a) === "useSkill" && previewDamage(a) >= 2)!
    const damage = previewDamage(candidate)
    expect(specMatches({ action_case: "useSkill", damage_min: damage }, slate).length).toBeGreaterThan(0)
    expect(specMatches({ action_case: "useSkill", damage_min: damage + 1 }, slate)).toHaveLength(0)
  })

  it("damage_min：非有限值被 validateGamePlan 拒绝", () => {
    const result = validateThen({ action_case: "useSkill", damage_min: Number.POSITIVE_INFINITY })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.damage_min")
  })

  it("kills：真实斩杀候选被选中", () => {
    const slate = firstSlate((s) => s.actions.some((a) => {
      for (const m of (a as unknown as { preview?: unknown[] }).preview ?? []) {
        const mm = m as { mutation?: { $case?: string; value?: { causeDefeated?: boolean } } }
        if (mm.mutation?.$case === "damage" && mm.mutation.value?.causeDefeated === true) return true
      }
      return false
    }))
    expect(specMatches({ action_case: "useSkill", kills: true }, slate).length).toBeGreaterThan(0)
  })

  it("kills：非布尔值被 validateGamePlan 拒绝", () => {
    const result = validateThen({ action_case: "useSkill", kills: "yes" as never })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.kills")
  })
})

describe("B1 preview 过滤的动作适用性（CG-L2-04 / CG-L2-02）", () => {
  it("kills / damage_min 写在 elementalTuning 上被硬拒", () => {
    const kills = validateThen({ action_case: "elementalTuning", kills: true })
    expect(kills.ok).toBe(false)
    expect(issuePaths(kills)).toContain("rules[0].then.kills")
    expect(kills.issues.some((issue) => issue.message.includes("can never be satisfied"))).toBe(true)

    const damage = validateThen({ action_case: "elementalTuning", damage_min: 2 })
    expect(damage.ok).toBe(false)
    expect(issuePaths(damage)).toContain("rules[0].then.damage_min")
  })

  it("kills / damage_min 写在 switchActive / declareEnd 上同样被拒", () => {
    const switchRule = validateThen({ action_case: "switchActive", target: 1404, kills: true })
    expect(switchRule.ok).toBe(false)
    expect(issuePaths(switchRule)).toContain("rules[0].then.kills")

    const endRule = validateThen({ action_case: "declareEnd", damage_min: 1 })
    expect(endRule.ok).toBe(false)
    expect(issuePaths(endRule)).toContain("rules[0].then.damage_min")
  })

  it("useSkill / playCard 上照常通过（硬判据只判动作适用性，不做数值上界）", () => {
    expect(validateThen({ action_case: "useSkill", damage_min: 99 }).issues).toHaveLength(0)
    expect(validateThen({ action_case: "playCard", card_def_id: 333003, damage_min: 3 }).ok).toBe(true)
  })
})

describe("B1 target 的武器类型腿（CG-L1-02）", () => {
  // v4.8.0：1309 / 1507 = 大剑，1404 = 长柄；311303 狼的末路 = claymore 武器。
  // 牌表须同时含 311303 与 1507（默认 fixture 的牌组不含这张武器牌）。
  const WEAPON_DECK = { characters: [1309, 1404, 1507], cards: [311303] }

  it("311303 指向非大剑角色（1404 长柄）被硬拒", () => {
    const result = validateThenOn(
      { deck: WEAPON_DECK, data: validateData, gameVersion: "v4.8.0" },
      { action_case: "playCard", card_def_id: 311303, target: 1404 },
    )
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.target")
    expect(result.issues.some((issue) => issue.message.includes("claymore"))).toBe(true)
  })

  it("311303 指向大剑角色 1507 通过", () => {
    const result = validateThenOn(
      { deck: WEAPON_DECK, data: validateData, gameVersion: "v4.8.0" },
      { action_case: "playCard", card_def_id: 311303, target: 1507 },
    )
    expect(result.issues).toHaveLength(0)
    expect(result.ok).toBe(true)
  })
})

describe("B1 card_def_id / card_tag / require_tag", () => {
  it("card_def_id：真实手牌候选按编号选中", () => {
    const slate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "playCard"))
    const cardDefId = (slate.actions.find((a) => actionCaseOf(a) === "playCard")!.action as { value: { cardDefinitionId: number } }).value.cardDefinitionId
    expect(specMatches({ action_case: "playCard", card_def_id: cardDefId }, slate).length).toBeGreaterThan(0)
    expect(specMatches({ action_case: "playCard", card_def_id: cardDefId + 1 }, slate)).toHaveLength(0)
  })

  it("card_tag / require_tag：真实料理牌按 food tag 选中，artifact 不选中", () => {
    const slate = firstSlate((s) => s.actions.some((a) => actionCaseOf(a) === "playCard"
      && ((s.ctx.gameData.entities.get((a.action as { value: { cardDefinitionId: number } }).value.cardDefinitionId)?.tags ?? [])
        .map((t) => String(t).toLowerCase()).includes("food"))))
    expect(specMatches({ action_case: "playCard", card_tag: "food" }, slate).length).toBeGreaterThan(0)
    expect(specMatches({ action_case: "playCard", require_tag: "food" }, slate).length).toBeGreaterThan(0)
    expect(specMatches({ action_case: "playCard", card_tag: "artifact" }, slate)
      .every((a) => ((slate.ctx.gameData.entities.get((a.action as { value: { cardDefinitionId: number } }).value.cardDefinitionId)?.tags ?? [])
        .map((t) => String(t).toLowerCase()).includes("artifact")))).toBe(true)
  })

  it("card_tag / require_tag：词表外的 tag 被 validateGamePlan 拒绝", () => {
    for (const key of ["card_tag", "require_tag"] as const) {
      const result = validateThen({ action_case: "playCard", [key]: "doesnotexist" } as DecisionRuleV1["then"])
      expect(result.ok).toBe(false)
      expect(issuePaths(result)).toContain(`rules[0].then.${key}`)
    }
  })
})

// ── B3 回归样例 ─────────────────────────────────────────────────────

describe("B3 回归样例", () => {
  it("B3-1 全体生效料理 333011 写数字 target 被校验拒绝", () => {
    const result = validateThen({ action_case: "playCard", card_def_id: 333011, target: 1404 }, SATIED_ACTIVE)
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.target")
  })

  it("B3-2 料理 target 1404 且 satied 查 self.active（333011）被校验拒绝", () => {
    const result = validateThen({ action_case: "playCard", card_def_id: 333011, target: 1404 }, SATIED_ACTIVE)
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes("no per-target candidates"))).toBe(true)
  })

  it("B3-3 target 写成 $self.active.defId 被校验拒绝", () => {
    const result = validateThen({ action_case: "playCard", card_def_id: 333003, target: "$self.active.defId" as never }, SATIED_ACTIVE)
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.target")
  })

  it("B3-4 skill_def_id 不属于本方牌组被校验拒绝（CG-L2-01）", () => {
    const result = validateThen({ action_case: "useSkill", skill_def_id: 17032 })
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.skill_def_id")
    expect(result.issues.some((issue) => issue.message.includes("not in your deck"))).toBe(true)
    // 不可自动修复：删掉 skill_def_id 只会放宽匹配面（规则变成任意技能都命中），不是修复意图
    expect(result.issues.every((issue) => issue.repairable !== true)).toBe(true)
  })

  it("B3-4b 牌技能编号 / 无出招配置的技能编号被校验拒绝（CG-L2-01 另两条腿）", () => {
    // v4.8.0 的牌技能 id 都是 `312101.01` 这类非整数（不在可出招词表里）；
    // v6.6.0 起才有整数牌技能 id（3130011 等特技/技术牌），用它命中「useSkill 只接受
    // 角色技能」这条腿。
    const currentData = getData(CURRENT_VERSION)
    const cardSkill = validateThenOn(
      { deck: { characters: [1309], cards: [] }, data: currentData, gameVersion: CURRENT_VERSION },
      { action_case: "useSkill", skill_def_id: 3130011 },
    )
    expect(cardSkill.ok).toBe(false)
    expect(cardSkill.issues.some((issue) => issue.message.includes("only accepts character skills"))).toBe(true)

    const unknownSkill = validateThenOn(
      { deck: { characters: [1309], cards: [] }, data: currentData, gameVersion: CURRENT_VERSION },
      { action_case: "useSkill", skill_def_id: 999999 },
    )
    expect(unknownSkill.ok).toBe(false)
    expect(unknownSkill.issues.some((issue) => issue.message.includes("is not a playable skill"))).toBe(true)
  })

  it("B3-5 card_def_id 不在牌组：表内可生成牌只劝告（规则保留），表外死牌才硬拒", () => {
    // ① 版本表里确有的行动牌（333010 是 v4.8.0 的 eventCard）：可能由本副牌某张牌/技能
    //    生成进手（如星斗归位生成雷楔），来源未验证。**不得据此判死规则**——禁掉会误杀
    //    合法的外部生成牌；校验只给劝告性 warning，规则保留。
    const generatable = validateThen({ action_case: "playCard", card_def_id: 333010 })
    expect(generatable.ok).toBe(true)
    expect(issuePaths(generatable)).not.toContain("rules[0].then.card_def_id")
    expect(
      generatable.warnings.some((w) => w.path === "rules[0].then.card_def_id" && /not one of your deck's cards/.test(w.message)),
    ).toBe(true)

    // ② 版本表里查无此卡 ⇒ 任何 playCard 都不可能命中，属可机械移除的死规则，硬 issue。
    const dead = validateThen({ action_case: "playCard", card_def_id: 999999 })
    expect(dead.ok).toBe(false)
    expect(issuePaths(dead)).toContain("rules[0].then.card_def_id")
  })

  it("B3-6 damage_min 过大不做静态上界（方案 C）：校验仍通过，由 reflect 侧读数提示", () => {
    const maxRealDamage = Math.max(0, ...slates.flatMap((slate) => slate.actions.filter((a) => actionCaseOf(a) === "useSkill").map(previewDamage)))
    expect(maxRealDamage).toBeLessThan(99)
    // 口径（2026-10-23 定）：`damage_min` 只做**动作适用性**硬判据，不做经验数值上界——
    // 过大的阈值不会让规则恒零匹配（伤害确实存在，只是达不到），留给 `thenMissPreviewFiltered`
    // 读数与提示词。
    const result = validateThen({ action_case: "useSkill", skill_type: "normal_attack", damage_min: 99 })
    expect(result.ok).toBe(true)
    expect(result.issues).toHaveLength(0)
  })
})

// ── B4 combatFood 数字 target 的校验现状 ─────────────────────────────

describe("B4 料理数字 target 指向非出战角色 + satied 查 self.active", () => {
  it("B4 普通料理 333003 + target 1404 + satied self.active：报劝告性 warning（CG-L2-03）", () => {
    const result = validateThen({ action_case: "playCard", card_def_id: 333003, target: 1404 }, SATIED_ACTIVE)
    // 目标角色未饱腹时规则照常命中 ⇒ 不是死规则，只给 warning，不动 ok。
    expect(result.ok).toBe(true)
    expect(result.issues).toHaveLength(0)
    const warning = result.warnings.find((w) => w.path === "rules[0].then.target")
    expect(warning).toBeDefined()
    expect(warning!.message).toContain("satied")
    expect(warning!.message).toContain("1404")
  })

  it("B4 同一条规则不带 satied 条件 ⇒ 不再劝告（判据只在条件里出现 self.active.satied 时成立）", () => {
    const result = validateThen({ action_case: "playCard", card_def_id: 333003, target: 1404 })
    expect(result.warnings.some((w) => w.path === "rules[0].then.target")).toBe(false)
  })

  it("B4 anyOf 组内的 self.active.satied 同样算「检查的是出战角色」", () => {
    const result = validateThen({ action_case: "playCard", card_def_id: 333003, target: 1404 }, [
      { anyOf: [{ field: "self.active.satied", op: "==", value: true }] },
    ])
    expect(result.warnings.some((w) => w.path === "rules[0].then.target")).toBe(true)
    expect(result.ok).toBe(true)
  })
})

// ── B5 支援牌顶替目标（P4 方案 A：then.target 的支援值域） ──────────────
//
// 契约：支援牌上的数字 `then.target` = 要顶替的支援 definition id；引擎只在支援区已满
// 时给支援牌候选加「要离场的支援」目标，支援区未满时候选目标为空（带数字 target 的
// 规则不匹配）。校验侧因此**不再**把支援牌交给「角色在不在双方牌表」与「无逐目标候选」
// 两条腿；匹配侧靠 `buildMatchContext` 把支援实体放进 `defIdByEntityId`。
//
// 数据前提：321020 / 321024 是 v6.3+ 的支援牌定义（v4.8.0 没有 321024），所以本组用
// CURRENT_VERSION 的数据；1602 是同版本的角色定义编号（不是支援）。

describe("B5 支援牌数字 target = 支援定义编号（P4 方案 A）", () => {
  const currentData = getData(CURRENT_VERSION)
  const SUPPORT_CARD = 321020 // 支援牌（type = support）
  const OTHER_SUPPORT = 321024 // 另一张支援牌（= 合法的顶替目标）
  const CHARACTER = 1602 // 角色定义编号
  const supportDeck = { characters: [CHARACTER], cards: [SUPPORT_CARD] }

  function validateSupportTarget(target: number): ReturnType<typeof validateGamePlan> {
    return validateThenOn(
      { deck: supportDeck, data: currentData, gameVersion: CURRENT_VERSION },
      { action_case: "playCard", card_def_id: SUPPORT_CARD, target },
    )
  }

  it("前提自检：321020 / 321024 都是支援牌，1602 是角色", () => {
    expect(currentData.entities.get(SUPPORT_CARD)?.type).toBe("support")
    expect(currentData.entities.get(OTHER_SUPPORT)?.type).toBe("support")
    expect(currentData.characters.has(CHARACTER)).toBe(true)
  })

  it("支援牌 + 支援定义编号 ⇒ 通过（顶替目标可写）", () => {
    const result = validateSupportTarget(OTHER_SUPPORT)
    expect(result.issues).toEqual([])
    expect(result.ok).toBe(true)
  })

  it("支援牌 + 角色定义编号 ⇒ 报「支援牌要指定的是被顶替的支援」且不可自动修复", () => {
    const result = validateSupportTarget(CHARACTER)
    expect(result.ok).toBe(false)
    expect(issuePaths(result)).toContain("rules[0].then.target")
    expect(result.issues.some((issue) => issue.message.includes("must be the support being replaced"))).toBe(true)
    expect(result.issues.some((issue) => issue.message.includes("not character 1602"))).toBe(true)
    // 删掉 target 只会放宽匹配面（变成支援区满时任意顶替），不是机械修复
    expect(result.issues.every((issue) => issue.repairable !== true)).toBe(true)
  })

  it("支援牌 + 未定义编号 ⇒ 报「不是已定义的支援牌」，与角色腿的文案不同", () => {
    const result = validateSupportTarget(999999)
    expect(result.ok).toBe(false)
    expect(result.issues.some((issue) => issue.message.includes("is not a defined support card"))).toBe(true)
    expect(result.issues.every((issue) => issue.repairable !== true)).toBe(true)
  })

  it("支援牌不再走「无逐目标候选」腿（combatFood 文案不出现）", () => {
    for (const target of [OTHER_SUPPORT, CHARACTER, 999999]) {
      const result = validateSupportTarget(target)
      expect(result.issues.some((issue) => issue.message.includes("has no per-target candidates"))).toBe(false)
    }
  })

  it("假 ctx 的 playCard 候选：支援实体经 defIdByEntityId 映射后能匹配数字 target", () => {
    // 构造候选：打 321020、targetIds 里放支援实体 -500027（引擎支援区满时的顶替候选形态）
    const candidate = {
      action: {
        $case: "playCard",
        value: { cardId: -1, cardDefinitionId: SUPPORT_CARD, targetIds: [-500027], willBeEffectless: false },
      },
      requiredCost: [],
      autoSelectedDice: [],
      validity: 0,
      preview: [],
      isFast: false,
    } as unknown as RpcAction
    const spec: Parameters<typeof candidateMatchesSpec>[0] = {
      action_case: "playCard",
      card_def_id: SUPPORT_CARD,
      target: OTHER_SUPPORT,
    }
    const withSupport = fakeMatchContext(new Map([[-500027, OTHER_SUPPORT]]))
    const charOnly = fakeMatchContext(new Map())
    expect(candidateMatchesSpec(spec, candidate, withSupport, skillTypeIndex)).toBe(true)
    // 对照：映射里没有支援实体（= 旧的 buildMatchContext）⇒ 同一候选匹配不到（R4 的失败模式）
    expect(candidateMatchesSpec(spec, candidate, charOnly, skillTypeIndex)).toBe(false)
  })
})

function fakeMatchContext(defIdByEntityId: ReadonlyMap<number, number>): ActionMatchContext {
  return {
    gameData: data,
    opponentCharacterIds: new Set<number>(),
    opponentActiveId: undefined,
    defIdByEntityId,
    selfHandCardDefIds: new Map<number, number>(),
  }
}

// 语料文件缺失时明确失败（fixture 是本轮审计的证据来源，不静默跳过）
it("fixture：真实语料文件存在且至少取到一个 action 决策点", () => {
  expect(existsSync(CORPUS_FILE)).toBe(true)
  expect(slates.length).toBeGreaterThan(0)
})
