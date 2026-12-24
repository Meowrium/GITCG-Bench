# Agent Note: v3-tool 精确概率计算工具分阶段实验结果

Status: implemented — 已完成 Stage 0 至 Stage 3 全部实验、一次性封存池 H 评估与 tree-bench 七选手全循环评分，本记录只陈述已验证结果与原因分析

## Problem

本记录汇总 [2026-12-17-v3-tool-prob-calc-experiment-plan.md](../../proposed/testing/2026-12-17-v3-tool-prob-calc-experiment-plan.md) 的 Stage 0 至 Stage 3 实测结果，回答两个问题：一是受测模型在拆分预算池与检查点引导下能否正确调用三个精确概率计算接口并把计算值写入决策树；二是这些接口在单轮起草对照、同树定向消融与小种群演化中对对局胜率与规则校准产生了什么影响。

全部实验统一锁定游戏版本 `v4.0.0`、模型 `deepseek-flash`（端点 `api.deepseek.com`）、己方卡组雷狼（雷泽 `1402`、重云 `1104`、北斗 `1405`）与三棵冻结对手树：水债 `train-ctrl-r4`、火刻 `pub-a` 与水凝 `pub-b`。四阶段累计模型结算费用为 **¥62.01**（Stage 0 ¥0 + Stage 1 ¥7.73 + Stage 2 ¥19.85 + Stage 3 ¥34.43）。为保持单变量边界，Stage 1 至 Stage 3 期间未修改 `fields.ts` 字段面、`lintPlan()` 规则或遥测工具，提示词也不注入特定卡组的策略结论。

## Decision

### 精确计算模块与前置修复

三个精确、确定性、零抽样概率计算接口已经完成实现并通过离线核验，Stage 2 与 Stage 3 所需的前置修复也已按节点完成并通过对应单元测试。

- 精确计算与拆分预算池：`packages/gi-agent/src/runtime/plan-oneshot/v3-prob-calc.ts` 实现 `calc_dice_feasibility`、`calc_draw_feasibility` 与 `calc_opp_hold_prob`；`packages/gi-agent/src/runtime/plan-oneshot/cli/v3-sandbox-correction.ts` 与 `packages/gi-agent/src/runtime/plan-oneshot/cli/agent-loop.ts` 分拆 `rule` 干跑池与 `prob` 计算池，未开启 `--v3-prob-tool` 时提示词、命令白名单与追加轮次上限与原实现逐字节一致。
- 提示词提醒与检查点：系统提示词 `v3ProbToolSystemSection(true)` 原文写入提醒句「注意，每一个事件的概率都可能会被庞大的状态空间稀释」，并在 `packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts` 的 `route_compare` 后与定稿前加入通用检查点提醒，以及在 `known_deck` 下提示按需使用 `calc_opp_hold_prob`。
- 离线校准审计与 Stage 2 前置：`packages/gi-agent/src/runtime/plan-oneshot/cli/v3-claim-audit.ts` 新增 `auditV3ProbCalibration` 输出离线概率阈值校准误差；`packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-batch.ts` 修复 `opponentEvolutionV3` 错映射为 `evolutionV3` 的问题。
- Stage 3 前置：为 `packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operator-ports.ts` 与 `packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operators.ts` 补齐 NE 与 ME 算子的 `rule` / `prob` 分池（预留 `telemetry` 槽位）与匹配对照臂 `ruleCOR <= 4`；在 `packages/gi-agent/src/runtime/plan-oneshot/plan-replay.ts` 补齐 `plan.flag.*` 与 `plan.turnFlag.*` 状态追踪；将 `packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-cycle.ts` 的 `Q=16` 快筛重构为极端崩溃过滤器（仅淘汰落后参照 ≥25 个百分点或回退率 ≥40% 的个体）；泛化 `packages/gi-agent/src/runtime/plan-oneshot/prompts/rewrite-system-v3.md` 中的硬编码爆发措辞。
- 单元测试读数：Stage 2 概率与沙盒相关 3 个测试文件 **75/75** 通过；Stage 3 前置 5 个测试文件（`v3-config.test.ts`、`plan-replay.test.ts`、`v3-population-operators.test.ts`、`v3-population-operator-ports.test.ts`、`v3-population-cycle.test.ts`）**213/213** 通过。

