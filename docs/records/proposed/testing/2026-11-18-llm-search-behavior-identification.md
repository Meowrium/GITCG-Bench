# Agent Note: LLM 离线决策树的经典搜索行为识别实验

Status: proposed —— 实验方案已整理，尚未实施；供后续会话按阶段执行

> 执行说明：本文是独立执行入口。后续会话应先只读核查仓库现状，再按“最小可执行版本”实施；不要先把研究问题改成胜率评测，也不要一开始实现全部算法。若代码、字段或 CLI 已与本文不同，以当前代码为准，在实验报告中记录差异。动作身份、决策来源、固定工作量预算和统计判定测试未通过前，不得运行主分类。

## Problem

需要在大语言模型（LLM）离线生成决策树的管线中回答：受测模型生成的计划，在可观测决策行为上最接近哪一种经典方法，例如单步 Greedy、Beam Search、Minimax、Expectimax、蒙特卡洛树搜索（MCTS）或信息集 MCTS（ISMCTS）。

当前 `plan-oneshot` 产物主要是优先规则链、阶段规则、意图网和可选 chance 子树，不是带 open list、frontier、展开顺序或访问统计的搜索树。因此，本实验识别的是“最终行为与参照策略的相似性”，不能据此断言 LLM 内部执行了某种搜索算法。

计划执行器还会影响最终动作。chance 求值可以提供最终选择，fallback 也有独立的确定性政策。关闭 `searchGate` 和 `spendGate` 只能排除这两种运行时接管，不能把其余动作都视为规则链的原生选择。实验必须按决策来源分别统计。

胜率、Glicko、单次动作一致率和计划文本中的“推演”措辞都不能单独识别算法。实验必须使用相同状态上的参照算法对照、多参数曲线和预先构造的反事实探针。

## 研究问题与输出

主问题：在冻结的测试状态分布上，哪个参照算法族及其参数配置最能预测指定决策来源下的计划动作？

次问题：

1. 相似性是否随回合阶段、候选数、斩杀、威胁、chance 求值和 fallback 等状态分层而变化？
2. 观测到的相似性来自搜索结构，还是主要来自估值函数、对手模型、chance 模型、信息可见范围或动作剪枝？
3. 多个算法族是否在当前观测量下不可区分，或被测计划是否呈现分场景混合行为？

最终报告只允许以下四类结论：

- `closest-single-family`：一个算法族在冻结 test 集上最高，且相对所有竞争族的优势都通过预设配对优超判定；
- `statistical-tie`：并列集合内的相关配对差都通过预设等效判定，而不是仅因差异不显著；
- `stratified-mixture`：预先指定的不同状态分层在 validation 与 test 上稳定对应不同算法族；
- `unidentified`：数据质量不足、区间结果不确定、绝对拟合不足，或当前观测量不能支持其他三类结论。

结论句式统一为：“在本实验的状态分布、决策来源和参照实现下，该计划的行为最接近……”。禁止写成“LLM 使用了……算法”。只有 Track B 结果时，还必须写明“该搜索与估值组合最接近”，不能单独归因于搜索结构。

## Decision

实验采用以下五项设计：

1. **同状态对照**：从被测计划轨迹恢复 `GameState`，在相同状态和合法动作集上运行参照算法。
2. **两类对照**：Track A 使用公共估值、对手、chance、信息和动作空间接口；Track B 允许每族独立校准，测量其最佳拟合能力。
3. **多参数扫描**：比较 depth、width、expansionTopK、simulations、determinizations 等曲线，不只看单一配置；同时改变剪枝的参数不得解释为纯预算变化。
4. **反事实探针**：构造即时收益、剪枝、对手回应、chance 概率和深度陷阱，检验冻结配置的条件性预测，不把探针结果当作某个算法族独有的证明。
5. **分层统计**：按计划谱系、game、state 重采样，分别计算配对差、优超区间和等效区间；证据不足时输出 `unidentified`。

## 实验对象与冻结项

每个受测模型建议使用 20–30 份独立生成的计划。计划数较少时，计划级区间只能视为小样本近似，并需报告逐一排除计划谱系后的敏感性结果。

已有计划可以复用，但必须满足状态可恢复、决策来源可判定和动作身份可精确对齐。重新运行当前管线不会自动补齐所有动作身份；采集字段不足时，需要扩展采集格式，或将受影响状态标为 `alignmentQuality: "partial"` 并排除出主结果。不得通过宽松匹配补齐。

