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

import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { posix } from 'node:path'
import { createHash } from 'node:crypto'
import { deriveGameSeeds, type DeckConfig, type PlayerIO } from '@gi-tcg/core'
import getData from '@gi-tcg/data'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import type { RpcRequest } from '@gi-tcg/typings'
import { SandboxRunner } from '../../src/sandbox/runner.js'
import { PlanPlayerIO } from '../../src/runtime/plan-oneshot/plan-player-io.js'
import type { AnyGamePlanV1V2 as Plan } from '../../src/runtime/plan-oneshot/game-plan-v2.js'
import { loadPortfolioWithValidation, routeSingle } from '../../src/runtime/plan-oneshot/portfolio.js'
import { assertSeedPoolsV1, seedPoolReservationErrors } from '../../src/runtime/plan-oneshot/seed-pools.js'
import { TURN_SOLVER_DISABLED } from '../../src/runtime/plan-oneshot/evolution/turn-solver-config.js'
import { behaviorIdOf, parseV4RunConfig, V4_RUN_CONFIG_SCHEMA } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import { cardCounts, loadDefinitions } from './p5-tier0-ab-verify.js'
import { behaviorOfTrace, exactMcNemarP } from './p5-reeval-ab-verify.js'

const base = 'output/v3-then-fallbacks-b2-20261224'
const telemetry = 'output/v3-telemetry-b2-crossdeck-20261222'
const drafts = 'output/v3-cand-predicates-author-20261224'
const root = 'output/dir1-prefallback-crossdeck-20261224'
const version = 'v4.0.0'
const seeds = Array.from({ length: 16 }, (_, i) => 81001 + i)
const data = getData(version)
const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8'))
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
function save(path: string, value: unknown) {
  writeFileSync(path + '.tmp', typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  renameSync(path + '.tmp', path)
}
type Deck = 'leilang' | 'leihe'
type Group = { label: string, evaluation: { seedPools: string[], refs: { id: string, kind: string, planFile: string }[] } }
const design = read<{ parents: Record<string, { portfolio: string, planId: string }>, deckGroups: Record<Deck, Group> }>(base + '/experiment-design.json')
const pools = Object.values(design.deckGroups).flatMap(g => g.evaluation.seedPools)
export function checkSeeds(raw: number[], paths = pools) {
  assert.equal(raw.length, 16)
  assert.equal(new Set(raw).size, raw.length)
  for (const path of paths) {
    const config = assertSeedPoolsV1(read(path))
    assert.equal(seedPoolReservationErrors(config, [{ label: 'dir1', seeds: raw }]).length, 0, `E/V/H collision: ${path}`)
  }
}
export function unique(ids: string[], excluded: string[] = []) {
  const seen = new Set(excluded)
  for (const id of ids) {
    assert(id && !seen.has(id), `duplicate or P5: ${id}`)
    seen.add(id)
  }
}
export function isolation(layers: { route: string, plan: object }[]) {
  const { config } = parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [], turnSolver: TURN_SOLVER_DISABLED, executionPolicy: 'pre-fallback/1' })
  assert(config)
  const ids = { default: behaviorIdOf(layers, null), pre: behaviorIdOf(layers, config) }
  assert.notEqual(ids.default, ids.pre)
  return ids
}
function layer(plan: Plan, path: string, route: string) {
  assert(plan.version === 'GamePlanV2' && plan.intents && plan.intents.length >= 2, path)
  assert.equal(plan.context.gameVersion, version)
  const text = JSON.stringify(plan)
  return { path, route, planId: plan.planId, intentCount: plan.intents.length, thenFallbacks: /"thenFallbacks":\[\{/.test(text), candExists: /"cand\.exists\./.test(text), reflexRules: /"reflexRules":\[\{/.test(text), ids: isolation([{ route, plan }]) }
}
function player(plan: Plan) {
  assert.equal(plan.context.gameVersion, version)
  return { plan, deck: DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode) as DeckConfig }
}
export async function load() {
  checkSeeds(seeds)
  const excluded = (await loadDefinitions(data)).plans.flatMap(x => [x.plan, x.variantB])
  const trees = []
  for (const d of ['leilang', 'leihe'] as const) {
    const group = design.deckGroups[d]
    const refs = group.evaluation.refs.slice(0, 3).map(r => {
      assert(['evolution', 'public-ref'].includes(r.kind))
      return { ...r, ...player(read<Plan>(r.planFile)) }
    })
    assert.equal(refs.length, 3)
    unique(refs.map(r => r.plan.context.deckCode))
    const sources: Record<string, string> = {}
    for (const [key, parent] of Object.entries(design.parents)) {
      if (!key.startsWith(d)) continue
      sources[key] = parent.portfolio
      const rep = ({ 'leilang-p1': 2, 'leilang-p3': 1, 'leihe-p1': 3, 'leihe-p2': 2 } as Record<string, number>)[key]
      sources[`${key}-tf${rep}`] = `${base}/runs/then-fallbacks/${key}/rep${rep}/portfolio.json`
    }
    if (d === 'leilang') for (const i of [1, 3]) sources[`leilang-p3-pull${i}`] = `${telemetry}/runs/pull-enforced/leilang-p3/rep${i}/portfolio.json`
    for (const arm of ['ctrl', 'cand-pred']) for (const i of d === 'leilang' ? [301] : [301, 302]) {
      sources[`${d}-${arm}-${i}`] = `${drafts}/plans/${arm}/${d}/seed-${i}/plan.json`
    }
    let code = ''
    for (const [key, source] of Object.entries(sources)) {
      const portfolio = source.endsWith('/plan.json') ? null : (await loadPortfolioWithValidation(source)).portfolio
      const plan: Plan = portfolio ? portfolio.general as Plan : read<Plan>(source)
      code ||= plan.context.deckCode
      assert.equal(plan.context.deckCode, code)
      if (design.parents[key]) assert.equal(plan.planId, design.parents[key].planId)
      const singles = portfolio?.singles ?? []
      const path = (s: string) => posix.join(posix.dirname(source), s)
      const general = layer(plan, portfolio ? path(portfolio.manifest.generalPlan) : source, 'general')
      const extra = singles.map(s => layer(s.plan as Plan, path(s.planRef), 'single:' + s.label))
      const ids = isolation([{ route: 'general', plan }, ...singles.map(s => ({ route: 'single:' + s.label, plan: s.plan }))])
      const opponents = refs.map(r => ({ ...r, single: portfolio ? routeSingle(portfolio, r.plan.context.deckCode) ?? undefined : undefined }))
      for (const s of singles) assert(opponents.some(r => r.single?.label === s.label && r.id === s.label))
      const layers = [general, ...extra]
      const meta = { key, source, planId: plan.planId, deckClass: group.label, layerMode: singles.length ? 'General+Single' : 'General-only', intentCount: general.intentCount, thenFallbacks: layers.some(l => l.thenFallbacks), candExists: layers.some(l => l.candExists), reflexRules: layers.some(l => l.reflexRules), layers, ids, refs: opponents.map(r => ({ id: r.id, path: r.planFile, planId: r.plan.planId, single: r.single?.label ?? null })) }
      trees.push({ meta, ...player(plan), opponents })
    }
  }
  assert.equal(trees.length, 16)
  unique(trees.map(t => t.meta.planId), excluded.map(p => p.planId))
  unique(trees.map(t => t.meta.layers[0].ids.default), excluded.map(plan => isolation([{ route: 'general', plan }]).default))
  unique(trees.flatMap(t => Object.values(t.meta.ids)))
  return trees
}
type Tree = Awaited<ReturnType<typeof load>>[number]
type Ref = Tree['opponents'][number]
type Side = 0 | 1
async function game(t: Tree, r: Ref, seed: number, side: Side, policy: 'default' | 'pre-fallback/1') {
  const derivation = deriveGameSeeds(seed)
  const other = (1 - side) as Side
  const order = <T>(a: T, b: T): [T, T] => side ? [b, a] : [a, b]
  const trace = { seed, deriveVersion: derivation.deriveVersion, derivedSeeds: derivation, deckCodes: order(t.plan.context.deckCode, r.plan.context.deckCode), gameVersion: version } as const
  const opts = { gameData: data, turnSolver: TURN_SOLVER_DISABLED }
  const io = new PlanPlayerIO({ ...opts, side, plan: t.plan, single: r.single, layered: true, evolutionV3: true, opponentDeckCards: cardCounts(r.deck), intentExecutionPolicy: policy,
    trace: { ...trace, side, planId: t.plan.planId, parentPlanId: t.plan.parentPlanId, opponentPolicy: r.id } })
  const opp = new PlanPlayerIO({ ...opts, side: other, plan: r.plan, layered: false, evolutionV3: false, opponentDeckCards: cardCounts(t.deck),
    trace: { ...trace, side: other, planId: r.plan.planId, parentPlanId: r.plan.parentPlanId, opponentPolicy: t.meta.key } })
  let decisionMs = 0
  const actions: string[] = []
  const observed = new Proxy(io, { get(target, prop) {
    if (prop === 'rpc') return async (req: RpcRequest) => {
      const start = performance.now()
      const response = await target.rpc(req)
      if (req.request?.$case === 'action') {
        decisionMs += performance.now() - start
        actions.push(JSON.stringify(response))
      }
      return response
    }
    const v = Reflect.get(target, prop, target)
    return typeof v === 'function' ? v.bind(target) : v
  } })
  const faults: string[] = []
  const result = await new SandboxRunner().runOne(order(t.deck, r.deck), data, order<PlayerIO>(observed, opp), {
    seed, seedDerivation: derivation, replayVersion: version, versionBehavior: version, onIoError: e => faults.push(String(e.message)) })
  assert.deepEqual(faults, [])
  const file = io.getTraceFile()
  assert.equal(file.planId, t.plan.planId)
  assert.equal(file.seed, seed)
  assert.equal(file.side, side)
  const b = behaviorOfTrace(file.entries)
  assert.equal(b.actionPoints, actions.length)
  assert(actions.length > 0 && result.winner !== null, 'incomplete or drawn game')
  if (policy === 'default') assert.equal(b.borrowCount, 0)
  return { actions, record: { policy, win: result.winner === side, rounds: result.rounds, decisionMs, elapsedMs: result.elapsedMs, ...b } }
}
type Arm = Awaited<ReturnType<typeof game>>['record']
type Pair = { key: string, tree: string, seed: number, side: Side, opponent: string, fingerprint: string, default: Arm, pre: Arm, actionDiff: number, aligned: number, unmatched: number }
export function stats(rows: { seed: number, a: boolean, b: boolean }[]) {
  const clusters = new Map<number, number[]>()
  let winsA = 0, winsB = 0, lw = 0, wl = 0
  for (const { seed, a, b } of rows) {
    const c = clusters.get(seed) ?? [0, 0]
    c[0] += +b - +a
    c[1]++
    clusters.set(seed, c)
    winsA += +a
    winsB += +b
    if (!a && b) lw++
    if (a && !b) wl++
  }
  const cs = [...clusters].sort(([a], [b]) => a - b).map(x => x[1])
  let state = 20261224
  const samples = Array.from({ length: 10000 }, () => {
    let diff = 0, n = 0
    for (let i = 0; i < cs.length; i++) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      const c = cs[Math.floor((state >>> 0) / 2 ** 32 * cs.length)]
      diff += c[0]
      n += c[1]
    }
    return 100 * diff / n
  }).sort((a, b) => a - b)
  const n = rows.length
  return { n, winsA, winsB, wrA: 100 * winsA / n, wrB: 100 * winsB / n, delta: 100 * (lw - wl) / n, ci: [samples[249], samples[9749]], lw, wl, p: exactMcNemarP(lw, wl) ?? 1 }
}
function aggregate(name: string, pairs: Pair[]) {
  const sum = (f: (p: Pair) => number) => pairs.reduce((n, p) => n + f(p), 0)
  function totals(k: 'default' | 'pre') {
    const add = (f: (a: Arm) => number) => sum(p => f(p[k]))
    const top = (field: 'borrowFromIntents' | 'borrowIntoIntents' | 'borrowRules') => {
      const counts: Record<string, number> = {}
      for (const p of pairs) for (const [id, count] of Object.entries(p[k][field])) counts[id] = (counts[id] ?? 0) + count
      return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5)
    }
    const points = add(a => a.actionPoints), borrow = add(a => a.borrowCount), decisionMs = add(a => a.decisionMs)
    return { points, borrow, perPoint: borrow / points, perGame: borrow / pairs.length, gamesBorrowing: add(a => +(a.borrowCount > 0)), from: top('borrowFromIntents'), into: top('borrowIntoIntents'), rules: top('borrowRules'), fallbackToGlobal: add(a => a.fallbackToGlobalCount), fallback: add(a => a.fallbackCount), oscillations: add(a => a.twoStepOscillations), aborts: add(a => a.scriptAborts), decisionMs, msPerPoint: decisionMs / points }
  }
  return { name, ...stats(pairs.map(p => ({ seed: p.seed, a: p.default.win, b: p.pre.win }))), default: totals('default'), pre: totals('pre'), actionDiff: sum(p => p.actionDiff), aligned: sum(p => p.aligned), unmatched: sum(p => p.unmatched), divergentPairs: sum(p => +(p.actionDiff > 0)) }
}

