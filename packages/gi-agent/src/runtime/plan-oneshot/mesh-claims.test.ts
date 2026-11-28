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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * mesh-claims 测试（P3 交付物 ④，设计 §7.3）：四类 claim（意图/边/结构/采用）的
 * hit / miss / no-target / unparsable 四态机械求值，以及多组证据的聚合语义。
 *
 * 判据来源与注入段同源：静态读数 = `collectMeshStatics`+`summarizeMeshStatics`，
 * trace 读数 = `aggregateMeshTraces`（合成 fixture，零网络）。
 */

import { describe, expect, it } from "vitest"
import { aggregateMeshTraces, collectMeshStatics, summarizeMeshStatics, type MeshTraceEntry } from "./mesh-stats.js"
import {
  backfillResultClaims,
  evaluateMeshClaim,
  evaluateMeshClaims,
  formatMeshClaimNote,
  RESULT_CLAIM_MIN_PAIRS,
  resultReadingOfGate,
  resultReadingOfPaired,
  type MeshClaimContext,
  type MeshClaimResultReading,
} from "./mesh-claims.js"
import { ABLATE_MIN_GAMES } from "./cli/ablate-criteria.js"

/** 2 意图（A --边缘--> B）+ A 内 1 条局部规则；B 无入边之外的出边 */
function plan(): Parameters<typeof collectMeshStatics>[0] {
  return {
    rules: [],
    phases: [],
    intents: [
      {
        id: "A",
        kind: "setup",
        entry_when: [{ field: "self.active.energy", op: "<", value: 2 }],
        entry_priority: 100,
        rules: [{ priority: 10, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "ramp" }],
        next: [{ condition: [{ field: "self.active.energy", op: ">=", value: 2 }], to: "B", priority: 100 }],
        horizon: { max: 2 },
      },
      {
        id: "B",
        kind: "burst",
        entry_when: [{ field: "self.active.energy", op: ">=", value: 2 }],
        entry_priority: 90,
        rules: [{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "burst" }, reason: "payoff" }],
      },
    ],
  } as unknown as Parameters<typeof collectMeshStatics>[0]
}

/** trace：A entry → A（1 动作）→ A→B 点火 → B 判定 fail（B 无自身决策，D-a） */
function trace(): MeshTraceEntry[] {
  return [
    { matchedRuleKey: "intent:A:global:10", intent: { id: "A", transition: "entry", from: null, actions: 0, entryPriority: 100 } },
    { matchedRuleKey: "intent:A:global:10", intent: { id: "A", transition: null, from: null, actions: 1 } },
    { matchedRuleKey: "intent:B:global:5", intent: { id: "B", transition: "edge", from: "A", actions: 0 } },
    {
      matchedRuleKey: null,
      intent: { id: null, transition: "fail_condition", from: "B", actions: 0 },
      intentVerdict: { id: "B", verdict: "fail" },
    },
  ]
}

function ctx(label = "mirror"): MeshClaimContext {
  const model = collectMeshStatics(plan())
  const staticSummary = summarizeMeshStatics(model)
  return {
    label,
    static: staticSummary,
    trace: aggregateMeshTraces(model, [trace()]),
    authorAttemptedMesh: staticSummary.intents >= 1 && staticSummary.edges >= 1,
  }
}

const C = [ctx()]

describe("意图粒度 claim（§7.3 第 1 行）", () => {
  it("hit：entries >= 1 / activations >= 1 / decisions >= 1 / rules.hits >= 1 / verdicts.fail == 1", () => {
    for (const claim of [
      "intent:A entries >= 1",
      "intent:A activations >= 1",
      "intent:A decisions >= 1",
      "intent:A rules.hits >= 1",
      "intent:A edgeIn == 0",
      "intent:B edgeIn == 1",
      "intent:B verdicts.fail == 1",
      "intent:B verdicts.success == 0",
    ]) {
      expect(evaluateMeshClaim(claim, C).status, claim).toBe("hit")
    }
  })

  it("miss：可求值但数值不成立（仍是有效读数，不像 no-target 那样空转）", () => {
    const r = evaluateMeshClaim("intent:A entries >= 5", C)
    expect(r.status).toBe("miss")
    expect(r.granularity).toBe("intent")
    expect(r.detail).toContain("mirror:false")
  })

  it("no-target：意图不存在 / metric 为 n/a（无进入样本的 actions / 无局部规则的 rules）", () => {
    expect(evaluateMeshClaim("intent:ghost entries >= 1", C).status).toBe("no-target")
    // 空 trace：A 声明在树里但从未进入 ⇒ actions = null（n/a，不报 0）
    const noTrace: MeshClaimContext = {
      label: "mirror",
      static: ctx().static,
      trace: aggregateMeshTraces(collectMeshStatics(plan()), []),
      authorAttemptedMesh: true,
    }
    expect(evaluateMeshClaim("intent:A actions.median <= 2", [noTrace]).status).toBe("no-target")
    expect(evaluateMeshClaim("intent:A actions.median <= 2", [noTrace]).detail).toContain("mirror:n/a")
    expect(evaluateMeshClaim("intent:A entries >= 1", [noTrace]).status).toBe("miss")
    // 无局部规则的意图：rules.* 不可求值
    const noRules = collectMeshStatics({
      rules: [],
      phases: [],
      intents: [{ id: "A", entry_priority: 1, entry_when: [{ field: "round", op: "<=", value: 1 }], rules: [] }],
    } as unknown as Parameters<typeof collectMeshStatics>[0])
    const noRulesCtx: MeshClaimContext = { label: "mirror", static: summarizeMeshStatics(noRules), trace: aggregateMeshTraces(noRules, [trace()]), authorAttemptedMesh: true }
    expect(evaluateMeshClaim("intent:A rules.hits >= 1", [noRulesCtx]).status).toBe("no-target")
  })

  it("A 的 per-entry 动作数可求值（actions.max >= 1 hit）", () => {
    expect(evaluateMeshClaim("intent:A actions.max >= 1", C).status).toBe("hit")
    expect(evaluateMeshClaim("intent:A actions.median <= 0", C).status).toBe("miss")
  })
})

