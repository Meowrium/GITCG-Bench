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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * LiveMcpBridge — Instance-scoped per-game HTTP MCP bridge & PlayerIO adapter.
 *
 * Bridges one seat of an in-process `@gi-tcg/core` Game (managed by
 * SandboxRunner) to any real-time MCP client (`StandaloneMcpClient`,
 * `llm-agent.ts`, `standalone-mcp.ts` / `opencode`, or `.opencode/check-ready.ps1`)
 * without touching global singleton `mcpState`.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { exposeState, type GameState, type Mutation, type PlayerIO, type Version } from "@gi-tcg/core"
import { AssetsManager } from "@gi-tcg/assets-manager"
import { AIClientPlayerIO } from "@gi-tcg/mcp"
import type { Action, Notification, RpcRequest, RpcResponse } from "@gi-tcg/typings"

export type LiveBridgeMethod = "action" | "chooseActive" | "rerollDice" | "switchHands" | "selectCard"

export interface LiveActionEffectV1 {
  round: number
  who: 0 | 1
  actionType: "combat" | "fast" | "other"
  skillUsed: {
    callerDefinitionId: number
    skillDefinitionId: number
  } | null
  damageDealt: Array<{
    targetDefinitionId: number
    value: number
    type: number
    causeDefeated: boolean
  }>
  reactions: Array<{ type: number }>
  switchActiveToDefinitionId: number | null
  declaredEnd: boolean
  description: string
}

export interface LiveDecisionLogEntry {
  who: 0 | 1
  method: LiveBridgeMethod
  text: string
  time: number
  reasoning?: string
}

export interface LiveBridgeCommandResult {
  id: string
  who: 0 | 1
  method: LiveBridgeMethod
  idempotencyKey: string
  success: boolean
  message?: string
  resolvedAt: number
}

export interface LiveBridgeIoError {
  who: number | null
  message: string
  at: number
  phase: string | null
  pendingMethod: string | null
}

export interface LiveBridgeEndpoint {
  port: number
  url: string
}

export interface LiveBridgeMetrics {
  liveSide: 0 | 1
  decisionCount: number
  ioErrorCount: number
  rejectedCommandCount: number
  decisionLogs: LiveDecisionLogEntry[]
  lastIoError: LiveBridgeIoError | null
}

export interface LiveBridgeOptions {
  liveSide: 0 | 1
  deckCodes: readonly [string, string]
  gameVersion: Version
  /** Port to bind. Defaults to 0 (ephemeral OS-assigned port). */
  port?: number
  /** Host to bind. Defaults to "127.0.0.1". */
  host?: string
  /** Whether the live side may query the opponent's deck endpoint. Defaults to MCP_ALLOW_OPP_DECK or true. */
  allowOpponentDeck?: boolean
  onDecision?: (entry: LiveDecisionLogEntry) => void
}

interface DeckInfoPlayer {
  who: 0 | 1
  deck_code: string
  characters: Array<{ definition_id: number; name: string | null }>
  cards: Array<{ definition_id: number; name: string | null; count: number }>
  total_cards: number
}

interface BridgeSnapshot {
  aiPlayerWho: 0 | 1
  hasPendingRpc: boolean
  pendingMethod: string | null
  pendingRequest: unknown
  gamePhase: string
  currentPlayer: number
  round: number
  state: unknown
  screen: unknown
  deckInfo: { players: [DeckInfoPlayer, DeckInfoPlayer] }
  updatedAt: number
  gameOver: boolean
  winner: 0 | 1 | null
}

const RESOLVED_CACHE_LIMIT = 200
const IDEMPOTENCY_CACHE_TTL_MS = 60_000
const STALE_TIMEOUT_MS = 30_000

const isIntegerArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((item) => Number.isInteger(item))

function isOpponentDeckEnvAllowed(): boolean {
  const raw = process.env.MCP_ALLOW_OPP_DECK
  if (!raw) return true
  const normalized = raw.toLowerCase()
  return normalized !== "0" && normalized !== "false" && normalized !== "no"
}

function checkDiceRequirement(
  requiredCost: Array<{ type?: number; count?: number }>,
  usedDice: number[],
): boolean {
  const VOID = 0
  const OMNI = 8
  const ALIGNED = 8
  const ENERGY = 9
  const entries = requiredCost.filter(
    (e) => Number.isInteger(e.type) && Number.isInteger(e.count) && (e.count as number) > 0,
  )
  const alignedEntry = entries.find((e) => e.type === ALIGNED)
  if (alignedEntry) {
    if ((alignedEntry.count as number) !== usedDice.length) return false
    const chosenSet = new Set(usedDice)
    return chosenSet.size <= 1 || (chosenSet.size === 2 && chosenSet.has(OMNI))
  }
  const requiredList: number[] = []
  for (const entry of entries) {
    for (let i = 0; i < (entry.count as number); i++) {
      requiredList.push(entry.type as number)
    }
  }
  const chosen = [...usedDice]
  let voidCount = 0
  for (const req of requiredList) {
    if (req === ENERGY) continue
    if (req === VOID) {
      voidCount += 1
      continue
    }
    const idx = chosen.indexOf(req)
    if (idx !== -1) {
      chosen.splice(idx, 1)
      continue
    }
    const omniIdx = chosen.indexOf(OMNI)
    if (omniIdx === -1) return false
    chosen.splice(omniIdx, 1)
  }
  return chosen.length === voidCount
}

