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

import type { GameData, Version } from "@gi-tcg/core"
import { ActionValidity, type DiceType, PbDamageType, PbHealKind, PbPhaseType, PbReactionType } from "@gi-tcg/typings"
import { checkDice } from "@gi-tcg/utils"
import type { RpcAction } from "./action-match.js"
import { TURN_SOLVER_VERSION } from "./evolution/turn-solver-config.js"
import type { PbViewState } from "./fields.js"
import { resolveTacticalVersion } from "./tactical-audit.js"
import { hasInertHiddenCardListeners } from "./tactical-dice-slate.js"
import type { TacticalBudget, TacticalSolverTrace } from "./turn-solver.js"

// Each listed skill has a single direct hit with no selection, draw, random effect or
// history-dependent damage. Raiden's burst also grants energy to public teammates.
// Creating entities, even after damage, needs a separate audit and is not admitted.
const directSkills = new Set([11031, 11032, 11041, 11043, 11071, 12031, 14011, 14071, 14073, 22021, 22023, 23011, 23013])
const versions = new Set<Version>(["v4.0.0", "v6.6.0"])
// Only these on-board effects with reachable listeners are audited: Chonghua Frost
// Field, Icy Quill, Talisman Spirit, Reflection, Illusory Bubble, Raiden's Eye and
// Chakra, Refraction, Stealth. They use public damage/aura/usage or equipment, not
// remaining dice/energy (the RPC preview does not simulate payment), history or RNG.
const publicModifiers = new Set([111041, 111042, 111071, 111073, 112031, 112032, 114071, 114072, 122021, 122022, 123011, 123012])
const irrelevant = new Set(["initiative", "onBattleBegin", "onRoundBegin", "onRoundEnd", "modifyRoll", "onActionPhase", "onEndPhase", "onBeforeAction", "replaceAction"])
const skillEvents = new Set(["modifyAction0", "modifyAction1", "modifyAction2", "modifyAction3", "modifyAction4", "onBeforeUseSkill", "onUseSkill", "modifyDamage0", "modifyDamage1", "modifyDamage2", "modifyDamage3", "modifyChangeVariable", "onChangeVariable", "modifyReaction", "onReaction", "onDamageOrHeal", "modifyZeroHealth", "onDispose", "onAction"])

type Candidate = { index: number; action: RpcAction }
type PreviewProof = { choice: Candidate; trace: TacticalSolverTrace }

