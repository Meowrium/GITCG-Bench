// Copyright (C) 2024-2025 Guyutongxue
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
 * 纯数据层：从卡组代码解码角色与卡牌，提取描述、技能、费用、标签、
 * 衍生物效果及 DSL 源码。不包含任何启发式分析或先验判断。
 *
 * createDeckContext 是轻量级的——不计算 trigger chain、combo clock、
 * zone pressure 等启发式中间产物，仅提供喂给 LLM 的原始事实数据。
 */

import { DEFAULT_ASSETS_MANAGER, getAllNamesSync, type AssetsManager } from "@gi-tcg/assets-manager"
import type { DeckDataActionCardInfo, DeckDataCharacterInfo } from "@gi-tcg/assets-manager"
import { getDslSourcesByIds, getCharacterSkillSources } from "./dsl-source-extractor"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PlayCostData {
  type: string
  count: number
}

export interface CharacterSkillData {
  name: string
  type: string
  description: string
  playCost: PlayCostData[]
  hidden: boolean
}

interface CharacterFullInfo {
  id: number
  name: string
  elements: string[]
  weapon: string | null
  nations: string[]
  hp: number
  maxEnergy: number
  skills: CharacterSkillData[]
}

interface CardDescriptionData {
  description: string
  playingDescription?: string
  playCost: PlayCostData[]
  meaningfulTags: string[]
  /**
   * 同一份版本数据里这条记录的原始 `GCG_CARD_*` 类型。
   * 行动牌表（`DeckData.actionCards`）缺条目时，卡牌类别只能从这里取；
   * 两边都拿不到就必须落 `unknown`，不允许猜成事件。
   */
  rawType?: string
  /** 同一份版本数据里的原始 tags：行动牌表缺条目时用于 subtype 判定 */
  rawTags: string[]
}

export interface DeckCharacterInfo {
  id: number
  name: string
  elements: string[]
  weapon: string | null
  nations: string[]
}

export interface DeckCharacterFullInfo {
  id: number
  name: string
  elements: string[]
  weapon: string | null
  nations: string[]
  hp: number
  maxEnergy: number
  skills: CharacterSkillData[]
}

/**
 * 行动牌类别。`unknown` 是显式的「拿不到类型」，不是事件的同义词：
 * 静默把未知卡归到 `event` 会让 prompt 与下游（牌表 slot、卡面表）把装备/支援当事件牌。
 */
export type DeckCardKind = "equipment" | "event" | "support" | "unknown"

export interface DeckCardInfo {
  id: number
  name: string
  type: DeckCardKind
  subtype: string
  tags: string[]
  relatedCharacterId: number | null
  relatedCharacterTag: string | null
  description: string
  playingDescription?: string
  playCost: PlayCostData[]
  meaningfulTags: string[]
}

export interface DeckContext {
  deckCode: string
  characters: DeckCharacterInfo[]
  characterFullInfo: DeckCharacterFullInfo[]
  cards: DeckCardInfo[]
  entityDescriptions: Map<string, string>
  generatedHandCardDescriptions: Map<string, string>
  characterNames: string[]
  cardNames: string[]
  summary: DeckSummary
  /**
   * 类别无法确定的卡牌 id（同一份版本数据里既没有行动牌表条目，也没有 `GCG_CARD_*` 原始类型）。
   * 这些卡在 prompt 里标成 `unknown/未知`，并在生成上下文时告警，绝不按事件兜底。
   */
  unmappedCardIds: number[]
  /** DSL 源码块：角色 id → 该角色的技能源码数组（含角色定义本身在末尾） */
  characterDslSources?: Map<number, string[]>
  /** DSL 源码块：卡牌 id → 该卡的 builder DSL 源码（去 JSDoc 精简） */
  cardDslSources?: Map<number, string>
}

export interface MatchupContext {
  deckA: DeckContext
  deckB: DeckContext
}

interface DeckSummary {
  elementCounts: Record<string, number>
  nations: string[]
  equipmentCount: number
  eventCount: number
  supportCount: number
  /** 类别未知的卡牌数（仅当数据缺条目时 > 0；不并进 eventCount） */
  unknownCount: number
  talentCount: number
  weaponCount: number
  artifactCount: number
  resonanceCount: number
  supportSubtypes: Record<string, number>
  cardFrequencies: Array<{
    name: string
    count: number
  }>
}

// ---------------------------------------------------------------------------
// Label maps
// ---------------------------------------------------------------------------

