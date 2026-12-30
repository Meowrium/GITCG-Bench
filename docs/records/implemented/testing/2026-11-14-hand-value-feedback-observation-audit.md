# Agent Note: handValue 反馈观测与价值模型审计

Status: implemented —— 只读审计与统计复核已完成；运行时排序未发现错误，反馈输入、价值标签与采纳规则存在明确缺陷

## Problem

本文面向维护者，评估 handValue 实验中离线模型的作用、环外分析器的输入，以及分析反馈对后续决策的实际影响。环外分析器指不参与逐拍决策、只在实验结束后读取记录并生成数值或修订建议的模型与脚本。

审计覆盖主检出中较新的相关记录，以及 worktree 中的三批主要实验。主检出的部分文件是 worktree 产物的副本，不能作为独立重复实验；其中 r0 与父实验的 640 个 trace/log 文件逐字节相同。

## Decision

审计结论是：**已确认缺陷使当前比较失效，模型能力贡献尚未估计。** 已确认的缺陷集中在观测特征、价值标签和采纳规则三类；由于不存在同一基础计划下的模型对照，既不能把效果不佳归因于在线 LLM 能力，也不能把其中任何一类称为「首要原因」。对局时没有在线 LLM；实际受测对象是 GamePlanV1 规则树与 handValue 固定公式。LLM 只负责离线填写数值、提出候选路线和修订计划。

后续实验应先修正候选集合与反馈输入，再停止使用当前标量效用模型的自动采纳结果，最后用相同基础计划比较不同离线模型。直接更换更强模型或增加对局数量，不能解决已经确认的输入与标签问题。

### 审计范围与执行身份

三批实验使用了不同代码版本，读数不能跨版本合并解释。本文对代码行为的描述均指表中所列的审计版本；后续修复会改变对应行为，复现时必须按版本引用，不能用修复后的代码倒推本文读数。

| 实验 | 执行版本 | 受测对象 | 主要结果 |
|---|---|---|---|
| hand-value-20261112 | d6fa36073 | ds-d4 与 qw-d4 两棵 GamePlanV1 | 320 局 full 批；四格配对胜负区间均包含 0；pending 门槛只有 4 个点 |
| hand-value-iterations-20261112 | 8d46c2ed3 | 同一批计划的 r0、r1、r2 | 三轮共 960 局；r1 到 r2 的 5616 个决策点没有行为变化 |
| offline-bounded-lookahead-20261114 | 9e6c3c62a | ds-d4 r2 与离线修订计划 | fresh holdout 为 2 胜、2 负、16 对结果相同（该批 seeds 已被 `paired-confirmatory.incomplete-1.json` 消费，见下文证据等级） |

初始实验的胜负与 pending 覆盖见 EXPERIMENT-REPORT.md（`hand-value-20261112` 产物，第 29–57 行）。迭代行为比较见 SUMMARY.md（`hand-value-iterations-20261112` 产物，第 36–56 行）。最新 fresh holdout 见 REPORT.md（`offline-bounded-lookahead-20261114` 产物，第 189–201 行）。

运行时由 PlanPlayerIO 执行规则树。离线标注只能修改计划顶层 handValue 与派生 planId，不能在对局过程中请求模型。因而本文中的“模型问题”特指离线作者、路线提议者与计划修订者的任务设置及可复现性。

### 特征实际作用范围

七项声明分项中，active 与 defense 在本批实验中没有实际作用，其他多项也很少改变选择。

对 r0 的 292 个 handValue 点（其中 3 个非调和 pending 点，实际调和动作点 289）与 1247 个候选（ds 120 点 / 478 候选，qw 172 点 / 769 候选）的复核结果如下；r2 是另一批读数（价值点 292 / 1245 候选，全部点 293 / 1248 候选），不得与 r0 混用：

- activeRef 与 threatRef 全部为 false，因此 active 与 defense 的非零触发次数均为 0。
- Qwen 的 41 个多选点所选牌都属于最低 base 并列集合（41/41），其余分项没有一次改变选择；若严格按 base 升序取首个则为 37/41，4 个争议点的非 base 分项全为 0、keep 完全并列，属平局破译而非分项作用。
- DeepSeek 的 59 个多选点中，50 个可以只按 base 排序复现（「所选牌属于最低 base 并列集合」与「严格首序」两种口径均为 50）。
- 各实验格 44.6%–76.2% 的调和点在过滤后只剩一个可弃对象（r1/r2 四格为 44.6%、53.8%、76.1%、76.2%，r0 为 46.4%、50.0%、76.1%、76.2%）；上限口径相同，下限低于原文「约 50%」。
- pending 每轮只有 4/320 点；dev 反馈只有 1 个 sort_only，没有 cancel 或 proceed 样本。

