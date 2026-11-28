# Agent Note: 策略网统一设计：GamePlanV2 intent 层（在 plan-oneshot 内实现网状策略）

Status: archived —— 封印（原 implemented，按复核 G3 降级，正文冻结）；已落地；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态：已落地**（原设计提案 v0.1，2026-09-15；实现见 `packages/gi-agent/src/runtime/plan-oneshot/game-plan-v2.ts`） · 模型/实验依据：`deepseek-flash` + r8 capstone
> **依据材料**：
> ① 显式网栈抽取 `packages/gi-agent/.tmp/mesh-study-explicit.md`（combat_window_plan schema / `FragmentResolver` / combat-windows 生产线 / v26 评审，全部 file:line 代码核验）；
> ② 隐式网栈抽取 `packages/gi-agent/.tmp/mesh-study-implicit.md`（GamePlanV1 / PlanPlayerIO / portfolio / 测量口径，含 11 条代码级更正）；
> ③ r8 capstone 实证 `packages/gi-agent/output/seq-tournament-r8-20260915/REPORT.md` §0 + §10（448 局全栈实验）。
> **一句话动机**：用户的网状策略构想（策略是**意图图**而不是**线序规则表**，线性计划在概率不配合时整条断裂）、r8 的采用率证据（链设施「写得出→看得见→修得准→跑得起」只在 **1/4 线**复现，瓶颈在生成侧）、v26 架构评审的**统一 transition contract** 建议（`docs/v26-ai-architecture-recommendations.md:27`）三方汇流，指向同一个未实现的东西：**在 plan-oneshot 里长出一层「可声明、可机械求值、可测量」的意图网**。
> **引用约定**：凡形如 `game-plan-v1.ts:111-133` 的短路径，均相对 `packages/gi-agent/src/runtime/plan-oneshot/`；其余路径为仓库根相对路径。系统提示词/prompt 文案统一英文，console 日志中文（沿用 plan-oneshot 既有口径）。**本文所有「新设计」条目均已显式标注**；对现有代码的行为断言一律带 file:line。
> **不做的事**：本设计**不复活** MCP 的 `FragmentResolver` 运行时与 combat-windows 生产线（见 §10）。

---

## 1. 背景与三方汇流

### 1.1 用户构想：网状 ≠ 线序，概率稳定性是核心诉求

线性决策树的失效模式不是「某条规则写错」，而是**整条线在概率不配合时断裂**：铺垫规则依赖某张牌/某个骰面/某个目标，一旦没来，后续所有依赖它的规则同时变成死规则，计划退化到 fallback。r8 的读数把这条机制钉死了——唯一的活链 d2s1 全部写侧未匹配都是 `availability`（`previewFiltered = constraint = 0`），d2s2 r1 的 4 次 setup 未匹配同样 100% 是 availability（`REPORT.md:11`、`REPORT.md:90`）。

网状构想的实质不是「多写几条规则」，而是：**当一条路径的入口条件不成立时，计划可以按声明好的优先级从另一个入口（B）重新进入战略状态**，而不是掉进兜底。这正是显式网栈里唯一真正有价值、但从未被运行的机制（多入口 + 状态指针，见 §1.3）。

### 1.2 r8 证据：采用率 1/4、生成侧瓶颈、availability 受限退化

- **采用率**：28 个战斗目录中 **17 个零链**，四条线只有 d2s1 三代全程复现链点火（`REPORT.md:9`、`REPORT.md:72`）；「设施可用 ≠ 被采用」在 448 局规模上再次成立。
- **生成侧瓶颈（本设计的第一靶心）**：d0s1/d0s2 三代**从未尝试**写链（连一个 `sets`/`setsTurn` 都没有；d0s2 连动作史字段都没有），d2s2 尝试一次后于 r2 主动删除并换成 flag-free 规则（`REPORT.md:252`、`REPORT.md:79`）。r8 的下一步建议第 1 条明确要求：给出**由牌表静态推导的机械建议**（writer/reader 槽位），并把「本代是否尝试」列为独立读数（`REPORT.md:257`）。
- **退化是「可用性受限」而非「条件死亡」**：`deadEndFlags = orphanReads = dilutedReaders = inversePairs = 0`，失败目录 ①–⑥ 几乎全部缺席，唯二失效形态是「铺垫规则因可用性从未落地」与「模型主动弃用」（`REPORT.md:10`、`REPORT.md:83-92`）。
- **F2 动作史通道被采纳**：0/54 条 op 触碰旗标写侧，但 9/54 条 op 改写了含 `self.lastActionCase` 的 when，其中 5 处是 reflect 首次把动作史字段写进规则（`REPORT.md:15`、`REPORT.md:154-159`）。→ **序列设施在被使用，只是不在旗标通道上**；「形式与概念匹配」的假设值得用 V2 起草形态直接检验。
- **强度面**：无代际增益（`REPORT.md:17`），M3 裸贪心锚 r2 池化 81.3%（52/64），与 48-flash 同卡组子集打平（`REPORT.md:16`）。→ 网状形态的 P4 必须以 M3 为量程锚，且 n=16/批只作方向性判读（`REPORT.md:237`）。

### 1.3 旧显式网现状：死代码与压扁

显式网（`combat_window_plan`）有完整的 schema 与「节点/边/入口/窗口判定/状态对象」定义，但**两条实现都不具备可用形态**：

**运行时遍历是死代码**（抽取文件 A3.4，逐条代码核验）：
- 唯一调用点 `packages/mcp/src/mcp/StandaloneMcpToolHandler.ts:1273` 调用 `resolve()` 时**不传 `runtimeContext`** ⇒ `activeDecisionShard` 恒 `undefined`，`FragmentResolver.ts:287-463` 整块不可达；没有任何地方构造 `ResolverRuntimeContext`（`packages/mcp/src/scoring/types.ts:297-301`）或写 `ActiveCombatWindowState`（`types.ts:286-295`）。
- `actions_taken` 全仓**从未自增**（只在 `:91,:163,:271,:306,:332` 被读、`:364` 写一次 0）；`TurnDigestBuilder` 从不产出 `active_combat_window`（只有类型声明 `types.ts:92` 与测试）。
- 唯一端到端行为钉是 `test.skip`（`packages/mcp/src/mcp/StandaloneMcpToolHandler.test.ts:422`），而 `packages/mcp/package.json` 无 `test` script ⇒ 根 `pnpm -r test` 从不执行该文件。
- **规则链短路图**：`FragmentResolver.ts:684-710` —— 只要 `fragment.rules` 非空，立即按 `DecisionRuleV1` 链求解并返回，**整张图连看都不看一眼**。

**策略侧被压扁成标量**：
- `runtime/policy/macro-plan.ts:217` 把 `plan_horizon.min_actions` 当成**动作预算**；`:44-66` 每选一个动作减 1、`declareEnd` 时清空 ⇒ 整张图被压成「一个 mood + 若干 tag 偏好」，**首个节点之后图就没了**。
- 库检索的门是 `final_score >= 0.6`（`plan-search.ts:27`、`macro-plan.ts:201-221`），而选择器本身只做 fingerprint 打分（`library-selector.ts:373-420`、`rankLibraryEntry:422-559`），**从不检查节点图**。
- 库消费是 per-config 可选、默认关（`packages/gi-agent/src/evaluation/benchmark/cli-config.ts:507-543`、`:140`）；`gi-ml-policy.ts:558-569` 还让高置信（≥0.75）的 combat-window 计划**覆盖** GamePlan。
- 生产者已自我标注过时、无语料：`docs/combat-window-pipeline.md:3`（"部分过时 … V25 主要依赖 self-play 训练数据而非 combat windows"）、`docs/INDEX.md:63`；`runtime-plans/` 与 `output/combat-windows/` 都不存在（抽取文件 A4.1）；且抽取器的输入通道（`digest.active_combat_window`）在 MCP 侧从未被填充，其自带 fixture 是伪造的（`window-extractor.test.ts:103-108`）。
- **四套互不兼容的条件 DSL**：MCP 运行时（`FragmentResolver.ts:249-285`，`or` 外层）、MCP 规则（`:468-548`，`$field_ref`）、离线校验器（`tree-validator.ts:182-231`，RHS 更严）、policy 路径（`plan-search.ts:101-105`，**完全不求值条件**）。三种遍历里**只有一种求值边条件**（`FragmentResolver.ts:386-396`），另两种忽略 `condition` 与 `priority`（`tree-validator.ts:282-287`、`plan-search.ts:101-105`，后者还有 breadth cap 2、horizon 被钳到 ≤3：`:45-49`）。
- 版本面缺失：`CombatWindowPlan` 与 `CombatWindowLibrary` 都无版本字段（`learning/combat-windows/types.ts:237-277`、`export-library.ts:18-38`）；`exit` kind 在所有实现里**完全惰性**（打分侧落 default、无权重：`runtime/policy/plan-search.ts:115-167`；全仓 grep 仅匹配到类型/枚举：抽取文件 A2.2、A4.11）。

**结论（D-0）**：只打捞**概念**，不复活运行时，不复活生产线。可打捞清单与出处：

| 打捞项 | 出处（原文） | 在 V2 的落点 |
|---|---|---|
| 多入口 `entry_conditions` + `entry_node_id` | `schemas/decision-shard-v1.schema.json:190-195`、`:214-217` | `intent.entry_when` + `entry_priority`（§3） |
| 声明边 `next[{condition,to,priority}]` | 同上 `:285-307` | `IntentEdgeV2`（§3） |
| 窗口判定 interrupt/success/fail + horizon 闸 | 同上 `:196-213`、`:173-189` | `interrupt_when` / `success_when` / `fail_when` + `horizon`（§3.2） |
| 状态对象 `ActiveCombatWindowState` | `packages/mcp/src/scoring/types.ts:286-295` | 意图指针 + 每意图动作计数（§4.1） |
| 优先级降序、首个条件为真者胜（机械、无 LLM） | `FragmentResolver.ts:386-396` | 边求值只有一套规则（D-6） |
| 状态判定的固定顺序（hard cap → interrupt → success → fail） | `FragmentResolver.ts:306-347` | 判定顺序（§4.3） |
| `RuntimeWindowLine`（北极星，仅引用不落码） | `docs/v26-ai-architecture-recommendations.md:279-292`，四动词 `:295-299` | 术语映射（§2.2） |

