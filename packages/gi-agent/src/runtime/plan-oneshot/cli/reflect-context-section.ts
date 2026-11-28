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
 * reflect-context-section — `plan:reflect` 首轮 user 消息的**信息上下文**纯函数：
 *
 * 1. **本侧牌表 + 规则实际引用的卡面/技能段**（P1-6 第一项）：牌表 roster 恒覆盖整副牌
 *    （每行 id/名称/副本数/费用，**不展开散文**），只有计划规则实际引用到的卡/技能/角色
 *    才展开卡面细节——这是「至少覆盖全部被规则引用的卡与技能」与「避免无界 prompt」
 *    的折中；引用集 = `collectOpeningMechanicPlanRefs`（与 opening 机制事实同一取数面）。
 *    缺卡面数据的 defId 明确写「no card-face data … do not infer」，绝不编造。
 * 2. **分母标注**（P1-6 第二项）：每个 trace 派生的读数段都带 `retained x/y traces`
 *    与 full batch 两个分母，段头不得只剩「in total」。保留 trace 数从 run 目录里
 *    实际存在的 `game-<n>/plan_trace*.json` 数出（与 evidence-extract 读取同一文件）。
 *
 * 纯函数 + 一个只读目录计数（`countRetainedTraceGames`）；零网络、零对局。
 * 渲染只在 `--reflect-context on`（缺省）时被 run-plan-reflect 调用；off ⇒ 旧 prompt
 * 逐字节不变（本模块不参与装配）。
 */

import { access, readdir } from "node:fs/promises"
import { join } from "node:path"
import type { DeckContext } from "@gi-tcg/llm-deck-analyzer"
import { collectOpeningMechanicPlanRefs } from "../opening-outcome.js"
import { traceFileNameOf } from "./chain-stats-io.js"
import { formatCost, oneLine } from "./modules.js"

// ── 开关（缺省 on；off = 旧 prompt 逐字节不变）────────────────────────────

export type ReflectContextMode = "on" | "off"

/** 纯函数：`--reflect-context on|off`（缺省 on）；非法值抛错（不静默兜底） */
export function parseReflectContextMode(raw: string | undefined): ReflectContextMode {
  if (raw === undefined || raw === "on") return "on"
  if (raw === "off") return "off"
  throw new Error(`--reflect-context 只接受 on|off（本次 ${JSON.stringify(raw)}）`)
}

// ── 分母标注（retained traces vs full batch）─────────────────────────────

/** 一个证据 run 目录的 trace 保留读数 */
export interface TraceRetentionReading {
  /** 证据组标签（单树 = "single-tree"；多对手 = 目录 basename） */
  label: string
  /** 磁盘上实际存在的 `game-<n>/plan_trace*.json` 数（reflect 的证据面只读这些） */
  retained: number
  /** batch summary 的局数（`summary.games`；保留 trace 可能远少于它） */
  batch: number
}

/** 纯函数：`retained x/y traces` 的短形态（batch 未知 ⇒ y = n/a，不写 0） */
export function traceFractionOf(reading: TraceRetentionReading): string {
  return reading.batch > 0 ? `${reading.retained}/${reading.batch}` : `${reading.retained}/n/a`
}

/** 纯函数：段头/段尾的 trace 分母后缀（如 `retained 2/8 traces`） */
export function traceScopedSuffix(reading: TraceRetentionReading): string {
  return `retained ${traceFractionOf(reading)} traces`
}

/**
 * 纯函数：一段 trace 派生读数的**分母行**（retained 与 full batch 分开写）。
 * 这是 `# Battle stats` 与默认模块段等「统计是 8 局口径、证据只来自 2 局」的纠偏锚点。
 */
export function formatTraceRetentionLine(reading: TraceRetentionReading): string {
  const fraction = traceFractionOf(reading)
  if (reading.batch <= 0) {
    return `Retained traces: ${reading.retained} game trace file(s) present in this evidence run directory; the batch game count is not recorded (n/a). Trace-scoped sections below read only these ${reading.retained}.`
  }
  if (reading.retained >= reading.batch) {
    return `Retained traces: ${fraction} (all batch games have a trace file) — trace-scoped sections below cover the full batch.`
  }
  return `Retained traces: ${fraction} — the batch ran ${reading.batch} game(s) but only ${reading.retained} trace file(s) are present in this evidence run directory (storage keeps a fixed sample). Trace-scoped sections below (decision digest, fallback/threat excerpts, default modules) see only these ${reading.retained}; the authoritative batch statistics are the Sample lines, not these subsets.`
}

