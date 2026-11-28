// Copyright (C) 2024-2025 Guyutongxue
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

import { afterEach, describe, expect, test, vi } from "vitest"
import { AssetsManager } from "@gi-tcg/assets-manager"
import { createDeckContext } from "../src/deck-context"
import { buildDeckPromptContext } from "../src/prompt-builder"
import {
  V630_ACTION_CARDS,
  V630_CARD_TRUTH,
  V630_CHARACTERS,
  V630_DECK_CODES,
  V630_VERSION,
} from "./fixtures/v630-card-kinds"

/**
 * 回归：真实 v6.3.0 牌表 → analyzer 的卡牌类别映射。
 *
 * 事故形态（`output/route-discovery-native-v2-06` 的 -06 prompt）：
 * `/data/v6.3.0/CHS/all` 把行动牌和状态一起标成 `category: "entities"`，
 * 而 `AssetsManager.getDeckData()` 只按 `category === "action_cards"` 收集行动牌，
 * 于是版本化 manager 的牌表恒为空；analyzer 又给拿不到类型的分支默认 `event`，
 * 最终 prompt 里 37 行卡牌全是 `event/事件`，其中 13 行本该是装备/支援。
 *
 * 本文件钉住三件事：
 * 1. `getDeckData()` 在 `/all` 形状下能收到行动牌（根因）；
 * 2. analyzer 的 type/subtype 与 v6.3.0 真值逐张一致（红牛/水八/对手三份牌表）；
 * 3. 类型确实缺失时落到 `unknown`（并在 prompt 里显式可见），不静默变 event。
 *
 * 真值来自 @gi-tcg/core 的 v6.3.0 注册表，见 fixtures/v630-card-kinds.ts 头注。
 */

const GCG_TYPE_OF_KIND: Record<string, string> = {
  equipment: "GCG_CARD_MODIFY",
  support: "GCG_CARD_ASSIST",
  event: "GCG_CARD_EVENT",
}

/**
 * 只在网络边界打桩：`prepareForSync` 拿到 `{ data: [...] }`，
 * 之后 decode / getDeckData / getDataSync 全部走真实实现。
 */
