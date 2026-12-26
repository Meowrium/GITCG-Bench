# Agent Note: 思维链反事实推断冷启动正交消融实验方案

Status: proposed — 模块一至模块三已按修订档位执行完成，正式结果见 [思维链反事实冷启动三模块实测结果](../../implemented/testing/2026-12-27-cot-cf-cold-start-m1m2-and-m3-results.md)；模块一代表树接入模块三阶梯的可选对照仍可通过 `run-ladder.ts` 执行

## Problem

本研究新增的核心问题为：在七圣召唤策略树生成任务中，语言模型能否以思维链（CoT）中的反事实推断作为搜索采样的部分替代，在无 oracle 直接介入环路的前提下实现冷启动？

现有记录已经支持该问题的两个前提，同时划出了四条边界：第一，无 oracle 零采样冷启动已可在外部中等算力 ISMCTS 锚点 `1x32-d1-pg-bd` 上达到 `79.69%`（雷狼 `d7981ba0914e`）与 `78.13%` / `70.31%`（雷合 1A 前二），见 [Track 4 至 Track 6 实测记录](../../implemented/testing/2026-12-25-v3-track4-to-track6-operator-guard-and-ismcts-results.md)；第二，纯心算 `v3-me-mental` 在封存池 `H` 上高于环路内短程沙盒臂（见 [雷鹤正式四臂记录](../../implemented/testing/2026-12-06-v3-v3-me-multigen-crn32-formal-experiment.md) 与 [雷狼概率工具记录](../../implemented/testing/2026-12-17-v3-tool-prob-calc-experiment-results.md)），而低预算不完全信息续打信噪比仅为 `0.627`（见 [ME2 分歧与续打信噪比记录](../../implemented/testing/2026-12-25-me2-divergence-and-cf-continuation-snr-results.md)）；第三，纯 CoT 推演存在非直观协同盲区（[协同盲区诊断](../../implemented/testing/2026-12-25-v3-synergy-blindspot-diagnosis-results.md)）、脱离对局证据的骨架塌缩风险（Track 2/4/5）、起草方差偏大（[策略消融记录](../../implemented/testing/2026-12-16-v3-strategy-ablation-and-heldout-readings.md)）及定量概率校准偏弱。

但是现有数据尚不能严格回答该研究问题的因果归属，仍存三项未验证未知量：一是冷启动强度到底来自 CoT 中的反事实推断本身，还是来自卡面先验编译与 `N0=4` 引擎筛选（缺少关闭多路线反事实比较的等预算对照）；二是 0 局单树冷启动、`N0=4` 选优与 1 轮有证据变异分别对应多少在线搜索采样算力当量；三是 CoT 反事实声明在真实引擎上的真值率与策略树胜率之间是否存在正相关。

## Decision

暂停继续扩张 `GamePlanV2` 决策树 DSL 形态（维持 `packages/gi-agent/docs/review.md` 相关选项冻结，不新增方向二或方向三四语法），在合入四项最小稳定性修复后，按三个正交模块执行验证。

### 前置工程清理

在启动正式采样前，先完成四项不改变起草态 `Direct` 与 `CoT-CF` 单变量边界的最小修复：合入 Track 5 规格的默认关闭开关 `--me2-narrow-global-guard`；修复 `reflect-population-note.ts` 中 `countSentencesOf` 误把字段名与小数点号计为句号的问题；为 `crossover` 增加最小骨架检查并对省略 `when` 与显式 `when: []` 做等价规范化；修复 `lineage.mutationSummary` 中斜杠短语被误判为路径的问题。

### 模块一 三臂正交冷启动消融

本模块为付费单变量对照，在 `v4.0.0`、`deepseek-flash`、`BudgetLedger` 计账与 `unknown_deck` General 模式下，选取 4 套卡组（雷狼、雷合、莫皇草、火刻），每臂每卡组独立起草 `N=8` 至 `12` 个种子（起草期 0 局对局采样、0 oracle 介入环路）。三臂共用相同的输出上限（`65536` tokens）、最大轮次、完整 `v4.0.0` 卡面与静态校验器：

- `Arm 0`（`Direct / No-CF`）：单路线直接起草，关闭 `route_compare` 多路线比较并移除提示词中的反事实条款，仅保留相同的 JSON 模式与合法性校验。
- `Arm 1`（`CoT-CF Mental`）：保留现有 V3 多路线 `route_compare` 与 CoT 反事实权衡推理，关闭规则沙盒与概率计算工具。
- `Arm 2`（`CoT-CF + Tools`）：在 `Arm 1` 上叠加 `--v3-sandbox` 与 `--v3-prob-tool`（可选对照，衡量轻工具相对纯心算的增量）。

