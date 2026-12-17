# Agent Note: 自主策略发现与复合策略优化管线改造提案

Status: proposed —— P0-1/P0-2/P0-3/P1-4/P1-7/P1-8/P2-9/P2-10 已落地；P1-5 作者侧强制已于 2026-11-09 落地（`authorCandidates` 缺省 2，候选模式强制 one-shot），探针侧比较读数早前已落地。逐项状态与代码证据见「仍需改动」开头的表。本文只读代码与既有产物，不跑新对局

## Problem

现有管线已经能把 opening 反事实证据生产、传递并校验到 reflect，但还没有一条能形成并确认复合策略改写的通道；三处断裂按证据强度排列是：复合包的整包读数被接到只改写 opening 的授权上、失败读数不让模型看到因而无法修订、决策状态与资源可行性从未进入读数与计划检查。

四份报告的读数构成这份提案的全部输入，本文不再跑对局来补证据：

| 证据文件 | 本文用到的读数 |
|---|---|
| `packages/gi-agent/output/strategy-reasoning-audit-20261103/REPORT.md` | r0 的输入与写法、reflect 的逐代改动、通道与 prompt 授权、2 条保留 trace 与 8 局统计的分母差异 |
| `packages/gi-agent/output/route-opening-probe-real-fixed-20261103/RUN-REPORT.md` | 旁档投递成功的完整链路、两个候选均 `no-shift`、模型据此判 keep |
| `packages/gi-agent/output/route-opening-human-hypotheses-20261103/RUN-REPORT.md` | 单字段候选 A/B 都不过放行条件，reflect 与 held-out 未运行 |
| `packages/gi-agent/output/route-opening-composite-human-20261103/RUN-REPORT.md` | 复合包 A/B 都判 `no-shift`，`positiveRewriteVerified=false` |

后文引用这四份报告及其实验目录时，路径均相对 `packages/gi-agent/output/`；源码路径相对仓库根。

审计报告给出的路线形成过程是：A 的 r0 用 3 个响应、0 个模块，第 2 稿只改 discard 选择器；B 的 r0 用 4 个响应、3 个模块，第 2 稿重写规则但首发与 reroll 未动；两副牌的开局从第 1 稿到 final 没变过（同上报告第 0 节、第 2.1 节）。on 臂 0 次 `revise_opening`，`local_revision` 在结构上禁止该 op；唯一真实发生的反事实比较来自外部机械枚举与人类假设，不是模型自己提出的（同上报告第 4 节、第 6.1 节）。reflect 的每条改动都能对上一个 hits / thenMiss / constraint-miss / fallback 读数，改动形态是单规则数值与过滤器修补（同上报告第 5.1 节）。

证据支持的结论边界需要写清：不是“整个模型等于静态启发式”。r0 会读牌面、会按规则经济删条目、reflect 会按读数定位，这些都不是查表。证据支持的是：**路线形成主要仍靠纸面先验加局部实战修补，自主路线发现能力尚未被证明**。要检验后者，需要的是读数、表示与提交单位的改造，不是更多同构对局；同构对局只能测量已有路线，不能产生新路线。

本文对“改造”与“测量”的分界只有一条：新增对局不构成设施改造，每一项改动的验收都必须是测试、schema、fail-fast 或产物字段，不能是胜率差。

## Decision

本提案选择三件事，其余改造按 P0/P1/P2 排序在后文展开。

第一，复合包候选不授权 `opening_rewrite`（P0-1 的方案甲）。复合通道等原子提交建立后再单开分支；在那之前，复合包的用途只有测量。

第二，探索与确认分成两个阶段（P0-2）。探索期允许模型看到失败读数并修订候选，这些读数与种子一律不进确认；确认期冻结候选字节与种子阶梯，且不调用 LLM。

第三，先补决策状态与资源可行性（P0-3），再谈多候选与更大规模的对局。B 的第 2 回合爆发 0/16 是资源与时序问题，不是“再多跑几局就能看到”的问题。

### 决定一：复合包候选只能测量，不能授权 opening 改写

`RouteAuditOpeningCandidate` 没有候选来源与整包身份，`openingCandidateAuthorises` 只看 flip、判定词与方向。一份 `candidateSource=frozen-composite-plan` 的候选一旦方向转正，就会得到“可以授权 opening 改写”的结论，而证据段给出的可复制内容只有 `opening.chooseActive` 的 entries。复合包的机制读数是整包读数，A 的 diff 有 347 个叶（opening 23、rules 314），B 有 165 个叶（opening 18、rules 131）（`route-opening-composite-human-20261103/RUN-REPORT.md` 第 1 节）；只复制 opening 会把规则与时序部分静默丢掉。这不是措辞问题，是授权对象与受测对象不一致。

两个可选方案，本提案选方案甲：

- 方案甲（选择）：`opening_rewrite` 拒绝 `frozen-composite-plan`。判定函数对该来源恒返回不授权，证据段与错误文案写明“包级候选，需要复合提交单位”。
- 方案乙（暂不选）：新增复合分支，绑定完整计划 hash 或原子 patch 集，首改是整包应用而不是 section 替换。它依赖 P1-7 的原子提交；在原子提交建立前新增分支，只会把同一个归因错误从 opening 层搬到复合层。

