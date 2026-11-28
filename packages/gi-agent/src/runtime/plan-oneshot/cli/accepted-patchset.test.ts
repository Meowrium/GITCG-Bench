// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * accepted-patchset 测试：accepted 原子提交的**独立 sidecar**（P1-7 复核 2）。
 *
 * 覆盖：
 * - 路径约定（portfolio 目录内 / 单树点式 sidecar）；
 * - 载荷 = 最近一次记录置顶 + 全部 `patchSets`，含 `useCandidateOps` / `candidateOpsSha256` /
 *   merged planId / 审计整包绑定；
 * - 原子写入（临时文件 + rename，无残留 `.tmp`）；
 * - salvage 独立性：在**同一目录**里另写 reflection/plan 不会改变 sidecar 内容；
 * - 空记录拒绝（不接受"空 sidecar"冒充 accepted 记录）。
 */

import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { AtomicPatchSetRecord } from "../plan-patch.js"
import {
  ACCEPTED_PATCHSET_FILE_NAME,
  ACCEPTED_PATCHSET_SCHEMA,
  acceptedPatchSetPathFor,
  acceptedPatchSetSidecarOf,
  writeAcceptedPatchSetSidecar,
} from "./accepted-patchset.js"

const DIRS: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "accepted-patchset-"))
  DIRS.push(dir)
  return dir
}
afterEach(() => {
  // 测试不清理目录（只读断言；临时目录由系统回收），但保持列表可追踪
  DIRS.length = 0
})

function recordOf(over: Partial<AtomicPatchSetRecord> = {}): AtomicPatchSetRecord {
  return {
    patchSetId: "patchset-0123456789abcdef",
    planId: "34aa6907a07c",
    basePlanId: "dd4e7337bba8",
    opsCount: 31,
    ...over,
  }
}

const BINDING = {
  sha256: "a".repeat(64),
  planId: "34aa6907a07c",
  parentPlanId: "dd4e7337bba8",
  diffSummary: { opening: 23, rules: 314 },
  opsSha256: "b".repeat(64),
  predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.3, keyThreats: [] },
}

describe("acceptedPatchSetPathFor：路径约定", () => {
  it("单树 = <out>.accepted-patchset.json；portfolio = <out dir>/accepted-patchset.json", () => {
    expect(acceptedPatchSetPathFor("out/reflect.r1.json", false)).toBe("out/reflect.r1.json.accepted-patchset.json")
    expect(acceptedPatchSetPathFor("out/portfolio", true)).toBe(join("out/portfolio", ACCEPTED_PATCHSET_FILE_NAME))
  })
})

describe("acceptedPatchSetSidecarOf：载荷形状", () => {
  it("最近一次记录放顶层；全部记录进 patchSets；useCandidateOps / opsSha / binding 保留", () => {
    const sidecar = acceptedPatchSetSidecarOf({
      records: [recordOf(), recordOf({ patchSetId: "patchset-fedcba9876543210", planId: "2106a021b7b7", layer: "single:A", useCandidateOps: true, candidateOpsSha256: "c".repeat(64) })],
      binding: BINDING,
    })
    expect(sidecar.schema).toBe(ACCEPTED_PATCHSET_SCHEMA)
    expect(sidecar.patchSetId).toBe("patchset-fedcba9876543210")
    expect(sidecar.planId).toBe("2106a021b7b7")
    expect(sidecar.layer).toBe("single:A")
    expect(sidecar.useCandidateOps).toBe(true)
    expect(sidecar.candidateOpsSha256).toBe("c".repeat(64))
    expect(sidecar.candidatePlanBinding).toEqual(BINDING)
    expect(sidecar.patchSets.map((record) => record.patchSetId)).toEqual(["patchset-0123456789abcdef", "patchset-fedcba9876543210"])
  })

  it("空记录 ⇒ 抛错（不接受空 accepted 记录）", () => {
    expect(() => acceptedPatchSetSidecarOf({ records: [] })).toThrow(/at least one/)
  })
})

describe("writeAcceptedPatchSetSidecar：原子写 + salvage 独立", () => {
  it("写入后读回一致、无 .tmp 残留；同目录再写 reflection/plan 不改 sidecar", async () => {
    const dir = tempDir()
    const out = join(dir, "reflect.r1.json")
    const path = acceptedPatchSetPathFor(out, false)
    const sidecar = acceptedPatchSetSidecarOf({ records: [recordOf({ useCandidateOps: true, candidateOpsSha256: "d".repeat(64) })], binding: BINDING })
    await writeAcceptedPatchSetSidecar(path, sidecar)
    expect(existsSync(path)).toBe(true)
    expect(existsSync(`${path}.tmp`)).toBe(false)
    const before = readFileSync(path, "utf-8")
    expect(JSON.parse(before)).toMatchObject({ schema: ACCEPTED_PATCHSET_SCHEMA, patchSetId: "patchset-0123456789abcdef", useCandidateOps: true })
    // 模拟 salvage 落盘：同目录写 final 计划与 reflection（甚至覆盖同名主产物），sidecar 不受影响。
    writeFileSync(out, JSON.stringify({ salvaged: true }))
    writeFileSync(join(dir, "reflect.reflection.json"), JSON.stringify({ patchSets: [] }))
    expect(readFileSync(path, "utf-8")).toBe(before)
  })

  it("同路径重写 = 用最新完整载荷替换（载荷本身含全部记录）", async () => {
    const dir = tempDir()
    const path = acceptedPatchSetPathFor(join(dir, "reflect.r2.json"), false)
    await writeAcceptedPatchSetSidecar(path, acceptedPatchSetSidecarOf({ records: [recordOf()] }))
    await writeAcceptedPatchSetSidecar(path, acceptedPatchSetSidecarOf({ records: [recordOf(), recordOf({ patchSetId: "patchset-next", planId: "ffffffffffff" })] }))
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { patchSetId: string; patchSets: unknown[] }
    expect(parsed.patchSetId).toBe("patchset-next")
    expect(parsed.patchSets).toHaveLength(2)
  })
})
