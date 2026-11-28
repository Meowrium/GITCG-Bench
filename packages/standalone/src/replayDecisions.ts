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
 * AI 决策记号：把「这一步是谁、按候选编号多少、做了什么决定」记在日志条目上，
 * 供回放查看时区分双方各自用的是哪一支决策（候选编号 / 换牌 / 重投 / 选卡）。
 *
 * 记号是 standalone 侧的附加信息，不进 `@gi-tcg/core` 的 `GameStateLogEntry`
 * 类型（core 不认识 AI 这回事）；导出日志时作为顶层 `decisions` 数组随行，
 * 导入时再贴回对应下标。
 */

import type { GameStateLogEntry } from "@gi-tcg/core";

export interface AiDecisionMark {
  /** 0 = 先手，1 = 后手 */
  who: 0 | 1;
  /**
   * 候选编号（1 起）。只有 `action` 类决策有编号；换牌 / 重投 / 选卡等
   * 没有「候选编号」概念的决定为 `null`。
   */
  index: number | null;
  /** 人类可读的决策文本，例如「使用技能「XX」」 */
  label: string;
}

/** 带决策记号的对局日志条目。 */
export type StandaloneLogEntry = GameStateLogEntry & {
  decision?: AiDecisionMark;
};

export function isAiDecisionMark(value: unknown): value is AiDecisionMark {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const mark = value as Record<string, unknown>;
  return (
    (mark.who === 0 || mark.who === 1) &&
    (mark.index === null || typeof mark.index === "number") &&
    typeof mark.label === "string"
  );
}

/** 决策记号的单行文本，例如「先手 候选#3 · 使用技能「XX」」。 */
export function formatDecisionMark(mark: AiDecisionMark): string {
  const side = mark.who === 0 ? "先手" : "后手";
  const index = mark.index === null ? "" : ` 候选#${mark.index}`;
  return `${side}${index} · ${mark.label}`;
}

/** 把导出日志里的 `decisions` 数组贴回各条目（下标一一对应）。 */
export function attachDecisions(
  logs: readonly GameStateLogEntry[],
  decisions: unknown,
): StandaloneLogEntry[] {
  if (!Array.isArray(decisions)) {
    return [...logs];
  }
  return logs.map((entry, i) => {
    const decision = decisions[i];
    return isAiDecisionMark(decision) ? { ...entry, decision } : entry;
  });
}

/** 导出用：把各条目的决策记号收成与日志等长的数组（无记号处为 null）。 */
export function collectDecisions(
  logs: readonly StandaloneLogEntry[],
): (AiDecisionMark | null)[] {
  return logs.map((entry) => entry.decision ?? null);
}
