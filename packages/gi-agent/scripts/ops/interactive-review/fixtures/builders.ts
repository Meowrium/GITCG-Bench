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
 * 测试夹具构造器（只被 *.test.ts 使用）。
 *
 * 这里的一切都是**合成**数据：形状按引擎 `exposeState` / `Action` / `PlanTraceEntry` 的
 * 真实结构写，数值用于断言，不复制任何一局实验产物的正文。真实身份的 id
 * （`2e9c81967922` / `c806d796ef42` / `3828fb6a6ec1` / `0aa225aa2e7c`）来自批次臂目录
 * 与两份计划文件的 `planId`，是 P2-8 点名要判的那一组。
 */

import type { ArmPlans } from "../plan-identity.js"
import { armPlansOf, parseArmPath } from "../plan-identity.js"
import type { BuildTickInput } from "../evidence.js"
import type { CodeVersion, OpponentRecord, PlanIdentity } from "../schema.js"

export const ARM_DIR = "output/mixed-batch-drift-t38/arm-c806d796ef42"
export const SIDE0_PLAN_ID = "2e9c81967922"
export const SIDE0_PARENT_ID = "3828fb6a6ec1"
export const SIDE1_PLAN_ID = "c806d796ef42"
export const SIDE1_PARENT_ID = "0aa225aa2e7c"
/** 臂名 = side1 的 planId（真实形态；`armId` 不等于 side0 的 planId） */
export const ARM_ID = SIDE1_PLAN_ID

export const REGISTRY: ArmPlans[] = [
  armPlansOf(
    ARM_DIR,
    {
      planId: SIDE0_PLAN_ID,
      parentPlanId: SIDE0_PARENT_ID,
      deckCode: "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB",
      declaredOpponent: "mirror",
    },
    {
      planId: SIDE1_PLAN_ID,
      parentPlanId: SIDE1_PARENT_ID,
      deckCode: "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cDPAA",
      declaredOpponent: "mirror",
    },
  ),
]

export function planIdentity(side: 0 | 1): PlanIdentity {
  const arm = REGISTRY[0]
  const entry = side === 0 ? arm.side0 : arm.side1
  return {
    path: entry.path,
    planId: entry.planId,
    parentPlanId: entry.parentPlanId,
    armId: parseArmPath(entry.path).armId,
    armDir: parseArmPath(entry.path).armDir,
    side,
    source: arm.source,
    declaredOpponent: entry.declaredOpponent,
    identityChecked: true,
    identityFindings: [],
  }
}

export const OPPONENT_HUMAN: OpponentRecord = {
  side: 1,
  planId: null,
  planPath: null,
  armId: null,
  deckCode: "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cDPAA",
  characterDefIds: [1605, 1201, 1602],
  driver: "human",
  declaredKind: "mirror",
  matchesDeclared: false,
  basis: "deck-endpoint",
}

export const CODE_VERSION: CodeVersion = {
  gitBranch: "v5-temporal-reasoning",
  gitCommit: "d874bf7837433a3cb2a8be616161c247259f4074",
  gitDirty: true,
  gameVersion: "v4.0.0",
  driver: ".scratch/p0-driver.mts",
  driverSha256: "0123456789abcdef",
  traceSignatures: "lean",
  recordedAt: "2026-11-16T12:00:00.000Z",
}

/** 玩家视角 state（p0 视角）：对手骰面/手牌按引擎口径已脱敏 */
export function stateFor(viewSide: 0 | 1, opts: { leakOpponent?: boolean } = {}): Record<string, unknown> {
  const self = {
    activeCharacterId: -500001,
    dice: viewSide === 0 ? [8, 6, 6, 7, 3, 4, 5, 1] : [8, 8, 2],
    handCard: viewSide === 0
      ? [{ id: -1, definitionId: 321001 }, { id: -2, definitionId: 322008 }]
      : [{ id: -9, definitionId: 331601 }],
    character: [
      { definitionId: 2201, health: 9, energy: 2, maxEnergy: 3, defeated: false, aura: 2, entity: [] },
      { definitionId: 1401, health: 4, energy: 0, maxEnergy: 3, defeated: false, aura: 0, entity: [] },
      { definitionId: 2301, health: 10, energy: 1, maxEnergy: 3, defeated: false, aura: 0, entity: [] },
    ],
    summon: [],
    support: [],
    combatStatus: [],
    declaredEnd: false,
  }
  const other = {
    activeCharacterId: -500011,
    dice: [0, 0, 0, 0, 0],
    handCard: [0, 0, 0, 0, 0].map((_, i) => ({ id: -100 - i, definitionId: 0 })),
    character: [
      { definitionId: 1605, health: 8, energy: 2, maxEnergy: 3, defeated: false, aura: 6, entity: [] },
      { definitionId: 1201, health: 10, energy: 0, maxEnergy: 3, defeated: false, aura: 0, entity: [] },
      { definitionId: 1602, health: 9, energy: 0, maxEnergy: 2, defeated: false, aura: 0, entity: [] },
    ],
    summon: [],
    support: [],
    combatStatus: [],
    declaredEnd: false,
  }
  const players = viewSide === 0 ? [self, other] : [other, self]
  if (opts.leakOpponent) {
    const opp = players[1 - viewSide]
    opp.dice = [8, 6, 6, 7, 3]
    opp.handCard = [321001, 322008, 332013, 333002, 321009].map((definitionId, i) => ({ id: -200 - i, definitionId }))
  }
  return {
    phase: 3,
    roundNumber: 4,
    currentTurn: 2,
    players,
    player: players[viewSide],
  }
}

