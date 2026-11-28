// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import type { BranchQScanV1 } from "./branch-q-scan.js"
import {
  branchQScanLines,
  countBranchQScanBlunders,
  countBranchQScanPoints,
  countDegradedBranchQScanGroups,
  formatBranchQScanSection,
  parseBranchQScanSidecar,
  type BranchQScanGroup,
} from "./branch-q-scan-section.js"

function fakeScan(overrides: Partial<BranchQScanV1> = {}): BranchQScanV1 {
  return {
    schema_version: "branch_q_scan.v1",
    game_id: "game-0001",
    run_dir: "out/attribution-testdata/game-0001",
    generated_at: "2026-09-26T00:00:00.000Z",
    ref_policy: "baseline-policy",
    paired_seed_set: "branch-q-v2",
    k_min: 16,
    k_max: 64,
    tau: 0.05,
    max_candidates: 4,
    min_legal: 2,
    batch_size: 8,
    prune_config: {
      require_top2_divergence: true,
      score_gap_max: 1.0,
      include_actual_mismatch: false,
    },
    budget_ms: null,
    dry_run: false,
    decision_points_total: 60,
    tested: 31,
    verdict_counts: { blunder: 1, ok: 20, best: 8, unknown: 2 },
    skipped_reasons: { "too-few-legal": 8, "score-gap-too-wide": 18 },
    points: [],
    blunders: [
      {
        entry_index: 22,
        round: 1,
        actor: 1,
        regret: 0.4375,
        regret_ci95: [0.125, 0.75],
        regret_ci95_method: "paired-bootstrap",
        actual_action_index: 3,
        best_action_index: 6,
        best_action_key: "tuning#333003",
        actual_action_key: "playCard#333003",
        k_used: 16,
        candidates_truncated: true,
      },
    ],
    budget: {
      rollouts_used: 496,
      rollouts_if_fixed_k_max: 1984,
      saved_ratio: 0.75,
      rollouts_if_fixed_k_min: 496,
    },
    anchors: null,
    elapsed_ms: 600000,
    cpu_ms: 500000,
    warnings: [],
    ...overrides,
  }
}

const present = (scan: BranchQScanV1, label = "deck-a"): BranchQScanGroup => ({
  label,
  scan,
  absent: false,
})

describe("parseBranchQScanSidecar", () => {
  it("判别键不符 ⇒ 抛错", () => {
    expect(() => parseBranchQScanSidecar({ schema_version: "other" })).toThrow(/schema_version/)
    expect(() => parseBranchQScanSidecar(null)).toThrow()
  })
  it("缺 points ⇒ 抛错；可选键缺失按默认补齐（宽松读取）", () => {
    expect(() => parseBranchQScanSidecar({ schema_version: "branch_q_scan.v1" })).toThrow(/points/)
    const scan = parseBranchQScanSidecar({
      schema_version: "branch_q_scan.v1",
      points: [],
    })
    expect(scan.blunders).toEqual([])
    expect(scan.dry_run).toBeUndefined()
  })
  it("合法旁档原样返回", () => {
    const scan = parseBranchQScanSidecar(fakeScan())
    expect(scan.tested).toBe(31)
    expect(scan.paired_seed_set).toBe("branch-q-v2")
  })
})

