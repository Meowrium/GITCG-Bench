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
 * 动作身份的**存在性/可接受性**判定（单一真值源：`route_compare` 的静态校验、
 * `autoRepairPlan` 的死规则清理、`validateGamePlan` 的 `then.card_def_id` 腿共用）。
 *
 * 要解决的问题：出牌动作的 `card_def_id` 此前只有"在不在本副牌"一条判据，于是**引擎造牌**
 * 一旦以具体 defId 写进计划就被当成死规则删掉/拒收——而它的确可能打出（v6.3.0 里
 * 刻晴的星斗归位 14032 会 `createHandCard(雷楔 114031)`，雷楔本身可打出并立刻换入刻晴
 * 使用星斗归位）。反过来，"写得像一个 id 但其实不存在"的必须继续拒绝。
 *
 * **`obtainable` 不是判据**（这条是踩过的坑）：它只表示"是否进入泛生成池"
 * （core 的 `allCardDefinitions` 用它过滤随机生成池）。雷楔 114031 自己就是
 * `.undiscoverable()`（`obtainable === false`），却被 14032 点名生成。用 `obtainable`
 * 拒绝会把这类合法外牌误杀；用 `obtainable === true` 把某张表内牌说成"已证明有来源"
 * 同样越权。因此本模块**根本不读 `obtainable`**，也不为任何角色或卡写特例。
 *
 * 三类结论与纪律：
 * ① `nonexistent` / `not-playable`：可判定的硬错误，**不放行**（绝不把不存在的 id 当通过）。
 * ② `known-action-card`：版本表里确有、且属于可打出的行动牌三类，但不在本副牌里。
 *    **只证明"这确实是一张行动牌"，不证明本副牌能拿到它** ⇒ 恒为 `sourceVerified: false`
 *    （未验证来源），调用方可以接受，但必须显式标注未验证，**绝不宣称可执行**。
 * ③ `missing-context`：连版本词表都没有 ⇒ 存在性无法判定，**维持旧拒绝**（宁拒不误放）。
 */

/** 版本数据里"能作为 playCard 打出的行动牌"三类实体（`EntityType` 的子集） */
export const ACTION_CARD_ENTITY_TYPES: ReadonlySet<string> = new Set(["eventCard", "equipment", "support"])

/**
 * 一次卡引用的来源类别：
 * - `deck`：本副牌的牌之一（来源确定，不验证当前是否可打出）；
 * - `known-action-card`：版本表里确有、且是可打出的行动牌，但不在本副牌（**来源未验证**：
 *   可能由本副牌某张牌/某个技能生成，也可能拿不到；不构成"可执行"证明）；
 * - `not-playable`：版本表里有，但不是行动牌（状态 / 召唤物 / 战斗状态等），`playCard`
 *   永远打不出来；
 * - `nonexistent`：版本表里查无此 id；
 * - `missing-context`：调用方没给版本词表，存在性与类别都不可判定。
 */
export type CardRefClass = "deck" | "known-action-card" | "not-playable" | "nonexistent" | "missing-context"

/** 卡引用判定结果 */
export interface CardRefProvenance {
  defId: number
  cls: CardRefClass
  /** 该 id 在版本表里的实体类型（`missing-context` / `nonexistent` 时为 null） */
  entityType: string | null
  /** 这里只检查牌的身份和来源，不判断手牌、费用或当前是否合法。 */
  executionVerified: false
  /** 是否**可以接受**（不阻塞）：`deck` / `known-action-card` */
  acceptable: boolean
  /**
   * 来源是否已验证：只有 `deck` 为 true。
   * `known-action-card` 恒 false —— 它只证明"表里确有这张行动牌"，不证明本副牌能生成它。
   */
  sourceVerified: boolean
  /** 面向模型的单行说明（英文，与既有 issue 文案同风格；`deck` 时为空串） */
  note: string
}

