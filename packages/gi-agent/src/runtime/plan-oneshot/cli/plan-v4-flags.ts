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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * V4 独立 opt-in 的**旗标口径**（单一真源；纯函数、零 IO）。
 *
 * 三个 plan CLI（`plan:author` / `plan:rewrite` / `plan:reflect`）共用同一条闸：
 * `--evolution-v4` 必须同时给 `--evolution-v3`。理由是 V4 的三件东西都长在 V3 上：
 *
 * 1. **提示词**：V4 条款的锚点住在 **V3 的替换正文**里（V4 反转的正是 V3 写进提示词的
 *    那几句相反条款），没有 V3 就没有可替换的锚点 ⇒ V4 臂会静默退化成 V3 臂；
 * 2. **结构闸**：判的是 V3 才产出的 `GamePlanV2` 意图图；
 * 3. **沙盒场景**：`scenario` 挂在 V3 的 `--v3-sandbox` 上（`--v3-sandbox` 本身也要求 V3）。
 *
 * 单独成模块（而不是各自在 CLI 里写一段）的理由：三处闸的**文案与判据必须同源**，
 * 否则"某个 CLI 忘了加 V3 检查"只会表现为一次静默降级，而这类静默降级正是本仓库
 * 反复出现过的事故形态。本模块可被单测直接调用（各 CLI 的 `parseArgs` 里含
 * `process.exit`，import 它们会跑 `main()`）。
 */

/** 三个具名作用面（只用于错误消息，便于定位是哪个 CLI 拒绝的） */
export type V4OptInSurface = "author" | "rewrite" | "reflect"

/** 每个作用面对应的 V4 能力描述（错误消息里点名，别让人猜"为什么必须 V3"） */
const SURFACE_CAPABILITY: Readonly<Record<V4OptInSurface, string>> = {
  author: "the full-cycle stage prompt and the stage gate",
  rewrite: "the full-cycle stage contract and the stage gate",
  reflect: "the full-cycle diagnosis prompt, the stage gate and the declared-position sandbox scenarios",
}

/**
 * `--evolution-v4` 的起动闸（返回 `null` = 通过）。
 *
 * 判据只有一条：给了 V4 就必须给 V3。**不接受**"缺 V3 时自动打开 V3"——那会让
 * 命令行里看似只开了一个旗标，实际改了三个自变量，实验归因直接失效。
 */
export function v4OptInIssue(argv: readonly string[], surface: V4OptInSurface): string | null {
  if (!argv.includes("--evolution-v4")) return null
  if (argv.includes("--evolution-v3")) return null
  return `--evolution-v4 requires --evolution-v3 (${surface}: the V4 arm is a V3 arm plus ${SURFACE_CAPABILITY[surface]})`
}

/** Stage 1 extends patch execution, not the full-cycle or sandbox actor. */
export function stage1PatchFlagIssue(argv: readonly string[]): string | null {
  if (!argv.includes("--v4-stage1-patch")) return null
  if (!argv.includes("--patch") || !argv.includes("--evolution-v3")) return "--v4-stage1-patch requires --patch and --evolution-v3"
  const conflicts = ["--evolution-v4", "--v3-sandbox", "--population-mutation-note"].filter(f => argv.includes(f))
  return conflicts.length ? `--v4-stage1-patch is incompatible with ${conflicts.join(", ")}` : null
}

/** `--evolution-v4` 的布尔解析（缺省 false；不做任何"缺 V3 就开"的推断） */
export function v4OptInEnabled(argv: readonly string[]): boolean {
  return argv.includes("--evolution-v4")
}
