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
 * Uniform Random 参照验收（无需引擎：直接喂一份规范化动作表）。
 *
 * 覆盖：均匀概率、冻结种子抽样可复现、分布覆盖全部保留根、族名不领取搜索族标签、
 * 歧义键不进保留根、空表退化（不产生伪造分数）。
 */

import { describe, expect, it } from "vitest"
import type { CanonicalActionTable, CanonicalActionEntry } from "../action-identity/index.js"
import { legalActionHashOfEntries } from "../action-identity/index.js"
import {
  RANDOM_REFERENCE_FAMILY,
  UNIFORM_RANDOM_IMPLEMENTATION,
} from "../references/shared.js"
import { UNIFORM_RANDOM_REFERENCE_VERSION, runRandomReference } from "../references/random.js"

function entry(actionKey: string, originalIndex: number, ambiguous = false): CanonicalActionEntry {
  return {
    actionKey,
    readableIdentityJson: `{"actionKey":${JSON.stringify(actionKey)}}`,
    identity: {} as never,
    crossDeterminizationKey: `sbx1|${actionKey}`,
    originalIndex,
    ambiguous,
  }
}

function tableOf(entries: CanonicalActionEntry[]): CanonicalActionTable {
  const sorted = entries.slice().sort((a, b) => (a.actionKey < b.actionKey ? -1 : a.actionKey > b.actionKey ? 1 : 0))
  const ambiguousActionKeys = sorted.filter((e) => e.ambiguous).map((e) => e.actionKey)
  return {
    schemaVersion: "search-behavior-legal-actions/1",
    entries: sorted,
    actionKeys: sorted.map((e) => e.actionKey),
    eligibleActionKeys: sorted.filter((e) => !e.ambiguous).map((e) => e.actionKey),
    ambiguousActionKeys,
    duplicates: [],
    failedOriginalIndices: [],
    legalActionHash: legalActionHashOfEntries(sorted),
    diagnostics: [],
  }
}

const STATE = {} as never

describe("Uniform Random 参照", () => {
  it("在保留根上均匀分布，且不写未保留的键", async () => {
    const table = tableOf([entry("k1", 0), entry("k2", 1), entry("k3", 2), entry("kamb", 3, true)])
    const out = await runRandomReference({
      stateId: "s1",
      state: STATE,
      who: 0,
      config: { searchSeed: 7 },
      context: { actions: [], table },
    })
    expect(out.referenceFamily).toBe(RANDOM_REFERENCE_FAMILY)
    expect(out.implementationName).toBe(UNIFORM_RANDOM_IMPLEMENTATION)
    expect(out.implementationVersion).toBe(UNIFORM_RANDOM_REFERENCE_VERSION)
    expect(out.scoreKind).toBe("probability")
    expect(out.eligibleActionKeys).toEqual(["k1", "k2", "k3"])
    expect(Object.keys(out.scores).sort()).toEqual(["k1", "k2", "k3"])
    for (const score of Object.values(out.scores)) expect(score).toBeCloseTo(1 / 3, 12)
    expect(out.scoreCoverage).toBe(1)
    expect(out.validForPrimary).toBe(true)
    // 歧义键既不在保留根，也不在分数里。
    expect(out.scores.kamb).toBeUndefined()
    expect(out.legalActionKeys).toContain("kamb")
  })

  it("同一冻结种子给出同一抽样；不同种子可在多个键之间变化", async () => {
    const table = tableOf([entry("a", 0), entry("b", 1), entry("c", 2), entry("d", 3)])
    const context = { actions: [], table }
    const first = await runRandomReference({ stateId: "s", state: STATE, who: 0, config: { searchSeed: 42 }, context })
    const again = await runRandomReference({ stateId: "s", state: STATE, who: 0, config: { searchSeed: 42 }, context })
    expect(again.drawnActionKey).toBe(first.drawnActionKey)
    expect(again.drawnIndex).toBe(first.drawnIndex)
    expect(again.configHash).toBe(first.configHash)

    const drawn = new Set<string | null>()
    for (let seed = 0; seed < 32; seed++) {
      const out = await runRandomReference({ stateId: "s", state: STATE, who: 0, config: { searchSeed: seed }, context })
      drawn.add(out.drawnActionKey)
    }
    // 32 个种子至少抽到两个不同动作（否则抽样退化成常量）。
    expect(drawn.size).toBeGreaterThan(1)
  })

  it("同一状态的 Top-1 预测属 保留根，并落在 tieActionKeys 内", async () => {
    const table = tableOf([entry("x", 0), entry("y", 1)])
    const out = await runRandomReference({
      stateId: "s",
      state: STATE,
      who: 1,
      config: { searchSeed: 3 },
      context: { actions: [], table },
    })
    expect(out.referenceActionKey).not.toBeNull()
    expect(out.eligibleActionKeys).toContain(out.referenceActionKey as string)
    // 均匀分布 ⇒ 全部规则可用动作同分，并列集合 = 全体（不是抽样那一个）。
    // 抽样结果只作诊断（`drawnActionKey`），不冒充唯一预测：DECISION §7/§10 的
    // 并列集合必须由参照自己的有效分数 + 冻结容差决定。
    expect(out.tieActionKeys).toEqual([...out.eligibleActionKeys].sort())
    expect(out.tieActionKeys).toContain(out.referenceActionKey!)
    expect(out.requestedBudget.samples).toBe(1)
    expect(out.actualBudget.evaluations).toBe(0)
    expect(out.actualBudget.engineTransitions).toBe(0)
  })

  it("空保留根：不产生伪造分数，且不可用于主指标", async () => {
    const table = tableOf([entry("only-ambiguous", 0, true)])
    const out = await runRandomReference({
      stateId: "s",
      state: STATE,
      who: 0,
      config: { searchSeed: 1 },
      context: { actions: [], table },
    })
    expect(out.eligibleActionKeys).toEqual([])
    expect(out.scores).toEqual({})
    expect(out.referenceActionKey).toBeNull()
    expect(out.scoreCoverage).toBe(0)
    expect(out.validForPrimary).toBe(false)
    expect(out.invalidReasons).toContain("no-eligible-actions")
  })

  it("非整数搜索种子直接抛（batch-fatal 配置错误）", async () => {
    const table = tableOf([entry("k", 0)])
    await expect(
      runRandomReference({
        stateId: "s",
        state: STATE,
        who: 0,
        config: { searchSeed: 1.5 },
        context: { actions: [], table },
      }),
    ).rejects.toThrow(/integer searchSeed/)
  })
})