### Stage 0 数学核验与真实引擎对账

三个精确计算接口在真实引擎 `v4.0.0` 的 1,000 局对账探针上 **20/20** 项指标全部落入 95% Wilson 置信区间，满足全部通过条件。产物位于 `packages/gi-agent/output/v3-prob-tool-stage0/reconcile.json`。

- 统计检验：双尾精确二项检验 `p` 介于 `0.0616` 与 `1.0000` 之间，无显著偏离。
- 跟踪器一致性：与运行期 `OpponentEstimateTracker` 对比的最大差值为 `0`。
- 计算耗时：单次调用最大耗时 `3.129 ms`（远低于 `50 ms` 上限）。
- 对账发现并修复两处真实偏差：一是 `core/src/game.ts` 会将 `"legend"` 卡（例如磐岩盟契 `330002`）自动置顶到牌库并占去 1 个起手槽位，已补入 `autoOpeningDefIdsOfDeck`；二是 `anyOf` 模式下 `failureBreakdown` 占比异常超过 100%，已收窄为仅在 `allOf` 下输出。

### Stage 1 采用率与提示词检查点试点

纯可选提示词（Tier 0）下概率工具调用率为 0%，加入通用检查点提醒（Tier 1）后有效调用率升至 **4/4** 且全部发生在草稿前，满足进入 Stage 2 的全部门槛。产物位于 `packages/gi-agent/output/v3-prob-tool-stage1/run-20261220-090945/stage1-report-exact.json` 与 `packages/gi-agent/output/v3-prob-tool-stage1/stage1-calibration-comparison.json`。

| 批次 | 实验臂 | 完成数 | 费用 CNY | 概率调用受理 / 尝试 | 草稿前调用 | 对手阈值闸门总数 | 选择性闸门 | 校准问题总数 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Tier 0 | `v3-tool` | 4/4 | 2.7812 | 0 / 0 | 0 | 8 | 1 | 7 |
| Tier 0 | `v3-tool-prob` | 3/4 | 2.2939 | 0 / 0 | 0 | 4 | 0 | 4 |
| Tier 1 | `v3-tool-prob` | 4/4 | 2.6514 | 4 / 4 | 4 | 5 | 0 | 5 |

Tier 1 中协议拒绝率为 **0/4**，成稿成功率 **4/4**（较 `v3-tool` 差值 0 个百分点），显式数值写入决策树理由或分支的转化率为 **2/4**（50%），均达到预注册门槛。Tier 1 未出现选择性 `opp.estimate.holdP.333002` 闸门，因此在 Stage 2 前补入了不带卡组提示的通用 `known_deck` 二次调用提醒。

### Stage 2 单轮起草对照与同树定向消融

单轮起草对照显示 `v3-tool-prob` 将 `opp.estimate.holdP.333002` 选择性闸门比例从对照臂的 0%–20% 提升至 **70%**（调用过 `calc_opp_hold_prob` 的 5 棵树为 **7/7**），对 `train-ctrl-r4` 相对匹配预算对照臂 `v3-tool-matched` 呈 **+2.86 个百分点**正向配对信号，同树定向消融未发现显著负退化并确认了真实闸门选择性。产物位于 `packages/gi-agent/output/v3-prob-tool-stage2/run-20261220-094947/stage2-report.json` 与 `packages/gi-agent/output/v3-prob-tool-stage2/ablation-20261220-123336/ablation-report.json`。

Part 1 四臂 × `K = 6` 个起草种子（`201..206`）共 24 棵独立树、4,608 局配对对局（`seatPairs: true`、`alternateFirstPlayer: true`，总费用 ¥19.8513）：

