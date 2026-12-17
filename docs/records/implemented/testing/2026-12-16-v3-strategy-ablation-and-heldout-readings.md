# Agent Note: V3 策略改进消融实验与封存池盲测读数

Status: implemented —— 完成 A 至 D4 七组配置实现，以及 rep1、rep3、rep4 封存池 H 盲测

## Problem

[V3 对局策略审查与改进方案](../../../../packages/gi-agent/docs/v3-strategy-review.md) 与 [V3 四臂首轮产物中的开局选择与调和弃牌读数](./2026-12-06-v3-four-arm-opening-and-tuning-readings.md) 指出，单线 V3 默认先定稿 `General`、再为已知对手编写增量 `Single`，可能限制模型针对不同对手切换首发与整体路线。但历史重放只覆盖 `train-water` 单个训练对手，既无法比较不同改法对未知公开参照 `pub-a`、`pub-b` 的泛化影响，也无法检验多对手合并评估与按对手分流演化能否在封存池 `H` 上稳定提高胜率。

本次消融实验需要回答四个问题：修正提示词优先级描述不一致即 `B` 是否足以改善组合表现、放开 `Single` 无条件默认首发即 `C` 是否带来稳定净胜率提升、为每个训练对手独立编写完整 `Single` 决策树即 `D` / `D2` / `D3` / `D4` 能否兼顾特化强度与 `General` 泛化能力、以及上述机制变化相对单次 `r0` 起草随机波动有多大。

训练与盲测产物目录 `packages/gi-agent/output/` 被 `.gitignore` 忽略，本文把七组策略配置的代码实现要点、全部 22 条已完赛单线轨迹、以及 `rep1`、`rep3`、`rep4` 封存池 `H` 盲测读数正式记入仓库记录层。

## Decision

默认 V3 演化配置继续保持 `v3_baseline` 不变，暂不切换至 `v3_default_opener` 或任何独立 `Single` 变体；后续工程优先级转向抑制 `r0` 单次起草方差，再在更低起草噪声下重新评估独立特化收益。

这一判断来自四项实测结论。第一，修正提示词即 `B` 与放开 `Single` 无条件默认首发即 `C` 均未在跨牌组、跨重复组间建立相对对照组 `A` 的稳定优势，`C` 对 `A` 的配对胜率差在 `leihe/rep3`（`+8.98pp`）与 `leihe/rep4`（`−22.27pp`）之间大幅摆动。第二，初始全量开启独立 `Single` 的 `D` 与 `D2` 会在演化轮 `E_r` 中让 `General` 失去训练对局，导致公共参照 `pub` 泛化明显落后，甚至相对对照组落后超过 30 个百分点；仅在 `r0` 做单向回退的 `D3` 又会把两条路线锁死在 `general` 模式而无法在后续轮次启用独立特化。第三，分阶段升级 `D4` 在 `leilang/rep4` 验证了 `General` 先预热、再对最弱对局单独升级为独立 `Single` 并开启专属首发的机制，在 `r1` 抬升 `pub` 至 `57.03%` 并在 `r3` 对 `train-geo` 以 `+31.25pp` 通过隔离判定，但在 `rep4` 封存池 `H` 上仍未显著优于 `A`（`leilang/rep4` 为 `+1.56pp`，`p=0.7596`；`leihe/rep4` 为 `−9.38pp`，`p=0.0184`）。第四，同配置跨重复组间的 `H` 胜率波动最高达到 `27.74pp`（`leihe` 的 `C` 从 `rep3` 的 `72.27%` 降至 `rep4` 的 `44.53%`），已经超过单机制改动带来的边际差异。

代码层面已完成七种配置、两阶段快速初筛切分、按原始种子聚类 bootstrap、`r0` 通用层对照与回退、逐对手隔离判定、分阶段升级及断点续跑的全部支持，主要模块如下：

