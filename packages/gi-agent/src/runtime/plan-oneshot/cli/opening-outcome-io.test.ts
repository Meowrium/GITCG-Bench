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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * P0-3（2026-11-03）只读复算测试：用**既有** B 复合候选臂的产物复算
 * `energyAtRoundEnd` / `burstRound` 读数，不跑对局、不写任何文件。
 *
 * 口径来源 = `docs/records/proposed/architecture/2026-11-03-strategy-discovery-pipeline.md`
 * 的 P0-3 证据段：B 候选臂 16 局里 7 局在 R2 内出现过 3 能（角色 1209），而 R2 内
 * 技能 12093 的使用仍是 0/16；报告另记"夜兰只在 R4 开大 2 次"。
 *
 * 本文件只读 `output/route-opening-composite-human-20261103/`，且断言 README/REPORT
 * 字节在读取前后不变（"不改真实报告"）。产物目录缺失时整组 skip（不伪造数据）。
 */

import { describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { burstTargetOfPlan, loadOpeningOutcomeRun } from "./opening-outcome-io.js"

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")
const EXPERIMENT_DIR = resolve(PKG_DIR, "output/route-opening-composite-human-20261103")
const RUN_DIR = join(
  EXPERIMENT_DIR,
  "units/B/opening-probe/attempt-1/runs/frozen-2106a021b7b7",
)
const REPORT_FILES = [join(EXPERIMENT_DIR, "RUN-REPORT.md"), join(EXPERIMENT_DIR, "RUN-REPORT.json")]
const hasArtifact = existsSync(RUN_DIR) && REPORT_FILES.every((p) => existsSync(p))

describe.skipIf(!hasArtifact)("只读复算 B 复合候选臂的通用爆发读数（P0-3）", () => {
  it("从计划自身爆发规则派生目标：1209 / 12093（非硬编码）", () => {
    const target = burstTargetOfPlan({
      rules: [
        {
          when: [
            { field: "round", op: "<=", value: 2 },
            { field: "self.active.defId", op: "==", value: 1209 },
          ],
          then: { action_case: "useSkill", skill_type: "burst", skill_def_id: 12093 },
        },
      ],
    })
    expect(target).toEqual({ characterDefId: 1209, burstSkillId: 12093 })
    // 没有声明爆发角色的 plan ⇒ null（不猜）
    expect(burstTargetOfPlan({ rules: [{ when: [], then: { action_case: "useSkill" } }] })).toBeNull()
    expect(burstTargetOfPlan(null)).toBeNull()
  })

  it("energyAtRoundEnd(2) = 7/16，R2 内开大 = 0/16，且报告文件逐字节不变", async () => {
    const before = REPORT_FILES.map((p) => readFileSync(p))
    const run = await loadOpeningOutcomeRun(RUN_DIR, { side: 0 })
    const after = REPORT_FILES.map((p) => readFileSync(p))

    // 只读：真实报告的字节不变（本测试只打开文件读，不回写）
    expect(after.map((b) => b.length)).toEqual(before.map((b) => b.length))
    expect(after.every((b, i) => b.equals(before[i] as Buffer))).toBe(true)

    expect(run.burstTarget).toEqual({ characterDefId: 1209, burstSkillId: 12093 })
    expect(run.games).toHaveLength(16)

    // 每局末快照的 1209 能量（键 2 = R2）；16 局都到达 R2
    const atR2 = run.games.map((g) => g.row.mechanics.energyAtRoundEnd?.[2] ?? null)
    expect(atR2.filter((v) => v === null)).toHaveLength(0)
    const reached3 = atR2.filter((v) => v !== null && v >= 3).length
    expect(reached3).toBe(7)

    // R2 内真的放出爆发 = 0/16（与报告一致；burstRound 只在 R4 出现 2 局）
    const burstByT2 = run.games.filter((g) => {
      const r = g.row.mechanics.burstRound
      return r !== null && r !== undefined && r <= 2
    }).length
    expect(burstByT2).toBe(0)
    expect(run.games.filter((g) => g.row.mechanics.burstRound === 4)).toHaveLength(2)
  })
})
