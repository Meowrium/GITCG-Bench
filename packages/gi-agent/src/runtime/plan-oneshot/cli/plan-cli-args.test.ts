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
 * F9（2026-09-20 工具链审计修复批）：四个 plan CLI 的**旗标解析健壮性**对账用例。
 *
 * 背景：`plan:validate` / `plan:author` / `plan:ablate` / `plan:organize-export` 此前
 * 一律用 `argv.indexOf("--flag")` 读参数 ⇒ ① 拼错的旗标（如 `--decison-discipline`）
 * **静默忽略**，"处理臂"跑成控制臂；② `Number(...)` 无边界 ⇒ `--turns abc` → NaN
 * 静默退回 one-shot、`--top abc` → NaN ⇒ `slice(0, NaN)` = 空报告、
 * `--max-lines abc` → NaN ⇒ 永不截断。本文件对四者的解析器（纯函数）逐个钉住：
 * 未知旗标报 `unknown flag: --xxx`，数值越界/非数报错，合法形态照常通过。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseValidateArgs } from "./run-plan-validate.js"
import { parseArgs as parseAuthorArgs, generalPlanPromptSection, parseFinalizedGeneralPlan, assessAuthorArtifact, candidatePairwiseMechanismDiffOf, parseCandidateMechanisms } from "./run-plan-author.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { parseAblateArgs, unparseableRefNote } from "./run-plan-ablate.js"
import { parseArgs as parseOrganizeExportArgs } from "./run-plan-organize-export.js"

const throwsWith = (fn: () => unknown, needle: string): void => {
  let message = ""
  try {
    fn()
  } catch (e) {
    message = e instanceof Error ? e.message : String(e)
  }
  expect(message).toContain(needle)
}

describe("F9 plan:validate 旗标解析", () => {
  it("合法形态：位置参数 + --sequence-fields + --option-sequences", () => {
    expect(parseValidateArgs(["plan.json"])).toEqual({ planPath: "plan.json", sequenceFields: "on", optionSequences: "off" })
    expect(parseValidateArgs(["plan.json", "--sequence-fields", "off"])).toEqual({ planPath: "plan.json", sequenceFields: "off", optionSequences: "off" })
    expect(parseValidateArgs(["--", "plan.json", "--sequence-fields", "on"])).toEqual({ planPath: "plan.json", sequenceFields: "on", optionSequences: "off" })
    // 旗标在前也不再被当成 planPath（旧实现会把 "off" 当 planPath）
    expect(parseValidateArgs(["--sequence-fields", "off", "plan.json"])).toEqual({ planPath: "plan.json", sequenceFields: "off", optionSequences: "off" })
    // 方案 B P1：--option-sequences 缺省 off（今日形态逐字节不变），on 显式开启
    expect(parseValidateArgs(["plan.json", "--option-sequences", "on"])).toEqual({ planPath: "plan.json", sequenceFields: "on", optionSequences: "on" })
    expect(parseValidateArgs(["--option-sequences", "on", "plan.json", "--sequence-fields", "off"]))
      .toEqual({ planPath: "plan.json", sequenceFields: "off", optionSequences: "on" })
  })

  it("拼错的旗标报错退出（语义错误的关键形态：静默忽略过一次）", () => {
    throwsWith(() => parseValidateArgs(["plan.json", "--decison-discipline", "cf"]), "unknown flag: --decison-discipline")
  })

  it("多余位置参数 / 缺 plan 路径报错", () => {
    throwsWith(() => parseValidateArgs(["a.json", "b.json"]), "unexpected positional argument: b.json")
    throwsWith(() => parseValidateArgs([]), "usage: pnpm run plan:validate")
    throwsWith(() => parseValidateArgs(["plan.json", "--sequence-fields", "maybe"]), "--sequence-fields 只接受 on|off")
    throwsWith(() => parseValidateArgs(["plan.json", "--option-sequences", "maybe"]), "--option-sequences 只接受 on|off")
  })

  it("接线测试（源码级）：解析出的旗标必须真的进 validateGamePlan（只解析不接线 = 静默 no-op）", () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "run-plan-validate.ts"), "utf-8")
    expect(src).toContain('optionSequences = parseOptionSequencesMode(args[++i])')
    expect(src).toContain("optionSequences: optionSequences === \"on\"")
    expect(src).toContain("const { planPath, sequenceFields, optionSequences } = args")
  })
})

