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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * edit-scope-survey（E4/E6 的实盘读数）：把真实 run 目录里的 r0 → r1 计划对喂给
 * `plan-diff.ts` 的 `editScopeOf` / `templatedInstantiationOf` / `designSpaceChangeOf`，
 * 输出逐对读数与汇总分布。
 *
 * 用途：给「轴一 L3–L4、不到 L5」这条断言一个**机械可核**的读数，而不是再写一段叙述：
 * - `EditScope` 分布 = 这批真实代际编辑落在哪一级（E4 的判定器在真实数据上的行为）；
 * - `templated` vs `newStructure` = 产出是不是「实例化固定模板」（E6 判据的实盘计数）；
 * - `designSpaceChange.changed` = 是否触及设计空间（L5 的必要条件；计划 schema 封闭时恒 false）。
 *
 * 用法（gi-agent 包目录内）：
 *   pnpm exec gnx scripts/analysis/edit-scope-survey.ts --dir output/anchor-exp-v40/iterate
 *   pnpm exec gnx scripts/analysis/edit-scope-survey.ts --dir <run> --from 0 --to 1 --out <dir>
 *
 * 产物：<out|output/edit-scope-survey-<yyyymmdd>>/edit-scope-survey.json（schema edit-scope-survey/1）。
 * 纯函数 + 读盘；零引擎、零 LLM、零对局。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import {
  designSpaceChangeOf,
  editScopeOf,
  templatedInstantiationOf,
  type EditScope,
} from "../../src/runtime/plan-oneshot/plan-diff.js"

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    from: { type: "string", default: "0" },
    to: { type: "string", default: "1" },
    out: { type: "string", default: "" },
  },
  strict: false,
})

const root = values.dir
if (root === undefined) throw new Error("usage: edit-scope-survey --dir <run dir> [--from 0] [--to 1] [--out <dir>]")
const fromRound = Number(values.from)
const toRound = Number(values.to)
if (!Number.isInteger(fromRound) || !Number.isInteger(toRound) || toRound <= fromRound) {
  throw new Error("--from/--to 必须是整数且 to > from")
}

const plansDir = join(root, "plans")
if (!existsSync(plansDir)) throw new Error("缺 plans 目录：" + plansDir)

interface PairRow {
  model: string
  arm: string
  deck: number
  fromRound: number
  toRound: number
  scope: EditScope | null
  templated: boolean
  newStructure: boolean
  changedDimensions: string[]
  substantiveLeaves: number
  designSpaceChanged: boolean
}

const rows: PairRow[] = []
const missing: string[] = []
for (const model of readdirSync(plansDir).sort()) {
  const modelDir = join(plansDir, model)
  let entries: string[] = []
  try {
    entries = readdirSync(modelDir)
  } catch {
    continue
  }
  const pattern = /^(?<arm>ctrl|anchor|pool)\.d(?<deck>\d+)\.r(?<round>\d+)\.json$/
  const index = new Map<string, { from?: string; to?: string }>()
  for (const entry of entries) {
    const match = pattern.exec(entry)
    if (match === null || match.groups === undefined) continue
    const key = match.groups.arm + "|d" + match.groups.deck
    const bucket = index.get(key) ?? {}
    const round = Number(match.groups.round)
    if (round === fromRound) bucket.from = join(modelDir, entry)
    if (round === toRound) bucket.to = join(modelDir, entry)
    index.set(key, bucket)
  }
  for (const [key, bucket] of [...index.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (bucket.from === undefined || bucket.to === undefined) {
      missing.push(model + "/" + key)
      continue
    }
    const before: unknown = JSON.parse(readFileSync(bucket.from, "utf-8"))
    const after: unknown = JSON.parse(readFileSync(bucket.to, "utf-8"))
    const scope = editScopeOf(before, after)
    const templated = templatedInstantiationOf(before, after)
    const designSpace = designSpaceChangeOf(before, after)
    const [arm, deck] = key.split("|")
    rows.push({
      model,
      arm: arm ?? "",
      deck: Number((deck ?? "d0").slice(1)),
      fromRound,
      toRound,
      scope: scope.scope,
      templated: templated.templated,
      newStructure: templated.newStructure,
      changedDimensions: templated.changedDimensions,
      substantiveLeaves: scope.substantiveLeaves,
      designSpaceChanged: designSpace.changed,
    })
  }
}

const scopeCounts: Record<string, number> = {}
for (const row of rows) {
  const key = row.scope === null ? "none" : row.scope
  scopeCounts[key] = (scopeCounts[key] ?? 0) + 1
}
const dimensionCounts: Record<string, number> = {}
for (const row of rows) {
  for (const dimension of row.changedDimensions) dimensionCounts[dimension] = (dimensionCounts[dimension] ?? 0) + 1
}
const summary = {
  pairs: rows.length,
  scopeCounts,
  templated: rows.filter((row) => row.templated).length,
  newStructure: rows.filter((row) => row.newStructure).length,
  noChange: rows.filter((row) => row.scope === null).length,
  designSpaceChanged: rows.filter((row) => row.designSpaceChanged).length,
  dimensionCounts,
  missingPairs: missing.length,
}

console.log("======== edit-scope survey（E4/E6 实盘）========")
console.log("目录：" + root + "，轮次 " + String(fromRound) + " → " + String(toRound))
console.log("配对：" + String(summary.pairs) + "（缺对：" + String(summary.missingPairs) + "）")
console.log("EditScope 分布：" + JSON.stringify(summary.scopeCounts))
console.log("固定模板实例化：" + String(summary.templated) + "；新规则结构：" + String(summary.newStructure) + "；无实质改动：" + String(summary.noChange))
console.log("触及设计空间（L5 必要条件）：" + String(summary.designSpaceChanged))
console.log("结构变化维度：" + JSON.stringify(summary.dimensionCounts))

const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "")
const outDir = values.out !== "" ? (values.out as string) : join("output", "edit-scope-survey-" + stamp)
mkdirSync(outDir, { recursive: true })
const outPath = join(outDir, "edit-scope-survey.json")
writeFileSync(
  outPath,
  JSON.stringify({
    schema: "edit-scope-survey/1",
    generatedAt: new Date().toISOString(),
    source: { dir: root, fromRound, toRound },
    summary,
    rows,
    notes: [
      "scope 由 plan-diff 的 editScopeOf 判定（合并后叶级 diff，不看 op 数）。",
      "templated/newStructure 由 templatedInstantiationOf 判定（结构骨架 vs 取值）。",
      "designSpaceChanged 只看顶层键集合；计划 schema 封闭 ⇒ 正常应恒 false。",
      "本读数是描述性分布，不是强度证据；不据此推断哪一级更强。",
    ],
  }, null, 2) + "\n",
  "utf-8",
)
console.log("[out] " + outPath)
