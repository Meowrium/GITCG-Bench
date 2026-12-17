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
 * opening-probe — **同种子配对的机制端点闸（L1，判别层）纯函数**
 * （设计 = `output/laixiao-vs-shuizao-20260921/OPENING-EVIDENCE-DESIGN.md` §3.2 / §3.4）。
 *
 * 一句话：对**同一 seedBase** 的 base 臂与候选 opening 臂逐种子配对，算**该 intervention 的
 * 直接机械后果**（chooseActive→R1 伤害输出；mulligan→留牌在 R1 的实际打出数；
 * reroll→R1 骰面可用率）的差分，按**预注册主端点**判 `mechanism-*`。
 *
 * 三条硬纪律（写进代码、段文案与测试）：
 * 1. **机制端点不是强度**：`mechanism-shift` / `mechanism-flag` 只授权"提这个 op 并说明机制
 *    理由"，**不授权**任何"这棵树更强"的陈述（判定词汇刻意与 `adopt/reject` 完全分离）；
 * 2. **多重比较必须报告**：主端点写死在 `OPENING_PRIMARY_ENDPOINTS`（不按 run 挑），
 *    阈值 = α/3（3 节预注册的 Bonferroni）+ 单侧符号检验的**符号一致**要求；
 * 3. **flip-gate 先行**：候选臂必须在 ≥50% 的种子上真的产出了不同的 opening 决策，
 *    否则判 `no-flip` 且**不得报端点差**（否则读数不是 opening 造成的）。
 *
 * 副产物（设计 §3.2 步骤 3 / §4.3 第 3 条）：描述层读数会**主动误导**（把首发太脆当成
 * "换首发"的理由，而配对端点显示换首发不改变 R1 掉血、只损失 R1 输出）⇒ 段文案必须
 * 同时输出"改成 X"与"不要改成 X"两种结论及其可核对数字。
 *
 * 只读、纯函数、零 IO（CLI 在 `cli/run-plan-opening-probe.ts`）。
 */

import { canonicalJsonOf } from "./opening-candidate.js"
import { candidateMechanismDiffOf, type PlanDiffEntry } from "./plan-diff.js"
import { Z_MDE80 } from "./protocol-v3.js"
import { bootstrapPercentileCiOf, type GateCi } from "./plan-gate.js"
import {
  combatStatusAtRoundStartOf,
  damageThroughRoundOf,
  equipmentAttachedBeforeRoundOf,
  medianOf,
  reactionCountOf,
  skillUseCountOf,
  summarizeOpeningOutcomes,
  type OpeningOutcomeProfile,
  type OpeningOutcomeRow,
  type OpeningPointCoverage,
  type OpeningSectionName,
} from "./opening-outcome.js"

// ── 报告 schema 与可诊断阻塞记录（契约常量在轻量模块里，这里 re-export）────

export {
  OPENING_PROBE_BLOCKED_FILE,
  OPENING_PROBE_BLOCKED_SCHEMA,
  OPENING_PROBE_SCHEMA,
  openingProbeBlockedRecordOf,
  type OpeningProbeBlockedReason,
  type OpeningProbeBlockedRecord,
} from "./opening-probe-contract.js"

// ── 预注册主端点表（写死在代码里，不按 run 挑）────────────────────────

/** 一个 endpooint 的倾向（"高者优" = 候选更高更好） */
export type OpeningEndpointPreference = "higher" | "lower"

/**
 * 通用机制端点键（P1-6）：不写死任何角色/技能/装备/反应 id，按**牌组与计划派生**的
 * `OpeningMechanicSpec` 声明（见 `opening-outcome.ts` 的 `deriveOpeningMechanicSpec`）。
 * 语法（1 基闭区间回合窗口）：
 * - `skillUses:<characterDefId>:<skillDefId>:<from>-<to>`
 * - `equipmentBefore:<characterDefId>:<entityDefId>:<beforeRound>`
 * - `reaction:<reactionType>:<own|opp>:<from>-<to>`
 * - `damage:<attributionDefId>:<from>-<to>`
 * - `combatStatus:<defId>:<round>`
 *
 * 读数是**描述量**（与旧机制端点同层）：窗口不可读 / 无通用事实 ⇒ `null`（insufficient），
 * 不补 0；旧 A/B 端点（`OPENING_MECHANICS_ENDPOINT_KEYS`）照旧由旧投影产出。
 */
export type OpeningGenericMechanicEndpointKey =
  | `skillUses:${number}:${number}:${number}-${number}`
  | `equipmentBefore:${number}:${number}:${number}`
  | `reaction:${number}:${"own" | "opp"}:${number}-${number}`
  | `damage:${number}:${number}-${number}`
  | `combatStatus:${number}:${number}`

/** 旧（写死 A/B 牌组）端点键：`OpeningOutcomeRow` 的数值字段 / `mechanics` 子对象 / `winner` */
export type OpeningLegacyEndpointKey =
  | "dealtR1"
  | "hurtR1"
  | "actHpEndR1"
  | "diceLeftR1"
  | "diceUsableR1"
  | "keptCardsPlayedR1"
  | "actionsR1"
  | "winner"
  | OpeningMechanicsEndpointKey

/**
 * 机制事实端点（第二次读数层；值来自 `OpeningOutcomeRow.mechanics`）。
 * 这些端点只在**预注册**里出现（缺省主端点表不变），方向由预注册写死。
 */
export type OpeningMechanicsEndpointKey =
  | "dealtThroughR3"
  | "chongyunEInR2"
  | "frostFieldAtR3Start"
  | "sayuWolfBeforeR3"
  | "sayuDealtThroughR3"
  | "freezeR2R3"
  | "yelanBurstByT2End"

/** 端点键 = 旧写死键 ∪ 通用机制键（`isOpeningEndpointKey` 的单一入口） */
export type OpeningEndpointKey = OpeningLegacyEndpointKey | OpeningGenericMechanicEndpointKey

const OPENING_GENERIC_ENDPOINT_PATTERNS: readonly RegExp[] = [
  /^skillUses:\d+:\d+:\d+-\d+$/,
  /^equipmentBefore:\d+:\d+:\d+$/,
  /^reaction:\d+:(own|opp):\d+-\d+$/,
  /^damage:\d+:\d+-\d+$/,
  /^combatStatus:\d+:\d+$/,
]

/** 纯函数：通用机制端点键（语法合法即可；具体窗口由读数器判 insufficient） */
export function isGenericMechanicEndpointKey(raw: unknown): raw is OpeningGenericMechanicEndpointKey {
  return typeof raw === "string" && OPENING_GENERIC_ENDPOINT_PATTERNS.some((pattern) => pattern.test(raw))
}

/** 全部**旧**合法端点键（预注册文件也可以声明通用键；本表只列写死的 A/B 投影） */
export const OPENING_ENDPOINT_KEYS: readonly OpeningLegacyEndpointKey[] = [
  "dealtR1",
  "hurtR1",
  "actHpEndR1",
  "diceLeftR1",
  "diceUsableR1",
  "keptCardsPlayedR1",
  "actionsR1",
  "winner",
  "dealtThroughR3",
  "chongyunEInR2",
  "frostFieldAtR3Start",
  "sayuWolfBeforeR3",
  "sayuDealtThroughR3",
  "freezeR2R3",
  "yelanBurstByT2End",
]

const OPENING_ENDPOINT_KEY_SET: ReadonlySet<string> = new Set(OPENING_ENDPOINT_KEYS)

/** 纯函数：端点键是否合法（预注册解析用；旧写死键 ∪ 通用机制键） */
export function isOpeningEndpointKey(raw: unknown): raw is OpeningEndpointKey {
  return (typeof raw === "string" && OPENING_ENDPOINT_KEY_SET.has(raw)) || isGenericMechanicEndpointKey(raw)
}

/** 机制事实端点的集合（值来自 `row.mechanics`） */
export const OPENING_MECHANICS_ENDPOINT_KEYS: readonly OpeningMechanicsEndpointKey[] = [
  "dealtThroughR3",
  "chongyunEInR2",
  "frostFieldAtR3Start",
  "sayuWolfBeforeR3",
  "sayuDealtThroughR3",
  "freezeR2R3",
  "yelanBurstByT2End",
]

const OPENING_MECHANICS_ENDPOINT_KEY_SET: ReadonlySet<string> = new Set(OPENING_MECHANICS_ENDPOINT_KEYS)

/**
 * 纯函数：一行读数 → 某端点的数值（不可得 = null；`winner` 按 0.5 记分投影成 1/0）。
 * 旧端点读 `row[key]`（逐字节不变）；机制端点读 `row.mechanics`（可能为 null = 窗口不可读）。
 */
export function openingEndpointValueOf(row: OpeningOutcomeRow, endpoint: OpeningEndpointKey): number | null {
  if (isGenericMechanicEndpointKey(endpoint)) return genericMechanicEndpointValueOf(row, endpoint)
  if (endpoint === "winner") {
    if (row.winner === null) return null
    return row.winner === row.side ? 1 : 0
  }
  if (OPENING_MECHANICS_ENDPOINT_KEY_SET.has(endpoint)) {
    const value = row.mechanics[endpoint as OpeningMechanicsEndpointKey]
    return typeof value === "number" ? value : null
  }
  return row[endpoint as Exclude<OpeningLegacyEndpointKey, OpeningMechanicsEndpointKey | "winner">]
}

