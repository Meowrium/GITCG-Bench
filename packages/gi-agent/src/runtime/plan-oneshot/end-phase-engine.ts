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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * end-phase-engine — `endPhase.ifBothEndNow.*` 的**引擎执行臂**：在一份**经认证的公开克隆**上
 * 真跑一次 0 动作结束阶段。
 *
 * ## 与静态臂的分工
 *
 * - `end-phase-projection.ts`（静态臂，同步纯函数）：只用 defId + 版本数据讲证据，给**上界**，
 *   永不触碰隐藏区；代价是一批实体只能落 `unknown`。
 * - 本文件（引擎臂，异步）：对**通过认证**的公开克隆真跑 `Game` 的 `endPhase`，于是
 *   `onRoundEnd` 触发、条件判定、触发顺序都由引擎自己算；`supportFired` 是"这一拍到底结算没
 *   结算"的**实测**结论，不是"定义里有结束阶段技能"。
 *
 * ## 三条硬边界（越界即错）
 *
 * 1. **不自己重建、不克隆活动状态**：克隆只能由生产侧 `openPublicCloneFromView` 提供（注入为
 *    {@link PublicCloneOpener}），且必须**认证全认**。`ok:false` / 缺认证 / 认证非全认 /
 *    缺 `clone.state` ⇒ 直接 `unknown`（fail closed）。本模块**不接受** `stateProvider()` 的
 *    活动状态，也不对任何已有 `GameState` 做"涂抹"。
 * 2. **随机与墙钟都不得影响结论**：跑完比对 `state.iterators.random` 是否变化，变了（这次
 *    结束阶段真消费了随机数）⇒ `unknown`。这条只是**反例探测**——两次不同种子得到相同结果
 *    不构成"与随机无关"的证明，所以不用它放行，只用来否决。`timeoutMs` 仅兜底中断，超时即
 *    `unknown`，不放行部分结果；本模块不读时钟、不读环境变量。
 * 3. **非 action RPC 一律弃权**：开局三节 / 重投 / 选人 / 选牌 / 衍生骰面 / 阵亡补位 / 主动
 *    换人等任何"需要替玩家做选择"的时机都不猜——出现即整次 `unknown`。求解器与字段因此
 *    不会拿到一个被本臂悄悄替对手做过选择的读数。
 *
 * ## 与 fields.ts 的接口
 *
 * 字段求值同步，故本臂结果必须**预计算**后作为纯值注入 `ctx.endPhaseSnapshot`（见 `fields.ts`
 * 的同名字段）。缓存 key 建议直接用现有的 `planStateSignature(state)`。
 */

import { Game, GiTcgError, type GameData, type GameState, type PlayerIO } from "@gi-tcg/core"
import { planStateSignature, type PbViewState } from "./fields.js"

/**
 * 生产侧公开克隆的**认证形状**。
 *
 * 只认这些字段：`state` 可跑，`certification.full === true` 才放行。认证口径由提供方定义；
 * 本模块只做 fail-closed 判定。完整认证对象可放 `raw`，会原样透传进结果供 trace 对账。
 */
export interface PublicCloneResult {
  readonly ok: boolean
  /** `ok === true` 时必给：可直接 `new Game(clone.state)` 的引擎状态 */
  readonly clone?: { readonly state: GameState }
  /** 认证结果：**只**在 `full === true` 时放行（缺字段 / false / 其它形状一律弃权） */
  readonly certification?: { readonly full?: boolean; readonly raw?: unknown }
  /** `ok === false` 时的原因码（原样透传进 `reason`） */
  readonly reason?: string
}

/** 生产侧克隆入口（`openPublicCloneFromView` 的注入形态） */
export type PublicCloneOpener = (input: {
  view: PbViewState
  side: 0 | 1
  data: GameData
}) => Promise<PublicCloneResult> | PublicCloneResult

/** 一笔归因证据（可直接落 trace.json） */
export interface EndPhaseEngineEvidence {
  /** 结算的结束阶段技能 defId */
  readonly skillDefId: number
}

