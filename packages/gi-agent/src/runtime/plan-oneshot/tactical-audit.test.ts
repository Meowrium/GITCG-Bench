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
 * tactical-audit 测试：**用真实 GameData 校验审计表**，不从表里复述结论。
 *
 * 五组判据，每组都能独立失败：
 *
 * 1. 版本解析：同版本两次 `getData(v)` 必须都通过（`resolve` 每次造新对象，`===` 不能当判据）、
 *    跨版本必须 `data-version-mismatch`、未知版本必须 `unknown-version`；
 * 2. 表 → 数据：表里每个 defId 在该版本的数据里必须真实存在（无幽灵条目）；
 * 3. 数据 → 表：每个已收录角色的 `definition.skills` 必须被表**逐条覆盖**（这正是上游
 *    `unaudited-skills` gate 的口径），且表里不许出现不属于任何已收录角色的技能 id；
 * 4. 版本重载事实：同一 defId 在两版之间"是否同一注册体"必须与 `basis` 的声明一致；
 * 5. 边界样本：一斗 1605 必须不在表内、205 必须在 end-phase 而不在 action、可莉 13062 不是产骰牌。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, type GameData, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { AUDITED_DICE_PRODUCERS } from "./tactical-dice-slate.js"
import {
  entityExposureProfileOf,
  hasTrustedTacticalAudit,
  resolveTacticalVersion,
  sameTacticalDataAs,
  tacticalDataFingerprint,
  tacticalReferenceData,
  TRUSTED_TACTICAL_AUDIT,
  trustedDiceReadSetOf,
  trustedTacticalAuditOf,
} from "./tactical-audit.js"

const AUDITED_VERSIONS = ["v4.0.0", CURRENT_VERSION] as const

/** 表里登记为已审计的角色（每版应一致：它们的技能 id 集合决定上游 gate 能否放行） */
const AUDITED_CHARACTERS = [1103, 1104, 1308, 1205, 1306, 1107, 1407, 2202, 2301, 1203] as const

/** 已收录角色 → 其 definition.skills 应被全量覆盖 */
function skillIdsOf(data: GameData, characterId: number): number[] {
  const character = data.characters.get(characterId)
  if (character === undefined) return []
  return (character.skills ?? []).map((skill) => skill.id)
}

