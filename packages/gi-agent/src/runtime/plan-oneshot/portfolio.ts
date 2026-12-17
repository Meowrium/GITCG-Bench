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
 * portfolio — 两层决策树（General + Single portfolio）的 manifest schema、
 * 装载与校验（D5/G8 定稿；G8 五条见 loadPortfolioWithValidation 的注释，现行口径见
 * docs/records/implemented/feature/2026-10-26-two-layer-symmetric-portfolio-repair.md）。
 *
 * - General = 一套应对所有对手的公共决策树（声明 unknown_deck）；
 * - Single = 每个对手卡组一棵专属树（声明 known_deck 且与 manifest 绑定一致），
 *   执行时由 batch-runner 按对手 deckCode 路由（routeSingle）；
 * - portfolioId = 对解析后的 { version, generalId, singles: { label: { opponentDeckCode,
 *   planId } } }（键排序、剔除 lineage/路径字段）做 sha256 前 12 位（与 computePlanId
 *   同手法）；planId 仍按单树内容寻址不变；
 * - 命名说明（D5）：`src/runtime/policy/` 的 temporal option portfolio 占用了
 *   "portfolio" 字面（同名不同义），本模块类型一律带 Plan/Resolved 前缀隔离。
 *
 * 注意：batch-runner 会 import 本模块，本模块不得 import batch-runner（循环依赖）；
 * 单计划装载逻辑（normalize + decode + validateGamePlan）与
 * batch-runner.loadPlanWithValidation 同口径地在此内联实现。
 */

