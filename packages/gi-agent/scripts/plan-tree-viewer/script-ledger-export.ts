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
 * script-ledger-export.ts — 把「脚本台账」（option sequences P1/P2）桥接给
 * plan-tree-viewer 的零依赖 .mjs 管线。
 *
 * 契约（冻结）：`scripts/plan-tree-viewer/script-ledger.contract.md`。
 * 产物形状 `PlanTreeScriptLedgerV1` 见契约 §1；合并进 manifest 的
 * `tree.scriptLedger` = `CompactScriptLedger` 见契约 §2；比率口径见契约 §3。
 *
 * 判据**唯一来源**（本脚本只做「读 plan + 读 trace → 调纯函数 → 落 JSON」）：
 *   - 脚本 schema / trace 事件词表：`src/runtime/plan-oneshot/game-plan-v2.ts`
 *   - 逐意图 / 逐步脚本读数、事件计数：`src/runtime/plan-oneshot/mesh-stats.ts`
 *     （`collectMeshStatics` + `aggregateMeshTraces`）
 *   - 归因键 `intent:<id>:script:<k>`：`src/runtime/plan-oneshot/rule-key.ts`
 *
 * **本脚本的局部增量**（mesh-stats 不覆盖、故在此实现；改口径必须同步契约 §3）：
 *   1. `checkpoint_fail` 的**策略拆分**（`checkpointFailFrozen` = policy
 *      `fallback-to-rules`、`checkpointFailSkip` = policy `skip-step`）——REPORT §3 的
 *      「让位总量」口径需要它（`option-seq-skeleton.ts` 的报告侧也是就地算的）；
 *   2. 静态步分类（`hasDiceGate` / `thenKind` / `tautologicalCheckpoint` /
 *      `restartNoHorizon`）；
 *   3. 三个比率（契约 §3）。
 *   逐条 trace 事件的**逐步**计数也在此重算一遍（不用 mesh-stats 的
 *   `scriptStepEvents`，因其内部键是 `${intent}${step}` 字符串拼接，跨意图可能撞键）。
 *
 * 用法（packages/gi-agent 目录内；由 build-manifest.mjs 自动调用）：
 *   pnpm exec gnx scripts/plan-tree-viewer/script-ledger-export.ts \
 *     --manifest output/_viewer/manifest.json \
 *     --root output \
 *     --out output/_viewer/script-ledger.json \
 *     [--prev output/_viewer/script-ledger.json]   # 增量：plan mtime/size + trace 集合未变则复用
 *     [--quiet]
 *
 * 增量语义：只对**声明了脚本**的树读 trace（其余树 `skipped`，不读盘）。复用判据 =
 * plan 的 (mtimeMs, size) **且** trace 集合指纹（相对路径 + size + mtimeMs 排序后 sha1
 * 前 12 位）都未变——重跑同一棵树的批（plan 不变、trace 变了）会正确重算。
 *
 * 授权边界：只读 manifest / plan JSON / plan_trace JSON，只写 --out。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import type { Dirent, Stats } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { PlanIntentV2, ScriptEventV2, ScriptPolicyV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import { intentScriptRuleRefOf, isTautologicalWhen } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import { isAnyOfWhenCondition } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { WhenConditionV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import { aggregateMeshTraces, collectMeshStatics } from "../../src/runtime/plan-oneshot/mesh-stats.js"
import type { MeshPlanInput, MeshTraceEntry } from "../../src/runtime/plan-oneshot/mesh-stats.js"
import { formatRuleKey } from "../../src/runtime/plan-oneshot/rule-key.js"

/* ─────────────────────────── 判据指纹 ─────────────────────────── */

/** 判据指纹输入（相对本脚本）：schema + 事件词表 + 聚合 + 归因键 + 本脚本自身 */
const JUDGEMENT_FILES = [
  "../../src/runtime/plan-oneshot/game-plan-v2.ts",
  "../../src/runtime/plan-oneshot/game-plan-v1.ts",
  "../../src/runtime/plan-oneshot/intent-machine.ts",
  "../../src/runtime/plan-oneshot/mesh-stats.ts",
  "../../src/runtime/plan-oneshot/chain-stats.ts",
  "../../src/runtime/plan-oneshot/rule-key.ts",
  "./script-ledger-export.ts",
]

/** sha256(判据源码 + 桥接脚本) 前 12 位十六进制；读不到的文件按 `missing:<rel>` 计入 */
export function judgementFingerprint(): string {
  const h = createHash("sha256")
  for (const rel of JUDGEMENT_FILES) {
    try {
      h.update(readFileSync(fileURLToPath(new URL(rel, import.meta.url))))
    } catch {
      h.update(`missing:${rel}`)
    }
  }
  return h.digest("hex").slice(0, 12)
}

/* ─────────────────────────── 形状（契约 §1 / §2） ─────────────────────────── */

/** 契约 §2 的事件计数桶（`checkpointFail` = frozen + skip） */
export interface ScriptEventTotals {
  advance: number
  restart: number
  exhausted: number
  stepMiss: number
  abort: number
  checkpointFail: number
  checkpointFailFrozen: number
  checkpointFailSkip: number
}

/** 契约 §2 的逐步行 */
export interface ScriptStepRow {
  step: number
  id: string | null
  ruleRef: string
  hits: number
  thenMiss: number
  availability: number
  previewFiltered: number
  disabled: number
  constraint: number
  tautologicalCheckpoint: boolean
  hasDiceGate: boolean
  thenKind: "skill_type" | "skill_def_id" | "other"
  events: { advance: number; stepMiss: number; checkpointFail: number; abort: number }
}

/** 契约 §2 的逐意图行 */
export interface ScriptIntentLedger {
  id: string
  steps: number
  afterExhausted: "fallback-to-rules" | "restart"
  entries: number
  events: number
  eventTotals: ScriptEventTotals
  yieldRate: number | null
  advanceRestartRate: number | null
  stepMissRate: number | null
  stepRows: ScriptStepRow[]
}

/** 契约 §2 的 CompactScriptLedger */
export interface CompactScriptLedger {
  declared: boolean
  intents: number
  steps: number
  restartIntents: number
  diceGateSteps: number
  skillTypeSteps: number
  pinnedSkillSteps: number
  tautologicalSteps: number
  restartNoHorizon: string[]
  traces: number
  entries: number
  events: number
  eventTotals: ScriptEventTotals
  yieldRate: number | null
  advanceRestartRate: number | null
  stepMissRate: number | null
  perIntent: ScriptIntentLedger[]
}

interface LedgerEntry {
  relPath: string
  planId: string | null
  mtimeMs: number
  size: number
  traceSig?: string
  compact?: CompactScriptLedger
  error?: string
}

interface LedgerDoc {
  version: string
  source?: { judgement?: string; trees?: Record<string, LedgerEntry> }
  trees?: Record<string, LedgerEntry>
}

interface ManifestTree {
  key: string
  relPath: string
  summary?: { planId?: string; counts?: { scriptSteps?: number } }
}
interface ManifestDoc {
  version?: string
  generatedAt?: string
  datasets?: Array<{ id?: string; trees?: ManifestTree[] }>
}

/* ─────────────────────────── 口径（契约 §3） ─────────────────────────── */

const round4 = (v: number): number => Math.round(v * 10000) / 10000

function emptyTotals(): ScriptEventTotals {
  return {
    advance: 0,
    restart: 0,
    exhausted: 0,
    stepMiss: 0,
    abort: 0,
    checkpointFail: 0,
    checkpointFailFrozen: 0,
    checkpointFailSkip: 0,
  }
}

/** 契约 §3：`events === 0 ⇒ 三个比率一律 null`（n/a，不报 0） */
export function ratesOf(t: ScriptEventTotals, events: number): {
  yieldRate: number | null
  advanceRestartRate: number | null
  stepMissRate: number | null
} {
  if (!Number.isFinite(events) || events <= 0) return { yieldRate: null, advanceRestartRate: null, stepMissRate: null }
  return {
    yieldRate: round4((t.stepMiss + t.checkpointFailFrozen) / events),
    advanceRestartRate: round4((t.advance + t.restart) / events),
    stepMissRate: round4(t.stepMiss / events),
  }
}

/* ─────────────────────────── trace → MeshTraceEntry ─────────────────────────── */

const TRACE_FILE_RE = /^plan_trace(?:\.side\d+)?\.json$/

/** trace 的 `matchedRule`（扁平层标注）→ 归因键；无法解析 = null */
export function matchedRuleKeyOf(matchedRule: unknown): string | null {
  if (matchedRule === null || typeof matchedRule !== "object") return null
  const m = matchedRule as Record<string, unknown>
  const scope = m.scope
  if (scope !== "global" && scope !== "phase" && scope !== "opening" && scope !== "script") return null
  const layer = m.layer
  if (layer !== undefined && layer !== "general" && layer !== "single" && layer !== "intent") return null
  // script 层的 priority = 步序（rule-key.ts 注记）；trace 另带 scriptStep，优先取它
  const priority = scope === "script" ? (typeof m.scriptStep === "number" ? m.scriptStep : Number(m.priority ?? 0)) : Number(m.priority ?? 0)
  if (!Number.isFinite(priority)) return null
  try {
    return formatRuleKey({
      scope,
      priority,
      phaseId: typeof m.phaseId === "string" ? m.phaseId : null,
      ...(layer === undefined ? {} : { layer }),
      layerLabel: typeof m.layerLabel === "string" ? m.layerLabel : null,
      intentId: typeof m.intentId === "string" ? m.intentId : null,
    })
  } catch {
    return null
  }
}

const asArray = <T>(v: unknown): readonly T[] => (Array.isArray(v) ? (v as readonly T[]) : [])

/** 一份 plan_trace.json → mesh-stats 的条目视图（只取聚合需要的键） */
export function toMeshEntries(doc: unknown): MeshTraceEntry[] {
  const raw = (doc as { entries?: unknown })?.entries
  if (!Array.isArray(raw)) return []
  return raw.map((e) => {
    const r = (e ?? {}) as Record<string, unknown>
    const out: MeshTraceEntry = { matchedRuleKey: matchedRuleKeyOf(r.matchedRule) }
    if (r.thenMiss !== undefined) out.thenMiss = asArray<string>(r.thenMiss)
    if (r.thenMissAvailability !== undefined) out.thenMissAvailability = asArray<string>(r.thenMissAvailability)
    if (r.thenMissPreviewFiltered !== undefined) out.thenMissPreviewFiltered = asArray<string>(r.thenMissPreviewFiltered)
    if (r.thenMissDisabled !== undefined) out.thenMissDisabled = asArray<string>(r.thenMissDisabled)
    if (r.intent !== undefined) out.intent = r.intent as MeshTraceEntry["intent"]
    if (r.intentVerdict !== undefined) out.intentVerdict = r.intentVerdict as MeshTraceEntry["intentVerdict"]
    if (r.script !== undefined) out.script = r.script as MeshTraceEntry["script"]
    return out
  })
}

/** 条目级脚本事件的**完整序列**（`events[]` ≥2 项才落键；缺省 = 单一终局事件） */
function scriptEventListOf(script: { step?: unknown; event?: unknown; policy?: unknown; events?: unknown }): Array<{ step: number; event: ScriptEventV2; policy?: ScriptPolicyV2 }> {
  const list = Array.isArray(script.events) ? script.events : null
  const src = list !== null && list.length > 0 ? list : [script]
  const out: Array<{ step: number; event: ScriptEventV2; policy?: ScriptPolicyV2 }> = []
  for (const raw of src) {
    const r = (raw ?? {}) as Record<string, unknown>
    const event = r.event
    if (typeof event !== "string") continue
    out.push({
      step: typeof r.step === "number" ? r.step : -1,
      event: event as ScriptEventV2,
      ...(typeof r.policy === "string" ? { policy: r.policy as ScriptPolicyV2 } : {}),
    })
  }
  return out
}

const SCRIPT_EVENT_KEYS: readonly ScriptEventV2[] = ["advance", "step_miss", "checkpoint_fail", "abort", "exhausted", "restart"]

function isScriptEvent(v: unknown): v is ScriptEventV2 {
  return typeof v === "string" && (SCRIPT_EVENT_KEYS as readonly string[]).includes(v)
}

/* ─────────────────────────── 静态面 ─────────────────────────── */

const hasDiceField = (field: unknown): boolean => typeof field === "string" && field.startsWith("dice.")

/** checkpoint 里是否有骰费可用性闸（`dice.*`；anyOf 组成员也算） */
export function hasDiceGateOf(checkpoint: unknown): boolean {
  for (const c of asArray<WhenConditionV1>(checkpoint)) {
    if (isAnyOfWhenCondition(c)) {
      if (c.anyOf.some((m) => hasDiceField(m?.field))) return true
    } else if (hasDiceField((c as { field?: unknown })?.field)) {
      return true
    }
  }
  return false
}

/** 恒真 checkpoint（省略或 `[]`；判据用 game-plan-v2 的 `isTautologicalWhen`，不另写） */
export const isTautologicalCheckpoint = (checkpoint: unknown): boolean =>
  checkpoint === undefined || (Array.isArray(checkpoint) && isTautologicalWhen(checkpoint as WhenConditionV1[]))

function thenKindOf(then: unknown): "skill_type" | "skill_def_id" | "other" {
  if (then === null || typeof then !== "object") return "other"
  const t = then as Record<string, unknown>
  if (t.skill_type !== undefined && t.skill_type !== null) return "skill_type"
  if (t.skill_def_id !== undefined && t.skill_def_id !== null) return "skill_def_id"
  return "other"
}

interface IntentStatic {
  id: string
  steps: number
  afterExhausted: "fallback-to-rules" | "restart"
  /** restart 且无 `horizon.max`（validate #20d 的同判据；lint 不重复报） */
  restartNoHorizon: boolean
  stepMeta: Array<{ id: string | null; tautological: boolean; diceGate: boolean; thenKind: "skill_type" | "skill_def_id" | "other" }>
}

function scriptOf(intent: PlanIntentV2): { steps: unknown[]; after_exhausted?: unknown } | null {
  const s = (intent as unknown as { script?: unknown }).script
  if (s === null || typeof s !== "object" || Array.isArray(s)) return null
  const steps = (s as { steps?: unknown }).steps
  if (!Array.isArray(steps)) return null
  return { steps, after_exhausted: (s as { after_exhausted?: unknown }).after_exhausted }
}

/** 逐意图静态面（只含声明了 script 的意图） */
export function staticIntentsOf(plan: unknown): IntentStatic[] {
  const intents = (plan as { intents?: unknown })?.intents
  if (!Array.isArray(intents)) return []
  const out: IntentStatic[] = []
  for (const raw of intents) {
    if (raw === null || typeof raw !== "object") continue
    const intent = raw as PlanIntentV2
    if (typeof intent.id !== "string" || intent.id === "") continue
    const script = scriptOf(intent)
    if (script === null) continue
    const afterExhausted = script.after_exhausted === "restart" ? "restart" : "fallback-to-rules"
    const horizonMax = (intent as { horizon?: { max?: unknown } }).horizon?.max
    out.push({
      id: intent.id,
      steps: script.steps.length,
      afterExhausted,
      restartNoHorizon: afterExhausted === "restart" && typeof horizonMax !== "number",
      stepMeta: script.steps.map((rawStep) => {
        const s = (rawStep ?? {}) as Record<string, unknown>
        return {
          id: typeof s.id === "string" && s.id !== "" ? s.id : null,
          tautological: isTautologicalCheckpoint(s.checkpoint),
          diceGate: hasDiceGateOf(s.checkpoint),
          thenKind: thenKindOf(s.then),
        }
      }),
    })
  }
  return out
}

/* ─────────────────────────── trace 发现 ─────────────────────────── */

/** run 归档根（与 build-manifest 的命名根一致：batches / battles） */
const RUN_ROOTS = ["batches", "battles"]
/** 下探深度（batches/<deck>/game-0001/plan_trace.json = 2 层目录） */
const RUN_MAX_DEPTH = 4

interface TraceFile {
  relPath: string
  absPath: string
  size: number
  mtimeMs: number
}

function collectTraceFiles(datasetDir: string, rootDir: string, planId: string | null): TraceFile[] {
  const out: TraceFile[] = []
  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > RUN_MAX_DEPTH) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const abs = join(dir, ent.name)
      const childRel = rel === "" ? ent.name : `${rel}/${ent.name}`
      if (ent.isDirectory()) {
        walk(abs, childRel, depth + 1)
        continue
      }
      if (!TRACE_FILE_RE.test(ent.name)) continue
      let st: Stats
      try {
        st = statSync(abs)
      } catch {
        continue
      }
      if (planId !== null) {
        // planId 对不上就跳过（绝不按目录名硬配——与 build-manifest 的实战证据同一纪律）
        let doc: { planId?: unknown }
        try {
          doc = JSON.parse(readFileSync(abs, "utf-8")) as { planId?: unknown }
        } catch {
          continue
        }
        if (doc?.planId !== planId) continue
      }
      out.push({ relPath: `${rootDir}/${childRel}`.replace(/\\/g, "/"), absPath: abs, size: st.size, mtimeMs: Math.round(st.mtimeMs) })
    }
  }
  for (const runRoot of RUN_ROOTS) walk(join(datasetDir, runRoot), runRoot, 1)
  out.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
  return out
}