describe("F9 plan:author 旗标解析", () => {
  const MINIMAL = ["--deck", "DECK", "--mirror", "--out", "out.json"]

  it("合法形态：最小可用 + 带值旗标", () => {
    const a = parseAuthorArgs(MINIMAL)
    expect(a.deck).toBe("DECK")
    expect(a.out).toBe("out.json")
    expect(a.opponent).toEqual({ kind: "mirror" })
    expect(a.turns).toBe(1)
    expect(a.repair).toBe(2)
    const b = parseAuthorArgs([...MINIMAL, "--turns", "4", "--repair", "0", "--max-tokens", "65536", "--stream", "--no-thinking", "--seed", "7"])
    expect(b.turns).toBe(4)
    expect(b.repair).toBe(0)
    expect(b.stream).toBe(true)
    expect(b.thinking).toBe(false)
    expect(b.seed).toBe(7)
  })

  it("--evolution-v3 的缺省轮次是 9（不是 one-shot 的 1）；显式 --turns 仍可覆盖", () => {
    const V3 = [...MINIMAL, "--evolution-v3", "--strategy-form", "v2", "--sequence-fields", "on", "--option-sequences", "off"]
    expect(parseAuthorArgs(V3).turns).toBe(9)
    expect(parseAuthorArgs([...V3, "--turns", "12"]).turns).toBe(12)
    // 下限仍是 3（route_compare → draft → final）
    throwsWith(() => parseAuthorArgs([...V3, "--turns", "2"]), "--turns >= 3")
  })

  it("未知旗标报错（实验开关拼错 = 静默跑成对照臂）", () => {
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--decison-discipline", "cf"]), "unknown flag: --decison-discipline")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--stratgy-form", "v2"]), "unknown flag: --stratgy-form")
  })

  it("数值旗标边界：--repair / --turns / --module-budget / --per-turn-modules / --max-tokens / --temperature", () => {
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--repair", "abc"]), "--repair 必须是有限数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--repair", "-1"]), "--repair 必须是 ≥0 的整数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--repair", "1.5"]), "--repair 必须是 ≥0 的整数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--turns", "abc"]), "--turns 必须是正整数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--turns", "0"]), "--turns 必须是正整数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--module-budget", "x"]), "--module-budget 必须是有限数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--module-budget", "-2"]), "--module-budget 必须是 ≥0 的整数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--per-turn-modules", "0"]), "--per-turn-modules 必须是正整数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--max-tokens", "0"]), "--max-tokens 必须是正整数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--temperature", "-1"]), "--temperature 必须 ≥ 0")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--seed", "1.5"]), "--seed 必须是整数")
    // 边界合法
    expect(parseAuthorArgs([...MINIMAL, "--temperature", "0"]).temperature).toBe(0)
  })

  it("--candidate-differentiation：缺省 off（旧路径）；on 接受；非法值启动报错", () => {
    expect(parseAuthorArgs(MINIMAL).candidateDifferentiation).toBe(false)
    expect(parseAuthorArgs([...MINIMAL, "--candidate-differentiation", "on"]).candidateDifferentiation).toBe(true)
    expect(parseAuthorArgs([...MINIMAL, "--candidate-differentiation", "off"]).candidateDifferentiation).toBe(false)
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--candidate-differentiation", "yes"]), "--candidate-differentiation 只接受 on|off")
  })

  it("--candidates 范围 / 与 --turns>1 互斥", () => {
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--candidates", "5"]), "--candidates 必须是 2..4 的整数")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--candidates", "2", "--turns", "4"]), "--candidates 与 --turns>1")
  })

  it("对手参数互斥与缺失", () => {
    throwsWith(() => parseAuthorArgs(["--deck", "D", "--out", "o.json"]), "需要 --opponent-deck / --mirror / --unknown / --opponent-set 之一")
    throwsWith(() => parseAuthorArgs(["--deck", "D", "--opponent-set", "f.txt", "--mirror", "--out", "o.json"]), "--opponent-set（General）与 --opponent-deck / --mirror / --unknown 互斥")
    throwsWith(() => parseAuthorArgs(["--deck", "D", "--opponent-set", "f.txt", "--anchor", "--out", "o.json"]), "--anchor 与 --opponent-set 同用暂不支持")
  })

  it("--general-plan 仅用于指定对手的 Single，并与 General 起草互斥", () => {
    const single = ["--deck", "D", "--opponent-deck", "O", "--out", "o.json"]
    expect(parseAuthorArgs([...single, "--general-plan", "general.json"]).generalPlanFile).toBe("general.json")
    throwsWith(() => parseAuthorArgs(["--deck", "D", "--mirror", "--out", "o.json", "--general-plan", "g.json"]), "必须同时指定 --opponent-deck")
    throwsWith(() => parseAuthorArgs(["--deck", "D", "--opponent-set", "set.txt", "--out", "o.json", "--general-plan", "g.json"]), "--general-plan 与 --opponent-set 互斥")
  })

  it("General 提示包含规则索引、公共段全文和 Single 增量纪律", () => {
    const general = {
      planId: "general0001",
      rules: [{ priority: 10 }],
      intents: [{ intentId: "setup", entry_when: [], rules: [{}, {}] }],
      phases: [],
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      fallback: { policy: "conservative" },
    } as unknown as GamePlanV1
    const text = generalPlanPromptSection(general)
    expect(text).toContain("global: 1 rule(s), priorities [10]")
    // V2 General：索引同时给出意图网规模（否则 Single 看不到 V2 的规则面）
    expect(text).toContain("- intents: 1 (entry_when present on 1, rules total 2)")
    expect(text).toContain('"opening"')
    expect(text).toContain('"selectCard"')
    expect(text).toContain('"fallback"')
    expect(text).toContain("Write only the specialized increment")
    expect(text).toContain("general_plan module")
    expect(text).toContain("existing reason to name the closest General rule")
    expect(text).toContain("phase:<phaseId>:<priority> or global:<priority>")
    expect(text).toContain("changes which legal branch wins")
    expect(text).toContain("an opponent id in every when is not required")
    expect(text).toContain("use empty opening arrays")
    expect(text).toContain("insertBefore")
    const v2Section = generalPlanPromptSection(general, "{}", "v2")
    expect(v2Section).not.toContain("closest General rule")
    expect(v2Section).toContain("insertBefore")
    expect(v2Section).toContain("intent:<intentId>:<priority>")
    expect(v2Section).toContain("intents[].rules[]")
    expect(v2Section).toContain("intent setup: 2 rule(s)")
  })

  it("--general-plan 装载校验：接受 V1/V2，拒绝非对象、错版本、错牌组、known_deck 与缺公共段", () => {
    const general = {
      version: "GamePlanV1",
      planId: "g1",
      context: { deckCode: "D", opponent: { kind: "unknown_deck" } },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      fallback: { policy: "conservative" },
      rules: [],
      phases: [],
    }
    const text = JSON.stringify(general)
    expect(parseFinalizedGeneralPlan(text, "D").planId).toBe("g1")
    // GamePlanV2 的公共段与 V1 同形，同样可作 Single 输入
    expect(parseFinalizedGeneralPlan(JSON.stringify({ ...general, version: "GamePlanV2", intents: [] }), "D").planId).toBe("g1")
    throwsWith(() => parseFinalizedGeneralPlan("not json", "D"), "not valid JSON")
    throwsWith(() => parseFinalizedGeneralPlan("[]", "D"), "expected a JSON object")
    throwsWith(() => parseFinalizedGeneralPlan(JSON.stringify({ ...general, version: "x" }), "D"), "expected GamePlanV1/GamePlanV2")
    throwsWith(() => parseFinalizedGeneralPlan(text, "OTHER"), "与本次 --deck 不一致")
    throwsWith(() => parseFinalizedGeneralPlan(JSON.stringify({ ...general, context: { ...general.context, opponent: { kind: "known_deck", deckCode: "O" } } }), "D"), "必须是 unknown_deck")
    throwsWith(() => parseFinalizedGeneralPlan(JSON.stringify({ ...general, opening: undefined }), "D"), "缺少 opening 或 fallback")
    throwsWith(() => parseFinalizedGeneralPlan(JSON.stringify({ ...general, fallback: undefined }), "D"), "缺少 opening 或 fallback")
  })

  it("author 质量门接受正常 final，拒绝 turn-cap 与初始不可执行计划", () => {
    const plan = {
      rules: [{ priority: 1, when: [], then: { action_case: "useSkill" } }],
      phases: [],
    } as unknown as GamePlanV1
    expect(assessAuthorArtifact(plan, "final").admissible).toBe(true)
    expect(assessAuthorArtifact(plan, "turn_cap_draft").status).toBe("turncap-salvage")
    const noInitial = { ...plan, rules: [], phases: [{ when: [{ field: "round", op: ">=", value: 3 }], rules: plan.rules }] } as unknown as GamePlanV1
    const quality = assessAuthorArtifact(noInitial, "final")
    expect(quality.admissible).toBe(false)
    expect(quality.status).toBe("initial-action-unexecutable")
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "run-plan-author.ts"), "utf-8")
    expect(src).toContain("oneShot.fellBackToAttempt")
    expect(src).toContain("chosen.plan.sampling?.fellBackToAttempt")
    expect(src).toContain('outcome.status === "turn_cap_draft"')
  })

  it("缺 --deck/--out 时报 usage；值可含 -- 前缀（--prompt-prefix）", () => {
    throwsWith(() => parseAuthorArgs(["--deck", "D"]), "usage: plan:author")
    const a = parseAuthorArgs([...MINIMAL, "--prompt-prefix", "--draft-only"])
    expect(a.promptPrefix).toBe("--draft-only")
  })

  it("布尔旗标后的多余位置参数报错", () => {
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--stream", "extra"]), "unexpected positional argument: extra")
  })

  it("封闭词表旗标仍走既有报错", () => {
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--sequence-fields", "maybe"]), "--sequence-fields 只接受 on|off")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--option-sequences", "maybe"]), "--option-sequences 只接受 on|off")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--decision-discipline", "cf2"]), "--decision-discipline 未知条款")
    throwsWith(() => parseAuthorArgs([...MINIMAL, "--game-version", "v9.9.9"]), "--game-version 非法")
  })

  it("方案 B P1：--option-sequences 缺省 off（今日形态逐字节不变），on 走封闭词表", () => {
    expect(parseAuthorArgs(MINIMAL).optionSequences).toBe("off")
    expect(parseAuthorArgs([...MINIMAL, "--option-sequences", "on"]).optionSequences).toBe("on")
    expect(parseAuthorArgs([...MINIMAL, "--option-sequences", "off"]).optionSequences).toBe("off")
  })
})

