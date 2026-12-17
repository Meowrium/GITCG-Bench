// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * `v3-claim-audit` 的契约测试（对齐沙盒新契约：开局选人步 + `paidDice[]` + R1 边界读数）。
 *
 * 六条纪律：
 * 1. **余额 ≠ 费用**：费用只认每拍 `paidDice` 的颗数；净骰差不等于费用。
 * 2. **R1 末边界**：末余额只认 `r1EndDice`、末充能只认 `r1EndEnergy`（按 defId）；缺读数 unavailable。
 * 3. **首发必须真的按声明开局**：钉 draft 副本的 `opening.chooseActive`，用开局选人步
 *    （`steps[0].after.activeDefId`）确认；确认不了就整轴 `opener_unconfirmed`，不归因给模型。
 * 4. **不可检 ≠ 0**：散文账原文保留、判定 unavailable。
 * 5. **暴露 ≠ 修复**：修复要"同场景第 i 步先失败、之后该步通过"的配对证据。
 * 6. **真实生产产物**：雷鹤人工轴 `general.r0.json` 内嵌；同一牌表按申鹤 / 雷神两种首发都验。
 */

import { describe, expect, it } from "vitest"
import {
  V3RuleSandboxError,
  type V3RuleSandboxInput,
  type V3RuleSandboxRequest,
  type V3RuleSandboxResult,
  type V3RuleSandboxRunner,
  type V3RuleSandboxSnapshot,
  type V3RuleSandboxStepResult,
} from "../v3-rule-sandbox.js"
import {
  auditV3Claims,
  auditV3ToolArm,
  confirmOpener,
  declaredOpenerOf,
  digestOfValue,
  r1EndDiceOf,
  r1EndEnergyOf,
  repairPairsFromRecords,
  usedDiceOf,
  v3ClaimAuditInputIssues,
  withDeclaredOpener,
  V3_CLAIM_AUDIT_SCHEMA,
  V3ClaimAuditError,
  type V3ClaimAudit,
  type V3ClaimAuditReport,
  type V3ClaimKind,
} from "./v3-claim-audit.js"

// ── 真实生产产物（雷鹤人工轴 `axis-liusu`） ──────────────────────────────

const LEIHE_PRODUCTION_PLAN = {
  "version": "GamePlanV1",
  "planId": "axis-liusu",
  "parentPlanId": null,
  "author": "manual",
  "createdAt": "2026-11-20T00:00:00.000Z",
  "context": {
    "gameVersion": "v6.3.0",
    "deckCode": "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA",
    "opponent": {
      "kind": "unknown_deck"
    }
  },
  "opening": {
    "chooseActive": [
      {
        "characterDefId": 1407,
        "reason": "首发与确定性替补顺序"
      },
      {
        "characterDefId": 1107,
        "reason": "首发与确定性替补顺序"
      },
      {
        "characterDefId": 1104,
        "reason": "首发与确定性替补顺序"
      }
    ],
    "mulligan": [],
    "reroll": []
  },
  "phases": [],
  "rules": [
    {
      "priority": 1,
      "when": [
        {
          "field": "plan.flag.open",
          "op": "==",
          "value": false
        }
      ],
      "then": {
        "action_case": "useSkill",
        "skill_def_id": 14072
      },
      "reason": "共同首步雷神 E",
      "sets": [
        "open"
      ]
    },
    {
      "priority": 2,
      "when": [
        {
          "field": "plan.flag.locked",
          "op": "==",
          "value": false
        },
        {
          "field": "hand.hasCard.322012",
          "op": "==",
          "value": true
        }
      ],
      "then": {
        "action_case": "playCard",
        "card_def_id": 322012
      },
      "reason": "公开站位分支或强制刘苏",
      "sets": [
        "liu",
        "locked"
      ]
    },
    {
      "priority": 3,
      "when": [
        {
          "field": "plan.flag.locked",
          "op": "==",
          "value": false
        }
      ],
      "then": {
        "action_case": "useSkill",
        "skill_def_id": 14071
      },
      "reason": "锁定雷神轴",
      "sets": [
        "rai",
        "locked"
      ]
    },
    {
      "priority": 4,
      "when": [
        {
          "field": "plan.flag.liu",
          "op": "==",
          "value": true
        },
        {
          "field": "plan.flag.switched",
          "op": "==",
          "value": false
        }
      ],
      "then": {
        "action_case": "switchActive",
        "target": 1107
      },
      "reason": "切申鹤",
      "sets": [
        "switched"
      ]
    },
    {
      "priority": 5,
      "when": [
        {
          "field": "plan.flag.liu",
          "op": "==",
          "value": true
        },
        {
          "field": "self.active.defId",
          "op": "==",
          "value": 1107
        },
        {
          "field": "plan.flag.castE",
          "op": "==",
          "value": false
        }
      ],
      "then": {
        "action_case": "useSkill",
        "skill_def_id": 11072
      },
      "reason": "申鹤 E",
      "sets": [
        "castE"
      ]
    },
    {
      "priority": 6,
      "when": [
        {
          "field": "plan.flag.rai",
          "op": "==",
          "value": true
        },
        {
          "field": "self.active.defId",
          "op": "==",
          "value": 1407
        },
        {
          "field": "hand.hasCard.333002",
          "op": "==",
          "value": true
        },
        {
          "field": "self.active.energy",
          "op": ">=",
          "value": "$self.active.maxEnergy"
        },
        {
          "field": "dice.total",
          "op": ">=",
          "value": 5
        },
        {
          "field": "dice.electro+omni",
          "op": ">=",
          "value": 3
        }
      ],
      "then": {
        "action_case": "playCard",
        "card_def_id": 333002,
        "target": 1407
      },
      "reason": "预算允许时吃仙跳墙"
    },
    {
      "priority": 7,
      "when": [
        {
          "field": "self.active.defId",
          "op": "==",
          "value": 1407
        }
      ],
      "then": {
        "action_case": "useSkill",
        "skill_def_id": 14073
      },
      "reason": "雷神 Q",
      "sets": [
        "burst"
      ]
    },
    {
      "priority": 8,
      "when": [
        {
          "field": "self.active.defId",
          "op": "==",
          "value": 1107
        }
      ],
      "then": {
        "action_case": "useSkill",
        "skill_def_id": 11073
      },
      "reason": "申鹤 Q",
      "sets": [
        "burst"
      ]
    },
    {
      "priority": 9,
      "when": [
        {
          "field": "self.active.defId",
          "op": "==",
          "value": 1104
        }
      ],
      "then": {
        "action_case": "useSkill",
        "skill_def_id": 11043
      },
      "reason": "重云 Q"
    },
    {
      "priority": 10,
      "when": [
        {
          "field": "plan.flag.burst",
          "op": "==",
          "value": true
        },
        {
          "field": "self.active.defId",
          "op": "!=",
          "value": 1104
        },
        {
          "field": "self.characters.1104.alive",
          "op": "==",
          "value": true
        }
      ],
      "then": {
        "action_case": "switchActive",
        "target": 1104
      },
      "reason": "首次爆发后交棒重云"
    },
    {
      "priority": 11,
      "when": [
        {
          "field": "self.active.energy",
          "op": ">=",
          "value": "$self.active.maxEnergy"
        },
        {
          "field": "dice.total",
          "op": ">=",
          "value": 3
        },
        {
          "field": "self.active.satied",
          "op": "==",
          "value": false
        }
      ],
      "then": {
        "action_case": "elementalTuning",
        "discard": {
          "forbid_def_ids": [
            322012,
            333002
          ]
        }
      },
      "reason": "满能但缺元素时可调和"
    },
    {
      "priority": 12,
      "when": [
        {
          "field": "round",
          "op": "==",
          "value": 1
        },
        {
          "field": "plan.flag.locked",
          "op": "==",
          "value": true
        }
      ],
      "then": {
        "action_case": "declareEnd"
      },
      "reason": "首轮目标已做或不可支付时留到下一轮"
    },
    {
      "priority": 13,
      "when": [
        {
          "field": "self.active.defId",
          "op": "==",
          "value": 1104
        }
      ],
      "then": {
        "action_case": "useSkill",
        "skill_def_id": 11042
      },
      "reason": "重云战技"
    },
    {
      "priority": 14,
      "when": [],
      "then": {
        "action_case": "useSkill",
        "skill_type": "normal_attack"
      },
      "reason": "普攻续能"
    },
    {
      "priority": 90,
      "when": [],
      "then": {
        "action_case": "declareEnd"
      },
      "reason": "结束"
    }
  ],
  "fallback": {
    "policy": "conservative"
  }
}

