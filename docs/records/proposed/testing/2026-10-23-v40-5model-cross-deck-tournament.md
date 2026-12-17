# Agent Note: V4.0 五模型 × 八卡组交叉卡组锦标赛（4 代）与环路外对称测量

Status: proposed —— 本管线的 r0 与修复后重跑的 r1 已完成（`output/tournament-v40-5m/state.json`：author 400、evolve 40、battle r0 1,560 + r1 1,880，failures 为空）；r2/r3 与环路外对称测量未在该管线开跑（`measure/configs` 7,200 份齐备，`results.symmetric.r{1,2,3}.json` 均为 `[]`）。后继管线 `output/tournament-v40-flash-r4-20261105` 已跑完 r0–r4（9,680 done、0 failures）

> 2026-10-23 提出并开跑。模型：deepseek-flash / qwen3.8-flash / glm-5.3-flash / mimo-v2.6-flash / minimax-m3.1-flash；环境 `v4.0` / `v4.0.0`；8 副带 `deckName` 的卡组（水债/一斗/雷鹤/火刻/莫皇草/水皇草/水凝/雷狼）；r0..r3 共 4 代；`selfCross: true`；所有模型 `thinkingEffort=max`，glm/mimo `maxTokens=128000`。产物根 `packages/gi-agent/output/tournament-v40-5m/`（gitignored）。

## Problem

需要一组同场、可续跑、可评级的跨模型跨卡组锦标赛，区分「模型 × 卡组」与代际演进，并给出环路外对称测量，避免 in-loop 的 portfolio 路径优势与 in-sample 偏差。

## Decision

- 用 `scripts/ops/model-tournament.ts` 的 pipeline 跑 r0..r3；赛程 = 同代跨模型全矩阵（含 `di=dj` 镜像格、双向执舵）+ 同模型相邻代链批 + `schedule.selfCross`（同模型同代 `di≠dj`）。
- in-loop 每格 4 局（`gamesPerCell: 2`，2 先 + 2 后）。
- 环路外测量用 `scripts/ops/tournament-measure.ts`：M0 跨模型跨卡组、M0s 同模型跨卡组、M1 对冻结 r0 锚；**每格 14 局 = 7 先 + 7 后**（`games: 14`，`alternateFirstPlayer` 均分），独立种子 81M/82M/83M，写 `measure/`，不进 `battles/`。
- 测量总量 7,200 批 / 100,800 局；in-loop 7,200 批 / 28,800 局。
- 逐模型 LLM 并发：deepseek 4、qwen 4、glm 3、mimo 3、minimax 3；battle 6 批进程。
- `gameArchive.stateLogSample: 0.5`（跨模型批；链批恒全量）。

## 组内局数上限（evidenceMaxGamesPerGroup：已实现，默认关闭）

原待办已落地为 `evidenceMaxGamesPerGroup`（config 可选，≥0 整数，缺省/0 = 全量）：在 `tournament-evidence.ts` 里按**批**做确定性 stride 抽样（批是 summary/trace 的最小一致单位；`pushGamesOfBatch` + 上限段），summary 与逐局 trace 保持一致。与 `evidenceMaxGroups` 组合可把「2 组 × 36 局」换成「4 组 × 16 局」：对手宽度翻倍，总样本仍约 72 局，prompt 体量基本不变。本次 r1 仍用 2 组 / 72 局（未启用）；r2 起可启用 4 组 × 18 局。若将来把 in-loop 每格局数提到 14，仍必须先启用本参数，否则单组 ~126 局会撞 1M 上下文（4.8 实测 112 局≈0.74–1.06M tokens）。

## r1 证据体检（2026-10-24）

