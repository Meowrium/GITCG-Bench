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
 * reflect `--strength-gate off|on` 的**判据层**（L1-4 解决方案 1「接强度闸」）。
 *
 * ## 修的是什么缺口
 *
 * reflect 的 `finalGate`（`cli/run-plan-reflect.ts`）只要求 `planId` 有变化即放行
 * （口径见 `docs/oracle-free-harness-metrics.md` §8），coverage-only 修订可在**零强度读数**
 * 下被采纳。独立 CLI `plan:gate` 已落地（判据纯函数 `../plan-gate.ts`：逐种子配对 +
 * 固定种子 bootstrap 百分位 CI + 三区裁决），但**只吃单个 run-dir**；reflect 的 anchor 模式
 * 证据是**多个批目录**（本臂 vs 本臂、本臂 vs 对臂）⇒ 内接 finalGate 必须**逐组跑闸 + 汇总裁决**。
 * 本模块就是那个「逐组 + 汇总」层，且把**昂贵的配对跑局**隔离成**可注入执行器**。
 *
 * ## 三层结构（全部可单测，单测不真跑 20 局对战）
 *
 * 1. **请求构造**（`strengthGateRequestsOf`，纯函数）：reflect 侧的「证据组（label + run 目录 +
 *    该组归档基线树）」+ 本轮修订树 → 逐组一个 `StrengthGateGroupRequest`（含 `--games` /
 *    `--seed-base` / `--min-effect` / 输出目录）。逐组 = 与 `plan:gate` 的对局一致性口径一致
 *    （每个证据 run 目录自带 side / 对手 / 版本，`run-plan-gate.ts` 的 `deriveGateEvidence` 推导）。
 * 2. **执行器**（`StrengthGateExecutor`，**函数注入**）：缺省实现 `createPlanGateExecutor()`
 *    把「基线树 + 修订树」写成临时文件后调 `runPlanGate`（= `plan:gate` 的同一实现）；
 *    **单测注入 mock 直接给 verdict**，一局都不跑。执行器抛错 ⇒ 该组记 `inconclusive`
 *    （见下「失败语义」）。
 * 3. **汇总裁决**（`summarizeStrengthGate` / `evaluateStrengthGate` / `gateFinalPass`）：
 *    逐组 verdict → 一个 reflect 侧 verdict（`supported` / `rejected` / `inconclusive`），
 *    只做一件事：`rejected ⇒ 拒绝`；`inconclusive ⇒ 放行 + 留痕`（`adoptionNote`）。
 *
 * ## 判据口径（复用，不新造）
 *
 * - **三区**：`plan:gate` 的 `judgeGate`（`adopt` ⟺ CI 下界 > `--min-effect`；`reject` ⟺
 *   CI 上界 ≤ 0；其余 `inconclusive`）。本模块的映射：`adopt → supported`、
 *   `reject` / `no-op → rejected`、`inconclusive`（含 `no-pairs` / `insufficient-pairs` /
 *   `zero-difference` 守卫）`→ inconclusive`。
 * - **N≥20**（`cli/ablate-criteria.ts` §4 噪声纪律）：`--games` 缺省 **20**（每批 20 局、
 *   `alternateFirstPlayer` ⇒ n=20 个逐种子配对），且 `supported` 另加一次硬闸——
 *   `n < 20` 的 `adopt` **降级 inconclusive**（"样本不足不下正面结论"）。
 *   ⚠️ **`rejected` 侧不套 N≥20**：闸的价值在拦退化（`plan-gate.ts` 的 CI 上界 ≤ 0 是**配对**
 *   区间判据，不是 ablate 的 ±minEffect 胜率判据）；把「样本不足」也用来**放行**退化，
 *   等于把闸拆掉。这是相对 `ablate-criteria` 的**有意不对称**（那里是双向下结论）。
 * - **`--min-effect`** 缺省 `GATE_DEFAULTS.minEffect = 0`（字面口径 = "不升则拒"）。
 * - **bootstrap CI**：`plan-gate.ts` 的 `percentile-bootstrap` + 固定种子
 *   （`GATE_DEFAULTS.bootstrapSeed`）⇒ 同输入逐位可复现。
 *
 * ## 失败语义（有意选择：基建错误**不阻断**进化链）
 *
 * 执行器抛错（证据目录缺归档计划 / plan:gate 的 fail-fast 断言 / 版本错配 / 磁盘错误）⇒
 * 该组 `verdict = inconclusive` + `gateVerdict = "error"` + 原因写进 `adoptionNote`。
 * 理由：`--strength-gate` 缺省 **off**，只有显式开的实验臂才会走到这里；把「工具链故障」
 * 折成 `rejected` 会让整条 reflect 链在基建问题上冻结（每一轮都被拒），比「放行 + 显著留痕」
 * 更坏。留痕是强制的（`adoptionNote` 落产物），故不会静默。
 *
 * ⚠️ **留痕可分辨性（2026-10-10 加固）**：`gateVerdict="error"`（根本没测成）与"真跑过但
 * 判 inconclusive"必须机械可分辨 ⇒ error 组的 note token 带 **`:error` 后缀**
 * （`adoptionNoteOf`；"无配对读数 ⇒ token 不带 `(n=…)`"的既有判别位保留）。修的是真机事故：
 * `output/l1-integration-battles-20261010/RUN-LOG.md` §4.5 里一条"闸执行失败"的 note
 * 被下游读成"无强度证据"、贴在真实读数为 adopt（n=20、Δ=55pp）的修订树上。
 *
 * ## 对手牌表解析（①c；2026-10-10 基建缺陷修复）
 *
 * `strengthGateRequestsOf` 的输入组**增量可选**带 `opponentDeckCode`（由
 * `readGateOpponentDeck` 从证据 run 目录解析：baseline 对手 ⇒ 逐局 `plan_trace.json` 的
 * `deckCodes`；计划型对手 ⇒ 不显式传、交回 `plan:gate` 的归档推导）；执行器把它透传给
 * `runPlanGate` 的 `opponentDeckCode`（= `--opponent-deck`）。读不出 ⇒ 照上面的失败语义
 * （inconclusive + error 留痕）。详见本节 ①c。
 *
 * ## portfolio 层化形态（②a，2026-10-09 收尾批）
 *
 * portfolio 臂的证据是**两层组合**（general + 各 single，D1=A 层主序组合链）：每棵树各自
 * 内容寻址（planId），一层变了不等于另一层变了。故闸的**测量对象 = 组 × 层**：
 *
 * - **逐组**（`--run-dir` 的目录；组内 side/对手/版本由该目录推导，与单树口径同源）×
 *   **逐层**（`general` + 本组路由命中的 `single:<label>`）。请求 label = `<组>:<层>`
 *   （`strengthGatePortfolioLabelOf`），逐请求子目录同名规范化。
 * - **base = 该层的证据归档树、revised = 本轮该层树**。general 层取组 run 目录**归档**的
 *   `plan.side<N>.json`（= reflect 的 `g.plan`，真·归档树）；single 层**不落 run 目录**
 *   （batch-runner 只归档 general 树），故取 manifest 解析出的该层树——**等价性是机械断言
 *   过的**：`assertPortfolioGroupIds` 断言每个组归档的 `portfolioId` == manifest 重算值，
 *   而该 id 含 `singles[label].planId` 映射 ⇒ 归档侧与 manifest 的 single 树**同 planId**
 *   （同内容）。只对**本组路由命中**的 single 层构造请求：未命中的组里该层根本没执舵，
 *   拿该组对局测它 = 拿错对手测量（`plan:gate` 的对手一致性断言也会因此 fail-fast）。
 * - **零修订层不构造请求、不进汇总**（`layerHasRevision`：声明 planId 与**内容寻址 id**
 *   任一相等即零修订 —— 判据与 `plan:gate` 的 `noOp` 同源，见该函数的注记；与单树分支的
 *   `planId` 前置检查同纪律）；被跳过的层在报告里单列一行（审计），**不**参与"rejected 支配"。
 * - **汇总裁决复用同一条规则**（`summarizeStrengthGate`）：`rejected` 支配 ＞ 全层
 *   supported ⇒ supported ＞ 其余（含 0 请求）⇒ inconclusive。裁决 `rejected` ⇒ finalGate
 *   拒（共用 `gatedFinals` 预算）；`inconclusive` ⇒ 放行 + 留痕（**逐层**计划文件的
 *   `sampling.adoptionNote`）；`supported` ⇒ 放行不落键。
 *
 * ⚠️ **零修订层必须跳过**：`plan:gate` 对零修订恒给 `no-op ⇒ rejected`；若把"本轮没改的
 * 层"也送去测，任何"只改了一层"的合法修订都会被另一层的 no-op 一票否决 ⇒ 闸退化成全冻结。
 *
 * ## 与既有的关系（不重复实现）
 *
 * - 跑局 / 配对 / CI / 三区裁决：**零重写**，全部经 `run-plan-gate.ts` 的 `runPlanGate` 与
 *   `../plan-gate.ts` 的纯函数。
 * - 产物留痕：`cli/plan-landing.ts` 的 `adoptionNote` 增量可选键（落 `plan.sampling.adoptionNote`；
 *   `sampling` 不参与内容寻址 ⇒ 不改 planId）。
 * - 授权边界：只写 reflect 的产物命名空间（`<out>.strength-gate/` 或 `<out>/strength-gate/`）；
 *   证据 run 目录只读，`plan:gate` 自己的产物落各组子目录。
 */