- 配置定义与 7 组方案枚举见 [v3-config.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-config.ts)，包含 `V3_STRATEGY_PROFILES` 与 `V3StrategyConfigV1`。
- 路由模式 `general`、`overlay`、`independent` 与执行顺序规则见 [portfolio.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/portfolio.ts)、[rule-chain.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-chain.ts) 与 [plan-player-io.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts)。
- 单线演化循环、起草与升级控制、隔离判定及逐对手胜率采集见 [v3-actors.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-actors.ts)、[v3-cycle.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-cycle.ts)、[v3-gate.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-gate.ts) 与 [v3-games-ports.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-games-ports.ts)。
- CLI 入口与 `--promote-independent`、`--resume` 参数见 [run-plan-author.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts)、[run-plan-rewrite.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts)、[reflect-portfolio.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/reflect-portfolio.ts) 与 [run-plan-evolve-v3.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-evolve-v3.ts)。
- 消融输入生成与封存池 `H` 一次性盲测脚本见 [v3-strategy-ablation-inputs.ts](../../../../packages/gi-agent/scripts/ops/v3-strategy-ablation-inputs.ts) 与 [run-v3-strategy-ablation-heldout.ts](../../../../packages/gi-agent/scripts/ops/run-v3-strategy-ablation-heldout.ts)。

## 实验设计与冻结口径

所有有效对比批次共用同一套对局环境与模型检查点：游戏版本 `v4.0.0`，单线 V3 无沙盒心算模式即 `v3-mental`，作者与重写模型均为固定在 `1214` 检查点的 `deepseek-flash`，不设人民币费用硬上限，使用 `3` 次起草样本与固定 5 轮演化即 `r0` 加 `r1` 至 `r5`。早期 `2026-12-14` 首轮试跑期间远端模型检查点由 `1017` 切换至 `1214`，导致组内模型状态不一致，因此该批产物单独归档于 `packages/gi-agent/output/v3-strategy-ablation-20261214.tar.gz`，不参与后文任何跨臂对照。

评估池与配对统计沿用同一结构。每个训练或参照对手每轮评估 64 局即 32 个原始种子、各交换先后手 2 局；改用两阶段演化评判的 `B` 至 `D4` 先跑 32 局快速初筛，未通过或需确认时补全 64 局；统计检验采用按原始种子聚类的 10,000 次百分位 bootstrap 与双侧精确符号检验；封存池 `H` 为每组 32 个原始种子、每对手 64 局、四对手合计每臂 256 局，盲测运行开启 `--trace-signatures lean` 且模型调用数为 `0`。

两副己方牌组与四副冻结对手决策树如下，其中 `pub-a` 与 `pub-b` 仅作为公开泛化参照进入评级与 `H` 池，不触发专属 `Single` 路由：

| 角色 | 标识 | 方案 ID | 牌组码 |
|---|---|---|---|
| 己方 | `leihe`（重云 / 申鹤 / 雷电将军） | — | `APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA` |
| 己方 | `leilang`（雷泽体系） | — | `AbDg5QQOAVCw5pcPCUBw9MIPDFAg9sYQDCFgA8kQDDGQDMoQDMGgDdEQDdEQENYRDQAA` |
| 训练对手 | `train-water` | `d2ab02ed1480` | `BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB` |
| 训练对手 | `train-geo` | `fc0489cd0372` | `AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA` |
| 公开参照 | `pub-a` | `7092429d5b35` | `ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA` |
| 公开参照 | `pub-b` | `2fa71fbc5ee0` | `AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB` |

七个消融臂的配置差异逐级叠加如下表，除 `A` 保留原始两阶段前设置外，`B` 至 `D4` 均启用 32 局两阶段快速初筛与按种子聚类校验，`D` 至 `D4` 另开启 `r0` 通用层同批种子对照记录：

