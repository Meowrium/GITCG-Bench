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
 * `plan:evolve-v3 --execute`（`v3-me-mental`）的**真实整合夹具**
 * （只给 `v3-population-cli-integration.test.ts` 用）。
 *
 * ## 与既有测试的分工
 *
 * 算子/调度各自的判据在 `v3-population-*.test.ts` 里；`v3-population-dispatch.test.ts` 用
 * **注入 transport** 钉住适配器的 argv 契约。本夹具只负责"把真实 `evolveV3({ execute: true })`
 * 跑起来所需的东西"：真实输入目录、阶段分发的 loopback 端点、真实模型回复。
 * **不定义任何端口、不复制算子实现、不预写任何产物。**
 *
 * ## 三条纪律
 *
 * 1. **不注入最终产物**：模型回复由脚本按**真实提示词协议**即时给出（author 三轮是
 *    `route_compare → draft → final`，错误的裸计划会被生产侧按协议错误烧掉一轮），写盘一律走
 *    生产代码自己的路径；
 * 2. **不正式用 H**：夹具不读 `finalAnalysisSeedsOf` / `heldoutSeedsOf`，也不给任何 H 端口；
 * 3. **固定 rng / runId**：`runId` 由本文件**离线搜索**确定——使 NE 代的算子抽样落在
 *    `mutate`（reflect 快环）而不是 `crossover`，这样脚本化回复只需覆盖一条算子协议；
 *    搜索是纯函数（`mutateOnlyRunIdOf`），每次调用都复核，不靠"记住某个值"。
 *
 * ## 预算口径（比"实战 32 场"窄，但每条判据都真的在跑）
 *
 * `buildV3SmokeInputs` 以 **per=32** 生成种子池：每个 E/V 池因此有 **16 个冻结 raw seed**
 * （Me 的 Q=16 / C=32 容量腿要的正是这个数），且构造期的 `estimate` 与真预算门同源。
 * 随后**显式改写** `config.crn.gamesPerOpponentPerRound = 4`：CRN 局数只决定"每对手每轮
 * 实际打几场"，与池容量（16 个 seed）解耦，于是
 *
 * - 训练 Q/C 仍按 16 场 / 32 场终计数跑（容量 16 seed × 1 训练对手 = 16 对）；
 * - 公共参照与 rating 只按 `per/2 = 2` 个 seed 抽种（容量腿只要求 `rawSeeds ≥ per/2`）；
 * - Me 的预算门是 `v3PopulationCostScheduleOf` 的**保守上界**：g0 120 + 演化代 176 + 评级 24
 *   = 320 场（`bound: "conservative-upper"`、`precision: "exact"`），远低于 caps.games。
 *
 * 这是**离线验收**的规模，不是实战口径：实战仍按 32 场/对手/轮。
 */

import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { buildSkillOwnerIndex } from "../action-ref-provenance.js"
import { v3ActorOpponentsOf } from "./v3-actors.js"
import {
  buildV3SmokeInputs,
  V3_SMOKE_DEFAULT_MODEL,
  V3_SMOKE_KEY_CARD,
  V3_SMOKE_OUR_DECK,
  type V3SmokeInputs,
} from "../../../../scripts/ops/v3-smoke-inputs.js"
import type { V3ConfigV1, V3PopulationV1 } from "./v3-config.js"
import { mulberry32Of, pcAtOf } from "./v3-population-cycle.js"
import {
  forbiddenPoolTokenOf,
  measureWordsOf,
  rawThoughtMarkerOf,
  V3_THOUGHT_SUMMARY_MAX_WORDS,
  V3_THOUGHT_SUMMARY_MIN_WORDS,
} from "./v3-population-history.js"
import { startMockLlm, type MockLlm, type ScriptedReply } from "./v3-mock-llm.js"

// ── 规模常量 ──────────────────────────────────────────────────────────────

/**
 * 构造期 per：**只为种子池容量**（`seedsPerPool = per/2 = 16`）。
 *
 * Me 的 `confirmGames=32` 需要 `32/2 = 16` 个 raw seed × 训练对手数(1) 的配对容量，
 * 所以池必须按 per≥32 生成；实战每轮每对手局数另行由 {@link V3_CLI_GAMES_PER_OPPONENT} 钉住。
 */
export const V3_CLI_FROZEN_GAMES_PER_OPPONENT = 32
/** 冻结后每池的 raw seed 数（= `V3_CLI_FROZEN_GAMES_PER_OPPONENT / 2`） */
export const V3_CLI_RAW_SEEDS_PER_POOL = V3_CLI_FROZEN_GAMES_PER_OPPONENT / 2
/**
 * 本次离线验收的**实际** CRN 局数（每对手每轮）。
 *
 * 与 {@link V3_CLI_RAW_SEEDS_PER_POOL} 解耦后：训练 Q/C 容量仍由 16 个 raw seed 支撑，
 * 公参/rating 只抽 `per/2 = 2` 个 seed，墙钟显著下降。per=4 是偶数 ≥2，过 CRN 语义门。
 */
