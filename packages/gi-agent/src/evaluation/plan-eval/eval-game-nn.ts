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
 * plan-eval 的 NN oracle（闭源 clean_genius_AI 冻结 PPO checkpoint，经 aibridge
 * policy_service 接入）。
 *
 * ⚠️ **退役标注（W4.4，归因管线技术债，2026-09）— 未删除，原因见下。**
 * `action-attribution-spec.md` 已把本口径（`--oracle nn` 的 valueDelta）记为
 * 「已不作为标准（仅覆盖单种打法）」；归因管线的 per-decision 价值读数改走
 * Φ（potential-based）。但本模块**仍有活消费方**，故只标注不删除：
 * - CLI `plan:eval --oracle nn`（`cli/run-plan-eval.ts`）直接调用
 *   `evalRunDirNn`，产物 `plan_eval.nn.json` / `plan_eval_summary.nn.json`；
 * - `plan:reflect --eval-suffix nn` 与 `--evidence oracle` 会读该产物
 *   （`evidence-extract.ts` / `run-plan-reflect.ts` 的 `evalSuffix`）；
 * - `docs/nn-bridge-integration.md` 与 `docs/plans/2026-08-21-one-shot-gameplan-benchmark.md`
 *   §10.8 仍把 NN 口径记为 plan-oneshot 线的错手判定标准（与归因线口径不同，两者并存）。
 * 真退役需要先移除 CLI 旗标 + 上述证据通道 + 相关文档口径，属独立立项。
 * 新代码不要新增对本路径的依赖。
 *
 * 与 ISMCTS oracle 的差异（口径不可直接对比，见计划文档 §10.8）：
 * - oracle 输出为策略网络的候选排序（log-prob 分数），不是 MCTS visit 分布；
 *   visitGap 字段复用为"top 与计划所选候选的分数差"（score gap，越大越失误）。
 * - blunder 判定：所选 ≠ top 且 scoreGap > tau（tau 单位为 logprob，默认 1.0，
 *   约等于"top 的可能是所选的 e 倍"）。
 * - 隐藏信息：NN 只看到与计划相同的玩家视角 state（exposeState），但其策略是
 *   端到端训练的（隐式处理隐藏信息），无 determinization。
 * - 模型词表钉死 v6.3.0：被回算的对局若不是 v6.3.0 数据，超词表卡牌按
 *   DummyCard 编码（oracle 质量下降，warnings 会显式报告）。
 *
 * 决策点请求重建：从 state log 暂停点恢复 `new Game(state)` 并重放引擎循环，
 * 用捕获 IO 截取首个 rpc 请求（即该决策点的 Action 候选列表），随后弃置该
 * 悬挂对局（promise 链不可达，由 GC 回收）。
 *
 * 胜率差分（valueDiff，默认开启）：模型的 value 头输出 tanh ∈ (-1,1)（执舵方
 * 视角，winrate = (v+1)/2）。每个 action 决策点记录：
 * - valueBefore：决策前局面估值（decide 响应的 ranking.model_value，无额外开销）；
 * - valueAfter：行动结算后局面的估值——沿 state log 走到下一个 action 暂停点，
 *   若该点轮到执舵方则直接用本方会话估值，轮到对方则用对方视角会话估值取负
 *   （PPO 自对弈 value 零和对称）；对局已结束则用终局值（win +1 / loss -1 /
 *   draw 0）。探针式 decide 带 record:false，避免污染会话的行动历史特征。
 * - valueDelta = valueAfter - valueBefore：本行动的直接胜率后果，归属干净
 *   （中间无新的自主动作）；若中间跨过非 action 暂停（掷骰 RNG），标记
 *   valueCrossedPhaseBoundary 并排除出聚合。
 * valueDelta < -valueTau（默认 0.1 ≈ 5pp 胜率）记为胜率崩落点（isValueCrash）。
 * 与 blunder 互补：blunder 度量与 NN 策略的分歧，valueDelta 度量行动的实际后果。
 */