40 个 r1 reflect 单元：每单元 **72 局、2 个对手组**（8 组按 di 轮换）；`game_state_log.json` 覆盖率 **1,448/2,880 = 50%**（`stateLogSample: 0.5`）；prompt **0.93–2.05MB/单元**（单请求约 0.3–0.7M tokens）；每组保留全部 fallback/thenMiss/威胁点，aligned 行按 210/组抽样（`digestBudget = max(80, floor(420/groups))`），省略 aligned 行 136–1,442 不等；minimax 8/8 为 `turn_cap_draft`，其余 24 个单元有 4 个 `turn_cap_draft`。结论：诊断材料（无规则命中、thenMiss、斩杀威胁）完整，短板是**对手宽度 2/8** 与**一半对局缺 state 回放**；prompt 已接近 1M，不能简单加量。r2 起的候选改进：`stateLogSample: 1.0` + `evidenceMaxGroups: 4` + `evidenceMaxGamesPerGroup: 18`（后者已实现，默认关闭）。

### 修复后 r1 重跑的回归观测（2026-10-24/25）

按 [reflect 输入完整性修复](../../implemented/bug-fix/2026-10-24-reflect-input-integrity.md) 重跑 r1 后，**40/40 个 reflect 单元全部以 `turn_cap_draft` 结束**，`reviewCoverage.status` 全为 `turn-cap-patch-salvage`（模型未完成新的全量规则复核，只保留已合并 patch 的最小判定）；旧 r1 为 28 final / 12 turn_cap。证据 v2 字段已出现（`schemaVersion=2`、`perRuleThenMissAvailability/PreviewFiltered/Disabled`、`keyStyles`、逐局 `source`），说明证据合并侧的修复生效；问题集中在“全量规则判定覆盖”与 4 轮预算的冲突。该回归使 r1 反思全部降级。r1 对局已按计划跑完 **1,880/1,880 批、0 失败**；随后按要求停止，不进入 r2/r3，也不启动环路外测量，留待其他对话修复。

r1 原始结果（evolve 反思、1,880 个战斗批、证据组、临时 ratings/plots）已全量备份到 `packages/gi-agent/output/tournament-v40-5m.backup-r1-20261024-2245/`（state 哈希一致）；随后只重置 r1 的 state/portfolio（回到 r0 引用）/evidence/battles，保留 r0 全部产物，按修复后的 reflect 输入重跑 r1。

## 已知局限：对局数量与迭代采样（待其他对话解决）

### 对局数量不足与胜率方差

- in-loop 每格 4 局（2 先 + 2 后）：单格胜率在 p=0.5 时 SE≈25%，单格/单对位的胜负差不能作为任何结论的依据。
- 模型级聚合：每模型每代 2,304 局，SE≈1.0%，95% CI≈±2.0%；两代合计 4,608 局，CI≈±1.5%。r0→r1 的胜率变化为 deepseek +0.7pp、glm +0.9pp、mimo +0.6pp、qwen +2.9pp、minimax −2.6pp——除 qwen/minimax 接近边界外，均落在 CI 内，**不能据此认定代际改进**。模型间相邻名次（如 deepseek 55.3% vs mimo 53.0%、qwen 50.1% vs glm 49.2%）同样在 CI 内，胜率排序不足以作为有效依据；minimax 42.4% 与其余差距较大，但仍需结合 Glicko φ（≈10，95% CI≈±20 μ）与配对种子判断。
- 卡组级：每个 deck 在 r1 有 312 局，SE≈2.8%，95% CI≈±5.5%；`d1 一斗` 72.7% 与 `d4/d7` 24–31% 的差距超出 CI，但中间名次不可靠。
- 测量阶段每格 14 局（7 先 + 7 后）：单对位 SE≈13.4%，95% CI≈±26%；只有把 39 个对手合并成每选手 546 局，CI 才降到≈±4.2%。因此单格热图只能看大结构，逐格数值不可当作精确读数。
- 方差之外还有配对相关：同一格的多局共享 plan/种子派生，独立性弱于二项假设，实际有效样本更小；跨代比较还受 in-loop portfolio 路径优势影响。

### 模型迭代过程的采样是否充分

