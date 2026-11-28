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
 * noop-cast — 「零收益施放（no-op cast）」判据的**纯函数层**
 * （CLI 薄壳：cli/run-plan-noop-stats.ts；run 目录读取：cli/noop-cast-io.ts）。
 *
 * 来源：本判据最初散落在 `output/decision-discipline-*-20260917/tools/` 的临时脚本里
 * （`noop.py` 的零效果判据 + `ndne2.ts` / `ndne3.ts` 的动作行差分记账）。P1-3 把它提升为
 * `src/` 下的受测代码，口径见 `docs/plans/2026-09-17-decision-precision-progress.md`
 * §1.2 / §5 P1-3 / §6.1。
 *
 * ## ⚠️ 符号铁律（§6.1，任何改动必须保持方向）
 *
 * ```
 * oppHpDelta = totalHp(opp, after) − totalHp(opp, before)   ⇒ 对手掉血为 **负**
 * ```
 *
 * 有效果判据（三项式，与 `tools/noop.py` 逐条同源）：
 * ① `oppHpDelta < 0`（对手掉血 = 造成伤害）；
 * ② `boardDelta > 0`（本侧场面增：角色附着实体 / 召唤物 / 支援 / 出战状态）；
 * ③ `energyDelta > 0`（本侧出战角色充能净增；差分不可测时不判）。
 * 三者皆否 ⇒ **零收益施放**。
 *
 * 历史 bug：旧版用 `oppHpDelta > 0` 当"有效果"，把**造成伤害**判成零效果
 * （"爆发 13133 11/11 零效果"即由此而来；单步/三步窗口一致 ⇒ 不是结算延迟）。
 * 只取 ①② 的严格两项式可用 `NoopCastOptions.energyCountsAsEffect = false` 复现
 * （缺省 true = `noop.py` 口径，即已发布 d1/d7 读数的口径）。
 *
 * ## 窗口：单步即可
 *
 * 单步窗口 = before 取决策前快照、after 取下一暂停点快照。三步窗口
 * （`ndne3.ts` 的 `after3 = views[min(i + 3, len − 1)]`）实测无差：d1 零收益率
 * 38.4%（单步）vs 37.5%（三步），13133 的 11/11 在两窗口下一致（**不是结算延迟**）。
 * CLI 保留 `--window 3` 以便复核该断言；2026-09-17 用本判据在 markers A/B 的 26 个
 * `battles/*-a` 批上复测（`plan:noop-stats --window 1|3`）：池化 **65.9% vs 64.8%**、
 * d1 **2.9% vs 2.4%**、d7 **80.8% vs 79.6%**（逐批差 ≤1.2pp）——同为"无实质差别"。
 *
 * ## L1-7 增量：tempo/info 类（只做「不误伤」，不估信息价值）
 *
 * 2026-10-09（清单 `output/attribution-testdata/_audit-infra/L1-CHECKLISTS.md` L1-7）：分母原先
 * 只收 `useSkill`（口径见上）：调和（`elementalTuning`）与换人（`switchActive`）被**整体**排除在统计外
 * ⇒「为信息 / 节奏付费」的动作既没有读数，也无从与"零收益"区分。本项**不做信息价值估值**
 * （那需要清单 L1-2 的 belief 模型），只做**不误伤**：
 *
 * - `useSkill` 的判据**逐字节不变**（`isZeroEffectCast` 三项式；`casts` / `zeroEffect` /
 *   `zeroEffectShare` 旧键语义不变 ⇒ 旧报表的零收益率口径不变，新分类是**增量**）；
 * - `elementalTuning` / `switchActive` 用**同一个**可观测产出判据分流：三项皆否 ⇒ `tempo-info`
 *   （只改节奏 / 信息，**不并入"零收益"**，单列读数）；任一成立 ⇒ `productive`（有可观测产出）；
 * - 其余动作类别（`playCard` / `declareEnd` / …）不进本判据（`classifyNoopCastAction` 返回 `null`）。
 *
 * 判据来源：与三项式**同源**（"有没有可观测产出"是机械可判的，"值不值"不是）——故 tempo/info
 * 只是**标签**（"不可观测 ≠ 零价值"），不引入任何新阈值、不改任何旧读数。
 *
 * ## side：必须按每局 trace 头部的 `side` 取执舵侧视角
 *
 * `opp = 1 − side`。`ndne2.ts` 之前有"固定 side=0"的 bug ⇒ 只覆盖 side=0 的局、
 * 另一半样本（镜像局的执舵侧）被丢进对手视角，读数系统性偏移。故 `noopCastDeltasOf`
 * 的 `side` **无缺省值**、view 侧一律显式 `player[side]` / `player[1 − side]`；
 * CLI 的 `--side` 只选**哪份归档计划**的 trace 文件，逐局视角仍取该局 trace 的 `side`
 * （IO 侧 `perspectiveSideOf`，缺字段才回落 `--side`）。
 *
 * 纯函数、零 IO：输入是**已算好的逐步差分**（或两个 `exposeState` 视角快照），
 * 判据与聚合都不读盘。
 */

