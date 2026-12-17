# 环境随机分岔与精确期望值（B7-a）

本文件是 `chance-node.ts`（结构与 EV）、`chance-models.ts`（精确概率模型与预算）、`chance-executor.ts`（执行层与 trace）的实现口径。契约级决策见 [2026-11-08-plan-randomness-and-seat-contract.md](../../../docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md)；对手混合策略（B7-b）见 [mixed-strategy.md](./mixed-strategy.md)。

## 一句话

给出随机结果到来之后的分支结构，按精确概率算期望值，并把结果接到实际选点上；叶子只能是引擎事实或显式 LLM 先验。不抽样、不搜索、不接任何价值回算产物。

## 三层构成

| 层 | 文件 | 职责 |
|---|---|---|
| 结构 + EV | `chance-node.ts` | 三类节点、概率完备性与分支覆盖校验、递归 EV、分支匹配 |
| 精确模型 | `chance-models.ts` | 版本化的骰面/抽牌/座位模型 + 计算预算（拒收而非抽样） |
| 执行 | `chance-executor.ts` | 决策点求值、选点、拒收/回退、trace 落盘 |
| 接线 | `plan-player-io.ts`（`chanceOverrideOf`） | 模型输入取数、实际分支/规则键回填、trace 与 summary 落盘 |

## 节点结构

| kind | 作用 | 关键字段 |
|---|---|---|
| `chance` | 环境事件节点（骰面 / 抽牌 / 回合首位玩家） | `event{kind,model,version,targetDefId?,drawCount?}` + `branches[]`（末条必须是无条件兜底） |
| `decision` | 候选间按 EV 择高 | `candidates[{id,continuation}]` + 可选 `tieOrder` |
| `leaf` | 收益端点 | `leaf{source,terminalScoring?,factName?,prior?}` |

`targetDefId` / `drawCount` **只对 `draw` 有意义**：抽牌模型回答的是"抽到目标牌几张"的分布，必须声明目标牌（命中口径）与一次抽几张，否则"剩余副本数"落不到具体 defId 上。两个键都可缺省（装载期只校形态：写了必须是正整数、只能出现在 `draw` 事件上），缺省时该事件在执行期永远 `unavailable-input`——不猜目标牌、不把"任意一张"当命中。

`branches[].when` 用计划同一套封闭字段词表（`WhenConditionV1`），经 `chanceWhenEvaluator` 用 `PlanFieldContext` 求值；求值器拿到的是**被考察的那条分支**（不是首条分支），分支专属判据因此不会张冠李戴。

## 分支覆盖（B11）

概率总和 = 1 只说明**概率分配**完备，不说明**条件覆盖**：如果所有分支都带 `when` 而它们在当前世界全为假，节点算出的 0 表示"作者没写这个世界"，不是"这个世界收益为零"。两者在上层 `decision` 里都表现为"各候选 EV 并列 0"，进而按 `tieOrder` / 声明序误选，从而覆盖规则的选择。

因此每个 `chance` 节点必须满足三条可静态判定的结构约束，与概率完备性**并列**而不是它的替代：

| 约束 | 判据 | 违反时的 issue |
|---|---|---|
| 存在兜底 | 至少一条分支无 `when`（缺省或空数组） | `<node>.branches`：缺少无条件兜底分支 |
| 唯一且无条件 | 无条件分支恰好一条，且就是最后一条 | `<node>.branches`：无条件分支必须唯一；`<node>.branches[last]`：最后一条分支带 when |
| 可到达 | 兜底之前没有别的无条件分支（执行期按声明序取首个命中） | `<node>.branches[i]`：兜底分支不可达；或"无条件分支必须是最后一条分支" |

判定在 `validateChanceNode` 内完成（单一校验入口），`validateGamePlan` 把路径映射成计划级 `chance.branches[…]` 后逐条报 issue。条件分支全部位于兜底之前；只有一条无条件分支的节点（概率 1）本来就满足契约，是最简单的合法形状。

**兼容边界（迁移清单）**：无 `plan.chance` 段的计划逐字节不变。含 chance 段的**两类旧形状不再合法**，须改成"条件分支 + 末尾唯一兜底"——① 多条无条件分支（旧夹具常见：`hit 0.5 / miss 0.5` 都不带 `when`，执行期永远命中第一条，第二条是死分支）；② 只有条件分支（旧夹具：`self.firstMoverThisRound == true / == false` 两条互补条件，世界不再其中时零覆盖）。仓内受影响的只有测试夹具（`chance-node.test.ts` / `chance-executor.test.ts` / `chance-wiring.test.ts`）与无 chance 段的计划，没有任何 `examples/` 或产物计划需要迁移。