/**
 * 纯函数：通用机制端点 → 数值。
 *
 * 口径（与 `opening-outcome.ts` 的查询函数同源）：
 * - 无 `mechanics.facts`（旧旁档）⇒ `null` = insufficient（不补 0）；
 * - 窗口不可读（局没打到该回合）⇒ 查询函数返回 `null` ⇒ 配对剔除并计数，读成 insufficient；
 * - 通用键只做**观测投影**，不改任何旧端点、也不参与判定词汇。
 */
function genericMechanicEndpointValueOf(row: OpeningOutcomeRow, endpoint: OpeningGenericMechanicEndpointKey): number | null {
  const facts = row.mechanics.facts
  if (facts === undefined) return null
  const skill = /^skillUses:(\d+):(\d+):(\d+)-(\d+)$/.exec(endpoint)
  if (skill !== null) {
    return skillUseCountOf(facts, Number(skill[1]), Number(skill[2]), { fromRound: Number(skill[3]), toRound: Number(skill[4]) })
  }
  const equipment = /^equipmentBefore:(\d+):(\d+):(\d+)$/.exec(endpoint)
  if (equipment !== null) {
    return equipmentAttachedBeforeRoundOf(facts, Number(equipment[1]), Number(equipment[2]), Number(equipment[3]))
  }
  const reaction = /^reaction:(\d+):(own|opp):(\d+)-(\d+)$/.exec(endpoint)
  if (reaction !== null) {
    return reactionCountOf(facts, Number(reaction[1]), (reaction[2] === "own" ? "own" : "opponent") as "own" | "opponent", { fromRound: Number(reaction[3]), toRound: Number(reaction[4]) })
  }
  const damage = /^damage:(\d+):(\d+)-(\d+)$/.exec(endpoint)
  if (damage !== null) {
    return damageThroughRoundOf(facts, Number(damage[1]), { fromRound: Number(damage[2]), toRound: Number(damage[3]) })
  }
  const combatStatus = /^combatStatus:(\d+):(\d+)$/.exec(endpoint)
  if (combatStatus !== null) {
    return combatStatusAtRoundStartOf(facts, Number(combatStatus[1]), Number(combatStatus[2]))
  }
  return null
}

// ── 端点的回合上界（窗口解释的**单一来源**）────────────────────────────

/**
 * 旧（写死）端点的回合上界 = 该端点读数所覆盖的**最后一个回合**。
 *
 * 口径逐条（与 `opening-outcome.ts` / `opening-outcome-io.ts` 的投影一致，不另立解释）：
 * - `*R1` 族（`dealtR1` / `hurtR1` / `actHpEndR1` / `diceLeftR1` / `diceUsableR1` /
 *   `keptCardsPlayedR1` / `actionsR1`）读 R1 段 ⇒ 1；
 * - `dealtThroughR3` / `frostFieldAtR3Start` / `sayuDealtThroughR3` / `freezeR2R3` 覆盖到
 *   R3 ⇒ 3；
 * - `chongyunEInR2` / `yelanBurstByT2End` 读 R2 ⇒ 2；
 * - `sayuWolfBeforeR3` = "R3 之前"的既成事实 ⇒ 最后一个可读回合 = **2**（R2 末已可判定）；
 * - `winner` 读终局结果，**没有回合上界**（`null`）；按回合切片读它在语义上不成立，
 *   故任何声明了回合上界的场景都必须拒绝它（另见 `forbidWinner` 的终局端点通道）。
 */
const OPENING_LEGACY_ENDPOINT_LAST_ROUND: Readonly<Record<OpeningLegacyEndpointKey, number | null>> = {
  dealtR1: 1,
  hurtR1: 1,
  actHpEndR1: 1,
  diceLeftR1: 1,
  diceUsableR1: 1,
  keptCardsPlayedR1: 1,
  actionsR1: 1,
  winner: null,
  dealtThroughR3: 3,
  chongyunEInR2: 2,
  frostFieldAtR3Start: 3,
  sayuWolfBeforeR3: 2,
  sayuDealtThroughR3: 3,
  freezeR2R3: 3,
  yelanBurstByT2End: 2,
}

/**
 * 纯函数：端点的回合上界（= 读数所覆盖的最后一个回合；`null` = 无回合上界的终局端点）。
 *
 * 固定端点与通用端点**共用本函数**：任何"窗口是否晚于某个回合切片"的判定（例如封闭
 * 表达式校验器的 `maxMechanicRound`）都必须经此，不得在调用方另写一套窗口解释。
 *
 * 通用端点的窗口语法（1 基闭区间）逐条：
 * - `skillUses:<char>:<skill>:<from>-<to>` / `reaction:<type>:<own|opp>:<from>-<to>` /
 *   `damage:<defId>:<from>-<to>` ⇒ **窗口末回合 `to`**；
 * - `equipmentBefore:<char>:<entity>:<beforeRound>` ⇒ **`beforeRound - 1`**（"该回合之前"
 *   的最后可读回合）；
 * - `combatStatus:<defId>:<round>` ⇒ **声明回合 `round`**（该回合开始时的读数）。
 *
 * 语法非法的字符串不是 `OpeningEndpointKey`，调用方应先经 `isOpeningEndpointKey` 收口；
 * 本函数对不可解析输入返回 `null`（= 无回合上界，fail closed 语义由调用方决定）。
 */
export function openingEndpointLastRoundOf(endpoint: OpeningEndpointKey): number | null {
  if (isGenericMechanicEndpointKey(endpoint)) {
    let m = /^skillUses:\d+:\d+:(\d+)-(\d+)$/.exec(endpoint)
    if (m !== null) return Number(m[2])
    m = /^reaction:\d+:(own|opp):(\d+)-(\d+)$/.exec(endpoint)
    if (m !== null) return Number(m[3])
    m = /^damage:\d+:(\d+)-(\d+)$/.exec(endpoint)
    if (m !== null) return Number(m[2])
    m = /^equipmentBefore:\d+:\d+:(\d+)$/.exec(endpoint)
    if (m !== null) return Number(m[1]) - 1
    m = /^combatStatus:\d+:(\d+)$/.exec(endpoint)
    if (m !== null) return Number(m[1])
    return null
  }
  return OPENING_LEGACY_ENDPOINT_LAST_ROUND[endpoint] ?? null
}

/** 预注册的端点声明 */
export interface OpeningEndpointSpec {
  endpoint: OpeningEndpointKey
  preferred: OpeningEndpointPreference
  /** 机制性理由（**非数据拟合**；进报告与段文案） */
  rationale: string
}

/** 一节的预注册读数表：主端点（参与判定）+ 次级/对照列（只作描述） */
export interface OpeningSectionEndpoints {
  section: OpeningSectionName
  primary: OpeningEndpointSpec
  secondary: readonly OpeningEndpointSpec[]
}

const SECONDARY_COMMON: readonly OpeningEndpointSpec[] = [
  { endpoint: "hurtR1", preferred: "lower", rationale: "R1 damage taken is the cost side of the same round-1 trade" },
  { endpoint: "actHpEndR1", preferred: "higher", rationale: "end-of-R1 HP of the acting character" },
  { endpoint: "actionsR1", preferred: "higher", rationale: "how many round-1 actions the opening enabled" },
  { endpoint: "winner", preferred: "higher", rationale: "win/loss control column (0.5 scoring; NOT a strength verdict here)" },
]

/**
 * 主端点预注册表（设计 §3.2 表 6，逐字节实现；**不得**按 run 的结果事后替换）。
 * 方向一律"高者优"——与设计表一致。
 */
export const OPENING_PRIMARY_ENDPOINTS: Readonly<Record<OpeningSectionName, OpeningSectionEndpoints>> = {
  chooseActive: {
    section: "chooseActive",
    primary: {
      endpoint: "dealtR1",
      preferred: "higher",
      rationale: "the first active is the round-1 action carrier: switching it directly changes round-1 output and element",
    },
    secondary: [
      ...SECONDARY_COMMON.slice(0, 3),
      { endpoint: "diceLeftR1", preferred: "lower", rationale: "unspent dice at end of R1 (tempo proxy)" },
      SECONDARY_COMMON[3] as OpeningEndpointSpec,
    ],
  },
  mulligan: {
    section: "mulligan",
    primary: {
      endpoint: "keptCardsPlayedR1",
      preferred: "higher",
      rationale: "the point of keeping a card is that it gets played in round 1",
    },
    secondary: [
      { endpoint: "dealtR1", preferred: "higher", rationale: "round-1 output carried by the kept cards" },
      ...SECONDARY_COMMON.slice(0, 3),
      SECONDARY_COMMON[3] as OpeningEndpointSpec,
    ],
  },
  reroll: {
    section: "reroll",
    primary: {
      endpoint: "diceUsableR1",
      preferred: "higher",
      rationale: "the point of a reroll policy is usable round-1 dice faces",
    },
    secondary: [
      { endpoint: "diceLeftR1", preferred: "lower", rationale: "total unspent dice at end of R1" },
      ...SECONDARY_COMMON.slice(0, 3),
      SECONDARY_COMMON[3] as OpeningEndpointSpec,
    ],
  },
}

/** 全部预注册节（Bonferroni 的分母 = 3） */
export const OPENING_PROBE_SECTIONS: readonly OpeningSectionName[] = ["chooseActive", "mulligan", "reroll"]

/** 判定词汇（**刻意不含 adopt/reject**：机制读数不是强度裁决） */
export type OpeningProbeVerdict =
  | "mechanism-shift"
  | "mechanism-flag"
  | "no-shift"
  | "no-flip"
  | "insufficient"

