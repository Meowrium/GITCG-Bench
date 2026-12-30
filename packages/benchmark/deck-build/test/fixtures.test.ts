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

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { loadVersionCardPool } from "../src/catalog"
import { loadOpponentPool, resolveTaskOpponents } from "../src/pools"
import type { TaskSuiteFile } from "../src/types"
import { decodeDeckSafe, validateDeckLegality } from "../src/validator"
import { parseVersion } from "../src/version"

const SAMPLE_SUITE_PATH = resolve(import.meta.dirname, "../tasks/v6.3.0-sample.json")

function loadSampleSuite(): TaskSuiteFile {
  return JSON.parse(readFileSync(SAMPLE_SUITE_PATH, "utf-8")) as TaskSuiteFile
}

describe("deck-build sample fixtures (v6.3.0-sample.json)", () => {
  it("matches schemaVersion 0.1 and contains 5 unique tasks", () => {
    const suite = loadSampleSuite()
    expect(suite.schemaVersion).toBe("0.1")
    expect(suite.name).toBe("v6.3.0-sample")
    expect(suite.tasks).toHaveLength(5)

    const ids = suite.tasks.map(t => t.id)
    expect(new Set(ids).size).toBe(5)
    for (const task of suite.tasks) {
      expect(["build", "optimize"]).toContain(task.kind)
      expect(task.title.length).toBeGreaterThan(0)
      expect(task.brief.length).toBeGreaterThan(0)
      expect(parseVersion(task.version)).toBe("v6.3.0")
    }
  })

  it("has legal v6.3.0 seed decks and target opponent decks", async () => {
    const suite = loadSampleSuite()
    const pool = await loadVersionCardPool("v6.3.0", "CHS")

    for (const task of suite.tasks) {
      if (task.kind === "build" && task.requiredCharacters) {
        for (const charId of task.requiredCharacters) {
          expect(pool.characters.has(charId), `${task.id} required char ${charId}`).toBe(true)
        }
      }

      if (task.kind === "optimize") {
        const seedDeck = decodeDeckSafe(task.seedDeckCode)
        const result = validateDeckLegality(seedDeck, pool)
        const errors = result.issues.filter(i => i.severity === "error")
        expect(result.legal, `${task.id} seed deck errors: ${JSON.stringify(errors)}`).toBe(true)
        expect(errors).toEqual([])
      }

      for (const opp of task.targetOpponents ?? []) {
        const oppDeck = decodeDeckSafe(opp.code)
        const result = validateDeckLegality(oppDeck, pool)
        const errors = result.issues.filter(i => i.severity === "error")
        expect(result.legal, `${task.id} opp ${opp.name} errors: ${JSON.stringify(errors)}`).toBe(true)
        expect(errors).toEqual([])
      }
    }
  })

  it("resolves opponentPoolRef entries cleanly", async () => {
    const suite = loadSampleSuite()
    const tasksWithPoolRef = suite.tasks.filter(t => t.opponentPoolRef !== undefined)
    expect(tasksWithPoolRef.length).toBeGreaterThan(0)

    for (const task of tasksWithPoolRef) {
      const version = parseVersion(task.version)
      const fromPool = await loadOpponentPool(task.opponentPoolRef!, version)
      expect(fromPool.length, `${task.id} pool loader opponents`).toBeGreaterThan(0)
      if (task.opponentPoolRef?.limit !== undefined) {
        expect(fromPool.length).toBeLessThanOrEqual(task.opponentPoolRef.limit)
      }
      const opponents = await resolveTaskOpponents(task, version)
      expect(opponents.length, `${task.id} resolved opponents`).toBeGreaterThan(0)
      if (task.opponentPoolRef?.limit !== undefined) {
        expect(opponents.length).toBeLessThanOrEqual(task.opponentPoolRef.limit)
      }
    }
  })
})
