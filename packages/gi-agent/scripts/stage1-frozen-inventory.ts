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
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import getData from "@gi-tcg/data"
import { createHash } from "node:crypto"
import { resolvePlanField, type PbViewState, type PlanFieldContext } from "../src/runtime/plan-oneshot/fields.js"
import { tacticalFacts } from "../src/runtime/plan-oneshot/tactical-field-context.js"
import { guardCardDefId } from "../src/runtime/plan-oneshot/tactical-card-guard.js"
import type { ResolvedPortfolio } from "../src/runtime/plan-oneshot/portfolio.js"
import type { PlanTraceEntry, PlanTraceFile } from "../src/runtime/plan-oneshot/trace.js"
import { FROZEN_GAME_VERSION, FROZEN_COMBO, FROZEN_OWN_DECK_CODE, REFERENCE_OPPONENTS, STAGE1_FROZEN_PORTFOLIO, STAGE1_INVENTORY_ROOT as root, STAGE1_INVENTORY_SEEDS as seeds, STAGE1_OPPONENTS as opponents, runStage1Pair, verifyStage1Freeze, verifyStage1Trace, verifyStage1Outcome, type Stage1Pair, type Stage1Opponent } from "./stage1-frozen-pair.js"

async function save(name: string, value: unknown) {
  await writeFile(join(root, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" })
}
const rel = (path: string) => relative(root, path).replaceAll("\\", "/")
async function collect() {
  const verified = await verifyStage1Freeze()
  await mkdir(root) // independent, exclusive: never append to an older run
  await save("freeze.json", { files: verified.bytes, portfolioId: verified.portfolio.portfolioId, portfolioPath: STAGE1_FROZEN_PORTFOLIO, seeds, opponents, seatPairs: true, evolutionV3: true, opponentEvolutionV3: "mirror-only", turnSolver: false, searchGate: false, spendGate: false, modelCalls: 0 })
  const pairs: Stage1Pair[] = []
  for (const opponent of opponents) for (const seed of seeds) {
    const pair = await runStage1Pair({ portfolioPath: STAGE1_FROZEN_PORTFOLIO, opponent, seed, outDir: join(root, "runs", opponent, String(seed)) })
    pairs.push({ ...pair, runDir: rel(pair.runDir), seats: pair.seats.map(s => ({ ...s, runDir: rel(s.runDir), gameDir: rel(s.gameDir), tracePath: rel(s.tracePath), opponentTracePath: rel(s.opponentTracePath) })) })
    console.log(`${pairs.length}/32 verified ${opponent} seed=${seed} scores=${pair.seats.map(s => s.score).join(",")}`)
  }
  await save("pairs.json", pairs)
}
// Each eligible point contributes exactly once to a category: yes, no, or unobserved.
// The denominator is NOT a count of independent trials, mistakes, or games won.
const definitions = {
  reroll: ["所有重投 RPC", "重投前至少三枚同一种基础元素（不计万能）", "求值前骰面可见；旧树 trace 不记录要求重投的骰面及实际支付计划，不能判为分桶错误"],
  replacement: ["非开局 chooseActive RPC（round>0）", "候选不少于两名，可实际选择补位", "排除轮次0首发；单候选不可改变。是否应换另一人未知"],
  tuning: ["所有实际调和", "弃掉的牌在本局路由任一树的起手 keep.cardDefId 或任一调和规则 forbid_def_ids 中", "是静态声明交集，不代表该时刻应保护、该条件生效或损失价值；未选调和的候选名单不可知"],
  tuningChoice: ["所有实际调和", "调和时手里至少两种不同牌号", "只说明存在不同手牌；未证其他弃牌均可选或更好"],
  lateCard: ["所有持有331802的己方行动（同一张牌可跨拍）", "在第3回合或以后实际打出331802", "持有非可打证明；回合阈值仅作分层，不是失误阈值；没有反事实兑付/收益"],
  lateReach: ["所有实际打出331802的行动", "之后出现更高轮次的本侧决策", "只证明到达后续轮，不证明触发、实际净收益或应拦截"],
  nextActive: ["所有己方行动", "对方有下一顺位存活角色，其编号和血量均可读", "字段有值不证明该换人，唯一存活角色无下一顺位"],
  frozen: ["所有己方行动", "任一侧出战角色处于冻结", "公开状态，不是可控冻结路线或必杀证明"],
  cannotAct: ["所有己方行动", "任一侧出战角色 canAct 为 false", "引擎 disableSkill 读数；不是该玩家无任何合法行动"],
  aura: ["所有己方行动", "对方至少两名存活角色附着相同的基础元素", "遍历冰水火雷草，双附着拆分。不能由附着推出反应或伤害"],
  endPreview: ["所有己方行动", "若双方立即结束，当前对方前台的公开条件血量上界小于其当前血量", "离线用版本卡面保守推演，不是已执行的静态规则、精确值或必杀；未证情形归未知"],
  supportPreview: ["己方有在场支援的行动", "若双方立即结束，至少一个己方在场支援的 willTrigger 可证为真", "有未知且无明确真就归未知；无支援不进分母。条件判定不代表实际触发"],
  midGeneral: ["第2回合起的己方行动", "该拍记录 general 意图槽且其 id 为 null", "trace 一拍只落一个槽；记录 single 或缺槽时不能推出 general 无意图"],
  generatorStop: ["所有实际打出即时产骰牌（330002或七张编织）的行动", "其下一次本侧行动仍在本回合且是宣布结束", "只观测实际阶段顺序，不知各骰色的替代选择或存骰收益；下一拍缺失为未知"],
} as const
type Key = keyof typeof definitions
type Outcome = boolean | undefined
interface Point { opponent: Stage1Opponent; seed: number; seat: 0 | 1; round: number; seq: number }
interface Count { denominator: number; observed: number; absent: number; unknown: number }
interface Cell extends Count { examples: Partial<Record<"observed" | "absent" | "unknown", Point>> }
const empty = (): Count => ({ denominator: 0, observed: 0, absent: 0, unknown: 0 })
const makeCells = () => Object.fromEntries(Object.keys(definitions).map(key => [key, { ...empty(), examples: {} }])) as Record<Key, Cell>
function increment(c: Cell, value: Outcome, p: Point) {
  const key = value === undefined ? "unknown" : value ? "observed" : "absent"
  c.denominator++
  c[key]++
  c.examples[key] ??= p
}
function ownCardSets(portfolio: ResolvedPortfolio, opponent: Stage1Opponent) {
  const deck = REFERENCE_OPPONENTS.find(r => r.id === opponent)?.deckCode ?? FROZEN_OWN_DECK_CODE
  const layers = [portfolio.general, ...portfolio.singles.filter(s => s.opponentDeckCode === deck).map(s => s.plan)]
  const cards = new Set<number>()
  for (const layer of layers) {
    for (const r of layer.opening.mulligan) if (r.keep?.cardDefId) cards.add(r.keep.cardDefId)
    // Walk only structural selectors, never source prose or previous examples.
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return
      const t = node as { action_case?: string; discard?: { forbid_def_ids?: number[] } }
      if (t.action_case === "elementalTuning") for (const id of t.discard?.forbid_def_ids ?? []) cards.add(id)
      for (const child of Object.values(node)) visit(child)
    }
    visit(layer)
  }
  return cards
}
const getContext = (e: PlanTraceEntry, side: 0 | 1): PlanFieldContext | undefined => {
  if (!e.stateSignature) return undefined
  const state: PbViewState = JSON.parse(e.stateSignature)
  if (!state.player?.[0]?.character || !state.player?.[1]?.character) return undefined
  const gameData = getData(FROZEN_GAME_VERSION)
  return { state, side, actionsTakenThisTurn: NaN, phaseId: e.phaseId, gameData, strictMissingRuntimeFields: true, endPhaseFacts: tacticalFacts(gameData, FROZEN_GAME_VERSION) }
}
const or = (values: (boolean | undefined)[]): Outcome => values.some(v => v === true) ? true : values.some(v => v === undefined) ? undefined : false
export function observations(entries: PlanTraceEntry[], i: number, side: 0 | 1, cards: ReadonlySet<number>): Partial<Record<Key, Outcome>> {
  const e = entries[i], a = e.chosen, obs: Partial<Record<Key, Outcome>> = {}
  if (e.method === "rerollDice") {
    const dice = e.decisionView?.dice
    obs.reroll = dice && dice.length === e.candidateCount && dice.every(d => !d.startsWith("?") && d !== "unspecified") ? dice.some(d => d !== "omni" && dice.filter(x => x === d).length >= 3) : undefined
  }
  if (e.method === "chooseActive" && e.round > 0) obs.replacement = e.candidateCount > 1
  if (e.method !== "action") return obs
  if (a?.actionCase === "elementalTuning") {
    obs.tuning = a.discardDefId ? cards.has(a.discardDefId) : undefined
    obs.tuningChoice = e.decisionView ? new Set(e.decisionView.hand).size >= 2 : undefined
  }
  const c = getContext(e, side)
  const f = (name: string) => c ? resolvePlanField(name, c) : undefined
  const hand = e.decisionView?.hand
  if (hand?.includes(331802)) obs.lateCard = a ? e.round >= 3 && a.cardDefId === 331802 && a.actionCase === "playCard" : undefined
  if (a?.actionCase === "playCard" && a.cardDefId === 331802) obs.lateReach = entries.slice(i + 1).some(n => n.round > e.round)
  if (a?.actionCase === "playCard" && a.cardDefId && a.cardDefId !== 331802 && guardCardDefId(a.cardDefId)) {
    const next = entries.slice(i + 1).find(n => n.method === "action")
    obs.generatorStop = next?.chosen ? next.round === e.round && next.chosen.actionCase === "declareEnd" : undefined
  }
  obs.nextActive = !c ? undefined : typeof f("opponent.nextActive.defId") === "number" && typeof f("opponent.nextActive.hp") === "number"
  const both = ["self", "opponent"]
  obs.frozen = or(both.map(s => { const b = f(s + ".active.frozen"); return typeof b === "boolean" ? b : undefined }))
  obs.cannotAct = or(both.map(s => { const b = f(s + ".active.canAct"); return typeof b === "boolean" ? !b : undefined }))
  obs.aura = or(["cryo", "hydro", "pyro", "electro", "dendro"].map(el => { const n = f(`opponent.characters.withAura.${el}.count`); return typeof n === "number" ? n >= 2 : undefined }))
  const bound = f("endPhase.ifBothEndNow.opponent.active.projectedHp"), hp = f("opponent.active.hp")
  obs.endPreview = typeof bound === "number" && typeof hp === "number" ? bound < hp : undefined
  const supports = c?.state.player[side]?.support
  if (supports?.length) obs.supportPreview = or(supports.map(s => { const b = f(`endPhase.ifBothEndNow.self.supports.${s.definitionId}.willTrigger`); return typeof b === "boolean" ? b : undefined }))
  if (e.round >= 2) obs.midGeneral = e.intent?.layer === "general" ? e.intent.id === null : undefined
  return obs
}
async function report() {
  const { portfolio } = await verifyStage1Freeze()
  const pairs: Stage1Pair[] = JSON.parse(await readFile(join(root, "pairs.json"), "utf8"))
  assert.deepEqual(pairs.map(p => [p.opponent,p.seed]), opponents.flatMap(o => seeds.map(s => [o,s])))
  const metrics = makeCells(), byOpponent = Object.fromEntries(opponents.map(o => [o, makeCells()])) as Record<Stage1Opponent, typeof metrics>
  const outcomes = Object.fromEntries(opponents.map(o => [o, { games: 0, wins: 0, draws: 0, losses: 0 }])) as Record<Stage1Opponent, {games:number;wins:number;draws:number;losses:number}>
  const cardSets = Object.fromEntries(opponents.map(o => [o, Array.from(ownCardSets(portfolio, o)).sort((a,b) => a-b)]))
  const index = []
  let entries = 0, actions = 0
  for (const pair of pairs) {
    const ref = REFERENCE_OPPONENTS.find(r => r.id === pair.opponent)
    const deck = ref?.deckCode ?? FROZEN_OWN_DECK_CODE
    const single = portfolio.singles.find(s => s.opponentDeckCode === deck)
    const cards = new Set(cardSets[pair.opponent])
    assert.deepEqual(pair.seats.map(s => s.seat), [0,1])
    for (const seat of pair.seats) {
      const readTrace = async (name:string) => JSON.parse(await readFile(join(root, name), "utf8")) as PlanTraceFile
      const own = await readTrace(seat.tracePath), other = await readTrace(seat.opponentTracePath)
      const deckCodes = seat.seat === 0 ? [FROZEN_OWN_DECK_CODE, deck] : [deck, FROZEN_OWN_DECK_CODE]
      verifyStage1Trace(own, { seed:pair.seed, side:seat.seat, deckCodes, generalId:portfolio.generalId, portfolioId:portfolio.portfolioId, routing:single ? `single:${single.label}` : "general-only", executedLayer:single ? "single" : "general", executedPlanId:single?.planId ?? portfolio.generalId })
      verifyStage1Trace(other, { seed:pair.seed, side:seat.seat === 0 ? 1 : 0, deckCodes, ...(ref ? { generalId: ref.planId } : { generalId:portfolio.generalId, portfolioId:portfolio.portfolioId, routing:"general-only", executedLayer:"general", executedPlanId:portfolio.generalId }) })
      for (const trace of [own,other]) verifyStage1Outcome(trace, seat.winner)
      assert.equal(seat.score, seat.winner === null ? 0.5 : Number(seat.winner === seat.seat))
      const out = outcomes[pair.opponent]; out.games++; out[seat.score === 1 ? "wins" : seat.score === 0 ? "losses" : "draws"]++
      const cells = makeCells()
      for (const [i,e] of own.entries.entries()) {
        entries++; if (e.method === "action") actions++
        const p = { opponent:pair.opponent, seed:pair.seed, seat:seat.seat, seq:e.seq, round:e.round }
        for (const [key,value] of Object.entries(observations(own.entries,i,seat.seat,cards))) {
          for (const group of [metrics, byOpponent[pair.opponent], cells]) increment(group[key as Key], value, p)
        }
      }
      index.push({ opponent:pair.opponent,...seat, metrics: Object.fromEntries(Object.entries(cells).map(([k,{examples,...n}]) => [k,n])) })
    }
  }
  const categories = Object.fromEntries(Object.entries(metrics).map(([k,m]) => [k,{ base:definitions[k as Key][0], condition:definitions[k as Key][1], limit:definitions[k as Key][2], ...m }]))
  const evidence = { schema:"stage1-frozen-opportunities/1", perspective:"仅被测方。observed + absent + unknown = denominator；类别可能重叠。examples 为该类首个有/无/未知的索引，不是失误样例。没有替代动作或收益的因果证明。", games:index.length, decisions:entries, actions, categories }
  await save("evidence.json", evidence)
  const evidenceSha256 = createHash("sha256").update(await readFile(join(root,"evidence.json"))).digest("hex")
  await save("inventory.json", { schema:"stage1-frozen-inventory/1", modelCalls:0, gameVersion:FROZEN_GAME_VERSION, portfolioId:FROZEN_COMBO.portfolioId, seedUnit:"raw seed paired on both physical seats", seeds, opponents, outcomes, ownCardSets:cardSets, categories, byOpponent, evidence:{path:"evidence.json",sha256:evidenceSha256}, gameIndex:index, reflectRuns:pairs.map(p => p.runDir) })
  console.log(JSON.stringify({ outcomes, entries, actions, games:index.length, evidenceSha256 }))
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--collect") await collect()
  else if (process.argv[2] === "--report") await report()
  else throw new Error("expected --collect or --report")
}
