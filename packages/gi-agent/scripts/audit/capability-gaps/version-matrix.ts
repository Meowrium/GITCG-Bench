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
 * version-matrix.ts —— 排查线五 E1：v4.8.0 / v6.3.0 / v6.6.0 三版卡牌静态事实差异。
 *
 * 每个版本算一遍四件事，按 defId 比对：
 *   1. 静态目标分类：在 `undefined` 状态下调打牌技能的 `initiativeSkillConfig.getTarget`。
 *      返回 `[{ targets: [] }]` ⇒ 该牌没有逐目标候选（none）；抛错 ⇒ 有目标来源，需要
 *      state 求值（true）。再按数据源码里该定义块的 builder 链判定目标是「每个我方角色
 *      各一个」（food / weapon / artifact / technique / talent / eventTalent）、
 *      「全体我方角色」（combatFood，无逐目标候选）还是「指定查询」（addTarget 字面量）。
 *   2. 标签：`EntityDefinition.tags`（排序后比对）。
 *   3. 费用：打牌技能 `initiativeSkillConfig.requiredCost`（骰面 × 个数，按骰面名排序）。
 *   4. 是否快动作：`initiativeSkillConfig.shouldFast`。
 *
 * 版本以 `@gi-tcg/core` 的 VERSIONS 为准；v6.6.0 是 CURRENT_VERSION，走当前数据定义，
 * 旧版本走 `packages/data/src/old_versions`。源码块的版本选择复刻
 * `resolveOfficialVersion`：无 `until` 的定义取 `since <= 版本` 中 `since` 最大者；
 * 有 `until` 的旧版覆盖取 `until >= 版本` 中 `until` 最小者，没有覆盖才用前者。
 *
 * 用法（在 packages/gi-agent 下）：
 *   pnpm exec gnx scripts/audit/capability-gaps/version-matrix.ts
 *   pnpm exec gnx scripts/audit/capability-gaps/version-matrix.ts --empirical=50
 *
 * 产物（相对 packages/gi-agent）：
 *   output/capability-gap-audit-20261023/line5/version-matrix.json
 *   output/capability-gap-audit-20261023/line5/version-matrix.md
 *
 * 边界：实测对照只在语料里存在对应 gv 的版本上做（v4.8.0 400 局、v6.6.0 304 局）；
 * v6.3.0 无对局日志，只做静态分类。
 */

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  CURRENT_VERSION,
  VERSIONS,
  getVersionBehavior,
  playSkillOfCard,
  type Version,
} from "@gi-tcg/core"
import { DiceType } from "@gi-tcg/typings"
import data from "@gi-tcg/data"

type GameData = ReturnType<typeof data>
type EntityDefinition = GameData["entities"] extends ReadonlyMap<number, infer V> ? V : never
type PlaySkill = ReturnType<typeof playSkillOfCard>

/** 版本比较（core 的 versionCompare 不在根导出里，这里按 VERSIONS 下标实现同一判定）。 */
function versionCompare(a: string, b: string): number {
  return VERSIONS.indexOf(a as Version) - VERSIONS.indexOf(b as Version)
}

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const DATA_SRC_DIR = join(PKG_DIR, "..", "data", "src")
const OUTPUT_DIR = join(PKG_DIR, "output", "capability-gap-audit-20261023", "line5")
const CORPUS_DIR = join(PKG_DIR, "output", "plan-oneshot")

/** 计划里能引用的卡牌类别（deck 卡）；status / combatStatus / summon 不算卡牌。 */
const CARD_TYPES: ReadonlySet<string> = new Set(["eventCard", "support", "equipment"])

/** 待比对版本：按任务要求固定三版，缺失者从 VERSIONS 里剔除并记一条警告。 */
const REQUESTED_VERSIONS: readonly string[] = ["v4.8.0", "v6.3.0", "v6.6.0"]

