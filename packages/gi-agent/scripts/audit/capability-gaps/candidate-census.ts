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
 * candidate-census — 排查线一 A2 / A4：实测每个候选动作的 target 集合。
 *
 * 对 `output/plan-oneshot/**\/game-NNNN/game_state_log.json` 的暂停点（`canResume` 且
 * `state.phase === "action"`）调用 `src/mcts/engine-step.ts` 的 `legalActions(state)`，
 * 按 `playCard.cardDefinitionId`（A2）或 `useSkill.skillDefinitionId`（A4）汇总每个候选的
 * targets。数据版本按每条日志自己的 `gv` 取（`getData(gv)`），与静态分类同版本比较。
 *
 * 抽样规则（写进 FINDINGS）：按 `output/plan-oneshot` 下的运行目录 + 版本目录分层
 * （`<run>/.../vX.Y/...`，无版本目录的记为 other），每层按路径排序后等距取 `--per-stratum`
 * 局；每局的动作暂停点等距取 `--max-points-per-game` 个。同一层同一 gv 的取样数量固定，
 * 因此三种 gv 都被覆盖。
 *
 * 用法（在 packages/gi-agent 下）：
 *   pnpm exec gnx scripts/audit/capability-gaps/candidate-census.ts --kind=card
 *   pnpm exec gnx scripts/audit/capability-gaps/candidate-census.ts --kind=skill --games=240
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { CURRENT_VERSION, deserializeGameStateLog, type GameState, type GameStateLogEntry, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { legalActions } from "../../../src/mcts/engine-step.js"
import type { ActionInfoWithModification } from "../../../src/runtime/adapters/internal-types.js"

type Kind = "card" | "skill"

interface TargetRef {
  entityId: number
  defId: number
  kind: string
}

interface CardAgg {
  gv: string
  defId: number
  points: number
  candidates: number
  withTargets: number
  emptyTargets: number
  targetSets: Map<string, number>
  targetDefIds: Set<number>
  targetKinds: Set<string>
}

interface SkillAgg {
  gv: string
  defId: number
  points: number
  candidates: number
  withTargets: number
  emptyTargets: number
  targetSets: Map<string, number>
  targetCountHist: Map<number, number>
  mainDamagePresent: number
  mainInTargetIds: number
  mainNotInTargetIds: number
  mainUnmapped: number
  mainOnOppActive: number
  mainOnOppBench: number
  mainOnSelf: number
  mainDefIds: Set<number>
}

/** 从日志文件名反推版本目录提示（vX.Y），只用于分层，不参与取数。 */
function versionHintOf(file: string): string {
  const m = /\/v(\d+\.\d+(?:\.\d+)?)\//.exec(file.replace(/\\/g, "/"))
  return m ? `v${m[1]}` : "other"
}

function runDirOf(file: string): string {
  const norm = file.replace(/\\/g, "/")
  const i = norm.indexOf("output/plan-oneshot/")
  return i >= 0 ? norm.slice(i + "output/plan-oneshot/".length).split("/")[0] : norm
}

function listLogsFromFile(): string[] | null {
  try {
    const raw = readFileSync("output/capability-gap-audit-20261023/line1/_files.txt", "utf-8")
    const list = raw.split(/\r?\n/).filter((x) => x.endsWith("game_state_log.json"))
    return list.length > 0 ? list : null
  } catch {
    return null
  }
}

/** 等距抽样（确定性：输入先排序）。 */
function groupByGv<T extends { gv: string }>(items: readonly T[], map: (item: T) => unknown): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {}
  for (const item of items) {
    const bucket = out[item.gv] ?? []
    bucket.push(map(item))
    out[item.gv] = bucket
  }
  return out
}

function evenly<T>(items: readonly T[], count: number): T[] {
  if (count <= 0 || items.length === 0) return []
  if (items.length <= count) return [...items]
  const out: T[] = []
  for (let i = 0; i < count; i++) out.push(items[Math.floor((i * items.length) / count)])
  return out
}

function kindOfDefinition(definition: unknown): string {
  const type = (definition as { type?: unknown }).type
  if (type === undefined) return "character"
  if (type === "character") return "character"
  return `entity:${String(type)}`
}

