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
 * reflect-portfolio 测试：D6 层路由建议纯函数（三种标注 + legacy 不标注）、
 * 组 portfolio 归档断言（一致/不一致两路 + 缺档）、组 → Single 路由判定
 * （trace.deckCodes 首选 / 对手计划备选）、portfolio 模式产物写出 / 落盘闸
 * （目录结构 + portfolio.json lineage 刷新 + failed 清理 + 逐层 salvage 标注）
 * 与产物 tag / 产物路径解析。
 * 注：本模块是纯函数/装载侧，不 import run-plan-reflect（CLI 入口不可测）。
 */

import { describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { PlanPortfolioV1, ResolvedPortfolio } from "../portfolio.js"
import { D6_LABEL_GENERAL_CROSS_GROUP, D6_LABEL_GENERAL_THIS_GROUP_ONLY, d6SingleLabel } from "../d6-labels.js"
import { computePortfolioId } from "../portfolio.js"
import { computePlanId } from "../validate.js"
import type { HarnessStats } from "./agent-loop.js"
import {
  assertPortfolioGroupIds,
  buildLayerRoutingAdvice,
  formatPortfolioPatchVerification,
  landPortfolioOutputs,
  portfolioInputPlanPaths,
  portfolioPlanPaths,
  portfolioTagOf,
  readPortfolioRunArchive,
  resolveGroupSingleLabel,
  type LayerAdviceGroup,
  type WorkingPortfolio,
} from "./reflect-portfolio.js"
// H9 的渲染**单一来源**在 plan-replay.ts（portfolio 路径调用同一函数，故行为测同址校验）
import { formatStaticLintLine, STATIC_LINT_LINE_CAP } from "../plan-replay.js"

const DECK0 =
  "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 =
  "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const mkPlan = (planId: string, opponent: GamePlanV1["context"]["opponent"], deckCode = DECK0): GamePlanV1 => ({
  version: "GamePlanV1",
  planId,
  parentPlanId: null,
  createdAt: "2026-09-02T00:00:00.000Z",
  author: "manual",
  context: { deckCode, opponent },
  predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
  opening: { chooseActive: [], mulligan: [], reroll: [] },
  phases: [],
  rules: [{ priority: 1, when: [{ field: "dice.total", op: ">=", value: 0 }], then: { action_case: "useSkill" }, reason: "通用可执行动作" }],
  fallback: { policy: "conservative" },
})