/** pendingRequest 形状（`PbRequest` 的 oneof）：两个 action 候选 */
export function actionRequest(): Record<string, unknown> {
  const action = (actionCase: string, value: Record<string, unknown>, cost: number, damage?: number) => ({
    action: { $case: actionCase, value },
    requiredCost: cost > 0 ? [{ type: 6, count: cost }] : [],
    autoSelectedDice: [6, 6],
    validity: 0,
    isFast: false,
    preview: damage === undefined ? [] : [{ $case: "damage", value: { damage } }],
  })
  return {
    $case: "action",
    value: {
      action: [
        action("useSkill", { skillDefinitionId: 16052, targetIds: [-500011], mainDamageTargetId: -500011 }, 3, 5),
        action("elementalTuning", { removedCardId: -1, targetDice: 8 }, 0),
      ],
    },
  }
}

/** `PlanTraceEntry` 形状（只填本契约读的键） */
export function traceEntry(opts: {
  seq?: number
  priority?: number
  fallbackUsed?: boolean
  diceCount?: number
  handCount?: number
  thenMiss?: string[]
} = {}): Record<string, unknown> {
  const diceCount = opts.diceCount ?? 2
  const handCount = opts.handCount ?? 3
  const priority = opts.priority ?? 23
  const fallbackUsed = opts.fallbackUsed ?? false
  return {
    seq: opts.seq ?? 7,
    stateLogIndex: null,
    notes: [],
    thenMiss: opts.thenMiss ?? ["global:25"],
    sigHash: "9433c7efc86fdc83",
    round: 4,
    turn: 2,
    method: "action",
    phaseId: "action",
    candidateCount: 1,
    matchedRule: fallbackUsed ? null : { scope: "global", priority, reason: "对照组 synthetic reason" },
    fallbackUsed,
    fallbackPolicy: fallbackUsed ? "conservative" : undefined,
    chosen: { actionCase: "useSkill", skillDefId: 16052, mainTargetDefId: -500011, diceSpent: 3 },
    decisionView: {
      viewVersion: 2,
      dice: Array.from({ length: diceCount }, () => 8),
      hand: Array.from({ length: handCount }, (_, i) => 321001 + i),
      opp: { dice: 0, hand: 5 },
      self: [],
      remainingActions: 12,
    },
  }
}

export function tickInput(overrides: Partial<BuildTickInput> = {}): BuildTickInput {
  return {
    session: "synthetic-session",
    game: "synthetic-game",
    tick: 1,
    viewSide: 0,
    status: { pendingMethod: "action", pendingRequest: actionRequest(), round: 4, currentPlayer: 0 },
    state: stateFor(0),
    traceEntry: traceEntry() as unknown as BuildTickInput["traceEntry"],
    plan: planIdentity(0),
    opponent: OPPONENT_HUMAN,
    codeVersion: CODE_VERSION,
    p0MulliganDeviated: false,
    p0MulliganDeviatedSource: "trace-mulligan-matchesRequested",
    at: "2026-11-16T12:00:01.000Z",
    ...overrides,
  }
}

/** 最小计划 JSON：只含自声明约束核对需要的 rules */
export function planJson(): Record<string, unknown> {
  return {
    version: "GamePlanV1",
    planId: SIDE0_PLAN_ID,
    parentPlanId: SIDE0_PARENT_ID,
    context: { deckCode: REGISTRY[0].side0.deckCode, opponent: { kind: "mirror" }, gameVersion: "v4.0.0" },
    rules: [
      {
        priority: 23,
        when: [
          { field: "dice.total", op: ">=", value: 2 },
          { field: "hand.count", op: ">=", value: 2 },
        ],
        then: { action_case: "elementalTuning" },
        reason: "synthetic: 收紧到骰≥2且手牌≥2",
      },
      {
        priority: 25,
        when: [{ field: "opp.threat.lethal", op: "==", value: true }],
        then: { action_case: "switchActive" },
        reason: "synthetic: 不支持字段，约束核对应跳过并点名",
      },
    ],
  }
}
