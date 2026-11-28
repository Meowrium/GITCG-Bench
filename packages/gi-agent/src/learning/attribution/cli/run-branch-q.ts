// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * run-branch-q — 单决策点候选行动 Φ 比较（无 NN 的 blunder/brilliance 度量）
 *
 * 用法（仓库根目录，不要带 NODE_ENV=development）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/run-branch-q.ts \
 *     --run-dir output/attribution-testdata/game-0001 --entry 22 \
 *     [--rollouts 32] [--seed-set branch-q-v1] [--max-candidates 16] [--out <dir>]
 *
 * 输出：<out>/branch-q.json（BranchQReportV1）+ branch-q.md；stdout 打 verdict 摘要。
 */

import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  serializeGameStateLog,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import { getCachedLegalActionsWithMeta } from "../../../runtime/adapters/legal-actions-cache.js"
import type { ActionInfoWithModification } from "../../../runtime/adapters/internal-types.js"
import { BaselinePolicy } from "../../../runtime/policy/baseline-policy.js"
import { buildPolicyTurnDigestFromGameState } from "../../../runtime/policy/candidate-semantics.js"
import { ActionValidity } from "@gi-tcg/typings"

import { estimatePotentialDetailed } from "../potential.js"
import {
  buildBranchQReport,
  chooseEvaluatedIndices,
  formatBranchQReport,
} from "../branch-q.js"
import type { BranchQCandidateV1 } from "../types.js"

function parseCli() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      entry: { type: "string" },
      rollouts: { type: "string", default: "32" },
      "seed-set": { type: "string", default: "branch-q-v1" },
      "max-candidates": { type: "string", default: "16" },
      "batch-size": { type: "string", default: "8" },
      out: { type: "string", default: "" },
      quiet: { type: "boolean", default: false },
    },
    strict: true,
  })
  if (!values["run-dir"] || values.entry == null) {
    console.error("缺少 --run-dir <game 目录> 或 --entry <状态日志条目下标>")
    process.exit(1)
  }
  return {
    runDir: resolve(values["run-dir"]!),
    entryIndex: Number.parseInt(values.entry!, 10),
    rollouts: Number.parseInt(values.rollouts!, 10),
    seedSet: values["seed-set"]!,
    maxCandidates: Number.parseInt(values["max-candidates"]!, 10),
    batchSize: Number.parseInt(values["batch-size"]!, 10),
    out: values.out!,
    quiet: values.quiet!,
  }
}

// ── defId 提取（与 branch-eval 同口径）─────────────────────────────────────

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

// ── 实际行动推断（branch-eval 同口径：候选推进态签名 == 下一可恢复条目签名）──

function stableStateSignature(state: GameState): string {
  return JSON.stringify(serializeGameStateLog([{ state, canResume: true }]))
}

async function inferActualActionIndex(
  sim: SimAdapter,
  state: GameState,
  actions: ActionInfoWithModification[],
  expectedNextState: GameState,
  validIndices: number[],
): Promise<number | null> {
  const expected = stableStateSignature(expectedNextState)
  for (const i of validIndices) {
    const stepped = await sim.step(state, i, actions)
    if (stableStateSignature(stepped.newState) === expected) {
      return i
    }
  }
  return null
}

