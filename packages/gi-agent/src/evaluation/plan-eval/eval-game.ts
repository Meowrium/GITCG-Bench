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
 * plan-eval 核心逻辑（可复用导出；CLI 在 cli/run-plan-eval.ts）。
 *
 * 对齐方式：trace 条目的 stateSignature（决策时刻本侧玩家视角规范化 JSON）
 * ↔ state log 暂停点 exposeState(side, state) 重算签名，精确匹配。
 * 规则归因键：phase 规则为 "phase:<phaseId>:<priority>"（避免跨阶段碰撞），
 * 其余为 "global:<priority>" / "opening:<priority>" / "<fallback>"；
 * 两层组合模式（General+Single）的条目带层前缀，如 "single:<label>:global:5"
 * （拼键统一见 runtime/plan-oneshot/rule-key.ts）。
 *
 * oracle 读数保护：ISMCTS 结果可能是截断 / 部分求值 / 无最佳动作（`bestActionIndex < 0`）
 * 的。此类结果没有可用的 visit 分配，**不得**参与 divergence/blunder 计数，也不得用它
 * 算出 `NaN` 或伪 `visitGap`（旧实现在 `bestActionIndex = -1` 时取到 `undefined`，
 * 相减得 `NaN`）。判定集中在 `classifyDecisionPoint`（纯函数，单测覆盖极端输入），
 * 汇总集中在 `tallyDecisionPoint`；完整有效结果的分支与字段含义保持原样。
 */

import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  exposeState,
  type GameData,
  type GameState,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ismctsSearch } from "../../mcts/ismcts.js"
import { planStateSignature } from "../../runtime/plan-oneshot/fields.js"
import { backfillTraceSignatures } from "../../runtime/plan-oneshot/sig-backfill.js"
import { formatRuleKey } from "../../runtime/plan-oneshot/rule-key.js"
import type { PlanTraceEntry, PlanTraceFile } from "../../runtime/plan-oneshot/trace.js"

export interface EvalConfig {
  tau: number
  determinizations: number
  simulations: number
  timeBudgetMs?: number | undefined
  seed?: number
}

/**
 * 默认 oracle 配置。弱配置（dets=4/sims=32/300ms）下 visit 分布方差极大，
 * blunderRate 噪声可达 ±25pp（实测同一局面 41.7% vs 强配置 16.7%）——
 * 2026-08-23 审计后提升至中等强度；跨轮比较时必须附配置（已随产物落盘）。
 */
export const DEFAULT_EVAL_CONFIG: EvalConfig = {
  tau: 0.1,
  determinizations: 8,
  simulations: 64,
  timeBudgetMs: 500,
}

export interface DecisionPointEval {
  seq: number
  stateLogIndex: number
  /** 决策点状态签名（消融臂配对比较用：同签名 = 同信息集） */
  stateSignature: string | null
  round: number
  turn: number
  matchedRule: string | null
  chosen: PlanTraceEntry["chosen"]
  oracleBest: string
  chosenInRoot: boolean
  chosenRank: number | null
  visitGap: number | null
  isDivergence: boolean
  isBlunder: boolean
  /** true = 计划动作在 oracle 根候选中找不到（表示对不齐），不计入 blunder 统计 */
  alignmentMiss: boolean
  /** false = oracle 搜索读数不可用（截断 / 部分求值 / 无最佳动作 / 非有限读数）。
      该点不进入 comparablePoints、divergence 与 blunder（见 `exclusionReason`）。 */
  searchValid?: boolean
  /** `searchValid = false` 时的机器可读原因闭集（取值见 `assessOracleSearch`）。 */
  searchInvalidReasons?: string[]
  /** 该点被排除出可比点的原因；null = 正常参与统计。 */
  exclusionReason?: DecisionPointExclusionReason | null
  oracleElapsedMs: number
  /** 以下 value 字段仅 NN oracle 口径（--oracle nn 且开启 valueDiff）产出：
      模型 value 头 tanh 输出 ∈ (-1,1)，执舵方视角；winrate = (v+1)/2 */
  /** 决策前局面的模型估值 */
  valueBefore?: number | null
  /** 行动结算后局面的模型估值（对方行动点取负；终局取 ±1/0） */
  valueAfter?: number | null
  /** valueAfter - valueBefore：本行动的直接胜率后果（tanh 空间；/2 = 胜率点） */
  valueDelta?: number | null
  /** valueAfter 的来源种类 */
  valueAfterKind?: "self" | "opponent" | "terminal" | "unavailable" | null
  /** 行动与 valueAfter 之间跨过了非 action 暂停（掷骰等 RNG），差分受污染，不进聚合 */
  valueCrossedPhaseBoundary?: boolean
  /** valueDelta < -valueTau（默认 0.1 ≈ 5pp 胜率）记为胜率崩落点 */
  isValueCrash?: boolean
  /** 该决策点的合法候选数：仅统计引擎 validity==VALID 的可执行操作（NN oracle 口径恒记录；
      引擎 rpc 请求中的 DISABLED/NO_TARGET/CONDITION_NOT_MET 等非法项不计入） */
  candidateCount?: number
  /** --dump-candidates 开启时：全部候选摘要 + NN 评分（score=null=模型未评分），按候选序；
      数组保持引擎全量（含非法项，validity 字段标注），作图按 validity==VALID 过滤 */
  candidates?: NnCandidateScore[]
}

