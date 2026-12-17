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
 * 跨进程预算台账的**纯本地**测试（无网络、无模型；只碰临时目录）。
 *
 * 覆盖：初始化/更新/重置与「未初始化不许花」、预留算术（input 上界 + max output + 一次
 * call）、真实 usage 核销与退还、缺 usage 的保守口径、失败/重试/丢弃计数、四类上限
 * （call / token / 人民币 / games）与白名单/单价闸、进程内并发、**真实多进程并发**、
 * 僵尸锁与孤儿预留回收、端点/usage 解析、台账损坏时不静默重置。
 */

import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"

// 真实文件/进程 I/O 的用例在机器高负载下会明显变慢：放宽单测墙钟上限，避免把「慢」判成「错」。
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })
import {
  BUDGET_LEDGER_FILENAME,
  BudgetLedger,
  V3_BUDGET_DIR_ENV,
  budgetDirOf,
  budgetLedgerFromEnv,
  endpointHostOf,
  estimateInputTokensUpperBound,
  resetBudgetLedgerCacheForTests,
  usageFromApi,
  type BudgetConfigInput,
} from "./v3-budget.js"

const run = promisify(execFile)
const createdDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "v3-budget-"))
  createdDirs.push(dir)
  return dir
}

async function init(dir: string, config: BudgetConfigInput = {}, reset?: boolean): Promise<BudgetLedger> {
  return BudgetLedger.init({ dir, ...config, ...(reset === true ? { reset: true } : {}) })
}

/** 测试内读取锁的 owner 元数据（验证「活锁没有被拆」） */
async function readLockOwnerForTest(lockDir: string): Promise<{ token?: string; host?: string; pid?: number } | null> {
  try {
    const raw = await readFile(join(lockDir, "owner.json"), "utf-8")
    return JSON.parse(raw) as { token?: string; host?: string; pid?: number }
  } catch {
    return null
  }
}

afterEach(async () => {
  resetBudgetLedgerCacheForTests()
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const ENDPOINT = "https://api.test.example/v1"
const MODEL = "test-model"

function reserve(ledger: BudgetLedger, over: Partial<Parameters<BudgetLedger["reserveCall"]>[0]> = {}) {
  return ledger.reserveCall({ model: MODEL, endpoint: ENDPOINT, inputText: "hello", maxOutputTokens: 100, ...over })
}

describe("初始化 / 打开 / 环境变量入口", () => {
  it("init 建目录与 ledger.json（version=1，零计数，配置落盘）", { timeout: 60_000 }, async () => {
    const dir = join(await tempDir(), "nested", "budget")
    const ledger = await init(dir, { maxCalls: 5, maxTokens: 1_000 })
    expect(ledger.dir).toContain("budget")
    const raw = JSON.parse(await readFile(join(dir, BUDGET_LEDGER_FILENAME), "utf-8")) as Record<string, unknown>
    expect(raw).toMatchObject({ version: 1 })
    const snapshot = await ledger.snapshot()
    expect(snapshot.config.maxCalls).toBe(5)
    expect(snapshot.config.maxTokens).toBe(1_000)
    expect(snapshot.totals).toMatchObject({ callsReserved: 0, callsSettled: 0, tokensSettled: 0, gamesSettled: 0 })
    expect(snapshot.openCalls).toBe(0)
  })

  it("再次 init 只更新配置、绝不重置计数（且 cap 只能收紧）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const first = await init(dir, { maxCalls: 5 })
    const reserved = await reserve(first)
    expect(reserved.ok).toBe(true)
    if (!reserved.ok) throw new Error(reserved.reason)
    await first.settleCall(reserved.reservationId, { prompt_tokens: 10, completion_tokens: 20 })

    // 收紧（5 -> 3）合法，计数保留
    const tightened = await init(dir, { maxCalls: 3 })
    const snapshot = await tightened.snapshot()
    expect(snapshot.config.maxCalls).toBe(3)
    expect(snapshot.totals.callsSettled).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(30)
    // 放宽（3 -> 10）被拒（硬上限）
    await expect(init(dir, { maxCalls: 10 })).rejects.toThrow(/cannot raise the cap/)
    // 原台账未被破坏
    expect((await tightened.snapshot()).totals.callsSettled).toBe(1)
  })

  it("reset 归档旧台账后从 0 开始", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const first = await init(dir)
    const reserved = await reserve(first)
    if (!reserved.ok) throw new Error(reserved.reason)
    await first.settleCall(reserved.reservationId, { prompt_tokens: 1, completion_tokens: 1 })

    const reset = await init(dir, {}, true)
    const snapshot = await reset.snapshot()
    expect(snapshot.totals.callsSettled).toBe(0)
    const entries = await readFile(join(dir, BUDGET_LEDGER_FILENAME), "utf-8")
    expect(entries).toContain('"version": 1')
    // 归档文件存在（ledger.<ts>.bak.json）
    const { readdir } = await import("node:fs/promises")
    const names = await readdir(dir)
    expect(names.some((name) => name.startsWith("ledger.") && name.endsWith(".bak.json"))).toBe(true)
  })

  it("open 未初始化 ⇒ 明确报错；初始化后可用", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    await expect(BudgetLedger.open(dir)).rejects.toThrow(/not initialized/)
    await init(dir)
    const reopened = await BudgetLedger.open(dir)
    expect((await reopened.snapshot()).config.maxCalls).toBeNull()
  })

  it("未初始化直接 reserve ⇒ 报错（绝不静默放开额度）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = BudgetLedger.bind(dir)
    await expect(reserve(ledger)).rejects.toThrow(/not initialized/)
  })

  it("env 入口：未设置/空串 ⇒ null；设置 ⇒ 绑定该目录并按 dir 缓存", { timeout: 60_000 }, async () => {
    expect(budgetLedgerFromEnv({})).toBeNull()
    expect(budgetLedgerFromEnv({ [V3_BUDGET_DIR_ENV]: "   " })).toBeNull()
    const dir = await tempDir()
    await init(dir)
    const fromEnv = budgetLedgerFromEnv({ [V3_BUDGET_DIR_ENV]: dir })
    expect(fromEnv).not.toBeNull()
    expect(fromEnv!.dir).toBe(dir)
    expect(budgetLedgerFromEnv({ [V3_BUDGET_DIR_ENV]: dir })).toBe(fromEnv)
  })

  it("budgetDirOf 从产物路径派生预算目录", { timeout: 60_000 }, async () => {
    const derived = budgetDirOf(join("x", "run", "plan.json"))
    expect(derived.endsWith(join("run", "v3-budget"))).toBe(true)
  })

  it("非法配置在 init 前就报错（不落盘半成品）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    await expect(init(dir, { maxCalls: 0 })).rejects.toThrow(/positive integer/)
    await expect(init(dir, { maxCny: Number.NaN })).rejects.toThrow(/finite/)
    await expect(init(await tempDir(), { pricing: { m: { inputCnyPerMillionTokens: 1, outputCnyPerMillionTokens: Number.NaN } } })).rejects.toThrow(/pricing/)
  })
})

