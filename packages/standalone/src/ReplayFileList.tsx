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
 * 回放日志列表：每行显示**完整的相对路径**（目录单独一行、不截断）与文件名，
 * 支持关键字过滤与点击直达，当前文件高亮并自动滚入视野。
 *
 * 为什么目录要单独占一行：
 * - 一批 AI 对局日志的文件名往往一模一样（都叫 `game_state_log.json`），
 *   只显示文件名根本分不清哪行是哪局；
 * - 路径常常很长（`output/2026-09-29/run-003/game_state_log.json`），
 *   挤在文件名旁边会被省略号截掉尾部 —— 而被截掉的恰恰是最有区分度的层级。
 *
 * 注意：这里**不做**任何「去掉共同根目录」的加工。日志只有一份、或全部位于同一
 * 个子目录时，「共同根目录」就等于它自己的目录，剥掉之后路径会退化成一个孤零零
 * 的文件名（这正是之前显示不出路径的原因）。
 */

import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "solid-js";
import type { ReplayFile } from "./replayFrames";

export interface ReplayFileListProps {
  files: readonly ReplayFile[];
  /** 当前文件下标 */
  index: number;
  onSelect: (index: number) => void;
  /**
   * 列表上方的自定义操作（「换文件夹」/「添加日志」等由调用方决定，
   * 因为单日志回放与文件夹回放的来源策略不同）。
   */
  actions?: JSX.Element;
  /** 收起列表 */
  onClose?: () => void;
}

interface FileRow {
  file: ReplayFile;
  index: number;
}

/** 目录部分（`a/b/c.json` → `a/b`；没有目录时返回空串）。 */
function dirOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? "" : path.slice(0, cut);
}

function baseOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? path : path.slice(cut + 1);
}

