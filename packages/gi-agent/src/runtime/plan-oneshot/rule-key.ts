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
 * rule-key — 规则归因键（ruleRef / trace perRuleHits 键）的唯一拼键/解析 helper
 * （两层决策树 D4 定稿格式；键面规定即下文 20-45 行的格式清单）。
 *
 * 键格式：
 * - 旧格式（无层，单树时代，必须继续可读可写、逐字节一致）：
 *   `global:<priority>` / `phase:<phaseId>:<priority>` / `opening:0`
 *   （opening 规则无 priority 字段，trace 侧恒记 0）。
 * - 新格式 = 层前缀 + 旧键：`general:global:5` / `single:<label>:phase:burst:20` /
 *   `single:<label>:opening:0`。label = manifest `singles[].label`（缺省 =
 *   opponentDeckCode），禁止为空或含 ':'（portfolio 校验拒绝）。
 * - intent 层（GamePlanV2，2026-09-15 strategy-mesh-unification P1，设计 §4.4/§7.2）：
 *   意图局部规则的键 = `intent:<intentId>:global:<priority>`（意图内单作用域，
 *   恒为 global；intentId 禁 ':'，由 PHASE_ID_RE 校验 #1 保证）。**不带**
 *   general:/single: 层前缀——意图的归属层由计划本身承载，键面按设计保持唯一的
 *   canonical 形态（跨层同 id 的合并风险见 mesh-stats 注记）。
 * - **分层意图键**（WP1，V3 显式 opt-in）：层前缀与意图前缀**可以叠加**——
 *   `general:intent:<intentId>:global:<priority>` /
 *   `single:<label>:intent:<intentId>:global:<priority>`（脚本步同理：
 *   `…:script:<k>`）。动机：无前缀的 canonical 形态让**两层同名意图**在
 *   portfolio 索引/补丁里相撞（`patchAnchorIndexOf` 的 `intent:<id>` 层键），
 *   且组合模式下无法唯一定位层 ⇒ 意图局部规则在 portfolio 目标上不可修补。
 *   分层形态把「归属层 + 意图 id」两个维度都写进键面，消解碰撞。
 *   **默认关闭**：只有调用方显式传 `evolutionV3: true` 时才拼/解析该形态
 *   （`formatRuleKey` 由入参形状驱动；`parseRuleKey` / `collectRuleKeys` 走 opts），
 *   未传参的调用点读到/产出的键逐字节等于旧格式。旧无前缀形态**始终**可读
 *   （向后兼容：旧 trace / 旧计划 / 旧测试不动）。
 * - 意图**脚本步**（方案 B P1，2026-09-30 intent option sequences，设计 §5.1）：
 *   键 = `intent:<intentId>:script:<k>`，k = `script.steps` 的**数组下标**（0-based）。
 *   新增 base 形态 `script:<k>`，**只在 `layer === "intent"` 时合法**（`parseRuleKey`
 *   对无 intent 前缀的 `script:<k>` 返回 null，fail closed，与 opening 键的既有处置同风格）。
 *   **该 scope 下 `priority` 字段的语义 = 步序**（不是 first-match 优先级、也不是排序键）——
 *   消费侧不得把它当链上优先级读（§5.1 的显式口径）。
 *   步序取 0-based 数组下标的理由（与 §5.1 表格"1-based 步序"的一处措辞差异）：§4.2 的
 *   伪码在游标算术（`scriptStepIndex = rule.scriptStep + 1`）与 exhausted 判据
 *   （`step = steps.length`）里逐处使用 0-based 游标值，1-based 会让两处都错位。
 * - ablate 的合成新增规则标记 `add:` 继续整体前置（如 `add:single:hongniu:global:3`）。
 * - Tier 0 全局反射层：`reflex:<priority>`；层化形态为 `general:reflex:<priority>` /
 *   `single:<label>:reflex:<priority>`。旧 RuleScope 保持不变，扩展只落在 RuleKeyScope。
 *
 * 全仓库拼键/解析一律收敛到本模块（trace finalize / plan-player-io thenMiss /
 * plan-replay / cli/modules / eval-game / plan-patch / run-plan-ablate /
 * run-plan-reflect / cli/evidence-extract），不得再散落模板字符串。
 */

