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
 * rule-key 测试：旧格式逐字节一致（往返）、层前缀格式往返、add: 前缀、
 * 垃圾输入拒绝、collectRuleKeys 口径（global + phases + 意图局部规则 + opening）、
 * intentLocalRulesOf（H8：意图局部规则遍历的单一来源）的防御行为。
 */

import { describe, expect, it } from "vitest"
import {
  formatRuleKey,
  parseRuleKey,
  collectRuleKeys,
  collectReplayDeclaredRuleKeys,
  intentLocalRulesOf,
  intentScriptStepsOf,
  parsedIntentIdOf,
  parsedLayerOf,
} from "./rule-key.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"

describe("formatRuleKey：旧格式逐字节一致", () => {
  it("无层输出与历史字符串一致", () => {
    expect(formatRuleKey({ scope: "global", priority: 11 })).toBe("global:11")
    expect(formatRuleKey({ scope: "phase", phaseId: "burst", priority: 20 })).toBe("phase:burst:20")
    // opening 规则无 priority 字段，恒记 0（忽略入参 priority）
    expect(formatRuleKey({ scope: "opening", priority: 0 })).toBe("opening:0")
    expect(formatRuleKey({ scope: "opening", priority: 5 })).toBe("opening:0")
    // patch 半分插入产生的小数/负 priority
    expect(formatRuleKey({ scope: "global", priority: 8.75 })).toBe("global:8.75")
    expect(formatRuleKey({ scope: "global", priority: -1 })).toBe("global:-1")
    // phaseId 缺省占位（trace 旧行为 e.phaseId ?? "?"）
    expect(formatRuleKey({ scope: "phase", priority: 3 })).toBe("phase:?:3")
    expect(formatRuleKey({ scope: "phase", phaseId: null, priority: 3 })).toBe("phase:?:3")
  })

  it("层前缀格式", () => {
    expect(formatRuleKey({ scope: "global", priority: 5, layer: "general" })).toBe("general:global:5")
    expect(formatRuleKey({ scope: "phase", phaseId: "burst", priority: 20, layer: "general" })).toBe("general:phase:burst:20")
    expect(formatRuleKey({ scope: "opening", priority: 0, layer: "general" })).toBe("general:opening:0")
    expect(formatRuleKey({ scope: "global", priority: 5, layer: "single", layerLabel: "hongniu" })).toBe("single:hongniu:global:5")
    expect(formatRuleKey({ scope: "phase", phaseId: "burst", priority: 20, layer: "single", layerLabel: "hongniu" })).toBe("single:hongniu:phase:burst:20")
    expect(formatRuleKey({ scope: "opening", priority: 0, layer: "single", layerLabel: "hongniu" })).toBe("single:hongniu:opening:0")
  })

  it("add: 前缀整体前置", () => {
    expect(formatRuleKey({ scope: "global", priority: 3, added: true })).toBe("add:global:3")
    expect(formatRuleKey({ scope: "global", priority: 3, layer: "single", layerLabel: "hongniu", added: true })).toBe("add:single:hongniu:global:3")
    expect(formatRuleKey({ scope: "phase", phaseId: "burst", priority: 2, layer: "general", added: true })).toBe("add:general:phase:burst:2")
  })

  it("intent 层前缀（§4.4/§7.2）：`intent:<id>:global:<p>`", () => {
    expect(formatRuleKey({ scope: "global", priority: 5, layer: "intent", intentId: "setup_332006" })).toBe("intent:setup_332006:global:5")
    // patch 半分插入的小数 priority
    expect(formatRuleKey({ scope: "global", priority: 7.5, layer: "intent", intentId: "burst" })).toBe("intent:burst:global:7.5")
    // intentId 缺省占位（与 phase 的 "?" 同法）
    expect(formatRuleKey({ scope: "global", priority: 1, layer: "intent" })).toBe("intent:?:global:1")
    expect(formatRuleKey({ scope: "global", priority: 1, layer: "intent", intentId: null })).toBe("intent:?:global:1")
    // add: 整体前置
    expect(formatRuleKey({ scope: "global", priority: 2, layer: "intent", intentId: "setup", added: true })).toBe("add:intent:setup:global:2")
  })
})

