# Agent Note: 论文证据位置交接

Status: proposed —— 交接用临时文档；汇总论文各章节所需材料在仓库中的位置与可引用读数，并标明哪些结论因代码已变而必须重跑

## Problem

论文草稿面临三个阻塞点，接手者若不知道会在错误的前提上动笔。

第一，用户口述的章节结构（"Section 3.4 = 复杂度分级与任务清单"、"Section 4.1 = 实验设置"）与仓库里两份草稿的实际章节对不上：两份草稿的 3.4 都是 "Label-Free Oracles and Decision Audit"。也就是说"补 3.4"实际是新增一节，不是填一个已有的 TBD 占位。

第二，用户想要的"L1/L2/L3 复杂度分级"在决策树管线里不存在。仓内并存五套互不通用的短字母编号，文档层已明令禁止裸写（`docs/records/proposed/architecture/2026-11-08-level-numbering-axes.md`：裸写 T1、L1 或 E1 无法确定含义）。若不先选定一套，全篇术语会互相矛盾。

第三，也是最重要的：所有实验结果都产生于 2026-11-08 之前，此后 `plan-oneshot` 的校验器与执行器有大量未提交改动（§5）。凡是依赖"当前代码行为"的结论，引用前必须重跑；直接引用旧数字会得出与现行代码不符的结论。

本文把这一轮只读检索的结果固定下来，供下一个人接手时不必重复搜索。

## Decision

按"实验可能必须重跑"这一前提组织交接：先给写作必需的三件事（草稿真源、编号选择、时间线警告），再按论文章节给材料位置，最后给缺口与重跑建议。

不需要重跑的部分（术语、schema、prompt 结构）与需要重跑的部分（胜率、coverage、lint 分布）在文中分开标注，避免接手者把两类材料混着用。

## 草稿真源

论文草稿有两份，同源，编辑真源是 `.md`：

| 文件 | 时间 | 状态 |
|---|---|---|
| `packages/benchmark/paper/battle-benchmark/main.md` | 2026-10-17 | 编辑真源，1,442 行，章节完整 |
| `packages/gitcg-theory/paper-work/main.docx` | 2026-09-11 | 导出件，v0.3，内容更旧 |

两者的章节号与 `[TBD]` 逐条对应。本机 `read_document` 缺 `python-docx` 打不开 docx，需用 `zipfile` 解 `word/document.xml`。

## 编号选择

五套并存，必须先选一套再动笔。

| 编号轴 | 规范名 | 判定对象 | 定义位置 |
|---|---|---|---|
| 实验成本 | `CostTier.T0–T3` | 静态检查 / 候选验证 / 跨对手确认 / 跨模型复现 | `packages/gi-agent/src/runtime/plan-oneshot/experiment-tier.ts` |
| 编辑作用域 | `EditScope.T1:leaf – T4:package` | 合并后叶级 diff 的最大允许范围 | `docs/records/proposed/architecture/2026-11-08-controlled-editing-and-evidence-query.md` |
| 题目分层 | deck-analysis `L1/L2/L3` | 静态事实 / 内秉结构 / 响应链 | `packages/benchmark/deck-analysis/DESIGN.md` |
| 信息域 | `L0–L4` | 单卡 / 卡组内秉静态 / 卡组内秉动态 / 对局 / meta | `packages/gitcg-theory/gi-tcg/analysis/game analysis/answer20260818.md` |
| 题难度 | `easy/medium/hard` | gi-knowledge 456 题 | `packages/benchmark/gi-knowledge/src/questions.ts` |

若论文要写"每个复杂度层的卡组清单"，只有 deck-analysis 那套给得出；但它属于另一个 benchmark 子包，卡组池与决策树实验不是同一批数据。

## 复杂度分级（拟新增 §3.4）

### CostTier 四层

`experiment-tier.ts` 的 `EXPERIMENT_TIER_LABELS`：

