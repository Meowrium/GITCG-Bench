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
 * skillboost-iterate — SkillBoost 式（arXiv 2607.26643）双臂（ctrl vs skillboost）
 * 代际自进化实验编排，挂在既有 plan-oneshot 管线上（plan:author / plan:batch /
 * plan:reflect / plan:arena 四个 CLI 全部以子进程调用，不改 src/ 任何东西）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/skillboost-iterate.ts --config <config.json> --out <dir> \
 *     [--dry-run] [--only-stage author|arena0|round<N>]
 *
 * ── 实验设计 ────────────────────────────────────────────────────────────
 * - 单元 = (model × deck)；两臂共享同一批 r0 起草树（plans/r0/<model>.<deck>.json）。
 * - ctrl 臂：每轮一次无 note 的 plan:reflect（--patch --turns 4 harness）→ 直接参赛。
 * - skillboost 臂：每轮 × 3 策略（conservative / balanced / prior-extended，经
 *   --note-file 注入策略注记）各反出一个候选树 → 每个候选与亲本跑双向配对批
 *   （cand-side0 + parent-side0，同 seedBase，alternateFirstPlayer）→ 配对记分
 *   score = (candWins + 0.5·draws) / totalGames → **验证接受闸**：score > 0.5 严格
 *   才采纳候选，否则保留亲本（SkillBoost verified acceptance）。
 * - GATE-V2（本实验新增）：采纳/保留判定不变（仍要求 max score > 0.5），但「采纳哪个
 *   候选」在领先 ≤ selectNoiseMargin（缺省 1/16 = 1 局/16）的噪声区内改按质量信号决胜
 *   （主键 harness issue 密度 → 次键树静态罚分；质量并列才回落到数组序），逐候选质量
 *   明细与 tieBrokenBy 落 selection.json 增量键。qualityTieBreak=false 恢复旧 argmax。
 * - 每代一次 plan:arena（g0 = r0 九树；gN = ctrl-rN 九树 + sb-rN 九树共 18 树），
 *   跨卡组池恒带 --allow-opponent-mismatch（与 plan-iterate cross-pool 同口径）。
 *
 * ── 工程口径（与 plan-iterate 一致）──────────────────────────────────────
 * - 幂等续跑：state.json 记 done 键 + 产物存在性检查（planId / arena-report.json /
 *   summary.json / selection.json），中途重跑安全；
 * - 失败隔离：单元失败记 failures[]（key/stage/错误尾）继续跑，末尾写 summary 并 exit 1；
 * - 版本钉扎 fail-fast：每个参赛计划的 context.gameVersion 必须等于 config.gameVersion；
 * - 凭据只进子进程 env（injectedEnvOf），任何文件/日志不落 key 值；
 * - 并发池：reflect（LLM）= reflectConcurrency，battle（引擎）= battleConcurrency。
 *
 * 产物布局（--out 下）见各 stage 注释；configs/ 落每一次 batch/arena 的调用参数
 * （复现用），notes/ 落三份策略注记的拷贝（溯源用）。
 */

import { existsSync, readdirSync } from "node:fs"
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Version } from "@gi-tcg/core"
import { parseGameVersion } from "../../src/runtime/plan-oneshot/version.js"
import { loadDotEnvFallback } from "../../src/runtime/plan-oneshot/cli/llm.js"
import { deriveSeed, injectedEnvOf, type TournamentModel } from "./tournament-config.js"
import { createSerializedSaver, runPool, spawnPnpmAsync } from "./async-pool.js"
import { arenaArgsOf } from "./plan-iterate.js"

// ── 常量 ─────────────────────────────────────────────────────────────────

/** skillboost 臂的策略注记集合（文件名 = strategyNotesDir/<strategy>.md） */
export const STRATEGIES = ["conservative", "balanced", "prior-extended"] as const
export type Strategy = (typeof STRATEGIES)[number]

/** reflect 单次子进程超时（harness 4 轮长推理实测余量；同 plan-iterate） */
const REFLECT_TIMEOUT_MS = 4 * 60 * 60 * 1000
const BATCH_TIMEOUT_MS = 2 * 60 * 60 * 1000
/** arena 子进程超时（固定 6h；18 树池的配对批数由引擎内并发摊薄） */
const ARENA_TIMEOUT_MS = 6 * 60 * 60 * 1000
const REFLECT_ATTEMPTS = 3

// ── 命名 / done 键 / seed 派生（纯；单测钉住）─────────────────────────────

/** r0（arena g0）候选标签：`<model>-<deck>` */
export function unitLabelOf(model: string, deck: string): string {
  return `${model}-${deck}`
}

/** 代际 arena 候选标签：`ctrl-<model>-<deck>` / `sb-<model>-<deck>` */
export function armLabelOf(arm: "ctrl" | "sb", model: string, deck: string): string {
  return `${arm}-${model}-${deck}`
}

export function authorKeyOf(model: string, deck: string): string {
  return `author|${model}|${deck}`
}

export function arenaKeyOf(generation: string): string {
  return `arena|${generation}`
}

export function reflectCtrlKeyOf(model: string, deck: string, round: number): string {
  return `reflect|ctrl|${model}|${deck}|${round}`
}

export function reflectSbKeyOf(strategy: string, model: string, deck: string, round: number): string {
  return `reflect|sb|${strategy}|${model}|${deck}|${round}`
}

export function selectKeyOf(model: string, deck: string, round: number): string {
  return `select|${model}|${deck}|${round}`
}

/** select 阶段逐批 done 键（side = cand-side0 | parent-side0） */
export function selectBatchKeyOf(model: string, deck: string, round: number, strategy: string, side: string): string {
  return `selbatch|${model}|${deck}|${round}|${strategy}|${side}`
}

export function authorSeedOf(seedBase: number, model: string, deck: string): number {
  return deriveSeed(seedBase, ["author", model, deck])
}

export function arenaSeedOf(seedBase: number, generation: string): number {
  return deriveSeed(seedBase, ["arena", generation])
}

export function reflectCtrlSeedOf(seedBase: number, model: string, deck: string, round: number): number {
  return deriveSeed(seedBase, ["reflect", "ctrl", model, deck, round])
}

export function reflectSbSeedOf(seedBase: number, strategy: string, model: string, deck: string, round: number): number {
  return deriveSeed(seedBase, ["reflect", "sb", strategy, model, deck, round])
}

export function selectSeedOf(seedBase: number, model: string, deck: string, round: number, strategy: string): number {
  return deriveSeed(seedBase, ["sel", model, deck, round, strategy])
}

// ── 证据目录选择（纯；hasSummary 注入 ⇒ 零 fs 可测）───────────────────────

export interface EvidenceSelection {
  kept: string[]
  dropped: string[]
}

/**
 * 证据目录选择（纯）：`<runsRoot>/<label>.vs.*` → 只留含 summary.json 的目录
 * （hasSummary 判定注入）→ preferred（目录名，按给定顺序，仅留存在的）优先、其余字典序
 * → 截断到 maxDirs（context 防爆；正斜杠口径同 arena config）。
 * preferred 的用途：双臂实验中保证「跨臂直接对位」（ctrl-X.vs.sb-X / sb-X.vs.ctrl-X）
 * 恒在证据内——纯字典序下 ctrl-* 恒排在 sb-* 前，ctrl 臂会系统性丢失跨臂证据（采样偏倚）。
 */
export function selectReadyEvidenceDirs(input: {
  runsRoot: string
  names: readonly string[]
  label: string
  hasSummary: (dir: string) => boolean
  maxDirs: number
  /** 优先保留的目录名（不带路径；按给定顺序；不存在/无 summary 的自动跳过） */
  preferred?: readonly string[]
}): EvidenceSelection {
  const root = input.runsRoot.replace(/\\/g, "/").replace(/\/+$/, "")
  const prefix = `${input.label}.vs.`
  const ready = input.names
    .filter((n) => n.startsWith(prefix) && n.length > prefix.length)
    .map((n) => `${root}/${n}`)
    .filter((p) => input.hasSummary(p))
    .sort()
  const preferredSet = new Set((input.preferred ?? []).map((n) => `${root}/${n}`))
  const preferredKept = ready.filter((p) => preferredSet.has(p))
  const rest = ready.filter((p) => !preferredSet.has(p))
  const ordered = [...preferredKept, ...rest]
  if (!Number.isInteger(input.maxDirs) || input.maxDirs < 1) return { kept: ordered, dropped: [] }
  return { kept: ordered.slice(0, input.maxDirs), dropped: ordered.slice(input.maxDirs) }
}

// ── 配对记分与采纳闸（纯；单测钉住）───────────────────────────────────────

