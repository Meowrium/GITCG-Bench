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
 * protocol-v3 — **协议 v3 的纯函数层**（CLI 薄壳：`cli/run-plan-arena.ts`，`pnpm run plan:arena`）。
 *
 * 来源：进度文档 `docs/plans/2026-09-17-decision-precision-progress.md` §5 **P1-1**
 * 与 §6.2/§6.3/§6.4/§6.8。协议 v2（`plan:select` 用的那套）有三个已确证的缺陷：
 *
 * 1. **参考树属于被测臂**（§6.4）：REF = `moff.t0` 是 off 臂自己的树，且恰是最弱的一棵
 *    ⇒ ΔWR 的量纲被放大、解释臂间差时要额外小心。⇒ v3 默认**池内全配对（round-robin）**，
 *    参考树是可选件且**必须声明归属臂**、与被测臂不同源（`guardArenaNodes` 机械拦截）。
 * 2. **d7 平局黑洞**（§6.3）：同树互打恒平局 ⇒ ΔWR 退化成"是否 stall"的二值读数，
 *    且与 stall 参考配对的树可能拿不到任何有效配对槽（本轮 3/6 棵树）。⇒ v3 把
 *    **drawRate 与 stall 表型做成一等读数**（`classifyStall` / `pairingReadingOf`），
 *    平局按 0.5 记分进 BT，并把"全平局配对不携带信息"这一点显式化
 *    （`tieMode: "decisive"` 的敏感性口径）。
 * 3. **只与单棵树比、K 太小**（§6.2：单棵树 × 32 局的臂间差里 ±15pp 全是噪声）⇒ v3 用
 *    **Bradley-Terry / 配对矩阵**汇总（`fitBradleyTerry`），一次给全池评级 + 标准误，
 *    分辨力（MDE）由设计表的局数决定（`requiredGamesPerDirection`）。
 *
 * ## 口径（写死在这里，报告与 metrics §10.18 引用同一处）
 *
 * - **配对记分 = 协议 v2 公式**（与 `variance/tools/analyze.py`、`run-plan-select.ts`
 *   的 `pairedScoreOf` 逐字同源）：A 的配对胜 = dir1（A 执舵）的 `wins` + dir2（B 执舵）
 *   的 `losses`；`winRate = (W + 0.5·D)/slots`；`ΔWR = (W − L)/决胜局`，决胜局 = W+L
 *   （**平局不进分母**）。
 * - **Bradley-Terry = 平局 0.5 记分的普通 BT**（`tieMode: "half"`，**主口径**）：
 *   把平局当半胜 ⇒ 有效胜场 `W_i = wins_i + 0.5·draws_i`，权重 `n_ij = games_ij`。
 *   拟合 = MM 迭代（固定点 `π_i = W_i / Σ_j n_ij/(π_i+π_j)`，与加权似然的
 *   `∂ℓ/∂θ_i = 0` 等价）。**为什么不选 Davidson 扩展**：Davidson 的平局参数 ν
 *   在"全平局配对"（d7 stall 黑洞）上不可识别——那里 ΔWR 本身没有定义，多出来的 ν
 *   只会把"信息量为 0"伪装成"估计出了 ν"；而 0.5 记分与协议 v2 的 winRate 同口径，
 *   新旧读数可直接对照。平局的信息损失由 `drawRate` + `stall` + `tieMode:"decisive"`
 *   敏感性口径显式承担，不靠模型吸收。
 * - **标准误 = Fisher 信息近似**（非 bootstrap）：`J_ij = n_ij·π_iπ_j/(π_i+π_j)²`
 *   （= 每局 `p(1−p)` 的信息量之和），锚定一个节点（缺省 id 字典序最小者）后取
 *   约化子阵求逆；`Var(θ_i − θ_anchor) = (J_red⁻¹)_ii`。**单点评级 SE 一律是"相对锚点"的
 *   SE**（BT 的 θ 只在相差意义下可识别，1 方向是零空间）。与锚点不连通的分量 ⇒ SE = null（不编造 0；锚点所在连通分量内照常给 SE）。
 * - **分辨力换算走 logit 尺度**（判据唯一可信的尺度）：`ΔWR = 2σ(θ) − 1`，故
 *   `dΔWR/dθ = 2σ'(0) = 0.5` ⇒ δ 法下的 **百分点系数是 50**（`sd(ΔWR)pp = 50·se(θ)`），
 *   该线性化只在 `|θ| ≲ 0.5` 可信；MDE/功效一律在 θ 尺度算再经 σ 映射
 *   （`mde80Theta = 2.8016·se`、`mde80Pp = (2σ(mde80Theta)−1)·100`、`power(targetPp) = Φ(θ_target/se − 1.96)`）。
 *   ⚠️ **踩过的坑**：把系数写成 25（漏掉 `ΔWR = 2σ−1` 的那个 2）**并把 MDE 判据建在线性化的
 *   ΔWR 上**，会把"分辨 15pp 需要多少局"从 46 局/方向放大到 350 局/方向（4 倍）；
 *   校准报告里用 Wilson 区间与 Fisher SE 并排对账才抓到（见 metrics §10.18）。
 * - **缺失数据纪律**（沿用 §5 P1-2 与 metrics §10.17）：summary 缺失的那一方向**不得当 0 胜**；
 *   两个方向都缺 ⇒ 该配对整条不进 BT（记 `missing` + 告警）；只有一个方向 ⇒ 记 `partial`、
 *   只用现存方向的读数（不外推）并告警。零局数的节点不给评级（不是"评级 0"）。
 * - **stall 表型判据**（只用 summary.json 可读到的信息）：`drawRate ≥ 0.5` ⇒ `draw-dominated`；
 *   `max(两侧 avgRounds)/maxRounds ≥ 0.9 且 draws > 0` ⇒ `round-cap`（拖到回合上限且有平局）。
 *   两条任一命中即 `stall = true`；**stall 必须与 ΔWR 同读**（`ΔWR` 的分母是决胜局，
 *   全平局配对的分母为 0 ⇒ 该配对的 ΔWR = null，不是 0%）。
 */

// ── 节点与调度 ────────────────────────────────────────────────────────

/** 节点角色：`candidate` = 被测池成员；`reference` = 可选的外部固定参考（必须声明归属臂） */
export type ArenaNodeKind = "candidate" | "reference"

export interface ArenaNode {
  /** 稳定标识（末位排序键；run 目录名 / 报告行都用它，须唯一且匹配 [A-Za-z0-9._-]） */
  id: string
  kind: ArenaNodeKind
  /** 计划文件路径（CLI 装配；纯函数层可缺省） */
  planFile?: string
  /** 计划 planId（装配后回填；用于"同一棵树"类守卫） */
  planId?: string
  /** 归属臂（如 `off` / `econph` / `nn-anchor`）；参考树必须声明且 ≠ 任一被测臂 */
  arm?: string
  /** 牌表 code（同一 arena 内应一致；不同则视为跨牌表 arena，报告单列） */
  deckCode?: string
}

/** 一条配对（无向；`kind` 说明它来自池内还是参考桥） */
export interface ArenaPairing {
  a: string
  b: string
  kind: "pool" | "reference" | "reference-bridge"
}

export interface ArenaSchedule {
  nodes: ArenaNode[]
  pairings: ArenaPairing[]
  /** 被测池大小（参考不计） */
  poolSize: number
  referenceIds: string[]
  guards: string[]
  warnings: string[]
}

