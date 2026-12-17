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
 * WP3 `plan:author` 种群旗标的**真实 CLI 验收**（真子进程 + loopback 假端点，零外网）。
 *
 * 三类断言：
 * ① **真 CLI 落盘**：`--population-exclude` + `--population-author-note` 跑通后，
 *    主产物过生产 `validateGamePlan`，TH 旁档形状/计量词/`planId` 绑定全部合格；
 * ② **反绕过**：final 缺 TH、TH 只在 draft 里、旁档被预置、旗标缺 `--evolution-v3` —— 一律
 *    拒绝且**不产出任何主产物/旁档**（宁可没有产物，也不让没有公共说明的树被下游当成功）；
 * ③ **提示词不漂移**：不给旗标时首轮 user 与给旗标时**只差**追加的那几段（system 与其余
 *    user 逐字节相同），即"缺省路径不变"是可机检的。
 *
 * 另含一段**适配器契约**（不起子进程，注入 transport）：refreshSingles 必须
 * 把 manifest 解析成**计划文件**再传 `--general-plan`、把父代已采纳 TH 以
 * `--population-th-forward` 带过去、**不**向模型要 General TH、不预建 `--out` 目录、
 * 发布树的 general 层仍是父代那一棵。
 *
 * 端点：本文件自带一个 `127.0.0.1` 随机端口的 OpenAI 兼容假端点（按请求序回放脚本）。
 * 真实模型一次都不调；除 loopback 外无任何网络。
 */

import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import getData from "@gi-tcg/data"
import { validateGamePlan } from "../validate.js"
import { measureWordsOf } from "../evolution/v3-population-history.js"
import {
  formatPopulationExcludeSection,
  formatPopulationThoughtSummarySection,
  populationAuthorNoteIssues,
  V3_POPULATION_AUTHOR_NOTE_SCHEMA,
} from "./population-author-note.js"
import { V3_AUTHOR_TURNS_DEFAULT } from "../evolution/v3-config.js"

// ── 固定事实（与 v3 集群的离线夹具同源：仓库 assets 只支持 v4.0.0）────────────

const DECK = "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA"
const OPP = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const GAME_VERSION = "v4.0.0"
const KEY_CARD = 322012
const CLI = fileURLToPath(new URL("./run-plan-author.ts", import.meta.url))
const GNX = fileURLToPath(new URL("../../../../../config/bin/gnx.mjs", import.meta.url))
/** 三轮协议：route_compare → draft → final（少了第一段会被"未准入"挡下） */
const TURNS = 3
const RUN_TIMEOUT_MS = 300_000

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(tag: string): string {
  const root = mkdtempSync(join(tmpdir(), `pop-author-cli-${tag}-`))
  roots.push(root)
  return root
}

/** 200–300 计量词区间内的正文（ASCII 词；`measureWordsOf` 逐词计数） */
function thText(count = 250, seed = "axis"): string {
  return Array.from({ length: count }, (_, index) => `${seed}${index % 11}`).join(" ")
}

/** 一棵最小但**真的过生产校验**的 General（V2 / unknown_deck / 有收尾规则 / 有意图层） */
function generalPlan(): Record<string, unknown> {
  return {
    version: "GamePlanV2",
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: "population-fixture",
    context: { deckCode: DECK, opponent: { kind: "unknown_deck" }, gameVersion: GAME_VERSION },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.3, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: 1407, reason: "electro opener" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      { priority: 10, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_def_id: 14071 }, reason: "open skill" },
      { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "close out" },
    ],
    fallback: { policy: "conservative" },
    intents: [{
      id: "setup",
      entry_priority: 1000,
      rules: [{ priority: 10, when: [{ field: "dice.total", op: ">=", value: 4 }], then: { action_case: "useSkill", skill_def_id: 11041 }, reason: "settle the setup intent" }],
    }],
  }
}

/**
 * Single 层：同一副牌、对手换成 known_deck（`--general-plan` 模式的产物形态）。
 *
 * 两处刻意与 General 不同（否则会撞跨层判据）：
 * - `opening.chooseActive` 留空 = 继承 General 首发（重复一条会被 `single-first-move-duplicates-general` 拒）；
 * - floor 规则显式锚定 `insertBefore: "global:90"`（V3 允许不锚定，但锚定能把"补在收尾之前"写成可检查的谱系）。
 */
