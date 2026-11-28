# Agent Note: AHL 对齐改造：off-policy replay 注入 reflect + 对手排程信息价值化（基于文献的设计草案）

Status: proposed —— 提案（待评审/挂起/未实施）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态：设计草案（待评审）** · 日期：2026-10-11 · 性质：基于文献的改造候选清单；**不改任何现有代码与产物 schema，不新增 harness 读数口径**
>
> 上游依据：
> - **范式锚点文献**：arXiv:2610.12341《Can AI Agents Learn Their Way to the Top?》（清华 AAArena / Adversarial Heuristic Learning，2026-10-08）——本文全部改造项的实证来源；笔记见 `packages/gitcg-theory/paper-scout/papers/`（入库中）
> - `../oracle-free-harness-metrics.md`（下称**口径文档**）§8 判读纪律、§9 消融判定、§10.18 `plan:arena`、§10.19 `plan:gate`
> - 2026-10-10/11 文献调研报告四份：`packages/gitcg-theory/paper-scout/reports-llm-to-decision-tree-policies-2026-10-10.md`、`reports-llm-structured-freedom-architectures-2026-10-10.md`、`reports-2026-update-interpretable-policies.md`、`reports-2026-update-llm-architectures.md`
> - 现状勘察：`output/l1-integration-battles-20261010/OBSERVATIONS.md`、`FORM-LIMITS-DETAILED.md`

## 0. 定位

arXiv:2610.12341 把"AI agent 在权重冻结下通过改可执行策略迭代爬天梯"形式化为 **AHL（Adversarial Heuristic Learning）** 并给出 12 游戏 × 1920 冻结人类程序的大规模实证。**本项目的 author → batch → reflect → gate 循环就是 AHL 的一个实例**（策略载体 = GamePlan 决策树而非自由代码）。本文把该论文的六条实证结论映射成 gi-agent 的候选改造项，并标注每项的证据强度与成本。

**边界（沿用口径文档 §8）**：本文一切读数建议都是过程读数；强度裁决仍归 `plan:gate` / `plan:arena` 配对胜率口径，N≥20、多种子纪律不变。

## 1. 论文结论 → 我们的现状 → 差距

| # | AAArena 实证结论 | 我们的现状 | 差距 |
|---|---|---|---|
| F1 | **稠密 replay 反馈 >> 二值胜负**（Pacman rank 1 vs 11） | reflect 已注入 plan_trace / thenMiss 三分 / digest / fallback_report | ✅ 已对齐，文献背书，无需动作 |
| F2 | **保留冠军快照**（单次修订常回退，Dorado 案例两次掉到 rank 43/46） | strength-gate promote/reject + alternates 换轴 | ✅ 已对齐 |
| F3 | **预算 ×3 打不破平台期**（Generals/LOTA 纹丝不动） | 实测"coverage 单调改善但胜率无代际增益"（口径文档 P2-1③） | ✅ 结论互证；**行动含义：reflect 停滞时加轮次无用，须换信息源或换表示** |
| F4 | **对手选择是杠杆**：agent 自选 ≈ 阶梯渐强 > 随机 >> 只打 top-4（最差） | arena 是全配对 round-robin；reflect 证据只来自固定对手 | ❌ **未对齐 → 改造项 R2** |
| F5 | **off-policy replay 破平台期**（Miracle：on-policy 卡 rank 26，看别人录像到 rank 15） | reflect 证据 = 本树自己的对局 trace，单一来源 | ❌ **未对齐 → 改造项 R1** |
| F6 | **84 个冠军策略 79% 是规则控制+启发式打分**；lookahead 仅 7/84 超 10%；non-rule 占比与 Elo 的 Spearman ρ=0.35 | 决策树形式常被质疑"表达力不够" | ✅ **树形式不是瓶颈的独立证据**；升级优先级应让给信息源与验证层 |

