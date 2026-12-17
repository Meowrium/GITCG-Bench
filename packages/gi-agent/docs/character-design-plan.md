# 七圣召唤 Benchmark 补充方案：自主中间指标的设计与验证

> 本文是设计提案，不描述已经实现的自主指标系统。封闭表达式核心已在 [expression/index.ts](../src/runtime/plan-oneshot/expression/index.ts) 实现；PlanMetric、统计报告 CLI、边界 sidecar、锦标赛配置和 `plan:reflect` 接入仍属拟新增内容，不能直接在当前仓库执行。

## 1. 研究问题与理论边界

本方案研究一个待检验问题：在固定对局与 LLM 调用预算下，由 LLM 提议早期机制指标，再把指标读数加入 `plan:reflect` 的证据，是否比只提供终局结果或固定机制读数更容易修订出长程路线。

长程路线在完成前可能弱于立即抢伤的路线，但当前仓库没有证据支持“这些路线必然在早期被错误淘汰”这一强断言。本实验应测量该现象是否发生、在哪些卡组与对手组合中发生，而不是把它写成既定事实。

### 1.1 与过程监督研究的关系

[Jia et al.（2025，arXiv:2502.10581）](../../gitcg-theory/paper-scout/papers/ml-methods/2502.10581.md) 在标准覆盖假设下证明，结果监督的统计难度不高于过程监督，至多相差与 horizon 有关的多项式因子；覆盖不足或优化困难应分开讨论。初始策略对成功长程路线的覆盖较低，不等于覆盖常数可以直接写成 $C_{sa}\to\infty$。本实验应记录成功路线在初始对局中的出现率，再判断覆盖假设在何处失效。

[Lightman et al.（2023，arXiv:2305.20050）](../../gitcg-theory/paper-scout/papers/llm-self-improvement/2305.20050.md) 提供了过程信号帮助搜索结果筛选的经验证据。两篇论文共同给出研究动机，但都不能预先证明自主指标在七圣召唤中有效。本方案的可检验贡献是：指标是否提供可复现的增量信息，以及这些信息是否改善最终对局结果。

### 1.2 本方案中 engine-only 的含义

本方案沿用 `plan:reflect --evidence engine-only` 的边界：反思不读取信息集蒙特卡洛树搜索（ISMCTS）或神经网络（NN）回算产物，详见 [Oracle-Free Harness 错误指标与产物 Schema](./oracle-free-harness-metrics.md)。它不表示“没有人工设计的实验规则”。字段白名单、统计方法、固定参照特征和确认流程都由实验者预先声明；“自主”只指 LLM 在封闭词表内提出具体战术指标。

## 2. 当前系统提供的约束与证据

### 2.1 决策树、采纳与评级是不同步骤

当前主线是 `plan:author` 起草 GamePlan，`plan:batch` 执行对局，`plan:reflect` 读取引擎证据并修订计划。默认锦标赛按配置生成和发布各代 portfolio，并不按胜率自动淘汰；可选 [tournament-champion.ts](../scripts/ops/tournament-champion.ts) 另用快速（Q）与确认（C）两阶段对局决定是否让候选取代父代。最终锦标赛读数由 [tree-bench](../../benchmark/tree-bench/README.md) 计算 Glicko-2、配对胜率和 seed 相关区间。

当前实现没有通用主种群、Top-K 代际淘汰、MAP-Elites 或按中间指标保留候选的槽位。`plan:gate` 与 `plan:arena` 提供胜率测量，见 [plan-gate.ts](../src/runtime/plan-oneshot/plan-gate.ts) 与 [run-plan-arena.ts](../src/runtime/plan-oneshot/cli/run-plan-arena.ts)。因此，首版方案只把自主指标用于反思证据，不改变计划发布、champion 采纳或 Glicko-2 评级。需要按胜率采纳候选时，必须预先选择并冻结一种现有机制，不能同时声称使用了多套裁决规则。

