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
 * tournament-evidence — own-generations 证据适配器（impl-spec-1 §5）。
 *
 * 输入：battles 下 X@(r-1) 持 di 参与的全部 cell 目录（plan 侧与 opponent 侧双向，
 * 含跨模型批与链批）+ X 的当代（r-1）portfolio manifest。
 * 输出：plan:reflect --run-dir 可读的证据组目录（每组 = 对手 deck × opponentRound，
 * 目录名 vs-<dj>-r<opponentRound>；组 label = basename）。相邻代保留但不混池。
 *
 * 与 run-plan-reflect 组装载契约逐字段兼容（run-plan-reflect.ts:335-407 +
 * reflect-portfolio.ts readPortfolioRunArchive/assertPortfolioGroupIds）：
 *   plan.side0.json      = X 当代 portfolio 的 general 计划（--side 0 读）
 *   portfolio.side0.json = manifest + 解析后 planId 清单 + 本组 routing（portfolioId
 *                          断言：与 reflect --portfolio 的 manifest 重算值一致）
 *   summary.json         = X 视角汇总——X 为 plan 侧的批取 summary.json，X 为
 *                          opponent 侧的批取 summary.side1.json（两者本就是各侧
 *                          口径，无需反转），多批按局数加权合并；gameVersion 恒写
 *                          环境版本（reflect checkRunDirVersions 断言消费）
 *   game-<seed>/plan_trace.json = X 视角 trace——opponent 侧批由 plan_trace.side1.json
 *                          翻转而来，deckCodes 由角色序（batch-runner.ts:430 恒
 *                          [主计划牌, 对手牌]）规范化为位置序（与 side0 trace 的
 *                          batch-runner.ts:391 约定一致），保证
 *                          resolveGroupSingleLabel 对两种来源都路由正确
 *   game-<seed>/game_state_log.json = 源局有则拷（battle 侧抽样后幸存的局）
 *
 * 断言（fail-fast）：manifest 经 loadPortfolioWithValidation；贡献批 summary 的
 * gameVersion 必须等于环境版本；同组对手代次一致；组装后 portfolioId/planId 复核。
 * 幂等：组目录存在且校验通过 + 来源指纹一致则跳过（原样复制走三级 fallback：
 * symlink → hardlink → copyFile——Windows 无符号链接特权时自动落硬链接，跨卷再落拷贝）。
 */

import { readdir, readFile, writeFile, mkdir, mkdtemp, rm, symlink, link, copyFile, access, stat, lstat } from "node:fs/promises"
import { basename, dirname, join, relative, resolve } from "node:path"
import type { Version } from "@gi-tcg/core"
import type { PlanBatchSummary } from "../../src/runtime/plan-oneshot/batch-runner.js"
import type { PlanTraceSeedPoolTag } from "../../src/runtime/plan-oneshot/trace.js"
import { parseRuleKey } from "../../src/runtime/plan-oneshot/rule-key.js"
import {
  loadPortfolioWithValidation,
  routeSingle,
  type ResolvedPortfolio,
} from "../../src/runtime/plan-oneshot/portfolio.js"
import { parsePairDir, parseCellDir, parsePlayerId } from "./tournament-config.js"

export interface EvidenceGroupResult {
  /** 组目录（abs）——reflect --run-dir 的一个条目 */
  dir: string
  /** 对手 deck 索引（dj） */
  opponentDeckIndex: number
  /** 对手代次；同一对手卡组的不同代次永不混池 */
  opponentRound: number
  gameCount: number
  /** true = 已存在且校验通过，本次跳过重建 */
  skipped: boolean
}

export interface EvidenceBuildResult {
  groups: EvidenceGroupResult[]
  totalGames: number
}

export interface BuildEvidenceOptions {
  /** outRoot（abs） */
  outRoot: string
  envLabel: string
  /** 环境版本（贡献批 summary.gameVersion 断言 + 产物 gameVersion 字段） */
  gameVersion: Version
  /** 环境 decks 分享码数组（索引 = di/dj；routing 解析用） */
  deckCodes: string[]
  /** 本方模型 X */
  model: string
  /** 本方 deck 索引 di */
  holdIndex: number
  /** 目标代数 r：证据取自 r-1 轮 X@(r-1) 参与的全部对局 */
  round: number
  /** X 当代（r-1）portfolio manifest（abs） */
  manifestPath: string
  /**
   * 可选；组内局数上限（按批抽样，默认 0 = 全量）。多对手 / 高局数时用它换取对手宽度：
   * 按各批实际局数做确定性 stride 抽样（按 holdIndex 旋转起点），summary 与 trace 仍逐局一致。
   * 批不可拆分；若最小一批已超 cap，为保留该组允许只取这一批。
   */
  maxGamesPerGroup?: number
  /** Preserve summary-only games when calculating full-batch reflection statistics. */
  reflectStats?: boolean
  /** P0: only inspect pairs available before the target generation. Omitted = legacy collection. */
  excludeFutureOpponents?: boolean
  /** Scheduled, completed source directories authorized by the tournament for this generation. */
  allowedBatchDirs?: ReadonlySet<string>
  /** P2 only: sizes and original slot allocations from the frozen scheduler, never inferred from files. */
  scheduledBatchGames?: ReadonlyMap<string,number>
  scheduledBatchSeeds?: ReadonlyMap<string,readonly number[]>
  maxGroups?: number
  groupSelectMode?: "legacy" | "deck_dedup_rotate"
  /** P1 uses independent, regular copies of authorized own-side traces; never copy state logs. */
  regularTraceFiles?: boolean
  /**
   * 可选；seed-pools 启用时的证据种子白名单（E_r 的显式 raw seed）。给出后逐局核对
   * `perGame.seed` 必须属于该集合；不符即 fail-fast（证据必须来自当轮证据池）。
   */
  expectedSeeds?: readonly number[]
  /**
   * 可选；证据组 summary 的池标签（E_r）。给出后组 summary 与逐局行标 `evidence`，
   * 即使来源批当时是 V_{r-1}（V 转 E 后不得仍称 rating/heldout）。
   */
  expectedSeedPool?: PlanTraceSeedPoolTag
}

// ── 收集期结构 ───────────────────────────────────────────────────────────

/** PlanBatchSummary + 收集期标注（X 视角 trace 文件名；__xSide 不落盘） */
export type XBatchSummary = PlanBatchSummary & { __xSide: "plan_trace.json" | "plan_trace.side1.json" }

