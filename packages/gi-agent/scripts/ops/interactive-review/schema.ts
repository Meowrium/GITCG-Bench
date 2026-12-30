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
 * 交互模式复核的记录契约（P0-3 / P2-8 / P1-8 的 schema 面）。
 *
 * 两层数据，各有唯一版本号：
 *
 * - **逐拍证据**（`tick-evidence@1`）：一局中每个决策点一份文件，由实时驱动
 *   （`packages/gi-agent/.scratch/p0-driver.mts` / `shadow-live.mts`）落盘。它是
 *   标注时唯一允许的"当时局面"来源：当前玩家视角 state、pendingRequest、候选、
 *   matchedRule、fallbackUsed、thenMiss、sigHash、traceSeq、planId、parentPlanId、
 *   armId、计划路径、真实对手、p0_mulligan_deviated 与代码版本都在里面。
 * - **标注记录**（`review-record@2`）：人工/模型对某一拍的判定，一行一条 JSONL。
 *   v2 只新增两个可空键（`tickEvidencePath` / `tick`）与 `nullReasons`；旧记录
 *   （v1，没有 `recordVersion` 键）经 {@link upgradeLegacyRecord} 只标 null 与原因，
 *   **不倒填**任何旧数据。
 *
 * 口径纪律（与本仓 `docs/records/proposed/process/2026-11-13-deepseek-interactive-plan-review.md`
 * 的记录格式同源，并在其上补齐 P0-3/P2-8 缺的证据面）：
 * - 判不出 / 当时没记录的值一律 `null`，并在 `nullReasons` 写明原因；
 * - 枚举只允许本文件点名的取值；未知取值不静默接受（校验产出 `unknown-enum`）；
 * - 对手的骰面种类与手牌构成在当时就不可见（引擎 `exposeState` 把非本人骰面置
 *   `UNSPECIFIED`、把对手手牌 `definitionId` 置 0），证据侧只落数量，不落构成。
 */

/** 逐拍证据文件的 schema 标识（写进每个文件的 `schema` 键） */
export const TICK_EVIDENCE_SCHEMA = "interactive-review/tick-evidence@1" as const
/** 标注记录的 schema 标识（写进新记录的 `recordVersion` 键；旧记录没有该键） */
export const REVIEW_RECORD_VERSION = 2 as const

/** verdict 枚举（记录规范 §三；6 值，封闭） */
export const VERDICTS = [
  "match",
  "equivalent",
  "human_better",
  "tree_better",
  "uncertain",
  "unavailable",
] as const
export type Verdict = (typeof VERDICTS)[number]

/**
 * expressibility 枚举：记录规范没有定义该字段，以下是已落盘记录里出现过的四个取值。
 * 每个取值的判定规则与反例归 P2-7（标注枚举 schema 化）所有，本文件只固定字面集，
 * 不在此处重新定义语义。
 */
export const EXPRESSIBILITY = [
  "expressible_hit",
  "expressible_miss",
  "underspecified",
  "not_expressible",
] as const
export type Expressibility = (typeof EXPRESSIBILITY)[number]

/**
 * 树的可用性：记录规范 §四 定义 3 值；已落盘记录另出现 `static_rule_read`（按计划
 * 静态规则推读）与 `structurally_absent`（结构上无该动作）。后两者保留为合法取值，
 * 因为它们是**如实**的降级标注，不许为了凑规范改写成 `live_shadow`。
 */
export const TREE_AVAILABILITY = [
  "replay_signature_match",
  "live_shadow",
  "static_rule_read",
  "structurally_absent",
  "unavailable",
] as const
export type TreeAvailability = (typeof TREE_AVAILABILITY)[number]

/**
 * failureType 字面集（记录规范 §三，12 值，**可重叠**）。标注记录里一条可带多项；
 * 跨记录的标签**赋值**总数不等于决策点数（P2-7 口径：24 次赋值 = 5+5+4+3+3+2+1+1）。
 */
