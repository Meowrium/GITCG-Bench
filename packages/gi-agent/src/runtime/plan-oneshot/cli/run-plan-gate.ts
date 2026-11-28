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
 * plan:gate — **reflect 修订的配对胜率闸 CLI**（判据纯函数在 ../plan-gate.ts）。
 *
 * 用法（packages/gi-agent 目录内）：
 *
 *   pnpm run plan:gate -- \
 *     --base <plan.json> --revised <plan.json> --run-dir <证据run目录> \
 *     --games <每批局数> --seed-base <int> --out <dir> \
 *     [--side <0|1>] [--opponent-deck <code>] [--game-version <v>] \
 *     [--alpha <p>] [--min-effect <分数>] [--concurrency <n>] \
 *     [--trace-signatures full|lean] [--force] [--allow-opponent-mismatch]
 *
 * 一句话：**新计划不显著强于旧计划 ⇒ 拒绝采纳**。退出码 adopt=0 / reject=1 / inconclusive=2
 * （no-op 零修订 = reject 类 = 1；配置/断言 fail-fast 亦为 1，此时不落产物）。
 *
 * 对局一致性（**机械执行**，口径见 ../plan-gate.ts 的 `deriveGateEvidence`）：
 * 1. 从证据 run 目录（reflect 的 `--run-dir`）推导**侧别 side**（`plan.side<N>.planId` /
 *    `summary[.side1].planId` 与 `--base` 的 planId 比对）、**对手**（`plan.side<1-side>.json`
 *    归档 + 其 `context.deckCode`）、**gameVersion**（`summary.gameVersion`）；
 * 2. base 与 revised 各跑一批，**同一对手、同一侧别、同一版本、同一 seedBase、alternateFirstPlayer**
 *    ⇒ seed i 的 base 结果与 revised 结果逐种子配对（`seedPairsOf` 核验两侧 planSide 逐种子一致）；
 * 3. `--run-dir` 与显式参数都给 ⇒ **run-dir 优先 + warning**；证据目录读不出对手牌表/side ⇒ fail-fast；
 * 4. 断言保卫：base/revised 的 planId 必须不同（相同 ⇒ `no-op`，不跑局）；`context.gameVersion`
 *    与证据 run 版本不一致 ⇒ fail-fast（`--force` 降级 warning，与 plan:batch 同口径）；
 *    base/revised 的 `context.deckCode` 必须相同（跨牌表比较不是本闸的测量对象，无放行开关）。
 *
 * 效率：两批对局复用 `runPlanBatch` 的 concurrency 工作池（看 `run-plan-select` 的批量跑法）；
 * 全部引擎内对局、**无 LLM**。
 *
 * 授权边界：**只写 `--out` 指定目录**（`gate-report.json` + `report.md` + `configs/**` + `runs/**`；
 * 计划文件与证据 run 目录只读）。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import type { Version } from "@gi-tcg/core"
import {
  assertOpponentAlignment,
  loadPlanWithValidation,
  planReferencesSeatFields,
  resolveBatchGameVersion,
  runPlanBatch,
  type PlanBatchSummary,
} from "../batch-runner.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import {
  GATE_DEFAULTS,
  assembleGateReport,
  deriveGateEvidence,
  mergeSideSummaries,
  renderPlanGateMarkdown,
  resolveGateVersion,
  runAdaptiveRounds,
  seedPairsOf,
  type GateEvidenceArtifacts,
  type GateSideBatchSummary,
  type GateSideGame,
  type PlanGateParams,
  type PlanGateReport,
} from "../plan-gate.js"
import { DEFAULT_MAX_ROUNDS, type ArenaStallOptions } from "../protocol-v3.js"
import { computePlanId } from "../validate.js"
import { parseGameVersion } from "../version.js"
import { readBatchSummary } from "./run-plan-select.js"

// ── CLI 参数 ──────────────────────────────────────────────────────────

