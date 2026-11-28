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
 * search-behavior CLI（t3）。
 *
 * 用法（**不新增 package.json script**，与 DECISION §14 一致）：
 *
 * ```
 * cd packages/gi-agent
 * pnpm exec gnx src/evaluation/search-behavior/cli/run-search-behavior.ts records \
 *   --states <states.jsonl> --predictions <predictions.jsonl> --out <dir>
 *
 * pnpm exec gnx src/evaluation/search-behavior/cli/run-search-behavior.ts analyze \
 *   --in <dir> --config <analyze-config.json> --out <dir>
 * ```
 *
 * 两个子命令都**不签发研究标签**：
 * - `records` 只做 schema 校验、字段规范化与诊断落盘；
 * - `analyze` 只产出 `metrics.json` 与 `report-data.json`，分类候选由
 *   `assessment.candidateOnly` 标明无标签权（决策角色签发）。
 *
 * 没有 `--allow-test` 旗标：是否读 test 行只由 `analyze-config.json` 的
 * `formalExperimentApproved` 决定，避免在命令行上临时开口。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { analyze, reconcile } from "../analyze.js"
import {
  PREDICTIONS_SCHEMA,
  STATES_SCHEMA,
  type AnalyzeConfig,
  type DiagnosticRowRecord,
  type PredictionRowRecord,
  type StateRowRecord,
} from "../types.js"

const USAGE = `usage:
  gnx src/evaluation/search-behavior/cli/run-search-behavior.ts records \\
      --states <states.jsonl> --predictions <predictions.jsonl> --out <dir>
  gnx src/evaluation/search-behavior/cli/run-search-behavior.ts analyze \\
      --in <dir> --config <analyze-config.json> --out <dir>

notes:
  - 不新增 npm script（DECISION §14）：一律 pnpm exec gnx 直调。
  - records 只校验/规范化，不做任何计算。
  - analyze 不签发研究标签；test 行只在 config.formalExperimentApproved=true 时读取。`

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}

async function readJsonl<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf-8")
  const rows: T[] = []
  let lineNumber = 0
  for (const line of text.split(/\r?\n/)) {
    lineNumber += 1
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      rows.push(JSON.parse(trimmed) as T)
    } catch (error) {
      throw new Error(`${path}:${String(lineNumber)} is not valid JSON: ${(error as Error).message}`)
    }
  }
  return rows
}

