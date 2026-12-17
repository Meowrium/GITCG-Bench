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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-cycle 测试：**真实临时文件 + 真实 gate + 真实 seedPools 两座**，只把
 * author / evidence / revise / compare / rate / usage 这些模型侧端口换成 mock。
 *
 * 覆盖口径（每条都对应 cycle 的一处契约）：
 * 1. `r0 → fast ×2 拒绝 → slow`：轮次推进、path 选择、slow 采纳或普通 inconclusive 保父；
 * 2. **父树不变**：kept-parent 的轮次里 `selected` 仍是原父；revise 拿到的父是副本，
 *    就地改写不会污染被保留的父；
 * 3. **只给模型训练 dirs**：`revise()` 的入参只有 `{parent, path, round, trainingDirs, outDir}`，
 *    `trainingDirs` 恰等于本轮 parent 证据批次给的那些，不含评级目录、不含 H；
 * 4. **公参退化保父**：evolution 显著更强但异构公开参照退化 ⇒ `keep-parent`；
 * 5. **H 从不读取**：所有 evidence/rate 调用的池与 seed 都不落 H；
 * 6. **checkpoint 按已花预算**：每个 `checkpoint-r*.json` 的 `spent` = 该次 `usage()` 的读数；
 * 7. **未修改旧目录**：同一 outDir 重跑被拒（`wx` / 非递归 mkdir），旧文件逐字节不变；
 *    预置的轮次目录不被写入。
 *
 * gate 用**真** `judgeV3Gate`（不 mock）：所以 mock 的 compare 必须产出满足真闸默认口径的
 * 配对读数（evolution ≥8 条、每个公开参照 ≥4 条、每 seed 两座齐）。座次会翻转"谁是赢家"
 * （`gateScoreOf`），`winPair`/`losePair` 已把该翻转写死。
 */

import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  runV3Cycle,
  v3BehaviorId,
  type CycleEvidence,
  type V3Artifact,
  type V3CyclePorts,
  type V3Path,
} from "./v3-cycle.js"
import type { V3GatePoolInput } from "./v3-gate.js"
import type { GateSeedPair } from "../plan-gate.js"
import type { SeedPoolV1, SeedPoolsV1 } from "../seed-pools.js"

// ── 通用夹具 ──────────────────────────────────────────────────────────

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** 真实临时目录（mkdtemp 已创建它；cycle 要求 outDir 事先存在） */
async function newOutDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "v3-cycle-"))
  tempDirs.push(dir)
  return dir
}

const HELDOUT_SEEDS = [9001, 9002]

/**
 * 冻结种子池夹具：E0..E3（evidence）+ V0..V3（rating）+ H1（heldout）。
 * cycle 会读 E_0/E_r 与 V_0/V_r，故回合数 ≤ 3 时够用。
 * `derivedSeeds` 只做类型占位——`readSeedPool` 不校验派生清单（那是 validate 的事）。
 */
function seedPoolsFixture(): SeedPoolsV1 {
  const pool = (id: string, role: SeedPoolV1["role"], round: number | null, rawSeeds: number[]): SeedPoolV1 => ({
    id,
    role,
    round,
    rawSeeds,
    derivedSeeds: [],
    visibleArtifacts: [],
  })
  const pools: SeedPoolV1[] = [
    pool("E0", "evidence", 0, [1001, 1002]),
    pool("V0", "rating", 0, [2001, 2002]),
    pool("E1", "evidence", 1, [1101, 1102]),
    pool("V1", "rating", 1, [2101, 2102]),
    pool("E2", "evidence", 2, [1201, 1202]),
    pool("V2", "rating", 2, [2201, 2202]),
    pool("E3", "evidence", 3, [1301, 1302]),
    pool("V3", "rating", 3, [2301, 2302]),
    pool("H1", "heldout", null, [...HELDOUT_SEEDS]),
  ]
  return { schema: "seed-pools/1", deriveVersion: 1, frozenAt: "2026-12-05T00:00:00.000Z", pools, rotation: [] } as unknown as SeedPoolsV1
}

// ── 真闸口径的配对读数（座次会翻转赢家）──────────────────────────────

const planWinnerOn = (seat: 0 | 1): 0 | 1 => (seat === 0 ? 0 : 1)
const oppWinnerOn = (seat: 0 | 1): 0 | 1 => (seat === 0 ? 1 : 0)

/** child（revised）胜 ⇒ 差分 +1 */
const winPair = (seed: number, seat: 0 | 1): GateSeedPair =>
  ({ seed, planSide: seat, baseWinner: oppWinnerOn(seat), revisedWinner: planWinnerOn(seat), baseRounds: 6, revisedRounds: 6 })
/** child 负 ⇒ 差分 −1 */
const losePair = (seed: number, seat: 0 | 1): GateSeedPair =>
  ({ seed, planSide: seat, baseWinner: planWinnerOn(seat), revisedWinner: oppWinnerOn(seat), baseRounds: 6, revisedRounds: 6 })
/** 每个 seed 两座齐 */
const seatPairs = (seeds: readonly number[], make: (seed: number, seat: 0 | 1) => GateSeedPair): GateSeedPair[] =>
  seeds.flatMap((seed) => [make(seed, 0), make(seed, 1)])

/** 测试剧本：本轮 gate 应当看到什么样的配对读数 */
type Script = "adopt" | "inconclusive" | "ref-regress"

function poolsFor(script: Script): V3GatePoolInput[] {
  const evolution: V3GatePoolInput = {
    label: "E_r",
    kind: "evolution",
    // adopt：4 seed × 2 seat 全 +1 ⇒ CI [1,1] 下界 > 0
    // inconclusive：2 seed 胜 + 2 seed 负 ⇒ 均值 0，CI 跨 0
    pairs: script === "inconclusive"
      ? [...seatPairs([1, 2], winPair), ...seatPairs([3, 4], losePair)]
      : seatPairs([1, 2, 3, 4], winPair),
  }
  const refA: V3GatePoolInput = { label: "ref_a", kind: "public-ref", pairs: seatPairs([101, 102], winPair) }
  const refB: V3GatePoolInput = {
    label: "ref_b",
    kind: "public-ref",
    // 公参退化：全负 ⇒ reject 类；evolution 再强也保父
    pairs: script === "ref-regress" ? seatPairs([201, 202], losePair) : seatPairs([201, 202], winPair),
  }
  return [evolution, refA, refB]
}

// ── mock 端口（真实落盘）──────────────────────────────────────────────

interface Batch extends CycleEvidence {
  poolId: string
  seeds: number[]
  plan: string
  label: string
}

interface ReviseCall {
  keys: string[]
  parent: V3Artifact
  path: V3Path
  round: number
  trainingDirs: readonly string[]
  outDir: string
}

interface PortLog {
  author: number
  evidence: Array<{ plan: string; poolId: string; seeds: number[]; dir: string; label: string }>
  revise: ReviseCall[]
  compare: Array<{ round: number | null; basePool: string; childPool: string }>
  rate: Array<{ plan: string; poolId: string; seeds: number[]; dir: string }>
  usage: number
}

interface Harness {
  ports: V3CyclePorts<Batch>
  log: PortLog
  /** 每次 usage() 的返回值序列（验证 checkpoint 的 spent 读数） */
  usageReadings: Array<{ games: number; calls: number; tokens: number }>
}

/**
 * 端口 mock。`scripts[round]` 决定该轮 compare 给真闸喂什么读数；
 * `noOpRound` 让该轮 revise 返回与父**相同**的 behaviorId（机制 no-op 短路）。
 */
