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
 * 排查线四 D3：提示词里出现的角色编号、技能编号、卡牌编号必须在指定版本的数据里存在。
 *
 * 用法（在 packages/gi-agent 下）：
 *   pnpm exec gnx scripts/audit/capability-gaps/prompt-id-check.ts
 *   pnpm exec gnx scripts/audit/capability-gaps/prompt-id-check.ts --version=v4.8.0
 *   pnpm exec gnx scripts/audit/capability-gaps/prompt-id-check.ts --list
 *
 * 提取规则：全文检索 4–6 位数字，先剔除已知的非编号上下文（`game-NNNN` 的对局序号、
 * `entry_priority` / `priority` 的优先级、`20xx-xx-xx` 日期），再按数据分类：
 * 角色（`data.characters`）、技能（角色与实体的 skills）、卡牌（`eventCard`）、
 * 其它实体（装备 / 支援 / 召唤物 / 状态 / 战斗状态）。分类不中的即失效编号。
 *
 * 版本升级时这一类最容易失效，所以版本号必须显式给出（缺省取最新的 v6.6.0），
 * `--version=v4.8.0` 会把当前提示词里在该版本尚不存在的编号列出来。
 */

import fs from "node:fs"
import path from "node:path"

import { VERSIONS, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

interface CliOptions {
  version: string
  out: string | null
  list: boolean
}

interface IdReference {
  file: string
  line: number
  id: number
  kind: string
}

function parseArgs(argv: readonly string[]): CliOptions {
  let version = VERSIONS[VERSIONS.length - 1]
  let out: string | null = "output/capability-gap-audit-20261023/line4/d3-ids.json"
  let list = false
  for (const arg of argv) {
    if (arg.startsWith("--version=")) version = arg.slice("--version=".length)
    else if (arg.startsWith("--out=")) out = arg.slice("--out=".length)
    else if (arg === "--no-out") out = null
    else if (arg === "--list") list = true
  }
  return { version, out, list }
}

function resolveExisting(candidates: readonly string[]): string {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(`找不到路径，候选：${candidates.join(", ")}`)
}

function promptsDir(): string {
  return resolveExisting([
    path.resolve(process.cwd(), "src/runtime/plan-oneshot/prompts"),
    path.resolve(process.cwd(), "packages/gi-agent/src/runtime/plan-oneshot/prompts"),
  ])
}

/**
 * 剔除不承载 definition id 的数字：对局序号（`game-0003`）、优先级
 * （`entry_priority": 1400` / `"priority": 100`）与日期（`2026-10-23`）。
 */
function isExcludedContext(line: string, index: number, digits: string): boolean {
  const before = line.slice(Math.max(0, index - 32), index)
  if (/game-$/.test(before)) return true
  if (/(?:entry_)?priority"?\s*[:=]\s*$/.test(before)) return true
  if (/20\d\d-\d\d-$/.test(before)) return true
  const after = line.slice(index + digits.length, index + digits.length + 6)
  if (/^-\d\d-\d\d/.test(after) && /^20\d\d$/.test(digits)) return true
  return false
}

function buildSkillIds(data: ReturnType<typeof getData>): Set<string> {
  const ids = new Set<string>()
  for (const character of data.characters.values()) {
    for (const skill of character.skills ?? []) ids.add(String(skill.id))
  }
  for (const entity of data.entities.values()) {
    for (const skill of entity.skills ?? []) ids.add(String(skill.id))
  }
  return ids
}

function classify(data: ReturnType<typeof getData>, skillIds: ReadonlySet<string>, id: number): string {
  if (data.characters.has(id)) return "character"
  if (skillIds.has(String(id))) return "skill"
  const entity = data.entities.get(id)
  if (!entity) return "missing"
  if (entity.type === "eventCard") return "card"
  return `entity:${entity.type}`
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  if (!(VERSIONS as readonly string[]).includes(options.version)) {
    console.error(`未知版本 ${options.version}；可选：${VERSIONS.join(", ")}`)
    process.exitCode = 1
    return
  }
  const data = getData(options.version as Version)
  const skillIds = buildSkillIds(data)
  const dir = promptsDir()
  const files = fs.readdirSync(dir).filter((file) => file.endsWith(".md")).sort()

  const references: IdReference[] = []
  for (const file of files) {
    const lines = fs.readFileSync(path.join(dir, file), "utf8").split(/\r?\n/)
    lines.forEach((line, index) => {
      for (const match of line.matchAll(/\d{4,6}/g)) {
        const digits = match[0]
        if (isExcludedContext(line, match.index, digits)) continue
        const id = Number(digits)
        references.push({ file, line: index + 1, id, kind: classify(data, skillIds, id) })
      }
    })
  }

  const invalid = references.filter((reference) => reference.kind === "missing")
  const uniqueIds = [...new Set(references.map((reference) => reference.id))].sort((a, b) => a - b)
  const counts: Record<string, number> = {}
  for (const reference of references) {
    counts[reference.kind] = (counts[reference.kind] ?? 0) + 1
  }

  console.log(`== D3 编号核对（${options.version}）==`)
  console.log(`扫描文件：${files.length} 个；编号引用：${references.length} 处；不同编号：${uniqueIds.length} 个`)
  console.log("按类别计数：")
  for (const [kind, count] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${kind}: ${count}`)
  }
  console.log(`\n失效编号：${invalid.length} 处`)
  for (const reference of invalid) {
    console.log(`  ${reference.file}:${reference.line} › ${reference.id}`)
  }
  if (options.list) {
    console.log("\n全部编号引用：")
    for (const reference of references) {
      console.log(`  ${reference.file}:${reference.line} › ${reference.id} › ${reference.kind}`)
    }
  }

  if (options.out !== null) {
    const outPath = path.resolve(process.cwd(), options.out)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(
      outPath,
      `${JSON.stringify({
        version: options.version,
        files: files.length,
        referenceCount: references.length,
        uniqueCount: uniqueIds.length,
        counts,
        invalid,
        references,
      }, null, 2)}\n`,
      "utf8",
    )
    console.log(`\n结果写入 ${outPath}`)
  }

  if (invalid.length > 0) process.exitCode = 0
}

main()