export const FAILURE_TYPES = [
  "no_rule",
  "wrong_priority",
  "candidate_missing",
  "dice_plan",
  "discard_value",
  "action_right",
  "reaction_route",
  "defense",
  "tempo",
  "hidden_info",
  "engine_mismatch",
  "other",
] as const
export type FailureType = (typeof FAILURE_TYPES)[number]

/**
 * 能力分类（P0-6 / P2-7）：每一条「树没这么做」都必须先回答「是计划没写，还是语言写不出」。
 * 判定规则与反例见 `annotation-spec.ts` 的 {@link CAPABILITY_CLASS_RULES}。
 */
export const CAPABILITY_CLASSES = ["plan-not-written", "language-unsupported", "not-applicable"] as const
export type CapabilityClass = (typeof CAPABILITY_CLASSES)[number]

/**
 * 证据等级（P1-8）：没有逐拍快照的实时读数只有一个等级——「转录一致、无法独立复算」。
 * 判定规则与反例见 `annotation-spec.ts` 的 {@link EVIDENCE_GRADE_RULES}。
 */
export const EVIDENCE_GRADES = [
  "recomputable",
  "transcript-consistent-not-recomputable",
  "derived-from-static-code",
] as const
export type EvidenceGrade = (typeof EVIDENCE_GRADES)[number]

/**
 * 第二复核（P2-7）：`human_better` / `tree_better` 是**改变修改方向**的判定，必须有人独立复核；
 * 复核结论与首判分开保存，不覆盖原判定。规则见 `annotation-spec.ts` 的 {@link SECOND_REVIEW_POLICY}。
 */
export interface SecondReview {
  /** 复核者标识（人名/模型名/流程 id） */
  reviewer: string
  /** 复核后的判定；与原判定不同时由 correction 记录原因 */
  verdict: Verdict
  /** 复核时刻（ISO 8601） */
  at: string
  /** 复核依据（一句话；可空） */
  note?: string | null
  /** 复核依据的证据等级（P1-8）：转录一致 / 可复算 / 静态推导 */
  basis?: EvidenceGrade | null
  /** 限定复核覆盖的范围（如 `same-tick-kill`）；缺省/空 = 未限定（全量复核） */
  scope?: string[]
  /** 限定复核明确**不覆盖**的结论；带 scope 的复核必须写，防止被读成整体通过 */
  notCovering?: string[]
  /** 复核来源（裁决/评审任务 id，如 `t12`）；判不出 = null */
  source?: string | null
}

/**
 * 限定复核（`scope` 非空）**不是人工通过**：它只确认列出的当拍结论，`notCovering` 必须写明
 * 不被它覆盖的更大结论。汇总与审计按这个口径报「已记录复核」，不写作「复核通过」。
 */

export const CONFIDENCE = ["high", "medium", "low"] as const
export type Confidence = (typeof CONFIDENCE)[number]

/** 动作 case（引擎侧字面名，记录规范 §四末段） */
export const ACTION_CASES = [
  "useSkill",
  "switchActive",
  "playCard",
  "elementalTuning",
  "declareEnd",
  "sequence",
] as const

/** 决策方法（与 `PbRequest` 的 oneof 同名） */
export const PENDING_METHODS = ["action", "chooseActive", "rerollDice", "switchHands", "selectCard"] as const
export type PendingMethod = (typeof PENDING_METHODS)[number]

/** 判不出 / 未记录的值：值恒为 null，原因必须可读（禁止无因 null） */
export interface NullReason {
  field: string
  reason: string
}

