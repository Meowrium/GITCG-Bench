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
 * late-play — 「回合末零收益打出（late-play）」P0 读数的**计算内核**（2026-10-20 抽取）。
 *
 * 本模块由一次性分析脚本 `scripts/analysis/late-play/feasibility.ts` 抽出：
 * 脚本现在是**薄壳**（CLI 解析 + 落盘 + console），全部计算在这里；reflect 的
 * `# Late-play evidence` 证据段（`cli/late-play-section.ts`）也 import 这里。
 * 抽取的动机是纪律而不是洁癖：段渲染若另写一份读数逻辑，段里的数字与 CLI 报告会各自漂移，
 * 而 P4 要求「模型看到的读数 = 判据读数」。
 *
 * 依赖方向：本模块只依赖 `@gi-tcg/core` / `@gi-tcg/data` / 同包的
 * `card-face-table` 与 `cli/*-io` 装载设施，**不**依赖任何 CLI 装配层。
 */

import { readFile, readdir } from "node:fs/promises"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, resolve, basename, dirname } from "node:path"
import { CURRENT_VERSION, VERSIONS, deserializeGameStateLog, exposeState, type GameStateLogEntry, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  countEmCases,
  readEmChannel,
  type EmBatch,
  type EmChannelHeader,
} from "../../sandbox/em-channel.js"
import { buildCardFaceTable, type CardFaceDef } from "./card-face-table.js"
import { planStateSignature } from "./fields.js"
import { sigHashOf, type PlanTraceEntry, type PlanTraceFile } from "./trace.js"
import { formatRuleKey } from "./rule-key.js"
import { perspectiveSideOf } from "./perspective.js"
import { alignNoopCastActions } from "./cli/noop-cast-io.js"
import { listGameDirs, traceFileNameOf } from "./cli/chain-stats-io.js"

export type Side = 0 | 1

// ── 数据版本解析（2026-10-21：按 run 的 gv 取数，缺省回落 CURRENT_VERSION）──

/** 单版本的（引擎数据, 卡面事实表） */
export interface VersionAssets {
  version: Version
  data: ReturnType<typeof getData>
  table: ReturnType<typeof buildCardFaceTable>
}

const VERSION_ASSETS = new Map<string, VersionAssets>()

/** 版本串 → 白名单内的 `Version`（缺位/非法 ⇒ 回落 CURRENT_VERSION，不抛错） */
function resolveVersion(raw: string | undefined): Version {
  if (raw === undefined) return CURRENT_VERSION
  return (VERSIONS as readonly string[]).includes(raw) ? (raw as Version) : CURRENT_VERSION
}

/** 按版本取引擎数据与卡面事实表（进程内缓存） */
function assetsOfVersion(raw: string | undefined): VersionAssets {
  const version = resolveVersion(raw)
  const hit = VERSION_ASSETS.get(version)
  if (hit !== undefined) return hit
  const entry: VersionAssets = { version, data: getData(version), table: buildCardFaceTable({ gameVersion: version }) }
  VERSION_ASSETS.set(version, entry)
  return entry
}

// ── 通用小工具 ────────────────────────────────────────────────────────

async function readJson(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return null
  }
}

export function share(part: number, total: number): number | null {
  return total > 0 ? part / total : null
}

export function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

/** 数据包 `src` 目录（与 card-face-table 的 `dataSrcDirOf` 同口径的 monorepo 相对布局） */
const DATA_SRC_DIR = join(import.meta.dirname, "..", "..", "..", "..", "data", "src")

// ── ① A 类：事件牌窗口派生的静态覆盖率 ─────────────────────────────────

/** 事件牌一行的静态事实（全部机械可得） */
export interface EventCardRow {
  defId: number
  name: string | null
  /** `card-face-table` 的 `triggerDerived` 是否落键（= 抽牌/产骰/充能的产出口全在触发标记之后） */
  hasTriggerDerived: boolean
  triggerDerivedKinds: string[]
  /** 该卡生成什么（card-face-table 的 `creates`） */
  creates: string[]
  tags: string[]
  /** 源码块内出现 `.oneDuration()`（本轮结束失效 = 潜在的「本回合窗口」锚） */
  oneDuration: boolean
  /** 源码块内 `.duration(N)` 的字面量（升序去重） */
  durationLiterals: number[]
  sourceFile: string | null
  /** 引擎侧可入手（= 牌组可获得；false = 对局中生成的牌） */
  obtainable: boolean
}

/** 事件牌静态面的整体读数（含两条独立分母方法） */
export interface EventCardCoverage {
  gameVersion: string
  /**
   * **主分母**（方法 ①-a，引擎权威类型）：`getData(version).entities` 里
   * `type === "eventCard"` 的 defId 数。含对局内生成牌（`obtainable=false`）——
   * 「打出的牌」不限于牌组可获得者。
   */
  denominatorGetData: number
  /** 主分母里的牌组可获得子集（`obtainable=true`） */
  denominatorObtainable: number
  /** 方法 ①-b（**交叉核对**，不并入分母）：源码 `cards/event/**` 里 `card(<id>)` 的 defId 数 */
  denominatorSourceScan: number
  /** ①-b 认出、但引擎侧不是/没有该事件牌（逐条原因见 `sourceScanOnlyReasons`） */
  onlyInSourceScan: number[]
  sourceScanOnlyReasons: { defId: number; reason: string }[]
  /** ①-a 认出、而源码扫描未覆盖者（预期 = 对局内生成牌） */
  onlyInGetData: number[]
  /** 表里查不到的 defId（card-face-table 覆盖缺口） */
  missingInCardFace: number[]
  withTriggerDerived: number
  triggerDerivedShare: number | null
  /**
   * 能机械派生「是否存在本回合内触发窗口」的 defId 数。
   * **恒 0**：`CardFaceFacts` 无回合窗口事实（见模块头注释）；本键故意留成读数，
   * 供后续补 `duration` 派生位时翻转，而不是写死在注释里。
   */
  thisTurnWindowDerivable: number
  thisTurnWindowShare: number | null
  undecidableThisTurnWindow: number
  /** proxy（**不是**派生位）：源码块内 `.oneDuration()` / `.duration(N)` 的事件牌数 */
  proxyOneDuration: number
  proxyDurationLiteral: number
  proxyEither: number
  proxyEitherShare: number | null
  /** 牌组可获得子集（`obtainable=true`）上的同两个读数 */
  obtainable: { points: number; withTriggerDerived: number; proxyEither: number }
  rows: EventCardRow[]
}

/** 事件牌源码块（`card(<id>)` 到匹配 `.done()`）→ `.oneDuration()` / `.duration(N)` */
export interface SourceBlockFacts {
  defId: number
  oneDuration: boolean
  durationLiterals: number[]
}

function scanEventSourceBlocks(): SourceBlockFacts[] {
  const dir = join(DATA_SRC_DIR, "cards", "event")
  const out: SourceBlockFacts[] = []
  let files: string[]
  try {
    files = readdirSyncSafe(dir)
  } catch {
    return out
  }
  for (const file of files) {
    if (!file.endsWith(".ts")) continue
    let source: string
    try {
      source = readFileSyncSafe(join(dir, file))
    } catch {
      continue
    }
    const starts = [...source.matchAll(/\bcard\(\s*(\d+)\s*\)/g)]
    for (let i = 0; i < starts.length; i++) {
      const startIdx = starts[i].index!
      const nextStart = i + 1 < starts.length ? starts[i + 1].index! : source.length
      const doneIdx = source.indexOf(".done()", startIdx)
      const endIdx = doneIdx !== -1 && doneIdx < nextStart ? doneIdx + ".done()".length : nextStart
      const block = source.slice(startIdx, endIdx)
      const durations = [...block.matchAll(/\.duration\((\d+)\)/g)].map((m) => Number(m[1]))
      out.push({
        defId: Number(starts[i][1]),
        oneDuration: /\.oneDuration\(\)/.test(block),
        durationLiterals: [...new Set(durations)].sort((a, b) => a - b),
      })
    }
  }
  return out
}

// node:fs 的同步 API 只在本脚本的静态扫描里用（一次性分析脚本，不追求异步纯度）
function readdirSyncSafe(dir: string): string[] {
  return readdirSync(dir)
}

function readFileSyncSafe(path: string): string {
  return readFileSync(path, "utf-8")
}

function collectEventCoverage(table: ReturnType<typeof buildCardFaceTable>, data: ReturnType<typeof getData>): EventCardCoverage {
  const rows: EventCardRow[] = []
  const sourceScan = scanEventSourceBlocks()
  const sourceFacts = new Map<number, SourceBlockFacts>()
  for (const f of sourceScan) sourceFacts.set(f.defId, f)

  const getDataEventIds: number[] = []
  let denominatorObtainable = 0
  for (const [defId, def] of data.entities) {
    if (def.type !== "eventCard") continue
    getDataEventIds.push(defId)
    if (def.obtainable) denominatorObtainable++
  }
  getDataEventIds.sort((a, b) => a - b)

  const sourceEventIds = [...new Set(sourceScan.map((f) => f.defId))].sort((a, b) => a - b)
  const getDataSet = new Set(getDataEventIds)
  const sourceSet = new Set(sourceEventIds)
  const onlyInGetData = getDataEventIds.filter((id) => !sourceSet.has(id))
  const onlyInSourceScan = sourceEventIds.filter((id) => !getDataSet.has(id))
  // ①-b 的越界原因逐条归类（交叉核对必须可解释，不是「差 8 个」了事）
  const sourceScanOnlyReasons = onlyInSourceScan.map((defId) => {
    const def = data.entities.get(defId)
    if (def === undefined) {
      return { defId, reason: "defId 不在当前引擎数据里（该源码块被 .until() 版本门裁掉 / 旧版残留）" }
    }
    return { defId, reason: `引擎侧类型 = ${def.type}（不是 eventCard：该目录里也有 .support()/.weapon() 卡）` }
  })
  // 主分母 = 方法 ①-a（引擎权威类型）；①-b 只做交叉核对，不并入分母
  const unionIds = getDataEventIds

  const missingInCardFace: number[] = []
  for (const defId of unionIds) {
    const face: CardFaceDef | undefined = table.get(defId)
    if (face === undefined) missingInCardFace.push(defId)
    const src = sourceFacts.get(defId)
    rows.push({
      defId,
      name: table.nameOf?.(defId) ?? null,
      hasTriggerDerived: face?.triggerDerived !== undefined,
      triggerDerivedKinds: face?.triggerDerived === undefined
        ? []
        : (["draws", "dice", "energy"] as const).filter((k) => face.triggerDerived?.[k] === true),
      creates: face?.creates ?? [],
      tags: face?.tags ?? [],
      oneDuration: src?.oneDuration ?? false,
      durationLiterals: src?.durationLiterals ?? [],
      sourceFile: face?.sourceFile ?? null,
      obtainable: data.entities.get(defId)?.obtainable === true,
    })
  }

  const withTriggerDerived = rows.filter((r) => r.hasTriggerDerived).length
  const proxyOneDuration = rows.filter((r) => r.oneDuration).length
  const proxyDurationLiteral = rows.filter((r) => r.durationLiterals.length > 0).length
  const proxyEither = rows.filter((r) => r.oneDuration || r.durationLiterals.length > 0).length
  const obtainableRows = rows.filter((r) => r.obtainable)
  return {
    gameVersion: table.gameVersion,
    denominatorGetData: getDataEventIds.length,
    denominatorObtainable,
    denominatorSourceScan: sourceEventIds.length,
    onlyInGetData,
    onlyInSourceScan,
    sourceScanOnlyReasons,
    missingInCardFace,
    withTriggerDerived,
    triggerDerivedShare: share(withTriggerDerived, rows.length),
    // 本回合窗口派生：当前 CardFaceFacts 无该维度事实 ⇒ 可判定面为 0（读数，非注释）
    thisTurnWindowDerivable: 0,
    thisTurnWindowShare: share(0, rows.length),
    undecidableThisTurnWindow: rows.length,
    proxyOneDuration,
    proxyDurationLiteral,
    proxyEither,
    proxyEitherShare: share(proxyEither, rows.length),
    obtainable: {
      points: obtainableRows.length,
      withTriggerDerived: obtainableRows.filter((r) => r.hasTriggerDerived).length,
      proxyEither: obtainableRows.filter((r) => r.oneDuration || r.durationLiterals.length > 0).length,
    },
    rows,
  }
}

// ── ② 锚点旁档：依赖集（B 类第一合取项）────────────────────────────────

/** 锚点旁档的结构子集（`plans/<plan>.json.anchor.json`；`resourcePlan` 是散文，刻意按 unknown 读） */
export interface AnchorSidecar {
  path: string
  comboLines: number
  dependencyDefIds: number[]
  resourcePlanType: "string" | "object" | "array" | "missing"
  /** `resourcePlan` 的字符数（散文量级；用于说明「为何不可机械解码」） */
  resourcePlanChars: number | null
}

async function loadAnchorSidecar(path: string): Promise<AnchorSidecar | null> {
  const raw = await readJson(path)
  if (raw === null || typeof raw !== "object") return null
  const obj = raw as { comboLines?: unknown; resourcePlan?: unknown }
  const lines = Array.isArray(obj.comboLines) ? obj.comboLines : []
  const dependency = new Set<number>()
  for (const line of lines) {
    const req = (line as { requiredCardDefIds?: unknown }).requiredCardDefIds
    if (!Array.isArray(req)) continue
    for (const id of req) if (typeof id === "number") dependency.add(id)
  }
  const rp = obj.resourcePlan
  const resourcePlanType: AnchorSidecar["resourcePlanType"] = typeof rp === "string"
    ? "string"
    : Array.isArray(rp)
      ? "array"
      : rp === undefined
        ? "missing"
        : "object"
  return {
    path,
    comboLines: lines.length,
    dependencyDefIds: [...dependency].sort((a, b) => a - b),
    resourcePlanType,
    resourcePlanChars: typeof rp === "string" ? rp.length : null,
  }
}

/** 在 run 目录的 `../plans/`（及其模型子目录）里按 planId 找计划文件，再取同名 `.anchor.json` */
async function resolvePlanAndAnchor(runDir: string, planId: string | null): Promise<{ planPath: string | null; anchor: AnchorSidecar | null; searched: string[] }> {
  const searched: string[] = []
  if (planId === null || planId === "") return { planPath: null, anchor: null, searched }
  const runRoot = dirname(resolve(runDir))
  const roots = [join(dirname(runRoot), "plans"), join(runRoot, "plans")]
  for (const root of roots) {
    if (!existsSync(root)) continue
    searched.push(root)
    const candidates: string[] = []
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".json") && !entry.name.endsWith(".anchor.json")) {
        candidates.push(join(root, entry.name))
      } else if (entry.isDirectory()) {
        const sub = join(root, entry.name)
        for (const inner of await readdir(sub, { withFileTypes: true })) {
          if (inner.isFile() && inner.name.endsWith(".json") && !inner.name.endsWith(".anchor.json")) {
            candidates.push(join(sub, inner.name))
          }
        }
      }
    }
    for (const candidate of candidates) {
      const plan = await readJson(candidate)
      if (plan === null || typeof plan !== "object") continue
      if ((plan as { planId?: unknown }).planId !== planId) continue
      const anchorPath = `${candidate}.anchor.json`
      const anchor = existsSync(anchorPath) ? await loadAnchorSidecar(anchorPath) : null
      return { planPath: candidate, anchor, searched }
    }
  }
  return { planPath: null, anchor: null, searched }
}

// ── ③ W(k)：变异增量流（主口径）+ 快照差分（降级口径）─────────────────

/** 一局的变异流可用性（流为空 = W(k) 主口径整局不可得，不是「W=0」） */
export interface MutationStreamAvailability {
  batches: number
  nonEmptyBatches: number
  mutations: number
  available: boolean
}

/**
 * 一局的 EM 通道可用性 + 体积读数（`game_state_log.json` 的 `x` / `xs`）。
 * 旧产物（无 `xs`）⇒ `present: false`：整腿 n/a，**不冒充 0 命中**。
 */
