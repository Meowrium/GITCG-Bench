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

import { createHash } from "node:crypto"
import { staticDecode } from "@gi-tcg/assets-manager"
import getData from "@gi-tcg/data"
import type { Version } from "@gi-tcg/core"
import { DiceType } from "@gi-tcg/typings"
import { buildCardFaceTable, type CardFaceKind } from "./card-face-table.js"
import type { DeckDetailContext } from "./cli/deck-detail.js"

const costNames: Record<DiceType, string> = {
  [DiceType.Void]: "void", [DiceType.Cryo]: "cryo", [DiceType.Hydro]: "hydro", [DiceType.Pyro]: "pyro",
  [DiceType.Electro]: "electro", [DiceType.Anemo]: "anemo", [DiceType.Geo]: "geo", [DiceType.Dendro]: "dendro",
  [DiceType.Aligned]: "same", [DiceType.Energy]: "energy", [DiceType.Legend]: "legend",
}
const costs = (cost: Iterable<readonly [DiceType, number]>) => Array.from(cost, ([die, count]) => {
  const type = costNames[die]
  if (!type) throw new Error(`Unknown repository cost type: ${die}`)
  return { type, count }
})
const elements = new Set(["cryo", "hydro", "pyro", "electro", "anemo", "geo", "dendro"])
const skillTypes: Record<string, string> = { normal: "normal_attack", elemental: "elemental_skill", burst: "burst", technique: "technique" }

/** CHS author projection, not a localized API dump. No image, API, or latest-text fallback. */
export class RepositoryAuthorAssets {
  readonly table
  readonly data
  constructor(readonly version: Version) {
    // Only configurations exercised by the local author integration test are offered.
    if (version !== "v4.0.0") throw new Error(`Repository author data requires the verified CHS version v4.0.0; got ${version}`)
    this.table = buildCardFaceTable({ gameVersion: version, includeSourceText: true })
    this.data = getData(version)
  }
  private face(id: number, kind: CardFaceKind) {
    const def = this.table.get(id)
    if (def?.kind !== kind || !def.sourceText) throw new Error(`Missing ${this.version} repository ${kind} JSDoc for #${id}`)
    return { ...def, ...def.sourceText }
  }
  private card(id: number) {
    const e = this.data.entities.get(id)
    const cfg = e?.skills.find(s => s.skillType === "playCard")?.initiativeSkillConfig
    if (!e || !cfg || !(e.type === "equipment" || e.type === "support" || e.type === "eventCard")) throw new Error(`Missing ${this.version} repository action card #${id}`)
    const face = this.face(id, "card")
    const type: "event" | "equipment" | "support" = e.type === "eventCard" ? "event" : e.type
    return { id, name: face.name, description: face.description, type: type as "event" | "equipment" | "support", subtype: e.tags.join("/") || type, tags: [...e.tags], playCost: costs(cfg.requiredCost), relatedCharacterId: null, relatedCharacterTag: null, meaningfulTags: [...e.tags], sourceFile: face.sourceFile }
  }
  private character(id: number) {
    const ch = this.data.characters.get(id)
    if (!ch) throw new Error(`Missing ${this.version} repository character #${id}`)
    const face = this.table.get(id)
    if (face?.kind !== "character") throw new Error(`Missing ${this.version} repository character definition #${id}`)
    // Some HP-only overrides have no JSDoc (e.g. Noelle). Use the repository's
    // ID-to-name index for a display label only, never to supply rules text.
    const name = face.sourceText?.name ?? this.table.nameOf?.(id)
    if (!name) throw new Error(`Missing repository character name #${id}`)
    const seen = new Set<number>()
    const skills = ch.skills.flatMap(skill => {
      // A passive builder emits one fractional engine hook ID per trigger; the JSDoc
      // belongs to the parent skill (confirmed against the selected character's skills).
      const baseId = Math.trunc(skill.id)
      if (seen.has(baseId) || skill.initiativeSkillConfig?.hidden) return []
      const s = this.face(baseId, "skill")
      if (!face.skillIds.includes(baseId)) throw new Error(`Repository skill #${baseId} not resolved on character #${id}`)
      seen.add(baseId)
      return [{ id: baseId, name: s.name, description: s.description, type: skillTypes[skill.skillType ?? ""] ?? "passive", playCost: skill.initiativeSkillConfig ? costs(skill.initiativeSkillConfig.requiredCost) : [], hidden: false, sourceFile: s.sourceFile }]
    })
    return { id, name, hp: ch.varConfigs.maxHealth.initialValue, maxEnergy: ch.varConfigs.maxEnergy.initialValue,
      elements: ch.tags.filter(t => elements.has(t)), skills, weapon: null, nations: [], sourceFile: face.sourceFile }
  }
  async prepareForSync() { /* No bulk load. Only requested IDs are projected. */ }
  getDataSync(id: number) { return this.data.characters.has(id) ? this.character(id) : this.card(id) }
  getNameSync(id: number) { return this.table.get(id)?.sourceText?.name }
  deckDetail(code: string) {
    const deck = staticDecode(code)
    if (deck.characters.length !== 3 || deck.cards.length !== 30 || [...deck.characters, ...deck.cards].some(id => !id)) throw new Error(`Incomplete ${this.version} share-code mapping`)
    const characterFullInfo = deck.characters.map(id => this.character(id))
    const cards = deck.cards.map(id => this.card(id))
    const entityDescriptions = new Map<string, string>()
    for (const id of [...characterFullInfo.flatMap(ch => ch.skills.map(s => s.id)), ...deck.cards]) {
      const def = this.table.get(id)!
      const related = [...(def.createsStatusIds ?? []), ...(def.grantsStatusIds ?? []), ...(this.table.resolveSummonHandles?.(id) ?? []).flatMap(h => h.defId === undefined ? [] : [h.defId])]
      for (const ref of related) {
        const e = this.table.get(ref)
        if (this.data.entities.has(ref) && e?.sourceText) entityDescriptions.set(`#${ref} ${e.sourceText.name}`, e.sourceText.description)
      }
    }
    const ctx: DeckDetailContext = { characterFullInfo, cards, entityDescriptions, generatedHandCardDescriptions: new Map() }
    const sha256 = createHash("sha256").update(JSON.stringify([this.version, "CHS", characterFullInfo, cards, [...entityDescriptions]])).digest("hex")
    return { ctx, sha256 }
  }
}
