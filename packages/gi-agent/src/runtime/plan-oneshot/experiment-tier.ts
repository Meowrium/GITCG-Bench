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
 * experiment-tier —— **T0–T3 成本分层与前置闸**（纯函数、零 IO）。
 *
 * 两个人类实验编排器（`scripts/ops/route-opening-human-hypotheses-*` 与
 * `scripts/ops/route-opening-composite-human-*`）共用本模块，避免两处各写一份分层判定：
 *
 * - T0 = 单测 / 类型检查 / 身份与预注册静态校验（零对局）；
 * - T1 = 单 unit、16 对种子的候选臂（evidence 16 + candidate 16，零 LLM）；
 * - T2 = 三对手各 100 局 held-out（新种子阶梯，零 LLM）；
 * - T3 = 跨对手读数（T2 逐对手，不合并成单一口径）与跨模型臂（每个模型臂复跑 T1+T2，
 *   LLM 起草预算按臂声明）。
 *
 * 纪律（提案 P2-9）：
 * - **不得跳层**：T2 需要每个 unit 的 T1 已正向且候选已冻结；T3 还需要 T2 已完成；
 * - **跨模型臂**必须等单模型正向改写**已复现**（确认期 T1 正向）后再开，否则归因混淆；
 * - 每一层都把本层成本（games / LLM 会话 / tokens）与预算写进产物；
 * - 缺省不分层（`tier = null`）= 旧单阶段：不加任何新约束、不改变旧输入的校验与 argv。
 *
 * 纯函数只接受编排器读出的**事实**（不读盘）：T1 正向、候选冻结、T2 局数、单模型复现。
 */

import { seedLadderOf, seedOverlapOf } from "./opening-prereg.js"
import { seedPoolReservationErrors, type SeedPoolReservation, type SeedPoolsV1 } from "./seed-pools.js"

/** 分层闭集（顺序即层级） */
export const EXPERIMENT_TIERS = ["T0", "T1", "T2", "T3"] as const
export type ExperimentTier = (typeof EXPERIMENT_TIERS)[number]

/** T2 固定口径（提案 P2-9）：三对手、每对手 100 局 */
export const EXPERIMENT_T2_OPPONENTS = 3
export const EXPERIMENT_T2_GAMES_PER_OPPONENT = 100

/** 每个 T2 对手的种子阶梯间隔（100 局 < 1000 ⇒ 对手之间阶梯不相交） */
export const EXPERIMENT_T2_SEED_STRIDE = 1000

/** 每层语义（报告与错误文案共用，保持一句话可核对） */
export const EXPERIMENT_TIER_LABELS: Record<ExperimentTier, string> = {
  T0: "静态层：单测 / 类型检查 / 身份与预注册校验（零对局）",
  T1: "单 unit 候选臂：16 对种子（evidence 16 + candidate 16，零 LLM）",
  T2: "三对手 held-out：每对手 100 局（新种子阶梯，零 LLM）",
  T3: "跨对手与跨模型：T2 逐对手读数 + 每个模型臂复跑 T1/T2",
}

/** 分层纪律的固定文案（报告脚注与错误信息同源） */
export const EXPERIMENT_TIER_NOTES = {
  noSkip: "未满足前置不得跳层：T1 未正向不得进 T2，T2 未完成不得进 T3",
  crossModel: "跨模型臂在单模型正向改写已复现（确认期 T1 正向）后才开；否则归因混淆",
  cost: "每层产物写明本层用了多少局与多少 token；未声明的 LLM 预算按 0 计并标注 undeclared",
} as const

/** `--tier=<value>` 解析（非法值即抛，编排器在写盘/开跑前退出） */
export function parseExperimentTierFlag(value: string): ExperimentTier {
  for (const tier of EXPERIMENT_TIERS) {
    if (value === tier) return tier
  }
  throw new Error(`--tier 只接受 ${EXPERIMENT_TIERS.join("|")}（得到 ${value}）`)
}

/** 纯函数：层级序号（T0 = 0）；用于"是否在更低层"的文案 */
export function experimentTierIndex(tier: ExperimentTier): number {
  return EXPERIMENT_TIERS.indexOf(tier)
}

// ── 成本 ────────────────────────────────────────────────────────────

