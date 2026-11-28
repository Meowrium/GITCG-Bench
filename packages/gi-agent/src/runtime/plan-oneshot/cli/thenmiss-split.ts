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
 * thenMiss 三分的读数换算（2026-09-13 二分 / 同日扩 preview-filtered 第三类；口径见
 * docs/oracle-free-harness-metrics.md §3.2/§3.3/§5.4）。
 *
 * 输入 = trace/batch summary 的三个并列计数：
 *   - `perRuleThenMiss`（总量，口径不变，旧产物也有）；
 *   - `perRuleThenMissAvailability`（availability 子集；**旧产物缺省** → 计 0，
 *     于是 constraint 回落旧口径 = 全部 thenMiss，不做任何推断）；
 *   - `perRuleThenMissPreviewFiltered`（preview-filtered 子集；同上，旧产物缺省 → 0）。
 * L1-FIX1（2026-10-10）另收**第 4 个可选输入** `perRuleThenMissBudget`（budget 归因：
 * "`when` 为真、候选被执行期骰预算硬闸滤除"的次数）——它**只被原样带出**（`budgetTotal` /
 * `budgetByRule`），**不参与**任何减除式（口径与纪律见 trace.ts 的
 * PlanTraceEntry.thenMissBudget：预算饥饿在既有三分里被记成良性的 availability）。
 * 输出 = reflect 统计块与零命中告警所需的读数。
 *
 * 纯函数、零依赖（不读文件、不依赖 gameData）——run-plan-reflect 的统计文本内联在
 * main() 里，抽到这里才能被单测钉住（判据本身在 action-match.ts classifyThenMissKind）。
 *
 * M1（2026-09-21）零命中分桶增 `shadowedZeroHit`（跨组契约，字段名固定）：
 *   `neverMatched` 此前把两类成因混在一起——① `when` 从未为真（真·不可达/改没了）；
 *   ② `when` 为真但每次都被链上更靠前的规则截胡（执行期扫描在首条 then 命中处 return，
 *   见 plan-player-io.ts 的 choosePlanAction ⇒ 这类规则永远不进 perRuleThenMiss，hits
 *   也是 0）。②的文案提示"复活 when"是错的修法（应查优先级/重复）。②的机械判据 =
 *   消费侧（run-plan-reflect.ts）用 `plan-replay.ts` 的 `replayWhenTrueRefs` 离线求值
 *   出"when 曾为真"的规则键集合，经 `zeroHitBucketOptions.whenTrueRefs` 传入。
 *   旧产物 / 无回放语料 / 回放失败 ⇒ 不传该证据 ⇒ ②全部回落 `neverMatched`（缺省语义
 *   与改动前逐字节一致，不推断）。
 */

/** 规则键 → 次数的开放映射（trace summary 的 JSON 形态） */
export type RuleCounts = Record<string, number> | undefined

export interface ThenMissSplit {
  /** 两个关键子集均存在才是 summary；真实空映射也属于 summary */
  source: "summary" | "missing"
  /** thenMiss 总量（Σ perRuleThenMiss） */
  total: number
  /** availability 子集总量（Σ perRuleThenMissAvailability） */
  availabilityTotal: number
  /** preview-filtered 子集总量（Σ perRuleThenMissPreviewFiltered） */
  previewFilteredTotal: number
  /**
   * constraint 总量 = **max(0, total − availabilityTotal − previewFilteredTotal)**
   * （D-10：下界钳 0，与逐键 constraintByRule 口径一致；异常产物下两子集之和可
   * 超过总量，未钳制会产出负的"死规则"计数）。
   */
  constraintTotal: number
  /** 逐键 availability（键并集；无 thenMiss 记录的键也可能有 availability，按原样保留） */
  availabilityByRule: Record<string, number>
  /** 逐键 preview-filtered（键并集，同上） */
  previewFilteredByRule: Record<string, number>
  /** 逐键 constraint = max(0, miss − availability − previewFiltered)，只保留 > 0 的键 */
  constraintByRule: Record<string, number>
  /**
   * **budget 归因**总量（Σ perRuleThenMissBudget，L1-FIX1 2026-10-10）——"`when` 为真、候选被
   * 执行期骰预算硬闸滤除"的 thenMiss 次数（判据见 trace.ts 的 PlanTraceEntry.thenMissBudget）。
   * 旧产物 / 无 `budget` 段 / 未透传 ⇒ 0（不落该行）。
   */
  budgetTotal: number
  /** 逐键 budget 归因（键并集语义与其它子集一致；叠加读数，**不进 constraint 换算**） */
  budgetByRule: Record<string, number>
}

