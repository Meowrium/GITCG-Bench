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
 * `plan:heldout-v3` —— post-freeze 一次性 H 分析的 CLI（WP3）。
 *
 * ## 两个模式（**缺省是安全的那个**）
 *
 * - **plan / preflight（缺省）**：只跑 `planV3Postfreeze` + `planV3HeldoutGames`——四臂齐全性、
 *   共享口径可比性、训练完整性、冻结哈希、待打 H 的行为集合，以及**这次要打多少场**
 *   （行为 × 冻结名册 × H 种子 × 两座）。**不读 H、不跑对局、不调模型**。
 * - **`--execute`**：在 preflight 通过后进入 `executeV3Postfreeze`，独占预留独立分析目录、
 *   经 `finalAnalysisSeedsOf` 一次性读 H、逐行为打分、写轨迹产物。
 *
 * 这个默认方向是刻意的：`plan:heldout-v3` 的名字里虽然有 heldout，但**不带 `--execute`
 * 时一个 H 字节都不会读**，避免误跑一次把 H 消耗掉（H 是一次性的，consumed 之后必须换新 H）。
 *
 * ## 生产执行：真实对局，没有 fake 通道
 *
 * `--execute` 的 H 打分端口只有**一个**实现：`evolution/v3-postfreeze-games.ts` 的
 * `createV3HeldoutGamesPorts`——它用 `runV3Games` 在封存池上跑真实引擎对局（显式赛程、
 * 冻结名册、两座），并自带独立 `BudgetLedger` 与工作区自有的 H 认领。
 *
 * 这里**没有**"预置成绩表"之类的离线端口：那种端口能造出"看起来跑了 H"的成功路径。
 * 测试用的隔离注入是函数参数 `deps.ports`（**不可由 argv 到达**），只服务单测。
 *
 * ## 预检先于读取（`--max-games`）
 *
 * 总场数在**任何 H 读取之前**算出并与 `--max-games` 比对：超限即拒，绝不允许"先跑再补账"。
 * 台账是独立的（缺省 `<analysis-dir>/heldout/budget`，与四臂训练台账分离），因此 H 的花费
 * 不会混进训练预算，也不会借用训练臂的余额。
 *
 * ## 一次性：认领钉在用户级固定位置，指纹只看种子集
 *
 * H 认领目录恒为 `~/.gi-agent/heldout-claims`（`heldoutClaimsRootOf()`，**用户级绝对路径**），
 * 指纹只由「哪一批 H 种子 + 派生版本」决定。因此换 `--workspace-root`、换 `--analysis-dir`、
 * 换 `--analysis-id`、换一份预注册，或把池改名（`H`→`H2`）、改 `frozenAt`，都**不会**得到
 * 新指纹 ⇒ 这些都不是重读同一个 H 的手段。`--claims-dir` 仍然接受，但它只能**确认**这个
 * 规范位置（给别的路径即拒），不参与指纹计算。
 *
 * ## 只加新文件
 *
 * 本 CLI **不**修改训练入口（`plan:evolve-v3` / `v3-cycle`），也不 import 任何训练端口：
 * 训练路径不可能调用到 post-freeze，反之亦然。
 */

import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
// 冷启动纪律：先求值 `core/builder` 再让 `core` 入口求值。源码模式（NODE_ENV=development）
// 下 core 入口先行会让 esbuild 的 `__name` 助手尚未就绪，冷进程直接
// `TypeError: __name is not a function`；本批不改 core，只在入口按安全顺序预热。
import "@gi-tcg/core/builder"
import { parseV3Config, v3ResolvePathsOf, type V3Arm } from "../evolution/v3-config.js"
import { V3_ARMS } from "../evolution/v3-config.js"
import {
  executeV3Postfreeze,
  loadV3PostfreezeRuns,
  planV3Postfreeze,
  type V3PostfreezePorts,
} from "../evolution/v3-postfreeze.js"
import {
  createV3HeldoutGamesPorts,
  deriveHeldoutWorkspaceRoot,
  heldoutBehaviorsOfTargets,
  planV3HeldoutGames,
  type V3HeldoutGamesPlan,
} from "../evolution/v3-postfreeze-games.js"