| 层 | 原文 |
|---|---|
| T0 | 静态层：单测 / 类型检查 / 身份与预注册校验（零对局） |
| T1 | 单 unit 候选臂：16 对种子（evidence 16 + candidate 16，零 LLM） |
| T2 | 三对手 held-out：每对手 100 局（新种子阶梯，零 LLM） |
| T3 | 跨对手与跨模型：T2 逐对手读数 + 每个模型臂复跑 T1/T2 |

硬参数：`EXPERIMENT_T2_OPPONENTS = 3`、`EXPERIMENT_T2_GAMES_PER_OPPONENT = 100`、`EXPERIMENT_T2_SEED_STRIDE = 1000`。

判定闸：T1 需 `t1Games ≥ gamesPerArm`；T2 必须逐对手恰好 3×100（totals-only / 1×300 / 6×50 一律拒）；T3 需单模型正向已复现。纪律是不得跳层。

这套分层是成本闸，不是难度分级，不分卡组。

### deck-analysis 的 L1/L2/L3

- L1 静态事实（deck code → 唯一答案，精确匹配）
- L2 内秉结构（需推理但不依赖对手，检查清单 + DSL 合法性）
- L3 响应链（依对手改变，检查清单 + DSL + LLM-as-judge）

题型：L2 = T1 开局序列 / T2 关键组件 / T3 出伤节奏 / T6 卡组类型；L3 = T4 matchup 响应 / T5 多 matchup 对比。每题型带 5–6 条 `☐` 检查清单。权重 T1 40/60、T2 30/70、T3 20/80、T6 40/60、T4 30/70、T5 20/80。

卡组 8 副见 `data/deck-list.json`：水八 / 神宵 / 水凝 / 雷鹤 / 雷狼 / 莫优 / 红牛 / 水债。

落盘与设计不符：DESIGN.md 写"8 份 L2 + 28 个 L3"，实际 `data/ground-truth/v6.3.0/matchups/` 只有 4 份，v6.6 仅 1 份且多数字段为空。

决策树实验实际用的 8 副是另一套（`output/tournament-v40-flash-r4-20261105/deck-labels.json`）：水债 / 一斗 / 雷鹤 / 火刻 / 莫皇草 / 水皇草 / 水凝 / 雷狼。论文 Appendix B 的 8 个昵称（hongniu / leihe / …）对应这一套。

## 实验设置（§4.1）

### 参测模型

`output/tournament-v40-5m.config.json` 列 5 个：`deepseek-flash` / `qwen3.8-flash` / `glm-5.3-flash` / `mimo-v2.6-flash` / `minimax-m3.1-flash`，全 `thinkingEffort: "max"`，`reflectMaxTokens = 65536`。

冲突待裁定：`main.md` 的 §4.1 仍是 `[TBD]` 并列 kimi-k2.6 / deepseek-v4 flash|pro，与实际 5 模型不符。

### K / 场次 / 种子

`output/tournament-v40-flash-r4-20261105/tournament.json`：

| 项 | 值 | 备注 |
|---|---|---|
| rounds（K） | 4（r0→r4） | v40-5m 那批是 3；论文 §3.3 写 K ≤ 9，仓库无任何文件写 K=9 |
| gamesPerCell | 2 | 实际每格 4 局（2 先 + 2 后） |
| seedBase | 20261105 | 派生 `seedBase + fnv1a(用途\|坐标) % 100000` |
| evidenceScope | own-generations | 论文须声明部分 in-sample |
| traceSignatures | lean | |
| compose / single / reflectTurns | 8 / 6 / 10 | 三个不同的对话轮预算，勿混称"迭代轮数" |

种子三池（`seed-pools.json`）：V0=6240、E1=6240、V1–V4 各 7520、H1=31220；rotation 保证 `E_r = V_{r-1}`。V0 少于 V1–V4（r0 无评级需求），写"每代 7520"需脚注。

### 基准对手

`batch-runner.ts` 的 `BATCH_OPPONENT_TYPES` 是闭集五种：