冻结并写入 `manifest.json`：

- 模型与端点标识、prompt 版本、计划谱系、planId、sampling 参数；
- 牌组、游戏版本、引擎代码 revision、对手和座次；
- 对局 seed pool，以及 calibration / validation / test 划分和划分哈希；
- 所有参照算法配置、估值函数版本、动作签名版本和配置哈希；
- 决策来源定义、数据排除规则、主估计量、指标定义、实际意义阈值和统计方法；
- 多族比较方法、分层假设、探针参数、探针预期和最低样本量。

对局采集时关闭 `searchGate` 和 `spendGate`，避免把运行时 ISMCTS 或资源规划器行为归给 LLM。采集配置使用 `traceSignatures: "full"`；读取时需注意，文件级没有 `traceSignatures` 标记即表示 full，只有 lean 需要显式标记。`search.agreedWithTree` 只适用于开启搜索接管的对局，不得用作纯树模式证据。

run 级 `summary.json` 不包含本实验要求的全部冻结信息，不能替代 `manifest.json`。复用旧 run 时，必须另行找到原配置、prompt 和代码版本证据；找不到的字段记为未知，不得补猜。

## 状态库构建

### 数据来源与恢复范围

优先使用当前管线重新产生的：

- `plan_trace.json`；
- `game_state_log.json`；
- 归档计划、run 级 `summary.json` 和原始批跑配置。

主实验只覆盖 initiative action 决策点。状态恢复只使用 `method === "action"`、`canResume === true` 且 `phase === "action"` 的日志项；`chooseActive`、`switchHands`、`rerollDice` 和 `selectCard` 不进入当前五类动作参照空间。

状态反序列化使用真实 `@gi-tcg/core` 的日志恢复接口。`packages/gi-agent/src/evaluation/plan-eval/eval-game.ts` 的 `loadAlignedGameInput` 可作为 trace 与状态签名对齐的参考；`packages/gi-agent/src/runtime/adapters/sim-adapter.ts` 负责合法动作枚举和转移，不负责读取状态日志。

现有恢复 helper 对部分版本不一致只给 warning。实验 loader 必须按本文规则排除对应状态，不能直接沿用 warning 后继续的行为。所有参照的失败转移都要记录原因，不能静默跳过动作。

### 动作身份与跨确定化映射

统一生成规范化 `actionKey`。它至少包含：

- 动作类型；
- 技能或卡牌定义 ID；
- 全部会影响引擎行为的目标，包括非角色目标；
- 调和弃牌定义 ID，以及需要区分手牌实例时的实例身份；
- 会改变引擎行为的费用、快速行动、目标顺序或其他参数。

定义 ID 不足以表达所有动作身份。同一定义 ID 的多个实体若会产生不同引擎行为，`actionKey` 必须保留可区分的实例信息；若多个实例的行为完全相同，可以在证明等价后合并。目标顺序是否保留也由引擎行为决定，不能一律按数组原序或一律排序。

同一状态内，所有参照使用同一个 `actionKey` 生成器和同一份合法动作表。最终并列选择按 `actionKey` 排序，不能依赖引擎返回顺序。合法动作哈希必须在规范化动作表上计算，并另存原始引擎下标映射。

ISMCTS 还需要稳定的跨确定化动作键。该键只能使用在各确定化中保持同一公开身份的信息；无法精确映射时，该次求值记为不可对齐，不能取第一个同签名动作。实验产物分别保存状态内 `actionKey` 和跨确定化键，不能混用一个字段。

当前 `packages/gi-agent/src/mcts/ismcts.ts` 的 `actionSignature` 不含技能和卡牌目标，不能满足上述要求。必须把完整动作签名传入或改造到搜索内部；只在搜索结束后读取 `rootActions`、`visitDistribution` 和 `meanQ` 不能修复已经合并的访问与 Q。

当前 `packages/gi-agent/src/runtime/search/bounded-searcher.ts` 会剪除同技能的其他目标候选，并且全部调和动作只保留一个。该行为必须作为具体 Beam 配置的根剪枝规则记录；需要完整根动作空间时，应关闭或改造这项剪枝。

### 决策来源

每个状态记录互斥的 `decisionSource`：

