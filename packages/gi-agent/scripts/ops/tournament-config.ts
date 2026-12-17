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
 * tournament-config — tournament.json 契约（WP1，impl-spec-1 §2）：类型、fail-fast
 * 校验（列全错误再退出）、命名与 seed 派生约定（impl-spec-0 §4）。
 *
 * 校验原则：
 * - 全部错误收集后一次性列出（不逐条中断）；
 * - 任何文件/日志不得出现 key 明文——apiKeyEnv 只存环境变量名；
 *   **凭据存在性不做全局 fail-fast**（否则失败隔离验收无法进行）：由 author 子命令
 *   在调度每个模型时检查，缺失 → 该模型全部调用隔离记录失败，其余模型继续；
 * - gameVersion 经 plan-oneshot/version.ts 的 parseGameVersion 封闭校验（core VERSIONS）；
 * - deckCode 用 DEFAULT_ASSETS_MANAGER.decode 试解码（decode 与版本无关，静态映射）；
 * - models[].concurrency 可选（正整数，钳 1-8；缺省回退全局 llmConcurrency——LLM 池逐模型分桶）。
 *
 * 命名约定（impl-spec-0 §4）：
 * - 选手 id = `<model>@r<n>`；
 * - pair 目录名 = plan 侧选手在前：`<planPlayerId>__vs__<oppPlayerId>`（impl-spec-1 §3
 *   示例 glm-5.3@r1__vs__glm-5.3@r0 即链批 plan 侧在前；plan 侧在前使同一 pair 的
 *   双向批（X plan / Y plan）目录不冲突）；
 * - 格目录 = `<di>-vs-<dj>`（di/dj = 环境 decks 数组下标，di = plan 侧本方牌）。
 *
 * seed 派生（确定性、可复现）：`S = seedBase + fnv1a(<用途|...坐标>) % 100000`。
 */

import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { join } from "node:path"
import type { DeckConfig, Version } from "@gi-tcg/core"
import { parseGameVersion } from "../../src/runtime/plan-oneshot/version.js"
import { reflectOptions, type ReflectOptions } from "./tournament-reflect-options.js"
import type { TournamentSchedule } from "./tournament-schedule.js"
import { validateAcceptanceGateConfig, type TournamentAcceptanceGateConfig } from "./tournament-acceptance-gate.js"

// ── schema ───────────────────────────────────────────────────────────────

export type TournamentMetricMode = "outcome" | "fixed" | "autonomous"

export interface TournamentModel {
  /** 模型 id（API.txt 原名；用作产物目录名，需路径安全） */
  name: string
  baseUrl: string
  /** API 侧模型名（注入子进程 OPENAI_MODEL） */
  model: string
  /** 凭据环境变量名（只存名；值从进程 env 解析后注入子进程，任何文件不得落盘 key 值） */
  apiKeyEnv: string
  /** 可选；单次 LLM 调用输出上限（author/reflect 的 --max-tokens；长推理模型如 GLM/qwen 建议 128000，缺省走 CLI 默认 32768） */
  maxTokens?: number
  /**
   * 可选；**reflect（evolve）专用**输出上限（缺省回退 maxTokens）。存在的理由：
   * 请求上限与「messages + completion」共享同一上下文窗口——多对手组证据
   * （own-generations 的 7 组跨卡组证据包实测 ≈740k-911k tokens）会把窗口顶满，
   * 若沿用 author 的 384000 completion 预留即超 1,048,576 报 400；reflect 实际输出
   * 由 patch 协议约束（远小），故给 reflect 单独一个足够但不过分的预留
   * （如 65536 = CLI 默认）。author 侧不受影响（保留大预算防 reasoning 截断）。
   */
  reflectMaxTokens?: number
  /**
   * 可选；推理强度（OpenAI 兼容 `reasoning_effort`，透传 plan:author / plan:reflect 的
   * `--thinking-effort`）。未配置时不发该参数（与旧行为逐字节一致）。
   */
  thinkingEffort?: string
  /**
   * 可选；该模型 LLM 起草/反思单元的独立并发上限（正整数 ≥1）。
   * 缺省回退全局 llmConcurrency（旧 config 行为逐一致）。每模型一个独立有界池，
   * 慢供应商不队头阻塞其余模型（见 model-tournament.ts 的逐模型分桶）。
   */
  concurrency?: number
  /**
   * 可选；采样温度（透传 plan:author / plan:reflect / plan:compose /
   * plan:metric-propose 的 `--temperature`）。未配置时保持 0.2（旧行为逐字节一致）。
   *
   * 存在理由：部分供应商把温度钉死为单一值——例如 SubQ Savant 只接受 `temperature: 1`
   * （其他值返回 400 `unsupported_value`），故该模型必须显式声明 `temperature: 1`。
   */
  temperature?: number
}

export interface TournamentEnvironment {
  /** 环境标签（形如 v6.3；唯一；用作产物目录名） */
  label: string
  /** 钉扎的游戏版本（core VERSIONS 封闭校验，如 v6.3.0） */
  gameVersion: string
  /** 本环境卡组（分享码；≥1 且唯一；索引 = 数组下标 = di/dj） */
  decks: string[]
}

