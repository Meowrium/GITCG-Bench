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

import { createHash } from "node:crypto"
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ratingSeedsOf, reflectEvidenceSeedsOf, type SeedPoolsV1, type SeedPoolV1 } from "../seed-pools.js"
import { advanceV3Scheduler, initialV3SchedulerState, judgeV3Gate, judgeV3IsolatedRouteGate, nextV3SchedulerMode, type V3GateGuard, type V3GateOptions, type V3GatePoolInput, type V3GateResult, type V3SchedulerState } from "./v3-gate.js"

/** E_r 分段种子切片（默认从 0 取满 perOpponentSeeds） */
export interface V3EvidenceSlice {
  readonly startSeedIndex?: number
  readonly seedCount?: number
}

/** 逐层行为差异快照（按需识别独立 Single 与 General 各自是否改动） */
export interface V3PortfolioLayerDiff {
  readonly generalChanged: boolean
  readonly generalParentId: string
  readonly generalChildId: string
  readonly generalRouteLabels: readonly string[]
  readonly independentSingles: ReadonlyArray<{
    readonly label: string
    readonly changed: boolean
    readonly parentBehaviorId: string
    readonly childBehaviorId: string
  }>
}

/** `runV3Cycle` 策略消融可选项（缺省 = 旧 V3 环逐字节不变） */
export interface V3CycleOptions {
  readonly quickGamesPerOpponent?: number
  readonly fullGamesPerOpponent?: number
  readonly clusterBySeed?: boolean
  readonly recordGeneralControl?: boolean
  readonly fallbackNegativeSinglesToGeneral?: boolean
  readonly perOpponentAdoption?: boolean
  readonly stagedPromotion?: { readonly startRound: number; readonly maxWinRate: number }
  readonly gateOptions?: V3GateOptions
  readonly resume?: boolean
}

async function pathExists(p: string): Promise<boolean> {
  return access(p).then(() => true, () => false)
}

function isValidSchedulerState(raw: unknown): raw is V3SchedulerState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const s = raw as Record<string, unknown>
  return Number.isSafeInteger(s.round) && (s.round as number) >= 0
    && Number.isSafeInteger(s.lastSlowRound) && (s.lastSlowRound as number) >= 0
    && Number.isSafeInteger(s.fastRejectedStreak) && (s.fastRejectedStreak as number) >= 0
}

interface PersistedCheckpoint {
  round: number
  portfolio: string
  behaviorId: string
  spent: { games: number; calls: number; tokens: number }
}

function parsePersistedCheckpoint(raw: unknown, expectedRound: number, filePath: string): PersistedCheckpoint {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`invalid checkpoint in ${filePath}`)
  }
  const c = raw as Record<string, unknown>
  if (c.round !== expectedRound || typeof c.portfolio !== "string" || !c.portfolio || typeof c.behaviorId !== "string" || !c.behaviorId) {
    throw new Error(`corrupt checkpoint identity in ${filePath}`)
  }
  if (!c.spent || typeof c.spent !== "object" || Array.isArray(c.spent)) {
    throw new Error(`missing checkpoint spent in ${filePath}`)
  }
  return c as unknown as PersistedCheckpoint
}

interface PersistedGateDoc {
  round?: unknown
  parent?: { portfolio?: unknown; behaviorId?: unknown }
  child?: { portfolio?: unknown; behaviorId?: unknown }
  selected?: { portfolio?: unknown; behaviorId?: unknown }
  promotion?: { targetLabel?: unknown }
  gate?: { decision?: unknown }
  nextState?: unknown
}

