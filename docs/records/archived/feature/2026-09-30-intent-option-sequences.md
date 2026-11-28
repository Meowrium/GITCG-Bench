# Agent Note: 提案：intent option / 宏动作序列（GamePlanV2 intent 层的表达力扩展，路线 B）

Status: archived —— 封印（原 implemented，按复核 G3 降级，正文冻结）；已落地；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> 日期：2026-09-30。状态：**设计提案**（待评审；本文只写文档，未改任何代码、未跑任何构建/测试）。
> 定位：**纯表达力扩展**——把「回合内多步规划」写进计划，不引入模拟、不引入搜索、不引入新引擎调用。
> **2026-09-30 评审修订批（7 处）**：D 步 checkpoint 求值行为收紧（§4.2）/ opening 决策点边界声明（§4.6 新增）/ `after_exhausted:"restart"` 开放问题（§8.5#9）/ 回放排除脚本键升级为 P1 验收⑤（§5.4、§9）/ 步数口径统一 hard>8·warn>4（§6.3、§8.2）/ v2 门控面声明（§6.2）/ reflect 恒 v1 摩擦与 rule-economy 反条款（§6.3、§8.5#10）。
> 关联：
> - [lookahead-planning-literature.md](../../../../packages/gitcg-theory/paper-scout/analysis/lookahead-planning-literature.md)（2026-09-30，前瞻规划文献调研；本文是其「适用性总结 2」中**表示层**那一半的实现设计，文献坐标全部复用该文，不重复检索）
> - [oracle-free-harness-metrics.md](../../../../packages/gi-agent/docs/oracle-free-harness-metrics.md)（产物 schema 与**计数口径纪律**的参照；本文 §5 全部按该文口径书写）
> - [2026-09-15-strategy-mesh-unification.md](../architecture/2026-09-15-strategy-mesh-unification.md)（GamePlanV2 intent 层的设计定稿；本文是其**增量扩展提案**，编号规则沿用其 §3.4 的 #N 体系）
> - [archive/v25-mcts-long-horizon.md](../../archived/architecture/2026-05-14-v25-mcts-long-horizon.md)：方案 A「回合级 Macro-Action」的内部前作与它的刚性批判（§32-40），本文 §8 必须正面回答
> - `prompts/anchor-system.md` 的 `comboLines`（§32-38）：P3 的编译源
>
> **本文档的写作纪律**：对现行机制的每一条断言都给出代码/文档坐标（`文件:行`）；不确定的一律显式标注 **待验证**，不编造字段名；所有 schema 增量一律**只增、可选、旧产物逐字节兼容**。

---

## 1. 动机与问题陈述

### 1.1 表达力不足：政策函数能写"条件→动作"，写不出"先 A 后 B 再 C，中途这样就让路"

现行 GamePlanV1/V2 的执行模型是一句话：

> `plan-schema-spec.md:3` —— "rules are a **policy, not a script**: at every decision point the engine first checks the `when` of each phase …, then scans rules in ascending `priority`; the first rule whose `when` is fully true **and** whose `then` matches a legal action takes effect."

这是一个**逐决策点的单点反应式匹配**（`plan-player-io.ts:809-865`：按组合链顺序逐条 `evaluateWhenAll(rule.when, ctx)`，第一条条件全真且 `candidateMatchesSpec` 有匹配的规则胜出）。它天然擅长"局面 → 动作"，但**没有任何一等设施表达"跨决策点的有序动作序列"**：

- 想做"先打 A 卡，再用 B 技能，骰子不够就用 C 调和，然后宣告结束"，作者只能把它拆成 N 条各自独立的规则，靠**优先级排序 + 旗标**把顺序"暗示"出来；
- 顺序不是被**执行**的，而是被**碰巧**的：只要有一条全局通用规则（比如"低优先级兜底攻击"）排在前面，整条链的第二步就永远不会被求值（`sequence-fields.md:36` 明确描述了这个失效模式："the generic rule fires first at every decision point and the chain is never even evaluated (`hits + thenMiss == 0`)"）；
- 序列里**没有步的身份**：旗标只记录"某条规则曾被选中"（`game-plan-v1.ts:186-193` 的 `sets`/`setsTurn` + `plan-player-io.ts:832` 的 `applyRuleFlags`），不记录"第几步走到了哪里"，因此"上一步是否真的落地"无法在链上强校验，也无法表达"跳过这一步、继续下一步"。

### 1.2 仓库内的实测证据（本节的读数全部来自仓库内文档，不引用外部数据）

| 读数 | 出处 | 含义 |
|---|---|---|
| r8 生成侧结论："链设施写得出、看得见、修得准，但 **3/4 线连尝试都没有**" | `oracle-free-harness-metrics.md:313`（§5.7c 转述 `output/seq-tournament-r8-20260915/REPORT.md` §10.3；**该原始报告目录现已不在 `output/` 下**，本文只引用 metrics 文档的在库转述） | 不是"写不对"，是**根本没写**：现有设施的表达成本/心智负担让模型放弃了多步线 |
| 序列设施的总口径："链级净贡献读数只在离线工具里、反思环路的模型看不到"（→ 后由 `# Flag chains` / `# Intent mesh` 段补上，`oracle-free-harness-metrics.md:293-309, 322-333`） | 同上 | 现有"链"是一串**松散链接**（写侧规则 + 读侧规则），需要一整套离线聚合工具才能看懂它到底有没有兑现 |
| 旗标链的三条写作纪律本身就是在给"没有步身份"打补丁：每个 flag 必须有下游读者（`sequence-fields.md:33`）、payoff 必须是合取不能落在 `anyOf` 里（`:35`）、payoff 必须排在通用规则之前（`:36`） | `prompts/sequence-fields.md` | **三条全部是"用排序与否定去模拟顺序"的补丁**，每条都有一个已知的静默失效模式 |
| 慢动作会立刻交出行棋权，所以 `setsTurn` 的旗标在 payoff 处已被清空 ⇒ 跨窗口的铺垫必须改用对局作用域的 `sets` | `sequence-fields.md:32`；复位点 = `plan-player-io.ts` 的 `roundNumber:currentTurn` 键变化处（`oracle-free-harness-metrics.md:105`） | 这是当前"顺序"最脆的地方：**同一条链在一个回合窗口内和跨窗口时必须用两套不同的机制** |
| fallback 不是中性的"没有意见"，而是一次半个回合的损失（实测 28/28、25/25 的 fallback 点都是 declareEnd，整轮作废 49 / 24 枚骰） | `plan-schema-spec.md:36`；`plan-player-io.ts:891-938` | 序列的第二步若因为规则被挤掉而落空，代价不是"没做"，而是**提前结束回合** |

**结论（问题陈述）**：短板不是"条件写不出来"，而是**"动作之间的先后、分支与中止没有一等表示"**。当前所有多步表达都必须先翻译成"旗标 + 优先级排序"，而这两个维度都会与**全局 first-match 顺序**耦合——这就是"无回合内多步规划"的结构性成因。

### 1.3 文献锚点（坐标为 `lookahead-planning-literature.md:37-54` 的同一批条目）

| 文献 | 坐标 | 与本方案的关系 |
|---|---|---|
| Sutton, Precup & Singh, *Between MDPs and semi-MDPs*（options framework） | *Artificial Intelligence* 112:181-211, 1999（非 arXiv；`lookahead-planning-literature.md:54`） | **理论原点**：option = 内部策略 + 终止条件。本方案的 `script` 就是"内部策略 = 步骤数组（`then` 候选匹配）"、"终止条件 = `checkpoint` + `on_step_miss` / `on_checkpoint_fail`"的**声明式、不可学习**版本 |
| Hierarchical MCTS with macro-actions | arXiv:1807.09530（`lookahead-planning-literature.md:52`） | 宏动作树展开的直接依据；本文**只用它的"宏动作"表示层**，不用它的搜索（见 §7） |
| Q-chunking / RL with Action Chunking | arXiv:2507.07969（`:46`） | 把 chunk 当动作做 TD 学习——说明"序列作为一等动作"在价值传播上的收益；本方案对应"整条 script 作为一条可读的链" |
| ACT（Action Chunking with Transformers） | arXiv:2304.13705（`:47`） | 一次预测动作块；本方案对应作者**一次写完整条 script**（而非逐决策点临场拼） |
| Bidirectional Decoding | arXiv:2408.17355（`:48`） | 直指 chunk 的**中途不可纠偏**问题 —— 这是 `on_checkpoint_fail` / `on_step_miss` / `checkpoint` 三个设计的动机 |
| Temporal Action Selection for Action Chunking | arXiv:2511.04421（`:49`） | chunk 边界处重选；对应本方案的"序列耗尽/中止后回到 intent 局部规则链" |
| 文献调研自身的结论第 5 条：先测「无搜索强打分」上限，前瞻当消融项 | `lookahead-planning-literature.md:175` | 支持把路线 B 作为**独立于路线 A 的单变量**先落地 |

**边界声明（重要）**：以上文献都指向"表示层"这一半；本方案**不**采用它们中的任何学习/搜索成分。本方案的 `script` 是**作者写死的、确定性的、逐决策点求值的**声明式序列——与 options framework 里"内部策略可学习"的部分无关，只借它的**含义结构**（initiation + internal policy + termination）。

### 1.4 两个方案的边界（路线 A vs 路线 B）

- **路线 A（门控搜索）**：引入模拟——`src/runtime/search/bounded-searcher.ts`（beam search，默认 `maxFastActionDepth 3` / `feasibilityFloor 0.01` / `maxOpponentDepth 2` / `maxDepth ≥ 5` 才跨回合，`:35-42`）与 `src/mcts/`（引擎精确 ISMCTS + determinization + `action-grouping.ts` 的运行时动作族分桶）。文献坐标 `lookahead-planning-literature.md:185-186`。
- **路线 B（本文）**：**零模拟、零新引擎调用**。它不回答"哪条线更好"，只让作者能**把已经想清楚的那条线写下来并被执行**。

两条路线的关系详见 §7；本文余下部分只谈 B。

---

## 2. 现状盘点（字段级）

### 2.1 intent 层能做什么

`PlanIntentV2` 的完整键面（`game-plan-v2.ts:67-101`；提示词面 `mesh-v2-spec.md:6-20`）：

| 键 | 行号 | 作用 | 未覆盖的能力 |
|---|---|---|---|
| `id` | `game-plan-v2.ts:69` | 全局唯一，`^[A-Za-z0-9_-]+$` 禁 `:`（`mesh-v2-spec.md:24`，校验 #1，`validate.ts:1010-1012`） | — |
| `kind` / `label` | `:71-73` | 纯元数据，不进入执行/打分（`mesh-v2-spec.md:31`） | — |
| `entry_when` / `entry_priority` | `:75-77` | 多入口仲裁：无活跃意图时按 `entry_priority` 降序取首个 `entry_when` 全真者（`intent-machine.ts:189-201`）；**进入后不再复查**（`mesh-v2-spec.md:25`） | 入口后只能靠边/判定离开 |
| `rules` | `:79` | 局部规则链，schema 与全局 `rules` **完全相同**（含 `sets`/`setsTurn`）；活跃时**整体前置**到该层 floor 链之前（local-first，`rule-chain.ts:104-118`；`mesh-v2-spec.md:29`） | **仍是逐决策点 first-match**：链内部没有步身份、没有顺序保证 |
| `next` | `:81` | 声明边：每次**动作被消费后**按 `priority` 降序取首个条件全真者（`intent-machine.ts:177-187`）；无匹配 = 停留（`:186`） | 边是**意图级**转移，不能表达"意图内部走第二条支路然后合流" |
| `success_when` / `fail_when` / `interrupt_when` | `:83-85` | any-hold（`.some`，空数组 = false，`intent-machine.ts:37-38`）；求值顺序 `horizon.max` → `interrupt` → `success` → `fail`（`intent-machine.ts:149-175`，逐字对齐显式网参考实现） | **只有意图级**退出；没有"跳过这一步"的粒度 |
| `horizon` | `:87` | **闸**不是预算：`min` 只闸 success/fail，`max` 是硬顶（`mesh-v2-spec.md:28`）；计数 = per-entry（进入清零，每次实际消费动作 +1，`intent-machine.ts:213-215`） | 无 |
| `evidence` | `:97-100` | 溯源；校验 #12（`validate.ts:1042-1059`） | — |

