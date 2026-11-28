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
 * --prompt-prefix 注入文本（临时趣味测试用，非正式实验口径）。
 *
 * 语义（严格定义，供 A/B 对照臂逐字节同参复现）：
 * - 从 argv 读 `--prompt-prefix <text>`（与 CLI 的 `get()` 同形；缺省/空串 = 不注入）；
 * - 注入位置 = **计划起草提示词（plan-drafting user prompt）的最开头**，
 *   形态为 `<text>` + 一个 `\n` + 原提示词原文（原文逐字节不变）；
 * - 只作用于首条 plan-drafting user 消息：one-shot 修复重试、harness 后续轮、
 *   候选模式第 k 轮都不重复注入。
 *
 * 不在此模块做任何 IO——纯函数，便于单元测试与产物侧逐字节核验。
 */

/** 从 argv 读 `--prompt-prefix <text>`（与 run-plan-author 的 get() 同形） */
export function readPromptPrefix(args: readonly string[]): string | undefined {
  const i = args.indexOf("--prompt-prefix")
  if (i < 0) return undefined
  const raw = args[i + 1]
  if (raw === undefined || raw === "") return undefined
  return raw
}

/**
 * 把注入文本 + 一个换行拼到提示词最开头（缺省/空串 → 原样返回，保证对照臂
 * 逐字节不变）。
 */
export function applyPromptPrefix(prompt: string, prefix: string | undefined): string {
  if (prefix === undefined || prefix === "") return prompt
  return `${prefix}\n${prompt}`
}