function validateDiceSelection(available: number[] | null, selected: number[], field: string): string | null {
  if (!available) return null
  const remaining = [...available]
  for (const die of selected) {
    const idx = remaining.indexOf(die)
    if (idx === -1) return `Invalid ${field}: dice type ${die} not in pool`
    remaining.splice(idx, 1)
  }
  return null
}

function getPendingActions(pendingRequest: unknown): Array<Record<string, unknown>> | null {
  if (!pendingRequest || typeof pendingRequest !== "object") return null
  const pr = pendingRequest as Record<string, unknown>
  if (pr.$case === "action" && Array.isArray((pr.value as Record<string, unknown> | undefined)?.action)) {
    return (pr.value as { action: Array<Record<string, unknown>> }).action
  }
  const data = pr.action
  if (data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).action)) {
    return (data as { action: Array<Record<string, unknown>> }).action
  }
  return null
}

function getPlayerDiceFromState(state: unknown, who: 0 | 1): number[] | null {
  const stateAny = state as { player?: unknown } | null
  const player = stateAny?.player
  const dice = Array.isArray(player)
    ? (player[who] as { dice?: unknown } | undefined)?.dice
    : (player as { dice?: unknown } | undefined)?.dice
  return Array.isArray(dice) ? (dice as number[]) : null
}

class LocalActionEffectTracker {
  private pendingMutations: Mutation[] = []
  private segments: LiveActionEffectV1[] = []
  private readonly nameResolver: (id: number) => string | null

  constructor(nameResolver: (id: number) => string | null) {
    this.nameResolver = nameResolver
  }

  feed(
    mutations: readonly Mutation[],
    canResume: boolean,
    phase: string,
    round: number,
    currentTurn: 0 | 1,
  ): void {
    this.pendingMutations.push(...mutations)
    if (!canResume || phase !== "action") return

    const hasSwitchTurn = this.pendingMutations.some((m) => m.type === "switchTurn")
    const who: 0 | 1 = hasSwitchTurn ? ((1 - currentTurn) as 0 | 1) : currentTurn
    const actionType: "combat" | "fast" = hasSwitchTurn ? "combat" : "fast"

    let skillUsed: { callerDefinitionId: number; skillDefinitionId: number } | null = null
    const damages: LiveActionEffectV1["damageDealt"] = []
    const reactions: Array<{ type: number }> = []
    let switchActiveTo: number | null = null
    let declaredEnd = false

    for (const m of this.pendingMutations) {
      switch (m.type) {
        case "pushRoundSkillLog":
          skillUsed = {
            callerDefinitionId: m.caller.definition.id,
            skillDefinitionId: m.skillId,
          }
          break
        case "pushPhaseDamageLog": {
          const di = m.damageEvent.damageInfo
          damages.push({
            targetDefinitionId: di.target.definition.id,
            value: di.value,
            type: di.type,
            causeDefeated: !!di.causeDefeated,
          })
          break
        }
        case "pushPhaseReactionLog":
          reactions.push({ type: m.reactionEvent.reactionInfo.type })
          break
        case "switchActive":
          switchActiveTo = m.value.definition.id
          break
        case "setPlayerFlag":
          if (m.flagName === "declaredEnd" && m.value) declaredEnd = true
          break
      }
    }

    const description = this.buildDescription(who, actionType, skillUsed, damages, switchActiveTo, declaredEnd)
    this.segments.push({
      round,
      who,
      actionType,
      skillUsed,
      damageDealt: damages,
      reactions,
      switchActiveToDefinitionId: switchActiveTo,
      declaredEnd,
      description,
    })
    this.pendingMutations = []
  }

  takeSegments(): LiveActionEffectV1[] {
    const out = this.segments
    this.segments = []
    return out
  }

