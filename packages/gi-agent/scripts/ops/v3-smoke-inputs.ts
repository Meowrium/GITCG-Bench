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
 * `v3-smoke-inputs` — V3 演化管线的**离线**限额 smoke 输入构造器（可复用模块 + 一次性 CLI）。
 *
 * 定位：本脚本只**造输入**，不跑对局、不调模型、不发任何网络请求。产出的目录可直接喂给
 * `plan:evolve-v3 --config <dir>/manifest.json --workspace-root <dir>`；真正执行留到 WP4
 * 的限额实战（那一步才花真钱）。
 *
 * ## 新全局目录、不覆盖
 *
 * 同一份对照必须能复现"当时到底喂了什么"，所以每个产物目录带 `runId`，叶子目录用
 * `mkdir`（**非递归**）创建：目录已存在即失败，绝不静默复用或覆盖上一次的冻结事实。
 * 要重跑就换一个 `runId`。
 *
 * ## 冻结了什么（= V3ConfigV1 的输入面）
 *
 * | 产物 | 冻结内容 |
 * |---|---|
 * | `manifest.json` | 单臂清单：rounds / 两套对手矩阵 / CRN 每对手局数 / caps / 模型 / 指标 id |
 * | `seed-pools.json` | `E0` / `V0` / `E1=V0` / `V1` / `H` + 轮换 r1（派生值现场用 `deriveGameSeeds` 重算） |
 * | `metric-set.json` | `createFixedR1MechanicMetricSet()`：5 个**合法** `PlanMetricV1` |
 * | `refs/*.r0.json` | 3 棵冻结对手树（1 训练 + 2 异构 public），`planId` 由 `computePlanId` 内容寻址算出 |
 * | `candidate/*` | r0 候选 portfolio（General + 按唯一对手牌组去重的 Singles） |
 * | `cost-policy.json` | **WP4 专用**：`maxCny: 10` + 模型白名单 + 端点白名单（**不含单价**，见下） |
 * | `receipt.json` | 本次构造的回执：逐文件 sha256、场数预估、精度标注、待补项 |
 *
 * ## 单价一律不猜
 *
 * `cost-policy.json` **刻意不写 `pricing`**：单价是要花真钱的授权参数，只能由人工核实官方
 * 价目后填入。缺 `pricing` 时 `v3-budget.ts` 的 `reserveCall` 会以 `pricing-missing` 在
 * **发请求前**拒绝——这是正确的 fail-closed，而不是让脚本编一个数字看起来能跑。回执里把
 * 这件事写成 `requiresHumanPricing: true`。
 *
 * ## 10 元 gate 与 loopback mock 互斥（离线不会误用这份策略）
 *
 * `parseBudgetEndpoint` 把 `http://` 与非默认端口判为 `secure:false`，而 `reserveCall` 在
 * `allowedEndpointHosts.length > 0 || maxCny !== null` 时**强制** secure（`endpoint-insecure`
 * 拒发）。所以配了 `maxCny: 10` 的这份策略在结构上不可能被本地 loopback http mock 使用：
 * 离线集成测试只能配 caps（games/calls/tokens），实战才配这份 cost-policy。
 *
 * ## 关键牌来自**真实 V2 树**的 `hand.hasCard.<defId>`
 *
 * 候选 General 里显式带一条 `hand.hasCard.<keyCard> == true` 的条件（`keyCard` 取自本副牌，
 * 由分享码解码结果确定）。下游 `loadV3EvolutionEvidence` 因此可以从真实树上派生出"己方关键牌"，
 * 不依赖伪造的 `card-def-id` 指标节点，也不需要额外 CLI 旗标。
 */

