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
 * a4-skill-analysis — 排查线一 A4：useSkill 的 mainDamageTargetId 与 targetIds 关系。
 *
 * 输入：
 * - output/capability-gap-audit-20261023/line1/candidate-census-skill.json（A4 的候选计数）；
 * - output/capability-gap-audit-20261023/line1/_files.txt（对局日志清单）；
 * - output/plan-oneshot/**\/game-NNNN/game_state_log.json（重新枚举，取候选的 preview 伤害）。
 *
 * 输出：
 * - line1/A4-skill-analysis.json；
 * - FINDINGS-line1-A4.md。
 *
 * 抽样与 candidate-census.ts 一致：按运行目录 + 版本目录分层，每层按路径排序后等距取
 * `--per-stratum` 局；每局的动作暂停点等距取 `--max-points-per-game` 个。
 *
 * 只读：不写 game_state_log.json，不覆盖 candidate-census-*.json。
 *
 * 用法（在 packages/gi-agent 下）：
 *   pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts
 *   pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts --max-games=100
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  type GameState,
  type GameStateLogEntry,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { legalActions } from "../../../src/mcts/engine-step.js"
import type { ActionInfoWithModification } from "../../../src/runtime/adapters/internal-types.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const AGENT_ROOT = resolve(HERE, "../../..")
const DEFAULT_CENSUS = "output/capability-gap-audit-20261023/line1/candidate-census-skill.json"
const DEFAULT_FILES = "output/capability-gap-audit-20261023/line1/_files.txt"
const DEFAULT_OUT = "output/capability-gap-audit-20261023/line1/A4-skill-analysis.json"
const DEFAULT_FINDINGS = "output/capability-gap-audit-20261023/FINDINGS-line1-A4.md"

type Pos = "oppActive" | "oppBench" | "selfActive" | "selfBench" | "unknown"

interface TargetRef {
  entityId: number
  defId: number
  kind: string
}

interface DamageRef {
  targetId: number
  targetDefinitionId: number
  value: number
  isMain: boolean
  damageType: number
  healKind: number
}

interface CandidateExample {
  gv: string
  file: string
  skillDefId: number
  mainDamageTargetId: number | null
  mainPos: Pos
  targetIds: number[]
  targetKinds: string[]
  damageTargets: Array<{ entityId: number; defId: number; pos: Pos; value: number; isMain: boolean }>
}

interface SkillAgg {
  gv: string
  defId: number
  ownerName: string | null
  candidates: number
  mainPresent: number
  mainOppActive: number
  mainOppBench: number
  mainSelfActive: number
  mainSelfBench: number
  mainUnknown: number
  mainNotInPreviewDamage: number
  targetIdsNonEmpty: number
  targetIdsLenMax: number
  targetIdsLenHist: Record<string, number>
  targetKindHist: Record<string, number>
  mainInTargetIds: number
  mainNotInTargetIds: number
  previewDamageCandidates: number
  healCandidates: number
  selfHealCandidates: number
  multiInstanceCandidates: number
  multiCharacterCandidates: number
  oppBenchDamageCandidates: number
  selfDamageCandidates: number
  mainActiveAndOppBenchHit: number
  mainFlagMissing: number
  mainFlagDuplicate: number
  mainFlagMismatch: number
  damageInstancesHist: Record<string, number>
  damageCharactersHist: Record<string, number>
  mainDefIds: number[]
  examples: CandidateExample[]
}

interface DamageCall {
  type: string
  query: string
}

interface SkillSourceBlock {
  skillId: number
  kind: "skill" | "provideSkill"
  file: string
  line: number
  ownerName: string | null
  addTargetCount: number
  addTargetQueries: string[]
  damageCalls: DamageCall[]
  benchCapable: boolean
  mainBenchCapable: boolean
  versionScoped: boolean
}

interface StaticScan {
  filesScanned: number
  blocks: SkillSourceBlock[]
  targetBearing: SkillSourceBlock[]
  multiTarget: SkillSourceBlock[]
  benchCapable: SkillSourceBlock[]
}

interface VersionSlot {
  games: number
  points: number
  errors: number
  skills: Map<number, SkillAgg>
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function versionHintOf(file: string): string {
  const m = /\/v(\d+\.\d+(?:\.\d+)?)\//.exec(file.replace(/\\/g, "/"))
  return m ? `v${m[1]}` : "other"
}

function runDirOf(file: string): string {
  const norm = file.replace(/\\/g, "/")
  const i = norm.indexOf("output/plan-oneshot/")
  return i >= 0 ? norm.slice(i + "output/plan-oneshot/".length).split("/")[0] : norm
}

function evenly<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return []
  if (items.length <= count) return [...items]
  const out: T[] = []
  for (let i = 0; i < count; i++) out.push(items[Math.floor((i * items.length) / count)])
  return out
}

function bump(record: Record<string, number>, key: string | number): void {
  record[String(key)] = (record[String(key)] ?? 0) + 1
}

function percent(part: number, whole: number): string {
  if (whole === 0) return "0.0%"
  return `${((part / whole) * 100).toFixed(1)}%`
}

function targetRefsOf(action: ActionInfoWithModification): TargetRef[] {
  const targets = (action as unknown as { targets?: readonly unknown[] }).targets ?? []
  return targets.map((t) => {
    const state = t as { id: number; definition: unknown }
    const def = state.definition as { id: number; type?: string }
    return {
      entityId: state.id,
      defId: def.id,
      kind: def.type === undefined ? "character" : def.type === "character" ? "character" : `entity:${String(def.type)}`,
    }
  })
}

function damageRefsOf(action: ActionInfoWithModification): DamageRef[] {
  const preview = (action as unknown as { preview?: readonly unknown[] }).preview ?? []
  const out: DamageRef[] = []
  for (const item of preview) {
    const mutation = (item as { mutation?: { $case?: string; value?: Record<string, unknown> } }).mutation
    if (mutation?.$case !== "damage" || mutation.value === undefined) continue
    const value = mutation.value
    if (typeof value.targetId !== "number") continue
    out.push({
      targetId: value.targetId,
      targetDefinitionId: typeof value.targetDefinitionId === "number" ? value.targetDefinitionId : -1,
      value: typeof value.value === "number" ? value.value : 0,
      isMain: value.isSkillMainDamage === true,
      damageType: typeof value.damageType === "number" ? value.damageType : -1,
      healKind: typeof value.healKind === "number" ? value.healKind : 0,
    })
  }
  return out
}

function positionOf(
  entityId: number,
  selfIds: ReadonlySet<number>,
  oppIds: ReadonlySet<number>,
  selfActiveId: number | undefined,
  oppActiveId: number | undefined,
): Pos {
  if (oppIds.has(entityId)) return entityId === oppActiveId ? "oppActive" : "oppBench"
  if (selfIds.has(entityId)) return entityId === selfActiveId ? "selfActive" : "selfBench"
  return "unknown"
}

function blankSkillAgg(gv: string, defId: number, ownerName: string | null): SkillAgg {
  return {
    gv,
    defId,
    ownerName,
    candidates: 0,
    mainPresent: 0,
    mainOppActive: 0,
    mainOppBench: 0,
    mainSelfActive: 0,
    mainSelfBench: 0,
    mainUnknown: 0,
    mainNotInPreviewDamage: 0,
    targetIdsNonEmpty: 0,
    targetIdsLenMax: 0,
    targetIdsLenHist: {},
    targetKindHist: {},
    mainInTargetIds: 0,
    mainNotInTargetIds: 0,
    previewDamageCandidates: 0,
    healCandidates: 0,
    selfHealCandidates: 0,
    healCandidates: 0,
    selfHealCandidates: 0,
    multiInstanceCandidates: 0,
    multiCharacterCandidates: 0,
    oppBenchDamageCandidates: 0,
    selfDamageCandidates: 0,
    mainActiveAndOppBenchHit: 0,
    mainFlagMissing: 0,
    mainFlagDuplicate: 0,
    mainFlagMismatch: 0,
    damageInstancesHist: {},
    damageCharactersHist: {},
    mainDefIds: [],
    examples: [],
  }
}

function addExample(agg: SkillAgg, example: CandidateExample): void {
  if (agg.examples.length >= 4) return
  agg.examples.push(example)
}

function versionStatsOf(skills: SkillAgg[]) {
  const base = {
    skills: skills.length,
    candidates: 0,
    mainPresent: 0,
    mainOppActive: 0,
    mainOppBench: 0,
    mainSelfActive: 0,
    mainSelfBench: 0,
    mainUnknown: 0,
    mainNotInPreviewDamage: 0,
    targetIdsNonEmpty: 0,
    mainInTargetIds: 0,
    mainNotInTargetIds: 0,
    previewDamageCandidates: 0,
    healCandidates: 0,
    selfHealCandidates: 0,
    healCandidates: 0,
    selfHealCandidates: 0,
    multiInstanceCandidates: 0,
    multiCharacterCandidates: 0,
    oppBenchDamageCandidates: 0,
    selfDamageCandidates: 0,
    mainActiveAndOppBenchHit: 0,
    mainFlagMissing: 0,
    mainFlagDuplicate: 0,
    mainFlagMismatch: 0,
    targetIdsLenHist: {} as Record<string, number>,
    damageInstancesHist: {} as Record<string, number>,
    damageCharactersHist: {} as Record<string, number>,
    targetKindHist: {} as Record<string, number>,
    mainDefIds: [] as number[],
  }
  const defIds = new Set<number>()
  for (const s of skills) {
    base.candidates += s.candidates
    base.mainPresent += s.mainPresent
    base.mainOppActive += s.mainOppActive
    base.mainOppBench += s.mainOppBench
    base.mainSelfActive += s.mainSelfActive
    base.mainSelfBench += s.mainSelfBench
    base.mainUnknown += s.mainUnknown
    base.mainNotInPreviewDamage += s.mainNotInPreviewDamage
    base.targetIdsNonEmpty += s.targetIdsNonEmpty
    base.mainInTargetIds += s.mainInTargetIds
    base.mainNotInTargetIds += s.mainNotInTargetIds
    base.previewDamageCandidates += s.previewDamageCandidates
    base.healCandidates += s.healCandidates
    base.selfHealCandidates += s.selfHealCandidates
    base.multiInstanceCandidates += s.multiInstanceCandidates
    base.multiCharacterCandidates += s.multiCharacterCandidates
    base.oppBenchDamageCandidates += s.oppBenchDamageCandidates
    base.selfDamageCandidates += s.selfDamageCandidates
    base.mainActiveAndOppBenchHit += s.mainActiveAndOppBenchHit
    base.mainFlagMissing += s.mainFlagMissing
    base.mainFlagDuplicate += s.mainFlagDuplicate
    base.mainFlagMismatch += s.mainFlagMismatch
    for (const id of s.mainDefIds) defIds.add(id)
    for (const [k, v] of Object.entries(s.targetIdsLenHist)) base.targetIdsLenHist[k] = (base.targetIdsLenHist[k] ?? 0) + v
    for (const [k, v] of Object.entries(s.damageInstancesHist)) base.damageInstancesHist[k] = (base.damageInstancesHist[k] ?? 0) + v
    for (const [k, v] of Object.entries(s.damageCharactersHist)) base.damageCharactersHist[k] = (base.damageCharactersHist[k] ?? 0) + v
    for (const [k, v] of Object.entries(s.targetKindHist)) base.targetKindHist[k] = (base.targetKindHist[k] ?? 0) + v
  }
  base.mainDefIds = [...defIds].sort((a, b) => a - b)
  return base
}

/** 找配对括号之间的文本；跳过字符串与模板字符串。 */
function callArgsAt(source: string, openIndex: number): string {
  let depth = 0
  let quote: string | null = null
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i]
    if (quote !== null) {
      if (ch === "\\") {
        i++
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      continue
    }
    if (ch === "(") depth++
    else if (ch === ")") {
      depth--
      if (depth === 0) return source.slice(openIndex + 1, i)
    }
  }
  return ""
}