/**
 * 一条成本预算。
 *
 * `tokens` 是**声明预算**，不是计量：编排器自身是零 LLM 路径（T1/T2 恒 0），
 * T3 的跨模型起草发生在编排器之外，只能按臂声明。
 */
export interface ExperimentTierCost {
  tier: ExperimentTier
  /** 本层计划对局总数（跨 unit 汇总） */
  games: number
  /** 编排器自身调用的 LLM 会话数（零 LLM 路径恒 0） */
  llmSessions: number
  /** 本层声明的 LLM token 预算 */
  tokens: number
  /** 成本来源：static = 无对局；derived = 由 unit/对手/局数算出；declared = 配置声明 */
  source: "static" | "derived" | "declared"
  /** token 预算未声明（按 0 计，只用于展示缺口） */
  undeclaredTokens: boolean
  /** 计费口径（一行可核对） */
  basis: string
}

/** 跨模型臂声明（T3；`tokensPerArm` 是声明预算，不是计量） */
export interface ExperimentTierCrossModelArm {
  model: string
  /** 该臂的候选计划（另一模型起草）；执行时逐对手复跑 held-out */
  planFile?: string
  planId?: string
  tokensPerArm: number
}

/** 成本计算的输入（全部来自配置/unit 事实） */
export interface ExperimentTierCostInput {
  unitCount: number
  /** T1 每 unit 每臂局数（= 预注册 games，通常 16） */
  gamesPerArm: number
  crossModelArms?: readonly ExperimentTierCrossModelArm[] | null
  /** 显式声明的 token 预算（缺省 = 未声明） */
  declaredTokens?: { T1?: number; T2?: number } | null
}

function declaredTokenOf(value: number | undefined): { tokens: number; undeclared: boolean } {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return { tokens: value, undeclared: false }
  return { tokens: 0, undeclared: true }
}

/**
 * 纯函数：一层 → 成本预算。
 *
 * - T0：0 局 / 0 token；
 * - T1：`unitCount × gamesPerArm × 2`（evidence + candidate 臂；baseline 复用 evidence）；
 * - T2：`unitCount × 3 对手 × 100 局`；
 * - T3：跨对手复用 T2 读数（0 新对局）+ 每个模型臂复跑 `T1 + T2` 局数；
 *   token 预算 = 各臂 `tokensPerArm` 之和。
 */
export function experimentTierCostOf(tier: ExperimentTier, input: ExperimentTierCostInput): ExperimentTierCost {
  const units = Math.max(0, input.unitCount)
  const perArm = Math.max(0, input.gamesPerArm)
  if (tier === "T0") {
    return {
      tier,
      games: 0,
      llmSessions: 0,
      tokens: 0,
      source: "static",
      undeclaredTokens: false,
      basis: "零对局：单测 + 类型检查 + 身份/预注册静态校验",
    }
  }
  if (tier === "T1") {
    const tokens = declaredTokenOf(input.declaredTokens?.T1)
    return {
      tier,
      games: units * perArm * 2,
      llmSessions: 0,
      tokens: tokens.tokens,
      source: "derived",
      undeclaredTokens: tokens.undeclared,
      basis: `${units} unit × (${perArm} evidence + ${perArm} candidate) 局；probe 是零 LLM 路径`,
    }
  }
  if (tier === "T2") {
    const tokens = declaredTokenOf(input.declaredTokens?.T2)
    return {
      tier,
      games: units * EXPERIMENT_T2_OPPONENTS * EXPERIMENT_T2_GAMES_PER_OPPONENT,
      llmSessions: 0,
      tokens: tokens.tokens,
      source: "derived",
      undeclaredTokens: tokens.undeclared,
      basis: `${units} unit × ${EXPERIMENT_T2_OPPONENTS} 对手 × ${EXPERIMENT_T2_GAMES_PER_OPPONENT} 局；held-out 是零 LLM 路径`,
    }
  }
  const arms = input.crossModelArms ?? []
  const perArmGames = perArm * 2 + EXPERIMENT_T2_OPPONENTS * EXPERIMENT_T2_GAMES_PER_OPPONENT
  const armTokens = arms.reduce((sum, arm) => sum + (Number.isFinite(arm.tokensPerArm) ? Math.max(0, arm.tokensPerArm) : 0), 0)
  const undeclared = arms.length === 0
    || arms.some((arm) => !(typeof arm.tokensPerArm === "number" && Number.isFinite(arm.tokensPerArm) && arm.tokensPerArm >= 0))
  return {
    tier,
    games: arms.length * units * perArmGames,
    llmSessions: 0,
    tokens: armTokens,
    source: "declared",
    undeclaredTokens: undeclared,
    basis: arms.length === 0
      ? "跨模型臂未声明：预算 0（先声明 tiers.crossModel 才能进 T3 的跨模型轴）"
      : `${arms.length} 模型臂 × ${units} unit × (${perArm * 2} T1 + ${EXPERIMENT_T2_OPPONENTS * EXPERIMENT_T2_GAMES_PER_OPPONENT} T2) 局；`
        + `跨对手复用 T2 读数；token = 声明预算 Σ tokensPerArm`,
  }
}