另有一条**警示性**结论：规则描述复杂度（AST 节点数）预测失败——12 游戏中未登顶的 6 个全是高复杂度端。七圣召唤规则复杂度远超该套件上限 ⇒ **规则理解的卸载（卡面事实表 / digest 模块化 / 机械骨架推导）是本项目最关键的护城河，应继续加码**。

## 2. 改造项 R1：off-policy replay 注入 reflect

**做法**：reflect 的 `--run-dir` 证据包目前只收本树对局。新增**他者 replay 通道**：从既有产物中选取**非本树**的对局记录——候选源按可得性排序：

1. 历史批次的他树 trace（`output/*/` 下各代 plan 的 plan_trace，量最大、零新对局）
2. baseline / evaluator policy 的 self-play replay（`self-play` 管线既有产物）
3. NN 参照实现（nn-bridge）的对局记录

**形态**：参照 `--note-file` 的注入模式（首轮 user 消息一个新段 `# Off-policy evidence`），内容为**压缩摘要**而非全文：按 matchup/阶段聚类的"他者在 X 局面做了什么、结果如何"，与本树同局面的选择并列。**token 预算必须设上限**（AAArena 附录 D 的教训：单游戏 token 消耗 16M–284M，五倍方差； dense ≠ 无界）。

**预期收益对应证据**：F5（off-policy 在 plateau 游戏上反超 on-policy）。**判读纪律**：该通道的产出修订仍须过 `plan:gate` 配对闸才计强度收益；off-policy 段本身只是 reflect 的输入扰动，属过程层。

**风险**：他者 replay 的视角/版本与当前树不一致（既往已踩过视角反转坑，口径文档 §10.30 修复批）⇒ 注入前必须过 `perspective.ts` 同口径渲染；旧产物版本不符时按 `--force` 既有降级规则处理。

## 3. 改造项 R2：对手排程的信息价值化

**做法**：AAArena F4 表明"只打最强对手"反馈最差、agent 自选与阶梯渐强最好。映射到本项目两个层面：

1. **reflect 证据层**：`--run-dir` 目前多目录交叉证据是手工给的；可加**对手多样性声明**（mirror / 不同 archetype / 不同强度档），缺多样性时给非阻断 warning（同 fields-lint advisory 通道）。
2. **arena/评测层**：`plan:arena` 的 round-robin 全配对是对标测量器，不动；但**开发期**的 batch/reflect 对局可按"阶梯"排程——从弱对手开始、随代际逐渐混入强对手，而非每代固定打 baseline。

**判读纪律**：对手排程变化是**实验条件变化**，跨代胜率读数在排程变化前后不可直接比（同口径断点规则）；强度裁决仍用冻结对手池的配对协议。

**与既有设计的关系**：`2026-10-08-arena-matrix-to-meta-solver.md` 的 meta-solver 是 arena 矩阵的**汇总层**改造，R2 是**采样层**改造，两者正交、可独立推进；若都做，meta-solver 的混合解 σ 反过来可以给 R2 的阶梯排程提供"按 exploitability 选对手"的量化依据（远期协同，不在本期范围）。

## 4. 明确不做的（依据 F3/F6）

- **不加 reflect 轮次预算**作为提强手段（F3：三倍预算无效）。
- **不把 lookahead/MCTS 塞进树**作为近期方向（F6：冠军策略 79% 规则+启发式，ρ=0.35 弱相关；远期 P4 方向见调研报告，但优先级低于 R1/R2）。
- **不改 arena 全配对协议**（它是对标测量器，F4 的教训只作用于开发期采样）。

## 5. 验收与推进顺序

1. R1 先行（信息源是 reflect 的输入，改动面 = 一个注入段 + 摘要器；零引擎改动）
2. R2 的 reflect 层 warning 其次（advisory 通道，不阻断）；arena 采样层排程最后（涉及实验条件管理）
3. 每项落地后的**首批读数只做过程观察**，强度裁决一律走 `plan:gate`（N≥20、配对、冻结对手、多种子）
