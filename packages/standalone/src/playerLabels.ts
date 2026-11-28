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
 * 双方「用的是哪一棵决策树」的标签，显示在棋盘玩家名那一格。
 *
 * 来源优先级：
 * 1. URL 查询参数 `?p0=<标签>&p1=<标签>` —— DSH 侧边栏面板嵌入模拟器时带上，
 *    每次对局都能不同（面板知道双方各跑哪棵决策树）；
 * 2. 本文件里的手动编辑（存在 localStorage），供本地单开页面时使用。
 *
 * 标签纯展示，不参与任何对局逻辑。
 */

import { createSignal } from "solid-js";

export type PlayerLabelWho = 0 | 1;

const STORAGE_KEY = "dsh.gitcg.playerLabels.v1";

function readStoredLabels(): Partial<Record<PlayerLabelWho, string>> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return {};
    }
    const record = parsed as Record<string, unknown>;
    const result: Partial<Record<PlayerLabelWho, string>> = {};
    for (const who of [0, 1] as const) {
      const value = record[String(who)];
      if (typeof value === "string" && value.trim() !== "") {
        result[who] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function readUrlLabels(): Partial<Record<PlayerLabelWho, string>> {
  const result: Partial<Record<PlayerLabelWho, string>> = {};
  try {
    const params = new URLSearchParams(window.location.search);
    for (const who of [0, 1] as const) {
      const value = params.get(`p${who}`)?.trim();
      if (value) {
        result[who] = value;
      }
    }
  } catch {
    // 非浏览器环境：忽略
  }
  return result;
}

const [labels, setLabels] = createSignal<
  Partial<Record<PlayerLabelWho, string>>
>({ ...readStoredLabels(), ...readUrlLabels() });

export { labels };

/** 某一方的决策树标签；未设置时为 undefined（玩家名那一格留空）。 */
export function playerLabel(who: PlayerLabelWho): string | undefined {
  return labels()[who];
}

/** 手动设置/清除（空串 = 清除），持久化到 localStorage。 */
export function setPlayerLabel(who: PlayerLabelWho, label: string): void {
  const next = { ...labels() };
  const trimmed = label.trim();
  if (trimmed) {
    next[who] = trimmed;
  } else {
    delete next[who];
  }
  setLabels(next);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 隐私模式等场景下忽略
  }
}

/** 弹窗依次编辑双方标签（取消则不动）。 */
export function promptPlayerLabels(): void {
  const p0 = window.prompt(
    "先手（P0）用的决策树标签（留空清除）",
    playerLabel(0) ?? "",
  );
  if (p0 === null) {
    return;
  }
  setPlayerLabel(0, p0);
  const p1 = window.prompt(
    "后手（P1）用的决策树标签（留空清除）",
    playerLabel(1) ?? "",
  );
  if (p1 === null) {
    return;
  }
  setPlayerLabel(1, p1);
}

/** 导出用：当前双方标签（未设置为 null）。 */
export function collectPlayerLabels(): { p0: string | null; p1: string | null } {
  return { p0: labels()[0] ?? null, p1: labels()[1] ?? null };
}

/**
 * 只读取日志顶层 `labels` 里带的双方标签，**不写全局状态、不落 localStorage**。
 *
 * 文件夹回放要「一份日志显示自己的标签」：若像单日志导入那样直接
 * `applyPlayerLabelsFromLog`，循环里每份日志都会覆盖上一份（最后一份胜出），
 * 还会把用户手填 / URL 传入的标签一起冲掉。所以这里只做纯解析，调用方自己决定
 * 怎么用。
 */
export function readPlayerLabelsFromLog(
  raw: unknown,
): Partial<Record<PlayerLabelWho, string>> {
  const result: Partial<Record<PlayerLabelWho, string>> = {};
  if (typeof raw !== "object" || raw === null) {
    return result;
  }
  const record = raw as Record<string, unknown>;
  for (const who of [0, 1] as const) {
    const value = record[`p${who}`];
    if (typeof value === "string" && value.trim() !== "") {
      result[who] = value.trim();
    }
  }
  return result;
}

/**
 * 导入**单份**对局日志时贴回双方标签（日志里带着这一局双方各用哪棵决策树，
 * 于是导出的回放自带身份信息）。会写全局标签并持久化。
 */
export function applyPlayerLabelsFromLog(raw: unknown): void {
  const parsed = readPlayerLabelsFromLog(raw);
  for (const who of [0, 1] as const) {
    const value = parsed[who];
    if (value !== undefined) {
      setPlayerLabel(who, value);
    }
  }
}