### 1.4 v26 的统一 transition contract

`docs/v26-ai-architecture-recommendations.md:27` 把「combat window、macro plan、temporal portfolio、ranker/value 仍是多套并列信号，**缺少统一 transition contract**」列为第 4 号未解瓶颈；`:39-52` 给出目标管线，其中 **Window/Intent Guidance 位于 (before → estimate → after) 之后、Search 之前**；`:54-58` 把每个运行时信号应还原为同一个问题：「这个动作使当前局面进入了哪个更好的可验证后继状态？」。`:180` 额外给出一条对本设计直接相关的约束：**分组不应手写成固定 `setup/pressure/burst/save`**（即 `CombatWindowNodeKind` 那种封闭枚举不应成为执行规则）。`:442-451` 的第 6 步是「把 combat-window/static intent 输出统一映射为 `RuntimeWindowLine`」（`:449`）。

**本设计的落点与再定界（新设计）**：V2 不实现 v26 的完整 runtime 融合管线（ML/ranker/MCTS 侧的 `ScoringComponent` 注册表 `:347-379` 是另一条线），而是先补**唯一缺失的形态层**——把「序列级 guidance」做成 plan-oneshot 内**可校验、可机械执行、可测量**的声明式结构；映射目标从 `RuntimeWindowLine` **改定为 `GamePlanV2` 的 intent**（理由：v26 自己也说「LLM 不适合成为 runtime 真值」`:10-12`、不建议依赖 LLM runtime 决策 `:457`，而 plan-oneshot 已有确定性执行器、trace、replay 与反思生命周期）。`RuntimeWindowLine` 仅作为**术语与四动词（enter/advance/break/cash）的北极星引用**保留在文档层。

### 1.5 汇流结论

1. 用户要的「网状」= **多入口 + 声明边 + 状态指针**；这三件事在显式网里有定义（`decision-shard-v1.schema.json:190-217`、`:285-307`、`types.ts:286-295`）但无运行实现。
2. r8 证明「写链」是生成侧问题（3/4 线连尝试都没有），所以形态之外必须有**机械骨架建议**（`REPORT.md:257`）。
3. plan-oneshot 已经具备显式网缺的那一半：确定性执行器、`thenMiss` 三分、trace/replay、反思修订协议、闭词汇校验（隐式抽取文件 §(c) 清单）。二者互补，且**只在 plan-oneshot 落地**。

---

## 2. 三形态概念映射

### 2.1 七行对照表（节点/边/入口/转移/终止/状态/测量）

严格依据两份抽取文件；`GamePlanV2` 列为**新设计**。

| 维度 | 隐式：GamePlanV1 + flags | 显式：`combat_window_plan` | V2：`intent`（新设计） |
|---|---|---|---|
| **节点** | 不是图节点，而是「决策点」= (viewer 侧 `PbViewState`, 计划记忆 = gameFlags ∪ turnFlags ∪ {lastActionCase, skillUsedThisTurn, cardPlayedThisTurn})；规则是**无状态守卫**，身份只是归因键 `ruleRef`（`fields.ts:68-97`、`plan-player-io.ts:143-162`、`rule-key.ts:74-86`） | 有身份的节点：`{id, kind, intent, when, must_do, avoid, prefer_tags, resource_policy?, fallback_rule?}`；`kind` 封闭 6 值（`decision-shard-v1.schema.json:221-308`、`:239-242`） | **意图**：命名战略情境 `{id, kind?, entry_when, entry_priority, rules[], next[], verdicts, horizon}`；`kind` 是**可选标注**、v2.0 无执行效果 |
| **边** | 一次「firing」：`when` 全真 ∧ `then` 匹配到 ≥1 个引擎 VALID 候选 → 选中动作；**没有任何目的地被声明**（`plan-player-io.ts:387-431`） | `next[{condition,to,priority}]`，无 edge id（`schema:285-307`）；运行时按 priority 降序 `find(condition)`（`FragmentResolver.ts:386-396`） | `IntentEdgeV2[{condition: WhenConditionV1[], to, priority}]`：**声明式**、可校验、可做可达性分析；求值规则逐条照抄 `FragmentResolver.ts:386-396` |
| **入口** | 隐式且均匀：每个 `rpc "action"` 进同一条链；唯一「入口形状」的构件是 phase 选择器（首个 when 全真），它只是**规则前缀过滤**，不是入口节点（`plan-player-io.ts:770-774`、`rule-chain.ts:54-60`） | `entry_conditions`（激活门槛）+ `entry_node_id`（起始节点），激活时不再复核（`schema:190-195`、`:214-217`；`FragmentResolver.ts:349-371`） | 每意图 `entry_when` + `entry_priority`；**无意图活跃时按优先级仲裁所有入口 = 多入口恢复**（§4.2 步骤 C） |
| **转移** | 只有引擎介导：后继 = 动作产生的状态，**无名**；层间转移由 D1=A 层主序决定（`rule-chain.ts:70-92`） | 优先级降序首个条件为真者胜（`FragmentResolver.ts:386-396`）；**另两种遍历忽略 condition 与 priority**（`tree-validator.ts:282-287`、`plan-search.ts:101-105`） | 同「优先级降序首个为真者胜」；**只有一套规则，无 LLM/学习选择**（D-6）；无条件可匹配 ⇒ 停留原意图（不报 stuck，同 `FragmentResolver.ts:373` 之后的 12 步） |
| **终止** | `fallback.policy`（`declare_end`/`conservative`/`baseline`/首个合法）在全部未匹配时兜底（`plan-player-io.ts:442-490`）；对局结束在 `notify()`（`:205-210`）；flag 是单向 latch（turnFlags 在 `roundNumber:currentTurn` 键变化时清空 `:191-211`） | 三个出口 + 硬顶：`max_actions_reached`（`:306-316`）、`interrupt_condition`（`:318-328`）、`success_condition`/`fail_condition`（`actions_taken >= min_actions` 闸，success 先测 `:330-347`） | `horizon.max` 强制退出 / `success_when` / `fail_when`（`horizon.min` 闸）/ `interrupt_when`；**顺序与显式网逐字一致**（§4.3）；退出后回到多入口仲裁 |
| **状态** | 每局集合：`gameFlags`（对局作用域，永不清）、`turnFlags`（回合作用域）、`lastActionCase`、`skillUsedThisTurn`、`cardPlayedThisTurn`；复位点 = `roundNumber:currentTurn` 键变化（`plan-player-io.ts:143-162`、`:191-211`） | `ActiveCombatWindowState{shard_id, window_id, active_node_id, actions_taken, interrupted, last_digest_ref, last_state_signature, transition_reason}`（`packages/mcp/src/scoring/types.ts:286-295`）；仅当 `state.window_id === plan.window_id` 才采纳（`FragmentResolver.ts:302`） | **意图指针 + 每意图动作计数**（打捞 `ActiveCombatWindowState` 的概念，落地为新状态，§4.1）；flag 家族**原样保留**、与意图记忆正交（D-2） |
| **测量** | chain-stats（`conversion`/`netContribution`/`inversePairs`/`deadEndFlags`/`orphanReads`/`dilutedReaders`，`chain-stats.ts:507-555`、`:557-570`）+ pattern-stats 8 指标（`pattern-stats.ts:116-125`）+ fields-lint 6 类（`fields-lint.ts:69`、`:298-340`） | **没有针对节点图的测量**：库选择器只比 fingerprint，从不检查节点图（`library-selector.ts:373-420`、`:422-559`） | **mesh-stats**：逐意图/逐边读数 + **机械可达性**（只有边被声明才可能，§6.2）；链级读数作为其中一个子节保留 |

### 2.2 术语映射表（D-6）

| 本文用词 | 旧显式网用词 | v26 用词 | 说明 |
|---|---|---|---|
| **intent（意图）** | `node`（+ `kind`） | `RuntimeWindowLine` / "window" | V2 的节点概念。**避开 "window"**：`aggregate_candidate`（gi-ml 刻意改名，非 window；`gi-ml/src/runtime/concept-model.ts:26`、`contracts/concepts.ts:18`）、`CombatWindowPlan`（gi-agent，是真 window）、plan-oneshot 的隐式网都被叫过 window，三义混用。 |
| `intent.kind` | `node.kind`（封闭 6 值 `setup/pivot/convert/burst/survive/exit`） | 分组的标签 | V2 里 **可选标注、无执行效果**（v2.0）；相对显式网的两点差异：① 不进入执行规则（显式网在 gi-agent 侧 kind → 打分权重 `plan-search.ts:135-164`、`macro-plan.ts:403-420`）；② 允许省略（骨架推导器尽量给出，LLM 可留空）。 |
| `IntentEdgeV2.condition` | `next[].condition`（自由字符串，4 套 DSL） | `entryConditions` / `steps` | **只有一套 DSL**：plan-oneshot 的 `WhenConditionV1`（`game-plan-v1.ts:31-58`），闭词汇白名单 + 6 运算符（`validate.ts:105`、`:116-155`）。 |
| `entry_when` / `entry_priority` | `entry_conditions`（无优先级） | `entryConditions` | 显式网没有入口优先级（只有 `entry_node_id` 一个入口）；**优先级仲裁是新设计**，用于多入口。 |
| `success_when`/`fail_when`/`interrupt_when` | `success_conditions`/`fail_conditions`/`interrupt_conditions` | `failureReasons` / 四动词 | 逐字继承行为（any-hold 行为、min 闸、success 先于 fail）。 |
| `horizon{min,max}` | `plan_horizon{min_actions,max_actions}` | `horizon: number` | 闸的含义（**不是** `macro-plan.ts:217` 的预算含义）。 |
| `transition_reason` 取值 | 同名（`entry` / `max_actions_reached` / `interrupt_condition` / `success_condition` / `fail_condition` / `node_when_mismatch` / `missing_node` / `transition_target_missing`） | — | V2 保留前 5 个 + `edge`；后 3 个**不迁移**——它们靠运行时容错兜「图不自洽」，V2 把同类问题前移到**校验期的边闭合性**（§3.4）。 |
| `action_case` 词表 | `useSkill\|playCard\|switchActive\|declareEnd\|selectCard`（`schema:247-253`） | — | **单一来源 = plan-oneshot**：`validate.ts:103` 是唯一真值（含 `elementalTuning`）。显式网侧的漂移（`post-analysis.ts:111` 产出 `elementalTuning` 而 `schema:251` 非法；`CombatWindowPlanNode` 又把它当 `string[]`：`learning/combat-windows/types.ts:255`）**按构造消失**。 |

