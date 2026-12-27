# Agent Note: ISMCTS-v2 与 NN-Bridge 38.5M PPO 双标尺评测方案

Status: proposed — 完成 `ISMCTS-v2` 外层修复实现与 96 局冒烟校准（`v2 vs v1` 达 `81.25%`，`0` 错误），待后续 V3 与冷启动正式批次按双标尺两阶段协议执行

## Problem

既有单一评测标尺无法同时满足高分辨率排序与绝对强度认证两项需求。第一，历史 `ISMCTS-v1` 壳子（`packages/gi-agent/output/v3-track6-ismcts-calibration-20261225/lib.ts` 的 `ismctsIo`）省略了骰子重掷、起手换牌、主动选人、卡牌选择及滚出阶段的元素调和与切人，虽在 24 棵共同策略树上与强外部对手保持正相关（`ρ = 0.7658–0.8616`），但将绝对胜率抬高至 `50%–92%`（见 [M1 代表树五档阶梯补测与 NN-Bridge 38.5M PPO 强外部锚点结果](../../implemented/testing/2026-12-28-m1-reps-ladder-and-nn-bridge-strong-anchor-results.md)）。第二，第三方闭源冻结 `38.5M` PPO（`NN-Bridge`）虽能准确暴露弱对手过拟合与绝对差距（`BaselinePolicy-v1/v2` 为 `0.00%`，编译树 `7.94%–28.13%`），但在弱冷启动树区间存在显著地板压缩（大量 `0%–6%` 单元格难以区分小幅差异），且单局依赖 `aibridge` HTTP 服务（均值 `12.81` 秒/局）并对 `v4.0.0` 部分卡牌存在词表缺口（如雷狼中的雷泽 `1402` 映射为中性占位符）。

此外，本次核查 `v4.0.0` 卡牌定义时新发现一处既有代码缺陷：`packages/gi-agent/src/runtime/io/policy-player-io.ts` 的 `getCardsToMulligan` 读取了不存在的 `entityDef.skills[0].computed$diceCostSize`（全部 347 张行动卡上均为 `undefined`），实际费用字段位于 `entityDef.skills[0].initiativeSkillConfig.computed$diceCostSize`（`9` 张行动卡费用 `>= 3`）。为避免历史 `BaselinePolicy-v1` 读数漂移，本方案冻结 `PolicyPlayerIO.ts` 不变，仅在独立的 `ISMCTS-v2` 标尺中修正该读取路径。

## Decision

建立由本地校准搜索标尺 `ISMCTS-v2` 与强外部神经网络锚点 `NN-Bridge 38.5M PPO` 组成的双标尺两阶段评测协议，所有实验脚本独立存放于 `packages/gi-agent/output/ismcts-v2-dual-ruler-20261228/`，不改动 `packages/gi-agent/src/mcts/` 与历史归档脚本，全程零模型费用且与封存池 `H` 零接触。

### 标尺一 本地校准搜索 ISMCTS-v2

`ismcts-v2-lib.ts` 在仅使用公开棋盘状态与己方手牌（零对手隐藏信息泄露、零卡组专属人工先验）的前提下，补齐 `ISMCTS-v1` 的五项外层缺陷：

- **骰子重掷 `rerollDice`**：保留万能骰（`8`）与己方存活角色元素对应的骰子，重掷其余异元素骰子。
- **起手换牌 `switchHands`**：按正确路径 `skills[0].initiativeSkillConfig.computed$diceCostSize` 识别并替换己方费用 `>= 3` 的手牌。
- **主动选人 `chooseActive`**：复用 `PolicyPlayerIO` `heuristicsVersion: "v2"` 评分规则（开局读 `getCharacterSkillProfile(defId).openingPriority`；阵亡补位综合充能比、满充能加分、血量比、同色骰子数、修复后的天赋元素匹配 `Math.floor((equipId % 10000) / 1000)` 与低血击杀机会）。
- **卡牌选择 `selectCard`**：优先选择当前骰子数内可打出的最低费候选卡。
- **升级滚出与叶评估**：`previewGreedyV2Decide` 在原有预览向量上增加己方治疗权重，并在无正向技能或卡牌动作时有条件允许 `elementalTuning`（手牌 `>= 2`、骰数 `>= 3`、出战角色匹配加万能骰 `< 3` 且调出目标等于出战元素）与 `switchActive`（骰数 `>= 4`、切入角色具备 `>= 2` 匹配骰或满充能且血量更安全）；`boardLeafV2` 在仅读公开状态前提下增加装备计数、敌方前台元素附着下的跨色反应威胁加分与己方低血前台易伤扣分。

第一阶段仅升级外层 IO、滚出与叶评估；`packages/gi-agent/src/mcts/engine-step.ts` 内部强制子决策保持原状，避免影响历史 Track 6 与模块三复现。默认中强度主标尺配置为 `1x32-d1-pgv2-bdv2`（`D=1, S=32, d=1, timeBudgetMs=undefined`），高强度搜索档预留 `2x64-d2-pgv2-bdv2`。

### 冒烟校准实测读数

校准脚本 `run-smoke-calibration.ts` 采用 6 进程 `fork` 并行与逐局 JSONL 持久化，经 `auditZeroSeedCollision` 扫描 `34` 份种子池确认零重叠（全新种子 `60098101..60098108`），耗时 `463.3` 秒完成 `96` 局零错误评测（`errors=0, ioErrors=0, invalid=0, truncated=0`）。