- `rule-native`：没有使用 fallback，chance 没有提供最终选择，且两个运行时 gate 都未接管；
- `chance-applied`：chance 求值成功并提供最终选择，无论该选择是否恰好等于原规则选择；
- `fallback`：使用 fallback 且 chance 没有提供最终选择；
- `unknown`：旧产物或缺失字段不能确定上述来源。

主结果使用 `rule-native`。`chance-applied` 和 `fallback` 分别报告，不与主结果混合。`unknown` 不进入主结果。

如果另做完整部署政策分析，可以合并这些来源，但结论必须写成“计划与执行器的复合行为最接近……”，并保留各来源样本量。该分析不能回答 LLM 规则本身是否类似某种搜索。

### 样本过滤与分层

主分析排除：非 action 决策点、只有一个合法动作的点、状态恢复失败的点、动作无法精确对齐的点、引擎版本不一致的点、决策来源为 `unknown` 的点，以及参照实际预算不完整且没有有效输出的点。所有排除都记录原因、数量、planId 和状态分层。

至少保留以下分层字段：

- 回合或阶段、合法动作数；
- 是否可斩杀、是否受威胁、是否资源紧张；
- 是否匹配到规则、是否使用 fallback、是否出现 thenMiss；
- 是否存在对手回应、是否存在 chance 分支、chance 是否提供最终选择；
- lineageId、planId、gameId、seed、side、卡组与对手。

建议主实验包含 1000–3000 个非平凡状态。该数值是样本规模目标，不是充分统计功效的证明。防止长对局占过高权重：可以按 game 分层抽样或设每局上限，同时报告 state-micro 与 plan-macro 两种聚合，并保存每行抽样权重。

### 数据划分

按计划谱系划分 calibration / validation / test，同一 lineageId 的状态不得跨集合。仅限制 planId 不足以防止同一计划的修订版本跨集合。

测试种子不得用于参照参数选择。seed pool 文件必须能机检 test 与 pilot、calibration、validation 的关系；若设计允许不同计划共享同一 seed，需要明确允许共享的范围，并检查重复初始状态不会把 test 状态泄漏到参数选择集合。ISMCTS 搜索种子与对局种子分别记录。

推荐流程：pilot 只检查采集、对齐、决策来源、动作签名和方差；calibration 选择参照配置与温度；validation 为每族冻结唯一 test 配置，并冻结主估计量、确认性比较、探针和分层；test 在冻结后评估。查看 test 结果后如需修改任一规则，必须建立新的独立 test，不能继续把原 test 当作未查看集合。

## 参照算法族

所有参照实现必须消费同一个恢复状态、同一份规范化合法动作表和同一个动作身份生成器。参照内部如果剪枝，必须输出实际保留的 `actionKey` 集合。未搜索动作的分数记为缺失，不能用零分或默认 Q 冒充已求值结果。

| 参照族 | 最小实现 | 扩展参数 | 可观测读数与限制 |
|---|---|---|---|
| Uniform Random | 规范化动作身份上的均匀分布 | 搜索种子 | 随机机会参照，不是其他算法一致率的数学下界，也不领取搜索族标签 |
| Greedy | Track A 使用公共单步估值取 argmax；Track B 可另列原生政策 | 估值函数、softmax 温度 | 单步分数主导；只有固定估值和候选面时才能与深层搜索作机制对照 |
| Beam Search | Track A 使用公共估值的受控 Beam；原生 `BoundedSearcher` 单独列为 Track B 实现 | width、depth、expansionTopK、根剪枝、fast 扩展 | 输出实际根剪枝集；不同实现的 fast 扩展、bonus 和逐步估值不得混入通用 Beam 名称 |
| Expectimax | 深度限制 decision max + chance 概率求和 | 深度、chance 模型、叶值 | 对概率扰动的反应不是该族独有签名 |
| Minimax | 严格交替 max/min 的深度限制实现 | 深度、对手模型、叶值 | 对手最佳回应敏感性依赖冻结的估值与树结构 |
| ISMCTS | 使用完整内部动作签名的当前 `ismctsSearch` | simulations、determinizations、探索参数、根宽度、种子 | visit/Q 只描述参照内部；预算曲线还需区分 PUCT 次数与根剪枝变化 |
| A*/best-first | 独立 frontier 实现，仅扩展阶段 | g、h、f、open/closed 规则 | pop 和 expansion 顺序用于验证参照实现；LLM 没有对应日志时不能比较这些过程量 |