/** 全部判定词的固定解释（渲染与文档同一来源） */
export const OPENING_VERDICT_GLOSS: Readonly<Record<OpeningProbeVerdict, string>> = {
  "mechanism-shift": "primary endpoint moves consistently in one direction with p < alpha/(3 × candidates tested) (sign-consistent, Bonferroni-corrected across sections and candidates)",
  "mechanism-flag": "primary endpoint moves with p < alpha but does not clear the multiple-comparison threshold (alpha/(3 × candidates tested))",
  "no-shift": "primary endpoint shows no one-directional movement at this sample size",
  "no-flip": "the candidate does not change the opening decision on enough seeds (flip gate failed); endpoint deltas are NOT attributable to the opening",
  insufficient: "not enough paired seeds (or zero information: every paired delta is 0) to read the endpoint at all",
}

/** 判定层守卫（进报告与段文案；写死，防口径漂移） */
export const OPENING_PROBE_GUARDS: readonly string[] = [
  "mechanism endpoints are PROXIES, not strength: mechanism-shift / mechanism-flag authorise proposing this op with a mechanism reason and NEVER authorise any \"this tree is stronger\" claim; strength is adjudicated only by plan:gate / plan:arena (n>=176, pre-registered >=15pp).",
  "primary endpoints are pre-registered in code (OPENING_PRIMARY_ENDPOINTS) and are never selected after seeing the numbers; the report prints how many endpoints were tested and the adjusted threshold.",
  "a pre-registered endpoint file (--prereg) is frozen before any probe game: the run fails fast unless its section/seedBase/games/alpha/planId/opponentPlanId/gameVersion match the run, and the report records its sha256; endpoints are never substituted after results are seen.",
  "a frozen composite candidate plan (--candidate-plan) is a strategy BUNDLE, not an opening-only intervention: the probe runs that whole plan against the same baseline, records its full plan hash and leaf-level diff, and the verdict is bundle-level; it never authorises an opening-only causal claim. A package commit is the separate composite_rewrite route-audit branch: it binds the whole tested plan (sha256 / planId / parentPlanId / diffSummary) through one atomic patch, and copying a single opening section out of the package never satisfies it.",
  "the flip set is decided by seeds and hands, not randomised: use it for attribution and for the flip gate only, never for causal or strength claims.",
  "the opening outcome profile (L0) is a single-cohort description: it is NOT a defect verdict and does NOT identify a better opening.",
  "an opening rewrite is bound to the tested content: each candidate carries its whole `revise_opening.entries` plus the sha256 of their canonical JSON, and the first revise_opening must reproduce one cited candidate's entries exactly (same section, same digest). A report without candidate content digests is legacy: it can be displayed, but it cannot authorise an opening rewrite.",
  "multiple candidates in one unit share one multiple-comparison denominator (3 sections × candidates tested = alpha/(3k)): each candidate's threshold shrinks with k, and picking the best of k on the same sample inflates that candidate's p-value, so no candidate readout is a strength verdict and confirmation must use fresh seeds (exploration/confirmation stay separated).",
]

// ── 配对读数 ──────────────────────────────────────────────────────────

/** 逐物种子的一个端点值对 */
export interface OpeningEndpointPair {
  seed: number
  base: number
  candidate: number
}

/** 一个端点的配对读数（差分 + 符号检验 + bootstrap 区间） */
export interface OpeningEndpointReading {
  endpoint: OpeningEndpointKey
  role: "primary" | "secondary"
  preferred: OpeningEndpointPreference
  rationale: string
  pairs: readonly OpeningEndpointPair[]
  n: number
  /** 非零差分的对数（符号检验的分母） */
  decisive: number
  /** Δ > 0 的种子数（候选更高） */
  pos: number
  /** Δ < 0 的种子数 */
  neg: number
  /** Δ = 0 的种子数（显式报出，不作显著性） */
  zero: number
  mean: number | null
  median: number | null
  /** 单侧精确符号检验 p（方向 = 观测到的多数方向） */
  pOneSided: number
  /** 逐种子差分的百分位 bootstrap 区间（n<1 ⇒ null） */
  ci: GateCi | null
  /** 均值方向是否利好候选（Δ 与 preferred 同向） */
  favourableToCandidate: boolean | null
}

/** 精确单侧二项（符号检验）：decisive 次里 k 次同向的概率上尾 */
export function binomOneSided(decisive: number, k: number): number {
  if (decisive <= 0) return 1
  let sum = 0
  for (let i = k; i <= decisive; i++) {
    let c = 1
    for (let j = 0; j < i; j++) c = (c * (decisive - j)) / (j + 1)
    sum += c / 2 ** decisive
  }
  return Math.min(1, sum)
}

/**
 * 符号检验口径的**最小可检测差**（P1-8）：在 n 个配对种子上，要多少个同向非零差分
 * 才能让单侧精确符号检验 p < threshold。
 *
 * 这是"这个样本量能读出什么"的机械答案：低于该计数时，即使全部差分同向也过不了阈值
 * ⇒ 报告读成 no-shift 时不能解释为"没有位移"，只能解释为"这份样本读不出这么小的位移"。
 * `null` = 即使 n 个全同向也过不了阈值（阈值相对 n 太严，需要更多种子）。
 */
export interface OpeningSignTestMde {
  /** 配对种子数 */
  n: number
  /** 校正后的显著性阈值 */
  threshold: number
  /** 达标所需的最少同向非零差分对数 */
  decisive: number
  /** decisive / n（pp 口径：0.875 = 87.5pp） */
  share: number
}

/** 纯函数：符号检验的最小可检测差（见 `OpeningSignTestMde`） */
export function signTestMdeOf(n: number, threshold: number): OpeningSignTestMde | null {
  if (!Number.isFinite(n) || n < 1 || !Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) return null
  for (let decisive = 1; decisive <= n; decisive++) {
    if (binomOneSided(n, decisive) < threshold) {
      return { n, threshold, decisive, share: decisive / n }
    }
  }
  return null
}

