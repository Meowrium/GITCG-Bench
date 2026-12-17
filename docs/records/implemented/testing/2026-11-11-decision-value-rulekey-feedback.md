# Agent Note: D 层 blocking 反馈的 ruleKey 覆盖（方案 C）与 rulekey-v1 实验

Status: implemented — rulekey-v1 下 d4 两格与 ds-d7 合法封出，qw-d7 未封出；主比较六项可算、qw-d7 两项 missing，方案 C 的封出收益不写成胜率提升

## Problem

上一轮（attempt 4）D 层已经能在真实运行里按 `condition-excludes-witness` 关闭阻断，但 qw-d4 仍以 10 轮 `turn_cap_draft` 收尾。剩余失败不在关闭机制：turn 6 与 turn 8 各有 28 条 blocking 候选（`general:global:25` 25 条 + `general:global:22` 3 条），按“同 ruleKey 实例数降序”只发出 8 条，两轮 8/8 全落在 `global:25`，`global:22` 直到删掉 25 之后的 turn 10 才第一次进入反馈，此时已无轮次可改。

问题因此定位为**反馈投送**：8 条上限 + 同键实例数排序让一条多实例规则占满名额。要修的是“模型这一轮看到哪些 ruleKey”，不是关闭语义、final 验收、模型、seed、证据或轮次。

## Decision

按预注册实施方案 C（ruleKey 公平覆盖），并在同一 rulekey-v1 协议下重跑 d4 与 d7 treatment。

选择规则（纯函数，位于 `adoptionFeedbackOf` 内部）：保持原有候选资格、关闭判定与总排序不变；按原 readout 类别顺序逐块分配（`generatedButUnusedDice` 先于 `unconsumedBuff`，不跨 readout 重排）；块内第一轮为每个 ruleKey 取原排序第一条作代表，第二轮按该块原实例顺序补满 8 条并按 `instanceId` 去重；超过 8 个 ruleKey 时取前 8 组代表，其余写入 `omittedRuleKeys`，不声称全覆盖。`counts` 只增 `distinctRuleKeys` / `representedRuleKeys` / `omittedRuleKeys`，不增加 advisory 文本、不改变 problems 总数。

实验边界：d4 与 d7 各两个 treatment 单元，各 ≤10 轮、同模型、同 seed、同 E1 证据；新增受测调用硬上限 40（d4 13、d7 18），不补轮次、不换模型、不开 H1/E/ISMCTS，salvage 不计封出，不跨协议版本池化。

结果与独立重算（脚本只读原始 harness / transcript / 台账 / plan / perGame，不转录执行侧摘要）：

- **封出**：ds-d4 5 轮、qw-d4 8 轮、ds-d7 8 轮合法封出；qw-d7 10 轮 `turn_cap_draft`、`artifactQuality.status=turncap-salvage`、无 `portfolio.r1.json`，不封出。阶段 A（d4）2/2，阶段 B（d7）1/2，合法 treatment 3/4。attempt-4 同格观察：qw-d4 从未封出变为封出，ds-d4 7 轮变 5 轮仍封出；attempt-4 的 d7 现场是 attempt-2 继承，不作前后比较。
- **投送**：qw-d4 的 `global:22` 在 rulekey-v1 的 turn 3 与 turn 6 都是第 2 条（候选 28/21，8 条 = 7×25 + 1×22）；attempt-4 的同一棵树用方案 C 重算也得到同样位置，证明旧选择的 8/8 饥饿是选择规则造成。ds-d4 的 `global:18` 在 turn 3 第 2 条；ds-d7 turn 4 投送 4 个 ruleKey、turn 6 投送 2 个；qw-d7 turn 8 投送 2 个，turn 10 被 coverage 闸提前拒绝、未进入 D 层。
- **关闭分因**：D 层实际执行的 `condition-excludes-witness` 关闭为 ds-d4 22 次、qw-d4 10 次、ds-d7 32 次（按实例去重 22/10/24）。qw-d7 turn 10 的 11 条是“未进入 D 层的反事实”，不算已发生关闭。执行侧 R5/R6 的 41/17/55/11 是 occurrence 口径，会把紧随被拒 final 的 patch 轮重复计入同一批关闭；按 `instanceId` 去重后与重算一致。
- **预算**：台账 49 行；d4 新增 13、d7 新增 18、团队本轮 31（≤40）；累计 326 → 339 → 357（≤366）；四条 reflect 记录的 args sha256 与授权逐字一致。prior 326 的外部链可核到 `FINAL-PROTOCOL-CLOSURE-VERIFICATION` 的 309 + attempt-4 台账 17；309 自身的 live/superseded 分解不在台账里（author/compose 行不记逐次调用数）。
- **评估**：三格各 40 局（20 seed × 2 座次，seat-pair 完整、20 簇、零 LLM）。T-vs-C / T-vs-R0 六项全部可算：ds-d4 +20 / 0、qw-d4 0 / +15、ds-d7 −10 / −40（等价 ΔWR pp，95% 簇 CI 与 MDE80 见报告）。只有 ds-d7 的 T-vs-R0 为 reject；其余五项 inconclusive。qw-d7 的 T-vs-C 与 T-vs-R0 都 missing（treatment 未封出、control 批缺失，r0 存在但不替代）。
- **归因**：逐对加性分解 residual 为 0：ds-d7 的 T-vs-R0 −40pp = T-vs-C −10pp + C-vs-R0 −30pp；ds-d4 的 T-vs-R0 0 = T-vs-C +20 + C-vs-R0 −20（C-vs-R0 为 reject）；qw-d4 的 +15 同样来自 control 相对 r0。**不得把 ds-d7 的 −40pp reject 直接写成方案 C 的新增伤害**。
- **过程读数**：三格 process-readouts 重新生成与归档逐字节一致；R7 报告把 ΔWR（×2 尺度）与簇 CI/MDE80（0.5 记分尺度）并列，重算报告拆成两张同尺度表并注明判定只按簇 CI；四态分母、turn-only（214/224/214 与 switchCombo 62/97/25 独立分组）、gross damage 数值齐全均通过。generatedButUnusedDice 的 notObserved 率为 0 / 0 / 4.96%，sequenceOutcome 为 0.47 / 2.23 / 6.07%；routeOpportunity 的 undecidable 占比 97.2 / 93.9 / 96.6%，可比点不足，不建议据此开 E。
- **边界**：control / r0 是本轮之前冻结的批（同 seed、同座次、同对手），treatment 是 rulekey-v1 新跑；T-vs-C 的配对完整，但 control 侧不是本轮重跑。attempt-4 与 rulekey-v1 不池化。H1 `eligible=false` 且未重读，E / ISMCTS 未运行。