async function main() {
  const cli = parseCli()
  const log = (...args: unknown[]) => {
    if (!cli.quiet) console.error("[branch-q]", ...args)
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
  const target = entries[cli.entryIndex]
  if (!target) {
    console.error(`entry #${cli.entryIndex} 不存在（共 ${entries.length} 条）`)
    process.exit(1)
  }
  if (!target.canResume || target.state.phase !== "action") {
    console.error(
      `entry #${cli.entryIndex} 不是可恢复的 action 决策点（canResume=${target.canResume}, phase=${target.state.phase}）`,
    )
    process.exit(1)
  }

  const state = target.state
  const actor = state.currentTurn as 0 | 1
  const sim = new SimAdapter(data)
  // 索引空间：引擎 actionPhase 把 chosenActionIndex 索引进**完整 slate**（含 NO_DICE 等无效项），
  // 而 sim.legalActions 只返回 VALID 子集。branch-Q 全程用完整 slate 下标，
  // 候选枚举 = 完整 slate 中 validity === VALID 的下标。
  const slateMeta = await getCachedLegalActionsWithMeta(state)
  const fullSlate = slateMeta.full
  const validFullIndices = fullSlate
    .map((a, i) => (a.validity === ActionValidity.VALID ? i : -1))
    .filter((i) => i >= 0)
  // valid 数组与 validFullIndices 一一对应（同对象引用、同序）
  const validActions = slateMeta.valid
  log(
    `entry#${cli.entryIndex} round=${state.roundNumber} actor=${actor} ` +
      `完整 slate ${fullSlate.length} 个 / 合法 ${validFullIndices.length} 个`,
  )

  // baseline 排名（候选截断 + 策略首选标记；digest 吃 VALID 子集，下标需映射回完整 slate）
  const policy = new BaselinePolicy()
  const digest = buildPolicyTurnDigestFromGameState(state, actor, validActions)
  const decision = policy.choose(digest)
  const rankedOrderValid = decision.ranked.map((c) => Number(c.candidateId))
  const rankedOrder = rankedOrderValid
    .map((vi) => validFullIndices[vi] ?? -1)
    .filter((i) => i >= 0)
  const policyChoiceIndex =
    decision.selectedCandidateId != null
      ? (validFullIndices[Number(decision.selectedCandidateId)] ?? null)
      : null

  // 实际行动：找下一个签名不同的可恢复条目做匹配
  const warnings: string[] = []
  let actualActionIndex: number | null = null
  const currentSignature = stableStateSignature(state)
  let nextEntry: (typeof entries)[number] | null = null
  for (let i = cli.entryIndex + 1; i < entries.length; i++) {
    const candidate = entries[i]
    if (!candidate?.canResume) continue
    if (stableStateSignature(candidate.state) !== currentSignature) {
      nextEntry = candidate
      break
    }
  }
  if (nextEntry) {
    actualActionIndex = await inferActualActionIndex(sim, state, fullSlate, nextEntry.state, validFullIndices)
    if (actualActionIndex === null) {
      warnings.push("实际行动无法从候选中机械推断（签名无一匹配）")
    }
  } else {
    warnings.push("该决策点之后无可恢复条目（可能是最后一动）：实际行动不可得")
  }

  const picked = chooseEvaluatedIndices({
    legalActionCount: fullSlate.length,
    rankedOrder,
    actualActionIndex,
    maxCandidates: cli.maxCandidates,
  }).filter((i) => validFullIndices.includes(i))
  log(
    `评估 ${picked.length}/${validFullIndices.length} 个候选 × ${cli.rollouts} rollouts` +
      `（实际=${actualActionIndex ?? "?"}, 策略首选=${policyChoiceIndex ?? "?"}）`,
  )

  // 逐候选：step → Φ 估计（同一 paired seed set，Q 差分的方差控制核心）
  const candidates: BranchQCandidateV1[] = []
  for (const actionIndex of picked) {
    const action = fullSlate[actionIndex]!
    const stepped = await sim.step(state, actionIndex, fullSlate)
    // 护栏：合法候选 step 后落到 winner=null 的 gameEnd = 引擎侧 IO 判负被 falsy-winner 吞掉
    // （gotWinner(0) 跳过 setWinner），典型诱因是索引空间错配。宁可拒测也不出假 Φ。
    if (stepped.newState.phase === "gameEnd" && stepped.newState.winner === null) {
      warnings.push(
        `候选 #${actionIndex} (${action.type}) step 后落到无胜方 gameEnd，已跳过（疑似引擎 IO 判负路径）`,
      )
      continue
    }
    const t0 = Date.now()
    const detailed = await estimatePotentialDetailed(stepped.newState, {
      perspective: actor,
      rollouts: cli.rollouts,
      pairedSeedSet: cli.seedSet,
      batchSize: cli.batchSize,
      stateRef: `${gameId}#${cli.entryIndex}#c${actionIndex}`,
      data,
    })
    const phi = detailed.estimate
    const policyRank = rankedOrder.indexOf(actionIndex)
    candidates.push({
      action_index: actionIndex,
      action_type: action.type,
      skill_definition_id: skillDefinitionId(action),
      card_definition_id: cardDefinitionId(action),
      character_definition_id: characterDefinitionId(action),
      phi,
      // W1.3：逐种子得分随候选落档 ⇒ regret CI 走配对差分 bootstrap
      phi_per_seed: detailed.scores,
      is_actual: actualActionIndex === actionIndex,
      is_policy_choice: policyChoiceIndex === actionIndex,
      policy_rank: policyRank >= 0 ? policyRank + 1 : null,
    })
    log(
      `候选 #${actionIndex} ${action.type} Q=${(phi.win_rate * 100).toFixed(1)}% ` +
        `CI=[${(phi.ci95[0] * 100).toFixed(1)},${(phi.ci95[1] * 100).toFixed(1)}] (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    )
  }

  const report = buildBranchQReport({
    gameId,
    entryIndex: cli.entryIndex,
    round: state.roundNumber,
    actor,
    refPolicy: "baseline-policy",
    pairedSeedSet: cli.seedSet,
    rolloutsPerCandidate: cli.rollouts,
    legalActionCount: validFullIndices.length,
    actualActionIndex,
    candidates,
    warnings,
  })

  const outDir = cli.out ? resolve(cli.out) : join(cli.runDir, `branch-q-entry${cli.entryIndex}`)
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, "branch-q.json"), `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  await writeFile(join(outDir, "branch-q.md"), `${formatBranchQReport(report)}\n`, "utf-8")

  console.log(JSON.stringify({
    game_id: report.game_id,
    entry_index: report.entry_index,
    round: report.round,
    actor: report.actor,
    evaluated: `${report.evaluated_count}/${report.legal_action_count}`,
    actual_action_index: report.actual_action_index,
    regret: report.regret,
    regret_ci95: report.regret_ci95,
    verdict: report.verdict,
    out: outDir,
  }, null, 2))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