| 臂 | Profile 名称 | 相对上一层的改动与设计目的 |
|---|---|---|
| `A` | `v3_baseline` | 现行单线 V3 对照组：先写 `General` 再写增量 `overlay` `Single`，执行链将 `General` 活跃意图排在未锚定 `Single` 普通规则之前 |
| `B` | `v3_prompt_fix` | 修正提示词、重写协议与补丁示例中的优先级冲突；启用 32 局快速初筛与按种子聚类检验；`C` 及其后各臂继承本组修复 |
| `C` | `v3_default_opener` | 在 `B` 基础上允许 `overlay` `Single` 跳过前置条件声明无条件对局默认首发，并可附带理由改写 `General` 首发 |
| `D` | `v3_independent_single` | 改为每个训练对手独立起草完整 `Single` 决策树（`mode: "independent"`），彻底解除 `General` 结构耦合 |
| `D2` | `v3_independent_single_fallback` | 在 `D` 基础上若 `r0` 独立 `Single` 相对 `General` 对照配对均值低于 `0` 或显著退化，则该路线回退为 `general` 模式 |
| `D3` | `v3_independent_single_per_opponent_gate` | 在 `D2` 基础上将演化期 `adopt` 判定拆为逐对手与通用层各自独立采纳，不再整份组合互相拖拽 |
| `D4` | `v3_staged_independent_single` | 保留 `r0` 的 `overlay` 起步与对弱路线回退为 `general`；`r1` 至 `r2` 先演化 `General` 与剩余 `overlay`；`r3` 起每轮择一未尝试的最弱训练对手通过 `--promote-independent` 单独试升为 `independent` 并隔离判定 |

## rep1 与 rep3 封存池 H 盲测结果

第一批封存池 `H` 盲测覆盖 `leilang/rep3`、`leihe/rep3`（各 6 臂 `A` 至 `D3`）与 `leihe/rep1`（`A` 至 `D`），共 16 臂、4,096 局、模型调用数为 `0`；汇总报告位于 `packages/gi-agent/output/v3-strategy-ablation-heldout-20261216/heldout-report.md`，两份已认领封存池凭证前缀分别为 `424be91534f4`（`leilang-rep3`、`leihe-rep3`）与 `103b4f305143`（`leihe-rep1`）。结果显示，不同牌组与不同重复组之间最优臂并不一致，没有任何一种单改法在三组盲测中同时占优。

各臂在 `H` 池（每臂 256 局）的逐对手胜率、相对训练末轮评级池 `V5` 的差值、选中轮次与训练开销见下表：

