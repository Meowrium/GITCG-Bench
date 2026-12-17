// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import getData from "@gi-tcg/data"
import type { GamePlanV2 } from "../game-plan-v2.js"
import { validateGamePlan } from "../validate.js"
import { v4StageGateIssues } from "../v4-stage-gate.js"
import { parseGameVersion } from "../version.js"
import type { V3ConfigV1 } from "./v3-config.js"
import { v4FieldPathsPresentIn } from "./v4-behavior-id.js"

/** Additional checks only for the V4 treatment or its explicitly registered V3 control.
 * Ordinary V3 runs keep their existing validation, loader normalization and identity. */
export function populationExpressionIssues(plan: unknown, config: V3ConfigV1, strictV3Control = false, general = true): string[] {
  if (config.arm !== "v4-me-mental" && !strictV3Control) return []
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return ["plan: expected an object"]
  if (config.arm !== "v4-me-mental") {
    return v4FieldPathsPresentIn([{ route: general ? "general" : "single", plan }])
      .map(path => `V3 control cannot execute V4 field ${path}`)
  }
  const tree = plan as GamePlanV2
  if (tree.version !== "GamePlanV2") return ["version: V4 expression requires GamePlanV2"]
  if (tree.context?.deckCode !== config.deckCode) return ["context.deckCode: not the registered deck"]
  if (tree.context?.gameVersion !== config.gameVersion) return ["context.gameVersion: not the registered version"]
  if (general && tree.context?.opponent?.kind !== "unknown_deck") return ["context.opponent.kind: expected unknown_deck for General"]
  const validation = validateGamePlan(tree, {
    deck: DEFAULT_ASSETS_MANAGER.decode(config.deckCode),
    ...(tree.context.opponent?.kind === "known_deck" ? { opponentDeck: DEFAULT_ASSETS_MANAGER.decode(tree.context.opponent.deckCode) } : {}),
    data: getData(parseGameVersion(config.gameVersion)),
  }, { sequenceFields: true, optionSequences: false, intentsRequireV2: true, strictV2IntentGuards: true })
  return [...validation.issues, ...v4StageGateIssues(plan, general)].map(i => `${i.path}: ${i.message}`)
}