function createV630Manager(records: readonly Record<string, unknown>[] = [...V630_CHARACTERS, ...V630_ACTION_CARDS]) {
  const fetchStub = vi.fn(async () =>
    new Response(JSON.stringify({ data: records }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  )
  vi.stubGlobal("fetch", fetchStub)
  return new AssetsManager({ version: V630_VERSION, language: "CHS" })
}

function distinctIds(cards: { id: number }[]): number[] {
  return [...new Set(cards.map((card) => card.id))]
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("v6.3.0 行动牌表（根因：/all 把行动牌标成 entities）", () => {
  test("getDeckData 在 /all 形状下收到全部可分享行动牌，且原始类型与 core 真值一致", async () => {
    const manager = createV630Manager()
    const deckData = await manager.getDeckData()

    expect(deckData.actionCards.size).toBe(V630_ACTION_CARDS.length)
    expect(deckData.characters.size).toBe(V630_CHARACTERS.length)

    for (const [id, truth] of Object.entries(V630_CARD_TRUTH)) {
      const info = deckData.actionCards.get(Number(id))
      expect(info, `行动牌表缺少 ${id}`).toBeDefined()
      expect(info!.type).toBe(GCG_TYPE_OF_KIND[truth.kind])
    }
  })
})

describe("v6.3.0 真实牌表：卡牌类别逐张对齐 core", () => {
  for (const [name, code] of Object.entries(V630_DECK_CODES)) {
    test(`${name}：type/subtype 与 v6.3.0 真值一致，且没有 unknown`, async () => {
      const context = await createDeckContext(code, createV630Manager())

      expect(context.unmappedCardIds).toEqual([])
      for (const id of distinctIds(context.cards)) {
        const truth = V630_CARD_TRUTH[id]
        expect(truth, `fixture 缺少 ${id} 的真值`).toBeDefined()
        const card = context.cards.find((c) => c.id === id)!
        expect({ id, kind: card.type, subtype: card.subtype }).toEqual({
          id,
          kind: truth.kind,
          subtype: truth.subtype,
        })
      }
    })
  }
})

describe("-06 prompt 的 37 行：装备/支援不再被印成 event", () => {
  test("红牛 + 对手 = 37 行，其中 13 行是装备/支援（-06 事故口径）", async () => {
    const own = await createDeckContext(V630_DECK_CODES.HongNiu, createV630Manager())
    const opponent = await createDeckContext(V630_DECK_CODES.Opponent, createV630Manager())

    const lines = [own, opponent].flatMap((context) => distinctIds(context.cards))
    expect(lines).toHaveLength(37)

    const nonEvent = lines.filter((id) => V630_CARD_TRUTH[id].kind !== "event")
    expect(nonEvent).toHaveLength(13)

    // 分期口径（按副本数）：红牛 4 装备 / 8 支援 / 18 事件，对手 2 装备 / 8 支援 / 20 事件
    expect(own.summary.equipmentCount).toBe(4)
    expect(own.summary.supportCount).toBe(8)
    expect(own.summary.eventCount).toBe(18)
    expect(opponent.summary.equipmentCount).toBe(2)
    expect(opponent.summary.supportCount).toBe(8)
    expect(opponent.summary.eventCount).toBe(20)
  })

  test("水八 + 对手 = 37 行，其中 15 行是装备/支援", async () => {
    const own = await createDeckContext(V630_DECK_CODES.ShuiBa, createV630Manager())
    const opponent = await createDeckContext(V630_DECK_CODES.Opponent, createV630Manager())

    const lines = [own, opponent].flatMap((context) => distinctIds(context.cards))
    expect(lines).toHaveLength(37)

    const nonEvent = lines.filter((id) => V630_CARD_TRUTH[id].kind !== "event")
    expect(nonEvent).toHaveLength(15)
  })

  test("analyzer 自己的 prompt 也按装备/支援/事件分档，不再全并进事件", async () => {
    const context = await createDeckContext(V630_DECK_CODES.HongNiu, createV630Manager())
    const prompt = buildDeckPromptContext(context)
    const cardSection = prompt.slice(prompt.indexOf("卡牌:"), prompt.indexOf("卡牌效果:"))

    expect(cardSection).toContain("装备-武器")
    expect(cardSection).toContain("装备-圣遗物")
    expect(cardSection).toContain("支援-伙伴")
    expect(cardSection).toContain("事件-料理")
    expect(cardSection).not.toContain("事件-武器")
    expect(prompt).toContain("- 装备/事件/支援: 4/18/8")
  })
})

describe("类型缺失时的显式行为（禁止静默 event 兜底）", () => {
  test("既无牌表条目也无 GCG_CARD_* 类型 ⇒ unknown/未知，并告警", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    // 把钟剑的记录换成一条“状态”，并去掉 shareId：牌表收不到它，原始记录也不再是行动牌类型
    const mutated = [...V630_CHARACTERS, ...V630_ACTION_CARDS].map((record) =>
      record.id === 311305 ? { ...record, type: "GCG_CARD_STATE", shareId: undefined } : record,
    )
    const context = await createDeckContext(V630_DECK_CODES.HongNiu, createV630Manager(mutated))

    expect(context.unmappedCardIds).toEqual([311305])
    const card = context.cards.find((c) => c.id === 311305)!
    expect(card.type).toBe("unknown")
    expect(card.subtype).toBe("未知")
    // 不再计入事件牌：事件副本数保持 18，装备副本从 4 降到 2，未知 2
    expect(context.summary.unknownCount).toBe(2) // 钟剑 ×2
    expect(context.summary.eventCount).toBe(18)
    expect(context.summary.equipmentCount).toBe(2)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![0]).toContain("311305")

    const prompt = buildDeckPromptContext(context)
    const cardSection = prompt.slice(prompt.indexOf("卡牌:"), prompt.indexOf("卡牌效果:"))
    expect(cardSection).toContain("未知-未知: 钟剑×2")
    expect(cardSection).not.toContain("事件-未知: 钟剑")
    expect(prompt).toContain("另有未知类别 2 张：311305")
  })
})
