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

/**
 * 对局日志的「关键边界」索引。
 *
 * 背景：`Game.onPause` 会在每一次需要决策或强制暂停时触发，平均一局 5 回合的
 * 对局会产生 ~100 条日志（实测 12 局样本：平均 102.5 步，其中 25% 是
 * `canResume === false` 的「结算中」中间态），而真正的玩家行动只有 ~39 次。
 * 直接把这些日志 1:1 暴露成「上一步 / 下一步」既琐碎又难以定位。
 *
 * 本模块只读取日志里的**状态快照**（`phase` / `roundNumber` / `currentTurn` /
 * `winner` / `canResume`），**不依赖 mutations**：因此老日志（导出时还没有
 * 记录增量）、第三方产出的日志都能用。
 */

import type { PhaseType } from "@gi-tcg/core";

/**
 * 时间轴只需要日志条目的这几个字段；`GameStateLogEntry` 可结构化赋值给它，
 * 测试里也可以直接构造普通对象。
 */
export interface ReplayLogEntry {
  readonly state: {
    readonly phase: PhaseType;
    readonly roundNumber: number;
    readonly currentTurn: 0 | 1;
    readonly winner: 0 | 1 | null;
  };
  readonly canResume: boolean;
}

/** 一处有意义的时间轴边界。 */
export type ReplayMarkerKind = "start" | "round" | "phase" | "action" | "end";

export interface ReplayMarker {
  /** 对应的日志下标 */
  readonly index: number;
  readonly kind: ReplayMarkerKind;
  readonly round: number;
  readonly phase: PhaseType;
  /** 该边界处的行动方；对 `action` 而言是**刚刚行动完**的一方 */
  readonly turn: 0 | 1;
  /** 该边界是否允许「从此处继续」 */
  readonly resumable: boolean;
  /** 面向用户的一行描述，用于刻度悬浮提示 */
  readonly label: string;
}

export interface ReplayTimeline {
  /** 日志总步数 */
  readonly size: number;
  /** 按 `index` 升序排列的边界 */
  readonly markers: readonly ReplayMarker[];
}

const PHASE_TEXT: Record<PhaseType, string> = {
  initHands: "起手换牌",
  initActives: "选择出战角色",
  roll: "投掷阶段",
  action: "行动阶段",
  end: "结束阶段",
  gameEnd: "对局结束",
};

/** 0 = 先手，1 = 后手（与 `GameState.currentTurn` 一致） */
export function turnText(turn: 0 | 1): string {
  return turn === 0 ? "先手" : "后手";
}

function roundText(roundNumber: number): string {
  return roundNumber > 0 ? `第 ${roundNumber} 回合` : "开局";
}

function classify(
  prev: ReplayLogEntry["state"],
  cur: ReplayLogEntry["state"],
): ReplayMarkerKind | null {
  if (cur.roundNumber > prev.roundNumber) {
    return "round";
  }
  if (cur.phase === "gameEnd" && prev.phase !== "gameEnd") {
    return "end";
  }
  if (cur.phase !== prev.phase) {
    return "phase";
  }
  // 行动阶段里行动方发生变化 = 刚刚完成了一次行动（switchTurn）。
  // 其它阶段（roll / end）的行动方变化属于阶段流程，不单独成边界。
  if (cur.phase === "action" && cur.currentTurn !== prev.currentTurn) {
    return "action";
  }
  return null;
}

function markerLabel(
  kind: ReplayMarkerKind,
  round: number,
  phase: PhaseType,
  turn: 0 | 1,
): string {
  switch (kind) {
    case "start":
      return "开局";
    case "end":
      return "对局结束";
    case "action":
      return `${roundText(round)} · ${turnText(turn)}行动`;
    case "round":
    case "phase":
      return `${roundText(round)} · ${PHASE_TEXT[phase]}`;
  }
}

function createMarker(
  index: number,
  kind: ReplayMarkerKind,
  entry: ReplayLogEntry,
  turn: 0 | 1,
): ReplayMarker {
  const { phase, roundNumber } = entry.state;
  return {
    index,
    kind,
    round: roundNumber,
    phase,
    turn,
    resumable: entry.canResume,
    label: markerLabel(kind, roundNumber, phase, turn),
  };
}

export function buildReplayTimeline(
  logs: readonly ReplayLogEntry[],
): ReplayTimeline {
  const markers: ReplayMarker[] = [];
  if (logs.length === 0) {
    return { size: 0, markers };
  }
  markers.push(createMarker(0, "start", logs[0], logs[0].state.currentTurn));
  for (let i = 1; i < logs.length; i++) {
    const prev = logs[i - 1].state;
    const cur = logs[i].state;
    const kind = classify(prev, cur);
    if (kind !== null) {
      // 行动边界上的行动方取「变化前」的一方 —— 即刚刚完成行动的人。
      markers.push(
        createMarker(i, kind, logs[i], kind === "action" ? prev.currentTurn : cur.currentTurn),
      );
    }
  }
  const lastIndex = logs.length - 1;
  if (
    markers[markers.length - 1].index !== lastIndex &&
    logs[lastIndex].state.phase === "gameEnd"
  ) {
    markers.push(
      createMarker(lastIndex, "end", logs[lastIndex], logs[lastIndex].state.currentTurn),
    );
  }
  return { size: logs.length, markers };
}