状态面（`intent-machine.ts`）：`IntentSlotState = { currentIntentId, actionsSinceEntry }`（`:60-65`），**对局作用域**（不随回合键复位，具名注释 `:40-42`），每层一个 slot（`plan-player-io.ts:353-354`），唯一构造点 `intent-machine.ts`（`plan-player-io.ts:1374` 与回放侧共用，`intent-machine.ts:22-27`）。

### 2.2 序列设施（GamePlanV1，F1–F4）能做什么

- 旗标：`DecisionRuleV1.sets`（对局作用域）/ `setsTurn`（回合作用域，随 `roundNumber:currentTurn` 键变化复位），**仅该规则被实际选中时置位**；thenMiss 与 fallback 不置位（`sequence-fields.md:5-8`；`plan-player-io.ts:831-832`；trace 落 `flagsSet?[]`，`trace.ts:246-253`）。
- 回合内动作史：`self.lastActionCase` / `self.skillUsedThisTurn.<type>` / `self.cardPlayedThisTurn.<defId>`（`sequence-fields.md:9-12`）。
- 实体/手牌附着等观测字段（`sequence-fields.md:13-26`）、`anyOf` 析取（`:27`）。
- 立场：**"这是 ordering, never a quota"**（`sequence-fields.md:29`）——旗标表达的是"发生过"，不是"第几步"。
- 静态回放口径：旗标与动作史在回放里**恒 false / "none"**，引用它们的规则匹配面被系统性低估 ⇒ 匹配矩阵是**下界**（`plan-replay.ts` 文件头；`oracle-free-harness-metrics.md:106`）。

### 2.3 `comboLines` 断言能做什么（author 侧）

`anchor-system.md:32-38` 的 `comboLines[]` 已经是一个**近似序列**的结构：`sequence`（自由文本步骤）、`steps[]`（每步 `action: playCard|useSkill|自由文本` + `cardDefId`/`skillDefId` + `discountSourceDefIds` + `milestone`）、`completeWhen`、`completionWindow`、`earliestRound`、`diceCost`。

但它的定位是**赛后机检的断言**，不是执行机构：

- `milestone.when` 是"AND-list of state predicates（与决策树的 `when` 同一门语言）"，`at: after|before`（默认 after）——它声明"这一步之后局面必须长这样"，用于**事后判定链是否走通**（`anchor-system.md:35`）；
- milestone 谓词**必须只用可回放的状态观测**：`plan.flag.*` / `plan.turnFlag.*` / `self.lastActionCase` / `self.skillUsedThisTurn.*` / `self.cardPlayedThisTurn.*` **一律被机检拒绝**（`:62`）；
- 每个改板面的步都推荐写 milestone，无观测步写 `"milestone": {"when": [], "at": "after"}` 占位（`:35`）；
- `completeWhen` 非空、`completionWindow` 默认 2（`:36`）。

**关键观察**：`comboLines` 的含义（有序步骤 + 每步的状态里程碑 + 完成谓词）**与我们要新增的 `script` 几乎同构**，差别在于：`comboLines` 只在**赛后**被机检读取，从不在**局内**决定选择；而 `script` 要在局内被执行。这就是 P3「从 comboLines 机械编译」的可行性来源（§3.6、§9）。

### 2.4 未覆盖能力清单（一句话版）

| 需求 | 现有最近设施 | 未覆盖的部分 |
|---|---|---|
| 意图内**带顺序**的动作序列 | 旗标 `sets`/`setsTurn` + "payoff 排在 setup 之后"的排序纪律 | 无步身份；顺序靠优先级与否定模拟，可被任意一条通用规则截胡（`sequence-fields.md:36`） |
| 意图内**分支** | `rules` 链的 first-match | 分支必须在**全局链**上重排；无法"意图内 A 支路 → 合流 → B 支路" |
| 步级**中止** | `fail_when`/`interrupt_when`（意图级 any-hold） | 只能整意图退出，不能"跳一步继续" |
| 步级**候选匹配** | `ActionSpecV1` / `then`（`action-match.ts:398-461`） | **已有，直接复用**（这是本方案成本低的主要原因） |
| 步级**门槛条件** | `when` 封闭字段集 + `evaluateWhenAll` | **已有，直接复用** |
| 序列**进度状态** | `intent.actions`（per-entry 动作数，`trace.ts:290`） | 只有数量，没有游标 |
| 跨窗口顺序 | 旗标（慢动作交权后 `setsTurn` 已清空 ⇒ 必须换 `sets`，`sequence-fields.md:32`） | 同一件事两种机制、两套纪律；`script` 应当对窗口边界**免疫**（§3.6） |

---

## 3. Schema 提案

### 3.1 键名取舍（先解决命名冲突）

`sequence` 这个词在本仓库**已经被占用**：`prompts/sequence-fields.md`（文件名）、`fields-lint.ts:129` 的 lint kind `"sequence"`、`mesh-stats.ts:535` 的 `sequenceRefsOf`（函数名）、`isChainSequenceField` ——它们统一指**旗标 + 回合内动作史**这套设施。若把新键也叫 `sequence`，则 `intent.script` 与 `sequence-fields` 两份文档、两种"序列"会在讨论与检索中互相污染（`--sequence-fields` 旗标也会跟着变歧义）。

| 候选键名 | 优 | 劣 | 结论 |
|---|---|---|---|
| `sequence` | 与父任务措辞一致 | 与既有 sequence facilities 同名不同义 | 否 |
| **`script`** | 一眼可辨、与 `plan-schema-spec.md:3` 的 "policy, not a script" 形成对偶（本文档的核心叙事） | 可能需要一句解释 | **推荐** |
| `routine` / `line` / `chunk` / `macro` | 无冲突 | `line` 太泛；`chunk`/`macro` 偏实现味，且 `mcts/action-grouping.ts` 已有"动作族"术语 | 备选 |

**本文档统一下文用 `script`。** 若评审改选 `sequence`，改动量 = 全文键名替换 + `validate.ts` 的 issue 文案，**零含义差异**（键名不进入任何哈希域：`planId` 是内容寻址，自然是新键一起进，属预期）。

### 3.2 键位与完整 JSON 示例

新键位：`PlanIntentV2.script`（**增量可选**，与 `rules` 平级）。不含 `script` 的计划 = 今日行为**逐字节等价**（与 `mesh-v2-spec.md:30` 对 `intents: []` 的口径同族）。

```jsonc
{
  "version": "GamePlanV2",
  "intents": [
    {
      "id": "burst_setup_2203",
      "kind": "setup",
      "entry_priority": 1000,
      "entry_when": [{ "field": "self.active.defId", "op": "==", "value": 2203 }],
      "horizon": { "min": 1, "max": 4 },

      // ↓↓↓ 本文档新增的唯一键面 ↓↓↓
      "script": {
        "steps": [
          {
            "id": "buff_food",
            "then": { "action_case": "playCard", "card_tag": "food" },
            "reason": "脚本第 1 步：先吃料理把 buff 窗口打开（食物是快动作，交权不发生在这一步）"
          },
          {
            "id": "burst_now",
            "checkpoint": [
              { "field": "self.active.satied", "op": "==", "value": true },
              { "field": "self.active.energy", "op": ">=", "value": 2 }
            ],
            "then": { "action_case": "useSkill", "skill_type": "burst" },
            "reason": "脚本第 2 步：buff 在身上且充能已满才开大；checkpoint 不成立就交回局部规则链",
            "on_checkpoint_fail": "fallback-to-rules",
            "on_step_miss": "abort"
          }
        ],
        "after_exhausted": "fallback-to-rules"
      },
      // ↑↑↑ 新增键面结束（其余键面一字未动）↑↑↑

      "rules": [
        { "priority": 10, "when": [], "then": { "action_case": "useSkill", "skill_type": "normal_attack" },
          "reason": "脚本未激活/已中止时的意图内兜底（与今日写法完全一致）" }
      ],
      "next": [{ "condition": [{ "field": "self.active.energy", "op": "==", "value": 0 }], "to": "recharge_2203", "priority": 100 }],
      "success_when": [],
      "fail_when": [{ "field": "self.active.alive", "op": "==", "value": false }],
      "evidence": { "source": "author", "confidence": 0.7 }
    }
  ]
}
```

第二个示例：**跨窗口**序列（慢动作交权后仍要按顺序执行——这正是当前旗标设施的痛点，`sequence-fields.md:32`）。

```jsonc
"script": {
  "steps": [
    { "id": "aura_first",
      "then": { "action_case": "useSkill", "skill_type": "elemental_skill" },
      "checkpoint": [{ "field": "self.active.energy", "op": "<", "value": 2 }],
      "reason": "先挂元素（慢动作，这一步之后行棋权交给对手）" },
    { "id": "cash_melt",
      "checkpoint": [{ "field": "opponent.active.aura", "op": "==", "value": "pyro" }],
      "then": { "action_case": "useSkill", "skill_type": "burst", "prefer_reaction": ["melt"] },
      "reason": "对手带着火附着回来时兑现融化；若对手解掉了附着，交回局部规则链重新决策",
      "on_checkpoint_fail": "fallback-to-rules" }
  ]
}
```

> **在这里就可以说清 `script` 与 `setsTurn` 的分工**：示例 2 的第 1 步是慢动作，走完后 `plan.turnFlag.*` 已经清零（`sequence-fields.md:32`），旗标方案必须改用对局作用域的 `sets` + "必须有读者"（`:33`）才不失效；而 `script` 的游标是意图作用域状态，**对回合/窗口边界免疫**——顺序天然跨窗口成立。

### 3.3 逐字段含义

#### `script`（对象，可选）

| 键 | 类型 | 必填 | 默认 | 含义 |
|---|---|---|---|---|
| `steps` | `ScriptStepV2[]` | 是 | — | **数组序 = 执行序**（见下方"数组序破例声明"）；非空 |
| `after_exhausted` | `"fallback-to-rules"` | 否 | `"fallback-to-rules"` | 全部步骤走完后的行为。P1 只有一个合法值（列出来是为了给 P2 留位，且让"耗尽"这件事在计划里显式）。（trace 的 `exhausted` 事件落点见 §4.4：正常完成由主循环 advance 点发出，尾部 skip-step 由 D 步发出） |

#### `ScriptStepV2`（对象）