interface XViewBatch {
  /** 批目录（abs） */
  dir: string
  /** 相对 outRoot（指纹与逐局映射用） */
  relDir: string
  summary: XBatchSummary
  /** 对手 deck 索引（dj） */
  opponentDeckIndex: number
  opponentModel: string
  opponentRound: number
}

interface XViewGame {
  seed: number
  /** evidence 局目录名（组内按 seed 唯一） */
  evidenceGameDir: string
  /** 源 trace 文件名（plan 侧批 = plan_trace.json；opponent 侧批 = plan_trace.side1.json） */
  sourceTraceName: "plan_trace.json" | "plan_trace.side1.json"
  sourceBatchDir: string
  sourceGameDir: string
  /** 是否需要 deckCodes 位置序规范化（opponent 侧批翻转时） */
  needsDeckCodeNormalization: boolean
  /** 源批相对路径；与 sourceGameDir 共同构成无碰撞映射键 */
  sourceRelDir: string
  perGame: PlanBatchSummary["perGame"][number]
}

export const EVIDENCE_SCHEMA_VERSION = 3

export interface EvidenceKeyStyles {
  /** 来源批只含已层化键（或没有规则键）的局数 */
  prefixedGames: number
  /** 来源批含至少一个无前缀键的局数；可解析者仍会按 planId 归层 */
  legacyGames: number
}

interface EvidenceFingerprint {
  schemaVersion: number
  portfolioId: string
  generalPlanId: string
  opponentDeckIndex: number
  opponentRound: number
  /** 贡献批（相对 outRoot）+ 对手身份与局数；来源变化 → 重建 */
  sources: Array<{ relDir: string; opponentModel: string; opponentRound: number; games: number }>
  totalGames: number
  /** Stats-only builds can retain summary rows whose trace was not archived. */
  missingTraceDirs?: string[]
  /** seed-pools 证据池标签（仅启用池时落键；池变化 → 重建） */
  seedPool?: PlanTraceSeedPoolTag
}

// ── 主入口 ───────────────────────────────────────────────────────────────

/** 把一个批的 perGame 追加为 X 视角证据局。输入批已按 relDir 排序，局再按 seed/gameDir 排序，后缀因此确定。 */
function pushGamesOfBatch(list: XViewGame[], batch: XViewBatch): void {
  const ordered = [...batch.summary.perGame].sort((a, b) => a.seed - b.seed || a.gameDir.localeCompare(b.gameDir))
  for (const g of ordered) {
    const duplicateIndex = list.filter((x) => x.seed === g.seed).length
    list.push({
      seed: g.seed,
      evidenceGameDir: duplicateIndex === 0 ? `game-${g.seed}` : `game-${g.seed}-${duplicateIndex + 1}`,
      sourceTraceName: batch.summary.__xSide,
      sourceBatchDir: batch.dir,
      sourceGameDir: g.gameDir,
      needsDeckCodeNormalization: batch.summary.__xSide === "plan_trace.side1.json",
      sourceRelDir: batch.relDir,
      perGame: g,
    })
  }
}

function evidenceGameRenameKey(relDir: string, gameDir: string): string {
  return JSON.stringify([relDir, gameDir])
}

/**
 * 组内局数上限的批选择：按实际批大小累计，不假定所有批同大小；确定性 stride + holdIndex 旋转。
 * 批仍是 summary/trace 的最小一致单位，因此单批超过 cap 时保留最小的一批（cap 的一批下限）。
 */
export function selectGroupBatches<T extends { relDir: string }>(
  sources: readonly T[],
  maxGamesPerGroup: number,
  batchGamesOf: (s: T) => number,
  holdIndex: number,
): T[] {
  const ordered = [...sources].sort((a, b) => a.relDir.localeCompare(b.relDir))
  if (maxGamesPerGroup <= 0 || ordered.length === 0) return ordered
  const counts = ordered.map((s) => Math.max(1, batchGamesOf(s)))
  const total = counts.reduce((sum, n) => sum + n, 0)
  if (total <= maxGamesPerGroup) return ordered

  const minBatch = Math.min(...counts)
  const targetCount = Math.min(ordered.length, Math.max(1, Math.floor(maxGamesPerGroup / minBatch)))
  const stride = ordered.length / targetCount
  const start = holdIndex % ordered.length
  const candidates: number[] = []
  const seen = new Set<number>()
  for (let k = 0; k < targetCount; k++) {
    let idx = (start + Math.floor(k * stride)) % ordered.length
    while (seen.has(idx)) idx = (idx + 1) % ordered.length
    seen.add(idx)
    candidates.push(idx)
  }
  // 初轮 stride 保持组间覆盖；随后按旋转后的确定顺序尝试填满不等批大小留下的余量。
  for (let k = 0; k < ordered.length; k++) {
    const idx = (start + k) % ordered.length
    if (!seen.has(idx)) candidates.push(idx)
  }

  const picked: T[] = []
  let games = 0
  for (const idx of candidates) {
    if (games + counts[idx]! > maxGamesPerGroup) continue
    picked.push(ordered[idx]!)
    games += counts[idx]!
  }
  if (picked.length === 0) {
    let smallest = 0
    for (let i = 1; i < ordered.length; i++) {
      if (counts[i]! < counts[smallest]!) smallest = i
    }
    picked.push(ordered[smallest]!)
  }
  return picked
}

/** Select whole groups after group assembly. The legacy input order is significant. */
export function selectEvidenceGroups<T extends Pick<EvidenceGroupResult, "opponentDeckIndex" | "opponentRound">>(
  groups: readonly T[],
  { mode = "legacy", maxGroups = 0, holdIndex, generation }: {
    mode?: "legacy" | "deck_dedup_rotate"
    maxGroups?: number
    holdIndex: number
    generation: number
  },
): T[] {
  if (groups.length === 0 || maxGroups === 0) return [...groups]
  if (mode === "legacy") {
    if (groups.length <= maxGroups) return [...groups]
    return Array.from({ length: maxGroups }, (_, k) => groups[(holdIndex + k) % groups.length]!)
  }
  const ordered = [...groups].sort((a, b) => b.opponentRound - a.opponentRound || a.opponentDeckIndex - b.opponentDeckIndex)
  const latest = new Map<number, T>()
  const older: T[] = []
  for (const group of ordered) {
    if (latest.has(group.opponentDeckIndex)) older.push(group)
    else latest.set(group.opponentDeckIndex, group)
  }
  const reps = [...latest.values()].sort((a, b) => a.opponentDeckIndex - b.opponentDeckIndex)
  const start = (holdIndex + generation) % reps.length
  return [...reps.slice(start), ...reps.slice(0, start), ...older].slice(0, maxGroups)
}