import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"

/**
 * 键面遍历的**最小计划视图**（V1 / V2 都适配）：两版只在 `version` 字面量与
 * `intents` 键上不同，而本模块一律走**结构视图**读取（不 import game-plan-v2.ts：
 * 后者反向依赖本模块的 `formatRuleKey`，会成环）。GamePlanV1 / GamePlanV2 都可赋给
 * 本类型 ⇒ 调用方（trace finalize / agent-loop / reflect / plan-replay / 测试）无需转型。
 */
export type RuleKeyPlanView = Omit<GamePlanV1, "version"> & {
  version: string
  reflexRules?: DecisionRuleV1[]
}

export type RuleScope = "global" | "phase" | "opening" | "script"
/** 归因键的扩展作用域；保留旧 RuleScope 联合，避免既有按旧闭集建表的消费者被迫改键面。 */
export type RuleKeyScope = RuleScope | "reflex"
/** 层维度：portfolio 的 general/single（层前缀）与 GamePlanV2 的 intent（意图局部，§4.4） */
export type RuleLayer = "general" | "single" | "intent"

/**
 * 键面解析出的**层归属**（`parseRuleKey` 的 `layer`）——**形态与旧实现逐字相同**，
 * 不新增判别值（新增 kind 会强制所有只读层前缀的消费侧改分支，而层语义本身没变：
 * `general:intent:<id>:…` 的层仍然就是 general）。
 *
 * - `general` / `single`：portfolio 层前缀（floor 规则，或分层意图形态的层段）；
 * - `intent`：**旧**的无层前缀意图形态 `intent:<id>:…`——归属层由计划本身承载，
 *   键面不写层（§4.4 canonical 形态）。
 */
export type ParsedRuleKeyLayer = { kind: "general" } | { kind: "single"; label: string } | { kind: "intent"; id: string }

/** parseRuleKey 的解析结果 */
export interface ParsedRuleKey {
  /** 层维度；缺省 = 旧单树格式（无前缀）。`intent` 形态带意图 id（§4.4） */
  layer?: ParsedRuleKeyLayer
  /**
   * **WP1 分层意图形态**的意图 id：`general:intent:<id>:…` / `single:<label>:intent:<id>:…`
   * 解析后置于此字段（同时 `layer` = 该层）。旧无前缀形态**不填本字段**（其 id 在
   * `layer.id`，保持 `layer.kind === "intent"` 的旧判据可用）。
   *
   * 消费侧一律走 {@link parsedIntentIdOf} 读意图维度，不要各自判两处。
   */
  intentId?: string
  scope: RuleKeyScope
  /** scope === "phase" 时必存在 */
  phaseId?: string
  priority: number
  /** `add:` 前缀（ablate 合成新增规则）；未带前缀时该字段缺省 */
  added?: boolean
}

/**
 * 解析出的键所寻址的**意图 id**（两种前缀形态都算）：`intent:<id>:…` 与
 * `general:intent:<id>:…` / `single:<label>:intent:<id>:…`；非意图键 ⇒ undefined。
 * 消费侧（plan-patch / 回放 / trace 校验）一律走本函数，不得各自重复判。
 */
export function parsedIntentIdOf(parsed: ParsedRuleKey): string | undefined {
  if (parsed.intentId !== undefined) return parsed.intentId
  return parsed.layer?.kind === "intent" ? parsed.layer.id : undefined
}

/**
 * 解析出的键的**层归属**（不含意图维度）：分层意图形态取其层；旧无前缀意图形态
 * （`intent`）返回 undefined（归属层由计划承载，键面无法判定）；无层键返回 undefined。
 */
export function parsedLayerOf(parsed: ParsedRuleKey): { kind: "general" } | { kind: "single"; label: string } | undefined {
  const layer = parsed.layer
  if (layer === undefined) return undefined
  if (layer.kind === "general") return { kind: "general" }
  if (layer.kind === "single") return { kind: "single", label: layer.label }
  return undefined
}