| 键 | 类型 | 必填 | 默认 | 含义 |
|---|---|---|---|---|
| `id` | string，`^[A-Za-z0-9_-]+$`（与 intent id 同 charset，禁 `:`） | 否 | — | 人读 + trace 标识；脚本内唯一（校验 #15）。**不参与归因键**（归因键用步序，见 §5.1） |
| `checkpoint` | `WhenConditionV1[]` | 否 | 省略/`[]` = **恒真** | **本步的门槛**，在"轮到此步"的那一刻求值，**先于** `then` 匹配。封闭字段集 = `fields.ts` 白名单（`isKnownPlanField`，`validate.ts:515`），求值器 = `evaluateWhenAll`（与 `rule.when` / `entry_when` / `edge.condition` **同一个**）。含义上它是"上一步真的落地了吗 / 现在还是这条线吗" |
| `then` | `ActionSpecV1` | 是 | — | **逐字复用** `DecisionRuleV1.then` 的封闭集：`action_case` 五值、`skill_type`/`skill_def_id` 仅 `useSkill`、数字 `target` = 角色 defId、`card_def_id` 在牌表内、`card_tag`/`require_tag` 仅 `playCard`、`allow_effectless` 仅 `playCard`、`discard` 仅 `elementalTuning`（`game-plan-v1.ts:128-170`；匹配实现复用 `action-match.ts:398-461` 与 tie-break `:639-660`） |
| `reason` | string 非空 | 是 | — | 与 `DecisionRuleV1.reason` 同纪律（进执行日志与赛后归因，`plan-schema-spec.md:39`）；脚本步同样必须有 |
| `on_step_miss` | `"abort"` \| `"next-step"` \| `"fallback-to-rules"` | 否 | `"abort"` | **`checkpoint` 全真但 `then` 零匹配**时的行为（对应既有 `thenMiss` 含义，`plan-player-io.ts:813-822`） |
| `on_checkpoint_fail` | `"abort"` \| `"skip-step"` \| `"fallback-to-rules"` | 否 | `"abort"` | **`checkpoint` 不全真**时的行为 |

#### 三个策略值的精确定义（**必须**逐字进提示词，否则必然误读）

| 取值 | 触发 | 行为 | 游标 | 本决策点之后 |
|---|---|---|---|---|
| `abort` | 两者皆可 | 脚本**本次激活内作废**（`scriptAborted = true`），本决策点（及本激活剩余决策点）交给 intent 局部规则链 | 冻结（不再推进） | 进入/边/判定重新进入该意图时复位 |
| `next-step`（`on_step_miss`）/ `skip-step`（`on_checkpoint_fail`） | 见列 | **跳过当前步**，在**同一决策点**继续考察下一步；不消费动作、不计入 `horizon` | 前进 1 | 脚本保持存活 |
| `fallback-to-rules` | 两者皆可 | 本决策点交给 intent 局部规则链；**游标不动**，下一个决策点会再次从这里尝试 | 不动 | 脚本保持存活（"这一步现在做不了，等能做的时候再做"） |

> 三个值刻意都**不是**"退出意图"：退出意图是 `fail_when` / `interrupt_when` / `horizon.max` / `next` 边的职责（`intent-machine.ts:149-187`），脚本**不得**越权（本提案的核心安全性质，见 §4.3）。

#### **数组序破例声明（口径级，必须写进提示词）**

`mesh-v2-spec.md:23` 明文："**Intent order has no meaning.** Everything is ordered by `entry_priority` / edge `priority`"。`script.steps` 是 V2 里**唯一**一处数组序有含义的位置。因此：

1. 步骤**没有 `priority` 字段**（不给"用优先级重排"留任何歧义入口）；
2. `mesh-v2-spec.md` 的这条纪律旁边必须新增一句："`intents[]` 与 `next[]` 的顺序无含义；**`script.steps[]` 的数组序就是执行序**"；
3. 校验 #14 拒绝步骤上的未知键（写 `priority` 会直接报 `unknown key: priority`）。

### 3.4 兼容性论证（只增增量可选键 / 旧产物逐字节兼容）

| 变更 | 类型 | 旧产物影响 | 论证 |
|---|---|---|---|
| `PlanIntentV2.script` | 计划 schema 新增**可选**键 | 无 | 不含该键 ⇒ 走今日代码路径；`PlanIntentV2` 其余键面一字未动（`game-plan-v2.ts:67-101`） |
| `script.steps[].*` | 新增对象形状 | 无 | 只在新键内部出现 |
| `RuleScope` / `matchedRule.scope` 增 `"script"` | **封闭集加宽**（trace 侧 + `rule-key.ts:41`） | 无 | 见 §5.1：旧键 `global:<p>` / `phase:<id>:<p>` / `opening:0` / `intent:<id>:global:<p>` 的拼键与解析**逐字节不变**；新键只在有 `script` 的计划里产生 |
| `IntentSlotState` 增字段 | 运行期结构（非产物） | 无 | `intent-machine.ts:60-65` 是运行期状态；回放侧按同一接口自建（`:56-58`），新增字段必须同时给出"如何从 trace 重推"（§5.4） |
| `PlanValidationOptions.optionSequences` | 校验开关，默认 `true` | 无 | 与 `sequenceFields`（`validate.ts:100-113`）同形；**batch-runner 不接该旗标 ⇒ 恒默认 true ⇒ 含脚本的新树与既有旧产物都能批跑**（对照实验前提，口径见 `oracle-free-harness-metrics.md:107`） |

**"逐字节兼容"的机械证明方式（沿用仓库既有手法）**：`cli/plan-prompts.test.ts` 的 sha16 参照值 + parity 用例（`plan-prompts.ts:60-75` 记录了这套参照值的口径）；本提案要求 `(strategyForm=v2, optionSequences=off)` 的六个系统提示词 sha **严格不变**（§6.2）。

### 3.5 `validate.ts` 需要新增的校验规则清单（草案）

编号续 `validate.ts:928-936` 的 #12，全部加在 `validateIntents`（`:969-1137`）内部、`version === "GamePlanV2"` 闸内（V1 计划从不进入本块，`:930`）。

| # | 判据 | 级别 | issue 文案（草案，风格对齐既有 issue） |
|---|---|---|---|
| **#13** | `intent.script` 必须是对象；键面封闭 `{steps, after_exhausted}` | hard | `script must be an object {steps, after_exhausted?}` / `unknown key: <k> (script accepts steps / after_exhausted only)` |
| **#14** | `steps` 必须是**非空**数组；每步是对象，键面封闭 `{id, checkpoint, then, reason, on_step_miss, on_checkpoint_fail}` | hard | `script.steps must be a non-empty array (an empty script is a no-op — omit the key instead)` / `unknown key: priority (script steps are executed in array order; there is no priority)` |
| **#15** | `id`（若给）必须 string 且 `^[A-Za-z0-9_-]+$`，脚本内唯一 | hard | 复用 #1 的 intent id 文案风格（`validate.ts:1010-1012`）；理由同为 `:` 是 key 分隔符（本方案里是 `intent:<id>:script:<k>`，§5.1） |
| **#16** | 步 `then` 走**与 `DecisionRuleV1.then` 完全相同**的校验（建议抽公共 `validateThenSpec`；现内联在 `validateRule`，形参表 `validate.ts:690-699`、then 块 `:713` 起） | hard | 逐条与现有 then issue 文案一致（action_case 闭集 / skill_type·skill_def_id 仅 useSkill / 数字 target 归属 / card_def_id 在牌表 / allow_effectless 仅 playCard / discard 仅 elementalTuning） |
| **#17** | `checkpoint` 走 `validateWhen`（同一封闭字段集、同一 `PlanFlagUsage` 账本 ⇒ flag 引用仍进"referenced-never-set"警告通道） | hard | 与 `rule.when` 同一 issue 通道 |
| **#18** | 策略值封闭集：`on_step_miss ∈ {abort, next-step, fallback-to-rules}`、`on_checkpoint_fail ∈ {abort, skip-step, fallback-to-rules}`、`after_exhausted ∈ {fallback-to-rules}` | hard | `unknown on_step_miss: <v> (allowed: abort / next-step / fallback-to-rules)` |
| **#19** | 每步 `reason` 非空字符串 | hard | 与 `DecisionRuleV1.reason` 同款文案（`plan-schema-spec.md:39` 的纪律） |
| **#20a** | warning：`script.steps.length > intent.horizon.max` ⇒ 脚本尾部**结构性不可达**（`horizon.max` 到点即强制退出，`intent-machine.ts:155-157`）。**注意**：步可以被跳过而不消费动作（§3.3 的 `next-step`/`skip-step`），所以这不是严格不可达 ⇒ **只能是非阻断 warning** | warn | `script has <n> steps but horizon.max is <m>: the intent force-exits before the tail can run (skipped steps do not consume actions, so this is a warning, not an error)` |
| **#20b** | warning：某步 `then.action_case == "declareEnd"` 且不是最后一步 ⇒ 脚本会提前结束本回合（其余步骤在本回合再无机会；`declareEnd` 的纪律见 `plan-schema-spec.md:42-46`） | warn | `script step <k> declares end before step <n>: the round ends here and the remaining steps can only run next round (declareEnd has no per-turn cap of its own)` |
| **#20c** | warning：`after_exhausted: "fallback-to-rules"` + `rules` 为空 + 无 `next` + 无判定 ⇒ 脚本耗尽后意图变纯壳（与既有 #7 warning 同族，`:1135-1137`） | warn | 措辞与 #7 对齐 |
| **#21** | `--option-sequences off` 时 `script` 按**未知键**拒收，走与 `sets` / `anyOf` **同一条** issue 通道与措辞风格 | hard | `unknown key: script (option sequences are off)`（对照 `validate.ts:607` / `:646-648`） |

**明确不做的校验（宁漏不误判，风格对齐 `fields-lint.ts` 的"整组跳过"）：**

- **不**静态判定"这个 `checkpoint` 永远不可能真"（需要局面推理，且 `opponent.*` 是上界/概率估计）；
- **不**校验步与步之间的行为可达性（例如"第 2 步要 `self.active.satied == true`，但第 1 步不是食物牌"）——**待验证**：P3 可考虑在 `# Intent mesh skeleton` 的机械面里加一条弱提示，但不得进入硬校验；
- **不**校验 `script` 与 `rules` 的 then 去重（P2 可考虑加 lint 类，见 §8.4）。

### 3.6 与既有设施的分工（必须一次说清）

| 维度 | `sets` / `setsTurn`（旗标） | `script`（本提案） | 判据 |
|---|---|---|---|
| 作用域 | **跨意图、跨规则**的松散链接（写侧任意规则，读侧任意规则；组合模式下 Single 置位、General 可读，`oracle-free-harness-metrics.md:105`） | **意图内**的刚性脚本；越出意图边界要靠 `next` 边 | "顺序的双方是否在同一个意图里" |
| 顺序保证 | 无。"payoff 必须排在通用规则之前"，否则整条链 `hits + thenMiss == 0`（`sequence-fields.md:36`） | 有。游标 + 步序，脚本步整体前置到该意图局部链之前（§4.2） | 是否需要"第二步一定会被考虑"的保证 |
| 跨窗口 | 慢动作交权后 `setsTurn` 已清空 ⇒ 必须改用对局作用域 `sets`（`sequence-fields.md:32`） | **对窗口边界免疫**（意图作用域游标） | 序列是否跨越行棋权交接 |
| 分支/中止 | 靠读侧写成多条规则（各带否定条件） | `on_step_miss` / `on_checkpoint_fail` 三个值 | 是否需要"跳一步继续"这个粒度 |
| 计数 | `flagsSet` 落 trace（`trace.ts:246-253`）；**不进任何计数**（`oracle-free-harness-metrics.md:104`） | `script` 增量键 + `matchedRule.scope="script"`；**不新增计数字段**（§5.2） | — |
| 静态回放 | 恒 false ⇒ 下界（`oracle-free-harness-metrics.md:106`） | **不评估**（连下界都不给，显式排除），见 §5.4 | — |

**与 `horizon.min/max` 的交互（精确）**：`horizon` 读的是 `actionsSinceEntry`，其**唯一**提交点是"动作被实际消费"处（`plan-player-io.ts:828-829` 与 `:867-870`；`intent-machine.ts:208-215` 的注释明确"`no_valid_action` 早退不计数"）。因此：

- 脚本步被**执行**（`then` 匹配并成为 chosen）⇒ 走同一提交点 ⇒ **计入** `actionsSinceEntry`（`horizon` 含义自动一致）；
- 脚本步被**跳过**（`next-step`/`skip-step`）、`checkpoint` 失败、脚本中止、`fallback-to-rules` ⇒ **不消费动作 ⇒ 不计数**（与 `no_valid_action` 同族）；
- 推论：`horizon.max` 是"意图内实际动作数"的闸，脚本长度**不是**动作预算（与 `mesh-authoring.md:20-22` 的 horizon 口径一致）。