describe("预留算术（input 上界 + max output + 一次 call）", () => {
  it("tokens = input 上界 + max output；committed/remaining 同步", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCalls: 10, maxTokens: 1_000 })
    const reserved = await reserve(ledger, { inputTokensUpperBound: 200, maxOutputTokens: 300 })
    expect(reserved.ok).toBe(true)
    if (!reserved.ok) throw new Error(reserved.reason)
    expect(reserved.tokens).toBe(500)
    expect(reserved.calls).toBe(1)
    expect(reserved.committed).toEqual({ calls: 1, tokens: 500, cny: 0, games: 0 })
    expect(reserved.remaining).toEqual({ calls: 9, tokens: 500, cny: null, games: null })
  })

  it("input 上界 = UTF-8 字节数 + framing（不是 string.length；中文/emoji 不被低估）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { minInputTokens: 1, chatFramingTokens: 0, framingTokensPerMessage: 0 })
    const ascii = await reserve(ledger, { inputText: "abc", maxOutputTokens: 10 })
    if (!ascii.ok) throw new Error(ascii.reason)
    expect(ascii.tokens).toBe(3 + 10)

    // 中文 1 字 = 3 字节；emoji 1 个 = 4 字节（而 string.length 只算 1 / 2）
    const cjk = await reserve(ledger, { inputText: "中文", maxOutputTokens: 10 })
    if (!cjk.ok) throw new Error(cjk.reason)
    expect(cjk.tokens).toBe(6 + 10)

    const emoji = await reserve(ledger, { inputText: "😀", maxOutputTokens: 10 })
    if (!emoji.ok) throw new Error(emoji.reason)
    expect(emoji.tokens).toBe(4 + 10)

    // 旧参数 inputTokensPerChar 仍生效：与字节上界取 max
    const legacy = await init(await tempDir(), { inputTokensPerChar: 2, minInputTokens: 1, chatFramingTokens: 0, framingTokensPerMessage: 0 })
    const widened = await reserve(legacy, { inputText: "x".repeat(40), maxOutputTokens: 10 })
    if (!widened.ok) throw new Error(widened.reason)
    expect(widened.tokens).toBe(80 + 10)
  })

  it("chat framing 余量：固定 64 + 每消息 16（按 inputMessages 条数计）", { timeout: 60_000 }, async () => {
    const framingLedger = await init(await tempDir(), { minInputTokens: 1 })
    const single = await reserve(framingLedger, { inputMessages: ["abc"], maxOutputTokens: 10 })
    if (!single.ok) throw new Error(single.reason)
    expect(single.tokens).toBe(3 + 64 + 16 + 10)

    const two = await reserve(framingLedger, { inputMessages: ["abc", "de"], maxOutputTokens: 10 })
    if (!two.ok) throw new Error(two.reason)
    expect(two.tokens).toBe(5 + 64 + 2 * 16 + 10)

    // 显式上界优先（不受 framing 影响）
    const explicit = await reserve(framingLedger, { inputTokensUpperBound: 7, maxOutputTokens: 10 })
    if (!explicit.ok) throw new Error(explicit.reason)
    expect(explicit.tokens).toBe(17)
  })

  it("单价存在时预留人民币", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCny: 1, pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } } })
    const reserved = await reserve(ledger, { inputTokensUpperBound: 1_000, maxOutputTokens: 10_000 })
    if (!reserved.ok) throw new Error(reserved.reason)
    // (1000×2 + 10000×8) / 1e6 = 0.082
    expect(reserved.cny).toBeCloseTo(0.082, 6)
    expect(reserved.remaining.cny).toBeCloseTo(0.918, 6)
  })

  it("重试（attempt>0）单独计入 callsRetried，attempt=0 不计", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCalls: 10 })
    const first = await reserve(ledger)
    if (!first.ok) throw new Error(first.reason)
    const retry = await reserve(ledger, { attempt: 1, retryOf: first.reservationId })
    if (!retry.ok) throw new Error(retry.reason)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsReserved).toBe(2)
    expect(snapshot.totals.callsRetried).toBe(1)
  })

  it("非法请求被拒且不改台账", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir)
    for (const bad of [
      { model: "  ", maxOutputTokens: 10 },
      { maxOutputTokens: 0 },
      { maxOutputTokens: 1.5 },
      { inputTokensUpperBound: -1, maxOutputTokens: 10 },
    ]) {
      const refused = await reserve(ledger, bad as never)
      expect(refused.ok).toBe(false)
      if (refused.ok) throw new Error("must refuse")
      expect(refused.reason).toBe("invalid-request")
    }
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsReserved).toBe(0)
    expect(snapshot.openCalls).toBe(0)
  })
})

