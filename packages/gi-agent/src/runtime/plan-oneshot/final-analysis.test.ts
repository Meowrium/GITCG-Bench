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
 * final-analysis/1 窄测试：H 只用于预注册最终分析；基于 H 改计划/选模型/调参即 consumed
 * 并要求新 H；访问记录只追加；公开算法不得写成秘密。
 */

import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import type { SeedPoolsV1 } from "./seed-pools.js"
import {
  FINAL_ANALYSIS_DISCLOSURE,
  createFinalAnalysisRecord,
  parseFinalAnalysisRecord,
  recordFinalAnalysisAccess,
  recordHeldoutBasedDecision,
  validateFinalAnalysisAgainstSeedPools,
  validateFinalAnalysisRecord,
  validateFinalAnalysisRegistry,
  writeFinalAnalysisRecord,
  type FinalAnalysisRecordV1,
} from "./final-analysis.js"

const FROZEN_AT = "2026-11-04T00:00:00.000Z"
const PREREG_AT = "2026-11-04T01:00:00.000Z"

function poolConfig(): SeedPoolsV1 {
  return {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: FROZEN_AT,
    pools: [
      {
        id: "H1",
        role: "heldout",
        round: null,
        rawSeeds: [9001, 9002],
        derivedSeeds: [deriveGameSeeds(9001), deriveGameSeeds(9002)],
        visibleArtifacts: [],
      },
    ],
    rotation: [],
  }
}

function recordOf(overrides: Partial<FinalAnalysisRecordV1> = {}): FinalAnalysisRecordV1 {
  return {
    ...createFinalAnalysisRecord({
      analysisId: "final-1",
      heldoutPoolId: "H1",
      deriveVersion: 1,
      heldoutFrozenAt: FROZEN_AT,
      preregisteredAt: PREREG_AT,
      preregistered: {
        question: "冻结 plan r 在 H 上的样本外读数",
        planIds: ["plan-r3"],
        models: ["model-a"],
        analysis: "frozen-plan-rerun（E_r vs V_r）",
        decisionRule: "区间跨 0 则不下过拟合结论",
      },
      visibleArtifacts: ["heldout/summary.json", "heldout/game-9001.json"],
    }),
    ...overrides,
  }
}