export interface NnCandidateScore {
  actionCase: string
  skillDefId?: number
  cardDefId?: number
  targetDefId?: number
  /** 2026-10-23：useSkill 候选的主伤害目标角色 defId（与 trace 侧 `chosen.mainTargetDefId` 同域） */
  mainTargetDefId?: number
  /**
   * playCard / useSkill 候选的目标角色 defId 列表（2026-10-22 / 2026-10-23：与 trace 侧
   * `chosen.targetDefIds` 同域。实体 id 经暂停点状态的 character.id 到 character.definition.id
   * 映射回定义域，顺序保持、去重；目标不是角色实体（支援区满时的顶替目标）时不落键。）
   */
  targetDefIds?: number[]
  /** 2026-10-23：elementalTuning 候选弃掉的牌 defId（与 trace 侧 `chosen.discardDefId` 同域） */
  discardDefId?: number
  /** 引擎对候选的合法性标注：VALID / CONDITION_NOT_MET / NO_TARGET / NO_DICE / NO_ENERGY / DISABLED */
  validity: string
  score: number | null
}

export interface GameEvalResult {
  points: DecisionPointEval[]
  metrics: {
    total: number
    /** 可比较点数（排除 alignmentMiss） */
    comparablePoints: number
    chosenInRoot: number
    divergences: number
    blunders: number
    alignmentMisses: number
    blunderRate: number
    /** oracle 搜索结果不可用（截断 / 部分求值 / 无最佳动作 / 非有限读数）而被排除的点数；
        这些点不进入 comparablePoints / divergences / blunders。 */
    oracleInvalidPoints?: number
    /** visit 读数非有限、无法计算 visitGap 而被排除的点数（防御性口径）。 */
    visitGapUnavailable?: number
    /** 以下 value 聚合仅 NN oracle 口径产出（--oracle nn 且开启 valueDiff） */
    /** 有可用差分的决策点数（不含跨阶段边界与估值缺失） */
    valuePoints?: number
    /** 平均行动胜率后果（tanh 空间；/2 = 胜率点）；null = 无可用差分 */
    meanValueDelta?: number | null
    /** 胜率崩落点数（valueDelta < -valueTau） */
    valueCrashes?: number
    valueCrashRate?: number | null
    /** 决策前的平均模型估值 */
    meanValueBefore?: number | null
    /** 因跨阶段边界（掷骰 RNG 等）被排除出差分聚合的点数 */
    valueBoundarySkipped?: number
  }
  /** value* 字段仅 NN oracle 口径产出 */
  perRule: Record<string, {
    points: number
    blunders: number
    valueDeltaSum?: number
    valueDeltaCount?: number
    valueCrashes?: number
  }>
  warnings: string[]
}

export interface RunEvalAggregate {
  games: number
  totalPoints: number
  comparablePoints: number
  totalBlunders: number
  totalDivergences: number
  totalAlignmentMisses: number
  blunderRate: number
  /** 见 `GameEvalResult.metrics.oracleInvalidPoints`（run 级累加）。 */
  totalOracleInvalidPoints?: number
  /** 见 `GameEvalResult.metrics.visitGapUnavailable`（run 级累加）。 */
  totalVisitGapUnavailable?: number
  /** 以下 value 聚合仅 NN oracle 口径产出 */
  totalValuePoints?: number
  meanValueDelta?: number | null
  totalValueCrashes?: number
  valueCrashRate?: number | null
  totalValueBoundarySkipped?: number
  perRule: Record<string, {
    points: number
    blunders: number
    valueDeltaSum?: number
    valueDeltaCount?: number
    valueCrashes?: number
  }>
}

/** HP 比例叶子估值（与 ismcts.test.ts 相同的 hermetic 启发式） */
function hpLeaf(state: GameState, who: 0 | 1): number {
  const me = state.players[who]
  const opp = state.players[(1 - who) as 0 | 1]
  const aliveOpp = opp.characters.filter((c) => c.variables.alive).length
  if (aliveOpp === 0) return 1
  const aliveMe = me.characters.filter((c) => c.variables.alive).length
  if (aliveMe === 0) return 0
  const sum = (p: typeof me) =>
    p.characters.reduce((s, c) => s + (c.variables.alive ? (c.variables.health ?? 0) : 0), 0)
  const total = sum(me) + sum(opp)
  return total > 0 ? sum(me) / total : 0.5
}

/** 引擎动作摘要（与 trace.chosen 可比较的字段域；`chosenEqualsEngine` 的入参） */
export interface EngineActionSummary {
  actionCase: string
  skillDefId?: number
  cardDefId?: number
  targetDefId?: number
  /** 2026-10-23：useSkill 的主伤害目标角色 defId（`mainDamageTargetId` 经 defIdOf 换算） */
  mainTargetDefId?: number
  /** 2026-10-22 / 2026-10-23：playCard / useSkill 的目标角色 defId 列表（与 trace 侧 `chosen.targetDefIds` 同域） */
  targetDefIds?: number[]
  /** 2026-10-23：elementalTuning 实际弃掉的牌 defId（与 trace 侧 `chosen.discardDefId` 同域） */
  discardDefId?: number
}

