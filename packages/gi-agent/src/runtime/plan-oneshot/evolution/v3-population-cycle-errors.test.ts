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
 * v3-population-cycle：**错误分类 + 有界恢复 + fail closed**。
 *
 * 覆盖口径（与实现同一条纪律，逐条对应）：
 * - **可恢复**（内容级候选/算子失败）⇒ 记 ERR、固定次数重试、耗尽跳过、本代继续；
 * - **g0 有界收尾**：不足记 `g0-shortfall` 按实际种群继续；全灭 `V3PopEmptyPopulationError`
 *   fail closed（不写 checkpoint、不评级）；
 * - **付费/证据阶段**（评测、公参、评级、发布版刷新）失败 ⇒ 不重试、不产出读数、原样上抛；
 * - **预算/授权/基础设施**（含引擎批次）⇒ fail closed，且**不重试**；
 * - **共享历史**：ERR 只收脱敏后的一句话（无绝对路径、无 V/H 痕迹），模型段只露码。
 *
 * 环境：真实临时目录 + 真调度 + 真 selection/history/ERR 账本；只把端口换成受控实现。
 * **离线**：不发起任何网络/远程调用（端口是纯本地桩）。
 */

import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { SeedPoolV1, SeedPoolsV1 } from "../seed-pools.js"
import { V3ActorError } from "./v3-actors.js"
import type { V3ConfigV1, V3OpponentV1 } from "./v3-config.js"
import {
  runV3PopulationCycle,
  V3_POP_CHILD_ATTEMPTS_PER_SLOT,
  V3_POP_G0_ATTEMPTS_PER_SLOT,
  type V3PopArtifact,
  type V3PopGame,
  type V3PopGameRequest,
  type V3PopPorts,
  type V3PopUsage,
} from "./v3-population-cycle.js"
import {
  classifyV3PopError,
  redactV3ErrDetail,
  V3_POP_ACTOR_CODES_DISJOINT,
  V3_POP_ACTOR_CODES_EXHAUSTIVE,
  V3_POP_ERR_AUTHORIZATION,
  V3_POP_ERR_BUDGET,
  V3_POP_ERR_INFRASTRUCTURE,
  V3_POP_ERR_UNCLASSIFIED,
  V3_POP_OPERATOR_CODES_DISJOINT,
  V3_POP_OPERATOR_CODES_EXHAUSTIVE,
  V3PopEmptyPopulationError,
  V3PopRecoverableError,
} from "./v3-population-errors.js"
import { validateV3History } from "./v3-population-history.js"
import { V3OperatorError } from "./v3-population-operators.js"

// ══════════════════════════════════════════════════════════════════════
// 临时目录与夹具
// ══════════════════════════════════════════════════════════════════════

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
async function newOutDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "v3-pop-err-"))
  tempDirs.push(dir)
  return dir
}

function seedPoolsFixture(rounds: number): SeedPoolsV1 {
  const pool = (id: string, role: SeedPoolV1["role"], round: number | null, rawSeeds: number[]): SeedPoolV1 =>
    ({ id, role, round, rawSeeds, derivedSeeds: [], visibleArtifacts: [] })
  const pools: SeedPoolV1[] = []
  for (let round = 0; round <= rounds; round++) {
    pools.push(pool(`E${round}`, "evidence", round, Array.from({ length: 8 }, (_, i) => 1000 * (round + 1) + i)))
    pools.push(pool(`V${round}`, "rating", round, Array.from({ length: 8 }, (_, i) => 5000 * (round + 1) + i)))
  }
  pools.push(pool("H1", "heldout", null, [9001, 9002]))
  return { schema: "seed-pools/1", deriveVersion: 1, frozenAt: "2026-12-05T00:00:00.000Z", pools, rotation: [] } as unknown as SeedPoolsV1
}

const opponent = (id: string): V3OpponentV1 =>
  ({ id, deckCode: `DECK-${id}`, planPath: `plans/${id}.json`, planId: `plan-${id}` })

const planOf = (opener: number): GamePlanV1 =>
  ({ version: "game-plan/1", opening: { chooseActive: [{ characterDefId: opener }], mulligan: [], reroll: [] }, intents: [], rules: [] }) as unknown as GamePlanV1

function configFixture(options: { rounds: number; n0?: number; npop?: number; k?: number; neRounds?: number; meRounds?: number }): V3ConfigV1 {
  return {
    schema: "v3-config/1",
    runId: "run-pop-errors",
    arm: "v3-me-mental",
    gameVersion: "v6.3.0",
    rounds: options.rounds,
    deckCode: "OWN-Deck",
    outDir: "out/pop",
    seedPoolsPath: "pools.json",
    publicOpponents: [opponent("pub_a"), opponent("pub_b")],
    evolutionOpponents: [{ id: "g1", opponents: [opponent("tr_a"), opponent("tr_b")] }],
    crn: { gamesPerOpponentPerRound: 4, seedsFromEvidencePool: true },
    caps: { games: 1e6, calls: 1e6, tokens: 1e9 },
    models: { author: { model: "m" } },
    metrics: {},
    population: {
      n0: options.n0 ?? 3,
      npop: options.npop ?? 2,
      k: options.k ?? 3,
      neRounds: options.neRounds ?? 2,
      meRounds: options.meRounds ?? 0,
      pcStart: 0.7,
      pcEnd: 0.5,
    },
  } as unknown as V3ConfigV1
}

const STAGES = { quickGames: 16, confirmGames: 32 } as const

// ══════════════════════════════════════════════════════════════════════
// 受控端口（故障注入）
// ══════════════════════════════════════════════════════════════════════

type Strength = "win" | "lose" | "draw"

interface AuthorFaultInput { generation: number; index: number; attempt: number; outDir: string }
interface OperatorFaultInput { generation: number; neRound: number; attempt: number; outDir: string }
interface MeFaultInput { generation: number; attempt: number; outDir: string }
interface EvaluateFaultInput { generation: number; stage: "quick" | "confirm"; behaviorId: string; outDir: string }
interface PublicFaultInput { generation: number; behaviorId: string; outDir: string }
interface RateFaultInput { generation: number; behaviorId: string; outDir: string }

