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
 * author / reflect 的提示词加载：提示词本体在 ../prompts/*.md（便于审查与迭代），
 * 此处只做读取与模板占位替换。修改提示词请直接编辑对应 .md 文件。
 *
 * evidence = "engine-only"（2026-08-30 无 oracle 自进化臂）：reflect 系统提示词与
 * harness 协议换用 oracle-free 变体（机械指标锚点），patch 模式追加口径说明。
 *
 * 压缩提示词 A/B（2026-09-11 设计 / 2026-09-13 拆片段）：2026-09-11 的压缩改造
 * 追加文案已抽成独立片段文件，模板里只留独占一行的占位符——
 *   ① `rule-economy.md`   → author-system.md 的 `# Rule economy` 节；
 *   ② `compression-discipline.md` → reflect 两变体 Discipline 的去重三条；
 *   ③ `compression-evidence.md`   → reflect 两变体 `# Repetition stats` 说明段；
 *   ④ `compression-patch-ops.md`  → harness-patch-reflect.md 的 `## Deduplication with ops` 节。
 * `CompressionPromptMode`（CLI `--compression-prompt off`，默认 on）为 "off" 时四个
 * 片段全部不拼（③④ 在注入点另判旗标：reflect 不注入 `# Repetition stats` 段、
 * fields-lint 第 5 类 repetition 不回注），控制臂 = 与处理臂同代码、仅提示词回到
 * 压缩改造前形态（逐字节见 plan-prompts.test.ts 的两态对账）。
 *
 * 序列设施 A/B（2026-09-14，F5/F6）：第二自变量 `SequenceFieldsMode`
 * （CLI `--sequence-fields off`，默认 on）门控两组片段——
 *   ⑤ `sequence-fields.md`   → plan-schema-spec.md 末尾的 `# Sequence facilities` 章节；
 *   ⑥ `sequence-advice.md`   → author-system.md 的 Planning advice 列表续写一条。
 * 两者都是**条件片段 + 占位行**：off 时占位行连同其行尾一起删除，因此
 * `(compression off, sequence off)` 的系统提示词**逐字节等于序列设施改动前**的
 * `(compression off)` 形态（sha 基线 OFF_BASELINE 常量不变，测试里显式传 "off","off" 证明）。
 * 两个旗标正交：(off, on) = 压缩控制臂（新实验口径），(on, off) = 序列设施控制臂。
 *
 * 链级 ruleRef 说明句（2026-09-15 第六轮 item ①，规格 B.4）：reflect 两变体的
 * ruleRef 格式说明处加一句 `CHAIN_RULE_REF_ADVICE`（链级注释目标
 * `chain:turn:<name>` / `chain:game:<name>`）。**载体是本文件的代码常量**（不落
 * prompts/*.md：本轮硬约束），插在模板的 ruleRef 闭集说明行之后；门控 = 既有
 * `--sequence-fields`（链级 ref 属序列设施家族）⇒ `(off, off)` 仍逐字节等于基线
 * （OFF_BASELINE 不变），on 态重钉 ON_BASELINE。author 模板无该锚点行 → 不受影响。
 *
 * 反事实条款（cf，2026-09-19 扩展，facility-ab-20260918 审计的失效模式）：`--decision-discipline`
 * 条款集加第 7 条 `cf`（**追加到 canonical 序末尾、不进 `BUNDLE_CLAUSES`**）——
 *   ⑫ `decision-cf.md`         → author 侧条款正文（composeDecisionDiscipline 的成员）；
 *   ⑬ `decision-cf-reflect.md` → reflect 侧反思路（与既有 reflect 片段**按条款分别门控**后拼接）。
 * `on` 展开的 5 条成员与相对顺序不变 ⇒ `on` 的作者/反思字节与 sha 严格不变
 * （acceptance：`on` 仍严格等于旧 5 条拼装；off 态恒等式同样不动）。
 *
 * intent script 宏动作序列（2026-09-30 方案 B P1，规格 §6.1）：第三自变量
 * `OptionSequencesMode`（CLI `--option-sequences on|off`，**缺省 off**）门控两组片段——
 *   ⑩ `intent-script.md`        → `mesh-v2-spec.md` 末尾的 `@@INTENT_SCRIPT@@` 占位行
 *      （`script` 完整 schema + 字段语义 + P1 收窄声明 + 数组序破例 + 与旗标分工 +
 *      "脚本不得越权"铁律 + 两个示例 + 覆盖面声明）；
 *   ⑪ `intent-script-advice.md` → `author-system.md` 的 Planning advice 列表续写
 *      （`@@INTENT_SCRIPT_ADVICE@@`，separator = "" 的列表续写形态）。
 * **嵌套门控**：⑩ 只可能出现在 `mesh-v2-spec.md` 内部，而后者只由 `--strategy-form v2`
 * 填充 ⇒ 两组片段的生效条件同为 `strategyForm === "v2" && optionSequences === "on"`；
 * v1 或 off 时两个占位行**连同行尾一起删除** ⇒ `(strategyForm=v2, optionSequences=off)`
 * 的系统提示词逐字节等于改动前（与 `--sequence-fields` 默认 on 的刻意非对称性：
 * 这是一个全新表达面，缺省 off 才保证既有 v2 臂 sha 严格不变）。
 * 注意 ⑩ 的占位行是 `mesh-v2-spec.md` 的**最后一行**：`loadFragment` 已去掉文件末尾换行，
 * 故 off 态没有 `<占位符><EOL>` 可删——`fillSequenceSection` 为此加了一个"占位行位于文本
 * 末尾"的兜底分支（连同其**前导**换行删除）。该分支对既有 6 个占位符恒不命中
 * （它们后面都有换行）⇒ 既有 sha 基线零变化。
 */

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { EvidenceMode } from "./evidence-extract.js"

/**
 * 提示词模板 / 片段读入（**行尾归一化，2026-09-29**）。
 *
 * `prompts/*.md` 在本工作树里**行尾混杂**（历史原因：早期 checkout 留下的 CRLF 与后续工具
 * 写出的 LF 并存，实测 32 个文件里 4 个 CRLF、28 个 LF）。而本模块的拼装与
 * `plan-prompts.test.ts` 的逐字节 parity 断言（`cutSection(s, frag) = s.split("\n"+frag+"\n")`）
 * 都**隐含 LF 假设** ⇒ 两个后果：
 * ① 装配侧曾按占位符 + `\n` 删除（`fillCompressionSection`，已修为 CRLF 感知），CRLF 模板在
 *    `--compression-prompt off` 下会把 `@@RULE_ECONOMY@@` 等占位符原样留在提示词里；
 * ② **sha 基线不可复现**：`core.autocrlf=true` 下全新 checkout 会把全部文本文件变 CRLF，
 *    同一个 commit 在不同机器上算出不同的 14 条 sha16（本模块的基线正是逐字节 pin）。
 *
 * 修法 = **读入即归一**：模板与片段一律 `\r\n → \n`，于是装配结果与工作树的物理行尾无关，
 * `prompts/*.md` 是 LF 还是 CRLF 都不再影响任何 sha、也不影响 `off` 态的占位符删除。
 * 纯字节层面归一，不改任何提示词**内容**；对 LLM 而言行尾无语义。
 */
