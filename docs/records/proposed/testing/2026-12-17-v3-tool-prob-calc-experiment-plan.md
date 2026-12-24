# Agent Note: v3-tool 概率计算工具实验方案

Status: proposed — 已锁定雷狼 vs 水债、三个精确概率计算接口、拆池增额与小种群对照的实验设计，本记录不含未执行的强度读数

## Problem

当前 `v3-tool` 演化臂在修错回合中只提供 `dry_run_opening` 与 `simulate_line` 两个确定性规则干跑接口，详见 [v3-rule-sandbox.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/v3-rule-sandbox.ts) 与 [v3-sandbox-correction.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v3-sandbox-correction.ts)。这两个接口只能回答「在受测模型手动指定的手牌与骰面下，某段动作序列是否合法结算」，无法回答「该开局、留牌、调和或防守阈值在真实洗牌与掷骰分布下的可达概率」。

此前仓库内四组工作已经定位到同类概率判断失效的具体形态：

1. 同色费用核查与引擎实证（`packages/gi-agent/output/dice-samecolor-probe/REPORT.md`、`REPORT-engine-probe.md` 与 [dice-prior.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/dice-prior.ts)）：`costSame(3)` 的起手可付概率为裸掷 85.78%、一次重掷后 98.42%，而受测模型在 1,023 份归档计划中有 779 份将 3 同色费卡牌直接换掉（11:1 的抛留比）；静态 `dice_prior` 按需模块只覆盖指定元素（32.15%，差距 2.67 倍）且在受测流程中几乎不被索取。
2. 概率阈值字段采用率实验（[round23 归因记录](../../archived/testing/2026-08-29-why-llm-plan-weaker-than-nn.md)、[无 oracle 自进化记录](../../implemented/process/2026-08-30-oracle-free-selfevolution-arm.md) 与 `packages/gi-agent/output/opp-estimate-plan-ab-20261004/` 系列报告）：新增 `opp.estimate.*` 经历了「不可见、提示词矛盾句与同族字段替代、推理算出但写入 JSON 时丢失、采用后阈值过松导致几乎恒开（同树消融差值 −0.6 个百分点）」四类断点；跨座错配会引入 +3.12 个百分点的虚假正向偏差，同参数独立起草的树间胜率方差可达 20 个百分点以上。
3. 计划内环境随机与座位契约（[2026-11-08-plan-randomness-and-seat-contract.md](../architecture/2026-11-08-plan-randomness-and-seat-contract.md)、[chance-branching.md](../../../../packages/gi-agent/docs/chance-branching.md) 与 [chance-models.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/chance-models.ts)）：契约禁止蒙特卡洛抽样、信息集树搜索、神经网络价值与读取隐藏牌序，要求使用版本化精确组合枚举、固定计算预算与失败即拒收。
4. 独立组合与连招概率计算（外部汇总 `prob_calc/dice_omni_same4_summary.md` 与 `prob_calc/talent_combo_summary.md`）以及 [V3 正式四臂实验](../../implemented/testing/2026-12-06-v3-v3-me-multigen-crn32-formal-experiment.md)、[开局选择与调和弃牌读数](../../implemented/testing/2026-12-06-v3-four-arm-opening-and-tuning-readings.md)：决策树编写实际需要的是**调和张数分布 `P(tunings <= m)` 与期望值 `E[tunings]`**、计入引擎 `switchHands` 同名跳过机制的多卡起手到达率及**失败主因分解**，而非单点标量；同时 2026-12-06 正式实验显示 `v3-tool` 在必须先交草稿与 `COR <= 2` 限制下仅被受理 3 次且真修复数为 0，单线 32 局/对手门控分辨率不足（最小可分辨差值约 28 个百分点）而全员零采纳，小种群 `v3-me-*` 才有父代竞争与冠军更替。

因此需要为 `v3-tool` 增设一套只读、确定性、精确计算的辅助接口，并用分阶段对照实验检验其对决策树可行性建模与对局强度的实际增益。

## Decision

### 冻结实验场景与对照基准