function makeHarness(options?: { scripts?: Record<number, Script>; noOpRound?: number; mutateParent?: boolean }): Harness {
  const scripts = options?.scripts ?? { 1: "inconclusive", 2: "inconclusive", 3: "adopt" }
  const log: PortLog = { author: 0, evidence: [], revise: [], compare: [], rate: [], usage: 0 }
  const usageReadings: Array<{ games: number; calls: number; tokens: number }> = []
  let currentRound: number | null = null
  // 非确定性证据标记：每次 evidence 落盘的内容都不同（含调用序号 + 随机数）。
  // 因此"旧 r0 证据被重写"这件事在字节层面一定可见——不需要靠 mock 的确定性来掩盖。
  let evidenceNonce = 0

  const writeEvidenceFile = async (dir: string, name: string, body: unknown, fresh = true): Promise<void> => {
    await mkdir(dir, { recursive: fresh })
    await writeFile(join(dir, name), JSON.stringify(body, null, 2) + "\n")
  }

  const ports: V3CyclePorts<Batch> = {
    async author(): Promise<V3Artifact> {
      log.author += 1
      return { portfolio: "parent-plan-v0", behaviorId: "bhv-parent" }
    },
    async evidence(artifact: V3Artifact, pool: SeedPoolV1, dir: string): Promise<Batch> {
      log.evidence.push({ plan: artifact.portfolio, poolId: pool.id, seeds: [...pool.rawSeeds], dir, label: `${artifact.portfolio}@${pool.id}` })
      // 真实落盘：证据目录 + 逐局目录（trainingDirs 指向它们）
      const trainingDirs = pool.rawSeeds.map((seed) => join(dir, "battles", pool.id, `game-${seed}`))
      evidenceNonce += 1
      const nonce = `evidence#${evidenceNonce}-${Math.random().toString(36).slice(2)}`
      await writeEvidenceFile(dir, "summary.json", { nonce, pool: pool.id, plan: artifact.portfolio, seeds: pool.rawSeeds })
      for (const battleDir of trainingDirs) {
        await writeEvidenceFile(battleDir, "result.json", { nonce, seed: Number(battleDir.split("game-")[1]), plan: artifact.portfolio })
      }
      return { trainingDirs, poolId: pool.id, seeds: [...pool.rawSeeds], plan: artifact.portfolio, label: `${artifact.portfolio}@${pool.id}` }
    },
    async revise(input): Promise<V3Artifact> {
      currentRound = input.round
      log.revise.push({
        keys: Object.keys(input).sort(),
        parent: input.parent,
        path: input.path,
        round: input.round,
        trainingDirs: input.trainingDirs,
        outDir: input.outDir,
      })
      // 敌意改写：证明 cycle 交来的是副本，改它不会污染被保留的父
      if (options?.mutateParent === true) {
        input.parent.portfolio = "MUTATED"
        input.parent.behaviorId = "MUTATED"
      }
      await writeEvidenceFile(input.outDir, "proposal.json", { round: input.round, parent: input.parent.portfolio })
      const noOp = options?.noOpRound === input.round
      return noOp
        ? { portfolio: "child-same-behavior", behaviorId: "bhv-parent" }
        : { portfolio: `child-r${input.round}-${input.path}`, behaviorId: `bhv-child-r${input.round}` }
    },
    compare(base: Batch, child: Batch): readonly V3GatePoolInput[] {
      log.compare.push({ round: currentRound, basePool: base.poolId, childPool: child.poolId })
      return poolsFor(scripts[currentRound ?? -1] ?? "inconclusive")
    },
    async rate(artifact: V3Artifact, pool: SeedPoolV1, dir: string): Promise<void> {
      log.rate.push({ plan: artifact.portfolio, poolId: pool.id, seeds: [...pool.rawSeeds], dir })
      await writeEvidenceFile(dir, "rating.json", { pool: pool.id, plan: artifact.portfolio })
    },
    async usage(): Promise<{ games: number; calls: number; tokens: number }> {
      log.usage += 1
      // 读数**由已发生的端口活动推导**（不是自增计数器）：
      // - `games` 同时计入 evidence 与 rate 的花费 ⇒ 若评级被挪到 checkpoint 之后，
      //   该轮的 games 会少掉 `rate.length * 5`，测试立刻变红；
      // - `calls` = 此刻已完成的评级次数 ⇒ 直接证明"checkpoint 在评级之后"；
      // - `tokens` = 已完成的 revise 次数（模型侧的调用成本）。
      const reading = {
        games: log.evidence.length * 2 + log.rate.length * 5,
        calls: log.rate.length,
        tokens: log.revise.length,
      }
      usageReadings.push(reading)
      return reading
    },
  }
  return { ports, log, usageReadings }
}

/** 递归罗列 outDir 下所有文件 → 内容（用于"旧目录逐字节不变"断言） */
async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else out[full.slice(root.length + 1)] = await readFile(full, "utf8")
    }
  }
  await walk(root)
  return out
}

/** 读某个轮次目录下的 gate.json */
async function readGate(outDir: string, round: number): Promise<{
  round: number
  parent: V3Artifact
  child: V3Artifact
  path: { mode: V3Path; reasons: string[] }
  gate: { decision: string; guard: string | null; reason: string }
  nextState: { round: number; lastSlowRound: number; fastRejectedStreak: number }
}> {
  return JSON.parse(await readFile(join(outDir, `r${round}`, "gate.json"), "utf8")) as never
}

// ── 1. 轮次推进：r0 → fast ×2 拒绝 → slow ────────────────────────────

describe("v3-cycle：r0 → fast ×2 拒绝 → slow", () => {
  it("slow 采纳：selected 换成 child，scheduler 在 slow 轮复位", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "adopt" } })
    const result = await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports })

    // 轮次路径：fast, fast, slow（streak 在第 2 轮后达到 2）
    expect((await readGate(outDir, 1)).path.mode).toBe("fast")
    expect((await readGate(outDir, 2)).path.mode).toBe("fast")
    const r3 = await readGate(outDir, 3)
    expect(r3.path.mode).toBe("slow")
    expect(r3.path.reasons).toEqual(["fast-rejected-streak 2 >= 2"])

    // 前两轮 keep-parent，第三轮 adopt
    expect((await readGate(outDir, 1)).gate.decision).toBe("keep-parent")
    expect((await readGate(outDir, 2)).gate.decision).toBe("keep-parent")
    expect(r3.gate.decision).toBe("adopt")
    expect(r3.gate.guard).toBeNull()

    // 采纳后 selected = child；scheduler = slow 轮复位
    expect(result.selected).toEqual({ portfolio: "child-r3-slow", behaviorId: "bhv-child-r3" })
    expect(result.scheduler).toEqual({ round: 3, lastSlowRound: 3, fastRejectedStreak: 0 })

    // checkpoints：r0..r3 四条，r3 记录被采纳的 child
    expect(result.checkpoints.map((c) => c.round)).toEqual([0, 1, 2, 3])
    expect(result.checkpoints.map((c) => c.behaviorId)).toEqual(["bhv-parent", "bhv-parent", "bhv-parent", "bhv-child-r3"])
  })

  it("slow 普通 inconclusive：一律保父（V3 不放行 inconclusive）", async () => {
    const outDir = await newOutDir()
    const { ports } = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "inconclusive" } })
    const result = await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports })

    const r3 = await readGate(outDir, 3)
    expect(r3.path.mode).toBe("slow")
    expect(r3.gate.decision).toBe("keep-parent")
    expect(r3.gate.guard).toBe("inconclusive")
    // 父树不变：selected 仍是 r0 的 author 产物
    expect(result.selected).toEqual({ portfolio: "parent-plan-v0", behaviorId: "bhv-parent" })
    expect(result.checkpoints.every((c) => c.behaviorId === "bhv-parent")).toBe(true)
    // 三轮都是 keep-parent ⇒ streak 累到 3，lastSlowRound 仍为 0（没有真正跑过 slow？有：第 3 轮是 slow）
    expect(result.scheduler).toEqual({ round: 3, lastSlowRound: 3, fastRejectedStreak: 0 })
  })

  it("轮次路径在 2 轮内不会提前 slow（streak 未满、周期未到）", async () => {
    const outDir = await newOutDir()
    const { ports } = makeHarness({ scripts: { 1: "inconclusive", 2: "adopt" } })
    await runV3Cycle({ rounds: 2, seedPools: seedPoolsFixture(), outDir, ports })
    expect((await readGate(outDir, 1)).path.mode).toBe("fast")
    expect((await readGate(outDir, 2)).path.mode).toBe("fast")
  })

  it("机制 no-op（behaviorId 相同）⇒ 跳过 child 证据与 compare，直接保父", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ noOpRound: 1, scripts: { 1: "adopt", 2: "inconclusive", 3: "inconclusive" } })
    const result = await runV3Cycle({ rounds: 1, seedPools: seedPoolsFixture(), outDir, ports })
    const r1 = await readGate(outDir, 1)
    expect(r1.gate.guard).toBe("no-op")
    expect(r1.gate.decision).toBe("keep-parent")
    // 短路：该轮只有 parent 证据，没有 child 证据，也没有 compare
    expect(log.evidence.filter((e) => e.dir.startsWith(join(outDir, "r1"))).map((e) => e.dir.endsWith("parent") ? "parent" : "child"))
      .toEqual(["parent"])
    expect(log.compare).toHaveLength(0)
    expect(result.selected.behaviorId).toBe("bhv-parent")
  })
})