| 实验臂 | 完成数 | 费用 CNY | 规则干跑受理 / 尝试 | 概率工具受理 / 尝试 | 选择性对手闸门 | 校准问题 | `train-ctrl-r4` | `pub-a` 火刻 | `pub-b` 水凝 | 三对手均值 | 平均回退率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `v3-mental` | 6/6 | 5.2227 | 0 / 0 | 0 / 0 | 0 / 7 | 7 | 21.62% | 50.26% | 57.55% | 43.14% | 0.70% |
| `v3-tool` | 6/6 | 4.7825 | 6 / 7 | 0 / 0 | 1 / 5 | 4 | 19.79% | 54.95% | 60.68% | 45.14% | 0.84% |
| `v3-tool-matched` | 6/6 | 4.9472 | 6 / 7 | 0 / 0 | 0 / 6 | 6 | 19.53% | 46.88% | 65.37% | 43.92% | 1.75% |
| `v3-tool-prob` | 6/6 | 4.8989 | 6 / 8 | 10 / 10 | 7 / 10 | 3 | 22.40% | 51.04% | 60.42% | 44.62% | 0.64% |

`v3-tool-prob` 的 10 次概率调用分布为 `calc_opp_hold_prob` 5/5、`calc_draw_feasibility` 3/3、`calc_dice_feasibility` 2/2，全部 6/6 个种子在草稿前成功调用且 0 次被拒。存在清晰的剂量效应：调用 `calc_opp_hold_prob` 的种子 `201..205` 写出的 `opp.estimate.holdP.333002` 闸门 **7/7** 校准为 `>= 0.35/0.40`（`selective`）；未调用该接口的种子 `206` 的 **3/3** 闸门全部回落为 `>= 0.30`（`always_open`），对照臂共 17/18 为 `always_open`。

Part 1 主要配对比较（按原始种子聚类的 10,000 次 bootstrap 95% 区间与双尾精确 McNemar `p`）：

| 对比 A − B | 范围 | 配对局数 | A 胜率 | B 胜率 | 差值 pp | 95% CI pp | 分歧 A胜/B胜 | 精确 `p` |
|---|---|---:|---:|---:|---:|---|---:|---:|
| `v3-tool-prob` − `v3-tool-matched` | `train-ctrl-r4` | 384 | 22.40% | 19.53% | +2.86 | `[-2.60, 8.33]` | 60 / 49 | 0.3382 |
| `v3-tool-prob` − `v3-tool-matched` | 三对手合并 | 1,152 | 44.84% | 43.97% | +0.87 | `[-2.73, 4.43]` | 225 / 213 | 0.5992 |
| `v3-tool-prob` − `v3-tool` | `train-ctrl-r4` | 384 | 22.40% | 19.79% | +2.60 | `[-2.08, 7.03]` | 64 / 54 | 0.4075 |
| `v3-tool-prob` − `v3-tool` | 三对手合并 | 1,152 | 44.84% | 45.14% | −0.30 | `[-3.52, 2.86]` | 220 / 222 | 0.9621 |
| `v3-tool-prob` − `v3-mental` | `train-ctrl-r4` | 384 | 22.40% | 21.61% | +0.78 | `[-5.21, 6.51]` | 61 / 58 | 0.8546 |
| `v3-tool-prob` − `v3-mental` | 三对手合并 | 1,152 | 44.84% | 43.19% | +1.65 | `[-1.74, 4.82]` | 236 / 216 | 0.3715 |

Part 2 同树定向消融（5 个变体 × 352 局 = 1,760 局对阵 `train-ctrl-r4`，零模型费用）：

