# Agent Note: 未完成事项总账：四会话文档整合（2026-11-08 建立，2026-11-10 核销）

Status: proposed —— 56 项全部核销（B2 于 2026-11-09 先行关闭，其余 54 项于 2026-11-10 核销，B11 于 2026-11-10 收尾）；当前 0 项 open；工作区整体未提交

> **用途**：把四个会话（102f6c61 / 112d4cfe / 686a1321 / 17ea6003）涉及文档中「所述内容未实现」与「所述内容未验证」的事项收在一处。核销后本表只承担两件事：记录仍未解决的事项（当前 0 项），以及给已核销项留可追溯的落点。
> **本文不写**：执行顺序、优先级、时间估计。
> **状态取值**：`open`（未动手）｜`in-progress`（有会话在做）｜`closed`（已落地，条目在本表只留一行指针）。
> **核销纪律**：closed 项的正文（缺什么、证据命令、读数）不再保留在本表；落点必须是仓库里可打开的现行记录、契约或代码文件，运行产物留在 `output/` 并以行内 code 记录路径。历史失败与替代关系保留：t13（A6 旧 root 不可 export）由 t35 的路线 A 决议替代；t14（A4 占位）与 t15（F4 占位）取消，分别由 t36 与 t37 完成；t13 的 64 格 / 896 局逐局产物与阻断证据原样留在 `output/_a6-runner`，不重跑、不重算。
> **证据要求**：每条必须带可复跑的命令或产物路径；写不出来就标 `open` 并注明「缺可复现证据」。

---

## 1. 判读口径

三类事项分开记，不要混：

- **未实现**：文档所述能力、机制、产物在代码里不存在，或只落一半（要写明缺哪一块）。
- **未验证**：文档是核查计划/审计清单，或断言了读数但仓库没有对应的已跑通产物或验收记录。
- **文档失真**：文档写「待办」而代码已落地（反向），或状态行过期、口径超前于实现。这类不需实现，只需订正。

不计入本表的：L8 纯文献摘要（`packages/gitcg-theory/paper-scout/papers/**`）、某次运行的产物报告（`packages/gi-agent/output/**`）、纯索引与术语表。

### 1.1 证据强度：grep 零命中不等于未实现

本表建立时的多数条目以「某符号 grep 零命中」为证据。该证据只能证明名字没被用过，不能证明能力不存在。整合期间出现过两类反例：用「机会节点/混合策略/PSRO」搜得零命中，换「概率化」后找到已落地的 `opp.threat.lethalP` 与 `opp.hand.hasCardP`；用 `find -iname '*rerun*'` 得到 16 条像重跑产物的路径，逐条打开全是路径名巧合。

因此证据按三级读：**①全库穷举**（如 `package.json` 的 `plan:*` 名册、具体文件不存在）最强；**②按 schema/常量搜**（如 `frozen-plan-rerun-report/1`）较强；**③按概念名 grep 零命中**最弱，需换词复核。本表核销时以「落点文件存在 + 交付任务报告里的命令与退出码」为准。

---

## 2. 已核销（按组，56 项）

每行的「交付任务」是团队任务号（任务报告含当时的命令、退出码与读数）；「落点」是现在能打开的依据，优先实现记录或现行契约，其次代码与产物路径。

### 2.1 A 组（泛化性与测量，7 项）

