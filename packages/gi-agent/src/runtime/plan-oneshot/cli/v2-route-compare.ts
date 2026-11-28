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
 * V2 首段路线对照（author-only，`--strategy-form v2` 且 `--turns >= 3` 且非 `--candidates`）。
 *
 * 目的：让 author 在写树之前**显式**给出至少两条结构不同的开局路线（首发角色 +
 * 有序具体动作身份），连同各自的理由/放弃项与最终选择。这是提示词层的显式化，
 * 不是求解器：本模块**纯静态**（不调模拟器、不调模型、不读牌库运行时），只做
 * ① 门控判断；② 动态系统/用户提示段拼装；③ 提交命令的静态校验（含**本副牌**域校验）；
 * ④ 对照通过后才释放的骨架段拼装；⑤ 落档、「opener 是否与定稿一致」与**准入判定**。
 *
 * 关键不变量（与既有 V1/reflect/短 run 的隔离）：
 * - 门控不成立（v1 / turns < 3 / --candidates）⇒ 不拼任何提示段、不注册
 *   `route_compare` 命令、不落任何旁档 ⇒ 提示词与产物逐字节等于改动前；
 * - reflect 恒 v1，且 agent-loop 的 `route_compare` 分支只在调用方提供
 *   `applyRouteCompare` 时存在 ⇒ reflect 路径零影响；
 * - **不预置任何牌组相关文案**：系统段是静态文本（`<...>` 占位符 + schema 形状，
 *   不预填任何具体动作序列），牌组 id 只由调用方从本次 `--deck` 传入并渲染进用户段。
 *
 * 三条口径（2026-11-23 复审收口）：
 * - **首轮不给机械候选**：intent mesh / script 骨架段在对照通过后才由调用方经
 *   `buildRouteCompareFollowUp` 释放；首轮只有原始牌面（+ 明确标注的额外上下文）。
 * - **opener 对照不拿 `roles.opening` 当权威**：它是声明标签；可执行面是
 *   `opening.chooseActive`。多个条件候选**静态无法区分谁先触发** ⇒ 判为
 *   `multiple-conditional-candidates`（`firstCharacterMatches: null`，不猜）。
 * - **无对照 = 不准入**：`routeCompareAdmission` 对未受理的 run 给出 `admitted: false`
 *   与原因；调用方据此按诊断失败处理，绝不把「跳过必做对照」的计划记成正常发现。
 *
 * 动作身份的域口径（2026-11-24 通用修复；字段判据在 `action-ref-provenance.ts`）：
 * - **卡（`playCard` / `elementalTuning`）**：本副牌的牌 = 来源确定；**表内行动牌**但不在
 *   本副牌 = `known-action-card`，**接受但来源未验证**（绝不宣称可执行、绝不断言本副牌
 *   拿得到）；表内查无 / 不是行动牌 = 拒绝；没有版本词表 = 维持旧拒绝。`obtainable`
 *   **不是判据**（雷楔自己 undiscoverable，却被星斗归位点名生成）。
 * - **技能（`useSkill`）**：必须是**本副牌角色的主动技能**（带 `initiativeSkillConfig`）；
 *   牌携带的技能 / 他人技能 / 被动子技能 = 拒绝。
 * - **后台角色不武断拒绝**：只在**能确证**时才报——该技能是本副牌角色的普通主动技能、
 *   且声明序列在该步的可判定出战角色确实不是它（`firstCharacter` 或显式 `switchActive`
 *   推出）、且**此前没有** `playCard` / `elementalTuning`（前序牌或技能可能强制换人 /
 *   自动用技 = 代放，此后 active 不可假设）。范围刻意收窄为「开局第一个普通主动技能」
 *   与「显式 switch 后的第一个技能」；其余一律不判（记 advisory，不消耗轮次）。
 */

import { classifyCardRef, classifySkillRef, type CardVocabulary, type SkillOwnerIndex } from "../action-ref-provenance.js"

/** `route_compare` 命令名（与 harness JSON 命令协议同名；`agent-loop.ts` 只做路由） */
export const ROUTE_COMPARE_COMMAND = "route_compare"

/** 至少两条路线（「对照」的最低语义）；上限防止把一小段轮次写成提案清单 */
export const MIN_ROUTE_PROPOSALS = 2
export const MAX_ROUTE_PROPOSALS = 4

/** 单条路线最多几个有序动作（够写出开局三到四手；超出视为未收敛） */
export const MAX_ROUTE_ACTIONS = 8

/** 动作种类闭集：与 GamePlanV1 的 `then.action_case` 同名，另加 switchActive 的显式开局换人 */
export const ROUTE_ACTION_KINDS = ["switchActive", "useSkill", "playCard", "elementalTuning", "declareEnd"] as const
export type RouteActionKind = (typeof ROUTE_ACTION_KINDS)[number]

/** `declareEnd` 不需要动作身份；其余种类必须给具体 defId */
const IDENTITY_FREE_KINDS: ReadonlySet<RouteActionKind> = new Set(["declareEnd"])

/** 路线 id 字符集：与 harness 模块键 / intent id 同族，便于在旁档里直接引用 */
const ROUTE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/**
 * 动作身份的**来源标注**（只对 `playCard` / `elementalTuning` 有意义）：
 * - `deck`：本副牌的牌（来源确定）；
 * - `known-action-card`：版本表里确有的行动牌，但不在本副牌（**来源未验证**，绝不可执行）。
 */
export type RouteCardSource = "deck" | "known-action-card"

/** 单条有序动作的具体身份（`defId` = 角色 / 技能 / 卡牌 definition id） */
export interface RouteActionIdentity {
  kind: RouteActionKind
  defId: number | null
  /** 卡来源（仅 `playCard` / `elementalTuning`；`deck` = 来源确定，`known-action-card` = 未验证） */
  cardSource?: RouteCardSource
  /** 技能的归属角色 defId（仅 `useSkill`；来自版本技能表，`undefined` = 无词表/不可判） */
  skillOwnerDefId?: number
}

