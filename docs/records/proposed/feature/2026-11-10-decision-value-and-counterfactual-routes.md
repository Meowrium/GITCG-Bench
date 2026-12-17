# Agent Note: 决策收益评估与多步反事实改进方案

Status: proposed —— 已完成 V4.0 r4 只读分析与候选方案整理；未修改运行时代码、提示词或实验配置，待评审后决定是否实施

> 日期：2026-11-10 · 范围：`packages/gi-agent/src/runtime/plan-oneshot/`、`packages/gi-agent/scripts/ops/`、`output/tournament-v40-flash-r4-20261105`
> 关联提案：[回合末零收益打出检测](2026-10-20-late-play-zero-value-detection.md) · [路线 A 既有结论](../../archived/feature/2026-09-30-route-a-gated-search.md) · [机制矩阵核查](../testing/2026-11-09-harness-mechanism-matrix-audit.md) · [V4.0 锦标赛记录](../testing/2026-10-23-v40-5model-cross-deck-tournament.md)

## Problem

V4.0 r4 的计划能表达主动换人和后续技能，但生成、执行与反思都没有持续比较候选动作或候选路线的实际总收益。当前读数主要回答“规则是否匹配、是否减少未覆盖决策、是否减少剩余骰子”，不能回答“动作的收益是否兑现”以及“另一条路线是否更好”。这使三个表面不同的问题共享同一原因：尾盘出牌没有后续收益、主动换人规则难以参与选择、路线改写依赖纸面数值与文字论证。

本文把问题证据与候选改进集中记录，供后续评审选择范围。除明确标为“当前实现”的事实外，所有指标字段、执行流程和验收设计都是提案，不表示已经实现。

## 证据范围与结论边界

本轮只读检查了冻结计划、实际反思提示与输出、对局 trace、生成/执行/反思代码及配置，没有重跑对局。主样本为 `output/tournament-v40-flash-r4-20261105`：五个模型、八副卡组、r0–r4；r4 冻结清单记录 40 个 portfolio、1,880 个环内战斗批和 7,520 局，环路外 H 测量记录 4,460 格和 62,440 局。胜负统计的适用范围以 [最终分析报告](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/final-analysis-20261109/FINAL-REPORT.md) 为准，本文不据此比较模型强度。

静态扫描覆盖 360 份 r4 General/Single 计划：全部为 GamePlanV1，主 `rules[]` 中有 599 条 `switchActive`，其中 590 条使用数字角色 defId，9 条未指定目标。扫描未展开 phases、V2 intents 或脚本。这个计数用于证明“当前格式允许主动换人”，不用于估计实际执行质量。

另有一组目的性小样本：五个模型各取 2 个 sameGeneration cell，共 10 cell、140 局、280 个双侧 trace、1,994 个可识别结束的回合。该样本用于定位实例，不是随机抽样，不能外推为全批发生率，也不能用于跨模型排名。全文未给出“全批零收益料理率”或“全批被动切人率”，因为当前归档未提供完成这一判定所需的统一读数。

## 已确认的问题

### 尾盘消费把减少剩骰误当成增加收益

当前提示把未覆盖决策导致的结束回合及其剩余骰子描述为损失，并要求显式覆盖回合尾部，但没有同时要求证明后续收益。实际 r4 prompt 可见 [reflect.prompt.txt:90-107](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0/4/reflect.prompt.txt)；反思提示还把“多次匹配且没有 thenMiss”直接视作健康规则，见同文件第 287-298 行。

GLM 的冻结计划在 priority 42 写了“有手牌就打出”的尾盘规则，理由明确是减少 declareEnd 和剩骰：[general.r4.json:1148-1166](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/portfolios/glm-5.3-flash/v4.0/0/plans/general.r4.json)。在一局第一回合，该规则从 9 个合法候选中选择仙跳墙，目标角色只有 1/2 能量，之后没有技能兑现增伤；`fallbackUsed=false`，且执行器记录的 `scoreBreakdown.score=0`：[plan_trace.json:739-837](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/measure/r4/sameGeneration/glm-5.3-flash__d0__vs__glm-5.3-flash__d1/game-0004/plan_trace.json)。这证明动作来自计划规则，不是无候选时由执行器强制选择；同时也证明现有 trace 能记录零分动作，却不能阻止它。

