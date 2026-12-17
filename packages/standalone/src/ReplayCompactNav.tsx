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

import type { GameStateLogEntry } from "@gi-tcg/core";
import { For, Show, createMemo } from "solid-js";
import {
  formatDecisionMark,
  type AiDecisionMark,
  type StandaloneLogEntry,
} from "./replayDecisions";
import {
  countActions,
  describeEntry,
  seekCheckpoint,
  seekEnd,
  seekRound,
  seekStart,
  type ReplayTimeline,
} from "./replayTimeline";
import type { ReviewTag } from "./replayWorkbenchStore";

export interface ReplayCompactNavProps {
  logs: readonly GameStateLogEntry[];
  timeline: ReplayTimeline;
  stepIndex: number;
  queuePos: number;
  queueTotal: number;
  playing: boolean;
  stepDelayMs: number;
  minStepMs: number;
  maxStepMs: number;
  starred: boolean;
  tag: ReviewTag;
  onSeek: (index: number) => void;
  onPrevGame: () => void;
  onNextGame: () => void;
  onOpenQuickSwitcher: () => void;
  onTogglePlay: () => void;
  onAdjustSpeed: (delta: number) => void;
  onToggleStar: () => void;
  onSetTag: (tag: ReviewTag) => void;
}

export function ReplayCompactNav(props: ReplayCompactNavProps) {
  const total = () => props.logs.length;
  const lastIndex = () => Math.max(total() - 1, 0);
  const percent = (index: number) =>
    total() <= 1 ? 0 : (index / (total() - 1)) * 100;

  const actionCount = createMemo(() =>
    countActions(props.timeline, props.stepIndex),
  );
  const currentDecision = createMemo(
    (): AiDecisionMark | undefined =>
      (props.logs[props.stepIndex] as StandaloneLogEntry | undefined)?.decision,
  );
  const checkpointTarget = (dir: -1 | 1) =>
    seekCheckpoint(props.timeline, props.stepIndex, dir);
  const roundTarget = (dir: -1 | 1) =>
    seekRound(props.timeline, props.stepIndex, dir);

  return (
    <div class="wb-nav">
      <div class="wb-nav-row1">
        <span class="wb-nav-step-desc" title={describeEntry(props.logs[props.stepIndex])}>
          {describeEntry(props.logs[props.stepIndex])}
        </span>
        <span class="wb-nav-action-count">
          行动 {actionCount().done}/{actionCount().total}
        </span>
        <Show when={currentDecision()}>
          {(decision) => (
            <span
              class="wb-nav-decision"
              bool:data-first={decision().who === 0}
              title={formatDecisionMark(decision())}
            >
              🤖 {formatDecisionMark(decision())}
            </span>
          )}
        </Show>

        <div class="wb-nav-slider-wrap">
          <input
            class="wb-nav-range"
            type="range"
            min={0}
            max={lastIndex()}
            step={1}
            value={props.stepIndex}
            disabled={total() <= 1}
            aria-label="对局进度"
            onInput={(e) => props.onSeek(Number(e.currentTarget.value))}
          />
          <div class="wb-nav-ticks" aria-hidden="true">
            <For each={props.timeline.markers}>
              {(marker) => (
                <span
                  class={`wb-nav-tick wb-nav-tick--${marker.kind}`}
                  style={{ left: `${percent(marker.index)}%` }}
                  title={`${marker.label}（第 ${marker.index + 1} 步）`}
                />
              )}
            </For>
          </div>
        </div>

        <span class="wb-nav-step-num">
          {total() > 0 ? `${props.stepIndex + 1}/${total()}` : "0/0"}
        </span>
      </div>

      <div class="wb-nav-row2">
        <div class="wb-nav-group">
          <button
            type="button"
            class="wb-btn"
            disabled={props.queuePos <= 0}
            title="上一局 (K / [)"
            onClick={() => props.onPrevGame()}
          >
            ⏮ 上局
          </button>
          <button
            type="button"
            class="wb-btn wb-btn--counter"
            disabled={props.queueTotal === 0}
            title="快速切换对局 (Ctrl+K 或 /)"
            onClick={() => props.onOpenQuickSwitcher()}
          >
            {props.queueTotal > 0 ? `${props.queuePos + 1} / ${props.queueTotal}` : "0 / 0"}
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={props.queuePos < 0 || props.queuePos >= props.queueTotal - 1}
            title="下一局 (J / ])"
            onClick={() => props.onNextGame()}
          >
            下局 ⏭
          </button>
        </div>

        <div class="wb-nav-sep" />

        <div class="wb-nav-group">
          <button
            type="button"
            class="wb-btn"
            disabled={props.stepIndex <= 0}
            title="回到开局 (Home)"
            onClick={() => props.onSeek(seekStart(props.timeline))}
          >
            ⏮
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={checkpointTarget(-1) === props.stepIndex}
            title="上一关键行动 (Shift+←)"
            onClick={() => props.onSeek(checkpointTarget(-1))}
          >
            ⏪
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={props.stepIndex <= 0}
            title="后退一步 (←)"
            onClick={() => props.onSeek(props.stepIndex - 1)}
          >
            ←
          </button>
          <button
            type="button"
            class="wb-btn"
            classList={{ "wb-btn--active": props.playing }}
            disabled={total() <= 1}
            title="自动播放 / 暂停 (Space)"
            onClick={() => props.onTogglePlay()}
          >
            {props.playing ? "⏸ 暂停" : "▶ 播放"}
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={props.stepIndex >= lastIndex()}
            title="前进一步 (→)"
            onClick={() => props.onSeek(props.stepIndex + 1)}
          >
            →
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={checkpointTarget(1) === props.stepIndex}
            title="下一关键行动 (Shift+→)"
            onClick={() => props.onSeek(checkpointTarget(1))}
          >
            ⏩
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={roundTarget(-1) === props.stepIndex}
            title="上一回合 (PageUp)"
            onClick={() => props.onSeek(roundTarget(-1))}
          >
            ⇞回合
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={roundTarget(1) === props.stepIndex}
            title="下一回合 (PageDown)"
            onClick={() => props.onSeek(roundTarget(1))}
          >
            回合⇟
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={props.stepIndex >= lastIndex()}
            title="跳到终局 (End)"
            onClick={() => props.onSeek(seekEnd(props.timeline))}
          >
            ⏭
          </button>
          <button
            type="button"
            class="wb-btn"
            disabled={props.stepDelayMs >= props.maxStepMs}
            title="放慢自动播放"
            onClick={() => props.onAdjustSpeed(200)}
          >
            🐢
          </button>
          <span class="wb-nav-speed">{props.stepDelayMs}ms</span>
          <button
            type="button"
            class="wb-btn"
            disabled={props.stepDelayMs <= props.minStepMs}
            title="加快自动播放"
            onClick={() => props.onAdjustSpeed(-200)}
          >
            🐇
          </button>
        </div>

        <div class="wb-nav-sep" />

        <div class="wb-nav-group">
          <button
            type="button"
            class="wb-btn"
            classList={{ "wb-btn--star": props.starred }}
            title="星标当前局 (B)"
            onClick={() => props.onToggleStar()}
          >
            {props.starred ? "★" : "☆"}
          </button>
          <button
            type="button"
            class="wb-btn"
            classList={{ "wb-btn--ok": props.tag === "ok" }}
            title="标记为正常 (1)"
            onClick={() => props.onSetTag(props.tag === "ok" ? "" : "ok")}
          >
            1:正常
          </button>
          <button
            type="button"
            class="wb-btn"
            classList={{ "wb-btn--suspect": props.tag === "suspect" }}
            title="标记为疑点 (2)"
            onClick={() =>
              props.onSetTag(props.tag === "suspect" ? "" : "suspect")
            }
          >
            2:疑点
          </button>
          <button
            type="button"
            class="wb-btn"
            classList={{ "wb-btn--bug": props.tag === "bug" }}
            title="标记为 Bug (3)"
            onClick={() => props.onSetTag(props.tag === "bug" ? "" : "bug")}
          >
            3:Bug
          </button>
        </div>
      </div>
    </div>
  );
}