export function evidenceGroupDirName(opponentDeckIndex: number, opponentRound: number): string {
  return `vs-${opponentDeckIndex}-r${opponentRound}`
}

function evidenceGroupKey(opponentDeckIndex: number, opponentRound: number): string {
  return `${opponentDeckIndex}:${opponentRound}`
}

/** 编排应直接传不可变 manifest；兼容传当前指针的其他调用方，优先解析同代快照。 */
export async function resolveEvidenceManifestPath(manifestPath: string, round: number): Promise<string> {
  if (basename(manifestPath) !== "portfolio.json") return manifestPath
  const immutable = join(dirname(manifestPath), `portfolio.r${round - 1}.json`)
  return (await exists(immutable)) ? immutable : manifestPath
}

export async function buildEvidenceGroups(opts: BuildEvidenceOptions): Promise<EvidenceBuildResult> {
  const { outRoot, envLabel, gameVersion, deckCodes, model, holdIndex, round } = opts
  const prevRound = round - 1
  if (prevRound < 0) throw new Error(`evidence：round 必须 ≥1（实为 ${round}；r0 无证据对局）`)

  // manifest 装载 + G8 校验（fail-fast 抛错由调用方处理）
  const manifestPath = await resolveEvidenceManifestPath(opts.manifestPath, round)
  const { portfolio: loaded, warnings } = await loadPortfolioWithValidation(manifestPath)
  for (const w of warnings) console.warn(`[evidence][portfolio warn] ${w}`)

  // 扫描 battles：收集 X@(r-1) 持 di 参与的全部批（双向）
  if (opts.regularTraceFiles && (!opts.allowedBatchDirs || !opts.excludeFutureOpponents || gameVersion !== "v4.0.0")) {
    throw new Error("P1 trace collection requires authorized, generation-limited V4 batches")
  }
  // P2 uses the selected descriptors directly: no readdir/stat/summary read for
  // a group (or a whole batch within a group) that will not enter the manifest.
  const scheduled = opts.scheduledBatchGames !== undefined
  const batches = scheduled ? await collectScheduledReplayBatches(opts) : await collectXBatches(opts)
  if (opts.regularTraceFiles) {
    const ids = new Set([loaded.general.planId, ...loaded.singles.map(s => s.planId)])
    for (const {summary} of batches) {
      if (!ids.has(summary.planId)) throw new Error("P1 source summary does not belong to the parent portfolio")
      for (const row of summary.perGame) {
        if (!/^game-\d+(?:-\d+)?$/.test(row.gameDir) || !Number.isSafeInteger(row.seed) || (row.planSide !== 0 && row.planSide !== 1)) throw new Error("Invalid P1 source game identity")
      }
    }
  }
  if (batches.length === 0) {
    return { groups: [], totalGames: 0 }
  }

  // 对手 deck × opponentRound 分组；相邻代保留，但绝不混进同一统计池。
  // 局目录名按 seed 生成，同 seed 用确定性的来源顺序加后缀。
  const groupGames = new Map<string, XViewGame[]>()
  const groupSources = new Map<string, XViewBatch[]>()
  for (const batch of batches) {
    const key = evidenceGroupKey(batch.opponentDeckIndex, batch.opponentRound)
    const list = groupGames.get(key) ?? []
    if (!groupGames.has(key)) groupGames.set(key, list)
    pushGamesOfBatch(list, batch)
    const sourceList = groupSources.get(key) ?? []
    sourceList.push(batch)
    groupSources.set(key, sourceList)
  }

  // 组内局数上限（可选）：按批做确定性 stride 抽样，换取更多对手组而总局数不膨胀。
  // 批是 summary/trace 的最小一致单位；截断到批粒度保证 merge 后的统计与逐局文件一致。
  const maxGamesPerGroup = opts.maxGamesPerGroup ?? 0
  if (!scheduled && maxGamesPerGroup > 0) {
    for (const [, sources] of groupSources) {
      const picked = selectGroupBatches(
        sources,
        maxGamesPerGroup,
        (s) => s.summary.perGame.length,
        holdIndex,
      )
      if (picked.length === sources.length) continue
      const list: XViewGame[] = []
      for (const batch of picked) pushGamesOfBatch(list, batch)
      const key = evidenceGroupKey(sources[0]!.opponentDeckIndex, sources[0]!.opponentRound)
      groupGames.set(key, list)
      groupSources.set(key, picked.sort((a, b) => a.relDir.localeCompare(b.relDir)))
    }
  }

  // Keep the old per-batch gameDir renaming order above, but aggregate sources in
  // canonical relDir order as in the original post-cap merge.
  if (scheduled) for (const sources of groupSources.values()) sources.sort((a,b)=>a.relDir.localeCompare(b.relDir))

  // seed-pools 启用时的证据白名单：逐局核对 seed 属于 E_r 的显式清单（不给 = 旧路径）。
  if (opts.expectedSeeds !== undefined) {
    const expected = new Set(opts.expectedSeeds)
    for (const [key, games] of groupGames) {
      for (const game of games) {
        if (!expected.has(game.seed)) {
          throw new Error(
            `evidence：${key} 的 game seed ${game.seed} 不在当轮证据池 ${opts.expectedSeedPool?.poolId ?? "E"} 的显式清单中；`
              + "证据对局必须来自 E_r（V 转 E 的同一批 raw seed），禁止混入其它代/其它池的种子",
          )
        }
      }
    }
  }

  // 逐组组装
  // The official opt-in run gets a separate immutable cache. A stale or
  // partial group must not be removed from an existing experiment on retry.
  const cacheRoot = join(outRoot, opts.regularTraceFiles ? "reflect-public-evidence" : opts.allowedBatchDirs ? "reflect-evidence" : "evidence", model, envLabel, String(holdIndex), `r${round}`)
  // Enforce a fresh, non-reused public view even after an interrupted read.
  // The independent per-unit generation journal still owns model dispatch.
  let evidenceRoot = cacheRoot
  if (opts.regularTraceFiles) {
    await mkdir(cacheRoot, {recursive:true})
    evidenceRoot = await mkdtemp(join(cacheRoot, "view-"))
  }
  const groups: EvidenceGroupResult[] = []
  let totalGames = 0
  // Scheduled batches arrive in the already selected (including older spillover) order.
  const groupKeys = [...groupGames.keys()]
  if (!scheduled) groupKeys.sort((a, b) => {
    const aa = groupSources.get(a)![0]!
    const bb = groupSources.get(b)![0]!
    return aa.opponentDeckIndex - bb.opponentDeckIndex || aa.opponentRound - bb.opponentRound
  })
  for (const key of groupKeys) {
    const first = groupSources.get(key)![0]!
    const dj = first.opponentDeckIndex
    const opponentRound = first.opponentRound
    const games = [...(groupGames.get(key) ?? [])].sort(
      (a, b) => a.seed - b.seed || a.evidenceGameDir.localeCompare(b.evidenceGameDir),
    )
    const sources = groupSources.get(key)!
    const groupDir = join(evidenceRoot, evidenceGroupDirName(dj, opponentRound))
    const fingerprint = fingerprintOf(loaded, sources, games.length, dj, opponentRound, opts.expectedSeedPool)
    const missingTraces = new Set<string>()
    if (opts.reflectStats || opts.regularTraceFiles) {
      for (const g of games) {
        try {
          const file = join(g.sourceBatchDir, g.sourceGameDir, g.sourceTraceName)
          if (opts.regularTraceFiles) await requireRegularEvidencePath(file)
          else await access(file)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
          missingTraces.add(g.evidenceGameDir)
        }
      }
      if (missingTraces.size > 0) fingerprint.missingTraceDirs = [...missingTraces]
    }
    if (await groupUpToDate(groupDir, fingerprint, loaded, gameVersion, opts.reflectStats)) {
      groups.push({ dir: groupDir, opponentDeckIndex: dj, opponentRound, gameCount: games.length, skipped: true })
      totalGames += games.length
      continue
    }
    if (opts.allowedBatchDirs) {
      await mkdir(evidenceRoot, {recursive:true})
      await mkdir(groupDir) // exclusive; partial or changed cache requires a fresh experiment
    } else {
      await rm(groupDir, { recursive: true, force: true })
      await mkdir(groupDir, { recursive: true })
    }

    // plan.side0.json = X 当代 portfolio 的 general 计划
    await writeFile(join(groupDir, "plan.side0.json"), `${JSON.stringify(loaded.general, null, 2)}\n`, "utf-8")
    // portfolio.side0.json = manifest + 解析后 planId 清单 + 本组 routing（X 为 side0）
    const djCode = deckCodes[dj]
    if (!djCode) throw new Error(`evidence：deckCodes[${dj}] 不存在`)
    const routed = routeSingle(loaded, djCode)
    const archive = {
      ...loaded.manifest,
      portfolioId: loaded.portfolioId,
      resolved: {
        generalId: loaded.generalId,
        singles: Object.fromEntries(
          loaded.singles.map((s) => [s.label, { opponentDeckCode: s.opponentDeckCode, planId: s.planId }]),
        ),
      },
      routing: routed ? (`single:${routed.label}` as const) : ("general-only" as const),
    }
    await writeFile(join(groupDir, "portfolio.side0.json"), `${JSON.stringify(archive, null, 2)}\n`, "utf-8")
    // 逐局 trace 翻转/拷贝 + state log 有则拷
    const renameMap = new Map<string, string>()
    for (const g of games) {
      renameMap.set(evidenceGameRenameKey(g.sourceRelDir, g.sourceGameDir), g.evidenceGameDir)
      if (missingTraces.has(g.evidenceGameDir)) continue
      const dstDir = join(groupDir, g.evidenceGameDir)
      await mkdir(dstDir, { recursive: true })
      const srcTracePath = join(g.sourceBatchDir, g.sourceGameDir, g.sourceTraceName)
      const dstTracePath = join(dstDir, "plan_trace.json")
      if (opts.regularTraceFiles) {
        const bytes = await readFile(srcTracePath)
        const trace = JSON.parse(bytes.toString("utf8"))
        const source = sources.find(batch => batch.dir === g.sourceBatchDir)!
        const seat = g.perGame.planSide
        // Current engine writes seat-ordered codes in both traces. Only older reverse
        // archives with provable role ordering need normalization.
        const positionOrdered = trace.deckCodes?.[seat] === deckCodes[holdIndex] && trace.deckCodes?.[1-seat] === djCode
        const normalized = !positionOrdered && g.needsDeckCodeNormalization ? normalizeDeckCodes(trace) : trace
        if (scheduled && !previousRatingTag(trace.seedPool,opts.expectedSeedPool!,round)) throw new Error("replay source trace has a non-scheduled pool tag")
        if (trace.planId !== source.summary.planId || trace.portfolioId !== loaded.portfolioId || trace.side !== seat || trace.seed !== g.seed || trace.gameVersion !== gameVersion
          || normalized.deckCodes?.[seat] !== deckCodes[holdIndex] || normalized.deckCodes?.[1-seat] !== djCode) {
          throw new Error("P1 source trace identity differs from its authorized summary, seat, version or deck")
        }
        await writeFile(dstTracePath, g.needsDeckCodeNormalization ? `${JSON.stringify(normalized, null, 2)}\n` : bytes, {flag:"wx"})
        continue // No state logs or opposite-side files in P1 material.
      }
      if (g.needsDeckCodeNormalization) {
        const trace = JSON.parse(await readFile(srcTracePath, "utf-8")) as { deckCodes?: [string, string] | null; side?: number }
        await writeFile(dstTracePath, `${JSON.stringify(normalizeDeckCodes(trace), null, 2)}\n`, "utf-8")
      } else {
        await linkOrCopy(srcTracePath, dstTracePath)
      }
      const srcLogPath = join(g.sourceBatchDir, g.sourceGameDir, "game_state_log.json")
      if (await exists(srcLogPath)) {
        await linkOrCopy(srcLogPath, join(dstDir, "game_state_log.json"))
      } else {
        // lean trace（traceSignatures="lean"）的签名反查依赖同局 state log：
        // 缺失（跨模型批 state log 抽样删除）时如实告警——该局局面摘要将降级"(无 state)"
        try {
          const t = JSON.parse(await readFile(join(dstDir, "plan_trace.json"), "utf-8")) as { traceSignatures?: string }
          if (t.traceSignatures === "lean") {
            console.warn(`[evidence] warn: ${groupDir}/${g.evidenceGameDir} 为 lean trace 但源批缺 game_state_log.json（state log 抽样删除？）——签名不可反查，reflect/organizer 局面摘要降级"(无 state)"`)
          }
        } catch { /* trace 读取失败由组装后自检兜住 */ }
      }
      // Step 5：若源局目录保留了边界快照 sidecar，则按 plan 视角转发为 plan_boundary_snapshots.json（缺省无任何额外操作）
      const srcBoundaryName = g.sourceTraceName === "plan_trace.side1.json"
        ? "plan_boundary_snapshots.side1.json"
        : "plan_boundary_snapshots.json"
      const srcBoundaryPath = join(g.sourceBatchDir, g.sourceGameDir, srcBoundaryName)
      if (await exists(srcBoundaryPath)) {
        await linkOrCopy(srcBoundaryPath, join(dstDir, "plan_boundary_snapshots.json"))
      }
    }
    // summary.json = X 视角合并汇总（perGame.gameDir 对齐 evidence 目录名）
    const merged = mergeXViewSummaries(sources, loaded, gameVersion, renameMap, opts.expectedSeedPool)
    await writeFile(join(groupDir, "summary.json"), `${JSON.stringify(merged, null, 2)}\n`, "utf-8")
    // 来源指纹（幂等新鲜度判定）
    await writeFile(join(groupDir, "evidence.fingerprint.json"), `${JSON.stringify(fingerprint, null, 2)}\n`, "utf-8")

    // 组装后断言（fail-fast）：portfolioId/planId 一致 + 逐局 trace 存在
    const archiveCheck = JSON.parse(await readFile(join(groupDir, "portfolio.side0.json"), "utf-8")) as { portfolioId?: string }
    const planCheck = JSON.parse(await readFile(join(groupDir, "plan.side0.json"), "utf-8")) as { planId?: string }
    if (archiveCheck.portfolioId !== loaded.portfolioId || planCheck.planId !== loaded.general.planId) {
      throw new Error(`evidence：组装后自检失败（${groupDir}）——portfolioId/planId 与 manifest 不一致`)
    }
    for (const g of games) {
      if (!missingTraces.has(g.evidenceGameDir)) await access(join(groupDir, g.evidenceGameDir, "plan_trace.json"))
    }
    groups.push({ dir: groupDir, opponentDeckIndex: dj, opponentRound, gameCount: games.length, skipped: false })
    totalGames += games.length
  }
  return { groups, totalGames }
}

