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
 * evolution/v3-evidence —— **共享 E-only 指标/切片读取与产出**（V3 反思臂与 rewrite 臂共用）。
 *
 * ## 为什么需要一层共享函数
 *
 * V3 只允许当代证据池 `E_r` 的**已执行对局**进入实验。指标与切片是这条纪律上最细的一段：
 * 上游可能把一份「报告」直接递进来（`--metric-report`），但**报告里的数字是自报的**——它
 * 可能来自另一批 run、另一侧、另一层，甚至来自 `V`/`H` 池。因此本模块不给「读报告」入口，
 * 只给两条**同输入、同判据**的路径：
 *
 * - **A 重算** `readV3MetricEvidence` → `produceV3MetricReport`：从审核过的 run 目录**重算**
 *   记录与报告（复用 `loadMetricEvidenceFromRunDirs` 的 E-only 访问控制与
 *   `evaluatePlanMetric` 的闭式求值，绝不重写判据）；
 * - **B 核对** `verifyV3MetricReport`：外传报告存在时，用同一批重算记录**逐字段比对**；
 *   不一致即 fail closed，不采用自报数值。
 *
 * 两条路径都不读 `V`（评级池）与 `H`（封存池）：`seedUse="evidence"` 时既有的
 * `assertSeedPoolAccessForMetricReport` 会在观测到 `rating`/`heldout` 标签时抛错，本模块
 * 再把每一条记录绑到**审核过的逐局身份四元组**（`dir + seed + planSide + gameDir`）上。
 *
 * ## 切片与 join
 *
 * 切片用**真实边界快照**的两个记录点：`R1 = {round:1, at:"round-end"}` 与
 * `R2 = {round:2, at:"round-action-start"}`。`joinV3Slices` 按 `(gameDir, planSide, layer)`
 * 把同一局的两切片配到一起，并挂上该局 trace 里**真实记录**的两类公开事件：
 *
 * - intent 转移（`entry.intent = {id, transition, from, actions}`，由 `intent-machine.ts`
 *   状态机在执行期落盘）；
 * - 脚本公开事件（`entry.script = {intent, step, event, policy?}`）。
 *
 * 任一记录缺失 ⇒ `status="missing"` + `missingReasons` 明写；**绝不**用邻近回合、另一层或
 * 0/false 顶替（与 `metric-plan.ts` 的 `unavailable` 纪律同源）。
 */

import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import {
  computePlanMetricReport,
  type PlanMetricGameRecord,
  type PlanMetricReportV1,
} from "../metric-report.js"
import type { PlanMetricV1 } from "../metric-plan.js"
import type { PlanBoundaryCheckpoint } from "../boundary-snapshots.js"
import type { PlanExprLayerKey } from "../expression/types.js"
import type { IntentTransitionReasonV2 } from "../game-plan-v2.js"
import type { PlanTraceFile, PlanTraceEntry } from "../trace.js"
import { stableStringify } from "../validate.js"
import { loadMetricEvidenceFromRunDirs } from "../cli/metric-evidence-io.js"
import {
  selectExtremeMetricSlices,
  type MetricReportExtremeSlices,
  type MetricReportSliceExample,
  type ReflectMetricSeedUse,
} from "../cli/metric-report-section.js"
import type { SeedPoolsV1 } from "../seed-pools.js"

/** 审核过的证据组（`auditV3Evidence` 的读数子集；本模块不重算审核） */
export interface V3EvidenceGroupRef {
  label: string
  dir: string
  planId: string | null
}

/** 审核过的**逐局身份四元组**（唯一绑定闭集；`dir` 为组目录原文） */
export interface V3AuditedGameKey {
  dir: string
  seed: number
  planSide: 0 | 1
  gameDir: string
}

/**
 * join 内部复合键的分隔符（NUL：合法目录名/指标 id 不含它，故拼接无歧义）。
 * 所有 `(dir, gameDir, planSide, layer)` 一类复合键都必须经由它拼接与拆分，
 * 不要在各处散落裸 `"\u0000"` 字面量（两处漂移会让 join 静默失配）。
 */
const JOIN_KEY_SEP = "\u0000"

/** 真实切片记录点：R1 round-end / R2 round-action-start */
export const V3_R1_CHECKPOINT: PlanBoundaryCheckpoint = { round: 1, at: "round-end" }
export const V3_R2_CHECKPOINT: PlanBoundaryCheckpoint = { round: 2, at: "round-action-start" }

// ── ① 读取（IO；E-only，复用既有装载器）─────────────────────────────────────

export interface ReadV3MetricEvidenceInput {
  /** 审核过的证据组（label/dir/planId） */
  readonly groups: readonly V3EvidenceGroupRef[]
  /** 审核过的逐局身份闭集；每一条记录必须命中其中之一 */
  readonly audited: readonly V3AuditedGameKey[]
  /** 本臂要测的指标集（闭式表达式；由调用方按需筛选） */
  readonly metrics: readonly PlanMetricV1[]
  /** 文件侧（`--side`）；与 reflect 本侧一致 */
  readonly side: 0 | 1
  /** 给了就参与池越权/轮换判据（`seedUse="evidence"` 时生效） */
  readonly seedPools?: SeedPoolsV1
  readonly model?: string | null
  readonly opponentGeneration?: string | null
  /** 注入读取器（测试用）；缺省走 node:fs */
  readonly readText?: (path: string) => Promise<string | null>
}

