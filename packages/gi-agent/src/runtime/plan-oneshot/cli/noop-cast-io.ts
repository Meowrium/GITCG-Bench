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
 * noop-cast 的 run 目录读取层（与 noop-cast.ts 的纯计算分离，便于单测）。
 *
 * 读入（**只读**，不写任何文件）——`plan:batch` 的一局 = `game-NNNN/`：
 * - `plan_trace.json`（`--side 0`）/ `plan_trace.side1.json`（`--side 1`）：决策序列
 *   （文件名与 game-* 枚举口径**复用 cli/chain-stats-io.ts** 的 `traceFileNameOf` / `listGameDirs`）；
 * - `game_state_log.json`：状态快照序列（`deserializeGameStateLog` + `exposeState(side, …)`）。
 *
 * **视角铁律（P1-3 验收点）**：`--side` 只选**哪份归档计划**的 trace 文件，**不覆盖视角**；
 * 逐局视角恒取该局 trace 头部的 `side`（`plan.side`）——双向配对/镜像协议下同一份 trace 的
 * `side` 逐局在 0/1 之间摆动（实测 `d1-mon-t0-d7-a`：`plan_trace.json` 的 16 局里 7 局
 * `side=1`）。`ndne2.ts` 早期版本固定 `side=0` ⇒ 这 7 局全按对手视角记账、丢掉一半样本。
 * trace 缺 `side` 或值非法 ⇒ 回落 `--side` 并记 warning（`perspective: "fallback"`）。
 *
 * 对齐口径（与 `output/.../tools/ndne2.ts` 同源、P1-3 提升进 src）：
 * 1. 对每个快照重算玩家视角签名 `planStateSignature(exposeState(side, state))`，取
 *    `sigHashOf` 建 hash → 下标队列（与 sig-backfill.ts / eval-game.ts 同一基准）；
 * 2. trace 的 **action** 条目按 `sigHash`（lean）或 `stateSignature`（full，就地取哈希）
 *    在队列里 FIFO 消费同哈希快照（同哈希重复暂停点按序取，不重复用同一快照）；
 * 3. before = 该快照，after = `min(下标 + window, 末下标)`（window 1 = 单步口径；
 *    3 = `ndne3.ts` 的三步复核窗口，用于复核"单步 vs 三步无差"）；
 * 4. 对不上的条目**剔除并计数**（不是零收益）——缺签名、无同哈希快照、或在末快照上
 *    无 after，都按局记 warning。
 */

import { readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { CURRENT_VERSION, deserializeGameStateLog, exposeState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { planStateSignature } from "../fields.js"
import { sigHashOf, type PlanTraceEntry, type PlanTraceFile } from "../trace.js"
import { formatRuleKey } from "../rule-key.js"
import { noopCastDeltasOf, type NoopCastActionRow, type NoopCastSide } from "../noop-cast.js"
import { perspectiveSideOf } from "../perspective.js"
import { listGameDirs, traceFileNameOf } from "./chain-stats-io.js"

/**
 * 单局读取结果（rows = 该局全部已对齐的 **action** 条目，**含**非 useSkill——本层不做动作类别预筛；
 * 判据侧 `classifyNoopCastAction` 再分流：`useSkill` → 零收益口径，`elementalTuning` / `switchActive`
 * → tempo/info 单列（L1-7），其余动作忽略）。
 */
export interface NoopCastGameInput {
  game: string
  /** 该局实际采用的执舵侧（= trace.side；缺省回落 `--side`） */
  side: NoopCastSide
  rows: NoopCastActionRow[]
  /** 该局 action 条目里未能对齐到状态快照的条数（剔除、不是零收益） */
  unmatched: number
  /** trace 条目总数（含非 action；诊断用） */
  entries: number
}

export interface NoopCastRunInput {
  runDir: string
  /** 分析侧：选哪份归档计划的 trace 文件（`--side`；**不覆盖逐局视角**） */
  side: NoopCastSide
  /** 视角来源：`per-trace` = 每局 trace.side（正常）；`fallback` = trace 缺 side，用 `--side` */
  perspective: "per-trace" | "fallback"
  /** `trace.side !== side` 的局数（双向配对/镜像协议下正常） */
  mirroredGames: number
  window: 1 | 3
  /** 成功读取的局（读不出 trace / state log 的局只进 warnings） */
  games: NoopCastGameInput[]
  warnings: string[]
}

export interface NoopCastRunOptions {
  /** 判据窗口步数：1 = 单步（缺省口径），3 = 三步复核窗口 */
  window?: 1 | 3
}

// ── 纯对齐（无 IO，可单测）─────────────────────────────────────────────

/** 对齐只需要 trace 条目的这三个字段（lean = sigHash 指针 / full = 内嵌签名） */
export interface NoopCastAlignEntry {
  method: string
  sigHash?: string
  stateSignature?: string
}

/** 一条 action 条目对齐到的快照下标 */
export interface NoopCastAlignedAction {
  /** trace.entries 的下标（保序） */
  entryIndex: number
  /** state log 快照下标（before） */
  beforeIndex: number
  /** 判据 after 快照下标（window 步，末快照钳制） */
  afterIndex: number
}

export interface NoopCastAlignment {
  aligned: NoopCastAlignedAction[]
  /** action 条目里无法对齐的条数 */
  unmatched: number
}

/**
 * 纯函数：trace 条目 × 快照哈希序列 × 窗口 → 对齐下标表。
 * 同哈希快照按 FIFO 消费（与 `ndne2.ts` / sig-backfill.ts 同语义）；
 * 非 action 条目跳过（不计数）。
 */
export function alignNoopCastActions(
  entries: readonly NoopCastAlignEntry[],
  viewHashes: readonly string[],
  window: 1 | 3,
): NoopCastAlignment {
  const queues = new Map<string, number[]>()
  viewHashes.forEach((hash, index) => {
    const q = queues.get(hash)
    if (q === undefined) queues.set(hash, [index])
    else q.push(index)
  })
  const aligned: NoopCastAlignedAction[] = []
  let unmatched = 0
  entries.forEach((entry, entryIndex) => {
    if (entry.method !== "action") return
    const hash = entry.sigHash !== undefined && entry.sigHash !== ""
      ? entry.sigHash
      : entry.stateSignature !== undefined && entry.stateSignature !== ""
        ? sigHashOf(entry.stateSignature)
        : undefined
    if (hash === undefined) {
      unmatched++
      return
    }
    const index = queues.get(hash)?.shift()
    if (index === undefined) {
      unmatched++
      return
    }
    const afterIndex = Math.min(index + window, viewHashes.length - 1)
    if (afterIndex <= index) {
      unmatched++
      return
    }
    aligned.push({ entryIndex, beforeIndex: index, afterIndex })
  })
  return { aligned, unmatched }
}

// ── run 目录读取 ──────────────────────────────────────────────────────

async function readJson(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return null
  }
}

/** 规则归因键（与 cli/chain-stats-io.ts 的 entryToChainCounts 同口径，拼键单一来源 = rule-key.ts） */
function ruleLabelOf(entry: PlanTraceEntry): string {
  if (entry.matchedRule !== null && entry.matchedRule !== undefined) {
    return formatRuleKey({
      scope: entry.matchedRule.scope,
      priority: entry.matchedRule.priority,
      phaseId: entry.phaseId,
      layer: entry.matchedRule.layer,
      layerLabel: entry.matchedRule.layerLabel,
      intentId: entry.matchedRule.intentId,
    })
  }
  if (entry.fallbackUsed) return `<fallback:${entry.fallbackPolicy ?? "?"}>`
  return "<opening>"
}

/**
 * 纯函数：逐局视角取哪个 side（**判据收敛在 `../perspective.js`**，此处只重导出，
 * 供本模块与既有消费侧沿用）。
 * 优先 trace 头部的 `side`（`plan.side` = 该局执舵侧；0/1 之外（缺字段 / 旧产物）→ 回落
 * 文件侧参数）。`ndne2.ts` 的固定 `side=0` bug 即绕过了这一步。
 */
export { perspectiveSideOf }

/** 单局：trace + state log → 动作行（读不出/解析不了的局返回 null，由调用侧记 warning） */
async function loadGame(
  runDir: string,
  game: string,
  fileSide: NoopCastSide,
  window: 1 | 3,
): Promise<{ input: NoopCastGameInput; warnings: string[]; mirrored: boolean; fallback: boolean } | null> {
  const warnings: string[] = []
  const dir = join(runDir, game)
  const traceName = traceFileNameOf(fileSide)
  const trace = await readJson(join(dir, traceName)) as PlanTraceFile | null
  if (trace === null || !Array.isArray(trace.entries)) {
    warnings.push(`${game}/${traceName} 缺失或不可解析：该局跳过`)
    return null
  }
  const fallback = trace.side !== 0 && trace.side !== 1
  if (fallback) {
    warnings.push(`${game}/${traceName} 的 trace.side=${String(trace.side)} 缺失或非法：视角回落 --side ${fileSide}（旧产物？）`)
  }
  const side = perspectiveSideOf(trace.side, fileSide)
  const mirrored = side !== fileSide
  const raw = await readJson(join(dir, "game_state_log.json")) as { gv?: string } | null
  if (raw === null) {
    warnings.push(`${game}/game_state_log.json 缺失或不可解析：该局跳过（无法取前后状态差分）`)
    return null
  }
  let views: ReturnType<typeof exposedViews>[number][] | null = null
  try {
    const stateLog = deserializeGameStateLog(
      getData((raw.gv ?? CURRENT_VERSION) as Parameters<typeof getData>[0]),
      raw as Parameters<typeof deserializeGameStateLog>[1],
    )
    views = exposedViews(stateLog, side)
  } catch (e) {
    warnings.push(`${game}/game_state_log.json 反序列化失败（${e instanceof Error ? e.message : String(e)}）：该局跳过`)
    return null
  }
  if (views.length === 0) {
    warnings.push(`${game}/game_state_log.json 无状态快照：该局跳过`)
    return null
  }
  const hashes = views.map((v) => sigHashOf(planStateSignature(v)))
  const alignment = alignNoopCastActions(trace.entries, hashes, window)
  if (alignment.unmatched > 0) {
    warnings.push(`${game}：${alignment.unmatched} 个 action 条目未对齐到状态快照（已剔除，不计入零收益分母）`)
  }
  const rows: NoopCastActionRow[] = alignment.aligned.map(({ entryIndex, beforeIndex, afterIndex }) => {
    const entry = trace.entries[entryIndex]
    return {
      game,
      side,
      seq: entry.seq,
      round: entry.round,
      rule: ruleLabelOf(entry),
      actionCase: entry.chosen?.actionCase ?? "?",
      skillDefId: entry.chosen?.skillDefId ?? null,
      cardDefId: entry.chosen?.cardDefId ?? null,
      ...noopCastDeltasOf(views[beforeIndex], views[afterIndex], side),
    }
  })
  return {
    input: { game, side, rows, unmatched: alignment.unmatched, entries: trace.entries.length },
    warnings,
    mirrored,
    fallback,
  }
}

/** `exposeState` 结果的玩家视角序列（判据只需要结构子集，见 noop-cast.ts） */
function exposedViews(stateLog: ReturnType<typeof deserializeGameStateLog>, side: NoopCastSide) {
  return stateLog.map((e) => exposeState(side, e.state))
}

/**
 * 读 run 目录 → 判据输入（**只读**）。非法 runDir（目录不存在/无 game-* 子目录）抛错；
 * 单局级别的读取失败按局跳过并记 warning（不静默当作零样本）。
 */
export async function loadNoopCastRun(
  runDirArg: string,
  side: NoopCastSide,
  opts?: NoopCastRunOptions,
): Promise<NoopCastRunInput> {
  const runDir = resolve(runDirArg)
  const window: 1 | 3 = opts?.window ?? 1
  const warnings: string[] = []
  let gameNames: string[]
  try {
    gameNames = await listGameDirs(runDir)
  } catch {
    throw new Error(`run 目录不可读（不是 plan:batch 产物？）: ${runDir}`)
  }
  if (gameNames.length === 0) {
    const names = await readdir(runDir).catch(() => [] as string[])
    if (names.length === 0) throw new Error(`run 目录不存在或为空（不是 plan:batch 产物？）: ${runDir}`)
    warnings.push("run 目录无 game-* 子目录：零收益判据无样本（casts=0，零收益率 = n/a）")
  }
  const games: NoopCastGameInput[] = []
  let fallbackGames = 0
  let mirroredGames = 0
  for (const game of gameNames) {
    const loaded = await loadGame(runDir, game, side, window)
    if (loaded === null) continue
    warnings.push(...loaded.warnings)
    if (loaded.fallback) fallbackGames++
    if (loaded.mirrored) mirroredGames++
    games.push(loaded.input)
  }
  if (mirroredGames > 0) {
    warnings.push(`${mirroredGames}/${games.length} 局的 trace.side 与 --side ${side} 不同（双向配对/镜像协议）：视角按每局 trace.side 取，不按 --side（固定 side=0 会丢这半样本）`)
  }
  return {
    runDir,
    side,
    perspective: fallbackGames > 0 ? "fallback" : "per-trace",
    mirroredGames,
    window,
    games,
    warnings,
  }
}
