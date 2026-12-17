# 同名异义消歧与版本口径

本文件承载本仓术语的**同名异义消歧**与**版本口径对照**，与 [terminology.md](terminology.md)（中英配对）、[terminology-zh.md](terminology-zh.md)（纯中文措辞校正）分工：消歧条目不译、只分辨——引用同名术语时必须带域。由 `attribution-glossary.md` 9.9 节拆分而来。

### 9.9 同名异义消歧与版本口径

- **combat-window一词两义** — (a) cw-pipe 的「局部窗口树」= 对 2–4 动作候选窗口做 LLM 赛后分析的管线产物（已冻结 legacy）；(b) attribution-intervention.md / types.ts 的 L1 窗口切片 = 同一行动方在同一 round 内的真决策点序列（state_log_replay 重建）。同名不同物；切片单位的 `shouldSplitSequence` 只是「与 combat-windows 一致」的判据借用。来源：cw-pipe §1/L62-68 vs types.ts:229-231。
- **state_fingerprint 双口径** — (a) cw-pipe 的 session 级口径（非 replay-backed 跨局稳定；跨局稳定形态是 canonical_fingerprint）；(b) §七 types.ts 的 `state_fingerprint` = `window-slices.semanticStateFingerprint`（L1 决策点状态签名）。同名不同口径。来源：cw-pipe §目标/L17-25 vs types.ts:271-272。
- **mirror 三义** — (a) 训练侧 `mirror_v_loss`（schema v3 镜像反对称正则，is_first_player 配对）；(b) 数据侧 mirror matchup / hongniu-mirror（attribution-data-lake.md，牌表逐字节相同的对局）；(c) 测量侧镜像 sanity / 镜像 null（attribution-readings-discipline.md 与协议 v2/v3 的反对称自证）。三者共用「镜像」一词，引用须带域。来源：v31 §F6.D7；W4B §1.1；plans/09-17 L169-180。
- **版本口径四件套（不可混用）** — CORE_VERSION 0.20.5（日志顶层 `v`，见§六）vs 数据版本 v6.6.0（卡面数据）vs nn-bridge 钉的 core 0.20.7 / game v6.3.0（platform gameVersion index 28，NN 词表锁）vs plan-oneshot 的 `context.gameVersion`（进 planId 的起草版本）。来源：§六 CORE_VERSION 条；nn-bridge §1/L18、§2/L36；plans/09-02-game-version-pinning L97。
- **编号冲突（文档群编号不同源）** — plans 文档群的 D1–D6 / G1–G10 / R1–R9 / M0–M3 / P0–P7 / Q1–Q5 / C1–C8 / E0–E3 与本表的 W0–W5、L0–L4、F1–F9（v31 修复项）均不同源。现行跨文档首写统一为 `CostTier.T0–T3`（成本）、`EditScope.T1:leaf / T2:rule / T3:unit / T4:package`（编辑 diff）、`OpeningStage.L0:describe / L1:probe / L2:inject`（opening 处理阶段）、`CausalOp.C1–C8`（因果操作）与 `EvidenceBudget.E0–E3`（证据预算）；`EditArm.A0–A3` 和 `QueryArm.A0–A6` 是实验臂，不是新等级。旧名只保留映射，不做跨轴等号。详见[编号轴与旧名映射决议](records/proposed/architecture/2026-11-08-level-numbering-axes.md)；旧来源：plans/09-21-causal-capability-ladder L16-21。
- **两套隐藏约束（HC vs H）** — HC-01–HC-10（plans/04-08，self-play 数据挖掘的十条战略约束，各带证据强度/优先级 P1–P3）与 H1–H9（v26-hc，可证伪假说族）是两个独立编号体系，主题有重叠（先后手价值 / 支援位 / 手牌质量）但条目互不对应。来源：plans/04-08-hidden-constraints-analysis L76-430 vs v26-hc §1。
- **SPL一词两义** — (a) Strategic Plan Layer（plans/04-24 提案层：声明式分析 → 计划状态机）；(b) v28r 所称「SPL (Strategic Plan Language)」= `src/runtime/plan/` 的核心决策层（替代旧自适应权重），其正式规格文档缺失（v28 缺失文档清单第 1 项）。两处缩写相同、指代演进前后两物。来源：plans/04-24 L85-131 vs v28r §1.2/L31。
- **「window」术语避让** — GamePlanV2 设计刻意避开「window」一词（避免与 gi-ml 的 `aggregate_candidate` 等既有用法混淆）；引用 V2 文档时 window 一律按引擎/切片的含义理解。来源：plans/09-15-strategy-mesh-unification L90-92。
- **勘误：ISMCTS / reward.v3 正式立条** — 两术语在本契约组一至八节 中 grep 零匹配（E/G 两组独立核实），权威定义分别在 v31 §F6 + ismcts-perf + v30 §6（ISMCTS）与 archive/v15-review F1 + v28r §1.2（reward.v3）；本次已在 9.7/9.8 立条。来源：见各条。
- **勘误：value_prediction 出处核验** — 维持「不立条」（见 attribution-readings-discipline.md 的「D 组核验条）；补充更正：该标识符在 gi-agent/docs **全部文档零匹配**（任务简报所称「唯一提及处在 v28-review」不成立），实际唯一出处是源码 `packages/gi-agent/src/learning/rl/training-protocol.ts:135`（`valuePrediction → value_prediction` 列映射）及其测试 `export-dataset.test.ts:65`。来源：grep gi-agent 全包（仅 2 处匹配，均在源码）。
- **oracle一词三义（正交）** — (a) plan:eval 的双oracle模式（nn vs ismcts，τ 含义不同、产物并存不可比，见 9.1）；(b) §八 oracle-free 臂（ISMCTS/NN 回算产物全程不进反思环路的证据卫生边界，`--evidence engine-only` + findOracleArtifacts fail-fast）；(c) §一 branch-Q 作为 NN oracle 退役后的 oracle-free 读数继承者。评估工具口径与证据卫生边界不可混为一谈。来源：nn-bridge §3；plans/08-30-oracle-free-selfevolution-arm L14-32；W1.4 §1。