/** 单个支援实例的触发判定 */
export interface EndPhaseSupportFired {
  /** 该支援所属侧 */
  readonly side: 0 | 1
  /** 该支援在**克隆状态**里的实例 id（同一次运行内稳定，可跨条目比较） */
  readonly instanceId: number
  /** 该支援的 definition id */
  readonly defId: number
  /** 本次结束阶段是否真的结算了它的结束阶段技能 */
  readonly fired: boolean
}

/** 引擎臂的结论 */
export interface EndPhaseEngineSnapshot {
  readonly status: "projected" | "unknown"
  /** 弃权原因码（`status === "unknown"` 时必有） */
  readonly reason?: string
  /** 对手出战角色在结束阶段跑完后的血量 */
  readonly opponentActiveProjectedHp?: number
  /**
   * 本次结束阶段里各支援实例的触发判定（**按 side + 实例 id + defId 三元组**给出）。
   *
   * 为什么必须是实例而不是 defId：同一 defId 可以同时出现在双方（例如双方都铺了同一个
   * 地点支援），只按 defId 归因会把"对手那份触发了"错记成"我这份触发了"。归因通道 =
   * core `skill_executor.ts` 的 `Using skill [skill:<id>]` + `skill caller: <state>` 两行
   * 日志，后者带 caller 的实例 id，故能定位到具体实例。
   *
   * 缺席（没有对应条目）= 无法归因 ⇒ 调用方落 `undefined`，**不得当 false**。
   */
  readonly supportFired?: readonly EndPhaseSupportFired[]
  /** 结束阶段里实际结算过的结束阶段技能 id（对账用） */
  readonly evidence?: readonly EndPhaseEngineEvidence[]
  /** 认证对象原样透传（trace 对账用；调用方不必解析） */
  readonly certification?: unknown
}

export interface EndPhaseEngineOptions {
  /** 生产侧公开克隆入口（**必传**；缺省 ⇒ 弃权，本模块不做任何自建重建） */
  openClone: PublicCloneOpener
  /** 只关心这些支援 defId 的触发判定（省略 = 视图里我方全部支援） */
  supportDefIds?: readonly number[]
  /** 墙钟兜底（毫秒，缺省 250）；超时即弃权 */
  timeoutMs?: number
  /** 超时时显式抛错（缺省 false，保留返回 `unknown: timeout` 的兼容行为） */
  failOnTimeout?: boolean
}

/** 墙钟兜底被触发且调用方要求失败时抛出的显式超时错误 */
export class EndPhaseEngineTimeoutError extends GiTcgError {
  constructor(readonly timeoutMs: number) {
    super(`End-phase engine projection timed out after ${timeoutMs} ms`, { omitLogs: true })
  }
}

/** `PlayerIO.rpc` 的响应形状（与 core 的 `Response` 同构；此处只做结构别名，避免再引一层类型） */
type GameRpcResponse = Awaited<ReturnType<PlayerIO["rpc"]>>

/** 驱动期的弃权信号 */
class EndPhaseAbstain extends Error {
  constructor(readonly reasonCode: string) {
    super(reasonCode)
  }
}

/**
 * 在**经认证的公开克隆**上真跑一次 0 动作结束阶段。
 *
 * 前置（任一不满足 ⇒ `unknown`）：`openClone` 存在且 `ok:true`；`certification.full === true`；
 * `clone.state` 存在。
 */
export async function projectEndPhaseOnEngine(
  input: { view: PbViewState; side: 0 | 1; data: GameData },
  opts: EndPhaseEngineOptions,
): Promise<EndPhaseEngineSnapshot> {
  if (typeof opts.openClone !== "function") {
    return { status: "unknown", reason: "no-clone-opener" }
  }
  const timeoutMs = opts.timeoutMs ?? 250
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([runAsync(input, opts, controller.signal), new Promise<EndPhaseEngineSnapshot>((resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        if (opts.failOnTimeout === true) {
          reject(new EndPhaseEngineTimeoutError(timeoutMs))
          return
        }
        resolve({ status: "unknown", reason: "timeout" })
      }, timeoutMs)
      const unrefable = timer as { unref?: () => void }
      unrefable.unref?.()
    })])
  } finally { clearTimeout(timer) }
}

