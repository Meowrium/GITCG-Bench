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
 * v630-empirical — 排查线一 A2/A3 的 v6.3.0 补测：用引擎自对弈日志做实测候选枚举，
 * 再与同一版本的静态分类逐张牌比较。
 *
 * 背景：语料 `output/plan-oneshot/**\/game_state_log.json` 的 gv 只有 v4.0.0 /
 * v4.8.0 / v6.6.0，v6.3.0 没有日志（FINDINGS-line1 未测项 2、FINDINGS-line5 的
 * CG-L5-09）。本脚本读取 `run-self-play.ts` 用 baseline 策略生成的状态日志
 * （默认 `line1/v630/logs`，文件名 `game-NNNN-<winner>.json`，与语料同为
 * `serializeGameStateLog` 的 `{v, store, log, gv}` 形态）。
 *
 * 判定链与 `candidate-census.ts` + `cross-compare.ts` 保持一致：
 *   1. 取 `canResume` 且 `state.phase === "action"` 的暂停点，调
 *      `src/mcts/engine-step.ts` 的 `legalActions(state)`；
 *   2. 只汇总 `playCard` 候选；牌编号取 `action.skill.caller.definition.id`；
 *   3. 候选 target 的实体编号经该暂停点的状态映射回定义编号。实体编号从
 *      `Game.INITIAL_ID = -500000` 起，全为负数，因此不按符号过滤；
 *   4. 与 `card-target-census.ts --versions=v6.3.0` 的静态分类比较：
 *      - no-per-target：实测候选 targets 应全空；
 *      - per-self-character / all-self-characters：实测 target 应全为角色实体；
 *      - specified-query：实测 target 应全为非角色实体（召唤物 / 支援 / 状态）；
 *      - 不一致分三类：static-none-observed-some、static-some-observed-none、
 *        static-kind-mismatch；
 *      - board-dependent：同一张牌部分暂停点 targets 为空、部分非空。不单独
 *        算不一致，但逐条列出。
 *
 * 用法（在 packages/gi-agent 下）：
 *   pnpm exec gnx scripts/audit/capability-gaps/v630-empirical.ts
 *   pnpm exec gnx scripts/audit/capability-gaps/v630-empirical.ts --points-per-game=40
 *
 * 产物默认写入
 *   output/capability-gap-audit-20261023/line1/v630/compare.json
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  deserializeGameStateLog,
  type GameState,
  type GameStateLogEntry,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { legalActions } from "../../../src/mcts/engine-step.js"
import type { ActionInfoWithModification } from "../../../src/runtime/adapters/internal-types.js"

const BASE_OUT_DIR = "output/capability-gap-audit-20261023/line1/v630"

interface TargetRef {
  entityId: number
  defId: number
  kind: string
}

interface ObservedCard {
  defId: number
  points: number
  candidates: number
  withTargets: number
  emptyTargets: number
  /** 带 target 的候选里，出手方支援区已满的次数（核心在支援区满时给支持牌加顶替目标）。 */
  withTargetsSupportFull: number
  /** 带 target 的候选里，出手方支援区未满的次数。 */
  withTargetsSupportNotFull: number
  /** 每个候选的 target 定义编号集合（去重后按候选计数）。 */
  targetSets: Map<string, number>
  targetDefIds: Set<number>
  targetKinds: Set<string>
}

interface StaticCard {
  defId: number
  name: string
  entityType: string
  targetClass: string
  queries: string[]
  implicit: string[]
  usesTargetsReference: boolean
}

type VerdictKind =
  | "equal"
  | "static-none-observed-some"
  | "static-some-observed-none"
  | "static-kind-mismatch"
  | "static-absent"

interface VerdictRow {
  defId: number
  name: string
  entityType: string
  targetClass: string
  queries: string[]
  candidates: number
  withTargets: number
  emptyTargets: number
  targetDefIds: number[]
  targetKinds: string[]
  distinctTargetSets: { targets: number[]; count: number }[]
  withTargetsSupportFull: number
  withTargetsSupportNotFull: number
  boardDependent: boolean
  verdict: VerdictKind
}

const CHARACTER_CLASSES = new Set(["per-self-character", "all-self-characters"])
// `all-self-characters` 只为兼容 2026-10-23 之前生成的旧 JSON；新的 card-target-census
// 已把这类牌（查询对象是我方角色、效果读 `e.targets[0]`）并入 `per-self-character`，不再产出该类。

/** 递归列出目录下的 JSON 文件；不跟随符号链接。 */
function listJsonFiles(dir: string, out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) listJsonFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith(".json")) out.push(full)
  }
  return out
}

/** 实体定义类别：CharacterDefinition 的 type 是 "character"，其余实体带自己的 type。 */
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
    return {
      entityId: state.id,
      defId: (state.definition as { id: number }).id,
      kind: kindOfDefinition(state.definition),
    }
  })
}

/**
 * 状态内全部实体编号到定义编号的映射。实体编号是负数，映射时不做符号判断；
 * 只按容器遍历，覆盖双方角色、角色附属、手牌、支援区、召唤物、战斗状态、牌堆。
 */
