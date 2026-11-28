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
 * plan-select — best-of-K 选择器的**纯函数层**（CLI 薄壳：cli/run-plan-select.ts）。
 *
 * 来源：进度文档 `docs/plans/2026-09-17-decision-precision-progress.md` §5 **P1-2**
 * （「把零收益施放率实现为选择判据」）。实验侧的结论（`output/decision-discipline-variance-20260917/REPORT.md`
 * §0.1/§0.4、`NDNE-RECOUNT.md` §3）：
 * - 树级方差 > 提示词效应（同提示词 3 棵树 ΔWR 极差 d1 25–66pp / d7 51–200pp）；
 * - 「零收益施放率」的样本量比胜率大一个量级（n≈200–750 次施放/树 vs 32–64 配对槽）⇒ 同一次
 *   批跑里它的抽样噪声更小，且 d7 上「唯一 0% 零收益率的树 = 最稳赢家」（断层 0% vs 46.1%）；
 * - best-of-K 的期望增益 ≈ 0.85·sdTree ≈ +28pp（d1），**前提是选择信号真的与强度相关**。
 *
 * ## 选择规则（确定、可复现、可辩护）
 *
 * **主键 = `noopShare` 升序（零收益施放率，越小越好），带**容忍带**；次键 = `winRate` 降序。**
 *
 * 1. **证据闸**（`measurable`）：`casts ≥ minCasts` **且** `noopShare ≠ null`。casts 太少的
 *    读到的是噪声；`noopShare === null`（casts=0 / 未测）**不得当 0%**（口径铁律，见
 *    `noop-cast.ts` 与 metrics §10.16：`casts = 0 ⇒ zeroEffectShare = null`，渲作 n/a）。
 * 2. **主键容忍带**（`primaryBand`）：可测候选里与**最小** `noopShare` 相差 ≤ `noopTolerance`
 *    的候选并列为第一带。理由：两个 noopShare 读数之差在 n≈200、p≈0.5 时 1σ ≈ 5pp
 *    （sd(share) ≈ √(p(1−p)/n) ≈ 3.5pp，差值方 √2 倍）——相差不到 1σ 的两个读数**没有
 *    排序意义**，把它当信号会把抽样噪声当判据。带内改由次键裁决，正是「主键优先」缺席时
 *    的合理退让（d1 全场 noopShare ≤ 7% 时即退化为「按 winRate 选」）。
 * 3. **带内次键 = `winRate` 降序**（平局按 0.5 记分：`(wins + 0.5·draws)/slots`；协议 v2 的
 *    null 自证给出镜像恒 50%）。带外候选一律排在带内之后、按 `noopShare` 升序。
 * 4. **未测退化层**：不可测候选（casts 不足 / noopShare 缺失）一律排在所有可测候选之后，
 *    层内按 `winRate` 降序、`pairedSlots` 降序；**只有当全部候选都不可测**时，第一名才会
 *    来自这一层——此时选择键（`result.key`）报 `"winRate"`，并在 `warnings` 里显式标注
 *    「主键不可用，退化为胜率」。
 * 5. **确定性**：所有比较器显式；末位以 `id` 字典序兜底 ⇒ 同输入恒同输出（无 Date / 随机 /
 *    并发依赖）。`id` 由调用方给定（CLI = 候选 label）。
 *
 * 为什么不是「阈值过滤 + winRate」：d7 上**整臂三棵树全都是刷子树**（noopShare 46–98%），
 * 硬阈值（如 ≤25%）会把整臂清空、退化成按胜率选——而 d7 的胜率恰恰被平局黑洞污染
 * （同树镜像 94–100% 平局，§6.3）。容忍带规则在「有动态范围」时用 noopShare 排序
 * （d7：65.1% 与 97.1% 之间差 32pp ⇒ 带只含最干净者），在「没有动态范围」时自动让位给
 * 胜率（d1：全场 <7% ⇒ 同带 ⇒ 按 winRate）——两种 regime 都不需要额外旗标。
 *
 * 纯函数、零 IO：输入是**已算好的读数**（CLI 从 plan:batch run 目录 + noop-cast 取），
 * 本模块不读盘、不跑对局。
 */

// ── 输入 / 输出 ───────────────────────────────────────────────────────

