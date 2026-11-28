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
 * 对局日志的查看导航条：时间轴滑杆 + 关键边界步进 + 键盘快捷键 + 跳转列表。
 *
 * 由 `StandaloneParent` 与 `StandaloneParentWithMCP` 的历史查看界面共用，
 * 时间轴本身来自 `./replayTimeline`。
 */

import type { GameStateLogEntry } from "@gi-tcg/core";
import {
  For,
  Show,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import {
  buildReplayTimeline,
  clampIndex,
  countActions,
  describeEntry,
  seekCheckpoint,
  seekEnd,
  seekRound,
  seekStart,
} from "./replayTimeline";
import { ReplayJumpList } from "./ReplayJumpList";
import {
  formatDecisionMark,
  type AiDecisionMark,
  type StandaloneLogEntry,
} from "./replayDecisions";

export interface ReplayNavProps {
  logs: readonly GameStateLogEntry[];
  /** 当前查看的日志下标 */
  index: number;
  onSeek: (index: number) => void;
  /** 追加在步进按钮之后的自定义控件（切换玩家、返回游戏等） */
  children?: JSX.Element;
}

export function ReplayNav(props: ReplayNavProps) {
  const [showJumpList, setShowJumpList] = createSignal(false);
  const timeline = createMemo(() => buildReplayTimeline(props.logs));
  const total = () => props.logs.length;
  const lastIndex = () => Math.max(total() - 1, 0);
  const percent = (index: number) =>
    total() <= 1 ? 0 : (index / (total() - 1)) * 100;

  /** 当前步所属的 AI 决策记号（AI 对局日志才有）。 */
  const decisionAt = (index: number): AiDecisionMark | undefined =>
    (props.logs[index] as StandaloneLogEntry | undefined)?.decision;
  const currentDecision = createMemo(() => decisionAt(props.index));

  const actionCount = createMemo(() => countActions(timeline(), props.index));
  const checkpointTarget = (direction: -1 | 1) =>
    seekCheckpoint(timeline(), props.index, direction);
  const roundTarget = (direction: -1 | 1) =>
    seekRound(timeline(), props.index, direction);

  const seek = (next: number) => {
    const clamped = clampIndex(timeline(), next);
    if (clamped !== props.index) {
      props.onSeek(clamped);
    }
  };

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        // 让滑杆等控件自己处理方向键
        return;
      }
      if (document.querySelector("dialog[open]") !== null) {
        // 细节日志 / 组牌器弹窗打开时不抢按键
        return;
      }
      let next: number;
      switch (event.key) {
        case "ArrowLeft":
          next = event.shiftKey ? checkpointTarget(-1) : props.index - 1;
          break;
        case "ArrowRight":
          next = event.shiftKey ? checkpointTarget(1) : props.index + 1;
          break;
        case "PageUp":
          next = roundTarget(-1);
          break;
        case "PageDown":
          next = roundTarget(1);
          break;
        case "Home":
          next = seekStart(timeline());
          break;
        case "End":
          next = seekEnd(timeline());
          break;
        default:
          return;
      }
      event.preventDefault();
      seek(next);
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  return (
    <div class="replay-nav">
      <div class="replay-nav-info">
        <span class="replay-nav-step">
          {describeEntry(props.logs[props.index])}
        </span>
        <span class="replay-nav-progress">
          行动 {actionCount().done} / {actionCount().total}
          {" · "}
          步 {props.index + 1} / {Math.max(total(), 1)}
        </span>
      </div>
      <Show when={currentDecision()}>
        {(decision) => (
          <div
            class="replay-nav-decision"
            bool:data-first={decision().who === 0}
            title={`这一步由${decision().who === 0 ? "先手" : "后手"} AI 决定：${decision().label}${
              decision().index === null ? "" : `（候选编号 #${decision().index}）`
            }`}
          >
            🤖 {formatDecisionMark(decision())}
          </div>
        )}
      </Show>
      <div class="replay-nav-track">
        <input
          class="replay-nav-range"
          type="range"
          min={0}
          max={lastIndex()}
          step={1}
          value={props.index}
          disabled={total() <= 1}
          aria-label="对局进度"
          onInput={(event) => seek(Number(event.currentTarget.value))}
        />
        <div class="replay-nav-ticks" aria-hidden="true">
          <For each={timeline().markers}>
            {(marker) => (
              <span
                class={`replay-nav-tick replay-nav-tick--${marker.kind}`}
                style={{ left: `${percent(marker.index)}%` }}
                title={`${marker.label}（第 ${marker.index + 1} 步）`}
              />
            )}
          </For>
        </div>
      </div>
      <div class="replay-nav-buttons">
        <button
          type="button"
          disabled={props.index <= 0}
          onClick={() => seek(seekStart(timeline()))}
          title="回到开局（Home）"
        >
          ⏮ 开局
        </button>
        <button
          type="button"
          disabled={checkpointTarget(-1) === props.index}
          onClick={() => seek(checkpointTarget(-1))}
          title="上一个关键边界：回合 / 阶段 / 行动（Shift+←）"
        >
          ⏪ 上一行动
        </button>
        <button
          type="button"
          disabled={props.index <= 0}
          onClick={() => seek(props.index - 1)}
          title="后退一步（←）"
        >
          ◀ 后退
        </button>
        <button
          type="button"
          disabled={props.index >= lastIndex()}
          onClick={() => seek(props.index + 1)}
          title="前进一步（→）"
        >
          前进 ▶
        </button>
        <button
          type="button"
          disabled={checkpointTarget(1) === props.index}
          onClick={() => seek(checkpointTarget(1))}
          title="下一个关键边界：回合 / 阶段 / 行动（Shift+→）"
        >
          下一行动 ⏩
        </button>
        <button
          type="button"
          disabled={roundTarget(1) === props.index}
          onClick={() => seek(roundTarget(1))}
          title="跳到下一回合（PageDown）"
        >
          下一回合 ⏭
        </button>
        <button
          type="button"
          classList={{ "replay-nav-toggle--on": showJumpList() }}
          onClick={() => setShowJumpList((open) => !open)}
          title="按回合 / 行动列出全部关键边界，点击跳转"
        >
          ☰ 跳转列表
        </button>
        {props.children}
      </div>
      <Show when={showJumpList()}>
        <ReplayJumpList
          timeline={timeline()}
          index={props.index}
          onSeek={props.onSeek}
          decisionAt={decisionAt}
        />
      </Show>
    </div>
  );
}