const SKILL_TYPE_LABELS: Record<string, string> = {
  GCG_SKILL_TAG_A: "普通攻击",
  GCG_SKILL_TAG_E: "元素战技",
  GCG_SKILL_TAG_Q: "元素爆发",
  GCG_SKILL_TAG_PASSIVE: "被动技能",
  GCG_SKILL_TAG_VEHICLE: "战技",
}

const COST_TYPE_LABELS: Record<string, string> = {
  GCG_COST_DICE_CRYO: "冰",
  GCG_COST_DICE_HYDRO: "水",
  GCG_COST_DICE_PYRO: "火",
  GCG_COST_DICE_ELECTRO: "雷",
  GCG_COST_DICE_ANEMO: "风",
  GCG_COST_DICE_GEO: "岩",
  GCG_COST_DICE_DENDRO: "草",
  GCG_COST_DICE_VOID: "无色",
  GCG_COST_DICE_OMNI: "万能",
  GCG_COST_DICE_ALIGNED: "同色",
  GCG_COST_DICE_SAME: "同色",
  GCG_COST_ENERGY: "充能",
  GCG_COST_LEGEND: "秘传",
}

const MEANINGFUL_TAG_MAP: Record<string, string> = {
  GCG_TAG_TALENT: "天赋",
  GCG_TAG_LEGEND: "秘传",
  GCG_TAG_FOOD: "料理",
  GCG_TAG_SLOWLY: "战斗行动",
  GCG_TAG_QUICKLY: "快速行动",
  GCG_TAG_NON_DISCOVERABLE: "不可发现",
  GCG_TAG_RESONANCE: "元素共鸣",
  GCG_TAG_WEAPON: "武器",
  GCG_TAG_WEAPON_BOW: "弓",
  GCG_TAG_WEAPON_CLAYMORE: "双手剑",
  GCG_TAG_WEAPON_CATALYST: "法器",
  GCG_TAG_WEAPON_POLE: "长柄武器",
  GCG_TAG_WEAPON_SWORD: "单手剑",
  GCG_TAG_ARTIFACT: "圣遗物",
  GCG_TAG_ALLY: "伙伴",
  GCG_TAG_PLACE: "场地",
  GCG_TAG_ITEM: "道具",
  GCG_TAG_VEHICLE: "战技",
  GCG_TAG_ADVENTURE_PLACE: "冒险场地",
}

const MEANINGFUL_ENTITY_TAG_MAP: Record<string, string> = {
  GCG_TAG_IMMUNE_FREEZING: "免疫冻结",
  GCG_TAG_IMMUNE_CONTROL: "免疫控制",
  GCG_TAG_FORBIDDEN_ATTACK: "禁止攻击",
  GCG_TAG_SHEILD: "护盾",
  GCG_TAG_DENDRO_PRODUCE: "草元素产物",
  GCG_TAG_VEHICLE: "战技",
  GCG_TAG_NON_DISCOVERABLE: "不可发现",
  GCG_TAG_SUB_HURT: "减伤",
  GCG_TAG_DISABLE: "禁用",
}

const HINT_TYPE_LABELS: Record<string, string> = {
  GCG_HINT_PYRO: "火",
  GCG_HINT_HYDRO: "水",
  GCG_HINT_CRYO: "冰",
  GCG_HINT_ELECTRO: "雷",
  GCG_HINT_ANEMO: "风",
  GCG_HINT_GEO: "岩",
  GCG_HINT_DENDRO: "草",
  GCG_HINT_PHYSICAL: "物理",
  GCG_HINT_HEAL: "治疗",
  GCG_HINT_NONE: "无",
}

const ELEMENT_TAGS: Record<string, string> = {
  GCG_TAG_ELEMENT_CRYO: "冰",
  GCG_TAG_ELEMENT_HYDRO: "水",
  GCG_TAG_ELEMENT_PYRO: "火",
  GCG_TAG_ELEMENT_ELECTRO: "雷",
  GCG_TAG_ELEMENT_ANEMO: "风",
  GCG_TAG_ELEMENT_GEO: "岩",
  GCG_TAG_ELEMENT_DENDRO: "草",
}

const WEAPON_TAGS: Record<string, string> = {
  GCG_TAG_WEAPON_BOW: "弓",
  GCG_TAG_WEAPON_CLAYMORE: "双手剑",
  GCG_TAG_WEAPON_CATALYST: "法器",
  GCG_TAG_WEAPON_POLE: "长柄武器",
  GCG_TAG_WEAPON_SWORD: "单手剑",
}

