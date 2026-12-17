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
 * `evolution/v3-postfreeze-games` 窄测（**全离线**：合成夹具 + 临时目录 + 真实引擎对局）。
 *
 * 钉住 post-freeze H 执行的六条硬约束：
 * 1. **赛程显式**：行为 × 冻结名册 × H 种子 × 两座，场数在读取之前算清；
 * 2. **`--max-games` 预检先于读取**：超限即拒，且一个 H 字节都没读（无认领、无产物）；
 * 3. **工作区自有的池级认领**：位置恒为 `<ws>/.gi-agent/heldout-claims`，指纹只由池身份
 *    决定 ⇒ 换 analysis-dir / analysis-id / 预注册都拿不到第二把锁；
 * 4. **真实对局**：端口用 `runV3Games` 跑真引擎，产物落在独立目录，胜负平真的来自终局；
 * 5. **独立台账**：H 的花费记在 `<heldoutRoot>/budget`，只消耗 games（calls/tokens 恒 0）；
 * 6. **不接训练端口**：H 只在 `v3-postfreeze-games` 里跑，训练侧 `v3-games-ports` 仍无 H 入口。
 *
 * 本文件不触正式 H、外网或模型服务。
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { buildV3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"
import { assertSeedPoolsV1, type SeedPoolsV1 } from "../seed-pools.js"
import { computePlanId } from "../validate.js"
import { BudgetLedger } from "./v3-budget.js"
import { deriveGameSeeds } from "@gi-tcg/core"
import type { V3ConfigV1 } from "./v3-config.js"
import {
  V3_HELDOUT_CLAIMS_PATH,
  V3HeldoutPoolConsumedError,
  claimHeldoutPoolOnce,
  createV3HeldoutGamesPorts,
  deriveHeldoutWorkspaceRoot,
  heldoutBehaviorsOfTargets,
  heldoutClaimsRootOf,
  heldoutPoolClaimKeyOf,
  heldoutPoolIdentityOf,
  planV3HeldoutGames,
  type V3HeldoutBehaviorInput,
} from "./v3-postfreeze-games.js"

const ROOT = await mkdtemp(join(tmpdir(), "v3-postfreeze-games-"))
afterAll(() => rm(ROOT, { recursive: true, force: true }))

/** 一份真实离线夹具：四臂共享口径的 config + seed-pools（含封存池 H）+ 可执行 portfolio */
async function fixture(runId: string) {
  const built = await buildV3SmokeInputs({ outRoot: ROOT, runId, gamesPerOpponentPerRound: 2 })
  const seedPools = assertSeedPoolsV1(JSON.parse(await readFile(built.seedPoolsPath, "utf8")) as unknown)
  return { built, seedPools, workspaceRoot: built.dir, config: built.config as V3ConfigV1 }
}

/**
 * 第二个可执行行为：同目录下另写一份 portfolio（general 计划改一条规则的优先级并重算
 * 内容寻址 `planId` ⇒ 真正另一棵树）。
 */
async function secondPortfolioOf(candidatePortfolioPath: string): Promise<string> {
  const manifest = JSON.parse(readFileSync(candidatePortfolioPath, "utf8")) as {
    version: string
    generalPlan: string
    singles?: readonly unknown[]
  }
  const dir = join(candidatePortfolioPath, "..")
  const general = JSON.parse(readFileSync(join(dir, manifest.generalPlan), "utf8")) as Record<string, unknown>
  const rules = general.rules
  if (Array.isArray(rules) && rules.length > 0) {
    const first = rules[0] as Record<string, unknown>
    first.priority = Number(first.priority ?? 10) + 1
  }
  delete general.planId
  const altGeneral = { ...general, planId: computePlanId(general as Parameters<typeof computePlanId>[0]) }
  writeFileSync(join(dir, "general-alt.json"), `${JSON.stringify(altGeneral, null, 2)}\n`, "utf-8")
  const altPath = join(dir, "portfolio-alt.json")
  writeFileSync(
    altPath,
    `${JSON.stringify({ ...manifest, generalPlan: "general-alt.json" }, null, 2)}\n`,
    "utf-8",
  )
  return altPath
}

const BEHAVIOR_A = "a1".repeat(32)
const BEHAVIOR_B = "b2".repeat(32)

describe("planV3HeldoutGames：显式 H 赛程与 --max-games 预检", () => {
  it("按 行为 × 冻结名册 × H 种子 × 两座 算场数，且名册取自四臂共享 config", async () => {
    const f = await fixture("v3-postfreeze-plan")
    const behaviors: V3HeldoutBehaviorInput[] = [
      { behaviorId: BEHAVIOR_A, portfolio: f.built.candidatePortfolioPath },
      { behaviorId: BEHAVIOR_B, portfolio: f.built.candidatePortfolioPath },
    ]
    const heldoutPool = f.seedPools.pools.find((pool) => pool.role === "heldout")!
    const rosterSize = f.config.publicOpponents.length
      + f.config.evolutionOpponents.flatMap((group) => group.opponents).length
    const plan = planV3HeldoutGames({
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      behaviors,
      maxGames: 1000,
    })
    expect(plan.errors).toEqual([])
    expect(plan.ok).toBe(true)
    expect(plan.heldoutPoolId).toBe(heldoutPool.id)
    expect(plan.roster).toHaveLength(rosterSize)
    // 名册分区与 config 一致：public + evolution 都要在，且 id 全局唯一
    expect(new Set(plan.roster.map((opponent) => opponent.id)).size).toBe(rosterSize)
    expect(plan.roster.some((opponent) => opponent.roster === "public")).toBe(true)
    expect(plan.roster.some((opponent) => opponent.roster === "evolution")).toBe(true)
    expect(plan.rawSeeds).toEqual([...heldoutPool.rawSeeds].sort((a, b) => a - b))
    // 每格 = 2 × |H seeds|（两座），总场数 = 行为数 × 名册数 × H seeds × 2
    const perContest = heldoutPool.rawSeeds.length * 2
    for (const behavior of plan.behaviors) {
      expect(behavior.games).toBe(plan.roster.length * perContest)
      expect(behavior.contests).toHaveLength(plan.roster.length)
      expect(new Set(behavior.contests.map((contest) => contest.groupId)).size).toBe(plan.roster.length)
    }
    expect(plan.totalGames).toBe(behaviors.length * plan.roster.length * perContest)
    expect(plan.maxGames).toBe(1000)
  })

  it("--max-games 不足 ⇒ 预检失败且不推进（错误里点名总场数与上限）", async () => {
    const f = await fixture("v3-postfreeze-maxgames")
    const heldoutPool = f.seedPools.pools.find((pool) => pool.role === "heldout")!
    const behaviors: V3HeldoutBehaviorInput[] = [{ behaviorId: BEHAVIOR_A, portfolio: f.built.candidatePortfolioPath }]
    const generous = planV3HeldoutGames({
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      behaviors,
      maxGames: 10_000,
    })
    const tight = planV3HeldoutGames({
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      behaviors,
      maxGames: generous.totalGames - 1,
    })
    expect(tight.ok).toBe(false)
    expect(tight.totalGames).toBe(generous.totalGames)
    expect(tight.errors.join("\n")).toContain(`需要 ${generous.totalGames} 场 > --max-games ${generous.totalGames - 1}`)
    // 预检失败时端口直接拒绝构造：一个 H 都还没读
    expect(() => createV3HeldoutGamesPorts({
      plan: tight,
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      heldoutRoot: join(ROOT, "never"),
      accessedAt: "2026-11-22T00:00:00.000Z",
    })).toThrow(/预检未通过/)
    // 预检失败 ⇒ 端口都没构造出来：一个 H 字节没读，认领目录也不存在
    await expect(stat(heldoutClaimsRootOf(f.workspaceRoot))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("非 heldout 池 / 空行为集合 / 空名册 ⇒ 拒（不猜默认值）", async () => {
    const f = await fixture("v3-postfreeze-rejects")
    const heldoutPool = f.seedPools.pools.find((pool) => pool.role === "heldout")!
    const evidencePool = f.seedPools.pools.find((pool) => pool.role !== "heldout")!
    const base = {
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      behaviors: [{ behaviorId: BEHAVIOR_A, portfolio: f.built.candidatePortfolioPath }],
    }
    const wrongPool = planV3HeldoutGames({ ...base, heldoutPoolId: evidencePool.id })
    expect(wrongPool.ok).toBe(false)
    expect(wrongPool.errors.join("\n")).toContain("不是 heldout")
    const noBehaviors = planV3HeldoutGames({ ...base, heldoutPoolId: heldoutPool.id, behaviors: [] })
    expect(noBehaviors.errors.join("\n")).toContain("待打分行为集合为空")
    // roster 过滤到不存在分区 ⇒ 名册为空
    const noRoster = planV3HeldoutGames({
      ...base,
      heldoutPoolId: heldoutPool.id,
      config: { ...f.config, publicOpponents: [], evolutionOpponents: [] } as V3ConfigV1,
    })
    expect(noRoster.errors.join("\n")).toContain("冻结名册为空")
    // 行为 id 不是内容哈希 / 重复行为
    const badId = planV3HeldoutGames({ ...base, heldoutPoolId: heldoutPool.id, behaviors: [{ behaviorId: "not-a-hash!", portfolio: f.built.candidatePortfolioPath }] })
    expect(badId.errors.join("\n")).toContain("不是内容哈希")
    const duplicated = planV3HeldoutGames({
      ...base,
      heldoutPoolId: heldoutPool.id,
      behaviors: [
        { behaviorId: BEHAVIOR_A, portfolio: f.built.candidatePortfolioPath },
        { behaviorId: BEHAVIOR_A, portfolio: f.built.candidatePortfolioPath },
      ],
    })
    expect(duplicated.errors.join("\n")).toContain("重复声明")
  })

  it("heldoutBehaviorsOfTargets：按 scoringTargets 的成对事实去重，首个 portfolio 获胜并稳定排序", () => {
    const behaviors = heldoutBehaviorsOfTargets([
      { behaviorId: "bb", portfolio: "p2" },
      { behaviorId: "aa", portfolio: "p1" },
      { behaviorId: "bb", portfolio: "p3" },
      { behaviorId: "cc", portfolio: "p4" },
    ])
    expect(behaviors).toEqual([
      { behaviorId: "aa", portfolio: "p1" },
      { behaviorId: "bb", portfolio: "p2" },
      { behaviorId: "cc", portfolio: "p4" },
    ])
  })
})

describe("H 认领：真实工作区内的固定位置 + 种子集指纹（换旗标/换标签都开不了第二封）", () => {
  /** 认领目录用夹具工作区内的临时目录（绝不写用户主目录） */
  function claimsRootFor(workspaceRoot: string, name: string): string {
    return join(workspaceRoot, "claims", name)
  }

  it("认领位置落在给定工作区内（不跨工作区写）", () => {
    const root = heldoutClaimsRootOf("/tmp/ws-a")
    expect(root).toBe(join(resolve("/tmp/ws-a"), ...V3_HELDOUT_CLAIMS_PATH))
    expect(isAbsolute(root)).toBe(true)
    // 不同工作区得到不同位置 —— 所以调用方必须传**反推核实过**的根（见下一个用例）
    expect(heldoutClaimsRootOf("/tmp/ws-b")).not.toBe(root)
  })

  it("同一批种子：换 analysis 标签 / 改池名 / 改 frozenAt 都撞同一把锁", async () => {
    const f = await fixture("v3-postfreeze-claim")
    const claimsRoot = claimsRootFor(f.workspaceRoot, "relabel")
    const heldoutPool = f.seedPools.pools.find((pool) => pool.role === "heldout")!
    const key = heldoutPoolClaimKeyOf({ seedPools: f.seedPools, heldoutPoolId: heldoutPool.id })
    const claimed = await claimHeldoutPoolOnce({
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      claimedAt: "2026-11-22T00:00:00.000Z",
      workspaceRoot: f.workspaceRoot,
      claimsRoot,
    })
    expect(claimed.key).toBe(key)
    expect(claimed.path).toBe(join(claimsRoot, `${key}.json`))
    const file = JSON.parse(await readFile(claimed.path, "utf8")) as {
      schema: string
      identity: Record<string, unknown>
      firstSeen: { heldoutPoolId: string; workspaceRoot: string }
    }
    expect(file.schema).toBe("v3-heldout-pool-claim/1")
    // 身份里只有种子集 + 派生版本：池名/冻结时点/目录都进不了指纹
    expect(Object.keys(file.identity).sort()).toEqual(["deriveVersion", "rawSeeds", "schema"])
    // 但审计留痕里有首次认领的标签
    expect(file.firstSeen.heldoutPoolId).toBe(heldoutPool.id)
    expect(file.firstSeen.workspaceRoot).toBe(f.workspaceRoot)

    // ① 换一份预注册/换分析标签（端口层没有这些输入）也撞同一文件：同 key
    expect(heldoutPoolClaimKeyOf({ seedPools: f.seedPools, heldoutPoolId: heldoutPool.id })).toBe(key)

    // ② 给池改名 + 把 frozenAt 往前挪：同一把锁（这两个字段不进指纹）
    const relabeled: SeedPoolsV1 = {
      ...f.seedPools,
      frozenAt: "2026-01-01T00:00:00.000Z",
      pools: f.seedPools.pools.map((pool) => (pool.id === heldoutPool.id ? { ...pool, id: "H2" } : pool)),
    }
    expect(heldoutPoolClaimKeyOf({ seedPools: relabeled, heldoutPoolId: "H2" })).toBe(key)
    await expect(claimHeldoutPoolOnce({
      seedPools: relabeled,
      heldoutPoolId: "H2",
      claimedAt: "2026-11-24T00:00:00.000Z",
      claimsRoot,
    })).rejects.toBeInstanceOf(V3HeldoutPoolConsumedError)

    // ③ 认领文件只写一次：目录里只有这一个 key
    expect(readdirSync(claimsRoot)).toEqual([`${key}.json`])
  })

  it("换 H 种子集（或派生版本）才是另一把锁；池顺序不影响指纹", async () => {
    const f = await fixture("v3-postfreeze-claim-identity")
    const heldoutPool = f.seedPools.pools.find((pool) => pool.role === "heldout")!
    const base = heldoutPoolIdentityOf({ seedPools: f.seedPools, heldoutPoolId: heldoutPool.id })
    expect(base.rawSeeds).toEqual([...heldoutPool.rawSeeds].sort((a, b) => a - b))
    const baseKey = heldoutPoolClaimKeyOf({ seedPools: f.seedPools, heldoutPoolId: heldoutPool.id })

    // 池清单顺序变了、种子清单顺序变了：指纹不变（升序归一）
    const shuffled: SeedPoolsV1 = {
      ...f.seedPools,
      pools: [...f.seedPools.pools].reverse().map((pool) => (pool.id === heldoutPool.id
        ? { ...pool, rawSeeds: [...pool.rawSeeds].reverse() }
        : pool)),
    }
    expect(heldoutPoolClaimKeyOf({ seedPools: shuffled, heldoutPoolId: heldoutPool.id })).toBe(baseKey)

    // 换种子（派生清单一并重算，池配置仍然合法）⇒ 另一把锁
    const rotated: SeedPoolsV1 = {
      ...f.seedPools,
      pools: f.seedPools.pools.map((pool) => {
        if (pool.id !== heldoutPool.id) return pool
        const rawSeeds = [...pool.rawSeeds, 424242462]
        return { ...pool, rawSeeds, derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)) }
      }),
    }
    expect(heldoutPoolClaimKeyOf({ seedPools: rotated, heldoutPoolId: heldoutPool.id })).not.toBe(baseKey)

    // 派生版本变了 ⇒ 同一批 raw seed 推出不同的局 ⇒ 另一把锁
    const redrived: SeedPoolsV1 = { ...f.seedPools, deriveVersion: f.seedPools.deriveVersion + 1 }
    expect(heldoutPoolClaimKeyOf({ seedPools: redrived, heldoutPoolId: heldoutPool.id })).not.toBe(baseKey)
  })

  it("H 池没有种子 ⇒ 拒（没有种子就没有可认领的 H）", async () => {
    const f = await fixture("v3-postfreeze-claim-empty")
    const heldoutPool = f.seedPools.pools.find((pool) => pool.role === "heldout")!
    const empty: SeedPoolsV1 = {
      ...f.seedPools,
      pools: f.seedPools.pools.map((pool) => (pool.id === heldoutPool.id ? { ...pool, rawSeeds: [], derivedSeeds: [] } : pool)),
    }
    expect(() => heldoutPoolIdentityOf({ seedPools: empty, heldoutPoolId: heldoutPool.id }))
      .toThrow(/没有 raw seed/)
  })
})

describe("deriveHeldoutWorkspaceRoot：真实工作区根由 run 目录反推（冒充 --workspace-root 被拒）", () => {
  /** 造一组「run 目录 + manifest.outDir」：run 目录都在 root 下 */
  function runsOf(root: string): { arm: string; runDir: string; outDir: string }[] {
    return ["v3-mental", "v3-tool", "v3-me-mental", "v3-me-tool"].map((arm) => ({
      arm,
      runDir: join(root, "runs", arm),
      outDir: `runs/${arm}`,
    }))
  }

  it("run 目录与声明的根一致 ⇒ 通过，认领位置落在该根内", async () => {
    const root = await mkdtemp(join(ROOT, "ws-derived-"))
    const realRoot = await realpath(root)
    const check = await deriveHeldoutWorkspaceRoot({ runs: runsOf(root), claimedWorkspaceRoot: root })
    expect(check.errors).toEqual([])
    expect(check.ok).toBe(true)
    expect(check.workspaceRoot).toBe(realRoot)
    expect(check.claimsRoot).toBe(heldoutClaimsRootOf(realRoot))
    // 认领目录落在真实工作区内的固定位置（换工作区根就换位置 ⇒ 所以根必须先核实）
    expect(check.claimsRoot!.startsWith(realRoot)).toBe(true)
    expect(check.claimsRoot).toBe(join(realRoot, ...V3_HELDOUT_CLAIMS_PATH))
  })

  it("换一个 --workspace-root（冒充）⇒ 拒：认领位置不跟着旗标走", async () => {
    const root = await mkdtemp(join(ROOT, "ws-real-"))
    const spoof = await mkdtemp(join(ROOT, "ws-spoof-"))
    const check = await deriveHeldoutWorkspaceRoot({ runs: runsOf(root), claimedWorkspaceRoot: spoof })
    expect(check.ok).toBe(false)
    expect(check.workspaceRoot).toBeNull()
    expect(check.claimsRoot).toBeNull()
    expect(check.errors.join("\n")).toContain("不一致")
  })

  it("run 目录不以 manifest.outDir 结尾 / 四臂根不一致 ⇒ 拒", async () => {
    const a = await mkdtemp(join(ROOT, "ws-a-"))
    const b = await mkdtemp(join(ROOT, "ws-b-"))
    const mixed = [
      { arm: "v3-mental", runDir: join(a, "runs", "v3-mental"), outDir: "runs/v3-mental" },
      { arm: "v3-tool", runDir: join(b, "runs", "v3-tool"), outDir: "runs/v3-tool" },
    ]
    const disagreement = await deriveHeldoutWorkspaceRoot({ runs: mixed, claimedWorkspaceRoot: a })
    expect(disagreement.ok).toBe(false)
    expect(disagreement.errors.join("\n")).toContain("不一致")
    // run 目录并不是 outDir 的产物位置
    const mismatched = await deriveHeldoutWorkspaceRoot({
      runs: [{ arm: "v3-mental", runDir: join(a, "other", "v3-mental"), outDir: "runs/v3-mental" }],
      claimedWorkspaceRoot: a,
    })
    expect(mismatched.ok).toBe(false)
    expect(mismatched.errors.join("\n")).toContain("不以 manifest.outDir")
    // 没有 run 目录
    const empty = await deriveHeldoutWorkspaceRoot({ runs: [], claimedWorkspaceRoot: a })
    expect(empty.ok).toBe(false)
    expect(empty.errors.join("\n")).toContain("没有可用的 run 目录")
  })
})

describe("真实 H 执行（runV3Games）：产物、计费与一次性", () => {
  it("逐行为跑真引擎对局，胜负平来自终局；台账独立；换目录不能重读", async () => {
    const f = await fixture("v3-postfreeze-execute")
    const heldoutPool = f.seedPools.pools.find((pool) => pool.role === "heldout")!
    const secondPortfolio = await secondPortfolioOf(f.built.candidatePortfolioPath)
    const behaviors: V3HeldoutBehaviorInput[] = [
      { behaviorId: BEHAVIOR_A, portfolio: f.built.candidatePortfolioPath },
      { behaviorId: BEHAVIOR_B, portfolio: secondPortfolio },
    ]
    const plan = planV3HeldoutGames({
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      behaviors,
      maxGames: 10_000,
    })
    expect(plan.errors).toEqual([])
    expect(plan.ok).toBe(true)

    const heldoutRoot = join(f.workspaceRoot, "heldout")
    const claimsRoot = heldoutClaimsRootOf(f.workspaceRoot)
    const ports = createV3HeldoutGamesPorts({
      plan,
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      heldoutRoot,
      claimsRoot,
      accessedAt: "2026-11-22T00:00:00.000Z",
    })

    const scores = []
    for (const behavior of plan.behaviors) {
      const score = await ports.scoreBehavior({
        behaviorId: behavior.behaviorId,
        portfolio: behavior.portfolio,
        heldoutPoolId: heldoutPool.id,
        rawSeeds: [...heldoutPool.rawSeeds],
      })
      scores.push(score)
      // 真实读数：胜负平必须恰好覆盖场数（不补 0、不重复计）
      expect(score.games).toBe(behavior.games)
      expect(score.wins + score.losses + score.draws).toBe(score.games)
      // H 执行没有 LLM：calls / tokens 恒 0
      expect(score.calls).toBe(0)
      expect(score.tokens).toBe(0)
      // 真实产物落在独立目录（每格一个 run 目录）
      for (const contest of behavior.contests) {
        const runDir = join(heldoutRoot, behavior.behaviorId, "runs", contest.groupId)
        const summary = JSON.parse(await readFile(join(runDir, "summary.json"), "utf8")) as {
          games: number
          seatPairs: boolean
          seedPool?: { pool: string; poolId: string }
        }
        expect(summary.games).toBe(contest.games)
        expect(summary.seatPairs).toBe(true)
        expect(summary.seedPool?.pool).toBe("heldout")
        expect(summary.seedPool?.poolId).toBe(heldoutPool.id)
        // 两座都要真的落盘（planSide 0 / 1 各一场 ⇒ 两个 game 目录）
        const gameDirs = readdirSync(runDir).filter((name) => name.startsWith("game-"))
        expect(gameDirs).toHaveLength(contest.games)
      }
    }

    // 认领落在用户级固定根下的这个 key（库层注入的临时根；默认根不接受任何旗标改变）
    expect(ports.claim()).not.toBeNull()
    expect(ports.claim()!.path).toBe(join(claimsRoot, `${heldoutPoolClaimKeyOf({ seedPools: f.seedPools, heldoutPoolId: heldoutPool.id })}.json`))

    // 独立台账：只消耗 games，累计 = 总场数
    const committed = await ports.ledgerCommitted()
    expect(committed?.games).toBe(plan.totalGames)
    expect(committed?.calls).toBe(0)
    expect(committed?.tokens).toBe(0)
    const ledger = await BudgetLedger.open(join(heldoutRoot, "budget"))
    const snapshot = await ledger.snapshot()
    expect(snapshot.config.maxGames).toBe(10_000)
    expect(snapshot.totals.gamesSettled).toBe(plan.totalGames)
    expect(snapshot.totals.gamesReleased).toBe(0)

    // 同一个 H 再开一个端口（换 analysis 目录/换预注册都不给第二把锁）
    await expect(claimHeldoutPoolOnce({
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      claimedAt: "2026-11-23T00:00:00.000Z",
      claimsRoot,
    })).rejects.toBeInstanceOf(V3HeldoutPoolConsumedError)
  }, 600_000)

  it("端口拒绝临时换种子 / 换树 / 重复打分（无主读数一律拒）", async () => {
    const f = await fixture("v3-postfreeze-port-guards")
    const heldoutPool = f.seedPools.pools.find((pool) => pool.role === "heldout")!
    const plan = planV3HeldoutGames({
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      behaviors: [{ behaviorId: BEHAVIOR_A, portfolio: f.built.candidatePortfolioPath }],
      maxGames: 10_000,
    })
    expect(plan.ok).toBe(true)
    const ports = createV3HeldoutGamesPorts({
      plan,
      workspaceRoot: f.workspaceRoot,
      config: f.config,
      seedPools: f.seedPools,
      heldoutPoolId: heldoutPool.id,
      heldoutRoot: join(f.workspaceRoot, "heldout"),
      accessedAt: "2026-11-22T00:00:00.000Z",
    })
    // 未知行为
    await expect(ports.scoreBehavior({
      behaviorId: "c3".repeat(32),
      portfolio: f.built.candidatePortfolioPath,
      heldoutPoolId: heldoutPool.id,
      rawSeeds: [...heldoutPool.rawSeeds],
    })).rejects.toThrow(/没有行为/)
    // 临时换种子
    await expect(ports.scoreBehavior({
      behaviorId: BEHAVIOR_A,
      portfolio: f.built.candidatePortfolioPath,
      heldoutPoolId: heldoutPool.id,
      rawSeeds: [1],
    })).rejects.toThrow(/种子与赛程冻结的种子不同/)
    // 换树
    await expect(ports.scoreBehavior({
      behaviorId: BEHAVIOR_A,
      portfolio: join(f.workspaceRoot, "elsewhere.json"),
      heldoutPoolId: heldoutPool.id,
      rawSeeds: [...heldoutPool.rawSeeds],
    })).rejects.toThrow(/portfolio 与赛程不一致/)
    // 被拒的调用没有烧掉认领（一个 H 都没读）
    expect(ports.claim()).toBeNull()
    expect(await ports.ledgerCommitted()).toBeNull()
  })
})