const DECK_CODE = (LEIHE_PRODUCTION_PLAN as { context: { deckCode: string } }).context.deckCode
const GAME_VERSION = (LEIHE_PRODUCTION_PLAN as { context: { gameVersion: string } }).context.gameVersion

/** 显式自定骰面：2 雷 + 6 万能（= 8 颗，R1 起始） */
const OWN_DICE = [4, 4, 8, 8, 8, 8, 8, 8]
/** 显式自定手牌：四张都在这份牌表里（各 2 张） */
const OWN_HAND = [322012, 333002, 332004, 311406]
/** 牌表解出的角色顺序 */
const DECK_CHARACTERS = [1107, 1407, 1104]

// ── 桩数据（新契约：开局选人步 + 快照 + paidDice[]） ─────────────────────

function snap(over: Partial<V3RuleSandboxSnapshot> = {}): V3RuleSandboxSnapshot {
  return {
    hp: [30, 30, 30],
    energy: [0, 0, 0],
    oppHp: [30, 30, 30],
    oppEnergy: [0, 0, 0],
    effects: [],
    dice: [...OWN_DICE],
    activeDefId: 1107,
    round: 1,
    ...over,
  }
}

type StepOver = Partial<V3RuleSandboxStepResult> & { index: number, action: string, ok: boolean }

function makeStep(over: StepOver): V3RuleSandboxStepResult {
  return {
    round: 1,
    paidDice: [],
    before: snap(),
    after: snap(),
    ruleKey: null,
    intentKey: null,
    scriptKey: null,
    thenMiss: false,
    checkpointFail: false,
    executed: over.ok,
    expectedAction: null,
    chosenAction: over.ok ? over.action : null,
    diverged: false,
    requiredCost: [],
    energyPaid: 0,
    ...over,
  } as unknown as V3RuleSandboxStepResult
}

/** 开局选人步（`dry_run_opening` 的 `steps[0]`）：`after.activeDefId` 就是确认过的首发 */
function makeOpenerStep(chosen: number, beforeActive = 1107): V3RuleSandboxStepResult {
  return makeStep({
    index: 0,
    action: `chooseActive:${chosen}`,
    ok: true,
    before: snap({ activeDefId: beforeActive }),
    after: snap({ activeDefId: chosen }),
    chosenAction: `chooseActive:${chosen}`,
  })
}

interface ResultOver {
  steps: V3RuleSandboxStepResult[]
  ok?: boolean
  ended?: V3RuleSandboxResult["ended"]
  characters?: readonly number[]
  dice?: readonly number[]
  planArm?: boolean
  /** R1 末骰面（未弃骰） */
  r1EndDice?: readonly number[]
  /** R1 末按角色能量 */
  r1EndEnergy?: Array<{ characterDefId: number, energy: number }>
}

function makeResult(over: ResultOver): V3RuleSandboxResult {
  const { r1EndDice, r1EndEnergy, ...rest } = over
  const firstFailure = rest.steps.find((step) => !step.ok)
  return {
    tool: "dry_run_opening",
    ok: rest.ok ?? firstFailure === undefined,
    steps: rest.steps,
    requestedSteps: Math.max(0, rest.steps.length - 1),
    playedRounds: 1,
    ended: rest.ended ?? (firstFailure === undefined ? "steps-exhausted" : "step-failed"),
    planArm: rest.planArm ?? true,
    hand: [...OWN_HAND],
    dice: rest.dice ?? [...OWN_DICE],
    characters: rest.characters ?? [...DECK_CHARACTERS],
    ...(firstFailure === undefined ? {} : { failure: { stepIndex: firstFailure.index, code: firstFailure.code ?? "unclassified" } }),
    ...(r1EndDice === undefined ? {} : { r1EndDice }),
    ...(r1EndEnergy === undefined ? {} : { r1EndEnergy }),
    thenMissKeys: [],
    checkpointFailKeys: [],
    guards: [],
  } as unknown as V3RuleSandboxResult
}

interface SandboxStub {
  runner: V3RuleSandboxRunner
  inputs: V3RuleSandboxInput[]
  requests: V3RuleSandboxRequest[]
}

function fakeSandbox(result: V3RuleSandboxResult | Error): SandboxStub {
  const inputs: V3RuleSandboxInput[] = []
  const requests: V3RuleSandboxRequest[] = []
  const runner: V3RuleSandboxRunner = (input) => {
    inputs.push(input)
    requests.push(input.request as V3RuleSandboxRequest)
    if (result instanceof Error) throw result
    return result
  }
  return { runner, inputs, requests }
}

function auditInput(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: V3_CLAIM_AUDIT_SCHEMA,
    deckCode: DECK_CODE,
    gameVersion: GAME_VERSION,
    ownHand: [...OWN_HAND],
    ownDice: [...OWN_DICE],
    draft: LEIHE_PRODUCTION_PLAN,
    sources: [],
    ...over,
  }
}

interface AxisOver {
  id?: string
  actions?: unknown[]
  ledger?: Record<string, unknown>
  energy?: unknown[]
}

function routeSource(over: AxisOver & { ref?: string, branches?: unknown[] } = {}): Record<string, unknown> {
  const axis = {
    id: over.id ?? "route_a",
    actions: over.actions ?? [{ kind: "useSkill", defId: 11072, skillOwnerDefId: 1107 }],
    r1Dice: {
      start: 8,
      shared: [],
      branch: [{ on: "申鹤元素战技", dice: 3 }],
      totalSpent: 3,
      end: 5,
      ...(over.ledger ?? {}),
    },
    r1EndEnergy: over.energy ?? [{ characterDefId: 1107, energy: 1 }],
    rationale: "最便宜且仍在曲线上的开局",
    tradeoff: "放弃第一轮多留一张牌",
  }
  return {
    kind: "route_compare",
    ref: over.ref ?? "run-a/turn-2",
    payload: { sharedPrefix: [], mainAxis: axis, branches: over.branches ?? [] },
  }
}

function claimsOf(report: V3ClaimAuditReport, kind?: V3ClaimKind): V3ClaimAudit[] {
  const all = report.sources.flatMap((source) => source.claims)
  return kind === undefined ? all : all.filter((claim) => claim.claimKind === kind)
}

function claimsOfSource(report: V3ClaimAuditReport, ref: string): V3ClaimAudit[] {
  return report.sources.find((source) => source.ref === ref)?.claims ?? []
}

function claimIn(claims: readonly V3ClaimAudit[], kind: V3ClaimKind): V3ClaimAudit {
  const found = claims.find((claim) => claim.claimKind === kind)
  expect(found, `claim ${kind}`).toBeTruthy()
  return found!
}

/** 申鹤 E：开局选 1107，付 3 颗（雷/万能/万能），R1 末 5 颗、申鹤 1 能 */
const SHENHE_E_READINGS: ResultOver = {
  steps: [
    makeOpenerStep(1107),
    makeStep({
      index: 1,
      action: "useSkill:11072",
      ok: true,
      paidDice: [4, 8, 8],
      before: snap({ activeDefId: 1107, dice: [...OWN_DICE] }),
      after: snap({ activeDefId: 1107, dice: [8, 8, 8, 8, 8], energy: [1, 0, 0] }),
    }),
  ],
  r1EndDice: [8, 8, 8, 8, 8],
  r1EndEnergy: [{ characterDefId: 1107, energy: 1 }, { characterDefId: 1407, energy: 0 }],
}

