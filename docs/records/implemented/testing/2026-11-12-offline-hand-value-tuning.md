# Agent Note: 离线卡牌注释与调和保留价值

Status: implemented —— `handValue` 声明、运行时求值、批次开关与离线标注 harness 已接入；320 局 full 批的算术对账与过程读数通过，不表示胜率提升

> 最终读数（2026-11-12）：8 份配置 × 40 局 = 320 局，每臂 40/40；四格配对胜负的 95% seed 簇区间都包含 0（不排除 0）；`handValue.tuning` 的 pending 门槛只有 4 个点。实验产物在 `packages/gi-agent/output/hand-value-20261112/EXPERIMENT-REPORT.md`（运行产物目录，不纳入版本控制）。设计提案见[离线卡牌注释与调和保留价值](../../proposed/feature/2026-11-12-offline-hand-value-tuning.md)。

## Problem

运行时调和只有四档排序：重复副本、当前不可付且未被当前规则引用、当前无使用窗口、其余。它不能区分“下一回合还要用的关键牌”和“整棵计划文本提到过但本拍路线不再需要的牌”；整棵计划引用过的牌全部进入禁弃集合，可参与调和的牌因此过少。静态 `prefer` 也不能回答同一张牌在开局、爆发前、威胁已成立和已有副本时的保留价值。

上一批反应意图试验还暴露了对手资格问题：只含牌组特定规则的 Single 增量树被当作完整对手，规则没有覆盖时回退到结束回合，这类对局只能检查程序路径。本次需要的是：离线作者只写卡牌保留价值，运行时按公开状态求值，并用同一份计划做 on/off 对照，同时把对手资格与算术对账写成可复核的读数。

## Decision

`GamePlanV1` 增加可选顶层键 `handValue`，每个牌组一份。`defaults` 给出七个分项的默认值，`cards` 按十进制 defId 覆盖单张牌，`tuning` 给出四个门槛参数。运行时只执行固定公式，读取当前合法动作、当前为真的规则、计划引用、反应意图、手牌副本数与可见威胁；不展开后续动作、不调用模型、不启用 MCTS。

批次配置增加 `handValue: { enabled: boolean }`，默认关闭。两臂引用同一份标注计划与同一个 planId，都打开 `reactionIntent`，唯一行为差异是 `handValue.enabled` 与输出目录。关闭时运行时不读新增声明，也不写价值分项。

离线 LLM 只生成和修订 `handValue` 数值及理由。deepseek-flash 与 qwen3.8-flash 分别给自己的计划写数值，不复制另一模型的输出；标注工具只允许改顶层 `handValue`，planId 按内容重算，`author`、`sampling`、规则、`reaction_intent`、静态 discard 与 opening 保持原样。

## Implementation

### 声明与校验

`handValue.defaults` 必须写全 `base`、`active`、`intent`、`future`、`defense`、`duplicatePenalty`、`deadPenalty` 七个分项；`cards` 的键是规范十进制 defId，覆盖项可只写部分分项并回退到 `defaults`；`tuning` 必须写全 `damageWeight`、`killBonus`、`reactionBonus`、`margin`。所有数值必须是有限非负数，未知键、负 key、版本里不存在的卡牌都拒绝。`reason` 只供审查，不参与计算。

`validate.ts` 把 `handValue` 当作增量可选块处理：默认时整块不生效，旧计划逐字节不变；声明后进入内容寻址，planId 随声明变化。

### 运行时读数与硬保护

求值器只读本拍可见信息，不读对手手牌与未公开随机结果。每张手牌先映射到 defId，再计算 `legalNow`、`activeRef`、`planRef`、`intentActive`、`threatRef` 与 `copies`。威胁读数不可得时整条价值路径不启用，退回四档规则；不用空集顶替“读不到威胁”。

硬保护先于计分，且不参与候选：`reaction_intent.protectCardDefIds` 显式列出的牌；当前为真的 `playCard` 规则引用的牌；手牌只有一张且被威胁规则引用的防守牌；被静态黑名单、白名单与 `duplicates_only` 排除的牌。整棵计划引用不再是硬保护，只提供 `future` 分。所有牌都被硬保护时返回 `no_safe_discard`，不弃任何牌。

