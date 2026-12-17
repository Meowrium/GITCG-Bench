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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-patch-feedback —— **V3 臂 patch 回注文本的唯一装配点**（纯函数、零 IO）。
 *
 * ## 为什么需要它
 *
 * `formatPatchVerification` / `formatPortfolioPatchVerification` 的 `next` 侧是
 * **对候选行为的预测**（把新规则树放到 `E_r` 语料上静态回放），不是本次实验真正打出去的
 * 对局；`assertions` 里的 `stillMatched` / `nowFallback`、`base → next` 的 fallback 率与
 * 命中面差值、`openingDiff` 同样是**反事实回放差值**。把它们回注给模型，等于让 V3 这一臂
 * 在「只允许 E_r 已执行动作」的契约下吃到了未实打的预测读数——这正是 WP1 要隔离的通道。
 *
 * 因此 V3 只回注两样东西（冻结契约）：
 *
 * 1. **实际应用的 op 数**（`appliedOps`）——服务端真的合并了什么；
 * 2. **静态校验 / 阻断性诊断**（`blocking`）——`lintPlan` 的 blocking findings，
 *    以及调用方已有的 `issues` 通道（校验错误本身仍走 `issues`，不在这里重复）。
 *
 * **离线日志不受影响**：`replay-report` 的 `recordPatchReplay` 仍记录 fallback 率、
 * 断言与 opening 读数——那是审计面，不是模型输入面。
 *
 * **patch 累计不受影响**：本模块只决定「回注哪几行文本」，不参与合并/回滚/累加。
 *
 * 非 V3（`evolutionV3 !== true`）**不得调用**本模块：老口径仍用
 * `formatPatchVerification`，逐字节不变。
 */

/** `lintPlan` 的 blocking finding 中本模块需要的字段（结构兼容 `PlanLintFinding`） */
export interface V3PatchBlockingFinding {
  path: string
  message: string
  kind?: string
}

export interface V3PatchFeedbackInput {
  /** 本次 patch **实际应用**的 op 数（服务端合并结果，不是模型提交的 op 数） */
  appliedOps: number
  /** 静态校验的阻断性诊断（`splitLintFindings(lint).blocking`；advisory 不进） */
  blocking?: readonly V3PatchBlockingFinding[]
  /** 上限（缺省 20，与 `formatStaticLintLine` 的 `STATIC_LINT_LINE_CAP` 同口径） */
  maxBlocking?: number
}

/** 与 `plan-replay.ts` 的 `STATIC_LINT_LINE_CAP` 对齐（此处不 import，避免把回放模块拉进纯文本装配） */
export const V3_PATCH_BLOCKING_CAP = 20

/**
 * V3 的 patch 回注文本。
 *
 * 输出形态固定（可逐字节测试）：
 * ```
 * patch applied: 3 op(s)
 * static lint: global:5 ...; ...(+2 more: card-face 2)
 * ```
 * 无阻断诊断时只有第一行。**任何** base→next 回放、断言、opening 差值都不会出现在这里。
 */
export function formatV3PatchFeedback(input: V3PatchFeedbackInput): string {
  const ops = Number.isFinite(input.appliedOps) && input.appliedOps >= 0 ? Math.floor(input.appliedOps) : 0
  const lines = [`patch applied: ${ops} op(s)`]
  const blocking = input.blocking ?? []
  if (blocking.length > 0) {
    const cap = input.maxBlocking ?? V3_PATCH_BLOCKING_CAP
    const ordered = [
      ...blocking.filter((finding) => finding.kind === "sequence"),
      ...blocking.filter((finding) => finding.kind !== "sequence"),
    ]
    const shown = ordered.slice(0, cap)
    const rest = ordered.slice(cap)
    const body = shown.map((finding) => `${finding.path} ${finding.message}`).join("; ")
    if (rest.length === 0) {
      lines.push(`static lint: ${body}`)
    } else {
      const counts = new Map<string, number>()
      for (const finding of rest) {
        const kind = finding.kind ?? "unknown"
        counts.set(kind, (counts.get(kind) ?? 0) + 1)
      }
      const summary = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([kind, n]) => `${kind} ${n}`)
        .join(", ")
      lines.push(`static lint: ${body}; …(+${rest.length} more: ${summary})`)
    }
  }
  return lines.join("\n")
}