function singlePlan(): Record<string, unknown> {
  return {
    ...generalPlan(),
    context: { deckCode: DECK, opponent: { kind: "known_deck", deckCode: OPP }, gameVersion: GAME_VERSION },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    rules: [
      {
        priority: 20,
        when: [{ field: "dice.total", op: ">=", value: 4 }],
        then: { action_case: "useSkill", skill_def_id: 11041 },
        reason: "matchup: settle the setup skill before the closing rule",
        insertBefore: "global:90",
      },
      { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "close out" },
    ],
  }
}

/** V3 首段路线对照（第 1 轮必做；受理后才允许 draft/final） */
function routeCompareReply(): string {
  const axis = {
    actions: [{ kind: "useSkill", defId: 14071 }, { kind: "useSkill", defId: 14072 }],
    r1Dice: { start: 8, shared: [], branch: [{ on: "opening skill", dice: 3 }], totalSpent: 3, end: 5 },
    r1EndEnergy: [{ characterDefId: 1407, energy: 1 }],
  }
  return JSON.stringify({
    action: "route_compare",
    sharedPrefix: [],
    mainAxis: { id: "main", ...axis, rationale: "bank energy on the electro opener", tradeoff: "gives up one card play" },
    branches: [{
      id: "branch-a",
      keyCard: KEY_CARD,
      ...axis,
      actions: [{ kind: "useSkill", defId: 14071 }, { kind: "useSkill", defId: 11041 }],
      rationale: "pivot when the key card is in hand",
      tradeoff: "drops the second electro skill",
    }],
  })
}

function draftReply(plan: Record<string, unknown> = generalPlan(), thoughtSummary?: string): string {
  return JSON.stringify({ action: "draft", plan, ...(thoughtSummary !== undefined ? { thoughtSummary } : {}) })
}

function finalReply(plan: Record<string, unknown> = generalPlan(), thoughtSummary?: string): string {
  return JSON.stringify({ action: "final", plan, ...(thoughtSummary !== undefined ? { thoughtSummary } : {}) })
}

// ── loopback 假端点 ───────────────────────────────────────────────────────

interface MockLlm {
  readonly url: string
  readonly requests: string[]
  close(): Promise<void>
}