| 组别 | 臂 | `train-water` | `train-geo` | `evo` | `pub-a` | `pub-b` | `pub` | `all` | `H − V5` | 选中 | 训练局数 / 费用 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| `leilang/rep3` | `A` | 39.06% | 31.25% | 35.16% | 75.00% | 87.50% | 81.25% | **58.20%** | -1.17pp | `r2` | 4,480 / ¥12.27 |
| `leilang/rep3` | `B` | 29.69% | 26.56% | 28.13% | 51.56% | 82.81% | 67.19% | **47.66%** | -3.52pp | `r3` | 4,224 / ¥8.24 |
| `leilang/rep3` | `C` | 46.88% | 37.50% | 42.19% | 56.25% | 81.25% | 68.75% | **55.47%** | -4.30pp | `r2` | 4,608 / ¥12.18 |
| `leilang/rep3` | `D` | 20.31% | 32.81% | 26.56% | 51.56% | 82.81% | 67.19% | **46.88%** | +1.56pp | `r1` | 4,480 / ¥8.81 |
| `leilang/rep3` | `D2` | 40.63% | 39.06% | 39.84% | 59.38% | 78.13% | 68.75% | **54.30%** | -6.25pp | `r2` | 4,224 / ¥8.07 |
| `leilang/rep3` | `D3` | 45.31% | 39.06% | 42.19% | 65.63% | 76.56% | 71.09% | **56.64%** | -3.91pp | `r0-fb` | 4,352 / ¥8.08 |
| `leihe/rep3` | `A` | 60.94% | 59.38% | 60.16% | 57.81% | 75.00% | 66.41% | **63.28%** | -3.91pp | `r4` | 4,096 / ¥8.85 |
| `leihe/rep3` | `B` | 45.31% | 65.63% | 55.47% | 73.44% | 89.06% | 81.25% | **68.36%** | +0.78pp | `r3` | 4,480 / ¥7.42 |
| `leihe/rep3` | `C` | 42.19% | 76.56% | 59.38% | 75.00% | 95.31% | 85.16% | **72.27%** | +2.73pp | `r2` | 4,352 / ¥9.25 |
| `leihe/rep3` | `D` | 64.06% | 56.25% | 60.16% | 51.56% | 67.19% | 59.38% | **59.77%** | -8.59pp | `r4` | 4,608 / ¥8.61 |
| `leihe/rep3` | `D2` | 59.38% | 70.31% | 64.84% | 42.19% | 62.50% | 52.34% | **58.59%** | -1.17pp | `r5` | 4,480 / ¥8.52 |
| `leihe/rep3` | `D3` | 43.75% | 67.19% | 55.47% | 73.44% | 89.06% | 81.25% | **68.36%** | +1.95pp | `r0-fb` | 4,480 / ¥6.79 |
| `leihe/rep1` | `A` | 34.38% | 42.19% | 38.28% | 70.31% | 84.38% | 77.34% | **57.81%** | -1.17pp | `r0` | 4,352 / ¥7.97 |
| `leihe/rep1` | `B` | 37.50% | 65.63% | 51.56% | 71.88% | 84.38% | 78.13% | **64.84%** | -1.56pp | `r4` | 4,352 / ¥8.40 |
| `leihe/rep1` | `C` | 37.50% | 40.63% | 39.06% | 76.56% | 76.56% | 76.56% | **57.81%** | -2.73pp | `r0` | 4,352 / ¥8.23 |
| `leihe/rep1` | `D` | 48.44% | 75.00% | 61.72% | 70.31% | 89.06% | 79.69% | **70.70%** | +2.34pp | `r4` | 4,224 / ¥7.34 |

在三组内部按原始种子聚类的关键成对 CRN 对比如下表：在 `leihe/rep1` 上 `D` 对 `A` 显著高出 `+12.89pp`（几乎全由 `evo` `+23.44pp` 贡献），而在 `rep3` 上 `D` 与 `D2` 则全面转负或严重拖累 `pub` 泛化（`leihe/rep3` 上 `D2 vs C` 的 `pub` 差达 `−32.81pp`）；`C` 在 `leihe/rep3` 上显著胜过 `A`（`+8.98pp`），却在 `leilang/rep3` 与 `leihe/rep1` 上与 `A` 无统计差异；`D3` 在两个 `rep3` 组中分别显著优于 `D`（`+9.77pp` 与 `+8.59pp`）：

