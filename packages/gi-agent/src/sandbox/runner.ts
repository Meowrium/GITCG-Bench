/**
 * SandboxRunner — Batch game runner using @gi-tcg/core Game class directly.
 *
 * Runs headless games between two PlayerIO implementations for:
 * - Self-play data collection
 * - Strategy evaluation (win-rate benchmarking)
 * - Regression testing of scoring changes
 *
 * Games run in the main thread (Worker Threads can be added later for
 * parallelism, but single-threaded perf is typically sufficient).
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CORE_VERSION, CURRENT_VERSION, Game, serializeGameStateLog } from "@gi-tcg/core";
import type { GameState, GameStateLogEntry, Mutation, PlayerIO, Version } from "@gi-tcg/core";
import type { DeckConfig, GameSeedDerivation } from "@gi-tcg/core";
import type { GameData } from "@gi-tcg/core";
import type { RpcRequest } from "@gi-tcg/typings";
import type { PolicyPlayerGameContext } from "../runtime/io/policy-player-io.js";
import { deriveGameSeeds } from "@gi-tcg/core";
import { decksWithDerivation } from "./seeded-game.js";
import {
  attachEmChannel,
  createEmChannelColumns,
  type EmBatch,
  type SerializedEmChannel,
} from "./em-channel.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * action RPC 权威状态 sidecar 的 schema（F1 日志方案 E，见 F1-LOG-DECISION）。
 *
 * 为什么需要它：暂停点 `onPause` 记录的状态是回合初始化**之前**的状态，而 action RPC
 * 发生在 `onActionPhase` / `canCharged` / `onBeforeAction` **之后**（t22 证据：seq 6 差 2
 * 个叶子、seq 11 差 13 个）。旧 `game_state_log.json` 因此不含 RPC 时刻状态，且它的
 * `state + mutations` 配对不能被动。sidecar 只记录**纯状态快照**：
 * `snapshotOnly: true` 声明空 mutations 不表示转移，不可用于 replay / attribution。
 */
export const ACTION_RPC_STATE_SCHEMA = "search-behavior-action-rpc-states/1" as const;

export interface ActionRpcStateFrame {
  side: 0 | 1;
  /**
   * 该侧从零开始、连续递增的 action RPC 序号。
   *
   * 与 trace 的对应：该侧第 n 个 `method=action` 条目 ←→ `actionOrdinal = n`（不含
   * chooseActive / switchHands / rerollDice / selectCard）。
   */
  actionOrdinal: number;
}

export interface ActionRpcStateSidecar {
  schemaVersion: typeof ACTION_RPC_STATE_SCHEMA;
  /** 数据/机制版本（与旧 `game_state_log.json` 的 `gv` 同源）。 */
  gameVersion: Version;
  /** core 序列化版本（= `serializeGameStateLog().v`）。 */
  coreVersion: string;
  /** 声明：纯状态快照，空 mutations 不代表转移，不能当转移日志用。 */
  snapshotOnly: true;
  /** `frames[i]` 与 `serialized.log[i]` 一一对应。 */
  frames: ActionRpcStateFrame[];
  /** 由现有 `serializeGameStateLog` 产出的独立快照（只含状态，不含 mutation）。 */
  serialized: ReturnType<typeof serializeGameStateLog>;
}

/**
 * 组装并校验 sidecar（帧完整性失败 ⇒ 抛错让新批次失败，绝不用旧暂停补齐）。
 */
function buildActionRpcStateSidecar(input: {
  frames: readonly ActionRpcStateFrame[];
  states: readonly GameState[];
  gameVersion: Version;
}): ActionRpcStateSidecar {
  const { frames, states, gameVersion } = input;
  if (frames.length !== states.length) {
    throw new Error(
      `[action-rpc-states] frame/state count mismatch: ${frames.length} frames vs ${states.length} states`,
    );
  }
  // 每侧 ordinal 必须从 0 连续递增（采集即校验，避免"缺帧但看着正常"）
  for (const side of [0, 1] as const) {
    let expected = 0;
    for (const frame of frames) {
      if (frame.side !== side) continue;
      if (frame.actionOrdinal !== expected) {
        throw new Error(
          `[action-rpc-states] side ${side} ordinal gap: expected ${expected}, got ${frame.actionOrdinal}`,
        );
      }
      expected += 1;
    }
  }
  let serialized: ReturnType<typeof serializeGameStateLog>;
  try {
    serialized = serializeGameStateLog(
      states.map((state) => ({ state, canResume: false, mutations: [] })),
    );
  } catch (error) {
    throw new Error(
      `[action-rpc-states] serializeGameStateLog failed: ${(error as Error).message}`,
    );
  }
  if (serialized.log.length !== frames.length) {
    throw new Error(
      `[action-rpc-states] serialized frame count mismatch: ${serialized.log.length} vs ${frames.length}`,
    );
  }
  return {
    schemaVersion: ACTION_RPC_STATE_SCHEMA,
    gameVersion,
    coreVersion: serialized.v,
    snapshotOnly: true,
    frames: [...frames],
    serialized,
  };
}

