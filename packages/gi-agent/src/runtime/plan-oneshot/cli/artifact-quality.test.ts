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

import { describe, expect, it } from "vitest"
import { assessArtifactQuality, hasPotentiallyExecutableInitialAction } from "./artifact-quality.js"
import type { DecisionRuleV1, GamePlanPhaseV1, GamePlanV1 } from "../game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"

function rule(when: DecisionRuleV1["when"] = []): DecisionRuleV1 {
  return { priority: 1, when, then: { action_case: "useSkill" }, reason: "test" }
}

function plan(rules: DecisionRuleV1[] = [rule()], phases: GamePlanPhaseV1[] = []): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "test",
    parentPlanId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: "DECK", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases,
    rules,
    fallback: { policy: "conservative" },
  }
}

describe("artifact-quality 终止与复核边界", () => {
  it("正常 final 可准入；turncap 即使结构合法也只能诊断", () => {
    expect(assessArtifactQuality({ plan: plan(), terminatedBy: "final" })).toMatchObject({
      status: "final",
      admissible: true,
      diagnosticOnly: false,
    })
    expect(assessArtifactQuality({ plan: plan(), terminatedBy: "turn_cap_draft" })).toMatchObject({
      status: "turncap-salvage",
      admissible: false,
      diagnosticOnly: true,
      scopeComplete: false,
    })
  })

  it("scope incomplete 独立于初始 action 质量阻断", () => {
    expect(assessArtifactQuality({ plan: plan(), scopeComplete: false })).toMatchObject({
      status: "scope-incomplete",
      admissible: false,
      initialActionExecutable: true,
    })
  })

  it("低覆盖只警告，达到阈值不警告，未测量不伪造", () => {
    const low = assessArtifactQuality({ plan: plan(), actionCoverage: 0.1 })
    expect(low).toMatchObject({ admissible: true, lowCoverage: true })
    expect(low.warnings).toHaveLength(1)
    expect(assessArtifactQuality({ plan: plan(), actionCoverage: 0.2 }).lowCoverage).toBe(false)
    expect(assessArtifactQuality({ plan: plan() }).lowCoverage).toBe(false)
  })
})

describe("artifact-quality 初始 action", () => {
  it("global 规则的 round>=3 不算初始可执行", () => {
    const late = plan([rule([{ field: "round", op: ">=", value: 3 }])])
    expect(hasPotentiallyExecutableInitialAction({ plan: late })).toBe(false)
    expect(assessArtifactQuality({ plan: late }).status).toBe("initial-action-unexecutable")
  })

  it("phase 内规则自己的 round>=3 同样不算初始可执行", () => {
    const late = plan([], [{ phaseId: "mid", when: [], rules: [rule([{ field: "round", op: ">=", value: 3 }])] }])
    expect(hasPotentiallyExecutableInitialAction({ plan: late })).toBe(false)
    const latePhase = plan([], [{ phaseId: "mid", when: [{ field: "round", op: ">=", value: 3 }], rules: [rule()] }])
    expect(hasPotentiallyExecutableInitialAction({ plan: latePhase })).toBe(false)
  })

  it("portfolio 的每个路由组合都可利用 General 的初始 action", () => {
    const portfolio = { general: plan(), singles: { mirror: plan([]) } }
    expect(hasPotentiallyExecutableInitialAction({ portfolio })).toBe(true)
    const arrayForm = { general: plan(), singles: [{ label: "mirror", plan: plan([]) }] }
    expect(hasPotentiallyExecutableInitialAction({ portfolio: arrayForm })).toBe(true)
  })

  it("General 与 Single 都只有后期规则时仍拒绝；外部实测可覆盖静态判定", () => {
    const late = plan([rule([{ field: "round", op: ">=", value: 3 }])])
    expect(hasPotentiallyExecutableInitialAction({ portfolio: { general: late, singles: { x: late } } })).toBe(false)
    expect(assessArtifactQuality({ plan: plan([]), initialActionExecutable: true }).admissible).toBe(true)
  })

  it("anyOf 析取组按“存在初始可成立成员”保守判定", () => {
    const onlyLate = plan([rule([{ anyOf: [{ field: "round", op: ">=", value: 3 }] }])])
    expect(hasPotentiallyExecutableInitialAction({ plan: onlyLate })).toBe(false)
    const mixed = plan([rule([{ anyOf: [{ field: "round", op: ">=", value: 3 }, { field: "round", op: "<=", value: 1 }] }])])
    expect(hasPotentiallyExecutableInitialAction({ plan: mixed })).toBe(true)
  })
})

describe("artifact-quality V2 意图与脚本", () => {
  const v2 = (intents: unknown[], rules: DecisionRuleV1[] = []): AnyGamePlanV1V2 => ({
    ...plan(rules),
    version: "GamePlanV2",
    intents,
  }) as unknown as AnyGamePlanV1V2

  const intent = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "intent-a",
    entry_priority: 1,
    rules: [],
    ...extra,
  })

  it("意图内规则的 round>=3 不算初始可执行", () => {
    const planV2 = v2([intent({ rules: [rule([{ field: "round", op: ">=", value: 3 }])] })])
    expect(hasPotentiallyExecutableInitialAction({ plan: planV2 })).toBe(false)
    expect(assessArtifactQuality({ plan: planV2 }).status).toBe("initial-action-unexecutable")
  })

  it("意图 entry_when 为 round>=3 时不进入初始判定", () => {
    const planV2 = v2([intent({ entry_when: [{ field: "round", op: ">=", value: 3 }], rules: [rule()] })])
    expect(hasPotentiallyExecutableInitialAction({ plan: planV2 })).toBe(false)
  })

  it("意图脚本步是候选动作来源：checkpoint 初始可为真才算可执行", () => {
    const early = v2([intent({ script: { steps: [{ then: { action_case: "useSkill" }, reason: "开局" }] } })])
    expect(hasPotentiallyExecutableInitialAction({ plan: early })).toBe(true)
    const lateStep = v2([intent({ script: { steps: [{ checkpoint: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "useSkill" }, reason: "后期" }] } })])
    expect(hasPotentiallyExecutableInitialAction({ plan: lateStep })).toBe(false)
    const declareEndOnly = v2([intent({ script: { steps: [{ then: { action_case: "declareEnd" }, reason: "收尾" }] } })])
    expect(hasPotentiallyExecutableInitialAction({ plan: declareEndOnly })).toBe(false)
  })
})