/** 池内全配对的确定性调度（候选两两；参考与每个节点各配一条；≥2 个参考再互相桥接） */
export function buildRoundRobinSchedule(
  nodes: readonly ArenaNode[],
  options: { includeReferenceBridge?: boolean } = {},
): ArenaSchedule {
  const ids = new Set<string>()
  for (const n of nodes) {
    if (ids.has(n.id)) throw new Error(`plan:arena 节点 id 重复（id 是排序键与目录名，须唯一）：${n.id}`)
    ids.add(n.id)
  }
  const candidates = nodes.filter((n) => n.kind === "candidate")
  const references = nodes.filter((n) => n.kind === "reference")
  if (candidates.length === 0) throw new Error("plan:arena 至少需要 1 个 --candidate（池成员）")
  if (nodes.length < 2) throw new Error("plan:arena 至少需要 2 个节点（1 个候选无法配对）")

  const pairings: ArenaPairing[] = []
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      pairings.push({ a: candidates[i].id, b: candidates[j].id, kind: "pool" })
    }
  }
  for (const c of candidates) {
    for (const r of references) pairings.push({ a: c.id, b: r.id, kind: "reference" })
  }
  if (options.includeReferenceBridge !== false && references.length > 1) {
    for (let i = 0; i < references.length; i++) {
      for (let j = i + 1; j < references.length; j++) {
        pairings.push({ a: references[i].id, b: references[j].id, kind: "reference-bridge" })
      }
    }
  }

  const warnings: string[] = []
  const byPlanId = new Map<string, string[]>()
  for (const n of nodes) {
    if (n.planId === undefined || n.planId === "") continue
    const bucket = byPlanId.get(n.planId) ?? []
    bucket.push(n.id)
    byPlanId.set(n.planId, bucket)
  }
  for (const [planId, group] of byPlanId) {
    if (group.length < 2) continue
    const allCandidates = group.every((id) => candidates.some((c) => c.id === id))
    if (allCandidates) {
      warnings.push(
        `镜像 null 节点：${group.join(" / ")} 是同一棵树（planId=${planId}）——只有校准/自证臂应当如此，`
        + `其配对读数在期望上恒 50%（0.5 记分），不得当作强度证据`,
      )
    } else {
      warnings.push(
        `节点 ${group.join(" / ")} 共享 planId=${planId}（含参考树）——参考与被测池同树，量纲不可解释（§6.4 的老问题）`,
      )
    }
  }
  if (references.length === 0) {
    warnings.push("无外部参考：本 arena 只有池内配对（可接受；BT 的尺度由池内比较定义）")
  }
  return {
    nodes: [...nodes],
    pairings,
    poolSize: candidates.length,
    referenceIds: references.map((r) => r.id),
    guards: [...ARENA_GUARDS],
    warnings,
  }
}

/** 参考树归属守卫：机械拦截「参考树属于被测臂」这一 v2 缺陷（§6.4） */
export function guardArenaNodes(
  nodes: readonly ArenaNode[],
  options: { allowUnverifiedReferenceArm?: boolean } = {},
): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  const candidates = nodes.filter((n) => n.kind === "candidate")
  const references = nodes.filter((n) => n.kind === "reference")
  for (const r of references) {
    if (r.arm === undefined || r.arm === "") {
      const msg = `参考树 ${r.id} 未声明归属臂（--arm ${r.id}=<armId>）⇒ 无法机械核对「参考不属于被测臂」（§6.4）`
      if (options.allowUnverifiedReferenceArm === true) warnings.push(`${msg}（已用 --allow-unverified-reference-arm 放行）`)
      else errors.push(msg)
      continue
    }
    for (const c of candidates) {
      if (c.arm !== undefined && c.arm === r.arm) {
        errors.push(`参考树 ${r.id}（arm=${r.arm}）与被测候选 ${c.id} 同源臂 ⇒ 违反「参考树必须不属于被测臂」`)
      }
      if (c.planId !== undefined && r.planId !== undefined && c.planId === r.planId) {
        errors.push(`参考树 ${r.id} 与候选 ${c.id} 是同一棵树（planId=${r.planId}）⇒ 参考即被测臂`)
      }
    }
  }
  for (const c of candidates) {
    if (c.arm === undefined || c.arm === "") {
      if (references.length > 0) {
        warnings.push(`候选 ${c.id} 未声明归属臂（--arm ${c.id}=<armId>）⇒ 参考归属只按 planId 核对，臂级同源检查跳过`)
      }
    }
  }
  const refPlanIds = new Map<string, string[]>()
  for (const r of references) {
    if (r.planId === undefined) continue
    const bucket = refPlanIds.get(r.planId) ?? []
    bucket.push(r.id)
    refPlanIds.set(r.planId, bucket)
  }
  for (const [planId, group] of refPlanIds) {
    if (group.length > 1) warnings.push(`参考 ${group.join(" / ")} 是同一棵树（planId=${planId}）⇒ 桥接无新增信息`)
  }
  return { errors, warnings }
}

// ── stall 表型 ────────────────────────────────────────────────────────

/** 引擎的回合上限（`core/src/base/state.ts` 的 `maxRoundsCount` 缺省值） */
export const DEFAULT_MAX_ROUNDS = 15

export interface ArenaStallOptions {
  /** 平局率 ≥ 此值 ⇒ draw-dominated（缺省 0.5） */
  drawRateThreshold?: number
  /** max(两侧 avgRounds)/maxRounds ≥ 此值 ⇒ round-cap 迹象（缺省 0.9） */
  roundCapRatio?: number
  /** 回合上限（缺省 15，= 引擎缺省 `maxRoundsCount`） */
  maxRounds?: number
}

export type ArenaStallReason = "draw-dominated" | "round-cap"

export interface ArenaStallVerdict {
  stall: boolean
  reasons: ArenaStallReason[]
  /** 平局率（draws/slots）；无槽位 ⇒ null */
  drawRate: number | null
  /** sideA 视角批次的平均回合 / maxRounds；缺数据 ⇒ null */
  roundRatioA: number | null
  roundRatioB: number | null
  /** 人读/机读理由串（同输入恒同串） */
  detail: string
}

/**
 * 纯函数：一个**配对**（不是单棵树）的 stall 表型判定。只用 summary.json 可读到的信息
 * （draws / slots / avgRounds / maxRounds）——不读 trace。
 *
 * 判据（与 `ARENA_GUARDS` 逐字同源）：
 * - `draw-dominated`：`drawRate ≥ drawRateThreshold`（缺省 0.5）——d7 同树镜像的形态；
 * - `round-cap`：`max(roundRatioA, roundRatioB) ≥ roundCapRatio`（缺省 0.9）**且** `draws > 0`
 *   ——拖到回合上限且有平局。`avgRounds` 达到上限本身（无平局）不算 stall（那是打满后分胜负）。
 */