| type | 实现 | 是什么 |
|---|---|---|
| baseline | `src/runtime/policy/baseline-policy.ts` | 固定启发式（HeuristicProfile 权重 + 角色价值 + 反应链），非随机非搜索 |
| random | `src/runtime/io/random-player-io.ts` | 均匀随机，mulberry32，绝不用 Math.random |
| mirror | `batch-runner.ts` | 对手 = 被测计划本身 |
| plan | `batch-runner.ts` | 冻结的 authored plan，写一次从不修订 |
| nn | `batch-runner.ts` | 闭源 clean_genius_AI PPO，锁 v6.3.0 |

MCTS / ISMCTS 不是 `plan:batch` 的对手：`MctsPolicy` 只在旧 benchmark CLI 路径使用，`ismctsSearch` 只用于 oracle 回算，被 oracle-free 纪律排除。论文写 "MCTS checkpoints (legacy)" 正确，但不要列进对手表。

## 主结果（§4.2 + Abstract）

### 唯一可用的硬数字

`output/tournament-v40-flash-r4-20261105/final-analysis-20261109/`：

| 文件 | 内容 |
|---|---|
| `tables.md` | 首选，机器可读表的 Markdown 视图 |
| `summary.json` | 394KB，`summary.extra.json` 有增量 |
| `FINAL-REPORT.md` | 含四条边界 |
| `ratings/` | 13 份（symmetric-r0..r4、by-model-r0..r4、anchor×3） |

规模：环内 9,080 批 / 36,320 局 + 环外 H 4,460 格 / 62,440 局 = 98,760 局，0 缺失。

| 读数 | 值 | n |
|---|---|---|
| sameGeneration 每代胜率 | deepseek 0.549–0.581 / qwen 0.498–0.522 / glm 0.468–0.505 / mimo 0.508–0.522 / minimax 0.406–0.444 | 各约 4,320/代 |
| sameModelGeneration（新代 vs 旧代） | 0.5179 [0.5079, 0.5276] | 5,472 |
| crossModelEndpoint（r4 vs r0） | 0.5347 [0.5162, 0.5579] | 2,192 |
| 首位玩家胜率 | 0.5016 [0.4975, 0.5059] | 54,029 |

必须带的两条脚注：其一，该批预注册只做"完整性 / 口径核对，不作模型强度结论"（`final-analysis.json` 的 `preregistered.decisionRule`）；其二，含 32 个恢复预算单元未做校正（`FINAL-REPORT.md` §9）。缺任一条都会被指为过度解读。

### 两条容易漏掉的可用材料

r4 末代宣布结束结构表：`output/tournament-v40-r4-end-audit/REPORT.md`（含 `summary.csv` 324 行）。模型级兜底占比 deepseek 83.07% / glm 100% / mimo 30.33% / minimax 44.05% / qwen 44.00%；"空 when 且此前有 thenMiss"占比 mimo 58.41%、qwen 52.70%。这是唯一按模型的终止质量读数。

plan 侧路径优势：`docs/records/proposed/testing/2026-10-23-v40-5model-cross-deck-tournament.md` 有一张分侧胜率表（portfolio 侧 − Single-only 侧 = MiMo +9.57 / DeepSeek +8.69 / MiniMax +7.81 / GLM +7.23 / Qwen +6.45 pp），可能是 RQ1 最好的证据。但该批 `tournament-v40-5m/measure/results.symmetric.r{1,2,3}.json` 是 `[]`（未跑完），引用须注明。

### 点名要但没有的指标

| 指标 | 状态 |
|---|---|
| 任务达成率 | 全仓不存在（只在未实现的 RL 特征设计里出现过字段名） |
| 按复杂度层级分层的统计 | 不存在；§4.6 的 12 条 pilot 是单列，不按层 |
| lint 首次通过率 | 口径不成立：lint 是 warning，不阻断写盘，无独立分母 |
| 修复后通过率 | 有分子无分母：360/360 全 admissible + planWritten + salvage=0，恒 100% |
| 平均修复轮次 | 无现成表，只能从 `counters.totalAttempts` 派生（均值 2.23）；`turns` 是对话轮 ≠ 修复轮 |

