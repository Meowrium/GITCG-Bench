# LLM 启发式学习：层级划分与能力边界调研备忘

Status: implemented —— 调研备忘定稿（检索 2026-11-05，引用核验 2026-11-09）；只整理文献事实与定义方式，不含实验设计

> **用途**：供新会话讨论实验方案时直接引用。本文只整理文献事实与可用的定义方式，不含实验设计。
> **约束**：产物形态由 harness 固定（决策树/规则集）。层级不能按“产出什么类型的产物”定义，只能按“一次编辑改动多大范围”定义。
> **编号**：统一使用 `EditScope.T1:leaf / T2:rule / T3:unit / T4:package`；旧名 T1–T4 仅保留映射，与 `CostTier.T0–T3` 的成本层级无关。
> **检索日期**：2026-11-05；**引用核验**：2026-11-09（2412.17287 / 2605.25246 / 2602.16038 已入库，A2DEPT 附录按库内 PDF 复核）。库内 AHD 相关笔记 41 篇，另核 2610.12341。

---

## 0. 结论摘要

1. **没有现成的层级阶梯。** LLM 自动启发式设计（AHD）文献里存在八种“层级切分”，但它们切的是不同对象，互不重合，拼不成一把梯子。
2. **只有一种切分能在“产物固定”的约束下直接用**：A2DEPT 的“组件级 vs 系统级”，判据是**这次修改是否改动控制流**。其余七种都是“两个不同对象/两个阶段”，不是同一产物内部的层级。
3. **能力边界有四篇在测，只有一篇的自变量近似层级**：分别是“有无搜索”“规则说明规模”“组件级 ／ 系统级”（A2DEPT，且只有两点）与“真实规模下的高效算法设计能力”（FrontierOR，规模是设置而非自变量）。
4. **最接近的空白**：A2DEPT 已把一次编辑的作用范围当自变量，但只给两点读数（目标值与非可执行率）；仍没有人按层测 LLM 的成功率、所需迭代数与失败方式。
5. **一个可迁移的经验事实**：在 84 个冠军智能体里，79% 的产物是规则控制加启发式打分，前瞻超过决策代码 10% 的只有 7 个。即使更高的层可用，智能体仍收敛到最低那层。

---

## 1. 约束对层级定义的限制

产物固定之后，“层级”只剩一种有意义的读法：**同一种产物内部，一次编辑的作用范围**。理由有三条。

- 产物类型固定，“设计出更强的产物类型”这条路被排除；能变的只有同一棵树里改什么。
- 作用范围可以由 diff 直接判定，不需要人工解释，也不依赖 LLM 自评。
- 这条判据与 A2DEPT 的判据同构（他们用“是否改控制流”分两级），所以文献里的失败分析可以直接借用。

按作用范围，固定产物内部可以分出四级。判据是**合并后 diff 的最小完整包含范围**，不是 op 数量。

| 级 | 改动范围 | diff 判定 | 自动判定难度 |
|---|---|---|---|
| EditScope.T1:leaf | 一条现有规则内的一个行为叶，例如常量、阈值、过滤器或权重 | 只改一个行为叶，不改 priority，不增删规则 | 低 |
| EditScope.T2:rule | 单条规则 | 增删改一条“条件到动作”的规则 | 低 |
| EditScope.T3:unit | 一个结构单元：规则组、phase、intent、opening 节、顶层段或 fallback | diff 不跨结构单元，也不跨计划层 | 中 |
| EditScope.T4:package | 树的分解方式、多个结构单元、多个计划层或整份计划 | 跨单元或跨层的内容必须作为一个包提交 | 高 |

EditScope.T4:package 的自动判定最难，因为“分解方式变了”与“结构大改”在文本上可能长得很像。若要做 EditScope.T4:package，需要事先定义一组合法的分解维度，把判定变成“分解维度标签是否变化”。

---

## 2. 八种层级切分，只有一种可迁移