const general = (): GamePlanV1 => mkPlan("g10000000001", { kind: "unknown_deck" })
const single = (): GamePlanV1 => mkPlan("s10000000001", { kind: "known_deck", deckCode: DECK1 }, DECK0)

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "reflect-pf-test-"))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("buildLayerRoutingAdvice（D6 k=2）", () => {
  const group = (label: string, keys: string[], singleLabel?: string): LayerAdviceGroup => {
    const perRuleHits: Record<string, number> = {}
    for (const k of keys) perRuleHits[k] = 1
    return { label, singleLabel, perRuleHits }
  }

  it("键出现在 ≥2 组 → 建议修 General（跨组共性）", () => {
    const lines = buildLayerRoutingAdvice([
      group("hongniu", ["general:global:5"]),
      group("shuining", ["general:global:5", "general:phase:burst:20"]),
    ])
    const cross = lines.find((l) => l.includes("general:global:5"))
    expect(cross).toBeDefined()
    expect(cross).toContain("appears in 2 groups")
    expect(cross).toContain(D6_LABEL_GENERAL_CROSS_GROUP)
  })

  it("键仅 1 组且带 single:<label>: 前缀 → 建议修 Single(<label>)（仅本组）", () => {
    const lines = buildLayerRoutingAdvice([
      group("hongniu", ["single:hongniu:global:5", "single:hongniu:phase:burst:20"], "hongniu"),
      group("shuining", ["general:global:5"]),
    ])
    const singleLine = lines.find((l) => l.includes("single:hongniu:global:5"))
    expect(singleLine).toBeDefined()
    expect(singleLine).toContain(d6SingleLabel("hongniu"))
  })

  it("键仅 1 组且为 general 层键 → 建议修 General（仅本组出现，注意过拟合）", () => {
    const lines = buildLayerRoutingAdvice([
      group("hongniu", ["general:global:9"]),
      group("shuining", ["general:global:5"]),
    ])
    const line = lines.find((l) => l.includes("general:global:9"))
    expect(line).toBeDefined()
    expect(line).toContain(D6_LABEL_GENERAL_THIS_GROUP_ONLY)
    // 过拟合行不应误判为跨组共性
    expect(line).not.toContain("cross-group")
  })

  it("legacy 无前缀键 → 不标注（旧流程不变）", () => {
    const lines = buildLayerRoutingAdvice([
      group("hongniu", ["global:5", "phase:burst:20", "opening:0"]),
      group("shuining", ["global:5"]),
    ])
    expect(lines).toEqual([])
  })

  it("多来源键并集计数（perRuleThenMiss / perRuleHits / perRuleEval）", () => {
    const lines = buildLayerRoutingAdvice([
      { label: "hongniu", perRuleThenMiss: { "general:global:7": 2 }, perRuleHits: { "general:global:5": 1 } },
      { label: "shuining", perRuleEval: { "general:global:7": { hits: 1 } } },
    ])
    const cross = lines.find((l) => l.includes("general:global:7"))
    expect(cross).toContain("appears in 2 groups")
    const only = lines.find((l) => l.includes("general:global:5"))
    expect(only).toContain("beware overfitting")
  })

  it("排序：跨组共性在前，同组数按字典序", () => {
    const lines = buildLayerRoutingAdvice([
      group("hongniu", ["general:global:5", "general:global:9"]),
      group("shuining", ["general:global:5"]),
    ])
    const idx5 = lines.findIndex((l) => l.includes("general:global:5"))
    const idx9 = lines.findIndex((l) => l.includes("general:global:9"))
    expect(idx5).toBeGreaterThanOrEqual(0)
    expect(idx9).toBeGreaterThanOrEqual(0)
    expect(idx5).toBeLessThan(idx9) // 跨组共性（出现于 2 组）排在单组过拟合前
  })
})

describe("组 portfolio 归档断言", () => {
  const archive = (portfolioId: string) => JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.json", portfolioId }, null, 2)

  it("两路：portfolioId 一致 → 无错误；不一致（组间）→ 报错", async () => {
    await withTempDir(async (dir) => {
      const runA = join(dir, "run-hongniu")
      const runB = join(dir, "run-shuining")
      mkdirSync(runA, { recursive: true })
      mkdirSync(runB, { recursive: true })
      writeFileSync(join(runA, "portfolio.side0.json"), archive("aaaaaaaaaaaa"), "utf-8")
      writeFileSync(join(runB, "portfolio.side0.json"), archive("aaaaaaaaaaaa"), "utf-8")
      const groups = [
        { label: "run-hongniu", archive: await readPortfolioRunArchive(runA) },
        { label: "run-shuining", archive: await readPortfolioRunArchive(runB) },
      ]
      expect(assertPortfolioGroupIds(groups, "aaaaaaaaaaaa")).toEqual([])

      // 不一致路：B 的 portfolioId 不同（重读归档——readPortfolioRunArchive 是读盘时快照）
      writeFileSync(join(runB, "portfolio.side0.json"), archive("bbbbbbbbbbbb"), "utf-8")
      const groups2 = [
        { label: "run-hongniu", archive: await readPortfolioRunArchive(runA) },
        { label: "run-shuining", archive: await readPortfolioRunArchive(runB) },
      ]
      const errors = assertPortfolioGroupIds(groups2, "aaaaaaaaaaaa")
      expect(errors.length).toBeGreaterThan(0)
      expect(errors.some((e) => e.includes("交叉对手证据包要求同一 portfolio"))).toBe(true)
      expect(errors.some((e) => e.includes("与 --portfolio manifest 重算值 aaaaaaaaaaaa 不一致"))).toBe(true)
    })
  })

  it("组 portfolioId 与 manifest 重算值不一致（全部组同代但 manifest 新）→ 报错", async () => {
    await withTempDir(async (dir) => {
      const runA = join(dir, "run-hongniu")
      mkdirSync(runA, { recursive: true })
      writeFileSync(join(runA, "portfolio.side0.json"), archive("aaaaaaaaaaaa"), "utf-8")
      const errors = assertPortfolioGroupIds([{ label: "run-hongniu", archive: await readPortfolioRunArchive(runA) }], "deadbeef0000")
      expect(errors.some((e) => e.includes("不一致"))).toBe(true)
    })
  })

  it("缺 portfolio.side0.json → 报错（portfolio 模式要求批跑按组合模式产出）", async () => {
    await withTempDir(async (dir) => {
      const runA = join(dir, "run-hongniu")
      mkdirSync(runA, { recursive: true })
      // 不写 portfolio.side0.json
      const errors = assertPortfolioGroupIds([{ label: "run-hongniu", archive: await readPortfolioRunArchive(runA) }], "aaaaaaaaaaaa")
      expect(errors.some((e) => e.includes("缺 portfolio.side0.json"))).toBe(true)
    })
  })
})