describe("parseRuleKey", () => {
  it("旧格式往返", () => {
    expect(parseRuleKey("global:11")).toEqual({ scope: "global", priority: 11 })
    expect(parseRuleKey("phase:burst:20")).toEqual({ scope: "phase", phaseId: "burst", priority: 20 })
    expect(parseRuleKey("opening:0")).toEqual({ scope: "opening", priority: 0 })
    expect(parseRuleKey("global:-1.5")).toEqual({ scope: "global", priority: -1.5 })
  })

  it("层格式往返", () => {
    expect(parseRuleKey("general:global:5")).toEqual({ layer: { kind: "general" }, scope: "global", priority: 5 })
    expect(parseRuleKey("general:phase:burst:20")).toEqual({ layer: { kind: "general" }, scope: "phase", phaseId: "burst", priority: 20 })
    expect(parseRuleKey("single:hongniu:global:5")).toEqual({ layer: { kind: "single", label: "hongniu" }, scope: "global", priority: 5 })
    expect(parseRuleKey("single:hongniu:phase:burst:20")).toEqual({ layer: { kind: "single", label: "hongniu" }, scope: "phase", phaseId: "burst", priority: 20 })
    expect(parseRuleKey("single:hongniu:opening:0")).toEqual({ layer: { kind: "single", label: "hongniu" }, scope: "opening", priority: 0 })
  })

  it("intent 格式往返（§4.4）", () => {
    expect(parseRuleKey("intent:setup_332006:global:5")).toEqual({ layer: { kind: "intent", id: "setup_332006" }, scope: "global", priority: 5 })
    expect(parseRuleKey("intent:burst:global:-1.5")).toEqual({ layer: { kind: "intent", id: "burst" }, scope: "global", priority: -1.5 })
    expect(parseRuleKey("add:intent:setup:global:2")).toEqual({ layer: { kind: "intent", id: "setup" }, scope: "global", priority: 2, added: true })
    // 层前缀 + intent（嵌套形态）**不支持**：§4.4 的形态是 canonical 的
    // `intent:<id>:global:<p>`，不带 general:/single: 前缀（意图归属层由计划承载）；
    // 因此 portfolio 两层的同 id 意图在键面上会合并——已知边界，P3 若需要逐层键再扩。
    expect(parseRuleKey("single:hongniu:intent:setup:global:5")).toBe(null)
  })

  it("intent 垃圾形态被拒", () => {
    for (const bad of ["intent:", "intent:setup", "intent:setup:global", "intent:setup:global:x", "intent::global:5"]) {
      expect(parseRuleKey(bad)).toBe(null)
    }
  })

  it("add: 前缀", () => {
    expect(parseRuleKey("add:global:3")).toEqual({ scope: "global", priority: 3, added: true })
    expect(parseRuleKey("add:phase:burst:2")).toEqual({ scope: "phase", phaseId: "burst", priority: 2, added: true })
    expect(parseRuleKey("add:single:hongniu:global:3")).toEqual({ layer: { kind: "single", label: "hongniu" }, scope: "global", priority: 3, added: true })
    // 不带前缀时 added 字段缺省（保持旧解析形状）
    expect(parseRuleKey("global:3")).not.toHaveProperty("added")
  })

  it("label 允许空格/斜杠/中文等奇怪字符（仅 ':' 与空串非法）", () => {
    expect(parseRuleKey("single:红牛 mk2:global:5")).toEqual({ layer: { kind: "single", label: "红牛 mk2" }, scope: "global", priority: 5 })
    expect(parseRuleKey("single:a/b(c):phase:x_y-9:1")).toEqual({ layer: { kind: "single", label: "a/b(c)" }, scope: "phase", phaseId: "x_y-9", priority: 1 })
  })

  it("拒绝垃圾输入", () => {
    const garbage = [
      "",
      "global", "global:", "global:x", "global:1.2.3", "global:5x",
      "phase:burst", "phase::5", "phase:burst:x",
      "opening", "opening:x",
      "foo:global:5", "add:", "add:foo", "add:add:global:3",
      // 层前缀的垃圾形态
      "general:", "general:global:x", "generalx:global:5",
      "single:global:5", // label 缺失时 "global" 被当作 label，剩余 "5" 非法
      "single::global:5", // 空 label
      "single:x", "single:x:",
      "single:a:b:global:5", // label 含 ':' 的形态（合法 label 不可能产生这种键）
    ]
    for (const bad of garbage) {
      expect(parseRuleKey(bad)).toBe(null)
    }
  })

  it("format → parse 往返保持语义", () => {
    const cases = [
      { scope: "global", priority: 7 },
      { scope: "phase", phaseId: "burst", priority: 20 },
      { scope: "opening", priority: 0 },
      { scope: "global", priority: 5, layer: "general" as const },
      { scope: "phase", phaseId: "late", priority: 1, layer: "single" as const, layerLabel: "leihe" },
      { scope: "global", priority: 3, layer: "single" as const, layerLabel: "hongniu", added: true },
      { scope: "global", priority: 5, layer: "intent" as const, intentId: "setup_332006" },
      { scope: "global", priority: 2.5, layer: "intent" as const, intentId: "burst", added: true },
    ] as const
    for (const c of cases) {
      const parsed = parseRuleKey(formatRuleKey(c))
      expect(parsed).not.toBe(null)
      expect(parsed!.scope).toBe(c.scope)
      expect(parsed!.priority).toBe(c.scope === "opening" ? 0 : c.priority)
      expect(parsed!.phaseId).toBe("phaseId" in c ? c.phaseId : undefined)
      expect(parsed!.added).toBe("added" in c && c.added ? true : undefined)
      if ("layer" in c && c.layer === "single") {
        expect(parsed!.layer).toEqual({ kind: "single", label: c.layerLabel })
      } else if ("layer" in c && c.layer === "general") {
        expect(parsed!.layer).toEqual({ kind: "general" })
      } else if ("layer" in c && c.layer === "intent") {
        expect(parsed!.layer).toEqual({ kind: "intent", id: c.intentId })
      } else {
        expect(parsed!.layer).toBeUndefined()
      }
    }
  })
})