/** 骰面名（requirement 侧；`Aligned` 即 .costSame/.costAligned，`Void` 即 .costVoid）。 */
const DICE_NAMES: ReadonlyMap<number, string> = new Map<number, string>([
  [DiceType.Void, "void"],
  [DiceType.Cryo, "cryo"],
  [DiceType.Hydro, "hydro"],
  [DiceType.Pyro, "pyro"],
  [DiceType.Electro, "electro"],
  [DiceType.Anemo, "anemo"],
  [DiceType.Geo, "geo"],
  [DiceType.Dendro, "dendro"],
  [DiceType.Aligned, "aligned"],
  [DiceType.Energy, "energy"],
  [DiceType.Legend, "legend"],
])

/** 目标分类：none = 无逐目标候选；per-character = 每个我方角色各一个目标；
 *  all-characters = 全体我方角色（无逐目标候选，combatFood）；
 *  query = 指定查询；absent = 该版本没有这张牌。 */
type TargetKind = "none" | "per-character" | "all-characters" | "query" | "absent"

interface CostEntry {
  dice: string
  count: number
}

interface SourceTargetFacts {
  /** 数据源码该定义块里出现的打牌目标方法（按出现序，去重）。 */
  methods: string[]
  /** addTarget / talent 家族的字面量查询（原样，未求值）。 */
  queries: string[]
  /** `.food({ injuredOnly: true })`：v6.1.0 之前只能对受伤角色使用。 */
  injuredOnly: boolean
  since: string
  until: string | null
  file: string
}

interface CardFacts {
  defId: number
  name: string | null
  present: boolean
  obtainable: boolean
  type: string
  playSkillId: number | null
  targetKind: TargetKind
  targetMethods: string[]
  targetQueries: string[]
  injuredOnly: boolean
  /**
   * 该版本下 injuredOnly 食物是否真的限制目标：源码带 injuredOnly 标记，且该版本的
   * versionBehavior.foodOmitInjuredOnly 为假（v6.1.0 之前）⇒ 满血角色不进候选。
   */
  injuredOnlyRestricted: boolean
  /** getTarget(undefined, undefined) 是否在求值 state 时抛错（= 有目标来源）。 */
  targetNeedsState: boolean
  tags: string[]
  cost: CostEntry[]
  costSize: number
  fastAction: boolean
}

interface VersionMatrix {
  version: string
  isCurrent: boolean
  cardCount: number
  obtainableCardCount: number
  counts: Record<TargetKind, number>
  versionBehavior: Record<string, boolean | string>
  cards: Map<number, CardFacts>
}

interface FieldDiff {
  field: string
  values: Record<string, unknown>
}

interface CardDiff {
  defId: number
  name: string | null
  obtainable: boolean
  presence: Record<string, boolean>
  fields: FieldDiff[]
  planImpacts: string[]
}

interface EmpiricalSample {
  version: string
  games: number
  decisionPoints: number
  playCardCandidates: number
  /** defId → {candidates, withTargets, targetLengths} */
  perCard: Map<number, { candidates: number; withTargets: number; targetLengths: Map<number, number> }>
  mismatches: Array<{ defId: number; staticTargetKind: TargetKind; observed: string; count: number }>
}

// ── 数据源码：定义块与目标方法 ────────────────────────────────────────────

interface RawCardBlock {
  defId: number
  block: string
  since: string
  until: string | null
  file: string
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(full, out)
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full)
    }
  }
  return out
}

/** 取出源码里每个 `card(<defId>)` 链到 `.done()` 的块文本与 since/until。 */
function parseCardBlocks(): Map<number, RawCardBlock[]> {
  const byId = new Map<number, RawCardBlock[]>()
  for (const file of collectSourceFiles(DATA_SRC_DIR)) {
    let source: string
    try {
      source = readFileSync(file, "utf-8")
    } catch {
      continue
    }
    const starts = [...source.matchAll(/\bcard\((\d+)\)/g)]
    for (let i = 0; i < starts.length; i++) {
      const match = starts[i]
      const startIdx = match.index ?? 0
      const doneIdx = source.indexOf(".done()", startIdx)
      const nextIdx = i + 1 < starts.length ? (starts[i + 1].index ?? source.length) : source.length
      const endIdx = doneIdx >= 0 && doneIdx < nextIdx ? doneIdx + ".done()".length : nextIdx
      const block = source.slice(startIdx, endIdx)
      const sinceMatch = /\.since\("(v[0-9.]+)"\)/.exec(block)
      const untilMatch = /\.until\("(v[0-9.]+)"\)/.exec(block)
      const defId = Number(match[1])
      const entry: RawCardBlock = {
        defId,
        block,
        since: sinceMatch ? sinceMatch[1] : VERSIONS[0],
        until: untilMatch ? untilMatch[1] : null,
        file,
      }
      const list = byId.get(defId) ?? []
      list.push(entry)
      byId.set(defId, list)
    }
  }
  return byId
}