// ── 视角结构（exposeState 的 PbGameState 结构子集）─────────────────────

/** 本侧/对手侧（与 trace 头部 `side` 同域） */
export type NoopCastSide = 0 | 1

/** 角色视图：只取判据用得到的字段（health / energy / 附着实体计数） */
export interface NoopCastCharacterView {
  id: number
  health?: number | null
  energy?: number | null
  /** 角色附着实体（装备 / 状态 / 出战状态），只计条数 */
  entity?: readonly unknown[] | null
}

/** 玩家视图：只取判据用得到的字段（出战角色 / 场面计数） */
export interface NoopCastPlayerView {
  activeCharacterId?: number | null
  character?: readonly NoopCastCharacterView[] | null
  summon?: readonly unknown[] | null
  support?: readonly unknown[] | null
  combatStatus?: readonly unknown[] | null
}

/** 视角快照（`exposeState(side, state)` 的结构子集，可直接传 PbGameState） */
export interface NoopCastStateView {
  player?: readonly NoopCastPlayerView[] | null
}

/** 零收益判据消费的动作类别：只有 `useSkill` 是"施放"（其余动作不进零收益施放率） */
export const NOOP_CAST_SKILL_ACTION = "useSkill"

/**
 * 旧脚本的"充能差分不可测"哨兵（`ndne2.ts`：换人 / 无出战角色时 `energyDelta = 999`）。
 * 与 `null` / `undefined` / 非有限数等价：不计入有效果，单列进 `unknownEnergyDelta`。
 */
export const NOOP_CAST_ENERGY_UNKNOWN = 999

// ── 单次施放的前后差分 ────────────────────────────────────────────────

/** 一次动作的逐步差分（`noopCastDeltasOf` 的产物 / 手工构造的最小 trace 片段） */
export interface NoopCastDeltas {
  /** `totalHp(opp, after) − totalHp(opp, before)`；**对手掉血为负** */
  oppHpDelta: number
  /** `boardCount(self, after) − boardCount(self, before)` */
  boardDelta: number
  /** 本侧（决策前）出战角色的充能净增；`null` / `undefined` / 999 = 不可测 */
  energyDelta?: number | null
}

/** 判据选项 */
export interface NoopCastOptions {
  /**
   * 充能净增是否算"有效果"。
   * 缺省 `true` = 与 `tools/noop.py` 同源（③ 项生效，即已发布读数的口径）；
   * `false` = 严格两项式（只看 `oppHpDelta < 0` / `boardDelta > 0`）。
   */
  energyCountsAsEffect?: boolean
}

/** 充能差分归一：`null` / `undefined` / 非有限数 / 999 哨兵 → `null`（不可测，不判） */
export function knownEnergyDelta(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null
  if (!Number.isFinite(raw)) return null
  if (raw === NOOP_CAST_ENERGY_UNKNOWN) return null
  return raw
}

/**
 * 零收益判定（纯函数）：三项皆否 ⇒ `true`。
 *
 * ⚠️ `oppHpDelta < 0` 才是"造成伤害"（符号铁律，见模块头注释）。
 */
export function isZeroEffectCast(deltas: NoopCastDeltas, options?: NoopCastOptions): boolean {
  if (deltas.oppHpDelta < 0) return false
  if (deltas.boardDelta > 0) return false
  if ((options?.energyCountsAsEffect ?? true) && (knownEnergyDelta(deltas.energyDelta) ?? 0) > 0) return false
  return true
}