describe("collectRuleKeys", () => {
  const plan = {
    version: "GamePlanV1",
    planId: "aaaaaaaaaaaa",
    parentPlanId: null,
    createdAt: "2026-09-02T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: {
      chooseActive: [{ characterDefId: 1302, reason: "opening 不进 ruleRef 集合" }],
      mulligan: [],
      reroll: [],
    },
    phases: [
      {
        phaseId: "burst",
        when: [],
        rules: [{ priority: 20, then: { action_case: "useSkill", skill_type: "burst" }, reason: "爆发" }],
      },
    ],
    rules: [
      { priority: 1, then: { action_case: "useSkill", kills: true }, reason: "斩杀" },
      { priority: 10, then: { action_case: "declareEnd" }, reason: "收" },
    ],
    fallback: { policy: "conservative" },
  } satisfies GamePlanV1 as GamePlanV1

  it("含 global + phases + opening（opening 键固定 opening:0）", () => {
    expect([...collectRuleKeys(plan)].sort()).toEqual(["global:1", "global:10", "opening:0", "phase:burst:20"])
  })

  it("带层时整体加层前缀", () => {
    expect([...collectRuleKeys(plan, { kind: "general" })].sort()).toEqual([
      "general:global:1", "general:global:10", "general:opening:0", "general:phase:burst:20",
    ])
    expect([...collectRuleKeys(plan, { kind: "single", label: "hongniu" })].sort()).toEqual([
      "single:hongniu:global:1", "single:hongniu:global:10", "single:hongniu:opening:0", "single:hongniu:phase:burst:20",
    ])
  })

  it("空 opening 不产生 opening 键", () => {
    const empty = { ...plan, opening: { chooseActive: [], mulligan: [], reroll: [] } } satisfies GamePlanV1 as GamePlanV1
    expect([...collectRuleKeys(empty)].sort()).toEqual(["global:1", "global:10", "phase:burst:20"])
  })

  // ── H8（2026-09-20 静态工具审计修复）：意图局部规则入闭集 ──────────────
  const v2Plan = {
    ...plan,
    version: "GamePlanV2",
    intents: [
      {
        id: "setup_332006",
        entry_priority: 2,
        rules: [
          { priority: 5, then: { action_case: "elementalTuning" }, reason: "意图内写侧", sets: ["combo"] },
          { priority: 7.5, then: { action_case: "playCard", card_def_id: 332006 }, reason: "半分优先级" },
        ],
      },
      { id: "burst", entry_priority: 1, rules: [{ priority: 20, then: { action_case: "useSkill", skill_type: "burst" }, reason: "另一意图" }] },
    ],
  } as unknown as GamePlanV1

  it("V2：意图局部规则以 canonical `intent:<id>:global:<p>` 入闭集（无层前缀）", () => {
    expect([...collectRuleKeys(v2Plan)].sort()).toEqual([
      "global:1", "global:10", "intent:burst:global:20", "intent:setup_332006:global:5", "intent:setup_332006:global:7.5",
      "opening:0", "phase:burst:20",
    ])
  })

  it("V2 + portfolio 层：意图键仍不带层前缀（意图归属层由计划承载）", () => {
    const keys = collectRuleKeys(v2Plan, { kind: "single", label: "hongniu" })
    expect(keys.has("intent:setup_332006:global:5")).toBe(true)
    expect([...keys].some((k) => k.startsWith("single:") && k.includes("intent:"))).toBe(false)
    expect(keys.has("single:hongniu:global:1")).toBe(true)
  })

  it("意图键与 parseRuleKey 往返（消费侧按 intent 层定位）", () => {
    for (const key of [...collectRuleKeys(v2Plan)].filter((k) => k.startsWith("intent:"))) {
      expect(parseRuleKey(key)?.layer).toEqual({ kind: "intent", id: key.split(":")[1] })
    }
  })

  it("intentLocalRulesOf：V1 / intents=[] / 垃圾条目一律安全跳过", () => {
    expect(intentLocalRulesOf(plan)).toEqual([])
    expect(intentLocalRulesOf({ ...plan, intents: [] } as unknown as GamePlanV1)).toEqual([])
    const dirty = {
      ...plan,
      intents: [
        { id: "", entry_priority: 1, rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "空 id" }] },
        { entry_priority: 1, rules: [{ priority: 2, then: { action_case: "declareEnd" }, reason: "缺 id" }] },
        { id: "ok", entry_priority: 1, rules: [{ then: { action_case: "declareEnd" }, reason: "缺 priority" }, { priority: 3, then: { action_case: "declareEnd" }, reason: "合法" }] },
        null,
      ],
    } as unknown as GamePlanV1
    expect(intentLocalRulesOf(dirty)).toEqual([
      { intentId: "ok", rule: expect.objectContaining({ priority: 3 }), ref: "intent:ok:global:3" },
    ])
  })

  it("intentLocalRulesOf 的 ref 与 trace 键同域（rule 引用原对象）", () => {
    const rule: DecisionRuleV1 = { priority: 4, then: { action_case: "declareEnd" }, reason: "r" }
    const got = intentLocalRulesOf({ ...plan, intents: [{ id: "a", entry_priority: 1, rules: [rule] }] } as unknown as GamePlanV1)
    expect(got).toHaveLength(1)
    expect(got[0].rule).toBe(rule)
    expect(got[0].ref).toBe(formatRuleKey({ scope: "global", priority: 4, layer: "intent", intentId: "a" }))
  })
})