DeepSeek 的冻结计划也明确把“1–2 骰时吃土豆饼”描述为优于保守结束：[general.r4.json:742-769](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0/4/plans/general.r4.json)。其反思以“删除后会回到保守结束”为理由保留规则，没有检查治疗或后续窗口是否兑现：[reflect.reflection.json:184-196](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0/4/reflect.reflection.json)。另一局中，计划先吃土豆饼，再用磐岩盟契生成两骰，下一拍立即结束，两个新骰未使用：[同局 seq12](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/battles/deepseek-flash@r4__vs__qwen3.8-flash@r4/v4.0/4-vs-0/game-0003/plan_trace.json)、[同局 seq13](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/battles/deepseek-flash@r4__vs__qwen3.8-flash@r4/v4.0/4-vs-0/game-0003/plan_trace.json)、[同局 seq14](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/battles/deepseek-flash@r4__vs__qwen3.8-flash@r4/v4.0/4-vs-0/game-0003/plan_trace.json)。

目的性小样本中，812/1,994 个回合的最后一拍是 playCard，其中 181 次属于带 scoreWeights 的尾盘规则。这个计数只说明“尾盘消费不是孤例”，不证明这 181 次都没有收益，也不把 score=0 自动等同于零收益：当前 `declared_value` 只是计划声明的权重，不包含完整的场面价值。

### 主动切换可表达，但选择与反思缺少组合收益比较

冻结树已经包含“对手有雷附着时主动换入纳西妲，再用草技能触发激化”的规则：[single.7.r4.json:177-229](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0/4/plans/single.7.r4.json)。实际对局也连续执行了换人和后续战技：[plan_trace.json:1555-1572](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/battles/deepseek-flash@r4__vs__qwen3.8-flash@r4/v4.0/4-vs-7/game-0001/plan_trace.json)、[同文件:1684-1705](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/battles/deepseek-flash@r4__vs__qwen3.8-flash@r4/v4.0/4-vs-7/game-0001/plan_trace.json)。因此，“决策树形式本身无法表达主动换人组合”被实例否定。V2 还已有 `rotate → kill` 的脚本生成与测试：[script-skeleton.test.ts:262-276](../../../../packages/gi-agent/src/runtime/plan-oneshot/script-skeleton.test.ts)。

执行侧的问题在于选择范围：每个决策点重建规则链，Single 层整体先于 General 层，层内按 priority 找第一条可执行规则；只有同一规则的多个候选才用本拍 preview 等特征排序，见 [plan-player-io.ts:1381-1516](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts) 与 [action-match.ts:672-707](../../../../packages/gi-agent/src/runtime/plan-oneshot/action-match.ts)。这不会比较“当前角色直接技能”与“换人后再技能”的整段收益，也不会统一计算切换所消耗的行动权。

反思侧则主要提供未覆盖决策、对手斩杀威胁、规则匹配与 thenMiss：[reflect.prompt.txt:287-300](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0/4/reflect.prompt.txt)。没有“已有附着时未换人”的机会成本、换人后技能未兑现、核心角色尚未低血但继续站场会亏损等证据。低血防守有明确报警，主动反应切换没有同等级信号，迭代自然更容易学习前者。

### 路线选择只有纸面论证，没有引擎收益比较

本批实际是 candidates=1、无 alternates 文件、40 个 `routeSwitches=0`，也没有实际的 `# Alternative routes` 正文段或 `# Route audit evidence` 段。多候选评审和换轴机制存在，但没有在本批触发；不能把候选评审提示中的行为当成本批实际过程。

本批真实发生的是局部 `revise` / `revise_opening`。例如 DeepSeek deck 3 的开局改写理由是“Bennett: 10 HP, cheapest burst (2 energy), pyro fuel for the resonance cards”，[reflect.transcript.jsonl:1](../../../../packages/gi-agent/output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0/3/reflect.transcript.jsonl)。这是 HP、能量和元素的静态比较，不含反应后总收益或后续动作价值。

现有多候选评审机制也只要求 “based only on anchor-layer argument”，[candidates-review.md:5-14](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/candidates-review.md)，实际选择由一次 LLM 调用决定：[run-plan-author.ts:1197-1246](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts)。静态卡面表明确不计算反应加成：[card-face-table.ts:26-43](../../../../packages/gi-agent/src/runtime/plan-oneshot/card-face-table.ts)。

现有局部工具不能直接替代多步估值：`cf-probe` 明确不做多步推演，[cf-probe.ts:17-27](../../../../packages/gi-agent/src/runtime/plan-oneshot/cf-probe.ts)；`microsearch` 只做 1-ply 可行性与触发判断、不估值，[microsearch.ts:17-38](../../../../packages/gi-agent/src/runtime/plan-oneshot/microsearch.ts)；`spend-planner` 主要按本拍有效伤害和斩杀价值分配资源，[spend-planner.ts:17-39](../../../../packages/gi-agent/src/runtime/plan-oneshot/spend-planner.ts)。

### 已有提醒没有进入 portfolio 的采纳判定