interface HarnessOptions {
  faults?: {
    author?: (input: AuthorFaultInput) => unknown | null
    crossover?: (input: OperatorFaultInput) => unknown | null
    mutate?: (input: OperatorFaultInput) => unknown | null
    metaInsight?: (input: MeFaultInput) => unknown | null
    metaInject?: (input: MeFaultInput) => unknown | null
    evaluate?: (input: EvaluateFaultInput) => unknown | null
    evaluatePublic?: (input: PublicFaultInput) => unknown | null
    rate?: (input: RateFaultInput) => unknown | null
    refreshSingles?: (input: { generation: number; behaviorId: string }) => unknown | null
  }
  /** metaInject 每次调用返回的子代个数（缺省 = input.count） */
  metaInjectCount?: (input: { generation: number; attempt: number }) => number
  /** 起草行为 ID（查重/固定 ID 用；缺省自增） */
  authorIdOf?: (input: { index: number; attempt: number }) => string
  strengthOf?: (behaviorId: string) => Strength
}

interface HarnessLog {
  author: Array<AuthorFaultInput>
  crossover: Array<OperatorFaultInput>
  mutate: Array<OperatorFaultInput>
  metaInsight: Array<MeFaultInput & { modelSection: string; withheld: readonly string[] }>
  metaInject: Array<MeFaultInput>
  evaluate: Array<{ generation: number; stage: "quick" | "confirm"; behaviorId: string; outDir: string }>
  evaluatePublic: Array<{ generation: number; behaviorId: string; outDir: string }>
  rate: Array<{ generation: number; behaviorId: string; outDir: string }>
  refreshSingles: Array<{ generation: number; behaviorId: string }>
}

function makeHarness(options: HarnessOptions = {}): { ports: V3PopPorts; log: HarnessLog } {
  const log: HarnessLog = {
    author: [], crossover: [], mutate: [], metaInsight: [], metaInject: [],
    evaluate: [], evaluatePublic: [], rate: [], refreshSingles: [],
  }
  const counts = new Map<string, number>()
  const attemptOf = (key: string): number => {
    const next = (counts.get(key) ?? 0) + 1
    counts.set(key, next)
    return next
  }
  let seq = 0
  let openerSeq = 1104
  const strengthOf = options.strengthOf ?? ((behaviorId: string): Strength => (behaviorId.startsWith("auth") ? "lose" : "win"))

  const artifactOf = (behaviorId: string, outDir: string): V3PopArtifact => ({
    behaviorId,
    dir: outDir,
    portfolio: `pf-${behaviorId}`,
    plan: planOf(openerSeq++),
  })

  const gamesOf = (plan: readonly V3PopGameRequest[], behaviorId: string): { games: V3PopGame[]; dirs: string[] } => {
    const strength = strengthOf(behaviorId)
    const games: V3PopGame[] = []
    const dirs: string[] = []
    for (const request of plan) {
      for (const seed of request.seeds) {
        for (const seat of [0, 1] as const) {
          const winner: 0 | 1 | null = strength === "draw" ? null : strength === "win" ? seat : (seat === 0 ? 1 : 0)
          games.push({ opponentId: request.opponentId, seed, planSide: seat, winner, rounds: 6 })
          dirs.push(join("battles", behaviorId, `${request.opponentId}-${seed}-${seat}`))
        }
      }
    }
    return { games, dirs }
  }

  const faults = options.faults ?? {}
  const throwIfFault = (fault: unknown | null): void => {
    if (fault !== null && fault !== undefined) throw fault
  }

  const ports: V3PopPorts = {
    async authorGeneral(input) {
      const attempt = attemptOf(`author:${input.index}`)
      log.author.push({ generation: input.generation, index: input.index, attempt, outDir: input.outDir })
      throwIfFault(faults.author?.({ generation: input.generation, index: input.index, attempt, outDir: input.outDir }) ?? null)
      const behaviorId = options.authorIdOf?.({ index: input.index, attempt }) ?? `auth-${seq++}`
      return artifactOf(behaviorId, input.outDir)
    },
    async crossover(input) {
      const attempt = attemptOf(`ne:${input.generation}:${input.neRound}`)
      log.crossover.push({ generation: input.generation, neRound: input.neRound, attempt, outDir: input.outDir })
      throwIfFault(faults.crossover?.({ generation: input.generation, neRound: input.neRound, attempt, outDir: input.outDir }) ?? null)
      return {
        ...artifactOf(`cross-${seq++}`, input.outDir),
        crossoverSummary: "把一方的开局首发与另一方的中局意图拼接。删掉了一条互相冲突的优先级规则。新增一处早结束的分支处理。",
        contributions: [
          { parentBehaviorId: input.parents[0].behaviorId, modules: ["opening"] },
          { parentBehaviorId: input.parents[1].behaviorId, modules: ["intents"] },
        ],
      }
    },
    async mutate(input) {
      const attempt = attemptOf(`ne:${input.generation}:${input.neRound}`)
      log.mutate.push({ generation: input.generation, neRound: input.neRound, attempt, outDir: input.outDir })
      throwIfFault(faults.mutate?.({ generation: input.generation, neRound: input.neRound, attempt, outDir: input.outDir }) ?? null)
      return {
        ...artifactOf(`mut-${seq++}`, input.outDir),
        mutationSummary: "把回合末的倾泻牌改成早结束。联合预留骰闸，避免关键回合缺骰。",
      }
    },
    async metaInsight(input) {
      const attempt = attemptOf(`me:insight:${input.generation}`)
      log.metaInsight.push({
        generation: input.generation,
        attempt,
        outDir: input.outDir,
        modelSection: input.modelSection,
        withheld: input.withheld,
      })
      throwIfFault(faults.metaInsight?.({ generation: input.generation, attempt, outDir: input.outDir }) ?? null)
      return { convergence: "steady", insight: `insight@g${input.generation}` }
    },
    async metaInject(input) {
      const attempt = attemptOf(`me:inject:${input.generation}`)
      log.metaInject.push({ generation: input.generation, attempt, outDir: input.outDir })
      throwIfFault(faults.metaInject?.({ generation: input.generation, attempt, outDir: input.outDir }) ?? null)
      const count = options.metaInjectCount?.({ generation: input.generation, attempt }) ?? input.count
      const out: V3PopArtifact[] = []
      for (let index = 0; index < count; index++) {
        out.push(artifactOf(`inject-${seq++}`, join(input.outDir, `child-${index}`)))
      }
      return out
    },
    async evaluate(input) {
      log.evaluate.push({
        generation: input.generation,
        stage: input.stage,
        behaviorId: input.artifact.behaviorId,
        outDir: input.outDir,
      })
      throwIfFault(faults.evaluate?.({
        generation: input.generation,
        stage: input.stage,
        behaviorId: input.artifact.behaviorId,
        outDir: input.outDir,
      }) ?? null)
      const { games, dirs } = gamesOf(input.plan, input.artifact.behaviorId)
      return {
        behaviorId: input.artifact.behaviorId,
        stage: input.stage,
        opponentIds: [...new Set(input.plan.map((request) => request.opponentId))],
        games,
        trainingDirs: dirs.map((dir) => join(input.outDir, dir)),
        metrics: { "agg.threat.mean": 0.62, "agg.threat.measured": 12 },
      }
    },
    async evaluatePublic(input) {
      log.evaluatePublic.push({ generation: input.generation, behaviorId: input.artifact.behaviorId, outDir: input.outDir })
      throwIfFault(faults.evaluatePublic?.({
        generation: input.generation,
        behaviorId: input.artifact.behaviorId,
        outDir: input.outDir,
      }) ?? null)
      const plan: V3PopGameRequest[] = input.opponents.map((opp) => ({ opponentId: opp.id, seeds: [1, 2] }))
      const { games } = gamesOf(plan, input.artifact.behaviorId)
      return {
        behaviorId: input.artifact.behaviorId,
        stage: "confirm",
        opponentIds: plan.map((row) => row.opponentId),
        games: [],
        trainingDirs: [],
        metrics: {},
        publicGames: games,
      }
    },
    async rate(input) {
      log.rate.push({ generation: input.generation, behaviorId: input.artifact.behaviorId, outDir: input.outDir })
      throwIfFault(faults.rate?.({ generation: input.generation, behaviorId: input.artifact.behaviorId, outDir: input.outDir }) ?? null)
    },
    async refreshSingles(input) {
      log.refreshSingles.push({ generation: input.generation, behaviorId: input.general.behaviorId })
      throwIfFault(faults.refreshSingles?.({ generation: input.generation, behaviorId: input.general.behaviorId }) ?? null)
      return { portfolio: `pf-${input.general.behaviorId}-singles`, behaviorId: input.general.behaviorId }
    },
    async usage(): Promise<V3PopUsage> {
      return { games: log.evaluate.length * 2, calls: log.rate.length, tokens: log.evaluate.length }
    },
  }
  return { ports, log }
}

