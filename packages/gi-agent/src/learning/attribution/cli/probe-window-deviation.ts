// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * probe-window-deviation — W3.1 关键口径验证：**强制原轨迹行动是「无操作」吗？**
 *
 * 动机：测试数据的轨迹由 π_ref（baseline-policy）自己生成 ⇒ spec §2.4 的
 * 「T 中行动按其位置强制执行」在原位置上很可能 = π_ref 本来就会做的同一件事
 * （v(T) 与 v(∅) 逐种子相同 ⇒ dividend 恒 0 且方差 0）。这会让 L1 的
 * 交互红利读数在**构造上**失去功效，且与 K 无关。
 *
 * 本探针在**同一窗口起点**比较三条（逐种子配对）：
 *   ① ∅             —— 纯 π_ref 参照 v(∅)
 *   ② actual@0      —— 强制窗口第 0 步的原轨迹行动
 *   ③ declareEnd@0  —— 强制一个**真偏离**（declareEnd）
 *   ④ alternative@0 —— 该位置改用 π_ref **非实际行动**的首选候选（政策级偏离）
 * 逐种子差分说明：② 预期 ≈ 0（无操作），③④ 预期显著非零（真偏离）。
 *
 * 用法（仓库根目录；不要带 NODE_ENV=development）：
 *   pnpm exec gnx .../cli/probe-window-deviation.ts \
 *     --run-dir output/attribution-testdata/game-0001 [--window game-0001:r1:s0 | --entry 4] \
 *     [--rollouts 16] [--arms actual,declareEnd,alternative] [--out <dir>]
 */

import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { CURRENT_VERSION, deserializeGameStateLog, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { BaselinePolicy } from "../../../runtime/policy/baseline-policy.js"
import type { PolicyLike } from "../../../runtime/io/policy-player-io.js"
import type {
  PolicyDecision,
  PolicyDecisionContext,
  PolicyTurnDigest,
} from "../../../runtime/policy/types.js"
import {
  candidateIdentityOf,
  estimateForcedValue,
  isForcibleCandidate,
} from "../window-counterfactual.js"
import type { ForcedStepV1, WindowSliceSetV1, WindowSliceV1 } from "../types.js"

function parseCli() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      window: { type: "string", default: "" },
      entry: { type: "string", default: "" },
      rollouts: { type: "string", default: "16" },
      "seed-set": { type: "string", default: "w3-window-v1" },
      arms: { type: "string", default: "actual,declareEnd,alternative" },
      "alt-identity": { type: "string", default: "declareEnd" },
      trace: { type: "boolean", default: false },
      out: { type: "string", default: "" },
    },
    strict: true,
  })
  if (!values["run-dir"]) {
    console.error("缺少 --run-dir")
    process.exit(1)
  }
  return {
    runDir: resolve(values["run-dir"]!),
    window: values.window!,
    entry: values.entry!,
    rollouts: Number.parseInt(values.rollouts!, 10),
    seedSet: values["seed-set"]!,
    arms: values.arms!.split(",").map((s) => s.trim()).filter(Boolean),
    altIdentity: values["alt-identity"]!,
    trace: values.trace!,
    out: values.out!,
  }
}

/**
 * 政策级偏离：调用参照策略，然后把**第 `targetOrdinal` 个决策**的选择替换成
 * 「首个与 `avoidIdentity` 不同的合法候选」（ranked 序优先）；其余决策位照常 π_ref。
 *
 * 每局必须新建实例（内部 ordinal 计数），诊断累加进外部 `diagnostics`。
 */
export class AlternativeActionPolicy implements PolicyLike {
  private ordinal = -1

  constructor(
    private readonly base: PolicyLike,
    private readonly avoidIdentity: string,
    private readonly targetOrdinal: number,
    private readonly diagnostics: {
      applied: number
      total: number
      misses: Record<string, number>
      picks?: string[]
    },
  ) {}