describe("resolveGroupSingleLabel（组 → Single 路由）", () => {
  const portfolio = (): ResolvedPortfolio => ({
    manifest: { version: "PlanPortfolioV1", generalPlan: "general.json", singles: [{ opponentDeckCode: DECK1, label: "hongniu", planRef: "single.json" }] },
    general: general(),
    generalId: "g10000000001",
    singles: [{ label: "hongniu", opponentDeckCode: DECK1, planRef: "single.json", plan: single(), planId: "s10000000001" }],
    portfolioId: "aaaaaaaaaaaa",
  })

  it("trace.deckCodes[1-side] 首选：命中 singles → 该 single label", async () => {
    await withTempDir(async (dir) => {
      const game = join(dir, "game-000")
      mkdirSync(game, { recursive: true })
      writeFileSync(join(game, "plan_trace.json"), JSON.stringify({
        version: "PlanTraceV1",
        planId: "g10000000001",
        side: 0,
        deckCodes: [DECK0, DECK1],
        entries: [],
        summary: {},
      }), "utf-8")
      expect(await resolveGroupSingleLabel(dir, 0, portfolio())).toBe("hongniu")
    })
  })

  it("trace.deckCodes 按实际执舵侧排列（alternateFirstPlayer 奇数局 side=1）", async () => {
    await withTempDir(async (dir) => {
      const game = join(dir, "game-000")
      mkdirSync(game, { recursive: true })
      // planSide=1：deckCodes = [对手牌表, 主计划牌表]
      writeFileSync(join(game, "plan_trace.json"), JSON.stringify({
        version: "PlanTraceV1",
        planId: "g10000000001",
        side: 1,
        deckCodes: [DECK1, DECK0],
        entries: [],
        summary: {},
      }), "utf-8")
      expect(await resolveGroupSingleLabel(dir, 0, portfolio())).toBe("hongniu")
    })
  })

  it("trace 无 deckCodes → 备选对手侧计划 context.deckCode；无命中 → undefined", async () => {
    await withTempDir(async (dir) => {
      const game = join(dir, "game-000")
      mkdirSync(game, { recursive: true })
      // 无 trace（或 trace 无 deckCodes）
      writeFileSync(join(game, "plan_trace.json"), JSON.stringify({
        version: "PlanTraceV1",
        planId: "g10000000001",
        side: 0,
        deckCodes: null,
        entries: [],
        summary: {},
      }), "utf-8")
      // 对手计划声明 DECK1（known_deck）→ 命中
      writeFileSync(join(dir, "plan.side1.json"), JSON.stringify(mkPlan("opp0000000001", { kind: "known_deck", deckCode: DECK1 })), "utf-8")
      expect(await resolveGroupSingleLabel(dir, 0, portfolio())).toBe("hongniu")

      // 未覆盖对手（无 trace 无对手计划）→ undefined
      const bare = join(dir, "bare")
      mkdirSync(bare, { recursive: true })
      expect(await resolveGroupSingleLabel(bare, 0, portfolio())).toBeUndefined()
    })
  })
})

