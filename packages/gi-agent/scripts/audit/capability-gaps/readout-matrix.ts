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
 * 排查线三 C1–C3：proto `Action` 各分支字段的「字段 × 四段」矩阵。
 *
 * 四段的机械定义（本脚本唯一的判定口径，改口径必须同步改本注释与 FINDINGS-line3）：
 * - 写：`action-match.ts` 的 `summarizeAction` 是否把该 proto 字段落进 `chosen`；
 * - 渲染：`cli/evidence-extract.ts` 的 `formatChosen` 是否把它印进决策行；
 * - 比对：`evaluation/plan-eval/eval-game.ts` 的 `chosenEqualsEngine` 是否参与比对
 *   （段名点名的就是这一个函数；`eval-game-nn.ts` 的同名字段读取归入「消费」）；
 * - 消费：其它以字段粒度读取 `chosen` 的下游代码（回放计数、零收益/晚打统计、
 *   nn 臂报告点、开局结果导出）。
 *
 * 每一格都必须是「探针找到 file:line」或「探针在指定文件里找不到，判定为无」，
 * 不接受凭读代码臆断：无的位置必须给出支撑行（该文件里能证明"没读这个字段"的那一行）。
 *
 * 产物侧：扫 `output/plan-oneshot/**\/plan_trace.json`，等距取样（默认 440 份，下限 200），
 * 另加 2026-10-22 之后的后台料理探针目录全量，统计每个字段在 `chosen` 里出现的次数与
 * 取值样例。取样的第一份出现的路径一并写出，便于人工复核。
 *
 * 运行：pnpm exec gnx scripts/audit/capability-gaps/readout-matrix.ts
 * 参数：--traces=440  --out=output/capability-gap-audit-20261023/line3/readout-matrix.json
 */

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const CORPUS_ROOT = "output/plan-oneshot"
const DEFAULT_OUT = "output/capability-gap-audit-20261023/line3/readout-matrix.json"
/** 提交 2f66fe3b 之后的探针目录：这些对局带 playCard.targetDefIds，必须进取样集 */
const POST_FIX_MARKER = "_benchfood-probe-20261022"
const POST_FIX_LIMIT = 60

type SegmentName = "write" | "render" | "compare" | "consume"

const SEGMENT_LABELS: Record<SegmentName, string> = {
  write: "写",
  render: "渲染",
  compare: "比对",
  consume: "消费",
}

interface PresentProbe {
  file: string
  /** 该字段在该段上的写入/渲染/比对/消费语句片段（取首个包含该片段的行） */
  needle: string
}

interface AbsentProbe {
  file: string
  /** 支撑"该段没读这个字段"的那一行（必须存在，否则判「探针失效」） */
  needle: string
  reason: string
}

interface SegmentSpec {
  present?: PresentProbe
  absent?: AbsentProbe
}

interface FieldSpec {
  protoField: string
  chosenKey: string
  actionCases: readonly string[]
  /** 规则侧对应字段（C2 的"规则能约束"一列，取自 ActionSpecV1） */
  ruleSide: string
  note: string
  segments: Record<SegmentName, SegmentSpec>
}

type SegmentStatus = "有" | "无" | "未测"

interface SegmentResult {
  status: SegmentStatus
  point: string | null
  text: string | null
  reason: string | null
}

interface FieldResult {
  protoField: string
  chosenKey: string
  actionCases: readonly string[]
  ruleSide: string
  note: string
  segments: Record<SegmentName, SegmentResult>
}

const ACTION_MATCH = "src/runtime/plan-oneshot/action-match.ts"
const EVIDENCE = "src/runtime/plan-oneshot/cli/evidence-extract.ts"
const EVAL_GAME = "src/evaluation/plan-eval/eval-game.ts"
const EVAL_GAME_NN = "src/evaluation/plan-eval/eval-game-nn.ts"
const PLAN_REPLAY = "src/runtime/plan-oneshot/plan-replay.ts"
const NOOP_CAST_IO = "src/runtime/plan-oneshot/cli/noop-cast-io.ts"
const LATE_PLAY = "src/runtime/plan-oneshot/late-play.ts"
const ORGANIZE_EXPORT = "src/runtime/plan-oneshot/cli/organize-export.ts"
const CORE_GAME = "../../packages/core/src/game.ts"