/** formatRuleKey 的输入（拼键侧持有的扁平层标注，与 trace matchedRule 同形） */
export interface RuleKeyParts {
  scope: RuleKeyScope
  /**
   * scope === "global"：链上 first-match 优先级；scope === "phase"：同上；
   * scope === "opening"：恒 0（无 priority 字段）；**scope === "script"：步序**
   * （`script.steps` 数组下标，**不是**优先级——见文件头的 script 形态注记）。
   */
  priority: number
  /** scope === "phase" 的阶段 id；缺省按 "?" 占位（沿用旧格式 `phase:?:<p>` 先例） */
  phaseId?: string | null
  /** 层维度；缺省 = 旧单树格式（无前缀） */
  layer?: RuleLayer
  /** layer === "single" 时的 label（由调用方保证已设）；缺省按 "?" 占位 */
  layerLabel?: string | null
  /**
   * layer === "intent" 时的意图 id（§4.4：`intent:<id>:global:<p>`）；缺省按 "?" 占位。
   *
   * **WP1 分层形态**：`layer` 为 `"general"` / `"single"` **且**本键已设 ⇒ 层前缀之后
   * 再拼一段意图前缀，得 `general:intent:<id>:…` / `single:<label>:intent:<id>:…`。
   * 该形态由入参形状驱动（无独立开关）：不传 `intentId` 的旧调用点逐字节不变。
   */
  intentId?: string | null
  /** ablate 合成新增规则：整体前置 "add:" */
  added?: boolean
}

const PRIORITY_RE = "-?\\d+(?:\\.\\d+)?"
const GLOBAL_KEY_RE = new RegExp(`^global:(${PRIORITY_RE})$`)
const PHASE_KEY_RE = new RegExp(`^phase:([^:]+):(${PRIORITY_RE})$`)
const OPENING_KEY_RE = new RegExp(`^opening:(${PRIORITY_RE})$`)
const REFLEX_KEY_RE = new RegExp(`^reflex:(${PRIORITY_RE})$`)
/** 脚本步键的 base 形态；步序恒为非负整数（§5.1：`script:<k>`，k = 数组下标） */
const SCRIPT_KEY_RE = /^script:(\d+)$/

/**
 * 拼键。无层时输出与旧格式逐字节一致：
 * `global:<p>` / `phase:<phaseId>:<p>` / `opening:0`（opening 恒记 0，忽略入参 priority）。
 * layer === "intent" 时前缀 `intent:<intentId>:`（§4.4；不带 general/single 前缀）。
 * layer === "general" / "single" **且** `intentId` 已设时输出**分层意图形态**
 * `general:intent:<id>:…` / `single:<label>:intent:<id>:…`（WP1；层与意图两段前缀叠加）。
 * scope === "script" 时 base 为 `script:<priority>`（priority = 步序），**只有**
 * 带意图前缀的形态是合法可解析键（`intent:<id>:script:<k>` 与分层形态
 * `general:intent:<id>:script:<k>` 等）；其它 layer 组合下本函数仍照拼（纯函数不抛），
 * 但 `parseRuleKey` 会判 null（fail closed）。
 */
export function formatRuleKey(parts: RuleKeyParts): string {
  const bare = parts.scope === "phase"
    ? `phase:${parts.phaseId ?? "?"}:${parts.priority}`
    : parts.scope === "opening"
      ? "opening:0"
      : parts.scope === "script"
        ? `script:${parts.priority}`
        : parts.scope === "reflex"
          ? `reflex:${parts.priority}`
          : `global:${parts.priority}`
  const layerPrefix = parts.layer === undefined
    ? ""
    : parts.layer === "general"
      ? "general:"
      : parts.layer === "single"
        ? `single:${parts.layerLabel ?? "?"}:`
        : `intent:${parts.intentId ?? "?"}:`
  // WP1：层前缀 + 意图前缀（层是 general/single 时 intentId 才会被消费；
  // layer === "intent" 已在上面拼过意图段，故这里排除以免重复）。
  const intentSuffix = parts.intentId !== undefined && parts.intentId !== null
    && (parts.layer === "general" || parts.layer === "single")
    ? `intent:${parts.intentId}:`
    : ""
  return `${parts.added === true ? "add:" : ""}${layerPrefix}${intentSuffix}${bare}`
}