export const V3_CLI_GAMES_PER_OPPONENT = 4

/**
 * 等预算 caps（离线验收用；**不是实战授权**）。
 *
 * games 取 1400：Me 臂的门是种群日程的保守上界（本配置 320 场），留足余量是为了这次
 * 离线验收在"确有下界之上"跑完而不被 caps 截断；等预算对照不得静默截断。
 * calls=120 覆盖 3 个 General 候选 × 3 轮 + 每进化对手一棵 Single × 3 轮 + 1 次
 * mutation × 3 轮（本臂 15 次）并留余量；tokens 取 32M 是因为每次派发的预留上界是
 * `input 上界 + max_tokens(65536)`，几十次派发就会吃掉数 M。
 */
export const V3_CLI_CAPS = { games: 1400, calls: 120, tokens: 32_000_000 } as const

/** 小种群参数：n0=3（k≥3≤n0 的最小可行值）、npop=1（每代一个子代，最快跑完）。 */
export const V3_CLI_POPULATION: V3PopulationV1 = {
  n0: 3,
  npop: 1,
  k: 3,
  neRounds: 1,
  meRounds: 1,
  pcStart: 0.7,
  pcEnd: 0.5,
}

/** 离线复现入口：种子熵由该字符串派生（同一字符串 ⇒ 逐字节相同的池） */
export const V3_CLI_DETERMINISTIC_SEED = "wp3-cli-integration-1"

// ── 算子抽样的确定性（选一个"必然走 mutate"的 runId）────────────────────────

/** `runV3PopulationCycle` 的 rng 缺省种子：`parseInt(sha256(runId).slice(0, 8), 16)`（同源） */
export function populationRngSeedOf(runId: string): number {
  return Number.parseInt(createHash("sha256").update(runId).digest("hex").slice(0, 8), 16)
}

/** NE 代第 0 个子代的算子抽样结果（与 `pickOperatorOf` 同判据：`rand < pc` ⇒ crossover） */
export function firstOperatorDrawOf(runId: string): { readonly pc: number; readonly draw: number; readonly operator: "crossover" | "mutate" } {
  const pc = pcAtOf(V3_CLI_POPULATION, 0, Math.max(1, V3_CLI_POPULATION.neRounds) * Math.max(1, V3_CLI_POPULATION.npop))
  const draw = mulberry32Of(populationRngSeedOf(runId))()
  return { pc, draw, operator: draw < pc ? "crossover" : "mutate" }
}

/** runId 前缀（候选在这里面搜；搜不到就 fail closed，绝不退化成"随便一个"） */
const RUN_ID_PREFIX = "cli-int-"
const RUN_ID_SEARCH_LIMIT = 64

/**
 * 选一个**必然让 NE 代走 `mutate`** 的 `runId`。
 *
 * 为什么需要它：`crossover` 的回复必须逐单元声明父代来源，而父代是**已被 CLI 定稿**的树
 * （planId 内容寻址），夹具无法在不读盘的前提下静态构造合法声明。走 `mutate`（reflect 快环）
 * 则只需要 patch/final 协议，回复与父代无关。`pc=0.7` ⇒ 约 30% 的 runId 满足条件。
 */
export function mutateOnlyRunIdOf(startIndex = 1): { readonly runId: string; readonly pc: number; readonly draw: number } {
  for (let index = startIndex; index <= startIndex + RUN_ID_SEARCH_LIMIT; index++) {
    const runId = `${RUN_ID_PREFIX}${index}`
    const sampled = firstOperatorDrawOf(runId)
    if (sampled.operator === "mutate") return { runId, pc: sampled.pc, draw: sampled.draw }
  }
  throw new Error(
    `连续 ${RUN_ID_SEARCH_LIMIT} 个 ${RUN_ID_PREFIX}* runId 的算子抽样都落在 crossover：`
      + "夹具无法静态构造合法的双父声明，请换前缀（本函数只做离线搜索，不猜算子）",
  )
}

// ── 雷鹤牌组的**真实**事实（openers / 技能一律从分享码与版本数据推导，不假设） ─────

/** 版本数据里的角色定义（只取本文件用到的两个字段） */
interface CharacterLike {
  readonly skills?: readonly { readonly id?: unknown; readonly initiativeSkillConfig?: unknown }[]
}

export interface V3CliDeckFacts {
  readonly deckCode: string
  readonly gameVersion: string
  /** 分享码解码出的 3 个角色 defId（顺序即解码顺序） */
  readonly characters: readonly number[]
  /** 三个**不同**首发角色（= 三个候选各自的进攻轴）；每个都断言在本副牌里 */
  readonly openers: readonly [number, number, number]
  /** 角色 defId → 它的**主动技能** defId（带 `initiativeSkillConfig`，`useSkill` 只接受这些） */
  readonly initiativeSkills: Readonly<Record<number, readonly number[]>>
  /** 己方关键牌（真实牌组里的卡；`hand.hasCard.<id>` 可判） */
  readonly keyCard: number
}

