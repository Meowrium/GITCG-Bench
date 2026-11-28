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
 * skill-target-census — 排查线一 A4 的静态半边：哪些技能有目标来源。
 *
 * 对某个版本的全部技能定义（角色的技能 + 实体自带的技能）调用
 * `initiativeSkillConfig.getTarget(undefined, undefined)`：
 * - `[{ targets: [] }]` ⇒ 技能没有逐目标候选（普通攻击多为此形态，伤害对象由
 *   `mainDamageTargetId` 在预览期决定）；
 * - 抛错 ⇒ 技能有目标来源，目标集合要按真实状态求值（「打非出战角色」一类规则只能
 *   匹配到这些技能的候选）。
 *
 * 产物：output/capability-gap-audit-20261023/line1/skill-target-census.json
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { CURRENT_VERSION, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

interface SkillLike {
  id: number
  initiativeSkillConfig?: { getTarget?: unknown } | null
}

interface Row {
  skillId: number
  owner: string
  ownerDefId: number
  outcome: "no-per-target" | "needs-state" | "static-list" | "no-getter"
}

function probe(skill: SkillLike): Row["outcome"] {
  const cfg = skill.initiativeSkillConfig
  if (!cfg || typeof cfg.getTarget !== "function") return "no-getter"
  try {
    const lists = (cfg.getTarget as (state: unknown, info: unknown) => unknown)(undefined, undefined)
    if (!Array.isArray(lists)) return "static-list"
    const counts = lists.map((item) => {
      const targets = (item as { targets?: unknown } | null)?.targets
      return Array.isArray(targets) ? targets.length : -1
    })
    return counts.length === 1 && counts[0] === 0 ? "no-per-target" : "static-list"
  } catch {
    return "needs-state"
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      versions: { type: "string", default: "" },
      out: { type: "string", default: "output/capability-gap-audit-20261023/line1/skill-target-census.json" },
    },
    strict: true,
  })
  const wanted = (values.versions ?? "") !== ""
    ? (values.versions ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "")
    : [CURRENT_VERSION, "v4.0.0", "v4.8.0", "v6.6.0"]
  const versions: unknown[] = []
  for (const version of [...new Set(wanted)]) {
    const data = getData(version as Version)
    const rows: Row[] = []
    const seen = new Set<number>()
    for (const ch of data.characters.values()) {
      for (const skill of ch.skills as unknown as SkillLike[]) {
        if (seen.has(skill.id)) continue
        seen.add(skill.id)
        const outcome = probe(skill)
        if (outcome === "no-getter") continue
        rows.push({ skillId: skill.id, owner: `character:${ch.id}`, ownerDefId: ch.id, outcome })
      }
    }
    for (const entity of data.entities.values()) {
      for (const skill of (entity.skills ?? []) as unknown as SkillLike[]) {
        if (seen.has(skill.id)) continue
        seen.add(skill.id)
        const outcome = probe(skill)
        if (outcome === "no-getter") continue
        rows.push({ skillId: skill.id, owner: `${String(entity.type)}:${entity.id}`, ownerDefId: entity.id, outcome })
      }
    }
    const byOutcome = new Map<string, number>()
    for (const row of rows) byOutcome.set(row.outcome, (byOutcome.get(row.outcome) ?? 0) + 1)
    const needsState = rows.filter((r) => r.outcome === "needs-state" || r.outcome === "static-list")
    console.log(
      `== ${version} == skills=${rows.length} ` +
        Object.entries(Object.fromEntries(byOutcome)).map(([k, v]) => `${k}=${v}`).join("  ") +
        `  有目标来源=${needsState.length}`,
    )
    console.log("  " + needsState.slice(0, 30).map((r) => `${r.skillId}(${r.owner})`).join(" "))
    versions.push({ gameVersion: version, counts: Object.fromEntries(byOutcome), rows })
  }
  const outPath = resolve(values.out ?? "")
  mkdirSync(resolve(outPath, ".."), { recursive: true })
  writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), versions }, null, 2))
  console.log(`写入 ${outPath}`)
}

main()