describe("final-analysis/1 记录", () => {
  it("创建后未消费；解析 round-trip；公开性声明齐全", () => {
    const record = recordOf()
    expect(record.consumed).toBe(false)
    expect(validateFinalAnalysisRecord(record)).toEqual([])
    const parsed = parseFinalAnalysisRecord(JSON.parse(JSON.stringify(record)) as unknown)
    expect(parsed.errors).toEqual([])
    expect(parsed.record?.analysisId).toBe("final-1")
    expect(record.disclosure.algorithmPublic).toBe(true)
    expect(record.disclosure.secrecy).toBe("access-control-only")
    expect(FINAL_ANALYSIS_DISCLOSURE.note).toMatch(/不是密码学秘密/)
  })

  it("预注册早于 H 冻结 ⇒ 拒绝（时间顺序是口径的一部分）", () => {
    const wrong = recordOf({ preregisteredAt: "2026-10-01T00:00:00.000Z" })
    expect(validateFinalAnalysisRecord(wrong).join("\n")).toMatch(/不能早于 heldoutFrozenAt/)
  })

  it("访问记录只追加；未预注册产物不得读", () => {
    const accessed = recordFinalAnalysisAccess(recordOf(), {
      at: "2026-11-04T02:00:00.000Z",
      artifacts: ["heldout/summary.json"],
    })
    expect(accessed.accesses).toHaveLength(1)
    expect(accessed.accesses[0]!.kind).toBe("access")
    expect(accessed.consumed).toBe(false)
    expect(() =>
      recordFinalAnalysisAccess(accessed, {
        at: "2026-11-04T02:10:00.000Z",
        artifacts: ["heldout/other.json"],
      }),
    ).toThrow(/未在预注册 visibleArtifacts 中列出/)
    expect(() =>
      recordFinalAnalysisAccess(recordOf(), {
        at: "2026-11-04T00:30:00.000Z",
        artifacts: ["heldout/summary.json"],
      }),
    ).toThrow(/早于预注册时点/)
  })

  it("基于 H 改计划 ⇒ consumed + requiredNewHeldout；此后访问/再次消费都拒绝", () => {
    const accessed = recordFinalAnalysisAccess(recordOf(), {
      at: "2026-11-04T02:00:00.000Z",
      artifacts: ["heldout/summary.json"],
    })
    const consumed = recordHeldoutBasedDecision(accessed, {
      at: "2026-11-04T03:00:00.000Z",
      changes: ["plan", "params"],
      reason: "看完 H 区间后改了计划参数并决定继续实验",
    })
    expect(consumed.consumed).toBe(true)
    expect(consumed.requiredNewHeldout).toBe(true)
    expect(consumed.consumedAt).toBe("2026-11-04T03:00:00.000Z")
    expect(validateFinalAnalysisRecord(consumed)).toEqual([])
    expect(() =>
      recordFinalAnalysisAccess(consumed, {
        at: "2026-11-04T04:00:00.000Z",
        artifacts: ["heldout/summary.json"],
      }),
    ).toThrow(/已消费.*需要新 H/)
    expect(() =>
      recordHeldoutBasedDecision(consumed, {
        at: "2026-11-04T04:00:00.000Z",
        changes: ["model"],
        reason: "再选一次模型",
      }),
    ).toThrow(/已消费/)
  })

  it("没有 H 访问就记“基于 H 的改动” ⇒ 拒绝", () => {
    expect(() =>
      recordHeldoutBasedDecision(recordOf(), {
        at: "2026-11-04T02:00:00.000Z",
        changes: ["plan"],
        reason: "未读 H",
      }),
    ).toThrow(/尚未读取任何 H 产物/)
  })

  it("consumption 必须有 changes；空的 changes 拒绝", () => {
    const accessed = recordFinalAnalysisAccess(recordOf(), {
      at: "2026-11-04T02:00:00.000Z",
      artifacts: ["heldout/summary.json"],
    })
    expect(() =>
      recordHeldoutBasedDecision(accessed, {
        at: "2026-11-04T03:00:00.000Z",
        changes: [],
        reason: "无改动",
      }),
    ).toThrow(/至少列出一种 changes/)
  })

  it("H consumed 后同一 H 不得再开第二次最终分析（需要新 H）", () => {
    const first = recordHeldoutBasedDecision(
      recordFinalAnalysisAccess(recordOf(), {
        at: "2026-11-04T02:00:00.000Z",
        artifacts: ["heldout/summary.json"],
      }),
      { at: "2026-11-04T03:00:00.000Z", changes: ["model"], reason: "选模型" },
    )
    const second = recordOf({
      analysisId: "final-2",
      preregisteredAt: "2026-11-05T00:00:00.000Z",
    })
    const errors = validateFinalAnalysisRegistry([first, second]).join("\n")
    expect(errors).toMatch(/复用了已消费的 H 池 H1/)
    expect(errors).toMatch(/需要新 H/)

    const pending = validateFinalAnalysisRegistry([recordOf(), recordOf({ analysisId: "final-3" })])
    expect(pending.join("\n")).toMatch(/同一 H 只允许一条预注册最终分析记录/)
  })

  it("与 seed-pools 对账：H 池角色/版本/冻结时点必须一致", () => {
    expect(validateFinalAnalysisAgainstSeedPools(recordOf(), poolConfig())).toEqual([])
    const wrongRole = recordOf({ heldoutPoolId: "V1" })
    expect(validateFinalAnalysisAgainstSeedPools(wrongRole, {
      ...poolConfig(),
      pools: [
        ...poolConfig().pools,
        {
          id: "V1",
          role: "rating",
          round: 1,
          rawSeeds: [2001],
          derivedSeeds: [deriveGameSeeds(2001)],
          visibleArtifacts: [],
        },
      ],
    }).join("\n")).toMatch(/只能引用 heldout 池/)
    expect(
      validateFinalAnalysisAgainstSeedPools(recordOf({ deriveVersion: 9 }), poolConfig()).join("\n"),
    ).toMatch(/deriveVersion/)
    expect(
      validateFinalAnalysisAgainstSeedPools(recordOf({ heldoutFrozenAt: "2026-01-01T00:00:00.000Z" }), poolConfig()).join("\n"),
    ).toMatch(/heldoutFrozenAt/)
  })

  it("dry-run 只返回计划路径，不写盘；写入后文件可解析", () => {
    const dir = mkdtempSync(join(tmpdir(), "final-analysis-"))
    try {
      const path = join(dir, "final-1.json")
      const dry = writeFinalAnalysisRecord(path, recordOf(), { dryRun: true })
      expect(dry.written).toBe(false)
      expect(existsSync(path)).toBe(false)
      const written = writeFinalAnalysisRecord(path, recordOf())
      expect(written.written).toBe(true)
      const parsed = parseFinalAnalysisRecord(JSON.parse(readFileSync(path, "utf-8")) as unknown)
      expect(parsed.errors).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