| ID | 交付任务 | 落点 |
|---|---|---|
| A1 | t9 + t30 | `generalization-stats.ts`（切半按 seed 簇、复现判据、分母规则、簇级置换）；输入生产者 `generalization-input.ts` 与 `cli/run-plan-generalization.ts`；读数口径 [generalization-readouts.md](../../../../packages/gi-agent/docs/generalization-readouts.md) |
| A2 | t12 | 首次真实 `plan:rule-ablation` 产物 `output/rule-ablation-a2-20261109/report.md`（4 条预注册候选、Bonferroni α=0.0125、每臂 30 seed × 2 座次 = 60 局） |
| A3 | t9 + t30 + t33 | `dice-stratum.ts`（输入旁档 schema `plan-dice-stratum-input/1` 与报告 schema 分家）；初始骰面只取首个 `rerollDice` 的决策前快照；口径同上 |
| A4 | t36 + t37 | 上游生产者 `frozen-rerun-rows.ts` + CLI `scripts/ops/frozen-rerun-rows.ts` + 输入样例 `examples/frozen-plan-rerun.example.json`；契约 [seed-pools.md](../../../contracts/seed-pools.md)「冻结 plan 样本外重跑」；真实重跑产物 `output/a4-frozen-rerun-20261109/frozen-plan-rerun.report.json` |
| A5 | t10 | `scripts/ops/plan-iterate.ts` 的 `--seed-pools` / 逐轮逐格切片 / 开跑前审计 / `plan-iterate-seed-manifest/1`；契约 [seed-pools.md](../../../contracts/seed-pools.md)「接入种子池的方式」 |
| A6 | t35（路线 A） | 决议 = 旧 root 由 r4 既有 H 替代、不再执行 100,800 局矩阵；覆盖判定与不可拼接口径 [seed-pools.md](../../../contracts/seed-pools.md)「H 承载的环外对称测量」；主记录 [2026-11-04-v40-five-model-tournament-formal-matrix.md](../../implemented/testing/2026-11-04-v40-five-model-tournament-formal-matrix.md)；旧 root 证据 `output/_a6-runner` |
| A7 | t11 | 可复跑脚本 `scripts/analysis/rng-dice-repro.ts`；复算注与产物路径见 [2026-10-31 记录](../testing/2026-10-31-tournament-randomness-sampling-and-generalization.md) 的 A7 段（读数必须带区间与样本量） |

### 2.2 B 组（管线改造，11 项）