/** `parseRuleKey` 的可选开关（WP1：分层意图形态只在显式 opt-in 下解析） */
export interface RuleKeyParseOptions {
  /**
   * true ⇒ 额外接受**分层意图形态** `general:intent:<id>:…` /
   * `single:<label>:intent:<id>:…`（含 `script` 步键）。缺省/false ⇒ 这些输入仍返回
   * null（与旧实现逐字节一致：以前它们就是非法键面）。旧无前缀 `intent:<id>:…`
   * **两种取值下都可读**（向后兼容）。
   */
  evolutionV3?: boolean
}

/**
 * 解析。同时接受旧格式、层前缀格式、intent 前缀格式与 `add:` 前缀；垃圾输入返回 null。
 * 注意：本函数接受 opening 键（`opening:0` 等）——只消费 global/phase 的旧调用方
 * （plan-patch / run-plan-ablate）在各自的薄包装里把 opening 继续判为非法。
 * intent 前缀（`intent:<id>:global:<p>`）解析为 layer = { kind: "intent", id }，
 * 消费侧按需自行决定是否接受（P1 起 plan-patch 仍拒绝，见其 parseRuleRef）。
 *
 * **分层意图形态**（WP1，`opts.evolutionV3 === true` 时才解析）：层前缀之后再吃一段
 * `intent:<id>:`，得 `general_intent` / `single_intent` 两个判别值。
 *
 * **脚本步键**（§5.1）：`^script:(\d+)$` **且必须已解析出意图前缀**（`intent` /
 * `general_intent` / `single_intent`），否则返回 null（fail closed）——裸 `script:0` /
 * `general:script:0` / `single:x:script:0` 都不是合法键面。
 */
export function parseRuleKey(key: string, opts?: RuleKeyParseOptions): ParsedRuleKey | null {
  if (typeof key !== "string" || key.length === 0) return null
  let rest = key
  let added = false
  if (rest.startsWith("add:")) {
    added = true
    rest = rest.slice(4)
  }
  let layer: ParsedRuleKeyLayer | undefined
  let intentId: string | undefined
  if (rest.startsWith("general:")) {
    layer = { kind: "general" }
    rest = rest.slice("general:".length)
  } else if (rest.startsWith("single:")) {
    // label 取到下一个 ':' 为止（label 本身禁止含 ':'，由 portfolio 校验保证）
    const idx = rest.indexOf(":", "single:".length)
    if (idx < 0) return null
    const label = rest.slice("single:".length, idx)
    if (label.length === 0) return null
    layer = { kind: "single", label }
    rest = rest.slice(idx + 1)
  } else if (rest.startsWith("intent:")) {
    // intentId 取到下一个 ':' 为止（意图 id 禁止含 ':'，由 §3.4 校验 #1 保证）
    const idx = rest.indexOf(":", "intent:".length)
    if (idx < 0) return null
    const id = rest.slice("intent:".length, idx)
    if (id.length === 0) return null
    layer = { kind: "intent", id }
    rest = rest.slice(idx + 1)
  }
  // WP1：层前缀之后可再叠一段意图前缀（仅显式 opt-in；否则整键照旧判 null）
  if (opts?.evolutionV3 === true && (layer?.kind === "general" || layer?.kind === "single") && rest.startsWith("intent:")) {
    const idx = rest.indexOf(":", "intent:".length)
    if (idx < 0) return null
    const id = rest.slice("intent:".length, idx)
    if (id.length === 0) return null
    intentId = id
    rest = rest.slice(idx + 1)
  }
  const base = (b: { scope: RuleKeyScope; phaseId?: string; priority: number }): ParsedRuleKey => ({
    ...(layer !== undefined ? { layer } : {}),
    ...(intentId !== undefined ? { intentId } : {}),
    ...b,
    ...(added ? { added: true } : {}),
  })
  let m = GLOBAL_KEY_RE.exec(rest)
  if (m) return base({ scope: "global", priority: Number(m[1]) })
  m = PHASE_KEY_RE.exec(rest)
  if (m) return base({ scope: "phase", phaseId: m[1], priority: Number(m[2]) })
  m = OPENING_KEY_RE.exec(rest)
  if (m) return base({ scope: "opening", priority: Number(m[1]) })
  m = REFLEX_KEY_RE.exec(rest)
  if (m) return base({ scope: "reflex", priority: Number(m[1]) })
  // 脚本步键：只在意图前缀下合法（§5.1：裸 / general / single 形态一律 fail closed）
  m = SCRIPT_KEY_RE.exec(rest)
  if (m && (layer?.kind === "intent" || intentId !== undefined)) {
    return base({ scope: "script", priority: Number(m[1]) })
  }
  return null
}

