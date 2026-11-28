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
 * opening-probe-contract — 探针产物的**schema 常量与可诊断阻塞记录**（零依赖模块）。
 *
 * 单独成文件的原因：`opening-probe.ts` 聚合读数会间接装载引擎侧模块，而编排脚本
 * （`scripts/ops/**`）只需要这几个字符串常量与一个纯构造函数。契约放这里，
 * `opening-probe.ts` 原样 re-export，消费方从轻量模块取。
 *
 * 阻塞记录不是报告：它只说明「本代没有可授权候选」，既不构成强度/健康结论，
 * 也不阻断 reflect（reflect 退回原始 evidence，仍可 local_revision / keep）。
 */

import type { OpeningSectionName } from "./opening-outcome.js"

/** 旁档判别键（`version`）；旧旁档的**缺候选内容摘要**形态仍然可读、只可展示 */
export const OPENING_PROBE_SCHEMA = "OpeningProbeV1" as const

/** 机械枚举不出候选时落的**可诊断阻塞记录**（不是报告、不是强度/健康结论） */
export const OPENING_PROBE_BLOCKED_SCHEMA = "opening-probe-blocked/1" as const

/** 阻塞记录文件名（落在 `plan:opening-probe --out` 目录根部） */
export const OPENING_PROBE_BLOCKED_FILE = "opening-probe.blocked.json" as const

/** 阻塞原因：无机械候选 / 探针本身失败 */
export type OpeningProbeBlockedReason = "no-candidate" | "failed"

/**
 * `opening-probe.blocked.json` 的落盘形态。
 *
 * 它不是「报告」：没有候选、没有端点读数、没有判定。身份字段（`planId` / `side` /
 * `seedBase` / `seeds` / `sections` / `maxCandidates`）必须与本次预注册坐标一致，
 * 消费方据此拒绝**任意 blocked 文件**冒充一次可诊断的无候选结论。
 */
export interface OpeningProbeBlockedRecord {
  schema: typeof OPENING_PROBE_BLOCKED_SCHEMA
  version: typeof OPENING_PROBE_SCHEMA
  reason: OpeningProbeBlockedReason
  /** 人类可读明细（英文，进 console 与实验账） */
  detail: string
  side: 0 | 1
  planId: string
  /** 证据 seedBase（= 探针候选臂 seed 阶梯起点；与报告同义） */
  seedBase: number
  /** 证据逐局 seeds（与报告同义，用于身份对账） */
  seeds: readonly number[]
  sections: readonly OpeningSectionName[]
  maxCandidates: number
}

/** 纯函数：无候选/失败 → 阻塞记录（调用方负责落盘；不伪造报告字段） */
export function openingProbeBlockedRecordOf(input: {
  reason: OpeningProbeBlockedReason
  detail: string
  side: 0 | 1
  planId: string
  seedBase: number
  seeds: readonly number[]
  sections: readonly OpeningSectionName[]
  maxCandidates: number
}): OpeningProbeBlockedRecord {
  return {
    schema: OPENING_PROBE_BLOCKED_SCHEMA,
    version: OPENING_PROBE_SCHEMA,
    reason: input.reason,
    detail: input.detail,
    side: input.side,
    planId: input.planId,
    seedBase: input.seedBase,
    seeds: [...input.seeds],
    sections: [...input.sections],
    maxCandidates: input.maxCandidates,
  }
}