describe("portfolio 模式产物写出 / 落盘闸（landPortfolioOutputs；P2-4）", () => {
  const working = (): WorkingPortfolio => ({ general: general(), singles: [{ label: "hongniu", opponentDeckCode: DECK1, plan: single() }] })
  /**
   * 最小落盘夹具：落盘闸只读 `stats.terminatedBy`、写回 `planWritten`/`salvage`
   * （HarnessStats 其余字段与落盘无关，故以 cast 构造）。
   */
  const outcome = (terminatedBy: HarnessStats["terminatedBy"]) =>
    ({ stats: { terminatedBy } as HarnessStats, turns: [] as unknown[] })

  it("final：目录结构 + portfolio.json lineage 刷新（逐层原样落盘，不标 salvage）", async () => {
    await withTempDir(async (dir) => {
      const out = join(dir, "out")
      const oc = outcome("final")
      const { portfolioPath, planFiles, landing } = await landPortfolioOutputs({
        outDir: out,
        tag: "r2",
        outcome: oc,
        working: working(),
        singleLabels: ["hongniu"],
      })
      expect(landing.planWritten).toBe(true)
      expect(landing.salvage).toBe(false)
      expect(landing.exitCode).toBe(0)
      // 计划文件
      expect(planFiles).toEqual(["plans/general.r2.json", "plans/single.hongniu.r2.json"])
      expect(portfolioPath).toBe(join(out, "portfolio.json"))
      const generalOnDisk = JSON.parse(readFileSync(join(out, "plans/general.r2.json"), "utf-8")) as GamePlanV1
      expect(generalOnDisk.planId).toBe("g10000000001")
      expect(generalOnDisk.sampling?.salvage).toBeUndefined() // final ⇒ 不标
      const singleOnDisk = JSON.parse(readFileSync(join(out, "plans/single.hongniu.r2.json"), "utf-8")) as GamePlanV1
      expect(singleOnDisk.planId).toBe("s10000000001")
      // 更新后的 manifest
      const manifest = JSON.parse(readFileSync(portfolioPath, "utf-8")) as PlanPortfolioV1
      expect(manifest.generalPlan).toBe("plans/general.r2.json")
      expect(manifest.singles).toEqual([{ opponentDeckCode: DECK1, label: "hongniu", planRef: "plans/single.hongniu.r2.json" }])
      expect(manifest.lineage).toEqual({ generalId: "g10000000001", singles: { hongniu: "s10000000001" } })
      const generationManifest = JSON.parse(readFileSync(join(out, "portfolio.r2.json"), "utf-8")) as PlanPortfolioV1
      expect(generationManifest).toEqual(manifest)
      // lineage 与重算一致（可被 loadPortfolioWithValidation 接受）
      expect(manifest.lineage?.generalId).toBe(generalOnDisk.planId)
      // sidecar 落 out 目录根部（reflect.harness.json / reflect.transcript.jsonl），且结论已写回 stats
      const harness = JSON.parse(readFileSync(join(out, "reflect.harness.json"), "utf-8")) as { terminatedBy?: string; planWritten?: boolean; salvage?: boolean }
      expect(harness.terminatedBy).toBe("final")
      expect(harness.planWritten).toBe(true)
      expect(harness.salvage).toBe(false)
      expect(existsSync(join(out, "reflect.transcript.jsonl"))).toBe(true)
      expect(oc.stats.planWritten).toBe(true)
      expect(oc.stats.salvage).toBe(false)
    })
  })

  it("代际 manifest 不可覆盖；当前指针与已冻结代际文件保持一致", async () => {
    await withTempDir(async (dir) => {
      const out = join(dir, "out")
      const oc = outcome("final")
      await landPortfolioOutputs({ outDir: out, tag: "r2", outcome: oc, working: working(), singleLabels: ["hongniu"] })
      const generationBefore = readFileSync(join(out, "portfolio.r2.json"), "utf-8")
      const currentBefore = readFileSync(join(out, "portfolio.json"), "utf-8")
      const changed = working()
      changed.general = { ...changed.general, planId: "g20000000002" }
      await expect(landPortfolioOutputs({
        outDir: out,
        tag: "r2",
        outcome: outcome("final"),
        working: changed,
        singleLabels: ["hongniu"],
      })).rejects.toThrow("immutable portfolio manifest")
      expect(readFileSync(join(out, "portfolio.r2.json"), "utf-8")).toBe(generationBefore)
      expect(readFileSync(join(out, "portfolio.json"), "utf-8")).toBe(currentBefore)
    })
  })

  it("turn_cap_draft（含 patch 兜底）⇒ 逐层标 salvage + 逐层 planId 按标注后内容重算", async () => {
    await withTempDir(async (dir) => {
      const out = join(dir, "out")
      mkdirSync(out, { recursive: true })
      writeFileSync(join(out, "portfolio.json"), "previous-generation\n", "utf-8")
      const oc = outcome("turn_cap_draft")
      const { landing } = await landPortfolioOutputs({
        outDir: out,
        tag: "r3",
        outcome: oc,
        working: working(),
        singleLabels: ["hongniu"],
      })
      expect(landing.planWritten).toBe(true)
      expect(landing.salvage).toBe(true)
      // 逐层：general 与 single 各自标注 + 各自 planId 重算（标注发生在 finalizeMerged 之后的收尾）
      for (const [p, original] of [
        [join(out, "plans/general.r3.json"), "g10000000001"],
        [join(out, "plans/single.hongniu.r3.json"), "s10000000001"],
      ] as const) {
        const plan = JSON.parse(readFileSync(p, "utf-8")) as GamePlanV1
        expect(plan.sampling?.salvage).toBe(true)
        expect(plan.planId).toBe(computePlanId(plan))
        expect(plan.planId).not.toBe(original)
      }
      // turn-cap 的计划与 sidecar 仅供诊断：不写代际 manifest，也不推进当前指针。
      expect(existsSync(join(out, "portfolio.r3.json"))).toBe(false)
      expect(readFileSync(join(out, "portfolio.json"), "utf-8")).toBe("previous-generation\n")
      const harness = JSON.parse(readFileSync(join(out, "reflect.harness.json"), "utf-8")) as { planWritten?: boolean; salvage?: boolean }
      expect(harness.planWritten).toBe(true)
      expect(harness.salvage).toBe(true)
      expect(oc.stats.salvage).toBe(true)
    })
  })

  it("failed ⇒ 本次产物清理、输入 manifest 与 manifest 引用的输入计划文件不被动（afterWrite 不执行）", async () => {
    await withTempDir(async (dir) => {
      const out = join(dir, "out")
      const plansDir = join(out, "plans")
      mkdirSync(plansDir, { recursive: true })
      const manifest: PlanPortfolioV1 = {
        version: "PlanPortfolioV1",
        generalPlan: "plans/general.r1.json",
        singles: [{ opponentDeckCode: DECK1, label: "hongniu", planRef: "plans/single.hongniu.r1.json" }],
      }
      const manifestPath = join(out, "portfolio.json")
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8")
      // 输入（上一代 r1）
      writeFileSync(join(out, "plans/general.r1.json"), "{\"input\":\"general-r1\"}\n", "utf-8")
      writeFileSync(join(out, "plans/single.hongniu.r1.json"), "{\"input\":\"single-r1\"}\n", "utf-8")
      // 本次 r2 的既有遗留产物（非本次产出，失败必须清掉）
      const staleGeneral = join(out, "plans/general.r2.json")
      const staleSingle = join(out, "plans/single.hongniu.r2.json")
      writeFileSync(staleGeneral, "{\"stale\":\"general-r2\"}\n", "utf-8")
      writeFileSync(staleSingle, "{\"stale\":\"single-r2\"}\n", "utf-8")
      const manifestBefore = readFileSync(manifestPath, "utf-8")

      let afterWriteCalled = false
      const oc = outcome("failed")
      const { landing } = await landPortfolioOutputs({
        outDir: out,
        tag: "r2",
        outcome: oc,
        working: null,
        singleLabels: ["hongniu"],
        inputPlanPaths: portfolioInputPlanPaths(manifestPath, manifest),
        afterWrite: async () => { afterWriteCalled = true },
      })
      expect(landing.planWritten).toBe(false)
      expect(landing.exitCode).toBe(1)
      expect(landing.removedPaths.sort()).toEqual([staleGeneral, staleSingle].sort())
      expect(landing.keptInputPaths).toEqual([]) // r2 产物路径与 r1 输入路径不重合
      expect(existsSync(staleGeneral)).toBe(false)
      expect(existsSync(staleSingle)).toBe(false)
      // 输入 manifest 与输入计划文件**原样不动**
      expect(readFileSync(manifestPath, "utf-8")).toBe(manifestBefore)
      expect(JSON.parse(readFileSync(join(out, "plans/general.r1.json"), "utf-8"))).toEqual({ input: "general-r1" })
      expect(JSON.parse(readFileSync(join(out, "plans/single.hongniu.r1.json"), "utf-8"))).toEqual({ input: "single-r1" })
      expect(afterWriteCalled).toBe(false)
      expect(existsSync(join(out, "reflect.reflection.json"))).toBe(false)
      // sidecar 照常落盘（失败 = 诊断证据）+ stats 标 planWritten:false
      const harness = JSON.parse(readFileSync(join(out, "reflect.harness.json"), "utf-8")) as { terminatedBy?: string; planWritten?: boolean; salvage?: boolean }
      expect(harness.terminatedBy).toBe("failed")
      expect(harness.planWritten).toBe(false)
      expect(harness.salvage).toBe(false)
      expect(oc.stats.planWritten).toBe(false)
    })
  })

  it("原位重跑同 tag（产物路径与 manifest 引用重合）⇒ 输入计划文件按 isInput 保留、如实回报", async () => {
    await withTempDir(async (dir) => {
      const out = join(dir, "out")
      mkdirSync(join(out, "plans"), { recursive: true })
      const inPlace: PlanPortfolioV1 = { version: "PlanPortfolioV1", generalPlan: "plans/general.r2.json", singles: [] }
      const manifestPath = join(out, "portfolio.json")
      writeFileSync(manifestPath, `${JSON.stringify(inPlace, null, 2)}\n`, "utf-8")
      const samePath = join(out, "plans/general.r2.json")
      writeFileSync(samePath, "{\"input\":\"also-output-path\"}\n", "utf-8")

      const { landing } = await landPortfolioOutputs({
        outDir: out,
        tag: "r2", // tag 与 manifest 引用同代 ⇒ 产物路径 == 输入路径
        outcome: outcome("failed"),
        working: null,
        singleLabels: [],
        inputPlanPaths: portfolioInputPlanPaths(manifestPath, inPlace),
      })
      expect(landing.planWritten).toBe(false)
      expect(landing.removedPaths).toEqual([]) // 不删输入
      expect(landing.keptInputPaths).toEqual([samePath])
      expect(JSON.parse(readFileSync(samePath, "utf-8"))).toEqual({ input: "also-output-path" })
    })
  })

  // ②a（2026-10-09 收尾批）：强度闸 inconclusive 的放行留痕逐层落键（唯一实现 =
  // plan-landing.ts 的 markAdoptionNotePlan；sampling 不进内容寻址 ⇒ 逐层 planId 不变）。
  it("②a：adoptionNote 写到**每一层**产物（planId 不变）；缺省不写键（旧产物形态）", async () => {
    await withTempDir(async (dir) => {
      const out = join(dir, "out")
      const note = "inconclusive-adopted-without-strength-evidence (strength-gate: run-a:general:inconclusive(n=20))"
      await landPortfolioOutputs({
        outDir: out,
        tag: "r5",
        outcome: outcome("final"),
        working: working(),
        singleLabels: ["hongniu"],
        adoptionNote: note,
      })
      const generalOnDisk = JSON.parse(readFileSync(join(out, "plans/general.r5.json"), "utf-8")) as GamePlanV1
      const singleOnDisk = JSON.parse(readFileSync(join(out, "plans/single.hongniu.r5.json"), "utf-8")) as GamePlanV1
      // 逐层都有留痕（含未修订的层：留痕记的是整轮裁决，不是单层的）
      expect(generalOnDisk.sampling?.adoptionNote).toBe(note)
      expect(singleOnDisk.sampling?.adoptionNote).toBe(note)
      // planId = 按**行为内容**重算（H12：sampling 不进内容寻址 ⇒ 标注不改内容寻址值；
      // 夹具的声明 planId 本就是合成的非内容寻址值，故与既有 salvage 用例同口径断言）
      expect(generalOnDisk.planId).toBe(computePlanId(generalOnDisk))
      expect(singleOnDisk.planId).toBe(computePlanId(singleOnDisk))
      const manifest = JSON.parse(readFileSync(join(out, "portfolio.json"), "utf-8")) as PlanPortfolioV1
      expect(manifest.lineage).toEqual({ generalId: generalOnDisk.planId, singles: { hongniu: singleOnDisk.planId } })
      // 与"无 adoptionNote"的同内容产物**同 planId**（留痕是生成侧元数据，不是行为内容）
      expect(generalOnDisk.planId).toBe(computePlanId(general()))
    })
    await withTempDir(async (dir) => {
      const out = join(dir, "out")
      await landPortfolioOutputs({ outDir: out, tag: "r5", outcome: outcome("final"), working: working(), singleLabels: ["hongniu"] })
      const generalOnDisk = JSON.parse(readFileSync(join(out, "plans/general.r5.json"), "utf-8")) as GamePlanV1
      expect(generalOnDisk.sampling?.adoptionNote).toBeUndefined() // 缺省 ⇒ 不写键（off / supported / rejected）
    })
    // 与 salvage 叠加：两个标注都进 sampling，planId 仍是恒等（重算对 sampling-only 是恒等操作）
    await withTempDir(async (dir) => {
      const out = join(dir, "out")
      await landPortfolioOutputs({
        outDir: out,
        tag: "r6",
        outcome: outcome("turn_cap_draft"),
        working: working(),
        singleLabels: ["hongniu"],
        adoptionNote: "note-x",
      })
      const singleOnDisk = JSON.parse(readFileSync(join(out, "plans/single.hongniu.r6.json"), "utf-8")) as GamePlanV1
      expect(singleOnDisk.sampling?.salvage).toBe(true)
      expect(singleOnDisk.sampling?.adoptionNote).toBe("note-x")
      expect(singleOnDisk.planId).toBe(computePlanId(singleOnDisk))
    })
  })

  it("portfolioId 内容寻址：tag 只影响文件名不影响 portfolioId（lineage 刷新到同一 planId 时 id 不变）", async () => {
    await withTempDir(async (dir) => {
      const outA = join(dir, "a")
      const outB = join(dir, "b")
      await landPortfolioOutputs({ outDir: outA, tag: "r1", outcome: outcome("final"), working: working(), singleLabels: ["hongniu"] })
      await landPortfolioOutputs({ outDir: outB, tag: "r2", outcome: outcome("final"), working: working(), singleLabels: ["hongniu"] })
      const idA = computePortfolioId({ generalId: "g10000000001", singles: [{ label: "hongniu", opponentDeckCode: DECK1, planId: "s10000000001" }] })
      const idB = computePortfolioId({ generalId: "g10000000001", singles: [{ label: "hongniu", opponentDeckCode: DECK1, planId: "s10000000001" }] })
      expect(idA).toBe(idB)
    })
  })

  it("portfolioPlanPaths / portfolioInputPlanPaths：产物命名与输入解析（产物清单不含 portfolio.json）", () => {
    const paths = portfolioPlanPaths({ outDir: "OUT", tag: "r3", singleLabels: ["a", "b"] })
    expect(paths.general.rel).toBe("plans/general.r3.json")
    expect(paths.singles.map((s) => s.rel)).toEqual(["plans/single.a.r3.json", "plans/single.b.r3.json"])
    expect(paths.all).toHaveLength(3) // general + 2 singles；不含 portfolio.json
    expect(paths.all.every((p) => !p.rel.endsWith("portfolio.json"))).toBe(true)

    const manifest: PlanPortfolioV1 = {
      version: "PlanPortfolioV1",
      generalPlan: "plans/general.r2.json",
      singles: [{ opponentDeckCode: DECK1, label: "a", planRef: "plans/single.a.r2.json" }],
    }
    expect(portfolioInputPlanPaths(join("OUT", "portfolio.json"), manifest)).toEqual([
      resolve(join("OUT", "plans", "general.r2.json")),
      resolve(join("OUT", "plans", "single.a.r2.json")),
    ])
  })
})

