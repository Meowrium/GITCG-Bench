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
 * 排查线二 B2：对 plan-oneshot 语料逐条判定死规则。
 *
 * 语料 = output/plan-oneshot 下全部 plan.side0.json / plan.side1.json / portfolio.side0.json。
 * portfolio 自身不带规则：按其 generalPlan / singles[].planRef 解析出计划文件；相对路径
 * 解析不到时（历史产物的 plans/ 目录未随对局保留），回落到同一目录下的 plan.side0.json /
 * plan.side1.json，并在输出里分别计数（resolved / sibling-fallback / unresolved）。
 *
 * 五条必测判据（本文件的命名函数）：
 *   1. judgeTargetAffinity —— then.target 的数字编号必须在该牌的可选目标集合里；
 *   1b. judgeWeaponTargetType —— 武器牌的数字 target 必须是同武器类型的角色（CG-L1-02）；
 *   2. judgeSkillOwner —— skill_def_id 必须属于会出场的角色（我方牌组角色）；
 *   3. judgeCardInDeck —— card_def_id 必须在牌组里；
 *   4. judgeWhenCharacterRefs —— 条件里的角色编号必须在对应牌组的角色表里。
 * 另附若干同源机械判据（动作适用性 / 词表 / 预览过滤），输出里按类别计数。
 *
 * 口径说明（线一 card-target-census 未完成）：
 *   - playCard 的「可选目标集合」按两类近似：卡牌打牌技能没有逐目标候选（与
 *     validate.ts 的 cardHasNoPerTargetCandidates 同一探测：`getTarget(undefined, undefined)`
 *     返回 `[{targets: []}]`）⇒ 任何数字 target 都是死规则；否则取「我方 + 对手角色定义
 *     编号并集」（与 validate.ts 现有 target 归属校验同口径，宁漏不误判）。
 *   - useSkill 的 target 同样取双方角色并集（技能可能指向己方或对手）；
 *   - switchActive 只能是己方角色（引擎只在己方角色里产候选）。
 *
 * 用法：
 *   pnpm exec gnx scripts/audit/capability-gaps/dead-rule-scan.ts [--limit=N] [--out=path]
 */