describe("F9 plan:ablate 旗标解析", () => {
  const MINIMAL = ["--base", "r0.json", "--revised", "r1.json", "--reflection", "refl.json", "--baseline-run", "run", "--side", "0", "--opponent-plan", "opp.json", "--out", "out"]

  it("合法形态与缺省值", () => {
    const a = parseAblateArgs(MINIMAL)
    expect(a.side).toBe(0)
    expect(a.top).toBe(5)
    expect(a.games).toBe(10)
    expect(a.minEffect).toBeCloseTo(0.03)
    expect(a.coverageTol).toBeCloseTo(0.05)
    expect(a.evidenceRaw).toBe("oracle")
    expect(a.portfolioMode).toBe(false)
    expect(a.force).toBe(false)
  })

  it("未知旗标报错", () => {
    throwsWith(() => parseAblateArgs([...MINIMAL, "--coverge-tol", "0.1"]), "unknown flag: --coverge-tol")
    throwsWith(() => parseAblateArgs([...MINIMAL, "--force", "extra"]), "unexpected positional argument: extra")
  })

  it("数值旗标边界（NaN 会让 slice(0, NaN) 产出空报告 / 判据全线 inconclusive）", () => {
    throwsWith(() => parseAblateArgs([...MINIMAL, "--top", "abc"]), "--top 必须是正整数")
    throwsWith(() => parseAblateArgs([...MINIMAL, "--top", "0"]), "--top 必须是正整数")
    throwsWith(() => parseAblateArgs([...MINIMAL, "--games", "-3"]), "--games 必须是正整数")
    throwsWith(() => parseAblateArgs([...MINIMAL, "--min-effect", "abc"]), "--min-effect 必须是有限数")
    throwsWith(() => parseAblateArgs([...MINIMAL, "--min-effect", "-0.1"]), "--min-effect 必须 ≥ 0")
    throwsWith(() => parseAblateArgs([...MINIMAL, "--coverage-tol", "x"]), "--coverage-tol 必须是有限数")
  })

  it("--side / --evidence 闭集（此前 Number(...) as 0|1 会被类型断言掩盖）", () => {
    // MINIMAL 自带 `--side 0`（get() 取首次出现）⇒ 本组用不含 --side 的形态
    const NO_SIDE = ["--base", "r0.json", "--revised", "r1.json", "--reflection", "refl.json", "--baseline-run", "run", "--opponent-plan", "opp.json", "--out", "out"]
    throwsWith(() => parseAblateArgs([...NO_SIDE, "--side", "3"]), "--side 需为 0|1")
    throwsWith(() => parseAblateArgs([...NO_SIDE, "--side", "0.0"]), "--side 需为 0|1")
    throwsWith(() => parseAblateArgs([...NO_SIDE, "--side", "abc"]), "--side 需为 0|1")
    throwsWith(() => parseAblateArgs([...NO_SIDE, "--evidence", "oracle-free"]), "--evidence 需为 oracle|engine-only")
    expect(parseAblateArgs([...NO_SIDE, "--side", "1"]).side).toBe(1)
    expect(parseAblateArgs([...NO_SIDE, "--evidence", "engine-only"]).evidenceRaw).toBe("engine-only")
  })

  it("portfolio 模式探测（三个旗标任一出现即进入）", () => {
    const a = parseAblateArgs(["--portfolio-base", "b.json", "--portfolio-revised", "r.json", "--evidence-runs", "x,y", "--reflection", "refl.json", "--out", "out"])
    expect(a.portfolioMode).toBe(true)
    expect(a.evidenceRunsRaw).toBe("x,y")
  })
})