环内锦标赛结果还存在 portfolio 路径优势，不能直接用来声明代际变强。代际结论只采用环外对称测量；测量协议及分辨力限制见 [选择与裁决](../../../docs/contracts/strength-measurement.md)。单棵树几十局通常不足以分辨十几个百分点的差异，样本量必须由目标效应和最小可检测效应（MDE）决定。

### 2.2 玩家视角必须由 exposeState 生成

[core 的 exposeState](../../core/src/io.ts) 是玩家可见信息的唯一转换入口：本方骰面与手牌定义可见，对手骰面被置为 `UNSPECIFIED`，对手手牌定义被遮蔽；双方生命值、充能、元素附着、召唤物、支援、战斗状态、剩余数量和 `declaredEnd` 仍可读。`plan_trace` 的 `decisionView` 与 `infoFlow` 只补充当时可见的历史证据，不从后续快照倒填隐藏信息，见 [decision-evidence.ts](../src/runtime/plan-oneshot/decision-evidence.ts)。

玩家视角指标必须先对原始 `GameState` 调用 `exposeState(side, state)`，再求值。`game_state_log.json` 保存的是完整引擎状态，不能直接把原始双方手牌、牌堆顺序或隐藏骰面交给玩家视角指标、反思提示词或计划条件。对手手牌实体上仍可能保留变量、tag 或提示文本等元数据，因此首版只开放 `opponent.hand.count`，不允许把整份对手手牌实体对象暴露给指标表达式。

全知数据已经存在于原始状态日志中，不需要新建采集通道，但双侧对齐、独立报告和访问限制仍需新增实现。全知视角只能作为独立的离线消融项：它可以回答“加入隐藏信息后，指标关联是否改变”，但不能单凭完整状态把失利划分成“决策失误”或“运气”。这类归因还需要固定隐藏状态并比较不同决策的反事实实验。全知产物应与玩家视角报告分开保存，标记 `transferable=false`，不得进入实时决策、候选采纳或 `engine-only` 反思输入。

### 2.3 GamePlan 条件不是核心实体查询 DSL

GamePlan 的 `when` 使用 [game-plan-v1.ts](../src/runtime/plan-oneshot/game-plan-v1.ts) 中的原子比较和 `anyOf`，字段由 [fields.ts](../src/runtime/plan-oneshot/fields.ts) 的封闭白名单与 `resolvePlanField` 求值。它支持角色资源、骰面、手牌、公开实体、威胁估计和部分历史计数，不支持任意 TypeScript、任意算术表达式或任意 JSON 路径。[game-plan-v2.ts](../src/runtime/plan-oneshot/game-plan-v2.ts) 的入口、出边、局部规则和脚本 checkpoint 复用同一条件类型，success / fail / interrupt 判定则使用 `evaluateWhenAny`，因此表达式组件同时提供 all / any 两种 `legacy-when` 模式。

[核心 S-Expr 查询](../../../docs/development/query/s_expr_syntax.md) 用于筛选实体；数值表达式嵌在实体过滤或排序中，顶层结果不是全局标量。其 `fn` 形式还允许执行任意 JavaScript，不纳入 LLM 的指标输入面。[卡牌 builder DSL](../../../docs/development/data/README.md) 用于定义卡牌行为，也不是回合指标语言。两者都不能直接替代 GamePlan 条件求值器。

玩家视角并不保证指标可以原样迁入决策树。只有使用现有 `WhenConditionV1` 的谓词部分可以复用；数值加权、事件窗口聚合和新的缺失值处理都需要另行实现。复合标量若要成为新的计划条件，必须先在 `fields.ts` 注册字段并实现求值，再经过阈值比较，不能直接写进 `when`。