- 每个 reflect 单元只取 **2/8 个对手组、72 局**；组按 di 轮换，单个 portfolio 看不到其余 6 个对手形状。用恰好 2 组判「跨组共同缺口」在统计上很弱（D6 的 k=2 阈值此时是构造性的，至少需要 3 组才能区分共同缺口与单组特例）。
- 72 局里只有 **50%** 带 `game_state_log.json`；lean trace 的签名无法反查时，局面摘要降级，实际可用于位置级反思的对局少于 72。
- reflect prompt 已到 0.93–2.05MB（约 0.3–0.7M tokens），接近 1M 窗口；不能靠简单加组/加局解决。minimax 的 8/8 单元还是 `turn_cap_draft`（429/轮次耗尽），反思质量进一步受限。
- 因此「迭代是否有效」目前只能作为**方向性观察**，不能当作充分采样下的结论；需要更多每格局数、全量 state log、4 组 × 组内上限（`evidenceMaxGamesPerGroup`）、配对种子与独立复测，这些在别处解决。

## r0 对局与计划生成审计（2026-10-25）

五个模型分别独立审查后再交叉汇总。审计读取 360 份 r0 计划、1,189 轮计划生成对话和 6,240 场独立对局；未修改产物，未重新运行对局。所有 battle cell 均有 summary，`state.json` 的 failures 为空。r0 对话与原始输出位于 `packages/gi-agent/output/tournament-v40-5m/plans/<model>/v4.0/`，不在 `evidence/`；r0 没有独立评分文件，以下读数均由 battle summary 重算。

### 对局两侧使用不同的计划组成

plan 侧运行 portfolio（General + 按对手卡组选择的 Single），opponent 侧只运行 Single。[model-tournament.ts](../../../../packages/gi-agent/scripts/ops/model-tournament.ts) 的 `runBattleBatch()` 分别写入 `portfolio: portfolioManifestPath(...)` 和 `opponent.planFile: singleTreePath(...)`；[batch-runner.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts) 只为 plan 侧启用分层执行。作者提示却要求 Single 只写对位专精规则，公共规则留给 General。模型遵守该要求后，opponent 侧的 General 仍被移除。

在非自对战中，每个模型各有 1,024 个 portfolio 侧席位和 1,024 个 Single-only 侧席位。portfolio 侧胜率减 Single-only 侧胜率分别为：MiMo +9.57pp、DeepSeek +8.69pp、MiniMax +7.81pp、GLM +7.23pp、Qwen +6.45pp。先后手已交替，trace 也能直接看到 General 规则只在 portfolio 侧参与。绝对胜率因此是两种执行条件的混合读数；r1 对 r0 的相邻代对局也把新代 portfolio 与旧代 Single-only 配对，不能把全部胜率变化归因于反思修改。

### General 未参与非 action 决策

[plan-player-io.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts) 的 `effectivePlan()` 直接返回 Single。chooseActive、mulligan、reroll、selectCard 和 fallback 都读取该计划，不再尝试 General。即使 plan 侧已经加载 portfolio，General 的 opening 也不会执行。

Qwen 的一个 reroll trace 在 General 已写无条件条目时仍记录 `default_reroll`。其 15 个没有 Single reroll 无条件条目的格子共出现 980/3,971 次 reroll fallback（24.7%），其余格子为 0.3%。修复两侧计划组成时必须同时修复这些决策类型的层间顺序，否则 General opening 仍不生效。

### r0 证据混入相邻代对局，历史配置引用会变化

[tournament-evidence.ts](../../../../packages/gi-agent/scripts/ops/tournament-evidence.ts) 的 `collectXBatches()` 只限制本方轮次，没有限制另一侧轮次。DeepSeek 的 r0 evidence 因此混入 8 场 `deepseek-flash@r1__vs__deepseek-flash@r0` 对局，总数为 2,504，其余模型均为 2,496。总胜率只变化 0.10pp，但 deck7-vs-deck0 等格子的弱点归因被污染。证据收集应同时固定两侧轮次。