import { performance } from "node:perf_hooks"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { exposeState, Game, type GameState, type PlayerIO, type RpcRequest } from "@gi-tcg/core"
import { ActionValidity, type Action } from "@gi-tcg/typings"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { DeckConfig } from "@gi-tcg/core"
import type { NnServiceClient } from "../../runtime/nn-bridge/nn-service-client.js"
import {
  ruleKeyOf,
  characterDefIdMapOf,
  loadAlignedGameInput,
  collectGameDirs,
  type GameEvalResult,
  type DecisionPointEval,
  type RunEvalAggregate,
} from "./eval-game.js"

export interface NnOracleConfig {
  /** score gap 阈值（logprob 单位），超过才计 blunder；默认 1.0 */
  tau: number
  /** 胜率差分开关（默认 true）：记录 valueBefore/After/Delta */
  valueDiff: boolean
  /** 胜率崩落阈值（tanh 空间，默认 0.1 ≈ 5pp 胜率） */
  valueTau: number
  /** 逐候选评分导出开关（默认 false）：point.candidates 记录全部候选 + NN 评分 */
  dumpCandidates: boolean
}

export const DEFAULT_NN_ORACLE_CONFIG: NnOracleConfig = { tau: 1.0, valueDiff: true, valueTau: 0.1, dumpCandidates: false }

export interface NnOracleContext {
  client: NnServiceClient
}

type CandidateSummary = {
  actionCase: string
  skillDefId?: number
  cardDefId?: number
  targetDefId?: number
  /**
   * useSkill 候选的主伤害目标角色 defId（2026-10-23）。rpc 候选的 `mainDamageTargetId`
   * 是运行时实体 id，经暂停点状态的角色表换算回定义编号（口径同 eval-game.ts 的
   * `summarizeEngineAction`）；解析不出 ⇒ 不落键。
   */
  mainTargetDefId?: number
  /**
   * playCard / useSkill 候选的目标角色 defId 列表（2026-10-22 / 2026-10-23）。口径与 trace 侧
   * `chosen.targetDefIds` 逐位对齐：只收能映射到角色定义编号的实体，顺序保持、去重，
   * 一个都不剩时不落键（旧对局与无目标候选退化到只比卡牌/技能编号）。
   */
  targetDefIds?: number[]
  /** elementalTuning 候选弃掉的牌 defId（2026-10-23：手牌实体 id 经暂停点状态换算） */
  discardDefId?: number
}

/**
 * 暂停点状态里的己方手牌实体 id → 牌 definitionId 映射（调和弃牌读数用）。
 *
 * 口径与 trace 侧 `chosen.discardDefId`（`action-match.ts` 的 `handCardDefIdOf` /
 * `ctx.selfHandCardDefIds`）同源：rpc 候选的 `removedCardId` 是手牌实体 id，trace 读数
 * 落在牌定义编号域上。
 */
function handCardDefIdMapOf(state: GameState, side: 0 | 1): Map<number, number> {
  const map = new Map<number, number>()
  for (const hand of state.players[side].hands) {
    const defId = hand.definition?.id
    if (typeof defId === "number") map.set(hand.id, defId)
  }
  return map
}

/** 实体 id 列表 → 角色 defId 列表（解析不出的丢弃，顺序保持、去重） */
function characterDefIdsOf(targetIds: readonly number[], defIdOf: ReadonlyMap<number, number>): number[] {
  const out: number[] = []
  for (const id of targetIds) {
    const defId = defIdOf.get(id)
    if (defId !== undefined && !out.includes(defId)) out.push(defId)
  }
  return out
}

