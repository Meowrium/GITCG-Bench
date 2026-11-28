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
 * decision-value-adoption — 提案 D 层的 **draft/final 采纳反馈**。
 *
 * 设计合同 = 协议 §7。两类反馈严格分离：
 *
 * - **阻断类**（可修复 issue）：只来自 `generatedButUnusedDice` / `unconsumedBuff` 的
 *   `not_observed` 实例，且必须同时满足「witness 完整、`exception = none`、`ruleKey` 明确」。
 *   每次提交最多 8 条（候选排序 = 读数类别 → 同 `ruleKey` 实例数降序 → `seq` 升序；
 *   投送 = 块内两轮 `ruleKey` 覆盖，见 `selectBlockingForEmission`）。
 * - **提示类**（advisory）：`unconsumedDefense` 的任何实例、`sequenceOutcome` 的不可判分项、
 *   `routeOpportunity` 的截断/不可判项、以及**全部** `undecidable`。
 *
 * 永不阻断（协议 §7.3）：`unconsumedDefense` 的任何实例、所有 `undecidable`、
 * `play-timing` 类 finding。
 *
 * 作用边界（协议 §7.1）：不自动改写计划、不改执行期选点、不接受「模型口头解释」当豁免。
 * 本模块只产出**文本**，调用方决定挂到哪一步（draft / final 的反馈段）。
 */

import type { DecisionValueInstance } from "../decision-value.js"
import { layerKeyOf } from "../decision-value.js"
import { parseRuleKey } from "../rule-key.js"
import type { RouteComparisonRecord } from "./decision-value-section.js"
import {
  proveConditionExcludesWitness,
  type ConditionExclusionProof,
  type WitnessPointOf,
} from "./decision-value-witness-replay.js"

/** 阻断类上限（协议 §7.1） */
export const ADOPTION_BLOCKING_LIMIT = 8

export interface AdoptionFeedback {
  /** 阻断类（draft/final 不通过时回给模型；每条都带层/priority/ruleKey/seq） */
  blocking: string[]
  /** 提示类（同一反馈段的提示区；永不阻断） */
  advisory: string[]
  /**
   * 已被**当前工作树**机械关闭的历史 finding（t15/t2）。
   *
   * 每条都保留原始实例身份（instanceId）+ ruleKey + 被指控动作 + 关闭原因；原始读数实例本身
   * 仍留在报告里（本数组只记录「为什么不再阻断」）。`condition-excludes-witness` 另带
   * `witnessProof`（决策点、修订后 `when`、逐项三态求值、witness 对齐）。没有 `currentTree`
   * 输入时恒为空数组。
   */
  resolved: ResolvedFinding[]
  /** 计数（报告/日志用；分母口径 = 实例数） */
  counts: {
    blockingCandidates: number
    blockingEmitted: number
    advisory: number
    /** 被排除的 `not_observed`（witness 不完整 / 有例外 / 无 ruleKey）——不得当阻断 */
    excludedNotObserved: number
    /** 被当前树机械关闭的条数（⊆ blockingCandidates） */
    resolved: number
    /** 因映射失败/仍有风险而继续阻断的条数 */
    keptBlocking: number
    /** 候选里出现过的不同 `ruleKey` 数（覆盖分母；不是投送数） */
    distinctRuleKeys: number
    /** 至少投送过一条的代表 `ruleKey` 数（≤ distinctRuleKeys） */
    representedRuleKeys: number
    /**
     * 候选里存在、但一条都没投送到的 `ruleKey`（按原组首现顺序，不是字典序）。
     *
     * 非空即**没有**做到规则级全覆盖：名额只有 8 条，缺口如实记录，
     * 不得把 `blocking` 的 8 条读成"每个规则都看到了反馈"。
     */
    omittedRuleKeys: string[]
  }
}