function loadPrompt(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url)), "utf-8").replace(/\r\n/g, "\n")
}

/**
 * 占位符 → 文本的替换（**必须走 replacer 函数形态**）。
 *
 * String.replace 的第二参为字符串时，替换串里的 `$&` / `` $` `` / `$'` / `$1` / `$$`
 * 会被当成特殊模式解释：`` $` `` = "匹配点之前的整段模板"，`$'` = 匹配点之后的整段，
 * `$&` = 匹配文本本身。提示词片段天然含这类序列（如 plan-schema-spec.md 第 27 行的
 * `` `^[A-Za-z0-9_-]+$` ``，反引号紧跟在 `$` 之后），会把整段前缀复制进正文并把该行
 * 从 `$` 处劈断——2026-09-13 冒烟实测：author 系统提示词前缀被重复插入 schema 第 27 行
 * 中间（author off 态 1842 字符 / engine-only on 态 6416 字符，随占位符前的内容而变）。
 * 传函数（`() => text`）时替换串按字面量处理，无特殊模式语义。
 *
 * 导出仅为回归测试（plan-prompts.test.ts 用合成替换串逐字节断言四种特殊模式序列）。
 */
export function substPlaceholder(template: string, placeholder: string, text: string): string {
  return template.replace(placeholder, () => text)
}

/** `{{NAME}}` 数值占位替换（同样走 replacer 函数，杜绝替换串特殊模式语义） */
export function substNumber(template: string, placeholder: string, value: number): string {
  return template.replaceAll(placeholder, () => String(value))
}

/** 片段加载：去掉文件末尾换行（模板占位行自带换行，避免拼出多余空行） */
function loadFragment(name: string): string {
  return loadPrompt(name).replace(/\n$/, "")
}

/** 压缩提示词开关（`--compression-prompt on|off`；默认 on = 现行压缩行为） */
export type CompressionPromptMode = "on" | "off"

/**
 * 路线级审计开关（`--route-audit on|off`；**默认 off**）。
 *
 * off（缺省）= 今日形态**逐字节不变**（不注入 `route-audit-reflect.md` 片段、不要求
 * `route_audit` 命令、不加载 portfolio opening probe 的证据层）。on 只与 `--patch`
 * harness 组合（`--turns ≥ 3`），在首次 patch / switch_route / draft / final 之前
 * 强制一条 `route_audit`（判据与分支见 `cli/route-audit.ts`）。
 */
export type RouteAuditPromptMode = "off" | "on"

/**
 * 序列设施开关（`--sequence-fields on|off`；默认 on = 新设施可见）。
 * off = 控制臂：序列设施（F1 flag / F2 动作史 / F3 实体字段 / F4 anyOf）的
 * **全部提示词文本**不拼，系统提示词逐字节回到改动前形态（硬要求，保证对照臂纯净）；
 * 校验侧同旗标按未知字段/未知键拒收（validate.ts 的 PlanValidationOptions）。
 */
export type SequenceFieldsMode = "on" | "off"

/**
 * 起草形态开关（`--strategy-form v1|v2`；默认 v1 = 今日形态）。
 *
 * v2（策略网统一设计 P2，§5.1）= 三个增量，**全部经占位行门控**，v1 逐字节不变：
 *   ⑦ `mesh-v2-spec.md`   → plan-schema-spec.md 末尾的 `@@V2_INTENT_SPEC@@` 占位行
 *      （GamePlanV2 意图层 spec：intents/edge/verdict/horizon）；
 *   ⑧ `mesh-authoring.md` → author-system.md 的 `@@MESH_AUTHORING@@` 占位行
 *      （§5.1 三条纪律 + §5.4 边界 + horizon 闸语义纠偏，§9.2 item 6）；
 *   ⑨ 首轮 user 消息注入 `# Intent mesh skeleton` 段（推导器输出的机械渲染，见
 *      cli/mesh-skeleton-section.ts；与 `# Flag chains` 同通道、不占模块预算）。
 * v1 = 三个占位行连同其行尾删除 ⇒ 系统提示词与 user 消息逐字节等于改动前
 * （plan-prompts.test.ts 的 ON_BASELINE / OFF_BASELINE 常量不变即为机械证明）。
 */
export type StrategyFormMode = "v1" | "v2"

/**
 * 决策纪律条款集合（`--decision-discipline`；缺省 off = 今日形态逐字节不变）。
 *
 * 取值：`off` | `on`（= 198 号 bundle：endchk,idem,candsem,econ,layers）| 逗号分隔的
 * 条款子集（单变量 A/B 用），条款 id ∈ {endchk, idem, candsem, econ, layers, phases, cf}。
 *
 * - `endchk`  declareEnd 合理性自检（把"没规则"与"选择结束回合"分开）
 * - `idem`    幂等与可观测守卫（`.noEnergy()`/挂状态技能、support/装备/料理的重复施放）
 * - `candsem` 候选内选择语义 + `kills`/`damage_min` 的目标绑定
 * - `econ`    规则经济（禁止逐卡克隆 / 零信息闸 / 可用性闸）
 * - `layers`  两层组合的层序纪律（仅 portfolio 形态有意义）
 * - `phases`  反制条款：不得为了减少规则数而删除 phase 结构（第七轮 A/B 发现的副作用修复）
 * - `cf`      反事实推断纪律（2026-09-19 由 facility-ab-20260918 审计的失效模式扩展而来：
 *             定稿前做思维反事实 / skill_def_id 归属指名 / 骰子预算含换人骰与充能费 /
 *             效果非零 / reason 里写可证伪预测 / 机械 findings 是引擎事实（用可观测量反驳，
 *             不许改写 reason 关闭）/ 修复后重跑反事实且 anyOf 内的否定不排除分支。**不进
 *             `BUNDLE_CLAUSES`** ⇒ `on` 的字节与 sha 不变）
 *
 * 拼装：`decision-discipline.intro.md` 打头（任何条款非空时），随后按**固定canonical 序**
 * （endchk→idem→candsem→econ→layers→phases→cf）拼各条款正文，段间 `

`。
 * `on` 的字节 = 拆包前 `decision-discipline.md` 逐字节（`tools/sha-bundle.ts` 机检）。
 * reflect 侧注入点是一个占位行、两个候选片段，**按条款分片段拼接**（2026-09-19 起）：
 *   ① `decision-discipline-reflect.md` ← 条款集 ∩ {endchk, idem} ≠ ∅（"fallback 位置 =
 *      覆盖空洞"与"重复命中检查"两条，正是这两条的反思版本）；
 *   ② `decision-cf-reflect.md` ← 条款集 ∋ cf（反事实条的反思路：先证伪再动手 / findings 用
 *      可观测量反驳 / 修复后重跑反事实）。
 * 两者都命中时按 "\n\n" 拼接（与 author 侧段间约定一致）；都不命中则不拼、占位行连同其行尾
 * 删除。分片段而非"扩成一个门控"的理由：`cf` 单独开启时若把 endchk/idem 的反思条款一并注入，
 * 单变量 A/B 臂就不再是单变量。
 * off 时全部占位行（含行尾）删除 ⇒ 与改动前逐字节一致（off 态 sha 基线不变）。
 */