### 决定二：探索期的读数与确认期的读数必须分开

现在编排脚本把“未过放行条件”直接写成 `reflect: not-run`（`packages/gi-agent/scripts/ops/route-opening-composite-human-20261103.ts` 第 402–445 行），模型看不到失败，也就无法据此改候选。反过来，若把每次新结果都喂回同一会话反复改候选，候选选择被结果污染，确认读数不再有信息。

两阶段的分界是冻结对象与时点，不是措辞：探索期冻结的是预算与读数口径，确认期冻结的是候选计划字节、预注册文件与种子阶梯。确认期的种子不得在探索期出现过，确认期不得调用 LLM。

### 决定三：资源可行性先于更多候选

reflect 的逐点读数没有 HP、能量、状态、装备；计划语言能写 `round` 与 `self.active.energy`，但没有任何检查核算“按这套牌的能量曲线，第 R 回合能否开出这次爆发”。B 的失败正好落在这里：候选臂 16 局里夜兰只在 R4 开大 2 次，第 2 回合结束前开大两臂都是 0/16（`route-opening-composite-human-20261103/RUN-REPORT.md` 第 2 节与第 6.3 条）。先补读数与检查，才能让“多候选”这一步有可比较的对象。

## 已完成、不要重复建设

以下能力已经在代码与产物里，本提案不重做，只在其上扩展。

| 能力 | 现有实现 | 证据 |
|---|---|---|
| OpeningProbe 旁档的生产与传递 | `cli/run-plan-opening-probe.ts` 写 `opening-probe.json` 与 `report.md`；`plan:batch` 归档为 `plan.side<N>.opening-probe.json`；`cli/opening-probe-section.ts` 注入 `# Opening probe` 段 | `route-opening-probe-real-fixed-20261103/RUN-REPORT.md` 第 1 节（prompt 第 857 行） |
| planId 新鲜度 | `loadOpeningProbeGroups` 对单树比对本轮 `planId`，对 portfolio 比对生效层 `planId`；不一致只降级一行，候选不进证据集合 | `cli/opening-probe-section.ts` 文件头与装载函数 |
| entries 与 sha256 绑定 | `opening-candidate.ts` 的 canonical JSON 摘要；`cli/route-audit-evidence.ts` 的自洽校验；`openingBindings` 首改逐 section 复现 | `cli/route-audit.ts` 的 `RouteAuditOpeningBinding` 与 `routeAuditGate` |
| 方向利好条件 | `openingCandidateAuthorises` 要求 `favourableToCandidate === true`；反向或不可判一律不授权 | `route-opening-human-hypotheses-20261103/RUN-REPORT.md` 第 2 节（A 为 `mechanism-flag` 但方向不利，被拒） |
| 完整 evidence 读取后再 2/8 封存 | probe 在封存前读满 8 局，之后按固定索引保留 2 局；`complete=true` 写入清单 | 同上报告第 1 节；`scripts/ops/route-strength-storage.ts` 的 `EVIDENCE_SAMPLE_INDICES = [0, 1]` |
| 冻结候选计划与完整 diff | `--candidate-plan` 整份计划作候选臂；报告落 `frozenPlan{file,sha256,planId,parentPlanId,diff,diffSummary}`；`plan-diff.ts` 做叶级 diff | `route-opening-composite-human-20261103/RUN-REPORT.md` 第 1 节、第 4 节 |
| 第 2/3 回合定制端点 | `opening-outcome.ts` 的 `OPENING_MECHANIC_IDS` 与 `openingMechanicsOf`；7 个机制端点键 | `route-opening-human-hypotheses-20261103/RUN-REPORT.md` 第 1 节、第 2 节 |
| 预注册身份 fail-fast | `opening-prereg.ts` 在跑任何一局之前逐项比对身份与 `frozenPlan`，不符即退出且 0 对局 | 同上报告第 0 节、第 4 节 |
| 双字段谱系 | `parentPlanId` 指上一代已发布计划，`derivedFromPlanId` 指定稿前的中间树 | `src/runtime/plan-oneshot/plan-lineage.ts` 文件头 |

## 仍需改动

本节小标题正文保留提案时的改动描述（记录层按事件保留原文），**现行状态以下表为准**：

