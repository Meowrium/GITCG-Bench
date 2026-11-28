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
// along with this program. If not, see <https://www.gnu.org/licenses/>.

/**
 * 泛化读数（G1 / G4）的**输入生产者**：既有批次/trace 产物 → 统计模块的逐局输入。
 *
 * 两个硬约束（口径来源 = 统计模块的头部注释与审阅意见）：
 *
 * 1. **G1 的逐局标签是二元集合**：`matchedRuleKeys` = 该局该计划**至少命中一次**的规则键
 *    （`formatRuleKey` 形态）。**禁止**把 summary 的 `perRuleHits`（决策点次数）当逐局标签——
 *    那里同一局的多次命中已经被累加，直接当二元标记会把同一局重复计成多个样本。本模块
 *    只从 **trace 的 `entries[].matchedRule`** 推逐局键集，summary 只用于取结局分/种子/座位。
 * 2. **G4 的骰面必须是首 roll、任何 policy 行动之前**：逐局骰面只经
 *    `dice-statum` 的 {@link openingDiceOfTrace}（首个 `rerollDice` 决策点的决策前快照）
 *    取得；取不到就**不出行**（计入 skipped，不推断、不回填、不用 summary 反推）。
 *
 * 其它保留口径：
 * - 分层边界 = matchup（相对路径，编码 pair/env/卡组对位）× planSide × 可选 opponent（pair 名
 *   里 `__vs__` 的另一侧玩家 id）；
 * - seed 原样搬运：座次对局共享同 seed ⇒ 统计侧仍按 seed 簇切半/置换；
 * - 池标签（`pool`）原样落盘：G1 只允许评级池/封存池，证据池不得进 G1 分母；G4 的
 *   evidence 与 rating 两组行**分开**产出，互不混用（evidence 只看骰面是否出现过，结局分不参与）；
 * - 缺样本一律不出行并记原因（`missing-trace` / `unparsable-trace` / `no-summary` /
 *   `no-initial-dice` / `no-element-set` / `missing-plan-meta`），不拿 0 或空值充数。
 */

import { readFile, readdir } from "node:fs/promises"
import { join, relative } from "node:path"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { DeckConfig } from "@gi-tcg/core"
import { formatRuleKey, type RuleLayer } from "./rule-key.js"
import { elementOfCharacterDefId } from "./fields.js"
import {
  GENERALIZATION_INPUT_SCHEMA,
  type GeneralizationGameRow,
  type GeneralizationInput,
} from "./generalization-stats.js"
import {
  DICE_STRATUM_INPUT_SCHEMA,
  openingDiceOfTrace,
  type DiceStratumGameRow,
  type DiceStratumInput,
} from "./dice-stratum.js"

/**
 * A3 输入 sidecar 的 schema —— **单一来源在 `dice-stratum.ts`**（与报告 schema 并列定义），
 * 这里只做再导出，避免两处各写一个字面量后漂移（t33：早前输入/报告共用 `plan-dice-stratum/1`，
 * 生产者却写 `plan-dice-stratum-input/1`，导致 `--input` 复算被 parser 拒收）。
 */
export { DICE_STRATUM_INPUT_SCHEMA } from "./dice-stratum.js"

/** 逐局跳过原因（封闭集；报告逐条落盘，不静默丢样本） */
export type SkippedGameReason =
  | "missing-trace"
  | "unparsable-trace"
  | "missing-plan-meta"
  | "no-initial-dice"
  | "no-element-set"

export interface SkippedGame {
  /** 相对源根目录的游戏路径（便于人工复核） */
  game: string
  reason: SkippedGameReason
  detail?: string
}

/** 生产者记账（随输入旁档一起落盘；读侧据此核对分母） */
export interface GeneralizationProducerNotes {
  schema: "plan-generalization-producer/1"
  /** 每个源目录的读入结果 */
  sources: Array<{
    dir: string
    pool?: string
    side: 0 | 1
    cells: number
    games: number
    skipped: number
  }>
  /** 逐局跳过明细（按 game 升序） */
  skipped: SkippedGame[]
  /** 规则键来源声明（防止读侧误以为来自 summary.perRuleHits） */
  matchedRuleKeysSource: "trace.entries[].matchedRule"
  /** 元素集来源声明（A3 只有在需要时才推导） */
  elementSetSource?: "deck.defid-encoding"
}