/**
 * 计划里的**意图局部规则**（GamePlanV2 `intents[].rules`）及其 canonical 归因键。
 *
 * H8（2026-09-20 静态工具审计修复）：意图局部规则此前不在任何「收集规则键」的通道里——
 * `collectRuleKeys` 只走 global + phases，`pattern-stats.ts` 的规则池同样只走 global +
 * phases ⇒ 意图内的旗标写侧（`sets`）对 lint 不可见，全局读侧被误报成
 * `orphan read`（与同树 validate 的结论相反：validate 走 validateIntents →
 * validateFlagKeys，看得见该写侧）。
 *
 * 本函数是意图局部规则遍历的**单一来源**（两处消费点共用，避免判据漂移）：
 * - 键 = `formatRuleKey({ scope:"global", priority, layer:"intent", intentId })`
 *   ⇒ canonical `intent:<id>:global:<p>`，**不带** general:/single: 层前缀
 *   （§4.4：意图的归属层由计划本身承载）；与运行期 trace 的 perRuleHits 键同域
 *   （plan-player-io 的 matchedRule 走同一拼键），故零命中告警/verdict ruleRef 校验
 *   与 perRuleHits 对得上。
 * - **WP1 分层形态**：`layer` 参数给定时（portfolio 逐层调用）产出
 *   `general:intent:<id>:…` / `single:<label>:intent:<id>:…`，但**仅当**
 *   `opts.evolutionV3 === true`。缺省（不给层 / 不给开关）⇒ 逐字节等于旧键。
 * - 不 import game-plan-v2.ts：后者反向依赖本模块的 `formatRuleKey`（循环）。
 *   故结构视图按最小键面读取（`intents` 对 V1 计划不存在 ⇒ 恒空数组）。
 * - 防御：id 必须是非空字符串、`rules` 必须是数组、`priority` 必须是有限数字，
 *   其余条目跳过（validate 另行拒收这些形态；本函数保证不产出
 *   `intent:?:global:undefined` 一类垃圾键）。
 */
export interface IntentLocalRuleRef {
  intentId: string
  rule: DecisionRuleV1
  /** canonical / 分层 intent 层键 `intent:<id>:global:<p>` 或 `general:intent:<id>:global:<p>` */
  ref: string
}

/** 意图键拼键的层标注（缺省 = canonical 无前缀形态） */
function intentKeyLayerParts(
  layer: { kind: "general" } | { kind: "single"; label: string } | undefined,
  evolutionV3: boolean | undefined,
): Pick<RuleKeyParts, "layer" | "layerLabel" | "intentId"> {
  return evolutionV3 === true && layer !== undefined
    ? layer.kind === "general"
      ? { layer: "general" }
      : { layer: "single", layerLabel: layer.label }
    : { layer: "intent" }
}

export function intentLocalRulesOf(
  plan: RuleKeyPlanView,
  layer?: { kind: "general" } | { kind: "single"; label: string },
  opts?: { evolutionV3?: boolean },
): IntentLocalRuleRef[] {
  const out: IntentLocalRuleRef[] = []
  const intents = (plan as unknown as { intents?: unknown }).intents
  if (!Array.isArray(intents)) return out
  const layerParts = intentKeyLayerParts(layer, opts?.evolutionV3)
  for (const raw of intents) {
    if (raw === null || typeof raw !== "object") continue
    const intent = raw as { id?: unknown; rules?: unknown }
    const intentId = typeof intent.id === "string" && intent.id !== "" ? intent.id : null
    if (intentId === null || !Array.isArray(intent.rules)) continue
    for (const rawRule of intent.rules) {
      if (rawRule === null || typeof rawRule !== "object") continue
      const rule = rawRule as DecisionRuleV1
      if (typeof rule.priority !== "number" || !Number.isFinite(rule.priority)) continue
      out.push({
        intentId,
        rule,
        ref: formatRuleKey({ scope: "global", priority: rule.priority, ...layerParts, intentId }),
      })
    }
  }
  return out
}

