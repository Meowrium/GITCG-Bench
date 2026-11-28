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
 * fewshot_plan 同牌组闸测试：真实红牛同牌（逐字符相等 / 编码不同但官方解码等价 /
 * 角色换序 / 行动牌换序）、真实不同牌、换对手不算换牌组、无法核对的四种原因、
 * 多重集语义与多层己方牌表。
 *
 * 卡组码是**真实**的（`.opencode/batch-llm.json` 的 hongniu-mirror / leilang-mirror，
 * 前者逐字符等于 `prompts/examples/fewshot-plan.json` 的 `context.deckCode`）。
 */

import { describe, expect, it } from "vitest"
import { staticDecode, staticEncode } from "@gi-tcg/assets-manager"
import { judgeFewshotDeck, normalizeDeckBySharingCode, ownDeckCodeOfExamplePlan } from "./fewshot-plan-deck.js"

/** 真实红牛（红牛镜像配置 deck0/deck1）：fewshot 示例计划自己的牌组 */
const HONGNIU = "ApDg6RkOAqCw6ogPCECA9J0PCWDQ/cIPDNEgAsYQDKFgC8kQDLGQDtEQDeEQD9sQDvAA"
/** 真实雷狼：与红牛逐张不同的另一副牌 */
const LEILANG = "AbDg5QQOAVCw5pcPCUBw9MIPDFAg9sYQDCFgA8kQDDGQDMoQDMGgDdEQDdEQENYRDQAA"

/** 示例计划的最小外形：judge 只读 context.deckCode（不读 opponent） */
function exampleOf(deckCode: unknown, opponentDeckCode?: string): unknown {
  return {
    version: "GamePlanV1",
    planId: "250190b0c7cd",
    context: {
      deckCode,
      opponent: opponentDeckCode === undefined ? { kind: "mirror" } : { kind: "known_deck", deckCode: opponentDeckCode },
    },
  }
}

/**
 * 同一副牌、**另一个**分享码字符串：分享码只要求 51 字节且 `last` 是整体偏移量，
 * 把 51 个字节整体 +delta 即另一个合法码（解码后的牌表逐字节相同）。
 */
function shiftSharingCode(code: string, delta: number): string {
  const bytes = [...Buffer.from(code, "base64")]
  expect(Math.max(...bytes) + delta).toBeLessThanOrEqual(0xff)
  return Buffer.from(bytes.map((b) => b + delta)).toString("base64")
}

describe("judgeFewshotDeck：真实红牛同牌", () => {
  it("完整卡组码逐字符相等 ⇒ same / code-equality", () => {
    const verdict = judgeFewshotDeck({ example: exampleOf(HONGNIU), ownDeckCodes: [HONGNIU] })
    expect(verdict).toEqual({ kind: "same", basis: "code-equality", exampleDeckCode: HONGNIU, ownDeckCode: HONGNIU })
  })

  it("同一副牌、不同字符串（+1 偏移编码）⇒ 官方解码等价 ⇒ same / decoded-equivalence", () => {
    const shifted = shiftSharingCode(HONGNIU, 1)
    expect(shifted).not.toBe(HONGNIU)
    // 前提：这个字符串确实是同一副牌（官方解码器口径），否则本用例测的就不是"第二层"
    expect(staticDecode(shifted)).toEqual(staticDecode(HONGNIU))
    const verdict = judgeFewshotDeck({ example: exampleOf(shifted), ownDeckCodes: [HONGNIU] })
    expect(verdict).toEqual({ kind: "same", basis: "decoded-equivalence", exampleDeckCode: shifted, ownDeckCode: HONGNIU })
  })

  it("角色换序（编码不同）⇒ 仍是同一副牌（角色按多重集）", () => {
    const decoded = staticDecode(HONGNIU)
    const reordered = staticEncode({
      characters: [decoded.characters[1]!, decoded.characters[0]!, decoded.characters[2]!],
      cards: decoded.cards,
    })
    expect(reordered).not.toBe(HONGNIU)
    expect(staticDecode(reordered).characters).not.toEqual(decoded.characters)
    const verdict = judgeFewshotDeck({ example: exampleOf(HONGNIU), ownDeckCodes: [reordered] })
    expect(verdict.kind).toBe("same")
    expect(verdict.kind === "same" ? verdict.basis : null).toBe("decoded-equivalence")
  })

  it("行动牌换序（编码不同）⇒ 仍是同一副牌（行动牌按多重集）", () => {
    const decoded = staticDecode(HONGNIU)
    const reordered = staticEncode({ characters: decoded.characters, cards: [...decoded.cards].reverse() })
    expect(reordered).not.toBe(HONGNIU)
    const verdict = judgeFewshotDeck({ example: exampleOf(reordered), ownDeckCodes: [HONGNIU] })
    expect(verdict.kind).toBe("same")
  })
})

