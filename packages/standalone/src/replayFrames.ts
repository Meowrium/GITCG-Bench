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
 * 把对局日志（`GameStateLogEntry[]`）转成「可播放帧」。
 *
 * 每一帧包含：
 * - `state` / `previousState`：以查看方视角曝光的状态，供棋盘计算差值高亮；
 * - `mutations`：该步的可见增量（`exposeMutation` 已过滤掉 stepRandom /
 *   clearPhaseLogs 之类的账本类 mutation），供棋盘播放动画；
 * - `history`：累积到该步的语义历史块（`updateHistory` 的产物），即对局中
 *   那个历史面板所展示的「回合 / 行动 / 技能 → 结算摘要」。
 *
 * 关键点是**增量**：日志只增不改时（对局进行中每次 `onPause` 追加一条），
 * 只补算新增条目；只有查看方切换（👁）或日志被截断（从历史继续对局）时才
 * 从头重建。
 */

import {
  exposeMutation,
  exposeState,
  unFlattenOneof,
  type GameState,
  type GameStateLogEntry,
  type Mutation,
  type PbExposedMutation,
  type PbGameState,
} from "@gi-tcg/core";
import {
  StateRecorder,
  updateHistory,
  type HistoryBlock,
  type HistoryData,
} from "@gi-tcg/web-ui-core";

export interface ReplayFrame {
  /** 该步的棋盘状态（查看方视角，对手暗牌已隐藏） */
  readonly state: PbGameState;
  /** 上一步的棋盘状态；第一步等于 `state` */
  readonly previousState: PbGameState;
  /** 该步相对上一步的可见增量 */
  readonly mutations: PbExposedMutation[];
  /** 累积到该步的语义历史块 */
  readonly history: HistoryBlock[];
  /** 该步是否可「从此处继续」 */
  readonly resumable: boolean;
}

/**
 * 一份回放日志。**按需读取**：选中某一份时才解析它的内容。
 *
 * 之所以必须懒加载：目录选择（`webkitdirectory`）会把所选目录下**整棵树**都交给
 * 页面 —— 实测 `packages/gi-agent/output` 有 298,595 个文件。若在 `onchange` 里就
 * 逐个 `file.text()` + `JSON.parse` + 反序列化整局，主线程会被占满数分钟，界面看
 * 起来就是卡死（按钮全部无响应）。因此选目录时只建立条目（仅读 File 元数据、
 * 零 I/O），点到哪份读哪份。
 */
export interface ReplayFile {
  /** 文件名（含扩展名），用于列表里的主标题 */
  name: string;
  /**
   * 相对所选文件夹的路径，例如 `2026-08-01/决胜局.json`；单个文件导入时就是文件名。
   * 同一批日志可能散落在不同子目录下，列表按它分组、也按它排序。
   */
  path: string;
  /**
   * 元数据指纹（`文件名|体积|修改时间`）：不读内容就能判断「这份日志已经加过了」，
   * 也能把「先逐份挑文件、后选目录」的两条记录对上，从而补全相对路径。
   */
  key: string;
  /** 文件的最后修改时间（毫秒），逐份挑选拿不到目录时用来兜底区分 */
  modifiedAt: number;
  /** 文件体积（字节） */
  size: number;
  /** 原始文件句柄，供按需读取；由内存构造的条目可以没有 */
  source?: File;
  /** 解析出的日志；**尚未读取时为 `undefined`** */
  logs?: GameStateLogEntry[];
  /**
   * 该份日志自带的双方决策树标签（导出时写入顶层 `labels`）。
   * 缺省时回落到全局标签（URL 参数 / 手填），见 `playerLabel`。
   */
  labels?: Partial<Record<0 | 1, string>>;
  /** 正在读取/解析 */
  loading?: boolean;
  /** 读取或解析失败的原因 */
  error?: string;
}

/**
 * 观战用的「对方棋盘信息」空壳：观战帧里双方数据已经在同一份 state 里（见
 * `exposeSpectatorState`），这里只需要让棋盘走「对手棋盘」渲染路径 —— 它才会把
 * 对方手牌按正面、连同骰子与技能一起画在同一块棋盘上。
 *
 * 单日志回放与文件夹回放共用同一块 shell（`StandaloneParent` /
 * `ReplayFolderPlayer`），所以放在这里而不是某个组件文件里。
 */
export const SPECTATOR_OPP = {
  initiativeSkills: [],
  actionState: null,
  viewType: "normal" as const,
  selectCardCandidates: [],
};

function createHistoryData(): HistoryData {
  return { blocks: [], currentIndent: 0, recorder: new StateRecorder() };
}