/**
 * 计划里的**意图脚本步**（GamePlanV2 `intents[].script.steps[]`）及其 canonical 归因键
 * （方案 B P1，§5.1）。
 *
 * 与 `intentLocalRulesOf` 同一手法：结构视图、**不** import game-plan-v2.ts（后者反向
 * 依赖本模块的 `formatRuleKey`，会成环）；防御性判据（id 非空串 / steps 是数组 / 步是
 * 普通对象），其余跳过——validate 另行拒收这些形态，本函数保证不产出
 * `intent:?:script:undefined` 一类垃圾键。
 *
 * 消费点：
 * - `collectRuleKeys`（trace / verdict 白名单侧，**必须**含脚本键：否则
 *   `cli/agent-loop.ts` 的 `valid.add(k)` 会把 `intent:<id>:script:<k>` 当未知 ruleRef
 *   报出来——H8 修过的那类缺口）；
 * - 回放/离线侧的**排除集**（`collectReplayDeclaredRuleKeys`，附录 B-3 的切分点）。
 */
export interface IntentScriptStepRef {
  intentId: string
  /** `script.steps` 数组下标（0-based）= 归因键尾号 = trace 的 `matchedRule.scriptStep` */
  index: number
  /** canonical 脚本步键 `intent:<id>:script:<k>` */
  ref: string
  /** 原始步对象（结构视图，未经校验）；离线消费侧按需读 then / reason / id */
  step: Record<string, unknown>
}

export function intentScriptStepsOf(
  plan: RuleKeyPlanView,
  layer?: { kind: "general" } | { kind: "single"; label: string },
  opts?: { evolutionV3?: boolean },
): IntentScriptStepRef[] {
  const out: IntentScriptStepRef[] = []
  const intents = (plan as unknown as { intents?: unknown }).intents
  if (!Array.isArray(intents)) return out
  const layerParts = intentKeyLayerParts(layer, opts?.evolutionV3)
  for (const raw of intents) {
    if (raw === null || typeof raw !== "object") continue
    const intent = raw as { id?: unknown; script?: unknown }
    const intentId = typeof intent.id === "string" && intent.id !== "" ? intent.id : null
    if (intentId === null) continue
    const script = intent.script
    if (script === null || typeof script !== "object" || Array.isArray(script)) continue
    const steps = (script as { steps?: unknown }).steps
    if (!Array.isArray(steps)) continue
    steps.forEach((rawStep, index) => {
      if (rawStep === null || typeof rawStep !== "object" || Array.isArray(rawStep)) return
      out.push({
        intentId,
        index,
        ref: formatRuleKey({ scope: "script", priority: index, ...layerParts, intentId }),
        step: rawStep as Record<string, unknown>,
      })
    })
  }
  return out
}

/**
 * 收集单计划的全部合法 ruleRef——global + phases + **意图局部规则** + **意图脚本步** + opening。
 * opening 键固定 `opening:0`（opening 规则无 priority 字段，trace 侧恒记 0），
 * 仅当计划声明了至少一条 opening 条目时纳入（空 opening 不产生该键，避免
 * 零命中告警噪声）。layer 缺省 = 旧格式键（无前缀）。
 *
 * H8：意图局部规则键按 canonical 形态 `intent:<id>:global:<p>` 纳入，**恒不带**
 * `layer` 前缀（含 portfolio 逐层调用——见 `intentLocalRulesOf` 的口径注记）。
 *
 * WP1：`opts.evolutionV3 === true` 且给了 `layer` 时，意图局部规则/脚本步键改为
 * **分层形态** `general:intent:<id>:…` / `single:<label>:intent:<id>:…`——与 trace
 * （plan-player-io 的 `ruleKeyOf`）同一开关、同一拼键，否则白名单与实际键面不一致。
 * 未给开关（缺省）⇒ 全部键逐字节等于旧实现。
 *
 * 方案 B P1：脚本步键按 `intent:<id>:script:<k>` 纳入（§5.1：trace 白名单侧必须看得见）。
 * `opts.scriptSteps === false` 时排除（回放/离线声明键集用，见
 * `collectReplayDeclaredRuleKeys` 的切分点注记）。
 */
