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
// along with this program. If not, see <https://www.gnu.org/licenses/>.

import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  diceStratumInputOf,
  elementSetOfDeckCode,
  findCellDirs,
  generalizationInputOf,
  matchedRuleKeysOfEntries,
  playersOfMatchupPath,
  scoreOfGame,
} from "./generalization-input.js"
import { parseGeneralizationArgs, runGeneralizationCli } from "./cli/run-plan-generalization.js"
import {
  DICE_STRATUM_INPUT_SCHEMA,
  DICE_STRATUM_SCHEMA,
  computeDiceStratumShift,
  parseDiceStratumInput,
  type DiceStratumInput,
} from "./dice-stratum.js"

interface CellSpec {
  /** 格目录相对名（如 0-vs-1） */
  name: string
  perGame: Array<{ gameDir: string; seed: number; planSide: 0 | 1; winner: number | null }>
  /** gameDir → trace entries */
  traces: Record<string, Array<Record<string, unknown>>>
  /** gameDir → side1 trace entries（--side 1 用） */
  tracesSide1?: Record<string, Array<Record<string, unknown>>>
  planId?: string
  deckCodes?: [string, string]
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf-8")
}

async function makeBatch(root: string, cells: CellSpec[], pairName = "modelA__vs__modelB"): Promise<string> {
  const batchDir = join(root, pairName)
  for (const cell of cells) {
    const dir = join(batchDir, cell.name)
    await mkdir(dir, { recursive: true })
    await writeJson(join(dir, "summary.json"), {
      planId: cell.planId ?? "plan-aaaa",
      perGame: cell.perGame,
    })
    await writeJson(join(dir, "summary.side1.json"), {
      planId: "plan-bbbb",
      perGame: cell.perGame.map((g) => ({ ...g, planSide: g.planSide === 0 ? 1 : 0 })),
    })
    for (const [gameDir, entries] of Object.entries(cell.traces)) {
      await writeJson(join(dir, gameDir, "plan_trace.json"), {
        version: "PlanTraceV1",
        seed: 1,
        deckCodes: cell.deckCodes ?? ["deck-self", "deck-opp"],
        entries,
      })
    }
    for (const [gameDir, entries] of Object.entries(cell.tracesSide1 ?? {})) {
      await writeJson(join(dir, gameDir, "plan_trace.side1.json"), {
        version: "PlanTraceV1",
        seed: 1,
        deckCodes: cell.deckCodes ?? ["deck-self", "deck-opp"],
        entries,
      })
    }
  }
  return batchDir
}

const hit = (scope: "global" | "opening" | "phase", priority: number) => ({
  seq: 1,
  round: 1,
  turn: 0,
  method: "action",
  phaseId: scope === "phase" ? "desperate" : null,
  candidateCount: 2,
  matchedRule: { scope, priority, reason: "r" },
  fallbackUsed: false,
  chosen: { actionCase: "useSkill" },
})

