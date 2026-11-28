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
 * model-matrix.ts —— 排查线五 E2：语料里各运行目录的计划份数与版本分布。
 *
 * 只读 `output/plan-oneshot` 下既有的计划产物（零外部调用、零模型 API）：
 *   plan.side0.json / plan.side1.json / portfolio.side0.json
 * 每个含计划文件的目录记为一条「运行目录」，按计划里的 `author`（模型名）与
 * `context.gameVersion`（游戏版本）汇总份数；`sampling` 里记录的 reasoningEffort
 * 与温度、种子一并统计，用来回答「思考模式是否按模型分别记录」。
 *
 * 死规则统计依赖线二的 `scripts/audit/capability-gaps/dead-rule-scan.ts`；该文件不存在
 * 时本脚本只统计份数与版本，并在产物里写 `deadRuleScan: "missing"`。
 *
 * 用法（在 packages/gi-agent 下）：
 *   pnpm exec gnx scripts/audit/capability-gaps/model-matrix.ts
 *
 * 产物：output/capability-gap-audit-20261023/line5/model-matrix.json 与 .md
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const CORPUS_DIR = join(PKG_DIR, "output", "plan-oneshot")
const OUTPUT_DIR = join(PKG_DIR, "output", "capability-gap-audit-20261023", "line5")
const DEAD_RULE_SCAN = join(PKG_DIR, "scripts", "audit", "capability-gaps", "dead-rule-scan.ts")
const DEAD_RULE_OUT = join(PKG_DIR, "output", "capability-gap-audit-20261023", "line2", "dead-rules.json")

const PLAN_FILE_RE = /^plan\.side([01])\.json$/
const PORTFOLIO_FILE_RE = /^portfolio\.side([01])\.json$/
/** 同一批采样在别的目录用的命名（plan-author 单跑）：plan.json / plan.N.json / plan.N.budget.json。 */
const OTHER_PLAN_FILE_RE = /^plan(\.\d+)?(\.budget)?\.json$/

interface PlanFile {
  file: string
  /** side = plan.side0/1.json；single = plan.N.json 一类单跑产物；side 字段此时为 null。 */
  kind: "side" | "single"
  side: 0 | 1 | null
  author: string
  gameVersion: string
  reasoningEffort: string | null
  temperature: number | null
  seed: number | null
  ruleCount: number
  phaseCount: number
  planId: string | null
  /** 线二 dead-rule-scan 的逐份读数（该产物不存在时为 null）。 */
  deadRules: number | null
}

interface RunDir {
  dir: string
  plans: PlanFile[]
  portfolios: string[]
}

