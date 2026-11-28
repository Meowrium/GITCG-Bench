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
 * oracle-lite 离线聚合器 CLI（L1-4 解决方案 3 的旁路工具，2026-10-09）。
 * 纯逻辑与命名单一来源在 `oracle-lite-aggregate.ts`（本文件只做 argv / 边界 / 落盘）。
 *
 * 用途：把一份**已跑过 `plan:eval` 的 run 目录**的逐点 eval 明细压成**聚合旁档**
 * `plan_eval_summary.oracle-lite[.side1].json`（`OracleLiteAggregateV1`，含 visitGap
 * 分位——`plan:eval` 自带的 run 级汇总**不带**该分布），供
 * `plan:reflect --evidence oracle-lite` 读取。
 *
 * 用法（本文件未在 package.json 注册脚本，直接经 gnx 调用；注册留给编排侧）：
 * ```
 * pnpm exec gnx src/runtime/plan-oneshot/cli/run-oracle-lite-aggregate.ts \
 *   --run-dir <已回算的 run 目录> [--side 0|1] [--eval-suffix nn] --out-dir <新目录>
 * pnpm exec gnx .../run-oracle-lite-aggregate.ts \
 *   --run-dir <run 目录> [--side 0|1] [--eval-suffix nn] --from-summary --out-dir <新目录>
 * ```
 *
 * 边界（与 reflect 的 oracle-lite 泄漏口径配套）：
 * - **`--eval-suffix` 必须与 reflect 侧同值**：旁档记录自己的 `evalSuffix`，reflect 只在
 *   它等于本次请求口径时采用（跨口径混用 = 两个 oracle 之间的比较，无意义）；不一致时
 *   reflect 会在聚合段写一行显式审计说明（不静默）；
 * - **只写 `--out-dir`**；`--out-dir` 落在 `--run-dir` 内（或与之相同）时**拒绝执行**——
 *   源 run 目录零写入是本工具的不变量（否则聚合旁档会反过来改变源目录的证据口径）；
 * - `--from-summary`：不读逐点明细，直接把 `plan_eval_summary*` 转成同一 schema
 *   （`source: "summary"`、`perPointRead: false`、`visitGap: null`）；
 * - 缺逐点明细（或全部解析失败）⇒ `games=0` 的空聚合照常落盘并在 console 明说
 *   （不阻断，交下游按 n/a 渲染）。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import {
  ORACLE_LITE_AGGREGATE_SCHEMA,
  loadPointwiseEvalDetails,
  oracleLiteAggregateFromDetails,
  oracleLiteAggregateFromSummary,
  oracleLiteFileNames,
  outDirInsideRunDir,
  type OracleLiteAggregateV1,
} from "./oracle-lite-aggregate.js"

const USAGE = "usage: run-oracle-lite-aggregate --run-dir <dir> [--side 0|1] [--eval-suffix <s>] [--from-summary] --out-dir <dir>"

interface Args {
  runDir: string
  side: 0 | 1
  evalSuffix: string | undefined
  fromSummary: boolean
  outDir: string
}

/** F9 精神：未知旗标 fail-fast（静默忽略会让一次实验换口径而无提示） */
const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  "--run-dir", "--side", "--eval-suffix", "--from-summary", "--out-dir",
])

function parseArgs(argv: readonly string[]): Args {
  const args = argv.filter((a) => a !== "--")
  for (const a of args) {
    if (a.startsWith("--") && !KNOWN_FLAGS.has(a)) throw new Error(`unknown flag: ${a}\n${USAGE}`)
  }
  const get = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : undefined
  }
  const runDir = get("run-dir")
  const outDir = get("out-dir")
  const sideRaw = get("side") ?? "0"
  if (runDir === undefined || outDir === undefined || (sideRaw !== "0" && sideRaw !== "1")) {
    throw new Error(USAGE)
  }
  return {
    runDir,
    outDir,
    side: sideRaw === "1" ? 1 : 0,
    evalSuffix: get("eval-suffix"),
    fromSummary: args.includes("--from-summary"),
  }
}

async function readJsonSafe(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return null
  }
}

async function main() {
  let cfg: Args
  try {
    cfg = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exitCode = 1
    return
  }
  const runDir = resolve(cfg.runDir)
  const outDir = resolve(cfg.outDir)
  if (outDirInsideRunDir(runDir, outDir)) {
    console.error(`--out-dir 必须落在 --run-dir 之外（源 run 目录零写入）：run-dir=${runDir} out-dir=${outDir}`)
    process.exitCode = 1
    return
  }
  const names = oracleLiteFileNames(cfg.side, cfg.evalSuffix)
  let aggregate: OracleLiteAggregateV1
  if (cfg.fromSummary) {
    const raw = await readJsonSafe(join(runDir, names.summary))
    const conv = oracleLiteAggregateFromSummary(raw, { side: cfg.side, evalSuffix: cfg.evalSuffix ?? null })
    if (conv === null) {
      console.error(`读不到/解析不出聚合产物：${join(runDir, names.summary)}`)
      process.exitCode = 1
      return
    }
    aggregate = conv
    console.log(`[oracle-lite] 从既有 run 级汇总转换：${join(runDir, names.summary)}（visitGap 分位不携带 ⇒ null）`)
  } else {
    const details = await loadPointwiseEvalDetails(runDir, cfg.side, cfg.evalSuffix)
    aggregate = oracleLiteAggregateFromDetails(details, { side: cfg.side, evalSuffix: cfg.evalSuffix ?? null })
    console.log(`[oracle-lite] 离线聚合逐点明细：${details.length} 局（${names.detail}），points=${aggregate.totalPoints} blunders=${aggregate.totalBlunders} blunderRate=${(aggregate.blunderRate * 100).toFixed(1)}%`)
    if (details.length === 0) console.warn(`[oracle-lite] ⚠️ 该 run 目录没有可解析的 ${names.detail}（聚合为空，下游按 n/a 渲染）`)
  }
  await mkdir(outDir, { recursive: true })
  const outPath = join(outDir, names.sidecar)
  await writeFile(outPath, `${JSON.stringify(aggregate, null, 2)}\n`, "utf-8")
  console.log(`[oracle-lite] 聚合旁档 → ${outPath}`)
  console.log(`[oracle-lite] schema=${ORACLE_LITE_AGGREGATE_SCHEMA} source=${aggregate.source} perPointRead=${aggregate.perPointRead} run=${basename(runDir)} side=${cfg.side} evalSuffix=${cfg.evalSuffix ?? "(ismcts)"}`)
  console.log("[oracle-lite] 源 run 目录零写入（本工具只写 --out-dir）")
}

await main()
