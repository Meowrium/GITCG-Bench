// Copyright (C) 2025 Guyutongxue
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

import type { PbExposedMutation, PbGameState } from "@gi-tcg/typings";
import { createMemo, splitProps, untrack, type ComponentProps } from "solid-js";
import { Chessboard, type ChessboardData } from "./components/Chessboard";
import type { PlayerInfo } from "./client";
import type { OppInfo } from "./opp";
import { translations, UiContext, type Locale } from "./hooks/context";
import { parseMutations } from "./mutations";
import {
  type AssetsManager,
  DEFAULT_ASSETS_MANAGER,
} from "@gi-tcg/assets-manager";
import { updateHistory, type HistoryData } from "./history/parser";
import type { HistoryBlock } from "./history/typings";
import { flatten, resolveTemplate, translator } from "@solid-primitives/i18n";

export interface StandaloneChessboardProps extends ComponentProps<"div"> {
  who: 0 | 1;
  assetsManager?: AssetsManager;
  locale?: Locale;
  state: PbGameState;
  /**
   * 上一步的状态，用于计算差值高亮；缺省时等于 `state`（不显示差异）。
   */
  previousState?: PbGameState;
  mutations: PbExposedMutation[];
  /**
   * 语义历史块（由 `updateHistory` 累积得到）。棋盘上的「历史」按钮会用它
   * 渲染历史面板；缺省时面板为空。
   */
  history?: HistoryBlock[];
  /**
   * 观战模式：隐藏交互控件、骰子面板常显。观战视角用它。
   */
  spectatorMode?: boolean;
  /**
   * 对方棋盘信息。传入后（非 null）棋盘会把对方的手牌、骰子与技能一并渲染在
   * 同一块棋盘上 —— 观战 / 回放时用它把双方信息摆在一起（与对局中的
   * `oppController` 走的是同一条渲染路径）。
   */
  opp?: OppInfo | null;
  /**
   * 双方玩家信息条上的名字/头像。AI 对局回放里用它显示「这一方用的是哪棵
   * 决策树」（由调用方决定文案）。
   */
  myPlayerInfo?: PlayerInfo;
  oppPlayerInfo?: PlayerInfo;
  autoHeight?: boolean;
}

export function StandaloneChessboard(props: StandaloneChessboardProps) {
  const [localProps, elProps] = splitProps(props, [
    "who",
    "assetsManager",
    "locale",
    "state",
    "previousState",
    "mutations",
    "history",
    "spectatorMode",
    "opp",
    "myPlayerInfo",
    "oppPlayerInfo",
    "autoHeight",
  ]);

  const getLocale = () => localProps.locale ?? "zh-CN";
  // 注意：@solid-primitives/i18n v2 的 translator 直接用「扁平化后的整串 key」
  // （如 "ui.buttonDeclareEnd"）查表，所以这里必须 flatten —— 本包的字典是嵌套的，
  // 不 flatten 的话所有 t("a.b") 都会拿到 undefined、渲染成空白。
  // client.tsx 也是这么做的。
  const dict = createMemo(() => flatten(translations[getLocale()]));
  const t = translator(dict, resolveTemplate);

  const history = createMemo<HistoryBlock[]>(() => localProps.history ?? []);

  const data = createMemo<ChessboardData>(() => {
    const parsed = parseMutations(localProps.mutations);
    const state = localProps.state;
    return {
      ...parsed,
      previousState: localProps.previousState ?? state,
      state,
    };
  });
  return (
    <UiContext.Provider
      value={{
        assetsManager: () => localProps.assetsManager ?? DEFAULT_ASSETS_MANAGER,
        locale: getLocale,
        t,
      }}
    >
      <Chessboard
        who={localProps.who}
        data={data()}
        actionState={null}
        history={history()}
        viewType="normal"
        selectCardCandidates={[]}
        doingRpc={false}
        opp={localProps.opp ?? null}
        myPlayerInfo={localProps.myPlayerInfo}
        oppPlayerInfo={localProps.oppPlayerInfo}
        spectatorMode={localProps.spectatorMode}
        autoHeight={localProps.autoHeight}
        {...elProps}
      />
    </UiContext.Provider>
  );
}