/** 引擎动作 → 与 trace.chosen 可比较的摘要 */
function summarizeEngineAction(a: {
  type: string
  skill?: { definition?: { id?: number } }
  to?: { definition?: { id?: number } }
  /** 引擎侧 useSkill 的 `mainDamageTargetId`（角色**实体** id，负数；需经 defIdOf 换算） */
  mainDamageTargetId?: number
  /** 引擎侧 playCard / useSkill 的 `targets`（core 的 `targets`：角色实体，或支援区满时的顶替目标） */
  targets?: ReadonlyArray<{ definition?: { type?: string; id?: number } }>
  /** 引擎侧 elementalTuning 的 `card`（被弃手牌实体，`definition.id` 直接可得） */
  card?: { definition?: { id?: number } }
}, defIdOf: ReadonlyMap<number, number>): EngineActionSummary {
  switch (a.type) {
    case "useSkill": {
      const mainTargetDefId = a.mainDamageTargetId !== undefined ? defIdOf.get(a.mainDamageTargetId) : undefined
      const targetDefIds = characterDefIdsOfEngineTargets(a.targets)
      return {
        actionCase: "useSkill",
        skillDefId: a.skill?.definition?.id,
        ...(mainTargetDefId !== undefined ? { mainTargetDefId } : {}),
        ...(targetDefIds.length > 0 ? { targetDefIds } : {}),
      }
    }
    case "playCard": {
      // 引擎侧卡牌技能的 definition id 带小数后缀（如 311502.01），向下取整回卡牌 defId
      const targetDefIds = characterDefIdsOfEngineTargets(a.targets)
      return {
        actionCase: "playCard",
        cardDefId: Math.floor(a.skill?.definition?.id ?? 0),
        ...(targetDefIds.length > 0 ? { targetDefIds } : {}),
      }
    }
    case "switchActive":
      return { actionCase: "switchActive", targetDefId: a.to?.definition?.id }
    case "elementalTuning": {
      // 2026-10-23（CG-L3-04）：调和弃牌参与比对。`card.definition.id` 是牌定义编号，
      // 与 trace 侧 `chosen.discardDefId`（手牌实体 id 经 selfHandCardDefIds 换算）同域。
      const discardDefId = a.card?.definition?.id
      return {
        actionCase: "elementalTuning",
        ...(discardDefId !== undefined ? { discardDefId } : {}),
      }
    }
    default:
      return { actionCase: a.type }
  }
}

/**
 * 暂停点状态里的角色实体 id → 角色 definitionId 映射（双方角色）。
 *
 * 与 `runtime/plan-oneshot/action-match.ts` 的 `defIdByEntityId` 同一来源与用途：
 * 引擎候选的 `mainDamageTargetId` / `targetIds` 是运行时实体 id（负数），而
 * `then.target` 与 trace 读数都落在角色定义编号域上，比对前必须换算。
 * 导出供 eval-game-nn.ts 复用（同一口径，避免两处映射表分叉）。
 */
export function characterDefIdMapOf(state: GameState): Map<number, number> {
  const map = new Map<number, number>()
  for (const player of state.players) {
    for (const character of player.characters) {
      const defId = character.definition?.id
      if (typeof defId === "number") map.set(character.id, defId)
    }
  }
  return map
}

/**
 * 2026-10-22（「后台料理 / combatFood」探针批）：引擎侧 playCard 的 `targets` → 角色 defId 列表。
 *
 * 口径与 trace 侧 `summarizeAction` 的 `targetDefIds` **逐位对齐**：只收
 * `definition.type === "character"` 的实体（支援区满时的顶替目标是支援/装备类实体，
 * 不属于"喂给了谁"），顺序按引擎候选序、去重；空 ⇒ 不落键。
 */
function characterDefIdsOfEngineTargets(
  targets: ReadonlyArray<{ definition?: { type?: string; id?: number } }> | undefined,
): number[] {
  const out: number[] = []
  for (const target of targets ?? []) {
    const def = target?.definition
    if (def?.type !== "character" || typeof def.id !== "number") continue
    if (!out.includes(def.id)) out.push(def.id)
  }
  return out
}

/**
 * 计划选择的动作与引擎候选是否同一件事（`chosenInRoot` 的判据）。
 *
 * 2026-10-22 起 `playCard` 同时比较目标角色（集合比较）：同一张牌喂出战角色与喂非出战
 * 角色是两件事，只比卡牌编号会把「换了个目标」记成与 oracle 一致。任一侧没有目标读数
 * （旧对局 / 无目标候选 / 支援区满时的顶替目标）时退化为只比卡牌编号。
 *
 * 2026-10-23（P0 读数链路）：`useSkill` 在技能编号之外比 `mainTargetDefId`（主伤害
 * 目标）与 `targetDefIds`（自选目标集合），`elementalTuning` 比 `discardDefId`。每一项
 * 都是「两侧都有读数才比」——旧 trace 的 useSkill `targetDefId` 是负值实体编号，不再
 * 参与比对（一律跳过），缺键时退化为只比技能编号 / 只比动作类型。
 *
 * 导出供单测使用（`eval-game.test.ts`）；CLI 与 `evalGameDir` 是唯一的生产调用方。
 */
