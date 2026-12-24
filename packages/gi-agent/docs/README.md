# gi-agent 文档索引

> 当前阶段：V31 + plan-oneshot 主线的实验期 · 最近整理：2026-10（本索引与 `docs/` 实存文件逐项对齐）

目前仍长期处于开发阶段，关于开发相关的说明参阅 [development](../../../docs/development/README.md)。

我已将部分包发布至 npm，使用例可参考 [Stackblitz 演示](https://stackblitz.com/edit/gi-tcg-example?file=src%2Fmain.js)。

---

## 🟢 活跃文档（保持 / 在用）

| 文档 | 主题 |
|------|------|
| [README.md](./README.md) | 包概览（索引即本文件） |
| [combat-window-pipeline.md](./combat-window-pipeline.md) | LLM 对局日志 → 局部窗口树 → 离线验证 → branch-eval 一阶段种子树管线。**状态（2026-09-15）：已冻结 + 标注 legacy，不删不改**——显式网栈（本生产线 + MCP `FragmentResolver` 的运行时遍历）无语料、上游 digest 通道从未接通；处置决定（冻结而非删除的四条理由）与替代形态 GamePlanV2 的 `intent` 层见 [plans/2026-09-15-strategy-mesh-unification.md](../../../docs/records/archived/architecture/2026-09-15-strategy-mesh-unification.md) §10 |
| [standalone-mcp-windows-startup.md](./standalone-mcp-windows-startup.md) | Standalone MCP Windows 启动指南 |
| [nn-bridge-integration.md](./nn-bridge-integration.md) | 外部闭源 NN 参照实现（clean_genius_AI PPO checkpoint）接入交接：资产/架构/用法/实测/限制 |
| [oracle-free-harness-metrics.md](./oracle-free-harness-metrics.md) | oracle-free harness（plan-oneshot engine-only 臂）错误模式检测/兜底/计数口径与产物 schema：trace 汇总、batch summary、反思证据锚点、harness 行为计数、patch 静态回放断言、消融判据、pattern-stats 报告 schema、已知计数偏差 |
| [v3-offline-integration.md](./v3-offline-integration.md) | V3 演化管线**离线端到端**验收：`v3-smoke-inputs` 夹具构造器、loopback 假端点、真 author/batch/metrics/reflect/rewrite/gate 的串法；输入目录与运行期产物契约；离线与限额实战的机械隔离（`endpoint-insecure` / `pricing-missing`）；单价复核纪律 |
| [testing-existing-credentials.md](./testing-existing-credentials.md) | 测试中复用已有凭据：环境变量与包根 `.env` 回填的优先级、`loadDotEnvFallback` 调用点与解析规则、`binding`/V3 子进程的显式凭据边界、测试用法与费用/安全纪律 |
| [V3 对局策略审查与改进方案](./v3-strategy-review.md) | General 与 Single 的执行顺序、512 对重放结果、独立策略与逐对手采纳提案、等预算消融实验 |
| [character-design-plan.md](./character-design-plan.md) | 自主中间指标实验提案：现有计划字段与开局机制证据、指标质量评估、种子隔离和三臂对照 |
| [closed-expression-component-plan.md](./closed-expression-component-plan.md) | 封闭表达式组件：现有条件、V2 意图与脚本状态、加权分、机制端点与核心查询的复用边界；JSON AST、类型、求值核心实现与后续接入设计 |
| [GamePlanV1 反思回放抽样](./reflect-replay-sampling.md) | 反思模型如何选取对手组、整批对局与决策行，以及如何区分统计局数和可读记录数 |
| [ismcts-selfplay-perf-optimizations.md](./ismcts-selfplay-perf-optimizations.md) | ISMCTS 自对弈采样加速方案（草案 v2，依 2026-06 代码核查重写；排除降搜索质量的方案） |
| [capability-gap-audit-plan.md](./capability-gap-audit-plan.md) | 能力差距排查方案（引擎 / 卡牌数据 / LLM 管线）：待执行的方法与分工，不是对当前行为的描述 |
| [capability-gap-remediation-plan.md](./capability-gap-remediation-plan.md) | 能力差距修复方案与执行清单（**已按 2026-10-23 确认结果执行**，结论与读数归 `docs/records/implemented/testing/2026-10-23-capability-gap-audit.md`） |
| [generalization-readouts.md](./generalization-readouts.md) | 泛化性读数口径：G1 规则复现率（条件关联的 split-half 稳定性、`Δ_A−Δ_B` 自身区间、跨局标签置换零分布、A/B 各 ≥8 匹配的分母规则）与 G4 骰面组成位移（首回合首次 roll 的 15 格分层、seen/unseen 对比、样本不足 n/a） |
| [harness-mechanism-audit-plan.md](./harness-mechanism-audit-plan.md) | Harness 机制使用与有效性核查计划：按五类策略缺陷核查机制是否存在、是否进入主流程、是否影响采纳、是否有强度证据；不预设任何机制缺失 |

## 🧭 版本演进（v26–v31）

| 文档 | 主题 |
|------|------|
| [v26-ai-architecture-recommendations.md](./v26-ai-architecture-recommendations.md) | V26 AI 架构建议（transition-based 决策链路） |
| [v26-hidden-constraints-validation-plan.md](./v26-hidden-constraints-validation-plan.md) | V26 9 个隐藏约束假说 + 验证方案 |
| [v27-transition-constraints-formalization.md](./v27-transition-constraints-formalization.md) | V27 形式化方案：Transition State/T/V_T + H1-H9 完整伪代码 |
| [v27-prompt-for-gpt.md](./v27-prompt-for-gpt.md) | V27 投喂 GPT 的问题描述 |
| [v28-answers-to-prompt.md](./v28-answers-to-prompt.md) | V28 答 prompt |
| [v28-gi-agent-ml-review-and-improvement-plan.md](./v28-gi-agent-ml-review-and-improvement-plan.md) | V28 gi-agent + gi-ml 审查与 12 项实施任务清单 |
| [v28-prompt-for-qwen.md](./v28-prompt-for-qwen.md) | V28 投喂 Qwen 的修复指令 |
| [v29-transition-scoring-deep-dive.md](./v29-transition-scoring-deep-dive.md) | V29 transition scoring 深入 |
| [v30-feature-free-learning-plan.md](./v30-feature-free-learning-plan.md) | V30 免特征学习计划（gi-agent + gi-ml + data + core，阶段 1-3 已交付） |
| [v31-theory-alignment-fixes.md](./v31-theory-alignment-fixes.md) | V31 理论与实现对齐的逐项修改方案（F1 反应增伤、F3 观测维度、F4 风险项、F5 K_now 拆分、F6 ISMCTS+Determinization、F7 知识源分层、F8 采样性能）；`pnpm check` 清零经过亦记于此 |
| [v31-f9-character-skill-fingerprint.md](./v31-f9-character-skill-fingerprint.md) | V31 F9 角色技能指纹（CSF）：消除 OOD 角色词表阶梯的结构性方案（设计 → **已实现**） |

## 📋 计划与规格（正文在仓库根 `docs/records/`）

表内左列保留迁移前的 `plans/` 文件名，**链接目标是迁移后的实际位置**（`docs/records/{proposed,implemented,archived}/…`）；本包 `docs/` 下已无 `plans/` 目录。

| 文档 | 主题 |
|------|------|
| 云端训练服务器规格 | 已移至 [docs/cookbook/cloud-server-spec.md](../../../docs/cookbook/cloud-server-spec.md) |
| [plans/2026-03-16-llm-deck-analyzer-v2-feature-spec.md](../../../docs/records/proposed/feature/2026-03-16-llm-deck-analyzer-v2-feature-spec.md) | LLM deck analyzer v2 功能规格 |
| [2026-11-10-decision-value-and-counterfactual-routes.md](../../../docs/records/proposed/feature/2026-11-10-decision-value-and-counterfactual-routes.md) | V4.0 r4 决策收益问题证据与候选改进：尾盘收益兑现、主动换人组合、路线多步反事实与 portfolio 采纳检查（待评审，未实施） |
| [plans/2026-04-08-hidden-constraints-analysis.md](../../../docs/records/archived/feature/2026-04-08-hidden-constraints-analysis.md) | 隐藏约束分析 |
| [plans/2026-04-24-skill-to-execution-gap.md](../../../docs/records/proposed/architecture/2026-04-24-skill-to-execution-gap.md) | 技能-执行 gap 分析 |
| [plans/2026-08-21-one-shot-gameplan-benchmark.md](../../../docs/records/archived/testing/2026-08-21-one-shot-gameplan-benchmark.md) | One-shot 决策树长程规划 benchmark：GamePlanV1 / PlanPlayerIO / plan_trace / oracle 回算 / 反思管线组件设计 |
| [plans/2026-08-23-plan-oneshot-audit-fixes.md](../../../docs/records/archived/bug-fix/2026-08-23-plan-oneshot-audit-fixes.md) | plan-oneshot 审计修复 |
| [plans/2026-08-28-agentic-plan-harness.md](../../../docs/records/archived/feature/2026-08-28-agentic-plan-harness.md) | agentic 起草/反思循环 harness：协议、模块预算、harness 行为统计 |
| [plans/2026-08-29-why-llm-plan-weaker-than-nn.md](../../../docs/records/archived/testing/2026-08-29-why-llm-plan-weaker-than-nn.md) | LLM 决策树 vs NN 主实验日志：根因分析、A-D 分级改进、GLM/qwen 迭代全记录、失误构成、运行坑（§9）、轨线作图工具指针、威胁语汇专项（§10：opp.threat.* 字段落地 + 采用率验证四轮 + roundT3/T5/T6 雷鹤臂兑现、误报校准与 lethalP 判别力检验）、水债线体系认知与 combo 落地检验（§11：roundT7 召唤引擎死映射确诊与点火、9:1）、harness 基建治理（§12：fallback_report 覆盖率护栏双臂默认注入、plan:validate known_deck 解码修复、tsc 416→0 清零与 console 全局泄漏根因） |
| [plans/2026-08-30-oracle-free-selfevolution-arm.md](../../../docs/records/implemented/process/2026-08-30-oracle-free-selfevolution-arm.md) | 无 oracle 自进化臂（engine-only evidence）实施方案（**已落地**）：泄漏通道切断、剩余信号清单、交叉卡组对手补偿（含验证子实验）、护栏与三臂对照设计 |
| [plans/2026-09-02-game-version-pinning.md](../../../docs/records/archived/feature/2026-09-02-game-version-pinning.md) | 游戏版本钉扎正式设计（**设计定稿 + 已实现**）：V0 执行链 → V1 起草/校验/反思消费 → V2 编排贯通；共享工具 `src/runtime/plan-oneshot/version.ts`；与两层 portfolio 为增量关系 |
| [plans/2026-09-02-two-layer-portfolio.md](../../../docs/records/archived/feature/2026-09-02-two-layer-portfolio.md) | 两层决策树（General + Single）portfolio 正式设计（**设计定稿，Phase 5 / G10**）：把 TEMP 双层 gap-analysis §0 的 D1–D6 拍板落为正式设计，§5 为实现契约 |
| [plans/2026-09-03-verifier-selected-selection-loop.md](../../../docs/records/archived/feature/2026-09-03-verifier-selected-selection-loop.md) | 验证器选择监督与候选选择器回路（arXiv 2608.18324 迁移设计）：治理记录同构映射、候选池 + 机械选择器未实现项、harvest/holdout 分区、配对统计与 信号余量预检、出处标注（待评审） |
| [plans/2026-09-03-cross-model-rating-tournament.md](../../../docs/records/archived/testing/2026-09-03-cross-model-rating-tournament.md) | 跨模型卡组锦标赛与排位分体系：Glicko-2 排位榜、跨代轨迹、克制热图与 spinning-top 诊断（设计定稿，待实现） |
| [plans/2026-09-03-llm-evidence-organizer-eval.md](../../../docs/records/archived/testing/2026-09-03-llm-evidence-organizer-eval.md) | LLM 证据整理式执行评估（organizer）：提及/实践/错位三任务的信息启用清单、基准取舍（禁人工标注 / 禁 MCTS / 禁 NN）、补采与写入文件的改动清单、organizer 输出协议（设计定稿，待实现） |
| [plans/2026-09-03-integrated-roadmap-selection-organizer.md](../../../docs/records/archived/process/2026-09-03-integrated-roadmap-selection-organizer.md) | 整合路线图：验证器选择回路（闭环内补"选"，待评审）× organizer 执行评估（闭环外补"看"，定稿）——五处重叠改动合并、跨案边界纪律、统一四期实施顺序（设计整合稿；2026-09-05 起 Phase 2 挂起） |
| [plans/2026-09-05-tournament-execution-plan.md](../../../docs/records/archived/process/2026-09-05-tournament-execution-plan.md) | 四模型小型锦标赛执行方案：5 版本环境×各 8 热门卡组（summoners-decks 源、版本钉扎）、每格 15 局、R9 own-generations 证据（含跨模型）、跑到饱和定论文 R、赛程锚点不做、round19 式 --anchor 起草复验、organizer 试点（deepseek-v4-flash-vision-exp）、A 案挂起——基建→基本可用性检查→正赛→锚点→organizer 五阶段执行计划（2026-09-05 拍板，实现规格见 impl-spec-0..5） |
| [plans/2026-09-05-impl-spec-0-overview.md](../../../docs/records/archived/process/2026-09-05-impl-spec-0-overview.md) | 实现规格总览：五工作包（WP1 锦标赛管线 / WP2 写入端 / WP3 分析绘图 / WP4 organizer / WP5 锚点复验）依赖图、共享约定（pnpm+gnx、env 注入、fail-fast 纪律）、已核实代码锚点索引 |
| [plans/2026-09-05-impl-spec-1-tournament.md](../../../docs/records/archived/feature/2026-09-05-impl-spec-1-tournament.md) | WP1 锦标赛管线：tournament.json 契约与校验（含 `traceSignatures` 签名模式）、model-tournament.ts 八子命令（author/evolve/battle/pipeline/export/analyze/status + archive 冷代次压缩归档：pair 级 tarball、链批默认保留、上游 evolve 闸、tarball 校验后才删、恢复 = tar -xzf；**2026-09-05 追加 pipeline「生成即赛」§4.7**：LLM producer 与 battle 调度器并发（`tournament-scheduler.ts` 注入式核心 + 单测），manifest 组装内联到每 di 调用全齐即触发，drain 后仍 not-ready 的批记「依赖未就绪」失败、r≥1 前置校验上一代 battle 全 done）、own-generations 证据适配器（视角翻转规则、三级 link fallback）、目录布局与幂等续跑、基本可用性检查十项验收（**已实现**：Mock-LLM 全管线基本可用性检查十项全过，验收记录 [../smoke/ACCEPTANCE.md](../smoke/ACCEPTANCE.md)；**2026-09-05 追加：lean trace 签名指针化 + evidence 硬链接兜底已实现**） |
| [plans/2026-09-05-impl-spec-2-write-side.md](../../../docs/records/archived/feature/2026-09-05-impl-spec-2-write-side.md) | WP2 写入端补采：mutation 流连接（确定性红线：同 seed trace 逐字段一致）、replay-report 写入文件、HarnessStats issue 直方图+被拒留档、P3-1 跨代聚合脚本（**已实现**：scripts/ops/aggregate-generations.ts） |
| [plans/2026-09-05-impl-spec-3-analysis-plots.md](../../../docs/records/archived/feature/2026-09-05-impl-spec-3-analysis-plots.md) | WP3 分析绘图：ratings-history 逐 period 导出、coverage 统计与无对局格元数据、spin-top 稠密子块过滤、matplotlib 五图（trajectory/improvement/heatmap×2/spintop，uv + matplotlib≥3.8）（**已实现**） |
| [plans/2026-09-05-impl-spec-4-organizer.md](../../../docs/records/archived/testing/2026-09-05-impl-spec-4-organizer.md) | WP4 organizer：证据导出器 plan:organize-export（放宽口径五件产物）、三任务编排（注入式双 env ORGANIZER_*）、报告 schema 与条目级校验、单 run 试点人工校准（件 1-3 代码已落地 2026-09-05：plan:organize-export + scripts/ops/organize-run.ts + scripts/ops/organizer-report.schema.json；件 4 试点待真实对局数据） |
| [plans/2026-09-05-impl-spec-5-anchor-experiment.md](../../../docs/records/archived/testing/2026-09-05-impl-spec-5-anchor-experiment.md) | WP5 锚点复验：round19 同型双臂（ctrl 直起草 vs --anchor 两阶段）+ 三对抗矩阵（ctrl/anchor 参照实现 + 臂对臂）、coverage/fallback/战绩读数、结论回写规则（**已实现**：scripts/ops/anchor-experiment.ts；实验运行待 API 凭据） |
| [plans/2026-09-06-pipeline-handoff.md](../../../docs/records/archived/process/2026-09-06-pipeline-handoff.md) | pipeline「生成即赛」交接文档：功能主体**已实现**，剩余 = 失败路径 e2e 最后两步确认（§4）——**明确要求不要重写已有实现** |
| [plans/2026-09-07-anchor-exp-4model-status.md](../../../docs/records/archived/testing/2026-09-07-anchor-exp-4model-status.md) | 四模型锚点实验的进度 / 参数问题 / 行动方案（**实验已完成并归档 2026-09-07**，结论见文末「归档结论」）；临时交接文档，问题解决后可归档或删除 |
| [plans/2026-09-07-reflect-evidence-gap.md](../../../docs/records/proposed/bug-fix/2026-09-07-reflect-evidence-gap.md) | 已知限制记录：reflect 证据通道 + 锦标赛赛程维度（2026-09-08 两次追加：赛程差距与候选功能决定稿、卡面校核数据源更正）；来源 = 锚点实验 `output/anchor-exp-v40/` + r1 单树迭代分析 + 锦标赛组件核对 |
| [plans/2026-09-09-candidates-single-session-ab.md](../../../docs/records/archived/testing/2026-09-09-candidates-single-session-ab.md) | 候选制单对话流程改造与 A/B 复测：单对话分轮起草 + must-differ 机检 + skill_def_id 精确技能区分；聚合 35.8%→48.75%（2 胜 2 负 2 平），结论软化不翻转；预留问题「候选-挑选流程是否额外获取判断力」；锚点首轮合规指标（attempts/firstAttemptIssues）落地 |
| [plans/2026-09-09-tournament-per-provider-llm-concurrency.md](../../../docs/records/archived/feature/2026-09-09-tournament-per-provider-llm-concurrency.md) | 锦标赛 LLM 并发按供应商分桶（**已实现，2026-09-09**）：全局池队头阻塞与限速不可表达两缺陷、`TournamentModel.concurrency` 可选字段 + 分桶池方案、Mock-LLM 基本可用性检查不回归验收 |
| [plans/2026-09-09-tournament-remaining-tests.md](../../../docs/records/archived/testing/2026-09-09-tournament-remaining-tests.md) | 锦标赛剩余测试项交接（新对话执行，范围 = deepseek/qwen，hy3 弃测、赛程变体不测）：archive 真跑+恢复演练 / organizer 真实数据试点 / full trace 注入验证；附机制级待修发现四条（digest 自锁、回放断言空转、revise 错靶、reason 漂移）与环境须知 |
| [plans/2026-09-10-formal-experiment-plan.md](../../../docs/records/proposed/process/2026-09-10-formal-experiment-plan.md) | **离线决策树自进化正式实验的唯一入口文档**（基座全部验证完毕，可开跑）：研究问题、臂设计、对局与种子规程、指标与统计口径、逐代操作手册、校准护栏、产物布局、记录模板；历史依据只给指针不复述 |
| [plans/2026-09-11-pattern-stats-and-compression-prompt.md](../../../docs/records/archived/feature/2026-09-11-pattern-stats-and-compression-prompt.md) | 决策树冗余模式统计与压缩提示词设计（**已实现，2026-09-11**；**双臂对照已验证 2026-09-13**）：output/ 全语料实证（跨 phase 逐字复制 11.8~17%、克隆家族覆盖 37.5~63.3%、id 自冗余 98~99.5%、reason 跨代 +73~83% 膨胀）、pattern-stats 纯函数 + plan:pattern-stats CLI + fields-lint "repetition" kind + reflect `# Repetition stats` 注入段、author/reflect/patch 三处提示词追加文案；§6 记录 2026-09-11 基本可用性检查臂机制反噬修正与 **2026-09-13 双臂对照**（compression-ab2 真 A/B：A 起草期决定性生效 / B 反思期去重生效 / C 回归闸通过 + author 旁档、thenMiss 三分、扁平 plans 分桶三项落地）；§7 遗留批（消融判据 constraint 口径 / author lint 回注贯通）+ i18n 最后阶段（prompt 统一英文、OFF_BASELINE 三次重钉、`` $` `` 替换 bug）+ **交接待办清单（新对话入口）** |
| [plans/2026-09-14-single-model-cross-deck-tournament.md](../../../docs/records/archived/testing/2026-09-14-single-model-cross-deck-tournament.md) | 单模型 × 跨卡组锦标赛（**已实现赛程扩展，实验运行中**）：4.8.json 带 deckName 的 8 副卡组 × `deepseek-flash` × 四轮演进；赛程差距弥合 = `schedule.selfCross`（同模型同代 di≠dj，D(D−1) 格/代含 r0；`models` 放宽到 ≥1 且单模型必须显式声明）+ export 自对局只进卡组级视图；own-generations 证据天然覆盖 selfCross 批（交叉对手证据）；**环路外测量族 M0/M1/M2/M3**（`measure/` 根 + 独立种子基，不进证据）；参数、运行手册、读数与限制见文 |
| [plans/2026-09-15-strategy-mesh-unification.md](../../../docs/records/archived/architecture/2026-09-15-strategy-mesh-unification.md) | 策略网统一设计：GamePlanV2 intent 层（在 plan-oneshot 内实现网状策略）（**设计提案 v0.1，未实现**）：依据 = 显式网栈（combat_window_plan schema / `FragmentResolver` / combat-windows 生产线 / v26 评审，全部 file:line 核验）＋ 隐式网栈（GamePlanV1 / PlanPlayerIO / portfolio / 测量含义，含 11 条代码级更正），模型依据 `deepseek-flash` + r8 capstone |
| [plans/2026-09-17-decision-precision-progress.md](../../../docs/records/proposed/process/2026-09-17-decision-precision-progress.md) | **决策精度攻坚总账（单一入口：进度 + 待办）**：六阶段（审计 → bundle A/B → 单条款拆分 → 协议 v2 树级方差 → 牌表标记注入 + `#skill defId` 错配修复 → 标记 A/B）的硬结论、代码开关现状（`--decision-discipline` / `--deck-detail-markers` 默认值 + 字节兼容性）、实验产物索引、P0–P3 待办与验收标准（P0-1/P0-2/P0-3/P1-2/P1-3/P2-4① 已完成）、八条口径陷阱（零收益判据三式与污染面 / 单树 32 局不可用 / d7 平局黑洞 / 参考树同源 / off 臂不再逐字节 / 环境坑 / 不可复核断言纪律 / 反向批配对读错文件） |
| [plans/2026-09-19-cost-modification-transmission-plan.md](../../../docs/records/archived/feature/2026-09-19-cost-modification-transmission-plan.md) | 费用修正（减费/增费/无效化）传递链路扩展调查与实现方案（**提案**，只读调查 + 设计，不含代码改动）：范围 = plan-oneshot harness × `packages/core` 引擎 × `packages/data` 数据 |
| [plans/2026-09-19-counterfactual-inference-eval-plan.md](../../../docs/records/proposed/testing/2026-09-19-counterfactual-inference-eval-plan.md) | 反事实推断方案（**提案，未实施**）：LLM 自主反事实推断 + 反事实推断能力评测；对齐口径文档 §11（`game_state_log.e` 消费方未落地）、§8（thenMiss 类修订恒 ineffective/no-target）、§5.7d（可证伪断言落不到可观测量）三处差距 |
| [plans/2026-09-19-mechanism-transmission-audit.md](../../../docs/records/proposed/bug-fix/2026-09-19-mechanism-transmission-audit.md) | 全机制传递审计：`packages/data/src` 全仓 DSL 动词（~200 种）× plan-oneshot 三面（author 起草 / fields 可写 / digest·trace 证据归因）；方法 = 机械动词清单 → 四族并行只读审计，**全部结论带文件:行号** |
| [plans/2026-09-21-causal-capability-ladder.md](../../../docs/records/proposed/testing/2026-09-21-causal-capability-ladder.md) | 因果能力阶梯（C1–C8 操作 × E0–E3 证据预算，**设计定稿待评审**）：按「模型必须做对哪一步操作」细分能力剖面而非单一总分；含 C5 归因诊断（扰动裁决）与 C6 可识别性判据 |
| 前瞻规划文献调研 | 文献笔记，已移至 [paper-scout/analysis/](../../gitcg-theory/paper-scout/analysis/lookahead-planning-literature.md) |
| [plans/2026-09-30-intent-option-sequences.md](../../../docs/records/archived/feature/2026-09-30-intent-option-sequences.md) | 方案 B（intent script 宏行动序列，**P1/P2/P3 已实现并终审**）：GamePlanV2 intent 层增 `script` 键（有序步 + checkpoint + 四策略值 + after_exhausted/restart）、`intent:<id>:script:<k>` 归因、validate #13–#21、`revise_script` op、脚本骨架推导器 + comboLines 编译器、fields-lint ⑩ 类；实验证据链：A/B 双模型 0/27 零采纳 → 强制探针 6/6（意愿问题）→ 骨架臂 2/3 → 叠加臂让位 72%→48%（残余 = 骰费经济性，表达层触顶） |
| [plans/2026-09-30-route-a-gated-search.md](../../../docs/records/archived/feature/2026-09-30-route-a-gated-search.md) | 路线 A（门控搜索，**P0 已实现，2026-09-30 起暂停**）：执行期高风险决策点调引擎精确 ISMCTS（searchGate 四触发 / anytime 预算 / 从不抛错接管树兜底）、trace `search?` 增量键、plan:batch config 通道；零 LLM 验证：P0 −29.2pp（预算截断+叶值无信息）→ P1 预算修复后与纯树对照同值（框架洗清）；**复活入口 = 先接合格叶值**（neural leaf / StateEvaluator 折算），判据 topQ 离开 0.5 |
| [plans/2026-10-03-spend-planner.md](../../../docs/records/implemented/feature/2026-10-03-spend-planner.md) | 剩余回合资源规划器（spend-planner）实施方案（**已落地**）：含 §0.5 四路并行只读审计的实现前勘误 |
| [plans/2026-10-08-arena-matrix-to-meta-solver.md](../../../docs/records/proposed/testing/2026-10-08-arena-matrix-to-meta-solver.md) | arena 两两矩阵 → 混合均衡：meta-solver / exploitability 现状核查与最小落地（**设计草案待评审；零新对局**）：核查 `plan:arena` 已有矩阵与 BT 汇总、指认 meta-solver 与 exploitability 两个差距、三步落地（S1 只读导出矩阵 / S2 精确纳什 + BT-top 可利用度对照 / S3 LLM 行为·匿名双臂对接 llm-bench-plan T4） |

## 🔴 已归档（archive/）

`docs/archive/` 下已无正文文档：V5–V25 时期的 26 篇历史文档按记录层（P5）迁移全部迁入 [docs/records/archived/](../../../docs/records/archived/)，封印、不再维护；`docs/archive/` 只留一个目录说明 [archive/README.md](./archive/README.md)。

这些文档**不反映当前代码状态**，只在追溯旧结论时按需查阅；如需更正，走「新记录引用旧记录」，不改原文。

## 🛠 引擎开发文档

引擎层文档（state、process、io、log、query DSL、card data definitions）在仓库根目录 [docs/development/](../../../docs/development/) 中维护，本包不再保留副本。

## 推荐阅读路径

| 目的 | 顺序 |
|------|------|
| 项目当前状态 | README → v31-theory-alignment-fixes → v31-f9-character-skill-fingerprint |
| 架构演进脉络 | v26-ai-architecture → v27-transition-constraints → v28-answers → v29-transition-scoring → v30-feature-free-learning-plan → v31-theory-alignment-fixes |
| 局部窗口树管线（已冻结） | combat-window-pipeline |
| 训练入口 | README → v28-prompt-for-qwen → v30-feature-free-learning-plan |
| plan-oneshot / oracle-free 管线口径 | oracle-free-harness-metrics → [plans/2026-08-30-oracle-free-selfevolution-arm](../../../docs/records/implemented/process/2026-08-30-oracle-free-selfevolution-arm.md) |
| 能力差距（引擎 / 数据 / LLM 管线） | capability-gap-audit-plan → capability-gap-remediation-plan |
| 引擎开发 | 仓库根 docs/development/ |

## 目录结构

```
docs/
├── README.md                              ← 你在这里（本文件即索引）
├── combat-window-pipeline.md              ← 已冻结（legacy）
├── oracle-free-harness-metrics.md         ← plan-oneshot 计数口径与产物 schema
├── nn-bridge-integration.md               ← 外部 NN 参照实现接入
├── standalone-mcp-windows-startup.md
├── ismcts-selfplay-perf-optimizations.md
├── capability-gap-audit-plan.md  capability-gap-remediation-plan.md
├── v26-*.md  v27-*.md  v28-*.md  v29-*.md
├── v30-feature-free-learning-plan.md
├── v31-theory-alignment-fixes.md  v31-f9-character-skill-fingerprint.md
├── generalization-readouts.md             ← G1/G4 泛化性读数口径
├── archive/                               ← 仅目录说明；正文已迁 docs/records/archived/
└── images/
```

计划与规格不再放在本包 `docs/plans/`：按记录层（P5）纪律统一收在仓库根 [docs/records/](../../../docs/records/)（`proposed/` / `implemented/` / `archived/` 按性质分目录）。