export interface V3IntentEventReading {
  intentId: string | null
  transition: IntentTransitionReasonV2 | null
  from: string | null
  actions: number | null
  scriptEvent: string | null
  scriptStep: number | null
  /**
   * 该读数的**真实轮次**（取自 trace 条目的 `round`；`null` = 条目缺 round）。
   *
   * 为什么必须带：R1 / R2 的展示只能绑定**同一轮**的读数。旧实现整局按层只保留
   * 最后一条事件，等于把第 5 轮的转移贴到 R1 格上（"借用 R3+"）。带 round 之后
   * join 才能按检查点的轮次精确取，取不到就记 missing，绝不借别的轮。
   */
  round: number | null
  /** 该读数的条目轮次内序号（trace `turn`）；诊断/展示用 */
  turn: number | null
  /** 该读数的阶段 id（trace `phaseId`）；诊断/展示用 */
  phaseId: string | null
  /** 该局 trace 里是否带 intent 字段（无 ⇒ 该局没有 intent 层记录，join 记 missing） */
  hasIntentFields: boolean
  /**
   * 该读数是否**带显式层归属**（`entry.intent.layer` / `entry.script.layer`）。
   *
   * 只有带层标记的读数才是可归层的证据；旧 trace（WP2 之前落盘）没有该键
   * ⇒ `V3IntentEventReading` 的层归属不可判，消费侧一律 `unknown`，**不得**
   * 退化成"每层共用"。
   */
  layered: boolean
}

/** 一局 trace 的**逐层**意图/脚本读数（键 = `PlanExprLayerKey` 槽位键） */
export interface V3IntentReadingsByLayer {
  /**
   * 层槽位键 →（**轮号** → 该轮最后一条读数）。只含有显式层标记的条目。
   *
   * R1 格取 `get(layer)?.get(1)`、R2 格取 `get(layer)?.get(2)`：**同轮精确匹配**，
   * 不跨轮借用。旧实现只留整局最后一条 ⇒ 会把第 3 轮以后的转移贴到 R1 上。
   */
  byLayerRound: ReadonlyMap<string, ReadonlyMap<number, V3IntentEventReading>>
  /** 层槽位键 → 该层**最后一条**读数（诊断用；**不得**用于 R1/R2 展示） */
  byLayer: ReadonlyMap<string, V3IntentEventReading>
  /**
   * 本局**真实走过**的意图 id（含 from 与 to，任一层、任一轮）——`branches-walked`
   * 的取数面。它是"整局走过"的读数，与 R1/R2 的**轮内**展示口径刻意分开：
   * 分支覆盖不该因为 R1/R2 只看前两轮而缩水，而 R1/R2 也不该借后面的轮。
   */
  walkedIntentIds: readonly string[]
  /** 有 intent/script 字段但**没有**层标记的条目数（旧 trace ⇒ 全部落这里） */
  unattributedEntries: number
  /** 该局 trace 里是否出现过任何 intent 字段 */
  hasIntentFields: boolean
}

export interface ReadV3MetricEvidenceResult {
  readonly records: PlanMetricGameRecord[]
  /**
   * 逐局 × 逐层的意图/脚本公开事件读数。键 = `${dir}\u0000${gameDir}`，
   * 值 = 该局的逐层读数（见 {@link V3IntentReadingsByLayer}）。
   *
   * **为什么必须逐层**：一个 portfolio 对局里每层各有独立的意图槽位与脚本游标，
   * 把"该局最后一条意图"贴到每一层等于把每局所有转移分配给每一层（层间串扰）。
   * 这里只保留**有显式层标记**的条目，没有层标记的旧产物一律记为不可归层。
   */
  readonly intentByGame: ReadonlyMap<string, V3IntentReadingsByLayer>
  readonly warnings: string[]
  readonly errors: string[]
}

/**
 * 从**审核过的** run 目录读取指标记录（E-only）。
 *
 * 复用 `loadMetricEvidenceFromRunDirs` 完成全部重活（视角对齐、`(rawSeed, planSide)` 配对、
 * 边界快照求值、缺失落 `unavailable`），本函数只加三件 V3 必须的事：
 *
 * 1. **只读审核组目录**：入参 `groups` 已由 `auditV3Evidence` 审核（池标签/逐局身份），
 *    这里不再接受额外目录；
 * 2. **记录绑定审核身份**：每条记录的 `(dir/runDir, rawSeed, planSide, gameDir)` 必须命中
 *    `audited` 闭集，否则报错（防装载器之外的旁路目录混入）；
 * 3. **V/H 标签一律拒**：`seedPoolTag` 只能是 `evidence`（或 E_r 的池 id）——既有装载器
 *    已按 `seedUse="evidence"` 抛错，这里再按记录复核一次（双保险）。
 */
