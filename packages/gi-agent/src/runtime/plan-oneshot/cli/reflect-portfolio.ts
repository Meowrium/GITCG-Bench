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
 * reflect-portfolio — plan:reflect 的两层组合（portfolio）模式辅助函数
 * （G5，Phase 3b；D4 键面见 rule-key.ts，D6 路由判定见 buildLayerRoutingAdvice）。
 *
 * - buildLayerRoutingAdvice：D6 反思路由标注（k=2——证据键出现在 ≥2 组 → General，
 *   仅 1 组 → 该组 Single；纯函数，reflect 的 stats 文本注入用）；
 * - readPortfolioRunArchive / assertPortfolioGroupIds：组 run 目录的 portfolio.side0.json
 *   装载与组间/组↔manifest 的 portfolioId 一致性断言（防拿旧代 run 修订新 portfolio）；
 * - resolveGroupSingleLabel：组 → Single 路由判定（trace.deckCodes 首选、对手计划备选）；
 * - portfolioPlanPaths / portfolioInputPlanPaths / portfolioPlanProducts：portfolio 目录形态的
 *   产物路径规划（命名唯一来源）与产物条目（`LandingProduct[]`：成功写出清单 ≡ 失败清理清单）；
 * - writePortfolioManifest：portfolio.json 更新产物（planRef 指向新文件、lineage 刷新为新
 *   planId）——**成功路径专属**（该文件本身是本 run 的输入 manifest，失败不写也不删）；
 * - landPortfolioOutputs：portfolio 模式落盘闸（P2-4）——产物写出 / failed 清理 / salvage
 *   逐层标注（口径见 plan-landing.ts 文件头），唯一委托点是 `landPlanArtifacts`；
 *   可选的 `adoptionNote`（L1-4 强度闸的 inconclusive 裁决，②a）逐层写进
 *   `sampling.adoptionNote`（复用 `markAdoptionNotePlan`，`sampling` 不进内容寻址）；
 * - formatPortfolioPatchVerification：分层静态回放核验文案（patch 合并后回注）。
 *
 * 本模块不 import run-plan-reflect（CLI 入口文件在 main() 内直接执行，测试不可
 * import 它）；纯函数与装载逻辑全部收敛于此，colocated 单测直接 import 本模块。
 */

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { PlanPortfolioV1, ResolvedGeneralRoute, ResolvedPortfolio } from "../portfolio.js"
import { routeSingle } from "../portfolio.js"
import { parseRuleKey } from "../rule-key.js"
import { D6_LABEL_GENERAL_CROSS_GROUP, D6_LABEL_GENERAL_THIS_GROUP_ONLY, d6SingleLabel } from "../d6-labels.js"
import { STATUS_LABELS, formatOpeningReplayLine, formatOppEstimateGatedNote, formatStaticLintLine, unionOppEstimateGatedRules } from "../plan-replay.js"
import type { OpeningReplayDiff, PatchAssertion, PortfolioReplayResult, StaticLintFindingLike } from "../plan-replay.js"
import type { HarnessStats } from "./agent-loop.js"
import {
  landPlanArtifacts,
  salvageLandingRequested,
  writeHarnessSidecars,
  type LandingProduct,
  type PlanLandingResult,
} from "./plan-landing.js"

// ── D6 反思路由标注（k=2，纯函数） ─────────────────────────────────────

/** buildLayerRoutingAdvice 的组输入：每组在哪些规则键上出现了证据
 *  （reflect 侧取 summary.perRuleThenMiss + perRuleHits + evalSummary.perRule 的键并集） */
export interface LayerAdviceGroup {
  /** 对手组名（run 目录 basename） */
  label: string
  /** 本组路由到的 single label（仅用于"仅本组"标注的点名；缺省不点名） */
  singleLabel?: string
  /** when 全真但 then 零命中的规则键 → 次数 */
  perRuleThenMiss?: Record<string, unknown>
  /** 规则命中热力图键 → 次数 */
  perRuleHits?: Record<string, unknown>
  /** oracle 归因 perRule 键 → 归因数据 */
  perRuleEval?: Record<string, unknown>
}

