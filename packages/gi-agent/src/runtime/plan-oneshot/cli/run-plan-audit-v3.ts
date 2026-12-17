// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * `plan:audit-v3` —— V3 双臂对照的**离线事后声明审计 CLI**（WP4）。
 *
 * ## 一条命令做一件事
 *
 * 读一份输入 JSON（格式见 `cli/v3-claim-audit.ts` 顶部），把里面的 `route_compare` /
 * `counterfactualDiagnosis` 执行声明逐条重放到 `v3-rule-sandbox.ts` 的
 * `runV3RuleSandbox({deckCode, gameVersion, draft, request})`，写出
 * `<out>/claims-audit.json` 与 `<out>/claims-audit.md` 两份报告。
 *
 * ```bash
 * pnpm run plan:audit-v3 --input claims.json --out audit/run-07
 * ```
 *
 * ## 审计是旁路，不是训练信号（三道钳）
 *
 * 1. **不 import 训练端口**：本文件与 `v3-claim-audit.ts` 都不引入 `evolution/**`、
 *    `v3-cycle`、`runV3Games` 或任何 actor。审计读的是**已落盘**的产物，写的是**独立**报告。
 * 2. **报告自称旁路**：`channel: "offline-audit"`、`feedsTraining: false`、
 *    `feedback.modelVisible: false`。任何下游把它当训练输入都得先撒谎。
 * 3. **拒绝落进训练目录**：`--out` 命中 `plans/` / `inputs/` / `battles/` /
 *    `training-summary.json` 这些训练产物标记时直接拒（`v3ClaimAuditOutDirIssues`），
 *    避免"审计报告顺手写进 run 目录"变成事实上的回注。
 *
 * ## 退出码
 *
 * - `0`：报告已写出（**包含**声明失配的情况——失配是读数，不是 CLI 故障）；
 * - `1`：用法 / 输入 / IO 错误（不写半份报告）。
 *
 * 沙盒是唯一外部依赖，缺省即真引擎；测试通过 `deps.runSandbox` 注入（**不可由 argv 到达**）。
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  auditV3Claims,
  renderV3ClaimAuditMarkdown,
  V3_CLAIM_AUDIT_SCHEMA,
  V3ClaimAuditError,
  type V3ClaimAuditDeps,
  type V3ClaimAuditReport,
} from "./v3-claim-audit.js"

/** `usage:` 字面量（`scripts/docs/cli-help.ts` 的机器可读旗标源） */
export const USAGE = [
  "usage: plan:audit-v3 --input <claims.json> --out <dir>",
  "",
  "  --input <path>   审计输入（schema=v3-claim-audit/1；显式给定牌表、手牌、骰面、草稿与来源产物）",
  "  --out <dir>      报告目录（写 claims-audit.json 与 claims-audit.md；拒绝落进训练产物目录）",
  "  --help           打印本用法",
].join("\n")

/** 机器可读旗标集合（与 `USAGE` 同源；改一处必须改另一处） */
export const KNOWN_V3_CLAIM_AUDIT_FLAGS = new Set(["--input", "--out", "--help"])

/** 不允许 `--out` 落进去的训练产物标记（出现任一即拒） */
export const TRAINING_ARTIFACT_MARKERS = ["plans", "inputs", "battles", "training-summary.json"] as const

export interface V3ClaimAuditCliOptions {
  readonly inputPath: string
  readonly outDir: string
}

/** 参数错误（`main` 转成非 0 退出码） */
export class V3ClaimAuditUsageError extends Error {
  constructor(message: string, readonly usageIssues: readonly string[] = []) {
    super(message)
    this.name = "V3ClaimAuditUsageError"
  }
}

/** 解析结果：要么是 `--help`，要么是一组已解析的路径 */
export type V3ClaimAuditParsedArgs =
  | { readonly help: true }
  | { readonly help: false; readonly options: V3ClaimAuditCliOptions }

/** 严格解析 argv：未知旗标、重复旗标、缺值、位置参数一律拒 */
export function parseV3ClaimAuditArgs(argv: readonly string[]): V3ClaimAuditParsedArgs {
  const args = argv.filter((item) => item !== "--")
  const seen = new Set<string>()
  let input: string | undefined
  let out: string | undefined
  let help = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === "--help" || arg === "-h") {
      if (help) throw new V3ClaimAuditUsageError("参数重复：--help")
      help = true
      continue
    }
    if (!KNOWN_V3_CLAIM_AUDIT_FLAGS.has(arg)) {
      throw new V3ClaimAuditUsageError(`未知参数 ${JSON.stringify(arg)}（只接受 ${[...KNOWN_V3_CLAIM_AUDIT_FLAGS].join(" / ")}）`)
    }
    if (seen.has(arg)) throw new V3ClaimAuditUsageError(`参数重复：${arg}`)
    seen.add(arg)
    const value = args[index + 1]
    if (value === undefined || value.startsWith("--")) {
      throw new V3ClaimAuditUsageError(`参数 ${arg} 缺少取值`)
    }
    index += 1
    if (arg === "--input") input = value
    else out = value
  }
  if (help) {
    if (input !== undefined || out !== undefined) {
      throw new V3ClaimAuditUsageError("--help 不能与其他参数混用")
    }
    return { help: true }
  }
  if (input === undefined) throw new V3ClaimAuditUsageError("缺少 --input")
  if (out === undefined) throw new V3ClaimAuditUsageError("缺少 --out")
  return { help: false, options: { inputPath: resolve(input), outDir: resolve(out) } }
}

