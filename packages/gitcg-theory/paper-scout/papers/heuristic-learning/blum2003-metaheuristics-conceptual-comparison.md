---
# Metaheuristics in Combinatorial Optimization: Overview and Conceptual Comparison
# 组合优化中的元启发式：综述与概念比较
- 来源 / Source: Blum & Roli (2003). ACM Computing Surveys 35(3):268-308. DOI: 10.1145/937503.937505
- Authors / 作者: Christian Blum, Andrea Roli
- Date / 日期: 2003-09（ACM Computing Surveys 35(3)）
- Relevance Score / 相关度: ⭐⭐⭐⭐
- PDF: 未下载 — ACM 付费墙；IRIDIA 镜像已下线（GitLab 登录页）

## Summary / 摘要

Surveys the main metaheuristics from a conceptual rather than algorithmic angle, and introduces the I&D framework: every metaheuristic combines intensification (exploiting good solutions) and diversification (exploring the search space). Metaheuristics are characterized as high-level strategies that guide and control subordinate, problem-specific heuristics, which is the original “one level up” statement that hyper-heuristics later built on.

从概念而非算法角度综述主要元启发式，并提出 I&D 框架：每个元启发式都在组合强化（利用好解）与多样化（探索空间）。元启发式被刻画为引导并控制从属的、问题特定启发式的高层策略——这正是后来超启发式所继承的“高一层”表述。

## Key Contributions / 主要贡献

- Introduces the intensification/diversification (I&D) framework as a unifying lens
  提出强化/多样化（I&D）框架作为统一视角
- Characterizes metaheuristics as high-level strategies controlling subordinate heuristics
  把元启发式刻画为控制从属启发式的高层策略
- Compares ACO, GRASP, iterated local search, VNS, memetic and other families conceptually
  在概念层面比较 ACO、GRASP、迭代局部搜索、VNS、模因算法等家族

## Connection to Our Work / 与我们的关联

Provides the level-2 vocabulary: a metaheuristic is not a better heuristic but a strategy over heuristics. Our search/repair layer (re-planning, rollouts) is a metaheuristic in exactly this sense.

提供第二层的词汇：元启发式不是“更好的启发式”，而是关于启发式的策略。我们的搜索/修复层（重规划、rollout）正是在这个意义上属于元启发式。

## Critical Assessment / 评价

**Strengths / 优点：** The conceptual comparison is still the cleanest account of what makes something a metaheuristic.

**Weaknesses / 缺点：** 2003; no learning-based or LLM-based methods; heavy OR framing.

**Reproducibility / 可复现性：** Survey; no code.

## Action Items / 行动项

- [ ] Use the I&D lens when arguing that our rule set needs both exploitation and exploration knobs
  论证规则集需要利用与探索两类旋钮时用 I&D 视角

---

**收录来源 / Provenance**: 元数据核验自 ACM DL 与 mn_journals.bib；PDF 因付费墙未获取。

