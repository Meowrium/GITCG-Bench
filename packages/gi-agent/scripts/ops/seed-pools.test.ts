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
 * seed-pools CLI 窄测试：参数解析、audit 只读/--write/--dry-run、final-analysis 干运行不写盘、
 * 非法配置 exit 1。零引擎、零 LLM、零真实 output。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import { createFinalAnalysisRecord, writeFinalAnalysisRecord } from "../../src/runtime/plan-oneshot/final-analysis.js"
import type { SeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { resolveTournamentConfig } from "./tournament-config.js"
import { parseSeedPoolsArgs, runSeedPoolsCli } from "./seed-pools.js"

function configOf(): SeedPoolsV1 {
  const pool = (id: string, role: "evidence" | "rating" | "heldout", round: number | null, rawSeeds: number[]) => ({
    id,
    role,
    round,
    rawSeeds,
    derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)),
    visibleArtifacts: role === "evidence" ? [`battles/${id}`] : [],
  })
  return {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: "2026-11-04T00:00:00.000Z",
    pools: [
      pool("E1", "evidence", 1, [1001, 1002]),
      pool("V1", "rating", 1, [2001, 2002]),
      pool("E2", "evidence", 2, [2001, 2002]),
      pool("H1", "heldout", null, [9001, 9002]),
    ],
    rotation: [{ round: 2, evidencePoolId: "E2", ratingPoolId: "V1" }],
  }
}

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seed-pools-cli-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function silenceConsole(): void {
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
}

describe("parseSeedPoolsArgs", () => {
  it("子命令与旗标", () => {
    const args = parseSeedPoolsArgs([
      "audit",
      "--config=configs/seed-pools.json",
      "--final-analysis=a.json",
      "--final-analysis=b.json",
      "--write",
      "--dry-run",
    ])
    expect(args.command).toBe("audit")
    expect(args.configPath).toBe("configs/seed-pools.json")
    expect(args.finalAnalysisPaths).toEqual(["a.json", "b.json"])
    expect(args.write).toBe(true)
    expect(args.dryRun).toBe(true)
  })

  it("--consume 必须带 changes 与 reason；未知子命令拒绝", () => {
    expect(() => parseSeedPoolsArgs(["final-analysis", "--record=x.json", "--consume"])).toThrow(/--changes/)
    expect(() => parseSeedPoolsArgs(["bogus"])).toThrow(/未知子命令/)
  })
})

describe("audit（只读 / dry-run / 写盘）", () => {
  it("合法配置：缺省只读不写盘；--write --dry-run 仍不写盘", async () => {
    silenceConsole()
    const dir = tempDir()
    const configPath = join(dir, "seed-pools.json")
    writeFileSync(configPath, `${JSON.stringify(configOf(), null, 2)}\n`, "utf-8")
    expect(await runSeedPoolsCli(["audit", `--config=${configPath}`])).toBe(0)
    expect(existsSync(join(dir, "seed-pools.audit.json"))).toBe(false)
    expect(await runSeedPoolsCli(["audit", `--config=${configPath}`, "--write", "--dry-run"])).toBe(0)
    expect(existsSync(join(dir, "seed-pools.audit.json"))).toBe(false)
    expect(await runSeedPoolsCli(["audit", `--config=${configPath}`, "--write"])).toBe(0)
    expect(existsSync(join(dir, "seed-pools.audit.json"))).toBe(true)
  })

  it("跨池碰撞 ⇒ exit 1 且不写审计文件", async () => {
    silenceConsole()
    const dir = tempDir()
    const config = configOf()
    const broken: SeedPoolsV1 = {
      ...config,
      pools: config.pools.map((pool) => (pool.id === "H1"
        ? { ...pool, rawSeeds: [1001, 9002], derivedSeeds: [deriveGameSeeds(1001), deriveGameSeeds(9002)] }
        : pool)),
    }
    const configPath = join(dir, "seed-pools.json")
    writeFileSync(configPath, `${JSON.stringify(broken, null, 2)}\n`, "utf-8")
    expect(await runSeedPoolsCli(["audit", `--config=${configPath}`, "--write"])).toBe(1)
    expect(existsSync(join(dir, "seed-pools.audit.json"))).toBe(false)
  })
})

describe("final-analysis 干运行", () => {
  it("--write --dry-run 不改记录文件；真实写回才更新", async () => {
    silenceConsole()
    const dir = tempDir()
    const recordPath = join(dir, "final.json")
    const record = createFinalAnalysisRecord({
      analysisId: "final-1",
      heldoutPoolId: "H1",
      deriveVersion: 1,
      heldoutFrozenAt: "2026-11-04T00:00:00.000Z",
      preregisteredAt: "2026-11-04T01:00:00.000Z",
      preregistered: {
        question: "q",
        planIds: ["p"],
        models: [],
        analysis: "frozen-plan-rerun",
        decisionRule: "区间跨 0 不下结论",
      },
      visibleArtifacts: ["heldout/summary.json"],
    })
    writeFinalAnalysisRecord(recordPath, record)
    const before = readFileSync(recordPath, "utf-8")
    const result = await runSeedPoolsCli([
      "final-analysis",
      `--record=${recordPath}`,
      "--artifacts=heldout/summary.json",
      "--at=2026-11-04T02:00:00.000Z",
      "--write",
      "--dry-run",
    ])
    expect(result).toBe(0)
    expect(readFileSync(recordPath, "utf-8")).toBe(before)
    expect(await runSeedPoolsCli([
      "final-analysis",
      `--record=${recordPath}`,
      "--artifacts=heldout/summary.json",
      "--at=2026-11-04T02:00:00.000Z",
      "--write",
    ])).toBe(0)
    const after = JSON.parse(readFileSync(recordPath, "utf-8")) as { accesses: unknown[] }
    expect(after.accesses).toHaveLength(1)
  })
})

describe("tournament.json 的可选 seedPoolsFile（旧输入不强制使用新池）", () => {
  const DECK = "FqHByvwMF5AxyXwNF3HBh1cYFXJxHasPGkCx9MEYHKERijUeGIFBzIQcGMFR1IUdHEAA"

  function tournamentOf(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      models: [
        { name: "m", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKeyEnv: "M_KEY" },
      ],
      environments: [{ label: "v6.3", gameVersion: "v6.3.0", decks: [DECK] }],
      gamesPerCell: 1,
      rounds: 1,
      evidenceScope: "own-generations",
      seedBase: 1,
      outRoot: "output/seed-pools-config-test",
      gameArchive: { stateLogSample: 0 },
      schedule: { selfCross: false },
      ...over,
    }
  }

  it("缺省 = legacy（config 无 seedPoolsFile 键）；显式给出才落键", () => {
    const legacy = resolveTournamentConfig(tournamentOf())
    expect("seedPoolsFile" in legacy.config).toBe(false)
    const pools = resolveTournamentConfig(tournamentOf({ seedPoolsFile: "examples/seed-pools.example.json" }))
    expect(pools.config.seedPoolsFile).toBe("examples/seed-pools.example.json")
  })

  it("空路径 / 非字符串 ⇒ 校验失败", () => {
    expect(() => resolveTournamentConfig(tournamentOf({ seedPoolsFile: "  " }))).toThrow(/seedPoolsFile/)
    expect(() => resolveTournamentConfig(tournamentOf({ seedPoolsFile: 7 }))).toThrow(/seedPoolsFile/)
  })
})