| 对比 原树 − 回退树 | 原树胜率 | 回退树胜率 | 差值 pp | 95% CI pp | 分歧 原胜/回胜 | 精确 `p` | 规则触发次数与回退率变化 |
|---|---:|---:|---:|---|---:|---:|---|
| `seed202` 仙跳墙闸门 `0.4 → 0.2`（1 处） | 30.97% | 31.53% | −0.57 | `[-1.99, 0.85]` | 2 / 4 | 0.6875 | `global:9` 从 17 次升至 45 次（2.65×） |
| `seed202` 条件重云首发 → 无条件雷泽 | 30.97% | 30.11% | +0.85 | `[-3.13, 4.83]` | 28 / 25 | 0.7838 | 回退率从 0.36% 升至 1.25%（3.47×），覆盖率从 97.98% 降至 96.97% |
| `seed205` 仙跳墙闸门 `0.4 → 0.2`（4 处） | 22.16% | 21.59% | +0.57 | `[-1.99, 3.13]` | 12 / 10 | 0.8318 | `global:42/44` 从 0 升至 2；`survive_burst:10` 67 → 172（2.57×）、`:12` 15 → 36（2.40×）、`:14` 29 → 49（1.69×） |

### Stage 3 小种群对照与封存池 H 评估

Stage 3 全部四臂正常完成（总费用 **¥34.43** / ¥88 上限），`v3-me-tool-prob` 在目标训练对手 `ref-train` 上胜率四臂最高（28.13%）且平均回退率最低（0.24%），但在七选手全循环 Glicko-2 评分中落后于 `v3-me-mental`、`v3-me-tool-matched` 与 `v3-me-tool`。工作区位于 `packages/gi-agent/output/v3-prob-tool-stage3/`，评估报告位于 `packages/gi-agent/output/v3-prob-tool-stage3/analysis/heldout-report.json`，七选手分析产物位于 `packages/gi-agent/output/v3-prob-tool-stage3/analysis/tree-bench/out/`。

训练配置与消耗（`rounds = 3`、`N0 = 4`、`Npop = 3`、`K = 3`、`neRounds = 2`、`meRounds = 1`、`Q = 16`、`C = 48`、`CRN = 32`、`caps = {games: 3200, calls: 180, tokens: 24000000}`、单臂上限 ¥22，共享 `comparisonSha256: 3649d31d158507b2bc639c0279bd52bd1bd7c88e3a1cb4863c3ba4d394227067`）：

| 实验臂 | 耗时 min | 调用数 / 失败 | 已结算 Token | 费用 CNY | 对局数 | 工具调用统计 | `g1–g3` 采纳 | `g0` 冠军 → 发布 ID |
|---|---:|---:|---:|---:|---:|---|---|---|
| `v3-me-mental` | 212.5 | 47 / 1 | 3,108,244 | 7.4005 | 2,848 | 无 | 均为 `false` | `663c7ef997` → `e66f19c09f` |
| `v3-me-tool` | 205.4 | 62 / 1 | 3,300,159 | 8.7585 | 2,400 | `dry_run_opening` ×12 | 均为 `false` | `4126fea021` → `254b4c388d` |
| `v3-me-tool-matched` | 219.2 | 64 / 0 | 4,249,729 | 8.6135 | 2,960 | `dry_run_opening` ×7 | 均为 `false` | `bc48120998` → `b575608c70` |
| `v3-me-tool-prob` | 217.0 | 79 / 0 | 5,063,662 | 9.6622 | 2,624 | `calc_dice_feasibility` ×4、`calc_draw_feasibility` ×1、`dry_run_opening` ×9 | 均为 `false` | `f113a569e8` → `8428cd7e71` |

`v3-me-tool-prob` 的 5 次概率工具调用全部发生在 `g0` 四棵初始候选起草（4 次）与 `g3/singles/stages/single-train` 起草（1 次），`g1–g2` 的 NE 算子与 `g3` 的 ME 算子调用次数为 0；`v3-me-tool-matched` 全程概率工具调用为 0。

一次性封存池 `H` 评估（认领键 `f63e4fcd3271db8005e1dd190ae7d669124187fde5df1313e9c3a60a0e803a78`，32 个原始种子 × 两座 = 64 局/对；8 个去重行为 × 3 对手 = 1,536 局，加 6 场跨臂镜像 384 局与 3 场参照内战 192 局，合计 2,112 局，零模型费用）：