---

## 3. GamePlanV2 schema 设计

### 3.1 类型草图（新设计；风格对齐 `game-plan-v1.ts`：无分号、同注释口径）

```ts
// 新设计：intent 层的 kind 词表。与显式网 node.kind 同值，但 v2.0 无执行效果。
export type IntentKindV2 = "setup" | "pivot" | "convert" | "burst" | "survive" | "exit"

/** 声明边：condition 复用 when 求值器（空数组 = 恒真，同 fields.ts:482 语义） */
export interface IntentEdgeV2 {
  /** 与 DecisionRuleV1.when / GamePlanPhaseV1.when 同形：外层数组 = 合取 */
  condition: WhenConditionV1[]
  /** 目标意图 id；必须存在于本计划的 intents 中（校验期边闭合性） */
  to: string
  /** 数值越大越先求值；同源边内唯一（不是全局唯一） */
  priority: number
}

export interface PlanIntentV2 {
  /** 全局唯一；charset 同 PHASE_ID_RE = /^[A-Za-z0-9_-]+$/（validate.ts:109，禁 `:`） */
  id: string
  /** 可选语义标注；v2.0 不进入执行/打分 */
  kind?: IntentKindV2
  /** 人读标签，进 trace/prompt */
  label?: string
  /** 多入口激活条件；省略或 [] = 恒真（低优先级恒真入口会被遮蔽，见 §3.4） */
  entry_when?: WhenConditionV1[]
  /** 入口仲裁优先级（数值大者先）；同计划内唯一 */
  entry_priority: number
  /** 局部规则链：与全局 rules 完全同一 schema（含 sets/setsTurn） */
  rules: DecisionRuleV1[]
  /** 声明出边；省略 = 无出边（不是错误） */
  next?: IntentEdgeV2[]
  /** 窗口判定（any-hold 语义） */
  success_when?: WhenConditionV1[]
  fail_when?: WhenConditionV1[]
  interrupt_when?: WhenConditionV1[]
  /** 动作数闸：min 闸住 success/fail，max 强制退出；缺省 = 无闸 */
  horizon?: { min?: number; max?: number }
  /** 来源溯源（v26 RuntimeWindowLine.evidence.source 的收敛子集；见 §5） */
  evidence?: {
    source: "author" | "skeleton" | "self_play_cluster" | "combat_window"
    confidence?: number
  }
}

/** 新设计：GamePlanV2 = GamePlanV1 + intents（其余字段逐字不变） */
export interface GamePlanV2 extends Omit<GamePlanV1, "version"> {
  version: "GamePlanV2"
  /** 意图网；省略或 [] ⇒ 与 GamePlanV1 语义等价（退化单默认意图） */
  intents?: PlanIntentV2[]
}
```

### 3.2 逐字段含义

- `intents`：意图网本体。**顺序无执行意义**（一切顺序由 `entry_priority` / `edge.priority` 决定）——这点与显式网 `nodes` 数组一致（`schema:218-310` 只要求 id 唯一），是刻意的：数组顺序不应偷偷变成优先级。
- `entry_when`：复用 `evaluateWhenAll`（`fields.ts:478-484`），**空/省略 = 恒真**。等同于显式网 `entry_conditions`「激活时全真」（`schema:190-195`）与 `FragmentResolver.ts:349-371` 的激活分支；差别：显式网激活后**永不复核**入口条件（`:357`），V2 同样在进入后不因入口条件变假而退出（只由 verdict/edge 退出）。
- `entry_priority`：数值大者先仲裁（与 `edge.priority` 同向；显式网 `next.priority` 也是「大者先」`FragmentResolver.ts:362`）。**唯一性是硬校验**（同 plan 内），因为仲裁必须是全序，否则行为依赖数组顺序。
- `rules`：局部规则，`DecisionRuleV1` 原样（含 `sets`/`setsTurn`，仅规则接受这两个键：`game-plan-v1.ts:122-123`、`validate.ts:268-282`）。局部 `priority` **只在意图内唯一**（同 `checkPriorityUniqueness` 的 per-scope 精神：`validate.ts:360-364`）；与全局规则的优先级数字可以重复——因为局部整体先于全局（§4.2），不存在跨作用域平票。
- `next`：声明出边。`condition` 是 `WhenConditionV1[]`，**与 `rule.when` 共用同一个求值器与同一个白名单校验**（`validate.ts:184-225`）。→ 显式网「4 套 DSL、2 种字段命名（`self.active_hp` vs `self.active.hp`）」的问题按构造消失（对照 `FragmentResolver.ts:132-193` 的字段表 vs `:468-482` 的 `DSL_FIELDS`）。
- `success_when` / `fail_when` / `interrupt_when`：any-hold；success 先于 fail 求值（胜平票给 success，逐字继承 `FragmentResolver.ts:330-347`）；interrupt **不受 min 闸约束**且先于 success/fail（`:318-328`）。
- `horizon`：`min` 只闸 success/fail（`:332` 的 `actions_taken >= min_actions`），`max` 是硬顶（`:306-316`）。**采用闸的含义，不采用 `macro-plan.ts:217` 的预算含义**（同名字段在旧栈有两种含义，V2 只留一种，见 §2.2）。
- `kind` / `evidence`：**纯元数据**。`kind` 不进入任何执行分支，也不进入打分（不引入 `plan-search.ts:135-164` 那种 kind → 权重的隐式耦合，也符合 `docs/v26-ai-architecture-recommendations.md:180`「不要硬编码分组」）；`evidence.source` 是 v26 `RuntimeWindowLine.evidence.source`（`:279-292`，四源）的收敛子集，v2.0 只允许 `author` / `skeleton`（`self_play_cluster` / `combat_window` 为预留，D-8 明确超出 scope）。

### 3.3 与 V1 的兼容关系（默认意图）

- **加载**：`version === "GamePlanV1"` 走既有 `validateGamePlan`（`validate.ts:368-562`）与既有运行时，**字节与行为全不变**；`planId` 也不变（V1 对象无新字段，`computePlanId` 的输入不变）。
- **退化等价（关键不变量，新设计）**：`GamePlanV2` 且 `intents` 省略/为 `[]` 时，`PlanPlayerIO` 与 V1 **逐步等价**——无意图活跃 ⇒ 全部决策落到全局链（phases + rules，层主序 D1=A 不变 `rule-chain.ts:70-92`）⇒ fallback/opening/flag/trace 逐字节兼容。P1 的回归验收即以此为准（§8）。
- **不自动升版**：V1 树不会被隐式升级为 V2（升版会改 `planId`，破坏 plan-batch 归档与 portfolio manifest 的 `planId` 断言：`portfolio.ts:102-114`）。升版只由 author/reflect 显式产出。
- **图与平面的优先级（D-6，作为决定记录，不再重开）**：**在 V2 里图就是计划本身**，`intents` 与全局链共同构成唯一决策面；V1 是它的退化情形（无意图）。因此**不引入任何「图覆盖平面」的置信门**——显式网那套「flat 必填 + 图可选叠加」（`schemas/decision-shard-v1.schema.json:55-57`、`:155`）与 `GiMlPolicy` 的 `final_score >= 0.6` 覆盖模式（`runtime/policy/plan-search.ts:27`、`runtime/policy/macro-plan.ts:201-221`、`runtime/policy/gi-ml-policy.ts:558-569`）**明确拒绝**：前者让图永远是 overlay，后者让一张图的权威性取决于一个手调阈值，二者都与「机械优先级 = 唯一转移规则」不相容。
- 组合模式（portfolio）与 graft 的兼容边界见 §4.6；`ruleRef` 归因键的扩展见 §7.2。

### 3.4 校验规则（新设计，全部机检；风格对齐 `validate.ts`）

| # | 规则 | 级别 | 依据/动机 |
|---|---|---|---|
| V1 | `intents[].id` 非空、匹配 `^[A-Za-z0-9_-]+$`、全计划唯一 | hard | 复用 `PHASE_ID_RE` 精神（`validate.ts:109`、`:509-522`）；禁 `:` 是为了 `ruleRef` 可解析（`rule-key.ts:93-126`） |
| V2 | **边闭合性**：每条 `next[].to` ∈ `intents[].id` | hard | 打捞 `tree-validator.ts:134-137`（离线校验 `entry_node_id`/`next[].to` 存在性，**JSON schema 不做**：`schema:214-217`）。V2 把它升为校验期 hard issue，运行时不再需要 `missing_node`/`transition_target_missing` 容错 |
| V3 | 同源边 `priority` 唯一（`next[].priority` 在同一 `next` 数组内唯一） | hard | 仲裁必须全序；否则行为落在数组顺序上（显式网靠 `Array.sort` 稳定性兜：`FragmentResolver.ts:362-364`） |
| V4 | 入口互斥：**恒真（`[]`/省略）的 `entry_when` 至多一个** | hard | 两个恒真入口时低优先级者永远进不去 = 机械可判定的死入口；与「死规则」同类（`issueHistogram.deadRule` 口径，`docs/oracle-free-harness-metrics.md:279`） |
| V5 | `entry_priority` 全计划唯一 | hard | 同 V3 |
| V6 | `horizon.min >= 0`、`horizon.max >= 1`、`max >= min` | hard | 对齐 `schema:173-189`（1..20）与 `tree-validator.ts:94-147` 的 `min>=1 && max>=min`；V2 放宽到 `min>=0` 因为 0 是「不闸」的自然写法 |
| V7 | `horizon` / `success_when` / `fail_when` / `interrupt_when` 至少与一条边或一条规则并存 | warning | 无规则、无出边、无判定的意图是纯壳（§6.3 lint ⑤） |
| V8 | `kind`（若给）∈ `IntentKindV2` | hard | 闭词表；但**不参与执行**（§3.2） |
| V9 | 意图局部规则的 `then` 校验与全局规则**同一实现**（`validateRule` `:284-366`）：`action_case ∈ ACTION_CASES`（`validate.ts:103`）、`skill_type`/`skill_def_id` 仅 `useSkill`、数字 `target` 必须在本方/双方牌表内（`:322-340`） | hard | 单一词汇来源；显式网的 `elementalTuning` 漂移按构造消失（§2.2） |
| V10 | 条件字段白名单**不含任何意图运行时状态**（无 `intent.id`/`intent.actions` 之类字段） | hard（隐含） | `fields.ts:206-210` + `validate.ts:116-155` 的白名单天然排除；**新设计意图条件只能经 flag（`sets`/`setsTurn`）与 `entry_when`/边表达**——避免把运行时指针混进条件语言 |
| V11 | 空计划闸扩展：`intents` 非空时，「全局 + 各 phase + 各意图局部」规则总和必须 > 0 | hard | 沿用「100% fallback 不是合法决策树」的既有闸（`validate.ts:531-537`） |