import type { Dirent } from "node:fs"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { GateVerdict, PlanGateReport } from "../plan-gate.js"
import {
  GATE_DEFAULTS,
  asRecord,
  deckCodeOfPlan,
  numOf,
  planIdOfPlan,
  strOf,
} from "../plan-gate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { DEFAULT_MAX_ROUNDS } from "../protocol-v3.js"
import { computePlanId } from "../validate.js"
import { runPlanGate, type PlanGateCliArgs } from "./run-plan-gate.js"

// ── 旗标 ──────────────────────────────────────────────────────────────

/**
 * `--strength-gate off|on`（**缺省 off**）。off = 今日形态逐字节不变（零行为差）：
 * 不构造请求、不调执行器、不写任何新键、finalGate 报告不改一个字符。
 */
export type StrengthGateMode = "off" | "on"

/** 旗标解析（缺省 off；非法值抛错，调用方按 F9 fail-fast 处理——不静默兜底） */
export function parseStrengthGateMode(raw: string | undefined): StrengthGateMode {
  if (raw === undefined || raw === "" || raw === "off") return "off"
  if (raw === "on") return "on"
  throw new Error(`--strength-gate 需为 off|on（缺省 off），得到：${raw}`)
}

// ── 缺省值 ────────────────────────────────────────────────────────────

export const STRENGTH_GATE_DEFAULTS = {
  /** 每批局数（`alternateFirstPlayer` ⇒ n = 逐种子配对数）；20 = ablate-criteria 的 N≥20 纪律 */
  games: 20,
  /** 缺省种子梯起点（证据批 summary 未标注 seedBase 时用；与 GATE_DEFAULTS.bootstrapSeed 同族） */
  seedBase: 20260918,
  /** 双侧显著性水平（与 plan:gate 同源） */
  alpha: GATE_DEFAULTS.alpha,
  /** 最小增益（0.5 记分制；0 = "不升则拒"） */
  minEffect: GATE_DEFAULTS.minEffect,
  /** 批内并发（与 plan:gate CLI 缺省同值） */
  concurrency: 4,
  /** 方向性结论所需的最少配对数（ablate-criteria §4 的 N≥20） */
  minPairs: 20,
} as const

// ── 请求 / 结果形状（可注入执行器的输入输出）────────────────────────────