/** 一个候选的读数（CLI 从 run 目录装配；单测可手工构造最小数据） */
export interface PlanSelectionCandidate {
  /** 候选标识（CLI = label；末位兜底排序键，须稳定唯一） */
  id: string
  /**
   * 配对胜率，**平局按 0.5 记分**：`(wins + 0.5·draws)/pairedSlots`。
   * `null` / `undefined` / 非有限数 / 越界（<0 或 >1）⇒ 缺失（排在非缺失之后）。
   */
  winRate?: number | null
  /**
   * 零收益施放率 `zeroEffect/casts`（口径见 `noop-cast.ts`；`null` = 无样本 / 未测，
   * **不得读作 0%**）。
   */
  noopShare?: number | null
  /** 零收益判据的分母（`useSkill` 且能对齐状态快照的施放数）；缺省 0 = 未测 */
  casts?: number
  /** 配对槽数（本候选参与配对的局数；用于证据闸与层内兜底排序）；缺省 0 */
  pairedSlots?: number
}

/** 选择器旋钮（缺省见 `PLAN_SELECT_DEFAULTS`） */
export interface PlanSelectionOptions {
  /** 证据闸：`casts` 低于此值 ⇒ 不可测（缺省 20） */
  minCasts?: number
  /** 证据闸：`pairedSlots` 低于此值 ⇒ 记 warning（读数不可读但仍参与排序；缺省 8） */
  minPairedSlots?: number
  /** 主键容忍带宽度（缺省 0.05 = 5pp ≈ n≈200、p≈0.5 时两个 noopShare 读数之差的 1σ） */
  noopTolerance?: number
}

export interface PlanSelectionDefaults {
  minCasts: number
  minPairedSlots: number
  noopTolerance: number
}

/** 缺省旋钮（报告必须打印实际生效值） */
export const PLAN_SELECT_DEFAULTS: PlanSelectionDefaults = {
  minCasts: 20,
  minPairedSlots: 8,
  noopTolerance: 0.05,
}

/** 某个候选**由哪条键定了位**（报告/测试的机读标签） */
export type PlanSelectionKey = "noopShare" | "winRate" | "unmeasured"

/** 排序表的一行 */
export interface PlanSelectionRanked {
  id: string
  /** 1-based 名次 */
  rank: number
  /** 证据闸通过（casts 足够且 noopShare 已知） */
  measurable: boolean
  /** 落在主键容忍带内（第一带） */
  primaryBand: boolean
  /** 定位键：带内且带内存在可比 winRate = "winRate"；其余可测 = "noopShare"；未测 = "unmeasured" */
  key: PlanSelectionKey
  noopShare: number | null
  winRate: number | null
  casts: number
  pairedSlots: number
  /** 机读 + 人读的排序理由（同输入恒同串） */
  reason: string
}

export interface PlanSelectionResult {
  /** top-1（= `ranking[0]`） */
  selected: PlanSelectionRanked
  /** 全序（含 selected） */
  ranking: PlanSelectionRanked[]
  /** 决定 top-1 的键 */
  key: PlanSelectionKey
  /** 参与主键比较（可测）的 id，按输入序 */
  measurableIds: string[]
  /** 主键容忍带成员 id，按输入序 */
  primaryBandIds: string[]
  /**
   * 主键是否**有动态范围**（容忍带没有把所有可测候选都纳入）。
   * `false` ⇒ 本次选择实际由次键（winRate）决定，读数必须按"退化为胜率选择"解释。
   */
  primaryDiscriminates: boolean
  /** 生效旋钮 */
  params: PlanSelectionDefaults
  /** 可测候选里最小的 noopShare（无 ⇒ null） */
  bestNoopShare: number | null
  /** 口径护栏（逐字进报告） */
  guards: string[]
  /** 数据层告警（缺读数 / 样本不足 / 越界值……；空数组 = 无告警） */
  warnings: string[]
}

