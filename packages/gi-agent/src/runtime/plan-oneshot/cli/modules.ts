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
 * harness 模块注册表（设计文档 2026-08-28-agentic-plan-harness §模块注册表）。
 *
 * author / reflect 共用的"按需复看"通道：LLM 经 request_modules 命令按 kind+id
 * 索取补充资料，本模块把请求解析为内容块。封闭集合——未知 kind/id 返回错误
 * 文案块（不抛异常，让模型看到并修正请求）。
 *
 * 共享模块：fewshot_plan / field_reference / card_detail / character_detail /
 *          character_profile / dice_prior
 * reflect 专属：decision_detail / rule_drilldown / fallback_detail / fallback_report /
 *          game_summary / plan_simulate（规则链静态回放矩阵，patch 修订模式的扰动预演）
 *          （fallback_report = 覆盖率护栏：fallback 决策点的聚类聚合报告，harness 反思默认注入）
 */

import { readFile, readdir } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { GameData } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { AssetsManager } from "@gi-tcg/assets-manager"
import type { RepositoryAuthorAssets } from "../repository-author-assets.js"
import { getCharacterSkillProfile } from "../../../knowledge/character-skill-profiles.js"
import { formatDicePriorMarkdown } from "../dice-prior.js"
import { compactStateDigest, ENGINE_DELEGATED_NOTE, formatChosen, formatInfoFlow, formatMulliganActual, formatOracleBest, isDigestVisibleEntry } from "./evidence-extract.js"
import { readMulliganEvidence } from "../decision-evidence.js"
import { cardMarkers, characterMarkers, skillMarkers, type SkillFaceLookup } from "./deck-detail.js"
import type { EvidenceMode } from "./evidence-extract.js"
import { isEngineDelegatedPick } from "../trace.js"
import type { PlanTraceFile, PlanTraceEntry } from "../trace.js"
import { backfillTraceSignatures } from "../sig-backfill.js"
import { formatRuleKey, parseRuleKey } from "../rule-key.js"
import { perspectiveSideOf } from "../perspective.js"
import { judgeFewshotDeck, type FewshotDeckVerdict } from "./fewshot-plan-deck.js"
import type { ServedModule, ModuleRequest } from "./agent-loop.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { ResolvedPortfolio } from "../portfolio.js"
import {
  loadReplayCorpus,
  replayPlan,
  replayPortfolio,
  formatMatrixSummary,
  type ReplayCorpus,
  type PortfolioReplayResult,
} from "../plan-replay.js"
import { D6_LABEL_GENERAL_CROSS_GROUP, D6_LABEL_GENERAL_THIS_GROUP_ONLY, d6SingleLabel } from "../d6-labels.js"

/** 单个模块内容硬上限（防上下文爆炸） */
export const MAX_MODULE_CHARS = 4000

/**
 * P1-4（2026-09-20）per-method 决策/兜底分解行（**单一来源**：反思 Battle stats 段
 * 由 `formatReflectPerMethodLine` 调用，fallback_report / game_summary 走同一渲染）。
 *
 * 输入 = trace summary 的 `perMethod`（逐方法**原始**计数：selectCard 桶内 fallback 照数）。
 * 输出 = `action:42/12 chooseActive:1/1 rerollDice:1/0 switchHands:1/0 selectCard:6/6`；
 * 方法按固定顺序排列（action / chooseActive / switchHands / rerollDice / selectCard，
 * 未知方法按字典序追加）⇒ 同输入恒同串（可逐字节测试）。空输入返回空串。
 */
export function formatPerMethodDecisions(
  perMethod: Record<string, { total: number; ruleMatched?: number; fallback: number }> | undefined,
): string {
  if (!perMethod) return ""
  const canonical = ["action", "chooseActive", "switchHands", "rerollDice", "selectCard"]
  const keys = Object.keys(perMethod)
  const ordered = [
    ...canonical.filter((k) => perMethod[k] !== undefined),
    ...keys.filter((k) => !canonical.includes(k)).sort(),
  ]
  return ordered.map((k) => `${k}:${perMethod[k].total}/${perMethod[k].fallback}`).join(" ")
}

/**
 * 反思 prompt「Battle stats」段的 per-method 分解行（P1-4；run-plan-reflect.ts 调用，
 * 行文本在此单点定义 ⇒ 可在 modules.test.ts 离线钉扎）。
 *
 * 输入 = **批跑** summary.json 的 `perMethod`（各局 trace.summary.perMethod 求和）与
 * `selectCardDecisions`；代选点数与总点数都从 perMethod 自身推导（total 桶求和 =
 * 各局 decisionCounts.total 之和），故不依赖 trace 侧 decisionCounts 是否被搬运到批跑级。
 *
 * 语义注记（metrics 文档同步波要用）：
 * - 计数为逐方法**原始**条目数（含 selectCard 代选点与 opening 类决策点）；
 * - 顶层 `avgCoverage` / `fallbackRate` 已剔除 selectCard（分母 = total − selectCard），
 *   故本行与顶层数字不可直接相加——行内注记明说换算；
 * - 旧 run 的 summary.json 无 perMethod ⇒ 显式降级行（不静默省略，避免误读为 0）。
 */
export function formatReflectPerMethodLine(summary: {
  perMethod?: Record<string, { total: number; ruleMatched?: number; fallback: number }>
  /** 批跑级代选点总数（= Σ trace decisionCounts.selectCard）；缺省回落 perMethod.selectCard.total */
  selectCardDecisions?: number
}): string {
  const breakdown = formatPerMethodDecisions(summary.perMethod)
  if (breakdown === "") {
    return "Per-method breakdown (decisions/fallback): (unavailable — this run's summary.json carries no perMethod aggregate; produced by an older plan:batch. Re-run plan:batch to get the breakdown.)"
  }
  const per = summary.perMethod ?? {}
  const total = Object.values(per).reduce((s, b) => s + b.total, 0)
  const selectCard = summary.selectCardDecisions ?? per.selectCard?.total ?? 0
  const note = selectCard > 0
    ? ` — raw per-method entry counts. The ${selectCard} selectCard point(s) are engine-delegated first-candidate picks: they are excluded from the coverage denominator (${total} − ${selectCard} = ${total - selectCard} rule-evaluable decision points) and from the fallback count, so this raw breakdown does not sum to the coverage/fallback figures above.`
    : " — raw per-method entry counts (opening-class decision points included); engine-delegated selectCard points, when present, are excluded from the coverage denominator and from the fallback count above."
  return `Per-method breakdown (decisions/fallback): ${breakdown}${note}`
}

/** 交叉对手证据合并（2026-08-30 无 oracle 自进化臂 §3）：一个对手组 = 一个 run 目录 */
export interface RunDirGroup {
  /** 组名（run 目录 basename），多组时 decision_detail/game_summary 的 id 需带 "组名/" 前缀 */
  label: string
  dir: string
  /**
   * 本组路由到的 single label（Phase 3a 接口约定，值由 Phase 3b 的 reflect 装载侧
   * 填）：portfolio 模式下本组对局按该 single 路由（组合链）；缺省 = 未知/未路由
   * （general-only）。plan_simulate 分层矩阵与 fallback_report 的 D6 路由建议据此
   * 判定本组形态；trace 文件已带 routing 时以 trace 为准。
   */
  singleLabel?: string
}

export interface ModuleResolverContext {
  evolutionV4?: boolean
  /**
   * 牌表结构化标记开关（与 `--deck-detail-markers` 同源；缺省 = true）。
   * card_detail / character_detail 与 author 首轮 deck detail 用同一套数据派生标记
   * （能量获取 / 隐藏技能 / 快慢动作 / 可用次数 / 每回合上限 / 持续回合 / 不可调和 /
   * 随宿主弃置 / 技能基础伤害）。
   */
  deckDetailMarkers?: boolean
  /**
   * 卡面事实表（可选）：character_detail 技能行补 `base dmg …` / `no direct damage …`
   * 的静态真值源（与 author 首轮 deck detail 同源）；缺省不打伤害标记。
   */
  cardFace?: SkillFaceLookup
  /** reflect 侧：批跑输出目录与本侧编号 */
  runDir?: string
  /** 多对手证据包：设置后覆盖 runDir（分组聚合 drilldown/fallback，detail/summary 按组名寻址） */
  runDirs?: RunDirGroup[]
  side?: 0 | 1
  evalSuffix?: string
  /** engine-only：eval 读取分支整体门控（drilldown/detail 只保留 trace 部分，默认 oracle） */
  evidence?: EvidenceMode
  /**
   * 两层组合（portfolio）上下文：设置后 plan_simulate 用 replayPortfolio 产出
   * 分层 × 分组矩阵（每组按路由回放，层化键）；无 portfolio 保持现状全池化。
   * 装载侧（Phase 3b）负责 loadPortfolioWithValidation 并注入。
   */
  portfolio?: ResolvedPortfolio
  /** 当前工作计划（patch 合并后的最新版；缺省 = 原计划）——plan_simulate 的求值对象 */
  currentPlan?: () => GamePlanV1 | null
  /** 原计划（diff 基准） */
  basePlan?: GamePlanV1
  /** Single author：已定稿 General 的完整 JSON 原文，供 general_plan 模块分段读取 */
  generalPlanText?: string
  /** 延迟加载语料（run 目录大时避免重复读盘）；缺省时 plan_simulate 按需自建 */
  loadCorpus?: () => Promise<ReplayCorpus>
  /** 静态求值用 GameData（hand.countWithTag 需要卡牌 tag；plan:reflect 注入） */
  gameData?: GameData
  /**
   * 版本化卡面数据（V1 版本钉扎）：card_detail / character_detail 按该版本取数；
   * 缺省 DEFAULT_ASSETS_MANAGER（latest，旧行为）。
   */
  assets?: AssetsManager | RepositoryAuthorAssets
  /**
   * decision_detail 的 trace 条目原文里把整条 stateSignature 换成指针文案。
   * 仅 evidencePack 导出路径使用（签名在 stateSignatures.jsonl 有专属整条落盘，
   * digest 不重复携带 10KB 级 JSON）；reflect 路径不设，行为不变。
   */
  sigRedact?: boolean
  /**
   * 本次运行的**己方**牌表卡组码（author = `--deck`；reflect = 被修订计划各层的
   * `context.deckCode`）。fewshot_plan 按它核对示例是不是同一副牌：命中即拒送
   * （判据见 cli/fewshot-plan-deck.ts）。缺省/空 ⇒ 无法核对，同样不送。
   */
  ownDeckCodes?: readonly string[]
}