// ── tempo/info 类（L1-7：不误伤「为信息 / 节奏付费」的动作）────────────

/**
 * 动作结果分类（`classifyNoopCastAction` 的值域；调用侧拿 `null` 表示该动作不进本判据）
 *
 * - `productive`：有可观测产出（对手掉血 / 本侧场面增 / 充能净增）；
 * - `zero-effect`：`useSkill` 三项皆否 = 零收益施放（**旧口径**，进 `casts` / `zeroEffect`）；
 * - `tempo-info`：非 `useSkill` 的调和 / 换人三项皆否 = 只改节奏或信息（**单列**，见 L1-7）。
 */
export type NoopCastActionClass = "productive" | "zero-effect" | "tempo-info"

/**
 * tempo/info 类覆盖的动作类别（清单 L1-7）。
 *
 * **判据来源**：这两类动作的可见产出面完全落在 `NoopCastDeltas` 三项之外——调和把 1 张手牌
 * 换成 1 枚出战元素骰（总骰数不变）、换人改的是**出战位**；三项皆否时它们不是"什么都没发生"，
 * 而是"只改了节奏或信息"。故给它们一个**独立标签**，而不是沿用"零收益"。
 *
 * ⚠️ 与 `NOOP_CAST_SKILL_ACTION` 同为**封闭词表**（取值面 = `plan_trace.json` 的
 * `chosen.actionCase`）：扩类必须同时改本表与测试，不得用前缀 / 模糊匹配。
 */
export const NOOP_CAST_TEMPO_INFO_ACTION_CASES: readonly string[] = ["elementalTuning", "switchActive"]

/** 该 `actionCase` 是否属于 tempo/info 候选类（封闭词表，见上） */
export function isTempoInfoActionCase(actionCase: string): boolean {
  return NOOP_CAST_TEMPO_INFO_ACTION_CASES.includes(actionCase)
}

/**
 * 动作结果分类（**纯函数**；`null` = 本判据不覆盖该动作类别，不进任何分桶）。
 *
 * 三类共用**同一个**可观测产出判据 `isZeroEffectCast`（三项式，见模块头注释）——只有**标签**
 * 不同，不引入新阈值：
 * - `useSkill` ⇒ `zero-effect` / `productive`（与旧口径**逐字节同源**）；
 * - tempo/info 候选（调和 / 换人）⇒ `tempo-info`（三项皆否，**不并入"零收益"**）/ `productive`
 *   （有产出，例如换人顺带补了召唤物）；
 * - 其余动作类别 ⇒ `null`。
 *
 * 「不误伤」的边界：本函数**不判断**这些动作值不值（信息价值属 L1-2 belief 模型），
 * 只把"不可观测"与"零收益"两个标签分开。
 */
export function classifyNoopCastAction(
  actionCase: string,
  deltas: NoopCastDeltas,
  options?: NoopCastOptions,
): NoopCastActionClass | null {
  if (actionCase === NOOP_CAST_SKILL_ACTION) {
    return isZeroEffectCast(deltas, options) ? "zero-effect" : "productive"
  }
  if (isTempoInfoActionCase(actionCase)) {
    return isZeroEffectCast(deltas, options) ? "tempo-info" : "productive"
  }
  return null
}

// ── 视角快照 → 差分 ───────────────────────────────────────────────────

function playerOf(view: NoopCastStateView | null | undefined, side: NoopCastSide): NoopCastPlayerView | null {
  return view?.player?.[side] ?? null
}

/** 本侧总血量：逐角色 `max(0, health)` 求和（已阵亡角色按 0，与 `ndne2.ts` 同口径） */
export function viewTotalHp(view: NoopCastStateView | null | undefined, side: NoopCastSide): number {
  const p = playerOf(view, side)
  if (p === null) return 0
  let sum = 0
  for (const c of p.character ?? []) sum += Math.max(0, c.health ?? 0)
  return sum
}

/**
 * 本侧场面计数：角色附着实体 + 召唤物 + 支援 + 出战状态（与 `ndne2.ts` 的 `boardCount` 同口径）。
 * 不含手牌 / 牌堆 / 骰子——只看**场上**的增量。
 */
