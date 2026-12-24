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
 * plan-patch — 反思修订的受限补丁协议（2026-08-29 分析的迭代动力学对策）。
 *
 * 动机：round25 数据显示全量重写式反思每轮仅保留 6–22/37–40 条规则，上轮已验证
 * 的规则被连带破坏（r4→r5 blunder 回弹 +14pp）。本协议把修订表达从"重写整棵树"
 * 收窄为"对当前决策树的受限 ops"，由 harness 在服务端合并：
 *
 * 授权边界（硬约束，全部在本模块强制）：
 * 1. ops 只作用于调用方传入的**当前轮次指定决策树**（plan:reflect --plan 载入的
 *    那一份的后代）——ops 是纯数据，不含任何文件路径，无法触及其他计划文件；
 * 2. `context` / `author` / `planId` / `parentPlanId` / `createdAt` 等系统字段不在 op 的
 *    可表达范围内，LLM 结构上无法越界修改；**`opening` 自 2026-09-21 起解冻**——
 *    `revise_opening` 可整节替换 chooseActive / mulligan / reroll（B 线实验：让 patch
 *    通道能表达开局路线级反事实），替换结果过与全量稿**同一份** validateGamePlan +
 *    lintPlan（在 reflect 的 finalizeMerged 里）；**顶层 `budget` / `values` 段自
 *    2026-10-11 起同样解冻**（`revise_budget` / `revise_values`——强度修订 = 改顶层段，
 *    此前没有可挂 `plan.winRate` claim 的 op，见文件头「顶层段 op」段）；**P1-4 的
 *    `roles` 段同通道**（`revise_roles` 整段替换 / `null` 删段，合并后过同一份
 *    validateGamePlan + lintPlan）；
 * 3. ruleRef 是封闭集合：revise/remove 的目标必须存在于当前树（错误整批拒绝，
 *    不做部分应用）；add 的位置引用同理；
 * 4. 单条命令 ops 数量有上限（默认 8），未触及的规则默认 keep。
 *
 * **原子提交（P1-7，`atomicSet`）**：一次命令提交**整组 ops** 与声明合并后的内容寻址
 * planId（可选带受测候选的整包绑定 `candidatePlan`）；服务端合并并经与全量稿同一份
 * finalize 收尾后按 `computePlanId` 重算，与声明不符 ⇒ **整组拒绝、工作树不动**；
 * `candidatePlan.parentPlanId` 还必须等于被替换计划的 planId（父代不同 = 不同包）。
 * 相符才推进并写内容寻址的 `patchSetId`（`atomicPatchSetIdOf`）。普通 patch（不带该键）
 * 仍可按 --max-patch-ops 分多次提交，旧输入逐字节不变；原子提交的 op 上限另算
 * （`MAX_ATOMIC_SET_OPS`），因为「整组一次落地」本身就是它要保证的语义。
 *
 * 两层组合模式（Phase 3a，G5-3）：applyPlanPatch 目标可为一棵单树
 * （`GamePlanV1`，旧行为零变化）或一个 portfolio 目标（`PatchPlanTarget`，
 * general + singles 分层树）。portfolio 目标下：
 * - revise/remove 的 ruleRef **必须带层前缀**（`general:…` / `single:<label>:…`），
 *   无前缀 → 该 op 报错；层内键必须存在于对应层树（collectRuleKeys 按层展开）；
 * - add / set_fallback 增可选 `layer` 键（`"general"` 或 `"single:<label>"`），
 *   portfolio 目标下缺省 → 报错；层定位先于 scope/position（fallback 按层归属，D2）；
 * - 被触及的每层树收尾只重算 planId。**本模块不写任何谱系字段**：`parentPlanId` 指
 *   「上一代**已发布**计划」、`derivedFromPlanId` 指「定稿前的直接工作树」，二者都只有
 *   知道发布根的**定稿方**能写（reflect 的 `finalizeMerged` → plan-lineage.ts；author /
 *   compose 首代 → applyFirstGenerationLineage）。中间合并树不冒充谱系。
 *   未触及的层树原样保留（不重算、不写谱系）。
 *   auto-repair/校验由调用方（reflect）负责，本模块不做。
 * opening 的可表达范围（2026-09-21 B 线，`revise_opening`）：三节**整节替换**，不做条目内
 * 部分应用（`entries: null` = 清空该节）；`opening:0` 作为 ruleRef 仍不是 revise/remove 的
 * 目标（三节无 priority、按数组序求值，见 parseRuleRef 与报错指引）。
 *
 * **顶层段 op（2026-10-11 修复批②：强度修订 = 改顶层段）**：`revise_budget` / `revise_values`
 * 把同一形制（整段替换 + `null` 清空 + 合并后过同一份 validateGamePlan/lintPlan）扩到
 * **计划级顶层段**（`budget` / `values`）。
 *
 * 动机（`output/l1-integration-battles-20261010/OBSERVATIONS.md` §2/§10）：最有价值的修订
 * 场景——"删掉/调松顶层 `budget` 配额"——此前**没有任何 op 能表达**，而 `falsifiableClaim`
 * 的求值入口只读 op（`run-plan-reflect.ts` 的 `evaluateMeshClaims(appliedOps…)`），
 * 结果指标族（`plan.winRate` / `plan.avgRounds`）因此结构上无处可挂：模型实测在 reasoning
 * 里已写下 `plan.winRate >= 3`，最后判定"6 个 op 里没有一个是强度变更（删 budget 无法用 op
 * 表达）"故 27 条 claim 全省略、`resultClaims` 键从未产生。本批给强度变更一个**可挂 claim 的
 * op**，顶层段修订与规则修订同通道（同一 validate/lint/回放核验/claim 求值链路）。
 *
 * **锚点反馈（2026-11-11 t1 修复批：ruleRef / 插入锚点以当前工作树校验）**：
 * 闭集检查一直都在，缺的是**被拒绝时给什么**。真实现场（`output/decision-value-
 * counterfactual-20261110` 的 treatment 第 2 次重跑，ds-d4 第 3 轮）：模型写
 * `{"op":"add","layer":"general","position":{"after":"general:47"}}` —— `general:47` 少了
 * `global:` 段，服务端只回 `ops[5].position.after has an invalid ruleRef: general:47`，
 * 模型无从知道正确形态是 `general:global:47`、更无从知道 47 上是哪条规则；同一条命令的
 * `general:49` 同理。该轮被整批拒绝、白烧一轮（`patchRejected`），四次 treatment 全部
 * `turn_cap_draft`。本批给 parse/apply 两侧的**失效锚点**统一加一层诊断：
 * - 取数 = `patchAnchorIndexOf(当前 general/single 工作树)` 建的**有效引用索引**
 *   （键 + 层归属 + 该规则的 `then` 动作/卡/技能/tag）；reflect 在每条命令解析前重建，
 *   故每次成功 patch 之后用的都是新树（新增/删除规则后的键漂移自动反映）。
 * - 诊断内容：形态事实（缺 scope 段 / 缺 priority / 裸 priority）、同链 priority 清单、
 *   最近锚点（含动作/卡）、phaseId 闭集、跨层同 priority 命中、层闭集。
 * - **只诊断、不改写**：不替模型挑规则、不自动补层前缀、不自动 final；候选不唯一
 *   （多条等距 / 层归属不明 / 意图层跨层）时只列候选并写明 harness 不猜。
 * - **开关面**：索引由调用方传入（`cli/run-plan-reflect.ts` 的
 *   `--decision-value-adoption on`，即 treatment 臂）。缺省 `undefined` ⇒ 全部错误文案
 *   逐字节等于旧实现（control 臂零变化），轮次与 patch 原子性均不变。
 *
 * **复合编辑 op（Phase 2，时间分桶遥测方案：`split_rule` / `demote_to_intent`）**：
 * - `split_rule`：把 `ruleRef` 指向的规则由 ≥2 条 `children` **原位替换**（每条独立
 *   priority/when/then，`reason` 缺省继承 op.reason；允许 sets/setsTurn/insertBefore 等
 *   DecisionRule 合法字段）。目标不存在、children 不足 2 条、子优先级彼此撞号或与同链
 *   其它规则撞号、intent 局部子规则带 insertBefore 一律整批拒绝；配额只计 1 个 op。
 * - `demote_to_intent`：把顶层全局 `rules[]` 规则迁移（缺省）或复制（`copy: true`）到
 *   一个或多个 `intents[].rules[]`；仅 GamePlanV2 且所有目标意图存在；可给 priority
 *   覆盖与额外 when（与原 when 合取追加）；目标 intent 内 priority 撞号显式拒绝。
 * - 两个 op 的 verdict 仍是一条 op 一条 verdict（`ruleRef` = 目标键），另在 `op` /
 *   `targetRef` / `producedRefs` 里记录 op 名、目标与产出键（PatchVerdict 的**增量可选**
 *   字段，旧 op 的 verdict 逐字节不变）；`appliedOps` 原样保留整个 op（不展开子规则）。
 *   目标在 portfolio 下的层定位与 revise/remove 相同：ruleRef 自带 `general:` /
 *   `single:<label>:` 前缀。
 */

import type {
  ActionSpecV1,
  DecisionRuleV1,
  GamePlanV1,
  DefeatChooseActiveRuleV1,
  HandPolicyV1,
  LocalSearchV1,
  PlanBudgetEntryV1,
  PlanFallbackPolicyKind,
  PlanValuesV1,
  ThenFallbackOptionV1,
  WhenConditionV1,
} from "./game-plan-v1.js"
import type { GamePlanV2, IntentKindV2, PlanIntentV2 } from "./game-plan-v2.js"
import { PLAN_FLAG_NAME_RE } from "./fields.js"
import { collectRuleKeys, formatRuleKey, intentLocalRulesOf, parseRuleKey, parsedIntentIdOf, parsedLayerOf, type RuleKeyParts } from "./rule-key.js"
import { V4_STAGE_CLASSES } from "./v4-stage-gate.js"
import { deriveV4RunConfigFromLayers, type V4PlanFeature } from "./evolution/v4-behavior-id.js"
import { INSERT_BEFORE_RE } from "./rule-chain.js"
import { computePlanId, intentStructuralIssues, normalizePlanNumericFields, stableStringify } from "./validate.js"
import { createHash } from "node:crypto"

const FALLBACK_POLICIES: ReadonlySet<string> = new Set(["baseline", "conservative", "declare_end"])

/** add 的插入位置："start"/"end" 或相对某条现有规则 */
export type PatchPosition = "start" | "end" | { before: string } | { after: string }

/** add_intent 的插入位置（意图数组顺序无语义，位置仅供人读/落盘稳定；缺省 "end"） */
export type PatchIntentPosition = "start" | "end" | { afterIntentRef: string }

/**
 * 意图层视图：patch 层类型签名沿用 `GamePlanV1`（portfolio / 单树全部路径不变），
 * 但 V2 树在运行时带 `intents` 键——本视图是**唯一**的读写入口（不散落 as any）。
 */
type PlanTreeView = GamePlanV1 & { intents?: PlanIntentV2[] }

/**
 * 计划树上的意图数组（**读路径**）：V1 树 / 缺省 `intents` ⇒ 返回空数组的**新实例**。
 * **不落写** `view.intents = []`——预检会拿调用方的**当前树**做意图存在性查询，落写会污染
 * 调用方对象（被拒收的命令也会给计划凭空加键），并因此改变后续 planId（`intents` 参与
 * 内容寻址）。写路径一律走 `intentsOfMutable`，且只在 `out`/clone 上调用。
 */
function intentsOf(plan: GamePlanV1): PlanIntentV2[] {
  const view = plan as PlanTreeView
  return Array.isArray(view.intents) ? view.intents : []
}

/** 计划树上的意图数组（**写路径**，只在 clone/out 上调用）：缺省时显式落写空数组 */
function intentsOfMutable(plan: GamePlanV1): PlanIntentV2[] {
  const view = plan as PlanTreeView
  if (!Array.isArray(view.intents)) view.intents = []
  return view.intents
}

/** 意图是否存在 */
function findIntent(plan: GamePlanV1, intentId: string): PlanIntentV2 | undefined {
  return intentsOf(plan).find((i) => i.id === intentId)
}

/** 计划是否是 V2 树（判别键 = 运行时 version 字段） */
function isV2Tree(plan: GamePlanV1): boolean {
  return (plan as { version?: unknown }).version === "GamePlanV2"
}

/** 意图层 op 的四个分支（H4 门控集合；类型谓词保证 portfolio 预检的穷尽检查仍成立） */
type IntentLayerOp = Extract<PlanPatchOp, { op: "revise_intent" | "add_intent" | "remove_intent" | "revise_edge" | "revise_script" }>

/** 意图层 op 判定（类型谓词；P2 起含 revise_script） */
function isIntentLayerOp(op: PlanPatchOp): op is IntentLayerOp {
  return op.op === "revise_intent" || op.op === "add_intent" || op.op === "remove_intent"
    || op.op === "revise_edge" || op.op === "revise_script"
}

/**
 * 意图层版本门控（H4）：四个意图 op 与意图层 ruleRef（`intent:<id>:global:<p>`）只对
 * GamePlanV2 树成立。V1 树即便被塞入 `intents` 键，`validateGamePlan` 也会按版本判别
 * 整块跳过意图校验（validate.ts 的 isV2），而执行侧只看 `intents.length > 0`
 * （plan-player-io.ts 的 hasIntentLayer）——即 V1 树上的意图层是「不过校验但真的参与
 * 决策」。因此统一在合并前拒收。返回错误文案；通过返回 null。
 */
function intentLayerGate(plan: GamePlanV1, where: string): string | null {
  if (isV2Tree(plan)) return null
  return `${where}: intent ops require a GamePlanV2 tree (this plan is version ${String((plan as { version?: unknown }).version)}; a V1 tree skips all intent validation, so intent-layer surgery is refused — edit it with a full draft/final instead)`
}

/** 层定位（与 rule-key.ts 的 ParsedRuleKey.layer 同形；"general" 或 "single:<label>"） */
export type PatchLayerSpec = { kind: "general" } | { kind: "single"; label: string }

/**
 * `opening` 三节（`revise_opening` 的封闭目标集合；顺序 = game-plan-v1.ts 的声明序）。
 * 三节均为「无 priority、按数组序求值」的决策段落，故 op 用 `section` 定位而非 ruleRef。
 */
export type PatchOpeningSection = "chooseActive" | "mulligan" | "reroll"

/** opening 三节合法值（parse 层封闭集合校验；与 PatchOpeningSection 同步维护） */
const OPENING_SECTIONS: ReadonlySet<string> = new Set(["chooseActive", "mulligan", "reroll"])

/**
 * 顶层段 op 的 patch 目标（`revise_budget` / `revise_values` / `revise_roles`）：
 * 段名即 verdict 归因键（`budget` / `values` / `roles`；portfolio 下带层前缀）。
 */
export type PatchTopLevelSection = "budget" | "values" | "roles" | "handPolicy" | "onDefeatChooseActive" | "localSearch"

/** 修订 op 的公共字段 */
interface PatchOpBase {
  /** 人类可读理由（合成 verdicts 的 justification；审计链） */
  reason: string
  /** 可证伪声明（可选；非空时消融管线 plan:ablate 可验证） */
  falsifiableClaim?: string | null
}

/**
 * `split_rule` 的子规则：`DecisionRuleV1` 的合法字段（`reason` 省略时由 apply 继承
 * op.reason）。不向 DecisionRule 写任何 split 专有元数据——审计只在 PatchVerdict 侧。
 */
export interface PatchRuleChild {
  priority: number
  when?: WhenConditionV1[]
  then: ActionSpecV1
  thenFallbacks?: ThenFallbackOptionV1[]
  reason?: string
  sets?: string[]
  setsTurn?: string[]
  insertBefore?: string
}

export type PlanPatchOp =
  | ({ op: "revise"; ruleRef: string; when?: WhenConditionV1[]; then?: ActionSpecV1; thenFallbacks?: ThenFallbackOptionV1[] | null; insertBefore?: string | null; sets?: null; setsTurn?: null } & PatchOpBase)
  | ({ op: "remove"; ruleRef: string } & PatchOpBase)
  // ── Phase 2 复合编辑 op（时间分桶遥测方案）──
  | ({
      op: "split_rule"
      /** 目标规则键（单树 global:<p> / phase:<id>:<p> / intent:<id>:global:<p>；portfolio 带层前缀） */
      ruleRef: string
      /** ≥2 条子规则：各独立 priority/when/then；reason 缺省继承 op.reason */
      children: PatchRuleChild[]
    } & PatchOpBase)
  | ({
      op: "demote_to_intent"
      /** 目标全局规则键（只接受 rules[] 的 global 作用域；portfolio 带层前缀） */
      ruleRef: string
      /** 目标意图 id 列表（≥1；与 intentRef 二选一） */
      intentRefs?: string[]
      /** 单目标别名（等价于 intentRefs:[intentRef]） */
      intentRef?: string
      /** true = 复制（全局规则保留）；缺省 false = 迁移 */
      copy?: boolean
      /** 下沉后规则 priority 覆盖（缺省沿用原 priority）；目标 intent 内不得撞号 */
      priority?: number
      /** 额外 when（与原 when 合取追加） */
      when?: WhenConditionV1[]
    } & PatchOpBase)
  | ({
      op: "add"
      /** "global"（默认）或已存在的 phaseId；`intentRef` 给定时只能是 "global"（意图内单作用域） */
      scope?: string
      /**
       * 意图内局部规则的目标（P3，§7.2）：`intentRef: "setup_332006"` = 追加/定位到该意图的
       * `rules`（意图内只有单一作用域，故 `scope` 无意义——给了非 "global" 值即报错）。
       * 与 `layer` 正交：portfolio 目标下仍需层前缀定位（见文件头「层 × 意图」说明）。
       */
      intentRef?: string
      /**
       * 层定位（Phase 3a，portfolio 目标）：`"general"` 或 `"single:<label>"`。
       * portfolio 目标下必填（缺省 → 报错）；单树目标下缺省照旧（提供了反而报错）。
       * 层定位先于 scope/position 解析。
       */
      layer?: string
      position?: PatchPosition
      when?: WhenConditionV1[]
      then: ActionSpecV1
      thenFallbacks?: ThenFallbackOptionV1[]
      insertBefore?: string
    } & PatchOpBase)
  | ({
      op: "set_fallback"
      policy: string
      /** 层定位（D2 fallback 按层归属）；同 add.layer 的缺省/必填规则 */
      layer?: string
    } & PatchOpBase)
  // ── opening 解冻（2026-09-21 B 线：patch 通道可表达开局路线级反事实）──
  | ({
      op: "revise_opening"
      /**
       * 目标节（封闭集合）：`chooseActive`（开局出战角色，路线级反事实的首要表达目标）/
       * `mulligan`（起手换牌）/ `reroll`（重掷保留）。
       */
      section: PatchOpeningSection
      /** 层定位（portfolio 目标必填；单树目标提供即报错）；同 add / set_fallback 纪律 */
      layer?: string
      /**
       * **整节替换**：该节的新条目数组（`null` = 清空该节）。不做条目内部分应用——
       * 未列出的旧条目即被删除（与 revise_intent 的整字段替换同纪律）；条目字段的
       * 合法性（牌表存在性 / cardTag 词表 / keepElements 词表 / when 白名单）由合并后的
       * validateGamePlan 与 lintPlan 统一裁定，不在本模块重复实现。
       */
      entries: unknown[] | null
    } & PatchOpBase)
  // ── 顶层段 op（2026-10-11 修复批②：强度修订 = 改顶层段，claim 才有挂点）──
  | ({
      op: "revise_budget"
      /** 层定位（portfolio 目标必填；单树目标提供即报错）；同 add / set_fallback / revise_opening 纪律 */
      layer?: string
      /**
       * **整段替换** `budget.perTurn`：该段的完整新条目数组（`{when, diceMax}` 表，见
       * plan-schema-spec 的 `budget` 段）；`null` = **删除整个 `budget` 段**（计划退回
       * 「无配额」语义——执行期行为与从未声明 budget 逐字节一致）。
       *
       * 只做段级替换、不做条目内部分应用（与 revise_opening / revise_script 同纪律）：
       * 未列出的旧条目即被删除。空数组 `[]` **不是**合法形态（`budget.perTurn` 非空是
       * schema 硬约束 ⇒ parse 层直接指向 `null`，不再让模型吃一条 validate 打回）；
       * 条目字段（非空 `when` / 正整数 `diceMax` / 键闭集）由**合并后的** validateGamePlan
       * 与 lintPlan 统一裁定，不在本模块重复实现。
       */
      perTurn: unknown[] | null
    } & PatchOpBase)
  | ({
      op: "revise_values"
      /** 层定位；同 revise_budget */
      layer?: string
      /**
       * **整表替换** `values`（声明式价值表）：完整的新表（`"defId:<id>"` / `"tag:<tag>"`
       * → `{value, perDie?}`）；`null` = 删除 `values` 段。键语法 / 数值域由合并后的
       * validateGamePlan 裁定（本模块只判顶层形状）。
       */
      values: Record<string, unknown> | null
    } & PatchOpBase)
  | ({
      op: "revise_roles"
      /** 层定位；同 revise_budget */
      layer?: string
      /**
       * **整段替换** `roles`（P1-4 角色职责段）：完整的新段（`opening` / `carry` /
       * `equipment` / `switchTriggers` / `skillChain`，形状见 plan-schema-spec 与
       * field_reference）；`null` = 删除 `roles` 段（计划退回"无职责声明"，所有 roles
       * 检查跳过、planId 只随删除后的内容变化）。
       *
       * 只做段级替换、不做条目内部分应用（与 revise_opening / revise_budget 同纪律）；
       * 条目字段合法性（角色/卡牌存在性、target 属于 carry、技能归属、when 白名单）由
       * **合并后的** validateGamePlan 与 lintPlan 统一裁定，不在本模块重复实现。
       */
      roles: Record<string, unknown> | null
    } & PatchOpBase)
  | ({ op: "revise_hand_policy"; layer?: string; handPolicy: HandPolicyV1 | null } & PatchOpBase)
  | ({ op: "revise_on_defeat_choose_active"; layer?: string; entries: DefeatChooseActiveRuleV1[] | null } & PatchOpBase)
  | ({ op: "revise_local_search"; layer?: string; localSearch: LocalSearchV1 | null } & PatchOpBase)
  // ── P3 意图层 op（§7.2；全部在 `intents` 键上工作，V1 树一律拒绝）──
  | ({
      op: "revise_intent"
      /** 目标意图 id（单树可省 layer；portfolio 必填 layer） */
      intentRef: string
      layer?: string
      /** 整字段替换：给谁换谁，其余保持原值；`null` = 删除该可选键（不做字段内部分应用） */
      kind?: IntentKindV2 | null
      label?: string | null
      entry_when?: WhenConditionV1[] | null
      entry_priority?: number
      horizon?: { min?: number; max?: number } | null
      success_when?: WhenConditionV1[] | null
      fail_when?: WhenConditionV1[] | null
      interrupt_when?: WhenConditionV1[] | null
      phaseClass?: PlanIntentV2["phaseClass"] | null
      handPolicy?: HandPolicyV1 | null
      allowEarlyEndForInitiative?: boolean | null
    } & PatchOpBase)
  | ({
      op: "add_intent"
      layer?: string
      /** 缺省 "end"；意图数组顺序无语义（§3.2），位置只影响落盘/人读顺序 */
      position?: PatchIntentPosition
      /** 新意图整段（id 必须显式给出；entry_priority 由 op 显式给出，不参与定位） */
      intent: PlanIntentV2
    } & PatchOpBase)
  | ({
      op: "remove_intent"
      intentRef: string
      layer?: string
      /**
       * 入边处理：`"remove"` = 连同指向它的入边一起删；缺省/`"keep"` 时**若存在入边即拒收**
       * （否则会留下悬空 `to` = 破坏闭合性 #2）。无出/入边时该键可省。
       */
      inEdges?: "remove" | "keep"
    } & PatchOpBase)
  | ({
      op: "revise_script"
      /**
       * 目标意图 id（单树可省 `layer`；portfolio 必填 `layer` —— 与 revise_intent 同纪律）。
       * 与 `ruleRef` **二选一**（都给/都不给 = 拒收）。
       */
      intentRef?: string
      /**
       * 另一种寻址（P2）：脚本步的归因键 `intent:<id>:script:<k>`（= trace/`perRuleHits`
       * 里看得见的证据键）。**只在本 op 的上下文接受**（`parseRuleRef` 的显式加宽；
       * revise/remove 等其它 patch 路径对 script 键保持 fail closed）；定位纪律同
       * revise_edge：键必须命中**当前树**里已声明的脚本步（k < steps.length）。
       */
      ruleRef?: string
      layer?: string
      /**
       * **整字段替换**该意图的 `script`（`steps` + `after_exhausted` 一起换；不做字段内
       * 部分应用——与 revise_intent / revise_opening 同纪律）；`null` = 删除该键。
       * `steps` / 策略值 / checkpoint 的合法性由**合并后的** validateGamePlan 统一裁定
       * （本模块只判顶层形状）。
       */
      script: unknown | null
    } & PatchOpBase)
  | ({
      op: "revise_edge"
      layer?: string
      /** 源意图 id */
      from: string
      /** 边的**定位键**（必须精确命中一条已声明边：同源 + to + priority） */
      edge: { to: string; priority: number }
      /** 可选的新值（至少给一个；identity 变化后同命令后续 op 按新键解析） */
      condition?: WhenConditionV1[]
      to?: string
      priority?: number
    } & PatchOpBase)

/** 原子提交声明的 planId 形态（与 `computePlanId` 同源：12 位小写 hex） */
export const PATCH_ATOMIC_PLAN_ID_RE = /^[0-9a-f]{12}$/

