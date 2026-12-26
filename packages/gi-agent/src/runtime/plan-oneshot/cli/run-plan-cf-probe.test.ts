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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ActionValidity } from "@gi-tcg/typings"
import { afterEach, describe, expect, it } from "vitest"
import {
  actualActionLabelOf,
  chosenDescriptionOf,
  collectPoints,
  parseCfProbeArgs,
  q2AnswerOptionOf,
  questionVariants,
  traceFileNameForSide,
} from "./run-plan-cf-probe.js"

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("run-plan-cf-probe regression guards (P0-7 / P1-7)", () => {
  it("q2AnswerOptionOf treats more negative oppHpDelta as higher damage", () => {
    expect(q2AnswerOptionOf(-5, -2)).toBe("B")
    expect(q2AnswerOptionOf(-2, -5)).toBe("C")
  })

  it("chosenDescriptionOf reads discardDefId for elementalTuning", () => {
    expect(chosenDescriptionOf({ actionCase: "elementalTuning", discardDefId: 332001 })).toEqual({
      type: "elementalTuning",
      definitionId: 332001,
    })
    expect(chosenDescriptionOf({ actionCase: "elementalTuning", cardDefId: 332001 })).toBeNull()
  })

  it("actualActionLabelOf guards invalid/missing actualIndex without crashing", () => {
    const valid = [{ type: "declareEnd", validity: ActionValidity.VALID }] as never[]
    expect(actualActionLabelOf({ type: "useSkill", definitionId: 11011 }, valid, -1)).toBe("unknown")
    expect(actualActionLabelOf({ type: "useSkill", definitionId: 11011 }, valid, 99)).toBe("unknown")
    expect(actualActionLabelOf(null, valid, 0)).toBe("unknown")
  })

  it("parseCfProbeArgs parses --evidence oracle, --side 1, and non-negative --seed-base without off-by-one", () => {
    const parsed = parseCfProbeArgs(["./run", "--evidence", "oracle", "--side", "1", "--seed-base", "7"])
    expect(parsed.evidence).toBe("oracle")
    expect(parsed.side).toBe(1)
    expect(parsed.seedBase).toBe(7)
    expect(parseCfProbeArgs(["./run", "--seed-base", "0"]).seedBase).toBe(0)
    expect(traceFileNameForSide(0)).toBe("plan_trace.json")
    expect(traceFileNameForSide(1)).toBe("plan_trace.side1.json")
  })

  it("questionVariants separates Q5 positive and negative IDs to prevent collisions", () => {
    const base = {
      type: "Q5" as const,
      game: "game-0001",
      seq: 3,
      index: 4,
      side: 0 as const,
      state: {} as never,
      promptNormal: "p",
      promptBlind: "b",
      answerFormat: "yesno" as const,
      options: ["yes", "no"],
      intervention: { kind: "actionDescription" as const, action: { type: "declareEnd" as const, definitionId: 0 }, slate: "valid" as const },
    }
    const neg = questionVariants({ ...base, idTag: "neg", answer: { questionId: "", type: "Q5", feasible: false, option: "no" } })
    const pos = questionVariants({ ...base, idTag: "pos", answer: { questionId: "", type: "Q5", feasible: true, option: "yes" } })
    const allIds = [...neg.questions, ...pos.questions].map((q) => q.id)
    expect(new Set(allIds).size).toBe(4)
    expect(neg.questions.map((q) => q.id)).toEqual(["q5-neg-game-0001-3-4", "q5-neg-game-0001-3-4-blind"])
    expect(pos.questions.map((q) => q.id)).toEqual(["q5-pos-game-0001-3-4", "q5-pos-game-0001-3-4-blind"])
  })

  it("collectPoints respects --evidence oracle vs engine-only when plan_eval.json is present", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "cf-probe-collect-"))
    tempDirs.push(runDir)
    const gameDir = join(runDir, "game-0001")
    mkdirSync(gameDir, { recursive: true })
    writeFileSync(join(gameDir, "plan_eval.json"), "{}\n", "utf-8")

    const engineOnlyOracleWarnings: string[] = []
    const engineOnly = await collectPoints({
      runDir,
      side: 0,
      evidence: "engine-only",
      games: 1,
      warnings: [],
      oracleWarnings: engineOnlyOracleWarnings,
    })
    expect(engineOnlyOracleWarnings).toHaveLength(1)
    expect(engineOnly.gameCount).toBe(0)

    const oracleWarnings: string[] = []
    const warnings: string[] = []
    await collectPoints({
      runDir,
      side: 1,
      evidence: "oracle",
      games: 1,
      warnings,
      oracleWarnings,
    })
    expect(oracleWarnings).toHaveLength(0)
    // In oracle mode, the game is NOT excluded for plan_eval.json; it attempts to read plan_trace.side1.json.
    expect(warnings.some((w) => w.includes("plan_trace.side1.json"))).toBe(true)
  })
})
