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
 * card-target-census — 排查线一 A1：把「打出每张牌时玩家要选什么」做成静态清单。
 *
 * 判定链（口径来自 docs/capability-gap-audit-plan.md 的 A1 节）：
 * 1. 在指定版本的数据里取每张卡牌定义（eventCard / equipment / support 实体）的打牌
 *    技能，调用 `initiativeSkillConfig.getTarget(undefined, undefined)`：
 *    - 返回 `[{ targets: [] }]` ⇒ 无逐目标候选（core 的 `generateTargetList` 在
 *      getter 为空时短路返回 `[[]]`，见 core/src/builder/skill.ts:1269）；
 *    - 抛错 ⇒ 有目标来源，目标集合要用真实状态求值；
 *    - 其它形态 ⇒ 静态即可求值的候选列表（本次语料里未出现，仍如实记录）。
 * 2. 有目标来源的牌，再读数据源码里的 builder 链，把目标来源分成三类：
 *    - per-self-character：查询对象是「我方角色」，每个我方角色各一个候选。判据是
 *      效果归属：定义块内引用选中目标（字面 `@targets` 或 JS 侧的 `e.targets[0]`），
 *      或目标来自隐式 getter（`.food` / `.combatFood` / `.talent` / `.weapon` 等装备
 *      getter，含 `.nightsoulTechnique`）。不再单列「全体我方角色」：查询对象是我方
 *      角色、效果又读 `e.targets[0]` 的牌同样归入本类；
 *    - specified-query：查询对象是召唤物 / 支援 / 装备条件 / 对手，或多段查询（第二段
 *      引用 `@targets.N`）。
 *    旧产物里的 `all-self-characters` 类别已删除。读取旧 JSON 的脚本自行保留该类名
 *    兼容（见 cross-compare.ts / v630-empirical.ts 的 CHARACTER_CLASSES）。
 *
 * 用法（在 packages/gi-agent 下）：
 *   pnpm exec gnx scripts/audit/capability-gaps/card-target-census.ts
 *   pnpm exec gnx scripts/audit/capability-gaps/card-target-census.ts --versions=v4.8.0,v6.6.0
 * 产物缺省写入 output/capability-gap-audit-20261023/line1/card-target-census.json。
 */

