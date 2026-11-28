// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * run-branch-q-scan — **整局**自动扫描所有决策点，出逐局 blunder 清单（W1.1）。
 *
 * 用法（仓库根目录，**不要**带 `NODE_ENV=development`）：
 * ```
 * pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/run-branch-q-scan.ts \
 *   --run-dir output/attribution-testdata/game-0001 \
 *   [--seed-set branch-q-v2] [--k-min 16] [--k-max 128] [--tau 0.05] \
 *   [--max-candidates 4] [--score-gap-max <x>] [--require-top2-divergence] \
 *   [--include-actual-mismatch] [--budget-ms 2400000] \
 *   [--anchor "22:blunder,48:ok"] [--dry-run] [--quiet]
 * ```
 * 产物：`<run-dir>/branch-q-scan/`（或 `--out`）下的
 * `branch-q-scan.json`（逐点读数 + blunder 清单 + 剪枝账 + 锚点校验）
 * 与 `report.md`（人读报告，头部带口径护栏）。
 *
 * ## 剪枝（预算控制的核心）
 *
 * 硬闸（Gate A）：该 entry 可恢复（`canResume`）、`phase === "action"`、
 * `currentTurn != null`、**合法（VALID）候选 ≥ `--min-legal`**（默认 2）。
 *
 * 可测闸（Gate A′，默认开）：**实际行动可机械推断**（候选 step 的签名能匹配下一可恢复
 * entry）。regret 的定义是 `max Q − Q(actual)`，actual 未知时读数只能是 `unknown`；
 * 实测 game-0001 有 15/31 个过 Gate B 的点属于此类（≈ 一半预算买不到 blunder 信息）
 * ⇒ 默认跳过（`--include-actual-unknown` 可关掉该闸，用于只要候选 Φ 剖面的场合）。
 *
 * 分歧闸（Gate B，默认开）：baseline 策略排名**前 2 的候选是不同动作**
 * （按 `actionKey` = 动作类型 + 目标 defId 判等；同一动作的不同骰子变体不算分歧）。
 * 语义 = 「策略自己在这两个动作之间没有明确区分」，是 blunder 的风险集中区。
 * 可用 `--no-require-top2-divergence` 关掉（会测全部点，预算翻数倍）。
 * `--score-gap-max <x>` 再加一条「前 2 名的 `finalScore` 差 ≤ x」的收紧（**默认 1.0**：
 * 把 60 点从 49（仅键闸）压到 31；`off` = 不收紧）。
 *
 * 补充闸（Gate C，默认关，`--include-actual-mismatch` 开）：**实际行动 ≠ 策略首选**
 * 的点无条件纳入（真实执舵偏离策略处，blunder 嫌疑最高）。
 *
 * ## 逐点自适应 K（W1.2 的点级形态）
 *
 * 每个被选中的决策点在**同一候选集**上按 K = `--k-min` → ×2 → `--k-max` 阶梯加深：
 * 先用 `estimatePotentialDetailed` 的 `priorScores` 续估（不重跑已有种子），
 * 再用**配对差分 CI**（W1.3）算 regret，半宽 ≤ τ（`--tau`，默认 5pp）即停。
 * ⇒ 提前收敛点（多数）只花 k-min 局，难收敛点自动加深；同一点内所有候选共用同一 K，
 * 配对语义（下标 i = 同一种子）不被破坏。
 *
 * ## 纪律（不可省）
 *
 * - 本 CLI 产出的是**归因读数**，不是强度证据；强度裁决只走 `plan:arena` / `plan:gate`
 *   配对胜率（spec §七）。blunder 只意味着「该点实际选择劣于已评估候选中的最优」。
 * - **`--seed-set` 必须与被比较的历史读数一致**（game-0001 的历史两点是
 *   `branch-q-v2`；本 CLI 默认即 v2，`run-branch-q.ts` 的默认是 v1）——
 *   报告头部与 JSON 都强制回显所用 seed-set。
 * - 候选截断时 regret 是**下界**（已评估子集内的最优），报告逐点记 warning。
 * - 子噪声点标 `n/a`（verdict = `ok`/`unknown`），不硬给结论。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  serializeGameStateLog,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ActionValidity } from "@gi-tcg/typings"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import { getCachedLegalActionsWithMeta } from "../../../runtime/adapters/legal-actions-cache.js"