/** 一条未获投送的 `ruleKey`（结构化记录；`counts.omittedRuleKeys` 只留键名） */
export interface OmittedRuleKey {
  ruleKey: string
  readout: DecisionValueInstance["readout"]
  /** 在全部候选上的原组顺序（1-based；= 该键首次出现的位置排名） */
  groupRank: number
  /** 携带该 `ruleKey` 的候选条数 */
  instanceCount: number
  /** 名额允许时本应投送的代表实例 */
  firstInstanceId: string
  /** `group-capacity` = 同块内前 8 组截断；`readout-priority` = 前一 readout 块占满名额 */
  reason: "group-capacity" | "readout-priority"
}

/** `selectBlockingForEmission` 的结果（纯函数输出，供计数与测试共用） */
export interface BlockingSelection {
  emitted: DecisionValueInstance[]
  distinctRuleKeys: string[]
  representedRuleKeys: string[]
  omittedRuleKeys: OmittedRuleKey[]
  /** 每个 readout 块是否进入过分配（false = 被更高优先 readout 占满名额） */
  blocksProcessed: Record<string, boolean>
}

/** 关闭原因闭集：三种都是「正面机械证据」 */
export type StaleCloseReason = "rule-removed" | "action-not-produced" | "condition-excludes-witness"

/** 一条被关闭的历史 finding（可审计：身份 + 规则 + 动作 + 原因） */
export interface ResolvedFinding {
  instanceId: string
  readout: DecisionValueInstance["readout"]
  ruleKey: string
  layerKey: string
  priority: number
  /** 被指控的动作类别（读数 → 决策类别；序列/路线读数为 null = 不约束） */
  actionCase: string | null
  /** 被指控的卡 defId（witness 里有才有） */
  cardDefId: number | null
  reason: StaleCloseReason
  detail: string
  /**
   * `condition-excludes-witness` 的结构化证明（决策点身份 + 修订后 `when` + 逐项三态求值
   * + witness 对齐）。只有该原因才带此键；另外两种原因的关闭依据就是 `detail` 里的结构事实。
   */
  witnessProof?: ConditionExclusionProof
}

function attributionText(instance: DecisionValueInstance): string {
  const a = instance.attribution
  const layer = a.layer === null ? "unattributed" : layerKeyOf(a)
  return `layer ${layer} | rule ${a.ruleKey ?? "-"} | priority ${a.priority ?? "-"} | seq [${a.seq.join(",")}]`
}

/** witness 完整 = 关键量都落了数字（缺一个就不是「机械可证明」，协议 §7.1） */
function witnessCompleteFor(instance: DecisionValueInstance): boolean {
  const witness = instance.witness
  if (instance.readout === "generatedButUnusedDice") {
    return typeof witness["generated"] === "number"
      && witness["generated"] > 0
      && typeof witness["diceBefore"] === "number"
      && (typeof witness["diceAtRoundEnd"] === "number" || typeof witness["rolledForwardDice"] === "number")
  }
  if (instance.readout === "unconsumedBuff") {
    return typeof witness["damageEventsInWindow"] === "number"
      && witness["damageEventsInWindow"] === 0
      && typeof witness["creates"] === "object"
  }
  return false
}

/** 单条阻断描述的固定形状（含修复要求；不接受口头解释） */
function blockingTextOf(instance: DecisionValueInstance): string {
  const readout = instance.readout
  const detail = readout === "generatedButUnusedDice"
    ? `generated ${String(instance.witness["generated"])} dice, none consumed by round end (before=${String(instance.witness["diceBefore"])}, atRoundEnd=${String(instance.witness["diceAtRoundEnd"] ?? instance.witness["rolledForwardDice"])})`
    : `buff produced no ally damage event inside its machine-derived window (creates=${JSON.stringify(instance.witness["creates"])})`
  return `[decision-value/${readout}] ${instance.instanceId}: ${detail}. `
    + `${attributionText(instance)}. `
    + "This is a mechanically proven wasted play: change the rule's `when` so it stops firing here, or delete the rule. "
    + "Explaining it in prose does not close this finding."
}