import { createRequire } from "node:module"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { CURRENT_VERSION, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { buildCardFaceTable } from "../../../src/runtime/plan-oneshot/card-face-table.js"

/** 目标来源分类（见文件头第 2 步）。 */
export type CardTargetClass =
  | "no-per-target"
  | "per-self-character"
  | "specified-query"
  | "unknown"

/** 单张卡牌的打牌技能探针结果。 */
export interface SkillProbe {
  skillId: number
  /** no-per-target：getter 返回 [{ targets: [] }]；needs-state：抛错；static-list：可直接求值 */
  outcome: "no-per-target" | "needs-state" | "static-list" | "no-getter"
  /** static-list 形态下的候选 target 数（每项是单条候选的 target 个数） */
  staticTargetCounts?: number[]
  /** needs-state 形态下 getter 抛错的简短原因（取第一行） */
  error?: string
}

/** 一张卡牌的静态分类记录。 */
export interface CardTargetRecord {
  defId: number
  name: string
  /** 数据侧的实体类别（eventCard / equipment / support 等） */
  entityType: string
  /** 是否属于「牌」（可从手牌打出：eventCard / equipment / support） */
  handCard: boolean
  skills: SkillProbe[]
  targetClass: CardTargetClass
  /** 源码里出现的显式目标查询（`.addTarget("…")` / `.target("…")`） */
  queries: string[]
/** 隐式目标来源（`.food()` / `.combatFood()` / `.talent(…)` / 各装备 getter，含 `.nightsoulTechnique()`） */
  implicit: string[]
  /** 定义块内是否引用 `@targets`（选中目标参与效果求值） */
  usesTargetsReference: boolean
  source: { file: string; line: number } | null
}

export interface VersionCensus {
  gameVersion: string
  counts: {
    entities: number
    handCards: number
    withInitiativeSkill: number
    byClass: Record<CardTargetClass, number>
  }
  cards: CardTargetRecord[]
}

// ── 数据源码块解析（与 card-face-table.ts 的 parseFile 同口径：行首锚定 + `.done()` 配对）──

const START_RE =
  /^[ \t]*(?:export\s+)?(?:const|let)\s+(\[[^\]]*\]|\w+)\s*(?::[^=]*)?=\s*(character|skill|summon|status|combatStatus|attachment|extension|card)\((\d+)/gm
const END_RE = /^[ \t]*\.(?:done|reserve)\(\)/gm

interface SourceBlock {
  block: string
  line: number
  builder: string
}

/**
 * 在数据源码里定位 defId 的 builder 定义块；同文件同 id 多定义时取第一个。
 *
 * `builder` 过滤是必要的：同一个 defId 可以是扩展（extension）与卡牌（card）两个定义
 * （例如 211081 既是「起死回骸」也是同名扩展开关），取错块会把扩展块里的事实当成卡牌
 * 的打牌技能事实。
 */
function findBlock(source: string, defId: number, builder: string): SourceBlock | null {
  const starts = [...source.matchAll(START_RE)]
  const ends = [...source.matchAll(END_RE)]
  let ei = 0
  for (const m of starts) {
    const startIdx = m.index!
    while (ei < ends.length && ends[ei].index! < startIdx) ei++
    const endIdx = ei < ends.length ? ends[ei].index! : source.length
    if (Number(m[3]) === defId && m[2] === builder) {
      const line = source.slice(0, startIdx).split("\n").length
      return { block: source.slice(startIdx, endIdx), line, builder: m[2] }
    }
    if (ei < ends.length) ei++
  }
  return null
}

/** 数据包 src 目录：先用 `@gi-tcg/data` 的内部源码子路径解析，再退回 monorepo 相对布局。 */
function dataSrcDir(): string | null {
  const require = createRequire(import.meta.url)
  for (const specifier of ["@gi-tcg/data/package.json", "@gi-tcg/data/internal/index.ts"]) {
    try {
      const resolved = require.resolve(specifier)
      const dir = join(dirname(resolved), specifier.endsWith("package.json") ? "src" : "")
      readFileSync(join(dir, "commons.ts"))
      return dir
    } catch {
      // 该解析路径不可用，继续试下一条
    }
  }
  const relative = resolve(import.meta.dirname, "..", "..", "..", "..", "data", "src")
  try {
    readFileSync(join(relative, "commons.ts"))
    return relative
  } catch {
    return null
  }
}

// ── 卡牌目标分类 ────────────────────────────────────────────────────────────

/** 显式目标查询：`.addTarget(…)` / `.target(…)` / `.equipment(…)`，实参可为双引号或模板串。 */
const QUERY_RE = /\.(?:addTarget|target|equipment)\(\s*[`"]([^`"]*)[`"]/g
const IMPLICIT_FOOD_RE = /^[ \t]*\.food\(/m
const IMPLICIT_COMBAT_FOOD_RE = /^[ \t]*\.combatFood\(/m
const IMPLICIT_TALENT_RE = /^[ \t]*\.talent\(/m
const IMPLICIT_EQUIPMENT_RE = /^[ \t]*\.(?:weapon|artifact|technique|equipment|nightsoulTechnique)\(/m
const IMPLICIT_EVENT_TALENT_RE = /^[ \t]*\.eventTalent\(/m
/** 定义块内是否引用选中目标：字面 `@targets`（query DSL）或 JS 侧 `e.targets[0]`。 */
const TARGETS_REF_RE = /@targets\b|\.targets\[\d+\]/

/** 查询串是否以「我方角色」为对象（`my characters` / `my character …`）。 */
function isSelfCharacterQuery(query: string): boolean {
  return /^my character(s)?(\s|$)/.test(query)
}

/** 一条查询是否引用前一段目标（多段枚举的第二段）。 */
function isDependentQuery(query: string): boolean {
  return query.includes("@targets.")
}

interface BlockFacts {
  queries: string[]
  implicit: string[]
  usesTargetsReference: boolean
}

function blockFactsOf(block: string): BlockFacts {
  const queries: string[] = []
  for (const m of block.matchAll(QUERY_RE)) if (!queries.includes(m[1])) queries.push(m[1])
  const implicit: string[] = []
  if (IMPLICIT_FOOD_RE.test(block)) implicit.push("food")
  if (IMPLICIT_COMBAT_FOOD_RE.test(block)) implicit.push("combatFood")
  if (IMPLICIT_TALENT_RE.test(block)) implicit.push("talent")
  if (IMPLICIT_EQUIPMENT_RE.test(block)) implicit.push("equipment")
  if (IMPLICIT_EVENT_TALENT_RE.test(block)) implicit.push("eventTalent")
  return { queries, implicit, usesTargetsReference: TARGETS_REF_RE.test(block) }
}

/**
 * 有目标来源的牌再分类。判定顺序：
 * 1. 任一显式查询的对象不是「我方角色」，或存在引用 `@targets` 的第二段查询 ⇒ 指定查询；
 * 2. 全部是「我方角色」查询 ⇒ 每个我方角色各一个目标（效果是否读 `e.targets[0]` 不改变候选值域）；
 * 3. 无显式查询但有隐式 getter（food / 装备 / 天赋）⇒ 每个我方角色各一个目标；
 * 4. 其余（getter 来自读不到的位置）⇒ unknown，不猜。
 */
function classifyTargetSource(facts: BlockFacts): CardTargetClass {
  if (facts.queries.length > 0) {
    if (facts.queries.some((q) => !isSelfCharacterQuery(q) || isDependentQuery(q))) {
      return "specified-query"
    }
    return "per-self-character"
  }
  if (facts.implicit.some((x) => x !== "combatFood")) {
    return "per-self-character"
  }
  return "unknown"
}

// ── 探针 ────────────────────────────────────────────────────────────────────

interface InitiativeSkillLike {
  id: number
  initiativeSkillConfig?: { getTarget?: unknown } | null
}

function probeSkill(skill: InitiativeSkillLike): SkillProbe {
  const cfg = skill.initiativeSkillConfig
  if (!cfg || typeof cfg.getTarget !== "function") {
    return { skillId: skill.id, outcome: "no-getter" }
  }
  try {
    const lists = (cfg.getTarget as (state: unknown, info: unknown) => unknown)(undefined, undefined)
    if (!Array.isArray(lists)) {
      return { skillId: skill.id, outcome: "static-list" }
    }
    const counts = lists.map((item) => {
      const targets = (item as { targets?: unknown } | null)?.targets
      return Array.isArray(targets) ? targets.length : -1
    })
    if (counts.length === 1 && counts[0] === 0) {
      return { skillId: skill.id, outcome: "no-per-target" }
    }
    return { skillId: skill.id, outcome: "static-list", staticTargetCounts: counts }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { skillId: skill.id, outcome: "needs-state", error: message.split("\n")[0] }
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

const HAND_CARD_TYPES = new Set(["eventCard", "equipment", "support"])

function censusOfVersion(gameVersion: string, srcDir: string | null): VersionCensus {
  const data = getData(gameVersion as Version)
  const table = buildCardFaceTable({ gameVersion })
  const fileCache = new Map<string, string>()
  const cards: CardTargetRecord[] = []
  const byClass: Record<CardTargetClass, number> = {
    "no-per-target": 0,
    "per-self-character": 0,
    "specified-query": 0,
    "unknown": 0,
  }
  let entities = 0
  let handCards = 0
  let withInitiativeSkill = 0
  for (const [defId, def] of data.entities) {
    entities++
    const entityType = String(def.type)
    const handCard = HAND_CARD_TYPES.has(entityType)
    if (handCard) handCards++
    const skills = (def.skills ?? []) as unknown as InitiativeSkillLike[]
    const probes = skills
      .filter((s) => s.initiativeSkillConfig != null)
      .map((s) => probeSkill(s))
    if (probes.length === 0) continue
    withInitiativeSkill++

    const face = table.get(defId)
    const relFile = face?.sourceFile ?? null
    let facts: BlockFacts = { queries: [], implicit: [], usesTargetsReference: false }
    let source: { file: string; line: number } | null = null
    if (relFile !== null && srcDir !== null) {
      let sourceText = fileCache.get(relFile)
      if (sourceText === undefined) {
        try {
          sourceText = readFileSync(join(srcDir, relFile), "utf-8")
        } catch {
          sourceText = ""
        }
        fileCache.set(relFile, sourceText)
      }
      if (sourceText !== "") {
        const found = findBlock(sourceText, defId, "card")
        if (found !== null) {
          facts = blockFactsOf(found.block)
          source = { file: relFile, line: found.line }
        }
      }
    }

    const hasTargetSource = probes.some((p) => p.outcome === "needs-state" || p.outcome === "static-list")
    const allNoPerTarget = probes.every((p) => p.outcome === "no-per-target")
    let targetClass: CardTargetClass
    if (allNoPerTarget) {
      targetClass = "no-per-target"
    } else if (hasTargetSource) {
      targetClass = classifyTargetSource(facts)
    } else {
      targetClass = "unknown"
    }
    byClass[targetClass]++

    cards.push({
      defId,
      name: table.nameOf?.(defId) ?? "",
      entityType,
      handCard,
      skills: probes,
      targetClass,
      queries: facts.queries,
      implicit: facts.implicit,
      usesTargetsReference: facts.usesTargetsReference,
      source,
    })
  }
  cards.sort((a, b) => a.defId - b.defId)
  return {
    gameVersion,
    counts: { entities, handCards, withInitiativeSkill, byClass },
    cards,
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      versions: { type: "string", default: "" },
      out: { type: "string", default: "output/capability-gap-audit-20261023/line1/card-target-census.json" },
    },
    strict: true,
  })
  const versions = (values.versions ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "")
  const wanted = versions.length > 0 ? versions : [CURRENT_VERSION, "v4.0.0", "v4.8.0", "v6.6.0"]
  const srcDir = dataSrcDir()
  const censuses: VersionCensus[] = []
  for (const version of [...new Set(wanted)]) {
    const census = censusOfVersion(version, srcDir)
    censuses.push(census)
    const c = census.counts
    console.log(
      `\n== ${version} == entities=${c.entities} handCards=${c.handCards} withInitiative=${c.withInitiativeSkill}`,
    )
    console.log(
      "   " +
        Object.entries(c.byClass)
          .map(([k, v]) => `${k}=${v}`)
          .join("  "),
    )
    const interesting = census.cards.filter((x) => x.targetClass !== "no-per-target" && x.handCard)
    console.log(`   有目标来源的手牌：${interesting.length}`)
    for (const card of interesting) {
      console.log(
        `   ${card.defId} ${card.name} [${card.targetClass}] queries=${JSON.stringify(card.queries)}` +
          ` implicit=${JSON.stringify(card.implicit)}@targets=${card.usesTargetsReference} ` +
          `${card.source?.file ?? "?"}:${card.source?.line ?? "?"}`,
      )
    }
  }
  const outPath = resolve(values.out ?? "")
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        dataSrcDir: srcDir,
        versions: censuses,
      },
      null,
      2,
    ),
  )
  console.log(`\n写入 ${outPath}`)
}

main()