参数网格从粗到细。可将 Beam 的 width 取 1/2/4/8、depth 取 1/2/3，ISMCTS 的 simulations 取 32/64/128/256 作为 pilot 起点，再根据 calibration 缩减；这些不是必须全部跑完的硬清单。

当前仓库注意事项：

- `packages/gi-agent/src/runtime/policy/baseline-policy.ts` 可作为 Track B 的原生单步政策，但它消费 `PolicyTurnDigest` 并组合多项候选特征，不能直接充当 Track A 的公共叶值 Greedy。
- `packages/gi-agent/src/runtime/search/bounded-searcher.ts` 每层始终累加 `StateEvaluator.score(delta)`；可选 `valueFunction` 只是末层额外加分，不会替换逐步估值。
- 同一文件的 `enableMinimax` 是近似对手惩罚，不得直接命名为严格完整 Minimax。
- `packages/gi-agent/src/runtime/plan-oneshot/chance-node.ts` 提供局部精确 chance 期望值（EV）和 decision max，不含完整对手 min 交替树，也不能直接当作完整 Expectimax 对局实现。
- 当前 ISMCTS 使用真实引擎短程根推进与缓存叶值上的 PUCT 访问分配，不是传统完整深层 rollout MCTS；报告中必须写具体实现名。
- 未发现可直接用于本实验的完整 A*/best-first 对局实现；不得用 Beam 或 Greedy 冒充。
- 不把现有 `plan_eval` 的 `chosenRank` 当作 visit 排名。已有 `plan_eval` 文件也没有保存完整的搜索种子、根分数和分布，不能据此重算本实验的分布或种子指标；必须重新运行搜索并保存所需读数。

### 固定工作量与预算曲线

确认性实验使用固定工作量预算，不使用墙钟时间作为唯一停止条件。若保留 `timeBudgetMs` 作为异常保护，必须记录是否触发；触发截断的预测不进入要求完整搜索的主指标。

当前 ISMCTS 的 `simulations` 同时影响 PUCT 次数和 progressive widening 根宽度。因此：

- 若要测量纯 PUCT 预算曲线，应固定根保留集合和确定化集合，仅改变 PUCT 次数；
- 若同时改变根宽度，曲线名称和报告必须写明“simulations 与根宽度联合变化”；
- 每个预测保存请求预算、`determinizationsRun`、`engineTransitions`、实际根保留集合和截断标记；
- 未被保留或未求值的动作没有有效 Q，不能把数组中的零值当作完整根分数；
- 比较 visit 分布前按确定化数和实际访问总量规范化，并保存原始值。

## 两类对照

### Track A：公共组件对照

Track A 的适配器必须共享同一个状态值或步值定义、估值应用位置、对手模型、chance 概率、信息可见范围和动作空间。只有通过这些接口契约测试的 Greedy、Beam、Expectimax、Minimax 或 ISMCTS 才能进入同一 Track A 矩阵。

至少运行两类估值条件：

1. 简单公共估值：减少估值差异，便于解释搜索结构、树拓扑和剪枝差异；
2. 与计划相关的公共估值：可以使用独立估值器，或先定义从计划 values/scoreWeights 到公共估值的明确映射。

计划的 values/scoreWeights 是规则内部动作 tie-break 的输入，不是现成的全局叶值函数。若使用它们，必须说明如何跨规则、阶段和 portfolio 组合；无法定义时不得声称已经从计划构造了公共叶值。

Track A 回答“固定公共组件后，哪个完整搜索策略更接近”。它不自动区分深度、树拓扑、rollout 和剪枝的各自贡献；这些归因需要额外的族内消融。

### Track B：各族最佳拟合

每个算法族可以在 calibration 上选择自己的估值、深度、宽度、根剪枝和预算，validation 冻结唯一配置后在 test 上比较。校准空间、随机种子和实际完成预算必须记录。

Track B 回答“该族最佳配置最多能模仿得多像”。若只有 Track B 获胜而 Track A 不获胜，结论应写“搜索与估值组合相似”。Track A 未实施时，也只能报告组合拟合，不能输出搜索机制归因。

## 观测量与指标

### 首要判据