### 保留价值与调和门槛

```text
keep = base
  + activeRef * active
  + intentActive * intent
  + (!activeRef && planRef) * future
  + threatRef * defense
  - (copies >= 2) * duplicatePenalty
  - (!legalNow && !activeRef && !planRef) * deadPenalty
```

布尔读数成立时取 1，最终分值下限为 0；副本数超过两张不重复处罚。按 `keep` 升序弃牌，同分依次使用静态 `prefer` 与引擎候选顺序。每次调和把候选分项、总分、硬保护面与实际弃牌写入 trace，离线可以重算同一分值。

弃牌选择与是否继续调和分开判定。普通规则链的调和只排序。只有待执行反应意图需要调和时，才比较调和收益与最低保留分：

```text
gain = damageWeight * max(0, intendedDamage - directDamage)
  + intendedKill * killBonus
  + targetReaction * reactionBonus
```

`minKeep > gain + margin` 时取消本次调和，清除待执行状态并回到普通规则链，trace 记 `value_exceeds_gain`。预定技能或回退线预览不可得时只排序、不否决，记 `sort_only` 与具体原因。gain 只覆盖当前动作，不预测对手下一轮。

### 执行记录与批次开关

trace 在调和条目上增加增量可选键 `handValue`：`status`、非 active 的原因、`protectedDefIds`、`candidates`、`chosenDefId`，以及 pending 门槛的 `tuning`。`tuning` 写入四个权重、`gain`、`minKeep`、`margin`、`decision`、`reason`，并记录 `intended` 与 `direct` 两条线的 `defId`、`source`、`damage`、`kill`、`reactionMatched`，使 gain 可离线按算术重算。未声明、开关关闭或非调和条目不带该键。

`batch-runner.ts` 只校验配置：`handValue.enabled` 必须是布尔；为 `true` 时必须同时打开 `reactionIntent`，且不能与 `spendGate` / `searchGate` 同开，否则在开跑前报错，避免两臂静默变成同一档。计划里没有 `handValue` 声明不是开跑错误：执行器保持旧的四档行为并给一条配置诊断。开关只传给主计划侧的执行器，对手侧不接。

### 离线标注 harness

`scripts/ops/hand-value-annotate.ts` 复用既有 `runAgentLoop` 与 `chatCompletion`：默认 8 轮、`--turns` 可调；模型只能提交 `{ handValue: ... }`，校验失败逐条回注；通过后把声明合入固定基计划并重算 planId。轮次耗尽但存在通过校验的草稿时，计划仍写入文件，但 `validation.json` 记 `turn_cap_draft`、`admissible=false`，`harness.json` 记 `adoptedDraftTurn`，退出码 3；`--require-final` 把采用草稿按失败处理。失败或凭据不可用时不写计划，记 `failed` 或 `blocked`，退出码 1，不伪造模型输出。

模型与端点从仓库既有配置解析，凭据只从进程环境变量或 `--env-file` 读取；sidecar 只记录环境变量名与是否存在，不写入也不打印值。prompt、transcript、harness 用量、校验与轮次元数据都保存在标注计划旁。

### 实验准备与读数分析

两棵 d4 计划（莫娜、菲谢尔、纳西妲）各自标注：ds-d4 由 deepseek-flash 在 2 轮内完成，qw-d4 由 qwen3.8-flash 在 1 轮内完成。对手是雷泽、重云、北斗牌组上的完整 `general.r0`（planId `76fc69da85b8` 与 `3e558bee2f74`），不是 `single.*.r0` 增量树；另准备 `opponent.type = baseline` 的对照配置，牌组与 seed 相同。

分析器 `scripts/analyze-runs.ts` 只读运行目录：计划对手读 `plan_trace.side1.json`，baseline 从 `game_state_log.json` 的动作相位暂停点与 mutation 流取数。它统计首拍 declareEnd、declareEnd 时剩余骰、对手伤害与击倒、计划身份、硬保护违例、调和兑现、pending 决策、弃牌后同回合引用失效，并做三组算术对账：逐 candidate 校验 `keep = max(0, Σ parts)`；用 `tuning.intended/direct` 与三个权重重算 gain；校验 cancel 与 proceed 相对于 `minKeep > gain + margin` 的一致性。配对弃牌差异只比较同 seed、同座次且 `sigHash` 相同的调和点。