active 不可达与当前实现一致：当前为真的 playCard 引用同时进入硬保护集合（`playCardDefIds` 汇入 `protectedDefIds`，命中即跳过候选评分），见 [plan-player-io.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts) 的引用收集段与 `hand-value.ts`（仅存于已归档实验分支） 的硬保护段。

这些结果说明，当前实验没有充分测量离线模型填写多数分项的能力。更换模型之前，必须先扩大真实可选集合并检查每项特征的触发率。

### 候选集合与特征含义

反馈中的候选集合与运行时真实可选集合不一致，planRef 还把换牌阶段声明为 toss 的卡牌计为正向引用。

静态禁弃比例必须连同轮次、案例集合与分母一起引用：DeepSeek 的 53.4188%（r0 价值点 250/468）可复现，三轮价值点合计为 762/1420 = 53.6620%，因此「三轮记录 53.4%」是错位表述；Qwen 的三轮候选槽为 1665/2307 = 72.1717%，68.4% 在任何已试口径下都不可复现，已不再作为有效读数。r2 中，最低 keep 落在实际不可弃牌上的点为 ds 41/55、qw 72/88（「全部并列最低均被禁弃」口径）；按首个 argmin 与任意 argmin 口径 qw 均为 88/88（20 个平局点），87/88 不可复现。运行时最终选择经过静态过滤后基本正确，因此这是反馈输入失真，不是同一程度的运行时错选。

collectPlanReferencedCardDefIds 同时收集 mulligan.keep 与 mulligan.toss，见 [plan-player-io.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts) 中的同名函数。结果是明确声明应换掉的卡牌仍能获得 future 加分。DeepSeek 后续只能在单卡覆盖中手写 future=0 修正，反馈示例（`hand-value-iterations-20261112` `feedback/r2/deepseek-flash.md` 第 28–33 行）。

在审计版本 9e6c3c62a 上，最新路线 prompt 还存在另一处输入降级：我方骰面被序列化为原始整数，动作费用只包含总数，没有元素构成，见 `public-state.ts`（仅存于已归档实验分支 `offline-lookahead/lib/`） 的 `dice` 字段与 `prompts.ts`（仅存于已归档实验分支 `offline-lookahead/lib/`，第 135 行） 的 legal action 渲染（该行只打印 `cost=` 总数；此前引用的 L80-90 是 `renderSide`，不是费用渲染位置）。模型无法据此判断缺少哪种元素。该处已由 P1-2 的修复改动（改为元素骰名与逐元素费用），工作树行号随之漂移，核对时必须按审计版本 9e6c3c62a 读，不能按当前行号倒推。

### 过程反馈缺少结果标签

r1 与 r2 的过程反馈没有提供足以判断卡牌价值的结果标签。

反馈只包含当前分值、候选分值、实际弃牌、保护集合与少量 pending 信息。它不包含胜负、off 臂、decisionView、威胁或匹配到的规则，见 `feedback.ts`（仅存于已归档实验分支 `hand-value-iteration/`）。

eval 不进入反馈是正确的数据隔离；但 dev 的胜负与 off 反事实也被排除，离线模型只能看到“写了什么数值、运行选了什么牌”，看不到“选择产生了什么结果”。

实测影响如下：

- r0 到 r1 只有 22 个同局面决策点变化，其中 20 个只是更换弃牌。
- r1 到 r2 的候选分值继续变化，但 5616 个决策点完全相同。
- 三轮所有局的胜负与回合数均未改变。

因此，r2 不能被视为一次施加了新行为处理的实验，其胜负不变也不能用于判断新数值是否有效。

### 价值模型标签与验证

最新实验的标量效用模型不具备支持自动采纳的验证质量。

模型使用 16 个聚合计数，包括血量、存活数、手牌数、骰数、充能、召唤物数、支援数与出战状态数。特征不包含卡牌身份、动作类型、元素骰构成、round、turn 或具体状态效果。oppSummons 在训练数据中恒为 0。

