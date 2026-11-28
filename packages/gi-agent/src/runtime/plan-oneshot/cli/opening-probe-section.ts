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
 * opening-probe-section — reflect 首轮 user 消息的 `# Opening probe` 注入段
 * （设计 = `OPENING-EVIDENCE-DESIGN.md` §3.3 L2）。
 *
 * 形态与既有旁档注入同构（先例 = `# Intent mesh` / `# Anchor assertion checks`）：
 * - **无旁档 ⇒ 不注入**（旧路径逐字节不变）；
 * - 旁档存在但读不出/版本不符 ⇒ **一行英文降级说明**，不阻断 reflect
 *   （loader 的中文原文只进 `error` 字段 = console 与程序化消费，**不进段文本**）；
 * - 段行**单一来源** = `opening-probe.ts` 的 `openingProbeLines`（与 `plan:opening-probe`
 *   的 `report.md` 逐字段同源）⇒ 段 ≡ CLI 报告。
 *
 * 位置：紧随 `# Intent mesh`，在 `# Anchor assertion checks` 之前（纯机械、占 prompt 预算、
 * 不占模块预算）。**portfolio 模式默认按 `# Anchor assertion checks` 的先例跳过**（opening
 * 旁档是单树产物；分层 portfolio 的 opening 归属 Single 层）。
 *
 * 2026-10-27（路线级反思批，路线级审计的消费侧最小接线）：`--route-audit on` 时 portfolio
 * **也**装载本段，但每组带**生效层**期望（`OpeningProbeLayerExpectation`）——旁档的
 * `planId` 必须与该组路由生效层（D2：single 路由组 = 该 Single 层，general-only 组 =
 * General）的当前 `planId` **完全一致**才可注入；错层/不匹配 ⇒ 该组只显示一行英文
 * 降级说明，**候选不得进入 route-audit 的证据集合**（禁止拿 General 报告冒充 Single 对照，
 * 也禁止拿旧代报告当本代对照）。缺文件 ⇒ 不注入；坏 JSON/version ⇒ 沿用既有降级。
 *
 * **单树同样做 planId 新鲜度校验**（现行口径，并非只在 route-audit on 时生效）：装载时
 * 传入本轮 `plan.planId`，报告 `planId` 不一致（错代 / 错树，或 raw evidence 里遗留的旧
 * 旁档）⇒ 该组只落一行英文降级说明、不注入候选。因此 `--route-audit off` 的旧实验在
 * 复用 raw evidence 时，旧错代旁档从「照常注入」变为「降级一行」——这是有意的口径断点：
 * 旧旁档描述的不是本轮这棵树。只有无旁档 ⇒ 段为空串（旧路径逐字节不变）。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { openingProbeLines, type OpeningProbeReport } from "../opening-probe.js"

/** 段首行（口径自描述；与 report.md 头部护栏同一句话） */
const SECTION_HEADER = "# Opening probe (mechanical; same-seed paired mechanism endpoints for the opening section, plus the single-cohort outcome profile. A mechanism endpoint is a PROXY for the mechanism's direct consequence and is NEVER a strength verdict — strength stays with plan:gate / plan:arena. The candidate flip gate decides attributability; the discipline line at the end reports how many endpoints were tested and the adjusted threshold)"

/**
 * portfolio 的**生效层**期望（route-audit on 才传）。
 * 生效层 = D2 的 `openingLayerPlanOf` 判据：组路由到 `single:<label>` ⇒ 该 Single 层，
 * 否则 General 层。
 */
export interface OpeningProbeLayerExpectation {
  /** `general` 或 `single:<label>` */
  layer: string
  /** 该层**当前**（本轮装载的）planId：报告 planId 必须完全一致 */
  planId: string
}

/** 一个证据 run 目录的 opening-probe 旁档装载结果 */
export interface OpeningProbeGroup {
  label: string
  /** 旁档读到了（合法）⇒ 报告对象 */
  report: OpeningProbeReport | null
  /** 该 run 目录**没有**旁档（正常形态：不注入，不降级） */
  absent: boolean
  /** 装载失败原文（中文诊断；只进 console，不进段文本） */
  error?: string
  /** 装载失败的英文归类原因（进段文本） */
  degradedReason?: string
  /** portfolio 生效层（route-audit on 且传了 layer 期望时才有） */
  layer?: string
  /** 期望层与报告 planId 不匹配（该组报告被拒绝，候选不得进证据集合） */
  layerMismatch?: { expected: string; expectedPlanId: string; actualPlanId: string }
  /** 单树：报告 planId 与本轮计划不一致（错代 / 错树 ⇒ 该组报告被拒） */
  planIdMismatch?: { expectedPlanId: string; actualPlanId: string }
}

