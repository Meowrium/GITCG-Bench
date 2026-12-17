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

/** reflect 统计与 ruleVerdicts 覆盖检查的纯函数。 */

export interface OfficialStatsGroup {
  games: number
  wins: number
  avgRounds: number
}

export interface OfficialDigestGroup {
  totalPoints: number
  declareEnds: number
}

export interface OfficialCombinedStats {
  games: number
  wins: number
  winRate: number
  avgRounds: number
  digestPoints: number
  declareEnds: number
  declareEndShare: number | null
}

/** 胜率与回合数按局数合并；declareEnd 与逐组读数使用同一批 full digest。 */
export function officialCombinedStats(
  groups: readonly OfficialStatsGroup[],
  digests: readonly OfficialDigestGroup[],
): OfficialCombinedStats {
  const games = groups.reduce((sum, group) => sum + group.games, 0)
  const wins = groups.reduce((sum, group) => sum + group.wins, 0)
  const rounds = groups.reduce((sum, group) => sum + group.avgRounds * group.games, 0)
  const digestPoints = digests.reduce((sum, digest) => sum + digest.totalPoints, 0)
  const declareEnds = digests.reduce((sum, digest) => sum + digest.declareEnds, 0)
  return {
    games,
    wins,
    winRate: games > 0 ? wins / games : 0,
    avgRounds: games > 0 ? rounds / games : 0,
    digestPoints,
    declareEnds,
    declareEndShare: digestPoints > 0 ? declareEnds / digestPoints : null,
  }
}

export function formatOfficialCombinedStats(stats: OfficialCombinedStats): string {
  const declareEnd = stats.declareEndShare === null
    ? "n/a (0 digest points)"
    : `${(stats.declareEndShare * 100).toFixed(1)}% (${stats.declareEnds}/${stats.digestPoints})`
  return [
    `Official combined statistics (directly quotable; do not recompute): win rate=${(stats.winRate * 100).toFixed(1)}% (${stats.wins}W/${stats.games} games)`,
    `game-count-weighted average rounds=${stats.avgRounds.toFixed(1)}`,
    `overall declareEnd decision share=${declareEnd} (summed from the same full digests as the per-group lines)`,
    "Use these official combined values as the historical reference for predictionPostmortem. revisedPredictions are forecasts after the revision, not historical observations; do not force them to equal these observations.",
  ].join("; ")
}

export interface RuleVerdictLike {
  ruleRef?: unknown
  verdict?: unknown
  justification?: unknown
}

export interface RuleVerdictCoverageInput {
  /** 初始计划的完整声明键域；只限定合法范围并计算 not-reviewed，不再全部要求 verdict */
  declaredRefs: ReadonlySet<string>
  /** 本轮实际 patch/换轴改动与全量稿中声明为非 keep 的改动键（含 add: 新键） */
  changedRefs: ReadonlySet<string>
  /** 三类零命中告警的并集 */
  zeroHitRefs: ReadonlySet<string>
  /** hit / thenMiss / budget / oracle 等证据实际涉及的规则键 */
  evidenceRefs: ReadonlySet<string>
}

export interface ScopedReviewCoverage {
  status: "scoped-complete" | "turn-cap-patch-salvage"
  scopeRuleRefs: string[]
  reviewedRuleRefs: string[]
  notReviewedRuleRefs: string[]
  note: string
}

/** V3 快环只把异常证据纳入 verdict 必填域；常规命中与良性落空不在此函数输入中。 */
export function v3EvidenceRuleRefsOf(input: {
  readonly constraintByRule?: unknown
  readonly perRuleThenMissDisabled?: unknown
  readonly thenMissBudget?: unknown
  readonly evalPerRule?: unknown
}): Set<string> {
  const refs = new Set<string>()
  for (const value of [input.constraintByRule, input.perRuleThenMissDisabled, input.thenMissBudget, input.evalPerRule]) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue
    for (const ref of Object.keys(value)) refs.add(ref)
  }
  return refs
}

function compactRefs(refs: readonly string[]): string {
  const shown = refs.slice(0, 12)
  return `${shown.join(", ")}${refs.length > shown.length ? `, … +${refs.length - shown.length} more` : ""}`
}

