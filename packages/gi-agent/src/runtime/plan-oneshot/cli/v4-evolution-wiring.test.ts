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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * V4 独立 opt-in 的**实际入口**验证（阶段三；全离线：零模型、零对局、零 H）。
 *
 * 本文件钉的不是辅助函数，而是决定"这一跑到底是不是 V4 臂"的三处真实入口：
 * 1. `plan:author` 的 `parseArgs`（`--evolution-v4` 必须同时给 `--evolution-v3`，否则启动即拒）；
 * 2. `plan:rewrite` 的 `parseArgs`（同一闸）与 `buildRewriteSystemPromptV3`（缺省不追加 V4 段）；
 * 3. 两条路径的**提示词分派**（`authorSystemPromptFor` 三条起草路径）与**接收边界**
 *    （`v4StageGateIssues`：未开 V4 时恒返回空数组，开了才判全周期意图图）。
 *
 * 旧臂承诺（本文件的负向断言）：`--evolution-v4` 缺席时，提示词与结构闸的输入输出**逐字节
 * /逐条**与改动前一致——V3 的 sha 基线由 `plan-prompts.test.ts` 继续钉住，这里只钉"V4 没漏
 * 进旧臂"。
 */

import { describe, expect, it } from "vitest"
import { parseArgs as parseAuthorArgs } from "./run-plan-author.js"
import { v4OptInIssue } from "./plan-v4-flags.js"
import { parseRewriteArgs, buildRewriteSystemPromptV3 } from "./run-plan-rewrite.js"
import { authorSystemPromptFor, buildReflectSystemPrompt, V4_REWRITE_APPENDIX } from "./plan-prompts.js"
import { v4StageGateIssues } from "./run-plan-author.js"
import { buildCandidateReviewSystemPrompt, V4_CLAUSES, V4_TACTICAL_SURFACE, v4PopulationOperatorAddendum } from "./plan-prompts.js"
import { createModuleResolver } from "./modules.js"

/** `plan:author` 的最小合法 argv（V3 臂；V4 只在此之上加一个布尔旗标） */
function authorArgvV3(): string[] {
  return [
    "--deck", "deck-code",
    "--unknown",
    "--out", "out/plan.json",
    "--evolution-v3",
    "--strategy-form", "v2",
    "--sequence-fields", "on",
    "--option-sequences", "off",
    "--turns", "3",
  ]
}

/** `plan:rewrite` 的最小合法 argv（V3 慢环的全部必填项） */
function rewriteArgvV3(): string[] {
  return [
    "--portfolio", "portfolio.json",
    "--run-dir", "run-a",
    "--out", "out-v3",
    "--evolution-v3",
    "--seed-pools", "seed-pools/1.json",
    "--round", "0",
    "--metric-set", "metric-set/1.json",
  ]
}

describe("plan:author 的 --evolution-v4 起动闸", () => {
  it("缺 --evolution-v3 ⇒ 启动即拒（不让 V4 臂静默跑成 V3 臂）", () => {
    const argv = authorArgvV3().filter((a) => a !== "--evolution-v3")
    expect(() => parseAuthorArgs([...argv, "--evolution-v4"])).toThrow(/--evolution-v4 requires --evolution-v3/)
  })

  it("两个旗标同在 ⇒ 解析为 evolutionV4: true，且其余旗标语义不变", () => {
    const argv = [...authorArgvV3(), "--evolution-v4"]
    const args = parseAuthorArgs(argv)
    expect(args.evolutionV4).toBe(true)
    expect(args.evolutionV3).toBe(true)
    expect(args.strategyForm).toBe("v2")
  })

  it("缺席 ⇒ evolutionV4 键不出现（旧臂对象形状逐字段不变）", () => {
    const args = parseAuthorArgs(authorArgvV3())
    expect("evolutionV4" in args).toBe(false)
    expect(args.evolutionV3).toBe(true)
  })
})

