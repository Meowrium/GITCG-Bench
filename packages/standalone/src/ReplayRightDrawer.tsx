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
import { For, Match, Show, Switch } from "solid-js";
import { ReplayJumpList } from "./ReplayJumpList";
import type { AiDecisionMark, StandaloneLogEntry } from "./replayDecisions";
import type {
  PlanTraceDetailResponse,
  PlanTraceSideDetail,
} from "./replayLibraryCore";
import type { ReplayTimeline } from "./replayTimeline";
import type { ReviewAnnotation, ReviewTag } from "./replayWorkbenchStore";

export type RightDrawerTab = "jump" | "trace" | "review";

export interface ReplayRightDrawerProps {
  open: boolean;
  pinned: boolean;
  width: number;
  tab: RightDrawerTab;
  logs: readonly GameStateLogEntry[];
  timeline: ReplayTimeline;
  stepIndex: number;
  activePath: string | null;
  traceLoading: boolean;
  traceDetail: PlanTraceDetailResponse | null;
  annotation: ReviewAnnotation;
  autoAdvanceOnTag: boolean;
  autoNextOnPlayEnd: boolean;
  onChangeTab: (tab: RightDrawerTab) => void;
  onTogglePin: () => void;
  onClose: () => void;
  onSeek: (index: number) => void;
  onToggleStar: () => void;
  onSetTag: (tag: ReviewTag) => void;
  onSetNote: (note: string) => void;
  onToggleRead: () => void;
  onToggleAutoAdvance: () => void;
  onToggleAutoNextOnPlayEnd: () => void;
  onExportJson: () => void;
  onExportCsv: () => void;
  onExportCurrentLog: () => void;
}

