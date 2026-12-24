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

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { reserveV3Output } from "../v3-output.js"
import { describe, expect, it } from "vitest"
import { parseArgs, parseFinalizedGeneralPlan, prepareCandidate } from "./run-plan-author.js"
import { buildPlanBatchEvolutionFlags } from "./run-plan-batch.js"
import { validateBatchRuntimeConfig } from "../batch-runner.js"
import { V3_AUTHOR_TURNS_DEFAULT } from "../evolution/v3-config.js"

const args = ["--deck", "fixture", "--unknown", "--out", "unused"]

describe("explicit evolution contract", () => {
  it("does not silently change a legacy author request", () => {
    expect(parseArgs(args)).toMatchObject({ strategyForm: "v1", turns: 1 })
    expect(parseArgs(args)).not.toHaveProperty("evolutionV3")
  })

  it("never injects a legacy General as the parent of a V3 Single", () => {
    const text = JSON.stringify({ version: "GamePlanV1", context: { deckCode: "fixture", opponent: { kind: "unknown_deck" } }, opening: {}, fallback: {} })
    expect(parseFinalizedGeneralPlan(text, "fixture").version).toBe("GamePlanV1")
    expect(() => parseFinalizedGeneralPlan(text, "fixture", true)).toThrow(/GamePlanV2/)
  })

  it("reserves stage directories atomically and never replaces a run or its sidecars", async () => {
    const temp = await mkdtemp(join(tmpdir(), "v3-reserve-"))
    try {
      const file = join(temp, "stage", "plan.json")
      await reserveV3Output(file, "file")
      await writeFile(file, "original")
      await expect(reserveV3Output(file, "file")).rejects.toMatchObject({ code: "EEXIST" })
      await expect(reserveV3Output(join(temp, "stage"), "directory")).rejects.toMatchObject({ code: "EEXIST" })
      expect(await readFile(file, "utf8")).toBe("original")
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })

  it("selects the conditional V2 protocol, not script authoring", () => {
    const options = parseArgs([...args, "--evolution-v3"])
    // 缺省 9 轮（旧行为是 3；三轮只够"声明→草稿→定稿"各一次，没有纠错余量）
    expect(options).toMatchObject({ strategyForm: "v2", optionSequences: "off", turns: V3_AUTHOR_TURNS_DEFAULT, evolutionV3: true })
    expect(options.turns).toBe(9)
    expect(() => prepareCandidate({ version: "GamePlanV1" }, options, { deck: { characters: [], cards: [] } })).toThrow(/GamePlanV2/)
  })

  it("keeps legacy defaults and explicit overrides unchanged", () => {
    // 非 V3（one-shot 对照臂）默认仍是 1 —— 这次只改 V3 的缺省，不影响旧路径
    expect(parseArgs(args).turns).toBe(1)
    // 显式 --turns 在两侧都原样生效
    expect(parseArgs([...args, "--turns", "5"]).turns).toBe(5)
    expect(parseArgs([...args, "--evolution-v3", "--turns", "5"]).turns).toBe(5)
  })

  it("author CLI 冷启动不拉 v3-config（源码模式 __name 冷启动回归）", async () => {
    // 作者 CLI 只需要三个预算数字；若再从 `evolution/v3-config` 取值，会经由它提前
    // 加载 `@gi-tcg/core`，源码模式冷启动会以 `TypeError: __name is not a function`
    // 直接崩掉（真实 CLI 子进程，连参数校验都到不了）。这里钉住"轻量取值"这条边界。
    const src = await readFile(new URL("./run-plan-author.ts", import.meta.url), "utf8")
    expect(src).not.toMatch(/evolution\/v3-config/)
    const defaults = await readFile(new URL("../evolution/v3-budget-defaults.ts", import.meta.url), "utf8")
    expect(defaults).not.toMatch(/^\s*import\s/m)
    expect(defaults).toContain("V3_AUTHOR_TURNS_DEFAULT")
    expect(defaults).toContain("V3_MODEL_DEFAULT_MAX_TOKENS")
  })

  it.each([["--turns", "2"], ["--strategy-form", "v1"], ["--option-sequences", "on"], ["--sequence-fields", "off"]])("rejects conflicting option %s %s", (flag, value) => {
    expect(() => parseArgs([...args, "--evolution-v3", flag, value])).toThrow(/evolution-v3/)
  })

  it("rejects a candidate set: V3 needs turns>=3, and --candidates already excludes --turns>1", () => {
    // V3 起草固定 turns>=3，而 `--candidates` 已与 `--turns>1` 互斥（r0 多候选仅 one-shot）。
    // ⇒ 本组合必定被拒；这里只钉 CLI 负例，不新增生产检查（同一拒绝来自既有互斥）。
    expect(() => parseArgs([...args, "--evolution-v3", "--candidates", "2"])).toThrow(/candidates/)
    // 旧互斥本身不受 V3 影响（非 V3 下同样拒绝，避免把既有约束误记成 V3 专属）
    expect(() => parseArgs([...args, "--candidates", "2", "--turns", "3"])).toThrow(/candidates/)
  })

  it("rejects strategy search and NN in a comparison without changing the old configuration", () => {
    const raw = { games: 2, seedBase: 1, outDir: "unused", opponent: { type: "nn" } }
    expect(validateBatchRuntimeConfig(raw).errors).toEqual([])
    expect(validateBatchRuntimeConfig({ ...raw, evolutionV3: true }).errors).toContainEqual(expect.stringMatching(/excludes/))
    expect(validateBatchRuntimeConfig({ ...raw, opponent: { type: "baseline" }, spendGate: {}, opponentEvolutionV3: true }).errors).toContainEqual(expect.stringMatching(/excludes/))
  })

  it("maps evolutionV3 and opponentEvolutionV3 independently in run-plan-batch CLI", async () => {
    expect(buildPlanBatchEvolutionFlags({})).toEqual({})
    expect(buildPlanBatchEvolutionFlags({ evolutionV3: true, opponentEvolutionV3: false })).toEqual({ evolutionV3: true })
    expect(buildPlanBatchEvolutionFlags({ evolutionV3: false, opponentEvolutionV3: true })).toEqual({ opponentEvolutionV3: true })
    expect(buildPlanBatchEvolutionFlags({ evolutionV3: true, opponentEvolutionV3: true })).toEqual({
      evolutionV3: true,
      opponentEvolutionV3: true,
    })
    const src = await readFile(new URL("./run-plan-batch.ts", import.meta.url), "utf-8")
    expect(src).not.toContain("config.opponentEvolutionV3 ? { evolutionV3: true }")
  })

  it("gates --v3-telemetry-prompt behind --evolution-v3 and omits it by default", () => {
    expect(parseArgs(args)).not.toHaveProperty("v3TelemetryPrompt")
    expect(() => parseArgs([...args, "--v3-telemetry-prompt"])).toThrow(/--v3-telemetry-prompt requires --evolution-v3/)
    expect(parseArgs([...args, "--evolution-v3", "--v3-telemetry-prompt"])).toMatchObject({ v3TelemetryPrompt: true })
  })
})