export function previewLethal(input: {
  view: PbViewState; side: 0 | 1; gameVersion?: Version; data: GameData
  candidates: readonly Candidate[]; budget: TacticalBudget; targetId?: number
}): PreviewProof | undefined {
  const { view, side, budget } = input
  const self = view.player[side], opp = view.player[1 - side]
  if (view.phase !== PbPhaseType.ACTION || view.currentTurn !== side || view.winner != null || view.player.length !== 2 || !self || self.declaredEnd || !opp) return
  const actor = self.character.find(c => c.id === self.activeCharacterId && !c.defeated)
  const target = opp.character.find(c => c.id === opp.activeCharacterId && !c.defeated)
  if (!actor || !target || !(target.health > 0) || (input.targetId !== undefined && input.targetId !== target.id)) return
  const candidates = input.candidates.filter(({ action: a }) => a.validity === ActionValidity.VALID && a.action?.$case === "useSkill" &&
    directSkills.has(a.action.value.skillDefinitionId) && !a.isFast && a.action.value.targetIds.length === 0 &&
    a.action.value.mainDamageTargetId === target.id && a.preview.some(m => m.mutation?.$case === "damage" && m.mutation.value.causeDefeated))
  if (!candidates.length) return

  const v = resolveTacticalVersion({ data: input.data, gameVersion: input.gameVersion })
  if (!v.ok || !versions.has(v.version) || !hasInertHiddenCardListeners(v.data, v.version, skillEvents)) return
  // Global extensions in the two audited registries only maintain bookkeeping. No
  // extension may interpose in zero-health resolution, even on an otherwise empty board.
  if ([...v.data.extensions.values()].some(e => e.skills.some(s => s.triggerOn === "modifyZeroHealth"))) return
  if (opp.handCard.some(c => c.definitionId !== 0) || view.player.some(p => p.handCard.some(c => c.attachment.length))) return
  for (const p of view.player) {
    for (const ch of p.character) {
      const def = v.data.characters.get(ch.definitionId)
      // Mona's once-per-round counter is read only when switching, never by this skill.
      if (!def || def.skills.some(s => !irrelevant.has(s.triggerOn) && !(ch.definitionId === 1203 && s.triggerOn === "modifyAction4") &&
        !(ch.definitionId === 1407 && s.triggerOn === "onRevive"))) return
    }
    for (const e of [...p.combatStatus, ...p.support, ...p.summon, ...p.character.flatMap(c => c.entity)]) {
      const def = v.data.entities.get(e.definitionId)
      if (!def || e.attachment.length) return
      // No summon/support is created and the certificate ends at defeat, before the
      // losing player chooses their next active. Entry/switch listeners are dormant.
      if (def.skills.every(s => irrelevant.has(s.triggerOn) || s.triggerOn === "onEnter" || s.triggerOn === "onSwitchActive")) continue
      // Tubby discounts only a location card. Sumeru City changes only the quoted
      // cost of this skill using public counts. Neither participates in its damage.
      if ([321010, 322006].includes(e.definitionId) && def.skills.every(s => irrelevant.has(s.triggerOn) || s.triggerOn === "modifyAction2")) continue
      if (e.definitionId === 323004 && e.variableName === "clue" && e.variableValue !== undefined && e.variableValue >= 0 && e.variableValue < 2) continue
      if (!publicModifiers.has(e.definitionId) || Object.keys(def.varConfigs).some(k => k !== "hintIcon" && !(k === e.variableName && Number.isFinite(e.variableValue)))) return
    }
  }
  const alive = opp.character.filter(c => !c.defeated).length
  for (const choice of candidates) {
    const a = choice.action
    if (a.action?.$case !== "useSkill") continue
    const id = a.action.value.skillDefinitionId
    if (candidates.filter(c => c.action.action?.$case === "useSkill" && c.action.action.value.skillDefinitionId === id).length !== 1) continue
    const pool = [...self.dice]
    const held = a.autoSelectedDice.every(face => {
      const i = pool.indexOf(face)
      if (i < 0) return false
      pool.splice(i, 1)
      return true
    })
    if (!held || !checkDice(new Map(a.requiredCost.map(c => [c.type as number as DiceType, c.count])), a.autoSelectedDice as readonly number[] as DiceType[])) continue
    if (!v.data.characters.get(actor.definitionId)?.skills.some(s => s.id === id && s.triggerOn === "initiative")) continue
    // _terminate() notifies before preprocessEventList(): an ordinary lethal hit
    // can expose health=0 without a separate alive=0. Prove that no modifyZeroHealth,
    // healing or revival handler is reachable (board/hand/skill audits above), and
    // require both the reconciled main damage AND independent final health mutation.
    // A partial preview or causeDefeated by itself is never a certificate.
    let hits = 0, zeroHp = 0
    const exact = a.preview.every(({ mutation: m }) => {
      if (m?.$case === "damage") {
        hits++
        const d = m.value
        return d.sourceId === actor.id && d.sourceDefinitionId === actor.definitionId && d.isSkillMainDamage &&
          d.targetId === target.id && d.targetDefinitionId === target.definitionId && d.oldHealth === target.health &&
          d.newHealth === 0 && d.value >= target.health && d.causeDefeated && d.healKind === PbHealKind.NOT_A_HEAL &&
          d.damageType !== PbDamageType.HEAL && [PbReactionType.UNSPECIFIED, PbReactionType.MELT, PbReactionType.VAPORIZE].includes(d.reactionType)
      }
      if (m?.$case === "modifyEntityVar" && ["health", "alive"].includes(m.value.variableName)) {
        if (m.value.variableName === "health") zeroHp++
        return m.value.entityId === target.id && m.value.entityDefinitionId === target.definitionId && m.value.variableValue === 0
      }
      // No generated entity, switch, draw, transformation or additional heal/damage.
      const entities = view.player.flatMap(p => [...p.combatStatus, ...p.support, ...p.summon, ...p.character.flatMap(c => c.entity)])
      if (m?.$case === "modifyEntityVar") {
        const x = m.value
        if (x.variableName === "energy" && self.character.some(c => c.id === x.entityId && c.definitionId === x.entityDefinitionId)) return true
        if (x.variableName === "aura" && x.entityId === target.id && x.entityDefinitionId === target.definitionId) return true
        return entities.some(e => e.id === x.entityId && e.definitionId === x.entityDefinitionId && e.variableName === x.variableName)
      }
      return m?.$case === "removeEntity" && entities.some(e => e.id === m.value.entity?.id && e.definitionId === m.value.entity?.definitionId)
    })
    if (!exact || hits !== 1 || zeroHp !== 1 || !budget.spendNode()) continue
    return { choice, trace: {
      schema: "tactical-solver-trace/1", solverVersion: TURN_SOLVER_VERSION, module: "lethal", status: "proven", boundary: "forced_window",
      targetKind: alive === 1 ? "team" : "character", targetInstanceId: target.id,
      steps: [{ index: 0, path: "root", actor: side, depth: 0, type: "useSkill", definitionId: id, cardId: null, fast: false, targetIds: [],
        label: `useSkill:${id}`, targetHpAfter: 0, targetAliveAfter: false, opponentsAliveAfter: alive - 1, pendingChoice: alive > 1 ? "chooseActive" : "none" }],
      branches: [], responsesExplored: 0, nodesSpent: budget.nodesSpent, maxDepth: budget.maxDepth, maxBranches: budget.maxBranches, maxNodes: budget.maxNodes,
      lockedCards: [], reason: null, endPhase: "excluded", rejected: [], budgetExhausted: false, note: "certified-live-rpc-preview",
    } }
  }
}