/** 某一时刻（含）之前已经完成的行动数 / 行动总数，用于「行动 3 / 39」这类计数。 */
export function countActions(
  timeline: ReplayTimeline,
  index: number,
): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const marker of timeline.markers) {
    if (marker.kind !== "action") {
      continue;
    }
    total++;
    if (marker.index <= index) {
      done++;
    }
  }
  return { done, total };
}

export function clampIndex(timeline: ReplayTimeline, index: number): number {
  const max = Math.max(timeline.size - 1, 0);
  if (!Number.isFinite(index)) {
    return 0;
  }
  return Math.min(Math.max(Math.trunc(index), 0), max);
}

/**
 * 上一个 / 下一个关键边界（回合 / 阶段 / 行动）。没有目标时返回原下标，
 * 调用方可用 `result === index` 判断按钮是否该禁用。
 */
export function seekCheckpoint(
  timeline: ReplayTimeline,
  index: number,
  direction: -1 | 1,
): number {
  const { markers } = timeline;
  if (direction > 0) {
    for (const marker of markers) {
      if (marker.index > index) {
        return marker.index;
      }
    }
  } else {
    for (let i = markers.length - 1; i >= 0; i--) {
      if (markers[i].index < index) {
        return markers[i].index;
      }
    }
  }
  return index;
}

/** 上一个 / 下一个回合起点。 */
export function seekRound(
  timeline: ReplayTimeline,
  index: number,
  direction: -1 | 1,
): number {
  const rounds = timeline.markers.filter((marker) => marker.kind === "round");
  if (direction > 0) {
    for (const marker of rounds) {
      if (marker.index > index) {
        return marker.index;
      }
    }
  } else {
    for (let i = rounds.length - 1; i >= 0; i--) {
      if (rounds[i].index < index) {
        return rounds[i].index;
      }
    }
  }
  return index;
}

/** 开局（第一条日志）。 */
export function seekStart(timeline: ReplayTimeline): number {
  return timeline.markers[0]?.index ?? 0;
}

/** 最后一刻。 */
export function seekEnd(timeline: ReplayTimeline): number {
  return Math.max(timeline.size - 1, 0);
}

/** 切局后的默认落点策略。 */
export type ReplayLandingStrategy = "start" | "firstAction" | "end" | "keepRound";

/**
 * 按落点策略计算新对局载入后应定位的下标：
 * - `start`：开局第 1 步
 * - `firstAction`：第 1 个行动阶段入口（跳过换牌/选人/投骰）
 * - `end`：终局最后一步
 * - `keepRound`：尽量停在与上一局相同的回合起点（若当前局总回合更短则落到末回合或终局）
 */
export function computeLandingStep(
  timeline: ReplayTimeline,
  strategy: ReplayLandingStrategy,
  previousRound = 0,
): number {
  if (timeline.size === 0) {
    return 0;
  }
  switch (strategy) {
    case "start":
      return seekStart(timeline);
    case "end":
      return seekEnd(timeline);
    case "firstAction": {
      const actionMarker = timeline.markers.find(
        (marker) => marker.phase === "action",
      );
      return actionMarker?.index ?? seekStart(timeline);
    }
    case "keepRound": {
      if (previousRound <= 0) {
        return seekStart(timeline);
      }
      const exactRound = timeline.markers.find(
        (marker) => marker.kind === "round" && marker.round === previousRound,
      );
      if (exactRound !== undefined) {
        return exactRound.index;
      }
      const nextOrEqual = timeline.markers.find(
        (marker) => marker.round >= previousRound,
      );
      return nextOrEqual?.index ?? seekEnd(timeline);
    }
  }
}

export function roundAtStep(
  logs: readonly ReplayLogEntry[],
  index: number,
): number {
  return logs[index]?.state.roundNumber ?? 0;
}

/** 不带回合前缀的短标签，用于跳转列表的行（例如「先手行动」「结束阶段」）。 */
export function shortLabel(marker: ReplayMarker): string {
  switch (marker.kind) {
    case "start":
      return "开局";
    case "end":
      return "对局结束";
    case "action":
      return `${turnText(marker.turn)}行动`;
    case "round":
    case "phase":
      return PHASE_TEXT[marker.phase];
  }
}

/** 当前步的一行描述，例如「第 2 回合 · 行动阶段 · 轮到先手 · 结算中」。 */
export function describeEntry(entry: ReplayLogEntry | undefined): string {
  if (entry === undefined) {
    return "—";
  }
  const { phase, roundNumber, currentTurn, winner } = entry.state;
  if (phase === "gameEnd") {
    const result = winner === null ? "平局" : `${turnText(winner)}获胜`;
    return `对局结束 · ${result}`;
  }
  const parts: string[] = [];
  if (roundNumber > 0) {
    parts.push(roundText(roundNumber));
  }
  parts.push(PHASE_TEXT[phase]);
  if (phase === "action") {
    parts.push(`轮到${turnText(currentTurn)}`);
  }
  if (!entry.canResume) {
    parts.push("结算中");
  }
  return parts.join(" · ");
}