/** 判定所需的版本词表（结构类型，便于纯单元测试用普通 Map 合成） */
export interface CardVocabulary {
  readonly entities: ReadonlyMap<number, { readonly type?: unknown }>
  /**
   * 词表版本标签（写进说明文案）。版本不明时调用方必须标明，例如
   * `"${CURRENT_VERSION} (bundled latest, run not pinned via --game-version)"`。
   */
  readonly versionLabel: string
  /** true = 词表不是本 run 钉死的版本（缺省随包 latest）⇒ 存在性只作参考 */
  readonly versionUnknown: boolean
}

/** 版本标签里的固定提示（版本不明时必须出现，供 issue 文案与测试断言引用） */
export const VERSION_UNKNOWN_TAG = "version unspecified"

/** 归类一次 `playCard` / `elementalTuning` 的 `card_def_id`。 */
export function classifyCardRef(
  defId: number,
  opts: { deckCards: ReadonlySet<number>; vocab?: CardVocabulary | undefined },
): CardRefProvenance {
  if (opts.deckCards.has(defId)) {
    return { defId, cls: "deck", entityType: null, executionVerified: false, acceptable: true, sourceVerified: true, note: "" }
  }
  const vocab = opts.vocab
  if (vocab === undefined) {
    return {
      defId,
      cls: "missing-context",
      entityType: null,
      executionVerified: false,
      acceptable: false,
      sourceVerified: false,
      note: `card ${defId} is not one of your deck's cards and no version card table was supplied, so its existence cannot be verified: rejected (do not write ids you cannot locate in a version's card table)`,
    }
  }
  const versionNote = vocab.versionUnknown ? ` (${VERSION_UNKNOWN_TAG}: existence checked against ${vocab.versionLabel}, not against this run's pinned version)` : ""
  const def = vocab.entities.get(defId)
  if (def === undefined) {
    return {
      defId,
      cls: "nonexistent",
      entityType: null,
      executionVerified: false,
      acceptable: false,
      sourceVerified: false,
      note: `card ${defId} does not exist in ${vocab.versionLabel}${versionNote}, so no playCard action can ever match it`,
    }
  }
  const entityType = typeof def.type === "string" ? def.type : null
  if (entityType === null || !ACTION_CARD_ENTITY_TYPES.has(entityType)) {
    return {
      defId,
      cls: "not-playable",
      entityType,
      executionVerified: false,
      acceptable: false,
      sourceVerified: false,
      note: `defId ${defId} is ${entityType === null ? "not a card definition" : `a ${entityType}, not an action card`} in ${vocab.versionLabel}${versionNote}, so it can never be played as a card`,
    }
  }
  return {
    defId,
    cls: "known-action-card",
    entityType,
    executionVerified: false,
    acceptable: true,
    sourceVerified: false,
    note: `card ${defId} is a ${entityType} in ${vocab.versionLabel}${versionNote} but is NOT one of your deck's cards: it can only be played if this deck's own cards/skills generate it in hand, which is unverified here — treat it as a declared intent only, never as a proven executable play`,
  }
}

/**
 * 技能归属类别：
 * - `deck-character`：本副牌角色携带的**主动技能**（带 `initiativeSkillConfig`，即能作为
 *   `useSkill` 执行的那些）；
 * - `other-character`：版本表里存在、但归属不在本副牌的角色技能（引擎只为出战角色产候选）；
 * - `card-skill`：由牌的实体携带的 `playCard` 技能（不是角色主动技能，`useSkill` 不接受）；
 * - `nonexistent`：版本表里不存在，或存在但没有主动配置（被动 / 子技能不是合法动作）；
 * - `missing-context`：没有版本词表。
 */
export type SkillRefClass = "deck-character" | "other-character" | "card-skill" | "nonexistent" | "missing-context"

/** 技能归属（只收带 `initiativeSkillConfig` 的技能；与 fields.ts 的求值索引同判据） */
export interface SkillOwnerIndex {
  readonly get: (defId: number) => { readonly kind: "character" | "card"; readonly ownerDefId: number } | undefined
}