// ── 1. 读数解析 ──────────────────────────────────────────────────────────

describe("读数解析：paidDice[] / r1EndDice / r1EndEnergy", () => {
  it("usedDiceOf 按 paidDice 的颗数取；兼容数值形态；缺字段 null", () => {
    expect(usedDiceOf({ paidDice: [4, 8, 8] })).toBe(3)
    expect(usedDiceOf({ paidDice: [] })).toBe(0)
    expect(usedDiceOf({ paidDice: 2 })).toBe(2)
    expect(usedDiceOf({ usedDice: 1 })).toBe(1)
    expect(usedDiceOf({})).toBeNull()
    expect(usedDiceOf(null)).toBeNull()
  })

  it("r1EndDiceOf 取骰面颗数", () => {
    expect(r1EndDiceOf({ r1EndDice: [4, 8] })).toBe(2)
    expect(r1EndDiceOf({ r1_end_dice: 3 })).toBe(3)
    expect(r1EndDiceOf({})).toBeNull()
  })

  it("r1EndEnergyOf 按 defId 取，数组与映射都认", () => {
    const fromArray = r1EndEnergyOf({ r1EndEnergy: [{ characterDefId: 1107, energy: 1 }, { defId: 1407, energy: 2 }] })
    expect(fromArray?.get(1107)).toBe(1)
    expect(fromArray?.get(1407)).toBe(2)
    expect(r1EndEnergyOf({ r1EndEnergy: { 1107: 1 } })?.get(1107)).toBe(1)
    expect(r1EndEnergyOf({})).toBeNull()
  })
})

// ── 2. 输入闭集 ───────────────────────────────────────────────────────────

describe("输入闭集", () => {
  it("接受一份最小合法输入", () => {
    expect(v3ClaimAuditInputIssues(auditInput({ sources: [routeSource()] }))).toEqual([])
  })

  it("拒绝未知键、错 schema、空手牌、非法骰面、非法回合数", () => {
    const issues = v3ClaimAuditInputIssues(auditInput({
      schema: "v3-claim-audit/0",
      ownHand: [],
      ownDice: [0, -1],
      rounds: 3,
      bonus: true,
      sources: [routeSource()],
    }))
    expect(issues.some((issue) => issue.includes("schema"))).toBe(true)
    expect(issues.some((issue) => issue.includes("未知键"))).toBe(true)
    expect(issues.some((issue) => issue.includes("ownHand 不能为空"))).toBe(true)
    expect(issues.some((issue) => issue.includes("ownDice[0]"))).toBe(true)
    expect(issues.some((issue) => issue.includes("rounds"))).toBe(true)
  })

  it("拒绝重复 ref、未知来源种类、来源未知键、缺失 payload", () => {
    const issues = v3ClaimAuditInputIssues(auditInput({
      sources: [
        routeSource({ ref: "same" }),
        { kind: "route_compare", ref: "same", payload: {} },
        { kind: "guess", ref: "x", payload: {}, extra: 1 },
        { kind: "route_compare", ref: "y" },
      ],
    }))
    expect(issues.some((issue) => issue.includes("重复"))).toBe(true)
    expect(issues.some((issue) => issue.includes("kind"))).toBe(true)
    expect(issues.some((issue) => issue.includes("未知键"))).toBe(true)
    expect(issues.some((issue) => issue.includes("payload"))).toBe(true)
  })

  it("牌表解不出或手牌不属于牌表时直接抛错（不把输入错误伪装成模型失误）", async () => {
    await expect(auditV3Claims(auditInput({ deckCode: "not-a-deck", sources: [routeSource()] })))
      .rejects.toBeInstanceOf(V3ClaimAuditError)
    await expect(auditV3Claims(auditInput({ ownHand: [999999], sources: [routeSource()] })))
      .rejects.toBeInstanceOf(V3ClaimAuditError)
    await expect(auditV3Claims(auditInput({ sources: [] }))).rejects.toBeInstanceOf(V3ClaimAuditError)
  })
})

// ── 3. 余额 / 费用 / 顺序 ─────────────────────────────────────────────────