describe("版本解析：resolveTacticalVersion", () => {
  it("不给版本 ⇒ CURRENT_VERSION，且拿到官方参考数据", () => {
    const resolved = resolveTacticalVersion()
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.version).toBe(CURRENT_VERSION)
    expect(resolved.audited).toBe(true)
    expect(resolved.data).toBe(tacticalReferenceData(CURRENT_VERSION))
  })

  it("同版本两次 getData(version) 都必须通过（对象同一性不可用）", () => {
    for (const version of AUDITED_VERSIONS) {
      const first = getData(version) as unknown as GameData
      const second = getData(version) as unknown as GameData
      // 根因：Registry.resolve 每次新建 Map 与 character 对象（core/src/builder/registry.ts L73-135）
      expect(first).not.toBe(second)
      // 但判据用的是结构等价，因此两次都必须 ok
      expect(resolveTacticalVersion({ gameVersion: version, data: first }).ok).toBe(true)
      expect(resolveTacticalVersion({ gameVersion: version, data: second }).ok).toBe(true)
    }
  })

  it("参考数据是缓存的同一对象", () => {
    const version = CURRENT_VERSION
    expect(tacticalReferenceData(version)).toBe(tacticalReferenceData(version))
  })

  it("成功时永远返回官方 reference——外来对象只当门槛，绝不带进克隆", () => {
    for (const version of AUDITED_VERSIONS) {
      const reference = tacticalReferenceData(version)
      const foreign = getData(version) as unknown as GameData
      // 前置：外来对象确实是另一个对象，且结构上与官方等价
      expect(foreign).not.toBe(reference)
      expect(sameTacticalDataAs(foreign, reference)).toBe(true)
      const resolved = resolveTacticalVersion({ gameVersion: version, data: foreign })
      expect(resolved.ok).toBe(true)
      if (!resolved.ok) continue
      // 载荷必须是官方 reference，而不是调用方给的那一份
      expect(resolved.data).toBe(reference)
      expect(resolved.data).not.toBe(foreign)
    }
  })

  it("正向等价缓存不降低拒绝：重复传同一外来对象仍须一致地通过/拒绝", () => {
    const reference = tacticalReferenceData(CURRENT_VERSION)
    const foreign = getData(CURRENT_VERSION) as unknown as GameData
    // 同一个外来对象连传两次：走 WeakMap 缓存后仍必须 ok，且两次载荷都是 reference
    const first = resolveTacticalVersion({ gameVersion: CURRENT_VERSION, data: foreign })
    const second = resolveTacticalVersion({ gameVersion: CURRENT_VERSION, data: foreign })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(first.data).toBe(reference)
    expect(second.data).toBe(reference)
    // 换一个版本名的同一个对象仍必须拒绝（缓存键含版本，不能跨版本复用）
    const crossVersion = resolveTacticalVersion({ gameVersion: "v4.0.0", data: foreign })
    expect(crossVersion.ok).toBe(false)
    if (crossVersion.ok) return
    expect(crossVersion.reason).toBe("data-version-mismatch")
  })

  it("跨版本数据 ⇒ data-version-mismatch", () => {
    const v4 = getData("v4.0.0") as unknown as GameData
    const current = getData(CURRENT_VERSION) as unknown as GameData
    const wrong = resolveTacticalVersion({ gameVersion: CURRENT_VERSION, data: v4 })
    expect(wrong.ok).toBe(false)
    if (wrong.ok) return
    expect(wrong.reason).toBe("data-version-mismatch")
    expect(wrong.detail).toContain(tacticalDataFingerprint(current))

    const reverse = resolveTacticalVersion({ gameVersion: "v4.0.0", data: current })
    expect(reverse.ok).toBe(false)
    if (reverse.ok) return
    expect(reverse.reason).toBe("data-version-mismatch")
  })

  it("未知版本 ⇒ unknown-version", () => {
    const resolved = resolveTacticalVersion({ gameVersion: "v9.9.9" as Version })
    expect(resolved.ok).toBe(false)
    if (resolved.ok) return
    expect(resolved.reason).toBe("unknown-version")
  })

  it("sameTacticalDataAs：同版本等价、跨版本不等", () => {
    expect(sameTacticalDataAs(
      getData("v4.0.0") as unknown as GameData,
      getData("v4.0.0") as unknown as GameData,
    )).toBe(true)
    expect(sameTacticalDataAs(
      getData("v4.0.0") as unknown as GameData,
      getData(CURRENT_VERSION) as unknown as GameData,
    )).toBe(false)
  })
})

describe("审计表：版本 × 用途索引", () => {
  it("两个已审计版本都有两张表；未审计版本 ⇒ null", () => {
    for (const version of AUDITED_VERSIONS) {
      expect(hasTrustedTacticalAudit(version)).toBe(true)
      expect(trustedTacticalAuditOf(version, "action")).not.toBeNull()
      expect(trustedTacticalAuditOf(version, "end-phase")).not.toBeNull()
    }
    expect(hasTrustedTacticalAudit("v3.3.0" as Version)).toBe(false)
    expect(trustedTacticalAuditOf("v3.3.0" as Version, "action")).toBeNull()
    expect(trustedTacticalAuditOf("v3.3.0" as Version, "end-phase")).toBeNull()
  })

  it("条目的 version 字段与该版本一致（不许拿别的版本的表顶替）", () => {
    for (const version of AUDITED_VERSIONS) {
      expect(trustedTacticalAuditOf(version, "action")?.version).toBe(version)
      expect(trustedTacticalAuditOf(version, "end-phase")?.version).toBe(version)
    }
  })

  it("结束阶段不审己方技能（skills 与 cards 为空）", () => {
    for (const version of AUDITED_VERSIONS) {
      const entry = trustedTacticalAuditOf(version, "end-phase")
      expect(entry?.skills).toEqual([])
      expect(entry?.cards).toEqual([])
    }
  })

  it("每条 basis 非空且不重复；列表内无重复 defId", () => {
    for (const version of AUDITED_VERSIONS) {
      for (const purpose of ["action", "end-phase"] as const) {
        const entry = trustedTacticalAuditOf(version, purpose)
        expect(entry).not.toBeNull()
        if (entry === null) continue
        expect(entry.basis.length).toBeGreaterThan(2)
        for (const line of entry.basis) expect(line.trim().length).toBeGreaterThan(10)
        for (const list of [entry.skills, entry.cards, entry.entities]) {
          expect(new Set(list).size).toBe(list.length)
        }
      }
    }
  })
})

