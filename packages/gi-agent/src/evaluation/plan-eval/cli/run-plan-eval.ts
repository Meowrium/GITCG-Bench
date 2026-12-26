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
 * plan:eval — oracle 回算 CLI（核心逻辑在 ../eval-game.ts 与 ../eval-game-nn.ts）。
 *
 * 用法：pnpm run plan:eval -- <runDir|gameDir> [--oracle ismcts|nn] [--tau 0.1] [--dets 4] [--sims 32] [--budget 300]
 *              [--trace-file plan_trace.side1.json] [--eval-out plan_eval.side1.json]
 *              [--no-value-diff] [--value-tau 0.1]   （仅 --oracle nn）
 *
 * --oracle nn：外部闭源 NN（clean_genius_AI checkpoint）作 oracle。tau 语义变为
 * logprob 分数差阈值（默认 1.0）；dets/sims/budget 不适用。NN 词表钉死 v6.3.0——
 * 回算非 v6.3.0 对局会有超词表降质（warnings 报告）。产物默认写 plan_eval.nn.json /
 * plan_eval_summary.nn.json（--trace-file 时为 plan_eval.nn.<tag>.json /
 * plan_eval_summary.nn.<tag>.json），与 ISMCTS 口径文件并存不覆盖。
 *
 * ⚠️ W4.4（归因管线技术债，2026-09）— `--oracle nn` 口径在归因线上已退役
 * （`action-attribution-spec.md`：valueDelta「已不作为标准」，per-decision 价值读数
 * 改走 Φ）。本 CLI 旗标保留：plan-oneshot 线的错手判定（`plan:reflect --eval-suffix nn`）
 * 仍读该产物，删除前需一并处理该证据通道（详见 `../eval-game-nn.ts` 头注）。
 */

