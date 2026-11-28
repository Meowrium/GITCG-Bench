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

import getData from "@gi-tcg/data";
import {
  CancellablePlayerIO,
  DetailLogEntry,
  Game,
  GameState,
  GameStateLogEntry,
  Version,
  serializeGameStateLog,
  setAsyncContext,
} from "@gi-tcg/core";
import type { Mutation } from "@gi-tcg/core";

import { createClient, StandaloneChessboard } from "@gi-tcg/web-ui-core";
import "@gi-tcg/web-ui-core/style.css";
import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import { DetailLogViewer } from "@gi-tcg/detail-log-viewer";
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager";
import mergeErrorCause from "merge-error-cause";
import { ReplayNav } from "./ReplayNav";
import { ReplayFileList } from "./ReplayFileList";
import { LOCAL_ASSETS_MANAGER } from "./localAssetsManager";
import {
  ReplayFrameBuilder,
  SPECTATOR_OPP,
  type ReplayFile,
} from "./replayFrames";
import {
  collectDecisions,
  type StandaloneLogEntry,
} from "./replayDecisions";
import {
  collectPlayerLabels,
  playerLabel,
  promptPlayerLabels,
} from "./playerLabels";

export interface StandaloneParentProps {
  logs?: GameStateLogEntry[];
  /**
   * 已载入的回放日志列表（可能来自不同目录，见 `ReplayFile`）。
   * 有它就会出现「日志列表 / 上一份 / 下一份 / 添加日志」，用于在导入的多份日志间切换。
   */
  files?: readonly ReplayFile[];
  /** 当前看的是 `files` 里的第几份 */
  activeFileIndex?: number;
  onSelectFile?: (index: number) => void;
  /** 追加日志：参数 `true` = 选整个文件夹（含子目录），`false` = 多选文件 */
  onAddLogs?: (directory: boolean) => void;
  deck0: string;
  deck1: string;
  version: Version;
}

/**
 * 观战用的「对方棋盘信息」空壳已提到 `./replayFrames`（`SPECTATOR_OPP`），
 * 单日志回放与文件夹回放共用。
 */
const CHILD_WHO = 0;
const PARENT_WHO = 1;

