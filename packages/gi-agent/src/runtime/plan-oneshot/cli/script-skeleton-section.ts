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
 * script-skeleton-section — author 首轮 user 消息的 `# Script skeleton` 注入段
 * （方案 B P3，规格 §9-P3；与 `# Intent mesh skeleton` 同通道：纯机械、零网络、
 * 不占模块预算、不落模块 kind）。
 *
 * 分工（**单一实现**，与 `cli/mesh-skeleton-section.ts` 同款）：
 * - 推导/渲染的**唯一来源** = 核心侧 `script-skeleton.ts` 的 `deriveScriptSkeletons` /
 *   `formatScriptSkeletonSection` / `SCRIPT_SKELETON_HEADER`；
 * - comboLines 编译的唯一来源 = 核心侧 `script-compile.ts` 的 `compileComboLines`
 *   （产物 `CompiledComboScript` 与推导器候选**形状不同**，核心侧的段渲染器只吃推导器候选
 *   ⇒ 本模块为编译产物写一小段**同风格**的渲染（`source: comboLines` 标注），不改核心判据）；
 * - 本模块只做**组装配**：两来源拼接、零候选退化、旁档形状、锚点 comboLines 的取值闸。
 *   （2026-09-30 收尾：核心侧四个符号落地后，本文件里先前的临时推导器/渲染器/桩已全部删除，
 *   只保留装配面。）
 *
 * 纪律：
 * - **零候选 ⇒ 段为空串**（核心侧渲染器对空候选已返回 `""`；两来源都空 ⇒ 整段不注入）；
 * - **骨架是建议，不自动采纳**；notes 是显式空白，不是猜的线索；
 * - 段内**纯英文**（prompt 英文纪律；核心侧渲染器同样只输出英文）；
 * - 推导器跑过但零候选 ⇒ 旁档照落（`{candidates: [], notes: [...]}` = "推导器跑过且没找到东西"
 *   的显式空白）；off/v1 臂根本不跑推导器 ⇒ 连文件都不产生（逐字节退化）。
 */

import {
  SCRIPT_SKELETON_HEADER,
  formatScriptSkeletonSection,
  type ScriptSkeleton,
  type ScriptSkeletonCandidate,
} from "../script-skeleton.js"
import type { ComboCompileResult, CompiledComboScript } from "../script-compile.js"

/** 旁档 `<out>.script-skeleton.json`：推导器输出逐字（`candidates` / `notes`）+ `compiled` 键 */
export interface ScriptSkeletonSidecar extends Partial<ScriptSkeleton> {
  /** comboLines 编译产物（`ComboCompileResult` 逐字；无 anchor / 无 comboLines ⇒ 不落该键） */
  compiled?: ComboCompileResult
}

/** 装配结果：段文本（空串 = 不注入）+ 旁档（null = 不落盘） */
export interface ScriptSkeletonAssembly {
  section: string
  sidecar: ScriptSkeletonSidecar | null
}

/** 锚点 JSON → 含非空 `comboLines` 的解析对象（缺键 / 空数组 / 坏 JSON ⇒ null） */
export function anchorWithComboLines(anchorJson: string | null): { anchor: unknown; comboLines: readonly unknown[] } | null {
  if (anchorJson === null) return null
  try {
    const anchor = JSON.parse(anchorJson) as { comboLines?: unknown }
    const comboLines = anchor?.comboLines
    return Array.isArray(comboLines) && comboLines.length > 0 ? { anchor, comboLines } : null
  } catch {
    return null
  }
}

/** 一条编译产物的紧凑 JSON（`script` 可直接落进 `intent.script`） */
function compiledScriptJson(script: CompiledComboScript): string {
  try {
    return JSON.stringify(script.script)
  } catch {
    return "(unserializable script)"
  }
}

/**
 * comboLines 编译产物的段块（`source: comboLines` 标注；与核心侧的推导器段同风格：
 * `- <intentId> … — why: <rationale>` + `script` JSON 一行 + 每条 note 一行）。
 * 零产物 ⇒ 空串（连同标题都不出）。
 */
export function formatCompiledComboScripts(result: ComboCompileResult): string {
  if (result.scripts.length === 0) return ""
  const lines: string[] = [
    "compiled from the strategy anchor's comboLines (source: comboLines — a mechanical translation of the line you already wrote; same \"suggestion, not adopted\" discipline as the candidates above; each entry passed the same validateGamePlan as a hand-written script):",
  ]
  for (const s of result.scripts) {
    lines.push("", `- ${s.intentId} [source=comboLines] (from comboLine "${s.name}") steps=${s.script.steps.length} entry [${s.entry_when !== undefined && s.entry_when.length > 0 ? "declared (earliestRound)" : "not declared"}]`)
    lines.push(`  ${compiledScriptJson(s)}`)
    lines.push(`  — why: ${s.rationale}`)
    for (const note of s.notes) lines.push(`  note: ${note}`)
  }
  if (result.notes.length > 0) {
    lines.push("", "compile notes (steps / keys the compiler refused to invent — explicit blanks):")
    for (const note of result.notes) lines.push(`- ${note}`)
  }
  return lines.join("\n")
}

/**
 * 组装配（纯函数）：推导器骨架 + comboLines 编译产物 → 段文本 + 旁档。
 *
 * - `derived === null`（未跑推导器：off/v1 臂）与 `compiled === null`（无 anchor / 无 comboLines）
 *   ⇒ 段空串、旁档 null；
 * - 推导器跑过（`derived !== null`）⇒ 旁档照落（即使零候选）；
 * - 段 = 推导器段（核心渲染器；零候选 = 空）+ 编译块（本模块渲染；零产物 = 空），两段都空 ⇒ 空串。
 */
export function buildScriptSkeleton(input: {
  derived: ScriptSkeleton | null
  compiled: ComboCompileResult | null
}): ScriptSkeletonAssembly {
  if (input.derived === null && input.compiled === null) return { section: "", sidecar: null }
  const derivedSection = input.derived !== null ? formatScriptSkeletonSection(input.derived) : ""
  const compiledSection = input.compiled !== null ? formatCompiledComboScripts(input.compiled) : ""
  const parts = [derivedSection, compiledSection].filter((p) => p !== "")
  // 只有编译产物（推导器未跑）：标题由本模块补（核心渲染器只在有推导候选时出标题）
  const section = parts.length === 0
    ? ""
    : derivedSection === ""
      ? [SCRIPT_SKELETON_HEADER, "", ...parts].join("\n")
      : parts.join("\n\n")
  const sidecar: ScriptSkeletonSidecar = {
    ...(input.derived ?? {}),
    ...(input.compiled !== null ? { compiled: input.compiled } : {}),
  }
  return { section, sidecar }
}

/** 段内候选/步数计数（console 日志用；与 mesh-skeleton 的 countMeshSkeleton 同法） */
export function countScriptSkeletonAssembly(input: {
  derived: ScriptSkeleton | null
  compiled: ComboCompileResult | null
}): { candidates: number; steps: number; compiled: number } {
  const candidates = input.derived?.candidates.length ?? 0
  const steps = (input.derived?.candidates ?? []).reduce((s: number, c: ScriptSkeletonCandidate) => s + c.steps.length, 0)
  return { candidates, steps, compiled: input.compiled?.scripts.length ?? 0 }
}

/** 段标题（re-export，供测试/装配侧引用核心常量） */
export { SCRIPT_SKELETON_HEADER }
