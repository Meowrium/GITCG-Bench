// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * run-chain-attribution — L3 链层端到端驱动（提案 P-B §3.3）：声明（`--assertions` 旁档
 * 的 comboLines / `--chains` 人工链）→ 状态锚点查找 → π_i / necessity / Sub / V_payoff
 * 估计 → `chain-attribution.json` + `.md`。
 *
 * 用法（仓库根目录；**不要**带 NODE_ENV=development）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/run-chain-attribution.ts \
 *     --assertions output/attribution-testdata/_w32-unlock/plan.json.anchor-assertions.json \
 *     --run-dir output/attribution-testdata/_w32-unlock/run \
 *     [--chains <manual-chains.json>] [--game game-0001] [--out <dir>] \
 *     [--rollouts 64] [--sub-rollouts 32] [--seed-set chain-v1] [--batch-size 16] \
 *     [--horizon-rounds 2] [--pi-ci-tol 0.25] [--sub-threshold <x>] [--max-games 0] \
 *     [--budget-rollouts 0] [--timeout-ms 60000] [--bootstrap-iterations 1000] \
 *     [--game-version v6.3.0] [--dry-run] [--quiet]
 *
 * 口径（与 `chain-attribution.ts` / `chain-probe.ts` 头注、spec §2.3/§2.5/§4.3/§七 一致）：
 * - **锚** = milestone 首次成立的条目（state log 重放机械判定；提案 D1/D3），milestone_i 成立后
 *   才观测 milestone_{i+1}；锚不到 ⇒ 该步及之后 `anchor_unreached`（n/a，不猜）。
 * - **π_i** = 以 s_{i−1} 为 rollout 起点、π_ref 续打 K 局，测 horizon（`--horizon-rounds`）内
 *   milestone_i 成立的比例（add-α α=0.5 平滑 + seed-batch bootstrap CI）。
 * - **necessity / Sub** = 锚后第一个「c_i ∈ 候选」的本侧决策点起，单步强制 ordinal 0
 *   （W3.2 实测唯一稳定落点）+ π_ref 续打；necessity = 1 − P_B（spec 字面式），
 *   `ref_pick_rate` 一并落报告防「π_ref 同选」被误读成「该步不必要」。
 * - **V_payoff** = Φ(完成态) − Φ(s₀)（同种子配对差分）；完成态样本 0 ⇒ n/a（不伪造 0）。
 * - **归因读数是读数，不是强度证据**（spec §七）；n/a 一律机械触发（提案 D8）。
 *
 * 所有数字都进报告，不做压缩：P_A / P_B / 配对差分 CI / 逐种子序列 / 强制落点诊断。
 */

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  exposeState,
  type GameState,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"

import { SimAdapter } from "../../../runtime/adapters/sim-adapter.js"
import { getCachedLegalActionsWithMeta } from "../../../runtime/adapters/legal-actions-cache.js"
import { buildPolicyTurnDigestFromGameState } from "../../../runtime/policy/candidate-semantics.js"
import { candidateIdentityOf, isForcibleCandidate } from "../window-counterfactual.js"
import {
  DEFAULT_PI_ALPHA,
  DEFAULT_PI_CI_TOL,
  bottleneckStep,
  chainConsistencyGap,
  findChainAnchors,
  formatChainAttributionReport,
  logPChain,
  logPi,
  naShare,
  parseChainDeclarations,
  piCiTooWide,
  smoothPi,
  type ChainAnchorRowV1,
  type ChainAnchorSearchResult,
  type ChainDeclarationInput,
  type ChainDecisionPointRowV1,
  type ChainDiagnosticsV1,
  type ChainGameScanRow,
  type ChainMirrorCheckV1,
  type ChainStepDiagnosticV1,
} from "../chain-attribution.js"
import {
  estimateHolistic,
  estimateNecessity,
  estimatePayoff,
  estimateStepCompletion,
  estimateSubstitutes,
  type ChainDecisionPointRef,
  type ChainProbeStepSpec,
  type SubstituteEstimate,
} from "../chain-probe.js"
import { extractDecisionPoints, type DecisionPoint, type ReplayEntry } from "../window-slices.js"
import type { ChainAttributionV1, ForcingSummaryV1 } from "../types.js"

// ─────────────────────────────────────────────────────────────────────────────
// 报告类型（契约 ChainAttributionV1 + 增量键；定义在本文件 = MacroAttributionReportV1 先例）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * L3 报告 = 契约 `ChainAttributionV1`（逐字段零改动）+ 增量诊断键（`ChainDiagnosticsV1`）。
 *
 * 增量键：`declaration_mix` / `anchors` / `na_reasons` / `ref_pick_rate[]` / `consistency_check`
 * / `epoch` / `guardrails` / `warnings`（提案 §3）+ 逐局扫描 / 逐决策点台账 / 镜像检验。
 */
export interface ChainAttributionReportV1 extends ChainAttributionV1, ChainDiagnosticsV1 {}

/** 锚点旁档版本硬闸 */
export const ANCHOR_ASSERTIONS_VERSION = "AnchorAssertionsV1"

// ─────────────────────────────────────────────────────────────────────────────
// 旗标（strict parseArgs；纯函数，可单测）
// ─────────────────────────────────────────────────────────────────────────────

export interface ChainCli {
  assertions: string
  runDir: string
  chains: string
  out: string
  game: string
  rollouts: number
  subRollouts: number
  seedSet: string
  batchSize: number
  horizonRounds: number
  piCiTol: number
  subThreshold: number | null
  maxGames: number
  budgetRollouts: number
  timeoutMs: number
  bootstrapIterations: number
  gameVersion: string
  dryRun: boolean
  quiet: boolean
}

function positiveInt(name: string, raw: string, min: number): number {
  const value = Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`--${name} 必须是 ≥${min} 的整数（收到 ${JSON.stringify(raw)}）`)
  }
  return value
}

function finiteNumber(name: string, raw: string): number {
  const value = Number.parseFloat(raw)
  if (!Number.isFinite(value)) {
    throw new Error(`--${name} 必须是有限数（收到 ${JSON.stringify(raw)}）`)
  }
  return value
}

/** 严格旗标解析（未知旗标 / 多余位置参数 / 非法数值一律抛错 ⇒ CLI 层 exit 1）。 */
export function parseChainCliArgs(argv: readonly string[]): ChainCli {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      assertions: { type: "string" },
      "run-dir": { type: "string" },
      chains: { type: "string", default: "" },
      out: { type: "string", default: "" },
      game: { type: "string", default: "" },
      rollouts: { type: "string", default: "64" },
      "sub-rollouts": { type: "string", default: "32" },
      "seed-set": { type: "string", default: "chain-v1" },
      "batch-size": { type: "string", default: "16" },
      "horizon-rounds": { type: "string", default: "2" },
      "pi-ci-tol": { type: "string", default: String(DEFAULT_PI_CI_TOL) },
      "sub-threshold": { type: "string", default: "" },
      "max-games": { type: "string", default: "0" },
      "budget-rollouts": { type: "string", default: "0" },
      "timeout-ms": { type: "string", default: "60000" },
      "bootstrap-iterations": { type: "string", default: "1000" },
      "game-version": { type: "string", default: "" },
      "dry-run": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  })
  if (positionals.length > 0) {
    throw new Error(`不接受位置参数（收到 ${positionals.join(" ")}）`)
  }
  if (!values.assertions) throw new Error("缺少 --assertions <plan.json.anchor-assertions.json>")
  if (!values["run-dir"]) throw new Error("缺少 --run-dir <plan:batch run 目录（含 game-*/game_state_log.json）>")
  const subThresholdRaw = values["sub-threshold"]!
  const subThreshold = subThresholdRaw === "" ? null : finiteNumber("sub-threshold", subThresholdRaw)
  return {
    assertions: resolve(values.assertions),
    runDir: resolve(values["run-dir"]!),
    chains: values.chains! === "" ? "" : resolve(values.chains!),
    out: values.out!,
    game: values.game!,
    rollouts: positiveInt("rollouts", values.rollouts!, 2),
    subRollouts: positiveInt("sub-rollouts", values["sub-rollouts"]!, 2),
    seedSet: values["seed-set"]!,
    batchSize: positiveInt("batch-size", values["batch-size"]!, 1),
    horizonRounds: positiveInt("horizon-rounds", values["horizon-rounds"]!, 1),
    piCiTol: finiteNumber("pi-ci-tol", values["pi-ci-tol"]!),
    subThreshold,
    maxGames: positiveInt("max-games", values["max-games"]!, 0),
    budgetRollouts: positiveInt("budget-rollouts", values["budget-rollouts"]!, 0),
    timeoutMs: positiveInt("timeout-ms", values["timeout-ms"]!, 1),
    bootstrapIterations: positiveInt("bootstrap-iterations", values["bootstrap-iterations"]!, 1),
    gameVersion: values["game-version"]!,
    dryRun: values["dry-run"]!,
    quiet: values.quiet!,
  }
}