export function classifyStall(input: {
  slots: number
  draws: number
  avgRoundsA?: number | null
  avgRoundsB?: number | null
  options?: ArenaStallOptions
}): ArenaStallVerdict {
  const o = input.options ?? {}
  const drawRateThreshold = o.drawRateThreshold ?? 0.5
  const roundCapRatio = o.roundCapRatio ?? 0.9
  const maxRounds = o.maxRounds ?? DEFAULT_MAX_ROUNDS
  const drawRate = input.slots > 0 ? input.draws / input.slots : null
  const ratio = (r: number | null | undefined): number | null =>
    typeof r === "number" && Number.isFinite(r) && maxRounds > 0 ? r / maxRounds : null
  const roundRatioA = ratio(input.avgRoundsA)
  const roundRatioB = ratio(input.avgRoundsB)
  const reasons: ArenaStallReason[] = []
  if (drawRate !== null && drawRate >= drawRateThreshold) reasons.push("draw-dominated")
  const worstRound = Math.max(roundRatioA ?? -Infinity, roundRatioB ?? -Infinity)
  if (Number.isFinite(worstRound) && worstRound >= roundCapRatio && input.draws > 0) reasons.push("round-cap")
  const pct = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`)
  const detail = reasons.length === 0
    ? `非 stall（平局率 ${pct(drawRate)}；回合比 ${pct(roundRatioA)} / ${pct(roundRatioB)}）`
    : `stall[${reasons.join("+")}]（平局率 ${pct(drawRate)}；回合比 ${pct(roundRatioA)} / ${pct(roundRatioB)}）`
  return { stall: reasons.length > 0, reasons, drawRate, roundRatioA, roundRatioB, detail }
}

// ── 配对读数 ──────────────────────────────────────────────────────────

/** 一个方向批跑的极简投影（CLI 从 plan:batch run 目录读；单测手工构造） */
export interface ArenaBatchSummaryLike {
  planId: string
  games: number
  wins: number
  losses: number
  draws: number
  avgRounds: number
}

export interface ArenaPairReading {
  a: string
  b: string
  kind: ArenaPairing["kind"]
  /** 两个方向都拿到 summary */
  complete: boolean
  /** 两个方向都缺 ⇒ 整条不进 BT（**不得当 0 胜**） */
  missing: boolean
  /** 拿到 summary 的方向数（0/1/2） */
  directions: number
  aWins: number
  bWins: number
  draws: number
  slots: number
  /** 决胜局 = aWins + bWins（ΔWR 的分母；0 ⇒ ΔWR = null） */
  decisive: number
  /** 平局 0.5 记分：(aWins + 0.5·draws)/slots；slots = 0 ⇒ null */
  aWinRate: number | null
  /** 只算决胜局：aWins/decisive；decisive = 0 ⇒ null（不是 50%） */
  aWinRateDecisive: number | null
  /** 协议 v2 口径：ΔWR（百分点差）= (aWins − bWins)/decisive；decisive = 0 ⇒ null */
  deltaWR: number | null
  drawRate: number | null
  stall: ArenaStallVerdict
  avgRounds: { aVsB: number | null; bVsA: number | null }
  runs: { aVsB: string; bVsA: string }
  warnings: string[]
}

/**
 * 纯函数：一个配对的两个方向 summary → 配对读数。
 *
 * `aVsB` = A 执舵批（side0）的 `summary.json`；`bVsA` = B 执舵批的 `summary.json`
 * （该批里 A 是**对手计划**，其统计落 `summary.side1.json`）——与协议 v2 的
 * `pairedScoreOf` 同一入参方向（§6.8：**读 dir2 的 `summary.json`，不是 `summary.side1.json`**）。
 * 缺一个方向时只用现存方向（**不把缺的方向当 0 胜**），并记 `partial` 告警。
 */
export function pairingReadingOf(input: {
  a: string
  b: string
  kind: ArenaPairing["kind"]
  runs: { aVsB: string; bVsA: string }
  aVsB: ArenaBatchSummaryLike | null
  bVsA: ArenaBatchSummaryLike | null
  stall?: ArenaStallOptions
}): ArenaPairReading {
  const warnings: string[] = []
  const aMain = input.aVsB
  const bMain = input.bVsA
  const directions = (aMain === null ? 0 : 1) + (bMain === null ? 0 : 1)
  if (directions === 0) {
    return {
      a: input.a, b: input.b, kind: input.kind,
      complete: false, missing: true, directions: 0,
      aWins: 0, bWins: 0, draws: 0, slots: 0, decisive: 0,
      aWinRate: null, aWinRateDecisive: null, deltaWR: null, drawRate: null,
      stall: classifyStall({ slots: 0, draws: 0, options: input.stall }),
      avgRounds: { aVsB: null, bVsA: null },
      runs: input.runs,
      warnings: [`配对 ${input.a}×${input.b}：两个方向都缺 summary.json ⇒ 整条不进 BT（**不得当 0 胜**）`],
    }
  }
  const aWins = (aMain?.wins ?? 0) + (bMain?.losses ?? 0)
  const bWins = (aMain?.losses ?? 0) + (bMain?.wins ?? 0)
  const draws = (aMain?.draws ?? 0) + (bMain?.draws ?? 0)
  const slots = aWins + bWins + draws
  const decisive = aWins + bWins
  if (directions === 1) {
    warnings.push(
      `配对 ${input.a}×${input.b}：只有一个方向的 summary（${aMain !== null ? "aVsB" : "bVsA"}）⇒ 只用现存方向读数，`
      + `不把缺的方向当 0 胜（配对槽不对称）`,
    )
  }
  if (aMain !== null && bMain !== null && aMain.games !== bMain.games) {
    warnings.push(`配对 ${input.a}×${input.b}：两侧局数不一致（${aMain.games} vs ${bMain.games}）⇒ 配对槽不对称`)
  }
  const stall = classifyStall({
    slots,
    draws,
    avgRoundsA: aMain?.avgRounds ?? null,
    avgRoundsB: bMain?.avgRounds ?? null,
    options: input.stall,
  })
  if (decisive === 0) {
    warnings.push(
      `配对 ${input.a}×${input.b}：决胜局 0（全平局）⇒ ΔWR 不可读（null，不是 0%）；`
      + `0.5 记分 winRate = ${((0.5 * draws) / Math.max(slots, 1) * 100).toFixed(1)}%，该配对不含胜负信息`,
    )
  }
  return {
    a: input.a, b: input.b, kind: input.kind,
    complete: directions === 2, missing: false, directions,
    aWins, bWins, draws, slots, decisive,
    aWinRate: slots > 0 ? (aWins + 0.5 * draws) / slots : null,
    aWinRateDecisive: decisive > 0 ? aWins / decisive : null,
    deltaWR: decisive > 0 ? (aWins - bWins) / decisive : null,
    drawRate: slots > 0 ? draws / slots : null,
    stall,
    avgRounds: { aVsB: aMain?.avgRounds ?? null, bVsA: bMain?.avgRounds ?? null },
    runs: input.runs,
    warnings,
  }
}

/** 逐节点聚合读数（含 stall 暴露率——"这棵树多少配对是拖平"） */
export interface ArenaNodeReading {
  id: string
  kind: ArenaNodeKind
  arm?: string
  planId?: string
  planFile?: string
  /** 参与过的配对（含 missing） */
  pairings: number
  /** 进 BT 的配对（≥1 方向有 summary） */
  scoredPairings: number
  slots: number
  wins: number
  losses: number
  draws: number
  winRate: number | null
  drawShare: number | null
  decisiveShare: number | null
  /** stall 配对数 / 参与的配对总数 */
  stallPairings: number
  stallShare: number | null
  /** 该节点的配对里 decisiva=0（全平局）的条数 */
  allDrawPairings: number
  games: number
}

/** 纯函数：逐配对读数 → 逐节点读数（节点顺序 = 输入顺序） */
export function summarizeArenaNodes(
  nodes: readonly ArenaNode[],
  readings: readonly ArenaPairReading[],
): ArenaNodeReading[] {
  return nodes.map((n) => {
    const mine = readings.filter((r) => r.a === n.id || r.b === n.id)
    let slots = 0
    let wins = 0
    let losses = 0
    let draws = 0
    let stallPairings = 0
    let allDrawPairings = 0
    let scored = 0
    for (const r of mine) {
      if (r.stall.stall) stallPairings++
      if (!r.missing) scored++
      if (r.missing) continue
      if (r.decisive === 0 && r.slots > 0) allDrawPairings++
      slots += r.slots
      draws += r.draws
      if (r.a === n.id) {
        wins += r.aWins
        losses += r.bWins
      } else {
        wins += r.bWins
        losses += r.aWins
      }
    }
    return {
      id: n.id,
      kind: n.kind,
      ...(n.arm !== undefined ? { arm: n.arm } : {}),
      ...(n.planId !== undefined ? { planId: n.planId } : {}),
      ...(n.planFile !== undefined ? { planFile: n.planFile } : {}),
      pairings: mine.length,
      scoredPairings: scored,
      slots,
      wins,
      losses,
      draws,
      winRate: slots > 0 ? (wins + 0.5 * draws) / slots : null,
      drawShare: slots > 0 ? draws / slots : null,
      decisiveShare: slots > 0 ? (wins + losses) / slots : null,
      stallPairings,
      stallShare: mine.length > 0 ? stallPairings / mine.length : null,
      allDrawPairings,
      games: slots,
    }
  })
}

// ── Bradley-Terry ─────────────────────────────────────────────────────

/** `half` = 平局半胜（**主口径**，与协议 v2 的 0.5 记分同源）；`decisive` = 只用胜负（平局丢弃，敏感性口径） */
export type ArenaTieMode = "half" | "decisive"

export interface BradleyTerryOptions {
  tieMode?: ArenaTieMode
  /** 排除 stall 配对（缺省 false —— stall 配对仍按 0.5 记分进主口径，另做敏感性） */
  excludeStall?: boolean
  /** MM 最大迭代（缺省 500） */
  maxIterations?: number
  /** 收敛阈值：相邻两步的 max|Δθ|（缺省 1e-10） */
  tolerance?: number
  /**
   * 岭正则 λ（加在 MM 分母与 Fisher 对角上；缺省 0 = 纯 MLE）。
   * λ > 0 只用于全败/零有效胜场节点的数值稳定，会给出有偏但有限的评级（报告须标注）。
   */
  ridge?: number
  /** 锚点节点（评级锚定 0）；缺省 = 参与拟合的节点里 id 字典序最小者 */
  anchorId?: string
}

export interface BradleyTerryContrast {
  a: string
  b: string
  /** θ_a − θ_b（logit） */
  deltaLogit: number
  /** 该差的标准误（Fisher 信息）；不可识别 ⇒ null */
  seLogit: number | null
  /**
   * **文档 ΔWR 口径**（docs §10.18）：`(2σ(Δθ) − 1)·100`，符号 = a − b，范围 ±100pp，
   * 与 `ArenaResolvability.mde80Pp` / `pairs[].deltaWR`（`(W−L)/(W+L)`）**同尺度**。
   *
   * **口径勘误（2026-09-19，F10）**：本字段旧语义是 `(σ(Δθ) − 0.5)·100` —— 即「0.5 记分
   * 胜率优势」= 文档 ΔWR 的**一半**；而同一对比的 `ci95` 半宽取自 δ 法系数 50（全尺度），
   * 两者拼在一起 **2× 混尺度、不可直接读**（`plan:arena` 首次实战读数踩到）。
   * 现已统一到全尺度。旧口径的值精确等于 `deltaWinRateAdvantagePp`（= 本字段 ÷ 2），
   * 故 **2026-09-19 之前落盘的 arena-report.json 里 `deltaWRpp` / `ci95` 须按下文读**：
   * `ΔWR_文档 = 2·deltaWRpp_旧`、`同尺度 CI = 2·ci95_旧`（旧 ci95 的端点也是半尺度点估计 ± 全尺度半宽，
   * 自洽读法 = `2·ci95_旧`；直接用 `ci95_旧` 会把宽度读小一半）。
   */
  deltaWRpp: number
  /**
   * `(σ(Δθ) − 0.5)·100`：相对 50% 的胜率优势（百分点）= `deltaWRpp / 2`。
   * 旧 `deltaWRpp` 语义的精确保留（历史产物对账 / 需要「每局记分优势」口径时读它）。
   */
  deltaWinRateAdvantagePp: number
  /**
   * 95% 区间（**文档 ΔWR 口径**，端点 = `(2σ(Δθ ∓ z·se) − 1)·100`，z = 1.96）。
   *
   * 用 **logistic 反变换**而非 δ 法线性近似：线性化（系数 50）只在 `Δθ ≈ 0` 处可信，
   * `|Δθ| ≳ 0.5` 时**高估宽度**（σ 在两端压缩）—— 实测 glm 那对 `Δθ ≈ −0.47` 已踩在边上。
   * 不可识别（`seLogit === null`）⇒ null（**不得读作零宽度**）。
   */
  ci95: { lowPp: number; highPp: number } | null
  /** `ci95` 的算法标签（恒定 `"logistic"`；供消费方区分 2026-09-19 前后产物） */
  ci95Method: "logistic"
  /**
   * **δ 法近似的** 95% 区间（文档 ΔWR 口径）= `deltaWRpp ± resolvability.halfWidth95Pp`。
   * ⚠️ 只作对账 / 兼容：`resolvability.halfWidth95Pp` 是 `1.96·50·seLogit`（线性化，`|Δθ| ≳ 0.5` 时偏宽）。
   * 判据一律读 `ci95`。不可识别 ⇒ null。
   */
  ci95DeltaMethodPp: { lowPp: number; highPp: number } | null
  resolvability: ArenaResolvability | null
  /** 该对比是否被判"不含信息"（全平局 / stall 且被排除 / 不连通） */
  uninformative: boolean
}

export interface ArenaResolvability {
  /** θ 差的标准误（logit 尺度；BT 的 Fisher 信息） */
  seLogit: number
  /**
   * θ≈0 处的 δ 法 `sd(ΔWR)`（百分点）= **50·seLogit**
   * （`ΔWR = 2σ(θ) − 1` ⇒ `dΔWR/dθ = 2σ'(0) = 0.5` ⇒ 百分点系数 50）。
   * ⚠️ **只近 50% 处可信**：`|θ| ≳ 0.5` 时线性化高估宽度（σ 的压缩），此时读 `mde80Pp`/`power15pp`。
   */
  sdWRpp: number
  /**
   * θ≈0 处的 95% 半宽（百分点）= 1.96·sdWRpp（同样只近 50% 处可信）。
   * ⚠️ **尺度 = 文档 ΔWR（全尺度，`2σ−1`）**。F10（2026-09-19）起 `BradleyTerryContrast.ci95`
   * **不再**用它（已改 logistic 反变换）；本字段只服务 `ci95DeltaMethodPp`、`achieved.maxHalfWidth95Pp`
   * 一类「δ 法参考读数」。要判据请用 `mde80Pp` / `power*` / 对比的 `ci95`。
   */
  halfWidth95Pp: number
  /** logit 尺度的 80% 功效 MDE（= 2.8016·seLogit）——这是**判据该用的量** */
  mde80Theta: number
  /** `mde80Theta` 经 σ 换算的胜率优势（百分点）：`(2σ(mde80Theta) − 1)·100` */
  mde80Pp: number
  /** 15pp 目标效应处的检验功效（logit 尺度正态近似） */
  power15pp: number
  /** 20pp 目标效应处的检验功效 */
  power20pp: number
}

