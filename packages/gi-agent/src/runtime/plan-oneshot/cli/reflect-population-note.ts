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
 * WP3 mutation 面的 **reflect 侧支持**（`plan:reflect --population-mutation-note` 专用；
 * 只有 reflect CLI 及其测试引用本文件）。
 *
 * 与 author 侧的 `population-author-note.ts` 同构，但**旁档形状不同**：这里落的是
 * `evolution/v3-population-actors.ts#runMutate` 的读取契约
 * （`population.mutation.json` = `{ summary, mutationSummary, mechanism }`），不是 author 的
 * `V3PopulationAuthorNoteV1`（那边的旁档带 version / measuredWords / planId / createdAt）。
 * 为什么不并成一份：两条路的**消费者不同**（author 旁档由 author 适配器验收并带 planId 绑定；
 * mutation 旁档由演员在起子进程之后按三个键读），把两种 schema 塞进一个文件只会让两侧互相
 * 迁就，最终谁都不敢改字段。
 *
 * 三条纪律（与演员侧同一套，这里落在 CLI 侧）：
 *
 * 1. **自述只来自模型**：`summary` 200–300 计量词、`mutationSummary` 2–4 句，两者都必须过
 *    「非思维链」机械词表与「无 V/H 池痕迹」检查；不达标 ⇒ 该 final 打回重来，
 *    **绝不**由代码代写、补写、截断，也不从早期草稿里捡一份凑数；
 * 2. **只认被采纳的 final**：draft 带什么都不看；旁档只在 `final` 通过全部既有校验、
 *    且落盘闸判定 `terminatedBy === "final"` 之后写（salvage / 轮次耗尽的产物**不写**——
 *    那两类的产物本来就不该被下游当成一次正式变异）；
 * 3. **不复用旧产物**：目标旁档已存在 ⇒ 启动即拒绝（`wx` 落盘 + 启动预检，双保险）。
 *
 * 计量词口径与思维链词表不在这里另立一套：直接复用 `evolution/v3-population-history.ts`
 * 的 `measureWordsOf` / `rawThoughtMarkerOf` / `forbiddenPoolTokenOf` 与 200–300 上下限
 * （TH 进共享历史的判据与这里**同源**，避免「历史收、mutation 不收」的分裂）。
 *
 * 机制指纹同理走 `evolution/v3-population-selection.ts#mechanismSummaryOf` 的 `summaryLine`
 * ——演员侧 `v3PopulationMechanismOf` 就是这一个来源；本文件不另算一套，否则会出现
 * 「演员认为机制不一致、报文认为一致」的分裂。
 */

import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import type { GamePlanV1 } from "../game-plan-v1.js"
import {
  forbiddenPoolTokenOf,
  measureWordsOf,
  rawThoughtMarkerOf,
  V3_THOUGHT_SUMMARY_MAX_WORDS,
  V3_THOUGHT_SUMMARY_MIN_WORDS,
} from "../evolution/v3-population-history.js"
import { mechanismSummaryOf } from "../evolution/v3-population-selection.js"

/**
 * mutation 面在**调用方没给 `--turns`** 时的最小轮次预算。
 *
 * 为什么需要它：`v3-population-actors.ts#runMutate` 的 argv 是既成合同（`--patch` +
 * `--evolution-v3` + 本旁档，**不携带 `--turns`**），而 `--patch` 在 reflect 侧要求
 * `--turns ≥ 2`（patch 协议只在 agentic harness 里可达）。一次 mutation 的最小路径是
 * 「提交 patch（或 draft）→ final」，被自述闸打回时还要多一轮 ⇒ 4 轮 = 首发 + 2 次打回 + final。
 *
 * 只在 `--turns` **缺省**时生效：显式给了 `--turns` 就按调用方的预算来（给了 `--turns 1`
 * 仍按既有 `--patch` 判据启动拦截，不做静默放宽）。
 */
export const V3_MUTATION_DEFAULT_TURNS = 4

/** `mutationSummary` 的最少字符数（与演员侧 `v3MutationSummaryIssues` 同口径） */
const MUTATION_SUMMARY_MIN_CHARS = 20

/** 句末标点（中英文都算，排除标识符/小数/版本号内的点号；与演员侧 `countSentences` 同一正则） */
const SENTENCE_TERMINATORS = /(?:\.(?![A-Za-z0-9_])|[!?。！？])+/g