本方案统一锁定游戏版本 `v4.0.0`、主测试对位 **雷狼 vs 水债**，复用仓库既有的卡组分享码与冻结参照树清单（配置结构见 [v3-config.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-config.ts) 与 `packages/gi-agent/output/v3-formal-multigen-crn32-20261206-153626/manifests/v3-me-tool.json`）：

| 角色 | 名称 | 角色构成 | 分享码 |
|---|---|---|---|
| 己方 | 雷狼 | 雷泽 `1402`、重云 `1104`、北斗 `1405` | `AVCw5QQOAWDg5kAPBEAA9JcPCVBw9b0PDGGQAsoQDDGgA9YQDbFgDNkQDcGQENsRDgAA` |
| 训练对手 | 水债 | 纯水精灵 `2201`、菲谢尔 `1401`、火之债务处理人 `2301` | `BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB` |
| 公共参照 A | 火刻 | 班尼特 `1303`、可莉 `1306`、刻晴 `1403` | `ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA` |
| 公共参照 B | 水凝 | 芭芭拉 `1201`、莫娜 `1203`、凝光 `1601` | `AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB` |

雷狼对阵水债天然覆盖三类概率判断场景：雷狼牌组含 `332019` 温妮莎传奇（2 张，`3 same` 同色费）、`211041` 吐纳真定（2 张，4 冰重色天赋）、`330002` 磐岩盟契（1 张）与 `331401` 交织之雷（2 张）的组合轴与调和取舍；水债牌组含 `333002` 仙跳墙（2 张）、`332008` 星天之兆（1 张）、`333003` 莲花酥（2 张）等手牌增伤/充能/减伤回应，且 `diceFix` 回应桶为 0 张。

### 三个精确概率计算工具与隔离边界

新增独立的开关 `--v3-prob-tool`（必须同时传入 `--evolution-v3` 与 `--v3-sandbox`，缺任一即在 0 次模型调用前拒绝运行）。未开启 `--v3-prob-tool` 时，原有 `v3-mental`、`v3-tool`、`v3-me-mental`、`v3-me-tool` 的提示词、命令解析白名单、追加轮数上限与 `planId` 计算结果保持逐字节不变。

开启 `--v3-prob-tool` 后，在现有的 `{"action":"sandbox","tool":...}` 命令通道内新增三个纯函数、零文件读写、零蒙特卡洛抽样的精确计算接口，单次枚举状态上限设为 `65536`（超限即报错 `budget_exceeded`，不改用抽样），且**不要求先提交草稿即可调用**（可用于 `route_compare`、起手规划、反思与重写全部阶段）：

1. `calc_dice_feasibility`（模型版本 `exact-dice-dp/1`）：输入 `diceCount`（1..12，默认 8）、`rerolls`（0/1/2，默认 1）、1..3 条需求 `requirements[]`（支持指定色 `specific`、任意同色 `aligned`、任意色 `unaligned` 及其联合）、`maxTunings`（0..6，默认 3）与确定性万能修正 `fixedOmni`。输出 `pDirect`（0 重掷 0 调和）、`pAfterReroll`（重掷后 0 调和）、调和张数累计分布 `tuningDist`（`P(tunings <= m)`）与期望调和张数 `expectedTunings`，并在存在 `aligned` 时附带口径提示以区分 `specific`。
2. `calc_draw_feasibility`（模型版本 `exact-draw-mulligan/1`）：输入 1..3 组目标卡 `groups[]`（卡号必须来自己方分享码且互不重叠，按实际携带张数计算）、组合方式 `allOf` / `anyOf`、`openingDraw`（默认 5）、`mulligan`（是否换掉全部非目标牌，精确复刻引擎 [mutator.ts](../../../../packages/core/src/mutator.ts) 的 `switchHands` 顶部同名跳过规则）与 `extraDraws`。输出 `pBeforeMulligan`、`pAfterMulligan`、`pFinal`、各组边际到达率与失败主因分解（`allOf` 下各组缺失占总失败的比例）。
3. `calc_opp_hold_prob`（模型版本 `exact-hypergeom-opp/1`）：在对手明牌表可用时（`known_deck`；未知牌表返回 `unavailable_input`，绝不猜均匀分布），对 1..6 个目标（单卡 `defId` 或回应桶 `heal`/`diceFix`/`swap`/`burst`）在 1..4 个公开状态场景点（默认提供开局、中盘、残局三档）计算精确超几何持牌概率 `P(hold >= 1)`；对对手牌表内 0 张的目标显式标注 `trueZero: true`；对回应桶同时报告运行期字段 `opp.estimate.response.*` 的逐卡最大值口径与任意成员联合口径。

