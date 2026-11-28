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
 * `# Late-play evidence` 段（P4）测试：纯函数、合成读数、零 IO 零网络。
 *
 * 钉五件事：
 * ① **无数据 ⇒ 段空串**（调用侧不注入 ⇒ 旧路径 prompt 逐字节不变的门控纪律）；
 * ② 装载失败 ⇒ 一行英文降级说明，不阻断；
 * ③ 单组/多组的段形（组头、合计行、逐规则 Top-N 截断）；
 * ④ 逐规则排序（W_em=0 率降序 → 点数降序 → 规则键序）与「可判面 0 ⇒ n/a」；
 * ⑤ 口径警句与引用引导各一行都在段末（P4 的「读数可引用」引导）。
 */

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  countDegradedLatePlayGroups,
  countLatePlayPoints,
  formatLatePlaySection,
  latePlayReadoutLines,
  LATE_PLAY_TOP_N,
  type LatePlayEvidenceGroup,
} from "./late-play-section.js"
import { latePlayRuleRows, type LatePlayReport, type PointRow } from "../late-play.js"

/** 决策点桩：只填本段读到的字段（其余按 `as` 转成完整行的形状，测试不依赖它们） */
function point(over: Partial<PointRow> & { rule: string }): PointRow {
  return {
    runLabel: "run",
    game: "game-0001",
    seq: 1,
    round: 1,
    turn: 1,
    defId: 1,
    cardName: null,
    cardKind: "eventCard",
    triggerDerivedKinds: [],
    aWindowDerivable: false,
    wMutation: 0,
    wMutationBasis: "instance-attribution",
    wMutationObjectSide: 0,
    wMutationSourceSide: 0,
    wMutationUsageDecrement: 0,
    wMutationCardInstanceId: null,
    wMutationCardInstanceBasis: null,
    wMutationCardInstanceSideMatch: null,
    wMutationIdentificationCandidates: 0,
    wMutationDerivedInstanceIds: [],
    engineNoEffect: false,
    wSnapshot: null,
    wSnapshotBasis: "no-derivable-entity",
    createdInstanceIds: [],
    inDependencySet: null,
    cSupportFull: false,
    cSupportFullView: false,
    wSnapshotAlt: null,
    emChannelAvailable: true,
    wEm: 0,
    wEmSkillUsed: 0,
    wEmDamage: 0,
    wEmHeal: 0,
    wEmModifyEntityVar: 0,
    wEmCreateAttachment: 0,
    wEmOther: 0,
    wEmIdentificationEms: 0,
    wEmWindowEms: 0,
    wEmHandleEvents: 0,
    evidence: "",
    ...over,
  } as PointRow
}

/** 报告桩：本段只读 points / wChain.games / wChain.emChannel / classes / perRun */
function report(points: PointRow[], over: { games?: number; channelGames?: number; anchorN?: number | null } = {}): LatePlayReport {
  const games = over.games ?? 10
  const channelGames = over.channelGames ?? games
  const anchorN = over.anchorN === undefined ? 4 : over.anchorN
  return {
    points,
    perRun: [{ label: "run", anchorDependencyN: anchorN, weakAnchor: anchorN === null ? null : anchorN < 3 }],
    classes: {
      wEmSum: points.reduce((s, p) => s + p.wEm, 0),
      wEmSkillUsedSum: points.reduce((s, p) => s + p.wEmSkillUsed, 0),
    },
    wChain: {
      games,
      emChannel: { gamesWithChannel: channelGames },
    },
  } as unknown as LatePlayReport
}

const group = (label: string, r: LatePlayReport | null, over: Partial<LatePlayEvidenceGroup> = {}): LatePlayEvidenceGroup =>
  ({ label, report: r, absent: false, ...over })