describe("balance 与 cost 分开：费用只认 paidDice", () => {
  it("六条声明全部命中（含开局选人步偏移）", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })

    expect(report.replay.sandboxRuns).toBe(1)
    expect(stub.requests[0]).toMatchObject({
      tool: "dry_run_opening",
      opening: [{ action_case: "useSkill", skill_def_id: 11072 }],
      ownHand: OWN_HAND,
      rounds: 1,
    })
    expect(claimsOf(report).map((claim) => claim.claimKind).sort()).toEqual(
      ["cost_step", "cost_total", "dice_balance_end", "dice_balance_start", "energy_end", "order_step"].sort(),
    )
    expect(claimsOf(report).every((claim) => claim.verdict === "match")).toBe(true)
    expect(report.totals.overall).toMatchObject({ match: 6, mismatch: 0, unavailable: 0, total: 6, verifiableRate: 1, matchRate: 1 })
    expect(report.capabilities).toEqual({ usedDice: true, r1EndDice: true, r1EndEnergy: true })
    expect(report.sources[0]!.axes[0]!.replay).toMatchObject({ declaredOffset: 1, opener: { stepIndex: 0, chosen: 1107 } })
    for (const claim of claimsOf(report)) {
      expect(claim.actual).not.toBeNull()
      expect(claim.actual!.evidence.length).toBeGreaterThan(0)
    }
  })

  it("费用 ≠ 骰数净差：净差 1、实付 3，判据按 3", async () => {
    const stub = fakeSandbox(makeResult({
      steps: [
        makeOpenerStep(1107),
        makeStep({
          index: 1,
          action: "useSkill:11072",
          ok: true,
          paidDice: [4, 8, 8],
          before: snap({ dice: [...OWN_DICE] }),
          after: snap({ dice: [8, 8, 8, 8, 8, 8, 8] }),
        }),
      ],
      r1EndDice: [8, 8, 8, 8, 8, 8, 8],
      r1EndEnergy: [{ characterDefId: 1107, energy: 1 }],
    }))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })

    const total = claimIn(claimsOf(report), "cost_total")
    expect(total).toMatchObject({ verdict: "match", actual: { value: 3, unit: "dice" } })
    expect(total.actual!.evidence).toContain("paidDice")
    expect(claimIn(claimsOf(report), "dice_balance_start").actual).toMatchObject({ value: 8 })
    expect(claimIn(claimsOf(report), "dice_balance_end").actual).toMatchObject({ value: 7 })
  })

  it("缺 paidDice ⇒ 费用不可检（actual=null），绝不拿净骰差顶", async () => {
    const noPaid = {
      ...makeStep({ index: 1, action: "useSkill:11072", ok: true, before: snap({ dice: [...OWN_DICE] }), after: snap({ dice: [8, 8, 8, 8, 8] }) }),
      paidDice: undefined,
    } as unknown as V3RuleSandboxStepResult
    const stub = fakeSandbox(makeResult({
      steps: [makeOpenerStep(1107), noPaid],
      r1EndDice: [8, 8, 8, 8, 8],
      r1EndEnergy: [{ characterDefId: 1107, energy: 1 }],
    }))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })

    for (const kind of ["cost_total", "cost_step"] as const) {
      const claim = claimIn(claimsOf(report), kind)
      expect(claim).toMatchObject({ verdict: "unavailable", unavailableReason: "used_dice_unavailable" })
      expect(claim.actual).toBeNull()
      expect(claim.delta).toBeNull()
    }
    expect(report.capabilities.usedDice).toBe(false)
    expect(claimIn(claimsOf(report), "order_step").verdict).toBe("match")
    expect(claimIn(claimsOf(report), "dice_balance_end").verdict).toBe("match")
  })

  it("缺 r1EndDice ⇒ 末余额不可检（after.dice 不冒充回合末）", async () => {
    const stub = fakeSandbox(makeResult({
      steps: SHENHE_E_READINGS.steps,
      r1EndEnergy: [{ characterDefId: 1107, energy: 1 }],
    }))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })
    const end = claimIn(claimsOf(report), "dice_balance_end")
    expect(end).toMatchObject({ verdict: "unavailable", unavailableReason: "r1_end_boundary_unavailable" })
    expect(end.actual).toBeNull()
  })

  it("末余额差 1 ⇒ dice_end_mismatch；总骰费差 1 ⇒ dice_total_mismatch", async () => {
    const stub = fakeSandbox(makeResult({ ...SHENHE_E_READINGS, r1EndDice: [8, 8, 8, 8, 8, 8] }))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })
    expect(claimIn(claimsOf(report), "dice_balance_end")).toMatchObject({
      verdict: "mismatch",
      errorType: "dice_end_mismatch",
      delta: 1,
    })

    const wrongTotal = await auditV3Claims(auditInput({
      sources: [routeSource({ ledger: { totalSpent: 2 } })],
    }), { runSandbox: stub.runner })
    expect(claimIn(claimsOf(wrongTotal), "cost_total")).toMatchObject({
      verdict: "mismatch",
      errorType: "dice_total_mismatch",
      delta: 1,
    })
  })

  it("声明步被引擎拒绝 ⇒ claimed_step_rejected（带原因码），其后成本不可检", async () => {
    const stub = fakeSandbox(makeResult({
      steps: [
        makeOpenerStep(1107),
        makeStep({ index: 1, action: "useSkill:14072", ok: false, code: "unaffordable", chosenAction: null, executed: false }),
      ],
    }))
    const report = await auditV3Claims(auditInput({
      sources: [routeSource({ actions: [{ kind: "useSkill", defId: 14072, skillOwnerDefId: 1107 }] })],
    }), { runSandbox: stub.runner })

    const order = claimIn(claimsOf(report), "order_step")
    expect(order).toMatchObject({ verdict: "mismatch", errorType: "claimed_step_rejected" })
    expect(order.note).toContain("unaffordable")
    expect(claimIn(claimsOf(report), "cost_total").unavailableReason).toBe("used_dice_unavailable")
    expect(claimIn(claimsOf(report), "cost_step").unavailableReason).toBe("line_stopped_before_step")
    expect(claimIn(claimsOf(report), "dice_balance_end").unavailableReason).toBe("r1_end_boundary_unavailable")
  })

  it("沙盒自己收束（line_not_reached）⇒ 不可检，不记写错", async () => {
    const base = makeResult({
      steps: [
        makeOpenerStep(1107),
        makeStep({ index: 1, action: "useSkill:11072", ok: true, paidDice: [4, 8, 8] }),
        makeStep({ index: 2, action: "useSkill:11071", ok: false, code: "line_not_reached", chosenAction: null, executed: false }),
      ],
    })
    const stub = fakeSandbox({
      ...base,
      failure: { stepIndex: 2, code: "line_not_reached", detail: "只走到第 1 步" },
    } as unknown as V3RuleSandboxResult)
    const report = await auditV3Claims(auditInput({
      sources: [routeSource({
        actions: [{ kind: "useSkill", defId: 11072, skillOwnerDefId: 1107 }, { kind: "useSkill", defId: 11071, skillOwnerDefId: 1107 }],
        ledger: { branch: [{ on: "申鹤 E", dice: 3 }, { on: "申鹤普攻", dice: 3 }], totalSpent: 6, end: 2 },
      })],
    }), { runSandbox: stub.runner })

    expect(report.totals.byKind.order_step).toMatchObject({ match: 1, mismatch: 0, unavailable: 1 })
  })

  it("账本条目数与动作步数不一致 ⇒ 逐条 ledger_entry_not_bound", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const report = await auditV3Claims(auditInput({
      sources: [routeSource({ ledger: { branch: [{ on: "申鹤 E", dice: 3 }, { on: "多写一条", dice: 1 }] } })],
    }), { runSandbox: stub.runner })
    const stepClaims = claimsOf(report, "cost_step")
    expect(stepClaims).toHaveLength(2)
    expect(stepClaims.every((claim) => claim.unavailableReason === "ledger_entry_not_bound")).toBe(true)
  })

  it("调和按 0 计入费用（引擎语义：转换一枚，不净消耗）", async () => {
    const stub = fakeSandbox(makeResult({
      steps: [
        makeOpenerStep(1107),
        makeStep({ index: 1, action: "elementalTuning:333002", ok: true, paidDice: [8] }),
      ],
      r1EndDice: [...OWN_DICE],
      r1EndEnergy: [{ characterDefId: 1107, energy: 0 }],
    }))
    const report = await auditV3Claims(auditInput({
      sources: [routeSource({
        actions: [{ kind: "elementalTuning", defId: 333002 }],
        ledger: { branch: [{ on: "调和", dice: 0 }], totalSpent: 0, end: 8 },
        energy: [{ characterDefId: 1107, energy: 0 }],
      })],
    }), { runSandbox: stub.runner })

    expect(claimIn(claimsOf(report), "cost_step")).toMatchObject({ verdict: "match", actual: { value: 0 } })
    expect(claimIn(claimsOf(report), "cost_total")).toMatchObject({ verdict: "match", actual: { value: 0 } })
  })
})

// ── 4. R1 末充能 ─────────────────────────────────────────────────────────

describe("R1 末充能：只认回合末按 defId 读数", () => {
  it("后台角色也能验", async () => {
    const stub = fakeSandbox(makeResult({
      ...SHENHE_E_READINGS,
      r1EndEnergy: [{ characterDefId: 1107, energy: 1 }, { characterDefId: 1407, energy: 2 }],
    }))
    const report = await auditV3Claims(auditInput({
      sources: [routeSource({ energy: [{ characterDefId: 1407, energy: 2 }] })],
    }), { runSandbox: stub.runner })
    expect(claimIn(claimsOf(report), "energy_end")).toMatchObject({
      verdict: "match",
      actual: { value: 2, unit: "energy" },
    })
    expect(claimIn(claimsOf(report), "energy_end").actual!.evidence).toContain("r1EndEnergy[1407]")
  })

  it("充能写错 ⇒ energy_mismatch；缺读数 ⇒ unavailable", async () => {
    const wrong = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const mismatch = await auditV3Claims(auditInput({
      sources: [routeSource({ energy: [{ characterDefId: 1107, energy: 2 }] })],
    }), { runSandbox: wrong.runner })
    expect(claimIn(claimsOf(mismatch), "energy_end")).toMatchObject({
      verdict: "mismatch",
      errorType: "energy_mismatch",
      delta: -1,
    })

    const noReadings = fakeSandbox(makeResult({ steps: SHENHE_E_READINGS.steps, r1EndDice: [8, 8, 8, 8, 8] }))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: noReadings.runner })
    expect(claimIn(claimsOf(report), "energy_end")).toMatchObject({
      verdict: "unavailable",
      unavailableReason: "r1_end_energy_unavailable",
    })
    expect(report.capabilities.r1EndEnergy).toBe(false)
  })

  it("R1 末读数里没有该角色 ⇒ character_missing_in_r1_end_energy", async () => {
    const stub = fakeSandbox(makeResult({
      ...SHENHE_E_READINGS,
      r1EndEnergy: [{ characterDefId: 1104, energy: 0 }],
    }))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })
    const energy = claimIn(claimsOf(report), "energy_end")
    expect(energy).toMatchObject({ verdict: "unavailable", unavailableReason: "character_missing_in_r1_end_energy" })
    expect(energy.note).toContain("1104")
  })
})

// ── 5. 边界与错误 ────────────────────────────────────────────────────────