/** rpc 候选 → 与 trace.chosen 可比较的摘要（字段口径同 eval-game.summarizeEngineAction） */
function summarizeRpcCandidate(
  candidate: Action,
  defIdOf: ReadonlyMap<number, number>,
  handDefIdOf: ReadonlyMap<number, number>,
): CandidateSummary {
  const a = candidate.action
  if (!a) return { actionCase: "unknown" }
  switch (a.$case) {
    case "useSkill": {
      const mainTargetDefId = a.value.mainDamageTargetId !== undefined
        ? defIdOf.get(a.value.mainDamageTargetId)
        : undefined
      const targetDefIds = characterDefIdsOf(a.value.targetIds ?? [], defIdOf)
      return {
        actionCase: "useSkill",
        skillDefId: a.value.skillDefinitionId,
        ...(mainTargetDefId !== undefined ? { mainTargetDefId } : {}),
        ...(targetDefIds.length > 0 ? { targetDefIds } : {}),
      }
    }
    case "playCard": {
      const targetDefIds = characterDefIdsOf(a.value.targetIds ?? [], defIdOf)
      return {
        actionCase: "playCard",
        cardDefId: a.value.cardDefinitionId,
        ...(targetDefIds.length > 0 ? { targetDefIds } : {}),
      }
    }
    case "switchActive":
      return { actionCase: "switchActive", targetDefId: a.value.characterDefinitionId }
    case "elementalTuning": {
      const discardDefId = handDefIdOf.get(a.value.removedCardId)
      return {
        actionCase: "elementalTuning",
        ...(discardDefId !== undefined ? { discardDefId } : {}),
      }
    }
    default:
      return { actionCase: a.$case }
  }
}

function chosenEqualsSummary(
  chosen: {
    actionCase: string
    skillDefId?: number
    cardDefId?: number
    targetDefId?: number
    mainTargetDefId?: number
    targetDefIds?: number[]
    discardDefId?: number
  } | null,
  summary: CandidateSummary,
): boolean {
  if (!chosen) return false
  if (chosen.actionCase !== summary.actionCase) return false
  if (summary.actionCase === "useSkill") {
    if (chosen.skillDefId === undefined || chosen.skillDefId !== summary.skillDefId) return false
    // 2026-10-23：主伤害目标 / 自选目标各自「两侧都有读数才比」；旧 trace 只剩实体编号的
    // `targetDefId`（负值）⇒ 两个新键皆缺 ⇒ 退化为只比技能编号（口径同 eval-game.ts）。
    if (chosen.mainTargetDefId !== undefined && summary.mainTargetDefId !== undefined
      && chosen.mainTargetDefId !== summary.mainTargetDefId) return false
    const chosenTargets = chosen.targetDefIds
    const summaryTargets = summary.targetDefIds
    if (chosenTargets !== undefined && summaryTargets !== undefined
      && chosenTargets.length > 0 && summaryTargets.length > 0
      && !(chosenTargets.length === summaryTargets.length
        && chosenTargets.every((id) => summaryTargets.includes(id)))) return false
    return true
  }
  if (summary.actionCase === "playCard") {
    if (chosen.cardDefId === undefined || chosen.cardDefId !== summary.cardDefId) return false
    // 2026-10-22：目标也参与比对。同卡不同目标在战斗里是两件事（喂出战还是喂后台），
    // 只比卡会把"选了同一张牌但喂错人"记成与 oracle 一致。任一侧没有目标读数
    // （旧对局 / 无目标候选 / 支援区顶替目标）时退化为只比卡牌编号。
    const chosenTargets = chosen.targetDefIds
    const summaryTargets = summary.targetDefIds
    if (chosenTargets !== undefined && summaryTargets !== undefined
      && chosenTargets.length > 0 && summaryTargets.length > 0) {
      return chosenTargets.length === summaryTargets.length
        && chosenTargets.every((id) => summaryTargets.includes(id))
    }
    return true
  }
  if (summary.actionCase === "switchActive") {
    if (chosen.targetDefId !== undefined && summary.targetDefId !== undefined) {
      return chosen.targetDefId === summary.targetDefId
    }
    return true
  }
  if (summary.actionCase === "elementalTuning") {
    // 2026-10-23（CG-L3-04）：引擎对每张手牌各出一个调和候选；任一侧缺 `discardDefId`
    // （旧 trace）⇒ 退化为只比动作类型。
    if (chosen.discardDefId !== undefined && summary.discardDefId !== undefined) {
      return chosen.discardDefId === summary.discardDefId
    }
    return true
  }
  return true
}