/**
 * 从**真实分享码 + 版本数据**推导牌组事实。
 *
 * 三条都 fail closed，绝不用"看起来像"的 id：① 分享码必须解出 3 名角色；② 每个角色必须有
 * ≥2 个主动技能（`route_compare` 的一条轴上至少两步 `useSkill`，且两条轴的动作线必须不同）；
 * ③ 选中的技能必须由 `buildSkillOwnerIndex`（生产判据）认领到该角色。
 */
export function deckFactsOf(deckCode: string, gameVersion: string): V3CliDeckFacts {
  let decoded: { characters?: unknown; cards?: unknown } | null = null
  try {
    decoded = DEFAULT_ASSETS_MANAGER.decode(deckCode) as { characters?: unknown; cards?: unknown } | null
  } catch (error) {
    throw new Error(`分享码无法解码：${deckCode}（${error instanceof Error ? error.message : String(error)}）`)
  }
  const characters = Array.isArray(decoded?.characters) ? (decoded.characters as number[]) : []
  if (characters.length !== 3) {
    throw new Error(`分享码必须解出 3 名角色，实为 ${characters.length}：${deckCode}`)
  }
  const cards = Array.isArray(decoded?.cards) ? (decoded.cards as number[]) : []
  if (!cards.includes(V3_SMOKE_KEY_CARD)) {
    throw new Error(`关键牌 ${V3_SMOKE_KEY_CARD} 不在本副牌里：${deckCode}`)
  }

  const data = getData(gameVersion as Parameters<typeof getData>[0])
  const byId = new Map<number, CharacterLike>()
  for (const [definitionId, definition] of (data.characters ?? []) as Iterable<[number, CharacterLike]>) {
    byId.set(definitionId, definition)
  }
  const skillOwner = buildSkillOwnerIndex(data as never)
  const initiativeSkills: Record<number, number[]> = {}
  for (const defId of characters) {
    const character = byId.get(defId)
    const skills = (character?.skills ?? [])
      .flatMap((skill) => (typeof skill.id === "number" && skill.initiativeSkillConfig ? [skill.id] : []))
    if (skills.length < 2) {
      throw new Error(
        `角色 ${defId} 只有 ${skills.length} 个主动技能，不足 route_compare 的一条轴（需 ≥2 步 useSkill）：`
          + "本夹具不伪造技能 id",
      )
    }
    for (const skill of skills) {
      const owner = skillOwner.get(skill)
      if (owner === undefined || owner.kind !== "character" || owner.ownerDefId !== defId) {
        throw new Error(
          `技能 ${skill} 未被生产判据认领到角色 ${defId}（实际 ${JSON.stringify(owner)}）：拒绝使用来源不明的动作`,
        )
      }
    }
    initiativeSkills[defId] = skills
  }
  const [first, second, third] = characters as [number, number, number]
  if (first === second || second === third || first === third) {
    throw new Error(`三个首发角色必须互不相同：${characters.join(", ")}`)
  }
  return {
    deckCode,
    gameVersion,
    characters: [...characters],
    openers: [first, second, third],
    initiativeSkills,
    keyCard: V3_SMOKE_KEY_CARD,
  }
}

// ── 模型自述文本（公共设计说明 TH / mutationSummary）─────────────────────────

/** 未命中任何被拒形态的整句片段（英文；避开 CoT 词表与 V/H 词表） */
const THOUGHT_SENTENCES: readonly string[] = [
  "This tree treats the opening as a tempo problem instead of a resource problem: the first active character is picked because its elemental application lands one action earlier than the alternatives.",
  "That single action of initiative is what the rest of the plan is built to convert, so every later rule is written to spend dice only when the conversion is still available.",
  "The top rule fires the elemental skill while there is enough dice to pay for it and the active character still holds the aura that makes the follow-up hit harder.",
  "A second rule keeps a normal attack as the fallback line, because a cheap attack that preserves the aura is better than an expensive play that consumes it without a payoff.",
  "The closing rule ends the turn as soon as no rule can still change the board, which stops the plan from burning dice on actions that cannot be converted into damage.",
  "The plan expects to lose when the opponent forces an early switch: the aura is dropped before the payoff, and the remaining dice cannot restart the sequence inside the same turn.",
  "It also expects to lose against decks that answer the first skill with a fast reaction, because the tempo the tree pays for is exactly the action the answer removes.",
  "The trade-off is deliberate: a slower, safer opening would keep more dice, but it would also hand the opponent the first conversion window of the game.",
  "Everything here is written from the deck's own cards and skills, so a reader can re-derive why each rule exists without seeing any game log or any numeric evaluation result.",
  "The intent of the tree is therefore narrow and readable: open on tempo, convert once, and stop spending when the conversion is gone.",
]

