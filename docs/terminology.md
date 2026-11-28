# 术语表

本表是本仓**中英配对术语**（English 列非「—」）的唯一真源：「首次出现」指向该术语的定义文件（须逐字含该行 English 形态；解析与取池口径见下方注释），「不要译作」只列本仓实际出现过、但不采用的别名；纯中文术语（无 English 形态）的措辞校正见 [terminology-zh.md](terminology-zh.md)；新增术语先写进对应真源文件，再按同一口径同步到本表。

<!-- 首版草稿，人工修正中：本表只维护中英配对术语（English 列非「—」；纯中文术语的措辞校正见 terminology-zh.md）。「首次出现」必须指向**逐字含该行 English 形态**的文件；候选取池与检查同一文件集（tracked ∪ 未跟踪未忽略），文件里的链接须能从本文件解析；候选多处时**源码（头注/定义段）优先于二手文档**，其次才是 glossary 条目；同一 English 形态落在同一段落的多行属正常，如需更细粒度定位须另立判据；写「—」表示找不到合适归属，需人工补。 -->

| English | 中文 | 首次出现 | 不要译作 |
| --- | --- | --- | --- |
| estimatePotentialAdaptive | 自适应 K | [potential.ts](../packages/gi-agent/src/learning/attribution/potential.ts) | — |
| agentic harness | agentic harness | [plan-oneshot-evidence.md](./contracts/plan-oneshot-evidence.md) | — |
| anchor | 锚点 | [gi-agent-cli.md](contracts/gi-agent-cli.md) | — |
| anchorSpec | 锚点校验 | [run-branch-q-scan.ts](../packages/gi-agent/src/learning/attribution/cli/run-branch-q-scan.ts) | — |
| AnchorAssertionsV1 | 锚点断言 | [attribution-macro.md](contracts/attribution-macro.md) | — |
| AnchorLinkageV1 | 锚点联动读数 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| archive | 压缩归档 | [tournament-rating.md](./contracts/tournament-rating.md) | — |
| attribution | 归因 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | 溯源 |
| attribution pipeline | 归因管线 | [attribution-pipeline.md](./contracts/attribution-pipeline.md) | — |
| attribution READINGS — NOT a strength verdict | 读数强度证据 | [branch-q-scan-section.ts](../packages/gi-agent/src/learning/attribution/branch-q-scan-section.ts) | — |
| author-anchor-check | 锚点断言机检 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| backfill | 回填 | [run-backfill-credit-weights.ts](../packages/gi-agent/src/learning/self-play/cli/run-backfill-credit-weights.ts) | — |
| blunderRate | 错手率 | [eval-game.ts](../packages/gi-agent/src/evaluation/plan-eval/eval-game.ts) | — |
| branch-q-scan | 整局扫描 | [run-branch-q-scan.ts](../packages/gi-agent/src/learning/attribution/cli/run-branch-q-scan.ts) | — |
| BranchQCandidateV1 | 候选读数 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| BranchQReportV1 | 单决策点报告 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| candidate set | 候选集 | [attribution-metrics.md](./contracts/attribution-metrics.md) | — |
| card-face-table | 卡面事实表 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| cf-simulate | 反事实模拟 | [2026-09-19-counterfactual-causal-eval.md](./records/proposed/testing/2026-09-19-counterfactual-causal-eval.md) | — |
| ChainAttributionV1 | L3 链层契约 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| Character Skill Fingerprint | 角色技能指纹 | [v31-f9-character-skill-fingerprint.md](../packages/gi-agent/docs/v31-f9-character-skill-fingerprint.md) | — |
| ci_half_width | 半峰宽 | [chain-probe.ts](../packages/gi-agent/src/learning/attribution/chain-probe.ts) | — |
| clamp | 区间夹取 | [attribution-data-lake.md](./contracts/attribution-data-lake.md) | — |
| coverage | 覆盖率 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | 覆盖度 |
| decision-discipline | 决策纪律集 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| deck-detail-markers | 牌表标签 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| DeckAttributionV1 | L4 卡组层契约 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| DeckFeaturesV2 | 卡组特征协议 | [types.ts](../packages/llm-deck-analyzer/src/features/types.ts) | — |
| declareEnd | 宣布结束 | [plan-schema-spec.md](../packages/gi-agent/src/runtime/plan-oneshot/prompts/plan-schema-spec.md) | — |
| degraded | 降级说明 | [attribution-macro.md](./contracts/attribution-macro.md) | — |
| DeltaPhiRecordV1 | 逐行动 ΔΦ 记录 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| DeviationPolicy | 偏离性策略 | [window-counterfactual.ts](../packages/gi-agent/src/learning/attribution/window-counterfactual.ts) | 偏离性政策 |
| dividend(S) | 二阶交互收益 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| efficiency_check | 效率公理 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| entry | 决策点条目 | [attribution-engine-infra.md](./contracts/attribution-engine-infra.md) | — |
| event-attribution | 事件层 | [run-event-attribution.ts](../packages/gi-agent/src/learning/attribution/cli/run-event-attribution.ts) | — |
| EventAttributionV1 | L0 事件层产物 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| evidence pack | 证据包 | [harness-protocol-reflect-engine-only.md](../packages/gi-agent/src/runtime/plan-oneshot/prompts/harness-protocol-reflect-engine-only.md) | — |
| fallback | 兜底 | [gi-agent-cli.md](contracts/gi-agent-cli.md) | — |
| fallback_report | 兜底统计 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| fallbackPolicy | 兜底策略 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| fallbackRate | 兜底率 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| filler_policy | 补位策略 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| foldMacroToTrace | 声明折叠 | [macro-attribution.ts](../packages/gi-agent/src/learning/attribution/macro-attribution.ts) | — |
| ForcedActionPolicy | 强制策略包装 | [window-counterfactual.ts](../packages/gi-agent/src/learning/attribution/window-counterfactual.ts) | — |
| ForcedStepV1 | 强制回放落点 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| forcing_hit_rate | 强制落点匹配率 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| ForcingSummaryV1 | 逐行动子集强制落点汇总 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| fullDigest | 全量决策点摘要 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| game version pinning | 游戏版本钉扎 | [plan-oneshot-evidence.md](./contracts/plan-oneshot-evidence.md) | — |
| GameAttributionReportV1 | 单局归因报告 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| GamePlanV1 | 决策树计划 | [game-plan-v1.ts](../packages/gi-agent/src/runtime/plan-oneshot/game-plan-v1.ts) | — |
| guardrails | 口径护栏 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| hongniu-mirror | 红牛镜像 | [attribution-data-lake.md](./contracts/attribution-data-lake.md) | — |
| identity | 行动标签 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| intent mesh | 意图网 | [mesh-v2-spec.md](../packages/gi-agent/src/runtime/plan-oneshot/prompts/mesh-v2-spec.md) | — |
| interference | 干扰 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| interleaved | 双方行动交错写入 | [attribution-data-lake.md](./contracts/attribution-data-lake.md) | — |
| isEngineDelegatedPick | 引擎代选判断 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| legal-actions-cache | 合法动作缓存 | [v31-theory-alignment-fixes.md](../packages/gi-agent/docs/v31-theory-alignment-fixes.md) | — |
| LOCO | 替换单卡 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| LOWER BOUND | 下界 | [branch-q-scan-section.ts](../packages/gi-agent/src/learning/attribution/branch-q-scan-section.ts) | — |
| macro-attribution | 宏行动层 | [run-macro-attribution.ts](../packages/gi-agent/src/learning/attribution/cli/run-macro-attribution.ts) | 宏动作 |
| MacroAttributionV1 | L2 宏行动层归因报告 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| MacroUnitV1 | 宏单元 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| mesh-skeleton | 机械骨架推导器 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| mesh-stats | 意图网统计 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| milestone 谓词 | 里程碑谓词 | [action-attribution-spec.md](../packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md) | — |
| mirror | 镜像 | [terminology-disambiguation.md](./terminology-disambiguation.md) | — |
| mirror_v_loss | 镜像反对称正则项 | [v31-theory-alignment-fixes.md](../packages/gi-agent/docs/v31-theory-alignment-fixes.md) | — |
| neverMatched | 未匹配 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| ordinal | 行动序数 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | 行动序号 |
| organizer | 证据整理者 | [plan-oneshot-evidence.md](./contracts/plan-oneshot-evidence.md) | — |
| paired_seed_set | 配对种子集 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| perRuleHits | 规则匹配 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| perRuleThenMiss | 死规则探针 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| pilot.sqlite | 草稿库 | [self-play.w41-hongniu-pilot.json](../packages/gi-agent/examples/configs/self-play.w41-hongniu-pilot.json) | — |
| pipeline | 管线 | [attribution-pipeline.md](./contracts/attribution-pipeline.md) | 流水线 |
| plan-replay | 静态回放 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| plan:arena | 配对竞技场 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| plan:cf-probe | 反事实探针基准 | [2026-09-19-counterfactual-causal-eval.md](./records/proposed/testing/2026-09-19-counterfactual-causal-eval.md) | — |
| plan:gate | 配对胜率闸 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| PlanPlayerIO | 计划执行引擎 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| potential | 势函数 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| PotentialEstimateV1 | Φ 估计契约 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| r_t | 过程奖励 | [action-attribution-spec.md](../packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md) | — |
| rating period | 评分期 | [glicko2.ts](../packages/benchmark/tree-bench/src/glicko2.ts) | — |
| reward.v3 | 奖励契约版本 | [reward-config.ts](../packages/gi-agent/src/learning/rl/reward-config.ts) | — |
| runPairedContinuation | 同种子配对续打 | [potential.ts](../packages/gi-agent/src/learning/attribution/potential.ts) | — |
| salvage | 兜底写入 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| semanticStateFingerprint | 语义状态指纹 | [window-slices.ts](../packages/gi-agent/src/learning/attribution/window-slices.ts) | — |
| shadowedZeroHit | 遮蔽桶 | [oracle-free-harness-metrics.md](../packages/gi-agent/docs/oracle-free-harness-metrics.md) | — |
| shouldDeepen | 追加判据 | [branch-q.ts](../packages/gi-agent/src/learning/attribution/branch-q.ts) | — |
| shouldSplitSequence | 拆分判据 | [window-extractor.ts](../packages/gi-agent/src/learning/combat-windows/window-extractor.ts) | — |
| side-blocked | 块状落库布局 | [inspect-data-lake-weights.ts](../packages/gi-agent/src/learning/self-play/cli/inspect-data-lake-weights.ts) | — |
| sidecar | 旁档 | [attribution-macro.md](./contracts/attribution-macro.md) | — |
| skill_def_id | 技能id | [game-plan-v1.ts](../packages/gi-agent/src/runtime/plan-oneshot/game-plan-v1.ts) | — |
| SPL | 战略计划层 | [types.ts](../packages/gi-agent/src/runtime/plan/types.ts) | — |
| state_fingerprint | 状态指纹 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| synergy | 协同 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| telescoping | 望远镜闭合 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| trace_span | 宏跨度 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| truncatedShapleyPlan | 截断Shapley值 | [macro-attribution.ts](../packages/gi-agent/src/learning/attribution/macro-attribution.ts) | — |
| valueDiff | 胜率差分 | [nn-bridge-integration.md](../packages/gi-agent/docs/nn-bridge-integration.md) | — |
| verdict_strict | 严格判定 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| WEIGHT_FORMULA | 公式镜像 | [credit-weight-reconstruct.ts](../packages/gi-agent/src/learning/self-play/credit-weight-reconstruct.ts) | — |
| window | 窗口 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| WindowCoalitionValueV1 | 单联盟配对估值 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| WindowDividendEntryV1 | 二阶交互红利读数 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| WindowDividendReportV1 | L1 层报告 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| WindowSingleReadingV1 | 单步读数 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| WindowSliceSetV1 | 输入契约 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| WindowSliceV1 | 窗口切片 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| WindowStepV1 | 窗口内单步 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| zero_perturbation | 零扰动对 | [run-macro-attribution.ts](../packages/gi-agent/src/learning/attribution/cli/run-macro-attribution.ts) | — |
| ΔΦ | 沿轨迹势差 | [types.ts](../packages/gi-agent/src/learning/attribution/types.ts) | — |
| π_plan | 计划侧策略 | [attribution-intervention.md](./contracts/attribution-intervention.md) | — |
| π_ref | 参照策略 | [action-attribution-spec.md](../packages/gitcg-theory/gi-tcg/framework/action-attribution-spec.md) | — |
| σ_d | 逐种子差分标准差 | [attribution-metrics.md](./contracts/attribution-metrics.md) | — |

纯中文术语（无 English 形态）的措辞校正见 [terminology-zh.md](terminology-zh.md)。