/** 版本硬闸（`--assertions` 旁档版本不符 ⇒ 抛错）。 */
export function assertAssertionsVersion(raw: unknown): { comboLines: unknown[] } {
  const obj = (raw ?? {}) as { version?: unknown; comboLines?: unknown }
  if (obj.version !== ANCHOR_ASSERTIONS_VERSION) {
    throw new Error(
      `--assertions 产物 version 不符：${JSON.stringify(obj.version ?? null)}（期望 ${ANCHOR_ASSERTIONS_VERSION}）`,
    )
  }
  return { comboLines: Array.isArray(obj.comboLines) ? obj.comboLines : [] }
}

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数：选局 / 选链 / 身份 / 决策点定位
// ─────────────────────────────────────────────────────────────────────────────

/** 一步声明的唯一身份（与 `candidateIdentityOf` **同一身份空间**）。 */
export function identityOfStep(step: ChainDeclarationInput["steps"][number]): string | null {
  if (typeof step.skill_def_id === "number") return `useSkill#${step.skill_def_id}`
  if (typeof step.card_def_id === "number") return `playCard#${step.card_def_id}`
  return null
}

export interface GameChainScan {
  game_dir: string
  side: 0 | 1
  seed: number | null
  entries: number
  /** 逐链锚点结果（链 id → 结果） */
  perChain: Map<string, ChainAnchorSearchResult>
}

export interface SelectionResult<T extends GameChainScan = GameChainScan> {
  game: T
  chain: ChainDeclarationInput
  /** 该 (局, 链) 的锚定前缀 */
  anchoredPrefix: number
  matchedSteps: number
  strategy: string
  reason: string
  chainReason: string
}

/**
 * 选局策略（提案 §3.3「自动选局 = 最长锚定前缀局」）：
 * 锚定前缀最长 → 锚到步数最多 → 局名升序 → 声明序（链）⇒ 全程确定性。
 */
export function selectGameAndChain<T extends GameChainScan>(
  scans: readonly T[],
  chains: readonly ChainDeclarationInput[],
): SelectionResult<T> | null {
  interface Cand {
    scan: T
    chain: ChainDeclarationInput
    prefix: number
    matched: number
    chainOrder: number
  }
  const candidates: Cand[] = []
  scans.forEach((scan) => {
    chains.forEach((chain, order) => {
      const res = scan.perChain.get(chain.chain_id)
      if (!res) return
      candidates.push({
        scan,
        chain,
        prefix: res.anchored_prefix,
        matched: res.matched_steps,
        chainOrder: order,
      })
    })
  })
  if (candidates.length === 0) return null
  const ranked = [...candidates].sort(
    (a, b) =>
      b.prefix - a.prefix ||
      b.matched - a.matched ||
      a.scan.game_dir.localeCompare(b.scan.game_dir) ||
      a.chainOrder - b.chainOrder,
  )
  const best = ranked[0]!
  const sameGame = ranked.filter((c) => c.scan.game_dir === best.scan.game_dir)
  return {
    game: best.scan,
    chain: best.chain,
    anchoredPrefix: best.prefix,
    matchedSteps: best.matched,
    strategy: "auto:锚定前缀最长 → 锚到步数最多 → 局名升序 → 声明序",
    reason:
      `${scans.length} 局 × ${chains.length} 链：该局该链锚定前缀 ${best.prefix}/${best.chain.steps.length}` +
      `（锚到 ${best.matched} 步；同局次优链 ${Math.max(0, ...sameGame.filter((c) => c !== best).map((c) => c.prefix))} 步）`,
    chainReason: `声明序第 ${best.chainOrder + 1} 条，锚定前缀 ${best.prefix} 步`,
  }
}

/**
 * 定位 necessity 决策点（纯函数；候选身份表由回调提供 ⇒ 单测无需引擎）：
 * `searchStart` 之后第一个**本侧**决策点且 `c_i ∈ 候选`（唯一身份腿）。
 *
 * - 找不到 ⇒ `step_not_in_candidates`（不猜、不后退到别的决策点）；
 * - 目标身份不可解析（声明既无 skill_def_id 也无 card_def_id）⇒ `ambiguous`。
 */
export function locateNecessityDecisionPoint(args: {
  decisions: ReadonlyArray<{ entry_index: number; round: number; actor: 0 | 1 }>
  side: 0 | 1
  searchStart: number
  /**
   * `searchStart` 本身是否算候选点。
   *
   * 链**首步**必须 inclusive：s₀ 的定义就是「首锚之前的最后一个本侧决策点」，而首步的
   * 必要性决策点常常**正是** s₀（声明链的第 1 步就在该决策点被选中）⇒ 严格 `>` 会把首步
   * 的唯一落点漏掉、误记 `step_not_in_candidates`。后续步（i≥2）的 searchStart 是
   * s_{i−1} 的**完成态**，其后的决策点严格在后 ⇒ 用 exclusive。
   */
  inclusive?: boolean
  targetIdentity: string | null
  identitiesAt: (entryIndex: number) => readonly (string | null)[]
}): { decision: { entry_index: number; round: number; candidates: Array<string | null> } | null; naReason: string | null } {
  if (args.targetIdentity === null) {
    return { decision: null, naReason: "ambiguous" }
  }
  const ordered = [...args.decisions]
    .filter((d) => d.actor === args.side && (args.inclusive === true ? d.entry_index >= args.searchStart : d.entry_index > args.searchStart))
    .sort((a, b) => a.entry_index - b.entry_index)
  for (const d of ordered) {
    const candidates = [...args.identitiesAt(d.entry_index)]
    if (candidates.some((c) => c === args.targetIdentity)) {
      return { decision: { entry_index: d.entry_index, round: d.round, candidates }, naReason: null }
    }
  }
  return { decision: null, naReason: "step_not_in_candidates" }
}

