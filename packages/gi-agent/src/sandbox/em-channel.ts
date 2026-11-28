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
 * em-channel — 引擎 `ExposedMutation` 归档通道（`game_state_log.json` 的 `x` 字段）。
 *
 * ## 为什么需要它
 *
 * `game_state_log.json` 的 `e` 字段只承载 **`StateMutator` 的 pause 队列**（core
 * `mutator.ts` 的 `_mutationsToBePause` → `onPause` 的 `stateMutations`），而
 * `ExposedMutation`（下称 EM）走的是**另一条队列**：`mutator.ts` 的
 * `_mutationsToBeNotified` + `notify(opt)` 的 `opt.mutations`，经
 * `Game.notifyOneImpl` 逐侧送进 `PlayerIO.notify({ mutation, state })`。
 * 这条流里有 `e` 拿不到的两类原子事件：
 *
 * - `skillUsed`（`skill_executor.ts:158-172`，含 `callerId` / `callerDefinitionId` /
 *   `skillType` / `triggeredOn`）——状态/召唤物/装备触发技能时 `callerId` = 其**所属卡实例**
 *   （`callerArea.cardId`），是实例级归属的直接证据；`e` 里永远没有它。
 * - `handleEvent`（`skill_executor.ts:331-354`，事件的 open/close 一对）、`damage`
 *   （`mutator.ts:620-712`）、`applyAura` / `resetDice` / `createAttachment` 等——`e` 的
 *   pause 队列里对应的原始 Mutation 大多被 `exposeMutation` 折叠成 `null`（如
 *   `pushPhaseDamageLog`），故只能从 EM 侧读到「事件/效果发生过」这一层。
 *
 * 因此本模块在 **gi-agent 侧的接缝**（`SandboxRunner` 包装 `PlayerIO.notify`）做一条
 * **只读 tee**：把 EM 流按暂停点切段，段 k 与 `log[k].e` 逐条并列落盘。core 未改一行。
 *
 * ## 与 `e` 的对齐口径（硬约束，读侧必须照此解释）
 *
 * 一次 `notifyAndPause(opt)` 先 `notify(opt)` 再 `onPause(...)`；两条队列各自「取走自上次
 * 边界以来的全部内容」（`createNotifyInternalOption` / `createPauseInternalOption` 共用同一批
 * `mutate()` 写入）。因此**两次 `onPause` 之间**送达的全部 notify 批，拼起来恰好与下一个条目
 * 的 `e` 描述同一区间。故：
 *
 * - 批 k（`log[k].x`）⊇ 区间 (pause k−1, pause k] 内 `PlayerIO.notify` 送来的全部 EM（按送达
 *   顺序拼接，不重排、不去重）；
 * - `log[0]` 是开局初始快照（`notifyAndPause({force:true})`），批 0 为空——与 `e[0]` 同构。
 *
 * ## 逐侧与去重（notify 是逐侧的）
 *
 * `Game.notifyOneImpl` 对两侧各发一次（`mutatorNotifyHandler` 的 `for (const i of [0,1])`），
 * 同一批 `opt.exposedMutations` 两侧**内容相同**，唯一差异 = `exposeMutation(who, m)` 对
 * 「对手手牌里的实体」做的 `hidden` 遮蔽（`io.ts` 的 `createEntity` 分支）。因此本通道
 * **只 tee 0 号侧**（`side: 0`），口径声明：
 *
 * - 每条 EM 的 `who` / 实体 id 都是**绝对座位号 / 全局 id**（`exposeMutation` 不翻转），
 *   故「本侧/对手」由读侧自带 `side` 判定，通道不做视角翻转；
 * - 唯一的信息损失 = 对手手牌的实体内容（落为 hidden 标记），对「以自己打出的卡实例为源」
 *   的归属**无影响**——与既有 `plan_trace` / `PlanPlayerIO` 的逐侧捕获惯例同源。
 *
 * ## 落盘格式（additive / 可选，旧产物无该字段）
 *
 * ```
 * {
 *   "v": "<core 版本>", "store": [...], "log": [{ "s": …, "e": [...], "r": …,
 *                                              "x"?: {"$": <通道 store 下标>} }],
 *   "gv": "<数据版本>",
 *   "xs": { "header": {...}, "store": [...], "tail"?: {"$": …} }
 * }
 * ```
 *
 * - `x` 与 `e` **并列**：该条目在暂停区间内收到的 EM 批；没有 EM 的条目**不落 `x`**。
 * - `xs.store` 是通道**专用 store**（索引空间与主 store 独立），`xs.header.schema` 标
 *   `"gi-agent.em-channel/1"`。
 * - 复用同一套序列化机器：`x` 的载荷由 **`serializeGameStateLog` 自身**产出（把「一批 EM」
 *   包成一个伪快照 `{ em, players: [], extensions: [] }` 交它序列化），读侧用
 *   **`deserializeGameStateLog` 自身**还原（两个空数组让 core 的 player/extension 遍历空转，
 *   从而不改 core 的 log schema 与反序列化代码）。故 `__definition` → `{$$, id}`、
 *   共享对象 → `{"$": n}` 这些既有惯例**逐条继承**，定义对象在通道 store 内同样去重。
 * - `xs.tail` 只在「最后一个暂停点之后仍有 EM」时落键（正常应为 0；读侧单列，不混入批）。
 *
 * ## 行为零扰动
 *
 * tee 只旁听：`notify` 原样转发给被包装的 IO，`rpc` 直通，通道自身不调用任何引擎 API、
 * 不改 state、不参与决策。开/关由 `SandboxRunner.runOne` 的 `captureEmChannel` 旗标控制
 * （`plan:batch` 侧 = config 键 `emChannel`，缺省关）。
 */

