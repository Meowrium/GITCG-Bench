# Agent Note: 离线启发式学习时间分桶遥测与分支分裂 Harness 设计

Status: proposed — Phase 1 至 Phase 3 实现、首轮消融与 B2 跨卡组强制查询复验均已落地并归档，保留原路径以维持入链稳定

## Problem

当前纯引擎反思管线只提供整局维度的规则触发计数与单条规则增删改补丁，缺少按回合分桶的激活、遮蔽、震荡与跨尺度冲突视图，也缺少一次完成分支解绑的复合编辑操作。

对照理论文档与仓库现有实现，具体差距如下：

- 理论形式化与多尺度扫描参考见 [problem-formulation-heuristic-learning.md](../../../../packages/gitcg-theory/gi-tcg/framework/problem-formulation-heuristic-learning.md) 与 [scale_design.md](../../../../packages/gi-agent/docs/scale_design.md)。同一条规则在一局的不同回合或阶段被多次触发时，整局聚合计数会抹平活跃窗口分化（时间混叠）；仅看整局触发次数为零也无法区分条件从未满足与长期被高优先级规则抢占（优先级遮蔽）。
- [plan-replay.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-replay.ts) 已有整局级的 `shadowedZeroHit` 统计，但缺少按回合分桶的 `matched_count`、`fired_count`、`shadowed_rate` 与抢占来源记录，且 `plan.flag.*` 仍按未置位求值（见 [v3_bugreport.md](../../../../packages/gi-agent/docs/v3_bugreport.md) 任务 2）。
- [mesh-stats.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/mesh-stats.ts) 已有意图转移边的 `shadowedBy` 与脚本事件统计，但缺少各意图的首次进入回合、平均驻留步数及脚本中断回合分布。
- [plan-patch.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-patch.ts) 单次补丁默认最多 8 条操作，仅提供单条 `revise` / `remove` / `add` 与意图节点操作，尚无原子化的规则分裂或全局规则下沉操作；[fields-lint.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts) 对重复与遮蔽的精准判定尚未按 [v3_bugreport.md](../../../../packages/gi-agent/docs/v3_bugreport.md) 任务 8 收敛。
- 与当前进行中的 [2026-12-17-v3-tool-prob-calc-experiment-plan.md](../testing/2026-12-17-v3-tool-prob-calc-experiment-plan.md) 的隔离边界：本方案属于反思期后验遥测与编辑协议扩展，不并入正在进行的精确概率计算工具对照实验，以免混淆两类能力的因果归因。

## Decision

### 设计边界与非目标

本方案把框架职责严格限定为两项：提供经过滤或按需查询的时间分桶与多尺度诊断视图，以及在补丁协议中提供低摩擦的规则分裂与意图下沉编辑操作。

- 不在框架内实现 GBDT 或任何自动分裂点搜索算法；博弈收益延迟且存在高阶上位性，不存在可微的局部加性残差，分支拆分与下沉判断完全交由受测模型完成。
- 严格遵守 Oracle 边界：所有遥测仅从训练种子池 $E_r$ 的纯引擎回放提取，不引入搜索估值，不接触测试池 $E_{\text{test}}$。
- 与 [2026-12-17-v3-tool-prob-calc-experiment-plan.md](../testing/2026-12-17-v3-tool-prob-calc-experiment-plan.md) 保持独立，不在该实验的 Stage 1 至 Stage 3 期间混入代码改动。

### 时间分桶遥测与多尺度诊断

离线后处理聚合器将己方每个决策点索引为 `(round_bucket, phase)`（回合分桶取 `R1`、`R2`、`R3+`，阶段保留 `initHands`、`roll`、`action` 等），按分支 ID 聚合以下只读信号：