import { createHash } from "node:crypto"
import { readFile, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, sep, win32 } from "node:path"
import type { DeckConfig, Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "./game-plan-v1.js"
import { simpleWhenConditions } from "./game-plan-v1.js"
import { normalizePlanNumericFields, stableStringify, validateGamePlan, type PlanValidationResult } from "./validate.js"
import { parseInsertBeforeAnchor } from "./rule-chain.js"
import { lintPlan } from "./fields-lint.js"
import { parseGameVersion } from "./version.js"

// ── manifest schema（D5） ───────────────────────────────────────────────

/** Single 路由条目执行模式 */
export type PortfolioSingleMode = "overlay" | "independent" | "general"

export interface PlanPortfolioSingleEntry {
  /** 绑定的对手卡组分享码（single 计划必须声明 known_deck 且与此一致，G8①） */
  opponentDeckCode: string
  /** 层键 label（ruleRef 前缀 `single:<label>:…`）；缺省 = opponentDeckCode；非空且不含 ':' */
  label?: string
  /** 计划文件路径（相对 manifest 所在目录解析）；mode === "general" 时省略且禁止提供 */
  planRef?: string
  /** 执行模式：overlay（默认，双层叠加）/ independent（仅 Single 独立执行）/ general（显式沿用 General） */
  mode?: PortfolioSingleMode
}

export interface ResolvedGeneralRoute {
  label: string
  opponentDeckCode: string
}

export interface PlanPortfolioV1 {
  version: "PlanPortfolioV1"
  /** general 计划文件路径（相对 manifest 所在目录解析） */
  generalPlan: string
  singles: PlanPortfolioSingleEntry[]
  /** 可选谱系快照；装载时按解析结果重算校验，不一致只收 warning（不阻断） */
  lineage?: {
    generalId: string
    singles?: Record<string, string>
  }
}

// ── 解析结果 ─────────────────────────────────────────────────────────────

export interface ResolvedSingle {
  label: string
  opponentDeckCode: string
  /** manifest 中的原始相对路径（溯源用） */
  planRef: string
  plan: GamePlanV1
  planId: string
  /** 执行模式（未写或 "overlay" 时为 "overlay"） */
  mode?: "overlay" | "independent"
}

export interface ResolvedPortfolio {
  /** 原始 manifest（相对路径与 lineage 原样保留，run 目录归档用） */
  manifest: PlanPortfolioV1
  general: GamePlanV1
  generalId: string
  singles: ResolvedSingle[]
  /** 显式声明 mode: "general" 的路由条目（运行时走 general-only） */
  generalRoutes?: readonly ResolvedGeneralRoute[]
  portfolioId: string
  /**
   * 各层 context.gameVersion 的共同版本（全部声明且相同）；全未声明或
   * force 放行的不一致 → undefined（调用方回落到 config ?? CURRENT_VERSION）。
   * 由 loadPortfolioWithValidation 装载时计算。
   */
  commonGameVersion?: Version
}

/** 本 run 的路由形态（trace meta / 归档用） */
export type PortfolioRouting = "general-only" | `single:${string}`

/**
 * portfolio 内容寻址 id：对解析后的 { version, generalId, singles: { label:
 * { opponentDeckCode, planId } } } 做 sha256 前 12 位（键排序经 stableStringify，
 * 不受 singles 数组顺序、manifest 路径字段与 lineage 影响）。
 */
export function computePortfolioId(resolved: {
  generalId: string
  singles: ReadonlyArray<{ label: string; opponentDeckCode: string; planId: string; mode?: "overlay" | "independent" }>
  generalRoutes?: ReadonlyArray<ResolvedGeneralRoute>
}): string {
  const content: Record<string, unknown> = {
    version: "PlanPortfolioV1",
    generalId: resolved.generalId,
    singles: Object.fromEntries(
      resolved.singles.map((s) => [
        s.label,
        {
          opponentDeckCode: s.opponentDeckCode,
          planId: s.planId,
          ...(s.mode !== undefined && s.mode !== "overlay" ? { mode: s.mode } : {}),
        },
      ]),
    ),
  }
  if (resolved.generalRoutes && resolved.generalRoutes.length > 0) {
    content.generalRoutes = Object.fromEntries(
      resolved.generalRoutes.map((g) => [g.label, { opponentDeckCode: g.opponentDeckCode, mode: "general" }]),
    )
  }
  return createHash("sha256").update(stableStringify(content)).digest("hex").slice(0, 12)
}

/** run 级路由：对手 deckCode 命中 singles → 该 Single，否则 null（General-only） */
export function routeSingle(portfolio: ResolvedPortfolio, opponentDeckCode: string): ResolvedSingle | null {
  return portfolio.singles.find((s) => s.opponentDeckCode === opponentDeckCode) ?? null
}

// ── 装载与校验（G8） ─────────────────────────────────────────────────────

/** Trusted caller inputs, independent of what a candidate claims. */
export interface StrictPortfolioContext {
  gameVersion: string
  deckCode: string
}

/** Frozen t3 contract: V1 + pinned v4.0.0; own runtime deck for explicit play/discard
 * references (even an otherwise valid generated card is outside this experiment).
 * Validate the raw candidate, not a normalized or auto-repaired copy. No games or asset fetches. */
export function validateStrictPlan(raw: unknown, context: StrictPortfolioContext): PlanValidationResult {
  const reject = (path: string, message: string): PlanValidationResult => ({
    ok: false, issues: [{ path, message, repairable: false }], warnings: [],
  })
  if (context?.gameVersion !== "v4.0.0") return reject("context.gameVersion", "strict validation requires the v4.0.0 runtime")
  if (typeof context.deckCode !== "string" || !context.deckCode.trim()) return reject("context.deckCode", "expected own runtime deck code")
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return reject("plan", "expected a JSON object")
  const plan = raw as GamePlanV1
  if (plan.version !== "GamePlanV1") return reject("version", "strict validation requires GamePlanV1")
  if (plan.context?.deckCode !== context.deckCode) return reject("context.deckCode", "candidate does not match the runtime deck")
  if (plan.context.gameVersion !== context.gameVersion) {
    return reject("context.gameVersion", `plan must declare runtime version ${context.gameVersion}`)
  }
  let deck: DeckConfig
  let opponentDeck: DeckConfig | undefined
  try {
    deck = DEFAULT_ASSETS_MANAGER.decode(context.deckCode)
  } catch {
    return reject("context.deckCode", "invalid runtime deck code")
  }
  const opp = plan.context.opponent
  if (opp?.kind === "mirror") opponentDeck = deck
  if (opp?.kind === "known_deck") {
    try {
      opponentDeck = DEFAULT_ASSETS_MANAGER.decode(opp.deckCode)
    } catch {
      return reject("context.opponent.deckCode", "invalid opponent deck code")
    }
  }
  const data = getData(context.gameVersion)
  const result = validateGamePlan(plan, { deck, opponentDeck, data }, { strictRaw: true })
  if (result.ok) {
    for (const { path, message } of lintPlan(plan, { deck, cardKindOf: id => data.entities.get(id)?.type })) {
      result.warnings.push({ path, message, repairable: false })
    }
  }
  return result
}

/** A reflected manifest may only reference files under its own directory, including through links. */
async function strictPlanPath(dir: string, ref: string, field: string): Promise<string> {
  if (win32.parse(ref).root || isAbsolute(ref) || ref.split(/[\\/]/).includes("..")) throw new Error(`${field}: expected a relative path within the portfolio`)
  let target: string
  try {
    target = await realpath(join(dir, ref))
  } catch {
    throw new Error(`${field}: plan file not found`)
  }
  const rel = relative(await realpath(dir), target)
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`${field}: plan file outside portfolio directory`)
  return target
}