/** 纯函数：成本 → 一行可核对文案 */
export function experimentTierCostLineOf(cost: ExperimentTierCost): string {
  const tokens = cost.source === "static"
    ? "0 tokens (no LLM)"
    : (cost.undeclaredTokens ? `${cost.tokens} tokens (undeclared)` : `${cost.tokens} tokens (declared)`)
  return `${cost.tier}: ${cost.games} games · ${cost.llmSessions} LLM sessions · ${tokens} — ${cost.basis}`
}

/** 纯函数：**全部四层**的预算行（verify / dry-run 打印用） */
export function experimentTierBudgetLinesOf(input: ExperimentTierCostInput): string[] {
  return EXPERIMENT_TIERS.map((tier) => `[budget] ${experimentTierCostLineOf(experimentTierCostOf(tier, input))}`)
}

// ── held-out 种子阶梯（T2/T3 共用计算） ─────────────────────────────

/** 纯函数：第 i 个 T2 对手的种子阶梯起点（对手之间不相交） */
export function heldoutSeedBaseOf(seedBase: number, opponentIndex: number): number {
  return seedBase + opponentIndex * EXPERIMENT_T2_SEED_STRIDE
}

/** 纯函数：T2/T3 每个对手的种子阶梯（对手数 × gamesPerOpponent） */
export function heldoutSeedLaddersOf(input: {
  seedBase: number
  opponents: number
  gamesPerOpponent: number
}): { opponentIndex: number; seedBase: number; seeds: number[] }[] {
  const out: { opponentIndex: number; seedBase: number; seeds: number[] }[] = []
  for (let index = 0; index < Math.max(0, input.opponents); index++) {
    const base = heldoutSeedBaseOf(input.seedBase, index)
    out.push({ opponentIndex: index, seedBase: base, seeds: seedLadderOf(base, input.gamesPerOpponent) })
  }
  return out
}

/** 纯函数：T2/T3 全部 held-out 种子（重叠检查用） */
export function allHeldoutSeedsOf(input: {
  seedBase: number
  opponents: number
  gamesPerOpponent: number
}): number[] {
  return [...new Set(heldoutSeedLaddersOf(input).flatMap((ladder) => ladder.seeds))].sort((a, b) => a - b)
}

/**
 * 纯函数：held-out 种子与**已用过的种子**（T1 阶梯 / 探索期实际种子）重叠检查。
 * 重叠即拒绝：held-out 必须是没跑过的新阶梯。
 */
export function heldoutSeedErrorsOf(input: {
  seedBase: number
  opponents: number
  gamesPerOpponent: number
  usedSeeds: readonly number[]
  usedLabel: string
}): string[] {
  const errors: string[] = []
  if (!Number.isInteger(input.seedBase) || input.seedBase < 0 || input.seedBase % 100 !== 0) {
    errors.push(`held-out seedBase=${String(input.seedBase)} 必须是非负整数且为 100 的倍数（阶梯口径）`)
    return errors
  }
  if (!Number.isInteger(input.gamesPerOpponent) || input.gamesPerOpponent !== EXPERIMENT_T2_GAMES_PER_OPPONENT) {
    errors.push(`held-out 每对手局数必须是 ${EXPERIMENT_T2_GAMES_PER_OPPONENT}（得到 ${String(input.gamesPerOpponent)}）`)
  }
  if (input.opponents !== EXPERIMENT_T2_OPPONENTS) {
    errors.push(`held-out 对手数必须是 ${EXPERIMENT_T2_OPPONENTS}（得到 ${String(input.opponents)}）`)
  }
  if (errors.length > 0) return errors
  const seeds = allHeldoutSeedsOf(input)
  const overlap = seedOverlapOf(input.usedSeeds, seeds)
  if (overlap.length > 0) {
    const shown = overlap.slice(0, 8).join(",")
    errors.push(
      `held-out 种子与${input.usedLabel}重叠（${shown}${overlap.length > 8 ? `…（共 ${overlap.length} 个）` : ""}）：`
      + "T2/T3 必须用没跑过的新阶梯",
    )
  }
  return errors
}

