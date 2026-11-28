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
 * 强度闸判据层单测（L1-4 解决方案 1「接强度闸」）。
 *
 * **不真跑对战**：昂贵的配对跑局被隔离在 `StrengthGateExecutor` 后面，本文件全部注入 mock
 * （唯一例外是 `createPlanGateExecutor` 的**管线**测试——它注入假的 `runGate`，只核验
 * 「基线/候选树写成文件 → 传参 → 三区映射」，一局都不跑）。
 *
 * 覆盖（验收清单）：
 * ① off 默认零行为差（不调执行器、报告逐字节不变、无留痕）；
 * ② on + supported 放行；③ on + rejected 拒；④ on + inconclusive 放行 + adoptionNote；
 * ⑤ 多组汇总（rejected 支配 / 全 supported ⇒ supported / 混合与 0 组 ⇒ inconclusive）；
 * ⑥ 旗标解析与 N≥20 硬闸；⑦ 执行器抛错的失败语义（inconclusive 放行留痕）；
 * ⑧ **portfolio 层化**（②a）：组 × 层请求构造（逐层 base/revised、零修订层跳过）、
 *    逐层汇总裁决三态（rejected 支配跨层成立）、rejected 拒 / inconclusive 放行留痕、
 *    以及**单树请求构造的回归不变**（接口与输出逐字节不变）。
 */

import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { exitCodeOf, type GateVerdict, type PlanGateReport } from "../plan-gate.js"
import { computePlanId } from "../validate.js"
import {
  appendGateReport,
  adoptionNoteOf,
  createPlanGateExecutor,
  evaluateStrengthGate,
  gateFinalPass,
  gateReportToOutcome,
  layerHasRevision,
  parseStrengthGateMode,
  readGateOpponentDeck,
  sanitizeGateLabel,
  strengthGatePortfolioLabelOf,
  strengthGatePortfolioRequestsOf,
  strengthGateRequestsOf,
  summarizeStrengthGate,
  STRENGTH_GATE_DEFAULTS,
  type StrengthGateEvidenceGroup,
  type StrengthGateExecutor,
  type StrengthGateGroupOutcome,
  type StrengthGateGroupRequest,
  type StrengthGatePortfolioGroupEvidence,
} from "./strength-gate.js"
import type { PlanGateCliArgs } from "./run-plan-gate.js"

/** 最小可用 GamePlanV1（够 JSON 落盘与 planId 显示用，不进任何校验） */
function makePlan(id: string): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: id,
    parentPlanId: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    author: "test",
    sampling: { temperature: 0.2 },
    context: { deckCode: "DECK", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.3, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [],
    fallback: { policy: "baseline" },
  }
}

/** 逐组结论构造（mock 执行器的返回值） */
function outcome(label: string, verdict: StrengthGateGroupOutcome["verdict"], pairs: number | null = STRENGTH_GATE_DEFAULTS.minPairs): StrengthGateGroupOutcome {
  return {
    label,
    verdict,
    gateVerdict: verdict === "supported" ? "adopt" : verdict === "rejected" ? "reject" : "inconclusive",
    pairs,
    meanDiffPp: verdict === "supported" ? 5 : verdict === "rejected" ? -5 : 1,
    ciLowerPp: verdict === "supported" ? 1 : -10,
    ciUpperPp: verdict === "supported" ? 9 : 2,
    reason: `${label} 的机械原因`,
  }
}

/** mock 执行器：按 label 查表给 verdict，并记录被调用的 request（核验逐组参数） */
function mockExecutor(table: Record<string, StrengthGateGroupOutcome["verdict"]>): {
  executor: StrengthGateExecutor
  calls: StrengthGateGroupRequest[]
} {
  const calls: StrengthGateGroupRequest[] = []
  const executor: StrengthGateExecutor = async (req) => {
    calls.push(req)
    const verdict = table[req.label]
    if (verdict === undefined) throw new Error(`mock 表里没有组 ${req.label}`)
    return outcome(req.label, verdict)
  }
  return { executor, calls }
}

/** 假 PlanGateReport（只填 `gateReportToOutcome` 读取的字段；其余 cast） */
function fakeReport(opts: {
  verdict: GateVerdict
  n?: number
  meanDiffPp?: number
  ci?: [number, number] | null
  minEffect?: number
  adoptionBlocked?: boolean
  guard?: string | null
  /** ③ 接线：配对回合差读数（缺省 = 旧产物形态，无 `rounds` 键） */
  rounds?: { n: number; baseAvg: number | null; revisedAvg: number | null; diffAvg: number | null } | null
}): PlanGateReport {
  const ci = opts.ci === undefined ? [0.01, 0.09] as [number, number] : opts.ci
  return {
    version: "PlanGateV1",
    verdict: opts.verdict,
    exitCode: exitCodeOf(opts.verdict),
    adoptionBlocked: opts.adoptionBlocked ?? (opts.verdict === "reject" || opts.verdict === "no-op"),
    verdictReason: "test",
    verdictGuard: opts.guard ?? null,
    params: { minEffect: opts.minEffect ?? 0, alpha: 0.05 },
    paired: {
      n: opts.n ?? STRENGTH_GATE_DEFAULTS.minPairs,
      meanDiffPp: opts.meanDiffPp ?? 3,
      ci: ci === null
        ? null
        : { lower: ci[0], upper: ci[1], halfWidth: (ci[1] - ci[0]) / 2, level: 0.95, method: "percentile-bootstrap", replicates: 10, rngSeed: 1 },
    },
    ...(opts.rounds !== undefined && opts.rounds !== null
      ? { rounds: { ...opts.rounds, method: "paired-mean-of-per-seed-round-diffs" } }
      : {}),
  } as unknown as PlanGateReport
}

function groupsOf(): StrengthGateEvidenceGroup[] {
  return [
    { label: "mirror-arm", dir: "/evidence/mirror-arm", plan: makePlan("base0"), seedBase: 100 },
    { label: "vs-opp", dir: "/evidence/vs-opp", plan: makePlan("base0"), seedBase: null },
  ]
}

describe("--strength-gate 旗标解析（缺省 off；非法值抛错）", () => {
  it("缺省 / 空 / off ⇒ off；on ⇒ on；其余抛错", () => {
    expect(parseStrengthGateMode(undefined)).toBe("off")
    expect(parseStrengthGateMode("")).toBe("off")
    expect(parseStrengthGateMode("off")).toBe("off")
    expect(parseStrengthGateMode("on")).toBe("on")
    expect(() => parseStrengthGateMode("yes")).toThrow(/--strength-gate 需为 off\|on/)
    expect(() => parseStrengthGateMode("1")).toThrow()
  })
})