// ── 2. 父树不变 + 只给训练 dirs ───────────────────────────────────────

describe("v3-cycle：父树不变 / 只把训练 dirs 交给模型", () => {
  it("kept-parent 的轮次里，每轮都从同一个父重跑证据，父对象不被污染", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "inconclusive" }, mutateParent: true })
    const result = await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports })

    // 敌意 revise 把入参父改成 MUTATED —— 被保留的父必须不变
    expect(result.selected).toEqual({ portfolio: "parent-plan-v0", behaviorId: "bhv-parent" })
    // 每轮的 parent 证据都跑在同一个计划上（P 在 E_r 上重放，而不是拿上一轮的 E）
    const parentEvidence = log.evidence.filter((e) => e.plan === "parent-plan-v0")
    expect(parentEvidence.map((e) => e.poolId)).toEqual(["E0", "E1", "E2", "E3"])
    expect(log.evidence.filter((e) => e.plan === "MUTATED")).toHaveLength(0)
  })

  it("revise() 的入参只有 {parent, path, round, trainingDirs, outDir}，trainingDirs = 本轮 parent 证据的训练集", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "inconclusive" } })
    await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports })

    expect(log.revise).toHaveLength(3)
    for (const [i, call] of log.revise.entries()) {
      const round = i + 1
      expect(call.keys).toEqual(["outDir", "parent", "path", "round", "trainingDirs"])
      expect(call.round).toBe(round)
      expect(call.path).toMatch(/^(fast|slow)$/)
      // 训练 dirs 恰等于该轮 parent 证据批次返回的那些（不多不少）
      const parentBatch = log.evidence.find((e) => e.dir === join(outDir, `r${round}`, "parent"))!
      expect(call.trainingDirs).toHaveLength(parentBatch.seeds.length)
      for (const dir of call.trainingDirs) {
        expect(dir.startsWith(parentBatch.dir)).toBe(true)
        expect(dir).not.toContain("rating")
        // 真实存在：训练 dirs 指向真实落盘的逐局目录
        expect((await stat(dir)).isDirectory()).toBe(true)
      }
      // 没有把评级目录 / 校验结论塞给模型
      expect(call.trainingDirs.some((d) => d.includes("/rating"))).toBe(false)
    }
  })
})

// ── 3. 公参退化 ⇒ 保父 ───────────────────────────────────────────────

describe("v3-cycle：异构公开参照退化 ⇒ 保父", () => {
  it("evolution 显著更强但公参退化，slow 轮仍 keep-parent", async () => {
    const outDir = await newOutDir()
    const { ports } = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "ref-regress" } })
    const result = await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports })

    const r3 = await readGate(outDir, 3)
    expect(r3.path.mode).toBe("slow")
    expect(r3.gate.decision).toBe("keep-parent")
    expect(r3.gate.guard).toBe("public-ref-regressed")
    expect(r3.gate.reason).toContain("ref_b")
    expect(result.selected).toEqual({ portfolio: "parent-plan-v0", behaviorId: "bhv-parent" })
  })
})

// ── 4. H 从不读取 ────────────────────────────────────────────────────

describe("v3-cycle：H（heldout）从不读取", () => {
  it("evidence / rate 的池与 seed 都不落 H；产物目录里没有 H 痕迹", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "adopt" } })
    await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports })

    const allCalls = [
      ...log.evidence.map((e) => ({ poolId: e.poolId, seeds: e.seeds })),
      ...log.rate.map((r) => ({ poolId: r.poolId, seeds: r.seeds })),
    ]
    expect(allCalls.length).toBeGreaterThan(0)
    for (const call of allCalls) {
      expect(call.poolId).not.toBe("H1")
      expect(call.seeds.some((seed) => HELDOUT_SEEDS.includes(seed))).toBe(false)
    }
    // 池序列：r0 只有 parent（E0）；r1..r3 各有 parent 与 child 两次（同一 E_r 上重放父 + 跑子）
    expect(log.evidence.map((e) => e.poolId)).toEqual(["E0", "E1", "E1", "E2", "E2", "E3", "E3"])
    expect(log.rate.map((r) => r.poolId)).toEqual(["V0", "V1", "V2", "V3"])
    // 落盘产物里也不出现 H 的 seed
    const tree = await snapshotTree(outDir)
    for (const [path, body] of Object.entries(tree)) {
      expect(path).not.toContain("H1")
      expect(HELDOUT_SEEDS.some((seed) => body.includes(String(seed)))).toBe(false)
    }
  })

  it("种子池访问控制兜底：H 段没有 reflect/rating 通道可读（拿不存在的代次即抛）", async () => {
    const outDir = await newOutDir()
    const { ports } = makeHarness()
    const pools = seedPoolsFixture()
    expect(pools.pools.some((p) => p.role === "heldout")).toBe(true)
    // cycle 只按 round 读 E/V；第 9 代不存在 ⇒ 抛（不会退化成读 H）
    await expect(runV3Cycle({ rounds: 9, seedPools: pools, outDir, ports })).rejects.toThrow(/找不到 E_4/)
  })
})

// ── 5. checkpoint 按已花预算 ─────────────────────────────────────────

describe("v3-cycle：checkpoint 记录已花预算（含本轮评级成本）", () => {
  it("每个 checkpoint-r*.json 的 spent = 该次 usage() 的读数，且与返回值/落盘一致", async () => {
    const outDir = await newOutDir()
    const { ports, usageReadings } = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "adopt" } })
    const result = await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports })

    // rounds=3 ⇒ checkpoint r0..r3 ⇒ usage() 恰被调用 4 次
    expect(usageReadings).toHaveLength(4)
    expect(result.checkpoints.map((c) => c.spent)).toEqual(usageReadings)

    for (const row of result.checkpoints) {
      const onDisk = JSON.parse(await readFile(join(outDir, `checkpoint-r${row.round}.json`), "utf8")) as {
        round: number
        portfolio: string
        behaviorId: string
        spent: { games: number; calls: number; tokens: number }
      }
      expect(onDisk.round).toBe(row.round)
      expect(onDisk.spent).toEqual(row.spent)
      expect(onDisk.behaviorId).toBe(row.behaviorId)
      // 预算单调递增（每轮都在花）
      expect(onDisk.spent.games).toBeGreaterThan(0)
    }
    // games = evidence×2 + rate×5：r0(1e,1r)=7 → r1(3e,2r)=16 → r2(5e,3r)=25 → r3(7e,4r)=34
    expect(result.checkpoints.map((c) => c.spent.games)).toEqual([7, 16, 25, 34])
    // tokens = 已完成的 revise 次数（r0 没有 revise）
    expect(result.checkpoints.map((c) => c.spent.tokens)).toEqual([0, 1, 2, 3])
  })

  it("成本记账顺序：**先定身份 → 再评级 → 最后 checkpoint**（防后来人把评级挪到选树前/后）", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "adopt" } })
    const result = await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports })

    // ① checkpoint 的 `calls` = 该时刻已完成的评级次数 ⇒ r{r} 的 checkpoint 必然在第 r 轮
    //    评级**之后**写出（若把 rate 挪到 checkpoint 之后，这里会变成 0/1/2/3 而不是 1/2/3/4）
    expect(result.checkpoints.map((c) => c.spent.calls)).toEqual([1, 2, 3, 4])

    // ② 评级的是**选中的那棵树**：adopt 轮（r3）评 child，keep-parent 轮评原父
    expect(log.rate.map((r) => r.plan)).toEqual(["parent-plan-v0", "parent-plan-v0", "parent-plan-v0", "child-r3-slow"])
    // ③ 评级池按代次推进 V0..V3，且评级目录在各自轮次下（路径分隔符归一，跨平台）
    expect(log.rate.map((r) => r.poolId)).toEqual(["V0", "V1", "V2", "V3"])
    expect(log.rate.map((r) => r.dir.slice(outDir.length).split("\\").join("/"))).toEqual([
      "/r0/rating", "/r1/rating", "/r2/rating", "/r3/rating",
    ])

    // ④ 评级结果**不回流**到任何模型侧端口：revise 的入参键与训练 dirs 都不含评级信息
    for (const call of log.revise) {
      expect(call.keys).toEqual(["outDir", "parent", "path", "round", "trainingDirs"])
      expect(call.trainingDirs.some((d) => d.includes("rating"))).toBe(false)
    }
    // ⑤ 评级目录真实落盘（void 端口也确有产物，只是没人读它）
    expect(JSON.parse(await readFile(join(outDir, "r3", "rating", "rating.json"), "utf8")))
      .toMatchObject({ pool: "V3", plan: "child-r3-slow" })
  })
})