/** 一个证据组（reflect 的 `RunGroup` 单组投影；只留闸需要的字段） */
export interface StrengthGateEvidenceGroup {
  /** 组 label（reflect 用目录 basename；进报告与逐组子目录名） */
  label: string
  /** 证据 run 目录（`plan:batch` 产物目录；闸只读它） */
  dir: string
  /** 该组归档的本臂基线树（`plan.side<N>.json`；= 闸的 `--base`） */
  plan: GamePlanV1
  /** 该组批跑 summary 的 `seedBase`（缺省 ⇒ 用 `STRENGTH_GATE_DEFAULTS.seedBase`） */
  seedBase?: number | null
  /**
   * **增量可选**：调用方（reflect）先从证据 run 目录解析出的对手牌表
   * （`readGateOpponentDeck`；`plan:gate` 的 `--opponent-deck` 等价入参）。
   * 缺省/`undefined` ⇒ 不显式传（计划型对手由闸从 `plan.side<1-side>.json` 推导）——
   * 旧调用方（不填该键）逐字节不变。
   */
  opponentDeckCode?: string
}

/** 逐组跑闸的请求（执行器的唯一输入；单测据此注入 mock） */
export interface StrengthGateGroupRequest {
  label: string
  /** 证据 run 目录（闸从中推导 side / 对手 / 版本） */
  runDir: string
  /** 本轮基线树（闸的 `--base`；= 该组归档树） */
  basePlan: GamePlanV1
  /** 本轮修订树（闸的 `--revised`；待裁决对象） */
  revisedPlan: GamePlanV1
  /** 被测计划所下侧别（reflect 的 `--side`） */
  side: 0 | 1
  games: number
  seedBase: number
  alpha: number
  minEffect: number
  concurrency: number
  traceSignatures: "full" | "lean"
  /** 版本错配放行（透传 reflect 的 `--force`） */
  force: boolean
  /**
   * **增量可选**：显式对手牌表（透传 `runPlanGate` 的 `opponentDeckCode` = `--opponent-deck`）。
   * 缺省 ⇒ 执行器传 `null`（`plan:gate` 从证据目录推导对手）——即修复前行为。
   */
  opponentDeckCode?: string
  /** 本组闸产物的输出目录（**唯一写入边界**） */
  outDir: string
}

/** 逐组闸结论（`plan:gate` 三区 → reflect 三区） */
export type StrengthGateVerdict = "supported" | "rejected" | "inconclusive"

export interface StrengthGateGroupOutcome {
  label: string
  verdict: StrengthGateVerdict
  /** `plan:gate` 的原始 verdict（诊断留痕；执行器抛错 = `"error"`） */
  gateVerdict: GateVerdict | "error"
  /** 逐种子配对数（n；`null` = 无读数） */
  pairs: number | null
  /** 主口径均值差 pp（0.5 记分制；`null` = 无读数） */
  meanDiffPp: number | null
  /**
   * 配对 Δ 平均回合数（修订臂 − 基线臂；来自 `PlanGateReport.rounds.diffAvg`）。
   * **增量可选键**（2026-10-09 L1-4 遗留 ③ 的接线）：没有该键 ⇒ `null` = 无读数
   * （旧闸产物 / 零配对 / 基建错误），读侧按 n/a —— **不得读成 0**。
   * 消费方 = `mesh-claims.ts` 的 `resultReadingOfGate`（结构直传 ⇒ `plan.avgRounds` claim
   * 能在内接路径上 settle）。
   */
  avgRounds?: number | null
  /** 95% 百分位 bootstrap CI（pp；`null` = 无区间） */
  ciLowerPp: number | null
  ciUpperPp: number | null
  /** `plan:gate` 的 `adoptionBlocked`（含零信息守卫；诊断留痕，不改变本模块的裁决口径） */
  gateAdoptionBlocked?: boolean
  /** 一行原因（英文；进报告与 adoptionNote） */
  reason: string
  /** 本组闸产物目录（`options.debug === true` 时落进报告） */
  outDir?: string | null
}

/** 闸执行器（唯一昂贵部件；**函数注入**是单测不跑对局的接缝） */
export type StrengthGateExecutor = (req: StrengthGateGroupRequest) => Promise<StrengthGateGroupOutcome>

// ── ①c 证据 run 目录 → 对手牌表（读侧；2026-10-10 基建缺陷修复）──────────
//
// ## 修的是什么缺口
//
// `plan:gate` 的对局一致性（side / 对手 / 版本）**只从证据 run 目录推导**
// （`plan-gate.ts` 的 `deriveGateEvidence`）：对手牌表的唯一 run-dir 来源 = **对手计划归档**
// `plan.side<1-side>.json` 的 `context.deckCode`。而 `plan:batch` 只在
// `opponent.type === "plan"` 时才归档 `plan.side1.json`；**`opponent={type:"baseline"}` +
// `side=0`** 的批（reflect 的常见形态）目录里只有 `plan.side0.json` ⇒ 推导必然 fail-fast
// （「读不出对手牌表：证据目录 … 无对手计划归档且未给 --opponent-deck <code>」）⇒ 闸一局未跑
// 被折成 `inconclusive` + `gateVerdict="error"`。真机实证见
// `output/l1-integration-battles-20261010/RUN-LOG.md` §4.3/§6-1（同一请求只补
// `--opponent-deck` 即真实跑出 adopt，n=20、Δ=55pp）。
//
// ## 修复 = 调用方（reflect 的闸请求构造）先解析对手牌表，再走 `plan:gate` 已有的显式通道
//
// `plan:gate` 的 `--opponent-deck` 本来就是为这一情形准备的回落通道（`deriveGateEvidence`：
// run-dir 推不出 ⇒ 回落显式值 + warning），reflect 侧没接上而已。本节的
// `readGateOpponentDeck` 就是那个"先解析"（**读侧、只读、零跑局**），请求构造把结果放进
// 增量可选键 `opponentDeckCode`，`createPlanGateExecutor` 透传给 `runPlanGate` 的
// `opponentDeckCode`。
//
// ## run 目录里对手牌表的可读来源（逐级；键名实测于 `batches/budget/`，勿凭记忆改）
//
// 1. **对手计划归档**（`plan.side<1-side>.json`）存在 ⇒ **不显式传**（返回 `null`），
//    照旧让 `deriveGateEvidence` 从归档推导 ⇒ 计划型对手路径**逐字节不变**。
// 2. **`summary.json.opponentDeckCode`**（若产物带该键；`plan:batch` 今日**不写**该键，
//    此处只为将来兼容而留的**更高优先级**通道）。
// 3. **逐局 trace**（`<game-NNNN>/plan_trace.json`，`plan:batch` 恒写）：`deckCodes` =
//    **本局实际座位序** `[side0 的牌表, side1 的牌表]`（batch-runner 的 `gameDeckCodes`，
//    `alternateFirstPlayer` 的交替局两侧互换），`side` = 本局主计划执舵位 ⇒
//    对手牌表 = `deckCodes[1 - (trace.side ?? 请求 side)]`。
//    **自洽闸**：`deckCodes[自己那格]` 必须等于该目录归档的自己那棵树
//    （`plan.side<N>.json` 的 `context.deckCode`）——不等说明 run 目录混装过（或不是本计划的
//    证据），**不采用**（宁可 fail-fast 留 error，也不拿错牌表测出"看着像真的"读数）。
// 4. 都读不出 ⇒ `deckCode: null` + `source: "none"` ⇒ 闸照既有语义 fail-fast ⇒
//    该组 `inconclusive` + `gateVerdict="error"` + note 带 `:error` 标记（见 `adoptionNoteOf`）。
//
// 自己侧 = 请求侧别还是归档侧别：与 `deriveGateEvidence` 同一判据（`plan.side<N>.json` 的
// `planId` 与 `basePlanId` 比对；镜像自比批两侧都相等 ⇒ 按请求侧）。这样 side=1 的证据目录也
// 不会把"自己那棵树"误当对手归档。

