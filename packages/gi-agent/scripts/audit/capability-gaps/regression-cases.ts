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
 * 排查线二 B3/B4 的构造计划探针：逐条把回归样例送进 validateGamePlan，打印 issue 列表。
 *
 * 用法：pnpm exec gnx scripts/audit/capability-gaps/regression-cases.ts
 * 覆盖：全体料理数字 target、料理 target 1404 + satied self.active、target 引用字符串、
 * 牌组外 skill_def_id、牌组外 card_def_id、超过任何伤害的 damage_min、普通料理数字 target。
 */

import { CURRENT_VERSION, type DeckConfig, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { validateGamePlan } from "../../../src/runtime/plan-oneshot/validate.js"
import type { GamePlanV1, DecisionRuleV1 } from "../../../src/runtime/plan-oneshot/game-plan-v1.js"

const DECK = "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA"
const version = "v4.8.0" as Version
const data = getData(version)
const deck = DEFAULT_ASSETS_MANAGER.decode(DECK) as DeckConfig
console.log("deck chars", deck.characters, "has 333003", deck.cards.includes(333003), "has 333011", deck.cards.includes(333011), "has 333010", deck.cards.includes(333010))

function makePlan(rules: DecisionRuleV1[]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "probe000001",
    parentPlanId: null,
    createdAt: "2026-10-23T00:00:00.000Z",
    author: "probe",
    context: { deckCode: DECK, opponent: { kind: "mirror" }, gameVersion: version },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
  }
}

/**
 * `expectOk`（可选）= 本轮审计确定下来的**期望结论**：给了就断言 `result.ok` 与之一致，
 * 不一致时把退出码置 1（探针脚本从此可当回归用；不给则只打印）。
 * 2026-10-23（校验缺项批）：`elementalTuning + kills` 的期望从「通过」改为「报错」
 * （CG-L2-04：调和候选的 preview 恒无伤害，`kills === true` 永远不满足）。
 */
function run(label: string, then: DecisionRuleV1["then"], when: DecisionRuleV1["when"] = [], expectOk?: boolean): void {
  const plan = makePlan([{ priority: 1, when, then, reason: label }])
  const result = validateGamePlan(plan, { deck, data, opponentDeck: deck })
  console.log(`\n## ${label}`)
  console.log(`ok=${result.ok} issues=${result.issues.length} warnings=${result.warnings.length}`)
  for (const issue of result.issues) console.log(`  ISSUE ${issue.path}: ${issue.message}`)
  for (const issue of result.warnings) console.log(`  WARN  ${issue.path}: ${issue.message}`)
  if (expectOk !== undefined) {
    console.log(`  EXPECT ok=${expectOk} ⇒ ${result.ok === expectOk ? "MATCH" : "MISMATCH"}`)
    if (result.ok !== expectOk) process.exitCode = 1
  }
}

const satiedActive = [{ field: "self.active.satied", op: "==" as const, value: false }]

run("B3-1a combatFood 333011 numeric target", { action_case: "playCard", card_def_id: 333011, target: 1404 }, satiedActive)
run("B3-1b combatFood 333012 numeric target", { action_case: "playCard", card_def_id: 333012, target: 1404 })
run("B3-2 combatFood 333011 target 1404 + satied self.active", { action_case: "playCard", card_def_id: 333011, target: 1404 }, satiedActive)
run("B3-3 target quoted reference", { action_case: "playCard", card_def_id: 333003, target: "$self.active.defId" as never }, satiedActive)
run("B3-4 skill_def_id not in either deck", { action_case: "useSkill", skill_def_id: 17032 }, [], false)
run("B3-5 card_def_id not in deck", { action_case: "playCard", card_def_id: 333010 })
run("B3-6 damage_min above any possible damage", { action_case: "useSkill", skill_type: "normal_attack", damage_min: 99 })
run("B4 normal food 333003 target 1404 + satied self.active", { action_case: "playCard", card_def_id: 333003, target: 1404 }, satiedActive)
run("B1 action_case unknown", { action_case: "bogus" as never })
run("B1 skill_type unknown", { action_case: "useSkill", skill_type: "bogus" as never })
run("B1 card_tag unknown", { action_case: "playCard", card_tag: "doesnotexist" })
run("B1 require_tag unknown", { action_case: "playCard", require_tag: "doesnotexist" })
run("B1 target numeric not in deck", { action_case: "useSkill", target: 999999 })
run("B1 damage_min infinity", { action_case: "useSkill", damage_min: Number.POSITIVE_INFINITY })
run("B1 allow_effectless on useSkill", { action_case: "useSkill", allow_effectless: true })
run("B1 kill filter on elementalTuning", { action_case: "elementalTuning", kills: true }, [], false)
