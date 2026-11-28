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

/**
 * plan:gate（CLI）单测：参数解析 / 批跑 config 生成 / 目录与相对路径 →
 * **端到端冒烟**（真实引擎、极少局数 games=2：两批各 2 局）+ 退出码契约 + fail-fast 守卫。
 *
 * 端到端部分临时构造：两个最小合法计划（base/revised，planId 由 computePlanId 内容寻址）
 * + 一个合成的证据 run 目录（summary.json / plan.side0.json / plan.side1.json），
 * 全部落在 OS 临时目录并清理；不读 output/、不联网、无 LLM。
 */

import { describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, type DeckConfig, type Version } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { exitCodeOf, type PlanGateReport } from "../plan-gate.js"
import { computePlanId } from "../validate.js"
import {
  PLAN_GATE_USAGE,
  gateBatchConfigOf,
  gateRunDirNameOf,
  parsePlanGateArgs,
  readEvidenceArtifacts,
  relativePosixPath,
  runPlanGate,
  runPlanGateCli,
} from "./run-plan-gate.js"

// ── 最小计划 fixture（与 batch-runner-version.test.ts 同形）────────────

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

interface PlanFixtureOptions {
  deckCode: string
  activeDefId: number
  opponentDeckCode: string
  rules: GamePlanV1["rules"]
  gameVersion?: Version
}

function makePlan(o: PlanFixtureOptions): GamePlanV1 {
  const plan: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "placeholder",
    parentPlanId: null,
    createdAt: "2026-08-22T00:00:00.000Z",
    author: "manual",
    context: {
      deckCode: o.deckCode,
      opponent: { kind: "known_deck", deckCode: o.opponentDeckCode },
      ...(o.gameVersion !== undefined ? { gameVersion: o.gameVersion } : {}),
    },
    predictions: {
      winRateEstimate: 0.5,
      expectedRounds: 6,
      confidence: 0.5,
      keyThreats: ["测试威胁"],
    },
    opening: {
      chooseActive: [{ characterDefId: o.activeDefId, reason: "首发一号位" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "保留火骰与万能" }],
    },
    phases: [],
    rules: o.rules,
    fallback: { policy: "conservative" },
  }
  // 内容寻址（planId 参与"零修订"守卫：base/revised 必须不同 planId）
  plan.planId = computePlanId(plan)
  return plan
}

/** base：骰尽结束回合 */
function basePlanFixtures(): GamePlanV1 {
  return makePlan({
    deckCode: DECK0,
    activeDefId: deck0.characters[0]!,
    opponentDeckCode: DECK1,
    rules: [
      {
        priority: 90,
        when: [{ field: "dice.total", op: "<=", value: 2 }],
        then: { action_case: "declareEnd" },
        reason: "骰尽结束回合",
      },
    ],
  })
}

/** revised：多一条更早收手的规则（内容不同 ⇒ planId 不同） */
function revisedPlanFixtures(): GamePlanV1 {
  return makePlan({
    deckCode: DECK0,
    activeDefId: deck0.characters[0]!,
    opponentDeckCode: DECK1,
    rules: [
      {
        priority: 90,
        when: [{ field: "dice.total", op: "<=", value: 2 }],
        then: { action_case: "declareEnd" },
        reason: "骰尽结束回合",
      },
      {
        priority: 80,
        when: [{ field: "dice.total", op: "<=", value: 4 }],
        then: { action_case: "declareEnd" },
        reason: "修订：更早收手（保留骰子）",
      },
    ],
  })
}

