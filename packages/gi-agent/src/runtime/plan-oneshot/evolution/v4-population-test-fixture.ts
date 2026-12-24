// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { GamePlanV2 } from "../game-plan-v2.js"
import { computePlanId } from "../validate.js"
import { TURN_SOLVER_DISABLED } from "./turn-solver-config.js"
import { ROUTE_A_PLAN_FEATURES, type V4RunConfigV1 } from "./v4-behavior-id.js"

export const V4_EXPRESSION_FIXTURE: V4RunConfigV1 = { schema: "v4-runtime-config/1", planFeatures: ROUTE_A_PLAN_FEATURES, turnSolver: TURN_SOLVER_DISABLED }

/** Real deck IDs but synthetic decisions. Requires no match, evidence data or network. */
export function withExpressionFields(base: GamePlanV1, lastRound = 3): GamePlanV2 {
  const deck = DEFAULT_ASSETS_MANAGER.decode(base.context.deckCode)
  const stages = ["opening", "convert", "close"] as const
  const when = (value: number) => [{ field: "round", op: "==" as const, value }]
  const plan: GamePlanV2 = {
    ...base, version: "GamePlanV2",
    opening: { ...base.opening, reroll: [{ buckets: [{ kind: "anySame", count: 3 }], keepOmni: true, intentIds: ["opening"], reason: "preserve opening dice" }] },
    onDefeatChooseActive: [{ targetDefId: deck.characters[0]!, reason: "next active" }],
    handPolicy: { protect: [{ cardDefId: deck.cards[0]!, lastRound, when: [{ field: "endPhase.ifBothEndNow.opponent.active.projectedHp", op: ">", value: 0 }], reason: "save card" }] },
    rules: [{ priority: 60, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
    intents: stages.map((phaseClass, i) => ({
      id: phaseClass, phaseClass, entry_priority: 30 - i, entry_when: when(i + 1),
      allowEarlyEndForInitiative: i === 2,
      rules: [{ priority: 10, when: [], then: { action_case: "useSkill" }, reason: "use a skill" }],
      ...(i < 2 ? { next: [{ condition: when(i + 2), to: stages[i + 1]!, priority: 1 }] } : {}),
    })),
  }
  return { ...plan, planId: computePlanId(plan) }
}
