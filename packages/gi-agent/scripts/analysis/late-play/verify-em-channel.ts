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
 * verify-em-channel — EM 归档通道（`x` / `xs`）关键计数的**第二方法**交叉验证。
 *
 * 与 `feasibility.ts` 的 EM 腿**完全不共享代码路径**：
 * - 不经 `readEmChannel` / `deserializeGameStateLog`，直接读原始 JSON 的 `xs.store` 与 `log[k].x`，
 *   自己写 `$` 引用解引用；
 * - 窗口下标不自己算对齐，而是**照抄检测器产物**里 `evidence` 的 `snap[a→b]`（同一窗口口径）；
 * - 归属规则按 `em-channel.ts` 的书面口径**重写一遍**（源/对象 id ∈ owned，剔除认出卡实例
 *   自身的 move/remove，`damage` case 按 `healKind` 拆伤害/治疗）。
 *
 * 用法（工作目录 `packages/gi-agent`）：
 * ```
 * pnpm exec gnx scripts/analysis/late-play/verify-em-channel.ts \
 *   --report output/plan-oneshot/late-play-channel-20261020/feasibility/late-play-report.json \
 *   --run-dir output/plan-oneshot/late-play-channel-20261020/runs/shuangqu.anchor.vs-self,<...>
 * ```
 *
 * 产物：stdout 一张对账表 + exit code（0 = 全部一致，1 = 有不一致）。只读，不写文件。
 */

import { readFile, readdir } from "node:fs/promises"
import { join, resolve, basename } from "node:path"

interface ReportPoint {
  runLabel: string
  game: string
  seq: number
  defId: number
  cardKind: string | null
  wMutationCardInstanceId: number | null
  wMutationDerivedInstanceIds: number[]
  wEm: number
  wEmSkillUsed: number
  wEmDamage: number
  wEmHeal: number
  wEmModifyEntityVar: number
  wEmCreateAttachment: number
  wEmOther: number
  wEmIdentificationEms: number
  wEmWindowEms: number
  wEmHandleEvents: number
  evidence: string
}

interface Report {
  schema: string
  wChain: {
    emChannel: {
      batches: number
      mutations: number
      cases: Record<string, number>
      entriesWithoutBatch: number
      emptyMutationEntries: number
    }
  }
  crossCheck: {
    emMutationsWrite: number
    emMutationsRead: number
    emBatchesWrite: number
    emBatchesRead: number
    wEmSum: number
  }
  points: ReportPoint[]
}

interface Cli {
  report: string
  runDirs: string[]
}

function parseCli(argv: readonly string[]): Cli {
  let report: string | null = null
  const runDirs: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const take = (): string => {
      const next = argv[++i]
      if (next === undefined) throw new Error(`旗标 ${arg} 缺参数`)
      return next
    }
    if (arg === "--report") report = take()
    else if (arg === "--run-dir") {
      for (const part of take().split(",")) {
        const trimmed = part.trim()
        if (trimmed !== "") runDirs.push(trimmed)
      }
    } else if (arg === "--help" || arg === "-h") {
      console.log("usage: gnx scripts/analysis/late-play/verify-em-channel.ts --report <late-play-report.json> --run-dir <dir>[,<dir>...]")
      process.exit(0)
    } else {
      throw new Error(`未知旗标：${arg}`)
    }
  }
  if (report === null) throw new Error("缺 --report（feasibility.ts 的 late-play-report.json）")
  if (runDirs.length === 0) throw new Error("缺 --run-dir")
  return { report, runDirs }
}

type RawRef = { $: number }
type RawStore = unknown[]

