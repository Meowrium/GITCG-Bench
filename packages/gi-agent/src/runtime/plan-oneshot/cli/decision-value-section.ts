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
 * decision-value-section — 提案 C 层的 **reflect prompt 两段**渲染。
 *
 * 设计合同 = 协议 §6。两段都由**离线报告同一批对象**渲染（`ReadoutDenominators` /
 * `DecisionValueInstance` / `RouteComparison`），因此 prompt 里的数字与
 * `process-readouts/` 产物逐字段同源，禁止第二份计算。
 *
 * 段落纪律（协议 §6.4）：
 * - 不给「多次匹配即健康」的单向判断；并列兑现率、`undecidable` 比例与替代路线差；
 * - 不把 `undecidable` 计入 0 的比例；
 * - 不把纸面伤害最高的路线称「最优」；
 * - 不做没有层 / `priority` / 序列的纯文本评价。
 *
 * 两段标题是**合同的一部分**（`# Decision-value readouts` / `# Route comparison`）：
 * T0 的「treatment 差集全部落在声明段内」检查按行比对，标题改名即视为差集越界。
 */

import type {
  DecisionValueAttribution,
  DecisionValueInstance,
  ReadoutDenominators,
} from "../decision-value.js"
import { DECISION_VALUE_READOUTS, ROUTE_READOUT_ONLY_USAGE, layerKeyOf } from "../decision-value.js"
import type { RouteComparison, RouteResult } from "../decision-value-routes.js"
import { formatRouteLine } from "../decision-value-routes.js"

export const DECISION_VALUE_READOUTS_HEADING = "# Decision-value readouts"
export const ROUTE_COMPARISON_HEADING = "# Route comparison"

/** 路线证据 + 该点的归因（C 段要「层 / ruleKey / priority / seq」，协议 §6.3） */
export interface RouteComparisonRecord {
  comparison: RouteComparison
  attribution: DecisionValueAttribution
}

export interface DecisionValueSectionInput {
  /** 臂名（`control-r1` / `treatment-r1`）；只用于标题行，不影响内容 */
  arm: string | null
  cell: string | null
  readouts: readonly ReadoutDenominators[]
  instances: readonly DecisionValueInstance[]
  routes: readonly RouteComparisonRecord[]
  /** 口径警句（逐行；调用方给，缺省用内置三条） */
  caveats?: readonly string[]
}

const DEFAULT_CAVEATS: readonly string[] = [
  "`rate` 的分母是 (observed + not_observed)；`undecidable` 与 `missing` 都不进分母，也不记 0。",
  "`coverage` = 内层分母 / 外层分母；`undecidableShare` = 不可判 / 外层分母。缺列时不要下比率结论。",
  "本段是过程读数，不是强度证据：不看胜率，也不给路线排序结论。",
  "sequenceOutcome 的逐规则行：归因 = 该序列**首拍**命中的规则（不是序列内每一拍的规则集合）。",
  "sequenceOutcome.damageToOpponent = **我方来源**打给对手角色、非治疗、非穿透的伤害事件累加（gross）；穿透伤害单列 piercingDamage；netOppHpDelta 是回合窗口净差（含对手治疗与溢出封顶），只作对账，不称「我方总伤害」。",
  "reactionDamage / auraApplied 为 n/a 不构成 partial-item：受益判据只看可测分项（伤害/召唤物/支援/附着/治疗/充能）。",
]

