# Agent Note: 方向二全局规则公开指标重排（global.rules）零费用四臂配对对照结果

Status: implemented — 已完成 12 棵冻结树 × 1,152 身份 × 4 臂（4,608 局，零模型费用）的全局规则重排配对反事实实验

## Problem

[方向二实机跨规则竞争诊断](2026-12-24-dir1-prefallback-crossdeck-and-dir2-competition-probe-results.md) 证实，在 12 棵雷狼与雷合冻结树的完整实时候选池上，`global.rules` 同表真竞争率高达 **`81.25%`**（`28,740 / 35,371`），排除 `declareEnd` 后仍有 **`41.25%`**（`16,601 / 40,249`）的常规执行点存在下游首选真权衡。在投入修改生产 DSL、校验器、补丁寻址与提示词之前，需通过零模型费用的冻结树配对反事实实验回答：按纯公开即时指标字典序重排竞争的 `global.rules` 候选，能否提升配对胜率，还是会破坏原有启发式优先级。

## Decision

编写独立零费用分析脚本 [dir2-global-group-rerank-verify.ts](../../../../packages/gi-agent/scripts/analysis/dir2-global-group-rerank-verify.ts) 与单元测试 [dir2-global-group-rerank-verify.test.ts](../../../../packages/gi-agent/scripts/analysis/dir2-global-group-rerank-verify.test.ts)，在不改动 `src/runtime/plan-oneshot/` 任何源码的前提下，严格复用竞争诊断的 12 棵冻结树（P5 variant A×5 + B2 父代×4 + B2 adopt×3）、各自 3 个非 H 参照对手、16 个非 H 原始种子（`71001–71016`）× 双座次共 **1,152 个配对身份 / 4,608 局**，比较四臂策略（严格 `--concurrency 4`，运行约 48 分 55 秒，LLM/网络调用 0，API 费用 **¥0**）。产物位于 `packages/gi-agent/output/dir2-global-group-rerank-20261224/`。

### 四臂设计与校验

- 全部实验臂保留 Tier 0 `reflexRules`、活跃 `intent` 规则、`phase` 规则、既有 `handPolicy`、预算过滤与稳定平票，**绝不将 `declareEnd` 拉入重排组**，且 `sets`/`setsTurn` 与 trace 归因严格跟随最终获选规则/候选（由单测钉住）。
- `default`：原优先级顺序（精确复现竞争诊断的 `42,070` 个行动点、`35,371` 个全局规则执行点与 `192` 局 Single 路由）。
- `same-class-lex`：`global.rules` 非结束规则执行时，收集同表 `when` 成立且同 `action_case` 的可执行候选，按公开字典序 `(previewKills desc, effectiveDamage desc, pureDiceCost asc, energyCost asc, originalOrder asc)` 重排。
- `cross-class-lex`：收集同表 `when` 成立且非 `declareEnd` 的全部跨类别可执行候选，按同一公开字典序重排。
- `same-class-damage-skill`（最窄对照）：仅对 `global.rules` 内的 `useSkill × useSkill` 竞争候选按 `(previewKills desc, effectiveDamage desc, pureDiceCost asc, originalOrder asc)` 重排。
- 校验：`dir2-global-group-rerank-verify.test.ts` **5/5 通过**；官方种子预留碰撞检查原始及派生冲突均为 **0**；未消费封存池 H。

### 配对胜率（`default` vs 实验臂）

平局按未胜计算（本轮 `D→W` 与 `W→D` 均为 0）；置信区间采用 10,000 次原始种子整簇 bootstrap（95% 分位区间），`p` 值为双侧精确 McNemar 检验（未校正簇相关或多重比较）。

| 分组 | 实验臂 | 身份数 | `default` % | 实验臂 % | ΔWR [95% CI]（pp） | L→W / W→L | 精确 `p` |
|---|---|---:|---:|---:|---|---:|---:|
| **总体** | `same-class-lex` | 1,152 | 52.52 | 50.52 | -2.00 [-5.30, +1.04] | 121 / 144 | 0.17644 |
| **总体** | `cross-class-lex` | 1,152 | 52.52 | 46.18 | **-6.34 [-9.98, -2.26]** | 135 / 208 | **`9.57e-5`** |
| **总体** | `same-class-damage-skill` | 1,152 | 52.52 | 54.08 | +1.56 [-1.04, +4.34] | 114 / 96 | 0.24068 |
| 雷狼 | `same-class-lex` | 768 | 56.12 | 58.46 | +2.34 [-1.69, +6.51] | 99 / 81 | 0.20499 |
| 雷狼 | `cross-class-lex` | 768 | 56.12 | 54.69 | -1.43 [-5.73, +2.99] | 102 / 113 | 0.49533 |
| 雷狼 | `same-class-damage-skill` | 768 | 56.12 | 64.06 | **+7.94 [+4.56, +11.46]** | 101 / 40 | **`2.88e-7`** |
| 雷合 | `same-class-lex` | 384 | 45.31 | 34.64 | **-10.68 [-14.58, -6.51]** | 22 / 63 | **`9.81e-6`** |
| 雷合 | `cross-class-lex` | 384 | 45.31 | 29.17 | **-16.15 [-23.44, -8.59]** | 33 / 95 | **`3.81e-8`** |
| 雷合 | `same-class-damage-skill` | 384 | 45.31 | 34.11 | **-11.20 [-14.84, -7.29]** | 13 / 56 | **`1.68e-7`** |
| 路由 General-only | `same-class-damage-skill` | 960 | 54.48 | 58.44 | +3.96 [+0.94, +7.08] | 104 / 66 | 0.00440 |
| 路由 General+Single | `same-class-damage-skill` | 192 | 42.71 | 32.29 | -10.42 [-17.71, -2.60] | 10 / 30 | 0.00222 |