| 项 | 现行状态 | 代码/产物证据 |
|---|---|---|
| P0-1 拒绝复合授权 | 已落地 | `cli/route-audit.ts:202`（`openingCandidateAuthorises` 对 `frozen-composite-plan` 或自带 `frozenPlan` 恒不授权）、`:383`/`:434`（候选来源字段）、`cli/route-audit-evidence.ts:127-134`（读报告顶层 `candidateSource`，旧报告缺省 = `mechanical-enumeration`）；`candidateSource` 另由 `plan:opening-probe --candidate-plan` 写进报告（契约 `plan:opening-probe` 的授权面段） |
| P0-2 探索/确认两阶段 | 已落地 | `opening-prereg.ts:277`（`phase?` 字段）、`:399-432`（`phase` 与 `explorationSeeds` 的形态校验、确认种子相交即拒）、`:590`（写进报告）；编排器 `--phase` 与 `--stage=freeze\|verify\|run` 见契约 `scripts/ops` 的 `route-opening-*-human-20261103.ts` 条 |
| P0-3 决策视图与资源可行性 | 已落地 | v2 sidecar（`viewVersion: 2`）导出己方 HP/能量/状态/装备与剩余动作数（契约 `plan:decision-evidence` 行）；fields-lint 第 ⑮ 类 `energy-feasibility`（`fields-lint.ts:223` 的 `PlanLintKind`、`:2490` 起实现、`:2959` 起测试）；`opening-outcome.ts` 的 `energyAtRoundEnd`/`burstRound` |
| P1-4 `roles` 职责与分回合表示 | 已落地 | `game-plan-v1.ts:270-330`（`roles` 三个子结构）、`:643`（`roles?` 段）；fields-lint `roles` 类（`PlanLintKind` 含 `"roles"`）；旧计划无该段时整段跳过、planId 不变 |
| P1-5 多候选生成与比较 | 已落地（作者侧 2026-11-09） | 探针侧：`--candidate-plan` 可重复、`<out>/comparison.json`（`OpeningProbeComparisonV1`）逐候选记录端点与未选中理由（契约 P1-5 段）。作者侧：锦标赛配置 `authorCandidates` 缺省 2、候选模式强制 `--candidates N --candidate-differentiation on --turns 1`、产物准入重算机制差异并拒收单稿（本节末「现行实现边界」；证据 `model-tournament.test.ts` B1 组） |
| P1-6 reflect 信息质量 | 已落地 | `cli/reflect-context-section.ts` 与 `run-plan-reflect.ts:1844` 起注入本侧牌表 + 计划实际引用的卡面；`retained x/y traces` 分母（`:51-68`）；通用机制端点替代写死 id（契约 P1-6 段）；`--reflect-context` 默认 on（契约 `plan:reflect --reflect-context`） |
| P1-7 原子提交 | 已落地 | `plan-patch.ts:404`（`atomicSet?: PlanPatchAtomicSet`）、`:681-703`（`parsePlanPatchAtomicSet`，未知键整体拒绝）；审计派生整包绑定 + `composite_rewrite` 首改 + accepted patchset sidecar 见契约 `plan:opening-probe` 的冻结复合候选通道段 |
| P1-8 多候选统计 | 已落地 | `opening-probe.ts:625-626`（`alpha / (3 × candidatesTested)` 与阈值标签）、`:951`/`:968`、`:1324-1325`（报告行）；`mde` 计入报告（契约 P1-8 段） |
| P2-9 成本分层 | 已落地 | `experiment-tier.ts:41`（`EXPERIMENT_TIERS = ["T0","T1","T2","T3"]`）、`:29-30`（不跳层与跨模型前置）；编排器 `--tier=T0\|T1\|T2\|T3` 见契约 `scripts/ops` 条 |
| P2-10 可审查产物 | 已落地 | `experiment-run-report.ts`（`experiment-run-report/2`：`status` 三态 + `paper`/`modelClaim`/`mechanism`/`strength` 四分块）；旧 v1 报告字节不改、v2 写旁档（契约 P2-10 段） |

### P0-1 复合包证据不得授权 opening-only 改写

问题：`RouteAuditOpeningCandidate` 只有 label、section、verdict、flipPassed、favourableToCandidate、planId、entriesSha256、entries 八个字段，没有候选来源与整包身份；`openingCandidatesOf` 从报告里只复制这几个字段。复合候选一旦 flip 通过、判 `mechanism-*`、方向利好，`openingCandidateAuthorises` 就返回可授权，证据段会写 `authorises opening_rewrite` 并要求逐字复制 `entries`。复合包的判定是包级读数，复制 opening entries 只落地其中一节，规则与时序被静默丢弃。

证据：`cli/route-audit-evidence.ts` 的 `openingCandidatesOf` 逐字段复制，无 `candidateSource`、无 `frozenPlan`；`cli/route-audit.ts` 的 `RouteAuditOpeningCandidate` 与 `openingCandidateAuthorises` 只看 flip、判定词与方向；同一文件的证据段按 `digestValid && openingCandidateAuthorises` 决定是否打印 `authorises opening_rewrite`，这个判断不含候选来源；`opening-probe.ts` 的 `OPENING_PROBE_GUARDS` 第 4 条（`a frozen composite candidate plan …`）已写明冻结复合候选不授权 opening-only 因果，但段尾只注入第 1 条、授权函数也不读它；`docs/contracts/gi-agent-cli.md` 的 `plan:opening-probe` 行写“照旧落该节 entries + entriesSha256 供 route-audit 首改闸绑定”。现状尚未触发：两个复合候选都是 `no-shift`，A 的方向还不利（`route-opening-composite-human-20261103/RUN-REPORT.md` 第 2 节），所以这是潜在缺陷，不是已发生的事故。

改动：方案甲。`openingCandidatesOf` 增加 `candidateSource`（读报告顶层字段，或见候选自带 `frozenPlan` 即判定为复合）与 `frozenPlan` 摘要（planId、sha256、diffSummary）；`RouteAuditOpeningCandidate` 增同名字段；`openingCandidateAuthorises` 对 `frozen-composite-plan` 恒返回不授权；证据段与拒绝文案分别打印“包级候选，不授权 opening 改写，需要复合提交单位”；`docs/contracts/gi-agent-cli.md` 同段改写为“entries 与 sha256 只对单字段候选构成授权”。`--candidate-plan` 的测量能力保留。

