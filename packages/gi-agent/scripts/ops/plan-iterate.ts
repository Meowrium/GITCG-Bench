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
 * plan-iterate — 单树决策计划的多轮反思迭代编排（`--mode anchor|cross-pool`）。
 *
 * 用法（gi-agent 包目录内）：
 *   pnpm exec gnx scripts/ops/plan-iterate.ts --config <anchor-exp.json> \
 *     --base-run <anchor 实验 run 目录> --out <迭代产物目录> \
 *     --seed 42071001 --rounds 5 [--reflect-concurrency 3] [--battle-concurrency 4]
 *   ... [--mode anchor|cross-pool] [--max-evidence-dirs 3] [--base-arm ctrl|anchor]
 *
 * ── A. anchor 模式（缺省；行为逐字节不变）────────────────────────────────
 * - 单元 = (model × deck × arm) 的 r0 单树计划（取自 base-run 的 plans/，拷入 out/plans/）；
 * - 每轮 r=1..rounds：先 reflect（plan:reflect 单树 legacy 模式，--evidence engine-only
 *   --patch --turns 4 harness；证据 = 上一轮该臂作为 side0 的两个批目录：X-X 与 X-对臂，
 *   r=1 时用 base-run 里 --seed 指定的 anchor 实验批），再 batch（4 配对全跑，与
 *   anchor-experiment 同构，产物供下一轮证据 + 本轮读数）；
 * - 幂等续跑：state.json 只记 done；失败隔离（reflect 失败的单元 batch 自动跳过，
 *   末尾汇总 exit 1）；
 * - 版本钉扎 fail-fast（与 anchor-experiment 一致）。
 *
 * ── B. cross-pool 模式（跨卡组池；`--mode cross-pool`）──────────────────
 * - 单元 = (model × deck)（arm 维度不适用）；
 * - r0 计划：base-run 的 plans 布局里 arm 维度在**文件名前缀**（anchor-experiment：
 *   `plans/<model>/<arm>.d<di>.r0.json`），故取 config `baseArm` / `--base-arm` 指定臂
 *   （缺省 `ctrl` = 主赛臂），拷入 `out/plans/<model>/pool.d<di>.r0.json`；版本钉扎断言同 anchor。
 *   池内候选标签 = `d<di>`（路径安全，进 arena 的 runs/ 目录名与排序键）。
 * - 每轮 r：reflect（单元 (model, deck)，证据见下）→ arena（**每模型一次**，候选 = 本轮该模型
 *   各卡组计划，池内 round-robin 全配对，`plan:arena` 一次调用出 BT 评级）。池按模型分而不跨模型
 *   混池的理由：reflect 证据归属 = 「本卡组执舵」的批目录，跨模型混池时同一 `runs/` 下混着别的
 *   模型的树 ⇒ 证据包与单元不再一一对应；且逐模型池才与 anchor 模式的 per-model 口径一致（模型间
 *   读数保持独立可比，不引入「池内模型强度差」这一额外混淆项）。
 * - reflect 证据映射：
 *     r = 1 → base-run 里 baseArm 作为 side0 的批目录（与 anchor 模式 side0Pairings 同口径，
 *             保持「r=1 证据来自基座实验」的既有约定）；
 *     r ≥ 2 → `<out>/arena/<model>/r<r-1>/runs/<本卡组标签>.vs.*` 全部目录（首标签 = side0
 *              执舵侧），按字典序；目录数超 `--max-evidence-dirs`（缺省 3）时截断并日志注明
 *              （长对局卡组 3 个对手目录的证据包实测可到 667k tokens 级 ⇒ context 防爆）；
 * - arena 参数：`--games` = config.gamesPerMatch，`--seed-base` = deriveSeed 同族派生
 *   （`["iterate-arena", <model>, <round>]`），`--allow-opponent-mismatch` **必带**
 *   （跨牌表池的两侧牌表必然不同 ⇒ 起草对手假设与执行对手错配，守卫放行但每次打印警告）；
 * - reflect 失败降级口径 = **沿用上一代实际参赛计划 + degraded 留痕**（不中止本轮）。
 *   理由：① reflect 是本编排唯一 LLM 环节（限速/超时/上下文超限都是常态失败），中止本轮
 *   会把一次单点失败放大成 K 个卡组全部作废；② 池内 round-robin 要求每标签都有可参赛计划，
 *   缺节点会让该卡组的所有配对消失、BT 图退化（连通子阵缩水 ⇒ 评级与 SE 都不可比）；
 *   ③ 「本轮无修订」本身就是合法状态，BT 评级仍有效（= 上一代强度），degraded 留痕让汇总
 *   可区分「无修订」与「修订后」，跨代/敏感性分析可据此剔除；
 *   ④ 与 anchor 模式的失败隔离口径一致（reflect 失败不阻断其余单元，末尾汇总 exit 1）。
 *   降级同样作用在 reflect 的基准树上：round r 的 reflect 读「上一轮实际参赛代」的计划文件
 *   （而非盲取 r-1），避免降级链断裂。
 * - 幂等：state.json `done` 按 (model, deck, round) 记 reflect、(model, round) 记 arena；
 *   另记 arena 的**阵容指纹**（label=effectiveRound 有序拼接）——降级单元事后补跑 reflect 会
 *   改变阵容 ⇒ 指纹不符即判定旧 arena 失效并重跑（避免「读数对应旧计划」的静默不一致）。
 * - 版本钉扎 fail-fast、并发池（reflect/battle 各自有界）、失败汇总 exit 1 全部复用 anchor 骨架。
 *
 * ── C. 种子池（`--seed-pools <seed-pools/1.json>` 或 config.seedPoolsFile；仅 anchor 模式）──
 * - 缺省不传 = 旧口径（每轮每格同一 `--seed`，产物逐字节不变）。
 * - 给出时：每个配对格从 **V_r** 的显式清单按 batchKey 码位序切成不重叠的 K 段（K =
 *   config.gamesPerMatch，复用 seed-pools.ts 的 allocateRatingBattleSeeds），写进 plan:batch 的
 *   `seeds` + `seedPool` ⇒ 逐局产物自带池标签、deriveVersion 与 frozenAt。跨轮不再复用同一 seed。
 * - 开跑前审计（fail-fast）：逐轮 V_r 容量、r≥2 的 E_r 存在性、编排侧 reflect 采样 seed 与池的
 *   预留冲突；r=1 的证据来自 base-run，池里没有 E_1 时只报警告（无法核对，不假装核对过）。
 * - 落 `<out>/seed-pools/manifest.json`（`plan-iterate-seed-manifest/1`）：逐轮 E_r/V_r 与逐批
 *   切片，确定性生成，供 A4（冻结 plan 样本外重跑）直接消费。
 *
 * 与 `pnpm run iterate`（src/automation/cli/）**不是一回事**：那条是 scoring evaluator 的
 * 训练→对比→报告闭环；本脚本是 one-shot 决策树（GamePlan）的「反思 → 对战 → 反思」代际编排。
 */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import type { Version } from "@gi-tcg/core"
import { parseGameVersion } from "../../src/runtime/plan-oneshot/version.js"
import { deriveSeed, injectedEnvOf, type TournamentModel } from "./tournament-config.js"
import { createSerializedSaver, runPool, spawnPnpmAsync } from "./async-pool.js"
import {
  allocateRatingBattleSeeds,
  parseSeedPoolsV1,
  ratingSeedsOf,
  reflectEvidenceSeedsOf,
  seedPoolBattleCapacityErrors,
  seedPoolReservationErrors,
  validateSeedPoolsV1,
  type SeedPoolReservation,
  type SeedPoolsV1,
} from "../../src/runtime/plan-oneshot/seed-pools.js"
import type { PlanTraceSeedPoolTag } from "../../src/runtime/plan-oneshot/trace.js"

// ── config ───────────────────────────────────────────────────────────────

interface IterateConfig {
  models: string[]
  models_api: Record<string, { baseUrl: string; model: string; apiKeyEnv: string; maxTokens?: number; reflectMaxTokens?: number }>
  environment: { label: string; gameVersion: string; decks: string[] }
  gamesPerMatch: number
  seeds: number[]
  /** 可选；cross-pool 模式的 r0 取臂（`--base-arm` 优先；anchor 模式忽略该键） */
  baseArm?: "ctrl" | "anchor"
  /**
   * 可选；种子池配置文件路径（`seed-pools/1`，与 tournament-config 的同名键对齐；`--seed-pools` 优先）。
   * 给出时 anchor 模式的 batch 从 V_r 的显式清单切片取种子（每轮、每个配对格各不相同），
   * 不再复用同一 `--seed`；缺省不传 = 旧 seedBase 梯，产物与行为逐字节不变。
   */
  seedPoolsFile?: string
}

