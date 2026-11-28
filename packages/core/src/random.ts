// Copyright (C) 2024-2025 Guyutongxue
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

/**
 * Deterministic random utilities shared by the engine and its consumers.
 *
 * Two independent pieces live here:
 *
 * 1. The engine's own dice/draw stream, a "minstd" linear congruential
 *    generator (`nextRandom`). `state.iterators.random` must stay in
 *    `[1, 2147483646]`: 0 is a fixed point of the LCG and would freeze the
 *    whole game's dice at a constant value.
 * 2. Seed derivation (`deriveSeed` / `deriveGameSeeds`). A single raw seed is
 *    mixed with a domain label and a fixed integer encoding into independent
 *    engine seeds for dice, both deck shuffles, engine search and policy
 *    players.
 *
 * The derivation contract is versioned by {@link RANDOM_SEED_DERIVE_VERSION}.
 * Changing the hash, the encoding, the domain list or the output range is a
 * compatibility break: bump the version and record it in per-game artifacts.
 * See `docs/development/random-seeds.md` for the full contract.
 */

const A = 48271; // "minstd"
const C = 0;
const M = 2147483647; // 2^31 - 1

/** Inclusive lower bound of a legal engine seed. */
export const RANDOM_SEED_MIN = 1;

/**
 * Inclusive upper bound of a legal engine seed (`M - 1`). The exclusions are
 * structural: 0 is a fixed point of `nextRandom`, and `M` is congruent to 0.
 */
export const RANDOM_SEED_MAX = M - 1;

/**
 * Version of the seed-derivation contract. Bump whenever the hash constants,
 * the UTF-8/integer encoding, the domain vocabulary or the output range
 * changes. Artifacts record this value so that a batch can be checked against
 * the implementation that produced it.
 */
export const RANDOM_SEED_DERIVE_VERSION = 1;

/**
 * Domain vocabulary for seed derivation. Each domain is an independent random
 * stream: the same raw seed under different domains must not share a value.
 *
 * - `dice`: the engine's `randomSeed` (dice rolls and other engine randomness);
 * - `shuffle`: initial deck order, indexed by physical player (0 / 1);
 * - `search`: engine ISMCTS / search budgets;
 * - `policy`: a policy player's own PRNG, indexed by physical player (0 / 1).
 */
export const SEED_DOMAINS = ["dice", "shuffle", "search", "policy"] as const;

export type SeedDomain = (typeof SEED_DOMAINS)[number];

/**
 * Random integer in `[RANDOM_SEED_MIN, RANDOM_SEED_MAX]`.
 *
 * The default generator never produces 0; callers that build a game without an
 * explicit `randomSeed` therefore cannot fall into the LCG fixed point.
 */
export function randomSeed() {
  return (
    RANDOM_SEED_MIN +
    Math.floor(Math.random() * (RANDOM_SEED_MAX - RANDOM_SEED_MIN + 1))
  );
}

/** True when `value` is an integer in `[RANDOM_SEED_MIN, RANDOM_SEED_MAX]`. */
export function isLegalRandomSeed(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= RANDOM_SEED_MIN &&
    value <= RANDOM_SEED_MAX
  );
}

export function nextRandom(x: number) {
  return (A * x + C) % M;
}

// ─────────────────────────────────────────────────────────────────────────────
// Seed derivation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 32-bit final avalanche (splitmix32 / murmur3 `fmix32` family).
 *
 * Applied once at the end of the byte hash. Without a final avalanche the
 * low bits of a multiplicative hash retain structure, and the engine reads
 * exactly those low bits (`% 8` for dice faces, `% n` for shuffle indices).
 */
export function mix32(value: number): number {
  let h = value >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x21f0aaad);
  h ^= h >>> 15;
  h = Math.imul(h, 0x735a2d97);
  h ^= h >>> 15;
  return h >>> 0;
}

function rotl32(value: number, shift: number): number {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

/**
 * UTF-8 encoding without relying on the host's `TextEncoder`.
 *
 * The derivation payload only contains ASCII (version, decimal integers and
 * the domain vocabulary), but the encoder still handles full Unicode so that
 * the contract stays fixed if a future domain label is non-ASCII.
 */
function utf8Bytes(input: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let codePoint = input.charCodeAt(i);
    if (
      codePoint >= 0xd800 &&
      codePoint <= 0xdbff &&
      i + 1 < input.length
    ) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint =
          0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
        i++;
      }
    }
    if (codePoint < 0x80) {
      bytes.push(codePoint);
    } else if (codePoint < 0x800) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return bytes;
}