async function runAsync(
  input: { view: PbViewState; side: 0 | 1; data: GameData },
  opts: EndPhaseEngineOptions,
  signal: AbortSignal,
): Promise<EndPhaseEngineSnapshot> {
  let game: Game | null = null
  const stop = () => game?.terminate()
  try {
    const opened = await opts.openClone({ view: input.view, side: input.side, data: input.data })
    if (!opened.ok) return { status: "unknown", reason: opened.reason ?? "clone-not-ok" }
    if (opened.certification?.full !== true) {
      // fail closed：半认的克隆会把未认证的自由度（隐藏信息/随机/衍生骰面）算进结果
      return { status: "unknown", reason: "clone-not-certified" }
    }
    const state = opened.clone?.state
    if (state === undefined) return { status: "unknown", reason: "clone-missing-state" }

    if (signal.aborted) return { status: "unknown", reason: "timeout" }
    game = new Game(state)
    signal.addEventListener("abort", stop, { once: true })
    const ready = Promise.withResolvers<BoundarySnapshot | undefined>()
    const boundary: MutableBoundary = { resolve: ready.resolve }
    installBoundary(game, boundary, input.side)
    attachIo(game)
    void game.start().then(() => ready.resolve(undefined), () => ready.resolve(undefined))
    const captured = await ready.promise
    if (captured === undefined) {
      // 要么跑了但没跨到结束阶段边界图（不该发生），要么被 IO 弃权打断
      return { status: "unknown", reason: "not-ended" }
    }
    if (captured.randomConsumed) {
      // 结束阶段消费了随机数 ⇒ 不能声称与隐藏信息无关（反例探测，不是证明）
      return { status: "unknown", reason: "random-consumed" }
    }
    return {
      status: "projected",
      opponentActiveProjectedHp: captured.opponentActiveHp,
      supportFired: captured.supportFired,
      evidence: captured.evidence,
      certification: opened.certification.raw,
    }
  } catch (error) {
    if (error instanceof EndPhaseAbstain) return { status: "unknown", reason: error.reasonCode }
    return { status: "unknown", reason: `game-error:${(error as Error)?.message ?? String(error)}` }
  } finally {
    signal.removeEventListener("abort", stop)
    try {
      game?.terminate()
    } catch { /* 已终止 */ }
  }
}

// ── 确定性边界：在 `stepRound` 这一刻截取读数并终止 ─────────────────────

/**
 * 边界的**判定点**：`core/src/game.ts` 的 `endPhase` 在全部结束阶段结算（`onEndPhase` →
 * 双方抽牌 → `onRoundEnd`）**之后**、进入下一回合之前，恰好发一条
 *
 * ```ts
 * this.mutate({ type: "stepRound" })
 * ```
 *
 * 故这里包一层公开的 `Game.mutate`：一旦看见 `stepRound` 就在**同一同步栈**内截取读数并
 * `terminate()`——控制流不会跑到下一回合的骰面/补位/换人，也不需要任何"等一会儿再看看"的
 * 墙钟轮询（墙钟只做兜底，不当真假判据）。
 */
interface MutableBoundary {
  resolve: (snapshot: BoundarySnapshot | undefined) => void
  snapshot?: BoundarySnapshot
}

interface BoundarySnapshot {
  opponentActiveHp: number
  randomConsumed: boolean
  supportFired: readonly EndPhaseSupportFired[]
  evidence: readonly EndPhaseEngineEvidence[]
}

interface InitialSupport {
  readonly side: 0 | 1
  readonly instanceId: number
  readonly defId: number
  readonly endPhaseSkillIds: readonly number[]
}

/** 跑之前快照双方支援实例（结束后它们可能已被弃置 / 用完 —— 那时再遍历就丢了实例） */
function snapshotInitialSupports(game: Game): InitialSupport[] {
  const out: InitialSupport[] = []
  for (const side of [0, 1] as const) {
    for (const support of game.state.players[side].supports) {
      out.push({
        side,
        instanceId: support.id,
        defId: support.definition.id,
        endPhaseSkillIds: support.definition.skills
          .filter((skill) => (skill as { triggerOn?: string }).triggerOn === "onEndPhase")
          .map((skill) => skill.id),
      })
    }
  }
  return out
}