涉及文件：`packages/gi-agent/src/runtime/plan-oneshot/cli/route-audit.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/route-audit-evidence.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/route-audit.test.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/route-audit-evidence.test.ts`、`docs/contracts/gi-agent-cli.md`。

验收方式：新增三条单测。(a) `candidateSource=frozen-composite-plan` + flip 通过 + `mechanism-shift` + `favourableToCandidate=true`，`opening_rewrite` 仍被拒，错误文案含 bundle-level；(b) 同一份报告改为单字段候选，同条件可授权（回归）；(c) 证据段对复合候选打印 cannot authorise 且不出现 copy verbatim。命令：`pnpm --filter @gi-tcg/agent exec vitest run src/runtime/plan-oneshot/cli/route-audit.test.ts src/runtime/plan-oneshot/cli/route-audit-evidence.test.ts`。

### P0-2 探索与确认分成两阶段

问题：现在未过放行条件就不进 reflect，模型拿不到失败读数，无法据此修订；而一旦允许“看结果改候选”，反复迭代会挑结果。两者需要的是流程分界，不是更强的模型。

证据：`packages/gi-agent/scripts/ops/route-opening-composite-human-20261103.ts` 第 402–445 行在放行条件不成立时写 `reflect: "not-run"`、`heldout: "not-run"`；两份实验报告的 `gateRule` 与第 3 节都写 “not-run is not a failure”；`opening-prereg.ts` 已有“跑前冻结、不符即 0 对局退出”的先例；`route-opening-human-hypotheses-20261103/RUN-REPORT.md` 第 5.5 条明确端点不能看结果后替换；审计报告第 5.2 节显示模型会把 2 条保留 trace 的子集当总体，说明“给模型看读数”本身需要标注分母。

改动：预注册 schema 增加 `phase`（`exploration` / `confirmation`）与 `explorationSeeds`。探索期允许同一 unit 产出多个候选、多轮修订，模型可见 probe 读数，所有产物标 `phase=exploration`；确认期在开跑前冻结候选计划字节、预注册文件与种子阶梯，禁止 LLM 会话。冻结时点 = 确认种子开跑之前。不能用于确认的结果包括：探索期跑过的任何一局、任何展示给模型的读数、看过确认种子后改过的候选、复用探索期模型会话的修订。

涉及文件：`packages/gi-agent/src/runtime/plan-oneshot/opening-prereg.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-opening-probe.ts`、`packages/gi-agent/scripts/ops/route-opening-human-hypotheses-20261103.ts`、`packages/gi-agent/scripts/ops/route-opening-composite-human-20261103.ts`、`docs/contracts/gi-agent-cli.md`。

验收方式：`opening-prereg.test.ts` 增加 phase 与种子交集用例；编排器在确认期对重叠种子 fail-fast 且 0 对局；`RUN-REPORT.json` 记录 `phase`、`llmSessions`（确认期必须为 0）、`frozenCandidateSha256`；确认期即使读数正向也不允许回头改候选（再跑一次只能新开预注册）。

### P0-3 决策状态与资源可行性

问题：reflect 的逐点读数只有骰面、手牌与对手数量，没有 HP、能量、状态、装备、回合；计划能写 `round` 与能量条件，但计划检查不核算能量能否在目标回合到达。B 的第 2 回合爆发 0/16 不是“能量永远不到”，而是“能量到得太晚或到在不能再行动的位置”，现有读数无法区分这两种情况。

证据：`src/runtime/plan-oneshot/decision-evidence.ts` 的 `DecisionEvidenceView` 只有 `dice`、`hand`、`opp` 三个字段，digest 行头只有 `r{round}t{turn}`；`fields.ts` 的字段词表含 `round`、`self.active.energy`、`maxEnergy`，而 A 的 r0 到 r3 全树 `round` 出现 0 次（`strategy-reasoning-audit-20261103/REPORT.md` 第 3.1 节）；B 复合包的 `yelanBurstByT2End` 两臂都是 0/16（`route-opening-composite-human-20261103/RUN-REPORT.md` 第 2 节）；`validate.ts` 检查脚本步骤次序、声明结束位置等结构约束，`fields-lint.ts` 的多条检查里没有一条按牌组能量曲线核算“第 R 回合可达”。本次只读核对补一条：读 `route-opening-composite-human-20261103/units/B/opening-probe/attempt-1/runs/frozen-2106a021b7b7/game-*/game_state_log.json`，按角色 1209 的能量扫 R2，16 局里 7 局在 R2 内出现过 3 能，但 R2 内技能 12093 的使用仍是 0/16；state log 的快照写在动作结算之后，所以这条读数只能说明“R2 到过 3 能”，不能说明“当时还能再行动”。这恰好是缺决策时刻资源视图的证据。