describe("真实 usage 核销 / 缺 usage 保守 / 失败 / 丢弃", () => {
  it("usage 完整 ⇒ 按实际结算并退还预留差额", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxTokens: 1_000 })
    const reserved = await reserve(ledger, { inputTokensUpperBound: 200, maxOutputTokens: 300 })
    if (!reserved.ok) throw new Error(reserved.reason)
    const settled = await ledger.settleCall(reserved.reservationId, { prompt_tokens: 12, completion_tokens: 34 })
    expect(settled.usageKnown).toBe(true)
    expect(settled.chargedTokens).toBe(46)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsSettled).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(46)
    expect(snapshot.totals.tokensUpperBound).toBe(0)
    expect(snapshot.totals.usageMissing).toBe(0)
    expect(snapshot.openCalls).toBe(0)
    // 退款生效：committed 从 500 降到 46
    expect(snapshot.committed.tokens).toBe(46)
  })

  it("usage 用 input_tokens/output_tokens 形态同样可核销", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir)
    const reserved = await reserve(ledger)
    if (!reserved.ok) throw new Error(reserved.reason)
    const settled = await ledger.settleCall(reserved.reservationId, { input_tokens: 5, output_tokens: 6 })
    expect(settled.usageKnown).toBe(true)
    expect((await ledger.snapshot()).totals.tokensSettled).toBe(11)
  })

  it("缺 usage ⇒ 保守不退（按预留上界计入，usageMissing 计数）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxTokens: 1_000 })
    const reserved = await reserve(ledger, { inputTokensUpperBound: 200, maxOutputTokens: 300 })
    if (!reserved.ok) throw new Error(reserved.reason)
    const settled = await ledger.settleCall(reserved.reservationId, undefined)
    expect(settled.usageKnown).toBe(false)
    expect(settled.chargedTokens).toBe(500)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.usageMissing).toBe(1)
    expect(snapshot.totals.tokensUpperBound).toBe(500)
    expect(snapshot.totals.tokensSettled).toBe(0)
    expect(snapshot.committed.tokens).toBe(500)
  })

  it("usage 只有一侧 token ⇒ 同样走保守口径", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir)
    const reserved = await reserve(ledger, { inputTokensUpperBound: 100, maxOutputTokens: 100 })
    if (!reserved.ok) throw new Error(reserved.reason)
    const settled = await ledger.settleCall(reserved.reservationId, { prompt_tokens: 9 })
    expect(settled.usageKnown).toBe(false)
    expect(settled.chargedTokens).toBe(200)
    expect((await ledger.snapshot()).totals.usageMissing).toBe(1)
  })

  it("失败：callsFailed + 上界保守计入，open 清空", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir)
    const reserved = await reserve(ledger, { inputTokensUpperBound: 50, maxOutputTokens: 50 })
    if (!reserved.ok) throw new Error(reserved.reason)
    const failed = await ledger.failCall(reserved.reservationId, "network reset")
    expect(failed.outcome).toBe("failed")
    expect(failed.chargedTokens).toBe(100)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsFailed).toBe(1)
    expect(snapshot.totals.callsSettled).toBe(0)
    expect(snapshot.totals.tokensUpperBound).toBe(100)
    expect(snapshot.openCalls).toBe(0)
    expect(snapshot.recent.some((event) => event.kind === "failure" && event.reason.includes("network reset"))).toBe(true)
  })

  it("丢弃：有 usage 按实际、无 usage 按上界；callsDiscarded 单独计数", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { pricing: { [MODEL]: { inputCnyPerMillionTokens: 1, outputCnyPerMillionTokens: 2 } } })
    const known = await reserve(ledger, { inputTokensUpperBound: 100, maxOutputTokens: 100 })
    if (!known.ok) throw new Error(known.reason)
    const discardedKnown = await ledger.discardCall(known.reservationId, "empty stream", { prompt_tokens: 10, completion_tokens: 5 })
    expect(discardedKnown.usageKnown).toBe(true)
    expect(discardedKnown.chargedTokens).toBe(15)
    expect(discardedKnown.chargedCny).toBeCloseTo((10 * 1 + 5 * 2) / 1e6, 9)

    const unknown = await reserve(ledger, { inputTokensUpperBound: 100, maxOutputTokens: 100 })
    if (!unknown.ok) throw new Error(unknown.reason)
    const discardedUnknown = await ledger.discardCall(unknown.reservationId, "empty stream (no usage)")
    expect(discardedUnknown.usageKnown).toBe(false)
    expect(discardedUnknown.chargedTokens).toBe(200)

    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsDiscarded).toBe(2)
    expect(snapshot.totals.tokensSettled).toBe(15)
    expect(snapshot.totals.tokensUpperBound).toBe(200)
  })

  it("可选缓存单价：预留仍按全价，明确 hit/miss 分拆才按缓存价结算", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, {
      maxCny: 1,
      pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 } },
    })
    const reserved = await reserve(ledger, { inputTokensUpperBound: 1_000, maxOutputTokens: 1_000 })
    if (!reserved.ok) throw new Error(reserved.reason)
    expect(reserved.cny).toBeCloseTo((1_000 * 2 + 1_000 * 8) / 1e6, 9)
    const settled = await ledger.settleCall(reserved.reservationId, {
      prompt_tokens: 1_000,
      completion_tokens: 1_000,
      prompt_cache_hit_tokens: 750,
      prompt_cache_miss_tokens: 250,
    })
    expect(settled.chargedCny).toBeCloseTo((250 * 2 + 750 * 0.04 + 1_000 * 8) / 1e6, 9)
    expect((await ledger.snapshot()).totals.cnySpent).toBeCloseTo(0.00853, 9)
  })

  it("prompt_tokens_details.cached_tokens 自洽时可结算；非法分拆与未配置缓存价均保守回退", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const pricing = { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 }
    const ledger = await init(dir, { pricing: { [MODEL]: pricing } })
    const cases = [
      { usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 60 } }, cached: true },
      { usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 101 } }, cached: false },
      { usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 70, prompt_cache_miss_tokens: 20 }, cached: false },
      { usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 70 }, cached: false },
    ]
    for (const testCase of cases) {
      const reserved = await reserve(ledger, { inputTokensUpperBound: 100, maxOutputTokens: 10 })
      if (!reserved.ok) throw new Error(reserved.reason)
      const settled = await ledger.settleCall(reserved.reservationId, testCase.usage)
      const expectedRaw = testCase.cached ? (40 * 2 + 60 * 0.04 + 10 * 8) / 1e6 : (100 * 2 + 10 * 8) / 1e6
      const expected = Math.round(expectedRaw * 1e6) / 1e6
      expect(settled.chargedCny).toBe(expected)
    }
    const legacy = await init(await tempDir(), { pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } } })
    const reserved = await reserve(legacy, { inputTokensUpperBound: 100, maxOutputTokens: 10 })
    if (!reserved.ok) throw new Error(reserved.reason)
    const settled = await legacy.settleCall(reserved.reservationId, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 0 })
    expect(settled.chargedCny).toBeCloseTo((100 * 2 + 10 * 8) / 1e6, 9)
  })

  it("未知 / 重复 / 类型不匹配的预留 id 一律报错（防重复核销）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir)
    const reserved = await reserve(ledger)
    if (!reserved.ok) throw new Error(reserved.reason)
    await ledger.settleCall(reserved.reservationId, { prompt_tokens: 1, completion_tokens: 1 })
    await expect(ledger.settleCall(reserved.reservationId, { prompt_tokens: 1, completion_tokens: 1 })).rejects.toThrow(/unknown or already closed/)
    await expect(ledger.failCall("no-such-id", "x")).rejects.toThrow(/unknown or already closed/)

    const games = await ledger.reserveGames({ count: 1 })
    if (!games.ok) throw new Error(games.reason)
    await expect(ledger.settleCall(games.reservationId, undefined)).rejects.toThrow(/not a call reservation/)
    await expect(ledger.settleGames("no-such-id", 1)).rejects.toThrow(/unknown or already closed/)
  })

  it("退款使后续请求重新可用（上限按 committed 而不是预留总额）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxTokens: 600 })
    const big = await reserve(ledger, { inputTokensUpperBound: 100, maxOutputTokens: 400 })
    if (!big.ok) throw new Error(big.reason)
    const blocked = await reserve(ledger, { inputTokensUpperBound: 100, maxOutputTokens: 200 })
    expect(blocked.ok).toBe(false)
    await ledger.settleCall(big.reservationId, { prompt_tokens: 10, completion_tokens: 10 })
    const allowed = await reserve(ledger, { inputTokensUpperBound: 100, maxOutputTokens: 200 })
    expect(allowed.ok).toBe(true)
  })
})

