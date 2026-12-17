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
 * `cli/run-plan-heldout-v3` 测试（**全离线**：真实离线夹具 + 临时目录；H 对局跑真实引擎）。
 *
 * 钉住 post-freeze H 执行的六件事：
 * 1. **默认不读 H**：不带 `--execute` 时只做 preflight，且 `--accessed-at` / `--claims-dir` /
 *    `--max-games` 这类执行期旗标一出现就拒；
 * 2. **生产路径是真的**：`--execute` 的端口恒为 `createV3HeldoutGamesPorts`（真实
 *    `runV3Games`），CLI **没有** `--fake-heldout` 之类的预置成绩表入口；
 * 3. **`--max-games` 预检先于读取**：场数超限即拒，一个 H 都不读（无认领文件、无分析目录）；
 * 4. **真实对局产物**：每个 (行为, 对手) 一个 run 目录、`summary.json` 的场数与两座为真，
 *    轨迹与 final-analysis 记录落盘；
 * 5. **认领钉在工作区自有位置**：`--claims-dir` 只能确认 `<ws>/.gi-agent/heldout-claims`，
 *    给别的路径在解析期就拒；
 * 6. **一次性**：换 `--analysis-dir` + 换 `--analysis-id` + 换一份**新预注册**都不给第二次读取。
 *
 * 本文件不触正式 H、外网或模型服务。
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import { buildV3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { computePlanId } from "../validate.js"
import { parseHeldoutPreregistration, parseHeldoutV3Args, runPlanHeldoutV3 } from "./run-plan-heldout-v3.js"
import { evolveV3, preflightV3Comparison } from "./run-plan-evolve-v3.js"
import { v3PortfolioLayersOf } from "../evolution/v3-actors.js"
import { parseV3Config, v3ArmPartsOf, V3_ARMS, type V3Arm, type V3ConfigV1 } from "../evolution/v3-config.js"
import { v3BehaviorId } from "../evolution/v3-cycle.js"
import { heldoutClaimsRootOf, heldoutPoolClaimKeyOf } from "../evolution/v3-postfreeze-games.js"

const R = (p: string): string => resolve(p)

const ROOT = mkdtempSync(join(tmpdir(), "heldout-v3-cli-"))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

/** 夹取的轮数：单轮 smoke（r0 起草 + r1 一轮），足以产生 ≥2 个可执行行为 */
const FIXTURE_ROUNDS = 1
/** Me 臂的周期（`neRounds(1) + meRounds(1)`），与生产的 `isPeriodEnd` 同式 */
const FIXTURE_PERIOD = 2

interface CliFixture {
  readonly workspaceRoot: string
  readonly comparisonPath: string
  readonly configPaths: ReadonlyMap<V3Arm, string>
  readonly heldoutPoolId: string
  /** 种子集级认领的指纹（= 顶层认领文件名去掉 .json） */
  readonly poolClaimKey: string
  /** 冻结名册的对手数（public ∪ evolution） */
  readonly rosterSize: number
  /** H 池的 raw seed 数 */
  readonly heldoutSeeds: number
  /** 种子池的冻结时点（预注册必须晚于它） */
  readonly frozenAt: string
  /** 夹具里写出去过的全部树身份（起草 / 发布变体） */
  readonly knownBehaviorIds: ReadonlySet<string>
}

/** 同一策略第 N 轮的可执行树：只动一条规则的优先级，并重算内容寻址 `planId` */
function variantPlanOf(template: unknown, round: number): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(template)) as Record<string, unknown>
  const rules = clone.rules
  if (round > 0 && Array.isArray(rules) && rules.length > 0) {
    const first = rules[0] as Record<string, unknown>
    first.priority = Number(first.priority ?? 10) + round
  }
  delete clone.planId
  return { ...clone, planId: computePlanId(clone as Parameters<typeof computePlanId>[0]) }
}

