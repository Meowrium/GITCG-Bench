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

import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";
import {
  compareNaturalPaths,
  formatCompactDisplayPath,
  type ReplaySidecarMeta,
} from "./replayLibraryCore";
import type { ReplayQueueItem } from "./replayWorkbenchApi";
import type { ReviewAnnotation, ReviewTag } from "./replayWorkbenchStore";

export type QueueFilterMode =
  | "all"
  | "unread"
  | "loss"
  | "fallback"
  | "truncated"
  | "starred"
  | "flagged";

export type QueueSortMode = "path" | "fbDesc" | "roundsDesc" | "mtimeDesc";

export interface ReplayVirtualQueueProps {
  items: readonly ReplayQueueItem[];
  scopeDir: string;
  activePath: string | null;
  scanning: boolean;
  truncated: boolean;
  metas: Record<string, ReplaySidecarMeta>;
  annotations: Record<string, ReviewAnnotation>;
  cachedSteps: Record<string, number>;
  cachedLabels: Record<string, Partial<Record<0 | 1, string>>>;
  onSelectPath: (path: string) => void;
  onFilteredPathsChange?: (paths: string[]) => void;
  onRequestMeta: (paths: string[]) => void;
  onToggleStar: (path: string, e: MouseEvent) => void;
}

const ROW_HEIGHT = 50;
const OVERSCAN = 8;

const FILTER_CHIPS: ReadonlyArray<{ id: QueueFilterMode; label: string }> = [
  { id: "all", label: "全部" },
  { id: "unread", label: "未读" },
  { id: "loss", label: "败局" },
  { id: "fallback", label: "有FB" },
  { id: "truncated", label: "截断" },
  { id: "starred", label: "★" },
  { id: "flagged", label: "疑/Bug" },
];

function formatSize(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 1024) return `${bytes}B`;
  return `${Math.round(bytes / 1024)}KB`;
}

function resultBadgeText(meta?: ReplaySidecarMeta): string {
  if (!meta?.result) return "";
  switch (meta.result) {
    case "win":
      return "WIN";
    case "loss":
      return "LOSS";
    case "draw":
      return "DRAW";
    case "unfinished":
      return "UNFIN";
    default:
      return meta.result.toUpperCase();
  }
}

function tagText(tag?: ReviewTag): string {
  switch (tag) {
    case "ok":
      return "正常";
    case "suspect":
      return "疑点";
    case "bug":
      return "Bug";
    default:
      return "";
  }
}

