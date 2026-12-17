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

import type { RpcAction } from "./action-match.js"
import { openTrustedActionClone, type PublicActionRef, type ViewCloneResult } from "./tactical-public-engine.js"
import { hasInertHiddenCardListeners, rpcTableOf, samePublicRpcSlate } from "./tactical-dice-slate.js"
import { trustedTacticalAuditOf } from "./tactical-audit.js"
import type { Version } from "@gi-tcg/core"
import type { TacticalTraceBranch, TacticalTraceStep } from "./turn-solver.js"
import { ActionValidity } from "@gi-tcg/typings"

const orderedEqual = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => b[i] === v)
const costKey = (cost: readonly {type: number; count: number}[]) => cost.filter(c => c.count > 0).map(c => `${c.type}:${c.count}`).sort().join(",")

type ActionIdentity = Pick<PublicActionRef, "type" | "definitionId" | "cardId" | "fast" | "targetIds">
export function sameProofAction(a: ActionIdentity, b: ActionIdentity): boolean {
  return a.type === b.type && a.definitionId === b.definitionId && a.cardId === b.cardId && a.fast === b.fast && orderedEqual(a.targetIds, b.targetIds)
}

/** Every certified root-to-leaf sequence of our own actions. Opponent choices are re-proved, never played. */
export function proofPaths(steps: readonly TacticalTraceStep[], branches: readonly TacticalTraceBranch[]): readonly (readonly TacticalTraceStep[])[] {
  if (!branches.length) return [steps]
  return branches.flatMap(branch => proofPaths([...steps, ...branch.steps], branch.branches ?? []))
}

/** Engine slate indices are not stable across legal-action enumeration. Match content, rejecting ambiguity. */
export function proofRpcMatch(action: RpcAction, ref: PublicActionRef): boolean {
  const inner = action.action
  if (!inner || inner.$case !== ref.type || action.validity !== ActionValidity.VALID || action.isFast !== ref.fast) return false
  if (costKey(action.requiredCost) !== costKey(ref.cost) || !orderedEqual([...action.autoSelectedDice].sort(), [...ref.autoSelectedDice].sort())) return false
  switch (inner.$case) {
    case "useSkill": return inner.value.skillDefinitionId === ref.definitionId && orderedEqual(inner.value.targetIds, ref.targetIds)
    case "playCard": return inner.value.cardId === ref.cardId && inner.value.cardDefinitionId === ref.definitionId && orderedEqual(inner.value.targetIds, ref.targetIds)
    case "switchActive": return inner.value.characterDefinitionId === ref.definitionId && orderedEqual([inner.value.characterId], ref.targetIds)
    // No public target-die binding in the ref: do not execute this as a proof step.
    case "elementalTuning": return false
    case "declareEnd": return true
  }
}

/** Overapproximation of events between successive action requests. Without a switch listener
 * audit, reject explicit and automatic switches; never cross into round/end-phase events. */
const actionEvents = new Set([
  "replaceAction", "onBeforeAction", "modifyAction0", "modifyAction1", "modifyAction2", "modifyAction3", "modifyAction4", "onAction",
  "onBeforeUseSkill", "onUseSkill", "onBeforePlayCard", "onPlayCard", "onSwitchActive", "onHandCardInserted", "onReaction",
  "onTransformDefinition", "onGenerateDice", "modifyChangeVariable", "onChangeVariable", "onSelectCard", "modifyDamage0",
  "modifyDamage1", "modifyDamage2", "modifyDamage3", "modifyHeal0", "modifyHeal1", "modifyReaction", "onDamageOrHeal",
  "onEnter", "onDispose", "modifyZeroHealth", "onRevive", "onCustomEvent",
])
const withoutSwitch = new Set([...actionEvents].filter(e => e !== "onSwitchActive"))

/** Root reconciliation is an independent necessary check, not a source of hidden values.
 * A restricted clone is only evidence for an existential line; every ply enforces its scope.
 * In particular it cannot establish forced loss, all opponent responses, or end-phase outcomes.
 */
export async function openCandidateActionClone(input: Parameters<typeof openTrustedActionClone>[0] & {
  readonly actions: readonly RpcAction[]
}): Promise<ViewCloneResult> {
  const opened = openTrustedActionClone(input)
  if (!opened.ok) return opened
  const { clone, certification } = opened
  if (input.view.currentTurn !== input.side || input.view.player[input.side].declaredEnd) return { ok: false, reason: "malformed-view", detail: "not an actor action RPC" }
  const permitted = (reason: string) => reason.startsWith("unaudited-cards:") || reason.startsWith("unaudited-skills:") ||
    reason === "hidden-zones-need-action-scope" || reason === "unexposed-mona-switch-counter"
  if (certification.blockers.some(reason => !permitted(reason))) return opened
  const version = certification.audit.version as Version | null
  if (!version) return opened
  const entry = trustedTacticalAuditOf(version, "action")
  if (!entry) return opened
  const hiddenCards = clone.observation.players.some(p => p.pileCount > 0 || (p.who !== input.side && p.handCount > 0))
  const ownHand = clone.state.players[input.side].hands
  const inert = (events: ReadonlySet<string>) =>
    ownHand.every(c => c.attachments.length === 0 && c.definition.skills.every(s => s.triggerOn === "initiative" ||
      !events.has(s.triggerOn) || s.hiddenZoneFilter === "excluded" || s.hiddenZoneFilter === "onlyEventSubject")) &&
    (!hiddenCards || hasInertHiddenCardListeners(clone.data, version, events))
  const allowSwitch = !certification.blockers.includes("unexposed-mona-switch-counter") && inert(actionEvents)
  if (!allowSwitch && !inert(withoutSwitch)) return { ...opened, certification: { ...certification, full: false, blockers: [...certification.blockers, "unproven-card-listeners"] } }
  // An unaudited initiative skill cannot fire unless chosen; an unaudited passive can.
  for (const player of clone.state.players) for (const ch of player.characters) {
    if (ch.definition.skills.some(s => s.triggerOn !== "initiative" && !entry.skills.includes(s.id))) return opened
  }
  try {
    if (!samePublicRpcSlate(input.view, input.actions, await rpcTableOf(clone.state))) return { ok: false, reason: "root-slate-mismatch" }
  } catch { return { ok: false, reason: "root-slate-mismatch" } }
  if (certification.full && allowSwitch) return { ...opened, clone: { ...clone, rpcBound: true } }
  return { ok: true, clone: { ...clone, rpcBound: true, restrictedActions: { skills: entry.skills, cards: entry.cards, allowSwitch } },
    certification: { ...certification, full: false, candidateChains: true, opponentOptions: "partial" } }
}