export interface EmChannelAvailability {
  present: boolean
  schema: string | null
  side: number | null
  /** 有 EM 的批数（= 带 `x` 的条目数） */
  batches: number
  /** EM 条数（读侧独立重数） */
  mutations: number
  /** 逐 case 计数（读侧独立重数） */
  cases: Record<string, number>
  /** 逐 case 计数（写端 `xs.header.cases` 自报；旧产物/无 header ⇒ 空） */
  casesWrite: Record<string, number>
  /** 写端 header.cases 与读侧重数逐值一致 */
  casesAgree: boolean
  /** 写端 header 的 batches/mutations 与读侧重数一致 */
  headerAgree: boolean
  /** 写端自报：批数 / EM 条数（旧产物 ⇒ 0） */
  headerBatches: number
  headerMutations: number
  /** 最后一个暂停点之后的 EM 条数（应为 0） */
  trailing: number
  /** 没有 `x` 的条目数（应与 emptyMutationEntries 相等：`x` 存在 ⟺ `e` 非空） */
  entriesWithoutBatch: number
  emptyMutationEntries: number
  /** 落盘文件字节数 */
  stateLogBytes: number
  /** 通道 store 的 JSON 字节数（体积归属：通道自身载荷） */
  payloadBytes: number
}

/** `game_state_log.json` 的落盘字节数（读不到 ⇒ 0，不抛错） */
function stateLogBytesOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** 单局的实体视图（快照差分口径用；只取归属需要的字段） */
export interface SnapshotEntity {
  id: number
  defId: number
  usage: number | null
}

export interface SideSnapshot {
  roundNumber: number
  supports: SnapshotEntity[]
  summons: SnapshotEntity[]
  combatStatuses: SnapshotEntity[]
  characterAttachments: SnapshotEntity[]
  oppTotalHp: number
  ownEnergy: number
}

function usageOf(variables: unknown): number | null {
  if (variables === null || typeof variables !== "object") return null
  const usage = (variables as Record<string, unknown>).usage
  return typeof usage === "number" ? usage : null
}

function entityOf(raw: { id: number; definition: { id: number }; variables: unknown }): SnapshotEntity {
  return { id: raw.id, defId: raw.definition.id, usage: usageOf(raw.variables) }
}

function sideSnapshotOf(entry: GameStateLogEntry, side: Side): SideSnapshot {
  const me = entry.state.players[side]
  const opp = entry.state.players[side === 0 ? 1 : 0]
  const attachments: SnapshotEntity[] = []
  for (const ch of me.characters) {
    for (const att of ch.entities) attachments.push(entityOf(att as unknown as { id: number; definition: { id: number }; variables: unknown }))
  }
  let oppTotalHp = 0
  for (const ch of opp.characters) oppTotalHp += Math.max(0, ch.variables.health ?? 0)
  const activeId = me.activeCharacterId
  const active = me.characters.find((ch) => ch.id === activeId)
  return {
    roundNumber: entry.state.roundNumber,
    supports: me.supports.map((e) => entityOf(e)),
    summons: me.summons.map((e) => entityOf(e)),
    combatStatuses: me.combatStatuses.map((e) => entityOf(e)),
    characterAttachments: attachments,
    oppTotalHp,
    ownEnergy: active?.variables.energy ?? 0,
  }
}

function boardEntities(snapshot: SideSnapshot): SnapshotEntity[] {
  return [...snapshot.supports, ...snapshot.summons, ...snapshot.combatStatuses, ...snapshot.characterAttachments]
}

/** 该卡能派生出哪些 defId 的实体（support/equipment 自身同 defId；召唤物/状态经句柄与链级 id） */
function derivableEntityDefIds(table: ReturnType<typeof buildCardFaceTable>, defId: number, cardKind: string): number[] {
  const out = new Set<number>()
  const face = table.get(defId)
  if (cardKind === "support" || cardKind === "equipment") out.add(defId)
  if (face?.creates.includes("support") === true || face?.creates.includes("attachment") === true) out.add(defId)
  for (const handle of table.resolveSummonHandles?.(defId) ?? []) {
    if (handle.defId !== undefined) out.add(handle.defId)
  }
  for (const id of face?.grantsStatusIds ?? []) out.add(id)
  return [...out]
}

/** 降级口径的一次读数（**不做源归属**，见模块头注释） */
export interface SnapshotLegResult {
  /** 该卡派生实体实例在本回合窗口内的 usage 递减次数 */
  usageDecrements: number
  /** 派生实体实例 id（打出后新出现者） */
  createdInstanceIds: number[]
  /** 窗口内对手总血量下降（本侧视角背景量，不进 W） */
  oppHpLoss: number
  /** 窗口内有可观测增量（掉血 / 场面增 / 充能增） */
  anyObservable: boolean
}

function snapshotLegOf(
  snapshots: readonly SideSnapshot[],
  beforeIndex: number,
  roundEndIndex: number,
  derivedDefIds: readonly number[],
): SnapshotLegResult | null {
  if (derivedDefIds.length === 0) return null
  const derivedSet = new Set(derivedDefIds)
  const before = snapshots[beforeIndex]
  const beforeIds = new Set(boardEntities(before).map((e) => e.id))
  const created = new Set<number>()
  for (let i = beforeIndex + 1; i <= roundEndIndex; i++) {
    for (const e of boardEntities(snapshots[i])) {
      if (!beforeIds.has(e.id) && derivedSet.has(e.defId)) created.add(e.id)
    }
  }
  if (created.size === 0) {
    return { usageDecrements: 0, createdInstanceIds: [], oppHpLoss: before.oppTotalHp - snapshots[roundEndIndex].oppTotalHp, anyObservable: before.oppTotalHp - snapshots[roundEndIndex].oppTotalHp > 0 }
  }
  const lastUsage = new Map<number, number>()
  let decrements = 0
  for (let i = beforeIndex + 1; i <= roundEndIndex; i++) {
    for (const e of boardEntities(snapshots[i])) {
      if (!created.has(e.id) || e.usage === null) continue
      const prev = lastUsage.get(e.id)
      if (prev !== undefined && e.usage < prev) decrements += prev - e.usage
      lastUsage.set(e.id, e.usage)
    }
  }
  const oppHpLoss = before.oppTotalHp - snapshots[roundEndIndex].oppTotalHp
  const boardDelta = boardEntities(snapshots[roundEndIndex]).length - boardEntities(before).length
  const energyDelta = snapshots[roundEndIndex].ownEnergy - before.ownEnergy
  return {
    usageDecrements: decrements,
    createdInstanceIds: [...created].sort((a, b) => a - b),
    oppHpLoss,
    anyObservable: oppHpLoss > 0 || boardDelta > 0 || energyDelta > 0,
  }
}

/**
 * **独立实现**（自检③）：与 `snapshotLegOf` 同口径、不同遍历顺序——先为每个派生实例
 * 取整段 usage 序列，再数相邻下降量。两法不共享代码路径（只共享 `boardEntities`）。
 */
function snapshotLegIndependent(
  snapshots: readonly SideSnapshot[],
  beforeIndex: number,
  roundEndIndex: number,
  derivedDefIds: readonly number[],
): number {
  const derivedSet = new Set(derivedDefIds)
  const beforeIds = new Set(boardEntities(snapshots[beforeIndex]).map((e) => e.id))
  const created = new Set<number>()
  for (let i = roundEndIndex; i > beforeIndex; i--) {
    for (const e of boardEntities(snapshots[i])) {
      if (!beforeIds.has(e.id) && derivedSet.has(e.defId)) created.add(e.id)
    }
  }
  let total = 0
  for (const id of created) {
    const series: (number | null)[] = []
    for (let i = beforeIndex + 1; i <= roundEndIndex; i++) {
      const found = boardEntities(snapshots[i]).find((e) => e.id === id)
      series.push(found === undefined ? null : found.usage)
    }
    let prev: number | null = null
    for (const value of series) {
      if (value === null) continue
      if (prev !== null && value < prev) total += prev - value
      prev = value
    }
  }
  return total
}

// ── 主口径归属链：实例级（真流）/ 旧链（仅空流降级）────────────────────
//
// 两条链**互斥**，且双向断言（`assertAttributionDiscipline`）：
//   - 真流可用 ⇒ 只许实例级链；走了旧链 = 抛错；
//   - 整局流全空 ⇒ 只许旧链；走了实例级链 = 抛错。
//
// 「实例级」的硬约束：效果事件的归属只认 entityId（打出物实例 + 窗口内新建的派生实例），
// defId 只用于两件事——(a) 在日志里定位「这次打出/落位」是哪一张；(b) 认出「窗口内新建的
// 派生实例属于该卡可派生集合」。**不得**把「同 defId 的实例」当作同源（镜像自比对局里双方
// 持同一套牌，定义级归属会串味）。空流降级链按此约束无法量到效果，故只在流不可用时运行。

/** 变异事件的宽松读取面（只取归属需要的字段；core 侧类型见 `Mutation` 联合） */
export interface MutationLike {
  type: string
  reason?: string
  state?: { id?: number }
  oldState?: { id?: number; definition?: { id?: number; type?: string } }
  target?: { id?: number; cardId?: number; type?: string; who?: number }
  from?: { type?: string; who?: number }
  value?: { id?: number; definition?: { id?: number } }
  varName?: string
  direction?: string | null
  damageEvent?: { damageInfo?: { source?: { id?: number; definition?: { id?: number } }; value?: number } }
}

function mutationOf(raw: unknown): MutationLike {
  return raw as MutationLike
}

function sideInfoOf(who: unknown): number | null {
  return typeof who === "number" ? who : null
}

/** 打出物实例的识别结果（实例级） */
export interface CardInstanceIdentification {
  id: number | null
  /** 认出方式：eventCardPlayed / eventCardPlayNoEffect / moveEntity:createSupport / moveEntity:equip */
  basis: string | null
  /** 窗口内同 defId 的候选条数（镜像自比对局里对手会打同一张牌） */
  candidates: number
  /** 选中候选的侧属校验：true = 本侧；null = 日志缺 `who`（不可校验）；false = 只找到对手实例 */
  sideMatch: boolean | null
}

/**
 * 认出打出物实例（**实例级**；defId 仅用于定位「哪一张被打出/落位」）。
 * 候选可能多于一个——实测本批 226 个点里 32 个点的窗口含对手对同一 defId 的落位变异，
 * 故优先取 `who === side` 的候选；`who` 缺失时退回首个候选并把 `sideMatch` 记 `null`。
 */
function identifyCardInstance(
  windowEntries: readonly GameStateLogEntry[],
  defId: number,
  side: Side,
): CardInstanceIdentification {
  const candidates: { id: number; basis: string; who: number | null }[] = []
  for (const entry of windowEntries) {
    for (const raw of entry.mutations ?? []) {
      const m = mutationOf(raw)
      if (
        m.type === "removeEntity"
        && (m.reason === "eventCardPlayed" || m.reason === "eventCardPlayNoEffect")
        && m.oldState?.definition?.id === defId
        && typeof m.oldState.id === "number"
      ) {
        candidates.push({ id: m.oldState.id, basis: m.reason, who: sideInfoOf(m.from?.who) })
      }
      if (
        m.type === "moveEntity"
        && (m.reason === "createSupport" || m.reason === "equip")
        && m.value?.definition?.id === defId
        && m.from?.type === "hands"
        && (m.target?.type === "supports" || m.target?.type === "characters")
        && typeof m.value.id === "number"
      ) {
        candidates.push({
          id: m.value.id,
          basis: `moveEntity:${m.reason}`,
          who: sideInfoOf(m.target?.who ?? m.from?.who),
        })
      }
    }
  }
  if (candidates.length === 0) return { id: null, basis: null, candidates: 0, sideMatch: null }
  const own = candidates.find((c) => c.who === null || c.who === side)
  const chosen = own ?? candidates[0]
  return {
    id: chosen.id,
    basis: chosen.basis,
    candidates: candidates.length,
    sideMatch: chosen.who === null ? null : chosen.who === side,
  }
}

/** W(k) 主口径的一次读数（两条链共用一个结果形状，`basis` 标出走了哪条） */
export interface MutationLegResult {
  basis: "instance-attribution" | "legacy-empty-stream-only"
  cardInstanceId: number | null
  cardInstanceBasis: string | null
  cardInstanceSideMatch: boolean | null
  identificationCandidates: number
  /** 窗口内认出的派生实例 id（createEntity / createAttachment） */
  derivedInstanceIds: number[]
  /** 以 owned 实例为**对象**的变异条数（剔除认出卡实例自身的 remove/move） */
  objectSideEvents: number
  /** 以 owned 实例为**源**的 `pushPhaseDamageLog` 条数 */
  sourceSideEvents: number
  /** 以 owned 实例为源的伤害数值合计（背景量，不进 W） */
  damageValueFromOwned: number
  /** owned 实例上的 `modifyEntityVar(varName=usage, direction=decrease)` 条数（= objectSide 的子集） */
  usageDecrements: number
  /** W(k) = objectSideEvents + sourceSideEvents */
  attributedMutations: number
  /** 机制子集：识别打出物时命中 `removeEntity(reason=eventCardPlayNoEffect)` */
  engineNoEffect: boolean
  /** 实例未认出时退回 defId 读到的 noEffect 条数（诊断，正常应为 0） */
  engineNoEffectByDefFallback: boolean
}

/**
 * **实例级归属链**（真流唯一允许的主口径）。调用前提 = 该局变异流可用（非空批 > 0）；
 * 空流上调用即抛错（那条路只许走 `legacyMutationLegOf`）。
 */
function instanceMutationLegOf(
  entries: readonly GameStateLogEntry[],
  beforeIndex: number,
  roundEndIndex: number,
  defId: number,
  side: Side,
  derivedDefIds: readonly number[],
  streamAvailable: boolean,
): MutationLegResult {
  if (!streamAvailable) {
    throw new Error("[late-play-feasibility] 变异流不可用却走了实例级归属链：空流降级必须走 legacy-empty-stream-only")
  }
  const windowEntries = entries.slice(beforeIndex + 1, roundEndIndex + 1)
  const ident = identifyCardInstance(windowEntries, defId, side)
  const derivedSet = new Set(derivedDefIds)
  const owned = new Set<number>()
  if (ident.id !== null) owned.add(ident.id)
  const derivedIds: number[] = []
  for (const entry of windowEntries) {
    for (const raw of entry.mutations ?? []) {
      const m = mutationOf(raw)
      if (m.type === "createEntity") {
        const value = m.value as { id?: number; definition?: { id?: number } } | undefined
        if (typeof value?.id !== "number" || typeof value.definition?.id !== "number") continue
        if (!derivedSet.has(value.definition.id)) continue
        const who = sideInfoOf(m.target?.who)
        if (who !== null && who !== side) continue
        derivedIds.push(value.id)
        owned.add(value.id)
      } else if (m.type === "createAttachment") {
        if (ident.id === null || m.target?.cardId !== ident.id) continue
        if (typeof m.value?.id !== "number") continue
        const who = sideInfoOf(m.target?.who)
        if (who !== null && who !== side) continue
        derivedIds.push(m.value.id)
        owned.add(m.value.id)
      }
    }
  }
  let objectSideEvents = 0
  let sourceSideEvents = 0
  let damageValueFromOwned = 0
  let usageDecrements = 0
  for (const entry of windowEntries) {
    for (const raw of entry.mutations ?? []) {
      const m = mutationOf(raw)
      // 认出卡实例自身的那两条变异不计入归属（否则任何卡都至少「有 1 次效果」）
      const isIdentificationMutation =
        (m.type === "moveEntity" && ident.id !== null && m.value?.id === ident.id)
        || (m.type === "removeEntity" && ident.id !== null && m.oldState?.id === ident.id)
      const touched = [m.state?.id, m.oldState?.id, m.target?.id, m.value?.id]
      if (!isIdentificationMutation && touched.some((id) => typeof id === "number" && owned.has(id))) {
        objectSideEvents++
      }
      if (
        m.type === "modifyEntityVar"
        && m.varName === "usage"
        && m.direction === "decrease"
        && typeof m.state?.id === "number"
        && owned.has(m.state.id)
      ) {
        usageDecrements++
      }
      if (m.type !== "pushPhaseDamageLog") continue
      const info = m.damageEvent?.damageInfo
      if (info === undefined) continue
      const sourceId = (info.source as { id?: number } | undefined)?.id
      if (typeof sourceId === "number" && owned.has(sourceId)) {
        sourceSideEvents++
        damageValueFromOwned += typeof info.value === "number" ? info.value : 0
      }
    }
  }
  // 机制子集：引擎自述「这张牌打出没有任何效果」＝识别时命中的 removeEntity 原因
  const engineNoEffect = ident.basis === "eventCardPlayNoEffect"
  let engineNoEffectByDefFallback = false
  if (ident.id === null) {
    for (const entry of windowEntries) {
      for (const raw of entry.mutations ?? []) {
        const m = mutationOf(raw)
        if (m.type === "removeEntity" && m.reason === "eventCardPlayNoEffect" && m.oldState?.definition?.id === defId) {
          engineNoEffectByDefFallback = true
        }
      }
    }
  }
  return {
    basis: "instance-attribution",
    cardInstanceId: ident.id,
    cardInstanceBasis: ident.basis,
    cardInstanceSideMatch: ident.sideMatch,
    identificationCandidates: ident.candidates,
    derivedInstanceIds: [...new Set(derivedIds)].sort((a, b) => a - b),
    objectSideEvents,
    sourceSideEvents,
    damageValueFromOwned,
    usageDecrements,
    attributedMutations: objectSideEvents + sourceSideEvents,
    engineNoEffect,
    engineNoEffectByDefFallback,
  }
}