function validReview(verdict: RuleVerdictLike | undefined): boolean {
  return verdict !== undefined
    && (verdict.verdict === "keep" || verdict.verdict === "revise" || verdict.verdict === "remove")
    && typeof verdict.justification === "string"
    && verdict.justification.trim().length > 0
}

function latestVerdicts(verdicts: readonly RuleVerdictLike[] | undefined): Map<string, RuleVerdictLike> {
  const byRef = new Map<string, RuleVerdictLike>()
  for (const verdict of verdicts ?? []) {
    if (typeof verdict.ruleRef === "string" && verdict.ruleRef.length > 0) byRef.set(verdict.ruleRef, verdict)
  }
  return byRef
}

/** 范围 = 修改 + 证据 + 告警 + 模型显式复核；声明但未涉及的规则不进入必填域。 */
export function scopedReviewRefs(
  verdicts: readonly RuleVerdictLike[] | undefined,
  input: RuleVerdictCoverageInput,
): Set<string> {
  const required = new Set<string>()
  for (const ref of [...input.changedRefs, ...input.zeroHitRefs, ...input.evidenceRefs]) {
    if (input.declaredRefs.has(ref) || input.changedRefs.has(ref)) required.add(ref)
  }
  for (const verdict of verdicts ?? []) {
    if (typeof verdict.ruleRef !== "string" || verdict.ruleRef.length === 0) continue
    if (input.declaredRefs.has(verdict.ruleRef) || input.changedRefs.has(verdict.ruleRef)) required.add(verdict.ruleRef)
  }
  return required
}

interface CoverageProblems {
  /** 必填但完全没有 verdict 条目 */
  missing: string[]
  /** 有条目但 verdict 值不是 keep / revise / remove */
  invalidVerdict: string[]
  /** 有条目但 justification 为空 */
  missingJustification: string[]
  /** 本轮被改动却写了 keep */
  wrongChanged: string[]
}

/**
 * 必填域 + 逐项问题。消息渲染（`ruleVerdictCoverageIssues`）与"还欠哪些键"
 * （`pendingScopedReviewRefs`）共用这一处判据，避免两份实现漂移。
 */
function coverageProblemsOf(
  verdicts: readonly RuleVerdictLike[] | undefined,
  input: RuleVerdictCoverageInput,
): { required: string[]; problems: CoverageProblems } {
  const required = [...scopedReviewRefs(verdicts, input)].sort()
  const byRef = latestVerdicts(verdicts)
  const problems: CoverageProblems = { missing: [], invalidVerdict: [], missingJustification: [], wrongChanged: [] }
  for (const ref of required) {
    const selected = byRef.get(ref)
    if (selected === undefined) {
      problems.missing.push(ref)
      continue
    }
    if (selected.verdict !== "keep" && selected.verdict !== "revise" && selected.verdict !== "remove") {
      problems.invalidVerdict.push(ref)
    }
    if (typeof selected.justification !== "string" || selected.justification.trim().length === 0) {
      problems.missingJustification.push(ref)
    }
    if (input.changedRefs.has(ref) && selected.verdict === "keep") problems.wrongChanged.push(ref)
  }
  return { required, problems }
}

/**
 * 必填域里**仍缺合法判定**的键（缺条目 / 判定非法 / 缺理由 / 改动却写 keep）。
 *
 * 用途：patch 合并后把"收尾 final 还欠哪些 scoped verdict"提前回注给模型，
 * 而不是等最后一轮 final 被拒时才发现（那时已无轮次可修）。与
 * `ruleVerdictCoverageIssues` 同判据 ⇒ 这里为空等价于收尾闸不会报覆盖问题。
 */
export function pendingScopedReviewRefs(
  verdicts: readonly RuleVerdictLike[] | undefined,
  input: RuleVerdictCoverageInput,
): string[] {
  const { problems } = coverageProblemsOf(verdicts, input)
  return [...new Set([
    ...problems.missing,
    ...problems.invalidVerdict,
    ...problems.missingJustification,
    ...problems.wrongChanged,
  ])].sort()
}

/** 欠账行最多逐条列出的键数；超过部分只给条数，权威清单指向证据段的 rule: 列表。 */
export const SCOPED_VERDICT_DEBT_SHOWN = 12