const USAGE = [
  "usage: plan:heldout-v3 --workspace-root <root> --analysis-dir <dir> --heldout-pool <H id>",
  "       --preregistration <prereg.json> --arm-config <arm>=<manifest.json> (×4)",
  "       [--comparison-manifest <group.json>] [--visible-artifact <name>]...",
  "       [--preregistered-at <iso>] [--analysis-id <id>]",
  "       [--execute --max-games <n> [--claims-dir <workspace-owned canonical dir>]",
  "        [--accessed-at <iso>] [--trace-signatures full|lean]]",
].join("\n")

export interface HeldoutV3CliOptions {
  readonly workspaceRoot: string
  readonly analysisDir: string
  readonly heldoutPoolId: string
  readonly preregistrationPath: string
  /**
   * 臂 → 该臂 manifest 路径（**只作 run 目录定位器**）。
   *
   * 配置 / 池 / checkpoint / 完整性事实一律取自 `<runDir>/inputs/` 的冻结副本
   * （`loadV3PostfreezeRuns`），不采信这里读到的内容。
   */
  readonly armConfigPaths: ReadonlyMap<V3Arm, string>
  /** 四臂共享的 comparison 注册文件（可选；给了才会重算 `registrationSha256`） */
  readonly comparisonManifestPath?: string
  readonly visibleArtifacts: readonly string[]
  readonly preregisteredAt?: string
  readonly analysisId?: string
  readonly execute: boolean
  readonly accessedAt?: string
  /**
   * H 归属认领目录。`--execute` 可选。
   *
   * 位置由**用户主目录**决定（`heldoutClaimsRootOf()`），本旗标只能**确认**它：给别的路径
   * 直接拒绝——否则"换一个 claims 目录"就成了一把新锁。认领指纹只由种子集 + 派生版本决定，
   * 换 `--workspace-root` / `--analysis-dir` / `--analysis-id` / 预注册，或给池改名、改
   * `frozenAt`，都得不到新指纹。
   */
  readonly claimsDir?: string
  /**
   * 本次分析允许的最大 H 局数（`--max-games`）。`--execute` 必填。
   *
   * 真实端口按它做**预检**：要求的局数超过上限即拒绝开跑，不允许「先跑再补账」。
   */
  readonly maxGames?: number
  readonly traceSignatures?: "full" | "lean"
}

/**
 * 解析 CLI 参数。**严格**：未知旗标、重复旗标、缺值、非法臂名一律抛错（不猜、不默认）。
 *
 * 显式 `--execute` 才把 `execute` 置 true；其余一律走 plan/preflight。
 */