全部起草树在零模型费用的独立非 H 种子池上接受两类统一评测：一是冻结公开脚本对手池，二是 Track 6 已校准的外部 ISMCTS 锚点 `1x32-d1-pg-bd`（每副对手卡组不少于 16 个原始种子、双座次 32 局）。主指标同时报告单树（0 局采样）胜率分布（均值、中位数、标准差、末四分位塌缩率）以及自助抽样 `N0=4` 择优后胜率，使用按原始种子聚类的 10,000 次配对自助法计算 `Arm 1 − Arm 0` 与 `Arm 2 − Arm 1` 的 95% 区间。同时记录各臂实际消耗的推理 token 与调用数，用于核对等预算口径。

### 模块二 事后反事实声明真值审计

本模块严格离线（¥0），结果绝不回注起草环路。直接复用仓库既有纯函数设施 `cf-simulate.ts` 与 `v3-claim-audit.ts`（并结合确定性开局路线重放），对 `Arm 1` 与 `Arm 2` 产出的 `route_compare` 声明及反事实断言做逐条核验，划分为四类：已证实为真、已证实为假、可观测性幻觉（引用决策时刻不可见字段如投骰前 `dice.*` 或选人前 `opponent.active.*`）、不可核验。按树汇总反事实真值率与幻觉率，并检验它们与外部 ISMCTS 胜率及公开对手胜率之间的 Spearman ρ、Kendall τ-b 与卡组内回归斜率，以区分有效反事实推断与事后合理化叙述。

### 模块三 搜索采样算力当量阶梯

本模块严格离线纯 CPU（¥0，并发上限 `<= 2`），在独立非 H 种子池上扩展 Track 6 的 `v4.0.0` ISMCTS 评测脚本（`previewGreedy` 续推加 `boardLeaf` 叶值），先做单局耗时校准，再构建多档预算阶梯：`1×16 d=0`、`1×32 d=1`、`2×48 d=1`、`2×64 d=2`、`4×64 d=2`。每套卡组选取四个策略档位对齐该阶梯：`Arm 0` 中位 0 局冷启动树、`Arm 1` 中位 0 局冷启动树、`N0=4` 引擎择优 `g0` 冠军，以及经过 1 轮有证据局部变异（如 Track 4 `mutate`）后的代表树。输出各档位在搜索深度与访问预算上的胜率曲线及交叉点，定量回答无 oracle 冷启动分别替代了多少在线搜索预算。

### 种子池与封存池隔离纪律

三个模块均须使用经 `assertSeedPoolsV1` 与 `seedPoolReservationErrors` 校验零冲突的独立非 H 种子池。封存池 H 全程保持只读冻结，仅在模块一至模块三全部定案并冻结代表树后，预留用于一次性终局确认评测。

## Alternatives considered

- **直接对 `Arm 0` 与 `Arm 1` 跑完整多代演化**：多代演化会混入算子波动、采纳阈值与训练对手分布效应，费用高且无法把收益干净归因于冷启动 CoT 反事实推断；聚焦 `g0` 零采样起草配合 `N0=4` 抽样评估更直接。
- **在起草环路内直接接入 `cf-simulate` 真值验证**：这等于向冷启动环路引入引擎反事实 oracle，直接违背研究问题“无 oracle 介入环路内”的前提；真值设施只允许作为模块二的环外事后审计。
- **与 `review.md` 中的新 DSL 语法改造并行推进**：现有执行期动作兜底率已低于 1%，新增语法会引入混杂变量并增加实验成本；因此冻结策略树语法直至本研究阶段结束。

## Consequences

若模块一显示 `Arm 1` 相对 `Arm 0` 在单树 0 局胜率或 `N0=4` 方差上获得稳定正增益、且模块二显示反事实真值率与树胜率正相关，则研究问题“CoT 反事实推断可作为搜索采样的部分替代实现无 oracle 冷启动”获得直接因果支持，并可由模块三给出等效搜索预算曲线。若 `Arm 1 − Arm 0` 接近 0 或真值率与胜率无正相关，则应将现有冷启动优势准确界定为卡面先验编译与模板泛化能力，而非反事实推断收益。
