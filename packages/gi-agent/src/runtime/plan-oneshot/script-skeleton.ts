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
 * script-skeleton — 方案 B P3 ①：**有序脚本候选**的机械推导器 + 段渲染
 * （纯函数、零 LLM、零网络、零 IO；与 `mesh-skeleton.ts` 同一输入面）。
 *
 * 定位：`mesh-skeleton.ts` 推的是**意图级**候选（窗口 + 局部规则 + 边），本模块把它升级为
 * **意图内有序脚本**候选（`script.steps[]`）——同一批卡面事实、同一批角色配对（复用
 * `characterFactsOf` / `reactionPairsOf`，见 `mesh-skeleton.ts` 的导出注记），只多一层
 * "把窗口里的动作排成序"的机械映身。
 *
 * ## 可达性纪律（**探针的直接教训**，`output/option-seq-probe-20260930/REPORT.md` §3）
 *
 * 探针结论：模型**写得出**脚本（强制后 6/6 合法），翻车的是"用得上"。两个反面教材：
 * - **qm/d0 入口自锁**：`entry_when` = `1104 在场 ∧ 能量满 ∧ 手牌有 311303 ∧ cryo+omni ≥ 3`
 *   ⇒ 8 局**零进入**，脚本成死代码；
 * - **ds/d7 checkpoint 空转**：入口只有一条（在场），但 step 0 的 3 条 checkpoint 有 113/120
 *   次不成立 ⇒ 进入 120 次只推进 4 次。
 *
 * 本推导器据此**在生成时就遵守**四条纪律（并逐条落在 `notes` 里，author 看得到）：
 * 1. **入口只写高命中条件**：`entry_when` 只从意图级骨架的入口里保留**高命中**条件
 *    （`self.active.defId` 在场、`opponent.active.aura`/`hp` 这类窗口），**丢掉稀缺条件**
 *    （`hand.hasCard.*` 之类"手里必须有某张牌"、`dice.*` 骰色闸、`plan.flag.*` 进度闸、
 *    `self.active.energy >= N`(N≥2)/`$…maxEnergy` 能量闸）——被丢掉的条件逐条写进
 *    `candidate.notes`，绝不静默丢弃；
 * 2. **checkpoint 只写"上一步落地"型观测**（`能量到位` / `附着已挂上` / `还没换人成功`），
 *    不堆叠稀缺条件；某一步的 `then` 需要的牌**不**写进 checkpoint（可用性由 `then` 自身
 *    的 `card_def_id` 过滤 + `on_step_miss: "fallback-to-rules"` 表达）；
 * 3. **步数 ≤ 4**（构造时断言；超出即截断并落 note），并推荐 `on_step_miss:
 *    "fallback-to-rules"`（探针实证的主流写法：14 步的 28 个策略槽里 19 个是它）；
 * 4. **`horizon.max ≥ steps.length`** 写进每条候选的 `rationale`（`horizon.max` 是唯一的
 *    动作数硬顶；探针里 6/6 树都自主调大了它）。
 *
 * 另外两处**防自锁**的机械选择（同样是探针教训的推论）：
 * - 充能步的 `on_checkpoint_fail: "skip-step"`：能量已经满了 ⇒ 同拍跳到 payoff 步
 *   （若写成 `fallback-to-rules`，脚本会卡在充能步永远推进不了——这正是"checkpoint 空转"）；
 * - 斩杀线的换人步 `on_checkpoint_fail: "skip-step"` + `on_step_miss: "next-step"`：
 *   已经在该角色场上/没有换人候选 ⇒ 跳到斩杀步，而不是把脚本卡住。
 *
 * ## 宁缺勿造
 * 推不出的卡组 ⇒ `candidates` 为空 + `notes` 说明（与 mesh-skeleton 的"notes 是显式空白"同纪律）；
 * R3 铺场 / R5 求生**不产脚本候选**（无序铺场与反应式求生是"规则"而非"序列"，§3.4 的分工），
 * 逐条落 note 说明为什么不推。
 */

import type { ActionSpecV1, WhenConditionV1 } from "./game-plan-v1.js"
import type { CardFaceTable } from "./card-face-table.js"
import { ELEMENT_NAMES } from "./fields.js"
import type { ScriptStepV2 } from "./game-plan-v2.js"
import { PREFER_REACTION_NAMES, reactionNameToken } from "./validate.js"
import {
  characterFactsOf,
  deriveMeshSkeleton,
  reactionPairsOf,
  type CharacterFacts,
  type MeshSkeletonInput,
  type MeshSkeletonIntent,
  type MeshSkeletonOutput,
} from "./mesh-skeleton.js"

/** 与 `mesh-skeleton.ts` **同一输入面**（牌组构成 + 卡面事实表 + 角色剖面 + 对手声明） */
export type ScriptSkeletonInput = MeshSkeletonInput

/** 脚本步 = 计划 schema 的 `ScriptStepV2`（候选可**逐字**落进 `intent.script.steps`） */
export type ScriptSkeletonStep = ScriptStepV2

/** 一条有序脚本候选（`steps` 逐字可用；是否采纳由 author 决定） */
export interface ScriptSkeletonCandidate {
  /** 机械 id（`script_r1_<charDefId>` / `script_r2_<aura>_<incoming>` / `script_r4_kill`） */
  id: string
  /** 血统：由哪条意图级推导规则序列化而来（R1 充能坡道 / R2 附着→反应 / R4 斩杀线尾段） */
  basedOnRule: "R1" | "R2" | "R4"
  /** **高命中**入口（见文件头纪律 1；被丢掉的稀缺条件在 `notes` 里逐条列出） */
  entry_when: WhenConditionV1[]
  /** 步（数组序 = 执行序；≤4 步） */
  steps: ScriptSkeletonStep[]
  /** 缺省 = `fallback-to-rules`（本批一律省略该键，理由写在 rationale） */
  after_exhausted?: "fallback-to-rules" | "restart"
  /** 机械理由（含 defId 依据 + `horizon.max ≥ steps.length` 配套建议） */
  rationale: string
  /** 本候选的机械说明（被剪掉的条件、退化说明、局部规则接管面） */
  notes: string[]
}

export interface ScriptSkeleton {
  candidates: ScriptSkeletonCandidate[]
  /** 全局机械说明（纪律声明 + 推不出的槽位 + 与意图级骨架的分工） */
  notes: string[]
}

/** 段标题常量（cli 装配与 sidecar 归接线侧；本模块只导出常量与渲染） */
export const SCRIPT_SKELETON_HEADER = "# Script skeleton"

// ── 稀缺失配器（推导器与 fields-lint ⑩(e)/(f) **共用同一判据**）──────────────

