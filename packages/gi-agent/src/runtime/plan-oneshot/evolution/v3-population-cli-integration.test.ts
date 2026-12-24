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
 * `plan:evolve-v3 --execute` + `v3-me-mental` 的**真整合验收**（CLI 级）。
 *
 * 与算子在飞测试的分工：这里**只**调生产入口 `evolveV3({ execute: true })`——真子进程、
 * 真引擎、真 loopback 端点、真 `wx` 产物；**不**伪造 ports、**不**单独调算子。算子本身的
 * 判据在 `v3-population-*.test.ts` 里，本文件不重复也不冲突。
 *
 * 规模与预算口径（离线验收，独立于实战 32 场）：`n0 = k = 3 / npop = 1 / rounds = 1`、
 * 单训练对手 + 两公参、Q=16 / C=32、每对手每轮 4 场；种子池按 per=32 冻结（每池 16 个
 * raw seed，正好是 C=32 要的配对容量）。细节见夹具文件头。
 *
 * 断言面：
 * ① 真跑起来（产物路径齐全、三个候选真的用**真牌组的三个不同首发**）
 * ② 请求归账（真实提示词协议下派发次数与阶段自洽；没有未识别阶段，没有错误方法/路径）
 * ③ 预算与容量（per 与池容量解耦后，预算门与台账都按真实日程核对）
 * ④ 冻结产物无 V/H 泄漏
 * ⑤ 不正式用 H
 */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { evolveV3 } from "../cli/run-plan-evolve-v3.js"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { v3GameCostBreakdownOf, v3PopulationCostScheduleOf } from "./v3-config.js"
import { v3ActorOpponentsOf } from "./v3-actors.js"
import { v3PopulationMechanismOf } from "./v3-population-actors.js"
import { V3_SMOKE_DEFAULT_MODEL } from "../../../../scripts/ops/v3-smoke-inputs.js"
import { costReadoutOf } from "../../../../scripts/ops/v3-multigen-report.js"
import {
  createV3CliFixture,
  V3_CLI_CAPS,
  V3_CLI_FROZEN_GAMES_PER_OPPONENT,
  V3_CLI_GAMES_PER_OPPONENT,
  V3_CLI_POPULATION,
  V3_CLI_RAW_SEEDS_PER_POOL,
  type V3CliFixture,
} from "./v3-population-cli-fixture.js"

/** `evolveV3({ execute: true })` 的返回值（生产入口的真实形状） */
interface EvolveExecutionResult {
  readonly executed?: boolean
  readonly result?: { readonly generations?: readonly { readonly generation?: number }[] }
  readonly [key: string]: unknown
}

let fixture: V3CliFixture
let result: EvolveExecutionResult | null = null
/** 失败容器：允许"跑到第一个确切失败并把它报出来"，而不是吞成超时 */
let failure: unknown = null
/** 环境备份（`evolveV3` 的 actors 只读 process.env） */
const envBackup: Record<string, string | undefined> = {}

const OUT = (): string => join(fixture.inputs.dir, "out")

beforeAll(async () => {
  fixture = await createV3CliFixture()
  for (const [key, value] of Object.entries(fixture.env)) {
    if (!(key in envBackup)) envBackup[key] = process.env[key]
    process.env[key] = value
  }
  try {
    result = (await evolveV3({
      configPath: fixture.configPath,
      workspaceRoot: fixture.inputs.dir,
      execute: true,
    })) as EvolveExecutionResult
  } catch (error) {
    failure = error
  }
}, 1_800_000)

afterAll(async () => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (fixture !== undefined) await fixture.close()
})

/**
 * General 层产物：从**产物自己的 manifest** 读 generalPlan 路径，不猜层内文件名。
 *
 * manifest 名由生产侧 tag 决定（`publishGeneralOnly` 的 tag = `g<generation>i<index>`）。
 */