describe("请求构造（逐证据组；纯函数）", () => {
  it("逐组一个请求：组 label/目录/该组基线树进请求；组序 = 输入序（报告可逐位复现）", () => {
    const reqs = strengthGateRequestsOf({
      groups: groupsOf(),
      revisedPlan: makePlan("revised1"),
      side: 1,
      outDirRoot: "/out/plan.json.strength-gate",
      force: true,
    })
    expect(reqs.map((r) => r.label)).toEqual(["mirror-arm", "vs-opp"])
    expect(reqs[0].runDir).toBe("/evidence/mirror-arm")
    expect(reqs[0].basePlan.planId).toBe("base0") // 闸的 --base = 该组归档树
    expect(reqs.every((r) => r.revisedPlan.planId === "revised1")).toBe(true)
    expect(reqs.every((r) => r.side === 1 && r.force)).toBe(true)
    // outDir 逐组独立（闸只写自己的目录）
    expect(reqs[0].outDir).toBe(join("/out/plan.json.strength-gate", "mirror-arm"))
    expect(reqs[1].outDir).toBe(join("/out/plan.json.strength-gate", "vs-opp"))
  })

  it("N≥20 纪律：games 缺省 20（= 逐种子配对数）；seedBase 组内优先、否则用入参/默认", () => {
    const reqs = strengthGateRequestsOf({
      groups: groupsOf(),
      revisedPlan: makePlan("revised1"),
      side: 0,
      outDirRoot: "/out/sg",
      seedBase: 777,
    })
    expect(reqs.every((r) => r.games === STRENGTH_GATE_DEFAULTS.games)).toBe(true)
    expect(STRENGTH_GATE_DEFAULTS.games).toBe(20)
    expect(STRENGTH_GATE_DEFAULTS.minPairs).toBe(20)
    expect(reqs[0].seedBase).toBe(100) // 组 summary 的 seedBase 优先
    expect(reqs[1].seedBase).toBe(777) // 组内缺省 ⇒ 入参
    const noSeed = strengthGateRequestsOf({ groups: groupsOf(), revisedPlan: makePlan("r"), side: 0, outDirRoot: "/o" })
    expect(noSeed[1].seedBase).toBe(STRENGTH_GATE_DEFAULTS.seedBase)
    expect(noSeed.every((r) => r.alpha === 0.05 && r.minEffect === 0 && r.traceSignatures === "lean")).toBe(true)
  })

  it("label 规范化（目录名安全）", () => {
    expect(sanitizeGateLabel("d1/r0-side0")).toBe("d1_r0-side0")
    expect(sanitizeGateLabel("")).toBe("group")
    expect(sanitizeGateLabel("..")).toBe("group")
  })
})

describe("off 默认零行为差（硬约束）", () => {
  it("off ⇒ 不调执行器、不产生决策（null）、报告逐字节不变、无留痕", async () => {
    let calls = 0
    const executor: StrengthGateExecutor = async (req) => {
      calls++
      return outcome(req.label, "supported")
    }
    const decision = await evaluateStrengthGate({ mode: "off", requests: strengthGateRequestsOf({ groups: groupsOf(), revisedPlan: makePlan("r"), side: 0, outDirRoot: "/o" }), executor })
    expect(decision).toBeNull()
    expect(calls).toBe(0)

    const pass = await gateFinalPass({ mode: "off", requests: [], executor })
    expect(pass.pass).toBe(true)
    expect(pass.lines).toEqual([])
    expect(pass.adoptionNote).toBeUndefined()
    expect(pass.decision).toBeNull()
    // finalGate 的报告拼接：off ⇒ 原样返回（一个字符都不变）
    const base = "Final verification: fallback rate 1.0% → 2.0% (static replay)."
    expect(appendGateReport(base, pass.lines)).toBe(base)
  })
})

describe("on：逐组跑闸 + 汇总裁决（mock 执行器，不跑对局）", () => {
  it("supported（全组 adopt）⇒ 放行、无留痕、报告追加闸行", async () => {
    const { executor, calls } = mockExecutor({ "mirror-arm": "supported", "vs-opp": "supported" })
    const pass = await gateFinalPass({
      mode: "on",
      requests: strengthGateRequestsOf({ groups: groupsOf(), revisedPlan: makePlan("r"), side: 0, outDirRoot: "/o" }),
      executor,
    })
    expect(calls).toHaveLength(2) // 逐组各一次（多组汇总的输入）
    expect(pass.pass).toBe(true)
    expect(pass.decision?.verdict).toBe("supported")
    expect(pass.adoptionNote).toBeUndefined() // supported 是正常放行，不留痕
    expect(pass.lines[0]).toContain("verdict=supported")
    expect(pass.lines.join("\n")).toContain("mirror-arm")
    const base = "base report"
    expect(appendGateReport(base, pass.lines)).toContain("base report\nStrength gate")
  })

  it("rejected（任一组 reject）⇒ finalGate 拒（pass=false）、不写留痕（拒就是拒）", async () => {
    const { executor } = mockExecutor({ "mirror-arm": "supported", "vs-opp": "rejected" })
    const pass = await gateFinalPass({
      mode: "on",
      requests: strengthGateRequestsOf({ groups: groupsOf(), revisedPlan: makePlan("r"), side: 0, outDirRoot: "/o" }),
      executor,
    })
    expect(pass.pass).toBe(false)
    expect(pass.decision?.verdict).toBe("rejected")
    expect(pass.decision?.blocked).toBe(true)
    expect(pass.adoptionNote).toBeUndefined()
    expect(pass.lines.join("\n")).toContain("this final is refused")
    // 被拒组必须点名（审计要能看出是哪一组否决的）
    expect(pass.lines.join("\n")).toContain("vs-opp")
  })

  it("inconclusive（混合 / 0 组）⇒ 放行 + adoptionNote（逐组读数落键）", async () => {
    const { executor } = mockExecutor({ "mirror-arm": "supported", "vs-opp": "inconclusive" })
    const pass = await gateFinalPass({
      mode: "on",
      requests: strengthGateRequestsOf({ groups: groupsOf(), revisedPlan: makePlan("r"), side: 0, outDirRoot: "/o" }),
      executor,
    })
    expect(pass.pass).toBe(true)
    expect(pass.decision?.verdict).toBe("inconclusive")
    expect(pass.adoptionNote).toBe("inconclusive-adopted-without-strength-evidence (strength-gate: mirror-arm:supported(n=20) vs-opp:inconclusive(n=20))")
    expect(pass.lines.join("\n")).toContain("accepted with a recorded note")

    // 0 组（无证据）⇒ 也是 inconclusive（无测量对象 ≠ 通过）
    const empty = await gateFinalPass({ mode: "on", requests: [], executor })
    expect(empty.pass).toBe(true)
    expect(empty.decision?.verdict).toBe("inconclusive")
    expect(empty.adoptionNote).toContain("no evidence groups")
  })

  it("执行器抛错 ⇒ 该组 inconclusive + gateVerdict=error（基建错误不阻断进化链，但强制留痕）", async () => {
    const { executor } = mockExecutor({ "mirror-arm": "supported" }) // vs-opp 不在表里 ⇒ 抛错
    const pass = await gateFinalPass({
      mode: "on",
      requests: strengthGateRequestsOf({ groups: groupsOf(), revisedPlan: makePlan("r"), side: 0, outDirRoot: "/o" }),
      executor,
    })
    expect(pass.pass).toBe(true)
    expect(pass.decision?.verdict).toBe("inconclusive")
    const errored = pass.decision?.groups.find((g) => g.label === "vs-opp")
    expect(errored?.gateVerdict).toBe("error")
    expect(errored?.reason).toContain("闸执行失败")
    expect(pass.adoptionNote).toContain("vs-opp:inconclusive")
  })

  it("汇总纯函数：rejected 支配 > 全 supported ⇒ supported > 其余 ⇒ inconclusive", () => {
    expect(summarizeStrengthGate([]).verdict).toBe("inconclusive")
    expect(summarizeStrengthGate([outcome("a", "supported"), outcome("b", "supported")]).verdict).toBe("supported")
    expect(summarizeStrengthGate([outcome("a", "supported"), outcome("b", "inconclusive")]).verdict).toBe("inconclusive")
    const rej = summarizeStrengthGate([outcome("a", "supported"), outcome("b", "rejected"), outcome("c", "inconclusive")])
    expect(rej.verdict).toBe("rejected")
    expect(rej.blocked).toBe(true)
    expect(rej.adoptionNote).toBeUndefined()
    // 逐组行必须全在（多组不合并成一行、顺序 = 输入序）
    expect(rej.lines.filter((l) => l.startsWith("  - ["))).toHaveLength(3)
    expect(adoptionNoteOf([outcome("a", "inconclusive", null)])).toBe("inconclusive-adopted-without-strength-evidence (strength-gate: a:inconclusive)")
  })
})