---

## 4. 执行规则（PlanPlayerIO 增量）

### 4.1 新增状态（新设计）

```ts
// 全部为 PlanPlayerIO 私有；与既有 latestState/turnKey/... 同址（plan-player-io.ts:143-162）
private currentIntentId: string | null = null            // 当前意图指针
private intentActionsSinceEntry = 0                      // 当前意图内的动作数（进入时清零）
private intentEntryCount = new Map<string, number>()      // 进入次数（统计用，trace 驱动）
private intentTransition: { from: string | null; to: string | null; reason: IntentTransitionReasonV2 } | null = null

// 新设计：transition_reason 取值。`entry` 与四个判定项逐字打捞 FragmentResolver.ts:306-371；
// `edge`（声明边转移）与 `plan_end`（对局结束）为新增。
export type IntentTransitionReasonV2 =
  | "entry"                  // 多入口仲裁进入
  | "edge"                   // 声明边转移
  | "success_condition"
  | "fail_condition"
  | "interrupt_condition"
  | "max_actions_reached"
  | "plan_end"               // 对局结束（notify 的 finished 分支，:205-210）
```

**范围与复位**：`currentIntentId` / `intentActionsSinceEntry` 是**对局作用域**（跨回合持续），**不**随 `roundNumber:currentTurn` 键变化复位（`:191-211` 的复位点只清 turn 作用域的东西）。理由：显式网的状态对象跨决策点持续（`types.ts:286-295`），其生存期由 horizon/interrupt/success/fail 决定而非回合边界；若随回合复位，d2s1 那种「turn 旗标每回合重写」的链会被强行切断。

**每意图动作计数的含义（per-entry，新设计）**：进入意图时 `intentActionsSinceEntry = 0`，每次**实际消费**一个动作 +1（与既有 `actionsTakenThisTurn = actionsSoFar` 的提交点同址：`plan-player-io.ts:402`、`:433`；`no_valid_action` 早退不计：`:315-330`）。`horizon.min/max` 都按 per-entry 计数读——对齐显式网 `actions_taken` 在激活时置 0（`FragmentResolver.ts:364`）。**累计模式（跨 entry 累加）不采用**，只作为 mesh-stats 的统计量（§6.1）。

### 4.2 决策主流程（增量伪代码）

原有 `choosePlanAction`（`plan-player-io.ts:306-440`）的 1–2 步（VALID 过滤、`no_valid_action`）、第 4 步（层链拼接）、第 6 步（first-match 循环）、第 7 步（fallback）**全部保持不变**；增量只发生在层链拼接之前与规则链内容上：

```text
A) 意图判定（每个 rpc "action" 决策至多一轮；顺序逐字照抄 FragmentResolver.ts:306-347）
   if currentIntentId != null:
     cap        : horizon.max 已声明 and intentActionsSinceEntry >= horizon.max → exit, "max_actions_reached"   (:306-316)
     interrupt  : matchesAny(interrupt_when)                    → exit, "interrupt_condition"   (:318-328)
     success    : horizon.min 已声明 and intentActionsSinceEntry >= horizon.min
                  and matchesAny(success_when)                   → exit, "success_condition"     (:330-347, success 先)
     fail       : horizon.min 已声明 and intentActionsSinceEntry >= horizon.min
                  and matchesAny(fail_when)                      → exit, "fail_condition"
   （interrupt 不受 min 闸；success/fail 受 min 闸；exit = currentIntentId := null）

B) 边求值（仅当 A) 未退出；语义 = FragmentResolver.ts:386-396 逐字）
   if currentIntentId != null:
     edge := next(currentIntent).sort(priority desc).find(condition 全真)   // 平票取数组先序（稳定排序）
     if edge: currentIntentId := edge.to; intentActionsSinceEntry := 0; reason := "edge"
     else   : 停留原意图（不报 stuck，不退出）

C) 多入口恢复（仅当 A)、B) 之后仍无活跃意图）
   for intent in intents.sort(entry_priority desc):        // 全序由校验期 V5 保证
     if evaluateWhenAll(intent.entry_when, ctx): 进入该意图; intentActionsSinceEntry := 0; reason := "entry"; break
   （无匹配 → 保持无意图，等价 V1 行为）

D) 规则链装配（增量）
   localChain  := currentIntent?.rules 按 priority 稳定排序（单作用域）        // 新设计
   floorChain  := 既有全局链：combinedChain([..., {layer:"general"}])          // rule-chain.ts:70-92 不变
   chain       := [...localChain, ...floorChain]                              // 局部整体在前 = local-first（D-2）
   → 之后逐条走既有 first-match 循环（:387-431），一字不改

E) 动作后簿记（仅当动作被消费）
   intentActionsSinceEntry += 1
   recordChosenAction(action)                                                 // :741-750 不变
   写 trace（含意图字段，§4.4）
```

**「行动后求值」与「下一决策点开头求值」等价（实现说明）**：D-2 说「每次选定动作后机械求值出边」。`PlanPlayerIO` 只在 rpc 时才看到新的 viewer 侧状态（`notify()` `:191-211`、决策入口 `:306-440`），因此把边求值放在**下一决策点的开头**（步骤 A/B）与放在上一动作之后**在可观测行为上等价**——两者读的都是「上一动作作用之后」的视图状态。采用前者还有一个直接好处：与显式网的状态机顺序逐条对齐（`FragmentResolver.ts:287-433`），便于逐行对照审查。

### 4.3 判定与 horizon

- `horizon.min` 只作为 **success/fail 的闸**（`:332`），**不闸 interrupt**、**不闸 max**（`:306-316` 的硬顶独立于 min）。
- `horizon.max` 是**强制退出**：退出后同一决策点立即走 C) 多入口恢复 ⇒ 「退出即换轴」，这正是用户要的**概率稳定性**机制。对照 r8：d2s2 r1 的 setup 因可用性 4/4 未落地，若该 setup 有 horizon.max，则会自动退出并尝试另一个入口，而不是继续空转（`REPORT.md:90`）。
- 未声明 `horizon` 的意图**永不因计数退出**，只能由 edge/interrupt/success/fail 退出。风险：意图粘滞（stuck）——由 mesh-stats 的 `intentActions` 分布读数暴露（§6.1）。
- **never-throw 不变量原样保留**（`plan-player-io.ts:30-31`、`:435-439`）：A)–C) 全部包在既有 try/catch 内，任何异常 ⇒ `currentIntentId := null` + `applyActionFallback(..., notes=["exception: …"])` + trace 追加一条 `intent:exception`。

### 4.4 trace 扩展（新设计）

在既有 `PlanTraceEntry`（`plan-player-io.ts:406-429`）上**纯增量**追加两个可选键，旧 trace 形态字节不变（与 `flagsSet` 的 spread-guard 同法，`:426-427`）：

```ts
intent?: {
  id: string | null                 // 本决策生效的意图（局部规则来源）；null = 全局链决策
  transition: IntentTransitionReasonV2 | null   // 上一动作引发的转移/判定（"entry"/"edge"/verdicts）
  from: string | null
  actions: number                   // intentActionsSinceEntry（决策时点的值）
  entryPriority?: number
}
intentVerdict?: { id: string; verdict: "success"|"fail"|"interrupt"|"max_actions_reached" }
```

- **不进 `planStateSignature`**：`fields.ts:60-65` 的签名是 `PbViewState` 的函数，与计划记忆无关；意图状态必须由「同一 trace + 同一决策序列」在 replay 侧重新推导（§4.5）。
- `matchedRule.layer` 含义扩展（新设计）：局部规则匹配到时记 `layer: "intent"` + `intentId`，`ruleRef` 形如 `intent:<id>:global:<priority>`（§7.2）；全局/phase 匹配保持既有形式（`rule-key.ts:74-86`），**legacy 无前缀形态逐字节不变**。

### 4.5 确定性 / replay 稳定性论证

1. **无条件随机源**：A)–D) 全部是「排序 + `every`/`some` 求值」，无 LLM、无学习器、无哈希遍历（与 D-6 一致）；排序是稳定排序 + 全序键（校验期 V3/V5 保证），与显式网的 `Array.prototype.sort` 稳定性依赖同性质（`FragmentResolver.ts:362-364`）。
2. **既有确定性面不动**：`validActions` 的引擎 VALID 门（`:311`）、tie-break（`:399-401`，score 降序 + 原始 RPC 索引升序 `action-match.ts:305-319`）、flag 写入时机（只在匹配分支 `:405`）全部不变。
3. **replay 必须同源扩展**（工程要点，非可选）：`plan-replay.ts` 已导出 `replayPlan`/`replayChainPlan`/`verifyPatchAssertions` 等（`index.ts:91-112`），V2 的意图状态机必须成为**同一实现**（像 `combinedChain` 那样只造一次链：`rule-chain.ts:70-92` 被 `plan-player-io` 与 `plan-replay` 共用），否则 oracle 对齐（`plan:eval`）与 patch 断言会被静默架空。R8 的教训：engine-only 臂的断言本就结构性 no-target（`REPORT.md:240`、`REPORT.md:144`），状态面再分叉会让「修订是否有效」彻底不可判定。
4. **可复现性边界**：树级方差与生成侧不确定性不在本设计覆盖范围（`sampling` 参与 `planId`：`game-plan-v1.ts:174-185`）——本设计只保证**执行侧**确定性。

### 4.6 与 portfolio / graft 的交互