- 基础分桶统计（按 `branch_id × round_bucket`）：`matched_count`（条件为真次数）、`fired_count`（通过优先级消歧并实际执行次数）、`shadowed_rate`（`(matched_count - fired_count) / matched_count`，高遮蔽率时附带抢占次数最多的前 1 至 2 条高优先级分支 ID `top_shadowing_branches`）、`cond_win_rate`（该分桶内至少触发一次的对局胜率）与 `sample_games`（样本局数），并补充同分桶胜率偏移 $\Delta P(b \mid r) = P(\text{Win} \mid b, r) - P(\text{Win} \mid \text{reached } r)$。
- 异常告警过滤（控制上下文 Token 预算，不输出全量稀疏矩阵）：仅优先透出跨回合胜率显著分化（各桶满足最小样本局数下限）、高频遮蔽（`matched_count` 高且 `fired_count` 极低）以及短周期震荡三类分支。短周期震荡通过相邻己方决策步的一阶转移统计识别高频自环 $b \to b$、二步往复 $b_a \to b_b \to b_a$ 或意图频繁切换，直接输出震荡对与发生回合。
- 有限状态控制器时间剖面（针对 `Mesh` 与 `Mesh+Script`）：补充各意图的平均首次进入回合 `first_entry_round`、平均驻留步数 `mean_dwell_steps`，以及脚本完成率与中断回合分布。
- 与 [scale_design.md](../../../../packages/gi-agent/docs/scale_design.md) 的多尺度扩展及逆向因果去噪衔接：同一离线后处理聚合器同时产出跨对阵子树胜率冲突表与胜败轨迹分叉回合（JS 散度）。若被动条件胜率受逆向因果（替罪羊效应，即仅在劣势或残局触发的防守与兜底分支天然胜率偏低）干扰明显，按成本从低到高提供三项备选去噪机制：基于公开数值状态拟合轻量经验胜率估计器 $\hat{V}^\pi(s)$ 并计算相邻回合跃变值 $\Delta \hat{V}^\pi_t$、仅对排序前 1 至 2 个高嫌疑中观分支触发断点反事实探针并重跑少量对局、以及由受测模型自建代理指标并由框架用终局胜负校验其预测力。

### 补丁协议扩展与静态校验适配

在补丁协议 $\mathcal{O}(T)$ 中新增两项低摩擦复合编辑操作，使受测模型识别出时间混叠后能够一次完成解绑而不撞上操作数配额或产生非法中间态：

- 新增原子复合操作 `split_rule`：输入 `target_rule_id` 与 2 条及以上子规则定义（各自附带新的回合、阶段或状态门控条件及优先级），确定性地用子规则替换原规则。该操作在补丁配额中计为 1 次逻辑操作，避免拆成 `remove` 加多条 `add` 导致超出 `maxOps` 上限或引发中间状态校验失败。
- 新增全局规则下沉操作 `demote_to_intent`：支持将某条全局规则迁移或复制下沉到指定意图节点的局部规则列表中，直接利用有限状态控制器的内部状态 $m_t$ 解除跨回合混叠。
- 静态校验适配（与 [v3_bugreport.md](../../../../packages/gi-agent/docs/v3_bugreport.md) 任务 8 合并实施）：在 [fields-lint.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts) 中调整重复规则与遮蔽检查，确保 `split_rule` 产出的互斥子规则不会误触发重复规则阻断；若分裂后的子规则在时间或状态条件上仍完全重叠且未拉开优先级，则在非阻断告警 $\mathcal{V}_{\text{adv}}$ 中给出提示。

### 接入模式与分阶段实施路径

底层纯 CPU 聚合器只实现一份，同时支持按需拉取与过滤摘要推送两种接入形态（沿用 [scale_design.md](../../../../packages/gi-agent/docs/scale_design.md) 的评测纯粹性原则）：主评测轨采用按需拉取的只读查询工具（复用只读工具分池通道，如 `query_temporal_aliasing`、`query_phase_divergence`、`query_subtree_conflicts`），将“选看哪个尺度、下钻到哪一层、改多大范围”的归因判断保留给受测模型；诊断分析期可并行开启“推拉双轨消融”（自由拉取轨对比过滤摘要推送轨），区分模型停滞源于诊断不足还是编辑合成失败。

实施拆分为三个阶段：

