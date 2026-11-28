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

/** 冒烟产物审计：对局数、种子、座位、测量导出和逻辑字节数；不计算模型强度。 */

import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const GI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const OUT = resolve(GI_ROOT, "output/tournament-v40-flash-smoke-20261104")

interface GameRow {
  gameDir?: string
  seed: number
  planSide: 0 | 1
  winner: 0 | 1 | null
  seedPool?: { poolId?: string; pool?: string }
}

interface Summary {
  games: number
  seeds?: number[]
  seatPairs?: true
  alternateFirstPlayer: boolean
  perGame?: GameRow[]
}

interface FileSize {
  path: string
  bytes: number
}

async function filesUnder(root: string): Promise<FileSize[]> {
  if (!existsSync(root)) return []
  const out: FileSize[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) out.push({ path, bytes: (await stat(path)).size })
    }
  }
  await walk(root)
  return out
}

async function summariesUnder(root: string): Promise<Array<{ path: string; summary: Summary }>> {
  const files = (await filesUnder(root)).filter((file) => file.path.endsWith("summary.json"))
  return Promise.all(files.map(async (file) => ({
    path: file.path,
    summary: JSON.parse(await readFile(file.path, "utf-8")) as Summary,
  })))
}

function mib(bytes: number): number {
  return bytes / 1024 / 1024
}

