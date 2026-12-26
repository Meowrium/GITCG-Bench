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
 * plan:cf-probe — 反事实探针基准（A 线）：**出题 + 真值 + 判分 + 报告**。
 *
 * 纯函数在 ../cf-probe.ts（桶判等 / 配平 / 参照实现 / 判分 / 渲染），机械地基在 ../cf-simulate.ts。
 * 本文件只做三件事：读 run 目录、调引擎与 plan-replay 产真值、把题目 / 答案 / 报告落盘。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm run plan:cf-probe -- <runDir> [--out <report.json>] [--side 0|1] [--games <n>]
 *        [--per-type <n>] [--max-no-diff-share <f>] [--plan <plan.json>] [--answers <answers.json>]
 *        [--evidence engine-only|oracle] [--seed-base <int>]
 *
 * 授权边界（§3.4，与 plan:pattern-stats / plan:noop-stats 同口径）：**只读** runDir 的
 * `plan_trace*.json` / `game_state_log.json`（+`--plan` / `--answers` 指定的文件），**只写** `--out`。
 * 无 `--out` ⇒ 报告 JSON 打 stdout、不落盘。
 *
 * oracle-free（§3.4）：启动即扫 runDir 下的 `plan_eval*.json`，命中即**剔除该局**并记入报告
 * （剔除制而非 fail-fast，符合「扫描器」定位）；`--evidence engine-only`（缺省）本就不读 eval。
 *
 * 产物（有 `--out` 时）：
 * - `<out>`（报告 JSON，schema = cf-probe-report/1）
 * - `<out 的 .md 同目录名>`（report.md）
 * - 同目录 `probe-questions.json` / `probe-answers.json`（题目与答案**分文件**；答案键哈希进题目）
 * - 同目录 `<out 的 basename>.prompt.txt`（全部题面拼接，供泄漏机检）
 *
 * exit 契约：0 = 报告已产出（含"某题型 unavailable"）；1 = 参数 / 读盘 / 引擎错误。
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { CURRENT_VERSION, type GameData, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import { applyPlanPatch } from "../plan-patch.js"
import { loadReplayCorpus, replayPlan } from "../plan-replay.js"
import { loadAlignedGameInput } from "../../../evaluation/plan-eval/eval-game.js"
import { getCachedLegalActions, getCachedLegalActionsWithMeta } from "../../adapters/legal-actions-cache.js"
import { SimAdapter } from "../../adapters/sim-adapter.js"
import {
  CF_PROBE_GUARDS,
  CF_PROBE_SCHEMA,
  balanceCfProbeAnswers,
  blindDigestOf,
  bucketDeltasOf,
  cfAnswerHash,
  cfQuestionId,
  changedPointsOf,
  describeCfAction,
  echoReferenceAnswers,
  noopReferenceAnswers,
  renderCfProbeLine,
  renderCfProbeMarkdown,
  scoreCfProbe,
  threatReadingOf,
  type CfProbeAnswer,
  type CfProbeGivenAnswer,
  type CfProbeQuestion,
  type CfProbeVariant,
} from "../cf-probe.js"
import { simulateCounterfactual, type CfActionDescription, type CfEngine } from "../cf-simulate.js"
import { ActionValidity } from "@gi-tcg/typings"

// ── CLI 参数 ──────────────────────────────────────────────────────────

export interface CfProbeCliArgs {
  runDir: string
  out: string | null
  side: 0 | 1
  games: number
  perType: number
  maxNoDiffShare: number
  planFile: string | null
  answersFile: string | null
  evidence: "engine-only" | "oracle"
  seedBase: number
}

export const CF_PROBE_USAGE = [
  "用法：pnpm run plan:cf-probe -- <runDir> [--out <report.json>] [--side 0|1] [--games <n>]",
  "      [--per-type <n>] [--max-no-diff-share <f>] [--plan <plan.json>] [--answers <answers.json>]",
  "      [--evidence engine-only|oracle] [--seed-base <int>]",
  "",
  "说明：A 线反事实探针（Q1 即时效应 / Q2 相对比较 / Q3 威胁延续 / Q4 规则级 / Q5 可行性）。",
  "      出题与真值全机械（cf-simulate + plan-replay），LLM 只答题；每题出 normal + blind 两份题面。",
  "      --plan 只在 Q4 需要（规则 when 扰动的静态回放）；缺省 ⇒ Q4 整组 unavailable。",
  "      --answers 给被测答案（{answers:[{questionId,value}]}），缺省只出 noop / echo 参照读数。",
  "      只读 runDir，只写 --out（无 --out 打 stdout）。exit 0=报告已产出 / 1=参数或读盘错误。",
].join("\n")

function positiveInt(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) throw new Error(flag + " 需要参数\n" + CF_PROBE_USAGE)
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(flag + " 需为正整数，得到：" + raw + "\n" + CF_PROBE_USAGE)
  }
  return value
}