### 可派生的替代指标

从 360 份 `plans/*/v4.0/*.harness.json` 聚合 author 阶段：

| 模型 | 一次过（totalAttempts==1） | 平均尝试 | 对话轮 |
|---|---|---|---|
| deepseek-flash | 0/72 (0%) | 2.39 | 3.9 |
| qwen3.8-flash | 4/72 (6%) | 2.25 | 3.7 |
| glm-5.3-flash | 3/72 (4%) | 2.15 | 3.8 |
| mimo-v2.6-flash | 9/72 (12%) | 2.21 | 4.2 |
| minimax-m3.1-flash | 1/72 (1%) | 2.14 | 4.0 |

reflect 阶段另有 40 份 `portfolios/*/v4.0/*/reflect.harness.json`（全部 `terminatedBy=final`，平均 turns 4.62–10.25、patches 2.38–5.12）。

### 不能用的数据

`packages/gi-agent/bench-results/*.json`（15 份）全部是 2026-06-19、v6.3.0、`baseline vs neural-α*` 的 NN 对局，与决策树主线无关，无 CI、无 coverage/fallback/thenMiss。结构为 `generatedAt / version / summary / matchups / result / priorMatrix`，`priorMatrix` 全为空。

两个 xlsx（`compare.xlsx`、`compare-online-vs-offline.xlsx`）是对照表备选，不含主实验结果；`compare.xlsx` 的 0A 表自己标注了大量 "NOT MEASURED"。

## Schema 与 lint（§3.2 / §3.3）

### 没有独立 JSON Schema

无 `*.schema.json`，无 zod / ajv。真相源是 TypeScript interface + 手写校验器。论文写 "JSON Schema file" 会失真，应写 "TypeScript type + hand-written validator"。

| 项 | 位置 |
|---|---|
| GamePlanV1（19 顶层字段） | `src/runtime/plan-oneshot/game-plan-v1.ts` |
| GamePlanV2（仅加 `intents?`） | `src/runtime/plan-oneshot/game-plan-v2.ts` |
| 校验器（阻断） | `src/runtime/plan-oneshot/validate.ts` 的 `validateGamePlan` |
| lint（advisory，绝不阻断） | `src/runtime/plan-oneshot/fields-lint.ts` 的 `lintPlan` |
| 给 LLM 的自然语言 schema | `src/runtime/plan-oneshot/prompts/plan-schema-spec.md`，是提示词不是规范 |

GamePlanV1 顶层字段：`version`、`planId`、`parentPlanId`、`derivedFromPlanId?`、`createdAt`、`author`、`chance?`、`sampling?`、`context`、`values?`、`budget?`、`roles?`、`predictions`、`opening`、`selectCard?`、`phases`、`rules`、`fallback`。

### lint 的 16 个 kind

`PlanLintKind`（`fields-lint.ts`）：

`chain`（执行序条件包含 / 恒真闸 / 同链重复 / 跨 scope 遮蔽）、`contradiction`、`card-face`（骰闸 vs 卡面费、HP 阈值、damage_min）、`repetition`、`sequence`（旗标链 6 子类）、`mesh`（意图网 6 子类）、`reason-immediacy`、`tuning`、`script`、`reason-defid`、`estimate-blindspot`、`estimate-leg-true-zero`、`play-timing`、`energy-feasibility`、`roles`、`reachability`（未编号，后加）。

校验器没有 IssueCode 枚举：`PlanValidationIssue` 只有 `{path, message, repairable}`。唯一"分类"是 `cli/agent-loop.ts` 的 `classifyIssueText` 文本正则三分类（deadRule / closedSet / format），不是错误码。

### 管线命令

`plan:author`（`cli/run-plan-author.ts`）→ `plan:reflect`（`cli/run-plan-reflect.ts`）→ `plan:gate`（`cli/run-plan-gate.ts`）；`plan:validate` 明确不跑 lintPlan。

