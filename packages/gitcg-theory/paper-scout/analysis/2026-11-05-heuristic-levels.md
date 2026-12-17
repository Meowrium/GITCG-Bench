# 启发式与“启发式学习”有没有分层级？——文献坐标与三条轴

Status: implemented —— 文献调研定稿（检索 2026-11-05）；产出是三条正交轴的坐标与可引用判据，不含实现项

> **状态：文献调研定稿** · 检索日期：2026-11-05 · 范围：回答“启发式 / 启发式学习是否存在层级”这一概念问题，给出可引用的坐标与判据；不含实现方案。
> **结论先行**：有层级，但“层级”在文献里至少指**三条互不相同的轴**，混用是这一题目下最常见的错误。三条轴正交，同一篇论文可以同时在两条轴上占位。
> **本轮入库**：14 篇（7 篇 arXiv 有 PDF，5 篇经典有 PDF，2 篇经典受付费墙只入笔记），全部落在 `papers/heuristic-learning/`。
> **配套说明**：面向系统性阅读的完整讲解见同目录的 `2026-11-05-heuristic-levels-explainer.html`，本文是它的精简版结论。

---

## 0. 三条轴，先分清再引用

| 轴 | 问的问题 | 层的名字 | 代表文献 |
|---|---|---|---|
| **轴一：被操作对象的层级** | 被搜索/被选择的东西是什么？ | 解 → 启发式 → 元启发式 → 超启发式 → 设计空间 | Cowling 2001；Burke 2013；Swan 2014；Stützle 2019 |
| **轴二：学习机制的层级** | 被更新/被学习的东西是什么？ | 参数 → 选择策略 → 启发式程序 → 学习器本身 | Stützle 2019；Kotthoff 2012；Kerschke 2019；Garouani 2025 |
| **轴三：计算控制的层级** | 被决策的是“做什么”还是“想什么/想多久”？ | 对象级计算 → 元级计算 | Russell & Wefald 1991 |

三条轴不能互相替代：

- 轴一回答“**启发式之上还有没有东西**”，答案是有的，而且可以递归。
- 轴二回答“**学习能发生在哪一层**”，答案是四层，且每层的产物形态不同（数值 / 选择器 / 程序 / 学习器）。
- 轴三回答“**决策本身能不能被当作对象来决策**”，答案是能，这是博弈 AI 里最贴切的一层，但它与轴一无关——元推理不是在启发式空间上搜索。

> **术语歧义提醒**：中文“启发式学习”有两读。AI 文献里指 **learning heuristics（学习启发式）**，即轴二；教育学/心理学里指 **heuristic learning（启发式地学习）**，那是另一条线（Gigerenzer & Todd 的“简单启发式工具箱”与生态理性，其“building blocks”是心理学构件层级，与 AI 的层级不同构）。本文只处理 AI/OR 这一支。

---

## 1. 轴一：被操作对象的层级

### 1.1 梯子本身

| 层 | 被操作的对象 | 定义性判据 | 代表文献 |
|---|---|---|---|
| L0 | 解（solution） | 直接构造/改进一个解 | 任意启发式算法 |
| L1 | 启发式（LLH） | 一条规则：贪心、最近邻、2-opt 邻域 | 领域特定，知识密集 |
| L2 | **元启发式**（metaheuristic） | 一套高层策略，**编排**对解的搜索（强化/多样化）；操作对象仍是**解** | Blum & Roli 2003；Glover 1986 |
| L3 | **超启发式**（hyper-heuristic） | 操作对象变成**启发式本身**：选择（selection）或生成（generation）；**领域无关** | Cowling 2001；Burke 2013 |
| L4 | **元-超启发式 / 递归超启发式** | 操作对象变成**超启发式**：超启发式套超启发式，深度可 > 2 | Swan 2011（Hyperion）；Swan 2014 |
| L5 | **自动设计**（automated design） | 操作对象变成**算法模板/设计空间** | Stützle & López-Ibáñez 2019；Zhao 2023 |

### 1.2 每一层的原话依据

**L2 的“meta”不改变操作对象。** Blum & Roli 把元启发式刻画为“引导并控制从属的、问题特定启发式的高层策略”。注意：这里的“高层”是**策略层级**，不是**对象层级**——元启发式仍然在解空间里搜索，只是它指挥的是别的启发式。这是全题最容易混的一点。