/** 渲染/比对/消费三处的"无"支撑行（同一文件里能证明该分支只读别的字段的那一行） */
const RENDER_USE_SKILL_LINE = "case \"useSkill\": return `useSkill ${nameOf(chosen.skillDefId)}"
const COMPARE_USE_SKILL_LINE = "if (engine.actionCase === \"useSkill\") {"
const COMPARE_PLAY_CARD_LINE = "if (engine.actionCase === \"playCard\") {"
const COMPARE_NO_PARAM_LINE = "// declareEnd / elementalTuning 无参数，只比类型"
const REPLAY_SKILL_LINE = "chosen.skillDefId !== undefined ? { skillDefId: chosen.skillDefId }"

const FIELDS: readonly FieldSpec[] = [
  {
    protoField: "playCard.cardDefinitionId",
    chosenKey: "cardDefId",
    actionCases: ["playCard"],
    ruleSide: "then.card_def_id",
    note: "卡牌定义编号。四段齐全（回归样例的一半，另一半是 targetIds）。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "cardDefId: inner.value.cardDefinitionId" } },
      render: { present: { file: EVIDENCE, needle: "playCard ${nameOf(chosen.cardDefId)}" } },
      compare: { present: { file: EVAL_GAME, needle: "chosen.cardDefId !== engine.cardDefId" } },
      consume: { present: { file: PLAN_REPLAY, needle: "chosen.cardDefId !== undefined ? { cardDefId: chosen.cardDefId }" } },
    },
  },
  {
    protoField: "playCard.targetIds",
    chosenKey: "targetDefIds",
    actionCases: ["playCard"],
    ruleSide: "then.target",
    note: "打出卡牌的目标角色（实体 id 经 defIdByEntityId 换算后落 defId）。2026-10-22 提交 2f66fe3b 修复，本轮回归样例：必须四段齐全。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "const targetDefIds = characterDefIdsOf(inner.value.targetIds ?? [], ctx)" } },
      render: { present: { file: EVIDENCE, needle: "return ` →${targetDefIds.join(\",\")}`" } },
      compare: { present: { file: EVAL_GAME, needle: "const chosenTargets = chosen.targetDefIds" } },
      consume: { present: { file: EVAL_GAME_NN, needle: "const chosenTargets = chosen.targetDefIds" } },
    },
  },
  {
    protoField: "playCard.willBeEffectless",
    chosenKey: "effectless",
    actionCases: ["playCard"],
    ruleSide: "then.allow_effectless",
    note: "无效化标志，只在 true 时落键。比对与消费都不读它（见矩阵）。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "effectless: true as const" } },
      render: { present: { file: EVIDENCE, needle: "lite.effectless === true ? \" [EFFECTLESS]\"" } },
      compare: { absent: { file: EVAL_GAME, needle: COMPARE_PLAY_CARD_LINE, reason: "chosenEqualsEngine 的 playCard 分支只比 cardDefId 与 targetDefIds，不读 effectless" } },
      consume: { absent: { file: LATE_PLAY, needle: "const defId = entry.chosen.cardDefId", reason: "晚打统计（playCard 专用消费点）只读 cardDefId；回放与零收益统计也不读 effectless" } },
    },
  },
  {
    protoField: "useSkill.skillDefinitionId",
    chosenKey: "skillDefId",
    actionCases: ["useSkill"],
    ruleSide: "then.skill_def_id / then.skill_type",
    note: "技能定义编号。四段齐全，但它只回答用了哪个技能，不回答打谁。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "skillDefId: inner.value.skillDefinitionId" } },
      render: { present: { file: EVIDENCE, needle: RENDER_USE_SKILL_LINE } },
      compare: { present: { file: EVAL_GAME, needle: "chosen.skillDefId === engine.skillDefId" } },
      consume: { present: { file: PLAN_REPLAY, needle: REPLAY_SKILL_LINE } },
    },
  },
  {
    protoField: "useSkill.mainDamageTargetId",
    chosenKey: "targetDefId",
    actionCases: ["useSkill"],
    ruleSide: "then.target",
    note: "主伤害目标（实体 id）。与 targetIds[0] 折叠成单值，且不渲染、不比对。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "const targetId = inner.value.mainDamageTargetId ?? inner.value.targetIds[0]" } },
      render: { absent: { file: EVIDENCE, needle: RENDER_USE_SKILL_LINE, reason: "useSkill 的决策行只有技能名与 preview 段，没有目标段（switchActive 分支才有 → 目标段）" } },
      compare: { absent: { file: EVAL_GAME, needle: COMPARE_USE_SKILL_LINE, reason: "chosenEqualsEngine 的 useSkill 分支只比 skillDefId" } },
      consume: { absent: { file: EVAL_GAME_NN, needle: "return { actionCase: \"useSkill\", skillDefId: a.value.skillDefinitionId }", reason: "nn 臂的 useSkill 摘要只产 skillDefId，chosen 侧的 targetDefId 无人读取" } },
    },
  },
  {
    protoField: "useSkill.targetIds",
    chosenKey: "targetDefId",
    actionCases: ["useSkill"],
    ruleSide: "then.target（matchTarget 同时看 mainDamageTargetId 与整份 targetIds）",
    note: "目标列表整体被折叠成 mainDamageTargetId ?? targetIds[0] 一个值：第二个及以后的目标写不进 chosen。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "const targetId = inner.value.mainDamageTargetId ?? inner.value.targetIds[0]" } },
      render: { absent: { file: EVIDENCE, needle: RENDER_USE_SKILL_LINE, reason: "同上：useSkill 行不渲染目标" } },
      compare: { absent: { file: EVAL_GAME, needle: COMPARE_USE_SKILL_LINE, reason: "同上：只比 skillDefId" } },
      consume: { absent: { file: PLAN_REPLAY, needle: REPLAY_SKILL_LINE, reason: "回放只读 skillDefId，未读目标" } },
    },
  },
  {
    protoField: "elementalTuning.removedCardId",
    chosenKey: "discardDefId",
    actionCases: ["elementalTuning"],
    ruleSide: "then.discard（forbid_def_ids / allow_def_ids / forbid_tags / allow_tags / duplicates_only）",
    note: "调和实际弃掉的手牌 defId（手牌实体 id 经自方手牌映射换算）。写与渲染有，比对与消费无。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "const discardDefId = handCardDefIdOf(inner.value.removedCardId, ctx)" } },
      render: { present: { file: EVIDENCE, needle: "lite.discardDefId !== undefined ? `discard ${nameOf(lite.discardDefId)}" } },
      compare: { absent: { file: EVAL_GAME, needle: COMPARE_NO_PARAM_LINE, reason: "chosenEqualsEngine 把 elementalTuning 当无参数动作，只比 actionCase" } },
      consume: { absent: { file: PLAN_REPLAY, needle: REPLAY_SKILL_LINE, reason: "回放/零收益/晚打/nn 臂都不读 discardDefId" } },
    },
  },
  {
    protoField: "elementalTuning.targetDice",
    chosenKey: "targetDiceType",
    actionCases: ["elementalTuning"],
    ruleSide: "无（骰面由引擎 applyAutoSelectedDiceToAction 决定）",
    note: "调和目标骰面短名。规则侧没有可写字段，属 C3 反向记录。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "const targetDiceType = diceTypeNameOf(inner.value.targetDice)" } },
      render: { present: { file: EVIDENCE, needle: "${lite.targetDiceType !== undefined ? ` →${lite.targetDiceType}`" } },
      compare: { absent: { file: EVAL_GAME, needle: COMPARE_NO_PARAM_LINE, reason: "同上：elementalTuning 只比 actionCase" } },
      consume: { absent: { file: PLAN_REPLAY, needle: REPLAY_SKILL_LINE, reason: "四个消费点都不读 targetDiceType" } },
    },
  },
  {
    protoField: "switchActive.characterDefinitionId",
    chosenKey: "targetDefId",
    actionCases: ["switchActive"],
    ruleSide: "then.target（数字 = 角色 defId）",
    note: "切换目标角色 defId。写/渲染/比对齐全，没有统计消费方。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "return { ...base, targetDefId: inner.value.characterDefinitionId }" } },
      render: { present: { file: EVIDENCE, needle: "case \"switchActive\": return `switchActive → ${nameOf(chosen.targetDefId)}`" } },
      compare: { present: { file: EVAL_GAME, needle: "return chosen.targetDefId === engine.targetDefId" } },
      consume: { absent: { file: NOOP_CAST_IO, needle: "cardDefId: entry.chosen?.cardDefId ?? null", reason: "零收益/晚打/回放三处消费点只读 actionCase、skillDefId、cardDefId" } },
    },
  },
  {
    protoField: "declareEnd（分支无参数字段）",
    chosenKey: "actionCase",
    actionCases: ["declareEnd"],
    ruleSide: "then.action_case",
    note: "分支没有可丢的字段；四段只需能认出这个动作种类。",
    segments: {
      write: { present: { file: ACTION_MATCH, needle: "actionCase: inner?.$case ?? \"unknown\"" } },
      render: { present: { file: EVIDENCE, needle: "default: return chosen.actionCase" } },
      compare: { present: { file: EVAL_GAME, needle: "if (chosen.actionCase !== engine.actionCase) return false" } },
      consume: { present: { file: ORGANIZE_EXPORT, needle: "if (e.chosen?.actionCase === \"declareEnd\") declareEnds++" } },
    },
  },
  {
    protoField: "playCard.cardId / switchActive.characterId（实体 id）",
    chosenKey: "（不落键）",
    actionCases: ["playCard", "switchActive"],
    ruleSide: "无（LLM 赛前不可知，规则只在 defId 域上写）",
    note: "实体 id 一律不写进 chosen。审计与跨局比对都在 defId 域上做，故不构成缺项；记在此处是为了让矩阵覆盖 proto 的全部字段。",
    segments: {
      write: { absent: { file: ACTION_MATCH, needle: "cardDefId: inner.value.cardDefinitionId", reason: "playCard 分支只落 cardDefId/targetDefIds/effectless，不落 cardId；switchActive 分支只落 characterDefinitionId" } },
      render: { absent: { file: EVIDENCE, needle: RENDER_USE_SKILL_LINE, reason: "渲染只用 defId 域的名字" } },
      compare: { absent: { file: EVAL_GAME, needle: COMPARE_PLAY_CARD_LINE, reason: "比对只用 defId 域" } },
      consume: { absent: { file: PLAN_REPLAY, needle: REPLAY_SKILL_LINE, reason: "消费点只用 defId 域" } },
    },
  },
]