export function viewBoardCount(view: NoopCastStateView | null | undefined, side: NoopCastSide): number {
  const p = playerOf(view, side)
  if (p === null) return 0
  let n = 0
  for (const c of p.character ?? []) n += (c.entity ?? []).length
  n += (p.summon ?? []).length + (p.support ?? []).length + (p.combatStatus ?? []).length
  return n
}

/** 本侧出战角色（`activeCharacterId` 缺省 / 对不上号 → `null` = 不可测） */
export function viewActiveCharacter(view: NoopCastStateView | null | undefined, side: NoopCastSide): NoopCastCharacterView | null {
  const p = playerOf(view, side)
  if (p === null) return null
  const id = p.activeCharacterId
  if (id === null || id === undefined) return null
  return (p.character ?? []).find((c) => c.id === id) ?? null
}

/**
 * 两个视角快照 + side → 单次动作的三项差分（纯函数，零 IO）。
 *
 * `side` 是**执舵侧**（trace 头部字段）：`oppHpDelta` 取自 `1 − side`，`boardDelta` /
 * `energyDelta` 取自 `side`。
 *
 * 充能锚点 = **决策前**的出战角色（在 after 快照里按 id 找回）——与 `ndne3.ts` 的三步窗口
 * 同口径；单步窗口下等价于 `ndne2.ts` 的 `sameActive` 判定（`useSkill` 动作本身不换人）。
 * 锚点角色在 after 里不存在（或 before 无出战角色）⇒ `energyDelta = null`（不可测）。
 */
export function noopCastDeltasOf(
  before: NoopCastStateView | null | undefined,
  after: NoopCastStateView | null | undefined,
  side: NoopCastSide,
): NoopCastDeltas {
  const oppSide: NoopCastSide = side === 0 ? 1 : 0
  const a0 = viewActiveCharacter(before, side)
  const anchor = a0 === null ? null : (playerOf(after, side)?.character ?? []).find((c) => c.id === a0.id) ?? null
  const energyDelta = a0 !== null && anchor !== null
    ? (anchor.energy ?? 0) - (a0.energy ?? 0)
    : null
  return {
    oppHpDelta: viewTotalHp(after, oppSide) - viewTotalHp(before, oppSide),
    boardDelta: viewBoardCount(after, side) - viewBoardCount(before, side),
    energyDelta,
  }
}

// ── 逐动作行（最小 trace 片段）────────────────────────────────────────

/**
 * 一次动作的记账行（IO 层由 `plan_trace.json` + `game_state_log.json` 产出；
 * 单测可手工构造最小片段，不依赖 output/ 大文件）。
 */
export interface NoopCastActionRow {
  game?: string
  side?: NoopCastSide
  seq?: number
  round?: number
  /** 规则归因键（`formatRuleKey` 形态；`<fallback:…>` / `<opening>` 表示非规则命中） */
  rule?: string | null
  /** trace 的 `chosen.actionCase`（`useSkill` / `playCard` / `switchActive` / …） */
  actionCase: string
  skillDefId?: number | null
  cardDefId?: number | null
  oppHpDelta: number
  boardDelta: number
  energyDelta?: number | null
}

/** 逐技能 defId 读数 */
export interface NoopCastSkillRow {
  /** `null` = trace 未记 skillDefId（渲作 `?`） */
  skillDefId: number | null
  casts: number
  zeroEffect: number
  zeroEffectShare: number | null
}

/** 逐规则归因键读数（哪条规则在刷零收益施放） */
export interface NoopCastRuleRow {
  rule: string
  casts: number
  zeroEffect: number
  zeroEffectShare: number | null
}

/** 逐局读数（定位"一局刷爆"还是"系统性浪费"） */
export interface NoopCastGameRow {
  game: string
  casts: number
  zeroEffect: number
  zeroEffectShare: number | null
}

/**
 * 逐动作类别的 tempo/info 读数（**L1-7 增量键**；不并入 `casts` / `zeroEffect` 分母）。
 * 本项之前这两类动作根本不进报表（分母只收 useSkill）。
 */