describe("边粒度 claim（§7.3 第 2 行）", () => {
  it("hit：fires >= 1 / fireRate > 0 / sourceDecisions >= 1 / declared == true / shadowed == false", () => {
    for (const claim of [
      "edge:A->B fires >= 1",
      "edge:A->B fireRate > 0",
      "edge:A->B sourceDecisions >= 1",
      "edge:A->B declared == true",
      "edge:A->B shadowed == false",
      "edge:A->B@100 fireRate > 0",
    ]) {
      expect(evaluateMeshClaim(claim, C).status, claim).toBe("hit")
    }
  })

  it("miss：fires >= 2（唯一一次点火）/ 优先级限定不符", () => {
    expect(evaluateMeshClaim("edge:A->B fires >= 2", C).status).toBe("miss")
    expect(evaluateMeshClaim("edge:A->B@90 fireRate > 0", C).status).toBe("no-target")
    expect(evaluateMeshClaim("edge:A->B@90 fireRate > 0", C).detail).toContain("priority 100")
  })

  it("no-target：未声明的边对 / 源意图从未活跃（fireRate n/a）", () => {
    expect(evaluateMeshClaim("edge:B->A fires >= 1", C).status).toBe("no-target")
    expect(evaluateMeshClaim("edge:B->A fireRate > 0", C).status).toBe("no-target")
  })
})

describe("结构与采用粒度 claim（§7.3 第 3、4 行）", () => {
  it("hit：unreachableEdges == 0 / orphanIntents == 0 / intents >= 1 / authorAttemptedMesh == true", () => {
    for (const claim of [
      "unreachableEdges == 0",
      "orphanIntents == 0",
      "unreachableIntents == 0",
      "entryShadowedIntents == 0",
      "intents >= 1",
      "edges >= 1",
      "zeroIntent == false",
      "authorAttemptedMesh == true",
    ]) {
      const r = evaluateMeshClaim(claim, C)
      expect(r.status, claim).toBe("hit")
    }
    expect(evaluateMeshClaim("authorAttemptedMesh == true", C).granularity).toBe("adoption")
    expect(evaluateMeshClaim("zeroIntent == false", C).granularity).toBe("structure")
  })

  it("miss：零意图树上的 intents >= 1 / authorAttemptedMesh == true / zeroIntent == false", () => {
    const empty = collectMeshStatics({ rules: [], phases: [], intents: [] } as unknown as Parameters<typeof collectMeshStatics>[0])
    const zero: MeshClaimContext = { label: "zero", static: summarizeMeshStatics(empty), trace: aggregateMeshTraces(empty, []), authorAttemptedMesh: false }
    expect(evaluateMeshClaim("intents >= 1", [zero]).status).toBe("miss")
    expect(evaluateMeshClaim("authorAttemptedMesh == true", [zero]).status).toBe("miss")
    expect(evaluateMeshClaim("zeroIntent == false", [zero]).status).toBe("miss")
    expect(evaluateMeshClaim("zeroIntent == true", [zero]).status).toBe("hit")
  })

  it("类型不匹配 → no-target（拿布尔指标比数字 / 拿数字指标比布尔）", () => {
    expect(evaluateMeshClaim("zeroIntent >= 1", C).status).toBe("no-target")
    expect(evaluateMeshClaim("intents == true", C).status).toBe("no-target")
  })
})