/**
 * 稀缺字段（**探针口径**：这些字段"每局只成立少数几次 / 依赖手牌与骰子"）：
 * - `hand.hasCard.<defId>` / `hand.countWithTag.<tag>`：手里必须有某张牌/某类牌；
 * - `dice.*`：骰色/骰数闸（骰子每回合重掷）；
 * - `plan.flag.*` / `plan.turnFlag.*`：序列进度（要等某条写侧规则先置位）；
 * - `self.cardPlayedThisTurn.*` / `self.skillUsedThisTurn.*` / `self.lastActionCase`：回合内动作史；
 * - `opponent.hand.hasCardP.*`：指望对手手里有某张牌；
 * - `self.active.energy` 且阈值为**数字 ≥ 2** 或 `$…maxEnergy` 引用：能量闸（充能到位才成立）。
 *
 * **刻意不算稀缺**：`opponent.active.aura` / `opponent.active.hp` 这类**窗口**条件——它们
 * 每局出现次数有限，但不依赖手牌/骰子，而且正是脚本 payoff 的判据本身（若把它们算成稀缺，
 * "窗口 + 窗口"的正常写法会被误报）。lint ⑩(e) 只数**稀缺**字段的共享，口径与此一致。
 */
export function isScarceScriptField(field: string): boolean {
  if (/^hand\.hasCard\./.test(field)) return true
  if (/^hand\.countWithTag\./.test(field)) return true
  if (/^hand\.\d+\.attached\./.test(field)) return true
  if (/^dice\./.test(field)) return true
  if (/^plan\.(flag|turnFlag)\./.test(field)) return true
  if (/^self\.cardPlayedThisTurn\./.test(field)) return true
  if (/^self\.skillUsedThisTurn\./.test(field)) return true
  if (field === "self.lastActionCase") return true
  if (/^opponent\.hand\.hasCardP\./.test(field)) return true
  return false
}

/** 单条条件是否稀缺（`anyOf` 组：**任一**成员稀缺即算稀缺——析取里带闸也算带闸） */
export function isScarceCondition(cond: WhenConditionV1): boolean {
  if ("anyOf" in cond) return cond.anyOf.some((m) => isScarceCondition(m))
  const field = (cond as { field?: unknown }).field
  if (typeof field !== "string") return false
  if (isScarceScriptField(field)) return true
  // 能量闸：`self.active.energy >= N`（N ≥ 2）或 `>= $self.active.maxEnergy`
  if (field === "self.active.energy") {
    const value = (cond as { value?: unknown }).value
    if (typeof value === "number" && value >= 2) return true
    if (typeof value === "string" && value.startsWith("$")) return true
  }
  return false
}

/** `then` 里"手里必须有某张牌"的稀缺键（card_def_id / 调和弃牌选择器） */
export function scarceThenFieldKeys(then: ActionSpecV1): string[] {
  const out: string[] = []
  if (typeof then.card_def_id === "number") out.push(`hand.hasCard.${then.card_def_id}`)
  const discard = then.discard
  if (discard !== undefined) {
    for (const key of ["allow_def_ids", "forbid_def_ids"] as const) {
      for (const defId of discard[key] ?? []) out.push(`hand.hasCard.${defId}`)
    }
    for (const entry of discard.prefer ?? []) {
      if (typeof entry === "number") out.push(`hand.hasCard.${entry}`)
    }
  }
  return out
}

/** 条件列表 → 稀缺字段键（去重、保序；`anyOf` 成员展平） */
export function scarceFieldKeysOfConditions(when: readonly WhenConditionV1[] | undefined): string[] {
  const out: string[] = []
  const visit = (cond: WhenConditionV1): void => {
    if ("anyOf" in cond) {
      for (const m of cond.anyOf) visit(m)
      return
    }
    if (!isScarceCondition(cond)) return
    const field = (cond as { field?: unknown }).field
    if (typeof field === "string") out.push(field)
  }
  for (const cond of when ?? []) visit(cond)
  return [...new Set(out)]
}

/** 脚本步（全体）的稀缺字段键：每步的 checkpoint + then 侧的卡引用 */
export function scarceFieldKeysOfSteps(steps: readonly ScriptStepV2[]): string[] {
  const out: string[] = []
  for (const step of steps) {
    out.push(...scarceFieldKeysOfConditions(step.checkpoint))
    out.push(...scarceThenFieldKeys(step.then))
  }
  return [...new Set(out)]
}

// ── 推导器（P3 ①）──────────────────────────────────────────────────────