/** 统计每个规则键出现在多少个组（来源并集），按 D6 k=2 口径输出路由建议行。
 * 标签文案单一来源 = ../d6-labels.ts（与 reflect 两变体的标签章节逐字一致，plan-prompts.test.ts 对账）：
 *  - 键出现于 ≥2 组 → D6_LABEL_GENERAL_CROSS_GROUP；
 *  - 键仅 1 组且键带 `single:<label>:` 层前缀 → d6SingleLabel(<label>)；
 *  - 键仅 1 组且为 general 层键 → D6_LABEL_GENERAL_THIS_GROUP_ONLY；
 *  - legacy 无层前缀键 → 不标注（旧单树流程不变）。
 * 输出按（出现组数降序，键字典序）稳定排序；无标注返回空数组。 */
export function buildLayerRoutingAdvice(groups: LayerAdviceGroup[]): string[] {
  const groupKeys = groups.map((g) => {
    const s = new Set<string>()
    for (const m of [g.perRuleThenMiss, g.perRuleHits, g.perRuleEval]) {
      if (!m) continue
      for (const k of Object.keys(m)) s.add(k)
    }
    return s
  })
  const allKeys = new Set<string>()
  for (const s of groupKeys) {
    for (const k of s) allKeys.add(k)
  }
  const lines: string[] = []
  for (const key of allKeys) {
    const parsed = parseRuleKey(key)
    if (!parsed?.layer) continue // legacy 无前缀键 → 不标注（旧流程不变）
    const appearing = groups
      .map((g, i) => (groupKeys[i].has(key) ? g : null))
      .filter((g): g is LayerAdviceGroup => g !== null)
    const n = appearing.length
    if (n >= 2) {
      lines.push(`- ${key}: appears in ${n} groups (${appearing.map((g) => g.label).join(" / ")}) → ${D6_LABEL_GENERAL_CROSS_GROUP}`)
    } else if (n === 1) {
      const only = appearing[0]
      const where = only.singleLabel ? ` (group ${only.label}, routed to Single(${only.singleLabel}))` : ` (group ${only.label})`
      if (parsed.layer.kind === "single") {
        lines.push(`- ${key}${where} → ${d6SingleLabel(parsed.layer.label)}`)
      } else {
        lines.push(`- ${key}${where} → ${D6_LABEL_GENERAL_THIS_GROUP_ONLY}`)
      }
    }
  }
  return lines.sort((a, b) => {
    // 组数降序（跨组共性优先），同组数按整行字典序稳定
    const countA = a.match(/appears in (\d+) groups/) ? Number(a.match(/appears in (\d+) groups/)![1]) : 1
    const countB = b.match(/appears in (\d+) groups/) ? Number(b.match(/appears in (\d+) groups/)![1]) : 1
    if (countA !== countB) return countB - countA
    return a < b ? -1 : a > b ? 1 : 0
  })
}

// ── 组 run 目录的 portfolio 归档断言（防旧代 run 修订新 portfolio） ─────

/** portfolio.side0.json 的归档结构（batch-runner 写；manifest 字段 + portfolioId + resolved + routing） */
export interface PortfolioRunArchive {
  portfolioId?: string
  routing?: string
  [k: string]: unknown
}

/** 读组 run 目录的 portfolio.side0.json（缺失/不可解析 → null） */
export async function readPortfolioRunArchive(dir: string): Promise<PortfolioRunArchive | null> {
  try {
    return JSON.parse(await readFile(join(dir, "portfolio.side0.json"), "utf-8")) as PortfolioRunArchive
  } catch {
    return null
  }
}

/** 组间 + 组↔manifest 的 portfolioId 一致性断言。返回错误列表（空数组 = 通过）：
 *  - 某组缺 portfolio.side0.json / 无 portfolioId → 错误；
 *  - 组间 portfolioId 不等 → 错误（文案仿 run-plan-reflect 的 planId 断言）；
 *  - 组 portfolioId 与 manifest 重算值不等 → 错误（防止拿旧代 run 修订新 portfolio）。 */