| 工作 | 切分 | 判据 | 是否“同一产物内部的层级” |
|---|---|---|---|
| **A2DEPT** 2604.24043 | 组件级 ／ 系统级 | 修改是否改动控制流 | **是** |
| **SeaEvo** 2604.24372 | 策略空间 ／ 程序空间 | 表示形式：策略是新增的持久状态 | 否，新增了一层表示 |
| **CCTS** 2602.03132 | 概念层次 ／ 程序 | 从已生成程序里学出来的概念树 | 否，新增了一层表示 |
| **know-first** 2605.06123 | 知识状态 ／ 代码实例 | 搜索对象是知识还是代码 | 否，是两个产物 |
| **MuEvo** 2608.03636 | 集合 ／ 单一启发式 | 进化单位 | 否，是单位变化 |
| **MeEvo** 2606.14202 | 元认知环 ／ 自然进化环 | 两个进化回路 | 否，是两个阶段 |
| **HeurAgenix** 2506.15196 | 选择 ／ 生成 | 超启发式的两支 | 否，是两个阶段 |
| **RAISE** 2606.31801／**ASRO** 2601.22896 | 启发式 ／ 实例 | 被优化的对象 | 否，是双层优化 |

这条区分很关键：只有 A2DEPT 在问“同一个东西改得多深”，其余都在问“在哪个对象上工作”。前者的失败分析（跨模块一致性）可以直接对应到我们的 EditScope.T3:unit / EditScope.T4:package；后者的结论只能用来论证“还有别的层可做”，不能直接借用其度量。

### A2DEPT 的具体发现

- 模板绑定会把搜索限制在组件级调优，封住性能上限；放开到系统级后，预算越长优势越明显。
- 分层算子：宏变异做范式级重构，新结构确定后再做细粒度改进。
- **系统级失败方式**：重构不完整。LLM 发起全局数据表示变更（把集合换成位掩码），核心搜索逻辑改对了，但扰动算子与改进阶段仍传集合，运行时报类型错误。作者的判断是：这不是依赖缺失，而是**跨模块数据契约没贯彻**，依赖闭包修不了（附录 F.2，IDs 158/160，Fig.5；正文 §4.3 末尾原话 “programs are syntactically complete but violate type contracts”）。
- **作用范围确实被当过自变量，但只有两点**：Fig.1(b) 把演化目标从评分启发式扩到带回溯策略、再加利用率机制，报告目标值变好而不可执行率（红虚线）上升；Table 4 Part A 的 Variant-I（Fixed-template）在 CVRP / FJSP 上为 16.15 / 26.30，完整 A2DEPT 为 8.79 / 18.95。两处都不给按层的成功率、迭代数或失败分布。

这条对固定产物同样成立：EditScope.T3:unit / EditScope.T4:package 的改动要跨多条规则维持同一套约定（字段含义、优先级的高低、覆盖边界），一致性维持不住时，产物仍然“可解析”但行为错乱。

---

## 3. 能力边界：四篇在测，只有 A2DEPT 的自变量近似层级

| 工作 | 自变量 | 结论 | 对固定产物的可迁移性 |
|---|---|---|---|
| **2407.10873** | 有无搜索、用哪个模型 | 单靠 LLM 生成不够，必须配搜索；性能跨问题、跨模型差异大 | 中：说明搜索必要，不涉及层级 |
| **2610.12341** | 规则说明规模、产物类型 | 大规则说明的 6 个游戏无人登顶；产物收敛到规则加打分；预算翻三倍不破平台期，off-policy 回放可以 | 高：产物同为代码策略 |
| **A2DEPT** 2604.24043 | 组件级 ／ 系统级 | 系统级收益更大；失败集中在跨模块一致性 | 高：判据可直接搬 |
| **FrontierOR** 2605.25246 | 设置：真实规模任务（180 个 OR 论文任务），不是被操纵的自变量 | 能力口径是“设计高效算法”：质量（落在验证过的 Gurobi 参考解 1% 内）+ 效率（同预算下不慢于 Gurobi）；最强 one-shot 仅 31% 同时达标，test-time evolution 在选定难题上 50% | 低 |