回合边界指标是赛后证据，不能控制该回合更早的行动。谓词若要用于后续决策，必须在后续决策点重新求值，并确认所需上下文在该点可用。`round`、`turn` 也不能混用：`round` 是游戏回合，`turn` 是当前行动者编号，`actionsTakenThisTurn` 等字段只覆盖一段连续行动窗，详见 [field-reference.md](../src/runtime/plan-oneshot/prompts/field-reference.md)。

### 2.4 回合切片与缺失数据必须显式记录

现有 [opening-outcome.ts](../src/runtime/plan-oneshot/opening-outcome.ts) 已读取状态快照与 mutation 流，并提供回合末能量、技能施放、装备、反应、伤害和战斗状态等机制事实。[opening-probe.ts](../src/runtime/plan-oneshot/opening-probe.ts) 还提供同种子配对、预注册端点、多重比较和探索/确认种子隔离。首版应复用这些证据结构与实验约束，而不是重新编写一套战报解析器。

拟支持的切片名称必须对应实际日志暂停点，而不是 `plan_trace` 的决策点序号：

- `round-end`：指定 `roundNumber` 的第一条 `phase === "end"` 快照。它表示双方已宣布结束、进入回合末阶段但尚未执行回合末结算的状态；没有该快照时不得用下一回合快照代替。
- `round-action-start`：指定 `roundNumber` 的第一条 `phase === "action"` 快照。它表示行动阶段开始前的状态，同时记录 `logIndex` 与 `phase`，不能用该回合任意早期快照代替。

`Turn 1 End`、`Turn 2 Start` 不再作为正式字段名，分别改写为 `round=1, at=round-end` 与 `round=2, at=round-action-start`。未到达该回合、日志被抽样删除、快照反序列化失败或字段在离线上下文中不可用，都记为 `unavailable`，不能按 0 或 false 计入。缺失率还应按胜负分别报告，因为提前结束可能与结果相关。

跨模型批的状态日志可以按 `gameArchive.stateLogSample` 抽样，链批则全量保留，见 [model-tournament.ts](../scripts/ops/model-tournament.ts)。试行实验若依赖既有日志，必须把 `stateLogSample` 固定为 1，并逐局核对所需文件；不能默认所有历史产物都足以计算指标。

## 3. 拟新增的指标表示与求值流程

### 3.1 PlanMetricV1 只允许封闭表达式

拟新增 `PlanMetricV1`，让 LLM 提交数据而不是可执行代码。表达式复用 [封闭表达式组件](./closed-expression-component-plan.md) 的 `PlanExprV1`，由字段与机制读取节点、V2 状态节点和封闭组合节点构成：

1. `indicator`：把布尔输入转换为 1 或 0；现有计划条件通过 `legacy-when` 节点读取 `WhenConditionV1[]`，再作为 `indicator.condition`。该节点默认使用 all，读取 V2 success / fail / interrupt 判定时使用 any。
2. `field`：读取白名单中的数值字段，复用 `resolvePlanField`。
3. `mechanic`：复用 `opening-probe` 的 `OpeningEndpointKey`，包括 `dealtR1` 等固定读数和 `skillUses:<characterDefId>:<skillDefId>:<from>-<to>` 等通用机制端点。通用端点由 `OpeningMechanicSpec` 校验；定义引用必须能由当前牌组、计划和卡面数据解析，未解析的 id 不允许进入报告。指标场景拒绝终局 `winner` 和超出切片的窗口。
4. `weighted-sum`：对非空数值子项数组求加权和，权重必须是有限数，按 terms 顺序累加并直接产出 `{weight, value, contribution}`，不在规范化时展开。
5. `if`：condition 必须为 boolean，then 与 else 类型一致；先算 condition，只求值选中分支，用于角色存活、意图激活和非零分母等保护条件。
6. `abs` / `clamp`：提供绝对值与闭区间截断，减少资源上限类表达式的嵌套。
7. `intent-is`：直接判断当前意图 id，无活跃意图时合法返回 false，缺少 V2 快照时不可读。

以下示例仅展示结构，不是当前可执行配置：