/** 源目录规格 */
export interface GeneralizationSourceSpec {
  /** 根目录：递归查找含 `summary.json` 的格目录 */
  dir: string
  /** 池标签（原样落 input.pool；G1 只允许 rating / heldout） */
  pool?: string
  /** 取哪一侧的计划：0 = `summary.json` / `plan_trace.json`；1 = `summary.side1.json` / `plan_trace.side1.json` */
  side?: 0 | 1
  /** 覆盖 matchup 标签前缀（缺省 = 相对源根目录的路径） */
  label?: string
  /** 每格最多取多少局（0/缺省 = 全部） */
  maxGamesPerCell?: number
}

export interface GeneralizationProduceOptions {
  /** 递归查找格目录的最大深度（缺省 6；超出不猜） */
  maxDepth?: number
  /** 元素集推导注入点（测试用；缺省 = DEFAULT_ASSETS_MANAGER.decode + defId 编码） */
  decodeDeck?: (deckCode: string) => { characters: readonly number[] } | null
  /** 角色 defId → 元素名（测试用；缺省 = fields 的 elementOfCharacterDefId） */
  elementOf?: (characterDefId: number) => string | undefined
}

interface TraceEntryLike {
  /** 决策方法（dice-stratum 的 openingDiceOfTrace 要求必填） */
  method: string
  matchedRule?: {
    scope: "phase" | "global" | "opening" | "script"
    priority: number
    layer?: RuleLayer
    layerLabel?: string
    intentId?: string
  } | null
  phaseId?: string | null
  decisionView?: { dice?: readonly string[] }
}

interface SummaryLike {
  planId?: string
  perGame?: Array<{
    gameDir?: string
    seed?: number
    planSide?: number
    winner?: number | null
  }>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 递归查找含 `summary.json` 的格目录（跳过 game-* 与隐藏目录；深度受限） */
export async function findCellDirs(root: string, maxDepth = 6): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: Array<{ name: string; isDirectory: () => boolean }>
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const hasSummary = entries.some((e) => !e.isDirectory() && e.name === "summary.json")
    if (hasSummary) {
      found.push(dir)
      return
    }
    if (depth >= maxDepth) return
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith(".") || entry.name.startsWith("game-")) continue
      await walk(join(dir, entry.name), depth + 1)
    }
  }
  await walk(root, 0)
  found.sort()
  return found
}

/** 逐局二元规则键：该局 trace 里 `matchedRule` 出现过的键（去重、升序） */
export function matchedRuleKeysOfEntries(entries: readonly TraceEntryLike[]): string[] {
  const keys = new Set<string>()
  for (const entry of entries) {
    const rule = entry.matchedRule
    if (!rule) continue
    keys.add(formatRuleKey({
      scope: rule.scope,
      priority: rule.priority,
      ...(rule.scope === "phase" ? { phaseId: entry.phaseId ?? undefined } : {}),
      ...(rule.layer !== undefined ? { layer: rule.layer } : {}),
      ...(rule.layerLabel !== undefined ? { layerLabel: rule.layerLabel } : {}),
      ...(rule.intentId !== undefined ? { intentId: rule.intentId } : {}),
    }))
  }
  return [...keys].sort()
}

/**
 * 局分：`winner` 是**胜方座位**（0/1；平局 null/缺省 ⇒ 0.5）。planSide 侧胜 = 1。
 * 该口径取自批次 summary 的 perGame（`winner` 在 `summary.json` 与 `summary.side1.json`
 * 里相同 = 全局座位，不是「本侧是否获胜」的布尔）。
 */
export function scoreOfGame(winner: number | null | undefined, planSide: 0 | 1): number {
  if (winner === null || winner === undefined) return 0.5
  return winner === planSide ? 1 : 0
}

/** 元素集：牌表角色的元素（defId 编码 1xyz → 百位；解不出即丢，不猜） */
export function elementSetOfDeckCode(
  deckCode: string,
  decode: (code: string) => { characters: readonly number[] } | null = (code) => {
    try {
      return DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig
    } catch {
      return null
    }
  },
  elementOf: (characterDefId: number) => string | undefined = elementOfCharacterDefId,
): string[] {
  const deck = decode(deckCode)
  if (deck === null || !Array.isArray(deck.characters)) return []
  const elements = new Set<string>()
  for (const id of deck.characters) {
    const element = elementOf(id)
    if (element !== undefined) elements.add(element)
  }
  return [...elements].sort()
}