/** 技能引用判定结果 */
export interface SkillRefProvenance {
  defId: number
  cls: SkillRefClass
  /** 归属角色 defId（`card-skill` 时为持牌实体 defId；其余为 null） */
  ownerDefId: number | null
  acceptable: boolean
  note: string
}

/** 归类一次 `useSkill` 的 `skill_def_id`（只判归属，不判"这一步此刻能否真的执行"） */
export function classifySkillRef(
  defId: number,
  opts: { deckCharacters: ReadonlySet<number>; skillOwner?: SkillOwnerIndex | undefined },
): SkillRefProvenance {
  const index = opts.skillOwner
  if (index === undefined) {
    return {
      defId,
      cls: "missing-context",
      ownerDefId: null,
      acceptable: false,
      note: `skill ${defId} cannot be checked against a version skill table, so its owner cannot be verified: rejected`,
    }
  }
  const owner = index.get(defId)
  if (owner === undefined) {
    return {
      defId,
      cls: "nonexistent",
      ownerDefId: null,
      acceptable: false,
      note: `skill ${defId} is not a playable skill in this version (useSkill only accepts a skill carrying an initiative cost; a passive / sub-skill is never a legal action)`,
    }
  }
  if (owner.kind === "card") {
    return {
      defId,
      cls: "card-skill",
      ownerDefId: owner.ownerDefId,
      acceptable: false,
      note: `skill ${defId} is a card skill carried by entity ${owner.ownerDefId}; useSkill only accepts character skills`,
    }
  }
  if (!opts.deckCharacters.has(owner.ownerDefId)) {
    return {
      defId,
      cls: "other-character",
      ownerDefId: owner.ownerDefId,
      acceptable: false,
      note: `skill ${defId} belongs to character ${owner.ownerDefId}, which is not in your deck (the engine only offers the active character's skills)`,
    }
  }
  return { defId, cls: "deck-character", ownerDefId: owner.ownerDefId, acceptable: true, note: "" }
}

/** 版本词表的最小结构（`GameData` 可直接传入；`undefined` = 无词表） */
export interface GameDataLike {
  readonly entities: ReadonlyMap<number, unknown>
  readonly characters?: ReadonlyMap<number, unknown> | undefined
}

/**
 * 从版本数据构建技能归属索引（`characters` 先到先得，角色技能优先于实体携带的同 id 技能）。
 *
 * 与 `fields.ts` 的求值索引同一判据：只收 `initiativeSkillConfig` + 整数 id。**never-throw**：
 * 任何畸形定义一律跳过（宁漏不误判）。
 */
export function buildSkillOwnerIndex(data: GameDataLike): SkillOwnerIndex {
  const index = new Map<number, { kind: "character" | "card"; ownerDefId: number }>()
  const addSkills = (skills: unknown, kind: "character" | "card", ownerDefId: number): void => {
    if (!Array.isArray(skills)) return
    for (const raw of skills) {
      if (!raw || typeof raw !== "object") continue
      const skill = raw as { id?: unknown; initiativeSkillConfig?: unknown }
      if (typeof skill.id !== "number" || !Number.isInteger(skill.id) || index.has(skill.id)) continue
      if (!skill.initiativeSkillConfig || typeof skill.initiativeSkillConfig !== "object") continue
      index.set(skill.id, { kind, ownerDefId })
    }
  }
  try {
    for (const [definitionId, character] of data.characters ?? []) {
      if (!character || typeof definitionId !== "number") continue
      addSkills((character as { skills?: unknown }).skills, "character", definitionId)
    }
    for (const [definitionId, entity] of data.entities) {
      if (!entity || typeof definitionId !== "number") continue
      addSkills((entity as { skills?: unknown }).skills, "card", definitionId)
    }
  } catch {
    // never-throw：读不到的部分就不在索引里（该槽位跳过校核）
  }
  return index
}