function generalPlanOf(candidateIndex: number): { readonly plan: Record<string, unknown>; readonly manifest: string } {
  const candidateDir = join(OUT(), "g0", "proposal", `candidate-${candidateIndex}`)
  const manifestPath = join(candidateDir, `portfolio.g0i${candidateIndex}.json`)
  expect(existsSync(manifestPath), `${manifestPath} 缺失`).toBe(true)
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as { generalPlan: string; singles?: unknown[] }
  expect(manifest.singles ?? []).toEqual([])
  return {
    plan: JSON.parse(readFileSync(join(candidateDir, manifest.generalPlan), "utf-8")) as Record<string, unknown>,
    manifest: manifestPath,
  }
}

describe("① 真跑起来：产物路径齐全", () => {
  it("执行成功（若失败，错误原文进断言消息以便定位第一个确切失败）", () => {
    if (failure !== null) {
      // 第一个确切失败必须原样可读（含子进程 stdout/stderr 尾巴）
      console.log("FIRST FAILURE: " + (failure instanceof Error ? failure.stack ?? failure.message : String(failure)))
    }
    expect(failure === null ? "ok" : "跑挂").toBe("ok")
    expect(result?.executed).toBe(true)
  })

  it("out 目录里落了生产该落的产物（不注入、由生产代码自己写）", () => {
    const outDir = OUT()
    for (const name of ["seed-pools.json", "metrics.json", "manifest.json", "preflight.json"]) {
      expect(existsSync(join(outDir, "inputs", name)), `inputs/${name} 缺失`).toBe(true)
    }
    // 冻结参照树也被复制进 inputs（不读 workspace 外的路径）
    expect(existsSync(join(outDir, "inputs", "ref-train.json"))).toBe(true)
    // 预算账本 + 训练汇总 + 逐代 checkpoint（g0 冷启动 + g1 演化代）
    expect(existsSync(join(outDir, "budget", "ledger.json"))).toBe(true)
    expect(existsSync(join(outDir, "training-summary.json"))).toBe(true)
    expect(existsSync(join(outDir, "checkpoint-g0.json"))).toBe(true)
    expect(existsSync(join(outDir, "checkpoint-g1.json"))).toBe(true)
    // 逐事件历史账本（只追加、wx）
    expect(readdirSync(join(outDir, "history")).filter((name) => /^event-\d{5}\.json$/.test(name)).length)
      .toBeGreaterThan(0)
  })

  it("g1 周期末真的刷新了 Singles（发布版 portfolio 的层与进化对手一一对应）", () => {
    const singlesDir = join(OUT(), "g1", "singles")
    const manifestPath = join(singlesDir, "portfolio.g1s.json")
    expect(existsSync(manifestPath), `${manifestPath} 缺失`).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
      generalPlan: string
      singles: { label: string; opponentDeckCode: string; planRef: string }[]
    }
    // Single 层按**唯一进化对手牌组**去重（公共参照是评估面，不产层）⇒ 用生产判据核对
    const expected = v3ActorOpponentsOf(fixture.config)
    expect(manifest.singles.map((single) => single.label)).toEqual(expected.map((opponent) => opponent.label))
    expect(manifest.singles.map((single) => single.opponentDeckCode)).toEqual(expected.map((opponent) => opponent.deckCode))
    for (const single of manifest.singles) {
      expect(existsSync(join(singlesDir, single.planRef)), `single ${single.label} 层缺失`).toBe(true)
    }
    // 发布版里 General 仍是本代冠军（刷新只补 Singles，不换 General 身份）
    expect(existsSync(join(singlesDir, manifest.generalPlan))).toBe(true)
    const publishedGeneral = JSON.parse(readFileSync(join(singlesDir, manifest.generalPlan), "utf-8")) as { planId?: string }
    expect(typeof publishedGeneral.planId).toBe("string")
  })

  it("三个候选真的用本副牌的真实三个不同首发（非假设 defId）", () => {
    const candidates = [0, 1, 2].map((index) => generalPlanOf(index))
    const openers = candidates.map(({ plan }) => {
      const opening = plan.opening as { chooseActive: { characterDefId: number }[] }
      expect(opening.chooseActive.length).toBeGreaterThan(0)
      return opening.chooseActive[0]!.characterDefId
    })
    // 夹具的 openers 来自分享码解码 + 版本数据，不是写死的假设
    expect(openers).toEqual([...fixture.facts.openers])
    expect(new Set(openers).size).toBe(3)
    for (const opener of openers) expect(fixture.facts.characters).toContain(opener)
    // 机制指纹互不相同（种群的初代互异判据，用生产函数比对）
    const mechanisms = candidates.map(({ plan }) => v3PopulationMechanismOf(plan))
    expect(new Set(mechanisms).size).toBe(3)
  })

  it("每个候选都带**非空意图层**（局部规则 + 出边闭合），不是退化空壳", () => {
    for (let index = 0; index < V3_CLI_POPULATION.n0; index++) {
      const { plan } = generalPlanOf(index)
      const intents = (plan.intents ?? []) as {
        id: string
        entry_priority: number
        rules?: { priority: number; when?: unknown[]; then?: Record<string, unknown> }[]
        next?: { to: string; condition?: unknown[]; priority: number }[]
      }[]
      expect(intents.length).toBeGreaterThan(0)
      // 意图 id 唯一、entry_priority 唯一（生产 schema 的两条唯一性）
      expect(new Set(intents.map((intent) => intent.id)).size).toBe(intents.length)
      expect(new Set(intents.map((intent) => intent.entry_priority)).size).toBe(intents.length)
      const ids = new Set(intents.map((intent) => intent.id))
      let edges = 0
      for (const intent of intents) {
        const rules = intent.rules ?? []
        const next = intent.next ?? []
        // 空壳闸：每个 intent 至少有一条局部规则或一条出边
        expect(rules.length + next.length, `intent ${intent.id} 是空壳`).toBeGreaterThan(0)
        expect(rules.length, `intent ${intent.id} 缺局部规则`).toBeGreaterThan(0)
        for (const rule of rules) {
          // 局部规则与全局规则同一 schema：then 里必须有具体动作
          expect(typeof rule.then?.action_case).toBe("string")
        }
        for (const edge of next) {
          // 边闭合性：to 必须指向本计划里真实存在的 intent
          expect(ids.has(edge.to), `intent ${intent.id} 的出边指向不存在的 ${edge.to}`).toBe(true)
          edges += 1
        }
      }
      // 至少一条出边（"局部规则 + 出边"两件都真的用上了）
      expect(edges).toBeGreaterThan(0)
      // 出边目标可回指（入边存在）⇒ 不是孤立意图
      const targets = new Set(intents.flatMap((intent) => (intent.next ?? []).map((edge) => edge.to)))
      expect(targets.size).toBeGreaterThan(0)
      for (const target of targets) expect(ids.has(target)).toBe(true)
    }
  })

  it("发布版 Single 层也是原生 V2 且带非空意图层（不是只剩 General）", () => {
    const singlesDir = join(OUT(), "g1", "singles")
    const manifest = JSON.parse(readFileSync(join(singlesDir, "portfolio.g1s.json"), "utf-8")) as {
      singles: { label: string; planRef: string }[]
    }
    expect(manifest.singles.length).toBeGreaterThan(0)
    for (const single of manifest.singles) {
      const plan = JSON.parse(readFileSync(join(singlesDir, single.planRef), "utf-8")) as Record<string, unknown>
      expect(plan.version).toBe("GamePlanV2")
      // Single 首发留空以继承 General（跨层规则：原样重述会被判 blocking）
      const opening = plan.opening as { chooseActive?: unknown[] }
      expect(opening.chooseActive ?? []).toEqual([])
      const intents = (plan.intents ?? []) as { id: string; rules?: unknown[] }[]
      expect(intents.length).toBeGreaterThan(0)
      for (const intent of intents) expect(intent.rules?.length ?? 0).toBeGreaterThan(0)
    }
  })

  it("两个世代都进了 training-summary（g0 冷启动 + g1 演化代）", () => {
    const summary = result?.result as { generations?: { generation?: number }[]; published?: unknown } | undefined
    expect(summary).toBeDefined()
    expect(summary?.generations?.map((row) => row.generation)).toEqual([0, 1])
    // 周期末刷新过发布版 ⇒ published 非空
    expect(summary?.published).not.toBeNull()
  })
})