// ── 方案 B P1：意图脚本步键 `intent:<id>:script:<k>`（§5.1 / §5.4 / 附录 B-3）────
//
// 步序取 0-based 数组下标（与执行期 `slot.scriptStepIndex` 同域；口径理由见 rule-key.ts
// 文件头的 script 形态注记：§4.2 的游标算术与 exhausted 判据都按 0-based 写）。
describe("script 步键：format / parse / collect / 回放排除集", () => {
  const plan = {
    version: "GamePlanV1",
    planId: "bbbbbbbbbbbb",
    parentPlanId: null,
    createdAt: "2026-09-30T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "全局" }],
    intents: [
      {
        id: "a",
        entry_priority: 2,
        rules: [{ priority: 5, then: { action_case: "elementalTuning" }, reason: "局部" }],
        script: { steps: [{ then: { action_case: "declareEnd" }, reason: "第一步" }, { id: "s2", then: { action_case: "declareEnd" }, reason: "第二步" }] },
      },
      { id: "b", entry_priority: 1, rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "b 局部" }] },
    ],
    fallback: { policy: "conservative" },
  } as unknown as GamePlanV1

  it("formatRuleKey：intent 层 + script 形态 ⇒ intent:<id>:script:<k>", () => {
    expect(formatRuleKey({ scope: "script", priority: 0, layer: "intent", intentId: "burst_setup" })).toBe("intent:burst_setup:script:0")
    expect(formatRuleKey({ scope: "script", priority: 3, layer: "intent", intentId: "a" })).toBe("intent:a:script:3")
    // add: 前缀整体前置（ablate 合成形态）
    expect(formatRuleKey({ scope: "script", priority: 1, layer: "intent", intentId: "a", added: true })).toBe("add:intent:a:script:1")
    // intentId 缺省占位（与 phase 的 "?" 同法）；无 intent 层时照拼但不可解析（下方 parse 用例）
    expect(formatRuleKey({ scope: "script", priority: 2, layer: "intent" })).toBe("intent:?:script:2")
  })

  it("parseRuleKey：往返；**只有** intent 前缀下合法（fail closed）", () => {
    expect(parseRuleKey("intent:a:script:0")).toEqual({ layer: { kind: "intent", id: "a" }, scope: "script", priority: 0 })
    expect(parseRuleKey("intent:a:script:12")).toMatchObject({ scope: "script", priority: 12 })
    // 裸 / 层前缀 / single 形态一律 null（§5.1：只在 layer === "intent" 时合法）
    expect(parseRuleKey("script:0")).toBeNull()
    expect(parseRuleKey("general:script:0")).toBeNull()
    expect(parseRuleKey("single:x:script:0")).toBeNull()
    expect(parseRuleKey("add:intent:a:script:1")).toMatchObject({ scope: "script", priority: 1, added: true })
    // 非非负整数步序 / 缺尾号
    expect(parseRuleKey("intent:a:script:-1")).toBeNull()
    expect(parseRuleKey("intent:a:script:1.5")).toBeNull()
    expect(parseRuleKey("intent:a:script")).toBeNull()
    // 旧键面不受影响（回归：intent 局部规则键与旧格式都在）
    expect(parseRuleKey("intent:a:global:5")).toEqual({ layer: { kind: "intent", id: "a" }, scope: "global", priority: 5 })
    expect(parseRuleKey("global:1")).toEqual({ scope: "global", priority: 1 })
    expect(parseRuleKey("phase:burst:20")).toEqual({ scope: "phase", phaseId: "burst", priority: 20 })
    expect(parseRuleKey("opening:0")).toEqual({ scope: "opening", priority: 0 })
    // 往返：拼键 → 解析 → 再拼键逐字节一致
    for (const k of [0, 1, 7]) {
      const key = formatRuleKey({ scope: "script", priority: k, layer: "intent", intentId: "a" })
      const parsed = parseRuleKey(key)!
      expect(formatRuleKey({ scope: parsed.scope, priority: parsed.priority, layer: "intent", intentId: "a" })).toBe(key)
    }
  })

  it("collectRuleKeys：脚本步键一并纳入（trace / verdict 白名单侧必须看得见，§5.1）", () => {
    expect([...collectRuleKeys(plan)].sort()).toEqual([
      "global:1",
      "intent:a:global:5",
      "intent:a:script:0",
      "intent:a:script:1",
      "intent:b:global:1",
    ])
    // 带层前缀（portfolio 逐层调用）时脚本键**仍不带** general:/single: 前缀（canonical 形态）
    expect(collectRuleKeys(plan, { kind: "general" }).has("intent:a:script:0")).toBe(true)
    expect([...collectRuleKeys(plan, { kind: "general" })].some((k) => k.startsWith("general:intent:"))).toBe(false)
  })

  it("collectReplayDeclaredRuleKeys：脚本步键**排除**，其余键面与 collectRuleKeys 逐键相同（附录 B-3）", () => {
    const withScript = collectRuleKeys(plan)
    const replayKeys = collectReplayDeclaredRuleKeys(plan)
    expect([...replayKeys].sort()).toEqual(["global:1", "intent:a:global:5", "intent:b:global:1"])
    // 差集**恰好**是脚本步键（不多不少 ⇒ 切分点精确）
    expect([...withScript].filter((k) => !replayKeys.has(k)).sort()).toEqual(["intent:a:script:0", "intent:a:script:1"])
    // 无脚本计划：两个集合逐键相同（旧产物/旧树零 delta）
    const noScript = { ...plan, intents: [{ id: "a", entry_priority: 1, rules: [{ priority: 5, then: { action_case: "declareEnd" }, reason: "r" }] }] } as unknown as GamePlanV1
    expect([...collectReplayDeclaredRuleKeys(noScript)].sort()).toEqual([...collectRuleKeys(noScript)].sort())
    // 显式选项等价（collectRuleKeys 的 scriptSteps: false）
    expect([...collectRuleKeys(plan, undefined, { scriptSteps: false })].sort()).toEqual([...replayKeys].sort())
    // 解析面：排除集里的键全部可被 parseRuleKey 解析，且**没有** script scope 的键
    for (const k of replayKeys) expect(parseRuleKey(k)?.scope).not.toBe("script")
  })

  it("intentScriptStepsOf：防御（畸形 intents / script / steps 一律跳过，不产垃圾键）", () => {
    expect(intentScriptStepsOf(plan).map((s) => s.ref)).toEqual(["intent:a:script:0", "intent:a:script:1"])
    expect(intentScriptStepsOf(plan)[0].index).toBe(0)
    expect(intentScriptStepsOf(plan)[1].step).toEqual({ id: "s2", then: { action_case: "declareEnd" }, reason: "第二步" })
    const dirty = {
      ...plan,
      intents: [
        { id: "", entry_priority: 1, rules: [], script: { steps: [{ then: {}, reason: "空 id" }] } },
        { id: "b", entry_priority: 2, rules: [], script: { steps: "nope" } },
        { id: "c", entry_priority: 3, rules: [], script: [1, 2] },
        { id: "d", entry_priority: 4, rules: [], script: { steps: [null, 5, { then: {}, reason: "ok" }] } },
        null,
      ],
    } as unknown as GamePlanV1
    expect(intentScriptStepsOf(dirty).map((s) => s.ref)).toEqual(["intent:d:script:2"])
  })
})

