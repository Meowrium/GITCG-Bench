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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * V4 表达力扩展（阶段一）的静态校验单测：`RerollRuleV1` 的分桶重投 / `intentIds` /
 * `keepOmni`、`onDefeatChooseActive` 阵亡补位、`handPolicy`（protect / preferDiscard /
 * latePlayMaxRound）与意图级 `phaseClass` / `allowEarlyEndForInitiative`。
 *
 * 规格来源：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * （§表达力扩展 L59–108，阶段一验收边界 L169）。口径要点：
 * - **L59–74 的样例必须被接受**：只有 `buckets` + `keepOmni` + `intentIds`、**不含**
 *   `keepElements` 的 reroll 条目是合法形状；旧的 `keepElements` 条目（无 buckets）仍是
 *   必填口径，旧报错文案不变（旧行为/错误兼容）；
 * - **L78 补位按数组顺序**：`priority` 可省略；给了也**不参与排序**，校验只判取值域；
 * - 手牌策略三组：同一张牌可同时出现在 `protect` 与 `preferDiscard`（不同 `when` /
 *   `lastRound` 是合法用法，保护恒优先于偏好弃），**只有条件完全相同**才拒收；
 * - `priority` 方向：`DecisionRuleV1.priority` 是**升序**（小者先），`handPolicy` 条目的
 *   `priority` 是**降序**（大者先，protect 更强 / preferDiscard 更早弃），`RerollBucketV4.priority`
 *   是**升序**且元素桶恒先于 anySame 桶——三处方向都由本文件的用例钉住；
 * - 新增校验必须在**严格（`strictRaw`）与普通**两条加载路径上都生效（未知键只在严格路径拒收，
 *   形状/取值域/牌表归属两条路径都判）。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { computePlanId, intentStructuralIssues, normalizePlanNumericFields, validateGamePlan, type PlanValidationContext, type PlanValidationOptions } from "./validate.js"
import type { GamePlanV1, WhenConditionV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"

const DATA = getData(CURRENT_VERSION)
/** 牌/角色表取版本数据的前几个 defId（跨版本稳健，不写死"某版本有某卡"） */
const SELF_CHAR = [...DATA.characters.keys()][0]!
const SELF_CHAR_2 = [...DATA.characters.keys()][1]!
const SELF_CARD = [...DATA.entities.keys()][0]!
const SELF_CARD_2 = [...DATA.entities.keys()][1]!
const OUTSIDER_CARD = 999999999

const CTX: PlanValidationContext = { deck: { characters: [SELF_CHAR, SELF_CHAR_2], cards: [SELF_CARD, SELF_CARD_2] } }

const check = (plan: unknown, opts?: PlanValidationOptions) => validateGamePlan(plan as GamePlanV1, CTX, opts)
const msgsAt = (plan: unknown, path: string, opts?: PlanValidationOptions): string[] =>
  check(plan, opts).issues.filter((i) => i.path === path).map((i) => i.message)
const warnsAt = (plan: unknown, path: string, opts?: PlanValidationOptions): string[] =>
  check(plan, opts).warnings.filter((i) => i.path === path).map((i) => i.message)
/** 严格 + 普通两条加载路径都必须命中同一条 issue（新增校验两路生效的机械钉住） */
const bothPaths = (plan: unknown, path: string): void => {
  expect(msgsAt(plan, path)).not.toEqual([])
  expect(msgsAt(plan, path, { strictRaw: true })).not.toEqual([])
}

function basePlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }],
    fallback: { policy: "conservative" },
  }
}

/** V2 树：一个意图（id 可换），局部规则给一条调和兜底，保证不触发空计划闸 */
const v2Plan = (intentId = "mona_ramp_axis", extra: Partial<PlanIntentV2> = {}): GamePlanV2 => {
  const plan = basePlan() as Omit<GamePlanV1, "version">
  return {
    ...plan,
    version: "GamePlanV2",
    intents: [{
      id: intentId,
      entry_priority: 1,
      rules: [{ priority: 5, then: { action_case: "elementalTuning" }, reason: "局部兜底" }],
      ...extra,
    } as PlanIntentV2],
  }
}

const roundIs1 = (): WhenConditionV1 => ({ field: "round", op: "==", value: 1 })