改动：第一，`DecisionEvidenceView` 增加己方三名角色的 `hp`、`energy`、`maxEnergy`、`status[]`、`equipment[]`，以及本决策点的 `round`、`turn`、剩余行动数（可得时）；旧旁档缺字段按“未提供”渲染，不补 0。第二，digest 行渲染这些字段，sidecar 加 `viewVersion`，旧产物按版本门控保持原渲染。第三，新增 `energy-feasibility` 检查：对每条带 `round<=R` 与能量条件的技能规则，按牌组技能的能量收益算 R 回合内的能量上界，上界不足即 warning，文案给出算式与该规则的 ruleRef。第四，动作次序检查：要求“第 R 回合开爆发”的规则同时声明前置动作（谁在哪个回合用什么技能攒能）。第五，`opening-outcome.ts` 的机制端点补两个通用量 `energyAtRoundEnd(round)` 与 `burstRound`。

涉及文件：`packages/gi-agent/src/runtime/plan-oneshot/decision-evidence.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/evidence-extract.ts`、`packages/gi-agent/src/runtime/plan-oneshot/opening-outcome.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/opening-outcome-io.ts`、`packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts`、对应测试。

验收方式：用一份既有 trace 做 fixture，新视图打印 HP、能量、状态、装备；同一输入的旧 sidecar 渲染逐字节不变（版本门控测试）。lint 正反例：`round<=2` + `energy>=3` 的爆发规则在能量上界只有 2 时产出 warning，上界够时不产出。只读复算 B 候选臂的 `energyAtRoundEnd(2)`，结果应为 7/16，与本文记录一致。

### P1-4 角色职责与分回合策略表示

问题：角色定位由牌面先验一次性写死，计划里没有可检查的职责字段，reflect 没有对象可改；回合时序在计划里根本不存在。A 把 311303 固定给“计划主 C”1104，reasoning 里承认 1507 也能装，随后按“keep it simple”删掉那条；B 按“3 费战技 + 后台爆发 + 10 血前排”定位夜兰与莱欧斯利。两者都不是比较得出的（`strategy-reasoning-audit-20261103/REPORT.md` 第 3.1 节、第 3.2 节）。计划语言本身能表达这些：人类复合包写出了 `round==2 → switchActive 1104`、`round==2 → useSkill 11042`、`311303 target 1507`、`round>=3 → switchActive 1507`（`route-opening-composite-human-20261103/RUN-REPORT.md` 第 1 节）。

证据：审计报告第 3.1 节的 A 计划行号与第 3.2 节的 B 自述；A 全树 `round`、`actionsTakenThisTurn`、`sets` 出现 0 次；B 的 r0 只有 1 处 phase 条件。

改动：计划增加可选 `roles` 段，含 opening 位、主 C 候选、装备目标、换人触发、逐回合技能链。加三条检查：(a) 装备目标必须是声明的主 C 之一；(b) 逐回合技能链必须通过 P0-3 的资源检查；(c) opening entries 的首发必须落在声明的 opening 位上。旧计划没有该段时检查跳过、planId 不变。

涉及文件：`packages/gi-agent/src/runtime/plan-oneshot/game-plan-v1.ts`、`packages/gi-agent/src/runtime/plan-oneshot/validate.ts`、`packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts`、`packages/gi-agent/src/runtime/plan-oneshot/prompts/field-reference.md`。

验收方式：schema 单测（旧计划 planId 不变；新段进入 `computePlanId`）；lint 三条各自的正反用例；把人类假设写成 `roles{carry:[1507,1104]}` 后检查通过，改成 `carry:[1104]` 后同一条 `311303 → 1507` 规则被指出目标未声明。

### P1-5 多候选生成与模拟比较

问题：r0 一次 draft 即成稿。多候选机制只存在于 author 的 `--candidates N` 与 alternates 侧档，本轮路线实验没有用；候选差异只要求 planId 不同（内容不同），不要求机制上不同，所以文本换名也算候选。

证据：审计报告第 2.1 节的响应数与 draft 差异；`packages/gi-agent/src/runtime/plan-oneshot/cli/candidate-session.ts` 的多样性判据是 identity 与 planId；`route-opening-composite-human-20261103/RUN-REPORT.md` 第 1 节两个 unit 各只产出一份 draft；`cli/modules.ts` 的 `plan_simulate` 是历史决策点上的静态回放矩阵，不是候选计划的前向比较。候选臂比较目前由 `plan:opening-probe --candidate-plan` 提供，整份计划直接作候选臂。

改动：第一，在“形成路线假设”这一步要求至少两个候选包（整份计划）。第二，差异判据机械化：opening 至少 1 条不同，规则或时序至少 1 条不同，且差异落在声明的机制上，汇总用 `plan-diff.ts` 的叶级 diff。第三，候选比较复用现有的冻结候选臂读数，把每个候选的包级端点与 diff 写入同一份 comparison 产物，不引入新仿真器。第四，选中的候选必须留下“为什么不是另一个”的可核对读数。

涉及文件：`packages/gi-agent/src/runtime/plan-oneshot/cli/candidate-session.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts`、`packages/gi-agent/src/runtime/plan-oneshot/plan-diff.ts`、`packages/gi-agent/scripts/ops/route-opening-composite-human-20261103.ts`。

验收方式：一个 unit 产出两个候选且 diff 汇总满足最小差异判据；只改注释或只改 planId 的两份计划被判为同一候选并拒绝；comparison 产物含每个候选的端点数与 n。