function meanOf(xs: readonly number[]): number | null {
  if (xs.length === 0) return null
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

/** 纯函数：逐种子值对 → 配对读数（符号检验 + bootstrap 区间，不做 t 检验） */
export function pairedEndpointReadingOf(input: {
  endpoint: OpeningEndpointKey
  role: "primary" | "secondary"
  spec: OpeningEndpointSpec
  pairs: readonly OpeningEndpointPair[]
  alpha: number
  bootstrapSeed?: number
  bootstrapReplicates?: number
}): OpeningEndpointReading {
  const diffs = input.pairs.map((p) => p.candidate - p.base)
  const pos = diffs.filter((d) => d > 0).length
  const neg = diffs.filter((d) => d < 0).length
  const zero = diffs.filter((d) => d === 0).length
  const decisive = pos + neg
  const majority = Math.max(pos, neg)
  const p = binomOneSided(decisive, majority)
  const mean = meanOf(diffs)
  const direction = mean === null || mean === 0 ? null : mean > 0 ? "higher" : "lower"
  return {
    endpoint: input.endpoint,
    role: input.role,
    preferred: input.spec.preferred,
    rationale: input.spec.rationale,
    pairs: input.pairs,
    n: input.pairs.length,
    decisive,
    pos,
    neg,
    zero,
    mean,
    median: medianOf(diffs),
    pOneSided: p,
    ci: bootstrapPercentileCiOf(diffs, input.alpha, {
      ...(input.bootstrapReplicates !== undefined ? { replicates: input.bootstrapReplicates } : {}),
      ...(input.bootstrapSeed !== undefined ? { seed: input.bootstrapSeed } : {}),
    }),
    favourableToCandidate: direction === null ? null : direction === input.spec.preferred,
  }
}

// ── flip-gate（归因前闸）───────────────────────────────────────────────

/** flip-gate 的判据键（逐节取该节的"决策身份"） */
export type OpeningFlipKey = "firstActiveDefId" | "mulliganTossed" | "rerollKeep"

/** flip-gate 读数 */
export interface OpeningFlipGate {
  key: OpeningFlipKey
  flipped: number
  total: number
  rate: number
  passed: boolean
}

/** flip-gate 阈值：≥50% 种子（设计 §3.2 步骤 3） */
export const OPENING_FLIP_THRESHOLD = 0.5

function flipIdentityOf(row: OpeningOutcomeRow, key: OpeningFlipKey): string {
  if (key === "firstActiveDefId") return String(row.firstActiveDefId)
  if (key === "mulliganTossed") {
    return row.mulliganTossedDefIds === null ? "n/a" : [...row.mulliganTossedDefIds].sort((a, b) => a - b).join(",")
  }
  return row.diceFacesR1 === null ? "n/a" : [...row.diceFacesR1].sort((a, b) => a - b).join(",")
}

/** 纯函数：一节 → 判据键（flip 的定义随节变，与端点来源一致） */
export function flipKeyOf(section: OpeningSectionName): OpeningFlipKey {
  if (section === "chooseActive") return "firstActiveDefId"
  if (section === "mulligan") return "mulliganTossed"
  return "rerollKeep"
}

/**
 * 纯函数：base/候选逐局读数（同 seed 对齐）→ flip-gate。
 * 配对不上的种子**不进** total（缺种子由上层判 `insufficient`，不静默当"未翻转"）。
 *
 * `identityOf` 可覆盖判据身份：`reroll` 节的"决策变了没有"**无法**从 trace 读出
 * （`chosen` 只记 `{actionCase:"rerollDice"}`，实际重掷了哪些骰子不落盘）⇒ 该节改用
 * **计划级** keepElements 身份（按构造即不同，故 flip 恒 100%；报告明写这一点）。
 */
export function flipGateOf(
  base: readonly { seed: number; row: OpeningOutcomeRow }[],
  candidate: readonly { seed: number; row: OpeningOutcomeRow }[],
  key: OpeningFlipKey,
  identityOf?: (row: OpeningOutcomeRow) => string,
): OpeningFlipGate {
  const identity = identityOf ?? ((row: OpeningOutcomeRow) => flipIdentityOf(row, key))
  const candBySeed = new Map(candidate.map((c) => [c.seed, c.row]))
  let flipped = 0
  let total = 0
  for (const b of base) {
    const c = candBySeed.get(b.seed)
    if (c === undefined) continue
    total++
    if (identity(b.row) !== identity(c)) flipped++
  }
  const rate = total === 0 ? 0 : flipped / total
  return { key, flipped, total, rate, passed: total > 0 && rate >= OPENING_FLIP_THRESHOLD }
}

/**
 * 纯函数：**计划级** flip-gate（reroll 节的专用形态）。
 *
 * reroll 的"决策变了没有"在 trace 里**不可度量**（`chosen` 只记 `{actionCase:"rerollDice"}`，
 * 实际重掷了哪些骰子不落盘；lean 下连签名都匹配不上 ⇒ 0/48）⇒ 该节退化为
 * 「候选计划的 keepElements 与基线不同 ⇒ flip 100%」这一**按构造成立**的判据，
 * 报告与段文案都明写这一点（避免被读成"实测 16/16 翻转"）。
 */
export function planLevelFlipGateOf(
  base: readonly { seed: number }[],
  candidate: readonly { seed: number }[],
  baseIdentity: string,
  candidateIdentity: string,
): OpeningFlipGate {
  const candSeeds = new Set(candidate.map((c) => c.seed))
  const total = base.filter((b) => candSeeds.has(b.seed)).length
  const same = baseIdentity === candidateIdentity
  const flipped = same ? 0 : total
  return {
    key: "rerollKeep",
    flipped,
    total,
    rate: total === 0 ? 0 : flipped / total,
    passed: !same && total > 0,
  }
}

// ── 候选判定 ──────────────────────────────────────────────────────────

/** 一个候选 opening 臂的完整读数 */
export interface OpeningProbeCandidateReading {
  section: OpeningSectionName
  /** 候选标签（如 `chooseActive=1209`） */
  label: string
  /** 机械枚举出的候选值（defId / 换牌集的字符串形态） */
  value: string
  planId: string
  /** 候选臂 run 目录（相对 `--out`，正斜杠） */
  runDir: string
  /**
   * **受测的整节替换内容**（`revise_opening.entries` 全量）——严格授权的绑定对象。
   * 旧（legacy）旁档缺该键：仍可展示，但不得授权 `opening_rewrite`。
   */
  entries?: readonly unknown[]
  /**
   * `sha256(canonical JSON(entries))`。route-audit 的首改闸要求提交的 `entries`
   * 与之一致（同 section + 同摘要）；旧旁档缺省 ⇒ 只可展示、不可严格授权。
   */
  entriesSha256?: string
  flipGate: OpeningFlipGate
  primary: OpeningEndpointReading
  secondary: readonly OpeningEndpointReading[]
  verdict: OpeningProbeVerdict
  /** 主端点均值方向是否利好候选（null = 均值为 0 或不可读） */
  favourableToCandidate: boolean | null
  /** 人类可读的判定理由（英文，进段文案） */
  verdictReason: string
  /**
   * 冻结复合计划通道的包级身份（缺省 = opening 单字段候选）：
   * 完整计划 hash、声明/重算 planId、父代与逐叶 diff。判定是**包级**的。
   */
  frozenPlan?: {
    file: string
    sha256: string
    planId: string
    parentPlanId: string | null
    diff: readonly PlanDiffEntry[]
    diffSummary: Readonly<Record<string, number>>
    /**
     * D3：D1 派生的**canonical 原子 op 组**（可复现时附；受 128 上限约束）。
     * prompt 用它作为复现对象，而不是可能被截断的 leaf diff。
     */
    ops?: readonly unknown[]
    /** 不可复现时的阻塞项（与 ops 互斥；有它 ⇒ 该包不可能被 atomicSet 提交） */
    opsBlockers?: readonly string[]
    /** true = 存在一个能合并出该 planId 的 op 组；false = 结构上不可复现；缺省 = 旧报告 */
    atomicExpressible?: boolean
    /** P1-7：`ops` 组的 canonical sha256（服务端 payload 的 `candidateOpsSha256` 来源） */
    opsSha256?: string
    /** P1-7：服务端 payload 的 predictions 半边（候选改了 predictions 时才有；原样进 binding） */
    predictions?: unknown
  }
  /**
   * 通用机制事实覆盖账（P1-6）：本臂有多少局带 `mechanics.facts`、到达的最高回合，
   * 以及本节声明的通用端点。旧报告无该键；缺 facts 的局在通用端点上一律读 insufficient。
   */
  mechanicFacts?: OpeningProbeMechanicFactsCoverage
}

/** 通用机制事实的覆盖账（P1-6；报告与段同源） */
export interface OpeningProbeMechanicFactsCoverage {
  /** 本臂局数 */
  games: number
  /** 带 `mechanics.facts` 的局数（旧旁档 = 0 ⇒ 通用端点全部 insufficient） */
  factsGames: number
  /** 有 facts 的局到达的最高回合；无 facts ⇒ null */
  maxRound: number | null
  /** 本节声明的通用机制端点键（旧 A/B 投影键不在其中） */
  genericEndpoints: readonly string[]
}

/**
 * 纯函数：flip-gate + 主端点读数 → 判定（阈值口径见 §3.2 步骤 5 与 §3.4）。
 *
 * P1-8 多重比较校正：阈值的分母是**节数 × 候选数**（`α/(3×k)`），不是固定的 3。
 * 同一次 unit 比较 k 个候选时，每个候选各用 α/3 判一次会把族错误率放大 k 倍；
 * 缺省 `candidatesTested=1` ⇒ 阈值仍是 α/3（单候选旧路径逐字节不变）。
 * 报告与理由文案都打印实际分母，事后可核。
 */
export function mechanismVerdictOf(input: {
  flipGate: OpeningFlipGate
  primary: OpeningEndpointReading
  alpha: number
  /** 本单元参与比较的候选数 k（多重比较分母 = 3×k；缺省 1） */
  candidatesTested?: number
}): { verdict: OpeningProbeVerdict; reason: string } {
  const { flipGate, primary, alpha } = input
  const candidatesTested = Math.max(1, Math.trunc(input.candidatesTested ?? 1))
  const adjusted = alpha / (OPENING_PROBE_SECTIONS.length * candidatesTested)
  const thresholdLabel = candidatesTested === 1 ? "alpha/3" : `alpha/(3×${candidatesTested})`
  if (primary.n < 2) {
    return {
      verdict: "insufficient",
      reason: `only ${primary.n} paired seed(s) carry this endpoint (need >= 2: the bootstrap interval is unusable at n=1)`,
    }
  }
  // flip-gate 先行（设计 §3.2 步骤 3「未过闸 ⇒ 判 no-flip，不得报端点差」）：
  // 候选没改变决策 ⇒ 端点差不可归因于 opening，这比"端点没动"更贴切（no-op 候选的实测形态）。
  if (!flipGate.passed) {
    return {
      verdict: "no-flip",
      reason: `the candidate changed the opening decision on only ${flipGate.flipped}/${flipGate.total} seeds (need >= 50%) — the endpoint deltas are NOT attributable to the opening and are not reported as a shift`,
    }
  }
  if (primary.decisive === 0) {
    return {
      verdict: "insufficient",
      reason: `every one of the ${primary.n} paired deltas is 0 — zero information: the endpoint did not move at all, so "no change" and "no power" cannot be told apart`,
    }
  }
  const signConsistent = primary.pos === 0 || primary.neg === 0
  const direction = primary.mean === null || primary.mean === 0 ? null : primary.mean > 0 ? "higher" : "lower"
  const directionPhrase = direction === null
    ? "no net direction"
    : `direction ${direction === "higher" ? "up" : "down"} on the ${direction === primary.preferred ? "preferred" : "unfavourable"} side`
  if (signConsistent && primary.pOneSided < adjusted) {
    return {
      verdict: "mechanism-shift",
      reason: `${primary.endpoint} moves ${signConsistent ? "in one direction only" : "both ways"} (${primary.pos > 0 ? "+" : "−"}${Math.max(primary.pos, primary.neg)}/${primary.decisive} decisive pairs, one-sided sign p=${primary.pOneSided.toFixed(4)} < ${thresholdLabel}=${adjusted.toFixed(4)}) — ${directionPhrase}`,
    }
  }
  if (primary.pOneSided < alpha) {
    // 拦下 mechanism-shift 的可能是**符号不一致**（p 已过 α/3）或**阈值**（p 在 α/3 与 α 之间）
    // ⇒ 理由必须点明是哪一条，否则模型会读成"显著但阈值不够"而误判可修的方向。
    const blocker = primary.pOneSided < adjusted
      ? "the sign is not consistent (at least one decisive seed points the other way)"
      : `it does not clear the multiple-comparison threshold ${thresholdLabel}=${adjusted.toFixed(4)}`
    return {
      verdict: "mechanism-flag",
      reason: `${primary.endpoint} moves (${primary.pos > 0 ? "+" : "−"}${Math.max(primary.pos, primary.neg)}/${primary.decisive} decisive pairs, one-sided sign p=${primary.pOneSided.toFixed(4)}) but ${blocker} — ${directionPhrase}`,
    }
  }
  return {
    verdict: "no-shift",
    reason: `${primary.endpoint} shows no one-directional movement (+${primary.pos}/-${primary.neg}/=${primary.zero}; one-sided sign p=${primary.pOneSided.toFixed(4)})`,
  }
}

// ── 报告装配（L1 产物 = 旁档 = 注入段同源）────────────────────────────

/** opening 现状摘要（计划侧；段首行渲染用） */
export interface OpeningProbeCurrentOpening {
  chooseActiveDefIds: readonly number[]
  mulliganRuleCount: number | null
  reroll: { keepElements: readonly string[]; minKeep: number | null } | null
}

/**
 * 预注册通道的**冻结凭据**（报告的一部分；缺省 = 未使用 `--prereg` 的旧路径）。
 *
 * `sha256` = 预注册文件原文摘要；`primary`/`secondary`/`candidate`/`seedBase`/`games`/
 * `alpha`/`stopRule` 原样抄入 ⇒ 报告自证"端点在看结果之前就冻结了"。
 */
export interface OpeningProbePreregRecord {
  schema: string
  experimentId: string
  unitId: string
  /** 预注册文件路径（相对 --out 或绝对；只作溯源） */
  file: string
  sha256: string
  /** 冻结字段名（人工可核） */
  frozen: readonly string[]
  planId: string
  opponentPlanId: string
  opponentKind: "mirror" | "plan"
  gameVersion: string
  seedBase: number
  games: number
  alpha: number
  primary: OpeningEndpointSpec
  secondary: readonly OpeningEndpointSpec[]
  candidate: { section: OpeningSectionName; defId: number }
  stopRule: string
  humanHypothesis: string
  /** 两阶段声明（缺省 = 旧单阶段；只从预注册抄录，不参与判定） */
  phase?: "exploration" | "confirmation"
  /** 多重比较的候选数 k（P1-8；缺省 = 旧单候选 α/3） */
  candidateCount?: number
  /** 多候选种子配对方式（P1-8；缺省 = independent） */
  candidateSeedPairing?: "shared-crn" | "independent"
  /** 多候选整包身份（P1-5；只从预注册抄录，用于事后核对候选集合） */
  candidatePlans?: readonly { planId: string; sha256: string }[]
  /** 多候选种子阶梯（P1-8；只从预注册抄录） */
  candidateLadders?: readonly { id: string; seedBase: number; games: number }[]
  /** 探索期已跑/已展示的种子（仅 `phase=confirmation`；确认种子与它不相交） */
  explorationSeeds?: readonly number[]
}

/** L1 报告（`opening-probe.json` 的落盘形态；也是 `# Opening probe` 段的唯一数据源） */
export interface OpeningProbeReport {
  version: "OpeningProbeV1"
  /** 证据 run 目录（相对或绝对；由调用侧填） */
  runDir: string
  side: 0 | 1
  planFile: string
  planId: string
  gameVersion: string
  seedBase: number
  games: number
  /**
   * **实际可读**的证据种子（可能少于预注册 `games`：证据目录被 storage 抽样裁剪后再补跑
   * 探针时只剩保留局）。配对 n 由逐候选 `primary.pairs` / `flipGate.total` 决定，不由该
   * 数组长度推断；机制闸的 p/α 门槛保证低 n 不会被读成 mechanism-shift。
   */
  seeds: readonly number[]
  /** 基线臂的来源：`fresh-arm` = 另跑一批同 seedBase（默认；n = 臂局数）；`evidence-run` = 复用证据 run 读数（0 机时） */
  baselineSource: "fresh-arm" | "evidence-run"
  /** 证据目录推导出的对手计划 planId（旧报告无该键 ⇒ n/a） */
  opponentPlanId?: string | null
  /** 证据目录归档的对手牌表（旧报告无该键 ⇒ n/a） */
  opponentDeckCode?: string | null
  /**
   * 通用机制事实覆盖（P1-6）：证据臂 + 各候选臂。**没有 facts 的旧 run 不写该键**
   * （旧报告逐字节不变）；通用端点缺 facts / 缺窗口 ⇒ insufficient，不补 0。
   */
  mechanicFacts?: {
    evidence: OpeningProbeMechanicFactsCoverage
    candidates: Readonly<Record<string, OpeningProbeMechanicFactsCoverage>>
  }
  /** 端点集的来源：缺省 = 写死的 `OPENING_PRIMARY_ENDPOINTS`；`prereg` = 冻结的预注册文件 */
  endpointProvenance?: "code-default" | "prereg"
  /** 候选的来源：缺省 = 机械枚举；`prereg-override` = 预注册指定的单候选 */
  candidateSource?: "mechanical-enumeration" | "prereg-override" | "frozen-composite-plan"
  /** 预注册冻结凭据（缺省 = 旧路径，无该键） */
  prereg?: OpeningProbePreregRecord
  /** 两阶段声明（缺省 = 旧单阶段，无该键；`exploration` 产物明确标探索期） */
  phase?: "exploration" | "confirmation"
  /** 本 probe 的 LLM 会话数（仅两阶段产物有该键；恒 0 —— 探针是纯机械路径） */
  llmSessions?: 0
  sections: readonly OpeningSectionName[]
  currentOpening: OpeningProbeCurrentOpening
  /** L0：基线臂的逐局读数 + 队列分布 + 决策点覆盖账 */
  baseline: {
    profile: OpeningOutcomeProfile
    coverage: readonly OpeningPointCoverage[]
  }
  candidates: readonly OpeningProbeCandidateReading[]
  /** 主端点检验数（= 候选数 × 1） */
  endpointsTested: number
  /**
   * P1-8：参与本次比较的**候选数** k（多重比较分母 = `节数 × k`）。
   * 旧报告无该键 ⇒ 读侧按 1（阈值仍是 α/3）；新报告恒写。
   */
  candidatesTested?: number
  alpha: number
  /** 校正后阈值 = `alpha / (3 × candidatesTested)`；旧报告 = alpha/3 */
  alphaAdjusted: number
  /** P1-8：当前配对 n 与校正阈值下的最小可检测差（旧报告无该键 ⇒ 不渲染） */
  mde?: OpeningSignTestMde | null
  /** P1-8：多候选比较的选择偏差声明（只在 `candidatesTested > 1` 时写；只描述，不作强度裁决） */
  selectionBias?: string
  /** 强度通道的零信息自证（win/loss 对照列；0.5 记分） */
  strengthReadout: {
    endpoint: "winner"
    n: number
    meanHalfScore: number | null
    sd: number | null
    mde80HalfScore: number | null
  }
  guards: readonly string[]
  warnings: readonly string[]
}

/** 纯函数：胜/负逐种子差分（0.5 记分）→ 均值 / 样本 sd / MDE80 */
export function strengthReadoutOf(pairs: readonly OpeningEndpointPair[]): OpeningProbeReport["strengthReadout"] {
  const diffs = pairs.map((p) => p.candidate - p.base)
  const n = diffs.length
  if (n === 0) return { endpoint: "winner", n: 0, meanHalfScore: null, sd: null, mde80HalfScore: null }
  const mean = diffs.reduce((a, b) => a + b, 0) / n
  if (n < 2) return { endpoint: "winner", n, meanHalfScore: mean, sd: null, mde80HalfScore: null }
  const variance = diffs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)
  const sd = Math.sqrt(variance)
  return { endpoint: "winner", n, meanHalfScore: mean, sd, mde80HalfScore: Z_MDE80 * sd / Math.sqrt(n) }
}