/**
 * 组装一份**合法**的公共设计说明（TH）：200–300 计量词、无 CoT 标记、无 V/H 痕迹。
 *
 * 逐句累加到下限以上，并在返回前用**生产判据**（`measureWordsOf` 等）复核；任何一条不达标就
 * 抛错——绝不放宽到"差不多够 200 词"。
 */
export function publicDesignNoteOf(): string {
  const parts: string[] = []
  for (const sentence of THOUGHT_SENTENCES) {
    parts.push(sentence)
    const words = measureWordsOf(parts.join(" "))
    if (words >= V3_THOUGHT_SUMMARY_MIN_WORDS) break
  }
  const text = parts.join(" ")
  const words = measureWordsOf(text)
  if (words < V3_THOUGHT_SUMMARY_MIN_WORDS || words > V3_THOUGHT_SUMMARY_MAX_WORDS) {
    throw new Error(
      `夹具的 TH 计量词 ${words} 不在 ${V3_THOUGHT_SUMMARY_MIN_WORDS}–${V3_THOUGHT_SUMMARY_MAX_WORDS}`
        + "（口径 measureWordsOf）；请调整 THOUGHT_SENTENCES，而不是放宽判据",
    )
  }
  const marker = rawThoughtMarkerOf(text)
  if (marker !== undefined) throw new Error(`夹具的 TH 命中思维链标记 ${marker}`)
  const forbidden = forbiddenPoolTokenOf(text)
  if (forbidden !== undefined) throw new Error(`夹具的 TH 含 V/H 池痕迹 ${forbidden}`)
  return text
}

/**
 * `mutationSummary`：**2–4 句**、≥20 字符（判据在 `v3MutationSummaryIssues`）。
 *
 * 刻意把数字写成英文单词：`"3."` 这种写法会被句末标点统计当成一句的结束，句数就漂了。
 */
export const V3_CLI_MUTATION_SUMMARY =
  "Raised the dice gate on the opening rule from three to four, so the tree stops firing the skill on minimal hands."
  + " The intent layer now settles for a normal attack when the elemental skill is unaffordable."

// ── 真实回复：author 的三轮协议 + reflect 的 patch 协议 ────────────────────────

/** 一条 `route_compare` 轴（V3 条件多轴声明；形状取自 `v2-route-compare.ts` 的 V3 校验） */
function routeAxisOf(input: {
  readonly id: string
  readonly keyCard?: number
  readonly actions: readonly { readonly kind: "useSkill"; readonly defId: number }[]
  readonly opener: number
}): Record<string, unknown> {
  return {
    id: input.id,
    ...(input.keyCard !== undefined ? { keyCard: input.keyCard } : {}),
    actions: input.actions.map((action) => ({ kind: action.kind, defId: action.defId })),
    r1Dice: {
      start: 8,
      shared: [],
      branch: [{ on: "开局战技", dice: 3 }],
      totalSpent: 3,
      end: 5,
    },
    r1EndEnergy: [{ characterDefId: input.opener, energy: 1 }],
    rationale: `轴 ${input.id}：先用 ${input.opener} 的元素技能把附着挂在场上`,
    tradeoff: `轴 ${input.id} 放弃当回合两点骰，换取下一回合的行动权`,
  }
}

/**
 * 首轮 `route_compare` 回复（`--evolution-v3 --turns 3` 的**第一轮必须是它**）。
 *
 * 两条轴的动作线不同（主轴用首发角色的两个技能，分支把第二步换成同副牌另一个角色的技能），
 * 关键牌取本副牌里真实存在的卡；否则生产侧判"叉是空的"并烧掉一轮。
 */
function routeCompareReplyOf(facts: V3CliDeckFacts, openerIndex: number): ScriptedReply {
  const opener = facts.openers[openerIndex]!
  const own = facts.initiativeSkills[opener]!
  const otherCharacter = facts.openers[(openerIndex + 1) % facts.openers.length]!
  const other = facts.initiativeSkills[otherCharacter]!
  const mainFirst = own[0]!
  const mainSecond = own[1]!
  const branchSecond = other[0]!
  return {
    content: JSON.stringify({
      action: "route_compare",
      sharedPrefix: [],
      mainAxis: routeAxisOf({
        id: "main",
        opener,
        actions: [{ kind: "useSkill", defId: mainFirst }, { kind: "useSkill", defId: mainSecond }],
      }),
      branches: [
        routeAxisOf({
          id: "branch-a",
          opener,
          keyCard: facts.keyCard,
          actions: [{ kind: "useSkill", defId: mainFirst }, { kind: "useSkill", defId: branchSecond }],
        }),
      ],
    }),
  }
}

