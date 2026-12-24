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

import assert from "node:assert/strict"
import { readFile, mkdir, writeFile, rename, stat } from "node:fs/promises"
import { join, relative, resolve, dirname } from "node:path"
import { createHash } from "node:crypto"
import { parseArgs } from "node:util"
import { deriveGameSeeds, type DeckConfig, type GameData } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity } from "@gi-tcg/typings"
import { SandboxRunner } from "../../src/sandbox/runner.js"
import { PlanPlayerIO } from "../../src/runtime/plan-oneshot/plan-player-io.js"
import { combinedChain, type ChainLayerSpec } from "../../src/runtime/plan-oneshot/rule-chain.js"
import { evaluateWhenAll, type PlanFieldContext } from "../../src/runtime/plan-oneshot/fields.js"
import {
  candidateMatchesSpec,
  candidateTieBreakScore,
  buildSkillTypeIndex,
  declaredValueOf,
  previewDamageVsOpponent,
  damagePreviewsOf,
  type RpcAction,
  type ActionMatchContext,
} from "../../src/runtime/plan-oneshot/action-match.js"
import { effectiveDamage, demandOfCost } from "../../src/runtime/plan-oneshot/spend-planner.js"
import { resolveHandPolicy } from "../../src/runtime/plan-oneshot/tactical-hand-policy.js"
import { TURN_SOLVER_DISABLED } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import {
  loadPortfolioWithValidation,
  routeSingle,
  type ResolvedPortfolio,
  type ResolvedSingle,
} from "../../src/runtime/plan-oneshot/portfolio.js"
import { assertSeedPoolsV1, seedPoolReservationErrors } from "../../src/runtime/plan-oneshot/seed-pools.js"
import type { AnyGamePlanV1V2 as Plan } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import { cardCounts, loadDefinitions } from "./p5-tier0-ab-verify.js"

