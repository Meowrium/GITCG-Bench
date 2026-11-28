// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { loadPortfolioWithValidation } from "../../../src/runtime/plan-oneshot/portfolio.js"
import { parseKeepParentRecovery, materializeKeepParent, keepParentArtifactValid, keepParentKeyOf } from "../../../scripts/ops/tournament-keep-parent.js"

const sourceOut = resolve("output/nesy-fm-v2-turn8-main-r2-20261126")
const auditOut = resolve("output/nesy-fm-v2-turn8-keep-parent-audit-20261128")
const config = JSON.parse(await readFile(resolve("experiments/nesy-fm-v2-turn8-20261127/main/tournament.json"), "utf8"))
const recoveryRaw = JSON.parse(await readFile(resolve("experiments/nesy-fm-v2-turn8-20261127/recovery/RECOVERY-keep-parent.json"), "utf8"))
const envs = config.environments.map((env: { label: string; gameVersion: string; decks: string[] }) => ({ ...env, deckSummaries: [] }))
const parsed = parseKeepParentRecovery(recoveryRaw, recoveryRaw.configSha256Before, config, envs)
if (!parsed.recovery) throw new Error(`recovery config invalid: ${parsed.errors.join("; ")}`)
const recovery = parsed.recovery
const rows = []
for (const unit of recovery.units) {
  const sourceDir = join(sourceOut, "portfolios", unit.model, unit.envLabel, String(unit.deckIndex))
  const auditDir = join(auditOut, "portfolios", unit.model, unit.envLabel, String(unit.deckIndex))
  await mkdir(auditDir, { recursive: true })
  await cp(join(sourceDir, "portfolio.r0.json"), join(auditDir, "portfolio.r0.json"))
  await cp(join(sourceDir, "plans"), join(auditDir, "plans"), { recursive: true })
  const source = await loadPortfolioWithValidation(join(sourceDir, "portfolio.r0.json"))
  for (const targetRound of recovery.rounds) {
    const artifact = await materializeKeepParent({
      portfolioDir: auditDir,
      targetRound,
      unit,
      approvedAt: recovery.approvedAt,
      approvedBy: recovery.approvedBy,
    })
    const key = keepParentKeyOf(unit.model, unit.envLabel, unit.deckIndex, targetRound)
    if (!keepParentArtifactValid(auditDir, targetRound, key)) throw new Error(`invalid keep-parent artifact: ${key}`)
    const target = await loadPortfolioWithValidation(join(auditDir, `portfolio.r${targetRound}.json`))
    if (target.portfolio.general.planId !== source.portfolio.general.planId) throw new Error(`general planId changed: ${key}`)
    if (artifact.normalReflectPassed !== false) throw new Error(`normal reflect flag changed: ${key}`)
    rows.push({ key, targetRound, generalPlanId: target.portfolio.general.planId, targetManifestSha256: artifact.targetManifestSha256, normalReflectPassed: artifact.normalReflectPassed })
  }
}
const report = {
  schema: "nesy-fm-keep-parent-audit/1",
  passed: true,
  sourceRound: 0,
  rounds: recovery.rounds,
  normalReflectDoneAdded: 0,
  rows,
}
await writeFile(join(auditOut, "keep-parent-audit.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")
console.log(JSON.stringify(report, null, 2))
