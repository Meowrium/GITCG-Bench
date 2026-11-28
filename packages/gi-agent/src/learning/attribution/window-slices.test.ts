// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L1 窗口切片器单测：语义指纹（可见状态 vs 暂停簿记）/ 身份提取 / 窗口聚合与分段。
 * 全部用合成对象（不跑引擎；引擎路径由 CLI 冒烟覆盖）。
 */

import { describe, expect, it } from "vitest"
import type { GameState } from "@gi-tcg/core"

import {
  actionIdentityOf,
  semanticStateFingerprint,
  sliceWindows,
  type DecisionPoint,
} from "./window-slices.js"

function fakeState(overrides: Partial<Record<string, unknown>> = {}): GameState {
  const player = (who: 0 | 1) => ({
    who,
    activeCharacterId: overrides[`active${who}`] ?? 100 + who,
    pile: [],
    hands: [
      { definition: { id: 111 }, variables: {} },
      { definition: { id: 222 }, variables: {} },
    ],
    characters: [
      {
        definition: { id: 1000 + who },
        variables: { health: overrides[`hp${who}`] ?? 10, energy: 1, alive: 1, aura: 0 },
        entities: [],
      },
    ],
    supports: [],
    summons: [],
    combatStatuses: [],
    dice: overrides[`dice${who}`] ?? [1, 2, 3],
    declaredEnd: false,
    hasDefeated: false,
    defeatedSwitching: false,
    legendUsed: false,
    skipNextTurn: false,
  })
  return {
    phase: overrides.phase ?? "action",
    roundNumber: overrides.round ?? 1,
    currentTurn: overrides.turn ?? 0,
    winner: overrides.winner ?? null,
    players: [player(0), player(1)],
    extensions: overrides.extensions ?? [],
    iterators: overrides.iterators ?? { random: 1, id: 5 },
  } as unknown as GameState
}

function point(entryIndex: number, round: number, actor: 0 | 1, identity = "declareEnd"): DecisionPoint {
  return {
    entryIndex,
    round,
    actor,
    actionIndex: 0,
    identity: {
      identity,
      actionType: identity.split("#")[0]!,
      skillDefinitionId: null,
      cardDefinitionId: null,
      characterDefinitionId: null,
    },
    matchedEntryIndex: entryIndex + 1,
    matchedCandidates: 1,
    slateSize: 8,
    validActionCount: 3,
    stateFingerprint: `fp${entryIndex}`,
  }
}

describe("semanticStateFingerprint", () => {
  it("可见状态不同 ⇒ 指纹不同（骰子/血量/相位/行动方）", () => {
    const base = semanticStateFingerprint(fakeState())
    expect(semanticStateFingerprint(fakeState({ dice0: [1, 2, 3, 9] }))).not.toBe(base)
    expect(semanticStateFingerprint(fakeState({ hp1: 7 }))).not.toBe(base)
    expect(semanticStateFingerprint(fakeState({ phase: "end" }))).not.toBe(base)
    expect(semanticStateFingerprint(fakeState({ turn: 1 }))).not.toBe(base)
  })

  it("暂停簿记（extensions / iterators / id 计数）不影响指纹", () => {
    const base = semanticStateFingerprint(fakeState())
    expect(
      semanticStateFingerprint(
        fakeState({
          extensions: [{ definition: { id: 999 }, state: { pause: 3 } }],
          iterators: { random: 777, id: 9999 },
        }),
      ),
    ).toBe(base)
  })

  it("确定性与键序无关（同语义对象 → 同串）", () => {
    expect(semanticStateFingerprint(fakeState())).toBe(semanticStateFingerprint(fakeState()))
  })
})