describe("四类上限与白名单 / 单价闸（超限不发的前提）", () => {
  it("call 上限：含失败与重试", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCalls: 2 })
    const first = await reserve(ledger)
    if (!first.ok) throw new Error(first.reason)
    await ledger.failCall(first.reservationId, "boom")
    const second = await reserve(ledger, { attempt: 1 })
    expect(second.ok).toBe(true)
    const third = await reserve(ledger)
    expect(third.ok).toBe(false)
    if (third.ok) throw new Error("must refuse")
    expect(third.reason).toBe("call-limit")
    expect(third.detail).toContain("2/2")
  })

  it("token 上限：按 input 上界 + max output 判定", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxTokens: 500 })
    const refused = await reserve(ledger, { inputTokensUpperBound: 400, maxOutputTokens: 200 })
    expect(refused.ok).toBe(false)
    if (refused.ok) throw new Error("must refuse")
    expect(refused.reason).toBe("token-limit")
    expect(refused.requested.tokens).toBe(600)
    expect((await ledger.snapshot()).totals.callsReserved).toBe(0)
  })

  it("人民币上限：按单价预留上界判定", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCny: 0.01, pricing: { [MODEL]: { inputCnyPerMillionTokens: 10, outputCnyPerMillionTokens: 10 } } })
    const refused = await reserve(ledger, { inputTokensUpperBound: 1_000, maxOutputTokens: 1_000 })
    expect(refused.ok).toBe(false)
    if (refused.ok) throw new Error("must refuse")
    expect(refused.reason).toBe("cny-limit")
    expect(refused.requested.cny).toBeCloseTo(0.02, 9)
  })

  it("设了人民币上限但缺单价 ⇒ 直接拒绝（不猜价格）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCny: 1 })
    const refused = await reserve(ledger)
    expect(refused.ok).toBe(false)
    if (refused.ok) throw new Error("must refuse")
    expect(refused.reason).toBe("pricing-missing")
  })

  it("模型白名单（大小写不敏感）与端点 host 白名单", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, {
      allowedModels: ["Official-Model"],
      allowedEndpointHosts: ["https://api.official.example/v1"],
    })
    const badModel = await reserve(ledger, { model: "other-model" })
    expect(badModel.ok).toBe(false)
    if (badModel.ok) throw new Error("must refuse")
    expect(badModel.reason).toBe("model-not-allowed")

    const badHost = await reserve(ledger, { model: "official-model", endpoint: "https://evil.example/v1" })
    expect(badHost.ok).toBe(false)
    if (badHost.ok) throw new Error("must refuse")
    expect(badHost.reason).toBe("endpoint-not-allowed")

    const allowed = await reserve(ledger, { model: "OFFICIAL-MODEL", endpoint: "https://api.official.example/v1/chat/completions", maxOutputTokens: 5 })
    expect(allowed.ok).toBe(true)
  })

  it("games 上限 + 预留/结算/释放（差额自动释放）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxGames: 5 })
    const reserved = await ledger.reserveGames({ count: 3, reason: "round-1 evaluation" })
    if (!reserved.ok) throw new Error(reserved.reason)
    expect(reserved.committed.games).toBe(3)
    expect(reserved.remaining.games).toBe(2)

    const over = await ledger.reserveGames({ count: 3 })
    expect(over.ok).toBe(false)
    if (over.ok) throw new Error("must refuse")
    expect(over.reason).toBe("games-limit")

    const settled = await ledger.settleGames(reserved.reservationId, 2)
    expect(settled.outcome).toBe("settled")
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.gamesSettled).toBe(2)
    expect(snapshot.totals.gamesReleased).toBe(1)
    expect(snapshot.committed.games).toBe(2)

    const released = await ledger.reserveGames({ count: 3 })
    if (!released.ok) throw new Error(released.reason)
    await ledger.releaseGames(released.reservationId, "cancelled")
    const after = await ledger.snapshot()
    expect(after.totals.gamesReleased).toBe(4)
    expect(after.committed.games).toBe(2)
    expect(after.openGames).toBe(0)
  })

  it("settleGames 的 played 越界报错", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir)
    const reserved = await ledger.reserveGames({ count: 2 })
    if (!reserved.ok) throw new Error(reserved.reason)
    await expect(ledger.settleGames(reserved.reservationId, 3)).rejects.toThrow(/played must be an integer in 0\.\.2/)
    await expect(ledger.settleGames(reserved.reservationId, -1)).rejects.toThrow(/played must be an integer/)
  })
})