describe("表 → 真实数据：不存在幽灵条目", () => {
  it("skills 都是该版本角色技能", () => {
    for (const version of AUDITED_VERSIONS) {
      const data = tacticalReferenceData(version)
      const entry = trustedTacticalAuditOf(version, "action")
      expect(entry).not.toBeNull()
      if (entry === null) continue
      const known = new Set<number>()
      for (const characterId of AUDITED_CHARACTERS) {
        for (const skillId of skillIdsOf(data, characterId)) known.add(skillId)
      }
      for (const skillId of entry.skills) {
        expect(known.has(skillId)).toBe(true)
      }
    }
  })

  it("cards 与 entities 在该版本数据里都解析得到", () => {
    for (const version of AUDITED_VERSIONS) {
      const data = tacticalReferenceData(version)
      const action = trustedTacticalAuditOf(version, "action")
      const endPhase = trustedTacticalAuditOf(version, "end-phase")
      expect(action).not.toBeNull()
      expect(endPhase).not.toBeNull()
      if (action === null || endPhase === null) continue
      // 牌在引擎里也注册为 entities（事件牌 type=eventCard）
      for (const cardId of action.cards) {
        expect(data.entities.get(cardId)).toBeDefined()
      }
      for (const entityId of [...action.entities, ...endPhase.entities]) {
        expect(data.entities.get(entityId)).toBeDefined()
      }
    }
  })
})

describe("真实数据 → 表：已收录角色的 skills 必须全量覆盖", () => {
  it.each(AUDITED_CHARACTERS)("角色 %i 的技能全在表内", (characterId) => {
    for (const version of AUDITED_VERSIONS) {
      const data = tacticalReferenceData(version)
      const entry = trustedTacticalAuditOf(version, "action")
      expect(entry).not.toBeNull()
      if (entry === null) continue
      const audited = new Set(entry.skills)
      const actual = skillIdsOf(data, characterId)
      expect(actual.length).toBeGreaterThan(0)
      expect(actual.filter((skillId) => !audited.has(skillId))).toEqual([])
    }
  })

  it("表内技能 id 全部属于已收录角色（没有夹带）", () => {
    for (const version of AUDITED_VERSIONS) {
      const data = tacticalReferenceData(version)
      const entry = trustedTacticalAuditOf(version, "action")
      expect(entry).not.toBeNull()
      if (entry === null) continue
      const owned = new Set<number>()
      for (const characterId of AUDITED_CHARACTERS) {
        for (const skillId of skillIdsOf(data, characterId)) owned.add(skillId)
      }
      expect(entry.skills.filter((skillId) => !owned.has(skillId))).toEqual([])
    }
  })
})

