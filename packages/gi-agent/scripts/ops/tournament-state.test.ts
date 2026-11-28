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
 * P1（2026-11-05）：state 跨进程锁 + done 合并 + 失败协调的回归测试。
 * 两个独立 TournamentState 实例（模拟两个 model-tournament invocation）交错保存，
 * 后保存者不得覆盖先保存者的 done；成功 key 清除历史失败；配置身份不一致拒绝写入；
 * stale lock 可窃取、活锁超时可诊断。
 */

import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  clearFailure,
  isDone,
  loadState,
  markDone,
  recordFailure,
  saveState,
  type TournamentFailure,
  type TournamentState,
} from "./tournament-state.js"

async function withRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "tournament-state-"))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function failureOf(key: string, at: string, error = "boom"): TournamentFailure {
  return { key, subcommand: "evolve", error, at }
}

describe("state 并发保存（P1）", () => {
  it("两个实例交错保存时 done 按 key 合并，后者不覆盖前者", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const configPath = "output/exp/tournament.json"
      const a = await loadState(path, configPath)
      const b = await loadState(path, configPath)

      markDone(a, "battle|r0|v4.0|A@r0__vs__B@r0|0-vs-0")
      await saveState(path, a)

      markDone(b, "author|A|v4.0|general|0")
      await saveState(path, b)

      // b 是后保存者：它的内存快照没有 a 的 battle key，但合并必须保留
      const disk = JSON.parse(await readFile(path, "utf-8")) as TournamentState
      expect(disk.done["battle|r0|v4.0|A@r0__vs__B@r0|0-vs-0"]).toBe(true)
      expect(disk.done["author|A|v4.0|general|0"]).toBe(true)

      // 保存后 b 的内存对象也回写了合并结果——后续 isDone 能看到 a 的完成
      expect(isDone(b, "battle|r0|v4.0|A@r0__vs__B@r0|0-vs-0")).toBe(true)
    })
  })

  it("成功 key 清除历史失败：后保存的 markDone 覆盖先保存的 recordFailure", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const configPath = "output/exp/tournament.json"
      const a = await loadState(path, configPath)
      const b = await loadState(path, configPath)
      const key = "battle|r1|v4.0|A@r1__vs__B@r1|1-vs-1"

      recordFailure(a, key, "battle", "engine timeout")
      await saveState(path, a)

      markDone(b, key)
      await saveState(path, b)

      const disk = JSON.parse(await readFile(path, "utf-8")) as TournamentState
      expect(disk.done[key]).toBe(true)
      expect(disk.failures.some((failure) => failure.key === key)).toBe(false)
    })
  })

  it("同一 key 的失败按时间取较新者，且不越过 done", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const configPath = "output/exp/tournament.json"
      const a = await loadState(path, configPath)
      const b = await loadState(path, configPath)
      const key = "evolve|A|v4.0|0|r1"

      a.failures = [{ key, subcommand: "evolve", error: "old", at: "2026-01-01T00:00:00.000Z" }]
      await saveState(path, a)
      b.failures = [{ key, subcommand: "evolve", error: "new", at: "2026-01-02T00:00:00.000Z" }]
      await saveState(path, b)

      const disk = JSON.parse(await readFile(path, "utf-8")) as TournamentState
      expect(disk.failures.filter((failure) => failure.key === key)).toHaveLength(1)
      expect(disk.failures.find((failure) => failure.key === key)?.error).toBe("new")
    })
  })

  it("配置身份不一致时拒绝合并写入（不同实验不得共用 state.json）", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const a = await loadState(path, "output/exp-a/tournament.json")
      markDone(a, "author|A|v4.0|general|0")
      await saveState(path, a)

      const b = await loadState(path, "output/exp-b/tournament.json")
      // loadState 读到的磁盘 configPath 属于 exp-a；显式改成 exp-b 模拟误用
      b.configPath = "output/exp-b/tournament.json"
      await expect(saveState(path, b)).rejects.toThrow(/配置身份不一致/)
    })
  })

  it("stale lock 可被窃取并继续写入（前一个持锁进程异常退出）", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const lockPath = `${path}.lock`
      await writeFile(lockPath, JSON.stringify({ pid: 999999, at: "2000-01-01T00:00:00.000Z" }))
      const old = new Date(Date.now() - 10 * 60_000)
      await utimes(lockPath, old, old)

      const state = await loadState(path, "output/exp/tournament.json")
      markDone(state, "author|A|v4.0|general|0")
      await saveState(path, state, { staleMs: 1_000, timeoutMs: 5_000, pollMs: 5 })

      const disk = JSON.parse(await readFile(path, "utf-8")) as TournamentState
      expect(disk.done["author|A|v4.0|general|0"]).toBe(true)
    })
  })

  it("活锁等待超时给出可诊断错误（锁持有者信息）", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const lockPath = `${path}.lock`
      await writeFile(lockPath, JSON.stringify({ pid: 12345, host: "test", at: new Date().toISOString() }))
      const state = await loadState(path, "output/exp/tournament.json")
      markDone(state, "author|A|v4.0|general|0")
      await expect(saveState(path, state, { timeoutMs: 80, pollMs: 5 })).rejects.toThrow(/state 锁等待超时.*12345/)
    })
  })

  it("clearFailure 只清指定 key，不影响其他失败，并写 tombstone", async () => {
    const state = await loadState(join(tmpdir(), `never-${Date.now()}.json`), "cfg")
    recordFailure(state, "generation|r1", "evolve", "incomplete")
    recordFailure(state, "generation|r2", "evolve", "incomplete")
    clearFailure(state, "generation|r1")
    expect(state.failures.map((failure) => failure.key)).toEqual(["generation|r2"])
    expect(state.failureClearAt?.["generation|r1"]).toBeDefined()
    expect(state.failureClearAt?.["generation|r2"]).toBeUndefined()
  })
})