/** 证据目录里对手牌表的可读来源（`archived-plan` ⇒ 不显式传，交给 `plan:gate` 推导） */
export type GateOpponentDeckSource = "archived-plan" | "summary" | "trace" | "none"

export interface GateOpponentDeckReading {
  /** 要显式传给 `plan:gate` 的对手牌表；`null` = 不显式传（归档可推导 / 或读不出） */
  deckCode: string | null
  source: GateOpponentDeckSource
  /** 一行中英混排诊断（读出的来源明细 / 读不出时明写缺什么；供调用方日志与单测） */
  detail: string
}

async function readJsonOrNull(path: string): Promise<Record<string, unknown> | null> {
  try {
    return asRecord(JSON.parse(await readFile(path, "utf-8")))
  } catch {
    return null
  }
}

/** `game-<NNNN>` 逐局目录名（升序 ⇒ 解析结果确定性、逐位可复现） */
function gameDirNamesOf(entries: readonly Dirent[]): string[] {
  return entries.filter((e) => e.isDirectory() && /^game-\d+$/.test(e.name)).map((e) => e.name).sort()
}

/**
 * 证据 run 目录 → 对手牌表（**只读、零跑局、确定性**）。逐级来源与自洽闸见本节文件头。
 * `basePlanId` 用来判"自己那棵树"（与 `deriveGateEvidence` 的 side 判据同源）；缺省按请求
 * `side`。
 */
export async function readGateOpponentDeck(input: {
  runDir: string
  side: 0 | 1
  /** 本轮/本组的基线树 planId（判对自己那格；缺省 ⇒ 一律按请求 side） */
  basePlanId?: string
}): Promise<GateOpponentDeckReading> {
  const dir = resolve(input.runDir)
  const [side0, side1] = await Promise.all([
    readJsonOrNull(join(dir, "plan.side0.json")),
    readJsonOrNull(join(dir, "plan.side1.json")),
  ])
  // 自己侧判据（与 `deriveGateEvidence` 的 planId 比对同源）：镜像自比批 ⇒ 按请求 side
  const id0 = planIdOfPlan(side0)
  const id1 = planIdOfPlan(side1)
  const base = input.basePlanId
  const selfSide: 0 | 1 = base !== undefined && id0 === base && id1 !== base
    ? 0
    : base !== undefined && id1 === base && id0 !== base
      ? 1
      : input.side
  const opponentSide = (1 - selfSide) as 0 | 1
  const opponentArchive = opponentSide === 0 ? side0 : side1
  if (opponentArchive !== null) {
    return {
      deckCode: null,
      source: "archived-plan",
      detail: `证据目录 ${dir} 有对手计划归档 plan.side${opponentSide}.json ⇒ 对手牌表照旧由 plan:gate 的 deriveGateEvidence 从归档推导（不显式传，旧路径逐字节不变）`,
    }
  }

  const summary = await readJsonOrNull(join(dir, "summary.json"))
  const summaryDeck = summary === null ? null : strOf(summary.opponentDeckCode)
  if (summaryDeck !== null) {
    return {
      deckCode: summaryDeck,
      source: "summary",
      detail: `证据目录 ${dir} 无对手计划归档 ⇒ 对手牌表取自 summary.json.opponentDeckCode（${summaryDeck.slice(0, 16)}…）`,
    }
  }

  const selfDeck = deckCodeOfPlan(selfSide === 0 ? side0 : side1)
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const game of gameDirNamesOf(entries)) {
    const trace = await readJsonOrNull(join(dir, game, "plan_trace.json"))
    if (trace === null) continue
    const codes = trace.deckCodes
    if (!Array.isArray(codes) || codes.length < 2) continue
    const traceSide = numOf(trace.side)
    const selfIdx: 0 | 1 = traceSide === 0 || traceSide === 1 ? traceSide : selfSide
    const self = strOf(codes[selfIdx])
    const opponent = strOf(codes[1 - selfIdx])
    if (opponent === null) continue
    if (selfDeck !== null && self !== null && self !== selfDeck) continue
    return {
      deckCode: opponent,
      source: "trace",
      detail: `证据目录 ${dir} 无对手计划归档（baseline 对手）⇒ 对手牌表取自 ${game}/plan_trace.json 的 deckCodes[${1 - selfIdx}]`
        + `（逐局 trace 的实际座位序；自己那格 deckCodes[${selfIdx}] 与归档树 plan.side${selfSide}.json 的 deckCode ${selfDeck === null ? "缺（未做自洽闸）" : "一致"}）`,
    }
  }

  return {
    deckCode: null,
    source: "none",
    detail: `证据目录 ${dir} 读不出对手牌表：无对手计划归档 plan.side${opponentSide}.json、summary.json 无 opponentDeckCode、`
      + `逐局 plan_trace.json 也读不出牌表序（或缺/不自洽）⇒ 该组闸将 fail-fast 折成 inconclusive + gateVerdict=error（note 带 :error 标记）`,
  }
}

