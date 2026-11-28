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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * 卡面事实表测试：对真实 @gi-tcg/data 源文件的解析断言（费用/HP/伤害/版本覆盖/dynamic）
 * + summon 句柄解析（P2-4 Tier 1：命中/重名冲突/数组形态/跨文件/版本选择）。
 */

import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  attachmentCostModsOf,
  buildCardFaceTable,
  COMMONS_ATTACHMENT_COST_MODS,
  hasCostMods,
  scanCardFaceFacts,
  type CardFaceTable,
} from "./card-face-table.js"

/**
 * 合成数据包目录（句柄解析的分支用例）：`{ 相对路径: 源码 }` → 表建好后删目录。
 * 目录唯一 ⇒ TABLE_CACHE 不会串味。
 */
function withFixtureTable<T>(files: Record<string, string>, fn: (table: CardFaceTable, dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "card-face-table-"))
  try {
    for (const [rel, source] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), source, "utf-8")
    }
    return fn(buildCardFaceTable({ dataSrcDir: dir }), dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it.each([false, true])("keeps JSDoc and numeric-only tables independent (first includeSourceText=%s)", first => {
  withFixtureTable({ "cards/test.ts": `/**
 * @id 333001
 * @name Sample
 * @description
 * Sample rules text.
 */
export const Sample = card(333001).done();` }, (_, dataSrcDir) => {
    const options = { dataSrcDir, gameVersion: "v4.0.0" }
    for (const includeSourceText of [first, !first, first]) {
      const table = buildCardFaceTable({ ...options, includeSourceText })
      const face = table.get(333001)
      expect(face?.defId).toBe(333001)
      expect(face?.sourceText).toEqual(includeSourceText ? { name: "Sample", description: "Sample rules text." } : undefined)
    }
    expect(buildCardFaceTable(options)).toBe(buildCardFaceTable({ ...options, includeSourceText: false }))
  })
})

describe("buildCardFaceTable（真实数据源）", () => {
  const table = buildCardFaceTable()

  it("角色卡面：雷电将军 1407 health(10)/energy(2)/since v3.7.0", () => {
    const raiden = table.get(1407)
    expect(raiden?.kind).toBe("character")
    expect(raiden?.health).toBe(10)
    expect(raiden?.energy).toBe(2)
    expect(raiden?.since).toBe("v3.7.0")
  })

  it("技能卡面：奥义·梦想真说 14073 burst / 3雷+2充能 / 3雷伤", () => {
    const burst = table.get(14073)
    expect(burst?.kind).toBe("skill")
    expect(burst?.skillType).toBe("burst")
    expect(burst?.costs).toEqual([
      { element: "electro", count: 3 },
      { element: "energy", count: 2 },
    ])
    expect(burst?.damage[0]).toEqual({ type: "Electro", value: 3 })
    expect(burst?.dynamic).toBe(false)
  })

  it("角色 → 技能按类型解析（.skills(...) 句柄）", () => {
    expect(table.skillsOf(1407).map((d) => d.defId)).toContain(14073)
    expect(table.skillOfType(1407, "burst")?.defId).toBe(14073)
    expect(table.skillOfType(1407, "normal")?.defId).toBe(14071)
    expect(table.skillOfType(1407, "elemental")?.defId).toBe(14072)
  })

  it("行动牌费用：万千的愿望 214071 = 3雷+2充能", () => {
    const card = table.get(214071)
    expect(card?.kind).toBe("card")
    expect(card?.costs).toEqual([
      { element: "electro", count: 3 },
      { element: "energy", count: 2 },
    ])
  })

  it("版本变体：诺艾尔 1602 latest=12，v5.4.0 旧版覆盖=10，v5.5.0 起=12", () => {
    expect(table.get(1602)?.health).toBe(12)
    expect(buildCardFaceTable({ gameVersion: "v5.4.0" }).get(1602)?.health).toBe(10)
    expect(buildCardFaceTable({ gameVersion: "v5.5.0" }).get(1602)?.health).toBe(12)
  })

  it("since 门：v3.3.0 下看不到 v3.7.0 引入的雷电将军；诺艾尔旧版覆盖 10", () => {
    const old = buildCardFaceTable({ gameVersion: "v3.3.0" })
    expect(old.get(1407)).toBeUndefined()
    expect(old.get(1602)?.health).toBe(10)
  })

  it("动态伤害：积木小人 301028 的 .do 闭包伤害标 dynamic 且无字面量伤害", () => {
    const toy = table.get(301028)
    expect(toy?.kind).toBe("summon")
    expect(toy?.dynamic).toBe(true)
    expect(toy?.damage).toEqual([])
    expect(toy?.heal).toEqual([])
    expect(toy?.usage).toBe(2)
  })

  it("字面量治疗：诸愿百眼之轮 114072 的 .do increaseDamage 标 dynamic", () => {
    const status = table.get(114072)
    expect(status?.kind).toBe("status")
    expect(status?.dynamic).toBe(true)
  })

  it("endPhaseDamage(DamageType.Heal, N) 归入治疗而非伤害", () => {
    const melody = table.get(112011)
    expect(melody?.kind).toBe("summon")
    expect(melody?.damage).toEqual([])
    expect(melody?.heal).toEqual([1])
    expect(melody?.dynamic).toBe(false)
  })

  it("同 id 跨类别：2602 同时是 extension 与若陀龙王（get 取角色）", () => {
    const azhdaha = table.get(2602)
    expect(azhdaha?.kind).toBe("character")
    expect(table.skillsOf(2602).length).toBeGreaterThan(0)
  })

  it("目录不可读时返回空表（不抛错）", () => {
    const empty = buildCardFaceTable({ dataSrcDir: "D:/definitely/not/a/real/dir" })
    expect(empty.size).toBe(0)
    expect(empty.get(1407)).toBeUndefined()
    expect(empty.baseDamageOf(14073)).toBeUndefined()
    expect(empty.effectOf(1407)).toBeUndefined()
  })

  // ── P3 D-c：效果类别静态扫描（铺场前提从「卡面 kind」改到「效果」）────────
  it("effectOf：支援牌 322008 生成 support（.support(...) 的标签一并扫出）", () => {
    const e = table.effectOf(322008)
    expect(e?.kind).toBe("card")
    expect(e?.creates).toEqual(["support"])
    expect(e?.tags).toContain("ally")
  })

  it("effectOf：武器牌 311303 生成 attachment（.weapon(\"claymore\") 的 weapon+claymore 标签）", () => {
    const e = table.effectOf(311303)
    expect(e?.creates).toEqual(["attachment"])
    expect(e?.tags).toEqual(expect.arrayContaining(["weapon", "claymore"]))
  })

  it("effectOf：召唤物行动牌 321034 生成 summon 且句柄名可读（.do 闭包内的 c.summon(Handle)）", () => {
    const e = table.effectOf(321034)
    expect(e?.creates).toContain("summon")
    expect(e?.summonHandles).toContain("TideTurningSacredLord")
  })

  it("effectOf：食物牌 333003 的隐含 food 标签（.food() 不带字符串字面量）+ 打出后生成 status", () => {
    expect(table.effectOf(333003)?.tags).toContain("food")
    expect(table.effectOf(333003)?.creates).toEqual(["status"])
  })

  it("effectOf：无效果的普通行动牌 = creates 空数组（「查到了、确实没有」与「查不到」可分）", () => {
    expect(table.effectOf(332004)?.creates).toEqual([])
    expect(table.effectOf(99999999)).toBeUndefined()
  })

  it("effectOf 与 get 同源：每个 defId 返回的 kind/效果 = 卡面定义上的同名字段", () => {
    const def = table.get(322008)!
    expect(table.effectOf(322008)).toEqual({ defId: 322008, kind: def.kind, creates: def.creates, tags: def.tags, summonHandles: def.summonHandles })
  })
})

describe("费用修正证据扫描（c1，2026-09-19 P2）", () => {
  const table = buildCardFaceTable()

  it("deducts：蒂玛乌斯 322003 在 .do() 闭包内 e.deductAllCost()（宽松匹配）", () => {
    const cm = table.costModsOf?.(322003)
    expect(cm?.deducts).toBe(true)
    // 支援牌自身不构造附着（attaches 只是「证据标志」之一，逐项判定）
    expect(cm?.attaches).toBe(false)
    expect(cm?.effectless).toBe(false)
  })

  it("deducts：旧时庭园 330001 的链级 .deductOmniCost(2)", () => {
    expect(table.costModsOf?.(330001)?.deducts).toBe(true)
  })

  it("attaches：汐印石 321036 的 c.attachCostIncrease + c.attach(NoTuningAllowed)（闭包内）", () => {
    const cm = table.costModsOf?.(321036)
    expect(cm?.attaches).toBe(true)
    expect(cm?.deducts).toBe(false)
    expect(cm?.effectless).toBe(false)
  })

  it("attaches：裁定之时生成的战斗状态 300003（闭包内 c.attach(IneffectiveWhenPlayed, …)）", () => {
    expect(table.costModsOf?.(300003)?.attaches).toBe(true)
  })

  it("effectless：严格禁令 301018 的 .tags(\"eventEffectless\")", () => {
    const cm = table.costModsOf?.(301018)
    expect(cm?.effectless).toBe(true)
    expect(cm?.deducts).toBe(false)
  })

  it("effectless：.makeEffectless() 合成样例（真实数据里只有 commons 的附着 208 用它）", () => {
    withFixtureTable({
      "cards/a.ts": "export const Eff = card(9100)\n  .do(() => {})\n  .makeEffectless()\n  .done()\n",
    }, (t) => {
      expect(t.costModsOf?.(9100)?.effectless).toBe(true)
      expect(t.costModsOf?.(9100)?.deducts).toBe(false)
    })
  })

  it("三标志全假 ⇒ 不写 costMods 键；costModsOf 仍可用三假对象回答「查到了、无证据」", () => {
    expect(table.get(332004)?.costMods).toBeUndefined()
    expect(table.costModsOf?.(332004)).toEqual({ deducts: false, attaches: false, effectless: false })
    // 未知 defId → undefined（「查不到」与「无证据」可分）
    expect(table.costModsOf?.(99999999)).toBeUndefined()
    expect(hasCostMods(table.costModsOf?.(332004))).toBe(false)
    expect(hasCostMods(table.costModsOf?.(322003))).toBe(true)
    expect(hasCostMods(undefined)).toBe(false)
  })

  it("已知边界：裁定之时 330006 自身块内无标识符（无效化由它生成的 300003 承担）", () => {
    expect(table.costModsOf?.(330006)).toEqual({ deducts: false, attaches: false, effectless: false })
  })

  it("commons 附着词表：201/202/204/206/207/208 的修正归属（单一事实源 commons.ts:181-279）", () => {
    expect(COMMONS_ATTACHMENT_COST_MODS.size).toBe(6)
    expect(attachmentCostModsOf(201)).toEqual({ deducts: false, attaches: true, effectless: false })
    expect(attachmentCostModsOf(202)).toEqual({ deducts: true, attaches: true, effectless: false })
    expect(attachmentCostModsOf(204)).toEqual({ deducts: false, attaches: true, effectless: false })
    expect(attachmentCostModsOf(206)).toEqual({ deducts: true, attaches: true, effectless: false })
    expect(attachmentCostModsOf(207)).toEqual({ deducts: false, attaches: true, effectless: false })
    expect(attachmentCostModsOf(208)).toEqual({ deducts: false, attaches: true, effectless: true })
    // 203 = 护盾（combatStatus，不是手牌附着修正）→ 未收录
    expect(attachmentCostModsOf(203)).toBeUndefined()
    expect(attachmentCostModsOf(999)).toBeUndefined()
  })

  it("两证据面分工：卡面块内扫描 vs commons 附着 defId 小表（同一 defId 可两读，消费方按用途取）", () => {
    // 块内扫描读的是「调用形态」，commons 的通用附着写的是定义自身语义的 DSL：
    // - 202 块内有 `.deductCost(` ⇒ 扫描 deducts；但「它是手牌附着词表成员」只有小表知道
    expect(table.costModsOf?.(202)).toEqual({ deducts: true, attaches: false, effectless: false })
    expect(attachmentCostModsOf(202)).toEqual({ deducts: true, attaches: true, effectless: false })
    // - 201/204 块内既无 deduct 也无 attach 标识符 ⇒ 扫描无证据；小表给出附着归属
    expect(table.costModsOf?.(201)).toEqual({ deducts: false, attaches: false, effectless: false })
    expect(attachmentCostModsOf(201)?.attaches).toBe(true)
    expect(table.costModsOf?.(204)).toEqual({ deducts: false, attaches: false, effectless: false })
    expect(attachmentCostModsOf(204)?.attaches).toBe(true)
    // - 206 块内是 .changeCostType(...)（费型改写）⇒ 扫描无 deducts；小表按「费型放宽」记 deducts
    expect(table.costModsOf?.(206)?.deducts).toBe(false)
    expect(attachmentCostModsOf(206)?.deducts).toBe(true)
    // - 208 两个面一致（块内 .makeEffectless() + 定义名 IneffectiveWhenPlayed）
    expect(table.costModsOf?.(208)).toEqual({ deducts: false, attaches: true, effectless: true })
    expect(attachmentCostModsOf(208)).toEqual(table.costModsOf?.(208))
    // 非 commons 附着 defId 不进小表（用卡面扫描面）
    expect(attachmentCostModsOf(321037)).toBeUndefined()
    expect(table.costModsOf?.(321037)?.attaches).toBe(true)
  })

  it("目录不可读的空表：costModsOf 同样退化（不抛错）", () => {
    const empty = buildCardFaceTable({ dataSrcDir: "D:/definitely/not/a/real/dir" })
    expect(empty.costModsOf?.(322003)).toBeUndefined()
  })
})

describe("summon 句柄解析（P2-4 Tier 1）", () => {
  const table = buildCardFaceTable()

  it("真实数据：技能 14012 的两个句柄各自解析到同文件 const（不是 defId 的名字 → defId）", () => {
    expect(table.resolveSummonHandles?.(14012)).toEqual([
      { handle: "Oz01", defId: 114012 },
      { handle: "Oz", defId: 114011 },
    ])
    // 输入必须是召唤物 defId：14012 是技能 ⇒ undefined
    expect(table.summonFaceOf?.(14012)).toBeUndefined()
  })

  it("真实数据：召唤物卡面（奥兹 114011 = endPhaseDamage 1 雷 · usage 2）", () => {
    const oz = table.summonFaceOf?.(114011)
    expect(oz?.kind).toBe("summon")
    expect(oz?.damage).toEqual([{ type: "Electro", value: 1, endPhase: true }])
    expect(oz?.usage).toBe(2)
  })

  it("真实数据：普通 .damage(...) 不写 endPhase 键（114012 = 结束阶段 1 + 响应式 2）", () => {
    expect(table.summonFaceOf?.(114012)?.damage).toEqual([
      { type: "Electro", value: 1, endPhase: true },
      { type: "Electro", value: 2 },
    ])
  })

  it("真实数据：卡牌 321034 的句柄解析（.do() 闭包内的 c.summon(Handle)）", () => {
    expect(table.resolveSummonHandles?.(321034)).toEqual([{ handle: "TideTurningSacredLord", defId: 301041 }])
    // 两段字面量伤害来自 .on(\"endPhase\")/.on(\"selfDispose\") ⇒ 均非 endPhaseDamage
    expect(table.summonFaceOf?.(301041)?.damage).toEqual([
      { type: "Piercing", value: 2 },
      { type: "Piercing", value: 5 },
    ])
  })

  it("闭包内变量不是句柄：c.summon(target as SummonHandle) ⇒ 保留条目不猜 defId", () => {
    expect(table.resolveSummonHandles?.(22012)).toEqual([{ handle: "target" }])
  })

  it("无句柄 / 未知 defId ⇒ 空数组（消费方按查不到退化）", () => {
    expect(table.resolveSummonHandles?.(14011)).toEqual([])
    expect(table.resolveSummonHandles?.(99999999)).toEqual([])
    expect(table.summonFaceOf?.(99999999)).toBeUndefined()
  })

  it("目录不可读的空表：句柄访问器同样退化（不抛错）", () => {
    const empty = buildCardFaceTable({ dataSrcDir: "D:/definitely/not/a/real/dir" })
    expect(empty.resolveSummonHandles?.(14012)).toEqual([])
    expect(empty.summonFaceOf?.(114011)).toBeUndefined()
  })

  // ── 合成数据包：解析分支（真实数据里没有重名/数组形态）──────────────────
  const card = (id: number, handle: string): string =>
    `export const C${id} = card(${id})\n  .do((c) => {\n    c.summon(${handle});\n  })\n  .done()\n`

  it("跨文件共享句柄（commons.ts 一类）经全局唯一符号解析", () => {
    withFixtureTable({
      "commons.ts": "export const Shared = summon(9001)\n  .damage(DamageType.Pyro, 2)\n  .done()\n",
      "cards/a.ts": card(9002, "Shared"),
    }, (t) => {
      expect(t.resolveSummonHandles?.(9002)).toEqual([{ handle: "Shared", defId: 9001 }])
      expect(t.summonFaceOf?.(9001)?.damage).toEqual([{ type: "Pyro", value: 2 }])
    })
  })

  it("重名冲突（不同 defId）⇒ 弃键：同文件与跨文件两条路径都退化", () => {
    withFixtureTable({
      "cards/dup.ts":
        "export const Dup = summon(9001)\n  .done()\nexport const Dup = summon(9002)\n  .done()\n" + card(9003, "Dup"),
      "cards/x.ts": "export const Cross = summon(9004)\n  .done()\n",
      "cards/y.ts": "export const Cross = summon(9005)\n  .done()\n",
      // 消费方在第三个文件：跨文件（全局）唯一性不成立 ⇒ 该名不解析（同文件优先不受影响）
      "cards/z.ts": card(9006, "Cross"),
      // 同文件的消费方仍按本文件符号解析（文件局部表未被跨文件冲突污染）
      "cards/w.ts": "export const Cross = summon(9007)\n  .done()\n" + card(9008, "Cross"),
    }, (t) => {
      expect(t.resolveSummonHandles?.(9003)).toEqual([{ handle: "Dup" }])
      expect(t.resolveSummonHandles?.(9006)).toEqual([{ handle: "Cross" }])
      expect(t.resolveSummonHandles?.(9008)).toEqual([{ handle: "Cross", defId: 9007 }])
    })
  })

  it("非 summon 定义不参与句柄表：同名 card 定义不遮蔽 summon 句柄", () => {
    withFixtureTable({
      "cards/a.ts": "export const Same = card(9007)\n  .done()\n",
      "cards/b.ts": "export const Same = summon(9008)\n  .damage(DamageType.Cryo, 1)\n  .done()\n",
      "cards/c.ts": card(9009, "Same"),
    }, (t) => {
      expect(t.resolveSummonHandles?.(9009)).toEqual([{ handle: "Same", defId: 9008 }])
    })
  })

  it("数组解构形态（const [X] = summon(…)）不进句柄表", () => {
    withFixtureTable({
      "cards/a.ts": "export const [Arr] = summon(9010)\n  .done()\n",
      "cards/b.ts": card(9011, "Arr"),
    }, (t) => {
      expect(t.resolveSummonHandles?.(9011)).toEqual([{ handle: "Arr" }])
    })
  })

  it("版本选择与 get 同口径：旧版覆盖（.until）下的召唤物卡面按版本取", () => {
    withFixtureTable({
      "cards/a.ts": "export const S = summon(9012)\n  .since(\"v3.3.0\")\n  .damage(DamageType.Physical, 1)\n  .done()\n",
      "old_versions/v3.5.0.ts":
        "export const SOld = summon(9012)\n  .since(\"v3.3.0\")\n  .until(\"v3.5.0\")\n  .damage(DamageType.Physical, 2)\n  .done()\n",
    }, (t, dir) => {
      expect(t.summonFaceOf?.(9012)?.damage).toEqual([{ type: "Physical", value: 1 }])
      const old = buildCardFaceTable({ dataSrcDir: dir, gameVersion: "v3.4.0" })
      expect(old.summonFaceOf?.(9012)?.damage).toEqual([{ type: "Physical", value: 2 }])
    })
  })
})

// ── P0-2 卡面事实扫描（抽牌/检索/产骰/定骰/充能/增伤/减伤/护盾/变形）────────────
describe("卡面事实扫描（P0-2，2026-09-19）", () => {
  const table = buildCardFaceTable()

  it("draws/tutorTag：运筹帷幄 332004 抽 2；蒂玛乌斯 322003 检索 artifact", () => {
    expect(table.get(332004)?.draws).toBe(2)
    expect(table.get(332004)?.tutorTag).toBeUndefined()
    // `.drawCards(1, { withTag: "artifact" })`：数量与标签同源
    expect(table.get(322003)?.draws).toBe(1)
    expect(table.get(322003)?.tutorTag).toBe("artifact")
  })

  it("产骰/充能：本大爷还没有输！332005 generateDice(Omni,1) + gainEnergy(1)（均在链级）", () => {
    const d = table.get(332005)
    expect(d?.producesDice).toBe(1)
    expect(d?.grantsEnergy).toBe(1)
    // 产骰不是「定骰/改骰」：三布尔都不落
    expect(d?.fixesDice).toBeUndefined()
    expect(d?.convertsDice).toBeUndefined()
    expect(d?.absorbsDice).toBeUndefined()
  })

  it("定骰只记布尔：冰风迷途的勇士 312102 fixDice(DiceType.Cryo, 2)", () => {
    const d = table.get(312102)
    expect(d?.fixesDice).toBe(true)
    expect(d?.producesDice).toBeUndefined()
  })

  it("护盾值：玉璋护盾 116032=2 / 重嶂不移 301201=2 / 龙伙伴的声援！301307=3", () => {
    expect(table.get(116032)?.shieldPoints).toBe(2)
    expect(table.get(301201)?.shieldPoints).toBe(2)
    expect(table.get(301307)?.shieldPoints).toBe(3)
  })

  it("减伤幅度：莲花酥 333003 的 .decreaseDamage(3)", () => {
    expect(table.get(333003)?.reducesDamageTaken).toBe(3)
  })

  it("增伤幅度取上界：狼的末路 311303 的 3/1 条件分支 ⇒ 3（不虚构、不只取首个）", () => {
    expect(table.get(311303)?.bonusDamage).toBe(3)
  })

  it("造牌入手：沉玉谷 321032 的 .createHandCard(ChenyuBrew) ⇒ 布尔", () => {
    expect(table.get(321032)?.createsHandCard).toBe(true)
  })

  it("改骰/吸骰只记布尔：StageTepetl 321023 convertDice / Vanarana 321011 absorbDice", () => {
    expect(table.get(321023)?.convertsDice).toBe(true)
    expect(table.get(321011)?.absorbsDice).toBe(true)
  })

  it("耗能：旧日鏖战 330008 的闭包内 .loseEnergy(1)", () => {
    expect(table.get(330008)?.drainsEnergy).toBe(1)
  })

  it("变形：炽炎醒燃 21025 transformDefinition(\"@master\", 跨文件符号) ⇒ transforms + transformsTo=[6301]", () => {
    const d = table.get(21025)
    expect(d?.transforms).toBe(true)
    expect(d?.transformsTo).toEqual([6301])
  })

  it("非字面量跳过：飞叶迥斜 332046 的 drawCards(4 - handsLength) 不计，只取 drawCards(1)", () => {
    expect(table.get(332046)?.draws).toBe(1)
  })

  it("稀疏落键：无新特性的 214071 不带任何新键（旧形状逐字节可比）", () => {
    const d = table.get(214071)!
    for (const key of [
      "draws", "tutorTag", "createsHandCard", "producesDice", "fixesDice", "convertsDice",
      "absorbsDice", "grantsEnergy", "drainsEnergy", "bonusDamage", "reducesDamageTaken",
      "shieldPoints", "transforms", "transformsTo",
    ]) {
      expect(d).not.toHaveProperty(key)
    }
  })

  it("defIdByName：JSDoc @name 反查（唯一名命中；歧义名/未知名/类别不符弃键）", () => {
    expect(table.defIdByName?.("运筹帷幄")).toBe(332004)
    expect(table.defIdByName?.("天蛇船")).toBe(321034)
    expect(table.defIdByName?.("天蛇船", ["card"])).toBe(321034)
    expect(table.defIdByName?.("回天的圣主", ["summon"])).toBe(301041)
    // 类别不符 ⇒ 不解析（实体段不会拿到卡牌 defId，反之亦然）
    expect(table.defIdByName?.("天蛇船", ["summon", "status", "combatStatus", "attachment", "extension"])).toBeUndefined()
    expect(table.defIdByName?.("回天的圣主", ["card"])).toBeUndefined()
    // deck-context 侧会去「」，本表同口径
    expect(table.defIdByName?.("「运筹帷幄」")).toBe(332004)
    // 同名同类别不同 defId ⇒ 弃键（114011/114012 两个「奥兹」；11 个「夜魂加持」status）
    expect(table.defIdByName?.("奥兹", ["summon"])).toBeUndefined()
    expect(table.defIdByName?.("奥兹")).toBeUndefined()
    expect(table.defIdByName?.("夜魂加持", ["status"])).toBeUndefined()
    expect(table.defIdByName?.("这个定义不存在")).toBeUndefined()
  })

  it("空表退化：defIdByName 不抛错", () => {
    const empty = buildCardFaceTable({ dataSrcDir: "D:/definitely/not/a/real/dir" })
    expect(empty.defIdByName?.("运筹帷幄")).toBeUndefined()
  })
})

// ── P0-2 扫描分支（合成块：真实数据里没有的形态）──────────────────────────
describe("scanCardFaceFacts（合成块分支）", () => {
  it("非字面量一律跳过：表达式/变量/无参缺省都不落键", () => {
    const facts = scanCardFaceFacts([
      "card(9001)",
      "  .do((c) => {",
      "    c.drawCards(4 - handsLength);",
      "    c.drawCards(c.self);",
      "    c.generateDice(c.self.master.element(), count);",
      "    e.increaseDamage(bubbleCount);",
      "    ch.loseEnergy();",
      "    c.createHandCard(cardDefId);",
      "  })",
      "  .done()",
    ].join("\n"))
    expect(facts.draws).toBeUndefined()
    expect(facts.producesDice).toBeUndefined()
    expect(facts.bonusDamage).toBeUndefined()
    expect(facts.drainsEnergy).toBeUndefined()
    // 无参调用仍算「出现了」（只记布尔的那几个）
    expect(facts.createsHandCard).toBe(true)
  })

  it("多字面量取最大：条件分支的增伤/产骰/抽牌", () => {
    const facts = scanCardFaceFacts([
      "card(9002)",
      "  .do((c, e) => {",
      "    if (x) { e.increaseDamage(2); c.drawCards(1); }",
      "    else { e.increaseDamage(3); c.drawCards(2); }",
      "    c.generateDice(DiceType.Omni, 1);",
      "    c.generateDice(DiceType.Omni, 2);",
      "  })",
      "  .done()",
    ].join("\n"))
    expect(facts.bonusDamage).toBe(3)
    expect(facts.draws).toBe(2)
    expect(facts.producesDice).toBe(2)
  })

  it("跨行实参 / 字符串与注释内的括号不截断实参串", () => {
    const facts = scanCardFaceFacts([
      "card(9003)",
      "  .drawCards(",
      "    2,",
      "    { withTag: \"weapon\" },",
      "  )",
      "  .shield(2, 4) // 注释里的 ) 不应截断",
      "  .do((c) => {",
      "    c.drawCards(1, { withTag: \"a,b\" });",
      "  })",
      "  .done()",
    ].join("\n"))
    expect(facts.draws).toBe(2)
    expect(facts.tutorTag).toBe("weapon")
    expect(facts.shieldPoints).toBe(2)
  })

  it("变形：符号解析不出 ⇒ 只 transforms 布尔；数字字面量目标 ⇒ transformsTo", () => {
    const unresolved = scanCardFaceFacts("card(9004)\n  .transformDefinition(\"@master\", targetPlan)\n  .done()\n")
    expect(unresolved.transforms).toBe(true)
    expect(unresolved.transformsTo).toBeUndefined()
    const resolved = scanCardFaceFacts(
      "card(9005)\n  .transformDefinition(c.self, ShiningShadowhuntShellPyro)\n  .transformDefinition(\"@master\", 6301)\n  .done()\n",
      (name) => (name === "ShiningShadowhuntShellPyro" ? 12071 : undefined),
    )
    expect(resolved.transformsTo).toEqual([12071, 6301])
  })

  it("无命中 ⇒ 空对象（调用方按无新键处理）", () => {
    expect(scanCardFaceFacts("card(9006)\n  .costSame(1)\n  .done()\n")).toEqual({})
  })
})

// ── 触发式产出派生位（2026-09-21；fields-lint 第 8 类的取数面）──────────────
describe("triggerDerived（触发式产出，2026-09-21）", () => {
  it("触发标记之后的产出口 ⇒ 落对应键（链式写法：.toCombatStatus(…) 之后的状态链）", () => {
    const facts = scanCardFaceFacts([
      "card(9007)",
      "  .toCombatStatus(90071)",
      "  .usage(2)",
      "  .oneDuration()",
      "  .on(\"dispose\", (c, e) => e.entity.definition.type === \"equipment\")",
      "  .generateDice(DiceType.Omni, 1)",
      "  .consumeUsage()",
      "  .done()",
    ].join("\n"))
    expect(facts.producesDice).toBe(1)
    expect(facts.triggerDerived).toEqual({ dice: true })
  })

  it("闭包写法（.on(…, (c, e) => { c.drawCards(1) })）同样命中", () => {
    const facts = scanCardFaceFacts([
      "card(9008)",
      "  .on(\"useSkill\", (c, e) => {",
      "    e.gainEnergy(1)",
      "    c.drawCards(2)",
      "  })",
      "  .done()",
    ].join("\n"))
    expect(facts.triggerDerived).toEqual({ draws: true, energy: true })
  })

  it("打出即产出的调用点在触发标记之前 ⇒ 不落键（温妮莎传奇 / 本大爷还没有输！形态）", () => {
    const onPlay = scanCardFaceFacts([
      "card(9009)",
      "  .do((c) => { c.generateDice(DiceType.Omni, 4) })",
      "  .on(\"dispose\", (c, e) => { e.increaseDamage(1) })",
      "  .done()",
    ].join("\n"))
    expect(onPlay.producesDice).toBe(4)
    expect(onPlay.triggerDerived).toBeUndefined()
  })

  it("全产出口口径：混合（打出即得 + 触发式）⇒ 不落键（宁可漏报不误指控）", () => {
    const mixed = scanCardFaceFacts([
      "card(9010)",
      "  .do((c) => { c.drawCards(1) })",
      "  .on(\"dispose\", (c, e) => { c.drawCards(3) })",
      "  .done()",
    ].join("\n"))
    expect(mixed.draws).toBe(3)
    expect(mixed.triggerDerived).toBeUndefined()
  })

  it("非字面量产出口也算「该类的调用点」：打出即得的非字面量调用 ⇒ 不落键", () => {
    const facts = scanCardFaceFacts([
      "card(9011)",
      "  .do((c) => { c.generateDice(DiceType.Omni, count) })",
      "  .on(\"dispose\", (c, e) => { c.generateDice(DiceType.Omni, 1) })",
      "  .done()",
    ].join("\n"))
    expect(facts.producesDice).toBe(1)
    expect(facts.triggerDerived).toBeUndefined()
  })

  it("无产出口 / 无触发标记 ⇒ 不落键（稀疏；旧形状零变化）", () => {
    expect(scanCardFaceFacts("card(9012)\n  .shield(2)\n  .done()\n").triggerDerived).toBeUndefined()
    expect(scanCardFaceFacts("card(9013)\n  .generateDice(DiceType.Omni, 1)\n  .done()\n").triggerDerived).toBeUndefined()
  })

  it("真实数据：触发式产出卡落键、打出即得卡不落键", () => {
    const table = buildCardFaceTable()
    // 野猪公主 332025：打出只生成战斗状态 303225，产骰在 .toCombatStatus 之后的触发链上
    expect(table.get(332025)?.producesDice).toBe(1)
    expect(table.get(332025)?.triggerDerived).toEqual({ dice: true })
    // 卯师傅 322005：打料理后触发（产骰 + 检索料理）
    expect(table.get(322005)?.triggerDerived).toEqual({ draws: true, dice: true })
    // 参量质变仪 323001 / 赌徒的耳环 312004：都是触发式产骰
    expect(table.get(323001)?.triggerDerived).toEqual({ dice: true })
    expect(table.get(312004)?.triggerDerived).toEqual({ dice: true })
    // 打出即得：温妮莎传奇 332019 / 磐岩盟契 330002 / 本大爷还没有输！332005 / 运筹帷幄 332004
    for (const id of [332019, 330002, 332005, 332004, 332032]) {
      expect(table.get(id)?.triggerDerived).toBeUndefined()
    }
  })
})

// ── 互斥分支 / 条件段（2026-11 审计修订）────────────────────────────────
//
// 旧口径把块内**全部**字面量段相加当「Σ 段」。两类写法会让它高报：
// ① `.do()` 里的 if/else 两支（互斥，只会走一支）；
// ② 链级 `.if(…)` 守卫的段（条件不成立时不结算）。
// 新增 `damageMax`（上界：互斥取最大）与 `damageGuaranteed`（保底：互斥取最小、
// 条件段计 0）两个稀疏键，`baseDamageSumOf` 改读上界，`baseDamageGuaranteedOf` 读保底。

describe("互斥分支 / 条件段：真实数据（引擎已核对）", () => {
  const table = buildCardFaceTable()
  const max = (id: number): number | undefined => table.baseDamageSumOf?.(id)
  const guaranteed = (id: number): number | undefined => table.baseDamageGuaranteedOf?.(id)

  it("荒泷一斗 16051：`if/else` 两支 3 / 2 ⇒ 上界 3、保底 2（**不是** 3+2=5）", () => {
    expect(table.get(16051)?.damage.map((d) => d.value)).toEqual([3, 2])
    expect(table.get(16051)?.damageMax).toBe(3)
    expect(table.get(16051)?.damageGuaranteed).toBe(2)
    expect(max(16051)).toBe(3)
    expect(guaranteed(16051)).toBe(2)
  })

  it("迪希雅 13092：链级 `.if(已有净焰剑狱)` 守卫的 1 点火伤 ⇒ 上界 1、保底 0", () => {
    expect(table.get(13092)?.damageMax).toBeUndefined() // 与 Σ 相等 ⇒ 稀疏不落键
    expect(table.get(13092)?.damageGuaranteed).toBe(0)
    expect(max(13092)).toBe(1)
    expect(guaranteed(13092)).toBe(0)
  })

  it("链级 `.if(…)` + `.else()` 是**互斥两支**（珊瑚宫心海 112051 = 2 或 1）", () => {
    expect(table.get(112051)?.damage.map((d) => d.value)).toEqual([2, 1])
    expect(table.get(112051)?.damageMax).toBe(2)
    expect(table.get(112051)?.damageGuaranteed).toBe(1)
  })

  it("达达利亚 12043：爆发按状态打 5 或 7 ⇒ 上界 7、保底 5（**不是** 12）", () => {
    expect(max(12043)).toBe(7)
    expect(guaranteed(12043)).toBe(5)
  })

  it("琳妮特 15082：`else` 两支 5 / 3 ⇒ 上界 5、保底 3（**不是** 8）", () => {
    expect(max(15082)).toBe(5)
    expect(guaranteed(15082)).toBe(3)
  })

  it("真·顺序多段不受影响：提纳里 17023 = 1 + 4 两段都保底 ⇒ 上界 = 保底 = 5，且不落稀疏键", () => {
    expect(table.get(17023)?.damageMax).toBeUndefined()
    expect(table.get(17023)?.damageGuaranteed).toBeUndefined()
    expect(max(17023)).toBe(5)
    expect(guaranteed(17023)).toBe(5)
  })

  it("endPhase 段仍不参与两个口径（与旧 Σ 段纪律一致）", () => {
    // 奥兹 114012：结束阶段 1 雷（endPhase）+ 响应式 2 雷
    const def = table.get(114012)
    expect(def?.damage.some((d) => d.endPhase === true)).toBe(true)
    const nonEndPhase = (def?.damage ?? []).filter((d) => d.endPhase !== true).reduce((s, d) => s + d.value, 0)
    expect(max(114012)).toBe(nonEndPhase)
    expect(guaranteed(114012)).toBe(nonEndPhase)
  })
})

describe("互斥分支 / 条件段：合成块（判据本身）", () => {
  /** 合成数据包目录 → 表（复用文件级 withFixtureTable，目录建完即删、TABLE_CACHE 不串味） */
  function tableOf(files: Record<string, string>): CardFaceTable {
    // 键按数据包 src 的相对路径组织：技能探针放在 characters/<element>/ 下
    const nested = Object.fromEntries(Object.entries(files).map(([name, body]) => [`characters/anemo/${name}`, body]))
    return withFixtureTable(nested, (table) => table)
  }
  const skillBlock = (lines: readonly string[]): string => [
    "/** @id 9001 */",
    "export const Probe = skill(9001)",
    ...lines,
    "  .done()",
  ].join("\n")

  it("if/else 双段 ⇒ 互斥：max = 两支较大者、guaranteed = 较小者", () => {
    const t = tableOf({
      "a.ts": skillBlock([
        "  .do((c) => {",
        "    if (c.self.health > 5) { c.damage(DamageType.Pyro, 4); }",
        "    else { c.damage(DamageType.Pyro, 3); }",
        "  })",
      ]),
    })
    expect(t.get(9001)?.damageMax).toBe(4)
    expect(t.get(9001)?.damageGuaranteed).toBe(3)
  })

  it("没有 else 的 if 体 ⇒ 条件段（上界照加、保底计 0）", () => {
    const t = tableOf({
      "a.ts": skillBlock([
        "  .do((c) => {",
        "    c.damage(DamageType.Pyro, 2);",
        "    if (c.self.health > 5) { c.damage(DamageType.Pyro, 3); }",
        "  })",
      ]),
    })
    expect(t.get(9001)?.damageMax).toBeUndefined() // 上界 = Σ = 5，稀疏不落键
    expect(t.get(9001)?.damageGuaranteed).toBe(2)
  })

  it("链级 `.if(…)` 无 `.else()` ⇒ 只守卫紧跟的那一个调用（后续 damage 仍然保底）", () => {
    const t = tableOf({
      "a.ts": skillBlock([
        "  .if((c) => c.self.health > 5)",
        "  .damage(DamageType.Pyro, 3)",
        "  .damage(DamageType.Pyro, 2)",
      ]),
    })
    expect(t.get(9001)?.damageMax).toBeUndefined()
    expect(t.get(9001)?.damageGuaranteed).toBe(2)
  })

  it("链级 `.if(…)` + `.else()` ⇒ 互斥两支（不是「后面的都条件」）", () => {
    const t = tableOf({
      "a.ts": skillBlock([
        "  .if((c) => c.self.health > 5)",
        "  .damage(DamageType.Pyro, 4)",
        "  .else()",
        "  .damage(DamageType.Pyro, 1)",
      ]),
    })
    expect(t.get(9001)?.damageMax).toBe(4)
    expect(t.get(9001)?.damageGuaranteed).toBe(1)
  })

  it("顺序多段（无分支）⇒ 两个键都不落（形状与旧产物一致）", () => {
    const t = tableOf({
      "a.ts": skillBlock([
        "  .damage(DamageType.Pyro, 2)",
        "  .damage(DamageType.Pyro, 3)",
      ]),
    })
    expect(t.get(9001)?.damageMax).toBeUndefined()
    expect(t.get(9001)?.damageGuaranteed).toBeUndefined()
    expect(t.baseDamageSumOf?.(9001)).toBe(5)
    expect(t.baseDamageGuaranteedOf?.(9001)).toBe(5)
  })

  it("else-if 链：两侧都可能是条件段（保底取不出更高值，但绝不把两支相加）", () => {
    const t = tableOf({
      "a.ts": skillBlock([
        "  .do((c) => {",
        "    if (c.self.health > 7) { c.damage(DamageType.Pyro, 5); }",
        "    else if (c.self.health > 3) { c.damage(DamageType.Pyro, 2); }",
        "  })",
      ]),
    })
    // 上界 = 5（两支互斥取大），保底 = 0（else-if 内的 2 也可能是 0 点）
    expect(t.get(9001)?.damageMax).toBe(5)
    expect(t.get(9001)?.damageGuaranteed).toBe(0)
  })
})

// ── 守卫鲁棒性（2026-11 审计追加）───────────────────────────────────────
//
// 解析器只认 `if/else` 与链级 `.if/.else`，不做完整 JS 解析。凡是「认出自己看不懂」的
// 地方，一律**不把值叫作保底**（保守 0），且降级方向单向（只会让 `guaranteed` 变小）。
describe("守卫鲁棒性：看不懂的地方不给保底", () => {
  const tableOf = (blocks: readonly string[]): CardFaceTable =>
    withFixtureTable(
      { "characters/anemo/g.ts": blocks.join("\n\n") },
      (table) => table,
    )
  const skillBlock = (id: number, lines: readonly string[]): string => [
    `/** @id ${id} */`,
    `export const Probe${id} = skill(${id})`,
    ...lines,
    "  .done()",
  ].join("\n")

  it("嵌套互斥：外层两支内部都还有 if ⇒ 保底 0（上界仍按两支取大，不相加）", () => {
    const table = tableOf([skillBlock(9101, [
      "  .do((c) => {",
      "    if (c.self.health > 5) {",
      "      if (c.self.energy > 1) { c.damage(DamageType.Pyro, 4); }",
      "      else { c.damage(DamageType.Pyro, 3); }",
      "    } else {",
      "      if (c.countOfSkill() > 0) { c.damage(DamageType.Pyro, 2); }",
      "      else { c.damage(DamageType.Pyro, 1); }",
      "    }",
      "  })",
    ])])
    // 上界：外层 arm0 = 4+3、arm1 = 2+1（嵌套支按顺序相加，只是上界）⇒ 取大 7
    expect(table.get(9101)?.damageMax).toBe(7)
    // 保底：嵌套互斥 ⇒ 不可信 ⇒ 0（**不是** min(7,3)=3）
    expect(table.get(9101)?.damageGuaranteed).toBe(0)
  })

  it("三元包住的两段互斥：保底 0，上界只取最大那段（不相加）", () => {
    const table = tableOf([skillBlock(9102, [
      "  .do((c) => {",
      "    c.self.health > 5 ? c.damage(DamageType.Pyro, 3) : c.damage(DamageType.Pyro, 2);",
      "  })",
    ])])
    expect(table.get(9102)?.damageMax).toBe(3)
    expect(table.get(9102)?.damageGuaranteed).toBe(0)
  })

  it("短路 && 包住的段：保底 0（上界照算）", () => {
    const table = tableOf([skillBlock(9103, [
      "  .do((c) => {",
      "    c.self.health > 5 && c.damage(DamageType.Pyro, 2);",
      "  })",
    ])])
    // 上界与 Σ 相等（2）⇒ damageMax 稀疏不落键，故经 API 读（回落 Σ）
    expect(table.baseDamageSumOf?.(9103)).toBe(2)
    expect(table.get(9103)?.damageGuaranteed).toBe(0)
  })

  it("switch 体内的段：保底 0", () => {
    const table = tableOf([skillBlock(9104, [
      "  .do((c) => {",
      "    switch (c.countOfSkill()) {",
      "      case 0: c.damage(DamageType.Pyro, 2); break;",
      "      default: c.damage(DamageType.Pyro, 3); break;",
      "    }",
      "  })",
    ])])
    expect(table.get(9104)?.damageGuaranteed).toBe(0)
  })

  it("无花括号的单行 if：保底 0（没有臂区间可归）", () => {
    const table = tableOf([skillBlock(9105, [
      "  .do((c) => {",
      "    if (c.self.health > 5) c.damage(DamageType.Pyro, 2);",
      "  })",
    ])])
    expect(table.get(9105)?.damageGuaranteed).toBe(0)
  })

  it("对照：普通 if/else 双支仍然正常给保底（鲁棒性规则没有把正常形态一起降级）", () => {
    const table = tableOf([skillBlock(9106, [
      "  .do((c) => {",
      "    if (c.self.health > 5) { c.damage(DamageType.Pyro, 4); }",
      "    else { c.damage(DamageType.Pyro, 3); }",
      "  })",
    ])])
    expect(table.get(9106)?.damageMax).toBe(4)
    expect(table.get(9106)?.damageGuaranteed).toBe(3)
  })
})