// ── 6. 未修改旧目录 ──────────────────────────────────────────────────

describe("v3-cycle：未修改旧目录", () => {
  it("同一 outDir 重跑：在**任何端口运行之前**被拒（r0 占位），旧文件逐字节不变", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()

    const first = makeHarness({ scripts: { 1: "inconclusive", 2: "inconclusive", 3: "adopt" } })
    await runV3Cycle({ rounds: 3, seedPools: pools, outDir, ports: first.ports })
    const before = await snapshotTree(outDir)
    expect(Object.keys(before)).toContain("checkpoint-r0.json")
    expect(Object.keys(before)).toContain(join("r0", "evidence", "summary.json"))

    const second = makeHarness({ scripts: { 1: "adopt", 2: "adopt", 3: "adopt" } })
    await expect(runV3Cycle({ rounds: 3, seedPools: pools, outDir, ports: second.ports }))
      .rejects.toMatchObject({ code: "EEXIST" })

    // 关键：重跑**一个端口都没跑**（r0 在 author() 之前就被占位）
    // ——否则 evidence/rating 会先把上一轮的 r0 覆盖掉，才发现冲突。
    expect(second.log.author).toBe(0)
    expect(second.log.evidence).toHaveLength(0)
    expect(second.log.rate).toHaveLength(0)
    expect(second.log.revise).toHaveLength(0)
    // 旧产物逐字节不变（证据内容是**非确定性** nonce，被重写就一定会露馅）
    expect(await snapshotTree(outDir)).toEqual(before)
  })

  it("r0 命名空间先占位：author() 之前 r0 已存在（author 产物可落 runDir/author，不占 r0）", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ scripts: { 1: "inconclusive" } })
    // 探针：在 author() 里检查 r0 是否已被占位
    const seen: { r0ExistsAtAuthor: boolean } = { r0ExistsAtAuthor: false }
    const wrapped: V3CyclePorts<Batch> = {
      ...ports,
      async author() {
        seen.r0ExistsAtAuthor = (await stat(join(outDir, "r0")).catch(() => null)) !== null
        return ports.author()
      },
    }
    await runV3Cycle({ rounds: 1, seedPools: seedPoolsFixture(), outDir, ports: wrapped })
    expect(seen.r0ExistsAtAuthor).toBe(true)
    expect(log.author).toBe(1)
  })

  it("预置的轮次目录不被写入（mkdir 非递归 ⇒ EEXIST）", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()
    // 预先占住 r1
    await mkdir(join(outDir, "r1"))
    await writeFile(join(outDir, "r1", "placeholder.txt"), "keep me\n")

    const { ports } = makeHarness()
    await expect(runV3Cycle({ rounds: 2, seedPools: pools, outDir, ports }))
      .rejects.toMatchObject({ code: "EEXIST" })

    // r1 里只有我们放的占位文件：cycle 没有往里写任何东西
    expect(await readdir(join(outDir, "r1"))).toEqual(["placeholder.txt"])
    expect(await readFile(join(outDir, "r1", "placeholder.txt"), "utf8")).toBe("keep me\n")
    // r0 的 checkpoint 已经写完（partial progress 是预期行为，但没有任何轮次被改写）
    expect((await stat(join(outDir, "checkpoint-r0.json"))).isFile()).toBe(true)
  })

  it("r>=1 的已验证内容拒绝保父并继续；预算异常与 r0 起草失败仍 fatal", async () => {
    const outDir = await newOutDir()
    const harness = makeHarness()
    const originalRevise = harness.ports.revise.bind(harness.ports)
    harness.ports.revise = async (input) => {
      if (input.round === 1) throw Object.assign(new Error("轮次耗尽且无任何通过校验的 draft"), { name: "V3ActorError", code: "candidate-rejected" })
      return originalRevise(input)
    }
    const result = await runV3Cycle({ rounds: 3, seedPools: seedPoolsFixture(), outDir, ports: harness.ports })
    expect(result.checkpoints.map((row) => row.round)).toEqual([0, 1, 2, 3])
    const gate = JSON.parse(await readFile(join(outDir, "r1", "gate.json"), "utf8"))
    expect(gate.gate).toMatchObject({ decision: "keep-parent", guard: "proposal-rejected" })
    expect(gate.child).toMatchObject({ produced: false, portfolio: null, behaviorId: null })
    expect(result.checkpoints[1]!.behaviorId).toBe(result.checkpoints[0]!.behaviorId)
    expect(harness.log.rate.map((row) => row.poolId)).toEqual(["V0", "V1", "V2", "V3"])

    const fatalDir = await newOutDir()
    const fatal = makeHarness()
    fatal.ports.revise = async () => { throw new Error("cny-limit: budget exhausted") }
    await expect(runV3Cycle({ rounds: 1, seedPools: seedPoolsFixture(), outDir: fatalDir, ports: fatal.ports })).rejects.toThrow(/cny-limit/)
    expect(await stat(join(fatalDir, "checkpoint-r0.json")).then(() => true)).toBe(true)
    expect(await stat(join(fatalDir, "checkpoint-r1.json")).then(() => true).catch(() => false)).toBe(false)

    const initialDir = await newOutDir()
    const initial = makeHarness()
    initial.ports.author = async () => { throw new Error("initial draft rejected") }
    await expect(runV3Cycle({ rounds: 1, seedPools: seedPoolsFixture(), outDir: initialDir, ports: initial.ports })).rejects.toThrow(/initial draft rejected/)
    expect(await stat(join(initialDir, "checkpoint-r0.json")).then(() => true).catch(() => false)).toBe(false)
  })

  it("invalid generation count（rounds < 1 / 非整数）直接拒绝，不落任何文件", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()
    for (const rounds of [0, -1, 1.5, Number.NaN]) {
      const { ports } = makeHarness()
      await expect(runV3Cycle({ rounds, seedPools: pools, outDir, ports })).rejects.toThrow(/invalid generation count/)
    }
    expect(await readdir(outDir)).toEqual([])
  })
})

// ── 7. behaviorId 口径（机制 no-op 的依据）────────────────────────────