import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  serializeGameStateLog,
  type GameData,
  type GameStateLogEntry,
  type Notification,
  type PbExposedMutation,
  type PlayerIO,
} from "@gi-tcg/core"

/** 通道 schema 版本（与 `xs.header.schema` 同源；改格式必须升版本号） */
export const EM_CHANNEL_SCHEMA = "gi-agent.em-channel/1" as const

/** 通道批 = 引擎送达本侧的 EM 序列（pb 形态，`{$case, value}` 包在 `mutation` 里） */
export type EmMutation = PbExposedMutation
export type EmBatch = readonly EmMutation[]

/** 写端自报读数（读侧必须独立重数，二者口径在 CHANNEL.md 自检节对账） */
export interface EmChannelHeader {
  schema: typeof EM_CHANNEL_SCHEMA
  /** 被 tee 的侧（见模块头的「逐侧与去重」） */
  side: 0
  /** 批的切分口径：两次 `onPause` 之间的全部 `notify`，按送达顺序拼接 */
  batchBasis: "pause-interval"
  /** 落盘的批数（= 带 `x` 的 state log 条目数） */
  batches: number
  /** 批内 EM 总条数 */
  mutations: number
  /** tee 侧收到的 `notify` 调用总数（含空批） */
  notifyCalls: number
  /** 其中 `mutation.length === 0` 的次数（空批不落 `x`） */
  emptyNotifyCalls: number
  /** 逐 case 计数（`$case` → 条数；写端读数） */
  cases: Record<string, number>
  /** 最后一个暂停点之后的 EM 条数（落 `xs.tail`；正常 0） */
  trailing: number
  /** 生成时的 core 版本（= 产物 `v`，便于跨版本对齐） */
  coreVersion: string
}

export interface SerializedEmChannel {
  header: EmChannelHeader
  /** 通道专用 store（`x` 的引用解析在其中） */
  store: unknown[]
  /** 尾批（仅当 header.trailing > 0 时落键） */
  tail?: unknown
}

/** 通道宿主产物的结构面（`serializeGameStateLog` 的返回值 + `gv` + 可选 `x`） */
export interface EmChannelHostEntry {
  readonly s: unknown
  readonly e: readonly unknown[]
  readonly r: boolean
  readonly x?: unknown
}

export interface EmChannelHostProduct {
  readonly v: string
  readonly store: readonly unknown[]
  readonly log: readonly EmChannelHostEntry[]
}

/**
 * 写端通道状态：包装 IO 做只读 tee，并在暂停点切段。
 *
 * 生命周期：`runOne` 每局新建一个，`tee(ios[0])` 一次，每个 `onPause` 调一次
 * `takeBatch()`，结束后 `attachEmChannel(...)` 落盘。
 */
export class EmChannelColumns {
  private pending: EmMutation[] = []
  private notifyCalls = 0
  private emptyNotifyCalls = 0
  private batchCount = 0
  private mutationCount = 0
  private cases: Record<string, number> = {}