export function StandaloneParent(props: StandaloneParentProps) {
  const [uiIo, Chessboard] = createClient(1, {
    assetsManager: () => LOCAL_ASSETS_MANAGER,
    onGiveUp: () => {
      game?.giveUp(PARENT_WHO);
    },
  });

  const [popupWindow, setPopupWindow] = createSignal<Window | null>(null);

  const showPopup = async () => {
    if (popupWindow() !== null) {
      return;
    }
    const newWindow = window.open(
      window.location.href,
      "_blank",
      "popup=yes, depended=yes, height=750, width=750",
    );
    setPopupWindow(newWindow);
    // 不知道为什么 onbeforeload 不起作用
    const autoGiveupWhenChildCloseInterval = window.setInterval(() => {
      if (newWindow?.closed && autoGiveupWhenChildCloseInterval !== null) {
        window.clearInterval(autoGiveupWhenChildCloseInterval);
        game?.giveUp(CHILD_WHO);
        setPopupWindow(null);
      }
    }, 1000);
    await new Promise<void>((resolve) => {
      const handler = (e: MessageEvent) => {
        const { data } = e;
        if (typeof data !== "object" || data === null) {
          return;
        }
        if (data.giTcg !== "1.0") {
          return;
        }
        if (!("method" in data)) {
          return;
        }
        if (data.method === "initialized") {
          window?.removeEventListener("message", handler);
          resolve();
        }
      };
      window?.addEventListener("message", handler);
    });
  };

  const childIo: CancellablePlayerIO = {
    notify: (...params) => {
      popupWindow()?.postMessage({
        giTcg: "1.0",
        method: "notify",
        params,
      });
    },
    rpc: async (...params): Promise<any> => {
      const id = Math.random().toString(36).slice(2);
      const result = new Promise((resolve) => {
        const handler = (e: MessageEvent) => {
          const { data } = e;
          if (typeof data !== "object" || data === null) {
            return;
          }
          if (data.giTcg !== "1.0") {
            return;
          }
          if (!("method" in data)) {
            return;
          }
          if (data.method === "rpc" && data.id === id) {
            window?.removeEventListener("message", handler);
            resolve(data.result);
          }
        };
        window?.addEventListener("message", handler);
      });
      popupWindow()?.postMessage({
        giTcg: "1.0",
        method: "rpc",
        params,
        id,
      });
      return result;
    },
    cancelRpc: () => {
      popupWindow()?.postMessage({
        giTcg: "1.0",
        method: "cancelRpc",
      });
    },
  };

  const [stateLog, setStateLog] = createSignal<StandaloneLogEntry[]>([]);
  const [fromImport, setFromImport] = createSignal(false);
  // -1 代表不显示历史
  const [viewingLogIndex, setViewingLogIndex] = createSignal<number>(-1);
  const [viewingWho, setViewingWho] = createSignal<0 | 1>(1);
  const viewingState = (): GameStateLogEntry | undefined => {
    const index = viewingLogIndex();
    return stateLog()[index];
  };
  const enableLog = () => {
    setViewingWho(1);
    setViewingLogIndex(stateLog().length - 1);
  };
  const maxLogIndex = () => {
    return stateLog().length - (fromImport() ? 1 : 2);
  };

  /**
   * 导入回放：日志来自 App 持有的文件列表，切一份就换一份 stateLog。
   * 列表为空（本地对局 / 摆盘器）时不介入。
   */
  const activeFile = (): ReplayFile | undefined =>
    props.files?.[props.activeFileIndex ?? 0];
  const hasFileList = () => (props.files?.length ?? 0) > 0;
  const [showFileList, setShowFileList] = createSignal(false);

  createEffect(
    on(
      () => activeFile(),
      (file) => {
        if (file === undefined) {
          return;
        }
        // 懒加载：条目可能还没读过（`logs === undefined`），此时先清空，
        // 等 App 读完写回新对象，这个 effect 会再跑一次。
        setStateLog(file.logs ?? []);
        setViewingLogIndex((file.logs?.length ?? 0) - 1);
        setFromImport(true);
      },
    ),
  );

  /** 已选了一批日志但当前那份还没读出来（懒加载中）。 */
  const importLoading = () =>
    hasFileList() && stateLog().length === 0 && viewingLogIndex() >= 0;

  /** 该份日志自带的标签优先；没带才回落到全局（URL 参数 / 手填）。 */
  const labelOf = (who: 0 | 1): string | undefined =>
    activeFile()?.labels?.[who] ?? playerLabel(who);
  const hasOwnLabels = (): boolean => {
    const own = activeFile()?.labels;
    return own !== undefined && (own[0] !== undefined || own[1] !== undefined);
  };
  /** 导出时带上当前这份日志的标签（导入→再导出仍然自带身份）。 */
  const labelsForExport = () =>
    hasFileList()
      ? { p0: labelOf(0) ?? null, p1: labelOf(1) ?? null }
      : collectPlayerLabels();

  const exportLog = () => {
    const logs = serializeGameStateLog(stateLog());
    const blob = new Blob(
      [
        JSON.stringify({
          ...logs,
          gv: props.version,
          // 决策记号随日志一起导出（本地模拟自己不会产生 AI 决策，但导入的
          // AI 对局日志里可能有，重导出时保留）
          decisions: collectDecisions(stateLog()),
          // 双方「用的是哪棵决策树」的标签，一并带上（回放自带身份信息）；
          // 列表里的当前日志自带标签时以它为准，保证「导入→再导出」不丢身份
          labels: labelsForExport(),
        }),
      ],
      { type: "application/json" },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gameLog.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  let game: Game | null = null;
  const pause = async (
    state: GameState,
    mutations: unknown,
    canResume: boolean,
  ) => {
    if (game !== null) {
      // 保存增量：查看历史时用来还原「这一步发生了什么」（动画 / 数值变化 /
      // 语义历史面板），导出日志时也会带上（`GameStateLogEntry.mutations`）。
      const stateMutations = Array.isArray(mutations)
        ? (mutations as Mutation[])
        : [];
      setStateLog((logs) => [...logs, { state, canResume, mutations: stateMutations }]);
    }
  };

  /**
   * 每个视角一个帧构建器：换视角或切观战都会整批重建（构建器按 who + 观战
   * 缓存），所以两侧各留一个。
   */
  const frameBuilders: readonly ReplayFrameBuilder[] = [
    new ReplayFrameBuilder(),
    new ReplayFrameBuilder(),
  ];
  const frameFor = (who: 0 | 1) => {
    const frames = frameBuilders[who].framesFor(stateLog(), who, spectating());
    return frames[viewingLogIndex()] ?? null;
  };
  // 观战模式：单块棋盘同时显示双方手牌与骰子（取两方曝光的并集，见 replayFrames）。
  const [spectating, setSpectating] = createSignal(false);

  const onGameError = (e: unknown, from?: Game) => {
    if (!from || from === game) {
      const merged = mergeErrorCause(e);
      console.error(merged);
      alert(
        `游戏出现了内部错误！请点击主窗口下方“导出日志”按钮生成日志文件，并反馈至 GitHub Issue，thanks~\n${merged.message}\n${merged.stack}`,
      );
    }
  };

  const createGame = async (state?: GameState) => {
    if (!state) {
      const deck0 = DEFAULT_ASSETS_MANAGER.decode(props.deck0);
      const deck1 = DEFAULT_ASSETS_MANAGER.decode(props.deck1);
      state = Game.createInitialState({
        decks: [deck0, deck1],
        data: getData(props.version),
        versionBehavior: props.version,
      });
    }
    await setAsyncContext(true);
    const game = new Game(state);
    (window as any).theGame = game;
    game.onPause = pause;
    game.players[0].io = childIo;
    game.players[1].io = uiIo;
    return game;
  };

  const startGame = async () => {
    try {
      await showPopup();
      const initialGame = await createGame();
      game = initialGame;
      initialGame.start().catch((e) => onGameError(e, initialGame));
    } catch (e) {
      onGameError(e);
    }
  };

  const resumeGame = async () => {
    await showPopup();
    const logs = stateLog().slice(0, viewingLogIndex() + 1);
    childIo.cancelRpc?.();
    uiIo.cancelRpc?.();
    game?.terminate();
    const latestState = logs[logs.length - 1];
    const newGame = await createGame(latestState.state);
    game = newGame;
    newGame.start().catch((e) => onGameError(e, newGame));
    setStateLog(logs);
    setViewingLogIndex(-1);
    setFromImport(false);
  };

  const childGiveUpHandler = (e: MessageEvent) => {
    const { data } = e;
    if (typeof data !== "object" || data === null) {
      return;
    }
    if (data.giTcg !== "1.0") {
      return;
    }
    if (!("method" in data)) {
      return;
    }
    if (data.method === "giveUp") {
      game?.giveUp(CHILD_WHO);
    }
  };
  let detailDialog!: HTMLDialogElement;
  const [detailLog, setDetailLog] = createSignal<readonly DetailLogEntry[]>([]);
  const showDetail = () => {
    setDetailLog(game?.detailLog ?? []);
    detailDialog.showModal();
    detailDialog.scrollIntoView({ block: "end" });
  };
  const closeDetail = () => {
    detailDialog.close();
    setDetailLog([]);
  };

  onMount(() => {
    window.addEventListener("beforeunload", () => {
      popupWindow()?.close();
    });
    window.addEventListener("message", childGiveUpHandler);
    if (Array.isArray(props.logs)) {
      setStateLog(props.logs);
      setViewingLogIndex(props.logs.length - 1);
      setFromImport(true);
    } else if (hasFileList()) {
      // 导入回放（日志可能还没读出来）：交给上面的 activeFile effect 处理，
      // 千万别在这里 startGame() —— 那会凭空开一局空对局。
      setViewingLogIndex(0);
    } else {
      startGame();
    }
  });
  onCleanup(() => {
    window.removeEventListener("message", childGiveUpHandler);
  });

  return (
    <div class="standalone-board-shell">
      <Show
        when={viewingState()}
        fallback={
          <Show
            when={importLoading()}
            fallback={
              <>
                <div class="title-row">
                  <span class="title">后手方棋盘</span>
                  <button disabled={stateLog().length <= 1} onClick={enableLog}>
                    查看历史
                  </button>
                </div>
                <Chessboard />
              </>
            }
          >
            <div class="standalone-board-shell">
              <div class="replay-loading">
                {activeFile()?.error
                  ? `日志读取失败：${activeFile()?.error}`
                  : `正在读取 ${activeFile()?.path ?? ""} …`}
              </div>
            </div>
          </Show>
        }
      >
        {(state) => {
          // 只有进入历史查看时才构建帧（增量：日志追加时只补算新条目）
          const frame = createMemo(() => frameFor(viewingWho()));
          return (
            <>
              <div class="title-row">
                <span class="title">
                  {spectating()
                    ? "双方棋盘（观战中 · 查看历史中）"
                    : `${viewingWho() ? "后" : "先"}手方棋盘（查看历史中）`}
                </span>
                <Show when={hasOwnLabels()}>
                  <span
                    class="replay-label-chip"
                    title="这份日志自带的双方决策树标签，显示在棋盘玩家名那一格"
                  >
                    🏷 {labelOf(0) ?? "?"} vs {labelOf(1) ?? "?"}
                  </span>
                </Show>
                <Show
                  when={viewingLogIndex() <= maxLogIndex() && state().canResume}
                >
                  <button onClick={resumeGame}>从此处继续</button>
                </Show>
                <button
                  onClick={promptPlayerLabels}
                  title={
                    hasOwnLabels()
                      ? "设置「全局」决策树标签（本份日志自带标签，会优先显示在玩家名处）"
                      : "设置双方「用的是哪棵决策树」标签（显示在棋盘玩家名位置）"
                  }
                >
                  🏷 决策树标签
                </button>
                <Show when={hasFileList()}>
                  <button
                    type="button"
                    class="replay-filelist-toggle"
                    classList={{ "replay-nav-toggle--on": showFileList() }}
                    onClick={() => setShowFileList((open) => !open)}
                    title="列出已载入的日志（可来自不同目录），或继续追加"
                  >
                    ☰ 日志列表（{props.files?.length ?? 0}）
                  </button>
                </Show>
              </div>
              <ReplayNav
                logs={stateLog()}
                index={viewingLogIndex()}
                onSeek={setViewingLogIndex}
              >
                <Show when={hasFileList()}>
                  <button
                    type="button"
                    disabled={(props.activeFileIndex ?? 0) <= 0}
                    onClick={() =>
                      props.onSelectFile?.((props.activeFileIndex ?? 0) - 1)
                    }
                    title="上一份日志"
                  >
                    ⏮ 上一份
                  </button>
                  <button
                    type="button"
                    disabled={
                      (props.activeFileIndex ?? 0) >=
                      (props.files?.length ?? 1) - 1
                    }
                    onClick={() =>
                      props.onSelectFile?.((props.activeFileIndex ?? 0) + 1)
                    }
                    title="下一份日志"
                  >
                    下一份 ⏭
                  </button>
                  <span class="replay-file-count">
                    第 {(props.activeFileIndex ?? 0) + 1} / {props.files?.length}{" "}
                    份
                  </span>
                </Show>
                <button
                  classList={{ "replay-nav-toggle--on": spectating() }}
                  onClick={() => setSpectating((value) => !value)}
                  title="观战模式：单块棋盘同时显示双方手牌与骰子"
                >
                  👁 观战模式
                </button>
                <button
                  onClick={() => setViewingWho((i) => (1 - i) as 0 | 1)}
                  title={
                    spectating()
                      ? "切换棋盘朝向：把先手 / 后手换到下方（观战时双方信息都在同一块棋盘上）"
                      : "切换查看先手 / 后手方的棋盘"
                  }
                >
                  👁 切换玩家
                </button>
                <button
                  disabled={fromImport()}
                  onClick={() => setViewingLogIndex(-1)}
                >
                  返回游戏
                </button>
              </ReplayNav>
              <Show when={showFileList() && hasFileList()}>
                <ReplayFileList
                  files={props.files ?? []}
                  index={props.activeFileIndex ?? 0}
                  onSelect={(index) => props.onSelectFile?.(index)}
                  onClose={() => setShowFileList(false)}
                  actions={
                    <Show when={props.onAddLogs}>
                      <button
                        type="button"
                        onClick={() => props.onAddLogs?.(false)}
                        title="从任意目录追加日志文件（可多选）"
                      >
                        ＋ 添加日志
                      </button>
                      <button
                        type="button"
                        onClick={() => props.onAddLogs?.(true)}
                        title="追加一整个文件夹（含子目录）；已添加的日志会按内容自动补全相对路径"
                      >
                        ＋ 添加文件夹
                      </button>
                    </Show>
                  }
                />
              </Show>
              <Show when={frame()}>
                {(current) => (
                  <StandaloneChessboard
                    class="grayscale"
                    assetsManager={LOCAL_ASSETS_MANAGER}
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
                  />
                )}
              </Show>
            </>
          );
        }}
      </Show>
      <button disabled={stateLog().length === 0} onClick={exportLog}>
        导出日志
      </button>
      <button onClick={showDetail}>显示细节</button>
      <dialog ref={detailDialog!}>
        <DetailLogViewer logs={detailLog()} />
        <button onClick={closeDetail}>关闭</button>
      </dialog>
    </div>
  );
}