const version = "v4.0.0"
const root = "output/dir2-rule-competition-probe-20261224"
const b2 = "output/v3-then-fallbacks-b2-20261224"
const telemetry = "output/v3-telemetry-b2-crossdeck-20261222"
const seeds = Array.from({ length: 16 }, (_, i) => 71001 + i)
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8"))
const rel = (path: string) => relative(process.cwd(), path).replaceAll("\\", "/")
async function save(path: string, text: string) {
  await writeFile(path + ".tmp", text)
  await rename(path + ".tmp", path)
}
export function cost(requiredCost: unknown) {
  const { demand, energy } = demandOfCost(requiredCost)
  return { dice: [...demand.values()].reduce((a, b) => a + b, 0), energy }
}
function metrics(action: RpcAction, ctx: ActionMatchContext) {
  assert(ctx.opponentHp && action.action)
  const kills = new Set(
    damagePreviewsOf(action)
      .filter((d) => d.causeDefeated && ctx.opponentCharacterIds.has(d.targetId))
      .map((d) => d.targetId),
  ).size
  return {
    kind: action.action.$case,
    damage: previewDamageVsOpponent(action, ctx),
    effectiveDamage: effectiveDamage(action, ctx.opponentHp, ctx, 0).value,
    kills,
    ...cost(action.requiredCost),
    values: ctx.declaredValues ? declaredValueOf(action, ctx) : null,
  }
}
type Score = ReturnType<typeof metrics>
export function pareto(a: Omit<Score, "kind">, b: Omit<Score, "kind">) {
  const diff = [
    a.damage - b.damage,
    a.effectiveDamage - b.effectiveDamage,
    a.kills - b.kills,
    b.dice - a.dice,
    b.energy - a.energy,
    (a.values ?? 0) - (b.values ?? 0),
  ]
  const up = diff.some((x) => x > 0)
  const down = diff.some((x) => x < 0)
  return up ? (down ? "trade" : "up") : down ? "down" : "equal"
}
export function classify(index: number, candidates: readonly number[]) {
  return candidates.some((i) => i !== index) ? "competition" : candidates.length ? "redundant" : "thenMiss"
}
type Table = "intent" | "phase" | "global" | "reflex" | "script"
type Rule = { key: string; table: Table; owner: number }
export function bucket(a: Pick<Rule, "owner" | "table">, b: Pick<Rule, "owner" | "table">) {
  if (a.table === "script" || b.table === "script") return "script"
  if (a.table === "reflex") return b.table === "reflex" ? "reflexInternal" : "tier0"
  assert.notEqual(b.table, "reflex")
  return a.table === b.table && a.owner === b.owner ? "same" : "cross"
}
type Entry = Rule & { option: number; indices: number[] }
type Point = {
  raw: number
  valid: number
  allowed: number
  chosen: number
  upstream: Entry | null
  downstream: Entry[]
  scores: Record<number, Score>
  active: (string | null)[]
  phases: (string | null)[]
}
type Layer = ChainLayerSpec & { plan: Plan }
type Bundle = {
  localRules: ({ rules: ChainLayerSpec["localRules"]; intentId: string } | null)[]
  scripts: ({ step: NonNullable<ChainLayerSpec["scriptSteps"]>[number] | null; intentId: string } | null)[]
  refs: ({ intent?: { id: string | null } } | undefined)[]
}
type Pool = { index: number; action: RpcAction }[]
type Live = { layers: readonly Layer[]; contexts: readonly PlanFieldContext[]; bundle: Bundle }
type Spend = { validActions: Pool; matchCtx: ActionMatchContext; treeChoiceIndex: number; treeFallback: boolean }
// Observe only this player instance. Both calls run before chosen-action bookkeeping.
interface Hooks {
  runIntentStep(layers: readonly Layer[], contexts: readonly PlanFieldContext[], opts?: unknown): Bundle
  runSpendPlanner(args: Spend): unknown
}
function inspectPoint(
  { layers, contexts, bundle }: Live,
  s: Spend,
  raw: RpcAction[],
  skills: ReturnType<typeof buildSkillTypeIndex>,
): Point {
  const active = layers.map((_, i) => bundle.refs[i]?.intent?.id ?? null)
  const phases = contexts.map((c) => c.phaseId ?? null)
  const clean = contexts.map((c) => ({ ...c, candPredicateReads: undefined }))
  const hand = resolveHandPolicy(
    layers.map(({ plan }, i) => ({
      global: plan.handPolicy,
      ctx: clean[i],
      active:
        plan.version === "GamePlanV2" ? plan.intents?.find((x) => x.id === active[i])?.handPolicy : undefined,
    })),
    s.matchCtx,
  )
  const specs = layers.map(({ plan, layer, layerLabel }, i) => {
    const local = bundle.localRules[i]
    const script = bundle.scripts[i]
    return {
      plan,
      layer,
      layerLabel,
      activePhase: phases[i],
      localRules: local?.rules,
      intentId: local?.intentId ?? script?.intentId,
      scriptSteps: script?.step ? [script.step] : [],
    }
  })
  const pool = s.validActions
  for (const { index, action } of pool) {
    assert(raw[index] === action && action.validity === ActionValidity.VALID && hand.allows(action))
  }
  const scores: Record<number, Score> = {}
  const rows: Entry[] = []
  for (const { rule, layerIndex: i } of combinedChain(specs, { evolutionV3: true })) {
    if (!evaluateWhenAll(rule.when, clean[i])) continue
    const table: Table =
      rule.scope === "script"
        ? "script"
        : rule.intentId !== undefined
          ? "intent"
          : rule.scope === "phase"
            ? "phase"
            : rule.scope === "reflex"
              ? "reflex"
              : "global"
    const key = [layers[i].layerLabel ?? "general", table, rule.intentId ?? rule.phaseId, rule.priority]
      .filter((x) => x !== undefined)
      .join(":")
    const row: Entry = { key, table, owner: i, indices: [], option: -1 }
    for (const [option, { then }] of [rule, ...(rule.thenFallbacks ?? [])].entries()) {
      const matches = pool
        .filter((m) => candidateMatchesSpec(then, m.action, s.matchCtx, skills))
        .map((m) => ({ ...m, score: candidateTieBreakScore(then, m.action, s.matchCtx) }))
        .sort((a, b) => hand.compare(a.action, b.action) || b.score - a.score || a.index - b.index)
      if (!matches.length) continue
      row.indices = matches.map((m) => m.index)
      row.option = option
      for (const m of matches) scores[m.index] ??= metrics(m.action, s.matchCtx)
      break
    }
    if (row.indices.length || rows.length) rows.push(row)
  }
  const upstream = rows.shift() ?? null
  assert.equal(!upstream, s.treeFallback)
  if (upstream) assert.equal(upstream.indices[0], s.treeChoiceIndex)
  return {
    raw: raw.length,
    valid: raw.filter((a) => a.validity === ActionValidity.VALID).length,
    allowed: pool.length,
    chosen: s.treeChoiceIndex,
    active,
    phases,
    upstream,
    downstream: rows,
    scores,
  }
}
function observe(io: PlanPlayerIO, data: GameData) {
  const skills = buildSkillTypeIndex(data)
  const hooks = io as unknown as Hooks
  const step = hooks.runIntentStep.bind(io)
  const spend = hooks.runSpendPlanner.bind(io)
  const rpc = io.rpc.bind(io)
  const points: Point[] = []
  let live: Live | undefined
  let raw: RpcAction[] | undefined
  hooks.runIntentStep = (layers, contexts, opts) => {
    const bundle = step(layers, contexts, opts)
    if (raw) live = { layers, contexts, bundle }
    return bundle
  }
  hooks.runSpendPlanner = (args) => {
    if (raw) {
      assert(live)
      points.push(inspectPoint(live, args, raw, skills))
    }
    return spend(args)
  }
  io.rpc = async (request) => {
    if (request.request?.$case !== "action") return rpc(request)
    raw = request.request.value.action
    live = undefined
    const before = points.length
    const n = io.getTraceFile().entries.length
    const response = await rpc(request)
    const entries = io.getTraceFile().entries.slice(n)
    const point = points.at(-1)
    assert(
      point &&
        points.length === before + 1 &&
        entries.length === 1 &&
        entries[0].method === "action" &&
        response.response?.$case === "action",
    )
    point.chosen = response.response.value.chosenActionIndex
    assert.equal(raw[point.chosen].validity, ActionValidity.VALID)
    const r = entries[0].matchedRule
    if (point.upstream) {
      assert(r && !entries[0].fallbackUsed)
      assert.equal(point.upstream.indices[0], point.chosen)
      assert.equal(
        [
          r.layerLabel ?? "general",
          r.scope === "script" ? "script" : r.intentId !== undefined ? "intent" : r.scope,
          r.intentId ?? (r.scope === "phase" ? entries[0].phaseId : undefined),
          r.priority,
        ]
          .filter((x) => x !== undefined)
          .join(":"),
        point.upstream.key,
      )
    } else assert(entries[0].fallbackUsed)
    raw = undefined
    return response
  }
  return points
}

