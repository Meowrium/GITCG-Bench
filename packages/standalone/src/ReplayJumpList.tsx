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
 * 对局日志的跳转列表：按回合分组列出所有关键边界，点一下直接跳过去。
 * 滑杆适合「附近微调」，列表适合「定位到某一回合的某次行动」。
 */

import { For, Show, createEffect, createMemo } from "solid-js";
import {
  shortLabel,
  type ReplayMarker,
  type ReplayTimeline,
} from "./replayTimeline";
import { formatDecisionMark, type AiDecisionMark } from "./replayDecisions";

export interface ReplayJumpListProps {
  timeline: ReplayTimeline;
  index: number;
  onSeek: (index: number) => void;
  /** 取某个日志下标上的 AI 决策记号（AI 对局日志才有） */
  decisionAt?: (index: number) => AiDecisionMark | undefined;
}

interface RoundGroup {
  round: number;
  title: string;
  /** 该分组的锚点（round 边界，没有则取组内第一个边界） */
  anchor: number;
  markers: ReplayMarker[];
}

export function ReplayJumpList(props: ReplayJumpListProps) {
  let listRef: HTMLDivElement | undefined;
  const rowRefs = new Map<number, HTMLElement>();

  const groups = createMemo<RoundGroup[]>(() => {
    const result: RoundGroup[] = [];
    for (const marker of props.timeline.markers) {
      const last = result[result.length - 1];
      if (last !== undefined && last.round === marker.round) {
        last.markers.push(marker);
        if (marker.kind === "round") {
          last.anchor = marker.index;
        }
      } else {
        result.push({
          round: marker.round,
          title: marker.round > 0 ? `第 ${marker.round} 回合` : "开局",
          anchor: marker.index,
          markers: [marker],
        });
      }
    }
    return result;
  });

  /** 当前所在边界：最后一个 index 不超过当前步的边界 */
  const activeIndex = createMemo(() => {
    let active = -1;
    for (const marker of props.timeline.markers) {
      if (marker.index > props.index) {
        break;
      }
      active = marker.index;
    }
    return active;
  });

  createEffect(() => {
    const active = activeIndex();
    const row = rowRefs.get(active);
    if (row === undefined || listRef === undefined || !row.isConnected) {
      return;
    }
    // 手动滚动而不是 scrollIntoView：后者会连带滚动整个页面
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < listRef.scrollTop) {
      listRef.scrollTop = top;
    } else if (bottom > listRef.scrollTop + listRef.clientHeight) {
      listRef.scrollTop = bottom - listRef.clientHeight;
    }
  });

  return (
    <div class="replay-jump-list" ref={(el) => (listRef = el)}>
      <For each={groups()}>
        {(group) => (
          <>
            <button
              type="button"
              class="replay-jump-round"
              classList={{ "replay-jump-active": activeIndex() === group.anchor }}
              onClick={() => props.onSeek(group.anchor)}
            >
              {group.title}
            </button>
            <For each={group.markers.filter((m) => m.kind !== "round")}>
              {(marker) => (
                <button
                  type="button"
                  ref={(el) => {
                    if (el) {
                      rowRefs.set(marker.index, el);
                    } else {
                      rowRefs.delete(marker.index);
                    }
                  }}
                  class={`replay-jump-row replay-jump-row--${marker.kind}`}
                  classList={{ "replay-jump-active": activeIndex() === marker.index }}
                  title={`${marker.label}（第 ${marker.index + 1} 步）`}
                  onClick={() => props.onSeek(marker.index)}
                >
                  <span class="replay-jump-label">{shortLabel(marker)}</span>
                  <Show when={props.decisionAt?.(marker.index)}>
                    {(decision) => (
                      <span
                        class="replay-jump-decision"
                        bool:data-first={decision().who === 0}
                        title={formatDecisionMark(decision())}
                      >
                        {decision().index === null ? "🤖" : `🤖#${decision().index}`}
                      </span>
                    )}
                  </Show>
                  <span class="replay-jump-step">#{marker.index + 1}</span>
                  <Show when={!marker.resumable}>
                    <span class="replay-jump-pending">结算中</span>
                  </Show>
                </button>
              )}
            </For>
          </>
        )}
      </For>
    </div>
  );
}