"repair" 不是独立模块，是五个不同机制：`autoRepairPlan`（`validate.ts`，纯机械删死规则，不读 `repairable`）、one-shot LLM 重试循环（`run-plan-author.ts`）、harness `repairOnce`（`cli/agent-loop.ts`）、`cli/reflect-strict-repair.ts`（未进 `package.json` scripts，事实上的待接线模块）、落盘降级标记 `markSalvagePlan` / `markFellBackPlan`。

## 实验结果偏旧的证据

这一节是本文存在的主要理由。凡引用主结果数字，都必须同时考虑本节。

### 时间线

| 事件 | 时间 |
|---|---|
| r4 冻结（40 份不可变 portfolio + 配置 + 种子池） | 2026-11-08 16:23:56（`FREEZE-r4-20261108T162356.json`） |
| 最终分析报告生成 | 2026-11-09 |
| 仓库最后一个提交 | 2026-11-09（`d874bf783`，merge GITCG-Bench 快照线） |
| `plan-oneshot` 核心文件最后修改 | 2026-11-18 至 2026-11-25 |

实验结果冻结后，代码还在改，且这些改动没有进 git 提交。

### 改动规模

`git status` 显示全仓 153 个已修改文件 + 201 个未跟踪文件。

`packages/gi-agent/src/runtime/plan-oneshot/` 下：182 个文件被改动（其中 80 个是测试文件），102 个非测试源码文件被改动；350 个 `.ts` 中 169 个的 mtime 晚于 2026-11-09。

### 落在影响可比性位置的改动

`git diff --stat` 对六个核心文件：

| 文件 | 增删 | 为什么影响可比性 |
|---|---|---|
| `validate.ts` | +556 / -115 | 新增多条硬错误（`insertBefore` 限制、`skill_type` 与 `skill_def_id` 一致性、target 必填、牌组归属检查等），旧实验里能通过校验的树现在可能被拒 |
| `plan-patch.ts` | +553 | 补丁 op 协议扩容 |
| `plan-player-io.ts` | +335 | 新增 `chance` 分支执行与回合首位行动者快照（B8 座位一等输入），执行期决策路径变了 |
| `batch-runner.ts` | +276 | 对手／批次配置面扩容 |
| `fields-lint.ts` | +172 | lint 规则增量，lint 计数口径变化 |
| `game-plan-v1.ts` | +18 | schema 增量字段 |

`plan-player-io.ts` 尤其关键：执行器决定每局决策序列，它变了，"同 plan + 同 seed ⇒ 同动作序列"的确定性仍成立，但旧 plan 在新执行器下的行为可能与旧实验记录不一致。

### 提示词也变了

`prompts/` 下 7 个 `.md` 的 mtime 晚于冻结日（2026-11-09 至 2026-11-24），包括 `plan-schema-spec.md`、`mesh-v2-spec.md`、`mesh-authoring.md`、`intent-script.md`、`candidates-author.md`、`harness-protocol-author.md`、`field-reference.md`。

`cli/plan-prompts.test.ts` 有 2026-11-11 与 2026-11-23 两次重钉记录，说明 system prompt 字节确实动过：2026-11-11（t5 受限 prompt 修复批）`678baf312144adee → d708d2167aba3919`；2026-11-23（-07 V2 执行器与提示硬契约批）author 四值再动。

后果：旧实验的 plan 是旧 prompt 写出来的；重跑时模型拿到的系统提示词不同，authoring 质量读数（一次过率、平均尝试数）不可直接对比。

### output/ 不在版本控制内

`.gitignore:47` 忽略 `output/`。所有实验产物都在工作区，随时可能被后续实验覆盖或清理。交接时最该先备份的四个目录：`output/tournament-v40-flash-r4-20261105/`、`output/facility-ab-20260918/`、`output/_audit-tmp/`、`output/tournament-v40-r4-end-audit/`。

## 错误统计与典型案例（§4.3 + Appendix D）

### 两套口径不可相加