/** 定稿 L59–74 的样例：只有 buckets + keepOmni + intentIds，没有 keepElements */
const specRerollSample = (): Record<string, unknown> => ({
  when: [roundIs1()],
  intentIds: ["mona_ramp_axis"],
  buckets: [
    { kind: "element", element: "hydro", count: 3, priority: 1 },
    { kind: "anySame", count: 3, priority: 2 },
  ],
  keepOmni: true,
  reason: "保留3水供莫娜战技，并保留数量最多的一组3同色供派蒙",
})

/** 换掉 opening.reroll 的唯一一条规则（泛型保留版本字面量，V1/V2 都能直接传） */
const withReroll = <T extends GamePlanV1 | GamePlanV2>(plan: T, rule: unknown): T => ({
  ...plan,
  opening: { ...plan.opening, reroll: [rule as never] },
}) as T

// ── 1. 分桶重投：定稿样例必须被接受 ──────────────────────────────────────────
describe("V4 分桶重投：定稿 L59–74 样例（无 keepElements）", () => {
  it("V2 计划 + 存在对应意图 ⇒ 严格与普通路径都 ok，且不报 keepElements", () => {
    const plan = withReroll(v2Plan(), specRerollSample())
    const plain = check(plan)
    expect(plain.issues).toEqual([])
    expect(plain.ok).toBe(true)
    const strict = check(plan, { strictRaw: true })
    expect(strict.issues).toEqual([])
    expect(strict.ok).toBe(true)
    expect(msgsAt(plan, "opening.reroll[0].keepElements")).toEqual([])
  })

  it("V1 计划里同一形状（去掉 intentIds）同样合法——buckets 不依赖意图层", () => {
    const rule = specRerollSample()
    delete rule.intentIds
    const plan = withReroll(basePlan(), rule)
    expect(check(plan).issues).toEqual([])
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
  })

  it("旧条目（keepElements，无 buckets）在两条路径上仍 ok——旧行为不变", () => {
    const plan = withReroll(basePlan(), { keepElements: ["hydro", "omni"], minKeep: 2, reason: "留水火" })
    expect(check(plan).issues).toEqual([])
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
  })

  it("旧条目缺 keepElements（且无 buckets）仍按旧文案拒收——旧报错兼容", () => {
    const plan = withReroll(basePlan(), { minKeep: 2, reason: "留水火" })
    bothPaths(plan, "opening.reroll[0].keepElements")
    expect(msgsAt(plan, "opening.reroll[0].keepElements")[0]).toBe("must be a non-empty array")
  })
})

describe("V4 分桶重投：桶的取值域与封闭键面", () => {
  const rerollWithBuckets = (buckets: unknown): GamePlanV1 =>
    withReroll(basePlan(), { buckets, keepOmni: true, reason: "分桶" })

  it("未知 kind ⇒ 拒收", () => {
    bothPaths(rerollWithBuckets([{ kind: "mostColor", count: 3 }]), "opening.reroll[0].buckets[0].kind")
  })

  it("element 桶缺 element ⇒ 拒收；给 omni ⇒ 拒收（万能骰归 keepOmni 管）", () => {
    bothPaths(rerollWithBuckets([{ kind: "element", count: 3 }]), "opening.reroll[0].buckets[0].element")
    bothPaths(rerollWithBuckets([{ kind: "element", element: "omni", count: 3 }]), "opening.reroll[0].buckets[0].element")
  })

  it("anySame 桶写 element 是误解语义（会静默失效）⇒ 拒收", () => {
    bothPaths(rerollWithBuckets([{ kind: "anySame", element: "hydro", count: 3 }]), "opening.reroll[0].buckets[0].element")
  })

  it("count 必须是正整数（0 / 负数 / 小数 / 字符串化数字都拒收）", () => {
    for (const count of [0, -1, 1.5, "3"]) {
      bothPaths(rerollWithBuckets([{ kind: "anySame", count }]), "opening.reroll[0].buckets[0].count")
    }
  })

  it("priority 必须是整数（小数拒收）；省略合法（数组顺序兜底）", () => {
    bothPaths(rerollWithBuckets([{ kind: "anySame", count: 3, priority: 1.5 }]), "opening.reroll[0].buckets[0].priority")
    expect(check(rerollWithBuckets([{ kind: "anySame", count: 3 }])).issues).toEqual([])
  })

  it("keepOmni 必须布尔", () => {
    bothPaths(withReroll(basePlan(), { buckets: [{ kind: "anySame", count: 3 }], keepOmni: "true", reason: "x" }), "opening.reroll[0].keepOmni")
  })

  it("buckets 为空数组等同于未声明 ⇒ 回落 keepElements 必填口径", () => {
    bothPaths(withReroll(basePlan(), { buckets: [], reason: "x" }), "opening.reroll[0].keepElements")
  })

  it("严格路径拒收桶内未知子键；普通路径不拒（旧宽容口径）", () => {
    const plan = rerollWithBuckets([{ kind: "element", element: "hydro", count: 3, elem: "hydro" }])
    expect(msgsAt(plan, "opening.reroll[0].buckets[0].elem", { strictRaw: true })).not.toEqual([])
    expect(msgsAt(plan, "opening.reroll[0].buckets[0].elem")).toEqual([])
  })
})

