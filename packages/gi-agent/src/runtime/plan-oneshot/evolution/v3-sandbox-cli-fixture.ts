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
 * `v3-sandbox-cli-integration.test.ts` 的夹具（WP4：Tool 组的离线系统验收）。
 *
 * ## 只造三样东西，别的一律复用
 *
 * 1. **一棵原生 V2 草稿树**（真技能 id、真意图层）——沙盒的 `draft` 入参，必须过生产的
 *    `v3SandboxDraftIsPlanLike` 与意图网判据；
 * 2. **一条动作线**（`ActionSpecV1[]`，真技能 id）——`dry_run_opening` / `simulate_line` 的入参；
 * 3. **一个可编排的 loopback 端点**——模型回复要能**依赖上一轮真实沙盒回注**（"响应导致修正"
 *    的因果链只在回复是回注的函数时才成立，静态脚本证明不了这件事）。
 *
 * 牌组事实、公开设计说明（TH）、离线 env 全部复用 WP2/WP3 已有夹具：
 * `deckFactsOf` / `publicDesignNoteOf`（`v3-population-cli-fixture.ts`）与
 * `V3_SMOKE_OUR_DECK` / `V3_SMOKE_DEFAULT_MODEL`（`scripts/ops/v3-smoke-inputs.ts`），
 * 本文件**不复制**它们的实现。
 *
 * ## 为什么端点是自己写的而不是直接用 `v3-mock-llm.ts`
 *
 * `startMockLlm` 的回复是**静态脚本**（数组），而本测试的判据是"**这条**修正来自**上一轮
 * 真实沙盒读数**"。因此这里需要一个"按请求即时生成回复"的钩子。传输层的三条硬保证
 * （只绑 127.0.0.1 / 只服务 `/chat/completions` / 逐次派发留档）与 WP2 完全同口径，不放松。
 */

import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { V3_SMOKE_DEFAULT_MODEL, V3_SMOKE_OUR_DECK } from "../../../../scripts/ops/v3-smoke-inputs.js"
import { buildCardFaceTable } from "../card-face-table.js"
import type { ActionSpecV1 } from "../game-plan-v1.js"
import {
  deckFactsOf,
  publicDesignNoteOf,
  type V3CliDeckFacts,
} from "./v3-population-cli-fixture.js"

/** 离线数据面钉死的版本（与 `RepositoryAuthorAssets` 的唯一支持版本同源） */
export const V3_SANDBOX_GAME_VERSION = "v4.0.0"

/** 己方牌表分享码（复用 WP2/WP3 的同一副牌） */
export const V3_SANDBOX_DECK = V3_SMOKE_OUR_DECK

/** 离线 smoke 模型名（loopback 端点只认它；不是任何真实供应商路由） */
export const V3_SANDBOX_MODEL = V3_SMOKE_DEFAULT_MODEL

/** 本副牌的真实事实（角色 / 主动技能 / 关键牌），由分享码与版本数据推导 */
export function sandboxDeckFacts(): V3CliDeckFacts {
  return deckFactsOf(V3_SANDBOX_DECK, V3_SANDBOX_GAME_VERSION)
}

/** 一条 `useSkill` 动作规格（技能 id 必须是真的：沙盒会拿它跟引擎动作表比对） */
export function useSkillSpec(skillDefId: number): ActionSpecV1 {
  return { action_case: "useSkill", skill_def_id: skillDefId }
}

/**
 * 一条动作线：首发角色的两个主动技能 + 收尾。
 *
 * 只用**真技能 id**（`deckFactsOf` 从版本数据里认领过归属），否则沙盒会以
 * `engine_limit` / 动作表不认 拒掉整条线，测试就变成在验错别字。
 */
export function sandboxLineOf(facts: V3CliDeckFacts, openerIndex = 0): ActionSpecV1[] {
  const opener = facts.openers[openerIndex]!
  const skills = facts.initiativeSkills[opener]!
  return [useSkillSpec(skills[0]!), useSkillSpec(skills[1]!), { action_case: "declareEnd" }]
}

