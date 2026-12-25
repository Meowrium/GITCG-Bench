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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-population-history — V3-Me 的**不可变共享历史**（纯函数、零 IO）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-04-plan-evolution-v3-pipeline.md`
 * §「演化算子与不可变共享历史」第 3 条：只追加记录每个已评测候选的
 * `TH`（压缩结构化推理摘要，200–300 词，**公共设计说明而非思维链**）、
 * `F`（对局得分与 `PlanMetricV1` 读数）、`ERR`（校验与沙盒报错），以及当前全局最优 `h*`。
 *
 * 本模块只负责**记账与过滤**，不跑对局、不调模型、不写文件。四条纪律：
 *
 * 1. **只追加**：事件一旦写入即冻结（`sealedThrough` 水位），`seq` 严格递增。
 *    历史是"发生过什么"的账本，不是可以回改的工作区——否则事后调参就能改写导致选择的证据。
 * 2. **TH 是公共设计说明，不是思维链**：200–300 **计量词**（口径见 `measureWordsOf`，
 *    与仓库文档预算同一系数：ASCII 词 + 中文字符 ÷ 2.65），且必须通过
 *    `rawThoughtMarkerOf` 的机械词表（`<thinking>` / 「思考过程」/ `chain of thought` …）。
 *    拒收思维链不是洁癖：原始 CoT 进历史会把"某次侥幸推理"固化成后续世代的先验。
 * 3. **ERR 静态且不读 V/H**：错误记录只描述"哪个阶段、什么码、什么话"，**不允许**携带
 *    评级池（V）或封存池（H）的读数；写入时机械扫描并拒绝。
 * 4. **禁 V/H**：本账本只收**证据池（E）**口径的评测记录（`pool: "evidence"` 是类型字面量），
 *    且 `historyForModel` 只把**当代 E** 的明细交给模型；旧代只给**公开压缩历史**
 *    （冠军更替 + TH 摘要 + 错误码），绝不回放旧代明细，也绝不出现 V/H。
 *
 * 与 `v3-population-selection.ts` 的分工：选择模块判"谁进父代池"，本模块只记录"发生过什么、
 * 谁当过冠军"，并把该给模型看的部分裁好。两者都不改彼此的事实。
 */

import { createHash } from "node:crypto"

/** 历史 schema（改动即口径断点） */
export const V3_HISTORY_SCHEMA = "plan-evolution-v3-history/1" as const

/** TH 的计量词下限/上限（含端点） */
export const V3_THOUGHT_SUMMARY_MIN_WORDS = 200
export const V3_THOUGHT_SUMMARY_MAX_WORDS = 300

/**
 * 思维链的机械词表（**唯一来源**；命中即拒收 TH）。
 *
 * 只收**明确标记原文推理过程**的形态：模型自述"让我想想"、结构化思维标签、
 * 英文 CoT 惯用语。不做语义判断——词表命中是必要条件而不是充分条件，评审仍看内容。
 */
export const V3_RAW_THOUGHT_MARKERS: readonly RegExp[] = [
  /<thinking>/i,
  /<\/thinking>/i,
  /思考过程/,
  /思维过程/,
  /内心独白/,
  /让我想想/,
  /我来想想/,
  /chain[\s-]*of[\s-]*thought/i,
  /\blet me think\b/i,
  /\bstep[\s-]*by[\s-]*step reasoning\b/i,
]

/** 命中的思维链标记（`source` 供报错定位）；未命中 ⇒ undefined */
export function rawThoughtMarkerOf(text: string): string | undefined {
  return V3_RAW_THOUGHT_MARKERS.find((pattern) => pattern.test(text))?.source
}

/** 计量词除子（与 `scripts/docs/check.ts#effectiveWords` 完全相同的常量） */
const EFFECTIVE_DIVISOR = 2.65
/** ASCII 词判据（与文档预算同一正则） */
const ASCII_WORD = /[A-Za-z0-9_][A-Za-z0-9_'.-]*/g
/** 中文字符判据（与文档预算同一正则） */
const CJK_CHAR = /[㐀-䶿一-鿿豈-﫿]/
/** 计量词系数（导出给消费者复用；与 `docs/AGENTS.md` 的 unit 同源） */
export const V3_EFFECTIVE_WORDS_DIVISOR = EFFECTIVE_DIVISOR

/**
 * 计量词口径 —— **与仓库文档预算的 `scripts/docs/check.ts#effectiveWords` 逐字一致**：
 * `ASCII 词数 + 中文字符数 / 2.65`（同一个系数、同一组正则、**不做四舍五入**）。
 *
 * 为什么复刻而不是 import：`scripts/docs/check.ts` 是仓库根的 CI 脚本（`import.meta.url`
 * 定位仓库根、顶层读配置），包源码依赖它是**反向依赖**（包 → 仓库脚本），构建会把它一起拖进
 * 产物。所以这里保持"同一口径、同一实现"，并把这个口径**导出**给本模块的消费者
 * （TH 校验、报告、将来的历史渲染）统一使用；若将来文档侧抽出共享 util，替换本函数即可。
 *
 * 为什么不用"空格分词"：中文没有空格，按空格数会把 300 字的公共说明算成 1 个词；也不能把
 * 中文字符直接当词——那样 200 "词"只有 200 字，与英文侧的 200 个单词篇幅差一个量级。
 */
export function measureWordsOf(text: string): number {
  const asciiWords = text.match(ASCII_WORD)?.length ?? 0
  let cjk = 0
  for (const char of text) {
    if (CJK_CHAR.test(char)) cjk += 1
  }
  return asciiWords + cjk / EFFECTIVE_DIVISOR
}

/** 评测记录（F）：只收**证据池**口径的终局读数与指标 */
export interface V3HistoryEvaluation {
  kind: "evaluated"
  candidateId: string
  /** 代次（0 起的演化轮） */
  generation: number
  /** 评测阶段（选择模块的 Q/C） */
  phase: "quick" | "confirm"
  /** 配对得分（0..1） */
  score: number
  /** 总场数（两座） */
  games: number
  /** `PlanMetricV1` 读数（键 = 指标 id） */
  metrics?: Readonly<Record<string, number>>
  /**
   * 数据来自哪个池。**类型即约束**：只允许证据池（E）。
   * 评级池（V）在评级通道用、封存池（H）只在最终分析用一次，都不进共享历史。
   */
  pool: "evidence"
  /** 证据池 id（如 `E1`）；给出时必须属于证据池命名（写入时校验形态） */
  poolId?: string
  /** 可选：领域无关行为路线签名（`open=<id>|sw=<id>|seq=<skills>`）。 */
  routeSignature?: string
  /** 可选：单行紧凑机制摘要（禁 V/H、思维链与主机路径）。 */
  mechanismSummary?: string
}

/** 错误记录（ERR）：静态、只描述失败本身，不携带任何 V/H 读数 */
export interface V3HistoryError {
  kind: "error"
  /** 出错的候选；阶段级错误（如 author 失败）为 null */
  candidateId: string | null
  generation: number
  /** 阶段名（`author` / `reflect` / `rewrite` / `games` / `gate` …） */
  stage: string
  /** 稳定错误码（可枚举、可统计） */
  code: string
  /** 一句话说明（英文或中文均可；不得含 V/H 读数） */
  message: string
}

/** 冠军更替（h*）：只记"谁在某代成为全局最优"，不复制计划正文 */
export interface V3HistoryChampion {
  kind: "champion"
  candidateId: string
  generation: number
  /** 更替理由（人读一行，进旧代公开压缩历史） */
  reason: string
}

/** 结构摘要（TH）：200–300 计量词的**公共设计说明** */
export interface V3HistoryThoughtSummary {  kind: "thought-summary"
  candidateId: string
  generation: number
  /** 公共设计说明正文（不是思维链；写入时做词数与词表双重校验） */
  summary: string
}

/**
 * 血缘（**结构化**）：记"这个候选从谁来、怎么来的、变了什么"。
 *
 * 为什么单独一类事件而不是塞进 thought-summary：TH 是 200–300 词的公共设计说明，
 * 血缘是**短事实**（父 ID + 来源 + 2–4 句变动摘要），二者生命周期与校验口径都不同。
 *
 * 纪律：不含目录、不含原始模型输出、不含 V/H 读数（写入时机械校验）。
 */
export interface V3HistoryLineage {
  kind: "lineage"
  candidateId: string
  generation: number
  /** 产物来源 */
  origin: "author" | "crossover" | "mutate" | "metaInject"
  /** 父行为 ID（杂交两个 / 变异一个 / ME = 当时 h*；author 为空） */
  parentBehaviorIds: readonly string[]
  /** 杂交时每个父贡献的模块短标签（可选；人读，不进判据） */
  contributions?: readonly { parentBehaviorId: string; modules: readonly string[] }[]
  /** 变异摘要（2–4 句） */
  mutationSummary?: string
  /** 杂交摘要（2–4 句） */
  crossoverSummary?: string
}

export type V3HistoryEventRecord =
  | V3HistoryEvaluation
  | V3HistoryError
  | V3HistoryChampion
  | V3HistoryThoughtSummary
  | V3HistoryLineage

/** 已入账事件（带单调序号） */
export type V3HistoryEvent = V3HistoryEventRecord & { readonly seq: number }

/** 共享历史（只追加） */
export interface V3HistoryV1 {
  schema: typeof V3_HISTORY_SCHEMA
  events: readonly V3HistoryEvent[]
  /**
   * 只追加水位：`events[0..sealedThrough)` 已冻结，任何"改写前缀"的尝试都必须被否决。
   * 每次 `appendV3History` 都会把它推到新长度（历史只能变长、不能变内容）。
   */
  sealedThrough: number
}

/** 空历史 */
export function emptyV3History(): V3HistoryV1 {
  return { schema: V3_HISTORY_SCHEMA, events: [], sealedThrough: 0 }
}

/**
 * 事件 → 稳定指纹（去重与审计用）。
 *
 * **必须剔除 `seq`**：指纹的用途是"这条事实是否已入账"，而 `seq` 是入账后才分配的序号。
 * 若把 `seq` 算进指纹，同一条事实第二次提交时指纹会变，去重完全失效（会把同一事件记两遍）。
 */
export function historyEventKeyOf(event: V3HistoryEventRecord): string {
  const { seq: _ignored, ...body } = event as V3HistoryEventRecord & { seq?: number }
  return createHash("sha256")
    .update(JSON.stringify(body), "utf8")
    .digest("hex")
    .slice(0, 16)
}

const FORBIDDEN_POOL_TOKENS: readonly RegExp[] = [
  /\bheldout\b/i,
  /\bH_\d+\b/,
  /\brating\b/i,
  /\bV_\d+\b/,
]

/** 文本里是否出现 V/H 口径的痕迹（ERR/TH 的机械检查；命中即拒） */
export function forbiddenPoolTokenOf(text: string): string | undefined {
  return FORBIDDEN_POOL_TOKENS.find((pattern) => pattern.test(text))?.source
}

/**
 * 校验单条事件（纯函数；返回错误列表，空 = 合法）。
 *
 * 判据：
 * - `evaluated`：`pool` 必须是字面量 `"evidence"`（类型层已限，运行时再查一次防 JSON 走私）；
 *   `poolId` 若给出，必须是 `E<数字>` 形态（证据池命名）；score ∈ [0,1]；games ≥ 2 偶数。
 * - `error`：静态记录，`stage`/`code` 非空；`message` 不得含 V/H 池痕迹。
 * - `champion`：`candidateId` 非空、`reason` 非空。
 * - `thought-summary`：计量词 ∈ [200, 300]；不得命中思维链词表；不得含 V/H 痕迹。
 */
export function validateV3HistoryEvent(event: V3HistoryEventRecord): string[] {
  const errors: string[] = []
  switch (event.kind) {
    case "evaluated": {
      if ((event as { pool?: unknown }).pool !== "evidence") {
        errors.push(`evaluated.pool 必须是 "evidence"（实为 ${JSON.stringify((event as { pool?: unknown }).pool)}）：V/H 不进共享历史`)
      }
      if (event.poolId !== undefined && !/^E\d+$/.test(event.poolId)) {
        errors.push(`evaluated.poolId=${JSON.stringify(event.poolId)} 不是证据池命名（须形如 E1）——V/H 不进共享历史`)
      }
      if (typeof event.score !== "number" || !Number.isFinite(event.score) || event.score < 0 || event.score > 1) {
        errors.push(`evaluated.score 必须在 [0,1]（实为 ${JSON.stringify(event.score)}）`)
      }
      if (!Number.isSafeInteger(event.games) || event.games < 2 || event.games % 2 !== 0) {
        errors.push(`evaluated.games 必须是 ≥2 的偶数（两座一对；实为 ${JSON.stringify(event.games)}）`)
      }
      if (event.candidateId.trim() === "") errors.push("evaluated.candidateId 不能为空")
      for (const [field, val] of [["routeSignature", event.routeSignature], ["mechanismSummary", event.mechanismSummary]] as const) {
        if (val === undefined) continue
        if (typeof val !== "string" || val.trim() === "") {
          errors.push(`evaluated.${field} 给出时必须是非空字符串`)
          continue
        }
        const forbidden = forbiddenPoolTokenOf(val)
        if (forbidden !== undefined) errors.push(`evaluated.${field} 含 V/H 池痕迹（命中 ${forbidden}）`)
        const marker = rawThoughtMarkerOf(val)
        if (marker !== undefined) errors.push(`evaluated.${field} 命中思维链标记 ${marker}`)
        if (lineagePathTokenOf(val) !== undefined) errors.push(`evaluated.${field} 不得包含目录/路径`)
      }
      break
    }
    case "error": {
      if (event.stage.trim() === "") errors.push("error.stage 不能为空")
      if (event.code.trim() === "") errors.push("error.code 不能为空")
      const forbidden = forbiddenPoolTokenOf(event.message)
      if (forbidden !== undefined) {
        errors.push(`error.message 含 V/H 池痕迹（命中 ${forbidden}）：ERR 是静态记录，不得携带评级/封存读数`)
      }
      break
    }
    case "champion": {
      if (event.candidateId.trim() === "") errors.push("champion.candidateId 不能为空")
      if (event.reason.trim() === "") errors.push("champion.reason 不能为空")
      break
    }
    case "lineage": {
      if (event.candidateId.trim() === "") errors.push("lineage.candidateId 不能为空")
      const allowedOrigins = ["author", "crossover", "mutate", "metaInject"]
      if (!allowedOrigins.includes(event.origin)) errors.push("lineage.origin 必须是 " + allowedOrigins.join(" / ") + " 之一")
      const parentCount = event.parentBehaviorIds.length
      if (event.origin === "author" && parentCount !== 0) errors.push("lineage(author) 不应有父候选")
      if (event.origin === "crossover" && parentCount !== 2) errors.push("lineage(crossover) 必须恰好 2 个父候选")
      if ((event.origin === "mutate" || event.origin === "metaInject") && (parentCount < 1 || parentCount > 2)) {
        errors.push("lineage(" + event.origin + ") 必须有 1–2 个父候选")
      }
      for (const parentId of event.parentBehaviorIds) {
        if (typeof parentId !== "string" || parentId.trim() === "") errors.push("lineage.parentBehaviorIds 不能含空 id")
      }
      if (event.contributions !== undefined) {
        for (const entry of event.contributions) {
          if (!event.parentBehaviorIds.includes(entry.parentBehaviorId)) {
            errors.push("lineage.contributions 引用了不在 parentBehaviorIds 里的父候选：" + entry.parentBehaviorId)
          }
          for (const module of entry.modules) {
            if (typeof module !== "string" || module.trim() === "") errors.push("lineage.contributions.modules 不能含空标签")
          }
        }
      }
      // 摘要：2–4 句、无 V/H 痕迹、无思维链标记、不含目录形态
      for (const [field, text] of [["mutationSummary", event.mutationSummary], ["crossoverSummary", event.crossoverSummary]] as const) {
        if (text === undefined) continue
        const sentences = Math.max(1, text.match(/[.!?。！？]+/g)?.length ?? 0)
        if (sentences < 2 || sentences > 4) errors.push("lineage." + field + " 必须是 2–4 句（实为 " + sentences + " 句）")
        const marker = rawThoughtMarkerOf(text)
        if (marker !== undefined) errors.push("lineage." + field + " 命中思维链标记 " + marker)
        const forbidden = forbiddenPoolTokenOf(text)
        if (forbidden !== undefined) errors.push("lineage." + field + " 含 V/H 池痕迹（命中 " + forbidden + "）")
        if (lineagePathTokenOf(text) !== undefined) errors.push("lineage." + field + " 不得包含目录/路径")
      }
      break
    }
    case "thought-summary": {
      const words = measureWordsOf(event.summary)
      if (words < V3_THOUGHT_SUMMARY_MIN_WORDS || words > V3_THOUGHT_SUMMARY_MAX_WORDS) {
        errors.push(
          `thought-summary 的计量词 = ${Math.round(words * 10) / 10}，必须落在 `
            + `${V3_THOUGHT_SUMMARY_MIN_WORDS}–${V3_THOUGHT_SUMMARY_MAX_WORDS} 之间`
            + "（TH 是公共设计说明，不是越短越安全的摘录）",
        )
      }
      const marker = rawThoughtMarkerOf(event.summary)
      if (marker !== undefined) {
        errors.push(`thought-summary 命中思维链标记 ${marker}：TH 只收公共设计说明，拒收原始推理过程`)
      }
      const forbidden = forbiddenPoolTokenOf(event.summary)
      if (forbidden !== undefined) {
        errors.push(`thought-summary 含 V/H 池痕迹（命中 ${forbidden}）：TH 不得引用评级/封存读数`)
      }
      break
    }
    default: {
      errors.push(`未知事件 kind：${JSON.stringify((event as { kind?: unknown }).kind)}`)
    }
  }
  return errors
}

/** 目录形态而非任意斜杠：证据比例（如 reader 0/458）不是路径。 */
export function lineagePathTokenOf(text: string): string | undefined {
  const windowsDrive = /[A-Za-z]:[\\/]/.exec(text)
  if (windowsDrive !== null) return windowsDrive[0]
  const unc = /\\\\[^\s]+/.exec(text)
  if (unc !== null) return unc[0]
  const absolute = /(?:^|[\s("'`=])\/[^\s]+/.exec(text)
  if (absolute !== null) return absolute[0]
  const relative = /(?:^|[\s("'`=])(?:\.{1,2}[\\/][^\s]*|[^\s/\\]*[A-Za-z][^\s/\\]*\\[^\s]+|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){2,}|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.(?:json|jsonl|ts|js|mjs|cjs|md|txt|log|csv|py|yaml|yml)\b|(?:output|packages|src|scripts|runs|candidates|plans|tmp|budget)\/[^\s]+)/.exec(text)
  return relative?.[0]
}

/**
 * 追加一条事件（**只追加**：返回新历史，旧对象不变）。
 *
 * fail closed：事件不合法 / 历史结构被破坏 / 事件指纹重复（同一事件重复入账）都拒绝。
 */
export function appendV3History(history: V3HistoryV1, event: V3HistoryEventRecord): V3HistoryV1 {
  const structureErrors = validateV3History(history)
  if (structureErrors.length > 0) {
    throw new Error(`历史结构不合法，拒绝追加：\n${structureErrors.map((e) => `  - ${e}`).join("\n")}`)
  }
  const eventErrors = validateV3HistoryEvent(event)
  if (eventErrors.length > 0) {
    throw new Error(`事件不合法，拒绝入账：\n${eventErrors.map((e) => `  - ${e}`).join("\n")}`)
  }
  const key = historyEventKeyOf(event)
  if (history.events.some((existing) => historyEventKeyOf(existing) === key)) {
    throw new Error(`事件已入账（指纹 ${key}）：历史只追加，不重复记录同一事件`)
  }
  const next: V3HistoryEvent = { ...event, seq: history.events.length + 1 }
  return {
    schema: V3_HISTORY_SCHEMA,
    events: [...history.events, next],
    sealedThrough: history.events.length + 1,
  }
}

/** 校验历史整体结构（空数组 = 合法） */
export function validateV3History(history: V3HistoryV1): string[] {
  const errors: string[] = []
  if (history.schema !== V3_HISTORY_SCHEMA) {
    errors.push(`schema 必须是 ${JSON.stringify(V3_HISTORY_SCHEMA)}（实为 ${JSON.stringify(history.schema)}）`)
  }
  if (!Number.isSafeInteger(history.sealedThrough) || history.sealedThrough < 0) {
    errors.push(`sealedThrough 必须是非负整数（实为 ${JSON.stringify(history.sealedThrough)}）`)
  } else if (history.sealedThrough > history.events.length) {
    errors.push(`sealedThrough=${history.sealedThrough} 超过事件数 ${history.events.length}（水位不能越过账本）`)
  }
  history.events.forEach((event, index) => {
    if (event.seq !== index + 1) {
      errors.push(`events[${index}].seq=${event.seq}，必须等于 ${index + 1}（序号严格递增、只追加）`)
    }
    for (const error of validateV3HistoryEvent(event)) errors.push(`events[${index}]: ${error}`)
  })
  return errors
}

/** 当前冠军 `h*`（最后一条 champion 事件）；没有 ⇒ null */
export function championOf(history: V3HistoryV1): string | null {
  for (let i = history.events.length - 1; i >= 0; i--) {
    const event = history.events[i]!
    if (event.kind === "champion") return event.candidateId
  }
  return null
}

/** 某候选的全部评测记录（F），按代次升序 */
export function evaluationsOf(history: V3HistoryV1, candidateId: string): V3HistoryEvaluation[] {
  return history.events.filter(
    (event): event is V3HistoryEvent & V3HistoryEvaluation =>
      event.kind === "evaluated" && event.candidateId === candidateId,
  )
}

/** 模型输入的裁剪结果 */
export interface V3ModelHistorySection {
  /** 可直接拼进提示词的历史段（已按纪律裁剪） */
  section: string
  /** 被**排除**的内容及原因（审计用；绝不进提示词） */
  withheld: readonly string[]
  /** 当代 E 明细条数 */
  currentGenerationRecords: number
  /** 旧代公开压缩历史条数 */
  previousGenerationRecords: number
}

export interface V3ModelHistoryInput {
  history: V3HistoryV1
  /** 当代代次：只给这一代的**明细**（E 口径） */
  generation: number
  /** 旧代保留多少代（缺省 2；更早的只留冠军更替一行） */
  keepPreviousGenerations?: number
  /** Opt-in：为 `MetaInsight` 附带通用机制摘要并保留旧代异构路线代表（缺省 false，输出逐字节不变）。 */
  includeMechanismTelemetry?: boolean
}

/**
 * 把共享历史裁成**模型可读**的一段（纯函数）。
 *
 * 裁剪规则（每一条都对应提案里的一条纪律）：
 * - **当代**：只给 `generation === input.generation` 且 `pool === "evidence"` 的评测明细；
 * - **旧代**：只给**公开压缩历史**——冠军更替 + TH 摘要 + 错误码，且只保留最近
 *   `keepPreviousGenerations` 代；更早的代次压成一行冠军更替；
 * - **禁 V/H**：任何 `pool !== "evidence"` 的记录都不进段（类型层已限，这里再兜一次）；
 * - **拒 raw thoughts**：TH 已在校验期拦截；这里再扫一遍，命中即整条排除并记入 `withheld`。
 *
 * 注意：本函数**不读文件、不调模型**，只做纯文本裁剪；`withheld` 是给人看的审计面。
 */
export function historyForModel(input: V3ModelHistoryInput): V3ModelHistorySection {
  const structureErrors = validateV3History(input.history)
  if (structureErrors.length > 0) {
    throw new Error(`历史结构不合法，拒绝给模型：\n${structureErrors.map((e) => `  - ${e}`).join("\n")}`)
  }
  const keepPrevious = Math.max(0, input.keepPreviousGenerations ?? 2)
  const includeMech = input.includeMechanismTelemetry === true
  const withheld: string[] = []
  const lines: string[] = []

  const mechSuffixOf = (event: V3HistoryEvaluation): string => {
    if (!includeMech) return ""
    const bits: string[] = []
    if (event.routeSignature !== undefined) bits.push(`route=${event.routeSignature}`)
    if (event.mechanismSummary !== undefined) bits.push(`mech=${event.mechanismSummary}`)
    return bits.length > 0 ? ` ${bits.join(" ")}` : ""
  }

  const current = input.history.events.filter(
    (event) => event.generation === input.generation,
  )
  const evaluateLines: string[] = []
  for (const event of current) {
    if (event.kind === "evaluated") {
      if (event.pool !== "evidence") {
        withheld.push(`evaluated(${event.candidateId}, g${event.generation})：非证据池口径`)
        continue
      }
      const metrics = event.metrics !== undefined
        ? ` metrics={${Object.entries(event.metrics).map(([k, v]) => `${k}=${v}`).join(", ")}}`
        : ""
      evaluateLines.push(
        `- ${event.candidateId} g${event.generation} ${event.phase}: score=${event.score.toFixed(4)} games=${event.games}${metrics}${mechSuffixOf(event)}`,
      )
    } else if (event.kind === "error") {
      // Raw subprocess messages can contain host paths or provider diagnostics. Keep those on disk.
      evaluateLines.push(`- ERR g${event.generation} ${event.stage}/${event.code}`)
    }
  }
  if (evaluateLines.length > 0) {
    lines.push(`## Current generation (g${input.generation}) evidence-pool readings`, "", ...evaluateLines, "")
  }

  // 旧代：只取公开压缩历史（champion + TH + error code；includeMechanismTelemetry 时另保留异构路线代表）
  const cutoff = input.generation - keepPrevious
  const older = input.history.events.filter((event) => event.generation < input.generation)
  const compressed: string[] = []
  const olderCompressed = new Map<number, string>()
  const olderRouteReps = new Map<number, Map<string, V3HistoryEvent & V3HistoryEvaluation>>()
  for (const event of older) {
    if (event.generation < cutoff) {
      if (event.kind === "champion" && !olderCompressed.has(event.generation)) {
        olderCompressed.set(event.generation, `- g${event.generation} champion → ${event.candidateId} (${event.reason})`)
      } else if (
        includeMech
        && event.kind === "evaluated"
        && event.pool === "evidence"
        && event.phase === "confirm"
        && event.routeSignature !== undefined
      ) {
        const byRoute = olderRouteReps.get(event.generation) ?? new Map<string, V3HistoryEvent & V3HistoryEvaluation>()
        const prev = byRoute.get(event.routeSignature)
        if (!prev || event.score > prev.score) byRoute.set(event.routeSignature, event)
        olderRouteReps.set(event.generation, byRoute)
      }
      continue
    }
    if (event.kind === "champion") {
      compressed.push(`- g${event.generation} champion → ${event.candidateId}: ${event.reason}`)
    } else if (event.kind === "lineage") {
      const modules = (event.contributions ?? []).map(c => `${c.parentBehaviorId}: ${c.modules.filter(m => /^[\w.:-]{1,96}$/.test(m)).join(",")}`).join("; ")
      compressed.push(`- g${event.generation} ${event.origin}(${event.candidateId}) parents=${event.parentBehaviorIds.join(",")} ${modules} ${event.mutationSummary ?? event.crossoverSummary ?? ""}`.trimEnd())
    } else if (event.kind === "evaluated" && event.pool === "evidence" && event.phase === "confirm") {
      compressed.push(`- g${event.generation} F(${event.candidateId}): score=${event.score.toFixed(4)} games=${event.games} ${Object.entries(event.metrics ?? {}).map(([k, v]) => `${k}=${v}`).join(", ")}${mechSuffixOf(event)}`)
    } else if (event.kind === "thought-summary") {
      const marker = rawThoughtMarkerOf(event.summary)
      if (marker !== undefined) {
        withheld.push(`thought-summary(${event.candidateId}, g${event.generation})：命中思维链标记 ${marker}`)
        continue
      }
      compressed.push(`- g${event.generation} TH(${event.candidateId}): ${event.summary.trim()}`)
    } else if (event.kind === "error") {
      compressed.push(`- g${event.generation} ERR ${event.stage}/${event.code}`)
    } else if (event.kind === "evaluated" && event.pool !== "evidence") {
      withheld.push(`evaluated(${event.candidateId}, g${event.generation})：非证据池口径`)
    }
  }
  const olderGens = new Set<number>([...olderCompressed.keys(), ...olderRouteReps.keys()])
  const compressedOlder: string[] = []
  for (const gen of [...olderGens].sort((a, b) => a - b)) {
    const champLine = olderCompressed.get(gen)
    if (champLine) compressedOlder.push(champLine)
    const reps = olderRouteReps.get(gen)
    if (reps) {
      for (const [route, rep] of [...reps.entries()].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))) {
        compressedOlder.push(`- g${gen} route-rep(${rep.candidateId}): score=${rep.score.toFixed(4)} games=${rep.games} route=${route}${rep.mechanismSummary ? ` mech=${rep.mechanismSummary}` : ""}`)
      }
    }
  }
  if (compressed.length > 0 || compressedOlder.length > 0) {
    lines.push("## Earlier generations (public compressed history)", "", ...compressedOlder, ...compressed, "")
  }

  return {
    section: lines.join("\n"),
    withheld,
    currentGenerationRecords: evaluateLines.length,
    previousGenerationRecords: compressed.length + compressedOlder.length,
  }
}