**现行实现边界（2026-11-09 收尾，B1）**：作者侧的「至少两个候选包」已强制落地——锦标赛配置 `authorCandidates` **缺省 2**（正式路径不得缺省退化为单稿），显式 `1` 才回到 legacy 单稿（仅用于复现历史批次，author 仍跑 harness 轮次、产物无候选旁档）；两条路以 author 阶段启动日志的一行模式声明区分。

**候选模式强制 one-shot，author 的 harness 轮次关闭**：`plan:author` 的 `--candidates N` 与 `--turns>1`（agentic harness）互斥，故候选模式下 author 子进程固定 `--turns 1 --repair 1`，General 的 legacy 4 轮与 `singleTurns` 在 author 阶段**均不生效**；reflect / compose 的 harness 轮次不受影响。

**对比较口径的影响（必须写进任何跨批对照）**：已完成的历史矩阵（含 r0–r4 与 measure 批次）其 author 是 **harness 多轮 + 单稿**；双候选批次的 author 是 **one-shot + 2..4 个机制差异化候选（同一对话内顺序起草 + 即时评审择一）**。两者起草预算与信息面不同 ⇒ **同模型跨该断点的强度读数不可直接相减**，也不得把历史矩阵回写成「当时使用了双候选」。要对照须按预注册把两个 arm 各跑一遍（且 pair 与 seed 纪律不变）。

**产物与准入**：候选模式落 `<out>.candidate-review.json`（候选身份/声明机制/逐对 diff/评审 choice）与 `<out>.alternates.json`（N 份整份计划），锦标赛侧准入用 `plan-diff` 的 `candidateMechanismDiffOf` 对 alternates 里的计划**重算**逐对机制差异（不只信旁档自报）；缺旁档、候选数不符、planId 重复、choice 越界一律拒收。证据与门禁：`model-tournament.test.ts` 的 B1 组用例（缺省双候选 / 显式 legacy / 单稿拒收 / 只换说法拒收 / 配置面 / 纯函数），跑法见 `temp/vitest.t31.config.ts`。

### P1-6 reflect 信息质量

问题：reflect 首轮没有卡面；逐点证据只覆盖 2 条保留 trace，而统计是 8 局口径，段标题未标分母；机制端点默认主端点是 R1 伤害，测不到第 2/3 回合。三件事合起来把模型限制在“按局部读数改规则”。

证据：审计报告第 2.3 节，reflect prompt 里 `Your deck|Characters:|Cards (with copy counts)` 匹配 0，8 个被核对会话 `moduleRequests.total = 0`，而同批 k2/k3 与 off 臂用过 `card_detail`、`rule_drilldown`；第 2.4 节，A r1 的 digest 46 点对 8 局 293 个决策、B r1 79 点对 8 局 418 个决策，`fallback_report` 段写 “in total” 但只来自 2 局；`scripts/ops/route-strength-storage.ts` 的 `EVIDENCE_SAMPLE_INDICES = [0, 1]`；默认主端点 `dealtR1` 写在 `opening-probe.ts` 的 `OPENING_PRIMARY_ENDPOINTS`；第 2/3 回合端点只在 `opening-outcome.ts` 的 `OPENING_MECHANIC_IDS` 与 human-hypotheses 这批新增代码里；审计报告第 5.2 节记录模型把子集当总体。

改动：第一，reflect 首轮注入本侧牌表与卡面，至少覆盖全部被规则引用的卡与技能。第二，每段读数头部写分母，例如 `retained 2/8 traces`、`8-game batch`，禁用无分母的 “in total”。第三，把长时程端点纳入默认闭集（至少到 R3），并保持“跑前声明、跑后不换”的冻结纪律；样本不足时代码直接判 `insufficient`。第四，端点集与牌组解耦：`OPENING_MECHANIC_IDS` 现在写死重云、早柚、夜兰、莱欧斯利的 id 与冻结反应 106，换牌组就失效，改为从牌组与卡面数据派生机制事实。

涉及文件：`packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-reflect.ts`、`packages/gi-agent/src/runtime/plan-oneshot/opening-probe.ts`、`packages/gi-agent/src/runtime/plan-oneshot/opening-outcome.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/opening-probe-section.ts`、`packages/gi-agent/src/runtime/plan-oneshot/prompts/`。

验收方式：prompt 快照测试断言牌表与卡面段存在、每个读数段的段头含 n；旧 evidence 重渲染时新段按版本开关关闭；端点单测覆盖 `insufficient` 与跨牌组派生。

### P1-7 复合修改的原子提交与完整 hash 绑定

问题：一次复合改动必然跨多个 patch 响应，授权只绑第一条 `revise_opening` 的 entries 摘要，规则部分没有绑定。审计写下的 `openingBindings` 只有 section、candidateRef、planId、entriesSha256，没有整包 hash，所以“批准的候选”和“提交的计划”不是同一个对象。

