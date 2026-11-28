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

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import getData from "@gi-tcg/data"
import type { GamePlanV1 } from "../../game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "../../game-plan-v2.js"
import { planSamplingMetaOf } from "../../game-plan-v1.js"
import { applyPlanPatch, type PlanPatchCommand } from "../../plan-patch.js"
import { loadPortfolioWithValidation } from "../../portfolio.js"
import { computePlanId, normalizePlanNumericFields, validateGamePlan } from "../../validate.js"
import { applyFirstGenerationLineage } from "../../plan-lineage.js"
import { parseGameVersion } from "../../version.js"
import { runAgentLoop, type AgentLoopOptions, type AgentLoopOutcome } from "../agent-loop.js"
import { assessArtifactQuality, type ArtifactQualityAssessment } from "../artifact-quality.js"
import { landPlanArtifacts, writeHarnessSidecars, type PlanLandingResult } from "../plan-landing.js"
import {
  portfolioInputPlanPaths,
  portfolioPlanProducts,
  workingFromLanded,
  writePortfolioManifest,
  type WorkingPortfolio,
} from "../reflect-portfolio.js"
import { portfolioManifestFileName } from "./quality.js"

export interface PortfolioComposeOptions {
  portfolioPath: string
  outDir: string
  turns: number
  moduleBudget: number
  perTurnModules: number
  maxPatchOps: number
  maxTokens: number
  maxTokensSource: "cli" | "env" | "fallback"
  temperature: number
  seed?: number
  model?: string
  thinkingEffort?: string
  thinking: boolean
  stream: boolean
}

type ComposeResponder = NonNullable<AgentLoopOptions<WorkingPortfolio>["responder"]>

function behaviorOf(plan: AnyGamePlanV1V2): Record<string, unknown> {
  const intents = plan.version === "GamePlanV2" && Array.isArray(plan.intents) ? plan.intents : undefined
  return {
    opening: plan.opening,
    selectCard: plan.selectCard ?? [],
    fallback: plan.fallback,
    rules: plan.rules,
    phases: plan.phases,
    ...(intents !== undefined ? { intents } : {}),
  }
}

function summaryOf(plan: AnyGamePlanV1V2): Record<string, unknown> {
  const intents = plan.version === "GamePlanV2" && Array.isArray(plan.intents)
    ? plan.intents.map((intent) => ({
      id: intent.id,
      entry_priority: intent.entry_priority,
      rules: intent.rules.length,
      scriptSteps: intent.script?.steps?.length ?? 0,
    }))
    : undefined
  return {
    planId: plan.planId,
    globalRules: plan.rules.length,
    phases: plan.phases.map((p) => ({ phaseId: p.phaseId, rules: p.rules.length })),
    opening: plan.opening,
    selectCard: plan.selectCard ?? [],
    fallback: plan.fallback,
    ...(intents !== undefined ? { intents } : {}),
    generalFullTextModule: "general_plan",
  }
}

/** 组合会话首轮输入：General 摘要 + 全部 Single 的可 patch 行为差异。 */
export function buildPortfolioComposeUserPrompt(working: WorkingPortfolio): string {
  const singles = working.singles.map((single) => ({
    label: single.label,
    opponentDeckCode: single.opponentDeckCode,
    planId: single.plan.planId,
    behavior: behaviorOf(single.plan),
    fullTextModule: `single_plan id=${single.label}`,
  }))
  return [
    "# General summary and opening/fallback contract",
    JSON.stringify(summaryOf(working.general), null, 2),
    "# All Single differences",
    "Each entry below is the complete patch-relevant behavior of one Single, not a separate General. Reconcile all of them together; request full current JSON only when more context is needed.",
    JSON.stringify(singles, null, 2),
    "# Required completion",
    'Check every routed Single+General pair. Preserve valid specialization, remove only demonstrated composition defects, then emit {"action":"final"} with no payload.',
  ].join("\n\n")
}

