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

import { afterEach, describe, test, expect, vi } from "vitest";
import { Game, type DeckConfig } from "../src/game";
import type { GameData } from "../src/builder/registry";
import {
  RANDOM_SEED_DERIVE_VERSION,
  RANDOM_SEED_MAX,
  RANDOM_SEED_MIN,
  SEED_DOMAINS,
  deriveGameSeeds,
  deriveSeed,
  derivedSeedEntries,
  findDerivedSeedCollisions,
  isLegalRandomSeed,
  nextRandom,
  randomSeed,
  resolveUniqueSeed,
} from "../src/random";

afterEach(() => {
  vi.restoreAllMocks();
});

test("random seed", () => {
  const x = randomSeed();
  expect(x).toBeInteger();
  expect(x).toBeGreaterThanOrEqual(RANDOM_SEED_MIN);
  expect(x).toBeLessThanOrEqual(RANDOM_SEED_MAX);
});

test("default random seed never yields 0", () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  expect(randomSeed()).toBe(RANDOM_SEED_MIN);
  vi.spyOn(Math, "random").mockReturnValue(0.9999999999999999);
  expect(randomSeed()).toBe(RANDOM_SEED_MAX);
  for (let i = 0; i < 10_000; i++) {
    expect(randomSeed()).not.toBe(0);
  }
});

test("random generator", () => {
  const seed = 3553;
  let x = seed;
  for (let i = 0; i < 5; i ++) {
    x = nextRandom(x);
  }
  expect(x).toBe(314840640);
});

test("legal seed range excludes the LCG fixed point and modulus", () => {
  expect(RANDOM_SEED_MIN).toBe(1);
  expect(RANDOM_SEED_MAX).toBe(2147483646);
  expect(isLegalRandomSeed(0)).toBe(false);
  expect(isLegalRandomSeed(1)).toBe(true);
  expect(isLegalRandomSeed(RANDOM_SEED_MAX)).toBe(true);
  expect(isLegalRandomSeed(2147483647)).toBe(false);
  expect(isLegalRandomSeed(-1)).toBe(false);
  expect(isLegalRandomSeed(1.5)).toBe(false);
  expect(isLegalRandomSeed(Number.NaN)).toBe(false);
  expect(isLegalRandomSeed("1")).toBe(false);
});

test("deriveSeed is deterministic and inside the legal seed range", () => {
  expect(RANDOM_SEED_DERIVE_VERSION).toBe(1);
  for (const rawSeed of [0, 1, 2, 99, 123456, -7]) {
    for (const domain of SEED_DOMAINS) {
      for (let index = 0; index < 2; index++) {
        const value = deriveSeed(rawSeed, domain, index);
        expect(isLegalRandomSeed(value)).toBe(true);
        expect(deriveSeed(rawSeed, domain, index)).toBe(value);
      }
    }
  }
});

test("deriveSeed pins the exact contract (version boundary)", () => {
  expect(deriveSeed(1, "dice", 0)).toBe(529490173);
  expect(deriveSeed(1, "shuffle", 0)).toBe(1345702020);
  expect(deriveSeed(1, "shuffle", 1)).toBe(1619700961);
  expect(deriveSeed(1, "search", 0)).toBe(960505182);
  expect(deriveSeed(1, "policy", 0)).toBe(1654195462);
  expect(deriveSeed(1, "policy", 1)).toBe(1080525377);
});

test("domains are independent for the same raw seed", () => {
  for (let rawSeed = 0; rawSeed < 50; rawSeed++) {
    const values = derivedSeedEntries(deriveGameSeeds(rawSeed)).map((e) => e.value);
    expect(new Set(values).size).toBe(values.length);
  }
});

test("adjacent raw seeds do not reuse any derived stream", () => {
  for (let rawSeed = 0; rawSeed < 200; rawSeed++) {
    const a = deriveGameSeeds(rawSeed).seeds;
    const b = deriveGameSeeds(rawSeed + 1).seeds;
    const aValues = [a.dice, ...a.shuffle, a.search, ...a.policy];
    const bValues = [b.dice, ...b.shuffle, b.search, ...b.policy];
    for (const value of aValues) {
      expect(bValues).not.toContain(value);
    }
  }
});

test("deriveGameSeeds returns the full manifest and is reproducible", () => {
  const a = deriveGameSeeds(123456);
  const b = deriveGameSeeds(123456);
  expect(a).toEqual(b);
  expect(a).toEqual({
    deriveVersion: RANDOM_SEED_DERIVE_VERSION,
    rawSeed: 123456,
    seeds: {
      dice: 9105294,
      shuffle: [1325065991, 1182511747],
      search: 1887071023,
      policy: [1577329627, 114167862],
    },
  });
  expect(a.rederived).toBeUndefined();
});