const NATION_TAG_PREFIX = "GCG_TAG_NATION_"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function ensureDataReady(manager: AssetsManager): Promise<void> {
  const preparePromise = manager.prepareForSync()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("prepareForSync timed out")), 60000)
  })
  try {
    await Promise.race([preparePromise, timeoutPromise])
  } finally {
    clearTimeout(timer)
  }
}

function costTypeToLabel(type: string): string {
  return COST_TYPE_LABELS[type] ?? type
}

export function formatPlayCost(costs: PlayCostData[]): string {
  if (costs.length === 0) return ""
  return costs
    .map((c) => `${c.count}${costTypeToLabel(c.type)}`)
    .join("+")
}

function extractMeaningfulTags(tags: string[]): string[] {
  const meaningful: string[] = []
  for (const tag of tags) {
    const label = MEANINGFUL_TAG_MAP[tag]
    if (label) {
      meaningful.push(label)
    }
  }
  return meaningful
}

/**
 * 逐卡取同一版本数据里的原始记录：中文描述、费用、标签，以及判定类别用的原始 `type`。
 * 这里不经过 `DeckData.actionCards`，所以类别判定不会因为那张表的过滤逻辑而整片丢失。
 */
async function getCardDescriptions(cardIds: number[], manager: AssetsManager): Promise<Map<number, CardDescriptionData>> {
  const result = new Map<number, CardDescriptionData>()
  const uniqueIds = [...new Set(cardIds)]
  try {
    await ensureDataReady(manager)
  } catch {
    return result
  }
  for (const id of uniqueIds) {
    try {
      const data = manager.getDataSync(id) as unknown as Record<string, unknown> | undefined
      if (!data) continue
      const rawPlayCost = Array.isArray(data.playCost)
        ? (data.playCost as Array<Record<string, unknown>>).map((c) => ({
            type: typeof c.type === "string" ? c.type : "",
            count: typeof c.count === "number" ? c.count : 0,
          }))
        : []
      const rawTags = Array.isArray(data.tags) ? data.tags as string[] : []
      result.set(id, {
        description: typeof data.description === "string" ? data.description as string : "",
        playingDescription: typeof data.playingDescription === "string" ? data.playingDescription as string : undefined,
        playCost: rawPlayCost,
        meaningfulTags: extractMeaningfulTags(rawTags),
        rawType: typeof data.type === "string" ? data.type as string : undefined,
        rawTags,
      })
    } catch {
      // Card data not available; skip description
    }
  }
  return result
}

/** 技能抽取结果：喂给 prompt 的技能列表 + 技能 rawDescription 里的结构化 C 引用 ID */
interface CharacterSkillExtraction {
  skills: CharacterSkillData[]
  /** `$[C<id>]` 引用的实体 ID，按技能出现顺序去重（含不展示的被动技能） */
  entityRefIds: number[]
}

/** 官方数据用 `$[C<id>]` 指向同一版本数据里的另一条目（状态、召唤物等）。 */
const SKILL_C_REF_PATTERN = /\$\[C(\d+)\]/g

/**
 * 取出技能 rawDescription 中的结构化 C 引用 ID。
 * 引用自带 ID，因此不需要经过名字表，也就不存在同名条目跨版本串位的问题。
 */
function extractSkillCRefIds(rawDescription: string): number[] {
  const ids: number[] = []
  for (const match of rawDescription.matchAll(SKILL_C_REF_PATTERN)) {
    const id = Number.parseInt(match[1], 10)
    if (!Number.isSafeInteger(id) || id <= 0 || ids.includes(id)) continue
    ids.push(id)
  }
  return ids
}

