---
# Principles of Metareasoning
# 元推理原理
- 来源 / Source: Russell & Wefald (1991). Artificial Intelligence 49(1-3):361-395. DOI: 10.1016/0004-3702(91)90015-C
- Authors / 作者: Stuart Russell, Eric Wefald
- Date / 日期: 1991（Artificial Intelligence 49）
- Relevance Score / 相关度: ⭐⭐⭐⭐
- PDF: 未下载 — Elsevier 付费墙；作者主页仅存 MITECS “Metareasoning” 条目（不同文献）

## Summary / 摘要

Provides a decision-theoretic account of metareasoning: rather than specifying a meta-level control policy by hand, it derives the value of a computation and uses it to select computational actions. Object-level reasoning decides what to do; meta-level reasoning decides what to think about. Alpha-beta pruning is given as an example of a metalevel decision that discards lines of deliberation because they cannot change the object-level choice.

给出元推理的决策论解释：不手工指定元级控制策略，而是推导一次计算的效用值，并据此选择计算动作。对象级推理决定做什么；元级推理决定想什么。Alpha-beta 剪枝被作为元级决策的例子——丢弃某些思考路径，因为它们不可能改变对象级的选择。

## Key Contributions / 主要贡献

- Derives a general formula for the utility of a computation
  推导出计算效用的一般公式
- Separates object-level reasoning (what to do) from meta-level reasoning (what to compute)
  区分对象级推理（做什么）与元级推理（算什么）
- Uses alpha-beta pruning as a canonical metalevel decision
  以 alpha-beta 剪枝作为元级决策的范例

## Connection to Our Work / 与我们的关联

This is the third axis of “levels”, and the one closest to game playing: not heuristics over heuristics, but computation over computation — when to stop thinking, how much to search, which line to abandon. Our time-budget and search-depth controls are metareasoning.

这是“层级”的第三条轴，也最贴近对局：不是启发式套启发式，而是计算套计算——何时停止思考、搜索多深、放弃哪条线。我们的时间预算与搜索深度控制就是元推理。

## Critical Assessment / 评价

**Strengths / 优点：** Foundational; gives levels a decision-theoretic meaning rather than a taxonomic one.

**Weaknesses / 缺点：** Assumes a utility model and probability estimates that are hard to obtain in practice; 1991 framing of search.

**Reproducibility / 可复现性：** Theory; no code.

## Action Items / 行动项

- [ ] Frame our time-budget controller as metareasoning, not as another heuristic
  把时间预算控制器表述为元推理，而不是又一个启发式

---

**收录来源 / Provenance**: 著录核验自 zbMATH Zbl 0737.68075 与 DOI 记录；PDF 因付费墙未获取。