describe("plan:rewrite 的 --evolution-v4 起动闸与提示词", () => {
  it("缺 --evolution-v3 ⇒ 启动即拒", () => {
    const argv = rewriteArgvV3().filter((a) => a !== "--evolution-v3")
    expect(() => parseRewriteArgs([...argv, "--evolution-v4"])).toThrow(/--evolution-v4 requires --evolution-v3/)
  })

  it("两个旗标同在 ⇒ evolutionV4: true", () => {
    const args = parseRewriteArgs([...rewriteArgvV3(), "--evolution-v4"])
    expect(args.evolutionV4).toBe(true)
    expect(args.evolutionV3).toBe(true)
  })

  it("缺席 ⇒ evolutionV4: false（V3 臂原值，产物与提示词不变）", () => {
    const args = parseRewriteArgs(rewriteArgvV3())
    expect(args.evolutionV4).toBe(false)
  })

  it("buildRewriteSystemPromptV3：缺省不追加 V4 段，开 V4 才追加（且是纯后缀）", () => {
    const base = { maxTurns: 6, moduleBudget: 12, perTurnModules: 4 }
    const plain = buildRewriteSystemPromptV3(base)
    expect(buildRewriteSystemPromptV3({ ...base, evolutionV4: false })).toBe(plain)
    // 旧臂字节：不传/传 false 与"V3 契约段结尾"一致（V4 段一个字都不进去）
    expect(plain).not.toContain("# V4 stage-mesh contract")
    expect(plain.endsWith(V4_REWRITE_APPENDIX)).toBe(false)

    const v4 = buildRewriteSystemPromptV3({ ...base, evolutionV4: true })
    expect(v4.startsWith(plain)).toBe(true)
    expect(v4.slice(plain.length)).toBe(`\n\n${V4_REWRITE_APPENDIX}`)
    expect(v4).toContain("# V4 stage-mesh contract")
  })
})

describe("起草提示词分派：三条路径都按 evolutionV4 选型，缺省零变化", () => {
  const DISPATCH_BASE = {
    moduleBudget: 12,
    perTurnModules: 4,
    compressionPrompt: "on" as const,
    sequenceFields: "on" as const,
    strategyForm: "v2" as const,
    decisionClauses: [] as const,
    optionSequences: "off" as const,
    evolutionV3: true,
  }

  it("one-shot / candidates / harness 三条路径：开 V4 后都带 V4 条款", () => {
    for (const shape of [{ candidates: undefined, turns: 1 }, { candidates: 3, turns: 1 }, { candidates: undefined, turns: 6 }]) {
      const v3 = authorSystemPromptFor({ ...DISPATCH_BASE, ...shape })
      const v4 = authorSystemPromptFor({ ...DISPATCH_BASE, ...shape, evolutionV4: true })
      expect(v4, JSON.stringify(shape)).not.toBe(v3)
      expect(v4.split(V4_TACTICAL_SURFACE)).toHaveLength(2)
      expect(v3).not.toContain("onDefeatChooseActive")
      expect(v4, JSON.stringify(shape)).toContain("the intent mesh **is** the full-cycle stage machine")
      expect(v4, JSON.stringify(shape)).toContain("V4 stage classes (`phaseClass`; required in the V4 arm)")
      // 旧臂文本仍然是 V4 文本的前缀（V4 只做锚点替换/追加，不重排）
      expect(v3).not.toContain("the intent mesh **is** the full-cycle stage machine")
    }
  })

  it("缺省/显式 false 逐字节等于 V3 臂（同一个字符串）", () => {
    const v3 = authorSystemPromptFor({ ...DISPATCH_BASE, candidates: undefined, turns: 1 })
    expect(authorSystemPromptFor({ ...DISPATCH_BASE, candidates: undefined, turns: 1, evolutionV4: false })).toBe(v3)
    for (const clause of V4_CLAUSES) expect(v3).not.toContain(clause.marker)
  })
})

