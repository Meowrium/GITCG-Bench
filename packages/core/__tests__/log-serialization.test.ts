// Copyright (C) 2026 Meowrium
// Copyright (C) 2026 Piovium Labs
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

import { afterEach, expect, test } from "vitest";
import { Aura, DamageType, Reaction } from "@gi-tcg/typings";
import { StateSymbol, type GameState } from "../src/base/state";
import {
  DamageOrHealEventArg,
  ReactionEventArg,
  registerEventArgLogSerializers,
  type DamageInfo,
  type ReactionInfo,
  type SkillInfo,
} from "../src/base/skill";
import type { Mutation } from "../src/base/mutation";
import type { GameData } from "../src/builder";
import {
  deserializeGameStateLog,
  serializeGameStateLog,
  type GameStateLogEntry,
} from "../src/log";
import {
  clearLogSerializers,
  findLogSerializer,
  registerLogSerializer,
} from "../src/serialization";

afterEach(() => {
  // 注册表是模块级状态，测试之间必须复原（默认注册在 base/skill 里）。
  clearLogSerializers();
  registerEventArgLogSerializers();
});

const CHAR_DEF_ID = 1306;
const SKILL_DEF_ID = 13062;

function makeCharacter(id: number) {
  return {
    id,
    definition: { id: CHAR_DEF_ID, __definition: "characters" },
    entities: [],
    variables: { health: 10, energy: 0, aura: Aura.None, alive: true },
    [StateSymbol]: "character",
  };
}

function makePlayer(
  who: 0 | 1,
  character: unknown,
  phaseDamageLog: unknown[] = [],
  phaseReactionLog: unknown[] = [],
) {
  return {
    who,
    characters: [character],
    combatStatuses: [],
    summons: [],
    supports: [],
    hands: [],
    pile: [],
    removedEntities: [],
    roundSkillLog: new Map<number, number[]>(),
    phaseDamageLog,
    phaseReactionLog,
    [StateSymbol]: "player",
  };
}

/**
 * 构造一个最小但结构真实的局面 + 两个事件参数实例：
 * - `damageEvent` / `reactionEvent` 同时出现在 mutation 载荷与
 *   `players[0].phaseDamageLog[] / phaseReactionLog[]`（与 `mutator.ts` 的
 *   `pushPhaseDamageLog` / `pushPhaseReactionLog` 行为一致），用于验证 store 去重。
 */
function buildFixture() {
  const myCharacter = makeCharacter(-500000);
  const oppCharacter = makeCharacter(-500033);
  const baseState = {
    config: { initialDiceCount: 8 },
    phase: "action",
    roundNumber: 1,
    currentTurn: 0,
    winner: null,
    iterators: { random: 0, id: 0 },
    extensions: [],
    players: [makePlayer(0, myCharacter), makePlayer(1, oppCharacter)],
    [StateSymbol]: "game",
  };
  const state = baseState as unknown as GameState;

  const skillInfo = {
    caller: myCharacter,
    definition: { type: "skill", id: SKILL_DEF_ID },
    requestBy: null,
    charged: false,
    plunging: false,
    prepared: false,
    environment: "normal",
  } as unknown as SkillInfo;
  const damageInfo = {
    type: DamageType.Pyro,
    value: 3,
    source: myCharacter,
    via: skillInfo,
    target: oppCharacter,
    targetAura: Aura.None,
    isSkillMainDamage: true,
    causeDefeated: false,
    fromReaction: Reaction.Melt,
    log: "test damage",
  } as unknown as DamageInfo;
  const option = {
    via: skillInfo,
    enabledLunarReactions: [],
    callerWho: 0 as const,
    targetWho: 1 as const,
    targetIsActive: true,
  };
  const damageEvent = new DamageOrHealEventArg(state, damageInfo, option);

  const reactionInfo = {
    type: Reaction.Vaporize,
    via: skillInfo,
    target: oppCharacter,
    fromDamage: damageInfo,
    cancelEffects: false,
    piercingOtherDamage: 1,
    postApply: null,
  } as unknown as ReactionInfo;
  const reactionEvent = new ReactionEventArg(state, reactionInfo);

  const stateWithLogs = {
    ...baseState,
    players: [
      makePlayer(0, myCharacter, [damageEvent], [reactionEvent]),
      makePlayer(1, oppCharacter),
    ],
  } as unknown as GameState;

  const log: GameStateLogEntry[] = [
    {
      state: stateWithLogs,
      canResume: false,
      mutations: [
        { type: "pushPhaseDamageLog", damageEvent },
        { type: "pushPhaseReactionLog", reactionEvent },
      ] as unknown as Mutation[],
    },
  ];
  return { log, damageEvent, reactionEvent, damageInfo, reactionInfo };
}

