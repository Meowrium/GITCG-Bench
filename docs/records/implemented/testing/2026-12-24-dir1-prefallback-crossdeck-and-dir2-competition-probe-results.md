# Agent Note: 方向一 pre-fallback/1 跨卡组扩测与方向二实机跨规则竞争诊断结果

Status: implemented — 已完成 pre-fallback/1 16 树跨卡组 3,072 局独立扩测与方向二 12 树 1,152 局实机跨规则竞争及 Pareto 权衡探针（均为零模型费用）

## Problem

[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 第一阶段完成后，仍有两个决定后续投入方向的实证缺口：

- 方向一验证项一（`pre-fallback/1`）在 [Wave 2 三臂对照](2026-12-23-p5-probe-calibration-and-pre-fallback-reeval-results.md) 中仅覆盖 5 棵雷狼冻结树（480 身份，ΔWR `+0.63 pp [-0.63, +1.88]`，`p=0.5488`），尚不清楚该正向点估计能否在独立且包含雷合与 General+Single 组合包的更大冻结树池中复现。
- 方向二（同常规层内显式分组排序）此前缺少真实引擎完整候选池证据；[时间分桶离线探针](2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md) 的 563,799 个行动点均缺完整候选数组，不能区分真实跨规则可执行竞争、同候选冗余与条件成立但不可执行。

## Decision

在 DSH 并行执行两项完全隔离、零模型费用、零网络调用、严格 `--concurrency 4` 且不触碰封存池 H 的实机诊断实验，据此完成 `pre-fallback/1` 默认化裁决与方向二启动门控判定。本次归档不改动 `src/runtime/plan-oneshot/` 或任何既有 `output/*` 目录。

### 一、方向一验证项一：`pre-fallback/1` 跨卡组 16 树扩测

- 脚本与测试：[dir1-prefallback-crossdeck-verify.ts](../../../../packages/gi-agent/scripts/analysis/dir1-prefallback-crossdeck-verify.ts)、[dir1-prefallback-crossdeck-verify.test.ts](../../../../packages/gi-agent/scripts/analysis/dir1-prefallback-crossdeck-verify.test.ts)。
- 产物：`packages/gi-agent/output/dir1-prefallback-crossdeck-20261224/REPORT.md` 与 `summary.json`。
- 规模与隔离：16 棵独立于 P5 五棵树的冻结树（雷狼 8、雷合 8；General-only 12、General+Single 4），涵盖 B2 固定父代与 `then-fallbacks` / `telemetry-b2-crossdeck-20261222` / `cand-predicates-author` 代表树。每棵树 × 3 个非 H 参照对手 × 16 个原始种子（`81001–81016`）× 双座次 = **1,536 个配对身份 / 3,072 局**（4 进程耗时 2,082.105 秒，34 分 42 秒，API 费用 **¥0**）。三份来源种子配置通过 `seedPoolReservationErrors` 原始与派生碰撞检查；全部组合包及各层通过 `behaviorIdOf` 策略身份隔离检查。

| 组别 | 配对数 | 胜率 %（`default → pre-fallback/1`） | ΔWR [95% CI]（pp） | L→W / W→L | 精确 McNemar `p` |
|---|---:|---|---|---|---|
| **总体** | **1,536** | **55.73 → 55.73** | **0.00 [-0.46, +0.46]** | **10 / 10** | **1.0000** |
| 雷狼 | 768 | 58.98 → 59.51 | +0.52 [-0.26, +1.30] | 9 / 5 | 0.4240 |
| 雷合 | 768 | 52.47 → 51.95 | -0.52 [-1.04, -0.13] | 1 / 5 | 0.2188 |
| General-only | 1,152 | 58.42 → 58.51 | +0.09 [-0.52, +0.69] | 9 / 8 | 1.0000 |
| General+Single | 384 | 47.66 → 47.40 | -0.26 [-0.78, 0.00] | 1 / 2 | 1.0000 |

- 与 Wave 2 对照：原 5 棵雷狼树的 `+0.63 pp [-0.63, +1.88]`（`7/4`, `p=0.5488`）未在独立 16 树跨卡组样本中复现，总体收窄至 `0.00 pp [-0.46, +0.46]`。
- 行为诊断：行动点 `53,686 → 53,673`，借用 **`340`** 次（`0.63%` / 行动点，`0.22` 次 / 局，涉及 `227/1,536` 局），动作分歧 `2,173/53,394` 个可比点（`4.07%`，另有 `571` 个未对齐尾部点），`fallbackToGlobal` **`17,330 → 16,820`（`-2.94%`）**，policy `fallback` `0 → 0`，两步意图震荡 **`771 → 717`（`-7.00%`）**，脚本中断 `0 → 0`，平均决策耗时 **`1.6805 → 1.6778 ms`（`-0.16%`）**。雷狼与雷合借用率接近（`0.64%` vs `0.63%`）但胜率方向相反，表明借用频率或回落减少量不能预测胜率收益。
- 极值分布：16 棵树中 3 棵净改善、9 棵持平（含 5 棵零借用）、4 棵净退步。最佳 3 棵为 `leilang-p1`（`+3.13 pp`，77 次借用，`6/3`）、`leilang-cand-pred-301`（`+1.04 pp`，41 次借用，`1/0`）、`leihe-p2-tf2`（`+1.04 pp`，11 次借用，`1/0`）；最差 3 棵为 `leihe-cand-pred-301`（`-2.08 pp`，58 次借用，`0/2`）、`leihe-ctrl-302`（`-1.04 pp`，2 次借用，`0/1`）、`leihe-p1-tf3`（`-1.04 pp`，27 次借用，`0/1`），另有 `leihe-p1` 并列 `-1.04 pp`。
- 雷合风险提示：按原始种子合计，雷狼 5 个净增胜、2 个净减胜、9 个持平；雷合 **0 个净增胜、4 个净减胜、12 个持平**，其原始种子簇 bootstrap 区间为 `[-1.04, -0.13]`，但仅 6 个身份翻盘（`p=0.2188`）。两种口径观察单位不同，不宜仅凭其一宣称系统性损失，但明确不支持默认化。

### 二、方向二前置诊断：实机跨规则竞争率与 Pareto 权衡探针

- 脚本与测试：[dir2-rule-competition-probe.ts](../../../../packages/gi-agent/scripts/analysis/dir2-rule-competition-probe.ts)、[dir2-rule-competition-probe.test.ts](../../../../packages/gi-agent/scripts/analysis/dir2-rule-competition-probe.test.ts)。
- 产物：`packages/gi-agent/output/dir2-rule-competition-probe-20261224/REPORT.md` 与 `summary.json`。
- 样本与口径：12 棵冻结树（P5 五棵树统一取 `loadDefinitions` variant A + B2 四个固定父代 + 3 棵经 `gate.decision=adopt` 核验的真实子代：`leihe-p1.then-fallbacks.rep3`、`leilang-p3.then-fallbacks.rep1`、`leilang-p3.pull-enforced.rep1`；含 `192` 局 Single 层）。种子 `71001–71016` × 3 非 H 参照 × 双座次 = **1,152 局**（4 进程耗时 2,719.2 秒，45 分 19 秒，API 费用 **¥0**）。四份相关 E/V/H 种子配置通过原始与派生碰撞检查。在 `runIntentStep` 获取实时旗标/阶段/意图上下文，于 `runSpendPlanner` 前读取完整候选池（原始 `668,038` 候选，`ActionValidity.VALID` `500,218` 候选），共 **`42,070`** 个被测侧行动点（常规规则执行 `40,249`、Tier 0 `reflexRules` 执行 `1,821`、脚本 `0`、兜底 `0`）。

| 范围 | 分母（执行点） | 真竞争点 | 真竞争率 | 竞争点中含真权衡 | 同层/跨层规则对（竞争 / 仅同候选 / 不可执行） |
|---|---:|---:|---:|---:|---:|
| **常规层同表（`same`）** | **40,249** | **30,275** | **75.22%** | **20,450 / 67.55%** | **86,525 / 2,559 / 83,054** |
| `global.rules` | 35,371 | 28,740 | **81.25%** | 19,510 / 67.88% | 84,358 / 2,250 / 82,459 |
| `intent.rules` | 4,642 | 1,492 | 32.14% | 899 / 60.25% | 2,118 / 309 / 550 |
| `phase.rules` | 236 | 43 | 18.22% | 41 / 95.35% | 49 / 0 / 45 |
| 常规跨表（`cross`） | 40,249 | 7,043 | 17.50% | 5,170 / 73.41% | 25,620 / 3,852 / 40,035 |
| 常规同表∪跨表（`regular`） | 40,249 | 33,951 | 84.35% | 24,072 / 70.90% | 112,145 / 6,411 / 123,089 |
| Tier 0 抢占常规层 | 1,821 | 1,821 | 100.00% | 1,637 / 89.90% | 7,169 / 1,240 / 13,045 |

- 双卡组一致性：雷狼同表竞争率 `76.61%`（真权衡占竞争点 `67.74%`），雷合同表竞争率 `72.14%`（真权衡占竞争点 `67.10%`）；按更严格的「下游按生产排序后首选不同」口径，同表竞争率仍为 **`75.22%`**（`565` 次规则对属于首选相同但另有不同可执行候选）。
- 公开指标 Pareto 比较（同表按决策点 × 下游 RPC 下标去重共 **`104,997`** 对；指标为对敌预览总伤害、截断 `effectiveDamage`、预览击倒数、声明 `values` 越大越好，纯骰费与能量费分别越小越好；本样本中 0 个执行点含 `values` 表）：真权衡（互不支配）**`36,309`（`34.58%`）**、上游支配 `21,391`（`20.37%`）、下游支配 `22,881`（`21.79%`）、完全等价 `24,416`（`23.25%`）；严格支配合计 `42.17%`。
- 缩紧筛选：排除任一方 `declareEnd` 后，下游实际首选与上游构成真权衡的常规决策点仍达 **`16,601 / 40,249`（`41.25%`）**，覆盖全部 12 棵树；若进一步要求双方首选均造成正 `effectiveDamage`，仍余 **`1,366 / 40,249`（`3.39%`）**。
- 同表高频动作类别竞争对（上游 → 下游）：`playCard → elementalTuning` `16,614`、`playCard → useSkill` `15,513`、`playCard → playCard` `14,733`、`useSkill → useSkill` `7,177`、`switchActive → useSkill` `1,673`。
- 注：本地遥测冻结目录实际日期为 `output/v3-telemetry-b2-crossdeck-20261222/`（报告中已如实记录日期）。

## Alternatives considered

- **直接依据 Wave 2（5 棵雷狼树 `+0.63 pp`）把 `pre-fallback/1` 设为默认策略**：样本仅覆盖单一卡组且区间跨 0；独立扩测 16 树后证实总体为 `0.00 pp [-0.46, +0.46]` 且雷合偏负，证明未扩测前默认化会导致过拟合与局部退步风险。
- **在缺乏实机竞争率数据前直接修改 DSL 增加方向二分组排序语法**：存在为低频现象增加语言与提示词复杂度的风险；通过零费用探针先核实同表真竞争率（`75.22%`，`global.rules` 达 `81.25%`），再以零费用离线 `global.rules` 重排对照验证胜率，能用最低成本筛选是否值得修改生产 DSL。
- **在方向二探针中把 Tier 0 `reflexRules` 抢占混入常规层竞争**：Tier 0 抢占本意就是覆盖常规规则，混桶会虚增竞争率；本实验已将其与常规层及 `reflexInternal` 严格分桶统计。

## Consequences

- **方向一验证项一（`pre-fallback/1`）裁决**：保留为 opt-in 实验开关，不提升为默认行为，不再对其做全局默认化投入；若后续需排查雷合退步根因，可聚焦 `leihe-cand-pred-301`（`-2.08 pp`，`shatter_cryo → eye_setup / paimon_ramp`）等高借用负样本。
- **方向二门控裁决（D2-GO，限缩范围）**：实机竞争机会与真权衡占比远超启动门槛（两卡组 `global.rules` 同表竞争均超 72%，排除 `declareEnd` 后仍有 41.25% 常规决策点存在首选真权衡），**通过门控进入零费用离线 `global.rules` 分组重排配对对照**（保留手牌硬约束、预算过滤、稳定平票与 Tier 0，不将 `declareEnd` 纳入分组，也不调整跨层排序）。需明确本诊断只证实“存在大量排序实验机会”，尚未证实公开指标重排能提升胜率；即时伤害与费用指标也不能完整衡量换人、支援与蓄势的长期收益。
- **后续工作**：`2026-12-22-policy-program-form-evolution.md` 同步更新上述两项裁决与链接；下一步并行推进 `plan:author --v3-then-fallbacks` 起草态单变量实验（1A，付费）与方向二零费用离线 `global.rules` 重排对照。