/** 一条开局路线提案 */
export interface RouteProposal {
  id: string
  /** 首发角色 defId（必须是本次牌组的角色） */
  firstCharacter: number
  /** 有序的具体动作身份（开局前几手） */
  actions: RouteActionIdentity[]
  /** 为什么这条路线成立（结合牌表数值/对手，不是空话） */
  rationale: string
  /** 这条路线放弃/牺牲了什么，什么局面下它会输给其他路线 */
  tradeoff: string
  /** 机械签名（`firstCharacter|kind:defId,...`；结构差异判据的唯一依据） */
  signature: string
}

/** 通过校验的对照提交（规范化后的形态） */
export interface RouteCompareSubmission {
  proposals: RouteProposal[]
  selectedRoute: string
  /** 不同签名的数量（>= 2 才算「结构不同」） */
  distinctStructures: number
  /**
   * 非阻塞的观察（**不消耗轮次**，随旁档与 feedback 一起展示）：目前装
   * ① 表内行动牌但不在本副牌 ⇒ `known-action-card`（来源未验证，绝不宣称可执行）；
   * ② 因前序 `playCard` / `elementalTuning`（代放）而放弃判定的后台技能步。
   * 空数组 ⇒ 所有动作身份的来源都确定。
   */
  advisories: string[]
}

/** turnsAvailable 包括提交对照的那一轮，之后还须各留一轮给 draft、final。 */
export function hasRouteCompareBudget(turnsAvailable: number): boolean {
  return turnsAvailable >= 3
}

/** 门控输入（全部取自 author CLI 的解析结果） */
export interface RouteCompareGateInput {
  strategyForm: "v1" | "v2"
  turns: number
  candidates: number | undefined
}

/**
 * 是否启用 V2 首段路线对照。
 *
 * 条件刻意只用三个既有旗标：`--strategy-form v2`（V2 起草面）、`--turns >= 3`
 * （对照占一轮，仍留 draft + final 两轮）、非 `--candidates`（多候选路径有自己的
 * 择一机制，叠加会让「首段」语义二义）。任一不满足 ⇒ 完全零改动。
 */
export function isV2RouteCompareStageEnabled(input: RouteCompareGateInput): boolean {
  return input.strategyForm === "v2" && hasRouteCompareBudget(input.turns) && input.candidates === undefined
}

/** 机械签名：首发角色 + 有序动作身份。仅比较结构，不比较文案 */
export function routeProposalSignature(p: { firstCharacter: number; actions: readonly RouteActionIdentity[] }): string {
  return `${p.firstCharacter}|${p.actions.map((a) => `${a.kind}:${a.defId === null ? "" : String(a.defId)}`).join(",")}`
}

/**
 * 校验选项：域集由调用方从**本次 `--deck`**（角色 / 卡）与引擎静态数据
 * （角色技能表）推出；本模块不预置任何牌组事实。
 *
 * 两层判据，缺省各按旧口径（**兼容性隔离**）：
 * - 只给 `cardDefIds` / `skillDefIds`（旧的扁平域，纯形状测试与无词表调用方）⇒ 维持
 *   「不在域内即拒绝」；域缺省或为空 ⇒ 该项检查跳过。
 * - 另给 `cardVocabulary` / `skillOwner`（版本词表）⇒ 走**来源判定**（`action-ref-provenance.ts`）：
 *   表内行动牌不在本副牌 = 接受 + 标注未验证；表内查无 / 不是行动牌 = 拒绝；技能必须是
 *   本副牌角色的主动技能；并启用**能确证才报**的后台技能判据。
 */
export interface RouteCompareValidationOptions {
  /** 本次牌组的角色 defId 全集（`firstCharacter` / `switchActive` 的合法域） */
  characterDefIds: readonly number[]
  /** 本次牌组的卡 defId 全集（`playCard` / `elementalTuning` 的合法域） */
  cardDefIds?: readonly number[]
  /** 本次牌组角色的技能 defId 全集（`useSkill` 的合法域；无 `skillOwner` 时的旧判据） */
  skillDefIds?: readonly number[]
  /** 版本卡表（给了就按来源判定：表内行动牌接受但标未验证；查无/非行动牌拒绝） */
  cardVocabulary?: CardVocabulary | undefined
  /** 版本技能归属索引（给了就按归属判定 + 启用后台技能判据） */
  skillOwner?: SkillOwnerIndex | undefined
  minProposals?: number
  maxProposals?: number
  maxActions?: number
}

export interface RouteCompareValidation {
  ok: boolean
  issues: string[]
  submission: RouteCompareSubmission | null
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0
}

function unknownKeys(o: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(o).filter((k) => !allowed.includes(k))
}

const PROPOSAL_KEYS = ["id", "firstCharacter", "actions", "rationale", "tradeoff"] as const
const ACTION_KEYS = ["kind", "defId"] as const

/** 每种动作身份的旧扁平域（`null` = 该域不可用 ⇒ 跳过检查；`declareEnd` 恒无域） */
function domainOfKind(kind: RouteActionKind, opts: RouteCompareValidationOptions): { ids: readonly number[]; label: string } | null {
  if (kind === "switchActive") return { ids: opts.characterDefIds, label: "character" }
  if (kind === "useSkill") return opts.skillDefIds === undefined ? null : { ids: opts.skillDefIds, label: "skill" }
  if (kind === "playCard" || kind === "elementalTuning") return opts.cardDefIds === undefined ? null : { ids: opts.cardDefIds, label: "card" }
  return null
}

/**
 * 一步 `playCard` / `elementalTuning` 的卡身份判定。
 *
 * `accepted: false` ⇒ 该步不可接受（点名文案已 push 进 `issues`）。`source` 为 `null`
 * 表示"没有可判定的来源"（旧扁平域在该步被跳过，与改动前一致），否则给出来源标注：
 * `deck`（来源确定）或 `known-action-card`（表内行动牌、不在本副牌 ⇒ 未验证 + advisory）。
 *
 * 无版本词表时退回旧扁平域判据（`cardDefIds` 缺省 ⇒ 跳过检查，与改动前逐字节一致）。
 */