export interface RunConfig {
  /** Decks for both players. */
  decks: readonly [DeckConfig, DeckConfig];
  /** Game data (card definitions etc). */
  data: GameData;
  /** PlayerIO factories — called fresh per game. */
  createPlayerIO: readonly [() => PlayerIO, () => PlayerIO];
  /** Number of games to run. */
  games: number;
  /** 若设置，第 i 局的随机种子 = seedBase + i（确定性复跑用）。 */
  seedBase?: number;
  /** Optional: callback after each game for progress tracking. */
  onGameComplete?: (result: GameResult, index: number) => void;
  /** Optional: save the first N games as standalone-compatible gameLog.json files. */
  replayLogCapture?: {
    directory: string;
    matchupId: string;
    maxGames: number;
    version: Version;
  };
}

export interface GameResult {
  /** Which player won: 0, 1, or null for draw/error. */
  winner: 0 | 1 | null;
  /** Total rounds played. */
  rounds: number;
  /** Elapsed time in ms. */
  elapsedMs: number;
  /** Optional path to a saved standalone-compatible replay log. */
  replayPath?: string;
}

export interface BatchResult {
  /** Total games run. */
  total: number;
  /** Wins for player 0. */
  winsP0: number;
  /** Wins for player 1. */
  winsP1: number;
  /** Draws or errors. */
  draws: number;
  /** Win rate of player 0. */
  winRateP0: number;
  /** Average rounds per game. */
  avgRounds: number;
  /** Average game duration in ms. */
  avgElapsedMs: number;
  /** Individual results. */
  results: GameResult[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Runner
// ─────────────────────────────────────────────────────────────────────────────

export class SandboxRunner {
  /**
   * Run a single headless game.
   */
  async runOne(
    decks: readonly [DeckConfig, DeckConfig],
    data: GameData,
    ios: readonly [PlayerIO, PlayerIO],
    options?: {
      captureReplay?: boolean;
      replayVersion?: Version;
      /** 开局机制行为版本（CreateInitialStateConfig.versionBehavior，接受 Version 字符串）；
          缺省不传 = CURRENT_VERSION，与现状完全一致。 */
      versionBehavior?: Version;
      /** 固定随机性：由 raw seed 按域派生 dice（randomSeed）与两副牌 shuffleSeed（见 seeded-game.ts） */
      seed?: number;
      /**
       * 已算好的派生清单（可选；缺省时由 `seed` 派生）。batch 层先算一次再传入，
       * 保证 trace/summary 记录的值与本局实际使用的值逐字相同。
       */
      seedDerivation?: GameSeedDerivation;
      /**
       * EM 归档通道（additive、缺省关）：只读 tee 0 号侧的 `PlayerIO.notify`，把
       * `ExposedMutation` 流按暂停点切段落进 `game_state_log.json` 的并列字段 `x`
       * （+ 顶层 `xs`）。见 `./em-channel.ts` 的口径注释。
       * 仅在 `captureReplay` 同时为真时生效（通道附着在 state log 产物上）。
       */
      captureEmChannel?: boolean;
      /**
       * F1 日志方案 E（F1-LOG-DECISION）：**默认关**。开启时包装两侧 IO，在转发每个
       * action RPC **之前**记录该时刻的权威 `game.state`（`side` + 从零连续的
       * `actionOrdinal`），产物为独立 sidecar（`game_action_state_log.json`，由
       * batch-runner 落盘）。不调用 notify/pause，不产生 mutation、随机数或规则求值，
       * 不改变 `latestState`、动作选择与旧 `game_state_log.json`。
       */
      captureActionRpcStates?: boolean;
      /** Optional read-only pause observer (used by live-bridge to sync snapshots/effects). */
      onPause?: (state: GameState, mutations: readonly Mutation[], canResume: boolean) => void | Promise<void>;
      /** Optional IO error observer (does not alter default swallow/capture semantics). */
      onIoError?: (info: { who?: number; message?: string; phase?: string | null }) => void;
      /** Optional lifecycle hook invoked right before `game.start()`. */
      onGameCreated?: (game: Game) => void;
    },
  ): Promise<GameResult & {
    replayLogJson?: ReturnType<typeof serializeGameStateLog> & { gv: Version; xs?: SerializedEmChannel };
    seedDerivation?: GameSeedDerivation;
    /** 开启 `captureActionRpcStates` 时给出的权威 RPC 状态 sidecar（独立产物）。 */
    actionRpcStatesJson?: ActionRpcStateSidecar;
  }> {
    const start = performance.now();
    const stateLog: GameStateLogEntry[] = [];
    if (options?.captureEmChannel === true && options?.captureReplay !== true) {
      // 通道寄生在 state log 产物上：没有产物就没有落点，宁可开跑前报错也不静默关闭
      throw new Error("[em-channel] captureEmChannel 需要 captureReplay 同时为真（通道附着在 state log 产物上）");
    }
    // 通道批与 stateLog 逐条对齐（同一 onPause 内同步 push，索引恒等）
    const emChannel = options?.captureReplay && options?.captureEmChannel
      ? createEmChannelColumns()
      : null;
    const emBatches: (EmBatch | null)[] = [];

    const derivation = options?.seedDerivation
      ?? (options?.seed !== undefined ? deriveGameSeeds(options.seed) : undefined);
    const seededDecks = derivation !== undefined
      ? decksWithDerivation(decks, derivation)
      : decks;
    const initialState = Game.createInitialState({
      decks: seededDecks,
      data,
      ...(derivation !== undefined ? { randomSeed: derivation.seeds.dice } : {}),
      ...(options?.versionBehavior !== undefined ? { versionBehavior: options.versionBehavior } : {}),
    });

    const game = new Game(initialState);
    const gameContext: PolicyPlayerGameContext = {
      data,
      stateProvider: () => game.state,
    }
    if (options?.captureReplay || options?.onPause) {
      game.onPause = async (state, mutations, canResume) => {
        if (options?.captureReplay) {
          // P0-1 写入端补采（WP2）：mutations 一并进 state log（序列化为 `e` 字段）。
          // 纯写入端：只落盘，不触碰任何决策路径（PlanPlayerIO.notify 仍只读 state）。
          stateLog.push({ state, canResume, mutations });
          // EM 通道（可选）：取走本暂停区间内 tee 到的 EM 批，与上面这条条目**同索引**对齐
          if (emChannel !== null) emBatches.push(emChannel.takeBatch());
        }
        if (options?.onPause) {
          await options.onPause(state, mutations, canResume);
        }
      };
    }
    attachGameContextIfSupported(ios[0], gameContext)
    attachGameContextIfSupported(ios[1], gameContext)
    // F1 日志方案 E：默认关 ⇒ 不包装、零开销；开启时只读 `game.state`，不碰 notify/pause。
    const captureActionRpcStates = options?.captureActionRpcStates === true;
    // 采集开启时把"策略 IO 抛错"从"静默记一负"升级为**批次失败**（F1-LOG-DECISION §5.5：
    // IO 抛错不得用旧暂停补齐，也不得让新实验批悄悄产出一个伪造的败局）。
    // 只挂记录钩子、不改变引擎的收尾流程；对局返回后在下面抛错让 runOne 失败。
    // 仅 capture 开启时生效 ⇒ 默认关闭的既有行为（吞错记负）逐字不变。
    let capturedIoError: Error | null = null;
    if (captureActionRpcStates || options?.onIoError) {
      game.onIoError = (error) => {
        if (captureActionRpcStates) {
          capturedIoError = error instanceof Error ? error : new Error(String(error));
        }
        options?.onIoError?.({
          who: (error as { who?: number })?.who,
          message: error instanceof Error ? error.message : String(error),
          phase: game.state?.phase ?? null,
        });
      };
    }
    const actionRpcFrames: ActionRpcStateFrame[] = [];
    const actionRpcStates: GameState[] = [];
    const actionRpcOrdinals: [number, number] = [0, 0];
    const wrapForActionRpcCapture = (io: PlayerIO, side: 0 | 1): PlayerIO => {
      if (!captureActionRpcStates) return io;
      return new Proxy(io, {
        get(target, property) {
          if (property === "rpc") {
            return (request: RpcRequest) => {
              if (request.request?.$case === "action") {
                // 必须在**转发前**取状态：这就是本次决策的权威 GameState。
                // 只读引用（GameState 不可变），不 notify / 不 pause / 不求值。
                actionRpcFrames.push({ side, actionOrdinal: actionRpcOrdinals[side] });
                actionRpcOrdinals[side] += 1;
                actionRpcStates.push(game.state);
              }
              return target.rpc(request);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    // 通道 tee 在 attachGameContext 之后包一层：被包装对象的附加成员已在原位注入
    game.players[0].io = wrapForActionRpcCapture(emChannel === null ? ios[0] : emChannel.tee(ios[0]), 0);
    game.players[1].io = wrapForActionRpcCapture(ios[1], 1);

    options?.onGameCreated?.(game);

    const winner = await game.start();
    const elapsed = performance.now() - start;
    if (capturedIoError !== null) {
      throw new Error(
        `[action-rpc-states] policy IO error during capture (batch must fail, no fallback to old pauses): ${(capturedIoError as Error).message}`,
      );
    }
    // 帧完整性/序列化失败一律抛错 ⇒ 新实验批次失败（绝不用旧暂停日志补齐）
    const actionRpcStatesJson = captureActionRpcStates
      ? buildActionRpcStateSidecar({
          frames: actionRpcFrames,
          states: actionRpcStates,
          gameVersion: options?.replayVersion ?? CURRENT_VERSION,
        })
      : undefined;

    return {
      winner: winner as 0 | 1 | null,
      rounds: game.state.roundNumber ?? 0,
      elapsedMs: Math.round(elapsed),
      ...(derivation !== undefined ? { seedDerivation: derivation } : {}),
      // sidecar 是**独立产物**：不附加到 replayLogJson，避免既有 replay 读取器看到新字段
      ...(actionRpcStatesJson !== undefined ? { actionRpcStatesJson } : {}),
      ...(options?.captureReplay
        ? {
            replayLogJson: emChannel === null
              ? {
                  ...serializeGameStateLog(stateLog),
                  gv: options.replayVersion ?? CURRENT_VERSION,
                }
              : attachEmChannel(
                  {
                    ...serializeGameStateLog(stateLog),
                    gv: options.replayVersion ?? CURRENT_VERSION,
                  },
                  emBatches,
                  emChannel,
                  // 最后一个暂停点之后仍送达的 EM（正常 0；非 0 时单列，不混入批）
                  emChannel.takeTrailing(),
                  CURRENT_VERSION,
                ),
          }
        : {}),
    };
  }

  /**
   * Run a batch of games and aggregate statistics.
   */
  async runBatch(config: RunConfig): Promise<BatchResult> {
    const results: GameResult[] = [];
    let winsP0 = 0;
    let winsP1 = 0;
    let draws = 0;
    let totalRounds = 0;
    let totalMs = 0;

    for (let i = 0; i < config.games; i++) {
      const io0 = config.createPlayerIO[0]();
      const io1 = config.createPlayerIO[1]();

      const shouldCaptureReplay = i < (config.replayLogCapture?.maxGames ?? 0);
      const result = await this.runOne(config.decks, config.data, [io0, io1], {
        captureReplay: shouldCaptureReplay,
        replayVersion: config.replayLogCapture?.version,
        ...(config.seedBase !== undefined ? { seed: config.seedBase + i } : {}),
      });
      let replayPath: string | undefined;
      if (shouldCaptureReplay && result.replayLogJson && config.replayLogCapture) {
        const matchupDir = join(
          config.replayLogCapture.directory,
          sanitizePathSegment(config.replayLogCapture.matchupId),
        );
        await mkdir(matchupDir, { recursive: true });
        replayPath = join(
          matchupDir,
          `game-${String(i + 1).padStart(4, "0")}-${formatWinner(result.winner)}.json`,
        );
        await writeFile(replayPath, `${JSON.stringify(result.replayLogJson)}\n`, "utf8");
      }

      const publicResult: GameResult = {
        winner: result.winner,
        rounds: result.rounds,
        elapsedMs: result.elapsedMs,
        ...(replayPath ? { replayPath } : {}),
      };
      results.push(publicResult);

      if (publicResult.winner === 0) winsP0++;
      else if (publicResult.winner === 1) winsP1++;
      else draws++;

      totalRounds += publicResult.rounds;
      totalMs += publicResult.elapsedMs;

      config.onGameComplete?.(publicResult, i);
    }

    const total = config.games;
    return {
      total,
      winsP0,
      winsP1,
      draws,
      winRateP0: total > 0 ? winsP0 / total : 0,
      avgRounds: total > 0 ? totalRounds / total : 0,
      avgElapsedMs: total > 0 ? totalMs / total : 0,
      results,
    };
  }
}

function sanitizePathSegment(value: string): string {
  return value.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}

function formatWinner(winner: 0 | 1 | null): string {
  if (winner === 0) return "p0";
  if (winner === 1) return "p1";
  return "draw";
}

function attachGameContextIfSupported(
  io: PlayerIO,
  context: PolicyPlayerGameContext,
) {
  const candidate = io as PlayerIO & {
    attachGameContext?: (context: PolicyPlayerGameContext) => void
  }
  candidate.attachGameContext?.(context)
}