describe("generalization-input 生产者（G1）", () => {
  it("逐局规则键 = 该局至少命中一次的键集合（同局多次命中只算一次），且不读 summary.perRuleHits", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-input-"))
    const batch = await makeBatch(root, [{
      name: "0-vs-1",
      planId: "plan-aaaa",
      perGame: [{ gameDir: "game-0001", seed: 100, planSide: 0, winner: 0 }],
      traces: {
        "game-0001": [hit("global", 5), hit("global", 5), hit("global", 5), hit("opening", 0), hit("phase", 1)],
      },
    }])
    // summary 里放一个 perRuleHits（决策点次数）——生产者必须不把它当逐局标签
    await writeJson(join(batch, "0-vs-1", "summary.json"), {
      planId: "plan-aaaa",
      perGame: [{ gameDir: "game-0001", seed: 100, planSide: 0, winner: 0 }],
      perRuleHits: { "global:5": 3, "global:99": 7 },
    })
    const { input, notes } = await generalizationInputOf([{ dir: batch, pool: "rating" }])
    expect(input.schema).toBe("plan-generalization-input/1")
    expect(input.pool).toBe("rating")
    expect(input.planId).toBe("plan-aaaa")
    expect(input.games).toHaveLength(1)
    const row = input.games[0]!
    expect(row.matchedRuleKeys).toEqual(["global:5", "opening:0", "phase:desperate:1"])
    // perRuleHits 的 global:99 没在 trace 命中过 ⇒ 不得出现
    expect(row.matchedRuleKeys).not.toContain("global:99")
    expect(row.score).toBe(1)
    expect(row.planSide).toBe(0)
    // matchup 从第一个 pair 段开始（保留 pair / env / 卡组对位三层），不因源根深浅而塌
    expect(row.matchup).toBe("modelA__vs__modelB/0-vs-1")
    expect(row.opponent).toBe("modelB")
    expect(row.seed).toBe(100)
    expect(notes.matchedRuleKeysSource).toBe("trace.entries[].matchedRule")
    expect(notes.skipped).toEqual([])
  })

  it("局分按胜方座位映射：win=1 / loss=0 / draw=0.5", () => {
    expect(scoreOfGame(0, 0)).toBe(1)
    expect(scoreOfGame(1, 0)).toBe(0)
    expect(scoreOfGame(1, 1)).toBe(1)
    expect(scoreOfGame(null, 0)).toBe(0.5)
    expect(scoreOfGame(undefined, 1)).toBe(0.5)
  })

  it("缺 trace / trace 不可解析 ⇒ 不出行并记原因（不拿 0 或空键充数）", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-input-skip-"))
    const batch = await makeBatch(root, [{
      name: "0-vs-1",
      perGame: [
        { gameDir: "game-0001", seed: 1, planSide: 0, winner: 0 },
        { gameDir: "game-0002", seed: 2, planSide: 1, winner: null },
        { gameDir: "game-0003", seed: 3, planSide: 0, winner: 1 },
      ],
      traces: { "game-0001": [hit("global", 5)] },
    }])
    // game-0002：trace 存在但 entries 缺失 ⇒ unparsable-trace；game-0003：trace 文件缺失 ⇒ missing-trace
    await writeJson(join(batch, "0-vs-1", "game-0002", "plan_trace.json"), { version: "PlanTraceV1" })
    const { input, notes } = await generalizationInputOf([{ dir: batch }])
    expect(input.games.map((row) => row.gameId)).toEqual(["modelA__vs__modelB/0-vs-1/game-0001#side0"])
    expect(notes.skipped).toEqual([
      { game: "modelA__vs__modelB/0-vs-1/game-0002", reason: "unparsable-trace", detail: "entries 缺失" },
      { game: "modelA__vs__modelB/0-vs-1/game-0003", reason: "missing-trace", detail: "plan_trace.json" },
    ])
  })

  it("--side 1 读 summary.side1.json / plan_trace.side1.json，planId 与座位来自该侧", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-input-side1-"))
    const batch = await makeBatch(root, [{
      name: "0-vs-1",
      planId: "plan-aaaa",
      perGame: [{ gameDir: "game-0001", seed: 9, planSide: 0, winner: 1 }],
      traces: { "game-0001": [hit("global", 5)] },
      tracesSide1: { "game-0001": [hit("global", 7)] },
    }])
    const side1 = await generalizationInputOf([{ dir: batch, side: 1 }])
    expect(side1.input.planId).toBe("plan-bbbb")
    expect(side1.input.games[0]!.planSide).toBe(1)
    expect(side1.input.games[0]!.score).toBe(1)
    expect(side1.input.games[0]!.matchedRuleKeys).toEqual(["global:7"])
  })

  it("seed 原样搬运（座次对局共享同 seed ⇒ 统计侧仍按 seed 簇切半）", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-input-seed-"))
    const batch = await makeBatch(root, [{
      name: "0-vs-1",
      perGame: [
        { gameDir: "game-0001", seed: 77, planSide: 0, winner: 0 },
        { gameDir: "game-0002", seed: 77, planSide: 1, winner: 1 },
      ],
      traces: { "game-0001": [hit("global", 5)], "game-0002": [hit("global", 5)] },
    }])
    const { input } = await generalizationInputOf([{ dir: batch }])
    expect(input.games.map((row) => row.seed)).toEqual([77, 77])
    expect(input.games.map((row) => row.planSide)).toEqual([0, 1])
  })
})

describe("matchup 分层边界", () => {
  it("源根指到 env 目录时 matchup 仍保留 pair/env/卡组对位三层", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-matchup-"))
    const batch = await makeBatch(root, [{
      name: "v4.0/0-vs-1",
      perGame: [{ gameDir: "game-0001", seed: 3, planSide: 0, winner: 0 }],
      traces: { "game-0001": [hit("global", 5)] },
    }])
    const { input } = await generalizationInputOf([{ dir: batch }])
    expect(input.games[0]!.matchup).toBe("modelA__vs__modelB/v4.0/0-vs-1")
    expect(input.games[0]!.opponent).toBe("modelB")
  })
})

