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
  on,
} from "solid-js";
import {
  shortenHashSegment,
  type TreeDirEntry,
  type TreeListingResponse,
} from "./replayLibraryCore";

export interface ReplayFolderTreeProps {
  rootId: string;
  currentDir: string;
  showIgnored: boolean;
  pinnedDirs: readonly string[];
  refreshToken: number;
  loadChildren: (dir: string) => Promise<TreeListingResponse>;
  onSelectDir: (dir: string) => void;
  onTogglePinDir: (dir: string) => void;
  onToggleShowIgnored: () => void;
  onRefresh: () => void;
}

function formatShortFolderName(compactedName: string): string {
  return compactedName
    .split("/")
    .map((seg) => shortenHashSegment(seg))
    .join("/");
}

function formatRelTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function ReplayFolderTree(props: ReplayFolderTreeProps) {
  const [filter, setFilter] = createSignal("");
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({});
  const [childrenByDir, setChildrenByDir] = createSignal<
    Record<string, TreeDirEntry[]>
  >({});
  const [loadingByDir, setLoadingByDir] = createSignal<Record<string, boolean>>(
    {},
  );
  const [errorByDir, setErrorByDir] = createSignal<Record<string, string>>({});

  let requestEpoch = 0;

  const fetchDir = async (dir: string, epoch = requestEpoch) => {
    setLoadingByDir((prev) => ({ ...prev, [dir]: true }));
    setErrorByDir((prev) => {
      if (!(dir in prev)) return prev;
      const next = { ...prev };
      delete next[dir];
      return next;
    });
    try {
      const res = await props.loadChildren(dir);
      if (epoch !== requestEpoch) return;
      setChildrenByDir((prev) => ({ ...prev, [dir]: res.entries }));
    } catch (error) {
      if (epoch !== requestEpoch) return;
      setErrorByDir((prev) => ({
        ...prev,
        [dir]: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      if (epoch === requestEpoch) {
        setLoadingByDir((prev) => ({ ...prev, [dir]: false }));
      }
    }
  };

  createEffect(
    on(
      () => [props.rootId, props.showIgnored, props.refreshToken] as const,
      () => {
        const epoch = ++requestEpoch;
        setChildrenByDir({});
        setExpanded({});
        void fetchDir("", epoch);
      },
    ),
  );

  const toggleExpand = (entry: TreeDirEntry, e: MouseEvent) => {
    e.stopPropagation();
    const nextOpen = !expanded()[entry.path];
    setExpanded((prev) => ({ ...prev, [entry.path]: nextOpen }));
    if (nextOpen && childrenByDir()[entry.path] === undefined) {
      void fetchDir(entry.path);
    }
  };

  const rootEntries = createMemo(() => {
    const all = childrenByDir()[""] ?? [];
    const q = filter().trim().toLowerCase();
    if (q === "") return all;
    return all.filter(
      (entry) =>
        entry.name.toLowerCase().includes(q) ||
        entry.path.toLowerCase().includes(q),
    );
  });

  const pinnedSet = createMemo(() => new Set(props.pinnedDirs));

  const renderBranch = (entry: TreeDirEntry, depth: number) => {
    const isExpanded = () => Boolean(expanded()[entry.path]);
    const isSelected = () => props.currentDir === entry.path;
    const isPinned = () => pinnedSet().has(entry.path);
    const subEntries = () => childrenByDir()[entry.path] ?? [];
    const isLoading = () => Boolean(loadingByDir()[entry.path]);

    return (
      <div class="wb-tree-node">
        <div
          class="wb-tree-row"
          classList={{
            "wb-tree-row--active": isSelected(),
            "wb-tree-row--ignored": entry.ignored,
          }}
          style={{ "padding-left": `${6 + depth * 12}px` }}
          title={entry.path}
          onClick={() => props.onSelectDir(entry.path)}
        >
          <button
            type="button"
            class="wb-tree-chevron"
            classList={{ "wb-tree-chevron--empty": !entry.hasChildren }}
            disabled={!entry.hasChildren}
            onClick={(e) => toggleExpand(entry, e)}
            aria-label={isExpanded() ? "收起子目录" : "展开子目录"}
          >
            {entry.hasChildren ? (isExpanded() ? "▾" : "▸") : "·"}
          </button>
          <span class="wb-tree-icon">
            {entry.hasDirectReplay ? "🎮" : isExpanded() ? "📂" : "📁"}
          </span>
          <span class="wb-tree-label">{formatShortFolderName(entry.name)}</span>
          <Show when={depth === 0 && entry.mtimeMs > 0}>
            <span class="wb-tree-date">{formatRelTime(entry.mtimeMs)}</span>
          </Show>
          <Show when={depth === 0}>
            <button
              type="button"
              class="wb-tree-pin"
              classList={{ "wb-tree-pin--on": isPinned() }}
              title={isPinned() ? "取消置顶" : "置顶实验目录"}
              onClick={(e) => {
                e.stopPropagation();
                props.onTogglePinDir(entry.path);
              }}
            >
              📌
            </button>
          </Show>
        </div>
        <Show when={isExpanded()}>
          <Show when={isLoading()}>
            <div
              class="wb-tree-loading"
              style={{ "padding-left": `${24 + depth * 12}px` }}
            >
              加载中…
            </div>
          </Show>
          <For each={subEntries()}>{(child) => renderBranch(child, depth + 1)}</For>
        </Show>
      </div>
    );
  };

  return (
    <div class="wb-tree">
      <div class="wb-tree-toolbar">
        <input
          class="wb-input wb-tree-search"
          type="search"
          placeholder="定位实验目录 (如 crn32 / leihe)…"
          value={filter()}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <button
          type="button"
          class="wb-icon-btn"
          classList={{ "wb-icon-btn--on": props.showIgnored }}
          title="显示/隐藏产物辅助目录 (_viewer / .gi-agent / manifests)"
          onClick={() => props.onToggleShowIgnored()}
        >
          👁
        </button>
        <button
          type="button"
          class="wb-icon-btn"
          title="刷新目录列表"
          onClick={() => props.onRefresh()}
        >
          ↻
        </button>
      </div>

      <div class="wb-tree-scroll">
        <div
          class="wb-tree-row wb-tree-row--root"
          classList={{ "wb-tree-row--active": props.currentDir === "" }}
          onClick={() => props.onSelectDir("")}
        >
          <span class="wb-tree-icon">🗂</span>
          <span class="wb-tree-label">全部根目录</span>
        </div>

        <Show when={props.pinnedDirs.length > 0 && filter().trim() === ""}>
          <div class="wb-tree-section-label">📌 已置顶</div>
          <For each={props.pinnedDirs}>
            {(dirPath) => (
              <div
                class="wb-tree-row"
                classList={{ "wb-tree-row--active": props.currentDir === dirPath }}
                title={dirPath}
                onClick={() => props.onSelectDir(dirPath)}
              >
                <span class="wb-tree-icon">⭐</span>
                <span class="wb-tree-label">{formatShortFolderName(dirPath)}</span>
                <button
                  type="button"
                  class="wb-tree-pin wb-tree-pin--on"
                  title="取消置顶"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onTogglePinDir(dirPath);
                  }}
                >
                  ✕
                </button>
              </div>
            )}
          </For>
        </Show>

        <Show when={loadingByDir()[""]}>
          <div class="wb-tree-loading">正在读取目录…</div>
        </Show>
        <Show when={errorByDir()[""]}>
          {(err) => <div class="wb-tree-error">{err()}</div>}
        </Show>

        <For each={rootEntries()}>{(entry) => renderBranch(entry, 0)}</For>
      </div>
    </div>
  );
}