describe("# Late-play evidence 段", () => {
  it("① 无数据 ⇒ 空串（absent 组不进段；调用侧据此不注入）", () => {
    expect(formatLatePlaySection([])).toBe("")
    expect(formatLatePlaySection([{ label: "run", report: null, absent: true }])).toBe("")
  })

  it("② 装载失败 ⇒ 一行英文降级说明 + 口径行，不阻断", () => {
    const text = formatLatePlaySection([group("run", null, { degradedReason: "the run dir is unreadable" })])
    expect(text).toContain("late-play readout skipped: the run dir is unreadable")
    expect(text).toContain("Reading notes:")
    expect(text).not.toContain("| rule |")
  })

  it("③ 单组：汇总行 + 逐规则表 + 合计行 + 口径警句 + 引用引导", () => {
    const points = [
      point({ rule: "global:18", inDependencySet: true, wEm: 0 }),
      point({ rule: "global:18", inDependencySet: true, wEm: 0 }),
      point({ rule: "global:16", cardKind: "support", cSupportFull: true, wEm: 3 }),
      point({ rule: "global:16", cardKind: "equipment", wEm: 1 }),
    ]
    const text = formatLatePlaySection([group("run", report(points))])
    expect(text.startsWith("# Late-play evidence")).toBe(true)
    // 单组 ⇒ 无组头（与 Intent mesh / Opening probe 同形）
    expect(text).not.toContain("## Evidence group:")
    // 汇总行：分母/卡类/各读数
    expect(text).toContain("points 4 (eventCard 2 / support 1 / equipment 1) · games 10")
    expect(text).toContain("B₁ 2")
    expect(text).toContain("C₁ 1/1")
    expect(text).toContain("E 0/4")
    expect(text).toContain("W_em=0 2/4 (50.0%)")
    // 表头 + 合计行
    expect(text).toContain("| rule | points | B₁ | C₁ | E | W_em=0 |")
    expect(text).toContain("| **total** | 4 | 2 | 1 | 0 | 2/4 (50.0%) |")
    // 口径警句与引用引导（各一行，段末）
    expect(text).toContain("Reading notes:")
    expect(text).toContain("lower bound")
    expect(text).toContain("These numbers may be cited in `verdict` / `reason`")
    expect(text).toContain("never as strength evidence")
    // 排序：global:18 的 W_em=0 率 100% 在 global:16 的 0% 之前
    expect(text.indexOf("| global:18 |")).toBeLessThan(text.indexOf("| global:16 |"))
  })

  it("③b 多组：逐组 `## Evidence group:` + 跨组合计行", () => {
    const a = report([point({ rule: "global:1", wEm: 0 })])
    const b = report([point({ rule: "global:2", wEm: 1 }), point({ rule: "global:2", wEm: 0 })])
    const text = formatLatePlaySection([group("shuangqu", a), group("maojia", b)])
    expect(text).toContain("## Evidence group: shuangqu")
    expect(text).toContain("## Evidence group: maojia")
    expect(text).toContain("All groups: points 3 · B₁ 0 · C₁ 0 · E 0 · W_em=0 2/3 (66.7%)")
  })

  it("③c Top-N 截断：桶数 > 10 时只列 10 行并明写剩余数", () => {
    const points: PointRow[] = []
    for (let i = 0; i < 12; i++) {
      for (let k = 0; k < i + 1; k++) points.push(point({ rule: `global:${i}`, wEm: 0 }))
    }
    const lines = latePlayReadoutLines(report(points))
    const tableLines = lines.filter((l) => /^\| global:/.test(l))
    expect(tableLines).toHaveLength(LATE_PLAY_TOP_N)
    expect(lines.join("\n")).toContain(`top ${LATE_PLAY_TOP_N} of 12 rule buckets`)
  })

  it("④ 逐规则排序与可判面：W_em=0 率降序 → 点数降序 → 规则键序；可判面 0 ⇒ n/a", () => {
    const points: PointRow[] = [
      // 3 点、1 个可判且零 ⇒ 100%
      point({ rule: "global:9", wEm: 0 }),
      point({ rule: "global:9", wEm: 0, emChannelAvailable: false }),
      point({ rule: "global:9", wEm: 0, emChannelAvailable: false }),
      // 5 点全零 ⇒ 100%，点数更多 ⇒ 排前
      ...Array.from({ length: 5 }, () => point({ rule: "global:3", wEm: 0 })),
      // 无可判面 ⇒ 排最后（rate = null）
      ...Array.from({ length: 9 }, () => point({ rule: "global:7", emChannelAvailable: false })),
    ]
    const rows = latePlayRuleRows(points)
    expect(rows.map((r) => r.rule)).toEqual(["global:3", "global:9", "global:7"])
    expect(rows[0]).toMatchObject({ rule: "global:3", points: 5, wEmApplicable: 5, wEmZero: 5 })
    expect(rows[1]).toMatchObject({ rule: "global:9", points: 3, wEmApplicable: 1, wEmZero: 1 })
    expect(rows[2]).toMatchObject({ rule: "global:7", points: 9, wEmApplicable: 0 })
    expect(latePlayRuleRows(points, 2)).toHaveLength(2)
    // 可判面 0 ⇒ 段里 `n/a`（不是 0.0%）
    const text = formatLatePlaySection([group("run", report(points))])
    expect(text).toContain("| global:7 | 9 | 0 | 0 | 0 | n/a |")
  })

  it("⑤ 无锚点 / 无 EM 通道：读数标 n/a 且不冒充 0 命中", () => {
    const points = [point({ rule: "global:1", wEm: 0, emChannelAvailable: false })]
    const text = formatLatePlaySection([group("run", report(points, { anchorN: null, channelGames: 0 }))])
    expect(text).toContain("B₁ n/a (no anchor sidecar)")
    expect(text).toContain("W_em=0 n/a (no EM channel)")
    expect(text).toContain("| **total** | 1 | 0 | 0 | 0 | n/a |")
  })

  it("⑥ 无 playCard 点：一行说明（不出一张全 0 的表）", () => {
    const text = formatLatePlaySection([group("run", report([]))])
    expect(text).toContain("no playCard decision points in this evidence run")
    expect(text).not.toContain("| rule |")
  })

  it("⑦ 同输入恒同输出（段逐字节可复现；计数助手与段一致）", () => {
    const points = [point({ rule: "global:2", wEm: 0 }), point({ rule: "global:2", wEm: 2 })]
    const gs = [group("run", report(points))]
    expect(formatLatePlaySection(gs)).toBe(formatLatePlaySection(gs))
    expect(countLatePlayPoints(gs)).toBe(2)
    expect(countDegradedLatePlayGroups([...gs, group("bad", null, { degradedReason: "x" })])).toBe(1)
    // 段内无中文（prompt 英文纪律）
    expect(/[\u4e00-\u9fff]/.test(formatLatePlaySection(gs))).toBe(false)
  })
})