/** path 里第一个 `A__vs__B` 形态的段（pair 目录名）；没有返回 null */
export function pairSegmentOf(path: string): string | null {
  for (const segment of path.split(/[\\/]/)) {
    const index = segment.indexOf("__vs__")
    if (index <= 0) continue
    if (segment.slice(index + 6).length === 0) continue
    return segment
  }
  return null
}

/** pair 目录名（`A__vs__B` 形态）→ 本侧玩家 / 对手玩家；不合形态返回 null */
export function playersOfMatchupPath(path: string): { plan: string; opponent: string } | null {
  const segment = pairSegmentOf(path)
  if (segment === null) return null
  const index = segment.indexOf("__vs__")
  return { plan: segment.slice(0, index), opponent: segment.slice(index + 6) }
}

/**
 * matchup 标签：**从第一个 pair 段开始**的路径（保留 pair / env / 卡组对位三层），
 * 这样无论调用方把源根指到 pair 目录、env 目录还是格目录，分层边界都不塌。
 * 没有 pair 段时回落相对路径。
 */
export function matchupLabelOf(cellDir: string, relPath: string): string {
  const normalized = cellDir.split("\\").join("/")
  const segment = pairSegmentOf(normalized)
  if (segment === null) return relPath
  const start = normalized.lastIndexOf("/" + segment + "/")
  if (start < 0) return relPath
  return normalized.slice(start + 1)
}

async function readJsonIfExists(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return undefined
  }
}

interface CellContext {
  cellDir: string
  matchup: string
  opponent?: string
  summary: SummaryLike
  side: 0 | 1
  traceName: string
}

async function cellsOfSource(
  spec: GeneralizationSourceSpec,
  maxDepth: number,
): Promise<{ cells: CellContext[]; skipped: SkippedGame[]; raw: number }> {
  const side = spec.side ?? 0
  const dirs = await findCellDirs(spec.dir, maxDepth)
  const cells: CellContext[] = []
  const skipped: SkippedGame[] = []
  for (const cellDir of dirs) {
    const summaryName = side === 0 ? "summary.json" : "summary.side1.json"
    const raw = await readJsonIfExists(join(cellDir, summaryName))
    const rel = relative(spec.dir, cellDir).split("\\").join("/")
    if (!isObject(raw)) {
      skipped.push({ game: rel, reason: "missing-plan-meta", detail: summaryName + " 不可解析" })
      continue
    }
    const summary = raw as SummaryLike
    const players = playersOfMatchupPath(cellDir)
    cells.push({
      cellDir,
      // matchup 必须编码 pair / env / 卡组对位；源根指到哪一层都不塌（见 matchupLabelOf）
      matchup: spec.label !== undefined ? spec.label + "/" + rel : matchupLabelOf(cellDir, rel),
      ...(players !== null ? { opponent: side === 0 ? players.opponent : players.plan } : {}),
      summary,
      side,
      traceName: side === 0 ? "plan_trace.json" : "plan_trace.side1.json",
    })
  }
  return { cells, skipped, raw: dirs.length }
}

/**
 * G1 输入生产者：批次目录 → `plan-generalization-input/1`。
 *
 * 逐局行只从 **trace** 取规则键集，summary 只提供 `seed` / `planSide` / `winner`。
 * 缺 trace / trace 不可解析 / summary 缺 perGame 字段 ⇒ 不出行，进 notes.skipped。
 */