describe("generalization-input 生产者（G4）", () => {
  const rerollEntry = (dice: string[]) => ({
    seq: 2,
    round: 0,
    turn: 0,
    method: "rerollDice",
    phaseId: null,
    candidateCount: 8,
    matchedRule: null,
    fallbackUsed: false,
    chosen: { actionCase: "rerollDice" },
    decisionView: { dice },
  })
  const actionEntry = (dice: string[]) => ({
    seq: 1,
    round: 0,
    turn: 0,
    method: "action",
    phaseId: null,
    candidateCount: 3,
    matchedRule: null,
    fallbackUsed: true,
    chosen: { actionCase: "useSkill" },
    decisionView: { dice },
  })

  it("initialDice 取首个 rerollDice 的决策前快照（不是更早 action 的骰面、也不是决策后状态）", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-dice-"))
    const batch = await makeBatch(root, [{
      name: "0-vs-1",
      planId: "plan-aaaa",
      deckCodes: ["deck-self", "deck-opp"],
      perGame: [{ gameDir: "game-0001", seed: 5, planSide: 0, winner: 0 }],
      traces: { "game-0001": [actionEntry(["pyro", "pyro"]), rerollEntry(["pyro", "omni", "hydro"])] },
    }])
    const { input, notes } = await diceStratumInputOf(
      [{ dir: batch, side: 0 }],
      [{ dir: batch, side: 0 }],
      {
        decodeDeck: () => ({ characters: [1101, 1201] }),
        elementOf: (id) => (id === 1101 ? "pyro" : id === 1201 ? "hydro" : undefined),
      },
    )
    expect(input.ratingGames).toHaveLength(1)
    const row = input.ratingGames[0]!
    expect(row.initialDice).toEqual(["pyro", "omni", "hydro"])
    expect(row.elementSet).toEqual(["hydro", "pyro"])
    expect(row.score).toBe(1)
    expect(input.evidenceGames).toHaveLength(1)
    expect(notes.elementSetSource).toBe("deck.defid-encoding")
  })

  it("无 decisionView.dice ⇒ 不出行并记 no-initial-dice；元素解不出 ⇒ no-element-set", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-dice-skip-"))
    const batch = await makeBatch(root, [{
      name: "0-vs-1",
      perGame: [
        { gameDir: "game-0001", seed: 1, planSide: 0, winner: 0 },
        { gameDir: "game-0002", seed: 2, planSide: 0, winner: 0 },
      ],
      traces: {
        "game-0001": [{ ...rerollEntry(["pyro"]), decisionView: {} }],
        "game-0002": [rerollEntry(["pyro"])],
      },
      deckCodes: ["deck-self", "deck-opp"],
    }])
    const { input, notes } = await diceStratumInputOf([{ dir: batch }], [], { decodeDeck: () => null })
    expect(input.ratingGames).toHaveLength(0)
    expect(input.evidenceGames).toHaveLength(0)
    expect(notes.skipped.map((s) => s.reason)).toEqual(["no-initial-dice", "no-element-set"])
  })

  it("证据池与评级池分开产出（evidence 只判 seen，不混进 ratingGames）", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-dice-pools-"))
    const ratingBatch = await makeBatch(join(root, "rating"), [{
      name: "0-vs-1",
      perGame: [{ gameDir: "game-0001", seed: 1, planSide: 0, winner: 0 }],
      traces: { "game-0001": [rerollEntry(["pyro", "omni"])] },
      deckCodes: ["deck-self", "deck-opp"],
    }], "modelA__vs__modelB")
    const evidenceBatch = await makeBatch(join(root, "evidence"), [{
      name: "0-vs-1",
      perGame: [{ gameDir: "game-0001", seed: 2, planSide: 0, winner: 1 }],
      traces: { "game-0001": [rerollEntry(["hydro", "omni"])] },
      deckCodes: ["deck-self", "deck-opp"],
    }], "modelA__vs__modelB")
    const { input } = await diceStratumInputOf(
      [{ dir: ratingBatch }],
      [{ dir: evidenceBatch }],
      { decodeDeck: () => ({ characters: [1101] }), elementOf: () => "pyro" },
    )
    expect(input.ratingGames.map((row) => row.seed)).toEqual([1])
    expect(input.evidenceGames.map((row) => row.seed)).toEqual([2])
  })
})