function collectRunDirs(root: string): RunDir[] {
  const out: RunDir[] = []
  const visit = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const plans: PlanFile[] = []
    const portfolios: string[] = []
    const childDirs: string[] = []
    for (const entry of entries) {
      if (entry.isDirectory()) {
        // game-* 目录只放对局产物，没有计划文件，剪掉以免遍历 4000+ 目录。
        if (!/^game-\d+$/.test(entry.name)) childDirs.push(join(dir, entry.name))
        continue
      }
      const planMatch = PLAN_FILE_RE.exec(entry.name)
      const otherMatch = planMatch === null ? OTHER_PLAN_FILE_RE.exec(entry.name) : null
      if (planMatch !== null || otherMatch !== null) {
        const full = join(dir, entry.name)
        try {
          const raw = JSON.parse(readFileSync(full, "utf-8")) as Record<string, unknown>
          const context = raw.context as Record<string, unknown> | undefined
          const sampling = raw.sampling as Record<string, unknown> | undefined
          plans.push({
            file: full.slice(PKG_DIR.length + 1),
            deadRules: null,
            kind: planMatch !== null ? "side" : "single",
            side: planMatch === null ? null : planMatch[1] === "0" ? 0 : 1,
            author: typeof raw.author === "string" ? raw.author : "(unset)",
            gameVersion: typeof context?.gameVersion === "string" ? context.gameVersion : "(unset)",
            reasoningEffort: typeof sampling?.reasoningEffort === "string" ? sampling.reasoningEffort : null,
            temperature: typeof sampling?.temperature === "number" ? sampling.temperature : null,
            seed: typeof sampling?.seed === "number" ? sampling.seed : null,
            ruleCount: Array.isArray(raw.rules) ? raw.rules.length : 0,
            phaseCount: Array.isArray(raw.phases) ? raw.phases.length : 0,
            planId: typeof raw.planId === "string" ? raw.planId : null,
          })
        } catch {
          // 解析失败的计划不参与统计（保留原文件不动）。
        }
        continue
      }
      if (PORTFOLIO_FILE_RE.test(entry.name)) portfolios.push(join(dir, entry.name).slice(PKG_DIR.length + 1))
    }
    if (plans.length > 0 || portfolios.length > 0) out.push({ dir: dir.slice(PKG_DIR.length + 1), plans, portfolios })
    for (const child of childDirs) visit(child)
  }
  visit(root)
  return out
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function main(): void {
  const runDirs = collectRunDirs(CORPUS_DIR)
  // 线二产物存在时按绝对路径对齐，把「该份计划有多少条死规则」并进 E2 的按模型统计。
  let deadRulePlans = 0
  if (existsSync(DEAD_RULE_OUT)) {
    try {
      const scan = JSON.parse(readFileSync(DEAD_RULE_OUT, "utf-8")) as {
        perPlan?: Array<{ plan: string; rules: number; deadRules: number }>
      }
      const byPath = new Map<string, { rules: number; deadRules: number }>()
      for (const row of scan.perPlan ?? []) byPath.set(resolve(row.plan), row)
      for (const run of runDirs) {
        for (const plan of run.plans) {
          const row = byPath.get(resolve(join(PKG_DIR, plan.file)))
          if (row === undefined) continue
          plan.deadRules = row.deadRules
          deadRulePlans++
        }
      }
    } catch {
      // 产物损坏：按「读不到」处理，不影响份数统计。
    }
  }
  const byModelVersion = new Map<string, number>()
  const byVersion = new Map<string, number>()
  const byModel = new Map<string, number>()
  const byReasoning = new Map<string, number>()
  const byKind = new Map<string, number>()
  const byModelVersionDead = new Map<string, { plans: number; plansWithDead: number; rules: number; deadRules: number }>()
  let planTotal = 0
  let portfolioTotal = 0
  for (const run of runDirs) {
    for (const plan of run.plans) {
      planTotal++
      bump(byKind, plan.kind)
      bump(byModelVersion, `${plan.author}\u0000${plan.gameVersion}`)
      bump(byVersion, plan.gameVersion)
      bump(byModel, plan.author)
      bump(byReasoning, plan.reasoningEffort ?? "(unset)")
      if (plan.deadRules !== null) {
        const key = `${plan.author}\u0000${plan.gameVersion}`
        const acc = byModelVersionDead.get(key) ?? { plans: 0, plansWithDead: 0, rules: 0, deadRules: 0 }
        acc.plans++
        acc.rules += plan.ruleCount
        acc.deadRules += plan.deadRules
        if (plan.deadRules > 0) acc.plansWithDead++
        byModelVersionDead.set(key, acc)
      }
    }
    portfolioTotal += run.portfolios.length
  }
  const deadRuleScan = existsSync(DEAD_RULE_SCAN) ? "ready" : "missing"

  const runDirRows = runDirs
    .map((run) => {
      const models = [...new Set(run.plans.map((p) => p.author))].sort()
      const versions = [...new Set(run.plans.map((p) => p.gameVersion))].sort()
      const sides = run.plans.reduce<Record<string, number>>((acc, p) => {
        const key = p.side === null ? "single" : `side${p.side}`
        acc[key] = (acc[key] ?? 0) + 1
        return acc
      }, {})
      return {
        dir: run.dir,
        models,
        versions,
        planCount: run.plans.length,
        sides,
        portfolioCount: run.portfolios.length,
        portfolios: run.portfolios,
      }
    })
    .toSorted((a, b) => b.planCount - a.planCount || (a.dir < b.dir ? -1 : 1))

  const modelVersionRows = [...byModelVersion.entries()]
    .map(([key, count]) => {
      const [model, version] = key.split("\u0000")
      const dead = byModelVersionDead.get(key)
      return {
        model,
        version,
        planCount: count,
        deadRulePlans: dead?.plans ?? 0,
        plansWithDeadRules: dead?.plansWithDead ?? 0,
        rules: dead?.rules ?? 0,
        deadRules: dead?.deadRules ?? 0,
      }
    })
    .toSorted((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : a.version < b.version ? -1 : 1))

  const payload = {
    generatedAt: new Date().toISOString(),
    corpus: CORPUS_DIR.slice(PKG_DIR.length + 1),
    deadRuleScan,
    deadRulePlans,
    runDirCount: runDirs.length,
    planTotal,
    portfolioTotal,
    byVersion: Object.fromEntries([...byVersion.entries()].toSorted()),
    byModel: Object.fromEntries([...byModel.entries()].toSorted()),
    byReasoningEffort: Object.fromEntries([...byReasoning.entries()].toSorted()),
    byPlanFileKind: Object.fromEntries([...byKind.entries()].toSorted()),
    modelVersionRows,
    runDirs: runDirRows,
  }

  mkdirSync(OUTPUT_DIR, { recursive: true })
  writeFileSync(join(OUTPUT_DIR, "model-matrix.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf-8")

  const lines: string[] = []
  lines.push("# 线五 E2：语料计划份数与版本分布")
  lines.push("")
  lines.push(`生成时间：${payload.generatedAt}`)
  lines.push(`死规则扫描脚本（line2 dead-rule-scan.ts）：${deadRuleScan === "ready" ? "已就绪" : "不存在，本次只统计份数与版本"}`)
  lines.push("")
  lines.push(`运行目录 ${runDirs.length} 个；计划文件 ${planTotal} 份；portfolio 文件 ${portfolioTotal} 份。`)
  lines.push("")
  lines.push("## 按模型 × 版本")
  lines.push("")
  lines.push("| 模型 | 版本 | 计划份数 | 有线二死规则读数 | 含死规则的份数 | 规则总数 | 死规则条数 |")
  lines.push("|---|---|---|---|---|---|---|")
  for (const row of modelVersionRows) {
    lines.push(
      `| ${row.model} | ${row.version} | ${row.planCount} | ${row.deadRulePlans} | ${row.plansWithDeadRules} | ${row.rules} | ${row.deadRules} |`,
    )
  }
  lines.push("")
  lines.push("## 按运行目录")
  lines.push("")
  lines.push("| 运行目录 | 模型 | 版本 | 计划份数 | side0/side1 | 单跑 plan.N | portfolio |")
  lines.push("|---|---|---|---|---|---|---|")
  for (const row of runDirRows) {
    lines.push(
      `| ${row.dir} | ${row.models.join(", ")} | ${row.versions.join(", ")} | ${row.planCount} | ${row.sides.side0 ?? 0}/${row.sides.side1 ?? 0} | ${row.sides.single ?? 0} | ${row.portfolioCount} |`,
    )
  }
  lines.push("")
  writeFileSync(join(OUTPUT_DIR, "model-matrix.md"), `${lines.join("\n")}\n`, "utf-8")

  console.log(`死规则扫描脚本：${deadRuleScan}`)
  console.log("按文件命名：", JSON.stringify(payload.byPlanFileKind))
  console.log(`运行目录 ${runDirs.length} 个，计划 ${planTotal} 份，portfolio ${portfolioTotal} 份`)
  console.log("按模型：", JSON.stringify(payload.byModel))
  console.log("按版本：", JSON.stringify(payload.byVersion))
  console.log("按思考档：", JSON.stringify(payload.byReasoningEffort))
  for (const row of modelVersionRows) {
    console.log(
      `  ${row.model} @ ${row.version}: 计划 ${row.planCount}，死规则读数 ${row.deadRulePlans} 份，含死规则 ${row.plansWithDeadRules} 份，死规则 ${row.deadRules}/${row.rules} 条`,
    )
  }
  console.log(`线二读数对齐到 ${deadRulePlans} 份计划`)
  for (const row of runDirRows.slice(0, 12)) console.log(`  ${row.dir}: ${row.planCount}（${row.models.join(",")}；${row.versions.join(",")}）`)
}

main()
