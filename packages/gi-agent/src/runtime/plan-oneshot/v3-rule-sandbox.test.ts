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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-rule-sandbox 的内核回归：跑**真引擎**钉读数口径，不是形状快照。
 *
 * 钉住的九件事（对应源文件头的九条纪律）：
 * 1. 请求面闭集 / 点名拒越权键 / 轮数封闭 / 手牌骰面必需；
 * 2. 手牌只能来自己方牌表（凭空造牌 ⇒ 明确 code，不是静默通过）；
 * 3. **首发按草稿 opening 规则**（不是牌表第一个角色），开局事件真实跑过；
 * 4. **支付是真实支付**：`paidDice` 逐枚来自牌面实际骰，绝不凭空填万能；
 * 5. **真实引擎效果**：技能打掉对手血、充能增长、骰数按支付减少；
 * 6. **不假成功**：走不通的步给原因码并停止，后续步不判、不编造；
 * 7. **归因只取同一行动面的生产 trace**：`thenMiss` 取 `thenMiss` 数组（不是兜底），
 *    `checkpointFail` 取脚本事件；同一手牌 / 骰面下换优先级 ⇒ 命中规则与抢占改变；
 * 8. **宣言与树分歧不判失败**（工具就是用来试别的线），但 `diverged` 要标出；
 * 9. 确定性、组合草稿 `{general, single}` 装载、R1 边界审计与不可用位置的显式标注。
 */

import { describe, expect, it } from "vitest"
import {
  V3_RULE_SANDBOX_SCHEMA_VERSION,
  V3RuleSandboxError,
  parseV3RuleSandboxRequest,
  renderV3RuleSandboxResult,
  resolveV3SandboxDraft,
  runV3RuleSandbox,
  v3RuleSandboxHandIssues,
  v3RuleSandboxRequestIssues,
  v3SandboxDraftIssues,
  v3SandboxOpeningFidelityOf,
  type V3RuleSandboxResult,
} from "./v3-rule-sandbox.js"

// ── 固定事实（真实牌表：2201 / 1401 / 2301） ──────────────────────────────

const OWN_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const GAME_VERSION = "v6.6.0"
/** 1401 = 雷电将军（electro）；14011 普攻、14012 元素战技、14013 元素爆发 */
const ELECTRO = 1401
const OTHER = 2301

function plan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "GamePlanV2",
    author: "fixture",
    planId: "sandbox-fixture",
    parentPlanId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    context: { gameVersion: GAME_VERSION, deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } },
    opening: { chooseActive: [{ characterDefId: ELECTRO, reason: "fixture starter" }], mulligan: [], reroll: [] },
    predictions: { expectedRounds: 4, winRateEstimate: 0.5, confidence: 0.5, keyThreats: [] },
    phases: [],
    fallback: { policy: "conservative" },
    rules: [{ priority: 50, when: [], then: { action_case: "declareEnd" }, reason: "fixture floor" }],
    ...overrides,
  }
}

async function sandbox(
  request: Record<string, unknown>,
  draft: unknown = plan(),
): Promise<V3RuleSandboxResult> {
  return runV3RuleSandbox({ deckCode: OWN_DECK, gameVersion: GAME_VERSION, draft, request })
}

const multimap = (dice: readonly number[]): Map<number, number> =>
  dice.reduce((acc, face) => acc.set(face, (acc.get(face) ?? 0) + 1), new Map<number, number>())

/** 子多重集：`part` 的每一枚都能在 `whole` 里找到对应枚 */
function isSubMultiset(part: readonly number[], whole: readonly number[]): boolean {
  const pool = multimap(whole)
  for (const face of part) {
    const left = pool.get(face) ?? 0
    if (left <= 0) return false
    pool.set(face, left - 1)
  }
  return true
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0)

// ── 1. 请求面 ────────────────────────────────────────────────────────────

