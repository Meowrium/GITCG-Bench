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
 * rung-table — 能力阶梯（C6）的**机器件表**：把 reflect 的每个证据段标注到
 * Pearl 因果阶梯的 rung 1（关联）/ rung 2（干预），并给出「该段是否需要实际执行」
 * 与「本管线已实现到哪一阶」。
 *
 * 来源：docs/records/proposed/testing/2026-09-21-causal-capability-ladder.md
 * §4.2 件①（证据段层级表）、§4.8 阶段（P0–P3 + v2 边界）。
 *
 * ## 为什么需要这张表（C6 的问题陈述）
 *
 * 现有 reflect 证据全部是**静态回放的匹配面读数**：它们回答"这条规则在历史决策点上命中了吗"，
 * 属 rung 1（关联）。而"把这条规则改掉，局面会变吗"是 rung 2（干预），需要**执行**或
 * **引擎分叉**才能观测。把两者混在同一张读数表里，就会出现"匹配率高 ⇒ 规则有用"的错读。
 * 本表把每个段的 rung 与 requiresActual 显式化，让报告能分开列读。
 *
 * ## 与实现件的对应（§4.2 件①②③ + B 线）
 *
 * | 件 | 状态 | 本仓落点 |
 * |---|---|---|
 * | ① rung-table.ts | 本文件 | 纯函数表 + 渲染 |
 * | ② cf-simulate.ts | 已实现 | ../cf-simulate.ts（C1） |
 * | ③ plan:cf-probe CLI | 已实现 | ./run-plan-cf-probe.ts（C2） |
 * | B 线 counterfactualClaim / cf_simulate | 已实现 | ../cf-claim.ts（C4/C5）+ modules.ts 的 cf_simulate（C3） |
 * | C8 主动取证（拉式 E2） | **仍为设计项（v2）** | 见 {@link C8_BOUNDARY} |
 *
 * ## 不做什么
 *
 * 不跑对局、不读盘、不评估任何计划强度；只把"哪些段属于哪一阶、缺什么"落成机器可读表。
 * 强度裁决仍归 plan:gate / plan:arena（§10.31 的 "NOT adjudicated here" 反面纪律）。
 */

/** 因果阶梯层级（1 = 关联/观测；2 = 干预；3 = 反事实，本管线不宣称） */
export type RungLevel = 1 | 2

/** 一个 reflect 注入段在阶梯上的位置 */
export interface EvidenceRungRow {
  /** 证据段（与 reflect prompt 的段标题 / 模块 kind 同名，便于机器对齐） */
  segment: string
  /** 该段的主读数属于哪一阶 */
  rung: RungLevel
  /**
   * 是否需要**实际执行/引擎分叉**才能产出（true = 静态回放拿不到，属 rung 2 的执行面）。
   * false 时该段的读数在静态回放里即可复算。
   */
  requiresActual: boolean
  /** 产出该段的实现件（模块路径或 CLI 名），缺省 = 未实现 */
  source?: string
  /** 读该段时的纪律（一句话，禁止把它当强度证据） */
  caution: string
}

/**
 * §4.2 件① 的七段表（契约词表，**封闭**：新增段必须同时改本表与测试）。
 *
 * rung 标注口径：
 * - `# Card-face checks`：卡面校核是**静态事实比对**（定义值 vs 计划写死的数），属 rung 1；
 * - `# Repetition stats`：克隆族/重复计数是结构统计，rung 1；
 * - `# Intent mesh`：意图网命中面同样是静态回放匹配，rung 1；
 * - `# Opening probe`：opening 命中面 diff，静态回放可复算，rung 1；
 * - `fallback_report`：fallback 率与点列表是静态回放读数，rung 1；
 * - `threat`：威胁上界/概率是**玩家视角派生量**（不必执行），rung 1；
 * - `thenMiss`：then 未命中的"若执行会怎样"静态回放**不可复算**（它需要真的走一步）
 *   ⇒ rung 2 + requiresActual=true。这是本表里唯一 requiresActual 的段。
 */
