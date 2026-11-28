// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import { portfolioManifestFileName } from "../../src/runtime/plan-oneshot/cli/portfolio-compose/quality.js"
import type { ResolvedTournament, TournamentConfig } from "./tournament-config.js"

export interface KeepParentRecoveryUnit {
  model: string
  envLabel: string
  deckIndex: number
  reason: string
}

export interface KeepParentRecovery {
  schema: "recovery-keep-parent/1"
  approvedAt: string
  approvedBy: string
  sourceRound: 0
  rounds: number[]
  units: KeepParentRecoveryUnit[]
  configSha256Before: string
  note: string
}

export interface KeepParentArtifact {
  schema: "recovery-keep-parent-artifact/1"
  key: string
  sourceRound: 0
  targetRound: number
  sourceManifest: string
  targetManifest: string
  sourceManifestSha256: string
  targetManifestSha256: string
  sourcePlans: Record<string, string>
  targetPlans: Record<string, string>
  reason: string
  approvedAt: string
  approvedBy: string
  normalReflectPassed: false
}

export function keepParentKeyOf(model: string, envLabel: string, deckIndex: number, round: number): string {
  return `evolve|${model}|${envLabel}|${deckIndex}|r${round}`
}

export function keepParentArtifactPath(portfolioDir: string, targetRound: number): string {
  return join(portfolioDir, `recovery-keep-parent.r${targetRound}.json`)
}

export function keepParentUnitOf(
  recovery: KeepParentRecovery | undefined,
  model: string,
  envLabel: string,
  deckIndex: number,
  round: number,
): KeepParentRecoveryUnit | undefined {
  if (!recovery?.rounds.includes(round)) return undefined
  return recovery.units.find((unit) => unit.model === model && unit.envLabel === envLabel && unit.deckIndex === deckIndex)
}