// ── 多候选比较产物（P1-5 / P1-8）───────────────────────────────────────

/**
 * 同一单元内**多个候选包的比较产物**（`comparison.json`；一个 run 测到 ≥2 个候选时才落）。
 *
 * 口径：
 * - 每个候选仍由既有 `--candidate-plan` 冻结通道测（复用 probe，不新造仿真器）；
 * - 阈值 = α/(3×k)，与报告同源（`candidatesTested`）；
 * - **选择**只按跑前固定的规则挑（verdict / 方向 / |均值|），并显式声明选择偏差：
 *   在同一个样本上挑最好的，会让被选中者的 p 值虚低，因此本产物**不是**强度裁决，
 *   确认必须换全新种子（P0-2）；胜率在这里只作描述。
 * - `whyNotSelected` 是逐候选的机械理由（verdict + 方向 + p），不是人写评论。
 */
export interface OpeningProbeComparisonThreshold {
  /** 预注册节数（恒 3） */
  sections: number
  /** 本次比较的候选数 k */
  candidates: number
  /** 多重比较分母 = sections × candidates */
  denominator: number
  /** 校正后阈值 = alpha / denominator */
  threshold: number
}

/** 比较产物里的单候选端点读数（去掉逐种子明细；n/pos/neg/zero/p 保留可核） */
export interface OpeningProbeComparisonEndpoint {
  endpoint: OpeningEndpointKey
  preferred: OpeningEndpointPreference
  n: number
  decisive: number
  pos: number
  neg: number
  zero: number
  mean: number | null
  pOneSided: number
}

