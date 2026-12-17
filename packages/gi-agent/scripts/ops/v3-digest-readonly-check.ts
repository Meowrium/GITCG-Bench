// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Read-only V3 digest size benchmark. */
import { resolve } from "node:path"
import { extractFullDigest } from "../../src/runtime/plan-oneshot/cli/evidence-extract.js"

const runDir = resolve(process.argv[process.argv.indexOf("--run") + 1]!)
const extreme = new Set((process.argv[process.argv.indexOf("--extreme-games") + 1] ?? "").split(",").filter(Boolean))
const budgets = (process.argv[process.argv.indexOf("--budgets") + 1] ?? "32,48,64,80").split(",").map(Number)
const rows = []
for (const maxLines of budgets) {
  const digest = await extractFullDigest(runDir, 0, {
    evidence: "engine-only",
    maxLines,
    ...(extreme.size > 0 ? { v3Compact: { extremeGameDirs: extreme } } : {}),
  })
  rows.push({ maxLines, lines: digest.lines.length, bytes: Buffer.byteLength(digest.lines.join("\n"), "utf8"), omittedAligned: digest.omittedAligned, omittedPoints: digest.omittedPoints })
}
console.log(JSON.stringify({ runDir, rows }, null, 2))