export type DecisionDisciplineMode = "on" | "off"

/** 单条款 id（拆分 A/B 用）；"on" = 旧 bundle 五条（phases / cf 是后续扩展，见上） */
export type DecisionClause = "endchk" | "idem" | "candsem" | "econ" | "layers" | "phases" | "cf"

/**
 * canonical 拼装顺序（决定 `on` 的字节稳定性，勿改）。
 * 新增条款一律**追加到末尾**：`BUNDLE_CLAUSES` 是显式列表，`on` 展开的成员与相对顺序
 * 不随扩展变化 ⇒ `on`（前 5 条）的字节与 sha 严格不变（2026-09-19 加 cf 时的验收点）。
 */
export const DECISION_CLAUSE_ORDER: readonly DecisionClause[] = ["endchk", "idem", "candsem", "econ", "layers", "phases", "cf"]

/** `on` = 198 号 bundle 的 5 条（phases 是后续发现副作用后的反制条款，cf 是 2026-09-19 扩展，均不默认开启） */
const BUNDLE_CLAUSES: readonly DecisionClause[] = ["endchk", "idem", "candsem", "econ", "layers"]

/**
 * 解析 CLI 旗标值。缺省/`on` → "on"；`off` → "off"；其他值 → 抛错（调用方转成
 * 启动报错并 exit 1，不做静默兜底）。
 */
export function parseCompressionPromptMode(value: string | undefined): CompressionPromptMode {
  if (value === undefined || value === "on") return "on"
  if (value === "off") return "off"
  throw new Error(`--compression-prompt 只接受 on|off（本次 ${JSON.stringify(value)}）`)
}

/** 同 parseCompressionPromptMode，用于 `--sequence-fields` */
export function parseSequenceFieldsMode(value: string | undefined): SequenceFieldsMode {
  if (value === undefined || value === "on") return "on"
  if (value === "off") return "off"
  throw new Error(`--sequence-fields 只接受 on|off（本次 ${JSON.stringify(value)}）`)
}

/** 同 parseCompressionPromptMode，用于 `--strategy-form`（v1|v2；缺省 v1 = 今日形态） */
export function parseStrategyForm(value: string | undefined): StrategyFormMode {
  if (value === undefined || value === "v1") return "v1"
  if (value === "v2") return "v2"
  throw new Error(`--strategy-form 只接受 v1|v2（本次 ${JSON.stringify(value)}）`)
}

/**
 * 选项序列开关（`--option-sequences on|off`；缺省 "off"）。
 *
 * off = 今日形态**逐字节不变**：⑩⑪ 两个占位行连同行尾删除（`(strategyForm=v2, optionSequences=off)`
 * 的系统提示词等于改动前），校验侧同旗标把 `script` 按未知键拒收（`PlanValidationOptions.optionSequences`）。
 * on = 拼 `intent-script.md`（`script` 的完整 schema 与纪律）+ `intent-script-advice.md`
 * （author 侧四条写作纪律），**且只在 `strategyForm === "v2"` 时**（嵌套门控，见文件头）。
 * 缺省 off 是刻意的非对称：与 `--sequence-fields`（已经过一轮 A/B，默认 on）不同，
 * 这是一个全新表达面，需要自己的 A/B 证据（规格 §6.2）。
 */
export type OptionSequencesMode = "on" | "off"

/** 同 parseCompressionPromptMode，用于 `--option-sequences`（缺省 off；非法值抛错，不静默兜底） */
export function parseOptionSequencesMode(value: string | undefined): OptionSequencesMode {
  if (value === undefined || value === "off") return "off"
  if (value === "on") return "on"
  throw new Error(`--option-sequences 只接受 on|off（本次 ${JSON.stringify(value)}）`)
}

/**
 * 解析 `--decision-discipline`：off | on | 逗号分隔条款子集。
 * 返回 canonical 序的条款数组（空数组 = off）；非法条款 / 空串报错（不静默兜底）。
 */
export function parseDecisionClauses(value: string | undefined): DecisionClause[] {
  if (value === undefined || value === "off") return []
  if (value === "on") return [...BUNDLE_CLAUSES]
  const parts = value.split(",").map((x) => x.trim()).filter((x) => x.length > 0)
  if (parts.length === 0) throw new Error(`--decision-discipline 条款列表为空（本次 ${JSON.stringify(value)}）`)
  for (const p of parts) {
    if (!(DECISION_CLAUSE_ORDER as readonly string[]).includes(p)) {
      throw new Error(`--decision-discipline 未知条款 ${JSON.stringify(p)}（可用：${DECISION_CLAUSE_ORDER.join("|")}，或 on/off）`)
    }
  }
  const set = new Set(parts as DecisionClause[])
  return DECISION_CLAUSE_ORDER.filter((c) => set.has(c))
}

/** 兼容旧签名：on|off（on = bundle 五条） */
export function parseDecisionDisciplineMode(value: string | undefined): DecisionDisciplineMode {
  return parseDecisionClauses(value).length > 0 ? "on" : "off"
}

// ── 压缩改造片段（2026-09-11 追加文案，2026-09-13 抽出）──
const RULE_ECONOMY = loadFragment("rule-economy")
const COMPRESSION_DISCIPLINE = loadFragment("compression-discipline")
const COMPRESSION_EVIDENCE = loadFragment("compression-evidence")
const COMPRESSION_PATCH_OPS = loadFragment("compression-patch-ops")

// ── 序列设施片段（F6；两个插入点，同一 `--sequence-fields` 门控）──
//
// ① sequence-fields.md → plan-schema-spec.md 末尾的 @@SEQUENCE_FIELDS@@ 占位行
//    （PLAN_SCHEMA_SPEC 的一部分 → author 与 reflect 两个变体同时生效）；
// ② sequence-advice.md → author-system.md 的 Planning advice 列表续写
//    （@@SEQUENCE_ADVICE@@，separator = "" 的列表续写形态）。
// 两个片段同属"序列设施"这一条件块；两处插入点不同故拆成两个文件（见交付清单的偏离记录）。
// off 态：两个占位行连同行尾一起删除 → 系统提示词逐字节等于改动前（sha 基线见
// plan-prompts.test.ts 的 OFF_BASELINE，常量不变）。
const SEQUENCE_FIELDS = loadFragment("sequence-fields")
const SEQUENCE_ADVICE = loadFragment("sequence-advice")