```json
{
  "schema": "plan-metric/1",
  "id": "r1_yelan_burst_ready",
  "planVersion": "GamePlanV2",
  "layer": "general",
  "checkpoint": { "round": 1, "at": "round-end" },
  "view": "decision-side",
  "expression": {
    "kind": "indicator",
    "condition": {
      "kind": "legacy-when",
      "when": [
        { "field": "self.characters.1209.energy", "op": ">=", "value": "$self.characters.1209.maxEnergy" },
        { "field": "self.canAfford.12093.withinTunings.0", "op": "==", "value": true }
      ]
    }
  }
}
```

离线求值不能直接沿用“字段缺失则条件为 false”的规则生成指标值。包装层必须先检查字段可求值性：未知字段、缺少运行期上下文或缺少卡面数据时，整条记录为 `unavailable`。特别是 `self.firstMoverThisRound` 依赖回合开始时的 IO 快照，静态回放可能没有该值；需要先手信息时，应在批跑侧新增明确的 checkpoint 记录，不能由座位、seed 或回合末 `currentTurn` 反推。`plan.flag.*`、行动窗计数等运行期状态也采用同一规则。

需要这些运行期字段时，拟新增独立的 `plan_boundary_snapshots.json`，在 `phase === "end"` 与回合开始 `phase === "action"` 时记录玩家视角签名及当时的 `PlanFieldContext`。回合末记录必须发生在回合键切换和计数清零之前；`roundFirstMover` 则沿用 IO 在回合开始时保存的值。该 sidecar 不改写既有 `plan_trace.json`，并通过状态签名与状态日志暂停点关联。首版若未实现该 sidecar，相应字段一律不可用于指标，而不是按默认值计算。

GamePlanV2 的边界 sidecar 还按层保存 `IntentSlotState` 与 `{id, hasScript}` 最小活跃意图投影，层键沿用 `general`、`single:<label>` 和旧单树的空字符串。指标所属 `planVersion` 与层标识写在 AST 之外。`intent` 节点读取活跃状态、per-entry 动作数、脚本游标和作废状态；V2 portfolio 必须显式给层，不能用单个 trace 的判定层视图替代另一层。求值只读快照，不调用 `stepIntent`、`resolveScriptSteps` 或 `noteActionConsumed`。

这些 V2 读取只反映快照瞬时状态：意图若已在回合中段退出，回合末 slot 不会证明它曾经活跃或完成。“曾进入”“曾完成”“曾中断”必须来自 opening-probe 或 sidecar 的事件统计，不能从瞬时 slot 反推。`PlanMetricV1` 外层可预留 `deltaSlices: [sliceA, sliceB]`，对同一表达式在两个切片分别求值后做差，表达式引擎仍保持单切片纯函数。

### 3.2 每局记录同时携带身份、结果与覆盖信息

拟新增的逐局指标记录至少关联以下现有身份：`planId`、计划文件 sha256、`planVersion`、指标所属层、模型、卡组、对手计划及代次、`gameVersion`、`side`、`planSide`、raw seed、`seedCluster`、`deriveVersion`、种子池标签和 `runDir/gameDir`。跨文件关联使用这些显式字段，不按局号或目录顺序推断配对。求值上下文由 `fieldView` 绑定 `perspective="player"|"omniscient"`，结果与诊断同时透传 `perspective` 和 `transferable`；全知结果恒为 `transferable=false`，玩家视角计划和 `engine-only` 反思必须拒绝。

表达式校验器显式接收 `forbidWinner` 与可选 `maxMechanicRound`，在 AST 校验阶段拒绝终局端点和晚于指标切片的机制窗口，并拒绝没有可读窗口的 `equipmentBefore:beforeRound <= 1`。固定端点与通用端点共用回合映射，不把时间边界检查留给调用方自行处理。