训练文件为 462 个样本行 + 1 个 manifest 行 = 463 个物理行，但只有 20 局的局级胜负标签；同一局所有状态共享最终胜负，见 `export-value-dataset.ts`（仅存于已归档实验分支 `offline-lookahead/`）。10 个 seed 折中 9 折只有单一类别，唯一有效折由一胜一负两局组成。pooled AUC 0.760 就等于这一折的 AUC，value-summary.json（`offline-bounded-lookahead-20261114` 产物，第 15–80 行）。

在被审计的 9e6c3c62a 上，合格判定没有最小有效折数要求：`win-prob-linear.ts`（仅存于已归档实验分支 `packages/gi-ml/src/value/`） 的 `computeFoldCoverage` 与 `judgeQualification` 只统计折与独立 seed 簇，不设有效折数下限。计划修订模型看不到 1/10 有效折：反馈虽已含 qualified、pooled AUC、hpOnly AUC 与训练样本数，但构造过程没有读取 folds，`build-feedback.ts`（仅存于已归档实验分支 `offline-lookahead/`）。

被采纳案例所在对局仍在价值模型训练集内，所以这些案例的 Delta utility 是训练集内评分。fresh holdout 的输入隔离检查（dev/eval seed 簇、cases、value 数据集）通过，没有发现 eval 进入反馈或对手私有信息进入 prompt 的证据；但 `paired-confirmatory.incomplete-1.json` 已含同批 seeds（20280131–20280140）、两臂各 20 局的完整逐局结果与逐字节相同的 analysis，最终文件的 seedAudit 记录 `incompletePreviousIgnored=true`，见 paired-confirmatory.incomplete-1.json（`offline-bounded-lookahead-20261114` 产物，第 66–132 行） 与 paired-confirmatory.json（`offline-bounded-lookahead-20261114` 产物，第 48–60 行）。因此该批 seeds 不能再被当作未观察：现有证据只支持「没有证据表明它被用于更早的确认性配对或发生泄漏」，不支持「它从未被观察」；引用这批结果时必须同时写出这一证据等级。

### 采纳结果的计数偏置

两条被采纳的 declareEnd 证据主要由手牌数变化解释，而不是由具体战术价值解释。

独立分解得到：

- myHand 每多一张手牌，utility 约增加 0.1023。
- myHand 与 myDice 两维的占比必须连同案例集合与公式一起引用：① 27 个路线比较对按 `Σ|c_hand+c_dice| / Σ|Δutility|` 为 83.9341%；② 两条采纳案例 `20280111:0:6`、`20280111:1:13` 按逐维绝对贡献 `Σ_cases(|c_hand|+|c_dice|) / Σ_cases Σ_features |c_feature|` 为 93.6005%（0.2594183174 / 0.2771547564）；③ 单案例 `20280111:0:5/end-now` 按同一逐维公式为 83.9195%。三个量不得互相替换，也不能断言原文作者采用了哪一个。
- 将 myHand 权重置 0 后，两条采纳结论都会翻转。
- 两个案例属于同一个 seed 簇，而 minEvidenceCases=2 只统计案例数，不按 seed 去重。
- 最终修订主要把 elementalTuning 改为 declareEnd，revision.json（`offline-bounded-lookahead-20261114` 产物，第 33–35 行）。

比较规则也不一致：分项比较假定 myDice 越多越好，学习到的 myDice 权重却为负；turn 不在比较项或价值特征中。训练样本取行动决策点，路线评分取回合结束端点，两者还存在阶段分布差异。

因此，当前标量效用输出不能解释为“候选路线提高胜率的已验证估计”。

### 能力分类与语汇结论

这一节回答「树没这么做，是计划没写，还是语言写不出」。审查清单与判定规则的真源在 `packages/gi-agent/scripts/ops/interactive-review/annotation-spec.ts`（`CAPABILITY_INVENTORY` 与各枚举的 `decisionRule`/`counterexamples`），本记录只写与本次审计相关的结论。

既有能力盘点（先列能力，再谈缺口）：