function opponentPlanFixture(): GamePlanV1 {
  return makePlan({
    deckCode: DECK1,
    activeDefId: deck1.characters[0]!,
    opponentDeckCode: DECK1,
    rules: [
      {
        priority: 80,
        when: [{ field: "dice.total", op: "<=", value: 3 }],
        then: { action_case: "declareEnd" },
        reason: "对手基线：骰尽结束回合",
      },
    ],
  })
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

/**
 * 合成证据 run 目录（plan:batch 产物形态的**最小可读子集**）：
 * summary.json（side0 口径：planId/seedBase/games/alternateFirstPlayer/gameVersion/perGame）
 * + plan.side0.json（base）+ plan.side1.json（对手计划）。
 */
function makeEvidenceRunDir(root: string, o: {
  base: GamePlanV1
  opponent: GamePlanV1
  seedBase: number
  games: number
  gameVersion?: string
  planIdOverride?: string
}): string {
  const dir = join(root, "evidence-run")
  mkdirSync(dir, { recursive: true })
  writeJson(join(dir, "summary.json"), {
    planId: o.planIdOverride ?? o.base.planId,
    gameVersion: o.gameVersion ?? CURRENT_VERSION,
    games: o.games,
    seedBase: o.seedBase,
    alternateFirstPlayer: true,
    wins: 1,
    losses: 1,
    draws: 0,
    perGame: Array.from({ length: o.games }, (_, i) => ({
      gameDir: `game-${String(i + 1).padStart(4, "0")}`,
      seed: o.seedBase + i,
      planSide: i % 2 === 1 ? 1 : 0,
      winner: i % 2 === 1 ? 1 : 0,
      rounds: 6,
    })),
  })
  writeJson(join(dir, "plan.side0.json"), o.base)
  writeJson(join(dir, "plan.side1.json"), o.opponent)
  return dir
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf-8")) as T
}

// ── 参数解析 ──────────────────────────────────────────────────────────

describe("plan:gate 参数解析", () => {
  const REQUIRED = ["--base", "/p/base.json", "--revised", "/p/rev.json", "--run-dir", "/r/1", "--games", "4", "--seed-base", "9101", "--out", "out/gate"]

  it("最小可用命令行 + 缺省旋钮", () => {
    const args = parsePlanGateArgs(REQUIRED)
    expect(args.basePlanFile).toBe("/p/base.json")
    expect(args.revisedPlanFile).toBe("/p/rev.json")
    expect(args.runDir).toBe("/r/1")
    expect(args.games).toBe(4)
    expect(args.seedBase).toBe(9101)
    expect(args.outDir).toBe("out/gate")
    expect(args.alpha).toBe(0.05)
    expect(args.minEffect).toBe(0)
    expect(args.concurrency).toBe(4)
    expect(args.traceSignatures).toBe("lean")
    expect(args.side).toBeNull()
    expect(args.opponentDeckCode).toBeNull()
    expect(args.gameVersion).toBeNull()
    expect(args.force).toBe(false)
    expect(args.allowOpponentMismatch).toBe(false)
    expect(args.stall).toEqual({ drawRateThreshold: 0.5, roundCapRatio: 0.9, maxRounds: 15 })
    // E2：缺省 = **固定** --games 模式（不启用自适应预算）
    expect(args.gamesMax).toBeNull()
    expect(args.gamesStep).toBeNull()
  })

  it("E2 自适应预算：--games-max 开启、--games-step 可选；与固定 --games 是两个量", () => {
    const adaptive = parsePlanGateArgs([...REQUIRED, "--games-max", "60", "--games-step", "20"])
    expect(adaptive.games).toBe(4) // 固定批量仍是 4（首轮）
    expect(adaptive.gamesMax).toBe(60) // 上限
    expect(adaptive.gamesStep).toBe(20) // 每轮增量
    // 只给 --games-max（step 缺省 ⇒ 由 CLI 用 --games 兜底，这里是 null 表示未显式给）
    const onlyMax = parsePlanGateArgs([...REQUIRED, "--games-max", "40"])
    expect(onlyMax.gamesMax).toBe(40)
    expect(onlyMax.gamesStep).toBeNull()
  })

  it("E2 自适应预算：--games-max 必须 > --games；--games-step 只能与 --games-max 同用", () => {
    expect(() => parsePlanGateArgs([...REQUIRED, "--games-max", "4"])).toThrow(/--games-max 必须 > --games/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--games-max", "2"])).toThrow(/--games-max 必须 > --games/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--games-step", "8"])).toThrow(/--games-step 只在自适应模式/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--games-max", "abc"])).toThrow(/--games-max 需为正整数/)
  })

  it("全旋钮解析（side / opponent-deck / game-version / alpha / min-effect / concurrency / trace / force）", () => {
    const args = parsePlanGateArgs([
      ...REQUIRED,
      "--side", "1", "--opponent-deck", "DECK-X", "--game-version", "v4.8.0",
      "--alpha", "0.01", "--min-effect", "0.03", "--concurrency", "2",
      "--trace-signatures", "full", "--force", "--allow-opponent-mismatch",
    ])
    expect(args.side).toBe(1)
    expect(args.opponentDeckCode).toBe("DECK-X")
    expect(args.gameVersion).toBe("v4.8.0")
    expect(args.alpha).toBeCloseTo(0.01, 12)
    expect(args.minEffect).toBeCloseTo(0.03, 12)
    expect(args.concurrency).toBe(2)
    expect(args.traceSignatures).toBe("full")
    expect(args.force).toBe(true)
    expect(args.allowOpponentMismatch).toBe(true)
  })

  it("--run-dir 与 --opponent-deck 至少给一个（对局一致性口径）", () => {
    const withoutRunDir = ["--base", "/p/base.json", "--revised", "/p/rev.json", "--games", "4", "--seed-base", "1", "--out", "o"]
    expect(() => parsePlanGateArgs(withoutRunDir)).toThrow(/至少给一个/)
    const explicit = parsePlanGateArgs([...withoutRunDir, "--opponent-deck", "DECK-Y", "--side", "0"])
    expect(explicit.runDir).toBeNull()
    expect(explicit.opponentDeckCode).toBe("DECK-Y")
    expect(explicit.side).toBe(0)
  })

  it("必需项缺失 / 非法值 ⇒ 抛错并带用法", () => {
    expect(() => parsePlanGateArgs(["--revised", "/p/r.json", "--run-dir", "/r", "--games", "4", "--seed-base", "1", "--out", "o"]))
      .toThrow(/--base/)
    expect(() => parsePlanGateArgs(["--base", "/p/b.json", "--run-dir", "/r", "--games", "4", "--seed-base", "1", "--out", "o"]))
      .toThrow(/--revised/)
    expect(() => parsePlanGateArgs(["--base", "/p/b.json", "--revised", "/p/r.json", "--run-dir", "/r", "--seed-base", "1", "--out", "o"]))
      .toThrow(/--games/)
    expect(() => parsePlanGateArgs(["--base", "/p/b.json", "--revised", "/p/r.json", "--run-dir", "/r", "--games", "4", "--out", "o"]))
      .toThrow(/--seed-base/)
    expect(() => parsePlanGateArgs(["--base", "/p/b.json", "--revised", "/p/r.json", "--run-dir", "/r", "--games", "4", "--seed-base", "1"]))
      .toThrow(/--out/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--games", "0"])).toThrow(/--games/)
    expect(() => parsePlanGateArgs(["--base", "/p/b.json", "--revised", "/p/r.json", "--run-dir", "/r", "--games", "4", "--seed-base", "1.5", "--out", "o"]))
      .toThrow(/--seed-base/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--side", "2"])).toThrow(/--side 需为 0\|1/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--alpha", "0"])).toThrow(/--alpha/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--alpha", "1"])).toThrow(/--alpha/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--min-effect", "-0.1"])).toThrow(/--min-effect/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--concurrency", "-1"])).toThrow(/--concurrency/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--trace-signatures", "x"])).toThrow(/full\|lean/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--nope"])).toThrow(/未知参数/)
    expect(() => parsePlanGateArgs([...REQUIRED, "stray"])).toThrow(/多余的位置参数/)
    expect(() => parsePlanGateArgs([...REQUIRED, "--base"])).toThrow(/需要参数/)
  })

  it("-- 被过滤（pnpm run 会传）", () => {
    const args = parsePlanGateArgs(["--", ...REQUIRED])
    expect(args.games).toBe(4)
    expect(args.seedBase).toBe(9101)
  })

  it("用法文案覆盖退出码与对局一致性口径", () => {
    expect(PLAN_GATE_USAGE).toContain("adopt=0 / reject=1 / inconclusive=2")
    expect(PLAN_GATE_USAGE).toContain("--min-effect")
    expect(PLAN_GATE_USAGE).toContain("逐种子配对")
  })
})