describe("F9 plan:organize-export 旗标解析", () => {
  const MINIMAL = ["--run-dir", "run", "--out", "pack"]

  it("合法形态与缺省上限", () => {
    const a = parseOrganizeExportArgs(MINIMAL)
    expect(a.runDir).toBe("run")
    expect(a.out).toBe("pack")
    expect(a.games).toBe("all")
    expect(a.maxLines).toBe(2000)
    expect(a.maxChars).toBe(200000)
  })

  it("--games 三种形态 + 非法值", () => {
    expect(parseOrganizeExportArgs([...MINIMAL, "--games", "3"]).games).toBe(3)
    expect(parseOrganizeExportArgs([...MINIMAL, "--games", "outliers"]).games).toBe("outliers")
    expect(parseOrganizeExportArgs([...MINIMAL, "--outliers"]).games).toBe("outliers")
    throwsWith(() => parseOrganizeExportArgs([...MINIMAL, "--games", "0"]), "--games 需为 all | 正整数 | outliers")
    throwsWith(() => parseOrganizeExportArgs([...MINIMAL, "--games", "x"]), "--games 需为 all | 正整数 | outliers")
  })

  it("未知旗标 / 位置参数 / 上限边界", () => {
    throwsWith(() => parseOrganizeExportArgs([...MINIMAL, "--max-line", "10"]), "unknown flag: --max-line")
    throwsWith(() => parseOrganizeExportArgs([...MINIMAL, "extra"]), "unexpected positional argument: extra")
    // NaN ⇒ 旧行为是"永不截断"（digest 无界膨胀），0/负 ⇒ 空 digest——两向都 fail-fast
    throwsWith(() => parseOrganizeExportArgs([...MINIMAL, "--max-lines", "abc"]), "--max-lines 必须是正整数")
    throwsWith(() => parseOrganizeExportArgs([...MINIMAL, "--max-lines", "0"]), "--max-lines 必须是正整数")
    throwsWith(() => parseOrganizeExportArgs([...MINIMAL, "--max-chars", "-1"]), "--max-chars 必须是正整数")
    expect(parseOrganizeExportArgs([...MINIMAL, "--max-lines", "10", "--max-chars", "100"]).maxLines).toBe(10)
  })

  it("缺 --run-dir/--out 报 usage", () => {
    throwsWith(() => parseOrganizeExportArgs(["--run-dir", "run"]), "usage: pnpm run plan:organize-export")
  })
})