describe("actionIdentityOf", () => {
  it("useSkill / playCard / elementalTuning / switchActive / declareEnd", () => {
    expect(
      actionIdentityOf({ type: "useSkill", skill: { definition: { id: 13062 } } } as never).identity,
    ).toBe("useSkill#13062")
    expect(
      actionIdentityOf({ type: "playCard", skill: { caller: { definition: { id: 333003 } } } } as never)
        .identity,
    ).toBe("playCard#333003")
    expect(
      actionIdentityOf({ type: "elementalTuning", card: { definition: { id: 311502 } } } as never)
        .identity,
    ).toBe("tune#311502")
    expect(
      actionIdentityOf({ type: "switchActive", to: { definition: { id: 1403 } } } as never).identity,
    ).toBe("switch#1403")
    expect(actionIdentityOf({ type: "declareEnd" } as never).identity).toBe("declareEnd")
    expect(actionIdentityOf(undefined).identity).toBe("unknown")
  })
})

describe("sliceWindows", () => {
  it("按 (round, side) 分组，窗口内步序按 entry 升序、并在窗口内重新编号", () => {
    const windows = sliceWindows(
      [point(30, 1, 0), point(4, 1, 0), point(6, 1, 1), point(20, 1, 0), point(8, 1, 1)],
      "game-0001",
      { maxStepsPerWindow: 6, minStepsPerWindow: 2 },
    )
    expect(windows).toHaveLength(2)
    const s0 = windows.find((w) => w.side === 0)!
    expect(s0.steps.map((s) => s.entry_index)).toEqual([4, 20, 30])
    expect(s0.steps.map((s) => s.step_index)).toEqual([0, 1, 2])
    expect(s0.window_id).toBe("game-0001:r1:s0")
    expect(windows.find((w) => w.side === 1)!.steps.map((s) => s.entry_index)).toEqual([6, 8])

    // 单步组被 min-steps 过滤
    expect(sliceWindows([point(1, 9, 0)], "game-0001", { minStepsPerWindow: 2 })).toEqual([])
  })

  it("chunk 模式：超长序列切切分子窗口（兑现段不丢），偏移进 note 与 step", () => {
    const points = Array.from({ length: 11 }, (_, i) => point(i * 2, 2, 1))
    const windows = sliceWindows(points, "game-0002", {
      maxStepsPerWindow: 6,
      minStepsPerWindow: 2,
      longSequenceMode: "chunk",
    })
    expect(windows).toHaveLength(2)
    expect(windows[0]!.steps).toHaveLength(6)
    expect(windows[1]!.steps).toHaveLength(5)
    expect(windows[0]!.window_id).toBe("game-0002:r2:s1:c0")
    expect(windows[1]!.window_id).toBe("game-0002:r2:s1:c6")
    expect(windows[1]!.steps[0]!.long_sequence_offset).toBe(6)
    expect(windows[1]!.steps[0]!.step_index).toBe(0)
    expect(windows[1]!.notes[0]).toContain("第 7–11 步")
  })

  it("first 模式：只取前 N 步并记截断 note", () => {
    const points = Array.from({ length: 9 }, (_, i) => point(i, 3, 0))
    const windows = sliceWindows(points, "game-0003", {
      maxStepsPerWindow: 6,
      minStepsPerWindow: 2,
      longSequenceMode: "first",
    })
    expect(windows).toHaveLength(1)
    expect(windows[0]!.steps).toHaveLength(6)
    expect(windows[0]!.decisions_in_round).toBe(9)
    expect(windows[0]!.notes[0]).toContain("前 6 步截断")
  })

  it("窗口按 (round, side, 起点) 排序", () => {
    const windows = sliceWindows(
      [
        point(40, 2, 1),
        point(5, 1, 1),
        point(35, 2, 0),
        point(2, 1, 0),
        point(41, 2, 1),
        point(7, 1, 1),
        point(36, 2, 0),
        point(3, 1, 0),
        point(46, 2, 1),
        point(9, 1, 1),
        point(44, 2, 0),
        point(10, 1, 0),
      ],
      "game-0004",
      { maxStepsPerWindow: 2, minStepsPerWindow: 2 },
    )
    expect(windows.map((w) => w.window_id)).toEqual([
      "game-0004:r1:s0:c0",
      "game-0004:r1:s1:c0",
      "game-0004:r2:s0:c0",
      "game-0004:r2:s1:c0",
    ])
  })
})