import { createHash, randomBytes } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { deriveGameSeeds, isLegalRandomSeed, RANDOM_SEED_MAX, RANDOM_SEED_MIN, VERSIONS } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  V3_CONFIG_SCHEMA,
  validateV3Config,
  v3GameCostBreakdownOf,
  type V3ConfigV1,
  type V3OpponentV1,
} from "../../src/runtime/plan-oneshot/evolution/v3-config.js"
import { createFixedR1MechanicMetricSet } from "../../src/runtime/plan-oneshot/metric-presets.js"
import { validatePlanMetricSet } from "../../src/runtime/plan-oneshot/metric-plan.js"
import { validateSeedPoolsV1, type SeedPoolV1, type SeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { computePlanId, validateGamePlan, type PlanIdInput } from "../../src/runtime/plan-oneshot/validate.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { GamePlanV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"

// ── 分享码（官方稳定数据离线可解码；已用 DEFAULT_ASSETS_MANAGER.decode 实测） ──────────

/**
 * 己方牌组：**官方 v4.0.0 牌表**里的「雷鹤」（重云 1104 / 雷电将军 1407 / 申鹤 1107）。
 *
 * 四个分享码一律取自仓库自带的官方稳定牌表
 * `packages/benchmark/tree-bench/summoners-decks/4.0.json`：只有该表覆盖的版本才能被
 * `RepositoryAuthorAssets`（作者 CLI 的**离线**数据面）完整描述，见下一条 `V3_SMOKE_GAME_VERSION`。
 */
export const V3_SMOKE_OUR_DECK = "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA"
/** 训练对手：官方「水债」（2201 / 1401 / 2301）——独立于两个公共参照 */
export const V3_SMOKE_TRAINING_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
/** 公共参照 A：官方「一斗」（1605 / 1201 / 1602） */
export const V3_SMOKE_PUBLIC_A_DECK = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
/** 公共参照 B：官方「火刻」（1303 / 1403 / 1306） */
export const V3_SMOKE_PUBLIC_B_DECK = "ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA"

/**
 * 默认游戏版本，**由离线数据面决定而不是取最新版**。
 *
 * `RepositoryAuthorAssets` 只接受 `v4.0.0`（`repository-author-assets.ts:42-43` 的硬判据：
 * "Only configurations exercised by the local author integration test are offered"）。作者 CLI
 * 在 `GI_TCG_AUTHOR_ASSETS=repository` 下走这条**零网络**的取数路径，`describeDeckDetail` 会为
 * 每张卡/每个角色向它要 CHS JSDoc；版本不匹配就直接抛。
 *
 * 这与"离线"是同一件事：不选 `v4.0.0` 就只能落到 `DEFAULT_ASSETS_MANAGER`，而后者会去
 * `${apiEndpoint}/data/<version>/<lang>/all` 拉 2.7MB 数据——离线测试不能走那条路。
 */
export const V3_SMOKE_GAME_VERSION = "v4.0.0"

/** 两个公共参照必须是**不同牌组**（`validateV3Config` 的异构判据） */
export const V3_SMOKE_PUBLIC_DECKS = [V3_SMOKE_PUBLIC_A_DECK, V3_SMOKE_PUBLIC_B_DECK] as const

/**
 * 己方关键牌（刘苏 `322012`）。
 *
 * 已核实在本副牌的 30 张卡里（分享码解码结果含两张 `322012`），因此 `hand.hasCard.322012`
 * 是**可读且可判**的字段，不是编出来的 id。候选 General 用它写一条分支条件，下游据此派生
 * "己方关键牌"。
 */
export const V3_SMOKE_KEY_CARD = 322012

/** 默认模型名（**不是**生产模型；离线 mock 用它，WP4 实战换 `deepseek-flash`） */
export const V3_SMOKE_DEFAULT_MODEL = "v3-smoke-offline-model"

/**
 * WP4 实战授权的精确模型名与可接受的单价上限。
 *
 * 来源：<https://api-docs.deepseek.com/zh-cn/quick_start/pricing>（由 WP2 委派方核对）；
 * 口径为**高峰、缓存未命中**：输入 2 元/百万 token、输出 8 元/百万 token。
 *
 * 两条纪律（写进 `cost-policy.flash.json` 的注释与回执）：
 * 1. **正式发送前必须重新复核**价目页——价格是会变的，写死在夹具里不等于仍然成立；
 * 2. 本文件只服务将来的 live 限额实战，**离线测试绝不加载它**（离线只配 caps）。
 */
export const V3_SMOKE_FLASH_MODEL = "deepseek-flash"
export const V3_SMOKE_FLASH_ENDPOINT_HOST = "api.deepseek.com"
export const V3_SMOKE_FLASH_PRICING = { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } as const
export const V3_SMOKE_PRICING_SOURCE = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing"
/** 指标集的指标 id（`createFixedR1MechanicMetricSet` 的固定产出） */
export const V3_SMOKE_METRIC_IDS = [
  "fixed_dealt_r1",
  "fixed_hurt_r1",
  "fixed_act_hp_end_r1",
  "fixed_dice_left_r1",
  "fixed_dice_usable_r1",
] as const

/**
 * `seed-pools.json` 的 `frozenAt` 缺省值。
 *
 * 它是**元数据**（池配置的冻结时点），不是种子熵——种子熵一律来自 `seedProvenanceOf`
 * （crypto 或显式复现入口），绝不取时钟。真实 run 会把它覆盖为 run 起始时间。
 */
export const SEED_POOLS_FROZEN_AT = "2026-12-05T00:00:00.000Z"

/** 预算默认值：30 场预估 ⇒ 32 场上限；24 次调用；token 上限取保守值（离线 mock 也会记账） */
export const V3_SMOKE_DEFAULT_CAPS = { games: 32, calls: 24, tokens: 4_000_000 } as const
/** WP4 人民币授权上限（元）。离线阶段**只写文件、不启用** */
export const V3_SMOKE_DEFAULT_CNY_CAP = 10 as const

// ── 选项与回执 ────────────────────────────────────────────────────────────────

export interface V3SmokeInputsOptions {
  /** 父目录（在其下创建 `<runId>` 叶子目录；缺省 `packages/gi-agent/output`） */
  readonly outRoot?: string
  /** 本次 run 的目录名（缺省 `v3-smoke-<UTC 时间戳>-<4 位随机>`） */
  readonly runId?: string
  /** 游戏版本（缺省 = `VERSIONS` 最后一个稳定版） */
  readonly gameVersion?: string
  /** 演化轮数（缺省 1 = 单轮 smoke） */
  readonly rounds?: number
  /** 每对手每轮实际局数（偶数 ≥2；缺省 2 ⇒ 每对手 1 个 raw seed 的两座） */
  readonly gamesPerOpponentPerRound?: number
  readonly caps?: { readonly games: number; readonly calls: number; readonly tokens: number }
  /** WP4 人民币上限（写进 cost-policy；离线不启用） */
  readonly cnyCap?: number
  /** 角色模型名（写进 manifest 与 cost-policy） */
  readonly model?: string
  /** 是否启用 population（只有 `v3-me-*` 才能开；缺省关） */
  readonly population?: V3ConfigV1["population"]
  /** 备注（写进 manifest.notes） */
  readonly notes?: string
  /**
   * **离线复现**入口：显式种子字符串（派生成熵）。
   *
   * 只允许离线模型使用——`live` 实战不接受 deterministic 参数（见 `buildV3SmokeInputs` 的
   * 校验）：实战要看的是"这套机制在新种子上还能不能work"，不是"能不能复现某个已知读数"。
   */
  readonly deterministicSeed?: string
  /** **离线复现**入口：直接重放某次回执里的 `seeds.entropyHex`（逐字节还原那次 fresh run） */
  readonly seedEntropyHex?: string
}

export interface V3SmokeRefFile {
  readonly refId: string
  readonly roster: "training" | "public-a" | "public-b"
  /** 相对 runDir 的路径（写进 manifest，跨平台一律 `/`） */
  readonly relPath: string
  readonly planId: string
  readonly deckCode: string
  readonly characters: readonly number[]
  readonly sha256: string
}

export interface V3SmokeInputsReceipt {
  readonly schema: "v3-smoke-inputs/1"
  readonly runId: string
  readonly dir: string
  readonly createdAt: string
  readonly gameVersion: string
  readonly rounds: number
  readonly gamesPerOpponentPerRound: number
  readonly keyCard: number
  readonly deckCodes: { readonly ours: string; readonly training: string; readonly publicA: string; readonly publicB: string }
  /** 场数预估（与预算门同源公式） */
  readonly estimated: {
    readonly precision: "exact" | "lower-bound"
    readonly gamesPerEvaluation: number
    readonly evaluations: number
    readonly total: number
    readonly capsGames: number
    readonly headroom: number
  }
  /**
   * 种子来源与可复现凭据（**新 run 全新种子**的机械证据）。
   *
   * `source: "fresh"` 的 `entropyHex` 是本次 run 的 crypto 熵——把它传给
   * `seedEntropyHex` 即可离线逐字节重放同一次 run；两次独立 run 的 `entropyHex` 必然不同。
   */
  readonly seeds: V3SmokeSeedProvenance & {
    /** 生成池时的重试次数（1 = 首次即成；>1 说明撞过派生碰撞） */
    readonly attempts: number
    /** 各池的 raw seed（对照用；与 `seed-pools.json` 同源） */
    readonly rawSeeds: Readonly<Record<string, readonly number[]>>
    /** 全部种子都避开历史夹具区（9.1M–9.5M） */
    readonly fixtureRegionAvoided: true
  }
  /** 逐文件摘要（冻结凭据：同一份输入重跑得到同一批 sha256） */
  readonly files: Readonly<Record<string, string>>
  readonly refs: readonly V3SmokeRefFile[]
  /** 授权面：哪些已经冻结、哪些必须人工补齐 */
  readonly authorization: {
    readonly caps: { readonly games: number; readonly calls: number; readonly tokens: number }
    readonly cnyCap: number
    /** 单价是否已由人工核实并填入（本脚本一律不填 ⇒ 恒 true） */
    readonly requiresHumanPricing: true
    /** 定价文件的填写位置与判据 */
    readonly pricingNote: string
    /** live 实战模型（仅 WP4） */
    readonly liveModel: string
    /** live 实战端点 host（仅 WP4） */
    readonly liveEndpointHost: string
    /** 单价来源（复核用） */
    readonly pricingSource: string
  }
  readonly warnings: readonly string[]
}

/** 构造结果（测试与 CLI 共用） */
export interface V3SmokeInputs extends V3SmokeInputsReceipt {
  readonly manifestPath: string
  readonly seedPoolsPath: string
  readonly metricSetPath: string
  readonly costPolicyPath: string
  /** WP4 live 用的 Flash policy（含已核实单价；离线不加载） */
  readonly costPolicyFlashPath: string
  readonly candidatePortfolioPath: string
  readonly config: V3ConfigV1
}

// ── 小工具 ────────────────────────────────────────────────────────────────────

const sha256 = (bytes: string): string => createHash("sha256").update(bytes, "utf8").digest("hex")

/** JSON 落盘形态（两空格缩进 + 末尾换行；与仓库其他产物一致，便于逐字节比较） */
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

/** 目录名用的 UTC 时间戳（Windows 非法字符一律不出现：只用数字与连字符） */
function timestampOf(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-")
}

/** 4 位随机后缀（调用方可覆盖 `runId` 以保证确定性） */
function randomSuffix(): string {
  return Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0")
}

interface DecodedDeck {
  readonly characters: number[]
  readonly cards: number[]
}

/** 分享码解码（角色 + 卡；解不出即 fail closed，不猜牌组） */
function decodeDeck(deckCode: string): DecodedDeck {
  let deck: { characters?: unknown; cards?: unknown } | null = null
  try {
    deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as { characters?: unknown; cards?: unknown } | null
  } catch {
    deck = null
  }
  const characters = Array.isArray(deck?.characters) ? (deck.characters as number[]) : null
  const cards = Array.isArray(deck?.cards) ? (deck.cards as number[]) : null
  if (characters === null || cards === null || characters.length !== 3) {
    throw new Error(`分享码无法解码或不是 3 角色：${deckCode}（必须是官方稳定数据里的合法牌组）`)
  }
  return { characters: [...characters], cards: [...cards] }
}

/**
 * 该模型是否属于 **live 实战**（⇒ 不接受 deterministic / seedEntropyHex）。
 *
 * 判定：只有离线 smoke 的 mock 模型（`V3_SMOKE_DEFAULT_MODEL`）允许复现入口；
 * 其余一律按 live 对待（含 `V3_SMOKE_FLASH_MODEL` 与任何自定义模型名）。
 * 这是**白名单**而不是黑名单：将来新增实战模型不需要回来改这里。
 */
export function isLiveSmokeModel(model: string): boolean {
  return model !== V3_SMOKE_DEFAULT_MODEL
}

// ── 冻结计划（对手树 + 候选层） ────────────────────────────────────────────────

interface FrozenPlanInput {
  readonly deck: DecodedDeck
  readonly deckCode: string
  readonly opponent: { readonly kind: "unknown_deck" } | { readonly kind: "known_deck"; readonly deckCode: string }
  readonly gameVersion: string
  readonly author: string
  /** 给了就作为该层的关键牌条件（候选 General 用；对手树不需要） */
  readonly keyCard?: number
}

/**
 * 一棵最小但**可执行**的 GamePlanV2：一次普攻 + 收尾 `declareEnd`，可选取一条关键牌条件。
 *
 * 为什么这么小：冻结对手树的职责是"给候选一个确定可复现的对手"，不是策略质量；规则越少越
 * 不容易在 `validateGamePlan` 上出现与本次验收无关的失败。`intents: []` 与 V1 语义等价
 * （`game-plan-v2.ts` 的契约），但 `version` 必须是 `GamePlanV2`——V3 只采纳 V2。
 *
 * `keyCard` 会写成 `{field: "hand.hasCard.<id>", op: "==", value: true}`：这是**真实 V2 树**
 * 的关键牌表达，下游据此派生"己方关键牌"，不依赖伪造的 `card-def-id` 指标节点。
 */
function frozenPlanOf(input: FrozenPlanInput): GamePlanV2 {
  const rules: GamePlanV1["rules"] = []
  if (input.keyCard !== undefined) {
    rules.push({
      priority: 10,
      when: [{ field: `hand.hasCard.${input.keyCard}`, op: "==", value: true }],
      then: { action_case: "useSkill", skill_type: "normal_attack" },
      reason: "手里有关键牌时先用普攻占住行动权（关键牌分支）",
    })
  }
  rules.push({ priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "收尾" })
  const body = {
    version: "GamePlanV2",
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: input.author,
    context: { deckCode: input.deckCode, opponent: input.opponent, gameVersion: input.gameVersion },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: {
      chooseActive: [{ characterDefId: input.deck.characters[0]!, reason: "默认首发：冻结树只求确定性" }],
      mulligan: [],
      reroll: [],
    },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
    intents: [],
  } as unknown as Omit<GamePlanV2, "planId">
  const withId = { ...body, planId: computePlanId(body as PlanIdInput) } as GamePlanV2
  return withId
}

/** 用**生产校验器**复核一棵树（离线：只给牌表，不给版本数据，因此不做版本存在性检查） */
function assertPlanValid(plan: GamePlanV2, ctx: { deck: DecodedDeck; opponentDeck?: DecodedDeck }, what: string): void {
  const result = validateGamePlan(plan, {
    deck: { characters: [...ctx.deck.characters], cards: [...ctx.deck.cards] },
    ...(ctx.opponentDeck !== undefined
      ? { opponentDeck: { characters: [...ctx.opponentDeck.characters], cards: [...ctx.opponentDeck.cards] } }
      : {}),
  })
  if (!result.ok) {
    // `PlanValidationIssue` 只有 path / message / repairable（没有 rule 字段）
    throw new Error(`${what} 未通过 validateGamePlan：${result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`)
  }
}

/** Reuse only a frozen opponent from this fixture; does not create pools or generate a candidate. */
export function smokeOpponentPlan(deckCode: string): GamePlanV2 {
  const deck = decodeDeck(deckCode)
  const plan = frozenPlanOf({ deck, deckCode, opponent: { kind: "unknown_deck" }, gameVersion: V3_SMOKE_GAME_VERSION, author: "v3-smoke-inputs" })
  assertPlanValid(plan, { deck }, "smoke opponent")
  return plan
}

// ── 种子池 ────────────────────────────────────────────────────────────────────

const derivationOf = (rawSeed: number) => deriveGameSeeds(rawSeed)

function poolOf(input: {
  readonly id: string
  readonly role: SeedPoolV1["role"]
  readonly round: number | null
  readonly rawSeeds: readonly number[]
  readonly visibleArtifacts?: readonly string[]
}): SeedPoolV1 {
  return {
    id: input.id,
    role: input.role,
    round: input.round,
    rawSeeds: [...input.rawSeeds],
    derivedSeeds: input.rawSeeds.map(derivationOf),
    visibleArtifacts: [...(input.visibleArtifacts ?? [])],
  }
}

/**
 * 旧夹具占用的种子区（9.1M–9.5M）。**新 run 一律避开**：那一段是历史 fixture，
 * 复用等于"每次 smoke 都跑同一批种子"，与"全新种子"的语义直接冲突。
 */
export const V3_SMOKE_FIXTURE_SEED_REGION = { min: 9_100_000, max: 9_499_999 } as const

/**
 * 池块的基址间距：四个池（`E0` / `V0=E1` / `V1` / `H`）的基址按 4096 对齐，
 * 使同一次 run 内四块**结构上不可能重叠**（最坏情况 seedsPerPool 远小于 4096）。
 */
const SEED_BLOCK_STRIDE = 4096
/** 单池最多需要多少个 raw seed（per ≤ 128 ⇒ ≤ 64；留一倍余量） */
const MAX_SEEDS_PER_POOL = 128
/** 生成失败（罕见：派生命中）时的重试上限；用尽即 fail closed，绝不退回复用旧种子 */
const MAX_SEED_ATTEMPTS = 64

/** 种子的来源与可复现凭据（写进回执，供离线复现） */
export interface V3SmokeSeedProvenance {
  /** `fresh` = 本次 run 的新熵；`deterministic` = 离线复现用的显式入口 */
  readonly source: "fresh" | "deterministic"
  /** 熵的十六进制：`fresh` 为 `crypto.randomBytes(32)`，`deterministic` 为其派生值 */
  readonly entropyHex: string
  /** 显式给定的复现入口（仅离线；live 模型不接受） */
  readonly deterministicSeed?: string
  /** 是否直接复用了回执里的 entropy（离线重放） */
  readonly replayedEntropy?: true
}

/** 确定性字节流（sha256 计数器）：同一 entropyHex ⇒ 同一串种子，与时钟/进程无关 */
function seedStreamOf(entropyHex: string): () => number {
  let counter = 0
  let buffer: number[] = []
  return (): number => {
    if (buffer.length === 0) {
      const digest = createHash("sha256").update(`${entropyHex}:${counter++}`, "utf8").digest()
      for (let i = 0; i + 4 <= digest.length; i += 4) buffer.push(digest.readUInt32BE(i))
    }
    return buffer.shift()!
  }
}

/**
 * 生成本次 run 的**全新种子池**（纯函数：同一 `entropyHex` ⇒ 逐字节相同的池）。
 *
 * 口径（由 `validateSeedPoolsV1` + `v3RoundScheduleOf` 判定，这里负责构造）：
 * 1. 四个池块按 `SEED_BLOCK_STRIDE` 对齐、两两不重叠 ⇒ 池间 raw seed 天然互斥；
 * 2. 全部种子落在 `[RANDOM_SEED_MIN, RANDOM_SEED_MAX]`、`isLegalRandomSeed`，且**避开**
 *    `V3_SMOKE_FIXTURE_SEED_REGION`（历史夹具区）；
 * 3. `E1` 与 `V0` 共用同一块（轮换对 = 碰撞判据的唯一例外，必须逐字节相同）；
 * 4. 每池 `seedsPerPool = ceil(per / 2)` 个（两座一对 ⇒ per/2 个配对）；
 * 5. 整份池配置必须通过 `validateSeedPoolsV1`（派生值现场用 `deriveGameSeeds` 重算，
 *    跨池派生碰撞也在此判）；失败就换下一批随机数重试，用尽即抛。
 *
 * 注意：这里**不读时钟**。fresh 模式的熵由调用方用 `crypto.randomBytes` 提供；时钟只用于
 * `runId`/`createdAt` 一类目录与回执元数据，绝不作为种子熵。
 */
export function freshSeedPoolsOf(input: {
  readonly entropyHex: string
  readonly gamesPerOpponentPerRound: number
  /** 演化轮数（缺省 1）。>1 时按轮生成 `E_1..E_rounds` / `V_0..V_rounds` 与逐代轮换 */
  readonly rounds?: number
}): {
  readonly pools: SeedPoolsV1
  readonly attempts: number
  readonly rawSeeds: Readonly<Record<string, readonly number[]>>
} {
  if (!/^[0-9a-f]{32,}$/.test(input.entropyHex)) {
    throw new Error(`entropyHex 必须是 ≥32 位十六进制（实为 ${JSON.stringify(input.entropyHex)}）`)
  }
  const per = input.gamesPerOpponentPerRound
  if (!Number.isSafeInteger(per) || per < 2 || per % 2 !== 0) {
    throw new Error(`gamesPerOpponentPerRound 必须是偶数且 ≥2（实为 ${JSON.stringify(per)}）`)
  }
  const rounds = input.rounds ?? 1
  if (!Number.isSafeInteger(rounds) || rounds < 1) {
    throw new Error(`rounds 必须是 ≥1 的整数（实为 ${JSON.stringify(input.rounds)}）`)
  }
  const seedsPerPool = Math.max(1, Math.ceil(per / 2))
  if (seedsPerPool > MAX_SEEDS_PER_POOL) {
    throw new Error(`单池需要 ${seedsPerPool} 个 raw seed，超过上限 ${MAX_SEEDS_PER_POOL}（per 过大）`)
  }
  const span = Math.floor((RANDOM_SEED_MAX - RANDOM_SEED_MIN + 1) / SEED_BLOCK_STRIDE)
  const inFixture = (seed: number): boolean =>
    seed >= V3_SMOKE_FIXTURE_SEED_REGION.min && seed <= V3_SMOKE_FIXTURE_SEED_REGION.max

  /**
   * 需要的块数（每块 = 一个池的 raw seed 块）：
   * - `E0` 一块；
   * - 轮换对 `E_r = V_{r-1}` 共 `rounds` 块（r=1..rounds，每对共用一块）；
   * - 末代评级池 `V_rounds` 一块；
   * - 封存池 `H` 一块。
   * ⇒ `rounds + 3`。注意 `V0..V_{rounds-1}` 都是轮换对的一半，不额外占块。
   */
  const blockCount = rounds + 3

  for (let attempt = 1; attempt <= MAX_SEED_ATTEMPTS; attempt++) {
    const next = seedStreamOf(`${input.entropyHex}:attempt${attempt}`)
    const bases: number[] = []
    const seenBases = new Set<number>()
    while (bases.length < blockCount) {
      const base = RANDOM_SEED_MIN + (next() % span) * SEED_BLOCK_STRIDE
      if (seenBases.has(base)) continue
      seenBases.add(base)
      bases.push(base)
    }
    const blocks = bases.map((base) => Array.from({ length: seedsPerPool }, (_, i) => base + i))
    const allSeeds = blocks.flat()
    if (
      allSeeds.some((seed) => seed > RANDOM_SEED_MAX
        || seed < RANDOM_SEED_MIN
        || !isLegalRandomSeed(seed)
        || inFixture(seed))
    ) {
      continue
    }
    const e0Seeds = blocks[0]!
    const rotationBlocks = blocks.slice(1, 1 + rounds)
    const finalRatingSeeds = blocks[1 + rounds]!
    const hSeeds = blocks[2 + rounds]!

    const pools: SeedPoolV1[] = [
      poolOf({ id: "E0", role: "evidence", round: 0, rawSeeds: e0Seeds, visibleArtifacts: ["evidence"] }),
    ]
    const rotation: { round: number; evidencePoolId: string; ratingPoolId: string }[] = []
    for (let r = 1; r <= rounds; r++) {
      const seeds = rotationBlocks[r - 1]!
      // 轮换对：V_{r-1} 与 E_r 必须逐字节相同
      pools.push(poolOf({ id: `V${r - 1}`, role: "rating", round: r - 1, rawSeeds: seeds }))
      pools.push(poolOf({ id: `E${r}`, role: "evidence", round: r, rawSeeds: seeds, visibleArtifacts: ["evidence"] }))
      rotation.push({ round: r, evidencePoolId: `E${r}`, ratingPoolId: `V${r - 1}` })
    }
    pools.push(poolOf({ id: `V${rounds}`, role: "rating", round: rounds, rawSeeds: finalRatingSeeds }))
    pools.push(poolOf({ id: "H", role: "heldout", round: null, rawSeeds: hSeeds }))

    const config: SeedPoolsV1 = {
      schema: "seed-pools/1",
      deriveVersion: derivationOf(e0Seeds[0]!).deriveVersion,
      // frozenAt 是**回执元数据**，不是熵；调用方会用真实 run 起始时间覆盖
      frozenAt: SEED_POOLS_FROZEN_AT,
      pools,
      rotation,
    }
    const check = validateSeedPoolsV1(config)
    if (!check.ok) continue // 派生碰撞等罕见情形：换一批重试
    const rawSeeds: Record<string, number[]> = { E0: [...e0Seeds], H: [...hSeeds], [`V${rounds}`]: [...finalRatingSeeds] }
    for (let r = 1; r <= rounds; r++) {
      const seeds = rotationBlocks[r - 1]!
      rawSeeds[`V${r - 1}`] = [...seeds]
      rawSeeds[`E${r}`] = [...seeds]
    }
    return { pools: config, attempts: attempt, rawSeeds }
  }
  throw new Error(
    `连续 ${MAX_SEED_ATTEMPTS} 次都没能生成合法池配置（种子撞上夹具区/派生碰撞）；`
      + "请换一次 run 熵重试——绝不退回复用历史 fixture 种子",
  )
}

/**
 * 决定本次 run 的熵来源。
 *
 * - 缺省（`fresh`）：`crypto.randomBytes(32)`——**新 run 新种子**，不取时钟做熵；
 * - `seedEntropyHex`：直接重放某次回执里的熵（离线复现 fresh run 用）；
 * - `deterministicSeed`：把显式字符串派生成熵（离线复现用的便捷入口）。
 *
 * 后两者都属"离线复现"，由调用方（`buildV3SmokeInputs`）统一拒绝给 live 模型使用。
 */
export function seedProvenanceOf(options: {
  readonly deterministicSeed?: string
  readonly seedEntropyHex?: string
}): V3SmokeSeedProvenance {
  if (options.deterministicSeed !== undefined && options.seedEntropyHex !== undefined) {
    throw new Error("deterministicSeed 与 seedEntropyHex 只能给一个（两者都是离线复现入口）")
  }
  if (options.seedEntropyHex !== undefined) {
    if (!/^[0-9a-f]{32,}$/.test(options.seedEntropyHex)) {
      throw new Error(`seedEntropyHex 必须是 ≥32 位小写十六进制（实为 ${JSON.stringify(options.seedEntropyHex)}）`)
    }
    return { source: "deterministic", entropyHex: options.seedEntropyHex, replayedEntropy: true }
  }
  if (options.deterministicSeed !== undefined) {
    if (options.deterministicSeed.trim() === "") throw new Error("deterministicSeed 不能为空字符串")
    // 域分隔前缀：避免同一字符串在别处派生出的字节与种子熵相撞
    const entropyHex = createHash("sha256").update(`v3-smoke-seed:v1:${options.deterministicSeed}`, "utf8").digest("hex")
    return { source: "deterministic", entropyHex, deterministicSeed: options.deterministicSeed }
  }
  return { source: "fresh", entropyHex: randomBytes(32).toString("hex") }
}

// ── 主体 ──────────────────────────────────────────────────────────────────────

/**
 * 构造一份离线 smoke 输入目录并返回回执。
 *
 * 顺序：先算好**全部**内容（纯计算，任何校验失败都在落盘前抛出），再一次性写盘；因此失败时
 * 最多留下一个空目录，不会留下"写了一半的冻结事实"。
 */
export async function buildV3SmokeInputs(options: V3SmokeInputsOptions = {}): Promise<V3SmokeInputs> {
  const now = new Date()
  /** 池配置的冻结时点（元数据；种子熵另有来源，见下方 ③） */
  const frozenAt = now.toISOString()
  const runId = options.runId ?? `v3-smoke-${timestampOf(now)}-${randomSuffix()}`
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(runId)) {
    throw new Error(`runId 非法：${JSON.stringify(runId)}（需匹配 /^[A-Za-z][A-Za-z0-9._-]{0,63}$/，进目录名与产物键）`)
  }
  const outRoot = resolve(options.outRoot ?? join(import.meta.dirname, "..", "..", "output"))
  const dir = join(outRoot, runId)
  const gameVersion = options.gameVersion ?? V3_SMOKE_GAME_VERSION
  if (!(VERSIONS as readonly string[]).includes(gameVersion)) {
    throw new Error(`gameVersion ${JSON.stringify(gameVersion)} 不在允许版本内（离线数据面固定 ${V3_SMOKE_GAME_VERSION}）`)
  }
  if (gameVersion !== V3_SMOKE_GAME_VERSION) {
    throw new Error(
      `gameVersion 必须是 ${V3_SMOKE_GAME_VERSION}：离线作者数据面 RepositoryAuthorAssets 只支持该版本，`
      + `换成别的版本会让 author CLI 回落到需要联网拉 /data 的 DEFAULT_ASSETS_MANAGER（离线测试不允许）`,
    )
  }
  const rounds = options.rounds ?? 1
  const perOpponent = options.gamesPerOpponentPerRound ?? 2
  const caps = options.caps ?? V3_SMOKE_DEFAULT_CAPS
  const model = options.model ?? V3_SMOKE_DEFAULT_MODEL
  const cnyCap = options.cnyCap ?? V3_SMOKE_DEFAULT_CNY_CAP

  // ① 分享码自检（异构、3 角色、关键牌真的在己方牌组里）
  const ourDeck = decodeDeck(V3_SMOKE_OUR_DECK)
  const trainingDeck = decodeDeck(V3_SMOKE_TRAINING_DECK)
  const publicDecks = V3_SMOKE_PUBLIC_DECKS.map((code) => decodeDeck(code))
  if (new Set(V3_SMOKE_PUBLIC_DECKS).size !== V3_SMOKE_PUBLIC_DECKS.length) {
    throw new Error("两个公共参照的 deckCode 相同：公共矩阵必须异构（至少 2 个不同牌组）")
  }
  if (!ourDeck.cards.includes(V3_SMOKE_KEY_CARD)) {
    throw new Error(`关键牌 ${V3_SMOKE_KEY_CARD} 不在己方牌组里（hand.hasCard 条件必须是本副牌能拿到的卡）`)
  }

  // ② 冻结指标集（合法；不含 card-def-id —— 关键牌改由真实树的 hand.hasCard 表达）
  const metricSet = createFixedR1MechanicMetricSet({ planVersion: "GamePlanV2", layer: "general" })
  const metricCheck = validatePlanMetricSet(metricSet)
  if (metricCheck.issues.length > 0) {
    throw new Error(`内置固定指标集不合法：${metricCheck.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`)
  }
  if (metricCheck.metricSet === undefined) throw new Error("内置固定指标集无法通过校验（metricSet 缺失）")

  // ③ 种子池：**新 run 新种子**
  //
  // 纪律（WP2 收口）：默认路径用 `crypto.randomBytes(32)` 作熵——不取时钟、不复用 9.1M–9.5M
  // 历史夹具区；显式 `deterministicSeed` / `seedEntropyHex` 只服务**离线复现**，因此
  // **live 模型一律拒绝**（实战要验证新种子上的机制，不是复现某个已知读数）。
  const liveModel = isLiveSmokeModel(model)
  if (liveModel && (options.deterministicSeed !== undefined || options.seedEntropyHex !== undefined)) {
    throw new Error(
      `live 模型 ${JSON.stringify(model)} 不接受 deterministic / seedEntropyHex 参数：`
        + "实战 run 必须用本次全新种子（离线复现请把模型换成 "
        + `${JSON.stringify(V3_SMOKE_DEFAULT_MODEL)}）`,
    )
  }
  const seedProvenance = seedProvenanceOf({
    ...(options.deterministicSeed !== undefined ? { deterministicSeed: options.deterministicSeed } : {}),
    ...(options.seedEntropyHex !== undefined ? { seedEntropyHex: options.seedEntropyHex } : {}),
  })
  const generated = freshSeedPoolsOf({
    entropyHex: seedProvenance.entropyHex,
    gamesPerOpponentPerRound: perOpponent,
    rounds,
  })
  // `frozenAt` 是回执元数据：用本次 run 的起始时间覆盖生成器里的占位值（不参与熵）
  const seedPools: SeedPoolsV1 = { ...generated.pools, frozenAt }
  const poolCheck = validateSeedPoolsV1(seedPools)
  if (!poolCheck.ok) throw new Error(`种子池配置不合法：${poolCheck.errors.join("; ")}`)
  // 机械自查：绝不允许落到历史夹具区（防止将来有人把区段常量改坏）
  const fixtureSeeds = Object.values(generated.rawSeeds).flat().filter(
    (seed) => seed >= V3_SMOKE_FIXTURE_SEED_REGION.min && seed <= V3_SMOKE_FIXTURE_SEED_REGION.max,
  )
  if (fixtureSeeds.length > 0) {
    throw new Error(`种子落进历史夹具区 ${JSON.stringify(V3_SMOKE_FIXTURE_SEED_REGION)}：${fixtureSeeds.join(", ")}`)
  }

  // ④ 三棵冻结对手树（1 训练 + 2 异构 public）
  const trainingPlan = frozenPlanOf({
    deck: trainingDeck,
    deckCode: V3_SMOKE_TRAINING_DECK,
    opponent: { kind: "unknown_deck" },
    gameVersion,
    author: "v3-smoke-inputs",
  })
  const publicAPlan = frozenPlanOf({
    deck: publicDecks[0]!,
    deckCode: V3_SMOKE_PUBLIC_A_DECK,
    opponent: { kind: "unknown_deck" },
    gameVersion,
    author: "v3-smoke-inputs",
  })
  const publicBPlan = frozenPlanOf({
    deck: publicDecks[1]!,
    deckCode: V3_SMOKE_PUBLIC_B_DECK,
    opponent: { kind: "unknown_deck" },
    gameVersion,
    author: "v3-smoke-inputs",
  })
  assertPlanValid(trainingPlan, { deck: trainingDeck }, "训练对手树")
  assertPlanValid(publicAPlan, { deck: publicDecks[0]! }, "公共参照 A 树")
  assertPlanValid(publicBPlan, { deck: publicDecks[1]! }, "公共参照 B 树")

  // ⑤ manifest（V3ConfigV1）
  const evolutionOpponent: V3OpponentV1 = {
    id: "train",
    deckCode: V3_SMOKE_TRAINING_DECK,
    planPath: "refs/train.r0.json",
    planId: trainingPlan.planId,
  }
  const publicOpponents: V3OpponentV1[] = [
    { id: "pub-a", deckCode: V3_SMOKE_PUBLIC_A_DECK, planPath: "refs/pub-a.r0.json", planId: publicAPlan.planId },
    { id: "pub-b", deckCode: V3_SMOKE_PUBLIC_B_DECK, planPath: "refs/pub-b.r0.json", planId: publicBPlan.planId },
  ]
  const config: V3ConfigV1 = {
    schema: V3_CONFIG_SCHEMA,
    runId,
    arm: "v3-mental",
    gameVersion,
    rounds,
    deckCode: V3_SMOKE_OUR_DECK,
    outDir: "out",
    seedPoolsPath: "seed-pools.json",
    publicOpponents,
    evolutionOpponents: [{ id: "train-group", opponents: [evolutionOpponent] }],
    crn: { gamesPerOpponentPerRound: perOpponent, seedsFromEvidencePool: true },
    caps: { games: caps.games, calls: caps.calls, tokens: caps.tokens },
    models: { author: { model } },
    metrics: { setPath: "metric-set.json", metricIds: [...V3_SMOKE_METRIC_IDS] },
    ...(options.population !== undefined ? { population: options.population } : {}),
    notes: options.notes ?? "离线 smoke 输入（scripts/ops/v3-smoke-inputs.ts 生成；不含任何真实凭据）",
  }

  // ⑥ 候选 portfolio（General 带真实 hand.hasCard 关键牌条件；Single 绑定训练对手牌组）
  const generalPlan = frozenPlanOf({
    deck: ourDeck,
    deckCode: V3_SMOKE_OUR_DECK,
    opponent: { kind: "unknown_deck" },
    gameVersion,
    author: "v3-smoke-inputs",
    keyCard: V3_SMOKE_KEY_CARD,
  })
  const singlePlan = frozenPlanOf({
    deck: ourDeck,
    deckCode: V3_SMOKE_OUR_DECK,
    opponent: { kind: "known_deck", deckCode: V3_SMOKE_TRAINING_DECK },
    gameVersion,
    author: "v3-smoke-inputs",
    keyCard: V3_SMOKE_KEY_CARD,
  })
  assertPlanValid(generalPlan, { deck: ourDeck }, "候选 General")
  assertPlanValid(singlePlan, { deck: ourDeck, opponentDeck: trainingDeck }, "候选 Single(train)")
  const candidatePortfolio = {
    version: "PlanPortfolioV1",
    generalPlan: "general.r0.json",
    singles: [{ opponentDeckCode: V3_SMOKE_TRAINING_DECK, label: "train", planRef: "single.train.r0.json" }],
    lineage: { generalId: generalPlan.planId, singles: { train: singlePlan.planId } },
  }

  // ⑦ 两条授权面，**分开写、绝不混用**：
  //    - `cost-policy.json`：模板，故意不含 pricing（离线/未来模型通用）；
  //    - `cost-policy.flash.json`：WP4 实战用，带**已核实**单价（仅限将来 live，不执行）。
  //    端点白名单是 https（`parseBudgetEndpoint` 在配了 maxCny 时强制 secure），所以这两份都
  //    在结构上不可能被本地 loopback http mock 使用 —— "离线与实战隔离"是机械保证而非口头约定。
  const costPolicyTemplate = {
    allowedModels: [model],
    allowedEndpointHosts: ["api.example.invalid"],
    maxCny: cnyCap,
  }
  const costPolicyFlash = {
    allowedModels: [V3_SMOKE_FLASH_MODEL],
    allowedEndpointHosts: [V3_SMOKE_FLASH_ENDPOINT_HOST],
    maxCny: cnyCap,
    pricing: { [V3_SMOKE_FLASH_MODEL]: { ...V3_SMOKE_FLASH_PRICING } },
  }

  // ⑧ 场数预估（复用预算门公式，不另写一份）
  const breakdown = v3GameCostBreakdownOf(config)
  const warnings = [
    ...(rounds === 1 ? ["rounds=1 是小额 smoke：只有 r0 起草 + r1 一轮，没有 r2 及以后的证据回灌，不能作为训练矩阵读数"] : []),
    ...(breakdown.total > caps.games ? [`预估 ${breakdown.total} 场已超过 caps.games=${caps.games}`] : []),
    ...(cnyCap !== V3_SMOKE_DEFAULT_CNY_CAP ? [`cnyCap=${cnyCap} 与 WP4 约定的 10 元不同（离线不用它执行，仅作记录）`] : []),
  ]

  // ⑨ 全部内容先算好，再一次性落盘（叶子目录非递归创建 ⇒ 已存在即失败，绝不覆盖）
  await mkdir(outRoot, { recursive: true })
  await mkdir(dir)
  const files: Record<string, string> = {}
  const write = async (relPath: string, body: string): Promise<void> => {
    const abs = join(dir, relPath)
    await mkdir(join(abs, ".."), { recursive: true })
    await writeFile(abs, body, { encoding: "utf-8", flag: "wx" })
    files[relPath] = sha256(body)
  }
  await write("manifest.json", json(config))
  await write("seed-pools.json", json(seedPools))
  await write("metric-set.json", json(metricSet))
  await write("refs/train.r0.json", json(trainingPlan))
  await write("refs/pub-a.r0.json", json(publicAPlan))
  await write("refs/pub-b.r0.json", json(publicBPlan))
  await write("candidate/general.r0.json", json(generalPlan))
  await write("candidate/single.train.r0.json", json(singlePlan))
  await write("candidate/portfolio.json", json(candidatePortfolio))
  await write("cost-policy.json", json(costPolicyTemplate))
  await write("cost-policy.flash.json", json(costPolicyFlash))

  const refs: V3SmokeRefFile[] = [
    { refId: "train", roster: "training", relPath: "refs/train.r0.json", planId: trainingPlan.planId, deckCode: V3_SMOKE_TRAINING_DECK, characters: trainingDeck.characters, sha256: files["refs/train.r0.json"]! },
    { refId: "pub-a", roster: "public-a", relPath: "refs/pub-a.r0.json", planId: publicAPlan.planId, deckCode: V3_SMOKE_PUBLIC_A_DECK, characters: publicDecks[0]!.characters, sha256: files["refs/pub-a.r0.json"]! },
    { refId: "pub-b", roster: "public-b", relPath: "refs/pub-b.r0.json", planId: publicBPlan.planId, deckCode: V3_SMOKE_PUBLIC_B_DECK, characters: publicDecks[1]!.characters, sha256: files["refs/pub-b.r0.json"]! },
  ]

  const receipt: V3SmokeInputsReceipt = {
    schema: "v3-smoke-inputs/1",
    runId,
    dir,
    createdAt: now.toISOString(),
    gameVersion,
    rounds,
    gamesPerOpponentPerRound: perOpponent,
    keyCard: V3_SMOKE_KEY_CARD,
    deckCodes: {
      ours: V3_SMOKE_OUR_DECK,
      training: V3_SMOKE_TRAINING_DECK,
      publicA: V3_SMOKE_PUBLIC_A_DECK,
      publicB: V3_SMOKE_PUBLIC_B_DECK,
    },
    estimated: {
      precision: breakdown.precision,
      gamesPerEvaluation: breakdown.gamesPerEvaluation,
      evaluations: breakdown.evaluations,
      total: breakdown.total,
      capsGames: caps.games,
      headroom: caps.games - breakdown.total,
    },
    seeds: {
      ...seedProvenance,
      attempts: generated.attempts,
      rawSeeds: generated.rawSeeds,
      fixtureRegionAvoided: true,
    },
    files,
    refs,
    authorization: {
      caps: { games: caps.games, calls: caps.calls, tokens: caps.tokens },
      cnyCap,
      requiresHumanPricing: true,
      pricingNote:
        "cost-policy.json 是有意不含 pricing 的模板（缺 pricing 时 reserveCall 以 pricing-missing 在发请求前拒绝）；"
        + `cost-policy.flash.json 带 ${V3_SMOKE_FLASH_MODEL} 的授权单价上限，执行前核实精确型号与最新价格（来源 ${V3_SMOKE_PRICING_SOURCE}，`
        + "口径=高峰、缓存未命中：输入 2 元/百万 token、输出 8 元/百万 token）。"
        + "该单价的用途仅限将来的 live 限额实战，**正式发送前必须按同一页面重新复核**；"
        + "离线集成测试绝不加载这两份 policy（离线只配 caps，且 http:// loopback 在配了 maxCny 时必被 endpoint-insecure 拒绝）。",
      liveModel: V3_SMOKE_FLASH_MODEL,
      liveEndpointHost: V3_SMOKE_FLASH_ENDPOINT_HOST,
      pricingSource: V3_SMOKE_PRICING_SOURCE,
    },
    warnings,
  }
  await write("receipt.json", json(receipt))

  // ⑩ 用**生产校验器**复核这份配置（与 `evolveV3` 的 preflight 同一判据）
  const validation = validateV3Config(config, { seedPools, workspaceRoot: dir })
  if (!validation.ok) {
    throw new Error(`构造出的配置未通过 validateV3Config（夹具与校验器脱节）：\n${validation.errors.join("\n")}`)
  }
  if (validation.gameCost === null || validation.gameCost.total !== breakdown.total) {
    throw new Error("场数预估与 validateV3Config 的读数不一致（预算门公式漂移）")
  }

  return {
    ...receipt,
    // 去重：`validateV3Config` 的 rounds=1 提示与本脚本自带的提示是同一句话（口径同源），只保留一条
    warnings: [...new Set([...warnings, ...validation.warnings])],
    manifestPath: join(dir, "manifest.json"),
    seedPoolsPath: join(dir, "seed-pools.json"),
    metricSetPath: join(dir, "metric-set.json"),
    costPolicyPath: join(dir, "cost-policy.json"),
    costPolicyFlashPath: join(dir, "cost-policy.flash.json"),
    candidatePortfolioPath: join(dir, "candidate", "portfolio.json"),
    config,
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────────

export interface V3SmokeInputsCliOptions extends V3SmokeInputsOptions {
  readonly dryRun: boolean
}

const VALUE_FLAGS = [
  "--out-root", "--run-id", "--game-version", "--rounds", "--games-per-opponent",
  "--caps-games", "--caps-calls", "--caps-tokens", "--cny-cap", "--model", "--notes",
  "--deterministic-seed", "--seed-entropy",
] as const

export function parseV3SmokeInputsArgs(args: readonly string[]): V3SmokeInputsCliOptions {
  const usage =
    "usage: v3-smoke-inputs [--out-root <dir>] [--run-id <id>] [--game-version <v>] [--rounds <n>] "
    + "[--games-per-opponent <n>] [--caps-games <n>] [--caps-calls <n>] [--caps-tokens <n>] "
    + "[--cny-cap <n>] [--model <name>] [--notes <text>] "
    + "[--deterministic-seed <text> | --seed-entropy <hex>] [--dry-run]\n"
    + "（--deterministic-seed / --seed-entropy 是**离线复现**入口，live 模型不接受）"
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!
    if (key === "--") continue
    if (key === "--dry-run") {
      if (flags.has(key)) throw new Error(usage)
      flags.add(key)
      continue
    }
    if (!(VALUE_FLAGS as readonly string[]).includes(key) || values.has(key)) throw new Error(usage)
    const value = args[++i]
    if (value === undefined || value.startsWith("--")) throw new Error(usage)
    values.set(key, value)
  }
  const intFlag = (name: string): number | undefined => {
    const raw = values.get(name)
    if (raw === undefined) return undefined
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(`${name} 必须是 ≥1 的整数（实为 ${JSON.stringify(raw)}）`)
    }
    return parsed
  }
  const caps = ["--caps-games", "--caps-calls", "--caps-tokens"].some((name) => values.has(name))
    ? {
        games: intFlag("--caps-games") ?? V3_SMOKE_DEFAULT_CAPS.games,
        calls: intFlag("--caps-calls") ?? V3_SMOKE_DEFAULT_CAPS.calls,
        tokens: intFlag("--caps-tokens") ?? V3_SMOKE_DEFAULT_CAPS.tokens,
      }
    : undefined
  const cnyRaw = values.get("--cny-cap")
  const cnyCap = cnyRaw === undefined ? undefined : Number(cnyRaw)
  if (cnyCap !== undefined && (!Number.isFinite(cnyCap) || cnyCap <= 0)) {
    throw new Error(`--cny-cap 必须是正实数（实为 ${JSON.stringify(cnyRaw)}）`)
  }
  const rounds = intFlag("--rounds")
  const perOpponent = intFlag("--games-per-opponent")
  return {
    dryRun: flags.has("--dry-run"),
    ...(values.get("--out-root") !== undefined ? { outRoot: values.get("--out-root")! } : {}),
    ...(values.get("--run-id") !== undefined ? { runId: values.get("--run-id")! } : {}),
    ...(values.get("--game-version") !== undefined ? { gameVersion: values.get("--game-version")! } : {}),
    ...(rounds !== undefined ? { rounds } : {}),
    ...(perOpponent !== undefined ? { gamesPerOpponentPerRound: perOpponent } : {}),
    ...(caps !== undefined ? { caps } : {}),
    ...(cnyCap !== undefined ? { cnyCap } : {}),
    ...(values.get("--model") !== undefined ? { model: values.get("--model")! } : {}),
    ...(values.get("--notes") !== undefined ? { notes: values.get("--notes")! } : {}),
    ...(values.get("--deterministic-seed") !== undefined ? { deterministicSeed: values.get("--deterministic-seed")! } : {}),
    ...(values.get("--seed-entropy") !== undefined ? { seedEntropyHex: values.get("--seed-entropy")! } : {}),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseV3SmokeInputsArgs(process.argv.slice(2))
    if (options.dryRun) {
      // dry-run：只算预估、不落任何文件（CI 里验证夹具契约仍然成立）
      const rounds = options.rounds ?? 1
      const perOpponent = options.gamesPerOpponentPerRound ?? 2
      const roster = 3
      const evaluations = 2 + 3 * rounds
      const total = evaluations * perOpponent * roster
      // 给了离线复现入口时，dry-run 也把**种子指纹**打出来（不落盘）：可据此核对
      // "同 deterministicSeed ⇒ 同池" 而不必建目录
      const reproducibility = options.deterministicSeed !== undefined || options.seedEntropyHex !== undefined
        ? (() => {
          const provenance = seedProvenanceOf({
            ...(options.deterministicSeed !== undefined ? { deterministicSeed: options.deterministicSeed } : {}),
            ...(options.seedEntropyHex !== undefined ? { seedEntropyHex: options.seedEntropyHex } : {}),
          })
          const generated = freshSeedPoolsOf({ entropyHex: provenance.entropyHex, gamesPerOpponentPerRound: perOpponent })
          return {
            source: provenance.source,
            entropyHex: provenance.entropyHex,
            attempts: generated.attempts,
            rawSeeds: generated.rawSeeds,
            seedPoolsSha256: createHash("sha256").update(JSON.stringify(generated.pools), "utf8").digest("hex"),
          }
        })()
        : null
      console.log(JSON.stringify({
        dryRun: true,
        rounds,
        perOpponent,
        roster,
        evaluations,
        total,
        caps: options.caps ?? V3_SMOKE_DEFAULT_CAPS,
        ...(reproducibility !== null ? { reproducibility } : {}),
      }, null, 2))
    } else {
      const result = await buildV3SmokeInputs(options)
      console.log(JSON.stringify({
        dir: result.dir,
        manifestPath: result.manifestPath,
        seedPoolsPath: result.seedPoolsPath,
        metricSetPath: result.metricSetPath,
        costPolicyPath: result.costPolicyPath,
        estimated: result.estimated,
        seeds: {
          source: result.seeds.source,
          entropyHex: result.seeds.entropyHex,
          attempts: result.seeds.attempts,
          rawSeeds: result.seeds.rawSeeds,
        },
        warnings: result.warnings,
      }, null, 2))
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