async function runCycle(input: {
  outDir: string
  ports: V3PopPorts
  config: V3ConfigV1
}): Promise<Awaited<ReturnType<typeof runV3PopulationCycle>>> {
  return runV3PopulationCycle({
    config: input.config,
    seedPools: seedPoolsFixture(input.config.rounds),
    outDir: input.outDir,
    ports: input.ports,
    rngSeed: 5,
    stages: STAGES,
  })
}

// ══════════════════════════════════════════════════════════════════════
// 账本读取（fatal 中止后只剩磁盘可查）
// ══════════════════════════════════════════════════════════════════════

interface LedgerEvent {
  kind: string
  generation?: number
  stage?: string
  code?: string
  message?: string
  candidateId?: string | null
  origin?: string
}

async function ledgerEventsOf(outDir: string): Promise<LedgerEvent[]> {
  const dir = join(outDir, "history")
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => /^event-\d{5}\.json$/.test(name)).sort()
  const out: LedgerEvent[] = []
  for (const name of names) out.push(JSON.parse(await readFile(join(dir, name), "utf8")) as LedgerEvent)
  return out
}

const errorCodesOf = (events: readonly LedgerEvent[]): string[] =>
  events.filter((event) => event.kind === "error").map((event) => event.code ?? "<missing>")

/**
 * 一次**可信的**内容级拒绝（actor 侧，可恢复）。
 *
 * 语义严格受限：本次产出的候选被内容判据拒绝（生产上由子进程专用退出码 2 或本地
 * `assertDraftLayer` 产生）。**不是**"任何看起来像内容问题的错误"。
 */
const candidateRejectedFault = (detail = "候选内容不合格"): V3ActorError =>
  new V3ActorError("candidate-rejected", detail)

/**
 * 一次 `invalid-artifact`（**不可恢复**）。
 *
 * 同一个码可能来自外部父代装载失败、loader 自身故障或前置 IO，重试无益 ⇒ 必须 fatal。
 */
const invalidArtifactFault = (detail = "产物装载失败：缺 general 层"): V3ActorError =>
  new V3ActorError("invalid-artifact", detail)

/** 子进程非零退出的**通用**形态：原因未知（429 / 额度 / 网络 / loader 都可能） */
const commandFailedFault = (detail = "退出码 1（原因未知，按 fail closed 处理）"): V3ActorError =>
  new V3ActorError("command-failed", detail)

/** 一次算子内容级失败（可恢复） */
const operatorContentFault = (detail = "模型输出不是合法 JSON"): V3OperatorError =>
  new V3OperatorError("invalid-json", detail)

/** 预算失败（fatal；`[v3-budget]` 标记是真实台账的形状） */
const budgetFault = (detail = "ledger not initialized"): Error =>
  new Error(`[v3-budget] ${detail}: call BudgetLedger.init() from the orchestrator before any V3 process spends`)

/** 授权失败（fatal） */
const authorizationFault = (): Error => new Error("HTTP 401 Unauthorized: api key is missing")

/** 基础设施失败（fatal；fs 错误码） */
const infrastructureFault = (): Error => Object.assign(new Error("no space left on device"), { code: "ENOSPC" })

// ══════════════════════════════════════════════════════════════════════
// ① 分类器
// ══════════════════════════════════════════════════════════════════════