- **Check A 直接对战**：`ISMCTS-v2` 对 `ISMCTS-v1`（`train-water` 与 `pub-a` 双配对 × 4 种子 × 双座次共 `16` 局）取得 **`13/16 (81.25%)`**，Wilson 95% 区间 `[56.99%, 93.41%]`，均值 `40.27` 秒/局；累计重掷骰子 `461` 颗、触发调和 `158` 次、切人 `66` 次（注：`train-water` 与 `pub-a` 均不含费用 `>= 3` 卡牌，因此 Check A 换牌为 `0` 属卡表本身所致）。
- **Check B 代表树偏移**（每目标 `16` 局，合计 `80` 局，累计重掷 `2,258` 颗、换牌 `2` 张（验证 `train-geo` 中 `332014` 生效）、调和 `707` 次、切人 `372` 次）：

| 目标 | 计划编号 | ISMCTS-v1 胜率 | ISMCTS-v2 胜率与 95% 区间 | NN-Bridge 38.5M PPO | 均值秒/局 | 错误数 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 雷合 `g2` 冠军 | `a0d513091590` | 92.19% | **75.00%** (12/16) [50.50%, 89.82%] | 28.13% | 27.67 | 0 |
| 雷狼 `g0` 冠军 | `d7981ba0914e` | 65.63% | **43.75%** (7/16) [23.10%, 66.82%] | 7.81% | 23.01 | 0 |
| 雷狼 1 轮变异 | `cc5617f01a6b` | 57.81% | **68.75%** (11/16) [44.40%, 85.84%] | 1.56% | 24.65 | 0 |
| 莫皇草 `g0` 冠军 | `7d66d4747111` | 53.13% | **31.25%** (5/16) [14.16%, 55.60%] | 4.69% | 29.31 | 0 |
| `BaselinePolicy-v1` | `baseline-v1` | — | **0.00%** (0/16) [0.00%, 19.36%] | 0.00% | 20.75 | 0 |

三棵代表树相对 `ISMCTS-v1` 均下降 `17.19–21.88 pp`（`BaselinePolicy-v1` 降至 `0.00%`），落入高区分度中段区间。雷狼 1 轮变异 `cc5617f01a6b` 在 `16` 局小样本下波动至 `68.75%`（导致 4 树样本 Spearman `ρ` 在 `v2` 上为 `0.4`、在 `v1` 上为 `0.8`），因 `n=16` 置信区间过宽（`44.40%–85.84%`），正式 `ρ` 比较须在全部 `24` 棵树 × `64` 局上完成；同时该差异也印证了仅靠单个本地搜索标尺无法排除对强对手泛化退化。

### 标尺二 强外部锚点 NN-Bridge 38.5M PPO

沿用冻结的第三方闭源 `clean_genius_AI` PPO（`带支付骰子策略`，CPU `aibridge` HTTP 服务），并在开跑前强制执行词表覆盖预检，按 `missingChars` 与 `missingCardCopies` 将卡组分为两档：

- **Tier-1 原生词表**：缺角色 `0` 且缺牌 `0/30`（如雷合、火刻与对手 `pub-a`），用于无词表折损的主结论认证。
- **Tier-2 近似词表**：含 `v6.3.0` 词表外角色或少量哑元牌（如含雷泽 `1402` 的雷狼与含 `1/30` 哑元牌的莫皇草），报告时须同步标注缺口数。

### 两阶段联合评测协议

后续 V3 演化或冷启动实验统一按以下两阶段执行，并使用全新非 `H` 种子段（校准已占 `60098101..60098108`，正式双标尺预留 `60098201` 起连续段，开跑前通过 `auditZeroSeedCollision` 校验）：

1. **阶段一 高分辨率初筛与排序**：使用 `ISMCTS-v2`（`1x32-d1-pgv2-bdv2`，每树 `32` 或 `64` 局双座次配对），在 `20%–75%` 动态区间内拉开弱、中、强策略树差距，淘汰明显退化候选。
2. **阶段二 绝对强度与防过拟合认证**：将入围候选树及对照树提交至 `NN-Bridge 38.5M PPO`（`train` 与 `pub-a`/`pub-b` 对手，每树 `16` 个配对种子 × 双座次共 `64` 局），给出绝对强度上限与跨代增益验证。
3. **联合报告与过拟合分歧警报**：同时报告双标尺上的配对种子聚类 10,000 次自助法 95% 区间、跨标尺 Spearman `ρ` 与 Kendall `τ-b`。若某次变异或改写出现 `Δ_ISMCTS-v2 > +5 pp` 且 `Δ_NN <= -3 pp`，自动标记**过拟合分歧警报**，禁止仅凭 `ISMCTS-v2` 单侧提升晋升冠军。

## Alternatives considered

- **仅使用 NN-Bridge 38.5M PPO 单标尺**：弱冷启动树与初期候选易压缩在 `0%–6%` 区间难以排序，且存在 `12.81` 秒/局服务吞吐瓶颈与 `1402` 词表错位。
- **直接原地修改 `src/mcts/engine-step.ts` 与 `PolicyPlayerIO.ts`**：会导致历史 Track 6、模块三与 `nesy-fm-2027` 论文 `BaselinePolicy-v1` 读数无法复现。
- **仅靠升级后的 `BaselinePolicy-v2`**：在 `NN-Bridge` 下仍为 `0.00%`，本质仍是单步加权启发式，缺乏搜索抗压能力。

## Consequences

本项目已具备零模型费用的 `ISMCTS-v2` 实现与 6 进程并行校准入口，可直接承接后续 V3 正式批次与全量 24 树双标尺重测；同时暴露了 `PolicyPlayerIO.getCardsToMulligan` 读取旧路径 `skills[0].computed$diceCostSize` 恒为 `undefined` 的问题，后续若需在 `heuristicsVersion: "v2"` 中启用真实起手换牌及同步修正论文表注 `01-p0-tables.tex`，须单独评审后变更，不影响冻结的 `v1` 口径。