describe("② 请求归账：模型派发次数与阶段自洽", () => {
  it("三个阶段各自按真实提示词协议派发（三候选×三轮、每进化对手一棵 Single×三轮、一次 mutation×三轮）", () => {
    // General 冷启动：n0 个候选，各 3 轮（route_compare → draft → final）
    expect(fixture.accounting.authorGeneral).toBe(V3_CLI_POPULATION.n0 * 3)
    // Single 刷新：按**唯一进化对手牌组**起草（refreshSingles 的并行度），各 3 轮
    expect(fixture.accounting.authorSingle).toBe(v3ActorOpponentsOf(fixture.config).length * 3)
    // mutation：reflect 快环 3 轮（patch → patch → final）
    expect(fixture.accounting.reflect).toBe(3)
    // 没有任何请求落进"未识别阶段"（判不出来就说明提示词协议已经漂了）
    expect(fixture.accounting.other).toBe(0)
  })

  it("所有派发都打在 /chat/completions、POST、合法 JSON 上", () => {
    expect(fixture.mock.requests.length).toBe(
      fixture.accounting.authorGeneral + fixture.accounting.authorSingle + fixture.accounting.reflect,
    )
    expect(fixture.mock.rejectedPathCount).toBe(0)
    expect(fixture.mock.rejectedMethodCount).toBe(0)
    expect(fixture.mock.malformedBodyCount).toBe(0)
  })

  it("调用数不超 caps.calls，且模型名恒为离线 smoke 模型（没有真实供应商路由）", () => {
    expect(fixture.mock.requests.length).toBeLessThanOrEqual(V3_CLI_CAPS.calls)
    for (const request of fixture.mock.requests) expect(request.model).toBe(V3_SMOKE_DEFAULT_MODEL)
  })

  it("NE 代算子抽样真的落在 mutate（reflect 快环），不是 crossover", () => {
    // 与 v3-population-cycle 的 pickOperatorOf 同判据：rand < pc ⇒ crossover
    expect(fixture.operator.draw).toBeGreaterThanOrEqual(fixture.operator.pc)
    expect(fixture.accounting.reflect).toBeGreaterThanOrEqual(1)
  })

  it("请求序符合 harness 协议：每个子进程的首轮都被识别到具体阶段", () => {
    // 每个子进程一个会话 ⇒ 恰好一个 turn 0：n0 个 General 候选 + 每进化对手一棵 Single + 1 次 mutation
    const singles = v3ActorOpponentsOf(fixture.config).length
    const expectedProcesses = V3_CLI_POPULATION.n0 + singles + 1
    const firstTurns = fixture.mock.requests.filter((request) => request.turnInSession === 0)
    expect(firstTurns).toHaveLength(expectedProcesses)
    expect(new Set(firstTurns.map((request) => request.sessionKey)).size).toBe(expectedProcesses)
    const generalStarts = firstTurns.filter((request) => request.sessionKey.startsWith("author-general:"))
    // General 的会话键是候选实例序号（0..n0-1）
    expect(generalStarts.map((request) => request.sessionKey).sort()).toEqual(
      Array.from({ length: V3_CLI_POPULATION.n0 }, (_, index) => `author-general:${index}`),
    )
    expect(firstTurns.filter((request) => request.sessionKey.startsWith("author-single:"))).toHaveLength(singles)
    expect(firstTurns.filter((request) => request.sessionKey === "reflect")).toHaveLength(1)
  })
})