const COST_LABELS: Record<string, string> = {
  GCG_COST_DICE_CRYO: "cryo", GCG_COST_DICE_HYDRO: "hydro", GCG_COST_DICE_PYRO: "pyro",
  GCG_COST_DICE_ELECTRO: "electro", GCG_COST_DICE_ANEMO: "anemo", GCG_COST_DICE_GEO: "geo",
  GCG_COST_DICE_DENDRO: "dendro", GCG_COST_DICE_VOID: "void", GCG_COST_DICE_OMNI: "omni",
  GCG_COST_DICE_SAME: "same", GCG_COST_DICE_ALIGNED: "same",
  GCG_COST_ENERGY: "energy", GCG_COST_LEGEND: "legend",
  GCG_COST_SPECIAL_ENERGY: "specialEnergy", GCG_COST_SKIRK_SPECIAL_ENERGY: "specialEnergy",
}

const SKILL_TYPE_LABELS: Record<string, string> = {
  normal_attack: "normal attack",
  elemental_skill: "elemental skill",
  burst: "burst",
}

/**
 * 资产标签枚举 → core 实体短名（`hand.countWithTag.<tag>` 的运行时比较值，
 * 见 fields.ts）。权威来源是 GameData 实体 tags（@gi-tcg/data builder 的
 * `.tags("weapon")` 短名）；本表只在调用方未注入 gameData 时兜底。
 * 无 core 对应的资产标签（GCG_TAG_SLOWLY / GCG_TAG_NON_DISCOVERABLE /
 * GCG_TAG_QUICKLY 等）不映射——渲染出来会诱导 LLM 写出运行时恒假的条件。
 */
const CORE_TAGS_BY_ASSET_TAG: Record<string, readonly string[]> = {
  GCG_TAG_TALENT: ["talent"],
  GCG_TAG_ARTIFACT: ["artifact"],
  GCG_TAG_WEAPON: ["weapon"],
  GCG_TAG_WEAPON_SWORD: ["sword"],
  GCG_TAG_WEAPON_CLAYMORE: ["claymore"],
  GCG_TAG_WEAPON_POLE: ["pole"],
  GCG_TAG_WEAPON_BOW: ["bow"],
  GCG_TAG_WEAPON_CATALYST: ["catalyst"],
  GCG_TAG_FOOD: ["food"],
  GCG_TAG_RESONANCE: ["resonance"],
  GCG_TAG_LEGEND: ["legend"],
  GCG_TAG_ALLY: ["ally"],
  GCG_TAG_PLACE: ["place"],
  GCG_TAG_ITEM: ["item"],
  GCG_TAG_CARD_BLESSING: ["blessing"],
  GCG_TAG_ADVENTURE_PLACE: ["adventureSpot", "place"],
}

/**
 * 卡牌 core 实体短名 tag：GameData 实体 tags 优先（与 fields.ts 的运行时
 * 比较同源），资产枚举经 CORE_TAGS_BY_ASSET_TAG 兜底；查不到的标签丢弃。
 */
export function coreTagsOf(defId: number, assetTags: readonly string[], gameData?: GameData): string[] {
  const fromData = gameData?.entities.get(defId)?.tags
  if (fromData !== undefined) {
    return [...new Set(fromData.map((t) => String(t).toLowerCase()))]
  }
  const out: string[] = []
  for (const t of assetTags) {
    for (const core of CORE_TAGS_BY_ASSET_TAG[t] ?? []) {
      if (!out.includes(core)) out.push(core)
    }
  }
  return out
}

export function formatCost(costs: ReadonlyArray<{ type: string; count: number }>): string {
  if (costs.length === 0) return "0"
  return costs.map((c) => `${c.count}${COST_LABELS[c.type] ?? c.type}`).join("+")
}

/** 多行效果文本压成单行，保持每个条目一行 */
export function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, "; ").trim()
}

function promptFile(rel: string): string {
  return fileURLToPath(new URL(`../prompts/${rel}`, import.meta.url))
}

function truncate(content: string, maxChars: number = MAX_MODULE_CHARS): string {
  if (content.length <= maxChars) return content
  return `${content.slice(0, maxChars)}\n…(truncated; the original is ${content.length} chars)`
}

function notFound(kind: string, id: string | number | undefined, detail: string): ServedModule {
  return { key: `${kind}:${id ?? ""}`, content: `(${kind} ${id ?? ""} not found: ${detail})` }
}

// ── 共享模块 ─────────────────────────────────────────────────────────

/**
 * fewshot_plan 同牌组闸的拒送文案。**只**给出卡组码与判据，不给示例正文/planId/规则
 * 内容——这份文案会进本轮 feedback 与 `<out>.transcript.jsonl` 的 feedback 字段，
 * 是「为什么没送」的唯一留痕面（不是静默省略）。
 */
function formatFewshotWithheld(verdict: Exclude<FewshotDeckVerdict, { kind: "different" }>): string {
  if (verdict.kind === "same") {
    const basis = verdict.basis === "code-equality"
      ? "identical deck code string"
      : "equal decks under the official sharing-code spec (characters as an order-insensitive multiset — the code's character order carries no gameplay meaning; action cards as a multiset)"
    return [
      `(fewshot_plan withheld — not served this round: the bundled worked example is a finished plan for **this round's own deck**, so serving it would hand the authoring conversation a complete answer for the deck you are asked to plan.)`,
      ``,
      `- your deckCode: ${verdict.ownDeckCode}`,
      `- example deckCode: ${verdict.exampleDeckCode}`,
      `- same-deck basis: ${basis}`,
      `- the example's JSON body, its planId and its rule contents are deliberately not included in this response.`,
      ``,
      `Use \`field_reference\` (the field-by-field \`when\` manual) and the schema sections already in this prompt for shape; do not request \`fewshot_plan\` again this round — the same check will withhold it.`,
    ].join("\n")
  }
  const reason = {
    "no-own-deck-code": "this run has no own deckCode in the module context, so the example's deck cannot be compared with yours",
    "example-missing-deck-code": "the bundled example carries no context.deckCode",
    "example-unparsable": `the bundled example's deckCode (${verdict.offendingDeckCode ?? "?"}) does not decode under the official sharing-code spec`,
    "own-unparsable": `this run's own deckCode (${verdict.offendingDeckCode ?? "?"}) does not decode under the official sharing-code spec`,
  }[verdict.reason]
  return [
    `(fewshot_plan withheld — not served this round: the harness could not verify that the bundled worked example is for a different deck than this round's own deck, and an unverified example is not served.)`,
    ``,
    `- reason: ${reason}`,
    `- the example's JSON body, its planId and its rule contents are deliberately not included in this response.`,
    ``,
    `Use \`field_reference\` (the field-by-field \`when\` manual) and the schema sections already in this prompt for shape.`,
  ].join("\n")
}

function serveFewshotPlan(ctx: ModuleResolverContext): ServedModule {
  const raw = readFileSync(promptFile("examples/fewshot-plan.json"), "utf-8")
  const plan = JSON.parse(raw) as { planId?: string; author?: string }
  // 同牌组闸（用户确认的最小修复）：示例是一份真实卡组的完整计划，一旦它就是本次己方
  // 牌组，送出即计划泄漏 + "a different deck" 事实错误 ⇒ 拒送并给出判据（进 feedback /
  // transcript）。不同则照旧可用。
  const verdict = judgeFewshotDeck({ example: plan, ownDeckCodes: ctx.ownDeckCodes ?? [] })
  if (verdict.kind !== "different") {
    return { key: "fewshot_plan", content: formatFewshotWithheld(verdict) }
  }
  const header = `A complete, well-formed GamePlanV1 example (from planId=${plan.planId ?? "?"}, author=${plan.author ?? "?"}).`
    + ` Note: this is a plan for **a different deck** (verified against this round's own deckCode under the official sharing-code spec) — learn only its shape (phase layout, dice-condition style, the numeric basis of reasons, priority ordering); never copy its character/card defIds — those ids are not in your deck list.`
  return { key: "fewshot_plan", content: `${header}\n\n\`\`\`json\n${raw.trim()}\n\`\`\`` }
}

const MODULE_SEGMENT_CHARS = 3500
const UNTRUNCATED_MODULE_KINDS = new Set(["fewshot_plan", "field_reference", "general_plan"])