async function loadConfig(path: string): Promise<{ config: IterateConfig; gameVersion: Version; models: TournamentModel[] }> {
  const raw = JSON.parse(await readFile(path, "utf-8")) as IterateConfig
  const errors: string[] = []
  const models: TournamentModel[] = []
  for (const name of raw.models ?? []) {
    const api = raw.models_api?.[name]
    if (!api?.baseUrl || !api?.model || !api?.apiKeyEnv) {
      errors.push(`models_api 缺少 ${name} 的 baseUrl/model/apiKeyEnv`)
      continue
    }
    models.push({
      name, baseUrl: api.baseUrl, model: api.model, apiKeyEnv: api.apiKeyEnv,
      ...(typeof api.maxTokens === "number" && Number.isInteger(api.maxTokens) && api.maxTokens >= 1
        ? { maxTokens: api.maxTokens } : {}),
      // reflect 专用输出上限（cross-pool 生效：多对手目录证据顶满上下文时压 completion 预留；
      // anchor 模式沿用 maxTokens/CLI 缺省，逐字节不变）
      ...(typeof api.reflectMaxTokens === "number" && Number.isInteger(api.reflectMaxTokens) && api.reflectMaxTokens >= 1
        ? { reflectMaxTokens: api.reflectMaxTokens } : {}),
    })
  }
  const gameVersion = parseGameVersion(raw.environment?.gameVersion)
  if (gameVersion === undefined) errors.push("environment.gameVersion 必填")
  if (!Array.isArray(raw.environment?.decks) || raw.environment.decks.length < 1) errors.push("environment.decks 必填")
  if (!Number.isInteger(raw.gamesPerMatch) || raw.gamesPerMatch < 1) errors.push("gamesPerMatch 必须 ≥1 整数")
  if (raw.seedPoolsFile !== undefined && (typeof raw.seedPoolsFile !== "string" || raw.seedPoolsFile.length === 0)) {
    errors.push("seedPoolsFile 若给出必须是非空字符串（路径；也可用 --seed-pools 覆盖）")
  }
  if (errors.length > 0) throw new Error(`iterate config 校验失败：\n${errors.map((e) => `  - ${e}`).join("\n")}`)
  return { config: raw, gameVersion: gameVersion as Version, models }
}

// ── 工具 ─────────────────────────────────────────────────────────────────

function tail(text: string, lines = 10): string {
  return text.trim().split("\n").slice(-lines).join("\n")
}

