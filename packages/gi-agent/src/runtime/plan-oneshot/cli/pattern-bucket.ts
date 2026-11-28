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
 * plan:pattern-stats 的路径 → 桶解析（纯函数，从 `cli/run-plan-pattern-stats.ts`
 * 抽出以便单测；该 CLI 顶部 `main()` 不可 import）。口径见设计文档
 * `docs/plans/2026-09-11-pattern-stats-and-compression-prompt.md` §2.4 与
 * `docs/oracle-free-harness-metrics.md` §12。
 *
 * 输入 = 相对**扫描根**的 posix 路径（调用方已 `replaceAll("\\", "/")`）。
 * 解析不出 → null（进 `unbucketed` 桶，不丢数据）。
 */

export type BucketForm = "anchor-exp" | "portfolio" | "candidates-ab" | "baseline" | "flat-plans"

export interface Bucket {
  form: BucketForm
  run: string
  model: string
  arm: string
  deck: string
  round: number
}

/**
 * 相对扫描根的路径 → 桶。五种形态：
 * - anchor-exp：`iterate/plans/<model>/<arm>.d<N>.r<M>.json`
 * - portfolios：`<run>/portfolios/<cfg>/<model>/<ver>/<idx>/plans/<general|single.*>.r<N>.json`
 * - baseline 归档：`<run>/<model>@r<M>__vs__<arm>/<ver>/<deck>/plan.side<N>.json`
 * - candidates-ab：`plans/<model>/<cand|single>.d<N>.json`（单代，round=0）
 * - **flat-plans（2026-09-13 新增）**：`…/plans/<label>.r<N>.json`——父目录 basename 为
 *   `plans` 且文件名形如 `<label>.r<N>.json` 的**扁平 plans 目录**（实验语料常有此形态，
 *   此前全部落 `unbucketed`、rollups 空表）。该形态**不带 model / arm 信息**：按哨兵值
 *   归桶 `model="(unknown)"`、`arm="(flat)"`，deck = label、round = N；report.md 护栏
 *   声明"model 未知、不进跨模型对比"。portfolio 形态（同样以 `plans/` 为父目录）优先级
 *   更高，故本判据放在其后。
 * 另加 `run` 维度：dataset = 扫描根 basename 时，不同 run 目录（如 heuristic /
 * random baseline）会撞同一 (model,arm,deck,round)——`run` 入桶键避免误池化。
 */
export function parseBucket(rel: string): Bucket | null {
  const parts = rel.split("/")
  if (parts.length === 4 && parts[0] === "iterate" && parts[1] === "plans") {
    const m = /^(anchor|ctrl)\.d(\d+)\.r(\d+)\.json$/.exec(parts[3] ?? "")
    if (m) return { form: "anchor-exp", run: "iterate/plans", model: parts[2], arm: m[1], deck: `d${m[2]}`, round: Number(m[3]) }
  }
  if (parts.length === 8 && parts[1] === "portfolios" && parts[6] === "plans") {
    const m = /^(general|single\.[A-Za-z0-9_-]+)\.r(\d+)\.json$/.exec(parts[7] ?? "")
    if (m) return { form: "portfolio", run: parts[0], model: parts[3], arm: parts[2], deck: m[1], round: Number(m[2]) }
  }
  if (parts.length === 3 && parts[0] === "plans") {
    const m = /^(cand|single)\.d(\d+)\.json$/.exec(parts[2] ?? "")
    if (m) return { form: "candidates-ab", run: "plans", model: parts[1], arm: m[1], deck: `d${m[2]}`, round: 0 }
  }
  if (parts.length >= 2 && parts[parts.length - 2] === "plans") {
    const m = /^(.+)\.r(\d+)\.json$/.exec(parts[parts.length - 1] ?? "")
    if (m) {
      return {
        form: "flat-plans",
        run: parts.slice(0, -2).join("/") || "plans",
        model: "(unknown)",
        arm: "(flat)",
        deck: m[1],
        round: Number(m[2]),
      }
    }
  }
  if (parts.length === 5) {
    const m = /^([^/@]+)@r(\d+)__vs__(.+)$/.exec(parts[1] ?? "")
    const side = /^plan\.side(\d+)\.json$/.exec(parts[4] ?? "")
    if (m && side) return { form: "baseline", run: parts[0], model: m[1], arm: m[3], deck: `${parts[2]}/${parts[3]}`, round: Number(m[2]) }
  }
  return null
}

export function bucketKey(b: Bucket | null): string {
  return b === null ? "unbucketed" : `${b.form}|${b.run}|${b.model}|${b.arm}|${b.deck}|r${b.round}`
}
