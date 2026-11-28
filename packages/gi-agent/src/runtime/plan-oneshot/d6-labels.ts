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
 * D6 层路由建议标签（2026-09-13 英文化）。
 *
 * 单一来源：modules.ts 的 fallback_report「D6 routing」列与 reflect-portfolio 的
 * `# D6 layer-routing advice` 注入段共用本表；prompts/reflect-system.md 与
 * prompts/reflect-system-engine-only.md 的标签章节**逐字引用**同三行
 * （plan-prompts.test.ts 有对账闸——改这里必须同步改这两个 .md）。
 *
 * prompt 文本里 `<label>` 写作 `&lt;label&gt;`（HTML 转义，避免被当成标签），
 * 其余逐字一致。
 */

/** 证据键出现于 ≥2 个对手组（k=2）→ 跨界共性，修 General 层 */
export const D6_LABEL_GENERAL_CROSS_GROUP = "patch General (cross-group common)"

/** 证据键仅 1 组且为 general 层键 → 仅本组出现，注意过拟合 */
export const D6_LABEL_GENERAL_THIS_GROUP_ONLY = "patch General (only in this group; beware overfitting)"

/** 证据键仅 1 组且带 `single:<label>:` 前缀 → 该组的 Single 层专有；输出前用 `<label>` 占位替换 */
export const D6_LABEL_SINGLE_THIS_GROUP = "patch Single(<label>) (this group only)"

/**
 * 用实际 single label 渲染 `D6_LABEL_SINGLE_THIS_GROUP`。
 * label 是外部数据（portfolio manifest），可能含 `$&` / `` $` `` 等序列——
 * 必须走 replacer 函数形态，否则 String.replace 会把它们当特殊模式解释。
 */
export function d6SingleLabel(label: string): string {
  return D6_LABEL_SINGLE_THIS_GROUP.replace("<label>", () => label)
}