function clampConcurrency(raw: string | undefined, dflt: number): number {
  const n = Number(raw ?? dflt)
  if (!Number.isInteger(n) || n < 1) return dflt
  return Math.min(n, 8)
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${path}.tmp`
  await writeFile(tmp, text, "utf-8")
  try {
    await rename(tmp, path)
  } catch {
    await writeFile(path, text, "utf-8")
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function loadState(path: string): Promise<IterateState> {
  if (!existsSync(path)) return { done: {} }
  return JSON.parse(await readFile(path, "utf-8")) as IterateState
}

async function saveState(path: string, state: IterateState): Promise<void> {
  await writeJson(path, state)
}

// ── 读数结构 ─────────────────────────────────────────────────────────────

interface BatchSummaryLite {
  planId: string
  gameVersion: string
  games: number
  seedBase: number
  wins: number
  losses: number
  draws: number
  avgRounds: number
  avgCoverage: number
  fallbackRate: number
  perGame: Array<{ gameDir: string; seed: number; planSide: 0 | 1; winner: 0 | 1 | null; rounds: number }>
}

// ── 常量 ─────────────────────────────────────────────────────────────────

/** reflect 单次子进程超时（harness 4 轮 × 长推理模型单轮 20-40 分钟实测，4h 余量） */
const REFLECT_TIMEOUT_MS = 4 * 60 * 60 * 1000
const BATCH_TIMEOUT_MS = 2 * 60 * 60 * 1000
const REFLECT_ATTEMPTS = 3

const MATCHUPS = [
  { key: "ctrl-ctrl", planArm: "ctrl", oppArm: "ctrl" },
  { key: "anchor-anchor", planArm: "anchor", oppArm: "anchor" },
  { key: "ctrl-anchor", planArm: "ctrl", oppArm: "anchor" },
  { key: "anchor-ctrl", planArm: "anchor", oppArm: "ctrl" },
] as const
export type Arm = "ctrl" | "anchor"

/** arm 作为 side0（plan 侧）的配对 key 列表——reflect 证据目录（anchor 模式；纯函数） */
export function side0PairingsOf(arm: Arm): string[] {
  return MATCHUPS.filter((m) => m.planArm === arm).map((m) => m.key)
}

// ── 纯函数（模式 / 命名 / 证据映射 / 降级；单测在 plan-iterate.test.ts）────

export type IterateMode = "anchor" | "cross-pool"

/** `--mode` 解析（纯）：缺省/空串 = anchor；非法值返回 null（调用方打印 usage 并 exit 1） */
export function normalizeIterateMode(raw: string | undefined): IterateMode | null {
  if (raw === undefined || raw === "" || raw === "anchor") return "anchor"
  if (raw === "cross-pool") return "cross-pool"
  return null
}

/** cross-pool 池内候选标签 = `d<di>`（路径安全；进 arena runs/ 目录名与排序键） */
export function poolLabelsOf(deckCount: number): string[] {
  return Array.from({ length: Math.max(0, deckCount) }, (_, di) => `d${di}`)
}

/** 计划文件名（anchor 模式逐字节沿用旧形态 `<arm>.d<di>.r<r>.json`；cross-pool 用 `pool` 占臂位） */
export function planFileBaseName(arm: Arm | "pool", di: number, round: number): string {
  return `${arm}.d${di}.r${round}.json`
}

/** state.json done 键——anchor reflect（旧形态逐字节不变） */
export function anchorReflectKeyOf(model: string, di: number, arm: Arm, round: number): string {
  return `reflect|${model}|d${di}|${arm}|r${round}`
}

/** state.json done 键——cross-pool reflect（单元粒度 = (model, deck, round)） */
export function crossPoolReflectKeyOf(model: string, di: number, round: number): string {
  return `reflect|pool|${model}|d${di}|r${round}`
}

/** state.json done 键——cross-pool arena（每模型每轮一次） */
export function crossPoolArenaKeyOf(model: string, round: number): string {
  return `arena|pool|${model}|r${round}`
}

/** arena runs 目录名里本卡组作为 side0（执舵侧）的条目（`<label>.vs.*`），字典序（纯） */
export function side0RunDirNamesOf(runDirNames: readonly string[], label: string): string[] {
  const prefix = `${label}.vs.`
  return runDirNames.filter((n) => n.startsWith(prefix) && n.length > prefix.length).sort()
}

/** 证据目录上限解析（纯）：缺省 3；非法值回落 3；钳 1-64 */
export function clampMaxEvidenceDirs(raw: string | undefined): number {
  const n = Number(raw ?? 3)
  if (!Number.isInteger(n) || n < 1) return 3
  return Math.min(n, 64)
}

export interface EvidenceTruncation {
  kept: string[]
  dropped: string[]
}

/** 证据目录截断（纯）：按字典序取前 maxDirs 个；maxDirs < 1 = 不截断（防御性口径） */
export function truncateEvidenceDirs(dirs: readonly string[], maxDirs: number): EvidenceTruncation {
  const sorted = [...dirs].sort()
  if (!Number.isInteger(maxDirs) || maxDirs < 1) return { kept: sorted, dropped: [] }
  return { kept: sorted.slice(0, maxDirs), dropped: sorted.slice(maxDirs) }
}

/** cross-pool 证据目录选择（纯）：`<runsRoot>/<label>.vs.*` → 字典序 + 上限截断（正斜杠口径同 arena config） */
export function selectCrossPoolEvidenceDirs(
  runsRoot: string,
  label: string,
  runDirNames: readonly string[],
  maxDirs: number,
): EvidenceTruncation {
  const root = runsRoot.replace(/\\/g, "/").replace(/\/+$/, "")
  const names = side0RunDirNamesOf(runDirNames, label)
  return truncateEvidenceDirs(names.map((n) => `${root}/${n}`), maxDirs)
}

/**
 * 计划可用代 → 本轮实际参赛代（纯）：取 ≤ requestedRound 的最大可用代；
 * 无可用代返回 null（该卡组无任何计划可参赛）；degraded = 实际代 < 请求代。
 */
export function resolveEffectivePlanRound(
  availableRounds: readonly number[],
  requestedRound: number,
): { round: number; degraded: boolean } | null {
  const usable = availableRounds.filter((r) => Number.isInteger(r) && r <= requestedRound)
  if (usable.length === 0) return null
  const round = Math.max(...usable)
  return { round, degraded: round !== requestedRound }
}

export interface CrossPoolLineupEntry {
  label: string
  planFile: string
  effectiveRound: number
}

export interface CrossPoolLineup {
  /** 本轮参赛阵容（有序 = labels 序；arena 候选即此列表） */
  entries: CrossPoolLineupEntry[]
  /** 沿用上一代计划参赛的卡组（degraded 留痕） */
  degraded: Array<{ label: string; effectiveRound: number; requestedRound: number }>
  /** 无任何可用计划（r0 缺失）的卡组标签 */
  missing: string[]
}

/** 本轮参赛阵容（纯）：逐标签解析实际参赛代并映射到计划文件路径 */
export function crossPoolArenaLineupOf(input: {
  labels: readonly string[]
  requestedRound: number
  availableRoundsOf: (label: string) => readonly number[]
  planFileOf: (label: string, round: number) => string
}): CrossPoolLineup {
  const entries: CrossPoolLineupEntry[] = []
  const degraded: CrossPoolLineup["degraded"] = []
  const missing: string[] = []
  for (const label of input.labels) {
    const eff = resolveEffectivePlanRound(input.availableRoundsOf(label), input.requestedRound)
    if (eff === null) {
      missing.push(label)
      continue
    }
    entries.push({ label, planFile: input.planFileOf(label, eff.round), effectiveRound: eff.round })
    if (eff.degraded) degraded.push({ label, effectiveRound: eff.round, requestedRound: input.requestedRound })
  }
  return { entries, degraded, missing }
}

/** 阵容指纹（纯）：`<label>=<effectiveRound>` 有序拼接——arena 幂等判据的键 */
export function arenaLineupFingerprintOf(entries: readonly CrossPoolLineupEntry[]): string {
  return entries.map((e) => `${e.label}=${e.effectiveRound}`).join(",")
}

/** arena 幂等判据（纯）：done 且记录指纹与当前阵容一致才复用旧读数 */
export function arenaIsUpToDate(done: boolean, recordedFingerprint: string | undefined, currentFingerprint: string): boolean {
  return done && recordedFingerprint === currentFingerprint
}

export interface DegradedRecord {
  requestedRound: number
  effectiveRound: number
  at: string
}

/** degraded 留痕更新（纯）：清掉本 arena key 下的旧留痕（reflect 补跑后降级可能消失），写入本次降级项 */
export function applyDegradationRecords(
  existing: Readonly<Record<string, DegradedRecord>>,
  arenaKey: string,
  degraded: ReadonlyArray<{ label: string; effectiveRound: number; requestedRound: number }>,
  at: string,
): Record<string, DegradedRecord> {
  const out: Record<string, DegradedRecord> = {}
  const prefix = `${arenaKey}|`
  for (const [k, v] of Object.entries(existing)) {
    if (!k.startsWith(prefix)) out[k] = v
  }
  for (const d of degraded) {
    out[`${prefix}${d.label}`] = { requestedRound: d.requestedRound, effectiveRound: d.effectiveRound, at }
  }
  return out
}

export interface ArenaInvocation {
  candidates: ReadonlyArray<{ label: string; planFile: string }>
  games: number
  seedBase: number
  outDir: string
  concurrency: number
  gameVersion: string
}

/**
 * `plan:arena` argv 装配（纯）：池内全配对 + 固定 lean trace。
 * `--allow-opponent-mismatch` **恒带**（跨牌表池的两侧牌表必然不同，守卫必拦；放行后警告语义保留）。
 * 路径一律规范成正斜杠（§6.6 的 MSYS/ENOENT 坑）。
 */
export function arenaArgsOf(inv: ArenaInvocation): string[] {
  const slash = (p: string): string => p.replace(/\\/g, "/")
  const args: string[] = []
  for (const c of inv.candidates) args.push("--candidate", `${c.label}=${slash(c.planFile)}`)
  args.push("--games", String(inv.games))
  args.push("--seed-base", String(inv.seedBase))
  args.push("--out", slash(inv.outDir))
  args.push("--concurrency", String(inv.concurrency))
  args.push("--game-version", inv.gameVersion)
  args.push("--trace-signatures", "lean")
  args.push("--allow-opponent-mismatch")
  return args
}

/** arena seed 派生（纯；与 `deriveSeed` 同族：seedBase + fnv1a(...) % 100000） */
export function arenaSeedOf(seedBase: number, model: string, round: number): number {
  return deriveSeed(seedBase, ["iterate-arena", model, String(round)])
}

/** arena 子进程超时（纯）：配对批数 × 单批预算，钳 BATCH_TIMEOUT_MS – 24h */
export function arenaTimeoutMsOf(deckCount: number, batchTimeoutMs: number): number {
  const pairs = Math.max(1, (deckCount * (deckCount - 1)) / 2)
  return Math.min(Math.max(pairs * 2 * batchTimeoutMs, batchTimeoutMs), 24 * 60 * 60 * 1000)
}

/** plan:arena 报告的最小结构（只读汇总所需；JSON.parse 后 cast） */
export interface ArenaReportLite {
  nodes: Array<{ id: string; planId?: string }>
  nodeReadings: Array<{
    id: string
    winRate: number | null
    draws: number
    decisiveShare: number | null
    stallShare: number | null
    games: number
  }>
  bt: {
    primary: {
      anchorId: string | null
      ratings: Record<string, number>
      ratingStandardErrors: Record<string, number | null>
      ratingsElo: Record<string, number>
      unrateableIds: string[]
      disconnectedIds: string[]
    }
  }
}

export interface ArenaNodeRow {
  label: string
  planId: string
  /** BT 评级（logit 尺度；锚定节点 = 0）；不可识别 ⇒ null（**不得读作 0**） */
  rating: number | null
  se: number | null
  elo: number | null
  winRate: number | null
  draws: number
  decisiveShare: number | null
  stallShare: number | null
  games: number
  unrateable: boolean
}

/** arena 报告 → 逐节点读数行（纯；节点序 = 报告 nodes 序） */
export function arenaNodeRowsOf(report: ArenaReportLite): ArenaNodeRow[] {
  const bt = report.bt?.primary
  const byId = new Map((report.nodeReadings ?? []).map((n) => [n.id, n]))
  return (report.nodes ?? []).map((n) => {
    const reading = byId.get(n.id)
    const rating = bt?.ratings?.[n.id]
    const unrateable = rating === undefined
      || (bt?.unrateableIds ?? []).includes(n.id)
      || (bt?.disconnectedIds ?? []).includes(n.id)
    return {
      label: n.id,
      planId: n.planId ?? "",
      rating: unrateable ? null : rating!,
      se: unrateable ? null : (bt?.ratingStandardErrors?.[n.id] ?? null),
      elo: unrateable ? null : (bt?.ratingsElo?.[n.id] ?? null),
      winRate: reading?.winRate ?? null,
      draws: reading?.draws ?? 0,
      decisiveShare: reading?.decisiveShare ?? null,
      stallShare: reading?.stallShare ?? null,
      games: reading?.games ?? 0,
      unrateable,
    }
  })
}

// ── 主流程 ───────────────────────────────────────────────────────────────

// ── A5：plan-iterate × 种子池（seed-pools/1；只接 anchor 模式的 batch）──────────
//
// 职责边界（与 model-tournament 对齐但不重复实现）：
// - 池 schema / 解析 / 校验 / 轮换 / 访问控制 / 碰撞检查全部沿用 seed-pools.ts，本文件不重写任何判据；
//   分配复用 allocateRatingBattleSeeds（与锦标赛的 battleBatchSeedsOf 同一函数）。
// - 本文件的职责只有三件：① 决定「哪一轮哪个配对格用 V_r 的哪一段」，② 把切片写进 plan:batch 的
//   seeds + seedPool（产物因此自带池标签），③ 落一份稳定的种子清单供 A4（冻结 plan 样本外重跑）消费。
// - cross-pool 模式不接受池配置：它的对局种子由 plan:arena 内部按 --seed-base 派生，静默忽略池会
//   假装隔离，故 fail-fast（见 iterateSeedPoolAuditOf）。

/** 一个配对格在某轮的池种子切片（纯；字段与对局产物 PlanBatchConfig.seedPool 同形） */
export interface IterateBatchSeedAssignment {
  batchKey: string
  seeds: number[]
  /** 旧字段保留：= 本切片第一个 raw seed（不参与展开） */
  seedBase: number
  seedPool: PlanTraceSeedPoolTag
}

/**
 * 逐配对格的池种子切片（纯）：按 batchKeys 的码位序做无重叠切片，第 i 个批取
 * V_r.rawSeeds[i*K .. (i+1)*K)。同轮各批互不重叠；跨轮不重叠由 V_r 清单本身保证。
 * 池缺该代次或容量不足 ⇒ 抛错（fail-fast，不静默退化到 seedBase 梯）。
 */
export function iterateBatchSeedAssignmentsOf(input: {
  seedPools: SeedPoolsV1
  round: number
  batchKeys: readonly string[]
  seedsPerBatch: number
}): IterateBatchSeedAssignment[] {
  const sorted = [...input.batchKeys].sort()
  return sorted.map((batchKey) => {
    const allocation = allocateRatingBattleSeeds(input.seedPools, {
      round: input.round,
      batchKey,
      roundBatchKeys: sorted,
      seedsPerBatch: input.seedsPerBatch,
    })
    return {
      batchKey,
      seeds: [...allocation.seeds],
      seedBase: allocation.seedBase,
      seedPool: {
        poolId: allocation.poolId,
        pool: allocation.pool,
        deriveVersion: allocation.deriveVersion,
        frozenAt: allocation.frozenAt,
      },
    }
  })
}

/**
 * iterate 自身辅助随机源的预留清单（纯）：reflect 的 LLM 采样 seed（每个 (model, deck, arm, round) 一个）。
 * 池隔离要求「编排侧随机源与池 raw / 派生值不重叠」，故把这份清单交给 seedPoolReservationErrors 审计。
 */
export function iterateAuxReservationsOf(input: {
  seed: number
  models: readonly string[]
  decks: number
  rounds: number
}): SeedPoolReservation[] {
  const reservations: SeedPoolReservation[] = []
  for (const model of input.models) {
    for (let di = 0; di < input.decks; di++) {
      for (const arm of ["ctrl", "anchor"] as const) {
        for (let r = 1; r <= input.rounds; r++) {
          reservations.push({
            label: `plan-iterate:reflect:${model}:d${di}:${arm}:r${r}`,
            seeds: [deriveSeed(input.seed, ["iterate-reflect", model, di, arm, r])],
          })
        }
      }
    }
  }
  return reservations
}

/**
 * 开跑前的池审计（纯）：返回 errors（阻断）与 warnings（不阻断但必须打印）。
 * 覆盖：模式边界、逐轮 V_r 容量、r≥2 的 E_r 存在性（轮换等式由 validateSeedPoolsV1 校验）、
 * 编排侧辅助随机源的预留冲突，以及 r=1 证据归属不可核对的显式警告。
 */
export function iterateSeedPoolAuditOf(input: {
  seedPools: SeedPoolsV1
  mode: IterateMode
  rounds: number
  batchCount: number
  seedsPerBatch: number
  seed: number
  models: readonly string[]
  decks: number
}): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  if (input.mode !== "anchor") {
    errors.push(
      "--seed-pools 只接 anchor 模式的 batch：cross-pool 的对局种子由 plan:arena 内部按 --seed-base 派生，"
        + "池清单进不了 arena，静默忽略会假装隔离；请改用 --mode anchor 或去掉池配置",
    )
    return { errors, warnings }
  }
  for (let r = 1; r <= input.rounds; r++) {
    errors.push(
      ...seedPoolBattleCapacityErrors(input.seedPools, {
        round: r,
        batchCount: input.batchCount,
        seedsPerBatch: input.seedsPerBatch,
      }),
    )
    if (r >= 2) {
      try {
        reflectEvidenceSeedsOf(input.seedPools, r)
      } catch (error) {
        errors.push(`r=${r} 的 reflect 证据要求 E_${r}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  try {
    reflectEvidenceSeedsOf(input.seedPools, 1)
  } catch {
    warnings.push(
      "池里没有 E_1：r=1 的证据来自 --base-run 的 seed 批（本脚本无法核对它用的是 E_1）；"
        + "要让 r=1 也可核对，请在池配置里显式声明 E_1 并用它跑 base-run",
    )
  }
  errors.push(
    ...seedPoolReservationErrors(
      input.seedPools,
      iterateAuxReservationsOf({ seed: input.seed, models: input.models, decks: input.decks, rounds: input.rounds }),
    ),
  )
  return { errors, warnings }
}

