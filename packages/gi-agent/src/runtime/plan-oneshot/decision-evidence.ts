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
 * decision-evidence — 决策点**可读证据**的解码/导出（2026-10-26 证据可读性批）。
 *
 * 解决什么问题：
 * - 旧 trace 只有整份 `stateSignature`（嵌套 JSON、骰面是枚举整数、手牌是实体对象），
 *   人和模型无法直接复核"那一刻的骰子种类 / 手牌构成"；lean trace 更只有 sigHash。
 * - mulligan 的实际换出/换入 mutation 按 infoFlow 归属会挂到**下一条**条目上，
 *   只看 switchHands 条目读不出实际换了哪几张。
 *
 * 本模块给出**唯一解码口径**（纯函数，无 IO、无引擎、不影响任何对局行为）：
 * 1. `readDecisionView`：优先读新产物显式落键的 `PlanTraceEntry.decisionView`（决策时刻
 *    投影，lean/full 都有）；旧产物回落解析 `stateSignature`（本人侧可见；语料里 action /
 *    起手 switchHands 等点可解）。
 * 2. `readMulliganEvidence`：优先读 `PlanTraceEntry.mulligan`；旧产物回落从**下一条**
 *    条目的 `infoFlow` 里取 reason=switch 的 move 项（新旧同一事件源，口径见 trace.ts 的
 *    `InfoFlowItem.reason`）。
 * 3. `exportDecisionEvidence` / `formatDecisionEvidenceRow`：逐决策点导出（JSON 行 / 人读行），
 *    关联键 = `side` + `seq`（+ round/turn/method），供后续人或模型复核。
 *
 * **可见性口径（唯一来源 = core `exposeState(side, state)`，本模块不新增信息面）**：
 * 只输出**决策侧本人**的骰面与手牌 defId；对手只有数量（当时即不可见：对手骰面为
 * UNSPECIFIED、对手手牌 definitionId 置 0）。本模块**不做任何倒填**——旧产物在
 * state log 里查不到决策快照的点（rerollDice / 起手 chooseActive，见 sig-backfill.ts
 * 头注）在该语料上就是"无读数"，返回 null，而不是拿后续 action 快照冒充。
 */

import { formatRuleKey } from "./rule-key.js"
import {
  diceTypeNameOf,
  sameDefIdMultiset,
  type DiceFaceName,
  type InfoFlowItem,
  type MulliganEvidence,
  type PlanTraceEntry,
  type PlanTraceFile,
} from "./trace.js"

/**
 * 语义边界（CLI 表头 / 交付说明共用）：**旧产物**的 `rerollDice` / 起手 `chooseActive`
 * 在 `game_state_log.json` 里没有对应决策态暂停点（pause 先于掷骰 mutation；实测
 * `r0/vs-0-r0/game-0001` 的 6 个 reroll 条目按签名匹配 **0/6**）。因此：
 * - `action` / 起手 `switchHands` 的签名可由 state log 重放交叉验证；
 * - `rerollDice` 的骰面只能来自 **full trace 自带的决策时签名**（`source: "signature"`），
 *   lean 旧产物则无读数；**不得**把它说成"state log 可还原"；
 * - 新产物以 `decisionView`（决策时刻直接投影，见 plan-player-io 的 decisionViewOf）为准，
 *   不依赖 state log，也不从后续 action 快照倒填。
 */
export const DECISION_VIEW_SOURCE_NOTE =
  "signature source = full trace's own decision-time stateSignature (state log has no pause at "
  + "rerollDice / opening chooseActive; matched 0/6 on legacy artifacts) — not state-log verified; "
  + "new traces use decisionView captured at decision time"

/** 可见性口径短句（CLI 表头 / 导出旁注共用，防两处措辞漂移） */
export const DECISION_EVIDENCE_VISIBILITY =
  "self-side only: actor dice faces + hand definitionIds are visible to the actor; "
  + "opponent exposes counts only (dice faces UNSPECIFIED, hand definitionId masked at game time); "
  + "post-game trace evidence, never backfilled from later snapshots, never fed to live decisions"

/**
 * 决策点己方角色资源读数（P0-3，2026-11-03）：**只由 v2 sidecar 提供**。
 *
 * 口径 = 决策时刻送达的 `PbViewState`（`plan-player-io` 的 `decisionViewOf`），
 * 不是从 `game_state_log.json` 的事后快照倒填。字段缺失（v1 sidecar）⇒ 整个
 * `self` 键不出现，不补空数组、不补 0。
 */