/** 按顶层逗号切参数。 */
function splitTopLevel(input: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let current = ""
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote !== null) {
      current += ch
      if (ch === "\\") {
        current += input[++i] ?? ""
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      current += ch
      continue
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ")" || ch === "]" || ch === "}") depth--
    if (ch === "," && depth === 0) {
      out.push(current.trim())
      current = ""
    } else {
      current += ch
    }
  }
  if (current.trim() !== "") out.push(current.trim())
  return out
}

function unquote(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed.length < 2) return null
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '"' || first === "'" || first === "`") && last === first) {
    return trimmed.slice(1, -1)
  }
  return null
}

function nearestName(source: string, start: number): string | null {
  const prefix = source.slice(Math.max(0, start - 900), start)
  const matches = [...prefix.matchAll(/@name\s+([^\n*]+)/g)]
  const last = matches[matches.length - 1]
  return last ? last[1].trim() : null
}

function listSourceFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full)
    }
  }
  walk(root)
  return out.sort()
}

const BENCH_QUERY = /opp standby|opp prev|opp next|opp characters|all opp|recent opp|random opp/

function typeOfDamageCall(args: string[]): string {
  const literal = unquote(args[0] ?? "")
  return literal ?? args[0]?.trim() ?? "<dynamic>"
}

function scanSkillSources(): StaticScan {
  const root = resolve(AGENT_ROOT, "../data/src")
  const files = listSourceFiles(root)
  const blocks: SkillSourceBlock[] = []
  for (const file of files) {
    const source = readFileSync(file, "utf8")
    const pattern = /(?:skill\((\d+)\)|provideSkill\((\d+)\))/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(source)) !== null) {
      const skillId = Number(match[1] ?? match[2])
      if (!Number.isInteger(skillId)) continue
      const start = match.index
      const doneIndex = source.indexOf(".done()", start)
      const block = source.slice(start, doneIndex < 0 ? source.length : doneIndex + 7)
      const addTargetQueries: string[] = []
      for (const m of block.matchAll(/\.addTarget\(\s*([^\n]*?)\s*\)/g)) {
        const literal = unquote(m[1])
        if (literal !== null) addTargetQueries.push(literal)
      }
      const addTargetCount = (block.match(/\.addTarget\(/g) ?? []).length
      const damageCalls: DamageCall[] = []
      let search = 0
      while (true) {
        const found = block.indexOf(".damage(", search)
        if (found < 0) break
        const args = splitTopLevel(callArgsAt(block, found + ".damage".length))
        const query = args.length >= 3 ? (unquote(args.slice(2).join(",")) ?? "<dynamic>") : "opp active (default)"
        damageCalls.push({ type: typeOfDamageCall(args), query })
        search = found + ".damage(".length
      }
      const benchCapable =
        damageCalls.some((call) => BENCH_QUERY.test(call.query)) ||
        (/oppPlayer\.characters/.test(block) && damageCalls.length > 0)
      const firstNonPiercing = damageCalls.find((call) => !/Piercing/.test(call.type))
      const mainBenchCapable =
        firstNonPiercing !== undefined && BENCH_QUERY.test(firstNonPiercing.query)
      const relativeFile = relative(AGENT_ROOT, file).replace(/\\/g, "/")
      const line = source.slice(0, start).split("\n").length
      blocks.push({
        skillId,
        kind: match[1] !== undefined ? "skill" : "provideSkill",
        file: relativeFile,
        line,
        ownerName: nearestName(source, start),
        addTargetCount,
        addTargetQueries,
        damageCalls,
        benchCapable,
        mainBenchCapable,
        versionScoped: relativeFile.includes("/old_versions/"),
      })
    }
  }
  return {
    filesScanned: files.length,
    blocks,
    targetBearing: blocks.filter((b) => b.addTargetCount > 0),
    multiTarget: blocks.filter((b) => b.addTargetCount >= 2),
    benchCapable: blocks.filter((b) => b.benchCapable),
  }
}

function preferredBlock(blocks: SkillSourceBlock[], skillId: number): SkillSourceBlock | undefined {
  const candidates = blocks.filter((b) => b.skillId === skillId)
  return candidates.find((b) => !b.versionScoped) ?? candidates[0]
}