// ── 前置闸 ──────────────────────────────────────────────────────────

/** 单个 unit 的分层事实（由编排器从产物读出；纯函数只据此判定） */
export interface ExperimentTierUnitFacts {
  unitId: string
  /** T1 候选臂是否正向（gate 通过）；null = 没有读数（未运行） */
  t1Positive: boolean | null
  /** **T1 实际配对局数**（probe 候选臂 `pairedN`/`flipGate.total`；0 = 无读数）。
   *  gate 通过不等于样本达标：8 局不能进 T2/T3，必须达到 `gamesPerArm`（预注册局数）。 */
  t1Games: number
  /** T1 读数说明（flip/verdict/favourable/局数一行） */
  t1Detail: string
  /** 候选字节是否已冻结（确认期冻结记录 / 复合冻结计划） */
  candidateFrozen: boolean
  /** 候选冻结说明（记录文件或缺失原因） */
  candidateDetail: string
  /** 本 unit 的 T2 held-out 实际总局数（未跑 = 0；仅用于展示，完成判定看逐对手） */
  t2Games: number
  /** **T2 逐对手实际局数**：完成判定要求恰好 3 个对手、各 100 局。
   *  只有总数（1×300 / 6×50 / totals-only）一律不通过。 */
  t2Opponents: readonly { id: string; games: number }[]
  /** T2 读数说明（逐对手局数；未跑给原因） */
  t2Detail: string
  /** 单模型正向改写是否已在确认期复现；null = 未运行 */
  singleModelPositiveReproduced: boolean | null
  /** **确认期复现的实际配对局数**（达到 `gamesPerArm` 才算复现） */
  reproductionGames: number
  /** 复现读数说明（gate/局数/来源） */
  reproductionDetail: string
}

/** 分层校验的输入（全部由编排器从 CLI / 配置 / 产物读出） */
export interface ExperimentTierContext {
  tier: ExperimentTier
  stage: "verify" | "run"
  /** T0 静态层是否通过（编排器的身份/预注册/预算校验无错误） */
  staticVerified: boolean
  /** T1 每 unit 每臂局数 */
  gamesPerArm: number
  /** T2 声明（对手数/每对手局数；declared = 配置是否声明了 held-out 对手集） */
  t2: { declared: boolean; opponents: number; gamesPerOpponent: number }
  /** T3 跨模型臂（null/空 = 未声明） */
  crossModelArms: readonly ExperimentTierCrossModelArm[] | null
  facts: readonly ExperimentTierUnitFacts[]
  declaredTokens?: { T1?: number; T2?: number } | null
  /**
   * 可选；seed-pools/1。给出时把 T1/T2 会用的种子与池 raw+六路派生值做预留审计。
   * 旧输入不传 = legacy，不启用。
   */
  seedPools?: SeedPoolsV1 | null
  /** 可选；T1 种子阶梯起点（给出且 seedPools 启用时自动纳入预留审计） */
  t1SeedBase?: number
  /** 可选；T2 每对手 held-out 阶梯起点（给出且 seedPools 启用时自动纳入预留审计） */
  heldoutSeedBase?: number
  /** 可选；编排器直接提供的预留种子清单（与上面自动推导的合并） */
  reservations?: readonly SeedPoolReservation[]
}

/** 一条前置条件 */
export interface ExperimentTierPrerequisite {
  /** 该前置属于哪一层 */
  layer: ExperimentTier
  name: string
  satisfied: boolean
  /** 读数/缺失原因（失败时必须可核对） */
  detail: string
}

/** 纯函数：预注册的 T1 每臂局数（非正数 = 配置不可用，任何样本都不达标） */
function expectedT1GamesOf(ctx: ExperimentTierContext): number {
  return Number.isInteger(ctx.gamesPerArm) && ctx.gamesPerArm > 0 ? ctx.gamesPerArm : 0
}