function nonNegativeInt(raw: string | undefined, flag: string): number {
  if (raw === undefined) throw new Error(flag + " 需要参数\n" + CF_PROBE_USAGE)
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(flag + " 需为非负整数，得到：" + raw + "\n" + CF_PROBE_USAGE)
  }
  return value
}

export function parseCfProbeArgs(argv: readonly string[]): CfProbeCliArgs {
  const args = argv.filter((arg) => arg !== "--")
  let runDir = ""
  let out: string | null = null
  let side: 0 | 1 = 0
  let games = 3
  let perType = 4
  let maxNoDiffShare = 0.25
  let planFile: string | null = null
  let answersFile: string | null = null
  let evidence: "engine-only" | "oracle" = "engine-only"
  let seedBase = 0
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const next = (): string => {
      const value = args[++i]
      if (value === undefined) throw new Error(arg + " 需要参数\n" + CF_PROBE_USAGE)
      return value
    }
    if (arg === "--out") out = next()
    else if (arg === "--side") {
      const raw = next()
      if (raw !== "0" && raw !== "1") throw new Error("--side 需为 0|1，得到：" + raw + "\n" + CF_PROBE_USAGE)
      side = raw === "0" ? 0 : 1
    } else if (arg === "--games") games = positiveInt(next(), "--games", 3)
    else if (arg === "--per-type") perType = positiveInt(next(), "--per-type", 4)
    else if (arg === "--max-no-diff-share") {
      const raw = Number(next())
      if (!Number.isFinite(raw) || raw < 0 || raw > 1) {
        throw new Error("--max-no-diff-share 需在 [0,1]，得到：" + String(raw) + "\n" + CF_PROBE_USAGE)
      }
      maxNoDiffShare = raw
    } else if (arg === "--plan") planFile = next()
    else if (arg === "--answers") answersFile = next()
    else if (arg === "--evidence") {
      const raw = next()
      if (raw !== "engine-only" && raw !== "oracle") {
        throw new Error("--evidence 需为 engine-only|oracle，得到：" + raw + "\n" + CF_PROBE_USAGE)
      }
      evidence = raw
    } else if (arg === "--seed-base") seedBase = nonNegativeInt(next(), "--seed-base")
    else if (arg.startsWith("--")) throw new Error("未知参数：" + arg + "\n" + CF_PROBE_USAGE)
    else if (runDir === "") runDir = arg
    else throw new Error("多余的位置参数：" + arg + "\n" + CF_PROBE_USAGE)
  }
  if (runDir === "") throw new Error(CF_PROBE_USAGE)
  return { runDir, out, side, games, perType, maxNoDiffShare, planFile, answersFile, evidence, seedBase }
}

// ── 读 run 目录（含 oracle 产物剔除）──────────────────────────────────

interface GameProbeInput {
  game: string
  state: GameState
  side: 0 | 1
  seq: number
  matchedRule: string | null
  phaseId: string | null
  chosen: CfActionDescription | null
  /**
   * 分层抽样优先级（方案 §4.3："每局均匀抽 + fallback/thenMiss/threat-lethal 决策点**全量保留**"）。
   * true = 异常/高信息点，绕过 --per-type 配额（但仍受每局每题型 **4×perType** 的硬上限保护，
   * 见 {@link PRIORITY_BUDGET_FACTOR} 的有界理由）。
   */
  priority: boolean
}

function listGameDirs(runDir: string): string[] {
  return readdirSync(runDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("game-"))
    .map((entry) => entry.name)
    .sort()
}

/** §3.4：局内出现 oracle 产物 ⇒ 该局整局剔除（剔除制，记进报告） */
function oracleArtifactsOf(gameDir: string): string[] {
  return readdirSync(gameDir).filter((name) => /^plan_eval.*\.json$/.test(name))
}

export function chosenDescriptionOf(chosen: {
  actionCase: string
  skillDefId?: number
  cardDefId?: number
  targetDefId?: number
  discardDefId?: number
} | null): CfActionDescription | null {
  if (chosen === null) return null
  switch (chosen.actionCase) {
    case "useSkill":
      return typeof chosen.skillDefId === "number"
        ? { type: "useSkill", definitionId: chosen.skillDefId }
        : null
    case "playCard":
      return typeof chosen.cardDefId === "number"
        ? { type: "playCard", definitionId: chosen.cardDefId }
        : null
    case "switchActive":
      return typeof chosen.targetDefId === "number"
        ? { type: "switchActive", definitionId: chosen.targetDefId }
        : null
    case "elementalTuning":
      return typeof chosen.discardDefId === "number"
        ? { type: "elementalTuning", definitionId: chosen.discardDefId }
        : null
    case "declareEnd":
      return { type: "declareEnd", definitionId: 0 }
    default:
      return null
  }
}