describe("v3-population-errors：分类判据", () => {
  it("码清单穷尽且互斥（类型级断言的运行时投影）", () => {
    expect(V3_POP_ACTOR_CODES_EXHAUSTIVE).toBe(true)
    expect(V3_POP_ACTOR_CODES_DISJOINT).toBe(true)
    expect(V3_POP_OPERATOR_CODES_EXHAUSTIVE).toBe(true)
    expect(V3_POP_OPERATOR_CODES_DISJOINT).toBe(true)
  })

  it("actor：**只有** candidate-rejected 可恢复；其余（含 command-failed / invalid-artifact）一律 fatal", () => {
    const rejected = classifyV3PopError(new V3ActorError("candidate-rejected", "候选内容不合格"))
    expect(rejected.disposition).toBe("recoverable")
    expect(rejected.code).toBe("candidate-rejected")
    expect(rejected.basis).toBe("actor")

    // 关键安全线：原因未知的非零退出、外部父代/loader、缺产物、版本/层/planId 不一致
    // 都可能由基础设施或外部输入引起 ⇒ 绝不重试。
    for (const code of [
      "command-failed", "invalid-artifact", "plan-version", "layer-mismatch", "planid-mismatch",
      "missing-artifact", "command-timeout", "spawn-failed", "runtime-layout", "stale-output", "invalid-input",
    ] as const) {
      const classification = classifyV3PopError(new V3ActorError(code, "内容或环境问题"))
      expect(classification.disposition, code).toBe("fatal")
      expect(classification.basis).toBe("actor")
    }
    // 授权/预算码被判据**先**接住（分类码换成预算/授权口径，原始码留在 originalCode）
    const credential = classifyV3PopError(new V3ActorError("missing-credential", "缺凭据"))
    expect(credential.disposition).toBe("fatal")
    expect(credential.code).toBe(V3_POP_ERR_AUTHORIZATION)
    expect(credential.originalCode).toBe("missing-credential")
    const ledger = classifyV3PopError(new V3ActorError("budget-not-initialized", "台账没初始化"))
    expect(ledger.disposition).toBe("fatal")
    expect(ledger.code).toBe(V3_POP_ERR_BUDGET)
  })

  it("operator：只有 invalid-json / static-check-failed 可恢复；invalid-artifact 等 ⇒ fatal", () => {
    for (const code of ["invalid-json", "static-check-failed"] as const) {
      const classification = classifyV3PopError(new V3OperatorError(code, "产出不合格"))
      expect(classification.disposition, code).toBe("recoverable")
      expect(classification.basis).toBe("operator")
    }
    // 算子侧 invalid-artifact 来自"落盘后过生产 loader"，可能是 loader/环境问题 ⇒ 不可恢复
    for (const code of ["invalid-artifact", "invalid-input", "stale-output", "missing-readings"] as const) {
      expect(classifyV3PopError(new V3OperatorError(code, "配置或装载问题")).disposition, code).toBe("fatal")
    }
    const candidate = classifyV3PopError(new V3OperatorError("invalid-artifact", "本次模型候选未通过 loader", { candidateScoped: true }))
    expect(candidate.disposition).toBe("recoverable")
    expect(candidate.code).toBe("invalid-artifact")
    expect(classifyV3PopError(new V3OperatorError("invalid-artifact", "父代装载失败")).disposition).toBe("fatal")

    const unavailable = classifyV3PopError(new V3OperatorError("llm-unavailable", "provider 没配"))
    expect(unavailable.disposition).toBe("fatal")
    expect(unavailable.code).toBe(V3_POP_ERR_AUTHORIZATION)
    const refused = classifyV3PopError(new V3OperatorError("capability-refused", "本臂没有该能力"))
    expect(refused.disposition).toBe("fatal")
    expect(refused.code).toBe(V3_POP_ERR_AUTHORIZATION)
  })

  it("预算 / 授权 / 基础设施 / 未知 ⇒ fatal（未知默认 fail closed）", () => {
    const budget = classifyV3PopError(budgetFault())
    expect(budget.disposition).toBe("fatal")
    expect(budget.code).toBe(V3_POP_ERR_BUDGET)
    expect(budget.basis).toBe("budget")

    const auth = classifyV3PopError(authorizationFault())
    expect(auth.disposition).toBe("fatal")
    expect(auth.code).toBe(V3_POP_ERR_AUTHORIZATION)

    const infra = classifyV3PopError(infrastructureFault())
    expect(infra.disposition).toBe("fatal")
    expect(infra.basis).toBe("infrastructure")

    // 引擎批次失败：已计费 + 可能带部分产物 ⇒ 基础设施，必须停
    const batch = classifyV3PopError(Object.assign(new Error("v3-games 批次失败"), { name: "V3GamesBatchFailure" }))
    expect(batch.disposition).toBe("fatal")
    expect(batch.code).toBe(V3_POP_ERR_INFRASTRUCTURE)

    // 不认识的一律 fatal（不当作噪声）
    const unknown = classifyV3PopError(new Error("something unexpected"))
    expect(unknown.disposition).toBe("fatal")
    expect(unknown.code).toBe(V3_POP_ERR_UNCLASSIFIED)
    expect(classifyV3PopError("plain string throw").disposition).toBe("fatal")
    expect(classifyV3PopError(undefined).disposition).toBe("fatal")
  })

  it("调度方自判的可恢复错误 ⇒ recoverable（带自己的码）", () => {
    const classification = classifyV3PopError(new V3PopRecoverableError("duplicate-candidate", "重复行为 ID"))
    expect(classification.disposition).toBe("recoverable")
    expect(classification.code).toBe("duplicate-candidate")
    expect(classification.basis).toBe("recoverable")
  })

  it("嵌套 cause：前置 IO / 预算 / 授权藏在包装错误里 ⇒ 升级 fatal（只升不降）", () => {
    // 1) 可信内容拒绝 + cause 是 fs 错误 ⇒ 不可恢复（重试无益，且说明链路已经坏了）
    const ioInCause = new V3ActorError("candidate-rejected", "看起来像内容问题", {
      cause: Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
    })
    const ioClassified = classifyV3PopError(ioInCause)
    expect(ioClassified.disposition).toBe("fatal")
    expect(ioClassified.basis).toBe("infrastructure")

    // 2) 算子内容失败 + cause 是预算拒绝 ⇒ 不可恢复
    const budgetInCause = new V3OperatorError("invalid-json", "看起来像模型回了坏 JSON", {
      cause: new Error("[v3-budget] call-limit reached: refusing to dispatch"),
    })
    const budgetClassified = classifyV3PopError(budgetInCause)
    expect(budgetClassified.disposition).toBe("fatal")
    expect(budgetClassified.code).toBe(V3_POP_ERR_BUDGET)

    // 3) cause 是授权拒绝 ⇒ 不可恢复
    const authInCause = new V3ActorError("candidate-rejected", "看起来像内容问题", {
      cause: new Error("HTTP 401 Unauthorized: api key is missing"),
    })
    expect(classifyV3PopError(authInCause).code).toBe(V3_POP_ERR_AUTHORIZATION)

    // 4) 普通对象形态的 cause（stderr 容器）**不做文本嗅探**：内容拒绝仍是可恢复
    const stderrContainer = new V3ActorError("candidate-rejected", "候选内容不合格", {
      cause: { exitCode: 2, stderrTail: "warning: budget-related word in stderr only" },
    })
    expect(classifyV3PopError(stderrContainer).disposition).toBe("recoverable")

    // 5) 反向不成立：fatal 不因 cause 变化而降级
    const fatalOuter = new V3ActorError("command-failed", "退出码 1", {
      cause: new V3ActorError("candidate-rejected", "内层看起来可恢复"),
    })
    expect(classifyV3PopError(fatalOuter).disposition).toBe("fatal")
  })

  it("ERR 消息脱敏：单行、无绝对路径、无 V/H 痕迹、长度有界", () => {
    const detail = "load failed at C:\\Users\\x\\run\\out\\g0\\candidate-1 and /var/tmp/run/out (rating pool heldout H_7 V_3)\nstack line 2"
    const redacted = redactV3ErrDetail(detail)
    expect(redacted).not.toContain("\n")
    expect(redacted).not.toContain("C:\\")
    expect(redacted).not.toContain("/var/tmp")
    expect(redacted).not.toMatch(/\brating\b/i)
    expect(redacted).not.toMatch(/\bheldout\b/i)
    expect(redacted).not.toMatch(/\bH_7\b/)
    expect(redacted).not.toMatch(/\bV_3\b/)
    expect(redacted).toContain("<path>")

    const long = redactV3ErrDetail(`x${"y".repeat(400)}`)
    expect(long.endsWith("…")).toBe(true)
    expect(long.length).toBeLessThanOrEqual(241)
  })
})