async function main(): Promise<void> {
  const errors: string[] = []
  const inLoop = await summariesUnder(join(OUT, "battles"))
  const heldout = await summariesUnder(join(OUT, "measure"))
  const inLoopGames = inLoop.flatMap(({ summary }) => summary.perGame ?? [])
  const heldoutGames = heldout.flatMap(({ summary }) => summary.perGame ?? [])

  if (inLoop.length !== 32) errors.push(`环内 summary=${inLoop.length}，期望 32`)
  if (inLoopGames.length !== 128) errors.push(`环内 perGame=${inLoopGames.length}，期望 128`)
  if (heldout.length !== 20) errors.push(`H summary=${heldout.length}，期望 20`)
  if (heldoutGames.length !== 280) errors.push(`H perGame=${heldoutGames.length}，期望 280`)

  for (const { path, summary } of inLoop) {
    const rows = summary.perGame ?? []
    if (summary.games !== 4 || rows.length !== 4) errors.push(`${path}: 环内批不是 4 局`)
    if (!summary.alternateFirstPlayer) errors.push(`${path}: 未开先后手交替`)
    for (const side of [0, 1] as const) {
      if (rows.filter((row) => row.planSide === side).length !== 2) errors.push(`${path}: side${side} 不是 2 局`)
    }
    if (summary.seeds?.length !== 4) errors.push(`${path}: 缺 4 个显式 V seed`)
    if (!rows.every((row) => row.seedPool?.poolId === "V0" || row.seedPool?.poolId === "V1")) {
      errors.push(`${path}: 环内 seedPool 不是 V0/V1`)
    }
    for (const row of rows) {
      if (!row.gameDir) {
        errors.push(`${path}: perGame 缺 gameDir，无法核对双侧 portfolio`)
        continue
      }
      for (const [name, side] of [["plan_trace.json", row.planSide], ["plan_trace.side1.json", (1 - row.planSide) as 0 | 1]] as const) {
        const tracePath = join(dirname(path), row.gameDir, name)
        const trace = JSON.parse(await readFile(tracePath, "utf-8")) as {
          side?: number
          seed?: number
          portfolioId?: string
          routing?: string
          executedPlanId?: string
        }
        if (trace.side !== side || trace.seed !== row.seed || !trace.portfolioId || !trace.routing || !trace.executedPlanId) {
          errors.push(`${tracePath}: 双侧 portfolio/座位/seed 身份不完整`)
        }
      }
    }
  }
  const v0 = inLoopGames.filter((row) => row.seedPool?.poolId === "V0").map((row) => row.seed)
  const v1 = inLoopGames.filter((row) => row.seedPool?.poolId === "V1").map((row) => row.seed)
  if (new Set(v0).size !== 48 || v0.length !== 48) errors.push(`V0 实际 seed=${v0.length}/${new Set(v0).size}，期望 48/48`)
  if (new Set(v1).size !== 80 || v1.length !== 80) errors.push(`V1 实际 seed=${v1.length}/${new Set(v1).size}，期望 80/80`)
  if (v0.some((seed) => v1.includes(seed))) errors.push("V0 与 V1 raw seed 重叠")

  const expectedH = new Set(Array.from({ length: 140 }, (_, i) => 91_000_000 + i))
  const actualH = heldoutGames.map((row) => row.seed)
  if (new Set(actualH).size !== 140 || actualH.some((seed) => !expectedH.has(seed))) {
    errors.push("H 实际 raw seed 与预注册 140 seed 清单不一致")
  }
  for (const { path, summary } of heldout) {
    const rows = summary.perGame ?? []
    if (summary.games !== 14 || rows.length !== 14 || summary.seatPairs !== true) {
      errors.push(`${path}: H 批不是 14 局 seatPairs`)
    }
    const bySeed = new Map<number, GameRow[]>()
    for (const row of rows) bySeed.set(row.seed, [...(bySeed.get(row.seed) ?? []), row])
    if (bySeed.size !== 7) errors.push(`${path}: H seed 数=${bySeed.size}，期望 7`)
    for (const [seed, pair] of bySeed) {
      if (pair.length !== 2 || pair.filter((row) => row.planSide === 0).length !== 1 || pair.filter((row) => row.planSide === 1).length !== 1) {
        errors.push(`${path}: seed ${seed} 未严格交换两侧各一次`)
      }
    }
  }
  if (actualH.some((seed) => v0.includes(seed) || v1.includes(seed))) errors.push("H 与 V raw seed 重叠")

  const resultPaths = ["results.symmetric.json", "results.anchor.json"]
  const resultRows = [] as Array<Record<string, unknown>>
  for (const name of resultPaths) {
    const path = join(OUT, "measure", name)
    if (!existsSync(path)) {
      errors.push(`缺测量导出 ${name}`)
      continue
    }
    const rows = JSON.parse(await readFile(path, "utf-8")) as Array<Record<string, unknown>>
    if (name === "results.symmetric.json" && rows.length !== 168) errors.push(`同代导出=${rows.length}，期望 168`)
    if (name === "results.anchor.json" && rows.length !== 112) errors.push(`跨代导出=${rows.length}，期望 112`)
    resultRows.push(...rows)
  }
  for (const [index, row] of resultRows.entries()) {
    for (const field of ["seed", "seedCluster", "matchup", "planSide", "period"]) {
      if (row[field] === undefined) errors.push(`测量导出第 ${index} 行缺 ${field}`)
    }
  }

  const statePath = join(OUT, "state.json")
  const state = JSON.parse(await readFile(statePath, "utf-8")) as { failures?: unknown[]; done?: Record<string, unknown> }
  if ((state.failures ?? []).length !== 0) errors.push(`state.failures=${state.failures?.length}`)

  const authorHarnessFiles = (await filesUnder(join(OUT, "plans"))).filter((file) => {
    const name = file.path.split(/[\\/]/).pop() ?? ""
    return /^(?:general|single)\..*\.r0\.json\.harness\.json$/.test(name)
  })
  if (authorHarnessFiles.length !== 12) errors.push(`r0 author harness=${authorHarnessFiles.length}，期望 12`)
  for (const file of authorHarnessFiles) {
    const harness = JSON.parse(await readFile(file.path, "utf-8")) as {
      planWritten?: boolean
      artifactQuality?: { status?: string; admissible?: boolean; scopeComplete?: boolean }
    }
    if (harness.planWritten !== true || harness.artifactQuality?.status !== "final"
      || harness.artifactQuality.admissible !== true || harness.artifactQuality.scopeComplete !== true) {
      errors.push(`${file.path}: r0 author 产物未满足 final/admissible/scopeComplete/planWritten`)
    }
  }
  for (const round of [0, 1] as const) {
    const snapshots = (await filesUnder(join(OUT, "portfolios"))).filter((file) => file.path.endsWith(`portfolio.r${round}.json`))
    if (snapshots.length !== 4) errors.push(`portfolio.r${round}.json=${snapshots.length}，期望 4`)
  }

  const files = await filesUnder(OUT)
  const sizeOf = (name: string): number => files.filter((file) => relative(OUT, file.path).replaceAll("\\", "/").startsWith(`${name}/`)).reduce((sum, file) => sum + file.bytes, 0)
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0)
  const battleBytes = sizeOf("battles")
  const measureBytes = sizeOf("measure")
  const report = {
    schema: "tournament-v40-smoke-audit/1",
    ok: errors.length === 0,
    errors,
    games: { inLoop: inLoopGames.length, heldout: heldoutGames.length, total: inLoopGames.length + heldoutGames.length },
    batches: { inLoop: inLoop.length, heldout: heldout.length },
    seeds: { V0: new Set(v0).size, V1: new Set(v1).size, H: new Set(actualH).size, seatPairsVerified: errors.length === 0 },
    resultRows: resultRows.length,
    authorHarness: authorHarnessFiles.length,
    stateFailures: state.failures?.length ?? 0,
    bytes: {
      total: totalBytes,
      plans: sizeOf("plans"),
      portfolios: sizeOf("portfolios"),
      battles: battleBytes,
      evidence: sizeOf("evidence"),
      measure: measureBytes,
      other: totalBytes - ["plans", "portfolios", "battles", "evidence", "measure"].reduce((sum, name) => sum + sizeOf(name), 0),
    },
    perGameMiB: {
      inLoop: inLoopGames.length === 0 ? null : mib(battleBytes) / inLoopGames.length,
      heldout: heldoutGames.length === 0 ? null : mib(measureBytes) / heldoutGames.length,
    },
    formalAProjection: {
      note: "仅按冒烟逻辑字节线性外推；不含 NTFS 分配粒度、正式代际增加的计划/证据和临时文件，不是强度结论",
      usingPerGameMiB: mib(battleBytes) / Math.max(1, inLoopGames.length) * 36_320 / 1024
        + mib(measureBytes) / Math.max(1, heldoutGames.length) * 62_440 / 1024,
    },
  }
  await mkdir(OUT, { recursive: true })
  await writeFile(join(OUT, "smoke-audit.json"), `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  const lines = [
    "# V4.0 两模型两卡组 r0/r1 冒烟审计",
    "",
    `- 结论：${report.ok ? "链路通过" : "未通过"}；本报告不裁决模型或卡组强度。`,
    `- 对局：环内 ${inLoopGames.length}/128；H ${heldoutGames.length}/280；测量导出 ${resultRows.length}/280 行。`,
    `- 种子：V0=${new Set(v0).size}/48，V1=${new Set(v1).size}/80，H=${new Set(actualH).size}/140；H 每格 7 seed × 两侧。`,
    `- 准入：r0 author harness=${authorHarnessFiles.length}/12；portfolio.r0/r1 快照各 4 份。`,
    `- 失败：state.failures=${state.failures?.length ?? 0}。`,
    `- 逻辑体积：总计 ${mib(totalBytes).toFixed(2)} MiB；环内 ${mib(battleBytes).toFixed(2)} MiB；H ${mib(measureBytes).toFixed(2)} MiB。`,
    `- 单局：环内 ${(mib(battleBytes) / Math.max(1, inLoopGames.length)).toFixed(3)} MiB；H ${(mib(measureBytes) / Math.max(1, heldoutGames.length)).toFixed(3)} MiB。`,
    `- 方案 A 对局目录线性外推：${report.formalAProjection.usingPerGameMiB.toFixed(1)} GiB（未含计划、证据、临时文件与分配粒度）。`,
    "",
    ...(errors.length === 0 ? ["全部预注册审计项通过。"] : ["## 错误", ...errors.map((error) => `- ${error}`)]),
  ]
  await writeFile(join(OUT, "SMOKE-REPORT.md"), `${lines.join("\n")}\n`, "utf-8")
  console.log(lines.join("\n"))
  if (errors.length > 0) process.exit(1)
}

await main()