function classifyRouteCardAction(
  kind: "playCard" | "elementalTuning",
  defId: number,
  at: string,
  opts: RouteCompareValidationOptions,
  issues: string[],
  advisories: string[],
): { accepted: boolean; source: RouteCardSource | null } {
  const deckCards = new Set(opts.cardDefIds ?? [])
  if (opts.cardVocabulary === undefined) {
    const domain = domainOfKind(kind, opts)
    if (domain === null || domain.ids.length === 0) return { accepted: true, source: null }
    if (!domain.ids.includes(defId)) {
      issues.push(`${at}.defId ${defId} is not one of your deck's ${domain.label} defIds for ${kind} (a route may only reference this deck's concrete ids)`)
      return { accepted: false, source: null }
    }
    return { accepted: true, source: "deck" }
  }
  const card = classifyCardRef(defId, { deckCards, vocab: opts.cardVocabulary })
  if (!card.acceptable) {
    issues.push(`${at}.defId ${defId}: ${card.note}`)
    return { accepted: false, source: null }
  }
  if (card.cls === "known-action-card") {
    advisories.push(`${at}.defId ${defId} is a known action card outside this deck: accepted as declared intent only — source unverified, NOT an executable play`)
    return { accepted: true, source: "known-action-card" }
  }
  return { accepted: true, source: "deck" }
}

/**
 * 一步 `useSkill` 的技能身份判定。
 *
 * `accepted: false` ⇒ 不可接受。`ownerDefId` 是版本技能表给出的归属角色（无词表 ⇒ null）。
 * 无版本词表时退回旧扁平域判据（`skillDefIds` 缺省 ⇒ 跳过检查，与改动前一致）。
 */
function classifyRouteSkillAction(
  defId: number,
  at: string,
  opts: RouteCompareValidationOptions,
  issues: string[],
): { accepted: boolean; ownerDefId: number | null } {
  if (opts.skillOwner === undefined) {
    const domain = domainOfKind("useSkill", opts)
    if (domain === null || domain.ids.length === 0) return { accepted: true, ownerDefId: null }
    if (!domain.ids.includes(defId)) {
      issues.push(`${at}.defId ${defId} is not one of your deck's skill defIds for useSkill (a route may only reference this deck's concrete ids)`)
      return { accepted: false, ownerDefId: null }
    }
    return { accepted: true, ownerDefId: null }
  }
  const skill = classifySkillRef(defId, { deckCharacters: new Set(opts.characterDefIds), skillOwner: opts.skillOwner })
  if (!skill.acceptable) {
    issues.push(`${at}.defId ${defId}: ${skill.note}`)
    return { accepted: false, ownerDefId: null }
  }
  return { accepted: true, ownerDefId: skill.ownerDefId }
}

/**
 * **后台角色技能**判据（只在能确证时报告；`issues[]` 为空 = 不阻塞）。
 *
 * 刻意收窄到「声明序列里**可判定**的第一手普通主动技能」：
 * - 起点 = `firstCharacter`；每条 `switchActive` 改写可判定出战角色；
 * - 只判**每段的第一手 `useSkill`**（段的边界 = 序列开头 / 一次显式 `switchActive`）——
 *   进一步的手数不判（作者可能另有安排，静态无据）；
 * - **遇到 `playCard` / `elementalTuning` 整段停止判定**：前序牌或技能可能强制换人 /
 *   自动用技（代放，例如打出雷楔会换入刻晴并使用星斗归位），此后 active 不可假设；
 * - 归属不可判（无词表 / 非角色技能 / 不在本副牌）时**不在此报**（另有判据负责）。
 *
 * 满足以上全部条件才报 ⇒ 声明序列自相矛盾（让后台角色用普通主动技能，且没有任何换入），
 * 这不是"猜测局面"，而是序列本身不成立。
 */
function routeBackstageSkillIssues(
  actions: readonly RouteActionIdentity[],
  firstCharacter: number,
  where: string,
  opts: RouteCompareValidationOptions,
  advisories: string[],
): string[] {
  const out: string[] = []
  const owner = opts.skillOwner
  if (owner === undefined) return out
  const deckCharacters = new Set(opts.characterDefIds)
  let active: number | null = firstCharacter
  let uncertain = false
  /** 第一个可能的代放步骤（advisory 只在**真的因此跳过一个技能步**时才发） */
  let uncertainAt: string | null = null
  let evaluatedInSegment = false
  actions.forEach((a, index) => {
    const at = `${where}.actions[${index}]`
    if (a.kind === "playCard" || a.kind === "elementalTuning") {
      // 代放：前序牌 / 技能可能换人或自动用技 ⇒ 此后的 active 不可假设
      if (!uncertain) uncertainAt = at
      uncertain = true
      return
    }
    if (a.kind === "switchActive") {
      if (a.defId !== null) active = a.defId
      evaluatedInSegment = false
      return
    }
    if (a.kind !== "useSkill" || a.defId === null) return
    if (uncertain) {
      advisories.push(`${at} (useSkill) is not judged: the earlier ${uncertainAt ?? "playCard / elementalTuning"} may have switched characters or auto-used a skill (代放), so the active character there is not assumed`)
      return
    }
    if (evaluatedInSegment) return
    evaluatedInSegment = true
    const own = owner.get(a.defId)
    if (own === undefined || own.kind !== "character") return
    if (!deckCharacters.has(own.ownerDefId)) return
    if (active === null || active === own.ownerDefId) return
    out.push(`${at}: skill ${a.defId} is a normal active skill of character ${own.ownerDefId}, but this declared line has character ${active} as the only possible active at that step (no switchActive to ${own.ownerDefId} precedes it, and no earlier playCard / elementalTuning could have switched or auto-used a skill) — a backstage character's normal active skill cannot be used without switching in first`)
  })
  return out
}

/**
 * 静态校验 `route_compare` 命令载荷（不执行、不模拟、不读运行时）。
 *
 * 全部判据都是**结构/存在性**判据：提案数量、id 字符集与唯一性、首发角色属于本副牌、
 * 每个动作身份的具体性与归属（角色 / 技能 / 卡，见文件头「动作身份的域口径」）、
 * 有序动作身份的具体性、理由/放弃项非空、`selectedRoute` 指向某提案、至少两条提案签名
 * 不同（结构差异）。文案质量不在此评判。
 *
 * 校验失败时 `submission === null`，`issues` 逐条点名（回注给模型的同一份文本）；
 * 通过时 `submission.advisories` 带走不阻塞的观察（表内但非本副牌的卡、代放导致放弃的判定）。
 */