/**
 * Fixed base-10 integer serialization: no leading zeros, `-` for negatives,
 * `-0` normalized to `0`. Only safe integers are accepted.
 */
function encodeInt(value: number): string {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(
      `Seed derivation requires safe integers, got ${String(value)}`,
    );
  }
  return Object.is(value, -0) ? "0" : String(value);
}

const HASH_INIT = 0x9e3779b9;
const HASH_MUL = 0x85ebca6b;
const HASH_ROTL = 15;

/** 32-bit hash of a UTF-8 byte sequence, with `mix32` as final avalanche. */
function hashUtf8Bytes(bytes: readonly number[]): number {
  let h = (HASH_INIT ^ bytes.length) >>> 0;
  for (const byte of bytes) {
    h = Math.imul(h ^ byte, HASH_MUL) >>> 0;
    h = rotl32(h, HASH_ROTL);
  }
  return mix32(h);
}

/**
 * Canonical derivation payload. Fields are joined with `:` after each one is
 * serialized independently, so no field can bleed into another:
 *
 * ```
 * <deriveVersion>:<rawSeed>:<domain>:<index>:<attempt>
 * ```
 */
function derivationPayload(
  rawSeed: number,
  domain: SeedDomain,
  index: number,
  attempt: number,
): string {
  return [
    encodeInt(RANDOM_SEED_DERIVE_VERSION),
    encodeInt(rawSeed),
    domain,
    encodeInt(index),
    encodeInt(attempt),
  ].join(":");
}

/**
 * Derive one engine seed in `[RANDOM_SEED_MIN, RANDOM_SEED_MAX]`.
 *
 * This primitive does not resolve collisions; use {@link deriveGameSeeds} for
 * a game's full derivation list, which re-derives deterministically when two
 * entries collide.
 */
export function deriveSeed(
  rawSeed: number,
  domain: SeedDomain,
  index = 0,
  attempt = 0,
): number {
  if (!(SEED_DOMAINS as readonly string[]).includes(domain)) {
    throw new RangeError(`Unknown seed domain: ${String(domain)}`);
  }
  if (!Number.isInteger(index) || index < 0) {
    throw new RangeError(`Seed derive index must be a non-negative integer, got ${String(index)}`);
  }
  if (!Number.isInteger(attempt) || attempt < 0) {
    throw new RangeError(`Seed derive attempt must be a non-negative integer, got ${String(attempt)}`);
  }
  const hash = hashUtf8Bytes(
    utf8Bytes(derivationPayload(rawSeed, domain, index, attempt)),
  );
  const span = RANDOM_SEED_MAX - RANDOM_SEED_MIN + 1;
  return RANDOM_SEED_MIN + (hash % span);
}

/** Per-game derivation result, written into per-game artifacts. */
export interface DerivedRandomSeeds {
  /** Engine `GameConfig.randomSeed` (dice / engine randomness). */
  readonly dice: number;
  /** Initial deck shuffle seeds, by physical player index. */
  readonly shuffle: readonly [number, number];
  /** Base seed for engine search (ISMCTS / gated search). */
  readonly search: number;
  /** Policy player PRNG seeds, by physical player index. */
  readonly policy: readonly [number, number];
}

/** A game's complete seed manifest. */
export interface GameSeedDerivation {
  readonly deriveVersion: number;
  /** Input seed identity; not itself an engine seed. */
  readonly rawSeed: number;
  readonly seeds: DerivedRandomSeeds;
  /**
   * Collision-recovery attempts per key. Omitted when no collision was found
   * (the normal case). Keys use the canonical order:
   * `dice`, `shuffle:0`, `shuffle:1`, `search`, `policy:0`, `policy:1`.
   */
  readonly rederived?: Readonly<Record<string, number>>;
}

const DERIVATION_KEYS = [
  "dice",
  "shuffle:0",
  "shuffle:1",
  "search",
  "policy:0",
  "policy:1",
] as const;

type DerivationKey = (typeof DERIVATION_KEYS)[number];

/** Guard against a non-terminating re-derivation (the hash always finds one in practice). */
const MAX_REDERIVE_ATTEMPTS = 1_000_000;

/**
 * Deterministically resolve one value against values already accepted: try
 * `derive(0)`, `derive(1)`, … until the value is not in `accepted`.
 *
 * Exported as the test seam for the collision path; production reaches it
 * through {@link deriveGameSeeds}. Same inputs ⇒ same `{ value, attempts }`.
 */