// ── config / 目录 / 相对路径 ──────────────────────────────────────────

describe("plan:gate 批跑 config 与目录命名", () => {
  it("对手为计划型：config 形状与 plan:batch 兼容（alternateFirstPlayer 恒 true）", () => {
    const cfg = gateBatchConfigOf({
      planFile: "D:/p/base.json",
      opponentPlanFile: "D:/r/plan.side1.json",
      opponentDeckCode: "DECK1",
      games: 2,
      seedBase: 9101,
      concurrency: 2,
      outDir: "D:\\out\\runs\\base",
      gameVersion: "v6.6.0",
      traceSignatures: "lean",
      force: true,
    })
    expect(cfg).toEqual({
      planFile: "D:/p/base.json",
      opponent: { type: "plan", planFile: "D:/r/plan.side1.json" },
      opponentDeckCode: "DECK1",
      games: 2,
      seedBase: 9101,
      alternateFirstPlayer: true,
      concurrency: 2,
      outDir: "D:/out/runs/base",
      gameVersion: "v6.6.0",
      traceSignatures: "lean",
      force: true,
    })
  })

  it("对手回落 baseline：config 的 opponent = {type:baseline}（无 planFile）", () => {
    const cfg = gateBatchConfigOf({
      planFile: "D:/p/base.json",
      opponentPlanFile: null,
      opponentDeckCode: "DECK-Y",
      games: 4,
      seedBase: 1,
      concurrency: 1,
      outDir: "D:/out/runs/revised",
      gameVersion: "v6.6.0",
      traceSignatures: "full",
    })
    expect(cfg.opponent).toEqual({ type: "baseline" })
    expect(cfg.force).toBeUndefined()
  })

  it("目录名确定性 + --out 内相对路径恒正斜杠", () => {
    expect(gateRunDirNameOf("base")).toBe("base")
    expect(gateRunDirNameOf("revised")).toBe("revised")
    expect(relativePosixPath("D:\\out", "D:\\out\\runs\\base")).toBe("runs/base")
    expect(relativePosixPath("/out", "/out/configs/base.json")).toBe("configs/base.json")
  })
})

