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
 * 交互复核汇总 CLI（只读；不写 summary-20261116.md）。
 *
 * 用法（cwd = packages/gi-agent）：
 *   pnpm exec gnx scripts/ops/interactive-review/run-summary.ts \
 *     --session live-3921-20261116 \
 *     --records output/interactive-plan-review-20261113/live-3921-20261116.jsonl \
 *     [--ticks output/interactive-plan-review-20261113/ticks/live-3921-20261116] \
 *     [--plan0 output/<batch>/arm-<id>/plan.side0.json] [--plan1 …/plan.side1.json] \
 *     [--out <path.md>] [--check] [--expect-rows 22/1/1]
 *
 * 缺 `--ticks` 时按"旧会话"汇总：逐拍证据计 0，所有旧缺口进限制节，不推测。
 * `--check` 额外输出 P2-7 标注审计（能力分类 / 证据等级 / 第二复核 / correction schema），
 * error 非零退出；旧记录（v1）违反口径只记 warning，由限制节点名，不把历史判成违约。
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { readTickEvidenceDir } from "./evidence.js"
import type { ArmPlanEntry, ArmPlans } from "./plan-identity.js"
import { armPlansOf, checkPlanIdentity, planIdentityOf, withIdentityFindings } from "./plan-identity.js"
import { parseJsonl, upgradeLegacyRecord } from "./legacy.js"
import type { SessionMeta } from "./summary.js"
import { renderSummaryMarkdown, summarizeSession } from "./summary.js"
import type { CodeVersion, OpponentRecord, PlanIdentity, ReviewRecordV2, TickEvidenceV1 } from "./schema.js"

function argOf(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"))
}

function entryOf(path: string): ArmPlanEntry {
  const j = readJson(path) as Record<string, any>
  return {
    path,
    planId: typeof j.planId === "string" ? j.planId : "",
    parentPlanId: typeof j.parentPlanId === "string" ? j.parentPlanId : null,
    deckCode: typeof j.context?.deckCode === "string" ? j.context.deckCode : null,
    declaredOpponent: typeof j.context?.opponent?.kind === "string" ? j.context.opponent.kind : null,
  }
}

function readTicks(dir: string): TickEvidenceV1[] {
  if (!existsSync(dir)) return []
  const res = readTickEvidenceDir(dir, {
    readdir: readdirSync,
    readFile: (f) => readFileSync(f, "utf8"),
    isDirectory: (p) => statSync(p).isDirectory(),
    join,
  })
  for (const b of res.badLines) console.error(`[warn] ${b.file}#${b.line}: ${b.error}`)
  if (res.duplicatesSkipped > 0) {
    console.error(`[info] 跳过 ${res.duplicatesSkipped} 条重复拍（同一拍同时存在于 JSON 与 JSONL）`)
  }
  return res.ticks
}

function main(): void {
  const session = argOf("session")
  const recordsPath = argOf("records")
  if (!session || !recordsPath) {
    console.error("usage: run-summary.ts --session <id> --records <jsonl> [--ticks <dir>] [--plan0 <path>] [--plan1 <path>] [--out <md>]")
    process.exit(2)
  }
  const plan0 = argOf("plan0")
  const plan1 = argOf("plan1")
  const registry: ArmPlans[] = []
  let planJson: unknown
  const plans: PlanIdentity[] = []
  if (plan0 && plan1 && existsSync(plan0) && existsSync(plan1)) {
    const e0 = entryOf(plan0)
    const e1 = entryOf(plan1)
    const arm = armPlansOf(plan0.slice(0, plan0.lastIndexOf("/")), e0, e1)
    registry.push(arm)
    planJson = readJson(plan0)
    for (const side of [0, 1] as const) {
      const entry = side === 0 ? e0 : e1
      const id = withIdentityFindings(
        planIdentityOf({
          side,
          path: entry.path,
          planId: entry.planId,
          parentPlanId: entry.parentPlanId,
          source: arm.source,
          declaredOpponent: entry.declaredOpponent,
        }),
        [],
      )
      plans.push(withIdentityFindings(id, checkPlanIdentity(id, registry)))
    }
  } else if (plan0 && existsSync(plan0)) {
    const e0 = entryOf(plan0)
    planJson = readJson(plan0)
    const id = planIdentityOf({ side: 0, path: e0.path, planId: e0.planId, parentPlanId: e0.parentPlanId })
    plans.push(withIdentityFindings(id, checkPlanIdentity(id)))
  }

  const ticksDir = argOf("ticks")
  const ticks = ticksDir ? readTicks(resolve(ticksDir)) : []

  const parsed = parseJsonl(readFileSync(recordsPath, "utf8"))
  if (parsed.badLines.length > 0) {
    console.error(`[warn] ${parsed.badLines.length} 行无法解析：${parsed.badLines.map((b) => `#${b.line}`).join(",")}`)
  }
  const records: ReviewRecordV2[] = parsed.records.map(upgradeLegacyRecord)

  const firstTick = ticks[0]
  const opponent: OpponentRecord | null = firstTick?.opponent ?? null
  const codeVersion: CodeVersion | null = firstTick?.codeVersion ?? null
  const meta: SessionMeta = {
    session,
    game: firstTick?.game ?? null,
    plans: plans.length > 0 ? plans : firstTick ? [firstTick.plan] : [],
    opponent,
    p0MulliganDeviated: firstTick ? firstTick.p0MulliganDeviated : null,
    p0MulliganDeviatedSource: firstTick ? firstTick.p0MulliganDeviatedSource : "legacy-not-recorded",
    codeVersion,
  }

  // 行构成口径（P1-8 的 22 + 1 + 1）：`--expect-rows 22/1/1` 或 `22,1,1`
  const expectedRaw = argOf("expect-rows")
  let expectedRows: { decision: number; gameResult: number; followupCheck: number } | undefined
  if (expectedRaw) {
    const [decision, gameResult, followupCheck] = expectedRaw.split(/[,\/]/).map((x) => Number(x.trim()))
    if ([decision, gameResult, followupCheck].every((n) => Number.isInteger(n) && n >= 0)) {
      expectedRows = { decision, gameResult, followupCheck }
    } else {
      console.error(`[warn] --expect-rows 解析失败：${expectedRaw}（应为 22/1/1）`)
    }
  }

  const summary = summarizeSession({ meta, records, ticks, planJson, registry, expectedRows })
  const md = renderSummaryMarkdown(summary)
  const out = argOf("out")
  if (out) {
    writeFileSync(out, md, "utf8")
    console.error(`[ok] 写出 ${out}`)
  } else {
    process.stdout.write(md)
  }

  // `--check`：只判不写（配合 --out 时仍写 md），审计发现打到 stderr，error 非零退出。
  if (process.argv.includes("--check")) {
    for (const f of summary.audit) console.error(`[${f.severity}] ${f.code} (${f.field}): ${f.message}`)
    const errors = summary.audit.filter((f) => f.severity === "error")
    const warnings = summary.audit.length - errors.length
    console.error(`[check] error ${errors.length} / warning ${warnings}`)
    process.exit(errors.length > 0 || summary.identity.unresolved > 0 ? 1 : 0)
  }
  process.exit(summary.identity.ok ? 0 : 1)
}

main()