/**
 * EM 通道（`game_state_log.json` 的 `x` 字段）的一次读数。
 *
 * 归属纪律与 `instanceMutationLegOf` **同一套**：只认实例（entityId / cardId），
 * `who` / defId 不参与效果归属。`owned` 集由调用方从 `e` 链传进来（认出打出物实例 +
 * 派生实例），本函数只做「这条 EM 的源/对象 id 是否落在 owned 里」的判定。
 */
export interface EmChannelLegResult {
  /** 该局是否有通道数据（旧产物 ⇒ false，此时所有计数记 0 并标 n/a 口径） */
  available: boolean
  /** 窗口内 EM 总条数（**区间上界**，不是归属：窗口里的 EM 含对手与引擎协议事件） */
  windowEms: number
  /** 窗口内 `handleEvent`（事件触发 open+close）条数：通道①的可观测面，**无源 id ⇒ 不归属** */
  windowHandleEvents: number
  /** wEm 主读数 = 源/对象 id ∈ owned 的 EM 条数（已剔除认出卡实例自身的那条） */
  attributed: number
  /** ├ 通道②：`skillUsed`（`callerId` = 卡实例 id；附属触发时即所属卡） */
  skillUsed: number
  /** ├ `damage` 的**伤害**部分（`healKind = NOT_A_HEAL`，`sourceId`） */
  damage: number
  /** ├ `damage` 的**治疗**部分（`healKind ≠ NOT_A_HEAL`；同一个 case 里混着治疗，见 CHANNEL.md） */
  heal: number
  /** ├ `modifyEntityVar`（`entityId`） */
  modifyEntityVar: number
  /** ├ `createAttachment`（`masterCardId`） */
  createAttachment: number
  /** └ 其余 case 命中的条数（moveEntity / removeEntity / applyAura / transformDefinition 等） */
  other: number
  /** 认出卡实例自身的那条 EM（moveEntity / removeEntity），已从 `attributed` 剔除 */
  identificationEms: number
}

const EMPTY_EM_LEG: EmChannelLegResult = {
  available: false,
  windowEms: 0,
  windowHandleEvents: 0,
  attributed: 0,
  skillUsed: 0,
  damage: 0,
  heal: 0,
  modifyEntityVar: 0,
  createAttachment: 0,
  other: 0,
  identificationEms: 0,
}

/** 一条 EM 的「源 / 对象 id」集合（按 case 取值；未知 case ⇒ 空集 = 不可归属） */
function emOwnerIdsOf(caseName: string, value: Record<string, unknown>): number[] {
  const num = (v: unknown): number[] => (typeof v === "number" ? [v] : [])
  const idIn = (v: unknown): number[] => {
    if (v === null || typeof v !== "object") return []
    const raw = (v as { id?: unknown }).id
    return typeof raw === "number" ? [raw] : []
  }
  switch (caseName) {
    case "skillUsed":
      return num(value.callerId)
    case "damage":
      return num(value.sourceId)
    case "modifyEntityVar":
      return num(value.entityId)
    case "createAttachment":
      // masterCardId = 附属所属的卡实例；attachment 自身是新实例（不算卡实例）
      return [...num(value.masterCardId), ...idIn(value.attachment)]
    case "createEntity":
      return [...idIn(value.entity), ...num(value.masterCharacterId)]
    case "moveEntity":
      return [...idIn(value.entity), ...num(value.toMasterCharacterId)]
    case "removeEntity":
      return idIn(value.entity)
    case "applyAura":
      return num(value.targetId)
    case "transformDefinition":
      return num(value.entityId)
    default:
      return []
  }
}

/**
 * **EM 通道窗口归属**（D4 的两条 A 类判据通道在这里汇合；导出仅供单测，生产调用点只有本模块）。
 *
 * 通道 1「非伤害效果触发事件」= `damage`(healKind≠0 → 治疗) / `modifyEntityVar`(挂状态) /
 * `createAttachment`(挂附属) / `createEntity` / `applyAura` 等以**打出卡实例**为源或对象的 EM；
 * 通道 2「状态/召唤物触发技能使用事件」= `skillUsed`，按 `callerId` 归到附属所属的卡实例
 * （引擎 `skill_executor` 对附属触发写的就是卡实例 id）。
 *
 * `available = false`（该局没有 `x`/`xs`，即旧产物或通道关的批）⇒ 返回全 0 且 `available: false`，
 * 上层据此把读数标 n/a 而不是 0 —— 「缺通道」与「通道在但本回合没效果」是两件事。
 */
export function emChannelLegOf(
  batches: readonly (EmBatch | null)[],
  beforeIndex: number,
  roundEndIndex: number,
  cardInstanceId: number | null,
  derivedInstanceIds: readonly number[],
  available: boolean,
): EmChannelLegResult {
  if (!available) return EMPTY_EM_LEG
  const owned = new Set<number>()
  if (cardInstanceId !== null) owned.add(cardInstanceId)
  for (const id of derivedInstanceIds) owned.add(id)
  let windowEms = 0
  let windowHandleEvents = 0
  let attributed = 0
  let skillUsed = 0
  let damage = 0
  let heal = 0
  let modifyEntityVar = 0
  let createAttachment = 0
  let other = 0
  let identificationEms = 0
  for (let i = beforeIndex + 1; i <= roundEndIndex; i++) {
    const batch = batches[i] ?? null
    if (batch === null) continue
    for (const em of batch) {
      const oneof = (em as { mutation?: { $case?: string; value?: Record<string, unknown> } } | undefined)?.mutation
      const caseName = oneof?.$case
      if (caseName === undefined) continue
      windowEms++
      if (caseName === "handleEvent") {
        windowHandleEvents++
        continue
      }
      const value = (oneof?.value ?? {}) as Record<string, unknown>
      const ownerIds = emOwnerIdsOf(caseName, value)
      if (ownerIds.length === 0 || cardInstanceId === null) continue
      // 认出卡实例自身的那条（move/remove）：与 `e` 链同一剔除纪律
      const touchesCardItself = ownerIds.includes(cardInstanceId)
      const touchesOwned = ownerIds.some((id) => owned.has(id))
      if (!touchesOwned) continue
      if (touchesCardItself && (caseName === "moveEntity" || caseName === "removeEntity")) {
        identificationEms++
        continue
      }
      attributed++
      switch (caseName) {
        case "skillUsed":
          skillUsed++
          break
        case "damage": {
          // 引擎把治疗也发成 `damage` case（`mutator.ts` 的 heal 分支，healKind ≠ NOT_A_HEAL）
          const healKind = typeof value.healKind === "number" ? value.healKind : 0
          if (healKind === 0) damage++
          else heal++
          break
        }
        case "modifyEntityVar":
          modifyEntityVar++
          break
        case "createAttachment":
          createAttachment++
          break
        default:
          other++
          break
      }
    }
  }
  return {
    available: true,
    windowEms,
    windowHandleEvents,
    attributed,
    skillUsed,
    damage,
    heal,
    modifyEntityVar,
    createAttachment,
    other,
    identificationEms,
  }
}

/**
 * **旧链**（`legacy-empty-stream-only`）：只允许在整局变异流全空时运行。
 * 归属 = `removeEntity(eventCardPlayed)` 取实例 → `createAttachment(target.cardId)` 取派生
 * → 这些实例上的后续变异。真流上调用即抛错——它是为「流为空」的降级路径所写，真流上会给出
 * 「事件牌恒 1（= 自身 remove）/ 持续物恒 0」的伪读数。
 */
function legacyMutationLegOf(
  entries: readonly GameStateLogEntry[],
  beforeIndex: number,
  roundEndIndex: number,
  defId: number,
  streamAvailable: boolean,
): MutationLegResult {
  if (streamAvailable) {
    throw new Error(
      "[late-play-feasibility] 启动断言失败：变异流可用却走了旧归属链（legacy-empty-stream-only）。"
      + "真流必须走实例级归属链 instanceMutationLegOf",
    )
  }
  const windowEntries = entries.slice(beforeIndex + 1, roundEndIndex + 1)
  let cardInstanceId: number | null = null
  for (const entry of windowEntries) {
    for (const mutation of entry.mutations ?? []) {
      if (mutation.type !== "removeEntity") continue
      if (mutation.reason !== "eventCardPlayed") continue
      const oldState = mutation.oldState as { id?: unknown; definition?: { id?: unknown } }
      if (oldState.definition?.id !== defId) continue
      if (typeof oldState.id === "number") cardInstanceId = oldState.id
    }
    if (cardInstanceId !== null) break
  }
  const owned = new Set<number>()
  if (cardInstanceId !== null) owned.add(cardInstanceId)
  let attributed = 0
  for (const entry of windowEntries) {
    for (const mutation of entry.mutations ?? []) {
      if (mutation.type === "createAttachment") {
        const target = mutation.target as { cardId?: unknown }
        if (cardInstanceId !== null && target.cardId === cardInstanceId) {
          attributed++
          owned.add(mutation.value.id)
          continue
        }
      }
      const stateId = (mutation as { state?: { id?: unknown }; oldState?: { id?: unknown } }).state?.id
        ?? (mutation as { oldState?: { id?: unknown } }).oldState?.id
      if (typeof stateId === "number" && owned.has(stateId)) attributed++
    }
  }
  return {
    basis: "legacy-empty-stream-only",
    cardInstanceId,
    cardInstanceBasis: cardInstanceId === null ? null : "eventCardPlayed",
    cardInstanceSideMatch: null,
    identificationCandidates: cardInstanceId === null ? 0 : 1,
    derivedInstanceIds: [],
    objectSideEvents: attributed,
    sourceSideEvents: 0,
    damageValueFromOwned: 0,
    usageDecrements: 0,
    attributedMutations: attributed,
    // 空流上 noEffect 不可观测（没有任何变异可读），不冒充 0 命中
    engineNoEffect: false,
    engineNoEffectByDefFallback: false,
  }
}

/**
 * 启动断言（① 的验收前置）：两条链的适用条件双向互斥，违反即抛错。
 * 在写产物**之前**执行，避免「伪读数落盘后没人发现」。
 */
function assertAttributionDiscipline(games: readonly GameRow[], points: readonly PointRow[]): void {
  const liveGames = new Set(
    games.filter((g) => g.mutationAvailability.available).map((g) => `${g.runLabel}/${g.game}`),
  )
  const legacyOnLive = points.filter(
    (p) => p.wMutationBasis === "legacy-empty-stream-only" && liveGames.has(`${p.runLabel}/${p.game}`),
  )
  if (legacyOnLive.length > 0) {
    const sample = legacyOnLive.slice(0, 5).map((p) => `${p.runLabel}/${p.game}#${p.seq}`).join(", ")
    throw new Error(
      `[late-play-feasibility] 启动断言失败：${legacyOnLive.length} 个点所在局变异流可用却走了旧归属链（例：${sample}）`,
    )
  }
  const instanceOnEmpty = points.filter(
    (p) => p.wMutationBasis === "instance-attribution" && !liveGames.has(`${p.runLabel}/${p.game}`),
  )
  if (instanceOnEmpty.length > 0) {
    throw new Error(
      `[late-play-feasibility] 启动断言失败：${instanceOnEmpty.length} 个点所在局变异流为空却走了实例级归属链`,
    )
  }
}


// ── ④ 逐局主循环 ──────────────────────────────────────────────────────

/** 一个 playCard 决策点的一行读数（= 报告里「逐局实例清单」的条目） */
export interface PointRow {
  runLabel: string
  game: string
  seq: number
  round: number
  turn: number
  defId: number
  cardName: string | null
  cardKind: string | null
  rule: string
  triggerDerivedKinds: string[]
  /** A 类：本回合窗口可派生？（当前恒 false，理由见模块头注释） */
  aWindowDerivable: boolean
  /**
   * W(k) 主口径 = **对象侧 + 源侧**（实例级归属；见模块头注释）。
   * 旧链降级时该值为旧链读数（空流恒 0），并由 `wMutationBasis` 标记路径。
   */
  wMutation: number
  /** 走了哪条归属链；`instance-attribution` = 真流实例级，`legacy-empty-stream-only` = 空流降级 */
  wMutationBasis: "instance-attribution" | "legacy-empty-stream-only"
  /** W(k) 的对象侧：窗口内以 owned 实例为对象的变异条数 */
  wMutationObjectSide: number
  /** W(k) 的源侧：窗口内以 owned 实例为源的伤害事件条数 */
  wMutationSourceSide: number
  /** owned 实例上的 usage 递减条数（objectSide 的子集） */
  wMutationUsageDecrement: number
  /** 认出打出物实例的 entityId（实例级归属的主键） */
  wMutationCardInstanceId: number | null
  /** 认出方式：eventCardPlayed / eventCardPlayNoEffect / moveEntity:createSupport / moveEntity:equip */
  wMutationCardInstanceBasis: string | null
  /** 侧属校验：true = 本侧实例；null = 日志缺 `who`；false = 只找到对手实例 */
  wMutationCardInstanceSideMatch: boolean | null
  /** 窗口内同 defId 的识别候选条数（镜像局对手会打同一张牌） */
  wMutationIdentificationCandidates: number
  /** 窗口内认出的派生实例 id（createEntity / createAttachment） */
  wMutationDerivedInstanceIds: number[]
  /**
   * 机制子集读数（**不是** A 类时机判定）：引擎自述「这张牌打出没有任何效果」
   * = `removeEntity(reason="eventCardPlayNoEffect")`，在认出打出物实例时命中。
   */
  engineNoEffect: boolean
  /** W(k) 降级口径（快照差分，派生实体 usage 递减）；`null` = 该卡无可派生实体 */
  wSnapshot: number | null
  wSnapshotBasis: "entity-usage" | "no-derivable-entity"
  createdInstanceIds: number[]
  /** B 类第一合取项（锚点依赖集）；`null` = 无锚点（n/a） */
  inDependencySet: boolean | null
  cSupportFull: boolean
  /**
   * 自检②：同一判据的**独立复算**——supports 计数改读 `exposeState` 的
   * `player[side].support.length`（主路径读 core `state.players[side].supports`），
   * 两条访问器路径不同，读数应恒等。
   */
  cSupportFullView: boolean
  /**
   * 自检③：W(k) 降级口径的**独立复算**——先把每个派生实例的 usage 序列整段取样，
   * 再数相邻下降量（主路径是边扫边记 lastUsage 的增量式）。两法应恒等。
   */
  wSnapshotAlt: number | null
  // ── ④ EM 归档通道（`x` 字段；V3 新增腿）───────────────────────────────
  /** 该局有通道数据且认出了卡实例（否则整腿不可用，各读数记 0 且不当 0 命中解读） */
  emChannelAvailable: boolean
  /**
   * 通道主读数 = 窗口内「源 / 对象 id ∈ owned 实例集」的 EM 条数（实例级归属，
   * 剔除认出卡实例自身的 move/remove）。**与 `wMutation` 并列、不并入**：两者读的是
   * 两条不同的引擎队列（`e` = pause 队列，`wEm` = notify 队列）。
   */
  wEm: number
  /** ├ 通道②：`skillUsed`（`callerId` = 卡实例 id；状态/召唤物/装备触发时即所属卡） */
  wEmSkillUsed: number
  /** ├ `damage` 的伤害部分（`healKind=NOT_A_HEAL`，`sourceId`） */
  wEmDamage: number
  /** ├ `damage` 的治疗部分（`healKind≠NOT_A_HEAL`；引擎同一个 case 混装，单列） */
  wEmHeal: number
  /** ├ `modifyEntityVar`（`entityId`） */
  wEmModifyEntityVar: number
  /** ├ `createAttachment`（`masterCardId`） */
  wEmCreateAttachment: number
  /** └ 其余命中 case（moveEntity / removeEntity / applyAura / transformDefinition 等） */
  wEmOther: number
  /** 被剔除的「认出卡实例自身」EM 条数（口径透明度） */
  wEmIdentificationEms: number
  /** 同窗口 EM 总条数：**区间上界**（含对手与协议事件），不是归属 */
  wEmWindowEms: number
  /** 同窗口 `handleEvent` 条数（通道①的可观测面；无源 id ⇒ 不归属） */
  wEmHandleEvents: number
  evidence: string
}