export interface BradleyTerryResult {
  tieMode: ArenaTieMode
  excludeStall: boolean
  anchorId: string | null
  /** 锚定评级（logit 尺度，anchor = 0）；未参与拟合的节点不在表里 */
  ratings: Record<string, number>
  /** Elo 尺度换算（θ·400/ln10），仅供跨报告比对 */
  ratingsElo: Record<string, number>
  /** 相对锚点的 SE；不可识别 ⇒ null（**不得读作 0**） */
  ratingStandardErrors: Record<string, number | null>
  contrasts: BradleyTerryContrast[]
  iterations: number
  converged: boolean
  logLikelihood: number | null
  /** 参与拟合的节点（有 ≥1 局且连通到锚点） */
  fittedIds: string[]
  /** 零局数节点（不给评级，不是"评级 0"） */
  unrateableIds: string[]
  /** 与锚点不连通的节点（SE = null，不等于 0） */
  disconnectedIds: string[]
  /** 该口径下不含胜负信息的配对（决胜局 0 / 被 stall 排除） */
  uninformativePairs: Array<{ a: string; b: string; reason: string }>
  connected: boolean
  guards: string[]
  warnings: string[]
}

/** 缺省口径常量（报告必须打印实际生效值） */
export const ARENA_BT_DEFAULTS = {
  tieMode: "half" as ArenaTieMode,
  excludeStall: false,
  maxIterations: 500,
  tolerance: 1e-10,
  ridge: 0,
}

/** 标准正态分布的分位数（缺省 0.975 = 双侧 95%）；用 Acklam 有理逼近，误差 < 1.15e-9 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new Error(`normalQuantile 需要 0 < p < 1，得到 ${p}`)
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
    1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00]
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
    6.680131188771972e+01, -1.328068155288572e+01]
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
    -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00]
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00]
  const plow = 0.02425
  const phigh = 1 - plow
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  if (p > phigh) {
    const q = Math.sqrt(-2 * Math.log(1 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  const q = p - 0.5
  const r = q * q
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
    / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
}

/** σ(x) = 1/(1+e^{−x})（BT 的胜率函数） */
export function logistic(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x))
  const e = Math.exp(x)
  return e / (1 + e)
}

/** σ⁻¹(p) = log(p/(1−p))（logit） */
export function logit(p: number): number {
  if (!(p > 0 && p < 1)) throw new Error(`logit 需要 0 < p < 1，得到 ${p}`)
  return Math.log(p / (1 - p))
}

/** 正态 CDF（Φ）；用 erfc 的有理逼近，误差 < 1.5e-7 */
export function normalCdf(x: number): number {
  // Abramowitz & Stegun 26.2.17（|ε| < 7.5e-8）
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  const phi = Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI)
  const cdf = 1 - phi * poly
  return x >= 0 ? cdf : 1 - cdf
}

/** 双侧 95% 的临界值；80% 功效的 z_β */
const Z_ALPHA_95 = 1.959963984540054
const Z_BETA_80 = 0.8416212335729143
export const Z_MDE80 = Z_ALPHA_95 + Z_BETA_80

/**
 * 纯函数：logit 差的标准误 → 分辨力读数（**两个尺度都给，各自标注适用范围**）。
 *
 * - **判据尺度 = logit（θ）**：BT 的渐近正态性在 θ 尺度上成立，MDE80 = `(z_{α/2}+z_β)·se`
 *   （α=0.05 双侧、β=0.2），换算成胜率优势用 σ：`mde80Pp = (2σ(mde80Theta) − 1)·100`。
 * - **δ 法 ΔWR 尺度**：`sd(ΔWR) = 2σ'(0)·se = 0.5·se` ⇒ 百分点系数 **50**（不是 25）。
 *   ⚠️ 只近 50% 处可信：`|θ| ≳ 0.5` 时线性化**高估**宽度（σ 压缩两端），
 *   此时必须用 `mde80Pp` / `power*` 读——**"分辨 15pp 需要多少局"必须按 logit 算**，
 *   否则会把要求放大 4 倍（本项目实测踩过一次：25 的系数 + 线性化 ΔWR 判据 ⇒ 350 局；正解 46 局/方向）。
 */
export function resolvabilityOf(seLogit: number, z = Z_ALPHA_95): ArenaResolvability {
  if (!Number.isFinite(seLogit) || seLogit < 0) throw new Error(`resolvabilityOf 需要非负有限的 seLogit，得到 ${seLogit}`)
  const sdWRpp = 0.5 * seLogit * 100
  const mde80Theta = Z_MDE80 * seLogit
  const powerAt = (targetPp: number): number => {
    const theta = targetThetaOf(targetPp)
    if (seLogit === 0) return theta > 0 ? 1 : 0.5
    return normalCdf(theta / seLogit - z)
  }
  return {
    seLogit,
    sdWRpp,
    halfWidth95Pp: z * sdWRpp,
    mde80Theta,
    mde80Pp: (logistic(mde80Theta) * 2 - 1) * 100,
    power15pp: powerAt(15),
    power20pp: powerAt(20),
  }
}