export async function readV3MetricEvidence(input: ReadV3MetricEvidenceInput): Promise<ReadV3MetricEvidenceResult> {
  const warnings: string[] = []
  const errors: string[] = []
  const auditedKeys = new Set(input.audited.map(auditedKeyOf))
  const auditedDirs = new Set(input.audited.map((a) => normalizeDirPath(a.dir)))
  const evidencePoolIds = new Set(
    (input.seedPools?.pools ?? [])
      .filter((pool) => pool.role === "evidence")
      .map((pool) => pool.id),
  )

  const loaded = await loadMetricEvidenceFromRunDirs({
    runDirs: input.groups.map((group) => group.dir),
    metrics: input.metrics,
    side: input.side,
    model: input.model ?? null,
    opponentGeneration: input.opponentGeneration ?? null,
    seedUse: "evidence",
    ...(input.seedPools !== undefined ? { seedPoolsConfig: input.seedPools } : {}),
  })
  warnings.push(...loaded.warnings)

  const records: PlanMetricGameRecord[] = []
  for (const record of loaded.records) {
    const recordDir = normalizeDirPath(record.runDir)
    if (!auditedDirs.has(recordDir)) {
      errors.push(`${record.runDir}: 不在审核过的证据组目录内（V3 不接受旁路 run 目录）`)
      continue
    }
    if (!auditedKeys.has(auditedKeyOf({ dir: record.runDir, seed: record.rawSeed, planSide: record.planSide, gameDir: record.gameDir }))) {
      errors.push(
        `${record.runDir}/${record.gameDir}: 逐局身份 (seed=${record.rawSeed}, planSide=${record.planSide}) 不在审核闭集内`,
      )
      continue
    }
    if (record.seedPoolTag !== null && record.seedPoolTag !== "evidence" && !evidencePoolIds.has(record.seedPoolTag)) {
      errors.push(
        `${record.runDir}/${record.gameDir}: seedPoolTag=${record.seedPoolTag} 不是证据池标签（V/H 读数不得进入 V3）`,
      )
      continue
    }
    records.push(record)
  }

  const intentByGame = new Map<string, V3IntentReadingsByLayer>()
  for (const group of input.groups) {
    const readText = input.readText ?? defaultReadText
    const traceName = `plan_trace${input.side === 0 ? "" : ".side1"}.json`
    let gameDirs: string[]
    try {
      gameDirs = await listGameDirsOf(group.dir, readText)
    } catch (e) {
      warnings.push(`${group.dir}: 无法列出 game-* 子目录（${e instanceof Error ? e.message : String(e)}）`)
      continue
    }
    for (const gameDir of gameDirs) {
      const raw = await readText(join(group.dir, gameDir, traceName))
      if (raw === null) continue
      let trace: PlanTraceFile
      try {
        trace = JSON.parse(raw) as PlanTraceFile
      } catch {
        warnings.push(`${group.dir}/${gameDir}/${traceName}: JSON 解析失败，该局意图读数缺失`)
        continue
      }
      const entries = Array.isArray(trace.entries) ? trace.entries : []
      if (entries.length === 0) continue
      const reading = intentReadingsOf(entries)
      intentByGame.set(`${normalizeDirPath(group.dir)}\u0000${gameDir}`, reading)
      if (reading.hasIntentFields && reading.byLayer.size === 0) {
        warnings.push(
          `${group.dir}/${gameDir}: trace 的 intent/script 条目没有层标记（旧产物）⇒`
            + ` 该局意图转移无法归层，V3 join 记 missing（需 evolutionV3 opt-in 重新落盘）`,
        )
      }
    }
  }

  return { records, intentByGame, warnings, errors }
}

/**
 * 一局 trace 的**逐层**意图/脚本公开事件读数。
 *
 * ## 归层判据（唯一）
 *
 * 一条 `entry.intent` 属于哪一层，只由它自己的 `intent.layer` 决定（WP2 起执行期在
 * `evolutionV3` 下落的层槽位键）。`entry.script.layer` 同理。**不**从
 * `matchedRule.layer` 反推（那是规则归因，与意图槽位不是一回事），也**不**用
 * "该局最后一条意图"顶替。
 *
 * 没有层标记的条目（WP2 之前的旧 trace）计入 `unattributedEntries`：它们的转移
 * 事实存在，但归属不可判 ⇒ 任何层都拿不到它。这是刻意的假阴性（宁缺不错），
 * 因为把不可归层的转移贴到某一层会直接制造跨层串扰。
 *
 * 同一层出现多次时取**最后一条**（该层在该局的最终位置）；`intent` 与 `script`
 * 各自独立取末条（它们可能落在不同决策点上）。
 */