/** 代码版本：每拍都落，用于回答"这拍是哪份代码跑出来的" */
export interface CodeVersion {
  /** 驱动进程的 git 分支（判不出 = null） */
  gitBranch: string | null
  /** 驱动进程的 git commit（40 hex；判不出 = null） */
  gitCommit: string | null
  /** 工作树是否有未提交改动（`git status --porcelain` 非空 = true；判不出 = null） */
  gitDirty: boolean | null
  /** 对局数据版本（`plan.context.gameVersion` / 引擎 `Version`；判不出 = null） */
  gameVersion: string | null
  /** 驱动文件名（相对 `packages/gi-agent`，如 `.scratch/p0-driver.mts`） */
  driver: string
  /** 驱动源码 sha256 前 16 hex（源码不在仓库内时仍可判"是不是同一份驱动"；判不出 = null） */
  driverSha256: string | null
  /** trace 签名模式（`lean` 才有 sigHash 指针） */
  traceSignatures: "full" | "lean" | null
  /** 证据落盘时刻（ISO 8601） */
  recordedAt: string
}

/**
 * 计划身份。`armId` 与 `planId` 是**两个不同的东西**（P2-8 的核心歧义）：
 * - `planId`：计划文件自己的身份（`plan.planId`）；
 * - `armId`：批次臂目录名 `arm-<id>` 去掉前缀后的字符串，等于**该臂 side1 计划的 planId**。
 *   两者相等只在"该臂名字恰好来自 side1 计划"时成立，**不能反推 side0 的 planId**。
 */
export interface PlanIdentity {
  /** 计划文件路径（相对 `packages/gi-agent`，POSIX 分隔符） */
  path: string
  planId: string | null
  parentPlanId: string | null
  /** `arm-<id>` 目录里的 id；不在 arm 目录下 = null */
  armId: string | null
  /** arm 目录路径（相对 `packages/gi-agent`）；不在 arm 目录下 = null */
  armDir: string | null
  /** 该计划所属侧（0 = 计划驱动方/AI，1 = 对手） */
  side: 0 | 1
  /** 计划来源（可检索字符串，如 `mixed-batch-drift-t38/arm-c806d796ef42` 或 `ad-hoc`） */
  source: string
  /** 计划自声明的对手（`context.opponent.kind`）；未声明 = null */
  declaredOpponent: string | null
  /** 身份自检是否执行（真实驱动恒 true；离线补齐的旧证据 = false） */
  identityChecked: boolean
  /** 身份自检发现（空数组 = 通过） */
  identityFindings: string[]
}

/** 真实对手：牌组/计划身份，与计划自声明分开登记 */
export interface OpponentRecord {
  side: 0 | 1
  /** 对手计划 id（人工对手 = null） */
  planId: string | null
  /** 对手计划路径（人工对手 = null） */
  planPath: string | null
  armId: string | null
  /** 对手牌组码（`/api/mcp/<who>/deck0|deck1` 的牌组码；判不出 = null） */
  deckCode: string | null
  /** 对手三名角色 defId（判不出 = null） */
  characterDefIds: number[] | null
  /** 对手是怎么驱动的（`plan:<planId>` / `human` / `unknown`） */
  driver: string
  /** 计划自声明的对手是什么（`mirror` / …）；无计划 = null */
  declaredKind: string | null
  /** 真实对手是否与自声明一致（判不出 = null） */
  matchesDeclared: boolean | null
  /** 该结论的证据来源 */
  basis: "deck-endpoint" | "plan-file" | "unknown"
}

/** 候选摘要（从 pendingRequest 归一化；只落玩家自己看得见的字段） */
export interface CandidateSummary {
  index: number
  actionCase: string
  skillDefId?: number
  cardDefId?: number
  targetDefIds?: number[]
  /** 引擎 `ActionValidity` 数值（0 = VALID） */
  validity?: number
  isFast?: boolean
  /** `required_cost` 各项计数的和（≥1 才落键） */
  costSum?: number
  /** 第一个伤害 preview 的点数（有才落键） */
  previewDamage?: number
}