export async function generalizationInputOf(
  specs: readonly GeneralizationSourceSpec[],
  options: GeneralizationProduceOptions = {},
): Promise<{ input: GeneralizationInput; notes: GeneralizationProducerNotes }> {
  const maxDepth = options.maxDepth ?? 6
  const games: GeneralizationGameRow[] = []
  const skipped: SkippedGame[] = []
  const sourceNotes: GeneralizationProducerNotes["sources"] = []
  let planId: string | undefined
  let pool: string | undefined
  const seenGameIds = new Set<string>()

  for (const spec of specs) {
    const { cells, skipped: cellSkips } = await cellsOfSource(spec, maxDepth)
    skipped.push(...cellSkips)
    let gamesInSource = 0
    let skippedInSource = cellSkips.length
    for (const cell of cells) {
      if (planId === undefined && typeof cell.summary.planId === "string") planId = cell.summary.planId
      if (pool === undefined && spec.pool !== undefined) pool = spec.pool
      const perGame = Array.isArray(cell.summary.perGame) ? cell.summary.perGame : []
      const limit = spec.maxGamesPerCell !== undefined && spec.maxGamesPerCell > 0 ? spec.maxGamesPerCell : perGame.length
      for (const game of perGame.slice(0, limit)) {
        const gameDir = typeof game.gameDir === "string" ? game.gameDir : ""
        const relGame = cell.matchup + "/" + gameDir
        if (gameDir.length === 0 || !Number.isInteger(game.seed) || (game.planSide !== 0 && game.planSide !== 1)) {
          skipped.push({ game: relGame, reason: "missing-plan-meta", detail: "perGame 缺 gameDir/seed/planSide" })
          skippedInSource++
          continue
        }
        const traceRaw = await readJsonIfExists(join(cell.cellDir, gameDir, cell.traceName))
        if (traceRaw === undefined) {
          skipped.push({ game: relGame, reason: "missing-trace", detail: cell.traceName })
          skippedInSource++
          continue
        }
        if (!isObject(traceRaw) || !Array.isArray((traceRaw as { entries?: unknown }).entries)) {
          skipped.push({ game: relGame, reason: "unparsable-trace", detail: "entries 缺失" })
          skippedInSource++
          continue
        }
        const gameId = relGame + "#side" + String(cell.side)
        if (seenGameIds.has(gameId)) {
          skipped.push({ game: relGame, reason: "missing-plan-meta", detail: "gameId 重复（同源重复行）" })
          skippedInSource++
          continue
        }
        seenGameIds.add(gameId)
        games.push({
          gameId,
          seed: game.seed as number,
          planSide: game.planSide as 0 | 1,
          matchup: cell.matchup,
          ...(cell.opponent !== undefined ? { opponent: cell.opponent } : {}),
          score: scoreOfGame(game.winner as number | null | undefined, game.planSide as 0 | 1),
          matchedRuleKeys: matchedRuleKeysOfEntries((traceRaw as { entries: TraceEntryLike[] }).entries),
        })
        gamesInSource++
      }
    }
    sourceNotes.push({
      dir: spec.dir,
      ...(spec.pool !== undefined ? { pool: spec.pool } : {}),
      side: spec.side ?? 0,
      cells: cells.length,
      games: gamesInSource,
      skipped: skippedInSource,
    })
  }
  skipped.sort((a, b) => (a.game < b.game ? -1 : a.game > b.game ? 1 : 0))
  return {
    input: {
      schema: GENERALIZATION_INPUT_SCHEMA,
      ...(planId !== undefined ? { planId } : {}),
      ...(pool !== undefined ? { pool } : {}),
      games,
    },
    notes: {
      schema: "plan-generalization-producer/1",
      sources: sourceNotes,
      skipped,
      matchedRuleKeysSource: "trace.entries[].matchedRule",
    },
  }
}

/**
 * G4 输入生产者：评级批次 + 证据批次 → `plan-dice-stratum-input/1`。
 *
 * 逐局骰面**只**经 {@link openingDiceOfTrace}（首个 `rerollDice` 决策点的决策前快照）。
 * 取不到 ⇒ 不出行并记 `no-initial-dice`；牌表元素集解不出 ⇒ `no-element-set`。
 * 证据池只提供「该精确骰面组合是否出现过」，其结局分不参与读数。
 */
