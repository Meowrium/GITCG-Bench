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
 * 排查线四 D2：核对提示词里的硬事实与 `@gi-tcg/data` 的卡牌定义是否一致。
 *
 * 用法（在 packages/gi-agent 下）：
 *   pnpm exec gnx scripts/audit/capability-gaps/prompt-fact-check.ts
 *   pnpm exec gnx scripts/audit/capability-gaps/prompt-fact-check.ts --version=v4.8.0
 *
 * 三条事实：
 *   1. 全体生效的料理只有 333011 与 333012；
 *   2. 每个角色每回合最多食用一次料理；
 *   3. 料理是快动作。
 *
 * 事实 1、3 完全静态核验（卡牌定义 + `getTarget(undefined, undefined)` 探针）；
 * 事实 2 只能核验数据侧的声明（饱腹状态 oneDuration + 每张料理牌施加饱腹），
 * 候选过滤发生在引擎过程逻辑里，列为人工核对项 M1。
 */

import fs from "node:fs"
import path from "node:path"

import getData from "@gi-tcg/data"

/** 卡牌定义里 "饱腹" 状态的 definition id（data commons.ts / core builder/card.ts）。 */
const SATIATED_STATUS_DEF_ID = 303300

interface CliOptions {
  version: string
  out: string | null
}

interface FoodCardFact {
  defId: number
  obtainable: boolean
  fast: boolean
  noPerTargetCandidate: boolean
  satiatedBySource: boolean
  sourceLine: number | null
  combatFoodLine: number | null
}

interface FactResult {
  id: string
  claim: string
  verdict: "consistent" | "inconsistent" | "partial"
  detail: string
}

function parseArgs(argv: readonly string[]): CliOptions {
  let version = "v6.6.0"
  let out: string | null = "output/capability-gap-audit-20261023/line4/d2-facts.json"
  for (const arg of argv) {
    if (arg.startsWith("--version=")) version = arg.slice("--version=".length)
    else if (arg.startsWith("--out=")) out = arg.slice("--out=".length)
    else if (arg === "--no-out") out = null
  }
  return { version, out }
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

function dataSourceRoot(): string {
  return resolveExisting([
    path.resolve(process.cwd(), "../data/src"),
    path.resolve(process.cwd(), "packages/data/src"),
  ])
}

/** 在提示词文件里定位一条事实的原文行号。 */
function findPromptLine(prompts: string, file: string, needle: RegExp): { line: number; text: string } | null {
  const full = path.join(prompts, file)
  if (!fs.existsSync(full)) return null
  const lines = fs.readFileSync(full, "utf8").split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    if (needle.test(lines[index])) return { line: index + 1, text: lines[index] }
  }
  return null
}

/**
 * 数据侧"无逐目标候选"判据（与 `validate.ts` 的 `cardHasNoPerTargetCandidates` 同一条）：
 * 打牌技能的 target getter 列表为空时，core 的 `generateTargetList` 短路返回 `[[]]`，
 * `buildTargetGetter` 再把它映射成 `[{ targets: [] }]`，这个形态不需要 GameState 就能判。
 */
function hasNoPerTargetCandidate(skills: readonly unknown[]): boolean {
  let sawInitiativeSkill = false
  for (const raw of skills) {
    if (!raw || typeof raw !== "object") continue
    const config = (raw as { initiativeSkillConfig?: unknown }).initiativeSkillConfig
    if (!config || typeof config !== "object") continue
    const getTarget = (config as { getTarget?: unknown }).getTarget
    if (typeof getTarget !== "function") continue
    sawInitiativeSkill = true
    try {
      const lists = (getTarget as (state: unknown, skillInfo: unknown) => unknown)(undefined, undefined)
      if (!Array.isArray(lists) || lists.length !== 1) return false
      const first = lists[0] as { targets?: unknown } | null
      if (!first || !Array.isArray(first.targets) || first.targets.length !== 0) return false
    } catch {
      return false
    }
  }
  return sawInitiativeSkill
}

function playSkillOf(entity: unknown): { shouldFast?: boolean } | null {
  if (!entity || typeof entity !== "object") return null
  const skills = (entity as { skills?: unknown }).skills
  if (!Array.isArray(skills)) return null
  for (const raw of skills) {
    if (!raw || typeof raw !== "object") continue
    const config = (raw as { initiativeSkillConfig?: unknown }).initiativeSkillConfig
    if (config && typeof config === "object") return config as { shouldFast?: boolean }
  }
  return null
}