function pct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`
}

/**
 * 序列种类（`sequenceOutcome` 专用）。
 *
 * **与聚合侧同一判据**：`decision-value.ts` 的 `summarizeDecisionValue` 用
 * `typeof witness.kind === "string" ? witness.kind : "turn"` 决定一行进不进主分母；
 * 本函数逐字复刻那一条（`witness.kind` 非字符串 ⇒ 记 `"turn"`），因为渲染侧必须与
 * totals 读同一套 kind 归组——P4 的成因正是 per-rule 块没跟这条判据（把 switchCombo
 * 行一起聚进主读数，使逐规则数字与 totals 对不上）。
 */
function sequenceKindOf(instance: DecisionValueInstance): string {
  const kind = instance.witness["kind"]
  return typeof kind === "string" ? kind : "turn"
}

/** 逐规则 Top-N（`ruleKey` 维度；排序 = not_observed 降序、可判数降序、键字典序） */
function topRuleRows(instances: readonly DecisionValueInstance[], limit: number): Array<{
  ruleKey: string
  layer: string
  priority: string
  notObserved: number
  observed: number
  undecidable: number
  seqs: string
}> {
  const byRule = new Map<string, {
    ruleKey: string
    layer: string
    priority: string
    notObserved: number
    observed: number
    undecidable: number
    seqs: number[]
  }>()
  for (const instance of instances) {
    const ruleKey = instance.attribution.ruleKey
    if (ruleKey === null) continue
    const row = byRule.get(ruleKey) ?? {
      ruleKey,
      layer: layerKeyOf(instance.attribution),
      priority: instance.attribution.priority === null ? "-" : String(instance.attribution.priority),
      notObserved: 0,
      observed: 0,
      undecidable: 0,
      seqs: [],
    }
    if (instance.state === "not_observed") row.notObserved++
    else if (instance.state === "observed") row.observed++
    else if (instance.state === "undecidable") row.undecidable++
    for (const seq of instance.attribution.seq) if (!row.seqs.includes(seq)) row.seqs.push(seq)
    byRule.set(ruleKey, row)
  }
  const rows = [...byRule.values()].sort((a, b) => {
    if (b.notObserved !== a.notObserved) return b.notObserved - a.notObserved
    const bDecided = b.observed + b.notObserved
    const aDecided = a.observed + a.notObserved
    if (bDecided !== aDecided) return bDecided - aDecided
    return a.ruleKey < b.ruleKey ? -1 : a.ruleKey > b.ruleKey ? 1 : 0
  })
  return rows.slice(0, limit).map((row) => ({
    ...row,
    seqs: row.seqs.sort((a, b) => a - b).join(","),
  }))
}

/**
 * `# Decision-value readouts` 段（协议 §6.1 / §6.2）。
 *
 * 结构：读数逐条 → 合计行（外层/内层分母、observed/not_observed/undecidable/missing、
 * 兑现率、覆盖率、不可判比例、理由码直方图）→ 逐层归属 → 逐规则 Top-N → 口径警句。
 * **只有合计没有分层**视为实现未完成，故逐层块恒输出（无实例的层写 `0`，不省略）。
 */
