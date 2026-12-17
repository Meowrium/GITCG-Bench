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

import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createSignal,
  onMount,
  untrack,
} from "solid-js";
import getData from "@gi-tcg/data";
import {
  CURRENT_VERSION,
  GameStateLogEntry,
  Version,
  deserializeGameStateLog,
  VERSIONS,
  Deck,
  Game,
  GameState,
} from "@gi-tcg/core";
import { StandaloneChild } from "./StandaloneChild";
import { StandaloneParent } from "./StandaloneParent";
import { IS_BETA, SERVER_HOST, WEB_CLIENT_BASE_PATH } from "@gi-tcg/config";
import { DeckBuilder } from "@gi-tcg/deck-builder";
import "@gi-tcg/deck-builder/style.css";
import "@gi-tcg/state-editor/style.css";
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager";
import { GameStateEditor, configureAssetsManager } from "@gi-tcg/state-editor";
import { ReplayFolderPlayer, type ReplayFile } from "./ReplayFolderPlayer";
import { StandaloneParentWithMCP } from "./StandaloneParentWithMCP";
import { LOCAL_ASSETS_MANAGER } from "./localAssetsManager";
import { attachDecisions } from "./replayDecisions";
import { readPlayerLabelsFromLog } from "./playerLabels";
import type { ReplayRootInfo } from "./replayLibraryCore";
import { ReplayWorkbench } from "./ReplayWorkbench";
import {
  pickBrowserFolderReplays,
  probeLocalReplayLibrary,
  type BrowserFolderBundle,
} from "./replayWorkbenchApi";
import {
  readWorkbenchUrlState,
  writeWorkbenchUrlState,
} from "./replayWorkbenchStore";

// 摆盘器等内置工具默认走远端图库；这里统一改成随页面提供的本地卡图。
configureAssetsManager(LOCAL_ASSETS_MANAGER);

enum GameMode {
  NotStarted = 0,
  Standalone = 1,
  Editor = 2,
  ReplayFolder = 3,
  StandaloneWithMCP = 4,
  ReplayWorkbench = 5,
}

const INIT_DECK0 =
  "FZDByRUNGRCB0WoNFlGgWpEPE0AB9TAPFGCB9kgWGIERCoEQDLFADcQQDPFgacYWDJAA";
const INIT_DECK1 =
  "FdHxNj8TAWDQxFkMFkAhyWIYCYDA45wOCUDQ5J0PGEAh9IIPGWDh9p4YC6FgirYRCxAA";

if (import.meta.env.DEV) {
  // Debug here!
}