/**
 * 一棵**原生 V2** General 树：全局链两条 + **非空意图层**（局部规则 + 出边）。
 *
 * 为什么这么小：夹具的职责是让生产链路真的跑起来，不是策略质量。但意图层必须**真合规**：
 * - 每个 intent 至少有一条局部规则或一条出边（`intentStructuralIssues` 的 empty-shell 闸）；
 * - 出边 `to` 必须指向本计划的 intent（边闭合性），同源优先级唯一；
 * - 局部规则与全局规则同一 schema（`dice.total` / `self.active.defId` / `hand.hasCard.<真实卡>`
 *   都是真字段，不是编出来的字段名）；
 * - 只有 setup 给 `entry_when` 真条件、pivot 缺省恒真 ⇒ 不会命中"两个恒真入口互相遮蔽"；
 * - setup 有出边、pivot 有入边 ⇒ 两个 intent 都不是孤立意图。
 *
 * 规则只用**真实技能 id**，且第一条在 R1 可求值（`dice.total >= 3` + 3 费元素技能），满足
 * artifact-quality 的 `initial-action-unexecutable` 闸；最后一条是无条件 `declareEnd`（G3）。
 */
function planOf(input: {
  readonly facts: V3CliDeckFacts
  readonly opener: number
  readonly skill: number
  /**
   * 意图层 pivot 规则用的技能（**必须是具体的真实技能**）。
   *
   * 为什么不能用 `skill_type: "normal_attack"` 这种泛化 catch-all：strictV2IntentGuards 的 G2
   * 会判"意图内泛化普攻兜底会遮蔽全局规则"（真实报错原文：`intents[1].rules[0].then:
   * strictV2IntentGuards(G2): generic normal_attack catch-all in intent "pivot" without
   * summon/status/aura synergy shadows global rules`）。
   */
  readonly pivotSkill: number
  readonly opponent: { readonly kind: "unknown_deck" } | { readonly kind: "known_deck"; readonly deckCode: string }
  readonly inheritOpening: boolean
  readonly author: string
}): Record<string, unknown> {
  const keyCardField = `hand.hasCard.${input.facts.keyCard}`
  return {
    version: "GamePlanV2",
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: input.author,
    context: {
      deckCode: input.facts.deckCode,
      opponent: input.opponent,
      gameVersion: input.facts.gameVersion,
    },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.3, keyThreats: [] },
    opening: {
      // Single 层留空以**继承** General 首发：原样重述会被 portfolioCrossLayerIssues 判 blocking
      chooseActive: input.inheritOpening
        ? []
        : [{ characterDefId: input.opener, reason: "首发铺元素附着" }],
      mulligan: [],
      reroll: [],
    },
    phases: [],
    rules: [
      {
        priority: 10,
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_def_id: input.skill },
        reason: "开局用元素技能挂附着（R1 可求值，成本 3 骰）",
      },
      {
        priority: 90,
        when: [],
        then: { action_case: "declareEnd" },
        reason: "收尾（无规则覆盖时结束回合）",
      },
    ],
    fallback: { policy: "conservative" },
    // 意图层：setup（真入口条件 + 局部规则 + 出边）→ pivot（恒真入口 + 局部规则 + 入边）
    intents: [
      {
        id: "setup",
        label: "抢占场面",
        entry_priority: 2000,
        entry_when: [{ field: keyCardField, op: "==", value: true }],
        rules: [
          {
            priority: 10,
            when: [{ field: "self.active.defId", op: "==", value: input.opener }],
            then: { action_case: "useSkill", skill_def_id: input.skill },
            reason: "首发在场时先开元素技能（意图层局部规则）",
          },
        ],
        next: [
          {
            condition: [{ field: "dice.total", op: ">=", value: 8 }],
            to: "pivot",
            priority: 10,
          },
        ],
      },
      {
        id: "pivot",
        label: "转向消耗",
        entry_priority: 1000,
        rules: [
          {
            priority: 10,
            when: [{ field: "dice.total", op: ">=", value: 2 }],
            // 具体技能（非 skill_type 泛化）：G2 会拒收意图内的泛化普攻兜底
            then: { action_case: "useSkill", skill_def_id: input.pivotSkill },
            reason: "资源见底时用副轴技能占住行动权（意图层局部规则）",
          },
        ],
      },
    ],
  }
}

/** `{"action":"draft"|"final","plan":…}` 命令信封（**裸计划会被协议判错并烧掉一轮**） */
function planCommandReplyOf(input: {
  readonly action: "draft" | "final"
  readonly plan: Record<string, unknown>
  readonly thoughtSummary?: string
}): ScriptedReply {
  return {
    content: JSON.stringify({
      action: input.action,
      plan: input.plan,
      // TH 只在 final 上被采纳（draft 里带的会被忽略；两侧都给最省心）
      ...(input.thoughtSummary !== undefined ? { thoughtSummary: input.thoughtSummary } : {}),
    }),
  }
}

