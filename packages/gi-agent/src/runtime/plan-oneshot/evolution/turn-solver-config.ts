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
 * evolution/turn-solver-config —— 回合内确定性短程求解器的**运行配置面**（纯函数、零 IO）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * 「模块一 行动权有界的多步确定性斩杀链检查」（最多 3 步己方动作、上限 64 个节点）与
 * 「分阶段实施 阶段一 版本化标识」。
 *
 * 这个模块只回答一个问题：**这次运行到底把求解器配成了什么**。它不实现求解器、不读局面、
 * 不跑对局，也不碰任何 L3/冻结产物。
 *
 * ## 三条纪律（可执行版见 `parseTurnSolverOptions` 与测试）
 *
 * 1. **未知值 fail closed**：未知键、未知版本号、越界预算一律**报错**，不静默忽略、不做
 *    就近取整、不把"没写"当成"关"。静默忽略会让"我以为配了"变成"其实没配"。
 * 2. **硬上限是强制的**：`maxDepth` / `maxNodes` / `maxBranches` 各有 `min..max` 闭区间，
 *    超出上限直接拒绝（不是截断到上限）——截断会让两份不同的配置产生同一个生效值，
 *    于是同一行为身份下混进两种实际算力。
 * 3. **关闭态身份只由 `enabled` + `version` 决定**：`enabled:false` 时预算是惰性旋钮，
 *    `turnSolverCanonicalOf` 会把它们剔除。否则"关着但顺手写了几个预算"会白白产生一个新的
 *    行为哈希，把 H 预算烧在语义完全相同的行为上（安全方向上的浪费，但也破坏同树配对）。
 *
 * ## Stage2 调用面（唯一入口）
 *
 * ```ts
 * const options = resolveTurnSolverOptions(rawOrUndefined) // 缺省 ⇒ TURN_SOLVER_DISABLED
 * if (options.enabled) { ...按 options.maxDepth / maxNodes / maxBranches 展开... }
 * ```
 *
 * `resolveTurnSolverOptions` 对不合法输入抛 `Error`；需要**收集全部错误**（而不是首个）时用
 * `parseTurnSolverOptions`。两者判定同源。
 */

import { createHash } from "node:crypto"

/** 配置面 schema（改动即口径断点；进行为哈希） */
export const TURN_SOLVER_CONFIG_SCHEMA = "turn-solver-config/1" as const

/**
 * 求解器**算法版本**。任何改变"同样的配置会算出不同动作"的改动都必须进位，否则旧观测
 * 会被当成新算法下的同一行为复用（`v4BehaviorId` 把它烧进哈希，但显式进位仍是作者责任）。
 */
export const TURN_SOLVER_VERSION = 2 as const

/** 支持的版本集合（未知值 fail closed；不提供 "latest" 之类的别名） */
export const TURN_SOLVER_SUPPORTED_VERSIONS = [TURN_SOLVER_VERSION] as const

/**
 * 三项**强制**展开上限的闭区间。
 *
 * - `maxDepth`：己方动作步数上限。提案硬边界「最多展开 3 步」，故上限 = 3、下限 = 1。
 * - `maxNodes`：克隆引擎里的展开节点数上限（含根）。提案硬边界「上限 64 个节点」。
 *   随机骰色枚举（如「2 个不同基础元素骰」的 21 种组合）按**节点**计费，不占分支预算。
 * - `maxBranches`：单个节点处枚举的**对手合法应对**分支上限（切人 / 主动技能 / 补位 /
 *   宣布结束），**不**用于己方动作枚举，也不用于随机骰色组合——那两类走 `maxDepth` 与
 *   `maxNodes`。跨对手行动权的全覆盖判据要求枚举对手全部合法应对；没有分支上限时"全覆盖"
 *   会退化成不可控的爆炸，因此这里给 4 作为缺省、8 作为硬上限——超出即拒，扩上限只能靠
 *   版本进位。
 */
export const TURN_SOLVER_LIMITS = {
  maxDepth: { min: 1, max: 3 },
  maxNodes: { min: 2, max: 64 },
  maxBranches: { min: 1, max: 8 },
} as const

/** 一份**已解析**的求解器运行配置（进入行为哈希的形态） */
export interface TurnSolverOptions {
  /** 是否接管/拦截动作；`false` 时整条求解器路径不参与运行时决策 */
  readonly enabled: boolean
  /** 算法版本（只接受 `TURN_SOLVER_SUPPORTED_VERSIONS`） */
  readonly version: number
  /** 己方动作步数上限（`1..3`） */
  readonly maxDepth: number
  /** 展开节点上限（`2..64`，含根） */
  readonly maxNodes: number
  /** 单节点分支上限（`1..8`） */
  readonly maxBranches: number
}

