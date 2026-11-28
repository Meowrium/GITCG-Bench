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
 * 方案 B P1（2026-09-30 intent option sequences）：`intent.script` 的校验单测
 * （规格书 §3.5 的 #13–#21 逐条 + §8.2 的步数闸 + §8.3 的结构腿）。
 *
 * 覆盖：
 * - **回归（接线侧 e2e 探针发现的阻塞级 bug）**：`validateIntentScript` 的第 1 形参
 *   必须是 `rawScript` 而不是路径字符串——否则**任何**含 script 的计划都会误报
 *   `script must be an object {steps} (got string)`。本文件第一条用例正是"最小合法
 *   脚本在 optionSequences 缺省 / true 下必须 ok"；
 * - #13 形状 + 键面封闭（`after_exhausted` 在 P1 = 未知键）
 * - #14 steps 非空数组 / 步对象 / 步键面封闭（`priority` 专用文案）
 * - #15 步 id charset + 脚本内唯一
 * - #16 步 `then` 走与 `DecisionRuleV1.then` **完全同一**实现（文案逐字一致）
 * - #17 `checkpoint` 走同一 when 通道（未知字段拒收）
 * - #18 策略值封闭集（P1 只接受 abort）
 * - #19 `reason` 非空
 * - #20a warning（steps > horizon.max，非阻断）
 * - 步数闸：>4 warning / >8 hard error（§8.2 定案）
 * - #21 `optionSequences: false` ⇒ 按未知键拒收
 * - `intentStructuralIssues` 的结构腿（patch 合并后的无 ctx 守卫，§8.3）
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { intentStructuralIssues, validateGamePlan, type PlanValidationContext, type PlanValidationOptions } from "./validate.js"
import type { GamePlanV1, WhenConditionV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"

const DATA = getData(CURRENT_VERSION)
/** 牌表取版本数据的前几个 defId（跨版本稳健，不写死"某版本有某卡"） */
const SELF_CHAR = [...DATA.characters.keys()][0]!
const SELF_CARD = [...DATA.entities.keys()][0]!
const OUTSIDER_CARD = 999999999

const CTX: PlanValidationContext = { deck: { characters: [SELF_CHAR], cards: [SELF_CARD] } }

function basePlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-09-30T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }],
    fallback: { policy: "conservative" },
  }
}

/** 最小 V2 树：一个意图 + 一条局部规则（#11 空计划闸要求链上有规则） */
const v2WithScript = (script: unknown, extra: Partial<PlanIntentV2> = {}): GamePlanV2 => {
  const plan = basePlan() as Omit<GamePlanV1, "version">
  return {
    ...plan,
    version: "GamePlanV2",
    intents: [{
      id: "a",
      entry_priority: 1,
      rules: [{ priority: 5, then: { action_case: "elementalTuning" }, reason: "局部兜底" }],
      ...(script !== undefined ? { script } : {}),
      ...extra,
    } as PlanIntentV2],
  }
}

/** 合法步（then 用 declareEnd：无 deck 依赖） */
const step = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ then: { action_case: "declareEnd" }, reason: "一步", ...over })

const check = (plan: unknown, opts?: PlanValidationOptions) => validateGamePlan(plan as GamePlanV1, CTX, opts)
const msgsAt = (plan: unknown, path: string, opts?: PlanValidationOptions): string[] =>
  check(plan, opts).issues.filter((i) => i.path === path).map((i) => i.message)
const warnsAt = (plan: unknown, path: string, opts?: PlanValidationOptions): string[] =>
  check(plan, opts).warnings.filter((i) => i.path === path).map((i) => i.message)

// ── 回归：最小合法脚本必须过闸（钉住"第 1 形参误传路径字符串"的 bug）──────────
describe("回归：含 script 的最小合法 V2 计划必须过闸（接线侧 e2e 探针发现的 bug）", () => {
  it("optionSequences 缺省（batch 装载口径）与显式 true 下都 ok", () => {
    const plan = v2WithScript({ steps: [step({ id: "s1" })] })
    const def = check(plan)
    expect(def.issues).toEqual([])
    expect(def.ok).toBe(true)
    const on = check(plan, { optionSequences: true })
    expect(on.issues).toEqual([])
    expect(on.ok).toBe(true)
    // 这条断言正是 bug 的形态：第一形参若传成路径串，这里会读成 "got string"
    expect(msgsAt(plan, "intents[0].script")).toEqual([])
  })

  it("多步 / checkpoint / then 用 useSkill（skill_type）同样过闸", () => {
    const plan = v2WithScript({
      steps: [
        step({ id: "buff", then: { action_case: "playCard", card_def_id: SELF_CARD }, reason: "先铺" }),
        step({
          id: "cash",
          checkpoint: [{ field: "round", op: ">=", value: 2 } satisfies WhenConditionV1],
          then: { action_case: "useSkill", skill_type: "burst" },
          reason: "兑现",
        }),
      ],
    })
    expect(check(plan).issues).toEqual([])
  })
})

