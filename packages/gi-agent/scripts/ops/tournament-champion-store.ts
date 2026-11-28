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

import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { loadPortfolioWithValidation, type ResolvedPortfolio } from "../../src/runtime/plan-oneshot/portfolio.js"
import { computePlanId, stableStringify } from "../../src/runtime/plan-oneshot/validate.js"
import { isId, requireThat } from "./tournament-champion-config.js"

export const digest = (v: unknown): string => createHash("sha256").update(stableStringify(v)).digest("hex")
export const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"))
export const newJson = (path: string, value: unknown) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`, {flag: "wx"})
export async function exists(path: string) {
  try { await stat(path); return true } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e }
}
export function packPath(storeDir: string, id: string): string {
  requireThat(isId(id), "invalid stored portfolio ID")
  return resolve(storeDir, "objects", id, "portfolio.json")
}

/** Never trust the IDs declared by the source plans: the portfolio loader computes its ID from those declarations. */
export async function loadPack(path: string, deck?: string, expectedId?: string): Promise<ResolvedPortfolio> {
  const {portfolio: p} = await loadPortfolioWithValidation(path)
  requireThat(p.commonGameVersion === "v4.0.0", "all plans must declare v4.0.0")
  requireThat(expectedId === undefined || p.portfolioId === expectedId, "portfolio content ID mismatch")
  const seen = new Set<string>()
  for (const s of p.singles) {
    requireThat(!seen.has(s.opponentDeckCode), "ambiguous duplicate opponent routing")
    seen.add(s.opponentDeckCode)
  }
  for (const plan of [p.general, ...p.singles.map(s => s.plan)]) {
    requireThat(plan.version === "GamePlanV1" && plan.context.deckCode === (deck ?? p.general.context.deckCode), "wrong held deck or plan version")
    requireThat(computePlanId(plan) === plan.planId, "plan content ID mismatch")
  }
  return p
}

/** Snapshot every resolved layer, never references to a mutable generation directory. The manifest is published last. */
export async function savePack(storeDir: string, src: string, deck?: string, expectedId?: string) {
  const p = await loadPack(src, deck, expectedId)
  const path = packPath(storeDir, p.portfolioId)
  if (!(await exists(path))) {
    const dir = dirname(path)
    await mkdir(dirname(dir), {recursive:true})
    const tmp = `${dir}.tmp-${randomUUID()}`
    await mkdir(tmp)
    await newJson(join(tmp, "general.json"), p.general)
    const singles = []
    for (const [i, s] of p.singles.entries()) {
      const planRef = `single-${i}.json`
      await newJson(join(tmp, planRef), s.plan)
      singles.push({label:s.label, opponentDeckCode:s.opponentDeckCode, planRef})
    }
    await newJson(join(tmp, "portfolio.json"), {version:"PlanPortfolioV1", generalPlan:"general.json", singles})
    await rename(tmp, dir)
  }
  await loadStoredPack(storeDir, p.portfolioId, deck)
  return p.portfolioId
}

export async function loadStoredPack(storeDir: string, id: string, deck?: string) {
  const p = await loadPack(packPath(storeDir, id), deck, id)
  requireThat(p.manifest.generalPlan === "general.json" && p.singles.every((s,i) => s.planRef === `single-${i}.json`), "stored pack references outside its published layout")
  return p
}
