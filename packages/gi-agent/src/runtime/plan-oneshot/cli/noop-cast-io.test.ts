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
 * noop-cast run 目录读取层的单测：
 * ① 纯对齐 `alignNoopCastActions`（lean sigHash / full stateSignature、同哈希 FIFO、
 *    非 action 跳过、末快照无 after、window 3 钳制、空输入）；
 * ② 逐局视角 `perspectiveSideOf`（trace.side 优先 = ndne2.ts 修正口径；缺失回落 --side）；
 * ③ `loadNoopCastRun` 的退化路径（目录不存在抛错 / 无 game-* ⇒ 告警 + 零样本）；
 * ④ 接线测试：package.json 注册 `plan:noop-stats`、CLI 用共享装载点与渲染器、
 *    run 目录解析复用 chain-stats-io 的 `listGameDirs` / `traceFileNameOf`；
 * ⑤ L1-7 接线测试：读取层不做 actionCase 预筛——调和 / 换人行带差分流出，由判据侧
 *    `classifyNoopCastAction` 分流（否则这两类动作在报表里整体消失）。
 */

import { describe, expect, it } from "vitest"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sigHashOf } from "../trace.js"
import { alignNoopCastActions, loadNoopCastRun, perspectiveSideOf } from "./noop-cast-io.js"

const HERE = fileURLToPath(new URL(".", import.meta.url))
const PKG_ROOT = join(HERE, "..", "..", "..", "..")

function action(hash?: string, signature?: string): { method: string; sigHash?: string; stateSignature?: string } {
  return {
    method: "action",
    ...(hash !== undefined ? { sigHash: hash } : {}),
    ...(signature !== undefined ? { stateSignature: signature } : {}),
  }
}

describe("alignNoopCastActions（纯对齐）", () => {
  it("lean：按 sigHash 对齐，before = 该快照，after = 下标 + window", () => {
    const h = ["aa", "bb", "cc", "dd", "ee"]
    const { aligned, unmatched } = alignNoopCastActions([action("bb"), action("cc")], h, 1)
    expect(unmatched).toBe(0)
    expect(aligned).toEqual([
      { entryIndex: 0, beforeIndex: 1, afterIndex: 2 },
      { entryIndex: 1, beforeIndex: 2, afterIndex: 3 },
    ])
  })

  it("同哈希重复快照按 FIFO 消费（不重复用同一快照）", () => {
    const h = ["aa", "aa", "bb"]
    const { aligned } = alignNoopCastActions([action("aa"), action("aa")], h, 1)
    expect(aligned.map((a) => a.beforeIndex)).toEqual([0, 1])
  })

  it("full trace（无 sigHash，只有 stateSignature）就地取哈希后同口径对齐", () => {
    const sig = '{"phase":"action"}'
    const { aligned, unmatched } = alignNoopCastActions([action(undefined, sig)], [sigHashOf(sig), "zz"], 1)
    expect(unmatched).toBe(0)
    expect(aligned).toEqual([{ entryIndex: 0, beforeIndex: 0, afterIndex: 1 }])
  })

  it("非 action 条目跳过且不计入 unmatched；无签名 / 无同哈希快照 / 末快照无 after 计入 unmatched", () => {
    const h = ["aa", "bb"]
    const result = alignNoopCastActions([
      { method: "chooseActive" },
      { method: "action" },
      action("zz"),
      action("aa"),
      action("bb"),
    ], h, 1)
    // action("aa") 对齐；action("bb") 是末快照（无 after）；其余 3 个 action 不可对齐；chooseActive 不计
    expect(result.aligned).toEqual([{ entryIndex: 3, beforeIndex: 0, afterIndex: 1 }])
    expect(result.unmatched).toBe(3)
  })

  it("window 3：after 取下标 +3，超出末快照则钳制到末快照", () => {
    const h = ["aa", "bb", "cc", "dd", "ee"]
    const { aligned } = alignNoopCastActions([action("aa"), action("cc")], h, 3)
    expect(aligned).toEqual([
      { entryIndex: 0, beforeIndex: 0, afterIndex: 3 },
      { entryIndex: 1, beforeIndex: 2, afterIndex: 4 },
    ])
  })

  it("空输入退化：空条目 / 空快照都不抛错", () => {
    expect(alignNoopCastActions([], [], 1)).toEqual({ aligned: [], unmatched: 0 })
    expect(alignNoopCastActions([action("aa")], [], 1)).toEqual({ aligned: [], unmatched: 1 })
  })
})