// ── #13：形状 + 键面封闭（P1 无 after_exhausted）──────────────────────────
describe("#13 script 形状与键面", () => {
  it("非对象 ⇒ must be an object {steps}", () => {
    expect(msgsAt(v2WithScript("nope"), "intents[0].script")[0]).toBe("script must be an object {steps} (got string)")
    expect(msgsAt(v2WithScript([1]), "intents[0].script")[0]).toBe("script must be an object {steps} (got array)")
    expect(msgsAt(v2WithScript(null), "intents[0].script")[0]).toBe("script must be an object {steps} (got null)")
  })

  it("#13/#18 after_exhausted（P2 键面放开）：缺省与两个合法值放行，其它值拒收", () => {
    // 省略 = fallback-to-rules（P1 逐字节行为）；两个合法值都不产生 issue
    expect(check(v2WithScript({ steps: [step()] })).issues).toEqual([])
    expect(check(v2WithScript({ steps: [step()], after_exhausted: "fallback-to-rules" })).issues).toEqual([])
    expect(check(v2WithScript({ steps: [step()], after_exhausted: "restart" })).issues).toEqual([])
    // restart 无 horizon.max ⇒ 只有 #20d warning（不是 issue）
    const restart = check(v2WithScript({ steps: [step()], after_exhausted: "restart" }))
    expect(restart.ok).toBe(true)
    expect(restart.warnings.find((w) => w.path === "intents[0].script.after_exhausted")?.message).toContain("no horizon.max")
    // 非法值 / 非字符串
    expect(msgsAt(v2WithScript({ steps: [step()], after_exhausted: "loop" }), "intents[0].script.after_exhausted")[0])
      .toBe("unknown after_exhausted: loop (allowed: fallback-to-rules / restart; omit the key for fallback-to-rules)")
    expect(msgsAt(v2WithScript({ steps: [step()], after_exhausted: 1 }), "intents[0].script.after_exhausted")[0])
      .toContain("unknown after_exhausted: 1")
  })

  it("其它未知键走通用文案（P2：step 键面清单已含 after_exhausted）", () => {
    expect(msgsAt(v2WithScript({ steps: [step()], nope: 1 }), "intents[0].script.nope")[0])
      .toBe("unknown key: nope (script accepts steps / after_exhausted only)")
  })

  it("省略 script ⇒ 零 issue（无脚本的计划零 delta）", () => {
    expect(check(v2WithScript(undefined)).issues).toEqual([])
  })
})

// ── #14：steps 非空数组 + 步键面封闭 ──────────────────────────────────────
describe("#14 steps / 步键面", () => {
  it("steps 缺失 / 非数组 / 空数组 ⇒ must be a non-empty array", () => {
    const expected = "script.steps must be a non-empty array (an empty script is a no-op — omit the key instead)"
    expect(msgsAt(v2WithScript({}), "intents[0].script.steps")[0]).toBe(expected)
    expect(msgsAt(v2WithScript({ steps: {} }), "intents[0].script.steps")[0]).toBe(expected)
    expect(msgsAt(v2WithScript({ steps: [] }), "intents[0].script.steps")[0]).toBe(expected)
  })

  it("步非对象 ⇒ 可读 issue（不抛）", () => {
    expect(msgsAt(v2WithScript({ steps: [null] }), "intents[0].script.steps[0]")[0])
      .toBe("script step must be an object {id?, checkpoint?, then, reason} (got null)")
  })

  it("步上的 priority ⇒ 专用文案（数组序即执行序，步没有优先级）", () => {
    const msgs = msgsAt(v2WithScript({ steps: [step({ priority: 1 })] }), "intents[0].script.steps[0].priority")
    expect(msgs[0]).toBe("unknown key: priority (script steps are executed in array order; there is no priority)")
  })

  it("步上的其它未知键走通用文案", () => {
    expect(msgsAt(v2WithScript({ steps: [step({ when: [] })] }), "intents[0].script.steps[0].when")[0])
      .toContain("unknown key: when (script steps accept id / checkpoint / then / reason")
  })
})

