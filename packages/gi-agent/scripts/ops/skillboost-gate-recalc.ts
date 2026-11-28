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
 * skillboost-gate-recalc — GATE-V2 采纳闸的**历史回算**（只读，零 LLM、零对战）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/skillboost-gate-recalc.ts [--dir <实验目录>] \
 *     [--noise-margin <数>] [--quality-tie-break on|off] [--out <json>]
 *
 * 读 <dir>/plans/sb/r{N}/select/<model>.<deck>/selection.json 的历史 argsmax 记分 +
 * 同目录 <dir>/plans/sb/r{N}/cand/<strategy>.<model>.<deck>.json{,.harness.json} 的
 * 质量旁档，用**线上同一个** decideSelection / qualitySignalOf 重算 GATE-V2 决策，
 * 与历史 adopted 比对：回答「若用新闸，历史 N 个决策里有几个会翻转、翻到哪」。
 *
 * 只读输入；仅在显式 --out 时写一个 JSON。绝不改任何历史 selection.json / 计划树。
 */

import { existsSync, readdirSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  decideSelection,
  DEFAULT_SELECT_NOISE_MARGIN,
  qualitySignalOf,
  type QualitySignal,
  type SelectionCandidate,
  type TieBrokenBy,
} from "./skillboost-iterate.js"

const GI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

interface HistoricalCandidate {
  strategy: string
  score: number | null
  wins?: number
  draws?: number
  games?: number
  noOp?: boolean
}

interface HistoricalSelection {
  candidates?: HistoricalCandidate[]
  adopted?: { kind?: string; strategy?: string }
}

interface UnitRow {
  round: number
  unit: string
  tieBrokenBy: TieBrokenBy
  historical: string
  recalculated: string
  flipped: boolean
  contenders: readonly string[]
  candidates: Array<{ strategy: string; score: number | null; quality: QualitySignal }>
}

async function readJson(path: string): Promise<unknown | undefined> {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return undefined
  }
}