describe("plan:gate 三区 → reflect 三区（含 N≥20 硬闸）", () => {
  it("adopt 且 n≥20 ⇒ supported；adopt 但 n<20 ⇒ inconclusive（样本不足不下正面结论）", () => {
    const ok = gateReportToOutcome("g", fakeReport({ verdict: "adopt", n: 20, ci: [0.01, 0.09] }))
    expect(ok.verdict).toBe("supported")
    expect(ok.gateVerdict).toBe("adopt")
    expect(ok.pairs).toBe(20)
    expect(ok.ciLowerPp).toBeCloseTo(1)
    expect(ok.reason).toContain("plan:gate adopt")

    const thin = gateReportToOutcome("g", fakeReport({ verdict: "adopt", n: 8, ci: [0.01, 0.09] }))
    expect(thin.verdict).toBe("inconclusive")
    expect(thin.reason).toContain("N≥20")
  })

  it("reject / no-op ⇒ rejected（不套 N≥20：闸要能拦退化，见文件头的不对称说明）", () => {
    expect(gateReportToOutcome("g", fakeReport({ verdict: "reject", n: 20, ci: [-0.09, -0.01] })).verdict).toBe("rejected")
    expect(gateReportToOutcome("g", fakeReport({ verdict: "reject", n: 6, ci: [-0.9, -0.1] })).verdict).toBe("rejected")
    const noop = gateReportToOutcome("g", fakeReport({ verdict: "no-op", n: 0, ci: null }))
    expect(noop.verdict).toBe("rejected")
    expect(noop.pairs).toBe(0)
  })

  it("inconclusive（含守卫）⇒ inconclusive，且守卫名进 reason（零信息与跨阈可分辨）", () => {
    const cross = gateReportToOutcome("g", fakeReport({ verdict: "inconclusive", n: 20, ci: [-0.03, 0.05] }))
    expect(cross.verdict).toBe("inconclusive")
    expect(cross.reason).toContain("CI 跨阈")
    const zero = gateReportToOutcome("g", fakeReport({ verdict: "inconclusive", n: 20, ci: [0, 0], guard: "zero-difference", adoptionBlocked: true }))
    expect(zero.verdict).toBe("inconclusive")
    expect(zero.reason).toContain("zero-difference")
    expect(zero.gateAdoptionBlocked).toBe(true)
  })

  // ③ 接线（2026-10-09 L1-4 遗留）：配对回合差透传 ⇒ mesh-claims 的 resultReadingOfGate
  // 结构直传 `g.avgRounds ?? null` ⇒ `plan.avgRounds` claim 在内接路径上可 settle。
  it("③ 配对回合差透传：有 rounds ⇒ avgRounds = diffAvg；无 rounds（旧产物）⇒ null（不编造 0）", () => {
    const withRounds = gateReportToOutcome("g", fakeReport({
      verdict: "adopt",
      n: 24,
      ci: [0.02, 0.11],
      rounds: { n: 24, baseAvg: 6.5, revisedAvg: 5.75, diffAvg: -0.75 },
    }))
    expect(withRounds.avgRounds).toBe(-0.75)
    expect(withRounds.pairs).toBe(24)
    // 负 diff = 修订臂平均更短（更快结束）；逐层/逐组读数同构
    const legacy = gateReportToOutcome("g", fakeReport({ verdict: "reject", n: 20, ci: [-0.09, -0.01] }))
    expect(legacy.avgRounds).toBeNull()
    // 零配对样本（n=0 ⇒ 三个均值全 null）同样按"无读数"透传
    const zeroPairs = gateReportToOutcome("g", fakeReport({
      verdict: "inconclusive",
      n: 0,
      ci: null,
      rounds: { n: 0, baseAvg: null, revisedAvg: null, diffAvg: null },
    }))
    expect(zeroPairs.avgRounds).toBeNull()
    // 结构性：该键是**增量可选**——读数缺失时字段存在但为 null（读侧 `?? null` 恒安全）
    expect("avgRounds" in legacy).toBe(true)
  })
})