### 拆池增额与提示词设计

预算采用**拆池增额**策略：将修错追加轮拆为两个独立子池，规则干跑池 `ruleCOR <= 2`（覆盖 `dry_run_opening`、`simulate_line`）与概率计算池 `probCalls <= 2`（覆盖上述 3 个概率计算接口），每次被受理的工具调用为其所属子池追加 1 轮（总追加上限为 `4`，未调用不补轮；被拒绝的调用不扣额度也不补轮；所有模型调用照旧计入全局调用次数、Token 与费用上限）。另增设显式配置 `--v3-sandbox-max-calls`（在匹配对照臂下允许 `ruleCOR <= 4`），用于在 Stage 2 与 Stage 3 剥离「多给 2 轮工具思考机会」的混淆因素。

提示词遵循 `opp.estimate` 试点得到的约束：必须将三项概率工具的使用说明与 3 条极短可执行 JSON 示例直接放进系统提示词常驻段落（不放进按需索取模块），上线前扫描全套提示词消除矛盾约束，并在该段落明确加入以下提醒句：

> 注意，每一个事件的概率都可能会被庞大的状态空间稀释

### 四阶段实验与通过条件

1. Stage 0 数学核验与真实引擎对账（零模型费用）：
   - 单元测试钉死三个计算接口与既有精确表（[dice-prior.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/dice-prior.ts) 与 `prob_calc/dice_omni_same4_summary.md`）逐项相等。
   - 在真实引擎上跑 1,000 局固定种子的雷狼 vs 水债对局探针，校验 `332019` 同色 3 费、重云 4 冰与冰雷双色调和张数分布、单卡/双卡经引擎 `switchHands` 换牌后的到达率，以及水债 `oppEstimate` 快照。
   - 通过条件：全部精确计算值落入 1,000 局实测 Wilson 95% 置信区间内（精确二项双尾检验 `p > 0.05`），单次计算耗时低于 50 毫秒，且原有未开启 `--v3-prob-tool` 的全部测试通过。
2. Stage 1 采用率、写入转化与声明校准试点（小预算模型试跑）：
   - 在雷狼 vs 水债（`v4.0.0`，`known_deck`）上比较两档提示词引导（纯可选引导 vs 在 `route_compare` 与定稿前增加检查点提醒），每档跑 4 个固定起草种子。
   - 记录过程指标（不作强度结论）：有效调用率、三类工具使用分布、协议拒绝率、推理数字写入决策树 JSON 的实质转化率、成稿成功率，以及扩展 [v3-claim-audit.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v3-claim-audit.ts) 得到的离线声明校准误差。
   - 通过条件：优胜引导档达到有效调用率 ≥ 75%、协议拒绝率 < 20%、实质写入转化率 ≥ 50%，且成稿成功率不低于原有 `v3-tool` 超过 10 个百分点；未达标则先调整提示词再重测，不进入下一阶段。
3. Stage 2 去混淆单轮起草对照与同树定向消融：
   - 在雷狼 vs 水债上并行对比 4 个核心臂（均使用同一组 K = 6 个起草种子，生成独立 `GamePlanV2` 决策树以抑制单树方差）：Arm A（`v3-mental`，COR = 0）、Arm B（`v3-tool`，`ruleCOR <= 2`）、Arm B+（`v3-tool-matched`，`ruleCOR <= 4`，与处理臂总追加轮上限相等）、Arm C（`v3-tool-prob`，`ruleCOR <= 2` + `probCalls <= 2`）；视需要可加静态扩展概率表对照 Arm S。
   - 强迫全部评估开启 `seatPairs: true` 与 `alternateFirstPlayer: true`，每棵树对水债冻结树（含强对手 `train-ctrl-r4`）跑 64 局（32 原始种子 × 2 座次），合并 6 棵树提供高功效配对样本；并在 `pub-a`（火刻）与 `pub-b`（水凝）上检测跨对手泛化。主检验采用同 `(draftSeed, rawSeed, planSide, opponent)` 配对胜率差、按原始种子聚类的 10,000 次 bootstrap 95% 区间与 McNemar 精确检验。
   - 从 Arm C 抽取由概率工具计算结果改变的具体条目（如 `332019` 留牌、条件首发改无条件、调和门改写、水债高选择性 `opp.estimate` 防守门），构建仅回退该组条目的同树消融版本，在 352 局（176 原始种子 × 2 座次）配对验证纯机制收益。
   - 通过条件：Arm C 相对 Arm B 与 Arm B+ 均不退化，且相对 Arm B+ 呈一致正向配对信号并伴随离线声明误差下降，或同树定向消融显示明确正向翻转与真实闸门选择性。