// ── WP1：分层意图键（`general:intent:<id>:…` / `single:<label>:intent:<id>:…`）────────
//
// V3 显式 opt-in：**缺省（不传 evolutionV3）必须与旧实现逐字节相同**——旧无前缀形态
// 始终可读，新增的分层形态只有在显式开关下才拼/解析。
describe("WP1 分层意图键：format / parse / collect（evolutionV3 opt-in）", () => {
  const layeredPlan = {
    version: "GamePlanV2",
    planId: "layered00001",
    parentPlanId: null,
    createdAt: "2026-12-04T00:00:00.000Z",
    author: "manual",
    context: { deckCode: "D", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 40, then: { action_case: "declareEnd" }, reason: "floor" }],
    intents: [{
      id: "setup",
      entry_priority: 1,
      entry_when: [],
      rules: [{ priority: 3, then: { action_case: "declareEnd" }, reason: "intent local" }],
      script: { steps: [{ then: { action_case: "declareEnd" }, reason: "step 0" }] },
    }],
    fallback: { policy: "conservative" },
  } as unknown as GamePlanV1

  it("formatRuleKey：层 + intentId 叠加成两段前缀；不传 intentId 时逐字节等于旧格式", () => {
    // 旧形态（layer = "intent"，无层）：不受影响
    expect(formatRuleKey({ scope: "global", priority: 3, layer: "intent", intentId: "setup" })).toBe("intent:setup:global:3")
    expect(formatRuleKey({ scope: "script", priority: 0, layer: "intent", intentId: "setup" })).toBe("intent:setup:script:0")
    // 分层形态
    expect(formatRuleKey({ scope: "global", priority: 3, layer: "general", intentId: "setup" })).toBe("general:intent:setup:global:3")
    expect(formatRuleKey({ scope: "global", priority: 3, layer: "single", layerLabel: "hongniu", intentId: "setup" }))
      .toBe("single:hongniu:intent:setup:global:3")
    expect(formatRuleKey({ scope: "script", priority: 1, layer: "general", intentId: "setup" })).toBe("general:intent:setup:script:1")
    // 只有层、无 intentId ⇒ 仍是 floor 键（旧格式）
    expect(formatRuleKey({ scope: "global", priority: 3, layer: "general" })).toBe("general:global:3")
    // add: 前缀仍整体前置
    expect(formatRuleKey({ scope: "global", priority: 3, layer: "single", layerLabel: "a", intentId: "s", added: true }))
      .toBe("add:single:a:intent:s:global:3")
  })

  it("parseRuleKey：缺省开关下分层形态仍判 null（旧行为逐字节不变）", () => {
    expect(parseRuleKey("general:intent:setup:global:3")).toBeNull()
    expect(parseRuleKey("single:hongniu:intent:setup:global:3")).toBeNull()
    expect(parseRuleKey("general:intent:setup:script:0")).toBeNull()
  })

  it("parseRuleKey：evolutionV3 下解析出 layer + intentId，且 format→parse 往返稳定", () => {
    const general = parseRuleKey("general:intent:setup:global:3", { evolutionV3: true })
    expect(general).toEqual({ layer: { kind: "general" }, intentId: "setup", scope: "global", priority: 3 })
    expect(parsedIntentIdOf(general!)).toBe("setup")
    expect(parsedLayerOf(general!)).toEqual({ kind: "general" })

    const single = parseRuleKey("single:hongniu:intent:setup:script:0", { evolutionV3: true })
    expect(single).toEqual({ layer: { kind: "single", label: "hongniu" }, intentId: "setup", scope: "script", priority: 0 })
    expect(parsedLayerOf(single!)).toEqual({ kind: "single", label: "hongniu" })

    // 往返
    for (const key of ["general:intent:setup:global:3", "single:hongniu:intent:setup:global:3", "general:intent:setup:script:1"]) {
      const parsed = parseRuleKey(key, { evolutionV3: true })!
      expect(formatRuleKey({
        scope: parsed.scope,
        priority: parsed.priority,
        ...(parsed.layer?.kind === "single" ? { layer: "single" as const, layerLabel: parsed.layer.label } : { layer: "general" as const }),
        intentId: parsed.intentId,
      })).toBe(key)
    }
  })

  it("parseRuleKey：旧无前缀意图键两种开关下解析结果相同（向后兼容）", () => {
    const off = parseRuleKey("intent:setup:global:3")
    const on = parseRuleKey("intent:setup:global:3", { evolutionV3: true })
    expect(off).toEqual(on)
    expect(off).toEqual({ layer: { kind: "intent", id: "setup" }, scope: "global", priority: 3 })
    expect(parsedIntentIdOf(off!)).toBe("setup")
    // 旧形态无层归属（由计划承载）
    expect(parsedLayerOf(off!)).toBeUndefined()
  })

  it("parseRuleKey：分层形态的垃圾输入 fail closed", () => {
    const opts = { evolutionV3: true }
    expect(parseRuleKey("general:intent::global:3", opts)).toBeNull()
    expect(parseRuleKey("general:intent:setup", opts)).toBeNull()
    expect(parseRuleKey("single:intent:setup:global:3", opts)).toBeNull() // single 缺 label
    expect(parseRuleKey("general:intent:setup:opening:0", opts)?.scope).toBe("opening")
    // 无意图前缀的裸 script 仍非法
    expect(parseRuleKey("general:script:0", opts)).toBeNull()
  })

  it("collectRuleKeys：V3 + 层 ⇒ 意图键与脚本步键带归属层前缀；缺省逐字节等于旧键", () => {
    const generalLayer = { kind: "general" as const }
    const singleLayer = { kind: "single" as const, label: "hongniu" }
    // 缺省
    expect([...collectRuleKeys(layeredPlan, generalLayer)].sort()).toEqual([
      "general:global:40",
      "intent:setup:global:3",
      "intent:setup:script:0",
    ])
    // V3
    expect([...collectRuleKeys(layeredPlan, generalLayer, { evolutionV3: true })].sort()).toEqual([
      "general:global:40",
      "general:intent:setup:global:3",
      "general:intent:setup:script:0",
    ])
    expect([...collectRuleKeys(layeredPlan, singleLayer, { evolutionV3: true })].sort()).toEqual([
      "single:hongniu:global:40",
      "single:hongniu:intent:setup:global:3",
      "single:hongniu:intent:setup:script:0",
    ])
    // 不给层（单树）⇒ 恒 canonical 无前缀，即使开关打开
    expect([...collectRuleKeys(layeredPlan, undefined, { evolutionV3: true })].sort()).toEqual([
      "global:40",
      "intent:setup:global:3",
      "intent:setup:script:0",
    ])
  })

  it("collectRuleKeys / collectReplayDeclaredRuleKeys：V3 下仍只差脚本步键", () => {
    const layer = { kind: "general" as const }
    const all = collectRuleKeys(layeredPlan, layer, { evolutionV3: true })
    const replay = collectReplayDeclaredRuleKeys(layeredPlan, layer, { evolutionV3: true })
    expect([...replay].sort()).toEqual([...all].filter((k) => !k.endsWith(":script:0")).sort())
    // 与执行期 trace 键同域：分层键可被 parseRuleKey（同开关）解析回来
    for (const key of replay) expect(parseRuleKey(key, { evolutionV3: true })).not.toBeNull()
  })

  it("intentLocalRulesOf / intentScriptStepsOf：V3 + 层 ⇒ 分层 ref；缺省旧 ref", () => {
    expect(intentLocalRulesOf(layeredPlan).map((x) => x.ref)).toEqual(["intent:setup:global:3"])
    expect(intentLocalRulesOf(layeredPlan, { kind: "single", label: "a" }, { evolutionV3: true }).map((x) => x.ref))
      .toEqual(["single:a:intent:setup:global:3"])
    expect(intentScriptStepsOf(layeredPlan, { kind: "general" }, { evolutionV3: true }).map((x) => x.ref))
      .toEqual(["general:intent:setup:script:0"])
    // 只给开关不给层 ⇒ 无层前缀
    expect(intentLocalRulesOf(layeredPlan, undefined, { evolutionV3: true }).map((x) => x.ref))
      .toEqual(["intent:setup:global:3"])
  })
})