// ── #15：步 id ────────────────────────────────────────────────────────────
describe("#15 步 id charset 与唯一性", () => {
  it("非法 charset（含 ':'）⇒ 拒收且文案指出 ruleRef 分隔符", () => {
    const msgs = msgsAt(v2WithScript({ steps: [step({ id: "a:b" })] }), "intents[0].script.steps[0].id")
    expect(msgs[0]).toContain("script step id only allows [A-Za-z0-9_-]")
    expect(msgs[0]).toContain("intent:<id>:script:<k>")
  })

  it("重复 id ⇒ 报重复（指回首个下标）", () => {
    const msgs = msgsAt(v2WithScript({ steps: [step({ id: "x" }), step({ id: "x" })] }), "intents[0].script.steps[1].id")
    expect(msgs[0]).toContain("duplicate script step id: x")
    expect(msgs[0]).toContain("first at index 0")
  })

  it("合法 id / 省略 id ⇒ 无 issue", () => {
    expect(check(v2WithScript({ steps: [step({ id: "buff_food" }), step()] })).issues).toEqual([])
  })
})

// ── #16：then 走与 DecisionRuleV1.then 完全同一实现 ────────────────────────
describe("#16 步 then（文案与规则 then 逐字一致）", () => {
  it("未知 action_case ⇒ 同一文案，路径为 <step>.then.action_case", () => {
    expect(msgsAt(v2WithScript({ steps: [step({ then: { action_case: "bogus" } })] }), "intents[0].script.steps[0].then.action_case")[0])
      .toBe("unknown action_case: bogus")
  })

  it("skill_def_id 仅 useSkill（配 playCard 报同一文案）", () => {
    const msgs = msgsAt(
      v2WithScript({ steps: [step({ then: { action_case: "playCard", card_def_id: SELF_CARD, skill_def_id: 1 } })] }),
      "intents[0].script.steps[0].then.skill_def_id",
    )
    expect(msgs).toContain("skill_def_id only applies to useSkill")
  })

  it("card_def_id 不在牌表 ⇒ 与规则同一文案 + repairable", () => {
    const plan = v2WithScript({ steps: [step({ then: { action_case: "playCard", card_def_id: OUTSIDER_CARD } })] })
    const hit = check(plan).issues.find((i) => i.path === "intents[0].script.steps[0].then.card_def_id")
    expect(hit?.message).toBe(`card ${OUTSIDER_CARD} not in deck`)
    expect(hit?.repairable).toBe(true)
  })

  it("then 缺失 ⇒ then is required（脚本步的 then 同样是必填）", () => {
    expect(msgsAt(v2WithScript({ steps: [{ reason: "无 then" }] }), "intents[0].script.steps[0].then")[0])
      .toBe("then is required")
  })
})

// ── #17：checkpoint 走同一 when 通道 ──────────────────────────────────────
describe("#17 checkpoint（同一封闭字段集 / 同一账本）", () => {
  it("未知字段 ⇒ unknown field", () => {
    const msgs = msgsAt(v2WithScript({ steps: [step({ checkpoint: [{ field: "self.bogus", op: "==", value: 1 }] })] }), "intents[0].script.steps[0].checkpoint[0].field")
    expect(msgs[0]).toBe("unknown field: self.bogus")
  })

  it("checkpoint 非数组 ⇒ 标签为 checkpoint 的结构 issue", () => {
    expect(msgsAt(v2WithScript({ steps: [step({ checkpoint: {} })] }), "intents[0].script.steps[0].checkpoint")[0])
      .toBe("checkpoint must be an array")
  })

  it("合法 checkpoint（真字段）⇒ 无 issue；flag 引用进同一账本（referenced-never-set 警告）", () => {
    const plan = v2WithScript({ steps: [step({ checkpoint: [{ field: "plan.flag.setup_done", op: "==", value: true }] })] })
    const r = check(plan)
    expect(r.issues).toEqual([])
    // 同一 PlanFlagUsage 账本 ⇒ 引用点进"置位域为空"的警告通道（与 rule.when 同款）
    const flagWarn = r.warnings.find((w) => w.message.includes("setup_done"))
    expect(flagWarn).toBeDefined()
  })
})