describe("请求面（闭集 / 点名拒越权键 / 轮数封闭 / 手牌骰面必需）", () => {
  it("读文件 / 读状态 / 抽搜索 / 估胜率的键被点名拒", () => {
    for (const key of ["path", "file", "state", "snapshot", "history", "search", "oracle", "winRate"]) {
      const issues = v3RuleSandboxRequestIssues({
        tool: "dry_run_opening",
        opening: [{ action_case: "declareEnd" }],
        ownHand: [],
        ownDice: [],
        [key]: 1,
      })
      expect(issues.join("\n"), key).toMatch(/禁止键/)
    }
  })

  it("未知键被拒；rounds 只能是 1 或 2；ownHand / ownDice 必填", () => {
    expect(v3RuleSandboxRequestIssues({
      tool: "dry_run_opening",
      opening: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [],
      extra: true,
    }).join("\n")).toMatch(/未知键/)

    for (const rounds of [0, 3, 1.5, "1"]) {
      expect(v3RuleSandboxRequestIssues({
        tool: "dry_run_opening",
        opening: [{ action_case: "declareEnd" }],
        ownHand: [],
        ownDice: [],
        rounds,
      }).join("\n"), String(rounds)).toMatch(/rounds 只能是 1 或 2/)
    }

    const missing = v3RuleSandboxRequestIssues({ tool: "dry_run_opening", opening: [{ action_case: "declareEnd" }] })
    expect(missing.join("\n")).toMatch(/ownHand 必填/)
    expect(missing.join("\n")).toMatch(/ownDice 必填/)
  })

  it("工具与数组必须配对（dry_run_opening ↔ opening、simulate_line ↔ line）", () => {
    expect(v3RuleSandboxRequestIssues({
      tool: "dry_run_opening",
      line: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [],
    }).join("\n")).toMatch(/需要 opening/)

    expect(v3RuleSandboxRequestIssues({
      tool: "simulate_line",
      opening: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [],
    }).join("\n")).toMatch(/需要 line/)
  })

  it("非法骰面（9）与非法动作键被拒；协议错抛 V3RuleSandboxError", () => {
    expect(v3RuleSandboxRequestIssues({
      tool: "simulate_line",
      line: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [9],
    }).join("\n")).toMatch(/不是合法骰面/)

    expect(() => parseV3RuleSandboxRequest({
      tool: "simulate_line",
      line: [{ action_case: "nope" }],
      ownHand: [],
      ownDice: [],
    })).toThrow(V3RuleSandboxError)
  })
})

// ── 2. 手牌只能来自牌表 ──────────────────────────────────────────────────

describe("手牌只能来自己方牌表", () => {
  it("凭空造牌 / 超过携带张数都在请求面就点出来", () => {
    const deck = { characters: [2201, ELECTRO, OTHER], cards: [321001, 321001, 332004] }
    expect(v3RuleSandboxHandIssues([999999], deck).join("\n")).toMatch(/不在己方牌表里/)
    expect(v3RuleSandboxHandIssues([321001, 321001, 321001], deck).join("\n")).toMatch(/超过牌表携带张数/)
    expect(v3RuleSandboxHandIssues([321001, 332004], deck)).toEqual([])
  })

  it("runtime 也拒：返回 hand_not_in_deck 而不是静默跑起来", async () => {
    const result = await sandbox({
      tool: "dry_run_opening",
      opening: [{ action_case: "declareEnd" }],
      ownHand: [999999],
      ownDice: [8],
    })
    expect(result.ok).toBe(false)
    expect(result.failure?.code).toBe("hand_not_in_deck")
    expect(result.steps).toEqual([])
  })
})

// ── 3. 开局：真引擎开机 + 按草稿 opening 选首发 ──────────────────────────