// ── 批收集 ───────────────────────────────────────────────────────────────

export interface EvidenceBatchCoordinate {
  xSide: "plan_trace.json" | "plan_trace.side1.json"
  opponentDeckIndex: number
  opponentModel: string
  opponentRound: number
}

/** 从 pair/cell 坐标同时确定 X 视角与对手身份；对手代次不参与 X 的过滤。 */
export function evidenceBatchCoordinateOf(input: {
  planPlayerId: string
  oppPlayerId: string
  di: number
  dj: number
  model: string
  ownRound: number
  holdIndex: number
}): EvidenceBatchCoordinate | null {
  const plan = parsePlayerId(input.planPlayerId)
  const opp = parsePlayerId(input.oppPlayerId)
  if (!plan || !opp) return null
  if (plan.model === input.model && plan.round === input.ownRound && input.di === input.holdIndex) {
    return {
      xSide: "plan_trace.json",
      opponentDeckIndex: input.dj,
      opponentModel: opp.model,
      opponentRound: opp.round,
    }
  }
  if (opp.model === input.model && opp.round === input.ownRound && input.dj === input.holdIndex) {
    return {
      xSide: "plan_trace.side1.json",
      opponentDeckIndex: input.di,
      opponentModel: plan.model,
      opponentRound: plan.round,
    }
  }
  return null
}