// ── 接线测试（源码扫描；先例 = branch-q-scan-section.test.ts 的同名用例）────────
//
// run-plan-reflect.ts 的 main() 无法在单测里执行（parseArgs 直接 process.exit），故装配点
// 用源码断言钉住：**import 齐备 + 装配顺序 + 首轮 user 消息的插入位与门控**。
describe("# Late-play evidence 段的 reflect 接线", () => {
  const reflectSrc = (): string => readFileSync(fileURLToPath(new URL("./run-plan-reflect.ts", import.meta.url)), "utf-8")

  it("四个符号都在 import 列表里", () => {
    const src = reflectSrc()
    for (const name of ["countDegradedLatePlayGroups", "countLatePlayPoints", "formatLatePlaySection", "loadLatePlayGroups"]) {
      expect(src, `${name} 必须在 import 列表里`).toContain(name)
    }
  })

  it("装配块位于 `# Branch-Q scan` 之后、锚点断言段之前（顺序陷阱）", () => {
    const src = reflectSrc()
    const branchQAt = src.indexOf("branchQScanSection = formatBranchQScanSection(branchQScanGroups)")
    const latePlayAt = src.indexOf("latePlaySection = formatLatePlaySection(latePlayGroups)")
    const anchorAt = src.indexOf("let anchorAssertionSection")
    expect(branchQAt).toBeGreaterThan(-1)
    expect(latePlayAt).toBeGreaterThan(branchQAt)
    expect(anchorAt).toBeGreaterThan(latePlayAt)
  })

  it("首轮 user 消息把段插在 branch-Q 与锚点段之间（`!== \"\"` 门控 ⇒ 无读数不注入）", () => {
    const src = reflectSrc()
    const line = src.split("\n").find((l) => l.startsWith("  const user = "))
    expect(line).toBeTruthy()
    const branchQ = line!.indexOf("${branchQScanSection !== \"\"")
    const latePlay = line!.indexOf("${latePlaySection !== \"\"")
    const anchor = line!.indexOf("${anchorAssertionSection")
    expect(branchQ).toBeGreaterThan(-1)
    expect(latePlay).toBeGreaterThan(branchQ)
    expect(anchor).toBeGreaterThan(latePlay)
    // 空段不注入：段变量只能以 `!== ""` 门控形态出现（不得有裸插值）
    expect(line).not.toContain("${latePlaySection}`")
  })

  it("portfolio 模式跳过（与 `# Opening probe` / `# Anchor assertion checks` 同策）", () => {
    const src = reflectSrc()
    const block = src.slice(src.indexOf("let latePlaySection"), src.indexOf("let anchorAssertionSection"))
    expect(block).toContain("portfolio !== null")
    expect(block).toContain("跳过 late-play 读数段")
  })
})

describe("D4：通道在场时读数不是 n/a（与「通道缺失 ⇒ n/a」互补）", () => {
  it("通道在场：W_em=0 出真分数，表行也是数值（不是 n/a、也不用 0 冒充）", () => {
    const points = [
      // 3 个可判点：1 个有归属 EM（wEm=2 ⇒ 不算 W_em=0）、2 个没有 ⇒ W_em=0 = 2/3
      point({ rule: "global:1", wEm: 2, wEmSkillUsed: 1, wEmHeal: 1, emChannelAvailable: true }),
      point({ rule: "global:1", wEm: 0, emChannelAvailable: true }),
      point({ rule: "global:1", wEm: 0, emChannelAvailable: true }),
    ]
    const text = formatLatePlaySection([group("run", report(points))])
    expect(text).toContain("W_em=0 2/3 (66.7%)")
    expect(text).toContain("| global:1 | 3 |")
    expect(text).not.toContain("W_em=0 n/a")
  })

  it("没有一局带通道（gamesWithChannel = 0）⇒ 表头与表行都是 n/a，不用 0 冒充", () => {
    const points = [point({ rule: "global:2", wEm: 0, emChannelAvailable: false })]
    const text = formatLatePlaySection([group("run", report(points, { channelGames: 0 }))])
    expect(text).toContain("W_em=0 n/a (no EM channel)")
    expect(text).toContain("| n/a |")
  })
})
