# Agent Note: 雷狼 v4.0.0 分层起草、机制遥测与严格校验验证结果

Status: implemented —— 完成归档（Part 2 实测结果：`G1` 首次达成全树三项协同但胜率未超 `P0`；`strictPlanValidation` 成功拦下非法枚举但无前置提示导致 ME2 `0/4` 交付）

## Problem

在 `8c37d4d62` 接入三项 opt-in 能力（`g0` 分层多样性引导 `stratifiedDiversity`、领域无关机制遥测与路由保留压缩 `includeMechanismTelemetry`、算子内完整生产校验 `strictPlanValidation`）后，需要在预算上限 `¥10.00`、严格隔离封存池 H、保持既有默认行为不变的前提下，实测三项能力在真实 LLM 与 E3 配对评估下的表现。

## Decision

归档本轮实测读数并维持三项新开关为 **opt-in（默认 `false`）**；基于暴露出的两个明确缺陷推进零成本修复（无条件默认首发提取与严格模式前置枚举提示），暂不直接放开为默认管线。

- **V1（`g0` 分层引导）**：`4/4` 棵成功起草并产出 `4` 种不同的 `behavioralOpeningSignatureOf` 签名，其中 **`G1`（`#1405` 建议首发）首次在本批及历史记录中同时声明三项协同要素**（北斗首发分支 + 无天赋可用 `11042` `[global:11]` + 北斗 `Q` `14053` `[global:6]`，`1/4` vs 历史 `0/20`）。但 `4` 棵新树 E3 胜率均未超过 `P0`（`58.04%`），`G2` 最高 `52.68%`（`-5.36 pp [-16.67, 6.25]`），`G1` 为 `47.32%`（`-10.71 pp [-20.19, -0.86]`）。同时定位到实现缺陷：`v3-population-cycle.ts` 的 `previousOpeners` 仅提取 `opening.chooseActive[0]`（条件分支 `211041 → 1104`），不能代表无天赋时的默认首发。
- **V2（机制遥测与严格校验）**：前 `59` 条历史事件通过 `validateV3HistoryEvent`（`0` 处 V/H、私有推理或路径泄漏）；`includeMechanismTelemetry: true` 将 `P0–P3` 机制摘要完整注入 `historyForModel`，ME1 重复 `2` 明确识别出 `P2` 的 `82%@R2.8` 高频早爆发（归档 `g3` 与重复 `1` 均为 `0/4`），但未诊断出 `P0` 偏晚或双状态共存差异。`strictPlanValidation: true`（`me2Guardrails: false`）在 `2` 次 `insightMappingRaw` 重复中成功拦截非法 `intents[].kind`（`defend`、`finish`），但因提示词缺少前置枚举约束，最终交付 **`0/4`** 合法树，无法运行 V2 E3。

## Alternatives considered

- **仅凭 `G1` 达成 `1/4` 三项协同声明就将 `stratifiedDiversity` 改为默认开启**：本批 `4` 棵新树均未跑赢 `P0` 且无同期随机对照，同时 `previousOpeners` 提取存在将条件分支误作默认首发的缺陷，因此维持 opt-in 并先修提取逻辑。
- **因 `strictPlanValidation` 交付 `0/4` 就放弃算子内严格校验**：拦截记录证实它准确拦下了 `defend`、`finish` 等非法枚举（而非误杀合法树），问题在于提示词缺少允许枚举说明以及缺少按候选单独纠错，因此保留 opt-in 开关并补齐前置提示。

## 实验设计与预算

产出目录：`packages/gi-agent/output/v3-stratified-g0-and-telemetry-val-20261225/`（含 `preflight.json`、`runs.json`、`evaluation.json`、`summary.json`、`REPORT.md`；零追踪文件改动，未读取封存池 H，24 个原始 E3 种子依次通过 `seedPoolReservationErrors` 与查重）。

