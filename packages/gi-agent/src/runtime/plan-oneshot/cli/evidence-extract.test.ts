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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * evidence-extract 的 threat 读数注入测试：formatThreat 纯函数 +
 * extractFullDigest 行格式（用临时 run 目录，全离线）。
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { CHARACTER_TAG_DISABLE_SKILL } from "@gi-tcg/typings"
import {
  compactStateDigest,
  ENGINE_DELEGATED_NOTE,
  extractDecisionEvidence,
  extractFullDigest,
  findOracleArtifacts,
  formatChosen,
  formatInfoFlow,
  formatThreat,
  isDigestVisibleEntry,
} from "./evidence-extract.js"
import { isEngineDelegatedPick } from "../trace.js"
import type { PlanTraceFile } from "../trace.js"

describe("digest 列标签英文化（2026-09-13 i18n；威胁 token 仍为中文，设计如此）", () => {
  /** 最小可解析 state 签名：元素骰 electro×2 + omni×1，我方 2 手牌、敌方 0 手牌 */
  const STATE = JSON.stringify({
    roundNumber: 3,
    currentTurn: 1,
    player: [
      {
        activeCharacterId: 1,
        character: [
          { id: 1, definitionId: 1407, health: 8, maxHealth: 10, energy: 2, maxEnergy: 3, aura: 4, defeated: false },
          { id: 3, definitionId: 1403, health: 6, maxHealth: 10, energy: 0, maxEnergy: 3, aura: 0, defeated: false },
        ],
        dice: [4, 4, 8],
        handCard: [{ definitionId: 1 }, { definitionId: 2 }],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
        initiativeSkill: [],
      },
      {
        activeCharacterId: 2,
        character: [
          { id: 2, definitionId: 1602, health: 5, maxHealth: 12, energy: 0, maxEnergy: 2, aura: 1, defeated: false },
          { id: 4, definitionId: 1603, health: 0, maxHealth: 12, energy: 0, maxEnergy: 2, aura: 0, defeated: true },
        ],
        dice: [],
        handCard: [],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
        initiativeSkill: [],
      },
    ],
  })

  it("compactStateDigest：列标签全英文（round / our active / opp active / dice / hand / alive）", () => {
    const d = compactStateDigest(STATE, 0)
    expect(d).toContain("round3")
    expect(d).toContain("our active ")
    expect(d).toContain("opp active ")
    expect(d).toContain("aura=cryo") // 对手出战 aura=1 → cryo
    expect(d).toContain("dice[electro2+omni1/3]")
    expect(d).toContain("hand 2")
    expect(d).toContain("opp hand 0")
    expect(d).toContain("alive 2v1")
    // 旧中文列标签全部退场（角色名 gloss 来自 assets，不在断言范围）
    for (const old of ["我方出战", "对手出战", "手牌", "存活", "无元素", "共"]) expect(d).not.toContain(old)
  })

  it("formatChosen / 失败占位文本英文化", () => {
    expect(formatChosen(null)).toBe("(none)")
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewDamage: 3 })).toContain("(preview dmg3)")
    expect(formatChosen({ actionCase: "switchActive", targetDefId: 1602 })).toContain("switchActive → ")
    expect(compactStateDigest("{ not json", 0)).toBe("(state parse failed)")
  })

  // 2026-09-29：调和的弃牌对象第一次进入 LLM 可见面（此前只有裸 `elementalTuning`）。
  it("formatChosen / 调和渲染弃牌与骰面；旧产物（无键）逐字节退化为裸词", () => {
    // 旧产物：两键皆缺 ⇒ 与原行为逐字节一致
    expect(formatChosen({ actionCase: "elementalTuning", costSum: 1 })).toBe("elementalTuning")
    // 两键齐全：`discard <名>(<defId>) →<骰面>`
    const full = formatChosen({ actionCase: "elementalTuning", discardDefId: 311502, targetDiceType: "pyro" })
    expect(full).toBe(`elementalTuning discard ${DEFAULT_ASSETS_MANAGER.getNameSync(311502)}(311502) →pyro`)
    // 只有骰面（defId 解析不出）⇒ 不臆造牌名
    expect(formatChosen({ actionCase: "elementalTuning", targetDiceType: "omni" })).toBe("elementalTuning discard ? →omni")
  })
  // 2026-10-22「后台料理 / combatFood」批：playCard 的"喂给了谁"第一次进入可见面。
  it("formatChosen / playCard 渲染目标 defId；旧产物（无键）逐字节退化", () => {
    const nm = (id: number) => DEFAULT_ASSETS_MANAGER.getNameSync(id) ?? String(id)
    // 旧产物：无 targetDefIds ⇒ 与旧行逐字节一致（不给旧 trace 造噪声）
    expect(formatChosen({ actionCase: "playCard", cardDefId: 333003, costSum: 1 }))
      .toBe(`playCard ${nm(333003)} (cost 1)`)
    // 单目标：`playCard 莲花酥 →1404`（报告钉住的行形态；载荷 = defId，非名字）
    expect(formatChosen({ actionCase: "playCard", cardDefId: 333003, costSum: 1, targetDefIds: [1404] }))
      .toBe(`playCard ${nm(333003)} →1404 (cost 1)`)
    // 多目标：逗号连接
    expect(formatChosen({ actionCase: "playCard", cardDefId: 333011, targetDefIds: [1309, 1404] }))
      .toBe(`playCard ${nm(333011)} →1309,1404`)
    // 空数组 = 有效读数"没有目标"（无 → 段，等价旧形态）
    expect(formatChosen({ actionCase: "playCard", cardDefId: 333011, targetDefIds: [] }))
      .toBe(`playCard ${nm(333011)}`)
  })

  // 2026-10-23 P0 读数链路：useSkill 的"打的是谁"第一次进入可见面。
  it("formatChosen / useSkill 渲染目标 defId；旧产物（无键）逐字节退化", () => {
    const nm = (id: number) => DEFAULT_ASSETS_MANAGER.getNameSync(id) ?? String(id)
    // 旧产物：两键皆缺 ⇒ 与旧行逐字节一致（含旧口径的负值实体编号 targetDefId）
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewDamage: 3 }))
      .toBe(`useSkill ${nm(11041)}(preview dmg3)`)
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewDamage: 3, targetDefId: -500033 }))
      .toBe(`useSkill ${nm(11041)}(preview dmg3)`)
    // 主伤害目标：`useSkill <名> →1404`
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, mainTargetDefId: 1404 }))
      .toBe(`useSkill ${nm(11041)} →1404`)
    // 技能自选目标（与 playCard 目标段同形）
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, targetDefIds: [1309, 1404] }))
      .toBe(`useSkill ${nm(11041)} →1309,1404`)
    // 两键同时存在：主目标段在前、自选目标段在后（来源不同，不合并）
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, mainTargetDefId: 1404, targetDefIds: [1309, 1404], previewDamage: 2 }))
      .toBe(`useSkill ${nm(11041)} →1404 →1309,1404(preview dmg2)`)
  })

  it("formatThreat 的中文 token 是设计决策（与 reflect 说明段逐字配套）", () => {
    expect(formatThreat({ maxDamage: 6, lethal: true })).toBe(" | 威胁:dmg6/斩杀!")
  })
})

describe("formatThreat", () => {
  it("无数据返回空串（旧 trace 兼容）", () => {
    expect(formatThreat(undefined)).toBe("")
    expect(formatThreat({})).toBe("")
  })

  it("逐字段紧凑拼接，lethal 有显著标记", () => {
    expect(formatThreat({ maxDamage: 6 })).toBe(" | 威胁:dmg6")
    expect(formatThreat({ maxDamage: 6, lethal: true })).toBe(" | 威胁:dmg6/斩杀!")
    expect(formatThreat({ burstReady: true, burstP: 0.625 })).toBe(" | 威胁:爆发就绪/爆发P0.625")
    expect(formatThreat({ maxDamage: 4, maxDamageAfterSwitch: 8 })).toBe(" | 威胁:dmg4/切后dmg8")
    // lethal=false / burstReady=false 不产生噪声
    expect(formatThreat({ lethal: false, burstReady: false })).toBe("")
  })
})

describe("extractFullDigest 威胁读数注入", () => {
  let runDir = ""

  afterAll(async () => {
    if (runDir) await rm(runDir, { recursive: true, force: true })
  })

  function traceWithThreat(threat: PlanTraceFile["entries"][number]["threat"]): PlanTraceFile {
    return {
      version: "PlanTraceV1",
      planId: "p",
      parentPlanId: null,
      seed: 1,
      deckCodes: null,
      side: 0,
      opponentPolicy: "baseline",
      entries: [
        {
          seq: 0,
          round: 1,
          turn: 0,
          method: "action",
          stateLogIndex: null,
          phaseId: null,
          candidateCount: 3,
          matchedRule: { scope: "global", priority: 10, reason: "r" },
          fallbackUsed: false,
          chosen: { actionCase: "declareEnd" },
          notes: [],
          threat,
        },
      ],
      summary: {
        result: "win",
        rounds: 1,
        decisionCounts: { total: 1, ruleMatched: 1, fallback: 0 },
        coverage: 1,
        perMethod: {},
        perRuleHits: {},
        perRuleThenMiss: {},
        perRuleThenMissAvailability: {},
        perRuleThenMissPreviewFiltered: {},
      },
    }
  }

  it("带 threat 的 action 行追加威胁读数；无 threat 的旧 trace 行不变", async () => {
    runDir = await mkdtemp(join(tmpdir(), "evidence-extract-"))
    await mkdir(join(runDir, "game-0001"))
    await mkdir(join(runDir, "game-0002"))
    await writeFile(
      join(runDir, "game-0001", "plan_trace.json"),
      JSON.stringify(traceWithThreat({ maxDamage: 7, lethal: true, burstP: 0.5 })),
    )
    await writeFile(
      join(runDir, "game-0002", "plan_trace.json"),
      JSON.stringify(traceWithThreat(undefined)),
    )

    const digest = await extractFullDigest(runDir, 0)
    expect(digest.totalPoints).toBe(2)
    expect(digest.lines[0]).toContain("| 威胁:dmg7/斩杀!/爆发P0.5")
    expect(digest.lines[1]).not.toContain("威胁")
  })
})