/** 读数类别的 block 顺序（`generatedButUnusedDice` 恒先于 `unconsumedBuff`） */
function readoutOrder(readout: string): number {
  return readout === "generatedButUnusedDice" ? 0 : 1
}

/**
 * 阻断投送选择（纯函数；方案 C 的合同主体）。
 *
 * 输入 = 已按 `readout → ruleKey 实例数降序 → seq` 排好的候选（排序不在本函数内做，
 * 保证组内代表与组顺序完全由原排序决定）。分配按 readout 块进行：
 *
 * 1. 块顺序 = 原排序里的类别顺序（`generatedButUnusedDice` 先于 `unconsumedBuff`）；
 *    前一块没分配完，后一块不投送任何一条 ⇒ 任何跨 readout 重排都不会发生。
 * 2. 块内第一轮：按 `ruleKey` 首次出现顺序，为该块每个 `ruleKey` 取原排序里的第一条作代表。
 * 3. 块内第二轮：按该块原实例顺序补满剩余名额，已投送过的实例（按 `instanceId`）跳过。
 * 4. 名额用尽即停；没取到代表的 `ruleKey` 记入 `omittedRuleKeys`（`group-capacity` /
 *    `readout-priority`），**不**声称全覆盖。
 *
 * 只决定"投送哪几条"：不读策略文本、不改候选资格、不改 `blockingTextOf`。
 */
export function selectBlockingForEmission(
  sortedCandidates: readonly DecisionValueInstance[],
  limit: number = ADOPTION_BLOCKING_LIMIT,
): BlockingSelection {
  const emitted: DecisionValueInstance[] = []
  const emittedIds = new Set<string>()
  const blocksProcessed: Record<string, boolean> = {}
  const push = (instance: DecisionValueInstance): boolean => {
    if (emitted.length >= limit) return false
    if (emittedIds.has(instance.instanceId)) return false
    emittedIds.add(instance.instanceId)
    emitted.push(instance)
    return true
  }

  const blocks = new Map<string, DecisionValueInstance[]>()
  for (const instance of sortedCandidates) {
    const list = blocks.get(instance.readout)
    if (list === undefined) blocks.set(instance.readout, [instance])
    else list.push(instance)
  }

  for (const [readout, block] of blocks) {
    if (emitted.length >= limit) {
      blocksProcessed[readout] = false
      continue
    }
    blocksProcessed[readout] = true
    const groups = new Map<string, DecisionValueInstance[]>()
    for (const instance of block) {
      const ruleKey = instance.attribution.ruleKey
      if (ruleKey === null) continue
      const list = groups.get(ruleKey)
      if (list === undefined) groups.set(ruleKey, [instance])
      else list.push(instance)
    }
    for (const group of groups.values()) push(group[0]!)
    for (const instance of block) push(instance)
  }

  const distinctRuleKeys: string[] = []
  const firstReadout = new Map<string, DecisionValueInstance["readout"]>()
  const firstInstanceId = new Map<string, string>()
  const instanceCount = new Map<string, number>()
  for (const instance of sortedCandidates) {
    const ruleKey = instance.attribution.ruleKey
    if (ruleKey === null) continue
    if (!distinctRuleKeys.includes(ruleKey)) {
      distinctRuleKeys.push(ruleKey)
      firstReadout.set(ruleKey, instance.readout)
      firstInstanceId.set(ruleKey, instance.instanceId)
    }
    instanceCount.set(ruleKey, (instanceCount.get(ruleKey) ?? 0) + 1)
  }
  const represented = new Set<string>()
  for (const instance of emitted) {
    const ruleKey = instance.attribution.ruleKey
    if (ruleKey !== null) represented.add(ruleKey)
  }
  const omittedRuleKeys: OmittedRuleKey[] = distinctRuleKeys
    .filter((ruleKey) => !represented.has(ruleKey))
    .map((ruleKey) => {
      const readout = firstReadout.get(ruleKey)!
      return {
        ruleKey,
        readout,
        groupRank: distinctRuleKeys.indexOf(ruleKey) + 1,
        instanceCount: instanceCount.get(ruleKey) ?? 0,
        firstInstanceId: firstInstanceId.get(ruleKey) ?? "?",
        reason: (blocksProcessed[readout] === true ? "group-capacity" : "readout-priority") as OmittedRuleKey["reason"],
      }
    })
  return {
    emitted,
    distinctRuleKeys,
    representedRuleKeys: distinctRuleKeys.filter((ruleKey) => represented.has(ruleKey)),
    omittedRuleKeys,
    blocksProcessed,
  }
}