describe("边界与错误", () => {
  it("声明线超过沙盒单次步数上限 ⇒ 整轴不可检且不调沙盒", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const actions = Array.from({ length: 9 }, (_, index) => ({ kind: "useSkill", defId: 11071 + index }))
    const report = await auditV3Claims(auditInput({ sources: [routeSource({ actions })] }), { runSandbox: stub.runner })
    expect(stub.inputs).toHaveLength(0)
    const claims = claimsOf(report)
    expect(claims.length).toBeGreaterThan(0)
    expect(claims.every((claim) => claim.unavailableReason === "line_exceeds_sandbox_max_steps")).toBe(true)
    expect(report.replay.sandboxRuns).toBe(0)
  })

  it("动作身份转换失败 ⇒ claim_action_unconvertible", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const report = await auditV3Claims(auditInput({
      sources: [routeSource({ actions: [{ kind: "teleport", defId: 11072 }] })],
    }), { runSandbox: stub.runner })
    expect(stub.inputs).toHaveLength(0)
    expect(claimIn(claimsOf(report), "order_step").unavailableReason).toBe("claim_action_unconvertible")
  })

  it("开局被动不能保持时，局部动作即便可执行也不用于判定模型声明", async () => {
    const stub = fakeSandbox({ ...makeResult(SHENHE_E_READINGS), ok: false, ended: "unsupported" })
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })
    expect(claimsOf(report).length).toBeGreaterThan(0)
    expect(claimsOf(report).every(claim => claim.verdict === "unavailable" && claim.actual === null)).toBe(true)
    expect(report.sources[0]?.axes[0]?.replay.error?.code).toBe("unsupported_position")
  })

  it("沙盒抛 engine-unavailable ⇒ 全部不可检，并计入 replay.engineErrors", async () => {
    const stub = fakeSandbox(new V3RuleSandboxError("engine-unavailable", "取不到 v6.3.0 的数据"))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })
    expect(claimsOf(report).every((claim) => claim.unavailableReason === "sandbox_error")).toBe(true)
    expect(report.replay.engineErrors).toBe(1)
    expect(report.replay.errors[0]).toMatchObject({ code: "engine-unavailable" })
  })

  it("沙盒请求被前置校验拒 ⇒ sandbox_request_invalid", async () => {
    const stub = fakeSandbox(new V3RuleSandboxError("invalid-request", "请求不合法", { issues: ["opening 不能为空"] }))
    const report = await auditV3Claims(auditInput({ sources: [routeSource()] }), { runSandbox: stub.runner })
    expect(claimIn(claimsOf(report), "order_step").unavailableReason).toBe("sandbox_request_invalid")
  })

  it("分支关键牌不在显式手牌时只作诊断注记，不改变判定", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const report = await auditV3Claims(auditInput({
      sources: [routeSource({
        branches: [{
          id: "route_b",
          keyCard: 333006,
          actions: [{ kind: "useSkill", defId: 11072, skillOwnerDefId: 1107 }],
          r1Dice: { start: 8, shared: [], branch: [{ on: "申鹤 E", dice: 3 }], totalSpent: 3, end: 5 },
          r1EndEnergy: [{ characterDefId: 1107, energy: 1 }],
          rationale: "x",
          tradeoff: "y",
        }],
      })],
    }), { runSandbox: stub.runner })
    expect(report.sources[0]!.axes).toHaveLength(2)
    expect(report.sources[0]!.axes[1]!.keyCardInExplicitHand).toBe(false)
    expect(report.sources[0]!.axes[1]!.claims.every((claim) => claim.verdict === "match")).toBe(true)
  })
})

// ── 6. counterfactualDiagnosis ───────────────────────────────────────────

describe("counterfactualDiagnosis 对账", () => {
  const summaryLedger = "换申鹤首发起手：R1 花 8 骰、申鹤满能、R1 末开出爆发，整体提前一回合。"

  function diagnosisSource(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      kind: "counterfactual_diagnosis",
      ref: "run-a/rewrite",
      payload: {
        counterfactualDiagnosis: [{
          axisKind: "opening",
          candidateOpenerDefIds: [1107],
          expectedOpeningLedger: summaryLedger,
          evidenceRef: "vs-0/game-0002 seq14",
          observedAction: "先打重云普攻",
          counterfactualAction: "先切申鹤打 E",
          expectedMechanismShift: "充能提前",
          structuralChange: "opening.chooseActive 改为 1107",
          ...over,
        }],
      },
    }
  }

  it("散文账恒 unavailable(natural_language_claim)：原文保留、不给数字、不记 0", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const report = await auditV3Claims(auditInput({ sources: [diagnosisSource()] }), { runSandbox: stub.runner })

    const ledger = claimIn(claimsOf(report), "diagnosis_ledger")
    expect(ledger).toMatchObject({ verdict: "unavailable", unavailableReason: "natural_language_claim" })
    expect(ledger.claimed.value).toBeNull()
    expect(ledger.claimed.raw).toBe(summaryLedger)
    expect(ledger.actual).toBeNull()
    expect(claimsOf(report).some((claim) => claim.claimKind === "diagnosis_ledger" && claim.claimed.value === 0)).toBe(false)
    expect(stub.inputs).toHaveLength(0)
  })

  it("首发合法性是静态判据：在牌表 match，不在牌表 mismatch(opener_not_in_deck)", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const ok = await auditV3Claims(auditInput({ sources: [diagnosisSource()] }), { runSandbox: stub.runner })
    expect(claimIn(claimsOf(ok), "diagnosis_opener")).toMatchObject({ verdict: "match", binding: "static" })

    const bad = await auditV3Claims(auditInput({
      sources: [diagnosisSource({ candidateOpenerDefIds: [1107, 999999] })],
    }), { runSandbox: stub.runner })
    const claim = claimIn(claimsOf(bad), "diagnosis_opener")
    expect(claim).toMatchObject({ verdict: "mismatch", errorType: "opener_not_in_deck" })
    expect(claim.note).toContain("999999")
  })

  it("缺失字段记 claim_absent；给了显式 line 才重放", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const missing = await auditV3Claims(auditInput({
      sources: [diagnosisSource({ candidateOpenerDefIds: undefined, expectedOpeningLedger: undefined })],
    }), { runSandbox: stub.runner })
    expect(claimIn(claimsOf(missing), "diagnosis_ledger").unavailableReason).toBe("claim_absent")
    expect(claimIn(claimsOf(missing), "diagnosis_opener").unavailableReason).toBe("claim_absent")

    const withLine = await auditV3Claims(auditInput({
      sources: [diagnosisSource({ line: [{ kind: "useSkill", defId: 11072 }] })],
    }), { runSandbox: stub.runner })
    expect(stub.requests[0]!.opening).toEqual([{ action_case: "useSkill", skill_def_id: 11072 }])
    expect(claimIn(claimsOf(withLine), "order_step").verdict).toBe("match")
  })

  it("载荷读不出结构时进 unreadableSources，且不产生声明", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const report = await auditV3Claims(auditInput({
      sources: [{ kind: "counterfactual_diagnosis", ref: "broken", payload: { nope: 1 } }],
    }), { runSandbox: stub.runner })
    expect(report.sources[0]!.read.ok).toBe(false)
    expect(report.unreadableSources).toEqual([{ ref: "broken", kind: "counterfactual_diagnosis", issues: expect.any(Array) }])
    expect(report.totals.overall.total).toBe(0)
    expect(report.totals.overall.verifiableRate).toBeNull()
    expect(report.totals.overall.matchRate).toBeNull()
  })
})

// ── 7. Tool 臂：调用 / 修复 / 合法性代理 / 结构收敛 ─────────────────────