| ID | 交付任务 | 落点 |
|---|---|---|
| B1 | t16 + t31 | `authorCandidates` 缺省 2、候选准入闸重算机制差异、单稿拒收；现状边界 [strategy-discovery-pipeline.md](../architecture/2026-11-03-strategy-discovery-pipeline.md) 的 P1-5 段 |
| B2 | 2026-11-09 只读复算（先行关闭） | 目标批 16 局逐局取候选侧第 2 回合末能量 `[2,0,3,3,3,2,2,2,2,0,3,3,3,0,3,2]` ⇒ 恰 7/16、无 null，`burstRound==4` 恰 2 局；断言固化在 `opening-outcome-io.test.ts`（第 62–87 行）；两次误判的根因（旧产物早于特性提交、`composite-positive-*` 的 16 行 `{}` 属 baseline 臂）见复算任务报告 |
| B3 | t17 | 只读回填 CLI `scripts/ops/run-report-backfill.ts`；两份 v2 旁档 `output/route-opening-human-hypotheses-20261103/RUN-REPORT.v2.json`、`output/route-opening-composite-human-20261103/RUN-REPORT.v2.json`；契约 [gi-agent-cli.md](../../../contracts/gi-agent-cli.md) 的 P2-10 段 |
| B4 | t18 | `cli/harness-grouping.ts`（五组分桶 + 逐代桶）、`artifact-quality.ts` 的 `nearDegenerate`、`validate.ts` 近退化 warning、`reflect-portfolio.ts` 的 `retainAs` 与质量三键回写；落地说明 [2026-10-23 记录](../testing/2026-10-23-v40-5model-cross-deck-tournament.md) 第 5 步段（含 r1–r3 harness 不可恢复边界） |
| B5 | t16 + t31 | `agent-loop.ts` 的 `reasoningOnly` / `successful_salvage` / `protocolErrors` 拆分与回归断言；口径 [oracle-free-harness-metrics.md](../../../../packages/gi-agent/docs/oracle-free-harness-metrics.md) |
| B6 | t2 | 主记录 [2026-11-04-v40-five-model-tournament-formal-matrix.md](../../implemented/testing/2026-11-04-v40-five-model-tournament-formal-matrix.md)（98,760 局、H 62,440、四条结论边界）；L2 入口 [docs/README.md](../../../README.md) 已加行 |
| B7 | t26（契约）+ t28/t34/t43（B7-a）+ t29/t38/t39（B7-b） | 设计契约 [2026-11-08-plan-randomness-and-seat-contract.md](../architecture/2026-11-08-plan-randomness-and-seat-contract.md)；B7-a `chance-node.ts` / `chance-models.ts` / `chance-executor.ts` + `plan-player-io.ts` 接线 + [chance-branching.md](../../../../packages/gi-agent/docs/chance-branching.md)；B7-b `mixed-strategy.ts` / `mixed-strategy-batch.ts` + `plan:mixed-batch` + [mixed-strategy.md](../../../../packages/gi-agent/docs/mixed-strategy.md) |
| B8 | t27 + t32 + t44 | `fields.ts` 的 `self.side` / `self.firstMoverThisRound` 与回合首快照、静态回放 not-evaluable、批次边界拒收；采用侧 `plan-gate --seat-pairs` 与 `seatAwarePairsOf`；契约同 B7 记录 |
| B9 | t2 | 事故与二次访问 [2026-11-09-measure-cell-dir-identity-collision.md](../../implemented/bug-fix/2026-11-09-measure-cell-dir-identity-collision.md)；现行规则 [seed-pools.md](../../../contracts/seed-pools.md)「同一 H 的二次访问（合法条件）」；恢复叙事 [2026-11-08-mimo-balance-blocker-and-recovery.md](../../implemented/bug-fix/2026-11-08-mimo-balance-blocker-and-recovery.md) |
| B10 | t45 | `plan-diff.ts` 的 `planDiffShiftBreakdownOf`（位移伪差唯一实现）与 `rule-ablation.ts` 的 `diffBreakdown`（对齐后实质叶 / 位移伪差分列）；契约 [gi-agent-cli.md](../../../contracts/gi-agent-cli.md) |
| B11 | t1 | 装载期分支覆盖契约（末尾唯一无条件兜底）在 `chance-node.ts` 的 `validateChanceNode` 单一入口落地，执行期零覆盖改判 `no-branch-coverage` 不接管，批次边界同一判据 0 局前拒收；口径 [chance-branching.md](../../../../packages/gi-agent/docs/chance-branching.md)「分支覆盖」与契约记录 [plan-randomness-and-seat-contract.md](../architecture/2026-11-08-plan-randomness-and-seat-contract.md) 的 B11 收尾节 |

### 2.3 C 组（反事实与能力评估，8 项）

| ID | 交付任务 | 落点 |
|---|---|---|
| C1 | t19 | `cf-simulate.ts`（对齐 pair + 干预 → 可行/不可行、mutations、deltas、postState）+ 19 单测 |
| C2 | t20 | `plan:cf-probe`（`cf-probe.ts` + `cli/run-plan-cf-probe.ts`）；Q1–Q5、blind 变体、答案配平、桶判；名册与旗标见 [cli-help.md](../../../cli-help.md) 与 [gi-agent-cli.md](../../../contracts/gi-agent-cli.md) |
| C3 / C4 / C5 | t21 | `cf-claim.ts` / `cli/cf-claim-io.ts` 的 `cf_simulate` 模块、patch 协议 `counterfactualClaim` 第三态、counters 的 `cfClaims` / `cfHit` / `cfMiss` / `cfNoTarget` / `cfUnparsable`；reflect 合并期裁决与累加已接；口径 [oracle-free-harness-metrics.md](../../../../packages/gi-agent/docs/oracle-free-harness-metrics.md) |
| C6 | t22 | `rung-table.ts`（rung 1/2 标注、P0–P3、C8 边界）+ Q4 真实端到端（`applyPlanPatch` + `replayPlan` 扰动 diff）+ 分层抽样 |
| C7 / C8 | t23 | 设计记录 [2026-11-08-controlled-editing-and-evidence-query.md](../architecture/2026-11-08-controlled-editing-and-evidence-query.md)（T1–T4 编辑作用域、四臂、六层；六动作查询层、query AST、多资源预算、四道约束、A0–A6 七臂） |

