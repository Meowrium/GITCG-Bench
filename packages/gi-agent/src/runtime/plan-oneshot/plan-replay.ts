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
 * plan-replay — 规则链静态回放器（起草/反思期的"修订扰动预演"）。
 *
 * 动机：规则链按 priority 全局升序匹配，修订任何一条规则（改条件/改优先级/增删）
 * 都会改变其后所有规则的命中面——"局部修订"实际是全局扰动。本模块把执行期才知道的
 * coverage/fallback/perRuleHits 统计前移到修订时刻：对上一轮 trace 记录的历史决策点
 * （玩家视角 state 签名）静态重放当前草稿的规则链，产出命中矩阵 + 与原计划的 diff +
 * 逐 op 的反事实断言。
 *
 * 信息纪律（授权边界）：
 * - 语料只读**本侧**文件：plan_trace[.side1].json / plan_eval<suffix>[.side1].json
 *   （与 evidence-extract / modules.ts 的 reflectFileNames 同一套命名）；对手侧的
 *   plan/trace/eval 文件一律不读。stateSignature 本身是 exposeState 脱敏后的
 *   玩家视角 state（对手手牌/骰面隐藏），不含对手决策树信息。
 * - 静态回放只求值 when（then 的候选匹配需要引擎运行时动作列表），因此命中矩阵是
 *   **覆盖上界**；`actionsTakenThisTurn` 在 trace 中无记录，一律按 0 求值（引用该
 *   字段的规则在回放中的读数偏保守）。`opp.hand.hasCardP.*` 的 k 来源：分层模式
 *   下优先用路由命中的 single 计划绑定 known_deck（比 general 更准），否则按
 *   general 声明口径（mirror/known_deck）求值，unknown_deck 恒 undefined。
 * - **序列设施（F1/F2）的下界口径注记**：trace 不记录 flag 与回合内动作史，静态回放
 *   一律按"从未置位 / 回合首动"求值——`plan.flag.*`、`plan.turnFlag.*` 恒 false，
 *   `self.lastActionCase` 恒 "none"，`self.skillUsedThisTurn.*` /
 *   `self.cardPlayedThisTurn.*` 恒 false（与 actionsTakenThisTurn=0 同一列口径）。
 *   因此**引用这些字段的规则在回放中的命中面被系统性低估**：对这批规则，命中矩阵
 *   构成**下界**（真实执行时铺垫规则可能已置位、payoff 规则会命中）；不含序列字段的
 *   规则不受影响。这条序列设施降级本身不新增产物字段（**该口径只影响读数解释**，
 *   消费侧与报告文本据此标注：plan-replay 文件头 + formatMatrixSummary 行）。
 *   F3 实体字段（hasStatus/summons.has/equipped/shield）**全部可求值**（签名含完整
 *   Pb state），不降级、不构成下界。
 * - **L1-6 调和可达性字段（`self.canAfford.<skill_def_id>.withinTunings.<K>` /
 *   `dice.canReach.<element>Omni.withinTunings.<K>`）与 F3 同族、与 F1/F2/F6 不同族**：
 *   它们是**从该点 state 现算的前瞻量**（骰面 + 手牌数 + 出战角色元素 + `gameData` 的技能
 *   费用表），不依赖任何执行期累计状态 ⇒ 逐点可求值、**无降级、不构成下界**。这正是它和
 *   纯历史字段（F1/F2/F6，回放侧按"从未发生/0"退化）的本质差别：`buildLayerContexts` /
 *   `openingFieldContextOf` 已经注入 `state` 与 `gameData`，**无需为该族新增上下文通道**
 *   （接线零改动，本文件只登记口径）。
 * - **整局计数（F6 / L1-10）与 F1/F2 同列，但**不是**同一类降级**：`self.cardPlayedThisGame.*` /
 *   `self.tuningsThisGame` 从逐点 `chosenAction`（trace 的 `chosen`）累计、
 *   `opp.cardPlayedThisGame.*` 从逐点 `oppRevealedCardDefIds`（trace 的 infoFlow 可见揭示，
 *   含 remove 通道的事件牌 / 可见弃置与 move 通道（reason = equip / createSupport 且来源区
 *   = hand）的装备 / 支援公开上场）累计 ⇒ 与执行期 `PlanPlayerIO` 的同名计数**同一取数、
 *   同一判据**（对抗性读者注意：
 *   这不是"签名里能求的"而是"语料里能累计的"，两者的差别只在旧语料缺键时退化到 0）。
 *   新 trace 另带逐条目的精确增量 `oppCardPlayedDefIds`（执行期已按实体去重、不经
 *   infoFlow 折叠 / 护栏）⇒ 回放计数与执行期完全一致；旧 trace 无该键才回退 infoFlow
 *   派生，此时已知边界 = infoFlow 的 12 项/段护栏（该段被丢弃的揭示在回放里读不到，
 *   方向 = 下界）。
 *   **另一条边界**：opening 三节的求值上下文不带累计快照（见 `openingFieldContextOf`）⇒
 *   引用整局计数的 mulligan 规则在回放里读 0（既有降级列的延伸，方向同向下界）。
 * - **回合作用域的 `self.diceSpentThisTurn`（L1-9 收尾批 / 2026-10-10，F7 族）**：
 *   与 F1/F2 **同作用域**（游戏内回合键变化归零），但**不是**同一类降级——它与 F6 同族，
 *   从逐点 `chosenAction.diceSpent`（trace 的 `chosen` 增量可选键，口径 = 执行期
 *   `netDiceSpendOf`：非调和动作的 `usedDice.length`、调和与 declareEnd 记 0）按
 *   `round:turn` 键内累加、并由 `chosenAction.diceSpentReset`（同批第二个增量键 = 显式
 *   归零点，覆盖"对手行动窗口把复位键翻走再翻回、前后两点键逐字相同"的隐藏窗口切换）
 *   重建 ⇒ **有这两个键的语料按真值求值，不再是恒 0 下界**（改进前：静态回放一律读 ctx
 *   缺省 0 ⇒ 引用它的 `when` 与 `budget` 配额在回放里恒按"未花骰"判定，与执行期可能分叉；
 *   实测 3 局 82 个 action 点按执行期 `budget.spent` 真值：改进前 0/82 相等，只按 `diceSpent`
 *   + 键变化归零 51/82（偏差方向 = 上界），加 `diceSpentReset` 后 82/82）。
 *   降级面只剩三处，方向各自标注：① **旧语料**（两个键落地前的 trace）无 `chosen.diceSpent`
 *   ⇒ 不推进 ⇒ 恒 0（**下界**）；② 只有 `diceSpent` 没有 `diceSpentReset` 的语料（本批
 *   中间态，落盘产物不存在）⇒ 按键变化归零（**上界**）；③ **语料缺口**：累计链按
 *   `corpus.points` 推进，被 lean 回填未命中/无签名剔出的 action 点**既不带自己的读数也不
 *   推进累计** ⇒ 跨缺口的那一拍读到窗口起点（**下界**，实测 3 局 79 点里 2 点，紧邻被剔出的
 *   `game-0003:seq9`；缺口本身已由 `corpusDiagnostics.droppedNoSignature/backfillMissed`
 *   显性化）。④ `chosen` 为 null 的条目（无 latestState 的兜底拍 / `no_valid_action` 拍）
 *   读不到该拍支出与归零标记（方向不定，逐点有界）。opening 三节同 F6：不注入累计快照
 *   ⇒ 读 0（中层 `switchHands` 若引用它，回放偏保守）。
 * - **方案 B P1（2026-09-30 intent option sequences）的脚本（`script`）：静态回放
 *   "不评估"，连下界都不给**（§5.4；与 `selectCard` 的处置同型）。理由分两层，不得
 *   混说：① **游标不可静态重推**——游标前进需要知道"这一步的 `then` 是否命中"，而
 *   `then` 的候选匹配需要引擎运行时的候选动作列表（本文件头的静态求值边界），这是
 *   "回放本来就没有候选列表"的限制；② **不是**"推不出来"——`advance` / `step_miss` /
 *   `checkpoint_fail` / `abort` / `exhausted` 都在 trace 里，游标与 intent 指针同级
 *   "可重推但不可静态求值"。因此本模块的链构造**只传 `localRules`、不传 `scriptSteps`**
 *   （脚本步不进回放链），并且脚本步键 `intent:<id>:script:<k>` **必须从回放/离线的
 *   "声明键集"里排除**（否则语料里每个脚本步都会读成 `hits=0 / thenMiss=0` 的
 *   "死脚本"假信号；切分点 = `rule-key.ts` 的 `collectReplayDeclaredRuleKeys`，
 *   §5.4 + 附录 B-3）。报告侧标注 = 本文件头 + `formatMatrixSummary` 的
 *   `scriptNotEvaluated` 一行（与序列设施 F1/F2 的"下界"注记同格式）。
 *
 * 两层组合（G6，Phase 3a）：组合链排序统一走 rule-chain.ts 的 combinedChain
 * （与 plan-player-io 执行期同一层主序语义）；replayPortfolio 按对手组 × 层化键
 * 输出分层矩阵；verifyPortfolioPatchAssertions 按组聚合逐 op 反事实断言。
 *
 * 审计修复（2026-09-19，facility-ab 静态工具审计 F1/F2；与本文件既有"序列设施
 * F1/F2 字段"同名但无关，注意区分）：
 * - **归因来源（audit F1）**：逐 op 反事实断言的目标点集此前恒用"静态回放首条
 *   when 全真"归因（`baseKeys[i] === op.ruleRef`），而执行期首条命中还要求 then
 *   命中——两者在 thenMiss 点必然错位：修 thenMiss 型规则得 no-target、删运行时
 *   无效的规则得假 fixed。现在目标点集**优先用执行期归因**（`ReplayPoint.traceRule`
 *   = trace 条目 matchedRule / eval matchedRule / `<fallback>` 哨兵），缺失（旧语料、
 *   条目无 matchedRule 且非 fallback）才回落静态归因；归因来源在断言输出显式标注
 *   （`PatchAssertion.attribution`，增量可选键；静态回落时 note 注明局限）。
 * - **相位并集（audit F2）**：回放链此前不传 `activePhase` ⇒ rule-chain 按"全部
 *   phases 规则进链"的静态上界口径构造，而执行期每层传 `activePhase = 该层命中
 *   phaseId`（未命中 = null ⇒ 该层无 phase 规则）。现在回放**逐决策点**用该点各层
 *   选中的 phaseId（与执行期 plan-player-io 的 layerPhaseIds 同源）过滤链，未命中
 *   phase 的层只有 global 规则进链——否则命中矩阵会把不进链的 phase 规则报成命中、
 *   把真正生效的 global 规则报成 0 命中/被遮蔽。
 *
 * 修复（2026-09-21，P2 工具审计 M1/M10/H9）：
 * - **M1 `replayWhenTrueRefs`**：「when 曾为真（≥1 个决策点）」的规则键集合，
 *   供 `cli/thenmiss-split.ts` 的 `zeroHitBuckets(…, { whenTrueRefs })` 分出
 *   `shadowedZeroHit` 桶（零命中但条件是可达的、只是恒被更早规则截胡 ⇒ 文案必须指向
 *   优先级/重复，而不是"复活 when"）。判据与 `perRule[].shadowed` 同一次求值。
 * - **M10 `ReplayCorpusDiagnostics`**：语料缩水显性化（backfill attempted/restored/
 *   missed + 无签名/不可解析被剔除数），经 `PlanReplayResult.corpusDiagnostics` 透传，
 *   `formatPatchVerification` / `formatMatrixSummary` 在缺口 > 0 时落一行提示。
 * - **H9 `formatStaticLintLine`**：`static lint:` 回注行渲染单一来源——⑥ sequence 类
 *   排最前、上限 20 条、超出追加 `…(+N more: <kind 计数>)`（不再是静默 `slice(0, 6)`）。
 *   portfolio 路径（cli/reflect-portfolio.ts 的 formatPortfolioPatchVerification）
 *   应调用同一函数以保持两条路径口径一致。
 *
 * 语料域扩展 = opening 决策点（2026-09-21 波 2；B 线 opening 解冻的机械核验面）：
 * - **`ReplayCorpus.openingPoints`（增量可选键）** 收 `chooseActive` / `switchHands`
 *   （起手换牌 = mulligan 节）/ `rerollDice` 三类 trace 条目，与 action 语料同一套
 *   签名回填（`backfillTraceSignatures` 本就按 `sigHash` 过滤、与方法无关 ⇒ 同口径零改动）
 *   与同一套「无签名 / 不可解析」剔除口径；逐方法纳入与剔除数进
 *   `ReplayCorpusDiagnostics.opening`（诊断增量键，旧消费方读不到也不受影响）。
 * - **`points` 仍是 action-only**（形状与顺序逐字节不变）⇒ 命中矩阵（perRule / fallback
 *   / pointKeys / totalPoints / 意图状态机推进）的口径零变化。这不是保守而是语义要求：
 *   opening 三节是「when 全真 + 目标在候选内」的**另一个求值器**，把它塞进规则链首条
 *   命中矩阵只会污染 perRule。
 * - **`selectCard` 不收（裁定，读码结论）**：它的决策面 = RPC 请求携带的候选
 *   definitionId 列表，而 state 签名里只有 state——候选列表不在其中，也不可从 state
 *   复现（`createHandCard` 检索 / adventure 探险候选中含牌表外的生成卡，
 *   plan-player-io.ts 的 chooseCard 注释亦明写「候选不保证在己方牌表内」）⇒ 静态不可
 *   求值。trace 的 `chosen.cardDefId` 是**结果**不是候选面，单点无法判定「换个 choose
 *   会不会选到别的」；且引擎代选点（`first_candidate`）本就剔出 coverage 分母（P1-4）。
 *   故排除，只在 `diagnostics.opening.selectCardExcluded` 记数（口径可见、不静默）。
 * - **opening 命中面求值**（{@link openingReplayDiff}）：对每个 opening 决策点，用 base
 *   与 next 两棵树的**该节**分别求值「此刻会做出什么选择」，逐点比较取 changed 读数 +
 *   变更样例。求值语义**逐条对齐 plan-player-io.ts 的同名决策路径**（chooseActive：
 *   when 全真且目标在候选内、否则引擎取首候选；mulligan：when 过滤后 keep/toss 命中且
 *   keep 优先、无规则 = keep_all；reroll：keepElements + 万能与 UNSPECIFIED 恒留 +
 *   minKeep 按骰序补足、无规则 = 默认策略），不是另写一套语义。
 * - **opening 求值的证据来源全在签名里**：chooseActive 的候选 = 签名里的存活角色
 *   （trace 的 `candidateCount` 作自检闸，不符 ⇒ 该点不度量，不臆造命中）；
 *   mulligan 的手牌 = `handCard[].definitionId`（**任一为 0 ⇒ 该签名是对手视角，不度量**）；
 *   reroll 的骰面 = `dice`（空 ⇒ 不度量）。
 * - **决策点的实际执舵侧**（`ReplayPoint.side`，增量可选键）：组合模式
 *   `alternateFirstPlayer` 下同一 run 目录各局 `trace.side` 不同（回放文件按**角色**
 *   命名：plan_trace.json = 主计划角色），而签名是**该局执舵侧**视角 ⇒ **所有按点求值
 *   的读数**（action 命中矩阵 / pointKeys / whenTrueRefs / 意图状态机 / 逐 op 归因
 *   diff，以及 opening 三节求值）一律用 `point.side ?? corpus.side`（先例 =
 *   cli/noop-cast-io.ts 的 `perspectiveSideOf`）。`loadReplayCorpus` 对 action 点与
 *   opening 点**同一口径**从该点所在 trace 的 `trace.side` 填充（缺失 / 非法 ⇒ 不落键，
 *   消费侧回落 `corpus.side` ⇒ 旧产物 / 手工构造语料逐字节不变）。
 * - **视角错配修复批（2026-09-21，独立于波 2）**：修复前 **action** 侧仍按 `corpus.side`
 *   （= 请求的角色侧）求值 ⇒ 交替局上 self/opponent 全场反转。实测（r0/laixiao-side0 的
 *   4 个 seat1 局 / 156 点）：正确视角 perRule 命中 21 个规则键、错配视角 15 个，逐键
 *   差异大（`global:7` 55→8 / `global:8` 0→23 / `global:1` 86→113），而**总命中数与
 *   fallback 率不变**——视角只改归因、不改总量（后者是范围守门：若总量也变，说明改到
 *   了求值语义）。口径文档 §10.29。
 * - **lean trace 的 reroll 点不可度量（实测，非本批引入）**：`roll` 暂停点的 state 不在
 *   game_state_log 快照里（sig-backfill.ts 文件头已记该覆盖边界）⇒ lean 模式下
 *   rerollDice 条目回填恒 missed（实测 0/48，同 run 的 switchHands 8/8、chooseActive
 *   8/17、action 307/310）。full 模式（签名内嵌）不受影响。回注文案必须把
 *   「不可度量」与「无变化」分开报（见 formatOpeningReplayLine）。
 *
 * GamePlanV2 intent 层（2026-09-15 P1，设计 §4.5 要点 3）：意图状态机**不是**本模块
 * 自带的一份，而是与执行期共用 `intent-machine.ts`（唯一构造点，同 combinedChain 的
 * 收敛手法）。`walkChain` 按语料点顺序逐层推进 A/B/C 步（每局重置 slot），再按 D 步
 * 用 `combinedChain` 的 `localRules` 前置该层当前意图的局部链——因此回放侧的
 * 首条命中键与执行期**同一状态面**（否则 patch 断言 / `plan:eval` 归因被静默架空）。
 *
 * 回放侧 intent 读数的口径与既有降级一致（下界/近似）：
 * - 计数：语料只含带 `stateSignature` 的 action 条目；`no_valid_action` 条目（trace
 *   的 `fallbackPolicy === "no_valid_action"`）**不**递增计数（与执行期 E 步同判据）。
 *   缺签名的条目不在语料里 ⇒ per-entry 计数可能比真实执行偏小（与
 *   `actionsTakenThisTurn = 0` 同一列兜底口径）。
 * - 条件：`plan.flag.*` / 回合内动作史在回放中恒未置位（见文件头注记），因此依赖
 *   序列字段的 entry/edge/verdict 条件在回放中求值为假 ⇒ 意图可能进不去/出不来。
 *   这是**既有降级**在 intent 层的自然延伸，不是新缺口。
 */

import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import type { DeckConfig, GameData } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { diceToReroll, peekRerollIntent } from "./tactical-reroll.js"
import { tacticalFacts } from "./tactical-field-context.js"
import {
  evaluateWhenAll,
  evaluateWhenAny,
  evaluateWhenCondition,
  cardCountMapOf,
  type PbViewState,
} from "./fields.js"
import type { PlanFieldContext } from "./fields.js"
import { backfillTraceSignatures } from "./sig-backfill.js"
import {
  isAnyOfWhenCondition,
  type DecisionRuleV1,
  type GamePlanV1,
  type MulliganRuleV1,
  type OpeningChooseActiveRuleV1,
  type RerollRuleV1,
  type WhenConditionV1,
} from "./game-plan-v1.js"
import type { AnyGamePlanV1V2, IntentTransitionReasonV2, PlanIntentV2 } from "./game-plan-v2.js"
import type { PlanTraceEntry, PlanTraceFile } from "./trace.js"
import { revealedOppCardDefIdsOf } from "./trace.js"
import { formatRuleKey, intentLocalRulesOf, parseRuleKey, type RuleKeyParts, type RuleKeyPlanView, type RuleLayer } from "./rule-key.js"
import { attributionOfOrdered, combinedChain, type ChainLayerSpec, type ChainOrderedRule, type ChainScopedRule } from "./rule-chain.js"
import {
  buildIntentIndex,
  emptyIntentSlot,
  noteActionConsumed,
  resetIntentSlot,
  stepIntent,
  type IntentSlotState,
} from "./intent-machine.js"
import type { PortfolioRouting } from "./portfolio.js"

/** 本侧文件命名（trace / eval 与 oracle 回算后缀），授权边界的单一事实源 */
export function sideFileNames(side: 0 | 1, evalSuffix?: string): { traceName: string; evalName: string } {
  const suffix = evalSuffix ? `.${evalSuffix}` : ""
  return {
    traceName: side === 0 ? "plan_trace.json" : "plan_trace.side1.json",
    evalName: side === 0 ? `plan_eval${suffix}.json` : `plan_eval${suffix}.side1.json`,
  }
}

/**
 * 回放决策方法（trace `PlanTraceEntry.method` 的取值域）。
 * `ReplayPoint.method` 缺省 = `"action"`（`points` 里的点不落该键 ⇒ 旧语料/手工构造
 * 语料逐字节兼容）；`openingPoints` 里的点恒带自己的方法。
 */
export type ReplayDecisionMethod = "action" | "chooseActive" | "switchHands" | "rerollDice" | "selectCard"

/**
 * 进入 **opening 语料**（`ReplayCorpus.openingPoints`）的决策方法（封闭集合）：
 * `chooseActive`（开局出战角色）/ `switchHands`（起手换牌 = `opening.mulligan` 节）/
 * `rerollDice`（重掷 = `opening.reroll` 节）。`selectCard` **不收**——裁定与理由
 * 见文件头「语料域扩展」注记。
 */
export const REPLAY_OPENING_METHODS = ["chooseActive", "switchHands", "rerollDice"] as const

export type ReplayOpeningMethod = (typeof REPLAY_OPENING_METHODS)[number]

/** opening 语料方法 → 计划 `opening` 三节的节名（单一映射，禁止各处自行推导） */
export const OPENING_SECTION_BY_METHOD: Record<ReplayOpeningMethod, OpeningSectionName> = {
  chooseActive: "chooseActive",
  switchHands: "mulligan",
  rerollDice: "reroll",
}

/** `opening` 三节的节名（= game-plan-v1.ts 的声明序；单一来源 = schema 的键域） */
export type OpeningSectionName = keyof GamePlanV1["opening"]

/** 节名 → 语料方法（OPENING_SECTION_BY_METHOD 的逆映射，两向都只此一处） */
function methodOfOpeningSection(section: OpeningSectionName): ReplayOpeningMethod {
  return section === "chooseActive" ? "chooseActive" : section === "mulligan" ? "switchHands" : "rerollDice"
}

function isReplayOpeningMethod(method: string): method is ReplayOpeningMethod {
  return (REPLAY_OPENING_METHODS as readonly string[]).includes(method)
}

export interface ReplayPoint {
  gameVersion?: string
  game: string
  seq: number
  round: number
  turn: number
  /** 决策时刻玩家视角 state（由 stateSignature 反序列化） */
  state: PbViewState
  /**
   * 决策方法（增量可选键）：**仅 opening 点**落键（`chooseActive` / `switchHands` /
   * `rerollDice`），action 点与旧语料缺省 = `"action"`（`p.method ?? "action"`）。
   */
  method?: ReplayDecisionMethod
  /**
   * 该决策点**实际执舵侧**（= 该局 trace.side；增量可选键，**action 点与 opening 点
   * 同一口径落键**；trace 缺失 / 非法值 ⇒ 不落键）。
   *
   * 组合模式 `alternateFirstPlayer` 下同一 run 目录里各局执舵侧不同（回放文件按**角色**
   * 命名），而 state 签名恒是**执舵侧**视角 ⇒ 读「自己」的手牌 / 骰面 / 角色 / 板面必须
   * 用本键，不能用 `corpus.side`（后者只是「选了哪个角色的文件」）。消费侧一律
   * `point.side ?? corpus.side`（缺省即回落，手工构造语料与旧产物逐字节不变）。先例 =
   * cli/noop-cast-io.ts 的 `perspectiveSideOf`（2026-09-21 ndne2 口径）。
   */
  side?: 0 | 1
  /**
   * 执行期候选数（trace `candidateCount`；增量可选键，仅 opening 点落键）。
   * opening 求值用它做**自检闸**：静态推导出的候选面（存活角色 / 手牌 / 骰面）与它
   * 不符 ⇒ 该点不度量（宁可少度量，不臆造命中）。
   */
  candidateCount?: number
  /** 本侧 oracle 回算信息（无 eval 时缺省） */
  blunder?: boolean
  gap?: number | null
  oracleBest?: string
  /**
   * 执行期归因键（trace/eval 的 blame 记录，审计 F1 起真正被消费）：
   * - trace 条目自身的 `matchedRule`（与 trace.summary perRuleHits 同一拼键口径，
   *   含 intentId；engine-only 臂同样可用、不依赖 eval）；
   * - 旧/被裁剪条目无 `matchedRule` 时回落 eval 的 `matchedRule`；
   * - 执行期走了 fallback ⇒ `"<fallback>"` 哨兵（不是合法规则键）；
   * - 全部缺失（engine-only 且非 fallback、旧语料）⇒ null ⇒ 消费侧按静态归因兜底
   *   （`PatchAssertion.attribution = "static"`）。
   */
  traceRule?: string | null
  /**
   * **V4 结束阶段投影快照**（增量可选键）：执行期在该决策点算出的
   * `EndPhaseEngineSnapshot`（trace 条目 `entry.endPhaseSnapshot`，由 PlanPlayerIO 只在
   * **引用了 `endPhase.*` 的 action 查询**上落键）。
   *
   * 为什么存快照而不是回放侧重算：引擎臂要跑真引擎（异步 + 需要认证克隆），回放侧没有那个
   * 上下文；存下运行时的结论才能保证**同点复用**、且与执行期逐字节一致。
   *
   * 降级口径（与 F1/F2/F6 同列的"下界"不同，这里是**未知**）：旧语料无该键 / 该点未引用
   * `endPhase.*` ⇒ **不注入** `ctx.endPhaseSnapshot` ⇒ `endPhase.*` 求值为 `undefined`
   * （条件恒假），**绝不**用静态上界假装成精确值。
   */
  endPhaseSnapshot?: import("./end-phase-engine.js").EndPhaseEngineSnapshot
  /**
   * GamePlanV2：该点是否 `no_valid_action`（trace fallbackPolicy 判据）。
   * 执行期该路径**不**递增 per-entry 计数（§4.2 E），回放据此对齐（可选增量字段）。
   */
  noValidAction?: boolean
  /** 本拍执行后实际置位；空数组表示确定无写入，缺键才按历史规则推断。 */
  flagsSet?: readonly string[]
  /**
   * **L1-10（F6）增量可选键**：该决策点**实际选中的动作身份**（来源 = trace 条目的
   * `chosen`，即 `summarizeAction` 的产物——**结果**，不是候选面）。静态回放据此逐点
   * 累计 `self.cardPlayedThisGame.<defId>` / `self.tuningsThisGame`；累计序与执行期的
   * `recordChosenAction` 提交点逐点同源（本点自己选的动作**不**参与本点 when 的求值，
   * 见 {@link counterSnapshotsOf}）。
   *
   * 旧语料无 `chosen`（或为 null：无 latestState 的 fallback 条目）⇒ **不落键** ⇒ 这两个
   * 字段按"未设置"（= 0）求值——与 F1/F2 同列的下界口径，但**不是**同一类降级：有
   * `chosen` 的语料（全部现行 trace）能累计出与执行期同样的计数。
   *
   * **L1-9 收尾批增量键 `diceSpent`**：该动作实际支付的净骰数（口径 = 执行期
   * `netDiceSpendOf`；调和 / declareEnd 记 0）。与上两键同源（同一 `chosen` 对象），驱动
   * `self.diceSpentThisTurn` 的回放重建（**回合键变化归零**，见 {@link counterSnapshotsOf}）。
   * 旧语料无此键 ⇒ 不推进 ⇒ 该字段恒 0（下界），逐字节不变。
   *
   * **同批增量键 `diceSpentReset`**：本拍求值前执行期计数已被回合切换清零（含**隐藏的
   * 对手行动窗口**：复位键 `${round}:${currentTurn}` 会被对手窗口翻走再翻回，前后两点的键
   * 可能逐字相同）⇒ 回放侧在此点**显式归零**。缺键 ⇒ 退化为"仅按键变化归零"（旧行为，
   * 实测 62.2% 逐点相等、偏差方向 = 上界）。
   */
  chosenAction?: {
    actionCase: string
    cardDefId?: number
    skillDefId?: number
    /**
     * 2026-10-23 P0 读数链路批：`useSkill` 的主伤害目标角色 defId（trace `chosen` 的
     * 同名字段）。当前回放不消费它，随白名单透传只为让静态读数与 trace 同形；
     * 旧语料无该键（useSkill 旧口径只有负值实体编号的 `targetDefId`，不在白名单里）。
     */
    mainTargetDefId?: number
    /** 2026-10-23：`playCard` / `useSkill` 的目标角色 defId 列表（同 trace `chosen.targetDefIds`） */
    targetDefIds?: number[]
    diceSpent?: number
    diceSpentReset?: true
  }
  /**
   * **L1-10（F6）增量可选键**：本决策点之前（上一决策点之后）对手**可见**打出/弃置的卡
   * defId 清单（**逐副本**）。
   *
   * 来源优先级（任务 6）：
   * ① trace 条目带 `oppCardPlayedDefIds`（新 trace：执行期计数的**精确增量**，已在执行期按
   *    **实体实例**去重：同一张牌 move 上场计一次后，之后同实体被 remove 不再 +1；不受
   *    infoFlow 折叠 / 12 项护栏影响）⇒ 直接消费该清单（空数组即本段无新计入，**不回退**
   *    infoFlow，否则被去重掉的 remove 会被重新计上）；
   * ② 旧 trace 无该键 ⇒ 从 `infoFlow` 的 remove 项与 move 项（装备 / 支援从手牌公开上场）
   *    派生，判据 = trace.ts 的 `isOppRevealedPlay`——与执行期同一可见性口径，但无实体
   *    身份可去重（旧口径；旧 trace 的 infoFlow 本来也没有 equip/createSupport move 项）。
   * 静态回放据此累计 `opp.cardPlayedThisGame.<defId>`。
   *
   * 旧语料无 `infoFlow`（或无可见揭示）⇒ **不落键** ⇒ 按 0 求值（下界）。
   * **已知边界（仅旧 trace 的 infoFlow 回退路径）**：infoFlow 有 12 项/段的护栏 ⇒ 极端
   * 拥挤段里被折叠丢弃的揭示在回放里读不到（执行期计数在护栏之前逐事件做，不受影响；
   * 新 trace 消费的 `oppCardPlayedDefIds` 精确增量不经该护栏）。这与 `oppEstimateGatedRules`
   * 是同一类"显式化读数边界"的处理：宁可少报，不臆造。
   */
  oppRevealedCardDefIds?: number[]
}


/**
 * trace 条目 → 执行期归因键（审计 F1）。
 * 拼键与 trace.ts finalize 的 perRuleHits 同源（同一个 formatRuleKey 入参形状，
 * 含 intentId）；eval 侧的 `ruleKeyOf(entry)` 是同一信息的 oracle 侧副本，故此处优先
 * 用条目自身——engine-only 臂（不读 eval）也能拿到执行期归因。
 * 条目无 matchedRule（fallback / opening 未落）⇒ null，消费侧按 fallback 哨兵或静态归因兜底。
 */
function entryRuleKeyOf(e: PlanTraceEntry): string | null {
  if (!e.matchedRule) return null
  return formatRuleKey({
    scope: e.matchedRule.scope,
    priority: e.matchedRule.priority,
    phaseId: e.phaseId,
    layer: e.matchedRule.layer,
    layerLabel: e.matchedRule.layerLabel,
    intentId: e.matchedRule.intentId,
  })
}

/**
 * 回放语料的读取层诊断（M10，2026-09-21）：回放语料**缩小**此前是静默的——
 * lean trace 的回填失败、无签名、签名不可解析的 action 条目都被 `continue` 丢弃，
 * 而 `PlanReplayResult` / 矩阵摘要照报点数，消费侧看不出语料缺了多少。
 *
 * 口径：
 * - `backfillAttempted/Restored/Missed` = 逐局 `backfillTraceSignatures` 的累计
 *   （full / 旧格式 trace 恒 0/0/0——该函数不读盘、直接 no-op）；
 * - `droppedNoSignature` = **action** 条目因（回填后仍）无签名被剔出语料数：
 *   它 ⊇ `backfillMissed` 中 method==="action" 的部分，另含 full 模式下本就无签名的
 *   条目（例如决策拍早于首个 notify 的开局点）；
 * - `droppedUnparsable` = action 条目签名 JSON 解析失败被剔出数。
 *
 * 这些是**读数质量护栏**：`missed > 0` 时消费侧应在回放报告里显式提示语料缺口语料
 * （见 `formatPatchVerification`），不得把"点数变少"读成"计划变好"。
 */
export interface ReplayCorpusDiagnostics {
  backfillAttempted: number
  backfillRestored: number
  backfillMissed: number
  droppedNoSignature: number
  droppedUnparsable: number
  /**
   * **opening 语料的逐方法账**（增量可选键，2026-09-21 波 2；`loadReplayCorpus` 恒填）。
   *
   * 上列 5 个顶层计数**只覆盖 action 条目**（口径与 2026-09-21 前逐字节相同——旧消费方
   * 把 `droppedNoSignature` 读作「action 点被剔出数」的语义不动）；opening 的纳入/剔除
   * 从这里读，两账不混。
   */
  opening?: OpeningCorpusDiagnostics
  /**
   * **`opp.estimate.*` 恒假盲区的规则键清单**（路径 A，增量可选键；**无引用 = 键省略**
   * ⇒ 旧产物形状逐字节兼容）。
   *
   * 成因：`opp.estimate.*`（opp-estimate.ts）依赖**对局内揭示跟踪状态**
   * （`OpponentEstimateTracker` 逐拍消费 mutation 流、按公开打出的牌逐副本扣减），
   * 而该状态**不在 state 签名里**——签名只是某个决策时刻的玩家视角 state。静态回放
   * （本模块）只能从签名重建 `PlanFieldContext`，没有跟踪器 ⇒ `opp.estimate.*` 恒
   * `undefined` ⇒ 引用它的 `when` 恒假。**这条降级此前是静默的**：命中矩阵照报
   * `hits=0`，reflect 的 zero-hit 清单把它读成"死规则"（宁漏不误判的反面：这里是误杀）。
   *
   * 取值口径：
   * - = **被回放计划**（`ReplayChainInput` 的 general / 命中的 single 层）里
   *   `when` 引用了 `opp.estimate.` 前缀字段的规则键（含 `anyOf` 成员与 `$<field>`
   *   动态引用；开局的 `chooseActive` / `mulligan` / `reroll` 三节任意一条命中 ⇒
   *   该层 `opening:0` 键，因为 opening 求值器同缺 estimate 快照）；
   * - 拼键与 trace / 命中矩阵**逐字节一致**（global / phase 走 `combinedChain` 的层标注 +
   *   `ruleKeyOf`；意图局部规则走 rule-key.ts 的 canonical `intent:<id>:global:<p>`；
   *   opening 走 `formatRuleKey({scope:"opening"})`）；
   * - 顺序 = 层主序（`chainSpecsOf`：single → general，或旧单树）→ 层内：global/phase 的
 *   priority 序（与命中矩阵同序）→ 意图局部规则（声明序）→ `opening:0`；Set 去重。
   *
   * **填写方不是 `loadReplayCorpus`**（它只读语料、不知道计划）：由 `replayChainImpl`
   * 按计划算好后并入 `PlanReplayResult.corpusDiagnostics` 的**浅拷贝**（不改动语料对象
   * 自身，避免同一 corpus 被多处回放时互相污染）。语料诊断通道把它带进
   * `<out>.replay-report.json` 的 `patches[].corpusDiagnostics`，文本侧另有一行
   * {@link formatOppEstimateGatedNote}（回放报告 / 矩阵摘要）。
   */
  oppEstimateGatedRules?: string[]
}

/** opening 语料的逐方法账（口径见 ReplayCorpusDiagnostics.opening） */
export interface OpeningCorpusDiagnostics {
  /** 进入 `ReplayCorpus.openingPoints` 的逐方法点数 */
  included: Record<ReplayOpeningMethod, number>
  /** （回填后仍）无 state 签名被剔出的逐方法点数——**不可度量的主因** */
  droppedNoSignature: Record<ReplayOpeningMethod, number>
  /** 签名 JSON 不可解析被剔出的逐方法点数 */
  droppedUnparsable: Record<ReplayOpeningMethod, number>
  /**
   * `selectCard` 决策点行数（**不收进语料**）：候选列表是 RPC 参数、签名里没有
   * ⇒ 静态不可求值（裁定与理由见文件头）。记数是让「没度量」显性、不被读成「没问题」。
   */
  selectCardExcluded: number
}

/** 逐方法零计数（`Record<ReplayOpeningMethod, number>` 的构造单一来源） */
function zeroOpeningCounts(): Record<ReplayOpeningMethod, number> {
  return { chooseActive: 0, switchHands: 0, rerollDice: 0 }
}

/**
 * 该局 trace 的执舵侧增量键（`ReplayPoint.side` 的**唯一来源**，action 点与 opening 点
 * 同口径）：`trace.side` 是文件级单一值（同一局所有条目同侧，与 `sig-backfill.ts` 的
 * `exposeState(trace.side, …)` 回填视角同源）；非法 / 缺失（旧产物、手工语料）⇒ **不落
 * 键**，消费侧回落 `corpus.side` ⇒ 形状与读数逐字节不变。
 */
function traceViewKeysOf(trace: PlanTraceFile): Pick<ReplayPoint, "side" | "gameVersion"> {
  return { ...(trace.side === 0 || trace.side === 1 ? { side: trace.side } : {}),
    ...(trace.gameVersion ? { gameVersion: trace.gameVersion } : {}) }
}

/**
 * **L1-10（F6）/ L1-9 收尾批增量键**：该 trace 条目携带的计数输入——
 * ① `chosenAction`（选中动作身份，驱动 `self.cardPlayedThisGame.*` / `self.tuningsThisGame`
 * 与 `self.diceSpentThisTurn`）；
 * ② `oppRevealedCardDefIds`（本段对手可见打出/弃置，驱动 `opp.cardPlayedThisGame.*`）。
 *
 * `oppSide` = 该局**执舵侧**的对手侧（`trace.side` 缺失时回落请求侧 `corpus.side` 的对手侧，
 * 与 `point.side` 的回落纪律同源）。两者都缺失（旧语料）⇒ 返回 `{}`（键省略 ⇒ 下界求值，
 * 旧语料形状与读数逐字节不变）。
 */
function gameCounterKeysOf(
  e: PlanTraceEntry,
  oppSide: 0 | 1,
  oppCardPlayedExact = false,
): {
  chosenAction?: ReplayPoint["chosenAction"]
  oppRevealedCardDefIds?: number[]
} {
  const chosen = e.chosen
  // 任务 6：新 trace（顶层 `oppCardPlayedExact: true`，或任一条目显式带 `oppCardPlayedDefIds`）
  // 走执行期已去重的精确增量（缺键 = 本段无新计入，不得回退 infoFlow）；旧 trace 才回退
  // infoFlow 派生（旧口径，无实体去重）。
  const revealed = oppCardPlayedExact || e.oppCardPlayedDefIds !== undefined
    ? [...(e.oppCardPlayedDefIds ?? [])]
    : (e.infoFlow === undefined ? [] : revealedOppCardDefIdsOf(e.infoFlow, oppSide))
  return {
    ...(chosen !== null && chosen !== undefined
      ? {
        chosenAction: {
          actionCase: chosen.actionCase,
          ...(chosen.cardDefId !== undefined ? { cardDefId: chosen.cardDefId } : {}),
          ...(chosen.skillDefId !== undefined ? { skillDefId: chosen.skillDefId } : {}),
          // 2026-10-23 P0 读数链路：技能目标两键随白名单透传（旧语料无键 ⇒ 键省略）
          ...(chosen.mainTargetDefId !== undefined ? { mainTargetDefId: chosen.mainTargetDefId } : {}),
          ...(chosen.targetDefIds !== undefined ? { targetDefIds: chosen.targetDefIds } : {}),
          // L1-9 收尾批：逐拍净支出（旧语料无该键 ⇒ 键省略 ⇒ 回放不推进，读 0 下界）
          ...(chosen.diceSpent !== undefined ? { diceSpent: chosen.diceSpent } : {}),
          // L1-9 收尾批：窗口切换的**显式归零点**（只在真时落键；旧语料无 ⇒ 按键变化归零）
          ...(chosen.diceSpentReset === true ? { diceSpentReset: true as const } : {}),
        },
      }
      : {}),
    ...(revealed.length > 0 ? { oppRevealedCardDefIds: revealed } : {}),
  }
}

export interface ReplayCorpus {
  /**
   * 请求的**文件侧**（`sideFileNames` 用来选 trace/eval 文件；=「选了哪个角色的文件」），
   * **不是**决策点的实际执舵侧。逐点求值一律用 `point.side ?? 本键`（见
   * {@link ReplayPoint.side}）——交替局（alternateFirstPlayer）上两者不同。
   */
  side: 0 | 1
  gameCount: number
  /** **action** 决策点语料（命中矩阵 / 逐 op 断言 / 意图状态机的唯一输入；语义与顺序不变） */
  points: ReplayPoint[]
  /**
   * **opening** 决策点语料（增量可选键，2026-09-21 波 2）：`chooseActive` /
   * `switchHands` / `rerollDice` 三类，按局内 trace 顺序排列，每点带 `method` / `side` /
   * `candidateCount`。旧消费方缺省不读；opening 命中面求值
   * （{@link openingReplayDiff}）是它唯一的消费点。
   */
  openingPoints?: ReplayPoint[]
  /** 语料是否带 oracle 回算列（engine-only 臂为 false——eval 读取被门控） */
  hasEval: boolean
  /** 本 run 的路由形态（组合模式 trace 文件携带；缺省 = 旧单树/未知） */
  routing?: PortfolioRouting
  /**
   * 读取层诊断（M10；增量可选键——手工构造语料的测试/旁路可不设，消费侧 `?` 读取）。
   * `loadReplayCorpus` 恒填。
   */
  diagnostics?: ReplayCorpusDiagnostics
}

/**
 * 决策点身份键：`<run>/<game>/side<side>/<seq>`。
 *
 * 与 D 层读数实例的 `instanceId` **同源**：后者是
 * `<run>/<game>/side<side>/<readout>/<seq…>`，本键就是去掉读数名与区间的那一段。
 * 因此「一条 finding 对应哪一个回放决策点」由这两个字段拼出的**字符串等式**决定，
 * 不做模糊匹配：`run` = run 目录名（`basename`，与 `decision-value-io.ts` 的 `input.run`
 * 同源）、`side` = 该点的实际执舵侧（`point.side ?? corpus.side`）。
 *
 * 消费方 = `cli/decision-value-witness-replay.ts` 的语料索引（`condition-excludes-witness`）。
 */
export function decisionPointKeyOf(run: string, game: string, side: 0 | 1, seq: number): string {
  return `${run}/${game}/side${side}/${seq}`
}


export async function loadReplayCorpus(
  runDir: string,
  side: 0 | 1,
  opts?: { evalSuffix?: string; evidence?: "oracle" | "engine-only" },
): Promise<ReplayCorpus> {
  const { traceName, evalName } = sideFileNames(side, opts?.evalSuffix)
  const engineOnly = opts?.evidence === "engine-only"
  const dirs = (await readdir(runDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
    .map((e) => e.name)
    .sort()
  const points: ReplayPoint[] = []
  // 波 2：opening 语料（增量键；不改 points 的语义与顺序）
  const openingPoints: ReplayPoint[] = []
  const diagnostics: ReplayCorpusDiagnostics = {
    backfillAttempted: 0, backfillRestored: 0, backfillMissed: 0, droppedNoSignature: 0, droppedUnparsable: 0,
    opening: { included: zeroOpeningCounts(), droppedNoSignature: zeroOpeningCounts(), droppedUnparsable: zeroOpeningCounts(), selectCardExcluded: 0 },
  }
  let gameCount = 0
  let hasEval = false
  let routing: PortfolioRouting | undefined
  for (const game of dirs) {
    const dir = join(runDir, game)
    let trace: PlanTraceFile
    try {
      trace = JSON.parse(await readFile(join(dir, traceName), "utf-8")) as PlanTraceFile
    } catch {
      continue
    }
    // lean trace（traceSignatures="lean"）：从同局 state log 反查回填签名后再建语料
    // （full / 旧格式恒 no-op）。信息纪律不变：回填只注入 exposeState(side, …) 脱敏
    // 结果——与 full 模式内嵌签名的玩家视角信息等价，state log 的对手视角增量不可达。
    // M10：回填结果**不再丢弃**——累计进 diagnostics，缺口在回放报告里显性化。
    const backfill = await backfillTraceSignatures(dir, trace)
    diagnostics.backfillAttempted += backfill.attempted
    diagnostics.backfillRestored += backfill.restored
    diagnostics.backfillMissed += backfill.missed
    gameCount++
    routing ??= trace.routing
    // L1-10（F6）：该局的执舵侧 → 对手侧（缺 side 时与 point.side 同一条回落纪律）
    const pilotSide: 0 | 1 = trace.side === 0 || trace.side === 1 ? trace.side : side
    const oppSide: 0 | 1 = pilotSide === 0 ? 1 : 0
    // 任务 6：新 trace（顶层 `oppCardPlayedExact === true`，或兼容旧夹具中条目显式带
    // `oppCardPlayedDefIds`）走执行期已去重的精确增量通道；条目空数组省略不落键。
    // 非 action 条目（rerollDice / chooseActive / switchHands / selectCard，以及被剔除条目）
    // 上的增量必须顺延并入**下一条 action 点**。旧 trace 保持 `pendingOppCardDefIds = null`
    // ⇒ 仍走 infoFlow 派生旧口径。
    const useExactOppCardPlayed = trace.oppCardPlayedExact === true
      || trace.entries.some((entry) => entry.oppCardPlayedDefIds !== undefined)
    let pendingOppCardDefIds: number[] | null = useExactOppCardPlayed ? [] : null
    // 旧 trace 的 infoFlow 回退路径同一问题：非 action 条目（rerollDice 等）上的可见揭示
    // 也要顺延并入下一条 action 点，否则轮末对手出牌会在仅处理 action 条目的回放里漏计。
    let pendingLegacyOppDefIds: number[] = []
    const evalBySeq = new Map<number, { isBlunder?: boolean; visitGap?: number | null; oracleBest?: string; matchedRule?: string | null }>()
    if (!engineOnly) {
      try {
        const ev = JSON.parse(await readFile(join(dir, evalName), "utf-8")) as {
          points?: Array<{ seq: number; isBlunder?: boolean; visitGap?: number | null; oracleBest?: string; matchedRule?: string | null }>
        }
        for (const p of ev.points ?? []) evalBySeq.set(p.seq, p)
        if (evalBySeq.size > 0) hasEval = true
      } catch {
        // 未跑 oracle：无 eval 列
      }
    }
    for (const e of trace.entries) {
      if (pendingOppCardDefIds !== null) {
        if (e.oppCardPlayedDefIds !== undefined && e.oppCardPlayedDefIds.length > 0) {
          pendingOppCardDefIds.push(...e.oppCardPlayedDefIds)
        }
      } else if (e.infoFlow !== undefined) {
        pendingLegacyOppDefIds.push(...revealedOppCardDefIdsOf(e.infoFlow, oppSide))
      }
      // ── 波 2：opening 决策点（`ReplayCorpus.openingPoints`）──
      // 与 action 同一条剔除链（签名 / 解析 / traceRule / noValidAction 全同口径），
      // 只多落 method / side / candidateCount 三个增量键供 opening 求值取数与自检。
      if (isReplayOpeningMethod(e.method)) {
        const method = e.method
        if (!e.stateSignature) {
          diagnostics.opening!.droppedNoSignature[method]++
          continue
        }
        let state: PbViewState
        try {
          state = JSON.parse(e.stateSignature) as PbViewState
        } catch {
          diagnostics.opening!.droppedUnparsable[method]++
          continue
        }
        const ev = evalBySeq.get(e.seq)
        diagnostics.opening!.included[method]++
        openingPoints.push({
          game,
          seq: e.seq,
          round: e.round,
          turn: e.turn,
          state,
          method,
          // 执舵侧（action 点与 opening 点同一来源 = traceViewKeysOf）：trace.side 是文件级
          // 单一值（同一局所有条目同侧）；非法/缺失时缺省，消费侧回落 corpus.side（旧产物兼容）
          ...traceViewKeysOf(trace),
          candidateCount: e.candidateCount,
          blunder: ev?.isBlunder,
          gap: ev?.visitGap,
          oracleBest: ev?.oracleBest,
          traceRule: entryRuleKeyOf(e) ?? ev?.matchedRule ?? (e.fallbackUsed ? "<fallback>" : null),
          ...(e.fallbackPolicy === "no_valid_action" ? { noValidAction: true } : {}),
          // L1-10（F6）：整局计数的两个输入（opening 点与 action 点同口径；旧语料 ⇒ 键省略）
          ...gameCounterKeysOf(e, oppSide, useExactOppCardPlayed),
        })
        continue
      }
      // selectCard：候选列表不可从签名复现 ⇒ 不进语料（见文件头裁定）；记数不静默
      if (e.method === "selectCard") {
        diagnostics.opening!.selectCardExcluded++
        continue
      }
      if (e.method !== "action") continue
      if (!e.stateSignature) {
        diagnostics.droppedNoSignature++
        continue
      }
      let state: PbViewState
      try {
        state = JSON.parse(e.stateSignature) as PbViewState
      } catch {
        diagnostics.droppedUnparsable++
        continue
      }
      const ev = evalBySeq.get(e.seq)
      // 任务 6：新 trace 用**顺延合并后的精确增量**覆盖条目自身增量（opening 点不消费
      // 计数快照，这里只处理 action 点；opening 条目的增量已在顶部并入 pending）。
      const counterKeys = gameCounterKeysOf(e, oppSide, useExactOppCardPlayed)
      if (pendingOppCardDefIds !== null) {
        if (pendingOppCardDefIds.length > 0) counterKeys.oppRevealedCardDefIds = [...pendingOppCardDefIds]
        else delete counterKeys.oppRevealedCardDefIds
      } else if (pendingLegacyOppDefIds.length > 0) {
        // 旧 trace 回退：非 action 条目上的可见揭示已结转进 pendingLegacyOppDefIds
        counterKeys.oppRevealedCardDefIds = [...pendingLegacyOppDefIds]
      }
      points.push({
        game,
        seq: e.seq,
        round: e.round,
        turn: e.turn,
        state,
        // 视角错配修复批（2026-09-21）：action 点与 opening 点同一来源（该局执舵侧）落
        // `side` ⇒ 命中矩阵 / pointKeys / whenTrueRefs / 意图状态机 / 逐 op 归因 diff 在
        // 交替局上不再 self/opponent 反转。缺省（trace 无 side）⇒ 消费侧回落 corpus.side。
        ...traceViewKeysOf(trace),
        blunder: ev?.isBlunder,
        gap: ev?.visitGap,
        oracleBest: ev?.oracleBest,
        traceRule: entryRuleKeyOf(e) ?? ev?.matchedRule ?? (e.fallbackUsed ? "<fallback>" : null),
        // GamePlanV2：no_valid_action 判据（与执行期 E 步不计数同源）
        ...(e.fallbackPolicy === "no_valid_action" ? { noValidAction: true } : {}),
        ...(e.flagsSet !== undefined ? { flagsSet: e.flagsSet } : {}),
        // L1-10（F6）：整局计数的两个输入（action 点与 opening 点同口径；旧语料 ⇒ 键省略）
        ...counterKeys,
        // V4：结束阶段投影快照（增量可选键；旧语料 / 未引用 endPhase.* ⇒ 键省略 ⇒ 字段 unknown）
        ...(e.endPhaseSnapshot !== undefined ? { endPhaseSnapshot: e.endPhaseSnapshot } : {}),
      })
      if (pendingOppCardDefIds !== null) pendingOppCardDefIds = []
      pendingLegacyOppDefIds = []
    }
  }
  return {
    side, gameCount, points, hasEval,
    // 增量键：本 run 无 opening 决策点 ⇒ 不落键（旧语料/无开局决策点的 run 形状不变）
    ...(openingPoints.length > 0 ? { openingPoints } : {}),
    ...(routing !== undefined ? { routing } : {}),
    diagnostics,
  }
}


// ── 静态求值 ────────────────────────────────────────────────────────────

/** 回放链输入：general 必填；single 为路由命中的层（缺省 = general-only）；layered 为 portfolio 上下文恒 true 标志 */
export interface ReplayChainInput {
  general: AnyGamePlanV1V2
  /** 路由命中的 single 层（有 → 组合链或独立链；无 → general-only） */
  single?: { plan: AnyGamePlanV1V2; label: string; mode?: "overlay" | "independent" } | null
  /** portfolio 上下文恒 true：general-only 组同样带 general: 前缀（任务 0 口径）；纯旧单树 = false（键无前缀） */
  layered?: boolean
  /**
   * **V3 显式 opt-in**（WP1；缺省 `false` = 旧行为逐字节不变）。true 时：
   * 1. 跨层防截胡：`combinedChain` 把 Single 无锚点 floor 规则排到 General head 之后；
   * 2. 分层意图键：意图局部规则/脚本步的键带归属层前缀
   *    （`general:intent:<id>:…` / `single:<label>:intent:<id>:…`）。
   *
   * ⚠️ 必须与**产出该 trace 的执行期开关同值**（`PlanPlayerIOOptions.evolutionV3`）：
   * 两侧不一致时键面读的是同一批计划但拼出的键不同，于是命中矩阵对不上
   * `perRuleHits`（表现是"键能解析但恒零命中"，不是报错）。
   */
  evolutionV3?: boolean
}

/** 回放侧的逐层意图视图（trace §4.4 的 intent 结构；P1 增量，供 mesh/回放交叉核对） */
export interface ReplayIntentView {
  id: string | null
  transition: IntentTransitionReasonV2 | null
  from: string | null
  actions: number
}

/** 单个回放点的链视图（intent 层需要逐点装配；V1 输入下与旧实现逐字节一致） */
export interface PointChainView {
  /** 本点求值顺序上的完整链（local-first 已装配） */
  ordered: ChainOrderedRule[]
  /** 逐层求值上下文（下标 = layerIndex） */
  ctxs: PlanFieldContext[]
  /** 逐层 intent 视图（无意图层 = []; layerIndex 对齐） */
  intents: ReplayIntentView[]
}

/** 计划声明的意图网（V1 / 非数组 ⇒ undefined） */
function intentsOfPlan(plan: unknown): PlanIntentV2[] | undefined {
  const intents = (plan as { intents?: unknown }).intents
  return Array.isArray(intents) ? (intents as PlanIntentV2[]) : undefined
}

/**
 * 组合链 specs（层主序 single < general；rule-chain.ts combinedChain 构造，与执行期同一排序语义）。
 * 注意（审计 F2）：此处**不**设 activePhase——相位过滤是逐决策点的量（该点各层选中的
 * phaseId，见 specsWithActivePhase），只能在该点上下文求值后覆盖；缺省（undefined）
 * 在 rule-chain 中是"全部 phases 规则进链"的静态上界口径，回放不再使用该口径。
 */
function chainSpecsOf(input: ReplayChainInput): ChainLayerSpec[] {
  if (input.single) {
    if (input.single.mode === "independent") {
      return [{ plan: input.single.plan, layer: "single", layerLabel: input.single.label }]
    }
    return [
      { plan: input.single.plan, layer: "single", layerLabel: input.single.label },
      { plan: input.general, layer: "general" },
    ]
  }
  return input.layered === true
    ? [{ plan: input.general, layer: "general" }]
    : [{ plan: input.general }]
}

/**
 * 回放语料没有对手牌表记录：hasCardP 口径（G6，Phase 3a）——
 * 路由命中 single 时用其绑定 known_deck 解码（single 计划必为 known_deck，
 * portfolio 校验 G8①保证，比 general 声明更准）；否则按 general 起草时声明的对手
 * （mirror/known_deck）解码作为 k 来源——与起草假设同口径。unknown_deck 或解码失败
 * → undefined，该字段在回放中恒 undefined（引用它的条件不参与命中面判定）。
 */
function opponentDeckCardsOf(input: ReplayChainInput): ReadonlyMap<number, number> | undefined {
  const plan = input.single?.plan ?? input.general
  const opp = plan.context.opponent
  const code = opp.kind === "mirror" ? plan.context.deckCode
    : opp.kind === "known_deck" ? opp.deckCode
    : undefined
  if (!code) return undefined
  try {
    return cardCountMapOf((DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig).cards)
  } catch {
    return undefined
  }
}

/** 静态回放的空序列状态：flag 集合空、动作史为"回合首动"（F1/F2 下界口径，见文件头） */
const REPLAY_NO_FLAGS: ReadonlySet<string> = new Set<string>()
const REPLAY_NO_SKILLS: ReadonlySet<"normal_attack" | "elemental_skill" | "burst"> = new Set()
const REPLAY_NO_CARDS: ReadonlySet<number> = new Set<number>()

// ── L1-10（F6）整局计数 + L1-9 收尾批回合计数（diceSpentThisTurn）的回放侧累计 ──
//
// 口径（与执行期 plan-player-io 的同一组计数逐点对齐）：
// - `self.cardPlayedThisGame.<defId>` / `self.tuningsThisGame`：从**本侧**逐点 `chosenAction`
//   累计（trace 的 `chosen` = summarizeAction 产物，与执行期 recordChosenAction 同一取数）；
// - `opp.cardPlayedThisGame.<defId>`：从逐点 `oppRevealedCardDefIds` 累计（trace 的 infoFlow
//   可见揭示：remove 通道的事件牌 / 可见弃置 + move 通道（reason equip / createSupport 且
//   来源区 hand）的装备 / 支援公开上场；判据 = trace.ts 的 isOppRevealedPlay，与执行期同一实现）；
// - **`self.diceSpentThisTurn`（L1-9 收尾批）**：同样从逐点 `chosenAction.diceSpent` 累计，
//   但作用域 = **游戏内回合**（`round:turn` 键变化归零，与执行期 `notify()` 的复位点同址；
//   上两个字段是整局作用域 ⇒ 回合切换不清零）。**它不是 budget 专属读数**：未声明 `budget`
//   段的计划、以及引用 `self.diceSpentThisTurn` 的普通规则，在回放里读的都是这条路重建的
//   真值。旧语料缺 `diceSpent` 键 ⇒ 不推进 ⇒ 恒 0（下界，与 F1/F2 同向但不混）。
// - **归零点必须显式化（同批实测结论）**：执行期的复位键 `${round}:${currentTurn}` 会被
//   **对手的行动窗口**翻走再翻回；当这一翻没落在本侧决策点上时，trace 里前后两点的键逐字
//   相同而执行期已清零 ⇒ 只按键变化归零会把两个窗口的花费错误累加（方向 = **上界**，制造
//   `when` 假阳性）。trace 因此另落 `chosenAction.diceSpentReset`（增量可选键，仅"计数非 0
//   时被清零"才落）作为显式归零点：实测 3 局 82 个 action 点对照执行期 `budget.spent` 真值，
//   仅按键变化 = 51/82（62.2%，31 点全部偏大），加本键 = 82/82（100%）。旧语料无本键 ⇒
//   退化为按键变化归零（旧行为）。
// - **推进序** = 揭示先、选中动作后（见 counterSnapshotsOf）：对手动作的 mutation 在决策
//   rpc 之前已送达 ⇒ 该点求值时已可见；本点自己选的动作当然不参与本点 when 的判定。
// - 缺键（旧语料）⇒ 不推进 ⇒ 各字段按 0 求值（下界），与 F1/F2 的下界列同向但不混。

/** 回放侧计数快照（每点一份；`Map` 拷贝 + 值拷贝 ⇒ 后点的推进不会回改前点的读数） */
interface ReplayCounters {
  cardPlayedThisGame: Map<number, number>
  tuningsThisGame: number
  oppCardPlayedThisGame: Map<number, number>
  /**
   * **回合作用域**（L1-9 收尾批）：本回合（游戏内 `round:turn` 键）已支付净骰数。
   * 上三项是对局作用域、本项是回合作用域——这是两组计数唯一的本质区别。
   */
  diceSpentThisTurn: number
}

function emptyReplayCounters(): ReplayCounters {
  return { cardPlayedThisGame: new Map(), tuningsThisGame: 0, oppCardPlayedThisGame: new Map(), diceSpentThisTurn: 0 }
}

function bumpCounter(m: Map<number, number>, defId: number): void {
  m.set(defId, (m.get(defId) ?? 0) + 1)
}

/** 游戏内回合键（执行期 `notify()` 的复位键同形 = `${roundNumber}:${currentTurn}`） */
function turnKeyOf(point: Pick<ReplayPoint, "round" | "turn">): string {
  return `${point.round}:${point.turn}`
}

/**
 * 逐点计数快照（L1-10，F6 + L1-9 收尾批）：按语料点序推进、**逐局重置**（`point.game`
 * 变化即重置，与意图 slot 的重置点同址；回合作用域的 `diceSpentThisTurn` 另在
 * `round:turn` 键变化处归零，与执行期 `notify()` 同址），返回与 `corpus.points` 对齐的
 * "该点求值时可见"的快照。
 *
 * 推进序（两侧都只在该点的**揭示/选中键**存在时推进）：
 * 1. 换局 ⇒ 全部计数重置；回合键变化 ⇒ `diceSpentThisTurn` 归零；
 *    **另**：本点 `chosenAction.diceSpentReset === true` ⇒ 亦归零（执行期在**隐藏的对手
 *    行动窗口**里清过零，而前后两点的 `round:turn` 键可能逐字相同——只靠键变化的重建会
 *    把两个窗口的花费错误累加，方向 = 上界；实测 3 局 82 点仅 62.2% 逐点相等，带本键 100%）；
 * 2. 先并入本点的 `oppRevealedCardDefIds`（该点之前的对手可见动作）；
 * 3. 拍下快照（供本点求值）；
 * 4. 再并入本点的 `chosenAction`（本点自己选的动作 ⇒ 只对后续点可见）。
 *
 * **opening 点不在本函数的输入里**（`corpus.points` 是 action-only）⇒ opening 求值上下文
 * 不注入本快照（读 0，口径见 `openingFieldContextOf`）。
 */
function counterSnapshotsOf(corpus: ReplayCorpus): ReplayCounters[] {
  const out: ReplayCounters[] = []
  let currentGame: string | null = null
  let currentTurnKey: string | null = null
  let counts = emptyReplayCounters()
  for (const point of corpus.points) {
    if (point.game !== currentGame) {
      currentGame = point.game
      currentTurnKey = null
      counts = emptyReplayCounters()
    }
    const turnKey = turnKeyOf(point)
    if (turnKey !== currentTurnKey || point.chosenAction?.diceSpentReset === true) {
      currentTurnKey = turnKey
      // 回合作用域归零（执行期 notify() 的 `roundNumber:currentTurn` 键变化同址；
      // 显式归零键覆盖"键没变但执行期已清零"的隐藏对手窗口）
      counts.diceSpentThisTurn = 0
    }
    for (const defId of point.oppRevealedCardDefIds ?? []) bumpCounter(counts.oppCardPlayedThisGame, defId)
    out.push({
      cardPlayedThisGame: new Map(counts.cardPlayedThisGame),
      tuningsThisGame: counts.tuningsThisGame,
      oppCardPlayedThisGame: new Map(counts.oppCardPlayedThisGame),
      diceSpentThisTurn: counts.diceSpentThisTurn,
    })
    const chosen = point.chosenAction
    if (chosen === undefined) continue
    if (chosen.actionCase === "playCard" && typeof chosen.cardDefId === "number") {
      bumpCounter(counts.cardPlayedThisGame, chosen.cardDefId)
    } else if (chosen.actionCase === "elementalTuning") {
      counts.tuningsThisGame++
    }
    // L1-9 收尾批：逐拍净支出累计（缺键 ⇒ 0，与"旧语料下界"同义；恒非负防御）
    if (typeof chosen.diceSpent === "number" && Number.isFinite(chosen.diceSpent)) {
      counts.diceSpentThisTurn += chosen.diceSpent
    }
  }
  return out
}

/** 组合链的每层求值上下文（各层独立判定命中 phase；opponentDeckCards 全链共享） */
function buildLayerContexts(
  point: ReplayPoint,
  side: 0 | 1,
  specs: readonly ChainLayerSpec[],
  gameData: GameData,
  opponentDeckCards?: ReadonlyMap<number, number>,
  counters?: ReplayCounters,
  flags?: { readonly gameFlags: ReadonlySet<string>; readonly turnFlags: ReadonlySet<string> },
): PlanFieldContext[] {
  return specs.map((spec) => {
    const base: PlanFieldContext = {
      state: point.state,
      side,
      // 阶段选取时 phase 字段视为 "none"（与 PlanPlayerIO.selectActivePhase 语义一致）
      phaseId: null,
      // trace 不记录该计数；回放按 0 求值（引用该字段的规则读数偏保守，见文件头注记）
      actionsTakenThisTurn: 0,
      gameData,
      endPhaseFacts: tacticalFacts(gameData, point.gameVersion),
      // V4：执行期快照优先（引擎臂 = 认证克隆上真跑的读数）。**没有快照就不注入** ——
      // 于是 `endPhase.*` 走静态臂（上界）或直接 `undefined`，由
      // `projectedHpIsExact` 区分精度；绝不把上界当精确值。
      ...(point.endPhaseSnapshot !== undefined ? { endPhaseSnapshot: point.endPhaseSnapshot } : {}),
      opponentDeckCards,
      // F1: stateful sets/setsTurn tracking mirrored from PlanPlayerIO within walkChain.
      gameFlags: flags?.gameFlags ?? REPLAY_NO_FLAGS,
      turnFlags: flags?.turnFlags ?? REPLAY_NO_FLAGS,
      lastActionCase: "none",
      skillUsedThisTurn: REPLAY_NO_SKILLS,
      cardPlayedThisTurn: REPLAY_NO_CARDS,
      // F6（L1-10）：整局计数——从语料逐点累计的**真实读数**（不是"未设置"降级）；
      // 旧语料缺两个增量键 ⇒ 快照恒空 ⇒ 三个字段按 0 求值（下界，见文件头 F6 注记）。
      // L1-9 收尾批：同址注入 `diceSpentThisTurn`（回合作用域，真值；旧语料缺键 ⇒ 0 下界）
      // ——本字段此前在回放里恒 0，现在与 `self.diceSpentThisTurn` 的执行期读数同源。
      ...(counters !== undefined
        ? {
          cardPlayedThisGame: counters.cardPlayedThisGame,
          tuningsThisGame: counters.tuningsThisGame,
          oppCardPlayedThisGame: counters.oppCardPlayedThisGame,
          diceSpentThisTurn: counters.diceSpentThisTurn,
        }
        : {}),
    }
    const activePhase = (spec.plan.phases ?? []).find((p) => evaluateWhenAll(p.when, base))
    return activePhase ? { ...base, phaseId: activePhase.phaseId } : base
  })
}

/**
 * 逐点把各层命中 phase 写进链输入（审计 F2）。
 * `activePhase = 该层 ctx.phaseId`（null = 该层无命中 phase ⇒ 该层无 phase 规则进链），
 * 与执行期 plan-player-io 的 `layerPhaseIds[i]` 逐点同源——否则 rule-chain 会按
 * "全部 phases 规则进链"的静态上界构造，命中矩阵与真实执行链不一致。
 */
function specsWithActivePhase(specs: readonly ChainLayerSpec[], ctxs: readonly PlanFieldContext[]): ChainLayerSpec[] {
  return specs.map((spec, i) => ({ ...spec, activePhase: ctxs[i]?.phaseId ?? null }))
}

/**
 * 链内一条规则的归因键（回放侧单一拼键出口）。`layerOverride`（WP1）：
 * V3 下意图局部规则/脚本步取其**归属层**（`general` / `single:<label>`），
 * 于是与执行期同一把键（`ruleKeyOf` 的 plan-player-io 版本同源）。
 */
export function ruleKeyOf(rule: ChainScopedRule, layerOverride?: { layer?: RuleLayer; layerLabel?: string }): string {
  // 拼键统一走 rule-key.ts（phaseId 在 combinedChain 构造时对 phase 规则必设；
  // 层标注带层前缀，portfolio 上下文与执行期键逐字节一致）
  return formatRuleKey({
    scope: rule.scope,
    priority: rule.priority,
    phaseId: rule.phaseId ?? null,
    layer: layerOverride !== undefined ? layerOverride.layer : rule.layer,
    layerLabel: layerOverride !== undefined ? layerOverride.layerLabel : rule.layerLabel,
    // intent 局部规则（§4.4）：layer = "intent" + intentId ⇒ `intent:<id>:global:<p>`；
    // V3 下 layer = 归属层 ⇒ `general:intent:<id>:global:<p>`
    intentId: rule.intentId,
  })
}

// ── opp.estimate.* 恒假盲区（路径 A）─────────────────────────────────────
//
// 诊断面：静态回放没有对局内揭示跟踪状态 ⇒ `opp.estimate.*` 恒 undefined ⇒ 引用它的
// 规则在命中矩阵里恒零命中（**静默**）。本节的唯一职责 = 把"哪些规则键被这条降级
// 闸住"算出来交诊断通道，**不改任何求值语义**（命中矩阵、fallback 率、意图状态机
// 逐字节不变）。口径与理由见 `ReplayCorpusDiagnostics.oppEstimateGatedRules` 的 JSDoc。

/** `opp.estimate.*` 字段组的路径前缀（fields.ts 的字段组，本文件唯一判据来源） */
export const OPP_ESTIMATE_FIELD_PREFIX = "opp.estimate."

/**
 * when 项引用的字段路径（结构视图，不 import 求值器）：
 * - 原子项 `{field, op, value}` ⇒ `field`；
 * - `value` 为 `"$<field>"` 时另收被引用的字段（动态比较右侧也是对该字段的一次引用，
 *   同样会因 undefined 恒假）；
 * - `{anyOf: [...]}` ⇒ 递归成员（F4 析取组；validate 拒收嵌套，这里照样递归防御）。
 * 非法形态（非对象 / 数组 / string 之外的 field）一律跳过——回放是只读消费侧，
 * validate 另行拒收这些形态，这里保证不抛错、不产出垃圾键。
 */
export function whenFieldPathsOf(when: readonly unknown[] | undefined): string[] {
  const out: string[] = []
  const visit = (cond: unknown): void => {
    if (cond === null || typeof cond !== "object" || Array.isArray(cond)) return
    const c = cond as { field?: unknown; value?: unknown; anyOf?: unknown }
    if (typeof c.field === "string") out.push(c.field)
    if (typeof c.value === "string" && c.value.startsWith("$")) out.push(c.value.slice(1))
    if (Array.isArray(c.anyOf)) for (const member of c.anyOf) visit(member)
  }
  for (const cond of when ?? []) visit(cond)
  return out
}

/** 该 `when` 是否被 `opp.estimate.*` 闸住（when 里出现即算，含 anyOf 内与 `$` 动态引用） */
function isOppEstimateGated(when: unknown): boolean {
  if (!Array.isArray(when)) return false
  return whenFieldPathsOf(when).some((p) => p.startsWith(OPP_ESTIMATE_FIELD_PREFIX))
}

/** 链层的层标注（`formatRuleKey` 的入参形态）；与 `ruleKeyOf` 的层前缀同源 */
function layerPartsOf(spec: ChainLayerSpec): Pick<RuleKeyParts, "layer" | "layerLabel"> {
  if (spec.layer === "general") return { layer: "general" }
  if (spec.layer === "single") return { layer: "single", layerLabel: spec.layerLabel ?? null }
  return {}
}

/**
 * **被回放计划**里引用了 `opp.estimate.*` 的规则键（诊断用，见
 * {@link ReplayCorpusDiagnostics.oppEstimateGatedRules}）。纯函数、只读计划，不碰语料。
 *
 * 键来源与拼键口径（与 trace / 命中矩阵逐字节一致，单一来源 = ruleKeyOf / rule-key.ts）：
 * - global + phase 规则：`combinedChain(chainSpecsOf(input))`（`activePhase` 缺省 =
 *   全部 phases 进链的**声明集**口径 ⇒ 覆盖"这条规则在任何决策点上都测不到"的全集），
 *   键走 `ruleKeyOf`；
 * - 意图局部规则：`rule-key.ts` 的 `intentLocalRulesOf`（canonical
 *   `intent:<id>:global:<p>`，**不带** general:/single: 前缀——与执行期同域）；
 * - opening 三节：任一条目命中 ⇒ 该层的 `opening:0` 键（opening 求值上下文
 *   `openingFieldContextOf` 同样不注入 estimate 快照 ⇒ 同属盲区）。
 *
 * 顺序 = 层主序（single → general，旧单树无层）→ 层内 global/phase 的 priority 序 →
 * 意图局部规则（声明序）→ `opening:0`；同键去重（Set 天然收敛）。
 */
export function oppEstimateGatedRuleKeysOf(input: ReplayChainInput): string[] {
  const out = new Set<string>()
  const evolutionV3 = input.evolutionV3 === true
  for (const spec of chainSpecsOf(input)) {
    // global + phase：**逐层**走 combinedChain（层标注与 ruleKeyOf 同源；activePhase 缺省 =
    // 全部 phases 的声明集口径 ⇒ 覆盖"该规则在任何决策点上都被闸住"的全集），
    // 顺序 = 层内 priority 序（与命中矩阵同序）
    for (const item of combinedChain([spec], { evolutionV3 })) {
      if (isOppEstimateGated(item.rule.when)) out.add(ruleKeyOf(item.rule, attributionOfOrdered(item)))
    }
    // 意图局部规则不进 combinedChain（`localRules` 是逐决策点的量）⇒ 直接走 canonical 键。
    // 结构视图转换：ChainLayerSpec.plan 是更小的 ChainPlanView（只有 rules/phases），
    // 而 intentLocalRulesOf 只读 `intents` 键。WP1：V3 下键与层前缀叠加（同一开关）。
    const intentOwner = evolutionV3 && spec.layer !== undefined
      ? (spec.layer === "general" ? { kind: "general" as const } : { kind: "single" as const, label: spec.layerLabel ?? "" })
      : undefined
    for (const { rule, ref } of intentLocalRulesOf(spec.plan as unknown as RuleKeyPlanView, intentOwner, { evolutionV3 })) {
      if (isOppEstimateGated(rule.when)) out.add(ref)
    }
    const opening = (spec.plan as { opening?: Record<string, unknown> }).opening
    if (opening === undefined) continue
    const gatedOpening = (["chooseActive", "mulligan", "reroll"] as const).some((section) => {
      const entries = opening[section]
      return Array.isArray(entries) && entries.some((r) => isOppEstimateGated((r as { when?: unknown })?.when))
    })
    if (gatedOpening) out.add(formatRuleKey({ scope: "opening", priority: 0, ...layerPartsOf(spec) }))
  }
  return [...out]
}

/**
 * 语料点顺序的链视图走查（intent 层的**唯一装配点**，执行期同源状态机
 * intent-machine.ts）。V1 / 无意图输入下规则链与旧实现只差审计 F2 的相位过滤
 * （同一"各层命中 phaseId 组合"的点共用同一条链，点序无关）。
 */
export function walkChain(
  input: ReplayChainInput, corpus: ReplayCorpus, gameData: GameData,
  opponentDeckCards = opponentDeckCardsOf(input),
): PointChainView[] {
  const specs = chainSpecsOf(input)
  const layerIntents = specs.map((s) => intentsOfPlan(s.plan))
  const anyIntents = layerIntents.some((list) => (list?.length ?? 0) > 0)
  // L1-10（F6）：整局计数的逐点快照（两条路径共用；旧语料缺键 ⇒ 快照恒空 ⇒ 0 下界）
  const counters = counterSnapshotsOf(corpus)
  // Mirror PlanPlayerIO sets / setsTurn tracking: gameFlags persist across rounds within a game;
  // turnFlags reset whenever round advances; both reset on game boundary.
  const applyWinningFlags = (
    point: ReplayPoint,
    ordered: readonly ChainOrderedRule[],
    ctxs: readonly PlanFieldContext[],
    gameFlags: Set<string>,
    turnFlags: Set<string>,
  ) => {
    if (point.noValidAction === true) return
    if (point.flagsSet !== undefined) {
      for (const flag of point.flagsSet) {
        if (flag.startsWith("game:")) gameFlags.add(flag.slice(5))
        else if (flag.startsWith("turn:")) turnFlags.add(flag.slice(5))
      }
      return
    }
    for (const item of ordered) {
      if (!evaluateWhenAll(item.rule.when, ctxs[item.layerIndex])) continue
      for (const name of item.rule.sets ?? []) gameFlags.add(name)
      for (const name of item.rule.setsTurn ?? []) turnFlags.add(name)
      return
    }
  }

  // V1 路径：层 ctx 逐点重算；链体按逐点相位组合缓存（审计 F2——phase 规则只在该点
  // 选中的 phase 里进链）
  if (!anyIntents) {
    const chainCache = new Map<string, ChainOrderedRule[]>()
    const gameFlags = new Set<string>()
    const turnFlags = new Set<string>()
    let currentGame: string | null = null
    let currentRound: number | null = null
    return corpus.points.map((point, i) => {
      if (point.game !== currentGame) {
        currentGame = point.game
        currentRound = point.round
        gameFlags.clear()
        turnFlags.clear()
      } else if (point.round !== currentRound) {
        currentRound = point.round
        turnFlags.clear()
      }
      // 视角：该点**实际执舵侧**（`point.side` = 该局 trace.side），缺省回落 corpus.side。
      // 用 corpus.side（请求的角色侧）会在 alternateFirstPlayer 的交替局上把 self/opponent
      // 反转（字段求值面错配）——修复批 2026-09-21，口径见文件头。
      const flagSnap = { gameFlags: new Set(gameFlags), turnFlags: new Set(turnFlags) }
      const ctxs = buildLayerContexts(point, point.side ?? corpus.side, specs, gameData, opponentDeckCards, counters[i], flagSnap)
      const pointSpecs = specsWithActivePhase(specs, ctxs)
      const cacheKey = JSON.stringify(pointSpecs.map((s) => s.activePhase ?? null))
      let ordered = chainCache.get(cacheKey)
      if (ordered === undefined) {
        ordered = combinedChain(pointSpecs, { evolutionV3: input.evolutionV3 === true })
        chainCache.set(cacheKey, ordered)
      }
      applyWinningFlags(point, ordered, ctxs, gameFlags, turnFlags)
      return { ordered, ctxs, intents: [] }
    })
  }
  const indexes = layerIntents.map((list) => buildIntentIndex(list))
  const slots: IntentSlotState[] = specs.map(() => emptyIntentSlot())
  const gameFlags = new Set<string>()
  const turnFlags = new Set<string>()
  let currentGame: string | null = null
  let currentRound: number | null = null
  const out: PointChainView[] = []
  for (const [i, point] of corpus.points.entries()) {
    // 每局一份意图状态（回放语料按 game 分组、组内按 seq 升序 ⇒ 换 game 即重置）
    if (point.game !== currentGame) {
      currentGame = point.game
      currentRound = point.round
      gameFlags.clear()
      turnFlags.clear()
      for (const slot of slots) resetIntentSlot(slot)
    } else if (point.round !== currentRound) {
      currentRound = point.round
      turnFlags.clear()
    }
    const flagSnap = { gameFlags: new Set(gameFlags), turnFlags: new Set(turnFlags) }
    const ctxs = buildLayerContexts(point, point.side ?? corpus.side, specs, gameData, opponentDeckCards, counters[i], flagSnap)
    // A) 判定 → B) 边 → C) 多入口恢复（逐层；与执行期同一 stepIntent）
    const localRules: Array<{ rules: readonly DecisionRuleV1[]; intentId: string } | null> = []
    const intents: ReplayIntentView[] = []
    specs.forEach((_spec, i) => {
      const index = indexes[i]
      if (index === null) {
        localRules.push(null)
        intents.push({ id: null, transition: null, from: null, actions: 0 })
        return
      }
      const slot = slots[i]
      const ctx = ctxs[i]
      const step = stepIntent({
        index,
        slot,
        evalAll: (when) => evaluateWhenAll(when, ctx),
        evalAny: (when) => evaluateWhenAny(when, ctx),
      })
      intents.push({
        id: step.activeIntentId,
        transition: step.transition,
        from: step.from,
        actions: slot.actionsSinceEntry,
      })
      const active = step.activeIntentId === null ? null : index.byId.get(step.activeIntentId) ?? null
      localRules.push(
        active !== null && (active.rules?.length ?? 0) > 0
          ? { rules: active.rules, intentId: active.id }
          : null,
      )
      // E) 与执行期同判据：动作被实际消费才递增（no_valid_action 不计）
      if (point.noValidAction !== true) noteActionConsumed(slot)
    })
    // D) local-first（D-2）：该层当前意图的局部链整体前置到该层 floor 链之前
    // （floor 链先按审计 F2 逐层套用该点命中 phase 的相位过滤）
    const pointSpecs: ChainLayerSpec[] = specsWithActivePhase(specs, ctxs).map((spec, i) => {
      const local = localRules[i]
      return local === null ? spec : { ...spec, localRules: local.rules, intentId: local.intentId }
    })
    const ordered = combinedChain(pointSpecs, { evolutionV3: input.evolutionV3 === true })
    applyWinningFlags(point, ordered, ctxs, gameFlags, turnFlags)
    out.push({ ordered, ctxs, intents })
  }
  return out
}

/**
 * 对齐 corpus.points 顺序返回每个点的首条命中规则键（无命中 = null）。
 * 单树调用（ReplayChainInput 无 single/layered）= 旧格式键（无前缀），拼键逐字节不变；
 * 命中面按审计 F2 的逐点相位过滤（仅当计划声明了 phases 且该点未命中时才有差异）。
 */
export function replayChainPointKeys(input: ReplayChainInput, corpus: ReplayCorpus, gameData: GameData): (string | null)[] {
  return walkChain(input, corpus, gameData).map((view) => firstHitKey(view))
}

/** 逐层意图视图（与 corpus.points 对齐；无意图层时每点为 []）——回放侧 intent 读数的单一出口 */
export function replayChainIntentViews(input: ReplayChainInput, corpus: ReplayCorpus, gameData: GameData): ReplayIntentView[][] {
  return walkChain(input, corpus, gameData).map((view) => view.intents)
}

export interface ReplayMatchedBranch {
  readonly branchId: string
  readonly shadowedBy?: string
}

/**
 * Per-point static when-cover with the actual first-hit branch retained.
 * This is a read-only view over the same walk used by replayChainPointKeys;
 * it adds no engine execution and does not alter replay results.
 */
export function replayChainMatchedBranches(input: ReplayChainInput, corpus: ReplayCorpus, gameData: GameData): ReplayMatchedBranch[][] {
  return walkChain(input, corpus, gameData).map((view) => {
    const first = firstHitKey(view)
    return view.ordered
      .filter(({ rule, layerIndex }) => evaluateWhenAll(rule.when, view.ctxs[layerIndex]))
      .map((item) => {
        const branchId = ruleKeyOf(item.rule, attributionOfOrdered(item))
        return {
          branchId,
          ...(first !== null && branchId !== first ? { shadowedBy: first } : {}),
        }
      })
  })
}

/** 本点首条 when 全真的规则键（层 ctx 由 layerIndex 绑定） */
function firstHitKey(view: PointChainView): string | null {
  for (const item of view.ordered) {
    const { rule, layerIndex } = item
    if (evaluateWhenAll(rule.when, view.ctxs[layerIndex])) return ruleKeyOf(rule, attributionOfOrdered(item))
  }
  return null
}

/** 本点全部 when 全真的规则键（含被更早规则遮蔽者）——shadowed 统计与 M1 遮蔽桶的单一求值点 */
function whenTrueKeysOf(view: PointChainView): string[] {
  return view.ordered
    .filter(({ rule, layerIndex }) => evaluateWhenAll(rule.when, view.ctxs[layerIndex]))
    .map((item) => ruleKeyOf(item.rule, attributionOfOrdered(item)))
}

/**
 * M1（2026-09-21）：「`when` 在 ≥1 个决策点上为真」的规则键集合——reflect 侧
 * `zeroHitBuckets(…, { whenTrueRefs })` 的**唯一归因来源**（cli/thenmiss-split.ts 的
 * `shadowedZeroHit` 桶）。判据与 `replayChainImpl` 的 `perRule[k].shadowed` 同一次
 * 静态求值（相位过滤 / local-first / 层主序完全相同），所以
 * `replayWhenTrueRefs(...).has(ref) && perRule[ref].hits === 0` ⇔ 该规则每个 when 为真
 * 的点都被链上更靠前的规则截胡。
 *
 * **已知偏差**（与静态回放的整体降级同源，见文件头 F1/F2 注记）：序列设施字段
 * （`plan.flag.*` / `plan.turnFlag.*` / `self.*ThisTurn` / `actionsTakenThisTurn`）一律按
 * "未置位 / 回合首动 / 0" 求值 ⇒ 读 `plan.flag.X == false` 的规则可能出现**假阳性**
 * （静态 when 真、执行期 when 假）。消费侧据此措辞为"疑似被遮蔽，先查优先级/重复"，
 * 不得据此判死（宁漏不误判的反面：这里是宁标不杀）。
 *
 * **调用方约束**：`input` 必须与该次 bucket 的 `refs` 用**同一链形状**（单树 = `{ general }`
 * 无前缀键；portfolio = `{ general, single?, layered: true }` 带层前缀键），否则键面不一致
 * ⇒ `shadowedZeroHit` 恒空（回落旧口径，不误报但失效）。
 */
export function replayWhenTrueRefs(input: ReplayChainInput, corpus: ReplayCorpus, gameData: GameData): Set<string> {
  const out = new Set<string>()
  for (const view of walkChain(input, corpus, gameData)) {
    for (const key of whenTrueKeysOf(view)) out.add(key)
  }
  return out
}

export interface ConjunctReachability {
  expr: string
  individualTrue: number
  cumulativeTrue: number
  estimateProxyTrue?: number
}

export interface ZeroHitRuleDiagnostic {
  ruleKey: string
  totalPoints: number
  conjuncts: ConjunctReachability[]
  maxSatisfied: number
  totalConjuncts: number
  intentActivePoints?: number
}

function formatWhenCondExpr(cond: WhenConditionV1): string {
  if (isAnyOfWhenCondition(cond)) {
    return `(${cond.anyOf.map((m) => `${m.field} ${m.op} ${JSON.stringify(m.value)}`).join(" || ")})`
  }
  return `${cond.field} ${cond.op} ${JSON.stringify(cond.value)}`
}

function evalCondWithEstimateProxy(cond: WhenConditionV1, ctx: PlanFieldContext, useEstimateProxy: boolean): boolean {
  if (isAnyOfWhenCondition(cond)) {
    return cond.anyOf.some((m) => evalCondWithEstimateProxy(m, ctx, useEstimateProxy))
  }
  if (useEstimateProxy && cond.field.startsWith("opp.estimate.holdP.")) {
    const cardId = cond.field.slice("opp.estimate.holdP.".length)
    return evaluateWhenCondition({ ...cond, field: `opp.hand.hasCardP.${cardId}` }, ctx)
  }
  return evaluateWhenCondition(cond, ctx)
}

/**
 * Per-conjunct reachability diagnosis for zero-hit / never-matched rules.
 * Evaluates each rule's `when` conjuncts individually and cumulatively across `corpus.points`,
 * and also reports `opp.hand.hasCardP.<id>` as `estimateProxyTrue` for `opp.estimate.holdP.<id>`
 * (which is undefined in static replay).
 */
export function diagnoseZeroHitConjuncts(
  input: ReplayChainInput,
  targetKeys: ReadonlySet<string>,
  corpus: ReplayCorpus,
  gameData: GameData,
): ZeroHitRuleDiagnostic[] {
  if (targetKeys.size === 0 || corpus.points.length === 0) return []
  const specs = chainSpecsOf(input)
  const evolutionV3 = input.evolutionV3 === true
  const declared = combinedChain(specs, { evolutionV3 })
  const seen = new Set<string>()
  const targets: Array<{ ruleKey: string; rule: { when?: WhenConditionV1[] }; layerIndex: number; intentId?: string }> = []
  for (const item of declared) {
    const { rule, layerIndex } = item
    const key = ruleKeyOf(rule, attributionOfOrdered(item))
    if (!targetKeys.has(key) || seen.has(key)) continue
    seen.add(key)
    targets.push({ ruleKey: key, rule, layerIndex })
  }
  for (const [layerIndex, spec] of specs.entries()) {
    // WP1：V3 下意图局部键带归属层前缀（与执行期 / 命中矩阵同一开关）
    const intentOwner = evolutionV3 && spec.layer !== undefined
      ? (spec.layer === "general" ? { kind: "general" as const } : { kind: "single" as const, label: spec.layerLabel ?? "" })
      : undefined
    const ownerParts = intentOwner === undefined
      ? { layer: "intent" as const }
      : intentOwner.kind === "general"
        ? { layer: "general" as const }
        : { layer: "single" as const, layerLabel: intentOwner.label }
    for (const intent of intentsOfPlan(spec.plan) ?? []) {
      const intentId = typeof intent.id === "string" && intent.id !== "" ? intent.id : null
      if (intentId === null) continue
      for (const rule of intent.rules ?? []) {
        const key = formatRuleKey({ scope: "global", priority: rule.priority, ...ownerParts, intentId })
        if (!targetKeys.has(key) || seen.has(key)) continue
        seen.add(key)
        targets.push({ ruleKey: key, rule, layerIndex, intentId })
      }
    }
  }
  if (targets.length === 0) return []

  const views = walkChain(input, corpus, gameData)
  const totalPoints = views.length
  const out: ZeroHitRuleDiagnostic[] = []
  for (const { ruleKey, rule, layerIndex, intentId } of targets) {
    const allCtxs = views.map((v) => v.ctxs[layerIndex])
    const when = rule.when ?? []
    let surviving = allCtxs
    const conjuncts: ConjunctReachability[] = []
    for (const cond of when) {
      const individualTrue = allCtxs.filter((ctx) => evalCondWithEstimateProxy(cond, ctx, false)).length
      surviving = surviving.filter((ctx) => evalCondWithEstimateProxy(cond, ctx, false))
      const hasHoldP = !isAnyOfWhenCondition(cond) && cond.field.startsWith("opp.estimate.holdP.")
      conjuncts.push({
        expr: formatWhenCondExpr(cond),
        individualTrue,
        cumulativeTrue: surviving.length,
        ...(hasHoldP ? { estimateProxyTrue: allCtxs.filter((ctx) => evalCondWithEstimateProxy(cond, ctx, true)).length } : {}),
      })
    }
    let maxSatisfied = 0
    for (const ctx of allCtxs) {
      let sat = 0
      for (const cond of when) {
        if (evalCondWithEstimateProxy(cond, ctx, true)) sat++
      }
      if (sat > maxSatisfied) maxSatisfied = sat
    }
    const intentActivePoints = intentId !== undefined
      ? views.filter((v) => v.intents[layerIndex]?.id === intentId).length
      : undefined
    out.push({
      ruleKey,
      totalPoints,
      conjuncts,
      maxSatisfied,
      totalConjuncts: when.length,
      ...(intentActivePoints !== undefined ? { intentActivePoints } : {}),
    })
  }
  return out
}

/** Compact one-line summary per zero-hit rule for reflection prompts. */
export function formatZeroHitDiagnostics(diags: readonly ZeroHitRuleDiagnostic[], maxRules = 8): string[] {
  return diags.slice(0, maxRules).map((d) => {
    const parts = d.conjuncts.map((c) => {
      const proxy = c.estimateProxyTrue !== undefined ? `, hasCardP~${c.estimateProxyTrue}` : ""
      return `${c.expr} [${c.individualTrue}/${d.totalPoints} -> cum ${c.cumulativeTrue}${proxy}]`
    })
    const activePrefix = d.intentActivePoints !== undefined ? `intentActive=${d.intentActivePoints}/${d.totalPoints}, ` : ""
    return `- ${d.ruleKey} (${activePrefix}max ${d.maxSatisfied}/${d.totalConjuncts} conjuncts simultaneously true): ${parts.join(" ; ")}`
  })
}

/** 单树回放的 whenTrueRefs 兼容入口（旧签名；键无前缀） */
export function replayPlanWhenTrueRefs(plan: AnyGamePlanV1V2, corpus: ReplayCorpus, gameData: GameData): Set<string> {
  return replayWhenTrueRefs({ general: plan }, corpus, gameData)
}

/** 单树回放的 pointKeys 兼容入口（旧签名；键无前缀，命中面含审计 F2 相位过滤） */
export function replayPointKeys(plan: AnyGamePlanV1V2, corpus: ReplayCorpus, gameData: GameData): (string | null)[] {
  return replayChainPointKeys({ general: plan }, corpus, gameData)
}

export interface PlanReplayResult {
  totalPoints: number
  /** 规则键 → 首条命中次数 / when 为真但被更早规则遮蔽的次数 */
  perRule: Record<string, { hits: number; shadowed: number }>
  fallbackPoints: Array<{ game: string; seq: number; round: number; blunder?: boolean; gap?: number | null; oracleBest?: string }>
  fallbackRate: number
  /** 与 corpus.points 对齐的首条命中键（null = fallback） */
  pointKeys: (string | null)[]
  /**
   * 语料读取层诊断（M10；从 `corpus.diagnostics` 透传，增量可选键）。
   * `backfillMissed > 0 || droppedNoSignature > 0` ⇒ 本次回放的语料**有缺口**
   * （点数少于真实 action 决策点），消费侧必须显式提示（见 formatPatchVerification）。
   */
  corpusDiagnostics?: ReplayCorpusDiagnostics
  /**
   * 方案 B P1（2026-09-30）：本链**声明了脚本步**（`intents[].script.steps[]` 非空）⇒
   * 静态回放**不评估脚本**（口径见文件头）。增量可选键：无脚本的链**不落键**
   * （旧产物形状逐字节不变）；`formatMatrixSummary` 据此加一行注记（与 selectCard 先例同格式）。
   *
   * 注意：这是"树声明了脚本"的**存在性**标记，**不是**计数/覆盖率字段（§5.2 的不新增
   * 计数字段声明只约束 trace 侧的 decisionCounts/coverage/perRule*，本键在回放产物上）。
   */
  scriptNotEvaluated?: true
  /**
   * B8（座位一等输入）：本链里**引用 `self.firstMoverThisRound` 的规则键**。
   *
   * 静态回放不注入回合首位行动者快照（归档里没有回合开始那一刻的 currentTurn）⇒ 该字段
   * 恒 undefined ⇒ 这些规则的原子条件恒假。**这些键的零匹配必须标 `not-evaluable`，
   * 不得读成「规则无效」**。增量可选键：无引用 ⇒ 不落键（旧产物形状逐字节不变）。
   */
  seatFieldsNotEvaluable?: string[]
  /**
   * 方向五：本链里引用 `cand.exists.*` 的规则键。静态回放不注入 `publicCandidates`
   * ⇒ 这些字段恒 undefined（not-evaluable），其零匹配**不得**读成负样本/死规则。
   */
  candExistsFieldsNotEvaluable?: string[]
}

/**
 * B8：静态回放**不注入** `roundFirstMover` 快照（归档里没有回合开始那一刻的 currentTurn），
 * 因此 `self.firstMoverThisRound` 在回放上恒为 undefined ⇒ 引用它的原子条件恒假。
 *
 * 这里把**受影响的规则键**列出来，让报告能标 `not-evaluable`——这些规则的零匹配不得读成
 * 「规则无效」（契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md
 * 「静态回放的座位默认」）。
 */
export function seatFieldRuleKeysOfPlan(plan: unknown): string[] {
  const target = "self.firstMoverThisRound"
  const keys: string[] = []
  const whenHasField = (when: unknown): boolean => {
    if (!Array.isArray(when)) return false
    for (const condition of when) {
      if (typeof condition !== "object" || condition === null) continue
      const record = condition as { field?: unknown; anyOf?: unknown }
      if (record.field === target) return true
      if (Array.isArray(record.anyOf)) {
        for (const member of record.anyOf) {
          if (typeof member === "object" && member !== null
            && (member as { field?: unknown }).field === target) return true
        }
      }
    }
    return false
  }
  const root = plan as {
    reflexRules?: Array<{ priority?: number; when?: unknown }>
    rules?: Array<{ priority?: number; when?: unknown }>
    phases?: Array<{ phaseId?: string; rules?: Array<{ priority?: number; when?: unknown }> }>
    intents?: Array<{ id?: string; rules?: Array<{ priority?: number; when?: unknown }> }>
    opening?: unknown
  } | null | undefined
  if (root === null || root === undefined || typeof root !== "object") return keys
  for (const rule of root.reflexRules ?? []) {
    if (whenHasField(rule.when)) keys.push("reflex:" + String(rule.priority))
  }
  for (const rule of root.rules ?? []) {
    if (whenHasField(rule.when)) keys.push("global:" + String(rule.priority))
  }
  for (const phase of root.phases ?? []) {
    for (const rule of phase.rules ?? []) {
      if (whenHasField(rule.when)) keys.push("phase:" + String(phase.phaseId) + ":" + String(rule.priority))
    }
  }
  for (const intent of root.intents ?? []) {
    for (const rule of intent.rules ?? []) {
      if (whenHasField(rule.when)) keys.push("intent:" + String(intent.id) + ":global:" + String(rule.priority))
    }
  }
  return keys
}

/**
 * 方向五：静态回放**不注入** `publicCandidates`（归档不含引擎候选面），
 * 因此 `cand.exists.*` 恒为 undefined（不可评估），引用它的规则零命中**不得**读成
 * 规则无效/死规则。返回受影响的规则键（组合模式带层前缀由调用方补）。
 *
 * 判据与 `seatFieldRuleKeysOfPlan` 同形（含 anyOf 成员、reflexRules/global/phase/intent），
 * 只把字段谓词换成 `cand.exists.` 前缀。
 */
export function candExistsFieldRuleKeysOfPlan(plan: unknown): string[] {
  const keys: string[] = []
  const whenHasField = (when: unknown): boolean => {
    if (!Array.isArray(when)) return false
    for (const condition of when) {
      if (typeof condition !== "object" || condition === null) continue
      const record = condition as { field?: unknown; anyOf?: unknown }
      if (typeof record.field === "string" && record.field.startsWith("cand.exists.")) return true
      if (Array.isArray(record.anyOf)) {
        for (const member of record.anyOf) {
          if (typeof member === "object" && member !== null
            && typeof (member as { field?: unknown }).field === "string"
            && ((member as { field: string }).field).startsWith("cand.exists.")) return true
        }
      }
    }
    return false
  }
  const root = plan as {
    reflexRules?: Array<{ priority?: number; when?: unknown }>
    rules?: Array<{ priority?: number; when?: unknown }>
    phases?: Array<{ phaseId?: string; rules?: Array<{ priority?: number; when?: unknown }> }>
    intents?: Array<{ id?: string; rules?: Array<{ priority?: number; when?: unknown }>; entry_when?: unknown }>
    opening?: unknown
  } | null | undefined
  if (root === null || root === undefined || typeof root !== "object") return keys
  for (const rule of root.reflexRules ?? []) {
    if (whenHasField(rule.when)) keys.push("reflex:" + String(rule.priority))
  }
  for (const rule of root.rules ?? []) {
    if (whenHasField(rule.when)) keys.push("global:" + String(rule.priority))
  }
  for (const phase of root.phases ?? []) {
    for (const rule of phase.rules ?? []) {
      if (whenHasField(rule.when)) keys.push("phase:" + String(phase.phaseId) + ":" + String(rule.priority))
    }
  }
  for (const intent of root.intents ?? []) {
    if (whenHasField(intent.entry_when)) keys.push("intent:" + String(intent.id) + ":entry_when")
    for (const rule of intent.rules ?? []) {
      if (whenHasField(rule.when)) keys.push("intent:" + String(intent.id) + ":global:" + String(rule.priority))
    }
  }
  return keys
}

/** 单链回放核心（单树 / 组合链共用；组合模式键带层前缀；intent 层与执行期同源装配） */
function replayChainImpl(input: ReplayChainInput, corpus: ReplayCorpus, gameData: GameData): PlanReplayResult {
  const views = walkChain(input, corpus, gameData)
  const pointKeys = views.map((view) => firstHitKey(view))
  const perRule: Record<string, { hits: number; shadowed: number }> = {}
  const fallbackPoints: PlanReplayResult["fallbackPoints"] = []
  // when 为真的全部规则（含被遮蔽者）——用于 shadowed 统计
  const whenTrueSets = views.map((view) => whenTrueKeysOf(view))
  corpus.points.forEach((point, i) => {
    const key = pointKeys[i]
    const trues = whenTrueSets[i]
    for (const k of trues) {
      perRule[k] ??= { hits: 0, shadowed: 0 }
    }
    if (key === null) {
      fallbackPoints.push({ game: point.game, seq: point.seq, round: point.round, blunder: point.blunder, gap: point.gap, oracleBest: point.oracleBest })
    } else {
      perRule[key].hits++
      for (const k of trues) {
        if (k !== key) perRule[k].shadowed++
      }
    }
  })
  const total = corpus.points.length
  // 方案 B P1：本链是否声明了脚本步（存在性标记，不评估；见 PlanReplayResult 注记）。
  // 用本模块既有的 `intentsOfPlan`（`ChainLayerSpec.plan` 是更小的结构视图
  // `ChainPlanView`，不含完整计划字段），判据 = 至少一个意图声明了非空 script.steps。
  const declaresScript = chainSpecsOf(input).some((s) =>
    (intentsOfPlan(s.plan) ?? []).some((intent) => (intent.script?.steps?.length ?? 0) > 0))
  // 路径 A：opp.estimate.* 恒假盲区（跟踪状态不在签名里）——按**被回放计划**统计被闸住的
  // 规则键。无引用 ⇒ 不落键（旧产物形状逐字节不变）。注意 corpus.diagnostics 是
  // loadReplayCorpus 的产物（同一 corpus 可能被 base/next 或多组共享）⇒ 这里**浅拷贝**
  // 后再并键，绝不改动语料对象自身（否则一次回放会污染其它回放的诊断）。
  // B8：座位字段在静态回放上不可求值——列出受影响的规则键（组合模式带层前缀）
  const seatNotEvaluable: string[] = []
  const candNotEvaluable: string[] = []
  for (const spec of chainSpecsOf(input)) {
    const prefix = spec.layer === "single"
      ? `single:${spec.layerLabel ?? "?"}:`
      : input.single !== undefined && spec.layer === "general"
        ? "general:"
        : ""
    for (const key of seatFieldRuleKeysOfPlan(spec.plan)) seatNotEvaluable.push(prefix + key)
    for (const key of candExistsFieldRuleKeysOfPlan(spec.plan)) candNotEvaluable.push(prefix + key)
  }
  const estimateGated = oppEstimateGatedRuleKeysOf(input)
  const corpusDiagnostics = corpus.diagnostics === undefined
    ? undefined
    : estimateGated.length > 0
      ? { ...corpus.diagnostics, oppEstimateGatedRules: estimateGated }
      : corpus.diagnostics
  return {
    totalPoints: total,
    perRule,
    fallbackPoints,
    fallbackRate: total > 0 ? fallbackPoints.length / total : 0,
    pointKeys,
    // B8：引用回合首位行动者字段的规则键（回放上恒 not-evaluable；无引用则不落键）
    ...(seatNotEvaluable.length > 0 ? { seatFieldsNotEvaluable: seatNotEvaluable } : {}),
    ...(candNotEvaluable.length > 0 ? { candExistsFieldsNotEvaluable: candNotEvaluable } : {}),
    // M10：语料读取层诊断透传（corpus 未带诊断——手工构造的语料/旧调用方——时不落键）
    ...(corpusDiagnostics !== undefined ? { corpusDiagnostics } : {}),
    // 方案 B P1：无脚本 ⇒ 键省略（旧产物形状逐字节不变）
    ...(declaresScript ? { scriptNotEvaluated: true as const } : {}),
  }
}

/** 单树回放（旧签名——无 single/layered，键无前缀；命中面含审计 F2 相位过滤） */
export function replayPlan(plan: AnyGamePlanV1V2, corpus: ReplayCorpus, gameData: GameData): PlanReplayResult {
  return replayChainImpl({ general: plan }, corpus, gameData)
}

/** 组合链回放（ReplayChainInput 支持 { general, single? }；分层键带层前缀） */
export function replayChainPlan(input: ReplayChainInput, corpus: ReplayCorpus, gameData: GameData): PlanReplayResult {
  return replayChainImpl(input, corpus, gameData)
}

// ── opening 命中面求值（波 2）────────────────────────────────────────────

/** 单个 opening 决策点的静态决策读数：`value` = 规范串（两棵树可比），`reason` = 不可度量原因 */
type OpeningDecisionRead = { ok: true; value: string } | { ok: false; reason: string }
type OpeningLayerDecision = { read: OpeningDecisionRead; matched: boolean }

/**
 * opening 求值的求值上下文：与执行期 plan-player-io.ts 的 `fieldContext(state)` 同口径
 * （`phaseId: null` —— opening 决策不参与 phase 选取；序列设施字段照静态回放的
 * 下界口径置空/回合首动，见文件头 F1/F2 注记）。**不**复用 `buildLayerContexts`：
 * 后者的相位选取 / 层语义是规则链的事，opening 三节与之无关。
 *
 * L1-10（F6）注记：本上下文**不注入整局计数快照** ⇒ 三个计数字段在 opening 求值里恒 0
 * （与上列 F1/F2 字段同一列；`counterSnapshotsOf` 只按 `corpus.points` 推进，opening 点
 * 自成数组）。已知边界：执行期在**中层 `switchHands`**（331804 一类，语料归 opening 方法
 * `switchHands`）会带真实计数求值 `opening.mulligan[].when` ⇒ 若某条 mulligan 规则的 `when`
 * 引用整局计数，回放会偏保守（下界方向，与 F1/F2 同向）。opening 三节引用历史计数本身
 * 是罕见形态（起手决策没有历史），故按既有降级列处理、不为它单开累计通道。
 *
 * L1-9 收尾批注记：`self.diceSpentThisTurn`（回合作用域，F7 族）在 opening 求值里**同口径读
 * 0**——本上下文不注入 `diceSpentThisTurn`（`fieldContext` 的该字段缺省 = 0），且 opening
 * 决策本身不支付骰子。同一条边界：中层 `switchHands` 拍上执行期可能已花过骰子，若某条
 * mulligan 规则引用它，回放读数偏保守（方向 = 下界，与 F6 同列处理）。
 */
function openingFieldContextOf(
  point: ReplayPoint,
  side: 0 | 1,
  gameData: GameData,
  opponentDeckCards?: ReadonlyMap<number, number>,
): PlanFieldContext {
  return {
    state: point.state,
    side,
    phaseId: null,
    actionsTakenThisTurn: 0,
    gameData,
    endPhaseFacts: tacticalFacts(gameData, point.gameVersion),
    opponentDeckCards,
    gameFlags: REPLAY_NO_FLAGS,
    turnFlags: REPLAY_NO_FLAGS,
    lastActionCase: "none",
    skillUsedThisTurn: REPLAY_NO_SKILLS,
    cardPlayedThisTurn: REPLAY_NO_CARDS,
  }
}

/** 计划声明的对手牌表（hasCardP 口径；与 opponentDeckCardsOf 同源，供 opening 求值单独取用） */
function opponentDeckCardsOfPlan(plan: AnyGamePlanV1V2): ReadonlyMap<number, number> | undefined {
  const opp = plan.context.opponent
  const code = opp.kind === "mirror" ? plan.context.deckCode
    : opp.kind === "known_deck" ? opp.deckCode
    : undefined
  if (!code) return undefined
  try {
    return cardCountMapOf((DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig).cards)
  } catch {
    return undefined
  }
}

/**
 * chooseActive 点的决策读数（对齐 plan-player-io.ts 的 `chooseActiveCharacter`）：
 * 候选 = 该点签名里**存活角色**（引擎在 initActives / 强制换人处传的 candidateIds
 * 即存活角色 id）；候选 ≤ 1 时执行期**不求值规则** ⇒ 恒 `engine-first`。
 * `candidateCount` 与实际存活数不符 ⇒ 不度量（静态候选面推不出来，宁漏不误判）。
 */
function chooseActiveDecisionOf(
  rules: readonly OpeningChooseActiveRuleV1[],
  point: ReplayPoint,
  side: 0 | 1,
  ctx: PlanFieldContext,
): OpeningLayerDecision {
  const self = point.state.player[side]
  if (!self) return { read: { ok: false, reason: "the archived signature has no view for this side" }, matched: false }
  const alive = self.character.filter((c) => !c.defeated)
  if (point.candidateCount !== undefined && point.candidateCount !== alive.length) {
    return { read: { ok: false, reason: `candidate-count guard failed (trace ${point.candidateCount} vs ${alive.length} living characters)` }, matched: false }
  }
  if (alive.length === 0) return { read: { ok: false, reason: "no living character in the archived signature" }, matched: false }
  if (alive.length <= 1) return { read: { ok: true, value: "engine-first" }, matched: false }
  for (const rule of rules) {
    if (!evaluateWhenAll(rule.when, ctx)) continue
    if (alive.some((c) => c.definitionId === rule.characterDefId)) {
      return { read: { ok: true, value: `def:${rule.characterDefId}` }, matched: true }
    }
  }
  return { read: { ok: true, value: "engine-first" }, matched: false }
}

/**
 * mulligan（起手 `switchHands`）点的决策读数（对齐 `chooseMulligan` 的规则路径）：
 * 手牌 defId 取自签名的 `handCard[].definitionId`；`when` 全真的规则参与 keep/toss 匹配
 * （cardDefId 精确 / cardTag 大小写不敏感），`toss` 命中且未被 `keep` 命中者被换出。
 * 规则为空 ⇒ 执行期走 `keep_all`（换出空集）；无规则时也返回同一形态，故「删光一节
 * 规则」这类修订读作 changed（真变化，不是解析差异）。
 * 手牌任一 `definitionId === 0` ⇒ 该签名是对手视角/被脱敏 ⇒ 不度量。
 */
function mulliganDecisionOf(
  rules: readonly MulliganRuleV1[],
  point: ReplayPoint,
  side: 0 | 1,
  ctx: PlanFieldContext,
): OpeningLayerDecision {
  const self = point.state.player[side]
  if (!self) return { read: { ok: false, reason: "the archived signature has no view for this side" }, matched: false }
  const hand = self.handCard ?? []
  if (point.candidateCount !== undefined && point.candidateCount !== hand.length) {
    return { read: { ok: false, reason: `hand-count guard failed (trace ${point.candidateCount} vs ${hand.length} hand cards)` }, matched: false }
  }
  const defIds = hand.map((c) => c.definitionId)
  if (defIds.some((d) => d === 0)) {
    return { read: { ok: false, reason: "the hand is hidden in this signature (the point must be replayed from its own side)" }, matched: false }
  }
  if (rules.length === 0) return { read: { ok: true, value: "toss:" }, matched: false }
  const applicable = rules.filter((rule) =>
    rule.when === undefined || rule.when.length === 0 ? true : evaluateWhenAll(rule.when, ctx),
  )
  const tossed: number[] = []
  let engaged = false
  hand.forEach((card, i) => {
    const defId = defIds[i]!
    const tags = (ctx.gameData.entities.get(defId)?.tags ?? []).map((t) => String(t).toLowerCase())
    let keep = false
    let toss = false
    for (const rule of applicable) {
      if (rule.keep) {
        if ((rule.keep.cardDefId !== undefined && rule.keep.cardDefId === defId)
          || (rule.keep.cardTag !== undefined && tags.includes(rule.keep.cardTag.toLowerCase()))) keep = true
      }
      if (rule.toss) {
        if ((rule.toss.cardDefId !== undefined && rule.toss.cardDefId === defId)
          || (rule.toss.cardTag !== undefined && tags.includes(rule.toss.cardTag.toLowerCase()))) toss = true
      }
    }
    if (keep) engaged = true
    if (toss && !keep) {
      engaged = true
      tossed.push(defId)
    }
  })
  return { read: { ok: true, value: `toss:${[...tossed].sort((a, b) => a - b).join(",")}` }, matched: engaged }
}

/**
 * reroll 点的决策读数（对齐 `chooseRerollDice`）：首条 `when` 全真的规则决定保留集
 * （`keepElements` ∪ {OMNI, UNSPECIFIED}，`minKeep` 不足时按骰序补足）；无规则命中 ⇒
 * 引擎默认策略（保留万能 / UNSPECIFIED 与存活角色元素的骰子）。骰面取签名 `dice`。
 */
function rerollDecisionOf(
  rules: readonly RerollRuleV1[],
  point: ReplayPoint,
  side: 0 | 1,
  ctx: PlanFieldContext,
): OpeningLayerDecision {
  const self = point.state.player[side]
  if (!self) return { read: { ok: false, reason: "the archived signature has no view for this side" }, matched: false }
  const dice = (self.dice ?? []) as number[]
  if (point.candidateCount !== undefined && point.candidateCount !== dice.length) {
    return { read: { ok: false, reason: `dice-count guard failed (trace ${point.candidateCount} vs ${dice.length} dice)` }, matched: false }
  }
  if (dice.length === 0) return { read: { ok: false, reason: "no dice in the archived signature" }, matched: false }
  for (const rule of rules) {
    if (!evaluateWhenAll(rule.when, ctx)) continue
    const finalReroll = diceToReroll(rule, dice)
    return { read: { ok: true, value: `reroll:${[...finalReroll].sort((a, b) => a - b).join(",")}` }, matched: true }
  }
  // 所有层都未命中时保留全部骰面，与执行期 chooseRerollDice 一致。
  return { read: { ok: true, value: "reroll:" }, matched: false }
}

/** 逐节求值分派（节名 → 该节的求值器；`entries` 为该节当前条目，类型由节名收窄） */
function openingLayerDecisionOf(
  section: OpeningSectionName,
  entries: readonly unknown[],
  point: ReplayPoint,
  side: 0 | 1,
  ctx: PlanFieldContext,
): OpeningLayerDecision {
  if (section === "chooseActive") return chooseActiveDecisionOf(entries as OpeningChooseActiveRuleV1[], point, side, ctx)
  if (section === "mulligan") return mulliganDecisionOf(entries as MulliganRuleV1[], point, side, ctx)
  return rerollDecisionOf(entries as RerollRuleV1[], point, side, ctx)
}

/** 与执行期一致：Single 未命中才继续求值 General；两层共用实际对手牌表上下文 */
function openingChainDecisionOf(
  section: OpeningSectionName,
  input: ReplayChainInput,
  point: ReplayPoint,
  side: 0 | 1,
  ctx: PlanFieldContext,
): OpeningDecisionRead {
  let fallback: OpeningDecisionRead = {
    ok: true,
    value: section === "chooseActive" ? "engine-first" : section === "mulligan" ? "toss:" : "reroll:",
  }
  const layers = input.single
    ? input.single.mode === "independent"
      ? [input.single]
      : [input.single, { plan: input.general }]
    : [{ plan: input.general }]
  if (section === "chooseActive" && point.state.roundNumber > 0) for (const { plan } of layers) {
    const rules = plan.onDefeatChooseActive?.map(rule => ({ ...rule, characterDefId: rule.targetDefId }))
    if (!rules?.length) continue
    const result = chooseActiveDecisionOf(rules, point, side, ctx)
    if (!result.read.ok || result.matched) return result.read
  }
  if (section === "reroll" && layers.some(({ plan }) => plan.opening?.reroll?.some(rule => rule.intentIds))) {
    // An isolated later-round opening signature does not carry the prior runtime intent slots.
    if (point.state.roundNumber > 1) return { ok: false, reason: "intent-scoped reroll requires prior layer slots" }
    for (const { plan } of layers) {
      const phaseId = plan.phases?.find(phase => evaluateWhenAll(phase.when, ctx))?.phaseId ?? null
      const intent = peekRerollIntent(intentsOfPlan(plan), null, { ...ctx, phaseId, actionsTakenThisTurn: ctx.actionsTakenThisTurn + 1 })
      const rules = plan.opening?.reroll?.filter(rule => intent !== null && rule.intentIds?.includes(intent)) ?? []
      const result = rerollDecisionOf(rules, point, side, ctx)
      if (!result.read.ok || result.matched) return result.read
    }
  }
  for (const spec of layers) {
    const entries = section === "reroll" ? (spec.plan.opening?.reroll ?? []).filter(rule => !rule.intentIds) : (spec.plan.opening?.[section] ?? [])
    const result = openingLayerDecisionOf(section, entries, point, side, ctx)
    if (!result.read.ok || result.matched) return result.read
    fallback = result.read
  }
  return fallback
}

/** 单节读数：total = 语料内该节点数；measured = 可求值点数；changed = 两棵树决策不同的点数 */
export interface OpeningSectionReading {
  total: number
  measured: number
  changed: number
  /**
   * 语料**外**该节点数（因无签名被剔出；从 `diagnostics.opening.droppedNoSignature` /
   * `droppedUnparsable` 透传，缺诊断 = 0）。非 0 ⇒ 本节读数只覆盖部分历史决策点。
   */
  dropped: number
}

/** opening 命中面 diff（`openingReplay` 读数的形状；逐节 + 变更样例） */
export interface OpeningReplayDiff {
  chooseActive: OpeningSectionReading
  mulligan: OpeningSectionReading
  reroll: OpeningSectionReading
  /** 逐点变更样例：`<label><game>:seq<N> <section> <before> → <after>`（上限 maxSamples） */
  samples: string[]
  /** 不可度量点的按因计数（如候选数自检不符 / 手牌被脱敏；诊断用，不进 changed） */
  unmeasured: Array<{ reason: string; count: number }>
}

/** {@link openingReplayDiff} 的单组输入（单树 = 一组；portfolio = 逐对手组） */
export interface OpeningDiffInput {
  corpus: ReplayCorpus
  /**
   * diff 的两棵树（**opening 生效层**的树：portfolio 路由到 single 时传 single 层，
   * 否则 general 层——与执行期 `effectivePlan()` 的 D2 口径同源）。
   */
  basePlan: AnyGamePlanV1V2
  nextPlan: AnyGamePlanV1V2
  /** portfolio 的完整分层输入；提供时优先于单树 basePlan/nextPlan */
  baseChain?: ReplayChainInput
  nextChain?: ReplayChainInput
  /** 样例前缀（portfolio 逐组时给组 label；缺省无前缀） */
  label?: string
}

/**
 * opening 命中面求值（波 2 的机械核验面）：对语料里每个 opening 决策点，分别用 base 与
 * next 两棵树的**该节**求值「此刻会做出什么选择」，逐点比较。
 *
 * 读数语义（消费方必读）：
 * - 分母 = **可度量点数** `measured`（非语料点数）——判据不足的点（无签名、候选面自检
 *   不符、手牌被脱敏、骰面为空）既不算 changed 也不算「无变化」，只进 `unmeasured`；
 * - `changed === 0` 且 `measured > 0` = 「修订后的 opening 在这些历史决策点上不做不同
 *   选择」（no-op opening diff，是**可核验的读数**，与「无法度量」必须分开读）；
 * - `measured === 0` 且 `dropped > 0` = 本节**不可度量**（典型：lean trace 的 rerollDice，
 *   见文件头），不得读成「修订无效」。
 */
export function openingReplayDiff(
  inputs: readonly OpeningDiffInput[],
  gameData: GameData,
  opts?: { maxSamples?: number },
): OpeningReplayDiff {
  const sections: Record<OpeningSectionName, OpeningSectionReading> = {
    chooseActive: { total: 0, measured: 0, changed: 0, dropped: 0 },
    mulligan: { total: 0, measured: 0, changed: 0, dropped: 0 },
    reroll: { total: 0, measured: 0, changed: 0, dropped: 0 },
  }
  const samples: string[] = []
  const maxSamples = opts?.maxSamples ?? 6
  const unmeasuredCounts = new Map<string, number>()
  for (const input of inputs) {
    const baseChain = input.baseChain ?? { general: input.basePlan }
    const nextChain = input.nextChain ?? { general: input.nextPlan }
    const baseDecks = opponentDeckCardsOfPlan(baseChain.single?.plan ?? baseChain.general)
    const nextDecks = opponentDeckCardsOfPlan(nextChain.single?.plan ?? nextChain.general)
    const dropped = input.corpus.diagnostics?.opening
    for (const section of ["chooseActive", "mulligan", "reroll"] as const) {
      if (!dropped) continue
      const method = methodOfOpeningSection(section)
      sections[section].dropped += dropped.droppedNoSignature[method] + dropped.droppedUnparsable[method]
    }
    for (const point of input.corpus.openingPoints ?? []) {
      const method = point.method
      if (method === undefined || !isReplayOpeningMethod(method)) continue
      const section = OPENING_SECTION_BY_METHOD[method]
      sections[section].total++
      const side = point.side ?? input.corpus.side
      const before = openingChainDecisionOf(section, baseChain, point, side, openingFieldContextOf(point, side, gameData, baseDecks))
      if (!before.ok) {
        unmeasuredCounts.set(before.reason, (unmeasuredCounts.get(before.reason) ?? 0) + 1)
        continue
      }
      const after = openingChainDecisionOf(section, nextChain, point, side, openingFieldContextOf(point, side, gameData, nextDecks))
      if (!after.ok) {
        unmeasuredCounts.set(after.reason, (unmeasuredCounts.get(after.reason) ?? 0) + 1)
        continue
      }
      sections[section].measured++
      if (before.value === after.value) continue
      sections[section].changed++
      if (samples.length < maxSamples) {
        samples.push(`${input.label ?? ""}${point.game}:seq${point.seq} ${section} ${readableOpeningDecision(before.value)} → ${readableOpeningDecision(after.value)}`)
      }
    }
  }
  const unmeasured = [...unmeasuredCounts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0))
  return { ...sections, samples, unmeasured }
}

/** 规范决策串的可读形态（回注文案用；`def:1305` → `1305`、`toss:1,2` → `toss [1,2]`） */
export function readableOpeningDecision(value: string): string {
  if (value === "engine-first") return "engine-first"
  if (value.startsWith("def:")) return value.slice("def:".length)
  for (const prefix of ["toss:", "reroll:"] as const) {
    if (value.startsWith(prefix)) {
      const body = value.slice(prefix.length)
      return `${prefix.slice(0, -1)} [${body}]`
    }
  }
  return value
}

/**
 * opening 回放读数的一行回注文案（`formatPatchVerification` / portfolio 路径共用，
 * 与 H9 的 `formatStaticLintLine` 同纪律：单一来源、两路径口径一致）。
 *
 * 口径：
 * - **语料里没有任何 opening 决策点且无剔除记录 ⇒ 返回 ""**（旧 run 目录 / 手工语料
 *   ⇒ 回注文案逐字节不变）；
 * - 逐节报 `changed/measured`（分母是可度量点数，**不是**语料点数）；
 * - 本节不可度量（measured = 0）时明写「not measurable」+ 原因（剔除行数 / 自检不符），
 *   **不得**读成「无变化」；
 * - 全部可度量点都无变化时落 **no-op** 一句（这是可核验的读数：修订后的 opening 在
 *   历史决策点上不做不同选择）；
 * - 变更样例逐行列出（≤ maxSamples，来自 diff）；纯英文（prompt 文案纪律）。
 */
export function formatOpeningReplayLine(diff: OpeningReplayDiff | undefined): string {
  if (diff === undefined) return ""
  const { chooseActive, mulligan, reroll } = diff
  const total = chooseActive.total + mulligan.total + reroll.total
  const dropped = chooseActive.dropped + mulligan.dropped + reroll.dropped
  if (total === 0 && dropped === 0) return ""
  const sectionText = (name: OpeningSectionName, r: OpeningSectionReading): string => {
    if (r.measured > 0) return `${name} ${r.changed}/${r.measured} changed`
    const droppedNote = r.dropped > 0 ? `${r.dropped} opening row(s) dropped without a state signature` : ""
    if (r.total > 0) return `${name} not measurable (0/${r.total} corpus points evaluable${droppedNote !== "" ? `; ${droppedNote}` : ""})`
    return `${name} not measurable (no evaluable corpus point${droppedNote !== "" ? `; ${droppedNote}` : ""})`
  }
  const parts = [
    sectionText("chooseActive", chooseActive),
    sectionText("mulligan", mulligan),
    sectionText("reroll", reroll),
  ]
  const scope = total > 0
    ? `${total} opening decision point(s) in corpus`
    : "no opening decision point in corpus"
  const measured = chooseActive.measured + mulligan.measured + reroll.measured
  const changed = chooseActive.changed + mulligan.changed + reroll.changed
  let line = `opening replay (${scope}): ${parts.join("; ")}`
  if (measured > 0 && changed === 0) {
    // 2026-10-27（路线级反思批）：no-op 的语义禁令必须与读数同处出现——它只说两棵树在
    // **已归档且可求值**的点上选择一致，不是原路线健康的证明、不是强度/路线正确性结果。
    line += " — no revised opening decision differs from the current tree on any evaluable historical opening decision point (no-op opening diff). This is a same-choice readout on the archived evaluable points only: it does NOT prove the current route is healthy, does NOT cover unarchived positions, is NOT a strength or route-correctness result, and must not be cited as route-audit evidence"
  }
  const notes: string[] = []
  if (reroll.measured === 0 && reroll.dropped > 0) {
    notes.push("reroll decisions are not evaluable from this corpus: the roll-time state is not in the state log (lean traces), so a reroll revision cannot be verified mechanically here")
  }
  if (diff.unmeasured.length > 0) {
    notes.push(`not evaluated: ${diff.unmeasured.map((u) => `${u.count} point(s) — ${u.reason}`).join("; ")}`)
  }
  if (notes.length > 0) line += `\n${notes.join("; ")}`
  if (diff.samples.length > 0) line += `\nopening decision changes: ${diff.samples.join("; ")}`
  return line
}


/** 断言目标集的归因来源（审计 F1 的增量键；旧产物无此键 ⇒ 读取按 "static"） */
export type PatchAttribution = "trace" | "static" | "mixed"

export interface PatchAssertion {
  opIndex: number
  op: "revise" | "remove"
  ruleRef: string
  /** 该规则的 blunder 目标点数（断言目标集；归因来源见 attribution） */
  targetPoints: number
  /** patch 后这些点仍由该规则首条命中（修订未改变命中面） */
  stillMatched: number
  /** patch 后落入 fallback（覆盖恶化信号） */
  nowFallback: number
  status: "fixed" | "partial" | "ineffective" | "no-target"
  note: string
  /**
   * （增量可选键，审计 F1）目标点集的归因来源：
   * - "trace"：按**执行期归因**选取（`ReplayPoint.traceRule` = trace 条目 matchedRule /
   *   eval matchedRule / `<fallback>` 哨兵）——"该点当时确实由这条规则作答"；
   * - "static"：该语料缺执行期归因（旧语料 / 条目无 matchedRule 且非 fallback）⇒ 回落
   *   静态回放的"首条 when 全真"归因（thenMiss 型规则会错位，note 注明局限）；
   * - "mixed"：目标点两种来源皆有（note 给计数）。
   * `targetPoints === 0` 时取该判定所依赖的来源：全部 blunder 点都有执行期归因 = "trace"
   * （no-target 可信），否则 "static"（no-target 只是"没看到"，见 note）。
   * 旧产物无此键 ⇒ 读取一律按 "static"（旧实现恒静态归因）。
   */
  attribution?: PatchAttribution
}

/** 执行期归因键的可用形态：非空字符串（含 `"<fallback>"` 哨兵）；缺失 = null */
function traceRefOf(point: ReplayPoint): string | null {
  return typeof point.traceRule === "string" && point.traceRule.length > 0 ? point.traceRule : null
}

/**
 * 逐 op 断言核心：对 revise/remove 的 ruleRef，取基线语料中该规则实际作答（执行期
 * 归因）的 blunder 点，检查 patch 后这些点是否仍由该规则首条命中。
 * 目标点集归因（审计 F1）：优先执行期归因（traceRule——执行期首条命中 = when 全真
 * **且** then 命中），只在缺失时回落静态首条 when 归因；来源进 `attribution`，静态
 * 回落时 note 标注局限（"宁漏不误判"：no-target 是漏判方向，不产生假 fixed）。
 * 注意：revise 若只修 then（thenMiss 类死规则），静态 when 回放无法确认修复——
 * status 会显示 ineffective，note 中已说明该局限。
 */
function verifyAssertionsCore(
  ops: Array<{ op: string; ruleRef?: string }>,
  corpus: ReplayCorpus,
  baseKeys: (string | null)[],
  nextKeys: (string | null)[],
  /**
   * 路径 A：被 `opp.estimate.*` 闸住的规则键（base ∪ next 的计划侧诊断）。
   * 命中时该 op 的 note 追加一句"本条断言不可度量"的显式说明（见下）；缺省/空集 ⇒
   * 输出与旧实现逐字节一致。
   */
  estimateGated?: ReadonlySet<string>,
  /** WP1：true ⇒ ruleRef 允许**分层意图键**（`general:intent:<id>:…`），否则该 op 会被跳过 */
  evolutionV3 = false,
): PatchAssertion[] {
  // 语料级归因可用性：blunder 点全部带执行期归因 ⇒ targetPoints=0 的判定可信
  const blunderPoints = corpus.points.filter((p) => p.blunder === true)
  const staticGapPoints = blunderPoints.filter((p) => traceRefOf(p) === null).length
  const noTargetAttribution: PatchAttribution = blunderPoints.length > 0 && staticGapPoints === 0 ? "trace" : "static"
  const out: PatchAssertion[] = []
  for (const [opIndex, op] of ops.entries()) {
    if ((op.op !== "revise" && op.op !== "remove") || !op.ruleRef) continue
    // 层定位：ruleRef 经 parseRuleKey 解析（单树 = 无前缀；portfolio = 带层前缀
    // general:… / single:<label>:…；V3 = 还可带意图前缀 general:intent:<id>:global:<p>）；
    // 不是合法规则键（fallback/add: 合成 ref）跳过
    if (!parseRuleKey(op.ruleRef, evolutionV3 ? { evolutionV3: true } : undefined) || op.ruleRef.startsWith("add:")) continue
    // 目标点集（审计 F1）：有执行期归因的点按执行期归因判归属——**不再**回看静态
    // baseKeys（否则 thenMiss 点会被错记到"when 为真但 then 未命中"的规则头上）；
    // 只有缺执行期归因的点才回落 baseKeys。
    const targets: Array<{ i: number; source: "trace" | "static" }> = []
    corpus.points.forEach((p, i) => {
      if (p.blunder !== true) return
      const ref = traceRefOf(p)
      if (ref !== null) {
        if (ref === op.ruleRef) targets.push({ i, source: "trace" })
        return
      }
      if (baseKeys[i] === op.ruleRef) targets.push({ i, source: "static" })
    })
    const traceTargets = targets.filter((t) => t.source === "trace").length
    const staticTargets = targets.length - traceTargets
    const attribution: PatchAttribution = targets.length === 0
      ? noTargetAttribution
      : staticTargets === 0
        ? "trace"
        : traceTargets === 0
          ? "static"
          : "mixed"
    const stillMatched = targets.filter(({ i }) => nextKeys[i] === op.ruleRef).length
    const nowFallback = targets.filter(({ i }) => nextKeys[i] === null).length
    const n = targets.length
    let status: PatchAssertion["status"]
    if (n === 0) status = "no-target"
    else if (stillMatched === n) status = "ineffective"
    else if (stillMatched === 0) status = nowFallback > 0 ? "partial" : "fixed"
    else status = "partial"
    const notes: string[] = []
    if (status === "ineffective" && n > 0) {
      notes.push(`${n} blunder points still satisfy every when condition — if the intent was to fix the then mapping (thenMiss), static replay cannot confirm it; re-run games to verify`)
    }
    if (nowFallback > 0) notes.push(`${nowFallback} points moved into fallback (a coverage hole; consider takeover rules)`)
    // 归因来源的口径注记（审计 F1）：静态回落 / 混合时必须在输出里显式标注局限，
    // no-target 在 trace 归因下才是"该规则当时确实没作答"（可信），否则只是"没看到"
    if (status === "no-target") {
      if (blunderPoints.length === 0) {
        notes.push("this corpus has no blunder points (no oracle column, or the oracle judged no mistake) — no-target carries no information here")
      } else if (attribution === "trace") {
        notes.push("attribution trace: no blunder point was answered by this rule at execution time (it was not merely shadowed by the static first-match read)")
      } else {
        notes.push(`attribution static fallback: ${staticGapPoints} of ${blunderPoints.length} blunder point(s) carry no execution-time blame, so "no-target" is conclusive only for the trace-attributed ones — re-run games to confirm`)
      }
    } else if (attribution === "mixed") {
      notes.push(`attribution mixed: ${traceTargets} target point(s) by execution-time blame + ${staticTargets} by static first-match fallback (the static ones can misattribute then-mapping rules)`)
    } else if (attribution === "static") {
      notes.push(`attribution static first-match fallback: ${staticTargets} target point(s) have no execution-time blame — a rule that only failed at the then mapping can be misread here; treat the status as low-confidence and re-run games to confirm`)
    }
    // 路径 A：该 op 的目标规则被 opp.estimate.* 闸住 ⇒ 本断言的 status 在其上不可度量
    // （静态回放读 estimate 字段恒 undefined，target/stillMatched 全是这条降级的产物）
    if (estimateGated?.has(op.ruleRef) === true) {
      notes.push("this rule is gated on opp.estimate.*: the in-game reveal-tracking state is not in the archived signatures, so static replay reads every opp.estimate.* field as undefined (always false) — this status only reflects that blind spot and says nothing about the rule's live behaviour; do not delete or tighten the rule on this reading alone")
    }
    out.push({
      opIndex,
      op: op.op as "revise" | "remove",
      ruleRef: op.ruleRef,
      targetPoints: n,
      stillMatched,
      nowFallback,
      status,
      note: notes.join("；"),
      attribution,
    })
  }
  return out
}

/**
 * 单树回放路径的逐 op 断言（旧签名——base/next 均按无层单树回放，ruleRef 无前缀；
 * 合成 ref 跳过）。目标点集按审计 F1 的执行期归因选取（见 verifyAssertionsCore）。
 */
export function verifyPatchAssertions(
  ops: Array<{ op: string; ruleRef?: string }>,
  corpus: ReplayCorpus,
  basePlan: AnyGamePlanV1V2,
  nextPlan: AnyGamePlanV1V2,
  gameData: GameData,
  opts?: { evolutionV3?: boolean },
): PatchAssertion[] {
  const evolutionV3 = opts?.evolutionV3 === true
  const v3 = evolutionV3 ? { evolutionV3: true as const } : {}
  const baseKeys = replayPointKeys(basePlan, corpus, gameData)
  const nextKeys = replayPointKeys(nextPlan, corpus, gameData)
  return verifyAssertionsCore(
    ops,
    corpus,
    baseKeys,
    nextKeys,
    estimateGatedSetOf({ general: basePlan, ...v3 }, { general: nextPlan, ...v3 }),
    evolutionV3,
  )
}

/** 路径 A：两棵树的被闸规则键并集（逐 op 断言的 note 用；空集 = 无 estimate 引用） */
function estimateGatedSetOf(base: ReplayChainInput, next: ReplayChainInput): ReadonlySet<string> {
  return new Set([...oppEstimateGatedRuleKeysOf(base), ...oppEstimateGatedRuleKeysOf(next)])
}

/** 组合链回放路径的逐 op 断言（base/next 可为 { general, single? }，键带层前缀） */
export function verifyChainPatchAssertions(
  ops: Array<{ op: string; ruleRef?: string }>,
  corpus: ReplayCorpus,
  baseInput: ReplayChainInput,
  nextInput: ReplayChainInput,
  gameData: GameData,
): PatchAssertion[] {
  const baseKeys = replayChainPointKeys(baseInput, corpus, gameData)
  const nextKeys = replayChainPointKeys(nextInput, corpus, gameData)
  // WP1：两个链输入任一开了 V3 就接受分层意图 ruleRef（同一份语料两臂应当同开关）
  const evolutionV3 = baseInput.evolutionV3 === true || nextInput.evolutionV3 === true
  return verifyAssertionsCore(ops, corpus, baseKeys, nextKeys, estimateGatedSetOf(baseInput, nextInput), evolutionV3)
}

/**
 * portfolio 上下文的逐 op 断言按组聚合的输入目标（ResolvedPortfolio / PatchPlanTarget 结构兼容）
 */
export interface PortfolioPlanTarget {
  general: AnyGamePlanV1V2
  singles: Array<{ label: string; plan: AnyGamePlanV1V2; mode?: "overlay" | "independent" }>
}

/**
 * 旧单树 opening diff 的兼容辅助。完整 portfolio 求值必须使用 portfolioChainInputOf
 * 并传给 OpeningDiffInput.baseChain/nextChain，不能只取 Single。
 */
export function openingLayerPlanOf(target: PortfolioPlanTarget, group: PortfolioReplayGroupInput): AnyGamePlanV1V2 {
  return portfolioChainInputOf(target, group).single?.plan ?? target.general
}


/** 按本组路由构造回放链输入（routing 优先取 trace 的 routing；无则用 singleLabel 提示；否则 general-only 层化链） */
export function portfolioChainInputOf(target: PortfolioPlanTarget, group: PortfolioReplayGroupInput): ReplayChainInput {
  const routing = group.corpus.routing ?? (group.singleLabel ? (`single:${group.singleLabel}` as const) : undefined)
  // WP1：group 的 evolutionV3 透传进链输入 ⇒ 所有经本函数取链的内部 helper 自动同源
  const v3 = group.evolutionV3 === true ? { evolutionV3: true as const } : {}
  if (routing !== undefined && routing.startsWith("single:")) {
    const label = routing.slice("single:".length)
    const single = target.singles.find((s) => s.label === label)
    if (single) {
      return {
        general: target.general,
        single: {
          plan: single.plan,
          label: single.label,
          ...(single.mode !== undefined && single.mode !== "overlay" ? { mode: single.mode } : {}),
        },
        layered: true,
        ...v3,
      }
    }
  }
  return { general: target.general, layered: true, ...v3 }
}

/**
 * portfolio 上下文逐 op 断言：每组按路由（组合链 / general-only 层化链）回放
 * base/next，跨组聚合目标点集合（同一条 general 规则在各组的 blunder 点全部计入；
 * single 层规则只在该 single 被路由的组里出现——键带层前缀天然归组）。
 */
export function verifyPortfolioPatchAssertions(
  ops: Array<{ op: string; ruleRef?: string }>,
  groups: PortfolioReplayGroupInput[],
  base: PortfolioPlanTarget,
  next: PortfolioPlanTarget,
  gameData: GameData,
): PatchAssertion[] {
  const baseKeysByGroup = new Map<string, (string | null)[]>()
  const nextKeysByGroup = new Map<string, (string | null)[]>()
  for (const group of groups) {
    baseKeysByGroup.set(group.label, replayChainPointKeys(portfolioChainInputOf(base, group), group.corpus, gameData))
    nextKeysByGroup.set(group.label, replayChainPointKeys(portfolioChainInputOf(next, group), group.corpus, gameData))
  }
  const out: PatchAssertion[] = []
  // WP1：组里任一开了 V3 就接受分层意图 ruleRef（层与意图两段前缀），否则该 op 被跳过
  const evolutionV3 = groups.some((g) => g.evolutionV3 === true)
  for (const [opIndex, op] of ops.entries()) {
    if ((op.op !== "revise" && op.op !== "remove") || !op.ruleRef) continue
    if (!parseRuleKey(op.ruleRef, evolutionV3 ? { evolutionV3: true } : undefined) || op.ruleRef.startsWith("add:")) continue
    let n = 0
    let stillMatched = 0
    let nowFallback = 0
    // 路径 A：各组的被闸规则键并集（base ∪ next；目标规则被 estimate 闸住时 note 显式说明）
    const estimateGatedRefs = new Set<string>()
    for (const group of groups) {
      for (const ref of estimateGatedSetOf(portfolioChainInputOf(base, group), portfolioChainInputOf(next, group))) estimateGatedRefs.add(ref)
    }
    for (const group of groups) {
      const baseKeys = baseKeysByGroup.get(group.label)!
      const nextKeys = nextKeysByGroup.get(group.label)!
      group.corpus.points.forEach((p, i) => {
        if (p.blunder !== true || baseKeys[i] !== op.ruleRef) return
        n++
        if (nextKeys[i] === op.ruleRef) stillMatched++
        if (nextKeys[i] === null) nowFallback++
      })
    }
    let status: PatchAssertion["status"]
    if (n === 0) status = "no-target"
    else if (stillMatched === n) status = "ineffective"
    else if (stillMatched === 0) status = nowFallback > 0 ? "partial" : "fixed"
    else status = "partial"
    const notes: string[] = []
    if (status === "ineffective") {
      notes.push(n > 0 ? `${n} blunder points still satisfy every when condition — if the intent was to fix the then mapping (thenMiss), static replay cannot confirm it; re-run games to verify` : "")
    }
    if (nowFallback > 0) notes.push(`${nowFallback} points moved into fallback (a coverage hole; consider takeover rules)`)
    // 路径 A：被 opp.estimate.* 闸住的目标规则——本条断言在其上不可度量（跨组同判据）
    if (estimateGatedRefs.has(op.ruleRef)) {
      notes.push("this rule is gated on opp.estimate.*: the in-game reveal-tracking state is not in the archived signatures, so static replay reads every opp.estimate.* field as undefined (always false) — this status only reflects that blind spot and says nothing about the rule's live behaviour; do not delete or tighten the rule on this reading alone")
    }
    out.push({
      opIndex,
      op: op.op as "revise" | "remove",
      ruleRef: op.ruleRef,
      targetPoints: n,
      stillMatched,
      nowFallback,
      status,
      note: notes.join("；"),
    })
  }
  return out
}

// ── 分层回放（G6，Phase 3a）─────────────────────────────────────────────

/** 分层 × 分组矩阵：一行 = 一个对手组（run 目录），一列 = 层化规则键 */
export interface PortfolioReplayGroup {
  label: string
  /** 本组路由（"single:<label>" | "general-only"） */
  routing: PortfolioRouting
  /** 本组回放结果（perRule 键带层前缀；形状与 replayPlan 一致，plan_simulate 可渲染） */
  replay: PlanReplayResult
  /** 本组语料（渲染矩阵摘要需 gameCount/hasEval；replayPortfolio 不填，调用方回填） */
  corpus?: ReplayCorpus
}

export interface PortfolioReplayResult {
  /** 组 label → 该组分层回放 */
  perGroup: Record<string, PortfolioReplayGroup>
  /** 组顺序（Record 键序不可靠，另存数组） */
  groupOrder: string[]
  /** 全部组总点数 / 总 fallback 数（横向汇总） */
  totalPoints: number
  totalFallback: number
}

/** replayPortfolio 的分组输入（singleLabel 为路由提示：trace 无 routing 元信息时的回退） */
export interface PortfolioReplayGroupInput {
  label: string
  corpus: ReplayCorpus
  /** 本组路由到的 single label（缺省 = general-only；trace 已带 routing 时以 trace 为准） */
  singleLabel?: string
  /**
   * **V3 显式 opt-in**（WP1；缺省 `false`）：本组回放链按 V3 口径构造——跨层防截胡 +
   * 分层意图键。由 `portfolioChainInputOf` 透传进 `ReplayChainInput.evolutionV3`，
   * 因此 `replayPortfolio` / `openingLayerPlanOf` / `verifyPortfolioPatchAssertions`
   * 等**全部经由该函数取链输入**的内部 helper 自动同源，无需逐个加参。
   *
   * ⚠️ 必须与产出该组 trace 的执行期开关同值（`PlanPlayerIOOptions.evolutionV3`）。
   */
  evolutionV3?: boolean
}

/**
 * portfolio 分层回放：每组按路由（有 single → 组合链；无 → general-only 层化链）
 * 对历史决策点静态回放，输出分层 × 分组矩阵。行 = 组 label，列 = 层化规则键
 * （值含首条命中 hits / 被遮蔽 shadowed，见 PlanReplayResult.perRule）。
 */
export function replayPortfolio(
  portfolio: PortfolioPlanTarget,
  groups: PortfolioReplayGroupInput[],
  gameData: GameData,
): PortfolioReplayResult {
  const perGroup: Record<string, PortfolioReplayGroup> = {}
  const groupOrder: string[] = []
  let totalPoints = 0
  let totalFallback = 0
  for (const group of groups) {
    const input = portfolioChainInputOf(portfolio, group)
    const routing: PortfolioRouting = group.corpus.routing
      ?? (group.singleLabel ? `single:${group.singleLabel}` : "general-only")
    const replay = replayChainPlan(input, group.corpus, gameData)
    perGroup[group.label] = { label: group.label, routing, replay }
    groupOrder.push(group.label)
    totalPoints += replay.totalPoints
    totalFallback += replay.fallbackPoints.length
  }
  return { perGroup, groupOrder, totalPoints, totalFallback }
}

// ── 报告格式化 ──────────────────────────────────────────────────────────

export const STATUS_LABELS: Record<PatchAssertion["status"], string> = {
  fixed: "effective (the blunder points are no longer matched by this rule)",
  partial: "partially effective",
  ineffective: "not effective (the when hit surface is unchanged)",
  // 审计 F1：no-target 的含义取决于归因来源（见 [attribution] 标注与 note）——
  // trace 归因下 = "该规则在 blunder 点从未作答"（可信）；静态回落时只是"没看到"
  "no-target": "no-target (no associated blunder points: under trace attribution the rule answered no blunder point at execution time; under a static fallback the blame key is unknown — read [attribution] and the note)",
}

/** lint 回注行的上限（H9）：超出部分只留 kind 计数，不再静默截断 */
export const STATIC_LINT_LINE_CAP = 20

/** lint finding 的最小形状（`fields-lint.ts` 的 PlanLintFinding 结构兼容；kind 可选） */
export interface StaticLintFindingLike {
  path: string
  message: string
  /** finding 类别（chain / contradiction / card-face / repetition / sequence / mesh） */
  kind?: string
}

/**
 * H9（2026-09-21）静态 lint 回注行渲染（`static lint: …`）——**单一来源**：
 * `formatPatchVerification`（本文件）与 `formatPortfolioPatchVerification`
 * （cli/reflect-portfolio.ts，portfolio 路径）必须用同一函数，避免两条路径口径漂移。
 *
 * 口径：
 * - **⑥ sequence 类排最前**（latch / 链失效最影响语义，预算不够时优先让模型看到），
 *   其余按原顺序稳定排列（不改同类内的相对次序）；
 * - 上限 {@link STATIC_LINT_LINE_CAP} 条（此前是静默 `slice(0, 6)`，模型看不到被砍掉
 *   的类别，会把"没提"读成"没问题"）；
 * - 超出部分追加 `…(+N more: <kind 计数>)`（计数按条数降序、同数按 kind 字典序，
 *   保证同输入恒同串）——被省略的 finding 类别与数量**显性化**。
 */
export function formatStaticLintLine(findings: readonly StaticLintFindingLike[]): string {
  if (findings.length === 0) return ""
  const ordered = [
    ...findings.filter((f) => f.kind === "sequence"),
    ...findings.filter((f) => f.kind !== "sequence"),
  ]
  const shown = ordered.slice(0, STATIC_LINT_LINE_CAP)
  const rest = ordered.slice(STATIC_LINT_LINE_CAP)
  const body = shown.map((f) => `${f.path} ${f.message}`).join("; ")
  if (rest.length === 0) return `static lint: ${body}`
  const counts = new Map<string, number>()
  for (const f of rest) {
    const kind = f.kind ?? "unknown"
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  const summary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([kind, n]) => `${kind} ${n}`)
    .join(", ")
  return `static lint: ${body}; …(+${rest.length} more: ${summary})`
}

/**
 * M10（2026-09-21）语料缺口提示行：回放语料少于真实 action 决策点时显性化，
 * 避免"点数变少"被读成"计划变好"。缺省（无诊断 / 无缺口）返回 ""。
 *
 * 波 2 增量：opening 语料的缺口（`diagnostics.opening` 有剔除记录时）追加一节——
 * 两账分开报（顶层 5 计数仍是 action-only 口径），且 opening 缺口按方法点名
 * （rerollDice 在 lean 模式下恒不可度量，见文件头）。
 */
export function formatCorpusGapNote(diagnostics: ReplayCorpusDiagnostics | undefined): string {
  if (diagnostics === undefined) return ""
  const { backfillMissed, droppedNoSignature, droppedUnparsable } = diagnostics
  const lines: string[] = []
  if (backfillMissed !== 0 || droppedNoSignature !== 0 || droppedUnparsable !== 0) {
    // 波 2 注记：括号内的回填账是**方法无关**的（backfillTraceSignatures 按 sigHash 过滤、
    // 不区分 action/opening），而 `droppedNoSignature` 是 **action-only** 计数——两账不混，
    // opening 的缺口另起一节（下方 opening corpus gap）。
    lines.push(`corpus gap: ${droppedNoSignature} action point(s) dropped for a missing state signature`
      + ` (signature backfill: ${backfillMissed} miss(es) of ${diagnostics.backfillAttempted} attempted, ${diagnostics.backfillRestored} restored — all decision points)`
      + (droppedUnparsable > 0 ? ` + ${droppedUnparsable} with an unparsable signature` : "")
      + " — the replay stats below cover fewer points than the games really had; do not read a smaller corpus as an improvement")
  }
  const opening = diagnostics.opening
  if (opening !== undefined) {
    const gap = (["chooseActive", "switchHands", "rerollDice"] as const)
      .map((m) => ({ m, n: opening.droppedNoSignature[m] + opening.droppedUnparsable[m] }))
      .filter(({ n }) => n > 0)
    if (gap.length > 0) {
      lines.push(`opening corpus gap: ${gap.map(({ m, n }) => `${m} ${n}`).join(", ")} opening row(s) dropped `
        + "(no state signature — lean traces do not carry the roll-time / mid-game state), so those opening decisions are not evaluable")
    }
  }
  return lines.join("\n")
}

/**
 * 路径 A：`opp.estimate.*` 恒假盲区的说明性诊断行（**英文**——回放报告经 prompt 回注，
 * 文案纪律同 formatCorpusGapNote / formatOpeningReplayLine）。无被闸规则 ⇒ 返回 ""
 * （旧产物文案逐字节不变）。
 *
 * 这一行必须落在**命中读数旁**：只报"某规则 0 命中"而不报"该读数在本通道不可度量"
 * 等于把静态回放的盲区伪装成证据（reflect 会据此删规则）。
 *
 * 调用方（三个渲染点，单一来源）：
 * - `formatPatchVerification`（patch 合并后的回注文本）；
 * - `formatMatrixSummary`（plan_simulate 模块内容）；
 * - `cli/reflect-portfolio.ts` 的 `formatPortfolioPatchVerification`（portfolio 路径）。
 */
export function formatOppEstimateGatedNote(rules: readonly string[] | undefined): string {
  if (rules === undefined || rules.length === 0) return ""
  return `opp.estimate.* gate: rule(s) ${rules.join(", ")} read opp.estimate.* — that field group is computed `
    + "from an in-game reveal-tracking state (which cards the opponent publicly played from hand), and that state "
    + "is NOT part of the archived state signature. Static replay therefore evaluates every opp.estimate.* field as "
    + "undefined (the condition is always false): the hit readings reported here are NOT measurable for these rules "
    + "(a rule whose when is never true does not even show up in the per-rule matrix) and do not represent their live "
    + "behaviour. A zero hit count here is NOT evidence of a dead rule — do not "
    + "delete or tighten such a rule on this reading alone; measure it by re-running games (the estimate IS available "
    + "at execution time when the opponent deck list is injected)."
}

/**
 * 若干回放结果的 `oppEstimateGatedRules` 并集（base / next，或 portfolio 的逐组结果）。
 * 顺序 = 首个出现顺序（base 先、next 后），去重；无任何被闸规则 ⇒ undefined。
 */
export function unionOppEstimateGatedRules(
  ...replays: ReadonlyArray<PlanReplayResult | undefined>
): string[] | undefined {
  const out = new Set<string>()
  for (const replay of replays) {
    for (const ref of replay?.corpusDiagnostics?.oppEstimateGatedRules ?? []) out.add(ref)
  }
  return out.size > 0 ? [...out] : undefined
}

export function formatPatchVerification(opts: {
  opsCount: number
  assertions: PatchAssertion[]
  base: PlanReplayResult
  next: PlanReplayResult
  /** H9：finding 带 `kind` 时 sequence 类优先、上限 20、超出给 kind 计数 */
  lintFindings?: ReadonlyArray<StaticLintFindingLike>
  maxTransitions?: number
  /**
   * 波 2：opening 命中面 diff（{@link openingReplayDiff} 的读数）。缺省 / 语料里没有
   * opening 决策点 ⇒ 不落行（旧产物文案逐字节不变）。
   */
  openingDiff?: OpeningReplayDiff
}): string {
  const lines: string[] = []
  const fb0 = (opts.base.fallbackRate * 100).toFixed(1)
  const fb1 = (opts.next.fallbackRate * 100).toFixed(1)
  lines.push(`static replay verification (corpus ${opts.base.totalPoints} points): fallback rate ${fb0}% → ${fb1}%`)
  // M10：语料缺口（回填失败 / 无签名被剔除）显性化；无缺口不落行（旧产物形状不变）
  const gapNote = formatCorpusGapNote(opts.base.corpusDiagnostics)
  if (gapNote !== "") lines.push(gapNote)
  const allRules = new Set([...Object.keys(opts.base.perRule), ...Object.keys(opts.next.perRule)])
  const deltas = [...allRules]
    .map((r) => ({ r, before: opts.base.perRule[r]?.hits ?? 0, after: opts.next.perRule[r]?.hits ?? 0 }))
    .filter((d) => d.before !== d.after)
    .sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before))
  if (deltas.length > 0) {
    lines.push(`hit-surface changes (rules whose hits changed, top 12): ${deltas.slice(0, 12).map((d) => `${d.r} ${d.before}→${d.after}`).join("; ")}`)
    // 命中点迁移样例
    const transitions: string[] = []
    const maxT = opts.maxTransitions ?? 8
    for (let i = 0; i < opts.base.pointKeys.length && transitions.length < maxT; i++) {
      if (opts.base.pointKeys[i] !== opts.next.pointKeys[i]) {
        transitions.push(`${opts.base.pointKeys[i] ?? "<fallback>"} → ${opts.next.pointKeys[i] ?? "<fallback>"}`)
      }
    }
    if (transitions.length > 0) lines.push(`hit transition samples: ${transitions.join("; ")}`)
  } else {
    lines.push("no rule hit-surface changed")
  }
  // 路径 A：opp.estimate.* 盲区（命中读数旁——base/next 两棵树声明的被闸规则并集；
  // 无引用 ⇒ 空串不落行，旧产物文案逐字节不变）
  const estimateNote = formatOppEstimateGatedNote(unionOppEstimateGatedRules(opts.base, opts.next))
  if (estimateNote !== "") lines.push(estimateNote)
  // 波 2：opening 命中面（与 hit-surface diff 同位、同一合并反馈通道）。
  // 语料里没有 opening 决策点 ⇒ "" ⇒ 不落行（旧 run 目录的回注文案逐字节不变）
  const openingLine = formatOpeningReplayLine(opts.openingDiff)
  if (openingLine !== "") lines.push(openingLine)
  if (opts.assertions.length > 0) {
    lines.push("per-op assertions:")
    for (const a of opts.assertions) {
      const target = a.targetPoints > 0 ? `${a.targetPoints} blunder points, of which ${a.stillMatched} are still matched by ${a.ruleRef} and ${a.nowFallback} moved into fallback` : "no associated blunder points"
      // 归因来源（审计 F1）显式上屏：trace = 执行期归因（可信），static/mixed = 含静态
      // 回落（thenMiss 型规则可能错位，note 给计数与局限）；旧产物缺键按 static 读
      const attribution = a.attribution ?? "static"
      lines.push(`- ops[${a.opIndex}] ${a.op} ${a.ruleRef}: ${STATUS_LABELS[a.status]} (${target}) [attribution: ${attribution}]${a.note ? `. ${a.note}` : ""}`)
    }
  }
  if (opts.lintFindings && opts.lintFindings.length > 0) {
    // H9：sequence 优先 + 上限 20 + 超出 kind 计数（渲染单一来源，portfolio 路径同用）
    lines.push(formatStaticLintLine(opts.lintFindings))
  }
  return lines.join("\n")
}

/** plan_simulate 模块的矩阵摘要（模块内容用，≤4000 字符由注册表统一截断） */
export function formatMatrixSummary(replay: PlanReplayResult, corpus: ReplayCorpus): string {
  const lines: string[] = []
  lines.push(`corpus: ${corpus.gameCount} games / ${replay.totalPoints} action decision points (static replay = a coverage upper bound; actionsTakenThisTurn, plan.flag.*/plan.turnFlag.* and the self.*ThisTurn action-history fields are all evaluated as 0/none/false — for rules gated on those fields the hit counts below are a LOWER bound)`)
  // 波 2：opening 语料另计（不进上行的 action 命中矩阵；口径见 openingReplayDiff）
  const opening = corpus.openingPoints ?? []
  if (opening.length > 0) {
    const byMethod = new Map<string, number>()
    for (const p of opening) byMethod.set(p.method ?? "action", (byMethod.get(p.method ?? "action") ?? 0) + 1)
    lines.push(`opening decision points in corpus: ${opening.length} (${["chooseActive", "switchHands", "rerollDice"].map((m) => `${m} ${byMethod.get(m) ?? 0}`).join(", ")}) — evaluated separately by the opening hit-surface diff, not by the rule hit matrix`)
  }
  // M10：语料缺口显性化（缺省无缺口不落行，旧产物文案逐字节不变）
  const gapNote = formatCorpusGapNote(replay.corpusDiagnostics ?? corpus.diagnostics)
  if (gapNote !== "") lines.push(gapNote)
  // 方案 B P1：脚本不评估的显式注记（仅树声明了脚本时落行，旧产物文案逐字节不变；
  // 与 selectCard 的"不收进语料"同型处置——口径可见、不静默，§5.4）
  // B8：座位字段在静态回放上不可求值（归档没有回合开始快照）——列出受影响的规则键。
  // 这些规则的零匹配**不得**读成「规则无效」，所以显式落行（口径见 seat-fields 契约）。
  const seatKeys = replay.seatFieldsNotEvaluable ?? []
  if (seatKeys.length > 0) {
    lines.push("seat fields: " + String(seatKeys.length)
      + " rule(s) reference self.firstMoverThisRound — static replay injects no round-start snapshot, so their atomic conditions read false (not-evaluable, NOT zero-match evidence): "
      + seatKeys.join(", "))
  }
  const candKeys = replay.candExistsFieldsNotEvaluable ?? []
  if (candKeys.length > 0) {
    lines.push("cand.exists fields: " + String(candKeys.length)
      + " rule(s) reference cand.exists.* — static replay injects no publicCandidates (not-evaluable, NOT zero-match evidence): "
      + candKeys.join(", "))
  }
  if (replay.scriptNotEvaluated === true) {
    lines.push("script: this tree declares intent script steps — static replay does NOT evaluate scripts (the cursor needs then-candidate matching, which is engine-side); script step keys (intent:<id>:script:<k>) are excluded from the declared rule-key set, so they never appear in this matrix")
  }
  const sorted = Object.entries(replay.perRule).sort((a, b) => b[1].hits - a[1].hits)
  lines.push(`rule hits (first match / shadowed): ${sorted.slice(0, 30).map(([k, v]) => `${k} ${v.hits}/${v.shadowed}`).join("; ")}${sorted.length > 30 ? ` (${sorted.length - 30} more)` : ""}`)
  // 路径 A：opp.estimate.* 盲区（紧贴命中读数；无被闸规则 ⇒ 不落行）。
  // 诊断取数与上方 gapNote 同源：`replay.corpusDiagnostics ?? corpus.diagnostics`
  // （手工构造的语料可能没带诊断 ⇒ 两处都缺 ⇒ 不落行，旧产物文案逐字节不变）
  const estimateNote = formatOppEstimateGatedNote(
    (replay.corpusDiagnostics ?? corpus.diagnostics)?.oppEstimateGatedRules,
  )
  if (estimateNote !== "") lines.push(estimateNote)
  lines.push(`fallback: ${replay.fallbackPoints.length} points (${(replay.fallbackRate * 100).toFixed(1)}%)`)
  if (replay.fallbackPoints.length > 0) {
    if (corpus.hasEval) {
      const fbBlunder = replay.fallbackPoints.filter((p) => p.blunder).length
      lines.push(`fallback points (top 10; ✗ = the oracle judged it a mistake): ${replay.fallbackPoints.slice(0, 10).map((p) => `${p.game}:seq${p.seq} r${p.round}${p.blunder ? "✗" : ""}`).join("; ")}${replay.fallbackPoints.length > 10 ? "…" : ""}`)
      lines.push(`fallback points the oracle judged a mistake: ${fbBlunder}`)
    } else {
      lines.push(`fallback points (top 10): ${replay.fallbackPoints.slice(0, 10).map((p) => `${p.game}:seq${p.seq} r${p.round}`).join("; ")}${replay.fallbackPoints.length > 10 ? "…" : ""}`)
    }
  }
  return lines.join("\n")
}