## 实验设置

受测计划是 `plans/ds-d4/plan.hand-value.json`（planId `8bdbf5020608`）与 `plans/qw-d4/plan.hand-value.json`（planId `4da6cb50c16c`）。两臂除 `handValue.enabled` 与 `outDir` 外逐键相同，`reactionIntent.enabled` 都是 `true`。

seed 梯：ds-d4 从 `20280111` 起 20 个，qw-d4 从 `20280211` 起 20 个；`alternateFirstPlayer: true`、`seatPairs: true`，每个 seed 跑两局，主计划分别执 side0 与 side1 一次。每格 40 局，8 臂合计 320 局。small 批（3 seed × 2 座次 = 6 局/臂）先跑，full 复用同一批配置生成器和同一份标注计划。

full 批 320 局与 small 重跑的执行代码是 commit `d6fa36073`（`feat: add offline hand value tuning`）。后续 commit `7992c5a1b` 除配置互斥校验、测试与文档外，还包含 `readableUseSkillCandidateOf` 的 VALID/NO_DICE 运行期过滤；它不属于本批执行版本。复现本批需 checkout `d6fa36073`。

## 最终读数

full 批 8 臂的 summary 均为 40/40；操作记录的退出码与批日志未归档。

| 格 | on 胜负 | off 胜负 | 配对胜负差 | 0.5 记分差 | 95% seed 簇区间 | 价值选牌点数 on | 硬保护违例 on |
|---|---|---|---|---|---|---|---|
| ds-d4 / plan | 24-16 | 23-17 | +1 | 0.0250 | [-0.0750, 0.1250] | 55 | 0/55 |
| ds-d4 / baseline | 37-3 | 37-3 | 0 | 0.0000 | [-0.0750, 0.0750] | 62 | 0/62 |
| qw-d4 / plan | 8-32 | 8-32 | 0 | 0.0000 | [0.0000, 0.0000] | 88 | 0/88 |
| qw-d4 / baseline | 32-8 | 32-8 | 0 | 0.0000 | [0.0000, 0.0000] | 84 | 0/84 |

“价值选牌点数”是 `handValue.status = active` 且记录了 `chosenDefId` 的调和点数量，不是 on/off 改选次数。真正的配对弃牌差异另算：ds plan 31 个可比点（16 同 / 15 异）、ds baseline 37（23 / 14）、qw plan 86（84 / 2）、qw baseline 82（78 / 4）；轨迹分叉或签名不同的点不参与。

`handValue.tuning` 在 320 局里只有 4 个点：ds plan 1 个 `sort_only`（`no_safe_discard`：pending 合成的规格把静态 `forbid_def_ids` 取并集后没有可弃牌，不是 `handValue.protectedDefIds` 全保护）；ds baseline 2 个 `cancel`（`value_exceeds_gain`，gain 3.4、minKeep 5 与 5.5、margin 0.4，最终动作都是 `useSkill`，`cancelThenTuned = 0/2`）；qw plan 1 个 `proceed`（gain 5、minKeep 2、margin 1，下一拍执行预定技能，兑现 1/1）。pending 覆盖不足，不能据此判断门槛判断的整体效果。

算术对账：on 臂逐 candidate 核对 222 / 256 / 390 / 379 条，`keep` mismatch 全为 0；gain 核对 3 条（ds baseline 2、qw plan 1），mismatch 0，两条线齐全但缺 gain 的点数为 0；proceed/cancel 不等式核对 3 条，mismatch 0。8 臂的 `plan.side0.json` 与逐局主 trace planId 全部一致；plan 对手逐局 side1 planId 40/40 等于配置期望。

对手资格：四格首拍 declareEnd 都是 0/40，首拍骰面为 8 的 40/40；`declareEnd 时 >= 3 骰` 分别为 54/172、56/173、2/70、2/63、9/181、9/181、3/56、3/56。baseline 的首拍从 state log 读取，跳过每回合开局的 reroll pause。四格资格都通过；没有出现首拍直接结束的对手。