export function chosenEqualsEngine(
  chosen: PlanTraceEntry["chosen"],
  engine: EngineActionSummary,
): boolean {
  if (!chosen) return false
  if (chosen.actionCase !== engine.actionCase) return false
  if (engine.actionCase === "useSkill") {
    if (chosen.skillDefId === undefined || chosen.skillDefId !== engine.skillDefId) return false
    // 2026-10-23：主伤害目标 / 自选目标各自「两侧都有读数才比」。旧 trace 只有实体编号
    // 的 `targetDefId`（负值）⇒ 两个新键皆缺 ⇒ 退化为只比技能编号（旧口径逐字节兼容）。
    if (chosen.mainTargetDefId !== undefined && engine.mainTargetDefId !== undefined
      && chosen.mainTargetDefId !== engine.mainTargetDefId) return false
    const chosenTargets = chosen.targetDefIds
    const engineTargets = engine.targetDefIds
    if (chosenTargets !== undefined && engineTargets !== undefined
      && chosenTargets.length > 0 && engineTargets.length > 0
      && !sameNumberSet(chosenTargets, engineTargets)) return false
    return true
  }
  if (engine.actionCase === "playCard") {
    if (chosen.cardDefId === undefined || chosen.cardDefId !== engine.cardDefId) return false
    // 2026-10-22：目标也参与比对（"同卡不同目标"在战斗里是两件事——喂出战还是喂后台）。
    // 任一侧无目标读数（旧 trace / 无目标候选 / 支援顶替）⇒ 退化为只比卡，逐字节兼容。
    const chosenTargets = chosen.targetDefIds
    const engineTargets = engine.targetDefIds
    if (chosenTargets !== undefined && engineTargets !== undefined
      && chosenTargets.length > 0 && engineTargets.length > 0) {
      return sameNumberSet(chosenTargets, engineTargets)
    }
    return true
  }
  if (engine.actionCase === "switchActive") {
    // 两侧的 targetDefId 均为角色 defId（trace 侧 characterDefinitionId、引擎侧
    // to.definition.id）——可比对；任一侧缺失时退化为只比类型
    if (chosen.targetDefId !== undefined && engine.targetDefId !== undefined) {
      return chosen.targetDefId === engine.targetDefId
    }
    return true
  }
  if (engine.actionCase === "elementalTuning") {
    // 2026-10-23（CG-L3-04）：引擎对每张手牌各出一个调和候选，只比类型会让
    // `chosenIdx` 恒取第一个调和候选（规则写了 `then.discard` 时排序记在错牌上）。
    // 任一侧缺 `discardDefId`（旧 trace）⇒ 退化为只比动作类型。
    if (chosen.discardDefId !== undefined && engine.discardDefId !== undefined) {
      return chosen.discardDefId === engine.discardDefId
    }
    return true
  }
  // declareEnd 无参数，只比类型
  return true
}

/** 两个 defId 列表是否同集合（顺序无关；两列表都已去重） */
function sameNumberSet(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  return a.every((id) => b.includes(id))
}

/**
 * `IsmctsResult` 中 plan_eval 实际消费的读数（结构子集）。
 *
 * 生产调用直接把 `IsmctsResult` 传进来（结构兼容由调用点 tsc 校验）；单测用最小对象
 * 构造极端输入（`bestActionIndex = -1`、空根、NaN visit、截断、部分求值、根集合与
 * visit 数组长度不一致）。字段名与 `IsmctsResult` 一致，不做二次命名。
 */
export interface OracleSearchResultView {
  /** -1 = 无可用最佳动作（空根集合 / 全部未求值 / 身份缺失）。 */
  bestActionIndex: number
  rootActions: readonly unknown[]
  visitDistribution: readonly number[]
  meanQ: readonly number[]
  truncated: boolean
  determinizationsRun: number
  requestedBudget: { determinizations: number }
  rootRetainedOriginalIndices: readonly number[]
  evaluatedOriginalIndices: readonly number[]
  transitionErrors: readonly unknown[]
  crossDeterminizationDiagnostics: readonly unknown[]
  validForPrimary: boolean
  primaryInvalidReasons: readonly string[]
}

/** `assessOracleSearch` 的读数判定结果（`reasons` 为空 ⇔ `usable`）。 */
export interface OracleSearchAssessment {
  /** true = 该结果的 visit/最佳动作可用于 divergence 与 visitGap 统计。 */
  usable: boolean
  /** 不可用原因闭集（机器可读，按固定顺序去重）。 */
  reasons: string[]
  /** 全部 visit 有限且为正时的访问总和；否则 null。 */
  totalVisits: number | null
}

/**
 * 判定一次 ISMCTS 结果能否作为 plan_eval 读数使用（纯函数）。
 *
 * 只有「结构完整 + 固定工作量全部完成 + 保留根全部求值 + 无转移/映射错误 + 无截断 +
 * `validForPrimary`」才可用。任一条不成立就返回具体原因，调用方据此把该点排除出
 * divergence/blunder——**不得**用半个搜索的 visit 分配判人失误，也不得让
 * `visitDistribution[bestActionIndex]` 取到 `undefined` 后算出 `NaN`。
 */