/** 单计划装载：数值规范化 + decode + 完整校验（与 batch-runner.loadPlanWithValidation 同口径），不合法则抛错。
 * 计划声明 context.gameVersion 时用该版本数据做存在性校验（V1 版本钉扎）。 */
async function loadPlanChecked(planPath: string, what: string, strict?: { context: StrictPortfolioContext; warnings: string[] }): Promise<GamePlanV1> {
  let plan: GamePlanV1
  try {
    const raw = JSON.parse(await readFile(planPath, "utf-8")) as GamePlanV1
    plan = strict ? raw : normalizePlanNumericFields(raw)
  } catch (e) {
    if (strict) throw new Error(`${what}: plan file missing or invalid JSON`)
    throw new Error(`portfolio：${what} 的计划文件缺失或不可解析：${planPath}（${e instanceof Error ? e.message : String(e)}）`)
  }
  if (strict) {
    const { issues, warnings } = validateStrictPlan(plan, strict.context)
    for (const i of warnings) strict.warnings.push(`${what}.${i.path}: ${i.message}`)
    if (issues.length) throw new Error(issues.map(i => `${what}.${i.path}: ${i.message}`).join("\n"))
    return plan
  }
  const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode) as DeckConfig
  const opp = plan.context.opponent
  const opponentDeck = opp.kind === "mirror" ? deck
    : opp.kind === "known_deck"
      ? (DEFAULT_ASSETS_MANAGER.decode(opp.deckCode) as DeckConfig)
      : undefined
  const declaredVersion = parseGameVersion(plan.context.gameVersion)
  const data = declaredVersion === undefined ? undefined : getData(declaredVersion)
  const validation = validateGamePlan(plan, {
    deck,
    opponentDeck,
    ...(data !== undefined ? { data } : {}),
  })
  if (!validation.ok) {
    const detail = validation.issues.map((i) => `  ${i.path}: ${i.message}`).join("\n")
    throw new Error(`portfolio：${what} 计划 ${planPath} 校验失败：\n${detail}`)
  }
  return plan
}

/** 对手牌表字段（明牌先验）——General 层引用即疑似越层（lint，不阻断） */
const OPP_HAND_FIELD_RE = /^opp\.hand\./

function collectOppHandRefs(plan: GamePlanV1): string[] {
  const hits: string[] = []
  const scan = (rules: GamePlanV1["rules"], where: string): void => {
    rules?.forEach((r, i) => {
      // F4：anyOf 组整组跳过（越层 lint 只扫顶层原子条件；组内成员不逐条判定）
      for (const c of simpleWhenConditions(r.when)) {
        if (OPP_HAND_FIELD_RE.test(c.field)) hits.push(`${where}[${i}].when 引用 ${c.field}`)
      }
    })
  }
  scan(plan.rules, "rules")
  plan.phases?.forEach((p, i) => scan(p.rules, `phases[${i}].rules`))
  return hits
}

/**
 * 装载 portfolio manifest 并做 G8 校验（硬错误抛错；lint/谱系不一致收 warnings）：
 * ① 每个 single 计划的 context.opponent 须为 known_deck 且 deckCode == manifest 绑定；
 * ② general 计划须声明 unknown_deck；
 * ③ 层内 priority 唯一等单树校验由 validateGamePlan 覆盖（跨层不查——D1 层主序后无冲突语义）；
 * ④ label 非空、不含 ':'、singles 内唯一（缺省 = opponentDeckCode）；
 * ⑤ planRef 相对 manifest 所在目录解析，缺失即报错。
 * lint：general 层规则 when 引用 opp.hand.* 对手牌表字段 → warning。
 */
