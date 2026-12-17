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
 * 臂 B（固定机制证据）预设指标集（`docs/character-design-plan.md` §6.1）。
 *
 * 把预先冻结的 `dealtR1`、`hurtR1`、`actHpEndR1`、`diceLeftR1`、`diceUsableR1`
 * 编码为标准 `plan-metric-set/1`（统一走 `evaluatePlanMetric` 与 `metric-report.ts`，
 * 不由 LLM 选择或修改）。
 */

import type { PlanExprLayerKey } from "./expression/types.js"
import {
  PLAN_METRIC_SCHEMA,
  PLAN_METRIC_SET_SCHEMA,
  type PlanMetricDirection,
  type PlanMetricSetV1,
  type PlanMetricV1,
} from "./metric-plan.js"

export const FIXED_R1_MECHANIC_PRESET_ID = "fixed-r1-mechanics-v1" as const

export type FixedR1MechanicEndpoint =
  | "dealtR1"
  | "hurtR1"
  | "actHpEndR1"
  | "diceLeftR1"
  | "diceUsableR1"

export interface FixedMechanicPresetSpec {
  readonly id: string
  readonly endpoint: FixedR1MechanicEndpoint
  readonly direction: PlanMetricDirection
  readonly title: string
  readonly rationale: string
}

/** 方向与 `opening-probe.ts` 预注册表保持一致 */
export const FIXED_R1_MECHANIC_SPECS: readonly FixedMechanicPresetSpec[] = [
  {
    id: "fixed_dealt_r1",
    endpoint: "dealtR1",
    direction: "higher",
    title: "R1 造成伤害",
    rationale: "第 1 回合我方累计造成伤害（opening-probe 主/次级端点之一，方向 higher）",
  },
  {
    id: "fixed_hurt_r1",
    endpoint: "hurtR1",
    direction: "lower",
    title: "R1 承受伤害",
    rationale: "第 1 回合我方累计承受伤害（交锋代价端点，方向 lower）",
  },
  {
    id: "fixed_act_hp_end_r1",
    endpoint: "actHpEndR1",
    direction: "higher",
    title: "R1 回合末出战生命",
    rationale: "第 1 回合末我方出战角色生命（方向 higher）",
  },
  {
    id: "fixed_dice_left_r1",
    endpoint: "diceLeftR1",
    direction: "lower",
    title: "R1 回合末剩余总骰数",
    rationale: "第 1 回合结束时未消耗总骰数（节奏利用率端点，方向 lower）",
  },
  {
    id: "fixed_dice_usable_r1",
    endpoint: "diceUsableR1",
    direction: "higher",
    title: "R1 投掷可用骰数",
    rationale: "第 1 回合投掷阶段可用的有效骰面数（方向 higher）",
  },
] as const

/** 构造臂 B 固定机制指标集（纯函数、确定性、player 可迁移） */
export function createFixedR1MechanicMetricSet(options?: {
  readonly planVersion?: "GamePlanV1" | "GamePlanV2"
  readonly layer?: PlanExprLayerKey
}): PlanMetricSetV1 {
  const planVersion = options?.planVersion ?? "GamePlanV2"
  const layer: PlanExprLayerKey = options?.layer ?? "general"
  const metrics: PlanMetricV1[] = FIXED_R1_MECHANIC_SPECS.map((spec) => ({
    schema: PLAN_METRIC_SCHEMA,
    id: spec.id,
    title: spec.title,
    rationale: spec.rationale,
    planVersion,
    layer,
    checkpoint: { round: 1, at: "round-end" },
    view: "decision-side",
    direction: spec.direction,
    expression: { kind: "mechanic", endpoint: spec.endpoint },
  }))
  return {
    schema: PLAN_METRIC_SET_SCHEMA,
    metrics,
  }
}