export function assessOracleSearch(oracle: OracleSearchResultView): OracleSearchAssessment {
  const reasons: string[] = []
  const rootCount = oracle.rootActions.length
  const visits = oracle.visitDistribution
  if (rootCount === 0) reasons.push("no-root-actions")
  if (visits.length !== rootCount) reasons.push("visit-distribution-shape-mismatch")
  if (!visits.every((v) => Number.isFinite(v))) reasons.push("non-finite-visits")
  if (visits.some((v) => v < 0)) reasons.push("negative-visits")
  const rawTotal = visits.every((v) => Number.isFinite(v)) && visits.length > 0
    ? visits.reduce((s, v) => s + v, 0)
    : null
  const totalVisits = rawTotal !== null && Number.isFinite(rawTotal) ? rawTotal : null
  if (totalVisits !== null && totalVisits <= 0) reasons.push("zero-total-visits")
  const best = oracle.bestActionIndex
  const bestInRange = Number.isInteger(best) && best >= 0 && best < rootCount
  if (!bestInRange) {
    reasons.push("no-best-action")
  } else if (!Number.isFinite(oracle.meanQ[best])) {
    // 已求值动作的 meanQ 必为有限数；非有限说明该下标其实没被求值过（旧实现默认 0.5/NaN 混用）。
    reasons.push("non-finite-best-q")
  }
  if (oracle.truncated) reasons.push("truncated")
  if (oracle.determinizationsRun !== oracle.requestedBudget.determinizations) {
    reasons.push("partial-determinizations")
  }
  if (oracle.evaluatedOriginalIndices.length === 0) reasons.push("no-evaluated-action")
  if (oracle.evaluatedOriginalIndices.length < oracle.rootRetainedOriginalIndices.length) {
    reasons.push("partial-evaluation")
  }
  if (oracle.transitionErrors.length > 0) reasons.push("transition-errors")
  if (oracle.crossDeterminizationDiagnostics.length > 0) reasons.push("cross-determinization-diagnostics")
  if (!oracle.validForPrimary) {
    reasons.push("search-invalid-for-primary")
    for (const reason of oracle.primaryInvalidReasons) reasons.push(`primary:${reason}`)
  }
  const deduped = Array.from(new Set(reasons))
  return { usable: deduped.length === 0, reasons: deduped, totalVisits }
}

/**
 * 计划所选动作与 oracle 最佳动作的 visit 占比差（`visitGap`）。
 *
 * 返回 null 而不是 NaN：下标越界（含 `bestActionIndex = -1`）、visit 非有限、总访问量
 * 非正时一律 null——调用方据此把该点排除出 blunder。完整有效读数下与旧算式
 * `(visit[best] - visit[chosen]) / total` 逐位相同。
 */
export function visitGapOf(
  visits: readonly number[],
  bestIndex: number,
  chosenIndex: number,
): number | null {
  if (!Number.isInteger(bestIndex) || !Number.isInteger(chosenIndex)) return null
  if (bestIndex < 0 || chosenIndex < 0) return null
  if (bestIndex >= visits.length || chosenIndex >= visits.length) return null
  const bestVisits = visits[bestIndex]
  const chosenVisits = visits[chosenIndex]
  if (!Number.isFinite(bestVisits) || !Number.isFinite(chosenVisits)) return null
  if (!visits.every((v) => Number.isFinite(v))) return null
  const total = visits.reduce((s, v) => s + v, 0)
  if (!Number.isFinite(total) || total <= 0) return null
  const gap = (bestVisits - chosenVisits) / total
  return Number.isFinite(gap) ? gap : null
}

/** 决策点被排除出可比点（blunderRate 分母）的原因闭集。 */
export type DecisionPointExclusionReason =
  /** 计划动作不在 oracle 根候选中（旧口径，表示对不齐）。 */
  | "alignment-miss"
  /** oracle 搜索结果不可用（截断 / 部分求值 / 无最佳动作 / 非有限读数 / 转移或映射错误）。 */
  | "oracle-search-invalid"
  /** visit 读数无法算出有限 visitGap（防御性口径）。 */
  | "visit-gap-unavailable"

/** 单个决策点的判定结果（`evalGameDir` 与单测共用同一实现）。 */
export interface DecisionPointOutcome {
  /** 计划动作在 oracle 根候选中的下标；-1 = 未找到。 */
  chosenIndex: number
  alignmentMiss: boolean
  isDivergence: boolean
  isBlunder: boolean
  /** 不可计算时为 null（绝不返回 NaN）。 */
  visitGap: number | null
  /** true = 该点进入 comparablePoints（blunderRate 分母）。 */
  comparable: boolean
  searchValid: boolean
  searchInvalidReasons: string[]
  exclusionReason: DecisionPointExclusionReason | null
}

/**
 * 判定单个决策点（纯函数）：计划动作是否在根候选中、oracle 读数是否可用、是否
 * divergence / blunder。
 *
 * 顺序：先判对齐（`alignmentMiss`，旧口径不变），再判 oracle 读数可用性，最后算
 * visitGap。读数不可用或 gap 不可算的点 `comparable = false`、`isDivergence` /
 * `isBlunder` 一律 false，`visitGap` 为 null——它们既不算分歧也不算失误，只以
 * `exclusionReason` + `searchInvalidReasons` 显式记录。
 */