describe("R1 action-start：真引擎开机 + 草稿 opening 首发", () => {
  it("首发取草稿 opening 规则（不是牌表第一个角色），开局事件真实跑过", async () => {
    const result = await sandbox({
      tool: "dry_run_opening",
      opening: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [4, 4],
      rounds: 1,
    })
    // 牌表第一个角色是 2201；草稿 opening 写的是 1401
    expect(result.opening?.activeCharacterDefId).toBe(ELECTRO)
    expect(result.opening?.base).toBe("engine-boot")
    expect(result.opening?.events).toEqual(
      expect.arrayContaining(["initHands", "initActives", "onBattleBegin", "roll", "onActionPhase"]),
    )
    const openingStep = result.steps[0]!
    expect(openingStep.action).toBe(`chooseActive:${ELECTRO}`)
    expect(openingStep.ruleKey).toMatch(/opening:0$/)
    expect(openingStep.ok).toBe(true)
    expect(openingStep.paidDice).toEqual([])
  })

  it("simulate_line 同样按 opening 定首发，但不把开局记成一步", async () => {
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "switchActive", target: OTHER }],
      ownHand: [],
      ownDice: [8, 8],
      rounds: 1,
    })
    expect(result.opening?.activeCharacterDefId).toBe(ELECTRO)
    expect(result.steps[0]!.action).toBe(`switchActive:${OTHER}`)
    expect(result.steps[0]!.before.activeDefId).toBe(ELECTRO)
    expect(result.steps[0]!.after.activeDefId).toBe(OTHER)
  })
})

// ── 4. 真实支付 ──────────────────────────────────────────────────────────

describe("支付：回给引擎的就是牌面实际骰（不填万能）", () => {
  it("混色无万能骰面：paidDice 全来自声明骰面，骰数按支付减少", async () => {
    // 14011 = 普通攻击：1 同色 + 2 无色（约 3 枚）
    const ownDice = [4, 4, 4, 1, 1, 2, 2, 2]
    const result = await sandbox({
      tool: "dry_run_opening",
      opening: [{ action_case: "useSkill", skill_def_id: 14011 }],
      ownHand: [],
      ownDice,
      rounds: 1,
    })
    const step = result.steps[1]!
    expect(step.ok).toBe(true)
    expect(step.paidDice.length).toBeGreaterThan(0)
    // 每一枚支付都必须在声明骰面里找得到（没有凭空造万能骰）
    expect(isSubMultiset(step.paidDice, ownDice)).toBe(true)
    expect(step.paidDice).not.toContain(8)
    expect(step.before.dice).toEqual(ownDice)
    expect(step.after.dice.length).toBe(step.before.dice.length - step.paidDice.length)
    expect(step.usedDice).toBe(step.paidDice.length)
    expect(step.requiredCost.length).toBeGreaterThan(0)
  })

  it("事件卡支付同样来自牌面骰；手牌按请求落地", async () => {
    const hand = [332004, 321001]
    const ownDice = [4, 4, 3, 3]
    const result = await sandbox({
      tool: "dry_run_opening",
      opening: [{ action_case: "playCard", card_def_id: 332004 }, { action_case: "declareEnd" }],
      ownHand: hand,
      ownDice,
      rounds: 1,
    })
    expect(result.hand).toEqual(hand)
    const step = result.steps[1]!
    expect(step.ok).toBe(true)
    expect(isSubMultiset(step.paidDice, step.before.dice)).toBe(true)
    expect(step.after.dice.length).toBe(step.before.dice.length - step.paidDice.length)
  })

  it("付不出 ⇒ unaffordable（绝不回一个引擎会拒的方案）", async () => {
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "useSkill", skill_def_id: 14012 }],
      ownHand: [],
      ownDice: [],
      rounds: 1,
    })
    expect(result.ok).toBe(false)
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]!.ok).toBe(false)
    expect(result.steps[0]!.code).toBe("unaffordable")
    expect(result.steps[0]!.paidDice).toEqual([])
    expect(result.failure?.stepIndex).toBe(0)
  })
})

// ── 5. 真实引擎效果 ──────────────────────────────────────────────────────

