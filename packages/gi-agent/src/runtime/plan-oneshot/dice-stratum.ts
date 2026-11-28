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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * G4 骰面组成位移（泛化性读数 A3）：**描述性 robustness**，不是过拟合的直接识别。
 *
 * 口径来源 = `docs/records/proposed/testing/2026-10-31-tournament-randomness-sampling-and-generalization.md`
 * 的「G4（可选）」与「审阅意见 #9」。实现前先按审阅意见修掉两个设计缺陷：
 *
 * 1. **内生变量**：分层用的骰面必须是**首次 roll、任何 policy 行动之前**的骰面。
 *    reroll 之后（或任何计划决策之后）的骰面已被 plan 决策影响，拿它分层会把「计划选择」
 *    的效应混进「骰面组成」的对比。本模块只接受显式传入的 `initialDice`（{@link DiceStratumGameRow.initialDice}），
 *    并给出唯一取数适配器 {@link openingDiceOfTrace}：取 trace 里首个 `rerollDice` 决策点的
 *    `decisionView.dice`（决策前快照），**不从**决策后状态或 summary 反填。
 * 2. **DiceType 不是点数骰**：`PbDiceType` 是元素/万能**类别**（0 = 脱敏、1..7 = 元素、
 *    8 = omni），枚举值求和没有游戏含义。因此本模块不用「和值」，改用两个可核对的计数轴：
 *    可用骰数（face ∈ 牌表元素集 ∪ {omni}）分 5 档 × 万能骰数（0 / 1 / 2+）分 3 档 =
 *    **15 格**。分档常量是模块级常量，跑批中不可改（改档位 = 改 schema 版本）。
 *
 * 读数形状：在 `plan × matchup × planSide` 单元内，按 15 格分层，比较「该**精确**骰面组合
 * 在证据池出现过（seen）」与「未出现过（unseen）」两类的局均分差，按**预注册权重**（层内
 * 局数）合并；每格任一侧样本不足 `minGamesPerArm` ⇒ 该格 n/a（`null`，不是 0）。
 * 未调整的 seen−unseen 原始差同时报告，并明确标注它混入组成/macthup/seat 差异。
 *
 * 解释边界：证据池越大，seen 覆盖自然越广 ⇒ 本读数只能作描述性 robustness，
 * 不能单独归因为过拟合（归因要求先验的消融设计）。
 */

/** **报告** schema（档位常量变化即升版本；`computeDiceStratumShift` 的返回值带这个值） */
export const DICE_STRATUM_SCHEMA = "plan-dice-stratum/1" as const

/**
 * **输入旁档** schema（生产者在 G4 输入侧写出的唯一规范值）。
 *
 * 为什么与 {@link DICE_STRATUM_SCHEMA} 分开：报告是「读数产物」、输入是「逐局行」，两者的兼容承诺
 * 不同（报告 schema 变动 = 读侧判据变了；输入 schema 变动 = 生产者/消费者的字段契约变了）。早前两者
 * 共用 `plan-dice-stratum/1`，导致 `run-plan-generalization` 写出 `plan-dice-stratum-input/1` 时
 * {@link parseDiceStratumInput} 拒收（`--input` 复算不可用）——现在输入侧以本常量为准，
 * 报告侧保持 {@link DICE_STRATUM_SCHEMA} 不变。
 */
export const DICE_STRATUM_INPUT_SCHEMA = "plan-dice-stratum-input/1" as const

/** 口径声明（原样落盘；读侧不得改写） */
export const DICE_STRATUM_POLICY = {
  diceType: "category-not-points",
  snapshot: "first-roll-before-any-policy-action",
  cells: "useful-count-bucket(5) × omni-count-bucket(3) = 15",
  weights: "unit-games",
  reading: "descriptive-robustness",
  forbidden: [
    "把 DiceType 枚举值当点数求和（没有游戏含义）",
    "用 reroll 后（或任何 policy 行动后）的骰面分层（内生）",
    "把 seen/unseen 胜率差单独读成过拟合（证据池越大 seen 覆盖越广）",
  ],
} as const