describe("并发安全（进程内 + 真实多进程）", () => {
  it("进程内 20 个并发 reserve+settle ⇒ 计数精确、无 open 残留", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCalls: 100 })
    await Promise.all(Array.from({ length: 20 }, async () => {
      const reserved = await reserve(ledger, { inputTokensUpperBound: 10, maxOutputTokens: 10 })
      if (!reserved.ok) throw new Error(reserved.reason)
      await ledger.settleCall(reserved.reservationId, { prompt_tokens: 2, completion_tokens: 3 })
    }))
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsReserved).toBe(20)
    expect(snapshot.totals.callsSettled).toBe(20)
    expect(snapshot.totals.tokensSettled).toBe(100)
    expect(snapshot.openCalls).toBe(0)
    expect(snapshot.committed.calls).toBe(20)
  })

  it("进程内并发抢上限 ⇒ 恰好 maxCalls 个成功", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCalls: 7 })
    const results = await Promise.all(Array.from({ length: 20 }, () => reserve(ledger)))
    const ok = results.filter((result) => result.ok)
    expect(ok).toHaveLength(7)
    expect(results.filter((result) => !result.ok && result.reason === "call-limit")).toHaveLength(13)
    expect((await ledger.snapshot()).totals.callsReserved).toBe(7)
  })

  it("真实多进程并发：4 进程 × 5 次 ⇒ 20 次结算、token 精确、无 open", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    // 压力用例只验证计数/无残留；磁盘被打满时单次台账操作可能超过默认 30s 等锁上限，
    // 这里显式放宽（产品默认值不变）。
    await init(dir, { maxCalls: 100, maxTokens: 1_000_000, lockTimeoutMs: 120_000 })
    const moduleUrl = new URL("./v3-budget.ts", import.meta.url).href
    const script = `
      const { BudgetLedger } = await import(process.env.V3B_MODULE_URL)
      const ledger = BudgetLedger.bind(process.env.V3B_DIR)
      for (let i = 0; i < 5; i++) {
        const reserved = await ledger.reserveCall({ model: "m", endpoint: "https://api.test/v1", inputText: "hello", maxOutputTokens: 16 })
        if (!reserved.ok) throw new Error("refused: " + reserved.reason + " " + reserved.detail)
        await ledger.settleCall(reserved.reservationId, { prompt_tokens: 3, completion_tokens: 2 })
      }
    `
    const children = Array.from({ length: 4 }, () => run(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, V3B_MODULE_URL: moduleUrl, V3B_DIR: dir },
    }))
    const results = await Promise.allSettled(children)
    for (const result of results) {
      if (result.status === "rejected") throw result.reason
    }
    const snapshot = await (await BudgetLedger.open(dir)).snapshot()
    expect(snapshot.totals.callsReserved).toBe(20)
    expect(snapshot.totals.callsSettled).toBe(20)
    expect(snapshot.totals.tokensSettled).toBe(100)
    expect(snapshot.openCalls).toBe(0)
  })
})

describe("锁持有者协议（绝不按 mtime 强拆活锁）", () => {
  async function plantLock(dir: string, owner: Record<string, unknown> | null, ageMs: number): Promise<string> {
    const lockDir = join(dir, ".lock")
    await mkdir(lockDir)
    if (owner !== null) await writeFile(join(lockDir, "owner.json"), JSON.stringify(owner), "utf-8")
    const old = new Date(Date.now() - ageMs)
    await utimes(lockDir, old, old)
    return lockDir
  }

  it("同机活锁（pid 存活）+ 超龄 mtime ⇒ 只等待并 fail closed，锁不被拆", { timeout: 30_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { lockTimeoutMs: 120, staleLockMs: 1 })
    const lockDir = await plantLock(dir, { pid: process.pid, host: hostname(), token: "live-token", startedAt: new Date().toISOString() }, 10 * 60_000)
    await expect(reserve(ledger)).rejects.toThrow(/fail closed/i)
    await expect(reserve(ledger)).rejects.toThrow(new RegExp(`:${process.pid}`))
    expect((await readLockOwnerForTest(lockDir))?.token).toBe("live-token")
  })

  it("同机死锁（pid 不存在）⇒ 安全重获，操作继续", { timeout: 30_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { staleLockMs: 60_000 })
    await plantLock(dir, { pid: 2_000_000_000, host: hostname(), token: "dead-token", startedAt: new Date().toISOString() }, 5_000)
    const reserved = await reserve(ledger)
    expect(reserved.ok).toBe(true)
  })

  it("异机持有者（无法探测 liveness）⇒ fail closed，不按 mtime 拆", { timeout: 30_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { lockTimeoutMs: 120, staleLockMs: 1 })
    const lockDir = await plantLock(dir, { pid: 1, host: "some-other-host", token: "foreign-token", startedAt: new Date().toISOString() }, 10 * 60_000)
    await expect(reserve(ledger)).rejects.toThrow(/some-other-host/)
    expect((await readLockOwnerForTest(lockDir))?.token).toBe("foreign-token")
  })

  it("无 owner 元数据：新鲜 ⇒ fail closed；超龄（mkdir 后崩溃）⇒ 安全重获", { timeout: 30_000 }, async () => {
    const freshDir = await tempDir()
    const freshLedger = await init(freshDir, { lockTimeoutMs: 100, staleLockMs: 60_000 })
    await plantLock(freshDir, null, 0)
    await expect(reserve(freshLedger)).rejects.toThrow(/fail closed/i)

    const staleDir = await tempDir()
    const staleLedger = await init(staleDir, { staleLockMs: 1 })
    await plantLock(staleDir, null, 10 * 60_000)
    const reserved = await reserve(staleLedger)
    expect(reserved.ok).toBe(true)
  })

  it("正常取得/释放：lock 目录被清理", { timeout: 30_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir)
    const reserved = await reserve(ledger)
    expect(reserved.ok).toBe(true)
    await expect(readLockOwnerForTest(join(dir, ".lock"))).resolves.toBeNull()
  })
})