export interface NoopCastTempoInfoRow {
  /** trace 的 `chosen.actionCase`（当前 = `elementalTuning` / `switchActive`） */
  actionCase: string
  /** 覆盖到的该类别动作数（分母：能对齐到状态快照的条数） */
  actions: number
  /** 其中三项皆否（只改节奏 / 信息）的条数 */
  tempoInfo: number
  tempoInfoShare: number | null
  /** 其余 = 有可观测产出（掉血 / 场面增 / 充能净增） */
  productive: number
}

export interface NoopCastReport {
  /** 分析侧（CLI `--side`：选哪份归档计划的 trace 文件；**不覆盖逐局视角**） */
  side: NoopCastSide
  /** 逐局视角来源：`per-trace` = 每局 trace 头部的 `side`；`fallback` = trace 缺 `side` ⇒ 回落 `side` */
  perspective: "per-trace" | "fallback"
  /** `trace.side !== side` 的局数（双向配对/镜像协议下正常；视角仍按 `trace.side`） */
  mirroredGames: number
  /** 参与聚合的局数（CLI 侧 = 成功读取的 game-* 目录数） */
  games: number
  /** 分母：可对齐到状态快照的 `useSkill` 动作数 */
  casts: number
  zeroEffect: number
  /** `zeroEffect / casts`；`casts === 0` → `null`（渲作 `n/a`，不得读作 0%） */
  zeroEffectShare: number | null
  /** 充能差分不可测（换人 / 无出战角色 / 旧脚本哨兵 999）的施放数 */
  unknownEnergyDelta: number
  /**
   * **L1-7 增量**：tempo/info 类动作数（`elementalTuning` / `switchActive` 里三项皆否者）。
   * **不并入 `zeroEffect` / `casts`**（不可观测 ≠ 零收益；本判据不估信息价值）。
   */
  tempoInfoActions: number
  /** 覆盖到的 tempo/info 候选动作数（该两类动作里能对齐到状态快照的条数；与 `casts` 互斥） */
  tempoInfoCovered: number
  /** `tempoInfoActions / tempoInfoCovered`；`0` → `null`（渲作 `n/a`，不得读作 0%） */
  tempoInfoShare: number | null
  /** 逐 actionCase 的 tempo/info 读数（增量表；`perSkill` / `perRule` / `perGame` 语义不变） */
  perTempoInfo: NoopCastTempoInfoRow[]
  perSkill: NoopCastSkillRow[]
  perRule: NoopCastRuleRow[]
  perGame: NoopCastGameRow[]
  /** 口径护栏（读表前必读） */
  guards: string[]
  /** 读取层告警（局级剔除 / side 不一致 / 无 game-* 等；空数组 = 无告警） */
  warnings: string[]
  /** 溯源：run 目录（CLI 填充；纯函数层可省） */
  runDir?: string
  /** 判据窗口步数：1 = 单步（缺省口径），3 = 三步复核窗口 */
  window?: 1 | 3
}

export interface NoopCastAggregateInput {
  rows: readonly NoopCastActionRow[]
  side?: NoopCastSide
  /** 视角来源 / 镜像局数（IO 侧透传；缺省 = `per-trace` / 0） */
  perspective?: "per-trace" | "fallback"
  mirroredGames?: number
  /** 参与聚合的局数；缺省 = `perGame` 行数 */
  games?: number
  options?: NoopCastOptions
  /** 额外护栏行（口径约束，追加在 `NOOP_CAST_GUARDS` 之后） */
  guards?: readonly string[]
  /** 读取层告警（IO 侧透传） */
  warnings?: readonly string[]
  /** 溯源：run 目录 / 窗口步数（透传进报告，供 report.md 表头） */
  runDir?: string
  window?: 1 | 3
}

/** 比例：分母 0 → `null`（"无样本" ≠ "0%"） */
function shareOf(part: number, total: number): number | null {
  return total > 0 ? part / total : null
}

interface Bucket {
  casts: number
  zeroEffect: number
}

function bump(map: Map<string, Bucket>, key: string, zeroEffect: boolean): void {
  const b = map.get(key) ?? { casts: 0, zeroEffect: 0 }
  b.casts++
  if (zeroEffect) b.zeroEffect++
  map.set(key, b)
}

