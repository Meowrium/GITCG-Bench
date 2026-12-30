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

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { Version } from "@gi-tcg/core"
import { DeckBuildError, type BaseTask, type DeckBuildTask, type OpponentDeckRef } from "./types"
import { parseVersion } from "./version"

function resolveBenchmarkRoot(): string {
  let cursor = path.dirname(new URL(import.meta.url).pathname)
  if (/^\/[A-Za-z]:\//.test(cursor)) cursor = cursor.slice(1)
  for (let i = 0; i < 12; i++) {
    const pkg = path.join(cursor, "package.json")
    if (existsSync(pkg)) {
      try {
        const json = JSON.parse(readFileSync(pkg, "utf-8")) as { name?: string }
        if (json.name === "@gi-tcg/benchmark") {
          return cursor
        }
      } catch {
        // Keep walking up
      }
    }
    cursor = path.resolve(cursor, "..")
  }
  return path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..")
}

function versionParts(version: Version): { major: string; minor: string; patch: string } {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!m) {
    throw new DeckBuildError(`Unexpected canonical version format: "${version}"`)
  }
  return { major: m[1]!, minor: m[2]!, patch: m[3]! }
}

function normalizePoolJson(data: unknown, sourceLabel: string): OpponentDeckRef[] {
  if (data === null || typeof data !== "object") {
    throw new DeckBuildError(`Invalid opponent pool JSON in ${sourceLabel}`)
  }
  const rec = data as Record<string, unknown>
  const rawDecks = Array.isArray(rec.decks) ? rec.decks : Array.isArray(data) ? data : null
  if (!rawDecks) {
    throw new DeckBuildError(`Opponent pool ${sourceLabel} does not contain a "decks" array`)
  }

  const out: OpponentDeckRef[] = []
  for (const entry of rawDecks) {
    if (entry === null || typeof entry !== "object") continue
    const d = entry as Record<string, unknown>

    // Schema 1 & 2: deck-analysis / gold-match ({ name, code })
    if (typeof d.code === "string" && d.code.trim().length > 0) {
      out.push({
        name: typeof d.name === "string" && d.name.trim() ? d.name.trim() : d.code.trim().slice(0, 12),
        code: d.code.trim(),
      })
      continue
    }

    // Schema 3: summoners-decks ({ deckCode, deckName?, characters?, numGames?, usageRate?, winRate? })
    if (typeof d.deckCode === "string" && d.deckCode.trim().length > 0) {
      const charFallback = Array.isArray(d.characters)
        ? d.characters.filter((c): c is string => typeof c === "string").join("+")
        : ""
      const name =
        typeof d.deckName === "string" && d.deckName.trim()
          ? d.deckName.trim()
          : charFallback || d.deckCode.trim().slice(0, 12)

      const metaParts: string[] = []
      if (typeof d.numGames === "number") metaParts.push(`games=${d.numGames}`)
      if (typeof d.winRate === "number") metaParts.push(`wr=${(d.winRate * 100).toFixed(1)}%`)
      if (typeof d.usageRate === "number") metaParts.push(`usage=${(d.usageRate * 100).toFixed(1)}%`)

      const ref: OpponentDeckRef = {
        name,
        code: d.deckCode.trim(),
      }
      if (metaParts.length > 0) {
        ref.metaNote = metaParts.join(" ")
      }
      out.push(ref)
    }
  }
  return out
}

function readJsonFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) {
    throw new DeckBuildError(`Opponent pool file not found: ${filePath}`)
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new DeckBuildError(`Failed to parse opponent pool file "${filePath}": ${detail}`)
  }
}

/**
 * Load and normalize an opponent deck pool from existing repo presets or an arbitrary file.
 */
export async function loadOpponentPool(
  ref: NonNullable<BaseTask["opponentPoolRef"]>,
  version: Version,
): Promise<OpponentDeckRef[]> {
  const benchRoot = resolveBenchmarkRoot()
  const { major, minor, patch } = versionParts(version)

  let filePath: string
  if (ref.preset === "deck-analysis") {
    filePath = path.join(benchRoot, "deck-analysis", "data", "deck-list.json")
  } else if (ref.preset === "gold-match") {
    const minorCandidate = path.join(benchRoot, "gold-match", `deck-list-v${major}.${minor}.json`)
    const patchCandidate = path.join(benchRoot, "gold-match", `deck-list-v${major}.${minor}.${patch}.json`)
    const fallback = path.join(benchRoot, "gold-match", "deck-list.json")
    if (existsSync(minorCandidate)) filePath = minorCandidate
    else if (existsSync(patchCandidate)) filePath = patchCandidate
    else filePath = fallback
  } else if (ref.preset === "summoners") {
    const minorCandidate = path.join(benchRoot, "tree-bench", "summoners-decks", `${major}.${minor}.json`)
    const patchCandidate = path.join(benchRoot, "tree-bench", "summoners-decks", `${major}.${minor}.${patch}.json`)
    filePath = existsSync(minorCandidate) ? minorCandidate : patchCandidate
  } else if (ref.preset === "file") {
    if (!ref.path) {
      throw new DeckBuildError(`opponentPoolRef with preset "file" requires a "path" field`)
    }
    if (path.isAbsolute(ref.path)) {
      filePath = ref.path
    } else {
      const fromCwd = path.resolve(process.cwd(), ref.path)
      filePath = existsSync(fromCwd) ? fromCwd : path.resolve(benchRoot, ref.path)
    }
  } else {
    throw new DeckBuildError(`Unknown opponent pool preset: ${String((ref as { preset?: unknown }).preset)}`)
  }

  const parsed = readJsonFile(filePath)
  const rawVer =
    typeof parsed.version === "string"
      ? parsed.version
      : typeof parsed.gameVersion === "string"
        ? parsed.gameVersion
        : null
  if (rawVer !== null && ref.preset !== "file") {
    const fileVersion = parseVersion(rawVer)
    if (fileVersion !== version) {
      throw new DeckBuildError(
        `Opponent pool "${filePath}" is for ${fileVersion}, but requested version is ${version}`,
      )
    }
  }

  const decks = normalizePoolJson(parsed, filePath)
  if (typeof ref.limit === "number" && ref.limit >= 0) {
    return decks.slice(0, ref.limit)
  }
  return decks
}

/**
 * Resolve opponent decks for a task, honoring inline targetOpponents or opponentPoolRef
 * and applying an optional maxOpponents cap.
 */
export async function resolveTaskOpponents(
  task: DeckBuildTask,
  version: Version,
  maxOpponents?: number,
): Promise<OpponentDeckRef[]> {
  let opponents: OpponentDeckRef[] = []
  if (task.targetOpponents && task.targetOpponents.length > 0) {
    opponents = task.targetOpponents.map((o) => ({ ...o }))
  } else if (task.opponentPoolRef) {
    opponents = await loadOpponentPool(task.opponentPoolRef, version)
  }
  if (typeof maxOpponents === "number" && maxOpponents >= 0) {
    return opponents.slice(0, maxOpponents)
  }
  return opponents
}