- **模型与环境**：`deepseek-flash`，仓库牌面，`v4.0.0`，总耗时 `65 分 38 秒`，`D:` 可用空间 `22.52 GiB → 22.51 GiB`。
- **费用台账（`BudgetLedger`）**：`36` 次请求（含 `2` 次重试），`34` 次有用量共 `1,797,343` token（输入 `1,230,747`，缓存 `1,082,624`，输出 `566,596`），另有 `2` 次流中断上界 `426,118` token。已结算 **`¥4.872322`** + 中断上界 `¥1.638668` = **总计 ≤ `¥6.510990 / ¥10.00`**（中断实际账单未知，不作实付计）。

| 阶段 | 派发 | 已知 token | 台账已结 ¥ | 含中断上界 ¥ |
| --- | ---: | ---: | ---: | ---: |
| V1 | 27 | 1,476,257 | 3.134887 | 4.773555 |
| V2 | 9 | 321,086 | 1.737435 | 1.737435 |

## 一、V1 分层引导与全树结构

通过真实 `run-plan-author.ts` 按 `v3AuthorCliArgs` 逐棵起草，`4/4` 份 `plan.json.prompt.txt` 均逐字包含对应的分层引导与此前机制摘要。按 Phase C 的 `structure` 口径统计：

| 树 | 建议首发 | `behavioralOpeningSignatureOf` | 北斗首发分支 | 无天赋可用重云战技 | 北斗爆发 |
| --- | --- | --- | --- | --- | --- |
| `G0` | `#1104` | `leads=1104\|cond=0\|sw=1104,1402,1405\|skc=1104,1402` | 无 | `global:40`、`open_route_c_quickswitch:12`、`open_route_d_meatroll:12`、`open_route_a_default:12` | 无 |
| `G1` | `#1405` | `leads=1104,1405\|cond=1\|sw=1104,1402,1405\|skc=1104,1405` | 有 | `global:11` | `global:6` |
| `G2` | `#1402` | `leads=1104,1402\|cond=1\|sw=1104,1402,1405\|skc=1402,1405` | 无 | 无 | 无 |
| `G3` | `#1405` | `leads=1104,1405\|cond=1\|sw=1104,1402,1405\|skc=1402,1405` | 有 | 无 | `beidou_ramp:12` |

`G1` 三项协同齐全，本批 `1/4`（对比历史 `0/20`，参见 [2026-12-25-me2-guardrails-v2-ab-results.md](./2026-12-25-me2-guardrails-v2-ab-results.md)）。

## 二、E3 配对胜率与实战协同

每棵 `112` 局（`train 48`、`pub-a 32`、`pub-b 32`，共 `672` 局，`4` worker，自 `1700400001` 起 `24/16/16` 个种子双座配对）。对照 `P0` 与 `C2` 重跑与 Phase C 逐局胜负及机制计数完全一致。`95% CI` 按 `24` 个原始种子聚类有放回抽样 `10,000` 次、按局数加权计算，未做多重比较校正。

| 树 | `planId` | 胜/112 | 胜率 | 对 `P0` Δ [95% CI] | 对 `C2` Δ [95% CI] |
| --- | --- | ---: | ---: | --- | --- |
| `P0` | `05b27af7f891` | 65 | 58.04% | 0.00 [0.00, 0.00] | 5.36 [-11.67, 21.67] |
| `C2` | `4f82245d4c07` | 59 | 52.68% | -5.36 [-21.67, 11.67] | 0.00 [0.00, 0.00] |
| `G0` | `58ace87c8eae` | 49 | 43.75% | -14.29 [-25.00, -2.68] | -8.93 [-21.43, 2.59] |
| `G1` | `24a743357191` | 53 | 47.32% | -10.71 [-20.19, -0.86] | -5.36 [-17.31, 6.03] |
| `G2` | `7baa537d50a9` | 59 | 52.68% | -5.36 [-16.67, 6.25] | 0.00 [-12.50, 11.29] |
| `G3` | `fe8c8ab5ac4b` | 57 | 50.89% | -7.14 [-18.75, 5.36] | -1.79 [-14.81, 11.67] |

