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
 * 排查线四 D1：提示词里的字段名必须落在 `fields.ts` 的字段白名单里。
 *
 * 扫描 `prompts/*.md` 的行内代码（反引号）中形如 `self.*` / `opponent.*` / `opp.*` /
 * `dice.*` / `hand.*` / `plan.*` 的字段路径，去掉 `<defId>` 一类占位符后调用
 * `isKnownPlanField`。断言全部已知；未知字段即失败。
 *
 * 词表的序列设施组（`self.lastActionCase` / `plan.flag.*` / `self.cardPlayedThisGame.*`
 * 等）在提示词里是合法写法，故按默认 `sequenceFields: true` 判；本文件另有一条用例
 * 确认扫描结果确实覆盖了序列字段组。
 */

import fs from "node:fs"
import path from "node:path"

import { describe, expect, it } from "vitest"

import { isKnownPlanField, isSequencePlanField } from "./fields.js"

const PROMPTS_DIR = path.resolve(import.meta.dirname, "prompts")

/** 提示词里有文档记载的非法字段示例（用于说明"不要这样写"），只记录，不算漂移。 */
const DOCUMENTED_ILLEGAL_EXAMPLES = new Set(["dice.ice"])

interface FieldHit {
  file: string
  line: number
  field: string
  known: boolean
  counterexample: boolean
}

/** `<defId>` / `<n>` / `<K>` 等占位符按所在槽位替换成白名单能接受的字面量。 */
function fillPlaceholders(text: string): string {
  return text.replace(/<([^<>]*)>/g, (_match, inner: string) => {
    const name = inner.toLowerCase()
    if (name.includes("element")) return "geo"
    if (name.includes("type")) return "normal_attack"
    if (name.includes("tag")) return "food"
    if (name.includes("name")) return "usage"
    if (name.includes("category")) return "event"
    if (name.includes("bucket")) return "heal"
    if (name.includes("flag") || inner === "x") return "flagx"
    if (/^(n|k|m|pp|cost)$/.test(name.trim())) return "1"
    return "1234"
  })
}

/** `self.(summons|supports).has.<defId>` 这类枚举写法展开成逐条字段。 */
function expandAlternatives(text: string): string[] {
  const match = /\(([^()]*\|[^()]*)\)/.exec(text)
  if (!match) return [text]
  const head = text.slice(0, match.index)
  const tail = text.slice(match.index + match[0].length)
  return match[1]
    .split("|")
    .flatMap((alternative) => expandAlternatives(`${head}${alternative}${tail}`))
}

/** `self.active.{hp,energy}` 这类成员枚举先展开成完整路径，再交给字段正则。 */
function expandBraceForms(text: string): string {
  const braceForm =
    /((?:self|opponent|opp|dice|hand|plan)(?:\.[A-Za-z0-9_|+*-]+)+)\.\{([^{}]*)\}/g
  return text.replace(braceForm, (_match, prefix: string, members: string) => {
    if (members.includes("...")) return `${prefix}.*`
    return members
      .split(",")
      .map((member) => member.trim().replace(/\(.*?\)/g, "").trim())
      .filter((member) => member.length > 0)
      .map((member) => `${prefix}.${member}`)
      .join(" ")
  })
}

/** 只有容器、没有叶子成员的写法（如 `opp.threat.*` 的裸前缀）不是具体字段。 */
const CONTAINER_ONLY = new Set([
  "self.active",
  "self.characters",
  "opponent.active",
  "opponent.benched",
  "opponent.characters",
  "opp.hand.hasCardP",
  "opp.estimate",
  "opp.threat",
  "self.canAfford",
  "self.summons",
  "self.supports",
  "hand.hasCard",
  "hand.countWithTag",
  "hand.attached",
  "dice.canReach",
  "plan.flag",
  "plan.turnFlag",
  "plan.winRate",
  "plan.avgRounds",
])

const FIELD_PATH_RE =
  /(?:endPhase|self|opponent|opp|dice|hand|plan)\.[A-Za-z0-9_.|+*{},()]*[A-Za-z0-9_*)}]/g

