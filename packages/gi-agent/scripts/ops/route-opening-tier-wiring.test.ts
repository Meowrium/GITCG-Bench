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
 * 两个人类实验编排器的**分层接线**单测（不跑对局、不写盘）：
 *
 * 1. 缺省 `--tier` = 旧单阶段（null）：默认路径的参数面逐字段不变；
 * 2. `--tier=T0|T1|T2|T3` 接线到 CliArgs，`--stage/--phase/--unit/--config` 与旧行为一致；
 * 3. 非法 tier / 未知参数在开跑前抛错（fail-fast 入口）。
 *
 * 文件顶部 import 即验证被 import 时不执行 CLI main（`isMainModule` 闸）。
 */

import { describe, expect, it } from "vitest"
import { parseArgs as parseCompositeArgs } from "./route-opening-composite-human-20261103.js"
import { parseArgs as parseHypothesesArgs } from "./route-opening-human-hypotheses-20261103.js"

const PARSERS = [
  ["route-opening-human-hypotheses-20261103", parseHypothesesArgs],
  ["route-opening-composite-human-20261103", parseCompositeArgs],
] as const

describe("两个编排器的 --tier 接线", () => {
  for (const [name, parseArgs] of PARSERS) {
    describe(name, () => {
      it("缺省 --tier = 旧单阶段（null），stage/phase/dryRun 缺省不变", () => {
        const args = parseArgs(["--stage=verify", "--dry-run"])
        expect(args.tier).toBeNull()
        expect(args.stage).toBe("verify")
        expect(args.phase).toBeNull()
        expect(args.dryRun).toBe(true)
        expect(args.unit).toBeNull()
      })

      it("--tier=T0..T3 全部可解析，且与 --stage/--phase/--unit 共存", () => {
        for (const tier of ["T0", "T1", "T2", "T3"] as const) {
          const args = parseArgs(["--stage=run", "--phase=confirmation", "--unit=A", `--tier=${tier}`])
          expect(args.tier).toBe(tier)
          expect(args.stage).toBe("run")
          expect(args.phase).toBe("confirmation")
          expect(args.unit).toBe("A")
          expect(args.dryRun).toBe(false)
        }
      })

      it("非法 tier 在解析期抛错（不进入任何校验/对局）", () => {
        expect(() => parseArgs(["--tier=T4"])).toThrow(/--tier 只接受 T0\|T1\|T2\|T3/)
        expect(() => parseArgs(["--tier=t1"])).toThrow(/--tier 只接受/)
      })

      it("未知参数仍按旧行为抛错", () => {
        expect(() => parseArgs(["--nope"])).toThrow(/未知参数/)
      })
    })
  }
})