**与 `comboLines` 断言的关系（作者侧，两条腿）**：

1. **结构同构**：`comboLines[].steps[].milestone.when`（`at: "after"`，AND-list）+ `completeWhen` 与 `script` 的 `checkpoint` 是同一门 `when` 语言；
2. **能不能直接编译**：**不能无条件编译**，因为两侧的**合取/析取含义**与**允许字段**不同 ——
   - `success_when` 是 **any-hold**（`.some`，`intent-machine.ts:37-38`），而 `completeWhen` / `milestone.when` 是 **AND-list**（`anchor-system.md:35-36`）⇒ `completeWhen` **不能**直接落进 `success_when`；
   - milestone 谓词**禁止**引用 `plan.flag.*` / 动作史（`:62`），而这批字段在 `checkpoint` 里**合法** ⇒ 编译方向安全（milestone → checkpoint 是收窄），反向不安全。
   ⇒ P3 的编译规则只能是**收窄方向**：`milestone.when` → 下一步的 `checkpoint`（或保留为 P2 的可选 `assert_after`），自由文本步骤**跳过并落 note**，绝不发明（对齐 `mesh-skeleton.ts` 的"notes 是显式空白，不是猜的线索"，`mesh-authoring.md:27`）。

---

## 4. 执行行为

### 4.1 新增状态（`intent-machine.ts`，唯一构造点）

```ts
export interface IntentSlotState {
  currentIntentId: string | null
  actionsSinceEntry: number
  /** 新增（本提案）：意图内脚本的步游标；0 = 尚未消费任何一步 */
  scriptStepIndex: number
  /** 新增：本次激活内脚本是否已作废（abort 后不再尝试） */
  scriptAborted: boolean
}
```

- 作用域 = 与 `currentIntentId` / `actionsSinceEntry` **完全相同**：对局作用域，每层一个 slot（`plan-player-io.ts:353-354`），**只在进入/转移/判定/异常自愈处复位**（`intent-machine.ts:170-174`（判定 exit）、`:181-185`（边）、`:191-199`（入口）、`:218-221`（resetIntentSlot））；
- `emptyIntentSlot()`（`:67-69`）与 `resetIntentSlot()`（`:218-221`）同步加这两个字段的归零；
- 陈旧指针自愈分支（`:144-147`）同步归零；
- **结构而非行为**：状态机保持纯函数（无 IO、无引擎依赖，`:24-27`），判据由调用方注入回调——脚本解析新增的回调只有一个：`matchFirstStep`（见 §4.2 伪码中的 `evalAll` 复用）。

### 4.2 决策点推进算法（伪码）

关键设计决定：**脚本解析发生在 A–C 之后、规则链构造之前**（新记为 **D 步**）。理由：A–C 负责"当前活跃意图是谁"，D 负责"这个意图此刻推荐什么"，与既有分工（`plan-player-io.ts:775-793`）一致，且保证 §4.3 的优先级性质。

```text
choosePlanAction(actions):                      # plan-player-io.ts:706-889
  validActions = actions.filter(VALID)          #   :711（口径不变，含无效化候选）
  if validActions.length == 0:
      intentFields = intentFieldsForEarlyExit() #   :725（A–C 照跑，不计数）
      return fallback(no_valid_action)          #   :726-739（脚本不动）

  for 每层 spec（portfolio 各层独立）：           #   :757-773
      activePhase, ctx = selectActivePhase(...)
  bundle = runIntentStep(layers, ctxs)          #   :777  A) 判定 → B) 边 → C) 入口（不变）

  # ── D) 脚本解析（新增；每层独立，纯函数，异常一律吞进 note）──
  for 每层 i：
      intent = bundle.activeIntentId[i] 解析出的 PlanIntentV2
      if intent.script 不存在:
          scriptQueue[i] = null                 # 与本提案前逐字节等价
          continue
      slot = intentSlot(spec.slotKey)           #   :1329-1333
      if slot.scriptAborted:
          scriptQueue[i] = null; events += [{layer:i, event:"abort", step:slot.scriptStepIndex}]
          continue
      q = []; k = slot.scriptStepIndex
      while k < script.steps.length:                # （评审修订）while 的唯一继续条件 = skip-step
          step = script.steps[k]
          if !evalAll(step.checkpoint, ctx[i]):         # checkpoint 先于 then
              switch step.on_checkpoint_fail ?? "abort":
                  "abort":            slot.scriptAborted = true
                                      events += [{step:k, event:"checkpoint_fail", policy:"abort"}]
                                      q = []; break while       # 本决策点交给局部规则链
                  "fallback-to-rules":events += [{step:k, event:"checkpoint_fail", policy:"fallback"}]
                                      q = []; break while       # 游标不动
                  "skip-step":        events += [{step:k, event:"checkpoint_fail", policy:"skip"}]
                                      k += 1; continue while    # 跳过本步，同决策点继续考察下一步
          # （评审修订）checkpoint 通过即停，不预扫后续步：本决策点只把"从游标起第一个
          #   checkpoint 全真"的步压入 q（q 至多 1 个步）；下一步的 checkpoint 必须在
          #   轮到它、上一步已落地的新 state 上求值——旧语义会把后续步在旧 state 上系统性判假
          q.push({index:k, step}); break while
      # 耗尽（评审修订：exhausted 判定改挂在游标越过末步，而非 q 扫到尾）——
      #   本判定只覆盖 P2 的"尾部 skip-step 把游标推过末步"这一情形（skip-step 是 D 步内唯一会推进游标的路径）；
      #   正常完成路径（末步被主循环实际消费）的 exhausted 由主循环 advance 点发出（见下）；
      #   末尾步 checkpoint 失败走 fallback-to-rules / abort 时游标仍停在该步，不得误报 exhausted；
      #   游标此前已到 length（已耗尽）时不重复报
      if k >= script.steps.length && slot.scriptStepIndex < script.steps.length:
          slot.scriptStepIndex = script.steps.length
          events += [{step:k, event:"exhausted"}]
      scriptQueue[i] = q

  # ── 链构造：脚本步作为**该层局部块的头**（在 intent.rules 之前）──
  specs = layers.map(i => ({
      plan, layer, activePhase,
      scriptSteps: scriptQueue[i],                       # 新增入参（缺省 undefined = 旧行为）
      localRules: intent 局部规则（不变）, intentId,
  }))
  ordered = combinedChain(specs)                #   rule-chain.ts:98-135（层主序不变）

  # ── 主循环（既有循环逐字不变，只增两处脚本分支）──   plan-player-io.ts:809-865
  for {rule, ctx, layerIndex} of ordered:
      if rule.scope == "script" && scriptDead[layerIndex]: continue    # 中止后不再尝试后续脚本步
      if !evaluateWhenAll(rule.when, ctx): continue                   # 脚本步的 when = 归一化后的 checkpoint
      matches = validActions.filter(a => candidateMatchesSpec(rule.then, a, matchCtx, skillTypeIndex))
      if matches.length == 0:
          key = ruleKeyOf(rule)                                       # 新增分支：intent:<id>:script:<k>
          thenMiss.push(key); 分类同 existingThenMissKind（不改判据）
          if rule.scope == "script":
              switch rule.on_step_miss ?? "abort":
                  "abort":            scriptDead[layerIndex] = true; slot.scriptAborted = true; continue
                  "fallback-to-rules": continue                       # 游标不动
                  "next-step":        slot.scriptStepIndex = rule.scriptStep + 1
                                      if slot.scriptStepIndex == script.steps.length:   # 游标越过末步 ⇒ 恰好一次 exhausted（与下同）
                                          events += [{step:script.steps.length, event:"exhausted"}]
                                      continue
          continue
      best = tie-break 取最优候选                                     #   :823-825（不变）
      this.actionsTakenThisTurn = actionsSoFar                        #   :828
      this.noteIntentActionConsumed()                                 #   :829（脚本步同样计数）
      if rule.scope == "script":
          slot.scriptStepIndex = rule.scriptStep + 1                  # 末步被实际消费 ⇒ 游标越过末步
          if slot.scriptStepIndex == script.steps.length:             # （评审修订）exhausted 的主循环落点
              events += [{step:script.steps.length, event:"exhausted"}]#   游标越过末步只可能发生一次 ⇒ 恰好一次
      ... flagsSet / trace / return                                   #   :831-864
  # 全部未命中 ⇒ fallback（既有路径，notes 带脚本事件）
  return applyActionFallback(...)                                   #   :867-882
```

### 4.3 checkpoint 求值时机与"脚本不得越权"

> **单一状态来源**：伪码里的 `scriptDead[layerIndex]` 与 `slot.scriptAborted` **不是两份状态**——`slot.scriptAborted` 是持久来源（随意图激活存活），`scriptDead` 只是**同一次决策点内**主循环用的本地镜像（因为主循环在 D 步之后才跑，中途 set 的 abort 需要在同一拍内立刻对后续脚本步生效）。实现时不得在别处再引入第三份。

- **时机**：`checkpoint` 在"轮到此步"的决策点求值，**先于** `then` 匹配。因此它天然是"上一步的落地断言"（例如示例里的 `self.active.satied == true`），也是"这条线还在不在"的守卫。**求值时刻的口径（评审修订）**：checkpoint 的求值时刻 = 该步成为游标当前步的决策点；**绝不**对尚未轮到的步提前求值（否则"上一步落地断言"类 checkpoint 会在旧 state 上系统性为假）。链路顺序即"游标当前步 →（通过则本决策点考察到此为止）／（skip-step 则继续考察下一步）"。
- **求值域**：与 `rule.when` 完全同一个封闭字段集与同一个 `evaluateWhenAll`（`fields.ts` 白名单 → `validate.ts:515`；求值器 → `plan-player-io.ts:810`）。
- **优先级（安全性质，必须写进提示词）**：`stepIntent` 的 A–C 步在 D 之前（`plan-player-io.ts:775-777`）。因此
  > **`interrupt_when` / `success_when` / `fail_when` / `horizon.max` / `next` 边，永远优先于脚本。**

  一个写歪的、僵化的脚本**不可能**把意图锁死：判定与边照常在每个决策点先跑（`intent-machine.ts:149-187`）。这是本方案对 §8.1「macro-action 刚性」的**结构性**回答，而不是靠提示词劝告。
- **刻意的"不越权"**：`on_step_miss` / `on_checkpoint_fail` 的三个取值都**不包含**"退出意图"。脚本只影响**本决策点选哪个动作**与**游标**；意图的进出仍由既有五个机制独占。

### 4.4 中止 / 退出 / fallback 的关系

| 事件 | 谁负责 | 结果 |
|---|---|---|
| 某步 `then` 零匹配 | 主循环（脚本分支） | 按 `on_step_miss`；**照常记 `thenMiss`**（游标不动/前进/作废） |
| 某步 `checkpoint` 不全真 | D 步 | 按 `on_checkpoint_fail`；**不记 `thenMiss`**（`then` 从未被求值 ⇒ 记它是假信号） |
| 脚本步全部走完 | 主循环 advance 点 / D 步 | 游标越过末步时**恰好落一次** `exhausted` 事件，两个落点：① 主循环把游标推进到 `scriptStepIndex == steps.length`（末步被实际消费；末步 `then` 零匹配且 `on_step_miss: next-step` 时同此）；② D 步尾部 `skip-step` 把游标推过末步。`after_exhausted`（P1 恒 `fallback-to-rules`）⇒ 该意图的局部规则链接管，行为在**下一个**决策点生效 |
| 脚本作废 | D 步 / 主循环 | `scriptAborted = true`，本激活剩余决策点全部交给局部规则链；**进入/边/判定重新进入该意图时复位** |
| 意图退出（判定/边/`horizon.max`） | A–C 步（既有） | 脚本状态随 `resetIntentSlot` 归零 |
| 全链未匹配 | 既有 `applyActionFallback`（`:871-882`） | 既有兜底；`notes` 带上脚本事件 |
| 任何异常 | `runIntentStep` 的 catch（`:1399-1408`） | **`resetIntentSlot` 全部层 + note `intent:exception: …`**，退化为"无意图"的全局链 |
| `no_valid_action` | `:719-739` | A–C 照跑、**不消费动作 ⇒ 脚本不动、`horizon` 不计数** |