### 2.4 D 组（late-play，4 项）

| ID | 交付任务 | 落点 |
|---|---|---|
| D1 | t24 | `fields.ts` 的 `self.canActAgainThisTurn`（行动窗口下界口径）+ field-reference / plan-schema-spec 纪律 + `fields-lint.ts` 跨字段矛盾项；记录 [late-play 文档](../feature/2026-10-20-late-play-zero-value-detection.md) |
| D2 | t40 | `spend-planner.ts` 的本回合收益项（`thisTurnValueOf` / `isLatePlayZeroPlayCard`）与调和机会成本项（`tuningHandCostOf` / `hasUnpaidPositiveDemandOf`）；记录同上 |
| D3 | t25 | `microsearch.ts`（1-ply 可满足性布尔谓词 + 详细读数 + 批量掩码），明确不接 ISMCTS、不接叶值 |
| D4 | t41 | 两条 A 类判据通道的读数侧机械证据：`late-play.ts` 的 `emChannelLegOf` 导出 + `late-play.test.ts` 8 例（通道在场可归属、通道缺失标不可用而非 0） |

### 2.5 E 组（机制核查，6 项）

| ID | 交付任务 | 落点 |
|---|---|---|
| E1 / E3 | t6 | 独立核查记录 [2026-11-09-harness-mechanism-matrix-audit.md](../testing/2026-11-09-harness-mechanism-matrix-audit.md)（M1–M12 × 五列、逐机制六字段、五类缺陷、N1/N2 判定）；计划文档 [harness-mechanism-audit-plan.md](../../../../packages/gi-agent/docs/harness-mechanism-audit-plan.md) |
| E2 | t7 | `plan:gate` 的 `--games-max` / `--games-step` 与 `runAdaptiveRounds` / `nextEscalationOf`；固定 `--games` 行为逐字节不变；契约 [gi-agent-cli.md](../../../contracts/gi-agent-cli.md) |
| E4 / E5 / E6 | t8 | `plan-diff.ts` 的 `EDIT_SCOPE_LEVELS` / `planStructureUnitOfPath` / `editScopeOf` 与结构骨架判据（`planStructureSignatureOf` / `templatedInstantiationOf`）、`heuristic-metrics.ts` 七项指标与映射；口径 [2026-11-05-heuristic-levels.md](../../../../packages/gitcg-theory/paper-scout/analysis/2026-11-05-heuristic-levels.md) 与 [2026-11-05-llm-heuristic-levels-memo.md](../../../../packages/gitcg-theory/paper-scout/analysis/2026-11-05-llm-heuristic-levels-memo.md) |

### 2.6 F 组（文档失真，16 项）