/** 旁档文件名（与 batch-runner 的归档命名一致） */
export function openingProbeSidecarNameOf(side: 0 | 1): string {
  return `plan.side${side}.opening-probe.json`
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/** 纯函数：JSON → 报告（判别键 = version；宽松读取，缺失的读数按既有渲染退化） */
export function parseOpeningProbeSidecar(raw: unknown): OpeningProbeReport {
  if (!isRecord(raw)) throw new Error("旁档根节点不是对象")
  if (raw.version !== "OpeningProbeV1") {
    throw new Error(`旁档 version=${String(raw.version)}（期望 OpeningProbeV1）`)
  }
  if (!isRecord(raw.baseline) || !isRecord(raw.baseline.profile)) {
    throw new Error("旁档缺 baseline.profile")
  }
  if (!Array.isArray(raw.candidates)) throw new Error("旁档缺 candidates 数组")
  if (!Array.isArray(raw.baseline.coverage)) raw.baseline.coverage = []
  if (!Array.isArray(raw.warnings)) raw.warnings = []
  if (!Array.isArray(raw.seeds)) raw.seeds = []
  if (!Array.isArray(raw.sections)) raw.sections = []
  if (!Array.isArray(raw.guards)) raw.guards = []
  return raw as unknown as OpeningProbeReport
}

/**
 * 逐组读本侧证据 run 目录的 `plan.side<N>.opening-probe.json`（**只读**）。
 *
 * **层级 planId 闸（与 portfolio 同语义）**：`layer`（portfolio 生效层）或 `planId`
 * （单树本轮计划）任一给定时，报告的 `planId` 必须完全一致；否则该组报告被拒、只落
 * 降级行、**候选不得进入 route-audit 证据集合**——raw evidence 里的旧代/错树 sidecar
 * 不得借壳。
 */
export async function loadOpeningProbeGroups(
  groups: readonly { label: string; dir: string; layer?: OpeningProbeLayerExpectation; planId?: string }[],
  side: 0 | 1,
): Promise<OpeningProbeGroup[]> {
  const name = openingProbeSidecarNameOf(side)
  const out: OpeningProbeGroup[] = []
  for (const g of groups) {
    const path = join(g.dir, name)
    const base = {
      ...(g.layer !== undefined ? { layer: g.layer.layer } : {}),
    }
    let text: string
    try {
      text = await readFile(path, "utf-8")
    } catch {
      out.push({ label: g.label, report: null, absent: true, ...base })
      continue
    }
    try {
      const report = parseOpeningProbeSidecar(JSON.parse(text) as unknown)
      // 生效层闸（portfolio route-audit）：planId 必须完全一致，否则该组报告被拒、只降级。
      if (g.layer !== undefined && report.planId !== g.layer.planId) {
        out.push({
          label: g.label,
          report: null,
          absent: false,
          ...base,
          layerMismatch: { expected: g.layer.layer, expectedPlanId: g.layer.planId, actualPlanId: String(report.planId) },
          degradedReason: `${name} reports planId ${String(report.planId)}, but the effective opening layer of this group is ${g.layer.layer} (planId ${g.layer.planId}) — the report is not this layer's opening probe and its candidates are excluded`,
        })
        continue
      }
      // 单树闸：报告必须属于**本轮**这棵树（错代 / 错树 sidecar 一律不注入、不可引用）。
      if (g.layer === undefined && g.planId !== undefined && report.planId !== g.planId) {
        out.push({
          label: g.label,
          report: null,
          absent: false,
          ...base,
          planIdMismatch: { expectedPlanId: g.planId, actualPlanId: String(report.planId) },
          degradedReason: `${name} reports planId ${String(report.planId)}, but this round's plan is planId ${g.planId} — the report belongs to another tree/generation and its candidates are excluded`,
        })
        continue
      }
      out.push({ label: g.label, report, absent: false, ...base })
    } catch (e) {
      out.push({
        label: g.label,
        report: null,
        absent: false,
        ...base,
        error: e instanceof Error ? e.message : String(e),
        degradedReason: `${name} exists but could not be read as an OpeningProbeV1 sidecar`,
      })
    }
  }
  return out
}

/**
 * 纯函数：旁档组 → `# Opening probe` 段文本（首轮 user 消息注入；无 IO）。
 * 全部组都**无旁档** ⇒ 返回空串（调用侧不注入 ⇒ 旧路径逐字节不变）。
 * 单组 = 无组头；多组 = 逐组 `## Opponent group: <label>`（与 Intent mesh 同形）。
 *
 * `layer` 字段只在 portfolio route-audit 的装载里出现：合法组在组头下多一行
 * `Effective layer: <layer>`（读侧据此知道该报告属于哪一层），错层组只落降级行。
 */
export function formatOpeningProbeSection(groups: readonly OpeningProbeGroup[]): string {
  const present = groups.filter((g) => g.report !== null || !g.absent)
  if (present.length === 0) return ""
  const multi = present.length > 1
  const body: string[] = []
  for (const g of present) {
    if (multi) body.push(`## Opponent group: ${g.label}`, "")
    if (g.report === null) {
      body.push(`opening-probe sidecar skipped: ${g.degradedReason ?? "the sidecar could not be read as an OpeningProbeV1 report"}`)
    } else {
      if (g.layer !== undefined) body.push(`Effective layer: ${g.layer}`)
      body.push(...openingProbeLines(g.report))
    }
    body.push("")
  }
  return [SECTION_HEADER, "", ...body.slice(0, -1)].join("\n")
}

/** 段内候选数（console 日志用） */
export function countOpeningProbeCandidates(groups: readonly OpeningProbeGroup[]): number {
  return groups.reduce((s, g) => s + (g.report?.candidates.length ?? 0), 0)
}

/** 段内 `mechanism-shift` / `mechanism-flag` 候选数（console 日志用） */
export function countOpeningProbeFlags(groups: readonly OpeningProbeGroup[]): number {
  return groups.reduce(
    (s, g) => s + (g.report?.candidates.filter((c) => c.verdict === "mechanism-shift" || c.verdict === "mechanism-flag").length ?? 0),
    0,
  )
}

/** 段内装载失败组数（console 日志用） */
export function countDegradedOpeningProbeGroups(groups: readonly OpeningProbeGroup[]): number {
  return groups.filter((g) => g.report === null && !g.absent).length
}