describe("③ 预算与容量（per 与池容量解耦，判据仍同源）", () => {
  it("配置的 per 是 4，而池仍按 per=32 冻结（每池 16 个 raw seed）", () => {
    expect(fixture.config.crn.gamesPerOpponentPerRound).toBe(V3_CLI_GAMES_PER_OPPONENT)
    expect(V3_CLI_FROZEN_GAMES_PER_OPPONENT).toBe(32)
    expect(V3_CLI_RAW_SEEDS_PER_POOL).toBe(16)
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(fixture.inputs.seedPoolsPath, "utf-8")))
    for (const id of ["E0", "V0", "V1", "E1"]) {
      const pool = pools.pools.find((item) => item.id === id)
      expect(pool, `池 ${id} 缺失`).toBeDefined()
      expect(pool!.rawSeeds).toHaveLength(V3_CLI_RAW_SEEDS_PER_POOL)
    }
    // 轮换对逐字节相同（E1 = V0）
    expect(pools.pools.find((pool) => pool.id === "E1")!.rawSeeds)
      .toEqual(pools.pools.find((pool) => pool.id === "V0")!.rawSeeds)
  })

  it("预算门按 Me 真实日程算（含 32 场 Singles CRN 验证，保守上界 352 场），远低于 caps.games", () => {
    const cost = v3GameCostBreakdownOf(fixture.config)
    // Me 臂的预算门不再用单线下界公式：它给出的是种群真实日程的**保守上界**
    expect(cost.kind).toBe("population")
    expect(cost.precision).toBe("exact")
    expect(cost.bound).toBe("conservative-upper")
    expect(cost.evaluations).toBe(fixture.config.rounds + 1) // V 评级流：每代全 roster 一次
    // 日程明细（per=4、n0=k=3、npop=1、rounds=1、1 训练 + 2 公参）
    const schedule = v3PopulationCostScheduleOf(fixture.config)
    expect(schedule.quickGames).toBe(16)
    expect(schedule.confirmGames).toBe(32)
    // g0：3×Q16 + 3×(C−Q)16 + 3×公参 2×4 = 48 + 48 + 24
    expect(schedule.coldStartGames).toBe(120)
    // g≥1：(K+1)4×16 + 子代1×16 + (K+1)4×16 + (K+1)4×2×4 = 64 + 16 + 64 + 32
    expect(schedule.evolutionGames).toBe(176)
    // V 评级：(rounds+1)2 × per4 × roster3 = 24
    expect(schedule.ratingGames).toBe(24)
    expect(schedule.total).toBe(352)
    expect(cost.total).toBe(schedule.total)
    expect(V3_CLI_CAPS.games).toBeGreaterThanOrEqual(cost.total)
    // 构造期（per=32、单线臂）的预估与单线公式同源：480 场
    expect(fixture.inputs.estimated.total).toBe((2 + 3 * 1) * 32 * 3)
  })

  it("台账真的记了调用与对局，且都没越过 caps（账本 = 唯一额度事实源）", () => {
    const ledgerPath = join(OUT(), "budget", "ledger.json")
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf-8")) as {
      totals: { callsSettled: number; tokensSettled: number; gamesSettled: number }
      calls?: unknown[]
    }
    // WP3 验收要的是**真实核销数字**（不是 caps 上界）：打进测试输出便于直接读数
    process.stdout.write(
      `\n[v3-pop-cli] ledger totals = ${JSON.stringify(ledger.totals)}（caps = ${JSON.stringify(V3_CLI_CAPS)}）\n`,
    )
    expect(ledger.totals.callsSettled).toBe(fixture.mock.requests.length)
    expect(ledger.totals.tokensSettled).toBeGreaterThan(0)
    expect(ledger.totals.gamesSettled).toBeGreaterThan(0)
    expect(ledger.totals.gamesSettled).toBeLessThanOrEqual(V3_CLI_CAPS.games)
    expect(ledger.totals.callsSettled).toBeLessThanOrEqual(V3_CLI_CAPS.calls)
    expect(ledger.totals.tokensSettled).toBeLessThanOrEqual(V3_CLI_CAPS.tokens)
    // 真实局数必须与 Me 日程的保守上界同源（不得超支，也不该空跑）
    expect(ledger.totals.gamesSettled).toBeLessThanOrEqual(v3PopulationCostScheduleOf(fixture.config).total)
  })

  it("完整离线种群运行的 transcript 请求覆盖率为 100%，缓存费用可计算", async () => {
    const ledger = JSON.parse(readFileSync(join(OUT(), "budget", "ledger.json"), "utf-8"))
    const pricedLedger = structuredClone(ledger)
    pricedLedger.config.allowedModels = [V3_SMOKE_DEFAULT_MODEL]
    pricedLedger.config.pricing = { [V3_SMOKE_DEFAULT_MODEL]: { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 } }
    pricedLedger.totals.callsModelMismatch = 0
    pricedLedger.totals.callsModelUnverifiable = 0
    const readout = await costReadoutOf(OUT(), pricedLedger)
    expect(readout.requests).toBe(ledger.totals.callsSettled)
    expect(readout.requestCoverageComplete).toBe(true)
    expect(readout.usageComplete).toBe(true)
    expect(readout.cacheBreakdownComplete).toBe(true)
    expect(readout.cacheHitRate).not.toBeNull()
    expect(readout.cnyNoCacheEstimate).not.toBeNull()
    expect(readout.cnyCacheAwareEstimate).not.toBeNull()
  })

  it("mutation 的 final 真的覆盖了意图层 scoped ruleRefs（以 final 收尾为机械证据）", () => {
    const mutateDir = join(OUT(), "g1", "proposal", "ne-0", "mutate")
    const harnessPath = join(mutateDir, "reflect.harness.json")
    expect(existsSync(harnessPath), `${harnessPath} 缺失`).toBe(true)
    const harness = JSON.parse(readFileSync(harnessPath, "utf-8")) as { terminatedBy?: string }
    // 覆盖不全 ⇒ final 被弹回、轮次耗尽退化 turn_cap_draft（不写 portfolio.r<N>.json）
    expect(harness.terminatedBy).toBe("final")
    const childManifest = join(mutateDir, "portfolio.r1.json")
    expect(existsSync(childManifest), `${childManifest} 缺失`).toBe(true)
    const manifest = JSON.parse(readFileSync(childManifest, "utf-8")) as { generalPlan: string; singles?: unknown[] }
    expect(manifest.singles ?? []).toEqual([]) // mutation 面只允许 General
    const child = JSON.parse(readFileSync(join(mutateDir, manifest.generalPlan), "utf-8")) as {
      intents?: { id: string; rules?: { priority: number }[] }[]
    }
    // 意图层在变异后仍完整（patch 只改全局骰闸，不动意图拓扑）
    const intentRefs = (child.intents ?? []).flatMap((intent) => (intent.rules ?? []).map((rule) => intent.id))
    expect(intentRefs.length).toBeGreaterThan(0)
  })
})