function installBoundary(game: Game, boundary: MutableBoundary, side: 0 | 1): void {
  const originalMutate = game.mutate.bind(game)
  const initialRandom = game.state.iterators.random
  const startRound = game.state.roundNumber
  const initialSupports = snapshotInitialSupports(game)
  game.mutate = (mutation: Parameters<Game["mutate"]>[0]) => {
    originalMutate(mutation)
    if (boundary.snapshot !== undefined) return
    if ((mutation as { type?: string }).type !== "stepRound") return
    if (game.state.roundNumber === startRound) return
    const snapshot = captureBoundary(game, side, initialRandom, initialSupports)
    if (snapshot !== null) boundary.snapshot = snapshot
    boundary.resolve(snapshot ?? undefined)
    try {
      game.terminate()
    } catch { /* 已终止 */ }
  }
}

function captureBoundary(game: Game, side: 0 | 1, initialRandom: number, initialSupports: readonly InitialSupport[]): BoundarySnapshot | null {
  // 视角必须取**调用方 side**：`stepRound` 之后 `currentTurn` 可能已经翻转，用
  // `1 - currentTurn` 会在交替局把对手/自己算反（父级实测 bug）。
  const opponent = game.state.players[side === 0 ? 1 : 0]
  const active = opponent.characters.find((c) => c.id === opponent.activeCharacterId)
  if (active === undefined) return null
  const fired = attributeFiredSupportSkills(game, initialSupports)
  return {
    opponentActiveHp: active.variables.health,
    randomConsumed: game.state.iterators.random !== initialRandom,
    supportFired: fired.supportFired,
    evidence: fired.evidence,
  }
}

/**
 * 实例级归因：core 每结算一个技能写两行日志（`skill_executor.ts`）
 *
 * - `Using skill [skill:<skillId>]`
 * - `skill caller: <stringifyState(caller)>`（紧随其后，含 caller 实例 id）
 *
 * 按出现序配对即得「**哪个实例**的哪个技能真的结算了」。比"按 defId 看技能 id 出现过没有"
 * 强一档：同一 defId 在双方各有一份时不会互相污染。
 */
function attributeFiredSupportSkills(game: Game, initialSupports: readonly InitialSupport[]): {
  supportFired: EndPhaseSupportFired[]
  evidence: EndPhaseEngineEvidence[]
} {
  const state = game.state
  const declared = declaredEndPhaseSkillIds(state.data)
  const fired: Array<{ skillDefId: number; callerId: number | null }> = []
  const walk = (entries: readonly DetailLogEntryLike[]): void => {
    for (const entry of entries) {
      if (entry.env === "preview") continue
      const skillMatch = entry.type === "skill" && entry.env === "normal" ? SKILL_LOG_RE.exec(entry.value ?? "") : null
      if (skillMatch) {
        const caller = entry.children?.find(row => row.value?.startsWith(CALLER_LOG_PREFIX))
        fired.push({ skillDefId: Number(skillMatch[1]), callerId: callerIdOf(caller?.value ?? "") })
      }
      if (Array.isArray(entry.children)) walk(entry.children)
    }
  }
  if (!game.detailLog.length) return { supportFired: [], evidence: [] }
  walk(game.detailLog as readonly DetailLogEntryLike[])

  const endPhaseFired = fired.filter((row) => declared.has(row.skillDefId))
  const evidence = endPhaseFired
    .map((row) => row.skillDefId)
    .filter((id, index, all) => all.indexOf(id) === index)
    .sort((a, b) => a - b)
    .map((skillDefId) => ({ skillDefId }))

  const supportFired: EndPhaseSupportFired[] = []
  for (const support of initialSupports) {
    if (support.endPhaseSkillIds.length === 0) continue
    const ids = new Set(support.endPhaseSkillIds)
    const matched = endPhaseFired.filter((row) => ids.has(row.skillDefId))
    if (matched.length === 0) {
      // 真跑过、该技能的 id 没出现 ⇒ 确实没结算（证否）
      supportFired.push({ side: support.side, instanceId: support.instanceId, defId: support.defId, fired: false })
      continue
    }
    // 有结算记录但**无法定位调用实例** ⇒ 缺席（既不能算 true，也不能算 false）
    if (matched.some((row) => row.callerId === null)) continue
    const firedByThisInstance = matched.some((row) => row.callerId === support.instanceId)
    supportFired.push({
      side: support.side,
      instanceId: support.instanceId,
      defId: support.defId,
      fired: firedByThisInstance,
    })
  }
  return { supportFired, evidence }
}

