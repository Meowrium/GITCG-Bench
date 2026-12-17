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
 * v3-evidence-input —— **V3 reflect 的输入隔离判据**（纯函数、零 IO；CLI 只做读盘/打印）。
 *
 * 存在理由（WP1）：V3（`--evolution-v3`）是一个受控对比臂，它只允许一代自己的证据
 * `E_r` 进入反思。现状是 reflect 的证据面靠调用方自觉——`--run-dir` 可以指任意目录，
 * 打开 probe/branch-Q/route 旁档即自动注入，`request_modules` 又能把 PLAN 模拟与引擎
 * 反事实（执行模拟）拉进上下文。这些通道各自单独看都合理，合起来等于给「只读 E_r」
 * 的实验开了一圈侧门：任何一圈都能把 V/H（评级池/封存池读数）、预测估值（估值/价值
 * 读数、oracle 回放）或执行模拟结果带进本轮反思。
 *
 * 本模块把「哪些输入可以进 V3」的判据集中到一处，四个面各一个入口：
 *
 * 1. **参数面** `v3FlagErrors` —— 逐旗标判定：关闭的通道给一句可执行的原因，并注明
 *    该正向通道后续由谁点亮（`reopenBy`）。`--seed-pools` 与 `--round` 在 V3 下必填。
 * 2. **池面** `v3EvidencePoolOf` —— 用 `seed-pools/1` 既有 machinery 解析 + 校验 +
 *    `reflectEvidenceSeedsOf`，取当代证据池 `E_r`。**r=0 合法**：初始代 `E_0` 就是
 *    base-run 的证据池，没有前驱评级池，因此不要求轮换声明。
 * 3. **证据面** `auditV3Evidence` —— 逐组审核批跑产物的**逐局身份**：本批池标签必须
 *    是 `E_r` 本身（`poolId` / `pool=evidence` / `deriveVersion` / `frozenAt` 逐项对齐），
 *    显式 seed 清单必须是 `E_r` 的子集，`perGame` 逐行的 (seed, planSide) 必须唯一且
 *    覆盖声明的 seed。任一不齐 ⇒ 该组不可用作 V3 证据（fail-fast，不静默降级）。
 * 4. **段/模块面** `v3SectionEnabled` / `v3DeniedModuleKinds` —— 段级开关与模块开放限制。
 *
 * ## 与既有实现的边界
 *
 * - 本模块**不重写**池判据：解析/校验/轮换/碰撞/越权全部走 `seed-pools.ts`，
 *   跨池重叠、代次缺失、reflect 读 V/H 都由它抛 `SeedPoolAccessError`。
 * - 本模块**不做 IO**：配置 JSON、批跑 summary、指标报告与逐局记录都由调用方读好传入，
 *   因此全部判据可离线单测（见 `v3-evidence-input.test.ts`）。
 * - 默认路径（无 `--evolution-v3`）恒零变：所有出口在 `evolutionV3 !== true` 时返回
 *   「不关闭任何通道 / 无可拒绝项」，调用方无需额外分支。
 *
 * ## WP4 预留（本文件**不实现**、不导出端口）
 *
 * WP4 要在环内自拟沙盒（自己的对局模拟）替代 `cf_simulate` 这类引擎反事实与外部估值。
 * 该沙盒**不复用** `plan_simulate` / `cf_simulate`，也不复用它们的输入面：它由 WP4 实现时
 * 另开自己的 module kind 并接进本文件的模块清单。当前唯一约束是：V3 下这两个既有模拟
 * 模块保持关闭（见 `V3_DENIED_MODULE_KINDS`），WP4 落地时把新 kind 加进允许面即可，
 * 不需要改本文件之外的判据。
 *
 * ## WP2 正向通道（必须由 WP2 点亮）
 *
 * `--metric-report` / `--metric-records` 是 **V3 允许**的通道，但必须绑定到 `E_r` 与真实
 * 逐局身份：报告级 `data.poolId` 必须等于 `E_r.id`、`data.generation` 必须等于本轮 `r`，
 * 逐局记录的 `rawSeed` / `side` / `planSide` / `planId` / `runDir` 必须能在本轮 `E_r` 的
 * 已审核组里找到。`auditV3MetricBinding` 只做绑定，schema/池越权校验仍由
 * `metric-report-section.ts` 的既有 loader 负责（它已拒绝 `rating` / `final-analysis`
 * 的 seedUse 与 `heldout` 池标签）。
 */

import {
  assertSeedPoolsV1,
  reflectEvidenceSeedsOf,
  type SeedPoolV1,
  type SeedPoolsV1,
} from "../seed-pools.js"
import type { PlanMetricGameRecord } from "../metric-report.js"

// ── 1. 参数面：V3 的旗标判定 ──────────────────────────────────────────────

/**
 * 一个被 V3 关闭的输入通道。
 *
 * `reopenBy` 是**正向通道的归属**：`null` = 按设计在 V3 恒关（没有重新开放的打算）；
 * `"WP2"` / `"WP4"` = 该 WP 落地时必须点亮这条正向通道（当前 WP 只能先关，不能假装
 * 已经审核过）。
 */
export interface V3ClosedChannel {
  /** 旗标名（含 `--`），仅用于错误/审计文案 */
  flag: string
  /** 该旗标把什么带进来（V/H / 预测估值 / 执行模拟 / 其它未审核外部输入） */
  leak: "V/H" | "预测估值" | "执行模拟" | "未审核外部输入" | "无效协议"
  /** 为什么 V3 不能接受它 */
  reason: string
  /** 正向通道归属：null = 恒关；否则由该 WP 点亮 */
  reopenBy: "WP2" | "WP4" | null
}

/**
 * V3 关闭的外部输入旗标（顺序 = 错误文案顺序，稳定可测）。
 *
 * 注意 `--metric-report` / `--metric-records` **不在**此表：它们是允许的，由
 * `auditV3MetricBinding` 做绑定审核。
 */
