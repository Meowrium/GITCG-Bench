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
 * V3 的**轻量预算缺省**：三个数字，**零 import**。
 *
 * ## 为什么单独一个文件
 *
 * `plan:author` 的冷启动只缺这三个数字。它此前（为了 `--evolution-v3` 的缺省轮次）从
 * `v3-config.ts` 取值，而 `v3-config.ts` 会拉 `@gi-tcg/core` / `@gi-tcg/assets-manager` /
 * `seed-pools` / `metric-plan` 整棵依赖——冷启动进程（真实 CLI 子进程）因此在
 * **任何日志与参数校验之前**就加载了引擎侧模块。实测这会把源码模式的加载顺序改坏
 * （`@gi-tcg/core` 先于 `@gi-tcg/data` 求值时，esbuild 的 `__name` 助手尚未就绪，
 * 冷启动直接 `TypeError: __name is not a function`）。
 *
 * 因此把"只是数字"的缺省拆到这里：**无任何 import、无副作用**，作者 CLI 只引用它，
 * 不再经由 v3-config 间接拉进引擎。`v3-config.ts` 原样 re-export 同一批常量，其余
 * 导入点（测试、审计脚本、actors）语义不变——单一来源仍是本文件。
 */

/**
 * author 起草 harness 的轮次**缺省值**（`authorTurns`）。
 *
 * 契约下限是 3（`route_compare → draft → final` 各一轮，少一轮就交不出合法的
 * GamePlanV2），但三轮把"格式纠正"的余地压到零：首轮路线声明被拒或草稿需要再改一版，
 * 第三轮就只剩一次机会。因此缺省给 9 轮，并由 `authorTurns` 显式覆盖——同组各臂必须
 * 取同一生效值（见 `v3ComparisonErrors`）。
 */
export const V3_AUTHOR_TURNS_DEFAULT = 9

/** author 起草 harness 的轮次**下限**（低于 3 无法完成路线声明/草稿/定稿） */
export const V3_AUTHOR_TURNS_MIN = 3

/** 快环 patch 与种群 mutation 的默认轮次上限。 */
export const V3_FAST_TURNS_DEFAULT = 8

/** 快环协议下限：patch、final 与一次纠正至少三轮。 */
export const V3_FAST_TURNS_MIN = 3

/** 慢环 rewrite 的默认轮次上限，与 author 起草默认预算对齐。 */
export const V3_REWRITE_TURNS_DEFAULT = 9

/** 慢环协议下限：draft、final 与一次纠正至少三轮。 */
export const V3_REWRITE_TURNS_MIN = 3

/**
 * 角色单次输出的缺省上限（三个 CLI 的 `DEFAULT_*_MAX_TOKENS` 同值）。
 *
 * 思考 token 计入输出上限：把上限调到它以下，长推理可能以 `finish_reason=length`
 * 截断（是否截断取决于当次推理长度，不引用某一批的历史次数——那种数字会随批次腐坏）。
 * 缺省保留 65536；显式低于它只给 warning，不阻断——预先冻结的对照值可以是低上限。
 */
export const V3_MODEL_DEFAULT_MAX_TOKENS = 65536

/**
 * 生效的 author 起草轮次：`config.authorTurns ?? V3_AUTHOR_TURNS_DEFAULT`。
 *
 * 入参只要求 `{ authorTurns?: number }`（结构类型），所以本模块**仍然零 import**：
 * 演员模块（`v3-actors`）与审计脚本都能直接用它，不必为了一个三行判据把整棵
 * `v3-config`（进而 `@gi-tcg/core`）拉进冷启动进程。
 *
 * **fail closed**：手工构造的配置可能绕过 `parseV3Config`，这里再挡一次；下限 3 是
 * 协议硬要求，不是建议值。
 */
export function v3EffectiveAuthorTurnsOf(config: { readonly authorTurns?: number }): number {
  const turns = config.authorTurns ?? V3_AUTHOR_TURNS_DEFAULT
  if (!Number.isInteger(turns) || turns < V3_AUTHOR_TURNS_MIN) {
    throw new Error(
      `config.authorTurns 必须是 ≥${V3_AUTHOR_TURNS_MIN} 的整数（实为 ${JSON.stringify(config.authorTurns)}）：`
        + "route_compare → draft → final 至少三轮",
    )
  }
  return turns
}

/** 生效的快环轮次：config.fastTurns 未写时使用生产默认值。 */
export function v3EffectiveFastTurnsOf(config: { readonly fastTurns?: number }): number {
  const turns = config.fastTurns ?? V3_FAST_TURNS_DEFAULT
  if (!Number.isInteger(turns) || turns < V3_FAST_TURNS_MIN) {
    throw new Error(`config.fastTurns 必须是 ≥${V3_FAST_TURNS_MIN} 的整数（实为 ${JSON.stringify(config.fastTurns)}）`)
  }
  return turns
}

/** 生效的慢环轮次：未写时使用与 author 一致的默认值。 */
export function v3EffectiveRewriteTurnsOf(config: { readonly rewriteTurns?: number }): number {
  const turns = config.rewriteTurns ?? V3_REWRITE_TURNS_DEFAULT
  if (!Number.isInteger(turns) || turns < V3_REWRITE_TURNS_MIN) {
    throw new Error(`config.rewriteTurns 必须是 ≥${V3_REWRITE_TURNS_MIN} 的整数（实为 ${JSON.stringify(config.rewriteTurns)}）`)
  }
  return turns
}