/** 口径护栏（读表前必读；与 `noop-cast.ts` 的 NOOP_CAST_GUARDS 同源口径 + 选择器专属） */
export const PLAN_SELECT_GUARDS: readonly string[] = [
  "主键 = noopShare（零收益施放率，越少越好）升序，带容忍带；次键 = winRate 降序（平局按 0.5 记分）。",
  "noopShare 口径 = noop-cast.ts（有效果 = oppHpDelta < 0 ∨ boardDelta > 0 ∨ energyDelta > 0；对手掉血为负）；零收益率的噪声比胜率小一个量级（n≈200–750 次施放/树 vs 32–64 配对槽）。",
  "容忍带：与最小 noopShare 相差 ≤ noopTolerance（缺省 5pp ≈ n≈200、p≈0.5 时两个读数之差的 1σ）视为并列 ⇒ 带内改由 winRate 裁决。带内不区分是**有意**的：相差不到 1σ 的读数没有排序意义。",
  "缺失铁律：noopShare = null（casts=0 / 未测）**不得当 0%**；casts < minCasts 视为未测（noop-cast.ts：casts=0 ⇒ 零收益率渲作 n/a）。未测候选一律排在可测候选之后，仅当全部候选都不可测时才由 winRate 决定 top-1。",
  "winRate 在 32 配对槽下的抽样 sd ≈ 0.5/√32 ≈ 8.8pp；与 sdTree（d1 13.6–33.4pp）同量级 ⇒ 胜率只能当次键，不能当唯一判据（进度文档 §1.1/§6.2）。",
  "配对口径 = 协议 v2（双向角色互换；X 的配对胜 = dir1.wins + dir2.losses，镜像 null 恒 50%）；同树镜像在 d7 是平局黑洞（94–100% 平局）⇒ 平局率必须与 ΔWR 同读，ΔWR 的分母是决胜局数（W+L）。",
  "本模块只做**排列**，不做统计显著性：K 个候选的名次差不等于强度差不等于（P1-1 的协议 v3 负责分辨力）。",
]

// ── 归一化 ────────────────────────────────────────────────────────────

interface Reading {
  id: string
  winRate: number | null
  noopShare: number | null
  casts: number
  pairedSlots: number
  measurable: boolean
}

/** 比例归一：[0,1] 内的有限数保留，其余（null / NaN / ±Inf / 越界）= 缺失 */
function ratioOrNull(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null
  if (!Number.isFinite(raw) || raw < 0 || raw > 1) return null
  return raw
}

/** 计次归一：有限数 → 非负整数，其余 → 0 */
function countOf(raw: number | null | undefined): number {
  if (raw === null || raw === undefined) return 0
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.trunc(raw)
}

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

// ── 比较器（显式、全序、末位 id 兜底）──────────────────────────────────

/** 降序（缺失恒排后） */
function descNullable(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  return b - a
}

/** 升序（缺失恒排后） */
function ascNullable(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a - b
}

function byId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 证据闸：可测 = noopShare 已知 且 casts 足够 */
function isMeasurable(c: { noopShare: number | null; casts: number }, minCasts: number): boolean {
  return c.noopShare !== null && c.casts >= minCasts
}

// ── 选择 ──────────────────────────────────────────────────────────────

/**
 * 纯函数：候选读数 → top-1 + 全序 + 排序理由。
 *
 * 空输入抛错（调用方必须给 ≥1 个候选）；单候选直接选它（`key` 仍按规则报）。
 */