| 组别 | 对照 | `all Δpp [95% CI]` | `p(all)` | `evo Δpp [95% CI]` | `pub Δpp [95% CI]` |
|---|---|---|---|---|---|
| `leilang/rep3` | `B vs A` | `-10.55pp [-17.19, -3.52]` | 0.0080 | `-7.03pp [-16.41, 2.36]` | `-14.06pp [-22.66, -4.69]` |
| `leilang/rep3` | `C vs A` | `-2.73pp [-8.59, 3.13]` | 0.5203 | `+7.03pp [-2.34, 16.41]` | `-12.50pp [-19.53, -5.47]` |
| `leilang/rep3` | `D vs A` | `-11.33pp [-18.75, -3.91]` | 0.0038 | `-8.59pp [-17.97, 1.56]` | `-14.06pp [-25.00, -3.13]` |
| `leilang/rep3` | `D2 vs D` | `+7.42pp [-1.17, 16.02]` | 0.0558 | `+13.28pp [3.13, 23.44]` | `+1.56pp [-10.16, 14.06]` |
| `leilang/rep3` | `D3 vs D` | `+9.77pp [-1.56, 21.09]` | 0.0154 | `+15.63pp [1.56, 28.91]` | `+3.91pp [-8.59, 17.19]` |
| `leilang/rep3` | `D3 vs A` | `-1.56pp [-9.77, 6.64]` | 0.7572 | `+7.03pp [-4.69, 19.53]` | `-10.16pp [-21.88, 0.78]` |
| `leihe/rep3` | `B vs A` | `+5.08pp [-2.34, 12.50]` | 0.2323 | `-4.69pp [-14.84, 6.25]` | `+14.84pp [3.13, 26.56]` |
| `leihe/rep3` | `C vs A` | `+8.98pp [1.17, 16.80]` | 0.0281 | `-0.78pp [-11.72, 10.16]` | `+18.75pp [9.38, 28.91]` |
| `leihe/rep3` | `D vs A` | `-3.52pp [-10.55, 3.52]` | 0.4478 | `+0.00pp [-9.38, 9.38]` | `-7.03pp [-18.75, 3.91]` |
| `leihe/rep3` | `D2 vs C` | `-13.67pp [-19.14, -8.59]` | 0.0007 | `+5.47pp [-3.13, 14.84]` | `-32.81pp [-40.63, -25.00]` |
| `leihe/rep3` | `D3 vs D` | `+8.59pp [2.34, 14.45]` | 0.0448 | `-4.69pp [-14.84, 5.47]` | `+21.88pp [13.28, 30.47]` |
| `leihe/rep3` | `D3 vs D2` | `+9.77pp [2.73, 16.41]` | 0.0176 | `-9.38pp [-19.53, 0.00]` | `+28.91pp [18.75, 39.06]` |
| `leihe/rep1` | `B vs A` | `+7.03pp [0.77, 13.28]` | 0.0725 | `+13.28pp [3.91, 22.66]` | `+0.78pp [-9.38, 10.94]` |
| `leihe/rep1` | `C vs A` | `+0.00pp [-7.03, 7.42]` | 1.0000 | `+0.78pp [-10.16, 12.50]` | `-0.78pp [-9.38, 7.81]` |
| `leihe/rep1` | `D vs A` | `+12.89pp [5.86, 19.53]` | 0.0006 | `+23.44pp [14.06, 32.03]` | `+2.34pp [-7.81, 13.28]` |

## 训练轨迹诊断与 D4 设计

逐轮核查 16 条训练轨迹的 `r0` 至 `r5` 评级账本与选中方案的 `opening.chooseActive` 后，定位出三条互相叠加的机制病因。

第一，`independent` 模式会让 `General` 在训练轮 `E_r` 中失去反馈信号。在 `overlay` 组里，`General` 参与全部 `E_r` 训练对手对局并得到持续改写，使得公共参照胜率 `pub` 从 `V0` 到 `V5` 普遍明显抬升，例如 `leilang/rep3/A` 从 `61.72%` 升至 `81.25%`（`+19.53pp`）、`leihe/rep3/B` 从 `67.19%` 升至 `85.94%`（`+18.75pp`）、`leihe/rep3/C` 从 `79.69%` 升至 `87.50%`（`+7.81pp`）。一旦两条训练路线全部处于 `independent` 模式，`General` 在 `E_r` 中一场都不执行，`pub` 胜率随之停滞或下跌：`leilang/rep3/D` 为 `70.31% -> 64.84%`（`−5.47pp`），`leihe/rep3/D` 为 `67.19% -> 67.97%`（`+0.78pp`），`leihe/rep3/D2` 为 `54.69% -> 56.25%`（`+1.56pp`）。唯一例外是 `leilang/rep3/D2`，因 `train-geo` 在 `r0` 回退至 `general` 模式使 `General` 重新获得 `E_r` 对局，其 `pub` 随即从 `60.94%` 升至 `75.78%`（`+14.84pp`）。

第二，`D3` 的 `r0` 单向回退会把所有路线锁死在 `general`。在 `leilang/rep3` 与 `leihe/rep3` 两条 `D3` 运行中，两条训练路线均在 `r0` 对照中低于 `General` 而同时触发回退（选中结果均为 `r0-fb`，路由全为 `general`），后续轮次没有机制把表现持续偏弱的对手重新升级为 `independent` `Single`。