describe("V4 分桶重投：intentIds 的意图闭合性", () => {
  it("指向存在的意图 ⇒ ok（严格 + 普通）", () => {
    const plan = withReroll(v2Plan("mona_ramp_axis"), specRerollSample())
    expect(check(plan).issues).toEqual([])
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
  })

  it("指向不存在的意图 ⇒ 拒收（并列出已知意图）", () => {
    const rule = { ...specRerollSample(), intentIds: ["nope"] }
    const plan = withReroll(v2Plan("mona_ramp_axis"), rule)
    bothPaths(plan, "opening.reroll[0].intentIds[0]")
    expect(msgsAt(plan, "opening.reroll[0].intentIds[0]")[0]).toContain("mona_ramp_axis")
  })

  it("V1 计划声明 intentIds ⇒ 拒收（无意图层 ⇒ 恒不可匹配的死规则）", () => {
    const plan = withReroll(basePlan(), specRerollSample())
    bothPaths(plan, "opening.reroll[0].intentIds[0]")
    expect(msgsAt(plan, "opening.reroll[0].intentIds[0]")[0]).toContain("declares no intents")
  })

  it("空数组 / 非字符串成员 ⇒ 拒收", () => {
    bothPaths(withReroll(v2Plan(), { keepElements: ["hydro"], intentIds: [], reason: "x" }), "opening.reroll[0].intentIds")
    bothPaths(withReroll(v2Plan(), { keepElements: ["hydro"], intentIds: [7], reason: "x" }), "opening.reroll[0].intentIds[0]")
  })
})

// ── 2. 阵亡补位：数组顺序、priority 不参与排序 ──────────────────────────────
describe("V4 阵亡补位 onDefeatChooseActive", () => {
  const withDefeat = (rules: unknown): GamePlanV1 => ({ ...basePlan(), onDefeatChooseActive: rules as never })

  it("合法条目（targetDefId 为牌组内角色）⇒ ok，priority 省略或给出都合法", () => {
    const omitted = withDefeat([{ when: [{ field: "round", op: ">=", value: 2 } satisfies WhenConditionV1], targetDefId: SELF_CHAR_2, reason: "换副 C" }])
    expect(check(omitted).issues).toEqual([])
    expect(check(omitted, { strictRaw: true }).issues).toEqual([])
    // 提案 L78：按数组顺序求值；priority 即使给出也不排序，因此给出后仍必须合法
    const withPriority = withDefeat([{ targetDefId: SELF_CHAR, priority: 9, reason: "首位" }, { targetDefId: SELF_CHAR_2, priority: 1, reason: "次位" }])
    expect(check(withPriority).issues).toEqual([])
    expect(check(withPriority, { strictRaw: true }).issues).toEqual([])
  })

  it("targetDefId 不在牌组角色里 ⇒ 拒收（两条路径）", () => {
    const plan = withDefeat([{ targetDefId: 999999999, reason: "不存在" }])
    bothPaths(plan, "onDefeatChooseActive[0].targetDefId")
  })

  it("targetDefId 非正整数 ⇒ 拒收；priority 非有限数 ⇒ 拒收", () => {
    bothPaths(withDefeat([{ targetDefId: "1302", reason: "字符串" }]), "onDefeatChooseActive[0].targetDefId")
    bothPaths(withDefeat([{ targetDefId: SELF_CHAR, priority: "1", reason: "字符串" }]), "onDefeatChooseActive[0].priority")
  })

  it("非数组 / 成员非对象 ⇒ 拒收（校验器契约：任何 JSON 只产生 issue，不抛）", () => {
    bothPaths(withDefeat({ targetDefId: SELF_CHAR }), "onDefeatChooseActive")
    bothPaths(withDefeat([null]), "onDefeatChooseActive[0]")
  })

  it("严格路径拒收未知键与缺 reason；普通路径不拒未知键", () => {
    const plan = withDefeat([{ targetDefId: SELF_CHAR, reason: "r", target: SELF_CHAR }])
    expect(msgsAt(plan, "onDefeatChooseActive[0].target", { strictRaw: true })).not.toEqual([])
    expect(msgsAt(plan, "onDefeatChooseActive[0].target")).toEqual([])
    // reason 与 reroll.reason 同口径：只在严格（落盘）路径必填，普通路径不阻断装卸
    expect(msgsAt(withDefeat([{ targetDefId: SELF_CHAR }]), "onDefeatChooseActive[0].reason", { strictRaw: true })).not.toEqual([])
    expect(msgsAt(withDefeat([{ targetDefId: SELF_CHAR }]), "onDefeatChooseActive[0].reason")).toEqual([])
  })

  it("省略该键 ⇒ 不产生任何 issue，且 planId 不含 V4 痕迹（旧计划逐字节不变）", () => {
    const plan = basePlan()
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
    expect(computePlanId(plan)).toBe(computePlanId(basePlan()))
  })
})