export function selectPlanCandidate(
  candidates: readonly PlanSelectionCandidate[],
  options: PlanSelectionOptions = {},
): PlanSelectionResult {
  if (candidates.length === 0) throw new Error("plan-select：至少需要 1 个候选（空输入无 top-1）")
  const params: PlanSelectionDefaults = {
    minCasts: options.minCasts ?? PLAN_SELECT_DEFAULTS.minCasts,
    minPairedSlots: options.minPairedSlots ?? PLAN_SELECT_DEFAULTS.minPairedSlots,
    noopTolerance: options.noopTolerance ?? PLAN_SELECT_DEFAULTS.noopTolerance,
  }
  const warnings: string[] = []
  const seen = new Set<string>()
  const readings: Reading[] = candidates.map((c) => {
    const id = c.id
    if (seen.has(id)) throw new Error(`plan-select：候选 id 重复（id 是末位排序键，须唯一）：${id}`)
    seen.add(id)
    const winRate = ratioOrNull(c.winRate)
    if (c.winRate !== undefined && c.winRate !== null && winRate === null) {
      warnings.push(`候选 ${id}：winRate=${String(c.winRate)} 越界/非有限 ⇒ 按缺失处理（不得读作 0）`)
    }
    const noopShare = ratioOrNull(c.noopShare)
    if (c.noopShare !== undefined && c.noopShare !== null && noopShare === null) {
      warnings.push(`候选 ${id}：noopShare=${String(c.noopShare)} 越界/非有限 ⇒ 按缺失处理（不得读作 0%）`)
    }
    const casts = countOf(c.casts)
    const pairedSlots = countOf(c.pairedSlots)
    const measurable = isMeasurable({ noopShare, casts }, params.minCasts)
    if (!measurable) {
      warnings.push(
        noopShare === null
          ? `候选 ${id}：无零收益读数（noopShare=${c.noopShare === null || c.noopShare === undefined ? "null" : "越界"}，casts=${casts}）⇒ 不参与主键比较（缺失不当 0%）`
          : `候选 ${id}：零收益读数样本不足（casts=${casts} < minCasts=${params.minCasts}）⇒ 不参与主键比较`,
      )
    }
    if (pairedSlots < params.minPairedSlots && pairedSlots > 0) {
      warnings.push(`候选 ${id}：配对槽仅 ${pairedSlots} < minPairedSlots=${params.minPairedSlots} ⇒ winRate 只作次键/层内兜底，读数不可裁`)
    }
    if (pairedSlots === 0) warnings.push(`候选 ${id}：无配对槽（winRate 缺失）⇒ 只能靠 noopShare 定位`)
    return { id, winRate, noopShare, casts, pairedSlots, measurable }
  })

  const measurableIds = readings.filter((r) => r.measurable).map((r) => r.id)
  const bestNoopShare = readings.reduce<number | null>(
    (best, r) => (r.measurable && r.noopShare !== null && (best === null || r.noopShare < best) ? r.noopShare : best),
    null,
  )
  const primaryBandIds = bestNoopShare === null
    ? []
    : readings
      .filter((r) => r.measurable && r.noopShare !== null && r.noopShare - bestNoopShare <= params.noopTolerance + 1e-9)
      .map((r) => r.id)
  const inBand = new Set(primaryBandIds)
  /**
   * 带内的名次是否真的由次键决定：带内 ≥2 个候选**且**带内至少一个 winRate 可读。
   * 否则（带内唯一 / 带内 winRate 全缺）名次仍由主键（noopShare）决定。
   */
  const bandDecidesByWinRate = primaryBandIds.length >= 2 && readings.some((r) => inBand.has(r.id) && r.winRate !== null)
  /** 全部候选都不可测 ⇒ 只能由 winRate 决定（退化层），此时未测行的定位键也报 winRate */
  const degenerateToWinRate = measurableIds.length === 0

  const keyOf = (r: Reading): PlanSelectionKey => {
    if (!r.measurable) return degenerateToWinRate ? "winRate" : "unmeasured"
    if (!inBand.has(r.id)) return "noopShare"
    return bandDecidesByWinRate ? "winRate" : "noopShare"
  }

  const sorted = [...readings].sort((a, b) => {
    // ① 可测优先（未测层恒居后）
    if (a.measurable !== b.measurable) return a.measurable ? -1 : 1
    if (a.measurable) {
      // ② 主键容忍带优先
      const aBand = inBand.has(a.id) ? 0 : 1
      const bBand = inBand.has(b.id) ? 0 : 1
      if (aBand !== bBand) return aBand - bBand
      // ③ 带内：次键 winRate 降序；带外：主键 noopShare 升序
      if (aBand === 0) {
        const byWin = descNullable(a.winRate, b.winRate)
        if (byWin !== 0) return byWin
      }
      const byNoop = ascNullable(a.noopShare, b.noopShare)
      if (byNoop !== 0) return byNoop
    } else {
      // ④ 未测层：winRate 降序 → 配对槽降序 → casts 降序
      const byWin = descNullable(a.winRate, b.winRate)
      if (byWin !== 0) return byWin
      if (a.pairedSlots !== b.pairedSlots) return b.pairedSlots - a.pairedSlots
      if (a.casts !== b.casts) return b.casts - a.casts
    }
    return byId(a.id, b.id)
  })

  const bandLabel = bestNoopShare === null
    ? "无（无候选可测）"
    : `min=${pct(bestNoopShare)} ±${(params.noopTolerance * 100).toFixed(1)}pp（带内 ${primaryBandIds.length}/${readings.length}）`

  const ranking: PlanSelectionRanked[] = sorted.map((r, i) => {
    const key = keyOf(r)
    const reason = [
      r.measurable ? `可测（casts=${r.casts} ≥ ${params.minCasts}）` : `未测（casts=${r.casts}，noopShare=${r.noopShare === null ? "缺失" : pct(r.noopShare)}）`,
      inBand.has(r.id) ? `主键带内（${bandLabel}）` : r.measurable ? "主键带外" : "不进主键带",
      key === "winRate"
        ? inBand.has(r.id)
          ? `次键 winRate=${pct(r.winRate)}（平局 0.5 记分；带内裁决）`
          : `退化层（全部候选不可测）：按 winRate=${pct(r.winRate)} 排序`
        : key === "noopShare"
          ? `主键 noopShare=${pct(r.noopShare)} 升序`
          : `不进主键带（未测）`,
      `pairedSlots=${r.pairedSlots}`,
    ].join(" · ")
    return {
      id: r.id,
      rank: i + 1,
      measurable: r.measurable,
      primaryBand: inBand.has(r.id),
      key,
      noopShare: r.noopShare,
      winRate: r.winRate,
      casts: r.casts,
      pairedSlots: r.pairedSlots,
      reason,
    }
  })

  const selected = ranking[0]
  if (measurableIds.length === 0) {
    warnings.push("全部候选的主键读数不可用（noopShare 缺失 / casts 不足）⇒ 退化为按 winRate 选（key=winRate）")
  }
  if (measurableIds.length === 1) {
    warnings.push("只有 1 个候选可测 ⇒ 主键无比较对象，top-1 由证据闸唯一决定")
  }

  return {
    selected,
    ranking,
    key: selected.key,
    measurableIds,
    primaryBandIds,
    primaryDiscriminates: primaryBandIds.length < measurableIds.length,
    params,
    bestNoopShare,
    guards: [...PLAN_SELECT_GUARDS],
    warnings,
  }
}