- **意图归属 = 树内（per-layer）**：portfolio 的 Single/General 是两个独立树（`portfolio.ts:56-66`），**各自持有自己的意图指针与计数**；两者共用一个 `PlanPlayerIO` 实例（`plan-player-io.ts:154-156`，刻意的跨层链特性）但意图状态不共享。
- **层主序不变**：决策顺序 = `[Single 的意图局部链] → [Single 全局链] → [General 的意图局部链] → [General 全局链]`？**不是**。为保持 D1=A 的「Single 整体先于 General」（`rule-chain.ts:70-92`）不被意图层打断，V2 的顺序是：**先按既有层序拼接层链，再在每层内部把「该层当前意图的局部链」整体前置到该层全局链之前**，即 `chain = [single.local?, ...single.global, general.local?, ...general.global]`。无路由时退化为 `[general.local?, ...general.global]`。→ 跨层优先级含义零变化（`portfolio.ts:174` 明说层间无冲突）。
- **入口仲裁的层顺序**：C) 多入口恢复按层顺序逐层尝试（Single 先），匹配到即停——与规则链的层主序同向。
- **fallback / opening 归属不变（D2）**：仍取 Single（若路由）否则 General（`plan-player-io.ts:181-183`、`:186-189`），意图层不参与。
- **graft 单元扩展（新设计）**：`GraftUnit` 现为 `"opening" | "fallback" | "rules" | \`phase:${string}\``（`plan-graft.ts:43`），新增 `intent:${string}`（整意图替换/追加，含义同 `phase:<id>` 的 in-place-or-append：`:194-199`）。既有守卫全部沿用：单次 ≤2、run 累计 ≤2、候选树内必须存在、不得重复嫁接（`:130`、`:151-153`、`:155-167`）。新增守卫（新设计）：`intent:<id>` 必须存在于**候选树**的 intents 中，且嫁接后必须过 V2（边闭合性）——因为 graft 会整体替换局部规则，可能引用到被替换掉的意图 id。

---

## 5. 起草故事（hybrid，D-3）

### 5.1 V2 起草形态变化要点（prompt 层）

- **形态即概念**：把「策略网」作为 **authoring form** 呈现——prompt 里给的不是「规则表 + 提示你可以写 flags」，而是「意图网：每个意图是一个战略情境，可以声明入口、出边、成功/失败/打断判定与时间窗」。r8 的假设检验：设施此前已可写、可见、可反思（`REPORT.md:252`），但 3/4 线**连尝试都没有**；V2 用「形态与概念匹配」直接测这条假设。
- **承载文件**：`prompts/plan-schema-spec.md` 增 V2 段（意图网 spec）；新增片段 `prompts/mesh-authoring.md`（英文文案，讲意图/边/判定的写法与三条纪律：① 意图不是 phase，别用意图做阶段切换；② 入口条件必须能观测（白名单字段）；③ 写出边就要写条件，别写恒真边把后路全遮掉）。
- **骨架建议注入**：首轮 user 消息注入 `# Intent mesh skeleton` 段（纯机械、不占模块预算；与 `# Flag chains` 同通道，见 `docs/oracle-free-harness-metrics.md:191`），内容 = §5.2 推导器的候选意图/边 + 机械理由（每条理由带字段级依据，例如 "card 332006 ×2, energy cost, burst 17033 → setup→burst"）。
- **控制臂**：`--strategy-form v1|v2`（新旗标；默认 v1 = 现状）。V1 臂必须与今日输出**逐字节同 prompt**（同 `prompts/*` 拼接路径，`cli/plan-prompts.ts:195-341`），以保证 A/B 可比。
- **回注**：意图级 lint findings（§6.3）走既有 draft/patch/final lint 回注通道与 `advisoryIssues`（author 侧避免双计：`docs/oracle-free-harness-metrics.md:279`）。

### 5.2 骨架推导器规格（新设计：`mesh-skeleton.ts`）

纯函数、零网络、无假阳性优先（与 `card-face-table.ts` / `fields-lint.ts` 同层同风格）。

```ts
// 新设计：src/runtime/plan-oneshot/mesh-skeleton.ts
export interface MeshSkeletonInput {
  deckCode: string
  opponent: { kind: "mirror" | "known_deck" | "unknown_deck"; deckCode?: string }
  gameVersion?: string
  table: CardFaceTable                       // card-face-table.ts:85-95
  deckCounts: ReadonlyMap<number, number>     // defId → 张数（牌表静态）
  characterDefIds: readonly number[]          // 三个出战角色
}
export interface MeshSkeletonIntent {
  id: string
  kind?: IntentKindV2
  entry_when: WhenConditionV1[]
  entry_priority: number
  horizon?: { min?: number; max?: number }
  /** 机械建议的局部规则（author 可改可删；全部字段取自闭词汇） */
  suggestedRules: Array<{ when: WhenConditionV1[]; then: ActionSpecV1; reason: string }>
  rationale: string                            // 进 prompt 的机械理由（含 defId 依据）
}
export interface MeshSkeletonOutput {
  intents: MeshSkeletonIntent[]
  edges: IntentEdgeV2[]
  notes: string[]                              // 未能推导的槽位（显式空白，别猜）
}
export function deriveMeshSkeleton(input: MeshSkeletonInput): MeshSkeletonOutput
```

- **输入事实来源**：`CardFaceTable`（`card-face-table.ts:85-95`：`get` / `skillsOf` / `skillOfType` / `baseDamageOf`；`CardFaceDef` 字段 `costs`/`damage`/`heal`/`dynamic`/`skillType`/`skillIds`：`:60-83`）+ 牌组构成 + 角色技能剖面。**注意**：仓库**没有一等的「角色定位（role）」概念**——最接近的是 `packages/gi-agent/src/knowledge/character-profiles/types.ts:143` 的 `roleClarityScore` 与 `RhythmProfile`/`ResourceProfile`（`:65-88`）、`CharacterSkillProfile`（`packages/gi-agent/src/knowledge/character-skill-profiles.ts:22-35`：`diceCost`/`hasSummon`/`hasSelfStatus`/`hasCombatStatus`/`openingPriority`）。→ 骨架推导器优先只用**卡面事实表 + 牌组计数**（硬数据），角色剖面仅用于 `openingPriority` 排序；role 的派生规则集列为开放问题（§9.2）。
- **允许推导的落点**（全部在白名单内）：`hand.hasCard.<defId>`、`self.active.energy`、`self.active.maxEnergy`、`opponent.active.aura`、`opponent.active.hp`、`self.active.hp`、`self.supports.count`、`self.summons.count`、`opp.threat.lethal`（`fields.ts:141-166`、`:321-323`、`:173-193`、`:416-418`）；`then` 只用 `action_case` + `skill_type`/`skill_def_id`/`card_def_id`/`card_tag`/`damage_min`/`kills`（`game-plan-v1.ts:79-108`）。
- **输出纪律**：`intents[].evidence = { source: "skeleton", confidence: <机械打分> }`；sidecar 落 `<out>.mesh-skeleton.json`（新设计）以便离线比较「建议 vs 采纳」。
- **不动 `kind` 的执行规则**：推导器给 `kind` 只作标注。

### 5.3 推导规则示例（≥3；此处给 5 条，全部机械可判）

| # | 机械前提 | 产出 |
|---|---|---|
| R1 **充能坡道 → setup→burst 边** | 出战角色存在 `skillType === "burst"` 的技能且 `CardFaceDef.energy` 有值（`card-face-table.ts:70`、`:80`）；牌组中某带 `CardFaceCost.element === "energy"` 的卡（`:48-52`）张数 ≥2 | `setup_<cardDefId>`（`entry_when=[hand.hasCard.<id> == true]`，`horizon.max=2`）→ `burst_<charDefId>`（`entry_when=[self.active.energy >= self.active.maxEnergy]`）；边 `condition=[self.active.energy >= self.active.maxEnergy]`，`priority=100` |
| R2 **附着 → 反应兑现** | 两个我方角色的技能主伤害类型构成反应对（`CardFaceDamage.type` `:54-58` + `skillIds` `:81-82`） | `convert_<auraElem>` 意图，`entry_when=[opponent.active.aura == "<element>"]`（aura 名取自 `fields.ts:123-134` 的枚举名，含 `cryo_dendro`），`horizon.max=2`；从 R1/R3 指向它的边 `condition=[opponent.active.aura == "<element>"]`，`priority=90` |
| R3 **铺场（summon/attachment ≥2）** | 牌组中 `kind ∈ {summon, attachment}` 的卡（`card-face-table.ts:38-46`）张数 ≥2 且我方支援位有空 | `setup_board` 意图（`entry_when=[self.supports.count <= 2]`、`interrupt_when=[opp.threat.lethal == true]`、`horizon.max=3`），`suggestedRules` 逐张给 `playCard + card_def_id` |
| R4 **斩杀线 → convert** | Σ（该角色可达技能 `baseDamageOf` `:93-94`，取最大字面量）≥ 对手出战 HP 阈值 | `convert_kill` 意图，`entry_when=[opponent.active.hp <= <computed>]`（**不含 min**、`horizon.max=2`）；这是 anchor `killMath` 的网状对应物（`cli/author-anchor-check.ts` 的机检口径同源） |
| R5 **survive 兜底** | 牌组存在字面治疗（`CardFaceDef.heal` `:76`）≥2 或护盾卡；且 `self.active.hp <= 4` 可被观测 | `survive` 意图（`entry_when=[self.active.hp <= 4]`、`interrupt_when=[opp.threat.lethal == false]`、`horizon.min=1`、`horizon.max=2`），`kind="survive"` |

`exit` kind：**不产生意图**（v2.0 不起执行作用）——明确写进 prompt，避免 author 造空壳（对照显式网 `exit` 惰性：`runtime/policy/plan-search.ts:115-167` 的 default 分支、schema `:239-242`）。

### 5.4 LLM 填充与自由新增的边界

- **必须**：填充/改写骨架意图的 `rules`（骨架给的是 `suggestedRules`，非强制）；给每条局部规则写 `reason`（进 trace/反思归因，`game-plan-v1.ts:117`）。
- **可以**：自由新增骨架未给的意图与边（`evidence.source = "author"`）；删掉任何骨架建议（采纳读数分列，不惩罚）。
- **不可以**：发明条件字段（白名单校验拒绝，`validate.ts:116-155`）；用意图做阶段切换（`phase` 已是既有机制 `game-plan-v1.ts:161-165`，意图的退出必须由 edge/verdict/horizon 决定）；写恒真边（校验期不拦，但 lint ③ 报死边，§6.3）。
- **可选来源（v2.0 不做）**：`evidence.source = "self_play_cluster"`（v26 `:303-306` 的第四源）留给后续从 self-play 挖掘意图的通道（D-8）。