  choose(digest: PolicyTurnDigest, context?: PolicyDecisionContext): PolicyDecision {
    this.ordinal++
    const decision = this.base.choose(digest, context)
    if (this.ordinal !== this.targetOrdinal) return decision
    this.diagnostics.total++
    const valid = (digest.candidate_actions ?? []).filter(isForcibleCandidate)
    const candidates = valid.filter((c) => candidateIdentityOf(c) !== this.avoidIdentity)
    if (candidates.length === 0) {
      this.diagnostics.misses["no_alternative"] =
        (this.diagnostics.misses["no_alternative"] ?? 0) + 1
      return decision
    }
    const rankedIds = (decision.ranked ?? []).map((r) => String(r.candidateId))
    const byRank = rankedIds
      .map((id) => candidates.find((c) => String(c.candidate_id) === id))
      .find((c) => c !== undefined)
    const chosen = byRank ?? candidates[0]!
    this.diagnostics.applied++
    this.diagnostics.picks?.push(
      `${candidateIdentityOf(chosen) ?? String(chosen.action_case)}@#${String(chosen.candidate_id)}`,
    )
    return { ...decision, selectedCandidateId: String(chosen.candidate_id) }
  }
}

/** 诊断用：记录前若干次决策的 digest 资源读数（看强制是否真的改变了局面演化）。 */
let traceBudget = 0
class TracingPolicy implements PolicyLike {
  constructor(private readonly inner: PolicyLike) {}
  choose(digest: PolicyTurnDigest, context?: PolicyDecisionContext): PolicyDecision {
    if (traceBudget > 0) {
      traceBudget--
      const res = (digest.resource_summary ?? {}) as Record<string, unknown>
      const decision = this.inner.choose(digest, context)
      console.error(
        `[trace] r${digest.round} t${digest.turn} dice=${String(res.dice_count)} hand=${String(res.cards_in_hand)} ` +
          `cands=${(digest.candidate_actions ?? []).length} base=${String(decision.selectedCandidateId)}`,
      )
      return decision
    }
    return this.inner.choose(digest, context)
  }
}

function pairedDiff(a: readonly number[], b: readonly number[]): number[] {
  const n = Math.min(a.length, b.length)
  const out: number[] = []
  for (let i = 0; i < n; i++) out.push(a[i]! - b[i]!)
  return out
}