终局结果统一换算到指标所属计划视角：胜为 1、平为 0.5、负为 0。ROC-AUC 的二分类版本只在胜负分明的局上计算，并单列平局数与排除后的样本量；所有胜率、配对得分和锦标赛导出仍保留平局，不能把平局静默改写成胜或负。

每条指标值同时保存 `status=measured|unavailable`、不可测量原因、切片位置和视角。统计模块只使用 `measured` 记录，但必须报告分母、各类缺失原因以及按结果分层的缺失情况。

### 3.3 结果评判与过程反馈保持分离

结果评判只使用对局结果。候选采纳如启用，只由预先选定的 champion 或 `plan:gate` 判定；`plan:arena` 只提供池内测量，不负责选择。锦标赛评级使用现有导出和 tree-bench。指标值、AUC、有效秩和报告标签不得进入这些分数，也不得修改 `planId`。

过程反馈只进入 `plan:reflect` 的证据包。拟新增报告可以附加“指标高但最终失利”和“指标低但最终获胜”的少量对局切片，但必须保留当前按对手分组的全局统计与既有采样规则，记录附加切片的选取规则，避免把刻意选择的样本当作总体胜率。指标报告只说明关联和覆盖，不直接给出“此树更强”的结论。

首版不增加指标保护槽位，也不让低胜率候选仅凭指标得分绕过结果评判。若后续要研究保留机制，应另写调度提案，预注册保留代数、额外对局预算和确认方法，并明确那是新实现，不是当前锦标赛能力。

## 4. 指标质量的自动评估

### 4.1 共同数据协议

所有读数先在固定分层内计算：`gameVersion × 本方卡组 × 对手计划及代次 × planSide × view`。跨分层结果只能作为分层结果的汇总，不能把不同对手、不同版本或不同视角直接混成一个相关系数。重采样单位是显式 `seedCluster`，不是单局；缺少该字段时，相关区间记为不可计算，规则见 [锦标赛与评级](../../../docs/contracts/tournament-rating.md)。

按 `seedCluster` 重采样只给出抽样区间，不会自动消除骰子和发牌造成的混杂。单指标 AUC 仍可能把“洗牌后恰好拿到关键牌”读成高判别力；跨计划比较应优先使用同 seed 的配对差分，或在一个簇内有多个可比观测时使用含 seed 效应的条件模型。可控性另由配对干预评估，不能从 AUC 反推。

指标提议、阈值方向、统计方法和种子用途必须在看结果前写入预注册文件。探索阶段可以修改指标，但每次修改都生成新的 `metricSetId`；确认阶段冻结指标内容、切片、方向、参照特征、统计阈值和种子清单。

### 4.2 早期预测信息

单指标读数使用 $\text{AUC}_t$ 衡量回合 $t$ 的排序信息，使用 $D_t=2|\text{AUC}_t-0.5|$ 表示不区分方向的判别幅度。AUC 对单调变换不变，不能据此声称捕捉了所有非线性关系；互信息只作为可选探索读数，并同时报告分箱方法。

前瞻读数定义为 $\text{Score}_{\text{early}}(M,t)=D_t\cdot\gamma^{t-1}$，其中 $t$ 与 $\gamma$ 在运行前固定。首版只允许 $t\in\{1,2\}$。不得对多个回合取最大值后把结果当作无偏确认分数；多个回合都报告时，应把回合数计入多重比较校正。绝对值只用于描述判别幅度，指标用于反思前的正负方向必须在独立数据上冻结。

### 4.3 策略关联与可控干预

不同计划之间的指标方差只能先说明“计划身份与指标相关”，不能直接证明可控性。若报告单因素方差分析，应使用 $F=MS_{\text{between}}/MS_{\text{within}}$，不要把它与非缩放的组间方差之比或 ICC 写成同一个量。各组仍须固定对手、版本、座位和视角，并按 `seedCluster` 给出区间。