/** impossible identity（switchActive 一类无 defId 暴露的声明）⇒ 不猜。 */
export function stepIdentityOrNull(step: ChainDeclarationInput["steps"][number]): string | null {
  return identityOfStep(step)
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────

interface GameScanRaw extends GameChainScan {
  row: ChainGameScanRow
  /** 反序列化后的 state log 条目（锚点查找 / rollout 起点） */
  replay: ReplayEntry[]
  /** 真行动决策点（真跑阶段填充；dry-run 保持空） */
  decisions: DecisionPoint[]
}

function emptyForcing(): ForcingSummaryV1 {
  return { applied: 0, total: 0, misses: {} }
}

async function main() {
  let cli: ChainCli
  try {
    cli = parseChainCliArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[chain-attribution] ${(e as Error).message}`)
    process.exit(1)
  }
  const log = (...a: unknown[]) => {
    if (!cli.quiet) console.error("[chain-attribution]", ...a)
  }
  const started = Date.now()
  const warnings: string[] = []

  // ── 声明侧 ────────────────────────────────────────────────────────────────
  const assertionsRaw = JSON.parse(await readFile(cli.assertions, "utf-8")) as unknown
  let comboLines: unknown[]
  try {
    comboLines = assertAssertionsVersion(assertionsRaw).comboLines
  } catch (e) {
    console.error(`[chain-attribution] ${(e as Error).message}`)
    process.exit(1)
  }
  let manualRaw: unknown = undefined
  if (cli.chains !== "") {
    manualRaw = JSON.parse(await readFile(cli.chains, "utf-8")) as unknown
  }
  const parsed = parseChainDeclarations({
    comboLines: comboLines as never,
    manualRaw,
    intentMeshChains: 0,
    // 声明里的链级 completionWindow 优先；未声明才用 --horizon-rounds 回退
    defaultCompletionWindow: cli.horizonRounds,
  })
  warnings.push(...parsed.warnings)
  if (manualRaw !== undefined) {
    const llm = parsed.declaration_mix.declared_by_llm_chains
    warnings.push(
      `**手工装载口注入**：--chains 装载 ${parsed.declaration_mix.manual_chains} 条链` +
        `（装载口 \`declared_by="manual"\`；作者 provenance：manual ${parsed.declaration_mix.declared_by_manual_chains} 条 / ` +
        `llm ${llm} 条——文件内 \`declared_by\` 键已透传进 \`declared_by_source\`，来源 ${cli.chains}）`,
    )
    if (llm > 0) {
      warnings.push(
        `**LLM 链注入**：--chains 有 ${llm} 条链自标作者 provenance \`llm\`（非人工撰写）。` +
          `契约 \`ChainAttributionV1.declared_by\` 词表无 \`llm\`（types.ts 零改动）⇒ 该身份只落增量诊断键 ` +
          `\`declared_by_source\` 与 \`declaration_mix\` 分账，不冒充 manual。`,
      )
    }
  }
  if (parsed.chains.length === 0) {
    console.error("[chain-attribution] 声明侧无可用链（comboLines 全部步均缺 steps[].milestone 或 --chains 为空）——停止，不伪造产物。")
    process.exit(1)
  }
  log(
    `声明装载：comboLine ${parsed.declaration_mix.combo_line_chains} 条 + manual ${parsed.declaration_mix.manual_chains} 条` +
      `（作者 provenance：manual ${parsed.declaration_mix.declared_by_manual_chains} / llm ${parsed.declaration_mix.declared_by_llm_chains}）` +
      ` ⇒ 装载 ${parsed.chains.length} 链（其中 ${parsed.declaration_mix.chains_with_partial_milestones} 条部分谓词）、` +
      `步级跳过 ${parsed.skipped_steps.length} 步、整链跳过 ${parsed.skipped.length} 条`,
  )

  // ── run 目录 ──────────────────────────────────────────────────────────────
  const dirents = await readdir(cli.runDir, { withFileTypes: true })
  const allGameDirs = dirents
    .filter((d) => d.isDirectory() && /^game-\d+$/.test(d.name))
    .map((d) => d.name)
    .sort()
  if (allGameDirs.length === 0) {
    console.error(`[chain-attribution] run 目录 ${cli.runDir} 下没有 game-NNNN 目录——停止。`)
    process.exit(1)
  }
  if (cli.game && !allGameDirs.includes(cli.game)) {
    console.error(`[chain-attribution] --game ${cli.game} 在 run 目录下不存在（有 ${allGameDirs.length} 局）——停止。`)
    process.exit(1)
  }
  // `--game` 只约束**选局**（估计落在哪一局），不裁扫描面：镜像对 / 逐局锚点表仍要全量
  // （scans 只做状态日志反序列化 + 锚点查找，无 rollout，成本可忽略）。
  const gameDirs = cli.maxGames > 0 ? allGameDirs.slice(0, cli.maxGames) : allGameDirs
  let version: Version = CURRENT_VERSION
  if (cli.gameVersion) {
    version = cli.gameVersion as Version
  } else {
    try {
      const summary = JSON.parse(await readFile(join(cli.runDir, "summary.json"), "utf-8")) as { gameVersion?: string }
      if (typeof summary.gameVersion === "string" && summary.gameVersion.length > 0) version = summary.gameVersion as Version
    } catch {
      // summary 可选
    }
  }
  const data = getData(version)
  log(`游戏数据版本 ${String(version)} ｜ 扫描 ${gameDirs.length} 局`)

  // ── 逐局锚点扫描（纯 CPU，无 rollout）────────────────────────────────────
  const deps = { expose: (side: 0 | 1, state: GameState) => exposeState(side, state), gameData: data }
  const scans: GameScanRaw[] = []
  for (const dirName of gameDirs) {
    const dir = join(cli.runDir, dirName)
    let entries: ReplayEntry[]
    try {
      const rawLog = JSON.parse(await readFile(join(dir, "game_state_log.json"), "utf-8"))
      entries = deserializeGameStateLog(data, rawLog) as ReplayEntry[]
    } catch {
      warnings.push(`${dirName}: 缺 game_state_log.json 或反序列化失败，跳过`)
      continue
    }
    let side: 0 | 1 | null = null
    let seed: number | null = null
    try {
      const trace = JSON.parse(await readFile(join(dir, "plan_trace.json"), "utf-8")) as { side?: unknown; seed?: unknown }
      if (trace.side === 0 || trace.side === 1) side = trace.side
      if (typeof trace.seed === "number") seed = trace.seed
    } catch {
      // plan_trace 可选
    }
    if (side === null) {
      warnings.push(`${dirName}: plan_trace.json 缺 side（无法判定主计划侧）——该局不计入选局`)
      continue
    }
    const perChain = new Map<string, ChainAnchorSearchResult>()
    for (const chain of parsed.chains) {
      perChain.set(chain.chain_id, findChainAnchors(entries, chain, side, deps))
    }
    const first = parsed.chains[0]!
    const firstRes = perChain.get(first.chain_id)!
    scans.push({
      game_dir: dirName,
      side,
      seed,
      entries: entries.length,
      perChain,
      replay: entries,
      decisions: [],
      row: {
        game_dir: dirName,
        side,
        seed,
        entries: entries.length,
        anchored_prefix: firstRes.anchored_prefix,
        matched_steps: firstRes.matched_steps,
        start_entry_index: firstRes.start_entry_index,
        anchors: firstRes.anchors.map((a) => ({
          step_index: a.step_index,
          entry_index: a.entry_index,
          resume_entry_index: a.resume_entry_index,
          anchored: a.anchored,
        })),
      },
    })
    log(
      `  ${dirName}（side ${side}，${entries.length} entries）：` +
        parsed.chains.map((c) => `${c.chain_id} 前缀 ${perChain.get(c.chain_id)!.anchored_prefix}`).join(" ｜ "),
    )
  }
  if (scans.length === 0) {
    console.error("[chain-attribution] 没有任何局可用（缺 side / 状态日志）——停止。")
    process.exit(1)
  }
  const selectable = cli.game ? scans.filter((s) => s.game_dir === cli.game) : scans
  if (selectable.length === 0) {
    console.error(`[chain-attribution] --game ${cli.game} 不可用（缺 side / 状态日志）——停止。`)
    process.exit(1)
  }
  const selection = selectGameAndChain(selectable, parsed.chains)
  if (selection === null) {
    console.error("[chain-attribution] 选局失败 —— 停止。")
    process.exit(1)
  }
  const chosen = selection.game
  const chain = selection.chain
  const chosenGameDir = chosen.game_dir
  const side = chosen.side
  const anchorsBase = chosen.perChain.get(chain.chain_id)!
  log(
    `选局：${chosenGameDir}（side ${side}）｜选链：${chain.chain_id}（${selection.strategy}）｜锚定前缀 ${anchorsBase.anchored_prefix}/${chain.steps.length}`,
  )

  // ── 诊断骨架（dry-run 与真跑共用）─────────────────────────────────────────
  // W3.4-c 案②：装载门 per-step 宽容 ⇒ 链可能有**缺谓词步**（`milestone === undefined`）。
  // 这些步没有谓词可求值 ⇒ 锚 n/a（`findChainAnchors` 的既有 per-step 行为），且按「串联有序」
  // 其后的步一并 n/a。探针侧的「链完成」判据因此只由**已声明谓词的声明前缀**构成
  // （首个缺谓词步之前的部分；= W3.3.5 诚实截断用的那个前缀），**不补谓词、不猜**。
  const missingMilestoneSteps = chain.steps.filter((s) => s.milestone === undefined)
  const declaredPrefixLen = (() => {
    let n = 0
    while (n < chain.steps.length && chain.steps[n]!.milestone !== undefined) n++
    return n
  })()
  // 按 chain.steps 下标对齐的 spec（缺谓词步 = null；下游只在**已锚**步上取 spec，而「已锚 ⇒ 有谓词」）
  const specByIndex: Array<ChainProbeStepSpec | null> = chain.steps.map((s) => {
    if (s.milestone === undefined) return null
    return {
      step_index: s.step_index,
      identity: identityOfStep(s) ?? s.action,
      milestone: { when: s.milestone.when, at: s.milestone.at ?? "after" },
    }
  })
  // 探针用 = 声明前缀（逐元素非 null）
  const probeSpecs: ChainProbeStepSpec[] = specByIndex.slice(0, declaredPrefixLen) as ChainProbeStepSpec[]
  const identities = chain.steps.map((s) => identityOfStep(s) ?? s.action)
  const stepSkipOf = (step_index: number) =>
    parsed.skipped_steps.find((s) => s.chain_id === chain.chain_id && s.step_index === step_index) ?? null
  if (missingMilestoneSteps.length > 0) {
    warnings.push(
      `链 ${chain.chain_id} 有 ${missingMilestoneSteps.length} 步未声明 milestone（步 ${missingMilestoneSteps
        .map((s) => s.step_index)
        .join("/")}）⇒ **装载成功 ≠ 全步锚到**：这些步记 anchor_unreached（n/a，不猜谓词），其后的步按串联有序一并 n/a；` +
        `holistic / V_payoff 的完成判据只取已声明谓词的**声明前缀**（${declaredPrefixLen}/${chain.steps.length} 步）。`,
    )
  }
  if (probeSpecs.length === 0) {
    warnings.push(
      `链 ${chain.chain_id} 内**无任何非空 milestone 谓词**（全为缺声明 / 空占位）⇒ holistic 与 V_payoff 记 n/a（不伪造完成读数）。`,
    )
  }

  const nowMs = Date.now()
  const baseReport = (): Omit<ChainAttributionReportV1, "steps" | "log_p_chain" | "v_payoff" | "bottleneck_step"> => ({
    schema_version: "chain_attr.v1",
    chain_id: chain.chain_id,
    declared_by: chain.declared_by,
    generated_at: new Date(nowMs).toISOString(),
    run_dir: cli.runDir,
    assertions_path: cli.assertions,
    chains_path: cli.chains === "" ? null : cli.chains,
    game_selection: {
      strategy: cli.game ? "explicit --game" : selection.strategy,
      chosen: chosenGameDir,
      reason: cli.game ? `--game ${cli.game} 指定` : selection.reason,
    },
    chain_selection: {
      strategy: cli.game ? "explicit --game + 锚定前缀最长" : selection.strategy,
      chosen: chain.chain_id,
      reason: selection.chainReason,
    },
    games: scans.map((s) => s.row),
    declaration_mix: {
      ...parsed.declaration_mix,
      combo_line_source_path: cli.assertions,
      manual_source_path: cli.chains === "" ? null : cli.chains,
    },
    skipped_declarations: parsed.skipped,
    skipped_steps: parsed.skipped_steps,
    declared_by_source: chain.declared_by_source,
    anchors: anchorsBase.anchors,
    step_diagnostics: [],
    decision_points: [],
    na_reasons: [],
    ref_pick_rate: chain.steps.map(() => null),
    consistency_check: {
      holistic_completion_rate: null,
      holistic_ci95: null,
      log_p_holistic: null,
      log_p_per_step: null,
      gap: null,
      tolerance: 0,
      pass: null,
      na_reason: cli.dryRun ? "dry_run" : null,
      notes: [],
    },
    mirror_check: mirrorCheckOf(scans, chosen, chain, side),
    guardrails: {
      rollouts_per_pi: cli.rollouts,
      sub_rollouts_per_candidate: cli.subRollouts,
      paired_seed_set: cli.seedSet,
      ref_policy: "baseline-policy",
      batch_size: cli.batchSize,
      bootstrap_iterations: cli.bootstrapIterations,
      horizon_rounds: chain.completionWindow,
      horizon_source:
        chain.completionWindowSource === "declared"
          ? `声明 completionWindow=${chain.completionWindow}（--horizon-rounds=${cli.horizonRounds} 未生效）`
          : `声明未写 completionWindow ⇒ 取缺省 --horizon-rounds=${cli.horizonRounds}`,
      pi_ci_tol: cli.piCiTol,
      sub_threshold: cli.subThreshold,
      sub_threshold_source:
        cli.subThreshold !== null ? "CLI --sub-threshold" : "缺省 = P_A 的 95% CI 下界（提案 D5）",
      pi_alpha: DEFAULT_PI_ALPHA,
      ci_note:
        "CI = seed-batch 百分位 bootstrap（重抽样单位 = batch）。K 小于 --batch-size 时回落逐种子 batch=1；" +
        "若逐种子结果全同则 CI 宽 0 —— **退化不是精度证明**，看 pi_ci_batch_size 与 pi_rollouts 判读。",
      na_share: 0,
      na_reasons: [],
      discipline:
        "归因读数不是强度证据：本层产出用于定位瓶颈 / 生成修订假设，强度裁决走 plan:arena / plan:gate 配对胜率（spec §七）",
    },
    epoch: {
      rollouts_per_pi: cli.rollouts,
      sub_rollouts_per_candidate: cli.subRollouts,
      rollouts: 0,
      steps: chain.steps.length,
      chains_loaded: parsed.chains.length,
      harvest_samples: 0,
      budget_rollouts: cli.budgetRollouts,
    },
    payoff_check: null,
    elapsed_ms: 0,
    dry_run: cli.dryRun,
    warnings,
  })

  // ── dry-run：声明装载 + 锚点查找（零 rollout）─────────────────────────────
  if (cli.dryRun) {
    const diags: ChainStepDiagnosticV1[] = chain.steps.map((step, i) => {
      const anchor = anchorsBase.anchors[i]!
      return dryDiag(step, anchor, identities[i]!, stepSkipOf(step.step_index)?.reason ?? null)
    })
    const report: ChainAttributionReportV1 = {
      ...baseReport(),
      steps: chain.steps.map((step) => ({
        step_index: step.step_index,
        pi_i: null,
        pi_i_ci95: null,
        necessity: null,
        irreplaceability: null,
        substitutes: 0,
        milestone_segment: null,
      })),
      log_p_chain: null,
      v_payoff: null,
      bottleneck_step: null,
      step_diagnostics: diags,
      // dry-run 也如实列出「哪些步锚不到、为什么」（缺谓词 / 锚未达），不静默吞掉
      na_reasons: collectNaReasons(diags, []),
      warnings: [...warnings, "--dry-run：未跑任何 rollout（π_i / necessity / Sub / V_payoff 全为 n/a）"],
      epoch: { ...baseReport().epoch, rollouts: 0 },
      elapsed_ms: Date.now() - started,
    }
    await writeReport(cli, report)
    return
  }

  // ── 真跑：决策点抽取 + 估计 ───────────────────────────────────────────────
  const sim = new SimAdapter(data)
  log(`抽取决策点（${chosenGameDir}）…`)
  const extraction = await extractDecisionPoints(chosen.replay, sim, {
    maxCandidatesPerProbe: 16,
    targetSpan: 4,
    probeAmbiguity: false,
    onProgress: (done, total) => {
      if (!cli.quiet && total > 0 && (done % 40 === 0 || done === total)) log(`  决策点探测 ${done}/${total}`)
    },
  })
  warnings.push(...extraction.warnings)
  chosen.decisions = extraction.points
  const sideDecisions = extraction.points
    .filter((p) => p.actor === side)
    .map((p) => ({ entry_index: p.entryIndex, round: p.round, actor: p.actor }))
    .sort((a, b) => a.entry_index - b.entry_index)
  log(`决策点 ${extraction.points.length} 个（本侧 ${sideDecisions.length}）`)

  const anchors = findChainAnchors(chosen.replay, chain, side, {
    ...deps,
    sideDecisionEntryIndices: sideDecisions.map((d) => d.entry_index),
  })
  warnings.push(...anchors.warnings)
  // 逐局表里被选中的那一局回填带决策点信息的 s₀ 与锚（其余局保持 null = 未抽决策点）
  chosen.row.start_entry_index = anchors.start_entry_index
  chosen.row.anchors = anchors.anchors.map((a) => ({
    step_index: a.step_index,
    entry_index: a.entry_index,
    resume_entry_index: a.resume_entry_index,
    anchored: a.anchored,
  }))
  const startEntryIndex = anchors.start_entry_index
  const startState = startEntryIndex === null ? null : chosen.replay[startEntryIndex]!.state
  const startRound = startEntryIndex === null ? null : chosen.replay[startEntryIndex]!.state.roundNumber
  if (startState === null || startRound === null) {
    warnings.push("链起点 s₀（首锚之前的本侧决策点）缺失 ⇒ π_1 / holistic / V_payoff 记 n/a（不猜）")
  }

  // 候选身份表（缓存；惰性、只算被问到的决策点）
  const identityCache = new Map<number, Array<string | null>>()
  const identitiesAt = async (entryIndex: number): Promise<Array<string | null>> => {
    const cached = identityCache.get(entryIndex)
    if (cached) return cached
    const state = chosen.replay[entryIndex]!.state
    const meta = await getCachedLegalActionsWithMeta(state)
    const digest = buildPolicyTurnDigestFromGameState(state, side, meta.full)
    // **只收 VALID 候选**：强制腿（isForcibleCandidate）只在 VALID 上生效，若把 INVALID
    // 候选也算进来，会定位到一个「c_i 在 slate 里但选不出来」的决策点 ⇒ 强制恒 miss
    // （necessity 退化成 n/a，Sub 把失败当存活）。与 rollout 侧同一判据。
    const list = digest.candidate_actions.filter(isForcibleCandidate).map((c) => candidateIdentityOf(c))
    identityCache.set(entryIndex, list)
    return list
  }

  // 预算闸（每阶段开跑前检查；超预算一律 exit 1，不静默超支）
  let used = 0
  const spend = (count: number, label: string) => {
    if (cli.budgetRollouts > 0 && used + count > cli.budgetRollouts) {
      console.error(
        `[chain-attribution] 预算闸：${label} 需 ${count} rollouts，累计将达 ${used + count} > --budget-rollouts=${cli.budgetRollouts}——停止（不静默超支）。`,
      )
      process.exit(1)
    }
    used += count
  }

  const stepDiags: ChainStepDiagnosticV1[] = []
  const decisionRows: ChainDecisionPointRowV1[] = []
  const naReasons: string[] = []
  const piValues: Array<number | null> = []
  const piCiBatchSizes: Array<number | null> = []
  const harvested: GameState[] = []
  const harvestFingerprints = new Set<string>()
  const decisionPointRefs = new Map<number, ChainDecisionPointRef | null>()

  // 1) 逐决策点定位（necessity / Sub 的落点）
  for (let i = 0; i < chain.steps.length; i++) {
    const anchorPrev = i === 0 ? null : anchorsBase.anchors[i - 1] ?? null
    const searchStart = i === 0 ? startEntryIndex : (anchorPrev?.entry_index ?? null)
    if (searchStart === null) {
      decisionRows.push({
        step_index: chain.steps[i]!.step_index,
        entry_index: null,
        round: null,
        candidates_total: null,
        candidates_resolved: null,
        target_in_candidates: false,
        na_reason: "anchor_unreached",
      })
      decisionPointRefs.set(chain.steps[i]!.step_index, null)
      continue
    }
    let located: { entry_index: number; round: number; candidates: Array<string | null> } | null = null
    let naReason: string | null = null
    const inclusive = i === 0
    const ordered = sideDecisions.filter((d) => (inclusive ? d.entry_index >= searchStart : d.entry_index > searchStart))
    const table = new Map<number, Array<string | null>>()
    // 增量补全候选表：每补一个点就用**同一个纯函数**判定一次（定位规则单一来源）。
    for (const d of ordered) {
      table.set(d.entry_index, await identitiesAt(d.entry_index))
      const found = locateNecessityDecisionPoint({
        decisions: ordered,
        side,
        searchStart,
        inclusive,
        targetIdentity: identityOfStep(chain.steps[i]!),
        identitiesAt: (entryIndex) => table.get(entryIndex) ?? [],
      })
      if (found.decision !== null) {
        located = found.decision
        break
      }
    }
    if (located === null) {
      naReason = identityOfStep(chain.steps[i]!) === null ? "ambiguous" : "step_not_in_candidates"
    }
    decisionRows.push({
      step_index: chain.steps[i]!.step_index,
      entry_index: located?.entry_index ?? null,
      round: located?.round ?? null,
      candidates_total: located === null ? null : located.candidates.length,
      candidates_resolved: located === null ? null : located.candidates.filter((c) => c !== null).length,
      target_in_candidates: located !== null,
      na_reason: naReason,
    })
    decisionPointRefs.set(
      chain.steps[i]!.step_index,
      located === null
        ? null
        : {
            entry_index: located.entry_index,
            round: located.round,
            state: chosen.replay[located.entry_index]!.state,
            candidate_identities: located.candidates,
          },
    )
  }

  // 2) π_i（含 π_k 的完成态收割）
  for (let i = 0; i < chain.steps.length; i++) {
    const step = chain.steps[i]!
    // 已锚步 ⇒ 该步有谓词 ⇒ specByIndex[i] 必非 null（缺谓词步一律 anchor_unreached）
    const spec = specByIndex[i]!
    const anchor = anchorsBase.anchors[i]!
    const prevAnchor = i === 0 ? null : anchorsBase.anchors[i - 1]!
    const fromEntry = i === 0 ? startEntryIndex : (prevAnchor?.entry_index ?? null)
    const naReasonsStep: string[] = []
    const stepSkip = stepSkipOf(step.step_index)
    if (stepSkip !== null) naReasonsStep.push(stepSkip.reason)
    let pi: number | null = null
    let piCi: [number, number] | null = null
    let piRaw: number | null = null
    let piSuccesses: number | null = null
    let piRollouts: number | null = null
    let ciHalf: number | null = null
    let logPiValue: number | null = null
    // 完成态收割落在**声明前缀的末步**（= 探针口径下链的完成点；缺谓词步不能作为完成判据）
    const isLast = probeSpecs.length > 0 && i === probeSpecs.length - 1
    if (!anchor.anchored) {
      naReasonsStep.push("anchor_unreached")
    } else if (fromEntry === null) {
      naReasonsStep.push("anchor_unreached")
    } else {
      const fromState = chosen.replay[fromEntry]!.state
      const fromRound = fromState.roundNumber
      spend(cli.rollouts, `π_${i + 1}`)
      const estimate = await estimateStepCompletion({
        side,
        step: spec,
        startState: fromState,
        startRound: fromRound,
        completeWhen: chain.completeWhen,
        completionWindow: chain.completionWindow,
        rollouts: cli.rollouts,
        pairedSeedSet: cli.seedSet,
        batchSize: cli.batchSize,
        bootstrapIterations: cli.bootstrapIterations,
        timeoutMs: cli.timeoutMs,
        gameData: data,
        stateRef: `${chosenGameDir}#${fromEntry}#${spec.identity}`,
        harvest: isLast,
      })
      piRaw = estimate.raw_rate
      piSuccesses = estimate.successes
      piRollouts = estimate.rollouts
      piCi = estimate.ci95
      ciHalf = estimate.ci_half_width
      if (piCiTooWide(estimate.ci95, cli.piCiTol)) {
        naReasonsStep.push("ci_too_wide")
      } else {
        pi = estimate.pi
        logPiValue = logPi(estimate.pi)
      }
      if (isLast) {
        for (let k = 0; k < estimate.harvest.length; k++) {
          const fp = estimate.harvest_fingerprints[k] ?? "?"
          if (!harvestFingerprints.has(fp)) {
            harvestFingerprints.add(fp)
            harvested.push(estimate.harvest[k]!)
          }
        }
      }
    }
    piValues.push(pi)
    piCiBatchSizes.push(piRollouts === null ? null : effectiveBatchSizeForDiag(piRollouts, cli.batchSize))
    stepDiags.push(
      buildStepDiag({
        step,
        spec,
        i,
        anchor,
        prevAnchorEntryIndex: fromEntry,
        startEntryIndex,
        naReasons: naReasonsStep,
        piRaw,
        piSuccesses,
        piRollouts,
        piCi,
        ciHalf,
        logPiValue,
        identity: identities[i]!,
      }),
    )
  }

  // 3) holistic（链一致性机检的分子）+ 完成态补充收割
  //    W3.4-c 案②：holistic = **声明前缀**的完成率（缺谓词步没有完成判据，不参与、也不冒充 0）；
  //    前缀为空（链内无任何非空谓词）⇒ 记 n/a（下面的 consistencyNa 分支自动覆盖）。
  let holisticRate: number | null = null
  let holisticCi: [number, number] | null = null
  let holisticSuccesses: number | null = null
  if (startState !== null && startRound !== null && probeSpecs.length > 0) {
    spend(cli.rollouts, "holistic")
    const holistic = await estimateHolistic({
      side,
      steps: probeSpecs,
      startState,
      startRound,
      completeWhen: chain.completeWhen,
      completionWindow: chain.completionWindow,
      rollouts: cli.rollouts,
      pairedSeedSet: cli.seedSet,
      batchSize: cli.batchSize,
      bootstrapIterations: cli.bootstrapIterations,
      timeoutMs: cli.timeoutMs,
      gameData: data,
      stateRef: `${chosenGameDir}#${startEntryIndex}#holistic`,
    })
    holisticRate = holistic.completion_rate
    holisticCi = holistic.ci95
    holisticSuccesses = holistic.successes
  }

  // 4) necessity + Sub
  const subEstimates: Array<SubstituteEstimate | null> = []
  for (let i = 0; i < chain.steps.length; i++) {
    const step = chain.steps[i]!
    const spec = specByIndex[i]!
    const diag = stepDiags[i]!
    const ref = decisionPointRefs.get(step.step_index) ?? null
    const anchor = anchorsBase.anchors[i]!
    if (!anchor.anchored) {
      diag.na = true
      diag.na_reasons.push("anchor_unreached")
      subEstimates.push(null)
      continue
    }
    if (ref === null) {
      const reason = decisionRows.find((d) => d.step_index === step.step_index)?.na_reason ?? "step_not_in_candidates"
      diag.na = true
      diag.na_reasons.push(reason)
      subEstimates.push(null)
      continue
    }
    // 剩余链 = 声明前缀里本步及之后（= W3.3.5 诚实截断用的那个前缀；缺谓词步不参与完成判据）
    const remaining = probeSpecs.slice(i)
    spend(cli.subRollouts * 2, `necessity(step ${step.step_index})`)
    const necessity = await estimateNecessity({
      side,
      step: spec,
      remainingSteps: remaining,
      decisionPoint: ref,
      completeWhen: chain.completeWhen,
      completionWindow: chain.completionWindow,
      rollouts: cli.subRollouts,
      pairedSeedSet: cli.seedSet,
      bootstrapIterations: cli.bootstrapIterations,
      timeoutMs: cli.timeoutMs,
      gameData: data,
      harvest: false,
    })
    diag.pi_ci_batch_size = piCiBatchSizes[i] ?? null
    diag.decision_entry_index = ref.entry_index
    diag.decision_round = ref.round
    diag.candidates_total = ref.candidate_identities.length
    diag.candidates_resolved = ref.candidate_identities.filter((c) => c !== null).length
    diag.p_a = necessity.p_a
    diag.p_b = necessity.p_b
    diag.p_a_step = necessity.p_a_step
    diag.p_b_step = necessity.p_b_step
    diag.paired_diff = necessity.paired_diff
    diag.paired_diff_ci95 = necessity.paired_diff_ci95
    diag.ref_pick_rate = necessity.ref_pick_rate
    diag.forcing = necessity.arm_a_forcing
    if (!necessity.forcing_complete) {
      diag.na = true
      diag.na_reasons.push(
        `强制落点未全中（${necessity.arm_a_forcing.applied}/${necessity.arm_a_forcing.total}）`,
      )
    }
    if (necessity.arm_a_forcing.misses.ambiguous !== undefined) {
      diag.na = true
      diag.na_reasons.push("ambiguous")
    }
    // τ_sub：缺省 = P_A 的 95% CI 下界（提案 D5）
    const tauSub = cli.subThreshold ?? necessity.p_a_ci95[0]
    const tauSource =
      cli.subThreshold !== null ? "CLI --sub-threshold" : "缺省 = P_A 的 95% CI 下界（提案 D5）"
    const candidateSet = ref.candidate_identities.filter((c) => c !== null && c !== spec.identity)
    const uniqueCandidates = [...new Set(candidateSet)]
    spend(cli.subRollouts * uniqueCandidates.length, `Sub(step ${step.step_index})`)
    const sub = await estimateSubstitutes({
      side,
      step: spec,
      remainingSteps: remaining,
      decisionPoint: ref,
      completeWhen: chain.completeWhen,
      completionWindow: chain.completionWindow,
      rollouts: cli.subRollouts,
      pairedSeedSet: cli.seedSet,
      bootstrapIterations: cli.bootstrapIterations,
      timeoutMs: cli.timeoutMs,
      gameData: data,
      tauSub,
      tauSubSource: tauSource,
    })
    subEstimates.push(sub)
    diag.substitutes = sub.substitutes
    diag.keeps = sub.keeps
    diag.sub_misses = sub.misses
    diag.tau_sub = sub.tau_sub
    diag.sub_rollouts_per_candidate = cli.subRollouts
    diag.elapsed_ms = necessity.elapsed_ms + sub.elapsed_ms
    if (tauSub <= 0) {
      warnings.push(
        `步 ${step.step_index} 的 τ_sub = ${tauSub}（P_A 的 95% CI 下界）⇒ 任何完成率 ≥0 的候选都算「保持链存活」，irreplaceability 在本步退化；K′ 越大读数越有意义。`,
      )
    }
  }

  // 5) V_payoff
  let payoff: Awaited<ReturnType<typeof estimatePayoff>> | null = null
  if (startState !== null) {
    const perValueCap = Math.max(cli.rollouts, 16)
    const expected = perValueCap * (1 + harvested.length)
    spend(expected, "V_payoff（自适应上界）")
    payoff = await estimatePayoff({
      samples: harvested,
      startState,
      perspective: side,
      pairedSeedSet: cli.seedSet,
      batchSize: cli.batchSize,
      bootstrapIterations: cli.bootstrapIterations,
      rollouts: cli.rollouts,
      timeoutMs: cli.timeoutMs,
      gameData: data,
      stateRef: `${chosenGameDir}#${startEntryIndex}#payoff`,
    })
    // 自适应实际用量可能低于上界 ⇒ 计账回填实际值（诚实计账）
    const actual = payoff.start_rollouts + payoff.per_sample.reduce((a, p) => a + p.rollouts, 0)
    used = used - expected + actual
    if (payoff.na_reason !== null) naReasons.push(`v_payoff: ${payoff.na_reason}`)
  } else {
    naReasons.push("v_payoff: chain_unreachable")
  }

  // 6) 一致性机检（提案 D7）
  const logPerStep = logPChain(piValues)
  const logHolistic =
    holisticRate === null || holisticSuccesses === null
      ? null
      : logPi(smoothPi(holisticSuccesses, cli.rollouts, DEFAULT_PI_ALPHA))
  const consistencyNa =
    holisticSuccesses === 0
      ? "horizon 内全链完成率 = 0（holistic）⇒ 一致性机检 n/a（提案 D8）"
      : logHolistic === null || logPerStep === null
        ? "holistic 或 Σ log π̂_i 不可估 ⇒ 一致性机检 n/a"
        : null
  const tolerance =
    logHolistic === null || logPerStep === null
      ? 0
      : logSpaceHalfWidths(stepDiags) + logHalfWidthOf(smoothPi(holisticSuccesses!, cli.rollouts, DEFAULT_PI_ALPHA), holisticCi)
  const gap = consistencyNa === null ? chainConsistencyGap(logHolistic, logPerStep) : null
  const consistency = {
    holistic_completion_rate: holisticRate,
    holistic_ci95: holisticCi,
    // 两侧可算就照印（信息不压缩）：n/a 的只有 gap 本身（一致性机检的判据）
    log_p_holistic: logHolistic,
    log_p_per_step: logPerStep,
    gap,
    tolerance,
    pass: gap === null ? null : Math.abs(gap) <= tolerance,
    na_reason: cli.dryRun ? "dry_run" : consistencyNa,
    notes: [
      "gap = log P̂_holistic − Σ log π̂_i（提案 D7 的 L3 效率公理替代式；spec 未给 L3 闭合式）",
      "tolerance = 两侧 log 空间 CI 半宽之和（联合 CI 宽口径）",
      "机检不阻断；超容忍只出 warning（分步锚定或 horizon 口径漂移的信号）",
    ],
  }
  if (gap !== null && consistency.pass === false) {
    warnings.push(
      `L3 一致性机检未过：|log P̂_holistic − Σ log π̂_i| = ${Math.abs(gap).toFixed(3)} > tolerance ${tolerance.toFixed(3)}（不阻断，见 consistency_check）`,
    )
  }

  // 7) 结算报告
  const steps = chain.steps.map((step, i) => {
    const diag = stepDiags[i]!
    const sub = subEstimates[i]
    let irreplaceability: number | null = null
    if (sub !== null && sub.candidates_resolved > 0) {
      irreplaceability = 1 - sub.substitutes / sub.candidates_resolved
    } else if (diag.na_reasons.length === 0) {
      irreplaceability = null
    }
    return {
      step_index: step.step_index,
      pi_i: piValues[i] ?? null,
      pi_i_ci95: piValues[i] === null ? null : diag.pi_ci95,
      necessity: diag.p_b === null ? null : 1 - diag.p_b,
      irreplaceability,
      substitutes: sub?.substitutes ?? 0,
      milestone_segment: diag.milestone_segment,
    }
  })
  const allNa = steps.map((s) => s.pi_i === null)
  const naShareValue = naShare(allNa)
  const report: ChainAttributionReportV1 = {
    ...baseReport(),
    anchors: anchors.anchors,
    steps,
    log_p_chain: logPerStep,
    v_payoff: payoff?.v_payoff ?? null,
    bottleneck_step: bottleneckStep(steps),
    step_diagnostics: stepDiags,
    decision_points: decisionRows,
    na_reasons: collectNaReasons(stepDiags, naReasons),
    ref_pick_rate: stepDiags.map((d) => d.ref_pick_rate),
    consistency_check: consistency,
    guardrails: {
      ...baseReport().guardrails,
      na_share: naShareValue,
      na_reasons: collectNaReasons(stepDiags, naReasons),
    },
    epoch: {
      ...baseReport().epoch,
      rollouts: used,
      harvest_samples: harvested.length,
    },
    payoff_check:
      payoff === null
        ? null
        : {
            samples: payoff.samples,
            phi_start: payoff.phi_start,
            phi_complete_mean: payoff.phi_complete_mean,
            start_rollouts: payoff.start_rollouts,
            per_sample: payoff.per_sample.map((p) => ({
              index: p.index,
              win_rate: p.win_rate,
              ci95: p.ci95,
              rollouts: p.rollouts,
            })),
            na_reason: payoff.na_reason,
          },
    elapsed_ms: Date.now() - started,
    warnings,
  }
  await writeReport(cli, report)
}