/**
 * 采纳反馈（纯函数）。输入 = A 层实例 + B 层路线比较；输出 = 阻断/提示两类文本。
 *
 * 排序与上限（协议 §7.1，t2 起）：
 * 1. 候选总排序不变：读数类别（`generatedButUnusedDice` 先于 `unconsumedBuff`）→
 *    同 `ruleKey` 实例数降序 → `seq` 升序；
 * 2. 投送选择 = **块内两轮 ruleKey 覆盖**（`selectBlockingForEmission`）：按 readout 块顺序，
 *    块内先给每个 `ruleKey` 一条代表，再按原顺序补满剩余名额；
 * 3. 总条数 ≤ `ADOPTION_BLOCKING_LIMIT`；没投送到的 `ruleKey` 记进
 *    `counts.omittedRuleKeys`（不声称全覆盖）。
 */
export function adoptionFeedbackOf(input: {
  instances: readonly DecisionValueInstance[]
  routes?: readonly RouteComparisonRecord[]
  /**
   * 当前工作树的规则索引（t15）。给了就按「规则已删/不再产出被指控动作」关闭 stale finding；
   * 不给（含 control 臂与离线 CLI）⇒ 与旧行为逐字等同：resolved 恒空、阻断集合不变。
   */
  currentTree?: CurrentTree
  /**
   * 原始失败决策点取数（t2）：`(instance) => { 状态签名 + trace 归因 } | null`。
   *
   * 只有给**完整** replay 上下文（每条能对齐到自己的决策点）时才可能按
   * `condition-excludes-witness` 关闭；缺省 / 返回 `null` / 对齐失败 / 求值落到 `unknown`
   * ⇒ 该条继续阻断，行为与只给 `currentTree` 时逐字节相同。control 臂不传本键。
   */
  witnessPointOf?: WitnessPointOf
}): AdoptionFeedback {
  const blockingCandidates: DecisionValueInstance[] = []
  const advisory: string[] = []
  const resolved: ResolvedFinding[] = []
  let excludedNotObserved = 0
  let keptBlocking = 0

  const ruleCounts = new Map<string, number>()
  for (const instance of input.instances) {
    const key = instance.attribution.ruleKey
    if (key === null) continue
    if (instance.state !== "not_observed") continue
    ruleCounts.set(key, (ruleCounts.get(key) ?? 0) + 1)
  }

  for (const instance of input.instances) {
    const isBlockingReadout = instance.readout === "generatedButUnusedDice" || instance.readout === "unconsumedBuff"
    if (isBlockingReadout && instance.state === "not_observed") {
      const eligible = instance.attribution.ruleKey !== null
        && instance.exception === "none"
        && witnessCompleteFor(instance)
      if (eligible) {
        if (input.currentTree !== undefined) {
          const resolution = resolveStaleFinding(instance, input.currentTree, input.witnessPointOf)
          if (resolution.kind === "resolved") {
            resolved.push(resolution.finding)
            advisory.push(formatResolvedFinding(resolution.finding))
            continue
          }
        }
        keptBlocking++
        blockingCandidates.push(instance)
      } else {
        excludedNotObserved++
        advisory.push(
          `[advisory/${instance.readout}] ${instance.instanceId}: not_observed but not mechanically provable `
            + `(${instance.attribution.ruleKey === null ? "no ruleKey" : instance.exception !== "none" ? `exception=${instance.exception}` : "witness incomplete"}). `
            + `${attributionText(instance)}.`,
        )
      }
      continue
    }
    // 提示类：防守读数的任何实例 / 序列不可判分项 / 路线截断与不可判 / 全部 undecidable
    if (instance.readout === "unconsumedDefense") {
      advisory.push(
        `[advisory/unconsumedDefense] ${instance.instanceId}: ${instance.state} (${instance.reasonCode}). `
          + `${attributionText(instance)}. Defense motives are never blocking.`,
      )
      continue
    }
    if (instance.state === "undecidable" || instance.state === "missing") {
      advisory.push(
        `[advisory/${instance.readout}] ${instance.instanceId}: ${instance.state} (${instance.reasonCode}). ${attributionText(instance)}.`,
      )
    }
  }

  if (input.routes !== undefined) {
    for (const record of input.routes) {
      const c = record.comparison
      if (c.verdict === "undecidable" || c.verdict === "incomparable") {
        advisory.push(
          `[advisory/routeOpportunity] seq=${c.seq} verdict=${c.verdict} reason=${c.reason ?? "ok"}`
            + ` damageDelta=${c.damageDelta === null ? "n/a" : c.damageDelta}`
            + ` | layer ${layerKeyOf(record.attribution)} | rule ${record.attribution.ruleKey ?? "-"}`
            + ` | priority ${record.attribution.priority ?? "-"} | seq [${record.attribution.seq.join(",")}].`,
        )
      }
    }
  }

  blockingCandidates.sort((a, b) => {
    const order = readoutOrder(a.readout) - readoutOrder(b.readout)
    if (order !== 0) return order
    const aCount = a.attribution.ruleKey === null ? 0 : ruleCounts.get(a.attribution.ruleKey) ?? 0
    const bCount = b.attribution.ruleKey === null ? 0 : ruleCounts.get(b.attribution.ruleKey) ?? 0
    if (aCount !== bCount) return bCount - aCount
    return a.seq - b.seq
  })
  const selection = selectBlockingForEmission(blockingCandidates, ADOPTION_BLOCKING_LIMIT)
  return {
    blocking: selection.emitted.map((instance) => blockingTextOf(instance)),
    advisory,
    resolved,
    counts: {
      blockingCandidates: blockingCandidates.length,
      blockingEmitted: selection.emitted.length,
      advisory: advisory.length,
      excludedNotObserved,
      resolved: resolved.length,
      keptBlocking,
      distinctRuleKeys: selection.distinctRuleKeys.length,
      representedRuleKeys: selection.representedRuleKeys.length,
      omittedRuleKeys: selection.omittedRuleKeys.map((omitted) => omitted.ruleKey),
    },
  }
}