describe("生产者辅助（纯函数）", () => {
  it("matchedRuleKeysOfEntries：去重 + 升序；phase 键带 phaseId", () => {
    expect(matchedRuleKeysOfEntries([
      hit("global", 9), hit("global", 5), hit("global", 5), hit("phase", 3),
    ])).toEqual(["global:5", "global:9", "phase:desperate:3"])
    expect(matchedRuleKeysOfEntries([{ method: "action", matchedRule: null }, { method: "action" }])).toEqual([])
  })

  it("elementSetOfDeckCode：注入 decoder/elementOf，解不出即空表（不猜）", () => {
    expect(elementSetOfDeckCode("d", () => ({ characters: [1101, 1201, 1301] }), (id) => (id === 1101 ? "pyro" : id === 1201 ? "hydro" : undefined)))
      .toEqual(["hydro", "pyro"])
    expect(elementSetOfDeckCode("d", () => null)).toEqual([])
    expect(elementSetOfDeckCode("d", () => ({ characters: [] }))).toEqual([])
  })

  it("playersOfMatchupPath：从 A__vs__B 段取本侧与对手", () => {
    expect(playersOfMatchupPath("deepseek@r0__vs__glm@r0/v4.0/0-vs-1")).toEqual({ plan: "deepseek@r0", opponent: "glm@r0" })
    expect(playersOfMatchupPath("no-pair-here/0-vs-1")).toBe(null)
  })

  it("findCellDirs：只认含 summary.json 的目录，跳过 game-* 与隐藏目录", async () => {
    const root = await mkdtemp(join(tmpdir(), "gen-cells-"))
    await writeJson(join(root, "pair", "cell", "summary.json"), { perGame: [] })
    await mkdir(join(root, "pair", "cell", "game-0001"), { recursive: true })
    await mkdir(join(root, ".hidden"), { recursive: true })
    const dirs = await findCellDirs(root)
    expect(dirs).toEqual([join(root, "pair", "cell")])
  })
})

describe("plan:generalization CLI 参数", () => {
  it("g1 缺省值 + 目录收集", () => {
    const args = parseGeneralizationArgs(["--readout", "g1", "out/a", "out/b", "--out", "r.json", "--side", "1", "--pool", "rating"])
    expect(args.dirs).toEqual(["out/a", "out/b"])
    expect(args.out).toBe("r.json")
    expect(args.side).toBe(1)
    expect(args.pool).toBe("rating")
    expect(args.minMatchedPerHalf).toBe(8)
    expect(args.readout).toBe("g1")
  })

  it("g4 必须给 --evidence；未知参数与非法数值报错", () => {
    expect(() => parseGeneralizationArgs(["--readout", "g4", "rating"])).toThrow(/--evidence/)
    const args = parseGeneralizationArgs(["--readout", "g4", "rating", "--evidence", "ev", "--min-games-per-arm", "12"])
    expect(args.evidenceDirs).toEqual(["ev"])
    expect(args.minGamesPerArm).toBe(12)
    expect(() => parseGeneralizationArgs(["--readout", "g9", "x"])).toThrow(/--readout/)
    expect(() => parseGeneralizationArgs(["x", "--unknown"])).toThrow(/未知参数/)
    expect(() => parseGeneralizationArgs(["--replicates", "abc", "x"])).toThrow(/--replicates/)
    expect(() => parseGeneralizationArgs([])).toThrow(/用法/)
    // 口径：G1 生产路径必须显式声明池，且只接受 rating|heldout
    expect(() => parseGeneralizationArgs(["--readout", "g1", "batch"])).toThrow(/--pool/)
    expect(() => parseGeneralizationArgs(["--readout", "g1", "batch", "--pool", "evidence"])).toThrow(/rating|heldout/)
  })

  it("--input 可直接读旁档（跳过生产，位置参数可省）", () => {
    const args = parseGeneralizationArgs(["--input", "side.json", "--out", "r.json"])
    expect(args.input).toBe("side.json")
    expect(args.dirs).toEqual([])
  })
})