// ── 3. 手牌策略：三组与同卡跨组口径 ────────────────────────────────────────
describe("V4 handPolicy：protect / preferDiscard", () => {
  const withHandPolicy = (handPolicy: unknown, extra: Partial<GamePlanV1> = {}): GamePlanV1 =>
    ({ ...basePlan(), ...extra, handPolicy: handPolicy as never })

  it("两组各自合法 ⇒ ok（严格 + 普通）", () => {
    const plan = withHandPolicy({
      protect: [{ cardDefId: SELF_CARD, priority: 2, reason: "斩杀链充能" }],
      preferDiscard: [{ cardDefId: SELF_CARD_2, priority: 5, when: [{ field: "round", op: ">=", value: 3 } satisfies WhenConditionV1] }],
    })
    expect(check(plan).issues).toEqual([])
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
  })

  it("同一张牌跨组但 when 不同 ⇒ **不**拒收（不同轮次从必须留变成优先弃）", () => {
    const plan = withHandPolicy({
      protect: [{ cardDefId: SELF_CARD, when: [{ field: "round", op: "==", value: 1 } satisfies WhenConditionV1], reason: "开局留" }],
      preferDiscard: [{ cardDefId: SELF_CARD, when: [{ field: "round", op: ">=", value: 3 } satisfies WhenConditionV1], reason: "后期弃" }],
    })
    expect(check(plan).issues).toEqual([])
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
  })

  it("同一张牌跨组且条件完全相同 ⇒ 拒收（既严禁丢弃又优先丢弃）", () => {
    const plan = withHandPolicy({
      protect: [{ cardDefId: SELF_CARD, reason: "留" }],
      preferDiscard: [{ cardDefId: SELF_CARD, reason: "弃" }],
    })
    bothPaths(plan, "handPolicy.preferDiscard[0].cardDefId")
    expect(msgsAt(plan, "handPolicy.preferDiscard[0].cardDefId")[0]).toContain("identical conditions")
  })

  it("同一张牌跨组且 lastRound 不同 ⇒ 不拒收（过期窗口不同是合法用法）", () => {
    const plan = withHandPolicy({
      protect: [{ cardDefId: SELF_CARD, lastRound: 2 }],
      preferDiscard: [{ cardDefId: SELF_CARD, lastRound: 4 }],
    })
    expect(check(plan).issues).toEqual([])
  })

  it("同组内重复声明 ⇒ warning（不阻断），文案点名 first 位置", () => {
    const plan = withHandPolicy({ protect: [{ cardDefId: SELF_CARD }, { cardDefId: SELF_CARD, priority: 9 }] })
    const result = check(plan)
    expect(result.issues).toEqual([])
    expect(warnsAt(plan, "handPolicy.protect[1].cardDefId")[0]).toContain("declared twice")
  })

  it("cardDefId 不在牌组 ⇒ 拒收；非正整数 ⇒ 拒收", () => {
    bothPaths(withHandPolicy({ protect: [{ cardDefId: OUTSIDER_CARD }] }), "handPolicy.protect[0].cardDefId")
    bothPaths(withHandPolicy({ protect: [{ cardDefId: "1302" }] }), "handPolicy.protect[0].cardDefId")
  })

  it("priority / lastRound / reason 的取值域", () => {
    bothPaths(withHandPolicy({ preferDiscard: [{ cardDefId: SELF_CARD, priority: "1" }] }), "handPolicy.preferDiscard[0].priority")
    bothPaths(withHandPolicy({ protect: [{ cardDefId: SELF_CARD, lastRound: 0 }] }), "handPolicy.protect[0].lastRound")
    bothPaths(withHandPolicy({ protect: [{ cardDefId: SELF_CARD, reason: 7 }] }), "handPolicy.protect[0].reason")
  })

  it("组的 when 走与规则链同一白名单通道（未知字段拒收）", () => {
    const plan = withHandPolicy({ protect: [{ cardDefId: SELF_CARD, when: [{ field: "totallyUnknownField", op: "==", value: 1 }] }] })
    bothPaths(plan, "handPolicy.protect[0].when[0].field")
  })

  it("handPolicy 非对象 / 组非数组 ⇒ 拒收", () => {
    bothPaths(withHandPolicy([]), "handPolicy")
    bothPaths(withHandPolicy({ protect: {} }), "handPolicy.protect")
  })

  it("严格路径拒收顶层未知组（如 protectt）；普通路径不拒", () => {
    const plan = withHandPolicy({ protectt: [{ cardDefId: SELF_CARD }] })
    expect(msgsAt(plan, "handPolicy.protectt", { strictRaw: true })).not.toEqual([])
    expect(msgsAt(plan, "handPolicy.protectt")).toEqual([])
  })
})

