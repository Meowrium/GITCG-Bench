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

import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import {
  formatCompactDisplayPath,
  type ReplaySidecarMeta,
} from "./replayLibraryCore";
import type { ReplayQueueItem } from "./replayWorkbenchApi";
import type { ReviewAnnotation } from "./replayWorkbenchStore";

export interface ReplayQuickSwitcherProps {
  open: boolean;
  items: readonly ReplayQueueItem[];
  scopeDir: string;
  metas: Record<string, ReplaySidecarMeta>;
  annotations: Record<string, ReviewAnnotation>;
  onSelect: (path: string) => void;
  onClose: () => void;
}

export function ReplayQuickSwitcher(props: ReplayQuickSwitcherProps) {
  const [query, setQuery] = createSignal("");
  const [highlight, setHighlight] = createSignal(0);
  let inputRef: HTMLInputElement | undefined;

  createEffect(() => {
    if (props.open) {
      setQuery("");
      setHighlight(0);
      queueMicrotask(() => inputRef?.focus());
    }
  });

  const matches = createMemo(() => {
    const q = query().trim().toLowerCase();
    const metas = props.metas;
    const ann = props.annotations;
    const out: ReplayQueueItem[] = [];
    for (const item of props.items) {
      if (q !== "") {
        const m = metas[item.path];
        const r = ann[item.path];
        const text = [
          item.path,
          m?.seed !== undefined ? String(m.seed) : "",
          m?.planId ?? "",
          r?.tag ?? "",
          r?.note ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!text.includes(q)) continue;
      }
      out.push(item);
      if (out.length >= 50) break;
    }
    return out;
  });

  const onKeyDown = (e: KeyboardEvent) => {
    const list = matches();
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (list.length > 0) {
        setHighlight((h) => Math.min(h + 1, list.length - 1));
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length > 0) {
        setHighlight((h) => Math.max(h - 1, 0));
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const chosen = list[highlight()];
      if (chosen) {
        props.onSelect(chosen.path);
        props.onClose();
      }
    }
  };

  return (
    <Show when={props.open}>
      <div class="wb-modal-backdrop" onClick={() => props.onClose()}>
        <div
          class="wb-quick-switcher"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={onKeyDown}
        >
          <input
            ref={(el) => (inputRef = el)}
            class="wb-input wb-quick-input"
            type="search"
            placeholder="快速跳转：输入路径关键字 / seed / planId / 备注… (↑↓选择, Enter打开, Esc关闭)"
            value={query()}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setHighlight(0);
            }}
          />
          <div class="wb-quick-list">
            <Show
              when={matches().length > 0}
              fallback={<div class="wb-empty-note">无匹配对局</div>}
            >
              <For each={matches()}>
                {(item, idx) => {
                  const meta = () => props.metas[item.path];
                  const rev = () => props.annotations[item.path];
                  return (
                    <button
                      type="button"
                      class="wb-quick-row"
                      classList={{ "wb-quick-row--active": idx() === highlight() }}
                      onMouseEnter={() => setHighlight(idx())}
                      onClick={() => {
                        props.onSelect(item.path);
                        props.onClose();
                      }}
                    >
                      <span class="wb-quick-path">
                        {formatCompactDisplayPath(item.path, props.scopeDir)}
                      </span>
                      <span class="wb-quick-meta">
                        <Show when={meta()?.result}>
                          <span>{meta()?.result?.toUpperCase()}</span>
                        </Show>
                        <Show when={meta()?.rounds !== undefined}>
                          <span>R{meta()?.rounds}</span>
                        </Show>
                        <Show when={meta()?.seed !== undefined}>
                          <span>seed:{meta()?.seed}</span>
                        </Show>
                        <Show when={rev()?.starred}>
                          <span>★</span>
                        </Show>
                      </span>
                    </button>
                  );
                }}
              </For>
            </Show>
          </div>
        </div>
      </div>
    </Show>
  );
}
