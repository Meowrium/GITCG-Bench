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
  Mutation,
  Version,
  exposeState,
  serializeGameStateLog,
} from "@gi-tcg/core";
import type { Action } from "@gi-tcg/typings";
import { createClient, StandaloneChessboard } from "@gi-tcg/web-ui-core";
import "@gi-tcg/web-ui-core/style.css";
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { DetailLogViewer } from "@gi-tcg/detail-log-viewer";
import { DEFAULT_ASSETS_MANAGER, getNameSync } from "@gi-tcg/assets-manager";
import { AIClientPlayerIO, GameStateListener } from "@gi-tcg/mcp";
import { LOCAL_ASSETS_MANAGER } from "./localAssetsManager";
import {
  validatePendingActionPayload,
  validatePendingSelectCardPayload,
} from "./mcpCommandGuards";
import {
  McpActionEffectTracker,
  type ActionEffectV1,
} from "./mcpActionEffects";
import { ReplayNav } from "./ReplayNav";
import { ReplayFrameBuilder } from "./replayFrames";
import {
  collectPlayerLabels,
  playerLabel,
  promptPlayerLabels,
} from "./playerLabels";
import {
  collectDecisions,
  type AiDecisionMark,
  type StandaloneLogEntry,
} from "./replayDecisions";

type AiDecisionLog = {
  who: 0 | 1;
  text: string;
  time: number;
};

/**
 * 人类侧的只读镜像。只提供 buildBridgeSnapshot 需要的三个读数：
 * 当前待决策的 RPC、最近一次通知，以及方法名。
 *
 * 与 AIClientPlayerIO 的差别（这是它存在的全部理由）：
 * 它**没有** respondToRpc —— 桥上的命令队列不被消费，人类决定永远由 UI 提交。
 */
type HumanIoMirror = {
  getPendingRpc: () => { request?: { request?: unknown } | null } | null;
  getPendingMethod: () => string | null;
  getLatestNotification: () => { state?: unknown } | null;
};

/**
 * buildBridgeSnapshot 实际消费的读数子集。
 *
 * AIClientPlayerIO 与人类侧镜像都满足它（两者都只被读 `request.request`
 * 与 `getLatestNotification().state`），因此快照构建无需区分两侧来源。
 */
type BridgedIoReadings = {
  pendingRpc: { request?: { request?: unknown } | null } | null;
  pendingMethod: string | null;
  latestNotification: { state?: unknown } | null;
};

/** AI 侧适配：AIClientPlayerIO → 读数子集。 */
const readingsOfAiIo = (io: AIClientPlayerIO | null): BridgedIoReadings | null =>
  io === null
    ? null
    : {
        pendingRpc: (io.getPendingRpc() as BridgedIoReadings["pendingRpc"]) ?? null,
        pendingMethod: io.getPendingMethod() ?? null,
        latestNotification: (io.getLatestNotification() as BridgedIoReadings["latestNotification"]) ?? null,
      };

/** 人类侧适配：只读镜像 → 读数子集。 */
const readingsOfMirror = (mirror: HumanIoMirror | null): BridgedIoReadings | null =>
  mirror === null
    ? null
    : {
        pendingRpc: mirror.getPendingRpc(),
        pendingMethod: mirror.getPendingMethod(),
        latestNotification: mirror.getLatestNotification(),
      };

const formatAiCommand = (
  method: PendingBridgeCommand["method"],
  payload: unknown,
  pendingRequest: unknown,
): string => {
  const record =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : {};
  switch (method) {
    case "action": {
      const chosenActionIndex = Number(record.chosenActionIndex);
      const request =
        pendingRequest && typeof pendingRequest === "object"
          ? (pendingRequest as Record<string, unknown>)
          : null;
      const actions = Array.isArray(
        (request?.value as Record<string, unknown> | undefined)?.action,
      )
        ? (request!.value as { action: Action[] }).action
        : [];
      const action = actions[chosenActionIndex];
      if (!action) return `执行动作 #${chosenActionIndex + 1}`;
      const act = action.action;
      switch (act?.$case) {
        case "useSkill": {
          const id = act.value.skillDefinitionId;
          return `使用技能「${getNameSync("CHS", id) ?? `技能${id}`}」`;
        }
        case "playCard": {
          const id = act.value.cardDefinitionId;
          return `打出「${getNameSync("CHS", id) ?? `卡牌${id}`}」`;
        }
        case "switchActive": {
          const id = act.value.characterDefinitionId;
          return `切换「${getNameSync("CHS", id) ?? `角色${id}`}」`;
        }
        case "elementalTuning":
          return "元素调和";
        case "declareEnd":
          return "宣布结束";
        default:
          return `执行动作 #${chosenActionIndex + 1}`;
      }
    }
    case "chooseActive": {
      const activeCharacterId = Number(record.activeCharacterId);
      return `选择出战角色 (ID=${activeCharacterId})`;
    }
    case "rerollDice": {
      const diceToReroll = Array.isArray(record.diceToReroll)
        ? (record.diceToReroll as number[])
        : [];
      return `重掷 ${diceToReroll.length} 个骰子`;
    }
    case "switchHands": {
      const removedHandIds = Array.isArray(record.removedHandIds)
        ? (record.removedHandIds as number[])
        : [];
      return `换牌 (弃 ${removedHandIds.length} 张)`;
    }
    case "selectCard": {
      const selectedDefinitionId = Number(record.selectedDefinitionId);
      const name =
        getNameSync("CHS", selectedDefinitionId) ?? `卡牌${selectedDefinitionId}`;
      return `选择「${name}」`;
    }
    default:
      return method;
  }
};