/**
 * 纯函数：θ 差 + se → 对比读数（**全部统一在文档 §10.18 的 ΔWR 尺度**）。
 *
 * F10（2026-09-19）勘误后的唯一口径：
 * - `deltaWRpp = (2σ(Δθ) − 1)·100`（全尺度，与 `mde80Pp`、`pairs[].deltaWR` 同尺度）；
 * - `deltaWinRateAdvantagePp = (σ(Δθ) − 0.5)·100`（= 上者 ÷ 2；旧 `deltaWRpp` 语义的精确保留）；
 * - `ci95` 用 **logistic 反变换**：`low = (2σ(Δθ − z·se) − 1)·100`、`high = (2σ(Δθ + z·se) − 1)·100`
 *   （z = 1.95996…）。**不是** δ 法线性近似 —— 线性化只在 `Δθ ≈ 0` 处可信，`|Δθ| ≳ 0.5` 时高估宽度；
 * - `ci95DeltaMethodPp = deltaWRpp ± 1.96·50·se`（δ 法，仅兼容/对账）。
 *
 * `seLogit === null`（不可识别）⇒ 两个区间都是 null，**不得读作零宽度**；点估计仍给出
 * （纯函数、无随机性，便于对历史产物只读重算）。
 */
export function contrastReadingOf(
  deltaLogit: number,
  seLogit: number | null,
  z = Z_ALPHA_95,
): Pick<BradleyTerryContrast, "deltaWRpp" | "deltaWinRateAdvantagePp" | "ci95" | "ci95Method" | "ci95DeltaMethodPp"> {
  const advantagePp = (logistic(deltaLogit) - 0.5) * 100
  const deltaWRpp = advantagePp * 2
  if (seLogit === null || !Number.isFinite(seLogit)) {
    return { deltaWRpp, deltaWinRateAdvantagePp: advantagePp, ci95: null, ci95Method: "logistic", ci95DeltaMethodPp: null }
  }
  if (!Number.isFinite(deltaLogit)) throw new Error(`contrastReadingOf 需要有限的 deltaLogit，得到 ${deltaLogit}`)
  if (seLogit < 0) throw new Error(`contrastReadingOf 需要非负有限的 seLogit，得到 ${seLogit}`)
  return {
    deltaWRpp,
    deltaWinRateAdvantagePp: advantagePp,
    ci95: {
      lowPp: (logistic(deltaLogit - z * seLogit) * 2 - 1) * 100,
      highPp: (logistic(deltaLogit + z * seLogit) * 2 - 1) * 100,
    },
    ci95Method: "logistic",
    ci95DeltaMethodPp: { lowPp: deltaWRpp - z * 50 * seLogit, highPp: deltaWRpp + z * 50 * seLogit },
  }
}

/**
 * 纯函数：Wilson 得分区间（二项比例）——**与 BT 的 Fisher 信息 SE 互为独立对账**
 * （校准报告里 null 的 ΔWR 区间两个口径并排给，见 §10.18）。
 * `trials = 0 ⇒ null`（不得当 0 宽度的区间）。用于 ΔWR 时传 `successes = aWins`、
 * `trials = decisive`（ΔWR 的分母是决胜局），再把区间仿射映射到 `2p − 1`（百分点）。
 */
export function wilsonIntervalOf(
  successes: number,
  trials: number,
  z = 1.959963984540054,
): { phat: number; low: number; high: number; width: number } | null {
  if (!(trials > 0)) return null
  if (successes < 0 || successes > trials) {
    throw new Error(`wilsonIntervalOf：successes 需在 [0, trials]，得到 ${successes}/${trials}`)
  }
  const phat = successes / trials
  const z2 = z * z
  const denom = 1 + z2 / trials
  const center = (phat + z2 / (2 * trials)) / denom
  const half = (z * Math.sqrt((phat * (1 - phat)) / trials + z2 / (4 * trials * trials))) / denom
  return { phat, low: Math.max(0, center - half), high: Math.min(1, center + half), width: 2 * half }
}

/**
 * 纯函数：K 池 round-robin（每对每方向 g 局、双向）下任意两节点的 rating 差标准误。
 *
 * 推导（写进注释以便复核）：每局信息 `p(1−p) = w`；K 池每对局数 `n = 2g` 时
 * Fisher 信息 `J = n·w·(K·I − 11ᵀ)` ⇒ 差向量的方差 `Var(θi−θj) = 2/(K·n·w) = 1/(K·g·w)`。
 * **两种读法都要注意**：
 * - **固定每对局数 g**：K 越大 se 越小（其余配对约束了对手强度，间接信息）——round-robin 的收益面；
 * - **固定总局数 N**（`g = N/(K(K−1))`）：`se = √((K−1)/(N·w))`，**K 越大越差**（每条边都要摊局数）
 *   ——"K≥8 就要更多局"说的是这一面（`requiredGamesPerDirection` / `roundRobinDesignTable` 用后者）。
 *
 * `w` 缺省 0.25 = **null（双方 50%）处的最大值**，因而是最保守的分辨力读数；
 * 目标效应处取 `w = winVarianceAtTarget(targetPp)`（ΔWR=15pp ⇒ p=0.575、w=0.244375；
 * 20pp ⇒ p=0.60、w=0.24）——**ΔWR pp 换算成 p 是 `0.5 + pp/200`，不是 `pp/100`**。
 */
export function roundRobinContrastSe(poolSize: number, gamesPerPairPerDirection: number, winVariance = 0.25): number {
  if (poolSize < 2) throw new Error(`poolSize 需 ≥ 2，得到 ${poolSize}`)
  if (gamesPerPairPerDirection <= 0) throw new Error(`gamesPerPairPerDirection 需 > 0，得到 ${gamesPerPairPerDirection}`)
  if (!(winVariance > 0 && winVariance <= 0.25)) throw new Error(`winVariance 需在 (0, 0.25]，得到 ${winVariance}`)
  return Math.sqrt(1 / (poolSize * gamesPerPairPerDirection * winVariance))
}

export type ArenaResolutionCriterion = "halfWidth95" | "mde80"

/**
 * 纯函数：达到目标分辨力所需的**每对每方向局数**（K 池 round-robin）。
 *
 * 判据一律在 **logit 尺度**上做（θ 的渐近正态性成立），`w` 取**目标效应点**的每局信息量
 * （那一点的方差最小 ⇒ 对 null 点是保守的）：
 *
 * ```
 * θ* = logit(0.5 + targetPp/200)          // ΔWR pp → 胜率 → logit
 * w* = p(1−p)，p = 0.5 + targetPp/200
 * se_max = θ* / z                          // z = 2.8016（MDE80）或 1.96（95% CI 恰好不跨 0）
 * se(θ) = √(1/(K·g·w*)) ⇒ g = z² / (K·w*·θ*²)
 * ```
 *
 * `criterion = "mde80"` ⇒ 目标效应以 ≥80% 功效被检出（更严）；`"halfWidth95"` ⇒ 目标效应
 * 恰好落在 null 的 95% CI 之外（≈50% 功效）。
 */
export function requiredGamesPerDirection(
  poolSize: number,
  targetPp: number,
  criterion: ArenaResolutionCriterion = "mde80",
  winVariance = winVarianceAtTarget(targetPp),
): number {
  if (poolSize < 2) throw new Error(`poolSize 需 ≥ 2，得到 ${poolSize}`)
  const z = criterion === "halfWidth95" ? Z_ALPHA_95 : Z_MDE80
  const theta = targetThetaOf(targetPp)
  // se = sqrt(1/(K·g·w)) ⇒ g = z²/(K·w·θ*²)
  return (z * z) / (poolSize * winVariance * theta * theta)
}

/**
 * 纯函数：`targetPp`（**ΔWR 百分点**口径）= 目标效应处的每局信息量 `w = p(1−p)`。
 *
 * 换算（**本项目全仓的 ΔWR 口径**，勿混）：`ΔWR = (W−L)/(W+L) = 2σ(θ) − 1`，
 * 故 `ΔWR = targetPp` 个百分点 ⇒ `p = σ(θ) = 0.5 + targetPp/200`
 * （15pp ⇒ p = 0.575、w = 0.244375；20pp ⇒ p = 0.60、w = 0.24）。
 * ⚠️ 另一常见口径「0.5 记分胜率优势 pp」= ΔWR/2 ⇒ 那里是 `p = 0.5 + pp/100`；
 * 本模块**只认 ΔWR 口径**（与 variance/SELECTOR-BACKTEST 的报告单位一致）。
 */
export function winVarianceAtTarget(targetPp: number): number {
  if (!(targetPp > 0 && targetPp < 200)) throw new Error(`targetPp（ΔWR pp）需在 (0,200)，得到 ${targetPp}`)
  const p = 0.5 + targetPp / 200
  return p * (1 - p)
}

