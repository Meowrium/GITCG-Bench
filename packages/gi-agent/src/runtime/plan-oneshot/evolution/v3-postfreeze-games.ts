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
 * evolution/v3-postfreeze-games —— **post-freeze 一次性 H 的真实对局端口**。
 *
 * 本模块是 `v3-postfreeze.ts` 的 `V3PostfreezePorts` 在生产侧的**唯一实现**：它把
 * 「在当前封存池 H 上给一个行为打分」翻译成 `runV3Games` 的显式赛程，逐行为跑真实引擎
 * 对局。`v3-postfreeze.ts` 只声明端口契约，本模块负责执行（那份文件里的判据/哈希/记录
 * 归另一个人维护，这里**不改**它的口径）。
 *
 * ## 五条硬约束（都写进代码，不只写进注释）
 *
 * 1. **独立赛程、不接训练端口**：赛程由本模块显式构造（行为 × 冻结对手 × H 种子 ×
 *    两座），不复用 `v3-games-ports.ts` 的 evidence/rate 通道，也**不**给 H 加端口——
 *    训练路径结构上仍然读不到 H（`createV3GamePorts` 里"H 池没有端口"的判据保持有效）。
 * 2. **冻结名册**：对手来自四臂共享口径里的 `publicOpponents` / `evolutionOpponents`
 *    （同一组比较里这些字段必须逐字节相同，见 `v3-postfreeze.ts` 的共享投影），每棵参照
 *    树的 `planId` / `deckCode`（以及可选的 `planSha256`）在装载时逐项核对——参照漂移
 *    会直接失败，而不是悄悄换个对手。
 * 3. **两座**：`runV3Games` 恒 `seatPairs: true` + `alternateFirstPlayer: true`，一个
 *    raw seed 跑两场（planSide 0 / 1）。本模块按 `2 × |seeds|` 计场，预留不足即拒。
 * 4. **独立 BudgetLedger + `--max-games` 预检**：台账目录与训练臂的 `budget/` 完全分离
 *    （缺省 `<heldoutRoot>/budget`）；`planV3HeldoutGames` 在**任何 H 读取之前**算出总场数
 *    并与 `maxGames` 比对，超限即拒（不允许"先跑再补账"）。端口只消耗 games，`calls` /
 *    `tokens` 恒 0（本路径**没有 LLM**）。
 * 5. **真实工作区内的 H 认领**：认领文件落在 `<realWorkspaceRoot>/.gi-agent/heldout-claims/`，
 *    而那个根**由已核实的 run 目录反推**（`runDir` 以 `manifest.outDir` 结尾 ⇒ 前缀即根）
 *    并与 `--workspace-root` 的 realpath 比对，冒充直接拒（`deriveHeldoutWorkspaceRoot`）。
 *    指纹**只**由「这批 H 种子 + 派生版本」决定：换 `--workspace-root`、`--analysis-dir`、
 *    `--analysis-id`、预注册，或给池改名、改 `frozenAt`，都得不到新指纹 ⇒ 同一批种子只能
 *    被读取一次（`wx` 独占创建，并发也只有一个赢家）。
 *
 * ## 一次 H 读取的时机
 *
 * 认领与台账都在**第一个行为真正开跑时**才落地（懒初始化）：`--execute` 在认领之前
 * 还会做目录独立性/独占预留等检查，任何在"还没读 H"阶段的失败都不该烧掉 H 的一次性
 * 配额。反过来，第一个行为一旦开跑，H 就已经被读过 ⇒ 认领文件保留（失败也不重来）。
 *
 * ## 边界
 *
 * 本模块不读 `final-analysis` 记录（那是 `executeV3Postfreeze` 的唯一入口），不写任何
 * 训练产物，不调模型服务，不把 H 读数回灌给选树/改计划。测试用合成计划与临时目录跑
 * **真实引擎对局**，不触正式 H、外网或模型服务。
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { Version } from "@gi-tcg/core"
import type { SeedPoolsV1 } from "../seed-pools.js"
import { stableStringify } from "../validate.js"
import { BudgetLedger } from "./v3-budget.js"
import { V3_SEATS_PER_SEED, type V3ConfigV1, type V3OpponentV1 } from "./v3-config.js"
import type { V3HeldoutScore, V3PostfreezePorts } from "./v3-postfreeze.js"
import {
  planV3Games,
  runV3Games,
  type V3GamesRequest,
  type V3GamesResult,
  type V3OpponentSpec,
  type V3ScheduleEntry,
} from "./v3-games.js"

export const V3_HELDOUT_GAMES_SCHEMA = "v3-postfreeze-games/1" as const
/** H 认领文件 schema（与 `v3-postfreeze.ts` 的 `<key>.json` 认领分开：本文件的键是池身份） */
export const V3_HELDOUT_POOL_CLAIM_SCHEMA = "v3-heldout-pool-claim/1" as const

/** 行为 id 与训练侧 `v3BehaviorId` 同形（内容哈希）；用它当目录名/候选 id */
const BEHAVIOR_ID_RE = /^[0-9a-f]{8,}$/i
/** 目录名用的 id（与 `v3-games.ts` 的 `isSafeDirId` 同一字符集判据） */
const SAFE_DIR_ID_RE = /^[A-Za-z0-9._-]+$/

