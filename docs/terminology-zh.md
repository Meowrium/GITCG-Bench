# 纯中文术语措辞校正表

本文件承载本仓**纯中文术语**（无 English 形态）的措辞校正，与 [terminology.md](terminology.md) 分工：后者只维护中英配对术语（English、中文、首次出现、不要译作四列）。

<!-- 本表只收纯中文术语；中英配对术语见 terminology.md。「首次出现」必须指向**逐字含该行「当前中文」形态**的定义文件；候选取池与检查同一文件集（tracked ∪ 未跟踪未忽略），文件里的链接须能从本文件解析；候选多处时**源码（头注/定义段）优先于二手文档**，其次才是 glossary 条目；写「—」表示找不到合适归属，需人工补。「更改为」列是人工措辞决定，「首次出现」列是可机械核的归属，二者相互独立：改「更改为」不动「首次出现」，核「首次出现」不问「更改为」。 -->

**填写约定**：「更改为」列留空 = **维持当前措辞**；需要改写时在「更改为」填入新措辞，「当前中文」与「首次出现」两列不动。

| 当前中文 | 更改为 | 首次出现 |
| --- | --- | --- |
| 长链专项 |  | [attribution-pipeline.md](./contracts/attribution-pipeline.md) |
| 契约类型族 |  | [attribution-pipeline.md](./contracts/attribution-pipeline.md) |
| 策略排名 |  | [attribution-metrics.md](./contracts/attribution-metrics.md) |
| 机械推断 |  | [attribution-metrics.md](./contracts/attribution-metrics.md) |
| 提前收敛点 |  | [attribution-metrics.md](./contracts/attribution-metrics.md) |
| 难收敛点 |  | [attribution-metrics.md](./contracts/attribution-metrics.md) |
| 固定配对 |  | [attribution-metrics.md](./contracts/attribution-metrics.md) |
| 配对差分 CI |  | [attribution-metrics.md](./contracts/attribution-metrics.md) |
| 符号闸 |  | [attribution-metrics.md](./contracts/attribution-metrics.md) |
| 分辨率瓶颈 |  | [attribution-metrics.md](./contracts/attribution-metrics.md) |
| 按位置强制 |  | [window-counterfactual.ts](../packages/gi-agent/src/learning/attribution/window-counterfactual.ts) |
| 恒为零 |  | [action-attribution-spec.md](../packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md) |
| 身份判定错误 |  | [attribution-intervention.md](./contracts/attribution-intervention.md) |
| 候选差异 |  | [attribution-intervention.md](./contracts/attribution-intervention.md) |
| 受控探针 |  | [attribution-intervention.md](./contracts/attribution-intervention.md) |
| 单回合行动序列 |  | [attribution-intervention.md](./contracts/attribution-intervention.md) |
| 切分子窗口 |  | [window-slices.ts](../packages/gi-agent/src/learning/attribution/window-slices.ts) |
| 真行动决策点 |  | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) |
| 结算中途暂停点 |  | [attribution-intervention.md](./contracts/attribution-intervention.md) |
| 唯一身份 |  | [attribution-intervention.md](./contracts/attribution-intervention.md) |
| 弱身份 |  | [attribution-intervention.md](./contracts/attribution-intervention.md) |
| 声明↔轨迹对齐 |  | [attribution-pipeline-todo.md](../packages/gitcg-theory/gi-tcg/framework/attribution-pipeline-todo.md) |
| 声明侧 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 轨迹侧 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| log-π 分解 |  | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) |
| 不可约三元组 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 声明路径 |  | [action-attribution-spec.md](../packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md) |
| 发现路径 |  | [action-attribution-spec.md](../packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md) |
| 反向追溯 |  | [action-attribution-spec.md](../packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md) |
| 槽位粒度 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 里程碑分段 |  | [action-attribution-spec.md](../packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md) |
| 先手优势 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 先后手配对 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 噪声底探针 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 注入段 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 连接测试 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 回滚 |  | [attribution-macro.md](./contracts/attribution-macro.md) |
| 旧闭式解 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 六驻点 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 权重指纹 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 权重直方图 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 分玩家排序 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 快速行动不改变行动权 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 战斗行动改变行动权 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 引擎改变行动权的规则 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 首要判据 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 辅助判据 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 参考判据 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 交错序重建 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 无失配候选 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 权重重建器 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 文件备份链 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 库完整性检查 |  | [attribution-data-lake.md](./contracts/attribution-data-lake.md) |
| 变异流 |  | [engine-bugfix-proposals-20260925.md](../packages/gitcg-theory/gi-tcg/framework/engine-bugfix-proposals-20260925.md) |
| 状态快照 |  | [engine-bugfix-proposals-20260925.md](../packages/gitcg-theory/gi-tcg/framework/engine-bugfix-proposals-20260925.md) |
| 真实击倒 |  | [attribution-engine-infra.md](./contracts/attribution-engine-infra.md) |
| 日志验证器 |  | [attribution-engine-infra.md](./contracts/attribution-engine-infra.md) |
| 种子注入 |  | [attribution-engine-infra.md](./contracts/attribution-engine-infra.md) |
| 告警数虚增 |  | [attribution-engine-infra.md](./contracts/attribution-engine-infra.md) |
| 快照对账 |  | [engine-bugfix-proposals-20260925.md](../packages/gitcg-theory/gi-tcg/framework/engine-bugfix-proposals-20260925.md) |
| 差额补录 |  | [engine-bugfix-proposals-20260925.md](../packages/gitcg-theory/gi-tcg/framework/engine-bugfix-proposals-20260925.md) |
| 强度裁决通道 |  | [attribution-readings-discipline.md](./contracts/attribution-readings-discipline.md) |
| 宁可漏报不可错归因 |  | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) |
| 断点 |  | [W2.2-opening-segment.md](../packages/gi-agent/src/learning/attribution/W2.2-opening-segment.md) |
| 口径断点 |  | [W2.2-opening-segment.md](../packages/gi-agent/src/learning/attribution/W2.2-opening-segment.md) |
| 逐项可比性 |  | [attribution-readings-discipline.md](./contracts/attribution-readings-discipline.md) |
| 总量指标 |  | [attribution-readings-discipline.md](./contracts/attribution-readings-discipline.md) |
| 归属指标 |  | [attribution-readings-discipline.md](./contracts/attribution-readings-discipline.md) |
| 不同K值下不可比 |  | [attribution-pipeline-todo.md](../packages/gitcg-theory/gi-tcg/framework/attribution-pipeline-todo.md) |
| 写入边界 |  | [attribution-readings-discipline.md](./contracts/attribution-readings-discipline.md) |
| thenMiss三分类 |  | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) |
| 双oracle模式 |  | [plan-oneshot-evidence.md](./contracts/plan-oneshot-evidence.md) |
| 不复用种子原则 |  | [plan-oneshot-evidence.md](./contracts/plan-oneshot-evidence.md) |
| lint类 |  | [plan-oneshot-anchor-lint.md](./contracts/plan-oneshot-anchor-lint.md) |
| 冗余模式 P1–P7 |  | [plan-oneshot-anchor-lint.md](./contracts/plan-oneshot-anchor-lint.md) |
| 静态卡面校核器 |  | [plan-oneshot-anchor-lint.md](./contracts/plan-oneshot-anchor-lint.md) |
| 意图局部规则 |  | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) |
| 换轴协议 |  | [plan-oneshot-intent-mesh.md](./contracts/plan-oneshot-intent-mesh.md) |
| 旗标链 |  | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) |
| 逐规则跨代归因 |  | [tournament-rating.md](./contracts/tournament-rating.md) |
| 收益三口径 |  | [strength-measurement.md](./contracts/strength-measurement.md) |
| 信号余量预检 |  | [strength-measurement.md](./contracts/strength-measurement.md) |
| 对称测量 |  | [strength-measurement.md](./contracts/strength-measurement.md) |
| 因果操作与证据预算阶梯 |  | [2026-09-19-counterfactual-causal-eval.md](./records/proposed/testing/2026-09-19-counterfactual-causal-eval.md) |
| 证据利用率 |  | [2026-09-19-counterfactual-causal-eval.md](./records/proposed/testing/2026-09-19-counterfactual-causal-eval.md) |