| 口径 | 来源 | 计数单位 | 跨 attempt |
|---|---|---|---|
| per-attempt 告警 | `*.harness.json` 的 `issueHistogram` | 每次 attempt 的告警条数 | 重复计 |
| 单树去重 finding | `lintPlan()` 复算（`_audit-tmp/lint-recompute.ts`） | 一棵树的 finding 条数 | 不重复计 |

### 口径 A（去重，推荐引用）

`output/_audit-tmp/lint-recompute.json`：16 棵树、51 条 finding、`err: 0`。

| kind | 条数 | 占比 |
|---|---|---|
| card-face | 35 | 68.6% |
| chain | 12 | 23.5% |
| repetition | 4 | 7.8% |

去数字后只剩 8 个消息桶（22 条 "dice gate above card cost"、12 条 "condition inclusion" 等）。分母是 427 条规则，即每棵树平均 3.2 条 —— 只报总数不报基数会读成"树很脏"。

### 口径 B（per-attempt）

360 份 harness 聚合，author 阶段：`lint 4,539 / cardFace 588 / repetition 789 / sequence 257 / format 125 / closedSet 43 / deadRule 16`；`repetitionFixed 211/789`、`cardFaceFixed 71/588`。

### 成功案例：d5 `global:31`

| 环节 | 文件 | 内容 |
|---|---|---|
| gen1 坏规则 | `output/facility-ab-20260918/plans/d5-r1/single.r1.json` | `when` 只有 `plan.turnFlag.qx_fast == true` |
| gen1 误判 | `d5-r1/…reflection.json` | verdict `keep`，把零命中当成 "INTENTIONAL" |
| gen2 真信号 | `d5-r2/…prompt.txt` | `constraint-miss: {"global:31":18}` |
| gen2 修好 | `d5-r2/single.r2.json` | 加 `self.active.defId != 1202` |
| gen3 归零 | `d5-r3/…prompt.txt` | `constraint-miss: {}` |

诚实标注：命中 19→17 有 -2 回落，模型 claim 承诺 "≥19" 未完全兑现。应双写"thenMiss 归零成立、命中承诺未完全成立"。

### 失败案例：d7 `global:30`

三重失败叠加：规则写得出（`skill_type: elemental_skill`）但该字段无法区分角色，实际反复选中宵宫 1 费零伤战技；gen1 诊断完全正确（"252 hits 全是错配"），但修复把排除条件写进 `anyOf` 析取，恒失效；hit heatmap 把错配记成 54/61/137 次"命中"，反向奖励了它，gen2/gen3 转 `keep` 且理由与事实相反。

文件：`output/facility-ab-20260918/plans/d7-{r1,r2}/single.r*.json`、`output/_audit-tmp/AUDIT-REPORT.md`。

### 最有解释力的一条机制读数

`output/_audit-tmp/mechanical-reporting-audit.md`：author 阶段 repetition 以阻断性 lint 错误交付，`repetitionFixed` = 3/2/2/1 = 100%；reflect 阶段同一检测器以 (heuristic) informational 交付，`cardFaceFixed` = 0/16、`repetitionFixed` = 0/12。同一个检测器，交付形式决定了修复率从 100% 掉到 0。这比任何胜率数字都更能支撑 §4.3。

规模性失败基线：四代 111 个 rule-key 中 86 个（77.5%）字节冻结，每卡组只被触及 3/8/9/5 条（`AUDIT-REPORT.md` 第 0 节）。

### 原始日志在哪

没有 `logs/` 形式的 lint 日志。原文在 per-tree transcript 的 `feedback` 字段（`plans/<unit>/*.transcript.jsonl`）。最大语料是 `output/tournament-48-flash/plans/deepseek-flash/v4.8/`（72 份、135 个 lint 轮次、1,274 条 bullet）。

## Prompt 模板（Appendix B）

三类 prompt 不是三个平行文件：