// ── ① 工作区内的 H 认领（位置由**已核实的真实工作区根**决定）─────────────────

/**
 * 认领目录相对工作区的位置（`<realWorkspaceRoot>/.gi-agent/heldout-claims`）。
 *
 * 认领必须在**真实工作区**里（不跨工作区写、不写用户主目录），同时位置又不能由
 * `--workspace-root` 随手决定——否则换一个旗标值就是一把新锁。两条要求靠
 * `deriveHeldoutWorkspaceRoot` 同时满足：真实工作区根**由已核实的 run 目录反推**
 * （`runDir` 以 `manifest.outDir` 结尾 ⇒ 前缀就是根），再与 `--workspace-root`
 * 的 realpath 逐字比对，冒名直接拒。
 */
export const V3_HELDOUT_CLAIMS_PATH = [".gi-agent", "heldout-claims"] as const

/** 认领目录的绝对路径（`workspaceRoot` 必须是**已核实**的真实工作区根） */
export function heldoutClaimsRootOf(workspaceRoot: string): string {
  return join(resolve(workspaceRoot), ...V3_HELDOUT_CLAIMS_PATH)
}

/** 一臂的「run 目录 + 配置里声明的 outDir」——反推真实工作区根的全部输入 */
export interface V3ArmRunLocation {
  readonly arm: string
  /** 该臂演化 run 目录（绝对路径） */
  readonly runDir: string
  /** `inputs/manifest.json` 里声明的 `outDir`（workspace root 相对、POSIX 分隔） */
  readonly outDir: string
}

export interface V3HeldoutWorkspaceRootCheck {
  readonly ok: boolean
  readonly errors: readonly string[]
  /** 反推并 realpath 过的真实工作区根；不 ok ⇒ null */
  readonly workspaceRoot: string | null
  /** 认领目录（`<workspaceRoot>/.gi-agent/heldout-claims`）；不 ok ⇒ null */
  readonly claimsRoot: string | null
  /** 逐臂反推的根（诊断） */
  readonly perArm: Readonly<Record<string, string | null>>
}

/**
 * 从**已核实**的 run 目录反推真实工作区根，并与调用方声明的根对账（纯计算 + realpath）。
 *
 * 判据（任一不过即 fail closed）：
 * 1. 每臂 `runDir` 必须**以** `manifest.outDir` 结尾（段级比较，跨平台统一 `/`）——
 *    这条同时说明"这个 run 目录确实就是该 manifest 的 outDir"；
 * 2. 四臂反推出的根必须**是同一个**（同一组比较的四个臂共用一个 workspace root）；
 * 3. realpath 之后必须等于调用方 `--workspace-root` 的 realpath——**不接受冒充**：
 *    换个 `--workspace-root` 指向别处（或指向 run 目录副本所在的别的工作区）会被拒，
 *    而不是得到一把新锁；
 * 4. 认领目录落在真实工作区内（不跨工作区写、不写用户主目录）。
 *
 * 真实工作区根一旦确定，认领位置就唯一：`<root>/.gi-agent/heldout-claims`。
 */
export async function deriveHeldoutWorkspaceRoot(input: {
  readonly runs: readonly V3ArmRunLocation[]
  /** 调用方声明的 `--workspace-root` */
  readonly claimedWorkspaceRoot: string
  /** 测试注入（缺省 `fs.realpath`；不存在时回落为自身） */
  readonly realpath?: (path: string) => Promise<string>
}): Promise<V3HeldoutWorkspaceRootCheck> {
  const errors: string[] = []
  const realpath = input.realpath ?? realpathOrSelf
  const perArm: Record<string, string | null> = {}
  /** 归一形态 → 平台原生路径（比较用归一、返回值用原生，避免 `C:/x` 与 `C:\\x` 混用） */
  const roots = new Map<string, string>()
  if (input.runs.length === 0) errors.push("没有可用的 run 目录：无法反推真实工作区根")

  for (const run of input.runs) {
    const derived = workspaceRootOf(run.runDir, run.outDir)
    if (derived === null) {
      perArm[run.arm] = null
      errors.push(
        `${run.arm}: run 目录 ${run.runDir} 不以 manifest.outDir（${run.outDir}）结尾`
          + "——该目录不是这份 manifest 的产物位置，不能拿它反推工作区根",
      )
      continue
    }
    const real = await realpath(derived)
    perArm[run.arm] = real
    if (!roots.has(normalizeForCompare(real))) roots.set(normalizeForCompare(real), real)
  }

  if (roots.size > 1) {
    errors.push(`四臂反推出的工作区根不一致（${[...roots.values()].join(" / ")}）：它们必须属同一组比较`)
  }
  const derivedRoot = roots.size === 1 ? [...roots.values()][0]! : null
  const claimedReal = await realpath(resolve(input.claimedWorkspaceRoot))
  if (derivedRoot !== null && normalizeForCompare(derivedRoot) !== normalizeForCompare(claimedReal)) {
    errors.push(
      `--workspace-root（${claimedReal}）与 run 目录反推出的真实工作区根（${derivedRoot}）不一致：`
        + "认领位置固定在真实工作区内，换一个 --workspace-root 不是新的 H（也不允许跨工作区写）",
    )
  }
  const ok = errors.length === 0 && derivedRoot !== null
  return {
    ok,
    errors,
    workspaceRoot: ok ? derivedRoot : null,
    claimsRoot: ok ? heldoutClaimsRootOf(derivedRoot!) : null,
    perArm,
  }
}