/** 报告护栏：读表前的口径约束（含 `noop.py` 的三项式与符号铁律） */
export const NOOP_CAST_GUARDS: readonly string[] = [
  "零收益 = 三项皆否：oppHpDelta ≥ 0（对手未掉血）· boardDelta ≤ 0（本侧场面未增）· energyDelta ≤ 0 或不可测（本侧出战角色充能未增）。",
  "符号铁律：oppHpDelta = totalHp(opp, after) − totalHp(opp, before) ⇒ **对手掉血为负**，`oppHpDelta < 0` 才是造成伤害（旧版用 `> 0` 当有效果，把伤害判成零效果）。",
  "side = 每局 trace 头部的执舵侧，opp = 1 − side；固定 side=0 只覆盖一半样本（ndne2.ts 历史 bug）。",
  "单步窗口即可：三步窗口实测无差（进度文档：d1 零收益率 38.4% vs 37.5%；2026-09-17 本工具在 markers A/B 的 26 个 battles/*-a 批上复测：池化 65.9% vs 64.8%、d1 2.9% vs 2.4%、d7 80.8% vs 79.6%，逐批差 ≤1.2pp）——不是结算延迟，`--window 3` 仅为复核。",
  "分母只含**能对齐到状态快照**的 useSkill 动作；未对齐条目按局计入告警并从判据剔除（不是零收益）。",
  "充能差分不可测（换人 / 无出战角色 / 旧脚本哨兵 999）不计入有效果，单列 unknownEnergyDelta。",
  "本判据只答'有没有可观测产出'，不答'值不值'：纯治疗、只减骰 等无伤害无场面的 useSkill 同样记零收益。",
  "tempo/info 类单列（L1-7）：elementalTuning / switchActive 用**同一**三项式分流，三项皆否 ⇒ tempo/info（只改节奏或信息，本判据**不估信息价值**），**不并入零收益率的分子/分母**；其余动作类别不进判据。",
]

/** 严格两项式（`energyCountsAsEffect=false`）时追加的护栏 */
const STRICT_TWO_TERM_GUARD = "本报告用严格两项式（energyCountsAsEffect=false）：充能净增不算有效果，读数与 tools/noop.py 的三项式口径不可直接比较。"

/**
 * 纯函数：逐动作行 → 零收益施放报告（逐技能 / 逐规则 / 逐局 + 汇总 + tempo/info 单列）。
 *
 * 汇总（`casts` / `zeroEffect` / `zeroEffectShare` / `unknownEnergyDelta`）只统计
 * `actionCase === "useSkill"` 的行（旧口径**逐字节不变**）；`elementalTuning` / `switchActive`
 * 由 `classifyNoopCastAction` 分流到 `tempoInfo*` / `perTempoInfo`（L1-7 增量，不并入零收益）；
 * 其余动作行忽略。行内 `actionCase` 由消费侧从 `plan_trace.json` 的 `chosen.actionCase` 透传。
 */