describe("findOracleArtifacts（engine-only 泄漏断言）", () => {
  let runDir = ""

  afterAll(async () => {
    if (runDir) await rm(runDir, { recursive: true, force: true })
  })

  it("顶层与 game-* 子目录的 plan_eval* 全部列出；干净目录返回空", async () => {
    runDir = await mkdtemp(join(tmpdir(), "oracle-leak-"))
    await mkdir(join(runDir, "game-0001"), { recursive: true })
    await mkdir(join(runDir, "game-0002"), { recursive: true })
    // 陈旧 ISMCTS 残留 + NN 产物 + side1 变体都应被捕获
    await writeFile(join(runDir, "plan_eval_summary.json"), "{}")
    await writeFile(join(runDir, "plan_eval_summary.nn.side1.json"), "{}")
    await writeFile(join(runDir, "game-0001", "plan_eval.json"), "{}")
    await writeFile(join(runDir, "game-0002", "plan_eval.nn.side1.json"), "{}")
    // 非 eval 产物不受影响
    await writeFile(join(runDir, "summary.json"), "{}")
    await writeFile(join(runDir, "plan.side0.json"), "{}")
    await writeFile(join(runDir, "game-0001", "plan_trace.json"), "{}")

    const hits = await findOracleArtifacts(runDir)
    expect(hits.length).toBe(4)
    expect(hits.some((h) => h.endsWith("plan_eval_summary.json"))).toBe(true)
    expect(hits.some((h) => h.includes("game-0001"))).toBe(true)
    expect(hits.some((h) => h.includes("summary.json") && !h.includes("plan_eval"))).toBe(false)

    const clean = await mkdtemp(join(tmpdir(), "oracle-clean-"))
    try {
      expect(await findOracleArtifacts(clean)).toEqual([])
    } finally {
      await rm(clean, { recursive: true, force: true })
    }
  })
})

describe("engine-only 证据提取（eval 文件存在也物理短路）", () => {
  let runDir = ""

  afterAll(async () => {
    if (runDir) await rm(runDir, { recursive: true, force: true })
  })

  function richTrace(): PlanTraceFile {
    return {
      version: "PlanTraceV1",
      planId: "p",
      parentPlanId: null,
      seed: 1,
      deckCodes: null,
      side: 0,
      opponentPolicy: "baseline",
      entries: [
        {
          seq: 0, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
          candidateCount: 3,
          matchedRule: { scope: "global", priority: 10, reason: "r" },
          fallbackUsed: false,
          chosen: { actionCase: "useSkill", skillDefId: 11041 },
          notes: [],
          threat: { maxDamage: 9, lethal: true },
          thenMiss: ["global:20"],
        },
        {
          seq: 1, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
          candidateCount: 2,
          matchedRule: null,
          fallbackUsed: true,
          fallbackPolicy: "conservative",
          chosen: { actionCase: "declareEnd" },
          notes: [],
        },
        {
          seq: 2, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
          candidateCount: 3,
          matchedRule: { scope: "global", priority: 30, reason: "r2" },
          fallbackUsed: false,
          chosen: { actionCase: "declareEnd" },
          notes: [],
        },
      ],
      summary: {
        result: "loss",
        rounds: 1,
        decisionCounts: { total: 3, ruleMatched: 2, fallback: 1 },
        coverage: 2 / 3,
        perMethod: {},
        perRuleHits: { "global:10": 1, "global:30": 1 },
        perRuleThenMiss: { "global:20": 1 },
        perRuleThenMissAvailability: {},
        perRuleThenMissPreviewFiltered: {},
      },
    }
  }

  it("extractFullDigest 降级为引擎侧列：无 oracle 列、thenMiss/fallback 标记、declareEnd 计数", async () => {
    runDir = await mkdtemp(join(tmpdir(), "engine-only-"))
    await mkdir(join(runDir, "game-0001"))
    await writeFile(join(runDir, "game-0001", "plan_trace.json"), JSON.stringify(richTrace()))
    // 故意放 eval 文件：engine-only 必须不读（泄漏通道短路）
    await writeFile(join(runDir, "game-0001", "plan_eval.nn.json"), JSON.stringify({
      points: [{ seq: 0, round: 1, visitGap: 0.9, isBlunder: true, oracleBest: "{}", chosen: null, matchedRule: "global:10" }],
    }))

    const digest = await extractFullDigest(runDir, 0, { evidence: "engine-only", evalSuffix: "nn" })
    expect(digest.totalPoints).toBe(3)
    expect(digest.blunders).toBe(0)
    expect(digest.thenMissPoints).toBe(1)
    expect(digest.declareEnds).toBe(2)
    expect(digest.fallbacks).toBe(1)
    for (const line of digest.lines) {
      expect(line).not.toMatch(/oracle|✗|✓| ~/u)
    }
    expect(digest.lines[0]).toContain("thenMiss:global:20")
    expect(digest.lines[1]).toContain("<fallback:conservative>")
  })

  it("extractDecisionEvidence：blunder 段消失，斩杀威胁点产出，label 前缀生效", async () => {
    const ev = await extractDecisionEvidence(runDir, 0, { evidence: "engine-only", label: "vs-hongniu" })
    expect(ev.blunderLines).toEqual([])
    expect(ev.threatLines.length).toBe(1)
    expect(ev.threatLines[0]).toContain("vs-hongniu/game-0001")
    expect(ev.threatLines[0]).toContain("斩杀!")
    expect(ev.fallbackLines.length).toBe(1)
    expect(ev.fallbackLines[0]).toContain("vs-hongniu/game-0001")

    // oracle 口径对照：同一目录能读到 blunder（证明上面是门控而非数据缺失）
    const evOracle = await extractDecisionEvidence(runDir, 0, { evalSuffix: "nn" })
    expect(evOracle.blunderLines.length).toBe(1)
    expect(evOracle.threatLines).toEqual([])
  })
})