r0 batch 配置引用固定的 `portfolios/<model>/v4.0/<deck>/portfolio.json`，该文件在 r1 反思后已经改为引用 r1 计划。调度器的轮次检查能阻止正常调度流程重跑旧代，但保存的 r0 batch 配置已不能直接复现当时的输入。每代应写入不可变的 `portfolio.r<N>.json`，batch 配置引用对应代文件。

### 作者提示与模块交付存在冲突

- [author-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/author-system.md) 的 `Output JSON only` 与 [harness-protocol-author.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/harness-protocol-author.md) 的“每轮只输出一个带 action 的 JSON 命令”同时存在。五个模型共出现 191 次裸计划 salvage，不能全部记为模型协议错误。
- [modules.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/modules.ts) 把每次模块交付限制为 4,000 字符。MiniMax 的一个 `general.0` 对话中，`field_reference` 原文 54,978 字符、实收约 4,055 字符；`fewshot_plan` 的示例 JSON 也被截断。长参考文档应按主题分段提供，示例计划必须保持完整合法。**已修（2026-11-09 核对）**：`modules.ts:275` 的 `UNTRUNCATED_MODULE_KINDS` 现含 `fewshot_plan` / `field_reference` / `general_plan`，这三类模块交付不再按字符上限截断（其余 kind 仍按 `maxChars` 截断，见同文件 `:1076`）；长文档改由 `segmentModuleText` 无损分段。
- `scoreWeights` 的提示把对象键与 `feature.name` 的可选值写在同一个 “Closed vocabulary” 中，`kills`、`prefer_reaction` 因而容易被当成对象键。[validate.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/validate.ts) 实际拒绝这些键，报错却声称错误键会被静默忽略。提示、校验行为和报错应统一。
- 提示要求低优先级恒真 catch-all，lint 又把空 `when` 的恒真条件作为缺陷反馈，同时没有明确链尾 catch-all 的合法写法。MiniMax 的 reasoning 显示模型因此主动回避空条件。应明确链尾 catch-all 的结构并给出一致检查结果。

### 校验异常被误报为模型 JSON 错误

[run-plan-author.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts) 先运行 lint，再运行 validate（**已修，2026-11-09 核对**：候选路径现先 `validateGamePlan`（约 `:1170`）再 `lintPlan`（约 `:1175`），结构校验失败即返回，不再让 lint 的 TypeError 计入模型的 format 统计）；[fields-lint.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts) 对 `when` 元素、`atom.field` 和 `rule.then` 缺少类型检查。四个模型各至少遇到一次内部 TypeError，最终反馈却是 `output is not valid GamePlanV1 JSON`，并计入模型的 format 统计。应先做结构校验，再运行带类型检查的 lint，并反馈具体规则下标和字段路径。

容错解析还有一类诊断错误：结构错位的 final 被首个括号平衡对象解析成零规则计划，反馈只报告零规则和缺少 fallback，没有指出 opening、phases、rules、fallback 被写到了顶层。模型的结构错误应由模型修正，但 harness 应指出真实结构差异。

### 非 action 决策的默认行为与计数不一致

- reroll 未匹配规则时执行 `default_reroll`。对“只在特定条件下换骰”的计划，条件不成立时仍会换骰；提示没有清楚说明该行为，也缺少直观的全部保留写法。
- 起手 mulligan 的合理 keep-all 被计为 fallback。Qwen 有 78/2,496 个此类席位记录。留牌没有可换目标不等于计划未参与判断。
- forced chooseActive 使用 `first_candidate` 时把 `chosen` 记为 null，无法回溯实际角色。模型确实经常只写一个首选角色，但日志和提示还应支持完整的阵亡后角色顺序。
- “fallback 会损失剩余半回合”只适用于 action fallback，不适用于 reroll、mulligan 和 forced chooseActive。反思输入应按决策类型分别解释这些计数。

### 计划质量检查与产物标识需要统一

