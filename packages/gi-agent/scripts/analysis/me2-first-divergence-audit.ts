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
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { fork } from "node:child_process"
import "@gi-tcg/core/builder"
import { deriveGameSeeds, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { SandboxRunner } from "../../src/sandbox/runner.js"
import { PlanPlayerIO } from "../../src/runtime/plan-oneshot/plan-player-io.js"
import { cardCountMapOf } from "../../src/runtime/plan-oneshot/fields.js"
import { seedPoolReservationErrors } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { stableStringify } from "../../src/runtime/plan-oneshot/validate.js"
import type { AnyGamePlanV1V2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import type { PlanBatchSummary } from "../../src/runtime/plan-oneshot/batch-runner.js"

const read = <T,>(p: string): T => JSON.parse(readFileSync(p, "utf8"))
const save = (p: string, x: unknown) => writeFileSync(p, JSON.stringify(x))
const batches = ["v3-phase3-ablation-20261222", "v3-prob-tool-stage3-rerun-20261221"]
const stages = [
  "quick/quick-train-train",
  "confirm/confirm-train-train",
  "public-refs/public-train-pub-a",
  "public-refs/public-train-pub-b",
]
const refs = ["train", "pub-a", "pub-b"]
type Rule = { priority: number; when: unknown[]; then: Record<string, unknown> }
type Shape = {
  opening: Record<string, unknown>
  rules: Rule[]
  reflexRules?: Rule[]
  phases: { rules: Rule[] }[]
  intents: { id: string; rules: Rule[]; evidence?: unknown }[]
  fallback: unknown
}
const clean = (x: unknown): unknown =>
  JSON.parse(JSON.stringify(x, (k, v) => (k === "reason" ? undefined : v)))
function structure(t: Shape) {
  const rules = Object.fromEntries(
    [
      ["general:global", t.rules],
      ["reflex", t.reflexRules ?? []],
      ...t.intents.map((i) => [`intent:${i.id}:global`, i.rules] as const),
    ].flatMap(([prefix, rs]) => (rs as Rule[]).map((r) => [`${prefix}:${r.priority}`, clean(r)])),
  ) as Record<string, unknown>
  return {
    opening: clean(t.opening),
    fallback: t.fallback,
    reflex: t.reflexRules?.length ?? 0,
    global: t.rules.length,
    phase: t.phases.reduce((s, p) => s + p.rules.length, 0),
    intentCount: t.intents.length,
    local: t.intents.reduce((s, i) => s + i.rules.length, 0),
    intents: t.intents.map(({ rules, evidence, ...i }) => ({ ...i, count: rules.length })),
    rules,
  }
}
export function diff(a: Shape, b: Shape) {
  const h = structure(a),
    m = structure(b)
  const changed = (x: Record<string, unknown>, y: Record<string, unknown>) =>
    Object.keys(x).filter((k) => !(k in y) || stableStringify(x[k]) !== stableStringify(y[k]))
  return {
    h,
    m,
    removedOrChanged: changed(h.rules, m.rules),
    addedOrChanged: changed(m.rules, h.rules),
    openingChanged: changed(h.opening as Record<string, unknown>, m.opening as Record<string, unknown>),
  }
}
export function checkSeeds(seeds: number[], pool: string, role: string) {
  assert(pool === "E3" && role === "evidence" && seeds.length > 0)
  const prev: number[] = []
  for (const seed of seeds) {
    assert(Number.isInteger(seed) && seed >= 1700400001 && seed <= 1700400024)
    if (prev.length)
      assert.deepEqual(
        seedPoolReservationErrors(
          {
            schema: "seed-pools/1",
            deriveVersion: 1,
            frozenAt: "2026-12-22T00:00:00Z",
            rotation: [],
            pools: [
              {
                id: "E3",
                role: "evidence",
                round: 3,
                visibleArtifacts: [],
                rawSeeds: prev,
                derivedSeeds: prev.map((s) => deriveGameSeeds(s)),
              },
            ],
          },
          [{ label: "next E3", seeds: [seed] }],
        ),
        [],
      )
    prev.push(seed)
  }
}
function discover() {
  const trees = []
  const census = []
  for (const batch of batches) {
    const root = join("output", batch, "out")
    for (const arm of readdirSync(root)) {
      const p = join(root, arm),
        g = join(p, "g3"),
        history = join(p, "history")
      const events = readdirSync(history).map((f) =>
        read<{
          kind: string
          generation: number
          candidateId: string
          origin: string
          parentBehaviorIds: string[]
        }>(join(history, f)),
      )
      const lineage = events.filter((e) => e.kind === "lineage" && e.generation > 0)
      const seen = new Set<string>(),
        born = []
      for (const n of [0, 1, 2, 3]) {
        const dir = join(p, `g${n}`, "candidates")
        for (const id of readdirSync(dir)) {
          if (n && !seen.has(id) && existsSync(join(dir, id, stages[1], "summary.json")))
            born.push({ id, n, origin: lineage.find((e) => e.candidateId === id)?.origin ?? "no lineage" })
          seen.add(id)
        }
      }
      const ops = readdirSync(join(g, "me"), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith("population.operator.json"))
        .map((f) => join(g, "me", f))
      census.push({ arm, born, operators: ops })
      for (const e of lineage.filter((x) => x.origin === "metaInject")) {
        const id = e.candidateId,
          h = read<{ behaviorId: string; ratedPath: string }>(join(p, "checkpoint-g2.json"))
        assert.equal(e.generation, 3)
        assert.deepEqual(e.parentBehaviorIds, [h.behaviorId])
        assert.equal(read<typeof h>(join(p, "checkpoint-g3.json")).behaviorId, h.behaviorId)
        const hp = relative(".", h.ratedPath)
        assert(resolve(hp).startsWith(resolve(p, "g0")))
        const op = ops.find((f) => read<{ behaviorId: string }>(f).behaviorId === id)!
        const paths = [
          join(dirname(hp), read<{ generalPlan: string }>(hp).generalPlan),
          join(dirname(op), "plans/general.g3.json"),
        ]
        const plans = paths.map((f, k) => {
          const t = read<AnyGamePlanV1V2>(
            join(g, "candidates", k ? id : h.behaviorId, stages[1], "plan.side0.json"),
          )
          assert.equal(t.planId, read<AnyGamePlanV1V2>(f).planId)
          return t
        })
        assert.equal(plans[1].planId, read<{ planId: string }>(op).planId)
        const insight = join(g, "me/insight/meta-insight.g3.json")
        const directions = read<{ directions: { id: string; name: string }[] }>(insight).directions.map(
          (x) => x.id + " " + x.name,
        )
        const dirs = [h.behaviorId, id].map((i) => join(g, "candidates", i))
        const summaries = dirs.map((d, k) =>
          stages.map((s, i) => {
            const v = read<PlanBatchSummary>(join(d, s, "summary.json"))
            assert.equal(v.gameVersion, "v4.0.0")
            assert.equal(v.planId, plans[k].planId)
            const seeds = Array.from(
              { length: [8, 16, 16, 16][i] },
              (_, j) => 1700400001 + (i === 1 ? 8 : 0) + j,
            )
            assert.deepEqual(v.seeds, seeds)
            checkSeeds(seeds, v.seedPool!.poolId, v.seedPool!.pool)
            assert.equal(v.perGame.length, seeds.length * 2)
            for (const seed of seeds)
              assert.deepEqual(
                v.perGame
                  .filter((r) => r.seed === seed)
                  .map((r) => r.planSide)
                  .sort(),
                [0, 1],
              )
            return v
          }),
        )
        checkSeeds(
          summaries[0].slice(0, 2).flatMap((s) => [...s.seeds!]),
          "E3",
          "evidence",
        )
        const birth = summaries.map((ss) => ss.slice(0, 2).reduce((v, s) => v + s.wins + s.draws / 2, 0))
        const opponents = [0, 2, 3].map((i) => {
          const ref = read<AnyGamePlanV1V2>(join("output", batch, "refs", refs[Math.max(0, i - 1)] + ".json"))
          for (const d of dirs)
            assert.equal(read<AnyGamePlanV1V2>(join(d, stages[i], "plan.side1.json")).planId, ref.planId)
          return read<AnyGamePlanV1V2>(join(dirs[0], stages[i], "plan.side1.json"))
        })
        trees.push({
          plans,
          opponents,
          summaries,
          meta: {
            arm,
            generation: 3,
            paths,
            dirs,
            planIds: plans.map((t) => t.planId),
            behaviorIds: [h.behaviorId, id],
            insight,
            directions,
            op,
            hStar:
              "完整 General；据 lineage + operator ports 797–806 + operators 1041–1048 推断，非归档请求正文",
            birth,
            deltaPP: ((birth[1] - birth[0]) * 100) / 48,
            structure: diff(plans[0] as unknown as Shape, plans[1] as unknown as Shape),
          },
        })
      }
    }
  }
  assert.equal(trees.length, 4)
  return { trees, census }
}
type Point = {
  method: string
  round: number
  seq: number
  response: string
  action: string
  ruleKey: string
  activeIntent: string | null
}
export function first<T extends Point>(a: T[], b: T[]) {
  const i = a.findIndex((x, i) => !b[i] || x.method !== b[i].method || x.response !== b[i].response)
  if (i < 0 && a.length === b.length) return null
  assert(i >= 0 && b[i], "unpaired RPC")
  return { h: a[i], m: b[i], afterH: a[i + 1] ?? null, afterM: b[i + 1] ?? null }
}
export function classify(h: Point, m: Point) {
  if (h.method === "switchHands") return "换牌"
  if (h.method === "chooseActive") return h.round <= 1 && h.seq <= 2 ? "首发" : "阵亡替补"
  if (h.method === "rerollDice") return h.round <= 1 ? "首轮重骰" : "后续重骰"
  if (m.ruleKey === "fallback") return "兜底"
  const both = h.action + " " + m.action
  if (/switchActive|playCard:333003/.test(both)) return "换人或治疗"
  if (both.includes("elementalTuning")) return "调和"
  if (both.includes("playCard")) return "出牌顺序或目标"
  if (h.activeIntent !== m.activeIntent) return "意图不同的战斗动作"
  return "技能或结束回合"
}
const version = "v4.0.0"
async function play(plans: AnyGamePlanV1V2[], side: 0 | 1, seed: number, data: ReturnType<typeof getData>) {
  const decks = plans.map((t) => DEFAULT_ASSETS_MANAGER.decode(t.context.deckCode) as DeckConfig)
  const derivation = deriveGameSeeds(seed)
  const ios = plans.map((plan, i) => {
    const who = i === 0 ? side : side === 0 ? 1 : 0
    return new PlanPlayerIO({
      plan,
      side: who,
      layered: i === 0,
      evolutionV3: i === 0,
      gameData: data,
      opponentDeckCards: cardCountMapOf(decks[1 - i].cards),
      searchSeed: derivation.seeds.search,
      trace: {
        planId: plan.planId,
        parentPlanId: plan.parentPlanId,
        side: who,
        opponentPolicy: "plan",
        seed,
        gameVersion: version,
        deckCodes: [plans[side].context.deckCode, plans[1 - side].context.deckCode],
      },
    })
  })
  const responses: string[] = []
  const rpc = ios[0].rpc.bind(ios[0])
  // Preserve the original promise: an extra await changes simultaneous reroll ordering.
  ios[0].rpc = (req) => {
    const res = rpc(req)
    const index = responses.length
    responses.push("")
    void res.then((value) => {
      responses[index] = JSON.stringify(value)
    })
    return res
  }
  const result = await new SandboxRunner().runOne(
    [decks[side], decks[1 - side]],
    data,
    [ios[side], ios[1 - side]],
    {
      seed,
      seedDerivation: derivation,
      versionBehavior: version,
      replayVersion: version,
      captureReplay: false,
    },
  )
  const trace = ios[0].getTraceFile()
  assert.equal(trace.entries.length, responses.length)
  const frames = trace.entries.map((e, i) => {
    const r = e.matchedRule,
      c = e.chosen,
      v = e.decisionView
    const state = JSON.parse(e.stateSignature!).player as {
      activeCharacterId: number
      character: { id: number; definitionId: number; health: number; energy: number }[]
    }[]
    const players = [state[side], state[1 - side]]
    const ruleKey = r
      ? `${r.intentId ? "intent:" + r.intentId : "general"}:${r.scope}:${r.priority}`
      : e.fallbackUsed
        ? "fallback"
        : "forced"
    const action = [
      c?.actionCase ?? e.method,
      c?.cardDefId ?? c?.skillDefId ?? c?.targetDefId ?? c?.discardDefId ?? c?.removedDefIds?.join(","),
      c?.targetDefIds?.join(","),
    ]
      .filter((x) => x != null)
      .join(":")
    return {
      seq: e.seq,
      round: e.round,
      method: e.method,
      action,
      response: responses[i],
      ruleKey,
      activeIntent: e.intent?.id ?? null,
      active: players.map((p) => p.character.find((x) => x.id === p.activeCharacterId)?.definitionId ?? null),
      hp: players.map((p) => p.character.map((x) => x.health)),
      energy: players.map((p) => p.character.map((x) => x.energy)),
      dice: v?.dice,
      hand: v?.hand,
    }
  })
  return { winner: result.winner, frames }
}
type Run = Awaited<ReturnType<typeof play>>
type Row = {
  seed: number
  side: 0 | 1
  ref: string
  result: string
  category: string
  point: string
  at: ReturnType<typeof first<Run["frames"][number]>>
}
function counts(xs: string[]) {
  const r: Record<string, number> = {}
  for (const x of xs) r[x] = (r[x] ?? 0) + 1
  return r
}
function stats(rows: Row[]) {
  const lost = rows.filter((r) => r.result === "WL")
  return {
    n: rows.length,
    h: rows.filter((r) => r.result[0] === "W").length,
    m: rows.filter((r) => r.result[1] === "W").length,
    outcomes: counts(rows.map((r) => r.result)),
    points: counts(lost.map((r) => r.point)),
    categories: counts(lost.map((r) => r.category)),
    gains: counts(rows.filter((r) => r.result === "LW").map((r) => r.category)),
  }
}
function openingAudit(dir: string, rows: Row[]) {
  const observed = rows.map((row) => {
    const i = row.ref === "train" ? Number(row.seed >= 1700400009) : refs.indexOf(row.ref) + 1
    const path = join(dir, stages[i])
    const s = read<PlanBatchSummary>(join(path, "summary.json"))
    const game = s.perGame.find((r) => r.seed === row.seed && r.planSide === row.side)!
    const { entries } = read<ReturnType<PlanPlayerIO["getTraceFile"]>>(
      join(path, game.gameDir, "plan_trace.json"),
    )
    const lead = entries.find((x) => x.method === "chooseActive")!
    assert.equal(lead.round, 0)
    assert.equal(lead.decisionView!.dice.length, 0)
    assert.equal(JSON.parse(lead.stateSignature!).player[1 - row.side].activeCharacterId, 0)
    return {
      talent: lead.decisionView!.hand.includes(211041),
      lead: String(lead.chosen?.targetDefId),
      first: entries.find((x) => x.method === "action")?.intent?.id ?? "none",
    }
  })
  return {
    noDiceAndNoOpponentActive: observed.length,
    talent: observed.filter((x) => x.talent).length,
    lead: counts(observed.map((x) => x.lead)),
    first: counts(observed.map((x) => x.first)),
  }
}
function describe(rows: Row[]) {
  const s = stats(rows),
    n = s.outcomes.WL ?? 0
  const pct = (v: number, d: number) => (d ? ((100 * v) / d).toFixed(1) + "%" : "—")
  const distribution = (x: Record<string, number>) =>
    Object.entries(x)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} ${v}（${pct(v, n)}）`)
      .join("、") || "无"
  return [
    `配对 ${s.n}，冠军 ${s.h} 胜（${pct(s.h, s.n)}），ME2 ${s.m} 胜（${pct(
      s.m,
      s.n,
    )}）。胜转负 ${n}，负转胜 ${s.outcomes.LW ?? 0}，同胜 ${s.outcomes.WW ?? 0}，同负 ${
      s.outcomes.LL ?? 0
    }，胜转平 ${s.outcomes.WD ?? 0}。`,
    `胜转负的首个不同选择：${distribution(s.categories)}。`,
    `按决策序号：${distribution(s.points)}。`,
  ].join("\n\n")
}
const findings: Record<string, string> = {
  "10ebe7c14624":
    "D1 要求按手牌和冰骰首发，并跟随出战角色保骰。首发时未投骰，重云条件不成立。映射却无条件多留冰骰，北斗首发也受影响。删除全局 15 的防守后 333003，防守意图改为 650，重云入口从 300 提到 450。",
  "767904fedada":
    "D2/D3 保留原开局；删除优先级 500 的 defend 和全局 15，把防守换人移至全局 5/6，另增 84/85/88/94。全局优先级不能保证先于局部意图执行。需比较原 defend 与进攻动作的抢占顺序。",
  "957556da3b4f":
    "D1/D3 要求利用对方首发并保留 211041 重云线。选人时对方尚未出战；映射为重云增加对方血量 ≥7 条件，导致持牌也选雷泽。重骰也加血量条件。删除 food_line 与原双向转换，全局 36 的 333008 消失，调和改为 44/46/50。",
  cc7e7ec11f29:
    "D2/D4 要求爆发后转段、防守后退出。映射用雷泽能量为零代替已爆发，且未要求对方行动，首拍即可进入 post_burst_pivot。删除 talent_line 和 food_line；333003、331402 从换出改留，333004 不再明确保留。全局 22/23 换人消失，新增 330 的防守意图。",
}
function example(row: Row) {
  const { h, m, afterH, afterM } = row.at!
  const action = (f: typeof h) =>
    `${
      f.action === "rerollDice"
        ? "重投 " + JSON.parse(f.response).response.value.diceToReroll.join(",")
        : f.action
    } [${f.ruleKey}]`
  const state = (f: typeof afterH) =>
    f
      ? `出战 ${f.active.join("/")}，我方骰 ${f.dice?.join(",") || "无"}，双方 HP ${f.hp
          .map((x) => x.join("/"))
          .join(" vs ")}`
      : "终局或无后续决策"
  return `${row.ref} ${row.seed} 座 ${row.side}，${row.point}。${state(h)}。冠军 ${action(h)} → ME2 ${action(
    m,
  )}。下一次己方决策：冠军 ${state(afterH)}；ME2 ${state(afterM)}。`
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
  const out = join("output/me2-first-divergence-audit-20261225", values.smoke ? "smoke" : "")
  mkdirSync(out, { recursive: true })
  const { trees, census } = discover()
  console.log(
    census.map((x) => [x.arm, x.born.length]),
    trees.map((t) => [t.meta.planIds, t.meta.birth]),
  )
  const child = process.env.ME2_TREE
  const requestedResume = values.resume
  if (!child && concurrency > 1 && !values.resume) {
    let next = 0
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < trees.length) {
          const id = trees[next++].meta.planIds[1]
          await new Promise<void>((ok, fail) => {
            const proc = fork(
              fileURLToPath(import.meta.url),
              ["--concurrency", "1", ...(values.smoke ? ["--smoke"] : [])],
              { env: { ...process.env, ME2_TREE: id } },
            )
            proc.once("error", fail)
            proc.once("exit", (code) => (code === 0 ? ok() : fail(new Error(`${id}: ${code}`))))
          })
        }
      }),
    )
    values.resume = true
  }
  const data = getData(version)
  const all: Row[] = [],
    reports = [],
    sections: string[] = []
  for (const { meta, plans, summaries, opponents } of trees) {
    if (child && child !== meta.planIds[1]) continue
    const file = join(out, meta.planIds[1] + ".json")
    const jobs = summaries[0].flatMap((s, i) =>
      s.perGame
        .filter((r) => !values.smoke || r.seed === s.seeds![0])
        .map((r) => ({ i, seed: r.seed, side: r.planSide as 0 | 1 })),
    )
    let rows: Row[] = []
    const hits: [Record<string, number>, Record<string, number>] = [{}, {}]
    if (values.resume && existsSync(file)) {
      const old = read<{ rows: Row[]; hits: typeof hits; meta: typeof meta }>(file)
      assert.deepEqual(old.meta, JSON.parse(JSON.stringify(meta)))
      assert.equal(old.rows.length, jobs.length)
      rows = old.rows
      Object.assign(hits, old.hits)
    } else {
      let next = 0
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (next < jobs.length) {
            const index = next++
            const { i, side, seed } = jobs[index],
              o = Math.max(0, i - 1),
              ref = refs[o]
            const runs: Run[] = []
            for (const [k, t] of plans.entries()) {
              const run = await play([t, opponents[o]], side, seed, data)
              const archived = summaries[k][i].perGame.find((r) => r.seed === seed && r.planSide === side)!
              if (run.winner !== archived.winner) {
                const old = read<ReturnType<PlanPlayerIO["getTraceFile"]>>(
                  join(meta.dirs[k], stages[i], archived.gameDir, "plan_trace.json"),
                )
                const n = old.entries.findIndex(
                  (e, j) =>
                    JSON.stringify(e.decisionView) !==
                      JSON.stringify(
                        run.frames[j] && {
                          ...e.decisionView,
                          dice: run.frames[j].dice,
                          hand: run.frames[j].hand,
                        },
                      ) || e.chosen?.actionCase !== run.frames[j]?.action.split(":")[0],
                )
                console.log(
                  n,
                  old.entries[n]?.chosen,
                  old.entries[n]?.decisionView,
                  run.frames[n],
                  run.frames[n - 1],
                )
              }
              assert.equal(
                run.winner,
                archived.winner,
                `${t.planId} ${ref} ${seed}/${side} winner ${run.winner} vs archive ${archived.winner}`,
              )
              for (const f of run.frames) hits[k][f.ruleKey] = (hits[k][f.ruleKey] ?? 0) + 1
              runs.push(run)
            }
            const result = runs.map((r) => (r.winner === null ? "D" : r.winner === side ? "W" : "L")).join("")
            const at = first(runs[0].frames, runs[1].frames)
            assert(at || result[0] === result[1])
            const category = at ? classify(at.h, at.m) : "一致"
            const point = at ? `${at.h.method}/R${at.h.round}/seq${at.h.seq}` : "一致"
            rows[index] = {
              seed,
              side,
              ref,
              result,
              point,
              category,
              at: result[0] === result[1] ? null : at,
            }
          }
        }),
      )
      save(file, { meta, hits, rows })
    }
    if (child) continue
    assert.deepEqual(
      rows.map((r) => [r.seed, r.side, r.ref]),
      jobs.map((j) => [j.seed, j.side, refs[Math.max(0, j.i - 1)]]),
    )
    all.push(...rows)
    const losses = rows.filter((r) => r.result === "WL")
    const mechanism = (r: Row) => {
      const f = r.at!.m
      if (f.method !== "action") return r.category
      if (f.ruleKey === "intent:chongyun_field_line:global:20") return "放宽重云换人条件"
      if (f.ruleKey === "general:global:88") return "回合末调和"
      if (f.activeIntent === "post_burst_pivot") return "首轮提前进入爆发后意图"
      if (f.activeIntent === "razor_burst_window") return "雷泽爆发意图"
      return `${r.at!.h.ruleKey} → ${f.ruleKey}`
    }
    const mechanisms = (result: string) => counts(rows.filter(r => r.result === result).map(mechanism))
    const report = {
      meta,
      mechanisms: { WL: mechanisms("WL"), LW: mechanisms("LW") },
      openingAudit: meta.dirs.map((d) => openingAudit(d, rows)),
      unused: [meta.structure.h, meta.structure.m].map((s, k) =>
        Object.keys(s.rules).filter((key) => !hits[k][key]),
      ),
      byRef: refs.map((ref) => stats(rows.filter((r) => r.ref === ref))),
      total: stats(rows),
      rulePairs: counts(losses.map(({ at }) => `${at!.h.ruleKey} → ${at!.m.ruleKey}`)),
    }
    const { h, m } = meta.structure
    const [a, b] = report.openingAudit
    const cell = (s: typeof h) =>
      `${s.global}/${s.intentCount}/${s.local}/${s.intents.reduce(
        (v, i) => v + ((i as { next?: unknown[] }).next?.length ?? 0),
        0,
      )}`
    sections.push(
      `## ${meta.arm} g3：${meta.planIds.join(" → ")}`,
      `出生代训练得分 ${meta.birth.join(" → ")} / 48，差 ${meta.deltaPP.toFixed(
        2,
      )} pp。全局规则/意图/局部规则/显式转换边：${cell(h)} → ${cell(m)}。`,
      findings[meta.planIds[1]],
      ...(meta.arm === "prob-ctrl" ? ["两棵候选均将重云意图第 20 条的冰加万能骰下限从 4 降至 2，总骰下限从 5 降至 1。即使尚付不起换人后的天赋牌，也可先换人。"] : []),
      `按首次分歧的具体规则归组：${Object.entries(report.mechanisms.WL).map(([k,v])=>`${k} ${v}/${losses.length}（${(100*v/losses.length).toFixed(1)}%）`).join('、') || '无退步'}。负转胜对照：${JSON.stringify(report.mechanisms.LW)}。`,
      `归档首发次数 ${JSON.stringify(a.lead)} → ${JSON.stringify(b.lead)}；ME2 持 211041 共 ${
        b.talent
      } 次，首个行动的意图 ${JSON.stringify(b.first)}。`,
      describe(rows),
      `本样本未执行的规则数：${report.unused
        .map((x) => x.length)
        .join(" → ")}。逐条编号见 summary.json 的 unused。`,
      ...["train", "pub-a", "pub-b"].map(
        (ref, i) =>
          `${ref}：${report.byRef[i].h} → ${report.byRef[i].m} 胜 / ${report.byRef[i].n}，${JSON.stringify(
            report.byRef[i].outcomes,
          )}。`,
      ),
      ...["train", "public"].flatMap((group) => {
        const subset = losses.filter((x) => (x.ref === "train") === (group === "train"))
        const top = Object.entries(counts(subset.map((x) => x.category))).sort((a, b) => b[1] - a[1])[0]
        return top ? [example(subset.find((x) => x.category === top[0])!)] : []
      }),
      `冠军及候选源路径（相对包目录）：${meta.paths.map((x) => "`" + x + "`").join(" → ")}。`,
      `行为 ID：${meta.behaviorIds.join(" → ")}。`,
      `洞察：${meta.directions.join("；")}。`,
    )
    reports.push(report)
    console.log(meta.planIds, report.total, Date.now() - start)
  }
  if (child) return
  const total = stats(all),
    train = stats(all.filter((r) => r.ref === "train")),
    pub = stats(all.filter((r) => r.ref !== "train"))
  const seconds = (Date.now() - start) / 1000
  const summaryPath = join(out, "summary.json")
  const original =
    requestedResume && existsSync(summaryPath) ? read<{ seconds: number }>(summaryPath).seconds : seconds
  save(summaryPath, { seconds: original, lastInvocationSeconds: seconds, census, reports, total, train, pub })
  console.log({ total, train, pub, seconds })
  writeFileSync(
    join(out, "REPORT.md"),
    [
      "# ME2 同种子双座次复核" + (values.smoke ? "：小样本" : ""),
      "四棵树均来自第 3 代。训练归档中冠军合计 82/192，候选 43/192，差 −20.31 pp。冠军在两棵同臂候选中重复计入，不是独立样本。",
      "## 训练对手 train",
      describe(all.filter((r) => r.ref === "train")),
      "## 公共参照 pub-a 与 pub-b",
      describe(all.filter((r) => r.ref !== "train")),
      "## 合计",
      describe(all),
      "每对复用同一原始种子、对手和座次。比较实际 RPC 响应，包含换牌、重投骰、目标与支付，不把仅规则编号变化当成动作变化。seq 从 0 开始；下一帧为下一次己方决策，可能包含对手行动。分类描述首次可见差异，不证明单步造成终局。每局均核对归档胜者。逐树 JSON 的 rows 保存所有结果与转变局关键帧，hits 统计实际选用规则。",
      ...sections,
      "## 证据与修复",
      "两个批次四臂按首次出现且完成确认计 8、4、6、8 棵。另有 matched 两份单体写出但未参与确认。D4 训练目录按 r 轮，不是这四臂。训练合并 quick 16 与 confirm 32，公共各 32。各对手复用 E3；仅检查 E3 标签、固定范围、双座次及不同原始种子间的官方预留冲突。不打开混合池或 H，不能声称独立核验与 H 的派生交集。",
      "谱系父 ID 与 g2、g3 冠军一致。按 v3-population-operator-ports.ts:797–806 及 v3-population-operators.ts:1041–1048，映射输入含完整冠军 General。归档 transcript 记录输出而非请求，不能独立证明实际请求字节。六树均无独立 reflexRules，阶段规则为零，fallback 均为 conservative，全局预览斩杀与爆发仍在。零执行不等于恒不可达；首发时无骰、对方未选人的判断仅针对初始选人，不能外推至阵亡替补。",
      "两段都有问题。洞察提出选人时无法读取的条件；映射又将这些条件写成必要条件，或用能量为零代替爆发事件。优先在映射时只修改指定规则，保留冠军默认首发、保骰、启动牌和防守优先顺序。禁止初选使用投骰后或对方选人后字段，爆发后意图须由真实爆发标记开启。先对每处改动单独重跑同一 E3 配对，再判断因果。",
      `实机批次耗时 ${original} 秒。`,
    ].join("\n\n"),
  )
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