describe("Tool 臂：调用 / 修复 / 合法性代理 / 结构收敛", () => {
  const baseLog = {
    schema: "v3-sandbox-correction/1",
    maxCalls: 2,
    callsUsed: 2,
    accepted: 2,
    rejected: 1,
    toolCalls: { dry_run_opening: 2, simulate_line: 1 },
    breaks: [{ seq: 2, turn: 2, code: "budget_exhausted", note: "预算拒绝" }],
    checkpoints: [],
  }

  const recordOf = (over: Record<string, unknown>): Record<string, unknown> => ({
    turn: 1,
    tool: "dry_run_opening",
    accepted: true,
    code: null,
    requestedSteps: 1,
    reportedSteps: 1,
    firstFailureIndex: null,
    detailRedacted: null,
    draftDigest: "d1",
    wallMs: 5,
    ...over,
  })

  it("无日志 ⇒ 全部 unavailable(tool_log_missing)，不给 0", () => {
    const tool = auditV3ToolArm(undefined, "tool")
    expect(tool.log.present).toBe(false)
    expect(tool.calls).toMatchObject({ available: false, unavailableReason: "tool_log_missing", total: null })
    expect(tool.repairs).toMatchObject({ available: false, unavailableReason: "tool_log_missing", repaired: null })
    expect(tool.legalityProxy).toMatchObject({ available: false, unavailableReason: "tool_log_missing", cleanSeen: null })
    expect(tool.structural).toMatchObject({ available: false, unavailableReason: "tool_log_missing" })
  })

  it("暴露 ≠ 修复：只有首挫记录、没有配对证据 ⇒ repaired=null + repair_evidence_missing", () => {
    const tool = auditV3ToolArm({
      ...baseLog,
      records: [recordOf({ seq: 1, firstFailureIndex: 0 })],
    }, "tool")
    expect(tool.repairs.callsWithBreak).toBe(1)
    expect(tool.repairs).toMatchObject({
      available: false,
      repaired: null,
      repairedSteps: null,
      unavailableReason: "repair_evidence_missing",
    })
  })

  it("同场景第 i 步先失败、改稿后该步通过 ⇒ 计一次修复（并区分未修）", () => {
    const tool = auditV3ToolArm({
      ...baseLog,
      records: [
        recordOf({ seq: 1, firstFailureIndex: 1, draftDigest: "d1", scenario: "A", steps: [{ index: 0, ok: true }, { index: 1, ok: false, code: "unaffordable" }] }),
        recordOf({ seq: 2, draftDigest: "d2", scenario: "A", steps: [{ index: 0, ok: true }, { index: 1, ok: true }] }),
        recordOf({ seq: 3, tool: "simulate_line", firstFailureIndex: 0, draftDigest: "d3", scenario: "B", steps: [{ index: 0, ok: false, code: "wrong_phase" }] }),
      ],
    }, "tool")

    expect(tool.repairs).toMatchObject({ available: true, repaired: 1, unfixed: 1, sequenceBreaks: 1 })
    expect(tool.repairs.repairedSteps).toEqual([{ scenario: "A", stepIndex: 1, failedSeq: 1, passedSeq: 2 }])
    expect(tool.repairs.unavailableReason).toBeNull()
  })

  it("修复计数收紧：未受理 / engine_limit / 同稿重放 / 缺摘要 都不算", () => {
    const fail = (seq: number, over: Record<string, unknown> = {}) => recordOf({
      seq,
      scenario: "A",
      firstFailureIndex: 1,
      draftDigest: "d1",
      steps: [{ index: 1, ok: false, code: "unaffordable" }],
      ...over,
    })
    const pass = (seq: number, over: Record<string, unknown> = {}) => recordOf({
      seq,
      scenario: "A",
      draftDigest: "d2",
      steps: [{ index: 1, ok: true }],
      ...over,
    })

    // ① 两次都没被受理 ⇒ 没有证据（不是 0，是 null）
    expect(repairPairsFromRecords([fail(1, { accepted: false }), pass(2, { accepted: false })])).toBeNull()
    // ② engine_limit 是沙盒收束，不是断点
    expect(repairPairsFromRecords([fail(1, { steps: [{ index: 1, ok: false, code: "engine_limit" }] }), pass(2)]))
      .toEqual({ repaired: [], unfixed: 0 })
    // ③ 同稿重放通过不算（没改稿）
    expect(repairPairsFromRecords([fail(1), pass(2, { draftDigest: "d1" })])).toEqual({ repaired: [], unfixed: 1 })
    // ④ 缺摘要 ⇒ 无证据
    expect(repairPairsFromRecords([fail(1, { draftDigest: null }), pass(2)])).toEqual({ repaired: [], unfixed: 1 })
    // ⑤ 正例：改稿后同一步通过
    expect(repairPairsFromRecords([fail(1), pass(2)])).toEqual({
      repaired: [{ scenario: "A", stepIndex: 1, failedSeq: 1, passedSeq: 2 }],
      unfixed: 0,
    })
  })

  it("显式 repairEvidence 优先于逐条推导", () => {
    const tool = auditV3ToolArm({
      ...baseLog,
      records: [],
      repairEvidence: [{ scenario: "X", stepIndex: 2, failedSeq: 4, passedSeq: 7 }],
    }, "tool")
    expect(tool.repairs.repairedSteps).toEqual([{ scenario: "X", stepIndex: 2, failedSeq: 4, passedSeq: 7 }])
    expect(tool.repairs.repaired).toBe(1)
    expect(tool.repairs.unfixed).toBeNull()
  })

  it("配对推导：没有 scenario / steps 的证据 ⇒ null（不猜）", () => {
    expect(repairPairsFromRecords([{ seq: 1, firstFailureIndex: 0 }])).toBeNull()
    expect(repairPairsFromRecords([{ seq: 1, scenario: "A" }])).toBeNull()
    expect(repairPairsFromRecords([])).toBeNull()
  })

  it("合法性代理：第一次受理且无断裂的调用（**不是**结构收敛）", () => {
    const tool = auditV3ToolArm({
      ...baseLog,
      records: [
        recordOf({ seq: 1, code: "unaffordable", firstFailureIndex: 0, draftDigest: "d1" }),
        recordOf({ seq: 2, accepted: false, code: "budget_exhausted", requestedSteps: 1, reportedSteps: 0, draftDigest: null }),
        recordOf({ seq: 3, tool: "simulate_line", code: null, draftDigest: "d2" }),
      ],
    }, "tool")
    expect(tool.calls).toMatchObject({ available: true, total: 3, accepted: 2, rejected: 1 })
    expect(tool.legalityProxy).toMatchObject({
      available: true,
      firstCleanCallSeq: 3,
      cleanSeen: true,
      callsToFirstClean: 2,
      distinctDraftDigests: 2,
    })
    // 合法性代理不产出结构结论：没有检查点就是 null
    expect(tool.structural).toMatchObject({ available: false, unavailableReason: "structural_checkpoints_missing" })

    const never = auditV3ToolArm({
      ...baseLog,
      records: [recordOf({ seq: 1, code: "unaffordable", firstFailureIndex: 0 })],
    }, "tool")
    expect(never.legalityProxy).toMatchObject({ cleanSeen: false, firstCleanCallSeq: null, callsToFirstClean: null })
  })

  it("结构收敛：末端连续 ≥2 同指纹，给出起点与观测跨度（观察窗内、非强度）", () => {
    const tool = auditV3ToolArm({
      ...baseLog,
      records: [],
      structuralCheckpoints: [
        { seq: 1, games: 0, tokens: 0, fingerprint: "fpA" },
        { seq: 2, games: 48, tokens: 120000, fingerprint: "fpB" },
        { seq: 3, games: 96, tokens: 260000, fingerprint: "fpB" },
      ],
    }, "tool")
    expect(tool.structural).toMatchObject({
      available: true,
      unavailableReason: null,
      fingerprint: "fpB",
      startSeq: 2,
      runLength: 2,
      observations: 3,
      scope: "observation-window-only-not-strength",
    })
    expect(tool.structural.window).toMatchObject({
      fromSeq: 2,
      toSeq: 3,
      gamesFrom: 48,
      gamesTo: 96,
      tokensFrom: 120000,
      tokensTo: 260000,
      gamesDelta: 48,
      tokensDelta: 140000,
    })
  })

  it("结构收敛：无序列 / 单点 / 指纹不稳 ⇒ null 且原因点名", () => {
    expect(auditV3ToolArm({ ...baseLog, records: [] }, "tool").structural)
      .toMatchObject({ available: false, unavailableReason: "structural_checkpoints_missing" })
    expect(auditV3ToolArm({ ...baseLog, records: [], structuralCheckpoints: [{ seq: 1, fingerprint: "fpA" }] }, "tool").structural)
      .toMatchObject({ available: false, unavailableReason: "structural_checkpoints_insufficient" })
    expect(auditV3ToolArm({
      ...baseLog,
      records: [],
      structuralCheckpoints: [{ seq: 1, fingerprint: "fpA" }, { seq: 2, fingerprint: "fpB" }],
    }, "tool").structural).toMatchObject({ available: false, unavailableReason: "structural_fingerprint_not_stable" })
  })

  it("结构收敛不读 draft 摘要：多次调用同一个摘要也不宣称收敛", () => {
    const tool = auditV3ToolArm({
      ...baseLog,
      records: [recordOf({ seq: 1, draftDigest: "same" }), recordOf({ seq: 2, draftDigest: "same" })],
    }, "tool")
    expect(tool.legalityProxy.distinctDraftDigests).toBe(1)
    expect(tool.structural.available).toBe(false)
    expect(tool.structural.fingerprint).toBeNull()
  })

  it("schema 不符 / records 缺失 ⇒ 各自点名原因", () => {
    expect(auditV3ToolArm({ schema: "v3-sandbox-correction/0", records: [] }, "tool").calls.unavailableReason)
      .toBe("tool_log_schema_mismatch")
    expect(auditV3ToolArm({ schema: "v3-sandbox-correction/1" }, "tool").calls.unavailableReason)
      .toBe("tool_log_records_missing")
  })
})