/** 候选集合：过滤前（引擎给的）与过滤后（计划侧实际参与匹配的）分开 */
export interface CandidateSet {
  method: string
  /** 过滤前：pendingRequest 里的全部候选（判不出 = null） */
  raw: CandidateSummary[] | null
  rawCount: number | null
  /** 过滤后：plan trace 条目的 `candidateCount`（判不出 = null） */
  usedCandidateCount: number | null
  /** 本拍实际选中项（plan trace 条目的 `chosen`；判不出 = null） */
  chosen: unknown | null
  /** 过滤前 − 过滤后（判不出 = null）。**负数不入**：口径不同（见下）时不计算 */
  droppedByPlanFilter: number | null
  /** `raw` 的语义（不同决策方法的 `candidateCount` 语义不同，见 trace.ts 注释） */
  semantics: "engine-actions" | "hand-cards" | "active-candidates" | "dice" | "card-choices" | "unknown"
}

export interface MatchedRule {
  scope: "phase" | "global" | "opening" | "script" | "intent"
  priority: number
  reason: string
  layer?: string
  layerLabel?: string
  intentId?: string
  scriptStep?: number
}

/**
 * 脱敏读数：当前玩家视角下的 state 摘要（完整还原用 `stateView`）。
 * 对手部分只有数量，**没有构成**——这是当时的信息集，不是过滤损失。
 */
export interface StateSummary {
  phase: unknown
  roundNumber: number | null
  currentTurn: number | null
  /** 本人骰面（短名数组；空骰池 = []；判不出 = null） */
  selfDice: string[] | null
  selfDiceTotal: number | null
  /** 本人手牌 defId（判不出 = null） */
  selfHand: number[] | null
  selfHandCount: number | null
  /** 对手骰/手牌：只数量 */
  oppDiceCount: number | null
  oppHandCount: number | null
  selfCharacters: {
    defId: number
    hp: number | null
    energy: number | null
    maxEnergy: number | null
    alive: boolean | null
    aura: unknown
    status: number[]
    equipment: number[]
  }[] | null
  oppCharacters: {
    defId: number
    hp: number | null
    energy: number | null
    maxEnergy: number | null
    alive: boolean | null
    aura: unknown
    status: number[]
    equipment: number[]
  }[] | null
}

/** 脱敏报告：说明哪些字段按玩家视角被抹掉、是否检出上游泄漏 */
export interface RedactionReport {
  viewSide: 0 | 1
  /** 对手私有字段的处理方式 */
  opponentPrivate: "counts-only" | "absent"
  /** 上游是否把对手私有构成泄漏进来（检出后仍会被抹掉，但必须留痕） */
  leaksDetected: string[]
  /** 一句话口径（进汇总限制节） */
  note: string
}

/** 逐拍证据（一个决策点一个文件） */
export interface TickEvidenceV1 {
  schema: typeof TICK_EVIDENCE_SCHEMA
  session: string
  game: string
  /** 局内拍序（1 起，按驱动写入顺序；不是 trace seq） */
  tick: number
  at: string
  /** 本文件的视角侧（当前玩家） */
  viewSide: 0 | 1
  round: number | null
  turn: number | null
  phaseId: string | null
  /** plan trace 条目的 `seq`；判不出 = null（附原因） */
  traceSeq: number | null
  /** lean 模式的签名指针；判不出 = null（附原因） */
  sigHash: string | null
  /** full 模式的整份签名；lean / 旧条目 = null */
  stateSignature: string | null
  pendingMethod: string
  /** 本拍发给驱动的 pendingRequest（玩家自己视角，原样；判不出 = null） */
  pendingRequest: unknown | null
  candidates: CandidateSet
  matchedRule: MatchedRule | null
  fallbackUsed: boolean | null
  fallbackPolicy: string | null
  thenMiss: string[] | null
  thenMissAvailability: string[] | null
  chosen: unknown | null
  /** 本拍决策时刻的己方骰/手牌读数（= trace `decisionView`，权威来源） */
  decision: {
    dice: string[] | null
    diceTotal: number | null
    hand: number[] | null
    handCount: number | null
    remainingActions: number | null
  }
  /** 脱敏后的整份玩家视角 state（可完整还原；判不出 = null） */
  stateView: unknown | null
  stateSummary: StateSummary | null
  plan: PlanIdentity
  opponent: OpponentRecord
  /** p0（计划驱动方）起手留牌是否偏离计划；session 级事实，逐拍重复以便直接检索 */
  p0MulliganDeviated: boolean | null
  /** 该标记的判据来源 */
  p0MulliganDeviatedSource:
    | "trace-mulligan-matchesRequested"
    | "declared-mulligan-vs-removed"
    | "legacy-not-recorded"
    | "not-applicable"
  codeVersion: CodeVersion
  nullReasons: NullReason[]
  redaction: RedactionReport
}