- 16/360 份计划以 `turn_cap_draft` 结束，最后通过校验的 draft 仍进入正式对局。DeepSeek、Qwen、GLM、MiMo、MiniMax 分别为 2、1、1、2、10 份。轮次耗尽的产物应与模型 final 分开统计。
- MiMo 的 `single.7-vs-1.r0.json` 顶层 rules 为零，仅在 phase 内写 2 条规则，也通过检查并进入对局；其 Single-only 对位为 0/20 胜。近退化计划需要独立的结构检查，不能只拒绝完全零规则。
- opponent 侧 trace 缺 `layer`、`routing`、`portfolioId`，同一规则在两侧使用不同的 perRuleHits 键。portfolio 顶层 `planId` 还可能指向 General，而实际路由到 Single。应分别记录 portfolio、General、Single 的标识。
- `plan_trace.side1.json` 表示第二棵计划树，不表示 seat 1；`summary.wins` 是计划侧口径，`perGame.winner` 是座次口径。评分和审计工具需要显式区分。
- `protocolErrors` 同时计算无法解析与成功 salvage。MiniMax 的 111 次实际是 62 次解析失败加 49 次 salvage，Qwen 的 56 次实际是 5 次失败加 51 次 salvage。两项应分开记录。
- MiMo 有一次 provider `content_filter` 被反馈为“no JSON object found”，属于拒答分类错误。MiniMax 的 usage 不可用却写成 token=0；GLM 有 6 轮空 content 缺 usage 和 finish reason。成本与截断统计应保留“未知”，不能用零值或正常结束代替。

### 模型读数与模型自身问题

下表只统计非自对战，每模型 2,048 个计划席位，平局计入非胜。portfolio 侧与 Single-only 侧各 1,024 席。胜率仍受上述不同执行条件影响。

| 模型 | 胜-负-平 | 胜率 | portfolio / Single-only | 主要模型自身问题 |
|---|---:|---:|---:|---|
| DeepSeek | 1133-904-11 | 55.32% | 59.67% / 50.98% | discard 与部分规则质量；卡组 6/7 较弱 |
| MiMo | 1086-944-18 | 53.03% | 57.81% / 48.24% | JSON 纪律、discard-burn、个别近退化计划 |
| GLM | 994-1038-16 | 48.54% | 52.15% / 44.92% | action fallback 与 thenMiss 较高；模块请求较少 |
| Qwen | 990-1040-18 | 48.34% | 51.56% / 45.12% | chooseActive 未写完整；覆盖率最高但策略内容仍需改进 |
| MiniMax | 870-1147-31 | 42.48% | 46.39% / 38.57% | JSON 不稳定、10 次 turn cap、食物目标与规则经济问题 |

DeepSeek 在两种角色下均为第一，MiniMax 均为最后；GLM 与 Qwen 的顺序随角色变化。MiniMax 的低胜率主要对应计划内容错误，不能由 harness 问题解释。Qwen 的覆盖率最高、fallback 最低但胜率仍低，后续应检查动作时机与规则内容，而不是只增加规则数量。

### 与 r1 反思修复合并时的处理顺序

1. 先统一两侧计划组成，并修复 General 对 action 与非 action 决策的层间顺序；用相同 seed 运行对称对照后，再评价 r0→r1 的胜率变化。
2. 固定 evidence 的双方轮次，并把每代 portfolio manifest 改为不可变文件。
3. 统一作者输出协议，修复模块截断、validate/lint 顺序与字段类型检查。
4. 按决策类型重算 fallback 和 coverage，补齐层级、实际选择与拒答原因。
5. 将 turn-cap、近退化计划与正常 final 分开统计，再生成唯一的 r0 评分产物。