function traceSigOf(files: readonly TraceFile[]): string {
  const h = createHash("sha1")
  for (const f of files) h.update(`${f.relPath}\u0000${f.size}\u0000${f.mtimeMs}\n`)
  return h.digest("hex").slice(0, 12)
}

/* ─────────────────────────── 主计算 ─────────────────────────── */

/**
 * 一棵树 → CompactScriptLedger。`traces` = 已解析的 trace 文档（与 `traceFiles` 同序）。
 * 无脚本面 ⇒ null。
 */
export function compactLedgerOf(plan: unknown, traceDocs: readonly unknown[]): CompactScriptLedger | null {
  const statics = staticIntentsOf(plan)
  const model = collectMeshStatics(plan as unknown as MeshPlanInput)
  const traces = traceDocs.map(toMeshEntries)
  const readout = aggregateMeshTraces(model, traces)

  // ── trace 侧：逐意图 / 逐步事件账（含策略拆分；契约 §3 的分母 `events`）──
  const totalsById = new Map<string, ScriptEventTotals>()
  const entriesById = new Map<string, number>()
  const eventsById = new Map<string, number>()
  const stepEvents = new Map<string, { advance: number; stepMiss: number; checkpointFail: number; abort: number }>()
  for (const trace of traceDocs) {
    const entries = (trace as { entries?: unknown })?.entries
    if (!Array.isArray(entries)) continue
    for (const raw of entries) {
      const script = (raw as { script?: unknown })?.script
      if (script === null || typeof script !== "object") continue
      const s = script as { intent?: unknown; step?: unknown; event?: unknown; policy?: unknown; events?: unknown }
      if (typeof s.intent !== "string") continue
      entriesById.set(s.intent, (entriesById.get(s.intent) ?? 0) + 1)
      const total = totalsById.get(s.intent) ?? emptyTotals()
      for (const ev of scriptEventListOf(s)) {
        if (!isScriptEvent(ev.event)) continue
        eventsById.set(s.intent, (eventsById.get(s.intent) ?? 0) + 1)
        if (ev.event === "advance") total.advance++
        else if (ev.event === "restart") total.restart++
        else if (ev.event === "exhausted") total.exhausted++
        else if (ev.event === "step_miss") total.stepMiss++
        else if (ev.event === "abort") total.abort++
        else if (ev.event === "checkpoint_fail") {
          total.checkpointFail++
          if (ev.policy === "skip-step") total.checkpointFailSkip++
          else total.checkpointFailFrozen++
        }
        if (ev.event === "advance" || ev.event === "step_miss" || ev.event === "checkpoint_fail" || ev.event === "abort") {
          const key = `${s.intent}\u0000${ev.step}`
          const bucket = stepEvents.get(key) ?? { advance: 0, stepMiss: 0, checkpointFail: 0, abort: 0 }
          if (ev.event === "advance") bucket.advance++
          else if (ev.event === "step_miss") bucket.stepMiss++
          else if (ev.event === "checkpoint_fail") bucket.checkpointFail++
          else bucket.abort++
          stepEvents.set(key, bucket)
        }
      }
      totalsById.set(s.intent, total)
    }
  }

  // 意图清单：静态声明 ∪ trace 出现过的（升序稳定）
  const staticById = new Map(statics.map((s) => [s.id, s]))
  const ids = [...new Set([...statics.map((s) => s.id), ...totalsById.keys()])].sort()

  const perIntent: ScriptIntentLedger[] = ids.map((id) => {
    const st = staticById.get(id) ?? null
    const rows0 = (readout.scripts ?? []).find((s) => s.id === id)?.rows ?? []
    const total = totalsById.get(id) ?? emptyTotals()
    const events = eventsById.get(id) ?? 0
    // 逐步行：静态声明步（零命中也列）∪ mesh 观察到的步序，按步序升序
    const stepIndexes = [...new Set([...rows0.map((r) => r.step), ...(st?.stepMeta ?? []).map((_m, k) => k)])].sort((a, b) => a - b)
    const stepRows: ScriptStepRow[] = stepIndexes.map((k) => {
      const meshRow = rows0.find((r) => r.step === k)
      const meta = st?.stepMeta[k]
      return {
        step: k,
        id: meta?.id ?? meshRow?.id ?? null,
        ruleRef: intentScriptRuleRefOf(id, k),
        hits: meshRow?.hits ?? 0,
        thenMiss: meshRow?.thenMiss ?? 0,
        availability: meshRow?.availability ?? 0,
        previewFiltered: meshRow?.previewFiltered ?? 0,
        disabled: meshRow?.disabled ?? 0,
        constraint: meshRow?.constraint ?? 0,
        tautologicalCheckpoint: meta?.tautological ?? meshRow?.tautologicalCheckpoint ?? false,
        hasDiceGate: meta?.diceGate ?? false,
        thenKind: meta?.thenKind ?? "other",
        events: stepEvents.get(`${id}\u0000${k}`) ?? { advance: 0, stepMiss: 0, checkpointFail: 0, abort: 0 },
      }
    })
    return {
      id,
      steps: st?.steps ?? 0,
      afterExhausted: st?.afterExhausted ?? "fallback-to-rules",
      entries: entriesById.get(id) ?? 0,
      events,
      eventTotals: total,
      ...ratesOf(total, events),
      stepRows,
    }
  })

  if (statics.length === 0 && perIntent.every((p) => p.events === 0 && p.entries === 0)) return null

  const totals = emptyTotals()
  for (const p of perIntent) {
    for (const k of Object.keys(totals) as Array<keyof ScriptEventTotals>) totals[k] += p.eventTotals[k]
  }  const events = perIntent.reduce((acc, p) => acc + p.events, 0)
  const entries = perIntent.reduce((acc, p) => acc + p.entries, 0)

  return {
    declared: statics.length > 0,
    intents: statics.length,
    steps: statics.reduce((acc, s) => acc + s.steps, 0),
    restartIntents: statics.filter((s) => s.afterExhausted === "restart").length,
    diceGateSteps: statics.reduce((acc, s) => acc + s.stepMeta.filter((m) => m.diceGate).length, 0),
    skillTypeSteps: statics.reduce((acc, s) => acc + s.stepMeta.filter((m) => m.thenKind === "skill_type").length, 0),
    pinnedSkillSteps: statics.reduce((acc, s) => acc + s.stepMeta.filter((m) => m.thenKind === "skill_def_id").length, 0),
    tautologicalSteps: statics.reduce((acc, s) => acc + s.stepMeta.filter((m) => m.tautological).length, 0),
    restartNoHorizon: statics.filter((s) => s.restartNoHorizon).map((s) => s.id).sort(),
    traces: traceDocs.length,
    entries,
    events,
    eventTotals: totals,
    ...ratesOf(totals, events),
    perIntent,
  }
}

