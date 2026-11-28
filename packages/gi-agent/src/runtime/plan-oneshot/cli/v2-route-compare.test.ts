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
 * V2 首段路线对照的**纯静态**测试（无模拟器、无模型、无牌库读取）：
 * 门控 / 两段提示词组合（无预置动作序列）/ 本副牌域校验 / 结构差异判据 /
 * opener 对照口径（不拿 roles.opening 当权威、条件多候选不猜）/ 骨架延后释放的
 * 完整性 / 准入判定 / 落档形态。
 */

import { describe, expect, it } from "vitest"
import {
  MAX_ROUTE_ACTIONS,
  MAX_ROUTE_PROPOSALS,
  MIN_ROUTE_PROPOSALS,
  ROUTE_COMPARE_COMMAND,
  ROUTE_COMPARE_FOLLOW_UP_HEAD,
  ROUTE_COMPARE_SYSTEM_SECTION,
  ROUTE_OPENER_DISCLAIMER,
  buildRouteCompareFollowUp,
  buildRouteCompareRecord,
  buildRouteCompareStage,
  buildRouteCompareUserSection,
  checkRouteOpener,
  finalOpenerOf,
  isV2RouteCompareStageEnabled,
  routeCompareAdmission,
  routeProposalSignature,
  validateRouteCompareCommand,
  type RouteCompareRunStats,
} from "./v2-route-compare.js"
import type { RouteCompareStats } from "./agent-loop.js"

const DECK_CHARACTERS = [1302, 1303, 1304]
const DECK_CARDS = [332001, 332002]
const DECK_SKILLS = [17031, 17041]
const DOMAIN = { characterDefIds: DECK_CHARACTERS, cardDefIds: DECK_CARDS, skillDefIds: DECK_SKILLS }

function proposal(over: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: "route_a",
    firstCharacter: 1302,
    actions: [
      { kind: "switchActive", defId: 1302 },
      { kind: "useSkill", defId: 17031 },
    ],
    rationale: "cheapest opener that still threatens lethal by round three",
    tradeoff: "gives up the second elemental skill if the opponent forces a switch",
  }
  return { ...base, ...over }
}

function validPayload(): Record<string, unknown> {
  return {
    proposals: [
      proposal(),
      proposal({
        id: "route_b",
        firstCharacter: 1303,
        actions: [
          { kind: "switchActive", defId: 1303 },
          { kind: "playCard", defId: 332001 },
          { kind: "declareEnd" },
        ],
        rationale: "sets the artifact first, then closes with a swap",
        tradeoff: "one turn slower and soft to immediate pressure",
      }),
    ],
    selectedRoute: "route_a",
  }
}

function stats(over: Partial<RouteCompareRunStats> = {}): RouteCompareRunStats {
  return { submitted: 1, rejected: 0, earlyDrafts: 0, lateRefusals: 0, accepted: true, admitted: true, status: "accepted", ...over }
}

describe("isV2RouteCompareStageEnabled", () => {
  it("只在 v2 && turns>=3 && 非 --candidates 时成立", () => {
    expect(isV2RouteCompareStageEnabled({ strategyForm: "v2", turns: 3, candidates: undefined })).toBe(true)
    expect(isV2RouteCompareStageEnabled({ strategyForm: "v2", turns: 5, candidates: undefined })).toBe(true)
  })

  it("v1 / 短 run / 多候选一律不启用（V1 与短 run 逐字节不变）", () => {
    expect(isV2RouteCompareStageEnabled({ strategyForm: "v1", turns: 3, candidates: undefined })).toBe(false)
    expect(isV2RouteCompareStageEnabled({ strategyForm: "v2", turns: 2, candidates: undefined })).toBe(false)
    expect(isV2RouteCompareStageEnabled({ strategyForm: "v2", turns: 1, candidates: undefined })).toBe(false)
    expect(isV2RouteCompareStageEnabled({ strategyForm: "v2", turns: 3, candidates: 2 })).toBe(false)
  })
})