## 期望值定义

```text
EV(chance)   = Σ probability(branch) × EV(continuation(branch))   // 只累计条件为真的分支
EV(decision) = max EV(candidate)                                    // 并列按 tieOrder，其次声明序
EV(leaf)     = utility(leaf)
```

任一分支或候选不可求值 ⇒ 整个节点 `EV = null`：不按 0 补齐，也不用剩余分支重新归一化。`null` 与 `0` 是两件事：前者是"不知道"，后者是"收益为零"。

## 精确概率模型（版本化）

| id | version | 事件 | 精确来源 |
|---|---|---|---|
| `uniform-dice-types/1` | 1 | `diceRoll` | 8 种元素骰均匀 ⇒ n 次掷骰按"逐类型出现次数"做多项分布枚举 |
| `hypergeometric-draw/1` | 1 | `draw` | 已知牌表构成与剩余副本 ⇒ 超几何分布 |
| `engine-seat-fact/1` | 1 | `roundFirstMover` | 引擎事实（回合首位玩家已定）⇒ 两支 0/1，**不是 50/50** |

未注册的 model/version ⇒ 拒收（`unknown-model`），不给均匀分布兜底。枚举规模超过 `CHANCE_ENUM_BUDGET`（8192）⇒ 拒收（`budget-exceeded`），不静默降级成抽样。缺输入（无 diceCount / 牌表剩余副本不可用 / 无座位事实）⇒ 拒收（`unavailable-input`）。模型自检发现概率和不为 1 ⇒ 拒收而不是归一化。

预算参照值按**骰面事件的实战上界**重钉：`diceRoll` 的枚举规模是弱组合数 C(n+7, 7)，回合开始骰池 8 枚 ⇒ 6435，必须落在预算内（否则骰面模型在常规决策点永远被拒 = 等于没有这个模型）；9 骰 C(16,7)=11440 即拒收。`draw` 的枚举规模是 `min(副本数, 抽数)+1`，天然远低于预算。

`draw` 另有一条声明一致性校验：计划声明的 `drawCount` 与求值输入的抽牌数不一致 ⇒ `invalid-input`（不静默按输入值改写声明，也不按声明值改输入）。

## 校验（`validateChanceNode`）

事件种类在首版闭集内且 `model` 非空、`version` 为正整数；分支非空、id 唯一、每个概率落在 `(0, 1]`、总和 = 1（容差 `CHANCE_PROBABILITY_TOLERANCE` = 1e-9）；`roundFirstMover` 分支数不得 > 2；叶子来源闭集（`terminal` 必须声明 win/loss/draw 记分变换、`engineFact` 必须给事实名、`llmPrior` 必须是有限数）；continuation 有限且无环；`decision.tieOrder` 只能引用已声明候选；**分支覆盖**（上一节：末尾唯一无条件兜底、兜底可到达）与概率腿并列判定。

拒绝是节点级的：被拒的节点不得参加实时动作选择，而不是"降级成均匀分布"。

## 装载期与执行期的分工

装载期（`validateGamePlan`，因此 `loadPlanWithValidation` / `loadPortfolioWithValidation` 等入口全部经它）只做**结构校验**：概率完备性、**分支覆盖**、闭集、叶子来源、无环。`draw` 的可用性依赖运行期的牌表剩余副本数，装载时不可知，若装载期也按"不可见"判，任何含 `draw` 的计划都无法装载——那不是更严格，而是让 B7-a 无法执行。需要离线静态审计时显式传 `chanceDeckKnown: false`，装载期即按"不可见"拒收。

批次边界另有一道同位置的闸（与 B8 座位字段检查同址、同一理由）：`runPlanBatch` 在 0 局之前对 `plan` / `opponent` / `portfolio.general` / 每个 single / 对手 portfolio 跑**只读覆盖腿**（`chanceCoverageProblemsOfPlan`，与装载期同一实现），命中即抛错并给出 `来源 → chance.branches[…]` 路径。程序化调用方因此没有绕过装载校验的旁路；无 chance 段的计划不进这条腿。

可用性在执行期强制：`chance-executor` 在决策点调用精确模型，牌表不可用则拒收并回退。

## 执行层（`executeChance`）

三种结局，只有第一种改变选点：

| status | 含义 | 选点 |
|---|---|---|
| `applied` | 模型精确可用且 EV 全部可求值 | 采用 EV 最高的 `decision` 候选（并列按 `tieOrder`） |
| `unavailable` | 模型未注册 / 输入不可用 / 超预算 / 某分支 EV 不可求值 / 深度超限 / **零分支覆盖**（`no-branch-coverage`） | 不改变选点，走计划原有非随机路径 |
| `unresolved` | 随机结果到来后没有任何分支命中 | 不改变选点，走非随机回退 |

