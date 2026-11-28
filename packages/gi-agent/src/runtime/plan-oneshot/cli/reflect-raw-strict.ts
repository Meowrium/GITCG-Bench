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

import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { validateStrictPlan, type ResolvedPortfolio } from "../portfolio.js"

interface RawPortfolio {
  general: unknown
  singles: ReadonlyArray<{ label: string; opponentDeckCode: string; plan: unknown }>
}

export function strictReflectFlags(argv: string[], portfolio: string | undefined, patch: boolean, evidence: string) {
  const enabled = (flag: string) => {
    const i = argv.indexOf(flag)
    if (i === -1) return false
    if (i !== argv.lastIndexOf(flag) || !["on", "off"].includes(argv[i + 1]!)) throw new Error(`${flag} requires exactly one on|off value`)
    return argv[i + 1] === "on"
  }
  const reflectStrictValidation = enabled("--reflect-strict-validation")
  const reflectRepairOnce = enabled("--reflect-repair-once")
  if (reflectStrictValidation && (!portfolio || !patch || evidence !== "engine-only")) throw new Error("--reflect-strict-validation on requires --portfolio, --patch and --evidence engine-only")
  if (reflectRepairOnce && !reflectStrictValidation) throw new Error("--reflect-repair-once on requires --reflect-strict-validation on")
  return { reflectStrictValidation, reflectRepairOnce }
}

/** All V4 opt-ins share these input invariants, independent of the raw-candidate gate and --force. */
export function checkReflectV4Inputs(groups: ReadonlyArray<{
  dir: string; plan: GamePlanV1; summary: Record<string, unknown>
}>, portfolio: ResolvedPortfolio | null) {
  const parent = portfolio?.general ?? groups[0]?.plan
  const deck = parent?.context?.deckCode
  const problems: string[] = []
  if (typeof deck !== "string" || !deck.trim()) problems.push("parent.general.context.deckCode: expected non-empty own deck")
  if (!parent?.planId?.trim()) problems.push("parent.general.planId: expected non-empty own planId")
  const check = (name: string, plan: GamePlanV1 | undefined) => {
    if (plan?.version !== "GamePlanV1") problems.push(`${name}.version: expected GamePlanV1`)
    if (plan?.context?.gameVersion !== "v4.0.0") problems.push(`${name}.context.gameVersion: expected v4.0.0`)
    if (plan?.context?.deckCode !== deck) problems.push(`${name}.context.deckCode: expected parent deck`)
  }
  check("parent.general", parent)
  for (const [i, s] of (portfolio?.singles ?? []).entries()) {
    check(`parent.singles[${i}]`, s.plan)
    // Layer labels are interpolated into output filenames; a fresh root is not enough
    // isolation if a manifest label can turn that filename into a relative path.
    if (/[/\\:\x00-\x1f]/.test(s.label)) problems.push(`parent.singles[${i}].label: expected a filename-safe layer label`)
  }
  for (const g of groups) {
    check(`${g.dir} plan`, g.plan)
    if (g.plan.planId !== parent?.planId) problems.push(`${g.dir} plan.planId: expected parent general planId`)
    if (g.summary.gameVersion !== "v4.0.0") problems.push(`${g.dir} summary.gameVersion: expected v4.0.0`)
    // plan:batch writes own planId in both side summaries. Tournament aggregate summaries
    // have no top-level planId/deckCode; their side archive and own plan bind the group.
    if (g.summary.planId !== undefined && g.summary.planId !== g.plan.planId) problems.push(`${g.dir} summary.planId: expected own planId`)
    if (g.summary.deckCode !== undefined && g.summary.deckCode !== deck) problems.push(`${g.dir} summary.deckCode: expected parent deck`)
  }
  if (problems.length) throw new Error(`reflect v4 preflight: ${problems.join("; ")}`)
}