/** batch summary.json 的最小读取面（顶层 wins/losses/draws/games 缺失时回落 perGame 推导） */
export interface BatchSummaryLite {
  wins?: number
  losses?: number
  draws?: number
  games?: number
  perGame?: ReadonlyArray<{ planSide: 0 | 1; winner: 0 | 1 | null }>
}

function sideWinsOf(s: BatchSummaryLite): number {
  if (typeof s.wins === "number") return s.wins
  return (s.perGame ?? []).filter((g) => g.winner !== null && g.winner === g.planSide).length
}

function sideDrawsOf(s: BatchSummaryLite): number {
  if (typeof s.draws === "number") return s.draws
  return (s.perGame ?? []).filter((g) => g.winner === null).length
}

function sideGamesOf(s: BatchSummaryLite): number {
  if (typeof s.games === "number") return s.games
  return (s.perGame ?? []).length
}

export interface PairedScore {
  /** (candWins + 0.5·draws) / totalGames（两个方向合并） */
  score: number
  wins: number
  draws: number
  games: number
}

/**
 * 候选 vs 亲本的配对记分（纯）：candWins = cand-side0 批的 wins + parent-side0 批里
 * 亲本的 losses（= 候选在反向批的胜场）；draws 两侧相加；games 两侧相加。
 * 顶层字段缺失时从 perGame 推导；总局数 < 1 返回 null（不可记分）。
 */
export function pairedScoreOf(candSide0: BatchSummaryLite, parentSide0: BatchSummaryLite): PairedScore | null {
  const parentLosses = sideGamesOf(parentSide0) - sideWinsOf(parentSide0) - sideDrawsOf(parentSide0)
  const wins = sideWinsOf(candSide0) + parentLosses
  const draws = sideDrawsOf(candSide0) + sideDrawsOf(parentSide0)
  const games = sideGamesOf(candSide0) + sideGamesOf(parentSide0)
  if (games < 1) return null
  return { score: (wins + 0.5 * draws) / games, wins, draws, games }
}

export interface ScoredCandidate {
  strategy: string
  /** null = 候选缺失/批失败（不参与 argmax）；no-op 候选按 0.5 记分（不跑批） */
  score: number | null
  noOp: boolean
}

export type AdoptionDecision =
  | { kind: "candidate"; strategy: string; score: number }
  | { kind: "parent" }

// ── GATE-V2 质量信号（纯；单测钉住）──────────────────────────────────────

/** 噪声边际缺省值 = 1/16：「16 局里领先不超过 1 局」一律视为噪声区 */
export const DEFAULT_SELECT_NOISE_MARGIN = 1 / 16

/** 浮点比较容差（记分是 k/16 的精确二进制小数，留余量防实现漂移） */
const SCORE_EPS = 1e-9

/** harness 旁档（`<planFile>.harness.json`）的质量读取面（全部为增量可选键） */
export interface HarnessQualityLite {
  /** LLM 调用轮数（issue 密度的分母；缺失/非正 ⇒ 密度不可算） */
  turns?: number
  /** 逐类 issue 计数（求和 = 总 issue 数） */
  issueHistogram?: Record<string, number>
}

/** harness 机械 issue 密度 = Σ issueHistogram / turns */
export interface IssueDensity {
  issues: number
  turns: number
  density: number
}

/** 树静态质量罚分 = 逐字重复 then 数 + 空 when（恒真闸）数 */
export interface StaticPenalty {
  ruleCount: number
  duplicateThen: number
  emptyWhen: number
  penalty: number
}

/**
 * 主键质量信号：harness 机械 issue 密度 = Σ issueHistogram / turns（越低越好）。
 * 无旁档 / turns 非正 / issueHistogram 非对象 ⇒ null——**按缺失处理，绝不按 0
 * （= 最优）处理**，否则「没跑出旁档」的候选会白拿质量第一。
 */
export function issueDensityOf(harness: unknown): IssueDensity | null {
  if (typeof harness !== "object" || harness === null) return null
  const h = harness as HarnessQualityLite
  const turns = typeof h.turns === "number" && Number.isInteger(h.turns) && h.turns >= 1 ? h.turns : null
  if (turns === null) return null
  const hist = h.issueHistogram
  if (typeof hist !== "object" || hist === null || Array.isArray(hist)) return null
  let issues = 0
  for (const v of Object.values(hist)) if (typeof v === "number" && Number.isFinite(v)) issues += v
  return { issues, turns, density: issues / turns }
}

/** 树内全部规则 = 顶层 rules + phases[].rules（其余位置不计；树结构不可读 ⇒ null） */
function rulesOf(tree: unknown): unknown[] | null {
  if (typeof tree !== "object" || tree === null) return null
  const t = tree as { rules?: unknown; phases?: unknown }
  const top = Array.isArray(t.rules) ? (t.rules as unknown[]) : null
  const phases = Array.isArray(t.phases) ? (t.phases as unknown[]) : null
  if (top === null && phases === null) return null
  const out: unknown[] = top === null ? [] : [...top]
  for (const p of phases ?? []) {
    const pr = typeof p === "object" && p !== null && Array.isArray((p as { rules?: unknown }).rules)
      ? ((p as { rules: unknown[] }).rules)
      : []
    out.push(...pr)
  }
  return out
}

/**
 * 次键质量信号：静态树质量 = 逐字重复 then 数 + 空 when（恒真闸）数（越低越好）。
 * 树不可读（非对象 / rules 与 phases 都缺）⇒ null（按缺失处理）。
 */
export function staticPenaltyOf(tree: unknown): StaticPenalty | null {
  const rules = rulesOf(tree)
  if (rules === null) return null
  const thenKeys = new Set<string>()
  let emptyWhen = 0
  for (const r of rules) {
    if (typeof r !== "object" || r === null) continue
    const rule = r as { when?: unknown; then?: unknown }
    const when = rule.when
    if (when === undefined || when === null || (Array.isArray(when) && when.length === 0)) emptyWhen += 1
    thenKeys.add(JSON.stringify(rule.then ?? null))
  }
  const duplicateThen = rules.length - thenKeys.size
  return { ruleCount: rules.length, duplicateThen, emptyWhen, penalty: duplicateThen + emptyWhen }
}

/** 单候选质量信号（主键 + 次键 + 落档明细；null = 该腿缺失） */
export interface QualitySignal {
  /** 主键：issue 密度（越低越好）；null = 无 harness 旁档 */
  issueDensity: number | null
  /** 次键：duplicateThen + emptyWhen（越低越好）；null = 树不可读 */
  staticPenalty: number | null
  issues: number | null
  turns: number | null
  duplicateThen: number | null
  emptyWhen: number | null
  ruleCount: number | null
}

/** 全缺失质量信号（候选缺失 / 无旁档时的占位；不参与质量决胜） */
export const MISSING_QUALITY: QualitySignal = {
  issueDensity: null,
  staticPenalty: null,
  issues: null,
  turns: null,
  duplicateThen: null,
  emptyWhen: null,
  ruleCount: null,
}

/** 质量信号合并（selection.json 逐候选落档；harness / tree 缺失 ⇒ 对应腿 null） */
export function qualitySignalOf(input: { harness?: unknown; tree?: unknown }): QualitySignal {
  const d = issueDensityOf(input.harness)
  const s = staticPenaltyOf(input.tree)
  return {
    issueDensity: d === null ? null : d.density,
    staticPenalty: s === null ? null : s.penalty,
    issues: d === null ? null : d.issues,
    turns: d === null ? null : d.turns,
    duplicateThen: s === null ? null : s.duplicateThen,
    emptyWhen: s === null ? null : s.emptyWhen,
    ruleCount: s === null ? null : s.ruleCount,
  }
}

/**
 * 质量比较（纯，传递）：主键 issueDensity → 次键 staticPenalty，越低越好；
 * 单腿缺失 = 该腿最差（缺失 ≠ 最优）；两腿皆无法区分 ⇒ 0。
 */
export function compareQuality(a: QualitySignal, b: QualitySignal): -1 | 0 | 1 {
  const legs: Array<[number | null, number | null]> = [
    [a.issueDensity, b.issueDensity],
    [a.staticPenalty, b.staticPenalty],
  ]
  for (const [av, bv] of legs) {
    if (av === null && bv === null) continue
    if (av === null) return 1
    if (bv === null) return -1
    if (av < bv - SCORE_EPS) return -1
    if (bv < av - SCORE_EPS) return 1
  }
  return 0
}

/** 决胜依据：score = 分数领先超噪声区；quality = 噪声区内质量决胜；order = 数组序 */
export type TieBrokenBy = "score" | "quality" | "order"