describe("metric 同义词放宽（摘要口径 → canonical，2026-09-21 第十次 patch 协议批）", () => {
  it("hits / perRuleHits / ruleHits = rules.hits（strict 形态，真求值）", () => {
    for (const claim of ["intent:A hits >= 1", "intent:A perRuleHits >= 1", "intent:A ruleHits >= 1", "intent:A rules.hits >= 1"]) {
      const r = evaluateMeshClaim(claim, C)
      expect([claim, r.matched, r.status], claim).toEqual([claim, "strict", "hit"])
      // 报告保留模型写下的词（可复核），求值走 canonical
      expect(r.metric, claim).toBe(claim.split(" ")[1])
    }
    // 数值不成立仍是 miss（不是 no-target：确实求值了）
    expect(evaluateMeshClaim("intent:A perRuleHits >= 99", C).status).toBe("miss")
  })

  it("thenMiss / constraint-miss / availability / previewFiltered 同义映射", () => {
    for (const claim of [
      "intent:A thenMiss == 0",
      "intent:A ruleThenMiss == 0",
      "intent:A constraint == 0",
      "intent:A constraintMiss == 0",
      "intent:A constraint-miss == 0",
      "intent:A availability <= 9",
      "intent:A previewFiltered <= 9",
      "intent:A availabilityMiss <= 9",
      "intent:A previewFilteredMiss <= 9",
    ]) {
      expect([claim, evaluateMeshClaim(claim, C).matched], claim).toEqual([claim, "strict"])
    }
    // n/a 语义与 canonical 一致（无局部规则的意图 ⇒ no-target，不报 0）
    const noRules = collectMeshStatics({
      rules: [],
      phases: [],
      intents: [{ id: "A", entry_priority: 1, entry_when: [{ field: "round", op: "<=", value: 1 }], rules: [] }],
    } as unknown as Parameters<typeof collectMeshStatics>[0])
    const noRulesCtx: MeshClaimContext = { label: "mirror", static: summarizeMeshStatics(noRules), trace: aggregateMeshTraces(noRules, [trace()]), authorAttemptedMesh: true }
    expect(evaluateMeshClaim("intent:A perRuleHits >= 1", [noRulesCtx]).status).toBe("no-target")
  })

  it("拒绝边界：比较词没有数值界 ⇒ 仍 unparsable（不伪造可核验性）", () => {
    for (const claim of [
      "intent:A perRuleHits increase",
      "intent:A hits more",
      "intent:A thenMiss stays",
      "intent:A perRuleHits turns positive",
      "global:6 perRuleHits >= 1",
      "rule global:5 hits >= 1",
    ]) {
      expect([claim, evaluateMeshClaim(claim, C).matched], claim).toEqual([claim, "none"])
      expect(evaluateMeshClaim(claim, C).status, claim).toBe("unparsable")
    }
  })
})

describe("unparsable 桶：非 mesh 语法的 claim（preview 数值类）单独成桶", () => {
  it("damage_min / kills / 纯自然语言 → unparsable（不混进 no-target）", () => {
    for (const claim of ["damage_min >= 4", "kills == true", "the plan should be better", "intent:A entries ~ 1"]) {
      const r = evaluateMeshClaim(claim, C)
      expect(r.status, claim).toBe("unparsable")
      expect(r.matched, claim).toBe("none")
      expect(r.granularity, claim).toBe("unknown")
    }
    // 语法认得出、值认不出：仍按该粒度计（不混进 unknown 粒度）
    const badValue = evaluateMeshClaim("intent:A entries >= many", C)
    expect(badValue.status).toBe("unparsable")
    expect(badValue.matched).toBe("none")
    expect(badValue.granularity).toBe("intent")
  })
})

describe("抽取形态（matched=\"extracted\"）：自由文本里内嵌的可核对片段", () => {
  it("LLM 常见自由句：抽出片段求值 + 回填 extracted 原文 + extraMatches", () => {
    const r = evaluateMeshClaim("after loosening global:40, the rule still matches every lethal point it matched before (replay hit surface unchanged) and intent:A actions >= 1 in the ablation run", C)
    expect(r.status).toBe("hit")
    expect(r.matched).toBe("extracted")
    expect(r.granularity).toBe("intent")
    expect(r.target).toBe("intent:A")
    expect(r.extracted).toBe("intent:A actions >= 1")
    expect(r.detail).toContain("mirror:true")
  })

  it("句内多片段：只求值第一个（按出现位置），extraMatches 记剩余数", () => {
    const r = evaluateMeshClaim("intent:A entries >= 1 and intent:B edgeIn == 1 and unreachableEdges == 0", C)
    expect(r.matched).toBe("extracted")
    expect(r.target).toBe("intent:A")
    expect(r.extraMatches).toBe(2)
    expect(r.status).toBe("hit")
  })

  it("边/结构片段同样可抽；数值不成立 → miss（仍是有效读数）", () => {
    const edge = evaluateMeshClaim("the only edge that fires is edge:A->B fires >= 1, so the mesh is alive", C)
    expect(edge).toMatchObject({ matched: "extracted", status: "hit", target: "edge:A->B" })
    const structure = evaluateMeshClaim("this tree should have unreachableEdges == 2 after the merge", C)
    expect(structure).toMatchObject({ matched: "extracted", status: "miss", granularity: "structure" })
  })

  it("值 token 收紧：句子余文不被吞进期望值（`>= 2 in the ablation run` → 2）", () => {
    const r = evaluateMeshClaim("intent:A entries >= 2 in the ablation run", C)
    expect(r.matched).toBe("extracted")
    expect(r.status).toBe("miss")
    expect(r.detail).toContain("mirror:false")
  })

  it("严格形态优先于抽取（整串合规时 matched=strict）", () => {
    const strict = evaluateMeshClaim("intent:A entries >= 1", C)
    expect(strict.matched).toBe("strict")
    expect(strict.extracted).toBeUndefined()
  })
})