> **第 5 步落地（B4，2026-11-09）**：三件事已实现。① **质量判定不再被丢弃**：portfolio 形态的落盘回调此前只回写 `planWritten`/`salvage`（`reflect-portfolio.ts` 的 `onLanded`），把落盘闸已经算好的 `artifactQuality`/`admissible`/`diagnosticOnly` 丢掉——这是现场 40 份 harness 里三键全缺的直接原因；现按 author 单树路径同口径补齐。② **按代次/attempt 留存**：`writeHarnessSidecars` 新增可选 `retainAs`，除固定路径 `<outDir>/reflect.harness.json` 外另写 `<outDir>/reflect.<tag>[.a<attempt>].harness.json`；`HarnessStats` 新增增量可选键 `generation`/`round`/`attempt`（`round` 缺省从 tag 的 `r<N>` 解析）。缺省不传 ⇒ 旧产物与旧调用点逐字节不变。只留存 harness（体积小），transcript 仍只在固定路径。③ **三组分开统计 + 近退化判据**：`cli/harness-grouping.ts` 的 `harnessGroupOf`/`groupHarnessSidecarsOf` 把 sidecar 分成 `normal-final`/`turncap-salvage`/`near-degenerate`/`failed`/`unknown` 并保留逐代桶；`validate.ts` 新增近退化 **warning**（1 条规则，或 ≥2 条但全部无条件且动作只有一种），`artifact-quality.ts` 新增 `nearDegenerate` 标志与 `near-degenerate` 状态——**准入拒绝是可选开关** `blockNearDegenerate`（缺省 false）：历史归档里单规则计划很多，默认硬拒会把旧产物变成回归，而分组统计不看该开关（按标志分桶），所以读数不会被近退化产物污染。

> **不可恢复边界（必须与任何读数一起引用）**：v40 现场只剩 **40 份** harness（5 模型 × 8 卡组，全是 r4 最后一次落盘），r1–r3 的 120 份已被固定路径覆盖式写入销毁，**不可恢复**；本次不插值、不按目录名猜代次、不做任何反推。这 40 份 40/40 全为 `terminatedBy="final"`、`salvage=false`、`planWritten=true` 是**幸存者读数**——它只说明「最后落盘的这些里没有 turn-cap」，不能读成「这些代从未发生 turn-cap」。分组的正确分母是「有留存 sidecar 的代次」，不是「跑过的代次」；逐代通过率（r1 32/40、r2 33/40、r3 33/40、r4 30/40）来自运行记录而非 harness，两者不可混用。

### 本次未复现的问题

各模型抽查均未发现先后手错配、对手卡组路由错配、两侧胜负不互补或 summary 算术错误。已有记录中未观察到 `finishReason=length`，但 GLM 的空 content 轮次和 MiniMax 的缺失 usage 不能支持“所有调用均未截断”的结论。

## 运行中遇到的问题与处置（2026-10-23/25）

- **author 轮次耗尽**：`--repair` 的 lint 反馈占满 4 轮，deepseek/minimax 的部分单元以 `轮次耗尽且无任何通过校验的 draft` 结束。处置：author 改为 `--repair 0`（已过 validate 的稿不被 lint 回注拖死），并在 [run-plan-author.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts) 加末轮放行（`remaining == 0` 时接受已过校验的稿）；r0 最终 360/360、0 失败。
- **外层重试复用同一 seed**：`runLlmSubprocess` 的 attempt 重试原先传相同 `--seed`，确定性重放等于白跑（实测 deepseek/minimax 镜像单元 3 次 attempt 的 seed 完全相同）。处置：重试时 `--seed` 加 `attempt * 1009`；minimax 仍偶发 JSON 协议错误（`Expected ',' or '}'...`、`no brace-balanced JSON object found`），靠多轮重试与 driver 兜底，不做 JSON 修复。
- **minimax TPM 429**：reflect 3 并发触发 `rate limit exceeded(TPM) (1039)`，旧 r1 有 2 个 evolve 单元失败后重试；处置：minimax 并发 3→1，后续 r1 重跑未再出现 429。
- **evidence seed 冲突**：`deriveSeed` 的模数是 100,000，单轮 1,880 个批时组内碰撞是非零事件；旧实现直接 throw，glm `v4.0/4/r1` 因此 fatal。处置：`buildEvidenceGroups` 改为组内 seed 冲突时用确定性后缀消歧（`game-<seed>-2`…），不再中断证据组装；见 [tournament-evidence.ts](../../../../packages/gi-agent/scripts/ops/tournament-evidence.ts)。
- **环境问题**：`NODE_ENV=development` 下跑 `model-tournament` 会在 `packages/core/src/utils.ts` 的 source mixin 处报 `TypeError: __name is not a function`；本轮统一按默认 dist 运行（不设 `NODE_ENV=development`），未改代码。
- **热图与图表口径**：`heatmap-full.png` 是模型级 10 名（5 模型 × r0/r1），覆盖 25/45，未交手格为灰色斜线 `n=0`（不按 0.5 展示）；`heatmap-deck-latest.png` 是 r1 卡组级 40 名，输入 `by-model-deck` 全池（80 人、1 个连通分量、1,880/3,160 对），全格有数据；`by-model-deck-mirror` 的 8 个连通分量是 mirror-only 视图的构造性断连，不用于跨卡组比较；`spintop-summary.png` 是跨代混池（约 41% 对无数据），按 4.8 口径应逐代结算，不作为结论；卡组热图标签仍是 `model@v4.0/<di>@r<r>`，最终报告前需 relabel 为 `d<idx> <deckName>`（d0 水债、d1 一斗、d2 雷鹤、d3 火刻、d4 莫皇草、d5 水皇草、d6 水凝、d7 雷狼）；r0 卡组热图是手工补跑（标准 analyze 只出 latest generation）。
- **备份与重置**：旧 r1 全量备份见上文；重跑只重置 r1 的 state/portfolio（恢复 r0 引用）/evidence/battles，r0 保持不变。