export const EVIDENCE_RUNG_ROWS: readonly EvidenceRungRow[] = [
  {
    segment: "# Card-face checks",
    rung: 1,
    requiresActual: false,
    source: "fields-lint.ts（lintFindings → cardFace）",
    caution: "卡面校核只证「写死的数与卡面定义不一致」，不证「这条规则会改善决策」。",
  },
  {
    segment: "# Repetition stats",
    rung: 1,
    requiresActual: false,
    source: "pattern-stats.ts / repetitionLayers",
    caution: "重复度是结构读数：高重复 ⇒ 可能是克隆族刷占位，也可能是必要的镜像分支，两种都可能。",
  },
  {
    segment: "# Intent mesh",
    rung: 1,
    requiresActual: false,
    source: "mesh-stats.ts / mesh-claims.ts",
    caution: "意图网命中面是静态匹配；unreachable/orphan 是结构缺陷，不是强度读数。",
  },
  {
    segment: "# Opening probe",
    rung: 1,
    requiresActual: false,
    source: "opening-probe.ts / openingReplayDiff",
    caution: "opening 命中面 diff 只答「行为变没变」，不答「变得更好还是更坏」。",
  },
  {
    segment: "fallback_report",
    rung: 1,
    requiresActual: false,
    source: "modules.ts（fallback_report）/ plan-replay.ts",
    caution: "fallback 率高不等于树坏：可能是覆盖策略保守；fallback 率低也不等于树强。",
  },
  {
    segment: "threat",
    rung: 1,
    requiresActual: false,
    source: "threat.ts（opp.threat.*）",
    caution: "威胁字段是上界/概率估计（含不可见减费的下偏），不是对手真实政策。",
  },
  {
    segment: "thenMiss",
    rung: 2,
    requiresActual: true,
    caution: "thenMiss 的「若然后会怎样」静态回放不可复算（§5.4）：要 rung 2 必须跑引擎分叉（cf-simulate）。",
  },
]

/** 一个实现件的完成状态（P0 机器表的机器可读形态） */
export type RungPieceStatus = "implemented" | "partial" | "design-only" | "missing"

export interface RungPieceRow {
  /** §4.2 / §4.8 里的件名 */
  piece: string
  /** P0 起算的阶段归属（P0 = 本方案首批；v2 = 明确推迟） */
  phase: "P0" | "P1" | "P2" | "P3" | "v2"
  status: RungPieceStatus
  /** 本仓落点（文件路径或 CLI 名）；design-only/missing 时写缺什么 */
  location: string
  /** 该件回答的问题属于哪一阶（undefined = 与阶梯无关的基础设施） */
  rung?: RungLevel
}

/**
 * §4.8 阶段表的机器可读版本（P0–P3 + v2）。
 *
 * 状态口径：`implemented` = 代码在且有过端到端验证；`partial` = 代码在但有明确未覆盖路径
 * （必须同时出现在 {@link RUNG_TABLE_BOUNDARIES} 里）；`design-only` = 只有契约/设计。
 */
export const RUNG_PIECE_ROWS: readonly RungPieceRow[] = [
  {
    piece: "rung-table.ts（证据段层级表）",
    phase: "P0",
    status: "implemented",
    location: "src/runtime/plan-oneshot/rung-table.ts",
    rung: 1,
  },
  {
    piece: "cf-simulate.ts（aligned pair + 动作干预 → CfOutcome）",
    phase: "P0",
    status: "implemented",
    location: "src/runtime/plan-oneshot/cf-simulate.ts",
    rung: 2,
  },
  {
    piece: "plan:cf-probe（题目生成器 + 判分器 + 报告）",
    phase: "P0",
    status: "implemented",
    location: "src/runtime/plan-oneshot/cli/run-plan-cf-probe.ts",
    rung: 2,
  },
  {
    piece: "C2/E1-overreach 追溯聚合（读既有 reflect transcript）",
    phase: "P0",
    status: "partial",
    location: "cf-probe 报告的参照读数（noop/echo）+ reflect statsNote 的 cf 回注；未做 transcript 级 overreach 聚合",
    rung: 1,
  },
  {
    piece: "B 线：counterfactualClaim（patch 协议第三态）",
    phase: "P1",
    status: "implemented",
    location: "src/runtime/plan-oneshot/cf-claim.ts + cli/cf-claim-io.ts",
    rung: 2,
  },
  {
    piece: "B 线：cf_simulate harness 模块（占模块预算）",
    phase: "P2",
    status: "implemented",
    location: "src/runtime/plan-oneshot/cli/modules.ts（REFLECT_KINDS）",
    rung: 2,
  },
  {
    piece: "P1 试点（参照实现分离度）",
    phase: "P1",
    status: "partial",
    location: "cf-probe 的 noop/echo 参照列已产出；试点样本量与分离度结论未跑",
    rung: 2,
  },
  {
    piece: "P2 正式样本量 × 4 模型对比",
    phase: "P2",
    status: "missing",
    location: "缺：模型臂（answers 需外部产出）与样本量预算",
    rung: 2,
  },
  {
    piece: "P3 效度研究（CFR 剖面 × 锦标赛代际 ΔWR）",
    phase: "P3",
    status: "missing",
    location: "缺：P2 剖面 + 相关分析",
  },
  {
    piece: "C5 扰动真值（ablate）",
    phase: "v2",
    status: "design-only",
    location: "缺：ablate 通道接入 cf 题面",
    rung: 2,
  },
  {
    piece: "C8 主动取证 / 拉式 E2",
    phase: "v2",
    status: "design-only",
    location: "缺：见 C8_BOUNDARY",
    rung: 2,
  },
]