/** A4 用的稳定种子清单（plan-iterate-seed-manifest/1）：逐轮 E_r / V_r + 逐批切片 */
export interface IterateSeedManifestV1 {
  schema: "plan-iterate-seed-manifest/1"
  source: { seedPoolsFile: string; deriveVersion: number; frozenAt: string }
  mode: "anchor"
  gameVersion: string
  models: string[]
  decks: number
  gamesPerMatch: number
  rounds: number
  /** 稳定口径：rounds 升序、batches 按 batchKey 码位序、seeds 保持池清单序（切片已升序） */
  schedule: Array<{
    round: number
    /** reflect 允许读的证据池 E_r（= 上一代 V_{r-1}）；r=1 为 base-run 的外部批，故为 null */
    evidence: { poolId: string; round: number; rawSeeds: number[] } | null
    rating: { poolId: string; round: number; rawSeeds: number[] }
    batches: IterateBatchSeedAssignment[]
  }>
  notes: string[]
}

/** 清单构造（纯）：只读池配置与批 key，不读盘不写盘（写盘在 main 的一次性调用里） */
export function iterateSeedManifestOf(input: {
  seedPools: SeedPoolsV1
  seedPoolsFile: string
  gameVersion: string
  models: readonly string[]
  decks: number
  gamesPerMatch: number
  rounds: number
  roundBatchKeys: ReadonlyArray<readonly string[]>
}): IterateSeedManifestV1 {
  const schedule: IterateSeedManifestV1["schedule"] = []
  for (let r = 1; r <= input.rounds; r++) {
    const rating = ratingSeedsOf(input.seedPools, r)
    let evidence: { poolId: string; round: number; rawSeeds: number[] } | null = null
    if (r >= 2) {
      const pool = reflectEvidenceSeedsOf(input.seedPools, r)
      evidence = { poolId: pool.id, round: r, rawSeeds: [...pool.rawSeeds] }
    }
    schedule.push({
      round: r,
      evidence,
      rating: { poolId: rating.id, round: r, rawSeeds: [...rating.rawSeeds] },
      batches: iterateBatchSeedAssignmentsOf({
        seedPools: input.seedPools,
        round: r,
        batchKeys: input.roundBatchKeys[r - 1] ?? [],
        seedsPerBatch: input.gamesPerMatch,
      }),
    })
  }
  return {
    schema: "plan-iterate-seed-manifest/1",
    source: {
      seedPoolsFile: input.seedPoolsFile,
      deriveVersion: input.seedPools.deriveVersion,
      frozenAt: input.seedPools.frozenAt,
    },
    mode: "anchor",
    gameVersion: input.gameVersion,
    models: [...input.models],
    decks: input.decks,
    gamesPerMatch: input.gamesPerMatch,
    rounds: input.rounds,
    schedule,
    notes: [
      "seeds 来自 V_r 的显式清单按 batchKey 码位序无重叠切片（allocateRatingBattleSeeds），不再复用 --seed。",
      "r=1 的 reflect 证据来自 --base-run 的 seed 批，本清单不声明它属于哪个池（池里无 E_1 时尤其如此）。",
      "r>=2 的 evidence 字段 = E_r（reflect 可读），按轮换应等于 V_{r-1}；等式由 validateSeedPoolsV1 校验。",
      "同一 (batchKey, round) 的 seeds 在重跑时逐字节相同 ⇒ 幂等续跑不会换种子。",
    ],
  }
}

