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
 * script-compile — 方案 B P3 ②：`comboLines` → `intent.script` 的**机械编译器**
 * （纯函数、零 LLM、零网络、零 IO；规格书 §9 P3 + 附录 B-11）。
 *
 * 动机（规格 §2.3）：`prompts/anchor-system.md` 的 `comboLines[]` 与 `script` **几乎同构**
 * ——有序步骤 + 每步的状态里程碑（`milestone.when`）+ 完成谓词（`completeWhen`）。差别只在
 * `comboLines` 只被**赛后机检**读取，从不驱动局内选择。本编译器把作者**已经写下的**那条线
 * 机械翻译成脚本候选，author 不必手抄一遍（P3 的全部价值就在"不用手写"）。
 *
 * ## 编译规则（**严格按规格的收窄方向**，绝不发明）
 *
 * | comboLines | script | 口径 |
 * |---|---|---|
 * | `steps[].action == "playCard"` + `cardDefId` | `then {action_case:"playCard", card_def_id}` | 数字 `cardDefId` 必须有；否则跳过该步 + note |
 * | `steps[].action == "useSkill"` + `skillDefId`（回落 `cardDefId`） | `then {action_case:"useSkill", skill_def_id}` | anchor schema 明写两个键互为回落（`cardDefId: card id (or skillDefId)`）；数字必须有 |
 * | `steps[i].milestone.when`（`at != "before"`） | `steps[i+1].checkpoint` | 里程碑 = 该步**之后**必须成立的状态 ⇒ 是**下一步**的门槛 |
 * | `steps[i].milestone.when`（`at == "before"`） | `steps[i].checkpoint` | 该步执行**前**必须成立 ⇒ 本步门槛 |
 * | `completeWhen` | **不编译** | 附录 B-11：`completeWhen` 是 AND-list，`success_when` 是 any-hold，换算方案未定 ⇒ 跳过并落 note（不决议、不发明） |
 * | 自由文本 `action` / 解析不出的 defId | 跳过该步 | 落 note（`mesh-skeleton.ts` 的"notes 是显式空白"纪律） |
 *
 * **方向安全性的依据**（§3.6 的两条论证）：milestone 谓词被机检禁止引用 `plan.flag.*` /
 * 回合内动作史，而 `checkpoint` 允许它们 ⇒ **milestone → checkpoint 是收窄**（安全方向）；
 * 反向（checkpoint → milestone）不安全，故本编译器只做这一个方向。
 *
 * ## 自检（"绝不输出非法脚本"）
 *
 * 每个编译产物都过一次**与 author 完全相同**的 `validateGamePlan`（V2 + 脚本校验
 * #13–#21，含牌表存在性）：不合法 ⇒ 整条**丢弃**并把 issue 逐条落 note，绝不把非法脚本
 * 交给 author。
 *
 * ## 机械补全的两个默认（探针纪律，`output/option-seq-probe-20260930`）
 * - 每步 `on_step_miss: "fallback-to-rules"`（探针实证的主流写法：14 步的 28 个策略槽里 19 个）；
 * - 有 checkpoint 的步 `on_checkpoint_fail: "fallback-to-rules"`（"上一步还没落地" ⇒ 下个
 *   决策点再试，而不是把脚本作废——ds/d7 的 checkpoint 空转正来自过严的门槛语义）。
 */

import type { GameData } from "@gi-tcg/core"
import type { ActionSpecV1, WhenConditionV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanScriptV2, ScriptStepV2 } from "./game-plan-v2.js"
import { validateGamePlan } from "./validate.js"

/** 编译器上下文（纯函数：牌表由调用方解码后注入） */
export interface ComboCompileContext {
  /** 己方牌表（与 `validateGamePlan` 的 `ctx.deck` 同形：存在性/词表腿的唯一真值源） */
  deck: { characters: readonly number[]; cards: readonly number[] }
  /** 可选版本数据（validate 的实体/技能存在性腿；缺省跳过那些腿，不猜） */
  data?: GameData
  /** 意图 id 前缀（缺省 `"combo"`；id 会做 charset 清洗 + 唯一化） */
  intentIdPrefix?: string
}