function getCharacterSkills(characterId: number, manager: AssetsManager): CharacterSkillExtraction {
  try {
    const data = manager.getDataSync(characterId) as unknown as Record<string, unknown>
    const skills = data?.skills
    if (!Array.isArray(skills)) return { skills: [], entityRefIds: [] }
    // 引用取自该角色的全部技能（含不展示的被动技能）：它们同样会附属状态/召唤物
    const entityRefIds: number[] = []
    for (const s of skills as Array<Record<string, unknown>>) {
      if (typeof s.rawDescription !== "string") continue
      for (const id of extractSkillCRefIds(s.rawDescription)) {
        if (!entityRefIds.includes(id)) entityRefIds.push(id)
      }
    }
    const seen = new Set<string>()
    const visibleSkills = skills.map((s: Record<string, unknown>) => ({
      name: typeof s.name === "string" ? s.name : "",
      type: typeof s.type === "string" ? (SKILL_TYPE_LABELS[s.type] ?? s.type) : "",
      description: typeof s.description === "string" ? s.description : typeof s.rawDescription === "string" ? s.rawDescription : "",
      playCost: Array.isArray(s.playCost)
        ? (s.playCost as Array<Record<string, unknown>>).map((c) => ({
            type: typeof c.type === "string" ? c.type : "",
            count: typeof c.count === "number" ? c.count : 0,
          }))
        : [],
      hidden: typeof s.hidden === "boolean" ? s.hidden : false,
    })).filter((s) => {
      if ((!s.name && !s.description) || s.description.includes("D__KEY__")) return false
      if (s.hidden) return false
      const key = `${s.type}「${s.name}」`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return { skills: visibleSkills, entityRefIds }
  } catch {
    return { skills: [], entityRefIds: [] }
  }
}

function extractEntityNamesFromDescriptions(descriptions: Map<number, CardDescriptionData>): Set<string> {
  const names = new Set<string>()
  const bracketPattern = /「([^」]+)」/g
  const summonPattern = /(?:召唤|生成)\s*(?:\d+(?:个(?:独立的|额外的)?|点))?\s*「?([^「」，、。\s\d个点]{2,10}?)」?(?:[。，、\s）)）(]|$)/g
  const handCardPattern = /生成手牌([\u4e00-\u9fff]{2,10})(?:[，。、\s（）()）\]]|$)/g
  const listPattern = /从(.+?)中随机生成/g
  for (const desc of descriptions.values()) {
    const fullText = desc.description + (desc.playingDescription ?? "")
    for (const match of fullText.matchAll(bracketPattern)) {
      names.add(match[1].replace(/[「」]/g, ""))
    }
    for (const match of fullText.matchAll(summonPattern)) {
      const name = match[1].trim().replace(/[「」]/g, "").replace(/^手牌\s*/, "")
      for (const part of name.split(/和|与/)) {
        const trimmed = part.trim()
        if (trimmed.length >= 2) {
          names.add(trimmed)
        }
      }
    }
    for (const match of fullText.matchAll(handCardPattern)) {
      const name = match[1].trim().replace(/[「」]/g, "")
      if (name.length >= 2) {
        names.add(name)
      }
    }
    for (const match of fullText.matchAll(listPattern)) {
      const listContent = match[1]
      for (const item of listContent.split(/[、，,]/)) {
        const trimmed = item.replace(/[「」]/g, "").trim()
        if (trimmed.length >= 2) {
          names.add(trimmed)
        }
      }
    }
  }
  return names
}

function extractEntityNamesFromSkills(skills: CharacterSkillData[]): Set<string> {
  const names = new Set<string>()
  const bracketPattern = /「([^」]+)」/g
  const summonPattern = /(?:召唤|生成)\s*(?:\d+(?:个(?:独立的|额外的)?|点))?\s*「?([^「」，、。\s\d个点]{2,10}?)」?(?:[。，、\s）)）(]|$)/g
  const handCardPattern = /生成手牌([\u4e00-\u9fff]{2,10})(?:[，。、\s（）()）\]]|$)/g
  for (const skill of skills) {
    for (const match of skill.description.matchAll(bracketPattern)) {
      names.add(match[1].replace(/[「」]/g, ""))
    }
    for (const match of skill.description.matchAll(summonPattern)) {
      const name = match[1].trim().replace(/[「」]/g, "").replace(/^手牌\s*/, "")
      for (const part of name.split(/和|与/)) {
        const trimmed = part.trim()
        if (trimmed.length >= 2) {
          names.add(trimmed)
        }
      }
    }
    for (const match of skill.description.matchAll(handCardPattern)) {
      const name = match[1].trim().replace(/[「」]/g, "")
      if (name.length >= 2) {
        names.add(name)
      }
    }
  }
  return names
}

// ---------------------------------------------------------------------------
// 实体描述：结构化 C 引用（优先）与描述名字回退
// ---------------------------------------------------------------------------

interface EntityDescriptionRecord {
  id: number
  name: string
  text: string
}