describe("formatBranchQScanSection", () => {
  it("全部组无旁档 ⇒ 空串（旧路径 prompt 逐字节不变）", () => {
    expect(formatBranchQScanSection([{ label: "a", scan: null, absent: true }])).toBe("")
    expect(formatBranchQScanSection([])).toBe("")
  })

  it("单组：口径头 + 读数行 + blunder 表（措辞不含 oracle/nn）", () => {
    const text = formatBranchQScanSection([present(fakeScan())])
    expect(text.startsWith("# Branch-Q scan")).toBe(true)
    expect(text).toMatch(/NOT a strength verdict/)
    expect(text).toMatch(/n\/a/)
    expect(text).toMatch(/seed-set=branch-q-v2/)
    expect(text).toMatch(/ref-policy=baseline-policy/)
    expect(text).toMatch(/K=16->64/)
    expect(text).toMatch(/scope: 31\/60 decision points tested/)
    expect(text).toMatch(/\| #22 \| 1 \| 1 \| playCard#333003 \| tuning#333003 \| 43\.8pp \| \[12\.5pp, 75\.0pp\] \| 16 \| true \(regret=LOWER BOUND\) \|/)
    // engine-only 无泄漏审计：段文本不得出现该词
    expect(text).not.toMatch(/oracle/i)
    expect(text).not.toMatch(/\bnn\b/i)
    // prompt 英文纪律：段文本不得含 CJK（中文诊断只进 console / JSON）
    expect(text).not.toMatch(/\u4e00-\u9fff/)
  })

  it("无 blunder ⇒ 一行 none 说明（不空表）", () => {
    const text = formatBranchQScanSection([present(fakeScan({ blunders: [] }))])
    expect(text).toMatch(/blunders: none/)
    expect(text).not.toMatch(/\| entry \|/)
  })

  it("加载失败（有旁档读不出）⇒ 一行降级说明，不阻断", () => {
    const groups: BranchQScanGroup[] = [
      {
        label: "deck-a",
        scan: null,
        absent: false,
        error: "旁档 schema_version=other（期望 branch_q_scan.v1）",
        degradedReason: "branch-q-scan/branch-q-scan.json exists but could not be read as a branch_q_scan.v1 report",
      },
    ]
    const text = formatBranchQScanSection(groups)
    expect(text).toMatch(/sidecar skipped:/)
    expect(text).toMatch(/could not be read/)
    // 中文诊断只进 console，不进段文本
    expect(text).not.toMatch(/旁档/)
    // 混合形态（一组降级 + 一组正常）不把正常组也降级
    const mixed = formatBranchQScanSection([...groups, present(fakeScan(), "deck-b")])
    expect(mixed).toMatch(/## Opponent group: deck-a/)
    expect(mixed).toMatch(/## Opponent group: deck-b/)
    expect(mixed).toMatch(/sidecar skipped:/)
    expect(mixed).toMatch(/seed-set=branch-q-v2/)
  })

  it("中文 console 诊断不进段文本（只报条数 + 英文归类）", () => {
    const scan = fakeScan({
      warnings: ["budget-ms 2400000 用尽：剩余点未测"],
      points: [
        { entry_index: 4, warnings: ["实际行动无法从候选中机械推断（签名无一匹配）"] },
      ] as unknown as BranchQScanV1["points"],
    })
    const text = formatBranchQScanSection([present(scan)])
    expect(text).toMatch(/notes: 2 mechanical warning\(s\)/)
    expect(text).not.toMatch(/\u4e00-\u9fff/)
  })

  it("多组 ⇒ 逐组 `## Opponent group:` 组头", () => {
    const text = formatBranchQScanSection([present(fakeScan(), "deck-a"), present(fakeScan(), "deck-b")])
    expect(text.match(/## Opponent group: /g)).toHaveLength(2)
  })

  it("缺失读数按 n/a 退化（宽容渲染，不抛）", () => {
    const scan = fakeScan()
    delete (scan as unknown as Record<string, unknown>).budget
    delete (scan as unknown as Record<string, unknown>).prune_config
    const text = formatBranchQScanSection([present(scan)])
    expect(text).toMatch(/rollouts n\/a/)
    expect(text).toMatch(/n\/a/)
  })
})

describe("branchQScanLines / 计数辅助", () => {
  it("branchQScanLines 与 formatBranchQScanSection 同源（段 = 头 + 行）", () => {
    const scan = fakeScan()
    const text = formatBranchQScanSection([present(scan)])
    for (const line of branchQScanLines(scan)) {
      expect(text).toContain(line)
    }
  })

  it("计数：实测点 / blunder / 降级组", () => {
    const groups: BranchQScanGroup[] = [
      present(fakeScan()),
      present(fakeScan({ tested: 9, blunders: [] }), "deck-b"),
      { label: "deck-c", scan: null, absent: false, degradedReason: "x" },
      { label: "deck-d", scan: null, absent: true },
    ]
    expect(countBranchQScanPoints(groups)).toBe(40)
    expect(countBranchQScanBlunders(groups)).toBe(1)
    expect(countDegradedBranchQScanGroups(groups)).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// W1.4 接线测试（源码级；`run-plan-reflect.ts` 顶层 `await main()` ⇒ 不能 import）
// 先例 = `runtime/plan-oneshot/cli/run-plan-reflect-wiring.test.ts` 的接线测试。
// ─────────────────────────────────────────────────────────────────────────────

describe("W1.4 reflect 接线测试", () => {
  const reflectSrc = (): string =>
    readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../runtime/plan-oneshot/cli/run-plan-reflect.ts",
      ),
      "utf-8",
    )

  it("import 段引用了 attribution 侧的段渲染器", () => {
    const src = reflectSrc()
    expect(src).toContain('from "../../../learning/attribution/branch-q-scan-section.js"')
    for (const name of [
      "countBranchQScanBlunders",
      "countBranchQScanPoints",
      "countDegradedBranchQScanGroups",
      "formatBranchQScanSection",
      "loadBranchQScanGroups",
    ]) {
      expect(src, `${name} 必须在 import 列表里`).toContain(name)
    }
  })

  it("装配块位于 `# Opening probe` 之后、`# Anchor assertion checks` 之前（顺序陷阱）", () => {
    const src = reflectSrc()
    const openingAt = src.indexOf("openingProbeSection = formatOpeningProbeSection(openingProbeGroups)")
    const branchQAt = src.indexOf("branchQScanSection = formatBranchQScanSection(branchQScanGroups)")
    const anchorAt = src.indexOf("let anchorAssertionSection")
    expect(openingAt).toBeGreaterThan(-1)
    expect(branchQAt).toBeGreaterThan(openingAt)
    expect(anchorAt).toBeGreaterThan(branchQAt)
  })

  it("首轮 user 消息把段插在 opening 与锚点段之间（`!== \"\"` 门控 ⇒ 无旁档不注入）", () => {
    const src = reflectSrc()
    const line = src.split("\n").find((l) => l.startsWith("  const user = "))
    expect(line).toBeTruthy()
    const openingAt = line!.indexOf('${openingProbeSection !== "" ?')
    const branchQAt = line!.indexOf('${branchQScanSection !== "" ?')
    const anchorAt = line!.indexOf('${anchorAssertionSection !== "" ?')
    expect(branchQAt).toBeGreaterThan(openingAt)
    expect(anchorAt).toBeGreaterThan(branchQAt)
    expect(line).toContain("${branchQScanSection}\\n\\n")
  })

  it("portfolio 模式跳过（与 Opening probe / Anchor assertion checks 同策）", () => {
    const src = reflectSrc()
    const block = src.slice(
      src.indexOf("branchQScanSection = formatBranchQScanSection"),
    )
    expect(block.slice(0, 900)).toContain("portfolio")
  })

  it("不改 prompts/*.md（系统提示词静态文案零变化 ⇒ sha 基线不动）", () => {
    // 段是**动态注入**的 user 段，不得出现在系统提示词装配里
    const src = reflectSrc()
    expect(src).not.toMatch(/prompts\/.*branch-q/i)
  })
})