/** 原子提交里整包 hash 的形态（sha256 小写 hex；与 `--candidate-plan` 的 `frozenPlan.sha256` 同口径） */
export const PATCH_ATOMIC_SHA256_RE = /^[0-9a-f]{64}$/

/**
 * 一次原子提交允许的 op 上限。
 *
 * 普通 patch 仍按 `--max-patch-ops`（默认 8）逐命令限流；`atomicSet` 的语义是**整组一次
 * 提交**（复合包必须一次落地，否则不满足「无部分应用」），因此只受这个独立上限约束。
 * 上限只防无界载荷，不表达任何判定放宽：合并结果仍过同一份 validate / lint。
 */
export const MAX_ATOMIC_SET_OPS = 128

/**
 * 原子提交里**受测候选整包绑定**（P1-7；复合分支首改必填）。
 *
 * 字段与 route-audit 机械派生的 `candidatePlanBinding` 同形：`sha256` = 受测计划文件原文摘要，
 * `planId` = 受测计划的**内容寻址** id，`parentPlanId` = 受测计划声明的父代（= 被替换计划），
 * `diffSummary` = 受测计划相对 base 的叶级 diff 汇总。
 *
 * **校验分工（不夸大）**：`planId` 是内容身份——服务端按 `computePlanId` 重算合并结果并
 * 要求相等；`parentPlanId` **必核**——必须等于本次提交的 `basePlanId`（portfolio 为该层的
 * 合并前工作树）。`sha256` / `diffSummary` 是**受测候选的声明回抄**（route-audit 首改闸与
 * 审计绑定逐字段比对），提交时**不重新哈希**计划文件字节（合并产物是语义树，不是冻结文件）。
 */
export interface PlanPatchAtomicCandidatePlan {
  sha256: string
  planId: string
  parentPlanId: string | null
  diffSummary: Record<string, number>
}

/**
 * patch 命令的可选**原子提交**（P1-7）。
 *
 * 语义：整组 ops 与声明合并后的 planId 一次提交；服务端合并（并跑与全量稿同一份 finalize）
 * 后按内容寻址重算 planId，与声明不符即**整组拒绝**、工作树不动；相符才推进并写
 * `patchSetId`。不带该键的旧输入逐字节不变（旧 patch 协议仍可多次提交）。
 */
export interface PlanPatchAtomicSet {
  /** 声明：整组 ops 合并并收尾后的内容寻址 planId */
  planId: string
  /** 复合分支必填：受测候选的完整整包绑定（由审计 `candidatePlanBinding` 派生） */
  candidatePlan?: PlanPatchAtomicCandidatePlan
  /**
   * P1-7 服务端候选 payload 模式（`composite_rewrite` 首改专用）：为 true 时**不得**传 `ops`——
   * 服务端从审计派生（route-audit 的 `candidatePlanBinding`）的受测候选里取出 canonical ops
   * 与 predictions 并应用，避免模型转录错误。`candidateOpsSha256` 必填且必须等于审计记录的摘要。
   */
  useCandidateOps?: boolean
  /** `useCandidateOps=true` 时必填：审计记录中的 canonical ops 摘要（sha256 小写 hex，64 位） */
  candidateOpsSha256?: string
}

/** patch 命令载荷（agent-loop 的 "patch" action） */
export interface PlanPatchCommand {
  ops: PlanPatchOp[]
  predictionPostmortem?: string
  predictions?: Partial<GamePlanV1["predictions"]>
  /**
   * 反事实断言（反事实方案 §4.1；**增量可选键**——旧产物无之，零字节影响）。
   *
   * v1 边界：一条 patch 命令**至多一条** cf 断言（per-op 通道待后续批）；语义（解析 / 引擎裁决 /
   * 四态桶 / 计数）全在 cf-claim.ts，本文件只做透传。断言不阻断合并（与 falsifiableClaim 同纪律）。
   */
  counterfactualClaim?: unknown
  /** 原子提交（P1-7；缺省 = 旧 patch 协议，逐字节兼容） */
  atomicSet?: PlanPatchAtomicSet
}

/**
 * 一次成功原子提交的落盘记录（reflect 的 `reflect.reflection.json` 的 `patchSets[]`）：
 * `patchSetId` 是整组 ops 的**内容寻址**身份（同 base + 同 planId + 同 ops ⇒ 同 id），
 * `basePlanId` = 合并前工作树（被替换对象），`candidatePlan` = 提交时回抄的整包绑定。
 */
export interface AtomicPatchSetRecord {
  patchSetId: string
  planId: string
  basePlanId: string
  opsCount: number
  /** portfolio 下该次提交的目标层（`general` / `single:<label>`）；单树缺省 */
  layer?: string
  candidatePlan?: PlanPatchAtomicCandidatePlan
  /** P1-7：本次提交是否使用服务端候选 payload 模式 */
  useCandidateOps?: boolean
  /** 候选 payload 模式下的 canonical ops 摘要（审计记录值） */
  candidateOpsSha256?: string
}

export interface PatchVerdict {
  ruleRef: string
  verdict: "keep" | "revise" | "remove"
  justification: string
  falsifiableClaim?: string | null
  /** 机械来源：patch = patch 合成；draft = 全量稿 verdicts 的规范化快照 */
  source: "patch" | "draft"
  /**
   * 产生该 verdict 的 patch op 名（增量可选；仅 split_rule / demote_to_intent 设置——
   * 旧 op 的 verdict 对象形状逐字节不变）
   */
  op?: string
  /** 该 op 的目标引用（目标规则键；仅 split_rule / demote_to_intent 设置） */
  targetRef?: string
  /** 该 op 产出的规则键（split 子规则键 / demote 下沉后的意图局部规则键；仅新复合 op 设置） */
  producedRefs?: string[]
}

export type PlanPatchApplyResult =
  | { ok: true; plan: GamePlanV1; appliedOps: PlanPatchOp[]; verdicts: PatchVerdict[] }
  | { ok: false; errors: string[] }

/**
 * portfolio 目标的 patch 应用目标（最小结构接口；ResolvedPortfolio 结构兼容——
 * general 树 + singles 各带一棵层树；调用方负责把结果映射回 ResolvedPortfolio）。
 * 注意：本模块不 import batch-runner；portfolio 装载/路由在 portfolio.ts。
 */
export interface PatchPlanTarget {
  general: GamePlanV1
  singles: Array<{ label: string; plan: GamePlanV1 }>
}

export type PlanPatchPortfolioApplyResult =
  | {
    ok: true
    portfolio: PatchPlanTarget
    appliedOps: PlanPatchOp[]
    verdicts: PatchVerdict[]
    /**
     * 本命令**实际触及**的层键（`"general"` / `"single:<label>"`；按首次出现顺序去重）。
     * 调用方据此只对触及层做收尾（planId/谱系重算）：未触及层必须原样写回——旧口径把
     * 未触及的 Single 也重跑了一遍 finalize，结果把它的 parentPlanId 写成它自己的 planId
     * （自指链，ANALYSIS D10 的姊妹缺陷）。
     */
    touchedLayers: string[]
  }
  | { ok: false; errors: string[] }

const OP_KEYS: Record<string, ReadonlySet<string>> = {
  revise: new Set(["op", "ruleRef", "when", "then", "thenFallbacks", "insertBefore", "sets", "setsTurn", "reason", "falsifiableClaim"]),
  remove: new Set(["op", "ruleRef", "reason", "falsifiableClaim"]),
  // ── Phase 2 复合编辑 op ──
  split_rule: new Set(["op", "ruleRef", "children", "reason", "falsifiableClaim"]),
  demote_to_intent: new Set(["op", "ruleRef", "intentRefs", "intentRef", "copy", "priority", "when", "reason", "falsifiableClaim"]),
  add: new Set(["op", "layer", "intentRef", "scope", "position", "when", "then", "thenFallbacks", "insertBefore", "reason", "falsifiableClaim"]),
  set_fallback: new Set(["op", "layer", "policy", "reason", "falsifiableClaim"]),
  // ── opening 解冻（2026-09-21 B 线）──
  revise_opening: new Set(["op", "layer", "section", "entries", "reason", "falsifiableClaim"]),
  // ── 顶层段 op（2026-10-11 修复批②）──
  revise_budget: new Set(["op", "layer", "perTurn", "reason", "falsifiableClaim"]),
  revise_values: new Set(["op", "layer", "values", "reason", "falsifiableClaim"]),
  revise_roles: new Set(["op", "layer", "roles", "reason", "falsifiableClaim"]),
  // ── P3 意图层 op（§7.2）──
  revise_intent: new Set(["op", "layer", "intentRef", "kind", "label", "entry_when", "entry_priority", "horizon", "success_when", "fail_when", "interrupt_when", "reason", "falsifiableClaim"]),
  add_intent: new Set(["op", "layer", "position", "intent", "reason", "falsifiableClaim"]),
  remove_intent: new Set(["op", "layer", "intentRef", "inEdges", "reason", "falsifiableClaim"]),
  revise_edge: new Set(["op", "layer", "from", "edge", "condition", "to", "priority", "reason", "falsifiableClaim"]),
  // ── 方案 B P2：脚本整字段替换 ──
  revise_script: new Set(["op", "layer", "intentRef", "ruleRef", "script", "reason", "falsifiableClaim"]),
}

/** 全部合法 op（错误文案用；顺序 = 文档 §7.2 的表序 + 2026-09-21 的 opening 解冻 op + 2026-10-11 的顶层段 op） */
const V4_INTENT_KEYS = ["phaseClass", "handPolicy", "allowEarlyEndForInitiative"] as const
const V4_OP_KEYS: Record<string, ReadonlySet<string>> = {
  ...OP_KEYS,
  revise_intent: new Set([...OP_KEYS.revise_intent!, ...V4_INTENT_KEYS]),
  revise_hand_policy: new Set(["op", "layer", "handPolicy", "reason", "falsifiableClaim"]),
  revise_on_defeat_choose_active: new Set(["op", "layer", "entries", "reason", "falsifiableClaim"]),
}
const LOCAL_SEARCH_OP_KEYS = new Set(["op", "layer", "localSearch", "reason", "falsifiableClaim"])
const OP_NAMES = "revise / remove / add / set_fallback / revise_opening / revise_budget / revise_values / revise_roles / revise_intent / add_intent / remove_intent / revise_edge / revise_script / split_rule / demote_to_intent"

/** Explicit paired protocol; absence preserves ordinary V3 and full V4 patch behavior. */
export type FrozenPatchMode = "v3" | "stage1"
export const STAGE1_PATCH_FEATURES = ["handPolicy", "onDefeatChooseActive", "rerollBuckets", "tacticalPredicates"] as const satisfies readonly V4PlanFeature[]
const FROZEN_V3_OP_KEYS = Object.fromEntries(Object.entries(OP_KEYS).filter(([op]) =>
  !["revise_intent", "add_intent", "remove_intent", "revise_edge", "revise_script", "split_rule", "demote_to_intent"].includes(op)))
const FROZEN_STAGE1_OP_KEYS = {
  ...FROZEN_V3_OP_KEYS,
  revise_intent: new Set(["op", "layer", "intentRef", "handPolicy", "reason", "falsifiableClaim"]),
  revise_hand_policy: V4_OP_KEYS.revise_hand_policy!,
  revise_on_defeat_choose_active: V4_OP_KEYS.revise_on_defeat_choose_active!,
}
const frozenOpKeys = (mode: FrozenPatchMode): Record<string, ReadonlySet<string>> =>
  mode === "stage1" ? FROZEN_STAGE1_OP_KEYS : FROZEN_V3_OP_KEYS

/** Check all layers, including untouched ones. Identity detection also sees nested anyOf and RHS references. */
export function frozenPatchCapabilityIssues(plan: GamePlanV1, mode: FrozenPatchMode): string[] {
  if (String(plan.version) !== "GamePlanV2") return ["version: the frozen V3 mesh must remain GamePlanV2"]
  const config = deriveV4RunConfigFromLayers([{ route: "layer", plan }])
  if (!config) return []
  const allowed: readonly V4PlanFeature[] = mode === "stage1" ? STAGE1_PATCH_FEATURES : []
  return [...config.planFeatures.filter(f => !allowed.includes(f)), ...(config.impliedBy ?? [])]
    .map(f => `frozen ${mode} patch does not admit ${f}`)
}

/**
 * 顶层段 op 判定（类型谓词；2026-10-11 修复批② + 2026-11-03 P1-4 的 roles）。
 * **接受/要求 `layer` 键**：单树目标提供即报错，portfolio 目标必须提供（与 revise_opening 同纪律）。
 */
type TopLevelSectionOp = Extract<PlanPatchOp, { op: "revise_budget" | "revise_values" | "revise_roles" | "revise_hand_policy" | "revise_on_defeat_choose_active" | "revise_local_search" }>

function isTopLevelSectionOp(op: PlanPatchOp): op is TopLevelSectionOp {
  return op.op === "revise_budget" || op.op === "revise_values" || op.op === "revise_roles"
    || op.op === "revise_hand_policy" || op.op === "revise_on_defeat_choose_active" || op.op === "revise_local_search"
}

/** 接受（或要求）`layer` 键的全部 op：单树路径据此拒收层键，portfolio 路径据此要求层键 */
type LayerKeyOp = Extract<PlanPatchOp, { op: "add" | "set_fallback" | "revise_opening" }> | TopLevelSectionOp | IntentLayerOp

function acceptsLayerKey(op: PlanPatchOp): op is LayerKeyOp {
  return op.op === "add" || op.op === "set_fallback" || op.op === "revise_opening" || isIntentLayerOp(op) || isTopLevelSectionOp(op)
}

/** 顶层段 op 的 verdict 归因键（段名；带层前缀时前置——与 opening:0 / fallback 同形态） */
function sectionVerdictRef(layer: PatchLayerSpec | undefined, section: PatchTopLevelSection): string {
  return layer === undefined ? section : `${layerKeyOf(layer)}:${section}`
}

/** 解析 `layer` 键值（"general" 或 "single:<label>"）；非法返回 null（label 非空且不含 ':'，与 portfolio 校验同口径） */
function parseLayerSpec(layer: unknown): PatchLayerSpec | null {
  if (typeof layer !== "string") return null
  if (layer === "general") return { kind: "general" }
  if (layer.startsWith("single:")) {
    const label = layer.slice("single:".length)
    if (label.length === 0 || label.includes(":")) return null
    return { kind: "single", label }
  }
  return null
}

/** 解析结果（layer 缺省 = 旧单树格式无前缀键） */
interface ParsedRuleRef {
  layer?: PatchLayerSpec
  /**
   * `"script"` = 脚本步键 `intent:<id>:script:<k>`（P2；**只**在 `allowScriptStep` 的
   * 上下文（`revise_script` 的 ruleRef 寻址）出现——其它路径一律 fail closed）。
   */
  scope: "global" | "phase" | "script"
  phaseId?: string
  priority: number
  /** 意图局部规则（`intent:<id>:global:<p>`，P3 起 patch 目标覆盖）/ 脚本步键的意图 id */
  intentId?: string
  /** scope === "script" 时 = 步序（与 priority 同值，显式化以免消费侧从 priority 反推语义） */
  scriptStep?: number
}

/**
 * 薄本地包装：解析统一走 rule-key.ts 的 parseRuleKey，这里把输出适配回本协议
 * 的判别联合——接受旧格式、层前缀格式与（P3 起的）**意图层**格式
 * （`intent:<id>:global:<p>`；`add:` 前缀与 opening 键仍判为非法）。
 *
 * P3 变更（§7.2「既有 revise/remove/add 接受 intent 层 ref」）：P1 在此把意图层键一律
 * 判非法（避免被当成单树/portfolio 的 global 规则处理）；现在改为**如实解析**并把
 * `intentId` 带回消费侧——单树路径据此定位 `intents[i].rules`，portfolio 路径因
 * 意图层键**不带层前缀**而无法唯一定位（拒绝：单树专用，见 applyPlanPatchPortfolio）。
 *
 * **WP1 分层意图形态**（`opts.evolutionV3 === true` 才可能解析成功）：层前缀 + 意图前缀
 * 叠加的 `general:intent:<id>:…` / `single:<label>:intent:<id>:…` 解析为
 * `{ layer, intentId }` ⇒ portfolio 目标可唯一定位到「层 × 意图」（同名意图不再碰撞），
 * 组合模式下的意图局部 revise/remove 因此解禁。开关关闭时 `parseRuleKey` 对这些键
 * 返回 null ⇒ 本函数照旧判非法（错误文案逐字节等于旧实现）。
 */
function parseRuleRef(
  ref: unknown,
  opts?: { allowScriptStep?: boolean; evolutionV3?: boolean },
): ParsedRuleRef | null {
  if (typeof ref !== "string") return null
  const parsed = parseRuleKey(ref, opts?.evolutionV3 === true ? { evolutionV3: true } : undefined)
  if (!parsed || parsed.added === true) return null
  const layer = parsed.layer
  const intentId = parsedIntentIdOf(parsed)
  if (intentId !== undefined) {
    // P2：脚本步键（`intent:<id>:script:<k>` 与分层形态）**只**在显式加宽的上下文
    // （revise_script）接受
    if (parsed.scope === "script") {
      if (opts?.allowScriptStep !== true) return null
      return { scope: "script", priority: parsed.priority, intentId, scriptStep: parsed.priority }
    }
    if (parsed.scope !== "global") return null
    // WP1：分层形态带回层（旧无前缀形态 layer = {kind:"intent"} ⇒ 不带层，保持旧语义）
    const owner = parsedLayerOf(parsed)
    return { ...(owner !== undefined ? { layer: owner } : {}), scope: "global", priority: parsed.priority, intentId }
  }
  if (layer === undefined) {
    if (parsed.scope === "global") return { scope: "global", priority: parsed.priority }
    if (parsed.scope === "phase") return { scope: "phase", phaseId: parsed.phaseId!, priority: parsed.priority }
    return null
  }
  // 旧无前缀意图形态已在上面（intentId !== undefined）return；走到这里不可能再是 intent，
  // 防御性 fail closed。
  if (layer.kind === "intent") return null
  const owner: PatchLayerSpec = layer.kind === "general" ? { kind: "general" } : { kind: "single", label: layer.label }
  if (parsed.scope === "global") return { layer: owner, scope: "global", priority: parsed.priority }
  if (parsed.scope === "phase") return { layer: owner, scope: "phase", phaseId: parsed.phaseId!, priority: parsed.priority }
  return null
}

function rulesOfScope(plan: GamePlanV1, scope: string): DecisionRuleV1[] {
  if (scope === "global") return plan.rules ?? []
  return plan.phases?.find((p) => p.phaseId === scope)?.rules ?? []
}

/** 意图局部规则链（意图不存在 → 空数组；存在性守卫在预检里报错） */
function intentRulesOf(plan: GamePlanV1, intentId: string): DecisionRuleV1[] {
  return findIntent(plan, intentId)?.rules ?? []
}

/**
 * `opening.<section>` 的**读路径**（2026-09-21 B 线）：畸形树（缺 opening / opening 非对象 /
 * 该节非数组）一律返回 undefined，由调用方转成整批拒绝的 issue——本模块的既有契约是
 * 「任何 JSON 输入只产生错误文案、不抛」。
 */
function openingSectionOf(plan: GamePlanV1, section: PatchOpeningSection): unknown {
  const opening = plan.opening as unknown
  if (opening === null || typeof opening !== "object" || Array.isArray(opening)) return undefined
  return (opening as Record<string, unknown>)[section]
}

/**
 * `opening.<section>` 的**写路径**（只在 clone/out 上调用）：整节替换（含清空）。
 * 条目字段合法性不在本层裁定——合并后由 reflect 的 finalizeMerged 跑同一份
 * validateGamePlan + lintPlan（含 auto-repair 的 opening 条目剔除）。
 */
function openingSectionSet(plan: GamePlanV1, section: PatchOpeningSection, entries: unknown[]): void {
  ;(plan.opening as unknown as Record<string, unknown>)[section] = entries
}

/**
 * `budget.perTurn` 的**读路径**（2026-10-11 修复批②）：畸形树（缺 budget / budget 非对象 /
 * perTurn 非数组）一律返回 undefined。与 revise_opening 不同，这里的畸形**不拒收**——
 * 段整体替换天然覆盖任何旧形态（写入即修复）；返回值只用于 verdict 文案的 `before` 计数。
 */
function budgetPerTurnOf(plan: GamePlanV1): unknown[] | undefined {
  const budget = (plan as { budget?: unknown }).budget
  if (budget === null || typeof budget !== "object" || Array.isArray(budget)) return undefined
  const perTurn = (budget as Record<string, unknown>).perTurn
  return Array.isArray(perTurn) ? perTurn : undefined
}

/**
 * `values` 表的**读路径**（同上）：畸形（缺 values / 非对象 / 数组）⇒ undefined，
 * 只用于 verdict 文案的 `before` 计数。
 */
function valueTableOf(plan: GamePlanV1): Record<string, unknown> | undefined {
  const values = (plan as { values?: unknown }).values
  if (values === null || typeof values !== "object" || Array.isArray(values)) return undefined
  return values as Record<string, unknown>
}

/**
 * `roles` 段的**读路径**（P1-4）：畸形（缺 roles / 非对象 / 数组）⇒ undefined，
 * 只用于 verdict 文案的 `before` 计数。与 revise_budget / revise_values 同纪律：
 * 段是可选键，写入即创建、`null` 即删除，不存在"could not be located"分支。
 */
function rolesTableOf(plan: GamePlanV1): Record<string, unknown> | undefined {
  const roles = (plan as { roles?: unknown }).roles
  if (roles === null || typeof roles !== "object" || Array.isArray(roles)) return undefined
  return roles as Record<string, unknown>
}

/** 顶层段的段级替换（只在 clone/out 上调用）：`budget` 段写入 `{perTurn}` 或整段删除 */
function budgetSectionSet(plan: GamePlanV1, perTurn: PlanBudgetEntryV1[] | null): void {
  const view = plan as unknown as Record<string, unknown>
  // `budget` 段当前唯一合法键即 perTurn（validate 的 PLAN_BUDGET_KEYS）⇒ 与 revise_opening
  // 同纪律写整段，不做键内合并（将来新增键时这里必须同步，而不是静默丢键）。
  if (perTurn === null) delete view.budget
  else view.budget = { perTurn }
}

/** ruleRef 形态标注（错误/verdict 文案用；意图层带 `intent:<id>:` 前缀） */
function ruleRefLabel(ref: ParsedRuleRef, layer: PatchLayerSpec | undefined): string {
  if (ref.intentId !== undefined) {
    return formatRuleKey({ scope: "global", priority: ref.priority, layer: "intent", intentId: ref.intentId })
  }
  return ruleRefOf(ref.scope === "global" ? "global" : ref.phaseId!, ref.priority, layer)
}

/** 层键的 formatRuleKey 输入（layer 缺省 = 旧格式无前缀） */
function layerKeyParts(layer: PatchLayerSpec | undefined): Pick<RuleKeyParts, "layer" | "layerLabel"> {
  return layer === undefined
    ? {}
    : layer.kind === "general"
      ? { layer: "general" }
      : { layer: "single", layerLabel: layer.label }
}

function ruleRefOf(scope: string, priority: number, layer?: PatchLayerSpec): string {
  // 拼键统一走 rule-key.ts（scope 此处为 "global" 或 phaseId；无层时旧格式逐字节不变）
  return scope === "global"
    ? formatRuleKey({ scope: "global", priority, ...layerKeyParts(layer) })
    : formatRuleKey({ scope: "phase", phaseId: scope, priority, ...layerKeyParts(layer) })
}

// ── 当前树有效引用索引 + 失效锚点反馈（2026-11-11 t1）────────────────────────────

/**
 * 索引里的一行：当前树中一条**可被 patch 定位**的规则。
 *
 * 除键与层归属外带上该规则 `then` 的摘要（动作 / 卡 / 技能 / tag）——失效键的反馈要让
 * 模型能按「这条规则做什么」挑锚点，而不是只看一串裸 priority（真实失败现场见文件头
 * 「锚点反馈」段：`general:47` / `general:49` 的模型意图是「在调和 47 之后、普攻 49 之前
 * 插入」，只回一句 `invalid ruleRef` 时模型无法判断该写 `general:global:47`）。
 */
export interface PatchRuleAnchor {
  /** canonical 键（层前缀随层；意图层 = `intent:<id>:global:<p>`） */
  ref: string
  /** 层键：`"general"` / `"single:<label>"` / `""`（单树）/ `"intent:<id>"` */
  layerKey: string
  scope: "global" | "phase"
  /** scope === "phase" 时的阶段 id */
  phaseId?: string
  priority: number
  /** `then.action_case` */
  action: string
  /** `then.card_def_id`（打出/指名的卡） */
  cardDefId?: number
  /** `then.skill_def_id`（精确技能） */
  skillDefId?: number
  /** `then.skill_type`（技能类型；skillDefId 优先展示） */
  skillType?: string
  /** `then.card_tag`（tag 匹配的卡） */
  cardTag?: string
}

/** 一层（或一棵单树）的可定位面：规则锚点 + 该层声明的 phaseId 闭集 */
export interface PatchLayerAnchorIndex {
  anchors: PatchRuleAnchor[]
  phaseIds: string[]
}

/**
 * 当前树的**有效引用索引**（只读）。
 *
 * **唯一取数来源 = 调用方此刻持有的 general/single 工作树**：`cli/run-plan-reflect.ts`
 * 在每条 patch 命令解析前用活的工作树重建（`patchAnchorIndexOf`），因此
 * - 每次成功 patch 之后必然以新树重建（下一轮解析用的就是新树）；
 * - 不存在「缓存副本过期」这一失效模式（增量缓存要在每处改树点同步，漏一处就给出
 *   指向已删除规则的锚点，比没有反馈更糟）。
 */
export interface PatchAnchorIndex {
  /** 层键 → 该层的锚点面；单树目标只有 `""` 一个键 */
  layers: Map<string, PatchLayerAnchorIndex>
}