describe("Tier 0 reflex 归因键", () => {
  it("format / parse 支持单树与 general/single 层前缀", () => {
    expect(formatRuleKey({ scope: "reflex", priority: 5 })).toBe("reflex:5")
    expect(parseRuleKey("reflex:5")).toEqual({ scope: "reflex", priority: 5 })
    expect(formatRuleKey({ scope: "reflex", priority: 7.5, layer: "general" })).toBe("general:reflex:7.5")
    expect(parseRuleKey("general:reflex:7.5")).toEqual({ layer: { kind: "general" }, scope: "reflex", priority: 7.5 })
    const key = formatRuleKey({ scope: "reflex", priority: -1, layer: "single", layerLabel: "a", added: true })
    expect(key).toBe("add:single:a:reflex:-1")
    expect(parseRuleKey(key)).toEqual({ layer: { kind: "single", label: "a" }, scope: "reflex", priority: -1, added: true })
    expect(parseRuleKey("reflex:x")).toBeNull()
    expect(parseRuleKey("general:reflex:")).toBeNull()
  })

  it("collectRuleKeys 与回放声明键集包含 reflex，空数组与省略都不新增键", () => {
    const base = {
      version: "GamePlanV2",
      planId: "reflex000001",
      parentPlanId: null,
      createdAt: "2026-12-20T00:00:00.000Z",
      author: "test",
      context: { deckCode: "D", opponent: { kind: "unknown_deck" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 10, then: { action_case: "declareEnd" }, reason: "floor" }],
      intents: [],
      fallback: { policy: "conservative" },
    } as unknown as GamePlanV1
    const withReflex = {
      ...base,
      reflexRules: [{ priority: 1, then: { action_case: "useSkill", kills: true }, reason: "kill" }],
    } as unknown as GamePlanV1
    expect([...collectRuleKeys(withReflex, { kind: "general" })].sort()).toEqual(["general:global:10", "general:reflex:1"])
    expect([...collectReplayDeclaredRuleKeys(withReflex, { kind: "general" })].sort()).toEqual(["general:global:10", "general:reflex:1"])
    expect([...collectRuleKeys({ ...base, reflexRules: [] } as unknown as GamePlanV1)].sort()).toEqual([...collectRuleKeys(base)].sort())
  })
})
