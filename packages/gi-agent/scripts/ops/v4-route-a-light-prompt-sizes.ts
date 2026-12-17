// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import '@gi-tcg/core/builder'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { authorSystemPromptFor, buildReflectSystemPrompt } from '../../src/runtime/plan-oneshot/cli/plan-prompts.js'
import { buildRewriteSystemPromptV3 } from '../../src/runtime/plan-oneshot/cli/run-plan-rewrite.js'
import { defaultV3OperatorPrompts } from '../../src/runtime/plan-oneshot/evolution/v3-population-operators.js'

export function promptSizes(v4: boolean) {
  const protocol = { maxTurns: 9, moduleBudget: 12, perTurnModules: 4, maxPatchOps: 8 }
  const author = (turns: number, candidates?: number) => authorSystemPromptFor({ ...protocol, turns, candidates, compressionPrompt: 'on', strategyForm: 'v2', evolutionV3: true, evolutionV4: v4 })
  const reflect = (patch: boolean) => buildReflectSystemPrompt(true, protocol, patch, 'engine-only', 'on', 'on', [], 'off', 'off', true, v4)
  const { crossover, metaInsight, insightMapping } = defaultV3OperatorPrompts({ evolutionV4: v4 })
  const prompts = { author: author(9), oneShot: author(1), candidates: author(1, 3), reflect: reflect(false), reflectPatch: reflect(true), rewrite: buildRewriteSystemPromptV3({ ...protocol, evolutionV4: v4 }), crossover, metaInsight, insightMapping }
  return Object.fromEntries(Object.entries(prompts).map(([key, text]) => [key, { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') }]))
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) console.log(JSON.stringify({ v3: promptSizes(false), v4: promptSizes(true) }, null, 2))