const ENTITY_TYPE_LABELS: Record<string, string> = {
  GCG_CARD_SUMMON: "召唤物",
  GCG_CARD_ONSTAGE: "战斗状态",
}

/**
 * 把一条实体数据格式化成一则实体描述。
 * 结构化引用路径与描述名字回退路径共用本函数，同一实体无论从哪条路径进入，
 * 文本形状都一致，便于逐字对照。
 */
function formatEntityDescription(data: Record<string, unknown>, displayName: string): string | null {
  if (!displayName) return null
  const description = typeof data.description === "string" ? data.description : ""
  if (!description) return null
  const playingDescription = typeof data.playingDescription === "string" ? data.playingDescription : undefined
  const typeLabel = typeof data.type === "string" ? (ENTITY_TYPE_LABELS[data.type] ?? "状态") : "状态"
  const metaParts: string[] = []
  if (typeof data.remainAfterDie === "boolean" && data.remainAfterDie) {
    metaParts.push("角色阵亡后保留")
  }
  if (typeof data.hidden === "boolean" && data.hidden) {
    metaParts.push("隐藏")
  }
  if (typeof data.buffType === "string" && data.buffType === "GCG_STATE_BUFF_NEGATIVE") {
    metaParts.push("负面")
  }
  if (typeof data.hintType === "string" && data.hintType) {
    const hintLabel = HINT_TYPE_LABELS[data.hintType] ?? ""
    if (hintLabel) {
      metaParts.push(`${hintLabel}伤害`)
    }
  }
  const entityTags = Array.isArray(data.tags)
    ? (data.tags as string[]).filter((t) => t in MEANINGFUL_ENTITY_TAG_MAP).map((t) => MEANINGFUL_ENTITY_TAG_MAP[t])
    : []
  if (entityTags.length > 0) {
    metaParts.push(...entityTags)
  }
  const metaSuffix = metaParts.length > 0 ? ` [${metaParts.join("，")}]` : ""
  let full = `${displayName}（${typeLabel}${metaSuffix}）: ${description}`
  if (playingDescription) {
    full += `\n  ${displayName}（持续效果）: ${playingDescription}`
  }
  return full
}

/** 同名实体只保留信息更全（更长）的一条，使结果不随遍历顺序抖动。 */
function setEntityDescription(entityDescriptions: Map<string, string>, name: string, text: string): void {
  const existing = entityDescriptions.get(name)
  if (!existing || text.length > existing.length) {
    entityDescriptions.set(name, text)
  }
}

/**
 * 按 ID 解析实体描述（用同一版本 AssetsManager 的数据）。
 * 只接受 category === "entities" 的条目；数据里查不到的 ID、其它类别
 * （行动牌、角色、技能等）一律跳过，不做名字猜测。
 */
function resolveEntityDescriptionsByRefIds(refIds: readonly number[], manager: AssetsManager): EntityDescriptionRecord[] {
  const records: EntityDescriptionRecord[] = []
  const seenIds = new Set<number>()
  for (const id of refIds) {
    if (seenIds.has(id)) continue
    seenIds.add(id)
    let data: Record<string, unknown>
    try {
      data = manager.getDataSync(id) as unknown as Record<string, unknown>
    } catch {
      continue
    }
    if (!data || data.category !== "entities") continue
    const dataName = typeof data.name === "string" ? data.name.trim() : ""
    const displayName = dataName || (manager.getNameSync(id) ?? "").trim()
    const text = formatEntityDescription(data, displayName)
    if (!text) continue
    records.push({ id, name: displayName, text })
  }
  return records
}

/**
 * 生成实体描述表：
 * 1) 先用技能 rawDescription 里的结构化 C 引用（同一版本、按 ID 直取）；
 * 2) 再用旧的描述名字回退路径补齐——结构化引用已经给出的名字/ID 不被覆盖，
 *    避免同名条目跨版本串位，也避免同一实体重复出现。
 */