/** `skill caller: <stringifyState>` 的前缀（core `skill_executor.ts`） */
const CALLER_LOG_PREFIX = "skill caller:"

/** Core stringifyState prints `[type:definitionId](instanceId)`. Only the instance identifies a caller. */
function callerIdOf(text: string): number | null {
  const match = /\[[^\]]+\]\((-?\d+)\)$/.exec(text)
  if (match === null) return null
  const id = Number(match[1])
  return Number.isFinite(id) ? id : null
}

/** 版本数据里全部「结束阶段」技能 id（确定集合；把日志读数收敛成不随抓取时机波动的证据） */
function declaredEndPhaseSkillIds(data: GameData): Set<number> {
  const ids = new Set<number>()
  for (const definition of data.entities.values()) {
    for (const skill of definition.skills) {
      if ((skill as { triggerOn?: string }).triggerOn === "onEndPhase") ids.add(skill.id)
    }
  }
  return ids
}

const SKILL_LOG_RE = /^Using skill \[skill:(\d+(?:\.\d+)?)\]/

interface DetailLogEntryLike {
  readonly env?: string
  readonly type?: string
  readonly value?: string
  readonly children?: readonly DetailLogEntryLike[]
}

// ── IO：只对 action 作答（双方各宣布结束），其余 RPC 一律弃权 ─────────────

/**
 * 只回答 `action`（选 declareEnd）；其余 RPC 一律弃权——那意味着要替某一方做选择
 * （开局三节 / 重投 / 选人 / 选牌 / 衍生骰面 / 补位 / 换人）。由于边界钩子在 `stepRound`
 * 当场就 terminate，正常路径不会走到下一回合的重投/选人，故不需要"结束后中性答复"特判。
 */
function attachIo(game: Game): void {
  const rpcResponse = (method: string, value: Record<string, unknown>) =>
    ({ response: { $case: method, value } }) as unknown as GameRpcResponse
  for (const who of [0, 1] as const) {
    game.players[who].io.rpc = async (request: unknown) => {
      const req = request as { request?: { $case?: string; value?: Record<string, unknown> } }
      const method = req.request?.$case ?? ""
      if (method !== "action") throw new EndPhaseAbstain(`non-action-rpc:${method}`)
      const actions = (req.request?.value?.action ?? []) as Array<{ action?: { $case?: string } }>
      const index = actions.findIndex((action) => action.action?.$case === "declareEnd")
      if (index < 0) throw new EndPhaseAbstain("non-action-rpc:no-declareEnd")
      return rpcResponse("action", { chosenActionIndex: index, usedDice: [] })
    }
  }
}

// ── 缓存入口（给 PlanPlayerIO / replay 复用）──────────────────────────────

const DATA_IDS = new WeakMap<object, number>()
let nextDataId = 1

function dataIdOf(data: GameData): number {
  const key = data as unknown as object
  const existing = DATA_IDS.get(key)
  if (existing !== undefined) return existing
  const id = nextDataId++
  DATA_IDS.set(key, id)
  return id
}

const END_PHASE_SNAPSHOT_CACHE = new Map<string, Promise<EndPhaseEngineSnapshot>>()
const END_PHASE_SNAPSHOT_CACHE_LIMIT = 2048