function targetRefsOf(action: ActionInfoWithModification): TargetRef[] {
  const targets = (action as unknown as { targets?: readonly unknown[] }).targets ?? []
  return targets.map((t) => {
    const state = t as { id: number; definition: unknown }
    return { entityId: state.id, defId: (state.definition as { id: number }).id, kind: kindOfDefinition(state.definition) }
  })
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      kind: { type: "string", default: "card" },
      games: { type: "string", default: "240" },
      "per-stratum": { type: "string", default: "8" },
      "max-points-per-game": { type: "string", default: "8" },
      out: { type: "string", default: "" },
    },
    strict: true,
  })
  const kind = (values.kind === "skill" ? "skill" : "card") as Kind
  const maxGames = Number.parseInt(values.games ?? "240", 10)
  const perStratum = Number.parseInt(values["per-stratum"] ?? "8", 10)
  const maxPoints = Number.parseInt(values["max-points-per-game"] ?? "8", 10)

  const all = listLogsFromFile()
  if (all === null) {
    console.error("缺少 output/capability-gap-audit-20261023/line1/_files.txt；先执行 find output/plan-oneshot -name game_state_log.json 生成清单")
    process.exit(1)
  }
  const strata = new Map<string, string[]>()
  for (const file of all.sort()) {
    const key = `${runDirOf(file)}|${versionHintOf(file)}`
    const bucket = strata.get(key) ?? []
    bucket.push(file)
    strata.set(key, bucket)
  }
  const picked: string[] = []
  for (const key of [...strata.keys()].sort()) {
    picked.push(...evenly(strata.get(key)!, perStratum))
  }
  const sample = picked.slice(0, maxGames)

  const versionCache = new Map<string, ReturnType<typeof getData>>()
  const cardAgg = new Map<string, CardAgg>()
  const skillAgg = new Map<string, SkillAgg>()
  const byVersion = new Map<string, { games: number; points: number; candidates: number; errors: number }>()
  const gvCount = new Map<string, number>()
  let points = 0
  let candidates = 0
  let errors = 0
  let games = 0

  for (const file of sample) {
    let raw: { gv?: string }
    try {
      raw = JSON.parse(readFileSync(file, "utf-8")) as { gv?: string }
    } catch {
      continue
    }
    const gv = typeof raw.gv === "string" ? raw.gv : CURRENT_VERSION
    gvCount.set(gv, (gvCount.get(gv) ?? 0) + 1)
    let data = versionCache.get(gv)
    if (data === undefined) {
      data = getData(gv as Version)
      versionCache.set(gv, data)
    }
    let entries: GameStateLogEntry[]
    try {
      entries = deserializeGameStateLog(data, raw as Parameters<typeof deserializeGameStateLog>[1])
    } catch {
      continue
    }
    const actionPoints = entries.filter((e) => e.canResume && e.state.phase === "action")
    const chosen = evenly(actionPoints, maxPoints)
    if (chosen.length === 0) continue
    games++
    const slot = byVersion.get(gv) ?? { games: 0, points: 0, candidates: 0, errors: 0 }
    slot.games++
    for (const entry of chosen) {
      const state = entry.state as GameState
      // 实体 id 从 Game.INITIAL_ID = -500000 起（packages/core/src/game.ts:127），全为负数，
      // 因此不能按「正数才有效」过滤。实体 id -> 定义 id 的映射要覆盖双方所有实体。
      const entityDefById = new Map<number, number>()
      for (const player of state.players) {
        for (const ch of player.characters) {
          entityDefById.set(ch.id, ch.definition.id)
          for (const e of ch.entities) entityDefById.set(e.id, e.definition.id)
        }
        for (const list of [player.hands, player.supports, player.summons, player.combatStatuses, player.pile]) {
          for (const e of list) entityDefById.set(e.id, e.definition.id)
        }
      }
      const selfPlayer = state.players[state.currentTurn]
      const oppPlayer = state.players[state.currentTurn === 0 ? 1 : 0]
      const selfCharDefIds = new Set(selfPlayer.characters.map((c) => c.definition.id))
      const oppCharDefIds = new Set(oppPlayer.characters.map((c) => c.definition.id))
      const oppActiveDefId = oppPlayer.characters.find((c) => c.id === oppPlayer.activeCharacterId)?.definition.id
      let actions: ActionInfoWithModification[]
      try {
        actions = await legalActions(state)
      } catch {
        errors++
        slot.errors++
        continue
      }
      points++
      slot.points++
      for (const action of actions) {
        const actionType = (action as unknown as { type?: string }).type
        const skillRef = (action as unknown as {
          skill?: { definition?: { id?: number }; caller?: { definition?: { id?: number } } }
        }).skill
        if (actionType === undefined) continue
        candidates++
        slot.candidates++
        const refs = targetRefsOf(action)
        const defIds = [...new Set(refs.map((r) => r.defId))].sort((a, b) => a - b)
        const setKey = defIds.join(",")
        if (kind === "card") {
          if (actionType !== "playCard") continue
          const defId = Number(skillRef?.caller?.definition?.id)
          if (!Number.isFinite(defId)) continue
          const aggKey = `${gv}|#${defId}`
          const agg = cardAgg.get(aggKey) ?? {
            gv, defId, points: 0, candidates: 0, withTargets: 0, emptyTargets: 0,
            targetSets: new Map<string, number>(), targetDefIds: new Set<number>(), targetKinds: new Set<string>(),
          }
          agg.candidates++
          if (refs.length > 0) {
            agg.withTargets++
            agg.targetSets.set(setKey, (agg.targetSets.get(setKey) ?? 0) + 1)
            for (const r of refs) {
              agg.targetDefIds.add(r.defId)
              agg.targetKinds.add(r.kind)
            }
          } else {
            agg.emptyTargets++
            agg.targetSets.set("", (agg.targetSets.get("") ?? 0) + 1)
          }
          cardAgg.set(aggKey, agg)
        } else {
          if (actionType !== "useSkill") continue
          const defId = Number(skillRef?.definition?.id)
          if (!Number.isFinite(defId)) continue
          const aggKey = `${gv}|#${defId}`
          const targetIds = ((action as unknown as { targets?: readonly { id: number }[] }).targets ?? []).map((t) => t.id)
          const mainEntityId = (action as unknown as { mainDamageTargetId?: number }).mainDamageTargetId
          const agg = skillAgg.get(aggKey) ?? {
            gv, defId, points: 0, candidates: 0, withTargets: 0, emptyTargets: 0,
            targetSets: new Map<string, number>(), targetCountHist: new Map<number, number>(),
            mainDamagePresent: 0, mainInTargetIds: 0, mainNotInTargetIds: 0, mainUnmapped: 0,
            mainOnOppActive: 0, mainOnOppBench: 0, mainOnSelf: 0, mainDefIds: new Set<number>(),
          }
          agg.candidates++
          agg.targetCountHist.set(targetIds.length, (agg.targetCountHist.get(targetIds.length) ?? 0) + 1)
          if (refs.length > 0) {
            agg.withTargets++
            agg.targetSets.set(setKey, (agg.targetSets.get(setKey) ?? 0) + 1)
          } else {
            agg.emptyTargets++
            agg.targetSets.set("", (agg.targetSets.get("") ?? 0) + 1)
          }
          if (typeof mainEntityId === "number") {
            agg.mainDamagePresent++
            if (targetIds.includes(mainEntityId)) agg.mainInTargetIds++
            else agg.mainNotInTargetIds++
            const mainDef = entityDefById.get(mainEntityId)
            if (mainDef === undefined) {
              agg.mainUnmapped++
            } else {
              agg.mainDefIds.add(mainDef)
              if (oppActiveDefId !== undefined && mainDef === oppActiveDefId) agg.mainOnOppActive++
              else if (oppCharDefIds.has(mainDef)) agg.mainOnOppBench++
              else if (selfCharDefIds.has(mainDef)) agg.mainOnSelf++
            }
          }
          skillAgg.set(aggKey, agg)
        }
      }
    }
    byVersion.set(gv, slot)
  }

  const toCardJson = (agg: CardAgg) => ({
    defId: agg.defId,
    candidates: agg.candidates,
    withTargets: agg.withTargets,
    emptyTargets: agg.emptyTargets,
    targetDefIds: [...agg.targetDefIds].sort((a, b) => a - b),
    targetKinds: [...agg.targetKinds].sort(),
    distinctTargetSets: [...agg.targetSets.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([set, count]) => ({ targets: set === "" ? [] : set.split(",").map(Number), count })),
  })
  const toSkillJson = (agg: SkillAgg) => ({
    defId: agg.defId,
    candidates: agg.candidates,
    withTargets: agg.withTargets,
    emptyTargets: agg.emptyTargets,
    targetCountHist: Object.fromEntries([...agg.targetCountHist.entries()].sort((a, b) => a[0] - b[0])),
    mainDamagePresent: agg.mainDamagePresent,
    mainInTargetIds: agg.mainInTargetIds,
    mainNotInTargetIds: agg.mainNotInTargetIds,
    mainUnmapped: agg.mainUnmapped,
    mainOnOppActive: agg.mainOnOppActive,
    mainOnOppBench: agg.mainOnOppBench,
    mainOnSelf: agg.mainOnSelf,
    mainDefIds: [...agg.mainDefIds].sort((a, b) => a - b),
    distinctTargetSets: [...agg.targetSets.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([set, count]) => ({ targets: set === "" ? [] : set.split(",").map(Number), count })),
  })

  const outPath = resolve(
    (values.out ?? "") !== ""
      ? (values.out ?? "")
      : `output/capability-gap-audit-20261023/line1/candidate-census-${kind}.json`,
  )
  mkdirSync(resolve(outPath, ".."), { recursive: true })
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        kind,
        sampling: {
          corpusFiles: all.length,
          strata: strata.size,
          perStratum,
          maxPointsPerGame: maxPoints,
          sampledGames: games,
          gvCount: Object.fromEntries([...gvCount.entries()].sort()),
          byVersion: Object.fromEntries([...byVersion.entries()].sort()),
          errors,
        },
        byVersionCards: kind === "card" ? groupByGv([...cardAgg.values()].sort((a, b) => a.defId - b.defId), toCardJson) : undefined,
        byVersionSkills: kind === "skill" ? groupByGv([...skillAgg.values()].sort((a, b) => a.defId - b.defId), toSkillJson) : undefined,
      },
      null,
      2,
    ),
  )
  console.log(
    JSON.stringify({
      kind,
      corpus: all.length,
      strata: strata.size,
      games,
      points,
      candidates,
      errors,
      gv: Object.fromEntries([...gvCount.entries()].sort()),
      distinctKeys: kind === "card" ? cardAgg.size : skillAgg.size,
    }),
  )
  console.log(`写入 ${outPath}`)
}

await main()