const ENERGY_FULL = { field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" } satisfies WhenConditionV1

/** 纪律声明（进 notes；段渲染也会前置一段等价文本） */
const DISCIPLINE_NOTE =
  "reachability discipline (from output/option-seq-probe-20260930: qm/d0 self-locked at its entry with 4 conjuncts ⇒ 0 entries in 8 games; ds/d7 stacked 3 checkpoints on step 0 ⇒ 113/120 refusals): entry_when keeps only high-hit conditions (character in play / aura or hp window) and drops scarce ones (a specific card in hand, a dice gate, a sequence flag, an energy threshold >= 2) — every dropped condition is listed in that candidate's notes; checkpoints only assert \"the previous step landed\" (energy reached / aura applied / still not active); steps stay <= 4; on_step_miss defaults to \"fallback-to-rules\"; horizon.max >= steps.length is required when you adopt a candidate"

function activeIs(charDefId: number, negate = false): WhenConditionV1 {
  return { field: "self.active.defId", op: negate ? "!=" : "==", value: charDefId } satisfies WhenConditionV1
}

/** 意图级骨架里的某类动作规则（缺省 = 无） */
function thenOfAction(intent: MeshSkeletonIntent | undefined, actionCase: ActionSpecV1["action_case"]): ActionSpecV1 | undefined {
  const rule = intent?.suggestedRules.find((r) => r.then.action_case === actionCase)
  return rule === undefined ? undefined : structuredClone(rule.then)
}

/**
 * 卡面技能类型（`CardFaceDef.skillType`）→ 计划词表（`ActionSpecV1.skill_type`）。
 * 未知类型**不猜**（返回 undefined ⇒ 保留专指形态）。
 */
const SKILL_TYPE_TOKEN: Readonly<Record<string, "normal_attack" | "elemental_skill" | "burst">> = {
  normal: "normal_attack",
  elemental: "elemental_skill",
  burst: "burst",
}

/**
 * **放宽专指度**（P3 后续质量修复）：把 `then.skill_def_id` 换成同类 `then.skill_type`。
 *
 * 动机（`output/option-seq-skeleton-20260930/REPORT.md`）：骨架臂里脚本进得去也常推进，
 * 但 `step_miss` 远高于 `checkpoint_fail`（152 vs 49）——主因是 R1 的 payoff 步把
 * `skill_def_id` 钉死到具体技能变体，"这一刻该变体不可用/费用不够"时整步让位（记 thenMiss），
 * 而实际想表达的是**这类**技能。放宽后同一角色的多个同类变体交给引擎候选匹配 + tie-break
 * （`action-match.ts` 的既有口径），脚本只承诺"这类技能"。
 *
 * 口径：
 * - 类型取自 `table.get(then.skill_def_id)?.skillType`；查不到时用 `fallbackType`（如 R1 的
 *   `"burst"`）；**都拿不到就原样返回**（保留专指，绝不编造类型）；
 * - `then` 的其余键（`damage_min` / `prefer_reaction` / `kills` / `target` …）**原样保留**：
 *   `damage_min` 是 preview 硬过滤，落空进 **preview-filtered 良性桶**（不是死规则信号，
 *   见 action-match.ts 的 thenMiss 三分类），故保留它不违反放宽意图；
 * - 专指版本的损失：**同类型多变体角色**（如纳西妲两个元素战技）无法再指定具体变体——
 *   该损失写进候选 `notes`，作者若要钉死可自行写回 `skill_def_id`。
 */
function relaxThenToSkillType(
  then: ActionSpecV1 | undefined,
  table: CardFaceTable,
  fallbackType?: string,
): ActionSpecV1 | undefined {
  if (then === undefined) return undefined
  if (then.action_case !== "useSkill") return then // 非技能动作（playCard / switchActive）不受本放宽影响
  const defId = then.skill_def_id
  const skillType = (defId !== undefined ? table.get(defId)?.skillType : undefined) ?? fallbackType
  const mapped = skillType !== undefined ? SKILL_TYPE_TOKEN[skillType] : undefined
  if (mapped === undefined) return then
  // 去掉 skill_def_id（用 delete 而不是解构丢弃，避免 lint 的未用变量告警）
  const relaxed: ActionSpecV1 = { ...then }
  delete (relaxed as { skill_def_id?: number }).skill_def_id
  return { ...relaxed, skill_type: mapped }
}

/**
 * 放宽说明（进候选 notes；三种来源文案共用一句）。
 *
 * 顺带确认 `scarceThenFieldKeys` 的口径**不受本放宽影响**：稀缺词表只认
 * `then.card_def_id`（"手里必须有某张牌"）与调和弃牌选择器，`skill_def_id` /
 * `skill_type` 从来不在稀缺词表里（技能可用性由引擎候选列表表达，不是手牌依赖）⇒
 * fields-lint ⑩(e)/(f) 的判据逐字不变。
 */
const RELAXATION_NOTE =
  "the useSkill steps promise a KIND of skill (`skill_type`: elemental_skill / burst) instead of a pinned `skill_def_id`: any same-type variant the engine offers can match, which suppresses step misses when that exact variant is unavailable or unaffordable at the moment (the 2026-09-30 skeleton run measured step_miss 152 vs checkpoint_fail 49 on pinned variants). The cost: for characters with several same-type variants the script can no longer name one — the engine's candidate order + tie-break decides. Pin `skill_def_id` yourself if you need one specific variant."

/**
 * 可用性闸（P3 微迭代）：从**卡面费用**推出"这一刻付得起吗"的**单字段近似**。
 *
 * 动机（`output/option-seq-skeleton-20260930/REPORT.md`）：骨架臂的 `step_miss` 145/210 集中
 * 在 R1 的充能步，机制 = 该决策点**同型合法动作一个都没有**（骰子费用不凑手）⇒ 把"做不了"
 * 从 `then` 零命中前移到 **checkpoint**，用显式策略处理（fallback-to-rules = 稍后重试；
 * 游标冻结，绝不用 skip-step —— 那会让一个被跳过的步在骰子到手后也回不来）。
 *
 * 字段选型（`fields.ts` 白名单 + `prompts/field-reference.md` 的骰子纪律；探针手写例
 * `output/option-seq-probe-20260930/plans/ds.d1.json` 的 payoff 步就用
 * `dice.electro+omni >= 3`）：
 * - 费用元素是**具体元素**（技能恒如此，如 `{element:"cryo",count:3}`）⇒ `dice.<元素>+omni >= N`
 *   ——这是元素费的**标准字段**（`+omni` 已覆盖全 omni 直接支付）；
 * - 费用带 `void`（无色/任意骰，如普通攻击的 `1 元素 + 2 void`）⇒ `dice.total >= 总骰数`
 *   （`dice.total` **只**对无色费成立；同色费写 `dice.total` 是 thenMiss 的头号来源）；
 * - 费用是 `same`（同色任意元素，如武器卡 `{element:"same",count:3}`）⇒ 用**该角色的元素**
 *   近似 `dice.<元素>+omni >= N`（若实际会用别的元素支付，该闸偏紧——偏紧只多一次
 *   fallback-to-rules，不会锁死脚本）；
 * - 费用只有 `energy`（无骰）或推不出支付元素 ⇒ 返回 undefined（不落 checkpoint ⇒ 恒真，
 *   可用性交回 `then` + on_step_miss）。
 *
 * 近似程度逐条写进候选 notes（不含算术表达式，只能单字段比较）。
 */
interface AvailabilityGate {
  when: WhenConditionV1
  /** 进 notes 的近似说明（用了哪个字段、哪一部分**没有**检查） */
  note: string
}

/** 骰子字段只对 7 个元素成立（`dice.<element>+omni`） */
function availabilityGateOf(
  table: CardFaceTable,
  defId: number,
  payerElement?: string,
): AvailabilityGate | undefined {
  const costs = table.get(defId)?.costs ?? []
  let colored = 0
  let coloredElement: string | undefined
  let voidCount = 0
  let same = 0
  let mixedElements = false
  for (const cost of costs) {
    const element = cost.element
    if (element === "energy") continue
    if (element === "void") {
      voidCount += cost.count
      continue
    }
    if (element === "same") {
      same += cost.count
      continue
    }
    colored += cost.count
    if (coloredElement === undefined) coloredElement = element
    else if (coloredElement !== element) mixedElements = true
  }
  const totalDice = colored + voidCount + same
  if (totalDice === 0) return undefined
  const costLabel = JSON.stringify(costs)
  if (voidCount > 0) {
    return {
      when: cond("dice.total", ">=", totalDice),
      note: `availability gate \`dice.total >= ${totalDice}\` derived from the card-face cost ${costLabel} (${voidCount} uncolored die/dice): dice.total is the right field for uncolored costs, but the colored component${colored > 0 ? ` (${colored} ${coloredElement} die/dice)` : ""} is NOT checked — this is a necessary, slightly loose gate (the engine may still refuse the action, in which case the step reports a then miss and hands back)`,
    }
  }
  const payer = (coloredElement !== undefined && (ELEMENT_NAMES as readonly string[]).includes(coloredElement))
    ? coloredElement
    : payerElement
  if (payer === undefined || !(ELEMENT_NAMES as readonly string[]).includes(payer)) {
    return undefined
  }
  const needed = colored + same
  return {
    when: cond(`dice.${payer}+omni`, ">=", needed),
    note: `availability gate \`dice.${payer}+omni >= ${needed}\` derived from the card-face cost ${costLabel}${same > 0 ? ` (${same} same-color die/dice approximated with the ${payer} element — over-strict if you would pay with another element, which costs at most one extra fallback-to-rules, never a lock)` : ""}${mixedElements ? " (the colored cost mixed several elements: the first one is used, the gate may be slightly loose)" : ""}: dice.<element>+omni is the standard field for elemental costs (+omni already covers paying with omni dice)`,
  }
}

/** 从条件列表里取某字段的首条条件（拷贝；缺省 = 无） */
function firstCondOf(when: readonly WhenConditionV1[], field: string): WhenConditionV1 | undefined {
  const hit = when.find((w) => !("anyOf" in w) && (w as { field?: unknown }).field === field)
  return hit === undefined ? undefined : structuredClone(hit)
}

function cond(field: string, op: WhenConditionV1 extends never ? never : string, value: number | string | boolean): WhenConditionV1 {
  return { field, op, value } as unknown as WhenConditionV1
}

/**
 * 机械推导（纯函数）。`input` 与 `deriveMeshSkeleton` 同一形状。
 *
 * 产出纪律：候选**只**来自意图级骨架里已存在的意图（R1 `burst_<char>` / R2
 * `convert_<aura>_<incoming>` / R4 `convert_kill`）⇒ 本模块不发明意图，只把窗口里的动作
 * 排成序；意图级骨架没推出的槽位，这里也不会凭空出现（宁缺勿造）。
 */
export function deriveScriptSkeletons(input: ScriptSkeletonInput): ScriptSkeleton {
  const mesh: MeshSkeletonOutput = deriveMeshSkeleton(input)
  const notes: string[] = [DISCIPLINE_NOTE]
  const candidates: ScriptSkeletonCandidate[] = []
  const byId = new Map(mesh.intents.map((i) => [i.id, i]))
  // 与 mesh-skeleton 同一排序/事实来源（openingPriority 只作排序键）
  const rank = (id: number): number => input.openingPriorities?.get(id) ?? 0
  const ordered = [...input.characterDefIds].sort((a, b) => (rank(b) - rank(a)) || (a - b))
  const facts = new Map<number, CharacterFacts>(ordered.map((id) => [id, characterFactsOf(input.table, id)]))
  const charSet = new Set(ordered)

  notes.push("this section lists ORDERED SCRIPT candidates only; the intent-level windows/rules/edges are in the `# Intent mesh skeleton` section (same deriver inputs, same card-face facts, no network, no LLM)")

  // ── R1：充能坡道 → burst（setup/ramp 步 → payoff 步）──────────────────
  for (const charId of ordered) {
    const burstIntent = byId.get(`burst_${charId}`)
    // payoff 步放宽为 skill_type:"burst"（专指损失见 RELAXATION_NOTE）
    const burstThen = relaxThenToSkillType(thenOfAction(burstIntent, "useSkill"), input.table, "burst")
    if (burstIntent === undefined || burstThen === undefined) continue
    const cf = facts.get(charId)!
    const pruned = pruneEntry(burstIntent.entry_when, [activeIs(charId)])
    // 充能腿：优先该角色自己的元素战技充能窗（setup_<charId>），否则用牌组里的充能费用卡
    // charge 步同样放宽：类型取该角色充能技能的卡面 skillType（elemental 优先、可回落 normal）
    const ownRamp = relaxThenToSkillType(
      thenOfAction(byId.get(`setup_${charId}`), "useSkill"),
      input.table,
      facts.get(charId)?.rampSkill?.skillType,
    )
    const rampCardIntent = mesh.intents.find((i) => {
      if (!i.id.startsWith("setup_")) return false
      const defId = Number(i.id.slice("setup_".length))
      return Number.isFinite(defId) && !charSet.has(defId) && thenOfAction(i, "playCard") !== undefined
    })
    const rampCardThen = thenOfAction(rampCardIntent, "playCard")
    const rampSourceId = ownRamp !== undefined
      ? facts.get(charId)?.rampSkill?.defId
      : rampCardThen?.card_def_id
    const ramp: { then: ActionSpecV1; defId?: number; source: string } | undefined
      = ownRamp !== undefined
        ? {
          then: ownRamp,
          ...(rampSourceId !== undefined ? { defId: rampSourceId } : {}),
          source: `character ${charId}'s own ramp skill (intent setup_${charId})`,
        }
        : rampCardThen !== undefined
          ? {
            then: rampCardThen,
            ...(rampSourceId !== undefined ? { defId: rampSourceId } : {}),
            source: `energy-cost ramp card ${String(rampCardIntent?.id).slice("setup_".length)} (intent ${String(rampCardIntent?.id)})`,
          }
          : undefined
    if (ramp === undefined) {
      notes.push(`R1 ${charId}: no ramp leg is derivable (character ${charId} has no ramp skill in the card-face table and the deck runs no energy-cost card) — a single-step burst script is the degenerate form the authoring discipline says to fold back into \`rules\` (design §6.3), so no script candidate is proposed for this character`)
      continue
    }
    // 可用性闸：充能腿的卡面费用（技能或牌；支付元素优先取费用里的具体元素）
    const chargeGate = ramp.defId !== undefined
      ? availabilityGateOf(input.table, ramp.defId, facts.get(charId)?.elements[0])
      : undefined
    // **payoff 前置**（P3 微迭代，用户终审推荐解法的落地）：两个失败条件各自有正确处置——
    // ① "能量已满" ⇒ payoff 的 checkpoint 通过、本拍就能爆；没满 ⇒ `next-step` **同拍滑到充能步**
    //    （而不是像旧形态那样把"已满"塞进充能步当 skip-step）；
    // ② "费用不够" ⇒ 充能步的**可用性闸**不通过 ⇒ `fallback-to-rules` **冻结游标**、下拍重试
    //    （绝不用 skip-step：那会把充能步永久跳过，能量攒够后也回不来）。
    const steps = capSteps([
      {
        id: "payoff",
        checkpoint: [ENERGY_FULL],
        then: burstThen,
        reason: `energy already at the card-face max — spend it on burst (energy ${cf.energy ?? "?"}); if it is not full yet the same decision point slides to the charge step (on_checkpoint_fail=skip-step — the checkpoint-axis equivalent of next-step; on_step_miss has no business here)`,
        on_step_miss: "fallback-to-rules",
        on_checkpoint_fail: "skip-step",
      },
      {
        id: "charge",
        ...(chargeGate !== undefined ? { checkpoint: [chargeGate.when] } : {}),
        then: ramp.then,
        reason: `reached only when the burst is not ready: charge with ${ramp.source}${chargeGate !== undefined ? `, but only while the cost is actually payable (${formatCondition(chargeGate.when)})` : ""} — cannot pay now ⇒ hand back to the local rules with the cursor frozen (on_checkpoint_fail=fallback-to-rules, retried next decision point)`,
        on_step_miss: "fallback-to-rules",
        ...(chargeGate !== undefined ? { on_checkpoint_fail: "fallback-to-rules" } : {}),
      },
    ], notes, `R1 ${charId}`)
    candidates.push({
      id: `script_r1_${charId}`,
      basedOnRule: "R1",
      entry_when: pruned.kept,
      // **after_exhausted = "restart"**（P3 微迭代的必需件）：payoff 前置后，"充能步被消费"会把
      // 游标推过末步 ⇒ 若用缺省的 fallback-to-rules，脚本就此结束、**爆发永远不会再被求值**。
      // restart 把游标复位 ⇒ 下个决策点从 payoff 重新开始（能量满了就爆，没满就再充）——
      // 这正是"充好了就爆发；没充好就去充；充不了就让位"的循环，且 `horizon.max` 是它的唯一硬顶
      // （validate #20d 对无 horizon.max 的 restart 给非阻断 warning，rationale 已给配套建议）。
      after_exhausted: "restart",
      steps,
      rationale: `R1 (energy ramp -> burst): character ${charId} has burst ${cf.burst?.defId ?? "?"} (card-face energy ${cf.energy ?? "?"}); the charge leg is ${ramp.source}; entry keeps only high-hit conditions (active character) so the intent can be entered many times per game, and the payoff step asserts the ramp landed via self.active.energy >= $self.active.maxEnergy. ADOPTING NOTE: give the intent horizon.max >= ${steps.length} (horizon.max is the only hard action cap; without it the intent cannot force-exit before the payoff) and keep the intent's suggested local rules as the fallback-to-rules target`,
      notes: [
        ...pruned.notes,
        "step order = payoff FIRST, charge second, so the three exits are distinct: (a) energy full ⇒ the payoff fires this decision point; (b) energy not full ⇒ the payoff's checkpoint fails with on_checkpoint_fail=skip-step (the ONLY checkpoint-axis value that continues to the next step in the same decision point) and the script slides to the charge step; (c) the cost gate on the charge step fails ⇒ on_checkpoint_fail=fallback-to-rules hands the decision back to the local rule chain with the CURSOR FROZEN, so the step is retried next decision point — skip-step there would permanently skip charging, and the script could never come back after the dice arrive",
        "after_exhausted=restart is REQUIRED by this ordering: consuming the charge step pushes the cursor past the last step, so without restart the script would end there and the payoff step would never be evaluated again (the burst would be lost). restart resets the cursor and the next decision point starts at the payoff again: energy full ⇒ burst, not full ⇒ charge, unaffordable ⇒ hand back with the cursor frozen at the charge step (while frozen, decision points belong to the local rules — note both the burst and the charge cost the same kind of dice, so 'energy full but unaffordable' is rare and the rules can still take it)",
        "give the intent horizon.max (>= 2) when you adopt this candidate: restart has no cap of its own (validate emits a non-blocking #20d warning for restart without horizon.max)",
        ...(chargeGate !== undefined ? [chargeGate.note] : ["no availability gate could be derived for the charge step (the cost carries no dice, or the paying element is unknown) — the step is entered unconditionally and unaffordability surfaces as a then miss instead"]),
        RELAXATION_NOTE,
      ],
    })
  }

  // ── R2：附着 → 反应兑现（挂元素技能 → 换人 → 反应技能 + prefer_reaction）──
  //
  // 2026-11 修订（审计：反应脚本必须有可证前提 / 正确在场角色 / 可发生的转移）：
  //
  // ① **可证前提**：附着必须真的能被这一步挂上。判据 = 该角色元素战技的卡面字面伤害
  //    里有这个元素，且**保底**伤害 > 0。迪希雅 13092 只有「净焰剑狱已存在」才造成 1 点火伤
  //    ⇒ 平放首 E 既不造成伤害也不挂火，这条链的前提不成立，**不提候选**（不写虚假链）。
  // ② **正确在场角色**：aura 步与 cash 步各自把 `self.active.defId` 钉到**该步的行动者**。
  //    旧形态的 aura 步只有 `skill_type: elemental_skill`，任何在场角色的元素战技都能满足它
  //    ——那不是「用角色 A 挂附着」。
  // ③ **可发生的转移**：aura（角色 A 在场）→ cash（角色 B 在场）之间必须有一步
  //    `switchActive B`，否则这条链在引擎里根本走不通（旧形态靠 rationale 里的一句
  //    「可能得先换人」带过，实际序列里没有换人动作）。
  const pairs = reactionPairsOf(ordered, facts).filter((p) => p.reactionName !== null)
  for (const p of pairs) {
    const cashIntent = byId.get(`convert_${p.aura}_${p.incoming}`)
    // payoff 步放宽为同类 skill_type（reactor 的元素战技；类型查卡面，查不到保留专指）
    const cashThen = relaxThenToSkillType(thenOfAction(cashIntent, "useSkill"), input.table, "elemental")
    if (cashIntent === undefined || cashThen === undefined) continue
    const auraSkill = input.table.skillOfType(p.auraChar, "elemental")
    if (auraSkill === undefined) {
      notes.push(`R2 ${p.aura}->${p.incoming}: character ${p.auraChar} has no elemental skill in the card-face table, so the aura leg cannot be mechanised (the reaction window itself stays available through the intent-level skeleton) — no script candidate is proposed for this pair`)
      continue
    }
    // ① 可证前提：该元素战技必须能**保底**打出这个元素
    const auraSegments = auraSkill.damage.filter((d) => d.endPhase !== true)
    const carriesAuraElement = auraSegments.some((d) => d.type.toLowerCase() === p.aura)
    const auraGuaranteed = auraSegments.length === 0
      ? 0
      : (auraSkill.damageGuaranteed ?? auraSkill.damageMax ?? auraSegments.reduce((s, d) => s + d.value, 0))
    const auraUpper = auraSegments.length === 0
      ? 0
      : (auraSkill.damageMax ?? auraSegments.reduce((s, d) => s + d.value, 0))
    if (!carriesAuraElement || auraGuaranteed <= 0) {
      notes.push(`R2 ${p.aura}->${p.incoming}: character ${p.auraChar}'s elemental skill ${auraSkill.defId} cannot be shown to apply the ${p.aura} aura on a plain cast (${carriesAuraElement ? `its ${p.aura} damage is conditional: guaranteed ${auraGuaranteed}, upper ${auraUpper}` : `it carries no literal ${p.aura} damage at all`}) — the aura leg would be an unprovable premise, so NO script candidate is proposed for this pair. If you know a board state that supplies the ${p.aura} aura, write the cash half yourself; the intent-level window (opponent.active.aura == "${p.aura}") stays available`)
      continue
    }
    // 反应名归一化：mesh 的 REACTION_TABLE 是 PascalCase（`Vaporize`），prefer_reaction 词表是
    // core Reaction 枚举的 snake_case 短名（`vaporize`）——两者经 validate.reactionNameToken 对齐
    const reactionToken = p.reactionName === null ? undefined : reactionNameToken(p.reactionName)
    const prefer = reactionToken !== undefined && PREFER_REACTION_NAMES.has(reactionToken) ? [reactionToken] : undefined
    const pruned = pruneEntry(cashIntent.entry_when, [activeIs(p.auraChar)])
    // 可用性闸（两条腿各一条）：aura 技能的元素费 + reactor 技能的元素费
    const auraGate = availabilityGateOf(input.table, auraSkill.defId, p.aura)
    const cashSkillId = thenOfAction(cashIntent, "useSkill")?.skill_def_id
      ?? input.table.skillOfType(p.incomingChar, "elemental")?.defId
      ?? facts.get(p.incomingChar)?.rampSkill?.defId
    const cashGate = cashSkillId !== undefined
      ? availabilityGateOf(input.table, cashSkillId, p.incoming)
      : undefined
    // 步序 **aura → swap → cash**：③ 的换人步只在两个角色不同时才有意义（本人挂本人兑现
    // 时它就是恒假的空步，故省掉）。
    const needsSwap = p.auraChar !== p.incomingChar
    const steps = capSteps([
      {
        id: "aura",
        // ② 行动者钉死：checkpoint = 费用闸（稀缺）+ 在场（非稀缺）
        checkpoint: [
          activeIs(p.auraChar),
          ...(auraGate !== undefined ? [auraGate.when] : []),
        ],
        // 放宽：只承诺"该角色的元素战技"（aura 的语义要求就是 elemental_skill 这一类）
        then: { action_case: "useSkill", skill_type: "elemental_skill" },
        reason: `apply the ${p.aura} aura with character ${p.auraChar}'s elemental skill ${auraSkill.defId} (guaranteed literal ${p.aura} damage ${auraGuaranteed} on a plain cast, which is what makes the aura provable)${auraGate !== undefined ? `, but only while its cost is payable (${formatCondition(auraGate.when)})` : ""} — not this character's turn ⇒ hold; cannot pay now ⇒ hand back with the cursor frozen (fallback-to-rules, retried next decision point)`,
        on_step_miss: "fallback-to-rules",
        on_checkpoint_fail: "fallback-to-rules",
      },
      ...(needsSwap
        ? [{
          id: "swap",
          checkpoint: [activeIs(p.incomingChar, true)],
          then: { action_case: "switchActive" as const, target: p.incomingChar },
          reason: `the aura is up but the reactor ${p.incomingChar} is not the active character — switch it in (skippable both ways: on_checkpoint_fail=skip-step covers "already active", on_step_miss=next-step covers "no legal switch candidate", e.g. the opponent's freeze)`,
          on_step_miss: "next-step" as const,
          on_checkpoint_fail: "skip-step" as const,
        }]
        : []),
      {
        id: "cash",
        // 窗口（非稀缺）+ 在场（非稀缺）：**两条都在纪律阈值内**（单步 ≤2 条、稀缺 ≤1 条）。
        //
        // 为什么这里不挂可用性闸：在场角色是**正确性**要求（否则 `skill_type: elemental_skill`
        // 会被任何在场角色的元素战技满足 ⇒ 用错角色兑现反应），而费用闸只是把「front 拍付不起」
        // 从 step_miss 前移成 checkpoint_fail —— 两种失败的处置相同（on_*=fallback-to-rules，
        // 游标冻结、下拍重试），故让位给在场钉死。
        checkpoint: [
          cond("opponent.active.aura", "==", p.aura),
          activeIs(p.incomingChar),
        ],
        then: { ...cashThen, ...(prefer !== undefined ? { prefer_reaction: prefer } : {}) },
        reason: `the aura is up and the reactor ${p.incomingChar} is the character on the field — cash ${reactionToken ?? p.reactionName} now${prefer !== undefined ? ` (prefer_reaction [${prefer.join(", ")}] biases the tie-break, it does not filter candidates)` : " (the reaction name is outside the prefer_reaction vocabulary, so no soft preference is emitted)"}${cashGate !== undefined ? `; the cost gate (${formatCondition(cashGate.when)}) is deliberately NOT on this checkpoint so that the actor pin can stay within the 2-condition budget — an unaffordable skill surfaces as a step miss instead, with the same fallback-to-rules handling (cursor frozen, retried next decision point)` : ""}; window or actor not there yet ⇒ fallback-to-rules with the cursor frozen`,
        on_step_miss: "fallback-to-rules",
        on_checkpoint_fail: "fallback-to-rules",
      },
    ], notes, `R2 ${p.aura}->${p.incoming}`)
    candidates.push({
      id: `script_r2_${p.aura}_${p.incoming}`,
      basedOnRule: "R2",
      entry_when: pruned.kept,
      steps,
      rationale: `R2 (aura -> reaction cash): your characters ${p.auraChar} (${p.aura}) and ${p.incomingChar} (${p.incoming}) form the ${p.reactionName} line. Each step pins its own actor (self.active.defId), so the chain never claims an action by a character that is not on the field: ${p.auraChar} applies the ${p.aura} with elemental skill ${auraSkill.defId} (guaranteed ${auraGuaranteed} ${p.aura} damage on a plain cast), ${needsSwap ? `a switchActive brings ${p.incomingChar} in, and ` : ""}then ${p.incomingChar} cashes the reaction. ADOPTING NOTE: give the intent horizon.max >= ${steps.length}`,
      notes: [
        ...pruned.notes,
        "the intent-level entry condition (opponent.active.aura == ...) was moved onto the cash step's checkpoint: that is a \"previous step landed\" assertion, not an entry gate (probe lesson: a payoff condition in the entry self-locks the intent)",
        `the aura leg is only proposed because character ${p.auraChar}'s elemental skill ${auraSkill.defId} carries GUARANTEED ${p.aura} damage on a plain cast (${auraGuaranteed}). Pairs whose aura applier only settles its element damage behind a card-face condition (a chain-level .if(...) guard, or a non-final branch) are dropped with an explicit note instead of being asserted`,
        ...(needsSwap
          ? [`the swap step exists because the aura applier (${p.auraChar}) and the reactor (${p.incomingChar}) are different characters: without it the cash step could never be reached in the engine (a chain that switches nobody is not executable). It carries skip-step (already active) and next-step (no legal switch candidate)`]
          : ["no swap step is needed: the aura applier and the reactor are the same character"]),
        "each step pins its actor via self.active.defId (NOT a scarce field: it does not depend on cards or dice), so a step cannot be satisfied by an unrelated character's skill — the cost gate is the only scarce condition per step",
        "step order stays aura -> swap -> cash (unlike R1): the cost gate is what moved onto the checkpoints here, and the line is complete once the cash step resolves, so no exhaustion loop is needed. A cash-FIRST ordering would only pay off when the aura is already up, and it would require after_exhausted=restart to come back to the cash step after applying the aura — deferred as unnecessary complexity for this line",
        "each step carries its own cost gate (aura step: the aura skill; cash step: the reactor skill, together with the aura window). A failed gate hands the decision back with the CURSOR FROZEN (fallback-to-rules) and the step is retried next decision point",
        ...(auraGate !== undefined ? [auraGate.note] : ["no availability gate could be derived for the aura step (its cost carries no dice, or the paying element is unknown)"]),
        ...(cashGate !== undefined ? [cashGate.note] : []),
        RELAXATION_NOTE,
        "after_exhausted is omitted (default fallback-to-rules)",
        ...(prefer === undefined ? [`the reaction ${String(reactionToken ?? p.reactionName)} is not in the core prefer_reaction vocabulary, so prefer_reaction was NOT emitted (never invent a preference name)`] : []),
      ],
    })
  }

  // ── R4：斩杀线尾段（换人步可跳过 + 斩杀步）────────────────────────────
  const killIntent = byId.get("convert_kill")
  // kill 步放宽为同类 skill_type（`kills:true` + `damage_min` 原样保留）
  const killThen = relaxThenToSkillType(thenOfAction(killIntent, "useSkill"), input.table)
  const rotateThen = thenOfAction(killIntent, "switchActive")
  const killChar = typeof rotateThen?.target === "number" ? rotateThen.target : undefined
  if (killIntent !== undefined && killThen !== undefined && rotateThen !== undefined && killChar !== undefined) {
    const hpWindow = firstCondOf(killIntent.entry_when, "opponent.active.hp")
    // 可用性闸：斩杀技能的卡面费（burst 也含元素骰，见卡面费用扫描）
    const killSkillId = thenOfAction(killIntent, "useSkill")?.skill_def_id
    const killGate = killSkillId !== undefined
      ? availabilityGateOf(input.table, killSkillId, facts.get(killChar)?.elements[0])
      : undefined
    const steps = capSteps([
      {
        id: "rotate",
        checkpoint: [activeIs(killChar, true)],
        then: rotateThen,
        reason: `rotate the kill-line character ${killChar} in (this step is skippable both ways: on_checkpoint_fail=skip-step covers "already active", on_step_miss=next-step covers "no legal switch candidate")`,
        on_step_miss: "next-step",
        on_checkpoint_fail: "skip-step",
      },
      {
        id: "kill",
        // 窗口（非稀缺）+ 可用性（稀缺）：2 条合取、1 条稀缺，仍在纪律阈值内（lint ⑩(f) 从 ≥3 条才报）
        ...((hpWindow !== undefined || killGate !== undefined)
          ? { checkpoint: [...(hpWindow !== undefined ? [hpWindow] : []), ...(killGate !== undefined ? [killGate.when] : [])] }
          : {}),
        then: killThen,
        reason: `the kill window is open (opponent.active.hp <= the largest guaranteed damage of a SINGLE skill of a SINGLE character) and the kill skill is payable — take the line with the highest guaranteed-damage skill${killGate !== undefined ? ` (cost gate ${formatCondition(killGate.when)}; window held but cost not payable ⇒ fallback-to-rules with the cursor frozen, retried next decision point)` : ""}`,
        on_step_miss: "fallback-to-rules",
        on_checkpoint_fail: "fallback-to-rules",
      },
    ], notes, "R4 convert_kill")
    candidates.push({
      id: "script_r4_kill",
      basedOnRule: "R4",
      entry_when: [structuredClone(killIntent.entry_when[0] ?? cond("opponent.active.hp", "<=", 0))],
      steps,
      rationale: `R4 (kill-line tail): the intent-level kill window (${JSON.stringify(killIntent.entry_when)}) stays a single window condition in the entry (one window is allowed; lint ⑩(e) only fires when the entry and the script share >= 2 SCARCE fields); the script pairs the rotation with a burst-class kill skill (skill_type, not a pinned variant — see the relaxation note). ADOPTING NOTE: give the intent horizon.max >= ${steps.length}; if the kill-line character is always active, delete the rotate step (the script becomes single-step — fold it back into \`rules\` per design §6.3)`,
      notes: [
        "entry keeps the single hp window condition (a window is not a scarce condition: it does not depend on cards or dice, and it IS the payoff's own premise)",
        "the rotate step carries BOTH skip-step (checkpoint: already active) and next-step (then: no legal switch candidate) so the pair can never idle on the rotation the ds/d7 way",
        ...(killGate !== undefined ? [killGate.note] : ["no availability gate could be derived for the kill step"]),
        "after_exhausted is omitted (default fallback-to-rules)",
        RELAXATION_NOTE,
      ],
    })
  }

  // ── 不产脚本候选的两条意图级规则（显式说明，别读成遗漏）─────────────
  if (mesh.intents.some((i) => i.id === "setup_board")) {
    notes.push("R3 board setup produced no script candidate: its card plays are unordered (any support slot works, order does not matter) — a script only earns its keep when the steps have an order dependency, so this belongs in the intent's local `rules` (design §3.4)")
  }
  if (mesh.intents.some((i) => i.kind === "survive")) {
    notes.push("R5 survive window produced no script candidate: it is reactive (heal/shield when threatened), not an ordered line — keep it as local rules")
  }
  if (candidates.length === 0) {
    notes.push("no ordered script candidate was derived for this deck: none of the intent-level windows (R1 burst ramp / R2 reaction line / R4 kill line) could be serialised into 2+ steps — write the script yourself if you have an ordered line, or omit the `script` key entirely")
  }
  return { candidates, notes }
}

/** 入口裁剪：只保留高命中条件（优先 `preferred`，否则保留非稀缺条件）；丢掉的条件逐条落 note */
function pruneEntry(
  entry: readonly WhenConditionV1[],
  preferred: readonly WhenConditionV1[],
): { kept: WhenConditionV1[]; notes: string[] } {
  const notes: string[] = []
  const scarce = entry.filter((c) => isScarceCondition(c))
  if (scarce.length > 0) {
    notes.push(`pruned ${scarce.length} scarce entry condition(s) so the intent can be entered many times per game: ${scarce.map((c) => JSON.stringify(c)).join(", ")} — their job is taken over by the step \`then\` (card_def_id filtering + on_step_miss=fallback-to-rules) or by a step checkpoint`)
  }
  const kept = preferred.map((c) => structuredClone(c))
  if (kept.length === 0) {
    const fallback = entry.filter((c) => !isScarceCondition(c)).map((c) => structuredClone(c))
    notes.push(fallback.length > 0
      ? "the entry was rebuilt from the non-scarce conditions of the intent-level window (no high-hit condition was proposed by the deriver)"
      : "every intent-level entry condition was scarce, so the entry is EMPTY (= always true): re-check that the intent cannot latch on at a wrong moment before you adopt it")
    return { kept: fallback, notes }
  }
  return { kept, notes }
}

/** 步数闸（纪律 3）：>4 步截断并落 note（构造期不可能发生，作显式守卫） */
function capSteps(steps: ScriptSkeletonStep[], notes: string[], label: string): ScriptSkeletonStep[] {
  if (steps.length <= 4) return steps
  notes.push(`${label}: ${steps.length} steps exceed the 4-step authoring budget — the tail was dropped (split the line into two intents connected by a next edge)`)
  return steps.slice(0, 4)
}

// ── 段渲染（与 mesh-skeleton-section 同分工：只渲染，不推导）──────────────

function formatCondition(when: WhenConditionV1): string {
  if ("anyOf" in when) return `anyOf(${when.anyOf.map((m) => formatCondition(m)).join(" ∨ ")})`
  const value = typeof when.value === "string" && !when.value.startsWith("$") ? `"${when.value}"` : String(when.value)
  return `${when.field} ${when.op} ${value}`
}

function formatConditionList(when: readonly WhenConditionV1[]): string {
  return when.length === 0 ? "(always true)" : when.map((c) => formatCondition(c)).join(" ∧ ")
}

function formatThen(then: ActionSpecV1): string {
  const parts = [`action_case=${then.action_case}`]
  if (then.skill_type !== undefined) parts.push(`skill_type=${then.skill_type}`)
  if (then.skill_def_id !== undefined) parts.push(`skill_def_id=${then.skill_def_id}`)
  if (then.card_def_id !== undefined) parts.push(`card_def_id=${then.card_def_id}`)
  if (then.target !== undefined) parts.push(`target=${typeof then.target === "string" ? `"${then.target}"` : then.target}`)
  if (then.prefer_reaction !== undefined) parts.push(`prefer_reaction=[${then.prefer_reaction.join(", ")}]`)
  if (then.damage_min !== undefined) parts.push(`damage_min=${then.damage_min}`)
  if (then.kills !== undefined) parts.push(`kills=${then.kills}`)
  return `{${parts.join(", ")}}`
}

function stepLine(step: ScriptSkeletonStep, index: number): string[] {
  const policies = [
    `on_step_miss=${step.on_step_miss ?? "abort(default)"}`,
    `on_checkpoint_fail=${step.on_checkpoint_fail ?? "abort(default)"}`,
  ].join(" ")
  return [
    `  · step ${index}${step.id !== undefined ? ` id=${step.id}` : ""} checkpoint [${formatConditionList(step.checkpoint ?? [])}] then ${formatThen(step.then)} ${policies}`,
    `    reason: ${step.reason}`,
  ]
}

/**
 * 纯函数：推导器输出 → `# Script skeleton` 段文本（首轮 user 消息注入；无 IO）。
 * **零候选 ⇒ 空串**（装配层据此完全不落该段，与 mesh 段的 zero-line 处置不同——脚本骨架是
 * 可选建议，没有就不出标题）。
 */
export function formatScriptSkeletonSection(skeleton: ScriptSkeleton): string {
  if (skeleton.candidates.length === 0) return ""
  const body: string[] = []
  body.push("ordered script candidates (mechanical SUGGESTIONS for `intent.script` — adopt, rewrite or delete them; each candidate lists the intent-level rule it was serialised from, and the reachability discipline below is what the 2026-09-30 probe found missing in the first drafts):")
  body.push("reachability discipline: entry_when = high-hit conditions only (character in play / aura or hp window); a specific card in hand, a dice gate, a sequence flag or an energy threshold >= 2 belongs in a step, never in the entry; checkpoints only assert that the previous step landed; keep <= 4 steps; on_step_miss \"fallback-to-rules\" is the recommended default; horizon.max >= steps.length is required when you adopt a candidate (`horizon.max` is the only hard action cap).")
  for (const candidate of skeleton.candidates) {
    body.push("", `- ${candidate.id} basedOn=${candidate.basedOnRule} steps ${candidate.steps.length} entry [${formatConditionList(candidate.entry_when)}] after_exhausted=${candidate.after_exhausted ?? "fallback-to-rules(default, key omitted)"}`)
    candidate.steps.forEach((step, i) => body.push(...stepLine(step, i)))
    body.push(`  — why: ${candidate.rationale}`)
    for (const note of candidate.notes) body.push(`  note: ${note}`)
  }
  if (skeleton.notes.length > 0) {
    body.push("", "notes (what the deriver could NOT derive / the boundaries of these candidates — explicit blanks, do not read them as dead ends):")
    for (const note of skeleton.notes) body.push(`- ${note}`)
  }
  return [SCRIPT_SKELETON_HEADER, "", ...body].join("\n")
}

/** 段内计数（console 日志用；与 mesh-skeleton 的 countMeshSkeleton 同法） */
export function countScriptSkeletons(skeleton: ScriptSkeleton): { candidates: number; steps: number } {
  return {
    candidates: skeleton.candidates.length,
    steps: skeleton.candidates.reduce((s, c) => s + c.steps.length, 0),
  }
}