/**
 * **纯公开键**缓存：同一份公开视图 + 同一数据 + 同一 `supportDefIds` ⇒ 同一次执行。
 *
 * key 组成（**不含**对象身份/时间/局号）：
 * `side` | `gameVersion` | `data` 标识（同版本不同数据包必须分开）| 排序后的 `supportDefIds`
 * | `planStateSignature(view)`（`fields.ts` 的规范化签名，与 oracle 回算侧同源）。
 *
 * 含 `supportDefIds` 的理由：它决定返回条目集合，不纳入会把"只问一部分"的结果复用给"问全部"。
 * 弃权结论同样缓存（弃权是确定性结论，重复调用不该重跑引擎）。超上限按插入序淘汰最旧条目。
 */
export async function cachedEndPhaseSnapshot(
  view: PbViewState,
  side: 0 | 1,
  data: GameData,
  opts: EndPhaseEngineOptions,
  gameVersion?: string,
): Promise<EndPhaseEngineSnapshot> {
  const supportKey = (opts.supportDefIds ?? []).slice().sort((a, b) => a - b).join(",")
  const key = [
    String(side),
    gameVersion ?? "",
    String(dataIdOf(data)),
    supportKey,
    planStateSignature(view),
  ].join("|")
  const cached = END_PHASE_SNAPSHOT_CACHE.get(key)
  if (cached !== undefined) return cached
  const pending = projectEndPhaseOnEngine({ view, side, data }, opts)
  END_PHASE_SNAPSHOT_CACHE.set(key, pending)
  const discardIfCurrent = (): void => {
    if (END_PHASE_SNAPSHOT_CACHE.get(key) === pending) END_PHASE_SNAPSHOT_CACHE.delete(key)
  }
  void pending.then((result) => {
    if (result.status === "unknown" && result.reason === "timeout") discardIfCurrent()
  }, discardIfCurrent)
  if (END_PHASE_SNAPSHOT_CACHE.size > END_PHASE_SNAPSHOT_CACHE_LIMIT) {
    const excess = END_PHASE_SNAPSHOT_CACHE.size - END_PHASE_SNAPSHOT_CACHE_LIMIT
    let removed = 0
    for (const oldest of END_PHASE_SNAPSHOT_CACHE.keys()) {
      END_PHASE_SNAPSHOT_CACHE.delete(oldest)
      if (++removed >= excess) break
    }
  }
  return pending
}

/** 清空缓存（测试与长批次实验用；生产不需要调用） */
export function clearEndPhaseSnapshotCache(): void {
  END_PHASE_SNAPSHOT_CACHE.clear()
}

/**
 * 计划**是否引用** `endPhase.*`：只认结构化字段引用，**不读 `reason` 等解释文本**。
 *
 * 识别三种形态（与 `fields.ts` 的求值口径一致）：
 * - `{ field: "endPhase.…" }`（原子条件）
 * - `{ ref: "endPhase.…" }`（若上游存在该写法）
 * - `{ value: "$endPhase.…" }`（**动态引用**另一字段，见 `evaluateWhenCondition`）
 *
 * 递归覆盖 `when` / `anyOf` / `entryWhen` / `successWhen` / `failWhen` / `interruptWhen` /
 * 规则链等一切承载 when 的形状（未知键一律跳过）。`reason` 是给模型/人读的散文，里面出现
 * 字段名**不**算引用——否则"改一句解释"会改变求值路径，破坏行为哈希与消融归因。
 */
export function planNeedsEndPhase(plan: unknown): boolean {
  const END_PHASE_PREFIX = "endPhase."
  const seen = new Set<unknown>()
  const visit = (node: unknown): boolean => {
    if (node === null || typeof node !== "object") return false
    if (seen.has(node)) return false
    seen.add(node)
    if (Array.isArray(node)) return node.some(visit)
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (typeof value === "string") {
        const isRefKey = key === "field" || key === "ref"
        const isDynamicRef = key === "value" && value.startsWith("$")
        if (isRefKey || isDynamicRef) {
          const path = isDynamicRef ? value.slice(1) : value
          if (path.startsWith(END_PHASE_PREFIX)) return true
          continue
        }
      }
      if (visit(value)) return true
    }
    return false
  }
  return visit(plan)
}