/* ─────────────────────────── 参数 ─────────────────────────── */

interface Args {
  manifest: string
  root: string
  out: string
  prev: string | null
  quiet: boolean
}

function parseArgs(argv: string[]): Args {
  const out: Args = { manifest: "", root: "output", out: "", prev: null, quiet: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--manifest") out.manifest = argv[++i] ?? ""
    else if (a === "--root") out.root = argv[++i] ?? "output"
    else if (a === "--out") out.out = argv[++i] ?? ""
    else if (a === "--prev") out.prev = argv[++i] ?? null
    else if (a === "--no-prev") out.prev = null
    else if (a === "--quiet") out.quiet = true
    else if (a === "--help" || a === "-h") {
      console.log(
        "usage: pnpm exec gnx scripts/plan-tree-viewer/script-ledger-export.ts --manifest <manifest.json> --root <output> --out <script-ledger.json> [--prev <script-ledger.json>] [--quiet]",
      )
      process.exit(0)
    } else {
      throw new Error(`未知参数：${a}`)
    }
  }
  if (out.manifest === "" || out.out === "") throw new Error("必须给 --manifest 与 --out")
  out.manifest = resolve(out.manifest)
  out.root = resolve(out.root)
  out.out = resolve(out.out)
  if (out.prev !== null) out.prev = resolve(out.prev)
  return out
}