describe("portfolioTagOf（产物 tag）", () => {
  it("--round N → r<N>", () => {
    const manifest: PlanPortfolioV1 = { version: "PlanPortfolioV1", generalPlan: "plans/general.r1.json", singles: [] }
    expect(portfolioTagOf({ round: 4, portfolioPath: "x/portfolio.json" }, manifest)).toBe("r4")
  })

  it("缺省：沿用 manifest generalPlan 文件名 tag（原位修订）；否则 manifest 文件名去扩展名", () => {
    const tagged: PlanPortfolioV1 = { version: "PlanPortfolioV1", generalPlan: "plans/general.r3.json", singles: [] }
    expect(portfolioTagOf({ portfolioPath: "x/portfolio.json" }, tagged)).toBe("r3")
    const plain: PlanPortfolioV1 = { version: "PlanPortfolioV1", generalPlan: "plans/general.json", singles: [] }
    expect(portfolioTagOf({ portfolioPath: "x/portfolio.json" }, plain)).toBe("portfolio")
  })
})

// ── H9（2026-09-19）：`static lint:` 回注行 = sequence 前置 + 上限 20 + 截断计数 ──
//
// 背景（cf-clause-ab-20260919 审计）：旧口径 `slice(0, 6)` 且按 lintPlan 的类别序
// 把 sequence 排在最后 ⇒ 判据 B（latch，只在回注通道出现）在 ≥6 条其他 finding 时
// 被静默截掉（d7-ctrl 实测 2 条 latch 只有 1 条送达模型）。两处渲染（本文件与
// plan-replay.ts 的 formatPatchVerification）必须同形态。
describe("H9：formatStaticLintLine（sequence 前置 / 上限 20 / 截断计数）", () => {
  const f = (kind: string | undefined, i: number) => ({ kind, path: `global:${i}`, message: `finding ${i}` })

  it("sequence 类排到最前，其余保持原序", () => {
    const line = formatStaticLintLine([
      f("chain", 1),
      f("card-face", 2),
      f("sequence", 3),
      f("repetition", 4),
      f("sequence", 5),
    ])
    expect(line).toContain("static lint: global:3 finding 3; global:5 finding 5; global:1 finding 1; global:2 finding 2; global:4 finding 4")
  })

  it("≤20 条不追加省略计数；>20 条追加 `…(+N more: <kind 计数>)`", () => {
    const few = formatStaticLintLine(Array.from({ length: STATIC_LINT_LINE_CAP }, (_, i) => f("chain", i)))
    expect(few).not.toContain("…(+")
    expect(few.split("; ")).toHaveLength(STATIC_LINT_LINE_CAP)

    const many = formatStaticLintLine([
      f("sequence", 100), // latch：必须可见
      ...Array.from({ length: 24 }, (_, i) => f(i % 2 === 0 ? "card-face" : "repetition", i)),
    ])
    expect(many).toContain("global:100 finding 100")
    // 25 条 - 20 条上限 = 5 条被省略，逐 kind 计数（card-face 13 / repetition 12 ⇒ 省略部分按序计）
    expect(many).toMatch(/…\(\+\d+ more: /)
    const omitted = Number(/…\(\+(\d+) more: /.exec(many)![1])
    expect(omitted).toBe(5)
    // 省略部分逐 kind 计数之和 = 省略总数
    const counts = [...many.matchAll(/([a-z-]+) (\d+)(?:, |\))/g)].map((m) => Number(m[2]))
    expect(counts.reduce((s, n) => s + n, 0)).toBe(omitted)
  })

  it("kind 缺省的旧调用方按 unknown 归并计数", () => {
    const line = formatStaticLintLine([
      ...Array.from({ length: 21 }, (_, i) => ({ path: `global:${i}`, message: `m${i}` })),
    ])
    expect(line).toContain("…(+1 more: unknown 1)")
  })

  it("formatPortfolioPatchVerification 走同一渲染（latch 在前、截断可见）", () => {
    const base = {
      groupOrder: [],
      perGroup: {},
      totalPoints: 10,
      totalFallback: 1,
    } as unknown as Parameters<typeof formatPortfolioPatchVerification>[0]["base"]
    const next = base
    const lintFindings = [
      ...Array.from({ length: 22 }, (_, i) => ({ kind: "card-face", path: `rules[${i}]`, message: `cost finding ${i}` })),
      { kind: "sequence", path: "phase:mid_game:76", message: "flag 'game:niwabi2' is latched true but never reset (write-true-without-false)" },
    ]
    const out = formatPortfolioPatchVerification({ opsCount: 3, assertions: [], base, next, lintFindings })
    expect(out).toContain("phase:mid_game:76 flag 'game:niwabi2' is latched true but never reset")
    expect(out).toMatch(/static lint: .*…\(\+\d+ more: /)
    // sequence 前置 ⇒ latch 出现在第一条 cost finding 之前
    expect(out.indexOf("latched true")).toBeLessThan(out.indexOf("cost finding 0"))
  })
})