function previousRatingTag(value: PlanTraceSeedPoolTag | undefined, e: PlanTraceSeedPoolTag, round:number):boolean {
  return value?.pool === "rating" && value.poolId === `V${round-1}` && value.deriveVersion === e.deriveVersion && value.frozenAt === e.frozenAt
}

/** Stage 1 is metadata-only; stage 2 preflights *all* retained summary envelopes
 * and rows. Neither stage looks at per-game paths (even to test existence). */
async function collectScheduledReplayBatches(opts:BuildEvidenceOptions):Promise<XViewBatch[]> {
  const {scheduledBatchGames:counts, scheduledBatchSeeds:allocations, expectedSeedPool:e, expectedSeeds, allowedBatchDirs} = opts
  if (!opts.regularTraceFiles || !opts.excludeFutureOpponents || !counts || !allocations || !expectedSeeds?.length || !allowedBatchDirs || opts.gameVersion!=="v4.0.0" || e?.pool!=="evidence" || e.poolId!==`E${opts.round}` || !Number.isInteger(e.deriveVersion) || !e.frozenAt) throw new Error("replay evidence requires a frozen E pool and completed V schedule")
  type Descriptor = EvidenceBatchCoordinate & {dir:string;relDir:string;games:number}
  type Group = {opponentDeckIndex:number;opponentRound:number;sources:Descriptor[]}
  const byGroup = new Map<string,Group>(), expected=new Set(expectedSeeds)
  for (const [dir,games] of counts) {
    if (!allowedBatchDirs.has(dir) || !Number.isSafeInteger(games) || games<1) throw new Error("invalid scheduled batch descriptor")
    const relDir=relative(opts.outRoot,dir)
    const [root,pairName,envLabel,cellName,...rest]=relDir.split(/[\\/]/)
    if (root!=="battles" || !pairName || !cellName || rest.length || envLabel!==opts.envLabel) continue
    const pair=parsePairDir(pairName),cell=parseCellDir(cellName)
    if (!pair || !cell) throw new Error("invalid scheduled pair/cell")
    const c=evidenceBatchCoordinateOf({...pair,...cell,model:opts.model,ownRound:opts.round-1,holdIndex:opts.holdIndex})
    if (!c || c.opponentRound>=opts.round) continue
    const key=evidenceGroupKey(c.opponentDeckIndex,c.opponentRound),group=byGroup.get(key)??{opponentDeckIndex:c.opponentDeckIndex,opponentRound:c.opponentRound,sources:[]}
    group.sources.push({...c,dir,relDir,games});byGroup.set(key,group)
  }
  const ordered=[...byGroup.values()].sort((a,b)=>a.opponentDeckIndex-b.opponentDeckIndex||a.opponentRound-b.opponentRound)
  const groups=selectEvidenceGroups(ordered,{mode:opts.groupSelectMode,maxGroups:opts.maxGroups,holdIndex:opts.holdIndex,generation:opts.round})
  const retained=groups.flatMap(g=>selectGroupBatches(g.sources,opts.maxGamesPerGroup??0,b=>b.games,opts.holdIndex))
  const batches:XViewBatch[]=[]
  for (const item of retained) {
    const slots=allocations.get(item.dir)
    if (!slots || slots.length!==item.games || new Set(slots).size!==slots.length || slots.some(seed=>!Number.isSafeInteger(seed)||!expected.has(seed))) throw new Error("invalid V-to-E slot allocation")
    const reverse=item.xSide==="plan_trace.side1.json"
    const file=join(item.dir,reverse?"summary.side1.json":"summary.json")
    await requireRegularEvidencePath(file)
    const summary=JSON.parse(await readFile(file,"utf8")) as XBatchSummary
    if (summary.gameVersion!==opts.gameVersion || !previousRatingTag(summary.seedPool,e,opts.round) || !Array.isArray(summary.seeds) || summary.seeds.length!==slots.length || summary.seeds.some((seed,k)=>seed!==slots[k]) || !Array.isArray(summary.perGame) || summary.perGame.length!==item.games || summary.games!==item.games) throw new Error("replay source summary does not match frozen V allocation")
    const seen=new Set<string>(), slotOf=new Map(slots.map((s,k)=>[s,k]))
    for (const row of summary.perGame) {
      const k=slotOf.get(row.seed)
      // The official tournament uses distinct slots and alternateFirstPlayer, not seatPairs.
      if (k===undefined || row.planSide!==(reverse ? 1-k%2 : k%2) || row.gameDir!==`game-${String(k+1).padStart(4,"0")}` || seen.has(row.gameDir) || !previousRatingTag(row.seedPool,e,opts.round)) throw new Error("replay source row does not match scheduled V game or pool")
      seen.add(row.gameDir)
    }
    summary.__xSide=item.xSide
    batches.push({dir:item.dir,relDir:item.relDir,summary,opponentModel:item.opponentModel,opponentDeckIndex:item.opponentDeckIndex,opponentRound:item.opponentRound})
  }
  return batches
}

