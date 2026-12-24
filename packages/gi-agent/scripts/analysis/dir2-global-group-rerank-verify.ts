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
import { readFile, mkdir, writeFile, rename } from "node:fs/promises"
import { join, relative, resolve, dirname } from "node:path"
import { createHash } from "node:crypto"
import { parseArgs } from "node:util"
import { deriveGameSeeds, type DeckConfig, type GameData } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity } from "@gi-tcg/typings"
import { SandboxRunner } from "../../src/sandbox/runner.js"
import { PlanPlayerIO } from "../../src/runtime/plan-oneshot/plan-player-io.js"
import { fork } from "node:child_process"
import { pathToFileURL } from "node:url"
import type { ChainScopedRule } from "../../src/runtime/plan-oneshot/rule-chain.js"
import { evaluateWhenAll, type PlanFieldContext } from "../../src/runtime/plan-oneshot/fields.js"
import {
  candidateMatchesSpec,
  candidateTieBreakScore,
  buildSkillTypeIndex,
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
const root = "output/dir2-global-group-rerank-20261224"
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
async function game({ tree, ref, seed, side }: Task, data: GameData, arm: Arm, Copy: typeof PlanPlayerIO) {
  const single = tree.portfolio ? routeSingle(tree.portfolio, ref.plan.context.deckCode) : null
  const derivation = deriveGameSeeds(seed)
  const pair = <T>(a: T, b: T): [T, T] => (side === 0 ? [a, b] : [b, a])
  const deckCodes = pair(tree.plan.context.deckCode, ref.plan.context.deckCode)
  const decks = deckCodes.map((c) => DEFAULT_ASSETS_MANAGER.decode(c)) as [DeckConfig, DeckConfig]
  function player(plan: Plan, who: 0 | 1, opponentPolicy: string, route?: ResolvedSingle | null) {
    const Player = who === side && arm !== "default" ? Copy : PlanPlayerIO
    return new Player({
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
  const stats = observe(io, arm)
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
  assert(stats.actions > 0 && stats.actions === io.getTraceFile().entries.filter(e => e.method === "action").length)
  return { winner: result.winner, rounds: result.rounds, ...stats }
}

const arms = ["default", "same-class-lex", "cross-class-lex", "same-class-damage-skill"] as const
type Arm = typeof arms[number]
type Item = { rule: ChainScopedRule; layerIndex: number; ctx: PlanFieldContext }
type Candidate = { index: number; action: RpcAction }
type Score = { kind: string; kills: number; damage: number; dice: number; energy: number }
export function rank<T extends Score>(arm: Arm, first: T, rest: T[]) {
  if (arm === "default" || first.kind === "declareEnd" ||
    (arm === arms[3] && first.kind !== "useSkill")) return first
  return [first, ...rest].filter(x => x.kind !== "declareEnd" && (arm === arms[2] || x.kind === first.kind))
    .sort((a, b) => b.kills - a.kills || b.damage - a.damage || a.dice - b.dice ||
      (arm === arms[3] ? 0 : a.energy - b.energy))[0]
}
function counters() {
  return { actions: 0, global: 0, triggers: 0, changed: 0, ms: 0, flows: {} as Record<string, number> }
}
type Stats = ReturnType<typeof counters>
function globalRule(r: { scope: string; intentId?: string }) {
  return r.scope === "global" && r.intentId === undefined
}
function choose(arm: Arm, stats: Stats, ordered: Item[], current: Item, best: Candidate,
  pool: Candidate[], ctx: ActionMatchContext, skills: ReturnType<typeof buildSkillTypeIndex>,
  hand: ReturnType<typeof resolveHandPolicy> | null) {
  const from = best.action.action?.$case
  if (!globalRule(current.rule) || !from || from === "declareEnd" || (arm === arms[3] && from !== "useSkill")) return
  const seen = new Set<number>()
  function score(item: Item, { index, action }: Candidate, option: number) {
    assert(ctx.opponentHp && action.action && action.validity === ActionValidity.VALID)
    seen.add(index)
    const kills = new Set(damagePreviewsOf(action).filter(d => d.causeDefeated && ctx.opponentCharacterIds.has(d.targetId)).map(d => d.targetId)).size
    return { item, index, option, kind: action.action.$case, kills,
      damage: effectiveDamage(action, ctx.opponentHp, ctx, 0).value, ...cost(action.requiredCost) }
  }
  const first = score(current, best, -1)
  const others: typeof first[] = []
  for (const item of ordered.slice(ordered.indexOf(current))) {
    const { rule } = item
    if (item.layerIndex !== current.layerIndex || !globalRule(rule)) continue
    if (item !== current && !evaluateWhenAll(rule.when, { ...item.ctx, candPredicateReads: undefined })) continue
    for (const [option, { then }] of [rule, ...(rule.thenFallbacks ?? [])].entries()) {
      const matches = pool.filter(m => candidateMatchesSpec(then, m.action, ctx, skills))
      if (!matches.length) continue
      if (then.action_case === "declareEnd" || (arm !== arms[2] && then.action_case !== from)) break
      matches.sort((a, b) => (hand?.compare(a.action, b.action) ?? 0) ||
        candidateTieBreakScore(then, b.action, ctx) - candidateTieBreakScore(then, a.action, ctx) || a.index - b.index)
      for (const m of matches) if (!seen.has(m.index)) others.push(score(item, m, option))
      break
    }
  }
  if (!others.length) return
  stats.triggers++
  const selected = rank(arm, first, others)
  if (selected === first) return
  stats.changed++
  const key = `${from} → ${selected.kind}`
  stats.flows[key] = (stats.flows[key] ?? 0) + 1
  return selected
}

// Insert the winning item immediately after the current cursor and let production
// rematch it once. Neither flags nor consumption have been committed at this point.
export async function prepare(dir: string) {
  await mkdir(dir, { recursive: true })
  const base = "src/runtime/plan-oneshot"
  let source = (await readFile(`${base}/plan-player-io.ts`, "utf8"))
    .replace(/from "(\.[^"]+)"/g, (_, spec) => `from "${relative(dir, resolve(base, spec)).replaceAll("\\", "/")}"`)
  function inject(anchor: string, replacement: string) {
    assert.equal(source.split(anchor).length, 2, anchor)
    source = source.replace(anchor, replacement)
  }
  inject("for (const orderedItem of ordered) {", `let forced: number | undefined
      for (const orderedItem of ordered) {`)
  inject("const best = matches", "let best = matches")
  inject("const spend = this.runSpendPlanner({", `if (forced !== undefined) {
          const exact = matches.find(m => m.index === forced)
          if (!exact) throw new Error("reranked candidate disappeared")
          best = exact
        } else {
          const pick = this.groupPick(ordered, orderedItem, best, validActions, matchCtx, this.skillTypeIndex, hand)
          if (pick) {
            forced = pick.index
            ordered.splice(ordered.indexOf(orderedItem) + 1, 0, pick.item)
            continue
          }
        }
        const spend = this.runSpendPlanner({`)
  inject("export class PlanPlayerIO implements PlayerIO {", `export class PlanPlayerIO implements PlayerIO {
  groupPick: (...args: unknown[]) => { index: number, item: {rule: ScopedRule, ctx: PlanFieldContext, layerIndex: number} } | undefined = () => undefined`)
  const path = join(dir, "player-copy.ts")
  await save(path, source)
  return path
}
export function observe(io: PlanPlayerIO, arm: Arm) {
  const stats = counters()
  let pick: ReturnType<typeof choose>
  let failure: unknown
  const select = choose.bind(null, arm, stats)
  const groupPick = (...args: Parameters<typeof select>) => {
    try { return pick = select(...args) }
    catch (e) {
      failure = e
      throw e
    }
  }
  if (arm !== "default") Object.assign(io, { groupPick })
  const rpc = io.rpc.bind(io)
  io.rpc = async request => {
    if (request.request?.$case !== "action") return rpc(request)
    pick = undefined
    const t = performance.now()
    const result = await rpc(request)
    stats.ms += performance.now() - t
    if (failure) throw failure
    const entry = io.getTraceFile().entries.at(-1)
    assert(entry?.method === "action" && result.response?.$case === "action" && !entry.fallbackUsed)
    stats.actions++
    const r = entry.matchedRule
    assert(r)
    if (globalRule(r)) stats.global++
    verify(pick, result.response.value.chosenActionIndex)
    function verify(selected: ReturnType<typeof choose>, index: number) {
      if (!selected) return
      const rule = selected.item.rule
      assert.equal(index, selected.index)
      assert(r && globalRule(r) && r.priority === rule.priority && r.reason === rule.reason)
      assert.equal(entry?.thenChain?.optionIndex ?? 0, selected.option)
      const opt = selected.option ? rule.thenFallbacks![selected.option - 1] : rule
      assert.deepEqual(entry?.flagsSet ?? [], [...(opt.sets ?? []).map(x => `game:${x}`), ...(opt.setsTurn ?? []).map(x => `turn:${x}`)])
    }
    return result
  }
  return stats
}

type Row = { fingerprint: string; tree: string; ref: string; seed: number; side: number; single: string | null
  results: Record<Arm, Awaited<ReturnType<typeof game>>> }
type Pair = { seed: number; base: boolean; test: boolean }
export function mcnemar(a: number, b: number) {
  const n = a + b
  let term = 0
  let sum = 0
  for (let k = 0; k <= Math.min(a, b); k++) {
    if (k) term += Math.log((n - k + 1) / k)
    sum += Math.exp(term - n * Math.LN2)
  }
  return Math.min(1, 2 * sum)
}
export function paired(rows: Pair[]) {
  const groups = new Map<number, { n: number; diff: number }>()
  let lw = 0, wl = 0, wins = 0
  for (const { seed, base, test } of rows) {
    if (base) wins++
    if (base && !test) wl++
    if (!base && test) lw++
    const g = groups.get(seed) ?? { n: 0, diff: 0 }
    g.n++
    g.diff += Number(test) - Number(base)
    groups.set(seed, g)
  }
  const clusters = [...groups.entries()].sort(([a], [b]) => a - b).map(([, g]) => g)
  let state = 20261224
  const draws = Array.from({ length: 10000 }, () => {
    let diff = 0, n = 0
    for (let i = 0; i < clusters.length; i++) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      const g = clusters[Math.floor((state >>> 0) / 2 ** 32 * clusters.length)]
      n += g.n
      diff += g.diff
    }
    return diff / n
  }).sort((a, b) => a - b)
  const n = rows.length
  return { n, clusters: clusters.length, baseWR: wins / n, wr: (wins + lw - wl) / n, delta: (lw - wl) / n,
    ci: [draws[249], draws[9749]], lw, wl, p: mcnemar(lw, wl) }
}
function aggregate(rows: Row[]) {
  const comparisons = arms.slice(1).map(arm => {
    const outcomes = { WW: 0, WL: 0, WD: 0, LW: 0, LL: 0, LD: 0, DW: 0, DL: 0, DD: 0 }
    for (const r of rows) {
      const outcome = (a: Arm) => r.results[a].winner === null ? "D" : r.results[a].winner === r.side ? "W" : "L"
      const key = `${outcome("default")}${outcome(arm)}` as const
      outcomes[key]++
    }
    return { arm, outcomes, ...paired(rows.map(r => ({ seed: r.seed,
      base: r.results.default.winner === r.side, test: r.results[arm].winner === r.side }))) }
  })
  const diagnostics = arms.map(arm => {
    const c = counters()
    let draws = 0
    for (const row of rows) {
      const result = row.results[arm]
      if (result.winner === null) draws++
      for (const k of ["actions", "global", "triggers", "changed", "ms"] as const) c[k] += result[k]
      for (const [k, v] of Object.entries(result.flows)) c.flows[k] = (c.flows[k] ?? 0) + v
    }
    return { arm, ...c, draws, triggerAll: c.triggers / c.actions, triggerGlobal: c.triggers / c.global,
      changeAll: c.changed / c.actions, changeGlobal: c.changed / c.global, changeTriggered: c.changed / (c.triggers || 1),
      meanMs: c.ms / c.actions }
  })
  return { comparisons, diagnostics: diagnostics.map(d => ({ ...d, deltaMs: d.meanMs - diagnostics[0].meanMs })) }
}
const pct = (x: number) => (100 * x).toFixed(2)
function report(groups: Record<string, ReturnType<typeof aggregate>>, smoke: boolean) {
  const total = groups.total
  const lines = ["# 全局规则重排配对实验", "", `${smoke ? "小样本检查" : "全量"}：${total.comparisons[0].n} 个身份，每个身份四局。按实际对手路由区分层级，另列树配置。平局按未胜计算。`,
    "按原始种子整簇有放回抽样 10,000 次，区间为胜率差的 2.5% 和 97.5% 分位数。精确双侧 McNemar 检验按身份计算，未校正簇相关或多重比较，判断以总体簇区间为主。",
    "L 表示负，D 表示平，W 表示胜。检验使用未胜与胜的二分结果。雷狼为 leilang，雷合为 leihe。",
    "", "|分组|实验臂|身份|默认胜率 %|实验胜率 %|ΔWR 百分点|95% CI 百分点|L→W|W→L|D→W|W→D|p|", "|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|"]
  for (const [key, group] of Object.entries(groups)) for (const x of group.comparisons)
    lines.push(`|${key}|${x.arm}|${x.n}|${pct(x.baseWR)}|${pct(x.wr)}|${pct(x.delta)}|${x.ci.map(pct).join(" 至 ")}|${x.outcomes.LW}|${x.outcomes.WL}|${x.outcomes.DW}|${x.outcomes.WD}|${x.p.toPrecision(5)}|`)
  lines.push("", "## 行为与耗时", "", "每条规则只取首个可执行选项的全部候选。同层全局表内至少两个不同的非结束 RPC 下标符合该臂限制才算触发。平票保留规则顺序，再按原手牌策略、规则内评分和下标排序。改选与当步原选择比较，不与另一局逐步对齐。耗时为本方行动 RPC 墙钟均值，含系统调度。")
  for (const d of total.diagnostics) lines.push("", `- ${d.arm}：行动 ${d.actions}，全局 ${d.global}，触发 ${d.triggers}（全部 ${pct(d.triggerAll)}%，全局 ${pct(d.triggerGlobal)}%），改选 ${d.changed}（全部 ${pct(d.changeAll)}%，全局 ${pct(d.changeGlobal)}%，触发中 ${d.triggers ? pct(d.changeTriggered) + "%" : "不适用"}）。每步 ${d.meanMs.toFixed(4)} ms，差 ${d.deltaMs.toFixed(4)} ms。平局 ${d.draws}。`, ...Object.entries(d.flows).map(([k,v]) => `  - ${k}：${v}`))
  lines.push("", "## 证据裁决", "")
  if (smoke) lines.push("仅验证执行和统计，不判断胜率。")
  else {
    for (const x of total.comparisons) lines.push(`- ${x.arm}：${pct(x.delta)} 个百分点，${x.ci[0] > 0 ? "提升" : x.ci[1] < 0 ? "损伤" : "无法确认变化，不等于证明等效"}。`)
    const [, wide, narrow] = total.comparisons
    lines.push(`- 仅对技能排序时，雷狼变化 ${pct(groups.leilang.comparisons[2].delta)} 个百分点，雷合变化 ${pct(groups.leihe.comparisons[2].delta)} 个百分点。两组方向相反，不能将总体均值当作两套卡组的共同效果。`,
      `- 跨类改选中，打牌改为使用技能占 ${total.diagnostics[2].flows["playCard → useSkill"]}/${total.diagnostics[2].changed}。即时伤害不衡量铺场的后续收益；本实验没有单独隔离这类改选的胜率影响。`)
    lines.push(`- 最窄技能臂将 ${narrow.wl} 场原胜局改为未胜，跨类臂为 ${wide.wl} 场。两者分别挽回 ${narrow.lw} 和 ${wide.lw} 场。此处比较观察到的风险，不是两臂直接显著性检验。`,
      total.comparisons.some(x => x.ci[0] > 0) ? "- 仅建议对有正向证据的范围另取样本验证分组排序，暂不修改生产 DSL。" : "- 没有总体提升证据，不建议为这组即时指标增加生产 DSL 分组排序语法。")
  }
  return lines.join("\n") + "\n"
}

async function main() {
  const start = Date.now()
  const { values } = parseArgs({ options: { smoke: { type: "boolean" }, resume: { type: "boolean" },
    concurrency: { type: "string", default: "4" } } })
  assert.equal(values.concurrency, "4")
  const smoke = !!values.smoke
  const dir = smoke ? join(root, "smoke") : root
  const data = getData(version)
  const { trees, audits } = await definitions(data)
  const archive = await json<{ trees: unknown; audits: string[]; seeds: number[]; fingerprint: string }>("output/dir2-rule-competition-probe-20261224/summary.json")
  assert.deepEqual(archive.trees, JSON.parse(JSON.stringify(trees.map(describe))))
  assert.deepEqual(archive.audits, audits)
  assert.deepEqual(archive.seeds, seeds)
  assert.equal(archive.fingerprint, createHash("sha256").update(JSON.stringify([version, trees, seeds, "live/1"])).digest("hex"))
  const tasks: Task[] = []
  for (const tree of trees) for (const ref of tree.refs) for (const seed of seeds) for (const side of [0, 1] as const)
    if (!smoke || (ref === tree.refs[0] && seed === seeds[0] && !side)) tasks.push({ tree, ref, seed, side })
  assert.equal(tasks.length, smoke ? 12 : 1152)
  const file = ({tree, ref, seed, side}: Task) => join(dir, "games", `${tree.key}_${ref.key}_${seed}_${side}.json`)
  assert.equal(new Set(tasks.map(file)).size, tasks.length)
  const slot = Number(process.env.DIR2_RERANK_SLOT ?? -1)
  await mkdir(join(dir, "games"), {recursive: true})
  const copy = slot === -1 ? await prepare(dir) : join(dir, "player-copy.ts")
  const fingerprint = createHash("sha256").update(archive.fingerprint).update(await readFile(copy))
    .update((await readFile(import.meta.filename, "utf8")).split("type Row =")[0]).digest("hex")
  function validate(row: Row, task: Task) {
    assert(row.fingerprint === fingerprint && row.tree === task.tree.key && row.ref === task.ref.key && row.seed === task.seed && row.side === task.side)
    for (const arm of arms) {
      const r = row.results[arm]
      assert([null, 0, 1].includes(r.winner) && r.actions > 0 && r.actions >= r.global && r.global >= r.triggers && r.triggers >= r.changed)
      assert.equal(Object.values(r.flows).reduce((a,b) => a+b, 0), r.changed)
    }
  }
  if (slot !== -1) {
    assert(Number.isInteger(slot) && slot >= 0 && slot < 4 && process.send)
    const Copy: typeof PlanPlayerIO = (await import(pathToFileURL(resolve(copy)).href)).PlanPlayerIO
    let resumed = 0
    for (const [i, task] of tasks.entries()) {
      if (i % 4 !== slot) continue
      if (values.resume) {
        try {
          validate(await json<Row>(file(task)), task)
          resumed++
          continue
        } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e }
      }
      const { tree, ref, seed, side } = task
      const results = {} as Row["results"]
      for (let j = 0; j < 4; j++) {
        const arm = arms[(Math.floor(i / 4) + slot + j) % 4]
        results[arm] = await game(task, data, arm, Copy)
      }
      const single = tree.portfolio ? routeSingle(tree.portfolio, ref.plan.context.deckCode)?.label ?? null : null
      const row = { tree: tree.key, ref: ref.key, seed, side, single, fingerprint, results }
      validate(row, task)
      await save(file(task), JSON.stringify(row))
      if (i % 96 < 4) console.log({slot, i, ms: Date.now() - start})
    }
    process.send(resumed)
    return
  }
  let resumed = 0
  const workers = Array.from({ length: 4 }, (_, i) => fork(import.meta.filename, process.argv.slice(2), {
    env: { ...process.env, DIR2_RERANK_SLOT: String(i) } }))
  try {
    await Promise.all(workers.map(child => new Promise<void>((ok, fail) => {
      child.on("message", n => { resumed += Number(n) })
      child.once("error", fail)
      child.once("exit", code => code === 0 ? ok() : fail(new Error(`worker exited ${code}`)))
    })))
  } finally { for (const child of workers) if (child.exitCode === null) child.kill() }
  const rows: Row[] = []
  for (const task of tasks) {
    const row = await json<Row>(file(task))
    validate(row, task)
    rows.push(row)
  }
  const groups: Record<string, ReturnType<typeof aggregate>> = { total: aggregate(rows) }
  if (!smoke) {
    assert.equal(groups.total.diagnostics[0].actions, 42070)
    assert.equal(groups.total.diagnostics[0].global, 35371)
    assert.equal(rows.filter(r => r.single).length, 192)
  }
  for (const key of ["leilang", "leihe", "General-only", "General+Single", ...trees.map(t => t.key)]) {
    const subset = rows.filter(r => {
      const tree = trees.find(t => t.key === r.tree)!
      return [tree.deck, tree.key, r.single ? "General+Single" : "General-only"].includes(key)
    })
    if (subset.length) groups[key] = aggregate(subset)
  }
  for (const mode of ["General-only", "General+Single"]) groups[`配置 ${mode}`] = aggregate(rows.filter(r => trees.some(t => t.key === r.tree && describe(t).mode === mode)))
  const summary = { fingerprint, archive: archive.fingerprint, smoke, concurrency: 4, resumed, identities: rows.length,
    games: rows.length * 4, seeds: smoke ? seeds.slice(0,1) : seeds, audits, seedCheck: { rawAndDerivedCollisions: 0, heldoutConsumed: false },
    trees: trees.map(describe), invocationMs: Date.now() - start, groups }
  await save(join(dir, "summary.json"), JSON.stringify(summary, null, 2))
  await save(join(dir, "REPORT.md"), report(groups, smoke))
  console.log(rows.length, resumed, groups.total.comparisons)
}
if (import.meta.main) await main()