/** 比较产物里的单候选记录 */
export interface OpeningProbeComparisonEntry {
  label: string
  section: OpeningSectionName
  value: string
  planId: string
  /** 配对后实际可读的种子数（= 主端点 n） */
  n: number
  primary: OpeningProbeComparisonEndpoint
  secondary: readonly OpeningProbeComparisonEndpoint[]
  verdict: OpeningProbeVerdict
  favourableToCandidate: boolean | null
  verdictReason: string
  /** 该候选的配对 n 与校正阈值下的最小可检测差（无法达到 ⇒ null） */
  mde: OpeningSignTestMde | null
  /** 与 base 的完整 diff 汇总（frozen 候选才有；机械单字段候选缺省 null） */
  diffVsBase: {
    leaves: number
    summary: Readonly<Record<string, number>>
    opening: number
    rules: number
  } | null
  selected: boolean
  /** 未被选中的机械理由（被选中 ⇒ null） */
  whyNotSelected: string | null
}

/** 候选两两的机制化差异核对（P1-5；只对有完整计划的候选对） */
export interface OpeningProbeCandidatePairDiff {
  a: string
  b: string
  ok: boolean
  opening: number
  rules: number
  issues: readonly string[]
}

/** `comparison.json` 的落盘形态 */
export interface OpeningProbeComparison {
  version: "OpeningProbeComparisonV1"
  threshold: OpeningProbeComparisonThreshold
  /** 报告级配对 n（各候选 primary.n 的最大值；逐候选 n 在 entries 里） */
  n: number
  entries: readonly OpeningProbeComparisonEntry[]
  pairwise: readonly OpeningProbeCandidatePairDiff[]
  selection: {
    selectedLabel: string | null
    selectedPlanId: string | null
    /** 跑前固定的选择规则（文字口径） */
    basis: string
    /** 选择偏差声明（必写；只描述，不作强度裁决） */
    selectionBias: string
  }
  guards: readonly string[]
}

/** 多候选选择偏差的固定文案（报告、段、comparison 同源） */
export const OPENING_SELECTION_BIAS_NOTE =
  "best-of-k selection on the same sample: the winner's p-value is inflated by the selection and is NOT a strength verdict. "
  + "The comparison only chooses which candidate to take forward; confirmation must re-run on fresh seeds (P0-2), "
  + "and win rate stays descriptive until plan:gate / plan:arena adjudicate strength."

const OPENING_CORRECTION_GUARD =
  "multiple candidates are corrected as alpha/(3 x candidates tested): each candidate's mechanism threshold shrinks with k, and no candidate may be read as a strength verdict."

function comparisonEndpointOf(reading: OpeningEndpointReading): OpeningProbeComparisonEndpoint {
  return {
    endpoint: reading.endpoint,
    preferred: reading.preferred,
    n: reading.n,
    decisive: reading.decisive,
    pos: reading.pos,
    neg: reading.neg,
    zero: reading.zero,
    mean: reading.mean,
    pOneSided: reading.pOneSided,
  }
}

/**
 * 纯函数：逐候选读数 → **比较产物**（P1-5 / P1-8）。
 *
 * - 阈值与报告同源：α/(3×k)；
 * - 选择规则（跑前固定）：verdict=`mechanism-shift` 且方向利好者中取 |主端点均值| 最大；
 *   没有候选达到 ⇒ 不选（no-shift 不是失败，只是不构成选择）；
 * - `plans`（label → 完整计划）给出时，逐对跑 `candidateMechanismDiffOf` 核对最小差异判据
 *   （opening ≥1 + 规则/时序 ≥1）；缺省 ⇒ pairwise 为空（机械单字段候选没有完整计划）。
 */
