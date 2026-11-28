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
 * dump-script-skeletons — **只读**工具：零 LLM 地把 P3 `# Script skeleton` 的**候选逐字**导出成
 * `<out>/<deck>.script-skeleton.json`，供离线读候选形态（例如为「叠加臂」手写与候选**同向**的
 * `--prompt-prefix` worked example）。
 *
 * 为什么需要它：候选形态只由核心侧推导器（牌组构成 + 卡面事实表 + 角色剖面）决定，与 LLM 无关；
 * 但正常路径要跑 `plan:author` 才会落旁档，而那条路会**先花一次 LLM 调用**。本工具把同一段
 * 装配逻辑（与 `run-plan-author.ts` 的 `meshInput` 逐字段同源）搬出来单独跑，**不联网、不落
 * 计划、不写任何 src/**。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/dump-script-skeletons.ts --out output/<批次目录> [--game-version v6.6.0]
 */

import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { Version } from "@gi-tcg/core"
import { buildCardFaceTable } from "../../src/runtime/plan-oneshot/card-face-table.js"
import { cardCountMapOf } from "../../src/runtime/plan-oneshot/fields.js"
import { deriveScriptSkeletons } from "../../src/runtime/plan-oneshot/script-skeleton.js"
import { loadCharacterSkillProfiles } from "../../src/knowledge/character-skill-profiles.js"

const DECKS: ReadonlyArray<{ label: string; code: string }> = [
  { label: "d0", code: "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA" },
  { label: "d1", code: "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA" },
  { label: "d7", code: "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA" },
]

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const get = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const outRaw = get("out")
  if (!outRaw) {
    console.error("usage: dump-script-skeletons --out <dir> [--game-version v6.6.0]")
    process.exit(1)
  }
  const giRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
  const out = resolve(giRoot, outRaw)
  const gameVersion = (get("game-version") ?? "v6.6.0") as Version
  const table = buildCardFaceTable({ gameVersion })
  const openingPriorities = new Map([...loadCharacterSkillProfiles()].map(([id, p]) => [id, p.openingPriority]))

  for (const deck of DECKS) {
    const selfDeck = DEFAULT_ASSETS_MANAGER.decode(deck.code)
    const derived = deriveScriptSkeletons({
      deckCode: deck.code,
      opponent: { kind: "mirror" },
      gameVersion,
      table,
      deckCounts: cardCountMapOf(selfDeck.cards),
      characterDefIds: selfDeck.characters,
      openingPriorities,
    })
    const file = join(out, `${deck.label}.script-skeleton.json`)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(derived, null, 2)}\n`, "utf-8")
    const r1 = derived.candidates.filter((c) => c.basedOnRule === "R1")
    console.log(`[${deck.label}] candidates=${derived.candidates.length} notes=${derived.notes.length} → ${file}`)
    for (const c of r1) {
      console.log(`  ${c.id} entry=${JSON.stringify(c.entry_when)} after_exhausted=${c.after_exhausted ?? "(default)"}`)
      c.steps.forEach((st, i) => {
        console.log(`    s${i} id=${st.id} cp=${JSON.stringify(st.checkpoint ?? [])} then=${JSON.stringify(st.then)} osm=${st.on_step_miss} ocf=${st.on_checkpoint_fail}`)
      })
    }
  }
}

try {
  await main()
} catch (e) {
  console.error(`[dump-script-skeletons] ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}