1. Phase 1（纯引擎离线信号验证）：前置完成 [plan-replay.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-replay.ts) 的 `plan.flag.*` 求值修复（[v3_bugreport.md](../../../../packages/gi-agent/docs/v3_bugreport.md) 任务 2），复用本轮实验结束后保留的训练回放日志，零模型费用实现并核查分桶统计、同分桶胜率偏移、遮蔽率、震荡对、意图时间剖面、跨对阵子树冲突与胜败分叉回合的信号质量。
2. Phase 2（复合编辑与校验适配）：在 [plan-patch.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-patch.ts) 实现 `split_rule` 与 `demote_to_intent`，在 [fields-lint.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts) 合并实施任务 8 与分裂子规则校验适配，并补充单元测试。
3. Phase 3（工具化接入与对照消融）：将 Phase 1 聚合视图接入按需拉取的只读查询工具通道，结合 Phase 2 复合编辑操作运行独立消融与推拉双轨消融，追踪 `split_rule` 与 `demote_to_intent` 的调用频次及后续代次胜率变化。

### 验证标准与排查清单

落地与验收时逐项核查以下三条硬条件：

- 字节级确定性：新增遥测采集仅作旁路日志聚合，不改变引擎随机流 $\omega$ 与解释器执行结果。
- Token 预算控制：所有遥测输出必须经过显著性阈值、最小样本局数与 Top-K 过滤，禁止将全量 `规则 × 回合` 稀疏表直接写入反思提示词。
- 可观测统计：在反思日志中记录 `split_rule` 与 `demote_to_intent` 的调用频次、校验通过率、实际触发率及后续代次胜率变化，支撑后续消融实验核验实际收益。

## Alternatives considered

- **在框架内实现 GBDT 式自动分裂点搜索**：七圣召唤终局收益延迟且存在高阶上位性，单步决策点没有可微的局部加性残差，且框架代劳分裂决策会破坏受测模型自主诊断与策略合成的评测边界，因此放弃。
- **将全量 `branch_id × round_bucket` 矩阵直接写入反思提示词**：稀疏大表会迅速耗尽上下文 Token 预算并引入噪声，稀释模型对高信号异常分支的注意力，因此改为显著性过滤与按需拉取查询。
- **仅报告原始 `cond_win_rate` 而不做同分桶偏移校正或逆向因果去噪**：长局或劣势触发的防守与兜底分支在原始条件胜率上天然偏低，易导致模型误删或误改正常救急规则，因此必须附带样本局数、同分桶平均胜率偏移 $\Delta P(b \mid r)$，并在干扰显著时接入轻量 $\hat{V}^\pi(s)$ 或断点反事实探针。
- **直接合并进正在运行的 `2026-12-17` 概率计算工具实验**：概率计算工具检验的是先验组合与超几何可行性估算能力，本方案改动的是反思期后验遥测与补丁编辑协议，混入同一轮实验会彻底混淆因果归因，因此另立提案排期至本轮实验结束之后。

## Consequences

- 本文保留在 `proposed` 状态与原路径以维持既有入链稳定；Phase 1 至 Phase 3 的工程实现、轨 A 复测、轨 B 消融与固定 `g0` 三臂消融读数已归档于 [2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md](../../implemented/testing/2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md)；一次性过早 `final` 退回引导与雷狼/雷合跨卡组复验已由 [2026-12-23-b2-crossdeck-telemetry-require-query-results.md](../../implemented/testing/2026-12-23-b2-crossdeck-telemetry-require-query-results.md) 归档（`pull-enforced` 查询覆盖 `16/16`，`split_rule` / `demote_to_intent` 仍为 `0/0`，两臂配对差值 95% CI 均跨 0）。后续策略程序形态备选改进见 [2026-12-22-policy-program-form-evolution.md](2026-12-22-policy-program-form-evolution.md)。
- 实施 Phase 1 前依赖 [v3_bugreport.md](../../../../packages/gi-agent/docs/v3_bugreport.md) 任务 2 修复 [plan-replay.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-replay.ts) 的 `plan.flag.*` 求值盲区，否则依赖状态旗标的规则遮蔽率统计会失真。
- 实施 Phase 2 时须与 [v3_bugreport.md](../../../../packages/gi-agent/docs/v3_bugreport.md) 任务 8 合并设计 [fields-lint.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts) 的重复与遮蔽校验规则，避免两套判定逻辑产生冲突。
- 理论依据与名词口径统一对应 [problem-formulation-heuristic-learning.md](../../../../packages/gitcg-theory/gi-tcg/framework/problem-formulation-heuristic-learning.md)。