describe("多组证据的聚合语义", () => {
  it("任一组成立 = hit；都不成立但可求值 = miss；全不可求值 = no-target", () => {
    const zero = collectMeshStatics({ rules: [], phases: [], intents: [] } as unknown as Parameters<typeof collectMeshStatics>[0])
    const zeroCtx: MeshClaimContext = { label: "zero", static: summarizeMeshStatics(zero), trace: aggregateMeshTraces(zero, []), authorAttemptedMesh: false }
    expect(evaluateMeshClaim("intent:A entries >= 1", [zeroCtx, ctx("mirror")]).status).toBe("hit")
    expect(evaluateMeshClaim("intent:ghost entries >= 1", [zeroCtx, ctx("mirror")]).status).toBe("no-target")
    expect(evaluateMeshClaim("intent:A entries >= 5", [zeroCtx, ctx("mirror")]).status).toBe("miss")
  })
})

describe("批量求值 + 回注行", () => {
  it("evaluateMeshClaims 跳过空 claim、保持顺序", () => {
    const out = evaluateMeshClaims(["intent:A entries >= 1", null, undefined, "  ", "damage_min >= 4"], C)
    expect(out.map((r) => r.status)).toEqual(["hit", "unparsable"])
  })

  it("formatMeshClaimNote：四桶计数 + 逐条明细（英文，进 patch 回注）", () => {
    const note = formatMeshClaimNote(evaluateMeshClaims(["intent:A entries >= 1", "intent:ghost entries >= 1", "damage_min >= 4"], C))
    expect(note.split("\n")[0]).toBe('mesh claims (trace/static readouts of the evidence run; target = the intent layer of the evidence tree; grammar: "intent:<id> entries >= 1" / "edge:<from>-><to> fires >= 1" / "unreachableEdges == 0"): 1 hit / 0 miss / 1 no-target / 1 unparsable (0 of the evaluated claims were extracted from free text)')
    expect(note).toContain("- [hit] intent:A entries >= 1 — mirror:true")
    expect(note).toContain("- [no-target] intent:ghost entries >= 1")
    expect(formatMeshClaimNote([])).toBe("mesh claims: none submitted for this patch command")
    expect(note).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it("回注闭环：unparsable ⇒ claim issue 行给出「期望格式 + 实际收到 + 该怎么办」", () => {
    const prose = "global:6 perRuleHits should turn positive while coverage stays >= 87%"
    const note = formatMeshClaimNote(evaluateMeshClaims(["intent:A entries >= 1", prose], C))
    // 期望格式（语法原样）+ 实际收到（claim 原文，可复核）
    expect(note).toContain("Expected ONE claim string in this grammar")
    expect(note).toContain(`Received: ${JSON.stringify(prose)}`)
    expect(note).toContain("claim issue (1)")
    // 出路指向既有通道：rule 级预测进 reason、claim 留空
    expect(note).toContain("move that sentence to `reason` and drop `falsifiableClaim` from the op")
    expect(note).toContain("a prose claim verifies nothing and is not a protocol error")
    // 全合语法 ⇒ 不出现 issue 段（不制造噪声）
    expect(formatMeshClaimNote(evaluateMeshClaims(["intent:A entries >= 1"], C))).not.toContain("claim issue")
    expect(note).not.toMatch(/[\u4e00-\u9fff]/)
  })
})

// ── L1-4 解决方案 2（2026-10-09）：「claim 支持结果指标」────────────────────────
//
// 缺口：metric 词表只有过程指标（trace/静态读数），claim 锚不到胜率。本批加**结果指标族**
// `plan.winRate` / `plan.avgRounds`（读数 = 配对判据的 ΔWR（pp）/ Δ回合），求值走**两层**：
// 合并时只登记（`deferred`，不落 hit/miss 假账）→ 由配对闸裁决读数（`resultReadingOfGate`）
// 或离线报告（`resultReadingOfPaired`）经 `backfillResultClaims` 回填 hit/miss。
// 硬约束：无结果指标 claim 的旧路径（含回注文本与逐条求值）逐字节不变。

/** 一条配对读数（缺省 = 40 对、ΔWR +5pp、无 Δ回合读数） */
function reading(over: Partial<MeshClaimResultReading> = {}): MeshClaimResultReading {
  return { source: "plan:gate", verdict: "adopt", pairs: 40, winRatePp: 5, avgRounds: null, ...over }
}

describe("结果指标 claim：语法（与既有三族同形）", () => {
  it("严格形态：plan.winRate / plan.avgRounds（负值合法，粒度 = result，无 target 命名空间）", () => {
    for (const claim of ["plan.winRate >= 3", "plan.winRate >= 0", "plan.avgRounds <= -0.5", "plan.winRate <= 10.5"]) {
      const r = evaluateMeshClaim(claim, C)
      expect([claim, r.matched, r.granularity], claim).toEqual([claim, "strict", "result"])
      expect(r.metric, claim).toBe(claim.split(" ")[0])
      expect(r.target, claim).toBe(claim.split(" ")[0])
    }
  })

  it("合并路径（无读数）⇒ deferred：不落 hit/miss 假账，且与 no-target 可分辨", () => {
    const r = evaluateMeshClaim("plan.winRate >= 3", C)
    expect(r.status).toBe("deferred")
    expect(r.detail).toContain("deferred")
    expect(r.detail).toContain(`N>=${RESULT_CLAIM_MIN_PAIRS}`)
    // 同一上下文里过程指标照旧求值（两层互不干扰）
    expect(evaluateMeshClaim("intent:A entries >= 1", C).status).toBe("hit")
  })

  it("抽取形态：自由句里内嵌的结果指标片段（extracted 回填原文）", () => {
    const r = evaluateMeshClaim("the same-seed ladder should show plan.winRate >= 3 over 20 paired games", C)
    expect(r.matched).toBe("extracted")
    expect(r.extracted).toBe("plan.winRate >= 3")
    expect(r.granularity).toBe("result")
    expect(r.status).toBe("deferred")
  })

  it("拒绝边界：无命名空间的裸指标 / 未知 plan.* 指标 / 无界比较词仍 unparsable", () => {
    for (const claim of ["winRate >= 3", "avgRounds <= -0.5", "plan.ev >= 1", "plan.winRate more", "plan.winRate turns positive"]) {
      const r = evaluateMeshClaim(claim, C)
      expect([claim, r.matched, r.status], claim).toEqual([claim, "none", "unparsable"])
      expect(r.granularity, claim).toBe("unknown")
    }
    // 形状对、值不对：按 result 粒度计（不混进 unknown 粒度），仍 unparsable
    const bad = evaluateMeshClaim("plan.winRate >= many", C)
    expect([bad.matched, bad.status, bad.granularity]).toEqual(["none", "unparsable", "result"])
  })
})

describe("结果指标 claim：配对读数回填（第二层求值）", () => {
  it("数值比较：按 claim 自己的阈值判 hit / miss（读数是配对点估计）", () => {
    const hit = evaluateMeshClaim("plan.winRate >= 3", C, { result: reading() })
    expect(hit.status).toBe("hit")
    expect(hit.detail).toContain("+5 vs >= 3")
    expect(evaluateMeshClaim("plan.winRate >= 8", C, { result: reading() }).status).toBe("miss")
    expect(evaluateMeshClaim("plan.winRate <= 5", C, { result: reading() }).status).toBe("hit")
    // 负向读数同样可判（闸的 verdict 只作注记，不覆盖数值比较）
    const negative = reading({ winRatePp: -2.5, verdict: "reject" })
    expect(evaluateMeshClaim("plan.winRate >= 0", C, { result: negative }).status).toBe("miss")
    expect(evaluateMeshClaim("plan.winRate >= 0", C, { result: negative }).detail).toContain("verdict=reject")
  })

  it("样本不足（N≥20）/ pairs 缺失 / 读数缺失 / 该 metric 无读数 ⇒ 仍 deferred", () => {
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: reading({ pairs: 19 }) }).status).toBe("deferred")
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: reading({ pairs: 20 }) }).status).toBe("hit")
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: reading({ pairs: null }) }).status).toBe("deferred")
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: null }).status).toBe("deferred")
    expect(evaluateMeshClaim("plan.winRate >= 3", C).status).toBe("deferred")
    // 读数缺该 metric 的字段（如旧闸产物无 `rounds` 键）⇒ 缺失不是 0（绝不把缺席读成"回合没变"）
    const rounds = evaluateMeshClaim("plan.avgRounds <= -0.5", C, { result: reading() })
    expect(rounds.status).toBe("deferred")
    expect(rounds.detail).toContain("no plan.avgRounds value")
  })

  it("回填：只重写结果指标条目，过程指标条目逐字段不变（含无读数时 = 合并时读数）", () => {
    const evals = evaluateMeshClaims(["intent:A entries >= 1", "plan.winRate >= 3", "damage_min >= 4", "edge:A->B fires >= 1"], C)
    const back = backfillResultClaims(evals, reading())
    expect(back[0]).toEqual(evals[0])
    expect(back[2]).toEqual(evals[2])
    expect(back[3]).toEqual(evals[3])
    expect(back[1].status).toBe("hit")
    expect(back[1].claim).toBe("plan.winRate >= 3")
    // 无读数 ⇒ 结果指标条目保持 deferred，且与合并时逐字节一致
    expect(backfillResultClaims(evals, null)[1]).toEqual(evals[1])
    // 抽取形态在回填后保留 extracted / extraMatches
    const extracted = evaluateMeshClaim("then plan.avgRounds <= -0.5 and plan.winRate >= 2", C)
    const backExtracted = backfillResultClaims([extracted], reading({ avgRounds: -0.7 }))[0]
    expect(backExtracted.matched).toBe("extracted")
    expect(backExtracted.extracted).toBe("plan.avgRounds <= -0.5")
    expect(backExtracted.status).toBe("hit")
  })

  it("落档字节同形：过程指标条目的键集不含任何新键（新增只出现在结果指标条目上）", () => {
    // 兼容硬约束的机械钉子：旧 claim 的 MeshClaimEval 键集/顺序不变（新字段只挂在结果族）
    expect(Object.keys(evaluateMeshClaim("intent:A entries >= 1", C)))
      .toEqual(["claim", "granularity", "target", "metric", "status", "matched", "detail"])
    expect(Object.keys(evaluateMeshClaim("unreachableEdges == 0", C)))
      .toEqual(["claim", "granularity", "target", "metric", "status", "matched", "detail"])
    // 结果族同样**不新增字段**（deferred 走既有 status 键；回填也不加键）
    expect(Object.keys(evaluateMeshClaim("plan.winRate >= 3", C)))
      .toEqual(["claim", "granularity", "target", "metric", "status", "matched", "detail"])
    expect(Object.keys(evaluateMeshClaim("plan.winRate >= 3", C, { result: reading() })))
      .toEqual(["claim", "granularity", "target", "metric", "status", "matched", "detail"])
  })

  it("回注文本：无 deferred 时首行逐字节不变；有 deferred 时加桶 + 说明「不是结论」", () => {
    const none = formatMeshClaimNote(evaluateMeshClaims(["intent:A entries >= 1", "damage_min >= 4"], C))
    expect(none.split("\n")[0]).toBe('mesh claims (trace/static readouts of the evidence run; target = the intent layer of the evidence tree; grammar: "intent:<id> entries >= 1" / "edge:<from>-><to> fires >= 1" / "unreachableEdges == 0"): 1 hit / 0 miss / 0 no-target / 1 unparsable (0 of the evaluated claims were extracted from free text)')
    expect(none).not.toContain("deferred")

    const withDeferred = formatMeshClaimNote(evaluateMeshClaims(["intent:A entries >= 1", "plan.winRate >= 3"], C))
    expect(withDeferred.split("\n")[0]).toContain("/ 1 deferred")
    expect(withDeferred).toContain("- [deferred] plan.winRate >= 3")
    expect(withDeferred).toContain("claim deferred (1)")
    expect(withDeferred).toContain("neither a pass nor a failure")
    expect(withDeferred).toContain("offline backfill")
    expect(withDeferred).not.toMatch(/[\u4e00-\u9fff]/)
  })
})