**L3 才是对象层级的跃迁。** Cowling 2001 的原句是判据的源头：

> “a heuristic that operates at a **higher level of abstraction** than current metaheuristic approaches. The hyperheuristic has **no problem-specific knowledge**. It manages a set of simple, knowledge-poor, **low-level heuristics**.”

Burke 2013 把它固化成三条定义性判据：

1. 它是**管理一组低层启发式的高层启发式**；
2. 它**搜索的是“好方法”而不是“好解”**；
3. 它**只使用有限的问题特定信息**（第三条被作者视为最关键的一条）。

第三条在工程上就是 Cowling 的**领域屏障**（domain barrier）：只有 CPU 时间、目标函数变化量这类非问题特定信号能穿越超启发式与低层启发式的接口。这一条对我们直接有用——它和我们 engine-only 管线“只给事实信号、不给隐藏状态”的约束是同一件事。

**L4 有形式化依据，不只是口号。** Swan 2014 的贡献是把超启发式的数学形式化扩展后**自然得到递归定义**：

> “This leads naturally to a **recursive definition** of hyper-heuristic.”

Swan 2011 的 Hyperion 是它的工程对应物，明确写了“instantiating hyper-heuristics over hyper-heuristics (perhaps recursively)”，并留下一句可引用的空白陈述：

> “to the knowledge of the authors, there has been **no explicit investigation** of the effect of instantiating hyper-heuristics to a **depth greater than 2**.”

**L5 内部还有两级**，这是 Stützle 2019 §5.3 最干净的表述：

- **元启发式 = 模板**（a set of rules or a template that needs to be instantiated）；
- **元启发式算法 = 模板的实例化**（all design options and parameter settings already defined）；
- 因此“自动实例化模板”与“自动生成新模板”是**两件不同的事**：前者是 automated design of metaheuristic **algorithms**，后者是 automated design of **metaheuristics**（generating new, general templates）。

这一区分对我们是硬约束：如果我们的生成器产出的是**新的规则结构**，那它属于后者，不能自我表述成“配置/调参”。

### 1.3 这一轴的常见误用

| 误用 | 为什么错 | 依据 |
|---|---|---|
| 把“GA 调参”叫超启发式 | 超启发式不解决参数调优问题 | Stützle 2019 §5.4 明说 hyper-heuristics 不 address 参数配置问题 |
| 把“元启发式”当作“比启发式更高级的启发式” | 二者操作对象不同：元启发式仍操作解 | Blum & Roli 2003 |
| 认为层级最多两层 | 递归定义允许任意深度，只是深度 > 2 缺实证 | Swan 2014；Swan 2011 |
| 把 Burke 的两维分类当成“层级” | 那是**维度**，不是梯子（见 §4） | Burke 2013 |

---

## 2. 轴二：学习机制的层级（“启发式学习”到底学什么）

判据只有一句：**被更新的对象是什么**。四层，产物形态各不相同。

| 层 | 学什么 | 产物形态 | 代表工作 |
|---|---|---|---|
| **S1 参数层** | 参数取值 | 一组数值 | irace / 自动算法配置；Eiben 的参数控制线（Stützle 2019 综述） |
| **S2 选择层** | 何时用哪个启发式/算法 | 一个选择器（分类器/回归器/bandit） | Rice 1976；Kotthoff 2012；Kerschke 2019；RLHH 2607.22036 |
| **S3 生成层** | 如何造新启发式 | 可执行程序（代码） | GP 超启发式；EoH 2401.02051；FunSearch；ReEvo 2402.01145；MuEvo 2608.03636 |
| **S4 元层** | 如何学习/如何设计 | 学习器、算子、模板生成器 | 元学习 2504.06207；AutoML；MeEvo 2606.14202（元认知进化） |

要点：

- **S2 与 S3 的分界就是 Burke 的 selection vs generation**，二者都叫“超启发式”，但学习产物一个是“策略”，一个是“程序”。写论文时把二者混称会直接丢掉贡献边界。
- **S3 内部还有一个新出现的跃迁：单启发式 → 启发式集合**。MuEvo 的论点正是“实际求解器依赖多个相互作用组件，而 LLM-AHD 只优化单个启发式”，它把进化单位改成 ensemble，反馈也改成 ensemble-level。这是“个体 vs 集合”的层级，不属于轴一的四层，值得单列。
- **S2 有理论支撑**：2607.22036 严格证明 RL 选择型超启发式在合适参数下**能**学会选择（此前结果是在很宽参数范围内**不能**）。这给“学习选择”提供了可证边界，而不是经验口号。
- **一个反直觉的警告**：2509.02782 表明，把低层启发式**集合的构成与变换**（接受准则、重复次数、扰动强度）设计好，一个**平凡随机选择器**就能在三个真实域上超过 SOTA 超启发式。也就是说，S2 的复杂学习可能被 S1/S3 的“设计”直接压过——加学习型选择器之前，先量出规则集设计本身的收益。