type Ref = { key: string; path: string; plan: Plan }
type Tree = Ref & { deck: string; variant: string; refs: Ref[]; portfolio?: ResolvedPortfolio; manifest?: string }
type Group = { evaluation: { refs: { id: string; planFile: string }[]; seedPools: string[] } }
type Design = {
  parents: Record<string, { deckGroup: string; portfolio: string; planId: string }>
  deckGroups: Record<string, Group>
}
type Evaluation = {
  children: { id: string; deckGroup: string; planId: string; manifestPath: string; gate?: { decision: string } }[]
}
async function definitions(data: GameData) {
  const design = await json<Design>(`${b2}/experiment-design.json`)
  const audits = [
    ...Object.values(design.deckGroups).flatMap((g) => g.evaluation.seedPools),
    "output/v3-formal-multigen-crn32-20261206-153626/seed-pools.json",
  ]
  for (const path of audits) {
    const config = assertSeedPoolsV1(await json(path))
    assert(config.pools.some((p) => p.role === "heldout"))
    // Only the collision validator sees the reservation manifest. No heldout consumer is opened.
    assert(seedPoolReservationErrors(config, [{ label: "P5", seeds }]).length === 0, `seed collision: ${path}`)
  }
  const p5 = await loadDefinitions(data)
  const trees: Tree[] = p5.plans.map((p) => ({
    key: p.key,
    path: p.path,
    plan: p.variantA,
    variant: "P5 A",
    deck: p.deckClass === "雷狼" ? "leilang" : "leihe",
    refs: p5.opponents,
  }))
  async function add(key: string, deck: string, path: string, id: string, variant: string) {
    const { portfolio } = await loadPortfolioWithValidation(resolve(path))
    assert.equal(portfolio.general.planId, id)
    const refs: Ref[] = []
    for (const ref of design.deckGroups[deck].evaluation.refs.slice(0, 3))
      refs.push({ key: ref.id, path: ref.planFile, plan: await json<Plan>(ref.planFile) })
    trees.push({
      key,
      deck,
      plan: portfolio.general,
      path: rel(resolve(dirname(path), portfolio.manifest.generalPlan)),
      manifest: path,
      portfolio,
      variant,
      refs,
    })
  }
  for (const [key, p] of Object.entries(design.parents))
    await add(key, p.deckGroup, p.portfolio, p.planId, "B2 parent")
  for (const [dir, key] of [
    [b2, "leihe-p1.then-fallbacks.rep3"],
    [b2, "leilang-p3.then-fallbacks.rep1"],
    [telemetry, "leilang-p3.pull-enforced.rep1"],
  ]) {
    const child = (await json<Evaluation>(`${dir}/analysis/evaluation.json`)).children.find((c) => c.id === key)
    assert(child?.gate?.decision === "adopt")
    await add(key, child.deckGroup, rel(child.manifestPath), child.planId, "B2 adopt")
  }
  assert(trees.length === 12 && trees.every((t) => t.refs.length === 3))
  return { trees, audits }
}
function describe(t: Tree) {
  const layers = [
    { label: "general", path: t.path, plan: t.plan },
    ...(t.portfolio?.singles ?? []).map((s) => ({
      label: s.label,
      path: rel(resolve(dirname(t.manifest!), s.planRef)),
      plan: s.plan as Plan,
    })),
  ].map(({ label, path, plan }) => {
    const rules = [
      ...plan.rules,
      ...(plan.phases ?? []).flatMap((p) => p.rules ?? []),
      ...(plan.version === "GamePlanV2"
        ? [...(plan.reflexRules ?? []), ...(plan.intents ?? []).flatMap((i) => i.rules ?? [])]
        : []),
    ]
    return {
      label,
      path,
      planId: plan.planId,
      rules: rules.length,
      thenFallbacks: rules.filter((r) => r.thenFallbacks?.length).length,
    }
  })
  return {
    key: t.key,
    deck: t.deck,
    variant: t.variant,
    manifest: t.manifest,
    planId: t.plan.planId,
    mode: layers.length > 1 ? "General+Single" : "General-only",
    rules: layers.reduce((n, l) => n + l.rules, 0),
    layers,
    refs: t.refs.map((r) => ({ key: r.key, path: r.path, planId: r.plan.planId })),
  }
}
type Task = { tree: Tree; ref: Ref; seed: number; side: 0 | 1 }
async function game({ tree, ref, seed, side }: Task, data: GameData) {
  const single = tree.portfolio ? routeSingle(tree.portfolio, ref.plan.context.deckCode) : null
  const derivation = deriveGameSeeds(seed)
  const pair = <T>(a: T, b: T): [T, T] => (side === 0 ? [a, b] : [b, a])
  const deckCodes = pair(tree.plan.context.deckCode, ref.plan.context.deckCode)
  const decks = deckCodes.map((c) => DEFAULT_ASSETS_MANAGER.decode(c)) as [DeckConfig, DeckConfig]
  function player(plan: Plan, who: 0 | 1, opponentPolicy: string, route?: ResolvedSingle | null) {
    return new PlanPlayerIO({
      side: who,
      plan,
      single: route ?? undefined,
      layered: who === side,
      evolutionV3: who === side,
      gameData: data,
      opponentDeckCards: cardCounts(decks[1 - who]),
      turnSolver: TURN_SOLVER_DISABLED,
      trace: {
        planId: plan.planId,
        parentPlanId: plan.parentPlanId,
        side: who,
        opponentPolicy,
        seed,
        deriveVersion: derivation.deriveVersion,
        derivedSeeds: derivation,
        deckCodes,
        gameVersion: version,
      },
    })
  }
  const io = player(tree.plan, side, ref.key, single)
  const points = observe(io, data)
  const errors: string[] = []
  const result = await new SandboxRunner().runOne(
    decks,
    data,
    pair(io, player(ref.plan, side === 0 ? 1 : 0, tree.key)),
    {
      seed,
      seedDerivation: derivation,
      replayVersion: version,
      versionBehavior: version,
      onIoError: (e) => errors.push(String(e.message)),
    },
  )
  assert.deepEqual(errors, [])
  assert(points.length && points.length === io.getTraceFile().entries.filter((e) => e.method === "action").length)
  return {
    tree: tree.key,
    ref: ref.key,
    seed,
    side,
    single: single?.label ?? null,
    points,
    winner: result.winner,
    rounds: result.rounds,
    elapsedMs: result.elapsedMs,
  }
}
type Game = Awaited<ReturnType<typeof game>>