function SideTraceCard(props: { title: string; detail: PlanTraceSideDetail }) {
  const m = () => props.detail.meta;
  return (
    <div class="wb-trace-card">
      <div class="wb-trace-card-title">
        <span>{props.title}</span>
        <Show when={m().result}>
          <span class={`wb-mini-res wb-mini-res--${m().result}`}>
            {m().result?.toUpperCase()}
          </span>
        </Show>
      </div>
      <div class="wb-trace-kv-grid">
        <div>
          <span class="wb-kv-k">回合</span>
          <span class="wb-kv-v">{m().rounds ?? "—"}</span>
        </div>
        <div>
          <span class="wb-kv-k">种子</span>
          <span class="wb-kv-v">{m().seed ?? "—"}</span>
        </div>
        <div>
          <span class="wb-kv-k">覆盖率</span>
          <span class="wb-kv-v">
            {m().coverage !== undefined
              ? `${(m().coverage! * 100).toFixed(1)}%`
              : "—"}
          </span>
        </div>
        <div>
          <span class="wb-kv-k">Fallback</span>
          <span
            class="wb-kv-v"
            classList={{ "wb-fb-warn": (m().fallbackCount ?? 0) > 0 }}
          >
            {m().fallbackCount ?? "—"} / {m().totalDecisions ?? "—"}
          </span>
        </div>
      </div>

      <Show when={m().planId || m().opponentPolicy || m().executedLayer}>
        <div class="wb-trace-meta-lines">
          <Show when={m().planId}>
            <div>planId: {m().planId}</div>
          </Show>
          <Show when={m().executedLayer}>
            <div>layer: {m().executedLayer}</div>
          </Show>
          <Show when={m().opponentPolicy}>
            <div>opp: {m().opponentPolicy}</div>
          </Show>
        </div>
      </Show>

      <Show when={m().perMethod && Object.keys(m().perMethod!).length > 0}>
        <div class="wb-trace-subtitle">各决策阶段统计</div>
        <div class="wb-trace-methods">
          <For each={Object.entries(m().perMethod!)}>
            {([method, st]) => (
              <div class="wb-trace-method-row">
                <span>{method}</span>
                <span>
                  {st.ruleMatched}/{st.total}
                  <Show when={st.fallback > 0}>
                    <span class="wb-fb-warn"> (FB {st.fallback})</span>
                  </Show>
                </span>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={props.detail.fallbacks.length > 0}>
        <div class="wb-trace-subtitle">
          Fallback 明细 ({props.detail.fallbacks.length})
        </div>
        <div class="wb-trace-rules">
          <For each={props.detail.fallbacks.slice(0, 15)}>
            {(fb) => (
              <div class="wb-trace-fb-row">
                <span>
                  {fb.round !== undefined ? `R${fb.round}` : ""} {fb.method ?? ""}
                </span>
                <span class="wb-trace-fb-reason">
                  {fb.chosenLabel ?? fb.reason ?? "fallback"}
                </span>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={props.detail.topRuleHits.length > 0}>
        <div class="wb-trace-subtitle">高频命中规则</div>
        <div class="wb-trace-rules">
          <For each={props.detail.topRuleHits.slice(0, 8)}>
            {(r) => (
              <div class="wb-trace-rule-row">
                <span class="wb-trace-rule-name" title={r.rule}>
                  {r.rule}
                </span>
                <span class="wb-trace-rule-cnt">×{r.count}</span>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={props.detail.topRuleMisses.length > 0}>
        <div class="wb-trace-subtitle">高频前置 Miss</div>
        <div class="wb-trace-rules">
          <For each={props.detail.topRuleMisses.slice(0, 6)}>
            {(r) => (
              <div class="wb-trace-rule-row">
                <span class="wb-trace-rule-name" title={r.rule}>
                  {r.rule}
                </span>
                <span class="wb-trace-rule-cnt">×{r.count}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

export function ReplayRightDrawer(props: ReplayRightDrawerProps) {
  const decisionAt = (index: number): AiDecisionMark | undefined =>
    (props.logs[index] as StandaloneLogEntry | undefined)?.decision;

  return (
    <Show when={props.open}>
      <aside
        class="wb-drawer wb-drawer--right"
        classList={{ "wb-drawer--pinned": props.pinned }}
        style={{ width: `${props.width}px` }}
      >
        <div class="wb-drawer-head">
          <div class="wb-tabs">
            <button
              type="button"
              class="wb-tab"
              classList={{ "wb-tab--on": props.tab === "jump" }}
              onClick={() => props.onChangeTab("jump")}
            >
              跳转
            </button>
            <button
              type="button"
              class="wb-tab"
              classList={{ "wb-tab--on": props.tab === "trace" }}
              onClick={() => props.onChangeTab("trace")}
            >
              Trace
            </button>
            <button
              type="button"
              class="wb-tab"
              classList={{ "wb-tab--on": props.tab === "review" }}
              onClick={() => props.onChangeTab("review")}
            >
              审阅
            </button>
          </div>
          <div class="wb-drawer-actions">
            <button
              type="button"
              class="wb-icon-btn"
              classList={{ "wb-icon-btn--on": props.pinned }}
              title={props.pinned ? "取消固定（改为浮层不占棋盘宽度）" : "固定侧栏"}
              onClick={() => props.onTogglePin()}
            >
              📌
            </button>
            <button
              type="button"
              class="wb-icon-btn"
              title="收起右侧栏 (I)"
              onClick={() => props.onClose()}
            >
              ✕
            </button>
          </div>
        </div>

        <div class="wb-drawer-body">
          <Switch>
            <Match when={props.tab === "jump"}>
              <div class="wb-jump-wrap">
                <ReplayJumpList
                  timeline={props.timeline}
                  index={props.stepIndex}
                  onSeek={props.onSeek}
                  decisionAt={decisionAt}
                />
              </div>
            </Match>

            <Match when={props.tab === "trace"}>
              <div class="wb-trace-pane">
                <Show
                  when={!props.traceLoading}
                  fallback={<div class="wb-empty-note">正在读取 plan_trace…</div>}
                >
                  <Show
                    when={props.traceDetail?.side0 || props.traceDetail?.side1}
                    fallback={
                      <div class="wb-empty-note">
                        当前对局目录未检测到 plan_trace.json
                      </div>
                    }
                  >
                    <Show when={props.traceDetail?.side0}>
                      {(d) => <SideTraceCard title="Side 0 (先手)" detail={d()} />}
                    </Show>
                    <Show when={props.traceDetail?.side1}>
                      {(d) => <SideTraceCard title="Side 1 (后手)" detail={d()} />}
                    </Show>
                  </Show>
                </Show>
              </div>
            </Match>

            <Match when={props.tab === "review"}>
              <div class="wb-review-pane">
                <div class="wb-review-path" title={props.activePath ?? ""}>
                  {props.activePath ?? "未选择对局"}
                </div>

                <div class="wb-review-row">
                  <button
                    type="button"
                    class="wb-btn"
                    classList={{ "wb-btn--star": Boolean(props.annotation.starred) }}
                    onClick={() => props.onToggleStar()}
                  >
                    {props.annotation.starred ? "★ 已加星" : "☆ 加星 (B)"}
                  </button>
                  <button
                    type="button"
                    class="wb-btn"
                    classList={{ "wb-btn--active": Boolean(props.annotation.read) }}
                    onClick={() => props.onToggleRead()}
                  >
                    {props.annotation.read ? "✓ 已读" : "标为已读"}
                  </button>
                </div>

                <div class="wb-review-tags">
                  <For
                    each={[
                      { id: "ok" as ReviewTag, label: "1: 正常" },
                      { id: "suspect" as ReviewTag, label: "2: 疑点" },
                      { id: "bug" as ReviewTag, label: "3: Bug" },
                    ]}
                  >
                    {(item) => (
                      <button
                        type="button"
                        class="wb-btn"
                        classList={{
                          [`wb-btn--${item.id}`]:
                            props.annotation.tag === item.id,
                        }}
                        onClick={() =>
                          props.onSetTag(
                            props.annotation.tag === item.id ? "" : item.id,
                          )
                        }
                      >
                        {item.label}
                      </button>
                    )}
                  </For>
                </div>

                <label class="wb-review-label">
                  备注
                  <textarea
                    class="wb-textarea"
                    rows={4}
                    placeholder="记录异常回合、卡死、换人问题等…"
                    value={props.annotation.note ?? ""}
                    onInput={(e) => props.onSetNote(e.currentTarget.value)}
                  />
                </label>

                <label class="wb-check-row">
                  <input
                    type="checkbox"
                    checked={props.autoAdvanceOnTag}
                    onChange={() => props.onToggleAutoAdvance()}
                  />
                  <span>快速打标 (1/2/3) 后自动切下一局</span>
                </label>

                <label class="wb-check-row">
                  <input
                    type="checkbox"
                    checked={props.autoNextOnPlayEnd}
                    onChange={() => props.onToggleAutoNextOnPlayEnd()}
                  />
                  <span>自动播放播完一局后接下一局</span>
                </label>

                <div class="wb-review-exports">
                  <button
                    type="button"
                    class="wb-btn"
                    onClick={() => props.onExportJson()}
                  >
                    导出审阅 JSON
                  </button>
                  <button
                    type="button"
                    class="wb-btn"
                    onClick={() => props.onExportCsv()}
                  >
                    导出审阅 CSV
                  </button>
                  <button
                    type="button"
                    class="wb-btn"
                    disabled={props.logs.length === 0}
                    onClick={() => props.onExportCurrentLog()}
                  >
                    导出当前对局日志
                  </button>
                </div>
              </div>
            </Match>
          </Switch>
        </div>
      </aside>
    </Show>
  );
}