describe("v3BehaviorId：只比可执行语义", () => {
  const plan = {
    opening: { chooseActive: [{ characterDefId: 1104, reason: "首发" }], mulligan: [], reroll: [] },
    rules: [{ priority: 10, when: [], then: { action_case: "useSkill" }, reason: "r" }],
    fallback: { policy: "conservative" },
  }
  const layers = (p: object) => [{ route: "single:a", plan: p }, { route: "general", plan: p }]

  it("reason 文本不同 ⇒ behaviorId 相同（注释不算机制）", () => {
    const a = v3BehaviorId(layers(plan))
    const b = v3BehaviorId(layers({
      ...plan,
      rules: [{ priority: 10, when: [], then: { action_case: "useSkill" }, reason: "改了个说法" }],
    }))
    expect(b).toBe(a)
  })

  it("条件/动作/顺序改动 ⇒ behaviorId 变化", () => {
    const base = v3BehaviorId(layers(plan))
    const actionChanged = v3BehaviorId(layers({
      ...plan,
      rules: [{ priority: 10, when: [], then: { action_case: "elementalTuning" }, reason: "r" }],
    }))
    expect(actionChanged).not.toBe(base)
    const orderChanged = v3BehaviorId(layers({
      ...plan,
      rules: [
        { priority: 10, when: [], then: { action_case: "elementalTuning" }, reason: "r" },
        { priority: 20, when: [], then: { action_case: "useSkill" }, reason: "r" },
      ],
    }))
    expect(orderChanged).not.toBe(base)
    // 层路由不同 ⇒ 不同
    const otherRoute = v3BehaviorId([{ route: "single:b", plan }, { route: "general", plan }])
    expect(otherRoute).not.toBe(base)
  })

  it("keeps resource budgets and selectCard decisions, ignores intent annotations", () => {
    const intent = { id: "r1", rules: plan.rules, entry_priority: 1 }
    const parent = { ...plan, intents: [intent] }
    const baseline = v3BehaviorId(layers(parent))
    expect(v3BehaviorId(layers({ ...parent, intents: [{ ...intent, label: "new title", kind: "burst", evidence: { confidence: 0.9 } }] }))).toBe(baseline)
    for (const change of [{ budget: { perTurn: [{ diceMax: 6, when: [] }] } }, { selectCard: [{ choose: { cardDefId: 322012 } }] }, { values: { "defId:322012": { value: 3 } } }]) expect(v3BehaviorId(layers({ ...parent, ...change }))).not.toBe(baseline)
  })

  it("只比可执行段（author/createdAt/planId 等元数据不参与）", () => {
    const base = v3BehaviorId(layers(plan))
    const withMeta = v3BehaviorId(layers({ ...plan, author: "m", createdAt: "2026-01-01", planId: "x", context: { deckCode: "D" } }))
    expect(withMeta).toBe(base)
  })
})

describe("v3-cycle：两阶段 E_r 切分与 r0/general-control.json 留痕", () => {
  it("Stage 1 非 inconclusive ⇒ 跳过 Stage 2；Stage 1 inconclusive ⇒ 跑 Stage 2 并合并比较；写 r0/general-control.json", async () => {
    const outDirAdopt = await newOutDir()
    const basePools = seedPoolsFixture()
    const eightSeedPools: SeedPoolsV1 = {
      ...basePools,
      pools: basePools.pools.map((p) =>
        p.id === "E1" ? { ...p, rawSeeds: [1101, 1102, 1103, 1104, 1105, 1106, 1107, 1108] } : p,
      ),
    }

    const runTwoStage = async (outDir: string, stage1Result: "adopt" | "inconclusive") => {
      const calls: Array<{ dir: string; slice?: { startSeedIndex?: number; seedCount?: number } }> = []
      const ports: V3CyclePorts<Batch> = {
        async author() {
          return { portfolio: "parent-v0", behaviorId: "bhv-p0" }
        },
        async evidence(artifact, pool, dir, slice) {
          calls.push({ dir, slice })
          const start = slice?.startSeedIndex ?? 0
          const count = slice?.seedCount ?? pool.rawSeeds.length
          const seeds = pool.rawSeeds.slice(start, start + count)
          await mkdir(dir, { recursive: true })
          await writeFile(join(dir, "summary.json"), JSON.stringify({ seeds }))
          return { trainingDirs: [dir], poolId: pool.id, seeds, plan: artifact.portfolio, label: dir }
        },
        async revise() {
          return { portfolio: "child-v1", behaviorId: "bhv-c1" }
        },
        sliceEvidence(batch, seeds) {
          const set = new Set(seeds)
          return { ...batch, seeds: batch.seeds.filter((s) => set.has(s)) }
        },
        mergeEvidence(first, second) {
          return { ...first, seeds: [...first.seeds, ...second.seeds] }
        },
        compare(base, child) {
          expect(base.seeds).toEqual(child.seeds)
          const seeds = child.seeds
          const evoPairs = (seedList: number[]) =>
            seeds.length === 2 && stage1Result === "inconclusive"
              ? [...seatPairs([seedList[0]!], winPair), ...seatPairs([seedList[1]!], losePair)]
              : stage1Result === "inconclusive"
                ? [...seatPairs([seedList[0]!], winPair), ...seatPairs([seedList[1]!], losePair), ...seatPairs(seedList.slice(2), winPair)]
                : seatPairs(seedList, winPair)
          return [
            { label: "evo-a", kind: "evolution" as const, pairs: evoPairs(seeds) },
            { label: "evo-b", kind: "evolution" as const, pairs: evoPairs(seeds) },
            { label: "ref-a", kind: "public-ref" as const, pairs: seatPairs(seeds, winPair) },
            { label: "ref-b", kind: "public-ref" as const, pairs: seatPairs(seeds, winPair) },
          ]
        },
        async rate() {},
        async generalControl(artifact, _base, pool, dir, opts) {
          return { schema: "v3-general-control/1", portfolio: artifact.portfolio, poolId: pool.id, dir, clusterBySeed: opts?.clusterBySeed === true }
        },
        async usage() {
          return { games: 0, calls: 0, tokens: 0 }
        },
      }
      await runV3Cycle({
        rounds: 1,
        seedPools: eightSeedPools,
        outDir,
        ports,
        options: { quickGamesPerOpponent: 4, fullGamesPerOpponent: 16, clusterBySeed: true, recordGeneralControl: true },
      })
      return calls
    }

    const callsAdopt = await runTwoStage(outDirAdopt, "adopt")
    expect(callsAdopt.some((c) => c.dir.endsWith("child-stage1") && c.slice?.startSeedIndex === 0 && c.slice?.seedCount === 2)).toBe(true)
    expect(callsAdopt.some((c) => c.dir.endsWith("child-stage2"))).toBe(false)
    const gateAdopt = JSON.parse(await readFile(join(outDirAdopt, "r1", "gate.json"), "utf8")) as { stage?: string; gate: { decision: string } }
    expect(gateAdopt.stage).toBe("quick")
    expect(gateAdopt.gate.decision).toBe("adopt")
    const controlJson = JSON.parse(await readFile(join(outDirAdopt, "r0", "general-control.json"), "utf8")) as { schema: string; clusterBySeed: boolean }
    expect(controlJson).toMatchObject({ schema: "v3-general-control/1", clusterBySeed: true })

    const outDirConfirm = await newOutDir()
    const callsConfirm = await runTwoStage(outDirConfirm, "inconclusive")
    expect(callsConfirm.some((c) => c.dir.endsWith("child-stage1") && c.slice?.seedCount === 2)).toBe(true)
    expect(callsConfirm.some((c) => c.dir.endsWith("child-stage2") && c.slice?.startSeedIndex === 2 && c.slice?.seedCount === 6)).toBe(true)
    const gateConfirm = JSON.parse(await readFile(join(outDirConfirm, "r1", "gate.json"), "utf8")) as { stage?: string; stage1Gate?: { guard: string }; gate: { decision: string } }
    expect(gateConfirm.stage).toBe("confirm")
    expect(gateConfirm.stage1Gate?.guard).toBe("inconclusive")
    expect(gateConfirm.gate.decision).toBe("adopt")
  })
})