// ── 起草形态 V2 片段（P2；`--strategy-form v2` 门控）──
//
// ⑦ mesh-v2-spec.md    → plan-schema-spec.md 末尾 `@@V2_INTENT_SPEC@@`（author/reflect 共用
//    载体，但只有 author 路径会以 v2 调用；reflect 恒 v1 ⇒ 逐字节不变）；
// ⑧ mesh-authoring.md  → author-system.md 的 `@@MESH_AUTHORING@@`（写作纪律 + 边界）。
// 两段都是「条件片段 + 占位行」：v1 时占位行连同其行尾删除 ⇒ 与改动前逐字节一致
// （ON_BASELINE / OFF_BASELINE 常量不变即为证明）。
const MESH_V2_SPEC = loadFragment("mesh-v2-spec")
const MESH_AUTHORING = loadFragment("mesh-authoring")

// ── intent script 片段（方案 B P1；`--option-sequences on` 且 `--strategy-form v2` 门控）──
//
// ⑩ intent-script.md        → mesh-v2-spec.md 末尾的 @@INTENT_SCRIPT@@ 占位行（**嵌套门控**：
//    该占位行只可能出现在 mesh-v2-spec 内部，而后者只由 strategyForm=v2 填充）；
// ⑪ intent-script-advice.md → author-system.md 的 Planning advice 列表续写
//    （@@INTENT_SCRIPT_ADVICE@@，separator = ""）。
// off（缺省）/ v1 时两个占位行连同行尾删除 ⇒ 系统提示词逐字节等于改动前
// （plan-prompts.test.ts 的 OFF/ON/V2_BASELINE 常量不变即为机械证明）。
const INTENT_SCRIPT = loadFragment("intent-script")
const INTENT_SCRIPT_ADVICE = loadFragment("intent-script-advice")

// ── reflect 侧脚本读数片段（P2；`--option-sequences on` 门控，**无 strategy-form 维度**）──
//
// ⑫ reflect-script-readout.md → reflect 两变体（oracle / engine-only）的
//    `# Decision-point evidence` 节末尾（`@@REFLECT_SCRIPT_READOUT@@`，独立成段）：
//    怎么读 `intent:<id>:script:<k>` 键 + 压缩版 script schema + `revise_script` op 形态。
// reflect 恒 v1（无 V2 段）⇒ 门控只判 optionSequences；off 时占位行连同行尾删除
// ⇒ 既有 reflect sha 基线（OFF / ON / PATCH 全部）逐字节不变。
const REFLECT_SCRIPT_READOUT = loadFragment("reflect-script-readout")

// ── 路线级审计片段（`--route-audit on` 门控；**缺省 off**，见 CLI/route-audit.ts）──
//
// ⑭ route-audit-reflect.md → reflect **harness + patch** 路径的系统提示词尾部
//    （独立成段，**追加**在 patch 协议之后——不经过模板占位符替换，故 off 时没有占位行
//    需要删除，渲染结果逐字节等于改动前）。门控只判 `--route-audit on`：
//    off（缺省）⇒ 既有 reflect sha 基线（OFF / ON / PATCH 全部）逐字节不变；
//    on 时只影响 patch 臂（该片段本身就是 patch 修订协议的路线级前置步骤）。
//    片段内容 = route_audit 命令 schema + 五分支条件 + 证据闭集 + **opening replay no-op
//    禁令**（no-op 只表示两棵树在已归档可求值点上选择一致，不是路线健康/强度证据）。
const ROUTE_AUDIT = loadFragment("route-audit-reflect")

// ── 决策纪律片段（`--decision-discipline on` 门控；缺省 off = 占位行删除、逐字节不变）──
//
// ⑩ decision-discipline.md         → author-system.md 的 @@DECISION_DISCIPLINE@@
// ⑪ decision-discipline-reflect.md → reflect 两变体的 @@DECISION_DISCIPLINE_REFLECT@@
// ⑫ decision-cf.md                 → author 侧 cf 条款正文（composeDecisionDiscipline 的成员）
// ⑬ decision-cf-reflect.md         → reflect 侧的 cf 反思路（与 ⑪ 按条款分别门控后拼接）
// 占位行插在"原有一处空行"的位置上：off 态删掉占位行（含行尾）后，剩下的空行
// 就是改动前那一行 ⇒ 与改动前逐字节一致（sha 基线六常量全部不变）。
const DECISION_DISCIPLINE_INTRO = loadFragment("decision-discipline.intro")
const DECISION_DISCIPLINE_CLAUSES: Record<DecisionClause, string> = {
  endchk: loadFragment("decision-discipline.endchk"),
  idem: loadFragment("decision-discipline.idem"),
  candsem: loadFragment("decision-discipline.candsem"),
  econ: loadFragment("decision-discipline.econ"),
  layers: loadFragment("decision-discipline.layers"),
  phases: loadFragment("decision-discipline.phases"),
  cf: loadFragment("decision-cf"),
}
const DECISION_DISCIPLINE_REFLECT = loadFragment("decision-discipline-reflect")
const DECISION_CF_REFLECT = loadFragment("decision-cf-reflect")

/** 按 canonical 序拼装选中的 author 条款（intro 打头，段间空行）。空集 = 空串（等价 off） */
export function composeDecisionDiscipline(clauses: readonly DecisionClause[]): string {
  if (clauses.length === 0) return ""
  const ordered = DECISION_CLAUSE_ORDER.filter((c) => clauses.includes(c))
  return [DECISION_DISCIPLINE_INTRO, ...ordered.map((c) => DECISION_DISCIPLINE_CLAUSES[c])].join("\n\n")
}

/**
 * reflect 侧片段的门控（**按条款分片段**，段间空行拼接；无命中 = null ⇒ 占位行删除）。
 * - `decision-discipline-reflect.md` = endchk / idem 的反思版本 ⇒ 条款集 ∩ {endchk, idem} ≠ ∅；
 * - `decision-cf-reflect.md`         = cf 的反思版本       ⇒ 条款集 ∋ cf。
 * 结果与 `composeDecisionDiscipline` 同构：`on`（旧 bundle 五条）恒得单一 ①（字节与 sha
 * 不变）；`cf` 单独开启只注入 ②，臂的纯净性由此保持。
 */
function reflectDisciplineFor(clauses: readonly DecisionClause[]): string | null {
  const parts: string[] = []
  if (clauses.some((c) => c === "endchk" || c === "idem")) parts.push(DECISION_DISCIPLINE_REFLECT)
  if (clauses.includes("cf")) parts.push(DECISION_CF_REFLECT)
  return parts.length > 0 ? parts.join("\n\n") : null
}