/** 比较用的路径归一（大小写不敏感平台另由 realpath 兜住；这里只统一分隔符与尾斜杠） */
function normalizeForCompare(path: string): string {
  return normalizeSlashes(path)
}

/**
 * `runDir` 去掉结尾的 `outDir` 段后剩下的前缀（段级比较；不是后缀关系 ⇒ null）。
 *
 * 用**字符串后缀剥离**而不是「分段再拼回」：Windows 盘符路径（`C:/…`）的分段会把 `C:`
 * 变成普通段，拼回去再 `resolve` 就会被当成相对路径解析到当前盘，得到 `D:/C:/…` 这种假根。
 * 这里保持原样前缀（已归一成正斜杠），不做二次 resolve。
 */
function workspaceRootOf(runDir: string, outDir: string): string | null {
  const run = normalizeSlashes(resolve(runDir))
  const outSegments = outDir
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0 && segment !== ".")
  if (outSegments.length === 0) return null
  if (outSegments.some((segment) => segment === "..")) return null
  const tail = `/${outSegments.join("/")}`
  if (!run.endsWith(tail)) return null
  const prefix = run.slice(0, run.length - tail.length).replace(/\/+$/, "")
  // 只剩根（`/x` 被剥成空串）⇒ 根就是 `/`；盘符根（`C:`）保留成 `C:/`
  if (prefix.length === 0) return "/"
  return /^[A-Za-z]:$/.test(prefix) ? `${prefix}/` : prefix
}

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}

/** realpath（保留平台原生分隔符）；路径不存在时回落为自身 */
async function realpathOrSelf(path: string): Promise<string> {
  try {
    const { realpath } = await import("node:fs/promises")
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

/**
 * H 池的不可变身份（认领指纹的**全部**输入）。
 *
 * 只取「哪一批种子 + 派生算法」：
 * - **不含** `heldoutPoolId` / `frozenAt`：那是标签与元数据。把池改名（`H`→`H2`）或把
 *   `frozenAt` 往前挪一格都不改变实际打的局，若能借此解锁就等于把一次性纪律交给一个
 *   字段编辑；
 * - **不含** `analysisId` / `analysisDir` / 预注册内容：那是"这一次分析"的标签，换目录、
 *   换 id 或换一份预注册都不是新的 H。
 */
export interface V3HeldoutPoolIdentity {
  readonly schema: typeof V3_HELDOUT_POOL_CLAIM_SCHEMA
  /** 派生算法版本（换了它，同一批 raw seed 会推出不同的局 ⇒ 是另一批对局） */
  readonly deriveVersion: number
  /** 升序（池清单顺序不参与指纹） */
  readonly rawSeeds: readonly number[]
}

/** 认领文件内容（写一次，永不改写） */
export interface V3HeldoutPoolClaimFile {
  readonly schema: typeof V3_HELDOUT_POOL_CLAIM_SCHEMA
  readonly key: string
  readonly identity: V3HeldoutPoolIdentity
  readonly claimedAt: string
  /**
   * 首次认领时的标签（**只作审计**，不参与指纹）。
   *
   * 池 id / frozenAt / 工作区根都在这里留痕，便于人工核对"是哪一次分析先开的封"；
   * 改这些字段不会解锁（指纹只看种子集）。
   */
  readonly firstSeen?: {
    readonly heldoutPoolId: string
    readonly frozenAt: string
    readonly workspaceRoot: string | null
  }
}

/** 同一批 H 种子已被认领（不允许第二次读取） */
export class V3HeldoutPoolConsumedError extends Error {
  constructor(message: string) {
    super(`[v3-postfreeze-games] ${message}`)
    this.name = "V3HeldoutPoolConsumedError"
  }
}

/** H 池身份（= 认领指纹的原文） */
export function heldoutPoolIdentityOf(input: {
  readonly seedPools: SeedPoolsV1
  readonly heldoutPoolId: string
}): V3HeldoutPoolIdentity {
  const pool = input.seedPools.pools.find((entry) => entry.id === input.heldoutPoolId)
  if (pool === undefined) {
    throw new V3HeldoutPoolConsumedError(`H 池 ${input.heldoutPoolId} 不在 seed-pools 配置里`)
  }
  const rawSeeds = [...pool.rawSeeds].sort((a, b) => a - b)
  if (rawSeeds.length === 0) {
    throw new V3HeldoutPoolConsumedError(`H 池 ${input.heldoutPoolId} 没有 raw seed：没有种子就没有可认领的 H`)
  }
  return {
    schema: V3_HELDOUT_POOL_CLAIM_SCHEMA,
    deriveVersion: input.seedPools.deriveVersion,
    rawSeeds,
  }
}

/** 认领指纹 = 池身份的 sha256（只由种子集 + 派生版本决定） */
export function heldoutPoolClaimKeyOf(input: {
  readonly seedPools: SeedPoolsV1
  readonly heldoutPoolId: string
}): string {
  return sha256Hex(stableStringify(heldoutPoolIdentityOf(input)))
}

/**
 * 认领一批 H 种子的**一次性读取权**（`wx` 独占创建，写一次永不改写）。
 *
 * 语义：
 * 1. 指纹只由种子集 + 派生版本决定 ⇒ 换 analysis-dir / analysis-id / 预注册 / 工作区根，
 *    以及给池改名或改 `frozenAt`，都撞同一个文件；
 * 2. `wx` 让并发也只有一个赢家；
 * 3. 已存在即抛错，**不**允许"读到一半失败后再来一次"——这批种子已经被读过一次了；
 * 4. `claimsRoot` 必须来自 `deriveHeldoutWorkspaceRoot`（真实工作区内的固定位置），
 *    写不进去即抛错（fail closed），不会静默降级到别处。
 */
export async function claimHeldoutPoolOnce(input: {
  readonly seedPools: SeedPoolsV1
  readonly heldoutPoolId: string
  readonly claimedAt: string
  /** 认领目录（`<realWorkspaceRoot>/.gi-agent/heldout-claims`，由反推核实的根决定） */
  readonly claimsRoot: string
  /** 仅审计：写进 claim 文件，不参与指纹 */
  readonly workspaceRoot?: string
}): Promise<{ readonly key: string; readonly path: string; readonly claimedAt: string }> {
  const identity = heldoutPoolIdentityOf(input)
  const key = sha256Hex(stableStringify(identity))
  const root = input.claimsRoot
  await mkdir(root, { recursive: true })
  const path = join(root, `${key}.json`)
  const pool = input.seedPools.pools.find((entry) => entry.id === input.heldoutPoolId)!
  const payload: V3HeldoutPoolClaimFile = {
    schema: V3_HELDOUT_POOL_CLAIM_SCHEMA,
    key,
    identity,
    claimedAt: input.claimedAt,
    firstSeen: {
      heldoutPoolId: pool.id,
      frozenAt: input.seedPools.frozenAt,
      workspaceRoot: input.workspaceRoot === undefined ? null : resolve(input.workspaceRoot),
    },
  }
  try {
    await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx" })
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code === "EEXIST") {
      const previous = await readClaimSummary(path)
      throw new V3HeldoutPoolConsumedError(
        `这批 H 种子已被认领过（claim ${key.slice(0, 12)}，`
          + `${previous.claimedAt === null ? "认领时点未知" : `认领于 ${previous.claimedAt}`}`
          + `${previous.poolId === null ? "" : `，首次以池 ${previous.poolId}`}，文件 ${path}）：`
          + "同一个封存池只能支撑一次最终分析。换 --workspace-root / --analysis-dir / --analysis-id /"
          + " 预注册，或给池改名、改 frozenAt 都**不是**新的 H；要重跑必须换新种子。",
      )
    }
    throw new V3HeldoutPoolConsumedError(
      `无法写入 H 认领文件 ${path}：${e instanceof Error ? e.message : String(e)}`,
    )
  }
  return { key, path, claimedAt: input.claimedAt }
}

async function readClaimSummary(path: string): Promise<{ claimedAt: string | null; poolId: string | null }> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8")) as {
      claimedAt?: unknown
      firstSeen?: { heldoutPoolId?: unknown }
    }
    return {
      claimedAt: typeof parsed.claimedAt === "string" ? parsed.claimedAt : null,
      poolId: typeof parsed.firstSeen?.heldoutPoolId === "string" ? parsed.firstSeen.heldoutPoolId : null,
    }
  } catch {
    return { claimedAt: null, poolId: null }
  }
}