export function validateRouteCompareCommand(raw: unknown, opts: RouteCompareValidationOptions): RouteCompareValidation {
  const issues: string[] = []
  /** 非阻塞观察（来源未验证的卡 / 因代放放弃的判定）——不消耗轮次，随旁档与 feedback 展示 */
  const advisories: string[] = []
  const minProposals = opts.minProposals ?? MIN_ROUTE_PROPOSALS
  const maxProposals = opts.maxProposals ?? MAX_ROUTE_PROPOSALS
  const maxActions = opts.maxActions ?? MAX_ROUTE_ACTIONS
  const characters = new Set(opts.characterDefIds)
  if (!isPlainRecord(raw)) {
    return { ok: false, issues: ["route_compare payload must be a JSON object with `proposals` and `selectedRoute`"], submission: null }
  }
  for (const key of unknownKeys(raw, ["proposals", "selectedRoute"])) {
    issues.push(`unknown route_compare key \`${key}\` (allowed: proposals, selectedRoute)`)
  }
  const proposalsRaw = raw.proposals
  if (!Array.isArray(proposalsRaw)) {
    issues.push("`proposals` must be an array of at least two route proposals")
  } else if (proposalsRaw.length < minProposals) {
    issues.push(`at least ${minProposals} proposals are required to make a comparison (got ${proposalsRaw.length})`)
  } else if (proposalsRaw.length > maxProposals) {
    issues.push(`at most ${maxProposals} proposals are allowed (got ${proposalsRaw.length})`)
  }
  const proposals: RouteProposal[] = []
  const seenIds = new Set<string>()
  if (Array.isArray(proposalsRaw)) {
    proposalsRaw.forEach((entry, index) => {
      const where = `proposals[${index}]`
      if (!isPlainRecord(entry)) {
        issues.push(`${where} must be a JSON object`)
        return
      }
      for (const key of unknownKeys(entry, PROPOSAL_KEYS)) issues.push(`${where} has unknown key \`${key}\` (allowed: ${PROPOSAL_KEYS.join(", ")})`)
      const id = entry.id
      if (typeof id !== "string" || !ROUTE_ID_PATTERN.test(id)) {
        issues.push(`${where}.id must be a string matching ^[A-Za-z0-9_-]{1,32}$`)
      } else if (seenIds.has(id)) {
        issues.push(`${where}.id \`${id}\` is duplicated`)
      } else {
        seenIds.add(id)
      }
      const firstCharacter = entry.firstCharacter
      if (!isPositiveInt(firstCharacter)) {
        issues.push(`${where}.firstCharacter must be a positive integer character defId`)
      } else if (characters.size > 0 && !characters.has(firstCharacter)) {
        issues.push(`${where}.firstCharacter ${firstCharacter} is not one of your deck's character defIds (${opts.characterDefIds.join(", ")})`)
      }
      const actionsRaw = entry.actions
      const actions: RouteActionIdentity[] = []
      if (!Array.isArray(actionsRaw) || actionsRaw.length === 0) {
        issues.push(`${where}.actions must be a non-empty array of ordered actions`)
      } else if (actionsRaw.length > maxActions) {
        issues.push(`${where}.actions has ${actionsRaw.length} steps; at most ${maxActions} are allowed`)
      } else {
        actionsRaw.forEach((a, step) => {
          const at = `${where}.actions[${step}]`
          if (!isPlainRecord(a)) {
            issues.push(`${at} must be a JSON object with kind / defId`)
            return
          }
          for (const key of unknownKeys(a, ACTION_KEYS)) issues.push(`${at} has unknown key \`${key}\` (allowed: kind, defId)`)
          const kind = a.kind
          if (typeof kind !== "string" || !(ROUTE_ACTION_KINDS as readonly string[]).includes(kind)) {
            issues.push(`${at}.kind must be one of ${ROUTE_ACTION_KINDS.join("|")}`)
            return
          }
          const k = kind as RouteActionKind
          const defId = a.defId
          if (IDENTITY_FREE_KINDS.has(k)) {
            if (defId !== undefined && defId !== null) issues.push(`${at}.defId must be omitted or null for ${k} (no identity is consumed)`)
            actions.push({ kind: k, defId: null })
            return
          }
          if (!isPositiveInt(defId)) {
            issues.push(`${at}.defId must be a positive integer definition id for ${k}`)
            return
          }
          if (k === "switchActive") {
            const domain = domainOfKind(k, opts)
            if (domain !== null && domain.ids.length > 0 && !domain.ids.includes(defId)) {
              issues.push(`${at}.defId ${defId} is not one of your deck's ${domain.label} defIds for ${k} (a route may only reference this deck's concrete ids)`)
              return
            }
            actions.push({ kind: k, defId })
            return
          }
          if (k === "useSkill") {
            const skill = classifyRouteSkillAction(defId, at, opts, issues)
            if (!skill.accepted) return
            actions.push({ kind: k, defId, ...(skill.ownerDefId !== null ? { skillOwnerDefId: skill.ownerDefId } : {}) })
            return
          }
          // playCard / elementalTuning：卡来源判定（表内行动牌接受但标未验证；查无/非行动牌拒绝）
          const cardKind = k === "playCard" ? "playCard" : "elementalTuning"
          const card = classifyRouteCardAction(cardKind, defId, at, opts, issues, advisories)
          if (!card.accepted) return
          actions.push({ kind: k, defId, ...(card.source !== null ? { cardSource: card.source } : {}) })
        })
      }
      const rationale = entry.rationale
      if (typeof rationale !== "string" || rationale.trim().length === 0) issues.push(`${where}.rationale must be a non-empty string (why this opening line works)`)
      else if (rationale.length > 1200) issues.push(`${where}.rationale is too long (${rationale.length} chars; keep it under 1200)`)
      const tradeoff = entry.tradeoff
      if (typeof tradeoff !== "string" || tradeoff.trim().length === 0) issues.push(`${where}.tradeoff must be a non-empty string (what this route gives up)`)
      else if (tradeoff.length > 1200) issues.push(`${where}.tradeoff is too long (${tradeoff.length} chars; keep it under 1200)`)
      if (typeof id === "string" && ROUTE_ID_PATTERN.test(id) && isPositiveInt(firstCharacter) && actions.length > 0 && typeof rationale === "string" && typeof tradeoff === "string") {
        // 后台角色普通主动技能：只在能确证时报（判据见 routeBackstageSkillIssues）
        if (isPositiveInt(firstCharacter)) {
          for (const issue of routeBackstageSkillIssues(actions, firstCharacter, where, opts, advisories)) issues.push(issue)
        }
        proposals.push({ id, firstCharacter, actions, rationale, tradeoff, signature: routeProposalSignature({ firstCharacter, actions }) })
      }
    })
  }
  const selectedRoute = raw.selectedRoute
  if (typeof selectedRoute !== "string" || !ROUTE_ID_PATTERN.test(selectedRoute)) {
    issues.push("`selectedRoute` must be the id of one proposal")
  } else if (!proposals.some((p) => p.id === selectedRoute)) {
    issues.push(`\`selectedRoute\` \`${selectedRoute}\` does not match any proposal id`)
  }
  const signatures = new Set(proposals.map((p) => p.signature))
  if (proposals.length >= minProposals && signatures.size < 2) {
    issues.push("the proposals are not structurally different: they must differ in `firstCharacter` or in the ordered `actions` (kind:defId) sequence, not only in prose")
  }
  if (issues.length > 0) return { ok: false, issues, submission: null }
  return { ok: true, issues: [], submission: { proposals, selectedRoute: selectedRoute as string, distinctStructures: signatures.size, advisories } }
}