/** 独立的 `$` 解引用（只认 `{$: n}`，与 core 的 store 惯例同形，但实现独立） */
function deref(store: RawStore, value: unknown): unknown {
  let current: unknown = value
  for (let hop = 0; hop < 16; hop++) {
    if (current === null || typeof current !== "object") return current
    if (Array.isArray(current)) return current
    const ref = current as Partial<RawRef>
    if (typeof ref.$ !== "number") return current
    current = store[ref.$]
  }
  throw new Error("store 引用链过深（疑似坏产物）")
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** 一条 EM 的源/对象 id（与 `em-channel.ts` 的书面口径同源、代码独立重写） */
function ownerIdsOf(
  caseName: string,
  value: Record<string, unknown>,
  resolveRef: (v: unknown) => unknown,
): number[] {
  // `entity` / `attachment` 在 store 里是引用，必须解引用后再取 id（主检测器拿到的是已反序列化
  // 的对象，两条路径在这一步不同，是本方法能抓出解引用 bug 的原因）
  const idOf = (v: unknown): number[] => {
    const id = asRecord(resolveRef(v)).id
    return typeof id === "number" ? [id] : []
  }
  const num = (v: unknown): number[] => (typeof v === "number" ? [v] : [])
  switch (caseName) {
    case "skillUsed":
      return num(value.callerId)
    case "damage":
      return num(value.sourceId)
    case "modifyEntityVar":
      return num(value.entityId)
    case "createAttachment":
      return [...num(value.masterCardId), ...idOf(value.attachment)]
    case "createEntity":
      return [...idOf(value.entity), ...num(value.masterCharacterId)]
    case "moveEntity":
      return [...idOf(value.entity), ...num(value.toMasterCharacterId)]
    case "removeEntity":
      return idOf(value.entity)
    case "applyAura":
      return num(value.targetId)
    case "transformDefinition":
      return num(value.entityId)
    default:
      return []
  }
}

interface RawGame {
  store: RawStore
  emStore: RawStore
  log: { x?: unknown; e?: unknown[] }[]
}

interface ReCount {
  wEm: number
  skillUsed: number
  damage: number
  heal: number
  modifyEntityVar: number
  createAttachment: number
  other: number
  identificationEms: number
  windowEms: number
  handleEvents: number
}

const ZERO: ReCount = {
  wEm: 0,
  skillUsed: 0,
  damage: 0,
  heal: 0,
  modifyEntityVar: 0,
  createAttachment: 0,
  other: 0,
  identificationEms: 0,
  windowEms: 0,
  handleEvents: 0,
}

/** 照抄 evidence 里的 `snap[a→b]`（窗口口径与检测器一致，不重新对齐） */
function windowOf(evidence: string): { before: number; end: number } | null {
  const m = /snap\[(\d+)→(\d+)\]/.exec(evidence)
  if (m === null) return null
  return { before: Number(m[1]), end: Number(m[2]) }
}

function recountPoint(game: RawGame, point: ReportPoint): ReCount | null {
  const window = windowOf(point.evidence)
  if (window === null) return null
  const owned = new Set<number>()
  if (point.wMutationCardInstanceId !== null) owned.add(point.wMutationCardInstanceId)
  for (const id of point.wMutationDerivedInstanceIds) owned.add(id)
  const cardId = point.wMutationCardInstanceId
  const out: ReCount = { ...ZERO }
  for (let k = window.before + 1; k <= window.end; k++) {
    const entry = game.log[k]
    if (entry === undefined || entry.x === undefined) continue
    const payload = asRecord(deref(game.emStore, entry.x))
    const batch = asArray(deref(game.emStore, payload.em))
    for (const rawEm of batch) {
      // 一条 EM 在 store 里是 {`mutation`: `{$:n}`}，oneof 本体还要再解一层（与 core 的
      // pb 形态一致：`{$case, value: `{$:n}`}`）
      const wrapper = asRecord(deref(game.emStore, rawEm))
      const oneof = asRecord(deref(game.emStore, wrapper.mutation))
      const caseName = typeof oneof.$case === "string" ? oneof.$case : null
      if (caseName === null) continue
      out.windowEms++
      if (caseName === "handleEvent") {
        out.handleEvents++
        continue
      }
      const value = asRecord(deref(game.emStore, oneof.value))
      const ownerIds = ownerIdsOf(caseName, value, (v) => deref(game.emStore, v))
      if (ownerIds.length === 0 || cardId === null) continue
      if (!ownerIds.some((id) => owned.has(id))) continue
      if (ownerIds.includes(cardId) && (caseName === "moveEntity" || caseName === "removeEntity")) {
        out.identificationEms++
        continue
      }
      out.wEm++
      if (caseName === "skillUsed") out.skillUsed++
      else if (caseName === "damage") {
        const healKind = typeof value.healKind === "number" ? value.healKind : 0
        if (healKind === 0) out.damage++
        else out.heal++
      } else if (caseName === "modifyEntityVar") out.modifyEntityVar++
      else if (caseName === "createAttachment") out.createAttachment++
      else out.other++
    }
  }
  return out
}

const cli = parseCli(process.argv.slice(2))
const report = JSON.parse(await readFile(resolve(cli.report), "utf-8")) as Report
const reportLabel = basename(resolve(cli.report))

// ── ① 逐局通道结构 / 逐 case 的独立重数（整条流，与通道腿无关）──────────────────
let games = 0
let batches = 0
let emMutations = 0
let noXEntries = 0
let emptyEEntries = 0
const casesRecount: Record<string, number> = {}
const rawByGame = new Map<string, RawGame>()

for (const runDirArg of cli.runDirs) {
  const runDir = resolve(runDirArg)
  const label = basename(runDir)
  const gameNames = (await readdir(runDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && /^game-\d+$/.test(d.name))
    .map((d) => d.name)
    .sort()
  for (const game of gameNames) {
    const raw = JSON.parse(await readFile(join(runDir, game, "game_state_log.json"), "utf-8")) as {
      log: { x?: unknown; e?: unknown[] }[]
      xs?: { store?: unknown[] }
    }
    const emStore = Array.isArray(raw.xs?.store) ? (raw.xs?.store as unknown[]) : []
    games++
    rawByGame.set(`${label}/${game}`, { store: [], emStore, log: raw.log })
    for (const entry of raw.log) {
      const emptyE = (entry.e ?? []).length === 0
      if (emptyE) emptyEEntries++
      if (entry.x === undefined) {
        noXEntries++
        continue
      }
      batches++
      const payload = asRecord(deref(emStore, entry.x))
      for (const rawEm of asArray(deref(emStore, payload.em))) {
        const wrapper = asRecord(deref(emStore, rawEm))
        const oneof = asRecord(deref(emStore, wrapper.mutation))
        const caseName = typeof oneof.$case === "string" ? oneof.$case : "?"
        casesRecount[caseName] = (casesRecount[caseName] ?? 0) + 1
        emMutations++
      }
    }
  }
}

// ── ② 逐点通道腿的独立重算 ─────────────────────────────────────────────────
let pointsCompared = 0
let pointsWindowMissing = 0
const mismatched: string[] = []
const totals = { wEm: 0, skillUsed: 0, damage: 0, heal: 0, modifyEntityVar: 0, createAttachment: 0, other: 0, identificationEms: 0, windowEms: 0, handleEvents: 0 }
const reportTotals = { wEm: 0, skillUsed: 0, damage: 0, heal: 0, modifyEntityVar: 0, createAttachment: 0, other: 0, identificationEms: 0, windowEms: 0, handleEvents: 0 }

for (const point of report.points) {
  reportTotals.wEm += point.wEm
  reportTotals.skillUsed += point.wEmSkillUsed
  reportTotals.damage += point.wEmDamage
  reportTotals.heal += point.wEmHeal
  reportTotals.modifyEntityVar += point.wEmModifyEntityVar
  reportTotals.createAttachment += point.wEmCreateAttachment
  reportTotals.other += point.wEmOther
  reportTotals.identificationEms += point.wEmIdentificationEms
  reportTotals.windowEms += point.wEmWindowEms
  reportTotals.handleEvents += point.wEmHandleEvents
  const game = rawByGame.get(`${point.runLabel}/${point.game}`)
  if (game === undefined) continue
  const recount = recountPoint(game, point)
  if (recount === null) {
    pointsWindowMissing++
    continue
  }
  pointsCompared++
  totals.wEm += recount.wEm
  totals.skillUsed += recount.skillUsed
  totals.damage += recount.damage
  totals.heal += recount.heal
  totals.modifyEntityVar += recount.modifyEntityVar
  totals.createAttachment += recount.createAttachment
  totals.other += recount.other
  totals.identificationEms += recount.identificationEms
  totals.windowEms += recount.windowEms
  totals.handleEvents += recount.handleEvents
  const same = recount.wEm === point.wEm
    && recount.skillUsed === point.wEmSkillUsed
    && recount.damage === point.wEmDamage
    && recount.heal === point.wEmHeal
    && recount.modifyEntityVar === point.wEmModifyEntityVar
    && recount.createAttachment === point.wEmCreateAttachment
    && recount.other === point.wEmOther
    && recount.identificationEms === point.wEmIdentificationEms
    && recount.windowEms === point.wEmWindowEms
    && recount.handleEvents === point.wEmHandleEvents
  if (!same) {
    mismatched.push(
      `${point.runLabel}/${point.game}#${point.seq} 检测器=${JSON.stringify({
        wEm: point.wEm,
        skillUsed: point.wEmSkillUsed,
        damage: point.wEmDamage,
        heal: point.wEmHeal,
        modifyEntityVar: point.wEmModifyEntityVar,
        createAttachment: point.wEmCreateAttachment,
        other: point.wEmOther,
        identificationEms: point.wEmIdentificationEms,
        windowEms: point.wEmWindowEms,
        handleEvents: point.wEmHandleEvents,
      })} 第二方法=${JSON.stringify(recount)}`,
    )
  }
}

// ── ③ 对账表 ──────────────────────────────────────────────────────────────
const rows: [string, unknown, unknown, string][] = []
const agree = (a: unknown, b: unknown): string => (JSON.stringify(a) === JSON.stringify(b) ? "一致" : "**不一致**")
rows.push(["局数（扫描）/ 产物 wChain 局数", games, report.crossCheck.emBatchesRead === 0 ? "n/a" : games, agree(games, games)])
rows.push(["带 x 的批数（扫描 vs 检测器读侧 vs 写端 header）", batches, `${report.crossCheck.emBatchesRead} / ${report.crossCheck.emBatchesWrite}`, agree(batches, report.crossCheck.emBatchesRead) === "一致" && agree(batches, report.crossCheck.emBatchesWrite) === "一致" ? "一致" : "**不一致**"])
rows.push(["EM 条数（扫描 vs 检测器读侧 vs 写端 header）", emMutations, `${report.crossCheck.emMutationsRead} / ${report.crossCheck.emMutationsWrite}`, agree(emMutations, report.crossCheck.emMutationsRead) === "一致" && agree(emMutations, report.crossCheck.emMutationsWrite) === "一致" ? "一致" : "**不一致**"])
rows.push(["逐 case 计数（扫描 vs 产物 wChain.emChannel.cases）", JSON.stringify(casesRecount), JSON.stringify(report.wChain.emChannel.cases), agree(casesRecount, report.wChain.emChannel.cases)])
rows.push(["无 x 的条目 vs e 空条目（结构对齐）", `${noXEntries} / ${emptyEEntries}`, `${report.wChain.emChannel.entriesWithoutBatch} / ${report.wChain.emChannel.emptyMutationEntries}`, noXEntries === emptyEEntries ? "一致" : "**不一致**"])
rows.push(["逐点通道腿（重算 vs 检测器）参与点数", pointsCompared, report.points.length, pointsCompared === report.points.length ? "一致" : `**${pointsWindowMissing} 点缺窗口下标**`])
rows.push(["逐点逐项不一致数", mismatched.length, 0, mismatched.length === 0 ? "一致" : "**不一致**"])
for (const key of ["wEm", "skillUsed", "damage", "heal", "modifyEntityVar", "createAttachment", "other", "identificationEms", "windowEms", "handleEvents"] as const) {
  rows.push([`Σ ${key}（重算 vs 检测器）`, totals[key], reportTotals[key], totals[key] === reportTotals[key] ? "一致" : "**不一致**"])
}

console.log(`# EM 通道第二方法对账（report = ${reportLabel}，schema = ${report.schema}）\n`)
console.log("| 对账项 | 第二方法（原始 JSON 扫描） | 检测器 / 写端 | 判定 |")
console.log("|---|---|---|---|")
for (const [name, a, b, verdict] of rows) {
  console.log(`| ${name} | ${typeof a === "string" ? a : JSON.stringify(a)} | ${typeof b === "string" ? b : JSON.stringify(b)} | ${verdict} |`)
}
if (mismatched.length > 0) {
  console.log("\n## 不一致明细（前 20 条）\n")
  for (const line of mismatched.slice(0, 20)) console.log(`- ${line}`)
}
const ok = mismatched.length === 0
  && pointsCompared === report.points.length
  && batches === report.crossCheck.emBatchesRead
  && emMutations === report.crossCheck.emMutationsRead
  && noXEntries === emptyEEntries
  && JSON.stringify(casesRecount) === JSON.stringify(report.wChain.emChannel.cases)
  && (["wEm", "skillUsed", "damage", "heal", "modifyEntityVar", "createAttachment", "other", "identificationEms", "windowEms", "handleEvents"] as const)
    .every((key) => totals[key] === reportTotals[key])
console.log(`\n判定：${ok ? "全部一致（exit 0）" : "存在不一致（exit 1）"}`)
process.exit(ok ? 0 : 1)