第三，`overlay` 模式几乎不触发 `Single` 首发分化。统计最终选中产物可见，两个 `rep3` 组以及随后的 `rep4` 组里全部 `overlay` 组别的 `Single` 规则 `opening.chooseActive` 均为空数组 `[]`（仅 `leihe/rep1/B` 对 `train-geo` 写有一条带条件 `1104` 首发）；自定义 `Single` 首发几乎只出现在 `independent` 模式下。

针对上述三条现象，设计并实现了第七组配置 `D4` 即 `v3_staged_independent_single`。`D4` 在 `r0` 沿用 `overlay` 起步，并对劣于 `General` 的训练路线先回退为 `general`；在 `r1` 至 `r2` 先按 `overlay` / `general` 常规演化并采用逐对手隔离判定，让 `General` 先获得至少两轮 `E_r` 演化预热；从第 `3` 轮起即 `promotionStartRound = 3`，在每轮筛选上一轮评级胜率最低且尚未尝试升级的非独立训练对手，调用 `run-plan-rewrite --promote-independent <label>` 为其生成独立 `Single` 完整树，并仅在该目标对手的 CRN 配对上执行隔离采纳。

## rep4 完整对照与封存池 H 盲测结果

在 `D4` 离线测试全数通过后，按三重复对照设计 `A`、`C`、`D4` × 2 牌组展开运行，先跑完 `rep4` 共 6 臂并执行封存池 `H` 盲测（1,536 局，模型调用数为 `0`，报告 `packages/gi-agent/output/v3-strategy-ablation-20261216-d4-rep4-heldout/heldout-report.md`，凭证前缀 `a5dbca16c6c3`）；`rep5` 启动两臂至中途后即应要求停止，原因是 `rep4` 至 `rep6` 之间只改变随机数种子重复编号而无机制差异，且 `rep4` 已足够检验 `D4` 行为。

`rep4` 两副牌组的 `D4` 训练轨迹直接验证了两阶段预热与分阶段升级按设计生效，同时也暴露了不同牌组下的实际效果分化。`leilang/rep4/D4` 的 `r0` 先将 `train-water`（`−3.13pp`, `p=0.7539`）回退至 `general`、`V0` 为 `28.91%`（`pub=40.63%`）；`r1` 采纳 `General` 修订（合并读取 `+14.84pp`, `CI[+4.69, +25.78]`）把 `V1` 抬升至 `42.19%`（`pub=57.03%`, `+16.41pp`）；`r3` 对最弱路线 `train-geo`（`V2=18.75%`）升级生成独立 `Single` 并写出自定义首发 `[1402(2条件), 1104(默认)]`，在目标对手上以 `n=32`、配对差 `+31.25pp`（95% CI `[+6.25, +56.25]`, `p=0.0129`）获采纳，`train-geo` 胜率升至 `39.06%`；`r4` 试升 `train-water` 呈负向（`n=32, −18.75pp, CI[−37.50, 0.00]`）被拒，最终选中 `r3`，`V5=45.31%`（`evo=32.81%, pub=57.81%`）。`leihe/rep4/D4` 在 `r0` 同样将 `train-water` 回退至 `general`，`V0=60.16%`，`r3` 对 `train-water` 的升级检验呈负向被拒（`n=64, −12.50pp, CI[−23.44, −1.56]`），`r4` 对 `train-geo` 的升级检验不确定而被保留父方案（`n=64, +6.25pp, CI[−7.81, +20.31], p=0.5413`），最终停在 `r0-fb`，`V5=54.69%`。

`rep4` 六臂的训练与 `H` 盲测（每臂 256 局）完整读数如下表：