/** 路由对照阶段（门控成立时由 author CLI 构造一次） */
export interface RouteCompareStage {
  /** 合法 `firstCharacter` / `switchActive` 域（来自本次 `--deck`） */
  characterDefIds: number[]
  /** 合法 `playCard` / `elementalTuning` 域（来自本次 `--deck`） */
  cardDefIds: number[]
  /** 合法 `useSkill` 域（本次牌组角色的技能 id，来自引擎静态数据） */
  skillDefIds: number[]
  /** 版本卡表（给了就按来源判定；缺省 = 维持旧扁平域判据） */
  cardVocabulary?: CardVocabulary
  /** 版本技能归属索引（给了就按归属判定 + 启用后台技能判据） */
  skillOwner?: SkillOwnerIndex
  /** 追加到系统提示词末尾的静态段（不含任何牌组 id，也不预填任何动作序列） */
  systemSection: string
  /** 追加到首轮 user 消息末尾的动态段（含本次牌组角色 id 与额外上下文标注） */
  userSection: string
}

/**
 * schema 形状（**不是**可执行示例）：只用占位符 + 形状说明，刻意不预填
 * switch→skill→card 之类的具体序列，避免「机械候选」污染首段对照。
 */
const ROUTE_COMPARE_SCHEMA_SHAPE = `{"action": "route_compare",
 "proposals": [
   {"id": "<route id>",
    "firstCharacter": <character defId>,
    "actions": [<one or more ordered steps, each shaped {"kind": "<kind>", "defId": <defId>}>],
    "rationale": "<why this opening line works>",
    "tradeoff": "<what it gives up / when it loses>"}
 ],
 "selectedRoute": "<route id>"}`

/**
 * 系统提示词段（静态）。刻意不出现任何具体卡/角色 id，也不出现任何具体动作序列：
 * 牌组事实只由用户段给出，本段只说明命令、字段语义、结构差异判据与轮次纪律。
 */
export const ROUTE_COMPARE_SYSTEM_SECTION = `# First-stage route comparison (V2 author mode)

This run drafts against the V2 surface, so your opening route must be **explicit before you write the tree**: submit exactly one \`route_compare\` command as the **first command of this session** — before any \`draft\` / \`final\`, and before any \`request_modules\` (each of those consumes a turn, and the budget must still hold a draft and a final afterwards). The harness validates it statically — no engine, no simulator, no scoring — and archives it as declared intent. The mechanical skeleton material (intent-mesh / script skeletons) is **withheld until your comparison is accepted**; the first turn gives you the raw deck and opponent card faces only.

Schema shape (the \`<...>\` tokens are placeholders to replace with concrete ids from **your own deck table** above; the action list is schematic — **no opening line is provided for you**, and this shape implies no particular order or choice of actions):

\`\`\`text
${ROUTE_COMPARE_SCHEMA_SHAPE}
\`\`\`

Requirements (a violation is rejected and spends the turn of that attempt):
- **At least 2, at most ${MAX_ROUTE_PROPOSALS} proposals**, each with \`id\`, \`firstCharacter\`, \`actions\`, \`rationale\`, \`tradeoff\`.
- **Structurally different**: at least two proposals must differ in \`firstCharacter\` or in the ordered \`actions\` sequence (\`kind:defId\`). Different prose around the same structure is rejected.
- Write \`firstCharacter\` and action \`defId\` values as positive JSON integers, without quotation marks. Proposal \`id\` and \`selectedRoute\` are strings.
- \`firstCharacter\` = the character you commit to open with; it must be one of your deck's character defIds.
- \`actions\` = the ordered, concrete opening line you choose, at most ${MAX_ROUTE_ACTIONS} steps. Each step is shaped \`{"kind": "<kind>", "defId": <defId>}\`: \`kind\` ∈ ${ROUTE_ACTION_KINDS.join("|")}; \`defId\` is a concrete id from **this deck** — a character id for \`switchActive\`, one of this deck's character skills for \`useSkill\`, one of this deck's cards for \`playCard\` / \`elementalTuning\`; \`declareEnd\` takes no \`defId\`. Any mix and order of kinds is allowed.
- **Card ids outside your deck list**: a \`playCard\` / \`elementalTuning\` step may name a card that is not one of your deck's cards **only** when it is a real action card of this game version (one your own cards or skills can put in your hand). Such a step is accepted as a **declared intent whose source is unverified**: it is not proof that this deck can obtain that card, and it is never an executable play. An id that does not exist in the version's card table, or that is not an action card at all, is rejected. Never invent an id.
- **Skill ownership**: a \`useSkill\` step must be one of **your deck characters'** normal active skills (the ones with an initiative cost). A card's skill, another character's skill, or a passive / sub-skill is rejected.
- **The declared line must be internally consistent about who is active**: the character you open with, plus each explicit \`switchActive\`, tell us who can act. A step that uses that character's own skill is consistent. The first normal active skill of a segment — the opening one, or the one immediately after an explicit \`switchActive\` — is rejected when it names a backstage character's skill with no switch to that character, because a backstage character cannot use a normal active skill without switching in. Nothing is concluded after a \`playCard\` / \`elementalTuning\`, since a card or skill may switch characters or auto-use a skill.
- \`rationale\` = why this route is right for this deck and matchup; \`tradeoff\` = the cost/risk it accepts and the situation where another route is better.
- \`selectedRoute\` = the \`id\` of the route you commit to.

Turn discipline: this comparison is one stage and costs one turn; a submission (including a correction) is considered only if at least two turns remain **after that submission**, one for the draft and one for the final. The first accepted submission is binding — do not resubmit it. Then submit \`draft\`, then \`final\`.

Audit scope (do not overclaim): the comparison is recorded, not executed. An accepted \`route_compare\` does **not** prove the final tree plays the selected line; the archived record only compares the declared opening identity, and a plan with no accepted comparison is **not admitted** as a discovery. Never claim mechanical equivalence between the selected route and the final plan.`