interface Located {
  point: string
  text: string
}

const fileCache = new Map<string, string[]>()

async function linesOf(file: string): Promise<string[]> {
  const cached = fileCache.get(file)
  if (cached !== undefined) return cached
  const raw = await readFile(file, "utf8")
  const lines = raw.split(/\r?\n/)
  fileCache.set(file, lines)
  return lines
}

/** 在文件里找首个包含 needle 的行；找不到返回 null（不猜、不回退别的文件） */
async function locate(file: string, needle: string): Promise<Located | null> {
  const lines = await linesOf(file)
  const first = needle.split("\n")[0] ?? needle
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes(first)) {
      return { point: `${file}:${i + 1}`, text: lines[i]!.trim() }
    }
  }
  return null
}

async function resolveSegment(spec: SegmentSpec): Promise<SegmentResult> {
  if (spec.present !== undefined) {
    const hit = await locate(spec.present.file, spec.present.needle)
    if (hit === null) {
      return {
        status: "未测",
        point: null,
        text: null,
        reason: `探针失效：${spec.present.file} 里找不到「${spec.present.needle}」`,
      }
    }
    return { status: "有", point: hit.point, text: hit.text, reason: null }
  }
  if (spec.absent !== undefined) {
    const support = await locate(spec.absent.file, spec.absent.needle)
    if (support === null) {
      return {
        status: "未测",
        point: null,
        text: null,
        reason: `支撑行不存在：${spec.absent.file} 里找不到「${spec.absent.needle}」`,
      }
    }
    return { status: "无", point: support.point, text: support.text, reason: spec.absent.reason }
  }
  return { status: "未测", point: null, text: null, reason: "未给探针" }
}

