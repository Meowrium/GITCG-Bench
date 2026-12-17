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
 * 训练账务：**预留在运行前，结算在知道实际场数之后**。
 *
 * 回归的旧形态：`plan:evolve-v3` 的 reserve 钩子在开跑**之前**就把整批 `settleGames(full)`，
 * 于是批次随后失败时台账会把"一场都没打"报成 `gamesSettled`（actual）。这里钉住新契约的
 * 四个面（E/v3-games-ports、E/v3-population-games、P/run-plan-evolve-v3 的 reserve 工厂）：
 *
 * | 用例 | 触发 | 期望账目 |
 * |---|---|---|
 * | 加载前失败 | 候选 portfolio 不存在（一场没跑） | settled=0、released=0、预留整体 hold |
 * | 已开部分后失败 | 打过 2 局后抛错（并发的在飞局不许释放） | settled=0、released=0、hold 到上界 |
 * | 成功 | 真跑 2 局 | settled=**实际**场数、released=0 |
 * | 预留时机 | 第一局完成时读台账 | 预留已存在且 settled 仍为 0 |
 * | 无账本夹具 | reserve 返回 void（旧夹具） | 照常跑，不结算、不报错 |
 *
 * 用真引擎（每例 2–6 局，秒级），不跑整代，不用 H，不产生任何付费调用。
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildV3SmokeInputs, type V3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"
import { BudgetLedger } from "./v3-budget.js"
import { createV3GameReserve } from "../cli/run-plan-evolve-v3.js"
import { createV3GamePorts } from "./v3-games-ports.js"
import { V3GamesBatchFailure } from "./v3-games.js"
import { createV3PopulationGamePorts } from "./v3-population-games.js"
import { assertSeedPoolsV1 } from "../seed-pools.js"

let root = ""
let inputs: V3SmokeInputs
let pools: ReturnType<typeof assertSeedPoolsV1>
let evidencePool: ReturnType<typeof assertSeedPoolsV1>["pools"][number]

const budgetDirOf = (name: string): string => join(root, name)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "v3-games-accounting-"))
  // per=2 ⇒ 每对手 1 个 raw seed 的两座（每次评估只 2–6 局，秒级）
  inputs = await buildV3SmokeInputs({
    outRoot: root,
    runId: "accounting",
    rounds: 1,
    gamesPerOpponentPerRound: 2,
    caps: { games: 64, calls: 8, tokens: 1_000_000 },
    deterministicSeed: "wp3-accounting-1",
  })
  pools = assertSeedPoolsV1(JSON.parse(await readFileText(inputs.seedPoolsPath)))
  evidencePool = pools.pools.find((pool) => pool.id === "E0")!
  expect(evidencePool.role).toBe("evidence")
}, 300_000)

afterAll(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true })
})

async function readFileText(path: string): Promise<string> {
  const { readFile } = await import("node:fs/promises")
  return readFile(path, "utf-8")
}

/** population 端口的 2 局计划（1 训练对手 × 1 seed × 两座；per=2 时 E0 只有 1 个 raw seed） */
function twoGamePlan(): { opponentId: string; seeds: number[] }[] {
  const seeds = evidencePool.rawSeeds.slice(0, 1)
  expect(seeds).toHaveLength(1)
  return [{ opponentId: "train", seeds }]
}