/** 把两类反馈拼成回给模型的一段（draft/final 的 issues/advisory 两区分列） */
export function formatAdoptionFeedback(feedback: AdoptionFeedback): {
  blocking: string[]
  advisory: string[]
} {
  return { blocking: [...feedback.blocking], advisory: [...feedback.advisory] }
}

// ── 当前工作树感知的历史 finding 关闭（t15 / t2）────────────────────────────
//
// 背景（t5 真实实验）：treatment 臂的模型已按反馈删掉 general:global:19 / general:global:25
// 的磐岩盟契规则，但后续 final 仍反复收到**同一批 r0 历史读数**的阻断（4/4 treatment
// turn_cap_draft）。原因是 D 层的阻断只看证据读数，不看当前工作树。
//
// 闭合规则（纯机械、可审计；判定顺序 = 1→2→3→4）：
// 1. 由调用方给出**当前工作树**（portfolio 的 general + 各 single，或单树 plan）；
// 2. 逐条 finding 用 `ruleKey` 在当前树里定位**同层**规则（general/single 不串层；
//    intent 键只在 plan.intents 里找）；
// 3. 找不到规则 ⇒ `rule-removed`；
// 4. 找到但该规则的 `then` 不可能产出**被指控动作**（action_case 或 card_def_id 不等）
//    ⇒ `action-not-produced`；
// 5. 规则仍在、仍声明同一动作，且调用方给了**完整 witness replay 上下文** ⇒ 取该规则
//    **修订后**的 `when`，在**该条 finding 自己的原始失败决策点**上做三态求值；只有全合取
//    明确 `false` 且无任何 `unknown` 才 `condition-excludes-witness`（逐实例，绝不按
//    `ruleKey` 批量）。求值为真 / 不可判 / 缺决策点 / 对齐失败 ⇒ 继续阻断。
// 6. 其余一律**继续阻断**：键解析失败、层归属不明（裸键 vs portfolio）、同键多条命中、
//    缺当前树。**不接受** reason / predictionPostmortem / note 之类的文本作为关闭依据——
//    本模块只读计划结构、读数见证与决策点状态签名。
//
// 关闭只影响「是否阻断」，不删任何历史读数：实例仍留在 instances/denominators 里，
// 报告可见；`resolved` 数组逐条记录身份与原因（`condition-excludes-witness` 另带
// `witnessProof` 结构化证明）。

