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
 * fewshot_plan 的「同牌组闸」：判断示例计划是不是**本次己方牌组**。
 *
 * 为什么需要：`prompts/examples/fewshot-plan.json` 不是合成样例，而是一份真实对局产物
 * （红牛，planId=250190b0c7cd），它的 `context.deckCode` 与起草同一副牌的 author 轮次
 * 逐字符相等。此时把它当「别的卡组的形态示例」送出，等于把一副已完成计划塞进正在起草
 * 同一副牌的对话里——既计划泄漏，模块头部与 harness-protocol-author.md 模块表里的
 * "a different deck" 也同时变成事实错误。
 *
 * 判据两层，只用**己方**牌表：
 * 1. 完整卡组码逐字符相等 ⇒ 同牌组（最快的一层）；
 * 2. 否则按**官方分享码规范**解码（`staticDecode`，与 `Deck`/分享码同一实现）比较等价
 *    牌表：
 *    - 角色按**多重集**：开局出战角色由 `initActives` 的 `chooseActive` 显式指定
 *      （core/src/game.ts），卡组码里的角色顺序不决定任何游戏事实 ⇒ 换序仍算同牌组；
 *    - 行动牌按**多重集**：建初始牌堆前对 `deck.cards` 直接 shuffle
 *      （core/src/game.ts `createPlayerState`），顺序同样不决定游戏事实。
 *    第二层不可省：分享码只要求 51 字节且 `last` 只是整体偏移量，同一副牌因此存在多个
 *    都能解码回同一牌表的字符串（把 51 个字节整体 +1 即另一个合法码，`last` 同步移动）。
 *
 * 明确**不**参与比较：`context.opponent.deckCode`。换对手不是换己方牌组。
 *
 * 解码失败 / 缺少任一侧牌表 ⇒ 判「无法核对」（`unverified`），由调用方按**不送**处理：
 * 宁可少送一次形态示例，也不默认泄漏。
 */

import { staticDecode } from "@gi-tcg/assets-manager"

/** 官方分享码解码后的等价牌表：角色与行动牌均为**升序**多重集 */
export interface NormalizedFewshotDeck {
  characters: readonly number[]
  cards: readonly number[]
}

/**
 * 按官方分享码规范解码并归一为升序多重集；不合规范（非 51 字节合法 base64、
 * 或含未知分享码 id）返回 null。
 */
export function normalizeDeckBySharingCode(deckCode: string): NormalizedFewshotDeck | null {
  try {
    const { characters, cards } = staticDecode(deckCode)
    const ascending = (ids: readonly number[]): number[] => [...ids].sort((a, b) => a - b)
    return { characters: ascending(characters), cards: ascending(cards) }
  } catch {
    return null
  }
}

/** 两层判据的命中层 */
export type FewshotDeckBasis = "code-equality" | "decoded-equivalence"

/** 无法核对的原因（每一种都由调用方转成明确文案，不静默） */
export type FewshotDeckUnverifiedReason =
  | "no-own-deck-code"
  | "example-missing-deck-code"
  | "example-unparsable"
  | "own-unparsable"

export type FewshotDeckVerdict =
  /** 同牌组：示例计划就是本次己方牌组的计划 ⇒ 调用方必须拒送 */
  | { kind: "same"; basis: FewshotDeckBasis; exampleDeckCode: string; ownDeckCode: string }
  /** 不同牌组：示例仍可用（形态参考） */
  | { kind: "different"; basis: FewshotDeckBasis; exampleDeckCode: string; ownDeckCodes: readonly string[] }
  /** 无法核对 ⇒ 调用方按不送处理，并把 reason 写进文案 */
  | {
      kind: "unverified"
      reason: FewshotDeckUnverifiedReason
      exampleDeckCode: string | null
      ownDeckCodes: readonly string[]
      /** 触发该原因的具体卡组码（仅 own-unparsable / example-unparsable 有值） */
      offendingDeckCode?: string
    }

function nonEmptyCode(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed === "" ? null : trimmed
}

/**
 * 从示例计划的 JSON（`prompts/examples/fewshot-plan.json` 解析结果）取**己方**牌表码：
 * 只认 `context.deckCode`；`context.opponent.deckCode` 一律不参与（换对手不是换牌组）。
 */
export function ownDeckCodeOfExamplePlan(example: unknown): string | null {
  if (typeof example !== "object" || example === null) return null
  const context = (example as { context?: unknown }).context
  if (typeof context !== "object" || context === null) return null
  return nonEmptyCode((context as { deckCode?: unknown }).deckCode)
}

function sameMultiset(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

/**
 * 判定示例计划与本次己方牌表的关系。
 *
 * `ownDeckCodes`：本次运行的己方牌表码集合（author = `--deck`；reflect = 被修订计划
 * 各层的 `context.deckCode`）。任一命中即判 `same`——多层组合里只要有一层是这副牌，
 * 示例就含有那层的完整计划。
 */
export function judgeFewshotDeck(input: {
  example: unknown
  ownDeckCodes: readonly (string | null | undefined)[]
}): FewshotDeckVerdict {
  const ownDeckCodes = [
    ...new Set(
      input.ownDeckCodes
        .map((code) => nonEmptyCode(code))
        .filter((code): code is string => code !== null),
    ),
  ]
  const exampleDeckCode = ownDeckCodeOfExamplePlan(input.example)
  if (ownDeckCodes.length === 0) {
    return { kind: "unverified", reason: "no-own-deck-code", exampleDeckCode, ownDeckCodes }
  }
  if (exampleDeckCode === null) {
    return { kind: "unverified", reason: "example-missing-deck-code", exampleDeckCode, ownDeckCodes }
  }
  // 第一层：完整卡组码逐字符相等。
  const exact = ownDeckCodes.find((code) => code === exampleDeckCode)
  if (exact !== undefined) {
    return { kind: "same", basis: "code-equality", exampleDeckCode, ownDeckCode: exact }
  }
  // 第二层：官方分享码规范解码后比较等价牌表（角色 / 行动牌均按多重集）。
  const exampleDeck = normalizeDeckBySharingCode(exampleDeckCode)
  if (exampleDeck === null) {
    return {
      kind: "unverified",
      reason: "example-unparsable",
      exampleDeckCode,
      ownDeckCodes,
      offendingDeckCode: exampleDeckCode,
    }
  }
  // 一层命中即可下结论（拒送已成立），不再看其余层——后面的层解不出码也改不了结论。
  for (const ownDeckCode of ownDeckCodes) {
    const ownDeck = normalizeDeckBySharingCode(ownDeckCode)
    if (ownDeck === null) {
      return {
        kind: "unverified",
        reason: "own-unparsable",
        exampleDeckCode,
        ownDeckCodes,
        offendingDeckCode: ownDeckCode,
      }
    }
    if (
      sameMultiset(ownDeck.characters, exampleDeck.characters)
      && sameMultiset(ownDeck.cards, exampleDeck.cards)
    ) {
      return { kind: "same", basis: "decoded-equivalence", exampleDeckCode, ownDeckCode }
    }
  }
  return { kind: "different", basis: "decoded-equivalence", exampleDeckCode, ownDeckCodes }
}