### 4.5 never-throw 与确定性（总原则不变）

- **`oracle-free-harness-metrics.md:50` 的总原则逐字成立**："任何内部异常 → 兜底 + trace note，**绝不向引擎抛错**"。D 步与脚本分支全部包在既有 `try`（`plan-player-io.ts:744-888`）内 ⇒ 脚本的任何求值异常自动走 `:883-888` 的 `exception_default` 兜底，且 `intentBundle.notes` 会带进 trace（`:860`、`:876`、`:881`）。
- **确定性**：脚本解析是纯函数（输入 = 计划 + slot + ctx + `evalAll`），无 IO、无随机；`evalAll` 与主循环用的是**同一个** `PlanFieldContext`（含 `sequenceFieldContext()`，`:770`），因此每一层的判定上下文与该层脚本的判定上下文同源。
- **单一构造点不破**：脚本解析与状态推进都写在 `intent-machine.ts`（`plan-replay` 与执行期共用同一状态面，`:22-27` 的硬约束）；`rule-chain.ts` 只做"把脚本步归一化进链头"的**结构**工作。

### 4.6 覆盖面声明：`script` 只参与 `method=action`

> **口径声明（评审修订新增；写法对齐 §3.3 表格的"把参与面写死、不留解释空间"纪律）**

| 决策点（method） | 现行实现 | `script` 是否参与 |
|---|---|---|
| `choosePlanAction`（`method=action`） | A–C + D 步 + 脚本步进链（§4.2；`plan-player-io.ts:706-889`） | **是**——本提案唯一的接入面 |
| `chooseActive` | 既有行为 | **否**，逐字节不变 |
| `switchHands`（`opening.mulligan` 与中层） | 既有行为 | **否**，逐字节不变 |
| `rerollDice` | 既有行为 | **否**，逐字节不变 |
| `selectCard` | 既有行为 | **否**，逐字节不变 |

- `script` **不产出**上述四类决策的任何候选：脚本步只在 `choosePlanAction` 的候选列表上匹配（§4.2 主循环的 `matches = validActions.filter(...)`），四类决策的输入与输出路径根本看不到 `script`；
- `script` **不影响**上述四类决策的 fallback 计数：它们的 decisionCounts / coverage 口径与 §5.2 的"不新增计数字段"声明一致，含 `script` 的计划在这四类决策上**逐字节同值**；
- 理由：`script` 的含义被写死在"逐决策点的动作匹配"上（§3.3 的 `then` = `ActionSpecV1` 封闭集）。若不显式声明，读者会自然外推"脚本也能指挥换人 / 重投 / 选牌"——那是**四套不同的 IO 通路**，本提案一字未改。

---

## 5. Trace 与计数口径影响

### 5.1 新增的 trace 增量可选键

严格对齐 §3.2 的既有先例（V2 P1 的 `intent?{}` / `intentVerdict?{}` 两键 + `matchedRule.intentId`，`oracle-free-harness-metrics.md:101`）：

| 键位 | 类型 | 落到什么条目 | 说明 |
|---|---|---|---|
| `matchedRule.scope` 增 `"script"` | 联合加宽 | 脚本步被选中的条目 | `trace.ts:107-123` 的 scope 联合加 `"script"`；`plan-player-io.ts` 的 `rule.scope`（`ChainScopedRule`，`rule-chain.ts:55-68`）同步加 |
| `matchedRule.scriptStep` | `number`（增量可选） | 同上 | 1-based 步序；**`priority` 字段在此 scope 下承载同一数字**（口径见下） |
| `script` | `{ intent: string; step: number; event: ScriptEventV2; policy?: ScriptPolicyV2 }`（增量可选） | **达到条件才落键**（见下） | 与 `intent?{}` 同族的嵌套对象 |

`ScriptEventV2`（P1 词表）：`"advance"`（本决策点消费了一个脚本步）/ `"step_miss"` / `"checkpoint_fail"` / `"abort"` / `"exhausted"`（游标越过末步时**恰好一次**——正常完成由主循环 advance 点发出，尾部 skip-step 由 D 步发出；`after_exhausted` 行为在下一个决策点生效，两个落点见 §4.4）。
`ScriptPolicyV2`：`"abort"` / `"next-step"` / `"skip-step"` / `"fallback-to-rules"`。

**归因键（ruleRef）**：`intent:<intentId>:script:<k>`。

- 拼键走 `rule-key.ts` 的 `formatRuleKey`（`:83-97`）单一来源：新增一个 base 形态 `script:<k>`，**只在 `layer === "intent"` 时合法**；
- 解析（`parseRuleKey`，`:106-147`）新增 `^script:(\d+)$`，**且仅在已解析出 `layer.kind === "intent"` 时接受**，否则返回 `null`（fail closed，与 `opening` 键的既有处置同风格，`:100-104`）；
- `collectRuleKeys`（`:209-233`）与 `intentLocalRulesOf`（`:177-198`）必须把脚本步键一并纳入——否则 `agent-loop.ts:740` 的 `valid.add(k)` 白名单会把它当**未知 ruleRef** 报出来（这正是 H8 修过的那类未覆盖场景，`rule-key.ts:150-157`）；
- `priority` 字段在 `scope === "script"` 下**含义 = 步序**（不是 first-match 优先级），键面因此仍是 `…:<number>`；这一点必须在 `formatRuleKey` / `trace.ts` 的 JSDoc 里写明，避免消费侧误当排序键。

**为什么必须给脚本步一个真 ruleRef（而不是让 `matchedRule = null`）**：`trace.ts:496-511` 的 `ruleMatched` / `perRuleHits` **只认 `matchedRule` 非空**；若脚本步的条目 `matchedRule = null`，它会掉进 `fallbackUsed` 计数（`:529-533`）⇒ 系统性抬高 `fallbackRate`、压低 `coverage`（`coverage = ruleMatched / (total − selectCard)`，`:537`、`trace.ts:329-331`）。那是**口径污染**，不是新字段，故明确拒绝该"零改动"变体。

### 5.2 计数字段：**显式声明不新增**

> **2026-09-30 option-sequences 提案：不新增计数字段（显式声明）。**
> 本提案不改任何计数字段的**集合、公式与口径**：`decisionCounts`（`total` / `ruleMatched` / `fallback` / `selectCard`）、`coverage` / `coverageAllDecisions`、`perMethod`、`perRuleHits`、`perRuleThenMiss`（及其 availability / previewFiltered / disabled 三个子集）的定义与换算**逐字面不变**（`oracle-free-harness-metrics.md:127-141`；`trace.ts:312-346`）。
> `perRuleHits` 是**开放键映射**（`Record<string, number>`，`:346`），新增键值 `intent:<id>:script:<k>` **不是**新增字段；但**读数字值在有脚本的计划上会变**——脚本步的决策点从此计入 `ruleMatched`（此前这些决策点根本不存在，作者只能用规则写），`coverage` / `fallbackRate` 随之位移。与 §3.3 的 2026-09-19 批同形：**差异来自执行行为，不是计数定义 ⇒ 不需要 vintage 标注**（口径论证照抄 `oracle-free-harness-metrics.md:143`）。
> 跨代可比性：**不含 `script` 的计划逐字节同值**（键面与分支都不进），含脚本的计划属于新行为。

**候选的新增计数字段（P1 明确不做，P2 视实测再议）**：

| 候选 | 为什么 P1 不做 |
|---|---|
| `scriptStepsConsumed`（每局消费步数） | 可从 `perRuleHits` 的 `…:script:*` 键求和得到（开放映射的既有能力）⇒ 冗余 |
| `thenMissScript?[]`（脚本步零匹配的横切子集） | **会破坏既有换算**：`constraint = perRuleThenMiss − availability − previewFiltered`（`:141`、`action-match.ts:603-616`）要求任何新子集**要么嵌套在 availability/previewFiltered 内**（如 disabled 的处置，`:611-615`），**要么不参与减除**。脚本的子集是**横切**的（一个脚本步的 miss 同时可能是 availability 或 constraint）⇒ 直接加会让 constraint 被双重扣减。可行形态只有"不参与换算的并列读数"，且必须先回答"reflect 到底需不需要它"（§8.4） |

### 5.3 `thenMiss` 三分口径：脚本步零匹配应归哪类

**结论：归入既有三类中的同一套机械判据，不新增第四类、不改分类函数。**

`classifyThenMissKind`（`action-match.ts:532-600`）是**纯读候选集**的机械判据，与"这条规则是全局规则、意图局部规则还是脚本步"**无关**，因此脚本步的零匹配天然落进：

| 情形 | 归属 | 脚本语境下的读法 |
|---|---|---|
| 步 `then` 钉死的卡不在手 / 技能不属于当前出战角色 / 同类候选为空 | **availability**（良性） | "这一步**现在**做不了"——正是 `on_step_miss: fallback-to-rules` / `next-step` 存在的理由。**不得**据它收紧 `when`（`:114`） |
| 步带 `kills: true` / `damage_min`，去掉后同类候选能匹配 | **preview-filtered**（良性） | 时点问题；脚本的第 3 步"斩杀"今天打不死，不代表脚本写错 |
| 同 actionCase 全量候选全 `DISABLED`（被控） | **disabled**（availability 的嵌套子读数） | 与既有同解 |
| 同类候选存在但被步自己的非预览类过滤条件（`target` 等）筛光 | **constraint**（死规则信号） | **脚本语境下需要一句附加读法**：若该步 `on_step_miss ∈ {next-step, fallback-to-rules}`（容忍型），constraint 读作"这步的过滤条件写紧了"；若 `on_step_miss == "abort"`（默认），constraint 读作"脚本死在这里" |

**区分手段（零新增字段）**：键面本身 `intent:<id>:script:<k>` 就是判据——消费侧（reflect 提示词段、`mesh-stats`、离线报告）只要在键上分支出"这是脚本步"，就能对同一套三分类施加**不同读法**。这也是把归因键做成独立 namespace、而不是"复用意图局部规则的 global 键"的第二个理由（第一个理由是 `ruleMatched` 计数，§5.1）。

**待验证**：reflect 实际读得准不准（把容忍型 miss 读成死规则的概率）。若实测读不准，P2 的最小手段是**在 `# Intent mesh` 段里为脚本单独出一行**（`scripts:` 子节，仿 `chains:`，`oracle-free-harness-metrics.md:322-333`），**不是**加计数字段。

### 5.4 静态回放（`plan-replay.ts`）的边界

**能做**：`checkpoint` 是 `when` 语言的子集，**条件本身**可以静态求值（与 `rule.when` 同器）。

**不能做**：**脚本游标不可静态重推**。原因：游标前进需要知道"这一步的 `then` 是否匹配"，而 `then` 的候选匹配需要引擎运行时的候选动作列表——`plan-replay.ts` 文件头已明文："静态回放只求值 when（then 的候选匹配需要引擎运行时动作列表），因此匹配矩阵是**覆盖上界**"。

因此：