| ID | 交付任务 | 落点 |
|---|---|---|
| F1 | t1 | [strategy-discovery-pipeline.md](../architecture/2026-11-03-strategy-discovery-pipeline.md) Status 与逐项状态表（P1-5 现由 B1 补齐） |
| F2 | t1 | [2026-10-23 记录](../testing/2026-10-23-v40-5model-cross-deck-tournament.md) Status 改为现行读数 |
| F3 | t1 | [late-play 文档](../feature/2026-10-20-late-play-zero-value-detection.md) Status 改为现行读数 |
| F4 | t37 | [seed-pools.md](../../../contracts/seed-pools.md) 的 rerun 判定已与实现对齐（生产者、样例、命令、报告字段） |
| F5 / F6 | t1 | [2026-10-31 记录](../testing/2026-10-31-tournament-randomness-sampling-and-generalization.md)：作废设计加行内标注；证据来源的两处矛盾统一 |
| F7 / F8 | t4 | [2610.40503-vs-plan-oneshot.md](../../../../packages/gitcg-theory/paper-scout/analysis/2610.40503-vs-plan-oneshot.md) §7/§9 补核结果与 §10 逐项处置；三项提案明确否决 |
| F9 | t1 | AWM 对照文档的字段枚举改为 17 个顶层字段并更新接口位置 |
| F10 | t1（后续 t20/t39 重生成） | [cli-help.md](../../../cli-help.md) 与源码逐字节一致（`verify-cli-help-freshness` 现 PASS） |
| F11 | t1 | [gi-agent-cli.md](../../../contracts/gi-agent-cli.md) 补两枚旗标 |
| F12 | t5 | 编号轴决议 [2026-11-08-level-numbering-axes.md](../architecture/2026-11-08-level-numbering-axes.md)（四套编号各归其轴，旧名只作阅读映射） |
| F13 | t1 | [docs/records/README.md](../../README.md) 增「历史路径形态对照」，并订正 6 处活指针；现存命中是迁移后的现行指针（术语表指向包内文档），不再是失效引用 |
| F14 | t1 | 三份 2026-11-05 paper-scout 分析补 Status 行（两份 md 用 `Status:`，explainer 用 HTML 注释），[harness-mechanism-audit-plan.md](../../../../packages/gi-agent/docs/harness-mechanism-audit-plan.md) 补 `Status: proposed`；索引行已在包文档 README；**仍未提交**（工作区整体未提交，见 §5） |
| F15 | t1 | 核查计划的 `branch-q-scan` 路径改到 `src/learning/attribution/` |
| F16 | t1 | [2026-10-23 记录](../testing/2026-10-23-v40-5model-cross-deck-tournament.md) 的「运行中遇到的问题与处置」两处已修 |

### 2.7 G 组（文献侧，4 项）

| ID | 交付任务 | 落点 |
|---|---|---|
| G1 / G2 / G3 / G4 | t3 | G1 两篇论文已入库（笔记 + PDF + `seen.txt`）并按原文回答待核问题；G2 的 `2602.16038` 在 arXiv 真实存在（库内缺失已补笔记 + PDF + `seen.txt`）；G3 的「no prior work」陈述按 A2DEPT Fig.1(b)/Table 4 收窄；G4 附录 F.2 用库内 PDF 逐页复核成立。落点 [2026-11-05-llm-heuristic-levels-memo.md](../../../../packages/gitcg-theory/paper-scout/analysis/2026-11-05-llm-heuristic-levels-memo.md) |

---

## 3. 仍未解决（0 项）

### 3.1 沿用既有边界（不重开）

- **A6 非对角锚家族**未实现：同模型跨卡组对 r0（di ≠ dj）不属 r4 H 的三类家族，也不在旧规格判据内；若要做，须新增家族 + cell 目录带对手代次 + 新预注册 seed 段（[seed-pools.md](../../../contracts/seed-pools.md)「覆盖判定」）。
- **B4 的历史 harness 不可恢复**：r1–r3 的 120 份已被同路径覆盖销毁；现行机制只对今后代次生效，任何读数必须与「40 份幸存者」边界一起引用。
- **A2 的样本量**：单 base × 单对手 × 4 候选 × 60 局/臂，是效果估计不是普遍因果；读数留在 `output/rule-ablation-a2-20261109/`。
- **E5 只到计算与映射**：七项指标未接任何 CLI，逐代事实行需编排层填充，本批不虚构字段。
- **C8 拉式 `request_rollout` 仍为 v2 设计**：六动作查询层的设计与七臂验证在 C7/C8 记录里，未实现。
- **F14 的提交状态**：状态行已补，但工作区整体未提交（见 §5），提交由 captain 统一处理。

---

## 4. 核查时点读数（2026-11-10）

以下读数在写本行时实测一次，之后以产物为准：