export interface GameRow {
  runLabel: string
  game: string
  /** 本局实际用的数据版本（`gv`；缺位回落 CURRENT_VERSION） */
  gameVersion: Version
  result: string | null
  rounds: number | null
  side: Side
  entries: number
  aligned: number
  unmatched: number
  playCardPoints: number
  /** 自检①：trace 里 `playCard` 的**原始**条数（不做快照对齐） */
  playCardRaw: number
  /** 逐 actionCase 的对齐账（原始条数 / 已对齐条数）——对齐偏差不得只看总数 */
  alignmentByCase: Record<string, { raw: number; aligned: number }>
  mutationAvailability: MutationStreamAvailability
  emChannelAvailability: EmChannelAvailability
  /** 通道关对照批的同局落盘字节数（未给 --control-run-dir ⇒ null） */
  controlStateLogBytes: number | null
  warnings: number
}

export interface RunSummary {
  label: string
  dir: string
  gameDirCount: number
  gamesAnalyzed: number
  planId: string | null
  planPath: string | null
  anchor: AnchorSidecar | null
  /** 锚点依赖集规模（`comboLines[].requiredCardDefIds` 并集的去重条数）；无锚点 = null */
  anchorDependencyN: number | null
  /**
   * ④ weak-anchor：有锚点但依赖集规模 `n < 3` ⇒ `true`（B 类分母可判但几乎无区分度）；
   * 无锚点 ⇒ `null`（照旧 n/a，不标 weak-anchor）。阈值取 3：n=1~2 时「依赖集」实际只由
   * 一两条线撑起，B₁ 命中集中在同一张牌上（见报告 §h-9）。
   */
  weakAnchor: boolean | null
  /** 比赛结果（plan 侧视角）：win/loss/draw 计数 */
  results: Record<string, number>
  winRate: number | null
  wins: number
  losses: number
  draws: number
  playCardPoints: number
  aligned: number
  unmatched: number
}

/** ④ weak-anchor 的依赖集规模阈值（`n < 3` 即标；不是读数告警阈值） */
const WEAK_ANCHOR_THRESHOLD = 3

/** 逐 actionCase 的对齐账（原始条数 / 已对齐条数） */
function alignmentByCaseOf(
  trace: PlanTraceFile,
  alignment: ReturnType<typeof alignNoopCastActions>,
): Record<string, { raw: number; aligned: number }> {
  const out: Record<string, { raw: number; aligned: number }> = {}
  const bump = (actionCase: string, key: "raw" | "aligned"): void => {
    const row = out[actionCase] ?? { raw: 0, aligned: 0 }
    row[key]++
    out[actionCase] = row
  }
  for (const entry of trace.entries) {
    if (entry.method !== "action") continue
    bump(entry.chosen?.actionCase ?? "?", "raw")
  }
  for (const aligned of alignment.aligned) {
    const entry = trace.entries[aligned.entryIndex]
    bump(entry.chosen?.actionCase ?? "?", "aligned")
  }
  return out
}

/** 单局读取结果 */
export interface LoadedGame {
  game: string
  side: Side
  /** 本局实际用的数据版本（= `game_state_log.json` 的 `gv`，缺位则回落 CURRENT_VERSION） */
  gameVersion: Version
  trace: PlanTraceFile
  entries: GameStateLogEntry[]
  snapshots: SideSnapshot[]
  roundNumbers: number[]
  alignment: ReturnType<typeof alignNoopCastActions>
  rows: PointRow[]
  mutationAvailability: MutationStreamAvailability
  emChannelAvailability: EmChannelAvailability
  unmatched: number
}

async function loadGame(
  runDir: string,
  runLabel: string,
  game: string,
  fileSide: Side,
  fallbackVersion: Version,
  dependencySet: ReadonlySet<number> | null,
): Promise<{ loaded: LoadedGame | null; warning: string | null }> {
  const dir = join(runDir, game)
  const trace = await readJson(join(dir, traceFileNameOf(fileSide))) as PlanTraceFile | null
  if (trace === null || !Array.isArray(trace.entries)) {
    return { loaded: null, warning: `${runLabel}/${game}: trace 缺失或不可解析，跳过` }
  }
  const side = perspectiveSideOf(trace.side, fileSide)
  const rawLog = await readJson(join(dir, "game_state_log.json")) as { gv?: string } | null
  if (rawLog === null) {
    return { loaded: null, warning: `${runLabel}/${game}: game_state_log.json 缺失或不可解析，跳过` }
  }
  // 数据版本按本局 `gv` 取（缺位/白名单外 ⇒ fallbackVersion；见模块头「数据版本」）
  const assets = assetsOfVersion(typeof rawLog.gv === "string" ? rawLog.gv : fallbackVersion)
  const { data, table } = assets
  let entries: GameStateLogEntry[]
  try {
    entries = deserializeGameStateLog(
      data,
      rawLog as Parameters<typeof deserializeGameStateLog>[1],
    )
  } catch (error) {
    return { loaded: null, warning: `${runLabel}/${game}: 反序列化失败（${error instanceof Error ? error.message : String(error)}），跳过` }
  }
  if (entries.length === 0) {
    return { loaded: null, warning: `${runLabel}/${game}: 无状态快照，跳过` }
  }
  let nonEmptyBatches = 0
  let mutationCount = 0
  for (const entry of entries) {
    const n = entry.mutations?.length ?? 0
    if (n > 0) nonEmptyBatches++
    mutationCount += n
  }
  const mutationAvailability: MutationStreamAvailability = {
    batches: entries.length,
    nonEmptyBatches,
    mutations: mutationCount,
    available: nonEmptyBatches > 0,
  }

  // ── EM 归档通道（`x` / `xs`；旧产物 ⇒ present=false，整腿 n/a）──────────────────
  const emRead = readEmChannel(data, rawLog)
  const emCount = countEmCases(emRead.batches)
  const emCasesWrite = emRead.header?.cases ?? {}
  const emCasesAgree = emRead.header !== null
    && Object.keys(emCasesWrite).length === Object.keys(emCount.cases).length
    && Object.entries(emCasesWrite).every(([k, v]) => emCount.cases[k] === v)
  /** 写端自报读数 vs 读侧独立重数（口径自检用；不一致即说明读侧解析漏项） */
  const emHeaderAgree = emRead.header !== null
    && emRead.header.mutations === emCount.mutations
    && emRead.header.batches === emCount.batches
  let payloadBytes = 0
  const xsRaw = (rawLog as { xs?: { store?: unknown[] } }).xs
  if (Array.isArray(xsRaw?.store)) payloadBytes = JSON.stringify(xsRaw.store).length
  const emChannelAvailability: EmChannelAvailability = {
    present: emRead.present,
    schema: emRead.header?.schema ?? null,
    side: emRead.header?.side ?? null,
    batches: emCount.batches,
    mutations: emCount.mutations,
    cases: emCount.cases,
    casesWrite: emCasesWrite,
    casesAgree: emCasesAgree,
    headerBatches: emRead.header?.batches ?? 0,
    headerMutations: emRead.header?.mutations ?? 0,
    headerAgree: emHeaderAgree,
    trailing: emRead.header?.trailing ?? 0,
    entriesWithoutBatch: entries.length - emCount.batches,
    emptyMutationEntries: entries.length - nonEmptyBatches,
    stateLogBytes: stateLogBytesOf(join(dir, "game_state_log.json")),
    payloadBytes,
  }

  const views = entries.map((entry) => exposeState(side, entry.state))
  const hashes = views.map((view) => sigHashOf(planStateSignature(view)))
  const alignment = alignNoopCastActions(trace.entries, hashes, 1)
  const snapshots = entries.map((entry) => sideSnapshotOf(entry, side))
  const roundNumbers = entries.map((entry) => entry.state.roundNumber)

  const rows: PointRow[] = []
  for (const aligned of alignment.aligned) {
    const entry: PlanTraceEntry = trace.entries[aligned.entryIndex]
    if (entry.chosen?.actionCase !== "playCard") continue
    const defId = entry.chosen.cardDefId
    if (typeof defId !== "number") continue
    const beforeIndex = aligned.beforeIndex
    const round = roundNumbers[beforeIndex]
    // 回合结束下标 = 该决定点快照之后、仍属同一回合的最后一个快照
    let roundEndIndex = beforeIndex
    for (let i = beforeIndex + 1; i < roundNumbers.length; i++) {
      if (roundNumbers[i] !== round) break
      roundEndIndex = i
    }
    const face = table.get(defId)
    const cardKind = data.entities.get(defId)?.type ?? null
    const derivedDefIds = derivableEntityDefIds(table, defId, cardKind ?? "")
    // ① 两条归属链互斥：真流 ⇒ 实例级；整局流全空 ⇒ 旧链（并标 legacy-empty-stream-only）
    const mutationLeg = mutationAvailability.available
      ? instanceMutationLegOf(entries, beforeIndex, roundEndIndex, defId, side, derivedDefIds, true)
      : legacyMutationLegOf(entries, beforeIndex, roundEndIndex, defId, false)
    const snapshotLeg = snapshotLegOf(snapshots, beforeIndex, roundEndIndex, derivedDefIds)
    // ④ EM 通道腿：owned 集与 `e` 链同源（认出的卡实例 + 派生实例），纪律同实例级
    const emLeg = emChannelLegOf(
      emRead.batches,
      beforeIndex,
      roundEndIndex,
      mutationLeg.cardInstanceId,
      mutationLeg.derivedInstanceIds,
      emChannelAvailability.present && mutationLeg.cardInstanceId !== null,
    )
    const me = entries[beforeIndex].state.players[side]
    const supportFull = cardKind === "support" && me.supports.length === 3
    // 自检②：独立访问器（exposeState 视图）重算同一判据
    const supportFullView = cardKind === "support"
      && (views[beforeIndex]?.player?.[side]?.support?.length ?? -1) === 3
    // 自检③：独立遍历顺序重算快照降级口径
    const snapshotAlt = derivedDefIds.length === 0
      ? null
      : snapshotLegIndependent(snapshots, beforeIndex, roundEndIndex, derivedDefIds)
    const rule = entry.matchedRule === null || entry.matchedRule === undefined
      ? (entry.fallbackUsed ? `<fallback:${entry.fallbackPolicy ?? "?"}>` : "<opening>")
      : formatRuleKey({
        scope: entry.matchedRule.scope,
        priority: entry.matchedRule.priority,
        phaseId: entry.phaseId,
        layer: entry.matchedRule.layer,
        layerLabel: entry.matchedRule.layerLabel,
        intentId: entry.matchedRule.intentId,
      })
    const evidence = [
      `snap[${beforeIndex}→${roundEndIndex}] round=${round}`,
      `mut[${mutationLeg.basis}]=${mutationLeg.cardInstanceId ?? "?"}/${mutationLeg.attributedMutations}`
        + `(obj${mutationLeg.objectSideEvents}+src${mutationLeg.sourceSideEvents}`
        + ` usage↓${mutationLeg.usageDecrements}${mutationLeg.engineNoEffect ? " noEffect" : ""})`,
      mutationLeg.cardInstanceBasis === null ? "basis=none" : `basis=${mutationLeg.cardInstanceBasis}`,
      mutationLeg.identificationCandidates > 1 ? `cands=${mutationLeg.identificationCandidates}` : "",
      mutationLeg.derivedInstanceIds.length > 0 ? `derived=[${mutationLeg.derivedInstanceIds.join(",")}]` : "",
      snapshotLeg === null
        ? "created=none"
        : `created=[${snapshotLeg.createdInstanceIds.join(",")}] usage↓${snapshotLeg.usageDecrements} oppHp↓${snapshotLeg.oppHpLoss}`,
    ].filter((part) => part !== "").join(" ")
    rows.push({
      runLabel,
      game,
      seq: entry.seq,
      round,
      turn: entry.turn,
      defId,
      cardName: table.nameOf?.(defId) ?? null,
      cardKind,
      rule,
      triggerDerivedKinds: face?.triggerDerived === undefined
        ? []
        : (["draws", "dice", "energy"] as const).filter((k) => face.triggerDerived?.[k] === true),
      aWindowDerivable: false,
      wMutation: mutationLeg.attributedMutations,
      wMutationBasis: mutationLeg.basis,
      wMutationObjectSide: mutationLeg.objectSideEvents,
      wMutationSourceSide: mutationLeg.sourceSideEvents,
      wMutationUsageDecrement: mutationLeg.usageDecrements,
      wMutationCardInstanceId: mutationLeg.cardInstanceId,
      wMutationCardInstanceBasis: mutationLeg.cardInstanceBasis,
      wMutationCardInstanceSideMatch: mutationLeg.cardInstanceSideMatch,
      wMutationIdentificationCandidates: mutationLeg.identificationCandidates,
      wMutationDerivedInstanceIds: mutationLeg.derivedInstanceIds,
      engineNoEffect: mutationLeg.engineNoEffect,
      wSnapshot: snapshotLeg === null ? null : snapshotLeg.usageDecrements,
      wSnapshotBasis: snapshotLeg === null ? "no-derivable-entity" : "entity-usage",
      createdInstanceIds: snapshotLeg?.createdInstanceIds ?? [],
      inDependencySet: dependencySet === null ? null : dependencySet.has(defId),
      cSupportFull: supportFull,
      cSupportFullView: supportFullView,
      wSnapshotAlt: snapshotAlt,
      emChannelAvailable: emLeg.available,
      wEm: emLeg.attributed,
      wEmSkillUsed: emLeg.skillUsed,
      wEmDamage: emLeg.damage,
      wEmHeal: emLeg.heal,
      wEmModifyEntityVar: emLeg.modifyEntityVar,
      wEmCreateAttachment: emLeg.createAttachment,
      wEmOther: emLeg.other,
      wEmIdentificationEms: emLeg.identificationEms,
      wEmWindowEms: emLeg.windowEms,
      wEmHandleEvents: emLeg.windowHandleEvents,
      evidence,
    })
  }
  return {
    loaded: {
      game,
      side,
      gameVersion: assets.version,
      trace,
      entries,
      snapshots,
      roundNumbers,
      alignment,
      rows,
      mutationAvailability,
      emChannelAvailability,
      unmatched: alignment.unmatched,
    },
    warning: alignment.unmatched > 0
      ? `${runLabel}/${game}: ${alignment.unmatched} 个 action 条目未对齐（已剔除，不进分母）`
      : null,
  }
}

// ── ⑤ 聚合 ────────────────────────────────────────────────────────────

