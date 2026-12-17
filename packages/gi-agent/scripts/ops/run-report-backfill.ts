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
 * run-report-backfill —— **P2-10 回填路径**：既有 v1 `RUN-REPORT.json` → v2 旁档
 * （`RUN-REPORT.v2.json` + `RUN-REPORT.v2.md`），零对局、不手填结论。
 *
 * 存在理由（backlog B3）：`experiment-run-report.ts` 的 v2 结构与四分块渲染早已齐备，
 * 但写入口只在编排器 `--stage=run` 末端（会重跑对局），没有任何"只读既有产物、机械映射三态"
 * 的回填入口，因此两份 v1 报告一直没被验收过"全部 unit 能映射到三态之一"。
 *
 * 口径（全部来自既有产物，逐行可溯源）：
 * - 三态：`legacyUnitStatusOf`（positiveRewriteVerified / 候选臂实际读数 / 缺失 ⇒ 三态之一），
 *   候选局数只认 `candidateArm.games`、`probe.pairedN`、`flipGate.total`——**不认**
 *   `evidence.games` 与 `seeds.length`（它们是基线臂/计划阶梯，候选没跑时也存在）。
 * - 四分块：`paper` ← prereg（humanHypothesis / primary / stopRule / file+sha）；
 *   `modelClaim` ← draftModel + draftArtifacts（无模型产物时显式写明候选是人类给定）；
 *   `mechanism` ← probe 的 flipGate / pairedN / 端点统计 / verdict / favourable 与 candidateArm 战绩；
 *   `strength` ← reflect/heldout 状态与 gate.reason（未测写 not measured，不是 0 胜）。
 * - 写侧：`runReportWriteTargetOf` 决定落点（v1 存在 ⇒ 旁档），**v1 文件字节不动**（脚本前后核 sha256）。
 *
 * 用法（cwd = packages/gi-agent）：
 *   pnpm exec gnx scripts/ops/run-report-backfill.ts --report=<v1 RUN-REPORT.json> [--report=…] \
 *     [--out=<验收记录.json>] [--write] [--dry-run]
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  legacyUnitStatusOf,
  parseExperimentRunReportV2,
  renderRunReportMarkdownV2,
  runReportWriteTargetOf,
  RUN_REPORT_BLOCK_RULES,
  RUN_REPORT_V2_COMPAT,
  RUN_REPORT_V2_FILE,
  RUN_REPORT_V2_SCHEMA,
  RUN_REPORT_V2_VERSION,
  type ExperimentRunReportV2,
  type RunReportBlocks,
  type RunReportUnitV2,
  type RunUnitStatus,
} from "../../src/runtime/plan-oneshot/experiment-run-report.js"

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null)
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)