export interface TournamentConfig extends ReflectOptions {
  models: TournamentModel[]
  environments: TournamentEnvironment[]
  /** 每格局数（格 = (di, dj, 先手方)；实际批 games = 2×，正反手由 alternateFirstPlayer 均分） */
  gamesPerCell: number
  /** 代数上限；饱和判定提前停由调用方（人肉/脚本）执行 */
  rounds: number
  /** 证据口径（唯一实现口径，其他值非法） */
  evidenceScope: "own-generations"
  seedBase: number
  /** 产物根目录（相对 gi-agent 包目录解析） */
  outRoot: string
  /** game-* 目录恒留（R9 证据）；game_state_log.json 按抽样率写（跨模型批；链批恒全量） */
  gameArchive: { stateLogSample: number }
  /** 可选；battle 批间进程并发（默认 4，正整数 ≥1，对齐设备核数；批内引擎并发恒 1——node 单线程，进程级并行才有效） */
  concurrency?: number
  /** 可选；LLM 起草/反思单元并发（默认 3，正整数 ≥1） */
  llmConcurrency?: number
  /**
   * 可选；r0 compose 的 harness 轮次上限（P3，2026-11-05）。缺省 4 = legacy 行为
   * （与修复前的冒烟/旧配置逐字节一致）；正式矩阵先用 6，2026-11-06 恢复试验提到 8。
   * attempts 仍由 AUTHOR_ATTEMPTS=3 控制，不随该值变化。
   */
  composeTurns?: number
  /**
   * 可选；r0 **Single** author 的 harness 轮次上限（2026-11-06 恢复试验）。
   * 缺省 4 = legacy 行为（正式矩阵首轮即 4）；只作用于 plan:author 的 single 阶段，
   * General 仍固定 4 轮。恢复试验批准值 6；attempts 仍由 AUTHOR_ATTEMPTS=3 控制。
   * 注意：恢复期预算与正式首轮不一致，不得用于模型强度公平比较。
   */
  singleTurns?: number
  /**
   * 可选；r0 author 的**多候选强制**（B1 / P1-5，2026-11-09）。**缺省 = 2（正式路径）**：
   * 每个 author 单元必须产出至少 2 个机制上有差异的候选包，正式锦标赛不得缺省退化为
   * 「单稿即成」；显式写 1 = **legacy 单稿**（只用于复现历史批次：单稿即成 + author 跑
   * harness 轮次 + 无候选旁档），两条路以 author 阶段启动日志区分。2..4 = 候选数：
   * 子进程收到 `--candidates N --candidate-differentiation on`，产物准入按
   * `<out>.candidate-review.json` 的逐对机制差异判定（判据 = plan-diff 的
   * `candidateMechanismDiffOf`：opening ≥1 且 规则/时序 ≥1 条实质差异），单稿或
   * 无差异候选一律拒收。**边界**：plan:author 的候选模式 v1 只支持 one-shot，故 ≥2 时
   * author 子进程固定 `--turns 1`（General 的 legacy 4 轮与 singleTurns 在 author 阶段被
   * 关闭）；reflect/compose 的 harness 轮次不受影响。
   */
  authorCandidates?: number
  /**
   * 可选；r≥1 reflect 的 harness 轮次上限（P2，2026-11-05）。缺省 4 = legacy 行为；
   * 正式矩阵统一预注册 10（冒烟实测 4 轮在部分单元 turn-cap）。所有模型/单元共用该值，
   * 不允许按模型动态改预算；attempts 仍由 REFLECT_ATTEMPTS=2 控制。
   */
  reflectTurns?: number
  /**
   * 可选；battle 批的 trace 签名模式（impl-spec-1 件 1，仅编排层读取——plan:batch
   * CLI 缺省仍 full）：缺省/显式 "lean" = 批配置注入 traceSignatures:"lean"（单局
   * 产物 1.87MB → ≤0.45MB，trace 签名改短哈希指针、消费侧从 state log 反查）；
   * "full" = 内嵌整份签名（与旧产物逐字节同形）。
   */
  traceSignatures?: "full" | "lean"
  /**
   * 可选；evolve 每次 reflect 携带的证据组上限（缺省 0 = 全量；正整数 = 按 di 轮换取前 N 组）。
   * 单模型跨卡组实验下 own-generations 证据 = D-1 个对手组，而 fallback/thenMiss 证据行
   * 按设计全量保留不抽样 → 组数直接决定 prompt 体量（7 组实测 ≈1.0M tokens，超模型窗口）。
   * 轮换保证跨 portfolio 的对手并集仍覆盖全部对手；组目录不删（evidence/ 原样留存）。
   */
  evidenceMaxGroups?: number
  /**
   * 可选；evolve 证据的**组内局数上限**（缺省/0 = 全量；正整数 = 按批确定性抽样）。
   * 与 evidenceMaxGroups 组合使用：组数 × 组内局数决定 prompt 体量。
   * 例：evidenceMaxGroups=4 + evidenceMaxGamesPerGroup=18 → 4 组 × 4 批(16 局)，共 64 局。
   * 按各批实际局数选择；批不可拆分，最小一批已超 cap 时为保留该组只取这一批。
   */
  evidenceMaxGamesPerGroup?: number
  /**
   * 可选；赛程枚举开关（纯逻辑在 tournament-schedule.ts）：缺省 = 现行赛程
   * （同代跨模型全矩阵 + 同模型相邻代链批）；`crossGeneration: "vs-previous"` 追加
   * 跨模型跨代 X@r vs Y@s（X≠Y，s<r）全格对批；`chainGap: k>1` 追加同模型隔代链
   * X@r vs X@(r-k)（k=2..chainGap）全格对批。
   */
  schedule?: TournamentSchedule
  /**
   * 可选；`seed-pools/1` 配置路径（相对 gi-agent 包目录）。
   * 给出时 model-tournament 在开跑前校验池配置（显式 raw/derived 清单、跨池碰撞、
   * E_r = V_{r-1} 轮换与访问标签）；缺省 = 旧输入：不启用池归属校验，
   * 旧 tournament.json 的赛程、种子派生与产物逐字节不变。
   */
  seedPoolsFile?: string
  /**
   * 可选；`seed-clusters/1` 显式清单路径（相对 gi-agent 包目录）。
   * 导出时给每局写 `seedCluster`：清单覆盖的 raw seed 用清单 id，缺省清单时用
   * `seed:<seed>` 单例簇。清单是跨 pair/cell 对齐同一随机源的唯一依据——
   * 当前 seedBase 含 pairName / round，同局号不等于同 seed，不能按局号推断。
   */
  seedClusterFile?: string
  /**
   * 可选；balanced-v1 环外测量的首个 H raw seed（缺省 91_000_000 = 冒烟/历史口径）。
   * 只影响 measure gen/run/export 的 cell 种子分配；正式矩阵用新基准（92_000_000）
   * 与冒烟 H 种子分离。分配算法与每格 7 seed × 两侧不变。
   */
  measureFirstSeed?: number
  /** 可选；author 策略起草形态（"v1" | "v2"，缺省回退 legacy "v1"） */
  strategyForm?: "v1" | "v2"
  /** 可选；V2 intent script 宏动作序列开关（"off" | "on"，缺省回退 "off"；"on" 要求 strategyForm="v2"） */
  optionSequences?: "off" | "on"
  /** 可选；过程机制指标实验臂模式（"outcome" | "fixed" | "autonomous"，缺省等价 "outcome"） */
  metricMode?: TournamentMetricMode
  /** 可选；reflect 阶段的 --compression-prompt 开关（"on" | "off"，缺省下传 "off"） */
  reflectCompressionPrompt?: "on" | "off"
  /** 可选；evolve 候选-vs-上代同种子配对接受闸 */
  acceptanceGate?: TournamentAcceptanceGateConfig
}