export function openingProbeComparisonOf(input: {
  readings: readonly OpeningProbeCandidateReading[]
  alpha: number
  /**
   * 本单元参与比较的候选数 k（与报告 `candidatesTested` 同源；缺省 = `readings.length`）。
   * 预注册声明的 k 可能大于本次 run 实测的候选数（例如单元里逐候选分开跑）——此时
   * 阈值、MDE 与未选中理由都必须用同一个 k，不能各算各的。
   */
  candidatesTested?: number
  plans?: Readonly<Record<string, unknown>>
}): OpeningProbeComparison {
  const readings = input.readings
  const candidates = Math.max(readings.length, Math.trunc(input.candidatesTested ?? readings.length), 1)
  const denominator = OPENING_PROBE_SECTIONS.length * candidates
  const threshold = input.alpha / denominator
  const n = readings.reduce((max, reading) => Math.max(max, reading.primary.n), 0)
  // 资格**不只看报告的 verdict**：报告可能是在更小的 k（更宽的阈值）下判出的
  // mechanism-shift；比较产物必须按本次 k 的校正阈值重判，否则会把一个在 α/(3k) 下
  // 根本过不了门槛的候选"选"出来（P1-8 的假阳性正是这么产生的）。
  const eligible = readings.filter(
    (reading) => reading.verdict === "mechanism-shift"
      && reading.favourableToCandidate === true
      && reading.primary.pOneSided < threshold,
  )
  const selected = eligible.length === 0
    ? null
    : eligible.reduce((best, reading) => {
        const a = Math.abs(reading.primary.mean ?? 0)
        const b = Math.abs(best.primary.mean ?? 0)
        return a > b ? reading : best
      })
  const thresholdLabel = `alpha/(3×${candidates})`
  const entries: OpeningProbeComparisonEntry[] = readings.map((reading) => {
    const mean = reading.primary.mean
    const isSelected = selected !== null && selected.label === reading.label
    let whyNotSelected: string | null = null
    if (!isSelected) {
      if (reading.verdict === "mechanism-shift" && reading.primary.pOneSided >= threshold) {
        whyNotSelected = `not selected: mechanism-shift at the report's own threshold, but p=${reading.primary.pOneSided.toFixed(4)} does not clear this comparison's corrected `
          + `${thresholdLabel}=${threshold.toFixed(4)} with ${candidates} candidate(s) — the correction is what makes the shift unreadable`
      } else if (selected === null) {
        whyNotSelected = `not selected: no candidate cleared ${thresholdLabel}=${threshold.toFixed(4)} with a favourable direction `
          + `(this candidate: ${reading.verdict}) — a no-shift/no-flip readout does not choose, it just does not support the candidate`
      } else if (reading.verdict !== selected.verdict) {
        whyNotSelected = `not selected: ${reading.verdict} — ${reading.verdictReason} (the selected candidate reached ${selected.verdict})`
      } else {
        whyNotSelected = `not selected: same verdict (${reading.verdict}) as the selected candidate, but a smaller |primary mean| `
          + `(${mean === null ? "n/a" : mean.toFixed(2)} vs ${(selected.primary.mean ?? 0).toFixed(2)})`
      }
    }
    return {
      label: reading.label,
      section: reading.section,
      value: reading.value,
      planId: reading.planId,
      n: reading.primary.n,
      primary: comparisonEndpointOf(reading.primary),
      secondary: reading.secondary.map(comparisonEndpointOf),
      verdict: reading.verdict,
      favourableToCandidate: reading.favourableToCandidate,
      verdictReason: reading.verdictReason,
      mde: signTestMdeOf(reading.primary.n, threshold),
      diffVsBase: reading.frozenPlan === undefined
        ? null
        : {
            leaves: reading.frozenPlan.diff.length,
            summary: reading.frozenPlan.diffSummary,
            opening: reading.frozenPlan.diff.filter((entry) => entry.path.split(/[.[]/, 1)[0] === "opening").length,
            rules: reading.frozenPlan.diff.filter((entry) => {
              const root = entry.path.split(/[.[]/, 1)[0]
              return root === "rules" || root === "phases"
            }).length,
          },
      selected: isSelected,
      whyNotSelected,
    }
  })
  const pairwise: OpeningProbeCandidatePairDiff[] = []
  const plans = input.plans
  if (plans !== undefined) {
    const labeled = readings.filter((reading) => plans[reading.label] !== undefined)
    for (let i = 0; i < labeled.length; i++) {
      for (let j = i + 1; j < labeled.length; j++) {
        const a = labeled[i]!
        const b = labeled[j]!
        const diff = candidateMechanismDiffOf({ reference: plans[a.label], candidate: plans[b.label] })
        pairwise.push({ a: a.label, b: b.label, ok: diff.ok, opening: diff.opening, rules: diff.rules, issues: diff.issues })
      }
    }
  }
  return {
    version: "OpeningProbeComparisonV1",
    threshold: { sections: OPENING_PROBE_SECTIONS.length, candidates, denominator, threshold },
    n,
    entries,
    pairwise,
    selection: {
      selectedLabel: selected === null ? null : selected.label,
      selectedPlanId: selected === null ? null : selected.planId,
      basis: "pre-registered rule: among candidates whose verdict is mechanism-shift with a favourable direction, take the largest |primary endpoint mean|; "
        + "no candidate reaching that level means nothing is selected",
      selectionBias: OPENING_SELECTION_BIAS_NOTE,
    },
    guards: [OPENING_PROBE_GUARDS[0]!, OPENING_CORRECTION_GUARD],
  }
}

/** 纯函数：比较产物 → 段行（报告 markdown / 注入段同源） */
export function openingComparisonLines(comparison: OpeningProbeComparison, indent = ""): string[] {
  const out: string[] = []
  const t = comparison.threshold
  out.push(
    `${indent}comparison: ${t.candidates} candidate(s) x ${t.sections} pre-registered section(s) = ${t.denominator} primary endpoint tests; `
    + `corrected threshold alpha/(3×${t.candidates})=${t.threshold.toFixed(4)}; paired n per candidate is printed below`,
  )
  for (const entry of comparison.entries) {
    const mean = entry.primary.mean === null ? "n/a" : entry.primary.mean.toFixed(2)
    const mde = entry.mde === null
      ? "mde n/a (this n cannot clear the threshold even if every pair points one way)"
      : `mde ${entry.mde.decisive}/${entry.mde.n} one-directional decisive pairs (${(entry.mde.share * 100).toFixed(1)}pp)`
    out.push(
      `${indent}  ${entry.selected ? "*" : " "} ${entry.label} (planId ${entry.planId}, n=${entry.n}): ${entry.verdict}; `
      + `primary ${entry.primary.endpoint} mean ${mean} (+${entry.primary.pos}/-${entry.primary.neg}/=${entry.primary.zero}, p=${entry.primary.pOneSided.toFixed(4)}); ${mde}`
      + (entry.diffVsBase === null ? "" : `; diff vs base ${entry.diffVsBase.leaves} leaf/leaves (opening ${entry.diffVsBase.opening}, rules/timing ${entry.diffVsBase.rules})`),
    )
    if (entry.whyNotSelected !== null) out.push(`${indent}      ${entry.whyNotSelected}`)
  }
  for (const pair of comparison.pairwise) {
    out.push(
      `${indent}  mechanism diff ${pair.a} vs ${pair.b}: ${pair.ok ? "ok" : "REJECTED"} `
      + `(opening ${pair.opening}, rules/timing ${pair.rules})`
      + (pair.issues.length === 0 ? "" : ` — ${pair.issues.join("; ")}`),
    )
  }
  out.push(
    `${indent}  selection: ${comparison.selection.selectedLabel === null ? "none" : comparison.selection.selectedLabel} — ${comparison.selection.basis}`,
  )
  out.push(`${indent}  selection bias: ${comparison.selection.selectionBias}`)
  return out
}

/** 纯函数：基线逐局读数 → L0 profile（唯一聚合入口） */
export function baselineProfileOf(rows: readonly OpeningOutcomeRow[]): OpeningOutcomeProfile {
  return summarizeOpeningOutcomes(rows)
}

// ── 渲染（段 与 report.md 同源）───────────────────────────────────────

const arrayCap = 24

function numbers(xs: readonly number[]): string {
  const shown = xs.slice(0, arrayCap).map((v) => Number.isInteger(v) ? String(v) : v.toFixed(2))
  return xs.length > arrayCap ? `${shown.join(",")},…(+${xs.length - arrayCap})` : shown.join(",")
}

function minOf(xs: readonly number[]): number | null {
  return xs.length === 0 ? null : Math.min(...xs)
}

function sumOf(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0)
}

/** 纯函数：`current opening: …` 一行（计划现状） */
export function currentOpeningLineOf(cur: OpeningProbeCurrentOpening): string {
  const parts: string[] = []
  parts.push(`chooseActive [${cur.chooseActiveDefIds.join(",")}]`)
  parts.push(cur.mulliganRuleCount === null ? "mulligan n/a" : `mulligan ${cur.mulliganRuleCount} keep-rules`)
  parts.push(cur.reroll === null
    ? "reroll n/a"
    : `reroll keepElements [${cur.reroll.keepElements.join(",")}]${cur.reroll.minKeep === null ? "" : ` minKeep ${cur.reroll.minKeep}`}`)
  return `current opening: ${parts.join("; ")}`
}

/** 纯函数：L0 覆盖账 → `measured …` 一行 */
export function coverageLineOf(coverage: readonly OpeningPointCoverage[], games: number): string {
  const of = (method: string): OpeningPointCoverage | undefined => coverage.find((c) => c.method === method)
  const parts: string[] = []
  for (const method of ["chooseActive", "switchHands", "reroll"] as const) {
    const c = of(method)
    const label = method === "switchHands" ? "mulligan" : method
    if (c === undefined) continue
    if (method === "reroll" && c.matched === 0) {
      parts.push(`reroll not measurable: ${c.entries}/${c.entries} rows dropped (lean traces: the roll pause-point snapshot precedes the dice mutation)`)
      continue
    }
    parts.push(`${label} ${c.matched}/${c.entries} points`)
  }
  if (parts.length === 0) return `opening decision points: none measurable in this run directory (${games} games)`
  return parts.join(", ")
}

/** 纯函数：L0 逐 cohort 描述行（**描述层**，标注"不是缺陷判定"） */
export function outcomeProfileLines(profile: OpeningOutcomeProfile, coverage: readonly OpeningPointCoverage[], indent = "  "): string[] {
  const out: string[] = []
  out.push(`opening outcome profile (measured ${coverageLineOf(coverage, profile.games)}):`)
  for (const c of profile.cohorts) {
    const label = c.firstActiveDefId === null ? "unknown" : String(c.firstActiveDefId)
    const hp = c.hpEndR1
    const hurt = c.hurtR1
    const dealt = c.dealtR1
    out.push(
      `${indent}${label}: n=${c.games} ${c.wins}W/${c.games - c.wins}L | end-R1 HP ${numbers(hp)}`
      + `${hp.length > 0 ? ` (min ${minOf(hp)}, median ${medianOf(hp)})` : ""}`
      + ` | R1 damage taken ${numbers(hurt)} (median ${medianOf(hurt)}, ${hurt.filter((v) => v >= 4).length} games >= 4)`
      + ` | R1 damage dealt ${numbers(dealt)} (median ${medianOf(dealt)})`,
    )
    out.push(
      `${indent}     leaves the field by round 4 in ${c.leftFieldByRound4}/${c.games}; defeated by round 6 in ${c.defeatedByRound6}/${c.games};`
      + ` unspent dice at end of R1 ${c.diceLeftR1.length === 0 ? "n/a" : `${numbers(c.diceLeftR1)} (sum ${sumOf(c.diceLeftR1)})`}`,
    )
  }
  out.push(`${indent}NOTE: single-cohort description. It is NOT a defect verdict and it does NOT identify a better opening.`)
  if (profile.bases.includes("snapshot-diff")) {
    out.push(`${indent}NOTE: at least one game had an empty mutation stream (legacy run) — damage was attributed by adjacent-snapshot differencing.`)
  }
  if (profile.bases.includes("none")) {
    out.push(`${indent}NOTE: at least one game had no usable snapshots — its endpoints are n/a.`)
  }
  return out
}

/** 纯函数：一个端点的读数行（`base [...] -> candidate [...] | delta …`） */
export function endpointLineOf(reading: OpeningEndpointReading, prefix: string): string {
  const base = reading.pairs.map((p) => p.base)
  const cand = reading.pairs.map((p) => p.candidate)
  const mean = reading.mean === null ? "n/a" : reading.mean.toFixed(2)
  const ci = reading.ci === null
    ? "n/a"
    : `[${reading.ci.lower.toFixed(2)}, ${reading.ci.upper.toFixed(2)}]`
  return `${prefix}${reading.endpoint} base [${numbers(base)}] -> candidate [${numbers(cand)}]`
    + ` | delta mean ${mean} (+${reading.pos}/-${reading.neg}/=${reading.zero}, one-sided sign p=${reading.pOneSided.toFixed(4)}) | 95% CI ${ci}`
}

/** 纯函数：次级端点"no shift / shifts"一行 */
export function secondarySummaryLineOf(readings: readonly OpeningEndpointReading[]): string {
  const moved = readings.filter((r) => r.decisive > 0 && r.pOneSided < 0.05)
  const noShift = readings.filter((r) => r.decisive === 0 || r.pOneSided >= 0.05)
  const parts: string[] = []
  if (noShift.length > 0) {
    parts.push(`no shift: ${noShift.map((r) => `${r.endpoint} (+${r.pos}/-${r.neg}/=${r.zero})`).join("; ")}`)
  }
  if (moved.length > 0) {
    parts.push(`moved (descriptive only): ${moved.map((r) => `${r.endpoint} (+${r.pos}/-${r.neg}, p=${r.pOneSided.toFixed(3)})`).join("; ")}`)
  }
  return `secondary: ${parts.join(" | ")}`
}

function meanText(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2)
}

/**
 * 纯函数：机制事实端点 → 可直接核对的读数行（只描述）。
 *
 * 只渲染 `OPENING_MECHANICS_ENDPOINT_KEYS` 里的次级端点；旧报告（无机制端点）不产生该行
 * ⇒ 段文案逐字节不变。数值是 base/candidate 的均值与逐种子符号账，**不是**判定。
 */
export function mechanismFactsLineOf(readings: readonly OpeningEndpointReading[], indent = "  "): string | null {
  const facts = readings.filter(
    (r) => (OPENING_MECHANICS_ENDPOINT_KEYS as readonly string[]).includes(r.endpoint) || isGenericMechanicEndpointKey(r.endpoint),
  )
  if (facts.length === 0) return null
  const parts = facts.map((r) => `${r.endpoint} base mean ${meanText(r.n === 0 ? null : r.pairs.reduce((a, p) => a + p.base, 0) / r.n)}`
    + ` -> candidate mean ${meanText(r.n === 0 ? null : r.pairs.reduce((a, p) => a + p.candidate, 0) / r.n)}`
    + ` (+${r.pos}/-${r.neg}/=${r.zero})`)
  return `${indent}mechanism facts (descriptive, not a verdict): ${parts.join("; ")}`
}