import type { ActionInfoWithModification } from "../../../runtime/adapters/internal-types.js"
import { BaselinePolicy } from "../../../runtime/policy/baseline-policy.js"
import { buildPolicyTurnDigestFromGameState } from "../../../runtime/policy/candidate-semantics.js"

import { estimatePotentialDetailed } from "../potential.js"
import { buildBranchQReport, formatBranchQReport } from "../branch-q.js"
import {
  DEFAULT_SCAN_BATCH_SIZE,
  DEFAULT_SCAN_K_MAX,
  DEFAULT_SCAN_K_MIN,
  DEFAULT_SCAN_MAX_CANDIDATES,
  DEFAULT_SCAN_MIN_LEGAL,
  DEFAULT_SCAN_SCORE_GAP_MAX,
  DEFAULT_SCAN_SEED_SET,
  DEFAULT_SCAN_TAU,
  actionKeyOf,
  adaptiveLadder,
  choosePointCandidates,
  decideDeepen,
  decidePrune,
  formatScanReport,
  parseAnchorSpec,
  type BranchQScanV1,
  type BranchQScanPointV1,
  type PruneDecision,
} from "../branch-q-scan.js"
import type { BranchQCandidateV1, BranchQReportV1 } from "../types.js"


// ─────────────────────────────────────────────────────────────────────────────
// defId 提取（与 run-branch-q.ts 同口径）
// ─────────────────────────────────────────────────────────────────────────────

function skillDefinitionId(action: ActionInfoWithModification | undefined): number | null {
  return action?.type === "useSkill" ? action.skill.definition.id : null
}

function cardDefinitionId(action: ActionInfoWithModification | undefined): number | null {
  if (!action) return null
  switch (action.type) {
    case "playCard":
      return action.skill.caller.definition.id
    case "elementalTuning":
      return action.card.definition.id
    default:
      return null
  }
}

function characterDefinitionId(action: ActionInfoWithModification | undefined): number | null {
  return action?.type === "switchActive" ? action.to.definition.id : null
}