async function listTraceFiles(root: string): Promise<string[]> {
  const out: string[] = []
  const stack: string[] = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let names: import("node:fs").Dirent[]
    try {
      names = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const n of names) {
      const p = join(dir, n.name)
      if (n.isDirectory()) stack.push(p)
      else if (n.name === "plan_trace.json") out.push(p)
    }
  }
  return out.sort()
}

interface SampledEntry {
  actionCase: string
  candidateCount: number
  values: Record<string, unknown>
  path: string
}

interface TraceFile {
  entries?: unknown
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function jsonOf(value: unknown): string {
  const text = JSON.stringify(value)
  return text.length > 60 ? `${text.slice(0, 57)}...` : text
}

async function readEntries(path: string): Promise<SampledEntry[]> {
  const raw = JSON.parse(await readFile(path, "utf8")) as TraceFile
  if (!Array.isArray(raw.entries)) return []
  const out: SampledEntry[] = []
  for (const item of raw.entries) {
    const entry = asRecord(item)
    const chosen = asRecord(entry?.chosen)
    if (chosen === null) continue
    const actionCase = typeof chosen.actionCase === "string" ? chosen.actionCase : "unknown"
    const values: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(chosen)) {
      if (key === "actionCase") continue
      values[key] = value
    }
    out.push({
      actionCase,
      candidateCount: asNumber(entry?.candidateCount) ?? 0,
      values,
      path,
    })
  }
  return out
}