describe("perspectiveSideOf（逐局视角铁律）", () => {
  it("trace.side 合法（0/1）时优先，覆盖 --side（镜像配对下 --side 只选文件）", () => {
    expect(perspectiveSideOf(0, 0)).toBe(0)
    expect(perspectiveSideOf(1, 0)).toBe(1)
    expect(perspectiveSideOf(0, 1)).toBe(0)
    expect(perspectiveSideOf(1, 1)).toBe(1)
  })

  it("trace.side 缺失 / 非法（旧产物）⇒ 回落 --side", () => {
    expect(perspectiveSideOf(undefined, 1)).toBe(1)
    expect(perspectiveSideOf(null, 0)).toBe(0)
    expect(perspectiveSideOf("1", 0)).toBe(0)
    expect(perspectiveSideOf(2, 1)).toBe(1)
  })
})

describe("loadNoopCastRun（只读 run 目录）", () => {
  it("目录不存在 / 空目录 ⇒ 抛错（不是静默零样本）", async () => {
    await expect(loadNoopCastRun(join(tmpdir(), "noop-cast-run-does-not-exist-xyz"), 0))
      .rejects.toThrow(/run 目录/)
    const empty = await mkdtemp(join(tmpdir(), "noop-cast-empty-"))
    try {
      await expect(loadNoopCastRun(empty, 0)).rejects.toThrow(/run 目录不存在或为空/)
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  })

  it("有目录但无 game-* ⇒ 零样本 + 告警（不抛错）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "noop-cast-nogame-"))
    try {
      await writeFile(join(dir, "summary.json"), "{}", "utf-8")
      const input = await loadNoopCastRun(dir, 0)
      expect(input.games).toEqual([])
      expect(input.side).toBe(0)
      expect(input.window).toBe(1)
      expect(input.perspective).toBe("per-trace")
      expect(input.mirroredGames).toBe(0)
      expect(input.warnings.some((w) => w.includes("无 game-*"))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("--window 透传（缺省 1）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "noop-cast-window-"))
    try {
      await writeFile(join(dir, "summary.json"), "{}", "utf-8")
      expect((await loadNoopCastRun(dir, 0, { window: 3 })).window).toBe(3)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("接线测试（源码级；防「写了但没接」）", () => {
  it("package.json 注册 plan:noop-stats 且 CLI 源文件存在", async () => {
    const pkg = await readFile(join(PKG_ROOT, "package.json"), "utf-8")
    expect(pkg).toContain('"plan:noop-stats": "gnx src/runtime/plan-oneshot/cli/run-plan-noop-stats.ts"')
    const cli = await readFile(join(HERE, "run-plan-noop-stats.ts"), "utf-8")
    expect(cli).toContain("loadNoopCastRun(args.runDir, args.side, { window: args.window })")
    expect(cli).toContain("aggregateNoopCasts({")
    expect(cli).toContain("renderNoopCastMarkdown(report)")
  })

  it("run 目录解析复用 chain-stats-io 的 listGameDirs / traceFileNameOf（不另写枚举）", async () => {
    const io = await readFile(join(HERE, "noop-cast-io.ts"), "utf-8")
    expect(io).toContain('import { listGameDirs, traceFileNameOf } from "./chain-stats-io.js"')
    expect(io).toContain("await listGameDirs(runDir)")
    expect(io).toContain("traceFileNameOf(fileSide)")
    const chainIo = await readFile(join(HERE, "chain-stats-io.ts"), "utf-8")
    expect(chainIo).toContain("export async function listGameDirs")
  })

  it("读取层不做 actionCase 预筛：非 useSkill 行（调和 / 换人）带差分交给判据侧分类（L1-7）", async () => {
    const io = await readFile(join(HERE, "noop-cast-io.ts"), "utf-8")
    // 行里带 actionCase（判据侧 classifyNoopCastAction 据此分流）
    expect(io).toContain('actionCase: entry.chosen?.actionCase ?? "?"')
    // 差分对全部已对齐 action 行计算（不只 useSkill）
    expect(io).toContain("...noopCastDeltasOf(views[beforeIndex], views[afterIndex], side),")
    // 读取层不得自带 useSkill 判据（否则调和 / 换人在报表里消失）
    expect(io).not.toContain("NOOP_CAST_SKILL_ACTION")
    expect(io).not.toContain('"useSkill"')
  })
})