/** 纯函数：ΔWR = targetPp（百分点）对应的 logit 效应量 `θ* = logit(0.5 + targetPp/200)` */
export function targetThetaOf(targetPp: number): number {
  if (!(targetPp > 0 && targetPp < 200)) throw new Error(`targetPp（ΔWR pp）需在 (0,200)，得到 ${targetPp}`)
  return logit(0.5 + targetPp / 200)
}

/** 分辨力设计表（K = 2..10、目标 15pp / 20pp，各条件的两条判据） */
export function roundRobinDesignTable(
  poolSizes: readonly number[] = [2, 3, 4, 5, 6, 8, 10],
  targets: readonly number[] = [15, 20],
): Array<{
  poolSize: number
  targetPp: number
  winVariance: number
  targetTheta: number
  gamesPerDirectionHalfWidth95: number
  gamesPerDirectionMde80: number
  gamesTotalHalfWidth95: number
  gamesTotalMde80: number
}> {
  const out = []
  for (const k of poolSizes) {
    for (const t of targets) {
      const w = winVarianceAtTarget(t)
      const gHalf = requiredGamesPerDirection(k, t, "halfWidth95", w)
      const gMde = requiredGamesPerDirection(k, t, "mde80", w)
      const pairs = (k * (k - 1)) / 2
      out.push({
        poolSize: k,
        targetPp: t,
        winVariance: w,
        targetTheta: targetThetaOf(t),
        gamesPerDirectionHalfWidth95: Math.ceil(gHalf),
        gamesPerDirectionMde80: Math.ceil(gMde),
        gamesTotalHalfWidth95: Math.ceil(gHalf) * 2 * pairs,
        gamesTotalMde80: Math.ceil(gMde) * 2 * pairs,
      })
    }
  }
  return out
}

// ── BT 拟合实现 ───────────────────────────────────────────────────────

interface WeightedPair {
  a: string
  b: string
  effA: number
  effB: number
  n: number
  informative: boolean
  reason: string | null
  stall: boolean
}

/** 对称矩阵求逆（Gauss-Jordan + 部分主元）；奇异 ⇒ null */
function invertSymmetric(m: readonly number[][]): number[][] | null {
  const k = m.length
  const a: number[][] = m.map((row, i) => [...row, ...Array.from({ length: k }, (_, j) => (i === j ? 1 : 0))])
  for (let col = 0; col < k; col++) {
    let pivot = col
    let best = Math.abs(a[col][col])
    for (let r = col + 1; r < k; r++) {
      const v = Math.abs(a[r][col])
      if (v > best) {
        best = v
        pivot = r
      }
    }
    if (best < 1e-12) return null
    if (pivot !== col) {
      const tmp = a[pivot]
      a[pivot] = a[col]
      a[col] = tmp
    }
    const d = a[col][col]
    for (let c = 0; c < 2 * k; c++) a[col][c] /= d
    for (let r = 0; r < k; r++) {
      if (r === col) continue
      const f = a[r][col]
      if (f === 0) continue
      for (let c = 0; c < 2 * k; c++) a[r][c] -= f * a[col][c]
    }
  }
  return a.map((row) => row.slice(k))
}

/**
 * 纯函数：配对观测 → Bradley-Terry 评级 + Fisher 信息标准误 + 全对对比。
 *
 * MM 迭代（平局半胜口径）：
 *   `π_i ← W_i / (Σ_j n_ij/(π_i+π_j) + λ)`，`W_i = wins_i + 0.5·draws_i`，`n_ij = games_ij`
 * —— 该固定点与加权似然 `ℓ = Σ W_ij θ_i − Σ n_ij log(e^{θ_i}+e^{θ_j})` 的驻点等价
 * （逐项验证：`∂ℓ/∂θ_i = W_i − Σ_j n_ij π_i/(π_i+π_j)`，置零即得）。
 * 每步把 θ 整体平移到均值为 0（消除尺度冗余），收敛判据 = `max|Δθ| < tolerance`。
 *
 * Fisher 信息：`J_ii = Σ_j n_ij p_ij q_ij`、`J_ij = −n_ij p_ij q_ij`（`p = π_i/(π_i+π_j)`）；
 * 丢掉锚点行列后求逆 ⇒ `Var(θ_i − θ_anchor) = (J_red⁻¹)_ii`，
 * `Var(θ_i − θ_j) = V_ii + V_jj − 2V_ij`（V 在锚点行列补 0）。`J_red` 只取**锚点连通分量**（断裂分量不给 SE，而不是给 0）。
 */