export function classifyDecisionPoint(input: {
  chosen: PlanTraceEntry["chosen"] | null | undefined
  rootSummaries: readonly EngineActionSummary[]
  oracle: OracleSearchResultView
  tau: number
}): DecisionPointOutcome {
  const { chosen, rootSummaries, oracle, tau } = input
  const assessment = assessOracleSearch(oracle)
  const chosenIndex = chosen ? rootSummaries.findIndex((s) => chosenEqualsEngine(chosen, s)) : -1
  const base = {
    chosenIndex,
    searchValid: assessment.usable,
    searchInvalidReasons: assessment.reasons,
  }
  if (chosenIndex < 0) {
    return {
      ...base,
      alignmentMiss: true,
      isDivergence: false,
      isBlunder: false,
      visitGap: null,
      comparable: false,
      exclusionReason: "alignment-miss",
    }
  }
  if (!assessment.usable) {
    return {
      ...base,
      alignmentMiss: false,
      isDivergence: false,
      isBlunder: false,
      visitGap: null,
      comparable: false,
      exclusionReason: "oracle-search-invalid",
    }
  }
  const visitGap = visitGapOf(oracle.visitDistribution, oracle.bestActionIndex, chosenIndex)
  if (visitGap === null) {
    return {
      ...base,
      alignmentMiss: false,
      isDivergence: false,
      isBlunder: false,
      visitGap: null,
      comparable: false,
      exclusionReason: "visit-gap-unavailable",
    }
  }
  const isDivergence = chosenIndex !== oracle.bestActionIndex
  return {
    ...base,
    alignmentMiss: false,
    isDivergence,
    isBlunder: isDivergence && visitGap > tau,
    visitGap,
    comparable: true,
    exclusionReason: null,
  }
}

/** plan_eval 逐点计数器（`evalGameDir` 与单测共用；只累加，不裁决）。 */
export interface DecisionPointTally {
  chosenInRoot: number
  comparablePoints: number
  divergences: number
  blunders: number
  alignmentMisses: number
  oracleInvalidPoints: number
  visitGapUnavailable: number
}

export function createDecisionPointTally(): DecisionPointTally {
  return {
    chosenInRoot: 0,
    comparablePoints: 0,
    divergences: 0,
    blunders: 0,
    alignmentMisses: 0,
    oracleInvalidPoints: 0,
    visitGapUnavailable: 0,
  }
}

/**
 * 把一个决策点的判定计入计数器（纯累加）。
 *
 * 保证：被排除的点只进各自的排除计数，绝不进 comparablePoints / divergences /
 * blunders；`chosenInRoot` 仍只反映「计划动作在根候选里」（与读数可用性无关）。
 */
export function tallyDecisionPoint(tally: DecisionPointTally, outcome: DecisionPointOutcome): void {
  if (outcome.chosenIndex >= 0) tally.chosenInRoot++
  if (outcome.alignmentMiss) {
    tally.alignmentMisses++
    return
  }
  if (outcome.exclusionReason === "oracle-search-invalid") {
    tally.oracleInvalidPoints++
    return
  }
  if (outcome.exclusionReason === "visit-gap-unavailable") {
    tally.visitGapUnavailable++
    return
  }
  tally.comparablePoints++
  if (outcome.isDivergence) tally.divergences++
  if (outcome.isBlunder) tally.blunders++
}

export function chosenRankOf(
  oracle: Pick<OracleSearchResultView, "visitDistribution" | "meanQ">,
  chosenIndex: number,
): number | null {
  if (!Number.isInteger(chosenIndex) || chosenIndex < 0 || chosenIndex >= oracle.visitDistribution.length) {
    return null
  }
  const order = oracle.visitDistribution.map((_, i) => i)
  order.sort((a, b) => {
    const va = Number.isFinite(oracle.visitDistribution[a]) ? oracle.visitDistribution[a]! : -Infinity
    const vb = Number.isFinite(oracle.visitDistribution[b]) ? oracle.visitDistribution[b]! : -Infinity
    if (vb !== va) return vb - va
    const qa = Number.isFinite(oracle.meanQ[a]) ? oracle.meanQ[a]! : -Infinity
    const qb = Number.isFinite(oracle.meanQ[b]) ? oracle.meanQ[b]! : -Infinity
    if (qb !== qa) return qb - qa
    return a - b
  })
  const rank = order.indexOf(chosenIndex)
  return rank >= 0 ? rank : null
}

export function ruleKeyOf(e: PlanTraceEntry): string | null {
  if (!e.matchedRule) return null
  // 拼键统一走 rule-key.ts（组合模式条目带层前缀；旧格式逐字节不变）
  return formatRuleKey({
    scope: e.matchedRule.scope,
    priority: e.matchedRule.priority,
    phaseId: e.phaseId,
    layer: e.matchedRule.layer,
    layerLabel: e.matchedRule.layerLabel,
    intentId: e.matchedRule.intentId,
  })
}

export interface AlignedDecisionPair {
  entry: PlanTraceEntry
  state: GameState
  stateLogIndex: number
}

export interface AlignedGameInput {
  trace: PlanTraceFile
  stateLog: ReturnType<typeof deserializeGameStateLog>
  data: GameData
  side: 0 | 1
  pairs: AlignedDecisionPair[]
  warnings: string[]
}

