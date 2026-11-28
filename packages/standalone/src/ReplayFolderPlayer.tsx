// Copyright (C) 2024-2025 Guyutongxue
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
 * 文件夹回放：一次导入整个文件夹（可含多层子目录）的日志，逐份播放。
 *
 * 与「导入单个日志」共用同一套回放外壳 —— `ReplayFrameBuilder` 出帧 +
 * `ReplayNav` 导航 + `StandaloneChessboard` 渲染，因此两边的时间轴、关键边界
 * 步进、快捷键、跳转列表、观战模式、决策记号、玩家标签完全一致。
 *
 * 两点与旧实现的区别值得记一笔：
 * 1. 棋盘**不再随每一步重挂载**（旧代码是 `<Show when={currentState()} keyed>`）。
 *    重挂载会重跑「挂载 → 异步补测尺寸 → 重排」，而手牌/牌库的牌都带
 *    `transition: transform 150ms`，于是每步都会出现「全体卡牌一起向右滑」。
 * 2. 每份日志自带自己的双方决策树标签（导出时写在顶层 `labels`），切文件时按
 *    文件显示，不会再被上一份日志（或全局标签）覆盖。
 */

import type { GameStateLogEntry } from "@gi-tcg/core";
import { StandaloneChessboard } from "@gi-tcg/web-ui-core";
import "@gi-tcg/web-ui-core/style.css";
import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";
import { LOCAL_ASSETS_MANAGER } from "./localAssetsManager";
import { playerLabel } from "./playerLabels";
import { ReplayFileList } from "./ReplayFileList";
import { ReplayNav } from "./ReplayNav";
import {
  ReplayFrameBuilder,
  SPECTATOR_OPP,
  type ReplayFile,
} from "./replayFrames";

export type { ReplayFile };

export interface ReplayFolderPlayerProps {
  files: readonly ReplayFile[];
  /**
   * 当前看的是第几份。**由 App 持有**：日志是懒加载的，谁在加载由 App 统一负责
   * （见 `loadReplayFile`），所以这里不能自己再存一份下标，否则选中项不会触发加载。
   */
  activeFileIndex?: number;
  onSelectFile?: (index: number) => void;
  /**
   * 文件列表的「代」（每次重新导入/追加 +1）。
   *
   * 不能直接监听 `props.files`：懒加载每读完一份就会写回一个新数组，
   * 若把「数组变了」当成「换了文件夹」，预读期间会自动展开列表并打断操作。
   */
  filesVersion?: number;
  /** 换一个文件夹（可能换到别的子目录树），由 App 重新走一次文件夹导入。 */
  onPickFolder?: () => void;
}

const DEFAULT_STEP_MS = 800;
const MIN_STEP_MS = 100;
const MAX_STEP_MS = 5000;
const STEP_MS_DELTA = 200;