证据：`cli/route-audit.ts` 的 `RouteAuditOpeningBinding` 四个字段；`plan-patch.ts` 文件头写明单条命令最多 8 个 op、未触及规则默认 keep；审计报告第 6.2 节，A r1 四次 patch 分别 8/6/5/1 个 op；`plan-lineage.ts` 的双字段口径说明中间树不写成文件；复合候选的整包 sha 与叶级 diff 已经存在（`plan-diff.ts`、`opening-probe.ts` 的 `frozenPlan`），但没有进入审计绑定。

改动：第一，审计增加可选 `candidatePlanBinding`（sha256、planId、parentPlanId、diffSummary），只对复合候选生成。第二，新增原子提交命令，或在 patch 命令上加 `atomicSet`：一次提交整组 op 与声明合并后的 planId，服务端合并后按内容寻址重算，与声明不符即整组拒绝，不做部分应用。第三，复合分支（P0-1 的方案乙）的首改等于原子提交的整包，摘要必须等于审计绑定。第四，谱系：原子提交后 `parentPlanId` 是被替换计划、`derivedFromPlanId` 是合并前工作树，`patchSetId` 写进 reflection 产物。

涉及文件：`packages/gi-agent/src/runtime/plan-oneshot/cli/route-audit.ts`、`packages/gi-agent/src/runtime/plan-oneshot/plan-patch.ts`、`packages/gi-agent/src/runtime/plan-oneshot/cli/agent-loop.ts`、`packages/gi-agent/src/runtime/plan-oneshot/plan-lineage.ts`。

验收方式：提交一组 op 的合并结果 planId 与声明不符时整组拒绝且工作树不变；相符时落地并写 `patchSetId`；不带 `atomicSet` 的旧输入行为逐字节不变。

### P1-8 多候选统计

问题：每个候选各自用 α/3 判一次，没有对候选数量做多重比较；再挑“最好的候选”会进一步放大假阳性；配对样本量只有 8 或 16，报告没有给出可检测效应。

证据：`opening-probe.ts` 的 `mechanismVerdictOf` 用 `alpha/3`，`endpointsTested` 等于候选数乘 1，段尾纪律行只写 3 节；`route-opening-human-hypotheses-20261103/RUN-REPORT.md` 第 0 节，α=0.05、α/3、16 对种子；`route-opening-composite-human-20261103/RUN-REPORT.md` 第 2 节，两个主端点 p=0.6047 与 p=0.6367；同报告第 5 节，每对手 100 局、p 约 0.36 时二项标准误约 4.8pp。

改动：第一，候选级校正：阈值改为 α/(3×候选数)，或先做候选级判定再做端点级判定，报告同时打印两个分母。第二，每个候选使用不重叠的种子阶梯，比较多个候选时报告选择偏差后的最小可检测差。第三，胜率只在确认期用于决策，探索期只作描述。

涉及文件：`packages/gi-agent/src/runtime/plan-oneshot/opening-probe.ts`、`packages/gi-agent/src/runtime/plan-oneshot/opening-prereg.ts`、`packages/gi-agent/scripts/ops/route-opening-human-hypotheses-20261103.ts`。

验收方式：单测断言候选数为 2 时阈值等于 α/6 且报告打印该值；种子阶梯重叠时 fail-fast；`RUN-REPORT.json` 含分母与最小可检测差。

### P2-9 held-out、跨对手与成本分层

问题：held-out 只在计划被接受后跑（修复后的 probe 跑了 300 局，两份后续实验都是 0 局）；对手固定 O1/O2/O3；模型只有 deepseek-flash；成本没有分层，一次单元实验 340 局，其中一轮 reflect 用 36.6 万 token。

证据：`route-opening-probe-real-fixed-20261103/RUN-REPORT.md` 第 0 节、第 5 节、第 6 节；`route-opening-composite-human-20261103/RUN-REPORT.md` 第 5 节；`opening-outcome.ts` 的机制 id 写死两副牌。

改动：定义 `CostTier.T0` 到 `CostTier.T3` 四层成本，现有 CLI 与产物值仍写 T0–T3。`CostTier.T0` = 单测与静态检查；`CostTier.T1` = 单 unit、16 对种子的候选臂；`CostTier.T2` = 三对手各 100 局 held-out；`CostTier.T3` = 跨对手与跨模型。只有 `CostTier.T1` 正向且候选已冻结才进 `CostTier.T2`；跨模型臂在单模型能复现正向改写后再开，否则归因混淆。成本层级不与 `EditScope.T1:leaf / T2:rule / T3:unit / T4:package` 映射。

涉及文件：`packages/gi-agent/scripts/ops/`、`packages/gi-agent/src/runtime/plan-oneshot/opening-outcome.ts`。

验收方式：编排器打印本层成本并拒绝跳层（例如没有 `CostTier.T1` 正向就传现有 CLI 字面值 `--tier T3` 时 fail-fast）；每层产物写明本层用了多少局与多少 token。

### P2-10 可审查产物

问题：纸面理由、模型自述、机制读数、强度证据混在同一份报告里；负结果与 not-run 已经保留，但没有统一状态字段，`summary.complete=false` 这类预期状态容易被读成零胜。

证据：审计报告用 [事实]、[自述]、[推断] 三分，但这套标注只在该报告里；`route-opening-composite-human-20261103/RUN-REPORT.json` 已有 `positiveRewriteVerified` 与 `reflect.reason`、`heldout.reason`，但 unit 级只有 `gate.reason`；`route-opening-probe-real-fixed-20261103/RUN-REPORT.md` 第 7.2 条说明 `summary.complete=false` 是预期。