/** 单条编译产物（`script` 可直接落进 `intent.script`） */
export interface CompiledComboScript {
  /** 源 comboLine 的 `name`（缺省 = `combo_<index>`） */
  name: string
  /** 机械建议的意图 id（`^[A-Za-z0-9_-]+$`，禁 `:`；同名加 `_2` 之类后缀） */
  intentId: string
  /** 机械建议入口：仅当 comboLine 声明了 `earliestRound`（正整数）时给出 `round >= N` */
  entry_when?: WhenConditionV1[]
  script: PlanScriptV2
  /** 机械理由（来源行名 + 步数 + 里程碑映射摘要） */
  rationale: string
  /** 本产物的机械说明（跳过的步 / 未编译的键 / 机械补全的默认） */
  notes: string[]
}

export interface ComboCompileResult {
  scripts: CompiledComboScript[]
  /** 全局说明（输入形状问题 / 被丢弃的整条产物 + 其 validate issue） */
  notes: string[]
}

const ID_CHARSET = /[^A-Za-z0-9_-]/g

/** comboLine → 意图 id（charset 清洗；空 ⇒ `combo`） */
function sanitizeIntentId(name: string, prefix: string): string {
  const cleaned = `${prefix}_${name}`.replace(ID_CHARSET, "_").replace(/_+/g, "_")
  return cleaned.length > 0 ? cleaned : prefix
}

/** 正整数字面量（defId / round）；其余（字符串数字、负数、NaN、null）一律判非法 */
function positiveIntOf(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return undefined
  return value
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/** 里程碑条件列表（非数组 / 空数组 ⇒ undefined = 不落 checkpoint） */
function milestoneWhenOf(milestone: unknown): WhenConditionV1[] | undefined {
  if (!isPlainObject(milestone)) return undefined
  const when = milestone.when
  if (!Array.isArray(when) || when.length === 0) return undefined
  return when as WhenConditionV1[]
}

/** 自检用的合成最小 V2 计划（含一条 floor 规则以过 #11 空计划闸） */
function syntheticPlanFor(intentId: string, script: PlanScriptV2): GamePlanV2 {
  return {
    version: "GamePlanV2",
    planId: "compiled0001",
    parentPlanId: null,
    createdAt: "1970-01-01T00:00:00.000Z",
    author: "script-compile",
    context: { deckCode: "compiled-combolines", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 1, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "script-compile self-check floor rule" }],
    fallback: { policy: "conservative" },
    intents: [{ id: intentId, entry_priority: 1, rules: [], script }],
  }
}

/**
 * 纯函数：anchor（含 `comboLines[]`）→ 脚本候选 + 显式空白清单。
 *
 * `anchor` 接受**结构兼容对象**（不 import cli/ 的 anchor 类型：本模块在非 cli 层，
 * 与 `mesh-skeleton.ts` 接受结构视图同一纪律）；非法形状一律落 note，绝不抛。
 */