function flagValues(argv: readonly string[], name: string): string[] {
  const prefix = `--${name}=`
  const inline = argv.filter((arg) => arg.startsWith(prefix)).map((arg) => arg.slice(prefix.length))
  const collected = [...inline]
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}`) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("--")) collected.push(next)
    }
  }
  return collected
}

const sha256Of = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex")
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf-8")) as unknown

/** 端点读数 → 一行可复核描述（不加工方向词，只把数字摆出来） */
function endpointLineOf(label: string, reading: Json): string | null {
  const endpoint = str(reading.endpoint)
  if (endpoint === null) return null
  const parts: string[] = [`${label}: ${endpoint}（${str(reading.preferred) ?? "n/a"} 更好）`]
  const n = num(reading.n)
  if (n !== null) parts.push(`n=${n}`)
  const baseMean = num(reading.baseMean)
  const candMean = num(reading.candidateMean)
  const delta = num(reading.deltaMean)
  const mean = num(reading.mean)
  if (baseMean !== null && candMean !== null) parts.push(`base=${baseMean}, candidate=${candMean}`)
  if (delta !== null) parts.push(`Δ=${delta}`)
  if (mean !== null && delta === null) parts.push(`mean=${mean}`)
  const pos = num(reading.pos)
  const neg = num(reading.neg)
  const zero = num(reading.zero)
  if (pos !== null && neg !== null) parts.push(`+${pos}/-${neg}/=${zero ?? 0}`)
  const p = num(reading.pOneSided)
  if (p !== null) parts.push(`p(one-sided)=${p}`)
  const ci = isRecord(reading.ci) ? reading.ci : null
  if (ci !== null && num(ci.lower) !== null && num(ci.upper) !== null) {
    parts.push(`CI=[${num(ci.lower)}, ${num(ci.upper)}] level=${num(ci.level) ?? "n/a"}`)
  }
  const favourable = reading.favourableToCandidate
  if (typeof favourable === "boolean") parts.push(`favourableToCandidate=${favourable}`)
  return parts.join("；")
}

/** 从既有 v1 unit 派生四分块（每条都指向 v1 里的真实字段；缺字段写显式原因） */
function blocksOf(unit: Json, schema: string): { blocks: RunReportBlocks; unmapped: string[] } {
  const unmapped: string[] = []
  const prereg = isRecord(unit.prereg) ? unit.prereg : null
  const probe = isRecord(unit.probe) ? unit.probe : null
  const gate = isRecord(unit.gate) ? unit.gate : null
  const candidateArm = isRecord(unit.candidateArm) ? unit.candidateArm : null

  // paper：人类假设 + 预注册端点 + 停止规则 + 预注册文件身份
  const paper: string[] = []
  const hypothesis = prereg === null ? null : str(prereg.humanHypothesis)
  if (hypothesis !== null) paper.push(`人类假设（prereg.humanHypothesis）：${hypothesis}`)
  else unmapped.push("paper：v1 unit 无 prereg.humanHypothesis（纸面理由未记录在该字段）")
  if (prereg !== null && isRecord(prereg.primary)) {
    const endpoint = str(prereg.primary.endpoint)
    if (endpoint !== null) {
      paper.push(`预注册主端点：${endpoint}（${str(prereg.primary.preferred) ?? "n/a"}）；理由：${str(prereg.primary.rationale) ?? "（v1 未记录 rationale）"}`)
    }
  } else unmapped.push("paper：v1 unit 无 prereg.primary（预注册端点未记录）")
  const stopRule = prereg === null ? null : str(prereg.stopRule)
  if (stopRule !== null) paper.push(`预注册停止规则：${stopRule}`)
  const preregFile = prereg === null ? null : str(prereg.file)
  const preregSha = prereg === null ? null : str(prereg.sha256)
  if (preregFile !== null) paper.push(`预注册文件：${preregFile}（sha256 ${preregSha ?? "（v1 未记录）"}）`)
  if (paper.length === 0) paper.push("（无）v1 未记录任何纸面理由字段")

  // modelClaim：模型自述与产物；人类给定候选则显式写明"无模型自述"
  const modelClaim: string[] = []
  const draftModel = str(unit.draftModel)
  const draftArtifacts = isRecord(unit.draftArtifacts) ? unit.draftArtifacts : null
  if (draftModel !== null) modelClaim.push(`候选起草模型：${draftModel}`)
  if (draftArtifacts !== null) {
    const parts = ["prompt", "reasoning", "reflection"].map((key) => {
      const value = str(draftArtifacts[key])
      return value === null ? null : `${key}=${value}`
    }).filter((entry): entry is string => entry !== null)
    if (parts.length > 0) modelClaim.push(`起草产物：${parts.join("；")}`)
  }
  if (draftModel === null && draftArtifacts === null) {
    const candidateSource = probe === null ? null : str(probe.candidateSource)
    modelClaim.push(
      `（无模型自述产物）该 unit 的候选由${candidateSource === null ? "既有产物" : `candidateSource=${candidateSource}`}直接给定，`
      + `v1 报告未记录 draftModel / draftArtifacts / transcript；模型自述不存在不是"未写入"`,
    )
  }
  if (modelClaim.length === 0) modelClaim.push("（无）")

  // mechanism：只回答"决策是否移动、往哪个方向移动"
  const mechanism: string[] = []
  if (probe !== null) {
    const flipGate = isRecord(probe.flipGate) ? probe.flipGate : null
    if (flipGate !== null) {
      mechanism.push(
        `flipGate：key=${str(flipGate.key) ?? "n/a"}，flipped ${num(flipGate.flipped) ?? "?"}/${num(flipGate.total) ?? "?"}`
        + `（rate ${num(flipGate.rate) ?? "n/a"}，passed=${String(flipGate.passed)}）`,
      )
    }
    const pairedN = num(probe.pairedN)
    if (pairedN !== null) mechanism.push(`配对样本 n=${pairedN}`)
    if (isRecord(probe.primary)) {
      const line = endpointLineOf("主端点（probe.primary）", probe.primary)
      if (line !== null) mechanism.push(line)
    }
    if (Array.isArray(probe.secondary)) {
      for (const entry of probe.secondary) {
        if (!isRecord(entry)) continue
        const line = endpointLineOf("次端点（probe.secondary）", entry)
        if (line !== null) mechanism.push(line)
      }
    }
    const verdict = str(probe.verdict)
    if (verdict !== null) mechanism.push(`判定：${verdict}；理由：${str(probe.verdictReason) ?? "（v1 未记录）"}`)
  } else unmapped.push("mechanism：v1 unit 无 probe（未跑候选臂）")
  if (candidateArm !== null) {
    mechanism.push(
      `候选臂战绩（candidateArm）：${num(candidateArm.games) ?? "?"} 局，`
      + `${num(candidateArm.wins) ?? "?"}W/${num(candidateArm.losses) ?? "?"}L/${num(candidateArm.draws) ?? "?"}D`
      + `（side0 planId ${str(candidateArm.archivedSide0PlanId) ?? "n/a"}）`,
    )
  }
  if (gate !== null) mechanism.push(`gate：passed=${String(gate.passed)}；reason=${str(gate.reason) ?? "n/a"}`)
  if (mechanism.length === 0) mechanism.push("（无）v1 未记录机制读数")

  // strength：只认 plan:gate / plan:arena 预注册判定；未测写 not measured
  const strength: string[] = []
  const reflect = str(unit.reflect) ?? "unknown"
  const heldoutState = str(unit.heldout) ?? "unknown"
  strength.push(`reflect=${reflect}；heldout=${heldoutState}（v1 字段原样）`)
  if (reflect === "not-run" && heldoutState === "not-run") {
    strength.push("not measured：v1 记录 reflect 与 heldout 均为 not-run ⇒ 没有强度读数（不是 0 胜）")
  }
  const heldoutRecord = isRecord(unit.heldout) ? unit.heldout : null
  if (heldoutRecord !== null) {
    strength.push(`heldout：tier=${str(heldoutRecord.tier) ?? "n/a"}，games=${num(heldoutRecord.games) ?? "?"}，${num(heldoutRecord.wins) ?? "?"}W/${num(heldoutRecord.losses) ?? "?"}L`)
  }
  strength.push(`口径：${RUN_REPORT_BLOCK_RULES.strength}`)
  if (strength.length === 0) strength.push("（无）")

  return { blocks: { paper, modelClaim, mechanism, strength }, unmapped }
}

interface BackfillUnitRecord {
  unitId: string
  status: RunUnitStatus
  statusReason: string
  unmapped: string[]
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const reports = flagValues(argv, "report")
  const outPath = flagValues(argv, "out")[0]
  const write = argv.includes("--write")
  const dryRun = argv.includes("--dry-run") || !write
  if (reports.length === 0) {
    console.error("用法：pnpm exec gnx scripts/ops/run-report-backfill.ts --report=<v1 RUN-REPORT.json> [--report=…] [--out=<验收记录.json>] [--write] [--dry-run]")
    process.exitCode = 1
    return
  }

  const acceptance: Json[] = []
  let failed = 0
  for (const reportPath of reports) {
    if (!existsSync(reportPath)) {
      console.error(`[backfill] 缺文件：${reportPath}`)
      failed++
      continue
    }
    const beforeSha = sha256Of(reportPath)
    const raw = readJson(reportPath)
    if (!isRecord(raw)) {
      console.error(`[backfill] ${reportPath} 不是对象`)
      failed++
      continue
    }
    const schema = typeof raw.schema === "string" ? raw.schema : null
    const outRoot = dirname(reportPath)
    const target = runReportWriteTargetOf(schema)
    const units = Array.isArray(raw.units) ? raw.units : []
    const v2Units: RunReportUnitV2[] = []
    const perUnit: BackfillUnitRecord[] = []
    units.forEach((unit, index) => {
      if (!isRecord(unit)) {
        console.error(`[backfill] ${reportPath} units[${index}] 不是对象`)
        failed++
        return
      }
      const mapped = legacyUnitStatusOf(unit, raw)
      const unitId = str(unit.unitId) ?? `units[${index}]`
      const { blocks, unmapped } = blocksOf(unit, schema ?? "unknown")
      v2Units.push({
        unitId,
        status: mapped.status,
        statusReason: mapped.reason,
        blocks,
        sources: {
          v1Report: reportPath,
          ...(isRecord(unit.probe) && str(unit.probe.runDir) !== null ? { probeRunDir: str(unit.probe.runDir)! } : {}),
          ...(isRecord(unit.evidence) && str(unit.evidence.runDir) !== null ? { evidenceRunDir: str(unit.evidence.runDir)! } : {}),
          ...(isRecord(unit.prereg) && str(unit.prereg.file) !== null ? { prereg: str(unit.prereg.file)! } : {}),
        },
        tier: null,
      })
      perUnit.push({ unitId, status: mapped.status, statusReason: mapped.reason, unmapped })
    })

    const v2: ExperimentRunReportV2 = {
      schema: RUN_REPORT_V2_SCHEMA,
      schemaVersion: RUN_REPORT_V2_VERSION,
      experimentId: str(raw.experimentId) ?? outRoot,
      generatedAt: new Date().toISOString(),
      compat: RUN_REPORT_V2_COMPAT,
      tier: null,
      units: v2Units,
    }
    // schema 验收：写完（或 dry-run 时）都要能原样解析回来
    const parsed = parseExperimentRunReportV2(v2)
    const targetPath = join(outRoot, target.file)
    const mdPath = join(outRoot, `${target.file.replace(/\.json$/, "")}.md`)
    const afterSha = sha256Of(reportPath)
    const v1Untouched = beforeSha === afterSha
    if (parsed.report === null) {
      console.error(`[backfill] ${reportPath} 生成的 v2 未通过 schema 验收：\n- ${parsed.errors.join("\n- ")}`)
      failed++
    }
    if (!v1Untouched) {
      console.error(`[backfill] ${reportPath} 的 v1 字节在回填过程中被改动（拒绝继续）`)
      failed++
    }
    if (!dryRun && parsed.report !== null && v1Untouched) {
      writeFileSync(targetPath, `${JSON.stringify(parsed.report, null, 2)}\n`, "utf-8")
      writeFileSync(mdPath, renderRunReportMarkdownV2(parsed.report), "utf-8")
    }
    console.log(
      `[backfill] ${reportPath}（${schema}）→ ${dryRun ? "dry-run 未写" : "已写"} ${targetPath}`
      + ` · ${v2Units.length} unit · schema 验收 ${parsed.report === null ? "FAIL" : "OK"}`
      + ` · v1 字节未改 ${v1Untouched}`,
    )
    for (const record of perUnit) console.log(`  - ${record.unitId}: ${record.status}（${record.unmapped.length} 项无源字段）`)
    acceptance.push({
      v1Report: reportPath,
      v1Schema: schema,
      v1Sha256Before: beforeSha,
      v1Sha256After: afterSha,
      v1BytesUnchanged: v1Untouched,
      writeTarget: { ...target, path: targetPath, markdownPath: mdPath },
      schemaAccepted: parsed.report !== null,
      schemaErrors: parsed.errors,
      units: perUnit,
      blockRuleRefs: RUN_REPORT_BLOCK_RULES,
      wrote: !dryRun,
    })
  }

  if (outPath !== undefined) {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify({ schema: "run-report-backfill-acceptance/1", generatedAt: new Date().toISOString(), dryRun, reports: acceptance }, null, 2)}\n`, "utf-8")
    console.log(`[backfill] 验收记录 → ${outPath}`)
  }
  if (failed > 0) process.exitCode = 1
}

await main()