**不是层级、但常被误当层级的一维：online vs offline。** Burke 2013 把它列为分类的第二个维度（反馈何时到达），Swan 2014 更进一步说“给学习分配多少资源”本身是高层控制决策。它回答的是**学习在何时发生**，不是**学习在哪一层发生**。

---

## 3. 轴三：计算控制的层级（元推理）

Russell & Wefald 1991 给出的是决策论版本，不是分类学版本：

- **对象级推理**决定做什么（which action）；
- **元级推理**决定想什么、想多久（which computation）；
- 一次计算的**效用**可以推导出来，据此选择计算动作；
- Alpha-beta 剪枝被当作元级决策的范例：丢弃某些思考路径，因为元级定理证明它们不可能改变对象级选择。

对应到博弈 AI，这条轴长这样：

```
L1 评估函数（局面打分）        —— 轴一的 L1
L2 搜索策略 / 深度 / 时间分配   —— 元级计算
L3 是否继续思考 / 换哪种思考    —— 元推理（对 L2 的决策）
```

**这条轴与轴一无关**：元推理不是在“启发式空间”里搜索，而是在“计算动作空间”里搜索。把二者混起来，就会写出“我们用元推理做超启发式”这种不成立的句子。

---

## 4. 分类维度里的“层”：别把维度当梯子

Burke 2013 §3 的分类是**两维**，每个维度内部还有**第二层细分**：

| 维度 | 取值 | 说明 |
|---|---|---|
| 维 1：启发式搜索空间的性质 | **selection** / **generation** | 选现有 vs 造新的 |
| 维 2：学习反馈的来源 | **online** / **offline** / **none** | 解实例时学 vs 从训练集学 vs 不学 |
| 维 1 的第二层 | **constructive** / **perturbative** | 从部分解构造 vs 改完整解 |
| 追加维度（Swan 2014） | **heuristic autonomy** | 低层启发式自主程度 |

原文写的是 “A **second level** in this dimension corresponds to the distinction between constructive and perturbative search paradigms.”——这里的 “level” 是**维度内的细分**，不是层级跃迁。引用这句话时若不加说明，读者会以为作者在讲“第二层超启发式”。

---

## 5. LLM 时代新增的层

| 层 | 内容 | 出处 |
|---|---|---|
| prompt 层 | 自然语言指令 / few-shot 提示 | OPRO 2309.03409 |
| thought 层 | 自然语言“思路”，与代码分离存储 | EoH 2401.02051 |
| code 层 | 可执行启发式程序 | EoH / FunSearch / ReEvo |
| 回路层 | 进化回路本身（生成算子、元认知反思） | MeEvo 2606.14202 |
| 集合层 | 多个启发式作为一个进化单位 | MuEvo 2608.03636 |

一个**尚未定论**的概念问题：EoH 的 “thought + code” 双表示，算“同一层的两种表示”，还是“两层”？现有文献没有明确回答。若我们要在这个点上做概念贡献，这是一个可写的缝隙——但必须先说明它与轴一 L3（超启发式）不是同一件事，否则会被审稿人当成重复命名。

---

## 6. 落到我们项目（gi-agent 决策树管线）

### 6.1 我们的产物在哪一层

| 轴 | 我们的位置 | 说明 |
|---|---|---|
| 轴一 | **L3–L4**（生成启发式 / 生成规则集），不到 L5 | 生成器产出的是新的规则结构，不是“实例化一个固定模板”，因此属于 Stützle 意义上的 automated design of **metaheuristics**（新模板），而非配置 |