function stableStateSignature(state: GameState): string {
  return JSON.stringify(serializeGameStateLog([{ state, canResume: true }]))
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────────────────────

interface ScanCliOptions {
  runDir: string
  out: string | null
  seedSet: string
  kMin: number
  kMax: number
  tau: number
  maxCandidates: number
  minLegal: number
  batchSize: number
  requireTop2Divergence: boolean
  scoreGapMax: number | null
  includeActualMismatch: boolean
  includeActualUnknown: boolean
  budgetMs: number | null
  anchorSpec: string | null
  dryRun: boolean
  quiet: boolean
  maxPoints: number | null
  onlyEntries: number[] | null
}

function parseCli(argv: readonly string[]): ScanCliOptions {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "run-dir": { type: "string" },
      out: { type: "string" },
      "seed-set": { type: "string", default: DEFAULT_SCAN_SEED_SET },
      "k-min": { type: "string", default: String(DEFAULT_SCAN_K_MIN) },
      "k-max": { type: "string", default: String(DEFAULT_SCAN_K_MAX) },
      tau: { type: "string", default: String(DEFAULT_SCAN_TAU) },
      "max-candidates": { type: "string", default: String(DEFAULT_SCAN_MAX_CANDIDATES) },
      "min-legal": { type: "string", default: String(DEFAULT_SCAN_MIN_LEGAL) },
      "batch-size": { type: "string", default: String(DEFAULT_SCAN_BATCH_SIZE) },
      "score-gap-max": { type: "string", default: String(DEFAULT_SCAN_SCORE_GAP_MAX) },
      "max-points": { type: "string" },
      "only-entries": { type: "string" },
      "budget-ms": { type: "string" },
      anchor: { type: "string" },
      "require-top2-divergence": { type: "boolean", default: true },
      "no-require-top2-divergence": { type: "boolean", default: false },
      "include-actual-mismatch": { type: "boolean", default: false },
      "include-actual-unknown": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  })
  if (values.help) {
    console.log(
      [
        "run-branch-q-scan.ts — 整局决策点 branch-Q 批量扫描（W1.1）",
        "",
        "  --run-dir <dir>            game 目录（含 game_state_log.json；必需）",
        "  --out <dir>                产物目录（默认 <run-dir>/branch-q-scan）",
        `  --seed-set <name>          配对种子集（默认 ${DEFAULT_SCAN_SEED_SET}；历史读数对比必须一致）`,
        `  --k-min <n>                自适应 K 起点（默认 ${DEFAULT_SCAN_K_MIN}）`,
        `  --k-max <n>                自适应 K 上限（默认 ${DEFAULT_SCAN_K_MAX}）`,
        `  --tau <x>                  CI 半宽阈值 τ（默认 ${DEFAULT_SCAN_TAU} = 5pp）`,
        `  --max-candidates <n>       每点评估候选上限（默认 ${DEFAULT_SCAN_MAX_CANDIDATES}）`,
        "  --min-legal <n>            合法候选下限（默认 2）",
        `  --score-gap-max <x|off>    「策略前 2 分数差 ≤ x」收紧（默认 ${DEFAULT_SCAN_SCORE_GAP_MAX}；off = 不收紧）`,
        "  --max-points <n>           只测前 n 个通过剪枝的点（调试/预算控制）",
        "  --only-entries \"22,48\"      只测这些 entry（调试/复现锚点；其余点记 only-entries-filtered）",
        "  --budget-ms <n>            总预算：超出后剩余点记 budget-exceeded 跳过",
        "  --anchor \"22:blunder,48:ok\"  锚点校验（人工抽查的 verdict 预期）",
        "  --no-require-top2-divergence  关闭 Gate B（测全部合法点，预算翻数倍）",
        "  --include-actual-mismatch  实际 ≠ 策略首选的点无条件纳入",
        "  --include-actual-unknown   实际行动不可机械推断的点也测（regret 必为 unknown，默认跳过）",
        "  --dry-run                  只枚举 + 剪枝，不跑 rollout",
        "  --quiet                    不打印进度",
      ].join("\n"),
    )
    process.exit(0)
  }
  const runDir = values["run-dir"] as string | undefined
  if (!runDir) throw new Error("--run-dir 为必需参数（--help 看用法）")
  const posInt = (name: string, raw: string): number => {
    const n = Number(raw)
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} 必须是正整数，收到 ${raw}`)
    return n
  }
  const finite = (name: string, raw: string): number => {
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`${name} 必须是有限数，收到 ${raw}`)
    return n
  }
  const kMin = posInt("--k-min", values["k-min"] as string)
  const kMax = posInt("--k-max", values["k-max"] as string)
  if (kMax < kMin) throw new Error(`--k-max (${kMax}) 必须 ≥ --k-min (${kMin})`)
  const tau = finite("--tau", values.tau as string)
  if (tau < 0) throw new Error(`--tau 必须 ≥ 0`)
  return {
    runDir: resolve(runDir),
    out: (values.out as string | undefined) ?? null,
    seedSet: values["seed-set"] as string,
    kMin,
    kMax,
    tau,
    maxCandidates: posInt("--max-candidates", values["max-candidates"] as string),
    minLegal: posInt("--min-legal", values["min-legal"] as string),
    batchSize: posInt("--batch-size", values["batch-size"] as string),
    requireTop2Divergence: !(values["no-require-top2-divergence"] as boolean),
    scoreGapMax:
      values["score-gap-max"] === "off"
        ? null
        : finite("--score-gap-max", values["score-gap-max"] as string),
    includeActualMismatch: values["include-actual-mismatch"] as boolean,
    includeActualUnknown: values["include-actual-unknown"] as boolean,
    budgetMs:
      values["budget-ms"] === undefined
        ? null
        : posInt("--budget-ms", values["budget-ms"] as string),
    maxPoints:
      values["max-points"] === undefined
        ? null
        : posInt("--max-points", values["max-points"] as string),
    onlyEntries:
      values["only-entries"] === undefined
        ? null
        : (values["only-entries"] as string)
            .split(",")
            .map((x) => Number.parseInt(x.trim(), 10))
            .filter((x) => Number.isInteger(x) && x >= 0),
    anchorSpec: (values.anchor as string | undefined) ?? null,
    dryRun: values["dry-run"] as boolean,
    quiet: values.quiet as boolean,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────

/** 进程 CPU 时间（ms，user+system）：用于在同机多任务竞争下给出可比的成本读数。 */
function cpuNowMs(): number {
  const u = process.cpuUsage()
  return (u.user + u.system) / 1000
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2))
  const startedAt = Date.now()
  const cpuStartedAt = cpuNowMs()
  const log = (...args: unknown[]) => {
    if (!cli.quiet) console.error("[branch-q-scan]", ...args)
  }

  const rawLog = JSON.parse(await readFile(join(cli.runDir, "game_state_log.json"), "utf-8"))
  let meta: { game_id?: string } = {}
  try {
    meta = JSON.parse(await readFile(join(cli.runDir, "meta.json"), "utf-8")) as typeof meta
  } catch {
    // meta 可选
  }
  const gameId = meta.game_id ?? cli.runDir.split(/[\\/]/).pop() ?? "unknown"

  const data = getData(CURRENT_VERSION)
  const entries = deserializeGameStateLog(data, rawLog)
  const sim = new SimAdapter(data)
  const policy = new BaselinePolicy()

  // 状态签名缓存（整局只算一次；93 条 × ~130KB）
  const sigCache = new Map<number, string>()
  const signatureOf = (index: number): string => {
    let sig = sigCache.get(index)
    if (sig === undefined) {
      sig = stableStateSignature(entries[index]!.state)
      sigCache.set(index, sig)
    }
    return sig
  }

  // ── 阶段 A：枚举决策点 + 剪枝 ──────────────────────────────────────────────
  interface PointPlan {
    entryIndex: number
    state: GameState
    actor: 0 | 1
    fullSlate: ActionInfoWithModification[]
    validFullIndices: number[]
    declareEndIndex: number | null
    rankedOrder: number[]
    policyChoiceIndex: number | null
    policyTopKeys: string[]
    scoreGap: number | null
    actualActionIndex: number | null
    actualMismatch: boolean
    prune: PruneDecision
  }

  const plans: PointPlan[] = []
  const warnings: string[] = []
  let decisionPointsTotal = 0
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (!entry.canResume) continue
    const state = entry.state
    if (state.phase !== "action") continue
    decisionPointsTotal++
    if (state.currentTurn == null) continue
    const actor = state.currentTurn as 0 | 1

    const slateMeta = await getCachedLegalActionsWithMeta(state)
    const fullSlate = slateMeta.full
    const validFullIndices = fullSlate
      .map((a, idx) => (a.validity === ActionValidity.VALID ? idx : -1))
      .filter((idx) => idx >= 0)
    const validActions = slateMeta.valid

    let rankedOrder: number[] = []
    let policyChoiceIndex: number | null = null
    let policyTopKeys: string[] = []
    let scoreGap: number | null = null
    if (validActions.length > 0) {
      const digest = buildPolicyTurnDigestFromGameState(state, actor, validActions)
      const decision = policy.choose(digest)
      const rankedValidIndices = decision.ranked.map((c) => Number(c.candidateId))
      rankedOrder = rankedValidIndices
        .map((vi) => validFullIndices[vi] ?? -1)
        .filter((idx) => idx >= 0)
      policyChoiceIndex =
        decision.selectedCandidateId != null
          ? (validFullIndices[Number(decision.selectedCandidateId)] ?? null)
          : null
      policyTopKeys = rankedValidIndices
        .slice(0, 2)
        .map((vi) => actionKeyOf(validFullIndices[vi] != null ? fullSlate[validFullIndices[vi]!] : undefined))
      if (decision.ranked.length >= 2) {
        const s0 = decision.ranked[0]?.finalScore
        const s1 = decision.ranked[1]?.finalScore
        if (typeof s0 === "number" && typeof s1 === "number") scoreGap = Math.abs(s0 - s1)
      }
    }

    // 实际行动推断（与 run-branch-q.ts 同口径；签名全部走缓存）
    let actualActionIndex: number | null = null
    const currentSig = signatureOf(i)
    let nextEntryIndex: number | null = null
    for (let j = i + 1; j < entries.length; j++) {
      if (!entries[j]!.canResume) continue
      if (signatureOf(j) !== currentSig) {
        nextEntryIndex = j
        break
      }
    }
    if (nextEntryIndex !== null) {
      const expected = signatureOf(nextEntryIndex)
      for (const idx of validFullIndices) {
        const stepped = await sim.step(state, idx, fullSlate)
        if (stableStateSignature(stepped.newState) === expected) {
          actualActionIndex = idx
          break
        }
      }
      if (actualActionIndex === null) {
        warnings.push(`entry#${i}: 实际行动无法从候选中机械推断（签名无一匹配）`)
      }
    }

    const actualMismatch =
      actualActionIndex !== null && policyChoiceIndex !== null && actualActionIndex !== policyChoiceIndex

    const prune = decidePrune({
      legalCount: validFullIndices.length,
      rankedKeys: policyTopKeys,
      rankedScoreGap: scoreGap,
      actualKnown: actualActionIndex !== null,
      actualMismatch,
      minLegal: cli.minLegal,
      requireTop2Divergence: cli.requireTop2Divergence,
      scoreGapMax: cli.scoreGapMax,
      includeActualMismatch: cli.includeActualMismatch,
      requireActual: !cli.includeActualUnknown,
    })

    plans.push({
      entryIndex: i,
      state,
      actor,
      fullSlate,
      validFullIndices,
      declareEndIndex:
        slateMeta.declareEndIndexFull >= 0 && validFullIndices.includes(slateMeta.declareEndIndexFull)
          ? slateMeta.declareEndIndexFull
          : null,
      rankedOrder,
      policyChoiceIndex,
      policyTopKeys,
      scoreGap,
      actualActionIndex,
      actualMismatch,
      prune,
    })
  }

  const selected = plans.filter((p) => p.prune.test)
  const skippedReasons: Record<string, number> = {}
  for (const p of plans) {
    if (p.prune.test) continue
    skippedReasons[p.prune.reason] = (skippedReasons[p.prune.reason] ?? 0) + 1
  }
  log(
    `枚举 ${plans.length}/${decisionPointsTotal} 个候选充分点；剪枝后待测 ${selected.length} 个` +
      `（Gate B top2-分歧=${cli.requireTop2Divergence ? "on" : "off"}，Gate C 实际偏离=` +
      `${cli.includeActualMismatch ? "on" : "off"}）`,
  )

  // ── 阶段 B：逐点自适应 K 估计 ─────────────────────────────────────────────
  const points: BranchQScanPointV1[] = []
  const ladder = adaptiveLadder(cli.kMin, cli.kMax)
  let tested = 0
  let rolloutsUsed = 0
  let budgetExceeded = false

  const planByEntry = new Map(plans.map((p) => [p.entryIndex, p]))
  for (const plan of plans) {
    const point: BranchQScanPointV1 = {
      entry_index: plan.entryIndex,
      round: plan.state.roundNumber,
      actor: plan.actor,
      legal_action_count: plan.validFullIndices.length,
      evaluated_count: 0,
      prune: plan.prune,
      policy_top_keys: plan.policyTopKeys,
      policy_choice_index: plan.policyChoiceIndex,
      actual_action_index: plan.actualActionIndex,
      actual_mismatch: plan.actualMismatch,
      k_used: 0,
      stages: [],
      report: null,
      elapsed_ms: 0,
      cpu_ms: 0,
      warnings: [],
    }
    if (!plan.prune.test) {
      points.push(point)
      continue
    }
    if (cli.dryRun) {
      points.push(point)
      continue
    }
    if (cli.maxPoints !== null && tested >= cli.maxPoints) {
      point.warnings.push("max-points 限额：未测")
      points.push(point)
      continue
    }
    if (cli.budgetMs !== null && Date.now() - startedAt > cli.budgetMs) {
      budgetExceeded = true
      point.warnings.push("budget-ms 超预算：未测")
      points.push(point)
      continue
    }

    if (cli.onlyEntries !== null && !cli.onlyEntries.includes(plan.entryIndex)) {
      point.warnings.push("only-entries 过滤：未测")
      points.push(point)
      continue
    }

    const pointStart = Date.now()
    const cpuPointStart = cpuNowMs()
    tested++
    const picked = choosePointCandidates({
      rankedOrder: plan.rankedOrder,
      actualActionIndex: plan.actualActionIndex,
      declareEndIndex: plan.declareEndIndex,
      validIndices: plan.validFullIndices,
      maxCandidates: cli.maxCandidates,
    })

    // 候选推进态缓存（每候选只 step 一次）
    const steppedByIndex = new Map<number, GameState>()
    const scoresByIndex = new Map<number, number[]>()
    const warningsForPoint: string[] = []
    const liveIndices: number[] = []
    for (const idx of picked) {
      const action = plan.fullSlate[idx]!
      const stepped = await sim.step(plan.state, idx, plan.fullSlate)
      if (stepped.newState.phase === "gameEnd" && stepped.newState.winner === null) {
        warningsForPoint.push(
          `候选 #${idx} (${action.type}) step 后落到无胜方 gameEnd，已跳过（疑似引擎 IO 判负路径）`,
        )
        continue
      }
      steppedByIndex.set(idx, stepped.newState)
      liveIndices.push(idx)
    }

    const toCandidate = (idx: number, detailed: { estimate: BranchQCandidateV1["phi"]; scores: number[] }): BranchQCandidateV1 => {
      const action = plan.fullSlate[idx]
      return {
        action_index: idx,
        action_type: action?.type ?? "unknown",
        skill_definition_id: skillDefinitionId(action),
        card_definition_id: cardDefinitionId(action),
        character_definition_id: characterDefinitionId(action),
        phi: detailed.estimate,
        phi_per_seed: detailed.scores,
        is_actual: plan.actualActionIndex === idx,
        is_policy_choice: plan.policyChoiceIndex === idx,
        policy_rank: plan.rankedOrder.indexOf(idx) + 1 || null,
      }
    }

    let report: BranchQReportV1 | null = null
    let kUsed = 0
    for (const k of ladder) {
      const priorLen = liveIndices.length > 0 ? (scoresByIndex.get(liveIndices[0]!)?.length ?? 0) : 0
      const newlyRun = Math.max(0, k - priorLen)
      const candidates: BranchQCandidateV1[] = []
      for (const idx of liveIndices) {
        const detailed = await estimatePotentialDetailed(steppedByIndex.get(idx)!, {
          perspective: plan.actor,
          rollouts: k,
          pairedSeedSet: cli.seedSet,
          batchSize: cli.batchSize,
          stateRef: `${gameId}#${plan.entryIndex}#c${idx}`,
          priorScores: scoresByIndex.get(idx) ?? [],
          data,
        })
        scoresByIndex.set(idx, detailed.scores)
        candidates.push(toCandidate(idx, detailed))
      }
      report = buildBranchQReport({
        gameId,
        entryIndex: plan.entryIndex,
        round: plan.state.roundNumber,
        actor: plan.actor,
        refPolicy: "baseline-policy",
        pairedSeedSet: cli.seedSet,
        rolloutsPerCandidate: k,
        legalActionCount: plan.validFullIndices.length,
        actualActionIndex: plan.actualActionIndex,
        candidates,
        warnings: warningsForPoint,
      })
      kUsed = k
      rolloutsUsed += newlyRun * liveIndices.length
      const half = report.regret_ci95
        ? (report.regret_ci95[1] - report.regret_ci95[0]) / 2
        : 0
      const deepenDecision = decideDeepen({
        regret: report.regret,
        ci: report.regret_ci95,
        tau: cli.tau,
        k,
        kMax: cli.kMax,
      })
      const deepens = deepenDecision.deepens
      point.stages.push({
        rollouts: k,
        ci_half: half,
        newly_run: newlyRun,
        deepens,
        stop_reason: deepens ? null : deepenDecision.reason,
      })
      if (!deepens) {
        log(
          `entry#${plan.entryIndex} r${plan.state.roundNumber} → ${report.verdict}` +
            `（停因=${deepenDecision.reason}） ` +
            `regret=${report.regret != null ? (report.regret * 100).toFixed(1) : "n/a"}pp ` +
            `K=${k} 半宽=${(half * 100).toFixed(1)}pp（${((Date.now() - pointStart) / 1000).toFixed(0)}s）`,
        )
        break
      }
      log(
        `entry#${plan.entryIndex} K=${k} 半宽=${(half * 100).toFixed(1)}pp > τ=${(cli.tau * 100).toFixed(1)}pp ⇒ 加深`,
      )
    }

    point.report = report
    point.k_used = kUsed
    point.evaluated_count = report?.candidates.length ?? 0
    point.warnings = [...warningsForPoint]
    point.elapsed_ms = Date.now() - pointStart
    point.cpu_ms = cpuNowMs() - cpuPointStart
    points.push(point)
  }

  // ── 阶段 C：汇总 ─────────────────────────────────────────────────────────
  const verdictCounts: Record<string, number> = {}
  for (const p of points) {
    if (p.k_used === 0) continue
    const v = p.report?.verdict ?? "unknown"
    verdictCounts[v] = (verdictCounts[v] ?? 0) + 1
  }

  const blunders = points
    .filter((p) => p.report?.verdict === "blunder" && p.report.regret != null && p.report.regret_ci95 != null)
    .map((p) => {
      const report = p.report!
      const best = report.candidates.reduce((a, b) => (b.phi.win_rate > a.phi.win_rate ? b : a))
      const actualCand = report.candidates.find((c) => c.is_actual) ?? null
      const keyOf = (idx: number | null) =>
        idx === null ? "none" : actionKeyOf(planByEntry.get(p.entry_index)?.fullSlate[idx])
      return {
        entry_index: p.entry_index,
        round: p.round,
        actor: p.actor,
        regret: report.regret!,
        regret_ci95: report.regret_ci95!,
        regret_ci95_method: report.regret_ci95_method ?? null,
        actual_action_index: report.actual_action_index,
        best_action_index: best.action_index,
        best_action_key: keyOf(best.action_index),
        actual_action_key: keyOf(report.actual_action_index),
        k_used: p.k_used,
        candidates_truncated: report.warnings.some((w) => w.includes("候选截断")),
      }
    })
    .sort((a, b) => b.regret - a.regret)

  const testedPoints = points.filter((p) => p.k_used > 0)
  const rolloutsIfFixedKMax = testedPoints.reduce(
    (acc, p) => acc + p.evaluated_count * cli.kMax,
    0,
  )
  const rolloutsIfFixedKMin = testedPoints.reduce(
    (acc, p) => acc + p.evaluated_count * cli.kMin,
    0,
  )

  const anchors = parseAnchorSpec(cli.anchorSpec, points)

  const elapsedMs = Date.now() - startedAt
  const out: BranchQScanV1 = {
    schema_version: "branch_q_scan.v1",
    game_id: gameId,
    run_dir: cli.runDir,
    generated_at: new Date().toISOString(),
    ref_policy: "baseline-policy",
    paired_seed_set: cli.seedSet,
    k_min: cli.kMin,
    k_max: cli.kMax,
    tau: cli.tau,
    max_candidates: cli.maxCandidates,
    min_legal: cli.minLegal,
    batch_size: cli.batchSize,
    prune_config: {
      require_top2_divergence: cli.requireTop2Divergence,
      score_gap_max: cli.scoreGapMax,
      include_actual_mismatch: cli.includeActualMismatch,
      require_actual: !cli.includeActualUnknown,
    },
    budget_ms: cli.budgetMs,
    dry_run: cli.dryRun,
    decision_points_total: decisionPointsTotal,
    tested,
    verdict_counts: verdictCounts,
    skipped_reasons: skippedReasons,
    points,
    blunders,
    budget: {
      rollouts_used: rolloutsUsed,
      rollouts_if_fixed_k_max: rolloutsIfFixedKMax,
      saved_ratio: rolloutsIfFixedKMax > 0 ? 1 - rolloutsUsed / rolloutsIfFixedKMax : 0,
      rollouts_if_fixed_k_min: rolloutsIfFixedKMin,
    },
    anchors,
    elapsed_ms: elapsedMs,
    cpu_ms: cpuNowMs() - cpuStartedAt,
    warnings: [
      ...warnings,
      ...(budgetExceeded ? [`budget-ms ${cli.budgetMs} 用尽：剩余点未测`] : []),
    ],
  }

  const outDir = cli.out ? resolve(cli.out) : join(cli.runDir, "branch-q-scan")
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, "branch-q-scan.json"), `${JSON.stringify(out, null, 2)}\n`, "utf-8")
  await writeFile(join(outDir, "report.md"), `${formatScanReport(out)}\n`, "utf-8")

  log(`落盘 ${outDir}/branch-q-scan.json + report.md（用时 ${(elapsedMs / 1000).toFixed(0)}s）`)
  console.log(
    JSON.stringify(
      {
        game_id: gameId,
        seed_set: cli.seedSet,
        decision_points_total: decisionPointsTotal,
        tested,
        verdict_counts: verdictCounts,
        blunders: blunders.map((b) => ({
          entry_index: b.entry_index,
          regret_pp: Number((b.regret * 100).toFixed(1)),
          ci_pp: b.regret_ci95.map((x) => Number((x * 100).toFixed(1))),
          method: b.regret_ci95_method,
        })),
        budget: out.budget,
        anchors: anchors
          ? { passed: anchors.passed, rows: anchors.rows }
          : null,
        elapsed_ms: elapsedMs,
        out: outDir,
      },
      null,
      2,
    ),
  )
}


main().catch((e) => {
  console.error(e)
  process.exit(1)
})