function intentReadingsOf(entries: readonly PlanTraceEntry[]): V3IntentReadingsByLayer {
  /** 层 → 轮 → 该轮最后一条读数 */
  const byLayerRound = new Map<string, Map<number, V3IntentEventReading>>()
  /** 层 → 整局最后一条读数（诊断） */
  const byLayer = new Map<string, V3IntentEventReading>()
  const walked = new Set<string>()
  let unattributedEntries = 0
  let hasIntentFields = false
  for (const entry of entries) {
    const intent = entry.intent
    const script = entry.script
    if (intent !== undefined) hasIntentFields = true
    const layerOfIntent = intent?.layer
    const layerOfScript = script?.layer
    const layer = layerOfIntent ?? layerOfScript
    if (layerOfScript !== undefined && layerOfIntent !== undefined && layerOfScript !== layerOfIntent) {
      // 同一条目的两个通道指向不同层 ⇒ 无法归属（不猜；两层各拿不到本条目）
      unattributedEntries += 1
      continue
    }
    if (layer === undefined) {
      if (intent !== undefined || script !== undefined) unattributedEntries += 1
      continue
    }
    // 整局走过的分支（任意轮、任意层）：`branches-walked` 的取数面
    if (intent?.from != null) walked.add(intent.from)
    if (intent?.id != null) walked.add(intent.id)
    const round = typeof entry.round === "number" ? entry.round : null
    const previous = byLayerRound.get(layer)?.get(round ?? -1)
    const reading: V3IntentEventReading = {
      // 本层本轮最后一次「有 intent 字段」的读数优先；只有 script 的条目沿用本轮已有意图读数，
      // 但绝不把别的层/别的轮的意图借过来。
      intentId: intent !== undefined ? (intent.id ?? null) : (previous?.intentId ?? null),
      transition: intent !== undefined ? (intent.transition ?? null) : (previous?.transition ?? null),
      from: intent !== undefined ? (intent.from ?? null) : (previous?.from ?? null),
      actions: intent !== undefined && typeof intent.actions === "number"
        ? intent.actions
        : (previous?.actions ?? null),
      scriptEvent: script !== undefined ? script.event : (previous?.scriptEvent ?? null),
      scriptStep: script !== undefined && typeof script.step === "number"
        ? script.step
        : (previous?.scriptStep ?? null),
      round,
      turn: typeof entry.turn === "number" ? entry.turn : (previous?.turn ?? null),
      phaseId: typeof entry.phaseId === "string" ? entry.phaseId : (previous?.phaseId ?? null),
      hasIntentFields: intent !== undefined || (previous?.hasIntentFields ?? false),
      layered: true,
    }
    let roundMap = byLayerRound.get(layer)
    if (roundMap === undefined) {
      roundMap = new Map()
      byLayerRound.set(layer, roundMap)
    }
    roundMap.set(round ?? -1, reading)
    byLayer.set(layer, reading)
  }
  return {
    byLayerRound,
    byLayer,
    walkedIntentIds: [...walked].sort(),
    unattributedEntries,
    hasIntentFields,
  }
}

// ── ② join（纯）：按 (game, side, layer, 预注册指标 id) 把切片配到一起 ──────

/**
 * 一个切片读数格（**一格一记录**：不跨指标、不跨检查点借用数值）。
 *
 * 标识口径（最容易搞错的两件事）：
 * - `metricId` = `record.id`，即**预注册指标的人读 id**（`PlanMetricV1.id`）。
 *   **不是** `record.metricId`——后者的语义是 `evalRes.metricId`（求值结果的内容哈希，
 *   见 `cli/metric-evidence-io.ts` 的字段装配），拿它当展示名只会得到一串 SHA。
 * - `expressionId` = 表达式内容 id。**跨指标配对**（同一表达式、两个不同预注册指标各
 *   落在 R1 / R2）只允许按它对齐；对齐之后仍是两个格各自带自己的数值，**绝不**把 A 的
 *   值写进 B 的格。
 */
export interface V3SliceCell {
  /** 该记录**真实**声明的检查点（不是被顶替的目标检查点） */
  checkpoint: PlanBoundaryCheckpoint
  /** true ⇒ 该格来自 `deltaSlices`（两点差分声明），**不是** R1/R2 的实测切片 */
  fromDelta: boolean
  status: "measured" | "missing"
  /** 预注册指标 id（`record.id`；missing 占位格 = 该槽位所属的预注册指标 id） */
  metricId: string
  /** 求值结果内容哈希（`record.metricId`）；仅供一致性核对，不作人读标识 */
  recordMetricId: string | null
  /** 表达式内容 id（跨指标按同一表达配对的唯一键） */
  expressionId: string | null
  value: number | null
  /** 缺失原因（`unavailable` 的 reason 原文；measured 时为空） */
  reason: string | null
}