/** 单树目标的层键（与 portfolio 的 `general` / `single:<label>` 区分） */
const SINGLE_TREE_LAYER_KEY = ""
/** 意图层键前缀（`intent:<id>`；与 rule-key.ts 的 canonical 键同域但不带层前缀） */
const INTENT_LAYER_PREFIX = "intent:"

/** 规则 `then` 的动作摘要（防御性读取：JSON 树可能畸形，缺失记 `"?"`） */
function anchorActionOf(rule: DecisionRuleV1): Pick<PatchRuleAnchor, "action" | "cardDefId" | "skillDefId" | "skillType" | "cardTag"> {
  const then = (rule as { then?: Partial<ActionSpecV1> }).then ?? {}
  return {
    action: typeof then.action_case === "string" ? then.action_case : "?",
    ...(typeof then.card_def_id === "number" ? { cardDefId: then.card_def_id } : {}),
    ...(typeof then.skill_def_id === "number" ? { skillDefId: then.skill_def_id } : {}),
    ...(typeof then.skill_type === "string" ? { skillType: then.skill_type } : {}),
    ...(typeof then.card_tag === "string" ? { cardTag: then.card_tag } : {}),
  }
}

/**
 * 把一棵树的可定位面写进索引（层键 + 该层 phaseId 闭集 + 意图层子表）。
 * 纯结构遍历，不校验规则本身（合法性由 validateGamePlan 负责）；畸形条目跳过。
 *
 * WP1：`evolutionV3 === true` 时意图层子键与意图键都带层前缀
 * （`general:intent:<id>` / `single:<label>:intent:<id>`，键 `general:intent:<id>:global:<p>`），
 * 两层同名意图因此不再在 `layers` Map 里互相覆盖；缺省 ⇒ 旧键逐字节不变。
 */
function collectAnchorLayerInto(
  layers: Map<string, PatchLayerAnchorIndex>,
  layerKey: string,
  plan: GamePlanV1,
  layer?: PatchLayerSpec,
  evolutionV3 = false,
): void {
  const anchors: PatchRuleAnchor[] = []
  const push = (rule: DecisionRuleV1, scope: "global" | "phase", phaseId?: string): void => {
    if (typeof rule?.priority !== "number" || !Number.isFinite(rule.priority)) return
    anchors.push({
      ref: ruleRefOf(scope === "global" ? "global" : phaseId!, rule.priority, layer),
      layerKey,
      scope,
      ...(phaseId !== undefined ? { phaseId } : {}),
      priority: rule.priority,
      ...anchorActionOf(rule),
    })
  }
  for (const rule of plan.rules ?? []) push(rule, "global")
  const phaseIds: string[] = []
  for (const phase of plan.phases ?? []) {
    if (typeof phase?.phaseId !== "string" || phase.phaseId.length === 0) continue
    phaseIds.push(phase.phaseId)
    for (const rule of phase.rules ?? []) push(rule, "phase", phase.phaseId)
  }
  layers.set(layerKey, { anchors, phaseIds })
  // 意图层（GamePlanV2）：canonical 键不带 general/single 前缀（设计 §4.4），故独立成层。
  // WP1：开关打开时键与层键都带上归属层（跨层同名意图不再碰撞）。
  const layerPrefix = evolutionV3 && layer !== undefined ? `${layerKey}:` : ""
  const intentOpts = evolutionV3 ? { evolutionV3: true } : undefined
  for (const { intentId, rule, ref } of intentLocalRulesOf(plan, evolutionV3 ? layer : undefined, intentOpts)) {
    const intentKey = `${layerPrefix}${INTENT_LAYER_PREFIX}${intentId}`
    const entry = layers.get(intentKey) ?? { anchors: [], phaseIds: [] }
    entry.anchors.push({ ref, layerKey: intentKey, scope: "global", priority: rule.priority, ...anchorActionOf(rule) })
    layers.set(intentKey, entry)
  }
}

/**
 * 构建当前树的引用索引：单树（`GamePlanV1`）或 portfolio（general + singles 逐层）。
 * 纯函数、只读；不修改入参（索引里存的是摘出来的标量，不是树节点引用）。
 *
 * `opts.evolutionV3`（WP1，可选）：true ⇒ 意图层键按**分层意图形态**建立
 * （`general:intent:<id>` / `single:<label>:intent:<id>`），与 `collectRuleKeys` /
 * trace 的键面同源。缺省 ⇒ 逐字节等于旧索引。
 */
export function patchAnchorIndexOf(
  target: GamePlanV1 | PatchPlanTarget,
  opts?: { evolutionV3?: boolean },
): PatchAnchorIndex {
  const layers = new Map<string, PatchLayerAnchorIndex>()
  const evolutionV3 = opts?.evolutionV3 === true
  if (isPortfolioTarget(target)) {
    collectAnchorLayerInto(layers, layerKeyOf({ kind: "general" }), target.general, { kind: "general" }, evolutionV3)
    for (const single of target.singles) {
      const spec: PatchLayerSpec = { kind: "single", label: single.label }
      collectAnchorLayerInto(layers, layerKeyOf(spec), single.plan, spec, evolutionV3)
    }
  } else {
    collectAnchorLayerInto(layers, SINGLE_TREE_LAYER_KEY, target, undefined, evolutionV3)
  }
  return { layers }
}

/** 目标是否是 portfolio 形（与 applyPlanPatch 的重载判别同判据） */
function isPortfolioTarget(target: GamePlanV1 | PatchPlanTarget): target is PatchPlanTarget {
  return "general" in target && "singles" in target
}

/**
 * 失效锚点的诊断查询（parse / apply 两侧共用；**只描述现状，不替模型选**）。
 * `layerKey` 缺省 = 调用方不知道层（portfolio 目标上没给层前缀的裸键）⇒ 走跨层诊断。
 */
interface PatchAnchorQuery {
  /** 模型原文（形态诊断用） */
  raw: string
  role: "ruleRef" | "position"
  layerKey?: string
  scope?: "global" | "phase" | "intent"
  phaseId?: string
  priority?: number
  intentId?: string
}

/** 形态近似：`<layer>:<priority>`（缺 scope 段） */
const ANCHOR_LAYER_BARE_PRIORITY_RE = /^(general|single:[^:]+):(-?\d+(?:\.\d+)?)$/
/** 形态近似：裸 `<priority>`（缺链名） */
const ANCHOR_BARE_PRIORITY_RE = /^(-?\d+(?:\.\d+)?)$/
/** 形态近似：`<layer>:<scope>`（缺 priority 段） */
const ANCHOR_MISSING_PRIORITY_RE = /^(general|single:[^:]+):(global|phase:[^:]+)$/
/** 链事实里最多列多少个 priority（超出的用 … 截断；仍给出最近锚点） */
const ANCHOR_HINT_CHAIN_LIST_LIMIT = 40
/** 最近锚点最多列几个 */
const ANCHOR_HINT_NEAREST_LIMIT = 4
/** 跨层诊断里最多列几个同 priority 命中 */
const ANCHOR_HINT_CROSS_LAYER_LIMIT = 6

/**
 * 形态近似识别（**只看形态，不猜语义**）：
 * - `<layer>:<priority>`（`general:47` / `single:7:47`）⇒ 缺 scope 段，候选 `<layer>:global:<p>`；
 * - 裸 `<priority>`（`47`）⇒ 缺链名，候选 `global:<p>`；
 * - `<layer>:<global|phase:<id>>` ⇒ 缺 priority 段。
 * 其它形态返回 null（不做模糊匹配：`general:foo` 一类只会得到字段说明）。
 */
function shapeRepairOf(raw: string): { layerKey?: string; candidate?: string; note: string } | null {
  const layerBare = ANCHOR_LAYER_BARE_PRIORITY_RE.exec(raw)
  if (layerBare !== null) {
    const [, layerKey, priority] = layerBare
    return {
      layerKey,
      candidate: `${layerKey}:global:${priority}`,
      note: `${JSON.stringify(raw)} is a layer prefix plus a bare priority — the scope segment is missing; a portfolio ruleRef is <layer>:<scope>:<priority>, e.g. ${layerKey}:global:${priority} or ${layerKey}:phase:<phaseId>:${priority}`,
    }
  }
  const bare = ANCHOR_BARE_PRIORITY_RE.exec(raw)
  if (bare !== null) {
    return {
      candidate: `global:${bare[1]}`,
      note: `${JSON.stringify(raw)} is a bare priority — a ruleRef names the chain: "global:${bare[1]}" on a single tree, or "general:global:${bare[1]}" / "single:<label>:global:${bare[1]}" on a portfolio target`,
    }
  }
  const missing = ANCHOR_MISSING_PRIORITY_RE.exec(raw)
  if (missing !== null) {
    return {
      layerKey: missing[1],
      note: `${JSON.stringify(raw)} is missing the priority — the key ends with the rule's priority (e.g. ${missing[1]}:${missing[2]}:20)`,
    }
  }
  return null
}

/** 一个锚点的展示形态：`键 (then=动作 card_def_id=… skill_def_id=… )` */
function formatAnchorOf(anchor: PatchRuleAnchor): string {
  const bits = [`then=${anchor.action}`]
  if (anchor.cardDefId !== undefined) bits.push(`card_def_id=${anchor.cardDefId}`)
  if (anchor.skillDefId !== undefined) bits.push(`skill_def_id=${anchor.skillDefId}`)
  else if (anchor.skillType !== undefined) bits.push(`skill_type=${anchor.skillType}`)
  if (anchor.cardTag !== undefined) bits.push(`card_tag=${JSON.stringify(anchor.cardTag)}`)
  return `${anchor.ref} (${bits.join(" ")})`
}

/** 某一层里目标链的锚点（scope 未知 ⇒ 空数组：不假装知道模型想插在哪条链） */
function anchorsOfChainOf(layer: PatchLayerAnchorIndex, query: PatchAnchorQuery): PatchRuleAnchor[] {
  if (query.scope === "phase" && query.phaseId !== undefined) {
    return layer.anchors.filter((anchor) => anchor.scope === "phase" && anchor.phaseId === query.phaseId)
  }
  if (query.scope === "global" || query.scope === "intent") {
    return layer.anchors.filter((anchor) => anchor.scope === "global")
  }
  return []
}

/**
 * 失效键的锚点诊断（返回 `" — …"` 后缀；**索引缺省 ⇒ 空串**，即 control 路径的错误文案
 * 逐字节不变）。
 *
 * 纪律（协议 §15.6）：
 * - 只描述当前树（键、层、动作/卡）与形态事实，**不自动改写模型语义**、不替它选规则；
 * - 只有「形态修复候选恰好存在」时才说 `did you mean`；候选不存在或多条等距时只列
 *   `nearest anchor(s)` / 跨层命中，不猜；
 * - 层归属不明（portfolio 上裸 `global:<p>`）时列出各层同 priority 的键，并明说
 *   harness 不替模型补层前缀。
 */
function anchorHintOf(index: PatchAnchorIndex | undefined, query: PatchAnchorQuery): string {
  if (index === undefined) return ""
  const repair = shapeRepairOf(query.raw)
  const parts: string[] = []
  if (repair !== null) parts.push(repair.note)

  // 层解析顺序：显式意图 → 显式层（含单树的 ""）→ 形态修复里的层前缀（且该层在索引里）
  let layerKey: string | undefined
  if (query.intentId !== undefined) layerKey = `${INTENT_LAYER_PREFIX}${query.intentId}`
  else if (query.layerKey !== undefined) layerKey = query.layerKey
  else if (repair?.layerKey !== undefined && index.layers.has(repair.layerKey)) layerKey = repair.layerKey
  else if (index.layers.has(SINGLE_TREE_LAYER_KEY)) layerKey = SINGLE_TREE_LAYER_KEY
  if (layerKey !== undefined && !index.layers.has(layerKey)) layerKey = undefined

  if (layerKey === undefined) {
    // 跨层诊断：层不明 ⇒ 只说哪些层有同 priority 的键，不替模型补前缀
    const available = [...index.layers.keys()].filter((key) => key !== SINGLE_TREE_LAYER_KEY && !key.startsWith(INTENT_LAYER_PREFIX))
    if (available.length > 0) parts.push(`available layers: ${available.join(" / ")}`)
    const priority = query.priority ?? (repair?.candidate !== undefined ? parseRuleRef(repair.candidate)?.priority : undefined)
    if (priority !== undefined) {
      const hits: PatchRuleAnchor[] = []
      for (const entry of index.layers.values()) {
        for (const anchor of entry.anchors) if (anchor.scope === "global" && anchor.priority === priority) hits.push(anchor)
      }
      if (hits.length > 0) {
        parts.push(`priority ${priority} exists in: ${hits.slice(0, ANCHOR_HINT_CROSS_LAYER_LIMIT).map(formatAnchorOf).join(", ")}${hits.length > ANCHOR_HINT_CROSS_LAYER_LIMIT ? " …" : ""} — add the layer prefix you meant (the harness does not guess it)`)
      } else {
        parts.push(`no layer declares a global rule at priority ${priority}`)
      }
    } else if (repair === null) {
      // 形态也不认识 ⇒ 只给键面说明（不做模糊匹配）
      parts.push("accepted shapes: <layer>:<scope>:<priority> (general:global:12 / single:<label>:phase:<phaseId>:20) on a portfolio target, <scope>:<priority> (global:12) on a single tree")
    }
    return parts.length > 0 ? ` — ${parts.join("; ")}` : ""
  }

  const layer = index.layers.get(layerKey) as PatchLayerAnchorIndex
  const whereLayer = layerKey === SINGLE_TREE_LAYER_KEY ? "the current tree" : `layer ${layerKey}`
  const keyPrefix = layerKey === SINGLE_TREE_LAYER_KEY ? "" : `${layerKey}:`
  // 单树不接受层前缀 ⇒ 形态修复候选按单树键面重写（`general:47` → `global:47`，同一 priority）
  const repairCandidate = repair?.candidate === undefined
    ? undefined
    : layerKey === SINGLE_TREE_LAYER_KEY && repair.layerKey !== undefined
      ? `global:${repair.candidate.slice(repair.candidate.lastIndexOf(":") + 1)}`
      : repair.candidate

  // ① 形态修复候选：存在 ⇒ did you mean（唯一、可机械判定；否则只说「也不在树里」）
  if (repairCandidate !== undefined) {
    const found = layer.anchors.find((anchor) => anchor.ref === repairCandidate)
    if (found !== undefined) {
      parts.push(`did you mean ${JSON.stringify(repairCandidate)}? that key exists in ${whereLayer}: ${formatAnchorOf(found)}`)
    } else {
      parts.push(`${JSON.stringify(repairCandidate)} is not in ${whereLayer} either`)
    }
  }

  // ② phaseId 闭集（scope 是 phase 但该层没声明这个 phase ⇒ 只给闭集，不谈链事实）
  const phaseUnknown = query.scope === "phase" && query.phaseId !== undefined && !layer.phaseIds.includes(query.phaseId)
  if (phaseUnknown) {
    const listed = layer.phaseIds.length > 0 ? layer.phaseIds.map((id) => JSON.stringify(id)).join(", ") : "none"
    parts.push(`${whereLayer} declares no phase ${JSON.stringify(query.phaseId)} (available phaseIds: ${listed}); phase anchors are ${keyPrefix}phase:<phaseId>:<priority>`)
  } else if (query.scope === undefined && repair !== null && layer.phaseIds.length > 0) {
    // 形态修复只给出 global 候选：把该层真实存在的 phase 链一并点名（不假设模型要走哪条）
    parts.push(`${whereLayer} declares phaseIds ${layer.phaseIds.map((id) => JSON.stringify(id)).join(", ")} (phase anchors are ${keyPrefix}phase:<phaseId>:<priority>)`)
  }

  // ③ 链事实 + 最近锚点（只在链已知时给；scope 未知 / phase 未声明 ⇒ 不给，避免假装知道插入链）
  if (query.scope !== undefined && !phaseUnknown) {
    const chain = anchorsOfChainOf(layer, query)
    const chainLabel = query.scope === "phase" && query.phaseId !== undefined ? `phase ${JSON.stringify(query.phaseId)} chain` : "global chain"
    const priorities = chain.map((anchor) => anchor.priority).sort((a, b) => a - b)
    if (priorities.length === 0) {
      parts.push(`${whereLayer}: the ${chainLabel} has no rule (the insertion point must be an existing rule of the same chain)`)
    } else {
      const shown = priorities.slice(0, ANCHOR_HINT_CHAIN_LIST_LIMIT).join(", ")
      parts.push(`${whereLayer}: the ${chainLabel} has ${priorities.length} rule(s) at priorities ${shown}${priorities.length > ANCHOR_HINT_CHAIN_LIST_LIMIT ? " …" : ""}`)
      if (query.priority !== undefined) {
        const target = query.priority
        const nearest = [...chain]
          .sort((a, b) => (Math.abs(a.priority - target) - Math.abs(b.priority - target)) || (a.priority - b.priority))
          .slice(0, ANCHOR_HINT_NEAREST_LIMIT)
        parts.push(`nearest anchor(s) to priority ${target}: ${nearest.map(formatAnchorOf).join(", ")}`)
      }
    }
  }
  return parts.length > 0 ? ` — ${parts.join("; ")}` : ""
}

/** 原子提交里 diffSummary 的逐键校验（顶层级 → 叶数；负值/非有限数一律拒） */
function atomicDiffSummaryOf(raw: unknown, where: string, errors: string[]): Record<string, number> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`${where} must be an object mapping a top-level plan section to its leaf count (e.g. {"opening":3,"rules":9})`)
    return null
  }
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      errors.push(`${where}.${key} must be a non-negative finite leaf count (got ${JSON.stringify(value)})`)
      continue
    }
    out[key] = value
  }
  return out
}

/**
 * 纯函数：`atomicSet` 载荷 → 规范化结构（**严格拒绝未知键**；形状错了整条命令拒绝）。
 * 这是 P1-7 新增面的唯一入口：旧输入没有该键，解析结果也不新增任何键。
 */