**判据已可实现（2026-11-09）**：上表「轴一 L3–L4、不到 L5」不再只是叙述。机械判据在 `packages/gi-agent/src/runtime/plan-oneshot/plan-diff.ts`：`templatedInstantiationOf` 把计划投影成**结构骨架**（键拓扑，以及谓词字段名、比较算子、动作种类等结构选择器；阈值、权重、目标 id、配额等取值擦成占位符），骨架相同 ⇒ 固定模板实例化，骨架变化 ⇒ 新规则结构；`designSpaceChangeOf` 单独判「设计空间本身是否变化」（实质顶层键的增删），它是 L5 的必要条件。实盘读数（`output/anchor-exp-v40/iterate`，64 对 r0→r1 真实代际编辑，5 个模型）：固定模板实例化 **0/64**、新规则结构 **64/64**、触及设计空间 **0/64** ⇒ 与「L3–L4、不到 L5」一致。同批的 `EditScope` 分布是 63/64 `EditScope.T4:package` + 1/64 `EditScope.T2:rule`，即当前管线的编辑作用域**几乎固定在整包级**：层级还没有作为自变量被变化，因此这批数据只能支持「产出新规则结构」，不能支持任何「层级—强度」关系。边界：该读数只覆盖这一批 run 的 r0→r1，不证明所有代次或所有模型都如此；要比较不同层级的强度，须按 C7 的受控编辑设计分层预注册任务（见备忘 §4 的失败归因耦合）。
| 轴二 | **S3 生成层**，且 **offline** | 赛前生成、赛中零 LLM 执行；反馈来自对局结果 |
| 轴三 | **无** | 当前不做元推理（不决定“要不要继续思考”），时间预算与搜索深度是外部固定参数 |

### 6.2 三个可立刻用的自查判据

1. **对象判据**：这一步操作的对象是解、是启发式、还是启发式空间？（决定它在轴一哪一层）
2. **更新判据**：这一轮被更新的是数值、选择器、程序、还是学习器？（决定它在轴二哪一层）
3. **计算判据**：这个决策是在决定“做什么”，还是在决定“想什么/想多久”？（决定它是否属于轴三）

### 6.3 可引用的英文句子模板

> Hyper-heuristics operate on a **search space of heuristics** rather than on solutions, and are domain-independent by construction (Cowling et al., 2001; Burke et al., 2013). Automated heuristic design with LLMs sits in the **generation** branch of this space and, when the produced artefact is a new rule structure rather than an instantiation of a fixed template, it constitutes automated design of **metaheuristics** rather than algorithm configuration (Stützle & López-Ibáñez, 2019).

### 6.4 三条常见误用（我们自己要避免）

- 把“规则集调参”说成“分层”；
- 把 online/offline 说成层级（那是维度）；
- 把“多规则集合”说成“更高一层”（集合是轴二 S3 内的单位变化，不是轴一的新层）。

---

## 7. 本轮入库清单（14 篇）

| 文件 | 轴/层 | 一句话 |
|---|---|---|
| `cowling2001-hyperheuristic-scheduling-sales-summit` | 轴一 L3 起点 | 首次给出“更高抽象层”定义与领域屏障 |
| `burke2013-hyper-heuristics-survey` | 轴一 L3 分类 | 两维分类 + 三条定义性判据，领域标准 |
| `swan2014-hyper-heuristic-design-space` | 轴一 L4 | 递归定义；学习即资源分配；heuristic autonomy |
| `swan2011-hyperion-recursive-hyper-heuristic` | 轴一 L4 工程 | 超启发式套超启发式；depth > 2 空白 |
| `stutzle2019-automated-design-metaheuristics` | 轴一 L5 | 模板 vs 实例化；算法自动设计 vs 元启发式自动设计 |
| `blum2003-metaheuristics-conceptual-comparison` | 轴一 L2 | I&D 框架；元启发式=控制从属启发式的高层策略（无 PDF） |
| `russell1991-principles-metareasoning` | 轴三 | 对象级 vs 元级；计算效用；alpha-beta 即元级决策（无 PDF） |
| `1210.7959` | 轴二 S2 | 算法选择综述，选择层最清晰的入口 |
| `1811.11597` | 轴二 S2 | 自动算法选择；静态 vs 动态选择 |
| `2303.06532` | 轴一 L5 | 元启发式自动设计综述；设计空间词汇 |
| `2504.06207` | 轴二 S4 | 元学习做选择+参数化；跨任务泛化 |
| `2607.22036` | 轴二 S2 理论 | RL 选择型超启发式的运行时间可证边界 |
| `2608.03636` | 轴二 S3 集合层 | MuEvo：进化单位从单启发式变成集合 |
| `2509.02782` | 轴二 S2 反例 | 集合变换设计好，平凡随机选择器即可胜 SOTA |