## Alternatives considered

- **只把 8 条上限调大或改 final 调度**：不采用。名额不是根因，且改变 final 验收会换实验；扩名额也会把“哪条规则被看到”交给实例数。
- **按 ruleKey 全局分组、不分 readout**：不采用。会让 `unconsumedBuff` 代表排到 `generatedButUnusedDice` 非代表之前，造成跨 readout 重排，违反既有读数优先级。
- **按实例轮转/随机化投送**：不采用。结果不可复现，也无法用归档机械验收。
- **用 `C-vs-R0`、salvage 树或历史 batch 替代 missing 的主比较**：不采用。缺失保持 missing，不补值、不补簇。
- **把 ds-d7 的 T-vs-R0 reject 直接归因给方案 C**：不采用。逐对分解显示 −40pp 里 −30pp 来自 control 相对 r0。
- **把执行侧 55 条 condition 关闭当唯一实例数**：不采用。那是 final 轮 + 紧随 patch 轮的重复 occurrence；按实例去重是 24。

## Consequences

- 方案 C 在归档与真实运行两层都消除了 qw-d4 的单规则饥饿：`global:22` 在 turn 3/6 被投送。封出基线按同格显式对照：attempt-4 的 d4 为 **1/2**（ds-d4 7 轮 final 已封出、qw-d4 未封出）→ attempt-5（rulekey-v1）的 d4 为 **2/2**（ds-d4 7→5 轮仍封出、qw-d4 未封出→封出）；d7 本轮 **1/2**，attempt-4 的 d7 现场是 attempt-2 继承，不作前后比较；合法 treatment **1/4→3/4**。ds-d4 的封出不是方案 C 的新增收益：它在上一轮 `condition-excludes-witness` 关闭后已经封出，本轮只是轮次从 7 降到 5。
- **证据注记（disposition）**：`VERIFICATION-T3.json` 是 t3 时点的独立验证报告，且已被 D4 readiness 绑定哈希（`75da65c0…`），不重写。其中 F1（CONTRACT-REPLAY §7–§10 残留提案文本）与 F4（`omittedRuleKeys` 顺序措辞）是 t3 时点发现，已由 t5 修复并经 22/22 复跑确认；F2 的「当前 d3209786…」指 t3 时点的生产哈希，最终生产为 `894b23d2…`（与 t3 版仅注释/模板措辞差异）。读该报告时按此 disposition 解释，不把 F1/F4 当仍开放项。
- 封出改善与最终表现分开：主比较六项可算但五项 inconclusive，唯一 reject（ds-d7 T-vs-R0）由 control 基线主导；本轮不写“方案 C 提升胜率”。
- qw-d7 未封出，T-vs-C / T-vs-R0 保持 missing；不补轮次、不换模型、不用 salvage。
- 过程读数支持“路线可比点不足，暂不建议开 E”；H1 保持关闭。
- 分辨力受 20 簇 / 40 局限制，MDE80 大于观测效应；若后续要提高分辨力，需要新的预注册与更多簇，不能在本轮追加。

机器可读报告与重算脚本：[EXPERIMENT-REPORT.json](../../../../packages/gi-agent/output/decision-value-rulekey-feedback/EXPERIMENT-REPORT.json)、[EXPERIMENT-REPORT.md](../../../../packages/gi-agent/output/decision-value-rulekey-feedback/EXPERIMENT-REPORT.md)、[recompute-experiment.ts](../../../../packages/gi-agent/output/decision-value-rulekey-feedback/recompute-experiment.ts)。合同与归档证据见 [CONTRACT-REPLAY.md](../../../../packages/gi-agent/output/decision-value-rulekey-feedback/CONTRACT-REPLAY.md)，独立验证见 [VERIFICATION-T3.md](../../../../packages/gi-agent/output/decision-value-rulekey-feedback/VERIFICATION-T3.md)，上一轮的关闭实验见 [2026-11-11-decision-value-condition-closure-smoke.md](./2026-11-11-decision-value-condition-closure-smoke.md)。