async function resolveEntityDescriptions(
  entityRefIds: readonly number[],
  entityNames: Set<string>,
  manager: AssetsManager,
): Promise<{ entityDescriptions: Map<string, string>, generatedHandCardDescriptions: Map<string, string> }> {
  const entityDescriptions = new Map<string, string>()
  const generatedHandCardDescriptions = new Map<string, string>()

  const structuralNames = new Set<string>()
  const structuralIds = new Set<number>()
  for (const record of resolveEntityDescriptionsByRefIds(entityRefIds, manager)) {
    structuralNames.add(record.name)
    structuralIds.add(record.id)
    setEntityDescription(entityDescriptions, record.name, record.text)
  }

  if (entityNames.size === 0) return { entityDescriptions, generatedHandCardDescriptions }
  const normalizedNames = new Set<string>()
  for (const name of entityNames) {
    normalizedNames.add(name)
    normalizedNames.add(name.replace(/[「」]/g, ""))
  }
  const allNames = getAllNamesSync(manager.language)
  const nameToId = new Map<string, number>()
  for (const [idStr, name] of Object.entries(allNames)) {
    const normalized = (name as string).replace(/[「」]/g, "")
    if (normalizedNames.has(normalized)) {
      nameToId.set(normalized, parseInt(idStr, 10))
    }
  }
  for (const [normalizedName, id] of nameToId) {
    // 结构化引用已经给出该名字或该 ID 的事实，保留结构化那份
    if (structuralNames.has(normalizedName) || structuralIds.has(id)) continue
    try {
      const data = manager.getDataSync(id) as unknown as Record<string, unknown>
      const category = data?.category
      if (category === "entities") {
        const text = formatEntityDescription(data, normalizedName)
        if (text) {
          setEntityDescription(entityDescriptions, normalizedName, text)
        }
      } else if (category === "action_cards") {
        const tags = Array.isArray(data.tags) ? data.tags as string[] : []
        if (!tags.includes("GCG_TAG_NON_DISCOVERABLE")) continue
        if (generatedHandCardDescriptions.has(normalizedName)) continue
        const desc = typeof data.description === "string" ? data.description : ""
        const playingDesc = typeof data.playingDescription === "string" ? data.playingDescription : undefined
        const playCost = Array.isArray(data.playCost)
          ? (data.playCost as Array<Record<string, unknown>>).map((c) => ({
              type: typeof c.type === "string" ? c.type : "",
              count: typeof c.count === "number" ? c.count : 0,
            }))
          : []
        const labelParts: string[] = []
        if (tags.includes("GCG_TAG_TALENT")) labelParts.push("天赋")
        if (tags.includes("GCG_TAG_SLOWLY")) labelParts.push("战斗行动")
        else if (tags.includes("GCG_TAG_QUICKLY")) labelParts.push("快速行动")
        if (playCost.length > 0) {
          const costStr = playCost.map((c: {type: string; count: number}) => `${c.count}${costTypeToLabel(c.type)}`).join("+")
          labelParts.push(costStr)
        }
        const label = labelParts.length > 0 ? `（${labelParts.join("，")}）` : ""
        if (desc) {
          let full = `${normalizedName}${label}: ${desc}`
          if (playingDesc) {
            full += `\n  ${normalizedName}（持续效果）: ${playingDesc}`
          }
          generatedHandCardDescriptions.set(normalizedName, full)
        }
      }
    } catch {
      // 单个实体数据获取失败，跳过
    }
  }
  return { entityDescriptions, generatedHandCardDescriptions }
}

// ---------------------------------------------------------------------------
// Mapping helpers
// ---------------------------------------------------------------------------

function mapCharacterInfo(id: number, metadata: DeckDataCharacterInfo | undefined, manager: AssetsManager): DeckCharacterInfo {
  const tags = metadata?.tags || []

  return {
    id,
    name: manager.getNameSync(id) || `Character-${id}`,
    elements: tags.filter((tag) => tag in ELEMENT_TAGS).map((tag) => ELEMENT_TAGS[tag]!),
    weapon: tags.find((tag) => tag in WEAPON_TAGS)
      ? WEAPON_TAGS[tags.find((tag) => tag in WEAPON_TAGS)!]!
      : null,
    nations: tags
      .filter((tag) => tag.startsWith(NATION_TAG_PREFIX))
      .map((tag) => tag.slice(NATION_TAG_PREFIX.length).toLowerCase()),
  }
}

/**
 * 卡牌类别与副类型。
 *
 * 类别优先取行动牌表（`DeckData.actionCards`）的条目；该表缺条目时回退到同一份版本数据里
 * 这条记录自己的 `GCG_CARD_*` 类型。两条来源都拿不到时返回 `unknown`——**不再默认 event**：
 * 静默把装备/支援并进事件牌，会让 prompt 的「装备/事件/支援」分档与下游 slot 全部错位。
 */