function validateTree(plan: GamePlanV1, label: string): string[] {
  const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode)
  const opponent = plan.context.opponent
  const opponentDeck = opponent.kind === "mirror" ? deck
    : opponent.kind === "known_deck" ? DEFAULT_ASSETS_MANAGER.decode(opponent.deckCode)
      : undefined
  const version = parseGameVersion(plan.context.gameVersion)
  const result = validateGamePlan(plan, {
    deck,
    opponentDeck,
    ...(version !== undefined ? { data: getData(version) } : {}),
  })
  return result.ok ? [] : result.issues.map((issue) => `${label} ${issue.path}: ${issue.message}`)
}

export function portfolioCompositionIssues(working: WorkingPortfolio): string[] {
  const issues = [
    ...validateTree(working.general, "general"),
    ...working.singles.flatMap((single) => validateTree(single.plan, `single:${single.label}`)),
  ]
  const quality = assessArtifactQuality({
    portfolio: { general: working.general, singles: working.singles },
    terminatedBy: "final",
    scopeComplete: true,
  })
  return [...issues, ...quality.issues]
}

function withSampling(working: WorkingPortfolio, args: PortfolioComposeOptions): WorkingPortfolio {
  const sampling = planSamplingMetaOf({
    temperature: args.temperature,
    seed: args.seed,
    thinkingEffort: args.thinkingEffort,
    maxTokens: args.maxTokens,
    maxTokensSource: args.maxTokensSource,
    model: args.model,
    stream: args.stream,
  })
  const update = (plan: GamePlanV1): GamePlanV1 => {
    const next = normalizePlanNumericFields({ ...plan, sampling })
    // 首代谱系接管（所有层，含未被 patch 触及的层）：compose 产出的是 r0 组合，没有上一代
    // 发布物，也没有需要记录的中间工作树；author 草稿里模型自写的 parentPlanId 与 patch
    // 合并留下的 derivedFromPlanId 都在这里清除。谱系字段不进 planId ⇒ 清字段不改内容寻址。
    applyFirstGenerationLineage(next)
    next.planId = computePlanId(next)
    return next
  }
  return {
    general: update(working.general),
    singles: working.singles.map((single) => ({ ...single, plan: update(single.plan) })),
  }
}

export interface PortfolioComposeResult {
  outcome: AgentLoopOutcome<WorkingPortfolio>
  landing: PlanLandingResult
  assessment: ArtifactQualityAssessment
}

