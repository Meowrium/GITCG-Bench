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
 * opening-phase-freeze 单测（纯函数、零 IO、零对局）：
 *
 * 1. 候选身份摘要确定、字段任一变化即变化；复合候选把冻结计划文件 sha 纳入身份；
 * 2. 冻结记录 schema 解析 / 身份自洽 / 篡改拒绝；
 * 3. 确认期只读记录：预注册字节、候选身份、复合候选文件 sha、叶级 diff、实际探索种子
 *    任何一项与记录不符都报错——**同时改当前 prereg 与 config 不会互相抵消**；
 * 4. 冻结后新增探索种子 ⇒ 拒绝（冻结必须早于确认运行）。
 */

import { describe, expect, it } from "vitest"
import {
  OPENING_PHASE_FREEZE_SCHEMA,
  openingPhaseCandidateIdentitySha256Of,
  openingPhaseFreezeMismatchErrorsOf,
  openingPhaseFreezeRecordOf,
  openingPhasePlanDiffSha256Of,
  parseOpeningPhaseFreezeRecord,
  stableJsonOf,
  writeOpeningPhaseFreezeRecordAtomically,
  type OpeningPhaseFreezeWriteDeps,
  type OpeningPhaseFreezeRecord,
  type OpeningPhaseFrozenCandidate,
} from "./opening-phase-freeze.js"

const PREREG_SHA = "1".repeat(64)
const PREREG_SHA_2 = "2".repeat(64)
const FROZEN_PLAN_SHA = "3".repeat(64)
const FROZEN_PLAN_SHA_2 = "4".repeat(64)
const DIFF_SHA = "5".repeat(64)
const DIFF_SHA_2 = "6".repeat(64)

function singleField(over: Partial<Omit<OpeningPhaseFrozenCandidate, "identitySha256">> = {}): OpeningPhaseFrozenCandidate {
  const base = { kind: "single-field" as const, planId: "plan-1", section: "chooseActive", defId: 2203, ...over }
  return { ...base, identitySha256: openingPhaseCandidateIdentitySha256Of(base) }
}

function composite(over: Partial<Omit<OpeningPhaseFrozenCandidate, "identitySha256">> = {}): OpeningPhaseFrozenCandidate {
  const base = {
    kind: "composite-plan" as const,
    planId: "plan-2",
    section: "chooseActive",
    defId: 1104,
    frozenPlanFile: "output/exp/frozen/A.json",
    frozenPlanSha256: FROZEN_PLAN_SHA,
    parentPlanId: "plan-1",
    diffSha256: DIFF_SHA,
    diffLeafCount: 12,
    diffSummary: { opening: 3, rules: 9 },
    ...over,
  }
  return { ...base, identitySha256: openingPhaseCandidateIdentitySha256Of(base) }
}

function recordOf(over: Partial<Omit<OpeningPhaseFreezeRecord, "schema" | "phase">> = {}): OpeningPhaseFreezeRecord {
  return openingPhaseFreezeRecordOf({
    experimentId: "exp-1",
    unitId: "A",
    preregFile: "output/exp/prereg/A.json",
    preregSha256: PREREG_SHA,
    explorationSeeds: [970000, 970001],
    explorationSeedsAll: over.explorationSeedsAll ?? [970000, 970001],
    explorationSources: ["phase-runs/A.0.json"],
    candidate: over.candidate ?? singleField(),
    frozenAt: "2026-11-03T12:00:00.000Z",
    ...(over.preregFile === undefined ? {} : { preregFile: over.preregFile }),
    ...(over.preregSha256 === undefined ? {} : { preregSha256: over.preregSha256 }),
    ...(over.explorationSeeds === undefined ? {} : { explorationSeeds: over.explorationSeeds }),
    ...(over.explorationSources === undefined ? {} : { explorationSources: over.explorationSources }),
  })
}