/** 从一个行内代码片段里提取字段路径（含占位符填充、枚举展开、通配符剔除）。 */
function extractFields(code: string): string[] {
  const prepared = expandBraceForms(fillPlaceholders(code))
  const fields: string[] = []
  for (const match of prepared.matchAll(FIELD_PATH_RE)) {
    const raw = match[0].replace(/[.,;:\s]+$/, "")
    if (raw.length === 0 || raw.includes("*")) continue
    const normalized = raw.startsWith("plan.")
      ? raw.replace(/\.X$/, ".flagx").replace(/\.x$/, ".flagx")
      : raw.replace(/\.X$/, ".1234").replace(/\.x$/, ".1234")
    if (!normalized.includes(".")) continue
    if (CONTAINER_ONLY.has(normalized)) continue
    for (const expanded of expandAlternatives(normalized)) {
      if (expanded.includes("+dice.")) {
        fields.push(...expanded.split("+").filter((part) => part.length > 0))
        continue
      }
      fields.push(expanded)
    }
  }
  return fields
}

const PROMPT_FILES = fs
  .readdirSync(PROMPTS_DIR)
  .filter((file) => file.endsWith(".md"))
  .sort()

function scanPromptFields(): FieldHit[] {
  const hits: FieldHit[] = []
  for (const file of PROMPT_FILES) {
    const lines = fs.readFileSync(path.join(PROMPTS_DIR, file), "utf8").split(/\r?\n/)
    lines.forEach((line, index) => {
      for (const match of line.matchAll(/`([^`\n]+)`/g)) {
        for (const field of extractFields(match[1])) {
          const known = isKnownPlanField(field)
          const afterToken = line.slice(match.index, match.index + 160)
          const counterexample =
            !known && DOCUMENTED_ILLEGAL_EXAMPLES.has(field) && /\billegal\b/i.test(afterToken)
          hits.push({ file, line: index + 1, field, known, counterexample })
        }
      }
    })
  }
  return hits
}

const HITS = scanPromptFields()
const FILES_SCANNED = PROMPT_FILES.length
const UNKNOWN = HITS.filter((hit) => !hit.known && !hit.counterexample)
const UNKNOWN_FIELDS = [...new Set(UNKNOWN.map((hit) => hit.field))].sort()

describe("prompt field drift (line 4 D1)", () => {
  it("扫描范围覆盖提示词目录且提取到字段引用", () => {
    expect(FILES_SCANNED).toBeGreaterThanOrEqual(30)
    expect(HITS.length).toBeGreaterThanOrEqual(300)
    expect(new Set(HITS.map((hit) => hit.field)).size).toBeGreaterThanOrEqual(100)
  })

  it("文件:行 › 字段 › 是否已知", () => {
    for (const hit of HITS) {
      console.log(
        `${hit.file}:${hit.line} › ${hit.field} › ${
          hit.known ? "已知" : hit.counterexample ? "已知（提示词标注为非法示例）" : "未知"
        }`,
      )
    }
    expect(HITS.length).toBeGreaterThan(0)
  })

  it("按默认 sequenceFields 判：提示词里的序列字段是合法写法", () => {
    const sequenceHits = HITS.filter((hit) => isSequencePlanField(hit.field))
    expect(sequenceHits.length).toBeGreaterThan(0)
    expect(
      sequenceHits.every((hit) => !isKnownPlanField(hit.field, { sequenceFields: false })),
    ).toBe(true)
  })

  it("提示词标注为非法的示例只保留该示例本身（dice.ice）", () => {
    const counterexamples = [...new Set(HITS.filter((hit) => hit.counterexample).map((hit) => hit.field))]
    expect(counterexamples).toEqual(["dice.ice"])
  })

  it("checks complete end-phase paths rather than misreading the embedded player prefix", () => {
    const [hp, support] = extractFields('endPhase.ifBothEndNow.opponent.active.projectedHp / endPhase.ifBothEndNow.self.supports.<defId>.willTrigger')
    expect([hp, support]).toEqual(['endPhase.ifBothEndNow.opponent.active.projectedHp', 'endPhase.ifBothEndNow.self.supports.1234.willTrigger'])
    expect(isKnownPlanField(hp)).toBe(true)
    expect(isKnownPlanField(support)).toBe(true)
    expect(isKnownPlanField(hp + 'Typo')).toBe(false)
  })

  it("CG-L4-01 提示词不引用字段白名单以外的名字", () => {
    expect(UNKNOWN_FIELDS).toEqual([])
  })

  it("CG-L4-01 提示词不再引用 self.active.health（正确字段名是 self.active.hp）", () => {
    expect(HITS.filter((hit) => hit.field === "self.active.health")).toEqual([])
  })
})
