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
 * 计划身份（P0-3 / P2-8 的身份面）。
 *
 * 背景（实测）：批次臂目录 `output/mixed-batch-drift-t38/arm-c806d796ef42/` 的名字来自
 * **side1** 计划的 `planId`（`c806d796ef42`），而该臂 **side0** 的计划是
 * `plan.side0.json` 里的 `2e9c81967922`（`parentPlanId = 3828fb6a6ec1`）。
 * 于是"p0 侧驱动为离线计划 c806d796ef42"是一句**错误归属**：它把臂名（= side1 的
 * planId）当成了 side0 的 planId。本模块把这条判据固化成可执行检查：
 *
 * 1. `armId` 与 `planId` 是不同概念，`planId === armId` 直接报错；
 * 2. 每侧计划必须与"同名计划的另一侧"登记一致（`plan.side<N>.json` 的 `planId`）；
 * 3. 任何把 `c806d796ef42` 挂在 side 0 上的声明/记录/备注都报错。
 *
 * 只做身份判定，不读计划规则内容，也不改写任何证据。
 */

import type { Finding, PlanIdentity } from "./schema.js"

/** 一条臂的两侧计划登记（可由 `plan.side<N>.json` 直接填） */
export interface ArmPlanEntry {
  path: string
  planId: string
  parentPlanId: string | null
  deckCode: string | null
  declaredOpponent: string | null
}

export interface ArmPlans {
  armId: string
  armDir: string
  source: string
  side0: ArmPlanEntry
  side1: ArmPlanEntry
}

/** 计划身份的最小输入（驱动侧可只填这些） */
export interface PlanIdentityInput {
  side: 0 | 1
  /** 计划文件路径（相对 `packages/gi-agent`，POSIX 分隔符） */
  path: string
  planId: string | null
  parentPlanId: string | null
  /** `arm-<id>` 目录 id；调用侧可从 `path` 解析 */
  armId?: string | null
  armDir?: string | null
  source?: string
  declaredOpponent?: string | null
}

/** 路径里的臂目录：`.../arm-<id>/plan.side<N>.json` → `{ armId, armDir }` */
export function parseArmPath(relPath: string): { armId: string | null; armDir: string | null } {
  const norm = relPath.replace(/\\/g, "/")
  const m = /(^|\/)(arm-[A-Za-z0-9]+)(\/|$)/.exec(norm)
  if (!m) return { armId: null, armDir: null }
  const armDirName = m[2]
  const at = norm.indexOf(armDirName)
  const armDir = norm.slice(0, at + armDirName.length)
  return { armId: armDirName.slice("arm-".length), armDir }
}

/** 计划路径里的批次来源（`output/<batch>/arm-<id>` → `<batch>/arm-<id>`） */
export function planSourceOf(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/")
  const at = norm.indexOf("output/")
  if (at < 0) return "ad-hoc"
  const parts = norm.slice(at + "output/".length).split("/")
  parts.pop()
  return parts.join("/") || "ad-hoc"
}

/** 由计划文件内容 + 路径构造 {@link PlanIdentity}（`identityFindings` 由 {@link checkPlanIdentity} 填） */
export function planIdentityOf(input: PlanIdentityInput): PlanIdentity {
  const fromPath = parseArmPath(input.path)
  return {
    path: input.path.replace(/\\/g, "/"),
    planId: input.planId,
    parentPlanId: input.parentPlanId,
    armId: input.armId !== undefined ? input.armId : fromPath.armId,
    armDir: input.armDir !== undefined ? input.armDir : fromPath.armDir,
    side: input.side,
    source: input.source ?? planSourceOf(input.path),
    declaredOpponent: input.declaredOpponent ?? null,
    identityChecked: true,
    identityFindings: [],
  }
}

/** 从 `plan.side0.json` / `plan.side1.json` 的解析结果构造两侧登记 */
export function armPlansOf(
  armDir: string,
  side0: Omit<ArmPlanEntry, "path"> & { path?: string },
  side1: Omit<ArmPlanEntry, "path"> & { path?: string },
): ArmPlans {
  const armId = parseArmPath(armDir).armId ?? armDir
  const norm = armDir.replace(/\\/g, "/").replace(/\/$/, "")
  return {
    armId,
    armDir: norm,
    source: planSourceOf(`${norm}/plan.side0.json`),
    side0: { ...side0, path: side0.path ?? `${norm}/plan.side0.json` },
    side1: { ...side1, path: side1.path ?? `${norm}/plan.side1.json` },
  }
}

/** 该臂里某一侧的计划登记 */
export function armEntryFor(arm: ArmPlans, side: 0 | 1): ArmPlanEntry {
  return side === 0 ? arm.side0 : arm.side1
}

/**
 * 身份检查。返回空数组 = 通过。**没有登记也能查**（只查自洽性）；有登记时额外查
 * "这一侧的计划 id 是否是另一个侧的那个"（P2-8 的错误归属形态）。
 */