| 组别 | 臂 | `V0(all / pub)` | `V5(all / pub)` | `H:water` | `H:geo` | `H:evo` | `H:pub-a` | `H:pub-b` | `H:pub` | `H:all` | `H − V5` | 选中 | 训练局数 / 费用 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| `leilang/rep4` | `A` | 40.63% / 57.03% | 40.23% / 62.50% | 18.75% | 28.13% | 23.44% | 54.69% | 65.63% | 60.16% | **41.80%** | +1.56pp | `r0` | 4,352 / ¥8.66 |
| `leilang/rep4` | `C` | 45.70% / 57.03% | 41.02% / 55.47% | 42.19% | 29.69% | 35.94% | 59.38% | 71.88% | 65.63% | **50.78%** | +9.57pp | `r0` | 4,352 / ¥8.05 |
| `leilang/rep4` | `D4` | 28.91% / 40.63% | 45.31% / 57.81% | 31.25% | 32.81% | 32.03% | 60.94% | 48.44% | 54.69% | **43.36%** | -1.95pp | `r3` | 4,096 / ¥6.02 |
| `leihe/rep4` | `A` | 60.94% / 72.66% | 63.28% / 75.00% | 45.31% | 68.75% | 57.03% | 68.75% | 84.38% | 76.56% | **66.80%** | +3.52pp | `r2` | 4,480 / ¥7.66 |
| `leihe/rep4` | `C` | 38.28% / 51.56% | 51.17% / 67.97% | 21.88% | 37.50% | 29.69% | 46.88% | 71.88% | 59.38% | **44.53%** | -6.64pp | `r2` | 4,224 / ¥7.86 |
| `leihe/rep4` | `D4` | 60.16% / 71.88% | 54.69% / 67.97% | 39.06% | 46.88% | 42.97% | 64.06% | 79.69% | 71.88% | **57.42%** | +2.73pp | `r0-fb` | 4,480 / ¥6.53 |

`rep4` 的成对 CRN 比较如下表：`leilang/rep4` 上 `D4` 在 `evo` 上领先 `A` 达 `+8.59pp`，但因 `pub-b` 落后 `17.19pp`，总胜率仅 `+1.56pp` 且无统计显著性（`p=0.7596`），而 `C` 在该组反超 `A` 达 `+8.98pp`；在 `leihe/rep4` 上 `A` 显著优于 `D4`（`D4 vs A` 为 `−9.38pp`, `p=0.0184`）且大幅优于 `C`（`C vs A` 为 `−22.27pp`, `p=0.0000`），而 `D4` 显著优于 `C`（`+12.89pp`, `p=0.0012`）：

| 组别 | 对照 | `all Δpp [95% CI]` | `p(all)` | `evo Δpp [95% CI]` | `pub Δpp [95% CI]` |
|---|---|---|---|---|---|
| `leilang/rep4` | `C vs A` | `+8.98pp [0.00, 17.97]` | 0.0329 | `+12.50pp [0.00, 25.00]` | `+5.47pp [-7.03, 18.75]` |
| `leilang/rep4` | `D4 vs A` | `+1.56pp [-6.25, 9.77]` | 0.7596 | `+8.59pp [-0.78, 18.75]` | `-5.47pp [-16.41, 4.71]` |
| `leilang/rep4` | `D4 vs C` | `-7.42pp [-16.02, 1.17]` | 0.0671 | `-3.91pp [-14.84, 7.81]` | `-10.94pp [-21.09, 0.00]` |
| `leihe/rep4` | `C vs A` | `-22.27pp [-28.13, -16.80]` | 0.0000 | `-27.34pp [-37.50, -17.19]` | `-17.19pp [-26.56, -7.81]` |
| `leihe/rep4` | `D4 vs A` | `-9.38pp [-17.19, -1.56]` | 0.0184 | `-14.06pp [-25.78, -2.34]` | `-4.69pp [-16.41, 6.27]` |
| `leihe/rep4` | `D4 vs C` | `+12.89pp [6.25, 19.53]` | 0.0012 | `+13.28pp [3.91, 22.66]` | `+12.50pp [1.56, 22.66]` |