1. **Top-1 action agreement**：逐状态比较被测动作与参照最佳动作。exact-match 使用规范化 `actionKey` 裁决后的唯一动作；tie-aware-match 在被测动作属于冻结并列集合时记为一致。分类只使用 manifest 指定的一种主口径，另一种作为敏感性分析。
2. **配对差值**：同一批状态上计算 `agreement(reference A) - agreement(reference B)`，按冻结的主估计量聚合，并给出配对置信区间。不得用两个独立 agreement 区间的重叠关系代替。

并列集合由参照的实际有效分数和预先冻结的数值容差确定。ISMCTS 未搜索动作不进入并列集合；零 visit 不自动表示已求值后的并列。

如果参照输出覆盖全部可比动作的有效分数或概率，可以在 calibration 上拟合 softmax 温度，并在 test 上报告负对数似然（NLL）。未搜索动作不能补零后直接进入 NLL；被测动作不在分数覆盖集合时，该状态不进入 NLL，并单独报告数量。零概率平滑规则也需在 calibration 前冻结。没有可比分数的确定性算法不生成伪造的 one-hot 预测分布。

### 辅助判据

在只有单个 `llmActionKey` 的状态上，默认只计算：

- 被测动作是否进入参照 Top-k；
- ISMCTS 的 chosen visit gap，前提是被测动作已搜索且 visit 读数有效；
- agreement-depth、agreement-width、agreement-simulations 曲线，并注明曲线是否同时改变剪枝；
- 不同搜索种子下的一致率均值、方差和动作翻转率；
- 有完整有效分数时的 NLL。

Kendall/Spearman 排序相关和参照分布与 LLM 分布之间的差异指标，只有在另行实施冻结的计划排序或分布激发程序后才能计算。不能从单个选中动作直接生成 LLM 全排序或每状态分布。ISMCTS 的 visit/Q 内部一致性、不同种子之间的分布差异只用于检查参照稳定性，不作为 LLM 具有 visit/Q 的证据。

被测 LLM 计划始终保持不变；预算曲线改变的是参照算法预算，观察的是被测行为与哪段参照曲线最接近，不是给离线计划增加运行时预算。

不建议把多个指标加权成一个总分。辅助指标用于解释和敏感性分析；若要把某项辅助指标设为分类否决条件，必须在查看 test 前冻结指标、方向和阈值，不能事后选择。

### 独立质量指标

使用高预算搜索或 branch continuation rollout 估计被测动作的 regret：`R(s) = V*(s) - V(s, a_LLM)`。

regret 只用于动作质量分析，不参与算法身份判定，也不能否决 `closest-single-family`。高预算 ISMCTS 只是参考估计，不得称为无误真值。continuation policy、预算和种子必须固定并记录。

## 反事实探针

探针与自然轨迹分开报告。每个探针保存构造参数、适用的参照配置、在查看被测计划输出前冻结的预期、实际观测，以及 `passed`、`failed`、`inconclusive`、`not-tested` 四态结果。`not-tested` 不进入通过率分母。

| 探针 | 构造方法 | 条件性区分与限制 |
|---|---|---|
| P1 即时收益陷阱 | 动作 A 立即得分略高但导致后续大损失，动作 B 延迟收益更高 | 在公共估值和候选面固定时比较单步与深层配置；不能排除带风险项的单步估值 |
| P2 剪枝陷阱 | 最优动作位于即时评分 Top-k 之外，系统改变 k 和 width | 检查 Beam 候选剪枝；必须输出实际根保留集合，并避开与测试目标无关的永久身份剪枝 |
| P3 对手回应陷阱 | A 裸收益高但存在强反击，B 对最佳回应更稳健 | 可比较固定树中的 max/min 与 max/chance；带威胁估值的 Greedy 或带回应概率的 Expectimax 也可能选择 B |
| P4 chance 概率扰动 | 保持其他因素不变，改变随机分支概率并观察动作翻转 | 检查冻结配置是否符合概率模型预测；ISMCTS 确定化分布也可能产生同类翻转 |
| P5 深度陷阱 | 只有搜索深度达到 d 才能发现关键收益或风险 | 比较同族不同深度；若其他族在浅层已有相同预测，则不能据此区分族 |
| P6 搜索预算与种子 | 对同一状态重复多个 ISMCTS 工作量和搜索种子 | 观测被测动作与参照的一致率、翻转率和方差；visit/Q 只用于参照自身诊断 |

探针状态必须经真实引擎校验合法性。探针生成规则和预期先在参照实现上验证，再冻结用于被测计划；不得根据 test 上观察到的被测动作反向修改探针。pilot 可以调试参照实现，但不能使用 test 结果调整探针。