const data = {
  characters: new Map([
    [CHAR_DEF_ID, { id: CHAR_DEF_ID, __definition: "characters" }],
  ]),
  entities: new Map(),
  attachments: new Map(),
  extensions: new Map(),
} as unknown as GameData;

type AnyJson = any;

/** 展开 `{ $: i }` 引用，便于断言。 */
function deref(store: AnyJson[], v: AnyJson): AnyJson {
  if (Array.isArray(v)) {
    return v.map((x) => deref(store, x));
  }
  if (v !== null && typeof v === "object") {
    if (typeof v.$ === "number" && Object.keys(v).length === 1) {
      return deref(store, store[v.$]);
    }
    const result: AnyJson = {};
    for (const key in v) {
      result[key] = deref(store, v[key]);
    }
    return result;
  }
  return v;
}

/** 只展开一层引用（用于读 store 下标）。 */
function derefOnce(store: AnyJson[], v: AnyJson): AnyJson {
  if (v !== null && typeof v === "object" && typeof v.$ === "number") {
    return store[v.$];
  }
  return v;
}

function roundTrip(log: GameStateLogEntry[]) {
  const serialized = serializeGameStateLog(log);
  const parsed = JSON.parse(JSON.stringify(serialized));
  return { serialized, parsed };
}

test("DamageOrHealEventArg / ReactionEventArg become readable after serialization", () => {
  const { log } = buildFixture();
  const { parsed } = roundTrip(log);

  const mutations = parsed.log[0].e.map((m: AnyJson) => deref(parsed.store, m));
  const damageMutation = mutations.find(
    (m: AnyJson) => m.type === "pushPhaseDamageLog",
  );
  const reactionMutation = mutations.find(
    (m: AnyJson) => m.type === "pushPhaseReactionLog",
  );

  expect(damageMutation.damageEvent).not.toBeNull();
  // L0 归因直读所需字段
  expect(damageMutation.damageEvent.damageInfo.via.definition.id).toBe(
    SKILL_DEF_ID,
  );
  expect(damageMutation.damageEvent.damageInfo.source.definition.id).toBe(
    CHAR_DEF_ID,
  );
  expect(damageMutation.damageEvent.damageInfo.target.definition.id).toBe(
    CHAR_DEF_ID,
  );
  expect(damageMutation.damageEvent.damageInfo.type).toBe(DamageType.Pyro);
  expect(damageMutation.damageEvent.damageInfo.value).toBe(3);
  expect(damageMutation.damageEvent.damageInfo.fromReaction).toBe(
    Reaction.Melt,
  );
  expect(damageMutation.damageEvent.damageInfo.log).toBe("test damage");
  expect(damageMutation.damageEvent.sourceWho).toBe(0);
  expect(damageMutation.damageEvent.targetWho).toBe(1);
  expect(damageMutation.damageEvent.option.callerWho).toBe(0);

  expect(reactionMutation.reactionEvent).not.toBeNull();
  expect(reactionMutation.reactionEvent.reactionInfo.type).toBe(
    Reaction.Vaporize,
  );
  expect(reactionMutation.reactionEvent.reactionInfo.via.definition.id).toBe(
    SKILL_DEF_ID,
  );
  expect(reactionMutation.reactionEvent.reactionInfo.fromDamage.type).toBe(
    DamageType.Pyro,
  );
});

test("体积陷阱字段 onTimeState / _currentSkillInfo 被白名单剔除", () => {
  const { log, damageEvent } = buildFixture();
  expect("onTimeState" in damageEvent).toBe(true);

  const { serialized, parsed } = roundTrip(log);
  const json = JSON.stringify(serialized);
  expect(json).not.toContain("onTimeState");
  expect(json).not.toContain("_currentSkillInfo");

  const mutations = parsed.log[0].e.map((m: AnyJson) => deref(parsed.store, m));
  const damageMutation = mutations.find(
    (m: AnyJson) => m.type === "pushPhaseDamageLog",
  );
  expect("onTimeState" in damageMutation.damageEvent).toBe(false);
  expect("_currentSkillInfo" in damageMutation.damageEvent).toBe(false);
});