- r4 新管线 `output/tournament-v40-flash-r4-20261105`：`state.json` 的 done 9,680（author 440 / evolve 160 / battle 9,080），failures 0；`final-analysis.json` 的 `accesses=2`、`consumed=true`，两条状态依次为 `completed-with-identity-failure` 与 `completed`；`measure/measure.json` 的 cells 4,460、missingCells 0、games 62,440；`measure.manifest.json` 的 design `balanced-v1`、rounds 4、seatPairs true、byFamily 3,900 / 400 / 160。
- 稍旧管线 `output/tournament-v40-5m`：`measure/configs` 7,200 份齐备，`results.symmetric.r{1,2,3}.json` 仍为 `[]`；按 A6 路线 A 不再开跑，保留为历史证据。
- 文档检查：`pnpm docs:check` 15/15 PASS（含链接、行尾、段落、行内路径、术语、记录格式）。
- 类型检查：`packages/gi-agent` 的 `pnpm check`（`tsc --noEmit`）exit 0。
- 测试：全量 vitest **未跑**（本机全量 vitest 挂起是已知环境问题，见 §5）；各任务跑的是 `temp/vitest.t<N>.config.ts` 的 scoped 配置，只覆盖各自改动文件，**不等于全量通过**。

---

## 5. 未做与环境阻塞

**未做（有意不做的范围）**：

- A4 的生产者与 CLI、A5 的编排都是零对局或小规模交付（A4 的真实重跑为两池各 12 局、共 24 局）；没有大规模矩阵，A6 按路线 A 决定不跑。
- E5 的七项指标未接 CLI；C8 的 `request_rollout` 仍是设计；D3 只做布尔可满足性，不做期望比较。
- 各任务报告中标注的零对局交付（A1/A3/A5/A7、B4/B7/B8、C1–C6、D1–D4、E1–E6）不产生胜率读数，不得读成强度结论。

**环境阻塞**：

- 全量 vitest 在本机挂起（多份任务报告记录同一现象），因此本仓当前没有「全量测试通过」的读数；只能引用各任务的 scoped 配置结果。
- 工作区整体未提交：本表与多份新增记录仍为未跟踪或已修改状态，提交与 PR 由 captain 统一处理。
- `packages/gi-agent/output/` 的大产物（逐局 trace、measure 原始件）按仓库惯例不入库，本表以行内 code 路径引用。

---

## Alternatives considered

**只放在会话内 todo 列表**：不采用。todo 不跨会话，长实验一中断就散。

**每条待办各建一份 proposed 记录**：不采用。55 条会产生 55 个文件，记录层的检索与状态维护成本远超收益；记录层适合承载「一个有独立决策内容的事项」。

**核销时把 closed 行留在原表只改状态列**：不采用。核销后本表会被 54 行「已完成」占满，读者真正的入口是剩 1 行 open；已核销信息压缩成「ID → 交付任务 → 落点」即可追溯。

**建成 `packages/gi-agent/docs/` 下的计划文档**：不采用。该目录受 `docs-gates.json` 的 shape 检查（maxH2 40、maxSectionEff 2500），台账只增不删，迟早顶破上限；`docs/records/**` 在 `doc-budgets.manifest.json` 的 exempt 清单里。

**把 HANDOFF 当作长期台账**：不采用。HANDOFF 绑定单次 run，实验结束要与产物一起归档。

---

## Consequences

收益是把四份会话报告里散落的 51 项收成一个可检索入口，逐项带落点；本批再收 B7–B10 与 B11，合计 56 项：**56 项已核销、0 项 open**。后续会话读这一页即可知道「还剩什么」与「已完成的东西在哪里」。

代价是这份台账需要与实现同步维护：close 时仍要删行并留指针，否则会变成又一份过期文档。为避免这点，已核销项只保留落点，新增项必须带证据命令或产物路径。

风险是条目粒度不一致：A 组偏读数、B 组偏机制、F 组偏文本。核销后风险转为「落点文件被再次改动而台账未跟上」，缓解办法是每个落点都指向现行契约或记录，而不是一次性的报告文案。