export function parsePlanPatchAtomicSet(raw: unknown): { ok: true; atomicSet: PlanPatchAtomicSet } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["atomicSet must be an object {planId, candidatePlan?} (an atomic commit declares the planId its whole op group merges to)"] }
  }
  const o = raw as Record<string, unknown>
  const extra = Object.keys(o).filter((k) => !["planId", "candidatePlan", "useCandidateOps", "candidateOpsSha256"].includes(k))
  if (extra.length > 0) {
    errors.push(`atomicSet has unknown keys: ${extra.join(", ")} (allowed: planId / candidatePlan / useCandidateOps / candidateOpsSha256)`)
  }
  const useCandidateOps = o.useCandidateOps === undefined ? undefined : o.useCandidateOps === true
  if (o.useCandidateOps !== undefined && typeof o.useCandidateOps !== "boolean") {
    errors.push(`atomicSet.useCandidateOps must be a boolean, got ${JSON.stringify(o.useCandidateOps)}`)
  }
  if (o.candidateOpsSha256 !== undefined
    && (typeof o.candidateOpsSha256 !== "string" || !PATCH_ATOMIC_SHA256_RE.test(o.candidateOpsSha256))) {
    errors.push(`atomicSet.candidateOpsSha256 must be the audited canonical ops sha256 (64 lowercase hex), got ${JSON.stringify(o.candidateOpsSha256)}`)
  }
  if (useCandidateOps === true && o.candidatePlan === undefined) {
    errors.push("atomicSet.useCandidateOps=true requires candidatePlan — the server-side payload is the audited candidate's whole binding")
  }
  if (useCandidateOps === true && o.candidateOpsSha256 === undefined) {
    errors.push("atomicSet.useCandidateOps=true requires candidateOpsSha256 (copy the audited canonical ops sha256 from the candidate line)")
  }
  if (useCandidateOps !== true && o.candidateOpsSha256 !== undefined) {
    errors.push("atomicSet.candidateOpsSha256 is only meaningful with useCandidateOps=true (hand-written ops mode does not echo an audited payload)")
  }
  if (typeof o.planId !== "string" || !PATCH_ATOMIC_PLAN_ID_RE.test(o.planId)) {
    errors.push(`atomicSet.planId must be the merged plan's content-addressed planId (12 lowercase hex, the value computePlanId prints), got ${JSON.stringify(o.planId)}`)
  }
  let candidatePlan: PlanPatchAtomicCandidatePlan | undefined
  if (o.candidatePlan !== undefined) {
    const rawCandidate = o.candidatePlan
    if (rawCandidate === null || typeof rawCandidate !== "object" || Array.isArray(rawCandidate)) {
      errors.push("atomicSet.candidatePlan must be the tested candidate's full binding {sha256, planId, parentPlanId, diffSummary} (copy it from the route-audit composite binding line)")
    } else {
      const cp = rawCandidate as Record<string, unknown>
      const extraCp = Object.keys(cp).filter((k) => !["sha256", "planId", "parentPlanId", "diffSummary"].includes(k))
      if (extraCp.length > 0) {
        errors.push(`atomicSet.candidatePlan has unknown keys: ${extraCp.join(", ")} (allowed: sha256 / planId / parentPlanId / diffSummary)`)
      }
      if (typeof cp.sha256 !== "string" || !PATCH_ATOMIC_SHA256_RE.test(cp.sha256)) {
        errors.push(`atomicSet.candidatePlan.sha256 must be the tested plan file's sha256 (64 lowercase hex), got ${JSON.stringify(cp.sha256)}`)
      }
      if (typeof cp.planId !== "string" || !PATCH_ATOMIC_PLAN_ID_RE.test(cp.planId)) {
        errors.push(`atomicSet.candidatePlan.planId must be the tested plan's content-addressed planId (12 lowercase hex), got ${JSON.stringify(cp.planId)}`)
      }
      const parentRaw = cp.parentPlanId
      if (!(parentRaw === null || (typeof parentRaw === "string" && PATCH_ATOMIC_PLAN_ID_RE.test(parentRaw)))) {
        errors.push(`atomicSet.candidatePlan.parentPlanId must be a 12-hex planId or null (the plan the tested candidate replaced), got ${JSON.stringify(parentRaw)}`)
      }
      const diff = cp.diffSummary === undefined
        ? (errors.push("atomicSet.candidatePlan.diffSummary is required — the tested candidate's leaf-level diff summary is part of the package binding; copy it from the route-audit composite binding line"), null)
        : atomicDiffSummaryOf(cp.diffSummary, "atomicSet.candidatePlan.diffSummary", errors)
      if (diff !== null && typeof cp.sha256 === "string" && typeof cp.planId === "string" && (parentRaw === null || typeof parentRaw === "string")) {
        candidatePlan = {
          sha256: cp.sha256,
          planId: cp.planId,
          parentPlanId: parentRaw as string | null,
          diffSummary: diff,
        }
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    atomicSet: {
      planId: o.planId as string,
      ...(candidatePlan !== undefined ? { candidatePlan } : {}),
      ...(useCandidateOps === true ? { useCandidateOps: true } : {}),
      ...(o.candidateOpsSha256 !== undefined ? { candidateOpsSha256: o.candidateOpsSha256 as string } : {}),
    },
  }
}

// ── Phase 2 复合编辑 op 的解析与预检辅助 ─────────────────────────────────────

/** `split_rule.children[]` 的字段闭集（= DecisionRuleV1 合法字段） */
const SPLIT_CHILD_KEYS: ReadonlySet<string> = new Set(["priority", "when", "then", "thenFallbacks", "reason", "sets", "setsTurn", "insertBefore"])

/** `sets` / `setsTurn` 的形状（旗名词表与语义由合并后的 validateGamePlan / lintPlan 兜） */
function flagNameListIssueOf(raw: unknown, key: string, where: string): string | null {
  if (raw === undefined) return null
  if (!Array.isArray(raw)) return `${where}.${key} must be an array of flag names (got ${typeof raw})`
  for (const [i, name] of raw.entries()) {
    if (typeof name !== "string" || name.length === 0) {
      return `${where}.${key}[${i}] must be a non-empty flag-name string (got ${JSON.stringify(name)})`
    }
  }
  return null
}

/**
 * 方向一（`thenFallbacks`）patch 载荷的形状级校验与克隆。
 * 语义（`then` 规格、defId 归属、旗名词表）由合并后的 `validateGamePlan` 兜底；
 * 本模块只拒收明显畸形（非数组 / 空 / 超过 4 项 / 未知键 / 非对象 then / 非法旗标数组）。
 */
function parseThenFallbacksOf(raw: unknown, where: string): { ok: true; value?: ThenFallbackOptionV1[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true }
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${where}.thenFallbacks must be an array of fallback options {then, sets?, setsTurn?, reason?} (got ${typeof raw})` }
  }
  if (raw.length === 0 || raw.length > 4) {
    return { ok: false, error: `${where}.thenFallbacks must contain 1..4 options (got ${raw.length})` }
  }
  const out: ThenFallbackOptionV1[] = []
  for (let i = 0; i < raw.length; i++) {
    const itemPath = `${where}.thenFallbacks[${i}]`
    const item = raw[i]
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `${itemPath} must be an object {then, sets?, setsTurn?, reason?} (got ${typeof item})` }
    }
    const o = item as Record<string, unknown>
    const extra = Object.keys(o).filter((key) => !["then", "sets", "setsTurn", "reason"].includes(key))
    if (extra.length > 0) {
      return { ok: false, error: `${itemPath} has unknown keys: ${extra.join(", ")} (allowed: then / sets / setsTurn / reason)` }
    }
    if (o.then === null || typeof o.then !== "object" || Array.isArray(o.then)) {
      return { ok: false, error: `${itemPath}.then is required (an ActionSpecV1 object)` }
    }
    for (const key of ["sets", "setsTurn"] as const) {
      const issue = flagNameListIssueOf(o[key], key, itemPath)
      if (issue !== null) return { ok: false, error: issue }
      const list = o[key]
      if (Array.isArray(list)) {
        for (const [j, name] of list.entries()) {
          if (typeof name !== "string" || !PLAN_FLAG_NAME_RE.test(name)) {
            return { ok: false, error: `${itemPath}.${key}[${j}] must be a flag name matching ^[A-Za-z][A-Za-z0-9_]{0,31}$ (got ${JSON.stringify(name)})` }
          }
        }
      }
    }
    if (o.reason !== undefined && (typeof o.reason !== "string" || o.reason.length === 0)) {
      return { ok: false, error: `${itemPath}.reason must be a non-empty string when provided` }
    }
    out.push({
      then: structuredClone(o.then) as ActionSpecV1,
      ...(o.sets !== undefined ? { sets: [...(o.sets as string[])] } : {}),
      ...(o.setsTurn !== undefined ? { setsTurn: [...(o.setsTurn as string[])] } : {}),
      ...(o.reason !== undefined ? { reason: o.reason as string } : {}),
    })
  }
  return { ok: true, value: out }
}

/** 解析并校验一条 `split_rule` 子规则（形状级；语义由 validateGamePlan 兜） */
function parseSplitChild(raw: unknown, path: string): { ok: true; child: PatchRuleChild } | { ok: false; error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `${path} must be an object {priority, then, when?, reason?, sets?, setsTurn?, insertBefore?}` }
  }
  const c = raw as Record<string, unknown>
  const extra = Object.keys(c).filter((k) => !SPLIT_CHILD_KEYS.has(k))
  if (extra.length > 0) {
    return { ok: false, error: `${path} has unknown keys: ${extra.join(", ")} (allowed: priority / when / then / reason / sets / setsTurn / insertBefore)` }
  }
  if (typeof c.priority !== "number" || !Number.isFinite(c.priority)) {
    return { ok: false, error: `${path}.priority is required (a finite number — each child is located by its own priority in the chain)` }
  }
  if (c.then === null || typeof c.then !== "object" || Array.isArray(c.then)) {
    return { ok: false, error: `${path}.then is required (an ActionSpecV1 object)` }
  }
  if (c.when !== undefined && !Array.isArray(c.when)) {
    return { ok: false, error: `${path}.when must be an array of conditions (outer array = conjunction; omit or [] for always true)` }
  }
  if (c.reason !== undefined && (typeof c.reason !== "string" || c.reason.length === 0)) {
    return { ok: false, error: `${path}.reason must be a non-empty string when provided (omit it to inherit the split op's reason)` }
  }
  for (const key of ["sets", "setsTurn"] as const) {
    const issue = flagNameListIssueOf(c[key], key, path)
    if (issue !== null) return { ok: false, error: issue }
  }
  const fallbacks = parseThenFallbacksOf(c.thenFallbacks, path)
  if (!fallbacks.ok) return fallbacks
  if (c.insertBefore !== undefined && (typeof c.insertBefore !== "string" || !INSERT_BEFORE_RE.test(c.insertBefore))) {
    return { ok: false, error: `${path}.insertBefore is invalid: ${JSON.stringify(c.insertBefore)} (expected "global:<priority>", "phase:<phaseId>:<priority>", or "intent:<intentId>:<priority>")` }
  }
  return {
    ok: true,
    child: {
      priority: c.priority,
      ...(c.when !== undefined ? { when: structuredClone(c.when) as WhenConditionV1[] } : {}),
      then: structuredClone(c.then) as ActionSpecV1,
      ...(fallbacks.value !== undefined ? { thenFallbacks: fallbacks.value } : {}),
      ...(c.reason !== undefined ? { reason: c.reason as string } : {}),
      ...(c.sets !== undefined ? { sets: [...(c.sets as string[])] } : {}),
      ...(c.setsTurn !== undefined ? { setsTurn: [...(c.setsTurn as string[])] } : {}),
      ...(c.insertBefore !== undefined ? { insertBefore: c.insertBefore as string } : {}),
    },
  }
}

/**
 * `split_rule` 子规则的优先级唯一性：彼此不重复，且不与同链**剩余**规则撞号。
 * 目标自身被原位替换，因此它的旧 priority 可被子规则复用。
 */
function splitChildPriorityIssuesOf(
  chain: readonly DecisionRuleV1[],
  targetPriority: number,
  children: readonly PatchRuleChild[],
  where: string,
): string[] {
  const out: string[] = []
  const seen = new Map<number, number>()
  children.forEach((child, j) => {
    const prev = seen.get(child.priority)
    if (prev !== undefined) {
      out.push(`${where}.children[${j}].priority ${child.priority} duplicates ${where}.children[${prev}].priority — each replacement branch needs its own priority`)
    } else {
      seen.set(child.priority, j)
    }
  })
  children.forEach((child, j) => {
    const collision = chain.find((r) => r.priority === child.priority && r.priority !== targetPriority)
    if (collision !== undefined) {
      out.push(`${where}.children[${j}].priority ${child.priority} collides with an existing rule in the same chain — rule keys are keyed by priority, so the replacement must take a free priority (the target's old priority ${targetPriority} is free because the target is replaced in place)`)
    }
  })
  return out
}

/** `split_rule` 的预检 issue（优先级唯一性 + intent 局部规则不接受 insertBefore） */
function splitRuleIssuesOf(
  chain: readonly DecisionRuleV1[],
  targetPriority: number,
  children: readonly PatchRuleChild[],
  intentLocal: boolean,
  where: string,
): string[] {
  const out = splitChildPriorityIssuesOf(chain, targetPriority, children, where)
  if (intentLocal) {
    children.forEach((child, j) => {
      if (child.insertBefore !== undefined) {
        out.push(`${where}.children[${j}].insertBefore is only supported on floor rules (rules[] / phases[].rules[]), not on intent local rules — intent-local rules already run local-first`)
      }
    })
  }
  return out
}

/** `demote_to_intent` 的目标意图 id 列表（intentRefs 优先；兼容单目标别名 intentRef） */
function demoteIntentIdsOf(op: Extract<PlanPatchOp, { op: "demote_to_intent" }>): string[] {
  if (Array.isArray(op.intentRefs)) return op.intentRefs
  if (typeof op.intentRef === "string") return [op.intentRef]
  return []
}

/** `demote_to_intent` 的预检 issue（目标意图存在性 / 重复 / 目标 priority 撞号 / insertBefore 不可下沉） */
function demoteTargetIssuesOf(
  plan: GamePlanV1,
  op: Extract<PlanPatchOp, { op: "demote_to_intent" }>,
  target: DecisionRuleV1,
  where: string,
): string[] {
  const out: string[] = []
  const ids = demoteIntentIdsOf(op)
  if (ids.length === 0) {
    out.push(`${where}: demote_to_intent requires at least one target intent — pass intentRefs: ["<intent id>", …] (or intentRef: "<intent id>" for a single target)`)
    return out
  }
  const destPriority = op.priority ?? target.priority
  const seen = new Set<string>()
  for (const [j, id] of ids.entries()) {
    if (typeof id !== "string" || id.length === 0) {
      out.push(`${where}: intentRefs[${j}] must be a non-empty intent id`)
      continue
    }
    if (seen.has(id)) {
      out.push(`${where}: demote_to_intent lists intent "${id}" more than once — a rule key must stay unique inside the destination chain`)
      continue
    }
    seen.add(id)
    const intent = findIntent(plan, id)
    if (intent === undefined) {
      out.push(`${where}: demote_to_intent target intent "${id}" does not exist in the current tree (closed set; declare it with add_intent first or pick an existing intent)`)
      continue
    }
    if ((intent.rules ?? []).some((r) => r.priority === destPriority)) {
      out.push(`${where}: demote_to_intent would write intent:${id}:global:${destPriority}, which already exists in intent "${id}" — pass a free priority override or remove the colliding local rule first`)
    }
  }
  if (target.insertBefore !== undefined) {
    out.push(`${where}: demote_to_intent target rule carries insertBefore (${JSON.stringify(target.insertBefore)}), which is only supported on floor rules and cannot be written into intents[].rules[] — clear it first (revise insertBefore: null) or choose another rule`)
  }
  return out
}

/**
 * 产出规则的归因键：intent 局部规则按 canonical `intent:<id>:global:<p>`（WP1 的
 * evolutionV3 分层模式带层前缀，与 collectRuleKeys / trace 键面同源）；global/phase 走
 * ruleRefOf（层化 portfolio 带层前缀）。
 */
function producedRuleRefOf(
  scope: "global" | "phase",
  priority: number,
  layer: PatchLayerSpec | undefined,
  phaseId: string | undefined,
  intentId: string | undefined,
  evolutionV3: boolean,
): string {
  if (intentId !== undefined) {
    const canonical = formatRuleKey({ scope: "global", priority, layer: "intent", intentId })
    return evolutionV3 && layer !== undefined ? `${layerKeyOf(layer)}:${canonical}` : canonical
  }
  return ruleRefOf(scope === "global" ? "global" : phaseId!, priority, layer)
}

/** 构造一条 split 子规则的 DecisionRule（reason 缺省继承 op.reason；字段顺序确定） */
function splitChildRuleOf(child: PatchRuleChild, fallbackReason: string): DecisionRuleV1 {
  const rule: DecisionRuleV1 = { priority: child.priority, then: structuredClone(child.then), reason: child.reason ?? fallbackReason }
  if (child.when !== undefined) rule.when = structuredClone(child.when)
  if (child.thenFallbacks !== undefined) rule.thenFallbacks = structuredClone(child.thenFallbacks)
  if (child.sets !== undefined) rule.sets = [...child.sets]
  if (child.setsTurn !== undefined) rule.setsTurn = [...child.setsTurn]
  if (child.insertBefore !== undefined) rule.insertBefore = child.insertBefore
  return rule
}

/**
 * 纯函数：解析 patch 命令载荷（结构级，不查封闭集合）。
 * 未知 op 类型 / 未知键 → 报错（防静默丢弃越界意图）。
 *
 * `atomicSet`（P1-7）走独立上限（`MAX_ATOMIC_SET_OPS`）：整组一次提交，普通 patch 仍按
 * `maxOps`（默认 8）限流；不带该键的旧输入解析结果与旧行为逐字节一致。
 *
 * `anchorIndex`（t1，可选）：**当前工作树的有效引用索引**。本函数没有树，形态级错误
 * （`general:47` 这类无法解析的 ruleRef / 插入锚点）要给出「正确形态 + 树上真实存在的键」
 * 就必须由调用方带进来。缺省 ⇒ 错误文案逐字节等于旧实现（错误文本里不出现任何候选）。
 *
 * `evolutionV3`（WP1，可选）：true ⇒ 额外接受**分层意图键**
 * `general:intent:<id>:…` / `single:<label>:intent:<id>:…`（portfolio 目标的意图局部
 * 修补通道）。缺省/false ⇒ 这些键照旧判非法（旧行为逐字节不变）。
 * **必须与 `applyPlanPatch` 的同名开关同值**，否则解析接受、应用拒绝。
 */
export function parsePlanPatchCommand(
  payload: unknown,
  opts?: { maxOps?: number; anchorIndex?: PatchAnchorIndex; evolutionV3?: boolean; evolutionV4?: boolean; frozenPatchMode?: FrozenPatchMode; allowLocalSearch?: boolean; onlyLocalSearch?: boolean },
): { ok: true; cmd: PlanPatchCommand } | { ok: false; errors: string[] } {
  const refOpts: { evolutionV3?: boolean; allowScriptStep?: boolean } = {
    ...(opts?.evolutionV3 === true ? { evolutionV3: true } : {}),
  }
  const errors: string[] = []
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, errors: ["the patch payload must be an object (with an ops array)"] }
  }
  const o = payload as Record<string, unknown>
  if (opts?.frozenPatchMode && (o.atomicSet !== undefined || o.predictions !== undefined)) return { ok: false, errors: ["frozen patch commands cannot replace predictions or apply an atomicSet"] }
  const unknownKeys = Object.keys(o).filter((k) => !["ops", "predictionPostmortem", "predictions", "atomicSet"].includes(k))
  if (unknownKeys.length > 0) {
    errors.push(`patch has unknown keys: ${unknownKeys.join(", ")} (patch only accepts ops / predictionPostmortem / predictions / atomicSet)`)
  }
  const hasAtomicSet = o.atomicSet !== undefined
  let atomicSet: PlanPatchAtomicSet | undefined
  if (hasAtomicSet) {
    const parsedAtomic = parsePlanPatchAtomicSet(o.atomicSet)
    if (!parsedAtomic.ok) return { ok: false, errors: parsedAtomic.errors }
    atomicSet = parsedAtomic.atomicSet
  }
  const useCandidateOps = atomicSet?.useCandidateOps === true
  if (useCandidateOps) {
    // 服务端候选 payload 模式：模型不得同时传 ops（即使空数组也算转录冲突）。
    if (o.ops !== undefined) {
      errors.push("atomicSet.useCandidateOps=true: do not send \"ops\" — the harness applies the audited candidate op group server-side; remove ops (and any predictions that differ from the audited payload)")
      return { ok: false, errors }
    }
  } else if (!Array.isArray(o.ops) || o.ops.length === 0) {
    errors.push("patch.ops must be a non-empty array")
    return { ok: false, errors }
  }
  const maxOps = hasAtomicSet ? MAX_ATOMIC_SET_OPS : (opts?.maxOps ?? 8)
  if (!useCandidateOps && (o.ops as unknown[]).length > maxOps) {
    errors.push(hasAtomicSet
      ? `an atomicSet submission accepts at most ${MAX_ATOMIC_SET_OPS} ops (got ${(o.ops as unknown[]).length}) — the whole group must land in one commit; a larger package indicates the ops are not the minimal package diff`
      : `a single patch command accepts at most ${maxOps} ops (got ${(o.ops as unknown[]).length}) — submit several patch commands; rules that are not touched are kept by default`)
    return { ok: false, errors }
  }
  const ops: PlanPatchOp[] = []
  const rawOps = useCandidateOps ? [] : (o.ops as unknown[])
  rawOps.forEach((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`ops[${i}] must be an object`)
      return
    }
    const ro = raw as Record<string, unknown>
    const kind = ro.op
    const baseKeys = opts?.frozenPatchMode ? frozenOpKeys(opts.frozenPatchMode) : opts?.evolutionV4 ? V4_OP_KEYS : OP_KEYS
    const keys = opts?.onlyLocalSearch
      ? { revise_local_search: LOCAL_SEARCH_OP_KEYS }
      : opts?.allowLocalSearch
        ? { ...baseKeys, revise_local_search: LOCAL_SEARCH_OP_KEYS }
        : baseKeys
    const allowed = typeof kind === "string" && Object.hasOwn(keys, kind) ? keys[kind] : undefined
    if (!allowed) {
      errors.push(opts?.frozenPatchMode
        ? `ops[${i}].op ${String(kind)} is not allowed in a frozen ${opts.frozenPatchMode} patch (allowed: ${Object.keys(keys).join(" / ")})`
        : `ops[${i}].op is unknown: ${String(kind)} (allowed: ${OP_NAMES}${opts?.evolutionV4 ? " / revise_hand_policy / revise_on_defeat_choose_active" : ""})`)
      return
    }
    const extra = Object.keys(ro).filter((k) => !allowed.has(k))
    if (extra.length > 0) {
      errors.push(`ops[${i}] (${String(kind)}) has unknown keys: ${extra.join(", ")} — allowed keys for ${String(kind)}: ${[...allowed].join(" / ")}`)
      // 旗标写侧（F1）是 patch 协议**结构上**不可表达的：`revise`/`add` 的字段白名单里没有
      // sets/setsTurn，而它们是 v1 schema 唯一的置位写侧（opening 三节也不接受）。
      // 单独说明，避免模型把规则字段误读成系统字段、也无法自我纠正到正确通道。
      const flagKeys = extra.filter((k) => k === "sets" || k === "setsTurn")
      if (flagKeys.length > 0) {
        errors.push(`ops[${i}] (${String(kind)}): ${flagKeys.join(" / ")} cannot be expressed as a patch op (a patch op can only rewrite when/then/reason on an existing rule); to change a flag writer, submit a full draft/final with the whole tree — in patch mode a full draft overwrites the merged patches, so add "overwritePatches": true to confirm, or fold the merged content into the draft`)
      }
      return
    }
    if (typeof ro.reason !== "string" || ro.reason.length === 0) {
      errors.push(`ops[${i}].reason is required (it enters the verdicts audit chain)`)
      return
    }
    const base: PatchOpBase = {
      reason: ro.reason,
      falsifiableClaim: typeof ro.falsifiableClaim === "string" || ro.falsifiableClaim === null ? (ro.falsifiableClaim as string | null) : undefined,
    }
    if (kind === "revise" || kind === "remove") {
      const parsedRef = parseRuleRef(ro.ruleRef, refOpts)
      if (!parsedRef) {
        // opening:0 是合法的 trace/verdict **锚点**键（collectRuleKeys 在计划有条目时纳入），
        // 但三节无 priority、按数组序求值 ⇒ 不是 revise/remove 的可定位目标。单独指路，
        // 避免模型读到「ruleRef is invalid」后放弃表达开局路线级反事实（2026-09-21 B 线）。
        const asKey = typeof ro.ruleRef === "string" ? parseRuleKey(ro.ruleRef) : null
        if (asKey?.scope === "opening" && asKey.added !== true) {
          errors.push(`ops[${i}].ruleRef ${String(ro.ruleRef)} addresses the opening section as a whole (its entries carry no priority and are evaluated in array order), so ${String(kind)} cannot target it — rewrite one opening section with the revise_opening op instead: {"op":"revise_opening","section":"chooseActive"|"mulligan"|"reroll","entries":[…],"reason":"…"} (entries replaces that whole section; null clears it)`)
          return
        }
        const hint = typeof ro.ruleRef === "string" ? anchorHintOf(opts?.anchorIndex, { raw: ro.ruleRef, role: "ruleRef" }) : ""
        errors.push(`ops[${i}].ruleRef is invalid: ${String(ro.ruleRef)} (e.g. global:5 / phase:burst:20)${hint}`)
        return
      }
      if (kind === "revise") {
        const badFlagKeys: string[] = []
        if (ro.sets !== undefined && ro.sets !== null) badFlagKeys.push("sets")
        if (ro.setsTurn !== undefined && ro.setsTurn !== null) badFlagKeys.push("setsTurn")
        if (badFlagKeys.length > 0) {
          errors.push(`ops[${i}] (revise): ${badFlagKeys.join(" / ")} cannot be set in a patch op (only null is allowed on revise to clear a dead flag writer; to add or rewrite flag writers, submit a full draft/final with "overwritePatches": true)`)
          return
        }
        let thenFallbacks: ThenFallbackOptionV1[] | null | undefined
        if (ro.thenFallbacks !== undefined) {
          if (ro.thenFallbacks === null) {
            thenFallbacks = null
          } else {
            const parsedFallbacks = parseThenFallbacksOf(ro.thenFallbacks, `ops[${i}]`)
            if (!parsedFallbacks.ok) {
              errors.push(parsedFallbacks.error)
              return
            }
            thenFallbacks = parsedFallbacks.value
          }
        }
        if (ro.when === undefined && ro.then === undefined && ro.thenFallbacks === undefined && ro.insertBefore === undefined && ro.sets !== null && ro.setsTurn !== null) {
          errors.push(`ops[${i}]: revise must provide at least one of when, then, thenFallbacks, insertBefore, sets: null, or setsTurn: null`)
          return
        }
        if (ro.insertBefore !== undefined && ro.insertBefore !== null) {
          // WP1：判据走解析结果的意图维度（旧判据是 `ruleRef.startsWith("intent:")`，
          // 分层形态 `general:intent:…` 不以 intent: 开头 ⇒ 会漏判）
          if (parsedRef.intentId !== undefined) {
            errors.push(`ops[${i}].insertBefore is only supported on floor rules (rules[] / phases[].rules[]), not on intent local rules (${String(ro.ruleRef)})`)
            return
          }
          if (typeof ro.insertBefore !== "string" || !INSERT_BEFORE_RE.test(ro.insertBefore)) {
            errors.push(`ops[${i}].insertBefore is invalid: ${JSON.stringify(ro.insertBefore)} (expected "global:<priority>", "phase:<phaseId>:<priority>", or "intent:<intentId>:<priority>", or null to remove)`)
            return
          }
        }
        ops.push({
          op: "revise",
          ruleRef: ro.ruleRef as string,
          when: ro.when as WhenConditionV1[] | undefined,
          then: ro.then as ActionSpecV1 | undefined,
          ...(thenFallbacks !== undefined ? { thenFallbacks } : {}),
          ...(ro.insertBefore !== undefined ? { insertBefore: ro.insertBefore as string | null } : {}),
          ...(ro.sets === null ? { sets: null } : {}),
          ...(ro.setsTurn === null ? { setsTurn: null } : {}),
          ...base,
        })
      } else {
        ops.push({ op: "remove", ruleRef: ro.ruleRef as string, ...base })
      }
      return
    }
    if (kind === "add") {
      if (!ro.then || typeof ro.then !== "object") {
        errors.push(`ops[${i}]: add requires then`)
        return
      }
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>"; label non-empty and without ':')`)
        return
      }
      if (ro.scope !== undefined && (typeof ro.scope !== "string" || ro.scope.length === 0)) {
        // M13：scope 是**裸 phaseId**，ruleRef 才是 `phase:<id>:<p>`——报错必须带正例，
        // 否则模型只会反复试错（实测见 addScopeIssue 头注）。
        errors.push(`ops[${i}].scope must be a non-empty string — "global" (the default) or a **bare** phaseId such as "early_game" (the "phase:" prefix belongs to ruleRef: "phase:early_game:20", not to scope)`)
        return
      }
      const scopeName = (ro.scope as string | undefined) ?? "global"
      // 位置锚点的层归属（t1）：add.layer 是**对层语义的唯一声明**，位置引用本身可以省略
      // 层前缀（层内引用）⇒ 诊断按 add.layer 归层；没给 layer（单树 / 旧输入）⇒ 层不明。
      const addLayerSpec = parseLayerSpec(ro.layer) ?? undefined
      const addLayerKey = addLayerSpec !== undefined ? layerKeyOf(addLayerSpec) : undefined
      let position: PatchPosition = "end"
      if (ro.position !== undefined) {
        if (ro.position === "start" || ro.position === "end") {
          position = ro.position
        } else if (typeof ro.position === "object" && ro.position !== null) {
          const p = ro.position as Record<string, unknown>
          const extraPos = Object.keys(p).filter((k) => k !== "before" && k !== "after")
          if (extraPos.length > 0) {
            errors.push(`ops[${i}].position has unknown keys: ${extraPos.join(", ")} (allowed: before / after)`)
            return
          }
          if (p.before !== undefined && p.after !== undefined) {
            errors.push(`ops[${i}].position must not carry both before and after (they are mutually exclusive insertion points — pick the one anchor rule you want)`)
            return
          }
          if (typeof p.before === "string" && !parseRuleRef(p.before, refOpts)) {
            const hint = anchorHintOf(opts?.anchorIndex, { raw: p.before, role: "position", ...(addLayerKey !== undefined ? { layerKey: addLayerKey } : {}), scope: scopeName === "global" ? "global" : "phase", ...(scopeName !== "global" ? { phaseId: scopeName } : {}) })
            errors.push(`ops[${i}].position.before has an invalid ruleRef: ${p.before}${hint}`)
            return
          }
          if (typeof p.after === "string" && !parseRuleRef(p.after, refOpts)) {
            const hint = anchorHintOf(opts?.anchorIndex, { raw: p.after, role: "position", ...(addLayerKey !== undefined ? { layerKey: addLayerKey } : {}), scope: scopeName === "global" ? "global" : "phase", ...(scopeName !== "global" ? { phaseId: scopeName } : {}) })
            errors.push(`ops[${i}].position.after has an invalid ruleRef: ${p.after}${hint}`)
            return
          }
          if (typeof p.before !== "string" && typeof p.after !== "string") {
            errors.push(`ops[${i}].position in object form requires before or after`)
            return
          }
          position = p.before !== undefined ? { before: p.before as string } : { after: p.after as string }
          // M5：位置引用必须与新规则落在同一条链（intent 内添加另走下面的 intentRef 检查）
          if (ro.intentRef === undefined) {
            const scopeIssues = addPositionScopeIssues(scopeName, position, `ops[${i}]`)
            if (scopeIssues.length > 0) {
              errors.push(...scopeIssues)
              return
            }
          }
        } else {
          errors.push(`ops[${i}].position is invalid: ${JSON.stringify(ro.position)} ("start" / "end" / {before} / {after})`)
          return
        }
      }
      // 意图内添加（P3）：intentRef 给定时 scope 只能是 "global"（意图内单作用域）
      if (ro.intentRef !== undefined) {
        if (typeof ro.intentRef !== "string" || ro.intentRef.length === 0) {
          errors.push(`ops[${i}].intentRef must be a non-empty intent id`)
          return
        }
        if (ro.scope !== undefined && ro.scope !== "global") {
          errors.push(`ops[${i}]: add.intentRef targets the intent-local single scope — scope must be omitted or "global" (got ${String(ro.scope)})`)
          return
        }
        if (ro.position !== undefined && typeof ro.position === "object" && ro.position !== null) {
          const p = ro.position as Record<string, unknown>
          const posRef = typeof p.before === "string" ? p.before : (typeof p.after === "string" ? p.after : null)
          const parsed = posRef !== null ? parseRuleRef(posRef, refOpts) : null
          if (parsed !== null && parsed.intentId !== ro.intentRef) {
            errors.push(`ops[${i}].position must reference a rule inside the same intent (${String(ro.intentRef)}; got ${String(posRef)})`)
            return
          }
        }
      }
      if (ro.insertBefore !== undefined) {
        if (typeof ro.intentRef === "string" && ro.intentRef.length > 0) {
          errors.push(`ops[${i}].insertBefore is only supported on floor rules (rules[] / phases[].rules[]), not on intent-local add with intentRef="${ro.intentRef}"`)
          return
        }
        if (typeof ro.insertBefore !== "string" || !INSERT_BEFORE_RE.test(ro.insertBefore)) {
          errors.push(`ops[${i}].insertBefore is invalid: ${JSON.stringify(ro.insertBefore)} (expected "global:<priority>", "phase:<phaseId>:<priority>", or "intent:<intentId>:<priority>")`)
          return
        }
      }
      const parsedAddFallbacks = parseThenFallbacksOf(ro.thenFallbacks, `ops[${i}]`)
      if (!parsedAddFallbacks.ok) {
        errors.push(parsedAddFallbacks.error)
        return
      }
      ops.push({
        op: "add",
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        ...(ro.intentRef !== undefined ? { intentRef: ro.intentRef as string } : {}),
        scope: (ro.scope as string | undefined) ?? "global",
        position,
        when: ro.when as WhenConditionV1[] | undefined,
        then: ro.then as ActionSpecV1,
        ...(parsedAddFallbacks.value !== undefined ? { thenFallbacks: parsedAddFallbacks.value } : {}),
        ...(ro.insertBefore !== undefined ? { insertBefore: ro.insertBefore as string } : {}),
        ...base,
      })
      return
    }
    if (kind === "revise_opening") {
      if (typeof ro.section !== "string" || !OPENING_SECTIONS.has(ro.section)) {
        errors.push(`ops[${i}].section is invalid: ${String(ro.section)} (allowed: chooseActive / mulligan / reroll — one opening section per op)`)
        return
      }
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>"; label non-empty and without ':')`)
        return
      }
      // entries 必填：数组 = 整节替换，null = 清空该节（不做条目内部分应用）
      if (ro.entries !== null && !Array.isArray(ro.entries)) {
        errors.push(`ops[${i}].entries is required: an array of opening.${ro.section} entries (the whole section is replaced) or null to clear that section`)
        return
      }
      if (Array.isArray(ro.entries)) {
        const badIndex = ro.entries.findIndex((e) => e === null || typeof e !== "object" || Array.isArray(e))
        if (badIndex >= 0) {
          errors.push(`ops[${i}].entries[${badIndex}] must be an object (the fields of an opening.${ro.section} entry are in the plan schema spec; a malformed entry would be dropped by the server-side repair without telling you why)`)
          return
        }
      }
      ops.push({
        op: "revise_opening",
        section: ro.section as PatchOpeningSection,
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        entries: (ro.entries as unknown[] | null) ?? null,
        ...base,
      })
      return
    }
    // ── 顶层段 op（2026-10-11 修复批②：budget / values 整段替换；null = 删段）──
    if (kind === "revise_budget") {
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>"; label non-empty and without ':')`)
        return
      }
      // perTurn 必填：数组 = 整表替换，null = 删除整个 budget 段（不做条目内部分应用）
      if (ro.perTurn !== null && !Array.isArray(ro.perTurn)) {
        errors.push(`ops[${i}].perTurn is required: the whole budget.perTurn table (an array of {when, diceMax} entries) or null to remove the budget section entirely`)
        return
      }
      if (Array.isArray(ro.perTurn)) {
        // 空数组 = schema 硬拒（`budget.perTurn` 必须非空）。先在此指路到 `null`，
        // 否则模型会吃一条 validate 打回（形态摩擦，与 M13 的 scope 报错同动机）。
        if (ro.perTurn.length === 0) {
          errors.push(`ops[${i}].perTurn is an empty array, but a budget section requires a non-empty perTurn table (validateGamePlan rejects an empty one: an empty table means "no quota" and is not a legal shape) — pass null to remove the budget section instead`)
          return
        }
        const badIndex = ro.perTurn.findIndex((e) => e === null || typeof e !== "object" || Array.isArray(e))
        if (badIndex >= 0) {
          errors.push(`ops[${i}].perTurn[${badIndex}] must be an object {when, diceMax} (the budget entry shape is in the plan schema spec; the merged tree is re-validated by the same validateGamePlan a full draft goes through, and its report tells you which entry is illegal)`)
          return
        }
      }
      ops.push({
        op: "revise_budget",
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        perTurn: (ro.perTurn as PlanBudgetEntryV1[] | null) ?? null,
        ...base,
      })
      return
    }
    if (kind === "revise_values") {
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>"; label non-empty and without ':')`)
        return
      }
      // values 必填：对象 = 整表替换，null = 删除 values 段
      if (ro.values !== null && (typeof ro.values !== "object" || Array.isArray(ro.values))) {
        errors.push(`ops[${i}].values is required: the whole value table (an object mapping "defId:<defId>" / "tag:<tag>" to {value, perDie?}) or null to remove the values section`)
        return
      }
      ops.push({
        op: "revise_values",
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        values: ro.values === null ? null : structuredClone(ro.values) as Record<string, unknown>,
        ...base,
      })
      return
    }
    if (kind === "revise_roles") {
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>"; label non-empty and without ':')`)
        return
      }
      // roles 必填：对象 = 整段替换，null = 删除 roles 段（段内条目的合法性交给合并后的 validate/lint）
      if (ro.roles !== null && (typeof ro.roles !== "object" || Array.isArray(ro.roles))) {
        errors.push(`ops[${i}].roles is required: the whole roles section (an object with opening / carry / equipment / switchTriggers / skillChain) or null to remove the roles section`)
        return
      }
      ops.push({
        op: "revise_roles",
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        roles: ro.roles === null ? null : structuredClone(ro.roles) as Record<string, unknown>,
        ...base,
      })
      return
    }
    if (kind === "revise_local_search") {
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>")`)
        return
      }
      const layer = ro.layer === undefined ? {} : { layer: ro.layer as string }
      if (ro.localSearch !== null && (typeof ro.localSearch !== "object" || Array.isArray(ro.localSearch))) {
        errors.push(`ops[${i}].localSearch must be an object or null to remove localSearch`)
        return
      }
      ops.push({
        op: "revise_local_search",
        localSearch: ro.localSearch === null ? null : structuredClone(ro.localSearch) as LocalSearchV1,
        ...layer,
        ...base,
      })
      return
    }
    if (kind === "revise_hand_policy" || kind === "revise_on_defeat_choose_active") {
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>")`)
        return
      }
      const layer = ro.layer === undefined ? {} : { layer: ro.layer as string }
      if (kind === "revise_hand_policy") {
        if (ro.handPolicy !== null && (typeof ro.handPolicy !== "object" || Array.isArray(ro.handPolicy))) {
          errors.push(`ops[${i}].handPolicy must be a whole policy object or null to remove it`)
          return
        }
        ops.push({ op: kind, handPolicy: ro.handPolicy as HandPolicyV1 | null, ...layer, ...base })
      } else {
        if (ro.entries !== null && (!Array.isArray(ro.entries) || ro.entries.some(e => e === null || typeof e !== "object" || Array.isArray(e)))) {
          errors.push(`ops[${i}].entries must be an ordered array of replacement rules or null to remove onDefeatChooseActive`)
          return
        }
        ops.push({ op: kind, entries: ro.entries as DefeatChooseActiveRuleV1[] | null, ...layer, ...base })
      }
      return
    }
    if (kind === "revise_intent") {
      if (typeof ro.intentRef !== "string" || ro.intentRef.length === 0) {
        errors.push(`ops[${i}].intentRef is required (the target intent id)`)
        return
      }
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>")`)
        return
      }
      const editable = opts?.frozenPatchMode === "stage1" ? ["handPolicy"] : ["kind", "label", "entry_when", "entry_priority", "horizon", "success_when", "fail_when", "interrupt_when", ...(opts?.evolutionV4 ? V4_INTENT_KEYS : [])]
      if (editable.every((k) => ro[k] === undefined)) {
        errors.push(`ops[${i}]: revise_intent must provide at least one of ${editable.join(" / ")} (whole-field replacement; null clears an optional key)`)
        return
      }
      if (ro.entry_priority !== undefined && (typeof ro.entry_priority !== "number" || !Number.isFinite(ro.entry_priority))) {
        errors.push(`ops[${i}].entry_priority must be a finite number (larger wins the multi-entry arbitration)`)
        return
      }
      if (ro.phaseClass != null && !V4_STAGE_CLASSES.some(stage => stage === ro.phaseClass)) {
        errors.push(`ops[${i}].phaseClass must be opening, convert, close or null`)
        return
      }
      if (ro.handPolicy != null && (typeof ro.handPolicy !== "object" || Array.isArray(ro.handPolicy))) {
        errors.push(`ops[${i}].handPolicy must be a whole policy object or null`)
        return
      }
      if (ro.allowEarlyEndForInitiative != null && typeof ro.allowEarlyEndForInitiative !== "boolean") {
        errors.push(`ops[${i}].allowEarlyEndForInitiative must be a boolean or null`)
        return
      }
      ops.push({
        op: "revise_intent",
        ...(ro.phaseClass !== undefined ? { phaseClass: ro.phaseClass as PlanIntentV2["phaseClass"] | null } : {}),
        ...(ro.handPolicy !== undefined ? { handPolicy: ro.handPolicy as HandPolicyV1 | null } : {}),
        ...(ro.allowEarlyEndForInitiative !== undefined ? { allowEarlyEndForInitiative: ro.allowEarlyEndForInitiative as boolean | null } : {}),
        intentRef: ro.intentRef,
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        ...(ro.kind !== undefined ? { kind: ro.kind as IntentKindV2 | null } : {}),
        ...(ro.label !== undefined ? { label: ro.label as string | null } : {}),
        ...(ro.entry_when !== undefined ? { entry_when: ro.entry_when as WhenConditionV1[] | null } : {}),
        ...(ro.entry_priority !== undefined ? { entry_priority: ro.entry_priority } : {}),
        ...(ro.horizon !== undefined ? { horizon: ro.horizon as { min?: number; max?: number } | null } : {}),
        ...(ro.success_when !== undefined ? { success_when: ro.success_when as WhenConditionV1[] | null } : {}),
        ...(ro.fail_when !== undefined ? { fail_when: ro.fail_when as WhenConditionV1[] | null } : {}),
        ...(ro.interrupt_when !== undefined ? { interrupt_when: ro.interrupt_when as WhenConditionV1[] | null } : {}),
        ...base,
      })
      return
    }
    if (kind === "add_intent") {
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>")`)
        return
      }
      const intent = ro.intent
      if (intent === null || typeof intent !== "object" || Array.isArray(intent)) {
        errors.push(`ops[${i}]: add_intent requires an intent object {id, entry_priority, rules, …}`)
        return
      }
      const io = intent as Record<string, unknown>
      if (typeof io.id !== "string" || io.id.length === 0) {
        errors.push(`ops[${i}].intent.id is required (a non-empty intent id)`)
        return
      }
      if (typeof io.entry_priority !== "number" || !Number.isFinite(io.entry_priority)) {
        errors.push(`ops[${i}].intent.entry_priority is required (a finite number; entry arbitration is explicit, it is never defaulted)`)
        return
      }
      if (Array.isArray(io.rules)) {
        for (let ri = 0; ri < io.rules.length; ri++) {
          const rawRule = io.rules[ri]
          if (rawRule === null || typeof rawRule !== "object" || Array.isArray(rawRule)) continue
          const parsedRuleFallbacks = parseThenFallbacksOf(
            (rawRule as Record<string, unknown>).thenFallbacks,
            `ops[${i}].intent.rules[${ri}]`,
          )
          if (!parsedRuleFallbacks.ok) {
            errors.push(parsedRuleFallbacks.error)
            return
          }
        }
      }
      let position: PatchIntentPosition = "end"
      if (ro.position !== undefined) {
        if (ro.position === "start" || ro.position === "end") {
          position = ro.position
        } else if (typeof ro.position === "object" && ro.position !== null) {
          const p = ro.position as Record<string, unknown>
          if (typeof p.afterIntentRef !== "string" || p.afterIntentRef.length === 0) {
            errors.push(`ops[${i}].position in object form requires afterIntentRef (an existing intent id)`)
            return
          }
          position = { afterIntentRef: p.afterIntentRef }
        } else {
          errors.push(`ops[${i}].position is invalid: ${JSON.stringify(ro.position)} ("start" / "end" / {afterIntentRef})`)
          return
        }
      }
      ops.push({
        op: "add_intent",
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        position,
        intent: intent as PlanIntentV2,
        ...base,
      })
      return
    }
    if (kind === "remove_intent") {
      if (typeof ro.intentRef !== "string" || ro.intentRef.length === 0) {
        errors.push(`ops[${i}].intentRef is required (the target intent id)`)
        return
      }
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>")`)
        return
      }
      if (ro.inEdges !== undefined && ro.inEdges !== "remove" && ro.inEdges !== "keep") {
        errors.push(`ops[${i}].inEdges is invalid: ${String(ro.inEdges)} (allowed: "remove" | "keep"; omit it when the intent has no in-edges)`)
        return
      }
      ops.push({
        op: "remove_intent",
        intentRef: ro.intentRef,
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        ...(ro.inEdges !== undefined ? { inEdges: ro.inEdges as "remove" | "keep" } : {}),
        ...base,
      })
      return
    }
    if (kind === "revise_script") {
      const hasIntentRef = typeof ro.intentRef === "string" && ro.intentRef.length > 0
      const hasRuleRef = typeof ro.ruleRef === "string" && ro.ruleRef.length > 0
      if (hasIntentRef === hasRuleRef) {
        errors.push(`ops[${i}]: revise_script requires exactly one target — intentRef ("<intent id>") or ruleRef ("intent:<id>:script:<k>")`)
        return
      }
      if (ro.intentRef !== undefined && !hasIntentRef) {
        errors.push(`ops[${i}].intentRef is invalid: ${String(ro.intentRef)} (a non-empty intent id)`)
        return
      }
      if (ro.ruleRef !== undefined && !hasRuleRef) {
        errors.push(`ops[${i}].ruleRef is invalid: ${String(ro.ruleRef)} (a script step key "intent:<id>:script:<k>")`)
        return
      }
      if (hasRuleRef && parseRuleRef(ro.ruleRef, { ...refOpts, allowScriptStep: true })?.scope !== "script") {
        errors.push(`ops[${i}].ruleRef is invalid: ${String(ro.ruleRef)} (expected a script step key "intent:<id>:script:<k>": the key must carry the intent layer and the script scope — global/phase/plain-intent keys cannot address a script; use intentRef for a whole-intent target)`)
        return
      }
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>")`)
        return
      }
      if (ro.script === undefined) {
        errors.push(`ops[${i}].script is required: an object {steps, after_exhausted?} (whole-field replacement) or null to delete the key`)
        return
      }
      if (ro.script !== null && (typeof ro.script !== "object" || Array.isArray(ro.script))) {
        errors.push(`ops[${i}].script must be an object {steps, after_exhausted?} or null (got ${ro.script === null ? "null" : typeof ro.script})`)
        return
      }
      ops.push({
        op: "revise_script",
        ...(hasIntentRef ? { intentRef: ro.intentRef as string } : {}),
        ...(hasRuleRef ? { ruleRef: ro.ruleRef as string } : {}),
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        script: structuredClone(ro.script as unknown),
        ...base,
      })
      return
    }
    if (kind === "revise_edge") {
      if (typeof ro.from !== "string" || ro.from.length === 0) {
        errors.push(`ops[${i}].from is required (the source intent id)`)
        return
      }
      if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
        errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>")`)
        return
      }
      const edge = ro.edge
      if (edge === null || typeof edge !== "object" || Array.isArray(edge)) {
        errors.push(`ops[${i}].edge is required (the locating key {to, priority})`)
        return
      }
      const eo = edge as Record<string, unknown>
      if (typeof eo.to !== "string" || eo.to.length === 0 || typeof eo.priority !== "number" || !Number.isFinite(eo.priority)) {
        errors.push(`ops[${i}].edge must be {to: <intent id>, priority: <number>} (the exact locating key of an existing edge)`)
        return
      }
      if (ro.condition === undefined && ro.to === undefined && ro.priority === undefined) {
        errors.push(`ops[${i}]: revise_edge must change at least one of condition / to / priority`)
        return
      }
      if (ro.to !== undefined && (typeof ro.to !== "string" || ro.to.length === 0)) {
        errors.push(`ops[${i}].to must be a non-empty intent id (the new edge target)`)
        return
      }
      if (ro.priority !== undefined && (typeof ro.priority !== "number" || !Number.isFinite(ro.priority))) {
        errors.push(`ops[${i}].priority must be a finite number (larger is evaluated first)`)
        return
      }
      ops.push({
        op: "revise_edge",
        from: ro.from,
        ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
        edge: { to: eo.to, priority: eo.priority },
        ...(ro.condition !== undefined ? { condition: ro.condition as WhenConditionV1[] } : {}),
        ...(ro.to !== undefined ? { to: ro.to } : {}),
        ...(ro.priority !== undefined ? { priority: ro.priority } : {}),
        ...base,
      })
      return
    }
    // ── Phase 2 复合编辑 op（时间分桶遥测方案）──
    if (kind === "split_rule") {
      if (typeof ro.ruleRef !== "string" || ro.ruleRef.length === 0) {
        errors.push(`ops[${i}].ruleRef is required (the rule to split, e.g. global:5 / phase:burst:20 / intent:<id>:global:1)`)
        return
      }
      const parsedRef = parseRuleRef(ro.ruleRef, refOpts)
      if (!parsedRef) {
        const asKey = parseRuleKey(ro.ruleRef)
        if (asKey?.scope === "opening" && asKey.added !== true) {
          errors.push(`ops[${i}].ruleRef ${String(ro.ruleRef)} addresses the opening section as a whole (its entries carry no priority and are evaluated in array order), so split_rule cannot target it — rewrite one opening section with the revise_opening op instead`)
          return
        }
        const hint = anchorHintOf(opts?.anchorIndex, { raw: ro.ruleRef, role: "ruleRef" })
        errors.push(`ops[${i}].ruleRef is invalid: ${String(ro.ruleRef)} (e.g. global:5 / phase:burst:20 / intent:<id>:global:1)${hint}`)
        return
      }
      if (!Array.isArray(ro.children)) {
        errors.push(`ops[${i}].children is required: an array of at least 2 replacement rules, each {priority, then, when?, reason?, sets?, setsTurn?, insertBefore?} (split_rule replaces the target rule in place)`)
        return
      }
      if (ro.children.length < 2) {
        errors.push(`ops[${i}].children must contain at least 2 replacement rules (got ${ro.children.length}) — split_rule splits one rule into mutually exclusive branches; for a single replacement use revise`)
        return
      }
      const children: PatchRuleChild[] = []
      let childrenOk = true
      ro.children.forEach((rawChild, j) => {
        const parsedChild = parseSplitChild(rawChild, `ops[${i}].children[${j}]`)
        if (!parsedChild.ok) {
          errors.push(parsedChild.error)
          childrenOk = false
          return
        }
        children.push(parsedChild.child)
      })
      if (!childrenOk) return
      const seenPriorities = new Map<number, number>()
      let duplicatePriority = false
      children.forEach((child, j) => {
        const prev = seenPriorities.get(child.priority)
        if (prev !== undefined) {
          errors.push(`ops[${i}].children[${j}].priority ${child.priority} duplicates ops[${i}].children[${prev}].priority — each replacement branch needs its own priority`)
          duplicatePriority = true
        } else {
          seenPriorities.set(child.priority, j)
        }
      })
      if (duplicatePriority) return
      if (parsedRef.intentId !== undefined) {
        const withInsertBefore = children.findIndex((child) => child.insertBefore !== undefined)
        if (withInsertBefore >= 0) {
          errors.push(`ops[${i}].children[${withInsertBefore}].insertBefore is only supported on floor rules (rules[] / phases[].rules[]), not on intent local rules (${String(ro.ruleRef)})`)
          return
        }
      }
      ops.push({ op: "split_rule", ruleRef: ro.ruleRef, children, ...base })
      return
    }
    if (kind === "demote_to_intent") {
      if (typeof ro.ruleRef !== "string" || ro.ruleRef.length === 0) {
        errors.push(`ops[${i}].ruleRef is required (the top-level global rules[] rule to demote, e.g. global:5)`)
        return
      }
      const parsedRef = parseRuleRef(ro.ruleRef, refOpts)
      if (!parsedRef) {
        const asKey = parseRuleKey(ro.ruleRef)
        if (asKey?.scope === "opening" && asKey.added !== true) {
          errors.push(`ops[${i}].ruleRef ${String(ro.ruleRef)} addresses the opening section as a whole (its entries carry no priority and are evaluated in array order), so demote_to_intent cannot target it — demote_to_intent only moves/copies top-level global rules[] entries`)
          return
        }
        const hint = anchorHintOf(opts?.anchorIndex, { raw: ro.ruleRef, role: "ruleRef" })
        errors.push(`ops[${i}].ruleRef is invalid: ${String(ro.ruleRef)} (e.g. global:5; a portfolio target uses general:global:5 / single:<label>:global:5)${hint}`)
        return
      }
      if (parsedRef.scope !== "global" || parsedRef.intentId !== undefined) {
        errors.push(`ops[${i}].ruleRef ${String(ro.ruleRef)} is not a top-level global rules[] rule — demote_to_intent only moves/copies global:<priority>; phase and intent-local rules must be edited with revise/remove`)
        return
      }
      const hasRefs = ro.intentRefs !== undefined
      const hasRef = ro.intentRef !== undefined
      if (hasRefs === hasRef) {
        errors.push(`ops[${i}]: demote_to_intent requires exactly one of intentRefs (a non-empty array of target intent ids) or intentRef (a single target intent id)`)
        return
      }
      let intentRefs: string[]
      if (hasRefs) {
        if (!Array.isArray(ro.intentRefs) || ro.intentRefs.length === 0) {
          errors.push(`ops[${i}].intentRefs must be a non-empty array of intent ids`)
          return
        }
        if (ro.intentRefs.some((id) => typeof id !== "string" || id.length === 0)) {
          errors.push(`ops[${i}].intentRefs entries must be non-empty intent id strings`)
          return
        }
        intentRefs = [...(ro.intentRefs as string[])]
      } else {
        if (typeof ro.intentRef !== "string" || ro.intentRef.length === 0) {
          errors.push(`ops[${i}].intentRef must be a non-empty intent id`)
          return
        }
        intentRefs = [ro.intentRef]
      }
      if (new Set(intentRefs).size !== intentRefs.length) {
        errors.push(`ops[${i}].intentRefs lists the same intent id more than once — one destination chain cannot receive two rules at the same priority`)
        return
      }
      if (ro.copy !== undefined && typeof ro.copy !== "boolean") {
        errors.push(`ops[${i}].copy must be a boolean (omit for move, true to keep the global rule)`)
        return
      }
      if (ro.priority !== undefined && (typeof ro.priority !== "number" || !Number.isFinite(ro.priority))) {
        errors.push(`ops[${i}].priority must be a finite number (the priority of the demoted rule inside every target intent; omit to keep the original priority)`)
        return
      }
      if (ro.when !== undefined && !Array.isArray(ro.when)) {
        errors.push(`ops[${i}].when must be an array of extra conditions (they are conjoined after the original when)`)
        return
      }
      ops.push({
        op: "demote_to_intent",
        ruleRef: ro.ruleRef,
        intentRefs,
        ...(ro.copy !== undefined ? { copy: ro.copy as boolean } : {}),
        ...(ro.priority !== undefined ? { priority: ro.priority as number } : {}),
        ...(ro.when !== undefined ? { when: structuredClone(ro.when) as WhenConditionV1[] } : {}),
        ...base,
      })
      return
    }
    // set_fallback
    if (typeof ro.policy !== "string" || !FALLBACK_POLICIES.has(ro.policy)) {
      errors.push(`ops[${i}].policy is invalid: ${String(ro.policy)} (allowed: baseline / conservative / declare_end)`)
      return
    }
    if (ro.layer !== undefined && !parseLayerSpec(ro.layer)) {
      errors.push(`ops[${i}].layer is invalid: ${String(ro.layer)} ("general" or "single:<label>"; label non-empty and without ':')`)
      return
    }
    ops.push({
      op: "set_fallback",
      policy: ro.policy,
      ...(ro.layer !== undefined ? { layer: ro.layer as string } : {}),
      ...base,
    })
  })
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    cmd: {
      ops,
      ...(atomicSet !== undefined ? { atomicSet } : {}),
      predictionPostmortem: typeof o.predictionPostmortem === "string" ? o.predictionPostmortem : undefined,
      predictions: o.predictions as PlanPatchCommand["predictions"],
    },
  }
}

