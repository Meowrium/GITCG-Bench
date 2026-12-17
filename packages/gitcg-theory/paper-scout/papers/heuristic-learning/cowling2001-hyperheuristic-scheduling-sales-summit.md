---
# A Hyperheuristic Approach to Scheduling a Sales Summit
# 超启发式方法：以销售峰会排班为例
- 来源 / Source: Cowling, Kendall & Soubeiga (2001). PATAT 2000, LNCS 2079:176-190. DOI: 10.1007/3-540-44629-X_11（本地 PDF 为同组作者的 parameter-free 扩展稿，标题作 “A Parameter-Free Hyperheuristic for Scheduling a Sales Summit”）
- Authors / 作者: Peter I. Cowling, Graham Kendall, Eric Soubeiga
- Date / 日期: 2001（PATAT 2000，LNCS 2079）
- Relevance Score / 相关度: ⭐⭐⭐⭐⭐

## Summary / 摘要

Introduces the hyperheuristic concept: a method that operates at a higher level of abstraction than metaheuristics, managing a set of simple, knowledge-poor low-level heuristics and deciding which one to call next. The interface between hyperheuristic and low-level heuristics carries only non-problem-specific information (CPU time, change in evaluation), so problem knowledge is barred from crossing it. A choice function ranks low-level heuristics by recent improvement, improvement of consecutive pairs, and time since last call; the paper analyses several such hyperheuristics on a real personnel-scheduling problem.

提出超启发式（hyperheuristic）概念：一种比元启发式处在更高抽象层的方法，管理一组简单、知识贫乏的低层启发式，并决定下一个调用哪一个。超启发式与低层启发式之间的接口只传递非问题特定信息（CPU 时间、评估函数变化量），问题知识被禁止穿越该接口。选择函数按最近改进量、相邻成对改进量、距上次调用的时间给低层启发式排序；论文在真实人员排班问题上分析了几种这样的超启发式。

## Key Contributions / 主要贡献

- Introduces the hyperheuristic concept and the term itself, framed explicitly as a higher level of abstraction than metaheuristics
  提出超启发式概念与术语，并明确把它定位为比元启发式更高的抽象层
- Defines the domain barrier: only non-problem-specific feedback (time, objective change) crosses the hyperheuristic / low-level-heuristic interface
  定义领域屏障（domain barrier）：只有非问题特定反馈（时间、目标变化量）可穿越超启发式与低层启发式的接口
- Gives an adaptive choice function that ranks low-level heuristics from their recent performance history
  给出自适应选择函数，依据低层启发式最近的性能历史对其排序
- Demonstrates parameter-free variants that remove hand-tuned weights from the choice function
  给出去参数化变体，去掉选择函数中手工调节的权重

## Connection to Our Work / 与我们的关联

This is the origin point of the level vocabulary the rest of the field uses: low-level heuristic → hyperheuristic, with an explicit abstraction gap and an information barrier. The domain barrier is the same constraint our engine-only pipeline imposes — the deciding layer may see outcomes and cost, not the hidden state.

这是整个领域层级词汇的起点：低层启发式 → 超启发式，二者之间有显式的抽象落差与信息屏障。领域屏障恰好对应我们 engine-only 管线的约束——决策层只能看到结果与代价，看不到隐藏状态。

## Critical Assessment / 评价

**Strengths / 优点：** Short, quotable, and the source of the definitional sentences later surveys cite verbatim.

**Weaknesses / 缺点：** Single application domain (personnel scheduling); the choice function is heuristic and hand-designed, not learned; no theory.

**Reproducibility / 可复现性：** No code (2000-era). The parameter-free variant is fully specified in text.

## Action Items / 行动项

- [ ] Quote the “higher level of abstraction than metaheuristics” sentence when defining levels in our write-up
  写层级定义时直接引“比元启发式更高的抽象层”这句
- [ ] Map the domain barrier onto our traceSignatures lean/full setting as a controlled variable
  把领域屏障映射到 traceSignatures lean/full，作为受控变量

---

**收录来源 / Provenance**: 下载自 https://www.inf.ufpr.br/aurora/disciplinas/topicosia/papers/hyper.pdf（PDF 首页标题为 parameter-free 版本）；著录按 PATAT 2000 / LNCS 2079 正式版。

