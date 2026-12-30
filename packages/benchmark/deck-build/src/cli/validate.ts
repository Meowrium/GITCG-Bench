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
 * Standalone deck code or JSON legality validator CLI.
 *
 * Usage:
 *   pnpm deck-build:validate --version v6.3.0 (--code <deckCode> | --json <path>) [--lang CHS|EN] [--help]
 */

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Deck } from "@gi-tcg/core"
import { formatDeckSummary, loadVersionCardPool } from "../catalog"
import { evaluateDeckStatic } from "../eval-static"
import { DeckBuildError, type BuildTask, type CatalogLanguage } from "../types"
import { decodeDeckSafe, parseDeckOutput } from "../validator"
import { parseVersion } from "../version"

interface CliArgs {
  version: string
  code?: string
  jsonPath?: string
  lang: CatalogLanguage
}

function printUsage(): void {
  console.log(
    [
      "Usage: pnpm deck-build:validate --version <ver> (--code <deckCode> | --json <path>) [--lang CHS|EN]",
      "",
      "Options:",
      "  --version <ver>   Game version (e.g. v6.3.0, v6.3, 6.3)",
      "  --code <code>     Deck sharing code to validate",
      "  --json <path>     Path to a deck JSON file (canonical or flat card array)",
      "  --lang CHS|EN     Display language for summary (default: CHS)",
      "  --help, -h        Show this help text",
    ].join("\n"),
  )
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index]
  if (value === undefined) {
    throw new DeckBuildError(`Missing value for ${flag}`)
  }
  return value
}

function parseArgs(argv: string[]): CliArgs {
  let version: string | undefined
  let code: string | undefined
  let jsonPath: string | undefined
  let lang: CatalogLanguage = "CHS"

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === "--") continue
    switch (token) {
      case "--help":
      case "-h":
        printUsage()
        process.exit(0)
        break
      case "--version":
      case "-v":
        version = requireValue(argv, ++i, token)
        break
      case "--code":
        code = requireValue(argv, ++i, token)
        break
      case "--json":
        jsonPath = requireValue(argv, ++i, token)
        break
      case "--lang": {
        const raw = requireValue(argv, ++i, token).toUpperCase()
        if (raw !== "CHS" && raw !== "EN") {
          throw new DeckBuildError(`--lang must be CHS or EN, got: ${raw}`)
        }
        lang = raw
        break
      }
      default:
        throw new DeckBuildError(`Unknown argument: ${token}`)
    }
  }

  if (!version) {
    throw new DeckBuildError("Missing required --version flag")
  }
  if ((code && jsonPath) || (!code && !jsonPath)) {
    throw new DeckBuildError("Provide exactly one of --code <deckCode> or --json <path>")
  }

  return { version, code, jsonPath, lang }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const version = parseVersion(args.version)
  const pool = await loadVersionCardPool(version, args.lang)

  let deck: Deck
  if (args.code) {
    deck = decodeDeckSafe(args.code)
  } else {
    const raw = readFileSync(resolve(args.jsonPath!), "utf-8")
    const parsed = parseDeckOutput(JSON.parse(raw))
    if (!parsed.deck) {
      console.error(`Invalid deck JSON: ${parsed.error ?? "failed to parse"}`)
      process.exit(1)
    }
    deck = parsed.deck
  }

  const syntheticTask: BuildTask = {
    id: "cli-validate",
    kind: "build",
    version,
    title: "Standalone validation",
    brief: "Standalone deck validation",
  }
  const result = evaluateDeckStatic(deck, syntheticTask, pool)
  console.log(`=== Deck Validation (${version}) ===`)
  console.log(`Legal: ${result.legal ? "YES" : "NO"}`)
  console.log(`Deck code: ${result.deckCode ?? "(unavailable)"}`)
  console.log(`Roundtrip OK: ${result.deckCodeRoundtripOk ? "yes" : "no"}`)
  console.log("")
  console.log(formatDeckSummary(deck, pool))
  console.log("")
  const m = result.metrics
  console.log(
    `Metrics: unique=${m.uniqueActionCards} | 2-copy=${m.twoCopyCount} | 1-copy=${m.oneCopyCount} | ` +
      `avgCost=${m.costCurve.avgCost.toFixed(2)} | unusableWeapons=${m.unusableWeaponCount}`,
  )
  console.log(
    `Cost curve: 0=${m.costCurve.c0}, 1=${m.costCurve.c1}, 2=${m.costCurve.c2}, 3+=${m.costCurve.c3Plus}`,
  )

  if (result.issues.length > 0) {
    console.log("\nIssues:")
    for (const issue of result.issues) {
      const cardNote = issue.cardId !== undefined ? ` [card ${issue.cardId}]` : ""
      console.log(`  [${issue.severity.toUpperCase()}] ${issue.code}${cardNote}: ${issue.message}`)
    }
  } else {
    console.log("\nIssues: none")
  }

  process.exit(result.legal ? 0 : 1)
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
