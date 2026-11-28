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

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, expect, it, vi } from "vitest"

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it("builds the real CHS author prompt for all four public v4.0 decks, denying fetch before imports", async () => {
  const denied = vi.fn(() => { throw new Error("fetch is forbidden") })
  vi.stubGlobal("fetch", denied)
  vi.stubEnv("GI_TCG_AUTHOR_ASSETS", "repository")
  const { authorAssetsForVersion, buildUserPrompt, parseArgs } = await import("./run-plan-author.js")
  const { RepositoryAuthorAssets } = await import("../repository-author-assets.js")
  const assets = authorAssetsForVersion("v4.0.0")
  if (!(assets instanceof RepositoryAuthorAssets)) throw new Error("expected repository data")
  expect(() => authorAssetsForVersion(undefined)).toThrow()
  expect(() => authorAssetsForVersion("v4.1.0")).toThrow()
  expect(() => authorAssetsForVersion("latest" as never)).toThrow()
  expect(() => authorAssetsForVersion("v4.0.0", "typo")).toThrow()
  const decks = JSON.parse(readFileSync(new URL("../../../../../benchmark/tree-bench/summoners-decks/4.0.json", import.meta.url), "utf8")).decks as {deckCode: string; deckName?: string}[]
  const chosen = decks.filter(d => d.deckName).slice(0, 4)
  expect(chosen.map(d => d.deckName)).toEqual(["水债", "一斗", "雷鹤", "火刻"])
  for (const { deckCode } of chosen) {
    const parsed = parseArgs(["--deck", deckCode, "--unknown", "--max-tokens", "256", "--game-version", "v4.0.0", "--out", "unused.json"])
    const user = await buildUserPrompt(parsed, null, assets, "", "")
    const { ctx, sha256 } = assets.deckDetail(deckCode)
    expect(ctx.cards).toHaveLength(30)
    expect(ctx.characterFullInfo).toHaveLength(3)
    expect(user).toContain(sha256)
    for (const c of ctx.cards) { expect(c.description).toBeTruthy(); expect(user).toContain(`${c.id} ${c.name} ×`) }
    for (const c of ctx.characterFullInfo) { expect(c.skills.length).toBeGreaterThanOrEqual(3); expect(user).toContain(`${c.id} ${c.name} |`) }
  }
  const nre = assets.getDataSync(323002)
  expect(nre.sourceFile).toBe("old_versions/v4.0.0.ts")
  expect(nre).toMatchObject({name: "便携营养袋", playCost: [{type:"void",count:2}], description: expect.stringContaining("从牌组中随机抽取1张")})
  const { createModuleResolver } = await import("./modules.js")
  const resolve = createModuleResolver("author", { assets, gameData: assets.data, cardFace: assets.table })
  const [card, char] = await resolve([{ kind: "card_detail", id: 323002 }, { kind: "character_detail", id: 1602 }])
  expect(card.content).toContain("便携营养袋 | cost 2void")
  expect(char.content).toContain("诺艾尔 | HP 10 | max energy 2")

  const { buildPortfolioComposeUserPrompt } = await import("./portfolio-compose/compose.js")
  const plan = JSON.parse(readFileSync(new URL("../../../../examples/plans/example-plan.json", import.meta.url), "utf8"))
  const composed = buildPortfolioComposeUserPrompt({ general: plan, singles: [{ plan, opponentDeckCode: chosen[1].deckCode, label: "一斗" }] })
  expect(composed).toContain("# General summary")
  expect(composed).toContain(chosen[1].deckCode)
  expect(denied).not.toHaveBeenCalled()
}, 60_000)

it("executes author CLI main in a cold process without dotenv or any network dispatch", async () => {
  const { authorAssetsForVersion, buildUserPrompt, parseArgs } = await import("./run-plan-author.js")
  const { formatPromptSidecar, authorSystemPromptFor } = await import("./plan-prompts.js")
  const dir = mkdtempSync(join(tmpdir(), "repository-author-cli-"))
  try {
    const out = join(dir, "plan.json")
    const deck = JSON.parse(readFileSync(new URL("../../../../../benchmark/tree-bench/summoners-decks/4.0.json", import.meta.url), "utf8")).decks[0].deckCode
    const argv = ["--deck", deck, "--unknown", "--game-version", "v4.0.0", "--max-tokens", "256", "--out", out]
    const args = parseArgs(argv)
    const user = await buildUserPrompt(args, null, authorAssetsForVersion("v4.0.0", "repository"), "", "")
    const system = authorSystemPromptFor({ ...args, candidates: args.candidates })
    const env: NodeJS.ProcessEnv = { NODE_ENV: "development", GI_TCG_AUTHOR_ASSETS: "repository", OPENAI_API_KEY: "test-only", OPENAI_BASE_URL: "https://offline.invalid", OPENAI_MODEL: "test-only" }
    for (const k of ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "ComSpec", "PATHEXT"]) if (process.env[k]) env[k] = process.env[k]
    const run = spawnSync(process.execPath, ["--import", new URL("./repository-author-test-guard.mjs", import.meta.url).href, "--conditions=development", "--import", "@gi-tcg/config/preload", fileURLToPath(new URL("./run-plan-author.ts", import.meta.url)), ...argv], { env, cwd: fileURLToPath(new URL("../../../../", import.meta.url)), encoding: "utf8", timeout: 45_000 })
    expect(run.status, run.error?.message ?? run.stderr).toBe(86)
    const hash = (s: string) => createHash("sha256").update(s).digest("hex")
    expect(run.stdout).toContain(`SERIALIZED ${hash(system)} ${hash(user)}`)
    expect(readFileSync(`${out}.prompt.txt`, "utf8")).toBe(formatPromptSidecar(system, user))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