describe("失败清除的持久化 tombstone（真实 save/load 回归）", () => {
  it("清除 generation|r1 后保存并重载：r1 不复活、r2 保留；再次落盘仍不复活", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const configPath = "output/exp/tournament.json"
      const seeded = await loadState(path, configPath)
      seeded.failures = [
        failureOf("generation|r1", "2026-01-01T00:00:00.000Z", "r1 incomplete"),
        failureOf("generation|r2", "2026-01-01T00:00:00.000Z", "r2 incomplete"),
      ]
      await saveState(path, seeded)

      const cleared = await loadState(path, configPath)
      clearFailure(cleared, "generation|r1")
      await saveState(path, cleared)

      const reloaded = await loadState(path, configPath)
      expect(reloaded.failures.map((failure) => failure.key)).toEqual(["generation|r2"])
      const clearAt = reloaded.failureClearAt?.["generation|r1"]
      expect(clearAt).toBeDefined()

      // 后续任意一次普通落盘（其他批次的 saveState）不得让磁盘旧值复活
      await saveState(path, reloaded)
      const again = await loadState(path, configPath)
      expect(again.failures.map((failure) => failure.key)).toEqual(["generation|r2"])
      expect(again.failureClearAt?.["generation|r1"]).toBe(clearAt)
    })
  })

  it("清除后重新 recordFailure 的同 key 新失败必须保留（跨 save/load）", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const configPath = "output/exp/tournament.json"
      const key = "generation|r1"
      const seeded = await loadState(path, configPath)
      seeded.failures = [failureOf(key, "2026-01-01T00:00:00.000Z", "old")]
      await saveState(path, seeded)

      const state = await loadState(path, configPath)
      clearFailure(state, key)
      recordFailure(state, key, "evolve", "new after clear")
      await saveState(path, state)

      const reloaded = await loadState(path, configPath)
      const current = reloaded.failures.find((failure) => failure.key === key)
      expect(current?.error).toBe("new after clear")
      const clearAt = reloaded.failureClearAt?.[key]
      expect(clearAt).toBeDefined()
      // 新失败必须严格晚于 tombstone，才不会被下一次合并误删
      expect(Date.parse(current!.at)).toBeGreaterThan(Date.parse(clearAt!))
    })
  })

  it("清除前载入的旧实例保存旧失败：tombstone 阻止复活（跨实例旧快照）", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const configPath = "output/exp/tournament.json"
      const key = "generation|r1"
      const seeded = await loadState(path, configPath)
      seeded.failures = [failureOf(key, "2026-01-01T00:00:00.000Z", "old")]
      await saveState(path, seeded)

      const stale = await loadState(path, configPath)
      const clearer = await loadState(path, configPath)
      clearFailure(clearer, key)
      await saveState(path, clearer)

      // stale 不知道清除已发生，仍带着旧失败落盘——合并必须用 tombstone 丢弃它
      await saveState(path, stale)
      const reloaded = await loadState(path, configPath)
      expect(reloaded.failures.some((failure) => failure.key === key)).toBe(false)
      expect(stale.failures.some((failure) => failure.key === key)).toBe(false)
    })
  })

  it("时间边界：清除不早于失败则丢弃；清除早于较新失败则保留", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const configPath = "output/exp/tournament.json"
      await writeFile(path, `${JSON.stringify({
        version: 1,
        configPath,
        done: {},
        failures: [
          failureOf("generation|r1", "2026-01-01T00:00:00.000Z", "same instant as clear"),
          failureOf("generation|r2", "2026-01-02T00:00:00.000Z", "newer than clear"),
        ],
        failureClearAt: {
          "generation|r1": "2026-01-01T00:00:00.000Z",
          "generation|r2": "2026-01-01T00:00:00.000Z",
        },
      }, null, 2)}\n`, "utf-8")

      const loaded = await loadState(path, configPath)
      expect(loaded.failures.map((failure) => failure.key)).toEqual(["generation|r2"])

      await saveState(path, loaded)
      const disk = JSON.parse(await readFile(path, "utf-8")) as TournamentState
      expect(disk.failures.map((failure) => failure.key)).toEqual(["generation|r2"])
      expect(disk.failureClearAt?.["generation|r1"]).toBe("2026-01-01T00:00:00.000Z")
    })
  })

  it("旧 version=1 state 无 failureClearAt：可正常读取，保存不凭空新增字段", async () => {
    await withRoot(async (root) => {
      const path = join(root, "state.json")
      const configPath = "output/exp/tournament.json"
      const legacy = {
        version: 1,
        configPath,
        done: { "author|A|v4.0|general|0": true },
        failures: [failureOf("generation|r1", "2026-01-01T00:00:00.000Z", "legacy")],
      }
      await writeFile(path, `${JSON.stringify(legacy, null, 2)}\n`, "utf-8")

      const loaded = await loadState(path, configPath)
      expect(loaded.failureClearAt).toBeUndefined()
      expect(loaded.failures).toEqual(legacy.failures)

      await saveState(path, loaded)
      const disk = JSON.parse(await readFile(path, "utf-8")) as TournamentState & Record<string, unknown>
      expect("failureClearAt" in disk).toBe(false)
      expect(disk.failures).toEqual(legacy.failures)
      expect(disk.done["author|A|v4.0|general|0"]).toBe(true)

      // 旧形状读入后仍可正常清除：写入 tombstone 并立即生效
      clearFailure(loaded, "generation|r1")
      await saveState(path, loaded)
      const reloaded = await loadState(path, configPath)
      expect(reloaded.failures).toEqual([])
      expect(reloaded.failureClearAt?.["generation|r1"]).toBeDefined()
    })
  })
})
