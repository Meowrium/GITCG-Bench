// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Version } from "@gi-tcg/core"
import { v3OwnDeckFaces } from "../cli/run-plan-author.js"
import type { PlanMetricSetV1 } from "../metric-plan.js"
import type { SeedPoolsV1 } from "../seed-pools.js"
import type { BudgetLedger } from "./v3-budget.js"
import { routeAExperimentEnabled, v3ArmPartsOf, v3ConfigRunIdentityOf, v3StagesOf, type V3ConfigV1 } from "./v3-config.js"
import { v4LaunchPreflightErrors } from "./v4-launch-plan.js"
import { createV3PopulationActors } from "./v3-population-actors.js"
import { runV3PopulationCycle, type V3PopPorts } from "./v3-population-cycle.js"
import { createV3PopulationGamePorts } from "./v3-population-games.js"
import { createV3PopulationOperatorPorts } from "./v3-population-operator-ports.js"
import type { V3GamesReserve } from "./v3-games-ports.js"

/** Production wiring only. All comparisons use the frozen inputs and the same run ledger. */
export async function runV3PopulationExperiment(input: {
  operatorSeedKey?: string
  providers: Record<string, { baseUrl: string; apiKeyEnv: string }>
  config: V3ConfigV1; workspaceRoot: string; seedPools: SeedPoolsV1; runDir: string
  budgetDir: string; ledger: BudgetLedger; reserve: V3GamesReserve; metricSet: PlanMetricSetV1
  traceSignatures?: "full" | "lean"
  stratifiedDiversity?: boolean
  includeMechanismTelemetry?: boolean
  strictPlanValidation?: boolean
  me2NarrowGlobalGuard?: boolean
  allowPartialMe2Admission?: boolean
}) {
  const { config, workspaceRoot, seedPools, runDir, budgetDir, ledger, reserve } = input
  if (!v3ArmPartsOf(config.arm).population || !config.population) throw new Error("unsupported population arm")
  if (config.arm === "v4-me-mental" && !routeAExperimentEnabled(config.runConfig)) {
    throw new Error("v4-me-mental requires all seven V4 expression features and turn solver OFF")
  }
  if (input.operatorSeedKey !== undefined && config.arm === "v3-me-mental" && config.runConfig !== undefined) {
    throw new Error("the registered V3 expression control must use the legacy identity and turn solver OFF")
  }
  // 配置 → 命令能力预检：声明的 V4 能力若无命令能承载，**在第一次付费调用前**拒绝
  // （author/reflect/rewrite 均已接线；本闸兜能力表回退）
  const launchErrors = v4LaunchPreflightErrors(v3ConfigRunIdentityOf(config))
  if (launchErrors.length > 0) throw new Error(launchErrors.join("\n"))
  const ownCardFaces = await v3OwnDeckFaces(config.deckCode, config.gameVersion as Version)
  const strictV3Control = input.operatorSeedKey !== undefined && config.arm === "v3-me-mental"
  const actors = createV3PopulationActors({ config, strictV3Control, workspaceRoot, budgetDir, runDir, providers: input.providers })
  const operators = await createV3PopulationOperatorPorts({ config, strictV3Control, ...(input.strictPlanValidation === true ? { strictPlanValidation: true } : {}), ...(input.me2NarrowGlobalGuard === true ? { me2NarrowGlobalGuard: true } : {}), workspaceRoot, ledger, ownCardFaces, env: process.env })
  const games = createV3PopulationGamePorts({ config, workspaceRoot, seedPools, trainingOpponents: config.evolutionOpponents.flatMap(g => g.opponents), options: { reserve, strictV3Control, ...(input.traceSignatures !== undefined ? { traceSignatures: input.traceSignatures } : {}), ...(input.includeMechanismTelemetry === true ? { includeMechanismTelemetry: true } : {}) } })
  const ports: V3PopPorts = { ...actors, ...operators, ...games, usage: async () => (await ledger.snapshot()).committed }
  const metricPolarity: Record<string, "lower" | "higher"> = {}
  for (const m of input.metricSet.metrics) {
    const points = m.deltaSlices ?? (m.checkpoint ? [m.checkpoint] : [])
    if (config.metrics.metricIds.includes(m.id) && m.view === "decision-side" && m.layer === "general" && m.direction && points.length && points.every(p => p.round <= 2)) metricPolarity[m.id] = m.direction
  }
  return runV3PopulationCycle({ config, operatorSeedKey: input.operatorSeedKey, seedPools, outDir: runDir, ports, stages: v3StagesOf(config.population), ownFaces: [ownCardFaces], metricPolarity, ...(input.stratifiedDiversity === true ? { stratifiedDiversity: true } : {}), ...(input.includeMechanismTelemetry === true ? { includeMechanismTelemetry: true } : {}), ...(input.allowPartialMe2Admission === true ? { allowPartialMe2Admission: true } : {}) })
}