async function main() {
  const cli = parseCli()
  const data = getData(CURRENT_VERSION)
  const rawLog = JSON.parse(await readFile(join(cli.runDir, "game_state_log.json"), "utf-8"))
  const entries = deserializeGameStateLog(data, rawLog)
  const sliceSet = JSON.parse(
    await readFile(join(cli.runDir, "window-slices", "window-slices.json"), "utf-8"),
  ) as WindowSliceSetV1
  let window: WindowSliceV1 | undefined
  if (cli.window) window = sliceSet.windows.find((w) => w.window_id === cli.window)
  else if (cli.entry) {
    const entryIndex = Number.parseInt(cli.entry, 10)
    window = sliceSet.windows.find((w) => w.steps.some((s) => s.entry_index === entryIndex))
  } else window = sliceSet.windows.find((w) => w.steps.length >= 3) ?? sliceSet.windows[0]
  if (!window) {
    console.error("找不到窗口（--window/--entry 不匹配，或切片产物为空）")
    process.exit(1)
  }
  const step = window.steps[0]!
  const state: GameState = entries[step.entry_index]!.state
  const round = window.round
  const side = window.side

  if (cli.trace) traceBudget = 24
  const results: Record<
    string,
    { winRate: number; perSeed: number[]; forced: number; total: number; note: string }
  > = {}
  const runOne = async (
    label: string,
    forced: ForcedStepV1[],
    options: {
      createBasePolicy?: () => PolicyLike
      createOpponentPolicy?: () => PolicyLike
      note?: string
    } = {},
  ) => {
    const tracing = cli.trace && label !== "∅"
    const wrapped = options.createBasePolicy
      ? () => (tracing ? new TracingPolicy(options.createBasePolicy!()) : options.createBasePolicy!())
      : tracing
        ? () => new TracingPolicy(new BaselinePolicy())
        : undefined
    const estimate = await estimateForcedValue(state, {
      side,
      perspective: side,
      forced,
      rollouts: cli.rollouts,
      pairedSeedSet: cli.seedSet,
      batchSize: 4,
      timeoutMs: 45000,
      data,
      stateRef: `${window!.window_id}#${label}`,
      ...options,
      ...(wrapped ? { createBasePolicy: wrapped } : {}),
    })
    results[label] = {
      winRate: estimate.phi.win_rate,
      perSeed: estimate.perSeed,
      forced: estimate.forcing.applied,
      total: estimate.forcing.total,
      note: options.note ?? "",
    }
    console.error(
      `[probe] ${label}: Φ=${(estimate.phi.win_rate * 100).toFixed(1)}% 强制 ${estimate.forcing.applied}/${estimate.forcing.total} (draws=${estimate.phi.draws})`,
    )
  }

  await runOne("∅", [])
  if (cli.arms.includes("actual")) {
    await runOne(
      "actual@0",
      [{ ordinal: 0, side, identity: step.identity, round, entry_index: step.entry_index }],
      { note: `强制原轨迹行动 ${step.identity}` },
    )
  }
  if (cli.arms.includes("identity")) {
    await runOne(`${cli.altIdentity}@0`, [
      { ordinal: 0, side, identity: cli.altIdentity, round, entry_index: step.entry_index },
    ], { note: `强制指定身份 ${cli.altIdentity}` })
  }
  if (cli.arms.includes("declareEnd")) {
    await runOne("declareEnd@0", [
      { ordinal: 0, side, identity: "declareEnd", round, entry_index: step.entry_index },
    ], { note: "强制 declareEnd（真偏离）" })
  }
  if (cli.arms.includes("alternative")) {
    const diag: { applied: number; total: number; misses: Record<string, number>; picks: string[] } = {
      applied: 0,
      total: 0,
      misses: {},
      picks: [],
    }
    await runOne("alternative@0", [], {
      createBasePolicy: () =>
        new AlternativeActionPolicy(new BaselinePolicy(), step.identity, 0, diag),
      createOpponentPolicy: () => new BaselinePolicy(),
      note: `第 0 决策位改用 π_ref 非「${step.identity}」的首选候选（政策级偏离）`,
    })
    results["alternative@0"]!.forced = diag.applied
    results["alternative@0"]!.total = diag.total
    results["alternative@0"]!.note += `；实际替换选择：${[...new Set(diag.picks)].join(", ")}`
  }

  const labels = Object.keys(results)
  const lines: string[] = []
  lines.push(`# 窗口强制偏离探针 ${window.window_id}`)
  lines.push("")
  lines.push(
    `窗口起点 entry#${step.entry_index}（${step.identity}）｜ round ${round} side ${side} ｜ K=${cli.rollouts} ｜ 种子集 ${cli.seedSet}`,
  )
  lines.push("")
  lines.push("| 臂 | Φ | 偏离 applied/total | 与 v(∅) 的逐种子配对差分（均值 / 非零数） | 说明 |")
  lines.push("|---|---|---|---|---|")
  const empty = results["∅"]!
  for (const label of labels) {
    const r = results[label]!
    const diff = label === "∅" ? [] : pairedDiff(r.perSeed, empty.perSeed)
    const meanDiff = diff.length > 0 ? diff.reduce((a, b) => a + b, 0) / diff.length : 0
    const nonzero = diff.filter((v) => v !== 0).length
    lines.push(
      `| ${label} | ${(r.winRate * 100).toFixed(1)}% | ${r.forced}/${r.total} | ` +
        `${label === "∅" ? "-" : `${(meanDiff * 100).toFixed(1)}pp / ${nonzero}/${diff.length}`} | ${r.note} |`,
    )
  }
  lines.push("")
  lines.push("逐种子得分明细（1 = 窗口侧胜，0.5 = 平/超时，0 = 负）：")
  lines.push("")
  lines.push(`| 种子 | ${labels.join(" | ")} |`)
  lines.push(`|---|${labels.map(() => "---").join("|")}|`)
  for (let i = 0; i < cli.rollouts; i++) {
    lines.push(`| ${i} | ${labels.map((l) => results[l]!.perSeed[i]?.toFixed(1) ?? "-").join(" | ")} |`)
  }
  const text = lines.join("\n")
  const outDir = cli.out ? resolve(cli.out) : join(cli.runDir, "window-deviation-probe")
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, "probe.md"), `${text}\n`, "utf-8")
  await writeFile(
    join(outDir, "probe.json"),
    `${JSON.stringify({ window: window.window_id, step, results }, null, 2)}\n`,
    "utf-8",
  )
  console.log(text)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