/** 当前树里一条规则（只取闭合判定需要的字段） */
export interface CurrentTreeRule {
  /** `general` / `single:<label>` / `tree`（单树 plan） */
  layerKey: string
  scope: "global" | "phase"
  priority: number
  phaseId: string | null
  actionCase: string | null
  cardDefId: number | null
  /** 修订后的 `when`（`undefined`/空数组 = 无条件；原样保留 JSON 结构，供三态求值） */
  when: readonly unknown[] | null
}

/** 当前工作树的规则索引（按层分组；不做跨层合并） */
export interface CurrentTree {
  /** true = portfolio（general + singles）；false = 单树 plan */
  layered: boolean
  layers: Record<string, CurrentTreeRule[]>
}

interface PlanRuleLike {
  priority?: number
  when?: readonly unknown[] | null
  then?: { action_case?: string; card_def_id?: number; skill_def_id?: number } | null
}
interface PlanPhaseLike {
  id?: string
  rules?: readonly PlanRuleLike[]
}
interface PlanIntentLike {
  id?: string
  rules?: readonly PlanRuleLike[]
}
/** 计划的最小结构视图（GamePlanV1 / V2 都适配；只读 rules/phases/intents） */
export interface PlanLike {
  rules?: readonly PlanRuleLike[]
  phases?: readonly PlanPhaseLike[]
  intents?: readonly PlanIntentLike[]
}

/** 计划里的单条规则 → 闭合判定视图（三处 rule 来源共用，避免形状漂移） */
function ruleViewOf(
  layerKey: string,
  scope: "global" | "phase",
  phaseId: string | null,
  rule: PlanRuleLike,
): CurrentTreeRule {
  return {
    layerKey,
    scope,
    priority: Number(rule.priority ?? 0),
    phaseId,
    actionCase: rule.then?.action_case ?? null,
    cardDefId: typeof rule.then?.card_def_id === "number" ? rule.then.card_def_id : null,
    when: rule.when ?? null,
  }
}

function collectRuleLayer(layerKey: string, plan: PlanLike | null | undefined): CurrentTreeRule[] | null {
  if (plan === null || plan === undefined) return null
  const out: CurrentTreeRule[] = []
  for (const rule of plan.rules ?? []) out.push(ruleViewOf(layerKey, "global", null, rule))
  for (const phase of plan.phases ?? []) {
    const phaseId = typeof phase.id === "string" ? phase.id : null
    for (const rule of phase.rules ?? []) out.push(ruleViewOf(layerKey, "phase", phaseId, rule))
  }
  return out
}