/**
 * 三分换算。**多重集语义**：同一规则键在同一决策点出现两次（同 scope 同 priority 的
 * 重复规则，键本就相同）时，按次数逐次扣减；`availability + previewFiltered` 大于
 * `perRuleThenMiss`（异常产物）时该键 constraint 记 0、不产生负数。
 *
 * L1-FIX1（2026-10-10）：第 4 参 `budgetByRule` = **budget 归因**（叠加读数，可选）。
 * 它**只被原样带出**（`budgetTotal` / `budgetByRule`）——**不参与**任何减除式，也不改变
 * `total` / `constraint*` 的取值：既有三分的口径是"候选池 = 已被预算闸滤过的池"，本读数
 * 恰恰是那部分被洗成 availability 的落空（见 trace.ts PlanTraceEntry.thenMissBudget）。
 */
export function splitThenMiss(
  missByRule: RuleCounts,
  availabilityByRule: RuleCounts,
  previewFilteredByRule: RuleCounts = undefined,
  budgetByRule: RuleCounts = undefined,
): ThenMissSplit {
  const miss = missByRule ?? {}
  const availability = availabilityByRule ?? {}
  const previewFiltered = previewFilteredByRule ?? {}
  const budget = budgetByRule ?? {}
  const keys = new Set([...Object.keys(miss), ...Object.keys(availability), ...Object.keys(previewFiltered)])
  const constraintByRule: Record<string, number> = {}
  let total = 0
  let availabilityTotal = 0
  let previewFilteredTotal = 0
  for (const key of keys) {
    const m = miss[key] ?? 0
    const a = availability[key] ?? 0
    const p = previewFiltered[key] ?? 0
    total += m
    availabilityTotal += a
    previewFilteredTotal += p
    const c = Math.max(0, m - a - p)
    if (c > 0) constraintByRule[key] = c
  }
  // budget 归因：独立汇总（不进 keys 并集、不进任何减除式 ⇒ 既有读数逐字节不变）
  let budgetTotal = 0
  for (const key of Object.keys(budget)) budgetTotal += budget[key] ?? 0
  return {
    source: availabilityByRule !== undefined && previewFilteredByRule !== undefined ? "summary" : "missing",
    total,
    availabilityTotal,
    previewFilteredTotal,
    constraintTotal: Math.max(0, total - availabilityTotal - previewFilteredTotal),
    availabilityByRule: { ...availability },
    previewFilteredByRule: { ...previewFiltered },
    constraintByRule,
    budgetTotal,
    budgetByRule: { ...budget },
  }
}