// ── 链级 ruleRef 说明句（2026-09-15 第六轮 item ① 规格 B.4）──
//
// reflect 两变体（oracle / engine-only）的 ruleRef 格式说明处**只加一句**：
// ruleVerdicts 的 ruleRef 除逐规则键外，还允许链级注释目标
// `chain:turn:<name>` / `chain:game:<name>`（成员规则列在首轮注入的
// `# Flag chains` 段；链级 ref 只作诊断注释，patch ops 仍只作用于单条规则）。
//
// **载体不落 prompts/*.md**（本轮硬约束：不改 prompts 下的 .md 文件）：句子是本文件
// 的代码常量，由 buildVariant 按**既有序列设施门控**（`--sequence-fields`）插到
// reflect 两变体模板里那条 ruleRef 闭集说明行之后（逐字节锚点 RULE_REF_CLOSED_SET_LINE；
// author-system.md 无该行 → author 变体零影响）。
// 门控理由：链级 ref 是序列设施（F1 旗标链）的写作面，与 sequence-fields 同族；
// 放在该门控下 ⇒ `(compression off, sequence off)` 双 off 态**逐字节不变**
// （plan-prompts.test.ts 的 OFF_BASELINE 三个常量继续成立）；on 态字节变化按既有
// 规矩重钉 ON_BASELINE。
export const CHAIN_RULE_REF_ADVICE = 'Chain-level annotation is also allowed: "chain:turn:<name>" / "chain:game:<name>" — refers to a whole flag chain (its member rules are listed in the # Flag chains section); use it for chain-level diagnoses, and still use per-rule refs for the actual patch targets.'

/** reflect 两变体模板里的 ruleRef 闭集说明行（逐字节锚点；改动 prompts 时须同步） */
const RULE_REF_CLOSED_SET_LINE = '- Every ruleVerdicts `ruleRef` must reference a rule that actually exists in the input plan (`"global:<priority>"` / `"phase:<phaseId>:<priority>"` / `"opening:0"`).'

/** 链级 ruleRef 说明句的插入（off = 原文逐字节不变；模板无锚点行 = 不变） */
function fillChainRuleRefAdvice(template: string, on: boolean): string {
  if (!on) return template
  return template.split(RULE_REF_CLOSED_SET_LINE).join(`${RULE_REF_CLOSED_SET_LINE}\n- ${CHAIN_RULE_REF_ADVICE}`)
}

/** plan-schema-spec.md 模板（末尾带 @@SEQUENCE_FIELDS@@ 占位行） */
const PLAN_SCHEMA_SPEC_TEMPLATE = loadPrompt("plan-schema-spec")

/**
 * 序列设施占位行的填充/删除（F6）。与 `fillCompressionSection` 的差别只有一处：
 * **off 态按两种行尾都试**（先 CRLF 后 LF）。理由：prompts/*.md 的行尾不统一
 * （plan-schema-spec.md 是 CRLF，author-system.md 是 LF），插入的占位行本身写成 LF；
 * 一旦工作树的 `core.autocrlf` 把该行改写成 CRLF，只认 `\n` 的删除会静默失效
 * （提示词里残留占位符字面量）。off 态必须逐字节还原，故这里两种都覆盖。
 * on 态仍以 `\n` + 片段插入（与 plan-prompts.test.ts 的 `\n<片段>\n` 切法一致）。
 *
 * 2026-09-30（intent script 嵌套占位行）：⑩ 的占位行是**片段文件的最后一行**，而片段由
 * `loadFragment` 读入（已去掉文件末尾换行）⇒ off 态没有 `<占位符><EOL>` 可删，会静默残留
 * 占位符字面量。故补第三个分支：占位行位于文本末尾时，连同其**前导**换行一起删除。
 * 该分支只在 `endsWith("\n" + 占位符)` 时命中；既有 6 个占位符后面都有换行 ⇒ 恒不命中，
 * 既有 off 态字节与 sha 基线零变化。
 */
function fillSequenceSection(template: string, placeholder: string, fragment: string | null, separator = "\n"): string {
  if (fragment === null) {
    for (const eol of ["\r\n", "\n"]) {
      if (template.includes(`${placeholder}${eol}`)) return template.split(`${placeholder}${eol}`).join("")
    }
    const tail = `\n${placeholder}`
    return template.endsWith(tail) ? template.slice(0, -tail.length) : template
  }
  return template.split(placeholder).join(`${separator}${fragment}`)
}

/**
 * 占位符替换（压缩提示词 A/B）。约定：占位符在模板中**独占一行、其前不留空行、
 * 其后保留空行**。
 * - on：替换为 `<separator><片段>`。separator = "\n" 用于"独立成段"的片段（沿用
 *   压缩改造前该位置本就有空行的形态：段标题 / 独立段落）；separator = "" 用于
 *   **紧接前一条 bullet 的列表续写**（逐字节对齐改造前"列表内无空行"的形态）；
 * - off：连占位行一起删除（`<占位符><EOL>` → ""，其后的空行留存）。
 * 两态都逐字节等于预期形态（off 态 = 压缩改造前，验证见 plan-prompts.test.ts 与
 * output/_refactor-20260913/verify-prompt-parity.mts 的逐字节对账）。
 *
 * 2026-09-29（**行尾健壮性修复**，判据与 `fillSequenceSection` 对齐）：off 态的删除原本
 * **只认 LF**（`split(placeholder + "\n")`）——而 `author-system.md` / `reflect-system.md`
 * 的工作树副本恰好是 LF，所以一直没暴露；一旦这两个模板是 CRLF（`core.autocrlf=true` 的
 * 全新 checkout 就是这样），off 态会把 `@@RULE_ECONOMY@@` / `@@COMPRESSION_DISCIPLINE@@` /
 * `@@COMPRESSION_EVIDENCE@@` / `@@COMPRESSION_PATCH_OPS@@` **原样留在提示词里**（实测：
 * `plan-prompts.test.ts` 的「off 态不含任何压缩文案」用例抓到 4 个残留占位符）。
 * 现按 `fillSequenceSection` 同口径先试 `\r\n` 再试 `\n`；**LF 输入逐字节零变化**
 * （第一分支命中不了才落到第二分支），故不改任何既有 sha 基线。
 */
function fillCompressionSection(template: string, placeholder: string, fragment: string | null, separator = "\n"): string {
  if (fragment === null) {
    for (const eol of ["\r\n", "\n"]) {
      if (template.includes(`${placeholder}${eol}`)) return template.split(`${placeholder}${eol}`).join("")
    }
    return template
  }
  return template.split(placeholder).join(`${separator}${fragment}`)
}

