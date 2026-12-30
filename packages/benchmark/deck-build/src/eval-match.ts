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

import {
  ActionValidity,
  Game,
  PbDiceType,
  createRpcResponse,
  deriveGameSeeds,
  type Deck,
  type DeckConfig,
  type GameData,
  type Notification,
  type PlayerIO,
  type RpcRequest,
  type RpcResponse,
  type Version,
} from "@gi-tcg/core"
import getGameData from "@gi-tcg/data"
import {
  DeckBuildError,
  type MatchEvalRequest,
  type MatchEvalResult,
  type MatchEvaluator,
  type OpponentDeckRef,
  type OpponentMatchStats,
} from "./types"
import { decodeDeckSafe } from "./validator"

const Z_95 = 1.959963984540054
const MAX_RANDOM_ROUNDS = 20
const MAX_RANDOM_RPC_CALLS = 2000

/**
 * 计算 95% Wilson 置信区间（二项分布胜率估计）。
 */
export function wilsonInterval(wins: number, total: number): [number, number] {
  if (total <= 0) return [0, 0]
  const clampedWins = Math.max(0, Math.min(total, wins))
  const p = clampedWins / total
  const z2 = Z_95 * Z_95
  const denom = 1 + z2 / total
  const center = (p + z2 / (2 * total)) / denom
  const margin =
    (Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom
  const low = clampedWins === 0 ? 0 : Math.max(0, center - margin)
  const high = clampedWins === total ? 1 : Math.min(1, center + margin)
  return [low, high]
}

function mulberry32(seed: number): () => number {
  let state = seed | 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hashString32(input: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

type RpcActionItem = Extract<
  NonNullable<RpcRequest["request"]>,
  { $case: "action" }
>["value"]["action"][number]

/**
 * 轻量级纯 @gi-tcg/core 随机 PlayerIO（零 @gi-tcg/agent 依赖，内置确定性 PRNG 与 RPC 安全上限）。
 */
function createSeededRandomPlayerIO(side: 0 | 1, seed: number): PlayerIO {
  const random = mulberry32(seed)
  let latestState: Notification["state"] | undefined
  let rpcCalls = 0

  const pickIndex = (n: number): number | null => {
    if (n <= 0) return null
    return Math.min(n - 1, Math.floor(random() * n))
  }

  const pickUniform = <T>(items: readonly T[]): T | null => {
    const idx = pickIndex(items.length)
    return idx === null ? null : items[idx]!
  }

  const pickAutoSelectedDice = (action: RpcActionItem | undefined): PbDiceType[] => {
    return (action?.autoSelectedDice ?? []) as PbDiceType[]
  }

  const chooseAction = (actions: readonly RpcActionItem[]) => {
    const validIndices: number[] = []
    for (let i = 0; i < actions.length; i++) {
      if (actions[i]!.validity === ActionValidity.VALID) {
        validIndices.push(i)
      }
    }
    if (validIndices.length === 0) {
      return {
        chosenActionIndex: 0,
        usedDice: pickAutoSelectedDice(actions[0]),
      }
    }
    const picked = validIndices[pickIndex(validIndices.length)!]!
    return {
      chosenActionIndex: picked,
      usedDice: pickAutoSelectedDice(actions[picked]),
    }
  }

  return {
    notify(notification: Notification): void {
      if (notification.state) {
        latestState = notification.state
      }
    },
    async rpc(request: RpcRequest): Promise<RpcResponse> {
      rpcCalls++
      if (rpcCalls > MAX_RANDOM_RPC_CALLS) {
        throw new DeckBuildError(
          `Random PlayerIO exceeded safety RPC cap (${MAX_RANDOM_RPC_CALLS})`,
        )
      }
      const rpc = request.request
      if (!rpc) {
        throw new DeckBuildError("Missing RPC request envelope")
      }
      switch (rpc.$case) {
        case "action":
          return createRpcResponse("action", chooseAction(rpc.value.action))
        case "chooseActive":
          return createRpcResponse("chooseActive", {
            activeCharacterId: pickUniform(rpc.value.candidateIds) ?? 0,
          })
        case "switchHands": {
          const entityIds = rpc.value.handCardEntityIds ?? []
          return createRpcResponse("switchHands", {
            removedHandIds: entityIds.filter(() => random() < 0.5),
          })
        }
        case "rerollDice": {
          const dice = (latestState?.player[side]?.dice ?? []) as PbDiceType[]
          return createRpcResponse("rerollDice", {
            diceToReroll: dice.filter(() => random() < 0.5),
          })
        }
        case "selectCard":
          return createRpcResponse("selectCard", {
            selectedDefinitionId: pickUniform(rpc.value.candidateDefinitionIds) ?? 0,
          })
        default: {
          const _exhaustive: never = rpc
          throw new DeckBuildError(`Unsupported RPC method: ${String(_exhaustive)}`)
        }
      }
    },
  }
}

async function runWithConcurrency<T>(
  tasks: readonly (() => Promise<T>)[],
  concurrency: number,
): Promise<T[]> {
  if (tasks.length === 0) return []
  const limit = Math.max(1, Math.floor(concurrency))
  const results = new Array<T>(tasks.length)
  let nextIndex = 0

  const worker = async () => {
    while (true) {
      const idx = nextIndex++
      if (idx >= tasks.length) break
      results[idx] = await tasks[idx]!()
    }
  }

  const workerCount = Math.min(limit, tasks.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

function finalizeOpponentStats(
  opponent: OpponentDeckRef,
  outcomes: readonly { candidateSeat: 0 | 1; winner: 0 | 1 | null }[],
): OpponentMatchStats {
  let wins = 0
  let losses = 0
  let draws = 0
  let firstSeatWins = 0
  let secondSeatWins = 0

  for (const outcome of outcomes) {
    if (outcome.winner === null) {
      draws++
    } else if (outcome.winner === outcome.candidateSeat) {
      wins++
      if (outcome.candidateSeat === 0) firstSeatWins++
      else secondSeatWins++
    } else {
      losses++
    }
  }

  const games = outcomes.length
  const winRate = games > 0 ? wins / games : 0
  return {
    opponentName: opponent.name,
    opponentCode: opponent.code,
    games,
    wins,
    losses,
    draws,
    winRate,
    ci95: wilsonInterval(wins, games),
    firstSeatWins,
    secondSeatWins,
  }
}

function summarizePerOpponent(perOpponent: OpponentMatchStats[]): {
  gamesPlayed: number
  overallWinRate: number
} {
  let totalGames = 0
  let totalWins = 0
  for (const opp of perOpponent) {
    totalGames += opp.games
    totalWins += opp.wins
  }
  return {
    gamesPlayed: totalGames,
    overallWinRate: totalGames > 0 ? totalWins / totalGames : 0,
  }
}

async function runSingleCoreRandomGame(
  decks: readonly [Deck, Deck],
  data: GameData,
  version: Version,
  rawSeed: number,
): Promise<0 | 1 | null> {
  const derivation = deriveGameSeeds(rawSeed)
  const seededDecks: [DeckConfig, DeckConfig] = [
    { ...decks[0], shuffleSeed: derivation.seeds.shuffle[0] },
    { ...decks[1], shuffleSeed: derivation.seeds.shuffle[1] },
  ]
  const initialState = Game.createInitialState({
    decks: seededDecks,
    data,
    randomSeed: derivation.seeds.dice,
    versionBehavior: version,
  })
  const game = new Game(initialState)
  let capped = false
  game.onPause = async (state) => {
    if (state.roundNumber > MAX_RANDOM_ROUNDS && !capped) {
      capped = true
      game.terminate()
    }
  }
  game.players[0].io = createSeededRandomPlayerIO(0, derivation.seeds.dice ^ 0x10101)
  game.players[1].io = createSeededRandomPlayerIO(1, derivation.seeds.dice ^ 0x20202)
  try {
    return await game.start()
  } catch (err) {
    if (capped) return null
    throw err
  }
}

async function evaluateWithRunner(
  req: MatchEvalRequest,
  deck: Deck,
  runGame: (
    decks: readonly [Deck, Deck],
    seed: number,
  ) => Promise<0 | 1 | null>,
): Promise<{ gamesPlayed: number; overallWinRate: number; perOpponent: OpponentMatchStats[] }> {
  const gamesPerOpponent = Math.max(1, Math.floor(req.gamesPerOpponent))
  const concurrency = Math.max(1, Math.floor(req.concurrency))
  const perOpponent: OpponentMatchStats[] = []

  for (let oppIdx = 0; oppIdx < req.opponents.length; oppIdx++) {
    const opp = req.opponents[oppIdx]!
    const oppDeck = decodeDeckSafe(opp.code)
    const tasks: (() => Promise<{ candidateSeat: 0 | 1; winner: 0 | 1 | null }>)[] = []

    for (let g = 0; g < gamesPerOpponent; g++) {
      // 偶数为候选先手（seat 0），奇数为候选后手（seat 1）
      const candidateSeat: 0 | 1 = g % 2 === 0 ? 0 : 1
      const seatDecks: [Deck, Deck] = candidateSeat === 0 ? [deck, oppDeck] : [oppDeck, deck]
      const rawSeed = req.seedBase + oppIdx * 1000 + Math.floor(g / 2) * 17 + (candidateSeat === 1 ? 1 : 0)
      tasks.push(async () => {
        const winner = await runGame(seatDecks, rawSeed)
        return { candidateSeat, winner }
      })
    }

    const outcomes = await runWithConcurrency(tasks, concurrency)
    perOpponent.push(finalizeOpponentStats(opp, outcomes))
  }

  return {
    ...summarizePerOpponent(perOpponent),
    perOpponent,
  }
}

interface LazyAgentModule {
  SandboxRunner: new () => {
    runOne(
      decks: readonly [DeckConfig, DeckConfig],
      data: GameData,
      ios: readonly [PlayerIO, PlayerIO],
      options?: { seed?: number; versionBehavior?: Version },
    ): Promise<{ winner: 0 | 1 | null }>
  }
  PolicyPlayerIO: new (options: {
    side: 0 | 1
    policy: unknown
    searchOptions: { enabled: boolean }
  }) => PlayerIO
  BaselinePolicy: new (options?: { temperature?: number }) => unknown
}

async function loadLazyAgentModule(): Promise<LazyAgentModule> {
  // 通过变量模块名动态加载，避免在未安装 @gi-tcg/agent 时触发 tsc 模块解析错误
  const agentPkg = "@gi-tcg/agent"
  let mod: unknown
  try {
    mod = await import(agentPkg)
  } catch (err) {
    throw new DeckBuildError(
      'Baseline match evaluator requires "@gi-tcg/agent", which is not currently resolvable from @gi-tcg/benchmark. ' +
        "Link/install @gi-tcg/agent in workspace dependencies or run with --eval-bot random (core-only) or --eval-bot mock.",
      { cause: err },
    )
  }
  const m = mod as Partial<LazyAgentModule>
  if (
    typeof m.SandboxRunner !== "function" ||
    typeof m.PolicyPlayerIO !== "function" ||
    typeof m.BaselinePolicy !== "function"
  ) {
    throw new DeckBuildError(
      'Loaded "@gi-tcg/agent" module is missing expected exports (SandboxRunner, PolicyPlayerIO, BaselinePolicy).',
    )
  }
  return m as LazyAgentModule
}

/**
 * 创建 Tier 2 对战评估器：
 * - `"mock"`: 确定性零模拟占位评估器（用于单元测试与 dry-run）
 * - `"random"`: 基于 @gi-tcg/core Game 的轻量级种子随机对战
 * - `"baseline"`: 懒加载 @gi-tcg/agent 的 SandboxRunner + PolicyPlayerIO + BaselinePolicy(temperature=0)
 */
export function createMatchEvaluator(kind: "mock" | "random" | "baseline"): MatchEvaluator {
  switch (kind) {
    case "mock":
      return {
        name: "mock",
        async evaluate(req: MatchEvalRequest): Promise<MatchEvalResult> {
          const runMock = async (
            candidateCode: string,
          ): Promise<{ gamesPlayed: number; overallWinRate: number; perOpponent: OpponentMatchStats[] }> => {
            const gamesPerOpponent = Math.max(1, Math.floor(req.gamesPerOpponent))
            const perOpponent: OpponentMatchStats[] = req.opponents.map((opp, oppIdx) => {
              const outcomes: { candidateSeat: 0 | 1; winner: 0 | 1 | null }[] = []
              for (let g = 0; g < gamesPerOpponent; g++) {
                const candidateSeat: 0 | 1 = g % 2 === 0 ? 0 : 1
                const key = `${candidateCode}|${opp.code}|${req.seedBase}|${oppIdx}|${g}`
                const bucket = hashString32(key) % 10
                const winner: 0 | 1 | null =
                  bucket < 5 ? candidateSeat : bucket < 9 ? (candidateSeat === 0 ? 1 : 0) : null
                outcomes.push({ candidateSeat, winner })
              }
              return finalizeOpponentStats(opp, outcomes)
            })
            return {
              ...summarizePerOpponent(perOpponent),
              perOpponent,
            }
          }

          const candidateStats = await runMock(req.candidateCode)
          let seedComparison: MatchEvalResult["seedComparison"]
          if (req.compareSeed && req.seedDeck) {
            const seedStats = await runMock(req.seedDeck.code)
            seedComparison = {
              seedWinRate: seedStats.overallWinRate,
              candidateWinRate: candidateStats.overallWinRate,
              delta: candidateStats.overallWinRate - seedStats.overallWinRate,
            }
          }

          return {
            evaluator: "mock",
            ...candidateStats,
            ...(seedComparison ? { seedComparison } : {}),
          }
        },
      }

    case "random":
      return {
        name: "random",
        async evaluate(req: MatchEvalRequest): Promise<MatchEvalResult> {
          const data = getGameData(req.version)
          const runGame = (decks: readonly [Deck, Deck], seed: number) =>
            runSingleCoreRandomGame(decks, data, req.version, seed)

          const candidateStats = await evaluateWithRunner(req, req.candidateDeck, runGame)
          let seedComparison: MatchEvalResult["seedComparison"]
          if (req.compareSeed && req.seedDeck) {
            const seedStats = await evaluateWithRunner(req, req.seedDeck.deck, runGame)
            seedComparison = {
              seedWinRate: seedStats.overallWinRate,
              candidateWinRate: candidateStats.overallWinRate,
              delta: candidateStats.overallWinRate - seedStats.overallWinRate,
            }
          }

          return {
            evaluator: "random",
            ...candidateStats,
            ...(seedComparison ? { seedComparison } : {}),
          }
        },
      }

    case "baseline":
      return {
        name: "baseline",
        async evaluate(req: MatchEvalRequest): Promise<MatchEvalResult> {
          const agent = await loadLazyAgentModule()
          const data = getGameData(req.version)
          const runner = new agent.SandboxRunner()
          const runGame = async (decks: readonly [Deck, Deck], seed: number) => {
            const io0 = new agent.PolicyPlayerIO({
              side: 0,
              policy: new agent.BaselinePolicy({ temperature: 0 }),
              searchOptions: { enabled: false },
            })
            const io1 = new agent.PolicyPlayerIO({
              side: 1,
              policy: new agent.BaselinePolicy({ temperature: 0 }),
              searchOptions: { enabled: false },
            })
            const res = await runner.runOne(decks, data, [io0, io1], {
              seed,
              versionBehavior: req.version,
            })
            return res.winner
          }

          const candidateStats = await evaluateWithRunner(req, req.candidateDeck, runGame)
          let seedComparison: MatchEvalResult["seedComparison"]
          if (req.compareSeed && req.seedDeck) {
            const seedStats = await evaluateWithRunner(req, req.seedDeck.deck, runGame)
            seedComparison = {
              seedWinRate: seedStats.overallWinRate,
              candidateWinRate: candidateStats.overallWinRate,
              delta: candidateStats.overallWinRate - seedStats.overallWinRate,
            }
          }

          return {
            evaluator: "baseline",
            ...candidateStats,
            ...(seedComparison ? { seedComparison } : {}),
          }
        },
      }

    default: {
      const _exhaustive: never = kind
      throw new DeckBuildError(`Unsupported match evaluator kind: ${String(_exhaustive)}`)
    }
  }
}