export interface ClassReadings {
  /** 分母：可对齐的 playCard 决策点 */
  points: number
  aCandidates: number
  /** A 候选里引擎类型 = eventCard 的部分（§1 的 A 类只指事件牌；其余是持续物） */
  aCandidatesEventCard: number
  aCandidatesOtherCard: number
  aDecidable: number
  aUndecidable: number
  bApplicable: number
  bNa: number
  bFirstConjunctHits: number
  bSecondConjunct: "resourcePlan-prose"
  cHits: number
  cApplicable: number
  /**
   * **late-play 率（提案 §4.3 口径）在本数据上不可计算**：A 类缺「本回合窗口」派生位、
   * B 类缺可机读的元素费需求 ⇒ 并集分子不可得。本键恒 `null`（渲作 n/a），
   * 绝不拿 C 的单合取项冒充。
   */
  latePlayRate: number | null
  latePlayNotComputableReason: string
  /** C 的第一合取项（支援区打出即满）的候选率——**不是** late-play 率 */
  cFirstConjunctRate: number | null
  // ── ② 机制子集读数 `engineNoEffect`（引擎自述「打出无任何效果」）────────────────
  /** 命中数（= `removeEntity(reason=eventCardPlayNoEffect)` 在识别打出物实例时命中） */
  engineNoEffectHits: number
  /** 分母（= 可对齐 playCard 点；与 A/B/C 同分母，但**不与它们并入**并集） */
  engineNoEffectDenominator: number
  engineNoEffectShare: number | null
  /** 口径声明：这是**机制子集**（零效果类），不是 A 类时机判定 */
  engineNoEffectBasis: string
  // ── W(k) 与卡类型分布（伪读数指纹对照用）────────────────────────────────
  wMutationSum: number
  wMutationNonZeroPoints: number
  wMutationObjectSideSum: number
  wMutationSourceSideSum: number
  wMutationUsageDecrementSum: number
  // ── ④ EM 归档通道（与 W(k) 并列、**不并入**）────────────────────────────
  /** 通道可用且认出卡实例的点（= W_em 的分母） */
  pointsEmChannelAvailable: number
  /** W_em > 0 的点 */
  pointsWithEmAttribution: number
  /** ΣW_em（实例级归属的 EM 条数） */
  wEmSum: number
  /** ├ 通道②：skillUsed */
  wEmSkillUsedSum: number
  /** ├ damage（伤害部分） */
  wEmDamageSum: number
  /** ├ damage 里的治疗部分（单列，避免把治疗读成伤害） */
  wEmHealSum: number
  /** ├ modifyEntityVar */
  wEmModifyEntityVarSum: number
  /** ├ createAttachment */
  wEmCreateAttachmentSum: number
  /** └ 其余 case */
  wEmOtherSum: number
  /** 事件牌子集：W_em > 0 的点 / ΣW_em（核心问题：事件牌下界是否被解除） */
  eventCardPointsWithEmAttribution: number
  eventCardWEmSum: number
  /** 窗口内 EM 总条数（区间上界，非归属）与 handleEvent 条数（通道①可观测面） */
  emWindowEmsSum: number
  emHandleEventsSum: number
  pointsByCardKind: Record<string, number>
}

export interface PerDefIdRow {
  defId: number
  cardName: string | null
  points: number
  triggerDerivedKinds: string[]
  inDependencySetHits: number
  cHits: number
  /** 该 defId 走实例级归属链的点数 */
  wMutationInstancePoints: number
  wMutationSum: number
  wMutationObjectSideSum: number
  wMutationSourceSideSum: number
  wMutationUsageDecrementSum: number
  /** ④ 逐 defId 视图：ΣW_em / ├ skillUsed / 有 W_em 的点 */
  wEmSum: number
  wEmSkillUsedSum: number
  pointsWithEmAttribution: number
  /** ② 逐 defId 视图 */
  engineNoEffectHits: number
  wSnapshotAvailable: number
  wSnapshotSum: number
  zeroSnapshotWindows: number
}

export interface PerRuleRow {
  rule: string
  points: number
  cHits: number
  wMutationSum: number
  /** ④ 逐规则视图：ΣW_em / ├ skillUsed */
  wEmSum: number
  wEmSkillUsedSum: number
  /** ② 逐规则视图 */
  engineNoEffectHits: number
  wSnapshotAvailable: number
  wSnapshotSum: number
  zeroSnapshotWindows: number
}

export interface LatePlayReport {
  /**
   * V3：V2 的全部读数 + **EM 归档通道腿**（`game_state_log.json` 的 `x` / `xs`）。
   * V2 的旧产物（`late-play-validation-20261020/feasibility/p0-fix/`）保留作「通道关」对照，
   * 两者的同名读数口径一致（V3 只做加法键）。
   */
  schema: "LatePlayFeasibilityV3"
  generatedAt: string
  dataSource: { runDirs: string[]; cleanRepoRunRootPresent: boolean }
  eventCoverage: Omit<EventCardCoverage, "rows"> & { rows: EventCardRow[] }
  /**
   * 按数据版本逐键的事件牌覆盖读数（2026-10-21 加法键）。单版本批 ⇒ 只有一个键，
   * 与 `eventCoverage` 同值；跨版本批 ⇒ `eventCoverage` = 首个版本，这里并列全部版本。
   * 旧读侧（site-split 等）只取 `eventCoverage` / `points[]`，本键不影响它们。
   */
  coverageByVersion: Record<string, EventCardCoverage>
  wChain: {
    games: number
    gamesWithMutations: number
    mutationAvailabilityShare: number | null
    mutationBatches: number
    nonEmptyMutationBatches: number
    mutationEvents: number
    pointsWithMutationW: number
    /** 打出后确实产生了「可派生的实体实例」的点数（降级口径的前置条件） */
    pointsWithCreatedInstance: number
    pointsWithSnapshotW: number
    pointsWithoutDerivableEntity: number
    zeroSnapshotWindowPoints: number
    snapshotWindowPoints: number
    // ── ① 归属链口径与互斥断言计数 ────────────────────────────────────────────
    /** 归属层级：恒 `instance`（定义级归属禁止实现，见模块头注释） */
    attributionLevel: "instance"
    /** 走实例级归属链的点数 */
    instanceAttributionPoints: number
    /** 走旧链（legacy-empty-stream-only）的点数；本批应为 0（20 局流全可用） */
    legacyPoints: number
    /** 启动断言：流可用却走旧链的点数（恒 0，非 0 即抛错） */
    legacyOnLiveStreamPoints: number
    /** 启动断言：空流却走实例链的点数（恒 0，非 0 即抛错） */
    instanceOnEmptyStreamPoints: number
    /** 认出打出物实例的点数（实例识别率分子） */
    pointsWithCardInstance: number
    cardInstanceShare: number | null
    /** 识别候选 > 1（镜像局对手打了同一 defId）的点数 */
    pointsWithMultipleIdentificationCandidates: number
    /** 侧属校验为 false（只找到对手实例）的点数 */
    pointsWithOpponentOnlyInstance: number
    /** 窗口内认出派生实例的点数（createEntity / createAttachment 型） */
    pointsWithDerivedInstance: number
    /** 以 owned 实例为源的伤害事件点数 / 条数 */
    pointsWithSourceSideDamage: number
    sourceSideDamageEvents: number
    // ── ② 机制子集 ────────────────────────────────────────────────────────
    pointsEngineNoEffect: number
    /** 实例未认出时退回 defId 读到的 noEffect（诊断，正常 0） */
    engineNoEffectByDefFallbackPoints: number
    // ── 伪读数指纹（旧链 ΣW ≡ 事件牌点数）─────────────────────────────────
    wMutationSum: number
    eventCardPoints: number
    /**
     * ΣW 是否**恰好**等于事件牌点数（旧链伪读数的指纹）。恒 `false` 才说明指纹消失；
     * 本键只作读数，不做「必须 false」的断言（未来批可能出现巧合相等的合法读数）。
     */
    wMutationEqualsEventCardPoints: boolean
    /** ④ EM 归档通道读数（旧产物无通道 ⇒ gamesWithChannel = 0，整块 n/a 口径） */
    emChannel: {
      /** 带通道 `xs` 的局数 / 局总数 */
      gamesWithChannel: number
      gamesTotal: number
      /** 通道 schema（读到的 `xs.header.schema`；无通道 ⇒ null） */
      schema: string | null
      /** 带 `x` 的批数（= 有 EM 的 state log 条目） */
      batches: number
      /** EM 条数（读侧独立重数） */
      mutations: number
      /** 逐 case 计数（读侧重数；与写端 header.cases 逐值对账） */
      cases: Record<string, number>
      /** 口径声明：批 = 两次 onPause 之间的全部 notify（与 `e` 同区间） */
      batchBasis: string
      /** 归属口径声明 */
      attributionLevel: "instance"
      /** 写端 vs 读侧 cases 一致的局数 / header 一致的局数 */
      writeReadCasesAgreeGames: number
      writeReadHeaderAgreeGames: number
      /** 有 `x` 的条目数 = `e` 非空条目数（结构对齐判据） */
      entriesWithoutBatch: number
      emptyMutationEntries: number
      structureAligned: boolean
      /** 尾批（最后一个暂停点之后的 EM；正常 0） */
      trailing: number
      /** 体积账（对账对象 = 通道关的对照批；未给 --control-run-dir ⇒ null） */
      volume: {
        gamesWithControl: number
        bytesWithChannel: number
        bytesWithoutChannel: number
        ratio: number | null
        payloadBytes: number
        perGameBytesWithChannel: number | null
        perGameBytesWithoutChannel: number | null
      }
    }
  }
  classes: ClassReadings
  /** 自检（第二条独立方法 / 第二条访问器 / 独立遍历顺序） */
  crossCheck: {
    /** ① 分母：对齐后的 playCard 点 vs trace 原始 playCard 条数 */
    playCardAligned: number
    playCardRaw: number
    playCardDroppedByAlignment: number
    /** action 条目总数（= 逐 actionCase raw 之和，不含 opening 三节与 selectCard） */
    actionEntriesTotal: number
    /** trace 条目总数（含 opening 三节与 selectCard；口径参照用） */
    allEntriesTotal: number
    actionEntriesAligned: number
    alignmentShare: number | null
    /** ② C 类：core 访问器 vs exposeState 视图访问器 */
    cHitsCore: number
    cHitsView: number
    cHitsAgree: boolean
    /** ③ W'：增量式 vs 先取样后数下降 */
    wSnapshotSumMain: number
    wSnapshotSumAlt: number
    wSnapshotAgree: boolean
    /** ①c 逐 actionCase 的对齐账（raw / aligned） */
    alignmentByCase: Record<string, { raw: number; aligned: number }>
    /** ④ 聚合闭合：perDefId 的 Σ点数 / ΣW' 与总数一致 */
    perDefIdPointsSum: number
    perDefIdWSnapshotSum: number
    perRulePointsSum: number
    aggregatesAgree: boolean
    /** ⑤ 归属链闭合：ΣW = Σ对象侧 + Σ源侧 */
    wMutationSum: number
    wMutationObjectSideSum: number
    wMutationSourceSideSum: number
    wMutationCompositionAgrees: boolean
    /** ⑥ 逐 defId / 逐规则视图的 ΣW 与 ΣengineNoEffect 与总视图一致 */
    perDefIdWMutationSum: number
    perRuleWMutationSum: number
    perDefIdEngineNoEffectSum: number
    perRuleEngineNoEffectSum: number
    engineNoEffectViewsAgree: boolean
    /** ⑦ 实例级归属的硬约束自检：定义级归属点数为 0（本脚本不实现该路径） */
    definitionLevelAttributionPoints: number
    // ── ④ EM 通道自检（写端 header vs 读侧重数 / 通道闭合）──────────────────
    /** 写端 header.cases 的合计 vs 读侧重数合计 */
    emMutationsWrite: number
    emMutationsRead: number
    /** 写端 header.batches vs 读侧有 x 的条目数 */
    emBatchesWrite: number
    emBatchesRead: number
    /** 逐 case 写读一致（全批合计，逐键比对；不一致的键列出前几个） */
    emCasesAgree: boolean
    emCasesMismatchKeys: string[]
    /** `x` 存在 ⟺ `e` 非空（结构对齐） */
    emStructureAligned: boolean
    /** W_em 闭合：ΣW_em = Σ(五路拆分)；逐 defId / 逐规则 ΣW_em 与总数一致 */
    wEmSum: number
    wEmBreakdownSum: number
    perDefIdWEmSum: number
    perRuleWEmSum: number
    wEmAgree: boolean
  }
  perRun: RunSummary[]
  perDefId: PerDefIdRow[]
  perRule: PerRuleRow[]
  points: PointRow[]
  games: GameRow[]
  warnings: string[]
}