// ── ① 请求构造（纯函数）────────────────────────────────────────────────

/** 逐组子目录名：只留文件系统安全的字符（label 来自目录 basename，仍规范化一次） */
export function sanitizeGateLabel(label: string): string {
  const safe = label.replace(/[^A-Za-z0-9._-]/g, "_")
  return safe === "" || safe === "." || safe === ".." ? "group" : safe
}

/**
 * 纯函数：reflect 侧证据组 + 修订树 → 逐组跑闸请求（**组序 = 输入序**，报告可逐位复现）。
 * `outDirRoot` 由调用方给（单树 `<out>.strength-gate` / portfolio `<out>/strength-gate`）。
 * 组上的 `opponentDeckCode`（增量可选，来自 `readGateOpponentDeck`）逐组透传；缺省 ⇒ 请求里
 * **不出现该键**（旧调用方与旧路径逐字节不变）。
 */
export function strengthGateRequestsOf(input: {
  groups: readonly StrengthGateEvidenceGroup[]
  revisedPlan: GamePlanV1
  side: 0 | 1
  outDirRoot: string
  games?: number
  seedBase?: number
  alpha?: number
  minEffect?: number
  concurrency?: number
  traceSignatures?: "full" | "lean"
  force?: boolean
}): StrengthGateGroupRequest[] {
  return input.groups.map((g) => ({
    label: g.label,
    runDir: g.dir,
    basePlan: g.plan,
    revisedPlan: input.revisedPlan,
    side: input.side,
    games: input.games ?? STRENGTH_GATE_DEFAULTS.games,
    seedBase: g.seedBase ?? input.seedBase ?? STRENGTH_GATE_DEFAULTS.seedBase,
    alpha: input.alpha ?? STRENGTH_GATE_DEFAULTS.alpha,
    minEffect: input.minEffect ?? STRENGTH_GATE_DEFAULTS.minEffect,
    concurrency: input.concurrency ?? STRENGTH_GATE_DEFAULTS.concurrency,
    traceSignatures: input.traceSignatures ?? "lean",
    force: input.force === true,
    ...(g.opponentDeckCode !== undefined ? { opponentDeckCode: g.opponentDeckCode } : {}),
    outDir: join(input.outDirRoot, sanitizeGateLabel(g.label)),
  }))
}

// ── ①b portfolio 层化请求构造（组 × 层；纯函数）─────────────────────────

/** portfolio 某一层的证据（闸的 `--base` × `--revised`） */
export interface StrengthGateLayerEvidence {
  /** 层键：`general` / `single:<label>`（与 `rule-key.ts` 的层前缀同域） */
  layer: string
  /** 该层在**该组证据**里的归档基线树（= 闸的 `--base`） */
  basePlan: GamePlanV1
  /** 本轮该层树（= 闸的 `--revised`） */
  revisedPlan: GamePlanV1
}

/** portfolio 逐组证据（组序 = 输入序；`layers` 只放**该组真的执舵过**的层） */
export interface StrengthGatePortfolioGroupEvidence {
  label: string
  dir: string
  seedBase?: number | null
  /** 本组路由生效层（`general` / `single:<label>`；**仅审计标注**，不参与请求构造） */
  routedLayer?: string
  /** **增量可选**：该组证据目录解析出的对手牌表（同 `StrengthGateEvidenceGroup.opponentDeckCode`） */
  opponentDeckCode?: string
  layers: readonly StrengthGateLayerEvidence[]
}

/** 被跳过的零修订层（报告单列；不进汇总） */
export interface StrengthGateUnchangedLayer {
  label: string
  layer: string
}

/**
 * 层是否**含修订**：判据与 `plan:gate` 的零修订判据（`run-plan-gate.ts` 的 `noOp`）
 * **同源**、与单树分支的 `noRevision` 同族——**声明 planId 与内容寻址 id 任一相等 ⇒ 零修订**
 * （闸对该层恒给 `no-op ⇒ rejected`，故它不是测量对象）。
 *
 * ⚠️ 必须查**两**条等式（2026-10-09 LLM 冒烟实测的缺陷修复）：归档/清单里的旧产物声明
 * planId 可能落后于当前内容寻址口径（H12：`computePlanId` 剔除 `planId`/`parentPlanId`/
 * `createdAt`/`sampling`）——实测 `tournament-48-flash` 的 manifest single 树声明
 * `0000ac438824` 而内容哈希 = `f904d58a83d6`，而同一棵树经一轮 `finalizeMerged` 后声明值
 * 已被刷新。**只比声明值**会把零修订层误判成"有修订"，送去测必然 `no-op ⇒ rejected` ⇒
 * 把「只改了一层」的合法修订**整轮否决**（真机实测：第一轮 final 因此被拒、白烧一轮
 * gatedFinals 预算 + 40 局）。
 */
export function layerHasRevision(layer: StrengthGateLayerEvidence): boolean {
  if (layer.basePlan.planId === layer.revisedPlan.planId) return false
  return computePlanId(layer.basePlan) !== computePlanId(layer.revisedPlan)
}

/** 请求 label = `<组>:<层>`（组与层两个维度都要能在报告/子目录名里反查） */
export function strengthGatePortfolioLabelOf(groupLabel: string, layer: string): string {
  return `${groupLabel}:${layer}`
}

/** portfolio 请求构造结果（请求 + 被跳过的零修订层；二者互斥地覆盖全部输入层） */
export interface StrengthGatePortfolioPlan {
  requests: StrengthGateGroupRequest[]
  /** 零修订层：不构造请求、不调执行器、不进汇总（报告里单列一行） */
  unchanged: StrengthGateUnchangedLayer[]
}