// ── 报告装配的小工具（纯函数）───────────────────────────────────────────────

function dryDiag(
  step: ChainDeclarationInput["steps"][number],
  anchor: ChainAnchorRowV1,
  identity: string,
  stepSkipReason: string | null = null,
): ChainStepDiagnosticV1 {
  return {
    step_index: step.step_index,
    action: step.action,
    identity,
    milestone_at: step.milestone?.at ?? "after",
    anchor_entry_index: anchor.entry_index,
    anchor_resume_entry_index: anchor.resume_entry_index,
    anchor_round: anchor.round,
    milestone_segment: anchor.entry_index === null ? null : `#${anchor.entry_index}`,
    na: true,
    // 缺谓词步（W3.4-c）在 dry-run 里就如实给出机械原因，避免「装载成功」被读成「全步锚到」
    na_reasons: [
      ...(stepSkipReason === null ? [] : [stepSkipReason]),
      ...(anchor.anchored ? [] : [anchor.na_reason ?? "anchor_unreached"]),
      "dry_run",
    ],
    pi_raw: null,
    pi_successes: null,
    pi_rollouts: null,
    pi_ci95: null,
    pi_ci_half_width: null,
    pi_ci_batch_size: null,
    log_pi: null,
    decision_entry_index: null,
    decision_round: null,
    candidates_total: null,
    candidates_resolved: null,
    p_a: null,
    p_b: null,
    p_a_step: null,
    p_b_step: null,
    paired_diff: null,
    paired_diff_ci95: null,
    ref_pick_rate: null,
    substitutes: 0,
    keeps: [],
    sub_misses: {},
    tau_sub: null,
    sub_rollouts_per_candidate: null,
    forcing: emptyForcing(),
    elapsed_ms: null,
  }
}