// ── ② 纯规划：显式 H 赛程 + `--max-games` 预检（零 IO、零对局）───────────────

/** 冻结名册的分区（与 `v3-config.ts` 的两个对手矩阵同义） */
export type V3HeldoutRoster = "public" | "evolution"

/** 待打分的一个行为（= 某臂某轮的冻结 portfolio 内容哈希 + 其 manifest 路径） */
export interface V3HeldoutBehaviorInput {
  readonly behaviorId: string
  /** portfolio manifest 路径（相对 workspaceRoot 或绝对） */
  readonly portfolio: string
}

/** 名册里的一个冻结对手（已解析成绝对路径） */
export interface V3HeldoutOpponent {
  readonly id: string
  readonly roster: V3HeldoutRoster
  readonly deckCode: string
  /** 绝对路径 */
  readonly planPath: string
  readonly planId: string
  readonly planSha256?: string
}

/** 一格：一个行为 × 一个冻结对手 × H 的显式种子清单 × 两座 */
export interface V3HeldoutContest {
  readonly behaviorId: string
  /** run 目录名（`<behavior 前缀>-<opponentId>`，同一次行为内唯一） */
  readonly groupId: string
  readonly opponentId: string
  readonly roster: V3HeldoutRoster
  readonly poolId: string
  readonly rawSeeds: readonly number[]
  /** 场数 = 2 × |rawSeeds|（计费单位是场，不是 seed） */
  readonly games: number
}

export interface V3HeldoutBehaviorPlan {
  readonly behaviorId: string
  /** 绝对路径（manifest 的相对 planRef 由 loader 按该路径所在目录解析） */
  readonly portfolio: string
  readonly contests: readonly V3HeldoutContest[]
  readonly games: number
}