/** 标注记录 v2（旧记录缺的键 = v1 形态） */
export interface ReviewRecordV2 {
  /** 缺省 = v1（旧记录）；新记录恒 2 */
  recordVersion?: typeof REVIEW_RECORD_VERSION
  session: string
  game: string
  /** 决策点拍序（与 tick 证据对齐）；旧记录 = null + 原因 */
  tick?: number | null
  /** 对应逐拍证据文件路径（相对会话目录）；旧记录 = null + 原因 */
  tickEvidencePath?: string | null
  round: number
  side: 0 | 1
  sigHash: string | null
  traceSeq: number | null
  humanAction: unknown
  treeAction: unknown | null
  treeAvailability: TreeAvailability
  expressibility?: Expressibility
  verdict: Verdict
  failureType: FailureType[]
  rationale: string
  confidence: Confidence
  anchored: boolean
  hindsight: boolean
  evidence: string[]
  /** 计划身份（P2-8：记录级也要登记；旧记录 = null + 原因） */
  plan?: PlanIdentity | null
  opponent?: OpponentRecord | null
  p0_mulligan_deviated?: boolean | null
  /** 能力分类（P0-6 / P2-7）：`expressibility` 的充分条件，缺省由 `annotation-spec.ts` 推导 */
  capabilityClass?: CapabilityClass | null
  /** 证据等级（P1-8）：缺省由 `annotation-spec.ts` 按逐拍证据推导 */
  evidenceGrade?: EvidenceGrade | null
  /** 第二复核（P2-7）：改变修改方向的判定必须有 */
  secondReview?: SecondReview | null
  /** 判不出 / 未记录的字段清单（旧记录升级时自动补） */
  nullReasons?: NullReason[]
  /** 其余原位保留的键（correction / acceptanceResults / note_* / treeActionSource / …） */
  [extra: string]: unknown
}

/** 校验发现 */
export interface Finding {
  /** 机器可判的发现码，如 `missing-field` / `unknown-enum` / `identity-arm-id-as-plan-id` */
  code: string
  /** error = 契约不满足；warning = 需要人看但不算违约 */
  severity: "error" | "warning"
  field: string
  message: string
}

/** 逐拍证据必备键（顺序即报告顺序；缺一即 `missing-field`） */
export const REQUIRED_TICK_FIELDS = [
  "schema",
  "session",
  "game",
  "tick",
  "viewSide",
  "round",
  "turn",
  "traceSeq",
  "sigHash",
  "stateSignature",
  "pendingMethod",
  "pendingRequest",
  "candidates",
  "matchedRule",
  "fallbackUsed",
  "thenMiss",
  "chosen",
  "decision",
  "stateView",
  "stateSummary",
  "plan",
  "opponent",
  "p0MulliganDeviated",
  "p0MulliganDeviatedSource",
  "codeVersion",
  "nullReasons",
  "redaction",
] as const

/** 判定某值是否"允许为空"（null 必须带原因，见 {@link hasNullReason}） */
export function hasNullReason(ev: Pick<TickEvidenceV1, "nullReasons">, field: string): boolean {
  return ev.nullReasons.some((r) => r.field === field && r.reason.trim().length > 0)
}
