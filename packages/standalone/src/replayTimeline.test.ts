// Copyright (C) 2026 Meowrium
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

import { describe, expect, test } from "bun:test";
import {
  buildReplayTimeline,
  clampIndex,
  computeLandingStep,
  countActions,
  describeEntry,
  roundAtStep,
  seekCheckpoint,
  seekEnd,
  seekRound,
  seekStart,
  type ReplayLogEntry,
} from "./replayTimeline";

const entry = (
  phase: ReplayLogEntry["state"]["phase"],
  roundNumber: number,
  currentTurn: 0 | 1,
  canResume = true,
  winner: 0 | 1 | null = null,
): ReplayLogEntry => ({
  state: { phase, roundNumber, currentTurn, winner },
  canResume,
});

/**
 * 步进节奏照抄真实日志（game-0001）：一次行动被拆成
 * 「行动结算（canResume=false）→ switchTurn → …」若干条。
 */
const logs: ReplayLogEntry[] = [
  entry("initHands", 0, 0), // 0  开局
  entry("initHands", 0, 0, false), // 1  发牌（结算中）
  entry("initActives", 0, 0), // 2  阶段
  entry("roll", 1, 0), // 3  回合
  entry("action", 1, 0), // 4  阶段
  entry("action", 1, 0, false), // 5  技能结算（结算中）
  entry("action", 1, 1), // 6  行动（先手）
  entry("action", 1, 1, false), // 7  技能结算（结算中）
  entry("action", 1, 0), // 8  行动（后手）
  entry("end", 1, 0), // 9  阶段
  entry("roll", 2, 0), // 10 回合
  entry("action", 2, 0), // 11 阶段
  entry("action", 2, 1), // 12 行动（先手）
  entry("gameEnd", 2, 1, true, 0), // 13 结局
];

describe("buildReplayTimeline", () => {
  test("只在实际发生变化处生成边界", () => {
    const { size, markers } = buildReplayTimeline(logs);
    expect(size).toBe(logs.length);
    expect(markers.map((m) => [m.index, m.kind])).toEqual([
      [0, "start"],
      [2, "phase"],
      [3, "round"],
      [4, "phase"],
      [6, "action"],
      [8, "action"],
      [9, "phase"],
      [10, "round"],
      [11, "phase"],
      [12, "action"],
      [13, "end"],
    ]);
  });

  test("行动边界记录的是刚行动完的一方", () => {
    const { markers } = buildReplayTimeline(logs);
    const actions = markers.filter((m) => m.kind === "action");
    expect(actions.map((m) => m.turn)).toEqual([0, 1, 0]);
    expect(actions.map((m) => m.label)).toEqual([
      "第 1 回合 · 先手行动",
      "第 1 回合 · 后手行动",
      "第 2 回合 · 先手行动",
    ]);
  });

  test("边界携带可续跑标记", () => {
    const { markers } = buildReplayTimeline(logs);
    expect(markers.find((m) => m.index === 5)).toBeUndefined();
    expect(markers.find((m) => m.index === 6)?.resumable).toBe(true);
  });

  test("空日志不炸", () => {
    expect(buildReplayTimeline([])).toEqual({ size: 0, markers: [] });
  });

  test("最后一刻是 gameEnd 但相位未变化时补一个结局边界", () => {
    const trimmed = [...logs.slice(0, 13), entry("gameEnd", 2, 1, true, 1)];
    const { markers } = buildReplayTimeline(trimmed);
    expect(markers[markers.length - 1]).toMatchObject({ index: 13, kind: "end" });
  });
});

describe("时间轴导航", () => {
  const timeline = buildReplayTimeline(logs);

  test("关键边界步进跳过结算中间态", () => {
    expect(seekCheckpoint(timeline, 4, 1)).toBe(6);
    expect(seekCheckpoint(timeline, 6, 1)).toBe(8);
    expect(seekCheckpoint(timeline, 7, 1)).toBe(8);
    expect(seekCheckpoint(timeline, 6, -1)).toBe(4);
    expect(seekCheckpoint(timeline, 7, -1)).toBe(6);
  });

  test("到头时返回原下标", () => {
    expect(seekCheckpoint(timeline, 13, 1)).toBe(13);
    expect(seekCheckpoint(timeline, 0, -1)).toBe(0);
    expect(seekRound(timeline, 12, 1)).toBe(12);
  });

  test("回合跳转", () => {
    expect(seekRound(timeline, 4, 1)).toBe(10);
    expect(seekRound(timeline, 10, 1)).toBe(10);
    expect(seekRound(timeline, 11, -1)).toBe(10);
    expect(seekRound(timeline, 3, 1)).toBe(10);
  });

  test("首尾与钳制", () => {
    expect(seekStart(timeline)).toBe(0);
    expect(seekEnd(timeline)).toBe(logs.length - 1);
    expect(clampIndex(timeline, -5)).toBe(0);
    expect(clampIndex(timeline, 999)).toBe(logs.length - 1);
    expect(clampIndex({ size: 0, markers: [] }, 3)).toBe(0);
  });

  test("行动计数", () => {
    expect(countActions(timeline, 0)).toEqual({ done: 0, total: 3 });
    expect(countActions(timeline, 6)).toEqual({ done: 1, total: 3 });
    expect(countActions(timeline, 12)).toEqual({ done: 3, total: 3 });
  });
});

describe("describeEntry", () => {
  test("按阶段/回合/行动方描述", () => {
    expect(describeEntry(logs[4])).toBe("第 1 回合 · 行动阶段 · 轮到先手");
    expect(describeEntry(logs[5])).toBe("第 1 回合 · 行动阶段 · 轮到先手 · 结算中");
    expect(describeEntry(logs[3])).toBe("第 1 回合 · 投掷阶段");
    expect(describeEntry(logs[13])).toBe("对局结束 · 先手获胜");
    expect(describeEntry(undefined)).toBe("—");
  });
});

describe("computeLandingStep", () => {
  const timeline = buildReplayTimeline(logs);

  test("按落点策略定位新对局起始步", () => {
    expect(computeLandingStep(timeline, "start")).toBe(0);
    expect(computeLandingStep(timeline, "firstAction")).toBe(4);
    expect(computeLandingStep(timeline, "end")).toBe(13);
    expect(computeLandingStep(timeline, "keepRound", 2)).toBe(10);
    expect(computeLandingStep(timeline, "keepRound", 5)).toBe(13);
    expect(computeLandingStep(timeline, "keepRound", 0)).toBe(0);
    expect(roundAtStep(logs, 10)).toBe(2);
    expect(roundAtStep(logs, 999)).toBe(0);
  });
});