/**
 * 句数口径 —— **与 `evolution/v3-population-actors.ts#countSentences` 逐字一致**。
 *
 * 为什么复刻而不是 import：演员模块会拖进 `v3-budget` / `v3-actors` / `cli/reflect-portfolio`
 * （子进程与落盘实现），而本文件是 reflect CLI 的**启动路径依赖**；为了一个 5 行的纯函数让
 * 启动图里多一条 cli → evolution → cli 的回边不值得。两侧同口径由单测钉住
 * （`reflect-population-note.test.ts` 直接与演员侧的 `countSentences` 对拍）。
 */
export function countSentencesOf(text: string): number {
  const trimmed = text.trim()
  if (trimmed.length === 0) return 0
  const terminators = trimmed.match(SENTENCE_TERMINATORS)
  const count = terminators === null ? 0 : terminators.length
  // 没有任何句末标点 ⇒ 视为 1 句（"半句话"不是摘要）
  return Math.max(1, count)
}

/** 计量词读数（保留一位小数，只用于报错文案；判据本身用未四舍五入的原值） */
function measuredWordsOf(text: string): string {
  return String(Math.round(measureWordsOf(text) * 10) / 10)
}

/**
 * mutation 自述的**唯一判据**（final 采纳闸与落盘前复核都走它）。
 *
 * 拒绝面：
 * - `summary` 缺失/空串/非字符串；计量词不在 [200, 300]；命中思维链标记；含 V/H 池痕迹；
 * - `mutationSummary` 缺失/少于 20 字符；句数不在 [2, 4]；命中思维链标记；含 V/H 池痕迹。
 *
 * 后两条（CoT / V-H）比演员侧更严：演员只看长度与句数，而这两段文本会进共享历史
 * （proposal §「LLM Mutation 单亲机制级变异」要求 `mutationSummary` 记入共享历史），
 * 所以在此先拒，别等它污染历史。
 *
 * 返回中文句子（与 author 侧 `populationThoughtSummaryIssues` 同一措辞家族：这两段都是
 * 模型自述，回注给模型时会连同样例一起读）。
 */
export function populationMutationNoteIssues(fields: {
  readonly summary?: unknown
  readonly mutationSummary?: unknown
}): string[] {
  const issues: string[] = []

  const summary = fields.summary
  if (typeof summary !== "string" || summary.trim().length === 0) {
    issues.push("summary（公共设计说明）缺失：mutation 的 final 必须自带一段可公开复用的设计说明，不接受空串或非字符串")
  } else {
    const words = measureWordsOf(summary)
    if (words < V3_THOUGHT_SUMMARY_MIN_WORDS || words > V3_THOUGHT_SUMMARY_MAX_WORDS) {
      issues.push(
        `summary 计量词 = ${measuredWordsOf(summary)}，必须落在 `
          + `${V3_THOUGHT_SUMMARY_MIN_WORDS}–${V3_THOUGHT_SUMMARY_MAX_WORDS} 之间`
          + "（口径 = measureWordsOf：ASCII 词数 + 中文字符数 ÷ 2.65）",
      )
    }
    const marker = rawThoughtMarkerOf(summary)
    if (marker !== undefined) {
      issues.push(`summary 命中思维链标记 ${marker}：只收公共设计说明，拒收原始推理过程（CoT）`)
    }
    const forbidden = forbiddenPoolTokenOf(summary)
    if (forbidden !== undefined) {
      issues.push(`summary 含 V/H 池痕迹（命中 ${forbidden}）：公共说明不得引用评级/封存读数`)
    }
  }

  const mutationSummary = fields.mutationSummary
  if (typeof mutationSummary !== "string" || mutationSummary.trim().length < MUTATION_SUMMARY_MIN_CHARS) {
    issues.push(
      `mutationSummary 必须是模型给出的完整句子（至少 ${MUTATION_SUMMARY_MIN_CHARS} 字符）：`
        + "2–4 句说清这次变异改了什么、为什么这么改",
    )
  } else {
    const sentences = countSentencesOf(mutationSummary)
    if (sentences < 2 || sentences > 4) {
      issues.push(`mutationSummary 必须是 2–4 句（实为 ${sentences} 句）`)
    }
    const marker = rawThoughtMarkerOf(mutationSummary)
    if (marker !== undefined) {
      issues.push(`mutationSummary 命中思维链标记 ${marker}：变异自述是公开说明，不是推理过程`)
    }
    const forbidden = forbiddenPoolTokenOf(mutationSummary)
    if (forbidden !== undefined) {
      issues.push(`mutationSummary 含 V/H 池痕迹（命中 ${forbidden}）：自述不得引用评级/封存读数`)
    }
  }

  return issues
}