describe("僵尸锁与孤儿预留", () => {

  it("孤儿 call 预留按保守口径回收；孤儿 games 预留释放", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { staleReservationMs: 1 })
    const reserved = await reserve(ledger, { inputTokensUpperBound: 10, maxOutputTokens: 10 })
    if (!reserved.ok) throw new Error(reserved.reason)
    const games = await ledger.reserveGames({ count: 2 })
    if (!games.ok) throw new Error(games.reason)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const reaped = await ledger.reapStaleReservations()
    expect(reaped).toEqual({ calls: 1, games: 1 })
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsFailed).toBe(1)
    expect(snapshot.totals.tokensUpperBound).toBe(20)
    expect(snapshot.totals.gamesReleased).toBe(2)
    expect(snapshot.openCalls).toBe(0)
    expect(snapshot.openGames).toBe(0)
    expect(snapshot.recent.some((event) => event.kind === "stale")).toBe(true)
    const rows = await ledger.readCallTranscripts()
    expect(rows).toMatchObject([{ reservationId: reserved.reservationId, outcome: "failed", failureStage: "stale" }])
    expect(rows[0]).not.toHaveProperty("usage")
  })

  it("未超龄的预留不会被误回收", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { staleReservationMs: 60_000 })
    const reserved = await reserve(ledger)
    if (!reserved.ok) throw new Error(reserved.reason)
    expect(await ledger.reapStaleReservations()).toEqual({ calls: 0, games: 0 })
    expect((await ledger.snapshot()).openCalls).toBe(1)
  })
})

describe("端点安全（配置白名单/金额上限时强制 https / 无 userinfo / 默认端口）", () => {
  it("http / userinfo / 非默认端口一律 endpoint-insecure 且不预留", { timeout: 60_000 }, async () => {
    const ledger = await init(await tempDir(), { allowedEndpointHosts: ["api.test.example"] })
    for (const endpoint of [
      "http://api.test.example/v1",
      "https://user:pass@api.test.example/v1",
      "https://api.test.example:8443/v1",
    ]) {
      const refused = await reserve(ledger, { endpoint })
      expect(refused.ok).toBe(false)
      if (refused.ok) throw new Error("must refuse")
      expect(refused.reason).toBe("endpoint-insecure")
    }
    expect((await ledger.snapshot()).totals.callsReserved).toBe(0)
  })

  it("默认端口 443（含显式写出）放行；金额上限同样触发严格模式", { timeout: 60_000 }, async () => {
    const whitelisted = await init(await tempDir(), { allowedEndpointHosts: ["api.test.example"] })
    const implicit = await reserve(whitelisted, { endpoint: "https://api.test.example/v1" })
    expect(implicit.ok).toBe(true)
    const explicit443 = await reserve(whitelisted, { endpoint: "https://api.test.example:443/v1" })
    expect(explicit443.ok).toBe(true)

    const cnyMode = await init(await tempDir(), {
      maxCny: 1,
      pricing: { [MODEL]: { inputCnyPerMillionTokens: 1, outputCnyPerMillionTokens: 1 } },
    })
    const insecure = await reserve(cnyMode, { endpoint: "http://api.test.example/v1" })
    expect(insecure.ok).toBe(false)
    if (insecure.ok) throw new Error("must refuse")
    expect(insecure.reason).toBe("endpoint-insecure")
  })

  it("未配置白名单/金额上限时允许 http（本地网关调试路径不变）", { timeout: 60_000 }, async () => {
    const ledger = await init(await tempDir())
    const reserved = await reserve(ledger, { endpoint: "http://localhost:8080/v1" })
    expect(reserved.ok).toBe(true)
  })
})

describe("重复 init 只允许收紧（硬上限不可放宽）", () => {
  it("提高/取消 cap、扩大白名单、新增或调低单价一律拒绝", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    await init(dir, {
      maxCalls: 10,
      maxTokens: 1_000,
      allowedModels: [MODEL, "second-model"],
      allowedEndpointHosts: ["api.test.example", "backup.test.example"],
      pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } },
    })
    const expectWidening = async (config: BudgetConfigInput, pattern: RegExp): Promise<void> => {
      await expect(init(dir, config)).rejects.toThrow(pattern)
    }
    await expectWidening({ maxCalls: 20 }, /maxCalls: cannot raise the cap/)
    await expectWidening({ maxCalls: undefined as never }, /maxCalls: cannot remove the cap/)
    await expectWidening({ maxTokens: 2_000 }, /maxTokens: cannot raise the cap/)
    await expectWidening({ allowedModels: [MODEL, "second-model", "new-model"] }, /allowedModels: cannot add new-model/)
    await expectWidening({ allowedEndpointHosts: ["api.test.example", "backup.test.example", "evil.example"] }, /allowedEndpointHosts: cannot add evil[.]example/)
    await expectWidening({ pricing: { [MODEL]: { inputCnyPerMillionTokens: 1, outputCnyPerMillionTokens: 8 } } }, /cannot lower the price/)
    await expectWidening({ pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 }, "new-model": { inputCnyPerMillionTokens: 1, outputCnyPerMillionTokens: 1 } } }, /cannot add pricing/)
    await expectWidening({ inputTokensPerByte: 0.5 }, /inputTokensPerByte must be >= 1/)
    await expectWidening({ chatFramingTokens: 0 }, /chatFramingTokens: cannot lower/)
    await expectWidening({ pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 } } }, /cachedInputCnyPerMillionTokens: cannot lower/)
    const cachedDir = await tempDir()
    await init(cachedDir, { pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 } } })
    await expect(init(cachedDir, { pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.02, outputCnyPerMillionTokens: 8 } } })).rejects.toThrow(/cachedInputCnyPerMillionTokens: cannot lower/)
    for (const cached of [-1, Number.NaN, 2.01]) {
      await expect(init(await tempDir(), { pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: cached, outputCnyPerMillionTokens: 8 } } })).rejects.toThrow(/cachedInputCnyPerMillionTokens/)
    }
  })

  it("收紧合法：调小 cap / 缩减白名单 / 调高单价与保守系数", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    await init(dir, {
      maxCalls: 100,
      allowedModels: [MODEL, "second-model"],
      allowedEndpointHosts: ["api.test.example", "backup.test.example"],
      pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } },
    })
    const tightened = await init(dir, {
      maxCalls: 50,
      allowedModels: [MODEL],
      allowedEndpointHosts: ["api.test.example"],
      pricing: { [MODEL]: { inputCnyPerMillionTokens: 3, outputCnyPerMillionTokens: 9 } },
      inputTokensPerByte: 2,
      chatFramingTokens: 128,
    })
    const snapshot = await tightened.snapshot()
    expect(snapshot.config.maxCalls).toBe(50)
    expect(snapshot.config.allowedModels).toEqual([MODEL])
    expect(snapshot.config.pricing[MODEL].outputCnyPerMillionTokens).toBe(9)
  })

  it("reset: true = 新授权，允许换一套更宽的配置（但会归档旧台账）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    await init(dir, { maxCalls: 10 })
    const reset = await init(dir, { maxCalls: 1_000 }, true)
    expect((await reset.snapshot()).config.maxCalls).toBe(1_000)
  })
})

