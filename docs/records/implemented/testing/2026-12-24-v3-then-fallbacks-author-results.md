# Agent Note: 方向一规则内动作备选链（thenFallbacks）1A 起草态 plan:author 实验结果

Status: implemented — 已完成 plan:author --v3-then-fallbacks 接线与雷狼/雷合 24 棵从零起草树单变量对照和 3,264 局 E1 CRN 评测

## Problem

[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 的方向一验证项二在 [B2 反思态实验](2026-12-24-v3-then-fallbacks-b2-results.md) 中已取得自然采纳（雷狼 `4/8`、雷合 `0/8`、合并 `4/16`，`347` 次次选恢复），但合并池配对差 `all -0.55 pp [-2.63, 1.54]` 跨 0，且雷狼 `public-ref` 正差主力由未声明子代贡献。为排除固定父代与 `--patch` 增量编辑带来的限制，需参照 [方向五 5A 起草态实验](2026-12-24-v3-cand-predicates-author-results.md) 在 `plan:author` 上独立检验：从零起草时两卡组是否会普遍声明 `thenFallbacks`，以及能否产生真实次选恢复与可归因的 E1 CRN 胜率变化。

## Decision

在 commit `8f56f14a6` 中为 `plan:author` 接入 opt-in `--v3-then-fallbacks`（关闭态逐字节不变，同步更新 `docs/cli-help.md`），随后在独占目录 `packages/gi-agent/output/v3-then-fallbacks-author-20261224/` 内完成雷狼与雷合各 6 个起草种子（`301`–`306`）× 2 臂（`ctrl` vs `then-fallbacks`）共 24 次独立从零起草及零模型调用的离线 E1 CRN 评测。本次归档不改动源码或任何既有 `output/*` 目录，封存池 H 未参与设计、起草或评测。

### 预检、成稿率与成本

- 预检（`preflight/preflight-report.json`，`ok: true`，0 失败）：`offStateUnchanged`、`offStateHasNoThenFallbacks`、`onStateContainsThenFallbacksDoc`、`onStateDistinctFromOff` 全真；关闭态 SHA16 为 `01d91633674258a3`（与 5A 一致），开启态 SHA16 为 `2ca87f7f54ba045f`；24 份实际提示词均通过开关检查；两组 E1 与三份种子清单六次交叉检查原始及派生碰撞均为 0。
- 单变量口径：雷狼（`AVCw5QQOAWDg5kAPBEAA9JcPCVBw9b0PDGGQAsoQDDGgA9YQDbFgDNkQDcGQENsRDgAA`）与雷合（`APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA`）均为 `unknown_deck` General 从零起草。公共参数与 5A 完全一致（`v4.0.0`、`deepseek-flash`、`--unknown --strategy-form v2 --evolution-v3 --sequence-fields on --option-sequences off --v3-sandbox --v3-prob-tool --stream --temperature 0.2 --max-tokens 65536 --turns 9`），唯一区别为 `then-fallbacks` 增加 `--v3-then-fallbacks`；硬预算上限 **¥22**。
- 执行读数：**24/24（100%）** 为非 salvage 有效 `final`（salvage 0、失败 0、唯一行为身份 24）；总计 **197** 次 API 调用，输入 `8,544,424` tokens（含缓存 `7,859,200`）、输出 `2,013,152` tokens、合计 **`10,557,576`** tokens；按非缓存输入/缓存输入/输出每百万 tokens ¥2/¥0.04/¥8 估算总费用 **`¥17.790033`**（低于 ¥22 硬上限，剩余 ¥4.209967）；首轮起草至分析耗时 **`6,615` 秒**（1 小时 50 分 15 秒）。
- 评测恢复记录：离线 E1 评测期间 `D:` 盘空间不足曾中断雷合一批 `train-geo` 对局；已完成的 2,992 局经文件压缩与逐字节校验保留，中断批次不计入结果并改用 `train-geo.retry` 完整重跑（最终 84/84 批、3,264 局全部通过验证，未重复付费起草）。

### L1–L3 声明、恢复与结构对照

| 卡组 | 实验臂 | 声明 run 数 | 助手提及 | 总规则数 | 链数 | `option 0` 首选 | `option 1+` 次选 | 整链失败 | 兜底率 | 覆盖率 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 合并 | `ctrl` | `0/12`（0.00%） | 0 | 490 | 0 | 0 | 0 | 0 | 1.43% | 97.19% |
| 合并 | `then-fallbacks` | **`7/12`（58.33%）** | 30 | 453 | 11 | 1,263 | **2,126** | 9,927 | 0.70% | 98.11% |
| 雷狼 | `ctrl` | `0/6`（0.00%） | 0 | 213 | 0 | 0 | 0 | 0 | 0.71% | 97.89% |
| 雷狼 | `then-fallbacks` | **`4/6`（66.67%）** | 20 | 226 | 8 | 566 | **1,602** | 3,618 | 0.56% | 98.11% |
| 雷合 | `ctrl` | `0/6`（0.00%） | 0 | 277 | 0 | 0 | 0 | 0 | 1.93% | 96.71% |
| 雷合 | `then-fallbacks` | **`3/6`（50.00%）** | 10 | 227 | 3 | 697 | **524** | 6,309 | 0.79% | 98.11% |

- **7/7 个声明子代**均在 E1 对局中产生真实次选恢复：按选项序号分布为 `option 1` `1,970` 次、`option 2` `145` 次、`option 4` `11` 次。
- 11 条备选链全部位于 `global` 层（`intent.rules`、`phase`、`reflexRules` 均为 0）；链长分布（含首选）为长度 2 共 9 条、长度 3 共 1 条、长度 5 共 1 条。
- 次选恢复与整链失败中的逐选项失败原因：`availability` `22,851`、`constraint` `977`、`veto`/`budget`/`preview-filtered`/`disabled` 均为 `0`。仅统计 action 记录中的链，完全被战术否决且未写入链记录的情况不可观测。
- 结构对照：实验臂总规则数较 `ctrl` 减少 37 条（平均 `40.83 → 37.75`），兜底率从 `1.43%` 降至 `0.70%`（`-0.73 pp`），规则覆盖率从 `97.19%` 升至 `98.11%`（`+0.92 pp`）。

### L4–L5 E1 CRN 配对胜率与声明分组

同卡组、起草种子、参照、对局种子与座次配对，胜计 1、平计 0.5，差值为 `then-fallbacks − ctrl`；按卡组与对局原始种子聚类重抽 10,000 次得 95% CI（不含重新起草的不确定性），另报精确双侧 McNemar `p`（未校正簇相关或多重比较）。分组按实验臂最终是否声明 `thenFallbacks` 划分，分别与各自同种子对照比较。

| 分组 | 卡组 | 池 | 配对局数 | `then-fallbacks` | `ctrl` | ΔWR [95% CI]（pp） | 精确 `p` |
|---|---|---|---:|---:|---:|---|---:|
| all | **合并** | evolution | 864 | 42.01% | 31.66% | +10.36 [+5.82, +14.80] | `1.62e-6` |
| all | **合并** | public-ref | 768 | 73.96% | 60.87% | +13.09 [+7.75, +18.36] | `2.57e-9` |
| all | **合并** | **all** | **1,632** | **57.05%** | **45.40%** | **+11.64 [+7.89, +15.51]** | **`3.27e-14`** |
| all | 雷狼 | evolution | 288 | 24.65% | 20.14% | +4.51 [-2.78, +11.81] | 0.21315 |
| all | 雷狼 | public-ref | 384 | 64.58% | 59.90% | +4.69 [-1.82, +12.76] | 0.15053 |
| all | 雷狼 | all | 672 | 47.47% | 42.86% | +4.61 [-0.32, +10.20] | 0.04914 |
| all | 雷合 | evolution | 576 | 50.69% | 37.41% | +13.28 [+7.81, +18.75] | `1.63e-6` |
| all | 雷合 | public-ref | 384 | 83.33% | 61.85% | +21.48 [+16.02, +26.82] | `2.50e-12` |
| all | 雷合 | all | 960 | 63.75% | 47.19% | +16.56 [+12.21, +20.83] | `9.04e-16` |
| declared | 合并 | all | 928 | 56.95% | 47.68% | +9.27 [+4.87, +13.57] | `5.44e-6` |
| declared | 雷狼 | all | 448 | 47.99% | 40.63% | +7.37 [+1.56, +13.75] | 0.01144 |
| declared | 雷合 | all | 480 | 65.31% | 54.27% | +11.04 [+4.81, +16.98] | `1.64e-4` |
| undeclared | 合并 | all | 704 | 57.17% | 42.40% | +14.77 [+9.07, +19.96] | `3.06e-10` |
| undeclared | 雷狼 | all | 224 | 46.43% | 47.32% | -0.89 [-10.16, +8.17] | 0.90629 |
| undeclared | 雷合 | all | 480 | 62.19% | 40.10% | +22.08 [+16.67, +27.13] | `2.99e-14` |

- 完整分组（含 `declared`/`undeclared` 的 `evolution`、`public-ref` 分池明细）见 `packages/gi-agent/output/v3-then-fallbacks-author-20261224/analysis/then-fallbacks-author-report.md` 与 `then-fallbacks-author-report.json`。

## Alternatives considered

- **直接把总体 `+11.64 pp` 归因为 `thenFallbacks` 链执行收益**：L5 拆分显示，`undeclared` 组（实验臂未声明 `thenFallbacks`）相对同种子对照的差值反而更大（合并 `+14.77 pp` vs 声明组 `+9.27 pp`；雷合未声明组 `+22.08 pp`，其对照基线胜率仅 `40.10%`，明显低于 [5A 记录](2026-12-24-v3-cand-predicates-author-results.md) 中雷合 `ctrl` 的 `59.38%`）。两组实验臂自身胜率接近（`56.95%` vs `57.17%`），对照胜率差异与起草采样方差显著，因此不能把全部 `+11.64 pp` 归因于备选链执行本身。
- **在磁盘不足中断后直接放弃或重新付费起草**：24 份计划已完成且费用 ¥17.79 已结算；通过压缩既有已完成批次并逐字节验证、仅重跑中断的 `train-geo` 批次，在零额外 API 费用下保证 84/84 批完整口径。

## Consequences

- **跨卡组起草态自然采纳与恢复均成立**：相比 B2 反思态（`4/16`，雷合 `0/8`），`plan:author` 阶段 `thenFallbacks` 在雷狼（`4/6`）与雷合（`3/6`）均取得稳定采纳（合并 `7/12 = 58.33%`），7/7 声明树全部发生次选恢复（共 `2,126` 次），规则数减少且兜底率下降（`1.43% → 0.70%`）、覆盖率上升（`97.19% → 98.11%`）。同时，`then-fallbacks` 合并胜率 `57.05%` 高于本轮 `ctrl`（`45.40%`）和同口径 5A `ctrl`（`51.23%`），表明该提示与结构表达没有带来退化信号。
- **归因仍需保持审慎，维持 opt-in**：由于未声明组相对对照的差值（`+14.77 pp`）大于声明组（`+9.27 pp`），现有数据不能把总体 `+11.64 pp` 独立归因为备选链执行；雷狼单卡组总池区间仍微幅跨零（`+4.61 pp [-0.32, +10.20]`）。建议维持 `--v3-then-fallbacks` 为 opt-in 能力，可在后续多代 V3-Me 端到端两臂消融中结合新非 H 种子进一步检验。
- **工程运维提醒**：`D:` 盘剩余空间已降至极低水位（1A 离线评测期间曾触发空间不足，收尾时仅余约 1.71 GB），启动下一轮多代大规模实验前需先清理/归档磁盘空间或启用 `traceSignatures: "lean"`。
- **关联记录**：[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 已同步回填本结果与链接。