/** 纯函数：预注册冻结凭据 → 段行（只在 `--prereg` 路径出现） */
export function preregLinesOf(prereg: OpeningProbePreregRecord, indent = ""): string[] {
  const primary = prereg.primary
  const secondary = prereg.secondary.length === 0
    ? "none"
    : prereg.secondary.map((s) => `${s.endpoint} (${s.preferred})`).join("; ")
  const lines = [
    `${indent}pre-registered endpoints (frozen before the probe ran; sha256 ${prereg.sha256}): primary ${primary.endpoint} (${primary.preferred}) — ${primary.rationale}`,
    `${indent}  secondary: ${secondary}`,
    `${indent}  candidate: ${prereg.candidate.section} -> ${prereg.candidate.defId}; planId=${prereg.planId}; opponentPlanId=${prereg.opponentPlanId} (${prereg.opponentKind}); gameVersion=${prereg.gameVersion}; seedBase=${prereg.seedBase}; games=${prereg.games}; alpha=${prereg.alpha}`,
    `${indent}  stop rule: ${prereg.stopRule}`,
  ]
  if (prereg.phase !== undefined) {
    const phase = prereg.phase
    if (phase === "confirmation") {
      const exploration = prereg.explorationSeeds ?? []
      const explorationText = exploration.length === 0
        ? "none"
        : `${exploration[0]}..${exploration[exploration.length - 1]} (${exploration.length})`
      lines.push(
        `${indent}  phase: confirmation (candidate bytes frozen by this prereg; exploration seeds excluded: ${explorationText};`
        + " confirmation probe runs zero LLM sessions; reflect/heldout are later stages, not failures)",
      )
    } else {
      lines.push(
        `${indent}  phase: exploration (multiple candidates/revisions allowed, readings visible to the model;`
        + " no seed from this phase may enter confirmation)",
      )
    }
  }
  return lines
}

/** 纯函数：一个候选的全部渲染行（段与 report.md 共用） */
export function candidateLinesOf(candidate: OpeningProbeCandidateReading, n: number, indent = "  "): string[] {
  const out: string[] = []
  out.push(`${indent}${candidate.section} -> ${candidate.value}: flip ${candidate.flipGate.flipped}/${candidate.flipGate.total}`)
  if (candidate.entriesSha256 !== undefined) {
    // 绑定行 = 首改闸的可复制对象：模型把这段 entries 原样写进 revise_opening 才过闸。
    out.push(`${indent}  tested entries (the first revise_opening must reproduce this exactly; sha256 ${candidate.entriesSha256}): ${canonicalJsonOf(candidate.entries ?? null)}`)
  } else {
    out.push(`${indent}  binding: this report carries no candidate content digest (legacy OpeningProbeV1) — readable, but no opening rewrite can be authorised from it`)
  }
  if (candidate.frozenPlan !== undefined) {
    const summary = Object.entries(candidate.frozenPlan.diffSummary).map(([key, count]) => `${key} ${count}`).join(", ")
    out.push(
      `${indent}  frozen composite plan (bundle-level read, NOT an opening-only intervention): ${candidate.frozenPlan.file}`
      + ` sha256 ${candidate.frozenPlan.sha256} planId ${candidate.frozenPlan.planId} parent ${String(candidate.frozenPlan.parentPlanId)}`
      + ` — ${candidate.frozenPlan.diff.length} leaf change(s) vs base${summary === "" ? "" : ` (${summary})`}`,
    )
  }
  out.push(endpointLineOf(candidate.primary, `${indent}  `))
  out.push(`${indent}  ${secondarySummaryLineOf(candidate.secondary)}`)
  const facts = mechanismFactsLineOf(candidate.secondary, `${indent}  `)
  if (facts !== null) out.push(facts)
  if (candidate.mechanicFacts !== undefined) {
    const mf = candidate.mechanicFacts
    out.push(
      `${indent}  mechanic facts (generic layer, P1-6): ${mf.factsGames}/${mf.games} games carry facts`
      + `${mf.maxRound === null ? "" : ` (max round ${mf.maxRound})`}`
      + (mf.genericEndpoints.length === 0
        ? ""
        : `; generic endpoints: ${mf.genericEndpoints.join(", ")}`)
      + "; missing facts or an unreachable window reads insufficient, never 0",
    )
  }
  out.push(`${indent}  verdict: ${candidate.verdict} (${candidate.favourableToCandidate === null ? "no net direction" : candidate.favourableToCandidate ? "direction favourable to the candidate" : "direction unfavourable to the candidate"}) — ${candidate.verdictReason}`)
  out.push(`${indent}  strength: NOT adjudicated here (mechanism endpoint only; win/loss at n=${n} pairs is a separate channel — see plan:gate)`)
  return out
}

/**
 * 纯函数：L1 报告 → 段行 / report.md 行（**同一渲染函数**，设计 §3.3 的"段 ≡ CLI report
 * 逐字段同源"）。首行 = 口径自描述标题（段标题由注入侧拼，report.md 直接用）。
 */
export function openingProbeLines(report: OpeningProbeReport): string[] {
  const out: string[] = []
  const wins = report.baseline.profile.wins
  const evidenceGames = report.baseline.profile.games
  const seedSpan = report.seeds.length === 0
    ? "no seeds"
    : `seeds ${report.seeds[0]}..${report.seeds[report.seeds.length - 1]}`
  out.push(
    `(evidence run ${report.runDir}, ${evidenceGames} games ${wins}W/${report.baseline.profile.losses}L, ${seedSpan};`
    + ` candidate arms run ${report.games} games each at the same seedBase (baseline arm = ${report.baselineSource});`
    + ` primary endpoints are pre-registered in code per opening section; a mechanism endpoint is a PROXY, not a strength verdict)`,
  )
  out.push(currentOpeningLineOf(report.currentOpening))
  if (report.mechanicFacts !== undefined) {
    const evidence = report.mechanicFacts.evidence
    out.push(
      `mechanic facts coverage (P1-6): evidence ${evidence.factsGames}/${evidence.games} games readable`
      + `${evidence.maxRound === null ? "" : ` (max round ${evidence.maxRound})`}`
      + `; candidates: ${Object.entries(report.mechanicFacts.candidates).map(([label, coverage]) => `${label} ${coverage.factsGames}/${coverage.games}`).join(", ") || "none"}`,
    )
  }
  if (report.prereg !== undefined) out.push(...preregLinesOf(report.prereg))
  out.push(...outcomeProfileLines(report.baseline.profile, report.baseline.coverage))
  if (report.candidates.length === 0) {
    out.push(`counterfactual candidates: none (no mechanically enumerable candidate opening for the requested sections)`)
  } else {
    // 配对样本量取**实测配对数**（flipGate.total；--reuse-baseline 时受证据局数限制），
    // 不取臂局数——报告与段都必须报真实 n。
    const pairedN = Math.max(...report.candidates.map((c) => c.flipGate.total))
    out.push(
      `counterfactual candidates (baseline arm = ${report.baselineSource}, same seedBase, paired per seed, n=${pairedN} pairs; primary endpoint per section, higher is better):`,
    )
    for (const c of report.candidates) out.push(...candidateLinesOf(c, pairedN))
  }
  const s = report.strengthReadout
  if (s.n >= 2 && s.mde80HalfScore !== null) {
    out.push(
      `strength channel context (NOT this readout): win/loss at n=${s.n} pairs, mean delta ${s.meanHalfScore === null ? "n/a" : s.meanHalfScore.toFixed(3)} (0.5 scoring),`
      + ` sd ${s.sd === null ? "n/a" : s.sd.toFixed(3)}, MDE80 = ${(s.mde80HalfScore * 100).toFixed(1)}pp — at this sample size win/loss is zero-information.`,
    )
  }
  const candidatesTested = report.candidatesTested ?? 1
  const denominatorText = candidatesTested === 1
    ? `alpha/3 = ${report.alphaAdjusted.toFixed(4)} (3 pre-registered sections)`
    : `alpha/(3×${candidatesTested}) = ${report.alphaAdjusted.toFixed(4)} (3 pre-registered sections × ${candidatesTested} candidates = ${OPENING_PROBE_SECTIONS.length * candidatesTested} primary endpoint tests)`
  out.push(`discipline: endpoints tested = ${report.endpointsTested} primary endpoint(s); adjusted threshold ${denominatorText}; ${OPENING_PROBE_GUARDS[0]}`)
  if (report.mde !== undefined && report.mde !== null) {
    const m = report.mde
    out.push(
      `minimum detectable difference: at n=${m.n} paired seeds the sign test needs ${m.decisive}/${m.n} one-directional decisive pairs `
      + `(${(m.share * 100).toFixed(1)}pp) to clear ${m.threshold.toFixed(4)} — below that count even an all-one-way sample cannot read a shift`,
    )
  } else if (report.mde === null) {
    out.push(
      `minimum detectable difference: at this paired n no sign count clears ${report.alphaAdjusted.toFixed(4)} — the sample cannot detect any shift, so a no-shift readout is only "this sample is too small"`,
    )
  }
  if (report.selectionBias !== undefined) out.push(`selection bias: ${report.selectionBias}`)
  return out
}