// ── 渲染 ──────────────────────────────────────────────────────────────

/** 汇总行（CLI 诊断行与 report.md 首行共用） */
export function renderPlanSelectionLine(result: PlanSelectionResult): string {
  const s = result.selected
  return `plan-select selected=${s.id} key=${result.key}`
    + ` noopShare=${pct(s.noopShare)} winRate=${pct(s.winRate)}`
    + ` casts=${s.casts} slots=${s.pairedSlots}`
    + ` candidates=${result.ranking.length} measurable=${result.measurableIds.length}`
    + ` band=${result.primaryBandIds.length}`
    + `${result.warnings.length > 0 ? ` warnings=${result.warnings.length}` : ""}`
}

/** 纯函数：选择结果 → markdown 表（逐候选名次 + 两条键 + 理由） */
export function renderPlanSelectionTable(result: PlanSelectionResult): string {
  const out: string[] = []
  out.push("| 名次 | 候选 | 键 | noopShare | casts | winRate | 配对槽 | 主键带 | 理由 |")
  out.push("|---:|---|---|---:|---:|---:|---:|:---:|---|")
  for (const r of result.ranking) {
    out.push(
      `| ${r.rank} | ${r.id} | ${r.key} | ${pct(r.noopShare)} | ${r.casts} | ${pct(r.winRate)} | ${r.pairedSlots}`
      + ` | ${r.primaryBand ? "✓" : "—"} | ${r.reason} |`,
    )
  }
  return out.join("\n")
}

/** 纯函数：选择结果 → markdown 段落（结论 + 全序表 + 护栏 + 告警） */
export function renderPlanSelectionMarkdown(result: PlanSelectionResult): string {
  const out: string[] = []
  out.push("## best-of-K 选择")
  out.push("")
  out.push(`- ${renderPlanSelectionLine(result)}`)
  out.push(`- 生效旋钮：minCasts=${result.params.minCasts} · minPairedSlots=${result.params.minPairedSlots}`
    + ` · noopTolerance=${(result.params.noopTolerance * 100).toFixed(1)}pp`)
  out.push(`- 主键带：min noopShare = ${pct(result.bestNoopShare)}；带内 = ${result.primaryBandIds.length > 0 ? result.primaryBandIds.join(", ") : "（空）"}`)
  out.push("")
  out.push(renderPlanSelectionTable(result))
  out.push("")
  out.push("### 选择口径护栏")
  out.push("")
  for (const g of result.guards) out.push(`- ${g}`)
  out.push("")
  if (result.warnings.length > 0) {
    out.push("### 选择告警")
    out.push("")
    for (const w of result.warnings) out.push(`- ${w}`)
    out.push("")
  }
  return out.join("\n")
}