// ══════════════════════════════════════════════════════════════════════
// ② g0：有界尝试、不足 / 全灭、付费失败
// ══════════════════════════════════════════════════════════════════════

describe("v3-population-cycle：g0 有界尝试与 fail closed", () => {
  it("起草失败一次后重试成功：g0 满员，重试走独立目录", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness({
      faults: { author: (input) => (input.index === 1 && input.attempt === 1 ? candidateRejectedFault() : null) },
    })
    const result = await runCycle({ outDir, ports, config })

    expect(result.generations[0]!.children).toBe(3)
    const attempts = log.author.filter((row) => row.index === 1)
    expect(attempts.map((row) => row.attempt)).toEqual([1, 2])
    expect(attempts[1]!.outDir.endsWith("candidate-1-retry1")).toBe(true)

    const events = await ledgerEventsOf(outDir)
    expect(errorCodesOf(events)).toContain("candidate-rejected")
    expect(errorCodesOf(events)).not.toContain("author-exhausted")
    expect(validateV3History(result.history)).toEqual([])
  })

  it("起草位两次都失败 ⇒ g0 不足：记 ERR 后按实际种群继续（缺口不补人）", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness({
      faults: { author: (input) => (input.index === 1 ? candidateRejectedFault("两次都装不进 GamePlanV2") : null) },
    })
    const result = await runCycle({ outDir, ports, config })

    // 固定次数：失败位正好试满，不多试
    expect(log.author.filter((row) => row.index === 1)).toHaveLength(V3_POP_G0_ATTEMPTS_PER_SLOT)
    expect(result.generations[0]!.children).toBe(2)

    const events = await ledgerEventsOf(outDir)
    expect(errorCodesOf(events)).toContain("author-exhausted")
    expect(errorCodesOf(events)).toContain("g0-shortfall")
    // 该代照常收尾：checkpoint 落盘、评级照跑
    expect(log.rate.map((row) => row.generation)).toContain(0)
    expect(validateV3History(result.history)).toEqual([])
  })

  it("全部起草位失败 ⇒ g0 全灭：V3PopEmptyPopulationError（不写 checkpoint、不评级）", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 2, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness({ faults: { author: () => candidateRejectedFault() } })

    await expect(runCycle({ outDir, ports, config })).rejects.toBeInstanceOf(V3PopEmptyPopulationError)
    expect(log.evaluate).toHaveLength(0)
    expect(log.rate).toHaveLength(0)

    const events = await ledgerEventsOf(outDir)
    expect(errorCodesOf(events).filter((code) => code === "author-exhausted")).toHaveLength(2)
    expect(errorCodesOf(events)).toContain("g0-extinct")
    await expect(readFile(join(outDir, "checkpoint-g0.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("预算/授权类错误：不重试、立即 fail closed，并记一条 fatal ERR", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness({ faults: { author: (input) => (input.index === 0 ? budgetFault() : null) } })

    await expect(runCycle({ outDir, ports, config })).rejects.toThrow(/\[v3-budget\]/)
    expect(log.author.filter((row) => row.index === 0)).toHaveLength(1)
    expect(log.evaluate).toHaveLength(0)

    const events = await ledgerEventsOf(outDir)
    expect(errorCodesOf(events)).toContain(V3_POP_ERR_BUDGET)
    await expect(readFile(join(outDir, "checkpoint-g0.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("三类真实内容拒绝（拓扑碰撞 / 零变异 / 文案句数）⇒ 各重试一次后跳过，整场不崩", async () => {
    // 这三条消息就是生产 actor 在对应判据上抛出的原文；共享分类器把它们判为 recoverable，
    // 调度层因此**只重试一次**并记 ERR，而不是把整场 run 打死。
    const realRejections = [
      "authorGeneral：新手结构与排除表里的机制完全相同（opening:1104|intents:setup|rules:1）——排除表要求换一条结构轴，重复起草等于种群退化",
      "mutate 的子代 behaviorId 与父代完全相同：零语义改动（只改了 reason/label 不算变异），拒绝采纳",
      "mutate 必须带模型的公共说明 summary 与 mutationSummary（独立文件 population.mutation.json）：mutationSummary 必须是 2–4 句（实为 1 句）",
    ]
    for (const [index, message] of realRejections.entries()) {
      // 这些消息由生产 actor 产生；这里按原码构造，断言"分类器认它"且"调度层只试固定次数"
      const fault = new V3ActorError("candidate-rejected", message)
      expect(classifyV3PopError(fault).disposition, message).toBe("recoverable")

      const outDir = await newOutDir()
      const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
      const { ports, log } = makeHarness({
        faults: { author: (input) => (input.index === index ? fault : null) },
      })
      const result = await runCycle({ outDir, ports, config })

      // 该位试满固定次数后跳过：g0 不足但仍收尾（不写 checkpoint 才有问题）
      expect(log.author.filter((row) => row.index === index), message).toHaveLength(V3_POP_G0_ATTEMPTS_PER_SLOT)
      expect(result.generations[0]!.children, message).toBe(2)
      const codes = errorCodesOf(await ledgerEventsOf(outDir))
      expect(codes, message).toContain("candidate-rejected")
      expect(codes, message).toContain("author-exhausted")
      expect(codes, message).toContain("g0-shortfall")
    }
  })

  it("原因未知的非零退出（command-failed）：不重试、立即 fail closed", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    // 生产上这类错误的 stderr 可能是 429 / 额度 / ECONNRESET；从外面看不出来 ⇒ 必须停
    const { ports, log } = makeHarness({
      faults: { author: (input) => (input.index === 0 ? commandFailedFault("退出码 1（stderr 尾部见 cause）") : null) },
    })
    await expect(runCycle({ outDir, ports, config })).rejects.toBeInstanceOf(V3ActorError)
    expect(log.author.filter((row) => row.index === 0)).toHaveLength(1)
    expect(log.evaluate).toHaveLength(0)
    const events = await ledgerEventsOf(outDir)
    expect(errorCodesOf(events)).toContain("command-failed")
    await expect(readFile(join(outDir, "checkpoint-g0.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("invalid-artifact（外部父代 / loader 面）：不重试、立即 fail closed", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness({
      faults: { author: (input) => (input.index === 1 ? invalidArtifactFault("父代 portfolio 装载失败") : null) },
    })
    await expect(runCycle({ outDir, ports, config })).rejects.toBeInstanceOf(V3ActorError)
    expect(log.author.filter((row) => row.index === 1)).toHaveLength(1)
    expect(errorCodesOf(await ledgerEventsOf(outDir))).toContain("invalid-artifact")
  })

  it("本次模型候选 invalid-artifact：固定次数内记 ERR 重试并跳过，不炸整场 run", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const fault = new V3OperatorError("invalid-artifact", "候选缺元数据且未通过 loader", { candidateScoped: true })
    const { ports, log } = makeHarness({
      faults: { author: (input) => (input.index === 1 ? fault : null) },
    })
    const result = await runCycle({ outDir, ports, config })
    expect(result.generations[0]!.children).toBe(2)
    expect(log.author.filter((row) => row.index === 1)).toHaveLength(V3_POP_G0_ATTEMPTS_PER_SLOT)
    const codes = errorCodesOf(await ledgerEventsOf(outDir))
    expect(codes).toContain("invalid-artifact")
    expect(codes).toContain("author-exhausted")
    expect(codes).toContain("g0-shortfall")
  })

  it("可信内容拒绝但 cause 藏着 IO 错误：升级 fatal、不重试", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness({
      faults: {
        author: (input) => (input.index === 2
          ? new V3ActorError("candidate-rejected", "内容不合格（包装）", {
            cause: Object.assign(new Error("disk full"), { code: "ENOSPC" }),
          })
          : null),
      },
    })
    await expect(runCycle({ outDir, ports, config })).rejects.toBeInstanceOf(V3ActorError)
    expect(log.author.filter((row) => row.index === 2)).toHaveLength(1)
    expect(errorCodesOf(await ledgerEventsOf(outDir))).toContain("ENOSPC")
  })

  it("评测失败：付费阶段不重试、不产出读数（即便分类是可恢复）", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    let injectedBehaviorId: string | null = null
    const { ports, log } = makeHarness({
      faults: {
        evaluate: (input) => {
          if (input.generation !== 0 || input.stage !== "quick") return null
          // 第二个候选的 Q 评测失败：分类上是"内容级可恢复"，但付费阶段绝不放行
          const quickCalls = log.evaluate.filter((row) => row.generation === 0 && row.stage === "quick")
          if (quickCalls.length !== 2) return null
          injectedBehaviorId = input.behaviorId
          return candidateRejectedFault("评测对局产物缺失")
        },
      },
    })

    await expect(runCycle({ outDir, ports, config })).rejects.toThrow(/评测对局产物缺失/)
    // 失败候选只试了一次（付费阶段不重试）
    expect(injectedBehaviorId).not.toBeNull()
    expect(log.evaluate.filter((row) => row.behaviorId === injectedBehaviorId)).toHaveLength(1)

    const events = await ledgerEventsOf(outDir)
    expect(errorCodesOf(events)).toContain("candidate-rejected")
    const paidError = events.find((event) => event.kind === "error" && event.stage === "quick-evaluate")
    expect(paidError?.message ?? "").toContain("不产出可用读数")
    // 付费失败不得变成"已评测"读数
    expect(events.filter((event) => event.kind === "evaluated" && event.candidateId === injectedBehaviorId)).toHaveLength(0)
    await expect(readFile(join(outDir, "checkpoint-g0.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("评级失败 ⇒ fail closed，不写 checkpoint", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports } = makeHarness({ faults: { rate: () => infrastructureFault() } })
    await expect(runCycle({ outDir, ports, config })).rejects.toMatchObject({ code: "ENOSPC" })
    await expect(readFile(join(outDir, "checkpoint-g0.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("g0 公参：内容级失败记 ERR 后继续（不产出读数）；预算失败仍 fail closed", async () => {
    // 内容级 ⇒ 容忍（g0 定冠军只读 C 终局）
    const tolerantOutDir = await newOutDir()
    const tolerantConfig = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const tolerant = makeHarness({ faults: { evaluatePublic: (input) => (input.generation === 0 ? candidateRejectedFault("公参产物缺失") : null) } })
    const result = await runCycle({ outDir: tolerantOutDir, ports: tolerant.ports, config: tolerantConfig })
    const tolerantEvents = await ledgerEventsOf(tolerantOutDir)
    expect(errorCodesOf(tolerantEvents)).toContain("candidate-rejected")
    expect(tolerantEvents.some((event) => event.kind === "error" && event.stage === "public-refs")).toBe(true)
    // 照常收尾：checkpoint 落盘（但公参读数没有被用）
    expect(result.checkpoints.map((row) => row.generation)).toContain(0)
    expect(validateV3History(result.history)).toEqual([])

    // 预算级 ⇒ 不容忍
    const fatalOutDir = await newOutDir()
    const fatal = makeHarness({ faults: { evaluatePublic: (input) => (input.generation === 0 ? budgetFault() : null) } })
    await expect(runCycle({ outDir: fatalOutDir, ports: fatal.ports, config: configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 }) }))
      .rejects.toThrow(/\[v3-budget\]/)
  })
})

// ══════════════════════════════════════════════════════════════════════
// ③ NE：子代产出失败
// ══════════════════════════════════════════════════════════════════════

describe("v3-population-cycle：NE 子代产出失败", () => {
  const neOnly = (rounds: number) => configFixture({ rounds, n0: 3, npop: 2, k: 3, neRounds: 2, meRounds: 0 })

  it("算子内容级失败重试一次成功：子代照常入册，重试目录独立", async () => {
    const outDir = await newOutDir()
    const failFirstAttempt = (input: OperatorFaultInput): unknown | null =>
      (input.generation === 1 && input.neRound === 1 && input.attempt === 1 ? operatorContentFault() : null)
    const { ports, log } = makeHarness({ faults: { crossover: failFirstAttempt, mutate: failFirstAttempt } })
    const result = await runCycle({ outDir, ports, config: neOnly(2) })

    expect(result.generations.find((row) => row.generation === 1)!.children).toBe(2)
    const retried = [...log.crossover, ...log.mutate].filter((row) => row.generation === 1 && row.neRound === 1 && row.attempt === 2)
    expect(retried).toHaveLength(1)
    expect(retried[0]!.outDir.endsWith("-retry1")).toBe(true)
    expect(errorCodesOf(await ledgerEventsOf(outDir))).toContain("invalid-json")
  })

  it("算子两次都失败：跳过这一位，本代照常走完（checkpoint 齐全）", async () => {
    const outDir = await newOutDir()
    const failSlot = (input: OperatorFaultInput): unknown | null =>
      (input.generation === 1 && input.neRound === 2 ? operatorContentFault("两次都不合法") : null)
    const { ports } = makeHarness({ faults: { crossover: failSlot, mutate: failSlot } })
    const result = await runCycle({ outDir, ports, config: neOnly(2) })

    // npop = 2，第 2 位放弃 ⇒ 1 个子代
    expect(result.generations.find((row) => row.generation === 1)!.children).toBe(1)
    const events = await ledgerEventsOf(outDir)
    expect(errorCodesOf(events)).toContain("child-exhausted")
    expect((await readdir(outDir)).filter((name) => /^checkpoint-g\d+\.json$/.test(name)).sort())
      .toEqual(["checkpoint-g0.json", "checkpoint-g1.json", "checkpoint-g2.json"])
  })

  it("整代没有新的可保留父代 ⇒ 记 no-new-parents，沿用上一代父代池、不提前终止", async () => {
    const outDir = await newOutDir()
    const failAll = (input: OperatorFaultInput): unknown | null => (input.generation === 1 ? operatorContentFault() : null)
    const { ports, log } = makeHarness({ faults: { crossover: failAll, mutate: failAll } })
    const result = await runCycle({ outDir, ports, config: neOnly(2) })

    expect(result.generations.find((row) => row.generation === 1)!.children).toBe(0)
    expect(errorCodesOf(await ledgerEventsOf(outDir))).toContain("no-new-parents")
    // 不提前终止：g2 仍然跑（checkpoint g0..g2 齐全，postfreeze 才有得读）
    expect(log.evaluate.some((row) => row.generation === 2)).toBe(true)
    expect((await readdir(outDir)).filter((name) => /^checkpoint-g\d+\.json$/.test(name)).sort())
      .toEqual(["checkpoint-g0.json", "checkpoint-g1.json", "checkpoint-g2.json"])
  })

  it("算子授权失败：立即上抛、不重试", async () => {
    const outDir = await newOutDir()
    const fault = (input: OperatorFaultInput): unknown | null => (input.generation === 1 ? authorizationFault() : null)
    const { ports, log } = makeHarness({ faults: { crossover: fault, mutate: fault } })
    await expect(runCycle({ outDir, ports, config: neOnly(2) })).rejects.toThrow(/401/)
    const g1Calls = [...log.crossover, ...log.mutate].filter((row) => row.generation === 1 && row.neRound === 1)
    expect(g1Calls).toHaveLength(1)
    expect(errorCodesOf(await ledgerEventsOf(outDir))).toContain(V3_POP_ERR_AUTHORIZATION)
    await expect(readFile(join(outDir, "checkpoint-g1.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("子代评测失败：fail closed（子代不留下可用读数、不写本代 checkpoint）", async () => {
    const outDir = await newOutDir()
    const { ports } = makeHarness({
      faults: {
        evaluate: (input) => (input.generation === 1 && input.stage === "quick" && input.behaviorId.startsWith("mut-")
          ? operatorContentFault("子代对局产物缺失")
          : null),
      },
    })
    await expect(runCycle({ outDir, ports, config: neOnly(2) })).rejects.toThrow(/子代对局产物缺失/)
    const events = await ledgerEventsOf(outDir)
    expect(events.some((event) => event.kind === "error" && event.stage === "quick-evaluate")).toBe(true)
    await expect(readFile(join(outDir, "checkpoint-g1.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })
})

// ══════════════════════════════════════════════════════════════════════
// ④ ME：两步式算子失败
// ══════════════════════════════════════════════════════════════════════

describe("v3-population-cycle：ME 两步算子失败", () => {
  const meConfig = () => configFixture({ rounds: 3, n0: 3, npop: 2, k: 3, neRounds: 2, meRounds: 1 })

  it("ME1 内容级失败重试成功 ⇒ 注入照常（重试目录独立）", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({
      faults: { metaInsight: (input) => (input.generation === 3 && input.attempt === 1 ? operatorContentFault() : null) },
    })
    const result = await runCycle({ outDir, ports, config: meConfig() })

    expect(log.metaInsight.filter((row) => row.generation === 3).map((row) => row.attempt)).toEqual([1, 2])
    expect(log.metaInsight.find((row) => row.generation === 3 && row.attempt === 2)!.outDir.endsWith("insight-retry1")).toBe(true)
    expect(log.metaInject.filter((row) => row.generation === 3)).toHaveLength(1)
    expect(result.generations.find((row) => row.generation === 3)!.children).toBe(2)
    expect(errorCodesOf(await ledgerEventsOf(outDir))).toContain("invalid-json")
  })

  it("ME1 两次都失败 ⇒ 本代不出子代，但 checkpoint 照常落盘、不调用 ME2", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ faults: { metaInsight: () => operatorContentFault("诊断两次都不合法") } })
    const result = await runCycle({ outDir, ports, config: meConfig() })

    expect(log.metaInsight.filter((row) => row.generation === 3)).toHaveLength(V3_POP_CHILD_ATTEMPTS_PER_SLOT)
    expect(log.metaInject).toHaveLength(0)
    expect(result.generations.find((row) => row.generation === 3)!.children).toBe(0)
    expect(errorCodesOf(await ledgerEventsOf(outDir))).toContain("me-insight-exhausted")
    expect((await readdir(outDir)).filter((name) => name === "checkpoint-g3.json")).toHaveLength(1)
  })

  it("ME2 空产出 ⇒ 视为可恢复失败；耗尽后记 ERR 且不出子代", async () => {
    const outDir = await newOutDir()
    const { ports } = makeHarness({ metaInjectCount: () => 0 })
    const result = await runCycle({ outDir, ports, config: meConfig() })

    expect(result.generations.find((row) => row.generation === 3)!.children).toBe(0)
    const events = await ledgerEventsOf(outDir)
    expect(errorCodesOf(events).filter((code) => code === "empty-children")).toHaveLength(V3_POP_CHILD_ATTEMPTS_PER_SLOT)
    expect(errorCodesOf(events)).toContain("me-inject-exhausted")
    expect((await readdir(outDir)).filter((name) => name === "checkpoint-g3.json")).toHaveLength(1)
  })

  it("ME1 预算失败 ⇒ 不重试、fail closed", async () => {
    const outDir = await newOutDir()
    const { ports, log } = makeHarness({ faults: { metaInsight: (input) => (input.generation === 3 ? budgetFault("calls cap exhausted") : null) } })
    await expect(runCycle({ outDir, ports, config: meConfig() })).rejects.toThrow(/\[v3-budget\]/)
    expect(log.metaInsight.filter((row) => row.generation === 3)).toHaveLength(1)
    expect(errorCodesOf(await ledgerEventsOf(outDir))).toContain(V3_POP_ERR_BUDGET)
    await expect(readFile(join(outDir, "checkpoint-g3.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })
})

// ══════════════════════════════════════════════════════════════════════
// ⑤ 共享历史：ERR 口径
// ══════════════════════════════════════════════════════════════════════

describe("v3-population-cycle：共享历史的 ERR 口径", () => {
  it("ERR 脱敏后才入账；模型段只露阶段/码，不露原始细节", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 3, n0: 3, npop: 2, k: 3, neRounds: 2, meRounds: 1 })
    // 失败放在 g2：`historyForModel` 只保留最近 2 代的公开压缩历史，g2 才在 ME（g3）的可见窗口里
    const secretDetail = "boom-detail-xyz rating heldout H_7 V_3 at /var/tmp/run/out/g2/proposal/ne-0/mutate"
    const failAtG2 = (input: OperatorFaultInput): unknown | null =>
      (input.generation === 2 && input.neRound === 1 && input.attempt === 1
        ? new V3ActorError("candidate-rejected", secretDetail)
        : null)
    const { ports, log } = makeHarness({ faults: { crossover: failAtG2, mutate: failAtG2 } })
    const result = await runCycle({ outDir, ports, config })

    // 入账的每条事件都合法（ERR 若含 V/H 痕迹或路径就会被校验拒收）
    expect(validateV3History(result.history)).toEqual([])
    expect(result.history.sealedThrough).toBe(result.history.events.length)

    const errorEvents = result.history.events.filter((event) => event.kind === "error")
    expect(errorEvents.length).toBeGreaterThan(0)
    for (const event of errorEvents) {
      expect(typeof event.code).toBe("string")
      expect(event.code!.length).toBeGreaterThan(0)
      expect(event.message).not.toContain("/var/tmp")
      expect(event.message).not.toMatch(/\brating\b/i)
      expect(event.message).not.toMatch(/\bheldout\b/i)
      expect(event.message).not.toMatch(/\bH_7\b/)
      expect(event.message).not.toContain("\n")
    }

    // 模型可读段：只给 `ERR g<代> <阶段>/<码>`，细节留在账本里
    const section = log.metaInsight.at(-1)!.modelSection
    expect(section).toContain("ERR")
    expect(section).toContain("candidate-rejected")
    expect(section).not.toContain("boom-detail-xyz")
    // 账本只脱敏路径与 V/H 痕迹：错误本身的措辞要留着（审计要能看懂发生了什么）
    const rawError = errorEvents.find((event) => event.code === "candidate-rejected")
    expect(rawError?.message ?? "").toContain("boom-detail-xyz")
    expect(rawError?.message ?? "").not.toContain("/var/tmp")
  })
})