/** 合法骰面（= trace `DICE_TYPE_NAMES` 的 1..8；脱敏 `unspecified` 与 `?n` 不在内） */
export const DICE_FACES = ["cryo", "hydro", "pyro", "electro", "anemo", "geo", "dendro", "omni"] as const
export type DiceFace = (typeof DICE_FACES)[number]

/** 可用骰数档（face ∈ 牌表元素集 ∪ {omni}） */
export const USEFUL_COUNT_BUCKETS = ["0-1", "2-3", "4-5", "6-7", "8"] as const
/** 万能骰数档 */
export const OMNI_COUNT_BUCKETS = ["0", "1", "2+"] as const

/** 15 格的格标签（`u<可用档>/o<万能档>`；顺序固定，供逐格报表与缺失格清单共用） */
export const DICE_STRATUM_CELL_LABELS: readonly string[] = USEFUL_COUNT_BUCKETS.flatMap((useful) =>
  OMNI_COUNT_BUCKETS.map((omni) => "u" + useful + "/o" + omni),
)

/** 缺省：每格每侧至少多少局才给差值（预注册常量；改它须改 schema） */
export const DEFAULT_MIN_GAMES_PER_ARM = 8
/** 缺省：每格至少多少局才进入分层表（含 n/a 行也要有数据可看） */
export const DEFAULT_MIN_GAMES_PER_UNIT = 1

export interface DiceStratum {
  /** 15 格标签之一 */
  cell: string
  /** 可用骰数 = face ∈ 元素集 ∪ {omni} */
  usefulCount: number
  /** 万能骰数 */
  omniCount: number
  /** 非可用骰数（= diceCount − usefulCount） */
  offElementCount: number
  /** 该侧起手骰枚数（通常 8；不硬编码） */
  diceCount: number
}

/** 单局输入行（`initialDice` 必须是首次 roll、任何 policy 行动之前的快照） */
export interface DiceStratumGameRow {
  gameId: string
  seed: number
  planId: string
  matchup: string
  planSide: 0 | 1
  /** 局分：1 胜 / 0.5 平 / 0 负 */
  score: number
  /** 该侧首回合起手骰面（顺序 = 引擎骰序；枚数不硬编码） */
  initialDice: readonly string[]
  /** 该计划牌表可支付的元素集合（不含 omni；omni 由本模块自动视为可用） */
  elementSet: readonly string[]
}

export interface DiceStratumInput {
  /**
   * 输入旁档的 schema 标记（`plan-dice-stratum-input/1`；兼容值 `plan-dice-stratum/1`）。
   * 计算函数**不读**该字段（纯统计只看行），它只在落盘/回读时用于自描述与校验。
   */
  schema?: string
  planId?: string
  /** 评级池（被测量的那一池） */
  ratingGames: readonly DiceStratumGameRow[]
  /** 证据池（只用来判定「该精确骰面组合是否出现过」，结局分不参与） */
  evidenceGames: readonly DiceStratumGameRow[]
}

export interface DiceStratumOptions {
  /** 每格每侧至少多少局才给差值（缺省 8） */
  minGamesPerArm?: number
  /** 每格至少多少局才进分层表（缺省 1） */
  minGamesPerUnit?: number
}

type ArmReading = { games: number; mean: number | null }

export interface DiceStratumUnitReading {
  planId: string
  matchup: string
  planSide: 0 | 1
  cell: string
  stratum: DiceStratum
  seen: ArmReading
  unseen: ArmReading
  /** seen − unseen；n/a（样本不足）时为 null */
  difference: number | null
  status: "ok" | "n/a"
  reason: "insufficient-games-in-an-arm" | null
  /** 预注册权重 = 该格参与对比的局数；n/a 时 null */
  weight: number | null
}