function buildStepDiag(args: {
  step: ChainDeclarationInput["steps"][number]
  spec: ChainProbeStepSpec
  i: number
  anchor: ChainAnchorRowV1
  prevAnchorEntryIndex: number | null
  startEntryIndex: number | null
  naReasons: string[]
  piRaw: number | null
  piSuccesses: number | null
  piRollouts: number | null
  piCi: [number, number] | null
  ciHalf: number | null
  logPiValue: number | null
  identity: string
}): ChainStepDiagnosticV1 {
  const from = args.i === 0 ? args.startEntryIndex : args.prevAnchorEntryIndex
  const to = args.anchor.entry_index
  const segment = from === null || to === null ? null : `#${from}→#${to}`
  return {
    step_index: args.step.step_index,
    action: args.step.action,
    identity: args.identity,
    milestone_at: args.step.milestone?.at ?? "after",
    anchor_entry_index: args.anchor.entry_index,
    anchor_resume_entry_index: args.anchor.resume_entry_index,
    anchor_round: args.anchor.round,
    milestone_segment: segment,
    na: args.naReasons.length > 0,
    na_reasons: args.naReasons,
    pi_raw: args.piRaw,
    pi_successes: args.piSuccesses,
    pi_rollouts: args.piRollouts,
    pi_ci95: args.piCi,
    pi_ci_half_width: args.ciHalf,
    pi_ci_batch_size: null,
    log_pi: args.logPiValue,
    decision_entry_index: null,
    decision_round: null,
    candidates_total: null,
    candidates_resolved: null,
    p_a: null,
    p_b: null,
    p_a_step: null,
    p_b_step: null,
    paired_diff: null,
    paired_diff_ci95: null,
    ref_pick_rate: null,
    substitutes: 0,
    keeps: [],
    sub_misses: {},
    tau_sub: null,
    sub_rollouts_per_candidate: null,
    forcing: emptyForcing(),
    elapsed_ms: null,
  }
}