export function aggregateNoopCasts(input: NoopCastAggregateInput): NoopCastReport {
  const options = input.options
  const perSkillRaw = new Map<string, { skillDefId: number | null; bucket: Bucket }>()
  const perRule = new Map<string, Bucket>()
  const perGame = new Map<string, Bucket>()
  const perTempoInfoRaw = new Map<string, { actions: number; tempoInfo: number }>()
  let casts = 0
  let zeroEffect = 0
  let unknownEnergyDelta = 0
  let tempoInfoActions = 0
  let tempoInfoCovered = 0

  for (const row of input.rows) {
    const cls = classifyNoopCastAction(row.actionCase, row, options)
    if (cls === null) continue
    if (row.actionCase !== NOOP_CAST_SKILL_ACTION) {
      // L1-7：tempo/info 候选（调和 / 换人）单列，**不进** casts / zeroEffect（旧键语义不变）
      const rec = perTempoInfoRaw.get(row.actionCase) ?? { actions: 0, tempoInfo: 0 }
      rec.actions++
      if (cls === "tempo-info") rec.tempoInfo++
      perTempoInfoRaw.set(row.actionCase, rec)
      tempoInfoCovered++
      if (cls === "tempo-info") tempoInfoActions++
      continue
    }
    // useSkill：判据与旧口径逐字节同源（cls 由 isZeroEffectCast 得出）
    const isNoop = cls === "zero-effect"
    casts++
    if (isNoop) zeroEffect++
    if (knownEnergyDelta(row.energyDelta) === null) unknownEnergyDelta++

    const skillDefId = typeof row.skillDefId === "number" ? row.skillDefId : null
    const skillKey = skillDefId === null ? "?" : String(skillDefId)
    const skillRec = perSkillRaw.get(skillKey) ?? { skillDefId, bucket: { casts: 0, zeroEffect: 0 } }
    skillRec.bucket.casts++
    if (isNoop) skillRec.bucket.zeroEffect++
    perSkillRaw.set(skillKey, skillRec)

    bump(perRule, row.rule !== undefined && row.rule !== null && row.rule !== "" ? row.rule : "?", isNoop)
    if (row.game !== undefined && row.game !== "") bump(perGame, row.game, isNoop)
  }

  const perSkill: NoopCastSkillRow[] = [...perSkillRaw.values()]
    .map((r) => ({
      skillDefId: r.skillDefId,
      casts: r.bucket.casts,
      zeroEffect: r.bucket.zeroEffect,
      zeroEffectShare: shareOf(r.bucket.zeroEffect, r.bucket.casts),
    }))
    .sort((a, b) => b.casts - a.casts
      || (a.skillDefId ?? Number.MAX_SAFE_INTEGER) - (b.skillDefId ?? Number.MAX_SAFE_INTEGER))

  const ruleRows: NoopCastRuleRow[] = [...perRule.entries()]
    .map(([rule, b]) => ({ rule, casts: b.casts, zeroEffect: b.zeroEffect, zeroEffectShare: shareOf(b.zeroEffect, b.casts) }))
    .sort((a, b) => b.casts - a.casts || a.rule.localeCompare(b.rule))

  const gameRows: NoopCastGameRow[] = [...perGame.entries()]
    .map(([game, b]) => ({ game, casts: b.casts, zeroEffect: b.zeroEffect, zeroEffectShare: shareOf(b.zeroEffect, b.casts) }))
    .sort((a, b) => a.game.localeCompare(b.game))

  // L1-7 增量表：逐 actionCase 的 tempo/info 与 productive（不进上面三张表）
  const tempoInfoRows: NoopCastTempoInfoRow[] = [...perTempoInfoRaw.entries()]
    .map(([actionCase, r]) => ({
      actionCase,
      actions: r.actions,
      tempoInfo: r.tempoInfo,
      tempoInfoShare: shareOf(r.tempoInfo, r.actions),
      productive: r.actions - r.tempoInfo,
    }))
    .sort((a, b) => b.actions - a.actions || a.actionCase.localeCompare(b.actionCase))

  const guards = [...NOOP_CAST_GUARDS]
  if (options?.energyCountsAsEffect === false) guards.push(STRICT_TWO_TERM_GUARD)
  guards.push(...(input.guards ?? []))

  return {
    side: input.side ?? 0,
    perspective: input.perspective ?? "per-trace",
    mirroredGames: input.mirroredGames ?? 0,
    games: input.games ?? gameRows.length,
    casts,
    zeroEffect,
    zeroEffectShare: shareOf(zeroEffect, casts),
    unknownEnergyDelta,
    tempoInfoActions,
    tempoInfoCovered,
    tempoInfoShare: shareOf(tempoInfoActions, tempoInfoCovered),
    perTempoInfo: tempoInfoRows,
    perSkill,
    perRule: ruleRows,
    perGame: gameRows,
    guards,
    warnings: [...(input.warnings ?? [])],
    ...(input.runDir !== undefined ? { runDir: input.runDir } : {}),
    ...(input.window !== undefined ? { window: input.window } : {}),
  }
}

// ── 渲染 ──────────────────────────────────────────────────────────────

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