async function collectXBatches(opts: BuildEvidenceOptions): Promise<XViewBatch[]> {
  const { outRoot, envLabel, gameVersion, model, holdIndex } = opts
  const prevRound = opts.round - 1
  const battlesRoot = join(outRoot, "battles")
  const result: XViewBatch[] = []
  let pairNames: string[] = []
  try {
    pairNames = (await readdir(battlesRoot, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return result
  }
  for (const pairName of pairNames) {
    const pair = parsePairDir(pairName)
    if (!pair) continue
    if (opts.excludeFutureOpponents) {
      // Check directory metadata only. A future opponent's summary must never be
      // opened, even to examine its seed list; X can occupy either archive role.
      const players = [parsePlayerId(pair.planPlayerId), parsePlayerId(pair.oppPlayerId)]
      if (players.some(p => !p || p.round > prevRound)) continue
      if (!players.some(p => p?.model === model && p.round === prevRound)) continue
    }
    const envRoot = join(battlesRoot, pairName, envLabel)
    let cellNames: string[] = []
    try {
      cellNames = (await readdir(envRoot, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b))
    } catch {
      continue
    }
    for (const cellName of cellNames) {
      const cell = parseCellDir(cellName)
      if (!cell) continue
      const coordinate = evidenceBatchCoordinateOf({
        planPlayerId: pair.planPlayerId,
        oppPlayerId: pair.oppPlayerId,
        di: cell.di,
        dj: cell.dj,
        model,
        ownRound: prevRound,
        holdIndex,
      })
      if (coordinate === null) continue
      const batchDir = join(envRoot, cellName)
      if (opts.allowedBatchDirs && !opts.allowedBatchDirs.has(batchDir)) continue
      const summaryName = coordinate.xSide === "plan_trace.json" ? "summary.json" : "summary.side1.json"
      if (opts.regularTraceFiles) await requireRegularEvidencePath(join(batchDir, summaryName))
      else if (!(await exists(join(batchDir, summaryName)))) continue
      const summary = JSON.parse(await readFile(join(batchDir, summaryName), "utf-8")) as XBatchSummary
      if (summary.gameVersion === undefined) {
        throw new Error(`evidence：贡献批 ${batchDir} 的 ${summaryName} 未标注 gameVersion（旧产物）——版本钉扎 fail-fast`)
      }
      if (summary.gameVersion !== gameVersion) {
        throw new Error(
          `evidence：贡献批 ${batchDir} 版本 ${summary.gameVersion} 与环境版本 ${gameVersion} 不一致——版本钉扎 fail-fast`,
        )
      }
      summary.__xSide = coordinate.xSide
      result.push({
        dir: batchDir,
        relDir: relative(outRoot, batchDir),
        summary,
        opponentDeckIndex: coordinate.opponentDeckIndex,
        opponentModel: coordinate.opponentModel,
        opponentRound: coordinate.opponentRound,
      })
    }
  }
  return result.sort((a, b) => a.relDir.localeCompare(b.relDir))
}

// ── 视角翻转辅助 ─────────────────────────────────────────────────────────

/**
 * deckCodes 位置序规范化（opponent 侧批翻转时）：side1 trace 的 deckCodes 恒为
 * 角色序 [主计划牌, 对手牌]（batch-runner.ts:430，不随执舵位换序），而 side0 trace
 * 为位置序（codes[position] = 该位玩家的牌，batch-runner.ts:391）。翻转拷贝后
 * trace.side = X 的实际执舵位，规范化为位置序使 resolveGroupSingleLabel 的
 * codes[1 - trace.side] = 对手牌对两种来源都成立。
 */
function normalizeDeckCodes(trace: { deckCodes?: [string, string] | null; side?: number }): typeof trace {
  const codes = trace.deckCodes
  if (!codes || codes.length !== 2) return trace
  const p = trace.side === 1 ? 1 : 0
  // 角色序：codes[0] = 主计划（对手 Y）牌，codes[1] = 对手位（X 自己）牌
  const yDeck = codes[0]!
  const xDeck = codes[1]!
  const ordered: [string, string] = p === 0 ? [xDeck, yDeck] : [yDeck, xDeck]
  return { ...trace, deckCodes: ordered }
}

export interface EvidenceMergeSource {
  relDir: string
  opponentDeckIndex: number
  opponentModel: string
  opponentRound: number
  summary: XBatchSummary
}

type EvidenceLayer = { kind: "general" } | { kind: "single"; label: string }
type RuleMapField =
  | "perRuleHits"
  | "perRuleThenMiss"
  | "perRuleThenMissAvailability"
  | "perRuleThenMissPreviewFiltered"
  | "perRuleThenMissDisabled"
  | "perRuleThenMissBudget"

const RULE_MAP_FIELDS: readonly RuleMapField[] = [
  "perRuleHits",
  "perRuleThenMiss",
  "perRuleThenMissAvailability",
  "perRuleThenMissPreviewFiltered",
  "perRuleThenMissDisabled",
  "perRuleThenMissBudget",
]

/** 只用 loaded portfolio 的 planId 解析层；同一 planId 对应多层时不猜测。 */
export function evidenceLayerForPlanId(planId: string, loaded: ResolvedPortfolio): EvidenceLayer | null {
  const matches: EvidenceLayer[] = []
  if (planId === loaded.general.planId || planId === loaded.generalId) matches.push({ kind: "general" })
  for (const single of loaded.singles) {
    if (planId === single.planId) matches.push({ kind: "single", label: single.label })
  }
  return matches.length === 1 ? matches[0]! : null
}

function hasLayerPrefix(key: string): boolean {
  const bare = key.startsWith("add:") ? key.slice(4) : key
  return bare.startsWith("general:") || bare.startsWith("single:")
}

/** 已层化键不变；可解析旧键按来源 planId 归层；无法解析或归属不明的键保留到 legacy 命名空间。 */
export function normalizeEvidenceRuleKey(key: string, layer: EvidenceLayer | null): string {
  if (hasLayerPrefix(key) || key.startsWith("legacy:")) return key
  if (layer === null || parseRuleKey(key) === null) return `legacy:${key}`
  const prefix = layer.kind === "general" ? "general:" : `single:${layer.label}:`
  const added = key.startsWith("add:")
  return `${added ? "add:" : ""}${prefix}${added ? key.slice(4) : key}`
}

/** X 视角多批合并汇总（summary 字段按局数加权/求和，与 batch-runner 聚合口径一致） */
export function mergeXViewSummaries(
  parts: readonly EvidenceMergeSource[],
  loaded: ResolvedPortfolio,
  gameVersion: Version,
  renameMap: Map<string, string>,
  seedPool?: PlanTraceSeedPoolTag,
): Record<string, unknown> {
  let games = 0
  let wins = 0
  let losses = 0
  let draws = 0
  let roundsSum = 0
  let coverageSum = 0
  let fallback = 0
  let total = 0
  let selectCardDecisions = 0
  const keyStyles: EvidenceKeyStyles = { prefixedGames: 0, legacyGames: 0 }
  const perMethod: NonNullable<PlanBatchSummary["perMethod"]> = {}
  let hasPerMethod = false
  const perGame: Array<PlanBatchSummary["perGame"][number] & {
    source: {
      relDir: string
      planId: string
      traceName: XBatchSummary["__xSide"]
      opponentModel: string
      opponentRound: number
    }
  }> = []
  const layers = parts.map((part) => evidenceLayerForPlanId(part.summary.planId, loaded))
  const first = parts[0]
  if (!first) throw new Error("evidence：不能合并空来源组")
  for (const part of parts) {
    if (part.opponentDeckIndex !== first.opponentDeckIndex || part.opponentRound !== first.opponentRound) {
      throw new Error(`evidence：禁止混合对手组（deck ${first.opponentDeckIndex}/r${first.opponentRound} vs ${part.opponentDeckIndex}/r${part.opponentRound}）`)
    }
  }
  const opponentModels = [...new Set(parts.map((part) => part.opponentModel))].sort((a, b) => a.localeCompare(b))

  const mergeRuleMap = (field: RuleMapField, requireEverySource: boolean): Record<string, number> | undefined => {
    const present = parts.map((part) => part.summary[field] !== undefined)
    if (!present.some(Boolean) || (requireEverySource && !present.every(Boolean))) return undefined
    const out: Record<string, number> = {}
    parts.forEach((part, i) => {
      for (const [key, value] of Object.entries(part.summary[field] ?? {})) {
        const normalized = normalizeEvidenceRuleKey(key, layers[i]!)
        out[normalized] = (out[normalized] ?? 0) + value
      }
    })
    return out
  }

  parts.forEach((part) => {
    const s = part.summary
    games += s.games
    wins += s.wins
    losses += s.losses
    draws += s.draws
    roundsSum += s.avgRounds * s.games
    coverageSum += s.avgCoverage * s.games
    const sourceKeys = RULE_MAP_FIELDS.flatMap((field) => Object.keys(s[field] ?? {}))
    const sourceStyle = sourceKeys.some((key) => !hasLayerPrefix(key)) ? "legacyGames" : "prefixedGames"
    keyStyles[sourceStyle] += s.games
    let gameSelectCard = 0
    for (const g of s.perGame) {
      fallback += g.fallback
      total += g.total
      gameSelectCard += g.selectCard ?? 0
      const key = evidenceGameRenameKey(part.relDir, g.gameDir)
      const renamed = renameMap.get(key)
      if (renamed === undefined) throw new Error(`evidence：缺逐局目录映射 ${key}`)
      perGame.push({
        ...g,
        gameDir: renamed,
        source: {
          relDir: part.relDir,
          planId: s.planId,
          traceName: s.__xSide,
          opponentModel: part.opponentModel,
          opponentRound: part.opponentRound,
        },
      })
    }
    selectCardDecisions += s.selectCardDecisions ?? gameSelectCard
    if (s.perMethod !== undefined) {
      hasPerMethod = true
      for (const [method, bucket] of Object.entries(s.perMethod)) {
        const agg = (perMethod[method] ??= { total: 0, ruleMatched: 0, fallback: 0 })
        agg.total += bucket.total
        agg.ruleMatched += bucket.ruleMatched
        agg.fallback += bucket.fallback
      }
    }
  })
  perGame.sort((a, b) => a.gameDir.localeCompare(b.gameDir))
  const fallbackDenominator = total - selectCardDecisions
  const perRuleHits = mergeRuleMap("perRuleHits", false) ?? {}
  const perRuleThenMiss = mergeRuleMap("perRuleThenMiss", false) ?? {}
  const availability = mergeRuleMap("perRuleThenMissAvailability", true)
  const previewFiltered = mergeRuleMap("perRuleThenMissPreviewFiltered", true)
  const disabled = mergeRuleMap("perRuleThenMissDisabled", true)
  const budget = mergeRuleMap("perRuleThenMissBudget", false)
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    gameVersion,
    opponentDeckIndex: first.opponentDeckIndex,
    opponentRound: first.opponentRound,
    opponentModels,
    games,
    wins,
    losses,
    draws,
    winRate: games > 0 ? wins / games : 0,
    avgRounds: games > 0 ? roundsSum / games : 0,
    avgCoverage: games > 0 ? coverageSum / games : 0,
    fallbackRate: fallbackDenominator > 0 ? fallback / fallbackDenominator : 0,
    ...(selectCardDecisions > 0 ? { selectCardDecisions } : {}),
    ...(hasPerMethod ? { perMethod } : {}),
    perRuleHits,
    perRuleThenMiss,
    ...(availability !== undefined ? { perRuleThenMissAvailability: availability } : {}),
    ...(previewFiltered !== undefined ? { perRuleThenMissPreviewFiltered: previewFiltered } : {}),
    ...(disabled !== undefined ? { perRuleThenMissDisabled: disabled } : {}),
    ...(budget !== undefined ? { perRuleThenMissBudget: budget } : {}),
    // V 转 E：证据组 summary/逐局行标 evidence，不沿用来源批当时的 rating 标签
    ...(seedPool !== undefined ? { seedPool } : {}),
    keyStyles,
    perGame: seedPool !== undefined ? perGame.map((row) => ({ ...row, seedPool })) : perGame,
  }
}

// ── 幂等与指纹 ───────────────────────────────────────────────────────────

function fingerprintOf(
  loaded: ResolvedPortfolio,
  sources: XViewBatch[],
  totalGames: number,
  opponentDeckIndex: number,
  opponentRound: number,
  seedPool?: PlanTraceSeedPoolTag,
): EvidenceFingerprint {
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    portfolioId: loaded.portfolioId,
    generalPlanId: loaded.general.planId,
    opponentDeckIndex,
    opponentRound,
    ...(seedPool !== undefined ? { seedPool } : {}),
    sources: sources
      .map((b) => ({
        relDir: b.relDir,
        opponentModel: b.opponentModel,
        opponentRound: b.opponentRound,
        games: b.summary.games,
      }))
      .sort((a, b) => a.relDir.localeCompare(b.relDir)),
    totalGames,
  }
}

