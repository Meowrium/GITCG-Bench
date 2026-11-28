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
 * mesh-skeleton-section — author 首轮 user 消息的 `# Intent mesh skeleton` 注入段
 * （设计文档 §5.1「骨架建议注入」；与 `# Flag chains` / `# Card-face checks` 同通道：
 * 纯机械读数、零网络、不占模块预算、不落模块 kind）。
 *
 * 内容 = `mesh-skeleton.ts` 的推导器输出（**逐字**来自 `deriveMeshSkeleton`：候选意图 /
 * 声明边 / notes），本模块只做**渲染**，不做任何推导或判据（同 flag-chains-section 的
 * 分工：组合层不引入新判据）。装载（推导器输入装配）在 run-plan-author.ts。
 *
 * 渲染纪律：
 * - 每条候选带机械 rationale（含 defId 依据），notes 段原样落地（显式空白，禁止被读成
 *   死边/死意图的提示——§9.1 风险 4/5）；
 * - conditions 只用 `field op value` 平铺（∧ 连接），不引入任何 DSL 文本；
 * - 空候选（零意图）时输出一行 zero-state 说明（与 ZERO_CHAIN_LINE 同法）。
 */

import type { WhenConditionV1 } from "../game-plan-v1.js"
import type { MeshSkeletonIntent, MeshSkeletonOutput } from "../mesh-skeleton.js"

const SECTION_HEADER =
  "# Intent mesh skeleton (mechanical candidate intents for the GamePlanV2 intent layer — derived from the card-face table + your deck composition only, no network, no LLM. Every line is a SUGGESTION: adopt, rewrite or delete it; the entry/edge priorities below are mechanical starting points, not requirements. See the `# Intent mesh authoring` section for the authoring discipline.)"

const ZERO_INTENT_LINE =
  "no candidate intents were derived for this deck (the deriver found neither a burst/energy ramp, nor a reaction pair, nor a board-setup or kill-line/survive premise) — write the intent layer yourself, or emit `version: \"GamePlanV1\"` **without** an `intents` key (a V1 plan that still carries `intents` is rejected: the version field is the discriminator and the mesh would be silently ignored)"

/** 条件渲染：`field op value`；空数组 = 恒真（校验期至多一个恒真入口） */
export function formatConditionList(when: readonly WhenConditionV1[]): string {
  if (when.length === 0) return "(always true)"
  return when.map((c) => formatCondition(c)).join(" ∧ ")
}

function formatCondition(c: WhenConditionV1): string {
  if ("anyOf" in c) return `anyOf(${c.anyOf.map((m) => formatCondition(m)).join(" ∨ ")})`
  // `$field` 是字段引用（不是字面量字符串）→ 裸渲染；其余字符串加引号（与 validate 的 value 语义一致）
  const value = typeof c.value === "string" && !c.value.startsWith("$") ? `"${c.value}"` : String(c.value)
  return `${c.field} ${c.op} ${value}`
}

function horizonText(intent: MeshSkeletonIntent): string {
  if (intent.horizon === undefined) return "horizon none"
  const parts: string[] = []
  if (intent.horizon.min !== undefined) parts.push(`min=${intent.horizon.min}`)
  if (intent.horizon.max !== undefined) parts.push(`max=${intent.horizon.max}`)
  return `horizon ${parts.length > 0 ? parts.join(",") : "none"}`
}

function intentLine(intent: MeshSkeletonIntent, edgesOf: (id: string) => number): string {
  const parts = [
    `- ${intent.id}`,
    `kind=${intent.kind ?? "(none)"}`,
    `entry_priority=${intent.entry_priority}`,
    `entry [${formatConditionList(intent.entry_when)}]`,
    horizonText(intent),
  ]
  if (intent.interrupt_when !== undefined) parts.push(`interrupt [${formatConditionList(intent.interrupt_when)}]`)
  parts.push(`rules ${intent.suggestedRules.length}`)
  if (edgesOf(intent.id) > 0) parts.push(`out-edges ${edgesOf(intent.id)}`)
  parts.push(`conf ${intent.evidence.confidence.toFixed(2)}`)
  parts.push(`— why: ${intent.rationale}`)
  return parts.join(" ")
}

function suggestedRuleLine(intentId: string, index: number, rule: MeshSkeletonIntent["suggestedRules"][number]): string[] {
  return [
    `  · ${intentId}.rules[${index}] when [${formatConditionList(rule.when)}] then ${formatThen(rule.then)}`,
    `    reason: ${rule.reason}`,
  ]
}

function formatThen(then: MeshSkeletonIntent["suggestedRules"][number]["then"]): string {
  const parts = [`action_case=${then.action_case}`]
  if (then.skill_type !== undefined) parts.push(`skill_type=${then.skill_type}`)
  if (then.skill_def_id !== undefined) parts.push(`skill_def_id=${then.skill_def_id}`)
  if (then.card_def_id !== undefined) parts.push(`card_def_id=${then.card_def_id}`)
  if (then.card_tag !== undefined) parts.push(`card_tag=${then.card_tag}`)
  if (then.target !== undefined) parts.push(`target=${typeof then.target === "string" ? `"${then.target}"` : then.target}`)
  if (then.damage_min !== undefined) parts.push(`damage_min=${then.damage_min}`)
  if (then.kills !== undefined) parts.push(`kills=${then.kills}`)
  return `{${parts.join(", ")}}`
}

/**
 * 纯函数：推导器输出 → `# Intent mesh skeleton` 段文本（首轮 user 消息注入；无 IO）。
 * 段内顺序 = 推导器输出顺序（意图数组顺序无语义；此处只作可读性分组）。
 */
export function formatMeshSkeletonSection(output: MeshSkeletonOutput): string {
  const body: string[] = []
  if (output.intents.length === 0) {
    body.push(ZERO_INTENT_LINE)
  } else {
    body.push(`candidate intents (${output.intents.length}) — entry_priority is unique across the plan; larger is arbitrated first:`)
    for (const intent of output.intents) {
      body.push(intentLine(intent, (id) => output.edges.filter((e) => e.from === id).length))
      intent.suggestedRules.forEach((rule, i) => body.push(...suggestedRuleLine(intent.id, i, rule)))
    }
  }
  if (output.edges.length > 0) {
    body.push("", `candidate edges (${output.edges.length}) — evaluated by priority descending (larger first); next[].to must exist in your final intents:`)
    for (const edge of output.edges) {
      body.push(`- ${edge.from} -> ${edge.to} [priority ${edge.priority}] when [${formatConditionList(edge.condition)}]`)
    }
  }
  if (output.notes.length > 0) {
    body.push("", `notes (what the deriver could NOT derive — explicit blanks and boundaries, do not read them as dead ends):`)
    for (const note of output.notes) body.push(`- ${note}`)
  }
  return [SECTION_HEADER, "", ...body].join("\n")
}

/** 段内候选意图/边/建议规则计数（console 日志用） */
export function countMeshSkeleton(output: MeshSkeletonOutput): { intents: number; edges: number; rules: number } {
  return {
    intents: output.intents.length,
    edges: output.edges.length,
    rules: output.intents.reduce((s, i) => s + i.suggestedRules.length, 0),
  }
}
