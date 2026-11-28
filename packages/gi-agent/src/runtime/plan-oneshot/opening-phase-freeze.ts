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
 * opening-phase-freeze — **确认期待持久冻结记录**（schema / 解析 / 比对；纯函数，哈希除外零 IO）。
 *
 * 为什么需要独立记录：确认期若只比较"当前预注册"与"当前配置"两个值，两边在看确认种子后
 * 一起改就同时变化、互相印证，等于没有冻结。本模块把冻结时点的对象写成**一次性、不可覆盖**的
 * 记录（`<outputRoot>/phase-freeze/<unit>.json`）：
 *
 * - `frozenAt`：冻结时点；
 * - `preregSha256`：**完整预注册文件字节**的 sha256（连注释/格式一起锚定）；
 * - `explorationSeeds` / `explorationSources`：冻结时从既有探索产物汇总出的**实际**种子；
 * - `candidate`：候选唯一身份。单字段候选 = `{kind, planId, section, defId}` 的规范 JSON 摘要；
 *   复合候选 = 同一身份 **加上** 冻结计划文件的 sha256 与叶级 diff 的 sha256/叶数/分类摘要。
 *
 * 确认期只读该记录：当前预注册字节、当前候选身份、当前候选计划文件与 diff、当前探索种子
 * 任何一项与记录不符即 fail-fast（在任何新对局之前）。改变候选/预注册只能新开阶段与预注册。
 */

import { createHash } from "node:crypto"
import { renameSync, rmSync, writeFileSync } from "node:fs"

/** 冻结记录 schema（改动即口径断点） */
export const OPENING_PHASE_FREEZE_SCHEMA = "opening-phase-freeze/1"

/** 单字段候选 / 复合候选（整份计划） */
export type OpeningPhaseCandidateKind = "single-field" | "composite-plan"

/** 候选唯一身份（`identitySha256` 是其余字段的规范摘要） */
export interface OpeningPhaseFrozenCandidate {
  kind: OpeningPhaseCandidateKind
  planId: string
  section: string
  defId: number
  /** 规范 JSON 摘要：{kind, planId, section, defId, frozenPlanSha256?} */
  identitySha256: string
  /** 复合候选：冻结计划文件（相对 outputRoot 或绝对；只作溯源） */
  frozenPlanFile?: string
  /** 复合候选：冻结计划文件字节 sha256 */
  frozenPlanSha256?: string
  /** 复合候选：父代 planId */
  parentPlanId?: string | null
  /** 复合候选：相对 base 的完整叶级 diff 规范 JSON 的 sha256 */
  diffSha256?: string
  /** 复合候选：叶级 diff 的叶数 */
  diffLeafCount?: number
  /** 复合候选：叶级 diff 分类摘要（opening/rules/planId/...） */
  diffSummary?: Record<string, number>
}

/** 持久冻结记录（落盘形态；一个 unit 一份，写后不覆盖） */
export interface OpeningPhaseFreezeRecord {
  schema: typeof OPENING_PHASE_FREEZE_SCHEMA
  experimentId: string
  unitId: string
  phase: "confirmation"
  /** ISO 8601 冻结时点 */
  frozenAt: string
  /** 预注册文件（相对 outputRoot 或绝对；只作溯源） */
  preregFile: string
  /** 完整预注册文件字节的 sha256 */
  preregSha256: string
  /** 冻结时汇总的**本 unit**实际探索种子（升序去重；与 prereg 声明逐项比对） */
  explorationSeeds: readonly number[]
  /** 冻结时汇总的**全实验**实际探索种子并集（任何新增都说明冻结后仍在探索） */
  explorationSeedsAll: readonly number[]
  /** 上述种子的产物来源（可读路径） */
  explorationSources: readonly string[]
  candidate: OpeningPhaseFrozenCandidate
}