改动：`RUN-REPORT.json` 每个 unit 增加 `status`（`not-run`、`negative`、`positive`）与四个分块 `paper`、`modelClaim`、`mechanism`、`strength`；报告模板逐块渲染；负结果与 not-run 不删行、不重跑覆盖。

涉及文件：`packages/gi-agent/scripts/ops/route-opening-human-hypotheses-20261103.ts`、`packages/gi-agent/scripts/ops/route-opening-composite-human-20261103.ts`、`docs/contracts/gi-agent-cli.md`。

验收方式：schema 测试拒绝缺少 `status` 的 unit；把两份既有报告回填时全部 unit 能映射到三态之一，且旧产物文件不改写。

## 最小实施顺序与每步可验证结果

顺序按“先关闭不健全授权、再补读数、最后开新通道”排。每一步都能在不开新对局的情况下验收。

| 步骤 | 改动 | 可验证结果 | 依赖 |
|---|---|---|---|
| 1 | P0-1 拒绝复合授权 | 三条单测；单字段候选回归不变 | 无 |
| 2 | P0-3 决策视图与能量检查 | fixture 渲染；lint 正反例；B 候选臂 7/16 复现 | 无 |
| 3 | P1-6 分母标注与卡面 | prompt 快照；旧 sidecar 版本门控 | 无 |
| 4 | P0-2 两阶段流程 | phase 单测；种子重叠 fail-fast；确认期会话数 0 | 步骤 2 提供探索期读数 |
| 5 | P1-5 多候选与 P1-8 统计校正 | 最小差异判据；α/(3k) 断言 | 步骤 3 |
| 6 | P1-7 原子提交，随后开复合分支 | 摘要不符整组拒绝；旧输入逐字节不变 | 步骤 1、5 |
| 7 | P1-4 职责与回合表示 | schema 与 lint 用例；planId 只在出现新段时变 | 步骤 2、6 |
| 8 | P2-9 分层与 P2-10 产物 | 跳层拒绝；unit 三态 schema | 步骤 4 |

步骤 2 先于步骤 4：探索期要展示给模型的读数就是步骤 2 产出的那批，先有读数再谈两阶段，否则探索期只能给模型看同一批缺字段的读数。步骤 6 先关复合授权（步骤 1）再做原子提交，保证原子提交上线前不会有一条更宽的授权通道。

## Alternatives considered

方案乙（新增复合分支并绑定完整计划或原子 patch 集）已在 P0-1 列出，本提案未选，原因是它依赖 P1-7 的原子提交；在原子提交之前开分支，等于把“包级读数被当成局部改写”的错误从 opening 层搬到复合层。它是 P1-7 完成后的下一步，不是本轮的替代品。

只在 prompt 里加一句“复合候选不要用来改 opening”没有采用：prompt 文案不是判定，`openingCandidateAuthorises` 是纯函数，模型提交或手改的请求都能绕过一句提醒。授权条件必须落在判定函数里。

保持现状、等下一次实验没有采用：现状已经在 A 的 `mechanism-flag` 上出现过“统计移动但方向不利”，只要方向转正就会触发不健全授权。这是与某次结果无关的结构缺陷，等待只会让它更晚被发现。

用配对胜率替代机制端点做放行没有采用：现有口径规定机制端点不是强度，强度只由 `plan:gate` 与 `plan:arena` 回答（n≥176、预注册 15pp 一类门槛）。把胜率提前到候选选择，会烧掉确认期样本，也无法解释为什么移动。

把探索期的模型反馈直接当作确认没有采用：候选在看结果之后被挑选，配对样本不再独立，这正是 P0-2 要避免的偏差。

## Consequences

本提案关闭一条不健全授权，并补上三样东西：决策时刻的资源读数、可检查的职责与回合表示、可审查的产物分块。收益是复合策略第一次有了“测量—修订—确认”的完整路径，而不是把包级读数塞进 opening 授权。

代价要写明。P0-1 落地后，复合候选在管线里只能测量、不能改写，直到 P1-7 完成；这是有意的能力回退，回退期间复合实验的产物仍可读、可比较，只是不能生成 accepted 改写。P0-3 与 P1-4 会增加计划 schema 与 lint 表面，必须用版本门控保持旧产物可读、旧 planId 不变。

风险有三条。新的端点与校正规则会让既有实验的判定不能直接比较，报告需要标口径断点。`OPENING_MECHANIC_IDS` 与牌组解耦会改变端点集，旧读数只能按旧口径读。两阶段流程会让单次实验的周期变长，因为探索与确认不能共用种子。

已有负结果必须原样保留：两份实验的 `reflect: not-run`、`heldout: not-run` 与 `positiveRewriteVerified=false` 不因本提案重跑或覆盖；修复后的 probe 报告里“未改 opening 却跑了 held-out”的描述性比较也只作描述，不升级为强度结论。

本提案不改变结论边界（见 Problem），只补齐能检验它的设施：在 P0-2 与 P0-3 落地之前，任何“模型能不能自主发现路线”的判断都仍然缺读数。