export function ReplayFolderPlayer(props: ReplayFolderPlayerProps) {
  const [stepIndex, setStepIndex] = createSignal(0);
  const [viewingWho, setViewingWho] = createSignal<0 | 1>(1);
  const [spectating, setSpectating] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);
  const [stepDelayMs, setStepDelayMs] = createSignal(DEFAULT_STEP_MS);
  // 多份日志时默认展开列表：窄侧栏里一个「☰ 日志列表」按钮太容易找不到。
  // 只取初始值（后续换文件夹由下面的 `on(props.filesVersion)` 重置），故 untrack。
  const [showFileList, setShowFileList] = createSignal(
    untrack(() => props.files.length > 1),
  );

  const fileIndex = () => props.activeFileIndex ?? 0;
  const goFile = (index: number) => {
    if (props.files.length === 0) {
      return;
    }
    const next = Math.max(0, Math.min(index, props.files.length - 1));
    if (next !== fileIndex()) {
      props.onSelectFile?.(next);
    }
  };

  /**
   * 每个视角一个帧构建器：切视角 / 切观战 / 换文件都会触发整批重建
   * （构建器按 who + 观战缓存，见 `ReplayFrameBuilder`）。
   */
  const builders: readonly ReplayFrameBuilder[] = [
    new ReplayFrameBuilder(),
    new ReplayFrameBuilder(),
  ];

  const file = (): ReplayFile | undefined => props.files[fileIndex()];
  const logs = (): readonly GameStateLogEntry[] => file()?.logs ?? [];
  const totalSteps = () => logs().length;
  const lastStep = () => Math.max(totalSteps() - 1, 0);
  const isLastFile = () => fileIndex() >= props.files.length - 1;

  const frame = createMemo(() => {
    const list = logs();
    if (list.length === 0) {
      return null;
    }
    const frames = builders[viewingWho()].framesFor(
      list,
      viewingWho(),
      spectating(),
    );
    return frames[Math.min(stepIndex(), frames.length - 1)] ?? null;
  });

  /** 该份日志自带的标签优先；日志没带才回落到全局（URL 参数 / 手填 / 单日志导入）。 */
  const labelOf = (who: 0 | 1): string | undefined =>
    file()?.labels?.[who] ?? playerLabel(who);
  const hasOwnLabels = (): boolean => {
    const own = file()?.labels;
    return own !== undefined && (own[0] !== undefined || own[1] !== undefined);
  };

  const seek = (index: number) =>
    setStepIndex(Math.max(0, Math.min(index, lastStep())));

  // 换了一份日志 → 回到它的第 1 步
  createEffect(
    on(
      () => fileIndex(),
      () => setStepIndex(0),
      { defer: true },
    ),
  );

  let timer: ReturnType<typeof setInterval> | null = null;
  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  const restartTimer = () => {
    stopTimer();
    timer = setInterval(tick, stepDelayMs());
  };
  const tick = () => {
    if (stepIndex() < lastStep()) {
      setStepIndex(stepIndex() + 1);
      return;
    }
    if (!isLastFile()) {
      // 一份播完自动接下一份（旧实现同样如此，这里保留）
      goFile(fileIndex() + 1);
      return;
    }
    stopTimer();
    setPlaying(false);
  };

  const togglePlay = () => {
    if (playing()) {
      stopTimer();
      setPlaying(false);
      return;
    }
    if (isLastFile() && stepIndex() >= lastStep()) {
      // 全部播完后再点播放：从头来
      goFile(0);
      setStepIndex(0);
    }
    setPlaying(true);
    restartTimer();
  };

  const adjustSpeed = (delta: number) => {
    setStepDelayMs((value) =>
      Math.max(MIN_STEP_MS, Math.min(MAX_STEP_MS, value + delta)),
    );
    if (playing()) {
      restartTimer();
    }
  };

  // 重新导入了日志（`filesVersion` 变化）→ 停播、收起/展开列表。
  // 注意监听的是「代」而不是数组本身：懒加载写回也会换数组。
  createEffect(
    on(
      () => props.filesVersion,
      () => {
        stopTimer();
        setPlaying(false);
        setSpectating(false);
        setShowFileList(untrack(() => props.files.length) > 1);
      },
      { defer: true },
    ),
  );

  onMount(() => {
    // Alt+←/→ 切换文件。普通方向键留给 ReplayNav（它遇到 altKey 会直接放行）。
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }
      if (event.key === "ArrowLeft") {
        goFile(fileIndex() - 1);
      } else if (event.key === "ArrowRight") {
        goFile(fileIndex() + 1);
      } else {
        return;
      }
      event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });
  onCleanup(() => stopTimer());

  return (
    <div class="standalone-board-shell">
      <div class="title-row">
        <span class="title">
          {spectating()
            ? "双方棋盘（观战中 · 文件夹回放）"
            : `${viewingWho() ? "后" : "先"}手方棋盘（文件夹回放）`}
        </span>
        <Show when={hasOwnLabels()}>
          <span
            class="replay-label-chip"
            title="这份日志自带的双方决策树标签，显示在棋盘玩家名那一格"
          >
            🏷 {labelOf(0) ?? "?"} vs {labelOf(1) ?? "?"}
          </span>
        </Show>
        <span class="replay-file-now" title={file()?.path ?? ""}>
          {file()?.path ?? "(无文件)"}
        </span>
        <button
          type="button"
          class="replay-filelist-toggle"
          classList={{ "replay-nav-toggle--on": showFileList() }}
          onClick={() => setShowFileList((open) => !open)}
          title="按子目录列出这一批日志；也可用 Alt+←/→ 切换文件"
        >
          ☰ 日志列表（{props.files.length}）
        </button>
      </div>

      <ReplayNav logs={logs()} index={stepIndex()} onSeek={seek}>
        <button
          type="button"
          disabled={fileIndex() <= 0}
          onClick={() => goFile(fileIndex() - 1)}
          title="上一份日志（Alt+←）"
        >
          ⏮ 上一文件
        </button>
        <button
          type="button"
          disabled={isLastFile()}
          onClick={() => goFile(fileIndex() + 1)}
          title="下一份日志（Alt+→）"
        >
          下一文件 ⏭
        </button>
        <span class="replay-file-count">
          文件 {fileIndex() + 1} / {props.files.length}
        </span>
        <button
          type="button"
          classList={{ "replay-nav-toggle--on": playing() }}
          onClick={togglePlay}
          title="自动播放 / 暂停（播完自动切下一份）"
        >
          {playing() ? "⏸ 暂停" : "▶ 播放"}
        </button>
        <button
          type="button"
          onClick={() => adjustSpeed(-STEP_MS_DELTA)}
          disabled={stepDelayMs() >= MAX_STEP_MS}
          title="放慢自动播放"
        >
          🐢
        </button>
        <span class="replay-speed-label">{stepDelayMs()}ms</span>
        <button
          type="button"
          onClick={() => adjustSpeed(STEP_MS_DELTA)}
          disabled={stepDelayMs() <= MIN_STEP_MS}
          title="加快自动播放"
        >
          🐇
        </button>
        <button
          type="button"
          classList={{ "replay-nav-toggle--on": spectating() }}
          onClick={() => setSpectating((value) => !value)}
          title="观战模式：单块棋盘同时显示双方手牌与骰子"
        >
          👁 观战模式
        </button>
        <button
          type="button"
          onClick={() => setViewingWho((who) => (1 - who) as 0 | 1)}
          title={
            spectating()
              ? "切换棋盘朝向：把先手 / 后手换到下方（观战时双方信息都在同一块棋盘上）"
              : "切换查看先手 / 后手方的棋盘"
          }
        >
          👁 切换玩家
        </button>
      </ReplayNav>

      <Show when={showFileList()}>
        <ReplayFileList
          files={props.files}
          index={fileIndex()}
          onSelect={goFile}
          onClose={() => setShowFileList(false)}
          actions={
            <Show when={props.onPickFolder}>
              <button
                type="button"
                onClick={() => props.onPickFolder?.()}
                title="换一个文件夹（可以换到别的子目录树）"
              >
                📂 换文件夹
              </button>
            </Show>
          }
        />
      </Show>

      <Show when={frame()}>
        {(current) => (
          <StandaloneChessboard
            class="grayscale"
            who={viewingWho()}
            state={current().state}
            previousState={current().previousState}
            mutations={current().mutations}
            history={current().history}
            spectatorMode={spectating()}
            opp={spectating() ? SPECTATOR_OPP : null}
            myPlayerInfo={{ name: labelOf(viewingWho()) }}
            oppPlayerInfo={{
              name: labelOf(viewingWho() === 0 ? 1 : 0),
            }}
            assetsManager={LOCAL_ASSETS_MANAGER}
          />
        )}
      </Show>

      {/* 懒加载：选好文件夹后只建立列表，点到哪份才读哪份 */}
      <Show when={frame() === null}>
        <div class="replay-loading">
          {file()?.error
            ? `日志读取失败：${file()?.error}`
            : `正在读取 ${file()?.path ?? ""} …`}
        </div>
      </Show>

      <Show when={!playing() && isLastFile() && stepIndex() >= lastStep()}>
        <div class="replay-folder-end">
          🎉 这一批日志已播放完毕！
          <button
            onClick={() => {
              goFile(0);
              setStepIndex(0);
            }}
          >
            从头开始
          </button>
        </div>
      </Show>
    </div>
  );
}