| 树 | 领域回合/局 | 超导/局 | 斫雷率 | 平均回合 | 共存率 | 持牌首发 (重/雷/北) | 无牌首发 (重/雷/北) | 三项同局 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |
| `P0` | 3.05 | 1.86 | 31.25% | 5.81 | 16.96% | 57/0/0 | 0/55/0 | 0 |
| `C2` | 2.67 | 1.91 | 75.89% | 3.72 | 36.61% | 0/0/54 | 0/0/58 | 25 |
| `G0` | 2.96 | 1.17 | 26.79% | 6.19 | 5.36% | 44/0/0 | 68/0/0 | 0 |
| `G1` | 2.47 | 1.75 | 68.75% | 3.31 | 26.79% | 51/0/0 | 0/0/61 | 18 |
| `G2` | 3.39 | 1.79 | 41.96% | 5.67 | 25.89% | 48/6/0 | 0/58/0 | 0 |
| `G3` | 3.38 | 1.98 | 63.39% | 3.71 | 35.71% | 50/0/0 | 0/0/62 | 18 |

## 三、V2 机制遥测与 ME2 严格校验

Scenario 1 前 `59` 条事件修改前后均通过 `validateV3HistoryEvent`，无 V/H、私有推理或路径泄漏。经 `aggregateV3MechanismTelemetry` 与 `formatV3MechanismSummaryLine` 汇总 `P0–P3`（各 `112` 局）补入 `7`、`4`、`7`、`2` 条评估事件；`historyForModel` 开启 `includeMechanismTelemetry` 后四条摘要全部进入输入（含 `P0 31%@R5.3`、`P2 82%@R2.8`，共存率 `P0/P1/P2/P3 = 17%/4%/20%/6%`）。

| 洞察 | 明确判断我方斫雷偏晚 | 早期跨角色联动 | `P2` 高频且更早 | 双状态共存差异 |
| --- | --- | --- | --- | --- |
| 归档 `g3` | 否 | 否 | 否 | 否 |
| 重复 `1` | 否 | 否 | 否 | 否 |
| 重复 `2` | 否 | 否 | 是 | 否 |

两次 `insightMappingRaw`（父树 `P0`，各请求 `2` 棵，`strictPlanValidation=true`，`me2Guardrails=false`）合法交付 **`0/4`**（历史 Phase B 为 `8/20`），无候选可供 V2 E3 评估：

- **重复 `1`**（实发 `2` 次）：严格校验拦下第 `1` 棵未知意图 `defend`，反馈 `1` 次后返回 `invalid-json`。
- **重复 `2`**（实发 `5` 次）：依次出现第 `2` 棵 `finish`、两份公开说明不足 `200` 词、第 `1` 棵 `finish`、说明再次过短、第 `2` 棵 `finish`，反馈 `4` 次后 `static-check-failed`。
- 两组均未触发 `unknown field` 或 `predictions.keyThreats` 报错；说明长度属既有检查，不归因于严格校验。

## 后续约束与待修项

- 在 `v3-population-cycle.ts` 新增导出 `defaultOpenerCharacterIdOf`，跳过带 `when` 条件的 `chooseActive[0]`，提取无条件默认首发以修正 `previousOpeners` 统计。
- 在 `v3-population-operators.ts` 新增 opt-in `V3_OPERATOR_STRICT_SCHEMA_HINT`，仅在 `strictPlanValidation === true` 时追加到 `crossover` 与 `insightMapping` 提示词中，明确 `intents[].kind`、`predictions.keyThreats` 与 `fallback.policy` 合法枚举。
- 后续若需进一步验证严格模式下的 ME2 交付率与 E3 胜率，应在上述两处修复后以未用于诊断的数据独立核验；本轮同组 E3 已参与历史构造，不作为独立泛化证据。