可控性的主要证据来自配对干预：同一父代只改变一组预先声明的规则，在相同 raw seed、相同座位和相同对手下比较 $\Delta m_i=m_i^{candidate}-m_i^{base}$。报告决策实际发生变化的比例、指标差分及区间。相同 raw seed 与 `deriveVersion` 只保证开局段可配对；不同计划消耗随机流的次数分叉后，整局事件不再逐步对齐，详见 [随机种子派生](../../../docs/development/random-seeds.md)。

候选比较必须依赖显式 `seedCluster` 清单。`alternateFirstPlayer` 只均分先后手，不能替代 `seatPairs: true` 的同种子双座位设计；不同批次的相同局号也不表示相同 seed。

### 4.4 分布有效性与过度优化检查

分布报告至少包含可测量比例、非零比例、不同取值数、方差和分箱熵。非零比例不适合判断以 0 为中心的有符号指标，分箱熵也依赖分箱规则，因此二者只作描述，不能单独触发自动删除。

尾部分析可以比较预先声明的最高 20% 与中间 20% 对局的平均终局得分，并报告区间。高分段负相关只标记 `over-optimization-warning`，不能直接判定 Reward Hacking：按指标筛选会缩小取值范围，对手构成和提前结束也可能造成该现象。只有冻结的高指标干预在新种子上重复降低终局得分，才支持“继续优化该指标会损害结果”的结论。

### 4.5 增量信息与线性冗余

增量预测使用同一批训练折和验证折比较：$\Delta \text{AUC}(M)=\text{AUC}_{val}(B_t\cup\{M\})-\text{AUC}_{val}(B_t)$。$B_t$ 在同一切片与视角下计算，可包含双方总生命值差、存活角色数差等固定特征。训练与验证必须按 `seedCluster` 分组，保证同一随机抽样单元不会同时进入两侧；逻辑回归或 GBDT 只报告验证折结果，不使用训练集 AUC。区间跨 0 时只说明未分辨出增量，不能把 $\Delta \text{AUC}>0$ 的点估计解释为已经证明战术因果价值。

指标集有效秩只在共同的 `measured` 样本上计算，输入先标准化，并确保相关矩阵半正定。特征值归一化为 $p_j=\lambda_j/\sum_k\lambda_k$，约定 $0\ln0=0$，有效秩为 $\text{eRank}(R)=\exp\left(-\sum_{j=1}^{K}p_j\ln p_j\right)$。它只衡量线性相关造成的冗余，不衡量指标是否正交于所有非线性信息，也不代表战术覆盖已经充分。小样本相关矩阵会不稳定，报告必须给出共同样本量，并使用预先声明的收缩估计或把结果降级为探索读数。

### 4.6 探索、确认与多重比较

指标状态限定为 `draft`、`exploratory`、`frozen`、`confirmed`、`not-confirmed` 和 `unavailable`。`confirmed` 只表示冻结的统计判据在独立种子上通过，不表示机制因果成立，更不表示计划强度提高。

探索阶段可以报告全部候选，但必须列出候选指标数、切片数和比较总数。确认阶段只检验冻结的主要读数，并使用预先选择的 Holm 或 Bonferroni 方法处理多重比较。样本量由预期最小效应和 MDE 决定，不能沿用示例中的局数作为通用阈值。

启用 E/V/H 种子池时，访问权限遵守 [种子池与最终分析](../../../docs/contracts/seed-pools.md)：反思只读当前 $E_r$，评级通道读写 $V_r$，最终分析只读 H。指标探索只读 $E_r$；$V_r$ 在用于本代评级时不能同时用于指标选择，其读数只有轮换为 $E_{r+1}$ 后才可成为后续反思证据。

同代确需独立确认时，首版使用预注册的预留 seed 段，并通过 `seedPoolReservationErrors` 证明它与 E/V/H 及其他预留不碰撞。该段标记为 `metric-confirmation`，只用于指标测量，不新增 `seed-pools/1` 的池角色，也不进入锦标赛评级；否则只能等后续证据池再进行确认。H 不参与指标设计、调参、候选选择或决定是否继续实验，任何据 H 修改方案的行为都要求更换新的 H。