export interface SelectionCandidate extends ScoredCandidate {
  /** 质量信号（缺省 = 全缺失腿）；仅 qualityTieBreak=true 时参与决胜 */
  quality?: QualitySignal
}

export type SelectionDecision =
  | { kind: "candidate"; strategy: string; score: number; tieBrokenBy: TieBrokenBy; contenders: readonly string[] }
  | { kind: "parent"; tieBrokenBy: TieBrokenBy; contenders: readonly string[] }

export interface SelectionOptions {
  /** 噪声边际（缺省 DEFAULT_SELECT_NOISE_MARGIN；仅 qualityTieBreak=true 时生效） */
  noiseMargin?: number
  /** 质量决胜开关（缺省 true）；false ⇒ 旧行为（精确并列按数组序，不看质量） */
  qualityTieBreak?: boolean
}

/**
 * GATE-V2 采纳闸（纯）。两层语义：
 * ① 采纳/保留判定与旧闸**逐例一致**：仅当存在 score > 0.5（严格）的候选才可能采纳，
 *    否则保留亲本（no-op 候选记 0.5 ⇒ 永不通过）。
 * ② 采纳哪个候选改由「噪声区 + 质量」定：领先 > noiseMargin 的唯一最大者按 score 胜出；
 *    最大者与噪声区内其余**过闸**候选（同一批证据，16 局内不可分辨）改按质量决胜
 *    （主键 issue 密度 → 次键静态罚分）；质量仍并列 ⇒ 质量最优组内按数组序。
 * qualityTieBreak=false ⇒ 边际归零，等价于旧 argmax（并列按数组序）。
 */
export function decideSelection(candidates: readonly SelectionCandidate[], options: SelectionOptions = {}): SelectionDecision {
  const margin = options.noiseMargin ?? DEFAULT_SELECT_NOISE_MARGIN
  const useQuality = options.qualityTieBreak ?? true
  const eligible = candidates.filter((c): c is SelectionCandidate & { score: number } => c.score !== null && c.score > 0.5)
  if (eligible.length === 0) return { kind: "parent", tieBrokenBy: "score", contenders: [] }
  const maxScore = Math.max(...eligible.map((c) => c.score))
  const band = useQuality && margin > 0 ? margin : 0
  const contenders = eligible.filter((c) => maxScore - c.score <= band + SCORE_EPS)
  if (contenders.length === 1) {
    const pick = contenders[0]
    return { kind: "candidate", strategy: pick.strategy, score: pick.score, tieBrokenBy: "score", contenders: [pick.strategy] }
  }
  const names = contenders.map((c) => c.strategy)
  if (!useQuality) {
    const pick = contenders[0]
    return { kind: "candidate", strategy: pick.strategy, score: pick.score, tieBrokenBy: "order", contenders: names }
  }
  const q = (c: SelectionCandidate): QualitySignal => c.quality ?? MISSING_QUALITY
  let bestIdx = 0
  let unique = true
  for (let i = 1; i < contenders.length; i++) {
    const cmp = compareQuality(q(contenders[i]), q(contenders[bestIdx]))
    if (cmp < 0) {
      bestIdx = i
      unique = true
    } else if (cmp === 0) unique = false
  }
  if (unique) {
    const pick = contenders[bestIdx]
    return { kind: "candidate", strategy: pick.strategy, score: pick.score, tieBrokenBy: "quality", contenders: names }
  }
  // 质量仍并列 ⇒ 质量最优组内按数组序（显式记 order）
  const bestQ = q(contenders[bestIdx])
  const pick = contenders.find((c) => compareQuality(q(c), bestQ) === 0) ?? contenders[0]
  return { kind: "candidate", strategy: pick.strategy, score: pick.score, tieBrokenBy: "order", contenders: names }
}

/**
 * SkillBoost 验证接受闸（旧口径，纯）：score !== null 的候选里取 argmax（并列取列表
 * 先者 = STRATEGIES 序，确定性），仅当 score > 0.5 **严格**成立才采纳候选，否则保留
 * 亲本。等价于 decideSelection(..., { qualityTieBreak: false })，保留为旧行为基线。
 */
export function decideAdoption(candidates: readonly ScoredCandidate[]): AdoptionDecision {
  const d = decideSelection(candidates, { qualityTieBreak: false })
  return d.kind === "candidate"
    ? { kind: "candidate", strategy: d.strategy, score: d.score }
    : { kind: "parent" }
}

// ── config ───────────────────────────────────────────────────────────────

interface DeckSpec {
  label: string
  code: string
}

interface SkillBoostConfig {
  models: TournamentModel[]
  gameVersion: Version
  decks: DeckSpec[]
  rounds: number
  seedBase: number
  arenaGames: number
  selectGames: number
  /** GATE-V2 噪声边际（领先 ≤ 该值视为噪声区 ⇒ 走质量决胜；缺省 1/16） */
  selectNoiseMargin: number
  /** GATE-V2 质量决胜开关（缺省 true；false = 旧行为：精确并列按数组序） */
  qualityTieBreak: boolean
  evidenceDirsPerTree: number
  reflectConcurrency: number
  battleConcurrency: number
  /** 策略注记目录（已解析成绝对路径） */
  strategyNotesDir: string
}

const NAME_PATTERN = /^[A-Za-z0-9._-]+$/

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** 解析 + fail-fast 校验（全部错误收集后一次性抛出；凭据存在性不在此校验——由调度点隔离记录） */
export function resolveSkillBoostConfig(raw: unknown, giRoot: string): SkillBoostConfig {
  const errors: string[] = []
  if (!isPlainObject(raw)) throw new Error("skillboost config 必须是 JSON 对象")
  const fail = (msg: string): void => {
    errors.push(msg)
  }

  // models：2-4；name 路径安全且唯一；baseUrl/model/apiKeyEnv 必填
  const models: TournamentModel[] = []
  if (!Array.isArray(raw.models) || raw.models.length < 2 || raw.models.length > 4) {
    fail(`models 必须 2-4 个（实为 ${Array.isArray(raw.models) ? raw.models.length : "非数组"}）`)
  } else {
    const names = new Set<string>()
    raw.models.forEach((m, i) => {
      if (!isPlainObject(m)) {
        fail(`models[${i}] 必须是对象`)
        return
      }
      const name = typeof m.name === "string" ? m.name : ""
      if (!NAME_PATTERN.test(name)) fail(`models[${i}].name 非法：${JSON.stringify(name)}（用作目录名，需匹配 ${NAME_PATTERN.source}）`)
      else if (names.has(name)) fail(`models[${i}].name 重复：${name}`)
      else names.add(name)
      const baseUrl = typeof m.baseUrl === "string" ? m.baseUrl : ""
      if (!/^https?:\/\//.test(baseUrl)) fail(`models[${i}].baseUrl 非法：${JSON.stringify(baseUrl)}`)
      const model = typeof m.model === "string" ? m.model : ""
      if (model === "") fail(`models[${i}].model 必填（API 侧模型名）`)
      const apiKeyEnv = typeof m.apiKeyEnv === "string" ? m.apiKeyEnv : ""
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) fail(`models[${i}].apiKeyEnv 非法：${JSON.stringify(apiKeyEnv)}`)
      const maxTokens = typeof m.maxTokens === "number" && Number.isInteger(m.maxTokens) && m.maxTokens >= 1 ? m.maxTokens : undefined
      const reflectMaxTokens = typeof m.reflectMaxTokens === "number" && Number.isInteger(m.reflectMaxTokens) && m.reflectMaxTokens >= 1
        ? m.reflectMaxTokens : undefined
      models.push({
        name, baseUrl, model, apiKeyEnv,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(reflectMaxTokens !== undefined ? { reflectMaxTokens } : {}),
      })
    })
  }

  // gameVersion：core VERSIONS 封闭校验
  let gameVersion: Version | undefined
  try {
    gameVersion = parseGameVersion(typeof raw.gameVersion === "string" ? raw.gameVersion : undefined)
  } catch (e) {
    fail(`gameVersion：${e instanceof Error ? e.message : String(e)}`)
  }
  if (gameVersion === undefined) fail("gameVersion 必填（如 v4.8.0）")

  // decks：2-4；label 路径安全且唯一；code 非空
  const decks: DeckSpec[] = []
  if (!Array.isArray(raw.decks) || raw.decks.length < 2 || raw.decks.length > 4) {
    fail(`decks 必须 2-4 个（实为 ${Array.isArray(raw.decks) ? raw.decks.length : "非数组"}）`)
  } else {
    const labels = new Set<string>()
    raw.decks.forEach((d, i) => {
      if (!isPlainObject(d)) {
        fail(`decks[${i}] 必须是对象`)
        return
      }
      const label = typeof d.label === "string" ? d.label : ""
      if (!NAME_PATTERN.test(label)) fail(`decks[${i}].label 非法：${JSON.stringify(label)}（用作目录名）`)
      else if (labels.has(label)) fail(`decks[${i}].label 重复：${label}`)
      else labels.add(label)
      const code = typeof d.code === "string" ? d.code : ""
      if (code === "") fail(`decks[${i}].code 必填（卡组分享码）`)
      decks.push({ label, code })
    })
  }

  const intField = (key: string, min: number): number => {
    const v = raw[key]
    if (!Number.isInteger(v) || (v as number) < min) {
      fail(`${key} 必须是 ≥${min} 的整数（实为 ${JSON.stringify(v)}）`)
      return min
    }
    return v as number
  }
  const rounds = intField("rounds", 1)
  const seedBase = intField("seedBase", 0)
  const arenaGames = intField("arenaGames", 1)
  const selectGames = intField("selectGames", 1)
  const evidenceDirsPerTree = intField("evidenceDirsPerTree", 1)
  // GATE-V2 旋钮（向后兼容：缺省 = 上述默认值，旧 config.json 逐字合法）
  let selectNoiseMargin = DEFAULT_SELECT_NOISE_MARGIN
  if (raw.selectNoiseMargin !== undefined) {
    const v = raw.selectNoiseMargin
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 0.5) {
      fail(`selectNoiseMargin 必须是 [0, 0.5] 内的有限数（实为 ${JSON.stringify(v)}）`)
    } else selectNoiseMargin = v
  }
  let qualityTieBreak = true
  if (raw.qualityTieBreak !== undefined) {
    const v = raw.qualityTieBreak
    if (typeof v !== "boolean") fail(`qualityTieBreak 必须是布尔（实为 ${JSON.stringify(v)}）`)
    else qualityTieBreak = v
  }

  const reflectConcurrency = Math.min(intField("reflectConcurrency", 1), 8)
  const battleConcurrency = Math.min(intField("battleConcurrency", 1), 8)

  const notesRaw = typeof raw.strategyNotesDir === "string" ? raw.strategyNotesDir : ""
  if (notesRaw === "") {
    fail("strategyNotesDir 必填（含 conservative.md / balanced.md / prior-extended.md 的目录）")
  }
  const strategyNotesDir = resolve(giRoot, notesRaw)
  if (notesRaw !== "") {
    for (const s of STRATEGIES) {
      if (!existsSync(join(strategyNotesDir, `${s}.md`))) fail(`strategyNotesDir 缺策略注记：${s}.md（${strategyNotesDir}）`)
    }
  }

  if (errors.length > 0) {
    throw new Error(`skillboost config 校验失败（${errors.length} 项）：\n${errors.map((e) => `  - ${e}`).join("\n")}`)
  }
  return {
    models,
    gameVersion: gameVersion as Version,
    decks,
    rounds,
    seedBase,
    arenaGames,
    selectGames,
    selectNoiseMargin,
    qualityTieBreak,
    evidenceDirsPerTree,
    reflectConcurrency,
    battleConcurrency,
    strategyNotesDir,
  }
}