function aggregate(
  coverage: EventCardCoverage,
  coverageByVersion: Record<string, EventCardCoverage>,
  perRun: RunSummary[],
  points: PointRow[],
  games: GameRow[],
  warnings: string[],
  dataSource: LatePlayReport["dataSource"],
): LatePlayReport {
  const aCandidates = points.filter((p) => p.triggerDerivedKinds.length > 0).length
  const aCandidatesEventCard = points.filter((p) => p.triggerDerivedKinds.length > 0 && p.cardKind === "eventCard").length
  const aDecidable = points.filter((p) => p.aWindowDerivable).length
  const bApplicable = points.filter((p) => p.inDependencySet !== null).length
  const bFirstConjunctHits = points.filter((p) => p.inDependencySet === true).length
  const cApplicable = points.filter((p) => p.cardKind === "support").length
  const cHits = points.filter((p) => p.cSupportFull).length
  // ── ④ EM 归档通道（`x` / `xs`）读数 ────────────────────────────────────
  const emGames = games.filter((g) => g.emChannelAvailability.present)
  const emBatches = emGames.reduce((s, g) => s + g.emChannelAvailability.batches, 0)
  const emMutations = emGames.reduce((s, g) => s + g.emChannelAvailability.mutations, 0)
  const emCases: Record<string, number> = {}
  for (const g of emGames) {
    for (const [caseName, count] of Object.entries(g.emChannelAvailability.cases)) {
      emCases[caseName] = (emCases[caseName] ?? 0) + count
    }
  }
  const emCasesWrite: Record<string, number> = {}
  for (const g of emGames) {
    for (const [caseName, count] of Object.entries(g.emChannelAvailability.casesWrite)) {
      emCasesWrite[caseName] = (emCasesWrite[caseName] ?? 0) + count
    }
  }
  const emCasesMismatchKeys = Object.keys({ ...emCases, ...emCasesWrite })
    .filter((k) => (emCases[k] ?? 0) !== (emCasesWrite[k] ?? 0))
  const emEntriesWithoutBatch = emGames.reduce((s, g) => s + g.emChannelAvailability.entriesWithoutBatch, 0)
  const emEmptyMutationEntries = emGames.reduce((s, g) => s + g.emChannelAvailability.emptyMutationEntries, 0)
  const emTrailing = emGames.reduce((s, g) => s + g.emChannelAvailability.trailing, 0)
  const emStructureAligned = emEntriesWithoutBatch === emEmptyMutationEntries
  const pointsEmChannelAvailable = points.filter((p) => p.emChannelAvailable).length
  const pointsWithEmAttribution = points.filter((p) => p.wEm > 0).length
  const wEmSum = points.reduce((s, p) => s + p.wEm, 0)
  const wEmSkillUsedSum = points.reduce((s, p) => s + p.wEmSkillUsed, 0)
  const wEmDamageSum = points.reduce((s, p) => s + p.wEmDamage, 0)
  const wEmHealSum = points.reduce((s, p) => s + p.wEmHeal, 0)
  const wEmModifyEntityVarSum = points.reduce((s, p) => s + p.wEmModifyEntityVar, 0)
  const wEmCreateAttachmentSum = points.reduce((s, p) => s + p.wEmCreateAttachment, 0)
  const wEmOtherSum = points.reduce((s, p) => s + p.wEmOther, 0)
  const emWindowEmsSum = points.reduce((s, p) => s + p.wEmWindowEms, 0)
  const emHandleEventsSum = points.reduce((s, p) => s + p.wEmHandleEvents, 0)
  const eventCardPointsWithEmAttribution = points.filter((p) => p.cardKind === "eventCard" && p.wEm > 0).length
  const eventCardWEmSum = points.filter((p) => p.cardKind === "eventCard").reduce((s, p) => s + p.wEm, 0)
  const volumeGames = games.filter((g) => g.controlStateLogBytes !== null && g.emChannelAvailability.present)
  const bytesWithChannel = volumeGames.reduce((s, g) => s + g.emChannelAvailability.stateLogBytes, 0)
  const bytesWithoutChannel = volumeGames.reduce((s, g) => s + (g.controlStateLogBytes ?? 0), 0)
  const payloadBytes = emGames.reduce((s, g) => s + g.emChannelAvailability.payloadBytes, 0)
  const classes: ClassReadings = {
    points: points.length,
    aCandidates,
    aCandidatesEventCard,
    aCandidatesOtherCard: aCandidates - aCandidatesEventCard,
    aDecidable,
    aUndecidable: points.length - aDecidable,
    bApplicable,
    bNa: points.length - bApplicable,
    bFirstConjunctHits,
    bSecondConjunct: "resourcePlan-prose",
    cHits,
    cApplicable,
    // late-play = A ∪ B ∪ C，而 A/B 在此数据上不可判定 ⇒ 率不可计算（不许拿 C 冒充）
    latePlayRate: null,
    latePlayNotComputableReason: "A：event-card 的触发数只有「效果自带 sourceId」的一侧可判（本批 22/105 判「有触发」；抽牌/产骰/充能/挂状态无源 id，且 playCard 技能不发射 skillUsed ⇒ 其余 83/105 判不了「无触发」）；B：锚点 resourcePlan 为散文（不可机读）",
    cFirstConjunctRate: share(cHits, points.length),
    // ② engineNoEffect：机制子集（零效果类），逐规则/逐 defId/合计三视图；不与 A/B/C 并集
    engineNoEffectHits: points.filter((p) => p.engineNoEffect).length,
    engineNoEffectDenominator: points.length,
    engineNoEffectShare: share(points.filter((p) => p.engineNoEffect).length, points.length),
    engineNoEffectBasis: "removeEntity(reason=eventCardPlayNoEffect)（引擎 willBeEffectless 自述）",
    wMutationSum: points.reduce((s, p) => s + p.wMutation, 0),
    wMutationNonZeroPoints: points.filter((p) => p.wMutation > 0).length,
    wMutationObjectSideSum: points.reduce((s, p) => s + p.wMutationObjectSide, 0),
    wMutationSourceSideSum: points.reduce((s, p) => s + p.wMutationSourceSide, 0),
    wMutationUsageDecrementSum: points.reduce((s, p) => s + p.wMutationUsageDecrement, 0),
    pointsEmChannelAvailable,
    pointsWithEmAttribution,
    wEmSum,
    wEmSkillUsedSum,
    wEmDamageSum,
    wEmHealSum,
    wEmModifyEntityVarSum,
    wEmCreateAttachmentSum,
    wEmOtherSum,
    eventCardPointsWithEmAttribution,
    eventCardWEmSum,
    emWindowEmsSum,
    emHandleEventsSum,
    pointsByCardKind: points.reduce<Record<string, number>>((acc, p) => {
      const key = p.cardKind ?? "unknown"
      acc[key] = (acc[key] ?? 0) + 1
      return acc
    }, {}),
  }

  const perDefIdMap = new Map<number, PerDefIdRow>()
  for (const p of points) {
    const row = perDefIdMap.get(p.defId) ?? {
      defId: p.defId,
      cardName: p.cardName,
      points: 0,
      triggerDerivedKinds: p.triggerDerivedKinds,
      inDependencySetHits: 0,
      cHits: 0,
      wMutationInstancePoints: 0,
      wMutationSum: 0,
      wMutationObjectSideSum: 0,
      wMutationSourceSideSum: 0,
      wMutationUsageDecrementSum: 0,
      wEmSum: 0,
      wEmSkillUsedSum: 0,
      pointsWithEmAttribution: 0,
      engineNoEffectHits: 0,
      wSnapshotAvailable: 0,
      wSnapshotSum: 0,
      zeroSnapshotWindows: 0,
    }
    row.points++
    if (p.inDependencySet === true) row.inDependencySetHits++
    if (p.cSupportFull) row.cHits++
    if (p.wMutationBasis === "instance-attribution") row.wMutationInstancePoints++
    row.wMutationSum += p.wMutation
    row.wMutationObjectSideSum += p.wMutationObjectSide
    row.wMutationSourceSideSum += p.wMutationSourceSide
    row.wMutationUsageDecrementSum += p.wMutationUsageDecrement
    row.wEmSum += p.wEm
    row.wEmSkillUsedSum += p.wEmSkillUsed
    if (p.emChannelAvailable && p.wEm > 0) row.pointsWithEmAttribution++
    if (p.engineNoEffect) row.engineNoEffectHits++
    if (p.wSnapshot !== null) {
      row.wSnapshotAvailable++
      row.wSnapshotSum += p.wSnapshot
      if (p.wSnapshot === 0) row.zeroSnapshotWindows++
    }
    perDefIdMap.set(p.defId, row)
  }

  const perRuleMap = new Map<string, PerRuleRow>()
  for (const p of points) {
    const row = perRuleMap.get(p.rule) ?? {
      rule: p.rule,
      points: 0,
      cHits: 0,
      wMutationSum: 0,
      wEmSum: 0,
      wEmSkillUsedSum: 0,
      engineNoEffectHits: 0,
      wSnapshotAvailable: 0,
      wSnapshotSum: 0,
      zeroSnapshotWindows: 0,
    }
    row.points++
    if (p.cSupportFull) row.cHits++
    row.wMutationSum += p.wMutation
    row.wEmSum += p.wEm
    row.wEmSkillUsedSum += p.wEmSkillUsed
    if (p.engineNoEffect) row.engineNoEffectHits++
    if (p.wSnapshot !== null) {
      row.wSnapshotAvailable++
      row.wSnapshotSum += p.wSnapshot
      if (p.wSnapshot === 0) row.zeroSnapshotWindows++
    }
    perRuleMap.set(p.rule, row)
  }

  const gamesWithMutations = games.filter((g) => g.mutationAvailability.available).length
  const mutationBatches = games.reduce((s, g) => s + g.mutationAvailability.batches, 0)
  const nonEmptyMutationBatches = games.reduce((s, g) => s + g.mutationAvailability.nonEmptyBatches, 0)
  const mutationEvents = games.reduce((s, g) => s + g.mutationAvailability.mutations, 0)
  const pointsWithSnapshotW = points.filter((p) => p.wSnapshot !== null).length
  const playCardRaw = games.reduce((s, g) => s + g.playCardRaw, 0)
  const actionEntriesAligned = games.reduce((s, g) => s + g.aligned, 0)
  const cHitsView = points.filter((p) => p.cSupportFullView).length
  const wSnapshotSumMain = points.reduce((s, p) => s + (p.wSnapshot ?? 0), 0)
  const wSnapshotSumAlt = points.reduce((s, p) => s + (p.wSnapshotAlt ?? 0), 0)
  const allEntriesTotal = games.reduce((s, g) => s + g.entries, 0)
  const alignmentByCase: Record<string, { raw: number; aligned: number }> = {}
  for (const g of games) {
    for (const [actionCase, counts] of Object.entries(g.alignmentByCase)) {
      const row = alignmentByCase[actionCase] ?? { raw: 0, aligned: 0 }
      row.raw += counts.raw
      row.aligned += counts.aligned
      alignmentByCase[actionCase] = row
    }
  }
  // action 条目总数 = 逐 actionCase 的 raw 之和（不含 opening 三节与 selectCard）
  const actionEntriesTotal = Object.values(alignmentByCase).reduce((s, r) => s + r.raw, 0)
  const perDefIdAll = [...perDefIdMap.values()]
  const perRuleAll = [...perRuleMap.values()]
  // ── ① 归属链口径 / 互斥断言 / 实例识别覆盖 ──────────────────────────────
  const instancePoints = points.filter((p) => p.wMutationBasis === "instance-attribution")
  const legacyPoints = points.filter((p) => p.wMutationBasis === "legacy-empty-stream-only")
  const liveGames = new Set(games.filter((g) => g.mutationAvailability.available).map((g) => `${g.runLabel}/${g.game}`))
  const legacyOnLiveStreamPoints = legacyPoints.filter((p) => liveGames.has(`${p.runLabel}/${p.game}`)).length
  const instanceOnEmptyStreamPoints = instancePoints.filter((p) => !liveGames.has(`${p.runLabel}/${p.game}`)).length
  const pointsWithCardInstance = points.filter((p) => p.wMutationCardInstanceId !== null).length
  const wMutationSum = points.reduce((s, p) => s + p.wMutation, 0)
  const wMutationObjectSideSum = points.reduce((s, p) => s + p.wMutationObjectSide, 0)
  const wMutationSourceSideSum = points.reduce((s, p) => s + p.wMutationSourceSide, 0)
  const engineNoEffectHits = points.filter((p) => p.engineNoEffect).length
  const eventCardPoints = points.filter((p) => p.cardKind === "eventCard").length
  const perDefIdEngineNoEffectSum = perDefIdAll.reduce((s, r) => s + r.engineNoEffectHits, 0)
  const perRuleEngineNoEffectSum = perRuleAll.reduce((s, r) => s + r.engineNoEffectHits, 0)
  const perDefIdWMutationSum = perDefIdAll.reduce((s, r) => s + r.wMutationSum, 0)
  const perRuleWMutationSum = perRuleAll.reduce((s, r) => s + r.wMutationSum, 0)
  const perDefIdWEmSum = perDefIdAll.reduce((s, r) => s + r.wEmSum, 0)
  const perRuleWEmSum = perRuleAll.reduce((s, r) => s + r.wEmSum, 0)
  return {
    schema: "LatePlayFeasibilityV3",
    generatedAt: new Date().toISOString(),
    dataSource,
    eventCoverage: coverage,
    coverageByVersion,
    wChain: {
      games: games.length,
      gamesWithMutations,
      mutationAvailabilityShare: share(gamesWithMutations, games.length),
      mutationBatches,
      nonEmptyMutationBatches,
      mutationEvents,
      pointsWithMutationW: instancePoints.length,
      pointsWithCreatedInstance: points.filter((p) => p.createdInstanceIds.length > 0).length,
      pointsWithSnapshotW,
      pointsWithoutDerivableEntity: points.length - pointsWithSnapshotW,
      zeroSnapshotWindowPoints: points.filter((p) => p.wSnapshot === 0).length,
      snapshotWindowPoints: pointsWithSnapshotW,
      attributionLevel: "instance",
      instanceAttributionPoints: instancePoints.length,
      legacyPoints: legacyPoints.length,
      legacyOnLiveStreamPoints,
      instanceOnEmptyStreamPoints,
      pointsWithCardInstance,
      cardInstanceShare: share(pointsWithCardInstance, points.length),
      pointsWithMultipleIdentificationCandidates: points.filter((p) => p.wMutationIdentificationCandidates > 1).length,
      pointsWithOpponentOnlyInstance: points.filter((p) => p.wMutationCardInstanceSideMatch === false).length,
      pointsWithDerivedInstance: points.filter((p) => p.wMutationDerivedInstanceIds.length > 0).length,
      pointsWithSourceSideDamage: points.filter((p) => p.wMutationSourceSide > 0).length,
      sourceSideDamageEvents: wMutationSourceSideSum,
      pointsEngineNoEffect: engineNoEffectHits,
      engineNoEffectByDefFallbackPoints: points.filter((p) => p.engineNoEffect && p.wMutationCardInstanceId === null).length,
      wMutationSum,
      eventCardPoints,
      wMutationEqualsEventCardPoints: wMutationSum === eventCardPoints,
      emChannel: {
        gamesWithChannel: emGames.length,
        gamesTotal: games.length,
        schema: emGames.length > 0 ? emGames[0].emChannelAvailability.schema : null,
        batches: emBatches,
        mutations: emMutations,
        cases: emCases,
        batchBasis: "两次 onPause 之间送达本侧（side 0）的全部 notify 批，按送达顺序拼接；与同条目 e 同区间",
        attributionLevel: "instance",
        writeReadCasesAgreeGames: emGames.filter((g) => g.emChannelAvailability.casesAgree).length,
        writeReadHeaderAgreeGames: emGames.filter((g) => g.emChannelAvailability.headerAgree).length,
        entriesWithoutBatch: emEntriesWithoutBatch,
        emptyMutationEntries: emEmptyMutationEntries,
        structureAligned: emStructureAligned,
        trailing: emTrailing,
        volume: {
          gamesWithControl: volumeGames.length,
          bytesWithChannel,
          bytesWithoutChannel,
          ratio: share(bytesWithChannel, bytesWithoutChannel),
          payloadBytes,
          perGameBytesWithChannel: volumeGames.length === 0 ? null : Math.round(bytesWithChannel / volumeGames.length),
          perGameBytesWithoutChannel: volumeGames.length === 0 ? null : Math.round(bytesWithoutChannel / volumeGames.length),
        },
      },
    },
    classes,
    crossCheck: {
      playCardAligned: points.length,
      playCardRaw,
      playCardDroppedByAlignment: playCardRaw - points.length,
      actionEntriesTotal,
      allEntriesTotal,
      actionEntriesAligned,
      alignmentShare: share(actionEntriesAligned, actionEntriesTotal),
      alignmentByCase,
      cHitsCore: cHits,
      cHitsView,
      cHitsAgree: cHits === cHitsView,
      wSnapshotSumMain,
      wSnapshotSumAlt,
      wSnapshotAgree: wSnapshotSumMain === wSnapshotSumAlt,
      perDefIdPointsSum: perDefIdAll.reduce((s, r) => s + r.points, 0),
      perDefIdWSnapshotSum: perDefIdAll.reduce((s, r) => s + r.wSnapshotSum, 0),
      perRulePointsSum: perRuleAll.reduce((s, r) => s + r.points, 0),
      aggregatesAgree: perDefIdAll.reduce((s, r) => s + r.points, 0) === points.length
        && perRuleAll.reduce((s, r) => s + r.points, 0) === points.length
        && perDefIdAll.reduce((s, r) => s + r.wSnapshotSum, 0) === wSnapshotSumMain,
      // ⑤ 归属链闭合：ΣW = Σ对象侧 + Σ源侧
      wMutationSum,
      wMutationObjectSideSum,
      wMutationSourceSideSum,
      wMutationCompositionAgrees: wMutationSum === wMutationObjectSideSum + wMutationSourceSideSum,
      // ⑥ 三视图（合计 / 逐 defId / 逐规则）闭合
      perDefIdWMutationSum,
      perRuleWMutationSum,
      perDefIdEngineNoEffectSum,
      perRuleEngineNoEffectSum,
      engineNoEffectViewsAgree: perDefIdEngineNoEffectSum === engineNoEffectHits
        && perRuleEngineNoEffectSum === engineNoEffectHits
        && perDefIdWMutationSum === wMutationSum
        && perRuleWMutationSum === wMutationSum,
      // ⑦ 定义级归属点数为 0（本脚本不实现该路径：defId 只用于识别新建派生实例）
      definitionLevelAttributionPoints: 0,
      // ── ④ EM 通道自检 ──────────────────────────────────────────────────
      emMutationsWrite: emGames.reduce((s, g) => s + g.emChannelAvailability.headerMutations, 0),
      emMutationsRead: emMutations,
      emBatchesWrite: emGames.reduce((s, g) => s + g.emChannelAvailability.headerBatches, 0),
      emBatchesRead: emBatches,
      emCasesAgree: emCasesMismatchKeys.length === 0,
      emCasesMismatchKeys,
      emStructureAligned,
      wEmSum,
      wEmBreakdownSum: wEmSkillUsedSum + wEmDamageSum + wEmHealSum + wEmModifyEntityVarSum + wEmCreateAttachmentSum + wEmOtherSum,
      perDefIdWEmSum,
      perRuleWEmSum,
      wEmAgree: wEmSum === wEmSkillUsedSum + wEmDamageSum + wEmHealSum + wEmModifyEntityVarSum + wEmCreateAttachmentSum + wEmOtherSum
        && perDefIdWEmSum === wEmSum
        && perRuleWEmSum === wEmSum,
    },
    perRun,
    perDefId: perDefIdAll.sort((a, b) => b.points - a.points || a.defId - b.defId),
    perRule: perRuleAll.sort((a, b) => b.points - a.points || a.rule.localeCompare(b.rule)),
    points,
    games,
    warnings,
  }
}

// ── ⑥ 渲染（报告用表格，机器生成 → 人工 REPORT.md 直接引用）──────────