/**
 * 从一条「已应用」的 AI 命令提取决策记号：候选编号（`action` 类命令有，
 * 与给 AI 看的「请选择操作编号」同一套 1 起编号）+ 人类可读文本。
 */
const buildDecisionMark = (
  who: Who,
  command: PendingBridgeCommand,
  pendingRequest: unknown,
): AiDecisionMark => {
  const label = formatAiCommand(command.method, command.payload, pendingRequest);
  let index: number | null = null;
  if (command.method === "action") {
    const record =
      command.payload && typeof command.payload === "object"
        ? (command.payload as Record<string, unknown>)
        : {};
    const chosen = Number(record.chosenActionIndex);
    if (Number.isInteger(chosen) && chosen >= 0) {
      index = chosen + 1;
    }
  }
  return { who, index, label };
};

export interface StandaloneParentWithMCPProps {
  logs?: GameStateLogEntry[];
  deck0: string;
  deck1: string;
  version: Version;
  enableMCP?: boolean;
  player0Type?: "user" | "ai";
  player1Type?: "user" | "ai";
}

type PendingBridgeCommand = {
  id: string;
  who?: 0 | 1;
  method: "action" | "chooseActive" | "rerollDice" | "switchHands" | "selectCard";
  payload: unknown;
};

type Who = 0 | 1;

const isIntegerArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((item) => Number.isInteger(item));

const validateBridgePayload = (
  method: PendingBridgeCommand["method"],
  payload: unknown,
): { ok: true } | { ok: false; reason: string } => {
  if (!payload || typeof payload !== "object") {
    return { ok: false, reason: "Payload must be an object" };
  }
  const record = payload as Record<string, unknown>;
  switch (method) {
    case "action": {
      if (!Number.isInteger(record.chosenActionIndex) || (record.chosenActionIndex as number) < 0)
        return { ok: false, reason: "Invalid action payload: chosenActionIndex must be a non-negative integer" };
      if (!isIntegerArray(record.usedDice ?? []))
        return { ok: false, reason: "Invalid action payload: usedDice must be an integer array" };
      if (typeof record.candidateId !== "undefined" && typeof record.candidateId !== "string")
        return { ok: false, reason: "Invalid action payload: candidateId must be a string" };
      if (typeof record.candidateSignature !== "undefined" && typeof record.candidateSignature !== "string")
        return { ok: false, reason: "Invalid action payload: candidateSignature must be a string" };
      return { ok: true };
    }
    case "chooseActive": {
      if (!Number.isInteger(record.activeCharacterId))
        return { ok: false, reason: "Invalid chooseActive payload: activeCharacterId must be an integer" };
      return { ok: true };
    }
    case "rerollDice": {
      if (!isIntegerArray(record.diceToReroll ?? []))
        return { ok: false, reason: "Invalid rerollDice payload: diceToReroll must be an integer array" };
      return { ok: true };
    }
    case "switchHands": {
      if (!isIntegerArray(record.removedHandIds ?? []))
        return { ok: false, reason: "Invalid switchHands payload: removedHandIds must be an integer array" };
      return { ok: true };
    }
    case "selectCard": {
      if (!Number.isInteger(record.selectedDefinitionId))
        return { ok: false, reason: "Invalid selectCard payload: selectedDefinitionId must be an integer" };
      if (typeof record.candidateId !== "undefined" && typeof record.candidateId !== "string")
        return { ok: false, reason: "Invalid selectCard payload: candidateId must be a string" };
      if (typeof record.candidateSignature !== "undefined" && typeof record.candidateSignature !== "string")
        return { ok: false, reason: "Invalid selectCard payload: candidateSignature must be a string" };
      return { ok: true };
    }
  }
};

const toRpcResponseEnvelope = (
  method: PendingBridgeCommand["method"],
  payload: unknown,
) => ({
  response: {
    $case: method,
    value: payload,
  },
});

type DeckInfoPlayer = {
  who: 0 | 1;
  deck_code: string;
  characters: Array<{ definition_id: number; name: string | null }>;
  cards: Array<{ definition_id: number; name: string | null; count: number }>;
  total_cards: number;
};

/**
 * 观战馈流用的克隆：uiIo.notify 内部会经 oppController.mergeState 就地把
 * state.player[opp] 补成对手的骰子与手牌，而同一个 notification 对象也交给了
 * AI / MCP 桥 —— 必须克隆后再喂，否则桥接快照会被观战数据污染（等于泄漏对手手牌）。
 */
function cloneForSpectator<T extends { state?: unknown }>(notification: T): T {
  if (notification.state === undefined) return { ...notification };
  return { ...notification, state: structuredClone(notification.state) } as T;
}

/**
 * 观战用的「对方棋盘信息」空壳：观战帧里双方数据已经在同一份 state 里（见
 * replayFrames 的 exposeSpectatorState），这里只需要让棋盘走「对手棋盘」渲染
 * 路径 —— 它才会把对方手牌按正面、连同骰子与技能一起画在同一块棋盘上。
 */
const SPECTATOR_OPP = {
  initiativeSkills: [],
  actionState: null,
  viewType: "normal" as const,
  selectCardCandidates: [],
};
const CHILD_WHO = 0;
const MCP_SYNC_INTERVAL_MS = 1200;
const MCP_COMMAND_POLL_INTERVAL_MS = 300;

