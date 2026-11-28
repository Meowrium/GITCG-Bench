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
 * 动作身份来源判定的纯静态测试（零模拟器、零网络、零真实作者）。
 *
 * 数据 fixture 全部取自**随包 v6.3.0 静态数据**（`getData("v6.3.0")`），锚定两个真实事实：
 * - 雷楔 `114031` 是 `.undiscoverable()`（`obtainable === false`）的 `eventCard`，
 *   却被刻晴的星斗归位 `14032` 明确 `createHandCard` 生成 ⇒ 它**不能**因为
 *   `obtainable === false` 被判死，也不构成"本副牌可获得"的证明；
 * - `14032` 是刻晴 `1403` 的主动技能（带 `initiativeSkillConfig`）。
 */

import getData from "@gi-tcg/data"
import { describe, expect, it } from "vitest"
import {
  ACTION_CARD_ENTITY_TYPES,
  VERSION_UNKNOWN_TAG,
  buildSkillOwnerIndex,
  classifyCardRef,
  classifySkillRef,
  type CardVocabulary,
} from "./action-ref-provenance.js"

const V630 = getData("v6.3.0" as never)

/** v6.3.0 卡表（钉死版本，无「版本不明」标注） */
const VOCAB: CardVocabulary = { entities: V630.entities, versionLabel: "v6.3.0", versionUnknown: false }
/** `--game-version` 缺省时的形态：随包 latest + 版本不明 */
const VOCAB_UNPINNED: CardVocabulary = { entities: V630.entities, versionLabel: "latest", versionUnknown: true }

/** 雷楔：可打出但不在任何牌组里的引擎造牌（真实 id） */
const STILETTO = 114031
/** 刻晴的星斗归位（真实技能 id，归属角色 1403） */
const STELLAR_RESTORATION = 14032
const KEQING = 1403
/** 场内的雷元素附魔状态（存在，但**不是**行动牌） */
const ELECTRO_INFUSION_STATUS = 114032
/** 明确不存在的 id */
const BOGUS = 999999

const noDeck = new Set<number>()

describe("classifyCardRef（牌表内 / 表内行动牌 / 不存在 / 非行动牌 / 无词表）", () => {
  it("本副牌的牌 ⇒ deck：来源确定但不证明可执行", () => {
    const r = classifyCardRef(330002, { deckCards: new Set([330002]), vocab: VOCAB })
    expect(r.cls).toBe("deck")
    expect(r.executionVerified).toBe(false)
    expect(r.sourceVerified).toBe(true)
    expect(r.acceptable).toBe(true)
    expect(r.note).toBe("")
  })

  it("雷楔 114031（undiscoverable 的引擎造牌，不在本副牌）⇒ known-action-card：接受但未验证", () => {
    const r = classifyCardRef(STILETTO, { deckCards: noDeck, vocab: VOCAB })
    expect(r.cls).toBe("known-action-card")
    // 关键：不因为 obtainable === false 判死（它确实会被 14032 生成进手牌）
    expect(V630.entities.get(STILETTO)?.obtainable).toBe(false)
    expect(r.acceptable).toBe(true)
    // 也从不说"本副牌拿得到 / 可执行"
    expect(r.executionVerified).toBe(false)
    expect(r.sourceVerified).toBe(false)
    expect(r.note).toContain("NOT one of your deck's cards")
    expect(r.note).toContain("unverified")
    expect(r.note).toContain("never as a proven executable play")
  })

  it("存在性判据只读实体类型：行动牌三类之外（状态）⇒ not-playable", () => {
    const r = classifyCardRef(ELECTRO_INFUSION_STATUS, { deckCards: noDeck, vocab: VOCAB })
    expect(r.cls).toBe("not-playable")
    expect(r.acceptable).toBe(false)
    expect(r.executionVerified).toBe(false)
    expect(ACTION_CARD_ENTITY_TYPES.has(String(r.entityType))).toBe(false)
  })

  it("明确不存在的 id ⇒ nonexistent（绝不放行）", () => {
    const r = classifyCardRef(BOGUS, { deckCards: noDeck, vocab: VOCAB })
    expect(r.cls).toBe("nonexistent")
    expect(r.acceptable).toBe(false)
    expect(r.note).toContain("does not exist")
  })

  it("没有版本词表 ⇒ missing-context（维持旧拒绝，不把不存在的 id 当通过）", () => {
    const r = classifyCardRef(STILETTO, { deckCards: noDeck })
    expect(r.cls).toBe("missing-context")
    expect(r.acceptable).toBe(false)
    expect(r.note).toContain("no version card table")
    expect(classifyCardRef(BOGUS, { deckCards: noDeck }).cls).toBe("missing-context")
  })

  it("版本不明时说明里带固定标注（存在性只作参考）", () => {
    const r = classifyCardRef(STILETTO, { deckCards: noDeck, vocab: VOCAB_UNPINNED })
    expect(r.cls).toBe("known-action-card")
    expect(r.note).toContain(VERSION_UNKNOWN_TAG)
    expect(r.note).toContain("latest")
  })
})

describe("classifySkillRef（归属判定）", () => {
  const index = buildSkillOwnerIndex(V630)

  it("本副牌角色的主动技能 ⇒ deck-character，带归属角色", () => {
    const r = classifySkillRef(STELLAR_RESTORATION, { deckCharacters: new Set([KEQING]), skillOwner: index })
    expect(r.cls).toBe("deck-character")
    expect(r.ownerDefId).toBe(KEQING)
    expect(r.acceptable).toBe(true)
  })

  it("他人的主动技能 ⇒ other-character（引擎只为出战角色产候选）", () => {
    const r = classifySkillRef(STELLAR_RESTORATION, { deckCharacters: new Set([1208]), skillOwner: index })
    expect(r.cls).toBe("other-character")
    expect(r.ownerDefId).toBe(KEQING)
    expect(r.acceptable).toBe(false)
  })

  it("不存在的技能 id ⇒ nonexistent", () => {
    const r = classifySkillRef(BOGUS, { deckCharacters: new Set([KEQING]), skillOwner: index })
    expect(r.cls).toBe("nonexistent")
    expect(r.acceptable).toBe(false)
  })

  it("没有版本技能表 ⇒ missing-context（维持旧拒绝）", () => {
    const r = classifySkillRef(STELLAR_RESTORATION, { deckCharacters: new Set([KEQING]) })
    expect(r.cls).toBe("missing-context")
    expect(r.acceptable).toBe(false)
  })

  it("索引只收带 initiativeSkillConfig 的整数技能 id（被动/子技能不进索引）", () => {
    // 雷楔自身的技能 id 是 114031.01 形态（非整数）⇒ 字段语法引用不到，索引里也没有
    expect(index.get(114031.01)).toBeUndefined()
    expect(index.get(14031)?.ownerDefId).toBe(KEQING)
  })
})