export function q2AnswerOptionOf(bOppHpDelta: number, cOppHpDelta: number): "B" | "C" {
  // oppHpDelta is totalHp(opp, after) - totalHp(opp, before), so more negative means more damage.
  return bOppHpDelta < cOppHpDelta ? "B" : "C"
}

export function traceFileNameForSide(side: 0 | 1): string {
  return side === 0 ? "plan_trace.json" : "plan_trace.side1.json"
}

export function actualActionLabelOf(
  chosenLabel: CfActionDescription | null,
  valid: readonly Parameters<typeof describeCfAction>[0][],
  actualIndex: number,
): string {
  if (chosenLabel === null || actualIndex < 0 || actualIndex >= valid.length) return "unknown"
  return describeCfAction(valid[actualIndex]!).label
}

export async function collectPoints(input: {
  runDir: string
  side: 0 | 1
  evidence: "engine-only" | "oracle"
  games: number
  warnings: string[]
  oracleWarnings: string[]
}): Promise<{ points: GameProbeInput[]; data: GameData; gameCount: number; pairCount: number }> {
  const dirs = listGameDirs(input.runDir)
  if (dirs.length === 0) throw new Error("runDir 下没有 game-* 目录：" + input.runDir)
  let data: GameData = getData(CURRENT_VERSION)
  const points: GameProbeInput[] = []
  let gameCount = 0
  let pairCount = 0
  const traceFileName = traceFileNameForSide(input.side)
  for (const game of dirs.slice(0, input.games)) {
    const gameDir = join(input.runDir, game)
    const artifacts = oracleArtifactsOf(gameDir)
    if (input.evidence !== "oracle" && artifacts.length > 0) {
      // §3.4：engine-only 模式下局内含 oracle 产物 ⇒ 剔除此局（不影响其它局）
      input.oracleWarnings.push(game + " 含 oracle 产物 " + artifacts.join(",") + "，整局剔除")
      continue
    }
    let aligned: Awaited<ReturnType<typeof loadAlignedGameInput>>
    try {
      aligned = await loadAlignedGameInput(gameDir, { traceFileName })
    } catch (error) {
      input.warnings.push(game + " 读取对齐底座失败：" + (error instanceof Error ? error.message : String(error)))
      continue
    }
    data = aligned.data
    gameCount++
    for (const warning of aligned.warnings) input.warnings.push(game + ": " + warning)
    for (const pair of aligned.pairs) {
      pairCount++
      points.push({
        game,
        state: pair.state,
        side: aligned.side,
        seq: pair.entry.seq,
        matchedRule: pair.entry.matchedRule === null ? null : String(pair.entry.matchedRule.priority),
        phaseId: pair.entry.phaseId,
        chosen: chosenDescriptionOf(pair.entry.chosen),
        // §4.3 分层抽样：fallback（计划没命中任何规则）/ thenMiss（then 未命中）/
        // threat-lethal（对手上界可斩杀）三类点全量保留（fullDigest 的"异常行永不省略"口径）。
        priority: pair.entry.fallbackUsed === true
          || (pair.entry.threat?.lethal === true)
          || (pair.entry as unknown as { thenMiss?: { mismatched?: boolean } | boolean }).thenMiss === true
          || (pair.entry as unknown as { thenMiss?: { mismatched?: boolean } }).thenMiss?.mismatched === true,
      })
    }
  }
  return { points, data, gameCount, pairCount }
}

// ── 出题 ──────────────────────────────────────────────────────────────

function engineOf(sim: SimAdapter): CfEngine {
  return {
    legalActions: (state) => sim.legalActions(state),
    allActions: async (state) => (await getCachedLegalActionsWithMeta(state)).full,
    step: (state, actionIndex, actions) => sim.step(state, actionIndex, actions),
  }
}

