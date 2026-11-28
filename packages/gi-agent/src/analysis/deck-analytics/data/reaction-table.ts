// Copyright (C) 2024-2025 Nous Research
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * Reaction damage table — extracted from packages/core/src/base/reaction.ts
 *
 * Maps (targetAura, damageType) → [newAura, reactionType].
 * "None" aura means no reaction.
 * Reaction damage bonuses are hardcoded per game rules:
 *   Melt/Vaporize: +2
 *   Overloaded: +2 (+1 AoE piercing to bench)
 *   Superconduct: +1 (+1 AoE piercing to bench)
 *   Electro-Charged: +1 (+1 AoE piercing, aura NOT consumed)
 *   Frozen: +1 (+freeze)
 *   Swirl: +0 (spreads element)
 *   Crystallize: +1 (creates shield)
 *   Burning/Bloom/Quicken: +1
 */

import type { ElementType } from "../core/types.js";

// ── Aura Type ─────────────────────────────────────────────────

export type Aura = ElementType | "none" | "cryoDendro";

// ── Reaction Result ───────────────────────────────────────────

export interface ReactionResult {
  /** The aura on the target AFTER the reaction */
  newAura: Aura;
  /** Reaction name (null if no reaction) */
  reaction: string | null;
  /** Flat damage bonus from the reaction */
  damageBonus: number;
  /** Whether this reaction deals AoE piercing damage to bench (1 dmg each) */
  aoePiercing: boolean;
  /** Whether aura is NOT consumed (Electro-Charged unique behavior) */
  auraPreserved: boolean;
}

// ── Reaction Map ──────────────────────────────────────────────

/**
 * Full reaction lookup table.
 * First key: target's current aura
 * Second key: incoming damage element
 * Value: [newAura, reactionName, damageBonus]
 */
type ReactionRow = Record<string, [Aura, string | null, number]>;

const REACTION_TABLE: Partial<Record<Aura, ReactionRow>> = {
  none: {
    cryo:    ["cryo",    null, 0],
    hydro:   ["hydro",   null, 0],
    pyro:    ["pyro",    null, 0],
    electro: ["electro", null, 0],
    anemo:   ["none",    null, 0],
    geo:     ["none",    null, 0],
    dendro:  ["dendro",  null, 0],
  },
  cryo: {
    cryo:    ["cryo",    null,              0],
    hydro:   ["none",    "Frozen",          1],
    pyro:    ["none",    "Melt",            2],
    electro: ["none",    "Superconduct",    1],
    anemo:   ["none",    "SwirlCryo",       0],
    geo:     ["none",    "CrystallizeCryo", 1],
    dendro:  ["cryoDendro", null,           0],
  },
  hydro: {
    cryo:    ["none",    "Frozen",            1],
    hydro:   ["hydro",   null,                0],
    pyro:    ["none",    "Vaporize",          2],
    electro: ["hydro",   "ElectroCharged",    1],  // aura preserved!
    anemo:   ["none",    "SwirlHydro",        0],
    geo:     ["none",    "CrystallizeHydro",  1],
    dendro:  ["none",    "Bloom",             1],
  },
  pyro: {
    cryo:    ["none",    "Melt",              2],
    hydro:   ["none",    "Vaporize",          2],
    pyro:    ["pyro",    null,                0],
    electro: ["none",    "Overloaded",        2],
    anemo:   ["none",    "SwirlPyro",         0],
    geo:     ["none",    "CrystallizePyro",   1],
    dendro:  ["none",    "Burning",           1],
  },
  electro: {
    cryo:    ["none",    "Superconduct",      1],
    hydro:   ["electro", "ElectroCharged",    1],  // aura preserved!
    pyro:    ["none",    "Overloaded",        2],
    electro: ["electro", null,                0],
    anemo:   ["none",    "SwirlElectro",      0],
    geo:     ["none",    "CrystallizeElectro", 1],
    dendro:  ["none",    "Quicken",           1],
  },
  dendro: {
    cryo:    ["cryoDendro", null,    0],
    hydro:   ["none",       "Bloom", 1],
    pyro:    ["none",       "Burning", 1],
    electro: ["none",       "Quicken", 1],
    anemo:   ["dendro",     null,    0],
    geo:     ["dendro",     null,    0],
    dendro:  ["dendro",     null,    0],
  },
  cryoDendro: {
    cryo:    ["cryoDendro", null,              0],
    hydro:   ["dendro",     "Frozen",          1],
    pyro:    ["dendro",     "Melt",            2],
    electro: ["dendro",     "Superconduct",    1],
    anemo:   ["dendro",     "SwirlCryo",       0],
    geo:     ["dendro",     "CrystallizeCryo", 1],
    dendro:  ["cryoDendro", null,              0],
  },
};

/** Reactions that deal AoE piercing (1 damage to all bench characters) */
const AOE_REACTIONS = new Set([
  "Overloaded", "Superconduct", "ElectroCharged",
]);

/** Reactions where aura is NOT consumed */
const AURA_PRESERVED = new Set([
  "ElectroCharged",
  // Burning and Quicken also have residual effects, but aura IS consumed
]);

// ── Public API ────────────────────────────────────────────────

/**
 * Compute the reaction result for a skill hit.
 *
 * @param targetAura — current elemental aura on target (null → "none")
 * @param damageElement — element of the incoming damage
 * @returns ReactionResult with new aura, bonus damage, and side effects
 */
export function computeReaction(
  targetAura: Aura,
  damageElement: ElementType | "physical" | "piercing",
): ReactionResult {
  // Physical and Piercing never trigger reactions
  if (damageElement === "physical" || damageElement === "piercing") {
    return {
      newAura: targetAura,
      reaction: null,
      damageBonus: 0,
      aoePiercing: false,
      auraPreserved: false,
    };
  }

  const row = REACTION_TABLE[targetAura];
  if (!row) {
    return { newAura: targetAura, reaction: null, damageBonus: 0, aoePiercing: false, auraPreserved: false };
  }

  const entry = row[damageElement];
  if (!entry) {
    // Element not in table (shouldn't happen with valid elements)
    return { newAura: targetAura, reaction: null, damageBonus: 0, aoePiercing: false, auraPreserved: false };
  }

  const [newAura, reaction, damageBonus] = entry;
  return {
    newAura,
    reaction,
    damageBonus,
    aoePiercing: reaction !== null && AOE_REACTIONS.has(reaction),
    auraPreserved: reaction !== null && AURA_PRESERVED.has(reaction),
  };
}

/**
 * Get the reaction damage bonus for display purposes.
 */
export function reactionDamageBonus(reaction: string | null): number {
  if (!reaction) return 0;
  // Search the table for this reaction's bonus
  for (const aura of Object.values(REACTION_TABLE)) {
    for (const [, r, bonus] of Object.values(aura)) {
      if (r === reaction) return bonus;
    }
  }
  return 0;
}