describe("④ 冻结产物无 V/H 泄漏", () => {
  it("out 目录里任何提示词/请求类 JSON 都不含 heldout/rating 池 id 作为**模型输入**", () => {
    const outDir = OUT()
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(path)
          continue
        }
        if (!entry.name.endsWith(".json")) continue
        // 只查"提示词/模型输入"类产物；账本与冻结输入里出现池名是正常的
        if (!entry.name.includes("prompt") && !entry.name.includes("request")) continue
        const text = readFileSync(path, "utf-8")
        for (const token of ["\"heldout\"", "\"rating\""]) {
          if (text.includes(token)) offenders.push(`${path}: ${token}`)
        }
      }
    }
    if (existsSync(outDir)) walk(outDir)
    expect(offenders).toEqual([])
  })
})

describe("⑤ 不正式用 H", () => {
  it("执行结束时没有 final analysis / heldout 阶段的派发", () => {
    const hits = fixture.mock.requests.filter((request) => /final analysis|heldout/i.test(request.userPreview))
    expect(hits).toEqual([])
  })

  it("检查点里被评级的都是 evidence/general 或周期末发布版，没有 H 读数", () => {
    for (const generation of [0, 1]) {
      const checkpoint = JSON.parse(readFileSync(join(OUT(), `checkpoint-g${generation}.json`), "utf-8")) as {
        ratedPhase: string
      }
      expect(["general", "published"]).toContain(checkpoint.ratedPhase)
      // g1 是 rounds 最后一代 ⇒ 周期末刷新后评的是真实发布版
      if (generation === 1) expect(checkpoint.ratedPhase).toBe("published")
    }
  })
})