/**
 * 用户提示词段（动态）：本次牌组的角色 id、对照发生在骨架之前、以及**明确标注**
 * 本 run 额外提供的上下文（anchor / 定稿 General 等）——有额外上下文就**不声称盲测**。
 * 不写任何预置开局文案，也不写具体卡/技能 id。
 */
export function buildRouteCompareUserSection(characterDefIds: readonly number[], extraContext: readonly string[] = []): string {
  const ids = characterDefIds.length > 0 ? characterDefIds.join(", ") : "（牌表解析失败：请从牌组详情读取角色 defId）"
  const contextLine = extraContext.length === 0
    ? ""
    : `\n\nExtra context supplied in this run: ${extraContext.join("; ")}. The comparison is therefore **not a blind test** — you may use that material, and no blind-discovery claim is made.`
  return `# First-stage route comparison — ids to use

Your deck's character defIds (the legal \`firstCharacter\` / \`switchActive\` values): ${ids}.

This comparison happens **before** the mechanical skeleton material: the intent-mesh and script skeletons are released only after your \`route_compare\` is accepted, so the proposals and the selection are yours, not the skeleton's. Submit one \`route_compare\` command as the first command (schema, field semantics, deck-id domains, the card-source rule and the structural-difference rule are in the system prompt's "First-stage route comparison" section). Use route ids \`route_a\` / \`route_b\` (any id matching \`^[A-Za-z0-9_-]{1,32}$\` is accepted) and name the committed one in \`selectedRoute\`. Action \`defId\`s must be concrete **existing** ids: your deck's character ids / skills / cards, or — for a card your own cards or skills can generate into hand — a real action card of this version (accepted, but its source is unverified and it is not an executable claim). An invented or nonexistent id is rejected. This stage seeds no routes and invents no lines for you.${contextLine}

Submitting the comparison costs one turn. It must leave two further turns for the draft and the final. After it is accepted, submit \`draft\`, then \`final\`. A session that does not get an accepted comparison is not admitted as a discovery.`
}

/** 构造阶段：门控判定在调用方（`isV2RouteCompareStageEnabled`），这里只组装两段文本与域集 */
export function buildRouteCompareStage(input: {
  characterDefIds: readonly number[]
  cardDefIds?: readonly number[]
  skillDefIds?: readonly number[]
  /** 版本卡表（给了就启用来源判定：表内行动牌接受但标未验证；查无/非行动牌拒绝） */
  cardVocabulary?: CardVocabulary | undefined
  /** 版本技能归属索引（给了就启用归属判定 + 后台技能判据） */
  skillOwner?: SkillOwnerIndex | undefined
  extraContext?: readonly string[]
}): RouteCompareStage {
  return {
    characterDefIds: [...input.characterDefIds],
    cardDefIds: [...(input.cardDefIds ?? [])],
    skillDefIds: [...(input.skillDefIds ?? [])],
    ...(input.cardVocabulary !== undefined ? { cardVocabulary: input.cardVocabulary } : {}),
    ...(input.skillOwner !== undefined ? { skillOwner: input.skillOwner } : {}),
    systemSection: ROUTE_COMPARE_SYSTEM_SECTION,
    userSection: buildRouteCompareUserSection(input.characterDefIds, input.extraContext ?? []),
  }
}

/**
 * 对照通过后才释放的骨架段（intent mesh / script skeletons）。
 *
 * **整段原样拼接，绝不截断**（首轮刻意不给这些机械候选；它们是对照之后的参考面）。
 * 全部 body 为空 ⇒ 空串（无骨架的 v2 run 不注入任何多余抬头）。
 */
export const ROUTE_COMPARE_FOLLOW_UP_HEAD = `# Post-comparison context

Your first-stage route comparison was accepted. The mechanical skeleton material below is released now — it was withheld during the comparison so that the proposals and the selection were yours. Treat it as reference suggestions, not as the plan.`

export function buildRouteCompareFollowUp(bodies: readonly string[]): string {
  const kept = bodies.filter((b) => b.trim().length > 0)
  if (kept.length === 0) return ""
  return `${ROUTE_COMPARE_FOLLOW_UP_HEAD}\n\n${kept.join("\n\n")}`
}

// ── 定稿对照（声明面；不拿 roles.opening 当权威、不宣称机械等价）──────────────

export type FinalOpenerSource = "opening.chooseActive" | "none"

/**
 * 从定稿（或任一 GamePlanV1/V2 形态对象）读出的**声明式**开局信息。
 *
 * 口径（复审收口 ①）：可执行面 = `opening.chooseActive`（三节按数组序、逐条可带 `when`）；
 * `roles.opening` 只是**声明标签**，记录到 `rolesOpeningLabel` 但**不参与**判定，
 * 更不优先于 `opening.chooseActive`。
 *
 * Only evaluate the declared initial selection, assuming all listed characters are eligible.
 * The first unconditional row seals the prefix; preceding conditional rows can change
 * that result only if they name a different character. No predicate is guessed.
 */