describe("v3-cycle：--resume 断点续跑", () => {
  it("从 r1/gate.json 之后（缺 r1/rating 与 checkpoint-r1）续跑，清理 r1/rating 并用 nextState 跑 r2", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()
    const parent0: V3Artifact = { portfolio: "parent-v0", behaviorId: "bhv-p0" }
    const child1: V3Artifact = { portfolio: "child-v1", behaviorId: "bhv-c1" }
    const child2: V3Artifact = { portfolio: "child-v2", behaviorId: "bhv-c2" }

    await mkdir(join(outDir, "r0", "rating"), { recursive: true })
    await writeFile(join(outDir, "checkpoint-r0.json"), JSON.stringify({
      round: 0, ...parent0, spent: { games: 10, calls: 2, tokens: 100 },
    }))
    await mkdir(join(outDir, "r1", "rating", "partial-opp"), { recursive: true })
    await writeFile(join(outDir, "r1", "rating", "partial-opp", "stale.txt"), "stale")
    await writeFile(join(outDir, "r1", "gate.json"), JSON.stringify({
      round: 1,
      parent: parent0,
      child: child1,
      path: { mode: "fast", reasons: [] },
      gate: { decision: "adopt", guard: null, reason: "ok", pools: [] },
      nextState: { round: 1, lastSlowRound: 0, fastRejectedStreak: 0 },
    }))

    let authorCalls = 0
    const evidenceCalls: string[] = []
    const reviseCalls: Array<{ round: number; path: V3Path; parentPortfolio: string }> = []
    const rateCalls: Array<{ dir: string; portfolio: string; staleStillThere: boolean }> = []
    let games = 10

    const ports: V3CyclePorts<CycleEvidence & { seeds: number[]; plan: string }> = {
      async author() {
        authorCalls++
        return parent0
      },
      async evidence(artifact, pool, dir) {
        evidenceCalls.push(`${pool.id}:${dir}`)
        games += 4
        return { trainingDirs: [dir], seeds: [...pool.rawSeeds], plan: artifact.portfolio }
      },
      async revise(req) {
        reviseCalls.push({ round: req.round, path: req.path, parentPortfolio: req.parent.portfolio })
        return child2
      },
      compare() {
        return poolsFor("adopt")
      },
      async rate(artifact, _pool, dir) {
        let staleStillThere = true
        try { await stat(join(dir, "partial-opp")) } catch { staleStillThere = false }
        rateCalls.push({ dir, portfolio: artifact.portfolio, staleStillThere })
        games += 2
      },
      async usage() {
        return { games, calls: 5, tokens: 500 }
      },
    }

    const res = await runV3Cycle({ rounds: 2, seedPools: pools, outDir, ports, options: { resume: true } })

    expect(authorCalls).toBe(0)
    expect(evidenceCalls.some((e) => e.startsWith("E0:") || e.startsWith("E1:"))).toBe(false)
    expect(reviseCalls).toEqual([{ round: 2, path: "fast", parentPortfolio: "child-v1" }])
    expect(rateCalls).toEqual([
      { dir: join(outDir, "r1", "rating"), portfolio: "child-v1", staleStillThere: false },
      { dir: join(outDir, "r2", "rating"), portfolio: "child-v2", staleStillThere: false },
    ])
    expect(res.checkpoints.map((c) => c.round)).toEqual([0, 1, 2])
    expect(res.selected).toEqual(child2)
  })

  it("在 checkpoint-r1 之后存在半残 r2 目录（无 gate.json）时清理 r2 并重跑 r2，且不重跑 r0/r1", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()
    const parent0: V3Artifact = { portfolio: "parent-v0", behaviorId: "bhv-p0" }
    const child1: V3Artifact = { portfolio: "child-v1", behaviorId: "bhv-c1" }
    const child2: V3Artifact = { portfolio: "child-v2", behaviorId: "bhv-c2" }

    await mkdir(join(outDir, "r0"), { recursive: true })
    await writeFile(join(outDir, "checkpoint-r0.json"), JSON.stringify({
      round: 0, ...parent0, spent: { games: 10, calls: 2, tokens: 100 },
    }))
    await mkdir(join(outDir, "r1"), { recursive: true })
    await writeFile(join(outDir, "r1", "gate.json"), JSON.stringify({
      round: 1,
      parent: parent0,
      child: child1,
      path: { mode: "fast", reasons: [] },
      gate: { decision: "keep-parent", guard: "inconclusive", reason: "inc", pools: [] },
      nextState: { round: 1, lastSlowRound: 0, fastRejectedStreak: 2 },
    }))
    await writeFile(join(outDir, "checkpoint-r1.json"), JSON.stringify({
      round: 1, ...parent0, spent: { games: 20, calls: 4, tokens: 200 },
    }))
    await mkdir(join(outDir, "r2", "proposal"), { recursive: true })
    await writeFile(join(outDir, "r2", "proposal", "partial.json"), "junk")

    const reviseCalls: Array<{ round: number; path: V3Path }> = []
    const ports: V3CyclePorts<CycleEvidence> = {
      async author() { throw new Error("should not call author") },
      async evidence(_artifact, _pool, dir) { return { trainingDirs: [dir] } },
      async revise(req) {
        reviseCalls.push({ round: req.round, path: req.path })
        return child2
      },
      compare() { return poolsFor("adopt") },
      async rate() {},
      async usage() { return { games: 30, calls: 6, tokens: 300 } },
    }

    const res = await runV3Cycle({ rounds: 2, seedPools: pools, outDir, ports, options: { resume: true } })

    expect(reviseCalls).toEqual([{ round: 2, path: "slow" }])
    await expect(stat(join(outDir, "r2", "proposal", "partial.json"))).rejects.toMatchObject({ code: "ENOENT" })
    expect(res.selected).toEqual(child2)

    await expect(runV3Cycle({ rounds: 2, seedPools: pools, outDir, ports })).rejects.toThrow(/EEXIST|already exists/)
  })

  it("在 r2 已落盘 parent 与 proposal 但缺 gate.json 时复用它们，清理 child-stage1 并直接完成门控与评级", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()
    const parent0: V3Artifact = { portfolio: "parent-v0", behaviorId: "bhv-p0" }
    const child1: V3Artifact = { portfolio: "child-v1", behaviorId: "bhv-c1" }
    const child2: V3Artifact = { portfolio: "child-v2", behaviorId: "bhv-c2" }

    await mkdir(join(outDir, "r0"), { recursive: true })
    await writeFile(join(outDir, "checkpoint-r0.json"), JSON.stringify({
      round: 0, ...parent0, spent: { games: 10, calls: 2, tokens: 100 },
    }))
    await mkdir(join(outDir, "r1"), { recursive: true })
    await writeFile(join(outDir, "r1", "gate.json"), JSON.stringify({
      round: 1,
      parent: parent0,
      child: child1,
      path: { mode: "fast", reasons: [] },
      gate: { decision: "keep-parent", guard: "inconclusive", reason: "inc", pools: [] },
      nextState: { round: 1, lastSlowRound: 0, fastRejectedStreak: 2 },
    }))
    await writeFile(join(outDir, "checkpoint-r1.json"), JSON.stringify({
      round: 1, ...parent0, spent: { games: 20, calls: 4, tokens: 200 },
    }))
    await mkdir(join(outDir, "r2", "parent"), { recursive: true })
    await mkdir(join(outDir, "r2", "proposal"), { recursive: true })
    await mkdir(join(outDir, "r2", "child-stage1"), { recursive: true })
    await writeFile(join(outDir, "r2", "child-stage1", "stale.txt"), "stale")

    const evidenceCalls: Array<{ dir: string; portfolio: string }> = []
    const rateCalls: Array<{ dir: string; portfolio: string }> = []
    const ports: V3CyclePorts<CycleEvidence> = {
      async author() { throw new Error("should not call author") },
      async evidence(artifact, _pool, dir) {
        evidenceCalls.push({ dir, portfolio: artifact.portfolio })
        if (dir.endsWith("child")) {
          await expect(stat(join(outDir, "r2", "child-stage1", "stale.txt"))).rejects.toMatchObject({ code: "ENOENT" })
        }
        return { trainingDirs: [dir] }
      },
      async loadEvidence(_pool, dir) {
        return { trainingDirs: [dir] }
      },
      async revise() { throw new Error("should not call revise") },
      async loadRevised() {
        return child2
      },
      compare() { return poolsFor("adopt") },
      async rate(artifact, _pool, dir) {
        rateCalls.push({ dir, portfolio: artifact.portfolio })
      },
      async usage() { return { games: 30, calls: 4, tokens: 200 } },
    }

    const res = await runV3Cycle({ rounds: 2, seedPools: pools, outDir, ports, options: { resume: true } })

    expect(evidenceCalls).toEqual([{ dir: join(outDir, "r2", "child"), portfolio: "child-v2" }])
    expect(rateCalls).toEqual([{ dir: join(outDir, "r2", "rating"), portfolio: "child-v2" }])
    expect(res.checkpoints.map((c) => c.round)).toEqual([0, 1, 2])
    expect(res.selected).toEqual(child2)
  })
})