export function checkPlanIdentity(identity: PlanIdentity, registry?: readonly ArmPlans[]): Finding[] {
  const out: Finding[] = []
  const push = (code: string, field: string, message: string, severity: Finding["severity"] = "error") =>
    out.push({ code, severity, field, message })

  if (!identity.planId) {
    push("identity-plan-id-missing", "plan.planId", "计划身份缺 planId：无法与任何 trace/标注记录对齐")
  }
  // 臂名与 planId 同名**本身**不是错误：本批次的臂名就是从 side1 的 planId 生成的，
  // side1 因此必然 `planId === armId`。错误只会出现在把臂名当成 **side0** 身份时——
  // side0 的计划身份只能来自 `plan.side0.json`（P2-8 的错误归属形态）。
  if (identity.planId && identity.armId && identity.planId === identity.armId) {
    if (identity.side === 0) {
      push(
        "identity-arm-id-as-plan-id",
        "plan.planId",
        `side0 的计划身份填了臂名 ${identity.armId}：armId 来自目录 arm-<id>（等于该臂 side1 计划的 planId），不能当 side0 的 planId`,
      )
    } else {
      push(
        "identity-plan-id-equals-arm-id",
        "plan.planId",
        `side1 的 planId 与臂名同为 ${identity.armId}：这是本批次的命名来源，记录时不得反推为 side0 的身份`,
        "warning",
      )
    }
  }

  const arm = registry?.find((a) => a.armId === identity.armId)
  if (registry && registry.length > 0) {
    if (!identity.armId) {
      push("identity-arm-unregistered", "plan.armId", "计划不在已登记的批次臂目录下，无法核对两侧身份", "warning")
    } else if (!arm) {
      push("identity-arm-unregistered", "plan.armId", `臂 ${identity.armId} 不在身份登记表里`, "warning")
    } else {
      const expected = armEntryFor(arm, identity.side)
      const other = armEntryFor(arm, identity.side === 0 ? 1 : 0)
      if (identity.planId && identity.planId !== expected.planId) {
        const otherSide = identity.side === 0 ? "side1" : "side0"
        const hint = identity.planId === other.planId
          ? `（${identity.planId} 是该臂 ${otherSide} 计划的 planId——这是臂名/另一侧身份，不是本侧身份）`
          : `（登记表里本侧是 ${expected.planId}）`
        push(
          "identity-side-plan-mismatch",
          "plan.planId",
          `side${identity.side} 的计划身份是 ${identity.planId}，与 plan.side${identity.side}.json 的 ${expected.planId} 不一致${hint}`,
        )
      }
      if (identity.planId && identity.planId === other.planId) {
        push(
          "identity-other-side-plan-id",
          "plan.planId",
          `side${identity.side} 使用了另一侧计划的 planId ${identity.planId}`,
        )
      }
      if (identity.parentPlanId && expected.parentPlanId && identity.parentPlanId !== expected.parentPlanId) {
        push(
          "identity-parent-mismatch",
          "plan.parentPlanId",
          `parentPlanId ${identity.parentPlanId} 与登记值 ${expected.parentPlanId} 不一致`,
          "warning",
        )
      }
      if (identity.armDir && identity.armDir !== arm.armDir) {
        push("identity-arm-dir-mismatch", "plan.armDir", `armDir ${identity.armDir} 与登记值 ${arm.armDir} 不一致`)
      }
      if (identity.path && identity.path !== expected.path) {
        push("identity-plan-path-mismatch", "plan.path", `计划路径 ${identity.path} 与登记值 ${expected.path} 不一致`)
      }
    }
  }
  return out
}

/**
 * 把检查结果写回身份对象。`identityFindings` **只收 error**：warning（例如 side1 的
 * planId 与臂名同名）不构成身份违约，重复塞进这个字段会让下游把它误判成错误。
 */
export function withIdentityFindings(identity: PlanIdentity, findings: readonly Finding[]): PlanIdentity {
  return {
    ...identity,
    identityFindings: findings.filter((f) => f.severity === "error").map((f) => `${f.code}: ${f.message}`),
  }
}

/** 已有身份登记里，某一侧的全部合法 planId */
export function knownPlanIdsForSide(registry: readonly ArmPlans[], side: 0 | 1): string[] {
  return [...new Set(registry.map((a) => armEntryFor(a, side).planId))]
}

/**
 * 自由文本里的错误归属检查（P2-8 的 `game_result.note` 形态）。
 *
 * 判据：句子把某个 id（planId 或臂名）归给**哪一侧**，然后看该侧是否本来就拥有它。
 * 归属主语从句子里的 `p0` / `p1` / `side 0` / `side 1` 读；句子没有主语时退回
 * `side` 参数（记录自己的 side / humanSide）。
 *
 * 于是"p0 侧驱动为离线计划 c806d796ef42"这句话，即使是写在 `humanSide=1` 的
 * `game_result` 行里，也照样报错——因为主语是 p0，而该 id 属于 side1。
 */
export function checkClaimedPlanIds(
  text: string,
  side: 0 | 1,
  registry: readonly ArmPlans[],
): Finding[] {
  const out: Finding[] = []
  const seen = new Set<string>()
  const ids = new Set<string>()
  for (const arm of registry) {
    ids.add(arm.armId)
    ids.add(arm.side0.planId)
    ids.add(arm.side1.planId)
  }
  const armNames = new Set(registry.map((a) => a.armId))
  const legal: Record<0 | 1, Set<string>> = {
    0: new Set(knownPlanIdsForSide(registry, 0)),
    1: new Set(knownPlanIdsForSide(registry, 1)),
  }
  // 按句切：归属主语的作用域是句子，不是整段
  const sentences = text.split(/[。；;\n]/)
  for (const sentence of sentences) {
    const hits = [...ids].filter((id) => id && sentence.includes(id))
    if (hits.length === 0) continue
    const claimedSide: 0 | 1 = /(p0|side\s*0|side0)/i.test(sentence) ? 0
      : /(p1|side\s*1|side1)/i.test(sentence) ? 1
      : side
    for (const id of hits) {
      if (legal[claimedSide].has(id)) continue
      const key = `${id}:${claimedSide}`
      if (seen.has(key)) continue
      seen.add(key)
      const kind = armNames.has(id) ? "臂名（armId）" : "另一侧计划的 planId"
      out.push({
        code: "identity-side-claimed-other-plan",
        severity: "error",
        field: "text",
        message: `文字把 ${id} 归给 side${claimedSide}：该 id 是${kind}，不能当作 side${claimedSide} 的计划身份`,
      })
    }
  }
  return out
}