export function assertPortfolioGroupIds(
  groups: Array<{ label: string; archive: PortfolioRunArchive | null }>,
  manifestPortfolioId: string,
): string[] {
  const errors: string[] = []
  const ids = new Map<string, string>()
  for (const g of groups) {
    const id = g.archive?.portfolioId
    if (typeof id !== "string" || id.length === 0) {
      errors.push(`对手组 ${g.label}：run 目录缺 portfolio.side0.json（或其中无 portfolioId）——portfolio 模式要求批跑按组合模式产出并归档；若为旧单树 run 请勿传 --portfolio`)
      continue
    }
    ids.set(g.label, id)
  }
  if (ids.size > 1) {
    const firstLabel = groups.find((g) => ids.has(g.label))!.label
    const firstId = ids.get(firstLabel)!
    for (const [label, id] of ids) {
      if (id !== firstId) {
        errors.push(`交叉对手证据包要求同一 portfolio：${firstLabel} portfolioId=${firstId}，但 ${label} portfolioId=${id}`)
      }
    }
  }
  for (const [label, id] of ids) {
    if (id !== manifestPortfolioId) {
      errors.push(`对手组 ${label}：run 归档 portfolioId=${id} 与 --portfolio manifest 重算值 ${manifestPortfolioId} 不一致——请用与 manifest 同代批跑的证据（防拿旧代 run 修订新 portfolio）`)
    }
  }
  return errors
}

// ── 组 → Single 路由判定 ───────────────────────────────────────────────

/** 判定某对手组（run 目录）路由到的 single label：
 *  首选读组内 game 目录的 plan_trace[.side1].json 的 deckCodes[1 - trace.side]
 *  （batch-runner 按实际执舵侧排列，两侧反思均正确，任何 opponent 类型都有）；
 *  备选对手侧计划文件 plan.side{1-side}.json 的 context.opponent.known_deck.deckCode
 *  （仅 opponent=plan 时存在）。两者都解析出对手 deckCode 后经 routeSingle 命中
 *  → 该 single label；无命中（未覆盖该对手）→ undefined（不设 singleLabel）。 */