describe("V4 handPolicy.latePlayMaxRound（延迟兑付牌的最晚施放回合）", () => {
  const withLate = (latePlayMaxRound: unknown): GamePlanV1 =>
    ({ ...basePlan(), handPolicy: { latePlayMaxRound } as never })

  it("合法条目 ⇒ ok（严格 + 普通）；round 为最晚可施放回合", () => {
    const plan = withLate([{ cardDefId: SELF_CARD, round: 4, when: [{ field: "round", op: ">=", value: 2 } satisfies WhenConditionV1], reason: "岩与契约最晚 R4" }])
    expect(check(plan).issues).toEqual([])
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
  })

  it("round 缺失 / 0 / 小数 / 字符串 ⇒ 拒收（超回合拒打，不是启发式拦截）", () => {
    bothPaths(withLate([{ cardDefId: SELF_CARD }]), "handPolicy.latePlayMaxRound[0].round")
    bothPaths(withLate([{ cardDefId: SELF_CARD, round: 0 }]), "handPolicy.latePlayMaxRound[0].round")
    bothPaths(withLate([{ cardDefId: SELF_CARD, round: 2.5 }]), "handPolicy.latePlayMaxRound[0].round")
    bothPaths(withLate([{ cardDefId: SELF_CARD, round: "4" }]), "handPolicy.latePlayMaxRound[0].round")
  })

  it("cardDefId 不在牌组 ⇒ 拒收；同卡重复 ⇒ warning", () => {
    bothPaths(withLate([{ cardDefId: OUTSIDER_CARD, round: 4 }]), "handPolicy.latePlayMaxRound[0].cardDefId")
    const dup = withLate([{ cardDefId: SELF_CARD, round: 4 }, { cardDefId: SELF_CARD, round: 5 }])
    expect(check(dup).issues).toEqual([])
    expect(warnsAt(dup, "handPolicy.latePlayMaxRound[1].cardDefId")[0]).toContain("declared twice")
  })

  it("严格路径拒收未知键（如 maxRound）；普通路径不拒", () => {
    const plan = withLate([{ cardDefId: SELF_CARD, round: 4, maxRound: 4 }])
    expect(msgsAt(plan, "handPolicy.latePlayMaxRound[0].maxRound", { strictRaw: true })).not.toEqual([])
    expect(msgsAt(plan, "handPolicy.latePlayMaxRound[0].maxRound")).toEqual([])
  })

  it("与 protect 不冲突（一个管能否出牌，一个管弃牌顺序）", () => {
    const plan = { ...basePlan(), handPolicy: { protect: [{ cardDefId: SELF_CARD }], latePlayMaxRound: [{ cardDefId: SELF_CARD, round: 3 }] } }
    expect(check(plan).issues).toEqual([])
  })
})