/** 三个候选各自的 General 计划参数（首发角色 / 规则技能 / 作者名都不同 ⇒ 机制指纹不同） */
function candidatePlanOf(facts: V3CliDeckFacts, openerIndex: number): Record<string, unknown> {
  const opener = facts.openers[openerIndex]!
  return planOf({
    facts,
    opener,
    skill: facts.initiativeSkills[opener]![1]!,
    // pivot 用**下一个角色**的具体技能（与 opener 的技能不同 ⇒ 两条局部规则不是同义重复）
    pivotSkill: facts.initiativeSkills[facts.openers[(openerIndex + 1) % facts.openers.length]!]![0]!,
    opponent: { kind: "unknown_deck" },
    inheritOpening: false,
    author: `v3-population-cli-candidate-${openerIndex}`,
  })
}

/** 一个候选的 author 三轮脚本：route_compare → draft → final */
function authorGeneralScriptOf(facts: V3CliDeckFacts, openerIndex: number, thoughtSummary: string): ScriptedReply[] {
  const plan = candidatePlanOf(facts, openerIndex)
  return [
    routeCompareReplyOf(facts, openerIndex),
    planCommandReplyOf({ action: "draft", plan }),
    planCommandReplyOf({ action: "final", plan, thoughtSummary }),
  ]
}

/** 一条 Single 脚本（对手特化；首发留空以继承 General） */
function authorSingleScriptOf(input: {
  readonly facts: V3CliDeckFacts
  readonly opponentDeckCode: string
  readonly openerIndex: number
  readonly thoughtSummary: string
}): ScriptedReply[] {
  const opener = input.facts.openers[input.openerIndex]!
  const plan = planOf({
    facts: input.facts,
    opener,
    skill: input.facts.initiativeSkills[opener]![1]!,
    pivotSkill: input.facts.initiativeSkills[input.facts.openers[(input.openerIndex + 1) % input.facts.openers.length]!]![0]!,
    opponent: { kind: "known_deck", deckCode: input.opponentDeckCode },
    inheritOpening: true,
    author: "v3-population-cli-single",
  })
  return [
    routeCompareReplyOf(input.facts, input.openerIndex),
    planCommandReplyOf({ action: "draft", plan }),
    planCommandReplyOf({ action: "final", plan, thoughtSummary: input.thoughtSummary }),
  ]
}

/**
 * reflect 的 patch 轮（`--patch --turns 3`）：局部修补 General 树的骰闸。
 *
 * `ruleRef` 在 portfolio 模式下必须带层前缀（`general:global:<priority>`）。骰闸只在**成本线
 * 之上**放宽（元素技能 3 费 ⇒ 5 → 4），否则会命中静态 lint 的"suspected cost mistake"。
 */
function patchReplyOf(dice: number): ScriptedReply {
  return {
    content: JSON.stringify({
      action: "patch",
      predictionPostmortem: "首回合骰闸过紧使该规则从未命中，放宽一档应能吃到行动权。",
      ops: [
        {
          op: "revise",
          ruleRef: "general:global:10",
          when: [{ field: "dice.total", op: ">=", value: dice }],
          reason: `perRuleHits=0 且 thenMiss>0：把骰闸放宽到 dice.total>=${dice}，让它有机会触发`,
        },
      ],
    }),
  }
}

/**
 * reflect 的 final 轮：`ruleVerdicts` 必须覆盖**全部** in-scope 规则，否则被弹回。
 *
 * General-only 父代的 in-scope 集合 = 全局规则（`general:global:<p>`）+ General 首发
 * （`general:opening:0`）+ **每个 intent 的局部规则**（`general:intent:<id>:global:<p>`，
 * 即 portfolio 层前缀 `general:` + 意图归因键 `intent:<id>:global:<p>`）。
 * 夹具给的是**整棵树的超集**（生产判据只要求覆盖 changed / zero-hit / evidence 那几类，多给无害）。
 *
 * `mutationSummary` 与 `summary` 是种群适配器要求的模型自述（落 `population.mutation.json`），
 * 二者都由**模型**给，不由代码补写。
 */
function mutateFinalReplyOf(thoughtSummary: string): ScriptedReply {
  return {
    content: JSON.stringify({
      action: "final",
      result: {
        predictionPostmortem: "放宽骰闸后首回合的行动权兑现，首条规则的命中率恢复正常。",
        mutationSummary: V3_CLI_MUTATION_SUMMARY,
        summary: thoughtSummary,
        ruleVerdicts: [
          { ruleRef: "general:global:10", verdict: "revise", justification: "骰闸过紧导致零命中，已放宽一档" },
          { ruleRef: "general:global:90", verdict: "keep", justification: "无条件收尾兜底，不改" },
          { ruleRef: "general:opening:0", verdict: "keep", justification: "首发与首段对照声明一致" },
          { ruleRef: "general:intent:setup:global:10", verdict: "keep", justification: "意图层抢占规则保持不变，本代只动全局骰闸" },
          { ruleRef: "general:intent:pivot:global:10", verdict: "keep", justification: "意图层消耗规则保持不变，本代只动全局骰闸" },
        ],
      },
    }),
  }
}

