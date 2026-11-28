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
 * **引擎层回归**（真实 `Game` + 真实 `@gi-tcg/data`，不读 output/ 大产物、不用 Flash）。
 *
 * 钉住本批修复的两条事实——它们此前被卡面读数读错，而读数错会让**规则**错：
 *
 * 1. 迪希雅 13092（熔铁流狱）的 1 点火伤是**条件段**（`if (已有净焰剑狱)`）：
 *    - 首 E（无领域）⇒ **0 伤害、不挂火**。旧读数把这一段当保底，于是骨架给
 *      `damage_min: 1`，引擎按 `previewDamageVsOpponent < damage_min` 直接判该动作不合格
 *      ⇒ 正常的首 E 被自己的规则拒掉（审计：ramp 不应因 damage_min=1 拒正常首E）。
 *    - 第二次 E（领域已存在）⇒ 1 点火伤 + 火附着。两条分支都必须真的发生过，故这里
 *      用两个独立初始状态分别验证（换人/回合推进与本口径无关，直接给状态更干净）。
 * 2. 荒泷一斗 16051（喧哗屋传说）的 `.do()` 里是 `if/else` **两支**（3 或 2），旧读数把
 *    两段相加得 **5**。引擎层取平放（无「荒泷第一」装备、未触发重击）那一支 ⇒ **2 点**，
 *    与「互斥分支不相加、保底 = min(3,2) = 2」的卡面读数一致。
 */

import { afterEach, describe, expect, it } from "vitest"
import { buildCardFaceTable } from "./card-face-table.js"
import {
  actionPhaseState,
  auraOf,
  ENGINE_FIXTURE_IDS as IDS,
  EngineDriver,
  healthOf,
  myActive,
  oppActive,
} from "./engine-fixture.js"

/** 每个用例自己收尾（`terminate` 让引擎循环退出，避免悬挂） */
const drivers: EngineDriver[] = []
function open(opts: Parameters<typeof actionPhaseState>[0]): EngineDriver {
  const driver = new EngineDriver(actionPhaseState(opts))
  drivers.push(driver)
  driver.start()
  return driver
}

afterEach(() => {
  for (const driver of drivers.splice(0)) driver.terminate()
})

describe("引擎层：迪希雅 13092 的首 E 是条件段（不造成伤害、不挂火）", () => {
  it("首 E（场上没有净焰剑狱）⇒ 对手 HP 不变、无火附着", async () => {
    const driver = open({ myCharacters: [IDS.dehya] })
    const before = healthOf(oppActive(driver))
    await driver.useSkill(IDS.moltenInferno)
    // 等这一次动作结算完（下一个决策点 / 对局收尾，二者任一）
    await driver.whenSettled()

    expect(healthOf(oppActive(driver))).toBe(before)
    expect(auraOf(oppActive(driver))).toBe("none")
    // 技能确实打出去了：净焰剑狱（及它 on-enter 生成的战斗状态）已经上场——
    // 也就是说「0 伤害」不是因为技能没执行，而是因为那段伤害是有条件的
    expect(driver.state.players[0].summons.some((s) => s.definition.id === IDS.fierySanctumField)).toBe(true)
  }, 30_000)

  it("第二次 E（净焰剑狱已在场）⇒ 1 点火伤 + 火附着", async () => {
    const driver = open({ myCharacters: [IDS.dehya], mySummons: [IDS.fierySanctumField] })
    const before = healthOf(oppActive(driver))
    await driver.useSkill(IDS.moltenInferno)
    await driver.whenSettled()

    expect(healthOf(oppActive(driver))).toBe(before - 1)
    expect(auraOf(oppActive(driver))).toBe("pyro")
  }, 30_000)
})

describe("引擎层：荒泷一斗 16051 的互斥分支不相加", () => {
  it("平放普攻 ⇒ 2 点物理伤害（不是 2+3=5）", async () => {
    const driver = open({ myCharacters: [IDS.aratakiItto] })
    const before = healthOf(oppActive(driver))
    await driver.useSkill(IDS.fightClubLegend)
    await driver.whenSettled()

    expect(healthOf(oppActive(driver))).toBe(before - 2)
  }, 30_000)
})

describe("卡面读数与引擎裁决一致（同一批 defId）", () => {
  const table = buildCardFaceTable()
  const upper = (id: number): number | undefined => table.baseDamageSumOf?.(id)
  const guaranteed = (id: number): number | undefined => table.baseDamageGuaranteedOf?.(id)

  it("13092：上界 1、保底 0 —— 保底为 0 正是「首 E 不造成伤害」的静态读数", () => {
    expect(upper(IDS.moltenInferno)).toBe(1)
    expect(guaranteed(IDS.moltenInferno)).toBe(0)
  })

  it("16051：上界 3（互斥取最大）、保底 2 —— 都不是相加的 5", () => {
    expect(upper(IDS.fightClubLegend)).toBe(3)
    expect(guaranteed(IDS.fightClubLegend)).toBe(2)
    // 引擎平放那一支 = 2 = 保底读数
    expect(guaranteed(IDS.fightClubLegend)).toBe(2)
  })
})