const readJson = (p: string): unknown => JSON.parse(readFileSync(p, "utf-8"))

/* ─────────────────────────── 主流程 ─────────────────────────── */

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const t0 = Date.now()

  if (!existsSync(args.manifest)) throw new Error(`manifest 不存在：${args.manifest}`)
  const manifest = readJson(args.manifest) as ManifestDoc
  if (manifest.version !== "PlanTreeManifestV1") {
    throw new Error(`manifest.version 期望 PlanTreeManifestV1，实际 ${String(manifest.version)}（先跑 build-manifest.mjs）`)
  }

  const judgement = judgementFingerprint()
  let prevTrees: Record<string, LedgerEntry> = {}
  if (args.prev !== null && existsSync(args.prev)) {
    try {
      const prevDoc = readJson(args.prev) as LedgerDoc
      if (prevDoc?.source?.judgement === judgement) {
        prevTrees = prevDoc.trees ?? {}
      } else if (!args.quiet) {
        console.log(
          `[script-ledger] 判据指纹变化（${prevDoc?.source?.judgement ?? "无"} → ${judgement}）→ 忽略增量缓存，全量重算`,
        )
      }
    } catch {
      prevTrees = {}
    }
  }

  const trees: Record<string, LedgerEntry> = {}
  let computed = 0
  let reused = 0
  let skipped = 0
  let failed = 0
  let traceFilesRead = 0

  for (const ds of manifest.datasets ?? []) {
    for (const tree of ds.trees ?? []) {
      if (typeof tree?.key !== "string" || typeof tree?.relPath !== "string") continue
      const abs = resolve(args.root, tree.relPath)
      let mtimeMs = 0
      let size = 0
      try {
        const st = statSync(abs)
        mtimeMs = Math.round(st.mtimeMs)
        size = st.size
      } catch {
        skipped++
        continue
      }

      // 无脚本面的树：manifest 的 counts.scriptSteps 已是 0 ⇒ 不读 plan、不读 trace
      const hint = tree.summary?.counts?.scriptSteps
      if (typeof hint === "number" && hint === 0) {
        skipped++
        continue
      }

      const datasetRel = tree.relPath.includes("/plans/") ? tree.relPath.slice(0, tree.relPath.indexOf("/plans/")) : null
      const datasetAbs = datasetRel === null ? null : resolve(args.root, datasetRel)
      const planId = typeof tree.summary?.planId === "string" ? tree.summary.planId : null
      const prev = prevTrees[tree.key]
      const prevUsable = prev !== undefined && prev.relPath === tree.relPath && prev.mtimeMs === mtimeMs && prev.size === size

      // 提示缺失（旧索引 / 手造 manifest）时必须先读 plan 才能知道有没有脚本面——
      // **绝不能**在这一步之前扫 trace：全库 13k+ 份 plan_trace，逐份读 planId 过滤
      // 会让「无脚本面的树」也付出全量 trace I/O（实测 210s）。脚本面是 14/1319，
      // 故顺序固定为「plan 判有无 → 才扫 trace」。
      let plan: unknown = null
      if (typeof hint !== "number") {
        try {
          plan = readJson(abs)
        } catch {
          skipped++
          continue
        }
        if (staticIntentsOf(plan).length === 0) {
          skipped++
          continue
        }
      }

      // trace 集合指纹（增量复用：plan 未变 + trace 集合未变 ⇒ 完全不读 plan / trace 正文）
      const traceFiles = datasetAbs !== null && existsSync(datasetAbs) ? collectTraceFiles(datasetAbs, datasetRel ?? "", planId) : []
      const traceSig = traceSigOf(traceFiles)

      if (prevUsable && prev!.traceSig === traceSig && prev!.compact !== undefined) {
        trees[tree.key] = prev!
        reused++
        traceFilesRead += traceFiles.length
        continue
      }

      try {
        if (plan === null) plan = readJson(abs)
        const docs: unknown[] = []
        for (const f of traceFiles) {
          try {
            docs.push(readJson(f.absPath))
          } catch {
            /* 单文件读失败不致命：跳过该 trace */
          }
        }
        traceFilesRead += traceFiles.length
        const compact = compactLedgerOf(plan, docs)
        if (compact === null) {
          // 计划里没有脚本面（兜底路径：hint > 0 但静态面无脚本）
          skipped++
          continue
        }
        trees[tree.key] = {
          relPath: tree.relPath,
          planId: (plan as { planId?: string }).planId ?? planId,
          mtimeMs,
          size,
          traceSig,
          compact,
        }
        computed++
      } catch (err) {
        trees[tree.key] = {
          relPath: tree.relPath,
          planId,
          mtimeMs,
          size,
          traceSig,
          error: err instanceof Error ? err.message : String(err),
        }
        failed++
      }
    }
  }

  const doc = {
    version: "PlanTreeScriptLedgerV1",
    generatedAt: new Date().toISOString(),
    source: {
      manifest: args.manifest,
      manifestGeneratedAt: manifest.generatedAt ?? null,
      root: args.root,
      judgement,
      judgementFiles: JUDGEMENT_FILES,
      trees: Object.keys(trees).length,
      computed,
      reused,
      skipped,
      failed,
      traces: traceFilesRead,
    },
    trees,
  }

  mkdirSync(dirname(args.out), { recursive: true })
  writeFileSync(args.out, `${JSON.stringify(doc)}\n`, "utf-8")

  if (!args.quiet) {
    console.log(
      `[script-ledger] 有脚本面的树 ${Object.keys(trees).length} 棵（重算 ${computed} / 复用 ${reused}）· 跳过无脚本面 ${skipped} · 失败 ${failed} · 读 trace ${traceFilesRead} 份 → ${args.out}（${Date.now() - t0}ms）`,
    )
  }
  process.exit(0)
}

main()