export function renderLatePlayTables(report: LatePlayReport): string {
  const out: string[] = []
  const c = report.eventCoverage
  out.push("### 表 A-1 事件牌窗口派生覆盖率（主分母 = 引擎 `eventCard` 类型，`n = " + c.rows.length + "`）")
  out.push("")
  out.push("| 读数 | 计数 | 率 |")
  out.push("|---|---:|---:|")
  out.push("| **主分母**：`getData()` 里 `type = eventCard` 的 defId | " + c.denominatorGetData + " | 100% |")
  out.push("| ├ 其中牌组可获得（`obtainable=true`） | " + c.denominatorObtainable + " | " + pct(share(c.denominatorObtainable, c.denominatorGetData)) + " |")
  out.push("| └ 其中对局内生成牌（`obtainable=false`） | " + (c.denominatorGetData - c.denominatorObtainable) + " | " + pct(share(c.denominatorGetData - c.denominatorObtainable, c.denominatorGetData)) + " |")
  out.push("| 交叉核对①-b：源码 `cards/event/**` 的 `card(<id>)` | " + c.denominatorSourceScan + " | — |")
  out.push("| ①-b 越界（源码有、引擎侧不是/没有该事件牌） | " + c.onlyInSourceScan.length + " | — |")
  out.push("| ①-a 独有（源码扫描未覆盖，预期 = 生成牌） | " + c.onlyInGetData.length + " | — |")
  out.push("| card-face-table 查不到的 defId | " + c.missingInCardFace.length + " | " + pct(share(c.missingInCardFace.length, c.rows.length)) + " |")
  out.push("| **有 `triggerDerived`（触发式产出）** | " + c.withTriggerDerived + " | " + pct(c.triggerDerivedShare) + " |")
  out.push("| **能派生「本回合内触发窗口」** | " + c.thisTurnWindowDerivable + " | " + pct(c.thisTurnWindowShare) + " |")
  out.push("| 不可判定「本回合内触发窗口」 | " + c.undecidableThisTurnWindow + " | " + pct(share(c.undecidableThisTurnWindow, c.rows.length)) + " |")
  out.push("| proxy：源码块 `.oneDuration()` | " + c.proxyOneDuration + " | " + pct(share(c.proxyOneDuration, c.rows.length)) + " |")
  out.push("| proxy：源码块 `.duration(N)` | " + c.proxyDurationLiteral + " | " + pct(share(c.proxyDurationLiteral, c.rows.length)) + " |")
  out.push("| proxy：二者之一 | " + c.proxyEither + " | " + pct(c.proxyEitherShare) + " |")
  out.push("| 可获得子集：有 `triggerDerived` | " + c.obtainable.withTriggerDerived + " / " + c.obtainable.points + " | " + pct(share(c.obtainable.withTriggerDerived, c.obtainable.points)) + " |")
  out.push("| 可获得子集：proxy 二者之一 | " + c.obtainable.proxyEither + " / " + c.obtainable.points + " | " + pct(share(c.obtainable.proxyEither, c.obtainable.points)) + " |")
  out.push("")
  out.push("### 表 A-2 有 triggerDerived 的事件牌（全部；`n = " + c.withTriggerDerived + "`）")
  out.push("")
  out.push("| defId | 卡名 | triggerDerived | creates | oneDuration |")
  out.push("|---:|---|---|---|---|")
  for (const r of c.rows.filter((x) => x.hasTriggerDerived)) {
    out.push(`| ${r.defId} | ${r.name ?? "?"} | ${r.triggerDerivedKinds.join("+")} | ${r.creates.join("+") || "—"} | ${r.oneDuration ? "√" : "—"} |`)
  }
  out.push("")
  out.push("### 表 B 各 run 读数与胜率背景（n = 每 run 局数）")
  out.push("")
  out.push("| run | 局数 | playCard 点 | 未对齐 | 锚点依赖集 | weak-anchor | 胜/负/平 | 胜率 |")
  out.push("|---|---:|---:|---:|---|---|---|---:|")
  for (const r of report.perRun) {
    const anchorText = r.anchorDependencyN === null ? "n/a" : `n=${r.anchorDependencyN}`
    const weakText = r.weakAnchor === null ? "n/a" : r.weakAnchor ? "**true**" : "false"
    out.push(`| ${r.label} | ${r.gamesAnalyzed} | ${r.playCardPoints} | ${r.unmatched} | ${anchorText} | ${weakText} | ${r.wins}/${r.losses}/${r.draws} | ${pct(r.winRate)} |`)
  }
  out.push("")
  const cl = report.classes
  out.push("### 表 C A/B/C 类计数与分母（分母 = 可对齐 playCard 点，`n = " + cl.points + "`）")
  out.push("")
  out.push("| 类 | 可判定计数 | 不可判定计数 | 分母口径 |")
  out.push("|---|---:|---:|---|")
  out.push(`| A（本回合窗口派生） | ${cl.aDecidable}（候选 ${cl.aCandidates}：eventCard ${cl.aCandidatesEventCard} / 持续物 ${cl.aCandidatesOtherCard}） | ${cl.aUndecidable} | triggerDerived ≠ 本回合窗口，不可判定 |`)
  out.push(`| B（依赖集 ∧ 未满足元素费） | ${cl.bFirstConjunctHits}（仅第一合取项） | ${cl.bNa + (cl.bApplicable - cl.bFirstConjunctHits)} | 第二合取项 resourcePlan 为散文 |`)
  out.push(`| C（支援区将满） | ${cl.cHits} | ${cl.cApplicable - cl.cHits} | 只判「support 且打出前己方支援=3」 |`)
  out.push(`| **late-play（A∪B∪C）** | **n/a（不可计算）** | — | A/B 不可判定：${cl.latePlayNotComputableReason} |`)
  out.push(`| C 第一合取项候选率（**不是** late-play 率） | ${cl.cHits} / ${cl.points} | — | 率 = ${pct(cl.cFirstConjunctRate)} |`)
  out.push(`| engineNoEffect（机制子集，**不并入 A/B/C**） | ${cl.engineNoEffectHits} | — | 分母 ${cl.engineNoEffectDenominator}，率 ${pct(cl.engineNoEffectShare)}；口径 = ${cl.engineNoEffectBasis} |`)
  out.push("")
  out.push("### 表 D W(k) 链路可用性（① 归属链口径与互斥断言）")
  out.push("")
  out.push("| 读数 | 值 |")
  out.push("|---|---:|")
  out.push(`| 局数 | ${report.wChain.games} |`)
  out.push(`| 有非空变异批的局 | ${report.wChain.gamesWithMutations}（${pct(report.wChain.mutationAvailabilityShare)}） |`)
  out.push(`| 变异批总数 / 非空批 | ${report.wChain.mutationBatches} / ${report.wChain.nonEmptyMutationBatches} |`)
  out.push(`| 变异事件总数 | ${report.wChain.mutationEvents} |`)
  out.push(`| 归属层级（硬约束） | ${report.wChain.attributionLevel}（定义级归属未实现） |`)
  out.push(`| 走实例级链的点 | ${report.wChain.instanceAttributionPoints} |`)
  out.push(`| 走旧链的点（legacy-empty-stream-only） | ${report.wChain.legacyPoints} |`)
  out.push(`| 断言：流可用却走旧链 | ${report.wChain.legacyOnLiveStreamPoints} |`)
  out.push(`| 断言：空流却走实例链 | ${report.wChain.instanceOnEmptyStreamPoints} |`)
  out.push(`| 认出打出物实例的点 | ${report.wChain.pointsWithCardInstance}（${pct(report.wChain.cardInstanceShare)}） |`)
  out.push(`| 识别候选 > 1 的点（镜像局对手同 defId） | ${report.wChain.pointsWithMultipleIdentificationCandidates} |`)
  out.push(`| 只找到对手实例的点（侧属校验失败） | ${report.wChain.pointsWithOpponentOnlyInstance} |`)
  out.push(`| 窗口内认出派生实例的点 | ${report.wChain.pointsWithDerivedInstance} |`)
  out.push(`| 以 owned 实例为源的伤害：点数 / 条数 | ${report.wChain.pointsWithSourceSideDamage} / ${report.wChain.sourceSideDamageEvents} |`)
  out.push(`| ΣW（实例级） | ${report.wChain.wMutationSum} |`)
  out.push(`| 事件牌点数 | ${report.wChain.eventCardPoints} |`)
  out.push(`| 伪读数指纹：ΣW ≡ 事件牌点数 | ${report.wChain.wMutationEqualsEventCardPoints ? "**是（伪读数仍在）**" : "否（指纹消失）"} |`)
  out.push(`| 降级口径可得点 | ${report.wChain.pointsWithSnapshotW} |`)
  out.push(`| 降级口径无派生实体（n/a） | ${report.wChain.pointsWithoutDerivableEntity} |`)
  out.push(`| 降级口径窗口 usage 递减 = 0 | ${report.wChain.zeroSnapshotWindowPoints} / ${report.wChain.snapshotWindowPoints} |`)
  out.push("")
  out.push("### 表 D-2 engineNoEffect（② 机制子集）三视图")
  out.push("")
  out.push("| 视图 | 命中 | 分母 | 率 |")
  out.push("|---|---:|---:|---:|")
  const clE = report.classes
  out.push(`| 合计 | ${clE.engineNoEffectHits} | ${clE.engineNoEffectDenominator} | ${pct(clE.engineNoEffectShare)} |`)
  for (const r of report.perDefId) {
    out.push(`| defId ${r.defId}（${r.cardName ?? "?"}） | ${r.engineNoEffectHits} | ${r.points} | ${pct(share(r.engineNoEffectHits, r.points))} |`)
  }
  for (const r of report.perRule) {
    out.push(`| rule ${r.rule} | ${r.engineNoEffectHits} | ${r.points} | ${pct(share(r.engineNoEffectHits, r.points))} |`)
  }
  out.push("")
  out.push("### 表 E 逐 defId（按点数降序，前 20）")
  out.push("")
  out.push("| defId | 卡名 | 点 | triggerDerived | 依赖集命中 | C | W 实例点/Σ(对象+源) | engineNoEffect | 快照W 可用/Σ/零窗 |")
  out.push("|---:|---|---:|---|---:|---:|---|---:|---|")
  for (const r of report.perDefId.slice(0, 20)) {
    out.push(`| ${r.defId} | ${r.cardName ?? "?"} | ${r.points} | ${r.triggerDerivedKinds.join("+") || "—"} | ${r.inDependencySetHits} | ${r.cHits} | ${r.wMutationInstancePoints}/${r.wMutationSum}(${r.wMutationObjectSideSum}+${r.wMutationSourceSideSum}) | ${r.engineNoEffectHits} | ${r.wSnapshotAvailable}/${r.wSnapshotSum}/${r.zeroSnapshotWindows} |`)
  }
  out.push("")
  out.push("### 表 F 逐规则（按点数降序）")
  out.push("")
  out.push("| rule | 点 | C | ΣW | engineNoEffect | 快照W 可用/Σ/零窗 |")
  out.push("|---|---:|---:|---:|---:|---|")
  for (const r of report.perRule) {
    out.push(`| ${r.rule} | ${r.points} | ${r.cHits} | ${r.wMutationSum} | ${r.engineNoEffectHits} | ${r.wSnapshotAvailable}/${r.wSnapshotSum}/${r.zeroSnapshotWindows} |`)
  }
  out.push("")
  const x = report.crossCheck
  out.push("### 表 G 自检（两法对账）")
  out.push("")
  out.push("| 对账项 | 方法 A | 方法 B | 一致 |")
  out.push("|---|---:|---:|---|")
  out.push("| ① playCard 分母（对齐后 vs trace 原始） | " + x.playCardAligned + " | " + x.playCardRaw + " | 差 = " + x.playCardDroppedByAlignment + "（未对齐剔除） |")
  out.push("| ①b action 条目对齐率（分母不含 opening 三节；trace 总条目 " + x.allEntriesTotal + "） | " + x.actionEntriesAligned + " | " + x.actionEntriesTotal + " | " + pct(x.alignmentShare) + " |")
  out.push("| ② C 类命数（core 访问器 vs exposeState 视图） | " + x.cHitsCore + " | " + x.cHitsView + " | " + (x.cHitsAgree ? "一致" : "不一致") + " |")
  out.push("| ③ W' Σ（增量式 vs 取样序列式） | " + x.wSnapshotSumMain + " | " + x.wSnapshotSumAlt + " | " + (x.wSnapshotAgree ? "一致" : "不一致") + " |")
  out.push("| ④ 聚合闭合（ΣperDefId 点数 / ΣperRule 点数 / ΣperDefId W'） | " + x.perDefIdPointsSum + " / " + x.perRulePointsSum + " / " + x.perDefIdWSnapshotSum + " | " + report.classes.points + " / " + report.classes.points + " / " + x.wSnapshotSumMain + " | " + (x.aggregatesAgree ? "一致" : "不一致") + " |")
  out.push("| ⑤ W(k) 组成闭合（ΣW vs Σ对象侧 + Σ源侧） | " + x.wMutationSum + " | " + x.wMutationObjectSideSum + " + " + x.wMutationSourceSideSum + " | " + (x.wMutationCompositionAgrees ? "一致" : "不一致") + " |")
  out.push("| ⑥ 三视图闭合（ΣW 逐 defId/逐规则 vs 总；engineNoEffect 同） | " + x.perDefIdWMutationSum + " / " + x.perRuleWMutationSum + " / " + x.perDefIdEngineNoEffectSum + " / " + x.perRuleEngineNoEffectSum + " | " + x.wMutationSum + " / " + x.wMutationSum + " / " + report.classes.engineNoEffectHits + " / " + report.classes.engineNoEffectHits + " | " + (x.engineNoEffectViewsAgree ? "一致" : "不一致") + " |")
  out.push("| ⑦ 归属层级（定义级归属点数） | 0 | — | " + (x.definitionLevelAttributionPoints === 0 ? "实例级硬约束生效" : "失败") + " |")
  out.push("| ⑧ 链互斥断言（流可用走旧链 / 空流走实例链） | " + report.wChain.legacyOnLiveStreamPoints + " | " + report.wChain.instanceOnEmptyStreamPoints + " | " + (report.wChain.legacyOnLiveStreamPoints === 0 && report.wChain.instanceOnEmptyStreamPoints === 0 ? "0 违规" : "违规") + " |")
  out.push("| ⑨ EM 通道：写端 header 的 EM 条数 / 批数 vs 读侧重数 | " + x.emMutationsWrite + " / " + x.emBatchesWrite + " | " + x.emMutationsRead + " / " + x.emBatchesRead + " | " + (x.emCasesAgree && x.emMutationsWrite === x.emMutationsRead && x.emBatchesWrite === x.emBatchesRead ? "一致" : "不一致（mismatch keys: " + x.emCasesMismatchKeys.join(",") + "）") + " |")
  out.push("| ⑩ EM 通道：ΣW_em 闭合（拆分 / 逐 defId / 逐规则） | " + x.wEmSum + " | " + x.wEmBreakdownSum + " / " + x.perDefIdWEmSum + " / " + x.perRuleWEmSum + " | " + (x.wEmAgree ? "一致" : "不一致") + " |")
  out.push("")
  // ── ④ EM 归档通道（x 字段）读数 ──────────────────────────────────────────
  const em = report.wChain.emChannel
  out.push("### 表 I-1 EM 归档通道（`x` 字段）：逐 case 计数与结构对账")
  out.push("")
  out.push("| 读数 | 值 |")
  out.push("|---|---:|")
  out.push(`| 带通道的局 / 局总数 | ${em.gamesWithChannel} / ${em.gamesTotal} |`)
  out.push(`| 通道 schema | ${em.schema ?? "n/a（旧产物无 xs）"} |`)
  out.push(`| 批数（= 带 x 的条目） | ${em.batches} |`)
  out.push(`| EM 条数（读侧重数） | ${em.mutations} |`)
  out.push(`| 逐 case 写读一致局数（cases / header） | ${em.writeReadCasesAgreeGames} / ${em.writeReadHeaderAgreeGames} |`)
  out.push(`| 无 x 的条目 vs e 空条目（结构对齐：x 存在 ⟺ e 非空） | ${em.entriesWithoutBatch} / ${em.emptyMutationEntries} ⇒ ${em.structureAligned ? "对齐" : "**不对齐**"} |`)
  out.push(`| 尾批（最后一个暂停点之后的 EM） | ${em.trailing} |`)
  out.push(`| 体积：通道开 / 通道关 逐局落盘合计（n=${em.volume.gamesWithControl}） | ${em.volume.bytesWithChannel} / ${em.volume.bytesWithoutChannel} B（比值 ${em.volume.ratio === null ? "n/a" : em.volume.ratio.toFixed(3)}） |`)
  out.push(`| 体积：通道 store 自身载荷 | ${em.volume.payloadBytes} B |`)
  out.push(`| 体积：逐局均值（开 / 关） | ${em.volume.perGameBytesWithChannel ?? "n/a"} / ${em.volume.perGameBytesWithoutChannel ?? "n/a"} B |`)
  out.push(`| 批口径 | ${em.batchBasis} |`)
  out.push(`| 归属层级（硬约束） | ${em.attributionLevel}（与 W(k) 同一纪律） |`)
  out.push("")
  out.push("| case | 条数 | 占比 |")
  out.push("|---|---:|---:|")
  const emTotal = Object.values(em.cases).reduce((a, b) => a + b, 0)
  for (const [caseName, count] of Object.entries(em.cases).sort((a, b) => b[1] - a[1])) {
    out.push(`| ${caseName} | ${count} | ${pct(share(count, emTotal))} |`)
  }
  out.push("")
  const clEm = report.classes
  out.push("### 表 I-2 EM 通道归属腿（与 W(k) 并列，**不并入**）")
  out.push("")
  out.push("| 读数 | 值 |")
  out.push("|---|---:|")
  out.push(`| 通道可用且认出卡实例的点 | ${clEm.pointsEmChannelAvailable} / ${clEm.points} |`)
  out.push(`| **ΣW_em（实例级归属的 EM）** | **${clEm.wEmSum}** |`)
  out.push(`| ├ 通道② skillUsed（callerId = 卡实例） | ${clEm.wEmSkillUsedSum} |`)
  out.push(`| ├ damage 伤害（sourceId, healKind=0） | ${clEm.wEmDamageSum} |`)
  out.push(`| ├ damage 治疗（sourceId, healKind≠0） | ${clEm.wEmHealSum} |`)
  out.push(`| ├ modifyEntityVar（entityId） | ${clEm.wEmModifyEntityVarSum} |`)
  out.push(`| ├ createAttachment（masterCardId） | ${clEm.wEmCreateAttachmentSum} |`)
  out.push(`| └ 其余 case | ${clEm.wEmOtherSum} |`)
  out.push(`| W_em > 0 的点 | ${clEm.pointsWithEmAttribution} / ${clEm.points} |`)
  out.push(`| **事件牌子集：W_em > 0 的点 / ΣW_em** | **${clEm.eventCardPointsWithEmAttribution} / ${clEm.eventCardWEmSum}**（事件牌点 ${report.wChain.eventCardPoints}） |`)
  out.push(`| 区间上界：窗口内 EM 总条数（含对手与协议事件，非归属） | ${clEm.emWindowEmsSum} |`)
  out.push(`| 通道①可观测面：窗口内 handleEvent 条数（无源 id ⇒ 不归属） | ${clEm.emHandleEventsSum} |`)
  out.push("")
  out.push("### 表 I-3 逐 defId 的 EM 通道读数（按点数降序，前 20）")
  out.push("")
  out.push("| defId | 卡名 | 点 | ΣW_em | ├ skillUsed | W_em>0 点 |")
  out.push("|---:|---|---:|---:|---:|---:|")
  for (const r of report.perDefId.slice(0, 20)) {
    out.push(`| ${r.defId} | ${r.cardName ?? "?"} | ${r.points} | ${r.wEmSum} | ${r.wEmSkillUsedSum} | ${r.pointsWithEmAttribution} |`)
  }
  out.push("")
  out.push("### 表 G-2 逐 actionCase 对齐账（raw → aligned）")
  out.push("")
  out.push("| actionCase | raw | aligned | 对齐率 |")
  out.push("|---|---:|---:|---:|")
  for (const [actionCase, counts] of Object.entries(x.alignmentByCase).sort((a, b) => b[1].raw - a[1].raw)) {
    out.push("| " + actionCase + " | " + counts.raw + " | " + counts.aligned + " | " + pct(share(counts.aligned, counts.raw)) + " |")
  }
  out.push("")
  out.push("### 表 H 逐局实例清单（全量 " + report.points.length + " 条，按 run/game/seq）")
  out.push("")
  out.push("| run | game | round | seq | defId | 卡名 | 类别标记 | rule | W(k) | 证据 |")
  out.push("|---|---|---:|---:|---:|---|---|---|---:|---|")
  for (const p of report.points) {
    const marks: string[] = []
    if (p.triggerDerivedKinds.length > 0) marks.push(`A候选(${p.triggerDerivedKinds.join("+")})`)
    if (p.inDependencySet === true) marks.push("B₁")
    if (p.cSupportFull) marks.push("C")
    if (marks.length === 0) marks.push("—")
    if (p.engineNoEffect) marks.push("engineNoEffect")
    const w = `${p.wMutation}[${p.wMutationBasis === "instance-attribution" ? "inst" : "legacy"}]`
      + `(obj${p.wMutationObjectSide}+src${p.wMutationSourceSide})`
    out.push(`| ${p.runLabel} | ${p.game} | ${p.round} | ${p.seq} | ${p.defId} | ${p.cardName ?? "?"} | ${marks.join(" ")} | ${p.rule} | ${w} | ${p.evidence} |`)
  }
  out.push("")
  return out.join("\n")
}