/**
 * 欠账回注文案（纯函数，供 patch 与 switch_route 反馈共用）。
 *
 * 文案约束（审查 F1）：被截断的键同样是必填键，绝不能写成"未列出的不必判定"。因此
 * 截断时只声明"以上只是前 12 条"，并把权威清单指向首轮用户消息的
 * `# Route audit evidence` 段（那里按本轮证据逐条打印 rule: 键）；not-reviewed 只用于
 * "既不在该清单、也不在本轮改动与零命中告警里"的规则。
 *
 * @param pending `pendingScopedReviewRefs` 的输出（已按字典序排序）
 * @returns 空数组 ⇒ null（表示当前没有欠账，调用方据此不追加任何文本）
 */
export function formatScopedVerdictDebtNote(pending: readonly string[]): string | null {
  if (pending.length === 0) return null
  const shown = pending.slice(0, SCOPED_VERDICT_DEBT_SHOWN)
  const rest = pending.length - shown.length
  const listPart = `scoped verdict debt: ${pending.length} required ruleRef(s) still have no valid verdict — ${shown.join(", ")}${rest > 0 ? `, … +${rest} more` : ""}. `
  const scopePart = rest > 0
    ? `All ${pending.length} are required, including the ${rest} omitted above: this line prints only the first ${SCOPED_VERDICT_DEBT_SHOWN}, and the authoritative full list is the rule: list under # Route audit evidence. `
    : "All of them are required. "
  return listPart + scopePart
    + "The closing final must carry keep|revise|remove + a non-empty justification for every one of them; "
    + "rules that appear in neither that list nor this round's changes and zero-hit warnings are not-reviewed and need no entry. "
    + "Pay this down while turns remain: a coverage rejection on the last turn ends the run as a turn-cap salvage."
}

/**
 * 必填键的**来源**（为什么这条键是必填的）——与 `RuleVerdictCoverageInput` 的四个输入集合
 * 一一对应，不推断语义：
 * - `changed`：本轮 patch / 换轴 / 全量稿声明为非 keep 的改动键（**含已删除规则**）；
 * - `zero-hit`：三类零命中告警的并集；
 * - `evidence`：hit / thenMiss / budget / oracle 等证据实际涉及的键；
 * - `explicitly-reviewed`：模型自己某条判定把它拖进范围（不属上面三类）。
 */
export type ScopedVerdictDebtSource = "changed" | "zero-hit" | "evidence" | "explicitly-reviewed"

/** 该键**仍缺什么**（与 `ruleVerdictCoverageIssues` 的四个问题桶同源）。 */
export type ScopedVerdictDebtProblem = "no-verdict" | "invalid-verdict" | "missing-justification" | "changed-kept"

/** 一条欠账：键 + 必填来源 + 仍缺什么（排序口径 = `required` 的字典序） */
export interface ScopedVerdictDebtEntry {
  ref: string
  sources: ScopedVerdictDebtSource[]
  problems: ScopedVerdictDebtProblem[]
}

/**
 * `pendingScopedReviewRefs` 的**带来源版本**（同一判据 `coverageProblemsOf`、同一必填域）。
 *
 * 用途（2026-11-11 t2）：treatment 臂的 `# Route audit evidence` 段并不存在（route-audit off），
 * 因此不能像 route-audit 的文案那样「只列前 12 条 + 指向证据段」；这条通道要**逐条**给出
 * 全部必填键与它们的来源，模型才知道每一条是为什么必填、还缺哪种判定。
 *
 * 与 `pendingScopedReviewRefs` 的等价性由单测钉住（ref 序列逐项相等），避免两条通道漂移。
 */