  private buildDescription(
    who: 0 | 1,
    actionType: "combat" | "fast",
    skillUsed: { callerDefinitionId: number; skillDefinitionId: number } | null,
    damages: LiveActionEffectV1["damageDealt"],
    switchActiveTo: number | null,
    declaredEnd: boolean,
  ): string {
    const whoLabel = who === 0 ? "先手" : "后手"
    const typeLabel = actionType === "combat" ? "战斗行动" : "快速行动"
    const parts: string[] = []
    if (skillUsed) {
      const skillName = this.nameResolver(skillUsed.skillDefinitionId)
      parts.push(skillName ? `使用「${skillName}」` : `使用技能[${skillUsed.skillDefinitionId}]`)
    }
    const dmgTypes = ["物理", "冰", "水", "火", "雷", "风", "岩", "草", "穿透", "治疗"]
    for (const d of damages) {
      const targetName = this.nameResolver(d.targetDefinitionId)
      const typeName = dmgTypes[d.type] ?? `伤害类型[${d.type}]`
      parts.push(`对${targetName ?? `角色[${d.targetDefinitionId}]`}造成${d.value}点${typeName}伤害${d.causeDefeated ? "（击倒）" : ""}`)
    }
    if (switchActiveTo !== null) {
      const charName = this.nameResolver(switchActiveTo)
      parts.push(`切换到${charName ?? `角色[${switchActiveTo}]`}`)
    }
    if (declaredEnd) parts.push("宣布结束")
    if (parts.length === 0) return `${whoLabel}${typeLabel}`
    return `${whoLabel}${typeLabel}：${parts.join("；")}`
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = ""
    req.on("data", (chunk) => {
      data += chunk.toString()
    })
    req.on("end", () => {
      if (!data) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(data))
      } catch (e) {
        reject(e)
      }
    })
    req.on("error", reject)
  })
}

export class LiveMcpBridge {
  readonly liveSide: 0 | 1
  readonly playerIO: PlayerIO

  private readonly options: LiveBridgeOptions
  private readonly assetsManager: AssetsManager
  private readonly aiIo: AIClientPlayerIO
  private readonly effectTracker: LocalActionEffectTracker
  private readonly allowOpponentDeck: boolean
  private readonly snapshot: BridgeSnapshot
  private readonly actionEffectsBuffer: LiveActionEffectV1[] = []
  private readonly resolvedByIdempotency = new Map<string, LiveBridgeCommandResult>()

  private server: Server | null = null
  private boundPort: number
  private boundHost: string
  private connected = false
  private lastState: GameState | null = null
  private lastCommandResult: LiveBridgeCommandResult | null = null
  private lastIoError: LiveBridgeIoError | null = null
  private commandSeq = 0
  private rpcSeq = 0
  private ioErrorCount = 0
  private rejectedCommandCount = 0
  private readonly decisionLogs: LiveDecisionLogEntry[] = []

  constructor(options: LiveBridgeOptions) {
    this.options = options
    this.liveSide = options.liveSide
    this.boundHost = options.host ?? "127.0.0.1"
    this.boundPort = options.port ?? 0
    this.allowOpponentDeck = options.allowOpponentDeck ?? isOpponentDeckEnvAllowed()
    this.assetsManager = new AssetsManager({ version: options.gameVersion })
    this.aiIo = new AIClientPlayerIO()
    this.effectTracker = new LocalActionEffectTracker(
      (id) => this.assetsManager.getNameSync(id) ?? null,
    )

    const deckInfo = {
      players: [
        this.buildDeckInfoPlayer(0, options.deckCodes[0]),
        this.buildDeckInfoPlayer(1, options.deckCodes[1]),
      ] as [DeckInfoPlayer, DeckInfoPlayer],
    }

    this.snapshot = {
      aiPlayerWho: options.liveSide,
      hasPendingRpc: false,
      pendingMethod: null,
      pendingRequest: null,
      gamePhase: "not_started",
      currentPlayer: -1,
      round: 0,
      state: null,
      screen: null,
      deckInfo,
      updatedAt: 0,
      gameOver: false,
      winner: null,
    }

    this.playerIO = {
      notify: (notification: Notification) => {
        this.aiIo.notify(notification as unknown as Parameters<AIClientPlayerIO["notify"]>[0])
        this.refreshSnapshot()
      },
      rpc: (request: RpcRequest): Promise<RpcResponse> => {
        this.rpcSeq += 1
        const promise = this.aiIo.rpc(request as unknown as Parameters<AIClientPlayerIO["rpc"]>[0])
        this.refreshSnapshot()
        return promise as unknown as Promise<RpcResponse>
      },
    }
  }

  get port(): number {
    return this.boundPort
  }

  get url(): string {
    return `http://${this.boundHost}:${this.boundPort}`
  }