export interface DiceStratumReport {
  schema: typeof DICE_STRATUM_SCHEMA
  policy: typeof DICE_STRATUM_POLICY
  planId: string | null
  input: {
    ratingGames: number
    evidenceGames: number
    /** 骰面无法分类（`unspecified` / `?n` / 非骰面字符串）而被剔除的局数；不猜 */
    skippedUnclassified: number
    /** 实际出现的格数（0..15） */
    cellsObserved: number
    /** 15 格里没有数据的格 */
    missingCells: readonly string[]
  }
  options: { minGamesPerArm: number; minGamesPerUnit: number }
  adjusted: {
    /** 预注册权重（层内局数）合并的 seen − unseen；n/a 时为 null */
    delta: number | null
    status: "ok" | "n/a"
    reason: "no-unit-with-both-arms" | "insufficient-games-in-an-arm" | "no-games" | null
    unitsUsed: number
    unitsWithBothArms: number
    unitsTotal: number
    /** 参与加权的局数 / 评级池可分类局数（覆盖度；< 1 表示有格因样本不足被剔除） */
    coverage: number | null
  }
  /**
   * 未调整的 seen − unseen 原始差：**只作描述**。它混入 matchup / seat / 骰面组成分布差，
   * 不能读成骰面效应。
   */
  raw: {
    delta: number | null
    status: "ok" | "n/a"
    reason: "insufficient-games-in-an-arm" | "no-games" | null
    seen: ArmReading
    unseen: ArmReading
  }
  units: readonly DiceStratumUnitReading[]
  notes: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isDiceFace(value: unknown): value is DiceFace {
  return typeof value === "string" && (DICE_FACES as readonly string[]).includes(value)
}

function meanOf(scores: readonly number[]): number | null {
  if (scores.length === 0) return null
  let sum = 0
  for (const score of scores) sum += score
  return sum / scores.length
}

function usefulBucketOf(count: number): string {
  if (count <= 1) return "0-1"
  if (count <= 3) return "2-3"
  if (count <= 5) return "4-5"
  if (count <= 7) return "6-7"
  return "8"
}

function omniBucketOf(count: number): string {
  if (count <= 0) return "0"
  if (count === 1) return "1"
  return "2+"
}

/**
 * 单局分格：`elementSet` 只认元素面（omni 自动可用）。骰面含脱敏值或未知值时返回 null
 * ——**不把未知骰面猜成某个元素**，由调用侧计入 `skippedUnclassified`。
 */
export function diceStratumOf(
  dice: readonly string[],
  elementSet: readonly string[],
): DiceStratum | null {
  if (dice.length === 0) return null
  const usableElements = new Set(elementSet.filter((face) => isDiceFace(face) && face !== "omni"))
  let usefulCount = 0
  let omniCount = 0
  for (const face of dice) {
    if (!isDiceFace(face)) return null
    if (face === "omni") {
      omniCount += 1
      usefulCount += 1
      continue
    }
    if (usableElements.has(face)) usefulCount += 1
  }
  return {
    cell: "u" + usefulBucketOf(usefulCount) + "/o" + omniBucketOf(omniCount),
    usefulCount,
    omniCount,
    offElementCount: dice.length - usefulCount,
    diceCount: dice.length,
  }
}

/**
 * 精确骰面组合的规范键（用于 seen/unseen 判定）：必须可分类的骰面，按面名排序后拼接，
 * 与骰序无关（引擎骰序不是组成信息）。不可分类 ⇒ null。
 */
export function diceIdentityOf(dice: readonly string[]): string | null {
  if (dice.length === 0) return null
  for (const face of dice) if (!isDiceFace(face)) return null
  return [...dice].sort().join("|")
}

function cellKeyOf(row: Pick<DiceStratumGameRow, "planId" | "matchup" | "planSide">): string {
  return row.planId + "\u0000" + row.matchup + "\u0000" + String(row.planSide)
}

function notesOf(): string[] {
  return [
    "分层骰面 = 首次 roll、任何 policy 行动之前（reroll 前）的快照；禁止用决策后骰面。",
    "DiceType 是元素/万能类别，不是点数：档位用可用骰数（元素集 ∪ omni）与万能骰数两个计数轴，共 15 格。",
    "seen = 该精确骰面组合在证据池出现过；unseen = 未出现过。比较在 plan × matchup × planSide 单元内按 15 格分层进行。",
    "合并权重 = 层内局数（预注册公式）；每格每侧不足 minGamesPerArm 时该格 n/a（null，不是 0）。",
    "raw 差未调整组成分布，只作描述；adjusted 覆盖度 < 1 时须同时看 coverage 与 n/a 格。",
    "解释边界：证据池越大 seen 覆盖自然越广 ⇒ 本读数只作描述性 robustness，不单独识别过拟合。",
  ]
}

/**
 * 计算 G4 读数。纯函数、零 IO、零随机（不含区间：样本不足报 n/a）。
 */
export function computeDiceStratumShift(
  input: DiceStratumInput,
  options: DiceStratumOptions = {},
): DiceStratumReport {
  const minGamesPerArm = Math.max(1, Math.floor(options.minGamesPerArm ?? DEFAULT_MIN_GAMES_PER_ARM))
  const minGamesPerUnit = Math.max(1, Math.floor(options.minGamesPerUnit ?? DEFAULT_MIN_GAMES_PER_UNIT))
  const planId = input.planId ?? null

  // seen 集合按单元格（plan × matchup × planSide）判定：同一格内才可比较
  const seenByCell = new Map<string, Set<string>>()
  for (const row of input.evidenceGames) {
    const identity = diceIdentityOf(row.initialDice)
    if (identity === null) continue
    const key = cellKeyOf(row)
    const set = seenByCell.get(key) ?? new Set<string>()
    set.add(identity)
    seenByCell.set(key, set)
  }

  interface UnitAccumulator {
    key: string
    planId: string
    matchup: string
    planSide: 0 | 1
    cell: string
    stratum: DiceStratum
    seen: number[]
    unseen: number[]
  }
  const units = new Map<string, UnitAccumulator>()
  let skippedUnclassified = 0
  let classifiedGames = 0
  const cellsObserved = new Set<string>()
  for (const row of input.ratingGames) {
    const stratum = diceStratumOf(row.initialDice, row.elementSet)
    const identity = diceIdentityOf(row.initialDice)
    if (stratum === null || identity === null) {
      skippedUnclassified += 1
      continue
    }
    classifiedGames += 1
    cellsObserved.add(stratum.cell)
    const unitKey = cellKeyOf(row) + "\u0000" + stratum.cell
    let unit = units.get(unitKey)
    if (!unit) {
      unit = {
        key: unitKey,
        planId: row.planId,
        matchup: row.matchup,
        planSide: row.planSide,
        cell: stratum.cell,
        stratum,
        seen: [],
        unseen: [],
      }
      units.set(unitKey, unit)
    }
    const seen = seenByCell.get(cellKeyOf(row))?.has(identity) === true
    if (seen) unit.seen.push(row.score)
    else unit.unseen.push(row.score)
  }

  const readings: DiceStratumUnitReading[] = []
  let weightedSum = 0
  let weightTotal = 0
  let unitsUsed = 0
  let unitsWithBothArms = 0
  let unitsTotal = 0
  for (const unit of [...units.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
    const total = unit.seen.length + unit.unseen.length
    if (total < minGamesPerUnit) continue
    unitsTotal += 1
    const bothArms = unit.seen.length > 0 && unit.unseen.length > 0
    if (bothArms) unitsWithBothArms += 1
    const ok = unit.seen.length >= minGamesPerArm && unit.unseen.length >= minGamesPerArm
    const seenMean = meanOf(unit.seen)
    const unseenMean = meanOf(unit.unseen)
    const difference = ok && seenMean !== null && unseenMean !== null ? seenMean - unseenMean : null
    if (difference !== null) {
      weightedSum += total * difference
      weightTotal += total
      unitsUsed += 1
    }
    readings.push({
      planId: unit.planId,
      matchup: unit.matchup,
      planSide: unit.planSide,
      cell: unit.cell,
      stratum: unit.stratum,
      seen: { games: unit.seen.length, mean: seenMean },
      unseen: { games: unit.unseen.length, mean: unseenMean },
      difference,
      status: difference === null ? "n/a" : "ok",
      reason: difference === null ? "insufficient-games-in-an-arm" : null,
      weight: difference === null ? null : total,
    })
  }

  const seenAll: number[] = []
  const unseenAll: number[] = []
  for (const unit of units.values()) {
    seenAll.push(...unit.seen)
    unseenAll.push(...unit.unseen)
  }
  const rawSeenMean = meanOf(seenAll)
  const rawUnseenMean = meanOf(unseenAll)
  const rawOk = seenAll.length >= minGamesPerArm && unseenAll.length >= minGamesPerArm
  const rawDelta = rawOk && rawSeenMean !== null && rawUnseenMean !== null ? rawSeenMean - rawUnseenMean : null
  const rawReason =
    rawDelta !== null
      ? null
      : seenAll.length === 0 && unseenAll.length === 0
        ? "no-games"
        : "insufficient-games-in-an-arm"

  const adjustedDelta = weightTotal > 0 ? weightedSum / weightTotal : null
  const missingCells = DICE_STRATUM_CELL_LABELS.filter((cell) => !cellsObserved.has(cell))

  return {
    schema: DICE_STRATUM_SCHEMA,
    policy: DICE_STRATUM_POLICY,
    planId,
    input: {
      ratingGames: input.ratingGames.length,
      evidenceGames: input.evidenceGames.length,
      skippedUnclassified,
      cellsObserved: cellsObserved.size,
      missingCells,
    },
    options: { minGamesPerArm, minGamesPerUnit },
    adjusted: {
      delta: adjustedDelta,
      status: adjustedDelta === null ? "n/a" : "ok",
      reason:
        adjustedDelta !== null
          ? null
          : unitsWithBothArms === 0
            ? "no-unit-with-both-arms"
            : "insufficient-games-in-an-arm",
      unitsUsed,
      unitsWithBothArms,
      unitsTotal,
      coverage: classifiedGames > 0 && weightTotal > 0 ? weightTotal / classifiedGames : null,
    },
    raw: {
      delta: rawDelta,
      status: rawDelta === null ? "n/a" : "ok",
      reason: rawReason,
      seen: { games: seenAll.length, mean: rawSeenMean },
      unseen: { games: unseenAll.length, mean: rawUnseenMean },
    },
    units: readings,
    notes: notesOf(),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 取数适配器：首个 rerollDice 决策点的决策前骰面（唯一允许的起手骰来源）
// ─────────────────────────────────────────────────────────────────────────────

/** trace 条目里本适配器读到的最小形状（避免把 trace 的类型耦合进统计模块） */
export interface OpeningDiceTraceEntryLike {
  method: string
  decisionView?: { dice?: readonly string[] } | undefined
}

/**
 * 从单侧 trace 条目里取「首次 roll、任何 policy 行动之前」的骰面。
 *
 * 取法：首个 `rerollDice` 决策点的 `decisionView.dice`。该快照在**决策执行前**采集
 * （起手 reroll 尚未发生，plan 也还没做过任何选择），因此是首次 roll 的骰面。
 * 取不到（无 rerollDice 条目 / 无 decisionView / 骰面不可分类）⇒ `null`，不推断、不回填。
 */
export function openingDiceOfTrace(
  entries: readonly OpeningDiceTraceEntryLike[],
): readonly DiceFace[] | null {
  for (const entry of entries) {
    if (entry.method !== "rerollDice") continue
    const dice = entry.decisionView?.dice
    if (!Array.isArray(dice) || dice.length === 0) return null
    if (dice.some((face) => !isDiceFace(face))) return null
    return [...dice] as DiceFace[]
  }
  return null
}

export interface DiceStratumParseResult {
  input: DiceStratumInput | null
  errors: string[]
}

/**
 * 解析 G4 输入 sidecar：形状不对返回 errors，不静默清洗。
 *
 * 接受的 schema：`plan-dice-stratum-input/1`（{@link DICE_STRATUM_INPUT_SCHEMA}，规范值）与
 * `plan-dice-stratum/1`（{@link DICE_STRATUM_SCHEMA}，legacy/手写 sidecar 兼容）。
 * 逐局硬约束：score ∈ {0, 0.5, 1}；initialDice 非空字符串数组；elementSet 字符串数组；
 * gameId 在 ratingGames 内唯一。
 */
export function parseDiceStratumInput(value: unknown): DiceStratumParseResult {
  const errors: string[] = []
  if (!isRecord(value)) return { input: null, errors: ["input 不是对象"] }
  // 规范值优先：输入旁档 = plan-dice-stratum-input/1；兼容 legacy/手写 sidecar 的 plan-dice-stratum/1
  // （两者字段完全一致，差别只在自描述标记）。早前只认报告 schema ⇒ `--input` 复算被误拒。
  if (value.schema !== DICE_STRATUM_INPUT_SCHEMA && value.schema !== DICE_STRATUM_SCHEMA) {
    errors.push(
      "schema 应为 " + DICE_STRATUM_INPUT_SCHEMA + "（输入旁档规范值；兼容 " + DICE_STRATUM_SCHEMA + "）"
      + "，实际 " + String(value.schema),
    )
  }
  if (value.planId !== undefined && typeof value.planId !== "string") errors.push("planId 应为字符串")
  const parseGames = (raw: unknown, field: "ratingGames" | "evidenceGames"): DiceStratumGameRow[] => {
    if (!Array.isArray(raw)) {
      errors.push(field + " 应为数组")
      return []
    }
    const rows: DiceStratumGameRow[] = []
    const seenIds = new Set<string>()
    raw.forEach((item, index) => {
      const where = field + "[" + String(index) + "]"
      if (!isRecord(item)) {
        errors.push(where + " 不是对象")
        return
      }
      if (typeof item.gameId !== "string" || item.gameId.length === 0) errors.push(where + ".gameId 应为非空字符串")
      else if (field === "ratingGames" && seenIds.has(item.gameId)) errors.push(where + ".gameId 重复：" + item.gameId)
      else seenIds.add(item.gameId)
      if (typeof item.seed !== "number" || !Number.isInteger(item.seed)) errors.push(where + ".seed 应为整数")
      if (typeof item.planId !== "string" || item.planId.length === 0) errors.push(where + ".planId 应为非空字符串")
      if (typeof item.matchup !== "string" || item.matchup.length === 0) errors.push(where + ".matchup 应为非空字符串")
      if (item.planSide !== 0 && item.planSide !== 1) errors.push(where + ".planSide 应为 0 或 1")
      if (item.score !== 0 && item.score !== 0.5 && item.score !== 1) errors.push(where + ".score 应为 0 / 0.5 / 1")
      if (!Array.isArray(item.initialDice) || item.initialDice.some((face) => typeof face !== "string")) {
        errors.push(where + ".initialDice 应为字符串数组")
      }
      if (!Array.isArray(item.elementSet) || item.elementSet.some((face) => typeof face !== "string")) {
        errors.push(where + ".elementSet 应为字符串数组")
      }
      if (errors.some((message) => message.startsWith(where))) return
      rows.push({
        gameId: item.gameId as string,
        seed: item.seed as number,
        planId: item.planId as string,
        matchup: item.matchup as string,
        planSide: item.planSide as 0 | 1,
        score: item.score as number,
        initialDice: [...(item.initialDice as string[])],
        elementSet: [...(item.elementSet as string[])],
      })
    })
    return rows
  }
  const ratingGames = parseGames(value.ratingGames, "ratingGames")
  const evidenceGames = parseGames(value.evidenceGames, "evidenceGames")
  if (errors.length > 0) return { input: null, errors }
  return {
    input: {
      ...(value.planId !== undefined ? { planId: value.planId as string } : {}),
      ratingGames,
      evidenceGames,
    },
    errors,
  }
}