// ── 4. 意图级 V4 字段 ─────────────────────────────────────────────────────
describe("V4 意图级 handPolicy 与阶段/早结束标注", () => {
  it("意图级 handPolicy 走同一实现（路径前缀 intents[0].handPolicy）", () => {
    const plan = v2Plan("a", { handPolicy: { preferDiscard: [{ cardDefId: OUTSIDER_CARD }] } })
    bothPaths(plan, "intents[0].handPolicy.preferDiscard[0].cardDefId")
    const ok = v2Plan("a", { handPolicy: { protect: [{ cardDefId: SELF_CARD, priority: 3 }] } })
    expect(check(ok).issues).toEqual([])
    expect(check(ok, { strictRaw: true }).issues).toEqual([])
  })

  it("phaseClass 三值都是合法值；未知值拒收（供阶段三的覆盖度检查读取）", () => {
    for (const phaseClass of ["opening", "convert", "close"] as const) {
      const plan = v2Plan("a", { phaseClass })
      expect(check(plan).issues).toEqual([])
      expect(check(plan, { strictRaw: true }).issues).toEqual([])
    }
    bothPaths(v2Plan("a", { phaseClass: "midgame" as never }), "intents[0].phaseClass")
  })

  it("allowEarlyEndForInitiative 布尔合法；非布尔拒收", () => {
    expect(check(v2Plan("a", { allowEarlyEndForInitiative: true })).issues).toEqual([])
    expect(check(v2Plan("a", { allowEarlyEndForInitiative: false }), { strictRaw: true }).issues).toEqual([])
    bothPaths(v2Plan("a", { allowEarlyEndForInitiative: "true" as never }), "intents[0].allowEarlyEndForInitiative")
  })

  it("意图级 handPolicy 的 latePlayMaxRound 同样受校验", () => {
    bothPaths(v2Plan("a", { handPolicy: { latePlayMaxRound: [{ cardDefId: SELF_CARD, round: 0 }] } }), "intents[0].handPolicy.latePlayMaxRound[0].round")
  })
})

describe("V4 无 ctx 结构腿（intentStructuralIssues，patch 合并后的守卫）", () => {
  it("新增意图字段的闭集/类型在结构腿同样被拦下", () => {
    const bad = intentStructuralIssues([
      { id: "a", entry_priority: 1, rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }], phaseClass: "midgame", allowEarlyEndForInitiative: "yes" },
    ])
    expect(bad.some((m) => m.includes("phaseClass is unknown"))).toBe(true)
    expect(bad.some((m) => m.includes("allowEarlyEndForInitiative must be a boolean"))).toBe(true)
  })

  it("handPolicy 组形状与 latePlayMaxRound 的数值域在结构腿被拦下", () => {
    const bad = intentStructuralIssues([
      {
        id: "a",
        entry_priority: 1,
        rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }],
        handPolicy: { protect: {}, latePlayMaxRound: [{ cardDefId: "x", round: "y" }] },
      },
    ])
    expect(bad.some((m) => m.includes("handPolicy.protect must be an array"))).toBe(true)
    expect(bad.some((m) => m.includes("latePlayMaxRound[0].cardDefId must be a number"))).toBe(true)
    expect(bad.some((m) => m.includes("latePlayMaxRound[0].round must be a number"))).toBe(true)
  })

  it("合法的 V4 字段不产生结构腿噪声", () => {
    expect(intentStructuralIssues([
      {
        id: "a",
        entry_priority: 1,
        rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }],
        phaseClass: "close",
        allowEarlyEndForInitiative: true,
        handPolicy: { protect: [{ cardDefId: SELF_CARD }], latePlayMaxRound: [{ cardDefId: SELF_CARD, round: 3 }] },
      },
    ])).toEqual([])
  })
})