  async start(): Promise<LiveBridgeEndpoint> {
    if (this.server) {
      return { port: this.boundPort, url: this.url }
    }
    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(this.boundPort, this.boundHost, () => {
        server.off("error", reject)
        resolve()
      })
    })
    const addr = server.address() as AddressInfo | null
    if (addr && typeof addr.port === "number") {
      this.boundPort = addr.port
    }
    this.server = server
    this.connected = true
    this.snapshot.updatedAt = this.nextSnapshotTimestamp()
    return { port: this.boundPort, url: this.url }
  }

  async close(): Promise<void> {
    if (!this.snapshot.gameOver && this.snapshot.hasPendingRpc) {
      this.cancelPendingRpc()
    }
    const server = this.server
    this.server = null
    this.connected = false
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }

  onPause = (state: GameState, mutations: readonly Mutation[], canResume: boolean): void => {
    this.lastState = state
    this.effectTracker.feed(mutations, canResume, state.phase, state.roundNumber, state.currentTurn)
    const segments = this.effectTracker.takeSegments()
    if (segments.length > 0) {
      this.actionEffectsBuffer.push(...segments)
    }
    this.refreshSnapshot()
    if (state.phase === "gameEnd") {
      const winner = state.winner === 0 || state.winner === 1 ? state.winner : null
      this.markGameOver(winner)
    }
  }

  onIoError = (info: { who?: number; message?: string; phase?: string | null }): void => {
    this.ioErrorCount += 1
    this.lastIoError = {
      who: typeof info.who === "number" ? info.who : this.liveSide,
      message: info.message || "Unknown IoError",
      at: Date.now(),
      phase: info.phase ?? this.lastState?.phase ?? null,
      pendingMethod: this.aiIo.getPendingMethod(),
    }
  }

  markGameOver(winner: 0 | 1 | null): void {
    this.snapshot.gameOver = true
    this.snapshot.winner = winner
    this.snapshot.hasPendingRpc = false
    this.snapshot.pendingMethod = null
    this.snapshot.pendingRequest = null
    this.snapshot.gamePhase = "gameEnd"
    this.snapshot.updatedAt = this.nextSnapshotTimestamp()
  }

  cancelPendingRpc(): void {
    this.snapshot.hasPendingRpc = false
    this.snapshot.pendingMethod = null
    this.snapshot.pendingRequest = null
    this.snapshot.updatedAt = this.nextSnapshotTimestamp()
    this.aiIo.cancelRpc()
  }

  private nextSnapshotTimestamp(): number {
    const now = Date.now()
    return now > this.snapshot.updatedAt ? now : this.snapshot.updatedAt + 1
  }

  getMetrics(): LiveBridgeMetrics {
    return {
      liveSide: this.liveSide,
      decisionCount: this.decisionLogs.length,
      ioErrorCount: this.ioErrorCount,
      rejectedCommandCount: this.rejectedCommandCount,
      decisionLogs: [...this.decisionLogs],
      lastIoError: this.lastIoError,
    }
  }

  private buildDeckInfoPlayer(who: 0 | 1, deckCode: string): DeckInfoPlayer {
    const deck = this.assetsManager.decode(deckCode)
    const cardCounter = new Map<number, number>()
    for (const defId of deck.cards) {
      cardCounter.set(defId, (cardCounter.get(defId) ?? 0) + 1)
    }
    return {
      who,
      deck_code: deckCode,
      characters: deck.characters.map((did) => ({
        definition_id: did,
        name: this.assetsManager.getNameSync(did) ?? null,
      })),
      cards: [...cardCounter.entries()].map(([did, count]) => ({
        definition_id: did,
        name: this.assetsManager.getNameSync(did) ?? null,
        count,
      })),
      total_cards: deck.cards.length,
    }
  }

  private refreshSnapshot(): void {
    const pendingRpc = this.aiIo.getPendingRpc()
    const pendingMethod = this.aiIo.getPendingMethod()
    const latestState = this.lastState
    const exposed = latestState ? exposeState(this.liveSide, latestState) : null
    const latestNotification = this.aiIo.getLatestNotification()
    const notificationState = latestNotification?.state ?? null
    const effectiveExposed = (pendingRpc && notificationState) ? notificationState : exposed

    let stateForBridge: unknown = effectiveExposed
    let screenForBridge: unknown = effectiveExposed
    if (effectiveExposed && Array.isArray(effectiveExposed.player)) {
      const players = effectiveExposed.player
      stateForBridge = { ...effectiveExposed, player: players[this.liveSide] ?? null, players }
      screenForBridge = { ...effectiveExposed, player: players[this.liveSide] ?? null, players }
    }

    const isGameEndPhase = (latestState?.phase === "gameEnd") || this.snapshot.gameOver
    const winnerValue: 0 | 1 | null = isGameEndPhase
      ? (latestState && (latestState.winner === 0 || latestState.winner === 1)
        ? latestState.winner
        : this.snapshot.winner)
      : null

    this.snapshot.hasPendingRpc = !isGameEndPhase && !!pendingRpc
    this.snapshot.pendingMethod = !isGameEndPhase && pendingMethod ? pendingMethod : null
    this.snapshot.pendingRequest = !isGameEndPhase ? (pendingRpc?.request?.request ?? null) : null
    this.snapshot.gamePhase = effectiveExposed
      ? String(effectiveExposed.phase)
      : isGameEndPhase
        ? "gameEnd"
        : "running"
    this.snapshot.gameOver = isGameEndPhase
    this.snapshot.winner = winnerValue
    this.snapshot.currentPlayer = effectiveExposed?.currentTurn ?? -1
    this.snapshot.round = effectiveExposed?.roundNumber ?? 0
    this.snapshot.state = stateForBridge
    this.snapshot.screen = screenForBridge
    this.snapshot.updatedAt = this.nextSnapshotTimestamp()
  }

  private trimResolvedCache(): void {
    if (this.resolvedByIdempotency.size <= RESOLVED_CACHE_LIMIT) return
    const entries = [...this.resolvedByIdempotency.entries()]
      .sort((a, b) => a[1].resolvedAt - b[1].resolvedAt)
    const toDelete = entries.slice(0, entries.length - RESOLVED_CACHE_LIMIT)
    for (const [key] of toDelete) this.resolvedByIdempotency.delete(key)
  }

  private formatActionText(method: LiveBridgeMethod, payload: Record<string, unknown>, pendingRequest: unknown): string {
    switch (method) {
      case "action": {
        const idx = Number(payload.chosenActionIndex)
        const actions = getPendingActions(pendingRequest) ?? []
        const action = actions[idx] as unknown as Action | undefined
        const actionCase = action?.action
        if (!actionCase) return `Action #${idx + 1}`
        switch (actionCase.$case) {
          case "useSkill": {
            const name = this.assetsManager.getNameSync(actionCase.value.skillDefinitionId)
              ?? `Skill${actionCase.value.skillDefinitionId}`
            return `Use ${name}`
          }
          case "playCard": {
            const name = this.assetsManager.getNameSync(actionCase.value.cardDefinitionId)
              ?? `Card${actionCase.value.cardDefinitionId}`
            return `Play ${name}`
          }
          case "switchActive": {
            const name = this.assetsManager.getNameSync(actionCase.value.characterDefinitionId)
              ?? `Char${actionCase.value.characterDefinitionId}`
            return `Switch to ${name}`
          }
          case "elementalTuning":
            return "Elemental Tuning"
          case "declareEnd":
            return "Declare End"
          default:
            return `Action #${idx + 1}`
        }
      }
      case "chooseActive":
        return `Choose active (ID=${String(payload.activeCharacterId)})`
      case "rerollDice": {
        const dice = Array.isArray(payload.diceToReroll) ? payload.diceToReroll : []
        return `Reroll ${dice.length} dice`
      }
      case "switchHands": {
        const ids = Array.isArray(payload.removedHandIds) ? payload.removedHandIds : []
        return `Switch ${ids.length} cards`
      }
      case "selectCard": {
        const defId = Number(payload.selectedDefinitionId)
        const name = this.assetsManager.getNameSync(defId) ?? `Card${defId}`
        return `Select ${name}`
      }
    }
  }

  private validateSnapshotGuard(
    expectedPendingMethod: unknown,
    expectedSnapshotUpdatedAt: unknown,
  ): string | null {
    if (
      typeof expectedPendingMethod === "string"
      && this.snapshot.pendingMethod
      && expectedPendingMethod !== this.snapshot.pendingMethod
    ) {
      return `Stale: expected pending '${expectedPendingMethod}', current '${this.snapshot.pendingMethod}'`
    }
    if (
      typeof expectedSnapshotUpdatedAt === "number"
      && Number.isFinite(expectedSnapshotUpdatedAt)
      && expectedSnapshotUpdatedAt !== this.snapshot.updatedAt
    ) {
      return `Stale snapshot: expected updatedAt=${expectedSnapshotUpdatedAt}, current=${this.snapshot.updatedAt}`
    }
    return null
  }

  private applyLiveCommand(
    method: LiveBridgeMethod,
    body: Record<string, unknown>,
  ): Record<string, unknown> {
    const idempotencyRaw = body.idempotencyKey
    const idempotencyKey = typeof idempotencyRaw === "string" && idempotencyRaw.trim()
      ? idempotencyRaw.trim()
      : `${method}:${JSON.stringify(body)}`

    const expectedSnapshotUpdatedAt = typeof body.expectedSnapshotUpdatedAt === "number"
      && Number.isFinite(body.expectedSnapshotUpdatedAt)
      ? body.expectedSnapshotUpdatedAt
      : null
    const cacheKey = expectedSnapshotUpdatedAt !== null
      ? `ts:${expectedSnapshotUpdatedAt}:${idempotencyKey}`
      : `rpc:${this.rpcSeq}:${idempotencyKey}`

    const cached = this.resolvedByIdempotency.get(cacheKey)
    if (cached && Date.now() - cached.resolvedAt <= IDEMPOTENCY_CACHE_TTL_MS) {
      return {
        success: true,
        message: "Already resolved (idempotent)",
        commandId: cached.id,
        idempotencyKey,
        idempotentHit: true,
        alreadyResolved: true,
        lastCommandResult: cached,
      }
    }

    const reject = (reason: string, extra?: Record<string, unknown>): Record<string, unknown> => {
      this.rejectedCommandCount += 1
      const commandId = `cmd_${++this.commandSeq}_${Date.now()}`
      const failedResult: LiveBridgeCommandResult = {
        id: commandId,
        who: this.liveSide,
        method,
        idempotencyKey,
        success: false,
        message: reason,
        resolvedAt: Date.now(),
      }
      this.lastCommandResult = failedResult
      return {
        success: false,
        error: reason,
        message: reason,
        commandId,
        idempotencyKey,
        lastCommandResult: failedResult,
        ...extra,
      }
    }

    if (!this.snapshot.hasPendingRpc || !this.snapshot.pendingMethod) {
      return reject("No pending action request")
    }
    if (this.snapshot.pendingMethod !== method) {
      return reject(`Pending RPC is '${this.snapshot.pendingMethod}', expected '${method}'`)
    }
    const guardErr = this.validateSnapshotGuard(body.expectedPendingMethod, body.expectedSnapshotUpdatedAt)
    if (guardErr) {
      return reject(guardErr, {
        errorCode: "STALE_CONTEXT",
        snapshotUpdatedAt: this.snapshot.updatedAt,
      })
    }

    let responsePayload: Record<string, unknown>
    const pendingRequest = this.aiIo.getPendingRpc()?.request?.request ?? this.snapshot.pendingRequest

    switch (method) {
      case "action": {
        const actionIndex = body.actionIndex
        if (!Number.isInteger(actionIndex) || (actionIndex as number) <= 0) {
          return reject("Invalid actionIndex")
        }
        const usedDiceRaw = body.usedDice ?? []
        if (!isIntegerArray(usedDiceRaw)) {
          return reject("Invalid usedDice")
        }
        const actions = getPendingActions(pendingRequest)
        if (actions) {
          const selected = actions[(actionIndex as number) - 1]
          if (!selected) {
            return reject(`actionIndex must be 1-${actions.length}`)
          }
          if (selected.validity !== 0) {
            return reject("Selected action is not valid")
          }
          const requiredCost = Array.isArray(selected.requiredCost)
            ? (selected.requiredCost as Array<{ type?: number; count?: number }>)
            : []
          if (!checkDiceRequirement(requiredCost, usedDiceRaw)) {
            return reject("Dice do not satisfy required cost")
          }
        }
        const diceErr = validateDiceSelection(
          getPlayerDiceFromState(this.snapshot.state, this.liveSide),
          usedDiceRaw,
          "usedDice",
        )
        if (diceErr) {
          return reject(diceErr)
        }
        responsePayload = { chosenActionIndex: (actionIndex as number) - 1, usedDice: usedDiceRaw }
        break
      }
      case "chooseActive": {
        const activeCharacterId = body.activeCharacterId
        if (!Number.isInteger(activeCharacterId)) {
          return reject("Invalid activeCharacterId")
        }
        responsePayload = { activeCharacterId }
        break
      }
      case "rerollDice": {
        const diceToReroll = body.diceToReroll ?? []
        if (!isIntegerArray(diceToReroll)) {
          return reject("Invalid diceToReroll")
        }
        responsePayload = { diceToReroll }
        break
      }
      case "switchHands": {
        const removedHandIds = body.removedHandIds ?? []
        if (!isIntegerArray(removedHandIds)) {
          return reject("Invalid removedHandIds")
        }
        responsePayload = { removedHandIds }
        break
      }
      case "selectCard": {
        const selectedDefinitionId = body.selectedDefinitionId
        if (!Number.isInteger(selectedDefinitionId)) {
          return reject("Invalid selectedDefinitionId")
        }
        const pr = pendingRequest && typeof pendingRequest === "object"
          ? (pendingRequest as Record<string, unknown>)
          : null
        const candidateIds = Array.isArray((pr?.value as Record<string, unknown> | undefined)?.candidateDefinitionIds)
          ? ((pr!.value as { candidateDefinitionIds: number[] }).candidateDefinitionIds)
          : null
        if (candidateIds && !candidateIds.includes(selectedDefinitionId as number)) {
          return reject("Selected card candidate no longer matches current options")
        }
        responsePayload = { selectedDefinitionId }
        break
      }
    }

    const commandId = `cmd_${++this.commandSeq}_${Date.now()}`
    const cmdResult: LiveBridgeCommandResult = {
      id: commandId,
      who: this.liveSide,
      method,
      idempotencyKey,
      success: true,
      message: "Command applied",
      resolvedAt: Date.now(),
    }
    this.lastCommandResult = cmdResult
    const resolvedAtSnapshot = this.snapshot.updatedAt
    const resolvedForRpcSeq = this.rpcSeq
    this.resolvedByIdempotency.set(`rpc:${resolvedForRpcSeq}:${idempotencyKey}`, cmdResult)
    this.resolvedByIdempotency.set(`ts:${resolvedAtSnapshot}:${idempotencyKey}`, cmdResult)
    this.trimResolvedCache()

    // Synchronously clear pending RPC state BEFORE resolving the RPC promise so
    // an immediate follow-up /status poll never observes the stale pending RPC.
    this.snapshot.hasPendingRpc = false
    this.snapshot.pendingMethod = null
    this.snapshot.pendingRequest = null
    this.snapshot.updatedAt = this.nextSnapshotTimestamp()

    const applied = this.aiIo.respondToRpc({
      response: {
        $case: method,
        value: responsePayload,
      },
    } as unknown as RpcResponse)

    if (!applied) {
      return reject("Failed to apply command payload")
    }

    const reasoning = typeof body.explanation === "string" ? body.explanation : undefined
    const entry: LiveDecisionLogEntry = {
      who: this.liveSide,
      method,
      text: this.formatActionText(method, responsePayload, pendingRequest),
      time: Date.now(),
      ...(reasoning ? { reasoning } : {}),
    }
    this.decisionLogs.push(entry)
    this.options.onDecision?.(entry)

    return {
      success: true,
      message: "Command applied",
      commandId,
      idempotencyKey,
      idempotentHit: false,
      alreadyResolved: true,
      lastCommandResult: cmdResult,
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? ""
    const urlPath = rawUrl.split("?")[0] ?? ""
    if (!urlPath.startsWith("/api/mcp/")) {
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Not found" }))
      return
    }

    const subpath = urlPath.slice("/api/mcp/".length)
    const segments = subpath.split("/").filter(Boolean)
    const whoRaw = segments[0]
    const who: 0 | 1 | null = whoRaw === "0" ? 0 : whoRaw === "1" ? 1 : null
    if (who === null) {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Missing or invalid player identifier" }))
      return
    }
    const route = segments.slice(1).join("/") || ""
    res.setHeader("Content-Type", "application/json")

    try {
      const stale = this.connected && this.snapshot.updatedAt > 0
        && Date.now() - this.snapshot.updatedAt > STALE_TIMEOUT_MS
      const isLiveSeat = who === this.liveSide

      switch (route) {
        case "ping": {
          res.end(JSON.stringify({
            status: "ok",
            who,
            connected: this.connected,
            stale,
            gameRunning: this.connected && this.snapshot.gamePhase !== "not_started",
            controller: isLiveSeat ? "live" : "plan",
          }))
          return
        }
        case "status": {
          if (!isLiveSeat) {
            res.end(JSON.stringify({
              who,
              controller: "plan",
              hasPendingRpc: false,
              pendingMethod: null,
              pendingRequest: null,
              pendingActionCount: 0,
              gamePhase: this.snapshot.gamePhase,
              gameOver: this.snapshot.gameOver,
              winner: this.snapshot.winner,
              currentPlayer: this.snapshot.currentPlayer,
              round: this.snapshot.round,
              snapshotUpdatedAt: this.snapshot.updatedAt,
              aiPlayerWho: who,
              connected: this.connected,
              stale,
              hasPendingCommand: false,
              pendingCommandId: null,
              lastCommandResult: null,
              lastIoError: null,
            }))
            return
          }
          const pendingActions = getPendingActions(this.snapshot.pendingRequest)
          res.end(JSON.stringify({
            who,
            controller: "live",
            hasPendingRpc: this.snapshot.hasPendingRpc,
            pendingMethod: this.snapshot.pendingMethod,
            pendingRequest: this.snapshot.pendingRequest,
            pendingActionCount: pendingActions?.length ?? 0,
            gamePhase: this.snapshot.gamePhase,
            gameOver: this.snapshot.gameOver,
            winner: this.snapshot.winner,
            currentPlayer: this.snapshot.currentPlayer,
            round: this.snapshot.round,
            snapshotUpdatedAt: this.snapshot.updatedAt,
            aiPlayerWho: this.liveSide,
            connected: this.connected,
            stale,
            hasPendingCommand: false,
            pendingCommandId: null,
            lastCommandResult: this.lastCommandResult,
            lastIoError: this.lastIoError,
          }))
          return
        }
        case "available-commands": {
          const availableTools: Array<{ tool: string; description: string }> = [
            { tool: "wait_for_my_turn", description: "Wait (blocking) until it's your turn to act" },
          ]
          if (isLiveSeat && this.snapshot.hasPendingRpc && this.snapshot.pendingMethod) {
            switch (this.snapshot.pendingMethod) {
              case "action":
                availableTools.push({ tool: "choose_action", description: "Choose an action" })
                break
              case "chooseActive":
                availableTools.push({ tool: "choose_active", description: "Choose active character" })
                break
              case "rerollDice":
                availableTools.push({ tool: "reroll_dice", description: "Reroll dice" })
                break
              case "switchHands":
                availableTools.push({ tool: "switch_hands", description: "Switch hand cards" })
                break
              case "selectCard":
                availableTools.push({ tool: "select_card", description: "Select a card" })
                break
            }
          }
          res.end(JSON.stringify({
            available_tools: availableTools,
            has_pending_rpc: isLiveSeat ? this.snapshot.hasPendingRpc : false,
            pending_method: isLiveSeat ? this.snapshot.pendingMethod : null,
            connected: this.connected,
            who,
          }))
          return
        }
        case "state": {
          if (!isLiveSeat) {
            res.end(JSON.stringify({ error: "State endpoint only available for live MCP seat" }))
            return
          }
          if (!this.snapshot.state) {
            res.end(JSON.stringify({ error: "Game not initialized" }))
            return
          }
          res.end(JSON.stringify(this.snapshot.state))
          return
        }
        case "screen": {
          if (!isLiveSeat) {
            res.end(JSON.stringify({ error: "Screen endpoint only available for live MCP seat" }))
            return
          }
          if (!this.snapshot.screen) {
            res.end(JSON.stringify({ error: "Game not initialized" }))
            return
          }
          res.end(JSON.stringify(this.snapshot.screen))
          return
        }
        case "deck0":
        case "deck1": {
          const targetWho: 0 | 1 = route === "deck0" ? 0 : 1
          if (targetWho !== who && !this.allowOpponentDeck) {
            res.end(JSON.stringify({ error: "Opponent deck access is disabled" }))
            return
          }
          res.end(JSON.stringify(this.snapshot.deckInfo.players[targetWho]))
          return
        }
        case "action-effects": {
          if (!isLiveSeat) {
            res.end(JSON.stringify({ who, effects: [] }))
            return
          }
          const effects = this.actionEffectsBuffer.splice(0, this.actionEffectsBuffer.length)
          res.end(JSON.stringify({ who, effects }))
          return
        }
        case "next-command": {
          res.end(JSON.stringify({ command: null, who }))
          return
        }
        case "sync": {
          if (req.method !== "POST") {
            res.writeHead(405)
            res.end("{}")
            return
          }
          res.end(JSON.stringify({ ok: true, who }))
          return
        }
        case "command-result": {
          if (req.method !== "POST") {
            res.writeHead(405)
            res.end("{}")
            return
          }
          res.end(JSON.stringify({ ok: true }))
          return
        }
        case "game-over": {
          if (req.method !== "POST") {
            res.writeHead(405)
            res.end("{}")
            return
          }
          const body = (await readJsonBody(req)) as Record<string, unknown>
          const winner = body?.winner === 0 || body?.winner === 1 ? body.winner : null
          this.markGameOver(winner)
          res.end(JSON.stringify({ ok: true, who, gameOver: true, winner }))
          return
        }
        case "io-error": {
          if (req.method !== "POST") {
            res.writeHead(405)
            res.end("{}")
            return
          }
          const body = (await readJsonBody(req)) as Record<string, unknown>
          this.onIoError({
            who: body?.who === 0 || body?.who === 1 ? body.who : who,
            message: typeof body?.message === "string" ? body.message : undefined,
          })
          res.end(JSON.stringify({ ok: true, who, lastIoError: this.lastIoError }))
          return
        }
        case "disconnect": {
          res.end(JSON.stringify({ ok: true, who }))
          return
        }
        case "action":
        case "chooseActive":
        case "rerollDice":
        case "switchHands":
        case "selectCard": {
          if (req.method !== "POST") {
            res.writeHead(405)
            res.end("{}")
            return
          }
          if (!isLiveSeat) {
            res.end(JSON.stringify({
              success: false,
              error: `Player ${who} is controlled by compiled plan, not MCP`,
            }))
            return
          }
          const body = (await readJsonBody(req)) as Record<string, unknown>
          const result = this.applyLiveCommand(route, body)
          res.end(JSON.stringify(result))
          return
        }
        default: {
          res.writeHead(404)
          res.end(JSON.stringify({ error: `Unknown endpoint: /api/mcp/${who}/${route}` }))
          return
        }
      }
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({
          error: "Internal error",
          detail: e instanceof Error ? e.message : String(e),
        }))
      }
    }
  }
}