// Reuse the reply protocol without creating the legacy fixture (which also generates a held-out pool).
export { authorGeneralScriptOf, authorSingleScriptOf, patchReplyOf, mutateFinalReplyOf }

// ── 请求归账（按真实提示词分流；判不出来就记 other 让生产代码报错） ──────────────

export interface V3CliAccounting {
  authorGeneral: number
  authorSingle: number
  reflect: number
  other: number
}

/** `# Opponent deck (known, <deckCode>)` 段（Single 起草独有的真实标记） */
const OPPONENT_DECK_RE = /# Opponent deck \(known, ([^)\s]+)\)/
/** 机制排除表段（`--population-exclude` 的提示词落点；只有 General 起草有） */
const EXCLUSION_SECTION = "# Population mechanism exclusion"
/**
 * mutation 面的 system 段标题（`--population-mutation-note` 独有；见
 * `cli/reflect-population-note.ts#formatPopulationMutationSection`）。
 *
 * 为什么用 system 而不是 user：reflect 的 user 段是"证据 + 工作树"，patch 命令形状与
 * `ruleRef` 的措辞会随实验开关漂移；而这段自述要求是**本旗标独占**的，最稳。
 */
const MUTATION_SYSTEM_SECTION = "# Mutation self-report (accepted final only)"
/** user 段的 reflect 兜底特征（system 未命中时用；判不出来就归 other 让生产代码报错） */
const REFLECT_MARKERS = ["\"action\":\"patch\"", "\"action\": \"patch\"", "predictionPostmortem", "ruleRef"]

/**
 * 由**真实提示词**判定阶段（只用于脚本分发；判不出来就归 `other`）。
 *
 * 判据顺序是刻意的：Single 与 General 的 system 提示词相同（区别只在 user 段），所以先用
 * 各自的 user 段特征分流；mutation 的 system 段是本旗标独占，放最后兜住 reflect。
 */
export function stageOfPrompt(input: {
  readonly systemContent?: string
  readonly userPreview: string
}): "author-general" | "author-single" | "reflect" | "other" {
  if (OPPONENT_DECK_RE.test(input.userPreview)) return "author-single"
  if (input.userPreview.includes(EXCLUSION_SECTION)) return "author-general"
  if ((input.systemContent ?? "").includes(MUTATION_SYSTEM_SECTION)) return "reflect"
  if (REFLECT_MARKERS.some((marker) => input.userPreview.includes(marker))) return "reflect"
  return "other"
}

export interface V3CliFixture {
  readonly root: string
  readonly inputs: V3SmokeInputs
  /** Me 臂清单（写在 `<dir>/manifest-me.json`，由测试喂给 `evolveV3`） */
  readonly configPath: string
  readonly config: V3ConfigV1
  /** 本副牌的**真实**事实（三个 opener / 各自主动技能 / 关键牌） */
  readonly facts: V3CliDeckFacts
  /** NE 代算子抽样（必须落在 mutate，见 {@link mutateOnlyRunIdOf}） */
  readonly operator: { readonly pc: number; readonly draw: number }
  readonly mock: MockLlm
  /** 请求归账：按阶段累计的派发次数（从真实请求里分类） */
  readonly accounting: V3CliAccounting
  /** 测试要用的环境变量（`evolveV3` 的 actors 只读 process.env，测试据此临时设置） */
  readonly env: Readonly<Record<string, string>>
  close(): Promise<void>
}

/** 夹具所需的环境变量：**显式** loopback 端点 + 占位密钥 + 离线数据面（不碰真实凭据） */
export function cliFixtureEnvOf(mock: MockLlm): Record<string, string> {
  return {
    // 作者 CLI 的离线取数面：走 RepositoryAuthorAssets（packages/data 的 CHS JSDoc），零网络
    GI_TCG_AUTHOR_ASSETS: "repository",
    // 显式端点/占位密钥：缺它们 CLI 会回落到 packages/gi-agent/.env 的另一套端点（隐式换供应商）
    OPENAI_BASE_URL: mock.url,
    OPENAI_API_KEY: "offline-test-placeholder-key",
    OPENAI_MODEL: V3_SMOKE_DEFAULT_MODEL,
  }
}

/**
 * 建一份真实夹具：真输入目录 + 按阶段分发的 loopback 端点 + 真实协议回复。
 *
 * 规模：`n0 = k = 3 / npop = 1 / rounds = 1`、单训练对手 + 两公参、Q=16 / C=32、
 * per=4（池按 per=32 冻结，见文件头预算口径）。
 */