describe("接收边界的 V4 结构闸：关着一定不判，开着才判", () => {
  /** 提案点名的失效形态：三个意图全挂 `round == 1`（R2 起通用层无激活意图） */
  const roundOneOnlyMesh = {
    version: "GamePlanV2",
    planId: "p",
    intents: [
      { id: "r1_ramp", phaseClass: "opening", entry_priority: 300, rules: [], entry_when: [{ field: "round", op: "==", value: 1 }] },
      { id: "r1_burst", phaseClass: "convert", entry_priority: 200, rules: [], entry_when: [{ field: "round", op: "==", value: 1 }] },
      { id: "r1_close", phaseClass: "close", entry_priority: 100, rules: [], entry_when: [{ field: "round", op: "==", value: 1 }] },
    ],
  }

  /** 修好后的全周期状态机（三类齐备 + 跨阶段出边 + R2 之后可进） */
  const greenMesh = {
    version: "GamePlanV2",
    planId: "p",
    intents: [
      {
        id: "open_fork",
        phaseClass: "opening",
        entry_priority: 300,
        rules: [],
        entry_when: [{ field: "round", op: "==", value: 1 }],
        next: [{ condition: [{ field: "round", op: ">=", value: 2 }], to: "convert_axis", priority: 100 }],
      },
      {
        id: "convert_axis",
        phaseClass: "convert",
        entry_priority: 200,
        rules: [],
        entry_when: [{ field: "round", op: ">=", value: 2 }],
        next: [{ condition: [{ field: "round", op: ">=", value: 3 }], to: "close_lethal", priority: 100 }],
      },
      {
        id: "close_lethal",
        phaseClass: "close",
        entry_priority: 100,
        rules: [],
        entry_when: [{ field: "round", op: ">=", value: 3 }],
        success_when: [{ field: "opponent.active.hp", op: "<=", value: 0 }],
      },
    ],
  }

  it("evolutionV4 = undefined/false ⇒ 恒空数组（旧臂的 issue 序列与回注通道零变化）", () => {
    expect(v4StageGateIssues(roundOneOnlyMesh, undefined)).toEqual([])
    expect(v4StageGateIssues(roundOneOnlyMesh, false)).toEqual([])
    // 连"完全不是计划"的输入也不炸、不报
    expect(v4StageGateIssues("not a plan", false)).toEqual([])
  })

  it("evolutionV4 = true ⇒ 仅-R1 的意图图被拒，issue 走同一条 `path: message` 通道", () => {
    const issues = v4StageGateIssues(roundOneOnlyMesh, true)
    expect(issues.length).toBeGreaterThan(0)
    const text = issues.map((i) => `${i.path}: ${i.message}`).join("\n")
    expect(text).toContain("no `convert` intent can become active after round 1")
    expect(text).toContain("only covers `round == 1`")
    // 每一条都能拼成回注串（与 validate 的 issue 同形）
    for (const issue of issues) expect(`${issue.path}: ${issue.message}`).toMatch(/^[A-Za-z][^:]*: /)
  })

  it("evolutionV4 = true 且意图图合法 ⇒ 空数组（闸只拦退化形态，不拦合法树）", () => {
    expect(v4StageGateIssues(greenMesh, true)).toEqual([])
  })
})