function mapCardInfo(
  id: number,
  metadata: DeckDataActionCardInfo | undefined,
  raw: CardDescriptionData | undefined,
  manager: AssetsManager,
): Omit<DeckCardInfo, "description" | "playingDescription" | "playCost" | "meaningfulTags"> {
  const rawTags = raw?.rawTags ?? []
  const tags = metadata?.tags && metadata.tags.length > 0 ? metadata.tags : rawTags
  const type = mapCardType(metadata?.type ?? raw?.rawType)

  return {
    id,
    name: manager.getNameSync(id) || `Card-${id}`,
    type,
    subtype: mapCardSubtype(type, tags),
    tags,
    relatedCharacterId: metadata?.relatedCharacterId ?? null,
    relatedCharacterTag: metadata?.relatedCharacterTag ?? null,
  }
}

function mapCardType(type?: string): DeckCardKind {
  switch (type) {
    case "GCG_CARD_MODIFY":
      return "equipment"
    case "GCG_CARD_ASSIST":
      return "support"
    case "GCG_CARD_EVENT":
      return "event"
    default:
      return "unknown"
  }
}

function mapCardSubtype(type: DeckCardKind, tags: string[]): string {
  if (type === "equipment") {
    if (tags.includes("GCG_TAG_TALENT")) return "天赋"
    if (tags.includes("GCG_TAG_WEAPON")) return "武器"
    if (tags.includes("GCG_TAG_ARTIFACT")) return "圣遗物"
    return "装备"
  }

  if (type === "support") {
    if (tags.includes("GCG_TAG_ALLY")) return "伙伴"
    if (tags.includes("GCG_TAG_PLACE")) return "场地"
    if (tags.includes("GCG_TAG_ITEM")) return "道具"
    return "支援"
  }

  if (type === "event") {
    if (tags.includes("GCG_TAG_RESONANCE")) return "元素共鸣"
    if (tags.includes("GCG_TAG_FOOD")) return "料理"
    if (tags.includes("GCG_TAG_LEGEND")) return "秘传"
    return "事件"
  }

  return "未知"
}

function summarizeDeck(characters: DeckCharacterInfo[], cards: DeckCardInfo[]): DeckSummary {
  const elementCounts = countValues(characters.flatMap((character) => character.elements))
  const nations = [...new Set(characters.flatMap((character) => character.nations))]
  const supportSubtypes = countValues(
    cards.filter((card) => card.type === "support").map((card) => card.subtype),
  )
  const cardFrequencies = Object.entries(countValues(cards.map((card) => card.name)))
    .map(([name, count]) => ({ name, count }))
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name, "zh-CN"))

  return {
    elementCounts,
    nations,
    equipmentCount: cards.filter((card) => card.type === "equipment").length,
    eventCount: cards.filter((card) => card.type === "event").length,
    supportCount: cards.filter((card) => card.type === "support").length,
    unknownCount: cards.filter((card) => card.type === "unknown").length,
    talentCount: cards.filter((card) => card.subtype === "天赋").length,
    weaponCount: cards.filter((card) => card.subtype === "武器").length,
    artifactCount: cards.filter((card) => card.subtype === "圣遗物").length,
    resonanceCount: cards.filter((card) => card.subtype === "元素共鸣").length,
    supportSubtypes,
    cardFrequencies,
  }
}

const CARD_KIND_GROUP_LABELS: Record<DeckCardKind, string> = {
  equipment: "装备",
  support: "支援",
  event: "事件",
  unknown: "未知",
}

export function groupCardNames(cards: DeckCardInfo[]): Record<string, string[]> {
  const groups = new Map<string, Map<string, number>>()

  for (const card of cards) {
    const group = `${CARD_KIND_GROUP_LABELS[card.type]}-${card.subtype}`
    if (!groups.has(group)) groups.set(group, new Map())
    const cardCounts = groups.get(group)!
    cardCounts.set(card.name, (cardCounts.get(card.name) ?? 0) + 1)
  }

  const result: Record<string, string[]> = {}
  for (const [group, cardCounts] of groups) {
    result[group] = [...cardCounts.entries()].map(([name, count]) =>
      count > 1 ? `${name}×${count}` : name,
    )
  }

  return result
}

function countValues(values: string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((result, value) => {
    result[value] = (result[value] || 0) + 1
    return result
  }, {})
}