describe("真实执行器（注入假 runGate：只测管线，不跑对局）", () => {
  it("把基线/候选树写成文件 → 传 plan:gate 参数（run-dir/side/games/seedBase/min-effect）→ 三区映射", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strength-gate-"))
    try {
      let seen: PlanGateCliArgs | null = null
      const executor = createPlanGateExecutor({
        runGate: async (args) => {
          seen = args
          return fakeReport({ verdict: "adopt", n: 20, ci: [0.02, 0.10] })
        },
      })
      const reqs = strengthGateRequestsOf({
        groups: [{ label: "probe/group", dir: join(dir, "evidence"), plan: makePlan("baseX"), seedBase: 4242 }],
        revisedPlan: makePlan("revisedX"),
        side: 1,
        outDirRoot: join(dir, "sg"),
        force: true,
      })
      const out = await executor(reqs[0])
      expect(out.verdict).toBe("supported")
      expect(seen).not.toBeNull()
      const args = seen as unknown as PlanGateCliArgs
      expect(args.runDir).toBe(join(dir, "evidence")) // 证据目录只读，闸从中推导对手/版本
      expect(args.side).toBe(1)
      expect(args.games).toBe(20)
      expect(args.seedBase).toBe(4242)
      expect(args.minEffect).toBe(0)
      expect(args.force).toBe(true)
      expect(args.allowOpponentMismatch).toBe(false)
      // 两棵树落成文件（label 已规范化 ⇒ 目录名安全）
      const baseFile = JSON.parse(readFileSync(args.basePlanFile, "utf-8")) as GamePlanV1
      const candFile = JSON.parse(readFileSync(args.revisedPlanFile, "utf-8")) as GamePlanV1
      expect(baseFile.planId).toBe("baseX")
      expect(candFile.planId).toBe("revisedX")
      expect(args.basePlanFile).toContain(join("sg", "probe_group"))
      expect(args.basePlanFile).toBe(join(reqs[0].outDir, "base.json"))
      expect(args.revisedPlanFile).toBe(join(reqs[0].outDir, "candidate.json"))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ── ②a：portfolio 层化形态（组 × 层）─────────────────────────────────────

/**
 * 层树构造：内容含 `tag`（写进规则 reason ⇒ **行为内容**变化 ⇒ 内容寻址 id 变化），
 * 且声明 planId = 内容寻址值（与真实 reflect 产物同形）。
 * `makePlan(id)` 的夹具只改声明 planId、内容恒定 ⇒ 按"内容寻址"判据恒为**零修订**，
 * 故 portfolio 层夹具必须走本函数（否则测的是声明值而非行为内容）。
 */
function layerPlan(tag: string): GamePlanV1 {
  const plan = makePlan(`declared-${tag}`)
  plan.rules = [{
    priority: 1,
    when: [{ field: "dice.total", op: ">=", value: 0 }],
    then: { action_case: "declareEnd" },
    reason: tag,
  }]
  plan.planId = computePlanId(plan)
  return plan
}

/** portfolio 逐组证据构造：组内层 = general + 该组路由命中的 single */
function portfolioGroup(opts: {
  label: string
  singleLabel?: string
  generalBase?: string
  generalRevised?: string
  singleBase?: string
  singleRevised?: string
  seedBase?: number | null
}): StrengthGatePortfolioGroupEvidence {
  const layers = [{
    layer: "general",
    basePlan: layerPlan(opts.generalBase ?? "g-base"),
    revisedPlan: layerPlan(opts.generalRevised ?? "g-next"),
  }]
  if (opts.singleLabel !== undefined) {
    layers.push({
      layer: `single:${opts.singleLabel}`,
      basePlan: layerPlan(opts.singleBase ?? `s${opts.singleLabel}-base`),
      revisedPlan: layerPlan(opts.singleRevised ?? `s${opts.singleLabel}-next`),
    })
  }
  return {
    label: opts.label,
    dir: `/evidence/${opts.label}`,
    seedBase: opts.seedBase === undefined ? 100 : opts.seedBase,
    routedLayer: opts.singleLabel === undefined ? "general" : `single:${opts.singleLabel}`,
    layers,
  }
}

describe("②a portfolio 层化：逐组 × 逐层请求构造（纯函数）", () => {
  it("每个（组, 层）一个请求：label = 组:层、base = 该层归档树、revised = 本轮该层树", () => {
    const plan = strengthGatePortfolioRequestsOf({
      groups: [
        portfolioGroup({ label: "run-a", singleLabel: "hongniu" }),
        portfolioGroup({ label: "run-b" }), // general-only 的组：只有 general 层
      ],
      side: 0,
      outDirRoot: "/out/portfolio/strength-gate",
      force: true,
    })
    // 组序 × 层序 = 输入序（报告可逐位复现）；请求 label 带两个维度
    expect(plan.requests.map((r) => r.label)).toEqual(["run-a:general", "run-a:single:hongniu", "run-b:general"])
    expect(plan.unchanged).toEqual([])
    expect(plan.requests[0].basePlan.planId).toBe(layerPlan("g-base").planId)
    expect(plan.requests[0].revisedPlan.planId).toBe(layerPlan("g-next").planId)
    expect(plan.requests[0].runDir).toBe("/evidence/run-a")
    // single 层：base/revised = **该层**自己的树（不是 general 层）
    expect(plan.requests[1].basePlan.planId).toBe(layerPlan("shongniu-base").planId)
    expect(plan.requests[1].revisedPlan.planId).toBe(layerPlan("shongniu-next").planId)
    expect(plan.requests[1].runDir).toBe("/evidence/run-a")
    // 逐请求独立子目录（sanitize 后仍可唯一反查：':' → '_'）
    expect(plan.requests[1].outDir).toBe(join("/out/portfolio/strength-gate", "run-a_single_hongniu"))
    expect(plan.requests.every((r) => r.games === 20 && r.minEffect === 0 && r.side === 0 && r.force)).toBe(true)
    // seedBase：组内优先，缺省回落入参/默认梯
    expect(plan.requests.map((r) => r.seedBase)).toEqual([100, 100, 100])
    const noSeed = strengthGatePortfolioRequestsOf({
      groups: [portfolioGroup({ label: "run-c", seedBase: null })],
      side: 1,
      outDirRoot: "/o",
      seedBase: 777,
    })
    expect(noSeed.requests[0].seedBase).toBe(777)
    const bare = strengthGatePortfolioRequestsOf({ groups: [portfolioGroup({ label: "run-d", seedBase: null })], side: 0, outDirRoot: "/o" })
    expect(bare.requests[0].seedBase).toBe(STRENGTH_GATE_DEFAULTS.seedBase)
  })

  it("零修订层不构造请求（进 unchanged 单列）：否则「只改了一层」的合法修订会被另一层的 no-op 一票否决", () => {
    expect(layerHasRevision({ layer: "general", basePlan: layerPlan("same"), revisedPlan: layerPlan("same") })).toBe(false)
    const plan = strengthGatePortfolioRequestsOf({
      groups: [
        // general 未改、single 改了（单层修订的常态形态）
        portfolioGroup({ label: "run-a", singleLabel: "hongniu", generalBase: "g", generalRevised: "g", singleBase: "s0", singleRevised: "s1" }),
        // 整组零修订（不该出现：portfolioId 检查会先拦掉；此处只验判据）
        portfolioGroup({ label: "run-b", generalBase: "g", generalRevised: "g" }),
      ],
      side: 0,
      outDirRoot: "/o",
    })
    expect(plan.requests.map((r) => r.label)).toEqual(["run-a:single:hongniu"])
    expect(plan.unchanged).toEqual([
      { label: "run-a", layer: "general" },
      { label: "run-b", layer: "general" },
    ])
    // 请求 + unchanged 恰好覆盖全部输入层（不多不少：run-a 两层 + run-b 一层 = 3）
    expect(plan.requests.length + plan.unchanged.length).toBe(3)
    expect(strengthGatePortfolioLabelOf("run-a", "single:hongniu")).toBe("run-a:single:hongniu")
    expect(sanitizeGateLabel(strengthGatePortfolioLabelOf("run-a", "single:hongniu"))).toBe("run-a_single_hongniu")
  })

  // 真机冒烟实测缺陷的回归钉（2026-10-09，tournament-48-flash 夹具）：
  // 归档/清单里的旧产物声明 planId 落后于当前内容寻址口径（H12）⇒ 只比声明值会把
  // "零修订层"读成"有修订"，送去测必然 no-op ⇒ rejected ⇒ 整轮否决（实测白烧 1 次
  // gatedFinals 预算 + 40 局）。判据必须与 `plan:gate` 的 noOp 同源（声明 ∨ 内容寻址）。
  it("陈旧声明 planId（H12 前的旧产物）不得把零修订层读成有修订；真变了仍算有修订", () => {
    const revised = layerPlan("same")
    // 同一棵内容、声明值落后（真机：manifest single 声明 0000ac438824 / 内容哈希 f904d58a83d6）
    const staleBase: GamePlanV1 = { ...revised, planId: "0000ac438824" }
    expect(computePlanId(staleBase)).toBe(computePlanId(revised))
    expect(staleBase.planId).not.toBe(revised.planId) // 旧口径会判"有修订"
    expect(layerHasRevision({ layer: "single:0", basePlan: staleBase, revisedPlan: revised })).toBe(false)
    // 反方向：声明值相同但内容不同 ⇒ 也是零修订（`plan:gate` 的 noOp 只看 id 等式 ⇒ 恒 no-op）
    const contentChanged = layerPlan("changed")
    expect(layerHasRevision({ layer: "single:0", basePlan: { ...contentChanged, planId: staleBase.planId }, revisedPlan: { ...revised, planId: staleBase.planId } })).toBe(false)
    // 声明与内容都变 ⇒ 有修订（正常修订形态）
    expect(layerHasRevision({ layer: "single:0", basePlan: staleBase, revisedPlan: contentChanged })).toBe(true)
    // 该判据下请求构造：陈旧声明层进 unchanged、不产生请求
    const plan = strengthGatePortfolioRequestsOf({
      groups: [{ label: "0-vs-0", dir: "/evidence/0-vs-0", layers: [{ layer: "single:0", basePlan: staleBase, revisedPlan: revised }] }],
      side: 0,
      outDirRoot: "/o",
    })
    expect(plan.requests).toEqual([])
    expect(plan.unchanged).toEqual([{ label: "0-vs-0", layer: "single:0" }])
  })

  it("防御：同一（组, 层）键只产一个请求（重复键会让两批对局写进同一产物目录）", () => {
    const base = layerPlan("b")
    const next = layerPlan("n")
    const plan = strengthGatePortfolioRequestsOf({
      groups: [{
        label: "run-a",
        dir: "/evidence/run-a",
        layers: [
          { layer: "general", basePlan: base, revisedPlan: next },
          { layer: "general", basePlan: base, revisedPlan: layerPlan("n2") },
        ],
      }],
      side: 0,
      outDirRoot: "/o",
    })
    expect(plan.requests.map((r) => r.label)).toEqual(["run-a:general"])
    expect(plan.requests[0].revisedPlan.planId).toBe(next.planId) // 首次出现者胜
  })
})

describe("②a portfolio 层化：汇总裁决（逐层一票，rejected 支配）", () => {
  it("跨层汇总：任一层 rejected ⇒ rejected；全层 supported ⇒ supported；其余 ⇒ inconclusive", async () => {
    const { executor } = mockExecutor({
      "run-a:general": "supported",
      "run-a:single:hongniu": "rejected", // 一层否决 ⇒ 整轮否决
    })
    const plan = strengthGatePortfolioRequestsOf({
      groups: [portfolioGroup({ label: "run-a", singleLabel: "hongniu" })],
      side: 0,
      outDirRoot: "/o",
    })
    const pass = await gateFinalPass({ mode: "on", requests: plan.requests, unchanged: plan.unchanged, executor })
    expect(pass.pass).toBe(false)
    expect(pass.decision?.verdict).toBe("rejected")
    expect(pass.adoptionNote).toBeUndefined() // 拒就是拒（不写留痕）
    // 被否的**层**必须点名（审计要能看出是哪一层否决的）
    expect(pass.lines.join("\n")).toContain("run-a:single:hongniu")
    expect(pass.lines.join("\n")).toContain("this final is refused")

    const allSupported = await gateFinalPass({
      mode: "on",
      requests: plan.requests,
      executor: mockExecutor({ "run-a:general": "supported", "run-a:single:hongniu": "supported" }).executor,
    })
    expect(allSupported.pass).toBe(true)
    expect(allSupported.decision?.verdict).toBe("supported")
    expect(allSupported.adoptionNote).toBeUndefined()

    const mixed = await gateFinalPass({
      mode: "on",
      requests: plan.requests,
      executor: mockExecutor({ "run-a:general": "supported", "run-a:single:hongniu": "inconclusive" }).executor,
    })
    expect(mixed.pass).toBe(true)
    expect(mixed.decision?.verdict).toBe("inconclusive")
    expect(mixed.adoptionNote).toContain("run-a:single:hongniu:inconclusive")
    expect(mixed.lines.join("\n")).toContain("accepted with a recorded note")
  })

  it("unchanged 层单列一行留痕（不参与汇总）；不传 ⇒ 行与旧形态逐字节一致", async () => {
    const plan = strengthGatePortfolioRequestsOf({
      groups: [portfolioGroup({ label: "run-a", singleLabel: "hongniu", generalBase: "g", generalRevised: "g" })],
      side: 0,
      outDirRoot: "/o",
    })
    const { executor } = mockExecutor({ "run-a:single:hongniu": "inconclusive" })
    const pass = await gateFinalPass({ mode: "on", requests: plan.requests, unchanged: plan.unchanged, executor })
    const unchangedLine = pass.lines.find((l) => l.includes("unchanged layer(s) not measured"))
    expect(unchangedLine).toBe("  - unchanged layer(s) not measured (zero revision ⇒ not a measurement object): run-a:general")
    // 该行必须不影响裁决（只有一条 inconclusive 读数 ⇒ inconclusive）
    expect(pass.decision?.verdict).toBe("inconclusive")
    expect(pass.decision?.groups.map((g) => g.label)).toEqual(["run-a:single:hongniu"])
    // 旧调用形态（无 unchanged）报告逐字节不变：组行 + 0 组说明 + Adoption 行
    const legacy = summarizeStrengthGate([outcome("run-a:general", "supported")])
    expect(legacy.lines.some((l) => l.includes("unchanged layer(s)"))).toBe(false)
    expect(legacy.lines[0]).toBe("Strength gate (plan:gate paired protocol, N≥20 discipline): 1 group(s) · verdict=supported")
  })

  it("全部层零修订 ⇒ 0 请求（无测量对象 ⇒ inconclusive + 留痕），绝不静默放行", async () => {
    const plan = strengthGatePortfolioRequestsOf({
      groups: [portfolioGroup({ label: "run-a", singleLabel: "hongniu", generalBase: "g", generalRevised: "g", singleBase: "s", singleRevised: "s" })],
      side: 0,
      outDirRoot: "/o",
    })
    expect(plan.requests).toEqual([])
    const decision = await evaluateStrengthGate({ mode: "on", requests: plan.requests, unchanged: plan.unchanged })
    expect(decision?.verdict).toBe("inconclusive")
    expect(decision?.blocked).toBe(false)
    expect(decision?.adoptionNote).toContain("no evidence groups")
    expect(decision?.lines.join("\n")).toContain("run-a:general")
    expect(decision?.lines.join("\n")).toContain("run-a:single:hongniu")
  })

  it("执行器抛错 ⇒ 该（组, 层）inconclusive + gateVerdict=error（基建错误不阻断，但强制留痕）", async () => {
    const plan = strengthGatePortfolioRequestsOf({
      groups: [portfolioGroup({ label: "run-a", singleLabel: "hongniu" })],
      side: 0,
      outDirRoot: "/o",
    })
    const { executor } = mockExecutor({ "run-a:general": "supported" }) // single 层不在表里 ⇒ 抛错
    const pass = await gateFinalPass({ mode: "on", requests: plan.requests, executor })
    expect(pass.pass).toBe(true)
    expect(pass.decision?.verdict).toBe("inconclusive")
    expect(pass.decision?.groups.find((g) => g.label === "run-a:single:hongniu")?.gateVerdict).toBe("error")
    expect(pass.adoptionNote).toContain("run-a:single:hongniu:inconclusive")
  })
})

describe("②a portfolio 层化：真实执行器（注入假 runGate）与单树回归", () => {
  it("逐层请求各自把「该层基线树 × 该层修订树」写成文件并调 plan:gate（一局不跑）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strength-gate-portfolio-"))
    try {
      const seen: PlanGateCliArgs[] = []
      const executor = createPlanGateExecutor({
        runGate: async (args) => {
          seen.push(args)
          return fakeReport({ verdict: "adopt", n: 20, ci: [0.02, 0.10] })
        },
      })
      const plan = strengthGatePortfolioRequestsOf({
        groups: [portfolioGroup({
          label: "vs-hongniu",
          singleLabel: "hongniu",
          generalBase: "g-base",
          generalRevised: "g-next",
          singleBase: "s-base",
          singleRevised: "s-next",
          seedBase: 4242,
        })],
        side: 1,
        outDirRoot: join(dir, "sg"),
      })
      const outcomes = []
      for (const req of plan.requests) outcomes.push(await executor(req))
      expect(outcomes.map((o) => o.verdict)).toEqual(["supported", "supported"])
      expect(seen).toHaveLength(2)
      // general 层请求：同一证据目录（对局一致性推导源不变）、该层自己的两棵树
      expect(seen[0].runDir).toBe("/evidence/vs-hongniu")
      expect(seen[0].side).toBe(1)
      expect(seen[0].games).toBe(20)
      expect(seen[0].seedBase).toBe(4242)
      expect(seen[0].minEffect).toBe(0)
      expect((JSON.parse(readFileSync(seen[0].basePlanFile, "utf-8")) as GamePlanV1).planId).toBe(layerPlan("g-base").planId)
      expect((JSON.parse(readFileSync(seen[0].revisedPlanFile, "utf-8")) as GamePlanV1).planId).toBe(layerPlan("g-next").planId)
      // single 层请求：同证据目录 + **该层**的两棵树（sub 目录按 label 规范化隔离）
      expect(seen[1].runDir).toBe("/evidence/vs-hongniu")
      expect((JSON.parse(readFileSync(seen[1].basePlanFile, "utf-8")) as GamePlanV1).planId).toBe(layerPlan("s-base").planId)
      expect((JSON.parse(readFileSync(seen[1].revisedPlanFile, "utf-8")) as GamePlanV1).planId).toBe(layerPlan("s-next").planId)
      expect(seen[0].basePlanFile).toContain(join("sg", "vs-hongniu_general"))
      expect(seen[1].basePlanFile).toContain(join("sg", "vs-hongniu_single_hongniu"))
      expect(seen[0].allowOpponentMismatch).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("单树分支回归：strengthGateRequestsOf 的请求形状逐字段不变（label/outDir/默认值/无 unchanged 概念）", () => {
    const reqs = strengthGateRequestsOf({
      groups: groupsOf(),
      revisedPlan: makePlan("revised1"),
      side: 1,
      outDirRoot: "/out/plan.json.strength-gate",
      force: true,
    })
    expect(reqs.map((r) => r.label)).toEqual(["mirror-arm", "vs-opp"])
    expect(reqs.map((r) => r.outDir)).toEqual([
      join("/out/plan.json.strength-gate", "mirror-arm"),
      join("/out/plan.json.strength-gate", "vs-opp"),
    ])
    expect(reqs[0]).toEqual({
      label: "mirror-arm",
      runDir: "/evidence/mirror-arm",
      basePlan: makePlan("base0"),
      revisedPlan: makePlan("revised1"),
      side: 1,
      games: STRENGTH_GATE_DEFAULTS.games,
      seedBase: 100,
      alpha: STRENGTH_GATE_DEFAULTS.alpha,
      minEffect: STRENGTH_GATE_DEFAULTS.minEffect,
      concurrency: STRENGTH_GATE_DEFAULTS.concurrency,
      traceSignatures: "lean",
      force: true,
      outDir: join("/out/plan.json.strength-gate", "mirror-arm"),
    })
    // 单树 off 臂：决策恒 null、报告零改动（portfolio 的参数化不影响它）
    expect(summarizeStrengthGate([]).lines).toEqual([
      "Strength gate (plan:gate paired protocol, N≥20 discipline): 0 group(s) · verdict=inconclusive",
      "  - (no evidence groups: nothing to measure ⇒ inconclusive)",
      "Adoption: inconclusive (no strength evidence) ⇒ accepted with a recorded note (plan.sampling.adoptionNote).",
    ])
  })

})

// ── ①c 对手牌表解析（2026-10-10 基建缺陷修复）─────────────────────────────
//
// **缺陷**（真机证据 = `output/l1-integration-battles-20261010/RUN-LOG.md` §4.3/§6-1）：
// `strengthGateRequestsOf` 只传 `runDir` + `seedBase`，而 `plan:gate` 的 `deriveGateEvidence`
// 只在证据目录有**对手计划归档**（`plan.side<1-side>.json`）时才推得出对手牌表。reflect 批跑
// `side=0` + `opponent={type:"baseline"}` 的目录里只有 `plan.side0.json` ⇒ 推导必然 fail-fast
// ⇒ 闸一局未跑被折成 `verdict=inconclusive` + `gateVerdict="error"` ⇒ 放行 + 落**误导性**
// adoptionNote（同一请求补 `--opponent-deck` 后真实跑出 adopt：n=20、Δ=55pp）。
//
// **修复** = 请求构造前从证据 run 目录解析对手牌表（`readGateOpponentDeck`：baseline ⇒ 逐局
// `plan_trace.json` 的 `deckCodes`；计划型 ⇒ 不显式传），经增量可选键 `opponentDeckCode` 透传
// 给 `plan:gate` 的显式通道（`--opponent-deck` 等价入参）。读不出 ⇒ 照既有语义 error 留痕。

/** 证据 run 目录里 deckCode 的真实取值（`plan:batch` 的 `config.opponentDeckCode` 口径） */
const GATE_DECK_SELF = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const GATE_DECK_OPP = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

/** 证据目录归档的"自己那棵树"（`context.deckCode` 参与 trace 自洽闸） */
function selfPlan(id = "base0"): GamePlanV1 {
  const plan = makePlan(id)
  plan.context = { ...plan.context, deckCode: GATE_DECK_SELF }
  return plan
}

interface BaselineRunDirOptions {
  plan: GamePlanV1
  seedBase?: number
  /** 逐局 `plan_trace.json`（`side` = 本局主计划执舵位；`deckCodes` = 本局**实际座位序**） */
  traces?: ReadonlyArray<{ game: string; side: 0 | 1; deckCodes: readonly [string, string] }>
  summaryExtra?: Record<string, unknown>
}

/** 合成 baseline 对手的 `plan:batch` 证据 run 目录（`summary.json` + `plan.side0.json` + 逐局 trace） */
function makeBaselineRunDir(root: string, o: BaselineRunDirOptions): string {
  const dir = join(root, "evidence")
  writeJsonFile(join(dir, "summary.json"), {
    planId: o.plan.planId,
    gameVersion: CURRENT_VERSION,
    games: o.traces?.length ?? 0,
    seedBase: o.seedBase ?? 100,
    alternateFirstPlayer: true,
    ...(o.summaryExtra ?? {}),
  })
  writeJsonFile(join(dir, "plan.side0.json"), o.plan)
  for (const t of o.traces ?? []) {
    writeJsonFile(join(dir, t.game, "plan_trace.json"), {
      version: "PlanTraceV1",
      planId: o.plan.planId,
      side: t.side,
      deckCodes: [...t.deckCodes],
    })
  }
  return dir
}

describe("①c baseline 对手目录：从逐局 plan_trace.json 解析对手牌表", () => {
  it("deckCodes = 本局实际座位序 ⇒ 对手牌表按 trace.side 取另一格（交替局两侧互换也解得对）", async () => {
    const root = mkdtempSync(join(tmpdir(), "strength-gate-baseline-"))
    try {
      const plan = selfPlan()
      // 交替局：game-0001 自己执 side0（座位序 = [自己, 对手]）、game-0002 自己执 side1（互换）
      const runDir = makeBaselineRunDir(root, {
        plan,
        traces: [
          { game: "game-0001", side: 0, deckCodes: [GATE_DECK_SELF, GATE_DECK_OPP] },
          { game: "game-0002", side: 1, deckCodes: [GATE_DECK_OPP, GATE_DECK_SELF] },
        ],
      })
      const reading = await readGateOpponentDeck({ runDir, side: 0, basePlanId: plan.planId })
      expect(reading.source).toBe("trace")
      expect(reading.deckCode).toBe(GATE_DECK_OPP)
      expect(reading.detail).toContain("game-0001/plan_trace.json")
      expect(reading.detail).toContain("deckCodes[1]")
      // 只留交替局（自己执 side1）⇒ 自己那格 = deckCodes[1]，对手牌表仍解得出
      const swapDir = makeBaselineRunDir(join(root, "swap"), {
        plan,
        traces: [{ game: "game-0002", side: 1, deckCodes: [GATE_DECK_OPP, GATE_DECK_SELF] }],
      })
      const swapped = await readGateOpponentDeck({ runDir: swapDir, side: 0, basePlanId: plan.planId })
      expect(swapped.source).toBe("trace")
      expect(swapped.deckCode).toBe(GATE_DECK_OPP)
      expect(swapped.detail).toContain("deckCodes[0]")
      // summary 侧带 opponentDeckCode（将来产物形态）⇒ 优先于 trace
      const summaryDir = makeBaselineRunDir(join(root, "summary-first"), {
        plan,
        traces: [{ game: "game-0001", side: 0, deckCodes: [GATE_DECK_SELF, GATE_DECK_SELF] }],
        summaryExtra: { opponentDeckCode: GATE_DECK_OPP },
      })
      const fromSummary = await readGateOpponentDeck({ runDir: summaryDir, side: 0, basePlanId: plan.planId })
      expect(fromSummary.source).toBe("summary")
      expect(fromSummary.deckCode).toBe(GATE_DECK_OPP)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("自洽闸：trace 里自己那格与归档树 deckCode 不符（run 目录混装）⇒ 不采用（宁可 fail-fast 也不拿错牌表）", async () => {
    const root = mkdtempSync(join(tmpdir(), "strength-gate-inconsistent-"))
    try {
      const plan = selfPlan()
      const runDir = makeBaselineRunDir(root, {
        plan,
        // 自己执 side0，但 deckCodes[0] 却是对手牌表 ⇒ 与 plan.side0.json 的 deckCode 矛盾
        traces: [{ game: "game-0001", side: 0, deckCodes: [GATE_DECK_OPP, GATE_DECK_SELF] }],
      })
      const reading = await readGateOpponentDeck({ runDir, side: 0, basePlanId: plan.planId })
      expect(reading.source).toBe("none")
      expect(reading.deckCode).toBeNull()
      expect(reading.detail).toContain("读不出对手牌表")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("解析结果进请求（增量可选键）并透传执行器 → plan:gate 的 opponentDeckCode（= --opponent-deck）", async () => {
    const root = mkdtempSync(join(tmpdir(), "strength-gate-request-"))
    try {
      const plan = selfPlan()
      const runDir = makeBaselineRunDir(root, {
        plan,
        seedBase: 10000,
        traces: [{ game: "game-0001", side: 0, deckCodes: [GATE_DECK_SELF, GATE_DECK_OPP] }],
      })
      const reading = await readGateOpponentDeck({ runDir, side: 0, basePlanId: plan.planId })
      expect(reading.deckCode).toBe(GATE_DECK_OPP)
      const reqs = strengthGateRequestsOf({
        groups: [{
          label: "budget",
          dir: runDir,
          plan,
          seedBase: 10000,
          ...(reading.deckCode !== null ? { opponentDeckCode: reading.deckCode } : {}),
        }],
        revisedPlan: makePlan("r1"),
        side: 0,
        outDirRoot: join(root, "sg"),
      })
      expect(reqs[0].opponentDeckCode).toBe(GATE_DECK_OPP)
      // 执行器把它透传进 plan:gate 的入参（真闸据此走"显式对手牌表"通道 ⇒ 不再 fail-fast）
      const seen: PlanGateCliArgs[] = []
      const executor = createPlanGateExecutor({
        runGate: async (args) => {
          seen.push(args)
          return fakeReport({ verdict: "adopt", n: 20, ci: [0.02, 0.10] })
        },
      })
      expect((await executor(reqs[0])).verdict).toBe("supported")
      expect(seen[0].opponentDeckCode).toBe(GATE_DECK_OPP)
      // 对照：不带该键的请求 ⇒ 仍传 null（修复前行为，计划型对手走归档推导）
      await executor(strengthGateRequestsOf({
        groups: [{ label: "budget", dir: runDir, plan, seedBase: 10000 }],
        revisedPlan: makePlan("r1"),
        side: 0,
        outDirRoot: join(root, "sg2"),
      })[0])
      expect(seen[1].opponentDeckCode).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("计划型对手目录 ⇒ 不显式传（source=archived-plan），请求形状逐字节不变（旧路径零行为差）", async () => {
    const root = mkdtempSync(join(tmpdir(), "strength-gate-plan-opp-"))
    try {
      const plan = selfPlan()
      const runDir = join(root, "evidence")
      writeJsonFile(join(runDir, "summary.json"), { planId: plan.planId, gameVersion: CURRENT_VERSION, games: 2, seedBase: 100, alternateFirstPlayer: true })
      writeJsonFile(join(runDir, "plan.side0.json"), plan)
      writeJsonFile(join(runDir, "plan.side1.json"), makePlan("opp0"))
      // 即便目录里另有可读 trace，也不显式传（归档推导优先，交回 plan:gate 的既有路径）
      writeJsonFile(join(runDir, "game-0001", "plan_trace.json"), { version: "PlanTraceV1", side: 0, deckCodes: [GATE_DECK_SELF, GATE_DECK_OPP] })
      const reading = await readGateOpponentDeck({ runDir, side: 0, basePlanId: plan.planId })
      expect(reading.source).toBe("archived-plan")
      expect(reading.deckCode).toBeNull()
      const reqs = strengthGateRequestsOf({
        groups: [{ label: "g", dir: runDir, plan, seedBase: 100 }],
        revisedPlan: makePlan("r"),
        side: 0,
        outDirRoot: "/o",
      })
      expect("opponentDeckCode" in reqs[0]).toBe(false)
      // 逐字段 = 修复前的请求对象（十二个键，一个不多一个不少）
      expect(reqs[0]).toEqual({
        label: "g",
        runDir,
        basePlan: plan,
        revisedPlan: makePlan("r"),
        side: 0,
        games: STRENGTH_GATE_DEFAULTS.games,
        seedBase: 100,
        alpha: STRENGTH_GATE_DEFAULTS.alpha,
        minEffect: STRENGTH_GATE_DEFAULTS.minEffect,
        concurrency: STRENGTH_GATE_DEFAULTS.concurrency,
        traceSignatures: "lean",
        force: false,
        outDir: join("/o", "g"),
      })
      let seen: PlanGateCliArgs | null = null
      const executor = createPlanGateExecutor({
        runGate: async (args) => {
          seen = args
          return fakeReport({ verdict: "adopt", n: 20, ci: [0.02, 0.10] })
        },
      })
      await executor(reqs[0])
      expect((seen as unknown as PlanGateCliArgs).opponentDeckCode).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("①c 读不出对手牌表 ⇒ error 留痕（既有语义不变）+ note 标记可分辨", () => {
  it("note 标记：error（根本没测成）与「跑过但零配对」/「跑过有配对」三者机械可分辨", () => {
    const errored: StrengthGateGroupOutcome = {
      ...outcome("budget", "inconclusive", null),
      gateVerdict: "error",
      reason: "闸执行失败（按 inconclusive 放行留痕…；note 带 :error 标记）：读不出对手牌表",
    }
    const zeroPairs = outcome("budget", "inconclusive", null)
    const measured = outcome("budget", "inconclusive", 20)
    const noteError = adoptionNoteOf([errored])
    const noteZero = adoptionNoteOf([zeroPairs])
    const noteMeasured = adoptionNoteOf([measured])
    expect(noteError).toBe("inconclusive-adopted-without-strength-evidence (strength-gate: budget:inconclusive:error)")
    // 既有判别位保留：无配对读数 ⇒ token 不带 (n=…)
    expect(noteError).not.toContain("(n=")
    expect(noteZero).toBe("inconclusive-adopted-without-strength-evidence (strength-gate: budget:inconclusive)")
    expect(noteMeasured).toContain("budget:inconclusive(n=20)")
    expect(new Set([noteError, noteZero, noteMeasured]).size).toBe(3)
    // 报告侧也要能一眼分开（error 组单列一行）
    const lines = summarizeStrengthGate([errored, measured]).lines.join("\n")
    expect(lines).toContain("gate=error")
    expect(lines).toContain("the gate never ran")
  })

  it("baseline 目录无 trace（牌表不可读）⇒ 请求不显式传 ⇒ 真 plan:gate fail-fast（一局不跑）⇒ error 留痕", async () => {
    const root = mkdtempSync(join(tmpdir(), "strength-gate-nodeck-"))
    try {
      // 真 `runPlanGate` 的装载闸要合法计划（夹具与 run-plan-gate.test.ts 同形，判据为 validateGamePlan）
      const deck0 = DEFAULT_ASSETS_MANAGER.decode(GATE_DECK_SELF) as DeckConfig
      const validPlan = (reason: string, diceThreshold: number): GamePlanV1 => {
        const plan: GamePlanV1 = {
          version: "GamePlanV1",
          planId: "placeholder",
          parentPlanId: null,
          createdAt: "2026-10-10T00:00:00.000Z",
          author: "manual",
          context: { deckCode: GATE_DECK_SELF, opponent: { kind: "known_deck", deckCode: GATE_DECK_OPP } },
          predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: ["测试威胁"] },
          opening: { chooseActive: [{ characterDefId: deck0.characters[0]!, reason: "首发一号位" }], mulligan: [], reroll: [{ keepElements: ["pyro", "omni"], reason: "保留火骰与万能" }] },
          phases: [],
          rules: [{
            priority: 90,
            when: [{ field: "dice.total", op: "<=", value: diceThreshold }],
            then: { action_case: "declareEnd" },
            reason,
          }],
          fallback: { policy: "conservative" },
        }
        plan.planId = computePlanId(plan)
        return plan
      }
      const base = validPlan("骰尽结束回合", 2)
      const revised = validPlan("修订：更早收手", 3)
      const runDir = join(root, "evidence")
      writeJsonFile(join(runDir, "summary.json"), { planId: base.planId, gameVersion: CURRENT_VERSION, games: 2, seedBase: 100, alternateFirstPlayer: true })
      writeJsonFile(join(runDir, "plan.side0.json"), base)
      const reading = await readGateOpponentDeck({ runDir, side: 0, basePlanId: base.planId })
      expect(reading.source).toBe("none")
      expect(reading.deckCode).toBeNull()
      const reqs = strengthGateRequestsOf({
        groups: [{ label: "budget", dir: runDir, plan: base, seedBase: 100 }],
        revisedPlan: revised,
        side: 0,
        outDirRoot: join(root, "sg"),
      })
      expect("opponentDeckCode" in reqs[0]).toBe(false)
      // 缺省执行器 = 真 `runPlanGate`：derive 阶段 fail-fast（读不出对手牌表），一局都不跑
      const decision = await evaluateStrengthGate({ mode: "on", requests: reqs })
      expect(decision?.verdict).toBe("inconclusive")
      expect(decision?.blocked).toBe(false)
      expect(decision?.groups).toHaveLength(1)
      expect(decision?.groups[0].gateVerdict).toBe("error")
      expect(decision?.groups[0].pairs).toBeNull()
      expect(decision?.groups[0].reason).toContain("读不出对手牌表")
      expect(decision?.adoptionNote).toContain("budget:inconclusive:error")
      expect(decision?.adoptionNote).not.toContain("(n=")
      expect(decision?.lines.join("\n")).toContain("the gate never ran")
      // 许可语义不变：error 仍**放行**（基建错误不阻断进化链），但留痕可分辨
      const pass = await gateFinalPass({ mode: "on", requests: reqs })
      expect(pass.pass).toBe(true)
      expect(pass.adoptionNote).toContain("budget:inconclusive:error")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)
})