/** 与 `chain-probe.effectiveBatchSize` 同规则（报告里要能看出 CI 是用几个 batch 估的）。 */
function effectiveBatchSizeForDiag(rollouts: number, configured: number): number {
  if (!Number.isInteger(configured) || configured <= 0) return 1
  return rollouts >= configured ? configured : 1
}

function logHalfWidthOf(pi: number, ci: [number, number] | null): number {
  if (ci === null || !(pi > 0) || !(ci[0] > 0) || !(ci[1] > 0)) return 0
  return (Math.log(ci[1]) - Math.log(ci[0])) / 2
}

function logSpaceHalfWidths(diags: readonly ChainStepDiagnosticV1[]): number {
  let sum = 0
  for (const d of diags) {
    if (d.pi_ci_half_width === null || d.pi_raw === null) continue
    const lo = Math.max(1e-6, d.pi_raw - d.pi_ci_half_width)
    const hi = Math.min(1, d.pi_raw + d.pi_ci_half_width)
    if (lo > 0 && hi > 0) sum += (Math.log(hi) - Math.log(lo)) / 2
  }
  return sum
}

function collectNaReasons(diags: readonly ChainStepDiagnosticV1[], top: readonly string[]): string[] {
  const out: string[] = [...top]
  for (const d of diags) {
    for (const r of d.na_reasons) {
      if (r === "dry_run") continue
      const text = `step ${d.step_index}: ${r}`
      if (!out.includes(text)) out.push(text)
    }
  }
  return out
}