export interface FinalPlanOpener {
  declaredOpeningCharacters: number[]
  rolesOpeningLabel: number | null
  singleCandidateOnlyConditional: boolean
  ambiguous: boolean
  firstCharacter: number | null
  source: FinalOpenerSource
}

export function finalOpenerOf(plan: unknown): FinalPlanOpener {
  const opening = isPlainRecord(plan) && isPlainRecord(plan.opening) ? plan.opening : {}
  const roles = isPlainRecord(plan) && isPlainRecord(plan.roles) ? plan.roles : {}
  const all = new Set<number>()
  const reachable = new Set<number>()
  let sealed = false
  for (const row of Array.isArray(opening.chooseActive) ? opening.chooseActive : []) {
    if (!isPlainRecord(row) || !isPositiveInt(row.characterDefId)) continue
    all.add(row.characterDefId)
    if (sealed) continue
    reachable.add(row.characterDefId)
    sealed = row.when === undefined || (Array.isArray(row.when) && row.when.length === 0)
  }
  const firstCharacter = sealed && reachable.size === 1 ? [...reachable][0] : null
  return {
    declaredOpeningCharacters: [...all],
    rolesOpeningLabel: isPositiveInt(roles.opening) ? roles.opening : null,
    singleCandidateOnlyConditional: all.size === 1 && !sealed,
    ambiguous: all.size > 0 && firstCharacter === null,
    firstCharacter,
    source: all.size > 0 ? "opening.chooseActive" : "none",
  }
}

/** opener 对照口径的固定免责声明（落进旁档，防止被当成机械等价证据） */
export const ROUTE_OPENER_DISCLAIMER =
  "Declared opening identity only: the final plan's rule chain is conditional, so this check does not establish that the final tree actually plays the selected line. It is not mechanical route equivalence."

export type RouteOpenerAmbiguity = "deterministic" | "multiple-conditional-candidates" | "single-conditional-candidate" | "no-declared-opening"

/** 选中路线 vs 定稿的 opener 对照记录 */
export interface RouteOpenerCheck {
  selectedRoute: string
  selectedFirstCharacter: number
  finalFirstCharacter: number | null
  finalOpenerSource: FinalOpenerSource
  /** `opening.chooseActive` 的全部声明候选（数组序、去重） */
  finalOpeningCandidates: number[]
  /** `roles.opening` 标签（只记录） */
  rolesOpeningLabel: number | null
  ambiguity: RouteOpenerAmbiguity
  /** true/false = 唯一候选且相符/不符；null = 条件候选不可定序（或未声明） */
  firstCharacterMatches: boolean | null
  actionSequence: {
    selected: string[]
    final: null
    comparable: false
    reason: string
  }
  equivalence: "declared-first-character-only" | "unverified"
  /** 为什么能/不能判定（机器可读原因的文字版） */
  reason: string
  disclaimer: string
}

/**
 * 记录「选中路线的 opener 是否与定稿一致」。
 *
 * 只比较**可判定的声明首发角色**（首个无条件行及此前各行指向同一角色）；有序动作序列
 * 显式记为不可比较（定稿是条件规则链，静态没有可执行的开口序列）。有歧义或未声明
 * 时给出 `null` 与原因，**不猜、不把 roles.opening 当权威**。
 */
export function checkRouteOpener(submission: RouteCompareSubmission, plan: unknown): RouteOpenerCheck {
  const selected = submission.proposals.find((p) => p.id === submission.selectedRoute) ?? submission.proposals[0]
  const opener = finalOpenerOf(plan)
  const selectedActions = selected.actions.map((a) => `${a.kind}${a.defId === null ? "" : `:${a.defId}`}`)
  const ambiguity: RouteOpenerAmbiguity = opener.source === "none"
    ? "no-declared-opening"
    : opener.singleCandidateOnlyConditional
      ? "single-conditional-candidate"
      : opener.ambiguous
        ? "multiple-conditional-candidates"
        : "deterministic"
  const matches = ambiguity === "deterministic" ? opener.firstCharacter === selected.firstCharacter : null
  const reason = ambiguity === "no-declared-opening"
    ? "the final plan declares no opening.chooseActive candidate, so there is nothing to compare"
    : ambiguity === "single-conditional-candidate"
      ? "opening.chooseActive declares a single candidate, but every entry for it is conditional (non-empty when), so whether it opens is state-dependent and cannot be determined statically"
      : ambiguity === "multiple-conditional-candidates"
        ? `opening.chooseActive declares ${opener.declaredOpeningCharacters.length} different candidates; which one fires first depends on runtime state, so static comparison is not possible (roles.opening is only a declared label and is not used as authority)`
        : "assuming all listed characters are eligible at initial selection, every possible first match through the first unconditional row names the same character"
  return {
    selectedRoute: selected.id,
    selectedFirstCharacter: selected.firstCharacter,
    finalFirstCharacter: opener.firstCharacter,
    finalOpenerSource: opener.source,
    finalOpeningCandidates: opener.declaredOpeningCharacters,
    rolesOpeningLabel: opener.rolesOpeningLabel,
    ambiguity,
    firstCharacterMatches: matches,
    actionSequence: {
      selected: selectedActions,
      final: null,
      comparable: false,
      reason: "the final plan declares conditional rules, not an executable ordered opener sequence; static comparison is not available",
    },
    equivalence: matches === null ? "unverified" : "declared-first-character-only",
    reason,
    disclaimer: ROUTE_OPENER_DISCLAIMER,
  }
}

// ── 准入判定（无对照 = 不准入；复审收口 ③）──────────────────────────────

export type RouteCompareRunStatus = "accepted" | "missing" | "too-late" | "out-of-order" | "rejected"