describe("效果：真实血量 / 充能变化（不是估出来的）", () => {
  it("普攻打掉木桩血量，出战角色充能增长，且下一步 before 与上一步 after 连续", async () => {
    const result = await sandbox({
      tool: "dry_run_opening",
      opening: [{ action_case: "useSkill", skill_def_id: 14011 }, { action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [4, 4, 4, 1, 1],
      rounds: 1,
    })
    const hit = result.steps[1]!
    expect(hit.ok).toBe(true)
    expect(sum(hit.after.oppHp)).toBeLessThan(sum(hit.before.oppHp))
    expect(sum(hit.before.hp)).toBe(sum(hit.after.hp))
    expect(sum(hit.after.energy)).toBeGreaterThan(sum(hit.before.energy))
    const next = result.steps[2]!
    expect(next.before.oppHp).toEqual(hit.after.oppHp)
    expect(next.before.dice).toEqual(hit.after.dice)
  })

  it("换人（switchActive）真的改出战角色并支付 1 枚骰", async () => {
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "switchActive", target: OTHER }],
      ownHand: [],
      ownDice: [3, 3, 3],
      rounds: 1,
    })
    const step = result.steps[0]!
    expect(step.ok).toBe(true)
    expect(step.paidDice.length).toBe(1)
    expect(step.after.activeDefId).toBe(OTHER)
    expect(step.after.dice.length).toBe(step.before.dice.length - 1)
  })
})

// ── 6. 不假成功 / 不假失败 ───────────────────────────────────────────────

describe("断点：走不通就停，后续步不判也不编造", () => {
  it("未持有的牌 ⇒ unknown_card，且只报真正尝试过的那一步", async () => {
    const result = await sandbox({
      tool: "simulate_line",
      line: [
        { action_case: "playCard", card_def_id: 333002 },
        { action_case: "declareEnd" },
        { action_case: "declareEnd" },
      ],
      ownHand: [321001],
      ownDice: [8, 8, 8],
      rounds: 1,
    })
    expect(result.ok).toBe(false)
    expect(result.failure?.code).toBe("unknown_card")
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]!.code).toBe("unknown_card")
    expect(result.steps[0]!.executed).toBe(false)
    expect(result.requestedSteps).toBe(3)
  })

  it("不存在的技能 ⇒ unknown_skill", async () => {
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "useSkill", skill_def_id: 999999 }],
      ownHand: [],
      ownDice: [8, 8, 8],
      rounds: 1,
    })
    expect(result.steps[0]!.code).toBe("unknown_skill")
  })

  it("目标不满足 ⇒ target_illegal（可行候选存在但过滤光了）", async () => {
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "switchActive", target: 999999 }],
      ownHand: [],
      ownDice: [8, 8, 8],
      rounds: 1,
    })
    expect(result.steps[0]!.ok).toBe(false)
    expect(result.steps[0]!.code).toBe("target_illegal")
  })
})

// ── 7. 归因：同一行动面的生产 trace ─────────────────────────────────────