describe("digest 手牌附着（a4）与决策行费用/无效化读数（a3）（2026-09-19）", () => {
  /**
   * 名称 gloss 来自 assets（默认语言 CHS，随环境而变）——断言里不硬编码名字，
   * 统一用与 evidence-extract 的 nameOf 同源的取值方式，逐字节钉扎才不受语言影响。
   */
  const nm = (defId: number) => DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)

  /**
   * 最小可解析 state 签名（无任何 attachment = 旧产物形态）。
   * 我方 2 手牌、敌方 0 手牌；阵容与首个 describe 的 STATE 同构（便于逐字节钉扎）。
   */
  const STATE_NO_ATTACH = JSON.stringify({
    roundNumber: 3,
    currentTurn: 1,
    player: [
      {
        activeCharacterId: 1,
        character: [
          { id: 1, definitionId: 1407, health: 8, maxHealth: 10, energy: 2, maxEnergy: 3, aura: 4, defeated: false },
          { id: 3, definitionId: 1403, health: 6, maxHealth: 10, energy: 0, maxEnergy: 3, aura: 0, defeated: false },
        ],
        dice: [4, 4, 8],
        handCard: [{ definitionId: 1 }, { definitionId: 2 }],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
        initiativeSkill: [],
      },
      {
        activeCharacterId: 2,
        character: [
          { id: 2, definitionId: 1602, health: 5, maxHealth: 12, energy: 0, maxEnergy: 2, aura: 1, defeated: false },
          { id: 4, definitionId: 1603, health: 0, maxHealth: 12, energy: 0, maxEnergy: 2, aura: 0, defeated: true },
        ],
        dice: [],
        handCard: [],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
        initiativeSkill: [],
      },
    ],
  })

  /** 同构签名 + 己方手牌附着（一卡多附着 / 单附着 / 未知 defId / 无附着 / 空附着数组）+ 对手手牌附着 */
  const STATE_WITH_ATTACH = JSON.stringify({
    roundNumber: 3,
    currentTurn: 1,
    player: [
      {
        activeCharacterId: 1,
        character: [
          { id: 1, definitionId: 1407, health: 8, maxHealth: 10, energy: 2, maxEnergy: 3, aura: 4, defeated: false },
          { id: 3, definitionId: 1403, health: 6, maxHealth: 10, energy: 0, maxEnergy: 3, aura: 0, defeated: false },
        ],
        dice: [4, 4, 8],
        handCard: [
          // 一卡多附着（费用降低 + 不可调和）
          { definitionId: 322014, attachment: [{ definitionId: 202 }, { definitionId: 207 }] },
          // 单附着（无效化）
          { definitionId: 330006, attachment: [{ definitionId: 208 }] },
          // 未知附着 defId → 原样渲染数字
          { definitionId: 321018, attachment: [{ definitionId: 999 }] },
          // 无 attachment 字段（旧产物形态）
          { definitionId: 312010 },
          // 空附着数组（不产出读数）
          { definitionId: 332001, attachment: [] },
        ],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
        initiativeSkill: [],
      },
      {
        activeCharacterId: 2,
        character: [
          { id: 2, definitionId: 1602, health: 5, maxHealth: 12, energy: 0, maxEnergy: 2, aura: 1, defeated: false },
          { id: 4, definitionId: 1603, health: 0, maxHealth: 12, energy: 0, maxEnergy: 2, aura: 0, defeated: true },
        ],
        dice: [],
        // 对手手牌附着物理不可见（hide=true）：即使签名里残留也必须不渲染
        handCard: [{ definitionId: 332001, attachment: [{ definitionId: 208 }] }],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
        initiativeSkill: [],
      },
    ],
  })

  it("无附着时 digest 除声明演进外逐字节等于旧产物（整行钉扎 + 无 handMods 段）", () => {
    const d = compactStateDigest(STATE_NO_ATTACH, 0)
    // 两处差集都是"恒有数据"的格式演进（P0-1）：① 己方出战位补 aura（aura 对称）
    // ② pile 余量段。附着相关的实体制/角色附着标记在此形态下必须**完全不出现**。
    expect(d).toBe(
      `round3 | our active ${nm(1407)}(1407) HP8/10 E2/3 aura=electro ${nm(1403)}(E0/3) | opp active ${nm(1602)}(1602) HP5/12 E0/2 aura=cryo | dice[electro2+omni1/3] | hand 2[1,2] | opp hand 0 | pile 0/0 | alive 2v1`,
    )
    expect(d).not.toContain("handMods")
    expect(d).not.toContain("+s")
    expect(d).not.toContain("[disabled]")
    // 附着字段存在但为空数组 = 同样不追加（增量可选键的"空"形态）
    expect(compactStateDigest(STATE_WITH_ATTACH, 0).startsWith(
      `round3 | our active ${nm(1407)}(1407) HP8/10 E2/3 aura=electro ${nm(1403)}(E0/3) | opp active ${nm(1602)}(1602) HP5/12 E0/2 aura=cryo | dice[electro2+omni1/3] | hand 5[322014,330006,321018,312010,332001] | opp hand 1 | pile 0/0 | alive 2v1 | `,
    )).toBe(true)
  })

  it("带附着的 digest 行：多附着逗号分隔、多卡空格分隔、未知 defId 原样数字、仅己方、置于末尾", () => {
    const d = compactStateDigest(STATE_WITH_ATTACH, 0)
    const mods = `handMods[${nm(322014)}(322014):cost-1,no-tuning ${nm(330006)}(330006):effectless ${nm(321018)}(321018):999]`
    expect(d).toContain(mods)
    // 段位置 = parts 末尾
    expect(d.endsWith(mods)).toBe(true)
    // 无附着字段 / 空附着数组的卡不产出读数；签名里残留的对手手牌附着（player[1]）在 side0 视角也不渲染
    expect(d).not.toContain(nm(312010))
    expect(d).not.toContain(nm(332001))
    // "仅己方"边界的另一侧：side1 视角下 player[1] 的手牌附着即"我方"，照常渲染
    expect(compactStateDigest(STATE_WITH_ATTACH, 1)).toContain(`handMods[${nm(332001)}(332001):effectless]`)
  })

  /**
   * trace.ts 侧 costSum/effectless（a2）是增量可选键（`effectless?: true`）。纯函数
   * 用例走本地加宽类型喂入两键；`effectless: false` 这类声明外形态由下方 JSON 路径覆盖。
   */
  type ChosenLite = NonNullable<Parameters<typeof formatChosen>[0]> & { costSum?: number; effectless?: boolean }
  const chosenLite = (c: ChosenLite) => formatChosen(c)

  it("a3：chosen 带 costSum / effectless 的渲染；两键皆无（旧产物）逐字节不变", () => {
    // 旧 chosen：与现状逐字节一致
    expect(formatChosen({ actionCase: "playCard", cardDefId: 322014 })).toBe(`playCard ${nm(322014)}`)
    expect(chosenLite({ actionCase: "playCard", cardDefId: 322014 })).toBe(`playCard ${nm(322014)}`)
    // 带 costSum
    expect(chosenLite({ actionCase: "playCard", cardDefId: 322014, costSum: 2 })).toBe(`playCard ${nm(322014)} (cost 2)`)
    // costSum=0 是有意义的读数（0 费/免费），必须渲染
    expect(chosenLite({ actionCase: "playCard", cardDefId: 322014, costSum: 0 })).toBe(`playCard ${nm(322014)} (cost 0)`)
    // 带 effectless（无效化）
    expect(chosenLite({ actionCase: "playCard", cardDefId: 330006, effectless: true })).toBe(`playCard ${nm(330006)} [EFFECTLESS]`)
    // 两键同时：cost 在前、EFFECTLESS 追加在后
    expect(chosenLite({ actionCase: "playCard", cardDefId: 330006, costSum: 4, effectless: true })).toBe(
      `playCard ${nm(330006)} (cost 4) [EFFECTLESS]`,
    )
    // 非 playCard 分支不受两键影响（a3 只升级 playCard 行）
    expect(chosenLite({ actionCase: "useSkill", skillDefId: 11041, previewDamage: 3, costSum: 3, effectless: true }))
      .toBe(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewDamage: 3 }))
  })

  it("a3 决策行端到端：extractFullDigest 的 chose 列带 cost/EFFECTLESS", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hand-mods-"))
    try {
      await mkdir(join(dir, "game-0001"))
      // chosen 新键（a2 已声明 `effectless?: true`）：整体 cast 让运行期 JSON 也能
      // 携带声明外取值（下方 effectless:false），与真实产物从 JSON.parse 读入的形态同构
      const trace = {
        version: "PlanTraceV1",
        planId: "p",
        parentPlanId: null,
        seed: 1,
        deckCodes: null,
        side: 0,
        opponentPolicy: "baseline",
        entries: [
          {
            seq: 0, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
            candidateCount: 3,
            matchedRule: { scope: "global", priority: 10, reason: "r" },
            fallbackUsed: false,
            chosen: { actionCase: "playCard", cardDefId: 330006, costSum: 4, effectless: true },
            notes: [],
          },
          {
            seq: 1, round: 1, turn: 0, method: "action", stateLogIndex: 1, phaseId: null,
            candidateCount: 2,
            matchedRule: { scope: "global", priority: 20, reason: "r2" },
            fallbackUsed: false,
            chosen: { actionCase: "playCard", cardDefId: 322014 },
            notes: [],
          },
          {
            seq: 2, round: 1, turn: 0, method: "action", stateLogIndex: 2, phaseId: null,
            candidateCount: 1,
            matchedRule: { scope: "global", priority: 30, reason: "r3" },
            fallbackUsed: false,
            // 运行期数据里的 effectless:false（a1 只落 true）：防御性渲染 = 无标记
            chosen: { actionCase: "playCard", cardDefId: 332001, effectless: false },
            notes: [],
          },
        ],
        summary: {
          result: "win",
          rounds: 1,
          decisionCounts: { total: 3, ruleMatched: 3, fallback: 0 },
          coverage: 1,
          perMethod: {},
          perRuleHits: {},
          perRuleThenMiss: {},
          perRuleThenMissAvailability: {},
          perRuleThenMissPreviewFiltered: {},
        },
      } as unknown as PlanTraceFile
      await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify(trace))

      const digest = await extractFullDigest(dir, 0)
      expect(digest.lines[0]).toContain(`| chose playCard ${nm(330006)} (cost 4) [EFFECTLESS]`)
      // 旧 chosen 行（无两键）渲染不变
      expect(digest.lines[1]).toContain(`| chose playCard ${nm(322014)}`)
      expect(digest.lines[1]).not.toContain("(cost ")
      expect(digest.lines[1]).not.toContain("EFFECTLESS")
      // 防御性：effectless=false 不渲染标记
      expect(digest.lines[2]).toContain(`| chose playCard ${nm(332001)}`)
      expect(digest.lines[2]).not.toContain("EFFECTLESS")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

/**
 * P0-1 digest 实体渲染升级（2026）：实体可见读数（variableName/shield/hasUsagePerRound）、
 * 角色附着摘要（护盾合计 / 控制位 / 附着名）、aura 对称、pile 余量。
 * 退化纪律：实体无可见读数、角色无 entity/tags、pile 缺键时逐字节退回旧形态
 * （pile 与己方 aura 是**刻意的格式演进**，在 T6/T7/T8 用独立断言说明）。
 */
describe("digest 实体渲染升级（P0-1）", () => {
  /** 名称 gloss 来自 assets（语言随环境）——一律经 nm() 取值，逐字节钉扎才不受语言影响 */
  const nm = (defId: number) => DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)
  /** 控制位标记的**字面形态**（测试侧独立钉扎，不从实现导出常量——字节级约定） */
  const DISABLED_MARK = "[disabled]"

  const CHAR_ME = { id: 1, definitionId: 1407, health: 8, maxHealth: 10, energy: 2, maxEnergy: 3, aura: 4, defeated: false }
  const CHAR_ME_BENCH = { id: 3, definitionId: 1403, health: 6, maxHealth: 10, energy: 0, maxEnergy: 3, aura: 0, defeated: false }
  const CHAR_OPP = { id: 2, definitionId: 1602, health: 5, maxHealth: 12, energy: 0, maxEnergy: 2, aura: 1, defeated: false }
  const CHAR_OPP_BENCH = { id: 4, definitionId: 1603, health: 0, maxHealth: 12, energy: 0, maxEnergy: 2, aura: 0, defeated: true }

  /** 最小签名（列缺省 = 旧产物形态：无 entity/tags/variableName/shield，实体为纯 {definitionId}） */
  function sigOf(p0: Record<string, unknown> = {}, p1: Record<string, unknown> = {}): string {
    return JSON.stringify({
      roundNumber: 3,
      currentTurn: 1,
      player: [
        {
          activeCharacterId: 1,
          character: [CHAR_ME, CHAR_ME_BENCH],
          dice: [4, 4, 8],
          handCard: [],
          summon: [],
          support: [],
          combatStatus: [],
          pileCard: [],
          initiativeSkill: [],
          ...p0,
        },
        {
          activeCharacterId: 2,
          character: [CHAR_OPP, CHAR_OPP_BENCH],
          dice: [],
          handCard: [],
          summon: [],
          support: [],
          combatStatus: [],
          pileCard: [],
          initiativeSkill: [],
          ...p1,
        },
      ],
    })
  }

  /** 取 digest 的某一 " | " 段（our active / opp active / dice / hand / pile / alive） */
  function segOf(digest: string, prefix: string): string {
    const hit = digest.split(" | ").find((p) => p.startsWith(`${prefix} `))
    expect(hit, `digest 段 "${prefix}" 缺失：${digest}`).toBeDefined()
    return hit as string
  }

  /**
   * 取 `label[...]` 括号段（summon/support/status）。实体同类段在同一个 " | " parts 段里
   * 以**空格**分隔（`summon[..] support[..]`），故不能按 " | " 切；另需排除 "opp support["
   * 这类前缀误命中，并做方括号配平（实体名可能自带 []）。
   */
  function bracketOf(digest: string, label: string): string {
    const needle = `${label}[`
    let from = 0
    for (;;) {
      const at = digest.indexOf(needle, from)
      expect(at, `digest 段 "${label}[...]" 缺失：${digest}`).toBeGreaterThanOrEqual(0)
      const before = digest.slice(0, at)
      if (at === 0 || before.endsWith("| ") || (before.endsWith(" ") && !before.endsWith("opp "))) {
        let depth = 0
        for (let i = at + label.length; i < digest.length; i++) {
          if (digest[i] === "[") depth++
          else if (digest[i] === "]" && --depth === 0) return digest.slice(at, i + 1)
        }
        throw new Error(`digest 段 "${label}" 未闭合：${digest}`)
      }
      from = at + 1
    }
  }

  it("T0 控制位常量 = DISABLE_SKILL(1<<2)=4（防抄成 1<<3；上游改动此处先红）", () => {
    expect(CHARACTER_TAG_DISABLE_SKILL).toBe(4)
  })

  it("T1 实体无可见读数 → 逐字节退回旧形态（纯名字、逗号无空格、4 上限 + 溢出计数）", () => {
    const legacyEntities = [1407, 1403, 1602, 1603, 11041].map((definitionId) => ({ definitionId }))
    const d = compactStateDigest(sigOf({ support: legacyEntities }), 0)
    expect(bracketOf(d, "support")).toBe(
      `support[${nm(1407)},${nm(1403)},${nm(1602)},${nm(1603)}…5 total]`,
    )
    // 恰好 4 个（无溢出计数）
    expect(bracketOf(compactStateDigest(sigOf({ summon: legacyEntities.slice(0, 4) }), 0), "summon")).toBe(
      `summon[${nm(1407)},${nm(1403)},${nm(1602)},${nm(1603)}]`,
    )
  })

  it("T2 实体带 variableName/variableValue/shield/hasUsagePerRound 的渲染", () => {
    const d = compactStateDigest(sigOf({
      support: [
        // 支援：可见变量（蒂玛乌斯 material=2 一类）
        { definitionId: 322014, variableName: "material", variableValue: 2 },
        // 支援：usage 可见（立本 usage=3 一类）
        { definitionId: 321018, variableName: "usage", variableValue: 3 },
        // 护盾实体：variableName 即 "shield"（core builder .shield() 走 variableCanAppend("shield")）
        // → 护盾读数写作 s=2，同一读数不重复渲染成 (shield=2,s=2)
        { definitionId: 116032, variableName: "shield", variableValue: 2, shield: 2 },
        // 只有 shield 字段（无可见变量）→ s=2
        { definitionId: 116033, shield: 2 },
      ],
      // 召唤物：usage 可见 + 本回合还有可用次数 → 名字后 *
      summon: [{ definitionId: 11041, variableName: "usage", variableValue: 2, hasUsagePerRound: true }],
    }), 0)
    expect(bracketOf(d, "support")).toBe(
      `support[${nm(322014)}(material=2),${nm(321018)}(usage=3),${nm(116032)}(s=2),${nm(116033)}(s=2)]`,
    )
    expect(bracketOf(d, "summon")).toBe(`summon[${nm(11041)}*(usage=2)]`)
  })

  it("T2b undefined 安全：variableValue 缺失 → ?；shield=0 / hasUsagePerRound 非 true 不产噪声", () => {
    // 战斗状态自 2026-09-21 起带 #defId（见 T2c）——本断言只钉 variableValue 缺失的 `?` 读数
    expect(bracketOf(compactStateDigest(sigOf({ combatStatus: [{ definitionId: 116033, variableName: "usage" }] }), 0), "status"))
      .toBe(`status[${nm(116033)}#116033(usage=?)]`)
    // shield=0（已耗尽）、hasUsagePerRound=false → 各自退回纯名字 / 无 *
    expect(bracketOf(compactStateDigest(sigOf({
      summon: [
        { definitionId: 11041, shield: 0 },
        { definitionId: 11042, variableName: "usage", variableValue: 1, hasUsagePerRound: false },
      ],
    }), 0), "summon")).toBe(`summon[${nm(11041)},${nm(11042)}(usage=1)]`)
    // 升级形态下 4 上限与溢出计数同样保持
    expect(bracketOf(compactStateDigest(sigOf({
      support: [11041, 11042, 11043, 11044, 11045].map((definitionId) => ({ definitionId, variableName: "usage", variableValue: 1 })),
    }), 0), "support")).toBe(
      `support[${nm(11041)}(usage=1),${nm(11042)}(usage=1),${nm(11043)}(usage=1),${nm(11044)}(usage=1)…5 total]`,
    )
  })

  it("T2c 战斗状态带 #defId：同名两变体（111041 无 +1 / 111042 有天赋 +1）在证据通道可分辨", () => {
    // 真值：11042 技能默认生成 111041（只转冰），有天赋 211041 时才生成 111042（+1）。
    // 只印名字则两变体同形 ⇒ 证据能否定 +1 但判据被渲染抹掉（v2 实测 111041 12/16 局、111042 0/16 局）。
    expect(nm(111041)).toBe(nm(111042)) // 同名是前提（否则本钉子无意义）
    const both = compactStateDigest(sigOf({
      combatStatus: [
        { definitionId: 111041, variableName: "duration", variableValue: 2 },
        { definitionId: 111042, variableName: "duration", variableValue: 2 },
      ],
    }), 0)
    expect(bracketOf(both, "status")).toBe(
      `status[${nm(111041)}#111041(duration=2),${nm(111042)}#111042(duration=2)]`,
    )
    // 变体区间可分辨：只含 111041 的板面不得出现 111042 的读数
    const only = compactStateDigest(sigOf({
      combatStatus: [{ definitionId: 111041, variableName: "duration", variableValue: 2 }],
    }), 0)
    expect(bracketOf(only, "status")).toBe(`status[${nm(111041)}#111041(duration=2)]`)
    expect(bracketOf(only, "status")).not.toContain("#111042")
  })

  it("T2d 范围守门：召唤/支援/附着不带 #defId，对手战斗状态同口径带", () => {
    const d = compactStateDigest(sigOf({
      support: [{ definitionId: 321018, variableName: "usage", variableValue: 3 }],
      summon: [{ definitionId: 11041, variableName: "usage", variableValue: 2 }],
      character: [{ ...CHAR_ME, entity: [{ definitionId: 312010, shield: 2 }] }, CHAR_ME_BENCH],
    }), 0)
    expect(bracketOf(d, "support")).toBe(`support[${nm(321018)}(usage=3)]`)
    expect(bracketOf(d, "summon")).toBe(`summon[${nm(11041)}(usage=2)]`)
    expect(segOf(d, "our active")).toContain(`{${nm(312010)}}`)
    // 对手侧：`opp status` 与 `status` 同一渲染口径（同一 entityList 调用点参数）
    const opp = compactStateDigest(sigOf({}, {
      combatStatus: [{ definitionId: 111042, variableName: "duration", variableValue: 2 }],
    }), 0)
    expect(bracketOf(opp, "opp status")).toBe(`opp status[${nm(111042)}#111042(duration=2)]`)
  })

  it("T3 出战角色附着摘要：护盾合计 + 控制位 + 附着实体名列表（双方同口径）", () => {
    const d = compactStateDigest(sigOf({
      character: [
        {
          ...CHAR_ME,
          tags: CHARACTER_TAG_DISABLE_SKILL,
          entity: [{ definitionId: 332001 }, { definitionId: 312010, shield: 2 }, { definitionId: 311000, shield: 1 }],
        },
        CHAR_ME_BENCH,
      ],
    }), 0)
    expect(segOf(d, "our active")).toBe(
      `our active ${nm(1407)}(1407) HP8/10 E2/3 aura=electro +s3 [disabled] {${nm(332001)},${nm(312010)},${nm(311000)}} ${nm(1403)}(E0/3)`,
    )
    const dOpp = compactStateDigest(sigOf({}, {
      character: [{ ...CHAR_OPP, tags: CHARACTER_TAG_DISABLE_SKILL, entity: [{ definitionId: 312010, shield: 1 }] }, CHAR_OPP_BENCH],
    }), 0)
    expect(segOf(dOpp, "opp active")).toContain(`+s1 ${DISABLED_MARK} {${nm(312010)}}`)
  })

  it("T3b 只有护盾 / 只有控制位 / 都没有 的三种退化组合", () => {
    const withShield = compactStateDigest(sigOf({ character: [{ ...CHAR_ME, entity: [{ definitionId: 312010, shield: 2 }] }, CHAR_ME_BENCH] }), 0)
    expect(segOf(withShield, "our active")).toBe(
      `our active ${nm(1407)}(1407) HP8/10 E2/3 aura=electro +s2 {${nm(312010)}} ${nm(1403)}(E0/3)`,
    )
    const withTag = compactStateDigest(sigOf({ character: [{ ...CHAR_ME, tags: CHARACTER_TAG_DISABLE_SKILL }, CHAR_ME_BENCH] }), 0)
    expect(segOf(withTag, "our active")).toBe(
      `our active ${nm(1407)}(1407) HP8/10 E2/3 aura=electro ${DISABLED_MARK} ${nm(1403)}(E0/3)`,
    )
    // entity: [] / tags: 0（真实签名的"空"形态）→ 无任何后缀，逐字节退化
    const empty = compactStateDigest(sigOf({ character: [{ ...CHAR_ME, entity: [], tags: 0 }, CHAR_ME_BENCH] }), 0)
    expect(segOf(empty, "our active")).toBe(
      `our active ${nm(1407)}(1407) HP8/10 E2/3 aura=electro ${nm(1403)}(E0/3)`,
    )
  })

  it("T4 控制位只认 DISABLE_SKILL(4)：nightsouls(8)/shield(1)/barrier(2) 不误标", () => {
    const withTags = (tags: number) =>
      compactStateDigest(sigOf({ character: [{ ...CHAR_ME, tags }, CHAR_ME_BENCH] }), 0)
    expect(withTags(0)).not.toContain(DISABLED_MARK)
    expect(withTags(1)).not.toContain(DISABLED_MARK)  // SHIELD
    expect(withTags(2)).not.toContain(DISABLED_MARK)  // BARRIER
    expect(withTags(8)).not.toContain(DISABLED_MARK)  // NIGHTSOULS_BLESSING（1<<3，易抄错的位）
    expect(withTags(16)).not.toContain(DISABLED_MARK) // BOND_OF_LIFE
    expect(withTags(1 | 2 | 8 | 16)).not.toContain(DISABLED_MARK)
    expect(withTags(4)).toContain(DISABLED_MARK)
    expect(withTags(1 | 8 | 4)).toContain(DISABLED_MARK)
  })

  it("T5 后台角色行的护盾/控制标记：紧凑无空格（保持空格分隔列表的边界）", () => {
    const d = compactStateDigest(sigOf({
      character: [CHAR_ME, { ...CHAR_ME_BENCH, tags: CHARACTER_TAG_DISABLE_SKILL, entity: [{ definitionId: 312010, shield: 1 }, { definitionId: 332001 }] }],
    }), 0)
    // 后台行不印附着名列表（{...} 只出战位印），标记直接跟在该角色后
    expect(segOf(d, "our active")).toBe(
      `our active ${nm(1407)}(1407) HP8/10 E2/3 aura=electro ${nm(1403)}(E0/3)+s1${DISABLED_MARK}`,
    )
  })

  it("T6 aura 对称：己方出战位也印 aura（声明演进），无出战位沿用 aura=?", () => {
    const d = compactStateDigest(sigOf(), 0)
    expect(segOf(d, "our active")).toContain("aura=electro")
    expect(segOf(d, "opp active")).toContain("aura=cryo")
    // side1 视角镜像（我方 = player[1]）
    const d1 = compactStateDigest(sigOf(), 1)
    expect(segOf(d1, "our active")).toContain("aura=cryo")
    expect(segOf(d1, "opp active")).toContain("aura=electro")
    // activeCharacterId 指不到角色 → 旧版缺位写法 aura=?（不崩）
    const none = JSON.stringify({
      roundNumber: 1,
      currentTurn: 0,
      player: [
        { activeCharacterId: 99, character: [CHAR_ME], dice: [], handCard: [] },
        { activeCharacterId: 98, character: [CHAR_OPP], dice: [], handCard: [] },
      ],
    })
    expect(compactStateDigest(none, 0)).toContain("our active ? aura=?")
  })

  it("T7 pile 余量：双方 pileCard 长度（对手 hide=true 只脱敏内容、长度仍可见）", () => {
    expect(compactStateDigest(sigOf({ pileCard: Array(12).fill({}) }, { pileCard: Array(15).fill({}) }), 0))
      .toContain("| pile 12/15 |")
    expect(compactStateDigest(sigOf({ pileCard: [] }, { pileCard: [] }), 0)).toContain("| pile 0/0 |")
  })

  it("T8 旧产物形态：全文与旧版钉扎值仅差两处声明演进（pile / 己方 aura），其余逐字节一致", () => {
    // 旧产物：实体为纯 {definitionId}、角色无 entity/tags、无 pileCard 键
    const legacy = JSON.stringify({
      roundNumber: 3,
      currentTurn: 1,
      player: [
        {
          activeCharacterId: 1,
          character: [CHAR_ME, CHAR_ME_BENCH],
          dice: [4, 4, 8],
          handCard: [{ definitionId: 1 }, { definitionId: 2 }],
          summon: [{ definitionId: 11041 }],
          support: [{ definitionId: 322014 }],
          combatStatus: [],
          initiativeSkill: [],
        },
        {
          activeCharacterId: 2,
          character: [CHAR_OPP, CHAR_OPP_BENCH],
          dice: [],
          handCard: [],
          summon: [],
          support: [],
          combatStatus: [],
          initiativeSkill: [],
        },
      ],
    })
    const d = compactStateDigest(legacy, 0)
    // 旧版（P0-1 之前）的钉扎值
    const OLD = `round3 | our active ${nm(1407)}(1407) HP8/10 E2/3 ${nm(1403)}(E0/3) | opp active ${nm(1602)}(1602) HP5/12 E0/2 aura=cryo | dice[electro2+omni1/3] | hand 2[1,2] | opp hand 0 | alive 2v1 | summon[${nm(11041)}] support[${nm(322014)}]`
    // 声明演进只有两处：① 己方出战位 aura ② pile 段；剥掉这两处必须与旧版逐字节相等
    const stripped = d.replace("aura=electro ", "").replace("| pile ?/? ", "")
    expect(stripped).toBe(OLD)
    // 附着/实体制的新标记在旧产物形态下完全不得出现
    for (const marker of ["+s", DISABLED_MARK, "{", "}", "*", "var="]) expect(d).not.toContain(marker)
  })
})

