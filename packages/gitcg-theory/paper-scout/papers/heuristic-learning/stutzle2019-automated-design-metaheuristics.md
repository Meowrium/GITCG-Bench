---
# Automated Design of Metaheuristic Algorithms
# 元启发式算法的自动设计
- 来源 / Source: Stützle & López-Ibáñez (2019). In: Gendreau & Potvin (eds), Handbook of Metaheuristics, Springer, pp. 541-579. 本地 PDF 为 IRIDIA TR/IRIDIA/2018-008（2018-04）
- Authors / 作者: Thomas Stützle, Manuel López-Ibáñez
- Date / 日期: 2019（Handbook of Metaheuristics；TR 2018-04）
- Relevance Score / 相关度: ⭐⭐⭐⭐⭐

## Summary / 摘要

A handbook chapter on automating the design of metaheuristic algorithms. It formalizes the algorithm design space (components plus numerical parameters), reviews automatic algorithm configuration (racing, model-based, etc.), and then draws a distinction that matters for levels: a metaheuristic is a template, while a metaheuristic algorithm is that template instantiated with all design options and parameters fixed. Automating the former's instantiation and automating the generation of new templates are therefore two different tasks.

手册章节，讲元启发式算法的自动设计。它形式化算法设计空间（组件加数值参数），综述自动算法配置（racing、基于模型等），然后给出一条对“层级”很关键的区分：元启发式是模板，元启发式算法是把模板实例化、所有设计选项与参数都已确定后的算法。因此“自动实例化模板”与“自动生成新模板”是两件不同的事。

## Key Contributions / 主要贡献

- Formalizes the algorithm design space and the configuration problem over it
  形式化算法设计空间及其上的配置问题
- Surveys automatic algorithm configuration methods and their role in design
  综述自动算法配置方法及其在设计中的角色
- Distinguishes metaheuristic (template) from metaheuristic algorithm (instantiated), and hence automated design of algorithms from automated design of metaheuristics
  区分元启发式（模板）与元启发式算法（实例化产物），进而区分“算法的自动设计”与“元启发式的自动设计”
- Positions hyper-heuristics relative to configuration/tuning: hyper-heuristics do not address parameter tuning
  厘清超启发式与配置/调参的关系：超启发式并不解决参数调优问题

## Connection to Our Work / 与我们的关联

This chapter supplies the cleanest two-tier statement inside the “automated design” level: instantiate a fixed template vs invent a new template. Our decision-tree generator is the second kind (it emits new rule structures), which is a stronger claim than configuration and should be stated that way.

这一章在“自动设计”层内部给出了最干净的两级表述：实例化固定模板 vs 发明新模板。我们的决策树生成器属于后者（产出新的规则结构），这比“配置”强，应当在论文里这样表述。

## Critical Assessment / 评价

**Strengths / 优点：** Precise vocabulary; separates configuration, selection, and design without hand-waving.

**Weaknesses / 缺点：** Pre-LLM; assumes the design space is hand-specified by an expert.

**Reproducibility / 可复现性：** Survey/handbook chapter; tools (irace) referenced.

## Action Items / 行动项

- [ ] Use the template vs instantiated-algorithm distinction to describe what our generator outputs
  用“模板 vs 实例化算法”的区分描述我们生成器的产物

---

**收录来源 / Provenance**: 下载自 https://iridia.ulb.ac.be/IridiaTrSeries/rev/IridiaTr2018-008r001.pdf（IRIDIA 技术报告版）。