export function ReplayVirtualQueue(props: ReplayVirtualQueueProps) {
  const [filterMode, setFilterMode] = createSignal<QueueFilterMode>("all");
  const [sortMode, setSortMode] = createSignal<QueueSortMode>("path");
  const [query, setQuery] = createSignal("");
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportHeight, setViewportHeight] = createSignal(360);

  let scrollEl: HTMLDivElement | undefined;
  let metaTimer: ReturnType<typeof setTimeout> | null = null;

  const filteredItems = createMemo<ReplayQueueItem[]>(() => {
    const mode = filterMode();
    const q = query().trim().toLowerCase();
    const sort = sortMode();
    const metas = props.metas;
    const annotations = props.annotations;
    const labelsMap = props.cachedLabels;

    const list = props.items.filter((item) => {
      const meta = metas[item.path];
      const rev = annotations[item.path];

      if (mode === "unread" && rev?.read) return false;
      if (mode === "loss" && meta?.result !== "loss") return false;
      if (mode === "fallback" && !(meta?.fallbackCount && meta.fallbackCount > 0)) {
        return false;
      }
      if (mode === "truncated" && meta?.result !== "draw") return false;
      if (mode === "starred" && !rev?.starred) return false;
      if (mode === "flagged" && rev?.tag !== "suspect" && rev?.tag !== "bug") {
        return false;
      }

      if (q !== "") {
        const lbl = labelsMap[item.path];
        const haystack = [
          item.path,
          meta?.seed !== undefined ? String(meta.seed) : "",
          meta?.planId ?? "",
          meta?.opponentPolicy ?? "",
          lbl?.[0] ?? "",
          lbl?.[1] ?? "",
          rev?.note ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });

    if (sort === "path") {
      return list;
    }
    return [...list].sort((a, b) => {
      const ma = metas[a.path];
      const mb = metas[b.path];
      if (sort === "fbDesc") {
        const diff = (mb?.fallbackCount ?? -1) - (ma?.fallbackCount ?? -1);
        return diff !== 0 ? diff : compareNaturalPaths(a.path, b.path);
      }
      if (sort === "roundsDesc") {
        const diff = (mb?.rounds ?? -1) - (ma?.rounds ?? -1);
        return diff !== 0 ? diff : compareNaturalPaths(a.path, b.path);
      }
      return b.mtimeMs - a.mtimeMs;
    });
  });

  createEffect(() => {
    props.onFilteredPathsChange?.(filteredItems().map((item) => item.path));
  });

  const visibleRange = createMemo(() => {
    const total = filteredItems().length;
    const start = Math.max(0, Math.floor(scrollTop() / ROW_HEIGHT) - OVERSCAN);
    const visibleCount = Math.ceil(viewportHeight() / ROW_HEIGHT) + OVERSCAN * 2;
    const end = Math.min(total, start + visibleCount);
    return { start, end, total };
  });

  const visibleRows = createMemo(() => {
    const { start, end } = visibleRange();
    return filteredItems()
      .slice(start, end)
      .map((item, offset) => ({
        item,
        flatIndex: start + offset,
      }));
  });

  // 懒请求可见区域内尚未拉取的伴生 plan_trace 元数据
  createEffect(() => {
    const rows = visibleRows();
    const metas = props.metas;
    const missing = rows
      .map((r) => r.item)
      .filter((item) => item.hasSidecarTrace && metas[item.path] === undefined)
      .map((item) => item.path);

    if (metaTimer !== null) {
      clearTimeout(metaTimer);
      metaTimer = null;
    }
    if (missing.length === 0) return;
    metaTimer = setTimeout(() => {
      props.onRequestMeta(missing);
    }, 100);
  });

  // 当激活对局发生变化时，把它滚动进视野
  createEffect(() => {
    const active = props.activePath;
    if (!active || !scrollEl) return;
    const idx = filteredItems().findIndex((it) => it.path === active);
    if (idx < 0) return;
    const top = idx * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (top < scrollEl.scrollTop) {
      scrollEl.scrollTop = top;
    } else if (bottom > scrollEl.scrollTop + scrollEl.clientHeight) {
      scrollEl.scrollTop = bottom - scrollEl.clientHeight;
    }
  });

  onMount(() => {
    if (!scrollEl) return;
    setViewportHeight(scrollEl.clientHeight || 360);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setViewportHeight(entry.contentRect.height || 360);
      }
    });
    ro.observe(scrollEl);
    onCleanup(() => ro.disconnect());
  });

  onCleanup(() => {
    if (metaTimer !== null) clearTimeout(metaTimer);
  });

  const readCount = createMemo(() => {
    const ann = props.annotations;
    let count = 0;
    for (const item of props.items) {
      if (ann[item.path]?.read) count++;
    }
    return count;
  });

  return (
    <div class="wb-queue">
      <div class="wb-queue-header">
        <span class="wb-queue-stats">
          {props.scanning
            ? "扫描对局中…"
            : `${filteredItems().length} / ${props.items.length} 局 · 已读 ${readCount()}`}
          <Show when={props.truncated}>
            <span class="wb-queue-truncated" title="结果已达上限，请进入更深子目录">
              (已截断)
            </span>
          </Show>
        </span>
        <select
          class="wb-select wb-queue-sort"
          value={sortMode()}
          onChange={(e) => setSortMode(e.currentTarget.value as QueueSortMode)}
          title="排序方式"
        >
          <option value="path">路径顺序</option>
          <option value="fbDesc">Fallback 最多</option>
          <option value="roundsDesc">回合最多</option>
          <option value="mtimeDesc">最新修改</option>
        </select>
      </div>

      <div class="wb-queue-chips">
        <For each={FILTER_CHIPS}>
          {(chip) => (
            <button
              type="button"
              class="wb-chip"
              classList={{ "wb-chip--on": filterMode() === chip.id }}
              onClick={() => setFilterMode(chip.id)}
            >
              {chip.label}
            </button>
          )}
        </For>
      </div>

      <div class="wb-queue-search-row">
        <input
          class="wb-input wb-queue-search"
          type="search"
          placeholder="过滤路径 / seed / planId / 标签 / 备注…"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
      </div>

      <div
        class="wb-queue-viewport"
        ref={(el) => (scrollEl = el)}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      >
        <Show
          when={!props.scanning || props.items.length > 0}
          fallback={<div class="wb-queue-empty">正在扫描目录中的对局日志…</div>}
        >
          <Show
            when={filteredItems().length > 0}
            fallback={
              <div class="wb-queue-empty">
                {props.items.length === 0
                  ? "此目录下没有有效对局日志"
                  : "没有符合过滤条件的对局"}
              </div>
            }
          >
            <div
              class="wb-queue-spacer"
              style={{ height: `${filteredItems().length * ROW_HEIGHT}px` }}
            >
              <For each={visibleRows()}>
                {(row) => {
                  const item = () => row.item;
                  const meta = () => props.metas[item().path];
                  const rev = () => props.annotations[item().path];
                  const steps = () => props.cachedSteps[item().path];
                  const labels = () => props.cachedLabels[item().path];
                  const isActive = () => props.activePath === item().path;

                  return (
                    <div
                      class="wb-queue-item"
                      classList={{
                        "wb-queue-item--active": isActive(),
                        "wb-queue-item--read": Boolean(rev()?.read),
                      }}
                      style={{
                        top: `${row.flatIndex * ROW_HEIGHT}px`,
                        height: `${ROW_HEIGHT}px`,
                      }}
                      title={item().path}
                      onClick={() => props.onSelectPath(item().path)}
                    >
                      <div class="wb-queue-row1">
                        <span
                          class={`wb-result-dot wb-result-dot--${meta()?.result ?? "unknown"}`}
                          title={resultBadgeText(meta()) || "未读取胜负"}
                        />
                        <span class="wb-queue-title">
                          {formatCompactDisplayPath(item().path, props.scopeDir)}
                        </span>
                        <Show when={rev()?.tag}>
                          {(t) => (
                            <span class={`wb-tag-pill wb-tag-pill--${t()}`}>
                              {tagText(t())}
                            </span>
                          )}
                        </Show>
                        <Show when={rev()?.read}>
                          <span class="wb-read-check" title="已读">
                            ✓
                          </span>
                        </Show>
                        <button
                          type="button"
                          class="wb-star-btn"
                          classList={{ "wb-star-btn--on": Boolean(rev()?.starred) }}
                          title="星标 (B)"
                          onClick={(e) => props.onToggleStar(item().path, e)}
                        >
                          {rev()?.starred ? "★" : "☆"}
                        </button>
                      </div>

                      <div class="wb-queue-row2">
                        <Show when={meta()?.result}>
                          <span
                            class={`wb-mini-res wb-mini-res--${meta()?.result ?? "unknown"}`}
                          >
                            {resultBadgeText(meta())}
                          </span>
                        </Show>
                        <Show when={meta()?.rounds !== undefined}>
                          <span>R{meta()?.rounds}</span>
                        </Show>
                        <Show when={meta()?.seed !== undefined}>
                          <span>seed:{meta()?.seed}</span>
                        </Show>
                        <Show when={meta()?.coverage !== undefined}>
                          <span>
                            cov:{Math.round((meta()?.coverage ?? 0) * 100)}%
                          </span>
                        </Show>
                        <Show when={meta()?.fallbackCount !== undefined}>
                          <span
                            classList={{
                              "wb-fb-warn": (meta()?.fallbackCount ?? 0) > 0,
                            }}
                          >
                            FB:{meta()?.fallbackCount}
                          </span>
                        </Show>
                        <Show when={steps() !== undefined}>
                          <span>{steps()}步</span>
                        </Show>
                        <Show when={labels()?.[0] || labels()?.[1]}>
                          <span class="wb-queue-labels">
                            {labels()?.[0] ?? "?"} vs {labels()?.[1] ?? "?"}
                          </span>
                        </Show>
                        <Show when={!meta() && steps() === undefined}>
                          <span>{formatSize(item().size)}</span>
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>
      </div>
    </div>
  );
}