---

## 6. 测量故事（mesh-stats，D-4）

### 6.1 指标定义表（新设计：`src/runtime/plan-oneshot/mesh-stats.ts`）

纯函数、无 IO，与 `chain-stats.ts` 同层同风格（`chain-stats.ts:259-364` 的静态侧 + `:415-435` 的 trace 聚合侧分工照搬）。

| 指标 | 定义 | 数据源 |
|---|---|---|
| `intents` / `edges` | 计划内意图数 / 声明边数 | 静态 |
| `entries[id]` | `intent.transition === "entry"` 且 `intent.id === id` 的 trace 条数 | trace（`§4.4`） |
| `activations[id]` | 进入该意图的总次数 = `entries[id]` + 边进入次数 | trace |
| `edgeFires[from→to]` | `transition === "edge"` 且 `from`/`to` 匹配的条数 | trace |
| `edgeFireRate[e]` | `edgeFires[e] / max(源意图内决策数, 1)`；源意图从未活跃 → `n/a`（**不报 0**，与 `conversion` 的 `n/a` 口径同法：`docs/oracle-free-harness-metrics.md:197`） | trace |
| `verdicts[id]` | `{success, fail, interrupt, maxActions}` 四计数 | trace |
| `intentActions[id]` | per-entry 动作数的 `min/median/max`（粘滞探测：不吃判定的意图会有长尾） | trace |
| `orphanIntents` | 无入边且无出边（且非唯一意图）的意图 | 静态 |
| `unreachableIntents` / `unreachableEdges` | 见 §6.2 | 静态 |
| `entryShadowedIntents` | 恒真 `entry_when` 被更高优先级恒真入口遮蔽（校验期 V4 已拦；此处兜历史产物） | 静态 |
| `intentWriterAvailability[id]` | 该意图**局部 writer 规则**的 thenMiss 三分（`availability` / `previewFiltered` / `constraint`） | trace（判据同 `chain-stats.ts:751`、`:763`） |
| `intentRuleCounts[id]` | 局部规则的 hits/thenMiss/availability/previewFiltered（`ruleRef = intent:<id>:global:<p>`） | trace |
| `zeroIntentPlans` | 产物「意图数 = 0」计数（**不是**「意图存在但从不活跃」） | 静态（产物树） |
| `meshSequenceRefs[id]` | 意图内 dilute 读数：局部规则的序列字段引用是否全在 anyOf 内 | 静态（判据同 `chain-stats.ts:351-354`） |
| `chain*` | 既有全部链读数**原样保留为子节**（`flagsSet`/`conversion`/`netContribution`/`inversePairs`/`deadEndFlags`/`orphanReads`/`dilutedReaders`） | `chain-stats.ts` |

### 6.2 机械可达性分析（**本设计最大的分析学收益**）

显式网的三条遍历里两条根本不看条件与优先级（`tree-validator.ts:282-287`、`plan-search.ts:101-105`），而隐式网**没有邻接结构可分析**——一条规则没有任何目的地（隐式抽取文件 §(b)）。V2 一旦把边声明出来，就能做**零假阳性优先的图论可达性**：

```text
E_eff := { i ∈ intents : entry_when(i) 非「恒真」}                      // 非恒真入口总是可能被仲裁到
       ∪ { i* : entry_when(i*) 恒真 且 entry_priority 最高 }             // 恒真族里只有最高优先级者是有效入口
R     := 从 E_eff 出发在图 (intents, next.edges) 上的可达闭包（不动点）
unreachableIntents := intents \ R
unreachableEdges   := { e : e.from ∈ unreachableIntents ∪ e.to ∈ unreachableIntents }
                    ∪ { e : ∃ e' ∈ next(e.from), e'.priority > e.priority, condition(e') == [] }   // 恒真遮蔽
entryShadowed      := { 恒真 entry_when 且非 E_eff 中的 i* }
unknown            := 其余（条件蕴含关系不判定）
```

- **只报两条机械规则**：① 恒真入口遮蔽 ② 恒真边遮蔽 + 图论不可达。**条件之间的蕴含/互斥不做**（代价高且会产生假阳性）——所有判定不了的边落 `unknown`，**禁止**在 prompt 里把它读作死边（与 fields-lint「warning 从不阻断」的哲学一致：`fields-lint.ts:51-52`）。
- 与 r8 的对应：r8 的链工具缺失项 D8 明确说 `everEvaluated = hits+thenMiss>0` 无法区分「when 恒假」与「被前序规则遮蔽」（`REPORT.md:227`）。**声明边 + 可达性正是这个缺失项的解法**：遮蔽成为静态可判定事实而不是运行时观测不到的猜测。

### 6.3 harness 计数器扩展（新设计）

- `counters` 增：`intents`（产物意图数）、`intentEdges`、`zeroIntentPlans`、`meshUnreachableEdges`、`meshOrphanIntents`；`issueHistogram` 增 `mesh` 桶（= `kind="mesh"` 的 lint 子集，与 `cardFace`/`repetition`/`sequence` 同法：`docs/oracle-free-harness-metrics.md:279`）。
- **字段级 lint（第 7 类 `"mesh"`）**，6 个子类：
  | | 子类 | 判据 | 建议文案方向 |
  |---|---|---|---|
  | ① | 孤立意图 | 无入边且无出边 | 「写了但接不上」 |
  | ② | 入口遮蔽 | 恒真入口被更高优先级恒真入口遮蔽（= V4，历史产物兜底） | 提示显式化优先级 |
  | ③ | 死边 | 被同源更高优先级恒真边遮蔽 | 「后路已被恒真边吞掉」 |
  | ④ | 不可达意图 | 可达性修正点（§6.2） | 给一条通往它的边 |
  | ⑤ | 空意图 | `rules=[]` 且无出边（纯壳） | 填规则或删意图 |
  | ⑥ | 意图内稀释 | 局部规则的序列字段引用全落 anyOf | 与链级 ③ 同口径（`fields-lint.ts:315-321`） |
- **`counters.zeroIntentPlans` 必须修 D1（工程前置）**：r8 已确证 `zeroChainPlans` 在 patch 兜底写入文件前冻结（`cli/agent-loop.ts:723` 的 `finish()` 在 draft 上调用；兜底合成在 `cli/run-plan-reflect.ts:1482-1508` 且从不重算计数器），sidecar 与真值可脱节（`REPORT.md:220`、`REPORT.md:226`）。mesh 计数器走同一 `finish()` 路径 ⇒ **不先修这一条，mesh 读数同样不可信**。建议：探针移到兜底之后，或分列 `zeroIntentPlans` / `intentProbeSkipped`（新设计，参照 r8 建议第 2 条 `REPORT.md:258`）。
- **一等采用读数（回应 r8 建议第 1 条 `REPORT.md:257`）**：单列 `authorAttemptedMesh` = 本轮 author **是否产出 ≥1 个意图且 ≥1 条边**（与 `zeroIntentPlans`（产物有没有）分开读，口径分工照抄 `sequence` vs `zeroChainPlans` 的说明：`docs/oracle-free-harness-metrics.md:281`）。同时落 `<out>.mesh-skeleton.json`，可离线算**骨架建议 → 采纳率**。

### 6.4 失败模式目录的网状推广

r8 §2.4 的 ①–⑥（链失败目录）逐条映射；`+1` = r8 §10.3 的**生成侧「从未尝试」**（`REPORT.md:252`），`+2` = 只有声明边才可判的可达性类别（链栈无邻接结构，无法对应）：

| # | 链判据（r8 `REPORT.md:83`） | 网状对应判据 | 读数 |
|---|---|---|---|
| ① | `deadEndFlags>0` 或 writers>0 ∧ readers=0 | 孤立意图（无入边**且**无出边；单向缺失不算——无出边的终局意图是合法的） | `meshOrphanIntents` |
| ② | `dilutedReaders>0` / `everEvaluated=false` 读者 | 意图内稀释；或意图有局部规则但从未成为候选 | `meshSequenceRefs` + `intents[id]` 的 `thenMiss` |
| ③ | 该代写侧 hits=0 而结构仍在 | 意图被进入但局部规则全 miss（三分） | `intentRuleCounts` + `intentWriterAvailability` |
| ④ | 写侧重复置位而读侧无效果（`flagsSet ≪ when 满足数` / `conversion>1`） | 意图反复进入但**出边从未 fire**（`edgeFireRate == 0`） | `activations` vs `edgeFires` |
| ⑤ | `inversePairs>0`（正反读对架空链） | 同一 `(from,to)` 存在两条条件互斥的边、低优先级者被架空（**启发式，warning**） | `edges` 对检测 |
| ⑥ | 从不写链（`zeroChainPlan`） | `zeroIntentPlans`（产物无意图） | 静态 |
| **+1** | —（r8 的新增判定：3/4 连尝试都没有） | **从未产出任何意图/边**（生成侧） | `authorAttemptedMesh` |
| **+2** | —（链无邻接结构，不可判） | **不可达意图/死边**（只有声明边才可判，§6.2） | `unreachableIntents` / `unreachableEdges` |

---

## 7. reflect 故事（D-5）

### 7.1 证据段格式（`# Flag chains` 泛化为 `# Intent mesh`）

- **段名与位置**：`# Intent mesh`，紧跟 `# Repetition stats`（压缩控制臂 `--compression-prompt off` 时紧随 `# Card-face checks`），与 `# Flag chains` 同通道：纯机械、不跑 CLI 子进程、不占模块预算、不改判据（装载与渲染同源，参照 `cli/flag-chains-section.ts:24-28`、`:71-90` 与 `docs/oracle-free-harness-metrics.md:189-202`）。
- **保留**：旗标链行**逐字段不变**（writers/readers/flagsSet/conversion/netContribution/everEvaluated/`(INVERSE)`/`(diluted)`，portfolio 的 `layers`/`cross-layer`），作为子节 `chains:`。
- **新增**（逐意图一行、逐边一行；示例）：
  ```text
  intent setup_332006 kind=setup entry=100 — entries 14 — actions 0/1/2 — verdicts s3/f1/i2/cap4 — rules [intent:setup_332006:global:10 hits12/thenMiss9(av9,pf0,c0), …]
  intent burst_17033  kind=burst entry=90  — entries 9  — actions 0/0/1 — verdicts s7/f0/i1/cap0 — rules [intent:burst_17033:global:5 hits7/thenMiss2(av2,pf0,c0)]
  edge setup_332006 -> burst_17033 [prio 100] — fires 8 — fireRate 0.57
  edge setup_332006 -> convert_kill  [prio  90] — fires 0 — fireRate 0.00 — shadowed(by setup_332006 -> burst_17033 @100)
  unreachable intents [pivot_b] — unreachable edges [] — orphan intents []
  ```