1. **`plan-replay` 不评估脚本**（与 `selectCard[]` 的处置同型：`oracle-free-harness-metrics.md:99` 的"静态回放边界"——"`plan-replay.ts` 的匹配矩阵**不评估** `selectCard[]`（候选列表是引擎侧 RPC 数据、不落 trace）⇒ 对这一段它是天然下界"）；
2. **脚本键必须从回放的"声明键集"里排除**，否则语料里每个脚本步都会读成 `hits=0 / thenMiss=0` 的"死脚本"假信号（这是 `collectRuleKeys` 的两用冲突：它同时服务 trace 白名单与回放矩阵；实现时需要在回放侧另建一个排除脚本的键集，或给 `collectRuleKeys` 加一个显式选项——**待验证**：具体切分点以 `plan-replay.ts` 的调用点为准）；本项同时升格为 P1 验收必答（见 §9 P1 验收⑤）——切分点未落实前 P1 不结项。
3. **报告侧必须标注**：`formatMatrixSummary` 行 + 文件头注记扩一句（与序列设施 F1/F2 的"下界"注记同格式，`oracle-free-harness-metrics.md:106`）；
4. **状态是否可重推（口径先例）**：intent 层的处置是——`intent?{}` / `intentVerdict?{}` **不进 `planStateSignature`**（签名是 `PbViewState` 的函数，与计划记忆无关），"意图状态必须由同一 trace + 同一决策序列在 replay 侧用同一状态机重新推导"（`trace.ts:293-295`；`oracle-free-harness-metrics.md:101`）。**`script` 键照抄这条先例**：
   - `script?{}` **不进** `planStateSignature`；
   - 游标**可从 trace 重推**：`advance` 事件序列 + §4.2 的确定性算法（`step_miss`/`checkpoint_fail`/`abort`/`exhausted` 都在 trace 里）⇒ 与 intent 指针同级的"可重推但不可静态求值"；
   - 推论：**静态回放的坑不是"重推不出来"，而是"回放本来就没有候选列表"**——两者是不同的限制，文档里不得混说。

---

## 6. 与 author / reflect 提示词的接入点

### 6.1 片段与占位行

插入点全部采用仓库既有的"**条件片段 + 独占一行占位符**"模式（`plan-prompts.ts:60-75` 记录了口径与 sha 参照值纪律）：

| # | 新片段 | 插入点（占位行） | 内容 |
|---|---|---|---|
| ⑩ | `prompts/intent-script.md` | `prompts/mesh-v2-spec.md` 末尾新增 `@@INTENT_SCRIPT@@` | `script` 的完整 schema + 三个策略值的定义表 + **数组序破例声明** + 与 flags 的分工 + 两个正反例（§3.2 的两个示例） |
| ⑪ | `prompts/intent-script-advice.md` | `prompts/author-system.md` 的 `# Planning advice` 列表续写（`@@INTENT_SCRIPT_ADVICE@@`，`separator = ""` 的列表续写形态，照抄 `@@SEQUENCE_ADVICE@@` 的处置，`author-system.md:54`；拼接见 `plan-prompts.ts:236-246`） | 四条写作纪律（见 §6.3） |
| ⑫ | `prompts/reflect-script-readout.md`（P2） | `reflect-system.md` / `reflect-system-engine-only.md` 的 Decision-point evidence 节 | 怎么读 `script` 键与 `…:script:<k>` 的约束 miss（§5.3 的附加读法） |

**嵌套门控**：`intent-script.md` 只可能出现在 `mesh-v2-spec.md` 内部，而后者本身只由 `--strategy-form v2` 填充（`plan-prompts.ts:248-256`、`:443-456`）。⇒ `script` 片段的生效条件 = `strategyForm === "v2" && optionSequences === "on"`；`v1` 或 `optionSequences === "off"` 时，`@@INTENT_SCRIPT@@` **连同其行尾一起删除**——机制是既有的 `fillSequenceSection(template, placeholder, null)` 分支（`plan-prompts.ts:337-345`，off 态 `<占位符><EOL>` → `""`），调用点形如 `plan-prompts.ts:411-416`（`@@MESH_AUTHORING@@` 那一处）。这意味着 `optionSequences` 的**校验函数签名也要多一个形参**（建议 `planSchemaSpec(sequenceFields, strategyForm, optionSequences)`，`plan-prompts.ts:443`），且每加一个形参都要重钉 sha 参照值（`:347-356` 的约定）。

### 6.2 旗标设计：`--option-sequences on|off`

```ts
/** 选项序列开关（`--option-sequences on|off`；缺省 "off" = 今日形态逐字节不变）。 */
export type OptionSequencesMode = "on" | "off"

export function parseOptionSequencesMode(value: string | undefined): OptionSequencesMode {
  if (value === undefined || value === "off") return "off"
  if (value === "on") return "on"
  throw new Error(`--option-sequences 只接受 on|off（本次 ${JSON.stringify(value)}）`)
}
```

| 决定 | 取值 | 理由 |
|---|---|---|
| 默认 | **`off`** | 这是一个**全新**的表达面，需要自己的 A/B 证据；默认 off ⇒ 现有 v2 臂的系统提示词 **sha 严格不变**（与 `--sequence-fields` 默认 on 的差异是刻意的：后者是已经过一轮 A/B 的设施；这里是同一份文档里必须写明的非对称性） |
| 接入点 | `plan:author` / `plan:reflect` / `plan:validate` 三个 CLI（对照 `--sequence-fields` 的 `run-plan-author.ts:212, 241, 245-246` 与 `validate.ts:107` 的调用口径） | 与既有旗标同族 |
| 提示词作用 | off ⇒ ⑩⑪（以及 P2 的⑫）两个占位行连同行尾删除 | 对照 `plan-prompts.ts:243-244`："off 态：两个占位行连同行尾一起删除 → 系统提示词逐字节等于改动前" |
| 校验作用 | off ⇒ `validateGamePlan(..., { optionSequences: false })` 把 `script` 按**未知键**拒收 | 与 `sequenceFields: false` 的拒收通道逐字同形（`validate.ts:100-113`、`:607`、`:646-648`） |
| `plan:batch` | **不接该旗标**（`PlanValidationOptions.optionSequences` 默认 `true`） | 保证含脚本的新树与既有旧产物**都能批跑**（对照实验前提；口径 `oracle-free-harness-metrics.md:107`；旧产物根本不含该键，自然无影响） |
| 验收（机械证明） | `(strategyForm=v2, optionSequences=off)` 下 author / reflectOracle / reflectEngineOnly 三条 sha **等于本轮改动前**；`on` 臂重钉新参照值 | 照抄 `cli/plan-prompts.test.ts` 的 `OFF_BASELINE` / `ON_BASELINE` 双参照值手法（`:495-560`、`:729-830`） |

**实验面声明（v2 门控面，评审修订新增）**：`script` 住在 `PlanIntentV2` 内，而默认起草路径 `--strategy-form v1`（`plan-prompts.ts:200-205`）下整个 V2 段（含 `mesh-v2-spec.md` 与嵌套的 `@@INTENT_SCRIPT@@`）不进提示词、user 指令字面写 "Write a GamePlanV1"（`run-plan-author.ts:465-466`）。⇒ 方案 B 的可用面 = `--strategy-form v2` 臂的**子集**；v1 存量管线与 v1 产物**完全用不上** `script`（这同时是兼容性的保证：v1 路径下连提示词都没有，自然不会产出该键）。**P1 的 A/B 编排必须显式开 `--strategy-form v2`**（否则 `on|off` 两臂的提示词逐字节相同，脚本片段根本不出现，实验退化为空跑）。

### 6.3 author / reflect 提示词条文清单（写作纪律）

**author 侧（⑪，四条）**：

1. **脚本是"这一条线"的显式承诺，不是"每步都必须成功"**：能用 `rules` 写的单点策略不要写进 `script`；写脚本的唯一理由是**步骤之间有顺序依赖**（setup → payoff）或**需要步级中止**（Bidirectional Decoding 的中途纠偏问题，arXiv:2408.17355）；
2. **脚本只有 2–4 步**（超过就说明该拆成两个意图 + 一条 `next` 边）；**每一步都必须能被 `checkpoint` 观测**（`milestone` 的可观测性纪律平移，`anchor-system.md:62`），否则 `on_checkpoint_fail` 永远没有机会触发（校验口径：>4 步 warning、>8 步 hard error，见 §8.2）；
3. **`on_step_miss` 默认 `abort` 是安全默认，不是推荐默认**：卡/技能类步骤通常应写 `fallback-to-rules`（"现在做不了就交给局部规则，稍后重试"）；只有"这一步失败整条线就没了"时才用 `abort`。
4. **Keep the script — do not delete the script to satisfy rule economy**：`# Rule economy` 与 repetition lint 的合并压力**不适用于** `script.steps`；脚本步与 `rules` 的 then 相似**不是**删除脚本的理由（脚本的步序与 checkpoint 是规则表达不了的）。若脚本真的退化成了单步规则，正确做法是**降级回 `rules` 并删除整个 `script` 键**，而不是留着只剩一步的脚本。（口径照抄 phases 反条款的先例：`plan-prompts.ts:146` / `decision-discipline.phases.md:1`；评审修订：预防 phases 反条款修复过的同类副作用——经济性压力把结构当冗余删掉。）

**author 侧（⑩ 内的一条铁律）**：`script.steps` 是 V2 里**唯一**数组序有含义的地方；其余 V2 数组（`intents[]` / `next[]`）**仍然无含义**（`mesh-v2-spec.md:23`）。

**reflect 侧（P2 的⑫）**：

- 读 `intent:<id>:script:<k>` 键时**先看该步的策略**：容忍型（`next-step` / `fallback-to-rules`）的 constraint-miss 优先怀疑"过滤条件太紧"；`abort` 型的 constraint-miss 才读作"脚本死在这里"；
- **不得**据 `thenMiss` 把脚本步删掉（与"不得据 availability 收紧 when"同纪律，`oracle-free-harness-metrics.md:114`）；
- 修脚本的合法手段：改 `checkpoint`、改 `on_step_miss` 策略、把该步降级回 `rules`；**不是**加优先级（脚本步没有优先级）。

---

## 7. 与路线 A（门控搜索）和文献的边界

### 7.1 本方案不做模拟、不做搜索（逐条声明）

| A 会做 | B（本文） |
|---|---|
| 生成 `determinization` 采样隐藏信息（`src/mcts/determinization.ts`） | **不做**。脚本只读玩家视角可见字段（`fields.ts` 白名单，对手手牌内容物理不可见，`sequence-fields.md:25`） |
| 跑引擎转移展开搜索树（`src/mcts/engine-step.ts` / `bounded-searcher.ts`） | **不做**。零新引擎调用；执行路径仍是"候选列表 + 纯函数匹配" |
| 在多个候选动作之间按叶值排序（beam / PUCT） | **不做**。`then` 匹配多个候选时沿用既有 tie-break（preview 伤害 → `prefer_reaction` → 引擎候选序，`action-match.ts:639-660`） |
| 以运行时族分桶控制搜索宽度（`mcts/action-grouping.ts:17-43` 的 `lethal` / `reaction_cash` / `energy_build` / … 十个族） | **不做**。注意区分：`action-grouping` 的族是**运行时从 preview 信号推导的分桶**（用于渐进加宽保持每族至少一个代表），**不是**作者写的脚本；两者只是都叫"把动作分组"，含义无关 |

### 7.2 什么时候该用 A 而不是 B（不可脚本化的局面）

B 的天花板是"**作者赛前能写死的那部分**"。以下局面 B 结构性无能，属于 A（或 A+B 混合）：