/** 写一份真实可装载的 portfolio（General-only = 起草；General+Singles = 发布变体） */
async function writeFixturePortfolio(input: {
  readonly dir: string
  readonly round: number
  readonly mode: "general" | "published"
  readonly generalTemplate: unknown
  readonly singleTemplate: unknown
}): Promise<string> {
  await mkdir(input.dir, { recursive: true })
  const general = variantPlanOf(input.generalTemplate, input.round)
  await writeFile(join(input.dir, "general.r0.json"), JSON.stringify(general, null, 2))
  const manifest: Record<string, unknown> = { version: "PlanPortfolioV1", generalPlan: "general.r0.json", singles: [] }
  if (input.mode === "published") {
    const single = variantPlanOf(input.singleTemplate, input.round)
    await writeFile(join(input.dir, "single.train.r0.json"), JSON.stringify(single, null, 2))
    const opponent = (single.context as Record<string, unknown>).opponent as Record<string, unknown>
    manifest.singles = [{ opponentDeckCode: opponent.deckCode, label: "train", planRef: "single.train.r0.json" }]
    manifest.lineage = { generalId: general.planId, singles: { train: single.planId } }
  }
  const path = join(input.dir, "portfolio.json")
  await writeFile(path, JSON.stringify(manifest, null, 2))
  return path
}

async function behaviorIdOfPortfolio(path: string): Promise<string> {
  const { portfolio } = await loadPortfolioWithValidation(path)
  return v3BehaviorId(v3PortfolioLayersOf(portfolio))
}

/**
 * 造一份**真实**的四臂 run 目录夹具：`inputs/` 下的冻结副本由生产 preflight 产出，
 * checkpoint 指向的 portfolio 都是真实可装载的树（与训练 CLI 的落盘布局一致）。
 *
 * H 池被裁到 1 个 raw seed（容量判据只查 E/V 池）：让真实 H 对局数落在可测范围内。
 */