## Alternatives considered

- **继续使用固定弃牌列表**：不采用为最终方案。固定列表能表达作者偏好，但无法区分副本、当前窗口与威胁状态；本次只保留为同分排序与兼容路径。
- **把整棵计划引用继续全部硬保护**：不采用。该做法混淆“以后可能使用”和“现在弃掉必然受损”，并会让调和长期无牌可弃；本次改成 `future` 分并统计弃牌后的实际失效。
- **运行时调用 LLM 给每张手牌打分**：不采用。结果难以复现，且把离线方案变成逐拍模型调用。
- **从整局胜负直接训练卡值**：不采用。胜负受牌组、对手与 seed 共同影响，不能直接归因到一次弃牌；本次先收集分项与直接失效结果。
- **引入多步反事实或 MCTS 估计调和后果**：不采用。当前要验证的是离线注释加公开状态求值是否足够，加入多步展开会混入另一项机制。
- **普通调和也用 0 收益参与门槛**：不采用。没有明确意图不等于调和没有收益；无法求值时只排序，避免把所有普通调和大规模取消。
- **在分析器里从 state 重新生成 skill preview**：不采用。分析器只读 trace；重新生成 preview 会引入第二套求值逻辑，且与执行期的候选过滤难以逐点对齐。本次只验证 trace 分项到 gain 的算术一致性，并在报告里写明这一边界。
- **用 game 序号加 action 序号配对弃牌**：不采用。on/off 决策分叉后序号不再对应；本次用同 seed、同座次且 `sigHash` 相同的决策点，签名不同的点记 unmatched。

## Consequences

- 价值结果依赖离线作者给出的相对数值。公式能确保执行一致与可复核，不能自动保证数值正确；两个模型的注释必须分别试验，不能把作者差异当成运行时算法差异。
- full 批四格配对区间都包含 0（不排除 0）；ds plan 的 +1 胜与 0.0250 记分差不构成可分辨的差异。本批没有证明 handValue 提高胜率，也没有证明它损害胜率。
- `planRef` 只表示计划文本引用了卡牌，不知道真实卡牌效果；`intent` 分项同样依赖作者声明。执行记录保留理由与分项，后续修订可以按直接失效实例调整数值。
- 普通调和没有统一的收益对象，本次不决定是否值得调和；待执行意图的预览不可得时也不作价值否决，所以覆盖率必须随结果报告。320 局里 pending 门槛只有 4 个点，`cancelThenTuned` 只有 2 个 cancel 样本。
- 分析器的 gain 重算只验证 trace 分项到算术，不是从 state 重新生成 preview。静态 `allow_def_ids`、`forbid_def_ids` 与 `duplicates_only` 过滤没有独立重算；这两项是本次验证的明确边界。
- 离线标注早于 H1 回退线定稿，`tuning` 的四个系数没有针对新的回退线重新校准；4 个 pending 点只证明机制与算术一致性，不证明这组系数是最优或可外推。
- 配对区间 `[0, 0]` 只表示所有 seed 簇的配对观测相同，不证明两种机制等价。配对弃牌差异只覆盖 `sigHash` 相同的点；分叉后的点不计。
- 对手资格审查会减少可用历史批次，但能避免把无效对局当成价值提升。本次四格资格通过；`declareEnd 时 >= 3 骰` 是审阅读数，不是资格否决项。
- 给某条计划加 `handValue` 会改变 planId；跨代对比要按 planId 分代。两臂必须引用同一份标注计划，否则差异无法只归给开关。
- 标注计划来自真实模型调用；deepseek-flash 用了 2 轮、qwen3.8-flash 用了 1 轮。如果凭据或供应方不可用，流程只会写 `blocked`，不会伪造输出。
- H1 修复前的 48 局保留在 `runs/small-pre-h1/`，只作诊断，不进入本记录的读数；归档目录不参与正式 small/full 分析，其标记只供人工识别。
- 本记录只覆盖两棵 d4 计划对雷泽、重云、北斗对手的 r0 对手树，不覆盖其他牌组、其他对手或 GamePlanV2。