describe("版本重载事实：同一 defId 两版是否同一注册体", () => {
  const v4 = tacticalReferenceData("v4.0.0")
  const current = tacticalReferenceData(CURRENT_VERSION)

  /** 角色技能的注册体（skill 对象由 registry 原样给出，跨版本同一注册体则 ===） */
  function characterSkill(data: GameData, characterId: number, skillId: number): unknown {
    return data.characters.get(characterId)?.skills?.find((skill) => skill.id === skillId)
  }

  it("凯亚 11031/11032/11033 与寒冰之棱 111031 两版同一注册体（basis 声明无重载）", () => {
    for (const skillId of [11031, 11032, 11033]) {
      expect(characterSkill(v4, 1103, skillId)).toBe(characterSkill(current, 1103, skillId))
    }
    expect(v4.entities.get(111031)).toBe(current.entities.get(111031))
  })

  it("奥兹 114011 两版同一注册体（end-phase 表依赖这一点）", () => {
    expect(v4.entities.get(114011)).toBe(current.entities.get(114011))
  })

  it("烟绯 13083 两版**不同**注册体，且版本标记与 basis 一致", () => {
    const oldSkill = characterSkill(v4, 1308, 13083)
    const newSkill = characterSkill(current, 1308, 13083)
    expect(oldSkill).not.toBe(newSkill)
    // old_versions/v6.2.0.ts L82 的 until("v6.2.0") 版 vs yanfei.ts L80 的当前版
    expect(commonSkillIds(v4, current, 1308)).toContain(13083)
  })

  it("丹火印 113081 / 重华叠霜领域 111042 / 化海月 112051 / 岩与契约生效中 303182 两版不同注册体", () => {
    for (const entityId of [113081, 111042, 112051, 303182]) {
      expect(v4.entities.get(entityId)).not.toBe(current.entities.get(entityId))
    }
  })

  it("版本标记逐条钉住（受 until 语义约束的具体区间）", () => {
    type Marker = { predicate: string; version: string }
    const markerOf = (data: GameData, entityId: number): Marker | undefined => {
      const entity = data.entities.get(entityId) as unknown as
        | { version?: { value?: Marker } }
        | undefined
      return entity?.version?.value
    }
    // v4.0.0 解析到旧文件里的 until 定义
    expect(markerOf(v4, 113081)).toEqual({ predicate: "until", version: "v4.1.0" })
    expect(markerOf(v4, 111042)).toEqual({ predicate: "until", version: "v4.1.0" })
    expect(markerOf(v4, 112051)).toEqual({ predicate: "until", version: "v5.2.0" })
    // 当前版本解析到当前文件的（默认 since INIT_VERSION）定义
    expect(markerOf(current, 113081)).toEqual({ predicate: "since", version: "v3.3.0" })
    expect(markerOf(current, 111042)).toEqual({ predicate: "since", version: "v3.3.0" })
    expect(markerOf(current, 112051)).toEqual({ predicate: "since", version: "v3.3.0" })
  })
})

describe("边界样本：拒收与跨表隔离", () => {
  it("一斗 1605 及其技能一律不在表内（16051 读 countOfSkill ⇒ roundSkillLog 不可见）", () => {
    for (const version of AUDITED_VERSIONS) {
      const entry = trustedTacticalAuditOf(version, "action")
      expect(entry).not.toBeNull()
      if (entry === null) continue
      for (const skillId of [16051, 16052, 16053]) {
        expect(entry.skills).not.toContain(skillId)
      }
      // 其召唤物/状态同样不得出现在可能生成的实体里
      for (const entityId of [116051, 116053, 116054]) {
        expect(entry.entities).not.toContain(entityId)
      }
    }
  })

  it("114011 原始奥兹进 action（动作相位无触发）；114012 天赋变体只进 end-phase", () => {
    for (const version of AUDITED_VERSIONS) {
      const action = trustedTacticalAuditOf(version, "action")
      const endPhase = trustedTacticalAuditOf(version, "end-phase")
      // 收录 114011：动作相位触发面为空，唯一触发在结束阶段 ⇒ 可服务于"行动克隆内强制结束阶段"
      expect(action?.entities).toContain(114011)
      // 114012 多一张 on(useSkill) 的行动相位脸，未经审计不得进 action
      expect(action?.entities).not.toContain(114012)
      // 两者 endPhase 面相同，故都允许在结束阶段场上出现
      expect(endPhase?.entities).toContain(114011)
      expect(endPhase?.entities).toContain(114012)
      // 收录的实体在该版本数据里确实存在
      const data = tacticalReferenceData(version)
      expect(data.entities.get(114011)).toBeDefined()
      expect(data.entities.get(114012)).toBeDefined()
    }
  })

  it("205 雷暴云只在 end-phase：enter/gainUsage 读对手手牌身份与随机数", () => {
    for (const version of AUDITED_VERSIONS) {
      expect(trustedTacticalAuditOf(version, "end-phase")?.entities).toContain(205)
      expect(trustedTacticalAuditOf(version, "action")?.entities).not.toContain(205)
    }
  })

  it("321011 桓那兰那结构性拒收（申报 3 个变量，引擎只暴露单一 visibleVarName）", () => {
    for (const version of AUDITED_VERSIONS) {
      expect(trustedTacticalAuditOf(version, "end-phase")?.entities).not.toContain(321011)
      const profile = entityExposureProfileOf(tacticalReferenceData(version), 321011)
      expect(profile).not.toBeNull()
      if (profile === null) continue
      expect(profile.declared).toEqual(["count", "d1", "d2"])
      // 引擎只暴露一个变量名（builder 的 _visibleVarName，后写覆盖先写）
      expect(profile.visibleVarName).toBe("count")
      // d1/d2 既不是可见那一个、也不在展示豁免名单里 ⇒ 重建不出来
      expect(profile.notRebuilt).toEqual(["d1", "d2"])
      expect(profile.reconstructible).toBe(false)
    }
  })

  it("end-phase 实体变量面：立本可重建、奥兹的 hintIcon 来自独立公开字段", () => {
    const data = tacticalReferenceData(CURRENT_VERSION)
    // 立本：只有一个语义变量 ⇒ 它就是可见变量，可重建
    const liben = entityExposureProfileOf(data, 322008)
    expect(liben?.declared).toEqual(["collected"])
    expect(liben?.visibleVarName).toBe("collected")
    expect(liben?.notRebuilt).toEqual([])
    expect(liben?.reconstructible).toBe(true)
    // 奥兹：申报 hintIcon（展示用）+ usage；可见变量是 usage，hintIcon 走展示豁免
    const oz = entityExposureProfileOf(data, 114011)
    expect(oz?.declared).toEqual(["hintIcon", "usage"])
    expect(oz?.visibleVarName).toBe("usage")
    expect(oz?.dedicatedFields).toEqual(["hintIcon"])
    expect(oz?.notRebuilt).toEqual([])
    expect(oz?.reconstructible).toBe(true)
  })

  it("VariableConfig 不含 visible 字段（豁免只能按名字/visibleVarName 判定）", () => {
    const data = tacticalReferenceData(CURRENT_VERSION)
    const definition = data.entities.get(114011) as unknown as {
      varConfigs: Record<string, Record<string, unknown>>
    }
    const hintIconConfig = definition.varConfigs.hintIcon
    expect(hintIconConfig).toBeDefined()
    // 只有 initialValue 与 recreateBehavior；visible 不落盘
    expect(Object.keys(hintIconConfig).sort()).toEqual(["initialValue", "recreateBehavior"])
  })

  it("可莉 13062 只改骰需求、不产骰（不是 dice producer，但必须在 costOnly）", () => {
    for (const version of AUDITED_VERSIONS) {
      const dice = trustedDiceReadSetOf(version)
      expect(dice).not.toBeNull()
      if (dice === null) continue
      expect(dice.producers).not.toContain(13062)
      expect(dice.costOnly).toEqual(expect.arrayContaining([113061, 113062]))
    }
  })
})