describe("归因：thenMiss / checkpointFail 只取生产 trace", () => {
  it("thenMiss 取 thenMiss 数组（when 全真、then 零命中）", async () => {
    const draft = plan({
      rules: [
        // when 恒真但 then 在引擎动作表里零命中 ⇒ 生产 trace 记 thenMiss
        { priority: 1, when: [], then: { action_case: "useSkill", skill_def_id: 999999 }, reason: "never matches" },
        { priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "floor" },
      ],
    })
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [8],
      rounds: 1,
    }, draft)
    const step = result.steps[0]!
    expect(step.ruleKey).toMatch(/global:2$/)
    expect(step.thenMiss).toBe(true)
    expect(step.checkpointFail).toBe(false)
    expect(result.thenMissKeys.some((key) => key.includes("global:1"))).toBe(true)
  })

  it("兜底（matchedRule=null）**不算** thenMiss（不许用 fallbackUsed 冒充）", async () => {
    const draft = plan({
      rules: [
        { priority: 1, when: [{ field: "plan.flag.neverSet", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "gate" },
      ],
    })
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [8],
      rounds: 1,
    }, draft)
    const step = result.steps[0]!
    expect(step.ruleKey).toBeNull()
    expect(step.thenMiss).toBe(false)
    expect(result.thenMissKeys).toEqual([])
  })

  it("checkpointFail 取脚本事件（checkpoint 恒假 ⇒ checkpoint_fail，且不记 thenMiss）", async () => {
    const draft = plan({
      intents: [{
        id: "setup",
        entry_priority: 100,
        entry_when: [],
        rules: [],
        script: {
          steps: [{
            checkpoint: [{ field: "self.active.energy", op: "==", value: 99 }],
            then: { action_case: "useSkill", skill_def_id: 14012 },
            reason: "checkpoint never true",
            on_checkpoint_fail: "fallback-to-rules",
          }],
          after_exhausted: "fallback-to-rules",
        },
      }],
    })
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [8],
      rounds: 1,
    }, draft)
    const step = result.steps[0]!
    expect(step.checkpointFail).toBe(true)
    expect(step.thenMiss).toBe(false)
    expect(step.scriptKey).toMatch(/^script:\d+$/)
    expect(result.checkpointFailKeys.length).toBeGreaterThan(0)
  })

  it("同一手牌同一骰面，只改优先级 ⇒ 命中规则与抢占改变（shadow 在同一面上比较）", async () => {
    const hand = [333002]
    const dice = [8, 8, 8, 8]
    const endFirst = plan({
      rules: [
        { priority: 1, when: [{ field: "hand.hasCard.333002", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "end when food" },
        { priority: 2, when: [], then: { action_case: "useSkill", skill_def_id: 14011 }, reason: "attack otherwise" },
      ],
    })
    const attackFirst = plan({
      rules: [
        { priority: 1, when: [{ field: "hand.hasCard.333002", op: "==", value: true }], then: { action_case: "useSkill", skill_def_id: 14011 }, reason: "attack when food" },
        { priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "end otherwise" },
      ],
    })
    const request = {
      tool: "simulate_line",
      line: [{ action_case: "declareEnd" }],
      ownHand: hand,
      ownDice: dice,
      rounds: 1,
    }
    const a = await sandbox(request, endFirst)
    const b = await sandbox(request, attackFirst)
    // 同一位置、同一行动面：优先级决定谁被命中
    expect(a.steps[0]!.ruleKey).toMatch(/global:1$/)
    expect(b.steps[0]!.ruleKey).toMatch(/global:1$/)
    expect(a.steps[0]!.expectedAction).toBe("declareEnd")
    expect(b.steps[0]!.expectedAction).toBe("useSkill:14011")
    // 声明线与树不同步时只标 diverged，不判失败
    expect(a.steps[0]!.ok).toBe(true)
    expect(a.steps[0]!.diverged).toBe(false)
    expect(b.steps[0]!.ok).toBe(true)
    expect(b.steps[0]!.diverged).toBe(true)
    expect(b.ok).toBe(true)
  })
})

// ── 8. 确定性 ────────────────────────────────────────────────────────────

describe("确定性", () => {
  it("同一输入跑两次逐字相同", async () => {
    const request = {
      tool: "dry_run_opening",
      opening: [{ action_case: "useSkill", skill_def_id: 14011 }, { action_case: "declareEnd" }],
      ownHand: [321001],
      ownDice: [4, 4, 4, 2, 2],
      rounds: 1,
    }
    const first = await sandbox(request)
    const second = await sandbox(request)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })
})

// ── 9. 回合边界审计 / 不可用位置 / 组合草稿 ─────────────────────────────