/**
 * 模型在沙盒命令里声明的**己方手牌**（卡牌 defId）。
 *
 * 取本副牌里真实存在的关键牌：沙盒会核对"手牌必须来自己方牌表、且多重集不超过牌表
 * 携带张数"，编出来的 defId 会被判 `invalid-deck`。只放一张，避免与携带张数纠缠。
 */
export function sandboxOwnHand(facts: V3CliDeckFacts): number[] {
  return [facts.keyCard]
}

/** 模型在沙盒命令里声明的**己方骰面**（core DiceType；8 = 万能）。8 颗 = 引擎回合初值。 */
export function sandboxOwnDice(count = 8): number[] {
  return Array.from({ length: count }, () => 8)
}

/**
 * 一条完整的沙盒命令（文本 JSON 协议；`action` 由协议层吃掉，其余键是闭集）。
 *
 * 所有用例共用这一个构造点：协议一旦新增必填键（例如 `ownDice` 从可选变必填），
 * 只需改这里，而不是散落在每个断言里。
 */
export function sandboxCommandOf(input: {
  readonly facts: V3CliDeckFacts
  readonly tool?: "dry_run_opening" | "simulate_line"
  readonly steps: readonly ActionSpecV1[]
  readonly rounds?: 1 | 2
  readonly ownDice?: readonly number[]
  readonly reason?: string
}): Record<string, unknown> {
  const tool = input.tool ?? "dry_run_opening"
  return {
    action: "sandbox",
    tool,
    ...(tool === "dry_run_opening" ? { opening: [...input.steps] } : { line: [...input.steps] }),
    ownHand: sandboxOwnHand(input.facts),
    ownDice: [...(input.ownDice ?? sandboxOwnDice())],
    ...(input.rounds !== undefined ? { rounds: input.rounds } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  }
}

/**
 * 一棵**可装载**的原生 V2 草稿树。
 *
 * 约束全部来自生产的判据，不是为了测试方便：
 * - 意图层非空，每个 intent 至少一条局部规则（空壳会被意图网判据拒）；
 * - 出边 `to` 指向本树真实存在的 intent（边闭合）；
 * - `entry_when` 只留在 setup（两个恒真入口会互相遮蔽）；
 * - 规则字段（`dice.total` / `self.active.defId` / `hand.hasCard.<defId>`）都是真字段。
 */
export function buildSandboxDraft(input: {
  readonly facts: V3CliDeckFacts
  readonly openerIndex?: number
  /** 骰闸（沙盒回注会驱动模型改这个值，所以它必须出现在产物里） */
  readonly diceGate?: number
  readonly author?: string
  /** Single 层：留空 `chooseActive` 以继承 General 首发（原样重述会被判 blocking） */
  readonly inheritOpening?: boolean
}): Record<string, unknown> {
  const facts = input.facts
  const openerIndex = input.openerIndex ?? 0
  const opener = facts.openers[openerIndex]!
  const skills = facts.initiativeSkills[opener]!
  const pivotCharacter = facts.openers[(openerIndex + 1) % facts.openers.length]!
  const pivotSkill = facts.initiativeSkills[pivotCharacter]![0]!
  const keyCardField = `hand.hasCard.${facts.keyCard}`
  const diceGate = input.diceGate ?? 3
  const face = buildCardFaceTable({ gameVersion: facts.gameVersion }).get(skills[0]!)
  const totalCost = face?.costs?.filter((c) => c.element !== "energy").reduce((sum, c) => sum + c.count, 0) ?? 3
  const elemCost = face?.costs?.find((c) => c.element !== "unaligned" && c.element !== "same" && c.element !== "energy")
  return {
    version: "GamePlanV2",
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: input.author ?? "wp4-sandbox-fixture",
    context: {
      deckCode: facts.deckCode,
      opponent: { kind: "unknown_deck" },
      gameVersion: facts.gameVersion,
    },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.3, keyThreats: [] },
    opening: {
      chooseActive: input.inheritOpening === true
        ? []
        : [{ characterDefId: opener, reason: "首发铺元素附着" }],
      mulligan: [],
      reroll: [],
    },
    phases: [],
    rules: [
      {
        priority: 10,
        when: [
          { field: "dice.total", op: ">=", value: diceGate },
          ...(diceGate > totalCost && elemCost !== undefined
            ? [{ field: `dice.${elemCost.element}+omni`, op: ">=", value: elemCost.count }]
            : []),
        ],
        then: { action_case: "useSkill", skill_def_id: skills[0]! },
        reason: "开局用元素技能挂附着",
      },
      {
        priority: 90,
        when: [],
        then: { action_case: "declareEnd" },
        reason: "收尾（无规则覆盖时结束回合）",
      },
    ],
    fallback: { policy: "conservative" },
    intents: [
      {
        id: "setup",
        label: "抢占场面",
        entry_priority: 2000,
        entry_when: [{ field: keyCardField, op: "==", value: true }],
        rules: [
          {
            priority: 10,
            when: [{ field: "self.active.defId", op: "==", value: opener }],
            then: { action_case: "useSkill", skill_def_id: skills[0]! },
            reason: "首发在场时先开元素技能",
          },
        ],
        next: [{ condition: [{ field: "dice.total", op: ">=", value: 8 }], to: "pivot", priority: 10 }],
      },
      {
        id: "pivot",
        label: "转向消耗",
        entry_priority: 1000,
        rules: [
          {
            priority: 10,
            when: [{ field: "dice.total", op: ">=", value: 2 }],
            then: { action_case: "useSkill", skill_def_id: pivotSkill },
            reason: "资源见底时用副轴技能占住行动权",
          },
        ],
      },
    ],
  }
}