export async function diceStratumInputOf(
  ratingSpecs: readonly GeneralizationSourceSpec[],
  evidenceSpecs: readonly GeneralizationSourceSpec[],
  options: GeneralizationProduceOptions = {},
): Promise<{ input: DiceStratumInput; notes: GeneralizationProducerNotes }> {
  const maxDepth = options.maxDepth ?? 6
  const decodeDeck = options.decodeDeck ?? ((code: string) => {
    try {
      return DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig
    } catch {
      return null
    }
  })
  const elementOf = options.elementOf ?? elementOfCharacterDefId
  const skipped: SkippedGame[] = []
  const sourceNotes: GeneralizationProducerNotes["sources"] = []
  let planId: string | undefined

  const collect = async (specs: readonly GeneralizationSourceSpec[]): Promise<DiceStratumGameRow[]> => {
    const rows: DiceStratumGameRow[] = []
    for (const spec of specs) {
      const { cells, skipped: cellSkips } = await cellsOfSource(spec, maxDepth)
      skipped.push(...cellSkips)
      let gamesInSource = 0
      let skippedInSource = cellSkips.length
      for (const cell of cells) {
        if (planId === undefined && typeof cell.summary.planId === "string") planId = cell.summary.planId
        const perGame = Array.isArray(cell.summary.perGame) ? cell.summary.perGame : []
        const limit = spec.maxGamesPerCell !== undefined && spec.maxGamesPerCell > 0 ? spec.maxGamesPerCell : perGame.length
        for (const game of perGame.slice(0, limit)) {
          const gameDir = typeof game.gameDir === "string" ? game.gameDir : ""
          const relGame = cell.matchup + "/" + gameDir
          if (gameDir.length === 0 || !Number.isInteger(game.seed) || (game.planSide !== 0 && game.planSide !== 1)) {
            skipped.push({ game: relGame, reason: "missing-plan-meta", detail: "perGame 缺 gameDir/seed/planSide" })
            skippedInSource++
            continue
          }
          const traceRaw = await readJsonIfExists(join(cell.cellDir, gameDir, cell.traceName))
          if (traceRaw === undefined) {
            skipped.push({ game: relGame, reason: "missing-trace", detail: cell.traceName })
            skippedInSource++
            continue
          }
          if (!isObject(traceRaw) || !Array.isArray((traceRaw as { entries?: unknown }).entries)) {
            skipped.push({ game: relGame, reason: "unparsable-trace", detail: "entries 缺失" })
            skippedInSource++
            continue
          }
          const trace = traceRaw as { entries: TraceEntryLike[]; deckCodes?: unknown }
          const initialDice = openingDiceOfTrace(trace.entries)
          if (initialDice === null) {
            skipped.push({ game: relGame, reason: "no-initial-dice", detail: "首个 rerollDice 决策点缺 decisionView.dice" })
            skippedInSource++
            continue
          }
          const deckCodes = trace.deckCodes
          const deckCode = Array.isArray(deckCodes) ? deckCodes[cell.side] : undefined
          const elementSet = typeof deckCode === "string" ? elementSetOfDeckCode(deckCode, decodeDeck, elementOf) : []
          if (elementSet.length === 0) {
            skipped.push({ game: relGame, reason: "no-element-set", detail: typeof deckCode === "string" ? "牌表解不出元素" : "trace 缺 deckCodes" })
            skippedInSource++
            continue
          }
          rows.push({
            gameId: relGame + "#side" + String(cell.side),
            seed: game.seed as number,
            planId: typeof cell.summary.planId === "string" ? cell.summary.planId : "",
            matchup: cell.matchup,
            planSide: game.planSide as 0 | 1,
            score: scoreOfGame(game.winner as number | null | undefined, game.planSide as 0 | 1),
            initialDice,
            elementSet,
          })
          gamesInSource++
        }
      }
      sourceNotes.push({
        dir: spec.dir,
        ...(spec.pool !== undefined ? { pool: spec.pool } : {}),
        side: spec.side ?? 0,
        cells: cells.length,
        games: gamesInSource,
        skipped: skippedInSource,
      })
    }
    return rows
  }

  const ratingGames = await collect(ratingSpecs)
  const evidenceGames = await collect(evidenceSpecs)
  skipped.sort((a, b) => (a.game < b.game ? -1 : a.game > b.game ? 1 : 0))
  return {
    input: {
      // 规范输入 schema 随行落盘（自描述）：parser 认它，报告侧仍用 plan-dice-stratum/1
      schema: DICE_STRATUM_INPUT_SCHEMA,
      ...(planId !== undefined ? { planId } : {}),
      ratingGames,
      evidenceGames,
    },
    notes: {
      schema: "plan-generalization-producer/1",
      sources: sourceNotes,
      skipped,
      matchedRuleKeysSource: "trace.entries[].matchedRule",
      elementSetSource: "deck.defid-encoding",
    },
  }
}