/** `MM-DD HH:mm`，用于「逐份挑选、拿不到目录」时的兜底区分。 */
function formatModified(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "";
  }
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}`;
}

/** 一次最多渲染多少行：选到超大目录时（实测有 298,595 个文件）避免 DOM 爆炸。 */
const MAX_RENDERED_ROWS = 300;

export function ReplayFileList(props: ReplayFileListProps) {
  const [filter, setFilter] = createSignal("");
  const rowRefs = new Map<number, HTMLButtonElement>();

  /**
   * 行对象缓存：**以 `ReplayFile` 对象身份作为行的身份**。
   *
   * 预读会不断把新数组写回 `props.files`（每份读完一次）。如果每次重算都生成新的
   * 行对象，`<For>` 会把几百行全部销毁重建（预读期间每秒十几次），既卡又会打断
   * 点击。缓存之后只有「那份日志对象真的换了」（即它刚被读出来）的行会重建。
   */
  const rowCache = new Map<ReplayFile, FileRow>();

  const shown = createMemo<FileRow[]>(() => {
    const query = filter().trim().toLowerCase();
    const rows: FileRow[] = [];
    props.files.forEach((file, index) => {
      if (query !== "" && !file.path.toLowerCase().includes(query)) {
        return;
      }
      let row = rowCache.get(file);
      if (row === undefined || row.index !== index) {
        row = { file, index };
        rowCache.set(file, row);
      }
      rows.push(row);
    });
    if (rowCache.size > props.files.length * 2) {
      rowCache.clear();
    }
    return rows;
  });

  /** 已读取（解析出日志）的份数，用于「已读取 n / N」进度。 */
  const loadedCount = createMemo(
    () => props.files.filter((file) => file.logs !== undefined).length,
  );

  /**
   * 相对路径重复的条目（逐份挑选文件时浏览器不给目录，只能落到文件名上）。
   * 这些行额外显示修改时间，免得两行看起来一模一样。
   */
  const duplicatedPaths = createMemo(() => {
    const count = new Map<string, number>();
    for (const file of props.files) {
      count.set(file.path, (count.get(file.path) ?? 0) + 1);
    }
    return new Set(
      [...count].filter(([, n]) => n > 1).map(([path]) => path),
    );
  });

  /** 有没有「只有文件名、没有目录」的条目（逐份挑选进来的）。 */
  const hasPathlessEntry = createMemo(() =>
    props.files.some((file) => dirOf(file.path) === ""),
  );

  // 当前文件被过滤掉时也别让人找不到自己：把列表滚到它那一行。
  createEffect(() => {
    const el = rowRefs.get(props.index);
    el?.scrollIntoView({ block: "nearest" });
  });

  return (
    <div class="replay-filelist">
      <div class="replay-filelist__bar">
        <input
          class="replay-filelist__filter"
          type="search"
          placeholder="过滤相对路径…"
          value={filter()}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <span class="replay-filelist__count">
          {shown().length} / {props.files.length} 份
          {" · "}
          已读取 {loadedCount()}
        </span>
        <Show when={props.actions}>{props.actions}</Show>
        <Show when={props.onClose}>
          <button
            type="button"
            onClick={() => props.onClose?.()}
            title="收起日志列表"
          >
            ✕ 收起
          </button>
        </Show>
      </div>
      <Show when={hasPathlessEntry()}>
        <div class="replay-filelist__hint">
          有日志只拿到文件名（逐份挑选时浏览器不提供所在目录）。用「＋
          添加文件夹」重新选一次该目录，已添加的日志会按内容自动补全相对路径，不会重复。
        </div>
      </Show>
      <Show when={shown().length > MAX_RENDERED_ROWS}>
        <div class="replay-filelist__hint">
          匹配 {shown().length} 份，只列出前 {MAX_RENDERED_ROWS} 份；用上面的过滤框缩小范围。
        </div>
      </Show>
      <div class="replay-filelist__body">
        <Show
          when={shown().length > 0}
          fallback={<div class="replay-filelist__empty">没有匹配的日志</div>}
        >
          <For each={shown().slice(0, MAX_RENDERED_ROWS)}>
            {(row) => {
              const path = () => row.file.path;
              return (
                <button
                  type="button"
                  ref={(el) => {
                    if (el) {
                      rowRefs.set(row.index, el);
                    }
                  }}
                  class="replay-filelist__item"
                  classList={{
                    "replay-filelist__item--active": row.index === props.index,
                  }}
                  title={`${path()}${
                    formatModified(row.file.modifiedAt)
                      ? ` · ${formatModified(row.file.modifiedAt)}`
                      : ""
                  }`}
                  onClick={() => props.onSelect(row.index)}
                >
                  {/* 目录单独一行：完整显示、可折行，不用省略号截掉有区分度的层级 */}
                  <Show
                    when={dirOf(path())}
                    fallback={
                      <span class="replay-filelist__path replay-filelist__path--missing">
                        （无目录信息）
                      </span>
                    }
                  >
                    <span class="replay-filelist__path">{dirOf(path())}/</span>
                  </Show>
                  <span class="replay-filelist__row">
                    <span class="replay-filelist__name">{baseOf(path())}</span>
                    <Show when={row.file.labels?.[0] || row.file.labels?.[1]}>
                      <span class="replay-filelist__labels">
                        {row.file.labels?.[0] ?? "?"} vs{" "}
                        {row.file.labels?.[1] ?? "?"}
                      </span>
                    </Show>
                    <Show when={duplicatedPaths().has(path())}>
                      <span class="replay-filelist__time">
                        {formatModified(row.file.modifiedAt)}
                      </span>
                    </Show>
                    <span class="replay-filelist__steps">
                      {row.file.error
                        ? "读取失败"
                        : row.file.logs !== undefined
                          ? `${row.file.logs.length} 步`
                          : row.file.loading
                            ? "读取中…"
                            : "未读取"}
                    </span>
                  </span>
                </button>
              );
            }}
          </For>
        </Show>
      </div>
    </div>
  );
}