export function collectRuleKeys(
  plan: RuleKeyPlanView,
  layer?: { kind: "general" } | { kind: "single"; label: string },
  opts?: { scriptSteps?: boolean; evolutionV3?: boolean },
): Set<string> {
  const layerParts: Pick<RuleKeyParts, "layer" | "layerLabel"> = layer === undefined
    ? {}
    : layer.kind === "general"
      ? { layer: "general" }
      : { layer: "single", layerLabel: layer.label }
  const refs = new Set<string>()
  for (const r of plan.version === "GamePlanV2" ? plan.reflexRules ?? [] : []) {
    refs.add(formatRuleKey({ scope: "reflex", priority: r.priority, ...layerParts }))
  }
  for (const r of plan.rules ?? []) {
    refs.add(formatRuleKey({ scope: "global", priority: r.priority, ...layerParts }))
  }
  for (const p of plan.phases ?? []) {
    for (const r of p.rules ?? []) {
      refs.add(formatRuleKey({ scope: "phase", phaseId: p.phaseId, priority: r.priority, ...layerParts }))
    }
  }
  for (const { ref } of intentLocalRulesOf(plan, layer, opts)) refs.add(ref)
  if (opts?.scriptSteps !== false) {
    for (const { ref } of intentScriptStepsOf(plan, layer, opts)) refs.add(ref)
  }
  const opening = plan.opening
  const hasOpening = (opening?.chooseActive?.length ?? 0) + (opening?.mulligan?.length ?? 0) + (opening?.reroll?.length ?? 0) > 0
  if (hasOpening) {
    refs.add(formatRuleKey({ scope: "opening", priority: 0, ...layerParts }))
  }
  return refs
}

/**
 * **回放/离线聚合侧的声明键集**（方案 B P1 附录 B-3 的切分点，§5.4）——与
 * `collectRuleKeys` 的**唯一**差别 = 排除脚本步键 `intent:<id>:script:<k>`。
 *
 * 为什么必须切分（`collectRuleKeys` 的两用冲突）：
 * - **trace / verdict 白名单侧**（`cli/agent-loop.ts` 的 `valid.add`、reflect 的
 *   `ruleVerdicts` 判定）必须看得见脚本键，否则真出现过的 `intent:<id>:script:<k>`
 *   会被当未知 ruleRef 报出来（§5.1；H8 同类缺口）⇒ 走 `collectRuleKeys`（含脚本键）；
 * - **回放/零命中侧**（`cli/run-plan-reflect.ts` 的 Zero-hit rule warning，`refs` 经
 *   `zeroHitBuckets` 判"死规则/改没了"）**必须排除**脚本键：静态回放没有候选列表 ⇒
 *   游标不可静态重推（§5.4）⇒ 每个脚本步都会读成 `hits=0 / thenMiss=0` 的
 *   "死脚本"假信号，把模型引向删脚本（§6.3 第 4 条的反条款）。
 *
 * **切换点（cli 侧，一行）**：`cli/run-plan-reflect.ts` 的
 * `const refs = portfolio !== null ? [...collectRuleKeys(g.plan, { kind: "general" })] : [...collectRuleRefs(g.plan)]`
 * 应改用本函数（`collectRuleRefs` 的薄包装内部同理）。本函数是那条切换的落点，
 * 已提供不依赖任何 cli 改动的机械判据（见 `rule-key.test.ts` / `plan-replay.test.ts`
 * 的"脚本键不进回放声明键集"用例）。
 *
 * WP1：`opts.evolutionV3` 与调用侧 trace / patch 保持同一开关（同 `collectRuleKeys`）。
 */
export function collectReplayDeclaredRuleKeys(
  plan: RuleKeyPlanView,
  layer?: { kind: "general" } | { kind: "single"; label: string },
  opts?: { evolutionV3?: boolean },
): Set<string> {
  return collectRuleKeys(plan, layer, { scriptSteps: false, ...opts })
}
