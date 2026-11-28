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

export type DigestK = 2 | 3 | 4
export type DigestScope = "across_groups" | "per_group"
export interface P1Config {
  digestMode?: "stratified_coherent"
  digestK?: DigestK
  digestScope?: DigestScope
  reflectTwoStage?: true
}

/** Return only explicitly enabled behavior; all-off tournament snapshots retain their legacy shape. */
export function readP1Config(raw: Record<string, unknown>): P1Config {
  const result: P1Config = {}
  if (raw.digestMode !== undefined && raw.digestMode !== "uniform_all" && raw.digestMode !== "stratified_coherent") throw new Error("digestMode requires uniform_all or stratified_coherent")
  if (raw.reflectTwoStage !== undefined && typeof raw.reflectTwoStage !== "boolean") throw new Error("reflectTwoStage requires a boolean")
  if (raw.reflectTwoStage === true) result.reflectTwoStage = true
  if (raw.digestMode === "stratified_coherent") result.digestMode = raw.digestMode
  if (raw.digestK !== undefined) {
    if (!result.digestMode || !(raw.digestK === 2 || raw.digestK === 3 || raw.digestK === 4)) throw new Error("digestK requires stratified_coherent and an integer from 2 to 4")
    result.digestK = raw.digestK
  }
  if (raw.digestScope !== undefined) {
    if (!result.digestMode || !(raw.digestScope === "across_groups" || raw.digestScope === "per_group")) throw new Error("digestScope requires stratified_coherent and across_groups or per_group")
    result.digestScope = raw.digestScope
  }
  return result
}

export function parseP1Flags(argv: readonly string[], replaySearch = false) {
  const get = (flag: string) => {
    const i = argv.indexOf(flag)
    if (i < 0) return undefined
    if (i !== argv.lastIndexOf(flag) || !argv[i+1] || argv[i+1]!.startsWith("--")) throw new Error(`${flag} requires exactly one value`)
    return argv[i+1]
  }
  const twoStage = get("--reflect-two-stage"), k = get("--digest-k")
  if (twoStage !== undefined && twoStage !== "off" && twoStage !== "on") throw new Error("--reflect-two-stage requires on or off")
  if (k !== undefined && !/^[234]$/.test(k)) throw new Error("--digest-k requires 2, 3, or 4")
  const parsed = readP1Config({digestMode:get("--digest-mode"),digestScope:get("--digest-scope"),digestK:k === undefined ? undefined : Number(k),reflectTwoStage:twoStage === "on"})
  const model = get("--evidence-owner-model"), index = get("--evidence-owner-deck-index")
  let sourceAuthority: { model: string; deckIndex: number; targetRound: number } | undefined
  if (model !== undefined || index !== undefined) {
    const round = get("--round")
    if (!parsed.digestMode && !parsed.reflectTwoStage && !replaySearch) throw new Error("evidence owner options require an active P1 path")
    if (!model || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(model) || model.includes("..") || model.includes("__vs__")) throw new Error("invalid --evidence-owner-model")
    if (index === undefined || !/^(?:0|[1-9][0-9]*)$/.test(index) || !Number.isSafeInteger(Number(index))) throw new Error("--evidence-owner-deck-index requires a nonnegative integer")
    if (!round || !/^[1-9][0-9]*$/.test(round) || !Number.isSafeInteger(Number(round))) throw new Error("evidence owner options require a positive --round")
    sourceAuthority = {model,deckIndex:Number(index),targetRound:Number(round)}
  }
  return {...(sourceAuthority ? {sourceAuthority} : {}),digestMode:parsed.digestMode ?? "uniform_all" as const,digestK:parsed.digestK ?? 4 as const,digestScope:parsed.digestScope ?? "across_groups" as const,reflectTwoStage:parsed.reflectTwoStage === true}
}