describe("R1 边界审计", () => {
  it("走到 R1 action 相位收束点 ⇒ 报未弃骰的骰面与每角色充能", async () => {
    const result = await sandbox({
      tool: "dry_run_opening",
      opening: [{ action_case: "useSkill", skill_def_id: 14011 }, { action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [4, 4, 4, 1, 1],
      rounds: 1,
    })
    expect(result.r1EndAt).toBe("r1-action-phase-end")
    expect(result.r1EndDice).toBeDefined()
    // R1 收束点未弃骰 ⇒ 骰面等于最后一次决策点的余额
    const last = result.steps.at(-1)!
    expect(result.r1EndDice).toEqual(last.after.dice)
    expect(result.r1EndEnergy).toHaveLength(3)
    for (const entry of result.r1EndEnergy!) {
      expect(Number.isInteger(entry.characterDefId)).toBe(true)
      expect(Number.isInteger(entry.energy)).toBe(true)
    }
  })

  it("首步就断 ⇒ 没有真实边界，两个键整个省略（不报数字）", async () => {
    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "useSkill", skill_def_id: 14012 }],
      ownHand: [],
      ownDice: [],
      rounds: 1,
    })
    expect(result.r1EndDice).toBeUndefined()
    expect(result.r1EndEnergy).toBeUndefined()
    expect(result.r1EndAt).toBeUndefined()
  })

  it("位置保真度分类：开局动过骰 / 手牌且声明值不同 ⇒ unavailable", () => {
    // 开局没动过 ⇒ 只替换"引擎掷的骰"，不算缺口
    expect(v3SandboxOpeningFidelityOf({
      rollEndDice: [1, 2],
      actionStartDice: [1, 2],
      declaredDice: [8, 8],
      rollEndHand: [1],
      actionStartHand: [1],
      declaredHand: [2],
    }).unavailable).toEqual([])

    // 开局把骰子改过（如 onActionPhase 加骰），而声明了不同的骰面 ⇒ 会抹掉那一步效果
    const touched = v3SandboxOpeningFidelityOf({
      rollEndDice: [1, 2],
      actionStartDice: [1, 2, 8],
      declaredDice: [8, 8],
      rollEndHand: [1],
      actionStartHand: [1, 9],
      declaredHand: [2],
    })
    expect(touched.openingTouchedDice).toBe(true)
    expect(touched.openingTouchedHand).toBe(true)
    expect(touched.unavailable).toEqual([
      "opening_dice_effect_not_preserved",
      "opening_hand_effect_not_preserved",
    ])
  })

  it("真引擎跑出来时开局未动骰/手牌 ⇒ 不报缺口（无假 unavailable）", async () => {
    const result = await sandbox({
      tool: "dry_run_opening",
      opening: [{ action_case: "declareEnd" }],
      ownHand: [321001],
      ownDice: [3, 3],
      rounds: 1,
    })
    expect(result.opening?.openingTouchedDice).toBe(false)
    expect(result.opening?.openingTouchedHand).toBe(false)
    expect(result.unavailable).toBeUndefined()
  })
})

describe("组合草稿 {general, single}", () => {
  it("两棵树都能装载，Single 层按 PlanPlayerIO 的组合加载", async () => {
    const general = plan({ planId: "g" })
    const single = plan({
      planId: "s",
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "single floor" }],
    })
    const resolved = resolveV3SandboxDraft({ general, single })
    expect(resolved?.plan).toBe(general)
    expect(resolved?.single?.label).toBe("single")

    const result = await sandbox({
      tool: "simulate_line",
      line: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [8],
      rounds: 1,
    }, { general, single })
    expect(result.planArm).toBe(true)
    expect(result.steps).toHaveLength(1)
  })

  it("带 label 的包装形态也接受；不完整组合被明确拒（不是静默降级）", () => {
    const general = plan({ planId: "g" })
    const single = plan({ planId: "s" })
    expect(resolveV3SandboxDraft({ general, single: { plan: single, label: "vs-dummy" } })?.single)
      .toEqual({ plan: single, label: "vs-dummy" })
    expect(v3SandboxDraftIssues({ general, single: "oops" }).join("\n")).toMatch(/single/)
    expect(v3SandboxDraftIssues({ general: 42 }).join("\n")).toMatch(/general/)
    expect(v3SandboxDraftIssues(null).join("\n")).toMatch(/GamePlanV1/)
  })
})

describe("渲染（离线阅读面）与 schema 常量", () => {
  it("渲染包含逐步读数与 R1 收束点，且含 schema 版本", async () => {
    const result = await sandbox({
      tool: "dry_run_opening",
      opening: [{ action_case: "declareEnd" }],
      ownHand: [],
      ownDice: [3, 3],
      rounds: 1,
    })
    const text = renderV3RuleSandboxResult(result)
    expect(text).toMatch(/沙盒（dry_run_opening）/)
    expect(text).toMatch(/R1 收束点/)
    expect(V3_RULE_SANDBOX_SCHEMA_VERSION).toBe("v3-rule-sandbox/1")
  })
})