// ── #18：策略值封闭集（P1 只接受 abort）───────────────────────────────────
describe("#18 策略值（P1 收窄为只接受 abort）", () => {
  it("on_step_miss 封闭集（P2 全开）：abort / next-step / fallback-to-rules 放行", () => {
    for (const ok of ["abort", "next-step", "fallback-to-rules"]) {
      expect(msgsAt(v2WithScript({ steps: [step({ on_step_miss: ok })] }), "intents[0].script.steps[0].on_step_miss")).toEqual([])
    }
    // 缺省放行；非法值/跨键值（skip-step 只属 on_checkpoint_fail）拒收
    expect(msgsAt(v2WithScript({ steps: [step()] }), "intents[0].script.steps[0].on_step_miss")).toEqual([])
    expect(msgsAt(v2WithScript({ steps: [step({ on_step_miss: "skip-step" })] }), "intents[0].script.steps[0].on_step_miss")[0])
      .toBe("unknown on_step_miss: skip-step (allowed: abort / next-step / fallback-to-rules)")
    expect(msgsAt(v2WithScript({ steps: [step({ on_step_miss: "nope" })] }), "intents[0].script.steps[0].on_step_miss")[0])
      .toBe("unknown on_step_miss: nope (allowed: abort / next-step / fallback-to-rules)")
  })

  it("on_checkpoint_fail 封闭集（P2 全开）：abort / skip-step / fallback-to-rules 放行", () => {
    for (const ok of ["abort", "skip-step", "fallback-to-rules"]) {
      expect(msgsAt(v2WithScript({ steps: [step({ on_checkpoint_fail: ok })] }), "intents[0].script.steps[0].on_checkpoint_fail")).toEqual([])
    }
    for (const bad of ["next-step", "loop", 1, null]) {
      const msgs = msgsAt(v2WithScript({ steps: [step({ on_checkpoint_fail: bad })] }), "intents[0].script.steps[0].on_checkpoint_fail")
      expect(msgs[0]).toBe(`unknown on_checkpoint_fail: ${String(bad)} (allowed: abort / skip-step / fallback-to-rules)`)
    }
  })
})

// ── #19：reason 非空 ─────────────────────────────────────────────────────
describe("#19 步 reason", () => {
  it("缺失 / 空串 ⇒ 与规则 reason 同款文案", () => {
    const expected = "reason is required (enters trace & reflection attribution)"
    expect(msgsAt(v2WithScript({ steps: [{ then: { action_case: "declareEnd" } }] }), "intents[0].script.steps[0].reason")[0]).toBe(expected)
    expect(msgsAt(v2WithScript({ steps: [step({ reason: "" })] }), "intents[0].script.steps[0].reason")[0]).toBe(expected)
  })

  it("then 缺失时 reason 仍单独报（两个键各自独立）", () => {
    const r = check(v2WithScript({ steps: [{}] }))
    expect(r.issues.map((i) => i.path).sort()).toEqual([
      "intents[0].script.steps[0].reason",
      "intents[0].script.steps[0].then",
    ])
  })
})

// ── #20a + 步数闸（§8.2 定案：>4 warning / >8 hard error）────────────────
describe("#20a 尾部不可达 warning 与步数闸", () => {
  const nSteps = (n: number) => ({ steps: Array.from({ length: n }, (_, i) => step({ id: `s${i}` })) })

  it("steps > horizon.max ⇒ 非阻断 warning（不足则无）", () => {
    const msgs = warnsAt(v2WithScript(nSteps(3), { horizon: { max: 2 } }), "intents[0].script.steps")
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toContain("script has 3 steps but horizon.max is 2")
    expect(msgs[0]).toContain("this is a warning, not an error")
    expect(check(v2WithScript(nSteps(3), { horizon: { max: 3 } })).warnings.filter((w) => w.path === "intents[0].script.steps")).toEqual([])
  })

  it("5..8 步 ⇒ warning（提示拆成两个意图 + next 边），不是 hard issue", () => {
    const r = check(v2WithScript(nSteps(5), { horizon: { max: 9 } }))
    expect(r.ok).toBe(true)
    const warn = r.warnings.find((w) => w.path === "intents[0].script.steps")
    expect(warn?.message).toContain("script has 5 steps (more than 4)")
    expect(warn?.message).toContain("next edge")
  })

  it(">8 步 ⇒ hard error（含出路指引）", () => {
    const r = check(v2WithScript(nSteps(9), { horizon: { max: 9 } }))
    const hit = r.issues.find((i) => i.path === "intents[0].script.steps")
    expect(hit?.message).toContain("script has 9 steps (hard limit 8)")
    expect(hit?.message).toContain("split the line into two intents connected by a next edge")
  })

  it("8 步（= 上限）只给 warning", () => {
    const r = check(v2WithScript(nSteps(8), { horizon: { max: 8 } }))
    expect(r.issues.filter((i) => i.path === "intents[0].script.steps")).toEqual([])
    expect(r.warnings.find((w) => w.path === "intents[0].script.steps")).toBeDefined()
  })
})