describe("artifact-quality 近退化：脚本步计入决策面单元（V2 纯脚本树）", () => {
  const v2 = (intents: unknown[], rules: DecisionRuleV1[] = []): AnyGamePlanV1V2 => ({
    ...plan(rules),
    version: "GamePlanV2",
    intents,
  }) as unknown as AnyGamePlanV1V2

  const intent = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "intent-a",
    entry_priority: 1,
    rules: [],
    ...extra,
  })

  const step = (actionCase: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    then: { action_case: actionCase },
    reason: "step",
    ...extra,
  })

  /** 纯脚本树：全局 / 相位 / 意图局部规则全空，政策面只有脚本步（validate 零规则闸已同口径放行） */
  const scriptOnly = (steps: unknown[]): AnyGamePlanV1V2 =>
    v2([intent({ script: { steps } })], [])

  it("单步脚本 ⇒ 1 个决策面单元 ⇒ nearDegenerate；blockNearDegenerate 时状态就是 near-degenerate", () => {
    const single = scriptOnly([step("useSkill")])
    expect(hasPotentiallyExecutableInitialAction({ plan: single })).toBe(true)
    const flagged = assessArtifactQuality({ plan: single })
    expect(flagged.nearDegenerate).toBe(true)
    // 缺省开关 ⇒ 只算标志、不拒准入（历史归档兼容）
    expect(flagged.status).toBe("final")
    expect(flagged.admissible).toBe(true)
    const blocked = assessArtifactQuality({ plan: single, blockNearDegenerate: true })
    expect(blocked.status).toBe("near-degenerate")
    expect(blocked.admissible).toBe(false)
    expect(blocked.diagnosticOnly).toBe(true)
  })

  it("两个动作不同的脚本步 ⇒ 不是近退化（不误伤正常脚本组合）", () => {
    const combo = scriptOnly([step("useSkill"), step("declareEnd")])
    expect(assessArtifactQuality({ plan: combo }).nearDegenerate).toBe(false)
    expect(assessArtifactQuality({ plan: combo, blockNearDegenerate: true }).status).toBe("final")
  })

  it("≥2 个单元但全部无条件且同一动作 ⇒ 近退化（脚本步与规则同一判据）", () => {
    const sameAction = scriptOnly([step("useSkill"), step("useSkill")])
    expect(assessArtifactQuality({ plan: sameAction }).nearDegenerate).toBe(true)
    // 任一步带 checkpoint ⇒ 不再「全部无条件」
    const gated = scriptOnly([step("useSkill"), step("useSkill", { checkpoint: [{ field: "round", op: ">=", value: 2 }] })])
    expect(assessArtifactQuality({ plan: gated }).nearDegenerate).toBe(false)
  })

  it("1 条规则 + 1 个脚本步（动作不同）⇒ 两个单元 ⇒ 不是近退化", () => {
    const mixed = v2([intent({ script: { steps: [step("declareEnd")] } })], [rule()])
    expect(assessArtifactQuality({ plan: mixed }).nearDegenerate).toBe(false)
  })

  it("缺 then 的步不算单元（空 / 无用守卫）：0 个单元时不报近退化，零规则由 validate 判", () => {
    const noThen = v2([intent({ script: { steps: [{ reason: "无 then" }] } })], [])
    expect(assessArtifactQuality({ plan: noThen }).nearDegenerate).toBe(false)
    // 空 steps 同理
    expect(assessArtifactQuality({ plan: scriptOnly([]) }).nearDegenerate).toBe(false)
  })

  it("portfolio 形态：判据逐路由——任一单路由是纯脚本单步 ⇒ 整体近退化", () => {
    // general 用「两条有条件、动作各一」的树（本身不是近退化），把判定逼到 single 路由上
    const rich = (): DecisionRuleV1[] => [
      rule([{ field: "self.hp", op: ">=", value: 1 }]),
      rule([{ field: "dice.total", op: ">=", value: 3 }]),
    ]
    // 对照：single 是有选择面的脚本组合 ⇒ 不报
    const healthy = { general: plan(rich()), singles: { mirror: scriptOnly([step("useSkill"), step("declareEnd")]) } }
    expect(assessArtifactQuality({ portfolio: healthy }).nearDegenerate).toBe(false)
    // single 换成单步脚本 ⇒ 该路由近退化 ⇒ 整体拒
    const singleDegenerate = { general: plan(rich()), singles: { mirror: scriptOnly([step("useSkill")]) } }
    expect(assessArtifactQuality({ portfolio: singleDegenerate }).nearDegenerate).toBe(true)
    // 既有判据不变：general 自己只有 1 条规则（1 个单元）时同样报
    const generalDegenerate = { general: plan([rule()]), singles: { mirror: scriptOnly([step("useSkill"), step("declareEnd")]) } }
    expect(assessArtifactQuality({ portfolio: generalDegenerate }).nearDegenerate).toBe(true)
  })
})