// ── 证据 run 目录读取 ─────────────────────────────────────────────────

describe("plan:gate 证据 run 目录读取", () => {
  it("缺文件 ⇒ 各槽 null（不抛；由推导层报缺什么）", async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-gate-read-"))
    try {
      const artifacts = await readEvidenceArtifacts(join(root, "nope"))
      expect(artifacts.summary).toBeNull()
      expect(artifacts.summarySide1).toBeNull()
      expect(artifacts.planSide0).toBeNull()
      expect(artifacts.planSide1).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ── 端到端冒烟（真实引擎；games=2）────────────────────────────────────

describe("plan:gate 端到端冒烟（真实引擎，games=2）", () => {
  const SEED_BASE = 9101
  const GAMES = 2

  it("跑通两批 ⇒ 两产物落盘、逐种子配对、退出码与裁决一致", async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-gate-e2e-"))
    try {
      const base = basePlanFixtures()
      const revised = revisedPlanFixtures()
      expect(base.planId).not.toBe(revised.planId)
      const baseFile = join(root, "base.json")
      const revisedFile = join(root, "revised.json")
      writeJson(baseFile, base)
      writeJson(revisedFile, revised)
      const evidenceDir = makeEvidenceRunDir(root, {
        base,
        opponent: opponentPlanFixture(),
        seedBase: SEED_BASE,
        games: GAMES,
      })
      const outDir = join(root, "out")

      const code = await runPlanGateCli([
        "--base", baseFile, "--revised", revisedFile, "--run-dir", evidenceDir,
        "--games", String(GAMES), "--seed-base", String(SEED_BASE), "--out", outDir,
        "--concurrency", "2",
      ])

      // 产物两文件落盘
      const reportPath = join(outDir, "gate-report.json")
      const mdPath = join(outDir, "report.md")
      expect(existsSync(reportPath)).toBe(true)
      expect(existsSync(mdPath)).toBe(true)
      const report = await readJson<PlanGateReport>(reportPath)
      expect(report.version).toBe("PlanGateV1")
      // 退出码契约：返回码 = 报告 exitCode = verdict 映射值
      expect(code).toBe(report.exitCode)
      expect(code).toBe(exitCodeOf(report.verdict))
      // 采纳开关映射（实用档 2026-09-18）：reject/no-op/守卫 inconclusive 阻止；adopt 与普通 inconclusive 放行
      expect(report.adoptionBlocked).toBe(
        report.verdict === "reject" || report.verdict === "no-op" || report.verdictGuard !== null,
      )
      // 对局一致性：证据推导
      expect(report.evidence.side).toBe(0)
      expect(report.evidence.sideSource).toBe("run-dir")
      expect(report.evidence.opponentKind).toBe("plan")
      expect(report.evidence.opponentDeckCode).toBe(DECK1)
      expect(report.evidence.evidence.seedBase).toBe(SEED_BASE)
      expect(report.evidence.errors).toEqual([])
      expect(report.params.gameVersion).toBe(CURRENT_VERSION)
      expect(report.params.opponentDeckCode).toBe(DECK1)
      // 逐种子配对（alternateFirstPlayer：i=0 → side 0，i=1 → side 1）
      expect(report.pairs.map((p) => p.seed)).toEqual([SEED_BASE, SEED_BASE + 1])
      expect(report.pairs.map((p) => p.planSide)).toEqual([0, 1])
      expect(report.plans.base.computedPlanId).toMatch(/^[0-9a-f]{12}$/)
      expect(report.plans.base.computedPlanId).toBe(computePlanId(base))
      expect(report.plans.revised.computedPlanId).not.toBe(report.plans.base.computedPlanId)
      expect(report.paired.n).toBe(GAMES)
      expect(report.pairs.every((p) => [1, 0.5, 0, -0.5, -1].includes(p.diff))).toBe(true)
      // 两批 run 目录相对路径 + 目录真实存在（summary 已落盘）
      expect(report.runs.base).toBe("runs/base")
      expect(report.runs.revised).toBe("runs/revised")
      expect(report.runs.mainPlanOf).toBe("gate-plan")
      expect(existsSync(join(outDir, "runs/base", "summary.json"))).toBe(true)
      expect(existsSync(join(outDir, "runs/revised", "summary.json"))).toBe(true)
      expect(existsSync(join(evidenceDir, "plan.side1.json"))).toBe(true)
      // 读数复用 protocol-v3 口径（0.5 记分 / ΔWR / drawRate / stall）
      expect(report.readings.base.slots).toBe(GAMES)
      expect(report.readings.revised.slots).toBe(GAMES)
      expect(report.readings.pooledStall.stall).toBeTypeOf("boolean")
      // 可复跑的 config（plan:batch 直接吃）
      const cfg = await readJson<{ opponent: { type: string; planFile?: string }; games: number; seedBase: number; alternateFirstPlayer: boolean; outDir: string }>(
        join(outDir, "configs/revised.json"),
      )
      expect(cfg.opponent.type).toBe("plan")
      expect(cfg.opponent.planFile).toBe(join(evidenceDir, "plan.side1.json").replace(/\\/g, "/"))
      expect(cfg.games).toBe(GAMES)
      expect(cfg.seedBase).toBe(SEED_BASE)
      expect(cfg.alternateFirstPlayer).toBe(true)
      expect(cfg.outDir.includes("\\")).toBe(false)
      // report.md 与 JSON 同源
      const md = await readFile(mdPath, "utf-8")
      expect(md).toContain("# plan:gate 报告")
      expect(md).toContain(`- 侧别 side = 0（来源 run-dir）`)
      expect(md).toContain(`## 结论：`)
      expect(md).toContain(`n = ${GAMES} 对`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 180000)

  it("零修订（base 与 revised planId 相同）⇒ no-op + exit=1，且不跑局（runs 为空）", async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-gate-noop-"))
    try {
      const base = basePlanFixtures()
      const revisedCopy = basePlanFixtures()
      expect(revisedCopy.planId).toBe(base.planId)
      const baseFile = join(root, "base.json")
      const revisedFile = join(root, "revised.json")
      writeJson(baseFile, base)
      writeJson(revisedFile, revisedCopy)
      const evidenceDir = makeEvidenceRunDir(root, {
        base,
        opponent: opponentPlanFixture(),
        seedBase: SEED_BASE,
        games: GAMES,
      })
      const outDir = join(root, "out")
      const code = await runPlanGateCli([
        "--base", baseFile, "--revised", revisedFile, "--run-dir", evidenceDir,
        "--games", String(GAMES), "--seed-base", String(SEED_BASE), "--out", outDir,
      ])
      expect(code).toBe(1)
      const report = await readJson<PlanGateReport>(join(outDir, "gate-report.json"))
      expect(report.verdict).toBe("no-op")
      expect(report.exitCode).toBe(1)
      expect(report.adoptionBlocked).toBe(true)
      expect(report.verdictGuard).toBe("no-op")
      expect(report.pairs).toEqual([])
      expect(report.runs.base).toBeNull()
      expect(report.runs.revised).toBeNull()
      expect(existsSync(join(outDir, "runs/base", "summary.json"))).toBe(false)
      expect(existsSync(join(outDir, "report.md"))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 180000)

  it("只改 planId 字段而决策树不变 ⇒ 仍判零修订（内容寻址 id 相同）⇒ no-op + exit=1", async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-gate-content-noop-"))
    try {
      const base = basePlanFixtures()
      const revisedSameTree: GamePlanV1 = { ...base, planId: "renamed-plan1" }
      expect(computePlanId(revisedSameTree)).toBe(computePlanId(base))
      const baseFile = join(root, "base.json")
      const revisedFile = join(root, "revised.json")
      writeJson(baseFile, base)
      writeJson(revisedFile, revisedSameTree)
      const evidenceDir = makeEvidenceRunDir(root, {
        base,
        opponent: opponentPlanFixture(),
        seedBase: SEED_BASE,
        games: GAMES,
      })
      const outDir = join(root, "out")
      const code = await runPlanGateCli([
        "--base", baseFile, "--revised", revisedFile, "--run-dir", evidenceDir,
        "--games", String(GAMES), "--seed-base", String(SEED_BASE), "--out", outDir,
      ])
      expect(code).toBe(1)
      const report = await readJson<PlanGateReport>(join(outDir, "gate-report.json"))
      expect(report.verdict).toBe("no-op")
      expect(report.warnings.join("\n")).toMatch(/内容寻址 id 相同/)
      expect(existsSync(join(outDir, "runs/base", "summary.json"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)

  it("断言保卫：证据目录读不出对手牌表/side ⇒ fail-fast（不落产物）", async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-gate-failfast-"))
    try {
      const base = basePlanFixtures()
      const baseFile = join(root, "base.json")
      writeJson(baseFile, base)
      const revisedFile = join(root, "revised.json")
      writeJson(revisedFile, revisedPlanFixtures())
      const emptyEvidence = join(root, "empty-evidence")
      mkdirSync(emptyEvidence, { recursive: true })
      const outDir = join(root, "out")
      await expect(runPlanGate({
        basePlanFile: baseFile,
        revisedPlanFile: revisedFile,
        runDir: emptyEvidence,
        games: GAMES,
        seedBase: SEED_BASE,
        outDir,
        opponentDeckCode: null,
        side: null,
        gameVersion: null,
        alpha: 0.05,
        minEffect: 0,
        concurrency: 1,
        traceSignatures: "lean",
        force: false,
        allowOpponentMismatch: false,
        stall: { drawRateThreshold: 0.5, roundCapRatio: 0.9, maxRounds: 15 },
      })).rejects.toThrow(/缺 summary.json/)
      // 配置错 ⇒ 一个字节都不写（目录都不建）
      expect(existsSync(outDir)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)

  it("版本断言：计划声明版本与证据 run 的 gameVersion 冲突 ⇒ fail-fast（--force 同 plan:batch 口径）", async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-gate-version-"))
    try {
      const base = makePlan({
        deckCode: DECK0,
        activeDefId: deck0.characters[0]!,
        opponentDeckCode: DECK1,
        rules: basePlanFixtures().rules,
        gameVersion: "v6.5.0",
      })
      const baseFile = join(root, "base.json")
      writeJson(baseFile, base)
      const revisedFile = join(root, "revised.json")
      writeJson(revisedFile, makePlan({
        deckCode: DECK0,
        activeDefId: deck0.characters[0]!,
        opponentDeckCode: DECK1,
        rules: revisedPlanFixtures().rules,
        gameVersion: "v6.5.0",
      }))
      const evidenceDir = makeEvidenceRunDir(root, {
        base,
        opponent: opponentPlanFixture(),
        seedBase: SEED_BASE,
        games: GAMES,
        gameVersion: "v6.3.0",
      })
      await expect(runPlanGateCli([
        "--base", baseFile, "--revised", revisedFile, "--run-dir", evidenceDir,
        "--games", String(GAMES), "--seed-base", String(SEED_BASE), "--out", join(root, "out"),
      ])).rejects.toThrow(/冲突/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)
})
