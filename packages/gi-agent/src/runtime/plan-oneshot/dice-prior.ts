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
 * 骰子分布先验：8 面骰（7 元素 + 万能 omni，各面等概）的精确组合概率。
 *
 * 两个消费点：
 * ① harness 的 dice_prior 模块（cli/modules.ts）——author/reflect 写骰子阈值时查表；
 * ② opp.threat.burstP 字段（threat.ts）——对手骰面隐藏时估计其支付概率。
 *
 * 规模极小（n ≤ 8），运行时即时精确计算，不打离线表。
 */

/** 单骰掷出某指定元素的概率 */
export const P_SINGLE_ELEMENT = 1 / 8
/** 单骰掷出"指定元素或万能"（可支付该元素费用）的概率 */
export const P_ELEMENT_OR_OMNI = 2 / 8

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0
  let r = 1
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1)
  return r
}

/** P(X >= k)，X ~ Binomial(n, p) */
export function binomialTail(n: number, p: number, k: number): number {
  if (k <= 0) return 1
  if (k > n) return 0
  let sum = 0
  for (let x = k; x <= n; x++) {
    sum += choose(n, x) * p ** x * (1 - p) ** (n - x)
  }
  return sum
}

/** n 骰中某指定元素骰 ≥ k 的概率 */
export function probSingleElementAtLeast(n: number, k: number): number {
  return binomialTail(n, P_SINGLE_ELEMENT, k)
}

/**
 * 超几何概率（对手手牌估牌）：未见牌 U 张中藏有某卡 k 张时，
 * 对手手牌 h 张持有 ≥1 张的概率 P = 1 − C(U−k,h)/C(U,h)。
 * 用乘积形式逐位计算，n ≤ 30 规模下双精度精确（choose 同口径）。
 * k ≤ 0 或 h ≤ 0 → 0；k > U 按 k = U 钳制；U − k < h → 1（鸽笼：手牌必含）。
 */
export function probHoldAtLeastOne(unseenU: number, handH: number, copiesK: number): number {
  if (copiesK <= 0 || handH <= 0 || unseenU <= 0) return 0
  const k = Math.min(copiesK, unseenU)
  if (unseenU - k < handH) return 1
  let p0 = 1
  for (let i = 0; i < handH; i++) p0 *= (unseenU - k - i) / (unseenU - i)
  return 1 - p0
}

/** n 骰中"某元素 + 万能"合计 ≥ k 的概率——支付 n 骰元素费用的标准概率 */
export function probElementOrOmniAtLeast(n: number, k: number): number {
  return binomialTail(n, P_ELEMENT_OR_OMNI, k)
}

/**
 * 一次 reroll（保留可用骰、重掷其余全部一次）后，单骰最终"可用"的概率：
 * q = p + (1-p)·p = p(2-p)。各骰独立，最终可用数 ~ Binomial(n, q)。
 *
 * @param usefulFaces 单骰的可用面数：指定元素+万能 = 2；2 元素队可用 = 3；3 元素队 = 4
 */
export function usefulProbAfterReroll(usefulFaces: number): number {
  const p = usefulFaces / 8
  return p * (2 - p)
}

/** reroll 一次后 n 骰中可用骰 ≥ k 的概率 */
export function probUsefulAfterReroll(n: number, k: number, usefulFaces: number): number {
  return binomialTail(n, usefulProbAfterReroll(usefulFaces), k)
}

// ---------------------------------------------------------------------------
// 同色费用（costSame / core 的 DiceType.Aligned）的起手支付概率
//
// 口径警示（**禁止与 probElementOrOmniAtLeast 混用**）：
// - probElementOrOmniAtLeast(n,k)：支付**一个事先指定**的元素（单骰可用面 = 2/8），
//   对应「3 火费的元素战技」这类**指定色**费用；
// - 本节的 probSameColorCost*：支付**任意一种**元素——是 7 个事件的并（看到骰面之后再挑元素），
//   对应 core `DiceType.Aligned` / builder 的 `costSame(k)`，判据与引擎逐字一致
//   （packages/utils/src/dice.ts 的 chooseDice ALIGNED 分支：∃e: count(e)+count(omni) ≥ requiredCount）。
// 同一组骰面下两者差距可达 2.67 倍（n=8,k=3：0.857757 vs 0.3214569），混用即误判。
// ---------------------------------------------------------------------------