/** 组装冻结记录的输入（`frozenAt` 缺省 = 调用时点） */
export interface OpeningPhaseFreezeInput {
  experimentId: string
  unitId: string
  preregFile: string
  preregSha256: string
  explorationSeeds: readonly number[]
  explorationSeedsAll: readonly number[]
  explorationSources: readonly string[]
  candidate: Omit<OpeningPhaseFrozenCandidate, "identitySha256">
  frozenAt?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

function uniqueSortedSeedsOf(seeds: readonly unknown[]): number[] {
  const out: number[] = []
  for (const seed of seeds) {
    if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0) continue
    if (!out.includes(seed)) out.push(seed)
  }
  return out.sort((a, b) => a - b)
}

function stableValueOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValueOf)
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) out[key] = stableValueOf(value[key])
    return out
  }
  return value
}

/** 纯函数：键序稳定的规范 JSON（摘要输入；不受对象字面量顺序影响） */
export function stableJsonOf(value: unknown): string {
  return JSON.stringify(stableValueOf(value))
}

/** 纯函数：候选唯一身份的 sha256（单字段不含冻结文件 sha ⇒ 与 planId/section/defId 绑定） */
export function openingPhaseCandidateIdentitySha256Of(
  candidate: Omit<OpeningPhaseFrozenCandidate, "identitySha256">,
): string {
  const frozenPlanSha256 = candidate.kind === "composite-plan"
    ? (candidate.frozenPlanSha256 ?? null)
    : null
  return createHash("sha256")
    .update(stableJsonOf({
      kind: candidate.kind,
      planId: candidate.planId,
      section: candidate.section,
      defId: candidate.defId,
      frozenPlanSha256,
    }))
    .digest("hex")
}

/** 纯函数：叶级 diff 的 sha256（逐条规范 JSON 排序后摘要 ⇒ 与遍历顺序无关、内容变化即变） */
export function openingPhasePlanDiffSha256Of(diff: readonly unknown[]): string {
  const canonical = diff.map((entry) => stableJsonOf(entry)).sort()
  return createHash("sha256").update(canonical.join("\n")).digest("hex")
}

/** 纯函数：组装冻结记录（候选身份由内容重算，调用方不能直接给 identitySha256） */
export function openingPhaseFreezeRecordOf(input: OpeningPhaseFreezeInput): OpeningPhaseFreezeRecord {
  return {
    schema: OPENING_PHASE_FREEZE_SCHEMA,
    experimentId: input.experimentId,
    unitId: input.unitId,
    phase: "confirmation",
    frozenAt: input.frozenAt ?? new Date().toISOString(),
    preregFile: input.preregFile,
    preregSha256: input.preregSha256,
    explorationSeeds: uniqueSortedSeedsOf(input.explorationSeeds),
    explorationSeedsAll: uniqueSortedSeedsOf(input.explorationSeedsAll),
    explorationSources: [...new Set(input.explorationSources)].sort(),
    candidate: {
      ...input.candidate,
      identitySha256: openingPhaseCandidateIdentitySha256Of(input.candidate),
    },
  }
}

/** 原子写的可注入依赖（单测可模拟写失败，不需要真盘故障） */
export interface OpeningPhaseFreezeWriteDeps {
  writeFileSync(path: string, data: string): void
  renameSync(from: string, to: string): void
  removeTemporaryFile(path: string): void
}

/** 默认依赖：写临时文件 + rename；失败时清理临时文件，**绝不触碰终文件** */
export function defaultOpeningPhaseFreezeWriteDeps(): OpeningPhaseFreezeWriteDeps {
  return {
    writeFileSync: (path, data) => writeFileSync(path, data, "utf-8"),
    renameSync: (from, to) => renameSync(from, to),
    removeTemporaryFile: (path) => {
      try {
        rmSync(path, { force: true })
      } catch {
        // 清理失败不掩盖原始写失败
      }
    },
  }
}

/** 临时文件路径（与终文件同目录、不同名；rename 在同一文件系统内原子生效） */
export function openingPhaseFreezeTempPathOf(finalPath: string): string {
  return `${finalPath}.tmp-${process.pid}-${Date.now()}`
}