import { DEFAULT_EVAL_CONFIG, evalRunDir } from "../eval-game.js"
import { DEFAULT_NN_ORACLE_CONFIG, evalRunDirNn } from "../eval-game-nn.js"
import { NnServiceClient, defaultNnServiceConfig } from "../../../runtime/nn-bridge/nn-service-client.js"

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== "--")
  const target = args[0]
  if (!target) {
    console.error("usage: pnpm run plan:eval -- <runDir|gameDir> [--oracle ismcts|nn] [--tau 0.1] [--dets 4] [--sims 32] [--budget 300] [--trace-file <name>] [--eval-out <name>] [--no-value-diff] [--value-tau 0.1]   (--no-value-diff / --value-tau 仅 --oracle nn)")
    process.exit(1)
  }
  const numFlag = (name: string, def: number): number => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? Number(args[i + 1]) : def
  }
  const strFlag = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : undefined
  }
  const cfg = {
    tau: numFlag("tau", DEFAULT_EVAL_CONFIG.tau),
    determinizations: numFlag("dets", DEFAULT_EVAL_CONFIG.determinizations),
    simulations: numFlag("sims", DEFAULT_EVAL_CONFIG.simulations),
    timeBudgetMs: numFlag("budget", DEFAULT_EVAL_CONFIG.timeBudgetMs ?? 500),
  }
  const traceFileName = strFlag("trace-file")
  const traceTag = traceFileName?.match(/^plan_trace\.(.+)\.json$/)?.[1]
  const oracle = strFlag("oracle") ?? "ismcts"
  // NN 口径产物一律带 .nn 后缀（含 --trace-file 的 side1 等场景），与 ISMCTS 口径并存不覆盖
  const evalOutName = strFlag("eval-out") ?? (traceTag
    ? (oracle === "nn" ? `plan_eval.nn.${traceTag}.json` : `plan_eval.${traceTag}.json`)
    : undefined)
  const summaryOutName = traceTag
    ? (oracle === "nn" ? `plan_eval_summary.nn.${traceTag}.json` : `plan_eval_summary.${traceTag}.json`)
    : undefined

  if (oracle === "nn") {
    // NN oracle：tau 为 logprob 分数差阈值；dets/sims/budget 不用
    const nnCfg = {
      tau: numFlag("tau", DEFAULT_NN_ORACLE_CONFIG.tau),
      valueDiff: !args.includes("--no-value-diff"),
      valueTau: numFlag("value-tau", DEFAULT_NN_ORACLE_CONFIG.valueTau),
      dumpCandidates: args.includes("--dump-candidates"),
    }
    console.log(`evaluating ${target}, oracle=nn (closed-source clean checkpoint), tau=${nnCfg.tau} (score gap), valueDiff=${nnCfg.valueDiff ? `on (crash tau=${nnCfg.valueTau})` : "off"}${traceFileName ? `, trace=${traceFileName}` : ""}`)
    console.log("[nn] starting external NN policy service (v6.3.0 vocab)...")
    const client = await NnServiceClient.start(defaultNnServiceConfig())
    console.log("[nn] service ready")
    try {
      const aggregate = await evalRunDirNn(target, nnCfg, { client }, {
        traceFileName,
        evalOutName,
        summaryOutName,
        onGameDone: (dir, result) => {
          console.log(
            `${dir}: points=${result.metrics.total} blunders=${result.metrics.blunders} ` +
            `(${(result.metrics.blunderRate * 100).toFixed(1)}%) divergences=${result.metrics.divergences}` +
            (result.metrics.meanValueDelta !== undefined
              ? ` meanValueDelta=${result.metrics.meanValueDelta === null ? "n/a" : result.metrics.meanValueDelta.toFixed(3)}` +
                ` valueCrashes=${result.metrics.valueCrashes ?? 0}/${result.metrics.valuePoints ?? 0}`
              : "") +
            (result.warnings.length > 0 ? ` warnings=${result.warnings.length}` : ""),
          )
          for (const w of result.warnings) console.log(`  warning: ${w}`)
        },
      })
      console.log(
        `\ntotal: ${aggregate.totalPoints} points, ${aggregate.totalBlunders} blunders ` +
        `(${(aggregate.blunderRate * 100).toFixed(1)}%), ${aggregate.totalDivergences} divergences`,
      )
      if (aggregate.meanValueDelta !== undefined) {
        console.log(
          `value-diff: meanValueDelta=${aggregate.meanValueDelta === null ? "n/a" : aggregate.meanValueDelta.toFixed(4)} ` +
          `(≈${aggregate.meanValueDelta === null ? "n/a" : (aggregate.meanValueDelta / 2 * 100).toFixed(2)}pp winrate/action), ` +
          `valueCrashes=${aggregate.totalValueCrashes}/${aggregate.totalValuePoints} ` +
          `(boundarySkipped=${aggregate.totalValueBoundarySkipped})`,
        )
      }
      console.log("per-rule blame:")
      for (const [k, v] of Object.entries(aggregate.perRule).sort((a, b) => b[1].blunders - a[1].blunders)) {
        console.log(`  ${k}: ${v.blunders}/${v.points}`)
      }
    } finally {
      await client.close()
    }
    return
  }
  if (oracle !== "ismcts") {
    console.error(`unknown --oracle ${oracle} (ismcts|nn)`)
    process.exit(1)
  }

  console.log(`evaluating ${target}, tau=${cfg.tau}, dets=${cfg.determinizations}, sims=${cfg.simulations}, budget=${cfg.timeBudgetMs}ms${traceFileName ? `, trace=${traceFileName}` : ""}`)
  const aggregate = await evalRunDir(target, cfg, {
    traceFileName,
    evalOutName,
    summaryOutName: summaryOutName === "plan_eval_summary..json" ? undefined : summaryOutName,
    onGameDone: (dir, result) => {
      console.log(
        `${dir}: points=${result.metrics.total} blunders=${result.metrics.blunders} ` +
        `(${(result.metrics.blunderRate * 100).toFixed(1)}%) divergences=${result.metrics.divergences}` +
        (result.warnings.length > 0 ? ` warnings=${result.warnings.length}` : ""),
      )
      for (const w of result.warnings) console.log(`  warning: ${w}`)
    },
  })
  console.log(
    `\ntotal: ${aggregate.totalPoints} points, ${aggregate.totalBlunders} blunders ` +
    `(${(aggregate.blunderRate * 100).toFixed(1)}%), ${aggregate.totalDivergences} divergences`,
  )
  console.log("per-rule blame:")
  for (const [k, v] of Object.entries(aggregate.perRule).sort((a, b) => b[1].blunders - a[1].blunders)) {
    console.log(`  ${k}: ${v.blunders}/${v.points}`)
  }
}

await main()