export function App() {
  if (window.opener !== null) {
    // eslint-disable-next-line solid/components-return-once
    return <StandaloneChild />;
  }
  const [mode, setMode] = createSignal<GameMode>(GameMode.NotStarted);
  const [logs, setLogs] = createSignal<GameStateLogEntry[]>();
  const [deck0, setDeck0] = createSignal(INIT_DECK0);
  const [deck1, setDeck1] = createSignal(INIT_DECK1);
  const [version, setVersion] = createSignal<Version>(CURRENT_VERSION);
  const [replayFiles, setReplayFiles] = createSignal<ReplayFile[]>([]);
  /** 当前正在看哪一份（`replayFiles` 的下标），单日志/文件夹两种回放共用 */
  const [replayIndex, setReplayIndex] = createSignal(0);
  /**
   * 文件列表的「代」：只在**真正导入**（替换/追加）时 +1。
   * 懒加载每读完一份都会换一个新数组，所以不能拿数组本身当「换了文件夹」的信号。
   */
  const [filesVersion, setFilesVersion] = createSignal(0);
  // MCP mode: each player can be independently "user" or "ai"
  const [player0Type, setPlayer0Type] = createSignal<"user" | "ai">("ai");
  const [player1Type, setPlayer1Type] = createSignal<"user" | "ai">("user");
  const [localRoots, setLocalRoots] = createSignal<ReplayRootInfo[]>([]);
  const [workbenchSourceMode, setWorkbenchSourceMode] = createSignal<
    "local" | "browser"
  >("local");
  const [workbenchBundle, setWorkbenchBundle] =
    createSignal<BrowserFolderBundle | null>(null);

  onMount(() => {
    void probeLocalReplayLibrary().then((roots) => {
      if (!roots || roots.length === 0) return;
      setLocalRoots(roots);
      const urlState = readWorkbenchUrlState();
      if (urlState.mode === "workbench" || urlState.dir) {
        setWorkbenchSourceMode("local");
        setMode(GameMode.ReplayWorkbench);
      }
    });
  });

  /**
   * 统一的选择器：单个/多个 json 日志，或整个文件夹（含子目录）。
   * 取消选择返回空数组（调用方按「什么都没做」处理，不弹 alert）。
   *
   * **这里绝不读取文件内容**：目录选择会把整棵目录树都塞进来（实测某个 output 目录
   * 有 298,595 个文件），逐个 `text()` + 解析会让主线程卡死。所以只做两件事：
   * 按 `.json` 过滤，然后收集 File 元数据；内容留到选中某份时再读。
   */
  const pickReplayFiles = (options: {
    directory?: boolean;
  }): Promise<ReplayFile[]> =>
    new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "application/json";
      input.multiple = true;
      // webkitdirectory enables folder selection in Chromium-based browsers
      if (options.directory) {
        (
          input as HTMLInputElement & { webkitdirectory?: boolean }
        ).webkitdirectory = true;
      }

      input.onchange = (e) => {
        const fileList = (e.target as HTMLInputElement)?.files;
        if (!fileList || fileList.length === 0) {
          resolve([]);
          return;
        }

        const picked: ReplayFile[] = [];
        let skipped = 0;
        for (let i = 0; i < fileList.length; i++) {
          const file = fileList.item(i);
          if (file === null) {
            continue;
          }
          // 目录选择会把子目录里的图片/素材等一并带进来，先按扩展名丢掉
          if (!/\.json$/i.test(file.name)) {
            skipped++;
            continue;
          }
          // 相对路径（`根目录/子目录/xx.json`）既是排序键，也是列表里区分同名日志
          // 的唯一依据（对局日志常常都叫 game_state_log.json）。逐份挑选时只有文件名。
          const path =
            (file as File & { webkitRelativePath?: string })
              .webkitRelativePath || file.name;
          picked.push({
            name: file.name,
            path,
            key: `${file.name}|${file.size}|${file.lastModified}`,
            modifiedAt: file.lastModified,
            size: file.size,
            source: file,
          });
        }

        if (picked.length === 0) {
          alert(
            `没有找到 json 日志文件（已跳过 ${skipped} 个非 json 文件）。`,
          );
          resolve([]);
          return;
        }
        picked.sort((a, b) => a.path.localeCompare(b.path));
        resolve(picked);
      };

      input.oncancel = () => resolve([]);
      input.click();
    });

  /**
   * 按需读取一份日志：读完把 `logs` / `labels` 写回列表里的对应条目。
   * 一次导入里同一份只会被读一次（`loading` 闸门）。
   */
  const loadReplayFile = async (index: number): Promise<void> => {
    const file = untrack(() => replayFiles()[index]);
    if (file === undefined || file.logs !== undefined || file.loading) {
      return;
    }
    setReplayFiles((files) =>
      files.map((f, i) => (i === index ? { ...f, loading: true } : f)),
    );
    try {
      const text = await (file.source as File).text();
      const raw = JSON.parse(text);
      const logs = attachDecisions(
        deserializeGameStateLog(getData(raw.gv), raw),
        raw.decisions,
      );
      setReplayFiles((files) =>
        files.map((f, i) =>
          i === index
            ? {
                ...f,
                loading: false,
                error: undefined,
                logs,
                // 每份日志自带自己的双方决策树标签；只解析、不写全局，
                // 免得后一份把前一份（以及用户手填 / URL 的）标签覆盖掉。
                labels: readPlayerLabelsFromLog(raw.labels),
              }
            : f,
        ),
      );
    } catch (error) {
      setReplayFiles((files) =>
        files.map((f, i) =>
          i === index
            ? {
                ...f,
                loading: false,
                error: error instanceof Error ? error.message : String(error),
              }
            : f,
        ),
      );
    }
  };

  /** 当前查看的那份一旦还没读，就立刻读它（点列表切换时也走这里）。 */
  createEffect(() => {
    const index = replayIndex();
    const files = replayFiles();
    const file = files[index];
    if (file !== undefined && file.logs === undefined && !file.loading) {
      void loadReplayFile(index);
    }
  });

  /** 后台预读：每次读完让出一次事件循环，界面始终保持可点。 */
  const PREFETCH_LIMIT = 200;
  let prefetchToken = 0;
  const prefetchReplayFiles = async (): Promise<void> => {
    const token = ++prefetchToken;
    const count = Math.min(replayFiles().length, PREFETCH_LIMIT);
    for (let i = 0; i < count; i++) {
      if (token !== prefetchToken) {
        return;
      }
      await loadReplayFile(i);
      // 让出主线程：否则连续解析上百份日志会把 UI 卡住（症状就是「按钮没反应」）
      await new Promise((done) => setTimeout(done, 0));
    }
  };

  /**
   * 把新选的日志并入已有列表，分三种情况：
   * - 内容指纹全新 → 追加；
   * - 指纹已存在、旧条目**只有文件名**、新条目带目录 → 就地补全相对路径
   *   （逐份挑选时浏览器不给目录；事后用「添加文件夹」选一次该目录即可补齐，
   *   不会产生重复条目）；
   * - 其余（同一个文件重复选择）→ 跳过。
   *
   * 这里**不做**「同名就补 (1)(2)」的合成名字 —— 同名日志靠列表里的相对路径
   * 区分（见 ReplayFileList）。
   */
  const mergeReplayFiles = (
    existing: readonly ReplayFile[],
    incoming: readonly ReplayFile[],
  ): { files: ReplayFile[]; firstNew: number; pathFilled: number } => {
    const files = [...existing];
    const byKey = new Map<string, number>();
    files.forEach((file, index) => byKey.set(file.key, index));
    let firstNew = -1;
    let pathFilled = 0;
    for (const file of incoming) {
      const known = byKey.get(file.key);
      if (known === undefined) {
        byKey.set(file.key, files.length);
        if (firstNew < 0) {
          firstNew = files.length;
        }
        files.push(file);
        continue;
      }
      const previous = files[known];
      if (!previous.path.includes("/") && file.path.includes("/")) {
        files[known] = { ...previous, path: file.path };
        pathFilled++;
      }
    }
    return { files, firstNew, pathFilled };
  };

  /** 首页「导入日志」：可以一次选多份（同一目录），之后还能继续追加别的目录。 */
  const openSingleLog = async () => {
    const files = await pickReplayFiles({});
    if (files.length === 0) {
      return;
    }
    setReplayFiles(files);
    setReplayIndex(0);
    setFilesVersion((v) => v + 1);
    setMode(GameMode.Standalone);
    void prefetchReplayFiles();
  };

  /** 回放界面里「添加日志 / 添加文件夹」：并入当前列表并跳到第一份新增的。 */
  const addReplayFiles = async (directory: boolean) => {
    const incoming = await pickReplayFiles({ directory });
    if (incoming.length === 0) {
      return;
    }
    const { files, firstNew, pathFilled } = mergeReplayFiles(
      replayFiles(),
      incoming,
    );
    setReplayFiles(files);
    setFilesVersion((v) => v + 1);
    if (firstNew >= 0) {
      setReplayIndex(firstNew);
    } else if (pathFilled > 0) {
      console.info(`已为 ${pathFilled} 份日志补全相对路径（未新增条目）`);
    }
    void prefetchReplayFiles();
  };

  /** 首页「导入文件夹」：过滤噪音 JSON 后直接进入可折叠工作台。 */
  const openReplayFolder = async () => {
    const bundle = await pickBrowserFolderReplays();
    if (!bundle) {
      return;
    }
    setWorkbenchBundle(bundle);
    setWorkbenchSourceMode("browser");
    setMode(GameMode.ReplayWorkbench);
  };

  /** 首页「对局库工作台」：直连本地 gi-agent/output，按需浏览与连续审阅。 */
  const openReplayWorkbench = () => {
    setWorkbenchSourceMode("local");
    setMode(GameMode.ReplayWorkbench);
  };

  let deckBuilderDialog!: HTMLDialogElement;
  const [loadDeckBuilder, setLoadDeckBuilder] = createSignal(false);
  const [deckBuilderValue, setDeckBuilderValue] = createSignal<Deck>({
    characters: [],
    cards: [],
  });
  const openDeckBuilder = () => {
    setLoadDeckBuilder(true);
    deckBuilderDialog.showModal();
  };
  const closeDeckBuilder = () => {
    deckBuilderDialog.close();
  };
  const loadDeckBuilderValue = async () => {
    const code = prompt(`Input share code:`);
    if (code === null) {
      return;
    }
    try {
      const deck = DEFAULT_ASSETS_MANAGER.decode(code);
      setDeckBuilderValue(deck);
    } catch (e) {
      if (e instanceof Error) {
        alert(e.message);
      }
      console.error(e);
    }
  };
  const saveDeckBuilderValue = async () => {
    const deck = deckBuilderValue();
    try {
      const code = DEFAULT_ASSETS_MANAGER.encode(deck);
      await navigator.clipboard.writeText(code);
      alert(`Deck code copied to clipboard: ${code}`);
    } catch (e) {
      if (e instanceof Error) {
        alert(e.message);
      }
      console.error(e);
    }
  };

  const editorInitialState = () => {
    const d0 = deck0();
    const d1 = deck1();
    try {
      const deck0 = DEFAULT_ASSETS_MANAGER.decode(d0);
      const deck1 = DEFAULT_ASSETS_MANAGER.decode(d1);
      return Game.createInitialState({
        decks: [deck0, deck1],
        data: getData(version()),
      });
    } catch (e) {
      if (e instanceof Error) {
        alert(e.message);
      }
      console.error(e);
    }
  };
  const onEditorSubmit = (state: GameState) => {
    console.log(state);
    setLogs([{ state, canResume: true }]);
    setMode(GameMode.Standalone);
  };

  return (
    <div>
      <Switch>
        <Match when={mode() === GameMode.NotStarted}>
          <div class="tabs">
            <input
              class="tab__input"
              type="radio"
              name="gameModeTab"
              id="standaloneInput"
              checked
            />
            <label class="tab__header" for="standaloneInput">
              本地模拟
            </label>
            <div class="tab__content config-panel">
              <div class="config-panel__title">牌组配置</div>
              <div class="config-panel__deck">
                <label>先手牌组</label>
                <input
                  type="text"
                  value={deck0()}
                  onInput={(e) => setDeck0(e.currentTarget.value)}
                />
              </div>
              <div class="config-panel__deck">
                <label>后手牌组</label>
                <input
                  type="text"
                  value={deck1()}
                  onInput={(e) => setDeck1(e.currentTarget.value)}
                />
              </div>
              <div class="config-panel__deck">
                <label>游戏版本</label>
                <select
                  value={version()}
                  onChange={(e) => setVersion(e.target.value as Version)}
                >
                  <For each={VERSIONS}>
                    {(ver) => <option value={ver}>{ver}</option>}
                  </For>
                </select>
              </div>
              <div class="config-panel__description">
                点击下方按钮开始对局；先手方棋盘会在弹出窗口显示，后手方棋盘在本页面显示。
                <br />
                （若弹窗不显示为浏览器阻止，请允许本页面使用弹出式窗口。）
                <Show when={IS_BETA}>
                  <br />
                  <strong>
                    请注意：本页面包含未发布的测试版卡牌；包含这些卡牌的分享码仅限在本页面内使用，它们可能是无效的正式版分享码。
                  </strong>
                </Show>
              </div>
              <div class="config-panel__button-group">
                <button onClick={() => setMode(1)}>开始对局</button>
                <button onClick={openSingleLog} title="可多选；进去之后还能继续追加其它目录的日志">
                  导入日志
                </button>
                <button onClick={openReplayFolder} title="导入整个文件夹并自动剔除 plan_trace 等非回放文件">
                  导入文件夹
                </button>
                <Show when={localRoots().some((r) => r.available)}>
                  <button
                    onClick={openReplayWorkbench}
                    title="直接浏览本地 gi-agent/output 对局库（懒加载目录树 + 连续看局工作台）"
                  >
                    对局库工作台
                  </button>
                </Show>
                <button onClick={() => setMode(GameMode.Editor)}>摆盘器</button>
              </div>
            </div>
            <input
              class="tab__input"
              type="radio"
              name="gameModeTab"
              id="multiplayerInput"
            />
            <label class="tab__header" for="multiplayerInput">
              <a href={`${SERVER_HOST}${WEB_CLIENT_BASE_PATH}`} target="_blank">
                多人对战
              </a>
            </label>
            <div class="tab__content config-panel" />
            <input
              class="tab__input"
              type="radio"
              name="gameModeTab"
              id="mcpInput"
            />
            <label class="tab__header" for="mcpInput">
              MCP模式
            </label>
            <div class="tab__content config-panel">
              <div class="config-panel__title">MCP AI 对局配置</div>
              <div class="config-panel__description">
                牌组配置请在「本地模拟」标签页中设置。
                <br />
                设置各玩家由用户还是 AI 控制。双方均为用户时将自动使用普通本地模拟模式。
              </div>
              <div class="config-panel__deck">
                <label>先手 (Player 0)</label>
                <select
                  value={player0Type()}
                  onChange={(e) => setPlayer0Type(e.target.value as "user" | "ai")}
                >
                  <option value="ai">AI</option>
                  <option value="user">用户</option>
                </select>
              </div>
              <div class="config-panel__deck">
                <label>后手 (Player 1)</label>
                <select
                  value={player1Type()}
                  onChange={(e) => setPlayer1Type(e.target.value as "user" | "ai")}
                >
                  <option value="ai">AI</option>
                  <option value="user">用户</option>
                </select>
              </div>
              <Show
                when={player0Type() === "user" && player1Type() === "user"}
              >
                <div class="config-panel__description text-danger">
                  ⚠ 双方均为用户，将使用普通本地模拟模式。
                </div>
              </Show>
              <div class="config-panel__button-group">
                <button
                  onClick={() => {
                    if (player0Type() === "user" && player1Type() === "user") {
                      setMode(GameMode.Standalone);
                    } else {
                      setMode(GameMode.StandaloneWithMCP);
                    }
                  }}
                >
                  开始对局
                  {player0Type() === "ai" || player1Type() === "ai"
                    ? " (MCP)"
                    : ""}
                </button>
              </div>
            </div>
            <div class="tab__spacer" />
          </div>
          <h3>友情链接</h3>
          <ul>
            <li>
              获取牌组码：
              <a
                href="https://webstatic.mihoyo.com/ys/event/bbs-lineup-qskp/index.html"
                target="_blank"
              >
                米游社「七圣召唤」卡牌广场
              </a>
            </li>
            <li>
              获取牌组码：
              <a href="https://www.summoners.top/teams" target="_blank">
                召唤之巅：原神赛事数据统计平台
              </a>
            </li>
            <li>
              获取牌组码：<button onClick={openDeckBuilder}>启动组牌器</button>
            </li>
            <li>
              此项目{" "}
              <a
                href="https://github.com/Guyutongxue/genius-invokation"
                target="_blank"
              >
                GitHub
              </a>
            </li>
            <li>
              <a
                href="https://jarvis-yu.github.io/Dottore-Genius-Invokation-TCG-PWA/"
                target="_blank"
              >
                Dottore 七圣召唤模拟器
              </a>
              （
              <a
                href="https://github.com/Jarvis-Yu/Dottore-Genius-Invokation-TCG-Simulator"
                target="_blank"
              >
                GitHub
              </a>
              ）
            </li>
            <li>
              <a href="https://7shengzhaohuan.online/lpsim" target="_blank">
                七圣召唤水皇模拟器 "LPSim"
              </a>
              （
              <a href="https://github.com/LPSim/backend" target="_blank">
                GitHub
              </a>
              ）
            </li>
            <li>
              <a
                href="https://flick-ai.github.io/Genius-Invokation"
                target="_blank"
              >
                flick-ai 七圣召唤模拟器
              </a>
              （
              <a
                href="https://github.com/flick-ai/Genius-Invokation"
                target="_blank"
              >
                GitHub
              </a>
              ）
            </li>
          </ul>
        </Match>
        <Match when={mode() === GameMode.Standalone}>
          <StandaloneParent
            logs={logs()}
            files={replayFiles()}
            activeFileIndex={replayIndex()}
            onSelectFile={setReplayIndex}
            onAddLogs={addReplayFiles}
            deck0={deck0()}
            deck1={deck1()}
            version={version()}
          />
        </Match>
        <Match when={mode() === GameMode.Editor}>
          <GameStateEditor
            initialValue={editorInitialState()}
            onSubmit={onEditorSubmit}
          >
            <button
              class="editor-back-button"
              type="button"
              onClick={() => setMode(GameMode.NotStarted)}
            >
              返回首页
            </button>
          </GameStateEditor>
        </Match>
        <Match when={mode() === GameMode.ReplayFolder}>
          <ReplayFolderPlayer
            files={replayFiles()}
            activeFileIndex={replayIndex()}
            onSelectFile={setReplayIndex}
            filesVersion={filesVersion()}
            onPickFolder={openReplayFolder}
          />
          <button
            onClick={() => {
              setReplayFiles([]);
              setMode(GameMode.NotStarted);
            }}
            style={{ margin: "1rem auto", display: "block" }}
          >
            返回首页
          </button>
        </Match>
        <Match when={mode() === GameMode.StandaloneWithMCP}>
          <StandaloneParentWithMCP
            logs={logs()}
            deck0={deck0()}
            deck1={deck1()}
            version={version()}
            enableMCP={true}
            player0Type={player0Type()}
            player1Type={player1Type()}
          />
        </Match>
        <Match when={mode() === GameMode.ReplayWorkbench}>
          <ReplayWorkbench
            localRoots={localRoots()}
            initialSourceMode={workbenchSourceMode()}
            initialBrowserBundle={workbenchBundle()}
            onBackHome={() => {
              writeWorkbenchUrlState({});
              setMode(GameMode.NotStarted);
            }}
          />
        </Match>
      </Switch>
      <dialog ref={deckBuilderDialog!} class="deck-builder-dialog">
        <Show when={loadDeckBuilder()}>
          <DeckBuilder
            class="deck-builder"
            assetsManager={LOCAL_ASSETS_MANAGER}
            deck={deckBuilderValue()}
            onChangeDeck={setDeckBuilderValue}
          />
        </Show>
        <div class="deck-builder-actions">
          <button onClick={closeDeckBuilder}>Close</button>
          <button onClick={saveDeckBuilderValue}>Save</button>
          <button onClick={loadDeckBuilderValue}>Load from code</button>
        </div>
      </dialog>
    </div>
  );
}