// ── 工具 ─────────────────────────────────────────────────────────────────

function tail(text: string, lines = 10): string {
  return text.trim().split("\n").slice(-lines).join("\n")
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${path}.tmp`
  await writeFile(tmp, text, "utf-8")
  try {
    await rename(tmp, path)
  } catch {
    await writeFile(path, text, "utf-8")
  }
}

/** 计划文件的 planId（读不出/缺字段 ⇒ null；幂等判据共用） */
async function planIdOf(path: string): Promise<string | null> {
  if (!existsSync(path)) return null
  try {
    const plan = JSON.parse(await readFile(path, "utf-8")) as { planId?: unknown }
    return typeof plan.planId === "string" && plan.planId !== "" ? plan.planId : null
  } catch {
    return null
  }
}

/** JSON 旁档读取（不存在/解析失败 ⇒ undefined；质量信号共用——缺失 = 未知，不按 0） */
async function readJsonIfExists(path: string): Promise<unknown | undefined> {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return undefined
  }
}

async function readPlanVersion(path: string): Promise<string | undefined> {
  const plan = JSON.parse(await readFile(path, "utf-8")) as { context?: { gameVersion?: string } }
  return plan.context?.gameVersion
}

interface SkillBoostState {
  done: Record<string, true>
}

async function loadState(path: string): Promise<SkillBoostState> {
  if (!existsSync(path)) return { done: {} }
  return JSON.parse(await readFile(path, "utf-8")) as SkillBoostState
}

interface Failure {
  key: string
  stage: string
  error: string
}

// ── 主流程 ───────────────────────────────────────────────────────────────

const USAGE = "usage: skillboost-iterate -- --config <config.json> --out <dir> [--dry-run] [--only-stage author|arena0|round<N>]"

async function main(): Promise<void> {
  // 供应商 API key 从 packages/gi-agent/.env 兜底加载（与 plan CLI 同口径；
  // 进程 env 已显式设置时尊重外层——loadDotEnvFallback 只补缺）
  loadDotEnvFallback()
  const argv = process.argv.slice(2)
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const has = (name: string): boolean => argv.includes(`--${name}`)
  const configPathRaw = get("config")
  const outRaw = get("out")
  const dryRun = has("dry-run")
  const onlyStage = get("only-stage")
  if (!configPathRaw || !outRaw) {
    console.error(USAGE)
    process.exit(1)
  }
  // giRoot = packages/gi-agent 目录（由脚本文件位置解析，与 cwd 无关）
  const giRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
  const out = resolve(giRoot, outRaw)
  const config = resolveSkillBoostConfig(JSON.parse(await readFile(resolve(giRoot, configPathRaw), "utf-8")), giRoot)
  const { gameVersion } = config
  const models = config.models
  const decks = config.decks

  const stageIds = ["author", "arena0", ...Array.from({ length: config.rounds }, (_, i) => `round${i + 1}`), "report"]
  if (onlyStage !== undefined && !stageIds.includes(onlyStage)) {
    console.error(`--only-stage 非法：${onlyStage}（可选 ${stageIds.join(" | ")}）`)
    process.exit(1)
  }
  const stageEnabled = (id: string): boolean => onlyStage === undefined || onlyStage === id

  console.log(
    `skillboost-iterate：models=${models.map((m) => m.name).join(",")}，decks=${decks.map((d) => d.label).join(",")}，`
    + `rounds=${config.rounds}，seedBase=${config.seedBase}，arenaGames=${config.arenaGames}，selectGames=${config.selectGames}，`
    + `out=${out}${dryRun ? "（dry-run）" : ""}${onlyStage !== undefined ? `（only-stage=${onlyStage}）` : ""}`,
  )

  // ── 产物路径 ──
  const r0PlanPath = (m: string, d: string): string => join(out, "plans", "r0", `${m}.${d}.json`)
  const ctrlPlanPath = (m: string, d: string, n: number): string => join(out, "plans", "ctrl", `r${n}`, `${m}.${d}.json`)
  const sbAdoptedPath = (m: string, d: string, n: number): string => join(out, "plans", "sb", `r${n}`, `${m}.${d}.json`)
  const sbCandPath = (s: string, m: string, d: string, n: number): string => join(out, "plans", "sb", `r${n}`, "cand", `${s}.${m}.${d}.json`)
  const selectDirOf = (m: string, d: string, n: number): string => join(out, "plans", "sb", `r${n}`, "select", `${m}.${d}`)
  const arenaDirOf = (g: string): string => join(out, "arena", g)
  const configPathOf = (name: string): string => join(out, "configs", `${name.replace(/[^A-Za-z0-9._-]/g, "__")}.json`)

  // ── dry-run：只列计划，不写盘不spawn ──
  if (dryRun) {
    const units: Array<{ m: string; d: string }> = []
    for (const m of models) for (const d of decks) units.push({ m: m.name, d: d.label })
    console.log("\n[dry-run] 计划任务清单（不执行、不写盘）：")
    if (stageEnabled("author")) {
      const missing: string[] = []
      for (const u of units) {
        if ((await planIdOf(r0PlanPath(u.m, u.d))) === null) missing.push(`${u.m}.${u.d}`)
      }
      console.log(`  阶段 author：${units.length} 单元，已就绪 ${units.length - missing.length}，待起草 ${missing.length}${missing.length > 0 ? `（${missing.join(", ")}）` : ""}`)
    }
    if (stageEnabled("arena0")) {
      const ready: string[] = []
      for (const u of units) {
        if ((await planIdOf(r0PlanPath(u.m, u.d))) !== null) ready.push(unitLabelOf(u.m, u.d))
      }
      console.log(`  阶段 arena0：候选 ${ready.length} 树（${ready.join(", ")}），每对每方向 ${config.arenaGames} 局，out=arena/g0`)
    }
    for (let n = 1; n <= config.rounds; n++) {
      if (!stageEnabled(`round${n}`)) continue
      console.log(
        `  阶段 round${n}：reflect-ctrl ${units.length} 单元；reflect-sb ${units.length}×${STRATEGIES.length}=${units.length * STRATEGIES.length} 单元；`
        + `select-sb ${units.length} 单元（每单元 ≤${STRATEGIES.length} 候选 × 双向 ${config.selectGames} 局）；`
        + `arena g${n} 候选 ≤${units.length * 2} 树（ctrl+sb），out=arena/g${n}`,
      )
    }
    console.log("  阶段 report：恒跑（读 arena/g*/arena-report.json + plans/sb/r*/select/*/selection.json → summary.json + REPORT.md）")
    return
  }

  await mkdir(out, { recursive: true })
  const statePath = join(out, "state.json")
  const state = await loadState(statePath)
  const saveStateSerialized = createSerializedSaver(() => writeJson(statePath, state))
  const failures: Failure[] = []

  // notes/ 溯源拷贝（幂等：已存在跳过）
  for (const s of STRATEGIES) {
    const dst = join(out, "notes", `${s}.md`)
    if (!existsSync(dst)) {
      await mkdir(dirname(dst), { recursive: true })
      await copyFile(join(config.strategyNotesDir, `${s}.md`), dst)
    }
  }

  const markDone = async (key: string): Promise<void> => {
    state.done[key] = true
    await saveStateSerialized()
  }
  const recordFailure = async (key: string, stage: string, error: string): Promise<void> => {
    failures.push({ key, stage, error })
    await saveStateSerialized()
  }

  /** 证据目录：n=1 → arena/g0 的 `<model>-<deck>.vs.*`；n≥2 → arena/g(n-1) 的 `<arm>-<model>-<deck>.vs.*`。
   *  n≥2 时跨臂直接对位（ctrl-X.vs.sb-X / sb-X.vs.ctrl-X）恒优先入证据（对称性：纯字典序下
   *  ctrl 臂会系统性丢失跨臂证据）。 */
  const evidenceDirsFor = (arm: "ctrl" | "sb", m: string, d: string, n: number): EvidenceSelection => {
    const g = n === 1 ? "g0" : `g${n - 1}`
    const label = n === 1 ? unitLabelOf(m, d) : armLabelOf(arm, m, d)
    const runsRoot = join(arenaDirOf(g), "runs")
    const names = existsSync(runsRoot) ? readdirSync(runsRoot) : []
    const preferred = n === 1 ? [] : [`${label}.vs.${armLabelOf(arm === "ctrl" ? "sb" : "ctrl", m, d)}`]
    return selectReadyEvidenceDirs({
      runsRoot,
      names,
      label,
      hasSummary: (p) => existsSync(join(p, "summary.json")),
      maxDirs: config.evidenceDirsPerTree,
      preferred,
    })
  }

  // ── stage author：r0 树（缺 planId 才起草；并发 = reflectConcurrency）──
  if (stageEnabled("author")) {
    interface AuthorTask { model: TournamentModel; deck: DeckSpec }
    const tasks: AuthorTask[] = []
    for (const model of models) for (const deck of decks) tasks.push({ model, deck })
    await runPool(tasks, config.reflectConcurrency, async (t) => {
      const { model, deck } = t
      const key = authorKeyOf(model.name, deck.label)
      const outFile = r0PlanPath(model.name, deck.label)
      if (state.done[key] === true) return
      if ((await planIdOf(outFile)) !== null) {
        await markDone(key)
        return
      }
      let envInjection: NodeJS.ProcessEnv
      try {
        envInjection = injectedEnvOf(model)
      } catch (e) {
        await recordFailure(key, "author", e instanceof Error ? e.message : String(e))
        return
      }
      // 对手假设 = 第一个“别的”卡组（锚点起草需要对手面；跨卡组池由 arena 的 mismatch 放行兜底）
      const opponent = decks.find((d) => d.label !== deck.label) ?? deck
      const seed = authorSeedOf(config.seedBase, model.name, deck.label)
      const args = [
        "--deck", deck.code,
        "--opponent-deck", opponent.code,
        "--game-version", gameVersion as string,
        "--anchor",
        "--turns", "1",
        "--seed", String(seed),
        "--temperature", "0.2",
        "--model", model.model,
        "--stream",
        "--max-tokens", String(model.maxTokens ?? 128000),
        "--out", outFile,
      ]
      let ok = false
      let lastOutput = ""
      for (let attempt = 1; attempt <= REFLECT_ATTEMPTS; attempt++) {
        console.log(`[author] ${key}（attempt ${attempt}/${REFLECT_ATTEMPTS}）`)
        const r = await spawnPnpmAsync(["run", "plan:author", "--", ...args], { cwd: giRoot, env: envInjection, timeoutMs: REFLECT_TIMEOUT_MS })
        if (r.ok && (await planIdOf(outFile)) !== null) {
          ok = true
          break
        }
        lastOutput = r.ok ? `${r.output}\n（退出码 0 但产物缺 planId）` : r.output
        console.error(`[author] ${key} attempt ${attempt} 失败：\n${tail(r.output)}`)
        if (attempt < REFLECT_ATTEMPTS) await sleep(5000)
      }
      if (ok) await markDone(key)
      else await recordFailure(key, "author", tail(lastOutput, 8))
    })
  }

  // ── arena 共用：版本钉扎 fail-fast + 调用参数落 configs/ + 子进程 ──
  const runArena = async (g: string, candidates: Array<{ label: string; planFile: string }>): Promise<void> => {
    const key = arenaKeyOf(g)
    const arenaOut = arenaDirOf(g)
    if (state.done[key] === true && existsSync(join(arenaOut, "arena-report.json"))) return
    if (candidates.length < 2) {
      await recordFailure(key, `arena-${g}`, `可用候选 < 2（${candidates.length}）——无法 round-robin 全配对`)
      return
    }
    for (const c of candidates) {
      const v = await readPlanVersion(c.planFile)
      if (v !== gameVersion) {
        console.error(`plan（${c.planFile}）版本 ${String(v)} 与环境版本 ${String(gameVersion)} 不一致——版本错配 fail-fast`)
        process.exit(1)
      }
    }
    const seedBase = arenaSeedOf(config.seedBase, g)
    await writeJson(configPathOf(`arena-${g}`), {
      candidates, games: config.arenaGames, seedBase, outDir: arenaOut.replace(/\\/g, "/"),
      concurrency: config.battleConcurrency, gameVersion, traceSignatures: "lean", allowOpponentMismatch: true,
    })
    const args = arenaArgsOf({
      candidates,
      games: config.arenaGames,
      seedBase,
      outDir: arenaOut,
      concurrency: config.battleConcurrency,
      gameVersion: gameVersion as string,
    })
    console.log(`[arena] ${key}：K=${candidates.length} 全配对（每对每方向 ${config.arenaGames} 局，seedBase=${seedBase}）`)
    console.warn(`[arena] ${key}：跨牌表池——已带 --allow-opponent-mismatch 放行守卫；读数可读，采纳前需人工确认`)
    const r = await spawnPnpmAsync(["run", "plan:arena", "--", ...args], { cwd: giRoot, timeoutMs: ARENA_TIMEOUT_MS })
    if (!r.ok || !existsSync(join(arenaOut, "arena-report.json"))) {
      await recordFailure(key, `arena-${g}`, tail(r.ok ? `${r.output}\n（退出码 0 但缺 arena-report.json）` : r.output, 10))
      return
    }
    await markDone(key)
  }

  // ── stage arena0：r0 九树基线池 ──
  if (stageEnabled("arena0")) {
    const candidates: Array<{ label: string; planFile: string }> = []
    for (const model of models) {
      for (const deck of decks) {
        const p = r0PlanPath(model.name, deck.label)
        if ((await planIdOf(p)) !== null) {
          candidates.push({ label: unitLabelOf(model.name, deck.label), planFile: p })
        } else {
          await recordFailure(`arena0|${model.name}|${deck.label}`, "arena0", `r0 计划缺失（author 未完成）：${p}——该单元不进 g0 池`)
        }
      }
    }
    await runArena("g0", candidates)
  }

  // ── reflect 单元共用（ctrl 与 sb 候选同调用面；sb 多 --note-file）──
  const reflectUnit = async (opts: {
    key: string
    stage: string
    model: TournamentModel
    outFile: string
    evidence: EvidenceSelection
    seed: number
    noteFile?: string
  }): Promise<void> => {
    const { key, stage, model, outFile, evidence } = opts
    if (state.done[key] === true) return
    if ((await planIdOf(outFile)) !== null) {
      await markDone(key)
      return
    }
    let envInjection: NodeJS.ProcessEnv
    try {
      envInjection = injectedEnvOf(model)
    } catch (e) {
      await recordFailure(key, stage, e instanceof Error ? e.message : String(e))
      return
    }
    const maxTokens = model.reflectMaxTokens ?? model.maxTokens ?? 65536
    const args = [
      "--run-dir", evidence.kept.join(","),
      "--side", "0",
      "--out", outFile,
      "--evidence", "engine-only",
      "--patch",
      "--turns", "4",
      "--seed", String(opts.seed),
      "--temperature", "0.2",
      "--model", model.model,
      "--stream",
      "--max-tokens", String(maxTokens),
      ...(opts.noteFile !== undefined ? ["--note-file", opts.noteFile] : []),
    ]
    let ok = false
    let lastOutput = ""
    for (let attempt = 1; attempt <= REFLECT_ATTEMPTS; attempt++) {
      console.log(`[reflect] ${key}（attempt ${attempt}/${REFLECT_ATTEMPTS}；证据 ${evidence.kept.length} 目录）`)
      const r = await spawnPnpmAsync(["run", "plan:reflect", "--", ...args], { cwd: giRoot, env: envInjection, timeoutMs: REFLECT_TIMEOUT_MS })
      if (r.ok && (await planIdOf(outFile)) !== null) {
        ok = true
        break
      }
      lastOutput = r.ok ? `${r.output}\n（退出码 0 但产物缺 planId）` : r.output
      console.error(`[reflect] ${key} attempt ${attempt} 失败：\n${tail(r.output)}`)
      if (attempt < REFLECT_ATTEMPTS) await sleep(5000)
    }
    if (ok) await markDone(key)
    else await recordFailure(key, stage, tail(lastOutput, 8))
  }

  /** reflect 的前置判据：上一代树存在 + 证据目录就绪；不满足 ⇒ 跳过单元（留待续跑） */
  const reflectReady = async (key: string, prevPlan: string, evidence: EvidenceSelection): Promise<boolean> => {
    if (!existsSync(prevPlan)) {
      console.warn(`[reflect] ${key}：上一代树缺失（${prevPlan}）——跳过本单元（留待续跑）`)
      return false
    }
    if (evidence.kept.length === 0) {
      console.warn(`[reflect] ${key}：证据目录未就绪（0 个含 summary.json 的 side0 批目录）——跳过本单元`)
      return false
    }
    if (evidence.dropped.length > 0) {
      console.warn(
        `[reflect] ${key}：side0 证据目录 ${evidence.kept.length + evidence.dropped.length} 个 > evidenceDirsPerTree ${config.evidenceDirsPerTree}`
        + `——按字典序保留 ${evidence.kept.map((d) => basename(d)).join(",")}，截断丢弃 ${evidence.dropped.map((d) => basename(d)).join(",")}（context 防爆）`,
      )
    }
    return true
  }

  // ── select-sb 单元 ──
  interface CandidateRecord {
    strategy: string
    planId: string | null
    score: number | null
    wins: number
    draws: number
    games: number
    noOp: boolean
    /** GATE-V2 质量信号明细（旁档缺失 ⇒ 对应腿 null） */
    quality: QualitySignal
  }

  /** 候选质量信号：harness 主键（issue 密度）+ 树静态次键（重复 then + 空 when） */
  const candidateQualityOf = async (candFile: string): Promise<QualitySignal> =>
    qualitySignalOf({
      harness: await readJsonIfExists(`${candFile}.harness.json`),
      tree: await readJsonIfExists(candFile),
    })

  const runSelectBatch = async (m: string, d: string, n: number, strategy: string, side: "cand-side0" | "parent-side0", cfg: Record<string, unknown>): Promise<boolean> => {
    const batchKey = selectBatchKeyOf(m, d, n, strategy, side)
    const outDir = String(cfg.outDir)
    if (state.done[batchKey] === true && existsSync(join(outDir, "summary.json"))) return true
    if (existsSync(join(outDir, "summary.json"))) {
      await markDone(batchKey)
      return true
    }
    const cfgPath = configPathOf(`sel-r${n}-${m}-${d}-${strategy}-${side}`)
    await writeJson(cfgPath, cfg)
    console.log(`[select] ${batchKey}（${config.selectGames} 局/方向）`)
    // 候选 vs 亲本是同卡组镜像批，而树起草时的对手假设是别的卡组（known_deck 记录）
    // ——与 arena 跨卡组同口径，恒带 --allow-opponent-mismatch 放行守卫
    const r = await spawnPnpmAsync(["run", "plan:batch", "--", cfgPath, "--allow-opponent-mismatch"], { cwd: giRoot, timeoutMs: BATCH_TIMEOUT_MS })
    if (!r.ok || !existsSync(join(outDir, "summary.json"))) {
      await recordFailure(batchKey, `select-r${n}`, tail(r.ok ? `${r.output}\n（退出码 0 但缺 summary.json）` : r.output, 10))
      return false
    }
    await markDone(batchKey)
    return true
  }

  const selectUnit = async (model: TournamentModel, deck: DeckSpec, n: number): Promise<void> => {
    const key = selectKeyOf(model.name, deck.label, n)
    const selectDir = selectDirOf(model.name, deck.label, n)
    const selectionFile = join(selectDir, "selection.json")
    const adoptedFile = sbAdoptedPath(model.name, deck.label, n)
    if (state.done[key] === true && existsSync(adoptedFile)) return
    // 亲本 = sb 上一代（n=1 时为 r0 共享树）
    const parentFile = n === 1 ? r0PlanPath(model.name, deck.label) : sbAdoptedPath(model.name, deck.label, n - 1)
    const parentPlanId = await planIdOf(parentFile)
    if (parentPlanId === null) {
      console.warn(`[select] ${key}：亲本树缺失（${parentFile}）——跳过本单元（留待续跑）`)
      return
    }
    // selection.json 已存在 ⇒ 恢复采纳拷贝（幂等续跑），不重跑批
    if (existsSync(selectionFile)) {
      const sel = JSON.parse(await readFile(selectionFile, "utf-8")) as { adopted?: { kind?: string; strategy?: string } }
      const src = sel.adopted?.kind === "candidate" && typeof sel.adopted.strategy === "string"
        ? sbCandPath(sel.adopted.strategy, model.name, deck.label, n)
        : parentFile
      if ((await planIdOf(src)) !== null) {
        await mkdir(dirname(adoptedFile), { recursive: true })
        await copyFile(src, adoptedFile)
        await markDone(key)
      }
      return
    }
    const candidates: CandidateRecord[] = []
    for (const strategy of STRATEGIES) {
      const candFile = sbCandPath(strategy, model.name, deck.label, n)
      const candPlanId = await planIdOf(candFile)
      const quality = candPlanId === null ? MISSING_QUALITY : await candidateQualityOf(candFile)
      if (candPlanId === null) {
        candidates.push({ strategy, planId: null, score: null, wins: 0, draws: 0, games: 0, noOp: false, quality })
        continue
      }
      if (candPlanId === parentPlanId) {
        // no-op 候选（patch 零修订）：按 0.5 记分，不跑批
        candidates.push({ strategy, planId: candPlanId, score: 0.5, wins: 0, draws: 0, games: 0, noOp: true, quality })
        continue
      }
      const seedBase = selectSeedOf(config.seedBase, model.name, deck.label, n, strategy)
      const baseCfg = {
        opponentDeckCode: deck.code,
        games: config.selectGames,
        seedBase,
        alternateFirstPlayer: true,
        concurrency: 1,
        gameVersion: gameVersion as string,
        traceSignatures: "lean",
      }
      const okCand = await runSelectBatch(model.name, deck.label, n, strategy, "cand-side0", {
        ...baseCfg,
        planFile: candFile,
        opponent: { type: "plan", planFile: parentFile },
        outDir: join(selectDir, strategy, "cand-side0").replace(/\\/g, "/"),
      })
      const okParent = await runSelectBatch(model.name, deck.label, n, strategy, "parent-side0", {
        ...baseCfg,
        planFile: parentFile,
        opponent: { type: "plan", planFile: candFile },
        outDir: join(selectDir, strategy, "parent-side0").replace(/\\/g, "/"),
      })
      if (!okCand || !okParent) {
        candidates.push({ strategy, planId: candPlanId, score: null, wins: 0, draws: 0, games: 0, noOp: false, quality })
        continue
      }
      const candSummary = JSON.parse(await readFile(join(selectDir, strategy, "cand-side0", "summary.json"), "utf-8")) as BatchSummaryLite
      const parentSummary = JSON.parse(await readFile(join(selectDir, strategy, "parent-side0", "summary.json"), "utf-8")) as BatchSummaryLite
      const paired = pairedScoreOf(candSummary, parentSummary)
      candidates.push({
        strategy,
        planId: candPlanId,
        score: paired?.score ?? null,
        wins: paired?.wins ?? 0,
        draws: paired?.draws ?? 0,
        games: paired?.games ?? 0,
        noOp: false,
        quality,
      })
    }
    const decision = decideSelection(candidates, {
      noiseMargin: config.selectNoiseMargin,
      qualityTieBreak: config.qualityTieBreak,
    })
    const adopted = decision.kind === "candidate"
      ? { kind: "candidate" as const, strategy: decision.strategy }
      : { kind: "parent" as const }
    const adoptedSrc = decision.kind === "candidate" ? sbCandPath(decision.strategy, model.name, deck.label, n) : parentFile
    await mkdir(selectDir, { recursive: true })
    await writeJson(selectionFile, {
      parent: { planId: parentPlanId, planFile: parentFile },
      candidates,
      adopted,
      // ── GATE-V2 增量键（旧键全部保留：下游 REPORT 生成继续读 adopted / candidates[].score）
      tieBrokenBy: decision.tieBrokenBy,
      gate: {
        selectNoiseMargin: config.selectNoiseMargin,
        qualityTieBreak: config.qualityTieBreak,
        contenders: decision.contenders,
      },
      scoresArePaired: true,
      decidedAt: new Date().toISOString(),
    })
    // 采纳 = 纯文件拷贝（不改内容；planId 随文件走）
    await mkdir(dirname(adoptedFile), { recursive: true })
    await copyFile(adoptedSrc, adoptedFile)
    console.log(
      `[select] ${key}：采纳 ${decision.kind === "candidate" ? `候选 ${decision.strategy}（score=${decision.score.toFixed(3)}）` : "亲本（无候选过 0.5 闸）"}`
      + `（决胜 ${decision.tieBrokenBy}；${candidates.map((c) => `${c.strategy}=${c.score === null ? "n/a" : c.score.toFixed(3)}${c.noOp ? "/noop" : ""}`).join(", ")}）`,
    )
    await markDone(key)
  }

  // ── 代际轮次 ──
  for (let n = 1; n <= config.rounds; n++) {
    if (!stageEnabled(`round${n}`)) continue

    // 1. reflect-ctrl（无 note-file）
    interface CtrlTask { model: TournamentModel; deck: DeckSpec }
    const ctrlTasks: CtrlTask[] = []
    for (const model of models) for (const deck of decks) ctrlTasks.push({ model, deck })
    await runPool(ctrlTasks, config.reflectConcurrency, async (t) => {
      const key = reflectCtrlKeyOf(t.model.name, t.deck.label, n)
      const evidence = evidenceDirsFor("ctrl", t.model.name, t.deck.label, n)
      const prevPlan = n === 1 ? r0PlanPath(t.model.name, t.deck.label) : ctrlPlanPath(t.model.name, t.deck.label, n - 1)
      if (state.done[key] !== true && (await planIdOf(ctrlPlanPath(t.model.name, t.deck.label, n))) === null) {
        if (!(await reflectReady(key, prevPlan, evidence))) return
      }
      await reflectUnit({
        key,
        stage: `reflect-ctrl-r${n}`,
        model: t.model,
        outFile: ctrlPlanPath(t.model.name, t.deck.label, n),
        evidence,
        seed: reflectCtrlSeedOf(config.seedBase, t.model.name, t.deck.label, n),
      })
    })

    // 2. reflect-sb（× 3 策略，带 --note-file）
    interface SbTask { model: TournamentModel; deck: DeckSpec; strategy: Strategy }
    const sbTasks: SbTask[] = []
    for (const model of models) for (const deck of decks) for (const strategy of STRATEGIES) sbTasks.push({ model, deck, strategy })
    await runPool(sbTasks, config.reflectConcurrency, async (t) => {
      const key = reflectSbKeyOf(t.strategy, t.model.name, t.deck.label, n)
      const evidence = evidenceDirsFor("sb", t.model.name, t.deck.label, n)
      const prevPlan = n === 1 ? r0PlanPath(t.model.name, t.deck.label) : sbAdoptedPath(t.model.name, t.deck.label, n - 1)
      if (state.done[key] !== true && (await planIdOf(sbCandPath(t.strategy, t.model.name, t.deck.label, n))) === null) {
        if (!(await reflectReady(key, prevPlan, evidence))) return
      }
      await reflectUnit({
        key,
        stage: `reflect-sb-r${n}`,
        model: t.model,
        outFile: sbCandPath(t.strategy, t.model.name, t.deck.label, n),
        evidence,
        seed: reflectSbSeedOf(config.seedBase, t.strategy, t.model.name, t.deck.label, n),
        noteFile: join(config.strategyNotesDir, `${t.strategy}.md`),
      })
    })

    // 3. select-sb（验证接受闸）
    await runPool(ctrlTasks, config.battleConcurrency, async (t) => {
      await selectUnit(t.model, t.deck, n)
    })

    // 4. arena-gN（ctrl-rN + sb-rN 共 ≤18 树）
    const candidates: Array<{ label: string; planFile: string }> = []
    for (const model of models) {
      for (const deck of decks) {
        const ctrlFile = ctrlPlanPath(model.name, deck.label, n)
        if ((await planIdOf(ctrlFile)) !== null) {
          candidates.push({ label: armLabelOf("ctrl", model.name, deck.label), planFile: ctrlFile })
        } else {
          await recordFailure(`arena-g${n}|ctrl|${model.name}|${deck.label}`, `arena-g${n}`, `ctrl r${n} 树缺失——该单元不进 g${n} 池`)
        }
        const sbFile = sbAdoptedPath(model.name, deck.label, n)
        if ((await planIdOf(sbFile)) !== null) {
          candidates.push({ label: armLabelOf("sb", model.name, deck.label), planFile: sbFile })
        } else {
          await recordFailure(`arena-g${n}|sb|${model.name}|${deck.label}`, `arena-g${n}`, `sb r${n} 采纳树缺失——该单元不进 g${n} 池`)
        }
      }
    }
    await runArena(`g${n}`, candidates)

    console.log(`[round ${n}] 完成（state done=${Object.keys(state.done).length}，累计失败 ${failures.length}）`)
  }

  // ── stage report（恒跑；缺产物 ⇒ n/a 行）──
  interface ArenaReportLite {
    nodes?: Array<{ id: string; planId?: string }>
    nodeReadings?: Array<{ id: string; wins?: number; losses?: number; draws?: number; winRate?: number | null; games?: number }>
    pairs?: Array<{ a: string; b: string; aWins: number; bWins: number; draws: number; missing?: boolean }>
    bt?: { primary?: { ratings?: Record<string, number>; ratingsElo?: Record<string, number>; unrateableIds?: string[]; disconnectedIds?: string[] } }
  }
  const arenaReports: Array<{ g: string; report: ArenaReportLite }> = []
  for (let gi = 0; gi <= config.rounds; gi++) {
    const g = `g${gi}`
    const file = join(arenaDirOf(g), "arena-report.json")
    if (!existsSync(file)) continue
    try {
      arenaReports.push({ g, report: JSON.parse(await readFile(file, "utf-8")) as ArenaReportLite })
    } catch {
      console.warn(`[report] ${file} 解析失败——按 n/a 行处理`)
    }
  }

  // (a) 跨臂对碰：逐单元池化 ctrl-X × sb-X 双向（sb 视角 W/D/L）
  interface WDL { w: number; d: number; l: number }
  const crossArm: Array<{ g: string; sb: WDL | null }> = []
  for (const { g, report } of arenaReports) {
    if (g === "g0") {
      crossArm.push({ g, sb: null }) // g0 无臂前缀（两臂同树）
      continue
    }
    let acc: WDL = { w: 0, d: 0, l: 0 }
    let found = 0
    for (const model of models) {
      for (const deck of decks) {
        const ctrlLabel = armLabelOf("ctrl", model.name, deck.label)
        const sbLabel = armLabelOf("sb", model.name, deck.label)
        const pair = (report.pairs ?? []).find(
          (p) => !p.missing && ((p.a === ctrlLabel && p.b === sbLabel) || (p.a === sbLabel && p.b === ctrlLabel)),
        )
        if (pair === undefined) continue
        found++
        const sbWins = pair.a === sbLabel ? pair.aWins : pair.bWins
        const ctrlWins = pair.a === ctrlLabel ? pair.aWins : pair.bWins
        acc = { w: acc.w + sbWins, d: acc.d + pair.draws, l: acc.l + ctrlWins }
      }
    }
    crossArm.push({ g, sb: found > 0 ? acc : null })
  }

  // (b) per-arm 池化读数（节点前缀 ctrl- / sb-；score = (wins + 0.5·draws)/games）
  interface ArmReading { wins: number; draws: number; games: number; score: number | null }
  const armReadings: Array<{ g: string; ctrl: ArmReading | null; sb: ArmReading | null }> = []
  for (const { g, report } of arenaReports) {
    const pool = (prefix: string): ArmReading | null => {
      let wins = 0
      let draws = 0
      let games = 0
      let nodes = 0
      for (const nr of report.nodeReadings ?? []) {
        if (!nr.id.startsWith(prefix)) continue
        nodes++
        wins += nr.wins ?? 0
        draws += nr.draws ?? 0
        games += nr.games ?? 0
      }
      if (nodes === 0 || games === 0) return null
      return { wins, draws, games, score: (wins + 0.5 * draws) / games }
    }
    armReadings.push({ g, ctrl: pool("ctrl-"), sb: pool("sb-") })
  }

  // (c) SB 验证接受统计（逐轮：采纳候选数 / 保留亲本数 / 采纳候选平均分）
  interface SelectionStats { units: number; adoptedCandidate: number; keptParent: number; meanAdoptedScore: number | null }
  const selectionStats: Array<{ round: number; stats: SelectionStats }> = []
  for (let n = 1; n <= config.rounds; n++) {
    const selectRoot = join(out, "plans", "sb", `r${n}`, "select")
    const stats: SelectionStats = { units: 0, adoptedCandidate: 0, keptParent: 0, meanAdoptedScore: null }
    const scores: number[] = []
    if (existsSync(selectRoot)) {
      for (const dir of readdirSync(selectRoot)) {
        const file = join(selectRoot, dir, "selection.json")
        if (!existsSync(file)) continue
        try {
          const sel = JSON.parse(await readFile(file, "utf-8")) as {
            adopted?: { kind?: string; strategy?: string }
            candidates?: Array<{ strategy: string; score: number | null }>
          }
          stats.units++
          if (sel.adopted?.kind === "candidate") {
            stats.adoptedCandidate++
            const c = (sel.candidates ?? []).find((x) => x.strategy === sel.adopted?.strategy)
            if (typeof c?.score === "number") scores.push(c.score)
          } else if (sel.adopted?.kind === "parent") {
            stats.keptParent++
          }
        } catch {
          console.warn(`[report] ${file} 解析失败——跳过`)
        }
      }
    }
    stats.meanAdoptedScore = scores.length > 0 ? scores.reduce((a2, b2) => a2 + b2, 0) / scores.length : null
    selectionStats.push({ round: n, stats })
  }

  // (d) BT 评级（逐代逐节点）
  const btRows: Array<{ g: string; id: string; rating: number | null; elo: number | null }> = []
  for (const { g, report } of arenaReports) {
    const bt = report.bt?.primary
    for (const node of report.nodes ?? []) {
      const unrateable = (bt?.unrateableIds ?? []).includes(node.id) || (bt?.disconnectedIds ?? []).includes(node.id)
      const rating = bt?.ratings?.[node.id]
      btRows.push({
        g,
        id: node.id,
        rating: !unrateable && typeof rating === "number" ? rating : null,
        elo: !unrateable && typeof bt?.ratingsElo?.[node.id] === "number" ? bt.ratingsElo[node.id] : null,
      })
    }
  }

  const fmtScore = (v: number | null): string => (v === null ? "n/a" : (v * 100).toFixed(1) + "%")
  const md: string[] = []
  md.push(`# SkillBoost 双臂代际实验读数（seedBase=${config.seedBase}，rounds=${config.rounds}）`, "")
  md.push(`- 单元 = ${models.length} 模型 × ${decks.length} 卡组 = ${models.length * decks.length}；ctrl 臂 = 无注记 reflect；sb 臂 = 3 策略候选 + 配对验证接受闸（score > 0.5 才采纳）`)
  md.push(`- 每代 arena：g0 = r0 共享树（${models.length * decks.length} 节点）；g1..g${config.rounds} = ctrl-rN + sb-rN（≤${models.length * decks.length * 2} 节点），每对每方向 ${config.arenaGames} 局`)
  md.push("", "## (a) 跨臂对碰（同单元 ctrl-X × sb-X 双向池化；sb 视角 胜/平/负）", "")
  md.push("| 代 | sb 胜 | 平 | sb 负 | sb 得分率 |", "|---|---:|---:|---:|---:|")
  for (const row of crossArm) {
    if (row.sb === null) {
      md.push(`| ${row.g} | n/a | n/a | n/a | n/a |`)
    } else {
      const total = row.sb.w + row.sb.d + row.sb.l
      md.push(`| ${row.g} | ${row.sb.w} | ${row.sb.d} | ${row.sb.l} | ${total > 0 ? fmtScore((row.sb.w + 0.5 * row.sb.d) / total) : "n/a"} |`)
    }
  }
  md.push("", "## (b) per-arm 池化读数（score = (wins + 0.5·draws)/games）", "")
  md.push("| 代 | 臂 | 胜 | 平 | 局 | 得分率 |", "|---|---|---:|---:|---:|---:|")
  for (const row of armReadings) {
    for (const [arm, r] of [["ctrl", row.ctrl], ["sb", row.sb]] as const) {
      if (r === null) md.push(`| ${row.g} | ${arm} | n/a | n/a | n/a | n/a |`)
      else md.push(`| ${row.g} | ${arm} | ${r.wins} | ${r.draws} | ${r.games} | ${fmtScore(r.score)} |`)
    }
  }
  md.push("", "## (c) SB 验证接受统计（逐轮）", "")
  md.push("| 轮 | 单元数 | 采纳候选 | 保留亲本 | 采纳候选平均 score |", "|---|---:|---:|---:|---:|")
  for (const { round, stats } of selectionStats) {
    md.push(`| r${round} | ${stats.units} | ${stats.adoptedCandidate} | ${stats.keptParent} | ${stats.meanAdoptedScore === null ? "n/a" : stats.meanAdoptedScore.toFixed(3)} |`)
  }
  md.push("", "## (d) BT 评级（主口径，logit 尺度；n/a = 不可识别，不得读作 0）", "")
  md.push("| 代 | 节点 | BT θ | Elo |", "|---|---|---:|---:|")
  for (const row of btRows) {
    md.push(`| ${row.g} | ${row.id} | ${row.rating === null ? "n/a" : row.rating.toFixed(3)} | ${row.elo === null ? "n/a" : row.elo.toFixed(1)} |`)
  }
  if (failures.length > 0) {
    md.push("", "## 失败清单", "")
    for (const f of failures) md.push(`- [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
  }
  await writeFile(join(out, "REPORT.md"), `${md.join("\n")}\n`, "utf-8")
  await writeJson(join(out, "summary.json"), {
    config: { ...config, models: config.models.map((m) => ({ ...m, apiKeyEnv: m.apiKeyEnv })) },
    crossArm,
    armReadings,
    selectionStats,
    btRows,
    failures,
    generatedAt: new Date().toISOString(),
  })

  console.log(`\n完成：${out}/summary.json + REPORT.md（失败 ${failures.length}）`)
  if (failures.length > 0) {
    for (const f of failures) console.error(`  - [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
    process.exit(1)
  }
}

// ── 入口（被单测 import 时不执行 CLI；形态同 plan-iterate.ts）─────────────

const isMainModule =
  typeof (import.meta as { main?: boolean }).main === "boolean"
    ? (import.meta as { main: boolean }).main
    : (() => {
        try {
          const argv1 = process.argv[1]
          if (!argv1) return false
          const here = new URL(import.meta.url).pathname
          const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
          return norm(here) === norm(argv1.replace(/\\/g, "/"))
        } catch {
          return false
        }
      })()

if (isMainModule) {
  try {
    await main()
  } catch (e) {
    console.error(`[skillboost-iterate] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