export interface V3HeldoutGamesPlanInput {
  readonly workspaceRoot: string
  readonly config: V3ConfigV1
  readonly seedPools: SeedPoolsV1
  readonly heldoutPoolId: string
  readonly behaviors: readonly V3HeldoutBehaviorInput[]
  /** `--max-games`：本次分析允许的最大 H 场数（缺省 = 只规划、不预检上限） */
  readonly maxGames?: number
  /** 只跑这些名册分区（缺省 = 全部冻结对手：public ∪ evolution） */
  readonly roster?: readonly V3HeldoutRoster[]
}

export interface V3HeldoutGamesPlan {
  readonly schema: typeof V3_HELDOUT_GAMES_SCHEMA
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  readonly heldoutPoolId: string | null
  /** H 的显式 raw seed 清单（升序；每格都用它） */
  readonly rawSeeds: readonly number[]
  readonly roster: readonly V3HeldoutOpponent[]
  readonly behaviors: readonly V3HeldoutBehaviorPlan[]
  /** 总场数（= Σ 行为场数 = 预检对象） */
  readonly totalGames: number
  readonly maxGames: number | null
}

function opponentSpecOf(opponent: V3OpponentV1, workspaceRoot: string): V3OpponentSpec {
  return {
    id: opponent.id,
    deckCode: opponent.deckCode,
    planPath: resolve(workspaceRoot, opponent.planPath),
    planId: opponent.planId,
    ...(opponent.planSha256 !== undefined ? { planSha256: opponent.planSha256 } : {}),
  }
}

/**
 * 规划一次 H 执行（**纯函数**：不读 H、不跑对局、不调模型、不写文件）。
 *
 * 校验顺序（任一失败都不产出 `ok`）：H 池身份 → 行为集合 → 冻结名册 → 显式赛程 →
 * 总场数与 `maxGames` 比对。总场数在**任何读取之前**确定，因此"跑起来才发现超预算"
 * 不可能发生。
 */
export function planV3HeldoutGames(input: V3HeldoutGamesPlanInput): V3HeldoutGamesPlan {
  const errors: string[] = []
  const warnings: string[] = []

  const maxGames = input.maxGames
  if (maxGames !== undefined && (!Number.isSafeInteger(maxGames) || maxGames < 0)) {
    errors.push(`maxGames 必须是安全非负整数（实为 ${JSON.stringify(maxGames)}）`)
  }

  // ── H 池身份：必须是 heldout，且种子清单非空 ──
  const pool = input.seedPools.pools.find((entry) => entry.id === input.heldoutPoolId)
  if (pool === undefined) {
    errors.push(`H 池 ${input.heldoutPoolId} 不在 seed-pools 配置里`)
  } else if (pool.role !== "heldout") {
    errors.push(`池 ${pool.id} 的角色是 ${pool.role}，不是 heldout（H 执行只读封存池）`)
  }
  const rawSeeds = [...(pool?.rawSeeds ?? [])].sort((a, b) => a - b)
  if (pool !== undefined && rawSeeds.length === 0) {
    errors.push(`H 池 ${pool.id} 没有 raw seed：没有种子就没有 H 对局`)
  }

  // ── 行为集合：非空、唯一、内容哈希形态的 id ──
  const seenBehaviors = new Set<string>()
  const behaviors: V3HeldoutBehaviorPlan[] = []
  if (input.behaviors.length === 0) {
    errors.push("待打分行为集合为空：post-freeze 至少要有一个行为")
  }

  // ── 冻结名册（四臂共享口径里声明的参照；逐字段是配置里的真值）──
  const rosterFilter = new Set(input.roster ?? ["public", "evolution"])
  const evolutionOpponents = input.config.evolutionOpponents.flatMap((group) => group.opponents)
  const roster: V3HeldoutOpponent[] = []
  const rosterIds = new Set<string>()
  const pushRoster = (opponent: V3OpponentV1, kind: V3HeldoutRoster): void => {
    if (!rosterFilter.has(kind)) return
    if (rosterIds.has(opponent.id)) {
      errors.push(`冻结名册里对手 id 重复：${opponent.id}`)
      return
    }
    rosterIds.add(opponent.id)
    roster.push({
      id: opponent.id,
      roster: kind,
      deckCode: opponent.deckCode,
      planPath: resolve(input.workspaceRoot, opponent.planPath),
      planId: opponent.planId,
      ...(opponent.planSha256 !== undefined ? { planSha256: opponent.planSha256 } : {}),
    })
  }
  for (const opponent of input.config.publicOpponents) pushRoster(opponent, "public")
  for (const opponent of evolutionOpponents) pushRoster(opponent, "evolution")
  if (roster.length === 0) {
    errors.push(
      `冻结名册为空（roster=${[...rosterFilter].join("/")}）：H 上没有任何对手可打`
        + "——post-freeze 的对手矩阵来自四臂共享口径配置，不能在这里补默认值",
    )
  }

  for (const behavior of input.behaviors) {
    if (typeof behavior.behaviorId !== "string" || !BEHAVIOR_ID_RE.test(behavior.behaviorId)) {
      errors.push(`行为 id ${JSON.stringify(behavior.behaviorId)} 不是内容哈希（^[0-9a-f]{8,}$）`)
      continue
    }
    if (seenBehaviors.has(behavior.behaviorId)) {
      errors.push(`行为 ${behavior.behaviorId.slice(0, 12)} 重复声明（同行为只打一次 H）`)
      continue
    }
    seenBehaviors.add(behavior.behaviorId)
    if (typeof behavior.portfolio !== "string" || behavior.portfolio.trim().length === 0) {
      errors.push(`行为 ${behavior.behaviorId.slice(0, 12)} 缺 portfolio 路径（没有可执行树就打不了 H）`)
      continue
    }
    const portfolio = resolve(input.workspaceRoot, behavior.portfolio)
    const contests: V3HeldoutContest[] = []
    let games = 0
    for (const opponent of roster) {
      const groupId = `${behavior.behaviorId.slice(0, 16)}-${opponent.id}`
      if (!SAFE_DIR_ID_RE.test(groupId) || groupId === "." || groupId === "..") {
        errors.push(`行为 ${behavior.behaviorId.slice(0, 12)} × 对手 ${opponent.id}：分组 id ${JSON.stringify(groupId)} 不能当目录名`)
        continue
      }
      const contestGames = rawSeeds.length * V3_SEATS_PER_SEED
      contests.push({
        behaviorId: behavior.behaviorId,
        groupId,
        opponentId: opponent.id,
        roster: opponent.roster,
        poolId: pool?.id ?? input.heldoutPoolId,
        rawSeeds: [...rawSeeds],
        games: contestGames,
      })
      games += contestGames
    }
    behaviors.push({ behaviorId: behavior.behaviorId, portfolio, contests, games })
  }

  const totalGames = behaviors.reduce((sum, behavior) => sum + behavior.games, 0)
  if (totalGames === 0 && errors.length === 0) {
    errors.push("H 赛程总场数为 0：没有可跑的对局（检查行为集合与冻结名册）")
  }
  if (maxGames !== undefined && Number.isSafeInteger(maxGames) && maxGames >= 0 && totalGames > maxGames) {
    const breakdown = behaviors
      .slice()
      .sort((a, b) => b.games - a.games)
      .slice(0, 4)
      .map((behavior) => `${behavior.behaviorId.slice(0, 12)}×${behavior.games}`)
      .join(" / ")
    errors.push(
      `H 赛程需要 ${totalGames} 场 > --max-games ${maxGames}（超出 ${totalGames - maxGames} 场）：`
        + `per-behavior=${breakdown}，名册 ${roster.length} 个对手 × ${rawSeeds.length} 个 H 种子 × ${V3_SEATS_PER_SEED} 座。`
        + "预检发生在任何 H 读取之前——请调高 --max-games 或缩小赛程，不允许先跑再补账",
    )
  }
  if (behaviors.length > 0 && rawSeeds.length === 1) {
    warnings.push("H 池只有 1 个 raw seed：每个对手只有一对（两座）对局，胜率区间的分辨率很低")
  }

  return {
    schema: V3_HELDOUT_GAMES_SCHEMA,
    ok: errors.length === 0,
    errors,
    warnings,
    heldoutPoolId: pool?.id ?? null,
    rawSeeds,
    roster,
    behaviors,
    totalGames,
    maxGames: maxGames ?? null,
  }
}