/** harness 侧的对照计数（`stats.routeCompare`；无本阶段时整键缺省） */
export interface RouteCompareRunStats {
  submitted: number
  rejected: number
  /** 首次决定命令（draft/final）先于受理对照的次数（**消耗轮次**，不再免费回问） */
  earlyDrafts: number
  /** 因「必须给 draft/final 留两轮」而被拒的次数（消耗轮次） */
  lateRefusals: number
  accepted: boolean
  /** 准入读数：只有受理过对照才为 true（无对照 ⇒ 计划仅作诊断证据，不算本次发现） */
  admitted: boolean
  status: RouteCompareRunStatus
  submittedAtTurn?: number
  selectedRoute?: string
  proposals?: number
  distinctStructures?: number
  /** 选中路线声明首发角色是否与定稿一致；null = 条件候选不可定序 / 未声明 */
  openerFirstCharacterMatch?: boolean | null
}

/** 准入判定结果（原因给调用方写进 harness / stderr / 旁档） */
export interface RouteCompareAdmission {
  admitted: boolean
  reason: string | null
}

/**
 * 准入判定：**只有受理过首段对照的 run 才算本次发现**。
 *
 * 未受理时给出稳定的原因文本（含三种违规形态与计数），调用方据此按诊断失败处理
 * （不落盘主产物、保留 harness / transcript / 旁档），而不是把「跳过必做对照」的
 * 计划当作正常发现。
 */
export function routeCompareAdmission(stats: RouteCompareRunStats): RouteCompareAdmission {
  if (stats.accepted && stats.status === "accepted") return { admitted: true, reason: null }
  const detail = stats.status === "too-late"
    ? "route_compare was submitted only after the turn budget no longer left a draft and a final"
    : stats.status === "out-of-order"
      ? "a draft/final was submitted before any route_compare attempt, so the run's first decision was not the comparison"
      : stats.status === "rejected"
        ? "every route_compare submission was rejected and none was accepted"
        : "no route_compare was submitted"
  return {
    admitted: false,
    reason: `no accepted first-stage route comparison (status=${stats.status}): ${detail}; rejected submissions=${stats.rejected}, early drafts=${stats.earlyDrafts}, late refusals=${stats.lateRefusals}`,
  }
}

// ── 落档形态（旁档 `<out>.route-compare.json`；harness 只放摘要）──────────

export interface RouteCompareRecordInput {
  turns: number
  stats: RouteCompareRunStats
  /** 被受理的提交（未受理 ⇒ null） */
  submission: RouteCompareSubmission | null
  /** 本 run 的定稿/兜底产物（失败 run / 不落盘 ⇒ undefined） */
  plan: unknown
  /**
   * 该产物是否**已落盘**（缺省 true）。未准入的 run 里 `plan` 只是诊断用的中间树
   * （不写主产物），此处传 false ⇒ 旁档加一条 note，避免把 opener 读数误读成落盘产物。
   */
  planLanded?: boolean
}

/** 旁档主体：提交全文 + 计数 + 准入判定 + opener 对照 + 口径说明 */
export interface RouteCompareRecord {
  version: 1
  mode: "v2-author-first-stage-route-comparison"
  gate: { strategyForm: "v2"; turns: number; candidates: "off" }
  status: RouteCompareRunStatus
  accepted: boolean
  admitted: boolean
  admissionReason: string | null
  submittedAtTurn?: number
  counts: { submitted: number; rejected: number; earlyDrafts: number; lateRefusals: number }
  submission: {
    proposals: Array<{ id: string; firstCharacter: number; actions: RouteActionIdentity[]; rationale: string; tradeoff: string; signature: string }>
    selectedRoute: string
    distinctStructures: number
    /**
     * 非阻塞观察（来源未验证的表内行动牌、因代放放弃的后台判定）。空数组 = 所有动作身份
     * 的来源都确定。这里的内容**不构成可执行性证明**。
     */
    advisories: string[]
  } | null
  opener: RouteOpenerCheck | null
  notes: string[]
}

/**
 * 构造旁档主体（纯函数；调用方负责写文件与把摘要塞进 harness）。
 * 未受理 ⇒ `submission`/`opener` 为 null，`notes` 说明为什么没有记录；`admitted` 与
 * `admissionReason` 直接来自 `routeCompareAdmission`（准入判定单点）。
 */
export function buildRouteCompareRecord(input: RouteCompareRecordInput): RouteCompareRecord {
  const { stats, submission } = input
  const admission = routeCompareAdmission(stats)
  const notes: string[] = []
  if (!admission.admitted) notes.push(admission.reason ?? "not admitted")
  if (submission !== null && (input.plan === undefined || input.plan === null)) {
    notes.push("no landed plan was available, so the opener comparison was not run")
  }
  if (input.planLanded === false && input.plan !== undefined && input.plan !== null) {
    notes.push("the run was not admitted: the opener comparison below was computed against the diagnostic (non-landed) tree")
  }
  const opener = submission !== null && input.plan !== undefined && input.plan !== null ? checkRouteOpener(submission, input.plan) : null
  if (submission !== null) {
    for (const advisory of submission.advisories) notes.push(`unverified: ${advisory}`)
  }
  if (opener !== null && opener.ambiguity !== "deterministic") {
    notes.push(`opener comparison is ${opener.ambiguity}: ${opener.reason}`)
  }
  return {
    version: 1,
    mode: "v2-author-first-stage-route-comparison",
    gate: { strategyForm: "v2", turns: input.turns, candidates: "off" },
    status: stats.status,
    accepted: stats.accepted,
    admitted: admission.admitted,
    admissionReason: admission.reason,
    ...(stats.submittedAtTurn !== undefined ? { submittedAtTurn: stats.submittedAtTurn } : {}),
    counts: {
      submitted: stats.submitted,
      rejected: stats.rejected,
      earlyDrafts: stats.earlyDrafts,
      lateRefusals: stats.lateRefusals,
    },
    submission: submission === null
      ? null
      : {
        proposals: submission.proposals.map((p) => ({ id: p.id, firstCharacter: p.firstCharacter, actions: p.actions, rationale: p.rationale, tradeoff: p.tradeoff, signature: p.signature })),
        selectedRoute: submission.selectedRoute,
        distinctStructures: submission.distinctStructures,
        advisories: submission.advisories,
      },
    opener,
    notes,
  }
}