/**
 * 构建当前树的规则索引。
 *
 * - 单树：传 `plan` ⇒ `layers = { tree: [...] }`、`layered = false`；
 * - portfolio：传 `general` + `singles` ⇒ `layers = { general: [...], "single:<label>": [...] }`。
 *
 * 缺失的层**不建键**（后续定位时按「映射失败 ⇒ 继续阻断」处理，不会把缺层读成「规则已删」）。
 */
export function currentTreeOf(input: {
  plan?: PlanLike | null
  general?: PlanLike | null
  singles?: ReadonlyArray<{ label: string; plan: PlanLike | null }>
}): CurrentTree {
  const addIntents = (layers: Record<string, CurrentTreeRule[]>, layerKey: string, plan: PlanLike | null | undefined): void => {
    void layerKey
    for (const intent of plan?.intents ?? []) {
      const intentId = typeof intent.id === "string" ? intent.id : null
      if (intentId === null) continue
      const key = `intent:${intentId}`
      const out: CurrentTreeRule[] = []
      for (const rule of intent.rules ?? []) out.push(ruleViewOf(key, "global", null, rule))
      layers[key] = out
    }
  }
  if (input.plan !== undefined && input.plan !== null && input.general === undefined && input.singles === undefined) {
    const layers: Record<string, CurrentTreeRule[]> = {}
    const layer = collectRuleLayer("tree", input.plan)
    if (layer !== null) layers["tree"] = layer
    addIntents(layers, "tree", input.plan)
    return { layered: false, layers }
  }
  const layers: Record<string, CurrentTreeRule[]> = {}
  const general = collectRuleLayer("general", input.general)
  if (general !== null) layers["general"] = general
  addIntents(layers, "general", input.general)
  for (const single of input.singles ?? []) {
    const layer = collectRuleLayer(`single:${single.label}`, single.plan)
    if (layer !== null) layers[`single:${single.label}`] = layer
    addIntents(layers, `single:${single.label}`, single.plan)
  }
  return { layered: true, layers }
}

/** 读数 → 被指控的决策类别（序列/路线读数不约束动作类别，返回 null） */
const ACCUSED_ACTION_CASE: Partial<Record<DecisionValueInstance["readout"], string>> = {
  generatedButUnusedDice: "playCard",
  unconsumedBuff: "playCard",
  unconsumedDefense: "playCard",
}

function accusedCardDefIdOf(instance: DecisionValueInstance): number | null {
  const raw = instance.witness["cardDefId"]
  return typeof raw === "number" ? raw : null
}

/** 定位结果：`resolved`（正面机械证据）或 `keep`（继续阻断 + 机械原因） */
export type StaleFindingResolution =
  | { readonly kind: "resolved"; readonly finding: ResolvedFinding }
  | { readonly kind: "keep"; readonly why: string }

/**
 * 单条 finding × 当前树 → 关闭判定（纯函数）。
 *
 * 只用 `ruleKey`（rule-key.ts 解析）+ 当前树结构 + 读数名/见证里的动作与卡 id（以及
 * `witnessPointOf` 给出的**原始失败决策点**结构）；
 * **不读** reason、predictionPostmortem、模型自述或任何文本字段。
 *
 * 判定顺序：`rule-removed` → `action-not-produced` → `condition-excludes-witness` → keep。
 * 第三个只在 `witnessPointOf` 存在、且该条实例能对齐到自己的决策点时可能成立；
 * 缺省（control / 离线 CLI / 无语料）时前两步与旧实现逐字节相同。
 */