export interface ZeroHitBuckets {
  /**
   * 死规则桶：`perRuleHits=0` **且** constraint-miss>0（when 命中、同种类候选也在，
   * 但被该规则自己的过滤条件筛光）——按 constraint 次数降序。
   */
  deadByConstraint: Array<{ ref: string; constraint: number }>
  /**
   * 静默桶（**when 从未为真**）：`perRuleHits=0`、无任何 thenMiss 记录、且离线静态
   * 回放**从未**看到其 `when` 为真（无 `whenTrueRefs` 证据时=全部此类规则）——
   * "改没了"/条件永不可达。
   */
  neverMatched: string[]
  /**
   * **遮蔽桶（M1，2026-09-21）**：`perRuleHits=0`、无任何 thenMiss 记录，但离线静态
   * 回放**至少一个决策点看到其 `when` 为真**（`opts.whenTrueRefs`）⇒ 该规则条件可达，
   * 只是每次都被链上更靠前的规则截胡、扫描根本没走到它（执行期扫描在首条 then 命中
   * 处 return，见 plan-player-io.ts 的 choosePlanAction，因此它永远不会进
   * perRuleThenMiss）。**修法不是"复活 when"，而是查优先级/与遮挡者的重复关系**。
   *
   * 归因来源（单一来源）= `plan-replay.ts` 的 `replayWhenTrueRefs`（与静态回放的
   * perRule.shadowed 同一次求值）。**已知偏差**：静态回放的序列设施字段（`plan.flag.*`
   * / `plan.turnFlag.*` / `self.*ThisTurn` / `actionsTakenThisTurn`）一律按"未置位/回合
   * 首动"求值，因此读 `plan.flag.X == false` 的规则可能出现**假阳性**（静态 when 真、
   * 执行期 when 假）⇒ 本桶是高估方向；消费侧文案应要求核对优先级，不得直接判死。
   */
  shadowedZeroHit: string[]
  /**
   * 只吃 availability / preview-filtered 落空的零命中规则（良性、预期；不告警，
   * 供信息性读数）——这两类都不是死规则信号（见 action-match.ts 判据）。
   */
  benignZeroHit: string[]
}

/** `zeroHitBuckets` 的可选证据（缺省 = 旧口径：无 whenTrueRefs 时不推断遮蔽桶） */
export interface ZeroHitBucketOptions {
  /**
   * 「该规则键的 `when` 在 ≥1 个决策点上为真」的规则键集合（离线静态回放产物，
   * 由 `plan-replay.ts` 的 `replayWhenTrueRefs` 给出）。缺省 undefined（旧产物 /
   * 无回放语料 / 回放失败）⇒ **全部零命中无 thenMiss 的规则归 `neverMatched`**，
   * 不做任何遮蔽推断（缺省语义与改动前逐字节一致）。
   */
  whenTrueRefs?: ReadonlySet<string>
}

/**
 * 零命中规则的机械分桶（reflect engine-only 的 `Zero-hit rule warning` 口径，2026-09-13 起；
 * M1 2026-09-21 增 `shadowedZeroHit`）。
 * `refs` = 本组待检规则键（legacy 用 collectRuleRefs，portfolio 用 general 层层化键）。
 * `opts.whenTrueRefs` 缺省 ⇒ `shadowedZeroHit` 恒为空数组、语义与旧口径一致。
 */
export function zeroHitBuckets(
  refs: readonly string[],
  hitsByRule: RuleCounts,
  split: ThenMissSplit,
  opts?: ZeroHitBucketOptions,
): ZeroHitBuckets {
  const hits = hitsByRule ?? {}
  const whenTrueRefs = opts?.whenTrueRefs
  const deadByConstraint: Array<{ ref: string; constraint: number }> = []
  const neverMatched: string[] = []
  const shadowedZeroHit: string[] = []
  const benignZeroHit: string[] = []
  for (const ref of refs) {
    if ((hits[ref] ?? 0) !== 0) continue
    const constraint = split.constraintByRule[ref] ?? 0
    if (constraint > 0) deadByConstraint.push({ ref, constraint })
    else if ((split.availabilityByRule[ref] ?? 0) > 0 || (split.previewFilteredByRule[ref] ?? 0) > 0) benignZeroHit.push(ref)
    else if (whenTrueRefs?.has(ref) === true) shadowedZeroHit.push(ref)
    else neverMatched.push(ref)
  }
  deadByConstraint.sort((a, b) => b.constraint - a.constraint)
  return { deadByConstraint, neverMatched, shadowedZeroHit, benignZeroHit }
}