export function pendingScopedReviewEntries(
  verdicts: readonly RuleVerdictLike[] | undefined,
  input: RuleVerdictCoverageInput,
): ScopedVerdictDebtEntry[] {
  const { required, problems } = coverageProblemsOf(verdicts, input)
  const missing = new Set(problems.missing)
  const invalidVerdict = new Set(problems.invalidVerdict)
  const missingJustification = new Set(problems.missingJustification)
  const wrongChanged = new Set(problems.wrongChanged)
  const entries: ScopedVerdictDebtEntry[] = []
  for (const ref of required) {
    const refProblems: ScopedVerdictDebtProblem[] = []
    if (missing.has(ref)) refProblems.push("no-verdict")
    if (invalidVerdict.has(ref)) refProblems.push("invalid-verdict")
    if (missingJustification.has(ref)) refProblems.push("missing-justification")
    if (wrongChanged.has(ref)) refProblems.push("changed-kept")
    if (refProblems.length === 0) continue
    const sources: ScopedVerdictDebtSource[] = []
    if (input.changedRefs.has(ref)) sources.push("changed")
    if (input.zeroHitRefs.has(ref)) sources.push("zero-hit")
    if (input.evidenceRefs.has(ref)) sources.push("evidence")
    // 四类都不命中却进了必填域 ⇒ 只可能是模型自己某条判定把它拖进来的（scopedReviewRefs 第二段）
    if (sources.length === 0) sources.push("explicitly-reviewed")
    entries.push({ ref, sources, problems: refProblems })
  }
  return entries
}

/** 来源的分组顺序与文案（同一条键有多个来源时按这个顺序取**第一个**作为分组） */
const SCOPED_VERDICT_DEBT_SOURCE_ORDER: readonly ScopedVerdictDebtSource[] = ["changed", "zero-hit", "evidence", "explicitly-reviewed"]
const SCOPED_VERDICT_DEBT_SOURCE_LABEL: Record<ScopedVerdictDebtSource, string> = {
  changed: "changed this round (needs revise|remove — keep is rejected, deleted rules included)",
  "zero-hit": "zero-hit warning",
  evidence: "evidence-involved",
  "explicitly-reviewed": "explicitly reviewed by you",
}
const SCOPED_VERDICT_DEBT_PROBLEM_LABEL: Record<ScopedVerdictDebtProblem, string> = {
  "no-verdict": "no keep|revise|remove entry yet",
  "invalid-verdict": "verdict is not keep|revise|remove",
  "missing-justification": "justification is empty",
  "changed-kept": "written as keep although the rule changed",
}

/** `formatScopedVerdictDebtEntries` 的可选项 */
export interface ScopedVerdictDebtRenderOptions {
  /**
   * 本轮改动的键（含已删除）。给定时额外点名「判定目前只来自你自己的 patch 命令、**不得**在
   * final 里降级成 keep」的键——真实现场（ds-d4）正是模型把 patch 的 revise 在 final 里写成
   * keep 而被覆盖闸打回。
   */
  changedRefs?: readonly string[]
}

/**
 * 欠账文案的 **treatment 渲染**（`--decision-value-adoption on`；2026-11-11 t2）。
 *
 * 与 `formatScopedVerdictDebtNote` 的差别（后者继续服务 route-audit 臂，逐字节不变）：
 * - **逐条列出全部必填键**（不截断 12 条），并按来源分组——treatment 里没有
 *   `# Route audit evidence` 段可指，截断即等于让模型看不到剩余键；
 * - 每条给出「仍缺什么」（缺条目 / verdict 非法 / 缺理由 / 改动却写 keep）；
 * - 点明已由 patch 判定覆盖的改动键**不得在 final 降级为 keep**；
 * - 保留两句纪律：未涉及规则保持 not-reviewed、不合成 keep；这是同一份收尾覆盖检查的提前
 *   读数，**不放宽**它。
 *
 * @returns 空数组 ⇒ null（调用方据此不追加任何文本 ⇒ 反馈逐字节不变）
 */