export async function runPortfolioCompose(
  args: PortfolioComposeOptions,
  systemPrompt: string,
  responder?: ComposeResponder,
): Promise<PortfolioComposeResult> {
  const loaded = await loadPortfolioWithValidation(args.portfolioPath)
  for (const warning of loaded.warnings) console.warn(`[portfolio warn] ${warning}`)
  let working: WorkingPortfolio = {
    general: loaded.portfolio.general,
    singles: loaded.portfolio.singles.map((single) => ({
      label: single.label,
      opponentDeckCode: single.opponentDeckCode,
      plan: single.plan,
    })),
  }
  const initialIssues = portfolioCompositionIssues(working)
  if (initialIssues.length > 0) throw new Error(`组合输入不合格：\n${initialIssues.join("\n")}`)
  const initialUser = buildPortfolioComposeUserPrompt(working)
  await mkdir(args.outDir, { recursive: true })
  await writeFile(join(args.outDir, "compose.prompt.txt"), `${systemPrompt}

${initialUser}
`, "utf-8")

  const outcome = await runAgentLoop<WorkingPortfolio>({
    // 会话身份写入 <out>/compose.harness.json 的 label（此前误用 "reflect"，产物无法区分组合审查与反思会话）
    label: "compose",
    system: systemPrompt,
    initialUser,
    maxTurns: args.turns,
    showTurnBudget: true,
    disallowFinalTurnModuleRequests: true,
    moduleBudget: args.moduleBudget,
    perTurnModuleLimit: args.perTurnModules,
    llm: {
      model: args.model,
      maxTokens: args.maxTokens,
      temperature: args.temperature,
      seed: args.seed,
      thinking: args.thinking,
      stream: args.stream,
      reasoningEffort: args.thinkingEffort,
    },
    ...(responder !== undefined ? { responder } : {}),
    resolveModules: async (requests) => requests.map((request) => {
      if (request.kind === "general_plan") {
        return { key: request.kind, content: JSON.stringify(working.general, null, 2) }
      }
      if (request.kind === "single_plan") {
        const single = working.singles.find((item) => item.label === String(request.id))
        return single === undefined
          ? { key: `${request.kind}:${String(request.id)}`, content: `(unknown Single label ${String(request.id)})` }
          : { key: `${request.kind}:${single.label}`, content: JSON.stringify(single.plan, null, 2) }
      }
      if (request.kind === "portfolio_diff") {
        return { key: request.kind, content: buildPortfolioComposeUserPrompt(working) }
      }
      return { key: request.kind, content: `(unknown module kind ${request.kind}; available: general_plan / single_plan / portfolio_diff)` }
    }),
    applyPatch: async (command) => {
      if (!Array.isArray(command.ops) || command.ops.length === 0 || command.ops.length > args.maxPatchOps) {
        return { ok: false, issues: [`patch.ops 必须包含 1..${args.maxPatchOps} 个操作`] }
      }
      const applied = applyPlanPatch(working, command as PlanPatchCommand)
      if (!applied.ok) return { ok: false, issues: applied.errors }
      const next: WorkingPortfolio = {
        general: applied.portfolio.general,
        singles: applied.portfolio.singles.map((single) => {
          const source = working.singles.find((item) => item.label === single.label)
          if (source === undefined) throw new Error(`patch 产生了未知 Single ${single.label}`)
          return { ...source, plan: single.plan }
        }),
      }
      const issues = portfolioCompositionIssues(next)
      if (issues.length > 0) return { ok: false, issues }
      working = next
      return {
        ok: true,
        issues: [],
        statsNote: `composition valid: general rules=${working.general.rules.length}; singles=${working.singles.map((s) => `${s.label}:${s.plan.rules.length}`).join(",")}`,
      }
    },
    check: (_action, payload) => {
      if (payload !== null && payload !== undefined) {
        return { ok: false, issues: ["组合审查只接受 patch 与裸 final，不接受全量 draft/final"] }
      }
      const issues = portfolioCompositionIssues(working)
      return issues.length > 0
        ? { ok: false, issues }
        : { ok: true, issues: [], result: working, statsNote: "all routed portfolios pass structure and initial-action checks" }
    },
  })

  let assessment = assessArtifactQuality({
    portfolio: working,
    terminatedBy: outcome.stats.terminatedBy,
    scopeComplete: outcome.status === "final",
  })
  if (outcome.status === "final" && !assessment.admissible) {
    outcome.status = "failed"
    outcome.stats.terminatedBy = "failed"
    outcome.stats.error = assessment.issues.join("; ")
    assessment = { ...assessment, diagnosticOnly: true }
  }
  const finalWorking = assessment.admissible ? withSampling(working, args) : null
  const landing = await landPlanArtifacts({
    products: portfolioPlanProducts({
      outDir: args.outDir,
      tag: "r0",
      singleLabels: working.singles.map((single) => single.label),
      working: finalWorking,
      inputPlanPaths: portfolioInputPlanPaths(args.portfolioPath, loaded.portfolio.manifest),
    }),
    salvage: false,
    onLanded: (result) => {
      outcome.stats.planWritten = result.planWritten
      outcome.stats.salvage = result.salvage
    },
    writeSidecars: () => writeHarnessSidecars(args.outDir, outcome, { base: join(args.outDir, "compose") }),
    afterWrite: async (written) => {
      if (finalWorking === null) return
      const landed = workingFromLanded({ working: finalWorking, outDir: args.outDir, tag: "r0", written })
      const currentPath = await writePortfolioManifest({ outDir: args.outDir, tag: "r0", working: landed })
      await writeFile(join(args.outDir, portfolioManifestFileName(0)), await readFile(currentPath, "utf-8"), "utf-8")
      await writeFile(join(args.outDir, "compose.assessment.json"), `${JSON.stringify(assessment, null, 2)}
`, "utf-8")
    },
  })
  return { outcome, landing, assessment }
}