/**
 * 纯函数：portfolio 逐组 × 逐层证据 → 逐（组, 层）跑闸请求（**组序与层序都 = 输入序**，
 * 报告可逐位复现）。零修订层进 `unchanged`、不产生请求（理由见文件头的"零修订层必须跳过"）。
 * `outDirRoot` 由调用方给（reflect 的 portfolio 形态 = `<out>/strength-gate`）。
 *
 * 防御：同一 `<组>:<层>` 键只产**一个**请求（首次出现者胜）——请求 label 也是产物子目录名
 * （`sanitizeGateLabel`），重复键会让两批对局写进同一目录、互相覆盖闸产物并白烧局数。
 * 调用方（reflect 的 `strengthGatePortfolioGroupsOf`）逐组只给 `general` + 一个路由命中的
 * `single:<label>`，故正常路径不会出现重复键。
 */
export function strengthGatePortfolioRequestsOf(input: {
  groups: readonly StrengthGatePortfolioGroupEvidence[]
  side: 0 | 1
  outDirRoot: string
  games?: number
  seedBase?: number
  alpha?: number
  minEffect?: number
  concurrency?: number
  traceSignatures?: "full" | "lean"
  force?: boolean
}): StrengthGatePortfolioPlan {
  const requests: StrengthGateGroupRequest[] = []
  const unchanged: StrengthGateUnchangedLayer[] = []
  const seen = new Set<string>()
  for (const g of input.groups) {
    for (const layer of g.layers) {
      if (!layerHasRevision(layer)) {
        unchanged.push({ label: g.label, layer: layer.layer })
        continue
      }
      const label = strengthGatePortfolioLabelOf(g.label, layer.layer)
      if (seen.has(label)) continue
      seen.add(label)
      requests.push({
        label,
        runDir: g.dir,
        basePlan: layer.basePlan,
        revisedPlan: layer.revisedPlan,
        side: input.side,
        games: input.games ?? STRENGTH_GATE_DEFAULTS.games,
        seedBase: g.seedBase ?? input.seedBase ?? STRENGTH_GATE_DEFAULTS.seedBase,
        alpha: input.alpha ?? STRENGTH_GATE_DEFAULTS.alpha,
        minEffect: input.minEffect ?? STRENGTH_GATE_DEFAULTS.minEffect,
        concurrency: input.concurrency ?? STRENGTH_GATE_DEFAULTS.concurrency,
        traceSignatures: input.traceSignatures ?? "lean",
        force: input.force === true,
        ...(g.opponentDeckCode !== undefined ? { opponentDeckCode: g.opponentDeckCode } : {}),
        outDir: join(input.outDirRoot, sanitizeGateLabel(label)),
      })
    }
  }
  return { requests, unchanged }
}

// ── ② 真实执行器（可注入；缺省 = plan:gate 同一实现）────────────────────

export interface PlanGateExecutorDeps {
  /** 跑闸实现（缺省 = `runPlanGate`，与 `pnpm run plan:gate` 同一函数）；单测注入假实现 */
  runGate?: (args: PlanGateCliArgs) => Promise<PlanGateReport>
}

/**
 * `plan:gate` 三区 → reflect 三区（含 N≥20 硬闸：`n < minPairs` 的 `adopt` 降级 inconclusive）。
 * `reject` / `no-op` 一律 `rejected`（**不套 N≥20**，理由见文件头）。
 */
export function gateReportToOutcome(
  label: string,
  report: PlanGateReport,
  options: { minPairs?: number; outDir?: string | null } = {},
): StrengthGateGroupOutcome {
  const minPairs = options.minPairs ?? STRENGTH_GATE_DEFAULTS.minPairs
  const n = report.paired.n
  const ci = report.paired.ci
  const common = {
    label,
    gateVerdict: report.verdict,
    pairs: n,
    meanDiffPp: report.paired.meanDiffPp,
    // ③ 接线（2026-10-09 L1-4 遗留）：配对回合差透传——`PlanGateReport.rounds` 是增量可选键，
    // 旧闸产物无之 ⇒ `undefined?.diffAvg ?? null` = null（无读数，不编造 0）。
    avgRounds: report.rounds?.diffAvg ?? null,
    ciLowerPp: ci === null ? null : ci.lower * 100,
    ciUpperPp: ci === null ? null : ci.upper * 100,
    gateAdoptionBlocked: report.adoptionBlocked,
    ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
  }
  if (report.verdict === "adopt" && n < minPairs) {
    return {
      ...common,
      verdict: "inconclusive",
      reason: `plan:gate adopt 但配对 n=${n} < ${minPairs}（ablate-criteria 的 N≥20 纪律：样本不足不下正面结论）`,
    }
  }
  if (report.verdict === "adopt") {
    return { ...common, verdict: "supported", reason: `plan:gate adopt：CI 下界 ${fmtPp(ci === null ? null : ci.lower * 100)} > --min-effect ${fmtPp(report.params.minEffect * 100)}（n=${n}）` }
  }
  if (report.verdict === "reject" || report.verdict === "no-op") {
    return { ...common, verdict: "rejected", reason: `plan:gate ${report.verdict}：修订不升（或零修订），拒绝采纳（n=${n}）` }
  }
  return {
    ...common,
    verdict: "inconclusive",
    reason: `plan:gate inconclusive：${report.verdictGuard === null ? "CI 跨阈" : `守卫 ${report.verdictGuard}`}（n=${n}）⇒ 局数不足，不能判定"显著更强"`,
  }
}

function fmtPp(x: number | null): string {
  return x === null ? "n/a" : `${x.toFixed(1)}pp`
}

/** 计划文件内容（闸只吃文件；确定性序列化，逐位可复现） */
function planFileBody(plan: GamePlanV1): string {
  return `${JSON.stringify(plan, null, 2)}\n`
}