export function formatScopedVerdictDebtEntries(
  entries: readonly ScopedVerdictDebtEntry[],
  opts?: ScopedVerdictDebtRenderOptions,
): string | null {
  if (entries.length === 0) return null
  const bySource = new Map<ScopedVerdictDebtSource, string[]>()
  for (const entry of entries) {
    const primary = SCOPED_VERDICT_DEBT_SOURCE_ORDER.find((source) => entry.sources.includes(source)) ?? "explicitly-reviewed"
    const bucket = bySource.get(primary) ?? []
    bucket.push(entry.ref)
    bySource.set(primary, bucket)
  }
  const grouped = SCOPED_VERDICT_DEBT_SOURCE_ORDER
    .filter((source) => bySource.has(source))
    .map((source) => `${SCOPED_VERDICT_DEBT_SOURCE_LABEL[source]}: ${(bySource.get(source) ?? []).join(", ")}`)
    .join("; ")
  const problemNotes = entries
    .filter((entry) => entry.problems.some((problem) => problem !== "no-verdict"))
    .map((entry) => `${entry.ref} (${entry.problems.filter((problem) => problem !== "no-verdict").map((problem) => SCOPED_VERDICT_DEBT_PROBLEM_LABEL[problem]).join("; ")})`)
  const coveredChanged = [...new Set(opts?.changedRefs ?? [])]
    .filter((ref) => !entries.some((entry) => entry.ref === ref))
    .sort()
  const parts = [
    `scoped verdict debt: ${entries.length} required ruleRef(s) still have no valid verdict — ${grouped}.`,
    "Every one of them is listed above and every one is required (a key with several sources appears under the first of changed > zero-hit > evidence > explicitly-reviewed).",
    "The closing final must carry keep|revise|remove + a non-empty justification for each of them; a rule changed this round — including one you already deleted — needs revise|remove, and keep on it is rejected.",
  ]
  if (problemNotes.length > 0) parts.push(`Problems beyond a missing entry: ${problemNotes.join(", ")}.`)
  if (coveredChanged.length > 0) {
    parts.push(`Rules changed this round that already carry a valid verdict (do not downgrade any of them to keep in the final — a changed rule needs revise|remove, and keep is rejected): ${coveredChanged.join(", ")}.`)
  }
  parts.push("Every other declared rule stays not-reviewed and needs no entry — never fabricate a bulk keep list. This is the same coverage check the closing final runs, shown early: it does not relax it, and failing it on the last turn ends the run as a turn-cap salvage.")
  return parts.join(" ")
}

/** 覆盖检查只产生普通 validation issue，不参与协议错误计数。 */
export function ruleVerdictCoverageIssues(
  verdicts: readonly RuleVerdictLike[] | undefined,
  input: RuleVerdictCoverageInput,
): string[] {
  const { problems } = coverageProblemsOf(verdicts, input)
  const { missing, invalidVerdict, missingJustification, wrongChanged } = problems
  const issues: string[] = []
  if (missing.length > 0) issues.push("scoped ruleVerdicts coverage is missing " + missing.length + " required ruleRef(s): " + compactRefs(missing))
  if (wrongChanged.length > 0) issues.push("rules changed this round must have revise/remove rather than keep: " + compactRefs(wrongChanged))
  if (invalidVerdict.length > 0) issues.push("ruleVerdicts entries need verdict=keep|revise|remove: " + compactRefs(invalidVerdict))
  if (missingJustification.length > 0) issues.push("ruleVerdicts entries need a non-empty justification: " + compactRefs(missingJustification))
  return issues
}

/** 由实际 verdict 生成审计账；未涉及项只记 not-reviewed，不合成 keep。 */
export function scopedReviewCoverage(
  verdicts: readonly RuleVerdictLike[] | undefined,
  input: RuleVerdictCoverageInput,
  status: ScopedReviewCoverage["status"],
): ScopedReviewCoverage {
  const byRef = latestVerdicts(verdicts)
  const reviewed = new Set([...byRef].filter(([, verdict]) => validReview(verdict)).map(([ref]) => ref))
  return {
    status,
    scopeRuleRefs: [...scopedReviewRefs(verdicts, input)].sort(),
    reviewedRuleRefs: [...reviewed].filter((ref) => input.declaredRefs.has(ref) || input.changedRefs.has(ref)).sort(),
    notReviewedRuleRefs: [...input.declaredRefs].filter((ref) => !reviewed.has(ref)).sort(),
    note: status === "scoped-complete"
      ? "Scoped review complete for changed, evidence-involved, warning and explicitly reviewed rules. All other declared rules are not-reviewed, not implicit keep."
      : "Degraded turn-cap salvage: only valid verdicts actually present are recorded as reviewed; uncovered scope and all other declared rules remain not-reviewed.",
  }
}