export interface PlanGateCliArgs {
  basePlanFile: string
  revisedPlanFile: string
  /** reflect 的证据 run 目录（缺省 = 显式覆盖路径：对手 = baseline + --opponent-deck） */
  runDir: string | null
  /** 每批局数（= 逐种子配对的对数；alternateFirstPlayer 开 ⇒ 每方向 games/2 局） */
  games: number
  /**
   * 自适应预算上限（**null = 固定 `--games` 模式**，行为与旧版逐字节一致）。
   * 给出时（> games）进入「按 CI 加局」循环：每轮新增 `gamesStep` 局，累计配对后重算裁决，
   * CI 给出 adopt/reject 即停，到上限仍 inconclusive ⇒ stoppedBy="max-games"。
   */
  gamesMax?: number | null
  /** 自适应每轮增量（缺省 = `games`；只在 gamesMax 给出时有效） */
  gamesStep?: number | null
  seedBase: number
  outDir: string
  /** 显式对手牌表（run-dir 读不出时回落；给了 run-dir 时以 run-dir 为准 + warning） */
  opponentDeckCode: string | null
  /** 显式侧别（与 run-dir 冲突时以 run-dir 为准 + warning） */
  side: 0 | 1 | null
  /** 显式数据版本（与证据 run 版本冲突时以 run-dir 为准 + warning） */
  gameVersion: string | null
  /** 双侧显著性水平（缺省 0.05 = 95% 区间） */
  alpha: number
  /** 最小增益（主口径尺度 = 0.5 记分制胜率差；0.03 = 3pp，与 plan:ablate 同单位） */
  minEffect: number
  concurrency: number
  traceSignatures: "full" | "lean"
  /** 版本错配放行（降级 warning；与 plan:batch / plan:arena 同口径） */
  force: boolean
  /** 跳过起草-执行对手一致性断言（legacy 复现） */
  allowOpponentMismatch: boolean
  /**
   * 座次成对批（B8，2026-11-09）：开启后两批都以 `seatPairs: true` 跑（`--games` = 总局数 = 2 × seed 数），
   * （`--games` = **总局数** = 2 × seed 数，每个 seed 跑 side0 + side1 各一局），
   * 并在采用侧启用逐 raw seed 成对校验（缺侧 / 重复侧 / 失败局 ⇒ 阻止采纳）。
   * 缺省关 = 旧行为逐字节不变。**计划引用座位字段时必须开**（否则 0 局前拒收）。
   */
  seatPairs?: boolean
  stall: Required<ArenaStallOptions>
}

export const PLAN_GATE_USAGE = [
  "用法：pnpm run plan:gate -- \\",
  "  --base <plan.json> --revised <plan.json> --run-dir <证据run目录> \\",
  "  --games <每批局数> --seed-base <int> --out <dir> \\",
  "  [--side <0|1>] [--opponent-deck <code>] [--game-version <v>] \\",
  "  [--alpha <p>] [--min-effect <分数>] [--concurrency <n>] \\",
  "  [--trace-signatures full|lean] [--force] [--allow-opponent-mismatch]",
  "",
  "说明：判据 = 逐种子配对的百分位 bootstrap CI（口径见 src/runtime/plan-oneshot/plan-gate.ts）：",
  "      adopt ⟺ CI 下界 > --min-effect；reject ⟺ CI 上界 ≤ 0；其余 inconclusive。",
  "      退出码 adopt=0 / reject=1 / inconclusive=2（no-op 零修订 = reject 类 = 1）。",
  "      --games = **每批**局数（两批同 seedBase + alternateFirstPlayer ⇒ 逐种子配对，每方向 games/2 局）。",
  "      --seat-pairs：座次成对批（B8）。开启后两批都以 seatPairs 跑：--games 变**总局数**",
  "                    （= 2 × seed 数，须为偶数），每个 seed 跑 side0/side1 各一局；配对键 = (seed, side)，",
  "                    两条座次各进一个配对。采用侧要求每臂每 seed 两侧齐备：缺侧 / 重复侧 / 失败局",
  "                    ⇒ incomplete-seat-pairs 守卫阻止采纳（不把座位效应算进 ΔWR）。",
  "                    计划或对手计划引用座位字段（self.side / self.firstMoverThisRound）时必须开。",
  "      --games-max <N> = **自适应预算**（可选；N > --games 才开启）。开启后每轮新增 --games-step 局",
  "        （缺省 = --games），累计配对重算三区裁决：CI 给出 adopt/reject 即停，到 N 仍 inconclusive",
  "        记 stoppedBy=max-games；报告增 escalation 块（固定 --games 模式不写该键）。",
  "      --games 与 --games-max 的区别：前者是**一次性固定**批跑预算；后者是**上限**，实际局数由 CI 决定。",
  "      --min-effect 是**分数**（0.03 = 3pp，0.5 记分制；= 6pp ΔWR）。",
  "      只写 --out 指定目录（报告 + configs/ + runs/）。",
].join("\n")