export interface V3SliceJoinRow {
  runDirLabel: string
  gameDir: string
  rawSeed: number
  planSide: 0 | 1
  layer: PlanExprLayerKey
  /** 本行的**预注册指标 id**（`record.id`，人读；conditional bridge 直接用它） */
  metricId: string
  /** 该指标表达式的内容 id（同层多指标时用于区分；与 cell.expressionId 同源） */
  expressionId: string | null
  /** 该指标的 R1（`{round:1, at:"round-end"}`）切片；缺 ⇒ missing 格（不被 delta 顶替） */
  r1: V3SliceCell
  /** 该指标的 R2（`{round:2, at:"round-action-start"}`）切片；缺 ⇒ missing 格 */
  r2: V3SliceCell
  /**
   * 该指标**其余真实记录**（delta 声明点、或其它检查点）——逐个保留，一格不改。
   *
   * 为什么必须留：旧实现用 `bucket.find(r => r.deltaSlices !== undefined)` 把任意一条
   * delta 记录当成 R2 顶上去（等于把 A 点的差分值记成 R2 状态）。现在 delta 只出现在
   * 这里，如实标明 `fromDelta: true` 与它自己的真实 `checkpoint`。
   */
  otherSlices: V3SliceCell[]
  /**
   * **R1 轮**（`round === 1`）该层的意图转移读数（trace 真实记录；取不到 ⇒ null + missing）。
   *
   * `round` 恒为 1（或 null 表示读数条目本身缺轮号）——**绝不**借第 3 轮以后的转移。
   */
  intentTransition: {
    from: string | null
    to: string | null
    transition: IntentTransitionReasonV2 | null
    actions: number | null
    /** 该读数的真实轮次（= 1；null = trace 条目缺 round） */
    round: number | null
    /** 该读数的轮内序号与阶段（诊断/展示） */
    turn: number | null
    phaseId: string | null
  } | null
  /** **R2 轮**（`round === 2`）该层的意图转移读数；取不到 ⇒ null（不借 R1、不借 R3+） */
  r2IntentTransition: {
    from: string | null
    to: string | null
    transition: IntentTransitionReasonV2 | null
    actions: number | null
    round: number | null
    turn: number | null
    phaseId: string | null
  } | null
  /** 该局 R1 轮的公开脚本事件（trace 真实记录）；无 ⇒ null */
  scriptEvent: { event: string; step: number | null } | null
  /** 该局 R2 轮的公开脚本事件；无 ⇒ null */
  r2ScriptEvent: { event: string; step: number | null } | null
  /**
   * 该局**真实走过**的意图 id（整局、任意层任意轮）：`branches-walked` 的取数面。
   * 与 R1/R2 的轮内展示口径刻意分开——分支覆盖不该因只看前两轮而缩水。
   */
  walkedIntentIds: readonly string[]
  status: "joined" | "missing"
  missingReasons: string[]
}

/**
 * 按 `(gameDir, planSide, layer, record.id)` join 切片并挂上**同层**真实意图/脚本读数。
 *
 * ## 分组口径（本函数最容易写错的地方）
 *
 * 上下文组 = `(dir, gameDir, planSide, layer)`；组内**再按 `record.id`（预注册指标）分桶**。
 * 旧实现只按上下文组分桶 ⇒ 同层多个指标时 `bucket.find` 只命中第一个、`sliceCellOf`
 * 永远写第一个的 id ⇒ 其余指标的读数被静默丢掉（等于把 A 的值记成 B）。
 *
 * ## 不顶替纪律
 *
 * - R1 格只认 `checkpoint === {1, round-end}` 的记录；R2 格只认 `{2, round-action-start}`；
 * - **delta 记录绝不顶 R2**（旧实现在这里用任意 delta 顶替），它们如实进 `otherSlices`；
 * - 缺失就落 `missing` + 原因：不补 0、不跨检查点、不跨指标借用。
 *
 * ## 归层纪律
 *
 * 意图读数按 `(dir, gameDir, layer)` **精确**查找：该层没有带层标记的读数 ⇒
 * `intentTransition = null` + missing，原因写明。**不**用该局最后一条转移顶替某层、
 * 也**不**用另一层的读数顶替（那会把 single 的转移算进 general 的读数）。
 *
 * ## 跨指标配对（留给消费侧，不在本函数做）
 *
 * 同一表达式被两个预注册指标分别登记在 R1 / R2 时，二者 `expressionId` 相同而 `id` 不同。
 * 本函数**不做**合并（合并必然要把一方的数值写进另一方的格）。消费侧需要成对展示时按
 * `expressionId` 自行对齐，两格各自的 `value` 保持原样。
 */