function samplePaths(all: readonly string[], wanted: number): string[] {
  const stride = Math.max(1, Math.floor(all.length / Math.max(1, wanted)))
  const picked = new Set<string>()
  for (let i = 0; i < all.length && picked.size < wanted; i += stride) {
    picked.add(all[i]!)
  }
  // 提交 2f66fe3b 之后的对局单独纳入（新键只在这些目录里出现）
  const postFix = all.filter((p) => p.includes(POST_FIX_MARKER)).slice(0, POST_FIX_LIMIT)
  for (const p of postFix) picked.add(p)
  return [...picked].sort()
}

interface KeyStat {
  key: string
  actionCase: string
  count: number
  entries: number
  sampleValues: string[]
  firstPath: string | null
}

function buildArtifact(entries: readonly SampledEntry[], tracesTotal: number, tracesSampled: number) {
  const byCase = new Map<string, number>()
  const keys = new Map<string, KeyStat>()
  for (const e of entries) {
    byCase.set(e.actionCase, (byCase.get(e.actionCase) ?? 0) + 1)
    for (const key of Object.keys(e.values)) {
      const id = `${key}@${e.actionCase}`
      const stat: KeyStat = keys.get(id) ?? {
        key,
        actionCase: e.actionCase,
        count: 0,
        entries: 0,
        sampleValues: [],
        firstPath: null,
      }
      stat.count++
      const text = jsonOf(e.values[key])
      if (!stat.sampleValues.includes(text) && stat.sampleValues.length < 3) stat.sampleValues.push(text)
      stat.firstPath ??= e.path
      keys.set(id, stat)
    }
  }

  // 角色 defId 域：switchActive.targetDefId 与 playCard.targetDefIds 都是 defId（源码已换算）
  const defIds = new Set<number>()
  for (const e of entries) {
    if (e.actionCase === "switchActive") {
      const v = asNumber(e.values.targetDefId)
      if (v !== null) defIds.add(v)
    }
    if (e.actionCase === "playCard" && Array.isArray(e.values.targetDefIds)) {
      for (const raw of e.values.targetDefIds) {
        const v = asNumber(raw)
        if (v !== null) defIds.add(v)
      }
    }
  }

  const skills = entries.filter((e) => e.actionCase === "useSkill")
  const skillTargets = skills
    .map((e) => asNumber(e.values.targetDefId))
    .filter((v): v is number => v !== null)
  const tuning = entries.filter((e) => e.actionCase === "elementalTuning")
  const playCards = entries.filter((e) => e.actionCase === "playCard")

  return {
    tracesTotal,
    tracesSampled,
    entriesSampled: entries.length,
    byActionCase: Object.fromEntries([...byCase.entries()].sort((a, b) => b[1] - a[1])),
    keys: [...keys.values()].sort((a, b) => a.actionCase.localeCompare(b.actionCase) || a.key.localeCompare(b.key)),
    useSkillTarget: {
      entries: skills.length,
      withTargetDefId: skillTargets.length,
      negative: skillTargets.filter((v) => v < 0).length,
      inDefIdDomain: skillTargets.filter((v) => defIds.has(v)).length,
      distinctSample: [...new Set(skillTargets.map(String))].slice(0, 8),
      slateSizeGt1: skills.filter((e) => e.candidateCount > 1).length,
      slateSizeGt1WithTarget: skills.filter((e) => e.candidateCount > 1 && asNumber(e.values.targetDefId) !== null).length,
    },
    elementalTuning: {
      entries: tuning.length,
      withDiscardDefId: tuning.filter((e) => asNumber(e.values.discardDefId) !== null).length,
      withTargetDiceType: tuning.filter((e) => typeof e.values.targetDiceType === "string").length,
      slateSizeGt1: tuning.filter((e) => e.candidateCount > 1).length,
    },
    playCard: {
      entries: playCards.length,
      withTargetDefIds: playCards.filter((e) => Array.isArray(e.values.targetDefIds) && e.values.targetDefIds.length > 0).length,
      slateSizeGt1: playCards.filter((e) => e.candidateCount > 1).length,
      slateSizeGt1WithTargetDefIds: playCards.filter((e) => e.candidateCount > 1
        && Array.isArray(e.values.targetDefIds) && e.values.targetDefIds.length > 0).length,
    },
    candidateCountNote: "candidateCount 是 trace 条目上的决策面候选总数（含全部动作种类），不能据此推断同种类多候选；同种类多候选的存在性由 core 的候选枚举结构证明（见 matrix.candidateEnumeration）。",
    effectless: {
      entries: entries.filter((e) => e.values.effectless === true).length,
    },
    ruleSideDefIdDomainSample: [...defIds].slice(0, 12),
  }
}

