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
 * accepted-patchset — **原子提交被接受时的独立留痕**（P1-7 复核 2）。
 *
 * 问题：accepted 的 patchSet / candidatePlanBinding 原先只写进最终
 * `reflect.reflection.json`。turn-cap salvage（轮次耗尽）路径同样会写 reflection，但改写的是
 * 本次运行**最终**的结果块；一旦模型在 exact-package 提交后没有交出 final，落盘的 reflection
 * 里就没有 accepted patchSet 的可靠记录（或与 salvage 结果混淆）。而"接受了哪个原子提交"
 * 是事后审计的核心事实，不能依赖模型的收尾动作。
 *
 * 因此：`atomicSet` 成功推进工作树的那一刻，立即写一份**独立 sidecar**：
 * `patchSetId`、merged planId、basePlanId、目标层、`useCandidateOps` / `candidateOpsSha256`、
 * 审计整包绑定（`candidatePlanBinding`）与本次运行全部 accepted 原子提交记录。
 *
 * 与其它产物的关系：
 * - **独立文件、独立写入**：不经过 plan-landing 的收尾，不受 salvage 重写影响；
 * - 最终 reflection 的 `patchSetId` / `patchSets` 仍照旧写（两者并存，内容同源）；
 * - 写入用「临时文件 + rename」，读侧不会看到半截 JSON。
 *
 * 纯函数 + 一个原子写入函数；路径约定见 `acceptedPatchSetPathFor`。
 */

import { mkdir, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { AtomicPatchSetRecord } from "../plan-patch.js"

/** sidecar schema 标识（读侧据此判别形态；旧产物无该文件 ⇒ 按未记录） */
export const ACCEPTED_PATCHSET_SCHEMA = "AcceptedPatchSetV1"

/** sidecar 文件名（portfolio 落 --out 目录内；单树落 `<out>.accepted-patchset.json`） */
export const ACCEPTED_PATCHSET_FILE_NAME = "accepted-patchset.json"

/** 审计整包绑定在 sidecar 里的最小投影（字段与 route-audit 的 candidatePlanBinding 同形） */
export interface AcceptedPatchSetBinding {
  sha256: string
  planId: string
  parentPlanId: string | null
  diffSummary: Readonly<Record<string, number>>
  opsSha256?: string
  predictions?: unknown
}

/** accepted patchset sidecar 的落盘形态 */
export interface AcceptedPatchSetSidecar {
  schema: typeof ACCEPTED_PATCHSET_SCHEMA
  /** 最近一次 accepted 原子提交的 id（内容寻址） */
  patchSetId: string
  /** 最近一次 accepted 提交合并后的内容寻址 planId（= 受测候选 planId） */
  planId: string
  /** 被替换计划的 planId（同 record） */
  basePlanId: string
  /** portfolio 下该次提交的目标层；单树缺省 */
  layer?: string
  /** 是否使用服务端候选 payload 模式 */
  useCandidateOps?: boolean
  /** 候选 payload 的 canonical ops 摘要（useCandidateOps 时） */
  candidateOpsSha256?: string
  /** 审计整包绑定（缺省 = 本轮无 candidatePlanBinding） */
  candidatePlanBinding?: AcceptedPatchSetBinding
  /** 本次运行全部 accepted 原子提交记录（按发生顺序） */
  patchSets: AtomicPatchSetRecord[]
}

/** 纯函数：sidecar 路径（portfolio：目录内固定名；单树：主产物旁边的点式 sidecar） */
export function acceptedPatchSetPathFor(out: string, portfolio: boolean): string {
  return portfolio ? join(out, ACCEPTED_PATCHSET_FILE_NAME) : `${out}.accepted-patchset.json`
}

/** 纯函数：accepted 记录 + 绑定 → sidecar 载荷（最近一次记录放顶层，全部记录放 patchSets） */
export function acceptedPatchSetSidecarOf(input: {
  records: readonly AtomicPatchSetRecord[]
  binding?: AcceptedPatchSetBinding
}): AcceptedPatchSetSidecar {
  if (input.records.length === 0) {
    throw new Error("acceptedPatchSetSidecarOf requires at least one accepted atomic patch set")
  }
  const latest = input.records[input.records.length - 1] as AtomicPatchSetRecord
  return {
    schema: ACCEPTED_PATCHSET_SCHEMA,
    patchSetId: latest.patchSetId,
    planId: latest.planId,
    basePlanId: latest.basePlanId,
    ...(latest.layer !== undefined ? { layer: latest.layer } : {}),
    ...(latest.useCandidateOps !== undefined ? { useCandidateOps: latest.useCandidateOps } : {}),
    ...(latest.candidateOpsSha256 !== undefined ? { candidateOpsSha256: latest.candidateOpsSha256 } : {}),
    ...(input.binding !== undefined ? { candidatePlanBinding: structuredClone(input.binding) } : {}),
    patchSets: input.records.map((record) => structuredClone(record)),
  }
}

/**
 * 原子写入 sidecar（临时文件 + rename）：写一半被杀也不会留下可读的半截 JSON；
 * 同一路径重复写 = 用最新完整内容替换（不追加、不合并——载荷本身已含全部记录）。
 */
export async function writeAcceptedPatchSetSidecar(path: string, sidecar: AcceptedPatchSetSidecar): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  await writeFile(tmp, `${JSON.stringify(sidecar, null, 2)}\n`, "utf-8")
  await rename(tmp, path)
}