/** 校验后的单个环境（扁平化；label/gameVersion 已校验、deck 已试解码） */
export interface ResolvedEnvironment {
  /** 环境标签（形如 v6.3；产物目录名） */
  label: string
  gameVersion: Version
  /** 卡组分享码数组（索引 = di/dj） */
  decks: string[]
  deckSummaries: Array<{ index: number; deckCode: string; characters: string[] }>
}

/** 校验后的运行时配置 */
export interface ResolvedTournament {
  config: TournamentConfig
  envs: ResolvedEnvironment[]
}

// ── 校验 ─────────────────────────────────────────────────────────────────

const NAME_PATTERN = /^[A-Za-z0-9._-]+$/
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/**
 * 解析 + fail-fast 校验。任何错误（schema/唯一性/范围/版本封闭/deck 解码）
 * 全部收集后一次性抛出；调用方捕获打印并 exit 1。
 * 注意：apiKeyEnv 的进程 env 存在性**不在此校验**（见文件头——失败隔离需要），
 * 由 model-tournament 的 author 路径逐模型检查。
 */
export function resolveTournamentConfig(raw: unknown): ResolvedTournament {
  const errors: string[] = []
  const fail = (msg: string): void => {
    errors.push(msg)
  }

  if (!isPlainObject(raw)) {
    throw new Error("tournament config 必须是 JSON 对象")
  }

  // models：≥1；name/baseUrl/model/apiKeyEnv 必填；name 与 apiKeyEnv 唯一
  // （≥1 是 2026-09-14 单模型锦标赛扩展：1 个模型 × 多卡组的交叉卡组对局由
  //  schedule.selfCross 提供，见 tournament-schedule.ts 文件头）
  const models: TournamentModel[] = []
  const names = new Set<string>()
  const keyEnvs = new Set<string>()
  if (!Array.isArray(raw.models) || raw.models.length < 1) {
    fail(`models 必须 ≥1 个（实为 ${Array.isArray(raw.models) ? raw.models.length : "非数组"}）`)
  } else {
    raw.models.forEach((m, i) => {
      if (!isPlainObject(m)) {
        fail(`models[${i}] 必须是对象`)
        return
      }
      const name = typeof m.name === "string" ? m.name : ""
      if (!NAME_PATTERN.test(name)) {
        fail(`models[${i}].name 非法：${JSON.stringify(name)}（需匹配 ${NAME_PATTERN.source}——用作产物目录名）`)
      } else if (names.has(name)) {
        fail(`models[${i}].name 重复：${name}`)
      } else {
        names.add(name)
      }
      const baseUrl = typeof m.baseUrl === "string" ? m.baseUrl : ""
      if (!/^https?:\/\//.test(baseUrl)) {
        fail(`models[${i}].baseUrl 非法：${JSON.stringify(baseUrl)}（需 http(s):// 前缀）`)
      }
      const model = typeof m.model === "string" ? m.model : ""
      if (model.length === 0) fail(`models[${i}].model 必填（API 侧模型名）`)
      const apiKeyEnv = typeof m.apiKeyEnv === "string" ? m.apiKeyEnv : ""
      if (!ENV_NAME_PATTERN.test(apiKeyEnv)) {
        fail(`models[${i}].apiKeyEnv 非法：${JSON.stringify(apiKeyEnv)}（需是合法环境变量名）`)
      } else if (keyEnvs.has(apiKeyEnv)) {
        fail(`models[${i}].apiKeyEnv 重复：${apiKeyEnv}（每模型一个独立 env 名——同供应商可令多个 env 变量指向同一 key 值）`)
      } else {
        keyEnvs.add(apiKeyEnv)
      }
      let maxTokens: number | undefined
      if (m.maxTokens !== undefined) {
        if (!Number.isInteger(m.maxTokens) || (m.maxTokens as number) < 1) {
          fail(`models[${i}].maxTokens 必须是 ≥1 的整数（实为 ${JSON.stringify(m.maxTokens)}）`)
        } else {
          maxTokens = m.maxTokens as number
        }
      }
      // reflect 专用输出上限（可选；缺省回退 maxTokens——多对手组证据顶满上下文时用它压 completion 预留）
      let reflectMaxTokens: number | undefined
      if (m.reflectMaxTokens !== undefined) {
        if (!Number.isInteger(m.reflectMaxTokens) || (m.reflectMaxTokens as number) < 1) {
          fail(`models[${i}].reflectMaxTokens 必须是 ≥1 的整数（实为 ${JSON.stringify(m.reflectMaxTokens)}）`)
        } else {
          reflectMaxTokens = m.reflectMaxTokens as number
        }
      }
      // 推理强度（可选）：非空字符串，原样透传 --thinking-effort（reasoning_effort）；
      // 未配置 = 不发该参数（旧行为逐字节不变）
      let thinkingEffort: string | undefined
      if (m.thinkingEffort !== undefined) {
        if (typeof m.thinkingEffort !== "string" || m.thinkingEffort.trim().length === 0) {
          fail(`models[${i}].thinkingEffort 必须是非空字符串（实为 ${JSON.stringify(m.thinkingEffort)}）`)
        } else {
          thinkingEffort = m.thinkingEffort.trim()
        }
      }
      // 逐模型 LLM 并发上限（可选）：正整数；由消费侧 resolveBucketConcurrency 解析（≥1），
      // 与顶层 llmConcurrency 同口径——非法值进错误清单，缺省回退全局
      let concurrency: number | undefined
      if (m.concurrency !== undefined) {
        if (!Number.isInteger(m.concurrency) || (m.concurrency as number) < 1) {
          fail(`models[${i}].concurrency 必须是 ≥1 的整数（实为 ${JSON.stringify(m.concurrency)}；缺省回退全局 llmConcurrency）`)
        } else {
          concurrency = m.concurrency as number
        }
      }
      // 采样温度（可选）：有限数；未配置 = 不发覆盖值（沿用 0.2，旧行为逐字节不变）
      let temperature: number | undefined
      if (m.temperature !== undefined) {
        if (typeof m.temperature !== "number" || !Number.isFinite(m.temperature) || m.temperature < 0) {
          fail(`models[${i}].temperature 必须是 ≥0 的有限数（实为 ${JSON.stringify(m.temperature)}；缺省 0.2）`)
        } else {
          temperature = m.temperature as number
        }
      }
      models.push({
        name,
        baseUrl,
        model,
        apiKeyEnv,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(reflectMaxTokens !== undefined ? { reflectMaxTokens } : {}),
        ...(thinkingEffort !== undefined ? { thinkingEffort } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
      })
    })
  }

  // environments：≥1；label 唯一且路径安全；gameVersion 封闭校验；decks ≥1 唯一且可解码
  const envs: ResolvedTournament["envs"] = []
  const labels = new Set<string>()
  if (!Array.isArray(raw.environments) || raw.environments.length < 1) {
    fail("environments 必须 ≥1 个")
  } else {
    raw.environments.forEach((e, i) => {
      if (!isPlainObject(e)) {
        fail(`environments[${i}] 必须是对象`)
        return
      }
      const label = typeof e.label === "string" ? e.label : ""
      if (!NAME_PATTERN.test(label)) {
        fail(`environments[${i}].label 非法：${JSON.stringify(label)}（需匹配 ${NAME_PATTERN.source}，形如 v6.3）`)
      } else if (labels.has(label)) {
        fail(`environments[${i}].label 重复：${label}`)
      } else {
        labels.add(label)
      }
      let gameVersion: Version | undefined
      const gvRaw = typeof e.gameVersion === "string" ? e.gameVersion : ""
      try {
        gameVersion = parseGameVersion(gvRaw || undefined)
      } catch (err) {
        fail(`environments[${i}].gameVersion：${err instanceof Error ? err.message : String(err)}`)
      }
      if (gameVersion === undefined) fail(`environments[${i}].gameVersion 必填（如 v6.3.0）`)
      const decks: string[] = []
      const deckSummaries: ResolvedTournament["envs"][number]["deckSummaries"] = []
      const seenDecks = new Set<string>()
      if (!Array.isArray(e.decks) || e.decks.length < 1) {
        fail(`environments[${i}].decks 必须 ≥1 个`)
      } else {
        e.decks.forEach((code, j) => {
          if (typeof code !== "string" || code.length === 0) {
            fail(`environments[${i}].decks[${j}] 必须是非空分享码`)
            return
          }
          if (seenDecks.has(code)) {
            fail(`environments[${i}].decks[${j}] 重复：${code.slice(0, 12)}…`)
            return
          }
          seenDecks.add(code)
          try {
            const decoded = DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig
            const characters = decoded.characters.map((c) => DEFAULT_ASSETS_MANAGER.getNameSync(c) ?? String(c))
            decks.push(code)
            deckSummaries.push({ index: decks.length - 1, deckCode: code, characters })
          } catch (err) {
            fail(`environments[${i}].decks[${j}] 解码失败：${err instanceof Error ? err.message : String(err)}`)
          }
        })
      }
      envs.push({
        label,
        ...(gameVersion !== undefined ? { gameVersion } : {}),
        decks,
        deckSummaries,
      } as ResolvedTournament["envs"][number])
    })
  }

  // 标量字段
  const gamesPerCell = raw.gamesPerCell
  if (!Number.isInteger(gamesPerCell) || (gamesPerCell as number) < 1) {
    fail(`gamesPerCell 必须是 ≥1 的整数（实为 ${JSON.stringify(gamesPerCell)}）`)
  }
  const rounds = raw.rounds
  if (!Number.isInteger(rounds) || (rounds as number) < 1) {
    fail(`rounds 必须是 ≥1 的整数（实为 ${JSON.stringify(rounds)}）`)
  }
  if (raw.evidenceScope !== "own-generations") {
    fail(`evidenceScope 仅支持 "own-generations"（实为 ${JSON.stringify(raw.evidenceScope)}）`)
  }
  if (!Number.isInteger(raw.seedBase)) {
    fail(`seedBase 必须是整数（实为 ${JSON.stringify(raw.seedBase)}）`)
  }
  if (typeof raw.outRoot !== "string" || raw.outRoot.length === 0) {
    fail("outRoot 必填（产物根目录，相对 gi-agent 包目录）")
  }
  const archive = raw.gameArchive
  if (!isPlainObject(archive) || typeof archive.stateLogSample !== "number"
    || archive.stateLogSample < 0 || archive.stateLogSample > 1) {
    fail(`gameArchive.stateLogSample 必须是 [0,1] 内的数字（抽样率；实为 ${JSON.stringify(archive)}）`)
  }
  if (raw.concurrency !== undefined && (!Number.isInteger(raw.concurrency) || (raw.concurrency as number) < 1)) {
    fail(`concurrency 必须是 ≥1 的整数（实为 ${JSON.stringify(raw.concurrency)}）`)
  }
  if (raw.llmConcurrency !== undefined && (!Number.isInteger(raw.llmConcurrency) || (raw.llmConcurrency as number) < 1)) {
    fail(`llmConcurrency 必须是 ≥1 的整数（实为 ${JSON.stringify(raw.llmConcurrency)}）`)
  }
  // P2/P3：LLM harness 轮次上限。缺省（undefined）= legacy 4；显式给出必须是 2..32 的整数
  // （compose/reflect 的 --patch 协议至少需要 2 轮；上限防止误配成 10^9 卡死）。
  for (const [key, label] of [["composeTurns", "composeTurns"], ["reflectTurns", "reflectTurns"], ["singleTurns", "singleTurns"]] as const) {
    const value = raw[key]
    if (value !== undefined && (!Number.isInteger(value) || (value as number) < 2 || (value as number) > 32)) {
      fail(`${label} 必须是 2..32 的整数（实为 ${JSON.stringify(value)}；缺省 = legacy 4）`)
    }
  }
  // B1：多候选强制。缺省（undefined）= legacy 单稿；显式给出必须是 1..4（与 plan:author 的
  // `--candidates` 同域），1 = 显式回到单稿（旧批次复现用）。
  if (raw.authorCandidates !== undefined
    && (!Number.isInteger(raw.authorCandidates) || (raw.authorCandidates as number) < 1 || (raw.authorCandidates as number) > 4)) {
    fail(`authorCandidates 必须是 1..4 的整数（实为 ${JSON.stringify(raw.authorCandidates)}；缺省 2 = 正式双候选，显式 1 = legacy 单稿）`)
  }
  if (raw.strategyForm !== undefined && raw.strategyForm !== "v1" && raw.strategyForm !== "v2") {
    fail(`strategyForm 非法：${JSON.stringify(raw.strategyForm)}（可选 "v1" | "v2"）`)
  }
  if (raw.optionSequences !== undefined && raw.optionSequences !== "off" && raw.optionSequences !== "on") {
    fail(`optionSequences 非法：${JSON.stringify(raw.optionSequences)}（可选 "off" | "on"）`)
  }
  if (raw.optionSequences === "on" && raw.strategyForm !== "v2") {
    fail(`optionSequences="on" 要求显式声明 strategyForm="v2"（V1 下嵌套门控会静默忽略脚本段）`)
  }
  if (raw.metricMode !== undefined && raw.metricMode !== "outcome" && raw.metricMode !== "fixed" && raw.metricMode !== "autonomous") {
    fail(`metricMode 非法：${JSON.stringify(raw.metricMode)}（可选 "outcome" | "fixed" | "autonomous"）`)
  }
  if (raw.reflectCompressionPrompt !== undefined && raw.reflectCompressionPrompt !== "on" && raw.reflectCompressionPrompt !== "off") {
    fail(`reflectCompressionPrompt 非法：${JSON.stringify(raw.reflectCompressionPrompt)}（可选 "on" | "off"）`)
  }
  let acceptanceGate: TournamentAcceptanceGateConfig | undefined
  if (raw.acceptanceGate !== undefined) {
    try {
      acceptanceGate = validateAcceptanceGateConfig(raw.acceptanceGate)
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e))
    }
  }
  if (raw.metricMode === "fixed" || raw.metricMode === "autonomous") {
    if (!isPlainObject(archive) || archive.stateLogSample !== 1) {
      fail(`metricMode="${raw.metricMode}" 要求 gameArchive.stateLogSample === 1（否则缺少过程指标所需的完整状态日志）`)
    }
    if (raw.replaySearch === true) {
      fail(`metricMode="${raw.metricMode}" 与 replaySearch=true 互斥（P1 只读公开 trace 省略状态日志与边界快照）`)
    }
  }
  if (raw.traceSignatures !== undefined && raw.traceSignatures !== "full" && raw.traceSignatures !== "lean") {
    fail(`traceSignatures 非法：${JSON.stringify(raw.traceSignatures)}（可选 "full" | "lean"，缺省 "lean"）`)
  }
  if (raw.evidenceMaxGroups !== undefined && (!Number.isInteger(raw.evidenceMaxGroups) || (raw.evidenceMaxGroups as number) < 0)) {
    fail(`evidenceMaxGroups 必须是 ≥0 的整数（0 = 全量；实为 ${JSON.stringify(raw.evidenceMaxGroups)}）`)
  }
  if (raw.evidenceMaxGamesPerGroup !== undefined && (!Number.isInteger(raw.evidenceMaxGamesPerGroup) || (raw.evidenceMaxGamesPerGroup as number) < 0)) {
    fail(`evidenceMaxGamesPerGroup 必须是 ≥0 的整数（0 = 全量；实为 ${JSON.stringify(raw.evidenceMaxGamesPerGroup)}）`)
  }
  // seed-pools/1（可选）：只校验路径形态；文件内容由 model-tournament 在开跑前读取并校验。
  // 缺省 = 旧输入（legacy），不启用池归属校验。
  if (raw.seedPoolsFile !== undefined
    && (typeof raw.seedPoolsFile !== "string" || raw.seedPoolsFile.trim().length === 0)) {
    fail(`seedPoolsFile 必须是非空路径字符串（实为 ${JSON.stringify(raw.seedPoolsFile)}）`)
  }
  // seed-clusters/1（可选）：路径形态校验与 seedPoolsFile 同形；文件内容由
  // model-tournament 在 initCtx 读取并校验（覆盖检查发生在 export）。
  if (raw.seedClusterFile !== undefined
    && (typeof raw.seedClusterFile !== "string" || raw.seedClusterFile.trim().length === 0)) {
    fail(`seedClusterFile 必须是非空路径字符串（实为 ${JSON.stringify(raw.seedClusterFile)}）`)
  }
  if (raw.measureFirstSeed !== undefined && (!Number.isInteger(raw.measureFirstSeed) || (raw.measureFirstSeed as number) < 1)) {
    fail(`measureFirstSeed 必须是 ≥1 的整数（实为 ${JSON.stringify(raw.measureFirstSeed)}）`)
  }
  // schedule：封闭集校验（不依赖顶层未知键的静默忽略——schedule 内未知键同样拒绝，
  // 否则 "vs-previos" 这类拼写错误会静默退化为现行赛程）
  let schedule: TournamentSchedule | undefined
  if (raw.schedule !== undefined) {
    if (!isPlainObject(raw.schedule)) {
      fail(`schedule 必须是对象（实为 ${JSON.stringify(raw.schedule)}）`)
    } else {
      const s = raw.schedule
      for (const key of Object.keys(s)) {
        if (key !== "crossGeneration" && key !== "chainGap" && key !== "selfCross") {
          fail(`schedule.${key} 未知键（仅支持 crossGeneration | chainGap | selfCross）`)
        }
      }
      let crossGeneration: "none" | "vs-previous" = "none"
      if (s.crossGeneration !== undefined) {
        if (s.crossGeneration !== "none" && s.crossGeneration !== "vs-previous") {
          fail(`schedule.crossGeneration 非法：${JSON.stringify(s.crossGeneration)}（可选 "none" | "vs-previous"，缺省 "none"）`)
        } else {
          crossGeneration = s.crossGeneration
        }
      }
      let chainGap = 1
      if (s.chainGap !== undefined) {
        if (!Number.isInteger(s.chainGap) || (s.chainGap as number) < 1) {
          fail(`schedule.chainGap 必须是 ≥1 的整数（实为 ${JSON.stringify(s.chainGap)}）`)
        } else {
          chainGap = s.chainGap as number
        }
      }
      let selfCross = false
      if (s.selfCross !== undefined) {
        if (typeof s.selfCross !== "boolean") {
          fail(`schedule.selfCross 必须是布尔（实为 ${JSON.stringify(s.selfCross)}）`)
        } else {
          selfCross = s.selfCross
        }
      }
      // selfCross 仅在显式给出时落盘（缺省 false = 现行赛程；保持旧 config 的
      // tournament.resolved.json 逐字节形态）
      schedule = {
        crossGeneration,
        chainGap,
        ...(s.selfCross !== undefined ? { selfCross } : {}),
      }
    }
  }
  // 单模型锦标赛：同代没有跨模型矩阵（models ≥2 才有），若不显式给出 schedule.selfCross，
  // r0 将静默跑出 0 个批（链批只在 r≥1 出现）——按项目「不静默退化」纪律 fail-fast。
  // 显式 selfCross:false 视为「确认只要链批」的意图声明，放行。
  if (Array.isArray(raw.models) && raw.models.length === 1) {
    const sc = isPlainObject(raw.schedule) ? raw.schedule.selfCross : undefined
    if (sc === undefined) {
      fail(
        "单模型锦标赛（models=1）必须显式声明 schedule.selfCross：true 才会枚举同模型同代跨卡组批；" +
        "若确实只要 r≥1 的同模型链批，请显式写 schedule.selfCross:false",
      )
    }
  }

  if (errors.length > 0) {
    throw new Error(`tournament config 校验失败（${errors.length} 项）：\n${errors.map((e) => `  - ${e}`).join("\n")}`)
  }
  return {
    config: {
      ...reflectOptions(raw, envs.map(e => e.gameVersion)),
      models,
      environments: envs.map((e) => ({ label: e.label, gameVersion: e.gameVersion, decks: e.decks })),
      gamesPerCell: gamesPerCell as number,
      rounds: rounds as number,
      evidenceScope: "own-generations",
      seedBase: raw.seedBase as number,
      outRoot: raw.outRoot as string,
      gameArchive: { stateLogSample: (archive as { stateLogSample: number }).stateLogSample },
      ...(Number.isInteger(raw.concurrency) ? { concurrency: raw.concurrency as number } : {}),
      ...(Number.isInteger(raw.llmConcurrency) ? { llmConcurrency: raw.llmConcurrency as number } : {}),
      ...(Number.isInteger(raw.composeTurns) ? { composeTurns: raw.composeTurns as number } : {}),
      ...(Number.isInteger(raw.reflectTurns) ? { reflectTurns: raw.reflectTurns as number } : {}),
      ...(Number.isInteger(raw.singleTurns) ? { singleTurns: raw.singleTurns as number } : {}),
      ...(Number.isInteger(raw.authorCandidates) ? { authorCandidates: raw.authorCandidates as number } : {}),
      ...(raw.strategyForm !== undefined ? { strategyForm: raw.strategyForm as "v1" | "v2" } : {}),
      ...(raw.optionSequences !== undefined ? { optionSequences: raw.optionSequences as "off" | "on" } : {}),
      ...(raw.metricMode === "fixed" || raw.metricMode === "autonomous" ? { metricMode: raw.metricMode } : {}),
      ...(raw.reflectCompressionPrompt !== undefined ? { reflectCompressionPrompt: raw.reflectCompressionPrompt as "on" | "off" } : {}),
      ...(acceptanceGate !== undefined ? { acceptanceGate } : {}),
      ...(raw.traceSignatures !== undefined ? { traceSignatures: raw.traceSignatures as "full" | "lean" } : {}),
      ...(Number.isInteger(raw.evidenceMaxGroups) && (raw.evidenceMaxGroups as number) > 0
        ? { evidenceMaxGroups: raw.evidenceMaxGroups as number }
        : {}),
      ...(Number.isInteger(raw.evidenceMaxGamesPerGroup) && (raw.evidenceMaxGamesPerGroup as number) > 0
        ? { evidenceMaxGamesPerGroup: raw.evidenceMaxGamesPerGroup as number }
        : {}),
      ...(schedule !== undefined ? { schedule } : {}),
      ...(typeof raw.seedPoolsFile === "string" && raw.seedPoolsFile.trim().length > 0
        ? { seedPoolsFile: raw.seedPoolsFile.trim() }
        : {}),
      ...(typeof raw.seedClusterFile === "string" && raw.seedClusterFile.trim().length > 0
        ? { seedClusterFile: raw.seedClusterFile.trim() }
        : {}),
      ...(Number.isInteger(raw.measureFirstSeed) ? { measureFirstSeed: raw.measureFirstSeed as number } : {}),
    },
    envs: envs as ResolvedTournament["envs"],
  }
}