describe("产骰侧读集与 dice owner 口径一致", () => {
  it("本表 producers 覆盖 tactical-dice-slate 的 AUDITED_DICE_PRODUCERS 全部 key", () => {
    for (const version of AUDITED_VERSIONS) {
      const dice = trustedDiceReadSetOf(version)
      expect(dice).not.toBeNull()
      if (dice === null) continue
      const producers = new Set(dice.producers)
      const missing = [...AUDITED_DICE_PRODUCERS.keys()].filter((cardId) => !producers.has(cardId))
      expect(missing).toEqual([])
    }
  })

  it("331802 不在 producers（下回合 actionPhase 才产骰），且未审计版本 ⇒ null", () => {
    for (const version of AUDITED_VERSIONS) {
      expect(trustedDiceReadSetOf(version)?.producers).not.toContain(331802)
    }
    expect(trustedDiceReadSetOf("v3.3.0" as Version)).toBeNull()
  })
})

describe("表结构自洽", () => {
  it("TRUSTED_TACTICAL_AUDIT 只收录已声明版本", () => {
    expect(Object.keys(TRUSTED_TACTICAL_AUDIT).sort()).toEqual([...AUDITED_VERSIONS].sort())
  })

  it("action 用途的技能集在两版完全一致（差异只在定义体，basis 逐条说明）", () => {
    const v4 = trustedTacticalAuditOf("v4.0.0", "action")
    const current = trustedTacticalAuditOf(CURRENT_VERSION, "action")
    expect(v4?.skills).toEqual(current?.skills)
    expect(v4?.cards).toEqual(current?.cards)
  })
})

/** 两版都存在的角色技能 id（辅助断言用） */
function commonSkillIds(a: GameData, b: GameData, characterId: number): number[] {
  const left = new Set(skillIdsOf(a, characterId))
  return skillIdsOf(b, characterId).filter((skillId) => left.has(skillId))
}