test("同一实例在 mutation 与 phaseDamageLog 两处共享同一个 store 条目", () => {
  const { log } = buildFixture();
  const { parsed } = roundTrip(log);

  const stateEntry = derefOnce(parsed.store, parsed.log[0].s);
  const player0 = derefOnce(
    parsed.store,
    derefOnce(parsed.store, stateEntry.players)[0],
  );
  const stateDamageLog = derefOnce(parsed.store, player0.phaseDamageLog);
  const stateReactionLog = derefOnce(parsed.store, player0.phaseReactionLog);

  const rawMutations = parsed.log[0].e.map((m: AnyJson) =>
    derefOnce(parsed.store, m),
  );
  const damageMutation = rawMutations.find(
    (m: AnyJson) => m.type === "pushPhaseDamageLog",
  );
  const reactionMutation = rawMutations.find(
    (m: AnyJson) => m.type === "pushPhaseReactionLog",
  );

  expect(typeof damageMutation.damageEvent.$).toBe("number");
  expect(damageMutation.damageEvent.$).toBe(stateDamageLog[0].$);
  expect(reactionMutation.reactionEvent.$).toBe(stateReactionLog[0].$);
  // 引用指向的 store 条目就是序列化后的快照本体
  const snapshot = deref(
    parsed.store,
    parsed.store[damageMutation.damageEvent.$],
  );
  expect(snapshot.sourceWho).toBe(0);
  expect(snapshot.damageInfo.via.definition.id).toBe(SKILL_DEF_ID);
});

test("反序列化往返：事件参数退化为 plain 快照，字段仍可读", () => {
  const { log } = buildFixture();
  const { serialized } = roundTrip(log);

  const restored = deserializeGameStateLog(data, serialized);
  const mutations = restored[0].mutations!;
  const damageMutation = mutations.find(
    (m) => m.type === "pushPhaseDamageLog",
  ) as AnyJson;
  const reactionMutation = mutations.find(
    (m) => m.type === "pushPhaseReactionLog",
  ) as AnyJson;

  // 不再是类实例，但没有方法依赖的消费方（回放 / 归因）只需读字段
  expect(damageMutation.damageEvent).not.toBeInstanceOf(DamageOrHealEventArg);
  expect(reactionMutation.reactionEvent).not.toBeInstanceOf(ReactionEventArg);
  expect(damageMutation.damageEvent.damageInfo.via.definition.id).toBe(
    SKILL_DEF_ID,
  );
  expect(damageMutation.damageEvent.damageInfo.source.definition.id).toBe(
    CHAR_DEF_ID,
  );
  expect(damageMutation.damageEvent.damageInfo.type).toBe(DamageType.Pyro);
  expect(reactionMutation.reactionEvent.reactionInfo.type).toBe(
    Reaction.Vaporize,
  );
  // 状态快照里的 phaseDamageLog 同样可读
  expect(restored[0].state.players[0].phaseDamageLog[0]).not.toBeNull();
});

test("反向验证：注册表清空后行为与修复前一致（事件参数为 null）", () => {
  const { log } = buildFixture();
  clearLogSerializers();
  expect(findLogSerializer(buildFixture().damageEvent)).toBeUndefined();

  const { serialized, parsed } = roundTrip(log);
  const stateEntry = deref(parsed.store, parsed.log[0].s);
  expect(stateEntry.players[0].phaseDamageLog).toEqual([null]);
  expect(stateEntry.players[0].phaseReactionLog).toEqual([null]);

  const mutations = parsed.log[0].e.map((m: AnyJson) => deref(parsed.store, m));
  expect(
    mutations.find((m: AnyJson) => m.type === "pushPhaseDamageLog").damageEvent,
  ).toBeNull();
  expect(
    mutations.find((m: AnyJson) => m.type === "pushPhaseReactionLog")
      .reactionEvent,
  ).toBeNull();

  // 旧日志（damageEvent: null）反序列化不抛错，仍为 null
  const restored = deserializeGameStateLog(data, serialized);
  const damageMutation = restored[0].mutations!.find(
    (m) => m.type === "pushPhaseDamageLog",
  ) as AnyJson;
  expect(damageMutation.damageEvent).toBeNull();
  expect(restored[0].state.players[0].phaseDamageLog[0]).toBeNull();
});

test("注册表对子类生效；返回 null 的定制序列化器落为 null", () => {
  class Base {
    constructor(public readonly a: number = 1) {}
  }
  class Derived extends Base {
    public readonly b: number = 2;
  }
  class Skipped {}

  expect(findLogSerializer(new Base())).toBeUndefined();
  registerLogSerializer(Base, (v: Base) => ({ a: v.a }));
  registerLogSerializer(Skipped, () => null);

  const plain = { x: 1 };
  expect(findLogSerializer(plain)).toBeUndefined();

  const serialized = serializeGameStateLog([
    {
      state: { base: new Derived(), skipped: new Skipped() },
      canResume: true,
    } as unknown as GameStateLogEntry,
  ]);
  const parsed = JSON.parse(JSON.stringify(serialized));
  const state = deref(parsed.store, parsed.log[0].s);
  // 子类实例命中父类注册的序列化器，且只落白名单字段
  expect(state.base).toEqual({ a: 1 });
  expect(findLogSerializer(new Derived())).toBeDefined();
  expect(state.skipped).toBeNull();
});