将 `rep3` 与 `rep4` 合并对照可见，`r0` 单次起草方差是主导跨重复组胜负波动的首要因素：相同配置在不同种子重复组间的 `H` 总胜率摆幅对 `leihe/C` 高达 `27.74pp`（`72.27%` 与 `44.53%`）、对 `leilang/A` 达 `16.40pp`（`58.20%` 与 `41.80%`）、对 `leilang/D4` 在 `V0` 上亦低开至 `28.91%`。全部 22 条已完赛单线累计训练对局 `96,128` 场、模型花费 `¥183.79`（其中 `rep4` 六臂 `¥44.77`），加上两批 `H` 盲测合计 `5,632` 场零模型费用对局。

## Alternatives considered

考虑过继续跑完 `rep5` 与 `rep6` 的三重复完整矩阵以换取更大样本。但 `rep4` 已经充分证明 `D4` 的 `General` 预热与逐对手独立升级机制能够按预期运行，同时也直接暴露出 `r0` 初始草稿在重复组间超过 20 个百分点的方差；在不先降低 `r0` 初始方差的前提下继续投入预算跑完 `rep5` 与 `rep6`，不足以推翻「`D4` 未显著优于 `A`」的当前结论，因此按原定原则在 `rep4` `H` 盲测后中止后续重复。

考虑过按原审查提案继续推进 `E` 臂即让模型在 `r0` 自行在三种路由模式间二择三。由于 `D`、`D2`、`D3`、`D4` 在 `rep3` 与 `rep4` 均未相对 `A` 建立稳定收益，按照既定「跑完 A 至 D、确有收益再启 E」的实验边界放弃执行 `E`。

考虑过把默认 V3 演化配置切换为 `v3_default_opener` 或 `v3_staged_independent_single`。前者在 `leihe/rep4` 出现 `−22.27pp` 大幅回落，后者仅在 `leilang` 的局部训练路线显效而总体未超越 `v3_baseline`，均不具备替代默认配置的证据强度，放弃。

考虑过把实验数据直接附入 `packages/gi-agent/docs/v3-strategy-review.md` 或使用绝对路径链接原始产物文件。审查文档定位为方案设计与离线复核，多批次演化与 `H` 盲测读数按文档分层规范归入本目录；原始产物处于忽略目录中，绝对路径与无效相对链接会破坏干净检出上的文档检查，因此改用行内代码标注产物路径。

## Consequences

`v3_baseline` 继续作为 V3 默认配置保留；`B` 至 `D4` 全部六种实验配置、`--promote-independent`、`--resume` 与封存池 `H` 盲测入口均保留在代码仓中，并有对应离线类型、风格与单元测试覆盖（修改后最近一次全套离线验证为 `tsc --noEmit` 退出码 `0`、ESLint 零错误零告警、Vitest 8 个测试文件 255 条用例全通过）。

以下五个配对组合的封存池 `H` 已被永久认领消耗（凭证文件位于 `packages/gi-agent/.gi-agent/heldout-claims/`，前缀 `103b4f305143`、`424be91534f4`、`a5dbca16c6c3`），不可再用于后续演化或重复评测：`leihe/rep1`、`leilang/rep3`、`leihe/rep3`、`leilang/rep4`、`leihe/rep4`。

对应原始运行产物均保留在本地 `packages/gi-agent/output/` 目录中（`v3-strategy-ablation-20261214-cp1214`、`v3-strategy-ablation-20261215-d2`、`v3-strategy-ablation-20261216-d3`、`v3-strategy-ablation-20261216-d4`、`v3-strategy-ablation-heldout-20261216`、`v3-strategy-ablation-20261216-d4-rep4-heldout` 及受检查点切换影响的归档 `v3-strategy-ablation-20261214.tar.gz`）。后续若继续开展结构性消融，应先降低 `r0` 初始草稿波动（例如提高有效初稿筛选阈值或对多份 `r0` 候选做确定性复核后再进入演化），再对比不同特化机制的净收益。