export function joinV3Slices(input: {
  readonly records: readonly PlanMetricGameRecord[]
  readonly groupLabelByDir: ReadonlyMap<string, string>
  readonly intentByGame: ReadonlyMap<string, V3IntentReadingsByLayer>
}): V3SliceJoinRow[] {
  // ① 上下文组 → 预注册指标 id → 该指标的记录（两层 Map：不丢任何 record）
  const byMetric = new Map<string, Map<string, PlanMetricGameRecord[]>>()
  for (const record of input.records) {
    const contextKey = [
      normalizeDirPath(record.runDir), record.gameDir, String(record.planSide), record.layer,
    ].join(JOIN_KEY_SEP)
    let bucket = byMetric.get(contextKey)
    if (bucket === undefined) {
      bucket = new Map()
      byMetric.set(contextKey, bucket)
    }
    const metricKey = typeof record.id === "string" && record.id.length > 0 ? record.id : "(anonymous)"
    const list = bucket.get(metricKey) ?? []
    list.push(record)
    bucket.set(metricKey, list)
  }

  const rows: V3SliceJoinRow[] = []
  for (const [contextKey, metricBuckets] of byMetric) {
    const parts = contextKey.split(JOIN_KEY_SEP)
    const dir = parts[0] ?? ""
    const gameDir = parts[1] ?? ""
    const planSide = parts[2] === "1" ? 1 : 0
    const layer = (parts[3] ?? "") as PlanExprLayerKey
    const gameReadings = input.intentByGame.get(`${dir}${JOIN_KEY_SEP}${gameDir}`)
    // **层 + 轮双重精确匹配**：只认该层该轮的读数，不跨层也不跨轮借用
    const layerRounds = gameReadings?.byLayerRound.get(layer)
    const r1Reading = layerRounds?.get(V3_R1_CHECKPOINT.round)
    const r2Reading = layerRounds?.get(V3_R2_CHECKPOINT.round)
    const intentMissingReason = describeIntentGap(gameReadings, r1Reading, layer)

    for (const [metricId, records] of metricBuckets) {
      const first = records[0]!
      const r1Record = records.find((record) => sameCheckpoint(record.checkpoint, V3_R1_CHECKPOINT))
      const r2Record = records.find((record) => sameCheckpoint(record.checkpoint, V3_R2_CHECKPOINT))
      const missingReasons: string[] = []
      const r1 = sliceCellOf(r1Record, metricId, V3_R1_CHECKPOINT, "R1 round-end", missingReasons)
      const r2 = sliceCellOf(r2Record, metricId, V3_R2_CHECKPOINT, "R2 round-action-start", missingReasons)
      // 其余记录（delta / 其它检查点）逐个如实保留——绝不拿去顶 R1/R2
      const otherSlices = records
        .filter((record) => record !== r1Record && record !== r2Record)
        .map((record) => measuredCellOf(record))
      if (intentMissingReason !== null) missingReasons.push(intentMissingReason)
      if (r2Reading === undefined && layerRounds !== undefined && layerRounds.size > 0) {
        missingReasons.push(`该层第 ${V3_R2_CHECKPOINT.round} 轮没有意图读数（不借第 1 轮或第 3 轮以后）`)
      }
      rows.push({
        runDirLabel: input.groupLabelByDir.get(dir) ?? dir,
        gameDir,
        rawSeed: first.rawSeed,
        planSide,
        layer,
        metricId,
        expressionId: r1Record?.expressionId ?? r2Record?.expressionId ?? first.expressionId ?? null,
        r1,
        r2,
        otherSlices,
        intentTransition: r1Reading === undefined ? null : asIntentTransition(r1Reading),
        r2IntentTransition: r2Reading === undefined ? null : asIntentTransition(r2Reading),
        scriptEvent: r1Reading?.scriptEvent != null
          ? { event: r1Reading.scriptEvent, step: r1Reading.scriptStep }
          : null,
        r2ScriptEvent: r2Reading?.scriptEvent != null
          ? { event: r2Reading.scriptEvent, step: r2Reading.scriptStep }
          : null,
        walkedIntentIds: gameReadings?.walkedIntentIds ?? [],
        status: missingReasons.length === 0 ? "joined" : "missing",
        missingReasons,
      })
    }
  }
  return rows.sort((a, b) => {
    if (a.runDirLabel !== b.runDirLabel) return a.runDirLabel < b.runDirLabel ? -1 : 1
    if (a.gameDir !== b.gameDir) return a.gameDir < b.gameDir ? -1 : 1
    if (a.layer !== b.layer) return a.layer < b.layer ? -1 : 1
    return a.metricId < b.metricId ? -1 : a.metricId > b.metricId ? 1 : 0
  })
}

/** 读数 → 行上的转移投影（带真实轮次，便于消费侧核对"没借别的轮"） */
function asIntentTransition(reading: V3IntentEventReading): NonNullable<V3SliceJoinRow["intentTransition"]> {
  return {
    from: reading.from,
    to: reading.intentId,
    transition: reading.transition,
    actions: reading.actions,
    round: reading.round,
    turn: reading.turn,
    phaseId: reading.phaseId,
  }
}

/** 该层**第 1 轮**的意图读数缺失原因（`null` = 已拿到） */
function describeIntentGap(
  gameReadings: V3IntentReadingsByLayer | undefined,
  intent: V3IntentEventReading | undefined,
  layer: PlanExprLayerKey,
): string | null {
  if (intent !== undefined) return null
  if (gameReadings === undefined) return "该局缺 plan_trace 意图读数（无 trace 或无条目）"
  if (!gameReadings.hasIntentFields) return "该局 trace 无 intent 字段（计划无意图层或旧产物）"
  if (gameReadings.byLayer.size === 0) {
    return `该局 trace 有 ${gameReadings.unattributedEntries} 条意图/脚本记录但都无层标记（旧产物）`
      + "⇒ 无法归属到层，不跨层借用（需 evolutionV3 opt-in 重新落盘）"
  }
  return `该层（${layer === "" ? "旧单树" : layer}）没有带层标记的意图读数`
    + "⇒ 不从其他层或该局最后一条转移顶替"
}

/** 实测记录 → 切片格（保留该记录自己的**真实**检查点与两个 id） */
function measuredCellOf(record: PlanMetricGameRecord): V3SliceCell {
  const measured = record.status === "measured" && record.value !== null
  return {
    checkpoint: record.checkpoint ?? V3_R1_CHECKPOINT,
    fromDelta: record.deltaSlices !== undefined,
    status: measured ? "measured" : "missing",
    metricId: record.id,
    recordMetricId: record.metricId ?? null,
    expressionId: record.expressionId ?? null,
    value: measured ? record.value : null,
    reason: measured ? null : (record.reason ?? "unavailable"),
  }
}