- **零态**：无意图 → 一行 `no intent layer in this plan (zeroIntentPlans) — the tree declares no intents/edges`（与 `ZERO_CHAIN_LINE` 同法：`flag-chains-section.ts:52`、`:159`）。
- **降级**：装载失败 → 一行 `intent mesh unavailable for this run directory — <原因> (mechanical mesh readouts skipped; reflection continues without them)`，不阻断（同 `:35-36`、`:155-157`）。

### 7.2 patch op 新目标（新设计，扩展 `plan-patch.ts`）

现有 op 集为 `revise | remove | add | set_fallback`（`plan-patch.ts:72-96`），目标键是 `ruleRef`（`global:`/`phase:`/`opening:0`，portfolio 带层前缀；链级 `chain:turn|game:<name>` 仅作 verdict 注释目标）。V2 增量：

| op | 键 | 含义 |
|---|---|---|
| `revise_intent` | `intentRef: <intentId>` | 整段替换 `entry_when` / `entry_priority` / `horizon` / `success_when` / `fail_when` / `interrupt_when` / `kind`（给谁换谁，其余保持——同 `revise` 的「不做部分应用」纪律：`plan-patch.ts:29`） |
| `add_intent` | `position: "start"\|"end"\|{afterIntentRef}` | 追加新意图（`priority` 不参与定位——意图顺序不影响执行，§3.2；`entry_priority` 由 op 显式给出） |
| `remove_intent` | `intentRef` | 删除意图**及其全部出边**（并且必须同时给出对入边的处理：无入边处理 ⇒ 拒收，避免造出悬空 `to`） |
| `revise_edge` | `from: <intentId>` + `edge: {to, priority}` | 改边的 `condition` / `priority` / `to`（改 `to` 需保持闭合性） |
| 既有 `revise`/`remove`/`add` | `ruleRef` 扩展 `intent:<id>:global:<p>` | 目标为意图局部规则；`add` 的 `scope` 在意图内等价于单作用域，`position` 引用同受层内一致性检查 |
| 既有 `set_fallback` | 不变 | 意图层不参与 fallback 归属（§4.6） |

守卫沿用：op 数上限、ruleRef 合法集合、per-op 静态回放核验与断言（`plan-patch.ts:381-441` 与 `:450-659` 的层解析/合并路径、`plan-replay.ts` 的 `verifyPatchAssertions`）。**新守卫**：① `intentRef` 必须存在于当前工作树；② `remove_intent` 必须无残留入边引用；③ 合并后重跑 §3.4 校验（尤其 V2 闭合性 / V3 / V5）——这三条与 `add.scope` 必须已存在的既有守卫（`plan-patch.ts:487-490`）同精神。

### 7.3 `falsifiableClaim` 在意图/边粒度的形态

| 粒度 | claim 形态（字符串，机械可判） | 判据来源 |
|---|---|---|
| 意图 | `intent:<id> entries >= 1`；`intent:<id> verdicts.fail == 0`；`intent:<id> actions.median <= 2` | trace（`§4.4`） |
| 边 | `edge:<from>-><to> fires >= 1`；`edge:<from>-><to>@<p> fireRate > 0` | trace |
| 结构 | `unreachableEdges == 0`；`orphanIntents == 0` | mesh-stats 静态 |
| 采用 | `authorAttemptedMesh == true`（本代是否尝试） | harness counters |

**与 r8 §9.6 的关系（必须写明）**：r8 现状是 39/54 条 op 的静态回放断言 `no-target`、`fallbackRate 0→0`，即 engine-only 臂的断言整体空转（`REPORT.md:240`、`REPORT.md:144`）。上表刻意让 mesh 的 claim 落在 **trace 计数**（引擎侧可观测）而非 preview 数值（数值修订类断言在 engine-only 臂结构性失效，`plan-patch.ts` 的 `damage_min`/`kills` 断言属该族）。**这是设计意图，不是已验证结论**——P3 的验收必须实测 claim 匹配率（§8）。

---

## 8. 分期与验收（D-7）

| 期 | 产出物 | 验收标准 | 风险 |
|---|---|---|---|
| **P0** schema + 校验 + 合成 mesh-stats | `game-plan-v2.ts`（§3.1 类型 + `IntentKindV2`）；`validate.ts` 扩 V1–V11（§3.4）；`mesh-stats.ts` 静态侧 + trace 侧纯函数（§6.1）；<br>（新设计）`GamePlanV2` 的 `planId` 内容寻址纳入 `intents` | ① V1 计划校验结果与 `planId` **逐字节不变**（回归）；② V1–V11 每条各有 1 正 1 负单测；③ 合成 mesh 上 `unreachableEdges`/`entryShadowed`/`orphanIntents` 三读数与手算一致；④ 无网络、无引擎（纯函数单测） | 校验过严会把 author 卡死（尤其 V4/V7）：V7 定 warning、其余 hard 但文案必须给出修法 |
| **P1** PlanPlayerIO 意图运行时 + trace + replay | §4.1 状态；§4.2 A–E 步骤；§4.4 trace 两键；`plan-replay.ts` 同一状态机（§4.5 要点 3）；`rule-key.ts` 的 `intent:<id>:global:<p>` 扩展 | ① `intents=[]` 的 V2 树与 V1 树在 N 个 replay 语料上**逐步等价**（trace 逐字节 diff = 0）；② 合成 mesh 在 ≥2 个 seed 集合上 replay 稳定（同 trace）；③ never-throw fuzz：随机注入异常不改引擎行为（对照 `plan-player-io.ts:435-439`）；④ 侧写 portfolio 双树各自指针互不串扰 | replay 状态面分叉（§9.1 风险 3）；turn 边界复位行为写错会在长局暴露 |
| **P2** author prompt V2 + 骨架推导器 | `mesh-skeleton.ts`（§5.2）+ 5 条推导规则（§5.3）；`prompts/mesh-authoring.md` + `plan-schema-spec.md` V2 段；`--strategy-form v1\|v2`；`<out>.mesh-skeleton.json`；harness `authorAttemptedMesh`/`zeroIntentPlans` | ① 推导器在 r8 的 4 副牌（d0/d2 × 2 seed 线）上各产出 ≥3 候选意图、≥1 条边，且全部字段过 V9/V10；② 4 副牌各跑 1 次 author（v2 臂）+ 1 次 v1 对照，**「是否产出意图」为一等读数**；③ V1 臂 prompt 与今日逐字节同 | **头号风险：新形态采用率未证**（r8 已证「能写 ≠ 会写」，`REPORT.md:252`）；骨架误报会把 author 推向形式化空壳（§6.3 ⑤ + 采纳读数分列缓解） |
| **P3** reflect 证据 + patch 目标 | `# Intent mesh` 段（§7.1，渲染器由 `flag-chains-section.ts` 泛化）；`plan-patch.ts` 新 op（§7.2）；falsifiableClaim 形态（§7.3）；fields-lint 第 7 类 `"mesh"` | ① 合成 mesh 的注入段逐字段与 `plan:mesh-stats`（新 CLI，建议 `plan:chain-stats` 同形态）一致；② 每个新 op 有合并/拒收/回放核验三态测试；③ **claim 匹配率实测**（target：intent/edge 类 claim 的 `no-target` 比例显著低于 r8 的 39/54，`REPORT.md:240`）；④ 降级路径（装载失败）不阻断 reflect | claim 判据若仍落 preview 数值则复现 r8 空转；段长膨胀（逐意图 + 逐边两行制，需行数观察） |
| **P4** A/B 锦标赛（复用 r8 协议） | 4 线 × 3 代 × v1/v2 两臂；种子方案、fbfix（`fallback.policy` 钉 `conservative`）、chain/mesh-stats、M3 裸贪心锚逐项复用 r8（`REPORT.md:22`、`REPORT.md:25`、`REPORT.md:182-198`）；报告头声明 n=16/批只作方向性（`REPORT.md:237`） | **headline 四读数**：① 意图采用率（`authorAttemptedMesh` 逐代）；② 边触发率 `edgeFireRate`；③ 不可达边率 `unreachableEdges`；④ M3 贪心锚胜率（与 v1 臂同口径对照，逐卡组复原路径，不用池化序列：`REPORT.md:198`）；<br>停止条件：任一臂出现 coverage/fallback 显著劣化（沿用 `plan:ablate --coverage-tol` 闸）即回退 | 树级方差 ±18.8pp（`REPORT.md:238`）：单批 1–3 局差不可读；若要做强度断言须 ≥4 author seed（r8 建议第 4 条，`REPORT.md:260`） |

**实现顺序的硬依赖**：P0（校验）→ P1（运行时）→ P2/P3 可并行 → P4 依赖全部；`zeroIntentPlans` 的 D1 修复（§6.3）**属于 P0 的一部分**（否则 P2 起的读数不可信）。

**明确超出 scope（D-8，决定记录）**：① **不复活** MCP 的 `FragmentResolver` 运行时（含 `ActiveCombatWindowState` 的运行接入与 `TurnDigestBuilder` 的 `active_combat_window` 产出）；② 不复活 combat-windows 语料生产线（不生成新窗口、不重建 `runtime-plans/` 或 `output/combat-windows/`）；③ 不做 gi-ml 概念发现集成（`combat_window_plan → MlConceptHypothesis` 的链路不进 V2）；④ **不做 learned edge policy**（边求值恒为机械优先级，无学习器、无 LLM 选择）；⑤（推论）`evidence.source = "self_play_cluster"` / `"combat_window"` 只作为 schema 预留值存在，v2.0 不实现其产出通道。

---

## 9. 风险与开放问题

### 9.1 风险