/** 组目录是否已存在且校验通过 + 指纹一致（通过则跳过重建） */
async function groupUpToDate(
  groupDir: string,
  fingerprint: EvidenceFingerprint,
  loaded: ResolvedPortfolio,
  gameVersion: Version,
  reflectStats = false,
): Promise<boolean> {
  try {
    const fp = JSON.parse(await readFile(join(groupDir, "evidence.fingerprint.json"), "utf-8")) as EvidenceFingerprint
    if (fp.schemaVersion !== EVIDENCE_SCHEMA_VERSION) return false
    if (JSON.stringify(fp) !== JSON.stringify(fingerprint)) return false
    const archive = JSON.parse(await readFile(join(groupDir, "portfolio.side0.json"), "utf-8")) as { portfolioId?: string }
    if (archive.portfolioId !== loaded.portfolioId) return false
    const plan = JSON.parse(await readFile(join(groupDir, "plan.side0.json"), "utf-8")) as { planId?: string }
    if (plan.planId !== loaded.general.planId) return false
    const summary = JSON.parse(await readFile(join(groupDir, "summary.json"), "utf-8")) as {
      schemaVersion?: number
      gameVersion?: string
      opponentDeckIndex?: number
      opponentRound?: number
      games?: number
      keyStyles?: EvidenceKeyStyles
      perGame?: Array<{ source?: { opponentModel?: unknown; opponentRound?: unknown } }>
    }
    if (summary.schemaVersion !== EVIDENCE_SCHEMA_VERSION || summary.gameVersion !== gameVersion) return false
    if (summary.opponentDeckIndex !== fingerprint.opponentDeckIndex || summary.opponentRound !== fingerprint.opponentRound) return false
    if (summary.keyStyles === undefined || summary.games === undefined) return false
    if (summary.keyStyles.prefixedGames + summary.keyStyles.legacyGames !== summary.games) return false
    if (summary.perGame === undefined || summary.perGame.length !== summary.games || summary.perGame.some((g) =>
      typeof g.source?.opponentModel !== "string" || g.source.opponentRound !== fingerprint.opponentRound
    )) return false
    const entries = await readdir(groupDir, { withFileTypes: true })
    const gameDirs = entries.filter((e) => e.isDirectory() && e.name.startsWith("game-"))
    if (reflectStats) {
      if (gameDirs.length !== fingerprint.totalGames - (fingerprint.missingTraceDirs?.length ?? 0)) return false
    } else if (gameDirs.length === 0) return false
    for (const g of gameDirs) await access(join(groupDir, g.name, "plan_trace.json"))
    return true
  } catch {
    return false
  }
}