/**
 * 镜像检验读数（提案 D9 / spec §6.2）。
 *
 * 优先找**严格镜像对**（同 seed + 相反 side）；`alternateFirstPlayer` 数据集中每局 seed 各不相同
 * （_w32-unlock: 10000–10005），无严格对时回落**相邻的相反 side 兄弟局**（同牌表、轮流先手），
 * 并把 `same_seed=false` 如实标注 —— 兄弟局**不能**用于反对称检验（不同随机流），只作锚点镜像读数。
 */
function mirrorCheckOf(
  scans: readonly GameScanRaw[],
  chosen: GameScanRaw,
  chain: ChainDeclarationInput,
  side: 0 | 1,
): ChainMirrorCheckV1 {
  const others = scans.filter((s) => s.row.side !== null && s.row.game_dir !== chosen.row.game_dir && s.row.side !== side)
  const strict =
    chosen.row.seed === null
      ? undefined
      : others.find((s) => s.row.seed === chosen.row.seed)
  const chosenIndex = scans.findIndex((s) => s.row.game_dir === chosen.row.game_dir)
  const siblings = scans.filter(
    (s, i) => s.row.side !== null && s.row.side !== side && Math.abs(i - chosenIndex) === 1,
  )
  const pair = strict ?? siblings[0]
  if (pair === undefined) {
    return {
      pair_game: null,
      pair_seed: chosen.row.seed,
      chosen_seed: chosen.row.seed,
      chosen_side: side,
      pair_side: null,
      same_seed: false,
      pair_anchored_prefix: null,
      status: "not_run",
      note: "扫描面内没有相反 side 的局 ⇒ 镜像检验不可做",
    }
  }
  const res = pair.perChain.get(chain.chain_id)
  const sameSeed = strict !== undefined
  return {
    pair_game: pair.row.game_dir,
    pair_seed: pair.row.seed,
    chosen_seed: chosen.row.seed,
    chosen_side: side,
    pair_side: pair.row.side,
    same_seed: sameSeed,
    pair_anchored_prefix: res?.anchored_prefix ?? null,
    status: "anchor_only",
    note: sameSeed
      ? "严格同种子镜像对；本轮只做**锚点镜像读数**，v_payoff 反对称 / π_i 近似不变的完整检验需在镜像局跑完整链（预算翻倍），留 W3.3.4（status=anchor_only）"
      : `数据集无同种子镜像对（每局 seed 不同）⇒ 对局 \`${pair.row.game_dir}\` 只是**相邻的相反 side 兄弟局**（same_seed=false）：不能用于反对称检验（随机流不同），只作锚点镜像读数；严格镜像检验需按同种子重采样（留 W3.3.4）`,
  }
}

async function writeReport(cli: ChainCli, report: ChainAttributionReportV1): Promise<void> {
  const outDir = cli.out === "" ? join(cli.runDir, "chain-attribution") : resolve(cli.out)
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, "chain-attribution.json"), `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  await writeFile(join(outDir, "chain-attribution.md"), `${formatChainAttributionReport(report)}\n`, "utf-8")
  console.log(
    JSON.stringify(
      {
        chain_id: report.chain_id,
        declared_by: report.declared_by,
        game_id: report.game_selection.chosen,
        anchored_prefix: report.anchors.filter((a) => a.anchored).length,
        steps: report.steps.length,
        pi: report.steps.map((s) => ({ step: s.step_index, pi_i: s.pi_i, ci95: s.pi_i_ci95 })),
        log_p_chain: report.log_p_chain,
        v_payoff: report.v_payoff,
        bottleneck_step: report.bottleneck_step,
        na_share: report.guardrails.na_share,
        consistency_gap: report.consistency_check.gap,
        rollouts: report.epoch.rollouts,
        dry_run: report.dry_run,
        elapsed_ms: report.elapsed_ms,
        out: outDir,
      },
      null,
      2,
    ),
  )
}

if (process.argv[1] && /run-chain-attribution\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