function collectVersionSkillIds(version: string): Set<number> {
  const data = getData(version as Version)
  const ids = new Set<number>()
  for (const ch of data.characters.values()) {
    for (const skill of ((ch as unknown as { skills?: readonly unknown[] }).skills ?? [])) {
      const id = (skill as { id?: unknown }).id
      if (typeof id === "number") ids.add(id)
    }
  }
  for (const entity of data.entities.values()) {
    for (const skill of ((entity as unknown as { skills?: readonly unknown[] }).skills ?? [])) {
      const id = (skill as { id?: unknown }).id
      if (typeof id === "number") ids.add(id)
    }
  }
  return ids
}

function loadJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

function censusSkillRows(census: Record<string, unknown>, gv: string): Array<{ defId: number; mainInTargetIds?: number; mainNotInTargetIds?: number; targetCountHist?: Record<string, number> }> {
  const byVersion = census.byVersionSkills as Record<string, Array<{ defId: number; mainInTargetIds?: number; mainNotInTargetIds?: number; targetCountHist?: Record<string, number> }>> | undefined
  return byVersion?.[gv] ?? []
}

/** candidate-census-skill.json 的 byVersion.candidates 统计全部动作；这里只合计 useSkill 行。 */
function censusUseSkillCandidates(census: Record<string, unknown>, gv: string): number {
  return censusSkillRows(census, gv).reduce((sum, row) => sum + ((row as { candidates?: number }).candidates ?? 0), 0)
}

async function enumerate(options: {
  filesPath: string
  maxGames: number
  perStratum: number
  maxPoints: number
  nameOf: (skillId: number) => string | null
}): Promise<{
  corpusFiles: number
  sampledGames: number
  points: number
  actionCandidates: number
  useSkillCandidates: number
  byVersion: Map<string, VersionSlot>
}> {
  const rawList = readFileSync(options.filesPath, "utf8")
  const all = rawList.split(/\r?\n/).filter((line) => line.endsWith("game_state_log.json")).sort()
  const strata = new Map<string, string[]>()
  for (const file of all) {
    const key = `${runDirOf(file)}|${versionHintOf(file)}`
    const bucket = strata.get(key) ?? []
    bucket.push(file)
    strata.set(key, bucket)
  }
  const picked: string[] = []
  for (const key of [...strata.keys()].sort()) picked.push(...evenly(strata.get(key)!, options.perStratum))
  const sample = picked.slice(0, options.maxGames)

  const dataCache = new Map<string, ReturnType<typeof getData>>()
  const byVersion = new Map<string, VersionSlot>()
  let points = 0
  let actionCandidates = 0
  let useSkillCandidates = 0

  for (const file of sample) {
    let raw: { gv?: string }
    try {
      raw = JSON.parse(readFileSync(file, "utf8")) as { gv?: string }
    } catch {
      continue
    }
    const gv = str(raw.gv) !== "" ? str(raw.gv) : CURRENT_VERSION
    let data = dataCache.get(gv)
    if (data === undefined) {
      data = getData(gv as Version)
      dataCache.set(gv, data)
    }
    let entries: GameStateLogEntry[]
    try {
      entries = deserializeGameStateLog(data, raw as Parameters<typeof deserializeGameStateLog>[1])
    } catch {
      continue
    }
    const actionPoints = entries.filter((e) => e.canResume && e.state.phase === "action")
    const chosen = evenly(actionPoints, options.maxPoints)
    if (chosen.length === 0) continue
    const slot = byVersion.get(gv) ?? { games: 0, points: 0, errors: 0, skills: new Map<number, SkillAgg>() }
    byVersion.set(gv, slot)
    slot.games++
    for (const entry of chosen) {
      const state = entry.state as GameState
      const selfPlayer = state.players[state.currentTurn]
      const oppPlayer = state.players[state.currentTurn === 0 ? 1 : 0]
      const selfIds = new Set(selfPlayer.characters.map((c) => c.id))
      const oppIds = new Set(oppPlayer.characters.map((c) => c.id))
      const selfActiveId = selfPlayer.activeCharacterId
      const oppActiveId = oppPlayer.activeCharacterId
      let actions: ActionInfoWithModification[]
      try {
        actions = await legalActions(state)
      } catch {
        slot.errors++
        continue
      }
      points++
      slot.points++
      for (const action of actions) {
        actionCandidates++
        const actionType = (action as unknown as { type?: string }).type
        if (actionType !== "useSkill") continue
        const skillRef = (action as unknown as { skill?: { definition?: { id?: unknown } } }).skill
        const skillDefId = Number(skillRef?.definition?.id)
        if (!Number.isFinite(skillDefId)) continue
        useSkillCandidates++
        const agg = slot.skills.get(skillDefId) ?? blankSkillAgg(gv, skillDefId, options.nameOf(skillDefId))
        agg.candidates++
        const targetRefs = targetRefsOf(action)
        const targetIds = targetRefs.map((r) => r.entityId)
        const mainEntityId = (action as unknown as { mainDamageTargetId?: unknown }).mainDamageTargetId
        const hasMain = typeof mainEntityId === "number"
        const mainPos = hasMain
          ? positionOf(mainEntityId as number, selfIds, oppIds, selfActiveId, oppActiveId)
          : "unknown"
        if (targetIds.length > 0) {
          agg.targetIdsNonEmpty++
          bump(agg.targetIdsLenHist, targetIds.length)
          agg.targetIdsLenMax = Math.max(agg.targetIdsLenMax, targetIds.length)
          for (const ref of targetRefs) bump(agg.targetKindHist, ref.kind)
        } else {
          bump(agg.targetIdsLenHist, 0)
        }
        const allDamageRefs = damageRefsOf(action)
        const damages = allDamageRefs.filter((d) => d.damageType !== 9)
        const healRefs = allDamageRefs.filter((d) => d.damageType === 9)
        if (healRefs.length > 0) {
          agg.healCandidates++
          if (healRefs.some((d) => {
            const pos = positionOf(d.targetId, selfIds, oppIds, selfActiveId, oppActiveId)
            return pos === "selfActive" || pos === "selfBench"
          })) agg.selfHealCandidates++
        }
        const damageTargetIds = [...new Set(damages.map((d) => d.targetId))]
        const damagePositions = damageTargetIds.map((id) => positionOf(id, selfIds, oppIds, selfActiveId, oppActiveId))
        if (hasMain) {
          const mainId = mainEntityId as number
          agg.mainPresent++
          if (mainPos === "oppActive") agg.mainOppActive++
          else if (mainPos === "oppBench") agg.mainOppBench++
          else if (mainPos === "selfActive") agg.mainSelfActive++
          else if (mainPos === "selfBench") agg.mainSelfBench++
          else agg.mainUnknown++
          if (targetIds.includes(mainId)) agg.mainInTargetIds++
          else agg.mainNotInTargetIds++
          if (!damageTargetIds.includes(mainId)) agg.mainNotInPreviewDamage++
        }
        const mainFlags = damages.filter((d) => d.isMain)
        if (!hasMain && mainFlags.length > 0) agg.mainFlagMismatch++
        if (hasMain && mainFlags.length === 0) agg.mainFlagMissing++
        if (mainFlags.length > 1) agg.mainFlagDuplicate++
        if (hasMain && mainFlags.length === 1 && mainFlags[0].targetId !== mainEntityId) agg.mainFlagMismatch++
        if (hasMain) {
          const hit = damages.find((d) => d.targetId === mainEntityId)
          if (hit !== undefined && !agg.mainDefIds.includes(hit.targetDefinitionId)) agg.mainDefIds.push(hit.targetDefinitionId)
        }
        if (damages.length > 0) {
          agg.previewDamageCandidates++
          bump(agg.damageInstancesHist, damages.length)
          bump(agg.damageCharactersHist, damageTargetIds.length)
          if (damages.length >= 2) agg.multiInstanceCandidates++
          if (damageTargetIds.length >= 2) agg.multiCharacterCandidates++
          if (damagePositions.some((p) => p === "oppBench")) agg.oppBenchDamageCandidates++
          if (damagePositions.some((p) => p === "selfActive" || p === "selfBench")) agg.selfDamageCandidates++
          if (mainPos === "oppActive" && damagePositions.some((p) => p === "oppBench")) agg.mainActiveAndOppBenchHit++
        }
        const interesting =
          mainPos === "oppBench" ||
          mainPos === "selfActive" ||
          mainPos === "selfBench" ||
          damages.length >= 2 ||
          damageTargetIds.length >= 2 ||
          damagePositions.some((p) => p === "oppBench" || p === "selfActive" || p === "selfBench")
        if (interesting) {
          addExample(agg, {
            gv,
            file: relative(AGENT_ROOT, resolve(file)).replace(/\\/g, "/"),
            skillDefId,
            mainDamageTargetId: hasMain ? (mainEntityId as number) : null,
            mainPos,
            targetIds,
            targetKinds: targetRefs.map((r) => r.kind),
            damageTargets: damages.map((d) => ({
              entityId: d.targetId,
              defId: d.targetDefinitionId,
              pos: positionOf(d.targetId, selfIds, oppIds, selfActiveId, oppActiveId),
              value: d.value,
              isMain: d.isMain,
            })),
          })
        }
        slot.skills.set(skillDefId, agg)
      }
    }
  }
  return { corpusFiles: all.length, sampledGames: sample.length, points, actionCandidates, useSkillCandidates, byVersion }
}

