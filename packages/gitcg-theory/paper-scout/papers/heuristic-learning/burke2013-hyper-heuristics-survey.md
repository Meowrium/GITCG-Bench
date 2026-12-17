---
# Hyper-heuristics: A Survey of the State of the Art
# 超启发式：研究现状综述
- 来源 / Source: Burke, Gendreau, Hyde, Kendall, Ochoa, Özcan & Qu (2013). Journal of the Operational Research Society 64(12):1695-1724. DOI: 10.1057/jors.2013.71
- Authors / 作者: Edmund K. Burke, Michel Gendreau, Matthew Hyde, Graham Kendall, Gabriela Ochoa, Ender Özcan, Rong Qu
- Date / 日期: 2013-12（JORS 64(12)）
- Relevance Score / 相关度: ⭐⭐⭐⭐⭐

## Summary / 摘要

The canonical survey. Defines a hyper-heuristic as a search method or learning mechanism for selecting or generating heuristics, and classifies the field along two orthogonal dimensions: the nature of the heuristic search space (selection vs generation) and the source of feedback during learning (online, offline, none). Each dimension has a second level — constructive vs perturbative search paradigms. The paper traces the intellectual roots back to 1960s automated heuristic sequencing and parameter control, then reviews selection and generation methodologies in detail.

该领域的权威综述。把超启发式定义为“用于选择或生成启发式的搜索方法或学习机制”，并沿两个正交维度分类：启发式搜索空间的性质（选择 vs 生成）与学习反馈的来源（在线、离线、无）。每个维度还有第二层——构造式 vs 扰动式搜索范式。论文把思想源头追到 1960 年代的自动启发式排序与参数控制，然后详述选择类与生成类方法。

## Key Contributions / 主要贡献

- Provides the field's standard definition: a search method or learning mechanism for selecting or generating heuristics
  给出领域标准定义：用于选择或生成启发式的搜索方法或学习机制
- Two-dimension taxonomy: selection vs generation × online / offline / no learning, with a second level of constructive vs perturbative
  两维分类：选择 vs 生成 × 在线/离线/无学习，且每维有构造式 vs 扰动式第二层
- States the three defining criteria: a higher-level heuristic managing low-level heuristics; searching for a good method rather than a good solution; using only limited problem-specific information
  给出三条定义性判据：管理低层启发式的高层启发式；搜索好方法而非好解；只用有限的问题特定信息
- Traces roots to automated heuristic sequencing (1960s), automated planning control, parameter control, and automated learning of heuristic methods
  把源头追到自动启发式排序（1960s）、自动规划控制、参数控制与启发式方法的自动学习

## Connection to Our Work / 与我们的关联

This is the paper to cite whenever “levels” must be defined precisely: it separates the object-level axis (what is being searched: solutions vs heuristics) from the learning axis (when feedback arrives). Our decision-tree pipeline sits at generation × offline, which the taxonomy names exactly.

凡是需要精确定义“层级”的地方就引这篇：它把对象轴（搜索对象是解还是启发式）与学习轴（反馈何时到达）分开。我们的决策树管线正好落在“生成 × 离线”这一格，分类法有现成名字。

## Critical Assessment / 评价

**Strengths / 优点：** Definitional authority; taxonomy is widely reused; long historical section that prevents reinventing 1960s ideas.

**Weaknesses / 缺点：** Pre-LLM (2013); the LLM-as-generator case is absent; the taxonomy is descriptive, not predictive.

**Reproducibility / 可复现性：** Survey; no code.

## Action Items / 行动项

- [ ] Use the two-dimension taxonomy as the coordinate system in our related-work table
  把两维分类当作 related work 表格的坐标系
- [ ] Check our pipeline against the three defining criteria (esp. limited problem-specific information)
  用三条定义性判据自查我们的管线（尤其“有限问题特定信息”这条）

---

**收录来源 / Provenance**: 下载自 http://www.cs.nott.ac.uk/~rxq/files/HHSurveyJORS2013.pdf。