/**
 * P1-4（2026-09-20）selectCard / switchHands 接进 LLM 可见面：
 * ① formatChosen 两个新分支（含旧 chosen 的逐字节退化）；
 * ② 可见面判据 isDigestVisibleEntry 真值表；
 * ③ extractFullDigest 放行两类行、旧读数（totalPoints/fallbacks）口径不变、
 *    代选行恒可省略（不挤掉受保护的 action 信号行）；
 * ④ 旧产物（无新键）兼容：行内不出现 `(of N candidates)` / `removed[...]`。
 */
describe("P1-4 决策行：selectCard / switchHands（可见面 + 读数）", () => {
  const nm = (defId: number) => DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)
  /** 真实形态牌面：311502（食物）/ 322014（支援）——名字随 assets 语言，一律经 nm() 取值 */
  const CARD_A = 311502
  const CARD_B = 322014

  /** 最小 trace 载体（summary 为旧键形状；P1-4 新键按需补） */
  function traceOf(
    entries: Array<Record<string, unknown>>,
    summaryExtra: Record<string, unknown> = {},
  ): PlanTraceFile {
    return {
      version: "PlanTraceV1",
      planId: "p",
      parentPlanId: null,
      seed: 1,
      deckCodes: null,
      side: 0,
      opponentPolicy: "baseline",
      entries,
      summary: {
        result: "win",
        rounds: 1,
        decisionCounts: { total: entries.length, ruleMatched: 0, fallback: entries.length },
        coverage: 0,
        perMethod: {},
        perRuleHits: {},
        perRuleThenMiss: {},
        perRuleThenMissAvailability: {},
        perRuleThenMissPreviewFiltered: {},
        ...summaryExtra,
      },
    } as unknown as PlanTraceFile
  }

  const actionEntry = (seq: number) => ({
    seq, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
    candidateCount: 2, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative",
    chosen: { actionCase: "declareEnd" }, notes: [],
  })
  const selectCardEntry = (seq: number, cardDefId = CARD_A, candidates = 3) => ({
    seq, round: 1, turn: 0, method: "selectCard", stateLogIndex: null, phaseId: null,
    candidateCount: candidates, matchedRule: null, fallbackUsed: true, fallbackPolicy: "first_candidate",
    chosen: { actionCase: "selectCard", cardDefId }, notes: [],
  })
  const switchHandsEntry = (
    seq: number,
    opts: { fallbackPolicy?: string; fallbackUsed?: boolean; chosen?: unknown } = {},
  ) => ({
    seq, round: 0, turn: 0, method: "switchHands", stateLogIndex: null, phaseId: null,
    candidateCount: 5,
    matchedRule: opts.fallbackUsed === false
      ? { scope: "opening", priority: 0, reason: "mulligan rules applied" }
      : null,
    fallbackUsed: opts.fallbackUsed ?? true,
    ...(opts.fallbackPolicy !== undefined ? { fallbackPolicy: opts.fallbackPolicy } : {}),
    chosen: "chosen" in opts ? opts.chosen : { actionCase: "switchHands", removedDefIds: [CARD_A, CARD_B] },
    notes: [],
  })

  it("formatChosen：selectCard 分支带候选数；不传候选数时省略（旧调用点逐字节兼容）", () => {
    const chosen = { actionCase: "selectCard", cardDefId: CARD_A }
    expect(formatChosen(chosen, 3)).toBe(`selectCard ${nm(CARD_A)} (of 3 candidates)`)
    expect(formatChosen(chosen)).toBe(`selectCard ${nm(CARD_A)}`)
    // 0 候选也是有效读数（引擎无牌可选）
    expect(formatChosen(chosen, 0)).toBe(`selectCard ${nm(CARD_A)} (of 0 candidates)`)
  })

  it("formatChosen：switchHands 分支（多张 / 空数组 / 键缺失三种形态）", () => {
    expect(formatChosen({ actionCase: "switchHands", removedDefIds: [CARD_A, CARD_B] } as never))
      .toBe(`switchHands removed[${nm(CARD_A)},${nm(CARD_B)}]`)
    // 单张
    expect(formatChosen({ actionCase: "switchHands", removedDefIds: [CARD_B] } as never))
      .toBe(`switchHands removed[${nm(CARD_B)}]`)
    // 空数组 = 规则参与但一张没换（有效读数，区别于"未知"）
    expect(formatChosen({ actionCase: "switchHands", removedDefIds: [] } as never)).toBe("switchHands removed[]")
    // 旧产物：无 removedDefIds ⇒ 裸词逐字节兼容
    expect(formatChosen({ actionCase: "switchHands" })).toBe("switchHands")
  })

  it("formatChosen：旧分支逐字节不变（useSkill / playCard / switchActive / null / 未知 case）", () => {
    expect(formatChosen(null)).toBe("(none)")
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewDamage: 3 })).toBe(`useSkill ${nm(11041)}(preview dmg3)`)
    expect(formatChosen({ actionCase: "playCard", cardDefId: CARD_A })).toBe(`playCard ${nm(CARD_A)}`)
    expect(formatChosen({ actionCase: "switchActive", targetDefId: 1602 })).toBe(`switchActive → ${nm(1602)}`)
    expect(formatChosen({ actionCase: "declareEnd" })).toBe("declareEnd")
  })

  it("isDigestVisibleEntry 真值表：action / switchHands 恒放行，selectCard 仅 first_candidate 放行", () => {
    const e = (over: Record<string, unknown>) => ({ method: "action", fallbackPolicy: undefined, ...over }) as never
    expect(isDigestVisibleEntry(e({ method: "action" }))).toBe(true)
    expect(isDigestVisibleEntry(e({ method: "switchHands", fallbackPolicy: "keep_all" }))).toBe(true)
    expect(isDigestVisibleEntry(e({ method: "switchHands" }))).toBe(true)
    expect(isDigestVisibleEntry(e({ method: "selectCard", fallbackPolicy: "first_candidate" }))).toBe(true)
    // 异常兜底的 selectCard 不是"引擎代选面"（真实失败信号，不进可见面/不进剔除）
    expect(isDigestVisibleEntry(e({ method: "selectCard", fallbackPolicy: "exception_default" }))).toBe(false)
    // chooseActive / rerollDice 不在本次口径内（organizer 证据包的 opening 段覆盖）
    expect(isDigestVisibleEntry(e({ method: "chooseActive", fallbackPolicy: "first_candidate" }))).toBe(false)
    expect(isDigestVisibleEntry(e({ method: "rerollDice", fallbackPolicy: "default_reroll" }))).toBe(false)
    // 判据与统计侧同一来源（selectCard+first_candidate 才算代选点）
    expect(isEngineDelegatedPick(e({ method: "selectCard", fallbackPolicy: "first_candidate" }))).toBe(true)
    expect(isEngineDelegatedPick(e({ method: "selectCard", fallbackPolicy: "exception_default" }))).toBe(false)
    expect(isEngineDelegatedPick(e({ method: "action", fallbackPolicy: "first_candidate" }))).toBe(false)
  })

  it("extractFullDigest：放行 switchHands / selectCard 行，旧读数口径不变，异常 selectCard 不放行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p14-digest-"))
    try {
      await mkdir(join(dir, "game-0001"))
      const entries = [
        actionEntry(0),
        selectCardEntry(1),
        selectCardEntry(2, CARD_B, 1),
        switchHandsEntry(3),
        switchHandsEntry(4, { fallbackUsed: false, fallbackPolicy: undefined }),
        // 异常兜底的 selectCard：不进可见面（真实失败信号，另见 notes）
        { ...selectCardEntry(5), fallbackPolicy: "exception_default", chosen: null, notes: ["exception: boom"] },
      ]
      await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify(traceOf(entries)))

      const digest = await extractFullDigest(dir, 0, { evidence: "engine-only" })
      // ① 旧读数只数 action（口径不变）
      expect(digest.totalPoints).toBe(1)
      expect(digest.fallbacks).toBe(1)
      expect(digest.declareEnds).toBe(1)
      // ② 新读数：两类放行行计数（两条 switchHands 都放行：规则命中档 + keep_all 档）
      expect(digest.selectCardPoints).toBe(2)
      expect(digest.switchHandsPoints).toBe(2)
      // ③ 行集合：action + 2 selectCard + 2 switchHands（异常 selectCard 被过滤）
      expect(digest.lines).toHaveLength(5)
      const [action, sc1, sc2, shFallback, shRule] = digest.lines
      expect(action).toContain("| <fallback> | chose declareEnd | <fallback:conservative>")
      expect(sc1).toContain(`| <engine-pick> | chose selectCard ${nm(CARD_A)} (of 3 candidates)`)
      expect(sc1).toContain(ENGINE_DELEGATED_NOTE)
      // 代选行不打 <fallback:first_candidate>（避免与规则缺口混淆）
      expect(sc1).not.toContain("<fallback:first_candidate>")
      expect(sc2).toContain("(of 1 candidates)")
      // switchHands 规则命中档：opening:0 归因键 + 换出牌面名（无 <fallback> 标记）
      expect(shRule).toContain(`| opening:0 | chose switchHands removed[${nm(CARD_A)},${nm(CARD_B)}]`)
      expect(shRule).not.toContain("<fallback")
      // switchHands keep_all 档：规则未参与，按引擎侧口径带 <fallback:?>
      expect(shFallback).toContain("| <fallback> | chose switchHands removed[")
      expect(shFallback).toContain("| <fallback:?>")
      // ④ 异常条目完全不出现
      expect(digest.lines.some((l) => l.includes("exception"))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("extractFullDigest：switchHands 无 mulligan 规则时带 <fallback:keep_all>（引擎侧口径）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p14-switchfallback-"))
    try {
      await mkdir(join(dir, "game-0001"))
      await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify(traceOf([
        switchHandsEntry(0, { fallbackPolicy: "keep_all", chosen: null }),
      ])))
      const digest = await extractFullDigest(dir, 0, { evidence: "engine-only" })
      expect(digest.lines).toHaveLength(1)
      expect(digest.lines[0]).toContain("| <fallback> | chose (none) | <fallback:keep_all>")
      expect(digest.totalPoints).toBe(0)
      expect(digest.fallbacks).toBe(0)
      expect(digest.switchHandsPoints).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("extractFullDigest：代选行恒可省略——超预算时不挤掉受保护的 action fallback 行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p14-budget-"))
    try {
      await mkdir(join(dir, "game-0001"))
      const entries = [
        actionEntry(0), // 受保护（fallback）
        selectCardEntry(1),
        selectCardEntry(2),
        selectCardEntry(3),
      ]
      await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify(traceOf(entries)))
      const digest = await extractFullDigest(dir, 0, { evidence: "engine-only", maxLines: 1 })
      expect(digest.lines).toHaveLength(1)
      expect(digest.lines[0]).toContain("chose declareEnd")
      expect(digest.omittedAligned).toBe(3)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("V3 compact：硬上限内优先异常、高威胁、R1 与极端切片局；非 V3 选点不变", async () => {
    const dir = await mkdtemp(join(tmpdir(), "v3-compact-digest-"))
    try {
      await mkdir(join(dir, "game-0001"))
      await mkdir(join(dir, "game-0002"))
      const ordinary = { ...actionEntry(0), fallbackUsed: false, turn: 3 }
      const anomaly = { ...actionEntry(1), fallbackUsed: false, turn: 3, thenMiss: ["target"], threat: { lethal: true, lethalP: 1 } }
      const r1Extreme = { ...actionEntry(0), fallbackUsed: false, turn: 1 }
      await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify(traceOf([ordinary, anomaly])))
      await writeFile(join(dir, "game-0002", "plan_trace.json"), JSON.stringify(traceOf([r1Extreme])))
      const compact = await extractFullDigest(dir, 0, {
        evidence: "engine-only", maxLines: 2, v3Compact: { extremeGameDirs: new Set(["game-0002"]) },
      })
      expect(compact.lines).toHaveLength(2)
      expect(compact.lines[0]).toContain("thenMiss:target")
      expect(compact.lines[1]).toContain("game-0002")
      expect(compact.omittedPoints).toBe(1)
      const legacy = await extractFullDigest(dir, 0, { evidence: "engine-only", maxLines: 2 })
      expect(legacy.lines).toHaveLength(2)
      expect(legacy.lines[0]).toContain("game-0001")
      expect(legacy.lines[1]).toContain("thenMiss:target")
      expect(legacy.omittedPoints).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("旧产物兼容：无 removedDefIds / 无新 summary 键时，行与读数不引入新 token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p14-legacy-"))
    try {
      await mkdir(join(dir, "game-0001"))
      // 旧产物形态：switchHands 的 chosen 只有 actionCase；summary 只有旧键
      await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify(traceOf([
        switchHandsEntry(0, { fallbackPolicy: "keep_all", chosen: { actionCase: "switchHands" } }),
      ])))
      const digest = await extractFullDigest(dir, 0)
      expect(digest.lines).toHaveLength(1)
      expect(digest.lines[0].endsWith("| chose switchHands")).toBe(true)
      expect(digest.lines[0]).not.toContain("removed[")
      expect(digest.lines[0]).not.toContain("(of ")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

/**
 * P1-5（2026-09-20）preview 非伤害信息渲染：`formatChosen` 的 useSkill / playCard 行在既有
 * `(preview dmgN)` / `(cost N)` / `[EFFECTLESS]` 之后追加 preview 段，三形态：
 * 双键 ` (pyro→aura:pyro)` / 只伤害类型 ` (pyro)` / 只附着 ` (aura:cryo_dendro)`；
 * 无新键（旧产物 / 无 preview）⇒ 逐字节退化；switchActive / selectCard / switchHands 不渲染。
 * 局面行（`compactStateDigest`）渲染不动。
 */
describe("P1-5 决策行：previewDamageType / previewAura 渲染", () => {
  const nm = (defId: number) => DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)

  it("useSkill：双键 → `(pyro→aura:pyro)`，附在 `(preview dmgN)` 之后", () => {
    expect(formatChosen({
      actionCase: "useSkill", skillDefId: 11041, previewDamage: 3, previewDamageType: "pyro", previewAura: "pyro",
    })).toBe(`useSkill ${nm(11041)}(preview dmg3) (pyro→aura:pyro)`)
  })

  it("playCard：附在 `(cost N)` / `[EFFECTLESS]` 之后（三段顺序钉住）", () => {
    expect(formatChosen({ actionCase: "playCard", cardDefId: 322014, costSum: 3, previewDamageType: "dendro" }))
      .toBe(`playCard ${nm(322014)} (cost 3) (dendro)`)
    expect(formatChosen({ actionCase: "playCard", cardDefId: 322014, costSum: 3, effectless: true, previewAura: "cryo_dendro" }))
      .toBe(`playCard ${nm(322014)} (cost 3) [EFFECTLESS] (aura:cryo_dendro)`)
  })

  it("单键形态：只有伤害类型 ` (pyro)`（含默认 physical）/ 只有附着 ` (aura:pyro)`", () => {
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewDamageType: "physical" }))
      .toBe(`useSkill ${nm(11041)} (physical)`)
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewAura: "cryo_dendro" }))
      .toBe(`useSkill ${nm(11041)} (aura:cryo_dendro)`)
  })

  it("退化：无新键逐字节不变；其它分支不渲染该段", () => {
    // 旧产物形态（本波之前的 chosen）
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewDamage: 3 }))
      .toBe(`useSkill ${nm(11041)}(preview dmg3)`)
    expect(formatChosen({ actionCase: "playCard", cardDefId: 322014 })).toBe(`playCard ${nm(322014)}`)
    // switchActive：后缀位留给既有 `→ name` 形态（切换预览不含伤害/附着信息）
    expect(formatChosen({ actionCase: "switchActive", targetDefId: 1602, previewAura: "pyro" }))
      .toBe(`switchActive → ${nm(1602)}`)
    expect(formatChosen({ actionCase: "selectCard", cardDefId: 311502, previewDamageType: "pyro" }))
      .toBe(`selectCard ${nm(311502)}`)
    expect(formatChosen({ actionCase: "switchHands" })).toBe("switchHands")
  })

  it("extractFullDigest：行内携带渲染段（formatChosen 单一来源），局面行渲染不动", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p15-preview-"))
    try {
      await mkdir(join(dir, "game-0001"))
      const entry = {
        seq: 0, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
        candidateCount: 2, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative",
        chosen: { actionCase: "useSkill", skillDefId: 11041, previewDamage: 3, previewDamageType: "pyro", previewAura: "pyro" },
        notes: [],
      }
      await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify({
        version: "PlanTraceV1", planId: "p", parentPlanId: null, seed: 1, deckCodes: null, side: 0,
        opponentPolicy: "baseline", entries: [entry],
        summary: {
          result: "win", rounds: 1,
          decisionCounts: { total: 1, ruleMatched: 0, fallback: 1 },
          coverage: 0, perMethod: {}, perRuleHits: {}, perRuleThenMiss: {},
          perRuleThenMissAvailability: {}, perRuleThenMissPreviewFiltered: {},
        },
      }))
      const digest = await extractFullDigest(dir, 0, { evidence: "engine-only" })
      expect(digest.lines).toHaveLength(1)
      expect(digest.lines[0]).toContain(`| <fallback> | chose useSkill ${nm(11041)}(preview dmg3) (pyro→aura:pyro) | <fallback:conservative>`)
      // 局面行前缀仍是既有列（本波不动 compactStateDigest）
      expect(digest.lines[0]).toContain("(no state)")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ── P2-7 infoFlow 归因段（mutation 流折叠归因的渲染面）──────────────────────

describe("P2-7 infoFlow 归因段（formatInfoFlow 单一渲染函数）", () => {
  const nm = (defId: number) => DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)

  it("五类文法：create/remove/move/var/more，折叠尾缀 ×N、opp 前缀、defId=0 ⇒ ?", () => {
    const seg = formatInfoFlow([
      { kind: "create", who: 0, defId: 322001, area: "summon" },
      { kind: "create", who: 0, defId: 322001, area: "summon", count: 2 },
      { kind: "remove", who: 0, defId: 321018, area: "support", reason: "disposed" },
      { kind: "remove", who: 1, defId: 311502, area: "hand", reason: "played" },
      { kind: "move", who: 1, defId: 0, area: "hand", reason: "steal", toArea: "hand", toWho: 0, count: 2 },
      { kind: "move", who: 0, defId: 311503, area: "pile", reason: "draw", toArea: "hand", toWho: 0 },
      { kind: "var", who: 1, defId: 17032, varName: "experience", from: 0, to: 2 },
      { kind: "var", defId: 321018, varName: "usage", to: 0 },
      { kind: "more", count: 7 },
    ], 0)
    expect(seg).toBe(
      "between: "
      + `+summon[${nm(322001)}]`
      + ` | +summon[${nm(322001)}]×2`
      + ` | -support[${nm(321018)}](disposed)`
      + ` | opp -hand[${nm(311502)}](played)`
      + " | opp steal hand→hand[?]×2"
      + ` | draw pile→hand[${nm(311503)}]`
      + ` | opp var ${nm(17032)}.experience 0→2`
      + ` | var ${nm(321018)}.usage ?→0`
      + " | …+7",
    )
  })

  it("side=1 视角：本侧事件无前缀、对手事件加 opp；area 缺失时不印该段", () => {
    const seg = formatInfoFlow([
      { kind: "remove", who: 1, defId: 321018, area: "support", reason: "disposed" },
      { kind: "remove", who: 0, defId: 321018, area: "support", reason: "disposed" },
      { kind: "create", who: 0, defId: 322001 },
    ], 1)
    expect(seg).toBe(`between: -support[${nm(321018)}](disposed) | opp -support[${nm(321018)}](disposed) | opp +[${nm(322001)}]`)
  })

  it("战斗状态区（area=status）create/remove 带 #defId：同名两变体 111041/111042 可分辨；其余区不带", () => {
    expect(nm(111041)).toBe(nm(111042))
    const seg = formatInfoFlow([
      // 对手打出 11042 技能：默认生成 111041（只转冰）；有天赋 211041 时才是 111042（+1）
      { kind: "create", who: 1, defId: 111041, area: "status" },
      { kind: "remove", who: 1, defId: 111042, area: "status", reason: "disposed" },
      // 同一次流里的非战斗状态实体：逐字节维持旧形态（范围守门）
      { kind: "create", who: 1, defId: 322001, area: "summon" },
      { kind: "create", who: 1, defId: 321018, area: "support" },
    ], 0)
    expect(seg).toBe(
      "between: "
      + `opp +status[${nm(111041)}#111041]`
      + ` | opp -status[${nm(111042)}#111042](disposed)`
      + ` | opp +summon[${nm(322001)}]`
      + ` | opp +support[${nm(321018)}]`,
    )
    // defId=0（脱敏）在 status 区仍是 `?`，不产 `#0`
    expect(formatInfoFlow([{ kind: "create", who: 1, defId: 0, area: "status" }], 0)).toBe("between: opp +status[?]")
    // var 项不带 area 字段 ⇒ 无 defId 后缀（口径记录：不猜实体是否战斗状态）
    expect(formatInfoFlow([{ kind: "var", defId: 111041, varName: "duration", from: 2, to: 1 }], 0))
      .toBe(`between: var ${nm(111041)}.duration 2→1`)
  })

  it("退化：undefined / 空数组 / 长度为 0 ⇒ 空串（调用行逐字节不变）", () => {
    expect(formatInfoFlow(undefined, 0)).toBe("")
    expect(formatInfoFlow([], 0)).toBe("")
  })

  it("extractFullDigest：带 infoFlow 的条目追加 ` | between: …`；无该键的条目行逐字节不变", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p27-infoflow-"))
    try {
      const entry = (extra: Record<string, unknown>) => ({
        seq: 0, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
        candidateCount: 1, matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative",
        chosen: { actionCase: "declareEnd" },
        notes: [], ...extra,
      })
      const traceOf = (entries: unknown[]) => ({
        version: "PlanTraceV1", planId: "p", parentPlanId: null, seed: 1, deckCodes: null, side: 0,
        opponentPolicy: "baseline", entries,
        summary: {
          result: "win", rounds: 1,
          decisionCounts: { total: 1, ruleMatched: 0, fallback: 1 },
          coverage: 0, perMethod: {}, perRuleHits: {}, perRuleThenMiss: {},
          perRuleThenMissAvailability: {}, perRuleThenMissPreviewFiltered: {},
        },
      })
      // game-0001 带 infoFlow（含溢出标记）；game-0002 无该键（旧产物）
      await mkdir(join(dir, "game-0001"))
      await mkdir(join(dir, "game-0002"))
      await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify(traceOf([
        entry({
          infoFlow: [
            { kind: "create", who: 0, defId: 311502, area: "hand", count: 2 },
            { kind: "remove", who: 0, defId: 321018, area: "support", reason: "disposed" },
            { kind: "more", count: 3 },
          ],
        }),
      ])))
      await writeFile(join(dir, "game-0002", "plan_trace.json"), JSON.stringify(traceOf([entry({})])))

      const digest = await extractFullDigest(dir, 0, { evidence: "engine-only" })
      expect(digest.lines).toHaveLength(2)
      // ① 旧产物行逐字节不变（P2-7 之前的确切形态）
      const legacyLine = "[game-0002 seq0 t0] (no state) | <fallback> | chose declareEnd | <fallback:conservative>"
      expect(digest.lines[1]).toBe(legacyLine)
      // ② 新键只追加一段，其余逐字节同形
      expect(digest.lines[0]).toBe(
        legacyLine.replace("game-0002", "game-0001")
        + ` | between: +hand[${nm(311502)}]×2 | -support[${nm(321018)}](disposed) | …+3`,
      )
      // ③ 统计口径不受 infoFlow 影响（纯增量键）
      expect(digest.totalPoints).toBe(2)
      expect(digest.fallbacks).toBe(2)
      expect(digest.thenMissPoints).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ── 逐局渲染视角：trace.side ?? 文件侧（alternateFirstPlayer 交替局）──────────
// reflect prompt 证据通道（extractDecisionEvidence / extractFullDigest）与
// modules.ts 的模块文本化器共用 compactStateDigest / formatInfoFlow；`side` 参数
// 只选**读哪份归档计划**的 trace/eval 文件，逐局渲染一律按该局 trace.side。

describe("逐局渲染视角（trace.side 优先；reflect prompt 证据通道）", () => {
  /**
   * 视角可辨的最小签名：player0 手牌 2 / 存活 2 / 骰 electro2+omni1，
   * player1 手牌 0 / 存活 1 / 无骰（断言只用两侧不对等的列，不依赖卡名）。
   */
  const SIDE_SIG = JSON.stringify({
    roundNumber: 3,
    currentTurn: 1,
    player: [
      {
        activeCharacterId: 1,
        character: [
          { id: 1, definitionId: 1407, health: 8, maxHealth: 10, energy: 2, maxEnergy: 3, aura: 0, defeated: false },
          { id: 3, definitionId: 1403, health: 6, maxHealth: 10, energy: 0, maxEnergy: 3, aura: 0, defeated: false },
        ],
        dice: [4, 4, 8],
        handCard: [{ definitionId: 311502 }, { definitionId: 311503 }],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
      },
      {
        activeCharacterId: 2,
        character: [
          { id: 2, definitionId: 1103, health: 7, maxHealth: 10, energy: 2, maxEnergy: 2, aura: 1, defeated: false },
          { id: 4, definitionId: 1104, health: 0, maxHealth: 10, energy: 0, maxEnergy: 3, aura: 0, defeated: true },
        ],
        dice: [],
        handCard: [],
        summon: [],
        support: [],
        combatStatus: [],
        pileCard: [],
      },
    ],
  })
  const FLOW_WHO0 = [{ kind: "create", who: 0, defId: 311502, area: "hand", count: 2 }]

  const dirs: string[] = []
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true })
  })

  /** 写一个最小 run 目录；`side === undefined` ⇒ 删掉 trace 的 `side` 键（旧产物形态） */
  async function writeRunDir(games: Array<{ game: string; side?: 0 | 1 }>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "evidence-extract-side-"))
    dirs.push(dir)
    for (const g of games) {
      await mkdir(join(dir, g.game), { recursive: true })
      const entries = [
        {
          seq: 0, round: 3, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
          stateSignature: SIDE_SIG, candidateCount: 3,
          matchedRule: { scope: "global", priority: 10, reason: "r" },
          fallbackUsed: false, chosen: { actionCase: "useSkill", skillDefId: 13061 },
          notes: [], infoFlow: FLOW_WHO0,
        },
        {
          seq: 1, round: 3, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
          stateSignature: SIDE_SIG, candidateCount: 1, matchedRule: null,
          fallbackUsed: true, fallbackPolicy: "conservative", chosen: { actionCase: "declareEnd" },
          notes: [],
        },
      ]
      const trace: Record<string, unknown> = {
        version: "PlanTraceV1", planId: "p", parentPlanId: null, seed: 1, deckCodes: null,
        side: g.side ?? 0, opponentPolicy: "baseline", entries,
        summary: {
          result: "win", rounds: 3,
          decisionCounts: { total: 2, ruleMatched: 1, fallback: 1 },
          coverage: 0.5, perMethod: {}, perRuleHits: {}, perRuleThenMiss: {},
          perRuleThenMissAvailability: {}, perRuleThenMissPreviewFiltered: {},
        },
      }
      if (g.side === undefined) delete trace.side
      await writeFile(join(dir, g.game, "plan_trace.json"), JSON.stringify(trace), "utf-8")
    }
    return dir
  }

  it("seat0 局逐字节不变：显式 side=0 与 trace.side 缺失（旧产物）两条路径全等", async () => {
    const explicit = await writeRunDir([{ game: "game-0001", side: 0 }])
    const legacy = await writeRunDir([{ game: "game-0001" }])
    const a = await extractFullDigest(explicit, 0, { evidence: "engine-only" })
    const b = await extractFullDigest(legacy, 0, { evidence: "engine-only" })
    expect(a.lines).toEqual(b.lines)
    expect(a.lines[0]).toContain("hand 2[311502,311503] | opp hand 0")
    expect(a.lines[0]).toContain("between: +hand[") // who=0 = 本侧事件（无 opp 前缀）
    const ea = await extractDecisionEvidence(explicit, 0, { evidence: "engine-only" })
    const eb = await extractDecisionEvidence(legacy, 0, { evidence: "engine-only" })
    expect(ea).toEqual(eb)
    expect(ea.fallbackLines[0]).toContain("hand 2[311502,311503] | opp hand 0")
    expect(ea.blunderLines).toEqual([]) // engine-only 恒空（不动）
  })

  it("seat1 局翻正：digest 列与 infoFlow 的 opp 前缀都按该局执舵侧", async () => {
    const seat1 = await writeRunDir([{ game: "game-0002", side: 1 }])
    const legacy = await writeRunDir([{ game: "game-0002" }])
    const fixed = await extractFullDigest(seat1, 0, { evidence: "engine-only" })
    const wrong = await extractFullDigest(legacy, 0, { evidence: "engine-only" })
    expect(fixed.lines[0]).toContain("hand 0 | opp hand 2")
    expect(fixed.lines[0]).toContain("alive 1v2")
    // who=0 对执舵侧 1 而言是对手事件 ⇒ 必须带 `opp ` 前缀
    expect(fixed.lines[0]).toContain("between: opp +hand[")
    expect(wrong.lines[0]).toContain("hand 2[311502,311503] | opp hand 0")
    expect(wrong.lines[0]).toContain("between: +hand[")
    expect(fixed.lines).not.toEqual(wrong.lines)
    // 统计口径不受视角修复影响（纯渲染面变更）
    expect(fixed.totalPoints).toBe(wrong.totalPoints)
    expect(fixed.fallbacks).toBe(wrong.fallbacks)
    const evidence = await extractDecisionEvidence(seat1, 0, { evidence: "engine-only" })
    expect(evidence.fallbackLines[0]).toContain("hand 0 | opp hand 2")
  })
})