- ActionSpec 已含 `declareEnd`（`ActionSpecV1.action_case`，见 [game-plan-v1.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/game-plan-v1.ts)），因此「计划没有任何 declareEnd 规则」是计划未写，不是语汇缺位；#4、#8、#16 三条原先判 `not_expressible`，已改判 `expressible_miss`（能力分类 plan-not-written）。
- then 侧已有 `kills` / `damage_min`，按 preview 过滤（见 [action-match.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/action-match.ts)），单击斩杀可以写成「击杀优先」规则；#19 原先说「必须新增 self.maxDamage / self.canKillActive」，属把计划未写误记为能力缺口。该拍的 `kills:true` 回放需要单独授权，本记录不执行。
- GamePlanV2 的 `intent.script.steps` 是有序脚本（`checkpoint` / `on_step_miss` / `on_checkpoint_fail`，见 [game-plan-v2.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/game-plan-v2.ts)），跨拍序列可表达；#3、#12、#15、#20 的「系统无法表达跨拍依赖」只能写成「当前两份计划是 V1 且未使用该能力」。
- 同名支援按实体共存（[utils.ts](../../../../packages/core/src/utils.ts) 的 `shouldEnterOverride`），阿圆的 `usagePerRound` / `deductOmniCost` 按实体计，第二张阿圆可能提供第二次减费；#14 原先「换不到任何新能力」的断言无据，verdict 由 `human_better` 降为 `uncertain`，第二次减费的实际兑现列入待授权验证。
- 存在性字段（`self.supports.has.*`、`opponent.active.hasStatus.*`）已实现；#14、#21 的原判定已在会话中更正，更正以追加 correction 记录保存，原文不改。
- 重击奇偶不是语言缺口：`dice.total` 的偶数取值可以枚举，只是写法冗长；轻量派生字段（P1-5）是写法改进，不是唯一可行路径。

分类纪律：「当前计划未写」用 `plan-not-written`（`expressible_miss` / `underspecified`），「语言不支持」用 `language-unsupported`（`not_expressible`）；后者必须逐项对照上述能力清单、全部不覆盖才能用。本批 22 条记录重新分类后为 plan-not-written 16 条、not-applicable 6 条、language-unsupported 0 条。

### 证据等级与标注流程

本记录的统计读数全部可从产物重算（292 点 / 1247 候选 / 83.9341% 等），等级为「可复算」；会话内的实时读数（威胁读数 `maxDamage: 8`、预览伤害 5、骰数 3→4 等）没有逐拍快照，只能标「转录一致、无法独立复算」；费用与卡牌机制（莲花酥 1 费、须弥城 −1、普攻 岩1+无色2、菲谢尔爆发 3 雷 + 3 能量）可从静态代码推导，单列且不与前两类混写。无反事实支撑的因果表述一律降级为「无法核验」；规则 `reason` 只是静态文本，不能当作实际匹配证据——本文的匹配结论来自 plan_trace，不来自 reason 文本。

标注流程的判定规则见同一份 `annotation-spec.ts`：每个枚举值都有定义、判定规则与反例；`failureType` 是可重叠的 12 值枚举（本局 24 次赋值，映射并去重后 23 次），历史标签（`rule_not_using_available_field` → `no_rule`、`kill_missed` → `wrong_priority`）单独映射、原名保留；`human_better` / `tree_better` 必须由第二复核者检查并在记录里留 `secondReview`，未复核的判定不得当结论引用；限定复核还要写 `basis`（证据等级）、`scope`（它真正确认的当拍结论）与 `notCovering`（不被它覆盖的更大结论），**限定复核不是人工通过**，汇总只报「已记录复核」、不报「通过」。本批 live 会话按 t12 裁决照此闭合：#7 降为 `uncertain`（静态代码只支持护盾机制与费用，「保住血量与资源节奏、树更差」无快照、按 P1-8 降为无法核验）；#19 只记录当拍立即斩杀的限定复核（`scope=same-tick-kill`，不覆盖独立回放、`kills:true` 验证、计划级更优与胜率）；#14 维持 `uncertain`（第二次减费未做实验）。

### 模型身份与产物一致性

模型与配置记录存在可复现性限制，但它们不能单独解释本批行为未变。