/**
 * 由 `plan.scoringTargets` 取「行为 → portfolio」映射。
 *
 * 必须用 `plan.scoringTargets` 而不是 checkpoint 行：Me 臂的 published checkpoint 里
 * `behaviorId` 是**起草版**身份、`portfolio` 却是发布变体，两者不成对。`scoringTargets`
 * 是「重算过的打分身份 ↔ 被打分的 portfolio」的成对事实，H 只认它。
 *
 * 去重规则与 `executeV3Postfreeze` 的 `portfolioByBehavior` **同一顺序、同一规则**（首个
 * 出现的路径获胜），否则端口的「portfolio 与赛程不一致」判据会在合法的调用上误报。
 */
export function heldoutBehaviorsOfTargets(
  targets: readonly { readonly behaviorId: string; readonly portfolio: string }[],
): V3HeldoutBehaviorInput[] {
  const byId = new Map<string, V3HeldoutBehaviorInput>()
  for (const target of targets) {
    if (!byId.has(target.behaviorId)) {
      byId.set(target.behaviorId, { behaviorId: target.behaviorId, portfolio: target.portfolio })
    }
  }
  return [...byId.values()].sort((a, b) => (a.behaviorId < b.behaviorId ? -1 : 1))
}

// ── ③ 生产端口（真实 runV3Games + 独立台账 + 池级认领）─────────────────────

export interface V3HeldoutGamesPortsInput {
  readonly plan: V3HeldoutGamesPlan
  readonly workspaceRoot: string
  readonly config: V3ConfigV1
  readonly seedPools: SeedPoolsV1
  readonly heldoutPoolId: string
  /** H 产物根（必须独立：不与任何臂 outDir 重叠；行为各自一个子目录） */
  readonly heldoutRoot: string
  /** 独立台账目录（缺省 `<heldoutRoot>/budget`；与训练臂 budget 分离） */
  readonly ledgerDir?: string
  /**
   * 认领目录。缺省 = `heldoutClaimsRootOf(workspaceRoot)`。
   *
   * CLI 传的是 `deriveHeldoutWorkspaceRoot` 核实过的那个根（与 run 目录一致、且等于
   * `--workspace-root`）；调用方不能靠换 `--workspace-root` 换锁。
   */
  readonly claimsRoot?: string
  /** 认领时点（ISO 8601） */
  readonly accessedAt: string
  readonly concurrency?: number
  readonly onGameDone?: (line: string) => void
  /** trace 签名模式覆写（缺省取 `config.traceSignatures`，均未设时为 `"full"`） */
  readonly traceSignatures?: "full" | "lean"
}