// ── #21：optionSequences off ⇒ 按未知键拒收 ───────────────────────────────
describe("#21 optionSequences: false（控制臂）", () => {
  it("script 按未知键拒收（与 sequenceFields:false 同通道）", () => {
    const msgs = msgsAt(v2WithScript({ steps: [step()] }), "intents[0].script", { optionSequences: false })
    expect(msgs).toEqual(["unknown key: script (option sequences are off)"])
    // 只看这一条：脚本内部**不再**逐字段报（整块按未知键处理）
    expect(check(v2WithScript({ steps: "nope" }), { optionSequences: false }).issues
      .filter((i) => i.path.startsWith("intents[0].script."))).toEqual([])
  })

  it("off 臂下无 script 的计划照旧 ok；on 臂下 script 生效", () => {
    expect(check(v2WithScript(undefined), { optionSequences: false }).issues).toEqual([])
    expect(msgsAt(v2WithScript({ steps: [] }), "intents[0].script.steps", { optionSequences: false })).toEqual([])
  })

  it("缺省 = true（batch 装载口径：含脚本的新树必须批得动）", () => {
    expect(check(v2WithScript({ steps: [step()] })).issues).toEqual([])
  })
})

// ── §8.3 结构腿：intentStructuralIssues（patch 合并后的无 ctx 守卫）──────
describe("§8.3 intentStructuralIssues 的脚本结构腿", () => {
  const intents = (script: unknown) => [{ id: "a", entry_priority: 1, rules: [], ...(script !== undefined ? { script } : {}) }]

  it("无 script ⇒ 无输出（结构腿零 delta）", () => {
    expect(intentStructuralIssues(intents(undefined))).toEqual([])
  })

  it("形状 / 键面 / 步数 / 策略值 / reason / then.action_case 全查", () => {
    expect(intentStructuralIssues(intents("nope"))).toEqual(["intents[0].script must be an object {steps}"])
    expect(intentStructuralIssues(intents({ steps: [step()], nope: 1 })))
      .toEqual(["intents[0].script.nope is unknown (script accepts steps / after_exhausted only)"])
    expect(intentStructuralIssues(intents({ steps: [] }))).toEqual(["intents[0].script.steps must be a non-empty array"])
    expect(intentStructuralIssues(intents({ steps: Array.from({ length: 9 }, (_, i) => step({ id: `s${i}` })) }))[0])
      .toContain("intents[0].script.steps has 9 steps (hard limit 8")
    expect(intentStructuralIssues(intents({ steps: [step({ id: "a:b" })] }))[0])
      .toContain("intents[0].script.steps[0].id is invalid")
    expect(intentStructuralIssues(intents({ steps: [step({ id: "x" }), step({ id: "x" })] })))
      .toContain("intents[0].script.steps[1].id is duplicated: x (step ids must be unique within the script)")
    expect(intentStructuralIssues(intents({ steps: [step({ on_step_miss: "nope" })] })))
      .toContain("intents[0].script.steps[0].on_step_miss is unknown: nope (allowed: abort / next-step / fallback-to-rules)")
    expect(intentStructuralIssues(intents({ steps: [{ then: { action_case: "declareEnd" } }] })))
      .toContain("intents[0].script.steps[0].reason is required (enters trace & reflection attribution)")
    expect(intentStructuralIssues(intents({ steps: [{ reason: "r" }] })))
      .toContain("intents[0].script.steps[0].then is required")
    expect(intentStructuralIssues(intents({ steps: [step({ then: { action_case: "bogus" } })] })))
      .toContain("intents[0].script.steps[0].then.action_case is unknown: bogus")
  })

  it("合法脚本 ⇒ 无输出（结构腿不误报）", () => {
    expect(intentStructuralIssues(intents({ steps: [step({ id: "s1", checkpoint: [], on_step_miss: "abort", on_checkpoint_fail: "skip-step" })] }))).toEqual([])
    expect(intentStructuralIssues(intents({ steps: [step()], after_exhausted: "restart" }))).toEqual([])
  })
})

