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

import { GiTcgError, type Deck, type Version } from "@gi-tcg/core"

export class DeckBuildError extends GiTcgError {}

export type TaskKind = "build" | "optimize"
export type CatalogLanguage = "CHS" | "EN"
export type CatalogDetail = "compact" | "minimal"

export interface OpponentDeckRef {
  name: string
  code: string
  metaNote?: string
}

export interface BaseTask {
  id: string
  kind: TaskKind
  version: string
  title: string
  brief: string
  targetOpponents?: OpponentDeckRef[]
  opponentPoolRef?: {
    preset: "deck-analysis" | "gold-match" | "summoners" | "file"
    path?: string
    limit?: number
  }
  bannedCharacters?: number[]
  bannedCards?: number[]
}

export interface BuildTask extends BaseTask {
  kind: "build"
  requiredCharacters?: number[]
  requiredElements?: string[]
  strategyHint?: string
}

export interface OptimizeTask extends BaseTask {
  kind: "optimize"
  seedDeckCode: string
  seedDeckName?: string
  lockCharacters?: boolean
  maxCardChanges?: number
  weaknessBrief?: string
}

export type DeckBuildTask = BuildTask | OptimizeTask

export interface TaskSuiteFile {
  schemaVersion: "0.1"
  name: string
  description?: string
  tasks: DeckBuildTask[]
}

/** Canonical LLM output JSON (parser also tolerates flat number[] for cards & optional name echoes) */
export interface DeckOutputJson {
  characters: number[]
  cards: { id: number; count: number; name?: string }[]
  rationale?: string
}

export interface ValidationIssue {
  code:
    | "CHAR_COUNT" | "CHAR_DUPLICATE" | "CHAR_NOT_IN_VERSION"
    | "CARD_COUNT" | "CARD_NOT_IN_VERSION" | "COPY_CAP_EXCEEDED"
    | "TALENT_MISSING_CHAR" | "RESONANCE_TAG_INSUFFICIENT" | "DECK_CODE_ROUNDTRIP"
    | "CONSTRAINT_REQUIRED_CHAR" | "CONSTRAINT_BANNED_CHAR" | "CONSTRAINT_BANNED_CARD"
    | "CONSTRAINT_REQUIRED_ELEMENT" | "CONSTRAINT_LOCKED_CHARS" | "CONSTRAINT_MAX_CHANGES"
  severity: "error" | "warning"
  message: string
  cardId?: number
}

export interface DeckDiff {
  charactersAdded: number[]
  charactersRemoved: number[]
  charactersChanged: number
  cardsAdded: { id: number; count: number }[]
  cardsRemoved: { id: number; count: number }[]
  cardCopiesChanged: number
  isNoOp: boolean
}

export interface StaticEvalResult {
  legal: boolean
  constraintsSatisfied: boolean
  deckCode: string | null
  deckCodeRoundtripOk: boolean
  issues: ValidationIssue[]
  metrics: {
    elementCounts: Record<string, number>
    cardTypeCounts: {
      equipment: number
      support: number
      event: number
      talent: number
      resonance: number
      arcaneLegend: number
      blessing: number
      unknown: number
    }
    costCurve: {
      c0: number
      c1: number
      c2: number
      c3Plus: number
      avgCost: number
    }
    uniqueActionCards: number
    twoCopyCount: number
    oneCopyCount: number
    unusableWeaponCount: number
  }
  diffFromSeed?: DeckDiff
}

export interface MatchEvalRequest {
  version: Version
  candidateDeck: Deck
  candidateCode: string
  opponents: OpponentDeckRef[]
  seedDeck?: { deck: Deck; code: string }
  gamesPerOpponent: number
  concurrency: number
  seedBase: number
  compareSeed?: boolean
}

export interface OpponentMatchStats {
  opponentName: string
  opponentCode: string
  games: number
  wins: number
  losses: number
  draws: number
  winRate: number
  ci95: [number, number]
  firstSeatWins: number
  secondSeatWins: number
}

export interface MatchEvalResult {
  evaluator: string
  gamesPlayed: number
  overallWinRate: number
  perOpponent: OpponentMatchStats[]
  seedComparison?: {
    seedWinRate: number
    candidateWinRate: number
    delta: number
  }
}

export interface MatchEvaluator {
  readonly name: string
  evaluate(req: MatchEvalRequest): Promise<MatchEvalResult>
}

export interface AttemptTrace {
  attempt: number
  rawResponse: string
  parsed: DeckOutputJson | null
  parseError?: string
  issues: ValidationIssue[]
  latencyMs: number
  usage?: {
    promptTokens?: number
    completionTokens?: number
    totalTokens?: number
  }
}

export interface TaskRunResult {
  taskId: string
  kind: TaskKind
  version: Version
  model: string
  firstPassLegal: boolean
  finalLegal: boolean
  constraintsSatisfied: boolean
  repairCount: number
  finalDeck: Deck | null
  finalDeckCode: string | null
  rationale?: string
  staticEval: StaticEvalResult | null
  matchEval?: MatchEvalResult
  attempts: AttemptTrace[]
  durationMs: number
}

export interface BenchmarkRunReport {
  schemaVersion: "0.1"
  runId: string
  createdAt: string
  suiteName: string
  model: string
  config: {
    lang: CatalogLanguage
    catalogDetail: CatalogDetail
    maxRepairs: number
    temperature: number
    evalMatches: boolean
    evalBot: "none" | "mock" | "random" | "baseline"
    gamesPerOpponent: number
    concurrency: number
    showOpponentDecklists: boolean
    textSource: "offline-jsdoc-latest"
  }
  summary: {
    totalTasks: number
    firstPassLegalRate: number
    finalLegalRate: number
    constraintPassRate: number
    avgRepairs: number
    avgUnusableWeapons: number
    optimizeNoOpCount: number
  }
  results: TaskRunResult[]
}

export interface CatalogCharacterEntry {
  id: number
  name: string
  tags: string[]
  element?: string
  weapon?: string
  nation?: string
  hp?: number
  energy?: number
  description?: string
}

export interface CatalogCardEntry {
  id: number
  name: string
  type: string
  tags: string[]
  costDisplay?: string
  costTotal?: number
  relatedCharacterId: number | null
  relatedCharacterTag: string | null
  description?: string
}

export interface VersionCardPool {
  version: Version
  lang: CatalogLanguage
  characters: Map<number, CatalogCharacterEntry>
  cards: Map<number, CatalogCardEntry>
  textSource: "offline-jsdoc-latest"
}

export interface LlmMessage {
  role: "system" | "user" | "assistant"
  content: string
}

export interface LlmResponse {
  content: string
  model: string
  usage?: {
    promptTokens?: number
    completionTokens?: number
    totalTokens?: number
  }
}

export interface LlmClient {
  readonly model: string
  complete(
    messages: LlmMessage[],
    opts?: { temperature?: number; maxTokens?: number },
  ): Promise<LlmResponse>
}