## 后继 r4 的动作级复核（2026-11-10）

后继 `output/tournament-v40-flash-r4-20261105` 的胜负与完整性报告不包含动作时机、收益兑现或路线机会成本读数。对冻结计划、reflect 输入与对局 trace 的只读复核发现：尾盘规则会把减少剩骰当成收益，主动换人组合虽能表达和执行，却没有稳定的多步估值与反思证据；路线改写主要依据纸面 HP、能量、元素及命中统计。

本批 candidates=1、无 alternates、40 个 routeSwitches=0，不能将候选评审或换轴机制当作实际过程。1,880 个环内 battle 配置与 4,460 个 H 配置未开启 spendGate/searchGate，portfolio reflect 又跳过 late-play 段，所以现有汇总不能给出全批零收益率或被动切人率。具体实例、样本边界与候选改进见 [决策收益评估与多步反事实改进方案](../feature/2026-11-10-decision-value-and-counterfactual-routes.md)；本记录不据此追加模型强度结论。

## Alternatives considered

- 直接把 in-loop 升到 14 局/格：本轮不采纳——reflect 证据会按 `gamesPerCell` 膨胀，且已完成战斗批的 state key 不含局数，改配置必须重置战斗；测量已经承担分辨力职责。
- 用 `stateLogSample` 近似「每格 2 局」：未采纳——它是抽样率不是精确计数，本轮不追求每格精确 2 局。
- 用 `plan:arena` 代替新测量脚本：未采纳——arena 的候选是单棵树，无法按对手卡组路由 portfolio 的对位 single，且不覆盖 M1 锚轨迹。

## Consequences

- 测量局数从 16,320 升到 100,800，战斗墙钟与产物体积约 5–6 倍；测量不写 state log，磁盘增幅主要来自 lean trace。
- 代际裁决以 M0/M0s 的对称读数为准；M1 只读轨迹（见 [strength-measurement](../../../contracts/strength-measurement.md)）。
- 组内局数上限已实现（`evidenceMaxGamesPerGroup`，默认关闭），是提高 in-loop 每格局数前的硬前置；在启用前 in-loop 维持 4 局/格。
- 实现与产物：[tournament-measure.ts](../../../../packages/gi-agent/scripts/ops/tournament-measure.ts)、[tournament-config.ts](../../../../packages/gi-agent/scripts/ops/tournament-config.ts)、[2026-09-14 单模型跨卡组锦标赛（先例）](../../archived/testing/2026-09-14-single-model-cross-deck-tournament.md)。