function t1SampleTextOf(fact: ExperimentTierUnitFacts, expected: number): string {
  return `${fact.t1Games}/${expected} 配对`
}

/** 纯函数：T1 是否达标 = gate 正向 **且** 实际配对局数达到预注册样本（8 局不算） */
export function experimentTierT1SatisfiedOf(fact: ExperimentTierUnitFacts, expectedGames: number): boolean {
  return fact.t1Positive === true && expectedGames > 0 && fact.t1Games >= expectedGames
}

/** 纯函数：T2 是否完成 = 恰好 3 个对手、各 100 局（总数 300 不算） */
export function experimentTierT2CompletedOf(fact: ExperimentTierUnitFacts): boolean {
  return fact.t2Opponents.length === EXPERIMENT_T2_OPPONENTS
    && fact.t2Opponents.every((opponent) => opponent.games === EXPERIMENT_T2_GAMES_PER_OPPONENT)
}

/** 纯函数：确认期复现是否达标 = gate 正向 **且** 实际配对局数达到预注册样本 */
export function experimentTierReproductionSatisfiedOf(fact: ExperimentTierUnitFacts, expectedGames: number): boolean {
  return fact.singleModelPositiveReproduced === true && expectedGames > 0 && fact.reproductionGames >= expectedGames
}

function t2CompletionDetailOf(fact: ExperimentTierUnitFacts): string {
  const perOpponent = fact.t2Opponents.map((opponent) => `${opponent.id} ${opponent.games}`).join(", ")
  if (fact.t2Opponents.length === 0) {
    return `${fact.t2Detail}；缺逐对手记录（totals-only 不算完成）`
  }
  if (fact.t2Opponents.length !== EXPERIMENT_T2_OPPONENTS) {
    return `逐对手 ${fact.t2Opponents.length} 个（要求恰好 ${EXPERIMENT_T2_OPPONENTS} 个）：${perOpponent}；合计 ${fact.t2Games} 局`
  }
  const badGames = fact.t2Opponents.filter((opponent) => opponent.games !== EXPERIMENT_T2_GAMES_PER_OPPONENT)
  if (badGames.length > 0) {
    return `逐对手局数 ${perOpponent}（要求各 ${EXPERIMENT_T2_GAMES_PER_OPPONENT} 局）；合计 ${fact.t2Games} 局`
  }
  return `${perOpponent}（合计 ${fact.t2Games} 局）`
}

/**
 * 纯函数：目标层需要的**全部**前置（含更低层）。
 *
 * 低层前置单独列出，错误文案据此区分"未运行"与"已跑但未正向/样本不足"。
 * 样本口径：T1 与确认期复现都要求实际配对局数 ≥ 预注册 `gamesPerArm`（8 局不能进 T2/T3）；
 * T2 完成要求逐对手恰好 3×100，**总数通过不等于完成**（1×300 / 6×50 / totals-only 都拒绝）。
 */