// ── 命名约定 ─────────────────────────────────────────────────────────────

/** portfolio 路径：round 缺省为当前指针，给定代次时为不可变快照。 */
export function tournamentPortfolioManifestPath(
  outRoot: string,
  model: string,
  envLabel: string,
  ownDeck: number,
  round?: number,
): string {
  return join(
    outRoot,
    "portfolios",
    model,
    envLabel,
    String(ownDeck),
    round === undefined ? "portfolio.json" : `portfolio.r${round}.json`,
  )
}

/** 选手 id：`<model>@r<n>` */
export function playerIdOf(model: string, round: number): string {
  return `${model}@r${round}`
}

/** 解析选手 id；非法返回 null */
export function parsePlayerId(id: string): { model: string; round: number } | null {
  const m = /^(.+)@r(\d+)$/.exec(id)
  return m ? { model: m[1]!, round: Number(m[2]!) } : null
}

/** pair 目录名：plan 侧选手在前（见文件头命名约定） */
export function pairDirOf(planPlayerId: string, oppPlayerId: string): string {
  return `${planPlayerId}__vs__${oppPlayerId}`
}

/** 解析 pair 目录名；非法返回 null */
export function parsePairDir(name: string): { planPlayerId: string; oppPlayerId: string } | null {
  const i = name.indexOf("__vs__")
  if (i <= 0 || i + 6 >= name.length) return null
  return { planPlayerId: name.slice(0, i), oppPlayerId: name.slice(i + 6) }
}