export function fitBradleyTerry(
  observations: readonly { a: string; b: string; aWins: number; bWins: number; draws: number; stall?: boolean }[],
  ids?: readonly string[],
  options: BradleyTerryOptions = {},
): BradleyTerryResult {
  const tieMode = options.tieMode ?? ARENA_BT_DEFAULTS.tieMode
  const excludeStall = options.excludeStall ?? ARENA_BT_DEFAULTS.excludeStall
  const maxIterations = options.maxIterations ?? ARENA_BT_DEFAULTS.maxIterations
  const tolerance = options.tolerance ?? ARENA_BT_DEFAULTS.tolerance
  const ridge = options.ridge ?? ARENA_BT_DEFAULTS.ridge
  const warnings: string[] = []
  const guards: string[] = [...ARENA_GUARDS_BT]

  const nodeSet = new Set<string>(ids ?? [])
  for (const o of observations) {
    nodeSet.add(o.a)
    nodeSet.add(o.b)
  }
  const nodeIds = [...nodeSet].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
  const index = new Map(nodeIds.map((id, i) => [id, i]))
  const k = nodeIds.length

  const uninformativePairs: Array<{ a: string; b: string; reason: string }> = []
  const pairs: WeightedPair[] = []
  for (const o of observations) {
    const games = o.aWins + o.bWins + o.draws
    const stall = o.stall === true
    if (excludeStall && stall) {
      pairs.push({ a: o.a, b: o.b, effA: 0, effB: 0, n: 0, informative: false, reason: "stall 配对已排除（excludeStall）", stall: true })
      uninformativePairs.push({ a: o.a, b: o.b, reason: "stall 配对已排除（excludeStall）" })
      continue
    }
    if (tieMode === "decisive") {
      const n = o.aWins + o.bWins
      if (n === 0) {
        pairs.push({ a: o.a, b: o.b, effA: 0, effB: 0, n: 0, informative: false, reason: "全平局：决胜局 0，不含胜负信息", stall })
        uninformativePairs.push({ a: o.a, b: o.b, reason: "全平局：决胜局 0，不含胜负信息" })
        continue
      }
      pairs.push({ a: o.a, b: o.b, effA: o.aWins, effB: o.bWins, n, informative: true, reason: null, stall })
      continue
    }
    if (games === 0) {
      pairs.push({ a: o.a, b: o.b, effA: 0, effB: 0, n: 0, informative: false, reason: "零局数（缺数据，不得当 0 胜）", stall })
      uninformativePairs.push({ a: o.a, b: o.b, reason: "零局数（缺数据，不得当 0 胜）" })
      continue
    }
    pairs.push({ a: o.a, b: o.b, effA: o.aWins + 0.5 * o.draws, effB: o.bWins + 0.5 * o.draws, n: games, informative: true, reason: null, stall })
  }

  const gamesOf = new Array<number>(k).fill(0)
  for (const p of pairs) {
    if (!p.informative) continue
    gamesOf[index.get(p.a)!] += p.n
    gamesOf[index.get(p.b)!] += p.n
  }
  const unrateableIds = nodeIds.filter((_, i) => gamesOf[i] === 0)
  const fittedIds = nodeIds.filter((_, i) => gamesOf[i] > 0)
  if (fittedIds.length === 0) {
    return {
      tieMode, excludeStall, anchorId: null,
      ratings: {}, ratingsElo: {}, ratingStandardErrors: {}, contrasts: [],
      iterations: 0, converged: false, logLikelihood: null,
      fittedIds: [], unrateableIds, disconnectedIds: [], uninformativePairs,
      connected: false, guards,
      warnings: [...warnings, "无任何有效配对（全部缺数据 / 全平局且 tieMode=decisive）⇒ 无法拟合 BT"],
    }
  }

  const fittedIndex = new Map(fittedIds.map((id, i) => [id, i]))
  const kf = fittedIds.length
  // 连通性（只用 informative 边）
  const adj = Array.from({ length: kf }, () => new Set<number>())
  for (const p of pairs) {
    if (!p.informative) continue
    const i = fittedIndex.get(p.a)!
    const j = fittedIndex.get(p.b)!
    adj[i].add(j)
    adj[j].add(i)
  }
  const anchorId = options.anchorId !== undefined && fittedIndex.has(options.anchorId)
    ? options.anchorId
    : fittedIds[0]
  const seen = new Set<number>([fittedIndex.get(anchorId)!])
  const queue = [fittedIndex.get(anchorId)!]
  while (queue.length > 0) {
    const cur = queue.pop()!
    for (const nxt of adj[cur]) {
      if (!seen.has(nxt)) {
        seen.add(nxt)
        queue.push(nxt)
      }
    }
  }
  const disconnectedIds = fittedIds.filter((id) => !seen.has(fittedIndex.get(id)!))
  const connected = disconnectedIds.length === 0
  if (!connected) {
    warnings.push(
      `配对图不连通：${disconnectedIds.join(", ")} 与锚点 ${anchorId} 之间没有 informative 边（全平局 / 缺数据 / stall 被排除）`
      + ` ⇒ 这些节点的评级差不可识别，SE 报 null（**不得读作 0**）`,
    )
  }
  if (unrateableIds.length > 0) {
    warnings.push(`零局数节点（不给评级，≠ 评级 0）：${unrateableIds.join(", ")}`)
  }
  if (uninformativePairs.length > 0) {
    warnings.push(`不含胜负信息的配对 ${uninformativePairs.length} 条（进 uninformativePairs，按 0 信息处理）`)
  }
  if (ridge > 0) warnings.push(`使用岭正则 λ=${ridge}（全败/零有效胜场节点的数值稳值措施，评级有偏）`)

  // MM 迭代（π 空间 + 逐步归一）
  const pi = new Array<number>(kf).fill(1)
  const theta = new Array<number>(kf).fill(0)
  const effWins = new Array<number>(kf).fill(0)
  const nMat: number[][] = Array.from({ length: kf }, () => new Array<number>(kf).fill(0))
  for (const p of pairs) {
    if (!p.informative) continue
    const i = fittedIndex.get(p.a)!
    const j = fittedIndex.get(p.b)!
    effWins[i] += p.effA
    effWins[j] += p.effB
    nMat[i][j] += p.n
    nMat[j][i] += p.n
  }
  const zeroWin = fittedIds.filter((_, i) => effWins[i] <= 0)
  if (zeroWin.length > 0) {
    warnings.push(
      `节点 ${zeroWin.join(", ")} 的有效胜场为 0（全败且无平局）⇒ MLE 无下界，评级退化到数值下界（SE 仍可读）`,
    )
  }
  let converged = false
  let iterations = 0
  for (let it = 0; it < maxIterations; it++) {
    iterations = it + 1
    const next = new Array<number>(kf).fill(0)
    for (let i = 0; i < kf; i++) {
      let denom = ridge
      for (let j = 0; j < kf; j++) {
        if (i === j || nMat[i][j] === 0) continue
        denom += nMat[i][j] / (pi[i] + pi[j])
      }
      const w = effWins[i] <= 0 ? 1e-12 : effWins[i]
      next[i] = denom > 0 ? w / denom : 1
    }
    // 归一（几何均值 = 1 ⇒ θ 均值为 0）
    let logSum = 0
    for (const v of next) logSum += Math.log(v)
    const shift = Math.exp(-logSum / kf)
    let maxDelta = 0
    for (let i = 0; i < kf; i++) {
      const v = next[i] * shift
      const d = Math.abs(Math.log(v) - Math.log(pi[i]))
      if (d > maxDelta) maxDelta = d
      pi[i] = v
    }
    for (let i = 0; i < kf; i++) theta[i] = Math.log(pi[i])
    if (maxDelta < tolerance) {
      converged = true
      break
    }
  }

  // 锚定：θ_i − θ_anchor
  const anchorTheta = theta[fittedIndex.get(anchorId)!]
  const anchored = theta.map((t) => t - anchorTheta)

  // 加权对数似然（诊断）
  let logLik = 0
  for (const p of pairs) {
    if (!p.informative) continue
    const i = fittedIndex.get(p.a)!
    const j = fittedIndex.get(p.b)!
    const lse = Math.log(Math.exp(theta[i]) + Math.exp(theta[j]))
    logLik += p.effA * theta[i] + p.effB * theta[j] - p.n * lse
  }

  // Fisher 信息（用拟合的 p）
  const info: number[][] = Array.from({ length: kf }, () => new Array<number>(kf).fill(0))
  for (const p of pairs) {
    if (!p.informative) continue
    const i = fittedIndex.get(p.a)!
    const j = fittedIndex.get(p.b)!
    const pi_i = Math.exp(theta[i])
    const pi_j = Math.exp(theta[j])
    const s = pi_i + pi_j
    const w = p.n * (pi_i * pi_j) / (s * s)
    info[i][i] += w
    info[j][j] += w
    info[i][j] -= w
    info[j][i] -= w
  }
  // 约化（只保留**锚点连通分量**内、且非锚点的节点）——断裂侧不给 SE（不是 0）
  const anchorFittedIndex = fittedIndex.get(anchorId)!
  const keep: number[] = []
  for (let i = 0; i < kf; i++) if (i !== anchorFittedIndex && seen.has(i)) keep.push(i)
  const red = keep.map((i) => keep.map((j) => info[i][j]))
  const redInv = keep.length > 0 ? invertSymmetric(red) : []
  if (redInv === null) {
    warnings.push("锚点连通分量的 Fisher 信息子阵奇异（数值退化）⇒ 该分量 SE 报 null")
  }
  const cov: number[][] = Array.from({ length: kf }, () => new Array<number>(kf).fill(0))
  if (redInv !== null) {
    keep.forEach((i, ri) => {
      keep.forEach((j, rj) => {
        cov[i][j] = redInv[ri][rj]
      })
    })
  }

  const ratings: Record<string, number> = {}
  const ratingsElo: Record<string, number> = {}
  const ratingStandardErrors: Record<string, number | null> = {}
  fittedIds.forEach((id, i) => {
    ratings[id] = anchored[i]
    ratingsElo[id] = anchored[i] * (400 / Math.LN10)
    const reachable = seen.has(i) && redInv !== null
    ratingStandardErrors[id] = reachable ? Math.sqrt(Math.max(cov[i][i], 0)) : null
  })

  const contrasts: BradleyTerryContrast[] = []
  for (let i = 0; i < kf; i++) {
    for (let j = i + 1; j < kf; j++) {
      const d = anchored[i] - anchored[j]
      const reachable = seen.has(i) && seen.has(j) && redInv !== null
      const v = reachable ? cov[i][i] + cov[j][j] - 2 * cov[i][j] : null
      const se = v !== null ? Math.sqrt(Math.max(v, 0)) : null
      contrasts.push({
        a: fittedIds[i],
        b: fittedIds[j],
        deltaLogit: d,
        seLogit: se,
        ...contrastReadingOf(d, se),
        resolvability: se !== null ? resolvabilityOf(se) : null,
        uninformative: !reachable,
      })
    }
  }

  if (!converged) warnings.push(`MM 迭代 ${iterations} 次未收敛（tolerance=${tolerance}）⇒ 评级不可信`)
  return {
    tieMode, excludeStall, anchorId,
    ratings, ratingsElo, ratingStandardErrors, contrasts,
    iterations, converged, logLikelihood: logLik,
    fittedIds, unrateableIds, disconnectedIds, uninformativePairs,
    connected, guards, warnings,
  }
}

// ── 口径护栏与渲染 ────────────────────────────────────────────────────

export const ARENA_GUARDS: readonly string[] = [
  "协议 v3 = 池内全配对（round-robin）+ 可选外部参考（**参考树必须声明归属臂且不属于被测臂**；§6.4 修的就是「参考=被测臂最弱树」）。",
  "配对记分 = 协议 v2 公式（与 variance/tools/analyze.py 逐字同源）：A 的配对胜 = dir1.wins + dir2.losses；winRate=(W+0.5·D)/slots；ΔWR=(W−L)/(W+L)（平局不进分母；分母 0 ⇒ ΔWR=null，不是 0%）。",
  "平局按 0.5 记分（一等读数）；drawRate 与 stall 表型必须与 ΔWR 同读（d7 同树镜像 ~100% 平局，ΔWR 在那里退化成二值读数；§6.3）。",
  "stall 判据（只用 summary.json）：drawRate≥0.5 ⇒ draw-dominated；max(两方向 avgRounds)/maxRounds≥0.9 且 draws>0 ⇒ round-cap。命中任一即 stall。",
  "缺失数据纪律：summary 缺的方向不得当 0 胜；两方向全缺 ⇒ 整条不进 BT；只有一个方向 ⇒ 只用现存方向并告警。零局数节点不给评级（≠ 评级 0）。",
  "配对读数必须读**反向批的 summary.json**（参考执舵批；其 losses = 候选 wins），不是 summary.side1.json（后者会把候选 losses 重复计入；§6.8）。",
]