/**
 * late-play P0 全量读数（`LatePlayFeasibilityV3`）：run 目录 → 报告对象。
 *
 * 与旧一次性脚本**同一份计算**（本函数 = 原文 `feasibility.ts` 主入口的逐行搬家，
 * 只有三处机械替换：`cli.runDirs`/`cli.controlRunDirs`/`cli.side` → 形参）。
 * 归 reflect 证据段（`cli/late-play-section.ts`）与 `scripts/analysis/late-play/feasibility.ts`
 * **同一调用** ⇒ 段里的数字与 CLI 产物逐字段同源，禁止第二份实现。
 *
 * @throws 归属链启动断言失败（`assertAttributionDiscipline`：流可用却走旧链）
 */
export interface LatePlayAnalyzeOptions {
  /** 证据 run 目录（`plan:batch` 产物，目录下含逐局 game 子目录） */
  runDirs: readonly string[]
  /** 通道关的对照批（可选；只用于体积对账，不参与归属读数） */
  controlRunDirs?: readonly string[]
  /** 观察侧（计划所属方） */
  side?: Side
}

export async function analyzeLatePlay(opts: LatePlayAnalyzeOptions): Promise<LatePlayReport> {
  const runDirs = [...opts.runDirs]
  const controlRunDirs = [...(opts.controlRunDirs ?? [])]
  const side: Side = opts.side ?? 0
  /** 未声明/无法解析 `gv` 的局回落这个版本（= 旧口径；仍是「按 run 取数」的一部分） */
  const defaultVersion: Version = CURRENT_VERSION

  const perRun: RunSummary[] = []
  const allPoints: PointRow[] = []
  const allGames: GameRow[] = []
  const warnings: string[] = []

  // 通道关的对照批（可选）：run basename → game 目录名 → game_state_log.json 字节数。
  // 只用于体积对账（同 basename + 同 game 名逐局配对），不参与任何归属读数。
  const controlBytes = new Map<string, Map<string, number>>()
  for (const controlArg of controlRunDirs) {
    const controlDir = resolve(controlArg)
    const controlLabel = basename(controlDir)
    let controlGames: string[]
    try {
      controlGames = await listGameDirs(controlDir)
    } catch {
      warnings.push(`${controlLabel}: 对照批目录不可读，体积对账跳过`)
      continue
    }
    const perGame = new Map<string, number>()
    for (const game of controlGames) {
      const bytes = stateLogBytesOf(join(controlDir, game, "game_state_log.json"))
      if (bytes > 0) perGame.set(game, bytes)
    }
    controlBytes.set(controlLabel, perGame)
  }

  for (const runDirArg of runDirs) {
    const runDir = resolve(runDirArg)
    const label = basename(runDir)
    let gameNames: string[]
    try {
      gameNames = await listGameDirs(runDir)
    } catch {
      warnings.push(`${label}: run 目录不可读（不是 plan:batch 产物？），跳过`)
      continue
    }
    if (gameNames.length === 0) {
      warnings.push(`${label}: 无 game-* 子目录，跳过`)
      continue
    }
    // planId 从首局 trace 取（同 run 目录内应与 plan 文件一致；不一致时记 warning）
    const firstTrace = await readJson(join(runDir, gameNames[0], traceFileNameOf(side))) as PlanTraceFile | null
    const planId = typeof firstTrace?.planId === "string" ? firstTrace.planId : null
    const { planPath, anchor, searched } = await resolvePlanAndAnchor(runDir, planId)
    if (anchor === null) {
      warnings.push(`${label}: 未解析到锚点旁档（planId=${planId ?? "?"}；搜过 ${searched.join(", ") || "（无 ../plans）"}）⇒ B 类整 run 记 n/a`)
    }
    const dependencySet = anchor === null ? null : new Set(anchor.dependencyDefIds)
    const results: Record<string, number> = {}
    let pointsInRun = 0
    let alignedInRun = 0
    let unmatchedInRun = 0
    let gamesAnalyzed = 0
    for (const game of gameNames) {
      const { loaded, warning } = await loadGame(runDir, label, game, side, defaultVersion, dependencySet)
      if (warning !== null) warnings.push(warning)
      if (loaded === null) continue
      gamesAnalyzed++
      pointsInRun += loaded.rows.length
      alignedInRun += loaded.alignment.aligned.length
      unmatchedInRun += loaded.unmatched
      allPoints.push(...loaded.rows)
      const summary = loaded.trace.summary as { result?: unknown; rounds?: unknown } | undefined
      const result = typeof summary?.result === "string" ? summary.result : null
      if (result !== null) results[result] = (results[result] ?? 0) + 1
      allGames.push({
        runLabel: label,
        game,
        gameVersion: loaded.gameVersion,
        result,
        rounds: typeof summary?.rounds === "number" ? summary.rounds : null,
        side: loaded.side,
        entries: loaded.trace.entries.length,
        aligned: loaded.alignment.aligned.length,
        unmatched: loaded.unmatched,
        playCardPoints: loaded.rows.length,
        playCardRaw: loaded.trace.entries.filter((e) => e.method === "action" && e.chosen?.actionCase === "playCard").length,
        alignmentByCase: alignmentByCaseOf(loaded.trace, loaded.alignment),
        mutationAvailability: loaded.mutationAvailability,
        emChannelAvailability: loaded.emChannelAvailability,
        controlStateLogBytes: controlBytes.get(label)?.get(game) ?? null,
        warnings: loaded.unmatched > 0 ? 1 : 0,
      })
    }
    const wins = results.win ?? 0
    const losses = results.loss ?? 0
    const draws = results.draw ?? 0
    const anchorDependencyN = anchor === null ? null : anchor.dependencyDefIds.length
    perRun.push({
      label,
      dir: runDir,
      gameDirCount: gameNames.length,
      gamesAnalyzed,
      planId,
      planPath,
      anchor,
      anchorDependencyN,
      // ④ weak-anchor：有锚点且依赖集规模 n < 3；无锚点照旧 n/a（null）
      weakAnchor: anchorDependencyN === null ? null : anchorDependencyN < WEAK_ANCHOR_THRESHOLD,
      results,
      winRate: share(wins, wins + losses + draws),
      wins,
      losses,
      draws,
      playCardPoints: pointsInRun,
      aligned: alignedInRun,
      unmatched: unmatchedInRun,
    })
  }

  // ① 事件牌静态覆盖率：**按批内实际出现的版本**各算一遍（单版本批 ⇒ 与旧口径同值）。
  // 跨版本批只把首个版本放进 `eventCoverage`（旧读侧的唯一键），其余并列进 `coverageByVersion`。
  const versionsUsed = [...new Set(allGames.map((g) => g.gameVersion))]
  const versionOrder: Version[] = versionsUsed.length > 0 ? versionsUsed : [defaultVersion]
  const coverageByVersion: Record<string, EventCardCoverage> = {}
  for (const version of versionOrder) {
    const assets = assetsOfVersion(version)
    coverageByVersion[version] = collectEventCoverage(assets.table, assets.data)
  }
  const coverage = coverageByVersion[versionOrder[0]]
  if (versionOrder.length > 1) {
    warnings.push(`跨版本批（${versionOrder.join(", ")}）：eventCoverage 取 ${versionOrder[0]}，其余版本见 coverageByVersion`)
  }

  // ① 启动断言：两条归属链的适用条件双向互斥（违反即抛错，不落盘）
  assertAttributionDiscipline(allGames, allPoints)

  const report = aggregate(coverage, coverageByVersion, perRun, allPoints, allGames, warnings, {
    runDirs: runDirs.map((d) => resolve(d)),
    cleanRepoRunRootPresent: existsSync(join(import.meta.dirname, "..", "..", "..", "..", "..", "output", "plan-oneshot")),
  })
  return report
}

// ── ⑧ reflect 证据段用的**逐规则读数**（2026-10-20，P4） ────────────────────

/**
 * 逐规则 late-play 读数（`# Late-play evidence` 段的表格行 = 本结构）。
 *
 * 为什么在 `pointRows` 上重算而不读 `report.perRule`：报告的 perRule 是 P0 期的
 * 三读数视图（points / C / ΣW / ΣW_em / zeroSnapshotWindows），**不含** B₁ 与
 * 「W_em 可判面内 W_em=0」这两个 P4 要展示的列；在此处补两列，口径与 `classes` 同源
 * （B₁ = `inDependencySet === true`、C₁ = `cSupportFull`、E = `engineNoEffect`、
 * W_em 可判面 = `emChannelAvailable`），不改任何既有读数。
 */
export interface LatePlayRuleRow {
  rule: string
  points: number
  /** B₁ = 打出牌 defId ∈ 锚点依赖集（B 类**第一合取项**；无锚点的 run 恒 0，不是「不含依赖牌」） */
  b1: number
  /** C₁ = 支援牌打出时支援区已 3 格（C 类第一合取项） */
  c1: number
  /** E = `engineNoEffect`（引擎自述「打出无任何效果」，机制子集） */
  e: number
  /** W_em 可判面：EM 通道可用且认出了打出物实例的点数（分母） */
  wEmApplicable: number
  /** 可判面内 W_em = 0 的点数 */
  wEmZero: number
  wEmSum: number
}

/**
 * 纯函数：决策点 → 逐规则读数，按「W_em=0 率」降序（无 W_em 可判面的桶排最后）。
 *
 * 排序口径（单一来源，测试可钉）：① `wEmZero / wEmApplicable` 降序（null 视为 −1）；
 * ② 点数降序；③ 规则键字典序（保证同输入恒同序 ⇒ 段逐字节可复现）。
 * `topN` 省略 ⇒ 返回全部行（调用方自己截断；段渲染取 10）。
 */
export function latePlayRuleRows(points: readonly PointRow[], topN?: number): LatePlayRuleRow[] {
  const byRule = new Map<string, LatePlayRuleRow>()
  for (const p of points) {
    const row = byRule.get(p.rule) ?? { rule: p.rule, points: 0, b1: 0, c1: 0, e: 0, wEmApplicable: 0, wEmZero: 0, wEmSum: 0 }
    row.points++
    if (p.inDependencySet === true) row.b1++
    if (p.cSupportFull) row.c1++
    if (p.engineNoEffect) row.e++
    row.wEmSum += p.wEm
    if (p.emChannelAvailable) {
      row.wEmApplicable++
      if (p.wEm === 0) row.wEmZero++
    }
    byRule.set(p.rule, row)
  }
  const zeroRate = (r: LatePlayRuleRow): number => (r.wEmApplicable > 0 ? r.wEmZero / r.wEmApplicable : -1)
  const rows = [...byRule.values()].sort((a, b) => {
    const d = zeroRate(b) - zeroRate(a)
    if (d !== 0) return d
    if (b.points !== a.points) return b.points - a.points
    return a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0
  })
  return topN === undefined ? rows : rows.slice(0, topN)
}