/** 复刻 resolveOfficialVersion：该版本下生效的定义块。 */
function activeBlock(blocks: readonly RawCardBlock[], version: Version): RawCardBlock | null {
  const admitted = blocks.filter((b) => versionCompare(version, b.since) >= 0)
  const sinceBlocks = admitted.filter((b) => b.until === null)
  const untilBlocks = admitted
    .filter((b) => b.until !== null && versionCompare(b.until, version) >= 0)
    .toSorted((a, b) => versionCompare(a.until ?? VERSIONS[0], b.until ?? VERSIONS[0]))
  if (untilBlocks.length > 0) return untilBlocks[0]
  if (sinceBlocks.length > 0) {
    return sinceBlocks.toSorted((a, b) => versionCompare(a.since, b.since))[sinceBlocks.length - 1]
  }
  return null
}

const TARGET_METHOD_RE = /\.(food|combatFood|technique|weapon|artifact|talent|eventTalent|addTarget)\(/g

function sourceTargetFacts(block: RawCardBlock | null): SourceTargetFacts {
  if (block === null) {
    return { methods: [], queries: [], injuredOnly: false, since: VERSIONS[0], until: null, file: "" }
  }
  const methods: string[] = []
  for (const match of block.block.matchAll(TARGET_METHOD_RE)) {
    const method = match[1]
    if (!methods.includes(method)) methods.push(method)
  }
  const queries: string[] = []
  for (const match of block.block.matchAll(/\.addTarget\(\s*(["'`])([\s\S]*?)\1\s*\)/g)) {
    queries.push(match[2])
  }
  for (const match of block.block.matchAll(/\.eventTalent\([^)]*\)/g)) {
    queries.push(match[0])
  }
  const injuredOnly = /\.food\(\{[^}]*injuredOnly:\s*true/.test(block.block)
  return {
    methods,
    queries,
    injuredOnly,
    since: block.since,
    until: block.until,
    file: block.file,
  }
}

function targetKindOf(facts: SourceTargetFacts, playSkill: PlaySkill): TargetKind {
  if (facts.methods.includes("combatFood")) return "all-characters"
  if (facts.methods.includes("addTarget")) return "query"
  if (facts.methods.length > 0) return "per-character"
  // 源码里没有目标方法，但运行时 getTarget 仍要 state ⇒ 归入 query 并单独记录。
  if (playSkill !== null) {
    try {
      playSkill.initiativeSkillConfig.getTarget(undefined, undefined)
      return "none"
    } catch {
      return "query"
    }
  }
  return "none"
}

// ── 运行时取数（GameData 按版本解析） ─────────────────────────────────────

function costEntriesOf(def: EntityDefinition): { cost: CostEntry[]; size: number } {
  const playSkill = playSkillOfCard(def)
  if (playSkill === null) return { cost: [], size: 0 }
  const entries: CostEntry[] = []
  for (const [dice, count] of playSkill.initiativeSkillConfig.requiredCost.entries()) {
    entries.push({ dice: DICE_NAMES.get(dice) ?? `unknown(${dice})`, count })
  }
  entries.sort((a, b) => (a.dice < b.dice ? -1 : a.dice > b.dice ? 1 : 0))
  const size = entries.reduce((acc, e) => acc + e.count, 0)
  return { cost: entries, size }
}

function probeTarget(playSkill: PlaySkill): { needsState: boolean; empty: boolean } {
  if (playSkill === null) return { needsState: false, empty: true }
  try {
    const lists = playSkill.initiativeSkillConfig.getTarget(undefined, undefined)
    const first = Array.isArray(lists) ? (lists[0] as { targets?: unknown[] } | undefined) : undefined
    const empty = lists.length === 1 && Array.isArray(first?.targets) && first.targets.length === 0
    return { needsState: false, empty }
  } catch {
    return { needsState: true, empty: false }
  }
}

function buildVersionMatrix(
  version: Version,
  blocks: Map<number, RawCardBlock[]>,
  nameOf: (defId: number) => string | null,
  gameData: GameData,
): VersionMatrix {
  const cards = new Map<number, CardFacts>()
  const counts: Record<TargetKind, number> = {
    none: 0,
    "per-character": 0,
    "all-characters": 0,
    query: 0,
    absent: 0,
  }
  let obtainableCardCount = 0
  const behavior = getVersionBehavior(version)
  for (const [defId, def] of gameData.entities) {
    if (!CARD_TYPES.has(def.type)) continue
    const block = activeBlock(blocks.get(defId) ?? [], version)
    const facts = sourceTargetFacts(block)
    const playSkill = playSkillOfCard(def)
    const targetKind = targetKindOf(facts, playSkill)
    const probe = probeTarget(playSkill)
    const { cost, size } = costEntriesOf(def)
    const tags = [...def.tags].map(String).sort()
    if (def.obtainable) obtainableCardCount++
    counts[targetKind]++
    cards.set(defId, {
      defId,
      name: nameOf(defId),
      present: true,
      obtainable: def.obtainable,
      type: def.type,
      playSkillId: playSkill === null ? null : playSkill.id,
      targetKind,
      targetMethods: facts.methods,
      targetQueries: facts.queries,
      injuredOnly: facts.injuredOnly,
      injuredOnlyRestricted: facts.injuredOnly && !behavior.foodOmitInjuredOnly,
      targetNeedsState: probe.needsState,
      tags,
      cost,
      costSize: size,
      fastAction: playSkill === null ? false : playSkill.initiativeSkillConfig.shouldFast,
    })
  }
  return {
    version,
    isCurrent: version === CURRENT_VERSION,
    cardCount: cards.size,
    obtainableCardCount,
    counts,
    versionBehavior: {
      defaultRecreateBehavior: behavior.defaultRecreateBehavior,
      foodOmitInjuredOnly: behavior.foodOmitInjuredOnly,
      disposeMaxCostHandsAbortPreview: behavior.disposeMaxCostHandsAbortPreview,
      diceCostApplyAttachments: behavior.diceCostApplyAttachments,
    },
    cards,
  }
}

// ── 差异与计划影响 ─────────────────────────────────────────────────────────

const COMPARED_FIELDS: readonly string[] = [
  "targetKind",
  "targetQueries",
  "injuredOnly",
  "injuredOnlyRestricted",
  "tags",
  "cost",
  "costSize",
  "fastAction",
]

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function planImpactsOf(field: string, values: Record<string, unknown>): string {
  switch (field) {
    case "targetKind": {
      const entries = Object.entries(values)
      const parts = entries.map(([v, kind]) => `${v}=${String(kind)}`).join("，")
      const hasNone = entries.some(([, kind]) => kind === "none" || kind === "all-characters")
      const hasTarget = entries.some(([, kind]) => kind === "per-character" || kind === "query")
      if (hasNone && hasTarget) {
        return `目标分类跨版本变化（${parts}）：无逐目标候选的版本上写数字 target 的规则按 matchTarget 数字腿永久零匹配；需要选目标的版本上不写 target 时引擎要求选目标。`
      }
      return `目标分类跨版本变化（${parts}）：按版本核对 target 写法（数字编号还是省略）。`
    }
    case "targetQueries": {
      const entries = Object.entries(values)
        .map(([v, q]) => `${v}=${JSON.stringify(q)}`)
        .join("，")
      return `目标查询字面量跨版本变化（${entries}）：引用该牌的计划按版本的候选集合核对 target 是否可达。`
    }
    case "injuredOnly":
    case "injuredOnlyRestricted": {
      return "该牌带 injuredOnly 食物标记且目标集合随版本变化：v6.1.0 之前满血角色不进候选（只能对受伤角色使用），v6.1.0 起满血角色也进候选；把 target 写死指向满血角色的规则在 v4.8.0 下零匹配。"
    }
    case "tags": {
      const entries = Object.entries(values)
        .map(([v, t]) => `${v}=${JSON.stringify(t)}`)
        .join("，")
      return `卡牌标签跨版本变化（${entries}）：card_tag / require_tag 过滤按版本核对。`
    }
    case "cost":
    case "costSize": {
      const entries = Object.entries(values)
        .map(([v, c]) => `${v}=${JSON.stringify(c)}`)
        .join("，")
      return `费用跨版本变化（${entries}）：计划的骰子预算与 cost 闸按版本核对。`
    }
    case "fastAction": {
      return "快动作标记跨版本变化：与同回合出手时序、是否消耗行动权相关，按版本核对规则里的顺序假设。"
    }
    default:
      return `${field} 跨版本变化。`
  }
}

function buildDiffs(matrices: readonly VersionMatrix[], order: readonly string[]): CardDiff[] {
  const defIds = new Set<number>()
  for (const m of matrices) for (const id of m.cards.keys()) defIds.add(id)
  const diffs: CardDiff[] = []
  for (const defId of [...defIds].sort((a, b) => a - b)) {
    const presence: Record<string, boolean> = {}
    const perVersion: Array<[string, CardFacts | undefined]> = []
    for (const version of order) {
      const matrix = matrices.find((m) => m.version === version)!
      const facts = matrix.cards.get(defId)
      presence[version] = facts !== undefined
      perVersion.push([version, facts])
    }
    const fields: FieldDiff[] = []
    const presentVersions = perVersion.filter(([, f]) => f !== undefined)
    const missingVersions = perVersion.filter(([, f]) => f === undefined)
    if (missingVersions.length > 0 && presentVersions.length > 0) {
      fields.push({
        field: "presence",
        values: Object.fromEntries(perVersion.map(([v, f]) => [v, f !== undefined])),
      })
    }
    for (const field of COMPARED_FIELDS) {
      const values: Record<string, unknown> = {}
      let differs = false
      let first: unknown = undefined
      let sawFirst = false
      for (const [version, facts] of presentVersions) {
        const value = facts === undefined ? null : (facts as unknown as Record<string, unknown>)[field]
        values[version] = value
        if (!sawFirst) {
          first = value
          sawFirst = true
        } else if (!sameJson(first, value)) {
          differs = true
        }
      }
      if (differs) fields.push({ field, values })
    }
    if (fields.length === 0) continue
    const name = presentVersions[0]?.[1]?.name ?? null
    const obtainable = presentVersions.some(([, f]) => f?.obtainable === true)
    const impacts: string[] = []
    for (const diff of fields) {
      if (diff.field === "presence") {
        const entries = Object.entries(diff.values)
          .map(([v, p]) => `${v}=${p ? "有" : "无"}`)
          .join("，")
        impacts.push(`卡牌在该版本不存在（${entries}）：card_def_id 引用与 skill_def_id 按版本核对。`)
        continue
      }
      impacts.push(planImpactsOf(diff.field, diff.values))
    }
    diffs.push({ defId, name, obtainable, presence, fields, planImpacts: impacts })
  }
  return diffs
}

// ── 实测对照（只对有 gv 日志的版本） ───────────────────────────────────────

interface StateLogEntry {
  canResume: boolean
  state: { phase: string }
}

function listGameDirs(limitPerVersion: number, wanted: readonly Version[]): Map<string, string[]> {
  const byVersion = new Map<string, string[]>()
  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (!entry.isDirectory()) continue
      const logPath = join(full, "game_state_log.json")
      try {
        if (statSync(logPath).isFile()) {
          const raw = JSON.parse(readFileSync(logPath, "utf-8")) as { gv?: string }
          const gv = raw.gv
          if (gv !== undefined && (wanted as readonly string[]).includes(gv)) {
            const bucket = byVersion.get(gv) ?? []
            if (bucket.length < limitPerVersion) bucket.push(full)
            byVersion.set(gv, bucket)
          }
          continue
        }
      } catch {
        // 不是单局目录：继续向下走
      }
      walk(full)
    }
  }
  walk(CORPUS_DIR)
  return byVersion
}

async function sampleEmpirical(
  matrices: readonly VersionMatrix[],
  perVersion: number,
): Promise<EmpiricalSample[]> {
  const wanted = matrices.map((m) => m.version)
  const dirsByVersion = listGameDirs(perVersion, wanted)
  const { deserializeGameStateLog } = await import("@gi-tcg/core")
  const { legalActions } = await import("../../../src/mcts/engine-step.js")
  const out: EmpiricalSample[] = []
  for (const version of wanted) {
    const dirs = dirsByVersion.get(version) ?? []
    const matrix = matrices.find((m) => m.version === version)!
    const perCard = new Map<number, { candidates: number; withTargets: number; targetLengths: Map<number, number> }>()
    let decisionPoints = 0
    let playCardCandidates = 0
    for (const dir of dirs) {
      const raw = JSON.parse(readFileSync(join(dir, "game_state_log.json"), "utf-8"))
      const gd = data(version as Version)
      const stateLog = deserializeGameStateLog(gd, raw) as StateLogEntry[]
      let points = 0
      for (const entry of stateLog) {
        if (!entry.canResume || entry.state.phase !== "action") continue
        if (points >= 20) break
        points++
        decisionPoints++
        const actions = await legalActions(entry.state as never)
        for (const action of actions) {
          const typed = action as unknown as {
            type?: string
            targets?: readonly unknown[]
            skill?: { caller?: { definition?: { id?: number } } }
          }
          if (typed.type !== "playCard") continue
          const defId = typed.skill?.caller?.definition?.id
          if (defId === undefined) continue
          playCardCandidates++
          const targets = typed.targets
          const record = perCard.get(defId) ?? { candidates: 0, withTargets: 0, targetLengths: new Map<number, number>() }
          record.candidates++
          const length = Array.isArray(targets) ? targets.length : 0
          record.targetLengths.set(length, (record.targetLengths.get(length) ?? 0) + 1)
          if (length > 0) record.withTargets++
          perCard.set(defId, record)
        }
      }
    }
    const mismatches: EmpiricalSample["mismatches"] = []
    for (const [defId, record] of perCard) {
      const kind = matrix.cards.get(defId)?.targetKind ?? "absent"
      const expectsTargets = kind === "per-character" || kind === "query"
      if (expectsTargets && record.withTargets === 0) {
        mismatches.push({
          defId,
          staticTargetKind: kind,
          observed: `静态判有目标来源，实测 ${record.candidates} 个候选里 0 个带 target（target 长度分布 ${JSON.stringify([...record.targetLengths])}）`,
          count: record.candidates,
        })
      }
      if (!expectsTargets && record.withTargets > 0) {
        mismatches.push({
          defId,
          staticTargetKind: kind,
          observed: `静态判无逐目标候选，实测 ${record.withTargets}/${record.candidates} 个候选带 target（target 长度分布 ${JSON.stringify([...record.targetLengths])}）`,
          count: record.withTargets,
        })
      }
    }
    out.push({ version, games: dirs.length, decisionPoints, playCardCandidates, perCard, mismatches })
  }
  return out
}

// ── 产物 ──────────────────────────────────────────────────────────────────

function matrixToJson(m: VersionMatrix): Record<string, unknown> {
  return {
    version: m.version,
    isCurrent: m.isCurrent,
    cardCount: m.cardCount,
    obtainableCardCount: m.obtainableCardCount,
    targetClassCounts: m.counts,
    versionBehavior: m.versionBehavior,
    cards: [...m.cards.values()]
      .toSorted((a, b) => a.defId - b.defId)
      .map((c) => ({
        defId: c.defId,
        name: c.name,
        obtainable: c.obtainable,
        type: c.type,
        playSkillId: c.playSkillId,
        targetKind: c.targetKind,
        targetMethods: c.targetMethods,
        targetQueries: c.targetQueries,
        injuredOnly: c.injuredOnly,
        injuredOnlyRestricted: c.injuredOnlyRestricted,
        targetNeedsState: c.targetNeedsState,
        tags: c.tags,
        cost: c.cost,
        costSize: c.costSize,
        fastAction: c.fastAction,
      })),
  }
}

function renderMarkdown(
  matrices: readonly VersionMatrix[],
  diffs: readonly CardDiff[],
  empirical: readonly EmpiricalSample[],
  warnings: readonly string[],
): string {
  const lines: string[] = []
  const order = matrices.map((m) => m.version)
  lines.push("# 线五 E1：v4.8.0 / v6.3.0 / v6.6.0 版本矩阵")
  lines.push("")
  lines.push(`生成时间：${new Date().toISOString()}`)
  lines.push(`版本来源：@gi-tcg/core VERSIONS（CURRENT_VERSION = ${CURRENT_VERSION}）`)
  lines.push("")
  lines.push("## 各版本静态分类计数")
  lines.push("")
  lines.push(`| 版本 | 卡牌数 | 可获得卡 | none | per-character | all-characters | query |`)
  lines.push(`|---|---|---|---|---|---|---|`)
  for (const m of matrices) {
    lines.push(
      `| ${m.version}${m.isCurrent ? "（当前）" : ""} | ${m.cardCount} | ${m.obtainableCardCount} | ${m.counts.none} | ${m.counts["per-character"]} | ${m.counts["all-characters"]} | ${m.counts.query} |`,
    )
  }
  lines.push("")
  lines.push("## 有差异的卡牌")
  lines.push("")
  const obtainableDiffs = diffs.filter((d) => d.obtainable)
  const hiddenDiffs = diffs.filter((d) => !d.obtainable)
  lines.push(`可获得卡差异 ${obtainableDiffs.length} 张；不可获得卡（对局内生成物）差异 ${hiddenDiffs.length} 张；合计 ${diffs.length} 张。`)
  lines.push("")
  for (const target of [obtainableDiffs, hiddenDiffs]) {
    if (target.length === 0) continue
    if (target === hiddenDiffs) {
      lines.push("### 不可获得卡（对局内生成物）")
      lines.push("")
    }
    lines.push(`| 卡牌编号 | 名称 | 差异字段 | ${order.join(" | ")} |`)
    lines.push(`|---|---|---|${order.map(() => "---").join("|")}|`)
    for (const diff of target) {
      const fields = diff.fields.map((f) => f.field).join(" / ")
      const cells = order.map((version) => {
        const facts = matrices.find((m) => m.version === version)!.cards.get(diff.defId)
        if (facts === undefined) return "无此牌"
        const parts: string[] = []
        for (const field of diff.fields) {
          const value = (facts as unknown as Record<string, unknown>)[field.field]
          if (field.field === "presence") continue
          parts.push(`${field.field}=${JSON.stringify(value)}`)
        }
        return parts.join("；") || "—"
      })
      lines.push(`| ${diff.defId} | ${diff.name ?? "—"} | ${fields} | ${cells.join(" | ")} |`)
    }
    lines.push("")
  }
  lines.push("## 实测对照")
  lines.push("")
  if (empirical.length === 0) {
    lines.push("本次未做实测对照（只做静态分类）。")
  } else {
    for (const sample of empirical) {
      lines.push(
        `- ${sample.version}：${sample.games} 局、${sample.decisionPoints} 个决策点、${sample.playCardCandidates} 个 playCard 候选；不一致 ${sample.mismatches.length} 张牌。`,
      )
      for (const mismatch of sample.mismatches.slice(0, 20)) {
        lines.push(`  - ${mismatch.defId}（静态 ${mismatch.staticTargetKind}）：${mismatch.observed}`)
      }
    }
  }
  if (warnings.length > 0) {
    lines.push("")
    lines.push("## 警告")
    lines.push("")
    for (const warning of warnings) lines.push(`- ${warning}`)
  }
  lines.push("")
  return lines.join("\n")
}

async function main(): Promise<void> {
  const warnings: string[] = []
  const versions = REQUESTED_VERSIONS.filter((v) => {
    if ((VERSIONS as readonly string[]).includes(v)) return true
    warnings.push(`VERSIONS 里没有 ${v}，已跳过`)
    return false
  }) as Version[]
  if (versions.length === 0) throw new Error("没有可比对的版本")

  const empiricalArg = process.argv.find((arg) => arg.startsWith("--empirical="))
  const empiricalCount = empiricalArg === undefined ? 0 : Number(empiricalArg.slice("--empirical=".length))

  const blocks = parseCardBlocks()
  // 名字优先取数据源码 JSDoc @name：GameData 的 EntityDefinition 不带名字。
  const table = (await import("../../../src/runtime/plan-oneshot/card-face-table.js")).buildCardFaceTable({
    dataSrcDir: DATA_SRC_DIR,
  })
  const nameOf = (defId: number): string | null => {
    const name = table.nameOf?.(defId)
    return name === undefined ? null : name
  }

  const matrices: VersionMatrix[] = []
  for (const version of versions) {
    matrices.push(buildVersionMatrix(version, blocks, nameOf, data(version)))
  }
  const diffs = buildDiffs(matrices, versions)
  const empirical = empiricalCount > 0 ? await sampleEmpirical(matrices, empiricalCount) : []

  mkdirSync(OUTPUT_DIR, { recursive: true })
  const jsonPath = join(OUTPUT_DIR, "version-matrix.json")
  writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        versions: versions.map((m) => m),
        currentVersion: CURRENT_VERSION,
        warnings,
        matrices: matrices.map(matrixToJson),
        diffCount: diffs.length,
        obtainableDiffCount: diffs.filter((d) => d.obtainable).length,
        diffs,
        empirical: empirical.map((e) => ({
          version: e.version,
          games: e.games,
          decisionPoints: e.decisionPoints,
          playCardCandidates: e.playCardCandidates,
          perCard: [...e.perCard.entries()].map(([defId, r]) => ({
            defId,
            candidates: r.candidates,
            withTargets: r.withTargets,
            targetLengths: [...r.targetLengths.entries()],
          })),
          mismatches: e.mismatches,
        })),
      },
      null,
      2,
    ),
    "utf-8",
  )

  const mdPath = join(OUTPUT_DIR, "version-matrix.md")
  writeFileSync(mdPath, renderMarkdown(matrices, diffs, empirical, warnings), "utf-8")

  console.log(`版本：${versions.join(", ")}（当前 ${CURRENT_VERSION}）`)
  for (const m of matrices) {
    console.log(
      `${m.version}: 卡牌 ${m.cardCount}（可获得 ${m.obtainableCardCount}）none=${m.counts.none} per-character=${m.counts["per-character"]} all-characters=${m.counts["all-characters"]} query=${m.counts.query}`,
    )
  }
  console.log(`差异卡牌 ${diffs.length} 张（可获得 ${diffs.filter((d) => d.obtainable).length}）`)
  for (const diff of diffs.filter((d) => d.obtainable).slice(0, 30)) {
    console.log(`  ${diff.defId} ${diff.name ?? ""}: ${diff.fields.map((f) => f.field).join(",")}`)
  }
  for (const sample of empirical) {
    console.log(
      `实测 ${sample.version}: 局 ${sample.games} 决策点 ${sample.decisionPoints} 候选 ${sample.playCardCandidates} 不一致 ${sample.mismatches.length}`,
    )
    for (const mismatch of sample.mismatches.slice(0, 10)) {
      console.log(`  mismatch ${mismatch.defId}: ${mismatch.observed}`)
    }
  }
  for (const warning of warnings) console.log(`警告：${warning}`)
  console.log(`写入 ${jsonPath}`)
  console.log(`写入 ${mdPath}`)
}

await main()