/**
 * `--out` 的落点检查：报告**不得**写进训练产物目录。
 *
 * 只看直接子项与三层内的目录名；命中即返回问题清单（空 = 允许）。
 * 目录不存在也算允许（CLI 会创建）。
 */
export async function v3ClaimAuditOutDirIssues(outDir: string): Promise<string[]> {
  const issues: string[] = []
  const markers = new Set<string>(TRAINING_ARTIFACT_MARKERS)
  const segments = outDir.split(/[\\/]+/).filter((segment) => segment.length > 0)
  const hitSegments = segments.filter((segment) => markers.has(segment))
  if (hitSegments.length > 0) {
    issues.push(`--out 路径里出现训练产物目录名 ${hitSegments.map((segment) => JSON.stringify(segment)).join(" / ")}：审计报告不得写进训练产物`)
  }
  try {
    const info = await stat(outDir)
    if (!info.isDirectory()) {
      issues.push(`--out 已存在但不是目录：${outDir}`)
      return issues
    }
    for (const marker of markers) {
      try {
        await stat(join(outDir, marker))
        issues.push(`--out 目录里已有训练产物 ${JSON.stringify(marker)}：换一个独立目录写审计报告`)
      } catch {
        // 不存在 ⇒ 不构成标记
      }
    }
  } catch {
    // 目录不存在 ⇒ 允许（随后创建）
  }
  return issues
}

export interface V3ClaimAuditCliResult {
  readonly report: V3ClaimAuditReport
  readonly jsonPath: string
  readonly markdownPath: string
}

/**
 * 跑一次 CLI（`deps` 只给测试注入沙盒；生产缺省 = 真引擎）。
 *
 * 写盘顺序：先跑完审计（可能在半途抛错）再落盘，避免"半份报告"被当成完整读数。
 */
export async function runV3ClaimAuditCli(
  argv: readonly string[],
  deps: V3ClaimAuditDeps = {},
): Promise<V3ClaimAuditCliResult> {
  const parsed = parseV3ClaimAuditArgs(argv)
  if (parsed.help) throw new V3ClaimAuditUsageError("--help 不是执行参数：请给 --input 与 --out")
  const options = parsed.options
  const outIssues = await v3ClaimAuditOutDirIssues(options.outDir)
  if (outIssues.length > 0) {
    throw new V3ClaimAuditUsageError(`--out 不可用（${outIssues.length} 项）`, outIssues)
  }
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(options.inputPath, "utf8"))
  } catch (error) {
    throw new V3ClaimAuditUsageError(
      `读不了 --input：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!isPlainObject(raw)) {
    throw new V3ClaimAuditUsageError(`--input 顶层必须是 JSON 对象（schema=${V3_CLAIM_AUDIT_SCHEMA}）`)
  }
  const report = await auditV3Claims(raw, deps)
  await mkdir(options.outDir, { recursive: true })
  const jsonPath = join(options.outDir, "claims-audit.json")
  const markdownPath = join(options.outDir, "claims-audit.md")
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  await writeFile(markdownPath, renderV3ClaimAuditMarkdown(report), "utf8")
  return { report, jsonPath, markdownPath }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function summarize(report: V3ClaimAuditReport): string {
  const overall = report.totals.overall
  const tool = report.tool
  return [
    `sources=${report.sources.length}`,
    `claims=${overall.total}`,
    `match=${overall.match}`,
    `mismatch=${overall.mismatch}`,
    `unavailable=${overall.unavailable}`,
    `sandboxRuns=${report.replay.sandboxRuns}`,
    `toolLog=${tool.log.present ? "present" : "missing"}`,
  ].join(" ")
}

/** 可执行入口（`pnpm run plan:audit-v3` 调用） */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE)
    return
  }
  try {
    const result = await runV3ClaimAuditCli(argv)
    console.log(`[audit-v3] ${summarize(result.report)}`)
    console.log(`[audit-v3] report=${result.jsonPath}`)
    console.log(`[audit-v3] markdown=${result.markdownPath}`)
  } catch (error) {
    if (error instanceof V3ClaimAuditUsageError) {
      console.error(`[audit-v3] 用法错误：${error.message}`)
      for (const issue of error.usageIssues) console.error(`  - ${issue}`)
      console.error(USAGE)
      process.exitCode = 1
      return
    }
    if (error instanceof V3ClaimAuditError) {
      console.error(`[audit-v3] 输入不合法（${error.issues.length} 项）`)
      for (const issue of error.issues) console.error(`  - ${issue}`)
      process.exitCode = 1
      return
    }
    console.error(`[audit-v3] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  await main()
}