export interface DecisionEvidenceCharacter {
  defId: number
  hp: number
  energy: number
  maxEnergy: number
  /** 角色附着实体里 `type === STATUS` 的 defId（决策时刻真实可见） */
  status: number[]
  /** 角色附着实体里 `type === EQUIPMENT` 的 defId（决策时刻真实可见） */
  equipment: number[]
}

/**
 * 解码后的决策侧可见读数。
 *
 * `viewVersion` = sidecar 载荷版本门控（P0-3）：`2` = 新 sidecar 显式落
 * `self` / `remainingActions`；`1` = 旧 sidecar（或 `stateSignature` 回落），
 * 渲染**逐字节保持原样**——旧产物即使签名里能解出 HP/能量，也不在此提升为 v2，
 * 否则同输入的旧产物渲染会变。缺数据一律 `null` / 省略键，**不补 0**。
 */
export interface DecisionEvidenceView {
  dice: DiceFaceName[]
  hand: number[]
  opp: { dice: number; hand: number }
  /** `entry` = 新产物显式键；`signature` = 旧产物回落解码 */
  source: "entry" | "signature"
  /** sidecar 载荷版本：1 = 旧（只有 dice/hand/opp）；2 = 带己方角色资源读数 */
  viewVersion: 1 | 2
  /** 决策点回合（trace 条目恒有；缺失 = null，不猜） */
  round: number | null
  /** 决策点轮次（trace 条目恒有；缺失 = null，不猜） */
  turn: number | null
  /**
   * v2 且 `method === "action"` 时 = 该决策点引擎给出的动作候选数
   * （决策时刻可行动作空间大小；**不是**资源可行性结论）。
   * 非 action 决策点 / v1 sidecar ⇒ 键省略；action 点但载荷未记录 ⇒ null。
   */
  remainingActions?: number | null
  /** v2：己方（决策侧）三名角色的资源读数；v1 ⇒ 键省略 */
  self?: DecisionEvidenceCharacter[]
}

/** 解码后的 mulligan 证据 */
export interface MulliganEvidenceView extends MulliganEvidence {
  /** `entry` = 新产物显式键；`infoFlow` = 旧产物回落（下一条条目的 switch moves） */
  source: "entry" | "infoFlow"
  /** false = 事件段被 infoFlow 的 `more` 溢出标记截断（读数可能不全，旧产物才会出现） */
  complete: boolean
}

type EntryEvidence = Pick<PlanTraceEntry, "decisionView" | "stateSignature"> & {
  /** 决策点回合/轮次（trace 条目恒有；测试的最小输入可缺省 ⇒ null） */
  round?: number
  turn?: number
}

/**
 * 决策侧可见读数（优先级见文件头注）。
 * - `entry.decisionView` 存在 ⇒ 直接用（决策时刻投影，最可信）；`viewVersion === 2`
 *   时另带己方角色资源读数与剩余动作数；
 * - 否则解析 `stateSignature`（旧产物）；解析失败 / 无签名 ⇒ null（**不猜测**）。
 *
 * `side` = 该局 trace 的执舵侧（`trace.side`），不是请求侧。
 */
export function readDecisionView(entry: EntryEvidence, side: 0 | 1): DecisionEvidenceView | null {
  const round = entry.round ?? null
  const turn = entry.turn ?? null
  if (entry.decisionView !== undefined) {
    const dv = entry.decisionView
    const v2 = dv.viewVersion === 2
    return {
      dice: [...dv.dice],
      hand: [...dv.hand],
      opp: { ...dv.opp },
      source: "entry",
      viewVersion: v2 ? 2 : 1,
      round,
      turn,
      // 版本门控：v1 载荷没有这些键 ⇒ 不出现（不补空数组/0）
      ...(v2 && dv.remainingActions !== undefined ? { remainingActions: dv.remainingActions } : {}),
      ...(v2 && dv.self !== undefined ? { self: dv.self.map((c) => ({ ...c, status: [...c.status], equipment: [...c.equipment] })) } : {}),
    }
  }
  const sig = entry.stateSignature
  if (sig === undefined) return null
  try {
    const parsed = JSON.parse(sig) as { player?: Array<Record<string, unknown>> }
    const me = parsed.player?.[side] as { dice?: number[]; handCard?: Array<{ definitionId?: number }> } | undefined
    const opp = parsed.player?.[side === 0 ? 1 : 0] as { dice?: number[]; handCard?: unknown[] } | undefined
    if (me === undefined) return null
    return {
      dice: (me.dice ?? []).map((d) => diceTypeNameOf(d)),
      hand: (me.handCard ?? []).map((c) => c.definitionId ?? 0),
      opp: { dice: opp?.dice?.length ?? 0, hand: opp?.handCard?.length ?? 0 },
      source: "signature",
      // 旧产物恒 v1：即使签名里能解出 HP/能量，也不在解码层提升版本（渲染逐字节不变）
      viewVersion: 1,
      round,
      turn,
    }
  } catch {
    return null
  }
}