/** 长文档无损分段：优先在换行处切开，拼接全部分段可逐字还原原文。 */
export function segmentModuleText(text: string): string[] {
  if (text.length <= MODULE_SEGMENT_CHARS) return [text]
  const segments: string[] = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(start + MODULE_SEGMENT_CHARS, text.length)
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end)
      if (newline > start + Math.floor(MODULE_SEGMENT_CHARS / 2)) end = newline + 1
    }
    segments.push(text.slice(start, end))
    start = end
  }
  return segments
}

function serveSegmentedDocument(kind: string, text: string, id: string | number | undefined): ServedModule {
  const segments = segmentModuleText(text)
  const serve = (index: number): ServedModule => ({
    key: `${kind}:${index + 1}`,
    content: `(${kind} segment ${index + 1}/${segments.length}; request id=${index + 2} for the next segment)\n\n${segments[index]}`,
  })
  if (id === undefined || id === "") {
    const first = serve(0)
    return {
      key: kind,
      content: `(${kind}: ${segments.length} segment(s), ${text.length} chars total. Request {"kind":"${kind}","id":N} with N=1..${segments.length} to read the complete document without truncation.)\n\n${first.content}`,
    }
  }
  const index = Number(id)
  if (!Number.isInteger(index) || index < 1 || index > segments.length) {
    return notFound(kind, id, `id must be an integer segment number in 1..${segments.length}`)
  }
  return serve(index - 1)
}

function serveFieldReference(id: string | number | undefined, evolutionV4 = false): ServedModule {
  const reference = readFileSync(promptFile("field-reference.md"), "utf-8")
  const text = evolutionV4 ? `${reference}\n\n${readFileSync(promptFile("v4-tactical-surface.md"), "utf-8")}` : reference
  return serveSegmentedDocument("field_reference", text, id)
}

function serveGeneralPlan(ctx: ModuleResolverContext, id: string | number | undefined): ServedModule {
  if (ctx.generalPlanText === undefined) return notFound("general_plan", id, "General full text is available only in Single author mode with --general-plan")
  return serveSegmentedDocument("general_plan", ctx.generalPlanText, id)
}

function serveDicePrior(): ServedModule {
  return { key: "dice_prior", content: formatDicePriorMarkdown() }
}

async function ensureCardData(assets: AssetsManager | RepositoryAuthorAssets): Promise<void> {
  // 与 createDeckContext 同源：同步数据需经 prepareForSync 预热（60s 超时由调用环境兜底）
  await assets.prepareForSync()
}

async function serveCardDetail(ctx: ModuleResolverContext, id: number): Promise<ServedModule> {
  const assets = ctx.assets ?? DEFAULT_ASSETS_MANAGER
  await ensureCardData(assets)
  const data = assets.getDataSync(id) as unknown as Record<string, unknown>
  if (Array.isArray(data.skills)) {
    return notFound("card_detail", id, "this id is a character, not an action card — use character_detail instead")
  }
  const name = String(data.name ?? id)
  const costs = Array.isArray(data.playCost) ? (data.playCost as Array<{ type: string; count: number }>) : []
  const assetTags = Array.isArray(data.tags) ? (data.tags as string[]) : []
  const tags = coreTagsOf(id, assetTags, ctx.gameData).join("/")
  // 与 author 首轮牌表详情同一套标记（含卡面伤害/装备/召唤物标记；P2-4）：模块上下文
  // 未注入 cardFace 时只有实体侧标记，与旧字节一致。
  const marks = ctx.deckDetailMarkers === false || ctx.gameData === undefined ? [] : cardMarkers(ctx.gameData, id, ctx.cardFace)
  const markNote = marks.length > 0 ? ` [${marks.join(" · ")}]` : ""
  const lines = [
    `${id} ${name} | cost ${formatCost(costs)} | tags: ${tags || "none"}${markNote}`,
    `Effect: ${oneLine(String(data.description ?? ""))}`,
  ]
  if (typeof data.playingDescription === "string" && data.playingDescription) {
    lines.push(`When played: ${oneLine(data.playingDescription)}`)
  }
  return { key: `card_detail:${id}`, content: lines.join("\n") }
}

async function serveCharacterDetail(ctx: ModuleResolverContext, id: number): Promise<ServedModule> {
  const assets = ctx.assets ?? DEFAULT_ASSETS_MANAGER
  await ensureCardData(assets)
  const data = assets.getDataSync(id) as unknown as Record<string, unknown>
  if (!Array.isArray(data.skills)) {
    return notFound("character_detail", id, "this id is not a character (character defIds are usually 4 digits, action cards 6)")
  }
  const name = String(data.name ?? id)
  const charMarks = ctx.deckDetailMarkers === false || ctx.gameData === undefined ? [] : characterMarkers(ctx.gameData, id)
  const charMarkNote = charMarks.length > 0 ? ` [${charMarks.join(" · ")}]` : ""
  const lines = [`${id} ${name} | HP ${data.hp ?? "?"} | max energy ${data.maxEnergy ?? "?"}${charMarkNote}`]
  for (const s of data.skills as Array<Record<string, unknown>>) {
    if (s.hidden === true) continue
    const costs = Array.isArray(s.playCost) ? (s.playCost as Array<{ type: string; count: number }>) : []
    const type = SKILL_TYPE_LABELS[String(s.type)] ?? String(s.type ?? "?")
    const skillId = typeof s.id === "number" ? s.id : undefined
    const marks = ctx.deckDetailMarkers === false ? [] : skillMarkers(ctx.gameData, id, skillId, ctx.cardFace)
    const markNote = marks.length > 0 ? ` [${marks.join(" · ")}]` : ""
    lines.push(`  - ${type} "${String(s.name ?? "?")}" cost ${formatCost(costs)}${markNote}: ${oneLine(String(s.description ?? s.rawDescription ?? ""))}`)
  }
  return { key: `character_detail:${id}`, content: lines.join("\n") }
}

function serveCharacterProfile(id: number, assets = DEFAULT_ASSETS_MANAGER as ModuleResolverContext["assets"]): ServedModule {
  const p = getCharacterSkillProfile(id)
  if (!p) return notFound("character_profile", id, "no aggregated profile for that character")
  const name = assets?.getNameSync(id) ?? String(id)
  const lines = [
    `${id} ${name} skill profile (statically analyzed from the card-definition source):`,
    `- elemental skill creates a summon (recurring value; better played early): ${p.hasSummon ? "yes" : "no"}`,
    `- elemental skill attaches a self status (a buff, usable the same round): ${p.hasSelfStatus ? "yes" : "no"}`,
    `- elemental skill attaches a team combat status: ${p.hasCombatStatus ? "yes" : "no"}`,
    `- opening active priority openingPriority=${p.openingPriority} (0-4; higher = a better opener)`,
  ]
  return { key: `character_profile:${id}`, content: lines.join("\n") }
}

// ── reflect 专属模块 ─────────────────────────────────────────────────

interface EvalPointLite {
  seq: number
  visitGap?: number | null
  isBlunder?: boolean
  isDivergence?: boolean
  alignmentMiss?: boolean
  oracleBest?: string
  matchedRule?: string | null
  valueBefore?: number
  valueAfter?: number
  valueDelta?: number | null
}

function reflectFileNames(ctx: ModuleResolverContext): { traceName: string; evalName: string } {
  const side = ctx.side ?? 0
  const suffix = ctx.evalSuffix ? `.${ctx.evalSuffix}` : ""
  return {
    traceName: side === 0 ? "plan_trace.json" : "plan_trace.side1.json",
    evalName: side === 0 ? `plan_eval${suffix}.json` : `plan_eval${suffix}.side1.json`,
  }
}

/**
 * 逐局证据渲染视角（**本文件唯一判据入口**）：该局 `trace.side`（实际执舵侧）优先，
 * 缺失 / 非法（旧产物、手工语料）回落请求侧 `ctx.side`。判据本体 = `../perspective.js`
 * （与回放求值侧 `ReplayPoint.side`、签名回填 `exposeState(trace.side, …)` 同源）。
 *
 * 与 `reflectFileNames` 的分工：后者只决定**读哪份归档计划**的 trace / eval 文件
 * （`ctx.side`），本函数决定**按谁的视角渲染**（`trace.side`）——`alternateFirstPlayer`
 * 下两者不同，混用会让 seat1 局的证据文本全场 self/opponent 反转。
 */
function renderSideOf(ctx: ModuleResolverContext, trace: PlanTraceFile): 0 | 1 {
  return perspectiveSideOf(trace.side, ctx.side ?? 0)
}