export function StandaloneParentWithMCP(props: StandaloneParentWithMCPProps) {
  const mcpEnabled = () => !!props.enableMCP;
  const player0Type = () => props.player0Type ?? "user";
  const player1Type = () => props.player1Type ?? "user";
  const p0isAi = () => player0Type() === "ai";
  const p1isAi = () => player1Type() === "ai";
  const bothAi = () => p0isAi() && p1isAi();
  const aiPlayers = (): Who[] => {
    const result: Who[] = [];
    if (p0isAi()) result.push(0);
    if (p1isAi()) result.push(1);
    return result;
  };

  /**
   * 需要向桥**发布状态**的一侧：AI 侧（AIClientPlayerIO）与人类侧（只读镜像）。
   *
   * 与 `aiPlayers()` 的分工是刻意的：命令轮询（pollNextCommand）只能作用于
   * `aiPlayers()`——人类侧的待决策必须由 UI 提交，桥不得代为落子；而状态发布
   * 两侧都要有，否则人类侧的快照会冻结在开局那一刻（陈旧手牌 / 陈旧待决策）。
   */
  const bridgeSyncPlayers = (): Who[] => {
    // 按**配置**而非运行时 io 是否存在来判定：定时器与 PRE-SYNC 都在 createGame
    // 之前注册，此刻 aiPlayerIos / humanIoMirror 还全是 null。若按 io 判存在，
    // 这里会返回空数组 ⇒ 一个同步定时器都注册不上（人类侧随后彻底冻结）。
    // 真正的"该侧是否已接线"由 syncBridgeSnapshot 自己守卫。
    if (!mcpEnabled()) return [];
    return [0, 1];
  };

  const humanWho = (): Who => (p1isAi() && !p0isAi() ? 0 : 1);

  const [aiLogs, setAiLogs] = createSignal<AiDecisionLog[]>([]);

  const [uiIo, Chessboard] = createClient(humanWho(), {
    assetsManager: () => LOCAL_ASSETS_MANAGER,
    onGiveUp: () => game?.giveUp(humanWho()),
  });

  const [popupWindow, setPopupWindow] = createSignal<Window | null>(null);

  const showPopup = async () => {
    if (popupWindow() !== null) return;
    const newWindow = window.open(
      window.location.href, "_blank",
      "popup=yes, depended=yes, height=750, width=750",
    );
    setPopupWindow(newWindow);
    const autoGiveupInterval = window.setInterval(() => {
      if (newWindow?.closed && autoGiveupInterval !== null) {
        window.clearInterval(autoGiveupInterval);
        game?.giveUp(CHILD_WHO);
        setPopupWindow(null);
      }
    }, 1000);
    await new Promise<void>((resolve) => {
      const handler = (e: MessageEvent) => {
        const { data } = e;
        if (typeof data !== "object" || data === null) return;
        if (data.giTcg !== "1.0") return;
        if (!("method" in data)) return;
        if (data.method === "initialized") {
          window?.removeEventListener("message", handler);
          resolve();
        }
      };
      window?.addEventListener("message", handler);
    });
  };

  const childIo: CancellablePlayerIO = {
    notify: (...params) => popupWindow()?.postMessage({ giTcg: "1.0", method: "notify", params }),
    rpc: async (...params): Promise<any> => {
      const id = Math.random().toString(36).slice(2);
      const result = new Promise((resolve) => {
        const handler = (e: MessageEvent) => {
          const { data } = e;
          if (typeof data !== "object" || data === null) return;
          if (data.giTcg !== "1.0") return;
          if (!("method" in data)) return;
          if (data.method === "rpc" && data.id === id) {
            window?.removeEventListener("message", handler);
            resolve(data.result);
          }
        };
        window?.addEventListener("message", handler);
      });
      popupWindow()?.postMessage({ giTcg: "1.0", method: "rpc", params, id });
      return result;
    },
    cancelRpc: () => popupWindow()?.postMessage({ giTcg: "1.0", method: "cancelRpc" }),
  };

  const [stateLog, setStateLog] = createSignal<StandaloneLogEntry[]>([]);
  /**
   * 最近一次 AI 决策的记号。AI 提交命令后置位，之后产生的日志条目都会带上它；
   * 轮到人类自己决策时清空（否则会把 AI 的编号错贴到人的操作上）。
   */
  let pendingDecision: AiDecisionMark | null = null;
  const [fromImport, setFromImport] = createSignal(false);
  const [viewingLogIndex, setViewingLogIndex] = createSignal<number>(-1);
  const [viewingWho, setViewingWho] = createSignal<Who>(1);
  const viewingState = (): GameStateLogEntry | undefined => stateLog()[viewingLogIndex()];
  /** 每个视角一个帧构建器（换视角 / 切观战会整批重建，所以两侧各留一个）。 */
  const frameBuilders: readonly ReplayFrameBuilder[] = [
    new ReplayFrameBuilder(),
    new ReplayFrameBuilder(),
  ];
  const frameFor = (who: 0 | 1) => {
    const frames = frameBuilders[who].framesFor(stateLog(), who, spectating());
    return frames[viewingLogIndex()] ?? null;
  };
  /**
   * 观战模式：单块棋盘同时显示双方手牌与骰子。
   * 用的是 core 两方曝光的并集（`replayFrames` 里合并），不是再摆一块棋盘。
   */
  const [spectating, setSpectating] = createSignal(false);
  const enableLog = () => { setViewingWho(1); setViewingLogIndex(stateLog().length - 1); };
  const maxLogIndex = () => stateLog().length - (fromImport() ? 1 : 2);

  const exportLog = () => {
    const logs = serializeGameStateLog(stateLog());
    const blob = new Blob(
      [
        JSON.stringify({
          ...logs,
          gv: props.version,
          // 决策记号随日志一起导出，重新导入回放时仍能看到双方各自的决策编号
          decisions: collectDecisions(stateLog()),
          // 双方「用的是哪棵决策树」的标签，一并带上（回放自带身份信息）
          labels: collectPlayerLabels(),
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
  const aiPlayerIos: Record<Who, AIClientPlayerIO | null> = { 0: null, 1: null };
  /**
   * 人类侧的只读镜像：人类玩家不用 AIClientPlayerIO（决策由 UI 客户端提交），
   * 但桥仍需看到该侧视角（自己的手牌、骰面、当前待决策动作列表）。
   *
   * 只读是刻意的：本镜像只**记录**通知与待办 RPC，不提供 respondToRpc，
   * 也不注册命令轮询定时器 ⇒ 外部无法通过 /api/mcp/:who/action 替人类落子。
   * 状态本体仍来自 stateListener（全量 GameState），按 who 做 exposeState 脱敏。
   */
  const humanIoMirror: Record<Who, HumanIoMirror | null> = { 0: null, 1: null };
  const stateListener = GameStateListener.getInstance();
  const effectTracker = new McpActionEffectTracker(
    (id) => DEFAULT_ASSETS_MANAGER.getNameSync(id) ?? null,
  );
  let bridgeDeckInfoCache: { players: [DeckInfoPlayer, DeckInfoPlayer] } | null = null;
  let commandPollTimers: number[] = [];
  let snapshotSyncTimers: number[] = [];
  const createDeckInfoPlayer = (who: Who, deckCode: string): DeckInfoPlayer => {
    const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode);
    const cardCounter = new Map<number, number>();
    for (const defId of deck.cards) cardCounter.set(defId, (cardCounter.get(defId) ?? 0) + 1);
    return {
      who,
      deck_code: deckCode,
      characters: deck.characters.map((did) => ({ definition_id: did, name: getNameSync("CHS", did) ?? null })),
      cards: [...cardCounter.entries()].map(([did, count]) => ({ definition_id: did, name: getNameSync("CHS", did) ?? null, count })),
      total_cards: deck.cards.length,
    };
  };

  const getDeckInfo = () => {
    if (bridgeDeckInfoCache) return bridgeDeckInfoCache;
    try {
      bridgeDeckInfoCache = {
        players: [createDeckInfoPlayer(0, props.deck0), createDeckInfoPlayer(1, props.deck1)],
      };
    } catch (e) {
      console.warn("Failed to build MCP deck info", e);
      bridgeDeckInfoCache = null;
    }
    return bridgeDeckInfoCache;
  };

  const postBridgeJson = async (path: string, body: unknown) => {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} failed: ${response.status}`);
    return response.json() as Promise<any>;
  };

  // Build a bridge snapshot for a specific AI player, exposing only that player's perspective
  const buildBridgeSnapshot = (who: Who, extraEffects?: readonly ActionEffectV1[]) => {
    // AI 侧用 AIClientPlayerIO；人类侧用只读镜像（同样的三个读数，但没有
    // respondToRpc ⇒ 桥无法代人类落子）。
    // AI 侧与人类侧统一成同一组读数；两边 getPendingRpc 的返回类型在标称上
    // 不同（AIClientPlayerIO 的 PendingRpc vs 镜像），但下游只读
    // `request.request` 与 `getLatestNotification().state`，按读数形状消费即可。
    const source = readingsOfAiIo(aiPlayerIos[who]) ?? readingsOfMirror(humanIoMirror[who]);
    const pendingRpc = source?.pendingRpc ?? null;
    const pendingMethod = source?.pendingMethod ?? null;
    const latestState = stateListener.getLastState();
    const exposed = latestState ? exposeState(who, latestState) : null;

    const latestNotification = source?.latestNotification ?? null;
    const notificationState = (latestNotification?.state ?? null) as typeof exposed;
    const effectiveExposed = (pendingRpc && notificationState) ? notificationState : exposed;

    // Extract this player's data from the PbGameState.player array.
    // PbGameState.player is PlayerState[] (two players), but MCP tools
    // access screen.player.handCard / dice / character as a singular object.
    // Transform: { player: [p0, p1], ... } → { player: p_who, players: [p0, p1], ... }
    let stateForBridge: any = effectiveExposed;
    let screenForBridge: any = effectiveExposed;
    if (effectiveExposed && Array.isArray(effectiveExposed.player)) {
      const players = effectiveExposed.player;
      stateForBridge = { ...effectiveExposed, player: players[who] ?? null, players };
      screenForBridge = { ...effectiveExposed, player: players[who] ?? null, players };
    }

    // Derive explicit game-over signal from the underlying Game state.
    // `exposed.phase` is the protobuf PbPhaseType enum (GAME_END = 5), while
    // `latestState.phase` is the internal string literal "gameEnd". Either
    // marker indicates the game has concluded; the winner lives on
    // `latestState.winner` (0 | 1 | null). We forward both so MCP clients
    // can short-circuit wait_for_my_turn without parsing the enum.
    const isGameEndPhase =
      !!latestState && latestState.phase === "gameEnd";
    const winnerValue =
      isGameEndPhase && latestState
        ? (latestState.winner === 0 || latestState.winner === 1
          ? latestState.winner
          : null)
        : null;

    return {
      who,
      hasPendingRpc: !!pendingRpc,
      pendingMethod,
      pendingRequest: pendingRpc?.request?.request ?? null,
      gamePhase: effectiveExposed ? String(effectiveExposed.phase) : game ? "running" : "not_started",
      gameOver: isGameEndPhase,
      winner: winnerValue,
      currentPlayer: effectiveExposed?.currentTurn ?? -1,
      round: effectiveExposed?.roundNumber ?? 0,
      state: stateForBridge,
      screen: screenForBridge,
      deckInfo: getDeckInfo(),
      actionEffects: extraEffects ?? [],
    };
  };

  const syncBridgeSnapshot = async (who: Who, pendingEffects?: readonly ActionEffectV1[]) => {
    // 人类侧没有 AIClientPlayerIO，但有只读镜像 ⇒ 也参与同步（只发布状态，不消费命令）。
    if (!mcpEnabled() || (!aiPlayerIos[who] && !humanIoMirror[who])) return;
    try {
      const snapshot = buildBridgeSnapshot(who, pendingEffects);
      await postBridgeJson(`/api/mcp/${who}/sync`, { snapshot });
    } catch (e) {
      console.warn(`[MCP] Failed to sync snapshot for player ${who}`, e);
    }
  };

  const reportCommandResult = async (who: Who, id: string, success: boolean, message?: string) => {
    try {
      await postBridgeJson(`/api/mcp/${who}/command-result`, { id, success, message });
    } catch (e) {
      console.warn(`[MCP] Failed to report command result for player ${who}`, e);
    }
  };

  const reportIoError = async (ioError: { who: number | null; message: string; phase: string | null; pendingMethod: string | null }) => {
    try {
      const targetWho = ioError.who === 0 || ioError.who === 1 ? ioError.who : 0;
      await postBridgeJson(`/api/mcp/${targetWho}/io-error`, ioError);
    } catch (e) {
      console.warn("Failed to report MCP io error", e);
    }
  };

  /**
   * Push an explicit game-over signal to a single AI player's bridge.
   * Called once per AI player when the underlying Game reaches its
   * `gameEnd` phase. This complements the implicit signal embedded in the
   * synced snapshot (gamePhase / winner) by atomically marking the bridge
   * as game-over + attaching the final result, so the AI's next
   * `wait_for_my_turn` poll (or any in-flight action tool) can short-circuit
   * immediately instead of waiting for the 1.2s periodic sync or parsing
   * protobuf phase enum values.
   */
  const pushGameOverSignal = async (who: Who, winner: number | null) => {
    if (!mcpEnabled() || (!aiPlayerIos[who] && !humanIoMirror[who])) return;
    try {
      await postBridgeJson(`/api/mcp/${who}/game-over`, { winner });
    } catch (e) {
      console.warn(`[MCP] Failed to push game-over signal for player ${who}`, e);
    }
  };

  const pollNextCommand = async (who: Who) => {
    if (!mcpEnabled()) return;
    const aiIo = aiPlayerIos[who];
    if (!aiIo) return;

    try {
      const response = await fetch(`/api/mcp/${who}/next-command`);
      if (!response.ok) return;
      const payload = (await response.json()) as { command?: PendingBridgeCommand | null };
      const command = payload?.command;
      if (!command || typeof command.id !== "string") return;

      const pendingMethod = aiIo.getPendingMethod();
      if (!pendingMethod) {
        await reportCommandResult(who, command.id, false, "No pending RPC in AI player IO");
        return;
      }
      const pendingRequest = aiIo.getPendingRpc()?.request?.request ?? null;
      if (command.method !== pendingMethod) {
        await reportCommandResult(who, command.id, false,
          `Pending RPC is '${pendingMethod}', command is '${command.method}'`);
        return;
      }

      const payloadValidation = validateBridgePayload(command.method, command.payload);
      if (!payloadValidation.ok) {
        await reportCommandResult(who, command.id, false, payloadValidation.reason);
        return;
      }

      if (command.method === "action") {
        const actionValidation = validatePendingActionPayload(pendingRequest, command.payload);
        if (!actionValidation.ok) {
          await reportCommandResult(who, command.id, false, "stale action payload");
          return;
        }
      }
      if (command.method === "selectCard") {
        const selectCardValidation = validatePendingSelectCardPayload(pendingRequest, command.payload);
        if (!selectCardValidation.ok) {
          await reportCommandResult(who, command.id, false, "stale selectCard payload");
          return;
        }
      }

      const pendingRpcForLog = aiIo.getPendingRpc();
      const pendingRequestForLog = pendingRpcForLog?.request?.request ?? null;

      const applied = aiIo.respondToRpc(toRpcResponseEnvelope(command.method, command.payload) as any);
      if (!applied) {
        await reportCommandResult(who, command.id, false, "Failed to apply command payload");
        return;
      }

      const logText = formatAiCommand(command.method, command.payload, pendingRequestForLog);
      // 记下这次决策的编号与文本：之后产生的日志条目都会带上它，回放里即可
      // 看到「哪一方、按哪个候选编号、做了什么」。
      pendingDecision = buildDecisionMark(who, command, pendingRequestForLog);
      setAiLogs((prev) => [...prev.slice(-19), { who, text: logText, time: Date.now() }]);

      stateListener.registerCommandExecution();
      await reportCommandResult(who, command.id, true, "Command applied");
      await syncBridgeSnapshot(who);
    } catch (e) {
      console.warn(`[MCP] Failed to poll command for player ${who}`, e);
    }
  };

  const disconnectBridge = async () => {
    if (!mcpEnabled()) return;
    for (const who of bridgeSyncPlayers()) {
      try { await postBridgeJson(`/api/mcp/${who}/disconnect`, {}); } catch (e) { /* ignore */ }
    }
  };

  const pause = async (state: GameState, mutations: unknown, canResume: boolean) => {
    const typedMutations = Array.isArray(mutations) ? (mutations as Mutation[]) : [];
    if (game !== null) {
      // 保存增量：查看历史时用来还原「这一步发生了什么」，导出日志时也会带上。
      // 同时把当前生效的 AI 决策记号贴在这一条上 —— 回放时即可看到
      // 「这一步是哪一方按哪个候选编号决定的」。
      const decision = pendingDecision ?? void 0;
      setStateLog((logs) => [...logs, { state, canResume, mutations: typedMutations, decision }]);
    }
    if (mcpEnabled()) {
      effectTracker.feed(typedMutations, canResume, state.phase, state.roundNumber, state.currentTurn);
      stateListener.onPause(state, typedMutations, canResume);
      const pendingEffects = effectTracker.takeSegments();
      // Sync the regular snapshot for every bridged side (AI + human mirror) —
      // this carries the final board state, phase, and (now) the
      // gameOver/winner fields.
      await Promise.all(bridgeSyncPlayers().map((who) => syncBridgeSnapshot(who, pendingEffects)));

      // When the game has just ended, additionally push a dedicated
      // game-over signal to both AI players. This is the "direct send"
      // path: it atomically marks each bridge as game-over + attaches the
      // final result, so the AI's polling loop (or any in-flight action
      // tool that re-checks status) receives the end-of-game notification
      // on its very next poll rather than relying on snapshot staleness
      // detection or protobuf phase-enum parsing.
      if (state.phase === "gameEnd") {
        const winner = state.winner === 0 || state.winner === 1 ? state.winner : null;
        await Promise.all(bridgeSyncPlayers().map((who) => pushGameOverSignal(who, winner)));
      }
    }
  };

  const onGameError = (e: unknown, from?: Game) => {
    if (!from || from === game) {
      console.error(e);
      alert(`游戏出现了内部错误！请点击主窗口下方"导出日志"按钮生成日志文件，并反馈至 GitHub Issue，thanks~\n${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const createGame = (state?: GameState) => {
    if (!state) {
      const deck0 = DEFAULT_ASSETS_MANAGER.decode(props.deck0);
      const deck1 = DEFAULT_ASSETS_MANAGER.decode(props.deck1);
      state = Game.createInitialState({
        decks: [deck0, deck1],
        data: getData(props.version),
        versionBehavior: props.version,
      });
    }
    const currentGame = new Game(state);
    currentGame.onPause = pause;
    currentGame.onIoError = (e) => {
      const pendingMethod = aiPlayerIos[e.who ?? 0]?.getPendingMethod() ?? null;
      void reportIoError({ who: e.who, message: e.message || "Unknown IoError", phase: currentGame.state?.phase ?? null, pendingMethod });
      console.error("[MCP][IoError]", { who: e.who, message: e.message, phase: currentGame.state?.phase, pendingMethod });
    };

    stateListener.reset();

    if (mcpEnabled()) {
      // 观战：双方都是 AI 时人类只是观众，把 UI 客户端的 oppController 打开，
      // 并把「另一方」（先手 P0）的通知喂进去 —— 单块棋盘因此同时显示双方手牌与
      // 骰子。机制与对战平台观战完全一致（web-ui-core 的 OppChessboardController）。
      const spectatorIo = bothAi() ? uiIo.oppController.open() : null;
      // Assign player IOs based on configuration
      for (const who of [0, 1] as Who[]) {
        const isAi = (who === 0 ? p0isAi() : p1isAi());
        if (isAi) {
          const aiIo = new AIClientPlayerIO();
          // Wrap rpc to immediately sync bridge snapshot when the game engine
          // initiates an RPC. The game engine calls both players' rpc() simultaneously
          // via Promise.all, but onPause has already fired before the RPCs are initiated.
          // Without this sync, the bridge snapshot would only be updated by the periodic
          // timer (1200ms), which can be throttled to 60s in background browser tabs,
          // causing MCP wait_for_my_turn to time out at 15s.
          const origRpc = aiIo.rpc.bind(aiIo);
          aiIo.rpc = async (request) => {
            const promise = origRpc(request);
            // pendingRpc is set synchronously inside the Promise constructor.
            // Await the sync so the bridge snapshot reflects hasPendingRpc=true
            // before wait_for_my_turn polls — avoids a race where the MCP server
            // polls status before the snapshot update completes.
            await syncBridgeSnapshot(who).catch((e) =>
              console.warn(`[MCP] Failed to sync snapshot after rpc for player ${who}`, e),
            );
            return promise;
          };
          aiPlayerIos[who] = aiIo;
          currentGame.players[who].io = aiIo;
          // When both players are AI, the chessboard UI never receives
          // game state updates because uiIo is not connected to any player.
          // Forward notifications from player 1's AI IO to uiIo for display.
          if (who === 1 && bothAi()) {
            const origNotify = aiIo.notify.bind(aiIo);
            aiIo.notify = (notification) => {
              origNotify(notification);
              uiIo.notify(cloneForSpectator(notification));
            };
          }
          // 观战：后手的棋盘 + 先手的 oppController 馈流 = 双方可见
          if (who === 0 && spectatorIo !== null) {
            const origNotify = aiIo.notify.bind(aiIo);
            aiIo.notify = (notification) => {
              origNotify(notification);
              spectatorIo.notify(cloneForSpectator(notification));
            };
          }
        } else {
          aiPlayerIos[who] = null;
          // Human player: use childIo for player 0 (popup), uiIo for player 1 (main)
          const humanIo: CancellablePlayerIO = who === 0 ? childIo : uiIo;
          // 人类侧的只读镜像：包装一层记录本侧视角，供桥发布。
          //
          // 刻意**包装而非改写** humanIo：childIo / uiIo 是跨局复用的单例，
          // 就地改写 notify / rpc 会在重开一局时被重复包裹，回调层层叠加。
          // 包装器只旁路**记录**（不消费、不改写响应），决策语义原样透传给 UI。
          let mirrorPendingRpc: unknown = null;
          let mirrorPendingMethod: string | null = null;
          let mirrorLatestNotification: unknown = null;
          humanIoMirror[who] = {
            getPendingRpc: () => mirrorPendingRpc as ReturnType<HumanIoMirror["getPendingRpc"]>,
            getPendingMethod: () => mirrorPendingMethod,
            getLatestNotification: () => mirrorLatestNotification as ReturnType<HumanIoMirror["getLatestNotification"]>,
          };
          // 人类自己决策：清掉上一条 AI 决策记号，别把 AI 的编号贴到人的操作上。
          const humanIoWrapper: CancellablePlayerIO = {
            notify: (notification) => {
              mirrorLatestNotification = notification ?? null;
              return humanIo.notify(notification);
            },
            rpc: async (request) => {
              pendingDecision = null;
              // 与 AIClientPlayerIO.PendingRpc 同形状：外面包一层 `{ request }`。
              // buildBridgeSnapshot 读的是 `pendingRpc.request.request`，少这层
              // 会让桥拿到 pendingMethod 却有 pendingRequest=null。
              mirrorPendingRpc = request ? { request } : null;
              mirrorPendingMethod = request?.request?.$case ?? null;
              // 人类提交决策后清空待决策读数：桥随之回到"该侧无待办"。
              // 用 finally 保证 UI 侧抛错时镜像不残留一个假待办。
              try {
                return await humanIo.rpc(request);
              } finally {
                mirrorPendingRpc = null;
                mirrorPendingMethod = null;
              }
            },
            cancelRpc: () => humanIo.cancelRpc?.(),
          };
          currentGame.players[who].io = humanIoWrapper;
        }
      }
    } else {
      aiPlayerIos[0] = null;
      aiPlayerIos[1] = null;
      currentGame.players[0].io = childIo;
      currentGame.players[1].io = uiIo;
    }

    return currentGame;
  };

  const startGame = async () => {
    try {
      if (!mcpEnabled()) await showPopup();
      const initialGame = createGame();
      game = initialGame;
      if (mcpEnabled()) {
        for (const who of bridgeSyncPlayers()) {
          await syncBridgeSnapshot(who);
        }
      }
      initialGame.start().catch((e) => onGameError(e, initialGame));
    } catch (e) {
      onGameError(e);
    }
  };

  const resumeGame = async () => {
    if (!mcpEnabled()) await showPopup();
    const logs = stateLog().slice(0, viewingLogIndex() + 1);
    childIo.cancelRpc?.();
    uiIo.cancelRpc?.();
    for (const who of aiPlayers()) aiPlayerIos[who]?.cancelRpc?.();
    game?.terminate();

    const latestState = logs[logs.length - 1];
    const newGame = createGame(latestState.state);
    game = newGame;
    if (mcpEnabled()) {
      for (const who of bridgeSyncPlayers()) {
        await syncBridgeSnapshot(who);
      }
    }
    newGame.start().catch((e) => onGameError(e, newGame));
    setStateLog(logs);
    setViewingLogIndex(-1);
    setFromImport(false);
  };

  const childGiveUpHandler = (e: MessageEvent) => {
    const { data } = e;
    if (typeof data !== "object" || data === null) return;
    if (data.giTcg !== "1.0") return;
    if (!("method" in data)) return;
    if (data.method === "giveUp") game?.giveUp(CHILD_WHO);
  };

  let detailDialog!: HTMLDialogElement;
  const [detailLog, setDetailLog] = createSignal<readonly DetailLogEntry[]>([]);
  const showDetail = () => { setDetailLog(game?.detailLog ?? []); detailDialog.showModal(); detailDialog.scrollIntoView({ block: "end" }); };
  const closeDetail = () => { detailDialog.close(); setDetailLog([]); };

  onMount(async () => {
    window.addEventListener("beforeunload", () => popupWindow()?.close());
    window.addEventListener("message", childGiveUpHandler);

    if (mcpEnabled()) {
      // PRE-SYNC: push deck info to bridge BEFORE starting the game loop
      // and BEFORE the periodic timers fire.  Without this, agents that
      // query get_player{N}_deck before the first sync will receive
      // "Deck info not available".  Agents start asynchronously (OpenCode
      // processes) so there is always a window where the snapshot has not
      // been populated yet.
      for (const who of bridgeSyncPlayers()) {
        await syncBridgeSnapshot(who);
      }

      // 命令轮询只给 AI 侧：人类侧的决策由 UI 提交，桥不代落子。
      for (const who of aiPlayers()) {
        commandPollTimers.push(window.setInterval(() => {
          pollNextCommand(who).catch((e) => console.warn(e));
        }, MCP_COMMAND_POLL_INTERVAL_MS));
      }
      // 状态发布两侧都要：否则人类侧快照冻结（陈旧手牌与陈旧待决策）。
      for (const who of bridgeSyncPlayers()) {
        snapshotSyncTimers.push(window.setInterval(() => {
          syncBridgeSnapshot(who).catch((e) => console.warn(e));
        }, MCP_SYNC_INTERVAL_MS));
      }
    }

    if (Array.isArray(props.logs)) {
      setStateLog(props.logs);
      // 与普通本地模拟保持一致：导入日志后先停在最后一刻，
      // 需要从头看时用导航条的「⏮ 开局」一键回到开局。
      setViewingLogIndex(props.logs.length - 1);
      setFromImport(true);
    } else {
      await startGame();
    }
  });

  onCleanup(() => {
    window.removeEventListener("message", childGiveUpHandler);
    for (const t of commandPollTimers) window.clearInterval(t);
    for (const t of snapshotSyncTimers) window.clearInterval(t);
    uiIo.oppController.close();
    disconnectBridge().catch((e) => console.warn(e));
  });

  return (
    <div class={bothAi() ? "ai-battle-mode" : ""}>
      <Show
        when={viewingState()}
        fallback={
          <>
            <div class="title-row">
              <span class="title">后手方棋盘</span>
              <button disabled={stateLog().length <= 1} onClick={enableLog}>查看历史</button>
            </div>
            <Chessboard
              autoHeight={bothAi() ? false : undefined}
              spectatorMode={bothAi()}
            />
          </>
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
                <Show when={viewingLogIndex() <= maxLogIndex() && state().canResume}>
                  <button onClick={resumeGame}>从此处继续</button>
                </Show>
                <button
                  onClick={promptPlayerLabels}
                  title="设置双方「用的是哪棵决策树」标签（显示在棋盘玩家名位置）"
                >
                  🏷 决策树标签
                </button>
              </div>
              <ReplayNav
                logs={stateLog()}
                index={viewingLogIndex()}
                onSeek={setViewingLogIndex}
              >
                <button
                  classList={{ "replay-nav-toggle--on": spectating() }}
                  onClick={() => setSpectating((value) => !value)}
                  title="观战模式：单块棋盘同时显示双方手牌与骰子"
                >
                  👁 观战模式
                </button>
                <button
                  onClick={() => setViewingWho((i) => (1 - i) as Who)}
                  title={
                    spectating()
                      ? "切换棋盘朝向：把先手 / 后手换到下方（观战时双方信息都在同一块棋盘上）"
                      : "切换查看先手 / 后手方的棋盘"
                  }
                >
                  👁 切换玩家
                </button>
                <button disabled={fromImport()} onClick={() => setViewingLogIndex(-1)}>返回游戏</button>
              </ReplayNav>
              <Show when={frame()}>
                {(current) => (
                  <StandaloneChessboard
                    class="grayscale"
                    who={viewingWho()}
                    state={current().state}
                    previousState={current().previousState}
                    mutations={current().mutations}
                    history={current().history}
                    assetsManager={LOCAL_ASSETS_MANAGER}
                    autoHeight={bothAi() ? false : undefined}
                    spectatorMode={spectating()}
                    opp={spectating() ? SPECTATOR_OPP : null}
                    myPlayerInfo={{ name: playerLabel(viewingWho()) }}
                    oppPlayerInfo={{
                      name: playerLabel(viewingWho() === 0 ? 1 : 0),
                    }}
                  />
                )}
              </Show>
            </>
          );
        }}
      </Show>
      <button disabled={stateLog().length === 0} onClick={exportLog}>导出日志</button>
      <button onClick={showDetail}>显示细节</button>
      <Show when={mcpEnabled() && !bothAi()}>
        <div style={{ "margin-top": "10px", padding: "10px", "background-color": "#f0f0f0", "border-radius": "5px" }}>
          <strong>MCP 模式已启用</strong>
          <div>先手 (Player 0): {p0isAi() ? "AI" : "用户"}</div>
          <div>后手 (Player 1): {p1isAi() ? "AI" : "用户"}</div>
        </div>
      </Show>
      <Show when={bothAi()}>
        <div class="ai-battle-hud">
          <div class="ai-hud-column">
            <div class="ai-hud-header">P0 先手 AI</div>
            <div class="ai-hud-logs">
              <For each={aiLogs().filter((l) => l.who === 0).slice(-5)}>
                {(log) => <div class="ai-hud-log">{log.text}</div>}
              </For>
            </div>
          </div>
          <div class="ai-hud-column">
            <div class="ai-hud-header">P1 后手 AI</div>
            <div class="ai-hud-logs">
              <For each={aiLogs().filter((l) => l.who === 1).slice(-5)}>
                {(log) => <div class="ai-hud-log">{log.text}</div>}
              </For>
            </div>
          </div>
        </div>
      </Show>
      <dialog ref={detailDialog!}>
        <DetailLogViewer logs={detailLog()} />
        <button onClick={closeDetail}>关闭</button>
      </dialog>
    </div>
  );
}