export function parseHeldoutV3Args(args: readonly string[]): HeldoutV3CliOptions {
  const valueFlags = new Set([
    "--workspace-root",
    "--analysis-dir",
    "--heldout-pool",
    "--preregistration",
    "--arm-config",
    "--comparison-manifest",
    "--visible-artifact",
    "--preregistered-at",
    "--analysis-id",
    "--accessed-at",
    "--claims-dir",
    "--max-games",
    "--trace-signatures",
  ])
  const singleFlags = new Set([
    "--workspace-root",
    "--analysis-dir",
    "--heldout-pool",
    "--preregistration",
    "--comparison-manifest",
    "--preregistered-at",
    "--analysis-id",
    "--accessed-at",
    "--claims-dir",
    "--max-games",
    "--trace-signatures",
  ])
  const values = new Map<string, string>()
  const armConfigs = new Map<V3Arm, string>()
  const visible: string[] = []
  let execute = false
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!
    if (key === "--") continue
    if (key === "--execute") {
      if (execute) throw new Error(`--execute 重复声明\n${USAGE}`)
      execute = true
      continue
    }
    if (!valueFlags.has(key)) throw new Error(`未知旗标 ${key}\n${USAGE}`)
    const value = args[++i]
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} 缺值\n${USAGE}`)
    if (key === "--arm-config") {
      const separator = value.indexOf("=")
      if (separator <= 0) throw new Error(`--arm-config 必须是 <arm>=<path>（实为 ${value}）\n${USAGE}`)
      const arm = value.slice(0, separator) as V3Arm
      if (!(V3_ARMS as readonly string[]).includes(arm)) {
        throw new Error(`--arm-config 的臂名 ${arm} 非法（只接受 ${V3_ARMS.join(" / ")}）\n${USAGE}`)
      }
      if (armConfigs.has(arm)) throw new Error(`--arm-config 的臂 ${arm} 重复声明\n${USAGE}`)
      armConfigs.set(arm, resolve(value.slice(separator + 1)))
      continue
    }
    if (key === "--visible-artifact") {
      if (value.trim().length === 0) throw new Error("--visible-artifact 不能为空")
      visible.push(value)
      continue
    }
    if (singleFlags.has(key) && values.has(key)) throw new Error(`${key} 重复声明\n${USAGE}`)
    values.set(key, value)
  }

  for (const required of ["--workspace-root", "--analysis-dir", "--heldout-pool", "--preregistration"]) {
    if (!values.has(required)) throw new Error(`缺必填 ${required}\n${USAGE}`)
  }
  const preregisteredAt = values.get("--preregistered-at")
  if (preregisteredAt !== undefined && Number.isNaN(Date.parse(preregisteredAt))) {
    throw new Error(`--preregistered-at 必须是 ISO 8601（实为 ${preregisteredAt}）`)
  }
  const accessedAt = values.get("--accessed-at")
  if (accessedAt !== undefined && Number.isNaN(Date.parse(accessedAt))) {
    throw new Error(`--accessed-at 必须是 ISO 8601（实为 ${accessedAt}）`)
  }
  const traceSignaturesRaw = values.get("--trace-signatures")
  let traceSignatures: "full" | "lean" | undefined
  if (traceSignaturesRaw !== undefined) {
    if (traceSignaturesRaw !== "full" && traceSignaturesRaw !== "lean") {
      throw new Error(`--trace-signatures 需为 full|lean（实为 ${traceSignaturesRaw}）\n${USAGE}`)
    }
    traceSignatures = traceSignaturesRaw
  }
  if (!execute && (accessedAt !== undefined || values.has("--claims-dir") || values.has("--max-games") || values.has("--trace-signatures"))) {
    throw new Error("--accessed-at / --claims-dir / --max-games / --trace-signatures 只对 --execute 有意义（缺省模式不读 H）")
  }
  // `--execute` 的硬前提：局数上限（防先跑再补账）。认领目录恒为工作区自有位置，无需旗标。
  if (execute && !values.has("--max-games")) {
    throw new Error(`--execute 必须给 --max-games（H 场数上限；预检先于任何 H 读取）\n${USAGE}`)
  }
  const maxGamesRaw = values.get("--max-games")
  let maxGames: number | undefined
  if (maxGamesRaw !== undefined) {
    const parsedMax = Number(maxGamesRaw)
    if (!Number.isSafeInteger(parsedMax) || parsedMax < 0) {
      throw new Error(`--max-games 必须是安全非负整数（实为 ${maxGamesRaw}）`)
    }
    maxGames = parsedMax
  }

  const workspaceRoot = resolve(values.get("--workspace-root")!)
  // `--claims-dir` 的合法性依赖"真实工作区根"，而那个根要等 run 目录核对完才知道
  // ⇒ 只解析、在 `runPlanHeldoutV3` 里与反推结果比对（见 deriveHeldoutWorkspaceRoot）
  const claimsDirRaw = values.get("--claims-dir")

  return {
    workspaceRoot,
    analysisDir: resolve(values.get("--analysis-dir")!),
    heldoutPoolId: values.get("--heldout-pool")!,
    preregistrationPath: resolve(values.get("--preregistration")!),
    armConfigPaths: armConfigs,
    visibleArtifacts: visible,
    ...(preregisteredAt !== undefined ? { preregisteredAt } : {}),
    ...(values.get("--analysis-id") !== undefined ? { analysisId: values.get("--analysis-id")! } : {}),
    ...(values.get("--comparison-manifest") !== undefined
      ? { comparisonManifestPath: resolve(values.get("--comparison-manifest")!) }
      : {}),
    execute,
    ...(accessedAt !== undefined ? { accessedAt } : {}),
    ...(claimsDirRaw !== undefined ? { claimsDir: resolve(claimsDirRaw) } : {}),
    ...(maxGames !== undefined ? { maxGames } : {}),
    ...(traceSignatures !== undefined ? { traceSignatures } : {}),
  }
}

/** 预注册文件形状（`prereg.json`；读到结果前冻结） */
export interface HeldoutV3PreregistrationFile {
  readonly question: string
  readonly planIds: readonly string[]
  readonly models: readonly string[]
  readonly analysis: string
  readonly decisionRule: string
}

/** 校验预注册文件（缺字段即拒；空 planIds 与空 models 同时成立即拒） */
export function parseHeldoutPreregistration(raw: unknown): HeldoutV3PreregistrationFile {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("预注册文件必须是 JSON 对象")
  const record = raw as Record<string, unknown>
  const str = (key: string): string => {
    const value = record[key]
    if (typeof value !== "string" || value.trim().length === 0) throw new Error(`预注册缺 ${key}（非空字符串）`)
    return value
  }
  const strArray = (key: string): string[] => {
    const value = record[key]
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
      throw new Error(`预注册缺 ${key}（非空字符串数组；允许空数组）`)
    }
    return [...(value as string[])]
  }
  const preregistered: HeldoutV3PreregistrationFile = {
    question: str("question"),
    planIds: strArray("planIds"),
    models: strArray("models"),
    analysis: str("analysis"),
    decisionRule: str("decisionRule"),
  }
  if (preregistered.planIds.length === 0 && preregistered.models.length === 0) {
    throw new Error("预注册的 planIds 与 models 不能同时为空（没有分析对象就没有分析）")
  }
  return preregistered
}

export interface HeldoutV3RunResult {
  readonly mode: "plan" | "execute"
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  readonly sharedProjectionHash: string | null
  readonly freezeHash: string | null
  readonly allTrainingComplete: boolean
  readonly behaviorIdsToScore: readonly string[]
  readonly reusedBehaviorObservations: number
  /** 预检出的 H 场数（= 行为 × 冻结名册 × H 种子 × 2 座；plan 模式也会算出来） */
  readonly heldoutGames: number
  /** `--max-games`（plan 模式恒 null） */
  readonly maxGames: number | null
  readonly trajectoryPath: string | null
  readonly recordPath: string | null
}

/**
 * 隔离测试注入（**不可由 argv 到达**）。
 *
 * 生产路径恒用 `createV3HeldoutGamesPorts`（真实 `runV3Games`）；这个入口只让单测在没有
 * 引擎夹具时验证 CLI 的接线（预检 → 认领目录 → 轨迹/记录落盘），不会构成"只跑 fake 也能
 * 成功"的 CLI 成功路径——因为 `--execute` 的真实端口在 CLI 里是硬编码的。
 */
export interface HeldoutV3RunDeps {
  readonly ports?: V3PostfreezePorts
}

/**
 * CLI 主流程。
 *
 * 缺省（`execute=false`）**只**做 plan/preflight：不预留目录、不读 H、不写任何产物，
 * 只把计划与校验结论返回给调用方打印。这是"误触也安全"的那一侧。
 */
export async function runPlanHeldoutV3(
  options: HeldoutV3CliOptions,
  deps: HeldoutV3RunDeps = {},
): Promise<HeldoutV3RunResult> {
  const preregisteredAt = options.preregisteredAt ?? new Date().toISOString()
  const analysisId = options.analysisId ?? `postfreeze-${options.heldoutPoolId}`

  // ── 预注册（先读：它是冻结输入的一部分）──
  const preregistration = parseHeldoutPreregistration(
    JSON.parse(await readFile(options.preregistrationPath, "utf8")) as unknown,
  )

  // ── 四臂 run 目录：必须齐全（不在这里补默认值）──
  const missingArms = V3_ARMS.filter((arm) => !options.armConfigPaths.has(arm))
  if (missingArms.length > 0) {
    throw new Error(`缺臂 manifest：${missingArms.join(" / ")}（post-freeze 分析要求四臂齐全）\n${USAGE}`)
  }

  // ── 从 `--arm-config` **只**定位 run 目录（路径信息），其余事实一律由 run 目录的冻结副本给出 ──
  //
  // 训练 CLI 把 `manifest.json` / `seed-pools.json` / 指标 / 参照 / receipt 逐字节冻结进
  // `<runDir>/inputs/`；因此这里读 manifest 只为拿 `outDir`，**不**采信它的配置内容。
  const runs: { arm: V3Arm; runDir: string }[] = []
  for (const arm of V3_ARMS) {
    const path = options.armConfigPaths.get(arm)!
    const parsed = parseV3Config(JSON.parse(await readFile(path, "utf8")) as unknown)
    const config = parsed.config
    if (config === null || config === undefined || parsed.errors.length > 0) {
      throw new Error(
        `${arm} 的 manifest 无法用于定位 run 目录（--arm-config 只作定位器，不提供读数）：\n`
          + parsed.errors.map((e) => `  - ${e}`).join("\n"),
      )
    }
    if (config.arm !== arm) {
      throw new Error(`${arm} 的 manifest 声明的臂是 ${config.arm}（--arm-config 与文件不一致）`)
    }
    runs.push({ arm, runDir: v3ResolvePathsOf(config, options.workspaceRoot).outDir })
  }

  // ── 四臂一次性装载：配置 / 池 / checkpoint / 字节级完整性事实**全部**来自 run 目录 ──
  const loaded = await loadV3PostfreezeRuns({
    runs,
    ...(options.comparisonManifestPath !== undefined
      ? { comparisonManifestPath: options.comparisonManifestPath }
      : {}),
  })
  if (loaded.seedPools === null) {
    // 池配置是 H 身份的一部分：拿不到冻结副本就没有可推进的分析
    return {
      mode: options.execute ? "execute" : "plan",
      ok: false,
      errors: [
        ...loaded.integrity.errors,
        "四臂 run 目录里没有可用的 inputs/seed-pools.json 冻结副本 ⇒ 无法确定 H 池身份（fail closed）",
      ],
      warnings: loaded.integrity.warnings,
      sharedProjectionHash: null,
      freezeHash: null,
      allTrainingComplete: false,
      behaviorIdsToScore: [],
      reusedBehaviorObservations: 0,
      heldoutGames: 0,
      maxGames: options.maxGames ?? null,
      trajectoryPath: null,
      recordPath: null,
    }
  }
  const seedPools = loaded.seedPools

  // ── 真实工作区根：由**已核实**的 run 目录反推，并与 `--workspace-root` 对账 ──
  //
  // 认领就在这个根里（`<root>/.gi-agent/heldout-claims`）。因此换 `--workspace-root` 不会
  // 得到一把新锁：run 目录以 `manifest.outDir` 结尾 ⇒ 前缀唯一，冒充的根直接被拒。
  const runLocations = V3_ARMS.flatMap((arm) => {
    const integrity = loaded.byArm[arm]
    if (integrity === undefined || integrity.config === null) return []
    return [{ arm, runDir: integrity.runDir, outDir: integrity.config.outDir }]
  })
  const rootCheck = await deriveHeldoutWorkspaceRoot({
    runs: runLocations,
    claimedWorkspaceRoot: options.workspaceRoot,
  })
  const rootErrors = [...rootCheck.errors]
  if (options.claimsDir !== undefined && rootCheck.claimsRoot !== null) {
    // `--claims-dir` 只能**确认**这个位置（不能换锁）
    const given = resolve(options.claimsDir)
    const canonical = resolve(rootCheck.claimsRoot)
    if (given !== canonical) {
      rootErrors.push(
        `--claims-dir 必须是真实工作区内的规范位置 ${canonical}（实为 ${given}）：`
          + "认领位置由已核实的 run 目录反推，换一个认领目录等于换一把锁",
      )
    }
  }
  if (rootErrors.length > 0 || rootCheck.workspaceRoot === null || rootCheck.claimsRoot === null) {
    return {
      mode: options.execute ? "execute" : "plan",
      ok: false,
      errors: [...loaded.integrity.errors, ...rootErrors],
      warnings: loaded.integrity.warnings,
      sharedProjectionHash: null,
      freezeHash: null,
      allTrainingComplete: false,
      behaviorIdsToScore: [],
      reusedBehaviorObservations: 0,
      heldoutGames: 0,
      maxGames: options.maxGames ?? null,
      trajectoryPath: null,
      recordPath: null,
    }
  }
  const realWorkspaceRoot = rootCheck.workspaceRoot
  const claimsRoot = rootCheck.claimsRoot

  const plan = planV3Postfreeze({
    plan: {
      arms: loaded.arms,
      seedPools,
      heldoutPoolId: options.heldoutPoolId,
      preregistration,
      visibleArtifacts: options.visibleArtifacts,
      preregisteredAt,
      analysisId,
      // 字节级重算过的完整性事实：缺一臂即拒（不允许 A 的读数配 B 的配置）
      runIntegrityByArm: loaded.byArm,
      // 每臂的**受信运行配置**（来自 run 目录里冻结的 `inputs/manifest.json`）：
      // 重算身份与 H 打分身份必须由同一份配置决定，不能一处读、一处不读
      identityByArm: loaded.identityByArm,
    },
    checkpointsByArm: loaded.checkpointsByArm,
  })

  // ── H 赛程预检（纯计算：真实场数 vs `--max-games`；plan 模式也会算，只是不设上限）──
  //
  // 打分目标**只**取 `plan.scoringTargets`：Me 臂的 published checkpoint 里 `behaviorId`
  // 是起草版身份、`portfolio` 是发布变体，两者不成对；按 checkpoint 行组赛程会让 H 读数
  // 挂到错误的树上。冻结名册取自 `loaded.arms[0].config`（run 目录的 manifest，不是原配置）。
  const rosterConfig = loaded.arms[0]?.config ?? null
  const heldoutPlan: V3HeldoutGamesPlan | null = rosterConfig === null
    ? null
    : planV3HeldoutGames({
      // 名册的 planPath 相对**真实**工作区根解析（不是调用方声明的那个）
      workspaceRoot: realWorkspaceRoot,
      config: rosterConfig,
      seedPools,
      heldoutPoolId: options.heldoutPoolId,
      behaviors: heldoutBehaviorsOfTargets(plan.scoringTargets),
      ...(options.maxGames !== undefined ? { maxGames: options.maxGames } : {}),
    })
  const heldoutErrors: string[] = heldoutPlan === null
    ? ["无法确定冻结名册：四臂 run 目录里没有可用的 inputs/manifest.json（runIntegrityByArm 未覆盖任何一臂）"]
    : [...heldoutPlan.errors]
  // 打分目标集必须与「待打行为集合」逐一对应（否则 H 会漏打或多打）
  const targetIds = heldoutPlan === null ? [] : heldoutPlan.behaviors.map((behavior) => behavior.behaviorId)
  if (heldoutPlan !== null && targetIds.join(",") !== plan.behaviorIdsToScore.join(",")) {
    heldoutErrors.push(
      `H 赛程的行为集合与 plan.behaviorIdsToScore 不一致（赛程 ${targetIds.length} 个 / 计划 ${plan.behaviorIdsToScore.length} 个）`
        + "：打分身份必须与 plan.scoringTargets 同源",
    )
  }

  const base = {
    sharedProjectionHash: plan.sharedProjectionHash,
    freezeHash: plan.freezeHash,
    allTrainingComplete: plan.allTrainingComplete,
    behaviorIdsToScore: plan.behaviorIdsToScore,
    reusedBehaviorObservations: plan.reusedBehaviorObservations,
    heldoutGames: heldoutPlan?.totalGames ?? 0,
    maxGames: heldoutPlan?.maxGames ?? options.maxGames ?? null,
  }
  const warnings = [...plan.warnings, ...(heldoutPlan?.warnings ?? []), ...loaded.integrity.warnings]
  // H 赛程的预检错与 post-freeze 计划错同样硬：任一为真都不得推进（fail closed）
  const preflightErrors = [...plan.errors, ...heldoutErrors]

  if (!options.execute) {
    return {
      mode: "plan",
      ok: plan.ok && heldoutErrors.length === 0,
      ...base,
      errors: preflightErrors,
      warnings,
      trajectoryPath: null,
      recordPath: null,
    }
  }

  // ── `--execute`：必须先通过 preflight（含 H 场数上限），否则一个 H 都不读 ──
  if (preflightErrors.length > 0) {
    return { mode: "execute", ok: false, ...base, errors: preflightErrors, warnings, trajectoryPath: null, recordPath: null }
  }

  // 生产端口：真实 runV3Games（显式 H 赛程、冻结名册、两座、独立台账、真实工作区内的认领）
  const ports = deps.ports ?? createV3HeldoutGamesPorts({
    plan: heldoutPlan!,
    workspaceRoot: realWorkspaceRoot,
    config: rosterConfig!,
    seedPools,
    heldoutPoolId: options.heldoutPoolId,
    heldoutRoot: join(options.analysisDir, "heldout"),
    claimsRoot,
    accessedAt: options.accessedAt ?? new Date().toISOString(),
    ...(options.traceSignatures !== undefined ? { traceSignatures: options.traceSignatures } : {}),
  })

  // 端口的硬拒（例如同一个 H 已被认领 / 台账拒绝预留 / 赛程与冻结事实不符）必须是**可读的
  // CLI 结论**，不是未捕获异常：转成 ok=false + 明确原因，退出码由 main 给非 0。
  try {
    const executed = await executeV3Postfreeze({
      plan,
      checkpointsByArm: loaded.checkpointsByArm,
      seedPools,
      preregistration,
      visibleArtifacts: options.visibleArtifacts,
      preregisteredAt,
      analysisId,
      heldoutPoolId: options.heldoutPoolId,
      analysisDir: options.analysisDir,
      accessedAt: options.accessedAt ?? new Date().toISOString(),
      // 记录层的同 key 认领（`v3-postfreeze.ts` 的 `claimHeldoutOnce`）放子目录，
      // 让顶层只留「种子集级」那一把锁：前者按预注册计，后者按 H 本身的种子集计
      claimsDir: join(claimsRoot, "final-analysis"),
      ports,
      reservedDirs: loaded.arms.map((armInput) => armInput.runDir),
    })
    return {
      mode: "execute",
      ok: executed.ok,
      ...base,
      errors: executed.errors,
      warnings,
      trajectoryPath: executed.trajectoryPath,
      recordPath: executed.recordPath,
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return {
      mode: "execute",
      ok: false,
      ...base,
      errors: [
        message,
        // 失败时分析目录可能已被独占预留：明说不可复用，避免"再跑一次"看起来像重试
        `分析目录 ${options.analysisDir} 可能已被独占预留：失败后不得复用同一目录重跑（H 的一次性配额已生效）`,
      ],
      warnings,
      trajectoryPath: null,
      recordPath: null,
    }
  }
}

/** 可执行入口（`pnpm run plan:heldout-v3` 调用） */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const options = parseHeldoutV3Args(argv)
  const result = await runPlanHeldoutV3(options)
  for (const warning of result.warnings) console.warn(`[heldout-v3 warn] ${warning}`)
  const summary = `mode=${result.mode} freeze=${result.freezeHash?.slice(0, 12)}`
    + ` projection=${result.sharedProjectionHash?.slice(0, 12)} trainingComplete=${String(result.allTrainingComplete)}`
    + ` behaviors=${result.behaviorIdsToScore.length} reused=${result.reusedBehaviorObservations}`
    + ` heldoutGames=${result.heldoutGames}${result.maxGames === null ? "" : `/${result.maxGames}`}`
  // 未通过时先把诊断打全，再给出非 0 退出码（不允许"看起来跑完了"）
  if (!result.ok) {
    console.error(`[heldout-v3] ${result.mode} 未通过（${result.errors.length} 项）`)
    for (const error of result.errors) console.error(`  - ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`[heldout-v3] ${summary}`)
  if (result.trajectoryPath !== null) console.log(`[heldout-v3] trajectory=${result.trajectoryPath}`)
  if (result.recordPath !== null) console.log(`[heldout-v3] final-analysis=${result.recordPath}`)
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  try {
    await main()
  } catch (e) {
    // 参数/IO/端口异常一律走非 0 退出码，并且**不**打印"成功"摘要
    console.error(`[heldout-v3] 失败：${e instanceof Error ? e.message : String(e)}`)
    process.exitCode = 1
  }
}
