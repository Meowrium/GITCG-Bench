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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * repetition-section — reflect 首轮 user 消息的 `# Repetition stats` 注入段
 * （设计文档 docs/plans/2026-09-11-pattern-stats-and-compression-prompt.md §2.3）。
 *
 * 与 `# Card-face checks` 同通道：纯机械结构计数（pattern-stats.ts 的
 * collectPlanPatternStats）、不占模块预算、不落模块 kind，one-shot 与 harness
 * 同注入、全文落 `<out>.prompt.txt` / `<out目录>/reflect.prompt.txt`。
 *
 * 形态：单树一段；portfolio 模式逐层统计、段内按层分节（`## Layer: <label>`），
 * ruleRefs 由 collectPlanPatternStats 的 layer 参数带层前缀
 * （general:… / single:<label>:…，与 trace/ruleVerdicts 同域）。
 * 行数预算：重复组示例 ≤3 行、最大克隆家族列 ≤5 个 ruleRef（同 cardFaceSection
 * 的 20 行上限风格）；P1b 真子集对一行（零对时不显示）。
 *
 * 注：设计文档 §2.3 的签名写作 `formatRepetitionSection(stats, planVersion)`，
 * 但其逐字模板不使用计划版本；为不留未使用参数（eslint），实现省略该参数，
 * 语义不变。
 */

import type { PlanPatternStats } from "../pattern-stats.js"

export interface RepetitionLayer {
  /** portfolio 层标注（general / single 的 label）；null = 单树（无层前缀） */
  label: string | null
  stats: PlanPatternStats
}

export interface RepetitionSectionOptions {
  /** --patch 修订模式：追加"合并一个家族 = 1 add + N remove ops"的预算提示（§2.3/§4.4） */
  patch?: boolean
}

/** 重复组示例行上限（行数预算） */
const MAX_DUP_EXAMPLES = 3
/** 最大克隆家族的 ruleRef 列表上限 */
const MAX_FAMILY_REFS = 5

function inlineRefs(refs: readonly string[], max: number): string {
  const shown = refs.slice(0, max)
  return shown.length === refs.length ? shown.join(", ") : `${shown.join(", ")}, … (+${refs.length - shown.length} more)`
}