// ── 方案 B P2：#20b / #20c / #20d 与步数闸边界 ─────────────────────────────
describe("P2 #20b/#20c/#20d 三条新 warning + 步数闸边界", () => {
  const nSteps = (n: number) => ({ steps: Array.from({ length: n }, (_, i) => step({ id: `s${i}` })) })

  it("#20b：非末步 declareEnd ⇒ 提前收官 warning（末步 declareEnd 不报）", () => {
    const plan = v2WithScript({ steps: [step({ id: "a" }), step({ id: "b", then: { action_case: "elementalTuning" } })] }, { horizon: { max: 5 } })
    const msgs = warnsAt(plan, "intents[0].script.steps[0].then.action_case")
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toContain("script step 0 declares end before step 1")
    expect(msgs[0]).toContain("only run next round")
    // 末步 declareEnd 合法（脚本的正常收尾）
    const tail = v2WithScript({ steps: [step({ id: "a", then: { action_case: "elementalTuning" } }), step({ id: "b" })] }, { horizon: { max: 5 } })
    expect(check(tail).warnings.filter((w) => w.path.endsWith("then.action_case"))).toEqual([])
    expect(check(tail).ok).toBe(true)
  })

  it("#20c：缺省 after_exhausted + 无局部规则/无出边/无判定 ⇒ 耗尽后纯壳 warning", () => {
    const plan = v2WithScript({ steps: [step({ id: "a" })] }, { rules: [] })
    const w = check(plan).warnings.find((x) => x.path === "intents[0].script")
    expect(w?.message).toContain("no local rules, no next edge and no verdicts")
    expect(w?.message).toContain('after_exhausted:"restart"')
    // 有局部规则（默认 fixture）⇒ 不报；显式 restart ⇒ 也不报（耗尽后重跑，不是纯壳）
    expect(check(v2WithScript({ steps: [step({ id: "a" })] })).warnings.filter((x) => x.path === "intents[0].script")).toEqual([])
    expect(check(v2WithScript({ steps: [step({ id: "a" })], after_exhausted: "restart" }, { rules: [] })).warnings.filter((x) => x.path === "intents[0].script" && x.message.includes("pure shell"))).toEqual([])
  })

  it("#20d：restart 且无 horizon.max ⇒ 无限循环风险 warning；有 horizon.max 则无", () => {
    const noCap = check(v2WithScript({ steps: [step({ id: "a" })], after_exhausted: "restart" }))
    const w = noCap.warnings.find((x) => x.path === "intents[0].script.after_exhausted")
    expect(w?.message).toContain('after_exhausted is "restart" but this intent has no horizon.max')
    expect(w?.message).toContain("the only hard cap")
    const capped = check(v2WithScript({ steps: [step({ id: "a" })], after_exhausted: "restart" }, { horizon: { max: 4 } }))
    expect(capped.warnings.filter((x) => x.path === "intents[0].script.after_exhausted")).toEqual([])
    expect(capped.ok).toBe(true)
  })

  it("步数闸边界：4 步无 warning、5 步 warning、8 步 warning、9 步 hard error", () => {
    const withCap = (n: number) => v2WithScript(nSteps(n), { horizon: { max: n } })
    expect(check(withCap(4)).warnings.filter((w) => w.path === "intents[0].script.steps")).toEqual([])
    expect(check(withCap(5)).warnings.find((w) => w.path === "intents[0].script.steps")?.message).toContain("more than 4")
    expect(check(withCap(8)).warnings.find((w) => w.path === "intents[0].script.steps")?.message).toContain("more than 4")
    expect(check(withCap(9)).issues.find((i) => i.path === "intents[0].script.steps")?.message).toContain("hard limit 8")
  })

  it("P1 兼容：script 省略 / 只有 steps（无 after_exhausted）⇒ 无任何新 warning", () => {
    for (const script of [undefined, { steps: [step({ id: "a" })] }]) {
      const r = check(v2WithScript(script))
      expect(r.warnings.filter((w) => w.path.startsWith("intents[0].script"))).toEqual([])
      expect(r.issues).toEqual([])
    }
  })
})