另外两篇提供的是分类而非边界：

- **2410.14716**：按 LLM 的角色分四类（优化器、预测器、提取器、设计者）。这是“模型参与方式”的分级，不是启发式的分级。
- **2602.16038**（Heuristic Search as Language-Guided Program Optimization，2026-02-17，8 页短文）：把发现流程拆成前向评估、后向分析反馈、更新三段，并指出若干流行 AHD 方法是该框架的受限实例。这是流程分解，不是层级。

---

## 4. 空白为什么一直空着

三个结构性原因，都是评估口径造成的，不是没人想到。

1. **模板化是为了让评估可比。** 整个算法的表现难以自动评估，于是基准固定模板、只让模型改组件。模板化恰好抹掉了层级差异。要突破就得自己造可执行性维护环（A2DEPT 的做法），成本高。
2. **产物表示只有代码。** 层级差异落到代码上就被淹没：一次“新范式”和一次“大重构”在文本上都是 diff。
3. **失败归因耦合。** 高层失败表现为“不可执行”或“跨模块不一致”，与“启发式质量差”混在同一个指标里，分不开。

固定产物的设定反而绕开了前两条：产物类型不变，层级差异只体现在 diff 的作用范围上，评估口径天然一致。这是这个设定相对文献的优势，值得在写作时点明。

---

## 5. 可引用的空白陈述

> To our knowledge, no prior work measures LLM capability across more than two levels of heuristic-edit scope with the artifact held fixed. The closest evidence is two-point and incidental: A2DEPT enlarges the evolution target from a scoring heuristic to full solver control and reports that objective values improve while the non-executable rate rises (Fig. 1(b)), and it compares a fixed-template variant against open-ended design as a single row of a component ablation (Table 4, Variant-I); neither reports per-level success rates, iterations-to-target, or failure-mode distributions. Other decompositions each isolate a different boundary — representation (SeaEvo, CCTS), search object (know-first), or optimization target (RAISE) — without varying the scope of one edit.

配套的分界轴（说明我们与 A2DEPT 的差别）：A2DEPT 只分两级，作用范围的变化只用作预实验（Fig.1(b)）与消融表里的一行（Table 4 Variant-I），且允许产物跨模板变化；我们的产物固定，层级由 diff 作用范围定义，可以细分到 EditScope 四级，并把“同一产物内改得多深”当自变量测成功率、迭代数与失败方式。

---

## 6. 从文献里抽出的指标与失败方式

| 指标／现象 | 定义 | 文献依据 |
|---|---|---|
| 可接受率 | 产出能否被 harness 解析并通过静态检查 | A2DEPT 的程序维护环 |
| 达标迭代数 | 达到目标胜率所需的编辑轮数 | 通用 |
| 跨模块一致性错误 | 改动在多条规则间没有贯彻同一约定，产物可解析但行为错乱 | A2DEPT 附录 F.2（Case Study II，Bitmask Refactoring Trap，IDs 158/160，Fig.5） |
| 近重复率 | 新产出与档案中已有条目的结构相似度 | SeaEvo 的动机、MuEvo 的集合级筛选 |
| 平台期 | 预算翻倍后的增益是否为零 | 2610.12341 |
| 规模敏感度 | 规则数与条件数增长后的表现变化 | 2610.12341 的 AST 规模切分 |
| 层级收敛 | 产出集中在哪一级，偏离高层多少 | 2610.12341 的六族代码普查 |