/** C8（主动取证 / 拉式 E2）仍是设计项的边界说明（封闭文案，报告原样透出） */
export const C8_BOUNDARY: readonly string[] = [
  "C8 = 模型在环路里主动请求一次引擎步进（拉式 E2）：已有机械地基（cf_simulate 模块可服务单步推演），但没有「模型何时该请求、请求预算如何计、请求失败如何回退」的契约与读数。",
  "已实现的部分：cf_simulate 模块按 <game>#<seq>[@<actionCase>:<definitionId>] 服务、占既有 moduleRequests.perKind 预算；counterfactualClaim 的四态裁决与 counters.cf*。",
  "未实现的部分：模块调用的**自主性读数**（cf 请求频次/命中率与后续 patch 质量的相关）、请求失败的回退策略、以及 v2 的 sha 参照值纪律（prompt 增段须钉参照值）。",
  "结论：C8 在本仓是 design-only，不得把 cf_simulate 的存在读成「主动取证已落地」。",
]

/** 表自身的口径护栏（报告原样透出） */
export const RUNG_TABLE_GUARDS: readonly string[] = [
  "本表只标注「证据段属于哪一阶 / 是否需要实际执行」，不评估任何计划强度；强度裁决归 plan:gate / plan:arena。",
  "rung 1（关联）读数与 rung 2（干预）读数必须分开列读：匹配率高 ≠ 规则有用（同因同果的混淆）。",
  "requiresActual=true 的段（thenMiss）在静态回放里不可复算，只标 not-evaluable，不得记零匹配当反证。",
  "七个证据段是**封闭词表**（§4.2 件①）：新增段必须同时改表与测试。",
  "C8 / 拉式 E2 / C5 扰动真值属 v2；本表的 P2/P3 行如实标 missing，不冒充已跑。",
]

/** 按 rung 分组（报告分层渲染用） */
export function evidenceRowsByRung(rung: RungLevel): EvidenceRungRow[] {
  return EVIDENCE_RUNG_ROWS.filter((row) => row.rung === rung)
}

/** 需要实际执行才能产出的段（静态回放必须标 not-evaluable） */
export function requiresActualSegments(): EvidenceRungRow[] {
  return EVIDENCE_RUNG_ROWS.filter((row) => row.requiresActual)
}

/** 某阶段的件与状态（P0 机器表的消费入口） */
export function piecesOfPhase(phase: RungPieceRow["phase"]): RungPieceRow[] {
  return RUNG_PIECE_ROWS.filter((row) => row.phase === phase)
}

/** 表格摘要行（CLI 诊断行用；纯文本、单行） */
export function renderRungTableLine(): string {
  const counts = (status: RungPieceStatus): number => RUNG_PIECE_ROWS.filter((row) => row.status === status).length
  const rung2 = EVIDENCE_RUNG_ROWS.filter((row) => row.rung === 2).length
  return "rung-table segments=" + String(EVIDENCE_RUNG_ROWS.length)
    + " rung1=" + String(EVIDENCE_RUNG_ROWS.length - rung2) + " rung2=" + String(rung2)
    + " requiresActual=" + String(requiresActualSegments().length)
    + " pieces implemented=" + String(counts("implemented"))
    + " partial=" + String(counts("partial"))
    + " design-only=" + String(counts("design-only"))
    + " missing=" + String(counts("missing"))
}

/** 纯函数：整张表 → markdown（P0 机器表 + v2 边界；阶段表里的 evidence 行原样渲染） */
export function renderRungTableMarkdown(): string {
  const out: string[] = []
  out.push("# 能力阶梯机器件表（C6 / rung-table）")
  out.push("")
  out.push("- " + renderRungTableLine())
  out.push("- 强度 NOT adjudicated here（能力/过程读数与强度读数分列；裁决归 plan:gate / plan:arena）。")
  out.push("")
  out.push("## 口径护栏（读表前必读）")
  out.push("")
  for (const guard of RUNG_TABLE_GUARDS) out.push("- " + guard)
  out.push("")
  out.push("## 证据段层级表（§4.2 件①；七段封闭词表）")
  out.push("")
  out.push("| 证据段 | rung | requiresActual | 实现件 | 读法纪律 |")
  out.push("|---|---|---|---|---|")
  for (const row of EVIDENCE_RUNG_ROWS) {
    out.push("| " + row.segment + " | " + String(row.rung) + " | " + (row.requiresActual ? "true" : "false")
      + " | " + (row.source ?? "（未实现）") + " | " + row.caution + " |")
  }
  out.push("")
  out.push("## 阶段表（§4.8；P0–P3 + v2）")
  out.push("")
  out.push("| 件 | 阶段 | 状态 | 落点 / 缺什么 | rung |")
  out.push("|---|---|---|---|---|")
  for (const row of RUNG_PIECE_ROWS) {
    out.push("| " + row.piece + " | " + row.phase + " | " + row.status + " | " + row.location
      + " | " + (row.rung === undefined ? "—" : String(row.rung)) + " |")
  }
  out.push("")
  out.push("## C8 主动取证 / 拉式 E2 边界（仍为设计项）")
  out.push("")
  for (const line of C8_BOUNDARY) out.push("- " + line)
  out.push("")
  return out.join("\n")
}
