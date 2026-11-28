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
 * decision-value-reflect — reflect CLI 侧的 A/B 证据装配（协议 §6 / §8.5）。
 *
 * 与离线报告**同一批函数、同一批对象**：
 * - A 层读数 = `readRunSetDecisionValues`（`decision-value.ts` 的纯函数内核）；
 * - B 层路线 = `simulateRoute` + `compareRoutes`（引擎逐步结算，`SimAdapter` 接缝）；
 * - 渲染 = `decision-value-section.ts`（离线 `REPORT.md` 与 prompt 段同一格式函数）。
 *
 * 三个必须成立的性质：
 * 1. **同源**：prompt 段的数字与 `process-readouts/` 的报告对象逐字段同源（不另算一份）；
 * 2. **确定性**：同一批 run 目录、同一引擎版本 ⇒ 同一段字节（采样只看决策点类别与 `seq`）；
 * 3. **可失败**：任一局读不出来 / 任一点引擎异常 ⇒ 记 warning 并跳过该点，**不编数字**，
 *    并把警告回传给调用方（reflect 侧打印，不进 prompt）。
 */

import getData from "@gi-tcg/data"
import { SimAdapter } from "../../adapters/sim-adapter.js"
import {
  attributionOfEntry,
  routeOpportunityOf,
  summarizeDecisionValue,
  type DecisionValueInstance,
  type ReadoutDenominators,
} from "../decision-value.js"
import {
  actualRouteTemplate,
  compareRoutes,
  endRouteTemplate,
  sampleRoutePoints,
  simulateRoute,
  switchSkillRouteTemplate,
} from "../decision-value-routes.js"
import {
  formatDecisionValueReadoutsSection,
  formatRouteComparisonSection,
  type RouteComparisonRecord,
} from "./decision-value-section.js"
import {
  gameFactsOf,
  loadDecisionValueGame,
  readRunSetDecisionValues,
} from "./decision-value-io.js"
import { listGameDirs } from "./chain-stats-io.js"

export interface DecisionValueReflectSections {
  /** `# Decision-value readouts` 段（空串 = 本批无可判实例，不注入） */
  readoutsSection: string
  /** `# Route comparison` 段（空串 = 路线层未启用/无采样点） */
  routesSection: string
  /** 两段拼接（注入单位；空串 ⇒ 调用方按 off 处理，prompt 逐字节不变） */
  combined: string
  readouts: ReadoutDenominators[]
  instances: DecisionValueInstance[]
  routes: RouteComparisonRecord[]
  warnings: string[]
}

const EMPTY: DecisionValueReflectSections = {
  readoutsSection: "",
  routesSection: "",
  combined: "",
  readouts: [],
  instances: [],
  routes: [],
  warnings: [],
}

/** 每组证据目录 → 该组的 run 目录（`--run-dir` 已展开过，这里只做兜底去重） */
function uniqueDirs(dirs: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of dirs) {
    if (seen.has(dir)) continue
    seen.add(dir)
    out.push(dir)
  }
  return out
}

/**
 * 装配 reflect 的两段。`opts.routes === false` 时只算 A 层（零引擎），
 * 用于只需要读数证据的实验臂或离线演练。
 */
export async function buildDecisionValueReflectSections(opts: {
  runDirs: readonly string[]
  side: 0 | 1
  routes: boolean
  arm: string | null
  cell: string | null
}): Promise<DecisionValueReflectSections> {
  const runDirs = uniqueDirs(opts.runDirs)
  if (runDirs.length === 0) return EMPTY
  const warnings: string[] = []
  const readoutResult = await readRunSetDecisionValues(runDirs)
  warnings.push(...readoutResult.warnings)
  const instances: DecisionValueInstance[] = [...readoutResult.instances]
  const outerCounts = { ...readoutResult.outerCounts }
  outerCounts.routeOpportunity = 0
  const routes: RouteComparisonRecord[] = []

  if (opts.routes) {
    const engines = new Map<string, SimAdapter>()
    for (const runDir of runDirs) {
      let games: string[]
      try {
        games = await listGameDirs(runDir)
      } catch {
        warnings.push(`${runDir}: run 目录不可读，路线层跳过`)
        continue
      }
      for (const game of games) {
        const input = await loadDecisionValueGame(runDir, game, { side: opts.side })
        if (input === null) {
          warnings.push(`${runDir}/${game}: trace/state log 不可读，路线层跳过`)
          continue
        }
        const facts = gameFactsOf(input)
        const sampled = sampleRoutePoints(facts.samplePoints)
        const pairBySeq = new Map(facts.pairs.map((item) => [item.seq, item.pair]))
        const pointBySeq = new Map(facts.points.map((point) => [point.entry.seq, point]))
        let engine = engines.get(input.gameVersion)
        if (engine === undefined) {
          engine = new SimAdapter(getData(input.gameVersion))
          engines.set(input.gameVersion, engine)
        }
        const cfEngine = {
          legalActions: (state: Parameters<SimAdapter["legalActions"]>[0]) => engine.legalActions(state),
          step: (state: Parameters<SimAdapter["step"]>[0], actionIndex: number, actions: Parameters<SimAdapter["step"]>[2]) =>
            engine.step(state, actionIndex, actions),
        }
        for (const samplePoint of sampled) {
          const pair = pairBySeq.get(samplePoint.seq)
          const point = pointBySeq.get(samplePoint.seq)
          if (pair === undefined || point === undefined) {
            warnings.push(`${runDir}/${game}: seq=${samplePoint.seq} 无对齐状态，路线跳过`)
            continue
          }
          try {
            const actual = await simulateRoute(pair, actualRouteTemplate(point.entry.chosen), cfEngine)
            const switchSkill = await simulateRoute(pair, switchSkillRouteTemplate(), cfEngine)
            const end = await simulateRoute(pair, endRouteTemplate(), cfEngine)
            routes.push({
              comparison: compareRoutes({
                run: input.run,
                game: input.game,
                side: input.side,
                seq: samplePoint.seq,
                actual,
                candidates: [switchSkill, end],
              }),
              attribution: attributionOfEntry(point.entry),
            })
          } catch (error) {
            warnings.push(`${runDir}/${game}: seq=${samplePoint.seq} 路线推演异常（${(error as Error).message}），该点记 missing`)
          }
        }
      }
    }
    outerCounts.routeOpportunity = routes.length
    for (const record of routes) {
      instances.push(routeOpportunityOf({
        run: record.comparison.run,
        game: record.comparison.game,
        side: record.comparison.side,
        seq: record.comparison.seq,
        verdict: record.comparison.verdict,
        damageDelta: record.comparison.damageDelta,
        ...(record.comparison.reason !== undefined ? { reason: record.comparison.reason } : {}),
        witness: {
          counts: record.comparison.counts,
          actual: record.comparison.actual.status,
          settlement: record.comparison.settlement,
        },
      }, record.attribution))
    }
  }

  const readouts = summarizeDecisionValue(instances, outerCounts)
  const input = { arm: opts.arm, cell: opts.cell, readouts, instances, routes }
  const readoutsSection = formatDecisionValueReadoutsSection(input)
  const routesSection = opts.routes ? formatRouteComparisonSection(input) : ""
  const combined = `${readoutsSection}${routesSection !== "" ? `\n${routesSection}` : ""}`
  return { readoutsSection, routesSection, combined, readouts, instances, routes, warnings }
}