export const V3_CLOSED_CHANNEL_RULES: readonly V3ClosedChannel[] = [
  {
    flag: "--note-file",
    leak: "未审核外部输入",
    reason: "外部注记是自由文本，无法核对是否夹带 V/H 读数或估值结论；V3 只接受可核身份的 E_r 产物",
    reopenBy: null,
  },
  {
    flag: "--eval-suffix",
    leak: "预测估值",
    reason: "eval 后缀指向 oracle/估值回算产物；V3 的证据口径固定 engine-only，不读任何回算副产品",
    reopenBy: null,
  },
  {
    flag: "--strength-gate",
    leak: "执行模拟",
    reason: "强度闸会按证据目录另跑 plan:gate 对局，产生的是本轮之外的执行结果，不是已发生的 E_r 对局轨迹",
    reopenBy: null,
  },
  {
    flag: "--route-audit",
    leak: "无效协议",
    reason: "route_audit 是换轴（switch_route）协议的前置门，V3 不开放换轴；其证据段也读 alternates 旁档",
    reopenBy: "WP2",
  },
  {
    flag: "--formal-gate-feedback",
    leak: "无效协议",
    reason: "正式门反馈是 v4.0.0/GamePlanV1 的受控恢复通道，与 V3 的 GamePlanV2 输入契约互斥",
    reopenBy: null,
  },
  {
    flag: "--final-closing-nudge",
    leak: "无效协议",
    reason: "收尾提示依赖正式门反馈，同样只对 v4.0.0 生效",
    reopenBy: null,
  },
  {
    flag: "--decision-value-evidence",
    leak: "预测估值",
    reason: "收益读数段是反事实价值估值，不是 E_r 已执行动作的读数",
    reopenBy: null,
  },
  {
    flag: "--decision-value-adoption",
    leak: "预测估值",
    reason: "采纳反馈用估值结论改写 patch 判定；V3 的 patch 判定只认静态回放的已执行轨迹",
    reopenBy: null,
  },
  {
    flag: "--reflect-stats",
    leak: "无效协议",
    reason: "V4 输入自检（checkReflectV4Inputs）要求 GamePlanV1 + v4.0.0，与 V3 的 GamePlanV2 互斥",
    reopenBy: null,
  },
  {
    flag: "--reflect-metrics",
    leak: "无效协议",
    reason: "同 --reflect-stats：V4 输入自检在 V3 输入上必然失败",
    reopenBy: null,
  },
  {
    flag: "--reflect-strict-validation",
    leak: "无效协议",
    reason: "严格校验要求 --portfolio + engine-only + GamePlanV1（v4 口径）",
    reopenBy: null,
  },
  {
    flag: "--reflect-repair-once",
    leak: "无效协议",
    reason: "一次性修复依赖严格校验（v4 口径）",
    reopenBy: null,
  },
] as const

/**
 * 关闭通道的**旗标名清单**（权威清单的可枚举形态；富记录见
 * {@link V3_CLOSED_CHANNEL_RULES}）。两者同源：名字由富表派生，不另写一份。
 */
export const V3_CLOSED_CHANNELS: readonly string[] = V3_CLOSED_CHANNEL_RULES.map((channel) => channel.flag)

/** `run-plan-reflect.ts` 里与 V3 判定相关的已解析旗标（只取判定需要的字段） */
export interface V3ReflectFlagInput {
  evolutionV3: boolean
  /** `--seed-pools <path>`；V3 必填 */
  seedPoolsPath: string | undefined
  /** `--metric-set <path>`；V3 生产路径必填（指标来自冻结配置文件，不由模型生成） */
  metricSetPath: string | undefined
  /** `--round <n>`；V3 必填（r=0 = 初始证据池 E_0） */
  round: number | undefined
  /** `--evidence` 已解析值（V3 恒 engine-only） */
  evidence: string
  /** `--note-file <path>` */
  noteFile: string | undefined
  /** `--eval-suffix <s>` */
  evalSuffix: string | undefined
  strengthGate: "on" | "off"
  routeAudit: "on" | "off"
  formalGateFeedback: boolean
  finalClosingNudge: boolean
  decisionValueEvidence: boolean
  decisionValueAdoption: boolean
  reflectStats: boolean
  reflectMetrics: boolean
  reflectStrictValidation: boolean
  reflectRepairOnce: boolean
  patch: boolean
}

/**
 * V3 参数面判定（纯函数）：返回**应当拒绝**的原因清单；空数组 = 通过。
 *
 * 非 V3（`evolutionV3 !== true`）恒返回空数组——默认路径不新增任何拒绝项。
 */
export function v3FlagErrors(input: V3ReflectFlagInput): string[] {
  if (!input.evolutionV3) return []
  const errors: string[] = []
  // 必填项：显式 seed-pools 配置 + 显式代次（不猜、不从产物反推）
  if (input.seedPoolsPath === undefined || input.seedPoolsPath.trim().length === 0) {
    errors.push(
      "--evolution-v3 需要显式 --seed-pools <seed-pools/1.json>："
        + "V3 的证据范围只由当代证据池 E_r 决定，不接受任意 --run-dir 自证",
    )
  }
  if (input.round === undefined) {
    errors.push("--evolution-v3 需要显式 --round <N>：N 选择 E_r（N=0 即初始证据池 E_0，同样合法）")
  }
  if (input.metricSetPath === undefined || input.metricSetPath.trim().length === 0) {
    // 与 CLI 口径对齐：V3 **新生产路径**必须有冻结指标集，避免「无指标也调模型」的臂。
    // 旧 WP1 批单测不设 evolutionV3，因此不受本判据影响。
    errors.push(
      "--evolution-v3 需要显式 --metric-set <plan-metric-set/1.json>：指标必须来自冻结配置文件 + "
        + "--metric-ids 子集选择，不由模型生成",
    )
  }
  if (!input.patch) {
    errors.push("--evolution-v3 需要 --patch（V3 只走 patch 修订协议）")
  }
  if (input.evidence !== "engine-only") {
    errors.push(`--evolution-v3 只接受 --evidence engine-only（收到 ${input.evidence}）`)
  }
  // 关闭通道：逐旗标点名，不做汇总式一句
  const closed: Record<string, boolean> = {
    "--note-file": input.noteFile !== undefined,
    "--eval-suffix": input.evalSuffix !== undefined,
    "--strength-gate": input.strengthGate === "on",
    "--route-audit": input.routeAudit === "on",
    "--formal-gate-feedback": input.formalGateFeedback,
    "--final-closing-nudge": input.finalClosingNudge,
    "--decision-value-evidence": input.decisionValueEvidence,
    "--decision-value-adoption": input.decisionValueAdoption,
    "--reflect-stats": input.reflectStats,
    "--reflect-metrics": input.reflectMetrics,
    "--reflect-strict-validation": input.reflectStrictValidation,
    "--reflect-repair-once": input.reflectRepairOnce,
  }
  for (const channel of V3_CLOSED_CHANNEL_RULES) {
    if (closed[channel.flag] !== true) continue
    const reopen = channel.reopenBy === null
      ? "该通道在 V3 按设计恒关"
      : `该正向通道必须由 ${channel.reopenBy} 实现后再开放（当前只关不开，不假装已审核）`
    errors.push(`${channel.flag} 在 V3 关闭（${channel.leak}）：${channel.reason}；${reopen}`)
  }
  return errors
}