/** 层键字符串（"general" 或 "single:<label>"；verdicts/错误信息的带层引用） */
function layerKeyOf(layer: PatchLayerSpec): string {
  return layer.kind === "general" ? "general" : `single:${layer.label}`
}

/** 插入点引用的显示名（意图内规则用 `intent:<id>:global:<p>`；其余沿用层前缀口径） */
function positionRefLabel(scope: string, priority: number, layer: PatchLayerSpec | undefined, intentId?: string): string {
  if (intentId !== undefined) return formatRuleKey({ scope: "global", priority, layer: "intent", intentId })
  return ruleRefOf(scope, priority, layer)
}

/**
 * add.position 的 scope 一致性（M5）：位置引用必须与 `add.scope` 指向**同一条规则链**
 * （`global:<p>` ↔ scope "global"；`phase:<id>:<p>` ↔ scope = 同一个 phaseId）。
 * 返回错误文案（空 = 通过），文案同时打印请求 scope 与引用 scope。
 * 引用本身非法（解析失败 / `add:` 前缀 / opening）由各自的既有检查负责，这里只比对 scope。
 *
 * t1：带 `opts.anchorIndex` 时追加**请求链的可用锚点**（最近几条，含动作/卡）——模型撞这条
 * 报错时的真实困境是「知道要插在哪条链，但不知道那条链上现在有哪些键」（删/增规则后漂移）。
 */