export function experimentTierPrerequisitesOf(ctx: ExperimentTierContext): ExperimentTierPrerequisite[] {
  const out: ExperimentTierPrerequisite[] = [
    {
      layer: "T0",
      name: "静态校验",
      satisfied: ctx.staticVerified,
      detail: ctx.staticVerified
        ? "身份/预注册/预算校验通过"
        : "身份/预注册/预算校验未通过（先修静态层）",
    },
  ]
  if (ctx.tier === "T0") return out
  if (ctx.tier === "T1") return out
  const expectedT1 = expectedT1GamesOf(ctx)
  for (const fact of ctx.facts) {
    const t1PositiveEnough = experimentTierT1SatisfiedOf(fact, expectedT1)
    const sampleShort = fact.t1Positive === true && fact.t1Games < expectedT1
    out.push({
      layer: "T1",
      name: `unit ${fact.unitId}: T1 正向（预注册 ${expectedT1} 配对）`,
      satisfied: t1PositiveEnough,
      detail: sampleShort
        ? `${fact.t1Detail}；样本不足：${t1SampleTextOf(fact, expectedT1)}（gate 通过不算达标，8 局不能进 T2/T3）`
        : fact.t1Detail,
    })
    out.push({
      layer: "T1",
      name: `unit ${fact.unitId}: 候选已冻结`,
      satisfied: fact.candidateFrozen,
      detail: fact.candidateDetail,
    })
  }
  const t2Declared = ctx.t2.declared
    && ctx.t2.opponents === EXPERIMENT_T2_OPPONENTS
    && ctx.t2.gamesPerOpponent === EXPERIMENT_T2_GAMES_PER_OPPONENT
  out.push({
    layer: "T2",
    name: "held-out 对手集声明",
    satisfied: t2Declared,
    detail: t2Declared
      ? `${ctx.t2.opponents} 对手 × ${ctx.t2.gamesPerOpponent} 局（配置已声明）`
      : `需要配置声明 ${EXPERIMENT_T2_OPPONENTS} 个 held-out 对手、每对手 ${EXPERIMENT_T2_GAMES_PER_OPPONENT} 局`
          + `（当前 declared=${String(ctx.t2.declared)}，${ctx.t2.opponents}×${ctx.t2.gamesPerOpponent}）`,
  })
  if (ctx.tier === "T2") return out
  for (const fact of ctx.facts) {
    out.push({
      layer: "T2",
      name: `unit ${fact.unitId}: T2 held-out 完成（${EXPERIMENT_T2_OPPONENTS} 对手 × ${EXPERIMENT_T2_GAMES_PER_OPPONENT} 局）`,
      satisfied: experimentTierT2CompletedOf(fact),
      detail: t2CompletionDetailOf(fact),
    })
  }
  const arms = ctx.crossModelArms ?? []
  out.push({
    layer: "T3",
    name: "跨模型臂声明",
    satisfied: arms.length > 0,
    detail: arms.length > 0
      ? `${arms.length} 个模型臂：${arms.map((arm) => arm.model).join(",")}`
      : "T3 的跨模型轴需要配置声明 tiers.crossModel（另一模型起草的候选计划）",
  })
  for (const fact of ctx.facts) {
    const reproducedEnough = experimentTierReproductionSatisfiedOf(fact, expectedT1)
    const sampleShort = fact.singleModelPositiveReproduced === true && fact.reproductionGames < expectedT1
    out.push({
      layer: "T3",
      name: `unit ${fact.unitId}: 单模型正向改写已复现（预注册 ${expectedT1} 配对）`,
      satisfied: reproducedEnough,
      detail: sampleShort
        ? `${fact.reproductionDetail}；样本不足：${fact.reproductionGames}/${expectedT1} 配对（gate 通过不算复现）`
        : fact.reproductionDetail,
    })
  }
  return out
}

/**
 * 纯函数：分层纪律校验（空数组 = 可以开跑/可以校验通过）。
 *
 * 失败文案必须点名"拒绝跳层"，让 `--tier=T3` 在 T1 未正向时**在任何新对局之前**退出。
 */
export function experimentTierErrorsOf(ctx: ExperimentTierContext): string[] {
  const errors: string[] = []
  if (ctx.stage === "run" && ctx.tier === "T0") {
    errors.push("T0 是单测/静态层，不跑对局：用 --stage=verify（或改用 --tier=T1 开跑）")
  }
  for (const prerequisite of experimentTierPrerequisitesOf(ctx)) {
    if (prerequisite.satisfied) continue
    if (prerequisite.layer === "T0") {
      errors.push(`${prerequisite.layer} 静态层未通过：${prerequisite.name}（${prerequisite.detail}）`)
      continue
    }
    if (prerequisite.layer !== ctx.tier) {
      errors.push(
        `拒绝进入 ${ctx.tier}：${prerequisite.name} 未满足（${prerequisite.detail}）；`
        + `未满足 ${prerequisite.layer} 前置不得跳层`,
      )
      continue
    }
    errors.push(
      `${ctx.tier} 前置未满足：${prerequisite.name}（${prerequisite.detail}）`
      + (prerequisite.layer === "T3" ? `；${EXPERIMENT_TIER_NOTES.crossModel}` : ""),
    )
  }
  if (ctx.tier === "T3") {
    const arms = ctx.crossModelArms ?? []
    for (const arm of arms) {
      if (!(typeof arm.tokensPerArm === "number" && Number.isFinite(arm.tokensPerArm) && arm.tokensPerArm >= 0)) {
        errors.push(`T3 跨模型臂 ${arm.model}: tokensPerArm 必须是声明的非负整数（token 预算不能留空）`)
      }
    }
  }
  if (ctx.seedPools) {
    // 启用 seed-pools 时，T1/T2 会用的 raw seed 与池 raw+六路派生值做预留审计。
    const reservations: SeedPoolReservation[] = [...(ctx.reservations ?? [])]
    if (ctx.t1SeedBase !== undefined) {
      reservations.push({ label: "experiment-tier:T1", seeds: seedLadderOf(ctx.t1SeedBase, ctx.gamesPerArm) })
    }
    if (ctx.heldoutSeedBase !== undefined && Number.isInteger(ctx.t2.opponents) && Number.isInteger(ctx.t2.gamesPerOpponent)) {
      reservations.push({
        label: "experiment-tier:T2-heldout",
        seeds: allHeldoutSeedsOf({
          seedBase: ctx.heldoutSeedBase,
          opponents: ctx.t2.opponents,
          gamesPerOpponent: ctx.t2.gamesPerOpponent,
        }),
      })
    }
    errors.push(...seedPoolReservationErrors(ctx.seedPools, reservations))
  }
  return errors
}