function cellOf(result: SegmentResult): string {
  if (result.status === "有") return `有 ${result.point ?? "?"}`
  if (result.status === "无") return `无（支撑 ${result.point ?? "?"}）`
  return `未测（${result.reason ?? "?"}）`
}

function matrixMarkdown(results: readonly FieldResult[]): string {
  const header = `| 字段（proto） | 写（summarizeAction） | 渲染（formatChosen） | 比对（chosenEqualsEngine） | 消费（其它读取点） | 规则侧可写字段 |`
  const sep = `|---|---|---|---|---|---|`
  const rows = results.map((r) => `| \`${r.protoField}\` → \`${r.chosenKey}\` | ${cellOf(r.segments.write)} | ${cellOf(r.segments.render)} | ${cellOf(r.segments.compare)} | ${cellOf(r.segments.consume)} | ${r.ruleSide} |`)
  return [header, sep, ...rows].join("\n")
}

function artifactMarkdown(artifact: ReturnType<typeof buildArtifact>): string {
  const lines: string[] = []
  lines.push(`| 字段@动作 | chosen 出现次数 | 该动作条目数 | 取值样例 | 首份出现文件 |`)
  lines.push(`|---|---|---|---|---|`)
  for (const k of artifact.keys) {
    const entries = artifact.byActionCase[k.actionCase] ?? 0
    lines.push(`| \`${k.key}@${k.actionCase}\` | ${k.count} | ${entries} | ${k.sampleValues.join(" / ").replaceAll("|", "\\|") || "—"} | ${k.firstPath ?? "—"} |`)
  }
  return lines.join("\n")
}

function parseArgs(argv: readonly string[]): { traces: number; out: string } {
  let traces = 440
  let out = DEFAULT_OUT
  for (const arg of argv) {
    if (arg.startsWith("--traces=")) {
      const n = Number.parseInt(arg.slice("--traces=".length), 10)
      if (Number.isFinite(n) && n > 0) traces = n
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length)
    }
  }
  return { traces, out }
}