import { readFile, readdir, writeFile, mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { CURRENT_VERSION, VERSIONS, type GameData, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { DecisionRuleV1, GamePlanV1, WhenConditionV1 } from "../../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { GamePlanV2 } from "../../../src/runtime/plan-oneshot/game-plan-v2.js"

const CORPUS_ROOT = "output/plan-oneshot"
const OUT_FILE = "output/capability-gap-audit-20261023/line2/dead-rules.json"

type AnyPlan = GamePlanV1 | GamePlanV2

interface RuleRef {
  /** 计划内的规则定位：rules[3] / phases[0].rules[2] / intents[id].rules[1] / intents[id].script.steps[2] */
  path: string
  rule: DecisionRuleV1
}

interface DeadRule {
  plan: string
  source: string[]
  rulePath: string
  actionCase: string
  category: string
  detail: string
}

interface CorpusPlan {
  file: string
  sources: string[]
  plan: AnyPlan
}

const CATEGORY_ORDER = [
  "target-on-no-target-card",
  "target-weapon-type-mismatch",
  "target-not-in-deck-characters",
  "target-on-inapplicable-action",
  "target-string-unsupported",
  "skill-unknown",
  "skill-owner-not-in-deck",
  "skill-not-on-useSkill",
  "skill-type-conflicts-skill-def-id",
  "card-not-in-deck",
  "card-not-on-playCard",
  "unknown-card-tag",
  "tag-not-on-playCard",
  "unknown-action-case",
  "unknown-skill-type",
  "preview-filter-on-non-damaging-action",
  "discard-not-on-tuning",
  "when-character-not-in-deck",
  "when-opponent-character-not-in-deck",
  "when-canAfford-skill-not-owned",
] as const
type Category = typeof CATEGORY_ORDER[number]

/** 与 validate.ts:920 同一判定（私有函数，按 BRIEF 要求在本文件重写，不改原文件） */
function cardHasNoPerTargetCandidates(entities: GameData["entities"], defId: number): boolean {
  const def = entities.get(defId)
  if (!def || !Array.isArray(def.skills)) return false
  let sawInitiativeSkill = false
  for (const skill of def.skills) {
    const cfg = (skill as { initiativeSkillConfig?: unknown }).initiativeSkillConfig
    if (!cfg || typeof cfg !== "object") continue
    const getTarget = (cfg as { getTarget?: unknown }).getTarget
    if (typeof getTarget !== "function") continue
    sawInitiativeSkill = true
    try {
      const lists = (getTarget as (state: unknown, skillInfo: unknown) => unknown)(undefined, undefined)
      if (!Array.isArray(lists) || lists.length !== 1) return false
      const first = lists[0] as { targets?: unknown } | null
      if (!first || !Array.isArray(first.targets) || first.targets.length !== 0) return false
    } catch {
      return false
    }
  }
  return sawInitiativeSkill
}

/** 与 validate.ts:211 同判据（只收 initiativeSkillConfig + 整数 id） */function buildSkillOwnerIndex(data: GameData): Map<number, { kind: "character" | "card"; ownerDefId: number }> {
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
    for (const [id, character] of data.characters) {
      if (typeof id !== "number") continue
      addSkills((character as { skills?: unknown }).skills, "character", id)
    }
    for (const [id, entity] of data.entities) {
      if (typeof id !== "number") continue
      addSkills((entity as { skills?: unknown }).skills, "card", id)
    }
  } catch {
    // never-throw：读不到的部分跳过（宁漏不误判）
  }
  return index
}

/**
 * CG-L1-02 判据的武器类型 tag 词表（与 validate.ts 的同一份口径：core `WEAPON_TAGS`
 * 减去 `otherWeapon` —— 装备牌由 `.weapon(type)` 同时打 `weapon` 与具体类型 tag）。
 */
const WEAPON_TYPE_TAGS = ["sword", "claymore", "pole", "bow", "catalyst"] as const
type WeaponTypeTag = (typeof WEAPON_TYPE_TAGS)[number]

/** 与 validate.ts 的 weaponCardType 同判据（不确定即 null ⇒ 跳过该腿，宁漏不误判） */
function weaponCardType(entities: GameData["entities"], defId: number): WeaponTypeTag | null {
  const def = entities.get(defId)
  if (!def || !Array.isArray(def.tags)) return null
  const tags = def.tags.map((tag) => String(tag).toLowerCase())
  if (!tags.includes("weapon")) return null
  const found = WEAPON_TYPE_TAGS.filter((tag) => tags.includes(tag))
  return found.length === 1 ? found[0]! : null
}

const SKILL_TYPE_NAME: Readonly<Record<string, string>> = {
  normal: "normal_attack",
  elemental: "elemental_skill",
  burst: "burst",
}

function buildSkillTypeIndex(data: GameData): Map<number, string> {
  const out = new Map<number, string>()
  for (const character of data.characters.values()) {
    for (const skill of character.skills) {
      const raw = (skill as { skillType?: unknown }).skillType
      const mapped = typeof raw === "string" ? SKILL_TYPE_NAME[raw] : undefined
      if (mapped !== undefined) out.set(skill.id, mapped)
    }
  }
  return out
}

const ACTION_CASES = new Set(["useSkill", "playCard", "switchActive", "declareEnd", "elementalTuning"])
const SKILL_TYPES = new Set(["normal_attack", "elemental_skill", "burst"])
const PREVIEW_ACTION_CASES = new Set(["useSkill", "playCard"])
const TARGET_ACTION_CASES = new Set(["useSkill", "playCard", "switchActive"])

interface DeckFacts {
  selfChars: Set<number>
  oppChars: Set<number>
  cards: Set<number>
}

function decodeDeck(code: string): { characters: number[]; cards: number[] } | null {
  try {
    const decoded = DEFAULT_ASSETS_MANAGER.decode(code) as { characters?: number[]; cards?: number[] }
    if (!Array.isArray(decoded.characters) || !Array.isArray(decoded.cards)) return null
    return { characters: decoded.characters, cards: decoded.cards }
  } catch {
    return null
  }
}

/** 判据 1：数字 target 是否可能被该动作的候选集合匹配 */
function judgeTargetAffinity(
  target: unknown,
  rule: DecisionRuleV1,
  decks: DeckFacts,
  data: GameData,
): { category: Category; detail: string } | null {
  if (target === undefined) return null
  const actionCase = rule.then?.action_case
  if (typeof target === "string") {
    if (target === "opponent.active" || target === "opponent.benched") return null
    return { category: "target-string-unsupported", detail: `target "${target}" 不是 opponent.active / opponent.benched` }
  }
  if (typeof target !== "number" || !Number.isFinite(target)) {
    return { category: "target-string-unsupported", detail: `target 类型 ${typeof target}` }
  }
  if (!TARGET_ACTION_CASES.has(String(actionCase))) {
    return { category: "target-on-inapplicable-action", detail: `${String(actionCase)} 的匹配器不读 target（candidateMatchesSpec 直接拒绝）` }
  }
  if (actionCase === "switchActive") {
    if (!decks.selfChars.has(target)) {
      return { category: "target-not-in-deck-characters", detail: `switchActive target ${target} 不在我方角色表` }
    }
    return null
  }
  if (actionCase === "playCard") {
    const cardId = rule.then?.card_def_id
    if (typeof cardId === "number" && cardHasNoPerTargetCandidates(data.entities, cardId)) {
      return { category: "target-on-no-target-card", detail: `卡 ${cardId} 无逐目标候选（getTarget 返回 [{targets:[]}]），target ${target} 恒不匹配` }
    }
  }
  if (!decks.selfChars.has(target) && !decks.oppChars.has(target)) {
    return { category: "target-not-in-deck-characters", detail: `${String(actionCase)} target ${target} 不在双方角色表` }
  }
  return null
}

/** 判据 1b（CG-L1-02）：武器牌的数字 target 必须是同武器类型的角色 */
function judgeWeaponTargetType(
  rule: DecisionRuleV1,
  decks: DeckFacts,
  data: GameData,
): { category: Category; detail: string } | null {
  if (rule.then?.action_case !== "playCard") return null
  const target = rule.then?.target
  const cardId = rule.then?.card_def_id
  if (typeof target !== "number" || !Number.isFinite(target)) return null
  if (typeof cardId !== "number" || !Number.isFinite(cardId)) return null
  const weaponType = weaponCardType(data.entities, cardId)
  if (weaponType === null) return null
  // 牌组归属由判据 1 负责（这里不重复计数）
  if (!decks.selfChars.has(target) && !decks.oppChars.has(target)) return null
  const character = data.characters.get(target)
  if (character === undefined) return null
  const tags = character.tags.map((tag) => String(tag).toLowerCase())
  if (tags.includes(weaponType)) return null
  return {
    category: "target-weapon-type-mismatch",
    detail: `卡 ${cardId} 是 ${weaponType} 武器，候选只覆盖同武器类型的我方角色；target ${target} 的角色 tag 不含 ${weaponType}`,
  }
}

/** 判据 2：skill_def_id 必须属于会出场的角色（我方牌组角色） */
function judgeSkillOwner(
  rule: DecisionRuleV1,
  decks: DeckFacts,
  owners: ReadonlyMap<number, { kind: "character" | "card"; ownerDefId: number }>,
  skillTypes: ReadonlyMap<number, string>,
): { category: Category; detail: string } | null {
  const skillId = rule.then?.skill_def_id
  if (skillId === undefined) return null
  if (rule.then?.action_case !== "useSkill") {
    return { category: "skill-not-on-useSkill", detail: `action_case=${String(rule.then?.action_case)}，skill_def_id 只在 useSkill 分支求值` }
  }
  const owner = owners.get(skillId)
  if (owner === undefined) return { category: "skill-unknown", detail: `技能 ${skillId} 不在数据词表（无 initiativeSkillConfig）` }
  if (owner.kind !== "character") {
    return { category: "skill-owner-not-in-deck", detail: `技能 ${skillId} 是实体 ${owner.ownerDefId} 携带的牌技能，不是 useSkill 候选` }
  }
  if (!decks.selfChars.has(owner.ownerDefId)) {
    return { category: "skill-owner-not-in-deck", detail: `技能 ${skillId} 属于角色 ${owner.ownerDefId}，不在我方角色表` }
  }
  const declared = rule.then?.skill_type
  if (declared !== undefined && typeof declared === "string") {
    const actual = skillTypes.get(skillId)
    if (actual !== undefined && actual !== declared) {
      return { category: "skill-type-conflicts-skill-def-id", detail: `skill_type=${declared} 与技能 ${skillId} 的实际类型 ${actual} 冲突` }
    }
  }
  return null
}

/** 判据 3：card_def_id 必须在牌组里 */
function judgeCardInDeck(rule: DecisionRuleV1, decks: DeckFacts): { category: Category; detail: string } | null {
  const cardId = rule.then?.card_def_id
  if (cardId === undefined) return null
  if (rule.then?.action_case !== "playCard") {
    return { category: "card-not-on-playCard", detail: `action_case=${String(rule.then?.action_case)}，card_def_id 只在 playCard 分支求值` }
  }
  if (typeof cardId !== "number" || !Number.isFinite(cardId)) {
    return { category: "card-not-in-deck", detail: `card_def_id 类型 ${typeof cardId}` }
  }
  if (!decks.cards.has(cardId)) {
    return { category: "card-not-in-deck", detail: `卡 ${cardId} 不在我方牌组` }
  }
  return null
}

function atomicConditions(when: unknown): Array<{ field: string; op: string; value: unknown }> {
  if (!Array.isArray(when)) return []
  const out: Array<{ field: string; op: string; value: unknown }> = []
  for (const entry of when) {
    if (!entry || typeof entry !== "object") continue
    const raw = entry as Record<string, unknown>
    if (Array.isArray(raw.anyOf)) {
      for (const sub of raw.anyOf) {
        if (!sub || typeof sub !== "object") continue
        const s = sub as Record<string, unknown>
        if (typeof s.field === "string") out.push({ field: s.field, op: String(s.op ?? ""), value: s.value })
      }
      continue
    }
    if (typeof raw.field === "string") out.push({ field: raw.field, op: String(raw.op ?? ""), value: raw.value })
  }
  return out
}

/** 判据 4：条件里的角色编号必须在对应牌组的角色表里 */
function judgeWhenCharacterRefs(rule: DecisionRuleV1, decks: DeckFacts): Array<{ category: Category; detail: string }> {
  const out: Array<{ category: Category; detail: string }> = []
  for (const cond of atomicConditions(rule.when)) {
    let m = /^(self|opponent)\.characters\.(\d+)\./.exec(cond.field)
    if (m) {
      const side = m[1]
      const id = Number(m[2])
      if (side === "self" && !decks.selfChars.has(id)) {
        out.push({ category: "when-character-not-in-deck", detail: `${cond.field} 引用的角色 ${id} 不在我方角色表` })
      } else if (side === "opponent" && decks.oppChars.size > 0 && !decks.oppChars.has(id)) {
        out.push({ category: "when-opponent-character-not-in-deck", detail: `${cond.field} 引用的角色 ${id} 不在对手角色表` })
      }
      continue
    }
    m = /^(self|opponent)\.active\.defId$/.exec(cond.field)
    if (m) {
      const value = cond.value
      if (typeof value === "number" && Number.isFinite(value)) {
        if (m[1] === "self" && !decks.selfChars.has(value)) {
          out.push({ category: "when-character-not-in-deck", detail: `self.active.defId == ${value} 恒假：角色不在我方角色表` })
        } else if (m[1] === "opponent" && decks.oppChars.size > 0 && !decks.oppChars.has(value)) {
          out.push({ category: "when-opponent-character-not-in-deck", detail: `opponent.active.defId == ${value} 恒假：角色不在对手角色表` })
        }
      }
      continue
    }
    m = /^self\.canAfford\.(\d+)\./.exec(cond.field)
    if (m) {
      const skillId = Number(m[1])
      if (!skillIdKnown(skillId)) {
        out.push({ category: "when-canAfford-skill-not-owned", detail: `self.canAfford.${skillId} 的技能不在我方角色表` })
      }
    }
  }
  return out
}

// judgeWhenCharacterRefs 的 canAfford 判据需要 owner 索引；用模块级缓存避免改签名
let skillOwnerCache: ReadonlyMap<number, { kind: "character" | "card"; ownerDefId: number }> | null = null
let selfCharsCache: ReadonlySet<number> | null = null
function skillIdKnown(skillId: number): boolean {
  const owner = skillOwnerCache?.get(skillId)
  if (owner === undefined || selfCharsCache === null) return true
  if (owner.kind !== "character") return true
  return selfCharsCache.has(owner.ownerDefId)
}

function collectRules(plan: AnyPlan): RuleRef[] {
  const refs: RuleRef[] = []
  plan.rules?.forEach((rule, i) => refs.push({ path: `rules[${i}]`, rule }))
  plan.phases?.forEach((phase, i) => {
    phase.rules?.forEach((rule, j) => refs.push({ path: `phases[${i}].rules[${j}]`, rule }))
  })
  const v2 = plan as GamePlanV2
  if (Array.isArray(v2.intents)) {
    v2.intents.forEach((intent) => {
      const id = String(intent?.id ?? "?")
      intent?.rules?.forEach((rule, j) => refs.push({ path: `intents[${id}].rules[${j}]`, rule }))
      const steps = intent?.script?.steps
      if (Array.isArray(steps)) {
        steps.forEach((step, k) => {
          if (step?.then) refs.push({ path: `intents[${id}].script.steps[${k}]`, rule: { priority: k, when: step.checkpoint ?? [], then: step.then, reason: step.reason } as DecisionRuleV1 })
        })
      }
    })
  }
  return refs
}

function extraChecks(rule: DecisionRuleV1, data: GameData): Array<{ category: Category; detail: string }> {
  const out: Array<{ category: Category; detail: string }> = []
  const actionCase = rule.then?.action_case
  if (!ACTION_CASES.has(String(actionCase))) {
    out.push({ category: "unknown-action-case", detail: `action_case=${String(actionCase)}` })
  }
  const skillType = rule.then?.skill_type
  if (skillType !== undefined && !SKILL_TYPES.has(String(skillType))) {
    out.push({ category: "unknown-skill-type", detail: `skill_type=${String(skillType)}` })
  }
  const preview = rule.then?.kills === true || rule.then?.damage_min !== undefined
  if (preview && !PREVIEW_ACTION_CASES.has(String(actionCase))) {
    out.push({ category: "preview-filter-on-non-damaging-action", detail: `${String(actionCase)} 的 preview 不含伤害，kills / damage_min 恒不满足` })
  }
  if (rule.then?.discard !== undefined && actionCase !== "elementalTuning") {
    out.push({ category: "discard-not-on-tuning", detail: `discard 只在 elementalTuning 分支执行` })
  }
  for (const key of ["card_tag", "require_tag"] as const) {
    const value = (rule.then as unknown as Record<string, unknown>)?.[key]
    if (value === undefined) continue
    if (actionCase !== "playCard") {
      out.push({ category: "tag-not-on-playCard", detail: `${key} 只在 playCard 分支求值` })
      continue
    }
    if (typeof value === "string") {
      const known = [...data.entities.values()].some((def) => def.tags.some((t) => String(t).toLowerCase() === value.toLowerCase()))
      if (!known) out.push({ category: "unknown-card-tag", detail: `${key} "${value}" 不在实体 tag 词表` })
    }
  }
  return out
}

function versionOf(plan: AnyPlan): Version {
  const raw = plan.context?.gameVersion
  return typeof raw === "string" && (VERSIONS as readonly string[]).includes(raw) ? (raw as Version) : CURRENT_VERSION
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown
  } catch {
    return null
  }
}