1. **头号风险：新起草形式的采用率未证**。r8 已证明「形式可写 + 设施可见 + 证据段已注入」并不足以让模型使用设施（3/4 线连尝试都没有，`REPORT.md:252`）。缓解三层：① 机械骨架推导器（把「造意图」从自由创作降为「填槽 + 删改」，直接打 r8 建议第 1 条）；② 「是否产出意图」一等读数（`authorAttemptedMesh`，与产物读数分列）；③ V1 形态保为对照臂（`--strategy-form v1`），若 v2 采用率仍 ≈0 则本设计的形态假设被否证，而不是被含糊归因。
2. **局部优先遮蔽全局**：`local-first` 是刻意的决策（D-2），但活跃意图的局部规则会整体压过全局链，可能推高兜底率 —— r8 §4 的 d0s1 已是兜底 27–34% 的离群线（`REPORT.md:114-121`）。缓解：P4 沿用 coverage/fallback 闸；mesh-stats 单列「活跃意图覆盖的决策占比」。
3. **replay/oracle 状态面分叉**：意图状态若不与 `plan-replay.ts` 同源，patch 断言与 `plan:eval` 归因会被静默架空（r8 §9.6 已显示断言本就脆弱：`REPORT.md:240`）。缓解：像 `rule-chain.ts:70-92` 那样把链/状态机做成**唯一构造点**，由运行时与 replay 共用；P1 验收 ① 用逐字节 trace diff 兜。
4. **可达性分析的判别力边界**：只做「恒真遮蔽 + 图论可达」两条机械规则，其余落 `unknown`。若 prompt 把 `unknown` 当死边读，会误导 author 删掉真实路径。缓解：渲染层禁止把 `unknown` 渲染成死边；lint 只报可判定项。
5. **骨架误报导致形式化空壳**：机械推导可能造出「有入口、无规则、无出边」的壳意图，白占 prompt 预算并让读数虚高。缓解：P2 验收要求骨架意图至少带 `suggestedRules` 或出边；lint ⑤（空意图）；采纳率与建议数分列。
6. **计数缺陷同源传染**：`zeroChainPlans` 的 patch 兜底前冻结（`cli/agent-loop.ts:723` + `cli/run-plan-reflect.ts:1482-1508`，r8 §8 D1）会同样影响 mesh 计数器。缓解：P0 内修复或分列。
7. **每卡组 2 seed 的方差**：r8 跨 seed 相对胜负 ±18.8pp（`REPORT.md:238`）。缓解：P4 报告头声明方向性；强度断言需 ≥4 seed。
8. **术语与命名冲突**：`window`（三义）、`phase`（V1 既有机制）、`layer`（portfolio）、`plan-v2`（`tactic-mcp/plan-tactic-search-v2.md`，同名不同物）都会被新人误读。缓解：§2.2 术语表 + 代码层 `intent:` 前缀固定 + 文档层禁用 "window" 指代 V2。

### 9.2 开放问题（两份抽取文件未覆盖，需要决策或实测，**不在此处猜答案**）

1. **派生字段能否作为边/入口条件**：`opp.threat.*`（`maxDamage`/`lethal`/`burstReady`/`burstP`/`maxDamageAfterSwitch`/`lethalP`）在 `fields.ts:151-153` 被注为「上界/概率派生量，不是精确值」。抽取文件未给出它们的稳定性判据 → 由边条件决定的转移若依赖派生量，行为可能随推导实现变动。**待决**：允许但标注 `derived`（并在 mesh-stats 单列 derived-edge 读数），或边条件限「地面真值」字段。
2. **意图内是否需要 phase 子层**：v2.0 明确「意图内单作用域、无 phase」；但 phase 的机制（层内前缀 + `rule-chain.ts:54-60` 的首个 when 全真选择）与意图的「局部优先」是两个不同机制，二者叠加时的正确行为抽取文件未覆盖。**待决**：留到 P2 之后，用 r8 语料里 phase 的实际用法（d2s2 三代 3 个 phase：`REPORT.md:107`）评估是否真需要。
3. **每意图计数器：per-entry vs 累计**：本文取 per-entry（对齐 `actions_taken` 激活置 0：`FragmentResolver.ts:364`），但显式网的运行时**根本不可达**，无法从代码验证 re-entry 时是否重置。**待决**：P1 用合成 mesh 做对照实验（两种口径的 trace 差异），选出更可解释者后再进 P0 校验（`horizon` 文案需与口径一致）。
4. **「角色定位」没有一等概念**：仓库只有 `roleClarityScore`（`knowledge/character-profiles/types.ts:143`）、`RhythmProfile`/`ResourceProfile`（`:65-88`）与 `CharacterSkillProfile`（`character-skill-profiles.ts:22-35`）。骨架推导器若要用 role 做意图命名与优先级，必须先定义派生规则集。**待决**：先用卡面事实 + 牌组计数（本文 §5.3 的五条规则不依赖 role），role 派生作为独立小任务。
5. **`plan:batch` / batch-runner 的归档面**：抽取文件未覆盖 `batch-runner.ts` 与 run 目录归档对 `intents` 的处理（是否需要新 sidecar、`plan.sideN.json` 是否原样带意图）。**待决**：P1 开始时实测清单（只读排查）。
6. **`horizon.min` 的历史含义残留**：旧栈同名概念有两种含义（闸 vs 预算：`FragmentResolver.ts:332` vs `macro-plan.ts:217`）。若 author 的历史习惯是预算含义，prompt 需要显式纠偏 —— 这属于 prompt 治理，无代码证据，**列入 P2 的 prompt 评审项**。

---

## 10. 旧栈处置决定（冻结 + 标注，不删）

| 资产 | 位置 | 处置 | 理由 |
|---|---|---|---|
| MCP 运行时遍历 | `packages/mcp/src/scoring/FragmentResolver.ts:287-463`（+ `:677-1237` 的 Path 2 分支） | **冻结 + 文档标注**（代码不动、不删） | ① 它是**唯一的**「优先级降序求值 + 状态对象 + 三分终止」参考实现，P1 的状态机行为逐条对照它（§4.2 A/B、§4.3）；② 删除牵动 `mcp/src/mcp/StandaloneMcpToolHandler.ts:1273`、tactic-mcp schema 与 standalone 文档（`standalone/open-code-observer-prompt.md:48,103`），回归面大且无测试保护（`packages/mcp/package.json` 无 test script） |
| `ActiveCombatWindowState` 等类型 | `packages/mcp/src/scoring/types.ts:286-310`、`:92-99` | **冻结**；**概念被 V2 打捞**（§4.1） | 打捞概念而弃代码：状态对象是显式网最有价值的部分（隐式抽取文件 §(a) 第 3 条） |
| 四套条件 DSL | `FragmentResolver.ts:249-285`、`:468-548`、`learning/combat-windows/tree-validator.ts:182-231`、`plan-search.ts`（不求值） | **冻结 + 标注 legacy**；**不迁移** | V2 只用 plan-oneshot 词汇（§3.2）。是否需要从旧 DSL 机械映射条件进 V2：本设计**不做**（无运行语料，映射等于凭空翻译）；若将来要重开窗口语料，再单独立项 |
| tactic-mcp 契约与 schema | `packages/tactic-mcp/schemas/decision-shard-v1.schema.json`、`src/contracts/shard.ts:18-92`、`src/builders/build-default-shard.ts:13,76` | **冻结 + 标注**「legacy contract；无运行时消费者」 | 契约本身自洽（`additionalProperties:false`、required 齐全），但平面 `candidate_policies` 强制、图为可选叠加（`schema:55-57`、`:155`）⇒ 图永远只是 overlay。保留作为 schema 设计对照 |
| combat-windows 生产线 | `packages/gi-agent/src/learning/combat-windows/**`（11 个 CLI + extractor/analyzer/validator/aligner/importer/library 全套） | **冻结 + 标注**「已停用生产线：无语料、上游 digest 通道缺失」；**不删** | ① 无语料（`runtime-plans/` 与 `output/combat-windows/` 不存在，抽取文件 A4.1），输入通道在 MCP 侧从未被填充（`TurnDigestBuilder` 不产 `active_combat_window`）；② 其 fingerprint/canonical-key 机制（`replay-alignment.ts:340-399` 的 19 字段 key）是仓库里唯一的跨局稳定身份，若未来重开「离线语料 → intent 挖掘」（v26 `evidence.source` 的 `combat_window` 分支），这是现成资产；③ 删掉 32 文件+11 CLI 的收益低于保留对照的收益（`AGENTS.md` 的历史包袱条目本就要求按子职责拆分，而不是删除） |
| gi-ml 概念发现消费者 | `packages/gi-ml/src/concept-discovery/combat-window.ts`、`combo-window.ts` | **冻结 + 标注**「上游不再产出 `analysis.combat_window_plan`」 | 它把 `combat_window_plan` 转成 draft 概念（`:38,119,134,180,200,276-283`）；上游停产后它只会空转。D-8 明确不进 gi-ml 概念发现集成 |
| `RuntimeWindowLine` | `docs/v26-ai-architecture-recommendations.md:279-292`、`:295-299` | **文档层北极星，不落代码** | 保留其「四动词（enter/advance/break/cash）+ evidence.source 四源」作为 V2 的行为参照与本设计的术语锚（§2.2）；v26:449 的「统一映射为 `RuntimeWindowLine`」在本设计里**再定界**为「映射为 GamePlanV2 的 intent」（§1.4） |
| `# Flag chains` 段 | `cli/flag-chains-section.ts` | **泛化，不删** | 泛化为 `# Intent mesh`（§7.1），旗标链读数作为子节逐字段保留 |

**为什么是冻结而不是删除（四条通用理由）**：① 对照物价值（新状态机的每一条行为都能在旧代码里找到出处，便于逐行审查）；② 删除面大且无测试保护（`mcp` 无 test script、`gi-agent` 侧生产线无数据）；③ 未来重启「离线语料 → 意图挖掘」需要旧栈的指纹/对齐机制；④ 仓库**没有** TODO/FIXME/deprecated 标记习惯（抽取文件 A4.11），因此「标注」必须落在**文档层可见处**：`packages/gi-agent/docs/INDEX.md` 与 `packages/gi-agent/AGENTS.md` 各加一行状态说明（本文件即标注的第一落点，实现期补 INDEX/AGENTS 行）。