/**
 * 原子写冻结记录：先写 `<final>.tmp-*`，成功后 `rename` 到终文件。
 *
 * 写/rename 任一步失败都清理临时文件并抛出；终文件不会出现半份内容，因此无需人工删除恢复。
 */
export function writeOpeningPhaseFreezeRecordAtomically(
  finalPath: string,
  record: OpeningPhaseFreezeRecord,
  deps: OpeningPhaseFreezeWriteDeps = defaultOpeningPhaseFreezeWriteDeps(),
): void {
  const tempPath = openingPhaseFreezeTempPathOf(finalPath)
  try {
    deps.writeFileSync(tempPath, `${JSON.stringify(record, null, 2)}
`)
    deps.renameSync(tempPath, finalPath)
  } catch (error) {
    deps.removeTemporaryFile(tempPath)
    throw error
  }
}

/** 解析冻结记录（结构 + 身份自洽；不合法的记录等于没有冻结） */
export function parseOpeningPhaseFreezeRecord(raw: unknown): {
  record: OpeningPhaseFreezeRecord | null
  errors: string[]
} {
  const errors: string[] = []
  if (!isRecord(raw)) return { record: null, errors: ["冻结记录不是 JSON 对象"] }
  if (raw.schema !== OPENING_PHASE_FREEZE_SCHEMA) {
    errors.push(`schema: 必须是 ${OPENING_PHASE_FREEZE_SCHEMA}（得到 ${String(raw.schema)}）`)
  }
  for (const key of ["experimentId", "unitId", "preregFile", "frozenAt"] as const) {
    if (!isNonEmptyString(raw[key])) errors.push(`${key}: 必须是非空字符串`)
  }
  if (raw.phase !== "confirmation") errors.push(`phase: 必须是 confirmation（得到 ${String(raw.phase)}）`)
  if (!isSha256Hex(raw.preregSha256)) errors.push("preregSha256: 必须是 64 位小写 hex")
  if (isNonEmptyString(raw.frozenAt) && Number.isNaN(Date.parse(raw.frozenAt))) {
    errors.push("frozenAt: 必须是可解析的 ISO 8601 时点")
  }
  for (const key of ["explorationSeeds", "explorationSeedsAll"] as const) {
    if (!Array.isArray(raw[key])) {
      errors.push(`${key}: 必须是整数种子数组`)
      continue
    }
    for (const seed of raw[key]) {
      if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0) {
        errors.push(`${key}: 每个元素必须是非负整数种子`)
        break
      }
    }
  }
  if (!Array.isArray(raw.explorationSources) || raw.explorationSources.some((s) => typeof s !== "string")) {
    errors.push("explorationSources: 必须是字符串数组")
  }
  const candidateRaw = raw.candidate
  let candidate: OpeningPhaseFrozenCandidate | null = null
  if (!isRecord(candidateRaw)) {
    errors.push("candidate: 必须是候选身份对象")
  } else {
    if (candidateRaw.kind !== "single-field" && candidateRaw.kind !== "composite-plan") {
      errors.push(`candidate.kind: 必须是 single-field|composite-plan（得到 ${String(candidateRaw.kind)}）`)
    }
    if (!isNonEmptyString(candidateRaw.planId)) errors.push("candidate.planId: 必须是非空字符串")
    if (!isNonEmptyString(candidateRaw.section)) errors.push("candidate.section: 必须是非空字符串")
    if (typeof candidateRaw.defId !== "number" || !Number.isInteger(candidateRaw.defId)) {
      errors.push("candidate.defId: 必须是整数角色 defId")
    }
    if (!isSha256Hex(candidateRaw.identitySha256)) errors.push("candidate.identitySha256: 必须是 64 位小写 hex")
    if (candidateRaw.kind === "composite-plan") {
      if (!isNonEmptyString(candidateRaw.frozenPlanFile)) errors.push("candidate.frozenPlanFile: 复合候选必填")
      if (!isSha256Hex(candidateRaw.frozenPlanSha256)) errors.push("candidate.frozenPlanSha256: 复合候选必须是 64 位小写 hex")
      if (!isSha256Hex(candidateRaw.diffSha256)) errors.push("candidate.diffSha256: 复合候选必须是 64 位小写 hex")
      if (typeof candidateRaw.diffLeafCount !== "number" || !Number.isInteger(candidateRaw.diffLeafCount) || candidateRaw.diffLeafCount < 0) {
        errors.push("candidate.diffLeafCount: 复合候选必须是非负整数叶数")
      }
      if (!isRecord(candidateRaw.diffSummary)) errors.push("candidate.diffSummary: 复合候选必须是分类计数对象")
      else {
        for (const [key, value] of Object.entries(candidateRaw.diffSummary)) {
          if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
            errors.push(`candidate.diffSummary.${key}: 必须是非负整数`)
          }
        }
      }
    }
    if (errors.length === 0) {
      const normalized: Omit<OpeningPhaseFrozenCandidate, "identitySha256"> = {
        kind: candidateRaw.kind as OpeningPhaseCandidateKind,
        planId: candidateRaw.planId as string,
        section: candidateRaw.section as string,
        defId: candidateRaw.defId as number,
        ...(candidateRaw.frozenPlanFile === undefined ? {} : { frozenPlanFile: candidateRaw.frozenPlanFile as string }),
        ...(candidateRaw.frozenPlanSha256 === undefined ? {} : { frozenPlanSha256: candidateRaw.frozenPlanSha256 as string }),
        ...(candidateRaw.parentPlanId === undefined ? {} : { parentPlanId: candidateRaw.parentPlanId as string | null }),
        ...(candidateRaw.diffSha256 === undefined ? {} : { diffSha256: candidateRaw.diffSha256 as string }),
        ...(candidateRaw.diffLeafCount === undefined ? {} : { diffLeafCount: candidateRaw.diffLeafCount as number }),
        ...(candidateRaw.diffSummary === undefined ? {} : { diffSummary: candidateRaw.diffSummary as Record<string, number> }),
      }
      const identity = openingPhaseCandidateIdentitySha256Of(normalized)
      if (identity !== candidateRaw.identitySha256) {
        errors.push(
          `candidate.identitySha256: 与候选内容不符（记录被改动；重算 ${identity.slice(0, 16)}… ≠ 记录 ${String(candidateRaw.identitySha256).slice(0, 16)}…）`,
        )
      } else {
        candidate = { ...normalized, identitySha256: identity }
      }
    }
  }
  if (errors.length > 0 || candidate === null) return { record: null, errors }
  return {
    record: {
      schema: OPENING_PHASE_FREEZE_SCHEMA,
      experimentId: raw.experimentId as string,
      unitId: raw.unitId as string,
      phase: "confirmation",
      frozenAt: raw.frozenAt as string,
      preregFile: raw.preregFile as string,
      preregSha256: raw.preregSha256 as string,
      explorationSeeds: uniqueSortedSeedsOf(raw.explorationSeeds as unknown[]),
      explorationSeedsAll: uniqueSortedSeedsOf(raw.explorationSeedsAll as unknown[]),
      explorationSources: (raw.explorationSources as string[]).slice(),
      candidate,
    },
    errors: [],
  }
}