describe("候选身份与 diff 摘要", () => {
  it("候选身份确定；planId/section/defId/kind 任一变化即变化", () => {
    const base = { kind: "single-field" as const, planId: "plan-1", section: "chooseActive", defId: 2203 }
    const id = openingPhaseCandidateIdentitySha256Of(base)
    expect(id).toBe(openingPhaseCandidateIdentitySha256Of({ ...base }))
    expect(openingPhaseCandidateIdentitySha256Of({ ...base, planId: "plan-2" })).not.toBe(id)
    expect(openingPhaseCandidateIdentitySha256Of({ ...base, section: "mulligan" })).not.toBe(id)
    expect(openingPhaseCandidateIdentitySha256Of({ ...base, defId: 1209 })).not.toBe(id)
    expect(openingPhaseCandidateIdentitySha256Of({ ...base, kind: "composite-plan" })).not.toBe(id)
  })

  it("复合候选身份包含冻结计划文件 sha；单字段忽略该字段（未给）", () => {
    const base = {
      kind: "composite-plan" as const,
      planId: "plan-2",
      section: "chooseActive",
      defId: 1104,
      frozenPlanSha256: FROZEN_PLAN_SHA,
    }
    expect(openingPhaseCandidateIdentitySha256Of(base))
      .not.toBe(openingPhaseCandidateIdentitySha256Of({ ...base, frozenPlanSha256: FROZEN_PLAN_SHA_2 }))
    const single = { kind: "single-field" as const, planId: "plan-1", section: "chooseActive", defId: 2203 }
    expect(openingPhaseCandidateIdentitySha256Of(single))
      .toBe(openingPhaseCandidateIdentitySha256Of({ ...single, frozenPlanSha256: "9".repeat(64) }))
  })

  it("diff 摘要对叶级内容敏感（顺序无关，内容变化即变）", () => {
    const diff = [
      { path: "opening.chooseActive[0]", before: "a", after: "b" },
      { path: "rules[0].when", before: 1, after: 2 },
    ]
    expect(openingPhasePlanDiffSha256Of(diff)).toBe(openingPhasePlanDiffSha256Of([...diff].reverse()))
    expect(openingPhasePlanDiffSha256Of(diff)).not.toBe(openingPhasePlanDiffSha256Of([diff[0]!]))
    expect(stableJsonOf({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
  })
})

describe("冻结记录解析", () => {
  it("合法记录逐字段往返；builder 的探索来源去重排序", () => {
    const raw = recordOf()
    const parsed = parseOpeningPhaseFreezeRecord(JSON.parse(JSON.stringify(raw)))
    expect(parsed.errors).toEqual([])
    expect(parsed.record).toEqual(raw)
    expect(raw.schema).toBe(OPENING_PHASE_FREEZE_SCHEMA)
    expect(raw.explorationSeeds).toEqual([970000, 970001])
    const withSources = recordOf({ explorationSources: ["b.json", "a.json", "b.json"] })
    expect(withSources.explorationSources).toEqual(["a.json", "b.json"])
  })

  it("schema / phase / sha / 候选字段不合法都拒绝", () => {
    expect(parseOpeningPhaseFreezeRecord("nope").record).toBeNull()
    expect(parseOpeningPhaseFreezeRecord({ ...recordOf(), schema: "x" }).errors.join(" ")).toContain("schema")
    expect(parseOpeningPhaseFreezeRecord({ ...recordOf(), phase: "exploration" }).errors.join(" ")).toContain("phase")
    expect(parseOpeningPhaseFreezeRecord({ ...recordOf(), preregSha256: "xyz" }).errors.join(" ")).toContain("preregSha256")
    expect(parseOpeningPhaseFreezeRecord({ ...recordOf(), frozenAt: "not-a-date" }).errors.join(" ")).toContain("frozenAt")
    expect(parseOpeningPhaseFreezeRecord({ ...recordOf(), explorationSeeds: [1.5] }).errors.join(" ")).toContain("explorationSeeds")
    const badComposite = recordOf({ candidate: { ...composite(), frozenPlanSha256: undefined } as unknown as OpeningPhaseFrozenCandidate })
    expect(parseOpeningPhaseFreezeRecord(badComposite).record).toBeNull()
  })

  it("记录被改（identitySha256 与内容不符）⇒ 拒绝（等于没有冻结）", () => {
    const raw = recordOf()
    const tampered = { ...raw, candidate: { ...raw.candidate, defId: 1305 } }
    const parsed = parseOpeningPhaseFreezeRecord(tampered)
    expect(parsed.record).toBeNull()
    expect(parsed.errors.join(" ")).toContain("identitySha256")
  })
})

describe("确认期 × 冻结记录（只读记录，不比较两个当前值）", () => {
  it("全部一致 ⇒ 零错误", () => {
    const record = recordOf()
    expect(openingPhaseFreezeMismatchErrorsOf(record, {
      preregSha256: PREREG_SHA,
      candidate: singleField(),
      explorationSeeds: [970000, 970001],
      explorationSeedsAll: [970000, 970001],
    })).toEqual([])
  })

  it("同时改当前预注册与配置（prereg 字节 + 候选身份一起变）⇒ 两条都报，不会互相抵消", () => {
    const record = recordOf()
    const errors = openingPhaseFreezeMismatchErrorsOf(record, {
      preregSha256: PREREG_SHA_2,
      candidate: singleField({ planId: "plan-9", defId: 1305 }),
      explorationSeeds: [970000, 970001],
      explorationSeedsAll: [970000, 970001],
    })
    const joined = errors.join("\n")
    expect(joined).toContain("预注册在冻结后被改动")
    expect(joined).toContain("候选身份在冻结后被改动")
    expect(joined).toContain("同时改 prereg 与 config 也一样拒绝")
  })

  it("当前预注册读不出 ⇒ 拒绝", () => {
    expect(openingPhaseFreezeMismatchErrorsOf(recordOf(), {
      preregSha256: null,
      candidate: singleField(),
      explorationSeeds: [],
      explorationSeedsAll: [],
    }).join(" ")).toContain("读不出当前预注册")
  })

  it("复合候选：冻结文件 sha / 叶级 diff 任一变化 ⇒ 拒绝（真实文件 sha + diff 锚定）", () => {
    const record = recordOf({ candidate: composite() })
    const changedFile = composite({ frozenPlanSha256: FROZEN_PLAN_SHA_2 })
    expect(openingPhaseFreezeMismatchErrorsOf(record, {
      preregSha256: PREREG_SHA,
      candidate: changedFile,
      explorationSeeds: [970000, 970001],
      explorationSeedsAll: [970000, 970001],
    }).join(" ")).toContain("候选计划文件在冻结后被改动")
    const changedDiff = composite({ diffSha256: DIFF_SHA_2, diffLeafCount: 13 })
    const diffErrors = openingPhaseFreezeMismatchErrorsOf(record, {
      preregSha256: PREREG_SHA,
      candidate: changedDiff,
      explorationSeeds: [970000, 970001],
      explorationSeedsAll: [970000, 970001],
    }).join("\n")
    expect(diffErrors).toContain("叶级 diff 在冻结后被改动")
    expect(diffErrors).toContain("diff 叶数在冻结后被改动")
  })

  it("冻结后仍有探索运行（新增实际种子）⇒ 拒绝；产物缺记录里的种子也拒绝", () => {
    const record = recordOf()
    expect(openingPhaseFreezeMismatchErrorsOf(record, {
      preregSha256: PREREG_SHA,
      candidate: singleField(),
      explorationSeeds: [970000, 970001, 970002],
      explorationSeedsAll: [970000, 970001, 970002],
    }).join(" ")).toContain("冻结后仍有探索运行")
    expect(openingPhaseFreezeMismatchErrorsOf(record, {
      preregSha256: PREREG_SHA,
      candidate: singleField(),
      explorationSeeds: [970000],
      explorationSeedsAll: [970000],
    }).join(" ")).toContain("缺少冻结记录里的种子")
    // 别的 unit 在冻结后新增探索种子（本 unit 声明不变）也拒绝
    expect(openingPhaseFreezeMismatchErrorsOf(record, {
      preregSha256: PREREG_SHA,
      candidate: singleField(),
      explorationSeeds: [970000, 970001],
      explorationSeedsAll: [970000, 970001, 970100],
    }).join(" ")).toContain("全实验探索种子")
    // 顺序不同不算改动
    expect(openingPhaseFreezeMismatchErrorsOf(record, {
      preregSha256: PREREG_SHA,
      candidate: singleField(),
      explorationSeeds: [970001, 970000],
      explorationSeedsAll: [970001, 970000],
    })).toEqual([])
  })
})

describe("冻结记录原子写（tmp + rename）", () => {
  function memoryDeps(overrides: Partial<OpeningPhaseFreezeWriteDeps> = {}): {
    files: Map<string, string>
    deps: OpeningPhaseFreezeWriteDeps
  } {
    const files = new Map<string, string>()
    const deps: OpeningPhaseFreezeWriteDeps = {
      writeFileSync: (path, data) => {
        files.set(path, data)
      },
      renameSync: (from, to) => {
        const data = files.get(from)
        if (data === undefined) throw new Error(`missing temp ${from}`)
        files.set(to, data)
        files.delete(from)
      },
      removeTemporaryFile: (path) => {
        files.delete(path)
      },
      ...overrides,
    }
    return { files, deps }
  }

  const finalPath = "output/exp/phase-freeze/A.json"

  it("成功：先写 tmp 再 rename，终文件有完整内容、无残留 tmp", () => {
    const { files, deps } = memoryDeps()
    writeOpeningPhaseFreezeRecordAtomically(finalPath, recordOf(), deps)
    expect(files.has(finalPath)).toBe(true)
    expect([...files.keys()].filter((key) => key.includes(".tmp-"))).toEqual([])
    const parsed = parseOpeningPhaseFreezeRecord(JSON.parse(files.get(finalPath) as string))
    expect(parsed.record).not.toBeNull()
  })

  it("写 tmp 失败：抛错、终文件不存在、无残留 tmp（不会留下半份终文件）", () => {
    const { files, deps } = memoryDeps({
      writeFileSync: (path) => {
        // 模拟写到一半失败
        files.set(path, "{\"schema\":\"opening-phase-freeze/1\"")
        throw new Error("disk full")
      },
    })
    expect(() => writeOpeningPhaseFreezeRecordAtomically(finalPath, recordOf(), deps)).toThrow(/disk full/)
    expect(files.has(finalPath)).toBe(false)
    expect([...files.keys()].filter((key) => key.includes(".tmp-"))).toEqual([])
  })

  it("rename 失败：清理 tmp、终文件不存在（无需人工删除恢复）", () => {
    const { files, deps } = memoryDeps({
      renameSync: () => {
        throw new Error("rename denied")
      },
    })
    expect(() => writeOpeningPhaseFreezeRecordAtomically(finalPath, recordOf(), deps)).toThrow(/rename denied/)
    expect(files.has(finalPath)).toBe(false)
    expect([...files.keys()].filter((key) => key.includes(".tmp-"))).toEqual([])
  })
})