`# Late-play evidence` 在 `portfolio !== null` 时被明确跳过：[run-plan-reflect.ts:2019-2043](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-reflect.ts)。本批全部使用 portfolio，40 个 r4 reflect prompt 因而没有该证据段。即使启用该段，其 `latePlayRate` 仍标为不可计算，`W_em=0` 也只是可归档效果的下界，不能直接宣称“没有收益”。

`play-timing` 只检查事件牌规则是否包含时机字段，并明确写着 advisory、从不阻断：[fields-lint.ts:3192-3226](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts)。它不能证明增益会兑现，也不能处理“有治疗或牌面效果，但当回合没有使用窗口”的情况。

r4 的 1,880 个环内 battle 配置和 4,460 个 H 配置均未设置 spendGate/searchGate。spend-gate 默认只接管“树选择 declareEnd 或 elementalTuning、但另有正值动作”的窄集合：[spend-gate.ts:154-176](../../../../packages/gi-agent/src/runtime/plan-oneshot/spend-gate.ts)。它不会否决模型主动选中的零分料理。当前归档因此可以证明坏规则被执行，却不能提供全批统一的零收益过程率。

## 候选改进方案

### A. 先建立收益兑现读数，再决定执行侧干预

**建议优先评审。** 先把“动作发生了”与“收益兑现了”分开记录，并用确定性实例验证读数，不先改执行策略。每项读数保留 `observed / not_observed / undecidable`，不得把无法判定记成零。

| 候选读数 | 判定对象 | 不能误报的情形 |
|---|---|---|
| `generatedButUnusedDice` | 本拍生成骰子，随后本回合结束且未使用 | 骰子被持续物保存或按规则结转 |
| `unconsumedBuff` | 增伤料理或状态产生后，本回合没有符合条件的消费动作 | 增益可跨回合并确实在后续回合消费 |
| `unconsumedDefense` | 治疗/减伤后没有承伤窗口 | 保护核心、改变斩杀线、抢行动权或持续防守；这类必须允许人工复核，不能仅凭“没挨打”判错 |
| `sequenceOutcome` | 一条动作序列的总伤、反应伤、附着/召唤后续收益、治疗、充能、剩余资源与行动权成本 | 不把单一基础伤害当作全部价值 |
| `routeOpportunity` | 同一历史状态下，实际路线与候选路线的结果差 | 不用完整对局胜负代替单点机会成本，也不把纸面最高伤害当作最优 |

实现上先复用 trace、state log 和现有 `late-play.ts` 的只读分析方式，增加 portfolio 的层归属，而不是直接跳过。对 1,880 个 r4 battle 配置未开启效果归档通道的事实要单列覆盖率；无法归属增益来源的样本标 `undecidable`。第一轮交付应是逐实例清单和分母报告，不是新的执行开关。

### B. 用同状态多步反事实比较候选路线

**在 A 的实例和字段可复核后评审。** 从实际决策点复制公开状态，保持相同种子与对手信息条件，至少比较：

1. 当前角色直接技能；
2. `switchActive → 目标角色技能 → 元素反应 → 后续可行动作`；
3. 当前拍结束与保留手牌/资源的路线；
4. 模型声明的其他候选路线。

输出应包含完整动作序列、总收益分项、剩余资源、是否消耗行动权以及信息可见性。它既可用于反思证据，也可用于离线验收。候选由 LLM 提出，结果由引擎计算，避免让模型仅凭纸面数值决定路线。

`cf-simulate.ts` 可提供单步状态分叉的基础，但多步续打、行动权处理、随机分支与估值需要新增明确实现，不能把它或 `microsearch` 改名为“路线估值”后直接交付。未知对手信息必须按执行时可见信息处理，不能用赛后完整日志向实时决策泄漏。

### C. 把机会成本与组合断裂加入反思证据

**与 A/B 共用同一计算结果。** portfolio 反思除 fallback 和防守威胁外，增加三类证据：

- 对手已有附着且换入后反应收益更高，但当前角色直接行动；
- 切换已执行，但后续技能因骰色、能量、层间优先级或规则遮蔽而未兑现；
- 增益、产骰或治疗之后没有消费窗口，且不属于合法例外。

证据必须指向具体规则层、priority 和动作序列，让模型可以修改规则顺序或条件，而不是只得到“决策不好”的文本评价。删除“多次匹配即健康”的单向判断，改为同时展示兑现率、不可判定比例和替代路线差。

### D. 先改验收，不急于增加运行时接管

**建议与 A 一起评审，不默认启用硬改写。** 先把确定性浪费和组合断裂纳入 draft/final 反馈；对已经能机械证明的实例阻止采纳，对不可判定项保持 advisory。当前 `play-timing` 不能单独升级为阻断条件，因为它只检查时机字段是否存在，不能证明收益。