async function gameDirs(runDir: string): Promise<string[]> {
  return (await readdir(runDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
    .map((e) => e.name)
    .sort()
}

/** 证据目录分组：runDirs 优先，单目录退化为匿名组（label=""，行格式与旧版一致） */
function dirGroupsOf(ctx: ModuleResolverContext): RunDirGroup[] {
  if (ctx.runDirs && ctx.runDirs.length > 0) return ctx.runDirs
  return ctx.runDir ? [{ label: "", dir: ctx.runDir }] : []
}

/** 多组模式下 decision_detail/game_summary 的 id 寻址："组名/game-003[:42]"；单组兼容裸 id */
function parseGroupQualifiedId(
  ctx: ModuleResolverContext,
  id: string,
): { group: RunDirGroup; rest: string } | { error: string } {
  const groups = dirGroupsOf(ctx)
  if (groups.length === 0) return { error: "no run directory (reflect context missing)" }
  if (groups.length === 1) return { group: groups[0], rest: id }
  const m = /^([^/\s]+)\/(.+)$/.exec(id)
  if (!m) {
    return { error: `in a multi-opponent evidence pack the id needs the opponent-group prefix (e.g. ${groups[0].label}/${id}); available group names: ${groups.map((g) => g.label).join(", ")}` }
  }
  const group = groups.find((g) => g.label === m[1])
  if (!group) return { error: `unknown group name "${m[1]}"; available group names: ${groups.map((g) => g.label).join(", ")}` }
  return { group, rest: m[2] }
}

/** 行内 game 名前缀（多组时 "组名/"，单组空串） */
function gameTagOf(groups: RunDirGroup[], group: RunDirGroup, game: string): string {
  return groups.length > 1 ? `${group.label}/${game}` : game
}

async function readGameFiles(ctx: ModuleResolverContext, groupDir: string, game: string): Promise<{
  trace: PlanTraceFile | null
  evalBySeq: Map<number, EvalPointLite> | null
}> {
  const { traceName, evalName } = reflectFileNames(ctx)
  const dir = join(groupDir, game)
  let trace: PlanTraceFile | null = null
  let evalBySeq: Map<number, EvalPointLite> | null = null
  try {
    trace = JSON.parse(await readFile(join(dir, traceName), "utf-8")) as PlanTraceFile
  } catch { /* 缺 trace 视为无数据 */ }
  // lean trace：从同局 state log 反查回填签名（full / 旧格式恒 no-op；
  // sig-backfill 内部按 game 目录缓存，重复模块请求不重读 state log）
  if (trace) await backfillTraceSignatures(dir, trace)
  // engine-only：eval 读取分支整体门控（泄漏通道 §1.3）
  if (ctx.evidence !== "engine-only") {
    try {
      const ev = JSON.parse(await readFile(join(dir, evalName), "utf-8")) as { points?: EvalPointLite[] }
      if (ev.points) evalBySeq = new Map(ev.points.map((p) => [p.seq, p]))
    } catch { /* 未跑 oracle 时无 eval */ }
  }
  return { trace, evalBySeq }
}

/** 规则键重建（拼键统一走 rule-key.ts）：phase:<phaseId>:<priority> / global:<priority> / opening:<priority>；组合模式条目带层前缀 */
function ruleKeyOf(e: PlanTraceEntry): string | null {
  if (!e.matchedRule) return null
  return formatRuleKey({
    scope: e.matchedRule.scope,
    priority: e.matchedRule.priority,
    phaseId: e.phaseId,
    layer: e.matchedRule.layer,
    layerLabel: e.matchedRule.layerLabel,
  })
}

function evalMarker(p: EvalPointLite | undefined): string {
  if (!p) return ""
  if (p.alignmentMiss) return " | oracle misaligned"
  const gap = p.visitGap != null ? ` gap=${p.visitGap.toFixed(2)}` : ""
  const mark = p.isBlunder ? " ✗" : p.isDivergence ? " ~" : " ✓"
  return ` | oracle ${p.oracleBest ? formatOracleBest(p.oracleBest) : "?"}${gap}${mark}`
}

async function serveDecisionDetail(ctx: ModuleResolverContext, id: string): Promise<ServedModule> {
  const qualified = parseGroupQualifiedId(ctx, id)
  if ("error" in qualified) return notFound("decision_detail", id, qualified.error)
  const m = /^(game-[^:\s]+):(\d+)$/.exec(qualified.rest)
  if (!m) return notFound("decision_detail", id, "id must have the form game-N:seq (e.g. game-003:42)")
  const [, game, seqStr] = m
  const seq = Number(seqStr)
  const { trace, evalBySeq } = await readGameFiles(ctx, qualified.group.dir, game)
  if (!trace) return notFound("decision_detail", id, "no trace file for that game")
  const idx = trace.entries.findIndex((e) => e.seq === seq)
  if (idx < 0) return notFound("decision_detail", id, "no such seq")
  // 视角 = 该局执舵侧（trace.side），不是请求侧 ctx.side（交替局二者不同）
  const side = renderSideOf(ctx, trace)
  const entry = trace.entries[idx]
  // sigRedact（仅导出路径）：整条签名在 stateSignatures.jsonl 落盘，digest 行以指针代替
  const entryJson = ctx.sigRedact === true
    ? JSON.stringify({ ...entry, stateSignature: `<omitted; the full signature is in stateSignatures.jsonl seq=${entry.seq}>` })
    : JSON.stringify(entry)
  const lines: string[] = [
    `decision point ${id} (round ${entry.round}):`,
    entry.stateSignature ? `position: ${compactStateDigest(entry.stateSignature, side)}` : "position: (no state signature)",
    ``,
    `raw trace entry:`,
    entryJson,
  ]
  const p = evalBySeq?.get(seq)
  if (p) lines.push(``, `raw oracle recomputation:`, JSON.stringify(p))
  const neighbors = [trace.entries[idx - 1], trace.entries[idx + 1]].filter(Boolean) as PlanTraceEntry[]
  if (neighbors.length > 0) {
    lines.push(``, `neighboring decision points:`)
    for (const nb of neighbors) {
      // P2-7：邻居条目行尾接 mutation 折叠归因段（单一渲染函数 = evidence-extract.formatInfoFlow；
      // 无 infoFlow 键 ⇒ 空串 ⇒ 行逐字节退化为旧形态）。本条目的 infoFlow 另在 raw trace entry
      // JSON 里原样可见（JSON.stringify 不丢键）。
      const infoFlow = formatInfoFlow(nb.infoFlow, side)
      lines.push(`- [seq${nb.seq} ${nb.method}] ${ruleKeyOf(nb) ?? (nb.fallbackUsed ? "<fallback>" : "-")} → ${formatChosen(nb.chosen)}${infoFlow !== "" ? ` | ${infoFlow}` : ""}`)
    }
  }
  return { key: `decision_detail:${id}`, content: lines.join("\n") }
}

async function serveRuleDrilldown(ctx: ModuleResolverContext, ruleRef: string): Promise<ServedModule> {
  const groups = dirGroupsOf(ctx)
  // 层标注（层化键自带层信息：general:… / single:<label>:… / intent:<id>:…；旧单树无前缀）
  const parsed = parseRuleKey(ruleRef)
  const layerNote = parsed?.layer
    ? parsed.layer.kind === "general"
      ? "(General layer)"
      : parsed.layer.kind === "intent"
        ? `(Intent layer: ${parsed.layer.id})`
        : `(Single layer: ${parsed.layer.label})`
    : parsed
      ? "(legacy single-tree format, no layer)"
      : "(invalid ruleRef)"
  const hitLines: string[] = []
  const missLines: string[] = []
  const sections: string[] = []
  for (const group of groups) {
    const groupHits: string[] = []
    const groupMisses: string[] = []
    for (const g of await gameDirs(group.dir)) {
      const { trace, evalBySeq } = await readGameFiles(ctx, group.dir, g)
      if (!trace) continue
      // 逐局视角 = 该局执舵侧（trace.side）；同一 drilldown 可跨执舵侧不同的局
      const side = renderSideOf(ctx, trace)
      for (const e of trace.entries) {
        // P1-4：可见面判据单一来源（action / switchHands / selectCard 代选点）。
        // selectCard 条目的 matchedRule 恒 null 且无 thenMiss ⇒ 本循环对它们恒不产出命中
        // 行（纯放行不影响结果）；switchHands 命中 opening 规则（如 opening:0）时才出现，
        // 这是修复前 drilldown 里 opening 层规则恒 no-hit 的根因。
        if (!isDigestVisibleEntry(e)) continue
        const key = ruleKeyOf(e)
        const digest = e.stateSignature ? compactStateDigest(e.stateSignature, side) : "(no state)"
        const tag = gameTagOf(groups, group, g)
        if (key === ruleRef) {
          // P2-7：命中行行尾接 mutation 折叠归因段（单一渲染函数 formatInfoFlow；无键 ⇒ 空串退化）
          const infoFlow = formatInfoFlow(e.infoFlow, side)
          groupHits.push(`[${tag} seq${e.seq}] ${digest} | chose ${formatChosen(e.chosen)}${evalMarker(evalBySeq?.get(e.seq) ?? undefined)}${infoFlow !== "" ? ` | ${infoFlow}` : ""}`)
        } else if ((e.thenMiss ?? []).includes(ruleRef)) {
          // 落空行同样是本决策点的 entry 行 ⇒ 同一位置同一函数（归因段让"那一刻引擎发生了什么"可读）
          const infoFlow = formatInfoFlow(e.infoFlow, side)
          groupMisses.push(`[${tag} seq${e.seq}] ${digest} | thenMiss (when all true but then zero hits)${infoFlow !== "" ? ` | ${infoFlow}` : ""}`)
        }
      }
    }
    hitLines.push(...groupHits)
    missLines.push(...groupMisses)
    if (groups.length > 1 && (groupHits.length > 0 || groupMisses.length > 0)) {
      sections.push(`## Opponent group ${group.label} (hits ${groupHits.length} / thenMiss ${groupMisses.length})`, ...groupHits, ...(groupMisses.length > 0 ? [`thenMiss records:`, ...groupMisses] : []))
    }
  }
  if (hitLines.length === 0 && missLines.length === 0) {
    return notFound("rule_drilldown", ruleRef, `this rule neither matched nor appeared in thenMiss in any game (ruleRef looks like global:3 / phase:burst:20; two-layer mode carries a layer prefix general:global:3 / single:<label>:global:3)`)
  }
  const lines = [
    `rule ${ruleRef} ${layerNote} full drilldown: hits ${hitLines.length}, thenMiss ${missLines.length}`,
    ``,
  ]
  if (sections.length > 0) {
    lines.push(...sections)
  } else {
    lines.push(...hitLines)
    if (missLines.length > 0) lines.push(``, `thenMiss records:`, ...missLines)
  }
  return { key: `rule_drilldown:${ruleRef}`, content: lines.join("\n") }
}

/**
 * fallback 决策点行格式（fallback_detail 全量列表与 fallback_report 代表行共用）。
 * P2-7：行尾接 mutation 折叠归因段（单一渲染函数 formatInfoFlow）。因本函数是两个
 * 文本化器共用的**唯一构造点**，fallback_report 的代表行随之同形获得该段——同一决策点
 * 在两处渲染逐字段同源，无额外接线点；无 infoFlow 键 ⇒ 空串 ⇒ 行逐字节退化。
 */
function formatFallbackLine(
  ctx: ModuleResolverContext,
  groups: RunDirGroup[],
  group: RunDirGroup,
  game: string,
  e: PlanTraceEntry,
  side: 0 | 1,
  evalBySeq: Map<number, EvalPointLite> | null,
): string {
  const digest = e.stateSignature ? compactStateDigest(e.stateSignature, side) : "(no state)"
  const policy = e.fallbackPolicy ? ` (${e.fallbackPolicy})` : ""
  const infoFlow = formatInfoFlow(e.infoFlow, side)
  return `[${gameTagOf(groups, group, game)} seq${e.seq}] ${digest} | fallback${policy} ${formatChosen(e.chosen)}${evalMarker(evalBySeq?.get(e.seq) ?? undefined)}${infoFlow !== "" ? ` | ${infoFlow}` : ""}`
}

async function serveFallbackDetail(ctx: ModuleResolverContext): Promise<ServedModule> {
  const groups = dirGroupsOf(ctx)
  const lines: string[] = []
  const sections: string[] = []
  // P1-4：selectCard 引擎代选点计数（不逐条进清单，见循环内注释）
  let engineDelegated = 0
  for (const group of groups) {
    const groupLines: string[] = []
    for (const g of await gameDirs(group.dir)) {
      const { trace, evalBySeq } = await readGameFiles(ctx, group.dir, g)
      if (!trace) continue
      // 逐局视角 = 该局执舵侧（trace.side）；证据包内各局执舵侧可不同
      const side = renderSideOf(ctx, trace)
      for (const e of trace.entries) {
        if (!e.fallbackUsed) continue
        // P1-4 可见面：switchHands（起手换牌，fallbackPolicy keep_all = 换牌规则未参与）
        // 逐条进清单；selectCard 代选点**不逐条进清单**（每局多次，会挤掉真正的规则缺口
        // 行并触发模块截断）——改为按局计数、汇总为一行引擎代选说明（见下方 engineDelegated）。
        if (isEngineDelegatedPick(e)) { engineDelegated++; continue }
        if (e.method !== "action" && e.method !== "switchHands") continue
        groupLines.push(formatFallbackLine(ctx, groups, group, g, e, side, evalBySeq))
      }
    }
    lines.push(...groupLines)
    if (groups.length > 1) sections.push(`## Opponent group ${group.label} (${groupLines.length} entries)`, ...groupLines)
  }
  // P1-4：引擎代选说明（一行，不逐条）——旧产物无 selectCard 时整段不出现（逐字节兼容）
  const delegateNote = engineDelegated > 0
    ? `- ${engineDelegated} × selectCard: ${ENGINE_DELEGATED_NOTE}`
    : ""
  if (lines.length === 0) {
    return {
      key: "fallback_detail",
      content: delegateNote !== ""
        ? `(no rule-coverage fallback decision points in any game; the only fallbackUsed entries are engine-delegated selectCard picks — not rule-coverage gaps)\n${delegateNote}`
        : "(no fallback decision points in any game — full rule coverage)",
    }
  }
  const body = sections.length > 0 ? sections : lines
  return {
    key: "fallback_detail",
    content: [`all fallback decision points (${lines.length} total):`, ...body, ...(delegateNote !== "" ? [delegateNote] : [])].join("\n"),
  }
}

// ── fallback 覆盖率聚合报告（覆盖率护栏）──────────────────────────────
// fallback_detail 是全量平铺、one-shot 证据包只有 top-N，两者都回答不了
// "缺口集中在哪类局面"。本报告把 fallback 决策点按（我方出战角色 × 回合）
// 聚类，类内给手牌/骰面/威胁态分布与代表行，由 LLM 判断是否针对性修正。
// 默认注入反思环路（harness turns>1，oracle / engine-only 双臂同注入）。

/** stateSignature 中本报告需要的字段（解析失败一律缺省，不抛错） */
interface FallbackSigLite {
  myActiveDefId?: number
  hand?: number
  dice?: number
  omni?: number
}

function parseFallbackSig(sigJson: string | undefined, side: number): FallbackSigLite {
  if (!sigJson) return {}
  try {
    const s = JSON.parse(sigJson) as {
      player?: Array<{
        activeCharacterId?: number
        character?: Array<{ id?: number; definitionId?: number }>
        dice?: number[]
        handCard?: unknown[]
      }>
    }
    const me = s.player?.[side]
    const active = me?.character?.find((c) => c.id === me.activeCharacterId)
    return {
      myActiveDefId: active?.definitionId,
      hand: me?.handCard?.length,
      dice: me?.dice?.length,
      omni: me?.dice?.filter((d) => d === 8).length,
    }
  } catch {
    return {}
  }
}

/** 威胁读数分桶：fallback 发生时对手是否已构成斩杀/爆发信号（高威胁下的 fallback 优先补防御规则） */
function threatBucketOf(t: PlanTraceEntry["threat"]): string {
  if (!t) return "no readout"
  if (t.lethal) return "斩杀!"
  if (t.lethalP !== undefined && t.lethalP >= 0.5) return "lethalP≥0.5"
  if (t.burstReady || (t.burstP !== undefined && t.burstP >= 0.5)) return "爆发就绪"
  return "low"
}

interface FallbackCluster {
  key: string
  myActiveDefId?: number
  round: number
  count: number
  perGroup: Map<string, number>
  handMin?: number
  handMax?: number
  diceMin?: number
  diceMax?: number
  omniMax?: number
  threatBuckets: Map<string, number>
  representative: string
}

/** 聚合报告最多展示的聚类数（超出合并为一行省略说明，防 prompt 膨胀） */
const MAX_FALLBACK_REPORT_CLUSTERS = 12

async function serveFallbackReport(ctx: ModuleResolverContext): Promise<ServedModule> {
  const groups = dirGroupsOf(ctx)
  const clusters = new Map<string, FallbackCluster>()
  const perGroupTotal = new Map<string, { action: number; fallback: number }>()
  let totalAction = 0
  // P1-4：分母外的两类读数单列（见下方 header 说明）——selectCard 恒兜底的引擎代选点
  // 与 opening 类 switchHands（keep_all）。二者都不进 (active × round) 聚类。
  let engineDelegated = 0
  let switchHandsFallbacks = 0
  for (const group of groups) {
    for (const g of await gameDirs(group.dir)) {
      const { trace, evalBySeq } = await readGameFiles(ctx, group.dir, g)
      if (!trace) continue
      // 逐局视角 = 该局执舵侧（trace.side）；聚类键的"我方出战角色"随之取正确一侧
      const side = renderSideOf(ctx, trace)
      for (const e of trace.entries) {
        if (isEngineDelegatedPick(e)) { engineDelegated++; continue }
        if (e.method === "switchHands") {
          if (e.fallbackUsed) switchHandsFallbacks++
          continue
        }
        if (e.method !== "action") continue
        totalAction++
        const gt = perGroupTotal.get(group.label) ?? { action: 0, fallback: 0 }
        gt.action++
        perGroupTotal.set(group.label, gt)
        if (!e.fallbackUsed) continue
        gt.fallback++
        const sig = parseFallbackSig(e.stateSignature, side)
        const key = `${sig.myActiveDefId ?? "?"}|r${e.round}`
        const c: FallbackCluster = clusters.get(key) ?? {
          key,
          myActiveDefId: sig.myActiveDefId,
          round: e.round,
          count: 0,
          perGroup: new Map(),
          threatBuckets: new Map(),
          representative: formatFallbackLine(ctx, groups, group, g, e, side, evalBySeq),
        }
        c.count++
        c.perGroup.set(group.label, (c.perGroup.get(group.label) ?? 0) + 1)
        if (sig.hand !== undefined) {
          c.handMin = Math.min(c.handMin ?? sig.hand, sig.hand)
          c.handMax = Math.max(c.handMax ?? sig.hand, sig.hand)
        }
        if (sig.dice !== undefined) {
          c.diceMin = Math.min(c.diceMin ?? sig.dice, sig.dice)
          c.diceMax = Math.max(c.diceMax ?? sig.dice, sig.dice)
        }
        if (sig.omni !== undefined) c.omniMax = Math.max(c.omniMax ?? sig.omni, sig.omni)
        const tb = threatBucketOf(e.threat)
        c.threatBuckets.set(tb, (c.threatBuckets.get(tb) ?? 0) + 1)
        clusters.set(key, c)
      }
    }
  }
  const totalFallback = [...clusters.values()].reduce((s, c) => s + c.count, 0)
  // P1-4：两类"兜底但不属规则覆盖缺口"的读数（分母外单列；旧产物两类均为 0 ⇒ 整段不出现）
  const extras: string[] = []
  if (engineDelegated > 0) extras.push(`- ${engineDelegated} × selectCard: ${ENGINE_DELEGATED_NOTE}`)
  if (switchHandsFallbacks > 0) {
    extras.push(`- ${switchHandsFallbacks} × switchHands (opening mulligan): fallbackPolicy keep_all — no mulligan rule engaged; opening-class decision points, deliberately not clustered above.`)
  }
  if (totalFallback === 0) {
    return {
      key: "fallback_report",
      content: extras.length === 0
        ? "(no fallback decision points in any game — full rule coverage; the coverage guard needs no action)"
        : ["(no rule-coverage fallback decision points in any game — the coverage guard needs no action)", ...extras].join("\n"),
    }
  }
  const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : "0%")
  const sorted = [...clusters.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
  const shown = sorted.slice(0, MAX_FALLBACK_REPORT_CLUSTERS)
  const omitted = sorted.slice(MAX_FALLBACK_REPORT_CLUSTERS)

  const header: string[] = [
    `${totalAction} action decision points in total, ${totalFallback} of them fallback (no rule matched, so the fallback policy ran) (${pct(totalFallback, totalAction)}), clustered into ${sorted.length} classes (our active character × round).`,
  ]
  if (extras.length > 0) header.push(...extras)
  if (groups.length > 1) {
    header.push(`per opponent group: ${groups.map((g) => {
      const t = perGroupTotal.get(g.label) ?? { action: 0, fallback: 0 }
      return `${g.label} ${t.fallback}/${t.action} (${pct(t.fallback, t.action)})`
    }).join("; ")}`)
  }
  header.push(`How to judge: a cluster with a significant share (≥5 occurrences or ≥20%) marks a concentration of rule-coverage gaps — prefer adding rules for that position cluster or loosening the when of an existing rule; scattered one-off clusters (1-2 occurrences) are mostly long tail and can be left alone for now. The threat column reports how often the opponent already had a lethal/burst signal when the fallback fired — fallbacks under high threat should be fixed with defensive rules first. **The dice column is a cost column, not just context**: with the deterministic fallback policies (conservative / declare_end) every fallback fires declareEnd, so "fallback with dice ≥ 2" = that many dice were forfeited with the round (dice do not carry over) — a cluster with a high dice range is a dice-spending hole, and the fix is an explicit tail-of-round rule (loose useSkill / 0-cost card / a discard-constrained elementalTuning), not only more mid-round rules. Request fallback_detail for the raw per-entry list.`)

  const range = (min: number | undefined, max: number | undefined) =>
    min === undefined ? "?" : min === max ? `${min}` : `${min}-${max}`
  // D6 路由建议（Phase 3a）：perGroup 覆盖 ≥2 组 → General（跨组共性）；恰 1 组且该组
  // 路由到 single → Single(<label>)；1 组无 singleLabel → General（仅本组，注意过拟合）
  const d6Suggestion = (c: FallbackCluster): string => {
    const labels = [...c.perGroup.keys()]
    if (labels.length >= 2) return D6_LABEL_GENERAL_CROSS_GROUP
    const only = labels[0]
    const singleLabel = groups.find((g) => g.label === only)?.singleLabel
    if (singleLabel) return d6SingleLabel(singleLabel)
    return D6_LABEL_GENERAL_THIS_GROUP_ONLY
  }
  const body = shown.map((c) => {
    const who = c.myActiveDefId !== undefined
      ? `${DEFAULT_ASSETS_MANAGER.getNameSync(c.myActiveDefId) ?? c.myActiveDefId}(${c.myActiveDefId})`
      : "?"
    const threat = [...c.threatBuckets.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}×${n}`).join(", ")
    const groupPart = groups.length > 1
      ? ` | groups: ${[...c.perGroup.entries()].map(([k, n]) => `${k}×${n}`).join(" / ")}`
      : ""
    return [
      `- [${c.count} hits / ${pct(c.count, totalFallback)}] active ${who} × round ${c.round} | hand ${range(c.handMin, c.handMax)} | dice ${range(c.diceMin, c.diceMax)} (omni ≤${c.omniMax ?? "?"}) | 威胁: ${threat}${groupPart} | D6 routing: ${d6Suggestion(c)}`,
      `  representative: ${c.representative}`,
    ].join("\n")
  })
  if (omitted.length > 0) {
    body.push(`- …${omitted.length} more small clusters (${omitted.reduce((s, c) => s + c.count, 0)} occurrences) omitted by the row cap`)
  }
  return { key: "fallback_report", content: [...header, "", ...body].join("\n") }
}

async function serveGameSummary(ctx: ModuleResolverContext, game: string): Promise<ServedModule> {
  const qualified = parseGroupQualifiedId(ctx, game)
  if ("error" in qualified) return notFound("game_summary", game, qualified.error)
  const { trace, evalBySeq } = await readGameFiles(ctx, qualified.group.dir, qualified.rest)
  if (!trace) return notFound("game_summary", game, "no trace file for that game")
  // 视角 = 该局执舵侧（trace.side），不是请求侧 ctx.side（交替局二者不同）
  const side = renderSideOf(ctx, trace)
  const s = trace.summary
  // P1-4：summary 头部补两个增量读数（旧产物缺键 ⇒ 整段文案与旧版逐字节一致）
  const sc = s.decisionCounts?.selectCard
  const scNote = typeof sc === "number" && sc > 0
    ? `, ${sc} engine-delegated selectCard picks excluded from coverage/fallback (coverage denominator ${s.decisionCounts.total} − ${sc} = ${s.decisionCounts.total - sc})`
    : ""
  // 双口径批（2026-10-26）：并列给首选口径 choiceCoverage（分母再剔无选择空间点）。
  // 旧产物无 choiceCoverage 键 / 值为 null ⇒ 整段不输出（行与旧版逐字节一致）。
  const nds = s.decisionCounts?.noDecisionSpace
  const ndsExcluded = typeof nds === "number" && nds > 0 ? nds : 0
  const choicePoints = s.decisionCounts.total - (typeof sc === "number" ? sc : 0) - ndsExcluded
  const ndsNote = ndsExcluded > 0
    ? `, ${ndsExcluded} no-decision-space chooseActive picks excluded from choiceCoverage (denominator ${choicePoints})`
    : ""
  const choice = s.choiceCoverage
  const choiceNote = typeof choice === "number"
    ? `, choiceCoverage=${(choice * 100).toFixed(1)}% (${s.decisionCounts.ruleMatched}/${choicePoints}${ndsNote})`
    : ""
  const lines = [
    `${game}: result ${s.result}, rounds ${s.rounds}, decision points ${s.decisionCounts.total} (rule matched ${s.decisionCounts.ruleMatched}, fallback ${s.decisionCounts.fallback}${scNote}), coverage=${(s.coverage * 100).toFixed(1)}%${choiceNote}`,
    ``,
    `per decision point (action rows + opening-class switchHands / engine-delegated selectCard rows):`,
  ]
  for (const e of trace.entries) {
    // P1-4：可见面判据单一来源（summarize 全量行；旧过滤只放 action，opening/代选点对 LLM 不可见）
    if (!isDigestVisibleEntry(e)) continue
    const digest = e.stateSignature ? compactStateDigest(e.stateSignature, side) : "(no state)"
    const engineDelegated = isEngineDelegatedPick(e)
    const rule = ruleKeyOf(e) ?? (engineDelegated ? "<engine-pick>" : "<fallback>")
    const note = engineDelegated ? ` | ${ENGINE_DELEGATED_NOTE}` : ""
    // P2-7：决策行行尾接 mutation 折叠归因段（单一渲染函数 = evidence-extract.formatInfoFlow；
    // 无 infoFlow 键 / 段内无白名单事件 ⇒ 空串 ⇒ 行逐字节退化为旧形态）
    const infoFlow = formatInfoFlow(e.infoFlow, side)
    // 2026-10-26：switchHands 行尾接**实际**换出/换入（新产物 = entry.mulligan；旧产物 = 下一条
    // 条目的 switch moves 回落）。无证据 ⇒ 空串 ⇒ 行逐字节退化为旧形态。
    const mulligan = e.method === "switchHands" ? formatMulliganActual(readMulliganEvidence(trace, e.seq)) : ""
    lines.push(`[seq${e.seq}] ${digest} | ${rule} | chose ${formatChosen(e.chosen, e.candidateCount)}${evalMarker(evalBySeq?.get(e.seq) ?? undefined)}${note}${mulligan !== "" ? ` | ${mulligan}` : ""}${infoFlow !== "" ? ` | ${infoFlow}` : ""}`)
  }
  return { key: `game_summary:${game}`, content: lines.join("\n") }
}

/**
 * plan_simulate：对当前工作计划做规则链静态回放（历史决策点命中矩阵），
 * 并与原计划 diff。修订扰动预演——把执行期才知道的 coverage/fallback 统计
 * 前移到修订时刻。语料只读本侧文件（plan-replay.ts 授权边界）。
 * 多对手证据包：语料为各组并集（game 名带组名前缀）。
 */
export async function loadMergedCorpus(ctx: ModuleResolverContext): Promise<ReplayCorpus> {
  const groups = dirGroupsOf(ctx)
  const side = ctx.side ?? 0
  if (groups.length <= 1) {
    return loadReplayCorpus(groups[0]?.dir ?? "", side, { evalSuffix: ctx.evalSuffix, evidence: ctx.evidence })
  }
  const parts = await Promise.all(
    groups.map((g) => loadReplayCorpus(g.dir, side, { evalSuffix: ctx.evalSuffix, evidence: ctx.evidence })),
  )
  return {
    side,
    gameCount: parts.reduce((s, c) => s + c.gameCount, 0),
    points: parts.flatMap((c, i) => c.points.map((p) => ({ ...p, game: `${groups[i].label}/${p.game}` }))),
    hasEval: parts.some((c) => c.hasEval),
  }
}

/** 分层 × 分组矩阵渲染（plan_simulate 的 portfolio 分支；行 = 组，列 = 层化规则键） */
function formatPortfolioMatrix(result: PortfolioReplayResult): string {
  const lines: string[] = [
    `# Static replay of the current portfolio by layer (matrix: rows = opponent groups, columns = layer-prefixed rule keys)`,
  ]
  for (const label of result.groupOrder) {
    const group = result.perGroup[label]
    lines.push(``, `## Opponent group ${label} (routing=${group.routing})`)
    const corpus = group.corpus ?? { side: 0, gameCount: 0, points: [], hasEval: false }
    lines.push(formatMatrixSummary(group.replay, corpus))
    lines.push(`  sample hit keys: ${Object.entries(group.replay.perRule).sort((a, b) => b[1].hits - a[1].hits).slice(0, 20).map(([k, v]) => `${k} ${v.hits}/${v.shadowed}`).join("; ")}`)
  }
  lines.push(``, `# Summary: ${result.groupOrder.length} groups / ${result.totalPoints} decision points / fallback ${result.totalFallback} (${((result.totalFallback / Math.max(1, result.totalPoints)) * 100).toFixed(1)}%)`)
  return lines.join("\n")
}

async function servePlanSimulate(ctx: ModuleResolverContext): Promise<ServedModule> {
  const groups = dirGroupsOf(ctx)
  if (groups.length === 0) return notFound("plan_simulate", "", "a run directory is required (reflect mode)")
  const gameData = ctx.gameData
  if (!gameData) return notFound("plan_simulate", "", "missing GameData (injected by plan:reflect)")

  // portfolio 上下文：分层 × 分组矩阵（每组按路由回放；组 label = run 目录名）
  if (ctx.portfolio) {
    const groupInputs = await Promise.all(groups.map(async (g) => ({
      label: g.label,
      singleLabel: g.singleLabel,
      corpus: await loadReplayCorpus(g.dir, ctx.side ?? 0, { evalSuffix: ctx.evalSuffix, evidence: ctx.evidence }),
    })))
    if (groupInputs.every((g) => g.corpus.points.length === 0)) {
      return { key: "plan_simulate", content: "(no replayable decision points in the run directory — trace files missing or no action records in any game)" }
    }
    const result = replayPortfolio(ctx.portfolio, groupInputs, gameData)
    // 把 corpus 带回渲染（groupOrder 的每行需要 corpus.gameCount/hasEval）
    for (const gi of groupInputs) {
      result.perGroup[gi.label]!.corpus = gi.corpus
    }
    return { key: "plan_simulate", content: formatPortfolioMatrix(result) }
  }

  const current = ctx.currentPlan?.() ?? ctx.basePlan
  if (!current) return notFound("plan_simulate", "", "no current plan (reflect context missing)")
  const corpus = ctx.loadCorpus
    ? await ctx.loadCorpus()
    : await loadMergedCorpus(ctx)
  if (corpus.points.length === 0) {
    return { key: "plan_simulate", content: "(no replayable decision points in the run directory — trace files missing or no action records in any game)" }
  }
  const replay = replayPlan(current, corpus, gameData)
  const lines = [`# Static replay of the current plan (planId=${current.planId})`, formatMatrixSummary(replay, corpus)]
  const base = ctx.basePlan
  if (base && base.planId !== current.planId) {
    const baseReplay = replayPlan(base, corpus, gameData)
    const fb0 = (baseReplay.fallbackRate * 100).toFixed(1)
    const fb1 = (replay.fallbackRate * 100).toFixed(1)
    lines.push(``, `# Diff against the original plan (planId=${base.planId})`, `fallback rate ${fb0}% → ${fb1}%`)
    const allRules = new Set([...Object.keys(baseReplay.perRule), ...Object.keys(replay.perRule)])
    const deltas = [...allRules]
      .map((r) => ({ r, before: baseReplay.perRule[r]?.hits ?? 0, after: replay.perRule[r]?.hits ?? 0 }))
      .filter((d) => d.before !== d.after)
      .sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before))
    lines.push(deltas.length > 0
      ? `hit-surface changes: ${deltas.slice(0, 12).map((d) => `${d.r} ${d.before}→${d.after}`).join("; ")}${deltas.length > 12 ? ` (${deltas.length - 12} more)` : ""}`
      : "every rule's hit surface matches the original plan (the change only affects then mappings or is untouched by the corpus)")
    const transitions: string[] = []
    for (let i = 0; i < baseReplay.pointKeys.length && transitions.length < 6; i++) {
      if (baseReplay.pointKeys[i] !== replay.pointKeys[i]) {
        transitions.push(`${baseReplay.pointKeys[i] ?? "<fallback>"} → ${replay.pointKeys[i] ?? "<fallback>"}`)
      }
    }
    if (transitions.length > 0) lines.push(`hit transition samples: ${transitions.join("; ")}`)
  }
  return { key: "plan_simulate", content: lines.join("\n") }
}

// ── cf_simulate：单步反事实引擎（反事实方案 §4.2）────────────────────

/**
 * `cf_simulate` 的 id 语法（**闭集**，解析失败一律 `notFound` 并给出语法说明）：
 *
 * ```
 * <game>#<seq>                  —— 该决策点「改选第一个合法替代动作」的推演
 * <game>#<seq>@<actionCase>:<definitionId>   —— 指定干预动作（useSkill / playCard / switchActive /
 *                                              elementalTuning / declareEnd；definitionId 为该类的 defId）
 * ```
 *
 * 例：`game-0003#12`、`game-0003#12@useSkill:12345`、`game-0001#7@switchActive:1405`。
 *
 * 语义边界（§4.2 / C1 的 CfOutcome）：
 * - 只做**单步**推演（= 该动作结算完成），不做多步 rollout；
 * - 不接 ISMCTS / NN / oracle 产物（engine-only，与 plan:noop-stats 同量级成本）；
 * - `feasible=false`（no-target / invalid）时如实回「不可行 + 原因」，**不伪造 delta**。
 */
export interface CfSimulateRequest {
  game: string
  seq: number
  action: { actionCase: string; definitionId: number } | null
}

export function parseCfSimulateId(raw: string): { ok: true; request: CfSimulateRequest } | { ok: false; reason: string } {
  const trimmed = raw.trim()
  if (trimmed === "") {
    return { ok: false, reason: "id 为空；语法：<game>#<seq>[@<actionCase>:<definitionId>]" }
  }
  const [pointer, actionPart] = trimmed.split("@", 2)
  const hashAt = (pointer ?? "").lastIndexOf("#")
  if (hashAt <= 0) {
    return { ok: false, reason: "id 缺 <game>#<seq> 形态；语法：<game>#<seq>[@<actionCase>:<definitionId>]" }
  }
  const game = pointer!.slice(0, hashAt)
  const seqRaw = pointer!.slice(hashAt + 1)
  const seq = Number(seqRaw)
  if (!Number.isInteger(seq) || seq < 0) {
    return { ok: false, reason: "seq 需为非负整数，得到：" + seqRaw }
  }
  if (actionPart === undefined) return { ok: true, request: { game, seq, action: null } }
  const colonAt = actionPart.indexOf(":")
  if (colonAt <= 0) {
    return { ok: false, reason: "@ 后需 <actionCase>:<definitionId>，得到：" + actionPart }
  }
  const actionCase = actionPart.slice(0, colonAt)
  const definitionId = Number(actionPart.slice(colonAt + 1))
  if (!Number.isInteger(definitionId)) {
    return { ok: false, reason: "definitionId 需为整数，得到：" + actionPart.slice(colonAt + 1) }
  }
  return { ok: true, request: { game, seq, action: { actionCase, definitionId } } }
}

/** 对齐底座缓存（按 runDir + game；模块请求会重复命中同一局） */
const cfPointCache = new Map<string, Promise<Map<number, { state: unknown; side: 0 | 1 }>>>()

async function cfPointsOf(ctx: ModuleResolverContext, game: string): Promise<Map<number, { state: unknown; side: 0 | 1 }>> {
  const runDir = ctx.runDir ?? (ctx.runDirs?.[0]?.dir ?? "")
  if (runDir === "") throw new Error("cf_simulate 需要 run 目录（reflect 模式注入）")
  const key = runDir + "/" + game
  const cached = cfPointCache.get(key)
  if (cached !== undefined) return cached
  const promise = (async () => {
    const [{ loadAlignedGameInput }, { join }] = await Promise.all([
      import("../../../evaluation/plan-eval/eval-game.js"),
      import("node:path"),
    ])
    const aligned = await loadAlignedGameInput(join(runDir, game))
    const map = new Map<number, { state: unknown; side: 0 | 1 }>()
    for (const pair of aligned.pairs) map.set(pair.entry.seq, { state: pair.state, side: aligned.side })
    return map
  })()
  cfPointCache.set(key, promise)
  return promise
}

/** 该决策点上「第一个合法替代动作」的描述（未指定 @action 时的缺省干预） */
function firstAlternativeOf(
  actions: readonly { type: string }[],
  chosen: { actionCase?: string; skillDefId?: number; cardDefId?: number; targetDefId?: number } | null,
): { actionCase: string; definitionId: number } | null {
  const described = actions.map((action) => action as unknown as {
    type: string
    skill?: { definition?: { id?: number } }
    caller?: unknown
    card?: { definition?: { id?: number } }
    to?: { definition?: { id?: number } }
  })
  const defOf = (action: typeof described[number]): number | null => {
    const id = action.type === "useSkill"
      ? action.skill?.definition?.id
      : action.type === "elementalTuning"
        ? action.card?.definition?.id
        : action.type === "switchActive"
          ? action.to?.definition?.id
          : undefined
    return typeof id === "number" ? id : null
  }
  const chosenCase = chosen?.actionCase
  const chosenDef = chosen?.skillDefId ?? chosen?.cardDefId ?? chosen?.targetDefId
  for (let i = 0; i < described.length; i++) {
    const action = described[i]!
    if (action.type === "declareEnd") continue
    const defId = defOf(action)
    if (defId === null) continue
    const sameAsChosen = action.type === chosenCase && defId === chosenDef
    if (sameAsChosen) continue
    return { actionCase: action.type, definitionId: defId }
  }
  return null
}

async function serveCfSimulate(ctx: ModuleResolverContext, rawId: string): Promise<ServedModule> {
  const parsed = parseCfSimulateId(rawId)
  if (!parsed.ok) return notFound("cf_simulate", rawId, parsed.reason)
  const request = parsed.request
  const points = await cfPointsOf(ctx, request.game)
  const point = points.get(request.seq)
  if (point === undefined) {
    return notFound("cf_simulate", rawId, "该局没有 seq=" + String(request.seq) + " 的 action 决策点（对齐底座里找不到）")
  }
  const [{ SimAdapter }, { getCachedLegalActionsWithMeta }, { simulateCounterfactual }] = await Promise.all([
    import("../../adapters/sim-adapter.js"),
    import("../../adapters/legal-actions-cache.js"),
    import("../cf-simulate.js"),
  ])
  const gameData = ctx.gameData
  if (gameData === undefined) return notFound("cf_simulate", rawId, "missing GameData (injected by plan:reflect)")
  const sim = new SimAdapter(gameData)
  const state = point.state as never
  const { full } = await getCachedLegalActionsWithMeta(state)
  // 未指定 @action 时取「第一个合法替代动作」（chosen 由 trace 侧决定，本模块不知道 ⇒ 传 null）
  const action = request.action ?? firstAlternativeOf(full, null)
  if (action === null) {
    return notFound("cf_simulate", rawId, "该决策点没有可干预的替代动作")
  }
  const outcomes = await simulateCounterfactual(
    { entry: { seq: request.seq }, state, side: point.side },
    { kind: "actionDescription", action: { type: action.actionCase as never, definitionId: action.definitionId }, slate: "full" },
    {
      legalActions: (s) => sim.legalActions(s),
      allActions: async (s) => (await getCachedLegalActionsWithMeta(s)).full,
      step: (s, index, actions) => sim.step(s, index, actions),
    },
  )
  const head = "cf_simulate " + request.game + "#" + String(request.seq)
    + " side=" + String(point.side) + " action=" + action.actionCase + ":" + String(action.definitionId)
  if (!outcomes.feasible) {
    return {
      key: "cf_simulate:" + rawId,
      content: head + "\nfeasible=false reason=" + String(outcomes.reason ?? "?")
        + (outcomes.validity !== undefined ? " validity=" + String(outcomes.validity) : "")
        + "\n(不可行 ⇒ 无 delta；不得读作「无影响」)",
    }
  }
  const deltas = outcomes.deltas!
  const lines = [
    head,
    "feasible=true mutations=" + String(outcomes.mutations.length),
    "deltas: oppHpDelta=" + String(deltas.oppHpDelta) + " selfHpDelta=" + String(deltas.selfHpDelta)
      + " energyDelta=" + (deltas.energyDelta === null ? "n/a" : String(deltas.energyDelta))
      + " boardDelta=" + String(deltas.boardDelta),
    "flags: killsActive=" + String(deltas.killsActive) + " summonsCreated=" + String(deltas.summonsCreated)
      + " auraApplied=" + (deltas.auraApplied === null ? "none" : String(deltas.auraApplied)),
    "(单步口径；oppHpDelta<0 = 对手掉血；不含多步 rollout)",
  ]
  return { key: "cf_simulate:" + rawId, content: lines.join("\n") }
}

// ── 注册表 ───────────────────────────────────────────────────────────

const SHARED_KINDS = ["fewshot_plan", "field_reference", "card_detail", "character_detail", "character_profile", "dice_prior"] as const
const AUTHOR_KINDS = ["general_plan"] as const
const REFLECT_KINDS = ["decision_detail", "rule_drilldown", "fallback_detail", "fallback_report", "game_summary", "plan_simulate", "cf_simulate"] as const

export function availableModuleKinds(mode: "author" | "reflect"): readonly string[] {
  return mode === "author" ? [...SHARED_KINDS, ...AUTHOR_KINDS] : [...SHARED_KINDS, ...REFLECT_KINDS]
}

/** `createModuleResolver` 的可选面（默认全缺省 = 与既有行为逐字节一致） */
export interface ModuleResolverOptions {
  /** 单模块字符上限（缺省 MAX_MODULE_CHARS） */
  maxModuleChars?: number
  /**
   * 拒开的模块 kind（**开放面收窄**，不新增 kind）。命中时按未知 kind 同一路径返回
   * 显式说明（含拒开原因由调用方提供的文案），让模型看到「该通道在本臂关闭」而不是
   * 静默收空。缺省/空数组 = 不拒开任何 kind ⇒ reflect/author 现状不变。
   *
   * 用途：V3 反思臂（`--evolution-v3`）把 `plan_simulate` / `cf_simulate` 这类
   * **执行模拟/外部估值**通道关掉，判据集中在 `cli/v3-evidence-input.ts`。
   */
  denyKinds?: readonly string[]
  /** `denyKinds` 命中时给模型看的一句话（缺省给通用文案）；供调用方写清关闭理由 */
  denyNote?: string
}

/** 创建模块解析器。mode 决定可用模块集合（author 侧无 run 目录数据）。
 *  opts.maxModuleChars：单模块字符上限（缺省 MAX_MODULE_CHARS，reflect/author 现状不变）；
 *  证据导出器（plan:organize-export）传大上限以放宽截断口径——环内 prompt 预算不随之改变。
 *  opts.denyKinds：本臂拒开的 kind（见 {@link ModuleResolverOptions.denyKinds}）。 */
export function createModuleResolver(
  mode: "author" | "reflect",
  ctx: ModuleResolverContext = {},
  opts?: ModuleResolverOptions,
): (requests: ModuleRequest[]) => Promise<ServedModule[]> {
  const maxChars = opts?.maxModuleChars ?? MAX_MODULE_CHARS
  const denyKinds = new Set(opts?.denyKinds ?? [])
  const denyNote = opts?.denyNote
  return async (requests) => {
    const out: ServedModule[] = []
    const allowed = new Set(availableModuleKinds(mode))
    for (const req of requests) {
      try {
        if (denyKinds.has(req.kind)) {
          out.push({
            key: req.kind,
            content: denyNote !== undefined
              ? `(module kind ${req.kind} is closed in this arm: ${denyNote})`
              : `(module kind ${req.kind} is closed in this arm)`,
          })
          continue
        }
        if (!allowed.has(req.kind)) {
          out.push({ key: req.kind, content: `(unknown module kind: ${req.kind}. Available in ${mode} mode: ${[...allowed].join(", ")})` })
          continue
        }
        switch (req.kind) {
          case "fewshot_plan": out.push(serveFewshotPlan(ctx)); break
          case "field_reference": out.push(serveFieldReference(req.id, ctx.evolutionV4)); break
          case "general_plan": out.push(serveGeneralPlan(ctx, req.id)); break
          case "dice_prior": out.push(serveDicePrior()); break
          case "card_detail": {
            const id = Number(req.id)
            if (!Number.isFinite(id)) { out.push(notFound("card_detail", req.id, "id must be a numeric defId")); break }
            out.push(await serveCardDetail(ctx, id))
            break
          }
          case "character_detail": {
            const id = Number(req.id)
            if (!Number.isFinite(id)) { out.push(notFound("character_detail", req.id, "id must be a numeric defId")); break }
            out.push(await serveCharacterDetail(ctx, id))
            break
          }
          case "character_profile": {
            const id = Number(req.id)
            if (!Number.isFinite(id)) { out.push(notFound("character_profile", req.id, "id must be a numeric defId")); break }
            out.push(serveCharacterProfile(id, ctx.assets))
            break
          }
          case "decision_detail": out.push(await serveDecisionDetail(ctx, String(req.id ?? ""))); break
          case "rule_drilldown": out.push(await serveRuleDrilldown(ctx, String(req.id ?? ""))); break
          case "fallback_detail": out.push(await serveFallbackDetail(ctx)); break
          case "fallback_report": out.push(await serveFallbackReport(ctx)); break
          case "game_summary": out.push(await serveGameSummary(ctx, String(req.id ?? ""))); break
          case "plan_simulate": out.push(await servePlanSimulate(ctx)); break
          case "cf_simulate": out.push(await serveCfSimulate(ctx, String(req.id ?? ""))); break
        }
      } catch (e) {
        out.push(notFound(req.kind, req.id, e instanceof Error ? e.message : String(e)))
      }
    }
    // 默认大小闸；完整示例与无损分段文档不走统一截断。
    return out.map((m) => ({ key: m.key, content: UNTRUNCATED_MODULE_KINDS.has(m.key.split(":")[0]!) ? m.content : truncate(m.content, maxChars) }))
  }
}