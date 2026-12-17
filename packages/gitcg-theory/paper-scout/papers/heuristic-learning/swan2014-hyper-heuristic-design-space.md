---
# Searching the Hyper-heuristic Design Space
# 搜索超启发式的设计空间
- 来源 / Source: Swan, Woodward, Özcan, Kendall & Burke (2014). Cognitive Computation 6(1):66-73. DOI: 10.1007/s12559-013-9201-8
- Authors / 作者: Jerry Swan, John Woodward, Ender Özcan, Graham Kendall, Edmund K. Burke
- Date / 日期: 2014（Cognitive Computation 6(1)；PDF 为 2012 稿）
- Relevance Score / 相关度: ⭐⭐⭐⭐

## Summary / 摘要

Extends a mathematical formulation of hyper-heuristics to cover the generalized notion of “heuristics for searching the space of heuristics”. The extension yields a recursive definition of hyper-heuristics and a blackboard-style division of responsibility, in which heuristics annotate a shared workspace. The paper argues that allocating resources to online/offline learning is itself a high-level control decision (possibly made by another hyper-heuristic), and proposes heuristic autonomy as an additional dimension of the design space.

把超启发式的数学形式化扩展到“搜索启发式空间的启发式”这一广义概念。扩展后自然得到超启发式的递归定义与黑板式职责划分：各启发式向共享工作区写入标注。论文主张，把资源分配给在线/离线学习本身就是一项高层控制决策（可能由另一个超启发式来做），并提出“启发式自主性”作为设计空间的又一维度。

## Key Contributions / 主要贡献

- Gives a recursive definition of hyper-heuristics, making arbitrary nesting depth expressible
  给出超启发式的递归定义，使任意嵌套深度可表达
- Shows the generalized formulation implies a blackboard architecture with shared annotations
  证明广义形式化蕴含黑板架构与共享标注
- Reframes learning (online/offline) as resource allocation by a high-level controller rather than a static design choice
  把学习（在线/离线）重新表述为高层控制器的资源分配，而非静态设计选择
- Proposes heuristic autonomy as an additional design-space dimension
  提出“启发式自主性”作为设计空间的新维度

## Connection to Our Work / 与我们的关联

The recursive definition is the formal license for saying “hyper-heuristics over hyper-heuristics” — i.e. that levels are not capped at two. The blackboard framing also matches our trace-based architecture: heuristics read/write a shared trace instead of calling each other directly.

递归定义是“超启发式套超启发式”这句话的形式化许可——层级并不止于两层。黑板框架也贴合我们的 trace 架构：各启发式读写共享轨迹，而非直接互相调用。

## Critical Assessment / 评价

**Strengths / 优点：** Gives the level notion a formal (not just verbal) basis; connects levels to architecture.

**Weaknesses / 缺点：** Formal notation is Haskell-flavoured and hard to apply directly; the paper is programmatic, with limited empirical validation.

**Reproducibility / 可复现性：** Conceptual; one 3-SAT example.

## Action Items / 行动项

- [ ] Use the recursive definition when arguing that our generator can itself be evolved (depth > 2)
  论证生成器本身可被进化（深度 > 2）时用这个递归定义

---

**收录来源 / Provenance**: 下载自 https://people.cs.nott.ac.uk/pszeo/docs/publications/ss_hh.pdf。