export function formatCounts(values: Record<string, number>): string {
  return Object.entries(values)
    .map(([key, count]) => `${key}x${count}`)
    .join("、")
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

// ---------------------------------------------------------------------------
// Context creation
// ---------------------------------------------------------------------------

export async function createDeckContext(deckCode: string, manager: AssetsManager = DEFAULT_ASSETS_MANAGER): Promise<DeckContext> {
  const decoded = manager.decode(deckCode) as {
    characters: number[]
    cards: number[]
  }
  const deckData = await manager.getDeckData()

  await ensureDataReady(manager)

  const characters = decoded.characters.map((id) =>
    mapCharacterInfo(id, deckData.characters.get(id), manager),
  )

  // 技能 rawDescription 的结构化 C 引用 ID：按角色顺序、技能顺序去重收集
  const skillEntityRefIds: number[] = []
  const characterFullInfo = decoded.characters.map((id) => {
    const info = mapCharacterInfo(id, deckData.characters.get(id), manager)
    const { skills, entityRefIds } = getCharacterSkills(id, manager)
    for (const refId of entityRefIds) {
      if (!skillEntityRefIds.includes(refId)) skillEntityRefIds.push(refId)
    }
    let hp = 10
    let maxEnergy = 3
    try {
      const rawData = manager.getDataSync(id) as unknown as Record<string, unknown>
      if (typeof rawData.hp === "number") hp = rawData.hp
      if (typeof rawData.maxEnergy === "number") maxEnergy = rawData.maxEnergy
    } catch {}
    return { ...info, hp, maxEnergy, skills }
  })

  const allCardData = await getCardDescriptions(decoded.cards.filter((id) => id !== 0), manager)

  const cards = decoded.cards
    .filter((id) => id !== 0)
    .map((id) => {
      const desc = allCardData.get(id)
      const info = mapCardInfo(id, deckData.actionCards.get(id), desc, manager)
      return {
        ...info,
        description: desc?.description ?? "",
        playingDescription: desc?.playingDescription,
        playCost: desc?.playCost ?? [],
        meaningfulTags: desc?.meaningfulTags ?? [],
      }
    })

  // 类别拿不到时必须显式暴露：静默归到 event 会让 prompt 与下游 slot 一起错。
  const unmappedCardIds = [...new Set(cards.filter((card) => card.type === "unknown").map((card) => card.id))]
  if (unmappedCardIds.length > 0) {
    console.warn(
      `[deck-context] 无法确定卡牌类别（既无行动牌表条目，也无 GCG_CARD_* 原始类型）：` +
        `${unmappedCardIds.join("、")}；这些卡已标记为 unknown，不再按事件兜底。`,
    )
  }

  const entityNames = extractEntityNamesFromDescriptions(allCardData)
  for (const ch of characterFullInfo) {
    const skillEntityNames = extractEntityNamesFromSkills(ch.skills)
    for (const name of skillEntityNames) {
      entityNames.add(name)
    }
  }
  const { entityDescriptions, generatedHandCardDescriptions } = await resolveEntityDescriptions(skillEntityRefIds, entityNames, manager)

  // DSL 源码（角色技能 + 行动牌），用于 prompt 双通道
  const uniqueCardIds = [...new Set(cards.map((c) => c.id))]
  let cardDslSources = new Map<number, string>()
  let characterDslSources = new Map<number, string[]>()
  // vitest 环境下跳过 DSL 全量扫描（1784 文件读取会触发 Node worker OOM）
  const isTestEnv = typeof process !== "undefined" && !!process.env.VITEST
  if (!isTestEnv) {
    try {
      const charSkillEntries = await Promise.all(
        characterFullInfo.map(async (ch) => [ch.id, await getCharacterSkillSources(ch.id)] as const),
      )
      cardDslSources = await getDslSourcesByIds(uniqueCardIds)
      for (const [id, srcs] of charSkillEntries) {
        if (srcs.length > 0) characterDslSources.set(id, srcs)
      }
    } catch {
      // DSL 源码不可用（如 data/src 不可达），静默降级
    }
  }

  return {
    deckCode,
    characters,
    characterFullInfo,
    cards,
    entityDescriptions,
    generatedHandCardDescriptions,
    characterNames: characters.map((character) => character.name),
    cardNames: cards.map((card) => card.name),
    summary: summarizeDeck(characters, cards),
    unmappedCardIds,
    characterDslSources,
    cardDslSources,
  }
}

export function createMatchupContext(deckA: DeckContext, deckB: DeckContext): MatchupContext {
  return { deckA, deckB }
}