function addPositionScopeIssues(
  scope: string,
  position: PatchPosition,
  where: string,
  opts?: { anchorIndex?: PatchAnchorIndex; layerKey?: string },
): string[] {
  if (position === "start" || position === "end") return []
  const posRef = "before" in position ? position.before : position.after
  const parsed = parseRuleRef(posRef)
  if (parsed === null) return []
  const refScope = parsed.scope === "global" ? "global" : parsed.phaseId!
  if (refScope === scope) return []
  // M13：`scope:"phase:burst"`（照 ruleRef 形态写的）会先撞这条 M5 报错——只说「不同链」
  // 不足以让模型看出 scope 形态错了，故这里一并给出裸 phaseId 正例。
  const bare = barePhaseIdHint(scope)
  const hint = anchorHintOf(opts?.anchorIndex, {
    raw: posRef,
    role: "position",
    ...(opts?.layerKey !== undefined ? { layerKey: opts.layerKey } : {}),
    scope: scope === "global" ? "global" : "phase",
    ...(scope !== "global" ? { phaseId: scope } : {}),
    priority: parsed.priority,
  })
  return [`${where}: add.position reference ${posRef} lives in a different chain than the new rule (requested scope "${scope}", reference scope "${refScope}") — the insertion point must be a rule of the same chain${bare}${hint}`]
}

/** `scope:"phase:<id>"` 的裸 phaseId 正例提示（其它形态 = 空串；M13） */
function barePhaseIdHint(scope: string): string {
  if (!scope.startsWith("phase:")) return ""
  const bare = scope.slice("phase:".length)
  return bare.length === 0
    ? ""
    : ` — add.scope takes the **bare phaseId**: use "${bare}", not "${scope}" (the "phase:" prefix belongs to ruleRef, e.g. "phase:${bare}:20")`
}

/**
 * add.scope 词表报错（M13，2026-09-21 第十次 patch 协议批）。
 *
 * 动机（双闸门实验实测，`output/laixiao-vs-shuizao-20260921/probe3/reflect.r1.json`）：
 * 模型把 scope 照 ruleRef 的形态写成 `"phase:early_game"`，正确形态是裸 phaseId
 * `"early_game"`。旧报错只有一句 `is not an existing phaseId`——既没给正例也没给闭集，
 * 模型连续两轮被拒（patchRejected=2，4 轮预算被吃掉一半），轮次耗尽兜底落盘。
 * 故报错给：裸 phaseId 正例 + `phase:` 前缀归属说明 + 当前树可用 phaseId 清单。
 */
function addScopeIssue(scope: string, phases: readonly { phaseId: string }[] | undefined, where: string, layerSuffix = ""): string {
  const available = (phases ?? []).map((p) => p.phaseId)
  const hint = barePhaseIdHint(scope) || ` — add.scope takes the bare phaseId (e.g. scope "early_game", not "phase:early_game")`
  const list = available.length > 0
    ? `; available phaseIds${layerSuffix}: ${available.map((id) => `"${id}"`).join(", ")}`
    : `; this tree declares no phase chain, so only scope "global" is available`
  return `${where}: add.scope "${scope}" is not an existing phaseId${layerSuffix}${hint}${list}`
}

/** 计算插入点的 priority：严格落在相邻规则之间（半分），链内唯一且不重排既有规则 */
function insertionPriority(
  chain: readonly DecisionRuleV1[],
  position: PatchPosition,
  scope: string,
  layer?: PatchLayerSpec,
  /** 意图内插入（P3）：位置引用与锚点文案用 `intent:<id>:global:<p>` */
  intentId?: string,
  /** t1：当前树索引（给了才追加「同链可用锚点 + 最近候选」，缺省错误文案逐字节不变） */
  anchorIndex?: PatchAnchorIndex,
): { priority: number; anchor?: string } | { error: string } {
  const sorted = [...chain].sort((a, b) => a.priority - b.priority)
  if (position === "start") {
    return sorted.length === 0 ? { priority: 1 } : { priority: sorted[0].priority - 1 }
  }
  if (position === "end") {
    return sorted.length === 0 ? { priority: 1 } : { priority: sorted[sorted.length - 1].priority + 1 }
  }
  const ref = "before" in position ? parseRuleRef(position.before) : parseRuleRef(position.after)
  const rawRef = "before" in position ? position.before : position.after
  /** 位置锚点的诊断查询（意图内 = 意图层；其余 = 该层 + 请求 scope；层缺省 ⇒ 单树层键） */
  const positionQueryOf = (priority?: number): PatchAnchorQuery => intentId !== undefined
    ? { raw: rawRef, role: "position", intentId, scope: "intent", ...(priority !== undefined ? { priority } : {}) }
    : {
        raw: rawRef,
        role: "position",
        layerKey: layer === undefined ? SINGLE_TREE_LAYER_KEY : layerKeyOf(layer),
        scope: scope === "global" ? "global" : "phase",
        ...(scope !== "global" ? { phaseId: scope } : {}),
        ...(priority !== undefined ? { priority } : {}),
      }
  if (!ref) {
    return { error: `the ruleRef referenced by position is invalid: ${JSON.stringify(position)}${anchorHintOf(anchorIndex, positionQueryOf())}` }
  }
  if (intentId !== undefined && ref.intentId !== intentId) {
    return { error: `the position reference ${JSON.stringify(position)} must be an intent-local rule of ${intentId} (add.intentRef)` }
  }
  const idx = sorted.findIndex((r) => r.priority === ref.priority)
  if (idx < 0) {
    return { error: `the rule ${positionRefLabel(scope, ref.priority, layer, intentId)} referenced by position does not exist in the current ${intentId !== undefined ? "intent" : "layer"} tree${anchorHintOf(anchorIndex, positionQueryOf(ref.priority))}` }
  }
  if ("before" in position) {
    const prev = idx > 0 ? sorted[idx - 1].priority : undefined
    return { priority: prev !== undefined ? (prev + ref.priority) / 2 : ref.priority - 1, anchor: positionRefLabel(scope, ref.priority, layer, intentId) }
  }
  const next = idx < sorted.length - 1 ? sorted[idx + 1].priority : undefined
  return { priority: next !== undefined ? (ref.priority + next) / 2 : ref.priority + 1, anchor: positionRefLabel(scope, ref.priority, layer, intentId) }
}

function upsertRule(chain: DecisionRuleV1[], rule: DecisionRuleV1): void {
  const i = chain.findIndex((r) => r.priority === rule.priority)
  if (i >= 0) chain[i] = rule
  else chain.push(rule)
}

/** 意图层 op 的 verdict 键（`intent:<id>` / `add_intent:<id>`；带层前缀时前置） */
function intentVerdictRef(layer: PatchLayerSpec | undefined, key: string): string {
  return layer === undefined ? key : `${layerKeyOf(layer)}:${key}`
}

/** revise_intent 的整字段替换（`null` = 删除可选键；数值/数组/对象整体替换，无字段内部分应用） */
function reviseIntentFields(intent: PlanIntentV2, op: Extract<PlanPatchOp, { op: "revise_intent" }>): void {
  const setOrClear = <K extends keyof PlanIntentV2>(key: K, value: PlanIntentV2[K] | null | undefined): void => {
    if (value === undefined) return
    if (value === null) delete (intent as unknown as Record<string, unknown>)[key as string]
    else intent[key] = value
  }
  setOrClear("phaseClass", op.phaseClass)
  if (op.handPolicy !== undefined) setOrClear("handPolicy", structuredClone(op.handPolicy))
  setOrClear("allowEarlyEndForInitiative", op.allowEarlyEndForInitiative)
  if (op.kind !== undefined) setOrClear("kind", op.kind)
  if (op.label !== undefined) setOrClear("label", op.label)
  if (op.entry_when !== undefined) setOrClear("entry_when", op.entry_when)
  if (op.horizon !== undefined) setOrClear("horizon", op.horizon)
  if (op.success_when !== undefined) setOrClear("success_when", op.success_when)
  if (op.fail_when !== undefined) setOrClear("fail_when", op.fail_when)
  if (op.interrupt_when !== undefined) setOrClear("interrupt_when", op.interrupt_when)
  // entry_priority 是必填键：只换值，不接受 null（清空会让 #5 仲裁失去全序）
  if (op.entry_priority !== undefined) intent.entry_priority = op.entry_priority
}

/**
 * 在单棵树上按序应用一个 op（单树路径与 portfolio 各层共用）。
 * - 顺序语义：op 依次应用，后面的 op 看到前面 op 的结果；但**预检**（applyPlanPatchSingle /
 *   applyPlanPatchPortfolio）已对**命令前**的树把 ruleRef 闭集判死，因此后面的 op 无法
 *   寻址「同一条命令里更早的 op 刚 add 出来的规则」（拆到下一条命令即可）；
 * - revise 保留原 priority（blame 键稳定），缺省的 when/then/reason 沿用原值；
 * - add 以半分 priority 插入，不重排既有规则；
 * - layer 缺省 = 旧单树格式（verdicts 无层前缀）；提供时 verdicts 带层前缀
 *   （add 合成 ref 形如 `add:general:global:12.5` / `add:single:hongniu:global:12.5`，
 *   set_fallback 为 `general:fallback` / `single:<label>:fallback`）；
 * - **P3 意图层**（§7.2）：`revise`/`remove`/`add` 支持 `intent:<id>:global:<p>` /
 *   `add.intentRef` 目标；四个新 op（revise_intent / add_intent / remove_intent /
 *   revise_edge）直接作用于 `intents[]`——**仅当本树 version === "GamePlanV2"**（H4 门控在
 *   调用方预检里，本函数只负责在 clone 上执行）。全部 ops 只表达「意图网结构」，执行语义
 *   由 PlanPlayerIO 读取同一棵树（本模块不碰版本字段/系统字段）。
 */