// ── G4 输入旁档 roundtrip（t33）：producer → 写盘 → --input 解析 → compute ─────────
// 早前生产者写 `plan-dice-stratum-input/1`、parser 只认 `plan-dice-stratum/1` ⇒ `--input` 复算被误拒。
describe("G4 输入旁档 roundtrip（schema 统一后）", () => {
  const reroll = (dice: string[]) => ({
    seq: 2, round: 0, turn: 0, method: "rerollDice", phaseId: null, candidateCount: 8,
    matchedRule: null, fallbackUsed: false, chosen: { actionCase: "rerollDice" }, decisionView: { dice },
  })

  async function produceG4(): Promise<{ input: DiceStratumInput; dir: string }> {
    const root = await mkdtemp(join(tmpdir(), "gen-g4-roundtrip-"))
    const batch = await makeBatch(root, [{
      name: "0-vs-1",
      planId: "plan-rt",
      deckCodes: ["deck-self", "deck-opp"],
      perGame: [
        { gameDir: "game-0001", seed: 11, planSide: 0, winner: 0 },
        { gameDir: "game-0002", seed: 12, planSide: 1, winner: 1 },
      ],
      traces: {
        "game-0001": [reroll(["pyro", "omni"])],
        "game-0002": [reroll(["hydro", "hydro", "omni"])],
      },
    }])
    const produced = await diceStratumInputOf([{ dir: batch }], [{ dir: batch }], {
      decodeDeck: () => ({ characters: [1101, 1201] }),
      elementOf: (id) => (id === 1101 ? "pyro" : id === 1201 ? "hydro" : undefined),
    })
    return { input: produced.input, dir: root }
  }

  it("生产者写出的 input 自带规范 schema；JSON 往返后 parser 接受且行不丢字段", async () => {
    const { input } = await produceG4()
    expect(input.schema).toBe(DICE_STRATUM_INPUT_SCHEMA)
    // 真实往返：序列化 → 反序列化（= CLI 读旁档的方式）
    const parsed = parseDiceStratumInput(JSON.parse(JSON.stringify(input)))
    expect(parsed.errors).toEqual([])
    expect(parsed.input).not.toBe(null)
    const round = parsed.input!
    expect(round.ratingGames).toHaveLength(input.ratingGames.length)
    expect(round.evidenceGames).toHaveLength(input.evidenceGames.length)
    expect(round.ratingGames[0]).toEqual(input.ratingGames[0])
    expect(round.planId).toBe("plan-rt")
  })

  it("解析后的输入可直接 compute，且报告 schema 仍是 plan-dice-stratum/1（职责分离）", async () => {
    const { input } = await produceG4()
    const parsed = parseDiceStratumInput(JSON.parse(JSON.stringify(input)))
    const report = computeDiceStratumShift(parsed.input!, { minGamesPerArm: 1 })
    expect(report.schema).toBe(DICE_STRATUM_SCHEMA)
    expect(report.units.length).toBeGreaterThan(0)
    // 报告侧把输入规模落在 report.input 下（不是顶层 ratingGames）——职责分离的体现
    expect(report.input.ratingGames).toBe(parsed.input!.ratingGames.length)
  })

  it("legacy sidecar（schema=plan-dice-stratum/1）仍可读；未知 schema 报错并点名规范值", async () => {
    const { input } = await produceG4()
    const legacy = parseDiceStratumInput({ ...input, schema: DICE_STRATUM_SCHEMA })
    expect(legacy.errors).toEqual([])
    expect(legacy.input!.ratingGames).toHaveLength(input.ratingGames.length)
    const wrong = parseDiceStratumInput({ ...input, schema: "plan-dice-stratum/2" })
    expect(wrong.input).toBe(null)
    expect(wrong.errors.join("; ")).toContain(DICE_STRATUM_INPUT_SCHEMA)
  })

  it("CLI --input 端到端：读旁档 → compute → 写报告与（再带 schema 的）输入旁档", async () => {
    const { input, dir } = await produceG4()
    const sidecar = join(dir, "g4.input.json")
    await writeFile(sidecar, JSON.stringify(input, null, 2) + "\n", "utf-8")
    const out = join(dir, "g4-report.json")
    const code = await runGeneralizationCli(["--readout", "g4", "--input", sidecar, "--out", out])
    expect(code).toBe(0)
    const report = JSON.parse(await readFile(out, "utf-8")) as { schema: string; units: unknown[] }
    expect(report.schema).toBe(DICE_STRATUM_SCHEMA)
    expect(report.units.length).toBeGreaterThan(0)
    // CLI 回写输入旁档时保持规范 schema（--input 路径 parser 会剥掉 schema，CLI 负责补回）
    const rewritten = JSON.parse(await readFile(join(dir, "g4-report.input.json"), "utf-8")) as { schema: string }
    expect(rewritten.schema).toBe(DICE_STRATUM_INPUT_SCHEMA)
  })
})
