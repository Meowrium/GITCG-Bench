// Copyright (C) 2026 Piovium Labs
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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * evolution/v4-launch-plan —— **配置 → 实际命令/对局参数**的唯一映射（纯函数、零 IO）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * 「显式归因与独立开关」「演进收益与求解收益正交分离」。
 *
 * 分工（文件所有权）：
 * - **本模块与调用方（argv 构造、对局配置）归身份/配置侧**：只把 `V4RunConfigV1` 翻成
 *   旗标与 `turnSolver` 参数，并决定"能不能传"；
 * - `plan:author` / `plan:reflect` / `plan:rewrite` 的**实现与提示词**归阶段三；本模块
 *   只声明"当前哪些命令已接受 `--evolution-v4`"，不碰它们的实现。
 *
 * ## 为什么要有这张能力表
 *
 * 配置声明了 V4 表达力、命令却不接受对应旗标时，模型会按旧口径起草/修订，产物再被 V4 身份
 * 记账 —— 等于拿"V3 行为"冒充"V4 臂"，而且**已经花了钱**。所以：
 *
 * 1. `v4ExpressibilityFlagsOf` 对"声明了能力但命令不支持"返回**错误**，不做静默降级；
 * 2. 调用方在 **spawn 之前**（也就早于任何模型调用）把错误抛出去；
 * 3. `V4_LAUNCH_FLAG_SUPPORT` 是唯一更新点：阶段三给 reflect/rewrite 接上旗标时改这里，
 *    其余代码不动。
 */

import { TURN_SOLVER_DISABLED, type TurnSolverOptions } from "./turn-solver-config.js"
import { type V4PlanFeature, type V4RunConfigV1 } from "./v4-behavior-id.js"

/** 会被 V4 表达力配置影响的演化命令 */
export const V4_LAUNCH_COMMANDS = ["author", "reflect", "rewrite"] as const
export type V4LaunchCommand = (typeof V4_LAUNCH_COMMANDS)[number]

/** V4 表达力的 CLI opt-in 旗标（三段命令均已支持；见下表） */
export const V4_EXPRESSIBILITY_FLAG = "--evolution-v4" as const

/**
 * 各命令**当前**是否接受 `--evolution-v4`。
 *
 * 这是能力事实，不是愿望：写 `false` 的命令不接受该旗标，传了会被它们的旗标白名单拒绝。
 * 三段命令都已接线（阶段三完成）：
 * - `plan:author`：V4 条款覆盖 + 全周期结构闸；
 * - `plan:reflect`：`KNOWN_REFLECT_FLAGS` 收录 + `reflectEvolutionV4Issues` 起动闸；
 * - `plan:rewrite`：`KNOWN_REWRITE_FLAGS` / `REWRITE_BOOLEAN_FLAGS` 收录 + 末尾阶段网契约段。
 * 三者的共同前置条件是 `--evolution-v3`（各 argv 构造器恒发该旗标）。
 *
 * 若将来某个命令回退支持，把对应项改 `false` 即可：`v4ExpressibilityFlagsOf` 会重新
 * fail closed（并有 `v4FlagsOfSupport` 的用例覆盖该分支）。
 */
export const V4_LAUNCH_FLAG_SUPPORT: Readonly<Record<V4LaunchCommand, boolean>> = {
  author: true,
  reflect: true,
  rewrite: true,
}

/** 一次启动的旗标判定结果 */
export interface V4LaunchFlags {
  readonly args: readonly string[]
  readonly errors: readonly string[]
}

/**
 * 把运行配置翻成该命令的 V4 旗标。
 *
 * - 没声明任何 V4 静态能力 ⇒ 不给旗标（旧臂逐字节不变）；
 * - 声明了且命令支持 ⇒ `["--evolution-v4"]`；
 * - 声明了但命令**还没接线** ⇒ `errors`（调用方必须在 spawn 之前抛错）。
 *
 * 注意：求解器**不**通过命令行旗标开启，它走对局配置（见 `turnSolverOfRunConfig`）。
 */
export function v4ExpressibilityFlagsOf(
  command: V4LaunchCommand,
  identity: V4RunConfigV1 | null | undefined,
): V4LaunchFlags {
  return v4FlagsOfSupport({
    command,
    features: identity?.planFeatures ?? [],
    supported: V4_LAUNCH_FLAG_SUPPORT[command],
  })
}

/**
 * 旗标判定的**纯逻辑**（与能力表解耦，便于直接覆盖"命令未接线"分支）。
 *
 * 生产上三段命令现在都支持；这个分支是回退保护——能力表改回 `false` 时行为立刻恢复为
 * fail closed，不需要再改判定代码。
 */
export function v4FlagsOfSupport(input: {
  readonly command: V4LaunchCommand
  readonly features: readonly V4PlanFeature[]
  readonly supported: boolean
}): V4LaunchFlags {
  if (input.features.length === 0) return { args: [], errors: [] }
  if (input.supported) return { args: [V4_EXPRESSIBILITY_FLAG], errors: [] }
  return {
    args: [],
    errors: [
      `配置声明了 V4 静态能力（${[...input.features].sort().join(" / ")}），但 ${input.command} 命令尚未接线 `
        + `${V4_EXPRESSIBILITY_FLAG}：拒绝在"提示词仍是旧口径"的情况下跑付费调用（会拿 V3 行为冒充 V4 臂）`,
    ],
  }
}

/**
 * 全部命令的预检：任一命令不支持就返回错误（用于**开跑前**一次性 fail closed）。
 *
 * 与逐命令判定同源（都走 `v4ExpressibilityFlagsOf`），不会出现"预检放行、真正 spawn 时才炸"。
 */
export function v4LaunchPreflightErrors(identity: V4RunConfigV1 | null | undefined): string[] {
  const errors: string[] = []
  for (const command of V4_LAUNCH_COMMANDS) errors.push(...v4ExpressibilityFlagsOf(command, identity).errors)
  return errors
}

/**
 * 对局侧要传的求解器配置（关闭态也给值，便于"显式关闭"与"忘了传"区分）。
 *
 * 传进 `PlanBatchConfig.turnSolver` 后，`PlanPlayerIO` 才会按同一份开关/预算执行；
 * 身份里写了 `enabled: true` 而这里没传 ⇒ 对局按关闭态跑（错分），所以调用方一律经本函数
 * 取值，不要各自读 `identity.turnSolver`。
 */
export function turnSolverOfRunConfig(identity: V4RunConfigV1 | null | undefined): TurnSolverOptions {
  return identity?.turnSolver ?? TURN_SOLVER_DISABLED
}

/** 该运行配置是否要求对局按开启态求解器执行 */
export function runConfigWantsTurnSolver(identity: V4RunConfigV1 | null | undefined): boolean {
  return turnSolverOfRunConfig(identity).enabled
}