function applyOneOp(
  out: GamePlanV1,
  op: PlanPatchOp,
  layer: PatchLayerSpec | undefined,
  verdicts: PatchVerdict[],
  /** t1：当前树引用索引（缺省 ⇒ 所有错误文案逐字节不变） */
  anchorIndex?: PatchAnchorIndex,
  /** WP1：接受分层意图键（只有 portfolio 路径会置 true；单树路径保持旧判据） */
  evolutionV3 = false,
): { ok: true } | { ok: false; errors: string[] } {
  if (op.op === "set_fallback") {
    out.fallback = { policy: op.policy as PlanFallbackPolicyKind }
    verdicts.push({
      ruleRef: layer === undefined ? "fallback" : `${layerKeyOf(layer)}:fallback`,
      verdict: "revise",
      justification: `(patch:set_fallback${layer ? ` @${layerKeyOf(layer)}` : ""}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  // ── opening 解冻 op（2026-09-21 B 线）─────────────────────────────────
  if (op.op === "revise_opening") {
    // 防御：畸形树（缺 opening / opening 非对象）不抛，转成整批拒绝的 issue
    const opening = out.opening as unknown
    if (opening === null || typeof opening !== "object" || Array.isArray(opening)) {
      return { ok: false, errors: [`revise_opening could not be located: the current tree has no opening section (expected {chooseActive, mulligan, reroll})`] }
    }
    const before = openingSectionOf(out, op.section)
    if (!Array.isArray(before)) {
      return { ok: false, errors: [`revise_opening could not be located: opening.${op.section} is not an array in the current tree`] }
    }
    const after = op.entries === null ? [] : (structuredClone(op.entries) as unknown[])
    openingSectionSet(out, op.section, after)
    verdicts.push({
      // 归因键 = opening 段的 trace 锚点（三节在 trace/verdicts 里共用 opening:0；
      // 带层前缀形态同 rule-key.ts 的层化键）
      ruleRef: layer === undefined ? "opening:0" : `${layerKeyOf(layer)}:opening:0`,
      verdict: "revise",
      justification: `(patch:revise_opening ${op.section}${layer ? ` @${layerKeyOf(layer)}` : ""} ${before.length} → ${after.length} entr${after.length === 1 ? "y" : "ies"}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  // ── 顶层段 op（2026-10-11 修复批②：budget / values 整段替换；null = 删段）──
  // 与 revise_opening 的差别：段缺失/畸形**不拒收**——顶层段是可选键，写入即创建、
  // `null` 即删除，故这里没有 "could not be located" 分支（只有规则/意图类目标才有闭集）。
  if (op.op === "revise_budget") {
    const before = budgetPerTurnOf(out)?.length ?? 0
    const had = (out as { budget?: unknown }).budget !== undefined
    const perTurn = op.perTurn === null ? null : (structuredClone(op.perTurn) as PlanBudgetEntryV1[])
    budgetSectionSet(out, perTurn)
    const size = perTurn === null ? "" : ` ${before === 0 && !had ? `budget section created (${perTurn.length})` : `${before} → ${perTurn.length}`} entr${perTurn.length === 1 ? "y" : "ies"}`
    verdicts.push({
      // 归因键 = 段名（带层前缀时前置）——与 fallback / opening:0 同待遇（合成 ref，
      // 由 isSyntheticPatchRef 白名单放行 ruleRefWarnings；消融臂按 skip 处理）
      ruleRef: sectionVerdictRef(layer, "budget"),
      verdict: "revise",
      justification: `(patch:revise_budget${layer ? ` @${layerKeyOf(layer)}` : ""}${perTurn === null ? ` budget section removed (had ${before} entr${before === 1 ? "y" : "ies"})` : size}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  if (op.op === "revise_values") {
    const beforeTable = valueTableOf(out)
    const before = beforeTable === undefined ? 0 : Object.keys(beforeTable).length
    const view = out as unknown as Record<string, unknown>
    if (op.values === null) delete view.values
    else view.values = structuredClone(op.values) as PlanValuesV1
    const after = op.values === null ? 0 : Object.keys(op.values).length
    verdicts.push({
      ruleRef: sectionVerdictRef(layer, "values"),
      verdict: "revise",
      justification: `(patch:revise_values${layer ? ` @${layerKeyOf(layer)}` : ""}${op.values === null ? ` values section removed (had ${before} entr${before === 1 ? "y" : "ies"})` : ` ${before} → ${after} entr${after === 1 ? "y" : "ies"}`}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  if (op.op === "revise_local_search") {
    const view = out as unknown as Record<string, unknown>
    const hadSection = view.localSearch !== undefined
    if (op.localSearch === null) delete view.localSearch
    else view.localSearch = structuredClone(op.localSearch)
    verdicts.push({
      ruleRef: sectionVerdictRef(layer, "localSearch"),
      verdict: "revise",
      justification: `(patch:revise_local_search${layer ? ` @${layerKeyOf(layer)}` : ""}${op.localSearch === null ? ` removed (wasPresent=${String(hadSection)})` : ` updated`}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  if (op.op === "revise_hand_policy" || op.op === "revise_on_defeat_choose_active") {
    const section = op.op === "revise_hand_policy" ? "handPolicy" : "onDefeatChooseActive"
    if (op.op === "revise_hand_policy") {
      if (op.handPolicy === null) delete out.handPolicy
      else out.handPolicy = structuredClone(op.handPolicy)
    } else {
      if (op.entries === null) delete out.onDefeatChooseActive
      else out.onDefeatChooseActive = structuredClone(op.entries)
    }
    verdicts.push({ ruleRef: sectionVerdictRef(layer, section), verdict: "revise", justification: `(patch:${op.op}) ${op.reason}`, falsifiableClaim: op.falsifiableClaim, source: "patch" })
    return { ok: true }
  }
  if (op.op === "revise_roles") {
    const beforeTable = rolesTableOf(out)
    const before = beforeTable === undefined ? 0 : Object.keys(beforeTable).length
    const view = out as unknown as Record<string, unknown>
    if (op.roles === null) delete view.roles
    else view.roles = structuredClone(op.roles)
    const after = op.roles === null ? 0 : Object.keys(op.roles).length
    verdicts.push({
      ruleRef: sectionVerdictRef(layer, "roles"),
      verdict: "revise",
      justification: `(patch:revise_roles${layer ? ` @${layerKeyOf(layer)}` : ""}${op.roles === null ? ` roles section removed (had ${before} key${before === 1 ? "" : "s"})` : ` ${before} → ${after} key${after === 1 ? "" : "s"}`}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  // ── P3 意图层 op（四个）──────────────────────────────────────────────
  if (op.op === "revise_intent") {
    const intent = findIntent(out, op.intentRef)
    if (!intent) return { ok: false, errors: [`revise_intent could not be located: intent "${op.intentRef}" does not exist in the current tree (it may have been removed by an earlier op)`] }
    reviseIntentFields(intent, op)
    verdicts.push({
      ruleRef: intentVerdictRef(layer, `intent:${op.intentRef}`),
      verdict: "revise",
      justification: `(patch:revise_intent${layer ? ` @${layerKeyOf(layer)}` : ""}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  if (op.op === "add_intent") {
    const list = intentsOfMutable(out)
    const position = op.position ?? "end"
    if (typeof position === "object") {
      const anchorIdx = list.findIndex((i) => i.id === position.afterIntentRef)
      if (anchorIdx < 0) return { ok: false, errors: [`add_intent: position.afterIntentRef "${position.afterIntentRef}" does not exist in the current tree`] }
      list.splice(anchorIdx + 1, 0, op.intent)
    } else if (position === "start") {
      list.unshift(op.intent)
    } else {
      list.push(op.intent)
    }
    verdicts.push({
      ruleRef: intentVerdictRef(layer, `add_intent:${op.intent.id}`),
      verdict: "revise",
      justification: `(patch:add_intent${layer ? ` @${layerKeyOf(layer)}` : ""} @${position === "end" || position === "start" ? position : `after ${position.afterIntentRef}`}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  if (op.op === "remove_intent") {
    const list = intentsOfMutable(out)
    const idx = list.findIndex((i) => i.id === op.intentRef)
    if (idx < 0) return { ok: false, errors: [`remove_intent could not be located: intent "${op.intentRef}" does not exist in the current tree (it may have been removed by an earlier op)`] }
    const inEdges = list
      .filter((i) => i.id !== op.intentRef)
      .flatMap((i) => (i.next ?? []).filter((e) => e.to === op.intentRef).map((e) => ({ from: i.id, edge: e })))
    if (inEdges.length > 0 && op.inEdges !== "remove") {
      return {
        ok: false,
        errors: [
          `remove_intent: intent "${op.intentRef}" still has ${inEdges.length} inbound edge(s) [${inEdges.map((x) => `${x.from}->${x.edge.to}@${x.edge.priority}`).join(", ")}] — removing it would leave dangling next[].to (edge closure).`
          + ` Either pass inEdges:"remove" to drop those edges too, or repoint them with revise_edge first.`,
        ],
      }
    }
    if (op.inEdges === "remove") {
      for (const intent of list) {
        if (intent.id === op.intentRef) continue
        if (Array.isArray(intent.next)) intent.next = intent.next.filter((e) => e.to !== op.intentRef)
      }
    }
    list.splice(idx, 1)
    verdicts.push({
      ruleRef: intentVerdictRef(layer, `intent:${op.intentRef}`),
      verdict: "remove",
      justification: `(patch:remove_intent${layer ? ` @${layerKeyOf(layer)}` : ""}${inEdges.length > 0 ? `, dropped ${inEdges.length} inbound edge(s)` : ""}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  if (op.op === "revise_script") {
    // P2：整字段替换 `script`（`null` = 删除该键）。寻址二选一：intentRef 或脚本步证据键
    // （ruleRef，已在预检里按"命中当前已声明步"钉死）。
    const stepRef = op.ruleRef !== undefined
      ? parseRuleRef(op.ruleRef, evolutionV3 ? { evolutionV3: true, allowScriptStep: true } : { allowScriptStep: true })
      : null
    const targetId = op.intentRef ?? stepRef?.intentId
    const intent = targetId !== undefined ? findIntent(out, targetId) : undefined
    if (!intent) return { ok: false, errors: [`revise_script could not be located: intent "${String(targetId)}" does not exist in the current tree (it may have been removed by an earlier op)`] }
    const before = Array.isArray(intent.script?.steps) ? intent.script!.steps.length : 0
    if (op.script === null) delete (intent as unknown as Record<string, unknown>).script
    else intent.script = structuredClone(op.script) as PlanIntentV2["script"]
    const after = Array.isArray(intent.script?.steps) ? intent.script!.steps.length : 0
    verdicts.push({
      ruleRef: intentVerdictRef(layer, `intent:${intent.id}:script`),
      verdict: "revise",
      justification: `(patch:revise_script${layer ? ` @${layerKeyOf(layer)}` : ""}${op.ruleRef !== undefined ? ` via ${op.ruleRef}` : ""} ${before} → ${after} step(s)${op.script === null ? " (key deleted)" : ""}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  if (op.op === "revise_edge") {
    const source = findIntent(out, op.from)
    if (!source) return { ok: false, errors: [`revise_edge could not be located: source intent "${op.from}" does not exist in the current tree`] }
    const edges = source.next ?? (source.next = [])
    const idx = edges.findIndex((e) => e.to === op.edge.to && e.priority === op.edge.priority)
    if (idx < 0) {
      return {
        ok: false,
        errors: [`revise_edge could not be located: no edge ${op.from} -> ${op.edge.to} @${op.edge.priority} in the current tree (the locating key must match an existing declared edge; it may have been changed by an earlier op in this command)`],
      }
    }
    const edge = edges[idx]
    const oldKey = `${op.from} -> ${edge.to} @${edge.priority}`
    if (op.condition !== undefined) edge.condition = op.condition
    if (op.to !== undefined) edge.to = op.to
    if (op.priority !== undefined) edge.priority = op.priority
    verdicts.push({
      ruleRef: intentVerdictRef(layer, `edge:${op.from}->${edge.to}@${edge.priority}`),
      verdict: "revise",
      justification: `(patch:revise_edge${layer ? ` @${layerKeyOf(layer)}` : ""} ${oldKey} → ${op.from} -> ${edge.to} @${edge.priority}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  if (op.op === "split_rule") {
    const ref = parseRuleRef(op.ruleRef, evolutionV3 ? { evolutionV3: true } : undefined)
    if (ref === null || ref.scope === "script") {
      return { ok: false, errors: [`split_rule could not be located: ${op.ruleRef} is not a valid ruleRef`] }
    }
    let chain: DecisionRuleV1[]
    if (ref.intentId !== undefined) {
      const intent = findIntent(out, ref.intentId)
      if (!intent) return { ok: false, errors: [`split_rule could not be located: intent "${ref.intentId}" does not exist in the current tree (it may have been removed by an earlier op)`] }
      chain = intent.rules ?? (intent.rules = [])
    } else if (ref.scope === "global") {
      chain = out.rules
    } else {
      const phase = out.phases.find((p) => p.phaseId === ref.phaseId)
      if (!phase) return { ok: false, errors: [`split_rule could not be located: phase "${String(ref.phaseId)}" does not exist in the current tree`] }
      chain = phase.rules ?? (phase.rules = [])
    }
    const idx = chain.findIndex((r) => r.priority === ref.priority)
    if (idx < 0) {
      return { ok: false, errors: [`split_rule could not be located: ${op.ruleRef} does not exist in the current tree (it may have been removed by an earlier op in this same command)`] }
    }
    const issues = splitRuleIssuesOf(chain, ref.priority, op.children, ref.intentId !== undefined, "split_rule")
    if (issues.length > 0) return { ok: false, errors: issues }
    const replacements = op.children.map((child) => splitChildRuleOf(child, op.reason))
    chain.splice(idx, 1, ...replacements)
    const producedRefs = op.children.map((child) => producedRuleRefOf(
      ref.scope === "global" ? "global" : "phase",
      child.priority,
      layer,
      ref.phaseId,
      ref.intentId,
      evolutionV3,
    ))
    verdicts.push({
      ruleRef: op.ruleRef,
      verdict: "revise",
      justification: `(patch:split_rule${layer ? ` @${layerKeyOf(layer)}` : ""} ${op.ruleRef} → ${producedRefs.join(", ")}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
      op: "split_rule",
      targetRef: op.ruleRef,
      producedRefs,
    })
    return { ok: true }
  }
  if (op.op === "demote_to_intent") {
    const ref = parseRuleRef(op.ruleRef, evolutionV3 ? { evolutionV3: true } : undefined)
    if (ref === null || ref.intentId !== undefined || ref.scope !== "global") {
      return { ok: false, errors: [`demote_to_intent can only target a top-level global rules[] rule: ${op.ruleRef}`] }
    }
    const globalRules = out.rules ?? (out.rules = [])
    const idx = globalRules.findIndex((r) => r.priority === ref.priority)
    if (idx < 0) {
      return { ok: false, errors: [`demote_to_intent could not be located: ${op.ruleRef} does not exist in the current tree (it may have been removed by an earlier op in this same command)`] }
    }
    const target = globalRules[idx]
    const issues = demoteTargetIssuesOf(out, op, target, "demote_to_intent")
    if (issues.length > 0) return { ok: false, errors: issues }
    const intents = demoteIntentIdsOf(op).map((id) => findIntent(out, id)!)
    const destPriority = op.priority ?? target.priority
    const producedRefs: string[] = []
    for (const intent of intents) {
      const rule = structuredClone(target)
      if (op.priority !== undefined) rule.priority = destPriority
      if (op.when !== undefined) rule.when = [...(rule.when ?? []), ...structuredClone(op.when)]
      intent.rules = intent.rules ?? []
      intent.rules.push(rule)
      producedRefs.push(producedRuleRefOf("global", rule.priority, layer, undefined, intent.id, evolutionV3))
    }
    if (op.copy !== true) out.rules = globalRules.filter((_, i) => i !== idx)
    verdicts.push({
      ruleRef: op.ruleRef,
      verdict: "revise",
      justification: `(patch:demote_to_intent${layer ? ` @${layerKeyOf(layer)}` : ""} ${op.copy === true ? "copy" : "move"} ${op.ruleRef} → ${producedRefs.join(", ")}${op.priority !== undefined ? ` (priority ${op.priority})` : ""}${op.when !== undefined ? ` (+${op.when.length} when)` : ""}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
      op: "demote_to_intent",
      targetRef: op.ruleRef,
      producedRefs,
    })
    return { ok: true }
  }
  if (op.op === "add") {
    const scopeName = op.scope ?? "global"
    const intentId = op.intentRef
    let chain: DecisionRuleV1[]
    if (intentId !== undefined) {
      const target = findIntent(out, intentId)
      if (!target) return { ok: false, errors: [`add could not be located: intent "${intentId}" does not exist in the current tree (it may have been removed by an earlier op)`] }
      chain = target.rules ?? (target.rules = [])
    } else if (scopeName === "global") {
      chain = out.rules
    } else {
      chain = out.phases.find((p) => p.phaseId === scopeName)!.rules ??= []
    }
    const pos = insertionPriority(chain, op.position ?? "end", scopeName, layer, intentId, anchorIndex)
    if ("error" in pos) {
      // 预检已覆盖大部分情况；位置引用被同命令先前的 op 删除时走到这里
      return { ok: false, errors: [`add could not be located: ${pos.error} (an earlier op in the same command may have changed the rule chain)`] }
    }
    const rule: DecisionRuleV1 = { priority: pos.priority, then: op.then, reason: op.reason }
    if (op.when !== undefined) rule.when = op.when
    if (op.thenFallbacks !== undefined) rule.thenFallbacks = structuredClone(op.thenFallbacks)
    if (op.insertBefore !== undefined) rule.insertBefore = op.insertBefore
    upsertRule(chain, rule)
    verdicts.push({
      ruleRef: intentId !== undefined
        ? intentVerdictRef(layer, `add:intent:${intentId}:global:${pos.priority}`)
        : `add:${layer === undefined ? "" : `${layerKeyOf(layer)}:`}${scopeName}:${pos.priority}`,
      verdict: "revise",
      justification: `(patch:add @${positionRefLabel(scopeName, pos.priority, layer, intentId)}${pos.anchor ? `, anchor ${pos.anchor}` : ""}) ${op.reason}`,
      falsifiableClaim: op.falsifiableClaim,
      source: "patch",
    })
    return { ok: true }
  }
  const ref = parseRuleRef(op.ruleRef, evolutionV3 ? { evolutionV3: true } : undefined)!
  const scope = ref.scope === "global" ? "global" : ref.phaseId
  if (op.op === "remove") {
    if (ref.intentId !== undefined) {
      const intent = findIntent(out, ref.intentId)
      if (!intent) return { ok: false, errors: [`remove could not be located: intent "${ref.intentId}" disappeared during the merge`] }
      intent.rules = (intent.rules ?? []).filter((r) => r.priority !== ref.priority)
    } else if (scope === "global") out.rules = out.rules.filter((r) => r.priority !== ref.priority)
    else {
      const phase = out.phases.find((p) => p.phaseId === scope)!
      phase.rules = (phase.rules ?? []).filter((r) => r.priority !== ref.priority)
    }
    verdicts.push({ ruleRef: op.ruleRef, verdict: "remove", justification: `(patch) ${op.reason}`, falsifiableClaim: op.falsifiableClaim, source: "patch" })
    return { ok: true }
  }
  if (op.op === "revise") {
    const chain = ref.intentId !== undefined
      ? intentRulesOf(out, ref.intentId)
      : scope === "global" ? out.rules : out.phases.find((p) => p.phaseId === scope)!.rules ?? []
    const rule = chain.find((r) => r.priority === ref.priority)
    if (!rule) return { ok: false, errors: [`revise could not be located: ${op.ruleRef} disappeared during the merge (an earlier op in the same command may have removed it)`] }
    if (op.when !== undefined) rule.when = op.when
    if (op.then !== undefined) rule.then = op.then
    if (op.thenFallbacks === null) delete rule.thenFallbacks
    else if (op.thenFallbacks !== undefined) rule.thenFallbacks = structuredClone(op.thenFallbacks)
    if (op.insertBefore === null) delete rule.insertBefore
    else if (op.insertBefore !== undefined) rule.insertBefore = op.insertBefore
    if (op.sets === null) delete rule.sets
    if (op.setsTurn === null) delete rule.setsTurn
    if (op.reason) rule.reason = op.reason
    verdicts.push({ ruleRef: op.ruleRef, verdict: "revise", justification: `(patch) ${op.reason}`, falsifiableClaim: op.falsifiableClaim, source: "patch" })
    return { ok: true }
  }
  // remove 分支已在上面 return（类型穷尽保护）
  const _never: never = op
  void _never
  return { ok: false, errors: [`unsupported op type: ${String((op as { op: string }).op)}`] }
}

/**
 * 单树目标：在当前决策树上按序应用 patch ops（全量重写式反思的替代路径）。
 *
 * - 全或无：任一 op 校验失败 → 整条命令拒绝（不部分应用）；
 * - 顺序语义：op 依次应用，后面的 op 看到前面 op 的结果；但 ruleRef 的**闭集预检**是对
 *   **命令前**的树求的（与 portfolio 路径同口径）——「同一条命令里先 add、再 revise/remove
 *   这条新规则」不可表达，会报「不存在于当前树」，拆成下一条命令即可；
 * - revise 保留原 priority（blame 键稳定），缺省的 when/then/reason 沿用原值；
 * - add 以半分 priority 插入，不重排既有规则；position 引用必须与 add.scope 同链（M5）；
 * - `context` 等系统字段不在 op 可表达范围内（parsePlanPatchCommand 已拦截未知键）；
 * - 意图层（四个意图 op / 意图层 ruleRef / add.intentRef）**只对 GamePlanV2 树**成立
 *   （H4 门控：V1 树跳过意图校验、执行侧却按 intents 非空当真，必须拒收）；
 * - 顶层段 op（`revise_budget` / `revise_values`）作用于可选顶层段：段缺失/畸形**不拒收**
 *   （写入即创建、`null` 即删除；与 revise_opening 的「节必须已存在」不同——opening 三节
 *   是必填结构，顶层段是增量可选键）；
 * - 层语义只存在于 portfolio 目标：单树目标下带层前缀的 ruleRef 与 add/set_fallback/
 *   revise_opening/revise_budget/revise_values 的 layer 键一律报错（旧合法输入行为零变化）。
 */
function applyPlanPatchSingle(
  currentPlan: GamePlanV1,
  cmd: PlanPatchCommand,
  /** t1：当前树引用索引（缺省 ⇒ 旧文案逐字节不变） */
  anchorIndex?: PatchAnchorIndex,
  normalizeV4 = false,
): PlanPatchApplyResult {
  // 预检：全部 ruleRef 必须存在于当前树（封闭集合，硬错误；**对命令前的树**求，且只读）
  const errors: string[] = []
  const seen = new Set<string>()
  for (const [i, op] of cmd.ops.entries()) {
    if (acceptsLayerKey(op)) {
      if (op.layer !== undefined) {
        errors.push(`ops[${i}]: a single-tree target does not accept the layer key (${op.layer}) — layer semantics only exist for portfolio targets`)
        continue
      }
    }
    // opening 解冻 op：节必须存在于当前树（空节合法——`entries: null` / `[]` 在空节上
    // 是零变化，不额外拒收；零修订由调用方的 planId 闸兜）
    if (op.op === "revise_opening") {
      const openingRaw = currentPlan.opening as unknown
      if (openingRaw === null || typeof openingRaw !== "object" || Array.isArray(openingRaw)) {
        errors.push(`ops[${i}]: revise_opening could not be located — the current tree has no opening section (expected {chooseActive, mulligan, reroll})`)
        continue
      }
      if (!Array.isArray(openingSectionOf(currentPlan, op.section))) {
        errors.push(`ops[${i}]: revise_opening.section "${op.section}" does not exist in the current tree (expected opening.{chooseActive,mulligan,reroll} arrays)`)
        continue
      }
    }
    // P2：**只**为 revise_script 的 ruleRef 寻址显式加宽 script 步键（`intent:<id>:script:<k>`）；
    // 其余 patch 路径（revise/remove/add.position/…）保持 fail closed（"ruleRef is invalid"）
    const ref = "ruleRef" in op ? parseRuleRef(op.ruleRef, { allowScriptStep: op.op === "revise_script" }) : null
    if (("ruleRef" in op) && !ref) {
      errors.push(`ops[${i}].ruleRef is invalid: ${String((op as { ruleRef: unknown }).ruleRef)}`)
      continue
    }
    // P2：脚本步寻址的定位键纪律（同 revise_edge）：意图存在 + 步序命中当前已声明步
    if (op.op === "revise_script" && op.ruleRef !== undefined && (ref === null || ref.scope !== "script")) {
      errors.push(`ops[${i}].ruleRef is invalid: ${String(op.ruleRef)} (revise_script addresses a script via a script step key "intent:<id>:script:<k>")`)
      continue
    }
    if (op.op === "revise_script" && op.ruleRef !== undefined && ref !== null) {
      const target = ref.intentId !== undefined ? findIntent(currentPlan, ref.intentId) : undefined
      const steps = target?.script?.steps
      if (target === undefined) {
        errors.push(`ops[${i}]: revise_script.ruleRef ${op.ruleRef} — intent "${String(ref.intentId)}" does not exist in the current tree`)
        continue
      }
      if (!Array.isArray(steps) || ref.scriptStep === undefined || ref.scriptStep >= steps.length) {
        errors.push(`ops[${i}]: revise_script.ruleRef ${op.ruleRef} does not exist in the current tree (closed set: the step index must be < the declared script.steps length${Array.isArray(steps) ? ` = ${steps.length}` : ", and this intent declares no steps"})`)
        continue
      }
    }
    // P2：intentRef 寻址的存在性
    if (op.op === "revise_script" && op.intentRef !== undefined && findIntent(currentPlan, op.intentRef) === undefined) {
      errors.push(`ops[${i}]: revise_script.intentRef "${op.intentRef}" does not exist in the current tree (closed set; see the previous round's feedback for available values)`)
      continue
    }
    // ── H4：意图层版本门控（早于一切意图语义检查；V1 树一律拒收）──
    if (isIntentLayerOp(op) || (op.op === "add" && op.intentRef !== undefined) || (ref !== null && ref.intentId !== undefined)) {
      const gate = intentLayerGate(currentPlan, `ops[${i}] (${op.op})`)
      if (gate !== null) {
        errors.push(gate)
        continue
      }
    }
    if (ref && ref.scope !== "script") {
      if (ref.layer !== undefined) {
        errors.push(`ops[${i}]: a single-tree target does not accept a layer-prefixed ruleRef (${String((op as { ruleRef: unknown }).ruleRef)}) — layer semantics only exist for portfolio targets`)
        continue
      }
      const chain = ref.intentId !== undefined
        ? intentRulesOf(currentPlan, ref.intentId)
        : rulesOfScope(currentPlan, ref.scope === "global" ? "global" : ref.phaseId!)
      const exists = chain.some((r) => r.priority === ref.priority)
      const key = ref.intentId !== undefined ? `intent:${ref.intentId}:${ref.priority}` : `${ref.scope}:${ref.priority}`
      const ruleRef = (op as { ruleRef: string }).ruleRef
      /** t1：失效键的同层诊断（层 = 单树；意图层键走 intent 子层） */
      const missingHint = anchorHintOf(anchorIndex, {
        raw: ruleRef,
        role: "ruleRef",
        ...(ref.intentId !== undefined ? { intentId: ref.intentId, scope: "intent" as const } : { layerKey: SINGLE_TREE_LAYER_KEY, scope: ref.scope === "global" ? "global" as const : "phase" as const, ...(ref.phaseId !== undefined ? { phaseId: ref.phaseId } : {}) }),
        priority: ref.priority,
      })
      if (ref.intentId !== undefined && findIntent(currentPlan, ref.intentId) === undefined) {
        const intents = [...(anchorIndex?.layers.keys() ?? [])].filter((k) => k.startsWith(INTENT_LAYER_PREFIX))
        const listed = intents.length > 0 ? `; intents declared in the current tree: ${intents.map((k) => JSON.stringify(k.slice(INTENT_LAYER_PREFIX.length))).join(", ")}` : ""
        errors.push(`ops[${i}]: ruleRef ${ruleRef} — intent "${ref.intentId}" does not exist in the current tree (intent-local rules are addressed as intent:<id>:global:<priority>)${listed}`)
      } else if (!exists) errors.push(`ops[${i}]: ruleRef ${ruleRef} does not exist in the current tree (closed set evaluated against the tree **before** this command; see the previous round's feedback for available values — if you added that rule earlier in this same command, submit it as a separate patch command)${missingHint}`)
      else if (seen.has(key)) errors.push(`ops[${i}]: ruleRef ${ruleRef} is operated on more than once in the same command`)
      else seen.add(key)
    }
    // ── Phase 2 复合编辑 op 的预检（children 优先级 / 下沉目标 / V2 门控）──
    if (op.op === "split_rule" && ref !== null && ref.scope !== "script" && ref.layer === undefined) {
      const chain = ref.intentId !== undefined
        ? intentRulesOf(currentPlan, ref.intentId)
        : rulesOfScope(currentPlan, ref.scope === "global" ? "global" : ref.phaseId!)
      errors.push(...splitRuleIssuesOf(chain, ref.priority, op.children, ref.intentId !== undefined, `ops[${i}]`))
    }
    if (op.op === "demote_to_intent") {
      const gate = intentLayerGate(currentPlan, `ops[${i}] (demote_to_intent)`)
      if (gate !== null) errors.push(gate)
      if (ref !== null && ref.layer === undefined) {
        if (ref.scope !== "global" || ref.intentId !== undefined) {
          errors.push(`ops[${i}]: demote_to_intent can only demote a top-level global rules[] rule — ${String((op as { ruleRef: unknown }).ruleRef)} is not scope global`)
        } else if (gate === null) {
          const target = (currentPlan.rules ?? []).find((r) => r.priority === ref.priority)
          if (target !== undefined) errors.push(...demoteTargetIssuesOf(currentPlan, op, target, `ops[${i}]`))
        }
      }
    }
    if (op.op === "add") {
      const scope = op.scope ?? "global"
      if (op.intentRef !== undefined && findIntent(currentPlan, op.intentRef) === undefined) {
        errors.push(`ops[${i}]: add.intentRef "${op.intentRef}" does not exist in the current tree`)
      }
      if (scope !== "global" && !currentPlan.phases?.some((p) => p.phaseId === scope)) {
        errors.push(addScopeIssue(scope, currentPlan.phases, `ops[${i}]`))
      }
      if (op.intentRef !== undefined && op.position !== undefined && typeof op.position === "object") {
        const posRef = "before" in op.position ? op.position.before : op.position.after
        const parsed = parseRuleRef(posRef)
        if (parsed !== null && parsed.intentId !== op.intentRef) {
          errors.push(`ops[${i}]: add.position must reference a rule inside the same intent (${op.intentRef})`)
        }
      } else {
        // M5：位置引用必须与 add.scope 同链（手写 PlanPatchCommand 绕过 parse 时的兜底）
        errors.push(...addPositionScopeIssues(scope, op.position ?? "end", `ops[${i}]`, {
          ...(anchorIndex !== undefined ? { anchorIndex } : {}),
          layerKey: SINGLE_TREE_LAYER_KEY,
        }))
      }
    }
    // ── P3 意图层 op 的预检（存在性 + 定位键）─────────────────────────
    if (op.op === "revise_intent" || op.op === "remove_intent") {
      if (findIntent(currentPlan, op.intentRef) === undefined) {
        errors.push(`ops[${i}]: ${op.op}.intentRef "${op.intentRef}" does not exist in the current tree (closed set; see the previous round's feedback for available values)`)
      } else {
        const key = `intent-op:${op.intentRef}`
        if (op.op === "remove_intent" && seen.has(key)) errors.push(`ops[${i}]: intent "${op.intentRef}" is operated on more than once in the same command`)
        else seen.add(key)
      }
    }
    if (op.op === "add_intent") {
      if (findIntent(currentPlan, op.intent.id) !== undefined) {
        errors.push(`ops[${i}]: add_intent id "${op.intent.id}" already exists in the current tree (intent ids must be unique)`)
      }
      if (op.position !== undefined && typeof op.position === "object" && findIntent(currentPlan, op.position.afterIntentRef) === undefined) {
        errors.push(`ops[${i}]: add_intent.position.afterIntentRef "${op.position.afterIntentRef}" does not exist in the current tree`)
      }
    }
    if (op.op === "revise_edge") {
      const source = findIntent(currentPlan, op.from)
      if (source === undefined) {
        errors.push(`ops[${i}]: revise_edge.from "${op.from}" does not exist in the current tree`)
      } else if (!(source.next ?? []).some((e) => e.to === op.edge.to && e.priority === op.edge.priority)) {
        errors.push(`ops[${i}]: revise_edge.edge ${op.from} -> ${op.edge.to} @${op.edge.priority} does not exist in the current tree (the locating key must match an existing declared edge)`)
      }
      if (op.to !== undefined && findIntent(currentPlan, op.to) === undefined) {
        errors.push(`ops[${i}]: revise_edge.to "${op.to}" is not a declared intent id (edge closure must hold)`)
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors }

  const out = structuredClone(currentPlan)
  out.rules = out.rules ?? []
  out.phases = out.phases ?? []
  const verdicts: PatchVerdict[] = []
  for (const op of cmd.ops) {
    const r = applyOneOp(out, op, undefined, verdicts, anchorIndex)
    if (!r.ok) return { ok: false, errors: r.errors }
  }
  // 合并后重跑 §3.4 的**结构**腿（#1–#6/#8/#12；#9–#11 由调用方的 validateGamePlan 兜）
  const merged = normalizeV4 ? normalizePlanNumericFields(out) : out
  if (isV2Tree(merged)) {
    const structural = intentStructuralIssues((merged as PlanTreeView).intents)
    if (structural.length > 0) {
      return { ok: false, errors: structural.map((m) => `post-merge intent validation failed: ${m} (the whole command was rejected; nothing was partially applied)`) }
    }
  }
  return { ok: true, plan: merged, appliedOps: cmd.ops, verdicts }
}

/**
 * portfolio 目标：按层定位、逐层合并 patch ops（G5-3 定稿契约，见文件头）。
 *
 * - 每个 op 先定位层：revise/remove 的 ruleRef 必须带层前缀
 *   （`general:…` / `single:<label>:…`，无前缀 → 报错）；add / set_fallback
 *   必须带 layer 键（缺省 → 报错）。层定位先于 scope/position。
 * - 层内封闭集合：revise/remove 的键必须存在于该层树（collectRuleKeys 按层展开，
 *   opening 依旧不可 patch）；add.scope 必须是该层已存在的 phaseId；position 引用
 *   若带层前缀必须与 add.layer 一致（无前缀视为层内引用）。
 * - 全或无：任一 op 校验失败 → 整条命令拒绝（不部分应用）。
 * - 被触及的每层树收尾：normalizePlanNumericFields + computePlanId（沿用现有 finalize
 *   逻辑逐层走同一遍）。谱系字段由定稿方写，本模块不猜；auto-repair/上下文接管
 *   属调用方职责，本模块不做。未触及的层树原样保留。
 * - verdicts 引用带层前缀的键。
 */
function applyPlanPatchPortfolio(
  target: PatchPlanTarget,
  cmd: PlanPatchCommand,
  /** t1：当前树引用索引（缺省 ⇒ 旧文案逐字节不变） */
  anchorIndex?: PatchAnchorIndex,
  preserveRawFields = false,
  /** WP1：接受分层意图键（`general:intent:<id>:…` / `single:<label>:intent:<id>:…`） */
  evolutionV3 = false,
  evolutionV4 = false,
): PlanPatchPortfolioApplyResult {
  const singlesByLabel = new Map(target.singles.map((s) => [s.label, s]))
  const layerPlanOf = (layer: PatchLayerSpec): GamePlanV1 | null =>
    layer.kind === "general" ? target.general : (singlesByLabel.get(layer.label)?.plan ?? null)

  // 预检：逐 op 定位层 + 层内封闭集合（全部通过才应用）
  const errors: string[] = []
  const seen = new Set<string>()
  const resolved: Array<{ op: PlanPatchOp; layer: PatchLayerSpec }> = []
  for (const [i, op] of cmd.ops.entries()) {
    if (op.op === "revise" || op.op === "remove" || op.op === "split_rule" || op.op === "demote_to_intent") {
      const ref = parseRuleRef(op.ruleRef, evolutionV3 ? { evolutionV3: true } : undefined)
      if (!ref) {
        const raw = String((op as { ruleRef: unknown }).ruleRef)
        errors.push(`ops[${i}].ruleRef is invalid: ${raw}${anchorHintOf(anchorIndex, { raw, role: "ruleRef" })}`)
        continue
      }
      if (op.op === "demote_to_intent" && (ref.scope !== "global" || ref.intentId !== undefined)) {
        errors.push(`ops[${i}]: demote_to_intent can only target a top-level global rules[] rule — ${String((op as { ruleRef: unknown }).ruleRef)} is not scope global (phase and intent-local rules must be edited with revise/remove)`)
        continue
      }
      if (!ref.layer) {
        // 意图层键**不带** general/single 前缀的旧 P3 形态在 portfolio 下无法唯一定位到层
        // ⇒ 保持原判据显式拒绝；WP1 的分层形态自带层前缀，走下面正常定位。
        if (ref.intentId !== undefined) {
          const rawIntentRef = String((op as { ruleRef: unknown }).ruleRef)
          // 开关关闭 ⇒ 文案**逐字节**等于旧实现（V3 未 opt-in 的对照组据此逐字比对）；
          // 只有显式开了 V3 才追加"可改用分层意图键"的指引。
          errors.push(evolutionV3
            ? `ops[${i}]: intent-local rule targets (${rawIntentRef}) without a layer prefix cannot be resolved on a portfolio target (two layers may declare the same intent id); address the layer explicitly as general:intent:<id>:global:<priority> / single:<label>:intent:<id>:global:<priority>, or use revise_intent/add_intent/remove_intent/revise_edge with the layer key for whole-intent surgery`
            : `ops[${i}]: intent-local rule targets (${rawIntentRef}) are single-tree only in P3 — a portfolio target cannot resolve the layer for an unprefixed intent key; use revise_intent/add_intent/remove_intent/revise_edge with the layer key for whole-intent surgery, or patch a global/phase rule`)
          continue
        }
        // t1：层归属不明 ⇒ **只给诊断**（各层同 priority 的键 + 明说 harness 不替模型补前缀）
        const bareRaw = String((op as { ruleRef: unknown }).ruleRef)
        const hint = anchorHintOf(anchorIndex, {
          raw: bareRaw,
          role: "ruleRef",
          scope: ref.scope === "global" ? "global" : "phase",
          ...(ref.phaseId !== undefined ? { phaseId: ref.phaseId } : {}),
          priority: ref.priority,
        })
        const opFamily = op.op === "revise" || op.op === "remove" ? "revise/remove" : op.op
        errors.push(`ops[${i}]: for a portfolio target, ${opFamily} ruleRefs must carry a layer prefix (general:… / single:<label>:…); got ${bareRaw}${hint}`)
        continue
      }
      const layerPlan = layerPlanOf(ref.layer)
      const layerKey = layerKeyOf(ref.layer)
      if (!layerPlan) {
        // t1：层不存在 ⇒ 只给诊断（同 priority 在哪些真实层里存在；不替模型挑层）
        const hits: PatchRuleAnchor[] = []
        if (anchorIndex !== undefined) {
          for (const entry of anchorIndex.layers.values()) {
            for (const anchor of entry.anchors) {
              if (anchor.scope === "global" && anchor.priority === ref.priority) hits.push(anchor)
            }
          }
        }
        const hint = hits.length > 0
          ? `; priority ${ref.priority} exists in: ${hits.slice(0, ANCHOR_HINT_CROSS_LAYER_LIMIT).map(formatAnchorOf).join(", ")}${hits.length > ANCHOR_HINT_CROSS_LAYER_LIMIT ? " …" : ""} (the harness does not guess the layer)`
          : ""
        errors.push(`ops[${i}]: the ruleRef layer does not exist: ${String((op as { ruleRef: unknown }).ruleRef)} (available: general / ${target.singles.map((s) => `single:${s.label}`).join(" / ")})${hint}`)
        continue
      }
      if (op.op === "demote_to_intent") {
        const gate = intentLayerGate(layerPlan, `ops[${i}] (demote_to_intent) @${layerKey}`)
        if (gate !== null) {
          errors.push(gate)
          continue
        }
      }
      // WP1：带层的意图局部键 ⇒ 在该层树的 intents[].rules 里定位（每层独立命名空间，
      // 同名意图不再碰撞；H4 版本门控同样适用：V1 层树跳过意图校验却被执行侧当真）
      if (ref.intentId !== undefined) {
        const gate = intentLayerGate(layerPlan, `ops[${i}] (${op.op}) @${layerKey}`)
        if (gate !== null) {
          errors.push(gate)
          continue
        }
        const intent = findIntent(layerPlan, ref.intentId)
        if (intent === undefined) {
          const declared = intentsOf(layerPlan).map((x) => x.id)
          errors.push(`ops[${i}]: intent "${ref.intentId}" does not exist in layer ${layerKey} (declared: ${declared.length > 0 ? declared.join(", ") : "none"})`)
          continue
        }
        if (ref.scope !== "global") {
          errors.push(`ops[${i}]: intent-local rules have a single scope (global) — ${String((op as { ruleRef: unknown }).ruleRef)} cannot address a phase inside an intent`)
          continue
        }
        const exists = (intent.rules ?? []).some((r) => r.priority === ref.priority)
        const key = `${layerKey}:intent:${ref.intentId}:${ref.priority}`
        const ruleRef = (op as { ruleRef: string }).ruleRef
        if (!exists) {
          const hint = anchorHintOf(anchorIndex, {
            raw: ruleRef,
            role: "ruleRef",
            layerKey: `${layerKey}:${INTENT_LAYER_PREFIX}${ref.intentId}`,
            scope: "intent",
            priority: ref.priority,
          })
          errors.push(`ops[${i}]: ruleRef ${ruleRef} does not exist in intent "${ref.intentId}" of layer ${layerKey} (closed set; see the previous round's feedback for available values)${hint}`)
        } else if (seen.has(key)) errors.push(`ops[${i}]: ruleRef ${ruleRef} is operated on more than once in the same command`)
        else seen.add(key)
        resolved.push({ op, layer: ref.layer })
        if (op.op === "split_rule") {
          errors.push(...splitRuleIssuesOf(intent.rules ?? [], ref.priority, op.children, true, `ops[${i}]`))
        }
        continue
      }
      const chain = rulesOfScope(layerPlan, ref.scope === "global" ? "global" : ref.phaseId!)
      const exists = chain.some((r) => r.priority === ref.priority)
      const key = `${layerKey}:${ref.scope}:${ref.priority}`
      const ruleRef = (op as { ruleRef: string }).ruleRef
      if (!exists) {
        const hint = anchorHintOf(anchorIndex, {
          raw: ruleRef,
          role: "ruleRef",
          layerKey,
          scope: ref.scope === "global" ? "global" : "phase",
          ...(ref.phaseId !== undefined ? { phaseId: ref.phaseId } : {}),
          priority: ref.priority,
        })
        errors.push(`ops[${i}]: ruleRef ${ruleRef} does not exist in that layer tree (closed set; see the previous round's feedback for available values)${hint}`)
      } else if (seen.has(key)) errors.push(`ops[${i}]: ruleRef ${ruleRef} is operated on more than once in the same command`)
      else seen.add(key)
      resolved.push({ op, layer: ref.layer })
      if (op.op === "split_rule") {
        errors.push(...splitRuleIssuesOf(chain, ref.priority, op.children, false, `ops[${i}]`))
      }
      if (op.op === "demote_to_intent") {
        const target = chain.find((r) => r.priority === ref.priority)
        if (target !== undefined) errors.push(...demoteTargetIssuesOf(layerPlan, op, target, `ops[${i}]`))
      }
      continue
    }
    // ── P3 意图层 op：portfolio 下必须带 layer 键（与 add / set_fallback 同纪律）──
    if (isIntentLayerOp(op)) {
      const spec = parseLayerSpec(op.layer)
      if (!spec) {
        errors.push(`ops[${i}]: for a portfolio target, ${op.op} must provide the layer key ("general" or "single:<label>") — intent ids are only unique within a layer tree`)
        continue
      }
      const layerPlan = layerPlanOf(spec)
      if (!layerPlan) {
        errors.push(`ops[${i}]: layer does not exist: ${String(op.layer)} (available: general / ${target.singles.map((s) => `single:${s.label}`).join(" / ")})`)
        continue
      }
      // H4：意图层 op 只对 GamePlanV2 层树成立（V1 层树跳过意图校验却被执行侧当真）
      const gate = intentLayerGate(layerPlan, `ops[${i}] (${op.op}) @${layerKeyOf(spec)}`)
      if (gate !== null) {
        errors.push(gate)
        continue
      }
      resolved.push({ op, layer: spec })
      if (op.op === "revise_intent" || op.op === "remove_intent") {
        if (findIntent(layerPlan, op.intentRef) === undefined) {
          errors.push(`ops[${i}]: ${op.op}.intentRef "${op.intentRef}" does not exist in layer ${layerKeyOf(spec)} (closed set)`)
        }
      } else if (op.op === "revise_script") {
        const targetId = op.intentRef ?? (op.ruleRef !== undefined
          ? parseRuleRef(op.ruleRef, evolutionV3 ? { evolutionV3: true, allowScriptStep: true } : { allowScriptStep: true })?.intentId
          : undefined)
        const target = targetId !== undefined ? findIntent(layerPlan, targetId) : undefined
        if (target === undefined) {
          errors.push(`ops[${i}]: revise_script target intent "${String(targetId)}" does not exist in layer ${layerKeyOf(spec)} (closed set)`)
        } else if (op.ruleRef !== undefined) {
          const ref = parseRuleRef(op.ruleRef, evolutionV3 ? { evolutionV3: true, allowScriptStep: true } : { allowScriptStep: true })
          const steps = target.script?.steps
          if (ref === null || ref.scriptStep === undefined || !Array.isArray(steps) || ref.scriptStep >= steps.length) {
            errors.push(`ops[${i}]: revise_script.ruleRef ${op.ruleRef} does not exist in layer ${layerKeyOf(spec)} (the step index must be < the declared script.steps length)`)
          }
        }
      } else if (op.op === "add_intent") {
        if (findIntent(layerPlan, op.intent.id) !== undefined) {
          errors.push(`ops[${i}]: add_intent id "${op.intent.id}" already exists in layer ${layerKeyOf(spec)}`)
        }
        if (op.position !== undefined && typeof op.position === "object" && findIntent(layerPlan, op.position.afterIntentRef) === undefined) {
          errors.push(`ops[${i}]: add_intent.position.afterIntentRef "${op.position.afterIntentRef}" does not exist in layer ${layerKeyOf(spec)}`)
        }
      } else {
        const source = findIntent(layerPlan, op.from)
        if (source === undefined) {
          errors.push(`ops[${i}]: revise_edge.from "${op.from}" does not exist in layer ${layerKeyOf(spec)}`)
        } else if (!(source.next ?? []).some((e) => e.to === op.edge.to && e.priority === op.edge.priority)) {
          errors.push(`ops[${i}]: revise_edge.edge ${op.from} -> ${op.edge.to} @${op.edge.priority} does not exist in layer ${layerKeyOf(spec)}`)
        }
        if (op.to !== undefined && findIntent(layerPlan, op.to) === undefined) {
          errors.push(`ops[${i}]: revise_edge.to "${op.to}" is not a declared intent id of layer ${layerKeyOf(spec)} (edge closure must hold)`)
        }
      }
      continue
    }
    if (op.op === "add" || op.op === "set_fallback" || op.op === "revise_opening" || isTopLevelSectionOp(op)) {
      const spec = parseLayerSpec(op.layer)
      if (!spec) {
        errors.push(`ops[${i}]: for a portfolio target, ${op.op} must provide the layer key ("general" or "single:<label>")`)
        continue
      }
      const layerPlan = layerPlanOf(spec)
      if (!layerPlan) {
        errors.push(`ops[${i}]: layer does not exist: ${String(op.layer)} (available: general / ${target.singles.map((s) => `single:${s.label}`).join(" / ")})`)
        continue
      }
      // opening 三节按层归属（D2：opening 归 Single 层；general 层树同样可被 revise_opening 触及）
      if (op.op === "revise_opening") {
        const openingRaw = layerPlan.opening as unknown
        if (openingRaw === null || typeof openingRaw !== "object" || Array.isArray(openingRaw)) {
          errors.push(`ops[${i}]: revise_opening could not be located — layer ${layerKeyOf(spec)} has no opening section (expected {chooseActive, mulligan, reroll})`)
          continue
        }
        if (!Array.isArray(openingSectionOf(layerPlan, op.section))) {
          errors.push(`ops[${i}]: revise_opening.section "${op.section}" does not exist in layer ${layerKeyOf(spec)} (expected opening.{chooseActive,mulligan,reroll} arrays)`)
          continue
        }
      }
      resolved.push({ op, layer: spec })
      if (op.op === "add") {
        const scope = op.scope ?? "global"
        // 意图内规则增删同样受「意图键不带层前缀」限制（P3 单树专用；整意图 op 用 layer 键）
        if (op.intentRef !== undefined) {
          errors.push(`ops[${i}]: add.intentRef is single-tree only in P3 (intent-local rules cannot carry a layer prefix); use add_intent / revise_intent for whole-intent surgery on layer ${layerKeyOf(spec)}`)
        }
        if (scope !== "global" && !layerPlan.phases?.some((p) => p.phaseId === scope)) {
          errors.push(addScopeIssue(scope, layerPlan.phases, `ops[${i}]`, ` of layer ${layerKeyOf(spec)}`))
        }
        // position 引用若带层前缀必须与 add.layer 一致（层定位先于 position）
        if (op.position && typeof op.position === "object") {
          const posRef = "before" in op.position ? op.position.before : op.position.after
          const pre = parseRuleRef(posRef)
          if (pre?.layer && layerKeyOf(pre.layer) !== layerKeyOf(spec)) {
            // t1：层不一致 ⇒ 给出**请求层**同 priority 的可用锚点（层内引用才是合法形态）
            const requestedHint = anchorHintOf(anchorIndex, {
              raw: posRef,
              role: "position",
              layerKey: layerKeyOf(spec),
              scope: scope === "global" ? "global" : "phase",
              ...(scope !== "global" ? { phaseId: scope } : {}),
              priority: pre.priority,
            })
            errors.push(`ops[${i}]: the position reference layer does not match add.layer: ${posRef} vs ${String(op.layer)}${requestedHint}`)
          }
        }
        // M5：位置引用必须与 add.scope 同链（scope 定位先于 position）
        errors.push(...addPositionScopeIssues(scope, op.position ?? "end", `ops[${i}]`, {
          ...(anchorIndex !== undefined ? { anchorIndex } : {}),
          layerKey: layerKeyOf(spec),
        }))
      }
      continue
    }
    const _exhaustive: never = op
    void _exhaustive
  }
  if (errors.length > 0) return { ok: false, errors }

  // 应用：按层分组（保持组内 op 顺序；跨层树互不干扰），逐层走同一 finalize
  const groupByLayer = new Map<string, { layer: PatchLayerSpec; ops: PlanPatchOp[] }>()
  for (const { op, layer } of resolved) {
    const key = layerKeyOf(layer)
    const g = groupByLayer.get(key) ?? { layer, ops: [] }
    g.ops.push(op)
    groupByLayer.set(key, g)
  }
  let outGeneral = structuredClone(target.general)
  outGeneral.rules = outGeneral.rules ?? []
  outGeneral.phases = outGeneral.phases ?? []
  const outSingles = new Map(target.singles.map((s) => [s.label, { ...s, plan: structuredClone(s.plan) }]))
  for (const s of outSingles.values()) {
    s.plan.rules = s.plan.rules ?? []
    s.plan.phases = s.plan.phases ?? []
  }
  const allVerdicts: PatchVerdict[] = []
  for (const { layer, ops } of groupByLayer.values()) {
    const tree = layer.kind === "general" ? outGeneral : outSingles.get(layer.label)!.plan
    const verdicts: PatchVerdict[] = []
    for (const op of ops) {
      const r = applyOneOp(tree, op, layer, verdicts, anchorIndex, evolutionV3)
      if (!r.ok) return { ok: false, errors: r.errors }
    }
    // 合并后重跑 §3.4 的结构腿（逐层；#9–#11 由调用方的 validateGamePlan 兜）
    const normalizeBeforeCheck = evolutionV4 && !preserveRawFields
    const merged = normalizeBeforeCheck ? normalizePlanNumericFields(tree) : tree
    if (isV2Tree(merged)) {
      const structural = intentStructuralIssues((merged as PlanTreeView).intents)
      if (structural.length > 0) {
        return { ok: false, errors: structural.map((m) => `post-merge intent validation failed @${layerKeyOf(layer)}: ${m} (the whole command was rejected; nothing was partially applied)`) }
      }
    }
    // finalize：只 normalize + 重算 planId。谱系字段由**定稿方**写：
    // - reflect 的 finalizeMerged → plan-lineage.ts（parent=上一代发布物、derived=直接工作树）；
    // - author / compose 首代收尾 → applyFirstGenerationLineage（parent=null、无 derived）。
    // 本模块是中间合并，不写 parentPlanId / derivedFromPlanId：否则 compose 的首代组合会
    // 把 patch 工作树误记成谱系，reflect 的中间树也会带着过期的来源。
    // Strict reflect inspects the uncoerced tree before assigning a new content ID.
    const normalized = preserveRawFields || normalizeBeforeCheck ? merged : normalizePlanNumericFields(tree)
    if (!preserveRawFields) normalized.planId = computePlanId(normalized)
    if (layer.kind === "general") outGeneral = normalized
    else {
      const s = outSingles.get(layer.label)!
      s.plan = normalized
    }
    allVerdicts.push(...verdicts)
  }
  return {
    ok: true,
    portfolio: { general: outGeneral, singles: [...outSingles.values()].map((s) => ({ label: s.label, plan: s.plan })) },
    appliedOps: cmd.ops,
    verdicts: allVerdicts,
    touchedLayers: [...groupByLayer.keys()],
  }
}

interface PatchApplyOptions {
  anchorIndex?: PatchAnchorIndex
  preserveRawFields?: boolean
  evolutionV3?: boolean
  evolutionV4?: boolean
  frozenPatchMode?: FrozenPatchMode
  allowLocalSearch?: boolean
  onlyLocalSearch?: boolean
}

/**
 * 应用 patch ops：单树目标（`GamePlanV1`，旧行为零变化）或 portfolio 目标
 * （`PatchPlanTarget`，general + singles 分层，见 applyPlanPatchPortfolio）。
 *
 * 第三参数 = **锚点反馈**（t1）：给了 `anchorIndex` 时，失效 ruleRef / 失效插入锚点的错误
 * 文案追加「同层可用键 + 动作/卡 + 最近候选」；不给（默认、control 臂）⇒ 全部错误文案
 * 逐字节等于旧实现。它只影响**被拒绝时的文案**：不影响原子性（仍是整批拒绝/不部分应用）、
 * 不增加轮次、不替模型改写任何 op。
 *
 * `opts.evolutionV3`（WP1）：true ⇒ portfolio 目标接受**分层意图键**
 * `general:intent:<id>:global:<p>` / `single:<label>:intent:<id>:global:<p>`（意图局部
 * 规则的 revise/remove），单树目标不受影响（单树无层，带层键照旧拒收）。缺省/false ⇒
 * 全部行为与文案逐字节等于旧实现。
 */
export function applyPlanPatch(currentPlan: GamePlanV1, cmd: PlanPatchCommand, opts?: PatchApplyOptions): PlanPatchApplyResult
export function applyPlanPatch(target: PatchPlanTarget, cmd: PlanPatchCommand, opts?: PatchApplyOptions): PlanPatchPortfolioApplyResult
export function applyPlanPatch(
  target: GamePlanV1 | PatchPlanTarget,
  cmd: PlanPatchCommand,
  opts?: PatchApplyOptions,
): PlanPatchApplyResult | PlanPatchPortfolioApplyResult {
  const frozen = opts?.frozenPatchMode
  if (frozen) {
    // Legacy merge helpers fill absent rule/phase arrays; frozen input must not be repaired,
    // especially on untouched layers whose content ID is deliberately preserved.
    const baseLayers = isPortfolioTarget(target) ? [{ label: "general", plan: target.general }, ...target.singles] : [{ label: "plan", plan: target }]
    const malformed = baseLayers.flatMap(({ label, plan }) => (["rules", "phases"] as const)
      .filter(k => !Array.isArray(plan[k])).map(k => `${label}.${k}: required array in frozen base`))
    if (malformed.length > 0) return { ok: false, errors: malformed }
    // Direct callers with hand-built ops must not bypass the parser's frozen mesh whitelist.
    const baseFrozenKeys = frozenOpKeys(frozen)
    const keys = opts?.onlyLocalSearch
      ? { revise_local_search: LOCAL_SEARCH_OP_KEYS }
      : opts?.allowLocalSearch
        ? { ...baseFrozenKeys, revise_local_search: LOCAL_SEARCH_OP_KEYS }
        : baseFrozenKeys
    for (const [i, op] of cmd.ops.entries()) {
      if (!Object.hasOwn(keys, op.op) || Object.keys(op).some(k => !keys[op.op]!.has(k))) {
        return { ok: false, errors: [`ops[${i}] (${op.op}) is outside the frozen ${frozen} patch surface`] }
      }
    }
  }
  if (opts?.onlyLocalSearch) {
    const idx = cmd.ops.findIndex((op) => op.op !== "revise_local_search")
    if (idx >= 0) return { ok: false, errors: [`ops[${idx}]: only revise_local_search is allowed in local-search-only mode`] }
  } else if (!opts?.allowLocalSearch) {
    const lsIdx = cmd.ops.findIndex((op) => op.op === "revise_local_search")
    if (lsIdx >= 0 && !opts?.evolutionV4) {
      return { ok: false, errors: [`ops[${lsIdx}]: revise_local_search requires allowLocalSearch or evolutionV4`] }
    }
  }
  if (!opts?.evolutionV4 && frozen !== "stage1") {
    const blocked = cmd.ops.findIndex(op => op.op === "revise_hand_policy" || op.op === "revise_on_defeat_choose_active"
      || (op.op === "revise_intent" && V4_INTENT_KEYS.some(k => op[k] !== undefined)))
    if (blocked >= 0) return { ok: false, errors: [`ops[${blocked}]: this tactical patch requires --evolution-v4`] }
  }
  const merged = isPortfolioTarget(target)
    ? applyPlanPatchPortfolio(target, cmd, opts?.anchorIndex, opts?.preserveRawFields, opts?.evolutionV3 === true, opts?.evolutionV4 === true)
    : applyPlanPatchSingle(target, cmd, opts?.anchorIndex, opts?.evolutionV4 === true && !opts.preserveRawFields)
  if (!frozen || !merged.ok) return merged
  const layers = "portfolio" in merged
    ? [{ label: "general", plan: merged.portfolio.general }, ...merged.portfolio.singles]
    : [{ label: "plan", plan: merged.plan }]
  const errors = layers.flatMap(({ label, plan }) => frozenPatchCapabilityIssues(plan, frozen).map(e => `${label}: ${e}`))
  return errors.length ? { ok: false, errors } : merged
}

/** patch 合成 verdicts 的 ruleRef 前缀（ruleRefWarnings 的白名单）：
 *  单树格式 `add:*` / `fallback`；组合模式带层前缀 `general:fallback` /
 *  `single:<label>:fallback`（add 合成 ref 的 `add:` 前缀始终整体前置）；
 *  P3 意图层合成 ref：`intent:<id>`（revise/remove_intent）/ `add_intent:<id>` /
 *  `edge:<from>-><to>@<p>`（revise_edge），portfolio 下带 `general:` / `single:<label>:`
 *  层前缀（`isSyntheticPatchRef` 用正则同时接受两种形态）；
 *  **opening 段锚点 `opening:0`（2026-09-21 B 线）**：`revise_opening` 的 verdict 归因键。
 *  它是 opening 三节的段落锚点（无 priority、按数组序），不是规则键——闭集
 *  `collectRuleKeys` 只在**基树**至少有一条 opening 条目时才纳入该键，故
 *  「在空 opening 上加条目」「清空 opening」两类合法修订都会被闭集检查误报；
 *  patch 模式下与本函数的其它合成 ref 同待遇（劝告通道放行）。
 *  **顶层段键 `budget` / `values` / `roles`（2026-10-11 修复批② + P1-4）**：`revise_budget` /
 *  `revise_values` / `revise_roles` 的 verdict 归因键。与 opening:0 同因（段键不在
 *  `collectRuleKeys` 的值集里），且「创建段 / 删除段」两类修订必然不在基树闭集内 ⇒
 *  同待遇放行。 */
export function isSyntheticPatchRef(ref: string): boolean {
  if (ref.startsWith("add:") || ref === "fallback" || ref === "general:fallback" || /^single:[^:]+:fallback$/.test(ref)) return true
  const bare = /^(?:general|single:[^:]+):/.test(ref) ? ref.replace(/^(?:general|single:[^:]+):/, "") : ref
  if (bare === "opening:0") return true
  if (bare === "budget" || bare === "values" || bare === "roles" || bare === "handPolicy" || bare === "onDefeatChooseActive" || bare === "localSearch") return true
  return bare.startsWith("intent:") || bare.startsWith("add_intent:") || bare.startsWith("edge:")
}

// ── 原子提交（P1-7）：整组 op 一次落地 + 声明合并后 planId ─────────────────────

/**
 * 纯函数：canonical ops 组的 sha256（`stableStringify` 后取小写 hex）。
 *
 * 用途 = 服务端候选 payload 的**同一组 ops** 的机器可读摘要：probe 报告记录它，
 * route-audit 绑定记录它，`atomicSet.candidateOpsSha256` 回抄它，提交时再核一遍。
 * 只覆盖 ops 本身；predictions 是 payload 的另一半（进 binding 的 `predictions`，由
 * merged planId 复核）。
 */
export function patchOpsSha256Of(ops: readonly PlanPatchOp[]): string {
  return createHash("sha256").update(stableStringify(ops)).digest("hex")
}

/**
 * 纯函数：一次原子提交的 `patchSetId`（**内容寻址**：同 basePlanId + 同 planId + 同整组 ops
 * ⇒ 同 id；不依赖时间/随机数，复跑可核对）。形态 `patchset-<sha256 前 16 hex>`。
 *
 * 身份含义 = 「这一组 op 作用在这棵 base 上、合并成这棵 plan」；不同的 op 分组天然不同 id。
 */
export function atomicPatchSetIdOf(input: {
  basePlanId: string
  planId: string
  ops: readonly PlanPatchOp[]
}): string {
  const digest = createHash("sha256")
    .update(stableStringify({ basePlanId: input.basePlanId, planId: input.planId, ops: input.ops }))
    .digest("hex")
  return `patchset-${digest.slice(0, 16)}`
}

/** `atomicSetCommitOf` 的输入：声明 + 服务端实测（合并后重算的 planId） */
export interface AtomicSetCommitInput {
  atomicSet: PlanPatchAtomicSet
  /** 被替换计划 / 合并前工作树的 planId（落 `patchSets[].basePlanId`，也是谱系 parent 的来源） */
  basePlanId: string
  /**
   * 服务端**合并后**（同一份 finalize 收尾之后）按内容寻址重算的 planId。
   * 普通 patch 的 `applyPlanPatch` 返回的是合并树、planId 由调用方收尾时重算；原子提交要求
   * 调用方把收尾后的值传进来，比较才与落盘树一致。
   */
  mergedPlanId: string
  ops: readonly PlanPatchOp[]
  /** portfolio 下该次提交的目标层（`general` / `single:<label>`）；单树缺省 */
  layer?: string
}

/**
 * 纯函数：原子提交的**全或无**判定（服务端在**推进工作树之前**调用）。
 *
 * 判定三条：
 * 1. 声明的 `atomicSet.planId` == 服务端按内容寻址重算的合并后 planId（不符 ⇒ 整组拒绝）；
 * 2. 若带 `candidatePlan`（复合分支），它的 `planId` 也必须等于合并后 planId ——
 *    提交的整包必须就是受测的整包，**不是**从包里抄一节 opening；
 * 3. 若带 `candidatePlan`，它的 `parentPlanId` 必须等于本次提交的 `basePlanId`
 *    （portfolio = 该层的合并前工作树）——受测整包必须**从被替换的那棵树分叉**；
 *    父代不同 ⇒ 即使合并后的 planId 恰好相同也整组拒绝。`sha256` / `diffSummary` 是声明
 *    回抄（首改闸已与审计绑定逐字段比对），提交时**不重新哈希**文件字节。
 *
 * 返回失败时**没有任何部分应用**：工作树由调用方在成功之后才赋值，本函数纯读。
 */
export function atomicSetCommitOf(input: AtomicSetCommitInput): { ok: true; record: AtomicPatchSetRecord } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (input.mergedPlanId !== input.atomicSet.planId) {
    errors.push(
      `atomicSet declares the merged planId ${input.atomicSet.planId}, but the server-side content-addressed recompute of the merged tree is ${input.mergedPlanId} — the whole op group was rejected (nothing was applied, no partial application); re-emit the complete group that merges to the declared planId, or fix the ops that do not reproduce the tested package`,
    )
  }
  const candidatePlan = input.atomicSet.candidatePlan
  if (candidatePlan !== undefined && candidatePlan.planId !== input.mergedPlanId) {
    errors.push(
      `atomicSet.candidatePlan.planId ${candidatePlan.planId} does not equal the merged content-addressed planId ${input.mergedPlanId} — the committed package is not the tested candidate (a composite commit must reproduce the whole tested plan, not one section copied out of it); nothing was applied`,
    )
  }
  if (candidatePlan !== undefined && candidatePlan.parentPlanId !== input.basePlanId) {
    errors.push(
      `atomicSet.candidatePlan.parentPlanId ${JSON.stringify(candidatePlan.parentPlanId)} does not equal the replaced plan's planId ${input.basePlanId}${input.layer !== undefined ? ` (layer ${input.layer})` : ""} — the committed package must descend from the tree it replaces; a different parent is a different package even when the merged planId matches, so the whole op group was rejected (nothing was applied)`,
    )
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    record: {
      patchSetId: atomicPatchSetIdOf({ basePlanId: input.basePlanId, planId: input.mergedPlanId, ops: input.ops }),
      planId: input.mergedPlanId,
      basePlanId: input.basePlanId,
      opsCount: input.ops.length,
      ...(input.layer !== undefined ? { layer: input.layer } : {}),
      ...(candidatePlan !== undefined ? { candidatePlan: structuredClone(candidatePlan) } : {}),
      ...(input.atomicSet.useCandidateOps === true ? { useCandidateOps: true } : {}),
      ...(input.atomicSet.candidateOpsSha256 !== undefined ? { candidateOpsSha256: input.atomicSet.candidateOpsSha256 } : {}),
    },
  }
}
