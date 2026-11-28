// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

import { validateChampionConfig, type ChampionConfig } from "./tournament-champion.js"
import { readP1Config, type P1Config } from "../../src/runtime/plan-oneshot/cli/reflect-p1-options.js"

import { readP2Config } from "../../src/runtime/plan-oneshot/cli/reflect-p2-options.js"

export interface ReflectOptions extends P1Config, ReturnType<typeof readP2Config> {
  replayManifest?: string
  replayHistoryDir?: string
  evidenceGroupSelectMode?: "legacy" | "deck_dedup_rotate"
  reflectStats?: boolean
  reflectStrictValidation?: boolean
  reflectRepairOnce?: boolean
  reflectMetrics?: boolean
  championSelection?: boolean
  champion?: ChampionConfig
}

/** Omit disabled switches from resolved snapshots, including explicit off. */
export function reflectOptions(raw: Record<string, unknown>, versions: readonly string[]): ReflectOptions {
  const result: ReflectOptions = {...readP1Config(raw),...readP2Config(raw)}
  for (const key of ["replayManifest","replayHistoryDir"] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (!result.replaySearch || typeof value !== "string" || !value.trim() || value.includes("\u0000") || value.split(/[\\/]/).includes("..")) {
      throw new Error(`${key} requires replaySearch and an explicit path without traversal`)
    }
    result[key] = value
  }
  if (result.replaySearch) {
    result.replaySearchScope ??= "same_model"
    result.maxUniqueGamesRead ??= 4
    if (raw.evidence !== undefined && raw.evidence !== "engine-only") throw new Error("replaySearch requires engine-only evidence")
    if ((result.replaySearchScope === "all_models") !== (result.replayManifest !== undefined)) throw new Error("all_models requires an operator replayManifest supplement; same_model forbids it")
    if (typeof raw.seedPoolsFile !== "string" || !raw.seedPoolsFile.trim()) throw new Error("replaySearch requires a frozen seedPoolsFile for the scheduled E pool")
  }
  if (result.digestMode === "stratified_coherent") {
    // The resolved snapshot records the effective slot budget and pooling mode.
    result.digestK ??= 4
    result.digestScope ??= "across_groups"
  }
  if (result.reflectTwoStage) {
    if (raw.reflectTurns !== undefined && (!Number.isInteger(raw.reflectTurns) || Number(raw.reflectTurns) < 3)) {
      throw new Error("reflectTwoStage requires reflectTurns >= 3")
    }
    if (raw.routeAudit !== undefined && raw.routeAudit !== "off" && raw.routeAudit !== false) {
      throw new Error("reflectTwoStage conflicts with routeAudit")
    }
  }
  if ((result.digestMode || result.reflectTwoStage) && raw.evidence !== undefined && raw.evidence !== "engine-only") {
    throw new Error("P1 reflection options require engine-only evidence")
  }
  if (raw.evidenceGroupSelectMode !== undefined && raw.evidenceGroupSelectMode !== "legacy") {
    if (raw.evidenceGroupSelectMode !== "deck_dedup_rotate") throw new Error("evidenceGroupSelectMode must be legacy or deck_dedup_rotate")
    result.evidenceGroupSelectMode = raw.evidenceGroupSelectMode
  }
  for (const name of ["reflectStats", "reflectStrictValidation", "reflectRepairOnce", "reflectMetrics", "championSelection"] as const) {
    if (raw[name] !== undefined && typeof raw[name] !== "boolean") throw new Error(`${name} must be boolean`)
    if (raw[name] === true) result[name] = true
  }
  if (Object.keys(result).length && versions.some(v => v !== "v4.0.0")) throw new Error("reflection options require explicit v4.0.0 environments")
  if (result.reflectRepairOnce && !result.reflectStrictValidation) throw new Error("reflectRepairOnce requires reflectStrictValidation")
  if (result.championSelection) {
    if (raw.strengthGate && raw.strengthGate !== "off") throw new Error("championSelection conflicts with strengthGate")
    result.champion = validateChampionConfig(raw.champion)
  } else if (raw.champion !== undefined) throw new Error("champion requires championSelection")
  return result
}