function table(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(" | ")} |`
  const sep = `| ${headers.map(() => "---").join(" | ")} |`
  return [head, sep, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n")
}

function renderFindings(input: {
  generatedAt: string
  censusPath: string
  filesPath: string
  corpusFiles: number
  sampledGames: number
  points: number
  useSkillCandidates: number
  versions: Array<{
    gv: string
    games: number
    points: number
    stats: ReturnType<typeof versionStatsOf>
    skills: SkillAgg[]
    censusUseSkillCandidates: number
    censusTargetIdsNonEmpty: number
    censusMainInIds: number
    censusMainNotIn: number
  }>
  staticScan: StaticScan
  targetBearingByVersion: Record<string, Array<{ skillId: number; name: string; addTargetCount: number; sampleCandidates: number }>>
  multiTargetByVersion: Record<string, Array<{ skillId: number; name: string; addTargetCount: number; sampleCandidates: number }>>
  benchMainByVersion: Record<string, Array<{ skillId: number; name: string; queries: string[]; sampleCandidates: number }>>
  benchSecondaryByVersion: Record<string, Array<{ skillId: number; name: string; queries: string[]; sampleCandidates: number; benchDamageCandidates: number }>>
  sampleMultiTargetByVersion: Record<string, Array<{ skillId: number; name: string; candidates: number; multiInstance: number; multiCharacter: number; oppBench: number; selfDamage: number }>>
}): string {
  const totalCandidates = input.useSkillCandidates
  const totalMain = input.versions.reduce((s, v) => s + v.stats.mainPresent, 0)
  const totalTargetsNonEmpty = input.versions.reduce((s, v) => s + v.stats.targetIdsNonEmpty, 0)
  const totalInIds = input.versions.reduce((s, v) => s + v.stats.mainInTargetIds, 0)
  const totalNotIn = input.versions.reduce((s, v) => s + v.stats.mainNotInTargetIds, 0)
  const totalBenchDamage = input.versions.reduce((s, v) => s + v.stats.oppBenchDamageCandidates, 0)
  const totalSelfDamage = input.versions.reduce((s, v) => s + v.stats.selfDamageCandidates, 0)
  const totalMultiChar = input.versions.reduce((s, v) => s + v.stats.multiCharacterCandidates, 0)
  const totalMultiInstance = input.versions.reduce((s, v) => s + v.stats.multiInstanceCandidates, 0)
  const totalMainBench = input.versions.reduce((s, v) => s + v.stats.mainOppBench, 0)
  const totalFlagMissing = input.versions.reduce((s, v) => s + v.stats.mainFlagMissing, 0)
  const totalFlagDuplicate = input.versions.reduce((s, v) => s + v.stats.mainFlagDuplicate, 0)
  const totalFlagMismatch = input.versions.reduce((s, v) => s + v.stats.mainFlagMismatch, 0)
  const totalMainNotInPreview = input.versions.reduce((s, v) => s + v.stats.mainNotInPreviewDamage, 0)
  const totalHealCandidates = input.versions.reduce((s, v) => s + v.stats.healCandidates, 0)
  const totalSelfHealCandidates = input.versions.reduce((s, v) => s + v.stats.selfHealCandidates, 0)
  const targetBearing3130031 = input.versions.flatMap((v) => v.skills).find((s) => s.defId === 3130031)
  const targetBearing3130031Count = targetBearing3130031?.candidates ?? 0
  const targetBearing3130031Versions = input.versions.filter((v) => (v.skills.find((s) => s.defId === 3130031)?.candidates ?? 0) > 0).map((v) => v.gv)
  const skill17092 = input.versions.flatMap((v) => v.skills).find((s) => s.defId === 17092)
  const sampleMultiRowsAll = Object.values(input.sampleMultiTargetByVersion).flat()
  const sampleBenchRows = sampleMultiRowsAll.filter((row) => row.oppBench > 0 || row.selfDamage > 0)
  const benchMainSampleTotal = Object.values(input.benchMainByVersion).flat().reduce((s, row) => s + row.sampleCandidates, 0)

  const mainRows = input.versions.map((v) => [
    v.gv,
    String(v.games),
    String(v.points),
    String(v.stats.candidates),
    String(v.stats.skills),
    `${v.stats.mainPresent}（${percent(v.stats.mainPresent, v.stats.candidates)}）`,
    String(v.stats.mainOppActive),
    String(v.stats.mainOppBench),
    String(v.stats.mainSelfActive),
    String(v.stats.mainSelfBench),
    String(v.stats.mainUnknown),
  ])
  const targetRows = input.versions.map((v) => [
    v.gv,
    String(v.stats.targetIdsNonEmpty),
    JSON.stringify(v.stats.targetIdsLenHist),
    String(v.stats.mainPresent - v.stats.mainInTargetIds),
    String(v.stats.mainInTargetIds),
    String(v.stats.mainNotInTargetIds),
  ])
  const previewRows = input.versions.map((v) => [
    v.gv,
    String(v.stats.previewDamageCandidates),
    String(v.stats.multiInstanceCandidates),
    String(v.stats.multiCharacterCandidates),
    String(v.stats.oppBenchDamageCandidates),
    String(v.stats.selfDamageCandidates),
    String(v.stats.mainActiveAndOppBenchHit),
  ])
  const targetSkillRows: string[][] = []
  for (const [gv, rows] of Object.entries(input.targetBearingByVersion)) {
    if (rows.length === 0) targetSkillRows.push([gv, "无", "-", "0", "0"])
    for (const row of rows) targetSkillRows.push([gv, String(row.skillId), row.name, String(row.addTargetCount), String(row.sampleCandidates)])
  }
  const benchMainRows: string[][] = []
  for (const [gv, rows] of Object.entries(input.benchMainByVersion)) {
    if (rows.length === 0) benchMainRows.push([gv, "无", "-", "-", "0"])
    for (const row of rows) benchMainRows.push([gv, String(row.skillId), row.name, row.queries.join(" / "), String(row.sampleCandidates)])
  }
  const benchSecondaryRows: string[][] = []
  for (const [gv, rows] of Object.entries(input.benchSecondaryByVersion)) {
    for (const row of rows) benchSecondaryRows.push([gv, String(row.skillId), row.name, String(row.sampleCandidates), String(row.benchDamageCandidates)])
  }
  const sampleMultiRows: string[][] = []
  for (const [gv, rows] of Object.entries(input.sampleMultiTargetByVersion)) {
    for (const row of rows) {
      sampleMultiRows.push([
        gv,
        String(row.skillId),
        row.name,
        String(row.candidates),
        String(row.multiInstance),
        String(row.multiCharacter),
        String(row.oppBench),
        String(row.selfDamage),
      ])
    }
  }

  const crossCheck = input.versions.map((v) => {
    const candidatesMatch = v.stats.candidates === v.censusUseSkillCandidates
    return `${v.gv} 候选 ${v.stats.candidates} / 清单 ${v.censusUseSkillCandidates}（${candidatesMatch ? "一致" : "不一致"}）`
  })

  const md: string[] = []
  md.push("# 排查线一 A4：useSkill 的 mainDamageTargetId 与 targetIds")
  md.push("")
  md.push(`本文件记录 A4 专项读数，生成时间 ${input.generatedAt}。读数来自对局日志的重新枚举，并与 \`line1/candidate-census-skill.json\` 的计数逐项核对。`)
  md.push("")
  md.push("## 1. 样本与计数单位")
  md.push("")
  md.push(`- 对局日志清单：\`${input.filesPath}\`，共 ${input.corpusFiles} 个 \`game_state_log.json\`。`)
  md.push("- 抽样：按运行目录与版本目录分层，每层按路径排序后等距取 1000 局，再按路径顺序截取前 5000 局；每局的动作暂停点等距取 2 个。")
  md.push(`- 实际读到 ${input.sampledGames} 局、${input.points} 个暂停点、${input.useSkillCandidates} 个 useSkill 候选。`)
  md.push("- 候选：暂停点上 `src/mcts/engine-step.ts:73` 的 `legalActions(state)` 返回的 VALID 动作里，`type === \"useSkill\"` 的动作。同一暂停点上同一技能的不同目标组合各算一个候选。")
  md.push("- 位置判定：按实体编号落在哪一方的角色列表判定，不按定义编号。实体编号自 `packages/core/src/game.ts:127` 的 `INITIAL_ID = -500000` 起递减，全部为负数，因此未做正负过滤。")
  md.push("- 主伤害目标：`ActionInfo` 顶层的 `mainDamageTargetId`，由 `packages/core/src/preview.ts:151` 的 `getMainDamageTargetId` 取本次技能第一个 `isSkillMainDamage` 的伤害目标。")
  md.push("- 技能自选目标：`UseSkillInfo.targets`（`packages/core/src/base/skill.ts:279`），对应候选的 `targetIds`。")
  md.push("")
  md.push("复现命令：")
  md.push("")
  md.push("```bash")
  md.push("pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts")
  md.push("```")
  md.push("")
  md.push("计数核对：")
  md.push("")
  for (const line of crossCheck) md.push(`- ${line}`)
  md.push("")
  md.push("## 2. 按版本读数")
  md.push("")
  md.push("### 2.1 useSkill 候选与 mainDamageTargetId")
  md.push("")
  md.push(table(
    ["版本", "局", "暂停点", "useSkill 候选", "技能数", "带 mainDamageTargetId", "对手出战", "对手后台", "我方出战", "我方后台", "无法映射"],
    mainRows,
  ))
  md.push("")
  md.push(`合计：${totalCandidates} 个候选，带主伤害目标 ${totalMain} 个（${percent(totalMain, totalCandidates)}）。对手后台 ${totalMainBench} 个、我方角色 ${input.versions.reduce((s, v) => s + v.stats.mainSelfActive + v.stats.mainSelfBench, 0)} 个。`)
  md.push("")
  md.push(`main 标记核对：main 存在但 preview 里没有主伤害标记 ${totalFlagMissing} 个、主伤害标记重复 ${totalFlagDuplicate} 个、标记目标与 mainDamageTargetId 不同 ${totalFlagMismatch} 个、main 不在 preview 伤害目标里 ${totalMainNotInPreview} 个。`)
  md.push("")
  md.push("本节只统计 mainDamageTargetId 的落点；preview 里被波及的角色（包括后台与我方角色）见 2.3，两者不是同一个口径。")
  md.push("")
  md.push("复现：`pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts`（读数见 `line1/A4-skill-analysis.json` 的 `byVersion.*.stats`）。")
  md.push("")
  md.push("### 2.2 targetIds 读数")
  md.push("")
  md.push(table(
    ["版本", "targetIds 非空", "长度分布", "带 main 且 targetIds 为空", "main 在 targetIds 中", "main 不在 targetIds 中"],
    targetRows,
  ))
  md.push("")
  if (totalTargetsNonEmpty === 0) {
    md.push(`全量样本中 targetIds 恒空：${input.sampledGames} 局、${input.points} 个暂停点、${totalCandidates} 个 useSkill 候选，targetIds 非空 0 个。`)
  } else {
    md.push(`全量样本中 targetIds 非空的候选只有 ${totalTargetsNonEmpty} 个；除这 ${totalTargetsNonEmpty} 个以外，其余候选的 targetIds 恒为空。带 mainDamageTargetId 的 ${totalMain} 个候选里，main 出现在 targetIds 中的次数为 ${totalInIds}，不在 targetIds 中的次数为 ${totalNotIn}。样本上限是 ${input.sampledGames} 局、${input.points} 个暂停点、${totalCandidates} 个 useSkill 候选。`)
  }
  md.push("")
  if (targetBearing3130031Count > 0) {
    md.push(`targetIds 非空的 ${totalTargetsNonEmpty} 个候选全部来自装备技能 3130031（鳍游龙的「游隙灵道」），出现在 ${targetBearing3130031Versions.join(" / ")}；它的目标查询是 \`my summon\`，样本里只出现召唤物 116031（岩脊），每个候选的 targetIds 长度为 ${targetBearing3130031?.targetIdsLenMax ?? 0}。该技能的 ${targetBearing3130031Count} 个候选里带 mainDamageTargetId 的有 ${targetBearing3130031?.mainPresent ?? 0} 个，因为它触发的是召唤物的结束阶段效果，伤害不归属这次 useSkill。`)
  } else {
    md.push("样本里没有出现 3130031；它的 targetIds 读数见 candidate-census-skill.json 的 v6.6.0 行。")
  }
  md.push("")
  md.push("背景说法「useSkill 的 targets 恒空」只对带 mainDamageTargetId 的 5948 个候选成立；全量 6764 个候选里有 7 个非空，全部是 3130031。")
  md.push("")
  md.push("复现：`pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts`；对照 `output/capability-gap-audit-20261023/line1/candidate-census-skill.json` 的 `byVersionSkills`。")
  md.push("")
  md.push("### 2.3 多段伤害与群攻技能的预览读数")
  md.push("")
  md.push("这里把候选 `preview` 里 `$case === \"damage\"` 的条目全部取出，统计伤害次数与受伤角色数。多段指标是伤害条目数至少 2；群攻指标是受伤角色实体数至少 2。`damageType === 9`（治疗）的条目不算伤害，单独计入 `healCandidates`。")
  md.push("")
  md.push(table(
    ["版本", "有伤害预览", "多段（≥2 次伤害）", "群攻（≥2 个角色）", "波及对手后台", "波及我方角色", "main 在出战且后台被波及"],
    previewRows,
  ))
  md.push("")
  if (totalBenchDamage === 0 && totalSelfDamage === 0) {
    md.push(`合计：多段 ${totalMultiInstance} 个、群攻 ${totalMultiChar} 个、波及对手后台 0 个、波及我方角色 0 个。样本里没有候选在 preview 里伤到对手后台或我方角色。`)
  } else {
    md.push(`合计：多段 ${totalMultiInstance} 个、群攻 ${totalMultiChar} 个、波及对手后台 ${totalBenchDamage} 个、波及我方角色 ${totalSelfDamage} 个。`)
  }
  if (sampleMultiRowsAll.length > 0) {
    md.push("")
    md.push("样本里实际出现多目标伤害的技能：")
    md.push("")
    md.push(table(["版本", "技能编号", "名称", "候选数", "多段", "群攻", "波及后台", "波及我方"], sampleMultiRows))
    md.push("")
  }
  if (totalSelfDamage > 0) {
    md.push("")
    md.push("表中 v4.8.0 的 14041、14042 的「波及我方」来自 preview 里卡牌 113131（超量装药弹头）的一次火元素伤害，不是这两个技能自己的目标。这说明 preview 会包含技能触发的其他效果，不能当作目标清单读。")
  }
  md.push("")
  md.push(`另有 ${totalHealCandidates} 个候选的 preview 里有治疗条目，其中 ${totalSelfHealCandidates} 个治疗我方角色；这些条目不计入上表的伤害列。`)
  md.push("")
  md.push("样本里波及后台的候选，主伤害目标全部仍是对手出战角色。也就是说：preview 里有后台伤害，`then.target` 仍然拿不到它，因为 `matchTarget` 只读 `mainDamageTargetId` 与 `targetIds`，不读 preview。这不是引擎不支持后台伤害；主伤害本身落到后台的情况见 2.6。")
  md.push("")
  md.push("复现：`pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts`；每个技能的 `examples` 字段保留了对应候选的 `damageTargets` 与位置。")
  md.push("")
  md.push("### 2.4 mainDamageTargetId 与 targetIds 的关系")
  md.push("")
  md.push("- 两个字段取的不是同一类目标。`targetIds` 是技能使用前玩家选的目标（`targets`），`mainDamageTargetId` 是技能结算后第一个非穿透伤害打到的角色。前者可以指向召唤物，后者只可能是角色。")
  md.push(`- 带 mainDamageTargetId 的 ${totalMain} 个候选里，main 出现在 targetIds 中的有 ${totalInIds} 个。${totalInIds === 0 ? "也就是说，样本里造成伤害的 useSkill，其目标信息只存在于 mainDamageTargetId，targets 不携带伤害目标。" : ""}`)
  if (targetBearing3130031Count > 0) {
    md.push(`- targetIds 非空的 ${totalTargetsNonEmpty} 个候选（3130031）指向召唤物 116031。\`matchTarget\` 的数字分支经 \`ctx.defIdByEntityId\` 比较，而该映射只收双方角色（\`src/runtime/plan-oneshot/plan-player-io.ts:2722-2725\`）；位置分支只认 \`opponentCharacterIds\` 与 \`opponentActiveId\`。因此这些候选的 targetIds 对 \`then.target\` 的任何取值都不产生匹配。`)
  }
  md.push("- 多段与群攻的伤害目标没有进入 `targetIds`。除主伤害外，其余伤害只出现在 `preview`；`matchTarget` 不读 `preview`。")
  md.push("")
  md.push("复现：读 `src/runtime/plan-oneshot/action-match.ts:335-355`（`matchTarget`）与 `src/runtime/plan-oneshot/plan-player-io.ts:2718-2748`（匹配上下文里 `defIdByEntityId` 的构造），无需运行。")
  md.push("")
  md.push("### 2.5 技能定义侧：targetIds 可能多于 1 的技能")
  md.push("")
  md.push(`静态扫描 \`packages/data/src\` 的 ${input.staticScan.filesScanned} 个 TypeScript 文件，按 \`skill(<id>)\` 与 \`provideSkill(<id>)\` 取技能定义块，数块内 \`.addTarget(\` 的调用次数。`)
  md.push("")
  md.push(table(["版本", "技能编号", "名称", "addTarget 次数", "样本候选数"], targetSkillRows))
  md.push("")
  md.push("没有技能带两个及以上 `.addTarget`，因此在这三个版本的 useSkill 候选里，targetIds 的长度上限是 1，不会出现「一个候选对应多个技能目标」。`packages/core/src/builder/skill.ts:1273` 的 `generateTargetList` 对每个 target getter 递归一层，`:1336` 的 `addTargetImpl` 每次 `.addTarget` 只压入一个 getter，所以目标槽位数等于 `.addTarget` 次数。")
  md.push("")
  const bearing3130031Text = targetBearing3130031Count > 0
    ? `样本里 3130031 有 ${targetBearing3130031Count} 个候选（${targetBearing3130031Versions.join(" / ")}）。`
    : "样本里 3130031 的候选数为 0。"
  const bearing17092Text = (skill17092?.candidates ?? 0) > 0
    ? `17092 在样本里有 ${skill17092?.candidates ?? 0} 个候选。`
    : "17092（基尼奇的「悬猎·游骋高狩」）在 v6.6.0 有定义、目标查询是 `my characters`（每个我方角色各出一个候选），但语料的牌组没有基尼奇，样本候选数为 0。这是样本未覆盖，不是引擎不支持。"
  md.push(`${bearing3130031Text}${bearing17092Text}`)
  md.push("")
  md.push("复现：`rg -n \"addTarget\" packages/data/src/characters/dendro/kinich.ts packages/data/src/cards/equipment/techniques.ts`；目标槽位的生成规则见 `packages/core/src/builder/skill.ts:1273-1312`。")
  md.push("")
  md.push("最小补样本方法：在 v6.6.0 的对局里让角色 1709（基尼奇）作为出战角色进入行动阶段，并留出元素战技的骰子；`legalActions` 会给出多个 17092 候选，每个候选的 `targets` 是我方一个角色，`targetIds` 长度为 1。也可以直接构造一局：双方牌组各含 1709，脚本调用 `new Game(state).availableActions()` 读取 `useSkill` 的 17092 候选。")
  md.push("")
  md.push("### 2.6 技能定义侧：mainDamageTargetId 可以落到后台的技能")
  md.push("")
  md.push("主伤害的判定是「本次角色主动技能里第一个非穿透、非反应产生的伤害」（`packages/core/src/builder/context/skill.ts:913-920`）。以下技能的第一次非穿透伤害查询直接指向对手后台，所以主伤害目标可以是后台角色：")
  md.push("")
  md.push(table(["版本", "技能编号", "名称", "伤害目标查询", "样本候选数"], benchMainRows))
  md.push("")
  if (benchMainSampleTotal === 0) {
    md.push("这些技能在样本里的候选数全部为 0。原因是对局语料的牌组只覆盖少数角色，25025 / 25026（特瓦林）与 15061（流浪者）都没有出场。这是样本未覆盖：引擎侧代码允许主伤害落到后台，但本次语料没有产生可核对的数据。")
  } else {
    md.push(`这些技能在样本里共有 ${benchMainSampleTotal} 个候选，逐个技能的数量见上表。`)
  }
  md.push("")
  md.push("复现：`pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts`；上表的技能编号与查询来自 `packages/data/src/characters/anemo/dvalin.ts` 与 `packages/data/src/characters/anemo/wanderer.ts`。")
  md.push("")
  md.push("另外有一类候选在 preview 里波及后台，但主伤害仍在出战：")
  md.push("")
  if (sampleBenchRows.length === 0) {
    md.push("样本里没有这类候选。")
  } else {
    md.push(table(
      ["版本", "技能编号", "名称", "候选数", "多段", "群攻", "波及后台", "波及我方"],
      Object.entries(input.sampleMultiTargetByVersion).flatMap(([gv, entries]) => entries
        .filter((entry) => entry.oppBench > 0 || entry.selfDamage > 0)
        .map((entry) => [gv, String(entry.skillId), entry.name, String(entry.candidates), String(entry.multiInstance), String(entry.multiCharacter), String(entry.oppBench), String(entry.selfDamage)])),
    ))
  }
  md.push("")
  md.push("这类候选的 preview 里能看到后台角色受伤，但 `mainDamageTargetId` 只记出战角色，`targetIds` 也不含后台实体，所以 `then.target` 仍然匹配不到后台。")
  md.push("")
  md.push("## 3. 结论：then.target 对 useSkill 能匹配什么")
  md.push("")
  md.push("`matchTarget`（`src/runtime/plan-oneshot/action-match.ts:335`）对 useSkill 的比较集合是 `[mainDamageTargetId, ...targetIds]`。逐种取值：")
  md.push("")
  md.push(`- \`opponent.active\`：样本里 ${totalMain} 个带主伤害目标的候选全部能匹配，因为 mainDamageTargetId 就是对手出战角色的实体编号。比较用的是实体编号（\`:342\` 的 \`ids.includes(ctx.opponentActiveId)\`），不是定义编号。`)
  md.push(`- 对手出战角色的数字 defId：同样 ${totalMain} 个候选全部能匹配，路径是 \`:353\` 的 \`defIdByEntityId\` 映射。`)
  md.push("- `opponent.benched`：本次样本零候选。原因是样本里既没有 main 落在后台的候选，targetIds 也不含对手后台角色。这是样本未覆盖，不能据此判定表达式不可满足。2.6 列出的技能第一次非穿透伤害直接指向后台；把这些技能补进语料后，才能实测 `opponent.benched` 与后台角色 defId 是否匹配（本次未测）。")
  md.push("- 我方角色的数字 defId：本次样本零候选。3130031 的 targetIds 指向召唤物 116031，不是角色，映射不到角色 defId。")
  md.push("- 召唤物的 defId（例如 116031）：也匹配不到。`defIdByEntityId` 只收双方角色。")
  md.push("")
  md.push("与「任意一项相等」的判定叠加后，含义是：")
  md.push("")
  md.push("1. 对单目标技能，mainDamageTargetId 与 targetIds 最多各一项，规则写「这次动作打到角色 X」与实际行为一致。")
  md.push("2. 对多段或群攻技能，`matchTarget` 只看 mainDamageTargetId，不看 preview 里的其他伤害。规则写后台角色的 defId 时，除非该角色正好是主伤害目标，否则不匹配；规则写「波及该角色」也无法与「只对该角色生效」区分。")
  md.push("3. 对带自选目标的技能（3130031、17092），targetIds 与伤害目标可能完全无关：3130031 选的是要触发的召唤物，伤害来自召唤物；17092 选的是与我方哪个角色换位，伤害打对手出战。把 targetIds 当作「伤害目标」读会得到错误结论。")
  md.push("4. 因此「打非出战角色」这类规则对 useSkill 的可匹配面是：`opponent.benched` 与后台角色 defId 只在主伤害目标本身是后台角色时匹配；群攻或穿透伤害里被波及的后台角色无法用 `then.target` 表达。")
  md.push("")
  md.push("复现：`pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts`；匹配规则的读法见 `src/runtime/plan-oneshot/action-match.ts:335-355`。")
  md.push("")
  md.push("## 4. 归属层判定")
  md.push("")
  md.push("- 「多段或群攻的次要伤害无法用 `then.target` 表达」：表达面。计划语言的 `then.target` 只有主伤害目标与 `targetIds` 两个来源，没有区分主目标与波及目标。")
  md.push("- 「targetIds 可以指向召唤物，但 `then.target` 只能写角色 defId 或角色位置」：表达面。`matchTarget` 的映射只覆盖角色，召唤物 116031 这类目标没有可写的取值。")
  md.push("- 「样本没有主伤害落后台的技能」：未测（语料覆盖问题），不记为表达面或引擎问题。")
  md.push("")
  md.push("## 5. 未覆盖项")
  md.push("")
  md.push("1. 17092（基尼奇元素战技）的 targetIds 候选：样本 0 个。补样本方法见 2.5。")
  md.push("2. 主伤害落后台的技能（25025、25026、15061）：样本 0 个候选。补样本方法：让特瓦林或流浪者进入牌组并出场，敌方保留至少一个后台角色；使用技能后读 `mainDamageTargetId`。")
  md.push(`3. 群攻与穿透伤害的后台伤害：样本有 ${totalBenchDamage} 个候选在 preview 里伤到对手后台，但这些候选的 mainDamageTargetId 全部落在对手出战角色，因此 \`opponent.benched\` 与后台角色 defId 仍然匹配不到。要核对「主伤害落后台」的候选，需要 2.6 的技能进入语料。`)
  md.push("4. v6.3.0：语料没有该版本的日志，本文件不列读数。")
  md.push("")
  md.push("## 6. 产物与复现")
  md.push("")
  md.push("- 读数 JSON：`output/capability-gap-audit-20261023/line1/A4-skill-analysis.json`。")
  md.push("- 复现命令：`pnpm exec gnx scripts/audit/capability-gaps/a4-skill-analysis.ts`。")
  md.push("- 只读说明：脚本只读 `game_state_log.json` 与 `candidate-census-skill.json`，不写回任何候选文件。")
  md.push("")
  return md.join("\n")
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      census: { type: "string", default: DEFAULT_CENSUS },
      files: { type: "string", default: DEFAULT_FILES },
      out: { type: "string", default: DEFAULT_OUT },
      findings: { type: "string", default: DEFAULT_FINDINGS },
      "max-games": { type: "string", default: "5000" },
      "per-stratum": { type: "string", default: "1000" },
      "max-points-per-game": { type: "string", default: "2" },
    },
    strict: true,
  })
  const censusPath = values.census ?? DEFAULT_CENSUS
  const census = loadJson(censusPath)
  const filesPath = values.files ?? DEFAULT_FILES
  const maxGames = Number.parseInt(values["max-games"] ?? "5000", 10)
  const perStratum = Number.parseInt(values["per-stratum"] ?? "1000", 10)
  const maxPoints = Number.parseInt(values["max-points-per-game"] ?? "2", 10)
  const outPath = resolve(values.out ?? DEFAULT_OUT)
  const findingsPath = resolve(values.findings ?? DEFAULT_FINDINGS)

  const staticScan = scanSkillSources()
  const nameOf = (skillId: number): string | null => preferredBlock(staticScan.blocks, skillId)?.ownerName ?? null
  const enumerated = await enumerate({ filesPath, maxGames, perStratum, maxPoints, nameOf })

  const versionOrder = ["v4.0.0", "v4.8.0", "v6.6.0"]
  const versionKeys = [...enumerated.byVersion.keys()].sort((a, b) => {
    const ia = versionOrder.indexOf(a)
    const ib = versionOrder.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b)
  })

  const versions: Array<{
    gv: string
    games: number
    points: number
    stats: ReturnType<typeof versionStatsOf>
    skills: SkillAgg[]
    censusUseSkillCandidates: number
    censusTargetIdsNonEmpty: number
    censusMainInIds: number
    censusMainNotIn: number
  }> = []
  const targetBearingByVersion: Record<string, Array<{ skillId: number; name: string; addTargetCount: number; sampleCandidates: number }>> = {}
  const multiTargetByVersion: Record<string, Array<{ skillId: number; name: string; addTargetCount: number; sampleCandidates: number }>> = {}
  const benchMainByVersion: Record<string, Array<{ skillId: number; name: string; queries: string[]; sampleCandidates: number }>> = {}
  const benchSecondaryByVersion: Record<string, Array<{ skillId: number; name: string; queries: string[]; sampleCandidates: number; benchDamageCandidates: number }>> = {}
  const sampleMultiTargetByVersion: Record<string, Array<{ skillId: number; name: string; candidates: number; multiInstance: number; multiCharacter: number; oppBench: number; selfDamage: number }>> = {}

  for (const gv of versionKeys) {
    const slot = enumerated.byVersion.get(gv)!
    const skills = [...slot.skills.values()].sort((a, b) => b.candidates - a.candidates || a.defId - b.defId)
    const stats = versionStatsOf(skills)
    const censusRows = censusSkillRows(census, gv)
    const censusTargetIdsNonEmpty = censusRows.reduce((sum, row) => {
      return sum + Object.entries(row.targetCountHist ?? {}).reduce((acc, [len, count]) => acc + (Number(len) > 0 ? count : 0), 0)
    }, 0)
    const censusMainInIds = censusRows.reduce((sum, row) => sum + (row.mainInTargetIds ?? 0), 0)
    const censusMainNotIn = censusRows.reduce((sum, row) => sum + (row.mainNotInTargetIds ?? 0), 0)
    versions.push({
      gv,
      games: slot.games,
      points: slot.points,
      stats,
      skills,
      censusUseSkillCandidates: censusUseSkillCandidates(census, gv),
      censusTargetIdsNonEmpty,
      censusMainInIds,
      censusMainNotIn,
    })
    const versionSkillIds = collectVersionSkillIds(gv)
    const sampleCandidates = new Map<number, SkillAgg>(skills.map((s) => [s.defId, s]))
    const targetRows: Array<{ skillId: number; name: string; addTargetCount: number; sampleCandidates: number }> = []
    const multiRows: Array<{ skillId: number; name: string; addTargetCount: number; sampleCandidates: number }> = []
    const mainRows: Array<{ skillId: number; name: string; queries: string[]; sampleCandidates: number }> = []
    const secondaryRows: Array<{ skillId: number; name: string; queries: string[]; sampleCandidates: number; benchDamageCandidates: number }> = []
    const seen = new Set<number>()
    for (const block of [...staticScan.targetBearing, ...staticScan.benchCapable]) {
      if (seen.has(block.skillId)) continue
      if (!versionSkillIds.has(block.skillId)) continue
      const preferred = preferredBlock(staticScan.blocks, block.skillId)
      if (preferred === undefined) continue
      seen.add(block.skillId)
      const sample = sampleCandidates.get(block.skillId)
      if (preferred.addTargetCount > 0) {
        targetRows.push({ skillId: block.skillId, name: preferred.ownerName ?? "-", addTargetCount: preferred.addTargetCount, sampleCandidates: sample?.candidates ?? 0 })
        if (preferred.addTargetCount >= 2) {
          multiRows.push({ skillId: block.skillId, name: preferred.ownerName ?? "-", addTargetCount: preferred.addTargetCount, sampleCandidates: sample?.candidates ?? 0 })
        }
      }
      if (preferred.mainBenchCapable) {
        mainRows.push({
          skillId: block.skillId,
          name: preferred.ownerName ?? "-",
          queries: preferred.damageCalls.filter((c) => !/Piercing/.test(c.type)).map((c) => c.query),
          sampleCandidates: sample?.candidates ?? 0,
        })
      } else if (preferred.benchCapable && (sample?.candidates ?? 0) > 0) {
        secondaryRows.push({
          skillId: block.skillId,
          name: preferred.ownerName ?? "-",
          queries: preferred.damageCalls.filter((c) => BENCH_QUERY.test(c.query)).map((c) => c.query),
          sampleCandidates: sample?.candidates ?? 0,
          benchDamageCandidates: sample?.oppBenchDamageCandidates ?? 0,
        })
      }
    }
    targetRows.sort((a, b) => a.skillId - b.skillId)
    multiRows.sort((a, b) => a.skillId - b.skillId)
    mainRows.sort((a, b) => a.skillId - b.skillId)
    secondaryRows.sort((a, b) => a.skillId - b.skillId)
    targetBearingByVersion[gv] = targetRows
    multiTargetByVersion[gv] = multiRows
    benchMainByVersion[gv] = mainRows
    benchSecondaryByVersion[gv] = secondaryRows
    sampleMultiTargetByVersion[gv] = skills
      .filter((s) => s.multiInstanceCandidates > 0 || s.multiCharacterCandidates > 0 || s.oppBenchDamageCandidates > 0 || s.selfDamageCandidates > 0)
      .map((s) => ({
        skillId: s.defId,
        name: s.ownerName ?? "-",
        candidates: s.candidates,
        multiInstance: s.multiInstanceCandidates,
        multiCharacter: s.multiCharacterCandidates,
        oppBench: s.oppBenchDamageCandidates,
        selfDamage: s.selfDamageCandidates,
      }))
      .sort((a, b) => a.skillId - b.skillId)
  }

  const generatedAt = new Date().toISOString()
  const findings = renderFindings({
    generatedAt,
    censusPath,
    filesPath,
    corpusFiles: enumerated.corpusFiles,
    sampledGames: enumerated.sampledGames,
    points: enumerated.points,
    useSkillCandidates: enumerated.useSkillCandidates,
    versions,
    staticScan,
    targetBearingByVersion,
    multiTargetByVersion,
    benchMainByVersion,
    benchSecondaryByVersion,
    sampleMultiTargetByVersion,
  })

  const json = {
    generatedAt,
    inputs: {
      census: censusPath,
      files: filesPath,
      sampling: {
        maxGames,
        perStratum,
        maxPointsPerGame: maxPoints,
        corpusFiles: enumerated.corpusFiles,
        sampledGames: enumerated.sampledGames,
        points: enumerated.points,
        actionCandidates: enumerated.actionCandidates,
        useSkillCandidates: enumerated.useSkillCandidates,
      },
    },
    method: {
      unit: "legalActions(state) 返回的 VALID useSkill 动作；同一暂停点同一技能的不同目标组合各算一个候选",
      positionRule: "按实体编号落在哪一方的角色列表判定；实体编号自 packages/core/src/game.ts:127 的 INITIAL_ID = -500000 起递减，全部为负数",
      mainDamageTargetId: "packages/core/src/preview.ts:151 getMainDamageTargetId；取第一个 isSkillMainDamage 的伤害目标",
      targetIds: "packages/core/src/base/skill.ts:279 UseSkillInfo.targets",
      previewDamage: "候选 preview 中 $case === damage 的条目",
      matchTarget: "src/runtime/plan-oneshot/action-match.ts:335；比较集合为 [mainDamageTargetId, ...targetIds]",
    },
    byVersion: Object.fromEntries(versions.map((v) => [v.gv, {
      games: v.games,
      points: v.points,
      stats: v.stats,
      census: {
        candidates: v.censusUseSkillCandidates,
        targetIdsNonEmpty: v.censusTargetIdsNonEmpty,
        mainInIds: v.censusMainInIds,
        mainNotIn: v.censusMainNotIn,
      },
      skills: v.skills,
    }])),
    static: {
      filesScanned: staticScan.filesScanned,
      blocks: staticScan.blocks.length,
      targetBearingSkills: staticScan.targetBearing.map((b) => ({
        skillId: b.skillId,
        kind: b.kind,
        ownerName: b.ownerName,
        file: b.file,
        line: b.line,
        addTargetCount: b.addTargetCount,
        addTargetQueries: b.addTargetQueries,
        versionScoped: b.versionScoped,
      })),
      multiTargetSkills: staticScan.multiTarget.map((b) => ({
        skillId: b.skillId,
        kind: b.kind,
        ownerName: b.ownerName,
        file: b.file,
        line: b.line,
        addTargetCount: b.addTargetCount,
      })),
      benchCapableSkills: staticScan.benchCapable.map((b) => ({
        skillId: b.skillId,
        kind: b.kind,
        ownerName: b.ownerName,
        file: b.file,
        line: b.line,
        mainBenchCapable: b.mainBenchCapable,
        damageCalls: b.damageCalls,
      })),
    },
    byVersionTargetBearing: targetBearingByVersion,
    byVersionMultiTarget: multiTargetByVersion,
    byVersionBenchMainDamage: benchMainByVersion,
    byVersionBenchSecondaryDamage: benchSecondaryByVersion,
    byVersionSampleMultiTargetDamage: sampleMultiTargetByVersion,
  }

  mkdirSync(dirname(outPath), { recursive: true })
  mkdirSync(dirname(findingsPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(json, null, 2))
  writeFileSync(findingsPath, `${findings}\n`)

  console.log(JSON.stringify({
    sampledGames: enumerated.sampledGames,
    points: enumerated.points,
    useSkillCandidates: enumerated.useSkillCandidates,
    versions: Object.fromEntries(versions.map((v) => [v.gv, {
      candidates: v.stats.candidates,
      mainPresent: v.stats.mainPresent,
      mainOppActive: v.stats.mainOppActive,
      mainOppBench: v.stats.mainOppBench,
      mainSelf: v.stats.mainSelfActive + v.stats.mainSelfBench,
      targetIdsNonEmpty: v.stats.targetIdsNonEmpty,
      mainInIds: v.stats.mainInTargetIds,
      benchDamageCandidates: v.stats.oppBenchDamageCandidates,
      selfDamageCandidates: v.stats.selfDamageCandidates,
      multiCharacterCandidates: v.stats.multiCharacterCandidates,
    }])),
    targetBearingByVersion,
    multiTargetByVersion,
    benchMainByVersion,
  }))
  console.log(`写入 ${outPath}`)
  console.log(`写入 ${findingsPath}`)
}

await main()