describe("v3-cycle：fallbackNegativeSinglesToGeneral（r0 负收益回退 General）", () => {
  it("perOpponent 有 meanDiff < 0 时仅把负收益对手传入 applyGeneralFallback 并用于 r0 评级与 r1", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()
    const authored: V3Artifact = { portfolio: "r0-authored", behaviorId: "bhv-r0" }
    const fallbacked: V3Artifact = { portfolio: "r0-fb", behaviorId: "bhv-fb" }
    const child1: V3Artifact = { portfolio: "r1-child", behaviorId: "bhv-r1" }

    const fbCalls: Array<{ artifact: V3Artifact; fallbackLabels: readonly string[]; outDir: string }> = []
    const ratePortfolios: string[] = []
    const reviseParents: string[] = []
    const ports: V3CyclePorts<CycleEvidence> = {
      async author() { return authored },
      async evidence(_artifact, _pool, dir) { return { trainingDirs: [dir] } },
      async revise(req) {
        reviseParents.push(req.parent.portfolio)
        return child1
      },
      compare() { return poolsFor("adopt") },
      async rate(artifact) { ratePortfolios.push(artifact.portfolio) },
      async generalControl() {
        return {
          schema: "v3-general-control/1",
          perOpponent: {
            "train-water": { meanDiff: -0.25 },
            "train-geo": { meanDiff: 0.1 },
          },
        }
      },
      async applyGeneralFallback(req) {
        fbCalls.push(req)
        return fallbacked
      },
      async usage() { return { games: 10, calls: 2, tokens: 100 } },
    }

    const res = await runV3Cycle({
      rounds: 1,
      seedPools: pools,
      outDir,
      ports,
      options: { recordGeneralControl: true, fallbackNegativeSinglesToGeneral: true },
    })

    expect(fbCalls).toEqual([{
      artifact: authored,
      fallbackLabels: ["train-water"],
      outDir: join(outDir, "r0", "fallback"),
    }])
    const gcJson = JSON.parse(await readFile(join(outDir, "r0", "general-control.json"), "utf8")) as {
      fallbackToGeneral: string[]
      selectedPortfolio: string
      selectedBehaviorId: string
    }
    expect(gcJson.fallbackToGeneral).toEqual(["train-water"])
    expect(gcJson.selectedPortfolio).toBe(fallbacked.portfolio)
    expect(gcJson.selectedBehaviorId).toBe(fallbacked.behaviorId)
    expect(ratePortfolios).toEqual([fallbacked.portfolio, child1.portfolio])
    expect(reviseParents).toEqual([fallbacked.portfolio])
    expect(res.checkpoints[0]!.portfolio).toBe(fallbacked.portfolio)
  })

  it("perOpponent 均 >= 0 时不触发 applyGeneralFallback 且记录空数组", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()
    const authored: V3Artifact = { portfolio: "r0-authored", behaviorId: "bhv-r0" }
    let fbCount = 0
    const ports: V3CyclePorts<CycleEvidence> = {
      async author() { return authored },
      async evidence(_artifact, _pool, dir) { return { trainingDirs: [dir] } },
      async revise() { return { portfolio: "r1", behaviorId: "bhv-r1" } },
      compare() { return poolsFor("inconclusive") },
      async rate() {},
      async generalControl() {
        return {
          schema: "v3-general-control/1",
          perOpponent: {
            "train-water": { meanDiff: 0 },
            "train-geo": { meanDiff: 0.2 },
          },
        }
      },
      async applyGeneralFallback() {
        fbCount++
        return { portfolio: "never", behaviorId: "never" }
      },
      async usage() { return { games: 10, calls: 2, tokens: 100 } },
    }

    await runV3Cycle({
      rounds: 1,
      seedPools: pools,
      outDir,
      ports,
      options: { recordGeneralControl: true, fallbackNegativeSinglesToGeneral: true },
    })

    expect(fbCount).toBe(0)
    const gcJson = JSON.parse(await readFile(join(outDir, "r0", "general-control.json"), "utf8")) as {
      fallbackToGeneral: string[]
      selectedPortfolio: string
    }
    expect(gcJson.fallbackToGeneral).toEqual([])
    expect(gcJson.selectedPortfolio).toBe(authored.portfolio)
  })
})