/** mulligan/switch 事件段（旧产物回落）：从 infoFlow 取`本人 side`的 switch moves */
function swapFromInfoFlow(
  items: readonly InfoFlowItem[] | undefined,
  side: 0 | 1,
): { out: number[]; in: number[]; complete: boolean } | null {
  if (items === undefined) return null
  const out: number[] = []
  const into: number[] = []
  for (const item of items) {
    if (item.kind === "more") continue
    if (item.kind !== "move" || item.reason !== "switch" || item.who !== side) continue
    const defId = item.defId ?? 0
    const times = Math.max(1, item.count ?? 1)
    const fromArea = item.area
    const toArea = item.toArea
    if (fromArea === "hand" && toArea === "pile") {
      for (let i = 0; i < times; i++) out.push(defId)
    } else if (fromArea === "pile" && toArea === "hand") {
      for (let i = 0; i < times; i++) into.push(defId)
    }
  }
  return { out, in: into, complete: !items.some((item) => item.kind === "more") }
}


/**
 * 某个 switchHands 决策点的**实际**换牌证据（按 `seq` 关联；`trace.entries` 的 seq = 下标）。
 *
 * - 新产物：`entry.mulligan`（决策后回写，complete = true）；
 * - 旧产物：从**下一条**条目的 `infoFlow` 取本人 side 的 reason=switch moves（口径同
 *   trace.ts 的 InfoFlowItem；`more` 溢出 ⇒ complete = false）；
 * - 无下一条 / 下一条无 infoFlow ⇒ null（未观测到执行，不推断）。
 *
 * 注意：本函数对**任何** switchHands 条目都成立（中层 331804 的 `.switchCards()` 也走同一
 * move 事件）；起手/中层之别由条目的 `notes`（中层标记）与 `matchedRule` 决定。
 */
export function readMulliganEvidence(trace: PlanTraceFile, seq: number): MulliganEvidenceView | null {
  const index = trace.entries.findIndex((e) => e.seq === seq)
  if (index < 0) return null
  const entry = trace.entries[index]!
  if (entry.method !== "switchHands") return null
  const requested = entry.chosen?.removedDefIds
  if (entry.mulligan !== undefined) {
    return {
      removedFromHand: [...entry.mulligan.removedFromHand],
      drawnIntoHand: [...entry.mulligan.drawnIntoHand],
      matchesRequested: entry.mulligan.matchesRequested,
      source: "entry",
      complete: true,
    }
  }
  const next = trace.entries[index + 1]
  if (next === undefined) return null
  const swap = swapFromInfoFlow(next.infoFlow, trace.side)
  if (swap === null) return null
  return {
    removedFromHand: swap.out,
    drawnIntoHand: swap.in,
    matchesRequested: requested === undefined ? null : sameDefIdMultiset(requested, swap.out),
    source: "infoFlow",
    complete: swap.complete,
  }
}

/** 逐决策点的导出行（关联键 = side + seq；字段全部来自 trace / 上述解码） */
export interface DecisionEvidenceRow {
  side: 0 | 1
  seq: number
  round: number
  turn: number
  method: PlanTraceEntry["method"]
  /** 命中规则键（`general:global:12` / `single:0:opening:0` / null = 未命中） */
  rule: string | null
  fallbackUsed: boolean
  fallbackPolicy?: string
  chosen: PlanTraceEntry["chosen"]
  view: DecisionEvidenceView | null
  /** 仅 switchHands 条目可能有值 */
  mulligan: MulliganEvidenceView | null
}

/** trace 全量导出（按 entries 顺序；`seqs` 可只取指定点，未命中 seqs 的点忽略） */
export function exportDecisionEvidence(
  trace: PlanTraceFile,
  opts: { seqs?: readonly number[] } = {},
): DecisionEvidenceRow[] {
  const wanted = opts.seqs === undefined ? null : new Set(opts.seqs)
  return trace.entries
    .filter((e) => wanted === null || wanted.has(e.seq))
    .map((e) => ({
      side: trace.side,
      seq: e.seq,
      round: e.round,
      turn: e.turn,
      method: e.method,
      rule: ruleKeyOf(e),
      fallbackUsed: e.fallbackUsed,
      ...(e.fallbackPolicy !== undefined ? { fallbackPolicy: e.fallbackPolicy } : {}),
      chosen: e.chosen,
      view: readDecisionView(e, trace.side),
      mulligan: e.method === "switchHands" ? readMulliganEvidence(trace, e.seq) : null,
    }))
}