describe("提示词组合（系统段静态 / 用户段动态 / 骨架延后）", () => {
  it("系统段给出命令名、字段语义、「结构不同」判据与首命令纪律", () => {
    const s = ROUTE_COMPARE_SYSTEM_SECTION
    expect(s).toContain(ROUTE_COMPARE_COMMAND)
    for (const key of ["proposals", "firstCharacter", "actions", "rationale", "tradeoff", "selectedRoute"]) expect(s).toContain(key)
    expect(s).toContain("Structurally different")
    expect(s).toContain("first command of this session")
    expect(s).toContain("at least two turns remain")
    expect(s).toContain("not admitted")
  })

  it("系统段**不预填任何具体动作序列**（无 switch→skill→card 示例）、不含牌组 id", () => {
    const s = ROUTE_COMPARE_SYSTEM_SECTION
    // 旧示例的具体顺序不得再出现：schema 形状里只有 <...> 占位与 kind 词表说明
    expect(s).not.toContain('"switchActive", "defId"')
    expect(s).not.toContain('{"kind":"switchActive"')
    expect(s).toMatch(/"firstCharacter":\s*</)
    expect(s).toMatch(/"defId":\s*</)
    expect(s).not.toMatch(/"(?:firstCharacter|defId)":\s*"/)
    expect(s).toContain("positive JSON integers")
    expect(s).toContain('"selectedRoute": "<route id>"')
    expect(s).toContain("<one or more ordered steps")
    expect(s).toContain("no opening line is provided for you")
    // 静态文本：换牌组不改变一个字
    const a = buildRouteCompareStage({ characterDefIds: [1302, 1303] })
    const b = buildRouteCompareStage({ characterDefIds: [2301, 2302, 2303] })
    expect(a.systemSection).toBe(b.systemSection)
    expect(a.systemSection).not.toMatch(/\b\d{4,5}\b/)
  })

  it("系统段写明骨架在对照通过前扣留（首轮只有原始牌面）", () => {
    const s = ROUTE_COMPARE_SYSTEM_SECTION
    expect(s).toContain("withheld until your comparison is accepted")
    expect(s).toContain("raw deck and opponent card faces only")
  })

  it("用户段只渲染本次牌组的角色 id，并说明对照早于骨架", () => {
    const section = buildRouteCompareUserSection(DECK_CHARACTERS)
    expect(section).toContain("1302, 1303, 1304")
    expect(section).toContain("the mechanical skeleton material")
    expect(section).toContain("released only after")
    expect(section).toContain("seeds no routes")
    // 无同副牌作者示范：不提供任何 worked example 文本
    expect(section).not.toContain("fewshot")
    expect(section).not.toContain("for example")
  })

  it("有额外上下文就明确标注并非盲测；没有则不做该声明", () => {
    const withContext = buildRouteCompareUserSection(DECK_CHARACTERS, ["the pre-game strategy anchor", "the finalized General plan"])
    expect(withContext).toContain("not a blind test")
    expect(withContext).toContain("pre-game strategy anchor")
    expect(withContext).toContain("finalized General plan")
    const withoutContext = buildRouteCompareUserSection(DECK_CHARACTERS)
    expect(withoutContext).not.toContain("not a blind test")
    expect(withoutContext).not.toContain("Extra context supplied")
  })

  it("空角色域退化为明确提示，不发明 id", () => {
    const section = buildRouteCompareUserSection([])
    expect(section).toContain("牌表解析失败")
    expect(section).not.toMatch(/\b\d{4,5}\b/)
  })

  it("骨架段在受理后整段释放、不截断；空骨架不产生抬头", () => {
    const mesh = "# Intent mesh skeleton\n\n" + "M".repeat(4000)
    const script = "# Script skeleton\n\n" + "S".repeat(2000)
    const follow = buildRouteCompareFollowUp([mesh, script, ""])
    expect(follow.startsWith(ROUTE_COMPARE_FOLLOW_UP_HEAD)).toBe(true)
    expect(follow).toContain(mesh)
    expect(follow).toContain(script)
    expect(follow.length).toBeGreaterThan(mesh.length + script.length)
    expect(follow).toContain("withheld during the comparison")
    expect(buildRouteCompareFollowUp(["", "  "])).toBe("")
  })
})

describe("validateRouteCompareCommand（静态 + 本副牌域）", () => {
  it("接受两条结构不同的路线并规范化为签名", () => {
    const r = validateRouteCompareCommand(validPayload(), DOMAIN)
    expect(r.ok).toBe(true)
    expect(r.issues).toEqual([])
    const sub = r.submission!
    expect(sub.selectedRoute).toBe("route_a")
    expect(sub.distinctStructures).toBe(2)
    expect(sub.proposals[0].signature).toBe("1302|switchActive:1302,useSkill:17031")
    expect(sub.proposals[1].actions[2]).toEqual({ kind: "declareEnd", defId: null })
  })

  it("拒绝单条提案 / 结构相同只改文案", () => {
    const single = validateRouteCompareCommand({ proposals: [proposal()], selectedRoute: "route_a" }, DOMAIN)
    expect(single.ok).toBe(false)
    expect(single.issues.join("\n")).toContain(`at least ${MIN_ROUTE_PROPOSALS} proposals`)
    const p = proposal()
    const same = validateRouteCompareCommand({
      proposals: [p, { ...p, id: "route_b", rationale: "another prose", tradeoff: "another prose" }],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(same.ok).toBe(false)
    expect(same.issues.join("\n")).toContain("not structurally different")
  })

  it("首发角色不同即算结构不同", () => {
    const p = proposal()
    const r = validateRouteCompareCommand({ proposals: [p, { ...p, id: "route_b", firstCharacter: 1304 }], selectedRoute: "route_a" }, DOMAIN)
    expect(r.ok).toBe(true)
    expect(r.submission!.distinctStructures).toBe(2)
  })

  it("域校验：首发角色 / switchTarget / 技能 / 卡都必须属于本副牌", () => {
    const badFirst = validateRouteCompareCommand({
      proposals: [proposal({ firstCharacter: 9999 }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(badFirst.ok).toBe(false)
    expect(badFirst.issues.join("\n")).toContain("not one of your deck's character defIds")

    const badSwitch = validateRouteCompareCommand({
      proposals: [proposal({ actions: [{ kind: "switchActive", defId: 9999 }] }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(badSwitch.ok).toBe(false)
    expect(badSwitch.issues.join("\n")).toContain("not one of your deck's character defIds for switchActive")

    const badSkill = validateRouteCompareCommand({
      proposals: [proposal({ actions: [{ kind: "useSkill", defId: 17099 }] }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(badSkill.ok).toBe(false)
    expect(badSkill.issues.join("\n")).toContain("not one of your deck's skill defIds for useSkill")

    const badCard = validateRouteCompareCommand({
      proposals: [proposal({ actions: [{ kind: "playCard", defId: 339999 }] }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(badCard.ok).toBe(false)
    expect(badCard.issues.join("\n")).toContain("not one of your deck's card defIds for playCard")

    const badTune = validateRouteCompareCommand({
      proposals: [proposal({ actions: [{ kind: "elementalTuning", defId: 339999 }] }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(badTune.ok).toBe(false)
    expect(badTune.issues.join("\n")).toContain("for elementalTuning")
  })

  it("域集缺省/为空时跳过该项检查（便于纯形状测试）", () => {
    const r = validateRouteCompareCommand(validPayload(), { characterDefIds: [] })
    expect(r.ok).toBe(true)
  })

  it("拒绝缺少 rationale / tradeoff、selectedRoute 越界、declareEnd 带 id、非法类型", () => {
    const noRationale = validateRouteCompareCommand({
      proposals: [proposal({ rationale: "   " }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(noRationale.ok).toBe(false)
    expect(noRationale.issues.join("\n")).toContain("rationale must be a non-empty string")

    const noTradeoff = validateRouteCompareCommand({
      proposals: [proposal({ tradeoff: "" }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(noTradeoff.ok).toBe(false)
    expect(noTradeoff.issues.join("\n")).toContain("tradeoff must be a non-empty string")

    const badSelected = validateRouteCompareCommand({ ...validPayload(), selectedRoute: "route_z" }, DOMAIN)
    expect(badSelected.ok).toBe(false)
    expect(badSelected.issues.join("\n")).toContain("does not match any proposal id")

    const endWithId = validateRouteCompareCommand({
      proposals: [proposal({ actions: [{ kind: "declareEnd", defId: 1302 }] }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(endWithId.ok).toBe(false)
    expect(endWithId.issues.join("\n")).toContain("must be omitted or null for declareEnd")

    const fractional = validateRouteCompareCommand({
      proposals: [proposal({ actions: [{ kind: "useSkill", defId: 1.5 }] }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(fractional.ok).toBe(false)
    expect(fractional.issues.join("\n")).toContain("positive integer")
  })

  it("拒绝重复 id / 非法 id / 未知键 / 非对象载荷", () => {
    const dup = validateRouteCompareCommand({ proposals: [proposal(), proposal({ firstCharacter: 1303 })], selectedRoute: "route_a" }, DOMAIN)
    expect(dup.ok).toBe(false)
    expect(dup.issues.join("\n")).toContain("is duplicated")

    const badId = validateRouteCompareCommand({
      proposals: [proposal({ id: "route a" }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_b",
    }, DOMAIN)
    expect(badId.ok).toBe(false)
    expect(badId.issues.join("\n")).toContain("id must be a string matching")

    const unknownTop = validateRouteCompareCommand({ ...validPayload(), extra: 1 }, DOMAIN)
    expect(unknownTop.ok).toBe(false)
    expect(unknownTop.issues.join("\n")).toContain("unknown route_compare key")

    const unknownProposal = validateRouteCompareCommand({
      proposals: [proposal({ note: "x" }), proposal({ id: "route_b", firstCharacter: 1303 })],
      selectedRoute: "route_a",
    }, DOMAIN)
    expect(unknownProposal.ok).toBe(false)
    expect(unknownProposal.issues.join("\n")).toContain("has unknown key `note`")

    expect(validateRouteCompareCommand(null, DOMAIN).ok).toBe(false)
    expect(validateRouteCompareCommand([], DOMAIN).ok).toBe(false)
  })

  it("拒绝超量提案 / 超长动作序列", () => {
    const tooMany = Array.from({ length: MAX_ROUTE_PROPOSALS + 1 }, (_, i) => proposal({ id: `route_${i}`, firstCharacter: 1302 + (i % 3) }))
    const r1 = validateRouteCompareCommand({ proposals: tooMany, selectedRoute: "route_0" }, DOMAIN)
    expect(r1.ok).toBe(false)
    expect(r1.issues.join("\n")).toContain(`at most ${MAX_ROUTE_PROPOSALS}`)
    const longActions = Array.from({ length: MAX_ROUTE_ACTIONS + 1 }, () => ({ kind: "useSkill", defId: 17031 }))
    const r2 = validateRouteCompareCommand({ proposals: [proposal({ actions: longActions }), proposal({ id: "route_b", firstCharacter: 1303 })], selectedRoute: "route_a" }, DOMAIN)
    expect(r2.ok).toBe(false)
    expect(r2.issues.join("\n")).toContain(`at most ${MAX_ROUTE_ACTIONS}`)
  })

  it("signature 只看结构与有序身份", () => {
    const a = routeProposalSignature({ firstCharacter: 1302, actions: [{ kind: "useSkill", defId: 1 }, { kind: "declareEnd", defId: null }] })
    const b = routeProposalSignature({ firstCharacter: 1302, actions: [{ kind: "useSkill", defId: 1 }, { kind: "declareEnd", defId: null }] })
    const c = routeProposalSignature({ firstCharacter: 1302, actions: [{ kind: "declareEnd", defId: null }, { kind: "useSkill", defId: 1 }] })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toBe("1302|useSkill:1,declareEnd:")
  })
})

describe("finalOpenerOf / checkRouteOpener（roles.opening 不是权威）", () => {
  const submission = validateRouteCompareCommand(validPayload(), DOMAIN).submission!

  it("可执行面 = opening.chooseActive；roles.opening 只记录不优先", () => {
    const opener = finalOpenerOf({
      roles: { opening: 1304 },
      opening: { chooseActive: [{ characterDefId: 1302, reason: "x" }] },
    })
    expect(opener.firstCharacter).toBe(1302)
    expect(opener.source).toBe("opening.chooseActive")
    expect(opener.rolesOpeningLabel).toBe(1304)
    expect(opener.ambiguous).toBe(false)
  })

  it("多个不同条件候选 ⇒ 静态不可判定（ambiguous，不猜）", () => {
    const plan = {
      roles: { opening: 1302 },
      opening: { chooseActive: [{ characterDefId: 1302, when: [{ field: "round", op: "==", value: 1 }] }, { characterDefId: 1303 }] },
    }
    const opener = finalOpenerOf(plan)
    expect(opener.ambiguous).toBe(true)
    expect(opener.firstCharacter).toBeNull()
    expect(opener.declaredOpeningCharacters).toEqual([1302, 1303])
    const check = checkRouteOpener(submission, plan)
    expect(check.ambiguity).toBe("multiple-conditional-candidates")
    expect(check.firstCharacterMatches).toBeNull()
    expect(check.equivalence).toBe("unverified")
    expect(check.reason).toContain("runtime state")
    expect(check.reason).toContain("roles.opening is only a declared label")
  })

  it.each([[1302, 1303, true], [1303, 1302, false]] as const)("unconditional first match %i shadows later fallback %i", (first, later, matches) => {
    const check = checkRouteOpener(submission, { opening: { chooseActive: [{ characterDefId: first, when: [] }, { characterDefId: later }] } })
    expect(check.finalOpeningCandidates).toEqual([first, later])
    expect(check.firstCharacterMatches).toBe(matches)
    expect(check.reason).toContain("eligible at initial selection")
    expect(check.actionSequence.comparable).toBe(false)
  })

  it("同一角色的多条候选去重后仍可判定", () => {
    const opener = finalOpenerOf({ opening: { chooseActive: [{ characterDefId: 1302 }, { characterDefId: 1302 }] } })
    expect(opener.ambiguous).toBe(false)
    expect(opener.firstCharacter).toBe(1302)
  })

  it("唯一候选但全部带 when ⇒ 仍不可静态判定（单候选条件化）", () => {
    const plan = { opening: { chooseActive: [{ characterDefId: 1302, when: [{ type: "always" }] }] } }
    const opener = finalOpenerOf(plan)
    expect(opener.singleCandidateOnlyConditional).toBe(true)
    expect(opener.firstCharacter).toBeNull()
    expect(opener.ambiguous).toBe(true)
    const check = checkRouteOpener(submission, plan)
    expect(check.ambiguity).toBe("single-conditional-candidate")
    expect(check.firstCharacterMatches).toBeNull()
    expect(check.equivalence).toBe("unverified")
    expect(check.reason).toContain("state-dependent")
  })

  it("同角色既有条件候选又有无条件候选 ⇒ 可判定", () => {
    const opener = finalOpenerOf({
      opening: {
        chooseActive: [
          { characterDefId: 1302, when: [{ type: "always" }] },
          { characterDefId: 1302 },
        ],
      },
    })
    expect(opener.singleCandidateOnlyConditional).toBe(false)
    expect(opener.firstCharacter).toBe(1302)
  })

  it("无声明候选 ⇒ none；畸形输入不抛错", () => {
    expect(finalOpenerOf(undefined)).toMatchObject({ firstCharacter: null, source: "none", ambiguous: false })
    expect(finalOpenerOf("nope")).toMatchObject({ firstCharacter: null, source: "none" })
    expect(finalOpenerOf({ roles: { opening: 1302 } })).toMatchObject({ firstCharacter: null, source: "none", rolesOpeningLabel: 1302 })
    expect(finalOpenerOf({ opening: { chooseActive: "bad" } }).source).toBe("none")
  })

  it("唯一候选相符/不符 ⇒ declared-first-character-only（动作序列仍不可比较）", () => {
    const match = checkRouteOpener(submission, { opening: { chooseActive: [{ characterDefId: 1302 }] } })
    expect(match.firstCharacterMatches).toBe(true)
    expect(match.equivalence).toBe("declared-first-character-only")
    expect(match.actionSequence.comparable).toBe(false)
    expect(match.actionSequence.final).toBeNull()
    expect(match.actionSequence.selected).toEqual(["switchActive:1302", "useSkill:17031"])
    expect(match.disclaimer).toBe(ROUTE_OPENER_DISCLAIMER)
    expect(match.disclaimer).toContain("not mechanical route equivalence")

    const mismatch = checkRouteOpener(submission, { opening: { chooseActive: [{ characterDefId: 1303 }] } })
    expect(mismatch.firstCharacterMatches).toBe(false)
    expect(mismatch.equivalence).toBe("declared-first-character-only")
  })

  it("定稿只有 roles.opening 标签时**不**据此判定（与旧口径的断点）", () => {
    const check = checkRouteOpener(submission, { roles: { opening: 1302 } })
    expect(check.finalOpenerSource).toBe("none")
    expect(check.firstCharacterMatches).toBeNull()
    expect(check.equivalence).toBe("unverified")
    expect(check.rolesOpeningLabel).toBe(1302)
  })
})

describe("routeCompareAdmission（无对照 = 不准入）", () => {
  it("受理且无次序违规 ⇒ 准入", () => {
    expect(routeCompareAdmission(stats())).toEqual({ admitted: true, reason: null })
  })

  it("missing / too-late / out-of-order 都给出原因与计数", () => {
    const missing = routeCompareAdmission(stats({ submitted: 0, accepted: false, admitted: false, status: "missing" }))
    expect(missing.admitted).toBe(false)
    expect(missing.reason).toContain("status=missing")
    expect(missing.reason).toContain("no route_compare was submitted")

    const late = routeCompareAdmission(stats({ submitted: 0, accepted: false, admitted: false, status: "too-late", lateRefusals: 1 }))
    expect(late.reason).toContain("status=too-late")
    expect(late.reason).toContain("late refusals=1")

    const outOfOrder = routeCompareAdmission(stats({ submitted: 1, accepted: true, admitted: false, status: "out-of-order", earlyDrafts: 1 }))
    expect(outOfOrder.admitted).toBe(false)
    expect(outOfOrder.reason).toContain("status=out-of-order")
    expect(outOfOrder.reason).toContain("early drafts=1")
  })

  it("即使对照后来被受理，次序违规仍不准入（观测不干净）", () => {
    const strict = routeCompareAdmission(stats({ accepted: true, status: "out-of-order", earlyDrafts: 1 }))
    expect(strict.admitted).toBe(false)
  })
})

describe("buildRouteCompareRecord", () => {
  const submission = validateRouteCompareCommand(validPayload(), DOMAIN).submission!

  it("准入路径：提交全文 + 计数 + opener + 免责声明", () => {
    const record = buildRouteCompareRecord({
      turns: 4,
      stats: stats({ submittedAtTurn: 1, selectedRoute: "route_a", proposals: 2, distinctStructures: 2 }),
      submission,
      plan: { opening: { chooseActive: [{ characterDefId: 1302 }] } },
    })
    expect(record.version).toBe(1)
    expect(record.mode).toBe("v2-author-first-stage-route-comparison")
    expect(record.gate).toEqual({ strategyForm: "v2", turns: 4, candidates: "off" })
    expect(record.status).toBe("accepted")
    expect(record.admitted).toBe(true)
    expect(record.admissionReason).toBeNull()
    expect(record.submittedAtTurn).toBe(1)
    expect(record.counts).toEqual({ submitted: 1, rejected: 0, earlyDrafts: 0, lateRefusals: 0 })
    expect(record.submission?.selectedRoute).toBe("route_a")
    expect(record.opener?.firstCharacterMatches).toBe(true)
    expect(record.opener?.rolesOpeningLabel).toBeNull()
    expect(record.notes).toEqual([])
  })

  it("非准入路径：submission/opener 为 null，notes 带准入原因", () => {
    const record = buildRouteCompareRecord({
      turns: 3,
      stats: stats({ submitted: 0, accepted: false, admitted: false, status: "too-late", lateRefusals: 1 }),
      submission: null,
      plan: undefined,
    })
    expect(record.admitted).toBe(false)
    expect(record.admissionReason).toContain("status=too-late")
    expect(record.submission).toBeNull()
    expect(record.opener).toBeNull()
    expect(record.notes.join("\n")).toContain("no accepted first-stage route comparison")
  })

  it("受理但 opener 不可判定 ⇒ note 说明歧义，不产出等价结论", () => {
    const record = buildRouteCompareRecord({
      turns: 4,
      stats: stats(),
      submission,
      plan: { opening: { chooseActive: [{ characterDefId: 1302, when: [{ field: "round", op: "==", value: 1 }] }, { characterDefId: 1304 }] } },
    })
    expect(record.opener?.ambiguity).toBe("multiple-conditional-candidates")
    expect(record.opener?.firstCharacterMatches).toBeNull()
    expect(record.opener?.equivalence).toBe("unverified")
    expect(record.notes.join("\n")).toContain("opener comparison is multiple-conditional-candidates")
  })

  it("受理但无产物：opener 不跑并留 note", () => {
    const record = buildRouteCompareRecord({ turns: 3, stats: stats(), submission, plan: undefined })
    expect(record.opener).toBeNull()
    expect(record.notes.join("\n")).toContain("no landed plan was available")
  })

  it("未准入但带诊断树：opener 读数标注为「未落盘树」，不冒充落盘产物", () => {
    const record = buildRouteCompareRecord({
      turns: 3,
      stats: stats({ accepted: false, admitted: false, status: "rejected", rejected: 1 }),
      submission,
      plan: { opening: { chooseActive: [{ characterDefId: 1302 }] } },
      planLanded: false,
    })
    expect(record.admitted).toBe(false)
    expect(record.notes.join("\n")).toContain("diagnostic (non-landed) tree")
  })
})

describe("与 agent-loop 的 stats 形状保持同构（防漂移）", () => {
  it("两侧可互相赋值（新增字段必须同步）", () => {
    const fromLoop: RouteCompareStats = stats()
    const toModule: RouteCompareRunStats = fromLoop
    const back: RouteCompareStats = toModule
    expect(back.status).toBe("accepted")
  })
})