export function resolveUniqueSeed(
  derive: (attempt: number) => number,
  accepted: ReadonlySet<number>,
): { value: number; attempts: number } {
  for (let attempt = 0; attempt <= MAX_REDERIVE_ATTEMPTS; attempt++) {
    const value = derive(attempt);
    if (!accepted.has(value)) {
      return { value, attempts: attempt };
    }
  }
  throw new RangeError(
    `Seed re-derivation failed after ${MAX_REDERIVE_ATTEMPTS} attempts`,
  );
}

function derivationSpecOf(key: DerivationKey): {
  domain: SeedDomain;
  index: number;
} {
  switch (key) {
    case "dice":
      return { domain: "dice", index: 0 };
    case "shuffle:0":
      return { domain: "shuffle", index: 0 };
    case "shuffle:1":
      return { domain: "shuffle", index: 1 };
    case "search":
      return { domain: "search", index: 0 };
    case "policy:0":
      return { domain: "policy", index: 0 };
    case "policy:1":
      return { domain: "policy", index: 1 };
  }
}

/**
 * Derive a game's full seed manifest from one raw seed.
 *
 * Collision discipline: values are accepted in the fixed key order above. If a
 * freshly derived value equals an already accepted one, it is re-derived with
 * `attempt + 1` until it is distinct. The process is deterministic (same raw
 * seed and version ⇒ same manifest) and the attempt count is recorded in
 * `rederived` when it is non-zero.
 */
export function deriveGameSeeds(rawSeed: number): GameSeedDerivation {
  if (!Number.isSafeInteger(rawSeed)) {
    throw new RangeError(
      `Seed derivation requires a safe integer raw seed, got ${String(rawSeed)}`,
    );
  }
  const used = new Set<number>();
  const values = new Map<DerivationKey, number>();
  const rederived: Record<string, number> = {};
  for (const key of DERIVATION_KEYS) {
    const { domain, index } = derivationSpecOf(key);
    const resolved = resolveUniqueSeed(
      (attempt) => deriveSeed(rawSeed, domain, index, attempt),
      used,
    );
    if (resolved.attempts > 0) {
      rederived[key] = resolved.attempts;
    }
    used.add(resolved.value);
    values.set(key, resolved.value);
  }
  const shuffle0 = values.get("shuffle:0")!;
  const shuffle1 = values.get("shuffle:1")!;
  const policy0 = values.get("policy:0")!;
  const policy1 = values.get("policy:1")!;
  return {
    deriveVersion: RANDOM_SEED_DERIVE_VERSION,
    rawSeed,
    seeds: {
      dice: values.get("dice")!,
      shuffle: [shuffle0, shuffle1],
      search: values.get("search")!,
      policy: [policy0, policy1],
    },
    ...(Object.keys(rederived).length > 0 ? { rederived } : {}),
  };
}

/** Flatten a manifest into `{ key, value }` pairs for collision audits. */
export function derivedSeedEntries(
  derivation: GameSeedDerivation,
): { key: DerivationKey; value: number }[] {
  return [
    { key: "dice", value: derivation.seeds.dice },
    { key: "shuffle:0", value: derivation.seeds.shuffle[0] },
    { key: "shuffle:1", value: derivation.seeds.shuffle[1] },
    { key: "search", value: derivation.seeds.search },
    { key: "policy:0", value: derivation.seeds.policy[0] },
    { key: "policy:1", value: derivation.seeds.policy[1] },
  ];
}

/** A pair of manifest entries that derived the same value. */
export interface DerivedSeedCollision {
  readonly rawSeedA: number;
  readonly keyA: string;
  readonly rawSeedB: number;
  readonly keyB: string;
  readonly value: number;
}

/**
 * Deterministic collision audit across a batch of raw seeds.
 *
 * Per-game collisions are handled by {@link deriveGameSeeds}; this helper
 * reports cross-game collisions (two different raw seeds / keys producing the
 * same engine seed) so a batch can be checked before it is consumed. With the
 * fixed 32-bit derivation the expected rate is negligible, but the check makes
 * the assumption falsifiable instead of implicit.
 */
export function findDerivedSeedCollisions(
  rawSeeds: readonly number[],
): DerivedSeedCollision[] {
  const seen = new Map<number, { rawSeed: number; key: string }>();
  const collisions: DerivedSeedCollision[] = [];
  for (const rawSeed of rawSeeds) {
    for (const { key, value } of derivedSeedEntries(deriveGameSeeds(rawSeed))) {
      const previous = seen.get(value);
      if (previous !== undefined && previous.rawSeed !== rawSeed) {
        collisions.push({
          rawSeedA: previous.rawSeed,
          keyA: previous.key,
          rawSeedB: rawSeed,
          keyB: key,
          value,
        });
      } else if (previous === undefined) {
        seen.set(value, { rawSeed, key });
      }
    }
  }
  return collisions;
}