/** 计数向量的面数：0..6 = 7 元素，7 = 万能 omni */
const N_FACES = 8
/** 元素面数（omni 单列） */
const N_ELEM_FACES = 7
/** 万能 omni 在计数向量中的下标 */
const OMNI_INDEX = 7

/** 阶乘表（0..20）：本文件全部调用点 n ≤ 12，8^12 < 2^53 ⇒ 整数权重全程精确 */
const FACTORIAL: readonly number[] = (() => {
  const t = [1]
  for (let i = 1; i <= 20; i++) t.push(t[i - 1] * i)
  return t
})()

function factorial(n: number): number {
  if (n <= 20) return FACTORIAL[n]
  let r = FACTORIAL[20]
  for (let i = 21; i <= n; i++) r *= i
  return r
}

/** 弱组合枚举：total 个不可区分球分到 parts 个有序盒子，逐条给出非负整数计数向量（和为 total） */
function* compositions(total: number, parts: number): Generator<number[]> {
  if (parts === 1) {
    yield [total]
    return
  }
  for (let first = 0; first <= total; first++) {
    for (const rest of compositions(total - first, parts - 1)) {
      yield [first, ...rest]
    }
  }
}

/** 计数向量的多项系数（= 8 面等概掷 sum(vec) 次得到该向量的排列数，整数） */
function multinomialWeight(vec: number[]): number {
  let w = factorial(vec.reduce((a, b) => a + b, 0))
  for (const v of vec) w /= factorial(v)
  return w
}

/** 计数向量中元素计数的最大值（保留策略挑的那一组） */
function maxElementCount(vec: number[]): number {
  let c = 0
  for (let e = 0; e < N_ELEM_FACES; e++) if (vec[e] > c) c = vec[e]
  return c
}

/**
 * P(∃ 元素 e：count(e) + count(omni) ≥ k) —— costSame(k) 的起手概率
 * （7 元素并，看到骰面后再挑元素）。
 *
 * 与 probElementOrOmniAtLeast 口径不同（后者固定指定元素，单骰可用面 2/8），禁止混用。
 * n=8: k=1→1, k=2→1(鸽笼), k=3→0.857757, k=4→0.470131
 *
 * 精确枚举：8 个面的计数向量弱组合 compositions(n, 8)（n=8 时 C(15,7)=6435 个），
 * 逐向量取多项系数为权重，判定 ∃e: c_e + m ≥ k。
 *
 * @param n 骰数（起手 8）
 * @param k 同色费用点数
 */
export function probSameColorCostAtLeast(n: number, k: number): number {
  if (k <= 0) return 1
  if (k > n) return 0 // c_e + m ≤ n 恒成立
  let hit = 0
  let total = 0
  for (const vec of compositions(n, N_FACES)) {
    const w = multinomialWeight(vec)
    total += w
    const omni = vec[OMNI_INDEX]
    for (let e = 0; e < N_ELEM_FACES; e++) {
      if (vec[e] + omni >= k) {
        hit += w
        break
      }
    }
  }
  return hit / total
}

/**
 * 同口径 + 一次全额重掷（保留策略 = 保留「元素计数最大的那一组骰子」+ 全部万能骰，重掷其余）。
 * n=8,k=3 → 0.984246；n=8,k=4 → 0.853429。
 *
 * 两处实现细节（偏离即差约 0.9pp，见 output/dice-samecolor-probe/REPORT.md ① 的踩坑记录）：
 * ① r = n − C − m 必须是「非保留位的真实个数」（C = 最大元素计数，m = 万能数）；
 * ② 内层枚举必须覆盖全部 8 个面（compositions(r, 8)），不是「只抽非保留元素」的子集。
 *
 * 已满足的局面（∃e: c_e+m ≥ k ⟺ 保留组 C+m ≥ k）在该策略下必然保留成功 ⇒ 结果 ≥ probSameColorCostAtLeast。
 *
 * @param n 骰数（起手 8）
 * @param k 同色费用点数
 */