// ── 纯脚本树（方案 B P2 修正）：零规则闸 / 近退化 / 纯壳 warning 把脚本步算进政策面 ──
//
// 三处判据原先各自只数「规则」，同一棵纯脚本树于是同时被判成「零规则」（闸门，误拒）
// 与「0 个决策面单元」（近退化，漏报），脚本驱动的意图还会被 #7 报成 "nothing can be
// evaluated"。本节钉住修正后的口径与**空 / 无用守卫不放水**的两条边界。
describe("纯脚本树：零规则闸 / 近退化 / 纯壳 warning 的同一覆盖口径", () => {
  /** 纯脚本树：全局 / 相位 / 意图局部规则全空，政策面只有脚本步 */
  const scriptOnly = (steps: unknown[], extra: Partial<PlanIntentV2> = {}): GamePlanV2 => {
    const plan = basePlan() as Omit<GamePlanV1, "version">
    return {
      ...plan,
      version: "GamePlanV2",
      rules: [],
      phases: [],
      intents: [{ id: "a", entry_priority: 1, rules: [], script: { steps }, ...extra } as PlanIntentV2],
    }
  }
  /** 无 deck 依赖的合法步（elementalTuning / declareEnd 都不需要 card_def_id）；步 id 用自增序号保持确定性 */
  let stepSeq = 0
  const tuningStep = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    step({ id: `s${stepSeq++}`, then: { action_case: "elementalTuning" }, ...over })
  const endStep = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    step({ id: `s${stepSeq++}`, then: { action_case: "declareEnd" }, ...over })
  const zeroRuleIssues = (r: ReturnType<typeof check>) =>
    r.issues.filter((i) => i.path === "rules" && i.message.includes("zero rules"))

  it("纯脚本树不再被误报零规则：合法脚本驱动 + horizon 收口的意图全清（issue / warning 皆空）", () => {
    const plan = scriptOnly([tuningStep(), endStep()], { horizon: { max: 2 } })
    const r = check(plan)
    expect(zeroRuleIssues(r)).toEqual([])
    expect(r.issues).toEqual([])
    // #7（纯壳）/ #20c（耗尽后纯壳）/ #20a（尾部风险）都不该报：脚本步是本意图的政策面，
    // horizon.max（= 2 = 步数）既能求值也能收口。
    expect(r.warnings).toEqual([])
    expect(r.ok).toBe(true)
  })

  it("空脚本 / 缺 then 的步不放水：零规则闸照旧报（V2 扩展文案）", () => {
    // 空 steps：既是 #14 hard issue，也不构成政策面 ⇒ 零规则闸必须同时报出
    const empty = check(scriptOnly([]))
    expect(empty.ok).toBe(false)
    expect(zeroRuleIssues(empty)[0]?.message)
      .toContain("plan has zero rules across global + phases + intents")
    expect(empty.issues.find((i) => i.path === "intents[0].script.steps")?.message)
      .toContain("must be a non-empty array")
    // 缺 then 的步产不出动作（#16 单独报）⇒ 同样不算政策面
    const noThen = check(scriptOnly([{ reason: "无 then" }]))
    expect(noThen.ok).toBe(false)
    expect(zeroRuleIssues(noThen)).toHaveLength(1)
    expect(noThen.issues.find((i) => i.path === "intents[0].script.steps[0].then")).toBeDefined()
    // 畸形成员（null / 标量）同理
    expect(zeroRuleIssues(check(scriptOnly([null, 5])))).toHaveLength(1)
  })

  it("intents 省略 / 空数组时仍走 V1 那一支文案（V2 计划逐字节兼容）", () => {
    const noIntents = { ...basePlan(), version: "GamePlanV2" as const, rules: [], phases: [] }
    const hit = check(noIntents).issues.find((i) => i.path === "rules")
    expect(hit?.message).toBe("plan has zero rules (100% fallback is not a valid decision tree; output substantive rules)")
  })

  it("off 臂（optionSequences: false）脚本按未知键拒收 ⇒ 不计入零规则闸（控制臂不放水）", () => {
    const r = check(scriptOnly([tuningStep(), endStep()], { horizon: { max: 2 } }), { optionSequences: false })
    expect(r.ok).toBe(false)
    expect(zeroRuleIssues(r)).toHaveLength(1)
    expect(r.issues.find((i) => i.path === "intents[0].script")?.message)
      .toBe("unknown key: script (option sequences are off)")
    // 同臂下 #7 也照旧把该意图当纯壳（脚本被拒收 ⇒ 没有政策面）
    expect(r.warnings.find((w) => w.path === "intents[0]")?.message)
      .toContain("declares horizon/verdicts but has no local rules and no next edge")
  })

  it("#7 不再把脚本驱动的意图报成纯壳；无脚本的纯壳仍照旧报", () => {
    const scriptDriven = check(scriptOnly([tuningStep()], { horizon: { max: 1 } }))
    expect(scriptDriven.warnings.filter((w) => w.path === "intents[0]")).toEqual([])
    // 对照：同一形态去掉脚本 ⇒ #7 仍报（守卫没被改成哑巴）
    const shell = scriptOnly([])
    delete (shell.intents![0] as { script?: unknown }).script
    ;(shell.intents![0] as { horizon?: unknown }).horizon = { max: 2 }
    const hit = check(shell).warnings.find((w) => w.path === "intents[0]")
    expect(hit?.message).toContain("declares horizon/verdicts but has no local rules and no next edge")
    // 文案不再断言「什么都不能求值」（判定在每个决策点都会求值）
    expect(hit?.message).not.toContain("nothing can be evaluated")
    expect(hit?.message).toContain("only observe the global rule chain")
  })

  it("#20c 不因脚本步而放行：脚本不能替代「耗尽后」的接管面（两条判据职责不同）", () => {
    // 纯脚本 + 无判定/无出边/无局部规则 ⇒ #20c 必报（#7 的 hasScriptSteps 只管"有没有政策面"，
    // 不管"脚本耗尽之后还剩什么"——两者刻意分开判）。
    const w = check(scriptOnly([tuningStep(), endStep()])).warnings.find((x) => x.path === "intents[0].script")
    expect(w?.message).toContain("no local rules, no next edge and no verdicts")
    expect(w?.message).toContain("once the script is exhausted (or aborted) nothing can be evaluated")
  })

  it("近退化判据把脚本步算作决策面单元：1 步 ⇒ 报；1 规则 + 1 步 ⇒ 不报", () => {
    const single = check(scriptOnly([tuningStep()], { horizon: { max: 1 } }))
    const nearDeg = single.warnings.find((w) => w.message.includes("near-degenerate decision surface"))
    expect(nearDeg).toBeDefined()
    expect(nearDeg?.message).toContain("only one rule or script step")

    // 局部规则（elementalTuning）+ 脚本步（declareEnd）：两个单元、动作不同 ⇒ 不是近退化
    const mixed = v2WithScript({ steps: [endStep()] }, {
      rules: [{ priority: 1, then: { action_case: "elementalTuning" }, reason: "局部兜底" }] as PlanIntentV2["rules"],
      horizon: { max: 2 },
    })
    expect(check(mixed).warnings.filter((w) => w.message.includes("near-degenerate"))).toEqual([])
  })

  it("近退化判据②：≥2 个单元全部无条件且同一动作 ⇒ 报（规则与脚本步同一判据）", () => {
    // 两个无条件 nearly-identical 步（都是 elementalTuning、都没有 checkpoint）⇒ 无条件同动作
    const sameAction = check(scriptOnly([tuningStep(), tuningStep()], { horizon: { max: 2 } }))
    const msg = sameAction.warnings.find((w) => w.message.includes("near-degenerate"))?.message
    expect(msg).toContain("every rule/script step is unconditional and all of them pick the same action_case")
    // 任一步带 checkpoint ⇒ 不再「全部无条件」⇒ 不报
    const gated = check(scriptOnly([tuningStep({ checkpoint: [{ field: "round", op: ">=", value: 2 }] }), tuningStep()], { horizon: { max: 2 } }))
    expect(gated.warnings.filter((w) => w.message.includes("near-degenerate"))).toEqual([])
  })

  it("#20a 文案是条件式：只断言「每步都落地时」尾部跑不到，并给出可达出路", () => {
    const msgs = warnsAt(v2WithScript({ steps: [tuningStep(), tuningStep(), endStep()] }, { horizon: { max: 2 } }), "intents[0].script.steps")
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toContain("script has 3 steps but horizon.max is 2")
    expect(msgs[0]).toContain("caps the actions consumed while this intent is active")
    expect(msgs[0]).toContain("if every step lands as an action the last 1 step(s) can never run")
    expect(msgs[0]).toContain("this is a warning, not an error")
    expect(msgs[0]).toContain("raise horizon.max to at least 3")
    // 旧文案的确定性断言不再出现（"force-exits before the tail can run" 已误读为必然）
    expect(msgs[0]).not.toContain("force-exits before the tail can run")
    // 非整数 max：动作数是整数、运行时判 `actionsSinceEntry >= max` ⇒ 实际硬顶 = ceil(max)。
    // max=2.5 时有 3 个动作额度 ⇒ 3 步都能落地，不报（否则会输出"最后 0.5 步跑不到"）。
    expect(check(v2WithScript({ steps: [tuningStep(), tuningStep(), endStep()] }, { horizon: { max: 2.5 } })).warnings
      .filter((w) => w.path === "intents[0].script.steps")).toEqual([])
    // max=2.5 + 4 步 ⇒ 实际硬顶 3 ⇒ 最后 1 步跑不到
    const frac = warnsAt(v2WithScript({ steps: [tuningStep(), tuningStep(), tuningStep(), endStep()] }, { horizon: { max: 2.5 } }), "intents[0].script.steps")
    expect(frac[0]).toContain("the last 1 step(s) can never run")
  })

  it("#20d 文案限定在「意图存活期间」重跑（不是字面 forever）", () => {
    const w = check(v2WithScript({ steps: [tuningStep()], after_exhausted: "restart" })).warnings
      .find((x) => x.path === "intents[0].script.after_exhausted")
    expect(w?.message).toContain("wraps around and re-runs for as long as the intent stays active")
    expect(w?.message).toContain("it is the only hard cap")
    expect(w?.message).not.toContain("restarts forever")
  })
})