4. Stage 3 等预算小种群对照与一次性封存池 H 评估：
   - 在小种群演化配置（`v3-me-*`，`rounds = 3`、`N0 = 4`、`Npop = 3`、`K = 3`、`neRounds = 2`、`meRounds = 1`、`Q = 16`、`C = 48`、`CRN = 32`）下对齐同一 `comparisonSha256`、种子池、`caps.{games: 2304, calls: 180, tokens: 24000000}` 与人民币硬上限（每臂 ¥22），并行运行 `v3-me-mental`、`v3-me-tool` 与 `v3-me-tool-prob`（如预算充裕补 `v3-me-tool-matched`）。
   - 所有概率工具调用触发的模型请求均正常计入同一全球台账与费用结算，不享受预算豁免。
   - 冻结后对去重后的唯一可执行行为在全新封存池 H 上跑一次性评估（3 对手 × 每对手 ≥ 24 原始种子 × 2 座次，建议 32 原始种子 × 2 座次 = 192 局/唯一行为），按「累计对局数」与「累计 Token 数」双轴报告轨迹，并用 `packages/benchmark/tree-bench` 计算跨臂对战矩阵的 Glicko-2 评分、按种子簇重抽样的置信区间、`seed-robustness` 分位与 `spin-top` 传递占比。

## Alternatives considered

- **使用蒙特卡洛抽样而非精确组合与动态规划计算**：蒙特卡洛会在工具输出中引入抽样噪声，违反 [2026-11-08-plan-randomness-and-seat-contract.md](../architecture/2026-11-08-plan-randomness-and-seat-contract.md) 对同一原始种子复现性与零抽样的硬约束，在 `n <= 12` 骰与 30 张牌组规模下精确枚举完全在毫秒级预算内，因此放弃抽样。
- **把概率工具与规则干跑塞进同一个 `COR <= 2` 预算池**：2026-12-06 实验已经表明规则干跑极易受 `route_compare` 后必填引导挤占，共享 2 次额度会导致概率计算与规则干跑互相排挤；改为拆池（`ruleCOR <= 2` + `probCalls <= 2`）并在 Stage 2 设置 `ruleCOR <= 4` 的匹配对照臂来隔离额外轮数影响。
- **仅扩大静态 `dice_prior` Markdown 表格而不做交互式计算工具**：`dice-samecolor-probe` 与 `opp.estimate` 实验已证实静态表无法表达多色联合费用、牌组自定义卡组到达率分解及动态未见池曲线，且模型在按需模块中索取率极低，因此放弃纯静态查表方案。
- **跳过 Stage 1/2 直接运行全量 `v3-me-*` 与单线 `v3-*`**：若未先确认模型会调用并把数字写入决策树，直接运行多代演化只会得到零采用空转或被低分辨率门控掩盖的不可分辨结果，因此先经 Stage 0 与 Stage 1/2 逐级验证。

## Consequences

- 本方案当前处于待执行阶段，记录中不包含任何 Stage 1–3 模型实测强度读数。
- 未开启 `--v3-prob-tool` 时，现有演化管线、提示词文本、规则沙盒命令协议与产物哈希保持完全不变。
- Stage 0–3 的实验结论仅适用于已测游戏版本（`v4.0.0`）、已测模型与雷狼对阵已测三对手的范围，跨卡组与跨模型推广须另行立项验证。