function parsePersistedGate(raw: unknown, expectedRound: number, expectedParentBehaviorId: string | undefined, filePath: string): {
  decision: "adopt" | "keep-parent"
  child: V3Artifact | null
  promotionTarget: string | null
  nextState: V3SchedulerState
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`invalid gate record in ${filePath}`)
  }
  const g = raw as PersistedGateDoc
  if (g.round !== expectedRound) {
    throw new Error(`gate round mismatch in ${filePath}: expected ${expectedRound}, got ${String(g.round)}`)
  }
  if (expectedParentBehaviorId !== undefined && g.parent?.behaviorId !== expectedParentBehaviorId) {
    throw new Error(`gate parent mismatch in ${filePath}`)
  }
  if (!isValidSchedulerState(g.nextState) || g.nextState.round !== expectedRound) {
    throw new Error(`invalid scheduler state in ${filePath}`)
  }
  const decision = g.gate?.decision
  if (decision !== "adopt" && decision !== "keep-parent") {
    throw new Error(`invalid gate decision in ${filePath}`)
  }
  const selectedRaw = typeof g.selected?.portfolio === "string" && g.selected.portfolio && typeof g.selected?.behaviorId === "string" && g.selected.behaviorId
    ? { portfolio: g.selected.portfolio, behaviorId: g.selected.behaviorId }
    : null
  const childRaw = typeof g.child?.portfolio === "string" && g.child.portfolio && typeof g.child?.behaviorId === "string" && g.child.behaviorId
    ? { portfolio: g.child.portfolio, behaviorId: g.child.behaviorId }
    : null
  const promotionTarget = typeof g.promotion?.targetLabel === "string" && g.promotion.targetLabel
    ? g.promotion.targetLabel
    : null
  return { decision, child: decision === "adopt" ? (selectedRaw ?? childRaw) : childRaw, promotionTarget, nextState: g.nextState }
}

/** Model-facing ports get no validator outcomes, reference trees, H pool or prior rating reports. */
export interface V3Artifact { portfolio: string; behaviorId: string }
export type V3Path = "fast" | "slow"
export interface CycleEvidence { trainingDirs: readonly string[] }
export interface V3CyclePorts<Batch extends CycleEvidence> {
  author(): Promise<V3Artifact>
  evidence(artifact: V3Artifact, pool: SeedPoolV1, dir: string, slice?: V3EvidenceSlice): Promise<Batch>
  loadEvidence?(pool: SeedPoolV1, dir: string, slice?: V3EvidenceSlice): Promise<Batch | null>
  revise(input: { parent: V3Artifact; path: V3Path; round: number; trainingDirs: readonly string[]; outDir: string }): Promise<V3Artifact>
  loadRevised?(input: { parent: V3Artifact; round: number; outDir: string }): Promise<V3Artifact | null>
  promoteSingle?(input: { parent: V3Artifact; targetLabel: string; round: number; trainingDirs: readonly string[]; outDir: string }): Promise<V3Artifact>
  loadPromotedSingle?(input: { parent: V3Artifact; targetLabel: string; round: number; outDir: string }): Promise<V3Artifact | null>
  nonIndependentLabels?(artifact: V3Artifact): Promise<readonly string[]>
  opponentWinRates?(batch: Batch): Readonly<Record<string, number>>
  compare(base: Batch, child: Batch): readonly V3GatePoolInput[]
  rate(artifact: V3Artifact, pool: SeedPoolV1, dir: string): Promise<void>
  usage(): Promise<{ games: number; calls: number; tokens: number }>
  sliceEvidence?(batch: Batch, seeds: readonly number[]): Batch
  mergeEvidence?(first: Batch, second: Batch): Batch
  generalControl?(artifact: V3Artifact, baseEvidence: Batch, pool: SeedPoolV1, dir: string, opts?: { clusterBySeed?: boolean }): Promise<unknown>
  applyGeneralFallback?(input: { artifact: V3Artifact; fallbackLabels: readonly string[]; outDir: string }): Promise<V3Artifact>
  inspectPortfolioDiff?(parent: V3Artifact, child: V3Artifact): Promise<V3PortfolioLayerDiff>
  assemblePortfolio?(input: { parent: V3Artifact; child: V3Artifact; adoptGeneral: boolean; adoptSingles: readonly string[]; round: number; outDir: string }): Promise<V3Artifact>
}

/** 仅接受 actor 已验证的内容拒绝；其他异常原样上抛。 */
function verifiedCandidateRejectionOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown }
  if (candidate.name !== "V3ActorError" || candidate.code !== "candidate-rejected" || typeof candidate.message !== "string") return null
  return candidate.message.split(/\r?\n/)[0]!.slice(0, 240)
}

