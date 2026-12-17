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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * 相邻种子的骰面可预测性：可复跑复算（A7）。
 *
 * 背景：原探针（曾放在 gitignore 的 temp/ 下）在**同一批 N=4000 相邻种子上先拟合众数偏移、
 * 再在同一批上评估命中率**，因此 78.79%（单颗）与 11.05%（整 8 骰）是样本内表观可预测性，
 * 不能当作独立测试读数（见 proposed 记录的审阅意见第 17 条）。本脚本做两件事：
 *
 * 1. **独立拟合 / 评估**：偏移在 fit 区间（默认 ladder seed 200000..203999）上拟合，命中率在
 *    与之不相交的 eval 区间（默认 900000..903999）上评估；同时保留样本内读数以便与历史数字
 *    逐位对照（这就是「能复现 / 不能复现」的判据）。
 * 2. **给出代数先验**：x_k(s+1) = (x_k(s) + c_k) mod M，c_k = A^k mod M ⇒ 面差只可能取两个值
 *    d1 = c_k mod 8 与 d2 = (c_k + 1) mod 8（跨 M 时 M ≡ 7 mod 8）；众数占比应 ≈ max(p, 1-p)，
 *    p = c_k / M，因此每个位置的命中率上界可由代数直接算出，用来核对拟合出的偏移。
 *
 * 用法（gi-agent 包目录内）：
 *   pnpm exec gnx scripts/analysis/rng-dice-repro.ts
 *   pnpm exec gnx scripts/analysis/rng-dice-repro.ts --fit-n 4000 --eval-n 4000 --fit-base 200000 --eval-base 900000
 *
 * 产物：output/rng-dice-repro-<yyyymmdd>/rng-dice-repro.json（schema rng-dice-repro/1）；纯计算、零引擎、零 LLM。
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"

/** core/src/random.ts 的 minstd 常量 */
const A = 48271
const M = 2147483647
const nextRandom = (x: number): number => (A * x) % M

/** 从种子起连续取 n 颗骰（首回合口径；不扣重投/换牌消耗） */
function diceSeq(seed: number, n: number): number[] {
  let x = seed
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    x = nextRandom(x)
    out.push((x % 8) + 1)
  }
  return out
}

function fmix32(value: number): number {
  let h = value >>> 0
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b) >>> 0
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35) >>> 0
  h ^= h >>> 16
  return h >>> 0
}