/**
 * V3 关闭通道的审计日志行（启动时打印一行，符合「要清楚记录」）。
 * 非 V3 返回空数组。
 */
export function v3ClosedChannelNotes(evolutionV3: boolean): string[] {
  if (!evolutionV3) return []
  const byWhom = new Map<string, string[]>()
  for (const channel of V3_CLOSED_CHANNEL_RULES) {
    if (channel.reopenBy === null) continue
    const list = byWhom.get(channel.reopenBy) ?? []
    list.push(channel.flag)
    byWhom.set(channel.reopenBy, list)
  }
  const permanent = V3_CLOSED_CHANNEL_RULES.filter((c) => c.reopenBy === null).map((c) => c.flag)
  const notes = [
    `[v3] 输入隔离：关闭 ${V3_CLOSED_CHANNEL_RULES.length} 个外部通道（恒关：${permanent.join(", ")}）`,
  ]
  for (const [who, flags] of [...byWhom.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    notes.push(`[v3] ${who} 必须点亮的正向通道（当前先关）：${flags.join(", ")}`)
  }
  notes.push("[v3] metric-report/metric-records 保持开放，但须绑定 E_r 与逐局身份（auditV3MetricBinding）")
  return notes
}

// ── 2. 池面：用既有 machinery 取 E_r ──────────────────────────────────────

export interface V3EvidencePoolResolution {
  /** 解析+校验通过的配置；配置不合法 ⇒ null */
  config: SeedPoolsV1 | null
  /** 当代证据池 E_r；缺该代次 / 越权 ⇒ null */
  pool: SeedPoolV1 | null
  errors: string[]
}

/**
 * 解析 `seed-pools/1` 并取当代证据池 `E_r`（纯函数）。
 *
 * 判据全部复用 `seed-pools.ts`：`assertSeedPoolsV1` 做 schema/轮换/碰撞校验，
 * `reflectEvidenceSeedsOf` 做「reflect 只能读 evidence 池 + 命中第 r 代」的访问控制。
 * **r=0 合法**：`E_0` 是初始证据池，没有前驱评级池，轮换只对 r≥2 强制。
 */
export function v3EvidencePoolOf(rawConfig: unknown, round: number): V3EvidencePoolResolution {
  let config: SeedPoolsV1
  try {
    config = assertSeedPoolsV1(rawConfig)
  } catch (e) {
    return { config: null, pool: null, errors: [e instanceof Error ? e.message : String(e)] }
  }
  try {
    return { config, pool: reflectEvidenceSeedsOf(config, round), errors: [] }
  } catch (e) {
    const hint = round === 0
      ? "（r=0 即初始证据池 E_0：请在配置里显式声明 role=evidence、round=0 的池）"
      : `（E_${round} 必须是 role=evidence、round=${round} 的池；缺该代次就不能跑该代反思）`
    return { config, pool: null, errors: [`${e instanceof Error ? e.message : String(e)}${hint}`] }
  }
}

// ── 3. 证据面：逐组审核 E_r 与逐局身份 ────────────────────────────────────

/** 一组的批跑产物（调用方已读好；本模块不碰盘） */
export interface V3EvidenceGroupInput {
  /** 组名（run 目录 basename；进错误/读数） */
  label: string
  /** run 目录（错误文案用） */
  dir: string
  /** 本侧批跑 summary.json 原文 */
  summary: Record<string, unknown>
  /** 本侧计划文件的可核身份（planId / version；缺省 = 无法核对，按错误处理） */
  plan?: { planId?: string; version?: string }
}

/** 一组的审核读数（无论通过与否都给出，便于日志与后续绑定） */
/**
 * 一局证据的**逐局身份元组**（V3 的唯一匹配单位）。
 *
 * 为什么必须是元组而不是几个独立集合：seed 在池里、planId 在已审核集合里、目录同 basename
 * 这三件事**各自**都成立，合起来仍可能不是同一局——独立集合的匹配等于允许笛卡尔拼接，
 * 也允许「同名目录伪装」与「同一局复制多份占数」。所以逐局身份的判据只有一个：
 * `(dir, seed, planSide, gameDir)` 四元组必须精确命中已审核 `perGame` 行。
 */
export interface V3AuditedGameIdentity {
  /** 该局所属证据组目录（审核时声明的 dir，逐字比较） */
  dir: string
  /** 该组计划身份（记录必须与它一致） */
  planId: string | null
  /** 该组组名（只进错误文案；不作为身份判据——basename 可被同名目录伪装） */
  label: string
  seed: number
  planSide: 0 | 1
  /** 该局的目录名（`game-*`），与 `perGame[].gameDir` 同源 */
  gameDir: string
}

export interface V3EvidenceGroupReading {
  label: string
  dir: string
  poolId: string | null
  poolRole: string | null
  deriveVersion: number | null
  frozenAt: string | null
  gameVersion: string | null
  planId: string | null
  /** summary 声明的局数 */
  games: number
  /** 本组声明的显式 raw seed 清单 */
  seeds: number[]
  /** perGame 逐局行数 */
  perGameRows: number
  /** (seed, planSide, gameDir) 全覆盖且无重复 */
  identityComplete: boolean
  /**
   * 本组**逐局身份元组**清单（审核通过时即此后可被 metric 记录精确匹配的闭集）。
   * 逐局身份不完整时仍给出已成功解析的元组，供错误诊断；调用方只看 `identityComplete`。
   */
  gameIdentities: V3AuditedGameIdentity[]
}

export interface V3EvidenceAudit {
  ok: boolean
  errors: string[]
  notes: string[]
  groups: V3EvidenceGroupReading[]
  /** 本臂可见 raw seed 并集（升序去重） */
  visibleSeeds: number[]
  /** 本臂可见局数（= 各组 summary.games 之和） */
  games: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asSeedList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null
  if (!value.every((seed) => typeof seed === "number" && Number.isSafeInteger(seed))) return null
  return value as number[]
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * 逐组审核 V3 证据（纯函数）。
 *
 * 判定顺序与文案都按「一次列全」：不因为第一组失败就跳过其余组，调用方可以把全部错误
 * 一次打印给操作者。每组必须同时满足：
 *
 * 1. `summary.seedPool` 是**当代证据池**标签（`poolId === E_r.id`、`pool === "evidence"`、
 *    `deriveVersion` / `frozenAt` 与配置一致）——V/H 池产物借道即在此被拒；
 * 2. `summary.seeds` 非空、无重复、逐项属于 `E_r.rawSeeds`；
 * 3. `summary.games` 与显式 seed 数一致（`seatPairs` 时 = 2 × seed 数）；
 * 4. `summary.perGame` 行数 = `games`，逐行 `seed` 属于本组声明清单且池标签一致，
 *    (seed, planSide) 唯一且覆盖每个声明的 seed（**逐局身份**可说清）；
 * 5. 组内 `deriveVersion`（summary 级与逐行级）一致；`gameVersion` 已标注；
 * 6. 计划文件身份可核（`planId` 与 summary 声明的 planId 不冲突）。
 */
export function auditV3Evidence(input: {
  pool: SeedPoolV1
  /** 配置级 deriveVersion（`seed-pools/1.deriveVersion`） */
  deriveVersion: number
  /** 配置级冻结时点 */
  frozenAt: string
  groups: readonly V3EvidenceGroupInput[]
}): V3EvidenceAudit {
  const { pool, deriveVersion, frozenAt, groups } = input
  const errors: string[] = []
  const notes: string[] = []
  const readings: V3EvidenceGroupReading[] = []
  const poolSeeds = new Set(pool.rawSeeds)
  if (groups.length === 0) {
    errors.push("V3 证据为空：--run-dir 至少要有一组 E_r 批跑产物")
  }
  for (const group of groups) {
    const summary = group.summary
    const tag = asRecord(summary.seedPool)
    const poolId = typeof tag?.poolId === "string" ? tag.poolId : null
    const poolRole = typeof tag?.pool === "string" ? tag.pool : null
    const tagDerive = typeof tag?.deriveVersion === "number" ? tag.deriveVersion : null
    const tagFrozenAt = typeof tag?.frozenAt === "string" ? tag.frozenAt : null
    const summaryPlanId = typeof summary.planId === "string" ? summary.planId : null
    const planId = group.plan?.planId ?? summaryPlanId
    const gameVersion = typeof summary.gameVersion === "string" ? summary.gameVersion : null
    const games = asNonNegativeInt(summary.games) ?? 0
    const declaredSeeds = asSeedList(summary.seeds) ?? []
    const perGame = Array.isArray(summary.perGame) ? summary.perGame : null
    const seatPairs = summary.seatPairs === true
    const at = `${group.label}（${group.dir}）`

    // ① 池标签：必须是 E_r 本身（这是 V/H 借道的唯一机械断面）
    if (tag === null) {
      errors.push(
        `${at}：summary 缺 seedPool 池标签——V3 无法核对本批是否属于 ${pool.id}（未登记池归属的旧产物不能用）`,
      )
    } else {
      if (poolId !== pool.id) {
        errors.push(
          `${at}：summary.seedPool.poolId=${String(poolId)} 不是本轮证据池 ${pool.id}`
            + (poolRole === "rating" || poolRole === "heldout"
              ? `（角色 ${poolRole} = ${poolRole === "rating" ? "评级池 V" : "封存池 H"}，V/H 不得进入反思）`
              : ""),
        )
      }
      if (poolRole !== "evidence") {
        errors.push(`${at}：summary.seedPool.pool=${String(poolRole)}，V3 只接受 evidence 池标签`)
      }
      if (tagDerive !== deriveVersion) {
        errors.push(`${at}：summary.seedPool.deriveVersion=${String(tagDerive)} 与配置 ${deriveVersion} 不一致（派生契约不同批不可混用）`)
      }
      if (tagFrozenAt !== frozenAt) {
        errors.push(`${at}：summary.seedPool.frozenAt=${String(tagFrozenAt)} 与配置 ${frozenAt} 不一致（池冻结时点不同批不可混用）`)
      }
    }

    // ② 显式 seed 清单必须落在 E_r 内
    if (declaredSeeds.length === 0) {
      errors.push(`${at}：summary 缺显式 seeds 清单——V3 逐局身份只能由显式 raw seed 说清`)
    } else {
      if (new Set(declaredSeeds).size !== declaredSeeds.length) {
        errors.push(`${at}：summary.seeds 有重复 raw seed`)
      }
      const outside = declaredSeeds.filter((seed) => !poolSeeds.has(seed))
      if (outside.length > 0) {
        errors.push(
          `${at}：summary.seeds 有 ${outside.length} 个不属于 ${pool.id} 的 raw seed：${JSON.stringify(outside.slice(0, 10))}`
            + (outside.length > 10 ? "（仅列前 10 个）" : ""),
        )
      }
    }

    // ③ 局数与 seed 数一致（seatPairs 时每 seed 两局）
    if (declaredSeeds.length > 0) {
      const expected = seatPairs ? declaredSeeds.length * 2 : declaredSeeds.length
      if (games !== expected) {
        errors.push(
          `${at}：summary.games=${games} 与显式 seed 数 ${declaredSeeds.length}`
            + `${seatPairs ? "（seatPairs，每 seed 两局）" : ""} 应为 ${expected} 不一致`,
        )
      }
    }

    // ④ 逐局身份：(seed, planSide, gameDir) 唯一 + 覆盖全部声明 seed
    let identityComplete = false
    const gameIdentities: V3AuditedGameIdentity[] = []
    if (perGame === null) {
      errors.push(`${at}：summary 缺 perGame 逐局行——V3 无法逐局核对身份`)
    } else {
      if (perGame.length !== games) {
        errors.push(`${at}：summary.perGame 有 ${perGame.length} 行，与 games=${games} 不一致`)
      }
      // 重复训练样本判据 = (seed, planSide)：**与 gameDir 无关**。同一 seed 的同一座次
      // 只能有一条逐局——换 gameDir 复制一份仍是同一训练样本被数了两次（会把有效样本量
      // 虚报成 2 倍）。gameDir 进三元组只用于 metric 绑定，不用于去重。
      const seenSeat = new Set<string>()
      const rowsPerSeed = new Map<number, number>()
      const seatsPerSeed = new Map<number, Set<number>>()
      const covered = new Set<number>()
      let rowProblems = 0
      for (const [index, rawRow] of perGame.entries()) {
        const row = asRecord(rawRow)
        if (row === null) {
          errors.push(`${at}：perGame[${index}] 不是对象`)
          rowProblems += 1
          continue
        }
        const seed = asNonNegativeInt(row.seed)
        const planSide = row.planSide
        const gameDir = typeof row.gameDir === "string" && row.gameDir.trim().length > 0 ? row.gameDir : null
        if (seed === null) {
          errors.push(`${at}：perGame[${index}].seed 缺失或不合法`)
          rowProblems += 1
          continue
        }
        if (!declaredSeeds.includes(seed)) {
          errors.push(`${at}：perGame[${index}].seed=${seed} 不在本组声明的 seeds 清单内`)
          rowProblems += 1
        }
        if (planSide !== 0 && planSide !== 1) {
          errors.push(`${at}：perGame[${index}].planSide=${String(planSide)} 不是 0|1`)
          rowProblems += 1
          continue
        }
        if (gameDir === null) {
          // 逐局身份必须带目录名：只有 (seed, planSide) 无法区分「同一 seed 的两局」与
          // 「同一局复制两份」，也无法被 metric 记录精确匹配。
          errors.push(`${at}：perGame[${index}].gameDir 缺失——逐局身份需要 (seed, planSide, gameDir) 三元组`)
          rowProblems += 1
        }
        const seatKey = `${seed}:${planSide}`
        if (seenSeat.has(seatKey)) {
          errors.push(
            `${at}：重复训练样本 (seed=${seed}, planSide=${planSide})——同一 seed 的同一座次只能有一条逐局，`
              + "换 gameDir 复制也仍是同一样本（有效样本量不得虚报）",
          )
          rowProblems += 1
        }
        seenSeat.add(seatKey)
        rowsPerSeed.set(seed, (rowsPerSeed.get(seed) ?? 0) + 1)
        const seats = seatsPerSeed.get(seed) ?? new Set<number>()
        seats.add(planSide)
        seatsPerSeed.set(seed, seats)
        covered.add(seed)
        if (gameDir !== null) {
          gameIdentities.push({
            dir: group.dir,
            planId: group.plan?.planId ?? summaryPlanId,
            label: group.label,
            seed,
            planSide,
            gameDir,
          })
        }
        const rowTag = asRecord(row.seedPool)
        if (rowTag !== null && typeof rowTag.poolId === "string" && rowTag.poolId !== pool.id) {
          errors.push(`${at}：perGame[${index}].seedPool.poolId=${rowTag.poolId} 不是 ${pool.id}`)
          rowProblems += 1
        }
        if (typeof row.deriveVersion === "number" && row.deriveVersion !== deriveVersion) {
          errors.push(`${at}：perGame[${index}].deriveVersion=${row.deriveVersion} 与配置 ${deriveVersion} 不一致`)
          rowProblems += 1
        }
      }
      const missing = declaredSeeds.filter((seed) => !covered.has(seed))
      if (missing.length > 0) {
        errors.push(`${at}：perGame 未覆盖 ${missing.length} 个声明的 raw seed：${JSON.stringify(missing.slice(0, 10))}`)
        rowProblems += 1
      }
      // 完整座位检查：每个声明 seed 的局数必须恰为 seatPairs ? 2 : 1，且 seatPairs 时两座齐备。
      // 这条是**独立于**去重的样本量判据：去重挡住「一局被数两次」，本判据挡住「一局都没数」。
      const expectedRowsPerSeed = seatPairs ? 2 : 1
      for (const seed of declaredSeeds) {
        const rows = rowsPerSeed.get(seed) ?? 0
        if (rows !== expectedRowsPerSeed) {
          errors.push(
            `${at}：seed=${seed} 有 ${rows} 条逐局记录，应为 ${expectedRowsPerSeed}`
              + `${seatPairs ? "（seatPairs：同一 seed 每座各一局）" : "（未开 seatPairs：每 seed 一局）"}`,
          )
          rowProblems += 1
        }
        if (seatPairs) {
          const seats = seatsPerSeed.get(seed) ?? new Set<number>()
          const missingSeats = [0, 1].filter((side) => !seats.has(side))
          if (rows > 0 && missingSeats.length > 0) {
            errors.push(
              `${at}：seed=${seed} 的座位不全——缺 planSide ${missingSeats.join("/")} `
                + "（seatPairs 要求同一 seed 两座各一局，否则该 seed 的座位对照不成立）",
            )
            rowProblems += 1
          }
        }
      }
      identityComplete = rowProblems === 0
    }

    // ⑤ 版本/计划身份
    if (gameVersion === null) {
      errors.push(`${at}：summary 未标注 gameVersion，V3 无法断言证据批次版本`)
    }
    if (typeof summary.deriveVersion === "number" && summary.deriveVersion !== deriveVersion) {
      errors.push(`${at}：summary.deriveVersion=${summary.deriveVersion} 与配置 ${deriveVersion} 不一致`)
    }
    if (group.plan?.planId === undefined) {
      errors.push(`${at}：缺计划文件身份（plan.planId），V3 无法把逐局记录绑到被修订计划`)
    }
    if (summaryPlanId !== null && group.plan?.planId !== undefined && summaryPlanId !== group.plan.planId) {
      errors.push(`${at}：summary.planId=${summaryPlanId} 与计划文件 planId=${group.plan.planId} 不一致（错批/跨代产物）`)
    }

    readings.push({
      label: group.label,
      dir: group.dir,
      poolId,
      poolRole,
      deriveVersion: tagDerive ?? (typeof summary.deriveVersion === "number" ? summary.deriveVersion : null),
      frozenAt: tagFrozenAt,
      gameVersion,
      planId: planId ?? null,
      games,
      seeds: declaredSeeds,
      perGameRows: perGame?.length ?? 0,
      identityComplete,
      gameIdentities,
    })
  }

  const visibleSeedSet = new Set<number>()
  for (const reading of readings) for (const seed of reading.seeds) visibleSeedSet.add(seed)
  const visibleSeeds = [...visibleSeedSet].sort((a, b) => a - b)
  const outsideVisible = visibleSeeds.filter((seed) => !poolSeeds.has(seed))
  const games = readings.reduce((sum, reading) => sum + reading.games, 0)
  if (errors.length === 0) {
    notes.push(
      `[v3] 证据审核通过：${readings.length} 组，${games} 局，raw seed ${visibleSeeds.length} 个全部落在 ${pool.id}`
        + `（E_${String(pool.round)}，deriveVersion=${deriveVersion}）`,
    )
  }
  if (outsideVisible.length > 0 && visibleSeeds.length > 0) {
    // 上面逐组已报过越界 seed；这里只补一句并集口径，避免操作性读者误以为审核通过。
    notes.push(`[v3] 可见 seed 并集中有 ${outsideVisible.length} 个不属于 ${pool.id}（见上方逐组错误）`)
  }
  return { ok: errors.length === 0, errors, notes, groups: readings, visibleSeeds, games }
}

// ── 4. 段面：V3 关闭的提示词证据段 ────────────────────────────────────────

/** V3 关闭的注入段（`# Opening probe` / `# Branch-Q scan` 等） */
export type V3ClosedSection =
  | "opening-probe"
  | "branch-q-scan"
  | "alternates"
  | "route-audit-evidence"
  | "decision-value"
  | "oracle-lite"
  | "eval-summary"

export interface V3ClosedSectionRule {
  section: V3ClosedSection
  /** 人可读名（日志用） */
  title: string
  leak: "V/H" | "预测估值" | "执行模拟" | "未审核外部输入"
  reason: string
  reopenBy: "WP2" | null
}

/**
 * V3 关闭的证据段。
 *
 * 关闭的共同判据是「内容不由**当代已审核 E_r 的已执行动作**派生」：opening-probe 与
 * alternates 是旁档（可能来自另一代 / 另一棵树），branch-Q 与 decision-value 是价值
 * 读数（预测估值），route-audit 证据依赖 alternates，oracle-lite 与 eval 汇总是回算产物。
 *
 * **不关闭**：Battle stats、decision-point trace digest、card-face、repetition、
 * intent mesh、late-play、anchor assertions —— 它们只由 E_r 的已执行 trace 或计划文件本身派生。
 */
export const V3_CLOSED_SECTIONS: readonly V3ClosedSectionRule[] = [
  {
    section: "opening-probe",
    title: "# Opening probe",
    leak: "未审核外部输入",
    reason: "opening-probe 是 run 目录旁档，可能是另一代/另一棵树的历史产物；旁档没有逐局身份可与 E_r 对齐",
    reopenBy: "WP2",
  },
  {
    section: "branch-q-scan",
    title: "# Branch-Q scan",
    leak: "预测估值",
    reason: "branch-Q 扫描是逐决策点的价值读数（价值模型路径产物），属于预测估值而非已执行动作证据",
    reopenBy: null,
  },
  {
    section: "alternates",
    title: "Alternate route reference",
    leak: "未审核外部输入",
    reason: "alternates 是 plan:author 的候选旁档，等同换轴材料；V3 不开放 switch_route 换轴",
    reopenBy: null,
  },
  {
    section: "route-audit-evidence",
    title: "route audit evidence",
    leak: "未审核外部输入",
    reason: "route 证据段由 alternates + opening 候选拼成，两者在 V3 都不可用",
    reopenBy: "WP2",
  },
  {
    section: "decision-value",
    title: "# Decision value",
    leak: "预测估值",
    reason: "收益读数是反事实价值估值，无法由已执行动作直接读出",
    reopenBy: null,
  },
  {
    section: "oracle-lite",
    title: "# Oracle aggregate readout",
    leak: "预测估值",
    reason: "oracle 聚合读数是回算产物（引擎 oracle 推荐值），不是玩家视角证据",
    reopenBy: null,
  },
  {
    section: "eval-summary",
    title: "run-level eval summary",
    leak: "预测估值",
    reason: "eval 汇总由 oracle 回算生成，V3 固定 engine-only",
    reopenBy: null,
  },
] as const

/** 段是否可用：非 V3 恒 true（默认路径零变），V3 下只有关闭表之外的段可用 */
export function v3SectionEnabled(section: V3ClosedSection, evolutionV3: boolean): boolean {
  if (!evolutionV3) return true
  return !V3_CLOSED_SECTIONS.some((entry) => entry.section === section)
}

/** 关闭段里由后续 WP 点亮的那几条（启动审计用；非 V3 返回空） */
export function v3ReopenableSections(): readonly V3ClosedSectionRule[] {
  return V3_CLOSED_SECTIONS.filter((entry) => entry.reopenBy !== null)
}

// ── 5. 模块面：V3 的模块开放限制 ──────────────────────────────────────────

/**
 * V3 拒绝开放的模块 kind。
 *
 * - `plan_simulate`：把新规则树在语料上做静态回放矩阵——那是「如果这样改会怎样」的
 *   模拟读数，不是 E_r 已发生动作；
 * - `cf_simulate`：用引擎对单个决策点跑反事实（`SimAdapter` + `simulateCounterfactual`），
 *   属于执行模拟，且带外部估值。
 *
 * 其余 reflect 模块（decision_detail / rule_drilldown / fallback_detail / fallback_report /
 * game_summary）只读 E_r 的已执行 trace，且已被 engine-only 门控住 eval 分支，故保留。
 *
 * **WP4 预留**：WP4 的自拟沙盒不复用上面两个 kind,也不通过这里放行；它落地时另开自己的
 * kind 并替换本清单，判据集中在本文件即可（当前 WP 不实现、不导出端口）。
 */
export const V3_DENIED_MODULE_KINDS: readonly string[] = ["plan_simulate", "cf_simulate"] as const

/** 传给模块解析器的拒开清单：非 V3 恒空（默认路径零变） */
export function v3DeniedModuleKinds(evolutionV3: boolean): readonly string[] {
  return evolutionV3 ? V3_DENIED_MODULE_KINDS : []
}

// ── 6. 指标面：`--metric-report` / `--metric-records` 的 E_r 绑定审核 ─────

/** 指标报告侧的绑定输入（报告已通过 `metric-report-section.ts` 的 loader 校验） */
export interface V3MetricBindingInput {
  /** reflect 本侧（`--side`） */
  side: 0 | 1
  /** 本轮代次 `--round` */
  round: number
  /** 当代证据池 id（`E_r.id`） */
  evidencePoolId: string
  /** 当代证据池的显式 raw seed 清单 */
  evidenceSeeds: readonly number[]
  /** 配置级派生版本（用于与逐局记录对账） */
  deriveVersion: number
  /** 报告元数据（`PlanMetricReportV1.data` 的最小子集） */
  reportData: {
    poolId: string | null
    generation: number | null
    seedUse: string
    games: number
  }
  /** 已审核的证据组读数（来自 `auditV3Evidence`） */
  groups: readonly V3EvidenceGroupReading[]
  /** 逐局记录（`--metric-records` / 同目录旁档；缺省 = 无法逐局绑定） */
  records: readonly PlanMetricGameRecord[] | null
  /** 注入面用到的 R1/R2 切片（loader 已筛好；这里只核它们的身份） */
  slices: readonly {
    readonly rawSeed: number
    readonly planSide: 0 | 1
    readonly runDirLabel: string
  }[]
}

export interface V3MetricBindingAudit {
  ok: boolean
  errors: string[]
  notes: string[]
}

/**
 * `--metric-report` / `--metric-records` 的 V3 绑定审核（纯函数）。
 *
 * 既有 loader（`metric-report-section.ts`）已经拒绝 rating/heldout 的 seedUse、非玩家视角、
 * 不可迁移指标，并拒绝全知报告——那部分是 WP2 的地盘，本函数**不重复**。这里只补 V3 需要的
 * **来源证明**：报告与逐局记录必须能对上本轮 E_r 与**真实逐局身份**，否则「同 E_r 的冻结
 * 指标」只是一句声明。
 *
 * ## 为什么是元组精确匹配（而不是几个独立集合）
 *
 * 早期实现用「seed 在池内 + planId 在已审核集合内 + 目录 basename 相同」三条独立判据，那等于
 * 允许**笛卡尔拼接**：任取一个池内 seed、任取一个已审核 planId、任取一个已审核目录名，拼出来的
 * 记录从未真实发生过也能通过。两个更直接的绕过是：
 *
 * - **同名目录伪装**：`/tmp/other/vs-opp-a` 的 basename 与被审核的 `vs-opp-a` 相同 ⇒ 外来批次冒充；
 * - **同一局复制占数**：把同一局的行复制 N 份，用「局数对得上」冒充覆盖。
 *
 * 因此唯一判据是逐局身份四元组 `(dir, seed, planSide, gameDir)` 必须**精确命中**已审核的
 * `perGame` 行；且同一条已审核身份最多被一行记录认领（复制即为错误），全部已审核身份都必被
 * 认领（缺一即「覆盖不全」）。目录只按**完整路径**比较：只给 basename 的 `runDir` 无法证明
 * 来源 ⇒ 本臂**fail closed**（WP1 不能验证来源就不放行；WP2 出记录时必须写完整 run 目录）。
 *
 * ## 硬判据
 *
 * 1. `reportData.poolId` 必须等于 `E_r.id`（不接受 null：null 等于「不知道是哪一池」）；
 * 2. `reportData.generation` 必须等于本轮 `r`（同上，不接受 null）；
 * 3. `reportData.games` 必须等于本臂已审核局数之和；
 * 4. 逐局记录必须存在（V3 不接受只有报告、没有逐局记录 ⇒ 无法核对来源）；
 * 5. 每条记录必须命中一条已审核逐局身份，且 `planId` / `side` / `deriveVersion`（若有）/
 *    `seedPoolTag`（若有）与**该条身份所属组**一致；`seedPoolTag` 不得是 V/H 池标签；
 * 6. 注入切片（R1/R2 真正进模型的那几行）必须命中同一个已审核身份闭集；
 * 7. 任一硬判据失败 ⇒ `ok=false`，调用方**不得**把该报告注入 prompt（fail closed）。
 */
export function auditV3MetricBinding(input: V3MetricBindingInput): V3MetricBindingAudit {
  const errors: string[] = []
  const notes: string[] = []
  const poolSeeds = new Set(input.evidenceSeeds)
  const auditedGames = input.groups.reduce((sum, group) => sum + group.games, 0)

  // ── 报告级：池与代次必须自报且等于本轮 E_r ──────────────────────────────
  if (input.reportData.poolId === null) {
    errors.push(
      `metric-report.data.poolId 缺省：V3 要求报告显式声明所属证据池 ${input.evidencePoolId}`
        + "（null 等于无法核对，WP2 生成报告时必须写入 poolId）",
    )
  } else if (input.reportData.poolId !== input.evidencePoolId) {
    errors.push(
      `metric-report.data.poolId=${input.reportData.poolId} 不是本轮证据池 ${input.evidencePoolId}`,
    )
  }
  if (input.reportData.generation === null) {
    errors.push(
      `metric-report.data.generation 缺省：V3 要求报告显式声明代次 ${input.round}`
        + "（WP2 生成报告时必须写入 generation）",
    )
  } else if (input.reportData.generation !== input.round) {
    errors.push(`metric-report.data.generation=${input.reportData.generation} 不是本轮 r=${input.round}`)
  }
  if (input.reportData.seedUse !== "evidence") {
    // metric-confirmation 也是合法 seedUse，但它不是本臂的 E_r 语料；V3 只接受 evidence 口径。
    errors.push(
      `metric-report.data.seedUse=${input.reportData.seedUse}：V3 只接受 evidence（`
        + "同 E_r 口径；metric-confirmation 属于另一池的确认批次）",
    )
  }
  if (input.reportData.games !== auditedGames) {
    errors.push(
      `metric-report.data.games=${input.reportData.games} 与本臂已审核证据局数 ${auditedGames} 不一致`,
    )
  }

  // ── 逐局身份闭集：以 (dir, seed, planSide, gameDir) 四元组为准 ─────────────
  const identityIndex = new Map<string, V3AuditedGameIdentity>()
  let unauditedGroups = 0
  for (const group of input.groups) {
    if (!group.identityComplete) {
      unauditedGroups += 1
      continue
    }
    for (const identity of group.gameIdentities) {
      identityIndex.set(identityKeyOf(identity.dir, identity.seed, identity.planSide, identity.gameDir), identity)
    }
  }
  if (unauditedGroups > 0) {
    errors.push(
      `有 ${unauditedGroups} 个证据组的逐局身份未通过审核（identityComplete=false）：`
        + "V3 不能把指标记录绑到未核实的身份上（先修证据批，再谈指标绑定）",
    )
  }
  // 目录只按完整路径排队；只给 basename 的一律视为无法证明来源（fail closed）。
  const auditedDirs = new Set(input.groups.map((group) => normalizeDirPath(group.dir)))

  // ── 逐局记录：必须精确命中已审核身份，且一条身份只能被认领一次 ──────────────
  const claimed = new Set<string>()
  if (input.records === null) {
    errors.push(
      "V3 需要逐局记录（--metric-records 或报告同目录的 metric-records.json）："
        + "只有报告无法把指标读数绑到 (dir, seed, planSide, gameDir) 逐局身份",
    )
  } else {
    if (input.records.length === 0) {
      errors.push("metric-records 为空：V3 不接受空记录集的指标报告")
    }
    for (const [index, record] of input.records.entries()) {
      const at = `metric-records[${index}]`
      let rowOk = true
      if (record.side !== input.side) {
        errors.push(`${at}.side=${record.side} 与本侧 --side ${input.side} 不一致`)
        rowOk = false
      }
      if (record.planSide !== 0 && record.planSide !== 1) {
        errors.push(`${at}.planSide=${String(record.planSide)} 不是 0|1`)
        rowOk = false
      }
      if (!poolSeeds.has(record.rawSeed)) {
        errors.push(`${at}.rawSeed=${record.rawSeed} 不属于证据池 ${input.evidencePoolId}`)
        rowOk = false
      }
      if (typeof record.deriveVersion === "number" && record.deriveVersion !== input.deriveVersion) {
        errors.push(`${at}.deriveVersion=${record.deriveVersion} 与配置 ${input.deriveVersion} 不一致`)
        rowOk = false
      }
      if (record.seedPoolTag !== null) {
        const tag = record.seedPoolTag.toLowerCase()
        if (tag !== "evidence" && tag !== input.evidencePoolId.toLowerCase()) {
          errors.push(`${at}.seedPoolTag=${record.seedPoolTag} 不是证据池标签（V/H 读数不得进入反思）`)
          rowOk = false
        }
      }
      const recordDir = normalizeDirPath(record.runDir)
      if (!/[/\\]/.test(record.runDir)) {
        errors.push(
          `${at}.runDir=${record.runDir} 只有目录名（basename）：V3 无法证明它来自已审核的 run 目录`
            + "（同名目录可伪装）⇒ 记录必须写完整 run 目录路径",
        )
        rowOk = false
      } else if (!auditedDirs.has(recordDir)) {
        errors.push(
          `${at}.runDir=${record.runDir} 不是本臂已审核的 run 目录`
            + `（已审核：${[...auditedDirs].slice(0, 4).join(", ")}${auditedDirs.size > 4 ? " …" : ""}）`,
        )
        rowOk = false
      }
      if (typeof record.gameDir !== "string" || record.gameDir.trim().length === 0) {
        errors.push(`${at}.gameDir 缺失：逐局身份需要 (dir, seed, planSide, gameDir) 四元组`)
        rowOk = false
      }
      const key = identityKeyOf(recordDir, record.rawSeed, record.planSide, record.gameDir ?? "")
      const identity = identityIndex.get(key)
      if (identity === undefined) {
        if (rowOk) {
          // 走到这里 = 各字段单看都合法，但四元组从未真实发生（笛卡尔拼接 / 换座 / 换目录）
          errors.push(
            `${at} 的逐局身份 (dir=${record.runDir}, seed=${record.rawSeed}, planSide=${record.planSide}, `
              + `gameDir=${record.gameDir ?? ""}) 不在已审核证据里：V3 不接受拼接或换座记录`,
          )
        }
      } else {
        if (identity.planId !== null && record.planId !== identity.planId) {
          errors.push(
            `${at}.planId=${record.planId} 与该局所属组计划身份 ${identity.planId} 不一致`,
          )
        }
        if (claimed.has(key)) {
          errors.push(
            `${at} 重复认领同一逐局身份 (seed=${record.rawSeed}, planSide=${record.planSide}, `
              + `gameDir=${record.gameDir ?? ""})：同一局复制多份不能当额外证据`,
          )
        }
        claimed.add(key)
      }
    }
    // 覆盖必须完整：所有已审核身份都要被认领（否则报告只覆盖了子集，却冒充全量）
    const missing = [...identityIndex.keys()].filter((key) => !claimed.has(key))
    if (missing.length > 0) {
      const sample = missing.slice(0, 4).map((key) => {
        const [, seed, planSide, gameDir] = key.split("\u0000")
        return `${String(seed)}/${String(planSide)}/${String(gameDir)}`
      })
      errors.push(
        `metric-records 未覆盖 ${missing.length} 条已审核逐局身份（例：${sample.join(", ")}`
          + `${missing.length > 4 ? " …" : ""}）：V3 要求指标报告覆盖本轮全部 E_r 对局，否则读数只代表子集`,
      )
    }
    if (errors.length === 0) {
      notes.push(
        `[v3] metric 绑定通过：${claimed.size} 条逐局身份精确命中，`
          + `${input.records.length} 条记录、poolId=${input.evidencePoolId}、r=${input.round}`,
      )
    }
  }

  // ── 注入切片：与记录同一身份闭集（切片是真正进模型的那几行）─────────────────
  const auditedLabelToDir = new Map(input.groups.map((group) => [group.label, group.dir]))
  for (const [index, slice] of input.slices.entries()) {
    const sliceDir = auditedLabelToDir.get(slice.runDirLabel)
    if (slice.runDirLabel.length === 0 || sliceDir === undefined) {
      errors.push(
        `metric slice[${index}].runDirLabel=${slice.runDirLabel} 不在本臂已审核的证据组内`,
      )
      continue
    }
    // 切片形态（loader 的 `MetricReportSliceExample`）只有 (label, seed, planSide)，不含 gameDir
    // ⇒ 用「该组内存在 (seed, planSide) 的已审核身份」作判据。同组内 (seed, planSide) 已被
    // `auditV3Evidence` 强制唯一，因此这条判据不存在歧义。
    const hit = input.groups
      .filter((group) => group.identityComplete && group.label === slice.runDirLabel)
      .some((group) => group.gameIdentities.some(
        (identity) => identity.seed === slice.rawSeed && identity.planSide === slice.planSide,
      ))
    if (!hit) {
      errors.push(
        `metric slice[${index}] (seed=${slice.rawSeed}, planSide=${slice.planSide}) 在组 `
          + `${slice.runDirLabel} 的已审核逐局身份里不存在（换座或外来切片）`,
      )
    }
  }

  return { ok: errors.length === 0, errors, notes }
}

/** 逐局身份四元组的稳定键（分隔符用 NUL，避免路径/数值里出现碰撞） */
function identityKeyOf(dir: string, seed: number, planSide: number, gameDir: string): string {
  return `${normalizeDirPath(dir)}\u0000${seed}\u0000${planSide}\u0000${gameDir}`
}

/** 目录路径归一：统一分隔符、去掉尾部分隔符（只做形状归一，不解析符号链接/相对路径） */
function normalizeDirPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}