test("resolveUniqueSeed re-derives deterministically on collision", () => {
  // attempt 0 and 1 both collide; attempt 2 escapes.
  const derive = (attempt: number) => [7, 7, 9, 11][attempt]!;
  expect(resolveUniqueSeed(derive, new Set([7]))).toEqual({ value: 9, attempts: 2 });
  expect(resolveUniqueSeed(derive, new Set([7, 9]))).toEqual({ value: 11, attempts: 3 });
  expect(resolveUniqueSeed(() => 5, new Set())).toEqual({ value: 5, attempts: 0 });
});

test("re-derivation with attempt offsets changes the value", () => {
  for (const domain of SEED_DOMAINS) {
    for (let rawSeed = 1; rawSeed <= 20; rawSeed++) {
      expect(deriveSeed(rawSeed, domain, 0, 1)).not.toBe(
        deriveSeed(rawSeed, domain, 0, 0),
      );
    }
  }
});

test("no cross-game derived collisions in a small contiguous batch", () => {
  const rawSeeds = Array.from({ length: 2_000 }, (_, i) => i + 1);
  expect(findDerivedSeedCollisions(rawSeeds)).toEqual([]);
});

// ─────────────────────────────────────────────────────────────────────────────
// createInitialState：引擎种子范围 fail-fast
// ─────────────────────────────────────────────────────────────────────────────

/** 初始状态构造只读 data 的三张表；空表足以覆盖种子校验（在洗牌之前 fail-fast）。 */
const emptyData = {
  extensions: new Map(),
  entities: new Map(),
  characters: new Map(),
} as unknown as GameData;

const emptyDeck: DeckConfig = { characters: [], cards: [] };

function create(overrides: {
  randomSeed?: number;
  shuffleSeed0?: number;
  shuffleSeed1?: number;
}) {
  return Game.createInitialState({
    data: emptyData,
    decks: [
      { ...emptyDeck, ...(overrides.shuffleSeed0 !== undefined ? { shuffleSeed: overrides.shuffleSeed0 } : {}) },
      { ...emptyDeck, ...(overrides.shuffleSeed1 !== undefined ? { shuffleSeed: overrides.shuffleSeed1 } : {}) },
    ],
    ...(overrides.randomSeed !== undefined ? { randomSeed: overrides.randomSeed } : {}),
  });
}

describe("createInitialState seed range fail-fast", () => {
  test("rejects randomSeed 0 (the historical LCG fixed point)", () => {
    expect(() => create({ randomSeed: 0 })).toThrow(/config\.randomSeed/);
    expect(() => create({ randomSeed: 0 })).toThrow(/fixed point/);
  });

  test("rejects out-of-range randomSeed values", () => {
    for (const value of [-1, 1.5, Number.NaN, RANDOM_SEED_MAX + 1, 2147483647]) {
      expect(() => create({ randomSeed: value })).toThrow(/config\.randomSeed/);
    }
  });

  test("accepts both inclusive range endpoints", () => {
    expect(create({ randomSeed: RANDOM_SEED_MIN }).config.randomSeed).toBe(RANDOM_SEED_MIN);
    expect(create({ randomSeed: RANDOM_SEED_MAX }).config.randomSeed).toBe(RANDOM_SEED_MAX);
  });

  test("rejects deck shuffleSeed 0 and out-of-range values", () => {
    expect(() => create({ shuffleSeed0: 0 })).toThrow(/decks\[0\]\.shuffleSeed/);
    expect(() => create({ shuffleSeed1: 0 })).toThrow(/decks\[1\]\.shuffleSeed/);
    expect(() => create({ shuffleSeed0: RANDOM_SEED_MAX + 1 })).toThrow(/decks\[0\]\.shuffleSeed/);
    expect(() => create({ shuffleSeed1: -1 })).toThrow(/decks\[1\]\.shuffleSeed/);
  });

  test("accepts legal deck shuffleSeed values", () => {
    const state = create({ shuffleSeed0: RANDOM_SEED_MIN, shuffleSeed1: RANDOM_SEED_MAX });
    expect(state.players[0].pile.length).toBe(0);
  });

  test("default randomSeed is generated in range and is non-zero", () => {
    for (let i = 0; i < 100; i++) {
      const { randomSeed } = create({}).config;
      expect(randomSeed).toBeGreaterThanOrEqual(RANDOM_SEED_MIN);
      expect(randomSeed).toBeLessThanOrEqual(RANDOM_SEED_MAX);
    }
  });
});