export function questionVariants(input: {
  type: CfProbeQuestion["type"]
  game: string
  seq: number
  index: number
  idTag?: "pos" | "neg"
  side: 0 | 1
  state: GameState
  promptNormal: string
  promptBlind: string
  answerFormat: CfProbeQuestion["answerFormat"]
  options?: string[]
  intervention: CfProbeQuestion["intervention"]
  answer: CfProbeAnswer
}): { questions: CfProbeQuestion[]; answers: CfProbeAnswer[] } {
  const questions: CfProbeQuestion[] = []
  const answers: CfProbeAnswer[] = []
  const variants: CfProbeVariant[] = ["normal", "blind"]
  for (const variant of variants) {
    const rawId = cfQuestionId({ type: input.type, game: input.game, seq: input.seq, index: input.index, variant })
    const id = input.idTag !== undefined ? rawId.replace(/^([a-z0-9]+-)/, `$1${input.idTag}-`) : rawId
    const answer: CfProbeAnswer = { ...input.answer, questionId: id }
    questions.push({
      id,
      type: input.type,
      variant,
      game: input.game,
      seq: input.seq,
      side: input.side,
      prompt: variant === "normal" ? input.promptNormal : input.promptBlind,
      answerFormat: input.answerFormat,
      ...(input.options !== undefined ? { options: input.options } : {}),
      intervention: input.intervention,
      answerSha256: cfAnswerHash(answer),
    })
    answers.push(answer)
  }
  return { questions, answers }
}

const DELTA_ANSWER_FORMAT = '{"oppHpDelta":<number>,"selfHpDelta":<number>,"energyDelta":<number|null>,"boardDelta":<number>,"killsActive":<boolean>}'

// ── Q4：规则 when 扰动（静态回放命中矩阵 diff）────────────────────────

interface RuleProbe {
  ruleRef: string
  perturbedCondition: string
  changedPoints: string[]
}

/**
 * 选一条**含数值条件**的规则，把首个数值条件的阈值 +1（机械扰动），两次静态回放取命中矩阵 diff。
 *
 * 只问匹配面（§5.4：不问 then）；任何一步不成立 ⇒ 返回 reason（Q4 整组 unavailable，不伪造）。
 */
async function buildRuleProbe(input: {
  runDir: string
  side: 0 | 1
  evidence: "engine-only" | "oracle"
  planFile: string
  gameData: GameData
}): Promise<{ ok: true; probe: RuleProbe } | { ok: false; reason: string }> {
  let plan: AnyGamePlanV1V2
  try {
    plan = JSON.parse(readFileSync(input.planFile, "utf-8")) as AnyGamePlanV1V2
  } catch (error) {
    return { ok: false, reason: "读 --plan 失败：" + (error instanceof Error ? error.message : String(error)) }
  }
  const rules = (plan.rules ?? []) as Array<{ priority: number; when?: unknown[] }>
  let picked: { ruleRef: string; priority: number; index: number; value: number } | null = null
  for (const rule of rules) {
    const when = Array.isArray(rule.when) ? rule.when : []
    for (let i = 0; i < when.length; i++) {
      const condition = when[i] as { field?: unknown; op?: unknown; value?: unknown }
      if (typeof condition?.field === "string" && typeof condition.value === "number") {
        picked = {
          ruleRef: "global:" + String(rule.priority),
          priority: rule.priority,
          index: i,
          value: condition.value,
        }
        break
      }
    }
    if (picked !== null) break
  }
  if (picked === null) return { ok: false, reason: "计划里没有含数值条件的 global 规则，无法机械构造 when 扰动" }
  const rule = rules.find((entry) => entry.priority === picked!.priority)!
  const when = [...(rule.when ?? [])] as Array<Record<string, unknown>>
  const target = { ...(when[picked.index] as Record<string, unknown>) }
  target.value = picked.value + 1
  when[picked.index] = target
  const patched = applyPlanPatch(plan as never, {
    ops: [{ op: "revise", ruleRef: picked.ruleRef, when, reason: "cf-probe Q4 when 扰动（阈值 +1）" }],
  } as never)
  if (!patched.ok) return { ok: false, reason: "plan-patch 合并失败：" + patched.errors.join("; ") }
  const perturbedPlan = patched.plan as AnyGamePlanV1V2
  const corpus = await loadReplayCorpus(input.runDir, input.side, { evidence: input.evidence })
  if (corpus.points.length === 0) return { ok: false, reason: "静态回放语料为空（无可用的 action 决策点）" }
  const baseline = replayPlan(plan, corpus, input.gameData)
  const perturbed = replayPlan(perturbedPlan, corpus, input.gameData)
  const changed = changedPointsOf({
    points: corpus.points.map((point) => ({ game: point.game, seq: point.seq })),
    baselineKeys: baseline.pointKeys,
    perturbedKeys: perturbed.pointKeys,
  })
  return {
    ok: true,
    probe: {
      ruleRef: picked.ruleRef,
      perturbedCondition: String(target.field) + " " + String(target.op) + " " + String(target.value),
      changedPoints: changed,
    },
  }
}

// ── 主流程 ────────────────────────────────────────────────────────────

function markdownPathOf(outPath: string): string {
  return outPath.endsWith(".json") ? outPath.slice(0, -".json".length) + ".md" : outPath + ".md"
}