/** 纯函数：多组证据的合计分母行（单组 = 该组的行；portfolio/交叉对手用合计 + 逐组） */
export function formatTraceRetentionLines(readings: readonly TraceRetentionReading[]): string {
  if (readings.length === 0) return ""
  if (readings.length === 1) return formatTraceRetentionLine(readings[0]!)
  const retained = readings.reduce((s, r) => s + r.retained, 0)
  const batch = readings.reduce((s, r) => s + r.batch, 0)
  const perGroup = readings.map((r) => `${r.label}=${traceFractionOf(r)}`).join(", ")
  return `Retained traces: ${retained}/${batch} across ${readings.length} evidence group(s) (${perGroup}); each group's trace-scoped sections see only its own retained traces, while the batch statistics above keep the full per-group N.`
}

/**
 * 只读：run 目录里实际存在 trace 文件的 `game-*` 子目录数。
 * 与 `evidence-extract.ts` 的读取面同一文件（`traceFileNameOf(side)`），
 * 用来把「summary 的 8 局」与「reflect 实际能看到的 2 条 trace」分开。
 */
export async function countRetainedTraceGames(runDir: string, side: 0 | 1): Promise<number> {
  const name = traceFileNameOf(side)
  let entries: string[]
  try {
    entries = (await readdir(runDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
      .map((e) => e.name)
  } catch {
    return 0
  }
  let retained = 0
  for (const dir of entries) {
    try {
      await access(join(runDir, dir, name))
      retained++
    } catch {
      // 该局没有本侧 trace（被 storage 剪掉 / 写盘失败）：不计数、不补 0
    }
  }
  return retained
}

// ── 本侧牌表 + 规则引用的卡面/技能段 ─────────────────────────────────────

/** 卡面事实的**结构子集**（`CardFaceTable` 满足；测试可传最小桩） */
export interface DeckFaceLike {
  defId: number
  kind: string
  skillType?: string
  costs?: ReadonlyArray<{ element?: string; count?: number }>
  damage?: ReadonlyArray<{ type?: string; value?: number }>
  heal?: readonly number[]
  tags?: readonly string[]
  creates?: readonly string[]
  health?: number
  energy?: number
}

/** 卡面查找面（`CardFaceTable` 的 `get` / `nameOf` 即可满足） */
export interface DeckFaceLookup {
  get(defId: number): DeckFaceLike | undefined
  nameOf?(defId: number): string | undefined
}

/** 渲染输入：牌表详情来自 DeckContext（`createDeckContext`），卡面来自 CardFaceTable */
export interface DeckContextSectionInput {
  deckCode: string
  gameVersion: string
  deck: Pick<DeckContext, "characterFullInfo" | "cards">
  plan: unknown
  face: DeckFaceLookup
  /** 引用细节的展开上限（缺省 40；超出只给截断行，不静默丢） */
  maxDetailedEntries?: number
}

const DEFAULT_MAX_DETAILED_ENTRIES = 40

/**
 * 纯函数：卡面费用渲染（**未知 ≠ 免费**）。
 *
 * - `costs === undefined` = 卡面数据没有费用事实 ⇒ `unknown`（不得写 0）；
 * - `costs === []` = 明确的无费用 ⇒ `0`；
 * - 单项缺 `count` / `element` ⇒ 对应位置写 `?`（如 `?void` / `3?`），不把缺字段当成 0。
 */
function costTextOf(costs: ReadonlyArray<{ element?: string; count?: number }> | undefined): string {
  if (costs === undefined) return "unknown"
  if (costs.length === 0) return "0"
  return costs.map((c) => `${c.count ?? "?"}${c.element ?? "?"}`).join("+")
}

function damageTextOf(face: DeckFaceLike): string {
  const parts: string[] = []
  for (const d of face.damage ?? []) parts.push(`${d.value ?? "?"} ${d.type ?? "?"}`)
  for (const h of face.heal ?? []) parts.push(`heal ${h}`)
  return parts.join(", ")
}

function skillTypeTextOf(type: string | undefined): string {
  return type ?? "unknown"
}

function deckSkillOf(deck: DeckContextSectionInput["deck"], characterDefId: number, name: string): { type: string; description: string; playCost: ReadonlyArray<{ type: string; count: number }> } | null {
  const ch = deck.characterFullInfo.find((c) => c.id === characterDefId)
  if (ch === undefined) return null
  const skill = ch.skills.find((s) => s.name === name)
  return skill === undefined ? null : { type: skill.type, description: skill.description, playCost: skill.playCost }
}

/**
 * 纯函数：本侧牌表 + 规则引用卡面 → 段文本（**无 IO**）。
 *
 * 结构：
 * - roster（整副牌，紧凑一行一张）——保证每个引用 id 都能在牌表里找到身份；
 * - `Referenced by the plan`——只展开计划实际引用的卡/技能/角色/战斗状态，带详细卡面；
 * - `Unresolved references`——本地卡面表里查不到的 defId 明确降级（不写数值）。
 */
export function formatDeckContextSection(input: DeckContextSectionInput): string {
  const face = input.face
  const lines: string[] = []
  const header = `# Deck and referenced card faces (own side; deckCode ${input.deckCode}; card-face source = @gi-tcg/data source fact table, version ${input.gameVersion}; deterministic local static scan, zero network)`
  lines.push(header, "")
  lines.push("Deck roster (every card in the deck, so every id a rule names can be resolved):")
  lines.push("Characters:")
  for (const ch of input.deck.characterFullInfo) {
    lines.push(`- ${ch.id} ${ch.name} | ${ch.elements.join("/")} | HP ${ch.hp} | max energy ${ch.maxEnergy}`)
  }
  const counts = new Map<number, number>()
  for (const card of input.deck.cards) counts.set(card.id, (counts.get(card.id) ?? 0) + 1)
  lines.push("Cards (with copy counts):")
  const seen = new Set<number>()
  for (const card of input.deck.cards) {
    if (seen.has(card.id)) continue
    seen.add(card.id)
    lines.push(`- ${card.id} ${card.name} ×${counts.get(card.id) ?? 1} | ${card.type}/${card.subtype} | cost ${formatCost(card.playCost)}${card.meaningfulTags.length > 0 ? ` | tags: ${card.meaningfulTags.join("/")}` : ""}`)
  }

  // 引用集 = 计划引用（牌/技能/角色/战斗状态）+ playCard 的数值 target（装备/支援目标）
  const refs = collectOpeningMechanicPlanRefs(input.plan)
  const referenced = new Set<number>(refs.referencedDefIds)
  for (const target of refs.cardTargets) referenced.add(target.targetDefId)
  const ids = [...referenced].sort((a, b) => a - b)
  const maxDetailed = input.maxDetailedEntries ?? DEFAULT_MAX_DETAILED_ENTRIES
  const shown = ids.slice(0, maxDetailed)

  lines.push("", "Referenced by the plan (detailed faces; only these are expanded, keeping the prompt bounded):")
  const deckCardsById = new Map(input.deck.cards.map((card) => [card.id, card]))
  const deckCharsById = new Map(input.deck.characterFullInfo.map((ch) => [ch.id, ch]))
  if (shown.length === 0) {
    lines.push("- (the plan references no card/skill/character defId)")
  }
  for (const defId of shown) {
    const faceDef = face.get(defId)
    const faceName = face.nameOf?.(defId)
    if (faceDef === undefined) {
      // 不在卡面表：可能是 deck 里存在但卡面扫描没覆盖（旧版本 / 生成卡）⇒ 用 deck 身份兜底
      const deckCard = deckCardsById.get(defId)
      if (deckCard !== undefined) {
        lines.push(`- card ${defId} ${deckCard.name} ×${counts.get(defId) ?? 1} | ${deckCard.type}/${deckCard.subtype} | cost ${formatCost(deckCard.playCost)}: ${oneLine(deckCard.description)} (no separate card-face facts in the local source table for this version; do not infer numbers)`)
        continue
      }
      lines.push(`- ${defId}: no card-face data in the local source fact table for version ${input.gameVersion}, and it is not in the own deck — values unknown, do not infer or guess them`)
      continue
    }
    const name = faceName ?? `#${defId}`
    if (faceDef.kind === "character") {
      const ch = deckCharsById.get(defId)
      if (ch !== undefined) {
        lines.push(`- character ${defId} ${ch.name} | ${ch.elements.join("/")} | HP ${ch.hp} | max energy ${ch.maxEnergy} | skills: ${ch.skills.map((s) => `${s.name} (${s.type})`).join("; ")}`)
      } else {
        lines.push(`- character ${defId} ${name} | outside the own deck | HP ${faceDef.health ?? "?"} | max energy ${faceDef.energy ?? "?"}`)
      }
      continue
    }
    if (faceDef.kind === "skill") {
      // 技能归属：按本侧角色技能名与卡面 name 对齐（对齐不上就不写描述，不猜）
      let owner: string | null = null
      let description: string | null = null
      for (const ch of input.deck.characterFullInfo) {
        const skill = deckSkillOf(input.deck, ch.id, name)
        if (skill !== null) {
          owner = `${ch.name} (${ch.id})`
          description = skill.description
          break
        }
      }
      lines.push(`- skill ${defId} ${name}${owner !== null ? ` | owner ${owner}` : ""} | type ${skillTypeTextOf(faceDef.skillType)} | cost ${costTextOf(faceDef.costs)}${damageTextOf(faceDef) !== "" ? ` | damage ${damageTextOf(faceDef)}` : ""}${description !== null ? `: ${oneLine(description)}` : ""}`)
      continue
    }
    if (faceDef.kind === "combatStatus" || faceDef.kind === "status" || faceDef.kind === "attachment" || faceDef.kind === "extension" || faceDef.kind === "summon") {
      lines.push(`- ${faceDef.kind} ${defId} ${name}${faceDef.creates !== undefined && faceDef.creates.length > 0 ? ` | creates ${faceDef.creates.join("/")}` : ""}`)
      continue
    }
    const card = deckCardsById.get(defId)
    const oracle = card !== undefined
      ? `${card.type}/${card.subtype} | cost ${formatCost(card.playCost)} | tags: ${card.meaningfulTags.join("/") || "none"}: ${oneLine(card.description)}${card.playingDescription !== undefined ? ` (when played: ${oneLine(card.playingDescription)})` : ""}`
      : `kind ${faceDef.kind} | cost ${costTextOf(faceDef.costs)}${damageTextOf(faceDef) !== "" ? ` | damage ${damageTextOf(faceDef)}` : ""}${(faceDef.tags ?? []).length > 0 ? ` | tags: ${(faceDef.tags ?? []).join("/")}` : ""}${(faceDef.creates ?? []).length > 0 ? ` | creates ${(faceDef.creates ?? []).join("/")}` : ""}`
    lines.push(`- card ${defId} ${name} | ${oracle}`)
  }
  if (ids.length > shown.length) {
    lines.push(`- … ${ids.length - shown.length} more referenced defId(s) omitted from this detail list (the deck roster above still lists own-deck cards; request request_modules card_detail:<id> / character_detail:<id> if a specific one matters). They are NOT included and must not be invented.`)
  }
  lines.push("", `Reference coverage: ${ids.length} defId(s) referenced by the plan; ${shown.filter((id) => face.get(id) !== undefined).length} resolved against the local card-face table, ${shown.filter((id) => face.get(id) === undefined).length} unresolved (rendered as unknown above).`)
  return lines.join("\n")
}

/** 纯函数：牌表段构建失败（decode/资产不可用）时的降级段（不阻断 reflect，不编造） */
export function formatDeckContextDegradedSection(reason: string): string {
  return `# Deck and referenced card faces\n\nDeck context unavailable (${reason}); the plan's card and skill ids cannot be expanded for this run. Do not invent card values: fall back to the plan text and the card-face checks section, and name ids only as they appear in the evidence.`
}