// ── 报告记录 ────────────────────────────────────────────────────────

/** 一层运行/校验的产物记录（unit.json / run-state.json / RUN-REPORT v2 共用口径） */
export interface ExperimentTierReport {
  tier: ExperimentTier
  stage: "verify" | "run"
  /** 本层声明预算（games / llmSessions / tokens） */
  budget: { games: number; llmSessions: number; tokens: number }
  /** 本层实际用于本层的局数与**实测** LLM 用量（零 LLM 路径恒 0） */
  used: { games: number; llmSessions: number; tokens: number; tokensSource: "measured" }
  /** 成本口径（与预算同源） */
  cost: ExperimentTierCost
  prerequisites: ExperimentTierPrerequisite[]
  /** 本编排器这次不跑的更高层（T0→[T1,T2,T3]……T3→[]） */
  notRunHere: ExperimentTier[]
  /** 固定纪律文案（报告脚注） */
  notes: string[]
}

/** 纯函数：分层校验输入 + 本层实际局数 → 产物记录（与校验同源，不另算一份） */
export function experimentTierReportOf(
  ctx: ExperimentTierContext,
  used?: { games?: number; llmSessions?: number; tokens?: number },
): ExperimentTierReport {
  const cost = experimentTierCostOf(ctx.tier, {
    unitCount: ctx.facts.length,
    gamesPerArm: ctx.gamesPerArm,
    crossModelArms: ctx.crossModelArms,
    declaredTokens: ctx.declaredTokens,
  })
  const index = experimentTierIndex(ctx.tier)
  return {
    tier: ctx.tier,
    stage: ctx.stage,
    budget: { games: cost.games, llmSessions: cost.llmSessions, tokens: cost.tokens },
    used: {
      games: used?.games ?? 0,
      llmSessions: used?.llmSessions ?? 0,
      tokens: used?.tokens ?? 0,
      tokensSource: "measured",
    },
    cost,
    prerequisites: experimentTierPrerequisitesOf(ctx),
    notRunHere: EXPERIMENT_TIERS.slice(index + 1),
    notes: [EXPERIMENT_TIER_NOTES.noSkip, EXPERIMENT_TIER_NOTES.crossModel, EXPERIMENT_TIER_NOTES.cost],
  }
}

/** 纯函数：分层记录 → 多行文案（verify / dry-run / console 共用） */
export function experimentTierLinesOf(report: ExperimentTierReport): string[] {
  const lines: string[] = []
  lines.push(`[budget] ${experimentTierCostLineOf(report.cost)}`)
  lines.push(
    `used: ${report.used.games} games · ${report.used.llmSessions} LLM sessions · `
    + `${report.used.tokens} tokens (measured；零 LLM 路径恒 0)`,
  )
  for (const prerequisite of report.prerequisites) {
    lines.push(
      `prerequisite ${prerequisite.satisfied ? "PASS" : "FAIL"} [${prerequisite.layer}] `
      + `${prerequisite.name}: ${prerequisite.detail}`,
    )
  }
  if (report.notRunHere.length > 0) lines.push(`not-run here: ${report.notRunHere.join(",")}`)
  return lines
}