async function main(): Promise<void> {
  const { traces, out } = parseArgs(process.argv.slice(2))

  const results: FieldResult[] = []
  for (const field of FIELDS) {
    const segments = {} as Record<SegmentName, SegmentResult>
    for (const name of ["write", "render", "compare", "consume"] as const) {
      segments[name] = await resolveSegment(field.segments[name])
    }
    results.push({
      protoField: field.protoField,
      chosenKey: field.chosenKey,
      actionCases: field.actionCases,
      ruleSide: field.ruleSide,
      note: field.note,
      segments,
    })
  }

  const allPaths = await listTraceFiles(CORPUS_ROOT)
  const wanted = Math.max(200, traces)
  const sampled = samplePaths(allPaths, wanted)
  const entries: SampledEntry[] = []
  let parsed = 0
  for (const path of sampled) {
    try {
      entries.push(...await readEntries(path))
      parsed++
    } catch {
      // 单份 trace 解析失败不中断取样：计数里如实反映 parsed / sampled 的差
    }
  }
  const artifact = buildArtifact(entries, allPaths.length, sampled.length)

  const regression = results.find((r) => r.protoField === "playCard.targetIds")
  const regressionSegments = (["write", "render", "compare", "consume"] as const).map((name) => ({
    segment: SEGMENT_LABELS[name],
    status: regression?.segments[name].status ?? "未测",
    point: regression?.segments[name].point ?? null,
  }))
  const regressionPass = regressionSegments.every((s) => s.status === "有")

  // 同种类多候选的存在性：源码结构，不是运行时计数（trace 的 candidateCount 含各类动作）
  const candidateEnumeration = {
    premise: "以下四行是 core 的候选枚举结构：每个 target arg、每张手牌各产一个候选，故同种类多候选是结构性的。",
    useSkillPerTargetArg: await locate(CORE_GAME, "      for (const arg of allTargets) {"),
    playCardPerTargetArg: await locate(CORE_GAME, "          for (const arg of allTargets) {"),
    tuningHandLoop: await locate(CORE_GAME, "for (const card of player.hands) {"),
    tuningPerHandCard: await locate(CORE_GAME, "        type: \"elementalTuning\" as const,"),
  }

  const matrix = {
    generatedBy: "scripts/audit/capability-gaps/readout-matrix.ts",
    definitions: {
      write: "summarizeAction 把 proto 字段落进 chosen（src/runtime/plan-oneshot/action-match.ts）",
      render: "formatChosen 把它印进决策行（src/runtime/plan-oneshot/cli/evidence-extract.ts）",
      compare: "chosenEqualsEngine 参与比对（src/evaluation/plan-eval/eval-game.ts）；段名只指这一个函数",
      consume: "其它字段粒度的下游读取点（nn 臂报告、回放、零收益、晚打、开局结果导出）",
    },
    fields: results,
    artifact,
    candidateEnumeration,
    artifactSample: { corpusRoot: CORPUS_ROOT, sampling: "等距取样 + 后台料理探针目录全量（最多 60 份）", parsed, sampled: sampled.length },
    regression: { field: "playCard.targetIds", status: regressionPass ? "PASS" : "FAIL", segments: regressionSegments },
    matrixMarkdown: matrixMarkdown(results),
    artifactMarkdown: artifactMarkdown(artifact),
  }

  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, `${JSON.stringify(matrix, null, 2)}\n`, "utf8")

  console.log(matrix.matrixMarkdown)
  console.log("")
  console.log(matrix.artifactMarkdown)
  console.log("")
  console.log(`语料 plan_trace.json 共 ${artifact.tracesTotal} 份，取样 ${parsed}/${sampled.length} 份可解析，读取 chosen 条目 ${artifact.entriesSampled} 条`)
  console.log(`useSkill 目标读数：${artifact.useSkillTarget.withTargetDefId}/${artifact.useSkillTarget.entries} 条带 targetDefId，其中负数（实体 id）${artifact.useSkillTarget.negative} 条，落在角色 defId 域 ${artifact.useSkillTarget.inDefIdDomain} 条`)
  console.log(`elementalTuning：${artifact.elementalTuning.entries} 条，带 discardDefId ${artifact.elementalTuning.withDiscardDefId} 条，带 targetDiceType ${artifact.elementalTuning.withTargetDiceType} 条（决策面候选数 >1 的 ${artifact.elementalTuning.slateSizeGt1} 条）`)
  console.log(`playCard：${artifact.playCard.entries} 条，带 targetDefIds ${artifact.playCard.withTargetDefIds} 条（决策面候选数 >1 且有目标读数 ${artifact.playCard.slateSizeGt1WithTargetDefIds} 条）`)
  console.log(`回归样例 playCard.targetIds 四段：${regressionPass ? "PASS" : "FAIL"}（${regressionSegments.map((s) => `${s.segment}=${s.status}`).join(" ")}）`)
  console.log(`已写入 ${out}`)

  if (!regressionPass) {
    process.exitCode = 1
  }
}

await main()