- 产物只记录请求名 deepseek-flash 或 qwen3.8-flash，没有记录服务端返回的模型快照；离线标注未固定 seed。
- 两个模型使用不同基础计划，计划质量、数值作者与运行时机制不能被单独归因。
- 最新候选路线有 12/12 prompt 记录自证失败：对 12 个历史 `llm-calls` 记录按 `sha256(system + "\n---\n" + user)` 重算，12/12 与记录里的 `promptHash` 不一致；无分隔符、换向、仅 system、仅 user 等简单变体也都不能复现，REPORT.md（`offline-bounded-lookahead-20261114` 产物，第 43–49 行）。因此记录里的 prompt 文本不是产生该哈希的那份文本，旧响应真正对应的提示词已无法恢复，存储响应与最终 prompt 的对应关系不严格。据此这批响应不能称为「可修复复用」：`--reuse` 预检会把它们整体拒绝（在写任何产物文件之前失败、逐案列出保存与当前的哈希与版本；实测 0 新增 / 0 修改文件）；继续使用只能重跑真实调用，或把提示词恢复到产生该响应的版本。
- 最新目录存在两代配置哈希，原因是后续追加 pairedConfirmatory：完整配置为 `537fd0cc…`，移除 pairedConfirmatory 后为 `fab733aa…`，两者不得混写。该事实本身不证明 holdout 泄漏，但复现时必须按阶段引用配置。

### 后续处理顺序

后续实验应先修正输入和采纳规则，再比较模型。

1. 候选集合先应用 allow、forbid 与 duplicates_only，或明确记录 staticForbidden；不得让模型为实际不可弃牌调整数值。
2. planRef 只收集正向使用引用，排除 mulligan.toss。
3. 删除或重新定义不可达的 active 与 defense，并报告每项特征的实际触发率。
4. 环外输入复用决策期的元素骰名称与完整元素费用，补充公开盘面、匹配到的规则、威胁、合法后续动作及未发生调和的决策点。
5. 标量效用模型增加最小有效折数、每折双类和最小 seed 簇数要求；被评分案例所在对局不得进入训练集。
6. 训练与评分使用相同阶段的状态；价值目标改为路线对的反事实结果或差分，不再给一局所有状态复制同一个胜负标签。
7. 特征加入动作类型、round、turn、元素骰、卡牌身份与费用、具体召唤物与状态、威胁和合法后续动作。
8. 对手牌数、骰数等原始计数逐项做消融；删除单个计数就翻转采纳时，应阻止自动采纳。
9. 固定模型版本与采样参数，保存服务端返回的模型标识、请求标识和不可变 prompt。
10. 标注前先对照能力清单：能写出来的归「当前计划未写」，写不出的才归「语言不支持」；枚举按判定规则与反例使用，`failureType` 标明可重叠，`human_better` / `tree_better` 由第二复核者检查并留 `secondReview`（限定复核写 `scope` / `notCovering` 与依据等级，仍不得当作人工通过），历史标签单独映射。

模型对照必须使用同一棵基础计划、同一对手和同一批 seed。最小设计为“离线模型 × 观测包”的两因素对照，并增加 base-only 对照，分别估计模型、观测输入与固定公式的贡献。开始比较前，应预先规定多候选点数、pending 样本数、特征非零触发率和实际行为变化覆盖率；未达到覆盖要求时，不使用胜率判断机制效果。

## Alternatives considered

- **直接更换更强离线模型**：不作为首选处理。多数分项没有实际作用，且模型能力贡献尚未估计，当前输入无法支持更复杂的价值判断。
- **继续增加相同设计的对局数量**：不采用。r1 到 r2 没有行为变化，新增对局不能修复零处理与标签不足。
- **把无胜率变化归因于运行时排序错误**：不采用。静态过滤后的选择、keep 求和、gain 与门槛不等式复核均未发现运行时错误。
- **把 fresh holdout 判为数据泄漏**：不采用。没有证据表明该批 seeds 被用于更早的确认性配对或发生泄漏；但 incomplete 文件已含同批全部逐局结果，它也不再具备「未被观察」的证明力，只能作为已消费 seeds 的探索性结果引用。已确认的问题发生在训练集内采纳和反馈输入。
- **继续使用当前标量效用自动采纳**：不采用。有效 CV 折数、训练集内评分和手牌数单项偏置均足以使当前采纳结果失去解释力。

## Consequences

- 现有记录可以证明公式执行、静态过滤后排序和实验环境复现基本正确，不能证明离线模型写出的卡牌价值正确。
- r1 到 r2 的胜负不变主要说明行为未改变，不能说明两轮数值在样本外等价。
- 最新修订计划及其 fresh holdout 结果应保留为一次未显示收益的实验，不应被引用为标量效用模型已经校准的证据；该批 seeds 已被 incomplete 文件消费，引用时必须同时写出这一证据等级。
- 本记录只完成审计与实验设计裁定，没有修改代码、模型、配置或实验产物。
- 下一轮只有在候选集合、反馈字段、价值标签与采纳规则修正后，才适合重新比较离线模型。