export function compileComboLines(anchor: unknown, ctx: ComboCompileContext): ComboCompileResult {
  const scripts: CompiledComboScript[] = []
  const notes: string[] = []
  if (!isPlainObject(ctx) || !isPlainObject(ctx.deck) || !Array.isArray(ctx.deck.cards)) {
    return { scripts, notes: ["compileComboLines: the context is missing a deck ({characters, cards}) — nothing was compiled (validateGamePlan needs the deck list for card_def_id/skill_def_id existence)"] }
  }
  if (!isPlainObject(anchor) || !Array.isArray(anchor.comboLines)) {
    return { scripts, notes: ["compileComboLines: the anchor carries no comboLines array — nothing to compile"] }
  }
  const prefix = ctx.intentIdPrefix ?? "combo"
  const usedIds = new Set<string>()
  anchor.comboLines.forEach((rawLine, lineIndex) => {
    if (!isPlainObject(rawLine)) {
      notes.push(`comboLines[${lineIndex}] is not an object — skipped`)
      return
    }
    const name = typeof rawLine.name === "string" && rawLine.name.length > 0 ? rawLine.name : `combo_${lineIndex}`
    const lineNotes: string[] = []
    // 1) 里程碑 → 逐步 checkpoint（唯一方向：milestone → checkpoint）
    const rawSteps = rawLine.steps
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      notes.push(`comboLines[${lineIndex}] (${name}): no steps array — skipped (a script needs at least one step)`)
      return
    }
    const checkpoints = new Map<number, WhenConditionV1[]>()
    const addCheckpoint = (index: number, when: WhenConditionV1[]): void => {
      checkpoints.set(index, [...(checkpoints.get(index) ?? []), ...when])
    }
    let placeholderMilestones = 0
    let droppedTrailing = 0
    let unknownAt = 0
    rawSteps.forEach((rawStep, stepIndex) => {
      if (!isPlainObject(rawStep)) return
      const milestone = rawStep.milestone
      if (milestone === undefined) return
      if (!isPlainObject(milestone)) {
        lineNotes.push(`step ${stepIndex}: milestone is not an object — ignored (the step itself is kept)`)
        return
      }
      const when = milestoneWhenOf(milestone)
      if (when === undefined) {
        // 显式占位 `{"when": [], "at": "after"}` = "本步没有可观测里程碑"（anchor 契约的合法形态）
        placeholderMilestones++
        return
      }
      const at = milestone.at
      if (at !== undefined && at !== "after" && at !== "before") {
        unknownAt++
      }
      if (at === "before") {
        addCheckpoint(stepIndex, when)
        return
      }
      if (stepIndex + 1 >= rawSteps.length) {
        // 末步的 "after" 里程碑没有"下一步"可挂（completeWhen 才是完成谓词，而它按 B-11 不编译）
        droppedTrailing++
        return
      }
      addCheckpoint(stepIndex + 1, when)
    })
    if (placeholderMilestones > 0) {
      lineNotes.push(`${placeholderMilestones} step(s) declared the explicit empty-milestone placeholder (milestone.when = []) — exactly equivalent to no checkpoint, so no checkpoint was emitted for them (a written-but-empty checkpoint would be flagged by the script lint ⑩(b))`)
    }
    if (droppedTrailing > 0) {
      lineNotes.push(`${droppedTrailing} trailing "after" milestone(s) on the last step were NOT compiled: there is no next step to gate, and completeWhen (the completion predicate) is deliberately not compiled (appendix B-11: the AND-list -> any-hold conversion is undecided) — write that assertion as a rule or a future completeWhen field instead`)
    }
    if (unknownAt > 0) {
      lineNotes.push(`${unknownAt} milestone(s) carried an unknown "at" value — treated as the default "after" (the anchor schema allows after|before only)`)
    }
    // completeWhen 刻意不编译（附录 B-11：AND-list -> any-hold 的换算未定）——但必须显式落 note
    if (Array.isArray(rawLine.completeWhen) && rawLine.completeWhen.length > 0) {
      lineNotes.push(`completeWhen is NOT compiled (appendix B-11: the AND-list -> any-hold conversion is undecided, and this batch does not invent one) — keep that assertion in the intent's local rules / success_when, or wait for the P3-b decision${rawLine.completionWindow !== undefined ? ` (so completionWindow ${String(rawLine.completionWindow)} has nothing to act on either)` : ""}`)
    }
    // 2) 逐步翻译
    const steps: ScriptStepV2[] = []
    rawSteps.forEach((rawStep, stepIndex) => {
      if (!isPlainObject(rawStep)) {
        lineNotes.push(`step ${stepIndex}: not an object — skipped`)
        return
      }
      const action = rawStep.action
      const cardDefId = positiveIntOf(rawStep.cardDefId)
      const skillDefId = positiveIntOf(rawStep.skillDefId)
      let then: ActionSpecV1 | undefined
      if (action === "playCard") {
        if (cardDefId === undefined) {
          lineNotes.push(`step ${stepIndex}: action "playCard" needs a numeric cardDefId (got ${JSON.stringify(rawStep.cardDefId)}) — skipped`)
          return
        }
        then = { action_case: "playCard", card_def_id: cardDefId }
      } else if (action === "useSkill") {
        // anchor schema: `skillDefId: skill id (or cardDefId)` —— 两个键互为回落
        const skill = skillDefId ?? cardDefId
        if (skill === undefined) {
          lineNotes.push(`step ${stepIndex}: action "useSkill" needs a numeric skillDefId (or cardDefId; got skillDefId=${JSON.stringify(rawStep.skillDefId)}, cardDefId=${JSON.stringify(rawStep.cardDefId)}) — skipped`)
          return
        }
        then = { action_case: "useSkill", skill_def_id: skill }
      } else {
        lineNotes.push(`step ${stepIndex}: action ${JSON.stringify(action)} is a free-text label (only "playCard" / "useSkill" are mechanically compilable) — skipped; describe that step in the intent's local rules instead`)
        return
      }
      const checkpointSource = checkpoints.get(stepIndex)
      steps.push({
        ...(checkpointSource !== undefined ? { checkpoint: checkpointSource } : {}),
        then,
        reason: `${name} step ${stepIndex}: ${action}${cardDefId !== undefined ? ` card ${cardDefId}` : ""}${skillDefId !== undefined ? ` skill ${skillDefId}` : ""} (compiled mechanically from comboLines; see the line's \`sequence\` for the author's prose)`,
        on_step_miss: "fallback-to-rules",
        ...(checkpointSource !== undefined ? { on_checkpoint_fail: "fallback-to-rules" } : {}),
      })
    })
    if (steps.length === 0) {
      notes.push(`comboLines[${lineIndex}] (${name}): every step was skipped (no mechanically compilable action) — no script emitted. ${lineNotes.join(" | ")}`)
      return
    }
    // 3) 入口：earliestRound → round 闸（机械映射；不发明角色/手牌条件）
    const earliestRound = positiveIntOf(rawLine.earliestRound)
    const entryWhen: WhenConditionV1[] | undefined = earliestRound !== undefined
      ? [{ field: "round", op: ">=", value: earliestRound }]
      : undefined
    // 4) 自检：与 author 完全相同的 validate 口径（V2 脚本校验，含牌表存在性）
    let intentId = sanitizeIntentId(name, prefix)
    let suffix = 2
    while (usedIds.has(intentId)) intentId = `${sanitizeIntentId(name, prefix)}_${suffix++}`
    const script: PlanScriptV2 = { steps }
    const validation = validateGamePlan(
      syntheticPlanFor(intentId, script),
      { deck: { characters: [...ctx.deck.characters], cards: [...ctx.deck.cards] }, ...(ctx.data !== undefined ? { data: ctx.data } : {}) },
    )
    if (!validation.ok) {
      notes.push(`comboLines[${lineIndex}] (${name}): the compiled script FAILED the author-side validation and was dropped (never emit an invalid script) — ${validation.issues.map((i) => `${i.path}: ${i.message}`).join(" | ")}${lineNotes.length > 0 ? ` || ${lineNotes.join(" | ")}` : ""}`)
      return
    }
    usedIds.add(intentId)
    scripts.push({
      name,
      intentId,
      ...(entryWhen !== undefined ? { entry_when: entryWhen } : {}),
      script,
      rationale: `compiled from comboLines["${name}"]: ${steps.length} step(s)${earliestRound !== undefined ? `, earliestRound ${earliestRound} -> entry [round >= ${earliestRound}]` : ""}; milestone.when mapped to checkpoints in the收 narrow direction only (milestone -> checkpoint; appendix B-11 leaves completeWhen uncompiled); every step got on_step_miss=fallback-to-rules (and on_checkpoint_fail=fallback-to-rules when it has a checkpoint) so a step that is not ready yet hands back to the local rule chain instead of freezing the script`,
      notes: [
        "the script passed the same validateGamePlan the author path runs (script checks #13-#21, including deck existence) before being emitted",
        ...(earliestRound !== undefined
          ? ["entry [round >= earliestRound] is a mechanical mapping of the author's earliestRound; it is high-hit (a round gate stays true), but if the line needs a specific active character add a self.active.defId condition yourself"]
          : ["no earliestRound was declared, so no entry condition is proposed — write a high-hit one (design: the 2026-09-30 probe's qm/d0 self-locked on a 4-conjunct entry)"]),
        ...lineNotes,
      ],
    })
  })
  if (scripts.length === 0 && notes.length === 0) {
    notes.push("no comboLine could be compiled into a script (no playCard/useSkill step with a numeric defId) — keep the decision tree as it is")
  }
  return { scripts, notes }
}