探针通过只表示“被测行为与该冻结配置的条件性预测一致”，不表示其他族必然不能产生同样行为。若两个配置在自然状态和全部探针上给出相同动作预测，应把它们合并为行为等价类，输出并列或不可识别，不能分别领取不同族标签。

A*/best-first 的 frontier 日志只能验证参照实现自身。没有 LLM 对应日志时，只能报告最终策略相似性，不能宣称识别了其搜索过程。

## 统计规程

1. 在查看 test 结果前冻结最小实际差异 `delta`。state-micro 与 plan-macro 如使用不同阈值，必须分别记录；可从 2 个百分点的 agreement 差作为 pilot 讨论起点，但最终值只能依据非 test 数据确定。
2. 冻结两个估计量：state-micro 按固定抽样权重对每个有效状态计权；plan-macro 先在每个计划谱系内按固定规则聚合，再对计划谱系等权。分类只使用其中一个主估计量，不能在查看结果后选择更有利者。
3. 使用分层 bootstrap：先重采样计划谱系，再在抽中的父簇内重采样 game 和 state。每个 replicate 分别按冻结权重重新计算 state-micro 与 plan-macro，不能把计划等权结果直接当作 state-micro。建议至少 2000 次，并报告有效 replicate 数。
4. 对所有参照族使用同一组重采样索引，计算配对差值和区间。多族确认性比较使用同时区间，或使用 validation 预先指定的比较集合；若使用 p 值，采用 Holm 等多重比较修正。只运行一次 test 不免除多族、多配置或多分层选择问题。
5. 随机参照和 ISMCTS 先在每个状态内按冻结规则对搜索种子聚合，再进入上层重采样；同时保留种子方差和动作翻转率。不得从 test 上挑选最有利搜索种子。
6. 报告总体值、plan-macro 值、决策来源值和预先指定的状态分层值，检查是否主要由少数计划谱系或长对局贡献。计划谱系数量较少时，补报逐一排除谱系后的结果。
7. `stratified-mixture` 的分层、最低样本量、稳定性和多重比较方法必须预先冻结，并要求 validation 与 test 方向一致。事后发现的分层只作探索性结果，不能直接改变主分类。
8. 排除规则按决策来源、计划和分层报告数量；对高排除比例计划补做敏感性分析。数据质量不足时直接输出 `unidentified`，不得用减少分层或放宽动作匹配来获得标签。

## 判定规则

以下规则只使用 manifest 冻结的主估计量和主 agreement 口径。Uniform Random 只作随机机会参照，不能领取 `closest-single-family` 标签。

判为 `closest-single-family` 必须同时满足：

- 冻结 test 上该族按预定主口径（exact-match 或 tie-aware-match）计算的 Top-1 agreement 最高；
- 对该族与每个竞争族的配对差，使用预先指定的同时区间或确认性区间，区间下界都大于 `delta`；这表示优超幅度也达到实际意义阈值，而不仅是排除零；
- 对 Uniform Random 的优势达到 manifest 冻结的最低要求；相对最高但不优于随机时输出 `unidentified`；
- 预先指定的必要探针预测与该族冻结配置一致，且没有与其他配置形成未解决的行为等价类；
- 逐一排除计划谱系和预先指定的关键分层后，结论没有由单一谱系、卡组或分层独占贡献；
- 结论明确限定 Track A 或 Track B 的适用范围。只有 Track B 时必须写明搜索与估值组合，regret 不参与此项判定。

判为 `statistical-tie` 必须满足：预先指定的并列集合内，所有相关配对差的同时或调整后区间都完整落入 `[-delta, +delta]`，并且集合外没有族通过优超判定胜过整个集合。点估计差小于 `delta`、p 值不显著、两个独立区间重叠或配对区间很宽，都不能单独作为等效证据。

若预先指定的分层满足 `stratified-mixture` 的稳定性要求，优先输出 `stratified-mixture`，同时给出总体结果和各分层区间。若区间同时容许优超与等效、样本量不足、绝对拟合不足、动作对齐不足或决策来源无法确定，则输出 `unidentified`，并记录具体原因。

## 最小可执行版本

第一阶段只做 Random、公共估值 Greedy、受控 Beam、修正动作身份后的当前 ISMCTS，加 P1/P2/P6 和自然状态分层。严格 Minimax、完整 Expectimax、A*/best-first 和混合模型属于后续扩展。

