// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { V3SandboxCallRecord } from "../../src/runtime/plan-oneshot/cli/v3-sandbox-correction.js"
import { costReadoutOf, populationEvidenceOf, sandboxOf, singleEvolutionOf } from "./v3-multigen-report.js"

function record(accepted: boolean, code: string | null): V3SandboxCallRecord {
  return {
    seq: accepted ? 1 : 2,
    turn: 1,
    tool: "dry_run_opening",
    scenario: accepted ? "scenario-a" : "scenario-b",
    steps: [{ index: 0, ok: accepted, code }],
    accepted,
    code,
    requestedSteps: 1,
    reportedSteps: 1,
    firstFailureIndex: accepted ? null : 0,
    detailRedacted: null,
    draftDigest: "draft",
    wallMs: accepted ? 10 : 20,
  }
}

describe("V3 multigen offline report", () => {
  it("同阶段目录内 harness 与 sandbox-audit 的同一调用只计一次，accepted=false 也计 rejected", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-report-sandbox-"))
    try {
      const accepted = record(true, null)
      const rejected = { ...record(false, "protocol_rejected"), steps: [] }
      const failed = { ...record(true, "unaffordable"), seq: 3, scenario: "scenario-c", steps: [{ index: 0, ok: false, code: "unaffordable" }], firstFailureIndex: 0 }
      await writeFile(join(root, "a.harness.json"), JSON.stringify({ sandbox: { corGranted: 2, records: [accepted, failed] } }))
      // 同一场景的 wallMs 可因旁档实现不同而变化；调用身份不包含诊断时长。
      await writeFile(join(root, "sandbox-audit.json"), JSON.stringify({ records: [{ ...accepted, wallMs: 11 }, rejected] }))
      const result = await sandboxOf(root)
      expect(result).toMatchObject({
        accepted: 2,
        rejected: 1,
        corGranted: 2,
        declaredCorGranted: 2,
        records: 3,
        duplicateCopiesRemoved: 1,
        failedSteps: 1,
        recordsWithFailure: 1,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("不同轮次/算子目录的同 seq、turn、draftDigest 与载荷不误合并", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-report-sandbox-scopes-"))
    try {
      const first = join(root, "r1", "proposal")
      const second = join(root, "r2", "proposal")
      await mkdir(first, { recursive: true })
      await mkdir(second, { recursive: true })
      const same = record(true, null)
      await writeFile(join(first, "reflect.harness.json"), JSON.stringify({ sandbox: { corGranted: 1, records: [same] } }))
      await writeFile(join(second, "sandbox-audit.json"), JSON.stringify({ records: [same] }))
      const result = await sandboxOf(root)
      expect(result).toMatchObject({ accepted: 2, rejected: 0, records: 2, duplicateCopiesRemoved: 0, corGranted: 2 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("种群父代池入选与冠军采纳按来源分开统计", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-report-population-"))
    try {
      await mkdir(join(root, "history"))
      const origins = ["author", "crossover", "mutate", "metaInject"]
      for (const [index, origin] of origins.entries()) {
        await writeFile(join(root, "history", `event-0000${index + 1}.json`), JSON.stringify({ kind: "lineage", candidateId: origin, generation: index, origin, parentBehaviorIds: [] }))
      }
      await writeFile(join(root, "history", "event-00005.json"), JSON.stringify({ kind: "champion", candidateId: "crossover", generation: 1, reason: "adopted" }))
      const result = await populationEvidenceOf(root, {
        generations: [
          { generation: 0, stage: "ne", children: 1, parentPool: ["author"], adopted: false },
          { generation: 1, stage: "ne", children: 1, parentPool: ["author", "crossover"], adopted: true },
          { generation: 2, stage: "ne", children: 1, parentPool: ["mutate"], adopted: false },
          { generation: 3, stage: "me", children: 1, parentPool: ["metaInject"], adopted: false },
        ],
      })
      expect(result).toMatchObject({
        childrenByOrigin: { author: 1, crossover: 1, mutate: 1, metaInject: 1 },
        adoptedChildrenByOrigin: { author: 0, crossover: 1, mutate: 0, metaInject: 0 },
        parentPool: {
          persisted: true,
          selectionsByOrigin: { author: 2, crossover: 1, mutate: 1, metaInject: 1 },
          uniqueCandidatesByOrigin: { author: 1, crossover: 1, mutate: 1, metaInject: 1 },
        },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("transcript 请求覆盖不全时不把部分缓存用量冒充全臂估算", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-report-cost-partial-"))
    try {
      await writeFile(join(root, "a.transcript.jsonl"), JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 } }))
      const ledger = {
        config: { allowedModels: ["deepseek-flash"], pricing: { "deepseek-flash": { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 } } },
        totals: { cnySpent: 1, cnyUpperBound: 0, callsSettled: 2, callsModelMismatch: 0, callsModelUnverifiable: 0 },
        open: [],
      }
      const result = await costReadoutOf(root, ledger)
      expect(result).toMatchObject({
        requests: 1,
        ledgerSettledCalls: 2,
        requestCoverageComplete: false,
        cacheHitRate: null,
        transcriptCacheHitRate: 0.8,
        cnySettledActual: 1,
        cnyNoCacheEstimate: null,
        cnyCacheAwareEstimate: null,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("proposal-rejected 轮次记触发但不计子代产出或采纳", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-report-rejected-"))
    try {
      await mkdir(join(root, "r1"))
      await mkdir(join(root, "r2"))
      await writeFile(join(root, "r1", "gate.json"), JSON.stringify({ path: { mode: "fast" }, child: { produced: false, behaviorId: null }, gate: { decision: "keep-parent", guard: "proposal-rejected" } }))
      await writeFile(join(root, "r2", "gate.json"), JSON.stringify({ path: { mode: "slow" }, child: { behaviorId: "child" }, gate: { decision: "keep-parent", guard: "inconclusive" } }))
      const result = await singleEvolutionOf(root, 2)
      expect(result).toMatchObject({
        fast: { triggers: 1, childrenProduced: 0, adopted: 0 },
        slow: { triggers: 1, childrenProduced: 1, adopted: 0 },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("同时报告实际结算、无缓存估算与缓存分拆估算，且不把缺失分拆当作命中", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-report-cost-"))
    try {
      const usage = [
        { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40 },
        { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 50 } },
      ]
      await writeFile(join(root, "a.transcript.jsonl"), usage.map((item) => JSON.stringify({ usage: item })).join("\n"))
      const ledger = {
        config: {
          allowedModels: ["deepseek-flash"],
          pricing: { "deepseek-flash": { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 } },
        },
        totals: { cnySpent: 0.000344, cnyUpperBound: 0, callsSettled: 2, callsModelMismatch: 0, callsModelUnverifiable: 0 },
        open: [],
      }
      const result = await costReadoutOf(root, ledger)
      expect(result).toMatchObject({
        requests: 2,
        ledgerSettledCalls: 2,
        requestCoverageComplete: true,
        usageComplete: true,
        cacheBreakdownComplete: true,
        promptTokens: 200,
        completionTokens: 20,
        promptCacheHitTokens: 110,
        promptCacheMissTokens: 90,
        cacheHitRate: 0.55,
        cnySettledActual: 0.000344,
        cnyNoCacheEstimate: 0.00056,
        cnyCacheAwareEstimate: 0.000344,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
