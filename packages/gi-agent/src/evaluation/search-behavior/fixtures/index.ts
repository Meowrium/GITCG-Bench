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
 * 测试夹具集合（手算层级数据、参照输出、探针定义、端到端链路）。
 *
 * 夹具只描述**输入**与手算的期望数值；metrics / statistics / probes 的输出
 * 一律在测试里现算。这样夹具不会变成第二份实现，也不会掩盖口径回退。
 */

export * from "./hierarchy.js"
export * from "./predictions.js"
export * from "./probe-states.js"
export * from "./end-to-end.js"