/** 单层（单树）统计块——§2.3 模板逐行 */
function layerBlock(stats: PlanPatternStats): string[] {
  const out: string[] = []
  const { crossScopeDup, cloneFamilies, idRedundancy, trivialDiceGate, reason } = stats

  // P1
  out.push(`- Cross-scope duplicates: ${crossScopeDup.groups} groups, ${crossScopeDup.extraInstances} extra rule instances (delete the copies, keep ONE scope):`)
  const hoist = crossScopeDup.hoistCandidates
  for (const refs of hoist.slice(0, MAX_DUP_EXAMPLES)) {
    out.push(`  - ${refs.join(" = ")} (identical when+then; hoist to ONE global rule, or keep only the phase where its conditions differ)`)
  }
  if (hoist.length > MAX_DUP_EXAMPLES) {
    out.push(`  - …${hoist.length - MAX_DUP_EXAMPLES} more hoistable groups omitted by the line limit`)
  }

  // P1b（同 then、when 互为真子集的跨 scope 对；零对时不显示该行，同其他行的条件渲染）
  if (stats.subsetPairs.count > 0) {
    const example = stats.subsetPairs.top[0]
    const exampleText = example === undefined ? "" : ` (e.g. ${example.subsetRef} ⊆ ${example.supersetRef})`
    out.push(`- Same-then subset pairs across scopes: ${stats.subsetPairs.count} pairs${exampleText} — one when is a strict subset of the other with an identical then, so the pair duplicates one behaviour and differs only by the extra conditions; merge into ONE rule or differentiate the narrower conditions (check first-match order before merging)`)
  }

  // P2
  const largest = cloneFamilies.top[0]
  if (largest === undefined) {
    out.push("- Clone families (same rule modulo character/card id): none")
  } else {
    out.push(
      `- Clone families (same rule modulo character/card id): ${cloneFamilies.count} families covering ${cloneFamilies.coveredRules} of ${stats.totalRules} rules; largest family (${largest.size} members): ${inlineRefs(largest.ruleRefs, MAX_FAMILY_REFS)} — consider ONE generalized rule (drop the defId condition / use card_tag / skill_type) instead of N unrolled copies`,
    )
  }

  // P3
  out.push(
    `- Id redundancy (zero-risk deletions): ${idRedundancy.skillDefId} rules carry self.active.defId == X while then.skill_def_id already pins skill X*; ${idRedundancy.hasCard} playCard rules repeat hand.hasCard.X == true for the same X as then.card_def_id (engine candidates are already filtered to payable/in-hand actions)`,
  )

  // P4
  // M11（2026-09-20 静态工具审计修复，文案级；判据不变）：旧文案断言"one implies the
  // other"，但 pattern-stats 的判据只是「顶层 ≥2 个 dice.* 原子条件」，不做蕴含判定
  // （两个互不蕴含的元素闸、元素闸+total 闸都会被计入）。改为中性提示：逐条确认作用
  // （技能费用闸 vs 换人预算闸——换人本身消耗 1 枚任意骰），只删确认冗余者。
  out.push(
    `- Trivial dice gates: ${trivialDiceGate.soleTotalGE1} rules gate on dice.total >= 1 as their only dice condition (zero selectivity — candidates are already validity-filtered); ${trivialDiceGate.doubleDice} rules carry two or more dice gates — review what each gate is for (the exact-cost form budgets the action, while a dice.total / dice.omni gate may be reserving dice for a switch, which costs 1 any die) and delete only the ones you can confirm are redundant`,
  )

  // P5（2026-09-13：空 {} 键 = 该键不存在；删空键后条目可能两键皆无 → 整条删）
  out.push(`- Mulligan boilerplate: ${stats.mulliganBoilerplate} entries carry an empty keep/toss {} counterpart (drop the empty key; if that leaves the entry with no keep/toss selector, drop the whole entry)`)

  // P6
  out.push(
    `- Reason volume: ${reason.totalChars} chars over ${stats.totalRules} rules (${reason.charsPerRule.toFixed(1)} chars/rule, ${(reason.shareOfPlanBytes * 100).toFixed(1)}% of plan bytes). Reasons must not grow across revisions.`,
  )
  return out
}

/**
 * `# Repetition stats` 段（首轮 user 消息，紧跟 `# Card-face checks`）。
 * layers 顺序 = 注入顺序（portfolio：先 general 后各 single）。
 */
export function formatRepetitionSection(layers: readonly RepetitionLayer[], opts: RepetitionSectionOptions = {}): string {
  const multi = layers.length > 1
  const header = `# Repetition stats (pure mechanical structural counts over the base plan; ruleRefs use the same keys as trace/ruleVerdicts${multi ? "; one section per layer" : ""})`
  const body: string[] = []
  for (const layer of layers) {
    if (multi) body.push(`## Layer: ${layer.label ?? "(single tree)"} (${layer.stats.totalRules} rules)`, "")
    body.push(...layerBlock(layer.stats), "")
  }
  const hasRedundancy = layers.some((l) => l.stats.totalRules > 0 && (
    l.stats.crossScopeDup.groups > 0
    || l.stats.subsetPairs.count > 0
    || l.stats.cloneFamilies.count > 0
    || l.stats.idRedundancy.skillDefId > 0
    || l.stats.idRedundancy.hasCard > 0
    || l.stats.trivialDiceGate.soleTotalGE1 > 0
    || l.stats.trivialDiceGate.doubleDice > 0
    || l.stats.mulliganBoilerplate > 0
  ))
  const footer = hasRedundancy
    ? `Treat every line above as a compression issue to fix in this revision — deduplication is a first-class revision goal alongside win-rate fixes. For each group you merge, record ONE verdict with a falsifiableClaim testable by static replay (e.g. "the merged rule keeps the same hit profile as the family it replaces").`
    : `No mechanically-detected redundancy in the base plan — do not introduce cross-scope copies, unrolled clones, id-redundant conditions, zero-information dice gates or empty mulligan keys in this revision.`
  const patchNote = opts.patch === true
    ? [`In patch mode a duplicate group / clone family costs at most ONE add (the generalized rule) plus one remove per redundant ruleRef — deduplicate the whole family in a single command instead of spending one command per copy.`]
    : []
  return [header, "", ...body, ...patchNote, footer].join("\n")
}