1. **取决于对手隐藏手牌的抉择**（赌不赌对手有解牌）——B 只能写成规则里的概率字段（`opp.hand.hasCardP.*`，`plan-schema-spec.md:13`）或 threat 上界（`:16`），不能"算一下再决定"；
2. **同一局面下多条线的排序**——B 只能写一条（或写多条规则让 first-match 决定），无法回答"这两条线在这个局面哪个期望更高"；
3. **组合爆炸的次序**——当"可支付动作 × 目标 × 骰子分配"的合法序数远超作者可枚举时（巨型离散动作空间是七圣召唤的第一性难点，`lookahead-planning-literature.md:165`）；
4. **需要评估对手响应链**——例如"现在开大是否会被对手下一动换人躲掉"。B 只能用 `opp.threat.*` 这类**上界/概率估计**做防御性规则（`plan-schema-spec.md:16` 的成本口径与下偏说明），无法真正模拟（`bounded-searcher.ts:53-70` 的 `maxOppDepth` 正是干这个的）；
5. **开场/重投等"一次性、候选少但影响大"的点**——文献调研的结论就写着"只在关键分叉点（选人、重投、终结技回合）启用"前瞻（`lookahead-planning-literature.md:175`）。

### 7.3 与既有搜索设施的接口（未来，不在本提案范围）

- 脚本步是**天然的宏动作单元**：一步 = 一个 `ActionSpecV1` + 门槛 + 策略，正好是 macro-action MCTS（arXiv:1807.09530）要的"以宏动作展开"的表示（`lookahead-planning-literature.md:187` 已把 intent 层认作 option 形态，本文把它的**内部**也补齐）。
- 若将来接 A：**只应在"该脚本已被作废/耗尽、或 checkpoint 连续失败"的决策点上**启用搜索（即把搜索当作脚本的 fallback 升级），而不是每个决策点都搜——这既省算力，也保住两个方案的单变量可分性。
- **oracle-free 红线**：A 的叶子评估若引用 ISMCTS/NN 回算产物，即触犯 `oracle-free-harness-metrics.md` 的泄漏禁令（`lookahead-planning-literature.md:189`）。B 天然不触线（零外部读数）。
- **评估顺序建议**：先按文献调研第 5 条量"无搜索强打分"的上限（B 属于这一侧），把 A 当消融项——这样两个自变量不会互相污染。

---

## 8. 风险与开放问题

### 8.1 序列僵化 / 对手响应不可脚本化（最高风险）

- **前作已经踩过**：`archive/v25-mcts-long-horizon.md:35` 的批判原文——"**问题**: 意图可变。对手一回合杀掉前台，'R2设场'计划直接作废。macro-action **刚性过强**"，其改法是"软承诺替代硬计划"（`:37-44`，用意图概率分布 + 每步重算）。
- **本方案的结构性缓解（不是靠劝告）**：A–C（判定 / 边 / 多入口）在每个决策点**先于**脚本执行（`plan-player-io.ts:775-777`；`intent-machine.ts:149-201`）⇒ 对手把局面打崩时，`interrupt_when` / `fail_when` / `horizon.max` / `next` 边照常先接管，脚本**没有能力**阻止意图退出。
- **残留风险**：脚本仍会"硬撑到底"——只要判定不触发，它会一直尝试同一步（`fallback-to-rules` 的含义就是重试）。因此提示词必须要求"脚本每一步都要有能失败的 checkpoint"（§6.3 第 2 条）。
- **待验证**：是否需要"僵化保护"（例如连续 N 次 `checkpoint_fail` 自动 abort）——**倾向不做**（那是隐式配额，与 `sequence-fields.md:29` 的"ordering, never a quota"纪律冲突）；若要，应是显式字段（如 `max_checkpoint_failures`）而不是内部魔法。

### 8.2 LLM 写长序列的出错率

- 仓库现有证据：r8 的"**3/4 线连尝试都没有**"（`oracle-free-harness-metrics.md:313`）说明**表达成本**已经足以让模型放弃；`§7.1` 的 `salvage` / `fellBackToAttempt` 计数器（`game-plan-v1.ts:265-...` 的 `sampling.salvage`/`fellBackToAttempt`）说明"写不合法"是**常态**而非例外。
- 缓解：① 双层闸：**>4 步非阻断 warning（提示拆意图）、>8 步 hard error**（评审修订，原"待定"就此定案；warning 文案须指向"拆成两个意图 + `next` 边"的出路）；② P3 的机械编译（author 不用手写，从它**已经写的** `comboLines` 派生，§9）；③ 校验必须把"写歪"变成**可读 issue**（§3.5），而不是静默 no-op（这是 #13/#14 拒绝未知键的理由）。
- **待验证**：真实模型在 `--option-sequences on` 下写出合法脚本的比例（这项必须实测，不能靠估计）。

### 8.3 校验复杂度

- 新增校验 #13–#21 与既有 #1–#12 同处 `validateIntents`（`validate.ts:969-1137`）；`intentStructuralIssues`（`:1178`，patch 合并后的**无 ctx** 结构腿）也必须加脚本结构腿，否则 patch 可以绕过形状校验（该函数的注释已声明这条分工，`:1166-1176`）。
- **迭代清单（必须逐个检查"是否要加脚本腿"）**：`collectRuleKeys` / `intentLocalRulesOf`（`rule-key.ts:177-233`）、`pattern-stats.ts`（规则池只走 global + phases + intent，`rule-key.ts:150-157`）、`mesh-stats.ts` 的逐意图 `rules [...]` 表（`oracle-free-harness-metrics.md:327`）、`fields-lint.ts` 的 8 类（`:129`）、`ablate-criteria.ts` / `run-plan-ablate.ts`（按 rule 消融）、`plan-patch.ts` 的意图层 op（`revise_intent` 会整字段替换 `rules`——`script` 是否一起被替换？**待定**：P1 建议 `revise_intent` 保留 `script`（不整删），并新增 `revise_script` op 属 P2）、`plan-graft.ts`（跨计划嫁接时 `script` 的归属）。
- **待验证**：`plan-patch.ts` 的 `intentStructuralIssues` 调用点在合并后是否真的拦得住"脚本步引用不存在的卡"（需要牌表 ⇒ 完整 validate，`:1168-1172` 已声明这一局限）。

### 8.4 与 intent 局部规则链的优先级混淆

- 现状：局部规则**整体前置**到 floor 链之前（local-first，`rule-chain.ts:104-118`）；本提案把脚本步放在**局部块的头**（脚本 > 局部规则 > 相位/全局规则）。
- 混淆风险：作者以为"脚本是补充"，实际它是**最高优先**。⇒ 提示词必须一句话说死：**"进入脚本的每一步都排在该意图的 `rules` 之前；你要先想清楚脚本步失败时交回哪条规则。"**
- **待验证**：`pattern-stats` 的 P2「克隆家族」判据（同 then 多份）会不会因为"脚本步的 then 与某条 rules 的 then 相同"而误报（脚本退化为规则时这是**正常**写法）。建议在 P2 显式豁免脚本步。

### 8.5 其他开放问题

| # | 问题 | 当前倾向 |
|---|---|---|
| 1 | 脚本步是否应允许 `sets` / `setsTurn`（脚本与旗标的**双向**桥）？ | P1 **不允许**（步不是 `DecisionRuleV1`；跨意图交接交给 `next` 边）；P2 再议——**待验证**：是否真有"脚本中途把进度发布给另一个意图"的需求 |
| 2 | 是否给步加 `assert_after`（本步**之后**的状态断言，对应 `milestone.at: "after"`）？ | P1 不做（`checkpoint` 放在下一步已经能表达同一件事，少一个键面）；P3 编译时若发现含义丢失再加 |
| 3 | `on_abort`（脚本作废后是否顺手触发一条边）？ | P1 不做（越权风险）；P2 再议 |
| 4 | 步上限取多少？ | 步上限已定案（>4 warning / >8 hard error，§8.2）；本行只保留开放问题：P2 实测后是否需要回调阈值与 warning 文案 |
| 5 | 是否需要"脚本骨架"（`# Intent mesh skeleton` 顺带机械推荐脚本）？ | 倾向 P3 做（与"从 `comboLines` 编译"同一套机械面） |
| 6 | `planStateSignature` 是否真的能保持不变？ | **待验证**：`intent?{}` 的先例（`trace.ts:293-295`）说明"不进签名"是可行的；实现时须跑 `sig-backfill` 的往返一致性（`oracle-free-harness-metrics.md:123`） |
| 7 | `--option-sequences` 默认 off 还是 on？ | 建议 **off**（见 §6.2 的非对称性说明），首个实验臂开 on |
| 8 | 与 `--strategy-form v1` 的组合 | `script` 只在 `GamePlanV2` 下有意义（V1 计划 `validateGamePlan` 整块跳过意图校验，`validate.ts:930`）；`option-sequences on + strategy-form v1` 应当**不拼任何脚本片段**（片段嵌在 `mesh-v2-spec.md` 里，自然不出现），但**校验侧仍会接受** `script` 键（V1 计划本就没有作用域）——**待验证**：是否需要在该组合下给一条非阻断 warning |
| 9 | 可重复 combo（burst 完再充能再 burst）需要意图退出重进才复位游标，须用 `next` 边绕圈，写法啰嗦；是否给 `after_exhausted` 加 `"restart"`（耗尽即复位游标重跑）？ | P1 不做（P1 无 `after_exhausted` 键面）；P2 连同放开全部策略值时一并决议——"爆发循环"是真实牌组模式，用边模拟循环的成本需在 P2 实测 |
| 10 | reflect 侧恒 v1（`plan-prompts.ts:250-251`：reflect 的 system prompt 无意图层说明），`script` 会继承"V2 结构在反思环路无提示面"的摩擦：模型看得到 `script:*` 的 trace 读数（P2 的⑫只解决怎么读），却没有 schema 文档可参照着修。是否给 reflect 注入压缩版 script schema 段（author 侧⑩的精简版）？ | P2 决议；倾向做——否则 patch 期对 `script` 的修订只能靠既有 `revise_intent` 整字段替换盲写，出错率可预期地高 |

---

## 9. 分期实施建议

> **落地状态（2026-09-30 结束）**：P1 / P2 / P3 **均已实现并终审**（P3 终审 77 files / 2059 tests 全绿、tsc 0 错误）。实验结论一行：A/B 双模型 **0/27 零采纳**（ds 0/18 + qm 0/9，投递逐字证实）＋ 强制探针 **6/6** ⇒ **写得出但不写（意愿问题，不是能力问题）**；qm 批另测到 on 臂 **r0 池化 −66.7pp** 的提示词负担效应（reflect 一轮自救；含骨架段与 ⑪⑫ 增补，打包效应、未做三项分离）。产物 = `output/option-seq-ab-20260930/`（ds）、`output/option-seq-ab-qm-20260930/`（qm）、`output/option-seq-probe-20260930/`（强制探针）；口径见 `../oracle-free-harness-metrics.md` §5.7c / §10.40。

### P1（最小可行：单 intent 单脚本 + abort-only）

**范围**：`script.steps[]`（`id?` / `then` / `reason` / `checkpoint?`），`on_step_miss` 与 `on_checkpoint_fail` **只接受 `abort`**（写别的值 ⇒ `unknown value` 硬错），无 `after_exhausted`（固定"耗尽交回局部规则链"）。