describe("M6 不可解析 ruleRef 的归因文案", () => {
  it("switch_route 链锚点单列（暂不支持消融验证）", () => {
    for (const ref of ["opening", "fallback", "global", "phase:mid_game", "intent:setup"]) {
      expect(unparseableRefNote(ref)).toContain("switch_route 链锚点暂不支持消融验证")
      expect(unparseableRefNote(ref)).toContain(ref)
    }
  })

  it("其它格式问题走通用文案（单条规则的合法 ref 不会走到本函数）", () => {
    expect(unparseableRefNote("phase:mid_game:5")).toContain("格式不符")
    expect(unparseableRefNote("garbage")).toContain("格式不符")
    expect(unparseableRefNote("global:")).toContain("格式不符")
  })
})

describe("候选两两机制差异（P1-5 复核修复：next 自己的声明 + 不做声明失真判定）", () => {
  const baseRule = { priority: 30, then: { action_case: "declareEnd" }, reason: "end" }
  const sharedPhase = { phaseId: "p1", when: [], rules: [] }
  const common = {
    planId: "common",
    opening: { chooseActive: [{ characterDefId: 1104, reason: "x" }] },
    rules: [baseRule],
    phases: [sharedPhase],
  }
  const prior = {
    ...common,
    planId: "prior",
    opening: { chooseActive: [{ characterDefId: 2203, reason: "x" }] },
  }
  const nextMissingPhaseDecl = {
    ...common,
    planId: "next",
    opening: { chooseActive: [{ characterDefId: 1507, reason: "x" }] },
    phases: [{ phaseId: "p2", when: [], rules: [] }],
  }
  const nextLegitSharedAxis = {
    ...common,
    planId: "next2",
    opening: { chooseActive: [{ characterDefId: 1507, reason: "x" }] },
    rules: [{ priority: 10, when: [], then: { action_case: "useSkill" }, reason: "skill" }, baseRule],
  }

  it("next 漏声明它改的轴 ⇒ 拒绝（并集不参与判定）", () => {
    const diff = candidatePairwiseMechanismDiffOf(
      { plan: prior, mechanisms: ["opening", "phases"] },
      { plan: nextMissingPhaseDecl, mechanisms: ["opening"] },
    )
    expect(diff.ok).toBe(false)
    expect(diff.issues.join(String.fromCharCode(10))).toContain("undeclared mechanism: phases")
  })

  it("共享轴在两者间未变、但 opening 与规则都变了 ⇒ 通过（不判「声明失真」）", () => {
    const diff = candidatePairwiseMechanismDiffOf(
      { plan: prior, mechanisms: ["opening"] },
      { plan: nextLegitSharedAxis, mechanisms: ["opening", "rules", "phases"] },
    )
    expect(diff.ok).toBe(true)
    expect(diff.opening).toBeGreaterThanOrEqual(1)
    expect(diff.rules).toBeGreaterThanOrEqual(1)
  })

  it("mechanisms 声明解析：词的闭集与去重", () => {
    expect(parseCandidateMechanisms(undefined)).toEqual({ ok: true, mechanisms: [] })
    expect(parseCandidateMechanisms(["opening", "rules", "opening"])).toEqual({ ok: true, mechanisms: ["opening", "rules"] })
    expect(parseCandidateMechanisms(["opening", "reasoning"]).ok).toBe(false)
    expect(parseCandidateMechanisms("opening").ok).toBe(false)
  })
})