/** 格目录名：`<di>-vs-<dj>`（di = plan 侧本方牌索引） */
export function cellDirOf(di: number, dj: number): string {
  return `${di}-vs-${dj}`
}

/** 解析格目录名；非法返回 null */
export function parseCellDir(name: string): { di: number; dj: number } | null {
  const m = /^(\d+)-vs-(\d+)$/.exec(name)
  return m ? { di: Number(m[1]!), dj: Number(m[2]!) } : null
}

// ── seed 派生 ────────────────────────────────────────────────────────────

/** FNV-1a 32 位字符串哈希（确定性、跨进程稳定） */
export function fnv1a(input: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** seed 派生：`seedBase + fnv1a(parts.join("|")) % 100000`（impl-spec-1 §4.1） */
export function deriveSeed(seedBase: number, parts: ReadonlyArray<string | number>): number {
  return seedBase + (fnv1a(parts.join("|")) % 100_000)
}

// ── env 注入 ─────────────────────────────────────────────────────────────

/**
 * author/reflect 子进程 env 注入（impl-spec-1 §4.1）：进程 env + 三元组覆盖
 * （OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL）。凭据缺失抛错（只列 env 名，不打印值）。
 */
export function injectedEnvOf(model: TournamentModel): NodeJS.ProcessEnv {
  const key = process.env[model.apiKeyEnv]
  if (!key) {
    throw new Error(`环境变量 ${model.apiKeyEnv} 未设置（模型 ${model.name} 的 API key 凭据；值不入库不打印）`)
  }
  return {
    ...process.env,
    OPENAI_API_KEY: key,
    OPENAI_BASE_URL: model.baseUrl,
    OPENAI_MODEL: model.model,
    // 单请求超时（llm.ts 传输层）：长推理模型单轮 20-40 分钟实测会撞缺省 20 分钟
    // 上限（glm-5.3 探针两轮均因此超时重试）；进程 env 已显式设置时尊重外层。
    LLM_TIMEOUT_MS: process.env.LLM_TIMEOUT_MS ?? "3600000",
  }
}