上表的七个指标已按**逐代事实**实现在 `packages/gi-agent/src/runtime/plan-oneshot/heuristic-metrics.ts`：`HEURISTIC_METRIC_MAP` 是代码与文档共用的映射表，`heuristicMetricsOf` 逐项计算。映射口径：可接受率读 `plan:validate` 与 `fields-lint` 的结果；达标迭代数与平台期读逐代 readout（trace summary 的 coverage/fallback 或 `plan:gate` 的配对差）；跨模块一致性错误读 `fields-lint` 的 chain/sequence/mesh 三类 findings 与静态回放的 thenMiss 差异；近重复率读 pattern-stats 的重复分组（或 `plan-diff` 的骨架相同判定）与单元数；规模敏感度读规则数/条件数对 readout 的 OLS 斜率；层级收敛读 `plan-diff` 的 `editScopeOf` 分布。缺字段一律 `n/a`（`value: null`），不用 0 代替，也不把七项合成单一分数。

---

## 7. 待核清单

已核（2026-11-09；依据 arXiv 元数据与库内 PDF，三条已入库并各有一篇笔记）：

- **LLM4AD 平台**（2412.17287，v2 2026-02-26；https://arxiv.org/abs/2412.17287）：任务与接口**没有**按层级切分。三个模块是搜索方法 / LLM 接口 / 任务评估接口（§2.1），任务按**领域**分类（优化、机器学习、科学发现；20+ 现成任务、计划 160+，§2.4.1 Table 1），扩展性写成“加方法 / 加任务 / 加 LLM 采样器”（§4.1–4.3）。因此它不能当“任务已按层级切”的证据，层级变量只能作为外部标注。
- **A2DEPT 附录 F.2**（2604.24043，库内 PDF 第 37–38 页；https://arxiv.org/abs/2604.24043）：确为系统级失败分类，标题 “F.2. Case Study II: Failure Analysis and AAD Risks”，机制是“重构不完整”——LLM 把集合换成位掩码（Bitmask Refactoring Trap，IDs 158/160，Fig.5），扰动算子（kick move）与最终改进阶段仍按集合传参，出现类型不匹配；作者明确这不是依赖缺失而是跨模块数据契约未贯彻。正文 §4.3 末尾（Case Study 段）有指向它的引用（“programs are syntactically complete but violate type contracts”）。
- **FrontierOR**（2605.25246，v3 2026-05-30；https://arxiv.org/abs/2605.25246）：“能力”口径既不是“任务规模当自变量”也不是“算法复杂度”，而是真实规模下的高效算法设计，操作化为质量（落在验证过的 Gurobi 参考解 1% 内）与效率（同预算下不慢于 Gurobi）两轴；180 个任务取自 OR 顶刊论文并配隐藏专家验证套件。最强 one-shot 仅 31% 同时达标，test-time evolution 在选定难题上 50%。
- **2602.16038**（Heuristic Search as Language-Guided Program Optimization，2026-02-17，8 页，under review；https://arxiv.org/abs/2602.16038）：§3 的三段式描述与摘要一致（前向评估 / 后向分析反馈 / 更新式程序精修），四个真实 CO 领域，未见测试集 QYI 最多 +0.17，并指出若干流行 AHD 方法是该框架的受限实例。

仍未核（不在本轮范围）：

- **2610.12341 附录的六族代码分类口径**：判断“产物收敛到低层”这个结论有多可靠，取决于这份分类是自动还是人工；本轮未查该附录。

---

## 8. 库内路径

| 内容 | 路径 |
|---|---|
| A2DEPT、SeaEvo、CCTS、2407.10873 | `papers/llm-combinatorial-optimization/` |
| LLM4AD、FrontierOR、2602.16038（2026-11-09 入库，各带笔记与 PDF） | `papers/llm-combinatorial-optimization/` |
| know-first、MuEvo、MeEvo、HeurAgenix、RAISE、ASRO | `papers/llm-combinatorial-optimization/`、`papers/heuristic-learning/` |
| 超启发式的层级定义（对象层、学习层） | `papers/heuristic-learning/` 与 `analysis/2026-11-05-heuristic-levels.md` |
| 表示层（符号与数值）的系统说明 | `analysis/2026-11-05-heuristic-levels-explainer.html` 第 4 节 |
| AHL 与 AAArena 的协议细节 | `papers/llm-gaming/2610.12341.md` |