/** 读单局目录并按状态签名对齐 trace 决策点与 state log 暂停点（ISMCTS 与 NN oracle 共用） */
export async function loadAlignedGameInput(
  gameDir: string,
  opts?: { traceFileName?: string },
): Promise<AlignedGameInput> {
  const trace = JSON.parse(
    await readFile(join(gameDir, opts?.traceFileName ?? "plan_trace.json"), "utf-8"),
  ) as PlanTraceFile
  // lean trace（traceSignatures="lean"，无内嵌签名）：先从同局 state log 反查回填，
  // 对齐语义与 full 模式完全一致；full / 旧格式 trace 此调用恒 no-op（不读盘）
  const backfill = await backfillTraceSignatures(gameDir, trace)
  const raw = JSON.parse(await readFile(join(gameDir, "game_state_log.json"), "utf-8")) as { gv?: Version }
  // state log 自带对局游戏版本（gv）；旧版本对局用旧版本数据回算，避免规则漂移
  const data = getData(raw.gv ?? CURRENT_VERSION)
  const stateLog = deserializeGameStateLog(data, raw as Parameters<typeof deserializeGameStateLog>[1])

  const side = trace.side
  const actionEntries = trace.entries.filter((e) => e.method === "action")

  // 签名 → state log 下标队列；同签名的重复暂停点按序消费。
  const sigQueues = new Map<string, number[]>()
  stateLog.forEach((entry, i) => {
    if (!entry.canResume || entry.state.phase !== "action") return
    const sig = planStateSignature(exposeState(side, entry.state))
    const q = sigQueues.get(sig)
    if (q) q.push(i)
    else sigQueues.set(sig, [i])
  })

  const warnings: string[] = []
  // lean 回填缺口如实上报（full 模式 attempted=0 不触发）
  if (backfill.missed > 0) {
    warnings.push(`lean 签名回填：${backfill.missed}/${backfill.attempted} 条目无法从 state log 反查（引擎 pause/notify 边界差异或日志缺失），跳过`)
  }
  // 版本一致性轻校验（不中断）：trace 声明的版本与 state log gv 不符时收 warning，
  // 回算仍以 state log gv 为准（旧 trace 无 gameVersion 字段，不触发）。
  if (trace.gameVersion !== undefined && trace.gameVersion !== raw.gv) {
    warnings.push(`trace.gameVersion（${trace.gameVersion}）与 state log gv（${raw.gv ?? "（未标注）"}）不一致——以 gv 为准回算`)
  }
  const pairs: AlignedDecisionPair[] = []
  for (const entry of actionEntries) {
    if (!entry.stateSignature) {
      warnings.push(`seq=${entry.seq}: trace 无 stateSignature（旧格式文件或 lean 反查失败），跳过`)
      continue
    }
    const q = sigQueues.get(entry.stateSignature)
    const idx = q?.shift()
    if (idx === undefined) {
      warnings.push(`seq=${entry.seq}: 无匹配的 state log 暂停点，跳过`)
      continue
    }
    pairs.push({ entry, state: stateLog[idx].state, stateLogIndex: idx })
  }
  return { trace, stateLog, data, side, pairs, warnings }
}

export async function evalGameDir(
  gameDir: string,
  cfg: EvalConfig,
  opts?: { traceFileName?: string },
): Promise<GameEvalResult> {
  const { side, pairs, warnings } = await loadAlignedGameInput(gameDir, opts)

  const points: DecisionPointEval[] = []
  const perRule: Record<string, { points: number; blunders: number }> = {}
  const tally = createDecisionPointTally()

  for (const { entry, state, stateLogIndex } of pairs) {
    const res = await ismctsSearch(state, side, hpLeaf, {
      config: {
        determinizations: cfg.determinizations,
        simulations: cfg.simulations,
        timeBudgetMs: cfg.timeBudgetMs,
        ...(cfg.seed !== undefined ? { seed: cfg.seed + entry.seq } : {}),
      },
    })
    // 2026-10-23：引擎侧 useSkill 目标 / 调和弃牌的换算表按本决策点的暂停状态现算
    const defIdOf = characterDefIdMapOf(state)
    const rootSummaries = res.rootActions.map((a) => summarizeEngineAction(a, defIdOf))
    // 读数可用性 / 对齐 / visitGap 一律走同一纯函数判定：截断、部分求值、
    // bestActionIndex<0 与空根集合都在这里被显式标记并排除（绝不产出 NaN）。
    const outcome = classifyDecisionPoint({ chosen: entry.chosen, rootSummaries, oracle: res, tau: cfg.tau })
    const ruleKey = ruleKeyOf(entry) ?? "<fallback>"

    if (outcome.alignmentMiss) {
      // 表示对不齐（trace 摘要与 oracle 根候选无法互认）≠ 计划走错：
      // 单列为 alignmentMiss，不进 blunder 率与规则归因，避免污染反思输入
      warnings.push(`seq=${entry.seq}: 计划动作不在 oracle 根候选中（表示对不齐，已排除出 blunder 统计）`)
    } else if (outcome.exclusionReason === "oracle-search-invalid") {
      warnings.push(
        `seq=${entry.seq}: oracle 搜索结果不可用于 divergence/blunder（${outcome.searchInvalidReasons.join(", ")}），该点已排除`,
      )
    } else if (outcome.exclusionReason === "visit-gap-unavailable") {
      warnings.push(`seq=${entry.seq}: visit 读数非有限（无法算 visitGap），该点已排除出 blunder 统计`)
    }
    tallyDecisionPoint(tally, outcome)
    if (outcome.comparable) {
      const bucket = (perRule[ruleKey] ??= { points: 0, blunders: 0 })
      bucket.points++
      if (outcome.isBlunder) bucket.blunders++
    }

    points.push({
      seq: entry.seq,
      stateLogIndex,
      stateSignature: entry.stateSignature ?? null,
      round: entry.round,
      turn: entry.turn,
      matchedRule: ruleKeyOf(entry),
      chosen: entry.chosen,
      oracleBest: JSON.stringify(summarizeEngineAction(res.rootActions[res.bestActionIndex] ?? { type: "none" }, defIdOf)),
      chosenInRoot: outcome.chosenIndex >= 0,
      chosenRank: chosenRankOf(res, outcome.chosenIndex),
      visitGap: outcome.visitGap,
      isDivergence: outcome.isDivergence,
      isBlunder: outcome.isBlunder,
      alignmentMiss: outcome.alignmentMiss,
      searchValid: outcome.searchValid,
      searchInvalidReasons: outcome.searchInvalidReasons,
      exclusionReason: outcome.exclusionReason,
      oracleElapsedMs: Math.round(res.elapsedMs),
    })
  }

  const total = points.length
  return {
    points,
    metrics: {
      total,
      comparablePoints: tally.comparablePoints,
      chosenInRoot: tally.chosenInRoot,
      divergences: tally.divergences,
      blunders: tally.blunders,
      alignmentMisses: tally.alignmentMisses,
      blunderRate: tally.comparablePoints > 0 ? tally.blunders / tally.comparablePoints : 0,
      oracleInvalidPoints: tally.oracleInvalidPoints,
      visitGapUnavailable: tally.visitGapUnavailable,
    },
    perRule,
    warnings,
  }
}

