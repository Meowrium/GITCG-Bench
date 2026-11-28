# Agent Note: G3 描述性 seed 稳健性与 Glicko seed-cluster bootstrap

Status: implemented — 导出保留 seed 字段、Glicko 逐簇重采样与 G3 描述性读数已落地；G1 与大规模实验不在本批

## Problem

锦标赛的最后两个读数缺口都在「seed 是抽样单位」这一点上。G3 原方案要求逐 seed 胜率的标准差与 plan×seed 交互方差，但当前每 seed 通常只有一局，逐 seed 胜率只能取 0 / 0.5 / 1；按游戏或按 seed 直接算方差成分，会把二值噪声、matchup 组成和 plan×seed 相关混在一起，且没有可识别的估计模型。审阅意见因此要求先只做描述性 seed 曲线与分层分位数，并显式报告退化与样本量。

Glicko 侧的问题更直接：导出 `ResultRow` 只有 `p1/p2/winner/period`，tree-bench 输入同样没有 seed，现有的 `--bootstrap` 只用于 spinning-top，不是 Glicko 区间。要做真正的 seed 总体抽样区间，需要导出保留 `seed/seedCluster/matchup/planSide/period`，并让每个 bootstrap replicate 从初始评级重放全部 rating periods；同一个 seed 抽样单元跨 matchup / plan / seat 共享时，必须整簇重采样。legacy 路径的 `seedBase` 含 pairName / round，seed-pools 路径从 V_r 的显式清单按批切片；两条路径都不保证同一局号在不同 pair/cell 上是同一 seed，不能按局号推断簇，只能靠显式清单对齐。

## Decision

G3 只做描述性读数：逐 seed cluster 胜率曲线、按 matchup / seat（`planSide`）分层的 q10/q90、样本量、n/a 与 MDE80。不估计 seed 主效应或 plan×seed 交互等方差成分，不声称实力稳定，不实现 μ−λσ 排名，也不用 K<32 一类硬门槛隐藏点估计。每 seed 一局时输出 `degenerate=true` 与固定说明：逐 seed 胜率只有 0 / 0.5 / 1，q10/q90 往往只是端点近邻。MDE80 用 `(z0.975+z0.80)*sqrt(0.25/nSeeds)` 给出对 0.5 的口径，并附两个等样本独立臂的 `sqrt(0.5/nSeeds)` 口径；`insufficientVsChance` 与 `insufficientBetweenEqualPlans` 分别标记两处，总标志 `insufficient` 取并集，两臂不可分辨时即使单臂达标也不得标为可分辨。提示不是修改读数的闸门。

Glicko 新增 `glicko-seed-cluster-bootstrap/1`：显式 `seedCluster` 聚合整簇，每个 replicate 从初始评级（µ=1500、φ=350、σ=0.06）重建选手池，按原 period 顺序重放全部 rating periods；某 period 在 replicate 中没有被抽到对局时仍执行空更新，保持 period 数不变。Glicko 的 φ/μ±2φ 与 seed 抽样 CI 分栏报告；replicates 为 1–49 时 status=n/a（`insufficient-replicates`）且不输出 CI，点估计照常给出。spinning-top 的 bootstrap 保持独立，明确不是 Glicko CI。共同随机数只降低跨 plan 对照的方差，不是组间可比性的必要条件。

导出侧新增 `seed-clusters/1` 显式清单：`{schema, clusters:[{id, seeds:[...]}]}`。清单覆盖的 raw seed 写入对应簇 id；缺省清单时每局为 `seed:<seed>` 单例簇；给出清单但未覆盖导出中出现的 seed 时 fail-fast。清单把跨 pair/cell 的同一 seed 抽样单元（seed 槽位）对应的不同 raw seed 归为一簇；簇内 raw seed 不同，表示同一抽样单元在不同 cell 的落点，不是逐字节相同的随机流。绝不按局号、`seedBase` 结构或 V_r 切片顺序猜测。

## Implementation