/** Atomic reservation, not an existence check: even an empty interrupted run is never reused. */
export async function claimReflectOutput(out: string, portfolioMode: boolean) {
  const root = resolve(portfolioMode ? out : dirname(out))
  await mkdir(dirname(root), { recursive: true })
  try { await mkdir(root) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`reflect output must be a fresh directory: ${root}`)
    throw error
  }
}

/** Only write diagnostic evidence in the strict run's --out. It is never a published revision. */
export class ReflectRawStrict {
  private status: "checking" | "invalid" | "repairing" | "passed" | "repaired" = "checking"
  private repairCalls = 0
  private checks = 0
  private failures: { action: string; issues: string[]; evidence: string; merged: boolean }[] = []
  constructor(private readonly out: string, private readonly expected: { gameVersion: string; deckCode: string }) {}

  private save(file: string, value: unknown) {
    return writeFile(join(this.out, file), `${JSON.stringify(value, null, 2)}\n`, "utf8")
  }
  private persist(error?: string) {
    return this.save("reflect.strict.json", {
      status: this.status, firstPass: this.failures.length === 0 && this.checks > 0,
      repairCalls: this.repairCalls, checks: this.checks, failures: this.failures,
      issues: this.failures.at(-1)?.issues ?? [], ...(error ? { error } : {}),
    })
  }
  async claimRepair() {
    if (this.repairCalls || this.failures.length !== 1) throw new Error("strict repair unavailable")
    this.repairCalls = 1
    this.status = "repairing"
    // Persist before dispatch so an interrupted repair cannot be retried by the tournament.
    await this.persist()
  }
  async finish(realFinal: boolean, error?: string) {
    this.status = !realFinal || this.checks === 0 ? "invalid" : this.repairCalls ? "repaired" : "passed"
    await this.persist(error)
  }
  async check(action: string, submission: unknown, candidate: RawPortfolio) {
    this.checks++
    const issues = [
      { label: "general", plan: candidate.general, opponentDeckCode: null },
      ...candidate.singles.map(s => ({ ...s, label: `single:${s.label}` })),
    ].flatMap(({ label, plan, opponentDeckCode }) => {
      const issues = validateStrictPlan(plan, this.expected).issues.map(i => `${label} ${i.path}: ${i.message}`)
      const opp = (plan as { context?: { opponent?: { kind?: unknown; deckCode?: unknown } } } | null)?.context?.opponent
      if (opponentDeckCode === null && opp?.kind !== "unknown_deck") issues.push(`${label} context.opponent.kind: expected unknown_deck`)
      if (opponentDeckCode !== null && (opp?.kind !== "known_deck" || opp.deckCode !== opponentDeckCode)) issues.push(`${label} context.opponent: expected known_deck bound to ${opponentDeckCode}`)
      return issues
    })
    return issues.length ? this.reject(action, submission, candidate, issues, true) : null
  }
  async reject(action: string, submission: unknown, candidate: RawPortfolio, issues: string[], merged: boolean) {
    const dir = `strict-candidate-${this.failures.length + 1}`
    const ref = (name: string) => join(dir, name)
    await mkdir(join(this.out, dir), { recursive: true })
    await this.save(ref("submission.json"), submission)
    // Before a patch can merge, no proposed layers exist. Preserve the actual base and ops,
    // labelled as such; never claim they are a finished or successfully merged candidate.
    await this.save(ref("general.json"), candidate.general ?? null)
    const singles = []
    for (const [index, s] of candidate.singles.entries()) {
      const planRef = `single.${index}.json` // model-provided labels are not filesystem paths
      await this.save(ref(planRef), s.plan)
      singles.push({ label: s.label, opponentDeckCode: s.opponentDeckCode, planRef })
    }
    await this.save(ref("portfolio.json"), { version: "PlanPortfolioV1", generalPlan: "general.json", singles })
    this.failures.push({ action, issues, evidence: dir, merged })
    this.status = "invalid"
    await this.persist()
    return { ok: false as const, strictInvalid: true as const, issues }
  }
}