describe("judgeFewshotDeck：不同牌仍可用", () => {
  it("真实雷狼 vs 红牛示例 ⇒ different / decoded-equivalence", () => {
    const verdict = judgeFewshotDeck({ example: exampleOf(HONGNIU), ownDeckCodes: [LEILANG] })
    expect(verdict).toEqual({
      kind: "different",
      basis: "decoded-equivalence",
      exampleDeckCode: HONGNIU,
      ownDeckCodes: [LEILANG],
    })
  })

  it("多重集语义：换掉一张行动牌（张数记账）⇒ different", () => {
    const decoded = staticDecode(HONGNIU)
    const leilangCards = staticDecode(LEILANG).cards
    const replacement = leilangCards.find((id) => !decoded.cards.includes(id))
    expect(replacement).toBeDefined()
    const mutated = staticEncode({ characters: decoded.characters, cards: [replacement!, ...decoded.cards.slice(1)] })
    const verdict = judgeFewshotDeck({ example: exampleOf(HONGNIU), ownDeckCodes: [mutated] })
    expect(verdict.kind).toBe("different")
  })

  it("换对手不是换己方牌组：示例对手改成红牛，己方是雷狼 ⇒ 仍 different", () => {
    const verdict = judgeFewshotDeck({
      example: exampleOf(LEILANG, HONGNIU),
      ownDeckCodes: [HONGNIU],
    })
    expect(verdict.kind).toBe("different")
  })

  it("换对手不是换己方牌组：示例对手改成雷狼，己方是红牛 ⇒ 仍 same", () => {
    const verdict = judgeFewshotDeck({ example: exampleOf(HONGNIU, LEILANG), ownDeckCodes: [HONGNIU] })
    expect(verdict.kind).toBe("same")
  })
})

describe("judgeFewshotDeck：无法核对", () => {
  it("没有己方牌表 ⇒ no-own-deck-code（调用方按不送处理）", () => {
    const verdict = judgeFewshotDeck({ example: exampleOf(HONGNIU), ownDeckCodes: [] })
    expect(verdict).toEqual({ kind: "unverified", reason: "no-own-deck-code", exampleDeckCode: HONGNIU, ownDeckCodes: [] })
    // 空白项同样不算"给了牌表"
    const blank = judgeFewshotDeck({ example: exampleOf(HONGNIU), ownDeckCodes: ["  ", undefined] })
    expect(blank.kind).toBe("unverified")
    expect(blank.kind === "unverified" ? blank.reason : null).toBe("no-own-deck-code")
  })

  it("示例缺 context.deckCode ⇒ example-missing-deck-code", () => {
    const verdict = judgeFewshotDeck({ example: { context: {} }, ownDeckCodes: [HONGNIU] })
    expect(verdict.kind).toBe("unverified")
    expect(verdict.kind === "unverified" ? verdict.reason : null).toBe("example-missing-deck-code")
  })

  it("示例卡组码不合官方规范 ⇒ example-unparsable", () => {
    const verdict = judgeFewshotDeck({ example: exampleOf("not-a-sharing-code"), ownDeckCodes: [HONGNIU] })
    expect(verdict.kind).toBe("unverified")
    expect(verdict.kind === "unverified" ? verdict.reason : null).toBe("example-unparsable")
    expect(verdict.kind === "unverified" ? verdict.offendingDeckCode : null).toBe("not-a-sharing-code")
  })

  it("己方卡组码不合官方规范 ⇒ own-unparsable", () => {
    const verdict = judgeFewshotDeck({ example: exampleOf(HONGNIU), ownDeckCodes: ["not-a-sharing-code"] })
    expect(verdict.kind).toBe("unverified")
    expect(verdict.kind === "unverified" ? verdict.reason : null).toBe("own-unparsable")
  })
})

describe("judgeFewshotDeck：多层己方牌表（portfolio）", () => {
  it("任一层命中即 same，并回指命中的那一层", () => {
    const verdict = judgeFewshotDeck({ example: exampleOf(HONGNIU), ownDeckCodes: [LEILANG, HONGNIU] })
    expect(verdict).toEqual({ kind: "same", basis: "code-equality", exampleDeckCode: HONGNIU, ownDeckCode: HONGNIU })
  })

  it("各层都不同 ⇒ different，并带上全部己方牌表", () => {
    const verdict = judgeFewshotDeck({
      example: exampleOf(HONGNIU),
      ownDeckCodes: [LEILANG, shiftSharingCode(LEILANG, 1)],
    })
    expect(verdict).toEqual({
      kind: "different",
      basis: "decoded-equivalence",
      exampleDeckCode: HONGNIU,
      ownDeckCodes: [LEILANG, shiftSharingCode(LEILANG, 1)],
    })
  })

  it("前一层已命中即定 same：后面一层解不出码也不改判（拒送已成立）", () => {
    const verdict = judgeFewshotDeck({
      example: exampleOf(HONGNIU),
      ownDeckCodes: [HONGNIU, "not-a-sharing-code"],
    })
    expect(verdict).toEqual({ kind: "same", basis: "code-equality", exampleDeckCode: HONGNIU, ownDeckCode: HONGNIU })
  })
})

describe("normalizeDeckBySharingCode / ownDeckCodeOfExamplePlan", () => {
  it("归一出升序多重集（角色 / 行动牌）", () => {
    const normalized = normalizeDeckBySharingCode(HONGNIU)
    expect(normalized).not.toBeNull()
    const { characters, cards } = normalized!
    expect([...characters]).toEqual([...characters].sort((a, b) => a - b))
    expect([...cards]).toEqual([...cards].sort((a, b) => a - b))
    expect(characters).toHaveLength(3)
    expect(cards).toHaveLength(30)
  })

  it("非法码返回 null（不抛异常）", () => {
    expect(normalizeDeckBySharingCode("")).toBeNull()
    expect(normalizeDeckBySharingCode("AAAA")).toBeNull()
    expect(normalizeDeckBySharingCode("!!!!")).toBeNull()
  })

  it("只读 context.deckCode：opponent 里的牌表不参与", () => {
    expect(ownDeckCodeOfExamplePlan(exampleOf(HONGNIU, LEILANG))).toBe(HONGNIU)
    expect(ownDeckCodeOfExamplePlan({ context: { opponent: { deckCode: HONGNIU } } })).toBeNull()
    expect(ownDeckCodeOfExamplePlan(null)).toBeNull()
    expect(ownDeckCodeOfExamplePlan("nope")).toBeNull()
  })
})