/** 与旧探针同族的哈希种子（对照臂：相邻 i 的种子不再满足 s+1） */
function hashSeed(x: number, salt: number): number {
  let h = (x ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0
  h = fmix32(h)
  h = fmix32((h ^ Math.imul(salt + 7, 0x7feb352d)) >>> 0)
  return 1 + (h % (M - 1))
}

const { values } = parseArgs({
  options: {
    "fit-n": { type: "string", default: "4000" },
    "eval-n": { type: "string", default: "4000" },
    "fit-base": { type: "string", default: "200000" },
    "eval-base": { type: "string", default: "900000" },
    out: { type: "string", default: "" },
  },
  strict: false,
})

const FIT_N = Number(values["fit-n"])
const EVAL_N = Number(values["eval-n"])
const FIT_BASE = Number(values["fit-base"])
const EVAL_BASE = Number(values["eval-base"])

for (const [name, value] of [["fit-n", FIT_N], ["eval-n", EVAL_N], ["fit-base", FIT_BASE], ["eval-base", EVAL_BASE]] as const) {
  if (!Number.isInteger(value) || value < 1) throw new Error("--" + name + " 必须是正整数（实为 " + String(value) + "）")
}
if (FIT_BASE + FIT_N >= EVAL_BASE) {
  throw new Error("fit 区间与 eval 区间必须不相交：fit-base + fit-n (= " + String(FIT_BASE + FIT_N) + ") 必须 < eval-base (" + String(EVAL_BASE) + ")")
}

const P_DIE = 8

interface ArmSpec {
  arm: "ladder" | "hash"
  seedAt: (index: number, base: number) => number
}
const ARMS: ArmSpec[] = [
  { arm: "ladder", seedAt: (index, base) => base + index },
  { arm: "hash", seedAt: (index, base) => hashSeed(base + index, 0) },
]

/** 相邻对：第 i 对 = (第 i 局 8 骰, 第 i+1 局 8 骰) */
function pairSeqs(spec: ArmSpec, base: number, n: number): { cur: number[][]; next: number[][] } {
  const cur: number[][] = []
  const next: number[][] = []
  for (let i = 0; i < n; i++) {
    cur.push(diceSeq(spec.seedAt(i, base), 8))
    next.push(diceSeq(spec.seedAt(i + 1, base), 8))
  }
  return { cur, next }
}

/** 逐位置的众数面差（0..7）与它的样本占比 */
function fitOffsets(pairs: { cur: number[][]; next: number[][] }): { offsets: number[]; shares: number[] } {
  const offsets: number[] = []
  const shares: number[] = []
  for (let k = 0; k < 8; k++) {
    const hist = new Map<number, number>()
    for (let i = 0; i < pairs.cur.length; i++) {
      const delta = ((pairs.next[i]![k]! - pairs.cur[i]![k]! + 8) % 8)
      hist.set(delta, (hist.get(delta) ?? 0) + 1)
    }
    let bestDelta = 0
    let bestCount = -1
    for (const [delta, count] of hist) {
      if (count > bestCount) {
        bestCount = count
        bestDelta = delta
      }
    }
    offsets.push(bestDelta)
    shares.push(bestCount / pairs.cur.length)
  }
  return { offsets, shares }
}

/** 用给定偏移评估：逐位命中率与整 8 骰向量命中率 */
function evaluate(
  pairs: { cur: number[][]; next: number[][] },
  offsets: readonly number[],
): { perPositionHits: number[]; perPositionTotal: number; vectorHits: number; pairs: number } {
  const perPositionHits = new Array(8).fill(0) as number[]
  let vectorHits = 0
  for (let i = 0; i < pairs.cur.length; i++) {
    let all = true
    for (let k = 0; k < 8; k++) {
      const predicted = ((pairs.cur[i]![k]! - 1 + offsets[k]!) % 8) + 1
      if (predicted === pairs.next[i]![k]!) perPositionHits[k] = perPositionHits[k]! + 1
      else all = false
    }
    if (all) vectorHits++
  }
  return { perPositionHits, perPositionTotal: pairs.cur.length * 8, vectorHits, pairs: pairs.cur.length }
}

/** Wilson 95% 区间（小比例下比正态近似稳） */
function wilson(successes: number, total: number, z = 1.959963984540054): { lo: number; hi: number } {
  const p = successes / total
  const denom = 1 + (z * z) / total
  const center = (p + (z * z) / (2 * total)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denom
  return { lo: Math.max(0, center - half), hi: Math.min(1, center + half) }
}

/** 代数先验：c_k = A^k mod M；面差 ∈ {d1, d2}，众数占比 = max(p, 1-p) */
function algebraOf(nPositions: number): Array<{ k: number; c: number; p: number; d1: number; d2: number; modeShare: number }> {
  const out: Array<{ k: number; c: number; p: number; d1: number; d2: number; modeShare: number }> = []
  let c = 1
  for (let k = 1; k <= nPositions; k++) {
    c = (c * A) % M
    const p = c / M
    out.push({ k, c, p, d1: c % P_DIE, d2: (c + 1) % P_DIE, modeShare: Math.max(p, 1 - p) })
  }
  return out
}

const fmt = (value: number, digits = 4): string => value.toFixed(digits)
const pct = (value: number, digits = 3): string => (value * 100).toFixed(digits) + "%"

const CLAIMED = { perDie: 0.7879, vector: 0.1105 }

interface ArmReading {
  arm: string
  offsets: number[]
  trainModeShares: number[]
  inSample: { perDieHitRate: number; perDieCi: { lo: number; hi: number }; vectorHitRate: number; vectorHits: number; vectorCi: { lo: number; hi: number } }
  outOfSample: { perDieHitRate: number; perDieCi: { lo: number; hi: number }; vectorHitRate: number; vectorHits: number; vectorCi: { lo: number; hi: number } }
}

const algebra = algebraOf(8)
const readings: ArmReading[] = []
for (const spec of ARMS) {
  const fitPairs = pairSeqs(spec, FIT_BASE, FIT_N)
  const evalPairs = pairSeqs(spec, EVAL_BASE, EVAL_N)
  const fitted = fitOffsets(fitPairs)
  const inSample = evaluate(fitPairs, fitted.offsets)
  const outOfSample = evaluate(evalPairs, fitted.offsets)
  const perDieIn = inSample.perPositionHits.reduce((a, b) => a + b, 0)
  const perDieOut = outOfSample.perPositionHits.reduce((a, b) => a + b, 0)
  readings.push({
    arm: spec.arm,
    offsets: fitted.offsets,
    trainModeShares: fitted.shares,
    inSample: {
      perDieHitRate: perDieIn / inSample.perPositionTotal,
      perDieCi: wilson(perDieIn, inSample.perPositionTotal),
      vectorHitRate: inSample.vectorHits / inSample.pairs,
      vectorHits: inSample.vectorHits,
      vectorCi: wilson(inSample.vectorHits, inSample.pairs),
    },
    outOfSample: {
      perDieHitRate: perDieOut / outOfSample.perPositionTotal,
      perDieCi: wilson(perDieOut, outOfSample.perPositionTotal),
      vectorHitRate: outOfSample.vectorHits / outOfSample.pairs,
      vectorHits: outOfSample.vectorHits,
      vectorCi: wilson(outOfSample.vectorHits, outOfSample.pairs),
    },
  })
}

const ladder = readings.find((reading) => reading.arm === "ladder")!

// 历史读数复现：原探针的 ladder 臂缺省 --base 10000、N=4000，且在**同一批上拟合后同批评估**。
// 这里原样重跑该口径，作为「声称值能否复现」的判据（判据 = +-1pp）。
const ORIGINAL_BASE = 10000
const ORIGINAL_N = 4000
const originalPairs = pairSeqs({ arm: "ladder", seedAt: (index, base) => base + index }, ORIGINAL_BASE, ORIGINAL_N)
const originalFitted = fitOffsets(originalPairs)
const originalRead = evaluate(originalPairs, originalFitted.offsets)
const originalPerDieHits = originalRead.perPositionHits.reduce((a, b) => a + b, 0)
const originalPerDie = originalPerDieHits / originalRead.perPositionTotal
const originalVector = originalRead.vectorHits / originalRead.pairs
const originalRange = {
  fitBase: ORIGINAL_BASE,
  pairs: ORIGINAL_N,
  offsets: originalFitted.offsets,
  perDieHitRate: originalPerDie,
  perDieCi: wilson(originalPerDieHits, originalRead.perPositionTotal),
  vectorHits: originalRead.vectorHits,
  vectorHitRate: originalVector,
  vectorCi: wilson(originalRead.vectorHits, originalRead.pairs),
}
const reproduced = {
  perDie: Math.abs(originalPerDie - CLAIMED.perDie) < 0.01,
  vector: Math.abs(originalVector - CLAIMED.vector) < 0.01,
}

console.log("======== 相邻种子骰面可预测性（A7 复算）========")
console.log("拟合区间 ladder seeds [" + String(FIT_BASE) + ", " + String(FIT_BASE + FIT_N) + ")，评估区间 [" + String(EVAL_BASE) + ", " + String(EVAL_BASE + EVAL_N) + ")（不相交）")
console.log("理想基线：单颗 12.5%，整 8 骰 1/8^8 = " + (100 / 8 ** 8).toExponential(2) + "%")
console.log("")
console.log("── 代数先验（x_k(s+1) = x_k(s) + A^k mod M）──")
for (const row of algebra) {
  console.log(
    "  k=" + String(row.k) + " c=A^k mod M=" + String(row.c) + " p=c/M=" + fmt(row.p, 6) +
      " 面差∈{" + String(row.d1) + "," + String(row.d2) + "} 众数占比上界=" + pct(row.modeShare, 3),
  )
}
const algebraMeanMode = algebra.reduce((sum, row) => sum + row.modeShare, 0) / algebra.length
console.log("  8 位置平均众数占比上界 = " + pct(algebraMeanMode, 3) + "（≈ 单颗命中率的总体上界）")
console.log("")
for (const reading of readings) {
  console.log("── " + reading.arm + " ──")
  console.log("  拟合偏移（逐位置）= [" + reading.offsets.join(",") + "]")
  console.log("  拟合区间众数占比 = [" + reading.trainModeShares.map((share) => pct(share, 2)).join(", ") + "]")
  console.log(
    "  样本内（旧口径）：单颗 " + pct(reading.inSample.perDieHitRate, 3) +
      " [" + pct(reading.inSample.perDieCi.lo, 3) + ", " + pct(reading.inSample.perDieCi.hi, 3) + "]" +
      "，整 8 骰 " + pct(reading.inSample.vectorHitRate, 3) +
      "（" + String(reading.inSample.vectorHits) + " 次）" +
      " [" + pct(reading.inSample.vectorCi.lo, 3) + ", " + pct(reading.inSample.vectorCi.hi, 3) + "]",
  )
  console.log(
    "  样本外（修正口径）：单颗 " + pct(reading.outOfSample.perDieHitRate, 3) +
      " [" + pct(reading.outOfSample.perDieCi.lo, 3) + ", " + pct(reading.outOfSample.perDieCi.hi, 3) + "]" +
      "，整 8 骰 " + pct(reading.outOfSample.vectorHitRate, 3) +
      "（" + String(reading.outOfSample.vectorHits) + " 次）" +
      " [" + pct(reading.outOfSample.vectorCi.lo, 3) + ", " + pct(reading.outOfSample.vectorCi.hi, 3) + "]",
  )
}
console.log("")
console.log("── 与文档声称值对照（ladder 臂，样本内口径 +-1pp 视为复现）──")
console.log("  单颗：声称 " + pct(CLAIMED.perDie, 2) + "，原区间同批口径 " + pct(originalRange.perDieHitRate, 3) +
  " [" + pct(originalRange.perDieCi.lo, 3) + ", " + pct(originalRange.perDieCi.hi, 3) + "] ⇒ " + (reproduced.perDie ? "复现" : "未复现"))
console.log("  整组：声称 " + pct(CLAIMED.vector, 2) + "，原区间同批口径 " + pct(originalRange.vectorHitRate, 3) +
  "（" + String(originalRange.vectorHits) + " 次）[" + pct(originalRange.vectorCi.lo, 3) + ", " + pct(originalRange.vectorCi.hi, 3) + "] ⇒ " + (reproduced.vector ? "复现" : "未复现"))
console.log("  独立 eval 区间（应作为可用读数）：单颗 " + pct(ladder.outOfSample.perDieHitRate, 3) + "，整组 " + pct(ladder.outOfSample.vectorHitRate, 3))
console.log("  区间敏感度：整 8 骰在原区间=" + pct(originalRange.vectorHitRate, 3) + "、本脚本 fit 区间=" + pct(ladder.inSample.vectorHitRate, 3) + "、eval 区间=" + pct(ladder.outOfSample.vectorHitRate, 3))

const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "")
const outDir = values.out !== "" ? values.out! : join("output", "rng-dice-repro-" + stamp)
mkdirSync(outDir, { recursive: true })
const outPath = join(outDir, "rng-dice-repro.json")
const artifact = {
  schema: "rng-dice-repro/1",
  generatedAt: new Date().toISOString(),
  engine: { A, M, diceFormula: "(x % 8) + 1 after one stepRandom", positions: 8 },
  params: { fitN: FIT_N, evalN: EVAL_N, fitBase: FIT_BASE, evalBase: EVAL_BASE, resampling: "none (deterministic)" },
  algebra,
  readings,
  comparison: {
    claimed: CLAIMED,
    claimedScope: "ladder 臂、同一批 4000 对（缺省 --base 10000）、先拟合众数再同批评估（样本内）",
    reproduced,
    originalRange,
    outOfSampleReading: { perDie: ladder.outOfSample.perDieHitRate, vector: ladder.outOfSample.vectorHitRate },
    rangeSensitivity: {
      vectorOriginalRange: originalRange.vectorHitRate,
      vectorFitRange: ladder.inSample.vectorHitRate,
      vectorEvalRange: ladder.outOfSample.vectorHitRate,
      note: "联合命中率随种子区间变化；引用时必须带区间与 N（N=4000 的 95% Wilson 区间见各字段）。",
    },
  },
}
writeFileSync(outPath, JSON.stringify(artifact, null, 2) + "\n", "utf-8")
console.log("")
console.log("[out] " + outPath)