/**
 * 目标检查点的切片格：有该检查点的实测记录 ⇒ measured；缺失 ⇒ 明确的 missing 占位
 * （`metricId` = 所属预注册指标 id，`value` 恒 null——**不**拿邻近记录或 delta 填）。
 */
function sliceCellOf(
  record: PlanMetricGameRecord | undefined,
  metricId: string,
  checkpoint: PlanBoundaryCheckpoint,
  label: string,
  missingReasons: string[],
): V3SliceCell {
  if (record === undefined) {
    missingReasons.push(`缺 ${label} 切片记录`)
    return {
      checkpoint,
      fromDelta: false,
      status: "missing",
      metricId,
      recordMetricId: null,
      expressionId: null,
      value: null,
      reason: "slice-not-reached",
    }
  }
  const cell = measuredCellOf(record)
  if (cell.status !== "measured") {
    missingReasons.push(`${label} 未 measured（${cell.reason ?? "unavailable"}）`)
  }
  return cell
}

function sameCheckpoint(a: PlanBoundaryCheckpoint | undefined, b: PlanBoundaryCheckpoint): boolean {
  return a !== undefined && a.round === b.round && a.at === b.at
}

// ── ③ 产出（纯）：复用 computePlanMetricReport ─────────────────────────────

export function produceV3MetricReport(input: {
  readonly records: readonly PlanMetricGameRecord[]
  readonly metrics: readonly PlanMetricV1[]
  readonly round: number
  readonly poolId: string
  readonly seedUse?: ReflectMetricSeedUse
}): PlanMetricReportV1 {
  if (input.seedUse !== undefined && input.seedUse !== "evidence") {
    throw new Error(`V3 指标报告只接受 seedUse="evidence"（收到 ${input.seedUse}）：V/H 读数不得进入 V3`)
  }
  const metricSetId = metricSetIdOf(input.metrics)
  return computePlanMetricReport({
    metricSetId,
    metrics: input.metrics,
    records: input.records,
    options: {
      seedUse: "evidence",
      generation: input.round,
      poolId: input.poolId,
    },
  })
}