/** 公开设计说明（TH，200–300 计量词）——种群算子的必填自述 */
export function sandboxThoughtSummary(): string {
  return publicDesignNoteOf()
}

// ── 可编排的 loopback 端点（回复依赖上一轮真实回注）──────────────────────────

/** 一次已记录的派发 */
export interface ScriptedChatRequest {
  readonly index: number
  readonly path: string
  readonly method: string
  readonly model: string | null
  readonly messages: readonly { readonly role: string; readonly content: string }[]
  /** 最近一条 user 正文（沙盒回注就落在这里） */
  readonly lastUser: string
}

export interface ScriptedChatServer {
  /** 写进子进程/进程 env 的 `OPENAI_BASE_URL` */
  readonly url: string
  readonly requests: readonly ScriptedChatRequest[]
  readonly rejectedPathCount: number
  readonly rejectedMethodCount: number
  close(): Promise<void>
}

export interface ScriptedChatOptions {
  /**
   * 第 `turnIndex` 轮（该会话内 0 基）的回复正文。
   *
   * 入参带**全部历史消息**：沙盒回注就在上一轮 user 里，因此回复可以真正依赖它
   * （"响应导致修正"的因果链）。
   */
  reply: (input: {
    readonly turnIndex: number
    readonly messages: readonly { readonly role: string; readonly content: string }[]
    readonly lastUser: string
  }) => string
  /** 单模型名（缺省 = 离线 smoke 模型） */
  readonly model?: string
  /**
   * 会话键（缺省 = **system 正文指纹**）。
   *
   * 为什么要可注入：两条生产路径的"会话"形态不同——
   * - **算子**（`insightMappingRaw` 等）每轮把整段对话折叠成**一条** user 消息，
   *   首条 user 每轮都变；用"system+首条 user"会一轮一个新会话（工具命令会被重复派发）。
   *   因此算子路径必须只用 system 指纹。
   * - **author 子进程**的 General 与 Single 两阶段**共用同一份 system**，区别只在
   *   user 段（Single 带 `# Opponent deck (known, …)`）；只用 system 会让两个阶段撞键。
   *   因此子进程路径要按 user 段分流。
   */
  readonly sessionKeyOf?: (input: {
    readonly systemContent: string
    readonly firstUser: string
    readonly messages: readonly { readonly role: string; readonly content: string }[]
  }) => string
}

const CHAT_PATH = "/chat/completions"