| 件 | 位置 |
|---|---|
| 类型 | `game-plan-v2.ts` 新增 `ScriptStepV2` / `PlanScriptV2`，`PlanIntentV2.script?` |
| 状态 | `intent-machine.ts` 的 `IntentSlotState` + `emptyIntentSlot` + `resetIntentSlot` + 新导出 `resolveScriptSteps`（纯函数） |
| 链 | `rule-chain.ts` 的 `ChainLayerSpec.scriptSteps?` → 局部块头 |
| 执行 | `plan-player-io.ts` 的 D 步 + 主循环两处脚本分支 |
| 归因 | `rule-key.ts` 的 `formatRuleKey` / `parseRuleKey` / `collectRuleKeys` 加 `script` 形态；`trace.ts` 的 `matchedRule.scope` + `script?{}` |
| 校验 | #13 / #14 / #15 / #16 / #17 / #19 / #21（+ #20a/warning） |
| 提示词 | `intent-script.md`（⑩）+ `intent-script-advice.md`（⑪）+ `--option-sequences` 旗标（默认 off） |
| 验收 | ① `(v2, off)` 六条提示词 sha 不变；② 不含 `script` 的旧计划 trace 逐字节同值；③ `plan:batch` 不接旗标仍能装载含 `script` 的树；④ 异常注入用例：`checkpoint` 求值抛错 ⇒ fallback + `intent:exception:` note，不向引擎抛；⑤ 含 `script` 的计划跑 `plan:replay` 产出的 replay-report 中，`script:*` 键不出现 `hits=0`/`thenMiss=0` 的假死行（脚本键已从回放声明键集排除）；附录 B 第 3 条的切分点已落实 |

### P2（checkpoint / skip）

- 放开全部策略值（`next-step` / `skip-step` / `fallback-to-rules`）+ `after_exhausted`；
- 步 `id` 进 trace 的 `script.id`；
- `# Intent mesh` 段新增 `scripts:` 子节（逐意图/逐步一行：`hits / thenMiss(av,pf,c) / step_miss / checkpoint_fail / abort / exhausted`），实现复用 `mesh-stats.ts` 的同一聚合（`oracle-free-harness-metrics.md:326` 的"单一实现"纪律）；
- `fields-lint` 新增脚本类（"脚本步 then 与局部规则重复" / "checkpoint 恒真" / "脚本尾部不可达"）；
- 回放侧的排除逻辑与"下界"注记；
- reflect 片段⑫与 `ruleRefWarnings` 的脚本键纳入；
- **单变量 A/B**：`--option-sequences on|off` 双臂，同模型同 deck 同 seed（照抄 `impl-spec-5-anchor-experiment` 的编排形态）；读 `coverage` / `fallbackRate` / `perRuleHits[script:*]` / `thenMiss` 三分 / 胜负。

### P3（author 从 `comboLines` 自动编译）

- 新增机械编译器（建议放 `src/runtime/plan-oneshot/script-compile.ts`，纯函数，**不**调用 LLM）：
  - `steps[].action == "playCard"` + `cardDefId` ⇒ `then: {action_case:"playCard", card_def_id}`；
  - `steps[].action == "useSkill"` + `skillDefId` ⇒ `then: {action_case:"useSkill", skill_def_id}`；
  - `steps[i].milestone.when`（`at != "before"`）⇒ `steps[i+1].checkpoint`（**只做这一个方向**，§3.6 的合取/字段方向论证）；
  - `steps[i].milestone` 记 `"before"` ⇒ `steps[i].checkpoint`；
  - 自由文本 `action` / 无法匹配的 defId ⇒ **跳过并落 note**（`mesh-skeleton.ts` 的"notes 是显式空白"纪律，`mesh-authoring.md:27`）；
  - `completeWhen` ⇒ **待定**（AND-list 不能直接落 any-hold 的 `success_when`，`:64` 与 `mesh-v2-spec.md:27` 的含义冲突需先决议）；
- author 侧：`comboLines` 编译产物作为 `# Intent mesh skeleton` 的并行建议段注入（同通道、不占模块预算，`oracle-free-harness-metrics.md:313-320`），旁档落 `<out>.script-skeleton.json`；
- **不做的**：不自动采纳（骨架是建议，`mesh-authoring.md:16`"adoption is measured, deletion is not penalised"）。

---

## 附录 A：本文档读过并引用的关键文件

| 文件 | 用途 |
|---|---|
| `packages/gi-agent/src/runtime/plan-oneshot/prompts/mesh-v2-spec.md`（32 行） | intent 层现行 schema 全键面（`:6-20`）、顺序无含义（`:23`）、入口/边/判定/horizon 含义（`:25-28`）、local-first（`:29`）、V1 等价（`:30`） |
| `.../prompts/plan-schema-spec.md`（54 行） | "policy, not a script"（`:3`）、`when`/`then` 封闭集（`:4-27`）、fallback 代价（`:36`）、`declareEnd` 纪律（`:42-46`）、两个占位行（`:53-54`） |
| `.../prompts/sequence-fields.md`（79 行） | 旗标/动作史/实体字段/`anyOf`（`:5-27`）、序列写作纪律（`:29-37`）、慢动作交权陷阱（`:32`）、六条示例（`:41-79`） |
| `.../prompts/sequence-advice.md`（1 行） | author 侧"多步铺垫"建议条 |
| `.../prompts/anchor-system.md`（68 行） | `comboLines` 与 `killMath` 的机检契约（`:32-38`、`:58-62`）、milestone 可观测性禁令（`:62`） |
| `.../prompts/mesh-authoring.md`（28 行） | V2 三条纪律（`:9-11`）、horizon 闸含义（`:20-22`）、骨架用法（`:24-28`） |
| `packages/gi-agent/src/runtime/plan-oneshot/game-plan-v2.ts`（128 行） | `PlanIntentV2` 全字段（`:67-101`）、`GamePlanV2`（`:104-108`）、`IntentTransitionReasonV2`（`:42-52`） |
| `.../game-plan-v1.ts`（349 行） | `TuningDiscardSpecV1`（`:112`）、`ActionSpecV1`（`:128-170`）、`DecisionRuleV1` + `sets`/`setsTurn`（`:172-195`）、`GamePlanV1`（`:265-...`） |
| `.../intent-machine.ts`（221 行） | `IntentSlotState`（`:60-65`）、`stepIntent` A–C（`:132-206`）、`noteActionConsumed`（`:213-215`）、`resetIntentSlot`（`:218-221`） |
| `.../plan-player-io.ts`（1616 行） | 决策主流程（`:706-889`）、主循环（`:809-865`）、计数提交点（`:828-829`、`:867-870`）、fallback 含义大注释（`:891-938`）、`runIntentStep` + 异常自愈（`:1326-1418`） |
| `.../rule-chain.ts`（136 行） | `combinedChain` 层主序与 local-first（`:98-135`）；`ChainLayerSpec`（`:71-89`） |
| `.../action-match.ts`（758 行） | `candidateMatchesSpec`（`:398-461`）、`classifyThenMissKind`（`:532-600`）、`thenMissSubsetOf`（`:618-629`）、tie-break（`:639-660`）、`summarizeAction`（`:663-758`） |
| `.../trace.ts`（570 行） | `PlanTraceEntry`（`:89-310`）、`matchedRule` 形状（`:107-123`）、`intent?{}` 不进签名（`:293-303`）、`finalize` 计数（`:486-562`） |
| `.../rule-key.ts`（234 行） | `RuleScope`/`RuleLayer`（`:41-43`）、`formatRuleKey`（`:83-97`）、`parseRuleKey`（`:106-147`）、`intentLocalRulesOf`（`:177-198`）、`collectRuleKeys`（`:209-233`） |
| `.../validate.ts`（2047 行） | `PlanValidationOptions`（`:100-113`）、intent 校验 #1–#12（`:928-1137`）、`intentStructuralIssues`（`:1166-1230`）、`validateGamePlan` 入口（`:1294-1300`） |
| `.../plan-replay.ts`（1694 行） | 信息纪律与"then 候选匹配不可静态求值"的文件头声明；序列设施下界口径 |
| `.../cli/plan-prompts.ts`（643 行） | 占位符机制与 sha 参照值纪律（`:60-110`）、旗标与片段（`:113-256`）、拼接（`:381-456`） |
| `.../cli/run-plan-author.ts` | 旗标清单与解析（`:212`、`:241`、`:245-246`） |
| `packages/gi-agent/src/runtime/search/bounded-searcher.ts` | 路线 A 的 beam search 与对手模拟（`:35-42`、`:53-70`） |
| `packages/gi-agent/src/mcts/action-grouping.ts` | 运行时动作族分桶（`:17-43`），用于区分"族"与"脚本" |
| `packages/gi-agent/src/mcts/ismcts.ts` | 引擎精确 ISMCTS 的定稿设计（文件头） |
| `packages/gi-agent/docs/oracle-free-harness-metrics.md`（1165 行） | §3.2（`:64-126`，含 trace 键面、thenMiss 三分、序列设施、V2 intent、静态回放）、§3.3（`:127-160`，计数与"不新增计数字段"的先例）、§5.7b/§5.7c/§5.7d（`:293-333`） |
| `packages/gi-agent/docs/plans/lookahead-planning-literature.md`（199 行） | §2（`:37-54`）、适用性总结（`:163-178`）、资产映射（`:181-191`） |
| `packages/gi-agent/docs/plans/2026-09-15-strategy-mesh-unification.md` | intent 层设计定稿的章节与编号体系（§3.4 的 #1–#11、§4 执行行为、§5 起草、§6 测量） |
| `packages/gi-agent/docs/archive/v25-mcts-long-horizon.md` | 内部前作：方案 A「回合级 Macro-Action」与其刚性批判（`:32-44`） |

## 附录 B：标注了"待验证"的点（实现前必须落实）

1. §3.5：#16 的"抽公共 `validateThenSpec`"——`validateRule` 的形参表在 `validate.ts:690-699`，then 校验块从 `:713`（`ACTION_CASES` 判定）开始。**待验证**的是：把这一段抽成独立函数后，**issue 的产生顺序**是否与今天逐条一致（既有 `validate.test.ts` 的用例依赖 issue 序列），若不一致则必须保留薄包装、只让脚本步复用，不得重排。
2. §3.5 / §8.3：`plan-patch.ts` 的 `intentStructuralIssues` 结构腿不加脚本校验时，"脚本步引用不在牌表的卡"是否真能被合并后的完整 validate 拦住。
3. §5.1：`collectRuleKeys` 同时服务 trace 白名单与回放矩阵的两用冲突——脚本键要"进前者、出后者"，具体切分点须以 `plan-replay.ts` 的调用点为准。（评审修订：已升格为 P1 验收⑤，不再是可延后的验证项。）
4. §5.3 / §5.2：reflect 是否真会把容忍型脚本步的 constraint-miss 读成死脚本；若要补读数，形态必须是"不参与 `constraint = thenMiss − av − pf` 换算"的并列读数。
5. §5.4 / §8.5#6：`script` 键不进 `planStateSignature` 后，`sig-backfill` 的 lean 模式往返是否逐字节成立（先例是 `intent?{}`，但需回归）。
6. §6.2：`(strategyForm=v2, optionSequences=off)` 六条 sha 参照值的重钉值与复现命令（须在实现批里给出）。
7. §8.1：是否需要"连续 checkpoint 失败自动 abort"——倾向不做，若做必须是显式字段。
8. §8.2：真实模型在 `on` 臂写出合法脚本的比例、平均步数分布（步上限本轮已定案 >4 warn / >8 hard；该读数用于评估是否需要**回调**阈值，而非定取值）。
9. §8.4：`pattern-stats` 的克隆家族判据是否会因脚本步与规则同 `then` 而误报。
10. §8.5#8：`option-sequences on` + `--strategy-form v1` 的组合是否需要非阻断 warning。
11. §9 P3：`comboLines[].completeWhen`（AND-list）落到 `success_when`（any-hold）的含义换算方案未定。
12. §3.2 示例 2 的 `opponent.active.aura == "pyro"` 是字段名语法（`plan-schema-spec.md:8` 的 aura 值集合 `none/cryo/hydro/pyro/electro/dendro/cryo_dendro`）；**待验证**：`apply_aura` preview 造成的附着（`action-match.ts:268-276`）与"下一决策点读到的 `opponent.active.aura`"之间是否存在结算时序差（若有，示例应改成更保守的观测字段）。