验收使用同种子、同对手的配对比较，分别报告：

- 已证明的浪费实例数与比例；
- 切换后技能兑现率；
- 候选路线的过程收益差；
- 胜率、回合数与覆盖率，作为并列结果而不是替代判据；
- 无法判定的分母与原因。

旧计划不得因为新字段缺失而被判为“零浪费”。新增检测只在新产物或明确重算的归档上生效。

### E. 最后决定是否引入执行期多步选择

**在离线反事实估值证明可区分后再评审。** 若离线读数稳定，可把 B 的候选比较用于少量高价值决策点，优先处理“已有附着且有明确反应组合”与“即将结束但收益未兑现”的场景。保留计划归因：接管时同时记录树原选择、候选序列、估值分项和最终选择。

路线 A 的既有 ISMCTS 不能直接作为默认实现。既有记录显示，在当前叶值与预算下搜索曾产生负收益，修复后与纯树无差别，因此暂停：[路线 A 结论](../../archived/feature/2026-09-30-route-a-gated-search.md)。重新启用前必须先证明候选价值分布能区分路线，并重新做单变量对照，而不是仅增加搜索预算。

### F. 表达与提示层只做必要修补

当前 V1 已能写出主动切换与后续技能，不建议先整体替换为 V2。V2 `intent.script` 可用于需要固定步骤、checkpoint 和失败策略的组合，但它不会自动产生收益判断。

可另行修正的已知问题：

- `script-compile.ts` 目前只机械编译 playCard/useSkill，会跳过 switch 步：[script-compile.ts:215-246](../../../../packages/gi-agent/src/runtime/plan-oneshot/script-compile.ts)；
- patch 示例中的 `switchActive.target: "opponent.active"` 不可执行，数字 target 才能匹配：[action-match.ts:468-478](../../../../packages/gi-agent/src/runtime/plan-oneshot/action-match.ts)；
- 未指定 switch 目标时，主要按引擎候选序选择，不能靠 reason 指定最优角色；`values` 的 `defId:<换入角色>` 是现有的有限加权入口；
- `roles.switchTriggers` 只是静态声明，不进入 PlanPlayerIO 选择，不能把它当成主动切换已经发生。

这些修补不能替代 A–E 的收益评估工作。

## 推荐评审顺序

1. 先审定“合法尾盘投资”和“收益未兑现”的判定边界，实现 A 的只读实例报告。
2. 用少量已确认局面验证 B 的多步反事实，检查总收益分项是否足以区分路线。
3. 将同一结果注入 portfolio 反思并接入 C/D 的采纳反馈，跑配对对照。
4. 只有离线估值证明稳定且覆盖率足够，才评审 E 的执行期接管；F 可独立安排，不作为前置。

## Alternatives considered

- **只增加提示词或反思轮次：不推荐。** 本批提示已包含主动切换和尾盘纪律，但缺少收益证据；增加轮次不会产生新的引擎真值，还可能继续强化“少剩骰、少 fallback、规则多匹配”的替代目标。
- **直接弃用 V1、全部改 V2：不推荐。** V1 已有主动切换与后续技能的实战实例，主要问题在选择与估值。V2 可服务固定组合，但不解决收益比较。
- **直接启用旧 search-gate：不推荐。** 既有负结果要求先解决叶值区分度，不能把搜索调用本身当成改进。
- **禁止所有尾盘料理、装备或产骰：不采纳。** 持续投资、保护核心和抢行动权都可能合理；应判断收益窗口与机会成本，而不是按动作类别或剩余骰数统一禁止。
- **只用胜率验收：不推荐。** 小样本胜率难以定位具体失误，也无法解释组合为何未兑现。过程读数与胜率应并列，且各自保留分母和不可判定状态。
- **立即全面启用运行时硬接管：暂不采纳。** 先验证反事实估值与误报边界，避免把合理防守、持续投资和保留手牌机械改写为伤害动作。

## Consequences

本提案不授权任何实现，也不改变既有实验数据与结论。若后续采纳，应把实际实施范围、字段定义、配置默认值、验证结果及未覆盖场景分别写回 [late-play 提案](2026-10-20-late-play-zero-value-detection.md)、[oracle-free harness 指标](../../../../packages/gi-agent/docs/oracle-free-harness-metrics.md) 与新的实施记录；不要把本提案中的候选字段或流程描述成现行行为。

当前证据支持“harness 的目标、证据和采纳设计需要优先修正”，不支持“模型能力是唯一原因”或“决策树形式必然无法组合”。模型写出的错误规则是直接动作来源；harness 对这些规则的奖励、证据缺失和采纳放行，是问题跨代保留的制度性原因。