async function listFiles(dir: string, names: ReadonlySet<string>, out: string[] = []): Promise<string[]> {
  let entries: import("node:fs").Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await listFiles(path, names, out)
    else if (names.has(entry.name)) out.push(path)
  }
  return out
}

async function resolvePortfolio(portfolioFile: string): Promise<{ paths: string[]; fallback: boolean }> {
  const raw = (await readJson(portfolioFile)) as { generalPlan?: unknown; singles?: Array<{ planRef?: unknown }> } | null
  if (raw === null) return { paths: [], fallback: false }
  const refs = [raw.generalPlan, ...(Array.isArray(raw.singles) ? raw.singles.map((s) => s?.planRef) : [])].filter(
    (r): r is string => typeof r === "string" && r.length > 0,
  )
  const bases = [
    dirname(portfolioFile),
    process.cwd(),
    join(process.cwd(), "output"),
    join(process.cwd(), "output", "tournament-flash-2m"),
    join(process.cwd(), "output", "plan-oneshot"),
  ]
  const paths: string[] = []
  for (const ref of refs) {
    const stripped = ref.replace(/^(\.\.\/)+/, "")
    const candidates = [resolve(dirname(portfolioFile), ref), ...bases.map((b) => resolve(b, stripped))]
    for (const candidate of candidates) {
      const parsed = (await readJson(candidate)) as AnyPlan | null
      if (parsed !== null && typeof parsed === "object" && parsed.version !== undefined) {
        paths.push(candidate)
        break
      }
    }
  }
  if (paths.length > 0) return { paths, fallback: false }
  const sibling = ["plan.side0.json", "plan.side1.json"].map((n) => join(dirname(portfolioFile), n))
  const existing: string[] = []
  for (const path of sibling) {
    const parsed = (await readJson(path)) as AnyPlan | null
    if (parsed !== null) existing.push(path)
  }
  return { paths: existing, fallback: existing.length > 0 }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const limitArg = args.find((a) => a.startsWith("--limit="))
  const limit = limitArg !== undefined ? Math.max(0, Number(limitArg.slice("--limit=".length))) : Number.POSITIVE_INFINITY
  const outArg = args.find((a) => a.startsWith("--out="))
  const outFile = outArg !== undefined ? outArg.slice("--out=".length) : OUT_FILE

  const planFiles = await listFiles(CORPUS_ROOT, new Set(["plan.side0.json", "plan.side1.json"]))
  const portfolioFiles = await listFiles(CORPUS_ROOT, new Set(["portfolio.side0.json"]))
  const sources = new Map<string, string[]>()
  for (const file of planFiles) sources.set(resolve(file), ["plan"])
  let portfoliosResolved = 0
  let portfoliosSibling = 0
  let portfoliosUnresolved = 0
  for (const file of portfolioFiles) {
    const resolvedPortfolio = await resolvePortfolio(file)
    if (resolvedPortfolio.paths.length === 0) {
      portfoliosUnresolved++
      continue
    }
    if (resolvedPortfolio.fallback) portfoliosSibling++
    else portfoliosResolved++
    for (const path of resolvedPortfolio.paths) {
      const key = resolve(path)
      const list = sources.get(key) ?? []
      if (!list.includes("portfolio")) list.push("portfolio")
      sources.set(key, list)
    }
  }

  const selected = [...sources.keys()].slice(0, Number.isFinite(limit) ? limit : undefined)
  const dead: DeadRule[] = []
  const categoryCounts: Record<string, number> = {}
  const failures: Array<{ file: string; error: string }> = []
  const perPlan: Array<{ plan: string; sources: string[]; rules: number; deadRules: number }> = []
  const dataCache = new Map<Version, GameData>()
  const ownerCache = new Map<Version, ReturnType<typeof buildSkillOwnerIndex>>()
  const typeCache = new Map<Version, ReturnType<typeof buildSkillTypeIndex>>()

  for (const file of selected) {
    try {
      const plan = (await readJson(file)) as AnyPlan | null
      if (plan === null || typeof plan !== "object") throw new Error("plan JSON 不可解析")
      const version = versionOf(plan)
      let data = dataCache.get(version)
      if (data === undefined) {
        data = getData(version)
        dataCache.set(version, data)
      }
      const owners = ownerCache.get(version) ?? buildSkillOwnerIndex(data)
      ownerCache.set(version, owners)
      const skillTypes = typeCache.get(version) ?? buildSkillTypeIndex(data)
      typeCache.set(version, skillTypes)
      const deck = decodeDeck(plan.context?.deckCode ?? "")
      if (deck === null) throw new Error("deckCode 解码失败")
      const opponent = plan.context?.opponent
      const oppDeck = opponent?.kind === "mirror"
        ? deck
        : opponent?.kind === "known_deck" && typeof opponent.deckCode === "string"
          ? decodeDeck(opponent.deckCode)
          : null
      const decks: DeckFacts = {
        selfChars: new Set(deck.characters),
        oppChars: new Set(oppDeck?.characters ?? []),
        cards: new Set(deck.cards),
      }
      skillOwnerCache = owners
      selfCharsCache = decks.selfChars
      const rules = collectRules(plan)
      let planDead = 0
      for (const ref of rules) {
        const found = [
          judgeTargetAffinity(ref.rule.then?.target, ref.rule, decks, data),
          judgeWeaponTargetType(ref.rule, decks, data),
          judgeSkillOwner(ref.rule, decks, owners, skillTypes),
          judgeCardInDeck(ref.rule, decks),
          ...judgeWhenCharacterRefs(ref.rule, decks),
          ...extraChecks(ref.rule, data),
        ].filter((x): x is { category: Category; detail: string } => x !== null)
        for (const hit of found) {
          planDead++
          categoryCounts[hit.category] = (categoryCounts[hit.category] ?? 0) + 1
          dead.push({
            plan: file,
            source: sources.get(file) ?? [],
            rulePath: ref.path,
            actionCase: String(ref.rule.then?.action_case ?? "?"),
            category: hit.category,
            detail: hit.detail,
          })
        }
      }
      perPlan.push({ plan: file, sources: sources.get(file) ?? [], rules: rules.length, deadRules: planDead })
    } catch (error) {
      failures.push({ file, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const categorySummary: Array<{ category: string; count: number }> = CATEGORY_ORDER
    .map((category) => ({ category: category as string, count: categoryCounts[category] ?? 0 }))
    .filter((row) => row.count > 0)
  // 类别之外的（理论上不会出现）也如实输出
  for (const [category, count] of Object.entries(categoryCounts)) {
    if (!(CATEGORY_ORDER as readonly string[]).includes(category)) categorySummary.push({ category, count })
  }

  const result = {
    generatedAt: new Date().toISOString(),
    corpusRoot: CORPUS_ROOT,
    counts: {
      planFiles: planFiles.length,
      portfolioFiles: portfolioFiles.length,
      portfoliosResolved,
      portfoliosSiblingFallback: portfoliosSibling,
      portfoliosUnresolved,
      uniquePlansScanned: selected.length,
      plansFailed: failures.length,
      rulesScanned: perPlan.reduce((n, p) => n + p.rules, 0),
      deadRules: dead.length,
    },
    categoryCounts: categorySummary,
    failures,
    perPlan,
    deadRules: dead,
  }
  await mkdir(dirname(outFile), { recursive: true })
  await writeFile(outFile, `${JSON.stringify(result, null, 2)}\n`, "utf8")
  console.log(JSON.stringify({ out: outFile, counts: result.counts, categoryCounts: categorySummary, failures }, null, 2))
}

await main()