export function formatDecisionValueReadoutsSection(
  input: DecisionValueSectionInput,
  opts: { topRules?: number } = {},
): string {
  const topRules = opts.topRules ?? 8
  const caveats = input.caveats ?? DEFAULT_CAVEATS
  const lines: string[] = [DECISION_VALUE_READOUTS_HEADING, ""]
  const scope = [input.cell === null ? null : `cell \`${input.cell}\``, input.arm === null ? null : `arm \`${input.arm}\``]
    .filter((part): part is string => part !== null)
    .join(" · ")
  lines.push(
    scope === "" ? "Offline readouts over the evidence runs (same objects as `process-readouts/`)." : `Offline readouts over the evidence runs (${scope}).`,
  )
  lines.push("")
  const layers = [...new Set(input.instances.map((i) => layerKeyOf(i.attribution)))].sort()
  const layerList = layers.length === 0 ? ["(no instances)"] : layers
  for (const readout of DECISION_VALUE_READOUTS) {
    const row = input.readouts.find((r) => r.readout === readout)
    if (row === undefined) continue
    lines.push(`## ${readout}`)
    lines.push("")
    lines.push(
      `- totals: outer=${row.eligibleOuter} inner=${row.eligibleInner} coverage=${pct(row.coverage)}`
        + ` | observed=${row.observed} not_observed=${row.notObserved} undecidable=${row.undecidable}`
        + ` missing=${row.missing} | realization_rate=${pct(row.rate)}`
        + ` (denominator = observed + not_observed = ${row.observed + row.notObserved})`
        + ` | undecidable_share=${pct(row.undecidableShare)} (denominator = outer = ${row.eligibleOuter})`,
    )
    const reasons = Object.entries(row.undecidableReasons).sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))
    lines.push(`- undecidable reason codes: ${reasons.length === 0 ? "none" : reasons.map(([code, count]) => `${code}=${count}`).join(", ")}`)
    for (const layer of layerList) {
      const cell = row.byLayer[layer]
      const shown = cell ?? { eligibleOuter: 0, eligibleInner: 0, observed: 0, notObserved: 0, undecidable: 0, missing: 0 }
      const decided = shown.observed + shown.notObserved
      const rate = decided === 0 ? null : shown.notObserved / decided
      lines.push(
        `  - layer \`${layer}\`: outer=${shown.eligibleOuter} inner=${shown.eligibleInner}`
          + ` observed=${shown.observed} not_observed=${shown.notObserved}`
          + ` undecidable=${shown.undecidable} missing=${shown.missing} rate=${pct(rate)}`,
      )
    }
    // P1（t11）：`sequenceOutcome` 的 totals 只含 `witness.kind = "turn"` 的整回合行；
    // `switchCombo` 行在这里以**独立分组**显示，并逐行标注是否进 totals（恒为不进）。
    if (readout === "sequenceOutcome" && row.byKind !== undefined) {
      const kinds = Object.keys(row.byKind).sort()
      for (const kind of kinds) {
        const cell = row.byKind[kind]!
        const scope = cell.includedInTotals
          ? "in totals above (main reading)"
          : "separate group — NOT in totals (do not add switchCombo rows to turn rows)"
        lines.push(
          `  - kind \`${kind}\`: eligibleInner=${cell.eligibleInner} observed=${cell.observed}`
            + ` not_observed=${cell.notObserved} undecidable=${cell.undecidable} missing=${cell.missing}`
            + ` rate=${pct(cell.rate)} — ${scope}`,
        )
      }
      if (!kinds.includes("turn")) {
        lines.push("  - kind `turn`: (no whole-turn sequence instances in this batch; totals above are empty by construction)")
      }
    }
    // P4（t3）：`sequenceOutcome` 的**逐规则主块也只读 turn 行**（与 totals / byKind 同一口径）。
    // 修正前这里把 switchCombo 行一起聚进主读数：组合行与整回合行共享回合末窗口，混在一起等于
    // 把同一段结算重复计入，逐规则数字与 totals 必然对不上。组合行改为**独立分组**显示，并在
    // 组标题与每行口径上明示「不进 totals、也不进上面的 turn 行」。
    const readoutInstances = input.instances.filter((i) => i.readout === readout)
    const mainInstances = readout === "sequenceOutcome"
      ? readoutInstances.filter((i) => sequenceKindOf(i) === "turn")
      : readoutInstances
    const rows = topRuleRows(mainInstances, topRules)
    if (rows.length === 0) {
      lines.push(readout === "sequenceOutcome"
        ? "  - per-rule (turn sequences only — main reading; switchCombo rows are grouped separately below): (no decisive rule instances)"
        : "  - per-rule: (no decisive rule instances in this readout)")
    } else {
      if (readout === "sequenceOutcome") {
        lines.push("  - per-rule (turn sequences only — main reading; matches the totals above):")
      }
      for (const rule of rows) {
        lines.push(
          `  - rule \`${rule.ruleKey}\` layer \`${rule.layer}\` priority ${rule.priority}`
            + ` seq=[${rule.seqs}] observed=${rule.observed} not_observed=${rule.notObserved} undecidable=${rule.undecidable}`,
        )
      }
    }
    if (readout === "sequenceOutcome") {
      const comboRows = topRuleRows(readoutInstances.filter((i) => sequenceKindOf(i) === "switchCombo"), topRules)
      lines.push(
        "  - per-rule (switchCombo — separate group, NOT in totals and NOT in the turn rows above;"
          + " do not add these to the turn rows)"
          + (comboRows.length === 0 ? ": (no decisive rule instances)" : ":"),
      )
      // 组标题已说明边界；逐行沿用同一形状（层 / priority / seq / 三态），便于与 turn 行逐条对照
      for (const rule of comboRows) {
        lines.push(
          `  - rule \`${rule.ruleKey}\` layer \`${rule.layer}\` priority ${rule.priority}`
            + ` seq=[${rule.seqs}] observed=${rule.observed} not_observed=${rule.notObserved} undecidable=${rule.undecidable}`
            + " (switchCombo, separate group)",
        )
      }
    }
    lines.push("")
  }
  lines.push("Scope rules:")
  for (const caveat of caveats) lines.push(`- ${caveat}`)
  lines.push("")
  return lines.join("\n")
}

function routeCounts(comparisons: readonly RouteComparisonRecord[]): {
  advantage: number
  disadvantage: number
  incomparable: number
  noAlternative: number
  undecidable: number
  truncated: number
  completed: number
  points: number
} {
  const out = {
    advantage: 0,
    disadvantage: 0,
    incomparable: 0,
    noAlternative: 0,
    undecidable: 0,
    truncated: 0,
    completed: 0,
    points: comparisons.length,
  }
  for (const record of comparisons) {
    const c = record.comparison
    if (c.verdict === "advantage") out.advantage++
    else if (c.verdict === "disadvantage") out.disadvantage++
    else if (c.verdict === "incomparable") out.incomparable++
    else if (c.verdict === "no-alternative") out.noAlternative++
    else out.undecidable++
    out.completed += c.counts.completed
    out.truncated += c.counts.truncated
  }
  return out
}