## 5. 报告与现有管线的集成方式

### 5.1 报告只展示可核对读数

拟新增报告采用以下结构。尖括号表示待填字段，示例没有实验读数：

```text
schema: plan-metric-report/1
metricSetId: <content-hash>
data: { generation: <r>, seedUse: <evidence|rating|metric-confirmation|final-analysis>, poolId: <id-or-null>, games: <n>, seedClusters: <n> }
coverage: { measured: <n>, unavailable: <n>, drawsExcludedFromAuc: <n>, perspective: <player|omniscient>, transferable: <boolean> }
metrics:
  - id: <metric-id>
    checkpoint: <round + at>
    status: <draft|exploratory|frozen|confirmed|not-confirmed|unavailable>
    auc: { estimate: <number-or-null>, clusterCi: <interval-or-null>, direction: <frozen-direction> }
    intervention: { changedDecisionRate: <ratio-or-null>, deltaMetricCi: <interval-or-null> }
    incrementalAuc: { estimate: <number-or-null>, clusterCi: <interval-or-null> }
    warnings: [<missing-data, multiple-comparison, over-optimization, ...>]
```

报告不得沿用 `STRONG`、`CONTROLLABLE`、`KEEP` 一类没有预注册阈值的标签，也不直接写 `PRUNE`。需要 LLM 重新设计指标时，应给出字段不可用原因、样本量和区间，而不是只给一个分数。

### 5.2 拟新增模块与现有复用点

| 类型 | 位置 | 职责 |
|---|---|---|
| 现有复用 | [fields.ts](../src/runtime/plan-oneshot/fields.ts) | 字段白名单、玩家视角字段求值、状态签名 |
| 现有复用 | [opening-outcome.ts](../src/runtime/plan-oneshot/opening-outcome.ts) 与 [opening-outcome-io.ts](../src/runtime/plan-oneshot/cli/opening-outcome-io.ts) | 状态日志读取、机制事实、回合窗口与不可测量处理 |
| 现有复用 | [opening-prereg.ts](../src/runtime/plan-oneshot/opening-prereg.ts) | 探索/确认阶段、种子重叠检查、冻结身份 |
| 现有复用 | [intent-machine.ts](../src/runtime/plan-oneshot/intent-machine.ts) 与 [game-plan-v2.ts](../src/runtime/plan-oneshot/game-plan-v2.ts) | V2 all / any 条件、分层意图与脚本状态；只构造只读快照，不推进状态机 |
| 拟新增 | `src/runtime/plan-oneshot/metric-plan.ts` | `PlanMetricV1` 校验、内容寻址、封闭表达式求值 |
| 拟新增 | `src/runtime/plan-oneshot/metric-report.ts` | AUC、配对干预、增量信息、有效秩、区间与多重比较 |
| 拟新增 | `src/runtime/plan-oneshot/cli/metric-evidence-io.ts` | 只读批跑产物，生成玩家视角逐局记录 |
| 拟新增 | `src/runtime/plan-oneshot/cli/run-plan-metric-report.ts` | 生成报告，只写显式输出目录 |
| 拟新增接入点 | `run-plan-reflect.ts` 与锦标赛 reflect 编排 | 可选读取冻结报告并附加对局切片；关闭时保持现有行为 |

自主指标不修改 `@gi-tcg/core` 的规则与状态对象，也不进入 `@gi-tcg/data` 的卡牌定义。报告计算放在 `@gi-tcg/agent`，避免形成反向依赖。

## 6. 最小试行实验

### 6.1 三个参照臂共享初始计划与赛程

