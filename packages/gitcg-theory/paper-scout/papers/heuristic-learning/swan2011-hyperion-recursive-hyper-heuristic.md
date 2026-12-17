---
# Hyperion: A Recursive Hyper-heuristic Framework
# Hyperion：递归超启发式框架
- 来源 / Source: Swan, Özcan & Kendall (2011). LION 5, LNCS 6683:616-630. DOI: 10.1007/978-3-642-25566-3_48
- Authors / 作者: Jerry Swan, Ender Özcan, Graham Kendall
- Date / 日期: 2011（LION 5，LNCS 6683）
- Relevance Score / 相关度: ⭐⭐⭐⭐

## Summary / 摘要

An object-oriented domain analysis of hyper-heuristics that decomposes the domain into orthogonal generative policy components. The resulting Java framework permits recursive instantiation of hyper-heuristics over hyper-heuristics, via hierarchical nesting of local-search neighbourhoods. The authors note that, to their knowledge, no work had explicitly studied hyper-heuristics at depth greater than two, and present the nesting facility as a way to explore that space.

对超启发式做面向对象的领域分析，把该领域正交分解为可生成的策略组件。所得 Java 框架允许超启发式递归实例化在超启发式之上，通过局部搜索邻域的分层嵌套实现。作者指出，据其所知尚无工作显式研究深度大于 2 的超启发式，并把这种嵌套能力作为探索该空间的手段。

## Key Contributions / 主要贡献

- Orthogonal decomposition of the hyper-heuristic domain into generative policy components
  把超启发式领域正交分解为可生成的策略组件
- Recursive instantiation of hyper-heuristics over hyper-heuristics (depth > 2), implemented as a Java class library
  实现超启发式套超启发式的递归实例化（深度 > 2），以 Java 类库交付
- Hierarchical nesting of local-search neighbourhoods as the concrete mechanism for deeper levels
  以局部搜索邻域的分层嵌套作为更深层级的具体机制
- Explicit statement that depth > 2 was unexplored at the time
  明确指出当时深度 > 2 尚未被研究

## Connection to Our Work / 与我们的关联

This is the engineering counterpart to the design-space paper: it shows what a level-3 system looks like in code. The “no work at depth > 2” remark is a useful gap statement if we ever claim multi-level generation.

这是设计空间论文的工程对应物：展示了三层系统在代码里长什么样。“深度 > 2 无人研究”这句话，如果我们主张多层生成，是可以直接引用的空白陈述。

## Critical Assessment / 评价

**Strengths / 优点：** Concrete framework; makes the nesting idea executable.

**Weaknesses / 缺点：** Domain-specific modules (SAT, bin-packing, flow-shop, scheduling); no general empirical comparison; 2011-era Java.

**Reproducibility / 可复现性：** Class library described in the paper; availability not stated.

## Action Items / 行动项

- [ ] Cite the depth>2 gap when positioning multi-level heuristic generation
  定位多层启发式生成时引用 depth>2 的空白

---

**收录来源 / Provenance**: 下载自 https://www.graham-kendall.com/papers/sok2011.pdf。

