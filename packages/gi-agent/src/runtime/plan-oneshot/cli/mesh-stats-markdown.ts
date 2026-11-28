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
 * mesh-stats-markdown — `plan:mesh-stats` 的 report.md **装配层**（方案 B P2，规格 §9-P2）。
 *
 * 分工（与 `# Intent mesh` 注入段同一条"单一实现"纪律）：
 * - **行**的单一来源 = `mesh-stats.ts` 的 `meshScriptLines(report.trace)` /
 *   `formatMeshScriptLine`（与 reflect 注入段同一函数），标题常量 = `MESH_SCRIPTS_HEADER`；
 * - 本模块只决定 report.md 里的**位置与缩进**（核心侧 `renderMeshStatsMarkdown` 的产物 +
 *   末尾子节），与 `cli/intent-mesh-section.ts` 对注入段的处置同形。
 *
 * **无脚本面**（旧产物 / 无 `script` 的计划）⇒ 行数组为空 ⇒ 逐字节等于
 * `renderMeshStatsMarkdown(report)`（旧 report.md 零变化）。
 *
 * 独立成模块（而非塞进 `run-plan-mesh-stats.ts`）：该 CLI 文件顶层直接 `await main()`
 * （无 isMainModule 守卫）⇒ 不可被单测 import；本函数是纯函数，独立模块让"有/无脚本数据
 * 两态逐字节"可机检。
 */

import { MESH_SCRIPTS_HEADER, meshScriptLines, renderMeshStatsMarkdown, type MeshStatsRunReport } from "../mesh-stats.js"

/** report.md 全文：核心侧报告 + （有脚本面时）末尾 `scripts:` 子节 */
export function renderMeshStatsMarkdownWithScripts(report: MeshStatsRunReport): string {
  const base = renderMeshStatsMarkdown(report)
  const lines = meshScriptLines(report.trace)
  if (lines.length === 0) return base
  return `${base}\n\n## ${MESH_SCRIPTS_HEADER} 子节（方案 B P2：逐意图/逐步脚本读数）\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`
}