async function startMockLlm(replies: readonly string[]): Promise<MockLlm> {
  let index = 0
  const requests: string[] = []
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => { body += chunk })
    request.on("end", () => {
      const parsed = JSON.parse(body) as { messages?: Array<{ role: string; content: string }> }
      const user = parsed.messages?.find((message) => message.role === "user")?.content ?? ""
      requests.push(user)
      const content = replies[Math.min(index, replies.length - 1)] ?? ""
      index += 1
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({
        id: `mock-${index}`,
        model: "mock-model",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}

// ── 真 CLI 跑一次 ─────────────────────────────────────────────────────────

interface RunSpec {
  readonly tag: string
  /** 调用方自建的根（给出时不再新建；便于在 run 之前就知道旁档路径） */
  readonly root?: string
  readonly replies: readonly string[]
  /** 除 deck/协议/端点外的额外旗标（population / general-plan 等） */
  readonly extraFlags?: readonly string[]
  /** 预置旁档内容（反绕过：目标已存在 ⇒ 启动即拒） */
  readonly preexistingNote?: string
  /** Single 模式：预置已定稿 General 计划文件内容 */
  readonly generalPlanFileContent?: string
}

interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly requests: readonly string[]
  readonly root: string
  readonly out: string
  readonly note: string
  readonly promptSidecar: string
}

async function runAuthorCli(spec: RunSpec): Promise<RunResult> {
  const root = spec.root ?? tempRoot(spec.tag)
  const out = join(root, "run", "draft.json")
  const note = join(root, "run", "population.author.json")
  const extraFlags = [...(spec.extraFlags ?? [])]
  if (spec.preexistingNote !== undefined) {
    mkdirSync(dirname(note), { recursive: true })
    writeFileSync(note, spec.preexistingNote)
  }
  if (spec.generalPlanFileContent !== undefined) {
    const generalPath = join(root, "general.json")
    writeFileSync(generalPath, spec.generalPlanFileContent)
    extraFlags.push("--general-plan", generalPath, "--opponent-deck", OPP)
  }
  const mock = await startMockLlm(spec.replies)
  const args = [
    GNX, CLI, "--",
    "--deck", DECK,
    ...(spec.generalPlanFileContent === undefined ? ["--unknown"] : []),
    "--evolution-v3",
    // 与 `v3AuthorCliArgs` 逐项对齐（V3 前置条件）
    "--sequence-fields", "on",
    "--option-sequences", "off",
    "--turns", String(TURNS),
    "--game-version", GAME_VERSION,
    "--model", "mock-model",
    "--max-tokens", "4096",
    "--out", out,
    ...extraFlags,
  ]
  try {
    const { code, stdout, stderr } = await spawnCollect(args, {
      ...process.env,
      NODE_ENV: "development",
      GI_TCG_AUTHOR_ASSETS: "repository",
      OPENAI_BASE_URL: mock.url,
      OPENAI_API_KEY: "offline-test-placeholder-key",
      OPENAI_MODEL: "mock-model",
    })
    return {
      code,
      stdout,
      stderr,
      requests: mock.requests,
      root,
      out,
      note,
      promptSidecar: `${out}.prompt.txt`,
    }
  } finally {
    await mock.close()
  }
}

function spawnCollect(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf-8")) as unknown
}

// ── ① 真 CLI：给旗标 ⇒ 主产物 + 精确旁档 ──────────────────────────────────

describe("真 CLI：--population-exclude + --population-author-note", () => {
  const TH = thText(250)

  it("final 自带 200–300 计量词 TH ⇒ 落主产物 + 精确旁档（只认被采纳 final）", async () => {
    const root = tempRoot("happy")
    const excludePath = join(root, "population.exclude.json")
    const mechanisms = ["open:1407>rule:90 | intents:setup", "open:1104>rule:10 | intents:burst"]
    writeFileSync(excludePath, `${JSON.stringify({ version: "V3PopulationExcludeV1", mechanisms })}\n`)
    const result = await runAuthorCli({
      tag: "happy",
      root,
      replies: [routeCompareReply(), draftReply(), finalReply(generalPlan(), TH)],
      extraFlags: ["--population-exclude", excludePath, "--population-author-note", join(root, "run", "population.author.json")],
    })

    expect(result.stderr, result.stderr).not.toMatch(/Error/)
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(existsSync(result.out)).toBe(true)
    expect(existsSync(result.note)).toBe(true)
    // 三轮协议：route_compare → draft → final（每轮一次派发）
    expect(result.requests).toHaveLength(3)

    // 主产物真的过生产校验（spot check：用真实 validateGamePlan 的产物面，不是"看着像"）
    const plan = readJsonFile(result.out) as { version?: string; planId?: string; context?: { deckCode?: string } }
    expect(plan.version).toBe("GamePlanV2")
    expect(typeof plan.planId).toBe("string")
    expect(plan.context?.deckCode).toBe(DECK)
    const validation = validateGamePlan(plan as never, { deck: DEFAULT_ASSETS_MANAGER.decode(DECK), data: getData(GAME_VERSION as never) }, {
      sequenceFields: true,
      optionSequences: false,
      intentsRequireV2: true,
      strictV2IntentGuards: true,
    })
    expect(validation.issues, validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")).toEqual([])

    // 旁档：schema / 计量词 / planId 绑定 / 只来自 final
    const note = readJsonFile(result.note) as { version?: string; summary?: string; measuredWords?: number; planId?: string; carriedForwardFrom?: string }
    expect(note.version).toBe(V3_POPULATION_AUTHOR_NOTE_SCHEMA)
    expect(note.summary).toBe(TH)
    expect(note.planId).toBe(plan.planId)
    expect(note.carriedForwardFrom).toBeUndefined()
    expect(populationAuthorNoteIssues(note, { planId: plan.planId as string })).toEqual([])
    const words = measureWordsOf(TH)
    expect(words).toBeGreaterThanOrEqual(200)
    expect(words).toBeLessThanOrEqual(300)
    expect(note.measuredWords).toBe(Math.round(words * 10) / 10)

    // 提示词：排除表段（只列结构指纹）+ TH 要求段（目标路径）
    const prompt = readFileSync(result.promptSidecar, "utf-8")
    expect(prompt).toContain("Population mechanism exclusion")
    for (const mechanism of mechanisms) expect(prompt).toContain(`- ${mechanism}`)
    expect(prompt).toContain("Public design note")
    expect(prompt).toContain(result.note)
    // 注入的两段**逐字**等于纯函数产物（排除表段只带结构指纹；TH 段是静态纪律 +
    // 目标路径）。TH 段本身会列举"不许出现的词表"（heldout / rating / V_<n> / H_<n>），
    // 所以 V/H 判据只落在**排除表段**上——那是唯一搬运外部字符串的段。
    expect(prompt).toContain(formatPopulationExcludeSection(mechanisms))
    expect(prompt).toContain(formatPopulationThoughtSummarySection(result.note))
    expect(formatPopulationExcludeSection(mechanisms)).not.toMatch(/heldout|rating|V_\d+|H_\d+/)
  }, RUN_TIMEOUT_MS)

  it("缺省（不给三个旗标）⇒ 首轮 user 只少追加段，其它逐字节相同", async () => {
    const TH = thText(250)
    const withFlagsRoot = tempRoot("drift-with")
    const withoutFlagsRoot = tempRoot("drift-without")
    const notePath = join(withFlagsRoot, "run", "population.author.json")
    const excludePath = join(withFlagsRoot, "population.exclude.json")
    writeFileSync(excludePath, `${JSON.stringify({ version: "V3PopulationExcludeV1", mechanisms: ["mech-a"] })}\n`)
    const withFlags = await runAuthorCli({
      tag: "drift-with",
      root: withFlagsRoot,
      replies: [routeCompareReply(), draftReply(), finalReply(generalPlan(), TH)],
      extraFlags: ["--population-exclude", excludePath, "--population-author-note", notePath],
    })
    const withoutFlags = await runAuthorCli({
      tag: "drift-without",
      root: withoutFlagsRoot,
      replies: [routeCompareReply(), draftReply(), finalReply(generalPlan())],
    })
    expect(withFlags.code, withFlags.stderr).toBe(0)
    expect(withoutFlags.code, withoutFlags.stderr).toBe(0)

    const withText = readFileSync(withFlags.promptSidecar, "utf-8")
    const withoutText = readFileSync(withoutFlags.promptSidecar, "utf-8")
    expect(withoutText).not.toContain("Population mechanism exclusion")
    expect(withoutText).not.toContain("Public design note")

    // 追加段顺序：排除表 → TH 要求（`populationPromptSections` 的定义）；其余字节不变。
    // V3 首轮会在 user 之后追加首段对照段（`# Conditional multi-axis opening — ids to use`），
    // 因此追加段不在文件末尾：判据 = 把"排除表段起点 → 对照段起点"整块删掉后，与无旗标
    // 文本**逐字节相同**（同一 system、同一对照段、同一 base user）。
    const appended = `\n\n${formatPopulationExcludeSection(["mech-a"])}\n\n${formatPopulationThoughtSummarySection(notePath)}`
    expect(withText).toContain(appended)
    const insertStart = withText.indexOf("# Population mechanism exclusion")
    const stageStart = withText.indexOf("# Conditional multi-axis opening — ids to use")
    expect(insertStart).toBeGreaterThan(0)
    expect(stageStart).toBeGreaterThan(insertStart)
    expect(withText.slice(0, insertStart) + withText.slice(stageStart)).toBe(withoutText)
  }, RUN_TIMEOUT_MS)
})

// ── ② 反绕过：TH 不达标 / 只在草稿里 / 旁档被预置 ⇒ 一律不产出 ─────────────

describe("反绕过：没有合格的 final TH 就没有产物", () => {
  it("final 缺 TH（draft 有）⇒ 不落主产物、不落旁档（草稿的 TH 不算数）", async () => {
    const TH = thText(250)
    const root = tempRoot("draft-th")
    const notePath = join(root, "run", "population.author.json")
    const result = await runAuthorCli({
      tag: "draft-only-th",
      root,
      replies: [
        routeCompareReply(),
        draftReply(generalPlan(), TH), // 草稿带了 TH
        finalReply(generalPlan()), // final 没有
      ],
      extraFlags: ["--population-author-note", notePath],
    })
    expect(result.code).not.toBe(0)
    expect(existsSync(result.out)).toBe(false)
    expect(existsSync(notePath)).toBe(false)
    // 失败原因：没有正常 final ⇒ 产物不落盘（turncap-salvage 只作诊断证据）
    expect(`${result.stdout}${result.stderr}`).toMatch(/turncap-salvage|population TH requires an accepted final/)
  }, RUN_TIMEOUT_MS)

  it("final 的 TH 是原始推理（CoT）⇒ 拒（打回后无轮次 ⇒ 不产出）", async () => {
    const root = tempRoot("cot")
    const notePath = join(root, "run", "population.author.json")
    const result = await runAuthorCli({
      tag: "cot-th",
      root,
      replies: [
        routeCompareReply(),
        draftReply(),
        finalReply(generalPlan(), `${thText(250)} let me think about this`),
      ],
      extraFlags: ["--population-author-note", notePath],
    })
    expect(result.code).not.toBe(0)
    expect(existsSync(result.out)).toBe(false)
    expect(existsSync(notePath)).toBe(false)
    expect(result.stdout).toMatch(/\[population\] final 的公共设计说明不达标/)
  }, RUN_TIMEOUT_MS)

  it("旁档目标已存在 ⇒ 启动即拒，且一次模型调用都不发", async () => {
    const root = tempRoot("preexisting")
    const notePath = join(root, "run", "population.author.json")
    const result = await runAuthorCli({
      tag: "preexisting-note",
      root,
      replies: [routeCompareReply(), draftReply(), finalReply(generalPlan(), thText(250))],
      extraFlags: ["--population-author-note", notePath],
      preexistingNote: `${JSON.stringify({ version: V3_POPULATION_AUTHOR_NOTE_SCHEMA, summary: thText(250), planId: "planted" })}\n`,
    })
    expect(result.code).not.toBe(0)
    expect(result.requests).toHaveLength(0)
    expect(existsSync(result.out)).toBe(false)
    // 预置文件不被覆盖、也不被采信
    const planted = readJsonFile(notePath) as { planId?: string }
    expect(planted.planId).toBe("planted")
    expect(result.stderr).toMatch(/已存在/)
  }, RUN_TIMEOUT_MS)
})

// ── ③ Single 模式：TH 继承（不向模型要 General TH）────────────────────────

describe("真 CLI：Single 起草继承已采纳 TH", () => {
  it("--population-th-forward + --population-author-note ⇒ 旁档是 carried-forward，final 不必带 TH", async () => {
    const carriedTh = thText(240, "general")
    const root = tempRoot("single-forward")
    const forwardPath = join(root, "parent", "population.author.json")
    const notePath = join(root, "run", "population.author.json")
    // 父代已采纳旁档（真实 refresh 里由父代 artifact 提供；这里按同一 schema 预置）
    mkdirSync(dirname(forwardPath), { recursive: true })
    writeFileSync(
      forwardPath,
      `${JSON.stringify({ version: V3_POPULATION_AUTHOR_NOTE_SCHEMA, summary: carriedTh, measuredWords: measureWordsOf(carriedTh), planId: "parent" })}\n`,
    )
    const result = await runAuthorCli({
      tag: "single-forward",
      root,
      replies: [routeCompareReply(), draftReply(singlePlan()), finalReply(singlePlan())],
      extraFlags: ["--population-th-forward", forwardPath, "--population-author-note", notePath],
      generalPlanFileContent: `${JSON.stringify(generalPlan(), null, 2)}\n`,
    })
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(existsSync(result.out)).toBe(true)
    const landed = readJsonFile(result.out) as { planId?: string }
    const note = readJsonFile(result.note) as { summary?: string; carriedForwardFrom?: string; planId?: string }
    expect(note.summary).toBe(carriedTh)
    expect(note.carriedForwardFrom).toBe(forwardPath)
    expect(note.planId).toBe(landed.planId)
    expect(populationAuthorNoteIssues(note, { planId: landed.planId as string })).toEqual([])

    const prompt = readFileSync(result.promptSidecar, "utf-8")
    expect(prompt).toContain("Accepted General design note")
    expect(prompt).toContain(carriedTh)
    // 没有"必须自带 TH"的段：Single 侧不再被要求重写 General TH
    expect(prompt).not.toContain("Your **final** command must carry")
  }, RUN_TIMEOUT_MS)
})

// ── ④ 适配器契约：refreshSingles 的 argv 与 TH 继承（注入 transport，不起子进程）────

describe("refreshSingles：TH 继承与 --general-plan 解析（适配器契约）", () => {
  it("传计划文件而非 manifest、带父代 TH、不向模型要 TH、不预建 --out 目录、General 身份不变", async () => {
    const [actorsModule, budgetModule, validateModule, portfolioModule] = await Promise.all([
      import("../evolution/v3-population-actors.js"),
      import("../evolution/v3-budget.js"),
      import("../validate.js"),
      import("../portfolio.js"),
    ])
    const { createV3PopulationActors } = actorsModule
    const { BudgetLedger, V3_BUDGET_DIR_ENV } = budgetModule
    const { computePlanId } = validateModule
    const { loadPortfolioWithValidation } = portfolioModule

    const root = tempRoot("refresh-contract")
    const workspaceRoot = join(root, "ws")
    mkdirSync(workspaceRoot, { recursive: true })
    const budgetDir = join(root, "budget")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 16, maxTokens: 1_000_000 })

    // 父代 artifact：plan + manifest + 已采纳 TH 旁档
    const parentDir = join(root, "parent")
    mkdirSync(join(parentDir, "plans"), { recursive: true })
    const parentPlan = { ...generalPlan(), planId: "" }
    parentPlan.planId = computePlanId(parentPlan as never)
    const parentPlanPath = join(parentDir, "plans", "general.g0i0.json")
    writeFileSync(parentPlanPath, `${JSON.stringify(parentPlan, null, 2)}\n`)
    const parentManifest = join(parentDir, "portfolio.g0i0.json")
    writeFileSync(parentManifest, `${JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.g0i0.json", singles: [] }, null, 2)}\n`)
    const parentTh = thText(240, "parent")
    const parentNote = join(parentDir, "population.author.json")
    writeFileSync(parentNote, `${JSON.stringify({ version: V3_POPULATION_AUTHOR_NOTE_SCHEMA, summary: parentTh, measuredWords: measureWordsOf(parentTh), planId: parentPlan.planId })}\n`)

    const singles = [OPP, "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"]
    const authorsFlags: Array<readonly string[]> = []
    const config = {
      schema: "plan-evolution-v3/1",
      runId: "run-refresh-contract",
      deckCode: DECK,
      gameVersion: GAME_VERSION,
      seedPoolsPath: "seed-pools/1.json",
      metrics: { setPath: "plan-metric-set/1.json", metricIds: ["m-a"] },
      models: {
        author: { provider: "fixture", model: "fixture-model", maxTokens: 4096 },
        rewrite: { provider: "fixture", model: "fixture-model", maxTokens: 4096 },
        reflect: { provider: "fixture", model: "fixture-model", maxTokens: 4096 },
      },
      publicOpponents: [{ id: "ref-a", deckCode: singles[0]! }],
      evolutionOpponents: [{ id: "train", opponents: [{ id: "a", deckCode: singles[1]! }] }],
    }
    const actors = createV3PopulationActors({
      config: config as never,
      workspaceRoot,
      budgetDir,
      runDir: join(root, "run"),
      cwd: root,
      gnxPath: join(root, "gnx.mjs"),
      providers: { fixture: { baseUrl: "https://fixture.invalid/v1", apiKeyEnv: "FIXTURE_API_KEY" } },
      env: { ...process.env, [V3_BUDGET_DIR_ENV]: budgetDir, FIXTURE_API_KEY: "sk-fixture-0123456789abcdef" },
      transport: async (command) => {
        authorsFlags.push(command.args)
        const outIndex = command.args.indexOf("--out")
        const out = command.args[outIndex + 1]!
        // 生产 CLI 的 `reserveV3Output` 要求 `--out` 所在目录不存在：适配器不得预建它
        expect(existsSync(dirname(out))).toBe(false)
        mkdirSync(dirname(out), { recursive: true })
        const opponent = command.args[command.args.indexOf("--opponent-deck") + 1]!
        const plan = { ...singlePlan(), planId: "", context: { ...singlePlan().context as object, opponent: { kind: "known_deck", deckCode: opponent } } }
        plan.planId = computePlanId(plan as never)
        writeFileSync(out, `${JSON.stringify(plan, null, 2)}\n`)
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    })

    const published = await actors.refreshSingles({
      generation: 0,
      general: { dir: parentDir, portfolio: parentManifest, behaviorId: "parent" },
      outDir: join(root, "refresh"),
    })

    // 每个 Single 的 argv：计划文件 + 父代 TH；**没有** --population-author-note
    expect(authorsFlags).toHaveLength(1)
    const flags = authorsFlags[0]!
    const flagOf = (name: string): string | undefined => {
      const index = flags.indexOf(name)
      return index >= 0 ? flags[index + 1] : undefined
    }
    expect(flagOf("--general-plan")).toBe(parentPlanPath)
    expect(flagOf("--general-plan")).not.toBe(parentManifest)
    expect(flagOf("--population-th-forward")).toBe(parentNote)
    expect(flags).not.toContain("--population-author-note")
    // author 起草缺省轮次（配置 `authorTurns` 未写时）由生产常量决定；本测试配置没写 ⇒ 取缺省
    expect(flagOf("--turns")).toBe(String(V3_AUTHOR_TURNS_DEFAULT))

    // TH 继承：发布树用父代那份，旁档带出处与 planId
    expect(published.thoughtSummary).toBe(parentTh)
    const note = JSON.parse(readFileSync(join(root, "refresh", "population.singles.json"), "utf-8")) as {
      summary?: string
      carriedForwardFrom?: string
      planId?: string
    }
    expect(note.summary).toBe(parentTh)
    expect(note.carriedForwardFrom).toBe(parentNote)
    expect(note.planId).toBe(parentPlan.planId)

    // 谱系：发布树的 general 层仍是父代那一棵
    const loaded = await loadPortfolioWithValidation(published.portfolio)
    expect(loaded.portfolio.general.planId).toBe(parentPlan.planId)
    expect(loaded.portfolio.singles).toHaveLength(1)
  }, 60_000)

  it("父代目录里没有已采纳 TH ⇒ 拒（绝不由代码代写或拿草稿顶替）", async () => {
    const [actorsModule, budgetModule] = await Promise.all([
      import("../evolution/v3-population-actors.js"),
      import("../evolution/v3-budget.js"),
    ])
    const { createV3PopulationActors } = actorsModule
    const { BudgetLedger, V3_BUDGET_DIR_ENV } = budgetModule
    const { computePlanId } = await import("../validate.js")

    const root = tempRoot("refresh-no-th")
    const workspaceRoot = join(root, "ws")
    mkdirSync(workspaceRoot, { recursive: true })
    const budgetDir = join(root, "budget")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 8, maxTokens: 1_000_000 })

    const parentDir = join(root, "parent")
    mkdirSync(join(parentDir, "plans"), { recursive: true })
    const parentPlan = { ...generalPlan(), planId: "" }
    parentPlan.planId = computePlanId(parentPlan as never)
    writeFileSync(join(parentDir, "plans", "general.g0i0.json"), `${JSON.stringify(parentPlan, null, 2)}\n`)
    const parentManifest = join(parentDir, "portfolio.g0i0.json")
    writeFileSync(parentManifest, `${JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.g0i0.json", singles: [] }, null, 2)}\n`)

    const actors = createV3PopulationActors({
      config: {
        schema: "plan-evolution-v3/1",
        runId: "run-refresh-no-th",
        deckCode: DECK,
        gameVersion: GAME_VERSION,
        seedPoolsPath: "seed-pools/1.json",
        metrics: { setPath: "plan-metric-set/1.json", metricIds: ["m-a"] },
        models: {
          author: { provider: "fixture", model: "fixture-model", maxTokens: 4096 },
          rewrite: { provider: "fixture", model: "fixture-model", maxTokens: 4096 },
          reflect: { provider: "fixture", model: "fixture-model", maxTokens: 4096 },
        },
        publicOpponents: [{ id: "ref-a", deckCode: OPP }],
        evolutionOpponents: [{ id: "train", opponents: [{ id: "a", deckCode: OPP }] }],
      } as never,
      workspaceRoot,
      budgetDir,
      runDir: join(root, "run"),
      cwd: root,
      gnxPath: join(root, "gnx.mjs"),
      providers: { fixture: { baseUrl: "https://fixture.invalid/v1", apiKeyEnv: "FIXTURE_API_KEY" } },
      env: { ...process.env, [V3_BUDGET_DIR_ENV]: budgetDir, FIXTURE_API_KEY: "sk-fixture-0123456789abcdef" },
      transport: async () => {
        throw new Error("缺父代 TH 时不得起子进程")
      },
    })

    await expect(
      actors.refreshSingles({ generation: 0, general: { dir: parentDir, portfolio: parentManifest, behaviorId: "p" }, outDir: join(root, "refresh") }),
    ).rejects.toMatchObject({ code: "missing-artifact" })
  }, 60_000)
})