function entityDefIdMap(state: GameState): Map<number, number> {
  const map = new Map<number, number>()
  for (const player of state.players) {
    for (const character of player.characters) {
      map.set(character.id, character.definition.id)
      for (const entity of character.entities) map.set(entity.id, entity.definition.id)
    }
    for (const list of [player.hands, player.supports, player.summons, player.combatStatuses, player.pile]) {
      for (const entity of list) map.set(entity.id, entity.definition.id)
    }
  }
  return map
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      version: { type: "string", default: "v6.3.0" },
      logs: { type: "string", default: `${BASE_OUT_DIR}/logs` },
      static: { type: "string", default: `${BASE_OUT_DIR}/card-target-census-v630.json` },
      out: { type: "string", default: `${BASE_OUT_DIR}/compare.json` },
      "points-per-game": { type: "string", default: "0" },
    },
    strict: true,
  })
  const version = (values.version ?? "v6.3.0") as Version
  const logsDir = resolve(values.logs ?? "")
  const staticPath = resolve(values.static ?? "")
  const outPath = resolve(values.out ?? "")
  // 0 = 取满每局全部可恢复动作暂停点。
  const pointsPerGame = Number.parseInt(values["points-per-game"] ?? "0", 10)

  const staticDoc = JSON.parse(readFileSync(staticPath, "utf-8")) as {
    versions: { gameVersion: string; cards: StaticCard[] }[]
  }
  const staticVersion = staticDoc.versions.find((v) => v.gameVersion === version)
  if (staticVersion === undefined) {
    throw new Error(`${staticPath} 里没有 ${version} 的静态分类`)
  }
  const staticCards = new Map<number, StaticCard>()
  for (const card of staticVersion.cards) staticCards.set(card.defId, card)

  const data = getData(version)
  const files = listJsonFiles(logsDir).sort()
  const observed = new Map<number, ObservedCard>()
  const gvCount = new Map<string, number>()
  let games = 0
  let points = 0
  let playCardCandidates = 0
  let actionErrors = 0
  let parseErrors = 0
  let skippedFiles = 0
  let unmappedTargets = 0

  for (const file of files) {
    let raw: { gv?: string; log?: unknown[] }
    try {
      raw = JSON.parse(readFileSync(file, "utf-8")) as { gv?: string; log?: unknown[] }
    } catch {
      parseErrors++
      continue
    }
    if (!Array.isArray(raw.log)) {
      skippedFiles++
      continue
    }
    const gv = typeof raw.gv === "string" ? raw.gv : "unlabeled"
    gvCount.set(gv, (gvCount.get(gv) ?? 0) + 1)
    if (gv !== version) continue
    let entries: GameStateLogEntry[]
    try {
      entries = deserializeGameStateLog(data, raw as Parameters<typeof deserializeGameStateLog>[1])
    } catch {
      parseErrors++
      continue
    }
    const resumePoints = entries.filter((e) => e.canResume && e.state.phase === "action")
    const chosen = pointsPerGame > 0 ? resumePoints.slice(0, pointsPerGame) : resumePoints
    if (chosen.length === 0) continue
    games++
    for (const entry of chosen) {
      const state = entry.state as GameState
      const defIdOfEntity = entityDefIdMap(state)
      let actions: ActionInfoWithModification[]
      try {
        actions = await legalActions(state)
      } catch {
        actionErrors++
        continue
      }
      points++
      for (const action of actions) {
        const actionType = (action as unknown as { type?: string }).type
        if (actionType !== "playCard") continue
        const skillRef = (action as unknown as {
          skill?: { caller?: { definition?: { id?: number } } }
        }).skill
        const defId = Number(skillRef?.caller?.definition?.id)
        if (!Number.isFinite(defId)) continue
        playCardCandidates++
        const refs = targetRefsOf(action)
        const record = observed.get(defId) ?? {
          defId,
          points: 0,
          candidates: 0,
          withTargets: 0,
          emptyTargets: 0,
          withTargetsSupportFull: 0,
          withTargetsSupportNotFull: 0,
          targetSets: new Map<string, number>(),
          targetDefIds: new Set<number>(),
          targetKinds: new Set<string>(),
        }
        record.candidates++
        // target 的实体编号经暂停点状态映射回定义编号；映射不到的（理论上不存在）
        // 退回候选自带的 definition.id，并单独计数。
        const defIds = [
          ...new Set(
            refs.map((ref) => {
              const mapped = defIdOfEntity.get(ref.entityId)
              if (mapped === undefined) unmappedTargets++
              return mapped ?? ref.defId
            }),
          ),
        ].sort((a, b) => a - b)
        if (refs.length > 0) {
          record.withTargets++
          // 支持牌的 target 只应在支援区满时出现（core/src/game.ts 的 playCard 分支）。
          const supportCount = state.players[state.currentTurn].supports.length
          if (supportCount === state.config.maxSupportsCount) record.withTargetsSupportFull++
          else record.withTargetsSupportNotFull++
          record.targetSets.set(defIds.join(","), (record.targetSets.get(defIds.join(",")) ?? 0) + 1)
          for (const defIdOfTarget of defIds) record.targetDefIds.add(defIdOfTarget)
          for (const ref of refs) record.targetKinds.add(ref.kind)
        } else {
          record.emptyTargets++
          record.targetSets.set("", (record.targetSets.get("") ?? 0) + 1)
        }
        observed.set(defId, record)
      }
    }
  }

  const verdicts: VerdictRow[] = []
  for (const record of [...observed.values()].sort((a, b) => a.defId - b.defId)) {
    const card = staticCards.get(record.defId)
    const kinds = [...record.targetKinds]
    let verdict: VerdictKind = "equal"
    if (card === undefined) {
      verdict = "static-absent"
    } else if (card.targetClass === "no-per-target") {
      if (record.withTargets > 0) verdict = "static-none-observed-some"
    } else if (record.withTargets === 0) {
      verdict = "static-some-observed-none"
    } else if (CHARACTER_CLASSES.has(card.targetClass)) {
      if (kinds.some((k) => k !== "character")) verdict = "static-kind-mismatch"
    } else if (card.targetClass === "specified-query") {
      if (kinds.every((k) => k === "character")) verdict = "static-kind-mismatch"
    }
    verdicts.push({
      defId: record.defId,
      name: card?.name ?? "",
      entityType: card?.entityType ?? "",
      targetClass: card?.targetClass ?? "absent",
      queries: card?.queries ?? [],
      candidates: record.candidates,
      withTargets: record.withTargets,
      emptyTargets: record.emptyTargets,
      withTargetsSupportFull: record.withTargetsSupportFull,
      withTargetsSupportNotFull: record.withTargetsSupportNotFull,
      targetDefIds: [...record.targetDefIds].sort((a, b) => a - b),
      targetKinds: kinds.sort(),
      distinctTargetSets: [...record.targetSets.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([set, count]) => ({ targets: set === "" ? [] : set.split(",").map(Number), count })),
      boardDependent: record.withTargets > 0 && record.emptyTargets > 0,
      verdict,
    })
  }

  const observedIds = new Set(verdicts.map((v) => v.defId))
  const staticOnly = staticVersion.cards
    .filter((c) => !observedIds.has(c.defId) && c.entityType !== "character")
    .map((c) => ({ defId: c.defId, name: c.name, targetClass: c.targetClass }))
  const unequal = verdicts.filter((v) => v.verdict !== "equal")
  const boardDependent = verdicts.filter((v) => v.boardDependent)

  const summary = {
    version,
    logFiles: files.length,
    games,
    decisionPoints: points,
    playCardCandidates,
    actionErrors,
    parseErrors,
    unmappedTargets,
    skippedFiles,
    gvCount: Object.fromEntries([...gvCount.entries()].sort()),
    observedCards: verdicts.length,
    equal: verdicts.filter((v) => v.verdict === "equal").length,
    unequal: unequal.length,
    boardDependent: boardDependent.length,
    staticOnly: staticOnly.length,
    staticOnlyTargetSource: staticOnly.filter((c) => c.targetClass !== "no-per-target").length,
    staticCards: staticVersion.cards.length,
    staticTargetSourceCards: staticVersion.cards.filter(
      (c) => c.targetClass !== "no-per-target" && c.entityType !== "character",
    ).length,
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(
    outPath,
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        summary,
        staticSource: staticPath,
        logsDir,
        verdicts,
        unequal,
        boardDependent,
        staticOnly,
      },
      null,
      2,
    )}\n`,
    "utf-8",
  )

  console.log(
    `${version}: 日志 ${summary.logFiles} 份、局 ${summary.games}、暂停点 ${summary.decisionPoints}、` +
      `playCard 候选 ${summary.playCardCandidates}、legalActions 失败 ${summary.actionErrors}`,
  )
  console.log(
    `观察到 ${summary.observedCards} 张牌：相等 ${summary.equal}、不等 ${summary.unequal}、` +
      `目标随场面变化 ${summary.boardDependent}；静态手牌未出现 ${summary.staticOnly}` +
    `（其中有目标来源 ${summary.staticOnlyTargetSource}）`,
  )
  for (const row of unequal) {
    console.log(
      `  不等 ${row.defId} ${row.name} [${row.targetClass}] ${row.verdict} ` +
        `cand=${row.candidates} with=${row.withTargets} empty=${row.emptyTargets} ` +
        `fullSupport=${row.withTargetsSupportFull}/${row.withTargets} ` +
        `kinds=${JSON.stringify(row.targetKinds)} defIds=${JSON.stringify(row.targetDefIds)}`,
    )
  }
  for (const row of boardDependent.slice(0, 20)) {
    console.log(
      `  随场面变化 ${row.defId} ${row.name} [${row.targetClass}] cand=${row.candidates} ` +
        `with=${row.withTargets} empty=${row.emptyTargets} sets=${JSON.stringify(row.distinctTargetSets.slice(0, 6))}`,
    )
  }
  console.log(`写入 ${outPath}`)
}

await main()