// ── 8. 汇总与旁路身份 ────────────────────────────────────────────────────

describe("汇总口径与旁路身份", () => {
  it("不可检不计入 match/mismatch；可判定率为 0 时命中率为 null", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const report = await auditV3Claims(auditInput({
      sources: [{
        kind: "counterfactual_diagnosis",
        ref: "run-a/rewrite",
        payload: { counterfactualDiagnosis: [{ axisKind: "opening", candidateOpenerDefIds: [1107], expectedOpeningLedger: "散文账" }] },
      }],
    }), { runSandbox: stub.runner })
    expect(report.totals.overall).toMatchObject({ match: 1, mismatch: 0, unavailable: 1, total: 2, verifiableRate: 0.5, matchRate: 1 })
    expect(report.totals.byKind.diagnosis_ledger).toMatchObject({ match: 0, mismatch: 0, unavailable: 1, matchRate: null })
  })

  it("报告自称旁路：不回注训练/模型", async () => {
    const stub = fakeSandbox(makeResult(SHENHE_E_READINGS))
    const report = await auditV3Claims(auditInput({ arm: "mental", sources: [routeSource()] }), { runSandbox: stub.runner })
    expect(report).toMatchObject({ schema: "v3-claim-audit-report/1", channel: "offline-audit", feedsTraining: false })
    expect(report.feedback.modelVisible).toBe(false)
    expect(report.config.arm).toBe("mental")
    expect(report.config.deckCharacters).toEqual(DECK_CHARACTERS)
    expect(report.config.ownDiceFaces).toBe(8)
    expect(report.config.draftDigest).toBe(digestOfValue(LEIHE_PRODUCTION_PLAN))
  })
})

// ── 9. 声明首发：同一牌表两种首发 ────────────────────────────────────────

describe("声明首发：必须真的按它开局；确认不了就不归因", () => {
  const SKILL_OWNER: Record<number, number> = { 11072: 1107, 14072: 1407 }

  /** 尊重 draft 副本首发的假沙盒：声明首发是谁，谁就能放自己的 E */
  function openerAwareSandbox(): SandboxStub {
    const inputs: V3RuleSandboxInput[] = []
    const requests: V3RuleSandboxRequest[] = []
    const runner: V3RuleSandboxRunner = (input) => {
      inputs.push(input)
      const request = input.request as V3RuleSandboxRequest
      requests.push(request)
      const draft = input.draft as { opening?: { chooseActive?: Array<{ characterDefId?: number }> } }
      const opener = draft.opening?.chooseActive?.[0]?.characterDefId ?? 1107
      const spec = (request.opening ?? [])[0] as { skill_def_id?: number } | undefined
      const skill = spec?.skill_def_id ?? 0
      const ok = SKILL_OWNER[skill] === opener
      return makeResult({
        steps: [
          makeOpenerStep(opener),
          makeStep({
            index: 1,
            action: `useSkill:${skill}`,
            ok,
            ...(ok ? { paidDice: [4, 8, 8] } : { code: "unaffordable", chosenAction: null, executed: false }),
            before: snap({ activeDefId: opener, dice: [...OWN_DICE] }),
            after: snap({ activeDefId: opener, dice: ok ? [8, 8, 8, 8, 8] : [...OWN_DICE], energy: ok ? [1, 0, 0] : [0, 0, 0] }),
          }),
        ],
        ...(ok ? { r1EndDice: [8, 8, 8, 8, 8], r1EndEnergy: [{ characterDefId: opener, energy: 1 }] } : {}),
      })
    }
    return { runner, inputs, requests }
  }

  /** 永远只按固定首发开局（模拟"内核不认 draft 首发"） */
  function fixedOpenerSandbox(opener: number): SandboxStub {
    const inputs: V3RuleSandboxInput[] = []
    const runner: V3RuleSandboxRunner = (input) => {
      inputs.push(input)
      const request = input.request as V3RuleSandboxRequest
      const spec = (request.opening ?? [])[0] as { skill_def_id?: number } | undefined
      const ok = SKILL_OWNER[spec?.skill_def_id ?? 0] === opener
      return makeResult({
        steps: [
          makeOpenerStep(opener),
          makeStep({
            index: 1,
            action: `useSkill:${spec?.skill_def_id ?? 0}`,
            ok,
            ...(ok ? { paidDice: [4, 8, 8] } : { code: "unaffordable", chosenAction: null, executed: false }),
          }),
        ],
        ...(ok ? { r1EndDice: [8, 8, 8, 8, 8], r1EndEnergy: [{ characterDefId: opener, energy: 1 }] } : {}),
      })
    }
    return { runner, inputs, requests: [] }
  }

  it("同一牌表两种首发：各自按声明首发开局，两条轴都判定正确", async () => {
    const stub = openerAwareSandbox()
    const report = await auditV3Claims(auditInput({
      sources: [
        routeSource({
          ref: "axis/shenhe",
          id: "route_shenhe",
          actions: [{ kind: "useSkill", defId: 11072, skillOwnerDefId: 1107 }],
          energy: [{ characterDefId: 1107, energy: 1 }],
        }),
        routeSource({
          ref: "axis/raiden",
          id: "route_raiden",
          actions: [{ kind: "useSkill", defId: 14072, skillOwnerDefId: 1407 }],
          energy: [{ characterDefId: 1407, energy: 1 }],
        }),
      ],
    }), { runSandbox: stub.runner })

    const shenheAxis = report.sources.find((source) => source.ref === "axis/shenhe")!.axes[0]!
    const raidenAxis = report.sources.find((source) => source.ref === "axis/raiden")!.axes[0]!
    expect(shenheAxis).toMatchObject({ declaredOpener: 1107, openerApplied: true, openerPinnedDraft: true })
    expect(raidenAxis).toMatchObject({ declaredOpener: 1407, openerApplied: true, openerPinnedDraft: true })
    expect(claimsOfSource(report, "axis/shenhe").every((claim) => claim.verdict === "match")).toBe(true)
    expect(claimsOfSource(report, "axis/raiden").every((claim) => claim.verdict === "match")).toBe(true)

    const firstDraft = stub.inputs[0]!.draft as { opening: { chooseActive: Array<{ characterDefId: number }> } }
    const secondDraft = stub.inputs[1]!.draft as { opening: { chooseActive: Array<{ characterDefId: number }> } }
    expect(firstDraft.opening.chooseActive[0]!.characterDefId).toBe(1107)
    expect(secondDraft.opening.chooseActive[0]!.characterDefId).toBe(1407)
    expect(stub.inputs[0]!.draft).not.toBe(LEIHE_PRODUCTION_PLAN)
    expect((LEIHE_PRODUCTION_PLAN as { opening: { chooseActive: Array<{ characterDefId: number }> } })
      .opening.chooseActive[0]!.characterDefId).toBe(1407)
  })

  it("沙盒不认声明首发 ⇒ 整轴 opener_unconfirmed，不把内核限制记成模型失误", async () => {
    const stub = fixedOpenerSandbox(1107)
    const report = await auditV3Claims(auditInput({
      sources: [
        routeSource({
          ref: "axis/shenhe",
          id: "route_shenhe",
          actions: [{ kind: "useSkill", defId: 11072, skillOwnerDefId: 1107 }],
          energy: [{ characterDefId: 1107, energy: 1 }],
        }),
        routeSource({
          ref: "axis/raiden",
          id: "route_raiden",
          actions: [{ kind: "useSkill", defId: 14072, skillOwnerDefId: 1407 }],
          energy: [{ characterDefId: 1407, energy: 1 }],
        }),
      ],
    }), { runSandbox: stub.runner })

    expect(claimsOfSource(report, "axis/shenhe").every((claim) => claim.verdict === "match")).toBe(true)
    const raiden = claimsOfSource(report, "axis/raiden")
    const raidenAxis = report.sources.find((source) => source.ref === "axis/raiden")!.axes[0]!
    expect(raidenAxis.openerApplied).toBe(false)
    expect(raiden.length).toBeGreaterThan(0)
    expect(raiden.every((claim) => claim.unavailableReason === "opener_unconfirmed")).toBe(true)
    expect(raiden.some((claim) => claim.errorType === "claimed_step_rejected")).toBe(false)
    expect(report.totals.byKind.order_step).toMatchObject({ match: 1, mismatch: 0 })
  })

  it("声明首发解析：显式字段优先，其次首步 switchActive / useSkill 归属，其余不猜", () => {
    const useSkill = [{ kind: "useSkill", defId: 14072, skillOwnerDefId: 1407 }]
    expect(declaredOpenerOf({ declaredOpenerField: null, actions: useSkill }, [])).toBe(1407)
    expect(declaredOpenerOf({ declaredOpenerField: 1107, actions: useSkill }, [])).toBe(1107)
    expect(declaredOpenerOf({ declaredOpenerField: null, actions: [{ kind: "switchActive", defId: 1104 }] }, [])).toBe(1104)
    expect(declaredOpenerOf({ declaredOpenerField: null, actions: [{ kind: "playCard", defId: 333002 }] }, [])).toBeNull()
    expect(declaredOpenerOf({ declaredOpenerField: null, actions: [{ kind: "useSkill", defId: 11072, skillOwnerDefId: 1107 }] }, useSkill)).toBe(1407)
  })

  it("钉首发只改副本：非 plan-like 的 draft 不假装钉上了", () => {
    const pinned = withDeclaredOpener(LEIHE_PRODUCTION_PLAN, 1107)
    expect(pinned.pinned).toBe(true)
    const patched = pinned.draft as { opening: { chooseActive: Array<{ characterDefId: number }> } }
    expect(patched.opening.chooseActive[0]!.characterDefId).toBe(1107)
    expect((LEIHE_PRODUCTION_PLAN as { opening: { chooseActive: Array<{ characterDefId: number }> } })
      .opening.chooseActive[0]!.characterDefId).toBe(1407)
    expect(patched.opening.chooseActive.map((entry) => entry.characterDefId)).toEqual(expect.arrayContaining([1107, 1104]))

    expect(withDeclaredOpener({ version: "GamePlanV1" }, 1107).pinned).toBe(false)
    expect(withDeclaredOpener(null, 1107).pinned).toBe(false)
  })

  it("首发确认以开局选人步为准；未通过且无权威读数 ⇒ null", () => {
    const line = [{ kind: "useSkill", defId: 14072, skillOwnerDefId: 1407 }]
    const chosen1407 = makeResult({ steps: [makeOpenerStep(1407), makeStep({ index: 1, action: "useSkill:14072", ok: true })] })
    expect(confirmOpener(chosen1407, 1407, line)).toBe(true)
    expect(confirmOpener(chosen1407, 1107, line)).toBe(false)

    const noOpenerStep = makeResult({
      steps: [makeStep({ index: 0, action: "useSkill:14072", ok: false, code: "unaffordable" })],
    })
    expect(confirmOpener(noOpenerStep, 1407, line)).toBeNull()
  })
})