async function buildCliFixture(runId: string): Promise<CliFixture> {
  const smoke = await buildV3SmokeInputs({
    outRoot: ROOT,
    runId,
    deterministicSeed: `heldout-cli-${runId}`,
    rounds: FIXTURE_ROUNDS,
    // Me 臂的终局 C=32 场 = 16 对 ⇒ E/V 池各需 16 个 raw seed（容量判据）
    gamesPerOpponentPerRound: 32,
    caps: { games: 100_000, calls: 10_000, tokens: 100_000_000 },
  })
  const workspaceRoot = smoke.dir
  // 只裁 H 池：E/V 池的容量判据不受影响
  const raw = assertSeedPoolsV1(JSON.parse(await readFile(smoke.seedPoolsPath, "utf8")) as unknown)
  const trimmed = {
    ...raw,
    pools: raw.pools.map((pool) => (pool.role === "heldout"
      ? { ...pool, rawSeeds: [pool.rawSeeds[0]!], derivedSeeds: [deriveGameSeeds(pool.rawSeeds[0]!)] }
      : pool)),
  }
  const seedPools = assertSeedPoolsV1(trimmed)
  const seedPoolsBytes = Buffer.from(`${JSON.stringify(trimmed, null, 2)}\n`)
  await writeFile(smoke.seedPoolsPath, seedPoolsBytes)
  const metricSetBytes = await readFile(smoke.metricSetPath)

  const configs: V3ConfigV1[] = V3_ARMS.map((arm) => {
    const candidate: Record<string, unknown> = {
      ...(smoke.config as unknown as Record<string, unknown>),
      runId: `heldout-cli-${arm}`,
      arm,
      outDir: `runs/${arm}`,
      comparisonGroup: "heldout-cli",
    }
    if (v3ArmPartsOf(arm).population) {
      candidate.population = { n0: 4, k: 3, npop: 3, neRounds: 1, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 }
    }
    const parsed = parseV3Config(candidate)
    if (parsed.config === null) throw new Error(`夹具配置不合法（${arm}）：${parsed.errors.join("; ")}`)
    return parsed.config
  })

  // 参照树的原始字节（训练 CLI 就是把这几份逐字节复制进 inputs/）
  const refBytes = new Map<string, Buffer>()
  for (const ref of smoke.refs) refBytes.set(ref.refId, await readFile(join(workspaceRoot, ref.relPath)))

  const configPaths = new Map<V3Arm, string>()
  for (const config of configs) {
    const path = join(workspaceRoot, `${config.arm}.json`)
    await writeFile(path, JSON.stringify(config, null, 2))
    configPaths.set(config.arm, path)
  }
  const comparisonPath = join(workspaceRoot, "group.json")
  await writeFile(
    comparisonPath,
    JSON.stringify({ schema: "v3-comparison/1", manifests: configs.map((config) => `${config.arm}.json`) }, null, 2),
  )
  const comparison = await preflightV3Comparison(comparisonPath, configs[0]!, workspaceRoot, seedPools)

  const generalTemplate = JSON.parse(await readFile(join(workspaceRoot, "candidate", "general.r0.json"), "utf-8")) as unknown
  const singleTemplate = JSON.parse(await readFile(join(workspaceRoot, "candidate", "single.train.r0.json"), "utf-8")) as unknown

  // 夹具里**写出去过**的全部树身份（起草 / 发布变体）：打分身份必须是其中之一
  const knownBehaviorIds = new Set<string>()
  for (const config of configs) {
    // 生产 preflight 的 receipt（executed:false ⇒ 零模型、零对局）
    const produced = await evolveV3({
      configPath: configPaths.get(config.arm)!,
      workspaceRoot,
      execute: false,
      comparisonManifest: comparisonPath,
    })
    if (!("preflight" in produced)) throw new Error("预检没有返回 receipt")
    const receipt = produced.preflight as unknown as Record<string, unknown>

    const runDir = join(workspaceRoot, "runs", config.arm)
    const inputsDir = join(runDir, "inputs")
    await mkdir(inputsDir, { recursive: true })
    await writeFile(join(inputsDir, "manifest.json"), JSON.stringify(config, null, 2))
    await writeFile(join(inputsDir, "seed-pools.json"), seedPoolsBytes)
    await writeFile(join(inputsDir, "metrics.json"), metricSetBytes)
    for (const opponent of [...config.publicOpponents, ...config.evolutionOpponents.flatMap((group) => group.opponents)]) {
      const bytes = refBytes.get(opponent.id)
      if (bytes === undefined) throw new Error(`夹具缺参照字节：${opponent.id}`)
      await writeFile(join(inputsDir, `ref-${opponent.id}.json`), bytes)
    }
    await writeFile(join(inputsDir, "comparison.json"), JSON.stringify(comparison, null, 2))
    await writeFile(join(inputsDir, "preflight.json"), JSON.stringify(receipt, null, 2))

    const me = v3ArmPartsOf(config.arm).population
    const rows: Record<string, unknown>[] = []
    const drafts: string[] = []
    let published: Record<string, unknown> | null = null
    for (let index = 0; index <= FIXTURE_ROUNDS; index++) {
      const spent = { games: 20 * (index + 1), calls: 10 * (index + 1), tokens: 1_000 * (index + 1) }
      if (!me) {
        const portfolio = await writeFixturePortfolio({
          dir: join(runDir, `r${index}`), round: index, mode: "published", generalTemplate, singleTemplate,
        })
        const behaviorId = await behaviorIdOfPortfolio(portfolio)
        knownBehaviorIds.add(behaviorId)
        rows.push({ round: index, portfolio, behaviorId, spent })
        continue
      }
      const draft = await writeFixturePortfolio({
        dir: join(runDir, `g${index}`, "draft"), round: index, mode: "general", generalTemplate, singleTemplate,
      })
      drafts.push(draft)
      const draftHash = await behaviorIdOfPortfolio(draft)
      knownBehaviorIds.add(draftHash)
      const isPublish = index === FIXTURE_ROUNDS || (index > 0 && index % FIXTURE_PERIOD === 0)
      if (isPublish) {
        const publishedPath = await writeFixturePortfolio({
          dir: join(runDir, `g${index}`, "singles"), round: index, mode: "published", generalTemplate, singleTemplate,
        })
        const publishedHash = await behaviorIdOfPortfolio(publishedPath)
        knownBehaviorIds.add(publishedHash)
        rows.push({
          generation: index,
          behaviorId: draftHash,
          ratedPortfolio: publishedPath,
          ratedPhase: "published",
          ratedHash: publishedHash,
          topologyHash: `topology-${index}`,
          spent,
        })
        published = { portfolio: publishedPath, behaviorId: publishedHash }
      } else {
        rows.push({
          generation: index,
          behaviorId: draftHash,
          ratedPortfolio: draft,
          ratedPhase: "general",
          topologyHash: `topology-${index}`,
          spent,
        })
      }
    }
    for (const [index, row] of rows.entries()) {
      await writeFile(join(runDir, me ? `checkpoint-g${index}.json` : `checkpoint-r${index}.json`), `${JSON.stringify(row, null, 2)}\n`)
    }
    const last = rows[rows.length - 1]!
    const summary: Record<string, unknown> = me
      ? {
        checkpoints: rows,
        generations: rows.map((row, index) => ({
          generation: index,
          stage: "ne",
          poolId: "E0",
          selected: { portfolio: drafts[index], behaviorId: String(row.behaviorId) },
          adopted: false,
          guard: null,
          children: 4,
          spent: row.spent,
        })),
        selected: { portfolio: drafts[drafts.length - 1], behaviorId: last.behaviorId },
        history: { schema: "v3-history/1", events: [] },
        lastGate: null,
        published,
      }
      : {
        checkpoints: rows,
        selected: { portfolio: last.portfolio, behaviorId: last.behaviorId },
        scheduler: { mode: "fast", decision: null },
      }
    await writeFile(join(runDir, "training-summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
  }

  const heldoutPool = seedPools.pools.find((pool) => pool.role === "heldout")!
  const rosterSize = configs[0]!.publicOpponents.length
    + configs[0]!.evolutionOpponents.flatMap((group) => group.opponents).length
  return {
    workspaceRoot,
    comparisonPath,
    configPaths,
    heldoutPoolId: heldoutPool.id,
    poolClaimKey: heldoutPoolClaimKeyOf({ seedPools, heldoutPoolId: heldoutPool.id }),
    rosterSize,
    heldoutSeeds: heldoutPool.rawSeeds.length,
    frozenAt: seedPools.frozenAt,
    knownBehaviorIds,
  }
}

const PREREG = {
  question: "四臂末轮在封存池上的强度是否不同",
  planIds: [],
  models: ["fixture-model"],
  analysis: "final-analysis/1 one-shot H",
  decisionRule: "配对区间不重叠则判有差异",
}

async function preregPathOf(fixture: CliFixture, name: string, value = PREREG): Promise<string> {
  const path = join(fixture.workspaceRoot, name)
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
  return path
}

/**
 * 时点必须落在**本夹具的冻结时点之后**（`preflight` 拒"预注册早于 H 冻结"）：
 * 夹具的 `frozenAt` 是构造时的当前时间，所以这里按相对偏移算，不写死日期。
 */
function timesOf(fixture: CliFixture): { preregisteredAt: string; accessedAt: string } {
  const frozen = Date.parse(fixture.frozenAt)
  return {
    preregisteredAt: new Date(frozen + 60_000).toISOString(),
    accessedAt: new Date(frozen + 3_600_000).toISOString(),
  }
}

function baseArgs(fixture: CliFixture, preregPath: string, analysisDir: string): string[] {
  return [
    "--workspace-root", fixture.workspaceRoot,
    "--analysis-dir", analysisDir,
    "--heldout-pool", fixture.heldoutPoolId,
    "--preregistration", preregPath,
    "--comparison-manifest", fixture.comparisonPath,
    "--visible-artifact", "postfreeze-trajectory.json",
    "--preregistered-at", timesOf(fixture).preregisteredAt,
    ...V3_ARMS.flatMap((arm) => ["--arm-config", `${arm}=${fixture.configPaths.get(arm)!}`]),
  ]
}

describe("parseHeldoutV3Args：严格参数面（默认不读 H）", () => {
  const BASE = [
    "--workspace-root", "/ws",
    "--analysis-dir", "/ws/analysis/r1",
    "--heldout-pool", "H1",
    "--preregistration", "/ws/prereg.json",
  ]

  it("缺省 = plan；可带 --comparison-manifest", () => {
    const options = parseHeldoutV3Args([...BASE, "--comparison-manifest", "/ws/group.json"])
    expect(options.execute).toBe(false)
    expect(options.heldoutPoolId).toBe("H1")
    expect(options.comparisonManifestPath).toBe(R("/ws/group.json"))
    expect(options.visibleArtifacts).toEqual([])
  })

  it("--execute 必须给 --max-games（预检先于任何 H 读取）", () => {
    expect(() => parseHeldoutV3Args([...BASE, "--execute"])).toThrow(/--max-games/)
    expect(() => parseHeldoutV3Args([...BASE, "--execute", "--max-games", "-1"])).toThrow(/非负整数/)
    expect(parseHeldoutV3Args([...BASE, "--execute", "--max-games", "64"]).maxGames).toBe(64)
  })

  it("--claims-dir 只被解析；合法性等 run 目录核实后再判（见下）", () => {
    const canonical = heldoutClaimsRootOf(R("/ws"))
    expect(parseHeldoutV3Args([...BASE, "--execute", "--max-games", "8", "--claims-dir", canonical]).claimsDir)
      .toBe(canonical)
    // 解析期不判（此时还不知道真实工作区根）：换目录的拒绝发生在 run 阶段
    expect(parseHeldoutV3Args([
      ...BASE, "--execute", "--max-games", "8", "--claims-dir", "/ws/other-claims",
    ]).claimsDir).toBe(R("/ws/other-claims"))
  })

  it("没有 fake 通道：--fake-heldout 是未知旗标", () => {
    expect(() => parseHeldoutV3Args([...BASE, "--fake-heldout", "/ws/scores.json"])).toThrow(/未知旗标/)
    expect(() => parseHeldoutV3Args([
      ...BASE, "--execute", "--max-games", "8", "--fake-heldout", "/ws/scores.json",
    ])).toThrow(/未知旗标/)
  })

  it("不带 --execute 却给了执行期旗标 ⇒ 拒", () => {
    expect(() => parseHeldoutV3Args([...BASE, "--accessed-at", "2026-11-22T00:00:00.000Z"])).toThrow(/只对 --execute 有意义/)
    expect(() => parseHeldoutV3Args([...BASE, "--claims-dir", "/ws/c"])).toThrow(/只对 --execute 有意义/)
    expect(() => parseHeldoutV3Args([...BASE, "--max-games", "8"])).toThrow(/只对 --execute 有意义/)
    expect(() => parseHeldoutV3Args([...BASE, "--trace-signatures", "lean"])).toThrow(/只对 --execute 有意义/)
  })

  it("--execute 支持 --trace-signatures full|lean 且拒绝非法取值", () => {
    expect(parseHeldoutV3Args([...BASE, "--execute", "--max-games", "8", "--trace-signatures", "lean"]).traceSignatures).toBe("lean")
    expect(parseHeldoutV3Args([...BASE, "--execute", "--max-games", "8", "--trace-signatures", "full"]).traceSignatures).toBe("full")
    expect(() => parseHeldoutV3Args([...BASE, "--execute", "--max-games", "8", "--trace-signatures", "compact"])).toThrow(/--trace-signatures/)
    expect(() => parseHeldoutV3Args([...BASE, "--execute", "--max-games", "8", "--trace-signatures", "lean", "--trace-signatures", "full"])).toThrow(/重复声明/)
  })

  it("未知旗标 / 缺值 / 重复声明 / 非法臂名 ⇒ 拒", () => {
    expect(() => parseHeldoutV3Args([...BASE, "--nope", "x"])).toThrow(/未知旗标/)
    expect(() => parseHeldoutV3Args(["--workspace-root"])).toThrow(/缺值/)
    expect(() => parseHeldoutV3Args([...BASE, "--analysis-dir", "/ws/other"])).toThrow(/重复声明/)
    expect(() => parseHeldoutV3Args([...BASE, "--execute", "--execute", "--max-games", "8"])).toThrow(/重复声明/)
    expect(() => parseHeldoutV3Args([...BASE, "--arm-config", "no-such-arm=/ws/a.json"])).toThrow(/臂名/)
    expect(() => parseHeldoutV3Args(["--workspace-root", "/ws"])).toThrow(/缺必填/)
    expect(() => parseHeldoutV3Args(["--heldout-pool", "H1"])).toThrow(/缺必填/)
    // 合法输入仍然解析成功（严格但不误杀）
    expect(parseHeldoutV3Args(BASE).workspaceRoot).toBe(R("/ws"))
  })

  it("预注册缺字段 / planIds 与 models 同时为空 ⇒ 拒", () => {
    expect(parseHeldoutPreregistration(PREREG).models).toEqual(["fixture-model"])
    expect(() => parseHeldoutPreregistration({ ...PREREG, decisionRule: "  " })).toThrow(/decisionRule/)
    expect(() => parseHeldoutPreregistration({ ...PREREG, planIds: [], models: [] })).toThrow(/不能同时为空/)
  })
})

describe("runPlanHeldoutV3：真实四臂 run 目录上的 preflight 与一次性 H 执行", () => {
  it("plan 模式：四臂真实 run 目录通过完整性核对，算出 H 场数且不读 H、不写产物", async () => {
    const fixture = await buildCliFixture("heldout-cli-plan")
    const preregPath = await preregPathOf(fixture, "prereg-plan.json")
    const analysisDir = join(fixture.workspaceRoot, "analysis", "plan-only")
    const result = await runPlanHeldoutV3(parseHeldoutV3Args(baseArgs(fixture, preregPath, analysisDir)))

    expect(result.mode).toBe("plan")
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.allTrainingComplete).toBe(true)
    expect(result.freezeHash).toMatch(/^[0-9a-f]{64}$/)
    // 行为集合 = 四臂 checkpoint 的去重**打分**身份，且每一个都是夹具真的写出去过的树
    expect(result.behaviorIdsToScore.length).toBeGreaterThan(0)
    for (const behaviorId of result.behaviorIdsToScore) {
      expect(fixture.knownBehaviorIds.has(behaviorId)).toBe(true)
    }
    // H 场数 = 行为 × 冻结名册 × H 种子 × 2 座（两座由 runV3Games 强制）
    expect(result.heldoutGames).toBe(result.behaviorIdsToScore.length * fixture.rosterSize * fixture.heldoutSeeds * 2)
    expect(result.maxGames).toBeNull()
    expect(result.trajectoryPath).toBeNull()
    // 一个 H 字节都没读：无认领、无分析目录
    await expect(stat(heldoutClaimsRootOf(fixture.workspaceRoot))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(analysisDir)).rejects.toMatchObject({ code: "ENOENT" })
  }, 600_000)

  it("--max-games 不足：预检拒绝，一个 H 都不读（无认领、无分析目录）", async () => {
    const fixture = await buildCliFixture("heldout-cli-maxgames")
    const preregPath = await preregPathOf(fixture, "prereg-max.json")
    const planned = await runPlanHeldoutV3(parseHeldoutV3Args(baseArgs(fixture, preregPath, join(fixture.workspaceRoot, "analysis", "max-plan"))))
    expect(planned.ok).toBe(true)
    const needed = planned.heldoutGames
    expect(needed).toBeGreaterThan(1)

    const analysisDir = join(fixture.workspaceRoot, "analysis", "max-games")
    const result = await runPlanHeldoutV3(parseHeldoutV3Args([
      ...baseArgs(fixture, preregPath, analysisDir),
      "--execute",
      "--max-games", String(needed - 1),
      "--accessed-at", timesOf(fixture).accessedAt,
    ]))

    expect(result.mode).toBe("execute")
    expect(result.ok).toBe(false)
    expect(result.errors.join("\n")).toContain(`需要 ${needed} 场 > --max-games ${needed - 1}`)
    expect(result.trajectoryPath).toBeNull()
    // 预检先于认领：一个 H 字节都没读
    await expect(stat(heldoutClaimsRootOf(fixture.workspaceRoot))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(analysisDir)).rejects.toMatchObject({ code: "ENOENT" })
  }, 600_000)

  it("冒充 --workspace-root / 换 --claims-dir ⇒ 拒：认领位置不跟着旗标走", async () => {
    const fixture = await buildCliFixture("heldout-cli-root")
    const preregPath = await preregPathOf(fixture, "prereg-root.json")
    const analysisDir = join(fixture.workspaceRoot, "analysis", "root-plan")

    // ① 换一个**别的已存在目录**冒充工作区根：该根下没有这四份 run 目录 ⇒ fail closed，
    //    而且一个 H 字节都没读（认领在不同位置本就说明"换旗标换不到锁"；反推规则本身
    //    由 v3-postfreeze-games.test.ts 的 deriveHeldoutWorkspaceRoot 用例逐条钉住）
    const spoofRoot = mkdtempSync(join(ROOT, "spoof-root-"))
    const spoofedArgs = baseArgs(fixture, preregPath, analysisDir).map((arg, index) => (
      index === 1 ? spoofRoot : arg // `--workspace-root <value>`：只换值
    ))
    const spoofed = await runPlanHeldoutV3(parseHeldoutV3Args(spoofedArgs))
    expect(spoofed.ok).toBe(false)
    expect(spoofed.mode).toBe("plan")
    expect(spoofed.errors.length).toBeGreaterThan(0)
    expect(spoofed.behaviorIdsToScore).toEqual([])
    expect(spoofed.heldoutGames).toBe(0)
    // 冒充的根下没有建立任何认领目录，真实工作区与产物目录也没被动过
    await expect(stat(heldoutClaimsRootOf(spoofRoot))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(heldoutClaimsRootOf(fixture.workspaceRoot))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(analysisDir)).rejects.toMatchObject({ code: "ENOENT" })

    // ② 真根但把 --claims-dir 指到别处：换目录等于换锁 ⇒ 拒
    const wrongClaims = await runPlanHeldoutV3(parseHeldoutV3Args([
      ...baseArgs(fixture, preregPath, analysisDir),
      "--execute",
      "--max-games", "1000",
      "--claims-dir", join(fixture.workspaceRoot, "other-claims"),
      "--accessed-at", timesOf(fixture).accessedAt,
    ]))
    expect(wrongClaims.ok).toBe(false)
    expect(wrongClaims.errors.join("\n")).toContain("--claims-dir 必须是真实工作区内的规范位置")
    await expect(stat(heldoutClaimsRootOf(fixture.workspaceRoot))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(analysisDir)).rejects.toMatchObject({ code: "ENOENT" })
  }, 600_000)

  it("execute：真实 H 对局 → 轨迹/记录落盘、认领落在工作区自有位置、换目录换预注册都不能重读", async () => {
    const fixture = await buildCliFixture("heldout-cli-execute")
    const preregPath = await preregPathOf(fixture, "prereg-exec.json")
    const analysisDir = join(fixture.workspaceRoot, "analysis", "run-1")
    const planned = await runPlanHeldoutV3(parseHeldoutV3Args(baseArgs(fixture, preregPath, join(fixture.workspaceRoot, "analysis", "execute-plan"))))
    expect(planned.ok).toBe(true)
    const maxGames = planned.heldoutGames + 1_000

    const result = await runPlanHeldoutV3(parseHeldoutV3Args([
      ...baseArgs(fixture, preregPath, analysisDir),
      "--execute",
      "--max-games", String(maxGames),
      "--accessed-at", timesOf(fixture).accessedAt,
    ]))

    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.trajectoryPath).toBe(join(analysisDir, "postfreeze-trajectory.json"))
    expect(result.recordPath).toBe(join(analysisDir, "final-analysis.json"))
    expect(result.heldoutGames).toBe(planned.heldoutGames)

    // ① 轨迹：每行都有真实 H 读数（胜负平恰好覆盖场数），且同行为只观测一次
    const trajectory = JSON.parse(await readFile(result.trajectoryPath!, "utf8")) as {
      schema: string
      axes: { x1: string; x2: string }
      rows: { arm: string; round: number; behaviorId: string; cumulativeGames: number; heldout: { games: number; wins: number; losses: number; draws: number; winRate: number | null }; reusedHeldoutObservation: boolean }[]
      uniqueHeldoutObservations: { behaviorId: string; games: number }[]
    }
    expect(trajectory.schema).toBe("v3-postfreeze-trajectory/1")
    expect(trajectory.axes).toEqual({ x1: "cumulativeGames", x2: "cumulativeTokens" })
    expect(trajectory.rows.length).toBeGreaterThan(0)
    for (const row of trajectory.rows) {
      expect(row.heldout.wins + row.heldout.losses + row.heldout.draws).toBe(row.heldout.games)
    }
    // 同行为只打一次 H：唯一观测数 = 待打行为数
    expect(trajectory.uniqueHeldoutObservations).toHaveLength(result.behaviorIdsToScore.length)
    for (const observation of trajectory.uniqueHeldoutObservations) {
      expect(observation.games).toBeGreaterThan(0)
    }

    // ② final-analysis 记录：一条 access（H 被读一次），未 consumed
    const record = JSON.parse(await readFile(result.recordPath!, "utf8")) as {
      accesses: { kind: string }[]
      consumed: boolean
      heldoutPoolId: string
    }
    expect(record.heldoutPoolId).toBe(fixture.heldoutPoolId)
    expect(record.accesses.filter((event) => event.kind === "access")).toHaveLength(1)
    expect(record.consumed).toBe(false)

    // ③ 真实对局产物：每个 (行为, 对手) 一个 run 目录，summary 的场数与两座都是真的
    const heldoutRoot = join(analysisDir, "heldout")
    for (const behaviorId of result.behaviorIdsToScore) {
      const runsDir = join(heldoutRoot, behaviorId, "runs")
      const groupDirs = readdirSync(runsDir)
      expect(groupDirs.length).toBeGreaterThan(0)
      for (const groupDir of groupDirs) {
        const summary = JSON.parse(readFileSync(join(runsDir, groupDir, "summary.json"), "utf8")) as {
          games: number
          seatPairs: boolean
          seedPool?: { pool: string }
        }
        expect(summary.seatPairs).toBe(true)
        expect(summary.seedPool?.pool).toBe("heldout")
        expect(summary.games).toBe(2) // 1 个 H seed × 两座
        const gameDirs = readdirSync(join(runsDir, groupDir)).filter((name) => name.startsWith("game-"))
        expect(gameDirs).toHaveLength(2)
      }
    }

    // ④ 认领落在**真实工作区内**的固定位置（与 analysis 标签无关）：
    //    顶层唯一文件 = 种子集级锁；记录层的同 key 认领在 `final-analysis/` 子目录
    const claimsRoot = heldoutClaimsRootOf(fixture.workspaceRoot)
    const poolClaimKey = fixture.poolClaimKey
    expect(claimsRoot.startsWith(fixture.workspaceRoot)).toBe(true)
    // 顶层的**文件**只有种子集锁；`final-analysis/` 是记录层同 key 认领的子目录
    expect(readdirSync(claimsRoot, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name))
      .toEqual([`${poolClaimKey}.json`])
    const poolClaim = JSON.parse(readFileSync(join(claimsRoot, `${poolClaimKey}.json`), "utf8")) as {
      identity: { rawSeeds: number[]; deriveVersion: number }
      firstSeen: { heldoutPoolId: string }
    }
    expect(poolClaim.identity.rawSeeds).toHaveLength(fixture.heldoutSeeds)
    expect(poolClaim.firstSeen.heldoutPoolId).toBe(fixture.heldoutPoolId)
    expect(readdirSync(join(claimsRoot, "final-analysis"))).toHaveLength(1)

    // ⑤ 独立台账：只消耗 games
    const ledger = JSON.parse(readFileSync(join(heldoutRoot, "budget", "ledger.json"), "utf8")) as {
      config: { maxGames: number | null }
      totals: { gamesSettled: number; gamesReleased: number }
    }
    expect(ledger.config.maxGames).toBe(maxGames)
    expect(ledger.totals.gamesSettled).toBe(planned.heldoutGames)
    expect(ledger.totals.gamesReleased).toBe(0)

    // ⑥ 换 analysis-dir + 换 analysis-id + 换一份**新预注册** ⇒ 仍然撞同一个种子集锁（不给第二次读取）
    const secondPreregPath = await preregPathOf(fixture, "prereg-exec-alt.json", {
      ...PREREG,
      question: "换一个问法就能重读同一个 H 吗",
    })
    const second = await runPlanHeldoutV3(parseHeldoutV3Args([
      ...baseArgs(fixture, secondPreregPath, join(fixture.workspaceRoot, "analysis", "run-2")),
      "--analysis-id", "postfreeze-alt",
      "--execute",
      "--max-games", String(maxGames),
      "--accessed-at", timesOf(fixture).accessedAt,
    ]))
    expect(second.ok).toBe(false)
    expect(second.errors.join("\n")).toContain("已被认领过")
    expect(second.trajectoryPath).toBeNull()
    // 种子集锁没被第二次分析重新打开：顶层仍只有那一个锁文件
    expect(readdirSync(claimsRoot, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name))
      .toEqual([`${poolClaimKey}.json`])
    // 第二次分析没有产物
    await expect(stat(join(fixture.workspaceRoot, "analysis", "run-2", "postfreeze-trajectory.json")))
      .rejects.toMatchObject({ code: "ENOENT" })
  }, 900_000)
})