/** 读 + 校验池配置（IO 薄壳；错误一次性列全，fail-fast） */
export async function loadSeedPoolsFile(path: string): Promise<SeedPoolsV1> {
  const raw: unknown = JSON.parse(await readFile(path, "utf-8"))
  const parsed = parseSeedPoolsV1(raw)
  if (parsed.config === null) {
    throw new Error("种子池配置不可用（" + path + "）：\n" + parsed.errors.map((e) => "  - " + e).join("\n"))
  }
  const validation = validateSeedPoolsV1(parsed.config)
  if (validation.errors.length > 0) {
    throw new Error("种子池配置校验失败（" + path + "）：\n" + validation.errors.map((e) => "  - " + e).join("\n"))
  }
  for (const warning of validation.warnings) console.warn("[seed-pools] " + warning)
  return parsed.config
}
const USAGE = "usage: plan-iterate -- --config <anchor-exp.json> --base-run <dir> --out <dir> --seed N --rounds N "
  + "[--mode anchor|cross-pool] [--max-evidence-dirs 3] [--base-arm ctrl|anchor] "
  + "[--reflect-concurrency 3] [--battle-concurrency 4] [--seed-pools <seed-pools.json>]"

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const configPath = get("config")
  const baseRunArg = get("base-run")
  const outArg = get("out")
  const seedRaw = get("seed")
  const roundsRaw = get("rounds")
  const modeRaw = get("mode")
  const mode = normalizeIterateMode(modeRaw)
  if (mode === null) {
    console.error(`--mode 非法：${String(modeRaw)}（可选 anchor | cross-pool）\n${USAGE}`)
    process.exit(1)
  }
  if (!configPath || !baseRunArg || !outArg || !seedRaw || !roundsRaw) {
    console.error(USAGE)
    process.exit(1)
  }
  const seed = Number(seedRaw)
  const rounds = Number(roundsRaw)
  if (!Number.isInteger(seed) || !Number.isInteger(rounds) || rounds < 1) {
    console.error("--seed/--rounds 必须是整数（rounds ≥1）")
    process.exit(1)
  }
  const giRoot = process.cwd()
  const out = resolve(giRoot, outArg)
  const baseRun = resolve(giRoot, baseRunArg)
  const { config, gameVersion, models } = await loadConfig(configPath)
  await mkdir(out, { recursive: true })
  const decks = config.environment.decks
  const reflectConcurrency = clampConcurrency(get("reflect-concurrency"), 3)
  const battleConcurrency = clampConcurrency(get("battle-concurrency"), 4)

  if (mode === "cross-pool") {
    // A5：池隔离只覆盖 anchor 模式的 batch；cross-pool 的对局种子由 plan:arena 内部派生，
    // 静默忽略池会假装隔离 ⇒ 这里 fail-fast（与 iterateSeedPoolAuditOf 同一判据）。
    if ((get("seed-pools") ?? config.seedPoolsFile) !== undefined) {
      console.error(
        "--seed-pools 只接 anchor 模式的 batch：cross-pool 的对局种子由 plan:arena 内部按 --seed-base 派生，"
          + "池清单进不了 arena；请去掉池配置或改用 --mode anchor",
      )
      process.exit(1)
    }
    const baseArmRaw = get("base-arm") ?? config.baseArm
    if (baseArmRaw !== undefined && baseArmRaw !== "ctrl" && baseArmRaw !== "anchor") {
      console.error(`--base-arm / config.baseArm 非法：${String(baseArmRaw)}（可选 ctrl | anchor）\n${USAGE}`)
      process.exit(1)
    }
    await runCrossPoolMode({
      giRoot, out, baseRun, baseRunArg, config, gameVersion, models, decks, seed, rounds,
      reflectConcurrency, battleConcurrency,
      maxEvidenceDirs: clampMaxEvidenceDirs(get("max-evidence-dirs")),
      baseArm: baseArmRaw ?? "ctrl",
    })
    return
  }

  console.log(`plan-iterate：models=${config.models.join(",")}，decks=${config.environment.decks.length}，seed=${seed}，rounds=${rounds}，out=${out}`)

  const statePath = join(out, "state.json")
  const state = await loadState(statePath)
  const saveStateSerialized = createSerializedSaver(() => saveState(statePath, state))
  const failures: Array<{ key: string; stage: string; error: string }> = []

  const planPath = (model: string, arm: Arm, di: number, r: number): string =>
    join(out, "plans", model, planFileBaseName(arm, di, r))

  // ── 0. r0 计划落位（从 base-run 拷入 out/plans，幂等）──
  for (const model of models) {
    for (let di = 0; di < decks.length; di++) {
      for (const arm of ["ctrl", "anchor"] as const) {
        const src = join(baseRun, "plans", model.name, planFileBaseName(arm, di, 0))
        const dst = planPath(model.name, arm, di, 0)
        if (!existsSync(dst)) {
          if (!existsSync(src)) {
            failures.push({ key: `r0|${model.name}|d${di}|${arm}`, stage: "r0", error: `base-run 缺 r0 计划：${src}` })
            continue
          }
          const plan = JSON.parse(await readFile(src, "utf-8")) as { context?: { gameVersion?: string } }
          if (plan.context?.gameVersion !== gameVersion) {
            console.error(`r0 计划（${src}）版本 ${String(plan.context?.gameVersion)} 与环境版本 ${gameVersion} 不一致——版本错配 fail-fast`)
            process.exit(1)
          }
          await writeJson(dst, plan)
        }
      }
    }
  }

  // 证据目录：r=1 → base-run 的 seed 批；r≥2 → 本目录上一轮批
  const evidenceDirs = (model: string, di: number, arm: Arm, r: number): string[] => {
    const pairings = side0PairingsOf(arm)
    if (r === 1) return pairings.map((p) => join(baseRun, "batches", model, `d${di}`, String(seed), p))
    return pairings.map((p) => join(out, "batches", model, `d${di}`, `r${r - 1}`, p))
  }

  // ── A5：种子池（给出时逐轮逐格从 V_r 切片；缺省不启用，行为逐字节不变）──
  const seedPoolsArg = get("seed-pools") ?? config.seedPoolsFile
  const seedPoolsResolved = seedPoolsArg !== undefined ? resolve(giRoot, seedPoolsArg) : undefined
  let seedPools: SeedPoolsV1 | undefined
  if (seedPoolsResolved !== undefined) {
    try {
      seedPools = await loadSeedPoolsFile(seedPoolsResolved)
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    }
    const audit = iterateSeedPoolAuditOf({
      seedPools,
      mode,
      rounds,
      batchCount: models.length * decks.length * MATCHUPS.length,
      seedsPerBatch: config.gamesPerMatch,
      seed,
      models: models.map((model) => model.name),
      decks: decks.length,
    })
    for (const warning of audit.warnings) console.warn(`[seed-pools] 警告：${warning}`)
    if (audit.errors.length > 0) {
      console.error(`种子池审计失败（${audit.errors.length} 项）：\n` + audit.errors.map((e) => `  - ${e}`).join("\n"))
      process.exit(1)
    }
    console.log(`[seed-pools] 已启用：${seedPoolsResolved}（V_r 逐轮切片，${config.gamesPerMatch} seeds/批）`)
  }

  // 逐轮批 key（与 batch state 键同形；码位序由装配函数内部排序）
  const batchKeysForRound = (round: number): string[] => {
    const keys: string[] = []
    for (const model of models) {
      for (let di = 0; di < decks.length; di++) {
        for (const m of MATCHUPS) keys.push(`batch|${model.name}|d${di}|r${round}|${m.key}`)
      }
    }
    return keys
  }

  // A4 用的稳定种子清单：开跑前一次写盘（内容确定性 ⇒ 与断点续跑无关）
  if (seedPools !== undefined) {
    const manifest = iterateSeedManifestOf({
      seedPools,
      seedPoolsFile: seedPoolsResolved as string,
      gameVersion,
      models: models.map((model) => model.name),
      decks: decks.length,
      gamesPerMatch: config.gamesPerMatch,
      rounds,
      roundBatchKeys: Array.from({ length: rounds }, (_, index) => batchKeysForRound(index + 1)),
    })
    await writeJson(join(out, "seed-pools", "manifest.json"), manifest)
    console.log(`[seed-pools] 种子清单：${join(out, "seed-pools", "manifest.json")}（${manifest.schedule.length} 轮 × ${manifest.schedule[0]?.batches.length ?? 0} 批）`)
  }

  for (let r = 1; r <= rounds; r++) {
    // ── reflect（LLM；幂等、失败隔离）──
    interface ReflectTask { model: TournamentModel; di: number; arm: Arm }
    const reflectTasks: ReflectTask[] = []
    for (const model of models) {
      for (let di = 0; di < decks.length; di++) {
        for (const arm of ["ctrl", "anchor"] as const) reflectTasks.push({ model, di, arm })
      }
    }
    await runPool(reflectTasks, reflectConcurrency, async (t) => {
      const { model, di, arm } = t
      const key = anchorReflectKeyOf(model.name, di, arm, r)
      const outFile = planPath(model.name, arm, di, r)
      if (state.done[key] === true) return
      if (existsSync(outFile) && JSON.parse(await readFile(outFile, "utf-8").catch(() => "{}")).planId) {
        state.done[key] = true
        await saveStateSerialized()
        return
      }
      const prevPlan = planPath(model.name, arm, di, r - 1)
      if (!existsSync(prevPlan)) return // 上一代缺失（reflect 曾失败）——跳过
      const dirs = evidenceDirs(model.name, di, arm, r)
      if (dirs.some((d) => !existsSync(join(d, "summary.json")))) return // 证据批未就绪
      let envInjection: NodeJS.ProcessEnv
      try {
        envInjection = injectedEnvOf(model)
      } catch (e) {
        failures.push({ key, stage: "reflect", error: e instanceof Error ? e.message : String(e) })
        await saveStateSerialized()
        return
      }
      const seedR = deriveSeed(seed, ["iterate-reflect", model.name, di, arm, r])
      const args = [
        "--run-dir", dirs.join(","),
        "--side", "0",
        "--out", outFile,
        "--evidence", "engine-only",
        // patch 修订协议（harness 多轮限定）：修订走受限 ops 合并而非整树重写，改动面可控
        "--patch",
        "--turns", "4",
        "--seed", String(seedR),
        "--temperature", "0.2",
        "--model", model.model,
        "--stream",
        ...(model.maxTokens !== undefined ? ["--max-tokens", String(model.maxTokens)] : []),
      ]
      let ok = false
      let lastOutput = ""
      for (let attempt = 1; attempt <= REFLECT_ATTEMPTS; attempt++) {
        console.log(`[reflect] ${key}（attempt ${attempt}/${REFLECT_ATTEMPTS}）`)
        const r2 = await spawnPnpmAsync(["run", "plan:reflect", "--", ...args], { cwd: giRoot, env: envInjection, timeoutMs: REFLECT_TIMEOUT_MS })
        if (r2.ok) { ok = true; break }
        lastOutput = r2.output
        console.error(`[reflect] ${key} attempt ${attempt} 失败：\n${tail(r2.output)}`)
        if (attempt < REFLECT_ATTEMPTS) await sleep(5000)
      }
      if (ok) state.done[key] = true
      else failures.push({ key, stage: "reflect", error: tail(lastOutput, 8) })
      await saveStateSerialized()
    })

    // ── batch（零 LLM；4 配对同构 anchor-experiment；幂等）──
    interface BatchTask { model: TournamentModel; di: number; m: (typeof MATCHUPS)[number] }
    const batchTasks: BatchTask[] = []
    for (const model of models) {
      for (let di = 0; di < decks.length; di++) {
        for (const m of MATCHUPS) batchTasks.push({ model, di, m })
      }
    }
    // A5：本轮逐格池切片（seedPools 未启用 ⇒ null，沿用旧 seed 梯）
    const seedAssignmentsByKey = seedPools === undefined
      ? null
      : new Map(
        iterateBatchSeedAssignmentsOf({
          seedPools,
          round: r,
          batchKeys: batchKeysForRound(r),
          seedsPerBatch: config.gamesPerMatch,
        }).map((assignment) => [assignment.batchKey, assignment] as const),
      )
    await runPool(batchTasks, battleConcurrency, async (t) => {
      const { model, di, m } = t
      const key = `batch|${model.name}|d${di}|r${r}|${m.key}`
      const batchDir = join(out, "batches", model.name, `d${di}`, `r${r}`, m.key)
      const summaryFile = join(batchDir, "summary.json")
      if (state.done[key] === true) return
      const planFile = planPath(model.name, m.planArm, di, r)
      const oppFile = planPath(model.name, m.oppArm, di, r)
      if (!existsSync(planFile) || !existsSync(oppFile)) return // reflect 未就绪
      // 版本钉扎断言（fail-fast）
      for (const [what, p] of [["plan", planFile], ["opponent", oppFile]] as const) {
        const plan = JSON.parse(await readFile(p, "utf-8")) as { context?: { gameVersion?: string } }
        if (plan.context?.gameVersion !== gameVersion) {
          console.error(`${what}（${p}）版本 ${String(plan.context?.gameVersion)} 与环境版本 ${gameVersion} 不一致——版本错配 fail-fast`)
          process.exit(1)
        }
      }
      const assignment = seedAssignmentsByKey?.get(key)
      const batchConfig = {
        planFile,
        opponent: { type: "plan", planFile: oppFile },
        opponentDeckCode: decks[di]!,
        // 池启用：games 必须 = seeds 数（plan:batch 的硬校验）；缺省：仍用 gamesPerMatch
        games: assignment === undefined ? config.gamesPerMatch : assignment.seeds.length,
        // 池启用：seedBase 只是旧字段（= 切片首 seed）；缺省：旧口径「全部轮次同 seedBase」
        seedBase: assignment === undefined ? seed : assignment.seedBase,
        ...(assignment !== undefined ? { seeds: assignment.seeds, seedPool: assignment.seedPool } : {}),
        alternateFirstPlayer: true,
        concurrency: 1,
        outDir: batchDir,
        gameVersion,
        traceSignatures: "lean",
      }
      const cfgPath = join(out, "configs", `${key.replace(/[^A-Za-z0-9._-]/g, "__")}.json`)
      await writeJson(cfgPath, batchConfig)
      console.log(
        `[batch] ${key}（${batchConfig.games} 局${assignment === undefined ? "" : `，池 ${assignment.seedPool.poolId} seeds ${assignment.seeds[0]}..${assignment.seeds[assignment.seeds.length - 1]}`}）`,
      )
      const r2 = await spawnPnpmAsync(["run", "plan:batch", "--", cfgPath], { cwd: giRoot, timeoutMs: BATCH_TIMEOUT_MS })
      if (!r2.ok) {
        failures.push({ key, stage: "batch", error: tail(r2.output, 10) })
        await saveStateSerialized()
        return
      }
      state.done[key] = true
      await saveStateSerialized()
    })

    console.log(`[round ${r}] 完成（state done=${Object.keys(state.done).length}，累计失败 ${failures.length}）`)
  }

  // ── 读数：逐轮 per-arm coverage/fallback/rounds + 臂对臂（anchor 视角）──
  interface RoundReading {
    perArm: Record<string, { coverage: number[]; fallback: number[]; rounds: number[] }>
    armVsArm: Record<string, { win: number; loss: number; draw: number }> // model → anchor 视角
  }
  const readRound = (r: number): RoundReading => {
    const reading: RoundReading = { perArm: {}, armVsArm: {} }
    for (const model of models) {
      for (let di = 0; di < decks.length; di++) {
        for (const m of MATCHUPS) {
          const summaryFile = join(out, "batches", model.name, `d${di}`, `r${r}`, m.key, "summary.json")
          if (!existsSync(summaryFile)) continue
          const s = JSON.parse(requireRead(summaryFile)) as BatchSummaryLite
          const k = `${model.name}|${m.planArm}`
          reading.perArm[k] ??= { coverage: [], fallback: [], rounds: [] }
          reading.perArm[k]!.coverage.push(s.avgCoverage)
          reading.perArm[k]!.fallback.push(s.fallbackRate)
          reading.perArm[k]!.rounds.push(s.avgRounds)
          if (m.planArm !== m.oppArm) {
            const anchorIsP1 = m.planArm === "anchor"
            for (const g of s.perGame) {
              const rel = g.winner === null ? "draw" : g.winner === g.planSide ? "p1" : "p2"
              const anchorWon = rel === "draw" ? null : (rel === "p1") === anchorIsP1
              const bucket = anchorWon === null ? "draw" : anchorWon ? "win" : "loss"
              const cell = reading.armVsArm[model.name] ??= { win: 0, loss: 0, draw: 0 }
              cell[bucket]++
            }
          }
        }
      }
    }
    return reading
  }
  const requireRead = (p: string): string => readFileSync(p, "utf-8")
  const mean = (xs: number[]): number => (xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

  const lines: string[] = []
  lines.push(`# 单树迭代读数（plan-iterate；base-run=${baseRunArg}，seed=${seed}，rounds=${rounds}）`, "")
  lines.push("## 逐轮臂对臂战绩（anchor 视角 胜-负-平；每格 = 8 卡组 × 2 对向 × games）", "")
  lines.push("| 轮 | 模型 | anchor 胜 | 负 | 平 | anchor 胜率(不含平) |", "|---|---|---|---|---|---|")
  const summaryRounds: unknown[] = []
  for (let r = 0; r <= rounds; r++) {
    // r=0 读 base-run 的 seed 批
    const reading = r === 0 ? readBaseRound() : readRound(r)
    summaryRounds.push({ round: r, perArm: Object.fromEntries(Object.entries(reading.perArm).map(([k, v]) => [k, {
      coverage: mean(v.coverage), fallbackRate: mean(v.fallback), avgRounds: mean(v.rounds), batches: v.coverage.length,
    }])), armVsArm: reading.armVsArm })
    for (const model of models) {
      const v = reading.armVsArm[model.name]
      if (!v) continue
      const wr = v.win + v.loss > 0 ? (100 * v.win / (v.win + v.loss)).toFixed(1) + "%" : "—"
      lines.push(`| r${r} | ${model.name} | ${v.win} | ${v.loss} | ${v.draw} | ${wr} |`)
    }
  }
  lines.push("", "## 逐轮 per-arm 口径（coverage / fallback / avgRounds 跨批均值）", "")
  lines.push("| 轮 | 模型 | 臂 | coverage | fallback | avgRounds | 批数 |", "|---|---|---|---|---|---|---|")
  for (let r = 0; r <= rounds; r++) {
    const sr = summaryRounds[r] as { perArm: Record<string, { coverage: number; fallbackRate: number; avgRounds: number; batches: number }> }
    for (const [k, v] of Object.entries(sr.perArm)) {
      const [model, arm] = k.split("|")
      lines.push(`| r${r} | ${model} | ${arm} | ${(v.coverage * 100).toFixed(1)}% | ${(v.fallbackRate * 100).toFixed(1)}% | ${v.avgRounds.toFixed(1)} | ${v.batches} |`)
    }
  }
  await mkdir(out, { recursive: true })
  await writeFile(join(out, "summary.md"), lines.join("\n") + "\n", "utf-8")

  // base-run 的 r0 读数（与 readRound 同口径，目录形态不同：d<di>/<seed>/<pairing>）
  function readBaseRound(): RoundReading {
    const reading: RoundReading = { perArm: {}, armVsArm: {} }
    for (const model of models) {
      for (let di = 0; di < decks.length; di++) {
        for (const m of MATCHUPS) {
          const summaryFile = join(baseRun, "batches", model.name, `d${di}`, String(seed), m.key, "summary.json")
          if (!existsSync(summaryFile)) continue
          const s = JSON.parse(requireRead(summaryFile)) as BatchSummaryLite
          const k = `${model.name}|${m.planArm}`
          reading.perArm[k] ??= { coverage: [], fallback: [], rounds: [] }
          reading.perArm[k]!.coverage.push(s.avgCoverage)
          reading.perArm[k]!.fallback.push(s.fallbackRate)
          reading.perArm[k]!.rounds.push(s.avgRounds)
          if (m.planArm !== m.oppArm) {
            const anchorIsP1 = m.planArm === "anchor"
            for (const g of s.perGame) {
              const rel = g.winner === null ? "draw" : g.winner === g.planSide ? "p1" : "p2"
              const anchorWon = rel === "draw" ? null : (rel === "p1") === anchorIsP1
              const bucket = anchorWon === null ? "draw" : anchorWon ? "win" : "loss"
              const cell = reading.armVsArm[model.name] ??= { win: 0, loss: 0, draw: 0 }
              cell[bucket]++
            }
          }
        }
      }
    }
    return reading
  }

  await writeJson(join(out, "summary.json"), {
    config: { ...config, models_api: "（省略；见 config 文件）" },
    seed,
    rounds,
    baseRun: baseRunArg,
    rounds_reading: summaryRounds,
    failures,
    generatedAt: new Date().toISOString(),
  })

  console.log(`\n完成：${out}/summary.json + summary.md（失败 ${failures.length}）`)
  if (failures.length > 0) {
    for (const f of failures) console.error(`  - [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
    process.exit(1)
  }
}

// ── cross-pool 模式 ──────────────────────────────────────────────────────
//
// 失败降级口径（论证见文件头 B）：reflect 失败 ⇒ 该卡组**沿用上一代实际参赛计划**继续参赛，
// 并在 state.degraded 与 summary 里留痕；不中止本轮。理由是池内 round-robin 需要每标签都有
// 计划可参赛（缺节点会让该卡组全部配对消失、BT 连通子阵退化），且「无修订」本身是合法状态、
// 其 BT 评级仍可读（= 上一代强度）；degraded 留痕让汇总可区分「无修订」与「修订后」。

interface IterateState {
  done: Record<string, true>
  /** cross-pool：逐 arena 的运行阵容指纹（幂等判据：阵容变了 ⇒ 旧 arena 失效需重跑） */
  arenaFp?: Record<string, string>
  /** cross-pool：降级留痕（键 = `<arenaKey>|<label>`） */
  degraded?: Record<string, DegradedRecord>
}

interface CrossPoolRunArgs {
  giRoot: string
  out: string
  baseRun: string
  baseRunArg: string
  config: IterateConfig
  gameVersion: Version
  models: TournamentModel[]
  decks: string[]
  seed: number
  rounds: number
  reflectConcurrency: number
  battleConcurrency: number
  maxEvidenceDirs: number
  baseArm: Arm
}

async function runCrossPoolMode(a: CrossPoolRunArgs): Promise<void> {
  const { giRoot, out, baseRun, baseRunArg, config, gameVersion, models, decks, seed, rounds } = a
  if (decks.length < 2) {
    console.error(`cross-pool 模式需要 ≥2 个卡组（池内 round-robin 全配对），当前 ${decks.length} 个——fail-fast`)
    process.exit(1)
  }
  const labels = poolLabelsOf(decks.length)
  const diOfLabel = new Map(labels.map((label, di) => [label, di]))
  console.log(
    `plan-iterate(cross-pool)：models=${config.models.join(",")}，decks=${decks.length}（池标签 ${labels.join(",")}），`
    + `seed=${seed}，rounds=${rounds}，baseArm=${a.baseArm}，maxEvidenceDirs=${a.maxEvidenceDirs}，out=${out}`,
  )

  const statePath = join(out, "state.json")
  const state = await loadState(statePath)
  const saveStateSerialized = createSerializedSaver(() => saveState(statePath, state))
  const failures: Array<{ key: string; stage: string; error: string }> = []

  const planPathOf = (model: string, di: number, round: number): string =>
    join(out, "plans", model, planFileBaseName("pool", di, round))
  const planFileOfLabel = (model: string, label: string, round: number): string =>
    planPathOf(model, diOfLabel.get(label) ?? 0, round)
  const availableRoundsOf = (model: string, di: number): number[] => {
    const avail: number[] = []
    for (let r = 0; r <= rounds; r++) {
      if (existsSync(planPathOf(model, di, r))) avail.push(r)
    }
    return avail
  }
  /** 该单元在 round 之前「实际参赛」的代（reflect 的基准树；降级链的锚点） */
  const effectiveRoundAt = (model: string, di: number, round: number): number | null => {
    const eff = resolveEffectivePlanRound(availableRoundsOf(model, di), round)
    return eff === null ? null : eff.round
  }
  const baseEvidenceDirs = (model: string, di: number): string[] =>
    side0PairingsOf(a.baseArm).map((p) => join(baseRun, "batches", model, `d${di}`, String(seed), p))
  const arenaRunsRoot = (model: string, round: number): string => join(out, "arena", model, `r${round}`, "runs")
  const crossPoolEvidenceDirs = (model: string, di: number, round: number): EvidenceTruncation => {
    if (round === 1) return { kept: baseEvidenceDirs(model, di), dropped: [] }
    const runsRoot = arenaRunsRoot(model, round - 1)
    const names = existsSync(runsRoot) ? readdirSync(runsRoot) : []
    return selectCrossPoolEvidenceDirs(runsRoot, labels[di]!, names, a.maxEvidenceDirs)
  }

  // ── 0. r0 计划落位（base-run 的 baseArm 树 → out/plans/<model>/pool.d<di>.r0.json）──
  for (const model of models) {
    for (let di = 0; di < decks.length; di++) {
      const dst = planPathOf(model.name, di, 0)
      if (existsSync(dst)) continue
      const src = join(baseRun, "plans", model.name, planFileBaseName(a.baseArm, di, 0))
      if (!existsSync(src)) {
        failures.push({ key: `r0|pool|${model.name}|d${di}`, stage: "r0", error: `base-run 缺 ${a.baseArm} 臂 r0 计划：${src}` })
        continue
      }
      const plan = JSON.parse(await readFile(src, "utf-8")) as { context?: { gameVersion?: string } }
      if (plan.context?.gameVersion !== gameVersion) {
        console.error(`r0 计划（${src}）版本 ${String(plan.context?.gameVersion)} 与环境版本 ${gameVersion} 不一致——版本错配 fail-fast`)
        process.exit(1)
      }
      await writeJson(dst, plan)
    }
  }

  for (let r = 1; r <= rounds; r++) {
    // ── reflect（LLM；单元 = (model × deck)；幂等、失败隔离）──
    interface ReflectTask { model: TournamentModel; di: number }
    const reflectTasks: ReflectTask[] = []
    for (const model of models) {
      for (let di = 0; di < decks.length; di++) reflectTasks.push({ model, di })
    }
    await runPool(reflectTasks, a.reflectConcurrency, async (t) => {
      const { model, di } = t
      const key = crossPoolReflectKeyOf(model.name, di, r)
      const outFile = planPathOf(model.name, di, r)
      if (state.done[key] === true) return
      if (existsSync(outFile) && JSON.parse(await readFile(outFile, "utf-8").catch(() => "{}")).planId) {
        state.done[key] = true
        await saveStateSerialized()
        return
      }
      // 基准树 = 上一轮**实际参赛**代（降级链不断裂）；null = r0 缺失（见 r0 failures）
      const prevRound = effectiveRoundAt(model.name, di, r - 1)
      if (prevRound === null) return
      const prevPlan = planPathOf(model.name, di, prevRound)
      if (!existsSync(prevPlan)) return
      const ev = crossPoolEvidenceDirs(model.name, di, r)
      if (ev.kept.length === 0) return // 证据目录未就绪（r=1 base-run 批缺失 / 上一轮 arena 未出）
      if (ev.kept.some((d) => !existsSync(join(d, "summary.json")))) return
      if (ev.dropped.length > 0) {
        console.warn(
          `[reflect] ${key}：本卡组 side0 证据目录 ${ev.kept.length + ev.dropped.length} 个 > --max-evidence-dirs ${a.maxEvidenceDirs}`
          + `——按字典序保留 ${ev.kept.map((d) => basename(d)).join(",")}，截断丢弃 ${ev.dropped.map((d) => basename(d)).join(",")}（context 防爆）`,
        )
      }
      let envInjection: NodeJS.ProcessEnv
      try {
        envInjection = injectedEnvOf(model)
      } catch (e) {
        failures.push({ key, stage: "reflect", error: e instanceof Error ? e.message : String(e) })
        await saveStateSerialized()
        return
      }
      const seedR = deriveSeed(seed, ["iterate-reflect-pool", model.name, di, r])
      // reflect 专用输出上限优先（多对手目录证据顶满上下文时压 completion 预留；缺省回落 maxTokens）
      const maxTokens = model.reflectMaxTokens ?? model.maxTokens
      const args = [
        "--run-dir", ev.kept.join(","),
        "--side", "0",
        "--out", outFile,
        "--evidence", "engine-only",
        "--patch",
        "--turns", "4",
        "--seed", String(seedR),
        "--temperature", "0.2",
        "--model", model.model,
        "--stream",
        ...(maxTokens !== undefined ? ["--max-tokens", String(maxTokens)] : []),
      ]
      let ok = false
      let lastOutput = ""
      for (let attempt = 1; attempt <= REFLECT_ATTEMPTS; attempt++) {
        console.log(`[reflect] ${key}（attempt ${attempt}/${REFLECT_ATTEMPTS}；证据 ${ev.kept.length} 目录）`)
        const r2 = await spawnPnpmAsync(["run", "plan:reflect", "--", ...args], { cwd: giRoot, env: envInjection, timeoutMs: REFLECT_TIMEOUT_MS })
        if (r2.ok) { ok = true; break }
        lastOutput = r2.output
        console.error(`[reflect] ${key} attempt ${attempt} 失败：\n${tail(r2.output)}`)
        if (attempt < REFLECT_ATTEMPTS) await sleep(5000)
      }
      if (ok) state.done[key] = true
      else failures.push({ key, stage: "reflect", error: tail(lastOutput, 8) })
      await saveStateSerialized()
    })

    // ── arena（零 LLM；每模型一次：本轮各卡组计划池内 round-robin 全配对；幂等）──
    interface ArenaTask { model: TournamentModel }
    const arenaTasks: ArenaTask[] = models.map((model) => ({ model }))
    await runPool(arenaTasks, Math.max(1, Math.min(a.battleConcurrency, arenaTasks.length)), async (t) => {
      const model = t.model
      const key = crossPoolArenaKeyOf(model.name, r)
      const lineup = crossPoolArenaLineupOf({
        labels,
        requestedRound: r,
        availableRoundsOf: (label) => availableRoundsOf(model.name, diOfLabel.get(label) ?? 0),
        planFileOf: (label, round) => planFileOfLabel(model.name, label, round),
      })
      const fingerprint = arenaLineupFingerprintOf(lineup.entries)
      if (arenaIsUpToDate(state.done[key] === true, state.arenaFp?.[key], fingerprint)) return
      if (lineup.entries.length < 2) {
        failures.push({ key, stage: "arena", error: `池内可用计划 < 2（缺计划标签：${lineup.missing.join(",") || "无"}）——无法 round-robin 全配对` })
        await saveStateSerialized()
        return
      }
      // 版本钉扎断言（fail-fast，与 anchor 模式同口径）
      for (const e of lineup.entries) {
        const plan = JSON.parse(await readFile(e.planFile, "utf-8")) as { context?: { gameVersion?: string } }
        if (plan.context?.gameVersion !== gameVersion) {
          console.error(`plan（${e.planFile}）版本 ${String(plan.context?.gameVersion)} 与环境版本 ${gameVersion} 不一致——版本错配 fail-fast`)
          process.exit(1)
        }
      }
      // degraded 留痕（reflect 失败 ⇒ 沿用上一代计划参赛；补跑 reflect 后降级消失则清旧痕）
      state.degraded = applyDegradationRecords(state.degraded ?? {}, key, lineup.degraded, new Date().toISOString())
      const seedBase = arenaSeedOf(seed, model.name, r)
      const arenaOut = join(out, "arena", model.name, `r${r}`)
      const args = arenaArgsOf({
        candidates: lineup.entries.map((e) => ({ label: e.label, planFile: e.planFile })),
        games: config.gamesPerMatch,
        seedBase,
        outDir: arenaOut,
        concurrency: a.battleConcurrency,
        gameVersion,
      })
      console.log(
        `[arena] ${key}：K=${lineup.entries.length} 全配对（每对每方向 ${config.gamesPerMatch} 局，seedBase=${seedBase}）`
        + (lineup.degraded.length > 0 ? `；degraded=${lineup.degraded.map((d) => `${d.label}→r${d.effectiveRound}`).join(",")}` : ""),
      )
      // 跨牌表池：`--allow-opponent-mismatch` 放行守卫，但警告语义保留（每次打印）
      console.warn(
        `[arena] ${key}：跨牌表池（两侧牌表不同）——起草对手假设与执行对手可能错配，已带 --allow-opponent-mismatch 放行；`
        + `读数可读，采纳前需人工确认（口径见 plan:arena 的跨牌表警告）`,
      )
      const r2 = await spawnPnpmAsync(["run", "plan:arena", "--", ...args], {
        cwd: giRoot,
        timeoutMs: arenaTimeoutMsOf(decks.length, BATCH_TIMEOUT_MS),
      })
      if (!r2.ok) {
        failures.push({ key, stage: "arena", error: tail(r2.output, 10) })
        await saveStateSerialized()
        return
      }
      state.done[key] = true
      state.arenaFp ??= {}
      state.arenaFp[key] = fingerprint
      await saveStateSerialized()
    })

    console.log(`[round ${r}] 完成（state done=${Object.keys(state.done).length}，累计失败 ${failures.length}）`)
  }

  // ── 读数：逐轮 arena BT 评级（主口径）+ 降级留痕 ──
  interface CrossPoolRow extends ArenaNodeRow { round: number; model: string; startRound: number }
  const rows: CrossPoolRow[] = []
  for (let r = 1; r <= rounds; r++) {
    for (const model of models) {
      const file = join(out, "arena", model.name, `r${r}`, "arena-report.json")
      if (!existsSync(file)) continue
      const report = JSON.parse(await readFile(file, "utf-8")) as ArenaReportLite
      for (const row of arenaNodeRowsOf(report)) {
        const rec = state.degraded?.[`${crossPoolArenaKeyOf(model.name, r)}|${row.label}`]
        rows.push({ ...row, round: r, model: model.name, startRound: rec?.effectiveRound ?? r })
      }
    }
  }
  const pctOf = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`)
  const numOf = (v: number | null, digits = 3): string => (v === null ? "n/a" : v.toFixed(digits))
  /** markdown 表格单元格转义（arena 键含 `|`，不转义会拆列） */
  const cellOf = (s: string): string => s.replace(/\|/g, "\\|")
  const md: string[] = []
  md.push(`# 跨卡组池迭代读数（plan-iterate --mode cross-pool；base-run=${baseRunArg}，seed=${seed}，rounds=${rounds}，baseArm=${a.baseArm}）`, "")
  md.push(`- 池 = 本模型全部 ${decks.length} 个卡组（标签 ${labels.join(",")}），每轮一次 \`plan:arena\`（池内 round-robin 全配对），`
    + `每对每方向 ${config.gamesPerMatch} 局；轮内两侧牌表不同 ⇒ arena 恒带 \`--allow-opponent-mismatch\`（警告保留）`)
  md.push(`- reflect 证据 = 上一轮 arena 的 \`runs/<本卡组标签>.vs.*\`（side 0），目录上限 \`--max-evidence-dirs\` = ${a.maxEvidenceDirs}（超限按字典序截断）`)
  md.push("", "## 逐轮 BT 评级（主口径 = 平局半胜；θ 为 logit 尺度、锚定节点 = 0，n/a = 不可识别不得读作 0）", "")
  md.push("| 轮 | 模型 | 卡组 | planId | BT θ | SE(θ) | Elo | 节点胜率 | 平局占比 | stall 占比 | 局数 | 起始代 |", "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|")
  for (const row of rows) {
    md.push(`| r${row.round} | ${row.model} | ${row.label} | ${cellOf(row.planId === "" ? "—" : row.planId)} | ${numOf(row.rating)} | ${numOf(row.se)}`
      + ` | ${numOf(row.elo, 1)} | ${pctOf(row.winRate)} | ${pctOf(row.draws > 0 && row.games > 0 ? row.draws / row.games : 0)}`
      + ` | ${pctOf(row.stallShare)} | ${row.games} | r${row.startRound}${row.startRound === row.round ? "" : "（degraded）"} |`)
  }
  const degradedEntries = Object.entries(state.degraded ?? {}).sort(([x], [y]) => (x < y ? -1 : 1))
  md.push("", "## 降级留痕（reflect 失败 ⇒ 该卡组沿用上一代实际参赛计划，不中止本轮）", "")
  if (degradedEntries.length === 0) {
    md.push("（无：全部单元本代均出到新计划）")
  } else {
    md.push("| arena 键 | 卡组 | 请求代 | 实际参赛代 |", "|---|---|---:|---:|")
    for (const [k, v] of degradedEntries) {
      const label = k.slice(k.lastIndexOf("|") + 1)
      md.push(`| ${cellOf(k.slice(0, k.lastIndexOf("|")))} | ${label} | r${v.requestedRound} | r${v.effectiveRound} |`)
    }
  }
  if (failures.length > 0) {
    md.push("", "## 失败清单", "")
    for (const f of failures) md.push(`- [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
  }
  await writeFile(join(out, "summary.md"), `${md.join("\n")}\n`, "utf-8")
  await writeJson(join(out, "summary.json"), {
    mode: "cross-pool",
    config: { ...config, models_api: "（省略；见 config 文件）" },
    seed,
    rounds,
    baseRun: baseRunArg,
    baseArm: a.baseArm,
    maxEvidenceDirs: a.maxEvidenceDirs,
    poolLabels: labels,
    arenaRows: rows,
    degraded: state.degraded ?? {},
    failures,
    generatedAt: new Date().toISOString(),
  })

  console.log(`\n完成：${out}/summary.json + summary.md（失败 ${failures.length}，降级单元 ${degradedEntries.length}）`)
  if (failures.length > 0) {
    for (const f of failures) console.error(`  - [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
    process.exit(1)
  }
}

// ── 入口（被单测 import 时不执行 CLI；形态同 aggregate-generations.ts）─────

const isMainModule =
  typeof (import.meta as { main?: boolean }).main === "boolean"
    ? (import.meta as { main: boolean }).main
    : (() => {
        try {
          const argv1 = process.argv[1]
          if (!argv1) return false
          const here = new URL(import.meta.url).pathname
          // Windows 盘符路径的前导斜杠归一
          const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
          return norm(here) === norm(argv1.replace(/\\/g, "/"))
        } catch {
          return false
        }
      })()

if (isMainModule) await main()