describe("训练账务：预留在前、按实际场数结算、失败保守 hold", () => {
  it("加载前失败：一场没跑 ⇒ settled=0、released=0，预留整体 hold 在上界", async () => {
    const budgetDir = budgetDirOf("budget-before-load")
    const ledger = await BudgetLedger.init({ dir: budgetDir, maxGames: 64, maxCalls: 8, maxTokens: 1_000_000 })
    const ports = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: createV3GameReserve(ledger),
    })
    // 候选 portfolio 不存在 ⇒ runV3Games 在 loadCandidate 处失败，未开局
    await expect(
      ports.evidence(
        { portfolio: "does-not-exist/portfolio.json", behaviorId: "unloadable-candidate" },
        evidencePool,
        join(inputs.dir, "before-load"),
      ),
    ).rejects.toThrow()

    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.gamesSettled).toBe(0) // 旧实现这里会把整批报成 actual
    expect(snapshot.totals.gamesReleased).toBe(0) // 失败不释放（并发在飞局）
    expect(snapshot.totals.gamesReserved).toBeGreaterThan(0)
    // hold = 仍 open 的预留：与已实测（settled）机械区分
    expect(snapshot.openGames).toBe(snapshot.totals.gamesReserved)
    expect(snapshot.committed.games).toBe(snapshot.totals.gamesReserved)
  }, 120_000)

  it("已开部分后失败：打过 1 局仍不把整批记成 actual，且不释放在飞局", async () => {
    const budgetDir = budgetDirOf("budget-partial")
    const ledger = await BudgetLedger.init({ dir: budgetDir, maxGames: 64, maxCalls: 8, maxTokens: 1_000_000 })
    const plan = twoGamePlan()
    const reserved = plan.reduce((sum, item) => sum + item.seeds.length * 2, 0)
    expect(reserved).toBe(2)

    /** 第一局完成时读一次台账（证明预留在运行前、且尚未结算） */
    let snapshotAtFirstGame: Awaited<ReturnType<typeof ledger.snapshot>> | null = null
    const pending: Promise<unknown>[] = []
    let games = 0
    const ports = createV3PopulationGamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      trainingOpponents: inputs.config.evolutionOpponents.flatMap((group) => group.opponents),
      options: {
        reserve: createV3GameReserve(ledger),
        loadEvidence: (async () => {
          throw new Error("partial-failure case must not reach evidence loading")
        }) as never,
        onGameDone: () => {
          games += 1
          if (games === 1) pending.push(ledger.snapshot().then((value) => { snapshotAtFirstGame = value }))
          // 打完第 1 局后让批次失败（真实批次里这里可能是引擎/IO 错误）
          if (games === 1) throw new Error("induced mid-batch failure after 1 game")
        },
      },
    })

    const failure = await ports
      .evaluate({
        generation: 0,
        artifact: {
          portfolio: inputs.candidatePortfolioPath,
          behaviorId: "accounting-candidate",
          dir: join(inputs.dir, "candidate"),
          plan: {} as never, // 失败用例在装载候选后立刻中断，plan 不会被读到
        },
        pool: evidencePool,
        stage: "quick",
        plan,
        trainingGamesTotal: reserved,
        outDir: join(inputs.dir, "partial"),
      })
      .then(() => null)
      .catch((error: unknown) => error)

    await Promise.all(pending)
    expect(failure).toBeInstanceOf(V3GamesBatchFailure)
    // 失败读数里保住了"真的打了几场"（对账/报告用），但它**不进** settled
    expect((failure as V3GamesBatchFailure).gamesCompleted).toBe(1)
    expect((failure as V3GamesBatchFailure).reservationMatches).toBe(reserved)

    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.gamesSettled).toBe(0)
    expect(snapshot.totals.gamesReleased).toBe(0)
    expect(snapshot.openGames).toBe(reserved)
    expect(snapshot.committed.games).toBe(reserved)

    // 预留在运行前：第一局完成的那一刻，预留已经在了，而 settled 还是 0
    expect(snapshotAtFirstGame).not.toBeNull()
    expect(snapshotAtFirstGame!.totals.gamesReserved).toBe(reserved)
    expect(snapshotAtFirstGame!.totals.gamesSettled).toBe(0)
  }, 180_000)

  it("成功：按**实际打过的场数**结算，未用的部分才释放", async () => {
    const budgetDir = budgetDirOf("budget-success")
    const ledger = await BudgetLedger.init({ dir: budgetDir, maxGames: 64, maxCalls: 8, maxTokens: 1_000_000 })
    const ports = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: createV3GameReserve(ledger),
    })
    const batch = await ports.evidence(
      { portfolio: inputs.candidatePortfolioPath, behaviorId: "accounting-candidate" },
      evidencePool,
      join(inputs.dir, "success"),
    )
    expect(batch.matches).toBeGreaterThan(0)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.gamesSettled).toBe(batch.matches) // 与返回读数同源
    expect(snapshot.totals.gamesReleased).toBe(0)
    expect(snapshot.openGames).toBe(0) // 成功路径不留 open
    expect(snapshot.committed.games).toBe(batch.matches)
  }, 180_000)

  it("无账本夹具（reserve 返回 void）保持兼容：照常跑、不结算、不抛错", async () => {
    const seen: number[] = []
    const ports = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: async (games: number) => {
        seen.push(games)
        // 旧夹具：不返回句柄
      },
    })
    const batch = await ports.evidence(
      { portfolio: inputs.candidatePortfolioPath, behaviorId: "legacy-candidate" },
      evidencePool,
      join(inputs.dir, "legacy"),
    )
    expect(seen.length).toBe(1)
    expect(seen[0]).toBe(batch.matches)
    expect(batch.matches).toBeGreaterThan(0)
  }, 180_000)
})