/** 规则键重建（与 trace finalize / evidence-extract 同源同拼法） */
function ruleKeyOf(e: PlanTraceEntry): string | null {
  if (e.matchedRule === null) return null
  return formatRuleKey({
    scope: e.matchedRule.scope,
    priority: e.matchedRule.priority,
    phaseId: e.phaseId,
    layer: e.matchedRule.layer,
    layerLabel: e.matchedRule.layerLabel,
    intentId: e.matchedRule.intentId,
  })
}

/** 名字解析回调（CLI 传资产表；测试传纯函数，保持本模块零资产依赖） */
export type EvidenceNameResolver = (defId: number | undefined) => string

/**
 * 单行人类可读形态（格式被 CLI 与测试共用；`nameOf` 缺省 = 纯 defId 数字，不做资产查询）：
 * `side0 seq12 r3t1 action | rule general:global:41 | dice cryo,omni,omni | hand 330001(Starting …)`
 * 手牌渲染 `defId(name)` 两段：defId 是规则/审计域，名字是复核域。
 */
export function formatDecisionEvidenceRow(
  row: DecisionEvidenceRow,
  nameOf: EvidenceNameResolver = (defId) => (defId === undefined ? "?" : String(defId)),
): string {
  const head = `side${row.side} seq${row.seq} r${row.round}t${row.turn} ${row.method}`
  const rule = row.rule ?? (row.fallbackUsed ? `<fallback${row.fallbackPolicy !== undefined ? `:${row.fallbackPolicy}` : ""}>` : "<no-rule>")
  const parts = [head, `rule ${rule}`]
  if (row.view !== null) {
    parts.push(`dice ${row.view.dice.length > 0 ? row.view.dice.join(",") : "-"}`)
    parts.push(`hand ${row.view.hand.length > 0 ? row.view.hand.map((d) => `${d}(${nameOf(d)})`).join(" ") : "-"}`)
    parts.push(`opp dice${row.view.opp.dice}/hand${row.view.opp.hand}`)
    // 出处标注：旧产物回落签名时显式标出来。只标**state log 无对应暂停点**的方法
    // （rerollDice / chooseActive；实测 reroll 0/6、中局 chooseActive miss），避免给
    // 每一条 action 行加噪声——action 的签名与 state log 暂停点同源（可交叉验证）。
    if (row.view.source === "signature" && (row.method === "rerollDice" || row.method === "chooseActive")) {
      parts.push("[view:signature]")
    }
    // P0-3（2026-11-03）：v2 sidecar 才渲染决策时刻的己方资源读数与动作空间。
    // v1（旧产物 / stateSignature 回落）一律不加段 ⇒ 同输入的旧渲染逐字节不变；
    // 缺键不补 0：remainingActions 为 null 时印 `?`，self 缺席时整段不出现。
    if (row.view.viewVersion === 2) {
      if (row.view.remainingActions !== undefined) {
        parts.push(`actions ${row.view.remainingActions === null ? "?" : row.view.remainingActions}`)
      }
      if (row.view.self !== undefined) {
        const chars = row.view.self.map((c) => {
          const list = (ids: number[]) => (ids.length > 0 ? ids.map((id) => `${id}(${nameOf(id)})`).join(",") : "")
          return `${c.defId}(${nameOf(c.defId)}) HP${c.hp} E${c.energy}/${c.maxEnergy} status[${list(c.status)}] equip[${list(c.equipment)}]`
        })
        parts.push(`self ${chars.join(" ; ")}`)
      }
    }
  } else {
    parts.push("view unknown (no decisionView, no stateSignature)")
  }
  const chosen = row.chosen === null ? "(none)" : row.chosen.actionCase
  parts.push(`chose ${chosen}`)
  if (row.mulligan !== null) {
    const m = row.mulligan
    const outText = m.removedFromHand.length > 0 ? m.removedFromHand.map((d) => `${d}(${nameOf(d)})`).join(" ") : "-"
    const inText = m.drawnIntoHand.length > 0 ? m.drawnIntoHand.map((d) => `${d}(${nameOf(d)})`).join(" ") : "-"
    const verdict = m.matchesRequested === null
      ? "requested=?"
      : m.matchesRequested ? "matches requested" : "MISMATCH vs requested"
    parts.push(`mulligan out[${outText}] in[${inText}] ${verdict} src=${m.source}${m.complete ? "" : " (truncated)"}`)
  }
  return parts.join(" | ")
}