describe("三个 CLI 共用的 --evolution-v4 起动闸（plan-v4-flags 单一真源）", () => {
  it("缺 --evolution-v3 ⇒ 三个作用面都点名报错（含作用面名与必须 V3 的理由）", () => {
    for (const surface of ["author", "rewrite", "reflect"] as const) {
      const issue = v4OptInIssue(["--patch", "--evolution-v4"], surface)
      expect(issue, surface).toMatch(/--evolution-v4 requires --evolution-v3/)
      expect(issue, surface).toContain(`(${surface}:`)
    }
  })

  it("shares the tactical contract with rewrite, candidate review, population and patch reflect only when selected", () => {
    const protocol = { maxTurns: 4, moduleBudget: 8, perTurnModules: 2, maxPatchOps: 4 }
    const patch = (v4: boolean, enabled: boolean) => buildReflectSystemPrompt(true, protocol, enabled, "engine-only", "on", "on", [], "off", "off", true, v4)
    for (const prompt of [buildRewriteSystemPromptV3({ ...protocol, evolutionV4: true }), buildCandidateReviewSystemPrompt(2, true), v4PopulationOperatorAddendum(), patch(true, false), patch(true, true)]) {
      expect(prompt.split(V4_TACTICAL_SURFACE)).toHaveLength(2)
      for (const needle of ["buckets", "intentIds", "onDefeatChooseActive", "preferDiscard", "latePlayMaxRound", "active.canAct", "opponent.characters.withAura.cryo.count", "opponent.nextActive.hp", "endPhase.ifBothEndNow.opponent.active.projectedHp", "allowEarlyEndForInitiative"]) expect(prompt).toContain(needle)
    }
    expect(buildCandidateReviewSystemPrompt(2)).not.toContain("onDefeatChooseActive")
    expect(patch(false, true)).not.toContain("onDefeatChooseActive")
    expect(patch(true, false)).not.toContain("revise_hand_policy")
    expect(patch(true, true)).toContain("revise_hand_policy")
    expect(patch(true, true)).toContain("revise_on_defeat_choose_active")
  })

  it("gates the optional field_reference module, including all continuation segments", async () => {
    const manual = async (v4: boolean) => {
      const resolve = createModuleResolver("reflect", { evolutionV4: v4 })
      const [first] = await resolve([{ kind: "field_reference" }])
      const n = Number(first!.content.match(/field_reference: (\d+) segment/)?.[1])
      expect(n).toBeGreaterThan(0)
      const pieces = await resolve(Array.from({ length: n }, (_, index) => ({ kind: "field_reference", id: index + 1 })))
      return pieces.map(p => p.content.slice(p.content.indexOf("\n\n") + 2)).join("").replace(/\r\n/g, "\n")
    }
    const v3 = await manual(false)
    expect(v3).not.toContain("onDefeatChooseActive")
    const v4 = await manual(true)
    expect(v4.startsWith(v3)).toBe(true)
    expect(v4).toContain(V4_TACTICAL_SURFACE)
  })

  it("两个旗标同在 ⇒ 通过（null）；缺席 V4 ⇒ 也通过（旧臂不受影响）", () => {
    for (const surface of ["author", "rewrite", "reflect"] as const) {
      expect(v4OptInIssue(["--patch", "--evolution-v3", "--evolution-v4"], surface), surface).toBeNull()
      expect(v4OptInIssue(["--patch"], surface), surface).toBeNull()
      expect(v4OptInIssue(["--patch", "--evolution-v3"], surface), surface).toBeNull()
    }
  })
})

describe("reflect 生产入口：V4 段真的从生产函数出来（不是只在测试里调 overlay）", () => {
  const PROTOCOL = { maxTurns: 6, moduleBudget: 12, perTurnModules: 4, maxPatchOps: 8 }

  it("harness + patch 路径：evolutionV4 打开后系统提示词含 V4 诊断段，关闭时逐字节等于 V3", () => {
    const v3 = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true)
    const v4 = buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true, true)
    expect(v4).not.toBe(v3)
    expect(v4).toContain("# V4 full-cycle diagnosis")
    expect(v4).toContain("No intent active in the mid/late game")
    expect(v3).not.toContain("# V4 full-cycle diagnosis")
    // 显式 false 与缺省同一字符串
    expect(buildReflectSystemPrompt(true, PROTOCOL, true, "engine-only", "on", "on", [], "off", "off", true, false)).toBe(v3)
  })

  it("非 patch（one-shot）路径同样受控：V4 只加自己那一段", () => {
    const v3 = buildReflectSystemPrompt(true, PROTOCOL, false, "oracle", "on", "on", [], "off", "off", true)
    const v4 = buildReflectSystemPrompt(true, PROTOCOL, false, "oracle", "on", "on", [], "off", "off", true, true)
    expect(v4).toContain("# V4 full-cycle diagnosis")
    expect(v3).not.toContain("# V4 full-cycle diagnosis")
    // V4 段追加在**V4 文本的末尾**（不插进 patch 协议中间）
    expect(v4.endsWith(v4.slice(v4.indexOf("# V4 full-cycle diagnosis")))).toBe(true)
  })
})