`executeChance` 本身只产出前两态（求值发生在结果到来**之前**）；第三态由回填阶段承载——见「结果回填」一节的 `fallbackReason = "unresolved-branch"`。状态联合里保留 `unresolved` 是为了让消费侧读到的三态词表稳定，不代表求值入口会返回它。

递归深度上限 `CHANCE_MAX_DEPTH`（32）：超过即拒收，不截断求值。

每次执行产出 `ChanceTraceRecord`，恒带以下字段：节点 id、事件种类、模型标识与版本、模型枚举结果数与本层预算、声明分支 id 与概率、各候选 EV、并列裁决后的选中候选、实际命中的分支 id、最终采用的规则键（由调用方回填）、回退原因（`unknown-model` / `unavailable-input` / `budget-exceeded` / `invalid-input` / `ev-unresolved` / `depth-exceeded` / `node-not-applicable` / `no-branch-coverage` / `unresolved-branch`）。零覆盖时另落增量可选键 `uncoveredChanceNodes`（条件全假的节点 id，按遍历顺序累计）；空即可省略，旧读数逐字节不变。

实际结果到来之后用 `resolveActualChanceBranch` 把观测状态映射回声明分支；无命中返回 `resolved: false`，调用方记 `unresolved_chance` 走非随机回退，不任取分支。

## 执行期接线（PlanPlayerIO）

随机段在**每个动作决策点**求值一次，位置在规则匹配之后、条目落盘之前（规则路径与兜底路径各一处，同一个私有入口 `chanceOverrideOf`）。`chooseActive` / `rerollDice` / `selectCard` 三类决策点不求值（它们的候选集与动作 slate 不同域，候选 id 约定无处落地），因此这三类条目不会出现 `chance` 键。求值上下文 = 决策时刻的 `PlanFieldContext`（与规则 `when` 同一求值器、同一封闭词表）：规则路径用**命中规则所属层**的上下文（`phaseId` = 该层 activePhase），兜底路径用本拍 state + 条目 `phaseId`。上下文缺席 ⇒ 不接管（没有视角就没有分支可判）。

三类事件的模型输入全部取**当下玩家视角的引擎事实**，缺任一项就交给模型层按 `unavailable-input` 拒收，绝不拿缺省值冒充事实：

| 事件 | 输入 | 取数 |
|---|---|---|
| `diceRoll` | `diceCount` | 本拍可见骰池枚数（`player[side].dice.length`） |
| `draw` | `deckSize` / `targetCopies` / `drawCount` | 内部 `GameState` 的我方剩余牌堆（只读**多重集计数**、不读牌序）+ 计划声明的 `targetDefId` 副本数 + 计划声明的 `drawCount` |
| `roundFirstMover` | `firstMover` | 回合开始的座位快照（B8，与 `self.firstMoverThisRound` 同源） |

`draw` 为什么必须走内部通道：对玩家暴露的视图里牌堆是暗牌（`pileCard` 的 `definitionId` 恒 0），据它推不出剩余副本数。剩余副本数本身是公开可推的量（牌表 − 手牌 − 已打出/弃置），所以读内部通道的多重集不越界；通道由 `SandboxRunner` 经 `attachGameContext` 注入，没有通道（例如脱离引擎直接驱动 IO）⇒ 拒收而不是猜。

接管纪律：只有 `applied` 且 `chosenCandidate` 是**合法候选的十进制下标**时才改写选点。下标域 = 引擎 `action` RPC 的**原始下标**（即 `validity === VALID` 的候选在 action 列表里的位置，不是 0..n 的稠密序号）；不在 valid 集里的下标一律不接管（fail closed）。`unavailable` 一律保持计划原有选点。

## 结果回填（实际分支与最终规则键）

环境结果在两处落地，都写进**同一条** `ChanceTraceRecord`（条目与 trace 共享对象引用，不需要回改历史条目）：

- **`actualBranchId`**：下一次决策点到来时用**当时的**玩家视角上下文把观测结果映射回声明分支（`resolveActualChanceBranch`，声明序首个命中）。没有命中 ⇒ 保持 `null` 并记 `fallbackReason = "unresolved-branch"`（= `unresolved_chance` 回退），**不任取分支**。最后一条决策点之后没有下一次决策点 ⇒ 保持 `null`，此时 `fallbackReason` 也不改写——"未回填"与"未命中"必须能从字段上区分。
- **`finalRuleKey`**：规则匹配路径回填 `ruleKeyOf(rule)`（与 trace `perRuleHits` 同一个拼键口径，两处读数可对账）；兜底路径没有规则 ⇒ 保持 `null`，不写 `"fallback"` 一类占位。