/**
 * 观战帧的状态：把两方各自的曝光状态拼成一块「全知」棋盘。
 *
 * exposeState(who, state) 会按视角隐藏对方的手牌与骰子（这是 core 刻意的防作弊
 * 设计，没有全局开关）。观战视角就是把两方数据里**各自那一格**取出来拼在一起，
 * 于是单块棋盘在 spectatorMode 下同时显示双方手牌与骰子 —— 与对战平台的观战
 * 模式（web-ui-core 的 OppChessboardController）取到的是同一份信息。
 */
function exposeSpectatorState(state: GameState): PbGameState {
  const first = exposeState(0, state);
  const second = exposeState(1, state);
  return { ...first, player: [first.player[0], second.player[1]] };
}

/**
 * 观战增量的曝光视角：隐藏信息只发生在「手牌 / 牌库」这两类区域，且只有归属方
 * 看得见真实内容，因此按**被隐藏那一侧的归属方**曝光即可拿到全知版本；其余
 * mutation 两方曝光一致（who 只在手牌/牌库的隐藏判断里被用到）。
 */
function spectatorExposureWho(m: Mutation): 0 | 1 {
  const record = m as {
    target?: { who?: 0 | 1; type?: string };
    from?: { who?: 0 | 1; type?: string };
  };
  const hiddenArea = (area?: { type?: string }) =>
    area?.type === "hands" || area?.type === "pile";
  if (hiddenArea(record.from) && record.from?.who !== undefined) {
    return record.from.who;
  }
  if (hiddenArea(record.target) && record.target?.who !== undefined) {
    return record.target.who;
  }
  if (record.target?.who !== undefined) return record.target.who;
  return 0;
}

function exposeSpectatorMutation(
  m: Mutation,
): ReturnType<typeof exposeMutation> {
  const who = spectatorExposureWho(m);
  return exposeMutation(who, m) ?? exposeMutation(who === 0 ? 1 : 0, m);
}

export class ReplayFrameBuilder {
  private who: 0 | 1 | null = null;
  private spectator = false;
  private sources: readonly GameStateLogEntry[] = [];
  private frames: ReplayFrame[] = [];
  private history: HistoryData = createHistoryData();
  private previousState: PbGameState | undefined = undefined;

  /**
   * 返回累计到每条日志的帧（下标与日志下标一一对应）。返回值在同一个
   * builder 上可能被复用/原地追加，调用方应把它当作只读结果使用。
   *
   * @param spectator 观战模式：状态取两方曝光的并集（双方手牌与骰子都可见），
   *   增量按被隐藏一侧的归属方曝光。与查看方切换一样会触发整批重建。
   */
  framesFor(
    logs: readonly GameStateLogEntry[],
    who: 0 | 1,
    spectator = false,
  ): readonly ReplayFrame[] {
    if (!this.canReuse(logs, who, spectator)) {
      this.reset(who, spectator);
    }
    for (let i = this.frames.length; i < logs.length; i++) {
      this.appendFrame(logs[i], who);
    }
    this.sources = logs;
    return this.frames;
  }

  private canReuse(
    logs: readonly GameStateLogEntry[],
    who: 0 | 1,
    spectator: boolean,
  ): boolean {
    if (
      this.who !== who ||
      this.spectator !== spectator ||
      this.sources.length > logs.length
    ) {
      return false;
    }
    if (this.frames.length !== this.sources.length) {
      return false;
    }
    for (let i = 0; i < this.sources.length; i++) {
      if (this.sources[i] !== logs[i]) {
        return false;
      }
    }
    return true;
  }

  private reset(who: 0 | 1, spectator: boolean): void {
    this.who = who;
    this.spectator = spectator;
    this.sources = [];
    this.frames = [];
    this.history = createHistoryData();
    this.previousState = undefined;
  }

  private appendFrame(entry: GameStateLogEntry, who: 0 | 1): void {
    const spectator = this.spectator;
    const mutations: PbExposedMutation[] = [];
    for (const mutation of entry.mutations ?? []) {
      const exposed = spectator
        ? exposeSpectatorMutation(mutation)
        : exposeMutation(who, mutation);
      if (exposed !== null) {
        mutations.push({
          mutation: unFlattenOneof<PbExposedMutation["mutation"]>(exposed),
        });
      }
    }
    const state = spectator
      ? exposeSpectatorState(entry.state)
      : exposeState(who, entry.state);
    const previousState = this.previousState ?? state;
    updateHistory(previousState, mutations, this.history);
    this.frames.push({
      state,
      previousState,
      mutations,
      history: [...this.history.blocks],
      resumable: entry.canResume,
    });
    this.previousState = state;
  }
}