export async function loadPortfolioWithValidation(
  path: string,
  opts?: { force?: boolean; strict?: StrictPortfolioContext },
): Promise<{ portfolio: ResolvedPortfolio; warnings: string[] }> {
  const warnings: string[] = []
  const strict = opts?.strict && { context: opts.strict, warnings }
  let raw: PlanPortfolioV1
  try {
    raw = JSON.parse(await readFile(path, "utf-8")) as PlanPortfolioV1
  } catch (e) {
    throw new Error(`portfolio manifest 读取失败：${path}（${e instanceof Error ? e.message : String(e)}）`)
  }
  if (raw?.version !== "PlanPortfolioV1") {
    throw new Error(`portfolio ${path}：version 必须是 "PlanPortfolioV1"（实为 ${String(raw?.version)}）`)
  }
  if (typeof raw.generalPlan !== "string" || raw.generalPlan.length === 0) {
    throw new Error(`portfolio ${path}：generalPlan 必填（相对 manifest 的路径）`)
  }
  if (!Array.isArray(raw.singles)) {
    throw new Error(`portfolio ${path}：singles 必须是数组`)
  }
  const checkManifestKeys = (object: object, prefix: string, allowed: readonly string[]) => {
    for (const key of Object.keys(object)) if (!allowed.includes(key)) throw new Error(`${prefix}${key}: unknown manifest key`)
  }
  if (strict) checkManifestKeys(raw, "", ["version", "generalPlan", "singles", "lineage"])
  if (strict && raw.lineage !== undefined) {
    if (!raw.lineage || typeof raw.lineage !== "object" || Array.isArray(raw.lineage) || typeof raw.lineage.generalId !== "string") {
      throw new Error("lineage.generalId: expected a lineage object with a generalId string")
    }
    checkManifestKeys(raw.lineage, "lineage.", ["generalId", "singles"])
    const ids = raw.lineage.singles
    if (ids !== undefined && (!ids || typeof ids !== "object" || Array.isArray(ids) || Object.values(ids).some(id => typeof id !== "string"))) {
      throw new Error("lineage.singles: expected a map of labels to plan id strings")
    }
  }
  const dir = dirname(path)

  // ④ label 规范检查（在装载计划前完成，错误信息不依赖计划内容）
  const seenLabels = new Set<string>()
  const strictOpponentCodes = new Set<string>()
  const entries: Array<{ label: string; opponentDeckCode: string; planRef: string; mode: "overlay" | "independent" }> = []
  const generalRoutes: ResolvedGeneralRoute[] = []
  raw.singles.forEach((s, i) => {
    if (!s || typeof s !== "object") {
      throw new Error(`portfolio ${path}：singles[${i}] 必须是对象`)
    }
    if (typeof s.opponentDeckCode !== "string" || s.opponentDeckCode.length === 0) {
      throw new Error(`portfolio ${path}：singles[${i}].opponentDeckCode 必填`)
    }
    if (s.mode !== undefined && s.mode !== "overlay" && s.mode !== "independent" && s.mode !== "general") {
      throw new Error(`portfolio ${path}：singles[${i}].mode 非法：${JSON.stringify(s.mode)}（只接受 "overlay" | "independent" | "general"）`)
    }
    const mode: PortfolioSingleMode = s.mode ?? "overlay"
    if (mode === "general") {
      if (s.planRef !== undefined) {
        throw new Error(`portfolio ${path}：singles[${i}] 声明了 mode="general"，不得同时提供 planRef`)
      }
    } else if (typeof s.planRef !== "string" || s.planRef.length === 0) {
      throw new Error(`portfolio ${path}：singles[${i}].planRef 必填（相对 manifest 的路径）`)
    }
    if (strict) {
      checkManifestKeys(s, `singles[${i}].`, ["opponentDeckCode", "label", "planRef", "mode"])
      if (s.label !== undefined && typeof s.label !== "string") throw new Error(`singles[${i}].label: expected a string`)
      if (strictOpponentCodes.has(s.opponentDeckCode)) throw new Error(`singles[${i}].opponentDeckCode: duplicate routing key`)
      strictOpponentCodes.add(s.opponentDeckCode)
    }
    const label = s.label ?? s.opponentDeckCode
    if (label.length === 0 || label.includes(":")) {
      throw new Error(`portfolio ${path}：singles[${i}].label 非法：${JSON.stringify(label)}（必须非空且不含 ':'——ruleRef 层前缀分隔符）`)
    }
    if (seenLabels.has(label)) {
      throw new Error(`portfolio ${path}：singles[${i}].label "${label}" 重复`)
    }
    seenLabels.add(label)
    if (mode === "general") {
      generalRoutes.push({ label, opponentDeckCode: s.opponentDeckCode })
    } else {
      entries.push({ label, opponentDeckCode: s.opponentDeckCode, planRef: s.planRef!, mode })
    }
  })

  // A single repair request needs paths for every bad layer. Keep the validated objects
  // themselves (never reread a file between validation and resolving the portfolio).
  const checked = new Map<string, GamePlanV1>()
  if (strict) {
    const errors: string[] = []
    const layers = [
      { name: "general", field: "generalPlan", ref: raw.generalPlan, opponentCode: null },
      ...entries.map((e, i) => ({ name: `singles[${i}]`, field: `singles[${i}].planRef`, ref: e.planRef, opponentCode: e.opponentDeckCode })),
    ]
    for (const layer of layers) {
      try {
        const plan = await loadPlanChecked(await strictPlanPath(dir, layer.ref, layer.field), layer.name, strict)
        const opponent = plan.context.opponent
        if (layer.opponentCode === null && opponent.kind !== "unknown_deck") errors.push("general.context.opponent.kind: expected unknown_deck")
        if (layer.opponentCode !== null && (opponent.kind !== "known_deck" || opponent.deckCode !== layer.opponentCode)) {
          errors.push(`${layer.name}.context.opponent: expected known_deck matching manifest opponentDeckCode`)
        }
        checked.set(layer.name, plan)
      } catch (e) {
        errors.push(e instanceof Error ? e.message : `${layer.name}: validation failed`)
      }
    }
    if (errors.length) throw new Error(errors.join("\n"))
  }
  const general = checked.get("general") ?? await loadPlanChecked(join(dir, raw.generalPlan), "general")
  // ② general 必须 unknown_deck
  if (general.context.opponent.kind !== "unknown_deck") {
    throw new Error(
      `portfolio ${path}：general 计划必须声明 context.opponent = unknown_deck`
      + `（实为 ${general.context.opponent.kind}）——General 是面向所有对手的公共树（D3）`,
    )
  }
  // lint：general 层引用对手牌表字段 → warning（不阻断）
  for (const hit of collectOppHandRefs(general)) {
    warnings.push(`general 层规则 ${hit}：General 应只写共性规则；该明牌先验字段按批跑实际对手牌表求值，泛化语义存疑（G8 lint）`)
  }

  const singles: ResolvedSingle[] = []
  for (const [index, e] of entries.entries()) {
    const layer = `singles[${index}]`
    const plan = checked.get(layer) ?? await loadPlanChecked(join(dir, e.planRef), `single "${e.label}"`)
    const opp = plan.context.opponent
    // ① single 绑定一致性
    if (opp.kind !== "known_deck" || opp.deckCode !== e.opponentDeckCode) {
      throw new Error(
        `portfolio ${path}：single "${e.label}" 的计划必须声明 context.opponent = known_deck 且 deckCode 与 manifest 绑定一致`
        + `（manifest 绑定 ${e.opponentDeckCode}，计划声明 ${opp.kind === "known_deck" ? opp.deckCode : opp.kind}）`,
      )
    }
    singles.push({
      label: e.label,
      opponentDeckCode: e.opponentDeckCode,
      planRef: e.planRef,
      plan,
      planId: plan.planId,
      ...(e.mode !== "overlay" ? { mode: e.mode } : {}),
    })
  }

  // independent 模式结构校验：拒绝任何指向 General 的 insertBefore，且必须有开局首发与兜底策略
  for (const s of singles) {
    if (s.mode !== "independent") continue
    const singleRules = [
      ...(s.plan.rules ?? []),
      ...(s.plan.phases ?? []).flatMap((p) => p.rules ?? []),
    ]
    for (const rule of singleRules) {
      if (rule.insertBefore !== undefined) {
        throw new Error(
          `portfolio ${path}：independent single "${s.label}" 规则 priority ${rule.priority} 不得声明 insertBefore（${JSON.stringify(rule.insertBefore)}）`,
        )
      }
    }
    if (!Array.isArray(s.plan.opening?.chooseActive) || s.plan.opening.chooseActive.length === 0) {
      throw new Error(`portfolio ${path}：independent single "${s.label}" 缺少非空 opening.chooseActive`)
    }
    if (!s.plan.fallback || typeof s.plan.fallback.policy !== "string") {
      throw new Error(`portfolio ${path}：independent single "${s.label}" 缺少合法 fallback`)
    }
  }

  const generalId = general.planId
  const portfolioId = computePortfolioId({
    generalId,
    singles,
    ...(generalRoutes.length > 0 ? { generalRoutes } : {}),
  })

  // lineage 可选；与解析结果不一致 → warning（不阻断，以重算为准）
  if (raw.lineage !== undefined) {
    if (raw.lineage.generalId !== generalId) {
      warnings.push(`lineage.generalId（${raw.lineage.generalId}）与解析结果（${generalId}）不一致——以装载时重算为准`)
    }
    for (const s of singles) {
      const recorded = raw.lineage.singles?.[s.label]
      if (recorded !== undefined && recorded !== s.planId) {
        warnings.push(`lineage.singles["${s.label}"]（${recorded}）与解析结果（${s.planId}）不一致——以装载时重算为准`)
      }
    }
  }

  // 版本钉扎（V0）：各层 context.gameVersion 一致性校验。
  // 全未声明 → 放行 + warning（建议钉版本）；有声明且全部相同 → 通过；
  // 混合（有的声明有的没声明）或互不相同 → 硬错误（force 放行降级 warning）。
  const layerPlans = [general, ...singles.map((s) => s.plan)]
  const declaredVersions = layerPlans
    .map((p) => p.context.gameVersion)
    .filter((v): v is string => v !== undefined)
  let commonGameVersion: Version | undefined
  if (declaredVersions.length === 0) {
    warnings.push(
      "portfolio 各层均未声明 context.gameVersion——游戏版本未钉住"
      + "（运行按 batch config ?? CURRENT_VERSION 决定）；建议在计划中声明一致版本避免词表漂移",
    )
  } else if (declaredVersions.length === layerPlans.length && new Set(declaredVersions).size === 1) {
    commonGameVersion = declaredVersions[0] as Version
  } else {
    const shown = layerPlans
      .map((p, i) => `${i === 0 ? "general" : `single "${singles[i - 1].label}"`}=${p.context.gameVersion ?? "（未声明）"}`)
      .join("，")
    const message = `portfolio 各层 context.gameVersion 不一致（${shown}）——计划跨版本起草，词表可能漂移`
    if (!opts?.force) {
      throw new Error(`${message}；请统一各层版本，或加 --force / config.force=true 放行`)
    }
    warnings.push(`${message}；--force 放行，实际版本按 batch config.gameVersion ?? CURRENT_VERSION 决定`)
  }

  // 检查 Single 层的 insertBefore 锚点在 General 中是否存在精确匹配（仅 warning，运行时按 >= P 优雅回退；independent 模式已禁止 insertBefore，跳过）
  for (const s of singles) {
    if (s.mode === "independent") continue
    const singleRules = [
      ...(s.plan.rules ?? []),
      ...(s.plan.phases ?? []).flatMap((p) => p.rules ?? []),
    ]
    for (const rule of singleRules) {
      if (rule.insertBefore === undefined) continue
      const anchor = parseInsertBeforeAnchor(rule.insertBefore)
      if (!anchor) continue
      const generalIntents = (general as unknown as { intents?: Array<{ id?: unknown; intentId?: unknown; rules?: Array<{ priority?: unknown }> }> }).intents
      const exists = anchor.scope === "global"
        ? (general.rules ?? []).some((g) => g.priority === anchor.priority)
        : anchor.scope === "phase"
          ? (general.phases ?? []).some((p) => p.phaseId === anchor.phaseId && (p.rules ?? []).some((g) => g.priority === anchor.priority))
          : Array.isArray(generalIntents) && generalIntents.some((intent) => {
              const id = typeof intent.id === "string" ? intent.id : typeof intent.intentId === "string" ? intent.intentId : null
              return id === anchor.intentId && Array.isArray(intent.rules) && intent.rules.some((g) => g.priority === anchor.priority)
            })
      if (!exists) {
        warnings.push(
          `single "${s.label}" rule priority ${rule.priority}：insertBefore "${rule.insertBefore}" 在 general 中无精确匹配（运行时将按同链 >= ${anchor.priority} 顺位插入或跳过未激活阶段/意图）`,
        )
      }
    }
  }

  return {
    portfolio: {
      manifest: raw,
      general,
      generalId,
      singles,
      ...(generalRoutes.length > 0 ? { generalRoutes } : {}),
      portfolioId,
      commonGameVersion,
    },
    warnings,
  }
}

/** Tournament preflight. Reloads all layers on every call; rejects on hard errors only. */
export async function validateStrictPortfolio(path: string, context: StrictPortfolioContext) {
  if (!context) throw new Error("context: strict validation requires runtime gameVersion and deckCode")
  return loadPortfolioWithValidation(path, { strict: context })
}