| 实验臂 | `g0` 累计局数 / Token | `g3` 累计局数 / Token | `ref-train` `g0 → g3` | `ref-pub-a` | `ref-pub-b` | 三对手均值 `g0 → g3` | 平均回退率 `g0 → g3` | `single-train` `333002` 闸门 |
|---|---|---|---:|---:|---:|---:|---:|---|
| `v3-me-mental` | 544 / 1.16M | 2,848 / 3.31M | 35.94% → 21.88% | 70.31% | 89.06% | 65.10% → 60.42% | 0.21% → 0.42% | `>= 0.20` ×2（`always_open`） |
| `v3-me-tool-matched` | 544 / 1.50M | 2,960 / 4.25M | 21.88% → 23.44% | 67.19% | 79.69% | 56.25% → 56.77% | 0.47% → 0.49% | `>= 0.10` ×1（`always_open`） |
| `v3-me-tool` | 544 / 1.84M | 2,400 / 3.49M | 35.94% → 26.56% | 54.69% | 68.75% | 53.13% → 50.00% | 0.74% → 0.54% | `>= 0.20` ×1（`always_open`） |
| `v3-me-tool-prob` | 544 / 1.72M | 2,624 / 5.06M | 26.56% → 28.13% | 56.25% | 62.50% | 48.44% → 48.96% | 0.26% → 0.24% | `>= 0.30` ×1（`always_open`） |

发布版同种子配对比较（10,000 次原始种子簇 bootstrap 95% 区间与双尾精确 McNemar `p`）：

| 对比 A − B | `ref-train` n=64 差值 pp / 95% CI / `p` | 三对手合并 n=192 差值 pp / 95% CI / `p` |
|---|---|---|
| `v3-me-tool-prob` − `v3-me-tool-matched` | +4.69 / `[-7.81, 15.63]` / 0.6636 | −7.81 / `[-14.58, -0.52]` / 0.1006 |
| `v3-me-tool-prob` − `v3-me-tool` | +1.56 / `[-15.63, 18.75]` / 1.0000 | −1.04 / `[-12.50, 9.90]` / 0.9088 |
| `v3-me-tool-prob` − `v3-me-mental` | +6.25 / `[-6.25, 18.75]` / 0.4807 | −11.46 / `[-18.75, -4.17]` / 0.0154 |
| `v3-me-tool` − `v3-me-mental` | +4.69 / `[-9.38, 18.75]` / 0.6776 | −10.42 / `[-19.27, -1.04]` / 0.0286 |

`packages/benchmark/tree-bench` 七选手全循环评分（1,344 局，21/21 对交手 100% 覆盖，8 个 rating period，500 次 seed-cluster bootstrap）：

| 排名 | 选手 | Glicko-2 μ ± RD | seed 95% CI | 胜 / 负 / 平 | Nash 期望优势 `v` |
|---:|---|---:|---|---:|---:|
| 1 | `ref-train` | 1705 ± 26 | `[1656, 1754]` | 291 / 85 / 8 | +23.0% |
| 2 | `v3-me-mental` | 1552 ± 24 | `[1516, 1593]` | 223 / 161 / 0 | +6.9% |
| 3 | `v3-me-tool-matched` | 1522 ± 24 | `[1482, 1562]` | 212 / 172 / 0 | +4.5% |
| 4 | `v3-me-tool` | 1493 ± 24 | `[1448, 1533]` | 189 / 195 / 0 | −0.7% |
| 5 | `v3-me-tool-prob` | 1467 ± 24 | `[1432, 1498]` | 175 / 209 / 0 | −3.8% |
| 6 | `ref-pub-a` | 1421 ± 24 | `[1381, 1459]` | 146 / 238 / 0 | −10.3% |
| 7 | `ref-pub-b` | 1350 ± 26 | `[1289, 1396]` | 100 / 276 / 8 | −19.6% |

Spinning-top 传递占比为 **91.6%**（95% bootstrap 区间 `[80.7%, 92.1%]`），循环占比 8.4%，无循环团块。跨臂雷狼镜像内战（每对 64 局）结果为：`v3-me-mental` 胜 `v3-me-tool` 56.25%、平 `v3-me-tool-matched` 50.00%、胜 `v3-me-tool-prob` 60.94%；`v3-me-tool-matched` 胜 `v3-me-tool` 54.69%、胜 `v3-me-tool-prob` 56.25%；`v3-me-tool` 胜 `v3-me-tool-prob` 56.25%。