/** 模板 + 压缩片段装配 + 序列设施片段（F6）+ 起草形态 V2 片段（P2）+ 决策纪律 + intent script 片段（P1） */
function buildVariant(
  template: string,
  mode: CompressionPromptMode,
  sequenceFields: SequenceFieldsMode = "on",
  strategyForm: StrategyFormMode = "v1",
  decisionClauses: readonly DecisionClause[] = [],
  optionSequences: OptionSequencesMode = "off",
): string {
  const on = mode === "on"
  const seqOn = sequenceFields === "on"
  const v2 = strategyForm === "v2"
  // intent script（⑩§schema 在 planSchemaSpec 内嵌套门控；⑪ 在此处续写 Planning advice）：
  // 生效条件 = v2 && on（规格 §6.1 的嵌套门控——v1 下连 mesh-v2-spec 都不出现）。
  const scriptOn = v2 && optionSequences === "on"
  const filled = fillCompressionSection(
    fillCompressionSection(
      fillCompressionSection(
        fillCompressionSection(template, "@@RULE_ECONOMY@@", on ? RULE_ECONOMY : null),
        // Discipline 去重三条是"紧接前一条 bullet 的列表续写"：不留空行（逐字节对齐改造前）
        "@@COMPRESSION_DISCIPLINE@@",
        on ? COMPRESSION_DISCIPLINE : null,
        "",
      ),
      "@@COMPRESSION_EVIDENCE@@",
      on ? COMPRESSION_EVIDENCE : null,
    ),
    "@@COMPRESSION_PATCH_OPS@@",
    on ? COMPRESSION_PATCH_OPS : null,
  )
  // 序列设施写作纪律（author-system.md 的 Planning advice 列表续写；off = 占位行删除）
  const withAdvice = fillSequenceSection(
    filled,
    "@@SEQUENCE_ADVICE@@",
    seqOn ? SEQUENCE_ADVICE : null,
    "",
  )
  // 链级 ruleRef 说明句（reflect 两变体的 ruleRef 闭集行之后；作者变体无该行 → 不变）
  const withChainRefAdvice = fillChainRuleRefAdvice(withAdvice, seqOn)
  // 起草形态 V2 的写作纪律（author-system.md 的 @@MESH_AUTHORING@@；v1 = 占位行删除）
  const withMeshAuthoring = fillSequenceSection(
    withChainRefAdvice,
    "@@MESH_AUTHORING@@",
    v2 ? MESH_AUTHORING : null,
  )
  // intent script 的写作纪律（author-system.md 的 Planning advice 列表续写；
  // @@INTENT_SCRIPT_ADVICE@@，separator = ""；off/v1 = 占位行连同行尾删除）
  const withScriptAdvice = fillSequenceSection(
    withMeshAuthoring,
    "@@INTENT_SCRIPT_ADVICE@@",
    scriptOn ? INTENT_SCRIPT_ADVICE : null,
    "",
  )
  // reflect 侧脚本读数（P2，⑫；reflect 两变体的 Decision-point evidence 节末尾。
  // **门控只判 optionSequences**（reflect 恒 v1，无 strategy-form 维度）；
  // author 模板无该占位行 ⇒ author 臂零影响）
  const withReflectScriptReadout = fillSequenceSection(
    withScriptAdvice,
    "@@REFLECT_SCRIPT_READOUT@@",
    optionSequences === "on" ? REFLECT_SCRIPT_READOUT : null,
  )
  // 决策纪律（author 段 + reflect 段；同一旗标门控。author 模板无 reflect 占位行 ⇒ 互不影响）
  const dd = composeDecisionDiscipline(decisionClauses)
  const withDecisionDiscipline = fillSequenceSection(
    fillSequenceSection(
      withReflectScriptReadout,
      "@@DECISION_DISCIPLINE@@",
      dd.length > 0 ? dd : null,
    ),
    "@@DECISION_DISCIPLINE_REFLECT@@",
    reflectDisciplineFor(decisionClauses),
  )
  return substPlaceholder(
    substPlaceholder(withDecisionDiscipline, "{{PLAN_SCHEMA_SPEC}}", planSchemaSpec(sequenceFields, strategyForm, optionSequences)),
    "{{GAME_RULES}}",
    GAME_RULES,
  )
}

/**
 * GamePlanV1 规则语义 + 字段封闭集合 + declareEnd 纪律（author/reflect 共用）。
 * 末尾两个占位行：
 * - `@@SEQUENCE_FIELDS@@` 由 sequence-fields.md 片段填充（F6）：on = 拼序列设施章节；
 * - `@@V2_INTENT_SPEC@@` 由 mesh-v2-spec.md 片段填充（P2）：strategyForm=v2 = 拼
 *   GamePlanV2 意图层 spec。
 * 任一 off/v1 时该占位行（含行尾）删除 → 与改动前逐字节一致。
 *
 * 第三形参 `optionSequences`（2026-09-30 方案 B P1，规格 §6.1）门控 mesh-v2-spec **内部**
 * 的第三个占位行 `@@INTENT_SCRIPT@@`（⑩ intent-script.md：`script` 的完整 schema 与纪律）：
 * **嵌套门控** = 只有 `strategyForm === "v2"`（mesh 段本身要出现）**且** `optionSequences === "on"`
 * 时才填充；v2+off 时该占位行连同行尾删除 ⇒ v2 臂的系统提示词逐字节等于改动前
 * （`(v2, off)` 的四条 sha 基线与 `V2_BASELINE` 同值即为机械证明）。
 */
export function planSchemaSpec(sequenceFields: SequenceFieldsMode = "on", strategyForm: StrategyFormMode = "v1", optionSequences: OptionSequencesMode = "off"): string {
  const meshV2 = strategyForm === "v2"
    ? fillSequenceSection(
      MESH_V2_SPEC,
      "@@INTENT_SCRIPT@@",
      strategyForm === "v2" && optionSequences === "on" ? INTENT_SCRIPT : null,
    )
    : null
  return fillSequenceSection(
    fillSequenceSection(
      PLAN_SCHEMA_SPEC_TEMPLATE,
      "@@SEQUENCE_FIELDS@@",
      sequenceFields === "on" ? SEQUENCE_FIELDS : null,
    ),
    "@@V2_INTENT_SPEC@@",
    meshV2,
  )
}

/** GamePlanV1 规则语义 + 字段封闭集合 + declareEnd 纪律（author/reflect 共用；on 态含序列设施章节） */
export const PLAN_SCHEMA_SPEC = planSchemaSpec("on")

/** 游戏规则参考：回合/费用/反应/伤害数值依据（author/reflect 共用） */
export const GAME_RULES = loadPrompt("game-rules")

const AUTHOR_TEMPLATE = loadPrompt("author-system")
const REFLECT_TEMPLATE = loadPrompt("reflect-system")
const REFLECT_ENGINE_ONLY_TEMPLATE = loadPrompt("reflect-system-engine-only")

/** author 系统提示词（内含 {{PLAN_SCHEMA_SPEC}} / {{GAME_RULES}} 占位；on 态 = 压缩改造后 + 序列设施章节） */
export const AUTHOR_SYSTEM_PROMPT = buildVariant(AUTHOR_TEMPLATE, "on", "on")

/** reflect 系统提示词（内含 {{PLAN_SCHEMA_SPEC}} / {{GAME_RULES}} 占位；on 态） */
export const REFLECT_SYSTEM_PROMPT = buildVariant(REFLECT_TEMPLATE, "on", "on")