/**
 * 真实执行器：把「该组归档基线树 + 本轮修订树」写成临时计划文件 → 调 `runPlanGate`
 * （`--base` / `--revised` / `--run-dir` / `--side` / `--games` / `--seed-base` / `--min-effect`）
 * → 三区映射。
 *
 * 写入边界 = `req.outDir`（`base.json` / `candidate.json` / `gate/` 报告），证据目录只读。
 * 单测只注入 `deps.runGate` 假实现（**不真跑对局**）。
 */
export function createPlanGateExecutor(deps: PlanGateExecutorDeps = {}): StrengthGateExecutor {
  const runGate = deps.runGate ?? runPlanGate
  return async (req: StrengthGateGroupRequest): Promise<StrengthGateGroupOutcome> => {
    await mkdir(req.outDir, { recursive: true })
    const basePlanFile = join(req.outDir, "base.json")
    const revisedPlanFile = join(req.outDir, "candidate.json")
    await writeFile(basePlanFile, planFileBody(req.basePlan), "utf-8")
    await writeFile(revisedPlanFile, planFileBody(req.revisedPlan), "utf-8")
    const gateOutDir = join(req.outDir, "gate")
    const report = await runGate({
      basePlanFile,
      revisedPlanFile,
      // 对局一致性（side / 对手 / 版本）由证据目录推导——与 `pnpm run plan:gate --run-dir …` 同口径
      runDir: req.runDir,
      games: req.games,
      seedBase: req.seedBase,
      outDir: gateOutDir,
      // **对手牌表**：请求带显式值就用它（baseline 对手的 run 目录推不出对手牌表 —— 2026-10-10
      // 基建缺陷修复，见文件头 ①c）；缺省 = `null`（`plan:gate` 从 plan.side<1-side>.json 推导，
      // 修复前行为逐字节不变：run-dir 推导优先于显式值，两者一致时连 warning 都不产生）。
      opponentDeckCode: req.opponentDeckCode ?? null,
      side: req.side,
      gameVersion: null,
      alpha: req.alpha,
      minEffect: req.minEffect,
      concurrency: req.concurrency,
      traceSignatures: req.traceSignatures,
      force: req.force,
      allowOpponentMismatch: false,
      stall: { ...GATE_DEFAULTS.stall, maxRounds: DEFAULT_MAX_ROUNDS },
    })
    return gateReportToOutcome(req.label, report, { outDir: gateOutDir })
  }
}

// ── ③ 汇总裁决（逐组 → reflect 一个 verdict）────────────────────────────

export interface StrengthGateDecision {
  verdict: StrengthGateVerdict
  /** 是否阻止采纳（仅 `rejected`；`inconclusive` 与 `supported` 放行） */
  blocked: boolean
  /** 放行留痕（仅 `inconclusive`，与 plan:gate 的"实用档放行但留痕"同纪律） */
  adoptionNote?: string
  /** 进 finalGate report 的英文行（`off` ⇒ 不产生决策，本层不涉及） */
  lines: string[]
  groups: StrengthGateGroupOutcome[]
}

/**
 * 纯函数：多组汇总。**rejected 支配**（任一组否决 ⇒ 整轮否决）＞ 全组 supported ⇒ supported
 * ＞ 其余（含 0 组、任一组 inconclusive）⇒ inconclusive。
 * 理由：`rejected` = "这一组证据的配对下界不升"，是唯一的否定性机械读数；跨组取"哪一组更宽"
 * 没有共同尺度（不同对手/牌表），故不支持"多数票"。
 */
export function summarizeStrengthGate(
  outcomes: readonly StrengthGateGroupOutcome[],
  options: { debug?: boolean; unchanged?: readonly StrengthGateUnchangedLayer[] } = {},
): StrengthGateDecision {
  const groups = [...outcomes]
  const rejected = groups.filter((g) => g.verdict === "rejected")
  const supported = groups.filter((g) => g.verdict === "supported")
  const verdict: StrengthGateVerdict = groups.length === 0
    ? "inconclusive"
    : rejected.length > 0
      ? "rejected"
      : supported.length === groups.length ? "supported" : "inconclusive"
  const header = `Strength gate (plan:gate paired protocol, N≥${STRENGTH_GATE_DEFAULTS.minPairs} discipline): `
    + `${groups.length} group(s) · verdict=${verdict}`
  const lines = [header, ...groups.map((g, i) => `  - [${i + 1}/${groups.length}] ${groupLine(g, options.debug === true)}`)]
  if (groups.length === 0) lines.push("  - (no evidence groups: nothing to measure ⇒ inconclusive)")
  // portfolio 层化：零修订层不测（`plan:gate` 对零修订恒 no-op ⇒ rejected，送去测会把
  // "只改了一层"的合法修订一票否决）⇒ 单列一行留痕（审计要能看出"哪些层没进测量"）。
  if (options.unchanged !== undefined && options.unchanged.length > 0) {
    lines.push(`  - unchanged layer(s) not measured (zero revision ⇒ not a measurement object): ${options.unchanged.map((u) => strengthGatePortfolioLabelOf(u.label, u.layer)).join(", ")}`)
  }
  // 失败臂单列一行：`gateVerdict="error"` = **闸根本没跑成**（与"跑过但不确定"是两回事），
  // 报告读侧也要能一眼分开（note 侧的可分辨位 = `:error` 后缀，见 `adoptionNoteOf`）。
  const errored = groups.filter((g) => g.gateVerdict === "error")
  if (errored.length > 0) {
    lines.push(`  - ⚠️ gateVerdict=error on ${errored.length}/${groups.length} group(s): the gate never ran (infrastructure failure — NOT "measured but inconclusive"): ${errored.map((g) => g.label).join(", ")}`)
  }
  if (verdict === "rejected") {
    lines.push(`Adoption: rejected by ${rejected.map((g) => g.label).join(", ")} ⇒ this final is refused. Revise the plan (or re-run with the gate off if the evidence chain itself is broken).`)
  } else if (verdict === "inconclusive") {
    lines.push("Adoption: inconclusive (no strength evidence) ⇒ accepted with a recorded note (plan.sampling.adoptionNote).")
  } else {
    lines.push("Adoption: supported by every evidence group ⇒ accepted.")
  }
  const decision: StrengthGateDecision = {
    verdict,
    blocked: verdict === "rejected",
    lines,
    groups,
  }
  if (verdict === "inconclusive") {
    decision.adoptionNote = adoptionNoteOf(groups)
  }
  return decision
}