/**
 * `# Route comparison` 段（协议 §6.1 / §6.3）。
 *
 * 逐层给：实际路线与候选路线的结算分项、占优/劣势/不可比/无候选计数、截断率、
 * `settlement.opponentStub` 声明。没有候选路线的点写 `no candidate routes`（协议 §6.3 允许）。
 */
export function formatRouteComparisonSection(
  input: DecisionValueSectionInput,
  opts: { topRoutes?: number } = {},
): string {
  const topRoutes = opts.topRoutes ?? 6
  const lines: string[] = [ROUTE_COMPARISON_HEADING, ""]
  // 用途边界（单一来源常量 `ROUTE_READOUT_ONLY_USAGE`）：路线差只能当并列读数。
  lines.push(
    `Usage boundary: \`${ROUTE_READOUT_ONLY_USAGE}\` — route-vs-route deltas are readouts only;`
      + " they never support a \"this route earns more\" claim (R-actual's continuation is a mechanical assumption).",
  )
  lines.push("")
  if (input.routes.length === 0) {
    lines.push("No sampled decision point produced a route comparison in this batch.")
    lines.push("")
    lines.push(`Settlement assumption: \`opponentStub=${"declareEnd"}\` (routes stop acting after the fork; absolute route value is not a prediction).`)
    lines.push("")
    return lines.join("\n")
  }
  const totals = routeCounts(input.routes)
  const truncationRate = totals.completed + totals.truncated === 0
    ? null
    : totals.truncated / (totals.completed + totals.truncated)
  lines.push(
    `Sampled points=${totals.points} | route verdicts: advantage=${totals.advantage} disadvantage=${totals.disadvantage}`
      + ` incomparable=${totals.incomparable} no-alternative=${totals.noAlternative} undecidable=${totals.undecidable}`
      + ` | completed=${totals.completed} truncated=${totals.truncated} truncation_rate=${pct(truncationRate)}`,
  )
  lines.push(
    `Settlement assumption: \`opponentStub=${"declareEnd"}\` — routes stop acting after the fork, so only route-vs-route comparisons under this assumption are meaningful.`,
  )
  const byLayer = new Map<string, RouteComparisonRecord[]>()
  for (const record of input.routes) {
    const key = layerKeyOf(record.attribution)
    const list = byLayer.get(key)
    if (list === undefined) byLayer.set(key, [record])
    else list.push(record)
  }
  for (const layer of [...byLayer.keys()].sort()) {
    const records = byLayer.get(layer)!
    const layerTotals = routeCounts(records)
    lines.push("")
    lines.push(
      `## layer \`${layer}\`: points=${layerTotals.points} advantage=${layerTotals.advantage}`
        + ` disadvantage=${layerTotals.disadvantage} incomparable=${layerTotals.incomparable}`
        + ` no-alternative=${layerTotals.noAlternative} undecidable=${layerTotals.undecidable}`,
    )
    const sorted = [...records].sort((a, b) => a.comparison.seq - b.comparison.seq).slice(0, topRoutes)
    for (const record of sorted) {
      const c = record.comparison
      const rule = record.attribution.ruleKey ?? "-"
      const priority = record.attribution.priority === null ? "-" : String(record.attribution.priority)
      lines.push(
        `- seq=${c.seq} rule=\`${rule}\` priority=${priority} verdict=${c.verdict}`
          + ` damageDelta=${c.damageDelta === null ? "n/a" : c.damageDelta}`
          + ` reason=${c.reason ?? "ok"}`,
      )
      lines.push(`  - actual: ${formatRouteLine(c.actual)}`)
      if (c.candidates.length === 0) {
        lines.push("  - candidates: no candidate routes")
      } else {
        for (const candidate of c.candidates) lines.push(`  - candidate: ${formatRouteLine(candidate)}`)
      }
    }
  }
  lines.push("")
  return lines.join("\n")
}

/** 两段合一（reflect 的注入单位；`--decision-value-evidence on` 时整块插入 prompt） */
export function formatDecisionValueSections(input: DecisionValueSectionInput): string {
  return `${formatDecisionValueReadoutsSection(input)}\n${formatRouteComparisonSection(input)}`
}

/** 单条路线的一行人读形态（离线报告复用；避免第三处格式） */
export function formatRouteResultLine(route: RouteResult): string {
  return formatRouteLine(route)
}