async function main() {
  const start = Date.now()
  const args = process.argv.slice(2)
  const smoke = args.includes('--smoke')
  const dir = root + (smoke ? '/smoke' : '')
  const n = args.includes('--concurrency') ? Number(args[args.indexOf('--concurrency') + 1]) : 4
  assert(n === 4)
  const shard = Number(process.env.DIR1_SHARD ?? -1)
  const trees = await load()
  const raw = smoke ? seeds.slice(0, 1) : seeds
  const manifest = trees.map(t => t.meta)
  const fingerprint = hash(['dir1/1', version, manifest, raw, trees.map(t => t.opponents.map(r => r.plan))])
  const jobs = trees.flatMap(t => t.opponents.flatMap(r => raw.flatMap(seed => ([0, 1] as const).map(side => {
    const key = `${t.meta.key}_${r.id}_${seed}_${side}`
    return { t, r, seed, side, key, path: `${dir}/pairs/${key}.json` }
  }))))
  unique(jobs.map(j => j.key))
  const restore = (j: typeof jobs[number]) => {
    const p = read<Pair>(j.path)
    assert(p.fingerprint === fingerprint && p.key === j.key && p.seed === j.seed && p.side === j.side && p.tree === j.t.meta.key && p.opponent === j.r.id)
    assert(p.default.policy === 'default' && p.pre.policy === 'pre-fallback/1' && typeof p.default.win === 'boolean' && typeof p.pre.win === 'boolean')
    return p
  }
  if (shard >= 0) {
    let done = 0
    for (const j of jobs.filter((_, i) => i % n === shard)) {
      if (args.includes('--resume') && existsSync(j.path)) {
        restore(j)
        continue
      }
      const { t, r, seed, side, key } = j
      const run = (pre: boolean) => game(t, r, seed, side, pre ? 'pre-fallback/1' : 'default')
      const first = await run(!!side)
      const second = await run(!side)
      const [a, b] = side ? [second, first] : [first, second]
      const aligned = Math.min(a.actions.length, b.actions.length)
      const actionDiff = a.actions.slice(0, aligned).filter((v, i) => v !== b.actions[i]).length
      save(j.path, { key, tree: t.meta.key, seed, side, opponent: r.id, fingerprint, default: a.record, pre: b.record, actionDiff, aligned, unmatched: Math.abs(a.actions.length - b.actions.length) } satisfies Pair)
      if (++done % 64 === 0) console.log({ shard, done })
    }
    return
  }
  mkdirSync(`${dir}/pairs`, { recursive: true })
  console.log('preflight OK', jobs.length, fingerprint)
  const results = await Promise.all(Array.from({ length: n }, (_, i) => new Promise<number | null>((resolve, reject) => {
    const child = fork(import.meta.filename, args, { env: { ...process.env, DIR1_SHARD: String(i) } })
    child.on('error', reject).on('exit', resolve)
  })))
  assert(results.every(x => x === 0), results.join(','))
  const pairs = jobs.map(restore)
  const group = (field: 'deckClass' | 'layerMode' | 'key') => [...new Set(manifest.map(m => m[field]))].map(name => {
    const keys = new Set(manifest.filter(m => m[field] === name).map(m => m.key))
    return aggregate(name, pairs.filter(p => keys.has(p.tree)))
  })
  const overall = aggregate('总体', pairs), byDeck = group('deckClass'), byLayer = group('layerMode'), byTree = group('key')
  const ranked = [...byTree].sort((a, b) => b.delta - a.delta)
  const best = ranked.slice(0, 3), worst = ranked.reverse().slice(0, 3)
  const elapsedSeconds = (Date.now() - start) / 1000
  const summary = { fingerprint, smoke, raw, pools, bootstrap: { iterations: 10000, seed: 20261224, cluster: 'raw seed' }, elapsedSeconds, concurrency: n, games: pairs.length * 2, manifest, overall, byDeck, byLayer, byTree, best, worst }
  save(`${dir}/summary.json`, summary)
  const all = [overall, ...byDeck, ...byLayer, ...byTree]
  const fmt = (x: number) => x.toFixed(2)
  const top = (xs: typeof overall.pre.from) => xs.map(x => x.join(':')).join('、') || '无'
  const lines = [
    '# pre-fallback/1 跨卡组冻结树对照' + (smoke ? ' 快速验证' : ''), '',
    `${pairs.length} 个配对身份，${summary.games} 局，4 个进程，本次耗时 ${elapsedSeconds} 秒。下表顺序为 default → pre-fallback/1。`,
    `原始种子 ${raw.join(', ')}，双座次。三个来源配置均通过 seedPoolReservationErrors 的 E/V/H 原始及派生值冲突检查。未取用 H 对局。`,
    '按相同原始种子将树、对手和座次一起重抽 10000 次，报告差值的 95% 百分位区间。双侧精确 McNemar 检验按配对身份计算，未校正簇相关与多重比较。无分歧时 p 记为 1。', '',
    '|组别|配对|胜率 %|Δ pp [95% CI]|L→W / W→L|p|','|---|---:|---|---|---|---|',
    ...all.map(x => `|${x.name}|${x.n}|${fmt(x.wrA)} → ${fmt(x.wrB)}|${fmt(x.delta)} [${x.ci.map(fmt).join(', ')}]|${x.lw} / ${x.wl}|${x.p.toFixed(4)}|`), '',
    '## 行动诊断', '', '按双方各自计划侧的第 i 个 action RPC 返回值比较，分歧包含轨迹分开后的差异，不等于直接改选。多出的尾部行动不参与比较。耗时只计计划侧 action RPC。回落、震荡和中断沿用 P5 的 behaviorOfTrace。', '',
    '|组别|借用 / 行动点|借用率 % / 次每局|分歧点 / 可比点 / 尾部|全局回落|策略回落|两步震荡|脚本中断|毫秒每点|','|---|---|---|---|---|---|---|---|---|',
    ...all.map(x => {
      const a = x.default, b = x.pre
      return `|${x.name}|${b.borrow} / ${b.points}|${fmt(b.perPoint * 100)} / ${fmt(b.perGame)}|${x.actionDiff} / ${x.aligned} / ${x.unmatched}|${a.fallbackToGlobal} → ${b.fallbackToGlobal}|${a.fallback} → ${b.fallback}|${a.oscillations} → ${b.oscillations}|${a.aborts} → ${b.aborts}|${a.msPerPoint.toFixed(4)} → ${b.msPerPoint.toFixed(4)}|`
    }), '', '## 效果边界与借用意图前五名', '',
    ...[overall, ...best, ...worst].map((x, i) => `- ${i === 0 ? '' : i <= 3 ? '最高 ' : '最低 '}${x.name}：${fmt(x.delta)} pp，${x.pre.gamesBorrowing} 局借用 ${x.pre.borrow} 次。原意图 ${top(x.pre.from)}；借入意图 ${top(x.pre.into)}。`), '',
    ...byDeck.map(x => {
      const keys = new Set(manifest.filter(m => m.deckClass === x.name).map(m => m.key))
      const net = raw.map(seed => pairs.reduce((v, p) => v + (keys.has(p.tree) && p.seed === seed ? +p.pre.win - +p.default.win : 0), 0))
      return `${x.name}：按原始种子合计，${net.filter(v => v > 0).length} 个种子净增胜、${net.filter(v => v < 0).length} 个净减胜、${net.filter(v => !v).length} 个持平。`
    }), '',
    ...(smoke ? ['仅一个种子，区间不用于推断。'] : byDeck.filter(x => x.ci[1] < 0 && x.p >= 0.05).map(x => `${x.name}的簇区间低于零，但仅 ${x.lw + x.wl} 个身份胜负不同，精确检验 p=${x.p.toFixed(4)}。应关注该卡组退步，不能据此断定跨卡组系统性损失或一致收益。`)), '',
    `两卡组差值区间${byDeck.every(x => x.ci[0] > 0) ? '均高于零' : byDeck.every(x => x.ci[1] < 0) ? '均低于零' : '未共同排除零并指向同一方向'}。${byTree.filter(x => x.delta < 0).length} 棵树净退步，${byTree.filter(x => x.delta > 0).length} 棵净改善。仅建议按树选择启用。父子树共享规则，组合包均来自雷合，不能把分层差异归因于 Single。并列按清单顺序排列，极值只用于定位。`, '',
    '## 来源与路由', '', '路径相对 packages/gi-agent。遥测来源为实际存在的 20261222 目录。雷合选两个训练对手和第一个公开对手，以执行两条 Single 路由。按组合包分层，公开对手仍走 General。每层及整包均已检查两种策略的 behaviorIdOf 不相等。', '',
    ...pools.map(p => `- ${p}`),
    ...manifest.flatMap(m => [`\n### ${m.key} · ${m.deckClass} · ${m.layerMode}\n`, `来源：${m.source}。`, ...m.layers.map(l => `- ${l.route}：${l.path}，planId ${l.planId}，意图数 ${l.intentCount}，thenFallbacks=${l.thenFallbacks}，cand.exists.*=${l.candExists}，reflexRules=${l.reflexRules}`), ...m.refs.map(r => `- ${r.id} → ${r.single ?? 'General'}：${r.path}`)])
  ]
  save(`${dir}/REPORT.md`, lines.join('\n') + '\n')
  console.log({ elapsedSeconds, overall })
}
if (import.meta.main) await main()