---

## 8. 待补（未入库，标注原因）

| 文献 | 用途 | 状态 |
|---|---|---|
| Pearl 1984 *Heuristics: Intelligent Search Strategies* | “弱方法/强方法”的经典分层 | 图书，无 PDF |
| Newell & Simon 1976 *Computer science as empirical inquiry* | 弱方法（weak methods）概念源头 | 待核原文页码 |
| Rice 1976 *The algorithm selection problem* | 选择层的原始问题表述（Advances in Computers 15:65-118） | 待补 PDF |
| Denzinger et al. 1996 | “hyper-heuristic”一词首次出现（技术报告，仅用一次） | 依 Burke 2013 转述，待核原文 |
| Ross 2005 *Hyper-heuristics*（Search Methodologies 教程章） | 教学式定义 | 待补 |
| Chakhlevitch & Cowling 2008 | 早期分类 | 待补 |
| 多层超启发式的最新实证（depth > 2） | 验证 L4 是否仍空白 | 待检索 |

---

## 9. 参考（DOI / 链接）

- Cowling, Kendall & Soubeiga (2001). *A Hyperheuristic Approach to Scheduling a Sales Summit.* PATAT 2000, LNCS 2079:176-190. DOI [10.1007/3-540-44629-X_11](https://doi.org/10.1007/3-540-44629-X_11)
- Burke et al. (2013). *Hyper-heuristics: a survey of the state of the art.* JORS 64(12):1695-1724. DOI [10.1057/jors.2013.71](https://doi.org/10.1057/jors.2013.71)
- Swan, Woodward, Özcan, Kendall & Burke (2014). *Searching the Hyper-heuristic Design Space.* Cognitive Computation 6(1):66-73. DOI [10.1007/s12559-013-9201-8](https://doi.org/10.1007/s12559-013-9201-8)
- Swan, Özcan & Kendall (2011). *Hyperion – A Recursive Hyper-Heuristic Framework.* LION 5, LNCS 6683:616-630. DOI [10.1007/978-3-642-25566-3_48](https://doi.org/10.1007/978-3-642-25566-3_48)
- Stützle & López-Ibáñez (2019). *Automated Design of Metaheuristic Algorithms.* Handbook of Metaheuristics, Springer, 541-579. [IRIDIA TR/IRIDIA/2018-008](https://iridia.ulb.ac.be/IridiaTrSeries/rev/IridiaTr2018-008r001.pdf)
- Blum & Roli (2003). *Metaheuristics in Combinatorial Optimization.* ACM Computing Surveys 35(3):268-308. DOI [10.1145/937503.937505](https://doi.org/10.1145/937503.937505)
- Russell & Wefald (1991). *Principles of Metareasoning.* Artificial Intelligence 49(1-3):361-395. DOI [10.1016/0004-3702(91)90015-C](https://doi.org/10.1016/0004-3702(91)90015-C)
- Kotthoff (2012). *Algorithm Selection for Combinatorial Search Problems: A Survey.* [arXiv:1210.7959](https://arxiv.org/abs/1210.7959)
- Kerschke, Hoos, Neumann & Trautmann (2018). *Automated Algorithm Selection: Survey and Perspectives.* [arXiv:1811.11597](https://arxiv.org/abs/1811.11597)
- Zhao, Duan, Yan, Cheng & Shi (2023). *Automated Design of Metaheuristic Algorithms: A Survey.* [arXiv:2303.06532](https://arxiv.org/abs/2303.06532)
- Garouani (2025). *Meta-Learning for Automated Algorithms Selection and Parametrization.* [arXiv:2504.06207](https://arxiv.org/abs/2504.06207)
- Oliveto, Wang, Wu & Xu (2026). *On the Runtime Analysis of Reinforcement Learning Hyper-Heuristics.* [arXiv:2607.22036](https://arxiv.org/abs/2607.22036)
- Lv, Lu, Liu, Zhang & Tang (2026). *MuEvo: LLM-Driven Evolution of Multi-Heuristic Ensemble.* [arXiv:2608.03636](https://arxiv.org/abs/2608.03636)
- Sobotka, Kletzander, Musliu & Rudová (2025). *Key Principles in Cross-Domain Hyper-Heuristic Performance.* [arXiv:2509.02782](https://arxiv.org/abs/2509.02782)