describe("Windows 共享冲突 / 跨进程压力（owner 发布与释放的竞态）", () => {
  async function runWorkers(dir: string, workers: number, opsPerWorker: number): Promise<void> {
    const moduleUrl = new URL("./v3-budget.ts", import.meta.url).href
    const script = `
      const { BudgetLedger } = await import(process.env.V3B_MODULE_URL)
      const ledger = BudgetLedger.bind(process.env.V3B_DIR)
      for (let i = 0; i < ${opsPerWorker}; i++) {
        const reserved = await ledger.reserveCall({ model: "m", endpoint: "https://api.test/v1", inputText: "hello", maxOutputTokens: 16 })
        if (!reserved.ok) throw new Error("refused: " + reserved.reason + " " + reserved.detail)
        await ledger.settleCall(reserved.reservationId, { prompt_tokens: 2, completion_tokens: 3 })
        const snapshot = await ledger.snapshot()
        if (snapshot.totals.callsSettled < 1) throw new Error("ledger read returned nothing")
      }
    `
    const children = Array.from({ length: workers }, () => run(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, V3B_MODULE_URL: moduleUrl, V3B_DIR: dir },
    }))
    const results = await Promise.allSettled(children)
    for (const result of results) {
      if (result.status === "rejected") throw result.reason
    }
  }

  it("连续两轮 6 进程 × 6 次（含并发 ledger 读）：计数精确、无锁残留", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    await init(dir, { maxCalls: 1_000, maxTokens: 10_000_000, lockTimeoutMs: 120_000 })
    for (let round = 1; round <= 2; round++) {
      await runWorkers(dir, 6, 6)
      const snapshot = await (await BudgetLedger.open(dir)).snapshot()
      expect(snapshot.totals.callsSettled).toBe(round * 36)
      expect(snapshot.totals.tokensSettled).toBe(round * 36 * 5)
      expect(snapshot.openCalls).toBe(0)
    }
    // 没有 .lock / .released.* / .reaping.* 残留（释放用 rename 移走后删除）
    const names = await readdir(dir)
    expect(names.filter((name) => name.startsWith(".lock") || name.includes(".released.") || name.includes(".reaping."))).toEqual([])
  })

  it("高频连续单进程操作（模拟共享冲突窗口）：无锁残留、计数精确", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    const ledger = await init(dir, { maxCalls: 1_000, lockTimeoutMs: 120_000 })
    const ids = await Promise.all(Array.from({ length: 40 }, async (_, index) => {
      const reserved = await reserve(ledger, { inputTokensUpperBound: 4, maxOutputTokens: 4 })
      if (!reserved.ok) throw new Error(reserved.reason)
      if (index % 3 === 0) await ledger.settleCall(reserved.reservationId, { prompt_tokens: 1, completion_tokens: 1 })
      else if (index % 3 === 1) await ledger.failCall(reserved.reservationId, "synthetic")
      else await ledger.discardCall(reserved.reservationId, "synthetic", { prompt_tokens: 1, completion_tokens: 1 })
      return reserved.reservationId
    }))
    const rows = await (await BudgetLedger.open(dir)).readCallTranscripts()
    expect(rows.map(r => r.reservationId).sort()).toEqual(ids.sort()) // not truncated to the last 20 events
    const snapshot = await ledger.snapshot()
    expect(snapshot.openCalls).toBe(0)
    expect(snapshot.totals.callsReserved).toBe(40)
    expect(snapshot.totals.callsSettled + snapshot.totals.callsFailed + snapshot.totals.callsDiscarded).toBe(40)
    const names = await readdir(dir)
    expect(names.filter((name) => name.startsWith(".lock") || name.includes(".released.") || name.includes(".reaping."))).toEqual([])
  })
})