`packages/gi-agent/scripts/ops/tournament-export.ts` 的 `ResultRow` 增加 `seed`、`seedCluster`、`matchup`、`planSide`，并实现清单解析、覆盖检查与 `collectResults` 的 `seedClusters` 选项。`tournament-config.ts` 增加可选 `seedClusterFile`；`model-tournament.ts` 在 `initCtx` 读取并校验清单，在 `export` 时传给 `collectResults`。样例见 `packages/gi-agent/examples/seed-clusters.example.json`。

`packages/benchmark/tree-bench/src/results.ts` 的 `GameResult` 与 `parseGameResult` 保留上述字段，非法类型 fail-fast；旧输入缺字段时仍可评级。`glicko-bootstrap.ts` 实现 `buildSeedClusters`、`resampleSeedClusters`、`replayGlickoFromInitial` 与 `bootstrapGlickoSeedClusters`；`seed-robustness.ts` 实现 G3 报告。`analyze.ts` 新增 `--glicko-bootstrap <n>`（默认 500，`0` 关闭；1–49 报 n/a）并写出 `glicko-bootstrap.json` 与 `seed-robustness.json`，控制台把 φ 与 seed 抽样 CI 分列。

测试：`scripts/ops/tournament-export.test.ts` 覆盖 seed 字段贯穿、缺省单例簇、显式清单跨 raw seed 对齐、未覆盖 seed fail-fast 与重复归属/非法 perGame seed；`tree-bench/src/glicko-bootstrap.test.ts` 覆盖解析不丢字段、整簇抽样、从初始评级重放全部 period、点估计与手工重放一致、φ 与抽样 CI 分栏、缺簇/单簇/关闭 bootstrap/低于最小 replicates 的 n/a；`tree-bench/src/seed-robustness.test.ts` 覆盖 0/0.5/1 退化、q10/q90、matchup/seat 分层、样本量与 n/a、缺字段 n/a、单臂达标但两臂不达标；`tree-bench/src/cli/analyze-seed.test.ts` 覆盖导出字段到两个 JSON 的端到端链路、旧输入 n/a 与 spinning-top 独立性。

## Alternatives considered

- **估计方差成分或 plan×seed 交互**：当前每 seed 一局，二值结局与 matchup 组成不可分，没有可识别的混合模型；只在未来有每 seed 多局与预注册模型时另开批次，本批排除。
- **μ−λσ 合并排名**：μ 是 Glicko rating、σ 是胜率尺度，量纲不一致；预固定 λ 也不解决尺度问题，本批排除。
- **K<32 只报区间不报点估计**：小样本下百分位区间往往更不可靠，隐藏点估计不能修复覆盖率或功效；改为报告样本量、MDE80 与 `insufficient` 提示，排除硬门槛。
- **按游戏重采样 Glicko**：同 seed 的局相关，按游戏会把区间算窄；排除，改为整 seed cluster 重采样。
- **复用 spinning-top 的 bootstrap 作为 Glicko CI**：两者估计的对象不同（结构分解 vs 评级均值），复用会混淆口径；排除，保持两条独立管线。
- **按局号、`seedBase` 结构或 V_r 切片顺序推断 seedCluster**：legacy seedBase 含 pairName / round，seed-pools 按批切片；两条路径的同局号都不等于同 seed；排除，改为显式 `seed-clusters/1` 清单，未覆盖即 fail-fast。
- **缺省时把缺 `seedCluster` 的局按 `seed` 或局号兜底**：会在用户不知情时改变抽样单位；排除，缺字段直接报 n/a。

## Consequences

旧 `tournament.json` 不提供 `seedClusterFile` 时，导出行为与旧版一致，只多出 `seed:<seed>` 簇字段；旧 results 输入没有 seed 字段时，Glicko 评级、heatmap 与 spinning-top 照常输出，Glicko seed-cluster CI 与 G3 都报 `n/a`，不以 0 或局号补齐。

G3 的读数是描述性的：它能显示同一 plan 在不同 seed 上的胜率范围与分层样本量，不能推出「实力稳定」，也不能把 q10/q90 当成置信区间。Glicko 的 `seedClusterCI` 是给定抽样设计下的 seed 总体区间，不与 φ/±2φ 互换；提高 bootstrap 次数不会修复簇数不足或样本设计问题。

本批没有跑引擎或大实验；改动只涉及导出字段、解析、两个离线读数与测试/文档，现有 output 不被重写。