/** 确认期从当前文件/配置重算出的对象（与记录逐项比对） */
export interface OpeningPhaseFreezeCurrent {
  /** 当前预注册文件字节 sha256（读不出 = null） */
  preregSha256: string | null
  /** 当前候选（按当前配置/当前候选文件重算；identitySha256 由调用方用同一定义算） */
  candidate: OpeningPhaseFrozenCandidate | null
  /** 从既有探索产物实际汇总的本 unit 探索种子 */
  explorationSeeds: readonly number[]
  /** 从既有探索产物实际汇总的全实验探索种子并集 */
  explorationSeedsAll: readonly number[]
}

/**
 * 纯函数：冻结记录 × 当前对象 → 不匹配项（空数组 = 可以开跑）。
 *
 * 记录是**唯一冻结凭据**：当前侧全部重算，任何一项与记录不同即报错；不存在"当前值之间互相比对"
 * 的路径，因此同时改 prereg 与 config 不会互相抵消。
 */
export function openingPhaseFreezeMismatchErrorsOf(
  record: OpeningPhaseFreezeRecord,
  current: OpeningPhaseFreezeCurrent,
): string[] {
  const errors: string[] = []
  if (current.preregSha256 === null) {
    errors.push(`确认期读不出当前预注册字节（冻结记录锚定 sha256 ${record.preregSha256.slice(0, 16)}…）`)
  } else if (current.preregSha256 !== record.preregSha256) {
    errors.push(
      `预注册在冻结后被改动（冻结 sha256 ${record.preregSha256.slice(0, 16)}… ≠ 当前 ${current.preregSha256.slice(0, 16)}…）：`
      + "确认期只读冻结记录；改预注册必须新开预注册，不能原地改",
    )
  }
  if (current.candidate === null) {
    errors.push("确认期读不出当前候选身份（配置/候选文件缺失）")
  } else {
    const frozen = record.candidate
    const now = current.candidate
    if (now.identitySha256 !== frozen.identitySha256) {
      errors.push(
        `候选身份在冻结后被改动（冻结 ${frozen.identitySha256.slice(0, 16)}… ≠ 当前 ${now.identitySha256.slice(0, 16)}…）：`
        + "确认期不得回头改候选；改候选必须新开预注册（同时改 prereg 与 config 也一样拒绝）",
      )
    }
    if (frozen.kind !== now.kind) {
      errors.push(`候选类型在冻结后被改动（冻结 ${frozen.kind} ≠ 当前 ${now.kind}）`)
    }
    if (frozen.kind === "composite-plan") {
      if (frozen.frozenPlanSha256 !== now.frozenPlanSha256) {
        errors.push(
          `候选计划文件在冻结后被改动（冻结 sha256 ${String(frozen.frozenPlanSha256).slice(0, 16)}… ≠ 当前 ${String(now.frozenPlanSha256).slice(0, 16)}…）`,
        )
      }
      if (frozen.diffSha256 !== now.diffSha256) {
        errors.push(
          `候选计划与 base 的叶级 diff 在冻结后被改动（冻结 ${String(frozen.diffSha256).slice(0, 16)}… ≠ 当前 ${String(now.diffSha256).slice(0, 16)}…）`,
        )
      }
      if (frozen.diffLeafCount !== now.diffLeafCount) {
        errors.push(`候选计划 diff 叶数在冻结后被改动（冻结 ${String(frozen.diffLeafCount)} ≠ 当前 ${String(now.diffLeafCount)}）`)
      }
    }
  }
  const ensureSeedSetMatches = (label: string, frozenSeeds: readonly number[], nowSeedsRaw: readonly number[]): void => {
    const nowSeeds = uniqueSortedSeedsOf(nowSeedsRaw)
    const addedAfterFreeze = nowSeeds.filter((seed) => !frozenSeeds.includes(seed))
    if (addedAfterFreeze.length > 0) {
      const shown = addedAfterFreeze.slice(0, 8).join(",")
      errors.push(
        `${label}：冻结后仍有探索运行（新增实际种子 ${shown}${addedAfterFreeze.length > 8 ? `…（共 ${addedAfterFreeze.length} 个）` : ""}）：`
        + "冻结记录必须早于确认运行，且不得在冻结后继续探索",
      )
    }
    const missingNow = frozenSeeds.filter((seed) => !nowSeeds.includes(seed))
    if (missingNow.length > 0) {
      const shown = missingNow.slice(0, 8).join(",")
      errors.push(`${label}：既有探索产物缺少冻结记录里的种子（${shown}）：产物被移走/改写，确认期无法复核探索范围`)
    }
  }
  ensureSeedSetMatches("本 unit 探索种子", record.explorationSeeds, current.explorationSeeds)
  ensureSeedSetMatches("全实验探索种子", record.explorationSeedsAll, current.explorationSeedsAll)
  return errors
}