/** 一行摘要（strategy/score/质量主键-次键），供人工比对 */
function describeTarget(kind: string, strategy: string | undefined): string {
  return kind === "candidate" ? `candidate:${strategy ?? "?"}` : "parent"
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: skillboost-gate-recalc [--dir <实验目录>] [--noise-margin <数>] [--quality-tie-break on|off] [--out <json>]")
    return
  }
  const dirArg = get("dir") ?? "output/skillboost-ab-20260924"
  const root = resolve(GI_ROOT, dirArg)
  const noiseMargin = get("noise-margin") === undefined ? DEFAULT_SELECT_NOISE_MARGIN : Number(get("noise-margin"))
  const qualityTieBreak = get("quality-tie-break") !== "off"
  if (!Number.isFinite(noiseMargin) || noiseMargin < 0 || noiseMargin > 0.5) {
    throw new Error(`--noise-margin 必须是 [0, 0.5] 内的有限数（实为 ${JSON.stringify(get("noise-margin"))}）`)
  }
  const planRoot = join(root, "plans", "sb")
  if (!existsSync(planRoot)) throw new Error(`实验目录不含 plans/sb：${planRoot}`)

  const rounds = readdirSync(planRoot).filter((d) => /^r\d+$/.test(d)).map((d) => Number(d.slice(1))).sort((a, b) => a - b)
  const rows: UnitRow[] = []
  for (const n of rounds) {
    const selectRoot = join(planRoot, `r${n}`, "select")
    if (!existsSync(selectRoot)) continue
    for (const unit of readdirSync(selectRoot).sort()) {
      const selFile = join(selectRoot, unit, "selection.json")
      const sel = (await readJson(selFile)) as HistoricalSelection | undefined
      if (sel === undefined) continue
      const historical = describeTarget(sel.adopted?.kind ?? "parent", sel.adopted?.strategy)
      const candidates: SelectionCandidate[] = []
      const detail: UnitRow["candidates"] = []
      for (const c of sel.candidates ?? []) {
        const candFile = join(planRoot, `r${n}`, "cand", `${c.strategy}.${unit}.json`)
        const quality = qualitySignalOf({
          harness: await readJson(`${candFile}.harness.json`),
          tree: await readJson(candFile),
        })
        candidates.push({ strategy: c.strategy, score: c.score, noOp: c.noOp === true, quality })
        detail.push({ strategy: c.strategy, score: c.score, quality })
      }
      const decision = decideSelection(candidates, { noiseMargin, qualityTieBreak })
      const recalculated = decision.kind === "candidate" ? `candidate:${decision.strategy}` : "parent"
      rows.push({
        round: n,
        unit,
        tieBrokenBy: decision.tieBrokenBy,
        historical,
        recalculated,
        flipped: historical !== recalculated,
        contenders: decision.contenders,
        candidates: detail,
      })
    }
  }

  const flipped = rows.filter((r) => r.flipped)
  const verdictChanged = rows.filter((r) => r.historical.startsWith("candidate") !== r.recalculated.startsWith("candidate"))
  const fmt = (v: number | null | undefined): string => (v === null || v === undefined ? "n/a" : String(v))

  console.log(`[gate-recalc] ${root}`)
  console.log(`[gate-recalc] 参数：noiseMargin=${noiseMargin}（默认 ${DEFAULT_SELECT_NOISE_MARGIN}），qualityTieBreak=${qualityTieBreak}`)
  console.log(`[gate-recalc] 决策单元 ${rows.length}；翻转 ${flipped.length}；采纳/保留判定变化 ${verdictChanged.length}（应恒 0）\n`)
  console.log("轮	单元	决胜	历史	新闸	 contenders	候选（score | issue/turn | 静态罚分）")
  for (const r of rows) {
    const cands = r.candidates
      .map((c) => `${c.strategy}=${fmt(c.score)}|${fmt(c.quality.issueDensity)}|${fmt(c.quality.staticPenalty)}`)
      .join("  ")
    console.log(`r${r.round}	${r.unit}	${r.tieBrokenBy}	${r.historical}	${r.recalculated}${r.flipped ? "  **FLIP**" : ""}	${r.contenders.join(",")}	${cands}`)
  }
  if (flipped.length > 0) {
    console.log("\n翻转明细（历史 → 新闸）：")
    for (const r of flipped) console.log(`  r${r.round}/${r.unit}：${r.historical} → ${r.recalculated}（决胜 ${r.tieBrokenBy}）`)
    const matrix = new Map<string, number>()
    for (const r of flipped) matrix.set(`${r.historical} → ${r.recalculated}`, (matrix.get(`${r.historical} → ${r.recalculated}`) ?? 0) + 1)
    console.log("\n翻转矩阵：")
    for (const [k, v] of [...matrix.entries()].sort()) console.log(`  ${k}：${v}`)
  }
  // 质量命中率（QUALITY-REVIEW §C2 口径）：采纳者是否就是该单元的质量最优候选（并列记命中）
  const qualityHit = (target: string, leg: "issueDensity" | "staticPenalty", cands: UnitRow["candidates"]): boolean => {
    if (!target.startsWith("candidate:")) return false
    const strategy = target.slice("candidate:".length)
    const pool = cands.filter((c) => c.quality[leg] !== null)
    if (pool.length === 0) return false
    const best = Math.min(...pool.map((c) => c.quality[leg] as number))
    const chosen = pool.find((c) => c.strategy === strategy)
    return chosen !== undefined && (chosen.quality[leg] as number) <= best + 1e-9
  }
  for (const leg of ["issueDensity", "staticPenalty"] as const) {
    const oldHit = rows.filter((r) => qualityHit(r.historical, leg, r.candidates)).length
    const newHit = rows.filter((r) => qualityHit(r.recalculated, leg, r.candidates)).length
    console.log(`[gate-recalc] 采纳者 == 质量最优候选（${leg}；三选一随机基线 9/27）：旧闸 ${oldHit}/${rows.length} → 新闸 ${newHit}/${rows.length}`)
  }

  // 旧闸基线（同数据、qualityTieBreak=false）用于验证「回算口径与历史一致」
  let legacyMismatch = 0
  for (const r of rows) {
    const candidates: SelectionCandidate[] = r.candidates.map((c) => ({ strategy: c.strategy, score: c.score, quality: c.quality }))
    const legacy = decideSelection(candidates, { qualityTieBreak: false })
    const legacyTarget = legacy.kind === "candidate" ? `candidate:${legacy.strategy}` : "parent"
    if (legacyTarget !== r.historical) legacyMismatch += 1
  }
  console.log(`\n[gate-recalc] 口径校验：以 qualityTieBreak=false 回算 ⇒ 与历史不一致 ${legacyMismatch}/${rows.length}（应为 0，证明回算口径 = 线上旧闸）`)
  const byTie = new Map<string, number>()
  for (const r of rows) byTie.set(r.tieBrokenBy, (byTie.get(r.tieBrokenBy) ?? 0) + 1)
  console.log(`[gate-recalc] 新闸决胜分布：${[...byTie.entries()].map(([k, v]) => `${k}=${v}`).join("，")}`)

  const outArg = get("out")
  if (outArg !== undefined) {
    const outPath = resolve(GI_ROOT, outArg)
    await writeFile(outPath, `${JSON.stringify({ root, noiseMargin, qualityTieBreak, rows, flipped: flipped.map((r) => `r${r.round}/${r.unit}`) }, null, 2)}\n`, "utf-8")
    console.log(`[gate-recalc] 明细落档：${outPath}`)
  }
}

// 顶层 await：gnx/tsx 直接运行；被 import 时不执行（import 侧只取纯函数）
await main()