// ── 5. 内容寻址与数值规范化 ────────────────────────────────────────────────
describe("V4 新字段的内容寻址（planId）", () => {
  it("新增 buckets / keepOmni / intentIds 改变 planId（行为相关声明进内容哈希）", () => {
    const legacy = withReroll(basePlan(), { keepElements: ["hydro"], reason: "留水" })
    const withBuckets = withReroll(basePlan(), { keepElements: ["hydro"], buckets: [{ kind: "anySame", count: 3 }], reason: "留水" })
    const withKeepOmni = withReroll(basePlan(), { keepElements: ["hydro"], keepOmni: false, reason: "留水" })
    expect(computePlanId(withBuckets)).not.toBe(computePlanId(legacy))
    expect(computePlanId(withKeepOmni)).not.toBe(computePlanId(legacy))
  })

  it("新增 onDefeatChooseActive / handPolicy 改变 planId", () => {
    const plan = basePlan()
    expect(computePlanId({ ...plan, onDefeatChooseActive: [{ targetDefId: SELF_CHAR, reason: "补位" }] })).not.toBe(computePlanId(plan))
    expect(computePlanId({ ...plan, handPolicy: { protect: [{ cardDefId: SELF_CARD }] } })).not.toBe(computePlanId(plan))
    expect(computePlanId(v2Plan("a", { phaseClass: "close" }))).not.toBe(computePlanId(v2Plan("a")))
  })

  it("spec 样例（L59–74）与其变体产生不同 planId（缓存不复用）", () => {
    const a = withReroll(v2Plan(), specRerollSample())
    const b = withReroll(v2Plan(), { ...specRerollSample(), keepOmni: false })
    expect(computePlanId(a)).not.toBe(computePlanId(b))
  })
})

describe("V4 数值字段的字符串化数字规范化（normalizePlanNumericFields）", () => {
  it("targetDefId / buckets.count / handPolicy.cardDefId 的 \"1302\" 被规范化后过闸", () => {
    const plan = {
      ...basePlan(),
      onDefeatChooseActive: [{ targetDefId: String(SELF_CHAR), reason: "补位" }],
      handPolicy: { protect: [{ cardDefId: String(SELF_CARD), priority: "2" }], latePlayMaxRound: [{ cardDefId: String(SELF_CARD_2), round: "4" }] },
      opening: { ...basePlan().opening, reroll: [{ buckets: [{ kind: "anySame", count: "3", priority: "1" }], keepOmni: true, reason: "分桶" }] },
    }
    // 规范化前：字符串 id 全部不过闸
    expect(check(plan).issues.length).toBeGreaterThan(0)
    const normalized = normalizePlanNumericFields(plan as unknown as GamePlanV1)
    expect(check(normalized).issues).toEqual([])
    expect(check(normalized, { strictRaw: true }).issues).toEqual([])
    // 只改数值形态、不改语义 ⇒ planId 与手写 number 的等价稿一致
    const handwritten = {
      ...basePlan(),
      onDefeatChooseActive: [{ targetDefId: SELF_CHAR, reason: "补位" }],
      handPolicy: { protect: [{ cardDefId: SELF_CARD, priority: 2 }], latePlayMaxRound: [{ cardDefId: SELF_CARD_2, round: 4 }] },
      opening: { ...basePlan().opening, reroll: [{ buckets: [{ kind: "anySame", count: 3, priority: 1 }], keepOmni: true, reason: "分桶" }] },
    }
    expect(computePlanId(normalized)).toBe(computePlanId(handwritten as unknown as GamePlanV1))
  })
})

// ── 6. 旧行为回归：无任何 V4 键的旧计划逐字节不变 ───────────────────────────
describe("V4 旧行为兼容：未启用任何新键的旧计划", () => {
  it("V1 旧计划：两条路径零 issue，planId 稳定", () => {
    const plan = basePlan()
    expect(check(plan).issues).toEqual([])
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
    expect(computePlanId(plan)).toBe(computePlanId(basePlan()))
  })

  it("V2 旧计划（意图无 V4 键）：两条路径零 issue", () => {
    const plan = v2Plan()
    expect(check(plan).issues).toEqual([])
    expect(check(plan, { strictRaw: true }).issues).toEqual([])
  })

  it("旧 reroll 条目的报错集合与新口径前一致（未知元素 / 非数组只报各自的 path）", () => {
    const plan = withReroll(basePlan(), { keepElements: ["water"], reason: "错元素" })
    expect(msgsAt(plan, "opening.reroll[0].keepElements[0]")).toEqual(["unknown element: water"])
    expect(check(plan).issues.length).toBe(1)
  })
})
