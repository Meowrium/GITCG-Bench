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

import { VERSIONS, type Version } from "@gi-tcg/core"
import { DeckBuildError } from "./types"

const VERSION_SET = new Set<string>(VERSIONS)
const SEMVER_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/

function parseSemverTuple(raw: string): [number, number, number] | null {
  const m = SEMVER_RE.exec(raw.trim())
  if (!m) return null
  return [
    Number.parseInt(m[1]!, 10),
    Number.parseInt(m[2]!, 10),
    Number.parseInt(m[3] ?? "0", 10),
  ]
}

function compareVersionStrings(a: string, b: string): number {
  const pa = parseSemverTuple(a)
  const pb = parseSemverTuple(b)
  if (pa && pb) {
    if (pa[0] !== pb[0]) return pa[0] - pb[0]
    if (pa[1] !== pb[1]) return pa[1] - pb[1]
    return pa[2] - pb[2]
  }
  return a.localeCompare(b)
}

/**
 * Normalize version strings such as "6.3", "v6.3", "6.3.0", or "v6.3.0"
 * into a canonical Version in @gi-tcg/core VERSIONS.
 */
export function parseVersion(raw: string): Version {
  const trimmed = raw.trim()
  if (VERSION_SET.has(trimmed)) {
    return trimmed as Version
  }
  const tuple = parseSemverTuple(trimmed)
  if (tuple) {
    const normalized = `v${tuple[0]}.${tuple[1]}.${tuple[2]}`
    if (VERSION_SET.has(normalized)) {
      return normalized as Version
    }
  }
  throw new DeckBuildError(
    `Invalid or unsupported game version "${raw}". Supported range: ${VERSIONS[0]}..${VERSIONS[VERSIONS.length - 1]}`,
  )
}

/**
 * Compute the highest index in DeckData.allVersions whose version is <= target.
 * Uses numeric version comparison rather than indexOf so patch versions missing
 * from deck.json (such as "v4.6.1") and future versions (such as "v7.0.0") work safely.
 */
export function getMaxDeckDataVersionIndex(
  allVersions: readonly string[],
  target: Version,
): number {
  let maxIdx = -1
  for (let i = 0; i < allVersions.length; i++) {
    const v = allVersions[i]
    if (v !== undefined && compareVersionStrings(v, target) <= 0) {
      maxIdx = i
    }
  }
  return maxIdx
}