// Ignore metadata and prose. Array order and executable condition/flag/action objects are significant.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "reason").sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, v]) => [key, canonical(v)]))
}
export function v3BehaviorId(layers: readonly { route: string; plan: object }[]): string {
  const semantics = layers.map(({ route, plan }) => {
    const tree = Object.fromEntries(Object.entries(plan).filter(([k]) => ["opening", "phases", "rules", "intents", "fallback", "selectCard", "values", "budget"].includes(k)))
    // These intent annotations are human-facing only. Do not strip `kind` from
    // action selectors, condition expressions, or other executable objects.
    if (Array.isArray(tree.intents)) tree.intents = tree.intents.map((node: Record<string, unknown>) => Object.fromEntries(Object.entries(node).filter(([k]) => !["label", "kind", "evidence"].includes(k))))
    return { route, tree }
  }).sort((a, b) => a.route < b.route ? -1 : a.route > b.route ? 1 : 0)
  return createHash("sha256").update(JSON.stringify(canonical(semantics))).digest("hex")
}

/**
 * Write immutable checkpoints **after** rating, so `spent` includes the round's rating cost.
 * Order per generation: select identity → rate (void, no model reads it) → checkpoint.
 * H has no port in this function.
 */
export async function runV3Cycle<Batch extends CycleEvidence>(input: {
  rounds: number; seedPools: SeedPoolsV1; outDir: string; ports: V3CyclePorts<Batch>; options?: V3CycleOptions
}) {
  const { rounds, seedPools, outDir, ports, options } = input
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("invalid generation count")
  // Claim the run namespace **before any model-facing port runs**. A second run into the same
  // outDir must fail here — not after evidence/rating have already overwritten r0. Non-recursive
  // on purpose: an existing r0 (ours or someone else's) is never reused unless explicit `resume: true`.
  await mkdir(outDir, { recursive: true })
  const r0Exists = await pathExists(join(outDir, "r0"))
  if (options?.resume !== true || !r0Exists) {
    await mkdir(join(outDir, "r0"), { recursive: false })
  }
  const checkpoints: { round: number; portfolio: string; behaviorId: string; spent: Awaited<ReturnType<typeof ports.usage>> }[] = []
  async function checkpoint(round: number, selected: V3Artifact) {
    const row = { round, ...selected, spent: await ports.usage() }
    await writeFile(join(outDir, `checkpoint-r${round}.json`), JSON.stringify(row, null, 2) + "\n", { flag: "wx" })
    checkpoints.push(row)
  }
  const gateOpts: V3GateOptions | undefined = options?.gateOptions || options?.clusterBySeed
    ? { ...(options.gateOptions ?? {}), ...(options.clusterBySeed ? { clusterBySeed: true } : {}) }
    : undefined
  let parent: V3Artifact
  let state = initialV3SchedulerState()
  let startRound = 1
  const attemptedPromotions = new Set<string>()
  const selectPromotionTarget = async (
    round: number,
    currentParent: V3Artifact,
    evidenceBatch: Batch,
  ): Promise<{ targetLabel: string; parentWinRate: number } | null> => {
    const cfg = options?.stagedPromotion
    if (
      cfg === undefined
      || round < cfg.startRound
      || ports.promoteSingle === undefined
      || ports.nonIndependentLabels === undefined
      || ports.opponentWinRates === undefined
    ) {
      return null
    }
    const eligible = await ports.nonIndependentLabels(currentParent)
    const winRates = ports.opponentWinRates(evidenceBatch)
    const candidates = eligible
      .filter((label) => !attemptedPromotions.has(label) && typeof winRates[label] === "number" && winRates[label]! < cfg.maxWinRate)
      .sort((a, b) => {
        const diff = winRates[a]! - winRates[b]!
        if (diff !== 0) return diff
        return a < b ? -1 : a > b ? 1 : 0
      })
    if (candidates.length === 0) return null
    const targetLabel = candidates[0]!
    return { targetLabel, parentWinRate: winRates[targetLabel]! }
  }
  let preloadedRound: {
    round: number
    base: Batch
    child: V3Artifact
    promotion: { targetLabel: string; parentWinRate: number } | null
  } | null = null
  if (options?.resume === true && r0Exists) {
    const r0CpPath = join(outDir, "checkpoint-r0.json")
    if (!(await pathExists(r0CpPath))) {
      throw new Error(`cannot resume ${outDir}: r0 exists without checkpoint-r0.json`)
    }
    let lastCompletedRound = -1
    for (let k = 0; k <= rounds; k++) {
      const cpPath = join(outDir, `checkpoint-r${k}.json`)
      if (!(await pathExists(cpPath))) break
      const parsedCp = parsePersistedCheckpoint(JSON.parse(await readFile(cpPath, "utf8")), k, cpPath)
      checkpoints.push(parsedCp)
      lastCompletedRound = k
    }
    const lastCp = checkpoints[checkpoints.length - 1]!
    parent = { portfolio: lastCp.portfolio, behaviorId: lastCp.behaviorId }
    for (let k = 1; k <= lastCompletedRound; k++) {
      const gatePath = join(outDir, `r${k}`, "gate.json")
      const parsedGate = parsePersistedGate(JSON.parse(await readFile(gatePath, "utf8")), k, undefined, gatePath)
      if (parsedGate.promotionTarget !== null) attemptedPromotions.add(parsedGate.promotionTarget)
      if (k === lastCompletedRound) state = parsedGate.nextState
    }
    startRound = lastCompletedRound + 1
    if (startRound <= rounds) {
      const nextDir = join(outDir, `r${startRound}`)
      const nextGatePath = join(nextDir, "gate.json")
      if (await pathExists(nextGatePath)) {
        const parsedNextGate = parsePersistedGate(JSON.parse(await readFile(nextGatePath, "utf8")), startRound, parent.behaviorId, nextGatePath)
        if (parsedNextGate.promotionTarget !== null) attemptedPromotions.add(parsedNextGate.promotionTarget)
        if (parsedNextGate.decision === "adopt" && parsedNextGate.child !== null) {
          parent = parsedNextGate.child
        }
        state = parsedNextGate.nextState
        await rm(join(nextDir, "rating"), { recursive: true, force: true })
        await ports.rate(parent, ratingSeedsOf(seedPools, startRound), join(nextDir, "rating"))
        await checkpoint(startRound, parent)
        startRound++
      } else if (await pathExists(nextDir)) {
        const pool = reflectEvidenceSeedsOf(seedPools, startRound)
        const loadedBase = ports.loadEvidence ? await ports.loadEvidence(pool, join(nextDir, "parent")) : null
        const prePromo = loadedBase !== null ? await selectPromotionTarget(startRound, parent, loadedBase) : null
        const loadedChild = loadedBase === null
          ? null
          : prePromo !== null
            ? (ports.loadPromotedSingle
                ? await ports.loadPromotedSingle({
                    parent: { ...parent },
                    targetLabel: prePromo.targetLabel,
                    round: startRound,
                    outDir: join(nextDir, "proposal"),
                  })
                : null)
            : (ports.loadRevised
                ? await ports.loadRevised({ parent: { ...parent }, round: startRound, outDir: join(nextDir, "proposal") })
                : null)
        if (loadedBase !== null && loadedChild !== null) {
          if (prePromo !== null) attemptedPromotions.add(prePromo.targetLabel)
          preloadedRound = { round: startRound, base: loadedBase, child: loadedChild, promotion: prePromo }
          for (const sub of ["child", "child-stage1", "child-stage2", "rating"]) {
            await rm(join(nextDir, sub), { recursive: true, force: true })
          }
        } else {
          await rm(nextDir, { recursive: true, force: true })
        }
      }
    }
  } else {
    parent = await ports.author()
    const e0Pool = reflectEvidenceSeedsOf(seedPools, 0)
    const r0Evidence = await ports.evidence(parent, e0Pool, join(outDir, "r0", "evidence"))
    if (options?.recordGeneralControl === true && ports.generalControl !== undefined) {
      const controlReport = await ports.generalControl(parent, r0Evidence, e0Pool, join(outDir, "r0", "general-control"), {
        ...(options.clusterBySeed ? { clusterBySeed: true } : {}),
      })
      let outputReport: unknown = controlReport
      if (options?.fallbackNegativeSinglesToGeneral === true && ports.applyGeneralFallback !== undefined) {
        const perOpponent = (
          controlReport && typeof controlReport === "object" && !Array.isArray(controlReport)
            ? (controlReport as { perOpponent?: Record<string, { meanDiff?: unknown }> }).perOpponent
            : undefined
        ) ?? {}
        const fallbackLabels = Object.entries(perOpponent)
          .filter(([, reading]) => typeof reading?.meanDiff === "number" && reading.meanDiff < 0)
          .map(([label]) => label)
          .sort()
        if (fallbackLabels.length > 0) {
          parent = await ports.applyGeneralFallback({
            artifact: parent,
            fallbackLabels,
            outDir: join(outDir, "r0", "fallback"),
          })
        }
        outputReport = {
          ...(controlReport && typeof controlReport === "object" && !Array.isArray(controlReport)
            ? (controlReport as Record<string, unknown>)
            : {}),
          fallbackToGeneral: fallbackLabels,
          selectedPortfolio: parent.portfolio,
          selectedBehaviorId: parent.behaviorId,
        }
      }
      await writeFile(join(outDir, "r0", "general-control.json"), JSON.stringify(outputReport, null, 2) + "\n", { flag: "wx" })
    }
    // Cost accounting order（全轮统一）：**先定身份 → 再评级 → 最后 checkpoint**。
    // `rate` 返回 void 且任何模型端口都读不到它；放在选树之后，checkpoint 的 `spent`
    // 才包含本轮的评级花费。不要把它挪到选树之前。
    await ports.rate(parent, ratingSeedsOf(seedPools, 0), join(outDir, "r0", "rating"))
    await checkpoint(0, parent)
  }
  for (let round = startRound; round <= rounds; round++) {
    const dir = join(outDir, `r${round}`)
    const pool = reflectEvidenceSeedsOf(seedPools, round)
    const path = nextV3SchedulerMode(state)
    const preloaded = preloadedRound !== null && preloadedRound.round === round ? preloadedRound : null
    let base: Batch
    let child: V3Artifact | null = null
    let rejection: string | null = null
    let promotionInfo: { targetLabel: string; parentWinRate: number } | null
    if (preloaded !== null) {
      base = preloaded.base
      child = preloaded.child
      promotionInfo = preloaded.promotion
    } else {
      await mkdir(dir, { recursive: false })
      // Re-play P on E_r, not on last round's E and never hand V_{r-1} transcripts to revise().
      base = await ports.evidence(parent, pool, join(dir, "parent"))
      promotionInfo = await selectPromotionTarget(round, parent, base)
      try {
        if (promotionInfo !== null) {
          attemptedPromotions.add(promotionInfo.targetLabel)
          child = await ports.promoteSingle!({
            parent: { ...parent },
            targetLabel: promotionInfo.targetLabel,
            round,
            trainingDirs: [...base.trainingDirs],
            outDir: join(dir, "proposal"),
          })
        } else {
          child = await ports.revise({ parent: { ...parent }, path: path.mode, round, trainingDirs: [...base.trainingDirs], outDir: join(dir, "proposal") })
        }
      } catch (error) {
        rejection = verifiedCandidateRejectionOf(error)
        if (rejection === null) throw error
      }
    }
    const quickSeeds = options?.quickGamesPerOpponent !== undefined ? Math.floor(options.quickGamesPerOpponent / 2) : null
    const pairedRowsMaybe = (base as unknown as { pairedRows?: readonly { seed: number }[] }).pairedRows
    const inferredFullSeeds = options?.fullGamesPerOpponent !== undefined
      ? Math.floor(options.fullGamesPerOpponent / 2)
      : Array.isArray(pairedRowsMaybe) && pairedRowsMaybe.length > 0
        ? new Set(pairedRowsMaybe.map((r) => r.seed)).size
        : pool.rawSeeds.length
    const useTwoStage = quickSeeds !== null
      && quickSeeds >= 1
      && inferredFullSeeds > quickSeeds
      && rejection === null
      && child !== null
      && child.behaviorId !== parent.behaviorId
      && ports.sliceEvidence !== undefined
      && ports.mergeEvidence !== undefined
    let gate: V3GateResult | { decision: "keep-parent"; guard: string; reason: string; pools: [] }
    let splitMeta: { stage: "quick" | "confirm"; stage1Gate?: unknown } | undefined
    let perRouteMeta: unknown
    let selectedArtifact: V3Artifact | null = null
    const usePerRoute = options?.perOpponentAdoption === true
      && rejection === null
      && child !== null
      && child.behaviorId !== parent.behaviorId
      && ports.inspectPortfolioDiff !== undefined
      && ports.assemblePortfolio !== undefined
    if (usePerRoute) {
      const diff = await ports.inspectPortfolioDiff!(parent, child!)
      const changedSingles = diff.independentSingles.filter((s) => s.changed).map((s) => s.label).sort()
      const evaluatePerRoute = (pools: readonly V3GatePoolInput[]) => {
        const publicPools = pools.filter((p) => p.kind === "public-ref")
        const evoByLabel = new Map(pools.filter((p) => p.kind === "evolution").map((p) => [p.label, p]))
        let generalGate: V3GateResult | null = null
        if (diff.generalChanged) {
          if (diff.generalRouteLabels.length === 0) {
            generalGate = {
              decision: "keep-parent",
              guard: "no-evolution-pool",
              reason: "General 已修改，但 E_r 中无 general 路由的训练对手 ⇒ 保留父 General。",
              pools: [],
              publicRefs: { present: publicPools.length, required: 2, regressed: [] },
              intermediate: { provided: false, usedForDecision: false },
            }
          } else {
            const genPools = [...diff.generalRouteLabels.map((l) => evoByLabel.get(l)!).filter(Boolean), ...publicPools]
            generalGate = judgeV3Gate({ parentPlanId: diff.generalParentId, childPlanId: diff.generalChildId, pools: genPools }, gateOpts)
          }
        }
        const singleGates: Record<string, V3GateResult> = {}
        for (const s of diff.independentSingles) {
          if (!s.changed) continue
          const poolForSingle = evoByLabel.get(s.label)
          singleGates[s.label] = poolForSingle
            ? judgeV3IsolatedRouteGate({ parentPlanId: s.parentBehaviorId, childPlanId: s.childBehaviorId, pool: poolForSingle }, gateOpts)
            : {
                decision: "keep-parent",
                guard: "no-evolution-pool",
                reason: `single:${s.label} 缺 E_r 对手池 ⇒ 保留父。`,
                pools: [],
                publicRefs: { present: 0, required: 0, regressed: [] },
                intermediate: { provided: false, usedForDecision: false },
              }
        }
        const adoptGeneral = generalGate?.decision === "adopt"
        const adoptedSingles = Object.entries(singleGates).filter(([, g]) => g.decision === "adopt").map(([label]) => label).sort()
        const anyAdopted = adoptGeneral || adoptedSingles.length > 0
        const routeResults = [...(generalGate ? [generalGate] : []), ...Object.values(singleGates)]
        const anyInconclusive = routeResults.some((g) => g.guard === "inconclusive")
        const routeNotes = [
          ...(generalGate ? [`general=${generalGate.decision}(${generalGate.guard ?? "ok"})`] : []),
          ...Object.entries(singleGates).map(([label, g]) => `${label}=${g.decision}(${g.guard ?? "ok"})`),
        ]
        const firstGuard: V3GateGuard = anyInconclusive
          ? "inconclusive"
          : (routeResults.find((g) => g.guard !== null)?.guard ?? "no-op")
        const combinedGate: V3GateResult = {
          decision: anyAdopted ? "adopt" : "keep-parent",
          guard: anyAdopted ? null : firstGuard,
          reason: `逐路由判决：${routeNotes.join("; ") || "无变化"}`,
          pools: routeResults.flatMap((g) => g.pools),
          publicRefs: generalGate?.publicRefs ?? { present: publicPools.length, required: 0, regressed: [] },
          intermediate: { provided: false, usedForDecision: false },
        }
        return { gate: combinedGate, generalGate, singleGates, adoptGeneral, adoptedSingles, anyAdopted, anyInconclusive }
      }

      let ev
      if (useTwoStage) {
        const stage1Seeds = pool.rawSeeds.slice(0, quickSeeds!)
        const childStage1 = await ports.evidence(child!, pool, join(dir, "child-stage1"), { startSeedIndex: 0, seedCount: quickSeeds! })
        const baseStage1 = ports.sliceEvidence!(base, stage1Seeds)
        const ev1 = evaluatePerRoute(ports.compare(baseStage1, childStage1))
        if (ev1.anyInconclusive) {
          const childStage2 = await ports.evidence(child!, pool, join(dir, "child-stage2"), {
            startSeedIndex: quickSeeds!,
            seedCount: inferredFullSeeds - quickSeeds!,
          })
          const childMerged = ports.mergeEvidence!(childStage1, childStage2)
          ev = evaluatePerRoute(ports.compare(base, childMerged))
          splitMeta = { stage: "confirm", stage1Gate: { gate: ev1.gate, generalGate: ev1.generalGate, singleGates: ev1.singleGates } }
        } else {
          ev = ev1
          splitMeta = { stage: "quick" }
        }
      } else {
        ev = evaluatePerRoute(ports.compare(base, await ports.evidence(child!, pool, join(dir, "child"))))
      }

      gate = ev.gate
      perRouteMeta = {
        generalChanged: diff.generalChanged,
        generalRouteLabels: diff.generalRouteLabels,
        adoptGeneral: ev.adoptGeneral,
        adoptedSingles: ev.adoptedSingles,
        generalGate: ev.generalGate,
        singleGates: ev.singleGates,
      }
      if (ev.anyAdopted) {
        if (ev.adoptGeneral === diff.generalChanged && ev.adoptedSingles.length === changedSingles.length) {
          selectedArtifact = child
        } else {
          selectedArtifact = await ports.assemblePortfolio!({
            parent,
            child: child!,
            adoptGeneral: ev.adoptGeneral,
            adoptSingles: ev.adoptedSingles,
            round,
            outDir: join(dir, "adopted"),
          })
        }
      }
    } else if (useTwoStage) {
      const stage1Seeds = pool.rawSeeds.slice(0, quickSeeds)
      const childStage1 = await ports.evidence(child!, pool, join(dir, "child-stage1"), { startSeedIndex: 0, seedCount: quickSeeds })
      const baseStage1 = ports.sliceEvidence!(base, stage1Seeds)
      const poolsStage1 = ports.compare(baseStage1, childStage1)
      const stage1Gate = judgeV3Gate({ parentPlanId: parent.behaviorId, childPlanId: child!.behaviorId, pools: poolsStage1 }, gateOpts)
      if (stage1Gate.guard === "inconclusive") {
        const childStage2 = await ports.evidence(child!, pool, join(dir, "child-stage2"), {
          startSeedIndex: quickSeeds,
          seedCount: inferredFullSeeds - quickSeeds,
        })
        const childMerged = ports.mergeEvidence!(childStage1, childStage2)
        const poolsFull = ports.compare(base, childMerged)
        gate = judgeV3Gate({ parentPlanId: parent.behaviorId, childPlanId: child!.behaviorId, pools: poolsFull }, gateOpts)
        splitMeta = { stage: "confirm", stage1Gate }
      } else {
        gate = stage1Gate
        splitMeta = { stage: "quick" }
      }
      selectedArtifact = gate.decision === "adopt" ? child : null
    } else {
      const pools = child === null || child.behaviorId === parent.behaviorId ? [] : ports.compare(base, await ports.evidence(child, pool, join(dir, "child")))
      gate = rejection !== null
        ? { decision: "keep-parent" as const, guard: "proposal-rejected", reason: rejection, pools: [] }
        : judgeV3Gate({ parentPlanId: parent.behaviorId, childPlanId: child!.behaviorId, pools }, gateOpts)
      selectedArtifact = gate.decision === "adopt" ? child : null
    }
    const nextState = advanceV3Scheduler(state, { kind: path.mode, decision: gate.decision })
    await writeFile(join(dir, "gate.json"), JSON.stringify({
      round,
      parent,
      child: child ?? { produced: false, portfolio: null, behaviorId: null },
      ...(selectedArtifact !== null && child !== null && selectedArtifact.portfolio !== child.portfolio ? { selected: selectedArtifact } : {}),
      ...(promotionInfo !== null ? { promotion: promotionInfo } : {}),
      path,
      ...(splitMeta ?? {}),
      ...(perRouteMeta !== undefined ? { perRoute: perRouteMeta } : {}),
      gate,
      nextState,
    }, null, 2) + "\n", { flag: "wx" })
    // 内容拒绝只保父并继续；r0 在循环外，起草失败仍直接终止。
    if (gate.decision === "adopt" && selectedArtifact !== null) parent = selectedArtifact
    state = nextState
    await ports.rate(parent, ratingSeedsOf(seedPools, round), join(dir, "rating"))
    await checkpoint(round, parent)
  }
  return { checkpoints, selected: parent, scheduler: state }
}