type Counts = Record<string, number>
function bump(c: Counts, k: string) {
  c[k] = (c[k] ?? 0) + 1
}
const rate = (n: number, d: number) => (d ? n / d : null)
const pct = (x: number | null) => (x === null ? "—" : `${(100 * x).toFixed(2)}%`)
const top = (c: Counts) =>
  Object.entries(c)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, 10)
function empty() {
  return {
    points: 0,
    competition: 0,
    tradePoints: 0,
    firstDifferent: 0,
    firstTrade: 0,
    nonEndFirstTrade: 0,
    productiveTrade: 0,
    sameFirst: 0,
    missPoints: 0,
    rules: { competition: 0, redundant: 0, thenMiss: 0, mixedSameFirst: 0 },
    pairs: 0,
    pareto: { trade: 0, up: 0, down: 0, equal: 0 },
    matrix: {} as Counts,
    rulePairs: {} as Counts,
  }
}
function record(c: ReturnType<typeof empty>, tree: string, p: Point, rows: Entry[]) {
  c.points++
  const seen = new Set<number>()
  let trade = false,
    first = false,
    firstTrade = false,
    nonEnd = false,
    productive = false,
    sameFirst = false,
    miss = false
  for (const r of rows) {
    const kind = classify(p.chosen, r.indices)
    c.rules[kind]++
    if (kind === "thenMiss") {
      miss = true
      continue
    }
    if (r.indices[0] === p.chosen) {
      sameFirst = true
      if (kind === "competition") c.rules.mixedSameFirst++
    } else first = true
    if (kind !== "competition") continue
    bump(c.rulePairs, `${tree} / ${p.upstream!.key} → ${r.key}`)
    for (const i of r.indices) {
      if (i === p.chosen) continue
      const a = p.scores[p.chosen],
        b = p.scores[i]
      const comparison = pareto(a, b)
      if (comparison === "trade") {
        trade = true
        if (r.indices[0] === i) {
          firstTrade = true
          if (a.kind !== "declareEnd" && b.kind !== "declareEnd") nonEnd = true
          if (a.effectiveDamage > 0 && b.effectiveDamage > 0) productive = true
        }
      }
      if (seen.has(i)) continue
      seen.add(i)
      c.pairs++
      c.pareto[comparison]++
      bump(c.matrix, `${a.kind} → ${b.kind}`)
    }
  }
  if (seen.size) c.competition++
  if (trade) c.tradePoints++
  if (first) c.firstDifferent++
  if (firstTrade) c.firstTrade++
  if (nonEnd) c.nonEndFirstTrade++
  if (productive) c.productiveTrade++
  if (sameFirst) c.sameFirst++
  if (miss) c.missPoints++
}
function finish(c: ReturnType<typeof empty>) {
  const { rulePairs, ...stats } = c
  const { trade, up, down, equal } = c.pareto
  assert.equal(c.pairs, trade + up + down + equal)
  assert(
    c.nonEndFirstTrade <= c.firstTrade &&
      c.firstTrade <= c.tradePoints &&
      c.tradePoints <= c.competition &&
      c.competition <= c.points,
  )
  return {
    ...stats,
    competitionRate: rate(c.competition, c.points),
    tradePointShare: rate(c.tradePoints, c.competition),
    firstRate: rate(c.firstDifferent, c.points),
    pairShares: { trade: rate(trade, c.pairs), dominated: rate(up + down, c.pairs), equal: rate(equal, c.pairs) },
    topRules: top(rulePairs),
  }
}
export function summarize(games: Game[]) {
  const groups = {
    same: empty(),
    cross: empty(),
    regular: empty(),
    intent: empty(),
    phase: empty(),
    global: empty(),
    tier0: empty(),
    reflexInternal: empty(),
    script: empty(),
  }
  let actions = 0,
    fallback = 0,
    singleGames = 0,
    raw = 0,
    valid = 0,
    allowed = 0,
    withValues = 0
  for (const game of games) {
    if (game.single) singleGames++
    for (const p of game.points) {
      actions++
      raw += p.raw
      valid += p.valid
      allowed += p.allowed
      const u = p.upstream
      if (!u) {
        fallback++
        continue
      }
      if (p.scores[p.chosen].values !== null) withValues++
      const rows = (name: ReturnType<typeof bucket>) => p.downstream.filter((r) => bucket(u, r) === name)
      const add = (name: keyof typeof groups, rs: Entry[]) => record(groups[name], game.tree, p, rs)
      if (u.table === "reflex") {
        add("tier0", rows("tier0"))
        add("reflexInternal", rows("reflexInternal"))
      } else if (u.table === "script") add("script", rows("script"))
      else {
        const same = rows("same"),
          cross = rows("cross")
        add("same", same)
        add(u.table, same)
        add("cross", cross)
        add("regular", [...same, ...cross])
      }
    }
  }
  assert.equal(actions, fallback + groups.regular.points + groups.script.points + groups.tier0.points)
  return {
    games: games.length,
    singleGames,
    actions,
    fallback,
    raw,
    valid,
    allowed,
    withValues,
    ...(Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, finish(v)])) as Record<
      keyof typeof groups,
      ReturnType<typeof finish>
    >),
  }
}
type Stats = ReturnType<typeof summarize>
type Meta = {
  games: number
  smoke: boolean
  elapsedMs: number
  resumed: number
  trees: ReturnType<typeof describe>[]
  seeds: number[]
}
function report(meta: Meta, total: Stats, byTree: Record<string, Stats>, byDeck: Record<string, Stats>) {
  const s = total.same
  const lines = [
    "# 方向二：实机跨规则竞争与公开指标权衡",
    "",
    `${meta.smoke ? "小样本，仅检查采集与汇总" : "全量"}：${meta.games} 局，${
      total.actions
    } 个被测侧行动点；常规规则执行 ${s.points}，Tier 0 执行 ${total.tier0.points}，脚本执行 ${
      total.script.points
    }，兜底 ${total.fallback}。实际使用 Single ${total.singleGames} 局。`,
    `同表竞争 ${s.competition}/${s.points}（${pct(s.competitionRate)}）；其中至少一对真权衡 ${s.tradePoints}/${
      s.competition
    }（${pct(s.tradePointShare)}）。下游首选不同 ${s.firstDifferent}/${s.points}（${pct(s.firstRate)}）。`,
    `采集用时 ${(meta.elapsedMs / 1000).toFixed(1)} 秒。本次汇总复用 ${meta.resumed} 局。`,
    "",
    "## 采集与分母",
    "",
    `v4.0.0，P5 原始种子 ${meta.seeds[0]}–${meta.seeds.at(-1)}，${
      meta.smoke ? "每树首个对手、座次 0" : "每树 3 个参照 × 16 种子 × 双座次"
    }。启动前对 summary.json 的 audits 所列四份 E/V/H 配置调用官方预留碰撞检查，原始及派生值零冲突；未调用 H 消费接口。未调用模型或网络。`,
    `RPC 共 ${total.raw} 个候选，VALID ${total.valid}，生产预算与手牌限制后 ${total.allowed}。在 runIntentStep 取得实时逐层上下文、旗标、阶段与脚本游标，在 runSpendPlanner 前读取过滤后的候选和匹配上下文。关闭战术求解，复用 V3 combinedChain，逐点核对首条规则、排序首选、trace 和 RPC 返回下标。`,
    "同表要求同一 General 或 Single 所有者、同一活跃规则表。跨表含不同所有者。常规合并按点取并集。Tier 0 仅以 reflex 执行点为分母，和脚本均不计入常规。未执行规则的兜底点不计。",
    "只看执行规则之后 when 成立的规则。按 then、thenFallbacks 顺序仅取首个有匹配的选项。按规则分为存在不同 RPC 下标、仅同一下标、无可执行匹配。首选相同但还有其他匹配归第一类，另列数量。按点统计各类是否存在，可能重叠。",
    "",
    "## 决策点与规则对",
    "",
    "|范围|分母|竞争点|竞争率|权衡点/竞争点|不同首选点|相同首选点|不可执行点|规则对：竞争 / 仅相同 / 不可执行|竞争中首选相同的规则对|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ]
  function row(label: string, c: ReturnType<typeof finish>) {
    lines.push(
      `|${label}|${c.points}|${c.competition}|${pct(c.competitionRate)}|${c.tradePoints} / ${pct(
        c.tradePointShare,
      )}|${c.firstDifferent}|${c.sameFirst}|${c.missPoints}|${c.rules.competition} / ${c.rules.redundant} / ${
        c.rules.thenMiss
      }|${c.rules.mixedSameFirst}|`,
    )
  }
  for (const key of [
    "same",
    "intent",
    "phase",
    "global",
    "cross",
    "regular",
    "tier0",
    "reflexInternal",
    "script",
  ] as const)
    row(key, total[key])
  for (const [name, g] of Object.entries({ ...byDeck, ...byTree })) row(`${name} 同表`, g.same)
  lines.push(
    "",
    "## 候选对的 Pareto 比较",
    "",
    `每点每范围按不同下游 RPC 下标去重。对敌预览总伤害、按剩余生命截断的 effectiveDamage（击倒奖励 0）、预览标明击倒的不同敌人数及声明 values 越大越好；纯骰与能量需求分别越小越好，排除传奇费用。${total.withValues} 个规则执行点有价值表，未声明时两边均不计。类别不排序。至少一项更好且没有更差为支配；各有优项为权衡；全部相同为等价，不代表实际收益相同。`,
    "",
    "|范围|候选对|权衡|上游支配|下游支配|支配合计|等价|",
    "|---|---:|---:|---:|---:|---:|---:|",
  )
  for (const key of ["same", "cross", "regular", "tier0", "reflexInternal", "script"] as const) {
    const c = total[key]
    lines.push(
      `|${key}|${c.pairs}|${c.pareto.trade} / ${pct(c.pairShares.trade)}|${c.pareto.up}|${c.pareto.down}|${pct(
        c.pairShares.dominated,
      )}|${c.pareto.equal} / ${pct(c.pairShares.equal)}|`,
    )
  }
  const kinds = ["useSkill", "playCard", "switchActive", "elementalTuning", "declareEnd"]
  for (const name of ["same", "cross", "tier0"] as const) {
    const c = total[name]
    lines.push(
      "",
      `### ${name}：行是上游，列是下游`,
      "",
      `|动作|${kinds.join("|")}|`,
      "|---|---:|---:|---:|---:|---:|",
    )
    for (const a of kinds) lines.push(`|${a}|${kinds.map((b) => c.matrix[`${a} → ${b}`] ?? 0).join("|")}|`)
    lines.push("", "竞争规则对前十，按出现的决策点数排序：", "", ...c.topRules.map(([k, n]) => `- ${k}：${n}`))
  }
  lines.push(
    "",
    "## 冻结样本",
    "",
    "路径相对 packages/gi-agent。P5 A 由 loadDefinitions 将全局紧急规则前移至 reflex，列出源文件及实际变体 ID。B2 雷合选 train-water、train-geo、pub-a，兼顾两条 Single 和 General；其余按 P5 或雷狼设计取三参照。所给 telemetry 日期 20261223 在本机不存在，使用 20261222 的 evaluation.json，三棵子代均核对 gate.decision=adopt。规则数含 reflex、不含脚本步。",
    "",
  )
  for (const t of meta.trees) {
    lines.push(
      `- ${t.key}，${t.deck === "leilang" ? "雷狼" : "雷合"}，${t.variant}，${t.mode}，${t.rules} 条；${
        t.manifest ?? "独立计划"
      }。`,
    )
    for (const l of t.layers)
      lines.push(`  - ${l.label} / ${l.planId} / ${l.rules} 条，含备选链 ${l.thenFallbacks} 条：\`${l.path}\``)
  }
  lines.push(
    "",
    "## 是否启动同表显式分组排序实验",
    "",
    `若进一步要求两个首选都能造成正有效伤害，同表权衡仍有 ${s.productiveTrade} 点（占常规执行 ${pct(
      rate(s.productiveTrade, s.points),
    )}）。伤害与费用不能衡量换人、蓄势或支援的后续价值。`,
    `限定下游实际首选仍有 ${s.firstTrade} 个同表权衡点；再排除任一方宣告结束，剩 ${s.nonEndFirstTrade}/${
      s.points
    }（${pct(rate(s.nonEndFirstTrade, s.points))}）。这些点来自 ${
      Object.values(byTree).filter((g) => g.same.nonEndFirstTrade).length
    } 棵树。此处测量可改变选择的机会，不能推断胜率增益，也不能把同种子的多局视为独立样本。`,
    meta.smoke
      ? "小样本不作启动决策。"
      : s.nonEndFirstTrade >= 100 && Object.values(byDeck).every((g) => g.same.nonEndFirstTrade >= 20)
        ? "建议启动小规模同表显式分组排序原型。排除结束动作后，两卡组各仍有至少 20 个首选权衡点，合计至少 100 个，足以抽样复核。优先对高频规则对做配对对照，保留手牌硬约束和稳定平票，不调整 Tier 0。"
        : "建议暂缓启动通用同表排序原型。以两卡组各至少 20 个、合计至少 100 个非结束首选权衡点作为人工复核的探索性标准，本样本未满足。应先复查高频规则对，不以跨表或 Tier 0 的竞争替代同表证据。",
  )
  return lines.join("\n") + "\n"
}

async function main() {
  const start = Date.now()
  const { values } = parseArgs({
    options: {
      smoke: { type: "boolean" },
      resume: { type: "boolean" },
      concurrency: { type: "string", default: "4" },
    },
  })
  const concurrency = Number(values.concurrency)
  assert(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4)
  const dir = values.smoke ? join(root, "smoke") : root
  const data = getData(version)
  const { trees, audits } = await definitions(data)
  const tasks: Task[] = []
  for (const tree of trees)
    for (const ref of tree.refs)
      for (const seed of seeds)
        for (const side of [0, 1] as const) {
          if (!values.smoke || (seed === seeds[0] && ref === tree.refs[0] && side === 0))
            tasks.push({ tree, ref, seed, side })
        }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([version, trees, seeds, "live/1"]))
    .digest("hex")
  await mkdir(join(dir, "games"), { recursive: true })
  const games: Game[] = []
  let cursor = 0
  let resumed = 0
  async function worker() {
    while (cursor < tasks.length) {
      const task = tasks[cursor++]
      const { tree, ref, seed, side } = task
      const path = join(dir, "games", `${tree.key}_${ref.key}_${seed}_${side}.json`)
      if (values.resume) {
        try {
          const cached = await json<Game & { fingerprint: string }>(path)
          assert(
            cached.fingerprint === fingerprint &&
              cached.tree === tree.key &&
              cached.ref === ref.key &&
              cached.seed === seed &&
              cached.side === side &&
              cached.points.length,
          )
          games.push(cached)
          resumed++
          continue
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
        }
      }
      const row = await game(task, data)
      await save(path, JSON.stringify({ ...row, fingerprint }))
      games.push(row)
      if (games.length % 96 === 0) console.log(games.length, Date.now() - start)
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  assert.equal(games.length, tasks.length)
  const meta = {
    fingerprint,
    smoke: !!values.smoke,
    concurrency,
    resumed,
    seeds: values.smoke ? seeds.slice(0, 1) : seeds,
    audits,
    trees: trees.map(describe),
    games: games.length,
    elapsedMs: Date.now() - start,
  }
  const total = summarize(games)
  const byTree = Object.fromEntries(trees.map((t) => [t.key, summarize(games.filter((g) => g.tree === t.key))]))
  const byDeck = Object.fromEntries(
    ["leilang", "leihe"].map((deck) => [
      deck,
      summarize(games.filter((g) => trees.some((t) => t.key === g.tree && t.deck === deck))),
    ]),
  )
  const byRoute = {
    general: summarize(games.filter((g) => !g.single)),
    single: summarize(games.filter((g) => g.single)),
  }
  const aggregationMs = Date.now() - start
  if (resumed === tasks.length) {
    try {
      const prior = await json<Meta & { fingerprint: string }>(join(dir, "summary.json"))
      if (prior.fingerprint === fingerprint && prior.games === tasks.length) meta.elapsedMs = prior.elapsedMs
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
      const times = await Promise.all(
        tasks.map(({ tree, ref, seed, side }) =>
          stat(join(dir, "games", `${tree.key}_${ref.key}_${seed}_${side}.json`)).then((s) => s.mtimeMs),
        ),
      )
      meta.elapsedMs = Math.round(Math.max(...times) - Math.min(...times))
    }
  }
  console.log(meta.games, meta.elapsedMs, total.same)
  await save(
    join(dir, "summary.json"),
    JSON.stringify(
      {
        ...meta,
        invocationMs: aggregationMs,
        seedCheck: { rawAndDerivedCollisions: 0, heldoutConsumed: false },
        total,
        byDeck,
        byTree,
        byRoute,
      },
      null,
      2,
    ),
  )
  await save(join(dir, "REPORT.md"), report(meta, total, byTree, byDeck))
}
if (import.meta.main) await main()