export const ARENA_GUARDS_BT: readonly string[] = [
  "BT 主口径 = 平局 0.5 记分的普通 BT（tieMode=half；与协议 v2 的 winRate 同口径）。未选 Davidson 扩展：其平局参数 ν 在全平局配对上不可识别，会把「零信息」伪装成「估出了 ν」。",
  "SE = Fisher 信息近似（非 bootstrap）：J_ij = n_ij·p_ij·q_ij，锚定节点后取约化子阵求逆；单点评级 SE 一律是「相对锚点」的 SE（BT 只在差的意义下可识别）。",
  "分辨力换算走 logit 尺度：ΔWR = 2σ(θ)−1 ⇒ δ 法 sd(ΔWR) 的百分点系数 = 50·se(θ)（近 50% 处；|θ|≳0.5 时会高估宽度）；MDE80 = 2.8016·se（θ 尺度）再经 σ 映射成百分点；功效 = Φ(θ*/se − 1.96)。判据不要建在线性化的 ΔWR 上（会把所需局数放大 4 倍）。",
  "不连通 / 全平局 ⇒ 断裂侧 SE = null（不得读作 0）；锚点连通分量内仍给 SE。tieMode=decisive 是敏感性口径，全平局配对在该口径下整条丢弃（正是「不含胜负信息」的显示化）。",
  "分辨力由**设计**决定（局数 × 池大小）：round-robin 的任意两节点对比 se(θ) = √(1/(K·g·w))，w ≈ 0.19–0.25 ⇒ K 越大、同一目标分辨力所需总局数越多（见 roundRobinDesignTable）。",
]

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

/** 纯函数：逐配对表（含 drawRate / stall / ΔWR / 0.5 记分 winRate） */
export function renderArenaPairingTable(readings: readonly ArenaPairReading[]): string {
  const out: string[] = []
  out.push("| 配对 | 类型 | 方向 | W-L-D | 槽位 | 决胜 | A winRate(0.5) | A ΔWR | 平局率 | stall | 理由 |")
  out.push("|---|---|---:|---:|---:|---:|---:|---:|---:|:---:|---|")
  for (const r of readings) {
    out.push(
      `| ${r.a} × ${r.b} | ${r.kind} | ${r.directions} | ${r.aWins}-${r.bWins}-${r.draws} | ${r.slots} | ${r.decisive}`
      + ` | ${pct(r.aWinRate)} | ${r.deltaWR === null ? "n/a" : `${(r.deltaWR * 100).toFixed(1)}pp`}`
      + ` | ${pct(r.drawRate)} | ${r.stall.stall ? r.stall.reasons.join("+") : "—"} | ${r.stall.detail} |`,
    )
  }
  return out.join("\n")
}

/** 纯函数：逐节点读数表（含 stall 暴露率） */
export function renderArenaNodeTable(readings: readonly ArenaNodeReading[]): string {
  const out: string[] = []
  out.push("| 节点 | 角色 | 臂 | 配对 | 槽位 | W-L-D | winRate(0.5) | 平局占比 | 决胜占比 | stall 配对 | 全平局配对 |")
  out.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const r of readings) {
    out.push(
      `| ${r.id} | ${r.kind} | ${r.arm ?? "?"} | ${r.pairings} | ${r.slots} | ${r.wins}-${r.losses}-${r.draws}`
      + ` | ${pct(r.winRate)} | ${pct(r.drawShare)} | ${pct(r.decisiveShare)} | ${r.stallPairings} | ${r.allDrawPairings} |`,
    )
  }
  return out.join("\n")
}

/** 纯函数：BT 评级表 */
export function renderBtRatingTable(result: BradleyTerryResult): string {
  const out: string[] = []
  const ids = result.fittedIds.slice().sort((a, b) => (result.ratings[b] ?? 0) - (result.ratings[a] ?? 0))
  out.push(`| 名次 | 节点 | 评级 θ | Elo | SE(θ，相对锚点 ${result.anchorId ?? "—"}) | 判定 |`)
  out.push("|---:|---|---:|---:|---:|---|")
  ids.forEach((id, i) => {
    const se = result.ratingStandardErrors[id]
    out.push(
      `| ${i + 1} | ${id} | ${(result.ratings[id] ?? NaN).toFixed(4)} | ${(result.ratingsElo[id] ?? NaN).toFixed(1)}`
      + ` | ${se === null || se === undefined ? "n/a（不可识别）" : se.toFixed(4)}`
      + ` | ${se === null || se === undefined ? "未识别" : "可读"} |`,
    )
  })
  return out.join("\n")
}

/** 纯函数：BT 全对对比表（分辨力读数；`ΔWR` 与 CI 均为**文档 ΔWR 口径**，CI 用 logistic 反变换） */
export function renderBtContrastTable(result: BradleyTerryResult): string {
  const out: string[] = []
  out.push("| A | B | Δθ | SE(Δθ) | ΔWR(A−B)† | 95% CI(A−B)†（logistic） | 95% CI（δ 法参考）‡ | 功效@15pp | 功效@20pp | MDE80(θ→pp) | 该对比含信息 |")
  out.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|:---:|")
  for (const c of result.contrasts) {
    const res = c.resolvability
    out.push(
      `| ${c.a} | ${c.b} | ${c.deltaLogit.toFixed(4)} | ${c.seLogit === null ? "n/a" : c.seLogit.toFixed(4)}`
      + ` | ${c.deltaWRpp.toFixed(1)}pp`
      + ` | ${c.ci95 === null ? "n/a" : `[${c.ci95.lowPp.toFixed(1)}, ${c.ci95.highPp.toFixed(1)}]pp`}`
      + ` | ${c.ci95DeltaMethodPp === null ? "n/a" : `[${c.ci95DeltaMethodPp.lowPp.toFixed(1)}, ${c.ci95DeltaMethodPp.highPp.toFixed(1)}]pp`}`
      + ` | ${res === null ? "n/a" : `${(res.power15pp * 100).toFixed(0)}%`}`
      + ` | ${res === null ? "n/a" : `${(res.power20pp * 100).toFixed(0)}%`}`
      + ` | ${res === null ? "n/a" : `${res.mde80Pp.toFixed(1)}pp`} | ${c.uninformative ? "否" : "是"} |`,
    )
  }
  out.push("")
  out.push("† **文档 ΔWR 口径**（docs §10.18）：`ΔWR = (2σ(Δθ) − 1)·100`，与 `pairs[].deltaWR`、`MDE80(θ→pp)` 同尺度；")
  out.push("  `CI` 端点用 logistic 反变换 `(2σ(Δθ ∓ 1.96·se) − 1)·100`（`ci95Method=\"logistic\"`）。")
  out.push("‡ δ 法参考：`ΔWR ± 1.96·50·se`；只在 `|Δθ| ≲ 0.5` 处接近 logistic 区间，**判据读 logistic 列**。")
  return out.join("\n")
}

/** 纯函数：完整 arena 段落（结论 + 四张表 + 护栏 + 告警） */
export function renderArenaMarkdown(input: {
  title?: string
  params: Record<string, string | number>
  nodeReadings: readonly ArenaNodeReading[]
  pairReadings: readonly ArenaPairReading[]
  bt: BradleyTerryResult
  warnings: readonly string[]
  guards?: readonly string[]
}): string {
  const out: string[] = []
  out.push(`# ${input.title ?? "plan:arena 报告（协议 v3：round-robin + Bradley-Terry）"}`)
  out.push("")
  for (const [k, v] of Object.entries(input.params)) out.push(`- ${k} = ${v}`)
  out.push("")
  out.push("## 逐配对读数（平局 0.5 记分 + stall 单列）")
  out.push("")
  out.push(renderArenaPairingTable(input.pairReadings))
  out.push("")
  out.push("## 逐节点读数")
  out.push("")
  out.push(renderArenaNodeTable(input.nodeReadings))
  out.push("")
  out.push(`## Bradley-Terry 评级（tieMode=${input.bt.tieMode}${input.bt.excludeStall ? " · excludeStall" : ""}`
    + ` · anchor=${input.bt.anchorId ?? "—"} · iterations=${input.bt.iterations} · converged=${input.bt.converged}`
    + ` · logLik=${input.bt.logLikelihood === null ? "n/a" : input.bt.logLikelihood.toFixed(3)}）`)
  out.push("")
  out.push(renderBtRatingTable(input.bt))
  out.push("")
  out.push("## 全对对比与分辨力")
  out.push("")
  out.push(renderBtContrastTable(input.bt))
  out.push("")
  out.push("## 口径护栏")
  out.push("")
  for (const g of input.guards ?? input.bt.guards) out.push(`- ${g}`)
  out.push("")
  const warnings = [...input.warnings, ...input.bt.warnings]
  if (warnings.length > 0) {
    out.push("## 告警")
    out.push("")
    for (const w of warnings) out.push(`- ${w}`)
    out.push("")
  }
  return out.join("\n")
}