原生 `BaselinePolicy` 和原生 `BoundedSearcher` 可以作为 Track B 的附加实现，但不能用来替代 Track A 的公共估值适配器。若第一阶段暂未实现 Track A，只能输出 Track B 的组合拟合结果。

建议实施顺序：

1. **Preflight**：核对当前 CLI 契约、trace/state 格式、决策来源字段和搜索 API；选少量已有计划跑 50–100 个状态的 pilot，只验证数据与对齐，不运行主分类。
2. **动作身份与转移**：实现完整 `actionKey`、跨确定化键、规范化并列处理和精确下标转移；把完整签名传入 ISMCTS 内部，并让所有转移失败可诊断。
3. **State loader**：只恢复可继续执行的 action 状态，判定 `decisionSource`，记录排除原因，检查版本和计划谱系划分，并断言所有参照收到相同 legal-action 哈希。
4. **Reference adapters**：实现公共组件接口，先接 Random、公共估值 Greedy、受控 Beam 和 ISMCTS；原生实现若进入 Track B，使用独立实现名和配置哈希。
5. **Metrics 与统计**：先实现 exact/tie-aware agreement、两个估计量、配对 bootstrap、优超与等效判定、多重比较和预算曲线；只有分数覆盖满足要求时再加 NLL。
6. **Probes**：实现最小合法探针，先验证参照配置自身的条件性预测，再冻结探针参数和预期。
7. **Calibration / validation / test**：按顺序冻结配置、主估计量、比较集合和分层，再运行主矩阵，生成机器可读结果和报告。
8. **扩展**：仅在最小版本显示有区分力且数据质量合格后，再实现严格 Expectimax/Minimax 或 frontier 方法。

建议新增代码位于 `packages/gi-agent/src/evaluation/search-behavior/`；若当前包结构已有更合适位置，按包约定调整。建议模块边界为 `types`、`state-loader`、`action-identity`、`references/`、`metrics`、`statistics`、`probes`、`analyze` 和 CLI。不要为了本实验修改 core 状态对象或绕过 Game/StateMutator。

## 测试要求

至少覆盖：

- 相同状态恢复得到相同签名，只接受可继续执行的 action 快照，合法动作哈希跨参照一致；
- `actionKey` 能区分同类型但不同技能、角色目标、非角色目标、调和弃牌和需要区分的实体实例；
- 打乱引擎动作顺序后，规范化动作表、最终并列选择和所有主指标不变；
- ISMCTS 跨确定化映射不会把同技能或同卡不同目标合并，无法映射时不会退化为取首项；
- 决策来源能区分 `rule-native`、`chance-applied`、`fallback` 和 `unknown`，旧产物字段不足时进入 `unknown`；
- 计划谱系、game、seed 和 state 划分符合冻结规则，没有禁止的跨集合重复；
- Track A 各适配器实际收到公共估值、对手、chance、信息和动作空间输入，估值应用位置符合契约；
- Beam 与 Greedy 的一致性测试除无对手回应、depth=1、公共估值外，还关闭或统一身份剪枝、fast 扩展、cross-round、额外 bonus 和 feasibility 过滤；
- chance 精确 EV 在手算小树上通过；
- 固定种子的随机参照和固定工作量 ISMCTS 可复现，实际完成预算、根保留集合和截断标记完整；
- 墙钟保护触发、部分求值、未搜索动作、空分布、零方差和缺失分数不会被静默当成有效完整结果；
- 配对统计单测覆盖优超、等效和证据不足三种情况，特别验证“不显著不等于等效”和“独立区间重叠不决定配对结论”；
- state-micro 与 plan-macro 在手算层级数据上分别得到预期权重，多重比较和共同重采样索引可复现；
- 探针结果只解释为冻结配置的条件性预测，行为等价配置不会被分成不同确定标签；
- 转移失败和参照内部跳过动作都会生成可诊断记录；
- 一个小型端到端 fixture 能从状态记录产出 predictions、metrics 和分类原因。

在 `packages/gi-agent` 下运行新增测试与 `pnpm check`。不得新增类型错误；若存在预存错误，单独列出，不混入本实验回归。

## 产物格式

建议输出到被忽略的 `output/search-behavior-<date>/`：