/** final 提交里抽出的自述（两端都已过 `populationMutationNoteIssues`） */
export interface AcceptedPopulationMutationNote {
  readonly summary: string
  readonly mutationSummary: string
}

/**
 * 从一次 final 提交里抽自述。
 *
 * 取值面（**只有这两处**，且都不从读数/argv 反推）：
 * - `payload.summary`：`final.result.summary`（agent-loop 把 `result` 原样交给 check）；
 * - 命令顶层 `thoughtSummary`：agent-loop 白名单透传的第四参数（author 侧的既有形态）。
 *
 * 两条同时出现且不同 ⇒ 拒（一次 final 只能声明一份公共设计说明，否则旁档该记哪份就说不清）；
 * `mutationSummary` 只从 `payload.mutationSummary` 取——agent-loop 不把命令顶层的未知键透传
 * 给 check，写在那里会被静默丢掉，故落到 result 里才是可达的。
 *
 * `payload` 为 null（patch 模式的完全裸 final）⇒ 返回缺失问题，逼模型补一次带自述的 final：
 * 裸 final 没有地方承载自述，而 mutation 的旁档不能凭空生成。
 */
export function extractPopulationMutationNote(
  payload: unknown,
  thoughtSummary?: unknown,
): { ok: true; note: AcceptedPopulationMutationNote } | { ok: false; issues: string[] } {
  const result = payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null
  const fromResult = result?.summary
  const fromCommand = thoughtSummary

  const issues: string[] = []
  if (fromResult !== undefined && fromCommand !== undefined && fromResult !== fromCommand) {
    issues.push(
      "result.summary 与命令顶层 thoughtSummary 同时出现且内容不一致："
        + "一次 final 只能声明一份公共设计说明，请删掉其中一个后重发",
    )
  }
  const summary = fromResult !== undefined ? fromResult : fromCommand
  const mutationSummary = result?.mutationSummary
  issues.push(...populationMutationNoteIssues({ summary, mutationSummary }))
  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    note: { summary: summary as string, mutationSummary: mutationSummary as string },
  }
}

/** 旁档的键集（**与演员侧读取的三个键一一对应**；多一个键都算形状漂移） */
export const V3_POPULATION_MUTATION_NOTE_KEYS = ["summary", "mutationSummary", "mechanism"] as const

export interface PopulationMutationNoteBuildInput {
  readonly summary: string
  readonly mutationSummary: string
  /** 机制指纹（`mechanismSummaryOf(plan).summaryLine`；从**实树**算，不从自述反推） */
  readonly mechanism?: string
}

/** 构造 mutation 旁档（`wx` 落盘的正文；键序固定 = summary → mutationSummary → mechanism） */
export function buildPopulationMutationNote(input: PopulationMutationNoteBuildInput): Record<string, unknown> {
  const note: Record<string, unknown> = {
    summary: input.summary,
    mutationSummary: input.mutationSummary,
  }
  if (input.mechanism !== undefined && input.mechanism.length > 0) note.mechanism = input.mechanism
  return note
}

export interface WritePopulationMutationNoteInput {
  /** `--population-mutation-note` 的目标路径（调用方已 resolve） */
  readonly notePath: string
  readonly summary: string
  readonly mutationSummary: string
  /** 被采纳的最终树（portfolio 模式 = general 层；机制指纹从这棵实体算） */
  readonly plan: unknown
}

/**
 * 落 mutation 旁档（**`wx`：目标已存在就失败，绝不覆盖**）。
 *
 * 写之前用 `populationMutationNoteIssues` **再校验一遍**：final 采纳闸已经查过，但采纳与落盘
 * 之间还隔着 `finalGate` / 兜底合成 / salvage 标注几步，重查一次才敢说"旁档与采纳稿同真值"。
 * 落地失败（EEXIST / 权限 / 磁盘）一律抛出，由调用方明确上屏——不 catch 成静默成功。
 */
export async function writePopulationMutationNote(input: WritePopulationMutationNoteInput): Promise<void> {
  const issues = populationMutationNoteIssues(input)
  if (issues.length > 0) {
    throw new Error(`mutation 旁档的自述不达标（拒绝落盘）：${issues.join("；")}`)
  }
  const note = buildPopulationMutationNote({
    summary: input.summary,
    mutationSummary: input.mutationSummary,
    mechanism: mechanismSummaryOf(input.plan as GamePlanV1).summaryLine,
  })
  await mkdir(dirname(input.notePath), { recursive: true })
  await writeFile(input.notePath, `${JSON.stringify(note, null, 2)}\n`, { encoding: "utf-8", flag: "wx" })
}