/** 指标集的内容寻址 id（与 metric-plan 的 canonical 形态同源：metricId 有序拼接的哈希） */
export function metricSetIdOf(metrics: readonly PlanMetricV1[]): string {
  const canonical = stableStringify(
    [...metrics]
      .map((metric) => ({ id: metric.id, layer: metric.layer, expression: metric.expression }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  )
  // 与 metric-plan.ts 的 planId 口径一致：sha256 hex 截断到 16 位，前缀标明来源
  return `metric-set-${sha256Hex(canonical).slice(0, 16)}`
}

// ── ④ 核对（纯）：不信任外传自报数值，重算后逐字段比对 ─────────────────────

export interface VerifyV3MetricReportResult {
  ok: boolean
  diffs: string[]
  recomputed: PlanMetricReportV1
}

/**
 * 报告核对时**允许不同**的键名（`computePlanMetricReport` 自生成的时钟/自增键；按任意深度匹配）。
 *
 * 现状是**空表**，且这不是遗漏：`PlanMetricReportV1` 只有
 * `schema / metricSetId / data / coverage / effectiveRank / metrics / notes`，全部由同一批
 * records 与冻结指标集决定；`computePlanMetricReport` 全程没有 `new Date()` / `Date.now()` /
 * `generatedAt` 一类自生成时钟键（见 metric-report.ts 的 grep 结果与
 * `v3-evidence.test.ts` 的"重算报告不含时钟键"用例）。因此这里**没有需要排除的键**，
 * 比对是**完整**的：任何键（含嵌套）不同都算篡改。
 *
 * 将来若真的引入时钟键：必须登记到本表，并在注释里写明它"不来自模型面"，否则完整比对会把它
 * 误判成篡改——这正是把排除项做成显式白名单（而不是散落在比对代码里的跳过分支）的原因。
 */
export const V3_REPORT_VOLATILE_KEYS: readonly string[] = []

/**
 * 用审核 records **重算**报告，再与外传报告做**完整规范 JSON 比对**（纯函数）。
 *
 * 判据是「重算」而不是「检查字段是否自洽」：自报数值可以内部自洽却来自别的批次/别的池，
 * 只有用同一批审核 records 重算才能证伪。
 *
 * 比对口径（2026-12 收紧；旧口径只比"可比标量"，`metrics[].auc` / `.clusterCi` /
 * `.distribution` / `effectiveRank` 等**嵌套结构整块跳过**，所以改嵌套数字能穿过）：
 * - 两侧都按 `stableStringify` 规范化后**逐字节相等**才通过 ⇒ 对象键顺序无关、数组保序；
 * - 不等时按**路径**报差异（`metrics[0].auc.clusterCi.lower`、`effectiveRank.value` 这类
 *   嵌套路径也在内），定位到具体字段而不是"整份报告不同"；
 * - 唯一排除项来自 `V3_REPORT_VOLATILE_KEYS`（当前为空，见其注释）。
 *
 * 输出仍按 `MAX_REPORT_DIFFS_REPORTED` 截断（避免一次列爆模型上下文）。
 */
export function verifyV3MetricReport(input: {
  readonly supplied: unknown
  readonly recomputed: PlanMetricReportV1
}): VerifyV3MetricReportResult {
  const recomputed = input.recomputed
  const supplied = asRecord(input.supplied)
  if (supplied === null) {
    return { ok: false, diffs: ["supplied 报告不是 JSON 对象"], recomputed }
  }
  // 差异收集软上限：防止病态输入（超大数组/深嵌套）把内存拉爆；最终输出另行截断。
  const MAX_SCAN_DIFFS = Math.max(MAX_REPORT_DIFFS_REPORTED * 50, 200)
  const diffs: string[] = []
  const volatile = new Set(V3_REPORT_VOLATILE_KEYS)
  // 单值展示宽度上限（报告里有 notes 这类长文本）。`undefined` 必须单独处理：
  // `stableStringify` 走 `JSON.stringify`，对 `undefined` 实际返回 `undefined`（类型声明成
  // `string` 是历史谎报），直接取 `.length` 会在"缺键"分支抛 TypeError。
  const fmt = (value: unknown): string => {
    if (value === undefined) return "<absent>"
    const text = stableStringify(value) ?? "<absent>"
    return text.length <= 160 ? text : `${text.slice(0, 160)}…`
  }
  const walk = (expected: unknown, actual: unknown, path: string): void => {
    if (diffs.length >= MAX_SCAN_DIFFS) return
    const expectedIsArray = Array.isArray(expected)
    const actualIsArray = Array.isArray(actual)
    if (expectedIsArray || actualIsArray) {
      if (!expectedIsArray || !actualIsArray) {
        diffs.push(`${path}: 期望 ${fmt(expected)}，实为 ${fmt(actual)}`)
        return
      }
      if (expected.length !== actual.length) {
        diffs.push(`${path}: 条目数 期望 ${expected.length}，实为 ${actual.length}`)
      }
      const shared = Math.min(expected.length, actual.length)
      for (let index = 0; index < shared; index++) {
        walk(expected[index], actual[index], `${path}[${index}]`)
      }
      return
    }
    const expectedIsObject = expected !== null && typeof expected === "object"
    const actualIsObject = actual !== null && typeof actual === "object"
    if (expectedIsObject || actualIsObject) {
      if (!expectedIsObject || !actualIsObject) {
        diffs.push(`${path}: 期望 ${fmt(expected)}，实为 ${fmt(actual)}`)
        return
      }
      const left = expected as Record<string, unknown>
      const right = actual as Record<string, unknown>
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])]
        .filter((key) => !volatile.has(key))
        .sort()
      for (const key of keys) {
        walk(left[key], right[key], path === "" ? key : `${path}.${key}`)
      }
      return
    }
    // 标量：`!==` 让 0 与 -0 等价（JSON 无法区分），`null` 与缺键、类型差异一律算不同
    if (expected !== actual) {
      diffs.push(`${path}: 期望 ${fmt(expected)}，实为 ${fmt(actual)}`)
    }
  }
  walk(recomputed, supplied, "")
  if (diffs.length > MAX_REPORT_DIFFS_REPORTED) {
    const extra = diffs.length - MAX_REPORT_DIFFS_REPORTED
    diffs.length = MAX_REPORT_DIFFS_REPORTED
    diffs.push(`…(+${extra} more diffs)`)
  }
  return { ok: diffs.length === 0, diffs, recomputed }
}

/** 报告比对的输出上限（避免一次列爆模型上下文） */
export const MAX_REPORT_DIFFS_REPORTED = 20

// ── ⑤ 切片（纯）：只从审核 records 取 R1/R2 极端切片 ──────────────────────

export function selectV3EvidenceSlices(input: {
  readonly records: readonly PlanMetricGameRecord[]
  /** 重算产出的报告（切片方向取自 `report.metrics[].auc.direction`） */
  readonly report: PlanMetricReportV1
  readonly maxPerSide?: number
}): { extremeSlices: MetricReportExtremeSlices[]; slices: MetricReportSliceExample[] } {
  const extremeSlices = selectExtremeMetricSlices(
    input.records,
    input.report.metrics,
    input.maxPerSide !== undefined ? { maxPerSide: input.maxPerSide } : undefined,
  )
  const slices = extremeSlices.flatMap((group) => [...group.favorableLosses, ...group.unfavorableWins])
  return { extremeSlices, slices }
}

// ── 工具 ───────────────────────────────────────────────────────────────────

function auditedKeyOf(key: V3AuditedGameKey): string {
  return `${normalizeDirPath(key.dir)}\u0000${key.seed}\u0000${key.planSide}\u0000${key.gameDir}`
}

function normalizeDirPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

async function defaultReadText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8")
  } catch {
    return null
  }
}

/** 列出 `<dir>/game-*` 子目录名（与 chain-stats-io 的 listGameDirs 同口径，最小实现） */
async function listGameDirsOf(runDir: string, readText: (path: string) => Promise<string | null>): Promise<string[]> {
  void readText // 目录列举只能走 fs；保留参数以统一注入面
  const { readdir } = await import("node:fs/promises")
  const entries = await readdir(resolve(runDir), { withFileTypes: true })
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("game-"))
    .map((entry) => entry.name)
    .sort()
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex")
}