/** author 系统提示词（按压缩提示词 / 序列设施 / 起草形态 / 决策纪律条款 / intent script 取态；全 off/v1 = 控制臂，逐字节等于改动前） */
export function authorSystemPrompt(
  mode: CompressionPromptMode = "on",
  sequenceFields: SequenceFieldsMode = "on",
  strategyForm: StrategyFormMode = "v1",
  decisionClauses: readonly DecisionClause[] = [],
  optionSequences: OptionSequencesMode = "off",
): string {
  return mode === "on" && sequenceFields === "on" && strategyForm === "v1" && decisionClauses.length === 0 && optionSequences === "off"
    ? AUTHOR_SYSTEM_PROMPT
    : buildVariant(AUTHOR_TEMPLATE, mode, sequenceFields, strategyForm, decisionClauses, optionSequences)
}

/** reflect 系统提示词（按证据口径 + 压缩提示词 / 序列设施 / 决策纪律条款 / intent script 取态；全 off = 控制臂） */
export function reflectSystemPrompt(
  evidence: EvidenceMode,
  mode: CompressionPromptMode = "on",
  sequenceFields: SequenceFieldsMode = "on",
  decisionClauses: readonly DecisionClause[] = [],
  optionSequences: OptionSequencesMode = "off",
): string {
  const cached = mode === "on" && sequenceFields === "on" && decisionClauses.length === 0 && optionSequences === "off"
  if (evidence !== "engine-only") {
    return cached ? REFLECT_SYSTEM_PROMPT : buildVariant(REFLECT_TEMPLATE, mode, sequenceFields, "v1", decisionClauses, optionSequences)
  }
  return cached ? REFLECT_SYSTEM_PROMPT_ENGINE_ONLY : buildVariant(REFLECT_ENGINE_ONLY_TEMPLATE, mode, sequenceFields, "v1", decisionClauses, optionSequences)
}

/** 策略锚点分析系统提示词（plan:author --anchor 的第一阶段） */
export const ANCHOR_SYSTEM_PROMPT = loadPrompt("anchor-system")

/** harness 多轮协议章节（author 版，含模块目录与轮次纪律；占位替换预算数值） */
const HARNESS_PROTOCOL_AUTHOR = loadPrompt("harness-protocol-author")

/** harness 多轮协议章节（reflect 版） */
const HARNESS_PROTOCOL_REFLECT = loadPrompt("harness-protocol-reflect")

/** patch 修订协议章节模板（reflect 的 --patch 模式追加；占位替换 op 上限 + 压缩片段占位） */
const HARNESS_PATCH_REFLECT_TEMPLATE = loadPrompt("harness-patch-reflect")

/** 多候选起草章节（author --candidates N；同一对话 N 轮顺序起草，占位替换候选数） */
const CANDIDATES_AUTHOR = loadPrompt("candidates-author")

/** 候选评审系统提示词（author --candidates N 的即时评审调用；占位替换候选数） */
const CANDIDATES_REVIEW = loadPrompt("candidates-review")

/** reflect 系统提示词的 oracle-free 变体（无 oracle 自进化臂；机械指标锚点；on 态） */
export const REFLECT_SYSTEM_PROMPT_ENGINE_ONLY = buildVariant(REFLECT_ENGINE_ONLY_TEMPLATE, "on", "on")

/** harness 多轮协议章节的 oracle-free 变体 */
const HARNESS_PROTOCOL_REFLECT_ENGINE_ONLY = loadPrompt("harness-protocol-reflect-engine-only")

/**
 * engine-only + patch 时追加的口径说明（**整段英文**，2026-09-13 英文化）：
 * 本轮无 oracle 强评 → 逐 op 断言恒显示 no-target，属预期；判断修订是否到位改用
 * 引擎侧判据（constraint-miss 归零 / 命中面变化 / fallback 率 / coverage）。
 */
const PATCH_ENGINE_ONLY_NOTE = `# Scoring note (no external strong evaluation this round)

The static-replay verification is still reported (hit-matrix diff / fallback-rate change / hit-transition samples), but the "blunder point" set behind each per-op assertion comes from eval recomputation — this round has no such data, so every assertion shows no-target: that is **expected, not evidence that the revision had no effect**. Judge whether a revision landed by: constraint-miss going to zero (thenMiss total minus the benign availability / preview-filtered subsets), the target rule's hit surface changing, the fallback rate dropping, and coverage holding. falsifiableClaim is still verified in the ablation arm with the engine-side criteria (constraint-miss / coverage / win-rate interval).`

export interface HarnessProtocolParams {
  maxTurns: number
  moduleBudget: number
  perTurnModules: number
  /** patch 模式单条命令 op 上限（仅 patch 协议章节使用） */
  maxPatchOps?: number
}

function fillProtocol(template: string, p: HarnessProtocolParams): string {
  return substNumber(
    substNumber(
      substNumber(
        substNumber(template, "{{MAX_TURNS}}", p.maxTurns),
        "{{MODULE_BUDGET}}",
        p.moduleBudget,
      ),
      "{{PER_TURN_MODULES}}",
      p.perTurnModules,
    ),
    "{{MAX_OPS}}",
    p.maxPatchOps ?? 8,
  )
}

/**
 * 构建 author 系统提示词。agentic=false 时逐字节同 AUTHOR_SYSTEM_PROMPT
 * （one-shot 对照臂纯度）；true 时尾部拼接多轮起草协议章节。
 */
export function buildAuthorSystemPrompt(agentic: false, protocol?: undefined, compressionPrompt?: CompressionPromptMode, sequenceFields?: SequenceFieldsMode): string
export function buildAuthorSystemPrompt(agentic: false, protocol?: undefined, compressionPrompt?: CompressionPromptMode, sequenceFields?: SequenceFieldsMode, strategyForm?: StrategyFormMode, decisionClauses?: readonly DecisionClause[], optionSequences?: OptionSequencesMode): string
export function buildAuthorSystemPrompt(agentic: true, protocol: HarnessProtocolParams, compressionPrompt?: CompressionPromptMode, sequenceFields?: SequenceFieldsMode, strategyForm?: StrategyFormMode, decisionClauses?: readonly DecisionClause[], optionSequences?: OptionSequencesMode): string
export function buildAuthorSystemPrompt(agentic: boolean, protocol?: HarnessProtocolParams, compressionPrompt: CompressionPromptMode = "on", sequenceFields: SequenceFieldsMode = "on", strategyForm: StrategyFormMode = "v1", decisionClauses: readonly DecisionClause[] = [], optionSequences: OptionSequencesMode = "off"): string {
  const base = authorSystemPrompt(compressionPrompt, sequenceFields, strategyForm, decisionClauses, optionSequences)
  if (!agentic || !protocol) return base
  return `${base}\n\n${fillProtocol(HARNESS_PROTOCOL_AUTHOR, protocol)}`
}

