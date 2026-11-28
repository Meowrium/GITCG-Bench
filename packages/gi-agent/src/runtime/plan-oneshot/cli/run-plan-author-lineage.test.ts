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
 * author 首代谱系接管：完整 one-shot 起草循环（真实 prepareCandidate + 注入 chat）。
 *
 * 钉住：模型在 draft 里自写的 parentPlanId / derivedFromPlanId 被管线清除，
 * 正常定稿与合法稿兜底（salvage）两条路径都得到 parent=null、无 derived 的确定结果。
 */

import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { computePlanId } from "../validate.js"
import { prepareCandidate, runOneShotDrafting, type OneShotDraftingDeps } from "./run-plan-author.js"

const DECK = "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA"
const cleanups: string[] = []
afterEach(async () => {
  while (cleanups.length > 0) await rm(cleanups.pop()!, { recursive: true, force: true })
})

function draftWithFakeLineage(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "modelPlaceholder",
    parentPlanId: "173c2fa910c1",
    derivedFromPlanId: "deadbeefcafe",
    createdAt: "2026-10-26T00:00:00.000Z",
    author: "model",
    context: { deckCode: DECK, opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 5, when: [], then: { action_case: "declareEnd" }, reason: "r5" }],
    fallback: { policy: "conservative" },
  }
}

function deps(chat: OneShotDraftingDeps["chat"]) {
  const deck = DEFAULT_ASSETS_MANAGER.decode(DECK)
  const validCtx = { deck, opponentDeck: undefined }
  const args = {
    deck: DECK,
    opponent: { kind: "unknown_deck" },
    out: "",
    author: "test",
    repair: 0,
    thinking: false,
    temperature: 0.2,
    seed: 7,
    model: "mock",
    anchor: false,
    maxTokens: 4096,
    maxTokensSource: "cli",
    stream: false,
    turns: 1,
    moduleBudget: 0,
    perTurnModules: 0,
    gameVersion: "v4.8.0",
  } as unknown as Parameters<typeof prepareCandidate>[1]
  return {
    out: "",
    repair: 0,
    system: "system",
    user: "user",
    seed: 7,
    chat,
    prepare: (parsed: unknown) => prepareCandidate(parsed, args, validCtx),
    validate: () => ({ ok: true, issues: [] }),
    lint: () => [],
  }
}

async function tempOut(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "author-lineage-"))
  cleanups.push(dir)
  return join(dir, "plan.json")
}

describe("author 首代谱系接管（one-shot 循环）", () => {
  it("模型自写 parent/derived ⇒ 定稿清除，planId 由内容重算", async () => {
    const out = await tempOut()
    const d = deps(async () => ({ content: JSON.stringify(draftWithFakeLineage()) }))
    const result = await runOneShotDrafting({ ...d, out })
    expect(result.plan).toBeDefined()
    const plan = result.plan!
    expect(plan.parentPlanId).toBeNull()
    expect("derivedFromPlanId" in plan).toBe(false)
    expect(plan.planId).toBe(computePlanId(plan))
    const written = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
    expect(written.parentPlanId).toBeNull()
    expect("derivedFromPlanId" in written).toBe(false)
  })

  it("合法稿兜底（attempt 0 合法、attempt 1 坏 JSON）⇒ 采用的稿同样已清除谱系", async () => {
    const out = await tempOut()
    let call = 0
    const d = deps(async () => {
      call++
      return call === 1
        ? { content: JSON.stringify(draftWithFakeLineage()) }
        : { content: "{not json" }
    })
    // attempt 0 合法但带 lint finding ⇒ 回注重试；attempt 1 坏 JSON ⇒ 合法稿兜底。
    const result = await runOneShotDrafting({
      ...d,
      out,
      repair: 1,
      lint: () => [{ kind: "chain", path: "opening", message: "probe finding" }],
    })
    expect(result.fellBackToAttempt).toBe(0)
    expect(result.plan).toBeDefined()
    expect(result.plan!.parentPlanId).toBeNull()
    expect("derivedFromPlanId" in result.plan!).toBe(false)
  })
})