async function writeJsonl(path: string, rows: readonly unknown[]): Promise<void> {
  const body = rows.map((row) => JSON.stringify(row)).join("\n")
  await writeFile(path, rows.length === 0 ? "" : `${body}\n`, "utf-8")
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

/** `records`：把两份输入规范化成产物形态，并把排除原因摊成 `diagnostics.jsonl`。 */
async function runRecords(args: readonly string[]): Promise<void> {
  const statesPath = flag(args, "states")
  const predictionsPath = flag(args, "predictions")
  const outDir = flag(args, "out")
  if (statesPath === undefined || predictionsPath === undefined || outDir === undefined) {
    throw new Error("records requires --states, --predictions and --out")
  }
  const rawStates = await readJsonl<StateRowRecord>(statesPath)
  const rawPredictions = await readJsonl<PredictionRowRecord>(predictionsPath)

  const states = rawStates.map((row) => {
    if (row.schemaVersion !== STATES_SCHEMA) {
      throw new Error(`state ${row.stateId}: unexpected schemaVersion ${String(row.schemaVersion)}`)
    }
    if (row.exclusionReasons === undefined || row.exclusionReasons.length === 0) {
      if (row.exclusionReason !== null) {
        throw new Error(`state ${row.stateId}: exclusionReason set but exclusionReasons empty`)
      }
    }
    return row
  })
  const predictions = rawPredictions.map((row) => {
    if (row.schemaVersion !== PREDICTIONS_SCHEMA) {
      throw new Error(`prediction ${row.stateId}: unexpected schemaVersion ${String(row.schemaVersion)}`)
    }
    if (typeof row.legalActionHash !== "string" || row.legalActionHash.length !== 64) {
      throw new Error(`prediction ${row.stateId}: legalActionHash must be a 64-char hex digest`)
    }
    return row
  })

  const diagnostics: DiagnosticRowRecord[] = []
  for (const state of states) {
    for (const reason of state.exclusionReasons) {
      diagnostics.push({
        schemaVersion: "search-behavior-diagnostics/1",
        code: reason,
        severity: "warning",
        module: "state-loader",
        message: `state ${state.stateId} excluded: ${reason}`,
        stateId: state.stateId,
      })
    }
  }
  for (const prediction of predictions) {
    for (const reason of prediction.invalidReasons) {
      diagnostics.push({
        schemaVersion: "search-behavior-diagnostics/1",
        code: reason,
        severity: "warning",
        module: "references",
        message: `prediction ${prediction.stateId} not valid for primary: ${reason}`,
        stateId: prediction.stateId,
        referenceFamily: prediction.referenceFamily,
      })
    }
  }

  const target = resolve(outDir)
  await mkdir(target, { recursive: true })
  await writeJsonl(resolve(target, "states.jsonl"), states)
  await writeJsonl(resolve(target, "predictions.jsonl"), predictions)
  await writeJsonl(resolve(target, "diagnostics.jsonl"), diagnostics)
  const reconciliation = reconcile(states, predictions)
  await writeJson(resolve(target, "reconciliation.json"), reconciliation)

  console.log(
    `records: ${String(states.length)} states / ${String(predictions.length)} predictions / ` +
      `${String(diagnostics.length)} diagnostics → ${target}`,
  )
  if (reconciliation.legalActionHashMismatchStateIds.length > 0) {
    console.log(
      `WARNING: ${String(reconciliation.legalActionHashMismatchStateIds.length)} state(s) have mismatched legalActionHash`,
    )
  }
}

/** `analyze`：跑集成链路，写 `metrics.json` 与 `report-data.json`。 */
async function runAnalyze(args: readonly string[]): Promise<void> {
  const inDir = flag(args, "in")
  const configPath = flag(args, "config")
  const outDir = flag(args, "out")
  if (inDir === undefined || configPath === undefined || outDir === undefined) {
    throw new Error("analyze requires --in, --config and --out")
  }
  const source = resolve(inDir)
  const states = await readJsonl<StateRowRecord>(resolve(source, "states.jsonl"))
  const predictions = await readJsonl<PredictionRowRecord>(resolve(source, "predictions.jsonl"))
  const config = JSON.parse(await readFile(resolve(configPath), "utf-8")) as AnalyzeConfig

  const { document } = await analyze({ states, predictions, config })

  const target = resolve(outDir)
  await mkdir(target, { recursive: true })
  await writeJson(resolve(target, "metrics.json"), document)
  // report-data.json：只放机器读数与阻断原因，供 REPORT.md 生成；本命令不写报告、
  // 不写结论句——结论措辞与标签由决策角色签发。
  await writeJson(resolve(target, "report-data.json"), {
    schemaVersion: "search-behavior-report-data/1",
    engineeringOnly: document.engineeringOnly,
    primary: document.primary,
    sensitivity: document.sensitivity,
    referenceCount: document.references.length,
    commonValidStates: document.commonValidStates,
    delta: document.statistics.delta,
    intervals: document.statistics.intervals.intervals,
    verdicts: document.statistics.verdicts,
    // F2：概率型参照的随机机会读数（与主口径独立）。
    chanceAgreement: document.chanceAgreement,
    blockingReasons: document.assessment.blockingReasons,
    gateStatus: document.assessment.gates,
    candidateOnly: document.assessment.candidateOnly,
    notes: document.notes,
  })

  console.log(
    `analyze: primary agreement=${formatRate(document.primary.agreement)} ` +
      `(${String(document.primary.scoredPoints)} scored / ${String(document.primary.excludedPoints)} excluded), ` +
      `common valid states=${String(document.commonValidStates)}, ` +
      `candidates=${String(
        document.assessment.closestSingleFamilyCandidate !== null ||
          document.assessment.statisticalTieCandidate !== null,
      )} → ${target}`,
  )
  const chanceKeys = Object.keys(document.chanceAgreement)
  if (chanceKeys.length > 0) {
    for (const key of chanceKeys) {
      const chance = document.chanceAgreement[key]!
      console.log(
        `chance-agreement ${chance.referenceKey}: meanMass=${
          chance.meanMass === null ? "n/a" : chance.meanMass.toFixed(4)
        } over ${String(chance.scoredPoints)} point(s), mean |A|=${
          chance.meanSupportSize === null ? "n/a" : chance.meanSupportSize.toFixed(2)
        }`,
      )
    }
  }
  if (document.assessment.blockingReasons.length > 0) {
    console.log(`blocking: ${document.assessment.blockingReasons.join("; ")}`)
  }
}

function formatRate(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(4)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--")
  const command = args[0]
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE)
    process.exit(command === undefined ? 1 : 0)
  }
  try {
    if (command === "records") {
      await runRecords(args.slice(1))
      return
    }
    if (command === "analyze") {
      await runAnalyze(args.slice(1))
      return
    }
    throw new Error(`unknown subcommand: ${command}`)
  } catch (error) {
    console.error(`[search-behavior] ${(error as Error).message}`)
    process.exitCode = 1
  }
}

await main()
