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
 * cf-claim 的**装配层**：run 目录 + 座位 + GameData → cf-claim 的求值上下文。
 * 纯判据在 ../cf-claim.ts，本文件只有 IO 与缓存。
 *
 * `at` 两种形态：`<game>#<seq>`（单组，取 groups[0]）与 `<label>/<game>#<seq>`（多组）。
 * 解析 = 该局对齐底座里找 `entry.seq` 的 action 决策点（loadAlignedGameInput）；找不到 ⇒ null
 * （cf-claim 记 no-target，不猜状态）。读盘/解析异常一律吞成 null（断言不阻断纪律）。
 */

import { join } from "node:path"
import type { GameData, GameState } from "@gi-tcg/core"
import { loadAlignedGameInput } from "../../../evaluation/plan-eval/eval-game.js"
import { getCachedLegalActionsWithMeta } from "../../adapters/legal-actions-cache.js"
import { SimAdapter } from "../../adapters/sim-adapter.js"
import type { CfEngine, CfSide } from "../cf-simulate.js"
import {
  evaluateCounterfactualClaim,
  formatCfClaimNote,
  type CfClaimContext,
  type CfClaimEval,
} from "../cf-claim.js"

/** 一个证据组：多组时 label 是 `at` 的前缀 */
export interface CfClaimRunGroup {
  label: string
  dir: string
}

export interface CfClaimIoOptions {
  groups: readonly CfClaimRunGroup[]
  side: CfSide
  gameData: GameData
  /** 单局 trace 文件名（portfolio single 层等）；缺省 plan_trace.json */
  traceFileName?: string
}

interface CfPointIndex {
  bySeq: Map<number, { state: GameState; side: CfSide }>
}

function parseAt(at: string, groups: readonly CfClaimRunGroup[]): { group: CfClaimRunGroup; game: string; seq: number } | null {
  const hashAt = at.lastIndexOf("#")
  if (hashAt <= 0) return null
  const seq = Number(at.slice(hashAt + 1))
  if (!Number.isInteger(seq) || seq < 0) return null
  const pointer = at.slice(0, hashAt)
  const slashAt = pointer.indexOf("/")
  if (slashAt > 0) {
    const group = groups.find((entry) => entry.label === pointer.slice(0, slashAt))
    return group === undefined ? null : { group, game: pointer.slice(slashAt + 1), seq }
  }
  const first = groups[0]
  return first === undefined ? null : { group: first, game: pointer, seq }
}

/** 装配求值上下文（按 dir+game 缓存整局底座：一局只读一次盘） */
export function createCfClaimContext(options: CfClaimIoOptions): CfClaimContext {
  const cache = new Map<string, Promise<CfPointIndex | null>>()
  const pointsOf = (group: CfClaimRunGroup, game: string): Promise<CfPointIndex | null> => {
    const key = group.dir + "|" + game
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const promise = (async (): Promise<CfPointIndex | null> => {
      try {
        const aligned = await loadAlignedGameInput(
          join(group.dir, game),
          options.traceFileName === undefined ? undefined : { traceFileName: options.traceFileName },
        )
        const bySeq = new Map<number, { state: GameState; side: CfSide }>()
        for (const pair of aligned.pairs) bySeq.set(pair.entry.seq, { state: pair.state, side: aligned.side })
        return { bySeq }
      } catch {
        return null
      }
    })()
    cache.set(key, promise)
    return promise
  }

  const sim = new SimAdapter(options.gameData)
  const engine: CfEngine = {
    legalActions: (state) => sim.legalActions(state),
    allActions: async (state) => (await getCachedLegalActionsWithMeta(state)).full,
    step: (state, actionIndex, actions) => sim.step(state, actionIndex, actions),
  }

  return {
    side: options.side,
    engine,
    resolvePoint: async (at: string) => {
      // 说明：at 的两种形态见文件头；解析失败一律 null（cf-claim 记 no-target）。
      const parsed = parseAt(at, options.groups)
      if (parsed === null) return null
      const index = await pointsOf(parsed.group, parsed.game)
      return index?.bySeq.get(parsed.seq) ?? null
    },
  }
}

/**
 * reflect 的一条 patch 断言 → 回注后缀 + 读数（**可单测的装配边界**）。
 *
 * 这是 `run-plan-reflect.ts` 合并处唯一调用的入口：把「patch 里带没带 counterfactualClaim、
 * 用哪个 run 目录/座位/GameData 裁决、回注什么文本」从 CLI 的 main() 里抽出来，好让
 * 「一条带 counterfactualClaim 的 patch 真的产生回注行 + 非零计数」可被端到端断言
 * （run-plan-reflect.ts 顶层 `await main()` 不可 import，这是本仓既有的接线测试先例）。
 *
 * 纪律：任何异常都落 `unparsable` 桶（断言不阻断合并，也不静默丢断言）。
 */
export interface CfClaimPatchSuffix {
  /** 追加到 statsNote 的后缀（无断言 ⇒ 空串） */
  suffix: string
  /** 本次读数（无断言 ⇒ undefined；调用方据此决定要不要写 counters） */
  evaluation?: CfClaimEval
}

export async function cfClaimPatchSuffixOf(input: {
  /** patch 命令里的 counterfactualClaim（undefined = 本条 patch 没有断言） */
  claim: unknown
  groups: readonly CfClaimRunGroup[]
  side: CfSide
  /** 懒取 GameData（reflect 侧版本校验后才取数） */
  loadGameData: () => Promise<GameData>
}): Promise<CfClaimPatchSuffix> {
  if (input.claim === undefined) return { suffix: "" }
  let evaluation: CfClaimEval
  try {
    if (input.groups.length === 0) {
      evaluation = { status: "no-target", hits: [], misses: [], reason: "本 run 没有 run 目录（无法定位决策点）" }
    } else {
      const gameData = await input.loadGameData()
      evaluation = await evaluateCounterfactualClaim(
        input.claim,
        createCfClaimContext({ groups: input.groups, side: input.side, gameData }),
      )
    }
  } catch (e) {
    evaluation = {
      status: "unparsable",
      hits: [],
      misses: [],
      reason: "求值装配异常：" + (e instanceof Error ? e.message : String(e)),
    }
  }
  const note = formatCfClaimNote([evaluation])
  return { suffix: note === "" ? "" : "\n\n" + note, evaluation }
}