// ── L1-3/L1-5 K1b：加权 tie-break 的分数分解渲染 ─────────────────────────────
//
// 判据：① 未声明 `scoreWeights`（无 `scoreBreakdown` 键）⇒ 行逐字节不变；
// ② 有分解 ⇒ 行尾 ` [score …]` 段（特征序 = 闭词表序）；③ 空项分解退化。
describe("L1-3/L1-5 K1b：formatChosen 的加权分数分解段", () => {
  const nm = (defId: number) => DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)

  it("未声明 ⇒ 行逐字节不变（旧产物回归）", () => {
    expect(formatChosen({ actionCase: "useSkill", skillDefId: 11041, previewDamage: 3 }))
      .toBe(`useSkill ${nm(11041)}(preview dmg3)`)
    expect(formatChosen({ actionCase: "playCard", cardDefId: 322014 })).toBe(`playCard ${nm(322014)}`)
  })

  it("有分解 ⇒ 行尾追加 ` [score S = f:v×w=c + …]`（特征序 = 词表序）", () => {
    const line = formatChosen({
      actionCase: "useSkill",
      skillDefId: 11041,
      previewDamage: 3,
      scoreBreakdown: {
        mode: "weighted",
        score: 12.5,
        terms: [
          { feature: "preview_damage", weight: 4, value: 3, contribution: 12 },
          { feature: "prefer_reaction", weight: 0.5, value: 1, contribution: 0.5 },
        ],
      },
    })
    expect(line).toBe(`useSkill ${nm(11041)}(preview dmg3) [score 12.5 = preview_damage:3×4=12 + prefer_reaction:1×0.5=0.5]`)
  })

  it("负权重 / 零贡献项照常渲染；空项分解 ⇒ ` [score S]`", () => {
    expect(formatChosen({
      actionCase: "playCard",
      cardDefId: 322014,
      costSum: 2,
      scoreBreakdown: {
        mode: "weighted",
        score: -2,
        terms: [{ feature: "cost", weight: -1, value: 2, contribution: -2 }],
      },
    })).toBe(`playCard ${nm(322014)} (cost 2) [score -2 = cost:2×-1=-2]`)
    expect(formatChosen({
      actionCase: "declareEnd",
      scoreBreakdown: { mode: "weighted", score: 0, terms: [] },
    })).toBe("declareEnd [score 0]")
  })
})