```text
manifest.json
states.jsonl
predictions.jsonl
probe-results.jsonl
metrics.json
report-data.json
REPORT.md
```

`states.jsonl` 每行至少含 stateId、lineageId、planId、gameId、split、strata、samplingWeight、stateSignature、legalActionHash、llmActionKey、alignmentQuality、decisionSource、chanceApplied、fallbackPolicy 和 exclusionReason。

`predictions.jsonl` 每行至少含 stateId、referenceFamily、implementationName、configHash、searchSeed、requestedBudget、actualBudget、determinizationsRun、engineTransitions、eligibleActionKeys、referenceActionKey、tieActionKeys、scores/distribution 的可选字段、scoreCoverage、truncated、transitionErrors、耗时和实现版本。

`probe-results.jsonl` 每行至少含 probeId、构造参数、参照配置哈希、冻结预期、实际观测、四态结果和不可判定原因。

`metrics.json` 至少包含主估计量、另一种聚合、决策来源与分层 agreement、配对差、同时或调整后区间、`delta`、多重比较方法、样本量、排除数、预算曲线和等效/优超/证据不足判定。`REPORT.md` 只从冻结的机器可读结果生成结论，不手工改写数字。

## 最终报告模板

```markdown
# 搜索行为识别结果

## 数据质量
计划谱系数量、对局数、原始/有效/排除状态数、完整动作身份比例、决策来源数量、split、版本和实际预算完整性。

## 主结果
主估计量、参照族、实现名、最佳配置、agreement、配对差、同时或调整后 CI、delta、多重比较方法和可用的 NLL。

## 曲线与探针
深度、宽度和预算曲线，注明是否同时改变剪枝；每个探针的 passed、failed、inconclusive 或 not-tested。

## 分层与决策来源
rule-native、chance-applied、fallback 分开报告；按预先指定的阶段、候选数、斩杀、威胁等分层列出结果。

## 动作质量
单独报告 regret 及其估计限制，不把它用作算法身份证据。

## 结论
closest-single-family / statistical-tie / stratified-mixture / unidentified，以及 Track A/B、决策来源、主估计量和适用范围。

## 限制
估值混淆、信息模型、行为等价类、ISMCTS 实现差异、未测算法族、排除偏差和不可识别项。
```

## Alternatives considered

- **只比较胜率或锦标赛评级**：拒绝。强度与搜索机制不是同一问题。
- **只比较单一最优配置的 Top-1 动作**：拒绝作为完整方案。容易把估值一致误认为搜索一致，也无法区分多个产生相同根动作的算法。
- **把关闭两个 gate 后的所有动作都当作规则原生行为**：拒绝。chance 和 fallback 仍会提供最终动作，必须按决策来源分开。
- **只在实验 adapter 外层增加完整动作对齐**：拒绝。当前 ISMCTS 内部已经会合并部分目标不同的动作，必须修正内部签名与跨确定化映射。
- **把差异不显著或独立区间重叠称为统计并列**：拒绝。统计并列需要配对等效区间，证据不足应归为不可识别。
- **从单个选中动作生成 LLM 排序或分布**：拒绝。没有额外激发程序时，只计算由单动作观测支持的指标。
- **让另一个 LLM 阅读计划文本后猜算法**：只能作文本风格注释，不能进入行为分类判据。
- **先训练合成算法轨迹分类器再分类 LLM**：可作为后续扩展，但参照分布与 LLM 域偏移较大，不能替代当前同状态直接对照。
- **强行输出唯一算法**：拒绝。允许等效并列、分场景混合和不可识别是实验设计的一部分。

## Consequences

本方案会增加状态恢复、动作身份、搜索内部适配、参照搜索和统计产物的实现成本，但能避免用胜率、文本印象、宽松动作匹配或错误等效判定给 LLM 错贴算法标签。

最小版本先回答“是否存在可复核的行为相似性”。只有公共组件对照和族内消融完成后，才进一步讨论估值、搜索结构、剪枝和状态分层的各自贡献。

完成定义：决策来源与动作对齐通过测试；ISMCTS 内部完整签名和规范化并列处理通过测试；至少四类最小参照可按固定工作量复现运行；主结果含正确的配对优超或等效区间，证据不足时不会误报并列；探针只作条件性证据且分层结果齐全；报告结论没有超出行为证据；所有配置、实际预算、排除规则和机器可读数据可供另一会话重算。