/** 从一组对战目录中解析对手牌表（先读 trace.deckCodes，备选读对手侧计划文件）。 */
export async function resolveGroupOpponentDeckCode(dir: string, side: 0 | 1): Promise<string | undefined> {
  const traceName = side === 0 ? "plan_trace.json" : "plan_trace.side1.json"
  let gameDirs: string[] = []
  try {
    gameDirs = (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
      .map((e) => e.name)
      .sort()
  } catch {
    gameDirs = []
  }
  for (const game of gameDirs) {
    let trace: { deckCodes?: [string, string] | null; side?: number } | null = null
    try {
      const raw = JSON.parse(await readFile(join(dir, game, traceName), "utf-8")) as { deckCodes?: [string, string] | null; side?: number }
      trace = raw
    } catch {
      continue
    }
    const codes = trace?.deckCodes
    if (!codes) continue
    // deckCodes[planSide] = 主计划牌表，deckCodes[1-planSide] = 对手牌表；trace.side = 本局 planSide
    const planSide = trace.side === 1 ? 1 : 0
    const oppCode = codes[1 - planSide]
    if (typeof oppCode === "string" && oppCode.length > 0) return oppCode
  }
  // 备选：对手侧计划文件（仅 opponent=plan 时存在；known_deck 才有效）
  const oppPlanPath = join(dir, `plan.side${side === 0 ? 1 : 0}.json`)
  try {
    const oppPlan = JSON.parse(await readFile(oppPlanPath, "utf-8")) as GamePlanV1
    const opp = oppPlan.context?.opponent
    if (opp?.kind === "known_deck") return opp.deckCode
  } catch {
    // 无对手计划文件 → 无法判定，返回 undefined
  }
  return undefined
}

export async function resolveGroupSingleLabel(
  dir: string,
  side: 0 | 1,
  portfolio: ResolvedPortfolio,
): Promise<string | undefined> {
  const oppCode = await resolveGroupOpponentDeckCode(dir, side)
  if (!oppCode) return undefined
  return routeSingle(portfolio, oppCode)?.label
}

// ── portfolio 模式产物写出 ─────────────────────────────────────────────

/** 反思工作闭包的 portfolio 形态（PatchPlanTarget 结构兼容 + opponentDeckCode 溯源） */
export interface WorkingPortfolio {
  general: GamePlanV1
  singles: Array<{ label: string; opponentDeckCode: string; plan: GamePlanV1; mode?: "overlay" | "independent" }>
  generalRoutes?: readonly ResolvedGeneralRoute[]
}

/** 产物 tag：--round N → `r<N>`；缺省沿用输入 manifest 的 generalPlan 文件名
 *  （`general.<tag>.json` 形态 → 取 <tag>，原位修订；否则 manifest 文件名去扩展名）。 */
export function portfolioTagOf(opts: { round?: number; portfolioPath: string }, manifest: PlanPortfolioV1): string {
  if (opts.round !== undefined) return `r${opts.round}`
  const m = /^general\.(.+)\.json$/.exec(basename(manifest.generalPlan))
  if (m) return m[1]
  return basename(opts.portfolioPath).replace(/\.json$/, "")
}

/** portfolio 模式产物路径规划（**命名唯一来源**：成功写出与失败清理都走本函数）：
 *  - general：`plans/general.<tag>.json`；
 *  - 逐 single：`plans/single.<label>.<tag>.json`。
 *  `rel` 恒用 `/`（manifest planRef 与既有产物名逐字节一致；消费侧一律 `join(dir, rel)`）。
 *  **不含** `portfolio.json`：它是本 run 的输入 manifest（写见 `writePortfolioManifest`）。 */
export function portfolioPlanPaths(opts: {
  outDir: string
  tag: string
  singleLabels: readonly string[]
}): {
  general: { rel: string; abs: string }
  singles: Array<{ label: string; rel: string; abs: string }>
  /** general 在前、singles 按给定顺序（落盘 / 清理的确定顺序） */
  all: Array<{ label?: string; rel: string; abs: string }>
} {
  const generalRel = `plans/general.${opts.tag}.json`
  const general = { rel: generalRel, abs: join(opts.outDir, generalRel) }
  const singles = opts.singleLabels.map((label) => {
    const rel = `plans/single.${label}.${opts.tag}.json`
    return { label, rel, abs: join(opts.outDir, rel) }
  })
  return { general, singles, all: [general, ...singles] }
}

/** manifest 引用的计划文件绝对路径（= 本 run **读入的输入**）。
 *
 * 失败清理必须跳过它们：`--out` 与 manifest 同目录且 tag 与输入同代（原位重跑同一轮）时，
 * 产物路径与输入路径重合——删掉会让 `portfolio.json` 悬空（下一轮装载直接失败）。 */
export function portfolioInputPlanPaths(portfolioPath: string, manifest: PlanPortfolioV1): string[] {
  const dir = dirname(portfolioPath)
  return [
    resolve(dir, manifest.generalPlan),
    ...manifest.singles.flatMap((s) => (typeof s.planRef === "string" && s.planRef.length > 0 ? [resolve(dir, s.planRef)] : [])),
  ]
}

/** portfolio 目录形态的产物条目（`LandingProduct[]`）：**成功写出清单 ≡ 失败清理清单**。
 *  - `working` 有值 ⇒ general + 各 single 带内容（salvage 形态由落盘闸逐层标注重算）；
 *  - `working === null` ⇒ 失败路径，只算路径（清理用）；
 *  - `inputPlanPaths` 命中的路径标 `isInput`（失败清理跳过）。 */
export function portfolioPlanProducts(opts: {
  outDir: string
  tag: string
  singleLabels: readonly string[]
  working: WorkingPortfolio | null
  inputPlanPaths?: readonly string[]
}): LandingProduct[] {
  const paths = portfolioPlanPaths(opts)
  const inputs = new Set((opts.inputPlanPaths ?? []).map((p) => resolve(p)))
  const planOf = (label: string | undefined): GamePlanV1 | undefined => {
    const working = opts.working
    if (working === null) return undefined
    if (label === undefined) return working.general
    const single = working.singles.find((s) => s.label === label)
    if (single === undefined) {
      throw new Error(`portfolio 产物路径清单与工作闭包不一致：single "${label}" 不在工作闭包中（该层会被漏写）`)
    }
    return single.plan
  }
  return paths.all.map((p) => {
    const plan = planOf(p.label)
    return {
      path: p.abs,
      ...(plan !== undefined ? { plan } : {}),
      ...(inputs.has(resolve(p.abs)) ? { isInput: true } : {}),
    }
  })
}

/** portfolio.json 更新产物写出（planRef 指向新文件、lineage 刷新为新 planId）。
 *
 * **成功路径专属**：`portfolio.json` 本身是本 run 的输入 manifest——失败路径既不写也不删
 * （见 `plan-landing.ts` 文件头的删/留判定表），否则整条 portfolio 管线会断在下一轮装载。
 *
 * ⚠️ `working` 必须是**已落盘**（salvage 标注后）的分层闭包：lineage 记的 planId 与文件
 * 内容同源，否则「manifest 说 A、文件是 B」正是本闸要消灭的那类自相矛盾
 * （见 `workingFromLanded`）。 */
export async function writePortfolioManifest(opts: {
  outDir: string
  tag: string
  working: WorkingPortfolio
}): Promise<string> {
  const { outDir, tag, working } = opts
  const paths = portfolioPlanPaths({ outDir, tag, singleLabels: working.singles.map((s) => s.label) })
  const singles: PlanPortfolioV1["singles"] = [
    ...working.singles.map((s, i) => ({
      opponentDeckCode: s.opponentDeckCode,
      ...(s.label !== s.opponentDeckCode ? { label: s.label } : {}),
      ...(s.mode !== undefined && s.mode !== "overlay" ? { mode: s.mode } : {}),
      planRef: paths.singles[i].rel,
    })),
    ...(working.generalRoutes ?? []).map((g) => ({
      opponentDeckCode: g.opponentDeckCode,
      ...(g.label !== g.opponentDeckCode ? { label: g.label } : {}),
      mode: "general" as const,
    })),
  ]
  const next: PlanPortfolioV1 = {
    version: "PlanPortfolioV1",
    generalPlan: paths.general.rel,
    singles,
    lineage: {
      generalId: working.general.planId,
      singles: Object.fromEntries(working.singles.map((s) => [s.label, s.plan.planId])),
    },
  }
  const portfolioPath = join(outDir, "portfolio.json")
  const generationPath = join(outDir, "portfolio." + tag + ".json")
  const serialized = JSON.stringify(next, null, 2) + "\n"
  await mkdir(outDir, { recursive: true })
  let existing: string | null = null
  try {
    existing = await readFile(generationPath, "utf-8")
  } catch {
    // 新代首次写出
  }
  if (existing !== null && existing !== serialized) {
    throw new Error("immutable portfolio manifest " + generationPath + " already exists with different content")
  }
  if (existing === null) await writeFile(generationPath, serialized, { encoding: "utf-8", flag: "wx" })
  // portfolio.r<N>.json 是代际不可变记录；portfolio.json 只是当前代指针。
  await writeFile(portfolioPath, serialized, "utf-8")
  return portfolioPath
}

/** 落盘产物 → 分层闭包：manifest 的 lineage / planRef 必须与**文件内容**一致。
 *
 * salvage 形态下落盘闸会逐层重算 planId（内容寻址键随 `sampling.salvage` 变化），故
 * manifest 必须按**标注后**的树写出；未落盘（缺项）时回落到入参树并保持 label 溯源。 */
export function workingFromLanded(opts: {
  /** 本次计划产出的分层闭包（未标注；提供 label / opponentDeckCode 与缺项兜底） */
  working: WorkingPortfolio
  outDir: string
  tag: string
  written: ReadonlyArray<{ path: string; plan: GamePlanV1 }>
}): WorkingPortfolio {
  const paths = portfolioPlanPaths({ outDir: opts.outDir, tag: opts.tag, singleLabels: opts.working.singles.map((s) => s.label) })
  const byPath = new Map(opts.written.map((w) => [w.path, w.plan]))
  return {
    general: byPath.get(paths.general.abs) ?? opts.working.general,
    singles: paths.singles.map((p) => {
      const src = opts.working.singles.find((s) => s.label === p.label)!
      return {
        label: p.label,
        opponentDeckCode: src.opponentDeckCode,
        plan: byPath.get(p.abs) ?? src.plan,
        ...(src.mode !== undefined ? { mode: src.mode } : {}),
      }
    }),
    ...(opts.working.generalRoutes !== undefined ? { generalRoutes: opts.working.generalRoutes } : {}),
  }
}

/** portfolio 模式落盘输入（agentic 路径） */
export interface PortfolioLandingInput {
  /** `--out` 目录（产物根：`plans/` + `portfolio.json` + `reflect.*` sidecar） */
  outDir: string
  /** 产物 tag（`r<N>` 等；命名见 portfolioTagOf） */
  tag: string
  /**
   * B4（2026-11-09）：代次与第几次 attempt。给出时 sidecar 落三件事——
   * ① `stats.generation` / `stats.round` / `stats.attempt`（`round` 缺省从 tag 的 `r<N>` 解析）；
   * ② 固定路径 `reflect.harness.json` 照旧写（逐字节兼容）；
   * ③ **另存一份** `reflect.<tag>[.a<attempt>].harness.json`，让每代/每次 attempt 都留下读数，
   *    不再被下一代覆盖（v40 只剩 40 份 r4 的成因就是只写了固定路径）。
   *
   * 缺省不传 ⇒ 产物与旧版逐字节一致（旧调用点零影响）。
   */
  generation?: number
  attempt?: number
  /** agent-loop 的 outcome（`stats.terminatedBy` 是落盘形态的唯一判据；turns 进 transcript） */
  outcome: { stats: HarnessStats; turns: readonly unknown[] }
  /** 兜底之后的最终工作闭包；无产物路径（failed）传 null */
  working: WorkingPortfolio | null
  /** 分层标签（产物路径命名项）：= 输入 manifest 的 singles 标签 */
  singleLabels: readonly string[]
  /** 本 run 读入的计划文件绝对路径（`portfolioInputPlanPaths`；失败清理跳过） */
  inputPlanPaths?: readonly string[]
  /**
   * 放行留痕（L1-4 强度闸的 inconclusive verdict，②a portfolio 层化形态）：给 ⇒ **每一层**
   * 产物都写 `sampling.adoptionNote`（单一实现 = `plan-landing.ts` 的 `markAdoptionNotePlan`；
   * `sampling` 不进内容寻址 ⇒ 逐层 planId 不变）。rejected / supported / 未跑闸 ⇒ 缺省。
   */
  adoptionNote?: string
  /** 额外 sidecar（replay-report 等；`reflect.harness.json` / `reflect.transcript.jsonl` 由本函数写） */
  writeExtraSidecars?: () => Promise<void>
  /** 成功路径的额外产物（`reflect.reflection.json` 等）；收尾最后一步（salvage 标注已生效） */
  afterWrite?: () => Promise<void>
}

/**
 * portfolio 模式落盘闸（P2-4）：产物 = `plans/general.<tag>.json` + 逐层
 * `plans/single.<label>.<tag>.json`（+ 成功路径的 `portfolio.json` 更新与 `reflect.*` sidecar）。
 *
 * 语义与 author / reflect 单树**同一套**（唯一实现 = `plan-landing.ts` 的 `landPlanArtifacts`）：
 * - `terminatedBy === "failed"` ⇒ 不落盘 + 按产物清单清理（输入 manifest 与 manifest 引用的
 *   输入计划文件**不动**）；
 * - `terminatedBy === "turn_cap_draft"`（含 `--patch` 兜底强制改状态的那条路）⇒ 落盘 +
 *   **逐层**标 `sampling.salvage` + 逐层 planId 重算（发生在 `finalizeMerged` 之后的收尾，
 *   故标注不会被重写）；
 * - `final` ⇒ 原样落盘。
 */
export async function landPortfolioOutputs(input: PortfolioLandingInput): Promise<{
  landing: PlanLandingResult
  /** 计划产物相对 outDir 的路径（general 在前；失败时 = 本次本会写出的清单） */
  planFiles: string[]
  /** `portfolio.json` 路径（本 run 的输入 manifest，同时是成功路径的更新产物） */
  portfolioPath: string
}> {
  const terminatedBy = input.outcome.stats.terminatedBy
  // failed ⇒ 不落盘（失败语义优先于产物可用性）；salvage 判据取 stats.terminatedBy
  // （reflect --patch 兜底在循环之后把它重设为 turn_cap_draft，见 salvageLandingRequested）
  const working = terminatedBy === "failed" ? null : input.working
  const paths = portfolioPlanPaths({ outDir: input.outDir, tag: input.tag, singleLabels: input.singleLabels })
  const landing = await landPlanArtifacts({
    products: portfolioPlanProducts({
      outDir: input.outDir,
      tag: input.tag,
      singleLabels: input.singleLabels,
      working,
      ...(input.inputPlanPaths !== undefined ? { inputPlanPaths: input.inputPlanPaths } : {}),
    }),
    salvage: salvageLandingRequested(terminatedBy),
    // L1-4 强度闸留痕（②a）：逐层同一 note（`landPlanArtifacts` 对每条产物各标一次；
    // `markAdoptionNotePlan` 是唯一实现，缺省不传 ⇒ 旧产物形态逐字节不变）
    ...(input.adoptionNote !== undefined ? { adoptionNote: input.adoptionNote } : {}),
    onLanded: (r) => {
      input.outcome.stats.planWritten = r.planWritten
      input.outcome.stats.salvage = r.salvage
      // B4 修复（2026-11-09）：portfolio 形态此前只回写 planWritten/salvage，
      // 把落盘闸已算好的质量判定三键（artifactQuality / admissible / diagnosticOnly）丢掉了，
      // 于是 40 份 harness sidecar 里这三键全缺。author 单树路径（plan-landing.ts:394-399）
      // 一直有回写，这里补齐同口径——三键是「这批产物能不能进正式下一代」的唯一机械判据。
      input.outcome.stats.artifactQuality = r.quality
      input.outcome.stats.admissible = r.admissible
      input.outcome.stats.diagnosticOnly = r.diagnosticOnly
    },
    writeSidecars: async () => {
      // B4：代次锚点写进 stats（旧 sidecar 无这三键 ⇒ 读侧按未知代次处理），
      // 并按 tag 另存一份，使每代/每次 attempt 的读数不再被固定路径覆盖。
      const tagRound = /^r(\d+)$/.exec(input.tag)?.[1]
      if (input.generation !== undefined) input.outcome.stats.generation = input.generation
      if (tagRound !== undefined) input.outcome.stats.round = Number(tagRound)
      if (input.attempt !== undefined) input.outcome.stats.attempt = input.attempt
      const retainAs = input.attempt === undefined ? input.tag : `${input.tag}.a${String(input.attempt)}`
      await writeHarnessSidecars(input.outDir, input.outcome, {
        base: join(input.outDir, "reflect"),
        ...(input.generation !== undefined ? { retainAs } : {}),
      })
      if (input.writeExtraSidecars !== undefined) await input.writeExtraSidecars()
    },
    afterWrite: async (written) => {
      if (working !== null && terminatedBy === "final") {
        // 只有正常 final 才能写代际 manifest 并推进当前指针；turn-cap 的计划与 sidecar 仅供诊断。
        await writePortfolioManifest({
          outDir: input.outDir,
          tag: input.tag,
          working: workingFromLanded({ working, outDir: input.outDir, tag: input.tag, written }),
        })
      }
      if (input.afterWrite !== undefined) await input.afterWrite()
    },
  })
  return {
    landing,
    planFiles: paths.all.map((p) => p.rel),
    portfolioPath: join(input.outDir, "portfolio.json"),
  }
}

// ── 分层静态回放核验文案（patch 合并后回注） ───────────────────────────

/**
 * 分层 × 分组核验文案：逐组 fallback 率变化 + 汇总 + 逐 op 断言（跨组聚合）。
 *
 * H9（2026-09-19）：`static lint:` 行**不在此处另写渲染**——调用
 * `plan-replay.ts` 的 `formatStaticLintLine`（单一来源：⑥ sequence 类前置 / 上限 20 /
 * 超出追加 `…(+N more: <kind 计数>)`）。旧口径是本函数自己 `slice(0, 6)`，与单树路径
 * 的 `formatPatchVerification` 各写一份、且都把 sequence 排在最后 ⇒ 判据 B（latch，
 * 只在回注通道出现）在 ≥6 条其他 finding 时被静默截掉（审计实证：d7-ctrl 的 2 条
 * latch 只有 1 条送达模型）。
 */
export function formatPortfolioPatchVerification(opts: {
  opsCount: number
  assertions: PatchAssertion[]
  base: PortfolioReplayResult
  next: PortfolioReplayResult
  /** H9：与单树路径同形态的 lint finding（`kind` 可选，缺省按 unknown 归并计数） */
  lintFindings?: readonly StaticLintFindingLike[]
  /**
   * 波 2：opening 命中面 diff（逐组语料聚合的读数）。缺省 / 无 opening 决策点 ⇒
   * 不落行；渲染走 `plan-replay.ts` 的 `formatOpeningReplayLine`（与单树路径单一来源，
   * 同 H9 的 `formatStaticLintLine` 纪律）。
   */
  openingDiff?: OpeningReplayDiff
}): string {
  const lines: string[] = []
  for (const label of opts.next.groupOrder) {
    const b = opts.base.perGroup[label]?.replay
    const n = opts.next.perGroup[label].replay
    if (!b || !n) continue
    const fb0 = (b.fallbackRate * 100).toFixed(1)
    const fb1 = (n.fallbackRate * 100).toFixed(1)
    lines.push(`opponent group ${label} (routing=${opts.next.perGroup[label].routing}): fallback rate ${fb0}% → ${fb1}% (corpus ${n.totalPoints} points)`)
  }
  const tp = opts.next.totalPoints
  lines.push(`summary: ${opts.next.groupOrder.length} groups / ${tp} points / fallback ${opts.next.totalFallback} (${tp > 0 ? ((opts.next.totalFallback / tp) * 100).toFixed(1) : "0"}%)`)
  // 波 2：opening 命中面（与单树路径同一渲染函数；无 opening 点 ⇒ 空串不落行）
  const openingLine = formatOpeningReplayLine(opts.openingDiff)
  if (openingLine !== "") lines.push(openingLine)
  // 路径 A（与单树路径同一渲染函数、单一来源）：opp.estimate.* 恒假盲区的说明行——
  // 收 base/next 逐组的被闸规则键并集；无引用 ⇒ 空串不落行（旧产物文案逐字节不变）
  const estimateNote = formatOppEstimateGatedNote(
    unionOppEstimateGatedRules(
      ...opts.next.groupOrder.flatMap((label) => [opts.base.perGroup[label]?.replay, opts.next.perGroup[label]?.replay]),
    ),
  )
  if (estimateNote !== "") lines.push(estimateNote)
  if (opts.assertions.length > 0) {
    lines.push("per-op assertions (aggregated across groups):")
    for (const a of opts.assertions) {
      const target = a.targetPoints > 0 ? `${a.targetPoints} blunder points, of which ${a.stillMatched} are still matched by ${a.ruleRef} and ${a.nowFallback} moved into fallback` : "no associated blunder points"
      lines.push(`- ops[${a.opIndex}] ${a.op} ${a.ruleRef}: ${STATUS_LABELS[a.status]} (${target})${a.note ? `. ${a.note}` : ""}`)
    }
  }
  if (opts.lintFindings && opts.lintFindings.length > 0) {
    lines.push(formatStaticLintLine(opts.lintFindings))
  }
  return lines.join("\n")
}