function groupLine(g: StrengthGateGroupOutcome, debug: boolean): string {
  const parts = [
    g.label,
    g.verdict,
    `gate=${g.gateVerdict}`,
    `n=${g.pairs === null ? "n/a" : g.pairs}`,
    `mean Δ=${fmtPp(g.meanDiffPp)}`,
    g.ciLowerPp === null || g.ciUpperPp === null ? "CI=n/a" : `CI=[${g.ciLowerPp.toFixed(1)}, ${g.ciUpperPp.toFixed(1)}]pp`,
    g.reason,
  ]
  if (debug && g.outDir !== undefined && g.outDir !== null) parts.push(`out=${g.outDir}`)
  return parts.join(" · ")
}

/**
 * 放行留痕：机器可读 token（与 `plan:gate` 的 `adoptionNote` 同词）+ 逐组读数。
 *
 * **两条判别位（读 note 的人必须能机械区分三种情形）**：
 * - `label:verdict(n=…)`（带 `(n=…)`）= **真跑过配对**（n = 逐种子配对数；"测了但不确定"）；
 * - `label:inconclusive`（无 `(n=…)`、无 `:error`）= 跑过但**零配对读数**（守卫 / `n=0`）；
 * - `label:inconclusive:error`（= `gateVerdict === "error"`）= **根本没测成**（闸执行器抛错：
 *   对手牌表读不出 / 版本错配 / fail-fast 断言 …）。
 *
 * `:error` 后缀是 2026-10-10 补的（此前 error 与"跑过但零配对"共用同一 token 家族、只能靠
 * 缺 `(n=…)` 侧面猜，真机事故见 `output/l1-integration-battles-20261010/RUN-LOG.md` §4.5：
 * 一条 "闸执行失败" 的 note 被读成"无强度证据"贴在显著更强的修订树上）。
 */
export function adoptionNoteOf(outcomes: readonly StrengthGateGroupOutcome[]): string {
  const detail = outcomes.length === 0
    ? "no evidence groups"
    : outcomes.map((g) => `${g.label}:${g.verdict}${g.gateVerdict === "error" ? ":error" : ""}${g.pairs === null ? "" : `(n=${g.pairs})`}`).join(" ")
  return `inconclusive-adopted-without-strength-evidence (strength-gate: ${detail})`
}

/**
 * 「逐组跑闸 → 汇总裁决」的唯一入口。
 * - `mode === "off"` ⇒ **返回 null**：不构造请求、**不调执行器**、无任何输出（零行为差）。
 * - 执行器抛错 ⇒ 该组 `inconclusive` + `gateVerdict="error"`（失败语义见文件头）。
 */
export async function evaluateStrengthGate(input: {
  mode: StrengthGateMode
  requests: readonly StrengthGateGroupRequest[]
  /** portfolio：零修订层（进报告一行，**不参与汇总裁决**） */
  unchanged?: readonly StrengthGateUnchangedLayer[]
  executor?: StrengthGateExecutor
}): Promise<StrengthGateDecision | null> {
  if (input.mode === "off") return null
  const executor = input.executor ?? createPlanGateExecutor()
  const outcomes: StrengthGateGroupOutcome[] = []
  for (const req of input.requests) {
    try {
      outcomes.push(await executor(req))
    } catch (e) {
      outcomes.push({
        label: req.label,
        verdict: "inconclusive",
        gateVerdict: "error",
        pairs: null,
        meanDiffPp: null,
        ciLowerPp: null,
        ciUpperPp: null,
        reason: `闸执行失败（按 inconclusive 放行留痕，不因基建错误阻断进化链；note 带 :error 标记）：${e instanceof Error ? e.message : String(e)}`,
        outDir: req.outDir,
      })
    }
  }
  return summarizeStrengthGate(outcomes, input.unchanged !== undefined ? { unchanged: input.unchanged } : {})
}

// ── finalGate 侧薄接线（可单测：off 零行为差 / 拒 / 放行留痕）────────────

export interface StrengthGateFinalPass {
  /** finalGate 是否放行（off / supported / inconclusive ⇒ true；rejected ⇒ false） */
  pass: boolean
  /** 追加到 finalGate report 的行（**off ⇒ 空数组** ⇒ 报告逐字节不变） */
  lines: string[]
  /** 放行留痕（仅 inconclusive；调用方写入产物） */
  adoptionNote?: string
  /** off ⇒ null（"闸没跑过"与"跑了得 inconclusive"在产物上可分辨） */
  decision: StrengthGateDecision | null
}

/**
 * finalGate 单树分支的追加闸：`planId` 检查通过后调用。
 * `pass=false` ⇒ finalGate 拒（模型再修订或第 3 次 final 强制放行，与既有打回语义一致）。
 */
export async function gateFinalPass(input: {
  mode: StrengthGateMode
  requests: readonly StrengthGateGroupRequest[]
  /** portfolio：零修订层（进报告一行，不参与汇总） */
  unchanged?: readonly StrengthGateUnchangedLayer[]
  executor?: StrengthGateExecutor
}): Promise<StrengthGateFinalPass> {
  const decision = await evaluateStrengthGate(input)
  if (decision === null) return { pass: true, lines: [], decision: null }
  const pass: StrengthGateFinalPass = { pass: !decision.blocked, lines: decision.lines, decision }
  if (decision.adoptionNote !== undefined) pass.adoptionNote = decision.adoptionNote
  return pass
}

/** 报告拼接：`lines` 为空（off）⇒ **原样返回**（逐字节不变是硬约束） */
export function appendGateReport(baseReport: string, lines: readonly string[]): string {
  return lines.length === 0 ? baseReport : `${baseReport}\n${lines.join("\n")}`
}