  /** 被 tee 的侧（口径常量；见模块头） */
  readonly side = 0 as const

  /**
   * 包装 IO：`notify` 旁听 + 原样转发，`rpc` 直通。
   * 其余成员（如 `attachGameContext`）不在 `PlayerIO` 契约内——调用方须在 tee **之前**
   * 注入（`SandboxRunner.runOne` 的顺序即如此），故这里不转发未知成员。
   */
  tee(io: PlayerIO): PlayerIO {
    return {
      notify: (notification: Notification): void => {
        this.capture(notification)
        io.notify(notification)
      },
      rpc: (request) => io.rpc(request),
    }
  }

  private capture(notification: Notification): void {
    this.notifyCalls++
    const mutations = notification.mutation ?? []
    if (mutations.length === 0) {
      this.emptyNotifyCalls++
      return
    }
    for (const em of mutations) {
      const caseName = em?.mutation?.$case ?? "undefined"
      this.cases[caseName] = (this.cases[caseName] ?? 0) + 1
      this.mutationCount++
      this.pending.push(em)
    }
  }

  /** 暂停点：取走区间内的批；没有 EM 时返回 `null`（该条目不落 `x`） */
  takeBatch(): EmBatch | null {
    if (this.pending.length === 0) return null
    const batch = this.pending
    this.pending = []
    this.batchCount++
    return batch
  }

  /** 最后一个暂停点之后仍未取走的 EM 条数（正常 0） */
  get trailingCount(): number {
    return this.pending.length
  }

  /** 尾批（仅供落盘；调用后残量清零） */
  takeTrailing(): EmBatch | null {
    if (this.pending.length === 0) return null
    const batch = this.pending
    this.pending = []
    return batch
  }

  header(coreVersion: string = CURRENT_VERSION): EmChannelHeader {
    return {
      schema: EM_CHANNEL_SCHEMA,
      side: this.side,
      batchBasis: "pause-interval",
      batches: this.batchCount,
      mutations: this.mutationCount,
      notifyCalls: this.notifyCalls,
      emptyNotifyCalls: this.emptyNotifyCalls,
      cases: { ...this.cases },
      trailing: this.trailingCount,
      coreVersion,
    }
  }
}

export function createEmChannelColumns(): EmChannelColumns {
  return new EmChannelColumns()
}

/** 伪快照的固定骨架：让 core 的反序列化遍历（players / extensions）空转 */
interface EmPayloadHost {
  em: EmBatch
  players: never[]
  extensions: never[]
}

function payloadHostOf(batch: EmBatch): EmPayloadHost {
  return { em: batch, players: [], extensions: [] }
}

/**
 * 把通道批挂进 state log 产物：**additive**——没有 EM 的条目原样不动，旧条目字段不变，
 * 只新增并列的 `x`（每批一条）与顶层 `xs`（header + 通道 store）。
 *
 * 序列化完全交给 `serializeGameStateLog`（同一台机器）：把每个非空批包成伪快照后再交它，
 * 得到 `{ store, log }`；`log[k].s` 即该批的 store 引用，原样作为条目 `x`。
 */
export function attachEmChannel<T extends EmChannelHostProduct>(
  product: T,
  batches: readonly (EmBatch | null)[],
  columns: EmChannelColumns,
  tail: EmBatch | null = null,
  coreVersion: string = CURRENT_VERSION,
): T & { xs: SerializedEmChannel } {
  const carriers: { index: number; batch: EmBatch }[] = []
  batches.forEach((batch, index) => {
    if (batch !== null && batch.length > 0) carriers.push({ index, batch })
  })
  const fakeEntries: GameStateLogEntry[] = [
    ...carriers.map(({ batch }) => ({
      state: payloadHostOf(batch) as unknown as GameStateLogEntry["state"],
      canResume: false,
    })),
    ...(tail !== null && tail.length > 0
      ? [{
          state: payloadHostOf(tail) as unknown as GameStateLogEntry["state"],
          canResume: false,
        }]
      : []),
  ]
  const overflow = carriers.find(({ index }) => index >= product.log.length)
  if (overflow !== undefined) {
    // 不变量：批 k ↔ state log 条目 k（两者在同一个 onPause 里成对 push）。越界即调用方
    // 传错了数组，宁可在**落盘前**失败，也不写出一条无处解释的通道记录。
    throw new Error(
      `[em-channel] 批与 state log 条目不对齐：批下标 ${overflow.index} 超出条目数 ${product.log.length}`,
    )
  }
  const doc = serializeGameStateLog(fakeEntries)
  const log: EmChannelHostEntry[] = product.log.map((entry) => ({ ...entry }))
  carriers.forEach(({ index }, k) => {
    log[index] = { ...log[index], x: doc.log[k].s }
  })
  const header = columns.header(coreVersion)
  const xs: SerializedEmChannel = {
    header,
    store: doc.store,
  }
  if (tail !== null && tail.length > 0) {
    xs.tail = doc.log[doc.log.length - 1].s
    // 尾批在 `takeTrailing()` 时已离开 pending ⇒ 以实参为准回填计数（否则恒 0）
    header.trailing = tail.length
  }
  return { ...product, log, xs }
}