// ── 文件系统辅助 ─────────────────────────────────────────────────────────

async function requireRegularEvidencePath(path: string): Promise<void> {
  const file = resolve(path)
  for (let part = dirname(file); ; part = dirname(part)) {
    const info = await lstat(part)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("P1 evidence contains a non-directory or linked ancestor")
    if (dirname(part) === part) break
  }
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("P1 evidence must be a regular file")
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * 原样复制的三级 fallback：symlink → hardlink（fs.link，同卷免特权）→ copyFile。
 * 仅用于**字节原样**复制（plan 侧直拷 trace、state log）；视角翻转的拷贝（内容被
 * 改写）必须走真拷贝（writeFile），绝不进本函数。
 *
 * 硬链接安全性（impl-spec-1 件 2）：evidence 组装后组内 trace / state log 只读
 * （reflect / organize-export 只读消费），组内无就地改写——本文件的重Build走
 * rm + 重建（unlink 只摘除组内目录项，源批文件不受影响）；battle 侧事后删除
 * state log（sampleStateLogs 抽样）同样只摘源目录项，组内副本内容保持完整。
 * 相比 copyFile 免去 ~0.4MB/局 的磁盘与时间开销，且源被清理后内容仍可达。
 */
export async function linkOrCopy(src: string, dst: string): Promise<void> {
  try {
    await symlink(src, dst, "file")
    return
  } catch {
    // Windows 无符号链接特权等场景 → 落到硬链接
  }
  try {
    await link(src, dst)
    return
  } catch {
    // 跨卷（EXDEV）等场景 → 落到真拷贝
  }
  await copyFile(src, dst)
}

/**
 * 硬链接判定：dst 不是符号链接（lstat），且与 src 共享同一 inode（dev+ino 相等）。
 * 注意不可用 nlink 判定——Windows（libuv）对硬链接的 nlink 可能恒报 1；
 * stat 会穿透符号链接，必须先 lstat 排除。
 */
export async function isHardlinkOf(src: string, dst: string): Promise<boolean> {
  try {
    const lst = await lstat(dst)
    if (lst.isSymbolicLink()) return false
    const [a, b] = await Promise.all([stat(src), stat(dst)])
    return a.ino === b.ino && a.dev === b.dev
  } catch {
    return false
  }
}