function messagesOf(body: unknown): { role: string; content: string }[] {
  if (typeof body !== "object" || body === null) return []
  const raw = (body as { messages?: unknown }).messages
  if (!Array.isArray(raw)) return []
  const out: { role: string; content: string }[] = []
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue
    const role = typeof (item as { role?: unknown }).role === "string" ? (item as { role: string }).role : "user"
    const content = typeof (item as { content?: unknown }).content === "string" ? (item as { content: string }).content : ""
    out.push({ role, content })
  }
  return out
}

function readBody(request: IncomingMessage, limitBytes: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > limitBytes) {
        rejectBody(new Error(`request body exceeds ${limitBytes} bytes`))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf-8")))
    request.on("error", rejectBody)
  })
}

/**
 * 起一个只绑 loopback 的 OpenAI 兼容端点，回复由回调按请求即时生成。
 *
 * 三条硬保证与 WP2 的 `startMockLlm` 同口径：只绑 127.0.0.1、只服务 `/chat/completions`
 * 的 POST、每次派发留档。
 */
export async function startScriptedChatServer(options: ScriptedChatOptions): Promise<ScriptedChatServer> {
  const requests: ScriptedChatRequest[] = []
  const cursors = new Map<string, number>()
  let rejectedPathCount = 0
  let rejectedMethodCount = 0
  const model = options.model ?? V3_SMOKE_DEFAULT_MODEL

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const path = (request.url ?? "").split("?")[0] ?? ""
      if (path !== CHAT_PATH) {
        rejectedPathCount += 1
        response.writeHead(404, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ error: { message: `endpoint only serves ${CHAT_PATH}` } }))
        return
      }
      if (request.method !== "POST") {
        rejectedMethodCount += 1
        response.writeHead(405, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ error: { message: "POST required" } }))
        return
      }
      const raw = await readBody(request, 32 * 1024 * 1024)
      const body = JSON.parse(raw) as Record<string, unknown>
      const messages = messagesOf(body)
      const lastUser = [...messages].reverse().find((message) => message.role === "user")?.content ?? ""
      // 会话键 = **system + 首条 user** 的指纹。
      // 只取 system 不够：author 的 General 与 Single 两阶段共用同一份 system 提示词，
      // 区别只在 user 段（Single 会附加 `# Opponent deck (known, …)`）。不区分就会让
      // Single 接着 General 的游标往下读，首轮直接变成 draft（生产侧判 out-of-order）。
      const system = messages.find((message) => message.role === "system")?.content ?? ""
      const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
      // 缺省 = system 正文指纹（算子路径的正确口径：它每轮只有一条 user，且每轮都变）。
      const sessionKey = options.sessionKeyOf !== undefined
        ? options.sessionKeyOf({ systemContent: system, firstUser, messages })
        : createHash("sha256").update(system).digest("hex").slice(0, 16)
      const turnIndex = cursors.get(sessionKey) ?? 0
      cursors.set(sessionKey, turnIndex + 1)
      const index = requests.length
      requests.push({
        index,
        path,
        method: request.method ?? "",
        model: typeof body.model === "string" ? body.model : null,
        messages,
        lastUser,
      })
      const content = options.reply({ turnIndex, messages, lastUser })
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({
        id: `scripted-${index}`,
        object: "chat.completion",
        model: typeof body.model === "string" ? body.model : model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: Math.max(1, Math.ceil(messages.reduce((sum, message) => sum + message.content.length, 0) / 4)),
          completion_tokens: Math.max(1, Math.ceil(content.length / 4)),
          total_tokens: Math.max(1, Math.ceil(content.length / 4)) + 1,
        },
      }))
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }))
    })
  })

  await new Promise<void>((resolveListening, rejectListening) => {
    server.once("error", rejectListening)
    // 只绑 loopback：本机之外连不上
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.removeListener("error", rejectListening)
      resolveListening()
    })
  })
  const address = server.address() as AddressInfo | null
  if (address === null || typeof address === "string") {
    await new Promise<void>((done) => server.close(() => done()))
    throw new Error("scripted chat server could not resolve its listening port")
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    get requests() { return requests },
    get rejectedPathCount() { return rejectedPathCount },
    get rejectedMethodCount() { return rejectedMethodCount },
    close: () => new Promise<void>((done, fail) => {
      server.close((error) => (error ? fail(error) : done()))
    }),
  }
}