每个 `模型 × 游戏版本 × 卡组` 单元共享同一份 r0 portfolio、对手集合、赛程、座位设计、每格局数和种子配置，只改变反思证据。三臂复制同一份 tournament 配置，只修改 `outRoot` 与拟新增的 producer 参数 `metricMode=outcome|fixed|autonomous`，其余字段保持相同，包括 `seedPoolsFile`、`seedBase` 与 `seedClusterFile`；当前配置 schema 不支持 `metricMode`。相同赛程使各臂批次使用相同的种子切片。不得让臂 C 自行换一组更有利的种子。

1. 臂 A（结果证据）：使用当前 `engine-only` 结果统计与对局记录，不附加机制指标报告。
2. 臂 B（固定机制证据）：把预先冻结的 `dealtR1`、`hurtR1`、`actHpEndR1`、`diceLeftR1`、`diceUsableR1` 等读数编码为固定 `PlanMetricV1` 的 `mechanic` 节点，与臂 C 使用同一求值器和报告器，不由 LLM 选择。
3. 臂 C（自主机制证据）：LLM 提出 3–5 个 `PlanMetricV1`，经过封闭 schema 校验、探索评估和冻结后，附加报告与定向切片。

臂 C 的指标提议会增加 LLM 调用，因此预算应写成“各臂相同的最大调用次数与最大 Token 上限”，并报告实际输入、输出和推理 Token；不要求通过无意义填充让实际消耗完全相等。所有指标评估使用的对局也计入统一引擎预算，不能在臂 C 额外运行未记账的确认对局。

### 6.2 主要结果与次要读数

主要结果是预先指定的末代冻结计划在环外对称测量中的配对终局得分差，平局按 0.5 计，区间按 `seedCluster` 重采样。正式实验使用 H 的 balanced-v1 设计：无序对手对、同 seed 双座位、预注册格集合；环内有序对和 alternateFirstPlayer 的结果不与它拼接。比较关系为 C 对 A、C 对 B，必要时补充 B 对 A；对手矩阵、先后手和每臂局数在运行前固定。若从多代中选择候选，选择只能使用已允许作为选择证据的 E 或预留确认数据，不能使用尚未轮换的 V；H 只做一次最终分析。

次要读数包括达到预注册机制端点的代次、计划修订后的样本外变化、指标覆盖率和四类质量读数。Glicko-2 轨迹用于描述整个对局池，不替代预注册的配对比较。收敛速度不得以事后挑选的最佳代次计算。

### 6.3 实施顺序与验收要求

实施按以下顺序推进，每一步通过后再进入下一步：

1. 实现 `PlanMetricV1` 与只读求值器。测试封闭字段、隐藏信息拒绝、非有限数拒绝、精确切片、`unavailable` 和平局处理，以及 V2 all / any、portfolio 分层和快照求值不改变意图或脚本状态。另需验证 `if` 不执行未选分支、`intent-is` 在无活跃意图时返回 false、`weighted-sum` 保留逐项分解、fieldView 视角绑定、`transferable` 透传、机制窗口校验，以及深度或节点数超限返回 `evaluation-limit-exceeded`。
2. 实现逐局记录与统计报告。测试 AUC 平局排除、分组交叉验证、`seedCluster` 重采样、多重比较、提前结束缺失和空样本。
3. 实现只读报告 CLI。验证相同输入产生相同报告，输出目录之外的文件不变。
4. 为 `plan:reflect` 增加可选报告输入。关闭时提示词、计划与既有测试保持原行为；开启时不读取 ISMCTS/NN 产物，也不读取 V 或 H。
5. 用三个参照臂运行小规模真实引擎实验，先检查覆盖率、预算和区间分辨力，再冻结正式实验的样本量与主要判据。

整个实现不得把玩家视角的隐藏信息写入提示词，不得把不可测量记录补成 0，不得让指标分数改变 champion、`plan:gate`、`plan:arena` 或 tree-bench 的结果。只有这些约束成立，后续胜率差异才可以解释为“反思证据不同”所产生的实验结果。