/** 多候选起草系统提示词（--candidates N）：author 系统提示词 + 候选模式章节（单对话多轮） */
export function buildCandidatesSystemPrompt(count: number, compressionPrompt: CompressionPromptMode = "on", sequenceFields: SequenceFieldsMode = "on", strategyForm: StrategyFormMode = "v1", decisionClauses: readonly DecisionClause[] = [], optionSequences: OptionSequencesMode = "off"): string {
  return `${authorSystemPrompt(compressionPrompt, sequenceFields, strategyForm, decisionClauses, optionSequences)}\n\n${substNumber(CANDIDATES_AUTHOR, "{{CANDIDATE_COUNT}}", count)}`
}

/** 候选评审系统提示词（--candidates N 的即时评审调用） */
export function buildCandidateReviewSystemPrompt(count: number): string {
  return substNumber(CANDIDATES_REVIEW, "{{CANDIDATE_COUNT}}", count)
}

/**
 * 本次 author 调用实际使用的**系统提示词**（按路径分派）：
 * - `--candidates N` → 多候选起草变体（含 Candidate drafting mode 章节）；
 * - `--turns N>1` → harness 变体（含多轮协议章节，占位替换预算数值）；
 * - 缺省（one-shot 对照臂）→ 基础 author 系统提示词。
 *
 * 与 `run-plan-author.ts` 的调用点**同源**：`<out>.prompt.txt` 旁档与真实 chat 调用
 * 用同一个本函数结果，避免"旁档与实发提示词"两处构造漂移（2026-09-13 问题：
 * author 侧 `# Rule economy` 的载体 = 系统提示词，此前完全不落盘，实验复盘只能靠
 * 重算两态验证）。
 */
export function authorSystemPromptFor(opts: {
  /** `--candidates N`（2..4）；缺省 undefined = 非多候选路径 */
  candidates: number | undefined
  /** `--turns N`（>1 = agentic harness） */
  turns: number
  moduleBudget: number
  perTurnModules: number
  compressionPrompt: CompressionPromptMode
  /** `--sequence-fields`（F5/F6）；缺省 "on" */
  sequenceFields?: SequenceFieldsMode
  /** `--strategy-form`（P2）；缺省 "v1" = 今日形态（逐字节不变） */
  strategyForm?: StrategyFormMode
  /** `--decision-discipline` 条款集；缺省 [] = 今日形态（逐字节不变） */
  decisionClauses?: readonly DecisionClause[]
  /** `--option-sequences`（方案 B P1）；缺省 "off" = 今日形态（逐字节不变）；只在 strategyForm="v2" 时生效 */
  optionSequences?: OptionSequencesMode
}): string {
  const sequenceFields = opts.sequenceFields ?? "on"
  const strategyForm = opts.strategyForm ?? "v1"
  const decisionClauses = opts.decisionClauses ?? []
  const optionSequences = opts.optionSequences ?? "off"
  if (opts.candidates !== undefined) return buildCandidatesSystemPrompt(opts.candidates, opts.compressionPrompt, sequenceFields, strategyForm, decisionClauses, optionSequences)
  if (opts.turns > 1) {
    return buildAuthorSystemPrompt(true, {
      maxTurns: opts.turns,
      moduleBudget: opts.moduleBudget,
      perTurnModules: opts.perTurnModules,
    }, opts.compressionPrompt, sequenceFields, strategyForm, decisionClauses, optionSequences)
  }
  return authorSystemPrompt(opts.compressionPrompt, sequenceFields, strategyForm, decisionClauses, optionSequences)
}

/**
 * `<out>.prompt.txt` 旁档全文形态（与 run-plan-reflect 的 promptOut 写法逐字同构）：
 * `# SYSTEM\n\n<系统提示词>\n\n# USER（首轮）\n\n<首轮 user 消息>\n`。
 *
 * 多轮路径（`--candidates` / `--turns>1`）只落**首轮** SYSTEM+USER，逐轮原文在
 * `<out>.transcript.jsonl`（落盘形态不变）。
 */
export function formatPromptSidecar(system: string, user: string): string {
  return `# SYSTEM\n\n${system}\n\n# USER（首轮）\n\n${user}\n`
}

/** reflect 系统提示词（同 buildAuthorSystemPrompt 的拼接约定；patch=true 追加 patch 修订协议；
 *  evidence="engine-only" 换用 oracle-free 变体，patch 模式再追加口径说明；
 *  compressionPrompt="off" = 压缩控制臂（不拼压缩片段，patch 协议也不带 `## Deduplication with ops`）；
 *  sequenceFields="off" = 序列设施控制臂（不拼 sequence-fields / sequence-advice 片段）；
 *  optionSequences="on" = P2 脚本读数片段 ⑫（reflect 恒 v1，故无 strategy-form 维度；
 *  patch 协议章节同样受该门控，`revise_script` 的 op 文档在 ⑫ 内） */
export function buildReflectSystemPrompt(agentic: false, protocol?: undefined, patch?: boolean, evidence?: EvidenceMode, compressionPrompt?: CompressionPromptMode, sequenceFields?: SequenceFieldsMode, decisionClauses?: readonly DecisionClause[], optionSequences?: OptionSequencesMode, routeAudit?: RouteAuditPromptMode): string
export function buildReflectSystemPrompt(agentic: true, protocol: HarnessProtocolParams, patch?: boolean, evidence?: EvidenceMode, compressionPrompt?: CompressionPromptMode, sequenceFields?: SequenceFieldsMode, decisionClauses?: readonly DecisionClause[], optionSequences?: OptionSequencesMode, routeAudit?: RouteAuditPromptMode): string
export function buildReflectSystemPrompt(agentic: boolean, protocol?: HarnessProtocolParams, patch?: boolean, evidence: EvidenceMode = "oracle", compressionPrompt: CompressionPromptMode = "on", sequenceFields: SequenceFieldsMode = "on", decisionClauses: readonly DecisionClause[] = [], optionSequences: OptionSequencesMode = "off", routeAudit: RouteAuditPromptMode = "off"): string {
  const sysBase = reflectSystemPrompt(evidence, compressionPrompt, sequenceFields, decisionClauses, optionSequences)
  if (!agentic || !protocol) return sysBase
  const proto = evidence === "engine-only" ? HARNESS_PROTOCOL_REFLECT_ENGINE_ONLY : HARNESS_PROTOCOL_REFLECT
  const base = `${sysBase}\n\n${fillProtocol(proto, protocol)}`
  if (!patch) return base
  const patchTemplate = buildVariant(HARNESS_PATCH_REFLECT_TEMPLATE, compressionPrompt, sequenceFields, "v1", decisionClauses, optionSequences)
  const patched = `${base}\n\n${fillProtocol(patchTemplate, protocol)}`
  const withEngineOnlyNote = evidence === "engine-only" ? `${patched}\n\n${PATCH_ENGINE_ONLY_NOTE}` : patched
  // 路线级审计（`--route-audit on`；**缺省 off ⇒ 逐字节等于改动前**）。片段独立成段追加在
  // patch 协议之后：它是 patch 修订的**前置步骤**（先审计、再改树），故只在 patch 臂出现。
  return routeAudit === "on" ? `${withEngineOnlyNote}\n\n${ROUTE_AUDIT}` : withEngineOnlyNote
}