describe("付费隔离：响应 model 授权（loopback payload 形态）", () => {
  const MONEY = { pricing: { [MODEL]: { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } } }

  it("响应 model 不在授权集 ⇒ 不采纳、按上界保守计费、单独计数并留痕", { timeout: 60_000 }, async () => {
    const ledger = await init(await tempDir(), { allowedModels: [MODEL] })
    const reserved = await reserve(ledger, { inputTokensUpperBound: 100, maxOutputTokens: 100 })
    if (!reserved.ok) throw new Error(reserved.reason)
    // 即便 usage 齐全，也不按本模型单价低估「未授权模型」的账单
    const settled = await ledger.settleCall(reserved.reservationId, { prompt_tokens: 10, completion_tokens: 10 }, { responseModel: "substitute-model" })
    expect(settled.modelAccepted).toBe(false)
    expect(settled.modelRejection?.reason).toBe("model-not-authorized")
    expect(settled.responseModel).toBe("substitute-model")
    expect(settled.chargedTokens).toBe(200)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsModelMismatch).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(0)
    expect(snapshot.totals.tokensUpperBound).toBe(200)
    expect(snapshot.openCalls).toBe(0)
    const event = snapshot.recent.find((entry) => entry.kind === "model-mismatch")
    expect(event?.model).toBe(MODEL)
    expect(event?.responseModel).toBe("substitute-model")
  })

  it("大小写不敏感；allowedResponseModels 可为官方别名授权；请求 alias 与响应版本号不同可显式放行", { timeout: 60_000 }, async () => {
    const ledger = await init(await tempDir(), {
      allowedModels: ["Official-Model"],
      allowedResponseModels: ["official-model-20260101"],
    })
    const requestModel = "Official-Model"
    const exact = await reserve(ledger, { model: requestModel })
    if (!exact.ok) throw new Error(exact.reason)
    expect((await ledger.settleCall(exact.reservationId, { prompt_tokens: 1, completion_tokens: 1 }, { responseModel: "OFFICIAL-MODEL" })).modelAccepted).toBe(true)
    const alias = await reserve(ledger, { model: requestModel })
    if (!alias.ok) throw new Error(alias.reason)
    expect((await ledger.settleCall(alias.reservationId, { prompt_tokens: 1, completion_tokens: 1 }, { responseModel: "official-model-20260101" })).modelAccepted).toBe(true)
    const outside = await reserve(ledger, { model: requestModel })
    if (!outside.ok) throw new Error(outside.reason)
    expect((await ledger.settleCall(outside.reservationId, { prompt_tokens: 1, completion_tokens: 1 }, { responseModel: "official-model-20270101" })).modelAccepted).toBe(false)
  })

  it("有计费硬限但响应完全不提供 model ⇒ model-unverifiable（算已派发，不免费重试）", { timeout: 60_000 }, async () => {
    const ledger = await init(await tempDir(), { allowedModels: [MODEL], maxCny: 10, ...MONEY })
    const reserved = await reserve(ledger, { inputTokensUpperBound: 50, maxOutputTokens: 50 })
    if (!reserved.ok) throw new Error(reserved.reason)
    const settled = await ledger.settleCall(reserved.reservationId, undefined, { responseModel: null })
    expect(settled.modelAccepted).toBe(false)
    expect(settled.modelRejection?.reason).toBe("model-unverifiable")
    expect(settled.chargedTokens).toBe(100)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsModelUnverifiable).toBe(1)
    expect(snapshot.totals.callsReserved).toBe(1)
    expect(snapshot.openCalls).toBe(0)
  })

  it("没有计费硬限时，缺 model 保持旧行为（放行）", { timeout: 60_000 }, async () => {
    const ledger = await init(await tempDir(), { allowedModels: [MODEL] })
    const reserved = await reserve(ledger)
    if (!reserved.ok) throw new Error(reserved.reason)
    const settled = await ledger.settleCall(reserved.reservationId, { prompt_tokens: 1, completion_tokens: 1 }, { responseModel: null })
    expect(settled.modelAccepted).toBe(true)
    expect((await ledger.snapshot()).totals.callsModelUnverifiable).toBe(0)
  })

  it("无白名单（legacy / no-money）⇒ 任意响应 model 都放行", { timeout: 60_000 }, async () => {
    const ledger = await init(await tempDir(), { maxCalls: 5 })
    for (const responseModel of ["anything", null]) {
      const reserved = await reserve(ledger)
      if (!reserved.ok) throw new Error(reserved.reason)
      const settled = await ledger.settleCall(reserved.reservationId, { prompt_tokens: 1, completion_tokens: 1 }, { responseModel })
      expect(settled.modelAccepted).toBe(true)
    }
    expect((await ledger.snapshot()).totals.callsModelMismatch).toBe(0)
  })

  it("只读预检不记账：responseModelAuthorization 判授权但不改计数", { timeout: 60_000 }, async () => {
    const ledger = await init(await tempDir(), { allowedModels: [MODEL] })
    expect(await ledger.responseModelAuthorization("substitute-model")).toMatchObject({ ok: false, reason: "model-not-authorized" })
    expect(await ledger.responseModelAuthorization(MODEL)).toEqual({ ok: true })
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsReserved).toBe(0)
    expect(snapshot.totals.callsModelMismatch).toBe(0)
  })

  it("响应别名集合同样只紧不松（重复 init 不能扩大）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    await init(dir, { allowedModels: [MODEL], allowedResponseModels: ["official-a"] })
    await expect(init(dir, { allowedModels: [MODEL], allowedResponseModels: ["official-a", "official-b"] })).rejects.toThrow(/allowedResponseModels: cannot add official-b/)
    await expect(init(dir, { allowedModels: [MODEL], allowedResponseModels: [] })).resolves.toBeDefined()
  })
})

describe("解析辅助 / 台账损坏", () => {
  it("usageFromApi 兼容两种字段名，非法值视为缺失", () => {
    expect(usageFromApi({ prompt_tokens: 3, completion_tokens: 4 })).toEqual({ inputTokens: 3, outputTokens: 4 })
    expect(usageFromApi({ input_tokens: 5, output_tokens: 6 })).toEqual({ inputTokens: 5, outputTokens: 6 })
    expect(usageFromApi({ prompt_tokens: 3 })).toEqual({ inputTokens: 3 })
    expect(usageFromApi({})).toBeNull()
    expect(usageFromApi(null)).toBeNull()
    expect(usageFromApi("usage")).toBeNull()
    expect(usageFromApi({ prompt_tokens: -1, completion_tokens: 1.7 })).toEqual({ outputTokens: 1 })
  })

  it("estimateInputTokensUpperBound：UTF-8 字节 + framing，且不低于 minInputTokens", () => {
    const noFraming = { chatFramingTokens: 0, framingTokensPerMessage: 0, minInputTokens: 1 }
    expect(estimateInputTokensUpperBound("", { minInputTokens: 8 })).toBe(8 + 64 + 16)
    expect(estimateInputTokensUpperBound("abcd", noFraming)).toBe(4)
    expect(estimateInputTokensUpperBound("中文", noFraming)).toBe(6)
    expect(estimateInputTokensUpperBound("😀", noFraming)).toBe(4)
    // framing：固定 64 + 每消息 16
    expect(estimateInputTokensUpperBound("abcd", { minInputTokens: 1 })).toBe(4 + 64 + 16)
    expect(estimateInputTokensUpperBound(["abcd", "e"], { minInputTokens: 1 })).toBe(5 + 64 + 2 * 16)
    // 旧参数（每字符）仍可与字节上界取 max
    expect(estimateInputTokensUpperBound("abcd", { ...noFraming, inputTokensPerChar: 1.5 })).toBe(6)
  })

  it("endpointHostOf：协议可省略、带端口/路径可用、空串报错", () => {
    expect(endpointHostOf("https://api.test.example/v1")).toBe("api.test.example")
    expect(endpointHostOf("api.test.example:8443/v1")).toBe("api.test.example:8443")
    expect(() => endpointHostOf("   ")).toThrow(/must not be empty/)
  })

  it("台账 JSON 损坏 ⇒ 明确报错（绝不静默重置额度）", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    await init(dir)
    await writeFile(join(dir, BUDGET_LEDGER_FILENAME), "{not json", "utf-8")
    await expect(reserve(BudgetLedger.bind(dir))).rejects.toThrow(/not valid JSON/)
  })
})