| 类别 | 权威位置 |
|---|---|
| 初始生成 | `prompts/author-system.md`（65 行）+ 用户消息在代码 `cli/run-plan-author.ts` 的 `buildUserPrompt()` |
| lint 报错修改 | 没有任何 .md，全是 .ts 内联字符串：`run-plan-author.ts`（validate 重试头 / lint 回注头）、`cli/agent-loop.ts`、`cli/run-plan-reflect.ts`、`cli/reflect-strict-repair.ts` |
| 对局回放修订 | `prompts/reflect-system.md`（oracle 臂）/ `reflect-system-engine-only.md`（engine-only 臂）+ 证据段在 `cli/run-plan-reflect.ts` + patch 协议 `prompts/harness-patch-reflect.md` |

装配点：`cli/plan-prompts.ts`（770 行）是唯一入口，`buildVariant()` 填占位符、`planSchemaSpec()` 做嵌套门控（`@@SEQUENCE_FIELDS@@` → `@@V2_INTENT_SPEC@@` → `@@INTENT_SCRIPT@@`）、`formatPromptSidecar()` 落 `<out>.prompt.txt`。

`prompts/` 目录 35 个 `.md`：生成类 4、共享 3、条件片段 11、回放类 5、组合 1（`portfolio-compose/system.md` 走独立 loader）。

few-shot 只有一份：`prompts/examples/fewshot-plan.json`（19.5KB，真实产物 `planId=250190b0c7cd`，MiniMax-M3，红牛牌组，26 rules）。默认不进 prompt，只在 `request_modules{kind:"fewshot_plan"}` 时下发，且有同牌组闸（示例若正是本轮己方牌组就是计划泄漏）。

版本账本在测试常量里，不在目录：`cli/plan-prompts.test.ts` 的 `OFF_BASELINE` / `ON_BASELINE` / `V2_BASELINE` / `PATCH_BASELINE` / `SCRIPT_ON_BASELINE`，共 14 条 sha16。

## 缺口

1. 决策树的 L1/L2/L3 复杂度分级不存在，只有 CostTier / EditScope / deck-analysis L1-L3 三套近似物
2. 任务达成率全仓不存在
3. 分层 pass rate / win rate 不存在
4. lint 首次通过率口径不成立（lint 不阻断）
5. MCTS 作为 `plan:batch` 对手不存在（只 legacy + oracle）
6. 平均修复轮次表无现成，需从 sidecar 派生
7. `main.md` §4.6 的"27 dead rules"与"23 validation errors"两条未定位到源产物，且有实证冲突（该批最大校验失败是 52 problems 且全为 format 类），引用前必须先钉来源
8. `gi-tcg/results/v7-macroplan-benchmark-postmortem.md` 不能放进 §4.3，它全篇无 lint / trace 迭代内容，是强度诊断

## Alternatives considered

**不写交接文档，直接给结论清单。** 排除：本轮检索覆盖六个方向、上百个文件，结论彼此有依赖（编号选择影响全篇术语、重跑判断影响数字取舍），一次性口述会丢失依赖关系。

**写成 L4 口径契约（`docs/contracts/`）。** 排除：口径契约只写现行有效的读数与判定，不承载"哪些数字已过期"这种时序判断；且本批材料大部分是检索定位而非新口径。

**写成 `implemented` 记录。** 排除：没有任何决策被落地，代码未改，实验未重跑，只是把既有事实固定下来供交接。

**直接在 `main.md` 里填 `[TBD]`。** 排除：多数 `[TBD]` 缺的是实验数据，不是文字；在数据未重跑前填字只会把旧口径固化成论文的一部分。

## Consequences

接手者可以先按 §9 的判断决定要不要重跑，再按章节顺序动笔，不必重复本轮检索。

代价是本文会在重跑后部分失效：§3 的数字、§5 的改动清单都是快照。重跑完成后应把本文标为 `archived`，并把可长期复用的部分（编号选择、缺口清单）移入对应章节。

本文不解决"论文最终该引哪批数字"这个问题——那取决于是否重跑，而重跑需要先提交当前工作区或打 tag，否则新旧结果无法归因。
