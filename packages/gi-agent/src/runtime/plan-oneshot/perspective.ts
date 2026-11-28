// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * 逐局视角解析（**唯一判据来源**）——证据渲染 / 回放求值的共同前提。
 *
 * `alternateFirstPlayer` 下同一 run 目录各局的执舵侧在 0/1 之间摆动，而请求侧
 * （`--side` / `ctx.side`）只选**哪份归档计划**的 trace / eval 文件
 * （`plan_trace.json` vs `plan_trace.side1.json`；见 modules.ts 的 `reflectFileNames`），
 * **不覆盖视角**。逐局渲染与逐点求值一律以该局 `trace.side`（= `plan.side`，同一局所有
 * 条目同侧）为准，否则 seat1 局的证据文本全场 self/opponent 反转。
 *
 * `trace.side` 是文件级单一值；缺失 / 非法（旧产物、手工语料）⇒ **回落请求侧**，
 * 形状与读数逐字节不变。同口径先例（本模块是它们的收敛点）：
 * - `plan-replay.ts` 的 `traceSideKeyOf`（逐点 `side` 增量键，消费侧 `point.side ?? corpus.side`）
 * - `sig-backfill.ts` / `cli/noop-cast-io.ts` 的 `exposeState(trace.side, …)` 签名回填
 * - `cli/organize-export.ts` 的 `stateSignatures.jsonl` 条目 `side: trace.side`
 */

/** 玩家侧（0 = 归档主计划侧，1 = 对手侧；与 `NoopCastSide` / `PlanTraceFile.side` 同域） */
export type PerspectiveSide = 0 | 1

/** 纯函数：`trace.side` 合法（0/1）⇒ 该局执舵侧；缺失 / 非法 ⇒ `null`（调用侧回落请求侧） */
export function playerSideOf(traceSide: unknown): PerspectiveSide | null {
  return traceSide === 0 || traceSide === 1 ? traceSide : null
}

/**
 * 纯函数：逐局视角 = 该局 `trace.side` 优先，缺失 / 非法回落 `fileSide`（请求侧）。
 * `fileSide` 只描述"读的是哪份归档计划的文件"，不是决策点的执舵侧。
 */
export function perspectiveSideOf(traceSide: unknown, fileSide: PerspectiveSide): PerspectiveSide {
  return playerSideOf(traceSide) ?? fileSide
}