export interface V3HeldoutGamesPorts extends V3PostfreezePorts {
  /** 已落地的 H 认领（首个行为开跑时才写；未读取 ⇒ null） */
  claim(): { readonly key: string; readonly path: string } | null
  /** 台账累计读数（诊断；未初始化 ⇒ null） */
  ledgerCommitted(): Promise<{ games: number; calls: number; tokens: number } | null>
}

/**
 * 造一个绑定「当前封存池」的 H 打分管端口。
 *
 * 端口只做一件事：给**一个行为**在 H 上打分（行为 × 冻结名册 × H 种子 × 两座）。它拿不到
 * 计划、拿不到选树钩子、拿不到其他臂的读数 ⇒ 结构上不可能让 H 读数回流到选择。
 *
 * 认领与台账都是**懒初始化**：直到第一个行为真正开跑才写盘。`executeV3Postfreeze` 在
 * 认领/预留/记录校验阶段失败时，一个 H 都还没读，因此不该烧掉这次一次性配额。
 */
export function createV3HeldoutGamesPorts(input: V3HeldoutGamesPortsInput): V3HeldoutGamesPorts {
  if (!input.plan.ok) {
    throw new Error(
      `H 赛程预检未通过 ⇒ 不得读取 H（fail closed）：\n${input.plan.errors.map((e) => `  - ${e}`).join("\n")}`,
    )
  }
  if (input.plan.heldoutPoolId !== input.heldoutPoolId) {
    throw new Error(
      `H 赛程的池 ${String(input.plan.heldoutPoolId)} 与请求的 ${input.heldoutPoolId} 不一致（赛程与端口必须同池）`,
    )
  }
  const behaviorById = new Map(input.plan.behaviors.map((behavior) => [behavior.behaviorId, behavior]))
  const seedsKey = `${[...input.plan.rawSeeds].sort((a, b) => a - b).join(",")}`
  if (input.plan.rawSeeds.length === 0) {
    throw new Error("H 赛程没有 raw seed：没有种子就没有 H 对局")
  }
  const evolutionOpponents: V3OpponentSpec[] = input.plan.roster
    .filter((opponent) => opponent.roster === "evolution")
    .map((opponent) => opponentSpecOf(opponent, input.workspaceRoot))
  const publicOpponents: V3OpponentSpec[] = input.plan.roster
    .filter((opponent) => opponent.roster === "public")
    .map((opponent) => opponentSpecOf(opponent, input.workspaceRoot))

  const claimsRoot = input.claimsRoot ?? heldoutClaimsRootOf(input.workspaceRoot)
  const ledgerDir = input.ledgerDir ?? join(input.heldoutRoot, "budget")
  const traceSignatures = input.traceSignatures ?? input.config.traceSignatures
  const scored = new Set<string>()
  let claimState: { key: string; path: string } | null = null
  let ledgerState: BudgetLedger | null = null
  let claimPromise: Promise<void> | null = null
  let ledgerPromise: Promise<BudgetLedger> | null = null

  async function ensureClaim(): Promise<void> {
    if (claimState !== null) return
    claimPromise ??= (async () => {
      const claimed = await claimHeldoutPoolOnce({
        seedPools: input.seedPools,
        heldoutPoolId: input.heldoutPoolId,
        claimedAt: input.accessedAt,
        // 仅审计留痕（不参与指纹）：将来人工核对"是哪一次分析先开的封"
        workspaceRoot: input.workspaceRoot,
        claimsRoot,
      })
      claimState = { key: claimed.key, path: claimed.path }
    })()
    await claimPromise
  }

  async function ensureLedger(): Promise<BudgetLedger> {
    if (ledgerState !== null) return ledgerState
    ledgerPromise ??= BudgetLedger.init({ dir: ledgerDir, maxGames: input.plan.maxGames ?? input.plan.totalGames })
    ledgerState = await ledgerPromise
    return ledgerState
  }

  function requestOf(behavior: V3HeldoutBehaviorPlan): V3GamesRequest {
    const schedule: V3ScheduleEntry[] = behavior.contests.map((contest) => ({
      groupId: contest.groupId,
      roster: contest.roster,
      opponentId: contest.opponentId,
      poolId: contest.poolId,
      rawSeeds: contest.rawSeeds,
    }))
    return {
      candidate: { id: behavior.behaviorId, portfolioPath: behavior.portfolio },
      evolutionOpponents,
      publicOpponents,
      schedule,
      seedPools: input.seedPools,
      poolRoots: { [input.heldoutPoolId]: join(input.heldoutRoot, behavior.behaviorId, "runs") },
      // 本路径没有 LLM：calls / tokens 上限恒 0，games 上限 = 预检过的总场数
      caps: { games: input.plan.maxGames ?? input.plan.totalGames, calls: 0, tokens: 0 },
      gameVersion: input.config.gameVersion as Version,
      deckCode: input.config.deckCode,
      ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
      ...(traceSignatures !== undefined ? { traceSignatures } : {}),
    }
  }

  function scoreOf(behaviorId: string, result: V3GamesResult): V3HeldoutScore {
    let wins = 0
    let losses = 0
    let draws = 0
    for (const row of result.pairedRows) {
      wins += row.candidateWins
      losses += row.candidateLosses
      draws += row.draws
    }
    return {
      behaviorId,
      games: result.billedMatches,
      wins,
      losses,
      draws,
      // 零模型：post-freeze 的 H 执行只跑引擎对局，不产生任何 call / token
      calls: 0,
      tokens: 0,
    }
  }

  return {
    claim: () => (claimState === null ? null : { key: claimState.key, path: claimState.path }),
    ledgerCommitted: async () => {
      if (ledgerState === null) return null
      return (await ledgerState.snapshot()).committed
    },

    async scoreBehavior(request) {
      const behavior = behaviorById.get(request.behaviorId)
      if (behavior === undefined) {
        throw new Error(`H 端口没有行为 ${request.behaviorId.slice(0, 12)} 的赛程（不接受无主读数）`)
      }
      if (scored.has(request.behaviorId)) {
        throw new Error(`行为 ${request.behaviorId.slice(0, 12)} 已被打过 H：同行为只允许一次观测`)
      }
      if (request.heldoutPoolId !== input.heldoutPoolId) {
        throw new Error(`端口绑定的池是 ${input.heldoutPoolId}，请求的是 ${request.heldoutPoolId}`)
      }
      const requestedSeeds = [...request.rawSeeds].sort((a, b) => a - b).join(",")
      if (requestedSeeds !== seedsKey) {
        throw new Error(
          `请求的 H 种子与赛程冻结的种子不同（请求 [${requestedSeeds.slice(0, 80)}]）：`
            + "post-freeze 只允许用预检过的那批种子，不允许临时换种子重打",
        )
      }
      const requestedPortfolio = resolve(input.workspaceRoot, request.portfolio)
      if (requestedPortfolio !== behavior.portfolio) {
        throw new Error(
          `行为 ${request.behaviorId.slice(0, 12)} 的 portfolio 与赛程不一致`
            + `（请求 ${requestedPortfolio}，赛程 ${behavior.portfolio}）：H 上跑错树等于打错人`,
        )
      }

      // ① H 归属认领（真实工作区内固定位置、种子集指纹；先于任何 H 读取）
      await ensureClaim()
      // ② 独立台账：先按场预留，再开跑（预算不足 ⇒ 一场都不跑）
      const ledger = await ensureLedger()
      const reservation = await ledger.reserveGames({
        count: behavior.games,
        reason: `post-freeze H: ${request.behaviorId.slice(0, 12)}`,
      })
      if (!reservation.ok) {
        throw new Error(
          `H 台账拒绝预留 ${behavior.games} 场（${reservation.reason}）：${reservation.detail}`,
        )
      }
      try {
        const v3Request = requestOf(behavior)
        const planned = planV3Games(v3Request)
        if (planned.errors.length > 0) {
          throw new Error(
            `H 赛程规划失败（行为 ${request.behaviorId.slice(0, 12)}）：\n${planned.errors.map((e) => `  - ${e}`).join("\n")}`,
          )
        }
        if (planned.reservedMatches !== behavior.games) {
          throw new Error(
            `H 赛程场数与规划不一致（行为 ${request.behaviorId.slice(0, 12)}：`
              + `planV3Games=${planned.reservedMatches} 赛程=${behavior.games}）——计费口径必须唯一`,
          )
        }
        const result = await runV3Games(v3Request, {
          reservationMatches: planned.reservedMatches,
          ...(input.onGameDone !== undefined ? { onGameDone: input.onGameDone } : {}),
        })
        if (result.billedMatches !== behavior.games) {
          throw new Error(
            `行为 ${request.behaviorId.slice(0, 12)} 实际打 ${result.billedMatches} 场 ≠ 计划 ${behavior.games} 场`,
          )
        }
        if (result.pairedRows.length * V3_SEATS_PER_SEED !== result.billedMatches) {
          throw new Error(
            `行为 ${request.behaviorId.slice(0, 12)} 的成对读数与场数不符（`
              + `${result.pairedRows.length} 对 vs ${result.billedMatches} 场）：seat pairs 没有真正生效`,
          )
        }
        for (const contest of result.contests) {
          if (contest.slot.pool !== "heldout") {
            throw new Error(`行为 ${request.behaviorId.slice(0, 12)}：产物池标签是 ${contest.slot.pool}，不是 heldout`)
          }
        }
        await ledger.settleGames(reservation.reservationId, result.billedMatches)
        scored.add(request.behaviorId)
        return scoreOf(request.behaviorId, result)
      } catch (e) {
        // 一场都没跑成或跑到一半失败：把预留退回去（H 认领**不退**：H 已经可能被读过）
        await ledger.releaseGames(reservation.reservationId, "post-freeze H failed").catch(() => undefined)
        throw e
      }
    },
  }
}

// ── ④ 小工具 ────────────────────────────────────────────────────────────

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex")
}