/** 在数据源码里按 `@id <defId>` 截出这张牌的 builder 链，返回起止偏移与行号。 */
function cardBlock(
  text: string,
  defId: number,
): { startLine: number; endLine: number; body: string } | null {
  const marker = `@id ${defId}`
  const start = text.indexOf(marker)
  if (start < 0) return null
  const done = text.indexOf(".done()", start)
  const end = done < 0 ? text.length : done
  return {
    startLine: text.slice(0, start).split("\n").length,
    endLine: text.slice(0, end).split("\n").length,
    body: text.slice(start, end),
  }
}

function lineOfOffset(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const data = getData(options.version as never)
  const prompts = promptsDir()
  const dataRoot = dataSourceRoot()
  const foodSourcePath = path.join(dataRoot, "cards/event/food.ts")
  const foodSource = fs.readFileSync(foodSourcePath, "utf8")
  const relativeFoodSource = path.relative(path.resolve(process.cwd(), "../.."), foodSourcePath)

  const foodCards: FoodCardFact[] = []
  for (const [defId, entity] of data.entities) {
    const tags = (entity as { tags?: readonly string[] }).tags ?? []
    if (!tags.includes("food")) continue
    const skills = (entity as { skills?: readonly unknown[] }).skills ?? []
    const obtainable = (entity as { obtainable?: boolean }).obtainable === true
    const config = playSkillOf(entity)
    const block = cardBlock(foodSource, defId)
    const satiatedBySource = block !== null
      && (/\.(food|combatFood)\(/.test(block.body) || /characterStatus\(Satiated\b/.test(block.body))
    foodCards.push({
      defId,
      obtainable,
      fast: config?.shouldFast === true,
      noPerTargetCandidate: hasNoPerTargetCandidate(skills),
      satiatedBySource,
      sourceLine: block?.startLine ?? null,
      combatFoodLine: block === null
        ? null
        : (() => {
            const index = block.body.search(/\.combatFood\(/)
            return index < 0 ? null : lineOfOffset(foodSource, foodSource.indexOf(block.body) + index)
          })(),
    })
  }
  foodCards.sort((a, b) => a.defId - b.defId)

  // ── 事实 1：全体生效的料理清单 ──────────────────────────────────────
  const obtainableFood = foodCards.filter((card) => card.obtainable)
  const wholeTeam = obtainableFood.filter((card) => card.noPerTargetCandidate)
  const wholeTeamIds = wholeTeam.map((card) => card.defId)
  const promptFact1 = findPromptLine(
    prompts,
    "plan-schema-spec.md",
    /combatFood.*333011.*333012/,
  )
  const claimedScope = promptFact1 === null
    ? ""
    : (/`combatFood`\s*class\s*:?\s*([^)]*)/.exec(promptFact1.text)?.[1] ?? "")
  const claimed = [...claimedScope.matchAll(/\b(\d{6})\b/g)]
    .map((match) => Number(match[1]))
    .filter((id) => foodCards.some((card) => card.defId === id))
  const claimedUnique = [...new Set(claimed)].sort((a, b) => a - b)

  const satiated = data.entities.get(SATIATED_STATUS_DEF_ID) as
    | { varConfigs?: Record<string, { initialValue?: number }>; skills?: readonly { triggerOn?: string }[] }
    | undefined
  const satiatedDuration = satiated?.varConfigs?.duration?.initialValue ?? null
  const satiatedRoundEnd = (satiated?.skills ?? []).some((skill) => skill.triggerOn === "onRoundEnd")
  const missingSatiated = obtainableFood.filter((card) => !card.satiatedBySource)
  const slowFood = obtainableFood.filter((card) => !card.fast)

  const facts: FactResult[] = [
    {
      id: "fact1",
      claim: "全体生效的料理清单（提示词把 combatFood 类枚举为 333011、333012）",
      verdict: claimedUnique.length === wholeTeamIds.length
        && claimedUnique.every((id) => wholeTeamIds.includes(id))
        ? "consistent"
        : "inconsistent",
      detail: `提示词 ${promptFact1 === null ? "未定位" : `plan-schema-spec.md:${promptFact1.line}`} 写 ${JSON.stringify(claimedUnique)}；`
        + `数据侧可获取料理 ${obtainableFood.length} 张，其中无逐目标候选（全体生效）${wholeTeamIds.length} 张 ${JSON.stringify(wholeTeamIds)}`,
    },
    {
      id: "fact2",
      claim: "每个角色每回合最多食用一次料理",
      verdict: missingSatiated.length === 0 && satiatedDuration === 1 && satiatedRoundEnd ? "partial" : "inconsistent",
      detail: `饱腹 ${SATIATED_STATUS_DEF_ID} duration=${String(satiatedDuration)}、onRoundEnd=${String(satiatedRoundEnd)}；`
        + `可获取料理 ${obtainableFood.length} 张，数据源施加饱腹 ${obtainableFood.length - missingSatiated.length} 张`
        + (missingSatiated.length > 0 ? `，缺：${JSON.stringify(missingSatiated.map((card) => card.defId))}` : "")
        + "；候选过滤由引擎执行（人工核对项 M1）",
    },
    {
      id: "fact3",
      claim: "料理是快动作",
      verdict: slowFood.length === 0 ? "consistent" : "inconsistent",
      detail: `可获取料理 ${obtainableFood.length} 张，打牌技能 shouldFast=true ${obtainableFood.length - slowFood.length} 张`
        + (slowFood.length > 0 ? `，非快动作：${JSON.stringify(slowFood.map((card) => card.defId))}` : ""),
    },
  ]

  const promptFact2 = findPromptLine(
    prompts,
    "game-rules.md",
    /Food: each character can eat at most 1 food/,
  )
  const promptFact3 = findPromptLine(prompts, "game-rules.md", /food \/ equipment \/ support cards.*fast action/)

  console.log(`== D2 事实核对（${options.version}）==`)
  for (const fact of facts) {
    console.log(`\n${fact.id}：${fact.claim}`)
    console.log(`  结论：${fact.verdict === "consistent" ? "一致" : fact.verdict === "partial" ? "部分一致（数据面）" : "不一致"}`)
    console.log(`  依据：${fact.detail}`)
  }
  if (promptFact2) console.log(`\n事实 2 提示词原文：game-rules.md:${promptFact2.line} ${promptFact2.text.trim()}`)
  if (promptFact3) console.log(`事实 3 提示词原文：game-rules.md:${promptFact3.line} ${promptFact3.text.trim()}`)
  console.log(`\n提示词原文（事实 1）：plan-schema-spec.md:${promptFact1?.line ?? "?"}`)

  console.log("\n全体生效料理（数据证据）：")
  for (const card of wholeTeam) {
    console.log(
      `  ${card.defId}：${relativeFoodSource}:${card.sourceLine ?? "?"} 定义，`
      + `${relativeFoodSource}:${card.combatFoodLine ?? "?"} .combatFood()`,
    )
  }
  const generatedWholeTeam = foodCards.filter(
    (card) => !card.obtainable && card.noPerTargetCandidate,
  )
  if (generatedWholeTeam.length > 0) {
    console.log(`  （不可获取的生成牌同样无逐目标候选：${generatedWholeTeam.map((card) => card.defId).join(", ")}）`)
  }

  console.log("\n人工核对清单：")
  console.log(
    "  M1 每回合每角色最多一次：数据只声明目标 query 排除饱腹角色、饱腹 oneDuration；"
    + "真正在打牌候选枚举时过滤角色需要求值 getTarget(state)，静态探针无法提供 GameState，"
    + "故引擎侧过滤未核验。",
  )

  if (options.out !== null) {
    const outPath = path.resolve(process.cwd(), options.out)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(
      outPath,
      `${JSON.stringify({
        version: options.version,
        facts,
        promptLines: {
          fact1: promptFact1 === null ? null : `plan-schema-spec.md:${promptFact1.line}`,
          fact2: promptFact2 === null ? null : `game-rules.md:${promptFact2.line}`,
          fact3: promptFact3 === null ? null : `game-rules.md:${promptFact3.line}`,
        },
        foodCards,
        wholeTeamIds,
        claimedWholeTeamIds: claimedUnique,
      }, null, 2)}\n`,
      "utf8",
    )
    console.log(`\n结果写入 ${outPath}`)
  }

  if (facts.some((fact) => fact.verdict === "inconsistent" || fact.verdict === "partial")) {
    process.exitCode = 0
  }
}

main()