export async function collectGameDirs(target: string, traceFileName = "plan_trace.json"): Promise<string[]> {
  // 单局目录：直接含 trace 文件
  try {
    await readFile(join(target, traceFileName), "utf-8")
    return [target]
  } catch {
    // fall through: 视为 run 目录
  }
  const entries = await readdir(target, { withFileTypes: true })
  const dirs: string[] = []
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith("game-")) continue
    const dir = join(target, e.name)
    try {
      await readFile(join(dir, traceFileName), "utf-8")
      await readFile(join(dir, "game_state_log.json"), "utf-8")
      dirs.push(dir)
    } catch {
      // 缺文件的对局跳过
    }
  }
  return dirs.sort()
}

export interface EvalRunOptions {
  traceFileName?: string
  /** 每局写出文件名（默认 plan_eval.json） */
  evalOutName?: string
  /** run 级汇总文件名（默认 plan_eval_summary.json；单局目录不写） */
  summaryOutName?: string
  onGameDone?: (dir: string, result: GameEvalResult) => void
}

export async function evalRunDir(
  target: string,
  cfg: EvalConfig,
  opts?: EvalRunOptions,
): Promise<RunEvalAggregate> {
  const gameDirs = await collectGameDirs(target, opts?.traceFileName)
  if (gameDirs.length === 0) {
    throw new Error(`no game dirs with ${opts?.traceFileName ?? "plan_trace.json"} + game_state_log.json under ${target}`)
  }

  const aggregate: RunEvalAggregate = {
    games: 0,
    totalPoints: 0,
    comparablePoints: 0,
    totalBlunders: 0,
    totalDivergences: 0,
    totalAlignmentMisses: 0,
    blunderRate: 0,
    totalOracleInvalidPoints: 0,
    totalVisitGapUnavailable: 0,
    perRule: {},
  }

  for (const dir of gameDirs) {
    const result = await evalGameDir(dir, cfg, { traceFileName: opts?.traceFileName })
    await writeFile(
      join(dir, opts?.evalOutName ?? "plan_eval.json"),
      `${JSON.stringify({ config: cfg, ...result }, null, 2)}\n`,
      "utf-8",
    )
    aggregate.games++
    aggregate.totalPoints += result.metrics.total
    aggregate.comparablePoints += result.metrics.comparablePoints
    aggregate.totalBlunders += result.metrics.blunders
    aggregate.totalDivergences += result.metrics.divergences
    aggregate.totalAlignmentMisses += result.metrics.alignmentMisses
    aggregate.totalOracleInvalidPoints = (aggregate.totalOracleInvalidPoints ?? 0) + (result.metrics.oracleInvalidPoints ?? 0)
    aggregate.totalVisitGapUnavailable = (aggregate.totalVisitGapUnavailable ?? 0) + (result.metrics.visitGapUnavailable ?? 0)
    for (const [k, v] of Object.entries(result.perRule)) {
      const bucket = (aggregate.perRule[k] ??= { points: 0, blunders: 0 })
      bucket.points += v.points
      bucket.blunders += v.blunders
    }
    opts?.onGameDone?.(dir, result)
  }

  aggregate.blunderRate = aggregate.comparablePoints > 0
    ? aggregate.totalBlunders / aggregate.comparablePoints
    : 0
  if (gameDirs.length > 1) {
    await writeFile(
      join(target, opts?.summaryOutName ?? "plan_eval_summary.json"),
      `${JSON.stringify({ config: cfg, ...aggregate }, null, 2)}\n`,
      "utf-8",
    )
  }
  return aggregate
}
