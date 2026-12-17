// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import type { GamePlanV1 } from "../game-plan-v1.js"
import { applyPlanPatch, parsePlanPatchCommand, patchAnchorIndexOf, type PatchPlanTarget } from "../plan-patch.js"
import { portfolioCrossLayerIssues } from "../rule-chain.js"
import { computePlanId, validateGamePlan, type PlanValidationContext } from "../validate.js"

export { STAGE1_PATCH_FEATURES } from "../plan-patch.js"

/** Both arms use the same evidence/user message. Only the treatment appends teaching. */
export function compactReflectPatchSystem(stage1: boolean, maxOps = 8): string {
  const common = `Repair the frozen GamePlanV2 using the supplied battle evidence. Return one JSON object {"action":"patch","ops":[...]}, 1–${maxOps} ops. Every op needs a reason. Keep the intent graph, its entry/exit conditions, scripts, phases and layer routes fixed. Change execution only where evidence warrants it. Do not send a new tree.
For revise/remove give ruleRef (e.g. general:global:5, single:LABEL:phase:ID:5, general:intent:ID:global:5); revise takes when and/or then. For add use layer, then, optional when, scope (global or bare phase ID) or intentRef, and position (start/end or {before:ref}/{after:ref}). For other section ops give layer (general or single:LABEL). On a single tree omit layer and layer prefixes.
revise_opening replaces one section (chooseActive/mulligan/reroll) with entries, e.g. reroll [{"keepElements":["cryo"],"reason":"fund the next skill"}]. Use set_fallback(policy), revise_values(values), revise_roles(roles) or revise_budget(perTurn) when supported by evidence. Fields not targeted are preserved. Reuse actual IDs and the existing plan's condition/action shapes.`
  if (!stage1) return common
  return `${common}\n\nStage 1 additions (optional; no new intent nodes):
• For scoped dice, revise_opening(section:reroll,entries) with {"intentIds":["existingID"],"buckets":[{"kind":"element","element":"cryo","count":3},{"kind":"anySame","count":2}],"keepOmni":true,"reason":"fund next spend"}. Fixed elements first, then most common remaining color. Keep an unscoped fallback. Replace entries to remove an old bucket/scope.
• Replacement after defeat is not the lead: revise_on_defeat_choose_active(entries:[{when?,targetDefId,reason}]); first eligible living character in array order. Use revise_hand_policy(handPolicy) globally or revise_intent(intentRef,handPolicy) on an existing intent. protect/preferDiscard: [{cardDefId,when?,priority?,lastRound?,reason?}]; protect wins. latePlayMaxRound: [{cardDefId,round,when?,reason?}]. Replace the whole policy/defeat list to edit, or pass null to delete.
• Public tests in when: opponent.nextActive.defId/hp/aura/alive (next living in rotation); self/opponent active or characters.<id>.frozen/canAct; self/opponent.characters.withAura.<element>.count; endPhase.ifBothEndNow.opponent.active.projectedHp and endPhase.ifBothEndNow.self.supports.<id>.willTrigger (conditional on both ending now, not a guaranteed kill). Keep a payable alternative if the guard fails.`
}

/** Check the actual wire envelope before the legacy harness can project unknown keys away. */
export function frozenPatchEnvelopeIssue(raw: unknown, nativeReflect: boolean): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "expected a patch JSON object"
  const r = raw as Record<string, unknown>
  const keys = Object.keys(r)
  if (nativeReflect && r.action === "final") {
    if (keys.length === 1) return null
    const result = r.result as Record<string, unknown> | undefined
    if (keys.length !== 2 || !result || typeof result !== "object" || Array.isArray(result) ||
      Object.keys(result).some(k => k !== "predictionPostmortem" && k !== "ruleVerdicts")) {
      return "frozen final may only confirm accepted patches, with optional result.ruleVerdicts and result.predictionPostmortem; no plan or tree replacement"
    }
    if (result.predictionPostmortem !== undefined && typeof result.predictionPostmortem !== "string") return "predictionPostmortem must be a string"
    if (result.ruleVerdicts !== undefined && (!Array.isArray(result.ruleVerdicts) || result.ruleVerdicts.some(row =>
      !row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).some(k => !["ruleRef", "verdict", "justification", "falsifiableClaim"].includes(k))))) return "ruleVerdicts must be a list of review entries, not a plan"
    return null
  }
  if (r.action !== "patch") return "expected a patch; a full draft/final is not a patch"
  const extra = keys.filter(k => !(nativeReflect ? ["action", "ops", "predictionPostmortem"] : ["action", "ops"]).includes(k))
  if (extra.length) return `unexpected frozen patch keys: ${extra.join(", ")}`
  if (r.predictionPostmortem !== undefined && typeof r.predictionPostmortem !== "string") return "predictionPostmortem must be a string"
  return null
}

export function compactPatchLayerIssues(plan: GamePlanV1, ctx: PlanValidationContext, sequenceFields = true): string[] {
  const validation = validateGamePlan(plan, ctx, {
    strictRaw: true, sequenceFields, optionSequences: false, intentsRequireV2: true, strictV2IntentGuards: true,
  })
  return validation.issues.map(i => `${i.path}: ${i.message}`)
}

type ConsumedPatch = { ok: true; portfolio: PatchPlanTarget; touchedLayers: string[] } | { ok: false; issues: string[] }

/** Shared adjudication, independent of model transport, retries, ledger, timestamps and filesystem. */
export function consumeCompactReflectPatch(
  base: PatchPlanTarget, raw: unknown, ctx: PlanValidationContext | ((plan: GamePlanV1) => PlanValidationContext),
  stage1: boolean, maxOps = 8,
): ConsumedPatch {
  const issue = frozenPatchEnvelopeIssue(raw, false)
  if (issue) return { ok: false, issues: [issue] }
  const opts = {
    evolutionV3: true, frozenPatchMode: stage1 ? "stage1" as const : "v3" as const, preserveRawFields: true,
    anchorIndex: patchAnchorIndexOf(base, { evolutionV3: true }), maxOps,
  }
  const { ops } = raw as { ops: unknown }
  const parsed = parsePlanPatchCommand({ ops }, opts)
  if (!parsed.ok) return { ok: false, issues: parsed.errors }
  const applied = applyPlanPatch(base, parsed.cmd, opts)
  if (!applied.ok) return { ok: false, issues: applied.errors }
  const { portfolio, touchedLayers } = applied
  const layers = [{ label: "general", plan: portfolio.general }, ...portfolio.singles.map(s => ({ label: `single:${s.label}`, plan: s.plan }))]
  const issues = layers.flatMap(({ label, plan }) => compactPatchLayerIssues(plan, typeof ctx === "function" ? ctx(plan) : ctx).map(i => `${label} ${i}`))
  if (issues.length) return { ok: false, issues }
  const cross = portfolioCrossLayerIssues(portfolio, { evolutionV3: true })
  if (cross.length) return { ok: false, issues: cross.map(i => `${i.layerLabel} ${i.path}: ${i.message}`) }
  for (const { label, plan } of layers) if (touchedLayers.includes(label)) plan.planId = computePlanId(plan)
  return { ok: true, portfolio, touchedLayers }
}