export async function createV3CliFixture(): Promise<V3CliFixture> {
  const root = mkdtempSync(join(tmpdir(), "v3-pop-cli-"))
  const chosen = mutateOnlyRunIdOf()
  const inputs = await buildV3SmokeInputs({
    outRoot: root,
    runId: chosen.runId,
    rounds: 1,
    // 池容量按 per=32 冻结（每池 16 个 raw seed）；实际 CRN 局数下面改成 4
    gamesPerOpponentPerRound: V3_CLI_FROZEN_GAMES_PER_OPPONENT,
    caps: V3_CLI_CAPS,
    deterministicSeed: V3_CLI_DETERMINISTIC_SEED,
  })
  const facts = deckFactsOf(V3_SMOKE_OUR_DECK, inputs.config.gameVersion)
  const thoughtSummary = publicDesignNoteOf()

  // 本臂清单：池仍按 per=32 冻结（16 个 raw seed/池），但每轮每对手只打 4 场：
  // Q=16/C=32 的容量腿由 16 seed 支撑，公参/rating 只抽 per/2=2 个 seed。
  const config: V3ConfigV1 = {
    ...inputs.config,
    arm: "v3-me-mental",
    population: V3_CLI_POPULATION,
    crn: { gamesPerOpponentPerRound: V3_CLI_GAMES_PER_OPPONENT, seedsFromEvidencePool: true },
    notes: "离线验收夹具（v3-population-cli-fixture.ts）：loopback 假端点 + 占位密钥 + 固定 runId/种子",
  }
  const configPath = join(inputs.dir, "manifest-me.json")
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8")

  // ── 脚本：三个 General 候选、每个进化对手一棵 Single、一条 mutation ──────────────
  //
  // 会话键必须**区分同一阶段的不同子进程**：mock 的游标绑定在会话键上，若三个候选共用
  // `author-general` 这个键，第二个候选的第一轮就会读到第一个候选的 final。
  // 判据只来自真实提示词（General 的机制排除表段在逐候选变长；Single 带对手牌组段）。
  const accounting: V3CliAccounting = { authorGeneral: 0, authorSingle: 0, reflect: 0, other: 0 }
  /** General 候选的实例序号（每次子进程首个请求 assistant 数为 0 ⇒ 序号 +1） */
  let generalInstance = -1

  // Single 的目标对手牌组：用**生产侧同一判据**（按唯一对手牌组去重，只覆盖 evolutionOpponents；
  // 公共参照是评估面，不产 Single 层）。
  const singleDeckCodes = v3ActorOpponentsOf(config).map((opponent) => opponent.deckCode)
  const singleScripts: Record<string, readonly ScriptedReply[]> = {}
  for (const [index, deckCode] of singleDeckCodes.entries()) {
    singleScripts[`author-single:${deckCode}`] = authorSingleScriptOf({
      facts,
      opponentDeckCode: deckCode,
      openerIndex: index % facts.openers.length,
      thoughtSummary,
    })
  }

  const generalScripts: Record<string, readonly ScriptedReply[]> = {}
  for (let index = 0; index < V3_CLI_POPULATION.n0; index++) {
    generalScripts[`author-general:${index}`] = authorGeneralScriptOf(facts, index, thoughtSummary)
  }

  const mock = await startMockLlm({
    replies: {
      ...generalScripts,
      ...singleScripts,
      // mutation 的 patch 轮：两轮放宽骰闸，最后一轮收尾（final 才能落 portfolio）
      reflect: [patchReplyOf(5), patchReplyOf(4), mutateFinalReplyOf(thoughtSummary)],
      // 未识别阶段的兜底：给一个空对象，让生产 CLI 按协议错误**立刻**报出来（不静默伪造）
      other: [{ content: "{}" }],
    },
    sessionKeyOf: ({ systemContent, messages }) => {
      const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
      const assistants = messages.filter((message) => message.role === "assistant").length
      const stage = stageOfPrompt({ systemContent, userPreview: firstUser })
      if (stage === "author-single") {
        accounting.authorSingle += 1
        const deckCode = OPPONENT_DECK_RE.exec(firstUser)?.[1] ?? ""
        return `author-single:${deckCode}`
      }
      if (stage === "author-general") {
        accounting.authorGeneral += 1
        // 一个子进程的第一轮（还没有 assistant 消息）⇒ 换一个候选实例
        if (assistants === 0) generalInstance += 1
        return `author-general:${generalInstance}`
      }
      accounting[stage] += 1
      return stage
    },
  })

  return {
    root,
    inputs,
    configPath,
    config,
    facts,
    operator: { pc: chosen.pc, draw: chosen.draw },
    mock,
    accounting,
    env: cliFixtureEnvOf(mock),
    async close(): Promise<void> {
      await mock.close()
      // 排障用：`KEEP_V3_POP_CLI_ARTIFACTS=1` 时保留临时目录，便于读生产侧的逐条拒绝理由
      if (process.env.KEEP_V3_POP_CLI_ARTIFACTS !== "1") rmSync(root, { recursive: true, force: true })
      else process.stdout.write(`\n[v3-pop-cli] artifacts kept at ${root}\n`)
    },
  }
}