- 逐树极值（每树 96 个身份，探索性未做多重比较校正）：`same-class-lex` 最高 `p4-mental-205` `+7.29 pp`、最低 `leihe-p1` `-21.88 pp`；`cross-class-lex` 最高 `p4-mental-205` `+10.42 pp`、最低 `leihe-p1.then-fallbacks.rep3` **`-28.13 pp`**；`same-class-damage-skill` 最高 `leilang-p3.pull-enforced.rep1` **`+12.50 pp`**（`65.63% → 78.13%`）、最低 `leihe-p1` **`-19.79 pp`**（`52.08% → 32.29%`）。

### 行为与耗时诊断

| 实验臂 | 行动点 | 全局执行点 | 触发率（全部 / 全局） | 实际改选数 | 改选率（全部 / 全局） | 单步耗时（较默认） |
|---|---:|---:|---|---:|---|---|
| `default` | 42,070 | 35,371 | 0.00% / 0.00% | 0 | 0.00% / 0.00% | `1.5489 ms`（—） |
| `same-class-lex` | 43,014 | 36,345 | 38.61% / 45.69% | 4,329 | 10.06% / 11.91% | `1.6385 ms`（`+0.0897 ms`） |
| `cross-class-lex` | 38,274 | 32,087 | 54.32% / 64.80% | 10,832 | **28.30% / 33.76%** | `1.6808 ms`（`+0.1320 ms`） |
| `same-class-damage-skill` | 41,463 | 34,879 | 13.72% / 16.31% | 2,179 | 5.26% / 6.25% | `1.5673 ms`（`+0.0185 ms`） |

- `cross-class-lex` 的改选中 **`playCard → useSkill` 占 `6,812 / 10,832`（`62.89%`）**，另有 `useSkill → useSkill` `1,288`、`playCard → playCard` `670`、`elementalTuning → useSkill` `669`、`playCard → elementalTuning` `466`、`switchActive → useSkill` `458`。即时伤害与费用无法衡量支援/装备/蓄势牌的后续收益，导致过早用技能替换铺场。
- `same-class-lex` 改选为 `useSkill → useSkill` `3,322`、`playCard → playCard` `1,007`；`same-class-damage-skill` 全部 `2,179` 次改选均为 `useSkill → useSkill`。

## Alternatives considered

- **仅因方向二竞争探针高达 `81.25%` 就直接修改生产 DSL 添加显式分组排序语法**：本次反事实对照证明“竞争机会多”绝不等于“统一即时指标重排能提升胜率”；先做零费用离线对照避免了在生产语法与提示词上投入负期望改动。
- **只看 `same-class-damage-skill` 的总体均值（`+1.56 pp`）或雷狼单卡组收益（`+7.94 pp`）就推广通用排序**：忽略雷合 **`-11.20 pp [-14.84, -7.29]`**（19 pp 级方向反转！）会导致对铺场/配合型卡组造成严重损伤。

## Consequences

- **方向二最终裁决（关闭通用 DSL 投入）**：
  - 纯公开即时指标重排**没有普遍提升证据**；宽范围 `cross-class-lex` **明确损伤胜率**（`-6.34 pp [-9.98, -2.26]`，净失 73 胜局）；
  - 最窄 `same-class-damage-skill` 风险较低（96 场胜转负 vs 跨类 208 场），但出现强卡组异质性反转（雷狼 **`+7.94 pp`** vs 雷合 **`-11.20 pp`**）；
  - **不建议修改生产 DSL 增加通用的即时指标分组排序语法**。至此 [2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 的全部五个方向均已获得完整的实证结论与明确取舍。
- **后续可选方向**：若日后仍希望做零费用细化研究，仅应针对雷狼等偏进攻型卡组的特定技能规则组局部验证，并保留雷合等配合型卡组的原有启发式顺序与新非 H 种子独立复验。