/** 恢复暂停点状态并截取首个 rpc 请求（截到即弃置悬挂对局） */
async function capturePendingRequest(state: GameState): Promise<RpcRequest | null> {
  let captured: RpcRequest | null = null
  const captureIo: PlayerIO = {
    notify() {},
    rpc: (req) => {
      captured ??= req
      return new Promise(() => {}) // 永不返回：对局悬挂待 GC
    },
  }
  const game = new Game(state)
  game.players[0].io = captureIo
  game.players[1].io = captureIo
  const started = game.start().catch(() => null)
  void started
  // 引擎恢复循环到首个 rpc 只需若干微任务/宏任务；设上限防死等
  for (let i = 0; i < 100_000 && captured === null; i++) {
    await new Promise((r) => setImmediate(r))
  }
  return captured
}

type ValueAfterProbe =
  | { kind: "terminal"; value: number }
  | { kind: "unavailable"; value: null }
  | { kind: "self" | "opponent"; value: number | null; crossed: boolean }

/**
 * NN oracle 回算单局目录。每局一个服务端会话（init → 逐决策点 notify+decide →
 * close）；notify 不带 mutation（state log 不含玩家视角增量），桥接的
 * history 相关特征按"观测下界 + 初始牌表先验"近似（服务侧会有相应 warning）。
 * valueDiff 开启时按需懒建对方视角会话（gameId + ":opp"）。
 */