/** 汇总行（单行、纯文本；CLI 的诊断行与 report.md 首行共用同一口径） */
export function renderNoopCastLine(report: NoopCastReport): string {
  return `noop-cast side=${report.side} perspective=${report.perspective} mirrored=${report.mirroredGames}`
    + ` games=${report.games} casts=${report.casts}`
    + ` zeroEffect=${report.zeroEffect} share=${pct(report.zeroEffectShare)}`
    + ` skills=${report.perSkill.length} rules=${report.perRule.length}`
    + ` unknownEnergyDelta=${report.unknownEnergyDelta}`
    // L1-7 增量：tempo/info 分子/分母（追加在尾部；前缀逐字节不变）
    + ` tempoInfo=${report.tempoInfoActions}/${report.tempoInfoCovered}`
}

/** 纯函数：报告对象 → report.md 文本（口径护栏 + 汇总 + 逐技能 / 逐规则 / 逐局表） */
export function renderNoopCastMarkdown(report: NoopCastReport): string {
  const out: string[] = []
  out.push("# plan:noop-stats 报告（零收益施放）")
  out.push("")
  out.push(`- ${renderNoopCastLine(report)}`)
  if (report.runDir !== undefined) out.push(`- runDir: ${report.runDir}`)
  if (report.window !== undefined) out.push(`- window: ${report.window}（1 = 单步；3 = 三步复核窗口，实测无差）`)
  out.push("- 分母 = 可对齐到状态快照的 useSkill 动作；零收益率无样本（casts=0）时渲作 n/a，不得读作 0%。")
  out.push("- tempo/info 类（L1-7）单列于末节，**不并入**上面的 casts / zeroEffect；它们只改节奏或信息。")
  out.push("")
  out.push("## 口径护栏（读表前必读）")
  out.push("")
  for (const g of report.guards) out.push(`- ${g}`)
  out.push("")
  out.push("## 逐技能 defId")
  out.push("")
  out.push("| skillDefId | casts | zeroEffect | zeroEffectShare |")
  out.push("|---:|---:|---:|---:|")
  if (report.perSkill.length === 0) out.push("| — | 0 | 0 | n/a |")
  for (const r of report.perSkill) {
    out.push(`| ${r.skillDefId === null ? "?" : r.skillDefId} | ${r.casts} | ${r.zeroEffect} | ${pct(r.zeroEffectShare)} |`)
  }
  out.push("")
  out.push("## 逐规则")
  out.push("")
  out.push("| rule | casts | zeroEffect | zeroEffectShare |")
  out.push("|---|---:|---:|---:|")
  if (report.perRule.length === 0) out.push("| — | 0 | 0 | n/a |")
  for (const r of report.perRule) {
    out.push(`| ${r.rule} | ${r.casts} | ${r.zeroEffect} | ${pct(r.zeroEffectShare)} |`)
  }
  out.push("")
  out.push("## 逐局")
  out.push("")
  out.push("| game | casts | zeroEffect | zeroEffectShare |")
  out.push("|---|---:|---:|---:|")
  if (report.perGame.length === 0) out.push("| — | 0 | 0 | n/a |")
  for (const r of report.perGame) {
    out.push(`| ${r.game} | ${r.casts} | ${r.zeroEffect} | ${pct(r.zeroEffectShare)} |`)
  }
  out.push("")
  out.push("## tempo/info 类（L1-7：只改节奏 / 信息，不并入零收益分子·分母）")
  out.push("")
  out.push("| actionCase | actions | tempoInfo | tempoInfoShare | productive |")
  out.push("|---|---:|---:|---:|---:|")
  if (report.perTempoInfo.length === 0) out.push("| — | 0 | 0 | n/a | 0 |")
  for (const r of report.perTempoInfo) {
    out.push(`| ${r.actionCase} | ${r.actions} | ${r.tempoInfo} | ${pct(r.tempoInfoShare)} | ${r.productive} |`)
  }
  out.push("")
  out.push("> `tempoInfo` = 该动作类别里三项皆否（无可观测产出）的条数；`productive` = 有可观测产出（掉血 / 场面增 / 充能净增）。两者都**不**进上面的 `casts` / `zeroEffect`（口径：不可观测 ≠ 零收益，本判据不估信息价值）。")
  out.push("")
  if (report.warnings.length > 0) {
    out.push("## 告警")
    out.push("")
    for (const w of report.warnings) out.push(`- ${w}`)
    out.push("")
  }
  return out.join("\n")
}