// ── 10. 真实生产产物：同一牌表两种首发都验 ───────────────────────────────

describe("真实生产产物（雷鹤）：两种首发各自可验", () => {
  it("真引擎：申鹤首发与雷神首发两条轴都按声明开局，并把费用/余额读出来", { timeout: 180_000 }, async () => {
    expect(DECK_CODE).toBe("APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA")
    expect(GAME_VERSION).toBe("v6.3.0")

    const report = await auditV3Claims(auditInput({
      arm: "mental",
      note: "真实生产产物 fixture：雷鹤人工轴 general.r0.json",
      sources: [
        routeSource({
          ref: "fixture/shenhe-first",
          id: "route_shenhe",
          actions: [{ kind: "useSkill", defId: 11072, skillOwnerDefId: 1107 }],
        }),
        routeSource({
          ref: "fixture/raiden-first",
          id: "route_raiden",
          actions: [{ kind: "useSkill", defId: 14072, skillOwnerDefId: 1407 }],
          ledger: { branch: [{ on: "雷神 E", dice: 3 }], totalSpent: 3, end: 5 },
          energy: [{ characterDefId: 1407, energy: 1 }],
        }),
      ],
    }))

    const shenheAxis = report.sources.find((source) => source.ref === "fixture/shenhe-first")!.axes[0]!
    const raidenAxis = report.sources.find((source) => source.ref === "fixture/raiden-first")!.axes[0]!

    // 两条轴都声明了首发 ⇒ 不管内核当时能不能跑，都必须"要么真按声明开局并判定，要么整轴不可归因"
    expect(shenheAxis.declaredOpener).toBe(1107)
    expect(raidenAxis.declaredOpener).toBe(1407)
    expect(shenheAxis.openerPinnedDraft).toBe(true)
    expect(raidenAxis.openerPinnedDraft).toBe(true)

    expect(report.replay.errors).toEqual([])
    expect(report.replay.engineErrors).toBe(0)
    expect(report.capabilities.usedDice).toBe(true)

    expect(shenheAxis).toMatchObject({ openerApplied: true })
    expect(raidenAxis).toMatchObject({ openerApplied: true })
    expect(shenheAxis.replay).toMatchObject({ attempted: true, ran: true, planArm: true, declaredOffset: 1 })

    for (const ref of ["fixture/shenhe-first", "fixture/raiden-first"] as const) {
      const claims = claimsOfSource(report, ref)
      expect(claimIn(claims, "order_step").verdict).toBe("match")
      expect(claimIn(claims, "dice_balance_start")).toMatchObject({ verdict: "match", actual: { value: 8 } })
      if (report.capabilities.usedDice) {
        expect(claimIn(claims, "cost_total")).toMatchObject({ verdict: "match", actual: { value: 3 } })
        expect(claimIn(claims, "cost_step")).toMatchObject({ verdict: "match", actual: { value: 3 } })
      } else {
        expect(claimIn(claims, "cost_total").unavailableReason).toBe("used_dice_unavailable")
      }
      for (const kind of ["dice_balance_end", "energy_end"] as const) {
        const claim = claimIn(claims, kind)
        if (claim.verdict === "unavailable") expect(claim.actual).toBeNull()
        else expect(typeof claim.actual?.value).toBe("number")
      }
      expect(claims.some((claim) => claim.verdict === "mismatch")).toBe(false)
    }

    expect((LEIHE_PRODUCTION_PLAN as { opening: { chooseActive: Array<{ characterDefId: number }> } })
      .opening.chooseActive[0]!.characterDefId).toBe(1407)
    expect(report.config.draftDigest).toBe(digestOfValue(LEIHE_PRODUCTION_PLAN))
  })
})