/** `--population-mutation-note` 的路径解析（空值 / 误把下一条旗标当路径 ⇒ 抛错，由 CLI 上屏） */
export function parsePopulationMutationNotePath(raw: string | undefined): string {
  if (raw === undefined || raw.trim().length === 0 || raw.startsWith("--")) {
    throw new Error(
      "--population-mutation-note 需要文件路径参数"
        + "（例如 --population-mutation-note <out>/population.mutation.json）",
    )
  }
  return resolve(raw)
}

/** 启动预检：目标旁档已存在 ⇒ 拒绝（不复用旧产物；与 `wx` 落盘构成双保险） */
export function assertPopulationMutationNoteAbsent(notePath: string): void {
  if (existsSync(notePath)) {
    throw new Error(
      `--population-mutation-note 的目标已存在（${notePath}）：本 CLI 不覆盖、也不采信别处预先写好的旁档。`
        + "mutation 的产物目录必须是本 run 独占的新目录（演员侧会先 reserve 一个不存在的 outDir）",
    )
  }
}

// ── 提示词段（纯函数；只有旗标在场才拼，缺省路径逐字节不变）────────────────────

/**
 * mutation 自述要求段：**只在 `--population-mutation-note` 在场时拼到系统提示词末尾**。
 *
 * 与 author 侧 `formatPopulationThoughtSummarySection` 的分工：那段只要求顶层
 * `thoughtSummary`（author 的 final 形态是 `{"action":"final","plan":{...}}`），
 * 而 mutation 面跑的是 **patch 协议**——final 常常是 "什么都不带、以累计 patch 为产出" 的
 * 裸 final，`result` 才是它唯一能承载文本的地方，因此这里把两段都指明写在 `result` 里。
 *
 * 不写进 `prompts/*.md`：那些模板有 sha 基线，且旧臂（不传本旗标）必须**逐字节不变**。
 */
export function formatPopulationMutationSection(notePath: string): string {
  return `# Mutation self-report (accepted final only)

This run is a **single-parent mutation** of an accepted General tree, and the mutation face has one extra
obligation: the accepted final must say, in public, what the mutated tree is and what this mutation changed.

Your **final** command must carry two strings inside \`result\` (a completely bare \`{"action":"final"}\` has
nowhere to put them and will be sent back):

\`\`\`json
{"action":"final","result":{"predictionPostmortem":"...","summary":"...","mutationSummary":"...","ruleVerdicts":[...]}}
\`\`\`

- \`summary\` — the **public design note** of the mutated tree: 200–300 measured words (ASCII words + CJK
  characters ÷ 2.65). Explain the tree to a reader who has never seen any evaluation run: what it does now,
  why this opening and these intents, which trade-off it accepts, and when it loses. It is **not** reasoning:
  no step-by-step thinking, no \`<thinking>\` tags, no "let me think", and no evaluation vocabulary
  (heldout / rating pools, \`V_<n>\` / \`H_<n>\`).
- \`mutationSummary\` — 2–4 sentences on **what this mutation actually changed** (structure first: opening /
  intent / edge / rule thresholds), why that follows from the evidence you were given, and what it should
  move. It is not a second copy of \`summary\`.

Drafts do not need either field; only the accepted final's note is kept, and a note that appears only in an
early draft does not count. Missing, too short, too long, raw-reasoning, evaluation-flavoured, or
wrong-sentence-count notes are rejected and the final is sent back.

The accepted note is written to: ${notePath}`
}

/**
 * 系统提示词装配：`buildSystem` 是基础提示词；`--population-mutation-note` 在场时把 mutation
 * 自述段拼到**末尾**，否则原样返回（逐字节不变，旧臂不受影响）。
 *
 * 这是**唯一开关点**。抽成纯函数是为了让两个分支都能被数据驱动地钉住（见
 * `reflect-population-note.test.ts`）；生产入口 `run-plan-reflect.ts` 只负责把这个返回值
 * 同时喂给 prompt 落盘与 harness 的 `system`（沙盒臂只在它之后再追加沙盒段）。
 */
export function composePopulationMutationSystem(buildSystem: string, notePath: string | undefined): string {
  return notePath === undefined ? buildSystem : `${buildSystem}\n\n${formatPopulationMutationSection(notePath)}`
}
