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
 * cross-compare — 排查线一 A3：逐张牌比较静态目标分类与实测候选 target 集合。
 *
 * 读 A1 的 `line1/card-target-census.json` 与 A2 的 `line1/candidate-census-card.json`，
 * 按每条日志自己的 gv 分组比较（静态分类也按同一版本取）。
 *
 * 判据（口径写进 FINDINGS）：
 * - 相等 = 静态分类给出的目标值域与实测候选出现的 target 类别一致：
 *   - no-per-target：实测候选的 targets 全空；
 *   - per-self-character / all-self-characters：实测 target 全为角色实体；
 *   - specified-query：实测 target 全为非角色实体（召唤物 / 支援 / 状态）。
 * - 不一致分三类：`static-none-observed-some`（静态判无、实测有）、
 *   `static-some-observed-none`（静态有、实测全空）、`static-kind-mismatch`（类别不符）。
 * - 另有 `board-dependent` 标记：同一张牌在部分暂停点 targets 为空、部分非空
 *   （支援区满时的顶替目标就是这种形态）。它不单独算不一致，但逐条列出。
 *
 * 用法：
 *   pnpm exec gnx scripts/audit/capability-gaps/cross-compare.ts
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"

interface StaticCard {
  defId: number
  name: string
  entityType: string
  targetClass: string
  queries: string[]
  usesTargetsReference: boolean
}

interface StaticVersion {
  gameVersion: string
  cards: StaticCard[]
}

interface ObservedCard {
  defId: number
  candidates: number
  withTargets: number
  emptyTargets: number
  targetDefIds: number[]
  targetKinds: string[]
  distinctTargetSets: { targets: number[]; count: number }[]
}

interface Verdict {
  gv: string
  defId: number
  name: string
  entityType: string
  targetClass: string
  queries: string[]
  candidates: number
  withTargets: number
  emptyTargets: number
  targetDefIds: number[]
  targetKinds: string[]
  distinctSetCount: number
  boardDependent: boolean
  verdict: "equal" | "static-none-observed-some" | "static-some-observed-none" | "static-kind-mismatch"
}

const CHARACTER_CLASSES = new Set(["per-self-character", "all-self-characters"])
// `all-self-characters` 只为兼容 2026-10-23 之前生成的旧 JSON；新的 card-target-census
// 已把这类牌（查询对象是我方角色、效果读 `e.targets[0]`）并入 `per-self-character`，不再产出该类。

function main(): void {
  const { values } = parseArgs({
    options: {
      static: { type: "string", default: "output/capability-gap-audit-20261023/line1/card-target-census.json" },
      observed: { type: "string", default: "output/capability-gap-audit-20261023/line1/candidate-census-card.json" },
      out: { type: "string", default: "output/capability-gap-audit-20261023/line1/target-cross-compare.json" },
    },
    strict: true,
  })
  const staticDoc = JSON.parse(readFileSync(resolve(values.static ?? ""), "utf-8")) as { versions: StaticVersion[] }
  const observedDoc = JSON.parse(readFileSync(resolve(values.observed ?? ""), "utf-8")) as {
    sampling: unknown
    byVersionCards?: Record<string, ObservedCard[]>
  }
  const observedByVersion = observedDoc.byVersionCards ?? {}

  const verdicts: Verdict[] = []
  const staticOnly: Record<string, number[]> = {}
  for (const version of staticDoc.versions) {
    const gv = version.gameVersion
    const observed = new Map<number, ObservedCard>()
    for (const card of observedByVersion[gv] ?? []) observed.set(card.defId, card)
    const seen = new Set<number>()
    for (const card of version.cards) {
      const obs = observed.get(card.defId)
      if (obs === undefined) {
        const list = staticOnly[gv] ?? []
        list.push(card.defId)
        staticOnly[gv] = list
        continue
      }
      seen.add(card.defId)
      // 旧产物把角色写成 entity:character（CharacterDefinition.type 存在），这里统一回 character
      const kinds = new Set(obs.targetKinds.map((k) => (k === "entity:character" ? "character" : k)))
      let verdict: Verdict["verdict"] = "equal"
      if (card.targetClass === "no-per-target") {
        if (obs.withTargets > 0) verdict = "static-none-observed-some"
      } else if (obs.withTargets === 0) {
        verdict = "static-some-observed-none"
      } else if (CHARACTER_CLASSES.has(card.targetClass)) {
        if ([...kinds].some((k) => k !== "character")) verdict = "static-kind-mismatch"
      } else if (card.targetClass === "specified-query") {
        if ([...kinds].every((k) => k === "character")) verdict = "static-kind-mismatch"
      }
      verdicts.push({
        gv,
        defId: card.defId,
        name: card.name,
        entityType: card.entityType,
        targetClass: card.targetClass,
        queries: card.queries,
        candidates: obs.candidates,
        withTargets: obs.withTargets,
        emptyTargets: obs.emptyTargets,
        targetDefIds: obs.targetDefIds,
        targetKinds: obs.targetKinds,
        distinctSetCount: obs.distinctTargetSets.length,
        boardDependent: obs.withTargets > 0 && obs.emptyTargets > 0,
        verdict,
      })
    }
  }

  const byGv = new Map<string, Verdict[]>()
  for (const v of verdicts) byGv.set(v.gv, [...(byGv.get(v.gv) ?? []), v])

  console.log("== 逐版本：相等 / 不一致 ==")
  for (const [gv, list] of [...byGv.entries()].sort()) {
    const equal = list.filter((v) => v.verdict === "equal").length
    const diff = list.filter((v) => v.verdict !== "equal")
    const boardDep = list.filter((v) => v.boardDependent).length
    console.log(`\n${gv}: 观察到 ${list.length} 张，相等 ${equal}，不等 ${diff.length}，目标随场面变化 ${boardDep}`)
    for (const v of diff.sort((a, b) => a.defId - b.defId)) {
      console.log(
        `  ${v.defId} ${v.name} [${v.targetClass}] ${v.verdict} ` +
          `cand=${v.candidates} with=${v.withTargets} empty=${v.emptyTargets} ` +
          `kinds=${JSON.stringify(v.targetKinds)} defIds=${JSON.stringify(v.targetDefIds)}`,
      )
    }
    const bd = list.filter((v) => v.boardDependent).sort((a, b) => a.defId - b.defId)
    if (bd.length > 0) {
      console.log(`  目标随场面变化（部分暂停点有空 target）：`)
      for (const v of bd.slice(0, 12)) {
        console.log(`    ${v.defId} ${v.name} [${v.targetClass}] cand=${v.candidates} with=${v.withTargets} empty=${v.emptyTargets}`)
      }
    }
  }
  const allStaticOnly = Object.values(staticOnly).reduce((s, x) => s + x.length, 0)
  console.log(`\n静态有目标来源但本次抽样未出现（记未测）：${allStaticOnly}`)

  const outPath = resolve(values.out ?? "")
  mkdirSync(resolve(outPath, ".."), { recursive: true })
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        sampling: (observedDoc as { sampling?: unknown }).sampling ?? null,
        counts: Object.fromEntries(
          [...byGv.entries()].sort().map(([gv, list]) => [
            gv,
            {
              observed: list.length,
              equal: list.filter((v) => v.verdict === "equal").length,
              unequal: list.filter((v) => v.verdict !== "equal").length,
              boardDependent: list.filter((v) => v.boardDependent).length,
              staticOnly: staticOnly[gv]?.length ?? 0,
            },
          ]),
        ),
        verdicts,
        staticOnly,
      },
      null,
      2,
    ),
  )
  console.log(`写入 ${outPath}`)
}

main()