export async function evalGameDirNn(
  gameDir: string,
  cfg: NnOracleConfig,
  nnCtx: NnOracleContext,
  opts?: { traceFileName?: string },
): Promise<GameEvalResult> {
  const { trace, side, pairs, warnings, stateLog } = await loadAlignedGameInput(gameDir, opts)

  const gameId = `plan-eval:${trace.planId}:${trace.seed}:s${side}`
  if (!trace.deckCodes) {
    throw new Error(`trace ${gameDir} 无 deckCodes（旧格式文件），NN oracle 需要双方牌表`)
  }
  const decks = trace.deckCodes.map(
    (code) => (DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig).cards,
  ) as [number[], number[]]
  await nnCtx.client.init(gameId, side, decks, trace.seed ?? 0)

  // 对方视角会话（valueAfter 探针用，懒初始化）
  const oppGameId = `${gameId}:opp`
  let oppSessionReady = false

  /** 沿 state log 找下一个 action 暂停点并取其模型估值（执舵方视角） */
  const probeValueAfter = async (stateLogIndex: number): Promise<ValueAfterProbe> => {
    let crossed = false
    let nextIdx = -1
    for (let i = stateLogIndex + 1; i < stateLog.length; i++) {
      const e = stateLog[i]
      if (!e.canResume) continue
      if (e.state.phase === "action") {
        nextIdx = i
        break
      }
      crossed = true // 跨过了 reroll 等非 action 暂停（含掷骰 RNG）
    }
    if (nextIdx < 0) {
      const result = trace.summary.result
      return { kind: "terminal", value: result === "win" ? 1 : result === "loss" ? -1 : 0 }
    }
    const nextState = stateLog[nextIdx].state
    const request = await capturePendingRequest(nextState)
    if (!request || request.request?.$case !== "action") {
      return { kind: "unavailable", value: null }
    }
    const actingSide = nextState.currentTurn
    if (actingSide === side) {
      await nnCtx.client.notify(gameId, exposeState(side, nextState), [])
      const out = await nnCtx.client.decide(gameId, request, 0, { record: false })
      return { kind: "self", value: out.ranking?.model_value ?? null, crossed }
    }
    if (!oppSessionReady) {
      await nnCtx.client.init(oppGameId, (1 - side) as 0 | 1, decks, trace.seed ?? 0)
      oppSessionReady = true
    }
    await nnCtx.client.notify(oppGameId, exposeState((1 - side) as 0 | 1, nextState), [])
    const out = await nnCtx.client.decide(oppGameId, request, 0, { record: false })
    const v = out.ranking?.model_value
    return { kind: "opponent", value: v === null || v === undefined ? null : -v, crossed }
  }

  const points: DecisionPointEval[] = []
  const perRule: GameEvalResult["perRule"] = {}
  let chosenInRoot = 0
  let divergences = 0
  let blunders = 0
  let comparablePoints = 0
  let alignmentMisses = 0
  let valuePoints = 0
  let valueDeltaSum = 0
  let valueCrashes = 0
  let valueBeforeSum = 0
  let valueBeforeCount = 0
  let valueBoundarySkipped = 0

  try {
    for (const { entry, state, stateLogIndex } of pairs) {
      const t0 = performance.now()
      try {
        const viewState = exposeState(side, state)
        await nnCtx.client.notify(gameId, viewState, [])
        const request = await capturePendingRequest(state)
        if (!request || request.request?.$case !== "action") {
          warnings.push(
            `seq=${entry.seq}: 恢复状态未产生 action 请求（实际为 ${request?.request?.$case ?? "none"}），跳过`,
          )
          continue
        }
        const candidates = request.request.value.action
        const validCandidates = candidates.filter((c) => c.validity === ActionValidity.VALID)
        // 2026-10-22：目标实体 id 的换算表按本决策点的暂停状态现算（同一状态供候选比对）。
        // 2026-10-23：调和弃牌另需己方手牌实体表。
        const defIdOf = characterDefIdMapOf(state)
        const handDefIdOf = handCardDefIdMapOf(state, side)
        const summaries = candidates.map((c) => summarizeRpcCandidate(c, defIdOf, handDefIdOf))
        const out = await nnCtx.client.decide(gameId, request, entry.seq)
        const elapsed = performance.now() - t0

        const decisions = out.ranking?.decisions ?? []
        const scoreOf = new Map<number, number | null>()
        for (const d of decisions) scoreOf.set(d.candidate_index, d.score)
        const topIdx = out.topCandidateIndex
        const chosenIdx = summaries.findIndex((s) => chosenEqualsSummary(entry.chosen, s))
        const ruleKey = ruleKeyOf(entry) ?? "<fallback>"

        let isDivergence = false
        let isBlunder = false
        let scoreGap: number | null = null
        if (chosenIdx < 0 || topIdx === null) {
          alignmentMisses++
          warnings.push(`seq=${entry.seq}: 计划动作不在 NN oracle 候选中（或 NN 无 top），已排除出 blunder 统计`)
        } else {
          chosenInRoot++
          comparablePoints++
          isDivergence = chosenIdx !== topIdx
          const topScore = scoreOf.get(topIdx)
          const chosenScore = scoreOf.get(chosenIdx)
          // 无分数 = 模型未评分（词表外/未表示），视为最差；top 无分则不比
          if (topScore !== null && topScore !== undefined) {
            scoreGap = chosenScore === null || chosenScore === undefined
              ? Number.POSITIVE_INFINITY
              : topScore - chosenScore
            isBlunder = isDivergence && scoreGap > cfg.tau
          }
          const bucket = (perRule[ruleKey] ??= { points: 0, blunders: 0 })
          bucket.points++
          if (isBlunder) {
            bucket.blunders++
            blunders++
          }
          if (isDivergence) divergences++
        }

        // ---- 胜率差分 ----
        let valueBefore: number | null = null
        let valueAfter: number | null = null
        let valueDelta: number | null = null
        let valueAfterKind: DecisionPointEval["valueAfterKind"] = null
        let valueCrossedPhaseBoundary = false
        let isValueCrash = false
        if (cfg.valueDiff) {
          valueBefore = out.ranking?.model_value ?? null
          if (valueBefore !== null) {
            valueBeforeSum += valueBefore
            valueBeforeCount++
          }
          const probe = await probeValueAfter(stateLogIndex)
          valueAfter = probe.value
          valueAfterKind = probe.kind
          valueCrossedPhaseBoundary = probe.kind === "self" || probe.kind === "opponent"
            ? probe.crossed
            : false
          if (valueBefore !== null && valueAfter !== null) {
            valueDelta = valueAfter - valueBefore
            isValueCrash = valueDelta < -cfg.valueTau
            if (valueCrossedPhaseBoundary) {
              valueBoundarySkipped++
            } else {
              valuePoints++
              valueDeltaSum += valueDelta
              if (isValueCrash) valueCrashes++
              const bucket = perRule[ruleKey]
              if (bucket) {
                bucket.valueDeltaSum = (bucket.valueDeltaSum ?? 0) + valueDelta
                bucket.valueDeltaCount = (bucket.valueDeltaCount ?? 0) + 1
                if (isValueCrash) bucket.valueCrashes = (bucket.valueCrashes ?? 0) + 1
              }
            }
          }
        }

        points.push({
          seq: entry.seq,
          stateLogIndex,
          stateSignature: entry.stateSignature ?? null,
          round: entry.round,
          turn: entry.turn,
          matchedRule: ruleKeyOf(entry),
          chosen: entry.chosen,
          oracleBest: JSON.stringify(summaries[topIdx ?? -1] ?? { actionCase: "none" }),
          chosenInRoot: chosenIdx >= 0,
          chosenRank: chosenIdx >= 0 ? chosenIdx : null,
          visitGap: scoreGap,
          isDivergence,
          isBlunder,
          alignmentMiss: chosenIdx < 0 || topIdx === null,
          oracleElapsedMs: Math.round(elapsed),
          candidateCount: validCandidates.length,
          ...(cfg.dumpCandidates
            ? {
                candidates: summaries.map((s, i) => ({
                  actionCase: s.actionCase,
                  ...(s.skillDefId !== undefined ? { skillDefId: s.skillDefId } : {}),
                  ...(s.cardDefId !== undefined ? { cardDefId: s.cardDefId } : {}),
                  ...(s.targetDefId !== undefined ? { targetDefId: s.targetDefId } : {}),
                  ...(s.mainTargetDefId !== undefined ? { mainTargetDefId: s.mainTargetDefId } : {}),
                  ...(s.targetDefIds !== undefined ? { targetDefIds: s.targetDefIds } : {}),
                  ...(s.discardDefId !== undefined ? { discardDefId: s.discardDefId } : {}),
                  validity: ActionValidity[candidates[i].validity] ?? "UNKNOWN",
                  score: scoreOf.get(i) ?? null,
                })),
              }
            : {}),
          ...(cfg.valueDiff
            ? { valueBefore, valueAfter, valueDelta, valueAfterKind, valueCrossedPhaseBoundary, isValueCrash }
            : {}),
        })
      } catch (e) {
        warnings.push(
          `seq=${entry.seq}: NN oracle 失败（${e instanceof Error ? e.message : String(e)}），跳过该点`,
        )
      }
    }
  } finally {
    await nnCtx.client.closeSession(gameId)
    if (oppSessionReady) await nnCtx.client.closeSession(oppGameId)
  }

  const total = points.length
  return {
    points,
    metrics: {
      total,
      comparablePoints,
      chosenInRoot,
      divergences,
      blunders,
      alignmentMisses,
      blunderRate: comparablePoints > 0 ? blunders / comparablePoints : 0,
      ...(cfg.valueDiff
        ? {
            valuePoints,
            meanValueDelta: valuePoints > 0 ? valueDeltaSum / valuePoints : null,
            valueCrashes,
            valueCrashRate: valuePoints > 0 ? valueCrashes / valuePoints : null,
            meanValueBefore: valueBeforeCount > 0 ? valueBeforeSum / valueBeforeCount : null,
            valueBoundarySkipped,
          }
        : {}),
    },
    perRule,
    warnings,
  }
}