describe("v3-cycle：perOpponentAdoption（r1–r5 逐路由判闸与局部赢家拼装 + 断点续跑）", () => {
  it("train-water 胜出而 train-geo 退步（general 未改）⇒ 调 assemblePortfolio 仅采纳 train-water，并在 checkpoint 与 resume 中沿用 gate.selected", async () => {
    const outDir = await newOutDir()
    const pools = seedPoolsFixture()
    const parent0: V3Artifact = { portfolio: "r0-fb", behaviorId: "bhv-p0" }
    const child1: V3Artifact = { portfolio: "r1-raw", behaviorId: "bhv-c1" }
    const asm1: V3Artifact = { portfolio: "r1-asm", behaviorId: "bhv-asm1" }
    const child2: V3Artifact = { portfolio: "r2-raw", behaviorId: "bhv-c2" }

    const asmCalls: Array<{ adoptGeneral: boolean; adoptSingles: readonly string[]; round: number }> = []
    const ratePortfolios: string[] = []
    const reviseParents: string[] = []

    const ports: V3CyclePorts<CycleEvidence & { portfolio: string }> = {
      async author() { return parent0 },
      async evidence(artifact, _pool, dir) { return { trainingDirs: [dir], portfolio: artifact.portfolio } },
      async revise(req) {
        reviseParents.push(req.parent.portfolio)
        return req.round === 1 ? child1 : child2
      },
      async inspectPortfolioDiff(_p, child) {
        if (child.portfolio === child1.portfolio) {
          return {
            generalChanged: false,
            generalParentId: "g0",
            generalChildId: "g0",
            generalRouteLabels: [],
            independentSingles: [
              { label: "train-water", changed: true, parentBehaviorId: "w0", childBehaviorId: "w1" },
              { label: "train-geo", changed: true, parentBehaviorId: "o0", childBehaviorId: "o1" },
            ],
          }
        }
        return {
          generalChanged: true,
          generalParentId: "g0",
          generalChildId: "g2",
          generalRouteLabels: ["train-geo"],
          independentSingles: [
            { label: "train-water", changed: true, parentBehaviorId: "w1", childBehaviorId: "w2" },
          ],
        }
      },
      async assemblePortfolio(req) {
        asmCalls.push({ adoptGeneral: req.adoptGeneral, adoptSingles: req.adoptSingles, round: req.round })
        return asm1
      },
      compare(_base, child) {
        if (child.portfolio === child1.portfolio) {
          return [
            { label: "train-water", kind: "evolution", pairs: seatPairs([1, 2, 3, 4], winPair) },
            { label: "train-geo", kind: "evolution", pairs: seatPairs([1, 2, 3, 4], losePair) },
            { label: "pub-a", kind: "public-ref", pairs: seatPairs([1, 2], losePair) }, // General 未改，隔离 Single 不受 pub-a 拖累
            { label: "pub-b", kind: "public-ref", pairs: seatPairs([1, 2], winPair) },
          ]
        }
        // r2: General 改了且 pub-a 退化 ⇒ general 不采纳；同时 train-water 独立单层胜出 ⇒ 局部采纳 train-water
        return [
          { label: "train-water", kind: "evolution", pairs: seatPairs([1, 2, 3, 4], winPair) },
          { label: "train-geo", kind: "evolution", pairs: seatPairs([1, 2, 3, 4], winPair) },
          { label: "pub-a", kind: "public-ref", pairs: seatPairs([1, 2], losePair) },
          { label: "pub-b", kind: "public-ref", pairs: seatPairs([1, 2], winPair) },
        ]
      },
      async rate(artifact) { ratePortfolios.push(artifact.portfolio) },
      async usage() { return { games: 10, calls: 2, tokens: 100 } },
    }

    const res = await runV3Cycle({
      rounds: 2,
      seedPools: pools,
      outDir,
      ports,
      options: { perOpponentAdoption: true },
    })

    expect(asmCalls).toEqual([
      { adoptGeneral: false, adoptSingles: ["train-water"], round: 1 },
      { adoptGeneral: false, adoptSingles: ["train-water"], round: 2 },
    ])
    expect(ratePortfolios).toEqual([parent0.portfolio, asm1.portfolio, asm1.portfolio])
    expect(reviseParents).toEqual([parent0.portfolio, asm1.portfolio])
    expect(res.selected).toEqual(asm1)

    const g1 = JSON.parse(await readFile(join(outDir, "r1", "gate.json"), "utf8")) as {
      selected?: V3Artifact
      perRoute?: { adoptGeneral: boolean; adoptedSingles: string[] }
    }
    expect(g1.selected).toEqual(asm1)
    expect(g1.perRoute).toMatchObject({ adoptGeneral: false, adoptedSingles: ["train-water"] })

    // 验证断点续跑在 r1/gate.json 之后优先加载 gate.selected 而非 raw gate.child
    await rm(join(outDir, "checkpoint-r1.json"))
    await rm(join(outDir, "checkpoint-r2.json"))
    await rm(join(outDir, "r2"), { recursive: true, force: true })
    const resumedRate: string[] = []
    const resumed = await runV3Cycle({
      rounds: 2,
      seedPools: pools,
      outDir,
      ports: {
        ...ports,
        async author() { throw new Error("should not call author") },
        async rate(artifact) { resumedRate.push(artifact.portfolio) },
      },
      options: { resume: true, perOpponentAdoption: true },
    })
    expect(resumedRate[0]).toBe(asm1.portfolio)
    expect(resumed.checkpoints[1]!.portfolio).toBe(asm1.portfolio)
  })

  it("D4 stagedPromotion：前期正常 revise，第 startRound 轮起按胜率挑最弱非独立对手升级且支持 resume 记忆已尝试目标", async () => {
    const outDir = await newOutDir()
    const basePools = seedPoolsFixture()
    const makePool = (id: string, role: "evidence" | "rating" | "heldout", round: number | null, rawSeeds: number[]): SeedPoolV1 => ({
      id,
      role,
      round,
      rawSeeds,
      derivedSeeds: rawSeeds.map((rawSeed) => ({
        deriveVersion: 1,
        rawSeed,
        seeds: { dice: rawSeed, shuffle: [rawSeed, rawSeed + 1], search: rawSeed + 2, policy: [rawSeed + 3, rawSeed + 4] },
      })),
      visibleArtifacts: [],
    })
    const pools: SeedPoolsV1 = {
      ...basePools,
      pools: [
        makePool("E0", "evidence", 0, [11, 12, 13, 14]),
        makePool("V0", "rating", 0, [21, 22, 23, 24]),
        makePool("E1", "evidence", 1, [21, 22, 23, 24]),
        makePool("V1", "rating", 1, [31, 32, 33, 34]),
        makePool("E2", "evidence", 2, [31, 32, 33, 34]),
        makePool("V2", "rating", 2, [41, 42, 43, 44]),
        makePool("E3", "evidence", 3, [41, 42, 43, 44]),
        makePool("V3", "rating", 3, [51, 52, 53, 54]),
        makePool("E4", "evidence", 4, [51, 52, 53, 54]),
        makePool("V4", "rating", 4, [61, 62, 63, 64]),
        makePool("E5", "evidence", 5, [61, 62, 63, 64]),
        makePool("V5", "rating", 5, [71, 72, 73, 74]),
        makePool("H", "heldout", null, [91, 92, 93, 94]),
      ],
      rotation: [1, 2, 3, 4, 5].map((round) => ({ round, evidencePoolId: `E${round}`, ratingPoolId: `V${round - 1}` })),
    }

    const parent0: V3Artifact = { portfolio: "p0", behaviorId: "bhv-p0" }
    const reviseLog: number[] = []
    const promoteLog: Array<{ round: number; targetLabel: string }> = []
    let independentSet = new Set<string>()
    const winPair = (seed: number, planSide: 0 | 1): GateSeedPair => ({
      seed, planSide, baseWinner: planSide === 0 ? 1 : 0, revisedWinner: planSide, baseRounds: 5, revisedRounds: 4,
    })
    const tiePair = (seed: number, planSide: 0 | 1): GateSeedPair => ({
      seed, planSide, baseWinner: 0, revisedWinner: 0, baseRounds: 5, revisedRounds: 5,
    })
    const seatPairs = (seeds: readonly number[], fn: (seed: number, side: 0 | 1) => GateSeedPair) =>
      seeds.flatMap((s) => [fn(s, 0), fn(s, 1)])

    const ports: V3CyclePorts<CycleEvidence & { seeds: number[]; portfolio: string; promoted?: string }> = {
      async author() { return parent0 },
      async evidence(artifact, pool, dir) {
        const promoted = artifact.portfolio.startsWith("promo:") ? artifact.portfolio.split(":")[1] : undefined
        return { trainingDirs: [dir], seeds: [...pool.rawSeeds], portfolio: artifact.portfolio, ...(promoted ? { promoted } : {}) }
      },
      async revise(req) {
        reviseLog.push(req.round)
        return { portfolio: `rev-${req.round}`, behaviorId: `bhv-rev-${req.round}` }
      },
      async promoteSingle(req) {
        promoteLog.push({ round: req.round, targetLabel: req.targetLabel })
        return { portfolio: `promo:${req.targetLabel}:r${req.round}`, behaviorId: `bhv-promo-${req.targetLabel}` }
      },
      async nonIndependentLabels(artifact) {
        if (artifact.portfolio.includes("train-water")) independentSet.add("train-water")
        return ["train-geo", "train-water"].filter((l) => !independentSet.has(l))
      },
      opponentWinRates() {
        return { "train-water": 0.30, "train-geo": 0.45 }
      },
      async inspectPortfolioDiff(_parent, child) {
        const promoTarget = child.portfolio.startsWith("promo:") ? child.portfolio.split(":")[1]! : null
        return {
          generalChanged: promoTarget === null,
          generalParentId: "g-0",
          generalChildId: promoTarget === null ? "g-1" : "g-0",
          generalRouteLabels: promoTarget === "train-water" ? ["train-geo"] : ["train-geo", "train-water"],
          independentSingles: promoTarget !== null
            ? [{ label: promoTarget, changed: true, parentBehaviorId: "old", childBehaviorId: "new" }]
            : [],
        }
      },
      async assemblePortfolio(req) {
        if (req.adoptSingles.length > 0) return req.child
        return req.parent
      },
      compare(_base, child) {
        const seeds = child.seeds
        if (child.promoted === "train-water") {
          return [{ label: "train-water", kind: "evolution", pairs: seatPairs(seeds, winPair) }]
        }
        if (child.promoted === "train-geo") {
          // 晋级 train-geo 时证不显著 ⇒ 保父且记住已尝试 train-geo，不在 r5 重试
          return [{ label: "train-geo", kind: "evolution", pairs: seatPairs(seeds, tiePair) }]
        }
        return [
          { label: "train-water", kind: "evolution", pairs: seatPairs(seeds, tiePair) },
          { label: "train-geo", kind: "evolution", pairs: seatPairs(seeds, tiePair) },
          { label: "pub-a", kind: "public-ref", pairs: seatPairs(seeds, tiePair) },
          { label: "pub-b", kind: "public-ref", pairs: seatPairs(seeds, tiePair) },
        ]
      },
      async rate() {},
      async usage() { return { games: 10, calls: 2, tokens: 100 } },
    }

    const res = await runV3Cycle({
      rounds: 5,
      seedPools: pools,
      outDir,
      ports,
      options: { perOpponentAdoption: true, stagedPromotion: { startRound: 3, maxWinRate: 0.65 } },
    })

    expect(reviseLog).toEqual([1, 2, 5])
    expect(promoteLog).toEqual([
      { round: 3, targetLabel: "train-water" },
      { round: 4, targetLabel: "train-geo" },
    ])
    expect(res.selected.portfolio).toBe("promo:train-water:r3")

    // 验证从 r4 断点 resume 后不会在 r5 重复尝试 train-geo
    await rm(join(outDir, "checkpoint-r5.json"))
    await rm(join(outDir, "r5"), { recursive: true, force: true })
    reviseLog.length = 0
    promoteLog.length = 0
    independentSet = new Set(["train-water"])
    await runV3Cycle({
      rounds: 5,
      seedPools: pools,
      outDir,
      ports,
      options: { resume: true, perOpponentAdoption: true, stagedPromotion: { startRound: 3, maxWinRate: 0.65 } },
    })
    expect(promoteLog).toEqual([])
    expect(reviseLog).toEqual([5])
  })
})