export function probSameColorCostAfterReroll(n: number, k: number): number {
  if (k <= 0) return 1
  if (k > n) return 0
  // 1) (m, C) 的联合权重：m = 万能骰数，C = 7 个元素计数的最大值
  const joint: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(n + 1).fill(0))
  let total = 0
  for (const vec of compositions(n, N_FACES)) {
    const w = multinomialWeight(vec)
    total += w
    joint[vec[OMNI_INDEX]][maxElementCount(vec)] += w
  }
  // 2) 逐状态算重掷后的条件成功率，按全骰面权重加权
  let hit = 0
  for (let omni = 0; omni <= n; omni++) {
    for (let c = 0; c <= n; c++) {
      const w = joint[omni][c]
      if (w === 0) continue
      const r = n - c - omni // ① 非保留位的真实个数
      let p: number
      if (c + omni >= k) {
        p = 1 // 保留组自身已达标：保留（含全部万能）后必然仍满足
      } else if (r === 0) {
        p = 0
      } else {
        let ih = 0
        let it = 0
        // ② 内层覆盖全部 8 个面
        for (const nv of compositions(r, N_FACES)) {
          const ww = multinomialWeight(nv)
          it += ww
          const s = omni + nv[OMNI_INDEX]
          // 保留组（元素 0）得到 c + nv[0]；其余元素各得 nv[i]
          let ok = c + nv[0] + s >= k
          for (let e = 1; !ok && e < N_ELEM_FACES; e++) {
            if (nv[e] + s >= k) ok = true
          }
          if (ok) ih += ww
        }
        p = ih / it
      }
      hit += (w / total) * p
    }
  }
  return hit
}

/** 同色费用小表（markdown/展示用行集；n 缺省 8，k ≤ maxK 缺省 4） */
export function sameColorCostRows(n = 8, maxK = 4): Array<{ k: number; direct: number; afterReroll: number }> {
  const rows: Array<{ k: number; direct: number; afterReroll: number }> = []
  for (let k = 1; k <= maxK; k++) {
    rows.push({ k, direct: probSameColorCostAtLeast(n, k), afterReroll: probSameColorCostAfterReroll(n, k) })
  }
  return rows
}

function pct(p: number): string {
  return `${(p * 100).toFixed(1)}%`
}

/**
 * dice_prior 模块内容：关键概率的精炼 markdown（体量须远低于
 * cli/modules.ts 的 MAX_MODULE_CHARS=4000，只给决策最常用的三张表）。
 */
export function formatDicePriorMarkdown(): string {
  const lines: string[] = [
    `# Dice distribution prior (8-sided dice: 7 elements + omni; roll 8 per round, one full reroll allowed)`,
    ``,
    `## Opening 8 dice (before reroll)`,
    ``,
    `| count k | P(specific element >= k) | P(element+omni >= k) |`,
    `|---|---|---|`,
  ]
  for (let k = 1; k <= 5; k++) {
    lines.push(`| ${k} | ${pct(probSingleElementAtLeast(8, k))} | ${pct(probElementOrOmniAtLeast(8, k))} |`)
  }
  lines.push(
    ``,
    `Use this table when writing "elemental cost >= n" thresholds: a 3-element-cost skill hits on a bare roll only about a third of the time,`,
    `so rules that depend on it should account for the post-reroll probability or elemental tuning as a fallback.`,
    ``,
    `## After one reroll (keep usable dice, reroll the rest)`,
    ``,
    `| usable-face basis | single-die usable prob q | P(>=3) | P(>=5) | P(>=6) |`,
    `|---|---|---|---|---|`,
  )
  for (const [label, faces] of [["specific element+omni", 2], ["2-element team usable dice", 3], ["3-element team usable dice", 4]] as const) {
    lines.push(
      `| ${label} | ${pct(usefulProbAfterReroll(faces))} | ${pct(probUsefulAfterReroll(8, 3, faces))} | ${pct(probUsefulAfterReroll(8, 5, faces))} | ${pct(probUsefulAfterReroll(8, 6, faces))} |`,
    )
  }
  lines.push(
    ``,
    `## Elemental cost payment probability with n dice left (P(element+omni >= k | n dice))`,
    ``,
    `Estimates the opponent's payability when their dice faces are hidden (same basis as opp.threat.burstP),`,
    `and also answers "what can I still do next round with n dice left":`,
    ``,
    `| n \\ k | 2 | 3 | 4 |`,
    `|---|---|---|---|`,
  )
  for (let n = 2; n <= 8; n++) {
    lines.push(`| ${n} | ${pct(probElementOrOmniAtLeast(n, 2))} | ${pct(probElementOrOmniAtLeast(n, 3))} | ${pct(probElementOrOmniAtLeast(n, 4))} |`)
  }
  return lines.join("\n")
}