/** 关闭态缺省（`enabled:false`；预算取硬上限，属于惰性值） */
export const TURN_SOLVER_DISABLED: TurnSolverOptions = Object.freeze({
  enabled: false,
  version: TURN_SOLVER_VERSION,
  maxDepth: TURN_SOLVER_LIMITS.maxDepth.max,
  maxNodes: TURN_SOLVER_LIMITS.maxNodes.max,
  maxBranches: 4,
})

const ALLOWED_KEYS = ["enabled", "version", "maxDepth", "maxNodes", "maxBranches"] as const
const BUDGET_KEYS = ["maxDepth", "maxNodes", "maxBranches"] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
}

/**
 * 结构解析（零 IO、零副作用）：任何问题 ⇒ `options=null` + 全量 `errors`。
 *
 * 只判形状/类型/枚举/区间；不做"猜缺省"之外的一切推断（缺省只在 `resolveTurnSolverOptions`
 * 对**整个配置缺失**生效，不在这里补单个键）。
 */
export function parseTurnSolverOptions(raw: unknown): { options: TurnSolverOptions | null; errors: string[] } {
  const errors: string[] = []
  if (!isPlainObject(raw)) {
    return { options: null, errors: ["turnSolver 必须是 JSON 对象（未知值 fail closed，不做字符串/数组兼容）"] }
  }
  for (const key of Object.keys(raw)) {
    if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
      errors.push(`turnSolver.${key} 是未知键（本 schema 只接受 ${ALLOWED_KEYS.join(" / ")}）`)
    }
  }
  if (typeof raw.enabled !== "boolean") {
    errors.push(`turnSolver.enabled 必须是布尔值（实为 ${JSON.stringify(raw.enabled)}）：不写等于没配，不接受"缺省开启"`)
  }
  if (!isInteger(raw.version) || !(TURN_SOLVER_SUPPORTED_VERSIONS as readonly number[]).includes(raw.version)) {
    errors.push(
      `turnSolver.version 必须是 ${TURN_SOLVER_SUPPORTED_VERSIONS.join(" / ")} 之一（实为 ${JSON.stringify(raw.version)}）：`
        + "未知版本一律拒绝，不做就近取整",
    )
  }
  for (const key of BUDGET_KEYS) {
    const limit = TURN_SOLVER_LIMITS[key]
    const value = raw[key]
    if (!isInteger(value)) {
      errors.push(`turnSolver.${key} 必须是整数（实为 ${JSON.stringify(value)}）`)
      continue
    }
    if (value < limit.min || value > limit.max) {
      errors.push(
        `turnSolver.${key} 必须落在 ${limit.min}..${limit.max}（实为 ${value}）：`
          + "超出硬上限必须拒绝，不做静默截断（截断会让两份配置共用一个生效值）",
      )
    }
  }
  if (errors.length > 0) return { options: null, errors }
  return {
    options: {
      enabled: raw.enabled as boolean,
      version: raw.version as number,
      maxDepth: raw.maxDepth as number,
      maxNodes: raw.maxNodes as number,
      maxBranches: raw.maxBranches as number,
    },
    errors: [],
  }
}

/**
 * 解析一份求解器配置：**整体缺失**（`undefined` / `null`）⇒ 冻结的关闭态缺省；
 * 给了就逐项 fail closed（不合法直接抛错，不回退到关闭态）。
 */
export function resolveTurnSolverOptions(raw?: unknown): TurnSolverOptions {
  if (raw === undefined || raw === null) return TURN_SOLVER_DISABLED
  const parsed = parseTurnSolverOptions(raw)
  if (parsed.options === null) {
    throw new Error(`[turn-solver-config] 非法的求解器配置：\n  - ${parsed.errors.join("\n  - ")}`)
  }
  return parsed.options
}

/**
 * 进行为哈希的规范形态（键序固定）。
 *
 * 关闭态只保留 `enabled` / `version`：预算在 `enabled:false` 时是惰性旋钮，不参与身份，
 * 否则"关着但预算写得不一样"会白白多出一个行为哈希（同树配对会因此失配）。
 */
export function turnSolverCanonicalOf(options: TurnSolverOptions): Record<string, unknown> {
  if (!options.enabled) return { enabled: false, version: options.version }
  return {
    enabled: true,
    version: options.version,
    maxDepth: options.maxDepth,
    maxNodes: options.maxNodes,
    maxBranches: options.maxBranches,
  }
}

/** 配置指纹（sha256 前 16 位）：只用于诊断/对账，行为身份以 `v4BehaviorId` 为准 */
export function turnSolverFingerprintOf(options: TurnSolverOptions): string {
  return createHash("sha256").update(JSON.stringify(turnSolverCanonicalOf(options))).digest("hex").slice(0, 16)
}

/**
 * Stage2 的展开预算取值口：关闭 ⇒ `null`（不要自己看 `enabled` 再读数字），开启 ⇒ 同一份
 * 已校验的 `TurnSolverOptions`。这样"关着却仍按预算展开"在类型上就写不出来。
 */
export function turnSolverBudgetsOf(options: TurnSolverOptions): TurnSolverOptions | null {
  return options.enabled ? options : null
}