function parsePositiveInt(raw: string | undefined, flag: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} 需为正整数，得到：${String(raw)}\n${PLAN_GATE_USAGE}`)
  return n
}

export function parsePlanGateArgs(argv: readonly string[]): PlanGateCliArgs {
  const args = argv.filter((a) => a !== "--")
  let basePlanFile = ""
  let revisedPlanFile = ""
  let runDir: string | null = null
  let games = 0
  let gamesMax: number | null = null
  let gamesStep: number | null = null
  let seedBase: number | null = null
  let outDir = ""
  let opponentDeckCode: string | null = null
  let side: 0 | 1 | null = null
  let gameVersion: string | null = null
  let alpha: number = GATE_DEFAULTS.alpha
  let minEffect: number = GATE_DEFAULTS.minEffect
  let concurrency = 4
  let traceSignatures: "full" | "lean" = "lean"
  let force = false
  let allowOpponentMismatch = false
  let seatPairs = false

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const next = (): string => {
      const v = args[++i]
      if (v === undefined) throw new Error(`${a} 需要参数\n${PLAN_GATE_USAGE}`)
      return v
    }
    if (a === "--base") {
      basePlanFile = next()
    } else if (a === "--revised") {
      revisedPlanFile = next()
    } else if (a === "--run-dir") {
      runDir = next()
    } else if (a === "--games") {
      games = parsePositiveInt(next(), "--games")
    } else if (a === "--games-max") {
      gamesMax = parsePositiveInt(next(), "--games-max")
    } else if (a === "--games-step") {
      gamesStep = parsePositiveInt(next(), "--games-step")
    } else if (a === "--seed-base") {
      const n = Number(next())
      if (!Number.isInteger(n)) throw new Error(`--seed-base 需为整数，得到：${String(args[i])}\n${PLAN_GATE_USAGE}`)
      seedBase = n
    } else if (a === "--out") {
      outDir = next()
    } else if (a === "--opponent-deck") {
      opponentDeckCode = next()
    } else if (a === "--side") {
      const v = next()
      if (v !== "0" && v !== "1") throw new Error(`--side 需为 0|1，得到：${v}\n${PLAN_GATE_USAGE}`)
      side = v === "0" ? 0 : 1
    } else if (a === "--game-version") {
      gameVersion = next()
    } else if (a === "--alpha") {
      const p = Number(next())
      if (!Number.isFinite(p) || p <= 0 || p >= 1) {
        throw new Error(`--alpha 需为 (0,1) 的显著性水平（0.05 = 95% 区间），得到：${String(args[i])}\n${PLAN_GATE_USAGE}`)
      }
      alpha = p
    } else if (a === "--min-effect") {
      const m = Number(next())
      if (!Number.isFinite(m) || m < 0) {
        throw new Error(`--min-effect 需为非负分数（0.03 = 3pp，0.5 记分制），得到：${String(args[i])}\n${PLAN_GATE_USAGE}`)
      }
      minEffect = m
    } else if (a === "--concurrency") {
      concurrency = parsePositiveInt(next(), "--concurrency")
    } else if (a === "--trace-signatures") {
      const v = next()
      if (v !== "full" && v !== "lean") throw new Error(`--trace-signatures 需为 full|lean，得到：${v}\n${PLAN_GATE_USAGE}`)
      traceSignatures = v
    } else if (a === "--force") {
      force = true
    } else if (a === "--allow-opponent-mismatch") {
      allowOpponentMismatch = true
    } else if (a === "--seat-pairs") {
      // 保留解析（错误信息比 "未知参数" 更有用）：本闸不吃座次成对批。
      seatPairs = true
    } else if (a.startsWith("--")) {
      throw new Error(`未知参数：${a}\n${PLAN_GATE_USAGE}`)
    } else {
      throw new Error(`多余的位置参数：${a}\n${PLAN_GATE_USAGE}`)
    }
  }

  if (basePlanFile === "") throw new Error(`必须提供 --base <plan.json>\n${PLAN_GATE_USAGE}`)
  if (revisedPlanFile === "") throw new Error(`必须提供 --revised <plan.json>\n${PLAN_GATE_USAGE}`)
  if (games === 0) throw new Error(`必须提供 --games（每批局数 = 逐种子配对的对数）\n${PLAN_GATE_USAGE}`)
  // 固定模式 vs 自适应预算：--games 是一次性固定值；--games-max 是上限（必须严格大于 --games）
  if (gamesMax !== null && gamesMax <= games) {
    throw new Error(`--games-max 必须 > --games（${gamesMax} ≤ ${games}；自适应预算要能"加局"才有意义）\n${PLAN_GATE_USAGE}`)
  }
  if (gamesStep !== null && gamesMax === null) {
    throw new Error(`--games-step 只在自适应模式（给出 --games-max）下有效\n${PLAN_GATE_USAGE}`)
  }
  if (seedBase === null) throw new Error(`必须提供 --seed-base\n${PLAN_GATE_USAGE}`)
  if (outDir === "") throw new Error(`必须提供 --out（唯一写入边界）\n${PLAN_GATE_USAGE}`)
  if (runDir === null && opponentDeckCode === null) {
    throw new Error(`--run-dir 与 --opponent-deck 至少给一个（读不出对手就无对局一致性可言）\n${PLAN_GATE_USAGE}`)
  }
  return {
    basePlanFile,
    revisedPlanFile,
    runDir,
    games,
    gamesMax,
    gamesStep,
    seedBase,
    outDir,
    opponentDeckCode,
    side,
    gameVersion,
    alpha,
    minEffect,
    concurrency,
    traceSignatures,
    force,
    allowOpponentMismatch,
    seatPairs,
    stall: { ...GATE_DEFAULTS.stall, maxRounds: DEFAULT_MAX_ROUNDS },
  }
}

// ── 证据 run 目录读取（只读；纯函数推导在 plan-gate.ts）────────────────

async function readJsonOrNull(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
  } catch {
    return null
  }
}

/** 读证据 run 目录的产物（summary / plan.side<N>）；缺文件 = null（推导层报"缺什么"） */
export async function readEvidenceArtifacts(runDir: string): Promise<GateEvidenceArtifacts> {
  const dir = resolve(runDir)
  const [summary, summarySide1, planSide0, planSide1] = await Promise.all([
    readJsonOrNull(join(dir, "summary.json")),
    readJsonOrNull(join(dir, "summary.side1.json")),
    readJsonOrNull(join(dir, "plan.side0.json")),
    readJsonOrNull(join(dir, "plan.side1.json")),
  ])
  return { runDir: dir, summary, summarySide1, planSide0, planSide1 }
}

// ── 批跑 config（可被 plan:batch 直接复跑）────────────────────────────

export interface GateBatchConfigFile {
  planFile: string
  opponent: { type: "plan"; planFile: string } | { type: "baseline" }
  opponentDeckCode: string
  games: number
  seedBase: number
  alternateFirstPlayer: boolean
  concurrency: number
  outDir: string
  gameVersion: string
  traceSignatures: "full" | "lean"
  force?: boolean
}

/**
 * 纯函数：一批对局的 config（写盘用，与 plan:arena 的 `arenaBatchConfigOf` 同形）。
 * `outDir` 一律规范化为**正斜杠**（MSYS/ENOENT 坑：config 里的路径必须是 `D:/...`）。
 */
export function gateBatchConfigOf(input: {
  planFile: string
  opponentPlanFile: string | null
  opponentDeckCode: string
  games: number
  seedBase: number
  concurrency: number
  outDir: string
  gameVersion: string
  traceSignatures: "full" | "lean"
  force?: boolean
}): GateBatchConfigFile {
  return {
    planFile: input.planFile,
    opponent: input.opponentPlanFile === null
      ? { type: "baseline" }
      : { type: "plan", planFile: input.opponentPlanFile },
    opponentDeckCode: input.opponentDeckCode,
    games: input.games,
    seedBase: input.seedBase,
    alternateFirstPlayer: true,
    concurrency: input.concurrency,
    outDir: input.outDir.replace(/\\/g, "/"),
    gameVersion: input.gameVersion,
    traceSignatures: input.traceSignatures,
    ...(input.force === true ? { force: true } : {}),
  }
}

/** 纯函数：批 run 目录名（确定性：`runs/base` / `runs/revised`） */
export function gateRunDirNameOf(label: "base" | "revised"): string {
  return label
}

/** 纯函数：`--out` 内的相对路径（恒正斜杠；报告里落相对路径以便整体搬移） */
export function relativePosixPath(from: string, to: string): string {
  return relative(from, to).replace(/\\/g, "/")
}

// ── 运行 ──────────────────────────────────────────────────────────────

/** 逐局记录：从该侧 summary 的 `perGame` 取（side0 = summary.json；side1 = summary.side1.json） */
function sideGamesOf(summary: GateSideBatchSummary): GateSideGame[] {
  return (summary.perGame ?? []).map((g) => ({
    seed: g.seed,
    planSide: g.planSide,
    winner: g.winner,
    rounds: g.rounds,
    ...(g.gameDir !== undefined ? { gameDir: g.gameDir } : {}),
  }))
}

function planDeclaredVersion(plan: AnyGamePlanV1V2): string | undefined {
  const v = plan.context?.gameVersion
  return typeof v === "string" && v !== "" ? v : undefined
}

/**
 * 读 base/revised 计划 → 证据推导 → 断言保卫 → 两批对局（同对手/同侧别/同版本/同 seed 梯）
 * → 逐种子配对 → 三区裁决 → 只写 `--out`。
 *
 * fail-fast（抛错、不落产物）：证据推导 errors / 版本 errors / 跨牌表 / 逐种子配对不成立。
 */
export async function runPlanGate(args: PlanGateCliArgs): Promise<PlanGateReport> {
  const outDir = resolve(args.outDir)
  const runsRoot = join(outDir, "runs")
  const configsRoot = join(outDir, "configs")

  const base = await loadPlanWithValidation(args.basePlanFile)
  const revised = await loadPlanWithValidation(args.revisedPlanFile)

  // ── 证据推导（对局一致性；run-dir 优先于显式参数）──
  const artifacts = args.runDir === null ? null : await readEvidenceArtifacts(args.runDir)
  const evidence = deriveGateEvidence({
    artifacts,
    overrides: { side: args.side, opponentDeck: args.opponentDeckCode, gameVersion: args.gameVersion },
    basePlanId: base.planId,
    gate: { seedBase: args.seedBase, games: args.games },
  })
  if (evidence.errors.length > 0) {
    throw new Error(`对局一致性推导失败（fail-fast）：\n- ${evidence.errors.join("\n- ")}`)
  }
  for (const w of evidence.warnings) console.warn(`[plan:gate] 告警: ${w}`)

  const opponentPlan = evidence.opponentPlanFile === null
    ? null
    : await loadPlanWithValidation(evidence.opponentPlanFile)
  // B8（t32）：座位字段的 0 局前检查覆盖**全部**装载入口（base / revised / 对手），
  // 不只主计划。引用座位字段而不开 --seat-pairs ⇒ 座位效应会与 seed 奇偶混淆
  // （缺省批每 seed 只有一局，跨座次对在设计上不存在）⇒ 直接拒收，不是 warning。
  const seatAware = ([
    ["--base", base],
    ["--revised", revised],
    ["对手计划", opponentPlan],
  ] as const).filter(([, plan]) => plan !== null && planReferencesSeatFields(plan)).map(([label]) => label)
  if (seatAware.length > 0) {
    throw new Error(
      `计划引用座位字段（${seatAware.join(" / ")} 引用了 self.side / self.firstMoverThisRound）`
      + "⇒ 不能在本闸的单次批里判强度：本闸逐种子配对要求每 seed 每臂一局（座次由 seed 奇偶决定），"
      + "座次效应会与 seed 奇偶混淆。正确跑法：分两次 --side 0 / --side 1 跑本闸再合并，"
      + "或用 plan:select 的两方向配对读数。"
      + `\n${PLAN_GATE_USAGE}`,
    )
  }
  // 座位字段 ⇒ 必须开 --seat-pairs（否则座位效应与 seed 奇偶混淆，读数不可用）
  if (seatAware.length > 0 && !args.seatPairs) {
    throw new Error(
      `计划引用座位字段（${seatAware.join(" / ")} 引用了 self.side / self.firstMoverThisRound）`
      + "⇒ 必须开 --seat-pairs：只有每 seed 跑 side0/side1 各一局，座位效应才不会与 seed 奇偶混淆。"
      + `\n${PLAN_GATE_USAGE}`,
    )
  }
  if (args.seatPairs && args.games % 2 !== 0) {
    throw new Error(
      `--seat-pairs 要求 --games 为偶数（= 总局数 = 2 × seed 数），当前 ${String(args.games)}\n${PLAN_GATE_USAGE}`,
    )
  }
  const opponentDeckCode = evidence.opponentDeckCode
  if (opponentDeckCode === null) {
    throw new Error("对局一致性推导未给出对手牌表（内部不变量被破坏）")
  }
  if (evidence.side === null) throw new Error("对局一致性推导未给出侧别（内部不变量被破坏）")
  const side = evidence.side

  // ── 断言保卫 ──
  if (base.context.deckCode !== revised.context.deckCode) {
    throw new Error(
      `base 与 revised 的 context.deckCode 不同（${base.context.deckCode.slice(0, 16)}… vs ${revised.context.deckCode.slice(0, 16)}…）`
      + `——跨牌表比较不是本闸的测量对象（两批的对手/自己牌表会被换掉，逐种子配对不成立）；`
      + `要比较两副牌表请用 plan:arena / plan:select`,
    )
  }
  const declaredVersions = [planDeclaredVersion(base), planDeclaredVersion(revised), opponentPlan === null ? undefined : planDeclaredVersion(opponentPlan)]
  const versionRes = resolveGateVersion({
    gameVersionCandidate: evidence.gameVersionCandidate,
    declaredVersions,
  })
  if (versionRes.errors.length > 0) {
    throw new Error(`版本断言失败（fail-fast）：\n- ${versionRes.errors.join("\n- ")}`)
  }
  for (const g of versionRes.guards) console.log(`[plan:gate] ${g}`)
  const { gameVersion, warnings: versionWarnings } = resolveBatchGameVersion(
    parseGameVersion(versionRes.configCandidate ?? undefined),
    parseGameVersion(versionRes.declared),
    { force: args.force },
  )
  for (const w of versionWarnings) console.warn(`[version warn] ${w}`)
  console.log(`[plan:gate] gameVersion=${gameVersion}（--force=${args.force}）`)

  if (!args.allowOpponentMismatch) {
    assertOpponentAlignment(base, side === 0 ? opponentDeckCode : base.context.deckCode)
    assertOpponentAlignment(revised, side === 0 ? opponentDeckCode : revised.context.deckCode)
    if (side === 1 && opponentPlan !== null) {
      // side=1：批跑主计划 = 归档的对手计划，它的起草对手假设须与实际对手（被测计划）牌表一致
      assertOpponentAlignment(opponentPlan, base.context.deckCode)
    }
  }

  const params: PlanGateParams = {
    games: args.games,
    seedBase: args.seedBase,
    alternateFirstPlayer: true,
    alpha: args.alpha,
    minEffect: args.minEffect,
    concurrency: args.concurrency,
    traceSignatures: args.traceSignatures,
    gameVersion,
    opponentDeckCode,
    outDir,
    bootstrap: {
      ciMethod: "percentile-bootstrap",
      replicates: GATE_DEFAULTS.bootstrapReplicates,
      rngSeed: GATE_DEFAULTS.bootstrapSeed,
    },
    stall: args.stall,
  }
  const planRefs = {
    base: {
      planFile: args.basePlanFile,
      planId: base.planId,
      computedPlanId: computePlanId(base),
      deckCode: base.context.deckCode,
    },
    revised: {
      planFile: args.revisedPlanFile,
      planId: revised.planId,
      computedPlanId: computePlanId(revised),
      deckCode: revised.context.deckCode,
    },
  }
  // 零修订（两口径）：① 声明 planId 相同（reflect finalGate 的同口径）；② 内容寻址 id 相同
  // （只改了 planId 字段 / createdAt 而决策树逐字节不变）⇒ 同样是"零修订"，不得据此声称强度变化。
  const noOp = planRefs.base.planId === planRefs.revised.planId
    || planRefs.base.computedPlanId === planRefs.revised.computedPlanId

  // 全部 fail-fast 守卫通过后才创建写入目录（配置错 ⇒ 一个字节都不写）
  await mkdir(runsRoot, { recursive: true })
  await mkdir(configsRoot, { recursive: true })

  // ── 零修订：reject 类结论，不跑局（产物照落以便审计）──
  if (noOp) {
    const sameContent = planRefs.base.planId !== planRefs.revised.planId
    const noOpWarnings = [
      sameContent
        ? `base 与 revised 的 planId 不同（${planRefs.base.planId} vs ${planRefs.revised.planId}）但内容寻址 id 相同`
          + `（${planRefs.base.computedPlanId}）⇒ 决策树逐字节未变（只改了 planId 字段 / createdAt），仍是零修订，未跑任何对局`
        : `base 与 revised 的 planId 相同（${planRefs.base.planId}）⇒ 零修订，未跑任何对局；`
          + `若 revised 是 reflect 的新产物，说明修订没有改动决策树内容（planId 内容寻址）`,
    ]
    for (const w of noOpWarnings) console.warn(`[plan:gate] 告警: ${w}`)
    const report = assembleGateReport({
      params,
      evidence,
      plans: planRefs,
      noOp: true,
      pairs: [],
      baseSummary: null,
      revisedSummary: null,
      runs: { base: null, revised: null, configs: { base: null, revised: null } },
      guards: [
        `守卫 no-op：planId 相同（${planRefs.base.planId}）或内容寻址 id 相同（${planRefs.base.computedPlanId}）`
        + `⇒ 不跑局、无配对样本；退出码 1（reject 类）`,
      ],
      warnings: noOpWarnings,
    })
    await writeGateArtifacts(outDir, report)
    console.error(`[plan:gate] 结论：no-op（零修订）⇒ 拒绝采纳（exit=1）；未跑局`)
    return report
  }

  // ── 两批对局（同对手/同侧别/同版本/同 seed 梯）──
  const sideSummaryOf = async (
    dir: string,
    mainSummary: PlanBatchSummary,
  ): Promise<GateSideBatchSummary> => {
    if (side === 0) return mainSummary as GateSideBatchSummary
    const oppSummary = await readBatchSummary(dir, 1)
    if (oppSummary === null) {
      throw new Error(
        `批跑目录 ${dir} 缺 summary.side1.json：side=1 模式下被测计划是该批的对手计划，其统计应落 summary.side1.json`
        + `（对手必须是计划型）`,
      )
    }
    return oppSummary as GateSideBatchSummary
  }

  // 一轮 = base/revised 各 games 局（同对手/同侧别/同版本/同 seed 梯）。
  // round = 1 时目录名沿用 `base`/`revised`（固定模式与自适应首轮逐字节不变）；
  // round > 1（仅自适应）用 `base.r2`/`revised.r2` 等，绝不覆盖已跑批。
  const roundSuffixOf = (round: number): string => (round <= 1 ? "" : `.r${round}`)
  const runRoundOne = async (
    label: "base" | "revised",
    plan: AnyGamePlanV1V2,
    planFilePath: string,
    round: number,
    games: number,
    seedBase: number,
  ): Promise<{ dir: string; configPath: string; summary: GateSideBatchSummary }> => {
    const suffix = roundSuffixOf(round)
    const dir = join(runsRoot, gateRunDirNameOf(label) + suffix)
    const configPath = join(configsRoot, label + suffix + ".json")
    const cfg = gateBatchConfigOf({
      planFile: side === 0 ? planFilePath : (evidence.opponentPlanFile ?? ""),
      opponentPlanFile: side === 0 ? evidence.opponentPlanFile : planFilePath,
      opponentDeckCode: side === 0 ? opponentDeckCode : plan.context.deckCode,
      games,
      seedBase,
      concurrency: args.concurrency,
      outDir: dir,
      gameVersion,
      traceSignatures: args.traceSignatures,
      ...(args.force ? { force: true } : {}),
    })
    await writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf-8")
    console.log(
      `[plan:gate] ${label} 批：side=${side} × ${games} 局（seedBase=${seedBase}, alternateFirstPlayer）`
      + (round > 1 ? ` · 自适应第 ${round} 轮` : "")
      + ` · 对手=${evidence.opponentKind === "plan" ? "计划型" : "baseline"}`
      + ` · 主计划=${side === 0 ? label : "对手归档计划"}`,
    )
    const main = await runPlanBatch({
      plan: side === 0 ? plan : (opponentPlan as AnyGamePlanV1V2),
      ...(side === 0 ? { planFilePath } : {}),
      opponent: side === 0
        ? opponentPlan === null ? { type: "baseline" } : { type: "plan", plan: opponentPlan }
        : { type: "plan", plan },
      opponentDeckCode: cfg.opponentDeckCode,
      games,
      seedBase,
      alternateFirstPlayer: true,
      // 座次成对批（B8）：每 seed 跑 side0 / side1 各一局（--games = 总局数 = 2 × seed 数）
      ...(args.seatPairs ? { seatPairs: true as const } : {}),
      outDir: dir,
      concurrency: args.concurrency,
      gameVersion,
      traceSignatures: args.traceSignatures,
      onGameDone: (line) => console.log(`  [${label}] ${line}`),
    })
    return { dir, configPath, summary: await sideSummaryOf(dir, main) }
  }

  // ── 批跑：固定 --games（单轮）或自适应预算（多轮，按 CI 决定是否加局）──
  const adaptive = (args.gamesMax ?? null) !== null
  const stepGames = args.gamesStep ?? args.games
  interface RoundDirs { round: number; base: { dir: string; configPath: string }; revised: { dir: string; configPath: string } }
  const roundDirs: RoundDirs[] = []
  if (adaptive) {
    console.log(
      `[plan:gate] 自适应预算：--games ${args.games} 起、每轮 +${stepGames}、上限 ${String(args.gamesMax)}`
      + `（策略 ci-until-decided：CI 给出 adopt/reject 即停；到顶仍 inconclusive 记 stoppedBy=max-games）`,
    )
  }
  const outcome = await runAdaptiveRounds({
    minGames: args.games,
    maxGames: args.gamesMax ?? null,
    stepGames: args.gamesStep ?? null,
    seedBase: args.seedBase,
    alpha: args.alpha,
    minEffect: args.minEffect,
    replicates: params.bootstrap.replicates,
    rngSeed: params.bootstrap.rngSeed,
    stall: args.stall,
    // B8：座次成对批走**独立**的 side-aware 配对路径（键 = (seed, planSide)），并在采用侧要求
    // 每臂每 seed 两侧齐备（缺侧 / 重复侧 / 失败局 ⇒ incomplete-seat-pairs 守卫阻止采纳）。
    // 缺省（不给 --seat-pairs）仍走 seedPairsOf 的单 seed 单局路径，行为与诊断逐字不变。
    ...(args.seatPairs ? { pairing: "seat" as const, seatPairs: { required: true } } : {}),
    runRound: async ({ round, games, seedBase }) => {
      const baseRun = await runRoundOne("base", base, args.basePlanFile, round, games, seedBase)
      const revisedRun = await runRoundOne("revised", revised, args.revisedPlanFile, round, games, seedBase)
      roundDirs.push({ round, base: baseRun, revised: revisedRun })
      return {
        baseGames: sideGamesOf(baseRun.summary),
        revisedGames: sideGamesOf(revisedRun.summary),
        baseSummary: baseRun.summary,
        revisedSummary: revisedRun.summary,
      }
    },
    onRound: (reading) => {
      console.log(
        `[plan:gate] 第 ${reading.round} 轮完成：n=${reading.n} · 均值 Δ=${reading.meanDiffPp.toFixed(2)}pp · `
        + `CI=[${reading.ci === null ? "n/a" : `${(reading.ci.lower * 100).toFixed(2)}, ${(reading.ci.upper * 100).toFixed(2)}`}]pp`
        + ` ⇒ ${reading.verdict}` + (reading.stop === null ? "（继续加局）" : `（停止：${reading.stop}）`),
      )
    },
  })
  const paired = { pairs: outcome.pairs, warnings: outcome.warnings }
  const escalation = outcome.escalation
  const baseSummary = mergeSideSummaries(outcome.baseSummaries)
  const revisedSummary = mergeSideSummaries(outcome.revisedSummaries)
  const firstRound = roundDirs[0]
  if (firstRound === undefined) throw new Error("批跑未执行（内部不变量被破坏）")

  const report = assembleGateReport({
    params,
    evidence,
    plans: planRefs,
    noOp: false,
    pairs: paired.pairs,
    baseSummary,
    revisedSummary,
    runs: {
      base: relativePosixPath(outDir, firstRound.base.dir),
      revised: relativePosixPath(outDir, firstRound.revised.dir),
      configs: {
        base: relativePosixPath(outDir, firstRound.base.configPath),
        revised: relativePosixPath(outDir, firstRound.revised.configPath),
      },
    },
    ...(escalation !== undefined ? { escalation } : {}),
    guards: [
      `对局一致性：base/revised 各 ${escalation === undefined ? `${args.games}` : `${args.games}~+`} 局（${escalation === undefined ? "固定 --games" : `自适应 --games-max ${escalation.maxGames}，实际累计 ${escalation.totalGames} 局`}），`
      + `同对手（${evidence.opponentKind === "plan" ? "归档计划 " + (evidence.opponentPlanFile ?? "") : "baseline"}）、`
      + `同侧别 side=${side}、同版本 ${gameVersion}、seed 梯从 ${args.seedBase} 起连续（alternateFirstPlayer）⇒ 逐种子配对`,
      `证据链：run-dir=${evidence.runDir ?? "（未给）"} · base planId=${base.planId} · revised planId=${revised.planId}`,
    ],
    warnings: paired.warnings,
  })
  await writeGateArtifacts(outDir, report)

  const tail = report.paired
  const tailRounds = report.rounds
  console.error(
    `[plan:gate] 结论：${report.verdict}（exit=${report.exitCode}${report.adoptionBlocked ? "，阻止采纳" : report.adoptionNote !== undefined ? "，放行·留痕（无强度证据）" : "，放行"}）`
    + ` · n=${tail.n} · 均值 Δ=${tail.meanDiffPp.toFixed(1)}pp(0.5 记分)`
    + ` · CI=[${tail.ci === null ? "n/a" : `${(tail.ci.lower * 100).toFixed(1)}, ${(tail.ci.upper * 100).toFixed(1)}`}]pp`
    + ` · Δ平均回合数=${tailRounds === undefined || tailRounds.diffAvg === null ? "n/a" : `${tailRounds.diffAvg > 0 ? "+" : ""}${tailRounds.diffAvg.toFixed(2)}`}`
    + ` · drawPairs=${tail.drawPairs} · 符号检验 p=${tail.sign.pValueTwoSided.toFixed(3)}`,
  )
  console.error(`[plan:gate] ${join(outDir, "gate-report.json")} + ${join(outDir, "report.md")}`)
  for (const w of report.warnings) console.error(`[plan:gate] 告警: ${w}`)
  return report
}

async function writeGateArtifacts(outDir: string, report: PlanGateReport): Promise<void> {
  const jsonPath = join(outDir, "gate-report.json")
  const mdPath = join(outDir, "report.md")
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  await writeFile(mdPath, renderPlanGateMarkdown(report), "utf-8")
}

/**
 * CLI 薄壳：解析参数 → 跑闸 → 返回**退出码**（adopt=0 / reject=1 / inconclusive=2）。
 * 单测直接调本函数拿退出码（不重启进程），`main()` 只负责把它写进 `process.exitCode`。
 */
export async function runPlanGateCli(argv: readonly string[]): Promise<number> {
  const args = parsePlanGateArgs(argv)
  const report = await runPlanGate(args)
  return report.exitCode
}

async function main(): Promise<void> {
  const code = await runPlanGateCli(process.argv.slice(2))
  console.log(`[plan:gate] exit=${code}（adopt=0 / reject=1 / inconclusive=2）`)
  process.exitCode = code
}

/**
 * 仅当本文件被直接执行时跑 CLI（被单测 / 其他模块 import 时不跑）。
 * 与 `run-plan-select.ts` / `run-plan-arena.ts` 同一守卫写法。
 */
const isMainModule = typeof (import.meta as { main?: boolean }).main === "boolean"
  ? (import.meta as { main: boolean }).main
  : (() => {
      try {
        const argv1 = process.argv[1]
        if (!argv1) return false
        const here = new URL(import.meta.url).pathname
        const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
        return norm(here) === norm(argv1.replace(/\\/g, "/"))
      } catch {
        return false
      }
    })()

if (isMainModule) {
  try {
    await main()
  } catch (e) {
    console.error(`[plan:gate] ${e instanceof Error ? e.message : String(e)}`)
    process.exitCode = 1
  }
}