export function parseKeepParentRecovery(
  raw: unknown,
  configSha256: string,
  config: TournamentConfig,
  envs: ResolvedTournament["envs"],
): { recovery?: KeepParentRecovery; errors: string[] } {
  const errors: string[] = []
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { errors: ["RECOVERY-keep-parent.json 必须是 JSON 对象"] }
  const value = raw as Record<string, unknown>
  if (value.schema !== "recovery-keep-parent/1") errors.push("schema 必须是 recovery-keep-parent/1")
  if (typeof value.approvedAt !== "string" || Number.isNaN(Date.parse(value.approvedAt))) errors.push("approvedAt 缺失或不可解析")
  if (typeof value.approvedBy !== "string" || value.approvedBy.length === 0) errors.push("approvedBy 缺失")
  if (value.sourceRound !== 0) errors.push("sourceRound 必须为 0")
  if (!Array.isArray(value.rounds) || value.rounds.length === 0) {
    errors.push("rounds 必须是非空整数数组")
  } else {
    const rounds = value.rounds
    if (rounds.some((round) => !Number.isInteger(round) || (round as number) < 1 || (round as number) > config.rounds)) {
      errors.push(`rounds 只能包含 1..${config.rounds}`)
    }
    if (new Set(rounds).size !== rounds.length) errors.push("rounds 不得重复")
  }
  if (!Array.isArray(value.units) || value.units.length === 0) {
    errors.push("units 必须是非空数组")
  } else {
    const seen = new Set<string>()
    for (const [index, item] of value.units.entries()) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`units[${index}] 必须是对象`)
        continue
      }
      const unit = item as Record<string, unknown>
      const model = config.models.find((candidate) => candidate.name === unit.model)
      const env = envs.find((candidate) => candidate.label === unit.envLabel)
      if (!model) errors.push(`units[${index}].model 不存在: ${String(unit.model)}`)
      if (!env) errors.push(`units[${index}].envLabel 不存在: ${String(unit.envLabel)}`)
      if (!Number.isInteger(unit.deckIndex) || (unit.deckIndex as number) < 0 || (unit.deckIndex as number) >= (env?.decks.length ?? 0)) {
        errors.push(`units[${index}].deckIndex 无效: ${String(unit.deckIndex)}`)
      }
      if (typeof unit.reason !== "string" || unit.reason.length === 0) errors.push(`units[${index}].reason 缺失`)
      const key = `${String(unit.model)}|${String(unit.envLabel)}|${String(unit.deckIndex)}`
      if (seen.has(key)) errors.push(`units 重复: ${key}`)
      seen.add(key)
    }
  }
  if (value.configSha256Before !== configSha256) errors.push("configSha256Before 与当前 tournament.json 不一致")
  if (typeof value.note !== "string" || value.note.length === 0) errors.push("note 缺失")
  if (errors.length > 0) return { errors }
  return {
    recovery: {
      schema: "recovery-keep-parent/1",
      approvedAt: value.approvedAt as string,
      approvedBy: value.approvedBy as string,
      sourceRound: 0,
      rounds: [...new Set(value.rounds as number[])].sort((a, b) => a - b),
      units: (value.units as KeepParentRecoveryUnit[]).map((unit) => ({ ...unit })),
      configSha256Before: configSha256,
      note: value.note as string,
    },
    errors,
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export async function materializeKeepParent(input: {
  portfolioDir: string
  targetRound: number
  unit: KeepParentRecoveryUnit
  approvedAt: string
  approvedBy: string
}): Promise<KeepParentArtifact> {
  const { portfolioDir, targetRound, unit } = input
  if (!Number.isInteger(targetRound) || targetRound < 1) throw new Error("keep-parent targetRound 必须 ≥1")
  const sourceManifest = join(portfolioDir, portfolioManifestFileName(0))
  const targetManifest = join(portfolioDir, portfolioManifestFileName(targetRound))
  const artifactPath = keepParentArtifactPath(portfolioDir, targetRound)
  const key = keepParentKeyOf(unit.model, unit.envLabel, unit.deckIndex, targetRound)
  if (existsSync(artifactPath)) {
    const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as KeepParentArtifact
    if (!keepParentArtifactValid(portfolioDir, targetRound, key)) throw new Error(`keep-parent 产物校验失败: ${artifactPath}`)
    return artifact
  }
  if (existsSync(targetManifest)) throw new Error(`拒绝覆盖没有 keep-parent 审计记录的 manifest: ${targetManifest}`)

  const sourceBytes = await readFile(sourceManifest)
  const source = JSON.parse(sourceBytes.toString("utf8")) as {
    generalPlan: string
    singles: Array<{ planRef: string }>
  }
  await loadPortfolioWithValidation(sourceManifest)
  const sourcePlans: Record<string, string> = {}
  const targetPlans: Record<string, string> = {}
  const copyRef = async (sourceRef: string): Promise<string> => {
    if (!/^plans\/.+\.r0\.json$/.test(sourceRef)) throw new Error(`keep-parent 计划引用不是预期 r0 形式: ${sourceRef}`)
    const targetRef = sourceRef.replace(/\.r0\.json$/, `.r${targetRound}.json`)
    const sourcePath = join(portfolioDir, sourceRef)
    const targetPath = join(portfolioDir, targetRef)
    const bytes = await readFile(sourcePath)
    sourcePlans[sourceRef] = sha256(bytes)
    targetPlans[targetRef] = sha256(bytes)
    await mkdir(dirname(targetPath), { recursive: true })
    await writeFile(targetPath, bytes)
    return targetRef
  }
  const target = {
    ...source,
    generalPlan: await copyRef(source.generalPlan),
    singles: await Promise.all(source.singles.map(async (single) => ({ ...single, planRef: await copyRef(single.planRef) }))),
  }
  await writeFile(targetManifest, `${JSON.stringify(target, null, 2)}\n`, "utf8")
  await loadPortfolioWithValidation(targetManifest)
  const artifact: KeepParentArtifact = {
    schema: "recovery-keep-parent-artifact/1",
    key,
    sourceRound: 0,
    targetRound,
    sourceManifest: portfolioManifestFileName(0),
    targetManifest: portfolioManifestFileName(targetRound),
    sourceManifestSha256: sha256(sourceBytes),
    targetManifestSha256: sha256(await readFile(targetManifest)),
    sourcePlans,
    targetPlans,
    reason: unit.reason,
    approvedAt: input.approvedAt,
    approvedBy: input.approvedBy,
    normalReflectPassed: false,
  }
  await writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8")
  if (!keepParentArtifactValid(portfolioDir, targetRound, key)) throw new Error(`keep-parent 写入后校验失败: ${artifactPath}`)
  return artifact
}

export function keepParentArtifactValid(portfolioDir: string, targetRound: number, expectedKey: string): boolean {
  try {
    const artifactPath = keepParentArtifactPath(portfolioDir, targetRound)
    const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as KeepParentArtifact
    if (artifact.schema !== "recovery-keep-parent-artifact/1" || artifact.key !== expectedKey) return false
    if (artifact.sourceRound !== 0 || artifact.targetRound !== targetRound || artifact.normalReflectPassed !== false) return false
    const targetManifest = join(portfolioDir, portfolioManifestFileName(targetRound))
    return sha256(readFileSync(targetManifest)) === artifact.targetManifestSha256
  } catch {
    return false
  }
}