export interface EvalRunNnOptions {
  traceFileName?: string
  evalOutName?: string
  summaryOutName?: string
  onGameDone?: (dir: string, result: GameEvalResult) => void
}

/** NN oracle 的 run 级聚合（结构与 eval-game.evalRunDir 对齐，config 自描述口径） */
export async function evalRunDirNn(
  target: string,
  cfg: NnOracleConfig,
  nnCtx: NnOracleContext,
  opts?: EvalRunNnOptions,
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
    perRule: {},
  }
  let valueDeltaSumTotal = 0

  for (const dir of gameDirs) {
    const result = await evalGameDirNn(dir, cfg, nnCtx, { traceFileName: opts?.traceFileName })
    await writeFile(
      join(dir, opts?.evalOutName ?? "plan_eval.nn.json"),
      `${JSON.stringify({ config: { oracle: "nn", ...cfg }, ...result }, null, 2)}\n`,
      "utf-8",
    )
    aggregate.games++
    aggregate.totalPoints += result.metrics.total
    aggregate.comparablePoints += result.metrics.comparablePoints
    aggregate.totalBlunders += result.metrics.blunders
    aggregate.totalDivergences += result.metrics.divergences
    aggregate.totalAlignmentMisses += result.metrics.alignmentMisses
    if (result.metrics.valuePoints !== undefined) {
      aggregate.totalValuePoints = (aggregate.totalValuePoints ?? 0) + result.metrics.valuePoints
      valueDeltaSumTotal += (result.metrics.meanValueDelta ?? 0) * result.metrics.valuePoints
      aggregate.totalValueCrashes = (aggregate.totalValueCrashes ?? 0) + (result.metrics.valueCrashes ?? 0)
      aggregate.totalValueBoundarySkipped =
        (aggregate.totalValueBoundarySkipped ?? 0) + (result.metrics.valueBoundarySkipped ?? 0)
    }
    for (const [k, v] of Object.entries(result.perRule)) {
      const bucket = (aggregate.perRule[k] ??= { points: 0, blunders: 0 })
      bucket.points += v.points
      bucket.blunders += v.blunders
      if (v.valueDeltaSum !== undefined) {
        bucket.valueDeltaSum = (bucket.valueDeltaSum ?? 0) + v.valueDeltaSum
        bucket.valueDeltaCount = (bucket.valueDeltaCount ?? 0) + (v.valueDeltaCount ?? 0)
        bucket.valueCrashes = (bucket.valueCrashes ?? 0) + (v.valueCrashes ?? 0)
      }
    }
    opts?.onGameDone?.(dir, result)
  }

  aggregate.blunderRate = aggregate.comparablePoints > 0
    ? aggregate.totalBlunders / aggregate.comparablePoints
    : 0
  if (aggregate.totalValuePoints !== undefined) {
    aggregate.meanValueDelta = aggregate.totalValuePoints > 0
      ? valueDeltaSumTotal / aggregate.totalValuePoints
      : null
    aggregate.valueCrashRate = aggregate.totalValuePoints > 0
      ? (aggregate.totalValueCrashes ?? 0) / aggregate.totalValuePoints
      : null
  }
  if (gameDirs.length > 1) {
    await writeFile(
      join(target, opts?.summaryOutName ?? "plan_eval_summary.nn.json"),
      `${JSON.stringify({ config: { oracle: "nn", ...cfg }, ...aggregate }, null, 2)}\n`,
      "utf-8",
    )
  }
  return aggregate
}