export function resolveStaleFinding(
  instance: DecisionValueInstance,
  tree: CurrentTree,
  witnessPointOf?: WitnessPointOf,
): StaleFindingResolution {
  const ruleKey = instance.attribution.ruleKey
  if (ruleKey === null) return { kind: "keep", why: "no ruleKey" }
  const parsed = parseRuleKey(ruleKey)
  if (parsed === null) return { kind: "keep", why: "ruleKey unparsable" }
  let layerKey: string
  if (parsed.layer === undefined) {
    if (tree.layered) return { kind: "keep", why: "bare ruleKey vs layered tree (layer ambiguous)" }
    layerKey = "tree"
  } else if (parsed.layer.kind === "general") {
    layerKey = "general"
  } else if (parsed.layer.kind === "single") {
    layerKey = `single:${parsed.layer.label}`
  } else {
    layerKey = `intent:${parsed.layer.id}`
  }
  const rules = tree.layers[layerKey]
  if (rules === undefined) return { kind: "keep", why: `layer ${layerKey} missing in current tree` }
  const matched = rules.filter((rule) =>
    rule.scope === parsed.scope
    && rule.priority === parsed.priority
    && (parsed.scope !== "phase" || rule.phaseId === (parsed.phaseId ?? null)))
  const actionCase = ACCUSED_ACTION_CASE[instance.readout] ?? null
  const cardDefId = accusedCardDefIdOf(instance)
  const base = {
    instanceId: instance.instanceId,
    readout: instance.readout,
    ruleKey,
    layerKey,
    priority: parsed.priority,
    actionCase,
    cardDefId,
  }
  if (matched.length === 0) {
    return {
      kind: "resolved",
      finding: {
        ...base,
        reason: "rule-removed",
        detail: `no rule with ${parsed.scope}:${parsed.priority}${parsed.scope === "phase" ? ` (phase ${parsed.phaseId ?? "?"})` : ""} in layer ${layerKey}`,
      },
    }
  }
  if (matched.length > 1) return { kind: "keep", why: `ambiguous: ${matched.length} rules at ${parsed.scope}:${parsed.priority}` }
  const rule = matched[0]!
  if (actionCase !== null && rule.actionCase !== null && rule.actionCase !== actionCase) {
    return {
      kind: "resolved",
      finding: {
        ...base,
        reason: "action-not-produced",
        detail: `rule then.action_case=${rule.actionCase} cannot produce accused ${actionCase}`,
      },
    }
  }
  if (cardDefId !== null && rule.cardDefId !== null && rule.cardDefId !== cardDefId) {
    return {
      kind: "resolved",
      finding: {
        ...base,
        reason: "action-not-produced",
        detail: `rule then.card_def_id=${rule.cardDefId} cannot produce accused card ${cardDefId}`,
      },
    }
  }
  if (actionCase !== null && rule.actionCase === null) {
    // then 里没写 action_case：无法断言「仍产出同一动作」，不足以前提成立 ⇒ 不进入条件关闭
    return { kind: "keep", why: "rule has no then.action_case (cannot tell whether it still produces the accused action)" }
  }
  // 规则仍在且仍声明同一动作：唯一可能的正面证据 = 修订后 when 在该条实例的原始决策点上明确为假
  if (witnessPointOf !== undefined) {
    const exclusion = proveConditionExcludesWitness({
      instance,
      ruleKey,
      layerKey,
      when: rule.when,
      point: witnessPointOf(instance),
    })
    if (exclusion.kind === "excludes") {
      return {
        kind: "resolved",
        finding: {
          ...base,
          reason: "condition-excludes-witness",
          detail: exclusion.detail,
          witnessProof: exclusion.proof,
        },
      }
    }
    return { kind: "keep", why: exclusion.why }
  }
  return { kind: "keep", why: "rule still exists and can still produce the accused action" }
}

/** 一条已关闭 finding 的人读形态（日志/报告共用） */
export function formatResolvedFinding(finding: ResolvedFinding): string {
  const action = finding.actionCase === null ? "(sequence-level)" : finding.actionCase
  const card = finding.cardDefId === null ? "-" : String(finding.cardDefId)
  return `[resolved/${finding.reason}] ${finding.instanceId} | rule ${finding.ruleKey} (layer ${finding.layerKey}, priority ${finding.priority})`
    + ` | accused ${action} card ${card} | ${finding.detail}`
}