describe("结果指标 claim：闸裁决 → 读数 → 回填（映射单点）", () => {
  it("resultReadingOfGate：pairs 取逐组最小 / ΔWR 取均值 / Δ回合缺字段恒 null（旧读数不回归）/ verdict 随行", () => {
    const gate = {
      verdict: "supported",
      groups: [
        { label: "a", verdict: "supported", pairs: 40, meanDiffPp: 6, ciLowerPp: 1, ciUpperPp: 11 },
        { label: "b", verdict: "supported", pairs: 20, meanDiffPp: 2, ciLowerPp: 0.2, ciUpperPp: 4 },
      ],
    }
    expect(resultReadingOfGate(gate)).toEqual({
      source: "strength-gate",
      verdict: "supported",
      pairs: 20,
      winRatePp: 4,
      avgRounds: null,
      // 区间 = 保守包络（下界取最小 0.2、上界取最大 11）：只作诊断随行，不覆盖数值比较
      ciLowerPp: 0.2,
      ciUpperPp: 11,
      note: "groups: a=supported,b=supported",
    })
    // 区间进 detail（读侧可据此自行收紧口径）；判定仍是点估计 vs claim 自己的阈值
    const withCi = evaluateMeshClaim("plan.winRate >= 3", C, {
      result: resultReadingOfGate({ verdict: "inconclusive", groups: [{ label: "mirror", verdict: "inconclusive", pairs: 20, meanDiffPp: 10, ciLowerPp: 0, ciUpperPp: 25 }] }),
    })
    expect(withCi.status).toBe("hit")
    expect(withCi.detail).toContain("CI=[0.0,25.0]pp")
    // 闸没跑过（--strength-gate off）⇒ null（调用方保持 deferred，不构造假读数）
    expect(resultReadingOfGate(null)).toBeNull()
    // 执行器失败的组（pairs null）⇒ 整条读数样本不足（保守取最小）
    const errored = resultReadingOfGate({ verdict: "inconclusive", groups: [{ label: "a", verdict: "inconclusive", pairs: null, meanDiffPp: null }] })
    expect(errored?.pairs).toBeNull()
    expect(errored?.winRatePp).toBeNull()
    expect(errored?.ciLowerPp).toBeNull()
    expect(errored?.ciUpperPp).toBeNull()
  })

  it("端到端：supported 的裁决 ⇒ hit；rejected 的读数 ⇒ miss；读数缺 Δ回合字段 ⇒ avgRounds 仍 deferred", () => {
    const supported = { verdict: "supported", groups: [{ label: "mirror", verdict: "supported", pairs: 40, meanDiffPp: 4.2 }] }
    const rejected = { verdict: "rejected", groups: [{ label: "mirror", verdict: "rejected", pairs: 40, meanDiffPp: -3.5 }] }
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: resultReadingOfGate(supported) }).status).toBe("hit")
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: resultReadingOfGate(rejected) }).status).toBe("miss")
    expect(evaluateMeshClaim("plan.avgRounds <= -0.5", C, { result: resultReadingOfGate(supported) }).status).toBe("deferred")
    // 样本不足（inconclusive 且 n<20）⇒ 不下任何结论
    const thin = { verdict: "inconclusive", groups: [{ label: "mirror", verdict: "inconclusive", pairs: 12, meanDiffPp: 7 }] }
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: resultReadingOfGate(thin) }).status).toBe("deferred")
  })

  it("N≥20 恒等式：结果指标闸 = ablate-criteria 的最小样本量（单一来源）", () => {
    expect(RESULT_CLAIM_MIN_PAIRS).toBe(ABLATE_MIN_GAMES)
    expect(RESULT_CLAIM_MIN_PAIRS).toBe(20)
  })

  it("resultReadingOfGate：groups 带 avgRounds（= plan:gate 的 rounds.diffAvg）⇒ 读数随行；缺字段按缺失剔除", () => {
    const withRounds = resultReadingOfGate({
      verdict: "supported",
      groups: [
        { label: "a", verdict: "supported", pairs: 40, meanDiffPp: 6, avgRounds: -0.8, ciLowerPp: 1, ciUpperPp: 11 },
        { label: "b", verdict: "supported", pairs: 20, meanDiffPp: 2, avgRounds: -0.2, ciLowerPp: 0.2, ciUpperPp: 4 },
      ],
    })
    // 逐组均值（不是把 -0.8 与 -0.2 之外的缺失当 0）
    expect(withRounds?.avgRounds).toBeCloseTo(-0.5, 10)
    // 口径不变：pairs 仍取逐组最小、ΔWR 仍取均值、区间仍是保守包络
    expect(withRounds?.pairs).toBe(20)
    expect(withRounds?.winRatePp).toBe(4)
    expect(withRounds?.ciLowerPp).toBe(0.2)
    expect(withRounds?.ciUpperPp).toBe(11)
    // 一组缺字段（旧闸产物混入）⇒ 均值只按有读数的组
    const partial = resultReadingOfGate({
      verdict: "inconclusive",
      groups: [
        { label: "a", verdict: "inconclusive", pairs: 20, meanDiffPp: 1, avgRounds: -0.6 },
        { label: "b", verdict: "inconclusive", pairs: 24, meanDiffPp: 3 },
      ],
    })
    expect(partial?.avgRounds).toBeCloseTo(-0.6, 10)
    // 全缺 / 显式 null ⇒ null（HEAD 的旧行为逐字段不变）
    expect(resultReadingOfGate({ verdict: "supported", groups: [{ label: "a", verdict: "supported", pairs: 20, meanDiffPp: 4 }] })?.avgRounds).toBeNull()
    expect(resultReadingOfGate({ verdict: "supported", groups: [{ label: "a", verdict: "supported", pairs: 20, meanDiffPp: 4, avgRounds: null }] })?.avgRounds).toBeNull()
  })

  it("端到端：读数带 Δ回合 ⇒ plan.avgRounds 判 hit / miss（正负两向）；缺失 / 样本不足 ⇒ deferred", () => {
    const gate = (avgRounds: number | null, pairs = 40): MeshClaimResultReading | null => resultReadingOfGate({
      verdict: "inconclusive",
      groups: [{ label: "mirror", verdict: "inconclusive", pairs, meanDiffPp: 1, avgRounds }],
    })
    const hit = evaluateMeshClaim("plan.avgRounds <= -0.5", C, { result: gate(-0.72) })
    expect(hit.status).toBe("hit")
    expect(hit.detail).toContain("plan.avgRounds reading -0.72 vs <= -0.5")
    // 负读数的两向：`<= -0.5` hit / `>= 0` miss
    expect(evaluateMeshClaim("plan.avgRounds >= 0", C, { result: gate(-0.72) }).status).toBe("miss")
    // 正读数的两向：`>= 0.2` hit / `<= -0.5` miss
    expect(evaluateMeshClaim("plan.avgRounds >= 0.2", C, { result: gate(0.3) }).status).toBe("hit")
    expect(evaluateMeshClaim("plan.avgRounds <= -0.5", C, { result: gate(0.3) }).status).toBe("miss")
    // 缺字段（旧闸产物）/ 样本不足 ⇒ deferred（绝不读成 0：0 会让 `<= -0.5` 判 miss 假账）
    const missing = evaluateMeshClaim("plan.avgRounds <= -0.5", C, { result: gate(null) })
    expect(missing.status).toBe("deferred")
    expect(missing.detail).toContain("no plan.avgRounds value")
    expect(evaluateMeshClaim("plan.avgRounds <= -0.5", C, { result: gate(-0.72, 19) }).status).toBe("deferred")
    // 胜率路径在同一读数上照旧求值（两层互不干扰）
    expect(evaluateMeshClaim("plan.winRate >= 0", C, { result: gate(-0.72) }).status).toBe("hit")
  })

  it("内接链路（--strength-gate on）：闸逐组读数（含 avgRounds）→ backfillResultClaims ⇒ plan.avgRounds 落 hit/miss", () => {
    // 形状 = `strength-gate.ts` 的 StrengthGateGroupOutcome（avgRounds 来自 plan:gate 的 rounds.diffAvg）
    const decision = {
      verdict: "supported",
      groups: [{ label: "mirror", verdict: "supported", pairs: 40, meanDiffPp: 5, avgRounds: -0.9, ciLowerPp: 1, ciUpperPp: 9 }],
    }
    const evals = evaluateMeshClaims(["plan.avgRounds <= -0.5", "plan.winRate >= 3"], C)
    // 第一层（合并登记，无读数）⇒ 全 deferred
    expect(evals.map((e) => e.status)).toEqual(["deferred", "deferred"])
    // 第二层（落盘前回填）⇒ 两条都 settle
    const back = backfillResultClaims(evals, resultReadingOfGate(decision))
    expect(back.map((e) => e.status)).toEqual(["hit", "hit"])
    expect(back[0].detail).toContain("plan.avgRounds reading -0.9 vs <= -0.5 ⇒ true")
    // 反向阈值 ⇒ miss（同一条读数）
    const miss = backfillResultClaims([evaluateMeshClaim("plan.avgRounds <= -0.95", C)], resultReadingOfGate(decision))
    expect(miss[0].status).toBe("miss")
    // 旧闸读数（无 avgRounds）⇒ 过程/胜率腿照旧，回合腿保持 deferred
    const legacyDecision = { verdict: "supported", groups: [{ label: "mirror", verdict: "supported", pairs: 40, meanDiffPp: 5 }] }
    const legacyBack = backfillResultClaims(evals, resultReadingOfGate(legacyDecision))
    expect(legacyBack.map((e) => e.status)).toEqual(["deferred", "hit"])
  })

  it("离线回填口径：plan:gate 的 rounds.diffAvg → resultReadingOfPaired；旧报告无 rounds 键 ⇒ null ⇒ deferred", () => {
    const paired = { n: 20, meanDiffPp: 10, ci: { lower: 0, upper: 0.25 } }
    const fresh = resultReadingOfPaired("plan:gate", [{
      label: "d1-mon-t0-d7-a",
      pairs: paired.n,
      winRatePp: paired.meanDiffPp,
      avgRounds: -0.5,
      ciLowerPp: paired.ci.lower * 100,
      ciUpperPp: paired.ci.upper * 100,
    }], { verdict: "inconclusive" })
    expect(fresh.avgRounds).toBe(-0.5)
    expect(evaluateMeshClaim("plan.avgRounds <= -0.5", C, { result: fresh }).status).toBe("hit")
    // 旧产物（2026-10-09 之前落盘的 gate-report.json）没有 rounds 键 ⇒ 读侧 `rounds?.diffAvg ?? null`
    const legacy: { paired: typeof paired; rounds?: { diffAvg: number | null } } = { paired }
    const legacyReading = resultReadingOfPaired("plan:gate", [{
      label: "d1-mon-t0-d7-a",
      pairs: legacy.paired.n,
      winRatePp: legacy.paired.meanDiffPp,
      avgRounds: legacy.rounds?.diffAvg ?? null,
    }], { verdict: "inconclusive" })
    expect(legacyReading.avgRounds).toBeNull()
    expect(evaluateMeshClaim("plan.avgRounds <= -0.5", C, { result: legacyReading }).status).toBe("deferred")
    // 胜率读数不受影响（同一条离线读数）
    expect(legacyReading.winRatePp).toBe(10)
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: legacyReading }).status).toBe("hit")
  })

  it("resultReadingOfPaired：离线报告聚合（最小 pairs / 均值 / 空集 ⇒ 全 null，不填 0）", () => {
    const r = resultReadingOfPaired("plan:arena", [
      { label: "mirror", pairs: 30, winRatePp: 4, avgRounds: -0.4 },
      { label: "cross", pairs: 24, winRatePp: 2, avgRounds: -0.2 },
    ])
    expect(r.source).toBe("plan:arena")
    expect(r.pairs).toBe(24)
    expect(r.winRatePp).toBe(3)
    expect(r.avgRounds).toBeCloseTo(-0.3, 10)
    expect(resultReadingOfPaired("plan:arena", [])).toMatchObject({ pairs: null, winRatePp: null, avgRounds: null })
    // 离线读数可直接回填（不需要新 CLI）
    const offline = resultReadingOfPaired("plan:arena", [{ pairs: 24, winRatePp: 3.5 }])
    expect(evaluateMeshClaim("plan.winRate >= 3", C, { result: offline }).status).toBe("hit")
  })
})