export interface EmChannelReadResult {
  /** 旧产物（无 `xs`）⇒ `null` */
  header: EmChannelHeader | null
  /** 与 state log 等长；`null` = 该条目区间内没有 EM */
  batches: (EmBatch | null)[]
  /** 尾批（正常 `null`） */
  tail: EmBatch | null
  /** 产物是否携带通道（读写口径判据） */
  present: boolean
}

/**
 * 读侧：用 `deserializeGameStateLog` 还原通道批（与写侧同一台机器，`$$` / `$` 惯例一致）。
 * 旧产物（无 `xs`）⇒ `present: false` + 全 `null`，不抛错、不猜测。
 */
export function readEmChannel(data: GameData, product: unknown): EmChannelReadResult {
  const raw = product as {
    log?: unknown
    xs?: { header?: unknown; store?: unknown; tail?: unknown }
  } | null
  const logEntries = Array.isArray(raw?.log) ? (raw?.log as EmChannelHostEntry[]) : []
  const empty: EmChannelReadResult = {
    header: null,
    batches: logEntries.map(() => null),
    tail: null,
    present: false,
  }
  const xs = raw?.xs
  if (xs === undefined || xs === null || !Array.isArray(xs.store)) return empty
  const carriers: { index: number; x: unknown }[] = []
  logEntries.forEach((entry, index) => {
    if (entry !== null && typeof entry === "object" && entry.x !== undefined) {
      carriers.push({ index, x: entry.x })
    }
  })
  const tailPresent = xs.tail !== undefined
  const refs: { s: unknown; e: never[]; r: boolean }[] = [
    ...carriers.map(({ x }) => ({ s: x, e: [] as never[], r: false })),
    ...(tailPresent ? [{ s: xs.tail, e: [] as never[], r: false }] : []),
  ]
  const restored = refs.length === 0
    ? []
    : deserializeGameStateLog(data, {
        v: typeof product === "object" && product !== null && "v" in product && typeof (product as { v?: unknown }).v === "string"
          ? (product as { v: string }).v
          : "",
        store: xs.store as unknown[],
        log: refs,
      })
  const batches: (EmBatch | null)[] = logEntries.map(() => null)
  carriers.forEach(({ index }, k) => {
    const payload = restored[k]?.state as unknown as { em?: EmBatch } | undefined
    batches[index] = payload?.em ?? null
  })
  const tail = tailPresent
    ? ((restored[restored.length - 1]?.state as unknown as { em?: EmBatch } | undefined)?.em ?? null)
    : null
  return {
    header: (xs.header ?? null) as EmChannelHeader | null,
    batches,
    tail,
    present: true,
  }
}

/** 逐 case 计数（读侧独立重数用；与写端 `xs.header.cases` 应逐值相等） */
export function countEmCases(batches: readonly (EmBatch | null)[]): {
  cases: Record<string, number>
  mutations: number
  batches: number
} {
  const cases: Record<string, number> = {}
  let mutations = 0
  let nonEmpty = 0
  for (const batch of batches) {
    if (batch === null || batch.length === 0) continue
    nonEmpty++
    for (const em of batch) {
      const caseName = em?.mutation?.$case ?? "undefined"
      cases[caseName] = (cases[caseName] ?? 0) + 1
      mutations++
    }
  }
  return { cases, mutations, batches: nonEmpty }
}