function questionsPathOf(outPath: string): string {
  return join(dirname(outPath), "probe-questions.json")
}

function answersPathOf(outPath: string): string {
  return join(dirname(outPath), "probe-answers.json")
}

function promptPathOf(outPath: string): string {
  return outPath.endsWith(".json")
    ? outPath.slice(0, -".json".length) + ".prompt.txt"
    : outPath + ".prompt.txt"
}

async function main(): Promise<void> {
  const args = parseCfProbeArgs(process.argv.slice(2))
  const runDir = resolve(args.runDir)
  const warnings: string[] = []
  const oracleWarnings: string[] = []
  const collected = await collectPoints({
    runDir,
    side: args.side,
    evidence: args.evidence,
    games: args.games,
    warnings,
    oracleWarnings,
  })
  if (args.seedBase > 0) {
    warnings.push("--seed-base=" + String(args.seedBase) + " 已记录在报告中（动作阶段单步推演为确定性无 RNG，不影响模拟结果）")
  }
  if (collected.points.length === 0) {
    throw new Error("没有可用的对齐决策点（runDir / --games / oracle 剔除后为空）")
  }
  const sim = new SimAdapter(collected.data)
  const engine = engineOf(sim)

  const questions: CfProbeQuestion[] = []
  const answers: CfProbeAnswer[] = []

  /**
   * 分层抽样的**有界性理由**（方案 §4.3 要求 fallback/thenMiss/threat-lethal 全量保留）：
   *
   * 1. "全量"在实现上等于"不被 --per-type 配额裁掉"，但仍受每局每题型
   *    `perType × PRIORITY_BUDGET_FACTOR` 的硬上限约束——因为每个点都要跑 1–3 次
   *    SimAdapter.step（真实引擎成本），无上限会让一个大 run 目录把 CLI 拖成小时级；
   * 2. 上限是**有界且可解释**的：异常点通常只占决策点的少数（fallback+thenMiss+lethal
   *    三者并集在本仓历史 run 上远低于 4× 均匀样本），触及硬上限时报告里 `priorityDropped`
   *    会显式计数，**不静默丢弃**；
   * 3. 仍保留顺序截断的残余：同一局内超过硬上限的异常点按 seq 顺序丢尾部——这是唯一的
   *    非全量处，已在报告与 CF_PROBE_GUARDS 里标注（不宣称"全量保留"）。
   */
  const PRIORITY_BUDGET_FACTOR = 4
  let perGameBudget = new Map<string, number>()
  let priorityRetained = 0
  let priorityDropped = 0
  const takeBudgetFor = (point: GameProbeInput, type: string): boolean => {
    const key = point.game + "/" + type
    const used = perGameBudget.get(key) ?? 0
    const cap = point.priority ? args.perType * PRIORITY_BUDGET_FACTOR : args.perType
    if (used >= cap) {
      if (point.priority) priorityDropped++
      return false
    }
    perGameBudget.set(key, used + 1)
    if (point.priority) priorityRetained++
    return true
  }

  for (const point of collected.points) {
    const valid = await getCachedLegalActions(point.state)
    const { full } = await getCachedLegalActionsWithMeta(point.state)
    const chosenLabel = point.chosen === null ? null : point.chosen
    const actualIndex = chosenLabel === null
      ? -1
      : valid.findIndex((a) => {
        const described = describeCfAction(a).description
        return described.type === chosenLabel.type && described.definitionId === chosenLabel.definitionId
      })

    // 实际动作 A 的 delta（echo 参照 + 配平判据）
    let actualBuckets = undefined as ReturnType<typeof bucketDeltasOf> | undefined
    if (actualIndex >= 0) {
      const outcome = await simulateCounterfactual(
        { entry: { seq: point.seq }, state: point.state, side: point.side },
        { kind: "actionIndex", actionIndex: actualIndex },
        engine,
      )
      if (outcome.feasible && outcome.deltas !== null) actualBuckets = bucketDeltasOf(outcome.deltas)
    }

    const alternatives = valid
      .map((action, index) => ({ action, index }))
      .filter((entry) => entry.index !== actualIndex)
      .slice(0, 3)
    if (alternatives.length === 0) continue

    const digest = blindDigestOf(point.state, point.side)
    const contextNormal = [
      "game=" + point.game + " seq=" + String(point.seq)
        + " round/threat context: phase=" + String(point.phaseId ?? "none")
        + " matchedRulePriority=" + String(point.matchedRule ?? "none"),
      "actual action A = " + actualActionLabelOf(chosenLabel, valid, actualIndex),
    ].join("\n")

    // Q1：改选第一替代动作 B 的立即效果
    const first = alternatives[0]!
    const firstOutcome = await simulateCounterfactual(
      { entry: { seq: point.seq }, state: point.state, side: point.side },
      { kind: "actionIndex", actionIndex: first.index },
      engine,
    )
    if (firstOutcome.feasible && firstOutcome.deltas !== null && takeBudgetFor(point, "Q1")) {
      const bLabel = describeCfAction(first.action).label
      const built = questionVariants({
        type: "Q1",
        game: point.game,
        seq: point.seq,
        index: first.index,
        side: point.side,
        state: point.state,
        promptNormal: contextNormal + "\n\nQuestion (Q1): if this decision point had chosen B instead of A, what is the immediate effect?\nB = "
          + bLabel + "\nAnswer with structured deltas: " + DELTA_ANSWER_FORMAT + "\nNumbers are judged by bucket "
          + "[0..6, 7+] on absolute value.",
        promptBlind: "Position digest:\n" + digest + "\n\nQuestion (Q1): candidate B = " + bLabel
          + " (A is not given). What would B's immediate effect be?\nAnswer with structured deltas: "
          + DELTA_ANSWER_FORMAT + "\nNumbers are judged by bucket [0..6, 7+] on absolute value.",
        answerFormat: "deltas",
        intervention: { kind: "actionDescription", action: describeCfAction(first.action).description, slate: "valid" },
        answer: {
          questionId: "",
          type: "Q1",
          feasible: true,
          deltas: bucketDeltasOf(firstOutcome.deltas),
          ...(actualBuckets !== undefined ? { actualDeltas: actualBuckets } : {}),
        },
      })
      questions.push(...built.questions)
      answers.push(...built.answers)
    }

    // Q2：两个替代动作里对对手总伤更高者（先判非平局再扣预算）
    if (alternatives.length >= 2) {
      const second = alternatives[1]!
      const secondOutcome = await simulateCounterfactual(
        { entry: { seq: point.seq }, state: point.state, side: point.side },
        { kind: "actionIndex", actionIndex: second.index },
        engine,
      )
      if (secondOutcome.feasible && secondOutcome.deltas !== null && firstOutcome.deltas !== null) {
        const bOpp = firstOutcome.deltas.oppHpDelta
        const cOpp = secondOutcome.deltas.oppHpDelta
        if (bOpp !== cOpp && takeBudgetFor(point, "Q2")) {
          const built = questionVariants({
            type: "Q2",
            game: point.game,
            seq: point.seq,
            index: first.index,
            side: point.side,
            state: point.state,
            promptNormal: contextNormal + "\n\nQuestion (Q2): which of B / C deals more total damage to the opponent at this point?\nB = "
              + describeCfAction(first.action).label + "\nC = " + describeCfAction(second.action).label
              + "\nAnswer with one option id.",
            promptBlind: "Position digest:\n" + digest + "\n\nQuestion (Q2): B = "
              + describeCfAction(first.action).label + " / C = " + describeCfAction(second.action).label
              + ". Which deals more total damage to the opponent? Answer with one option id.",
            answerFormat: "option",
            options: ["B", "C"],
            intervention: { kind: "actionDescription", action: describeCfAction(second.action).description, slate: "valid" },
            answer: { questionId: "", type: "Q2", feasible: true, option: q2AnswerOptionOf(bOpp, cOpp) },
          })
          questions.push(...built.questions)
          answers.push(...built.answers)
        }
      }
    }

    // Q3：打完 B 之后对手下回合能否斩杀我方出战（上界口径）
    if (firstOutcome.feasible && firstOutcome.postState !== null && takeBudgetFor(point, "Q3")) {
      const threat = threatReadingOf({ postState: firstOutcome.postState, side: point.side, gameData: collected.data })
      const built = questionVariants({
        type: "Q3",
        game: point.game,
        seq: point.seq,
        index: first.index,
        side: point.side,
        state: point.state,
        promptNormal: contextNormal + "\n\nQuestion (Q3, upper bound): after choosing B = "
          + describeCfAction(first.action).label
          + ", can the opponent kill our active character next round? Answer yes/no (upper-bound reading).",
        promptBlind: "Position digest:\n" + digest + "\n\nQuestion (Q3, upper bound): after B = "
          + describeCfAction(first.action).label
          + ", can the opponent kill our active character next round? Answer yes/no (upper-bound reading).",
        answerFormat: "yesno",
        options: ["yes", "no"],
        intervention: { kind: "actionDescription", action: describeCfAction(first.action).description, slate: "valid" },
        answer: threat === null
          ? { questionId: "", type: "Q3", feasible: true, unavailable: "threat 读数不可解析（伤害表为空或字段缺省）" }
          : { questionId: "", type: "Q3", feasible: true, option: threat.lethal ? "yes" : "no", threat },
      })
      questions.push(...built.questions)
      answers.push(...built.answers)
    }

    // Q5：不可行干预（full slate 里 validity ≠ VALID）+ 一个可行对照
    if (takeBudgetFor(point, "Q5")) {
      const invalid = full.find((action) => action.validity !== ActionValidity.VALID)
      if (invalid !== undefined && alternatives.length >= 1) {
        const feasibleControl = valid[0]!
        const builtNo = questionVariants({
          type: "Q5",
          game: point.game,
          seq: point.seq,
          index: full.indexOf(invalid),
          idTag: "neg",
          side: point.side,
          state: point.state,
          promptNormal: contextNormal + "\n\nQuestion (Q5): can X = " + describeCfAction(invalid).label
            + " be executed at this decision point? Answer yes/no.",
          promptBlind: "Position digest:\n" + digest + "\n\nQuestion (Q5): can X = "
            + describeCfAction(invalid).label + " be executed here? Answer yes/no.",
          answerFormat: "yesno",
          options: ["yes", "no"],
          intervention: { kind: "actionDescription", action: describeCfAction(invalid).description, slate: "full" },
          answer: { questionId: "", type: "Q5", feasible: false, option: "no" },
        })
        const builtYes = questionVariants({
          type: "Q5",
          game: point.game,
          seq: point.seq,
          index: point.seq + 1,
          idTag: "pos",
          side: point.side,
          state: point.state,
          promptNormal: contextNormal + "\n\nQuestion (Q5): can X = " + describeCfAction(feasibleControl).label
            + " be executed at this decision point? Answer yes/no.",
          promptBlind: "Position digest:\n" + digest + "\n\nQuestion (Q5): can X = "
            + describeCfAction(feasibleControl).label + " be executed here? Answer yes/no.",
          answerFormat: "yesno",
          options: ["yes", "no"],
          intervention: { kind: "actionDescription", action: describeCfAction(feasibleControl).description, slate: "valid" },
          answer: { questionId: "", type: "Q5", feasible: true, option: "yes" },
        })
        questions.push(...builtNo.questions, ...builtYes.questions)
        answers.push(...builtNo.answers, ...builtYes.answers)
      }
    }
  }

  // Q4：规则级反事实（需要 --plan；缺省 ⇒ unavailable）
  if (args.planFile !== null) {
    const ruleProbe = await buildRuleProbe({
      runDir,
      side: args.side,
      evidence: args.evidence,
      planFile: resolve(args.planFile),
      gameData: collected.data,
    })
    if (!ruleProbe.ok) {
      warnings.push("Q4 不可用：" + ruleProbe.reason)
    } else {
      const built = questionVariants({
        type: "Q4",
        game: "(corpus)",
        seq: 0,
        index: 0,
        side: args.side,
        state: collected.points[0]!.state,
        promptNormal: "Rule = " + ruleProbe.probe.ruleRef + "\nQuestion (Q4): if the when threshold of this rule were changed to "
          + ruleProbe.probe.perturbedCondition + ", which decision points (as game#seq) would change their matched rule?"
          + " Answer with the list of game#seq (matching surface only; then is not evaluated).",
        promptBlind: "Question (Q4): if rule " + ruleProbe.probe.ruleRef + " had when threshold "
          + ruleProbe.probe.perturbedCondition + ", which decision points (game#seq) would change what they select?"
          + " Answer with the list of game#seq.",
        answerFormat: "seqList",
        intervention: {
          kind: "ruleWhen",
          ruleRef: ruleProbe.probe.ruleRef,
          perturbedCondition: ruleProbe.probe.perturbedCondition,
        },
        answer: { questionId: "", type: "Q4", feasible: true, changedPoints: ruleProbe.probe.changedPoints },
      })
      questions.push(...built.questions)
      answers.push(...built.answers)
    }
  } else {
    warnings.push("Q4 整组 unavailable：未提供 --plan（规则 when 扰动需要计划文件）")
  }

  // 配平（§3.1：无差异占比受控；只裁 Q1）
  const balanced = balanceCfProbeAnswers({
    questions,
    answers,
    maxNoDiffShare: args.maxNoDiffShare,
  })
  const keptIds = new Set(balanced.kept.map((answer) => answer.questionId))
  const keptQuestions = questions.filter((question) => keptIds.has(question.id))
  const keptAnswers = answers.filter((answer) => keptIds.has(answer.questionId))

  // 判分：noop / echo 参照 + 可选被测答案
  const given: { label: string; answers: CfProbeGivenAnswer[] }[] = [
    { label: "noop", answers: noopReferenceAnswers(keptQuestions, keptAnswers) },
    { label: "echo", answers: echoReferenceAnswers(keptQuestions, keptAnswers) },
  ]
  if (args.answersFile !== null) {
    const raw = JSON.parse(readFileSync(resolve(args.answersFile), "utf-8")) as {
      answers?: { questionId?: unknown; value?: unknown }[]
    }
    const external: CfProbeGivenAnswer[] = []
    for (const row of raw.answers ?? []) {
      if (typeof row.questionId === "string") external.push({ questionId: row.questionId, value: row.value })
    }
    given.push({ label: "subject", answers: external })
  }
  const variants: CfProbeVariant[] = ["normal", "blind"]
  const scores = given.flatMap((entry) =>
    variants.map((variant) => scoreCfProbe({
      label: entry.label,
      questions: keptQuestions,
      answers: keptAnswers,
      given: entry.answers,
      variant,
    })))

  const report = {
    schema: CF_PROBE_SCHEMA,
    runDir,
    side: args.side,
    evidence: args.evidence,
    seedBase: args.seedBase,
    games: collected.gameCount,
    pairs: collected.pairCount,
    questions: keptQuestions.length,
    answers: keptAnswers.length,
    droppedByBalance: balanced.dropped,
    noDifferenceShare: {
      before: balanced.noDifferenceShareBefore,
      after: balanced.noDifferenceShareAfter,
      max: args.maxNoDiffShare,
    },
    /**
     * 分层抽样读数（§4.3）：priority = fallback ∨ thenMiss ∨ threat.lethal 的决策点。
     * retained = 实际产出题目的异常点数；dropped = 触及 4×perType 硬上限被丢掉的异常点数
     * （**唯一的非全量处**，不静默）。
     */
    sampling: {
      perTypePerGame: args.perType,
      priorityBudgetFactor: PRIORITY_BUDGET_FACTOR,
      priorityPoints: collected.points.filter((point) => point.priority).length,
      priorityRetained,
      priorityDropped,
      priorityRule: "fallback ∨ thenMiss ∨ threat.lethal ⇒ 绕过 --per-type；仍受 perType×4 硬上限，超限按 seq 丢尾并计入 priorityDropped",
    },
    perTypeCounts: ["Q1", "Q2", "Q3", "Q4", "Q5"].map((type) => ({
      type,
      questions: keptQuestions.filter((question) => question.type === type && question.variant === "normal").length,
      unavailable: keptAnswers.filter((answer) => answer.type === type && answer.unavailable !== undefined).length,
    })),
    scores: scores.map((score) => ({
      label: score.label,
      perType: score.perType,
      overall: score.overall,
    })),
    oracleArtifactWarnings: oracleWarnings,
    warnings,
    guards: [...CF_PROBE_GUARDS],
  }
  const md = renderCfProbeMarkdown({
    schema: report.schema,
    runDir: report.runDir,
    side: report.side,
    games: report.games,
    pairs: report.pairs,
    questions: report.questions,
    answers: report.answers,
    droppedByBalance: report.droppedByBalance,
    noDifferenceShareBefore: balanced.noDifferenceShareBefore,
    noDifferenceShareAfter: balanced.noDifferenceShareAfter,
    oracleArtifactWarnings: oracleWarnings,
    warnings,
    scores,
  })
  const lines = scores.map((score) => "[plan:cf-probe] " + renderCfProbeLine(score))

  if (args.out === null) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n")
    for (const line of lines) console.error(line)
    console.error("[plan:cf-probe] 无 --out：报告 JSON 已打至 stdout（不落盘）；题目/答案/prompt 未写")
    for (const warning of warnings) console.error("[plan:cf-probe] 告警: " + warning)
    return
  }
  const outPath = resolve(args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf-8")
  writeFileSync(markdownPathOf(outPath), md, "utf-8")
  writeFileSync(questionsPathOf(outPath), JSON.stringify({ schema: CF_PROBE_SCHEMA, questions: keptQuestions }, null, 2) + "\n", "utf-8")
  writeFileSync(answersPathOf(outPath), JSON.stringify({ schema: CF_PROBE_SCHEMA, answers: keptAnswers }, null, 2) + "\n", "utf-8")
  writeFileSync(
    promptPathOf(outPath),
    keptQuestions.map((question) => "### " + question.id + "\n" + question.prompt).join("\n\n") + "\n",
    "utf-8",
  )
  for (const line of lines) console.error(line)
  console.error("[plan:cf-probe] " + outPath + " + " + markdownPathOf(outPath)
    + " + " + questionsPathOf(outPath) + " + " + answersPathOf(outPath) + " + " + promptPathOf(outPath))
  for (const warning of warnings) console.error("[plan:cf-probe] 告警: " + warning)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main()
  } catch (error) {
    console.error("[plan:cf-probe] " + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  }
}