### 原因分析与主要瓶颈

Stage 0 至 Stage 2 验证了精确计算与校准链条有效，而 Stage 3 全局 Glicko-2 未能胜出由三个可定位的结构性问题导致：

1. **冷启动 `g0` 单次抽样主导全局强度**：四臂在 `g1–g3` 均未产生冠军更替（`adopted = false`），因此各臂在 `pub-a` 与 `pub-b` 上的跨对手表现完全取决于 `N0 = 4` 的 `g0` 抽样。`v3-me-mental` 的 `g0` 树对 `pub-a` / `pub-b` 达 70.31% / 89.06%，而 `v3-me-tool-prob` 的 `g0` 树仅为 56.25% / 62.50%。
2. **演化算子侧概率工具零调用**：`v3-me-tool-prob` 的 5 次概率调用全部发生在起草阶段，NE（`crossover` / `mutate`）与 ME（`metaInject`）算子均未触发任何概率计算调用。
3. **`g3` 专化层 `single-train` 缺少验证回退与 `calc_opp_hold_prob` 引导**：附加 `single-train` 后，`v3-me-mental` 对 `ref-train` 下降 14.06 个百分点，`v3-me-tool` 下降 9.38 个百分点；`v3-me-tool-prob` 的 `single-train` 仅调用 `calc_dice_feasibility` 而未调用 `calc_opp_hold_prob`，其 `opp.estimate.holdP.333002` 闸门与 Stage 2 未调用该接口的种子 `206` 一致，回落到 `>= 0.30`（`always_open`）。

## Alternatives considered

- **沿用 `caps.games = 2304` 而非统一上调至 `3200`**：Task 5 将 `Q=16` 改为极端崩溃过滤器后，非崩溃候选全部进入 `C=48` 与公共参照评估，实测 `v3-me-tool-prob` 与 `v3-me-tool-matched` 实际消耗 `2,624` 与 `2,960` 局；若沿用 `2,304`，两臂会在中途因本地模拟配额耗尽终止。四臂统一设为 `3,200` 且模型调用与费用上限不变，避免了非预期中断。
- **使用旧 `run-plan-heldout-v3.ts` 而非独立一次性脚本执行 Stage 3 封存池评估**：`run-plan-heldout-v3.ts` 与 `v3-postfreeze.ts` 固定校验四臂集合 `V3_ARMS`，不接受 `v3-me-tool-prob` 与 `v3-me-tool-matched`。本轮改用独立脚本 `packages/gi-agent/output/v3-prob-tool-stage3/run-stage3-heldout-and-bench.ts`，在开跑前以独占创建文件的方式锁定池 H 认领键，并在同一批次导出完整 7×7 全循环对局给 `packages/benchmark/tree-bench`。
- **在实验中途同步改动 `fields.ts`、`lintPlan()` 或接入遥测工具**：这会把新字段、新静态检查或新工具混入同一对照，破坏单变量可比性，因此全部延后至本轮实验结束之后再处理。

## Consequences

- 三个精确计算接口、拆分预算池与离线校准审计已在代码仓库中就绪且通过测试，未开启 `--v3-prob-tool` 的既有执行路径保持不变。
- Stage 0 至 Stage 3 的原始输出与报告保存在仓库忽略目录 `packages/gi-agent/output/v3-prob-tool-stage0/`、`packages/gi-agent/output/v3-prob-tool-stage1/`、`packages/gi-agent/output/v3-prob-tool-stage2/` 与 `packages/gi-agent/output/v3-prob-tool-stage3/` 中，可供复核。
- 本记录结论仅适用于 `v4.0.0`、`deepseek-flash` 以及雷狼对阵已测三棵冻结对手树的范围；跨卡组、跨模型及多轮冷启动重复采样下的统计结论需另行立项验证。