## 产物形状与 summary 消费

trace 条目上的 `chance` 是**增量可选键**：无 `plan.chance` 段（或本次未求值）⇒ 整键不存在，旧条目逐字节不变。逐局 `summary.chanceDecisions` 同样是增量可选键，只在本局有带 `chance` 读数的条目时出现，含：

| 字段 | 判据 |
|---|---|
| `total` / `applied` / `unavailable` | 按 `fallbackReason === null` 二分（`applied` 是唯一会改选点的一态） |
| `actualBranchResolved` | `actualBranchId !== null` |
| `actualBranchUnresolved` | 已回填且 `fallbackReason === "unresolved-branch"` |
| `byEventKind` / `byModel` / `byFallbackReason` | 键升序的计数（确定性落盘，不受执行顺序影响）；`byFallbackReason` 现在还会出现 `no-branch-coverage`（旧计划的零覆盖读数） |

消费纪律：这些是**执行读数**，不是胜率、也不是 EV 的替代；`unavailable` 占多数只说明"随机段没接管"，不得读成"随机段没有价值"。

## planId 契约

`GamePlanV1.chance?` 是增量可选键，缺省时序列化输入不变 ⇒ 旧计划 `planId` 逐字节不变。一旦出现，其全部内容（事件种类、模型标识与版本、分支条件与概率、continuation 结构、叶子收益与来源、并列顺序）都自动进入 `computePlanId` 的哈希，因为该函数只剔除 `planId` / `parentPlanId` / `derivedFromPlanId` / `createdAt` / `sampling`。

不进 `planId` 的：对局 raw seed、`deriveVersion`、派生种子、物理座位、对手身份、生成侧 sampling。运行期按公开状态算出的分支概率是执行读数，不写回计划。

## 与 D3 的边界

| | 回答 | 手段 |
|---|---|---|
| `microsearch.ts`（D3） | 这一步能不能执行（布尔） | 一次 `SimAdapter.step` |
| 本族模块（B7-a） | 随机结果后走哪条、候选期望孰高 | 精确概率枚举 + 递归 EV |

D3 的布尔结果不得当作 EV 或分支概率。"能执行"既不蕴含"值得执行"，也不蕴含"有多大概率赢"。

## 不做什么与已知边界

- **不做多步 rollout**：EV 在 `leaf` 处停住；分支之后不续推决策树（`continuation` 只能是 chance/decision/leaf，不接引擎步进）。
- **不抽样**：禁止蒙特卡洛与 determinization 搜索，概率必须来自当前公开信息下的精确模型。
- **不接价值回算**：叶子里禁止 ISMCTS / NN 价值 / `plan_eval` 产物 / 未来真实状态 / 隐藏信息确定化结果。`engineFact` 叶子只有封闭事实词表（`self.dice.count` / `self.hand.count` / `self.pile.count` / `self.active.hp` / `opp.active.hp`），表外名字或读数缺失 ⇒ EV 不可求值 ⇒ 不接管，**不以 0 代替**。
- **不重新归一化**：任一分支/候选不可求值 ⇒ 整节点 EV = `null`；条件为假的分支不参与期望，但也不把剩余分支的概率拉回 1。
- **零覆盖不接管**（B11）：分支条件全假 ⇒ `no-branch-coverage` 拒收，选点保持不变。EV 的数学值仍是 0，但"未覆盖这个世界"与"这个世界收益为零"必须分开：装载期用"末尾唯一无条件兜底"把前者变成结构错误（合法计划里零覆盖不会出现），执行期再用 `zeroCoverage` 兜住旧计划 / 绕过装载校验的调用方。真实零收益（兜底叶子先验 0）照旧 `applied`——它满足覆盖契约，只是收益为 0。
- **回填与未覆盖分开记**：未命中分支的回填记 `unresolved-branch`（与 `no-branch-coverage` 并列的两个原因，都不改选点）；合法计划里所有世界都被兜底覆盖 ⇒ `unresolved-branch` 只剩旧形状可达。
- **不做成本外推**：枚举预算 `CHANCE_ENUM_BUDGET` 是单事件的硬上限；全量枚举只在计划**声明了**该事件时发生。若某类计划的决策点让枚举成为瓶颈，正确做法是改模型接口（计数 + 按需展开），不得放宽预算或改抽样。
- **静态回放不算 chance**：`plan-replay` 只读 trace 里的 `chance` 读数，不重算 EV、不展开未观察分支。
- **未做**：随机结果到来后的子决策续推、对手混合（B7-b，见 [mixed-strategy.md](./mixed-strategy.md)）、按分支概率调整后续规则链。
