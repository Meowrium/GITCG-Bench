# Agent Note: Harness 机制矩阵核查（M1–M12）与 N1/N2 等价物判定

Status: proposed — 只读核查结果：矩阵逐格已填、N1/N2 判为「部分等价、不足以直接列新增需求」；未改任何运行时代码，待核销

## Problem

[harness-mechanism-audit-plan.md](../../../../packages/gi-agent/docs/harness-mechanism-audit-plan.md) 要求先回答「机制是否存在、主流程是否使用、是否有强度证据」再决定是否新增机制；该计划的 M1–M12 矩阵 12 行 × 5 列全为「待查」，且计划自定的交付物（核查结果写入单独记录）在 docs/records 下不存在（open backlog E1）。同时 N1「跨代反例注册表」与 N2「统一评测预算调度」两项候选新增点要求先排除已有等价物，该核查同样未做（E3）。

没有这份核查的直接后果是：无法区分「机制缺失」与「机制存在但没被采用/没被证明」，新增需求可能重复已有设施，也可能把「没人用」误判成「没有」。

## 核查范围、方法与限制

本轮为只读核查：读源码、读配置默认值、读已落盘产物与既有记录，不跑新实验、不改任何运行时代码，也不回填计划文档里的矩阵（该计划明确要求结果另写记录，本文件即该记录）。

证据分四级，逐项标注：代码（判据/编排/渲染，带 file:line）、配置（默认值、开关、主实验是否启用）、产物（相对路径与字段；缺字段区分「未产生」与「旧产物没有该字段」）、强度（对照设计、配对方式、样本量、区间）。

四项结论词按计划口径：已证实（代码与产物都指向同一结论）、已否定（有反证）、未判定（证据不足或未跑对照）、部分（存在且有接线，但缺某一环，逐项写明缺哪一环）。

检索范围与关键词（用于 N1/N2 与 B3 的「不得以零命中证明不存在」）：源码 packages/gi-agent/src 全树 grep 反例 / counterexample / failure-set / failureSet / scenario / corpus / registry；docs/records 全树 grep 反例 / 回归集 / counterexample / regression set / failure scenario；并对命中逐条判性质。命中统计：src 反例 3 处（均为 lint 举例与实测说明）、counterexample 0、failure-set 与 failureSet 0、scenario 0、corpus 8 个文件、registry 13 处（卡效 registry、temporal profile registry、final-analysis registry）；docs/records 反例 13 个文件、回归集 0、counterexample 0、regression set 0、failure scenario 0。命中项都不是「失败场景注册表」，判定依据写在下文 N1 一节。

另一处必须提前声明的限制：本仓没有「主实验配置文件里逐项列出这些开关」的单一真源，因此「默认启用」列只写 CLI 缺省值与代码门控；「主实验是否真开」只能按已落盘记录与目录反推，反推不到就写未判定，不按「没看到」推断「没开」。

## 总核查矩阵

| 编号 | 机制 | 存在 | 默认启用 | 进入反思 | 影响采纳 | 有强度证据 |
|---|---|---|---|---|---|---|
| M1 | GamePlanV2 意图层 | 是（game-plan-v2.ts:196-200、intent-machine.ts） | 否（--strategy-form 缺省 v1，run-plan-author.ts:182/280） | 是（无条件装配；无意图则段空，run-plan-reflect.ts:1921） | 否 | 否（0/27 零采纳＋强制探针 6/6，2026-09-30-intent-option-sequences.md:672） |
| M2 | 意图内脚本序列 | 是（game-plan-v2.ts:132/172、script-compile.ts、intent-machine.ts） | 否（--option-sequences 缺省 off，run-plan-author.ts:190、run-plan-reflect.ts:382/524） | 是（有脚本事件时注入读数段） | 否 | 否（同一记录的 A/B：0 采纳；qm on 臂 r0 池化 −66.7pp） |
| M3 | 路线审计 route_audit | 是（cli/route-audit.ts:152/156、agent-loop.ts:124/565/1377-1390） | 否（--route-audit 缺省 off，且要 --patch 与 --turns≥3，run-plan-reflect.ts:426/542/616-621） | 是（on 时注入证据段，run-plan-reflect.ts:235） | 是（on 时：审计先于首个 patch，分支绑定允许 ops，route-audit.ts:31-49） | 未见（未找到强度对照记录） |
| M4 | opening 候选与替代路线 | 是（opening-probe.ts、opening-candidate-plan.ts、opening-prereg.ts:59/243） | 否（探针阶段缺省关；授权要求过 flip 闸，route-audit.ts:73-92/201-236） | 是（有旁档时注入，run-plan-reflect.ts:228/1960-1989） | 是（opening_rewrite 需候选内容绑定，route-audit.ts:268） | 未见（授权机制有，强度对照无） |
| M5 | branch-Q 决策点反事实 | 是（learning/attribution/branch-q.ts、branch-q-scan.ts:134、cli/run-branch-q-scan.ts） | 否（独立 CLI 产旁档） | 是（有旁档且非 portfolio 时注入，run-plan-reflect.ts:259/2005） | 否（段内明写读数是读数、不是强度证据） | 未见 |
| M6 | 链归因 | 是（chain-stats.ts、chain-stats-io.ts、attribution/chain-attribution.ts） | 是（随 reflect 装配计算） | 是（作为 # Intent mesh 的 chains: 子节，同一渲染器，run-plan-reflect.ts:117-127/1912） | 否（读数是读数；但 chains 键是 ruleVerdicts 合法名字面） | 未见 |
| M7 | 宏动作归因 | 是（learning/attribution/macro-attribution.ts、cli/run-macro-attribution.ts:9-26） | 否（独立 CLI） | 否（run-plan-reflect.ts 无 macro 段；检索词 macro-attribution/macroAttribution 命中 0） | 否 | 未见 |
| M8 | 预注册规则消融 | 是（rule-ablation.ts:55/295/389-401/855；package.json:43） | 否（独立 CLI，需预注册文件） | 否 | 否（人工读，无自动闸） | 否（设施已落地、真实大实验未跑，2026-11-04-rule-ablation-prereg.md:3） |
| M9 | 配对胜率闸 plan:gate | 是（plan-gate.ts:119-129/515-537；cli/run-plan-gate.ts） | 否（独立 CLI；reflect 侧 --strength-gate 缺省 off，run-plan-reflect.ts:535-537/626） | 是（on 时 adoptionNote 落 sampling.adoptionNote，run-plan-reflect.ts:3468-3470） | 是（reject/no-op/守卫 inconclusive 阻止；普通 inconclusive 放行留痕，plan-gate.ts:93-94/527-529） | 仅冒烟（output/_strength-gate-smoke-20261009），无强度对照 |
| M10 | validate / fields-lint / 静态回放 | 是（validate.ts、fields-lint.ts:223（15 类）、plan-replay.ts:1811/1829/1874） | 是（author/reflect 主流程校验；patch 断言仅声明时） | 是（issue 回灌 author/reflect 循环） | 是（校验失败阻断写入/final；formal-portfolio-gate 为恢复档） | 未见（计数修复批非强度对照） |
| M11 | 自适应配对续打 | 部分（decideDeepen branch-q-scan.ts:134、shouldDeepen branch-q.ts:175、estimatePotentialAdaptive potential.ts:580；服务反事实 rollout，不服务配对闸） | 否（只随 branch-q-scan/chain-probe 跑） | 否 | 否 | 未见 |
| M12 | 执行期 search-gate | 是（search-gate.ts:55/90/99-100） | 否（enabled 缺省 false，search-gate.ts:37） | 否 | 否 | 是（负向：P0 ΔWR −29.2pp，修复后 −8.3pp 与纯树同值并暂停，2026-09-30-route-a-gated-search.md:5-8） |

## 逐项记录（M1–M12）

每项按计划要求的六个字段写。结论词：已证实 / 已否定 / 未判定 / 部分。

### M1 GamePlanV2 意图层

- 结论：部分——存在、能被提示词要求、也进入反思证据面；缺的是「模型愿意写」与「写了更强」两环。
- 代码证据：schema 面 game-plan-v2.ts:196-200（GamePlanV2 = GamePlanV1 + intents）与 :132/:172（intent 内 script）；状态机 intent-machine.ts（buildIntentIndex/stepIntent/resetIntentSlot）；读数侧 mesh-stats.ts（collectMeshStatics/aggregateMeshTraces）。
- 配置证据：--strategy-form 缺省 v1（run-plan-author.ts:182/280-281）；提示词片段 mesh-authoring.md 与 mesh-v2-spec.md 只在 v2 下拼装（cli/plan-prompts.ts:151-153/298-306，run-plan-author.ts:1893），因此缺省路径不要求写 intents。
- 产物证据：reflect 侧 formatIntentMeshSection 无条件装配（run-plan-reflect.ts:1921），无意图组时打印「零意图组 n」且段为空；即「产物里能看出没写」，不是「产物里没有该字段」。
- 强度证据：未见。仅有采纳侧读数：A/B 双模型 0/27 零采纳（ds 0/18 + qm 0/9）、强制探针 6/6（2026-09-30-intent-option-sequences.md:672）。这两个读数证明「写得出但不写」，不证明强度。
- 边界：0/27 是提示词投递后的采纳率，不能推出「意图层无价值」；反之 6/6 只证明模型会照抄强制骨架，也不能推出意图层有效。

### M2 意图内脚本序列

- 结论：部分——机制与读数齐备，采纳率与强度都未建立。
- 代码证据：script 键与步序语义 game-plan-v2.ts:112-132/172；编译器 script-compile.ts（compileComboLines）；执行期 resolveScriptSteps/noteScriptExhausted（intent-machine.ts）；归因键 intentRuleRefOf 见 game-plan-v2.ts:219-226。
- 配置证据：--option-sequences 缺省 off（run-plan-author.ts:190、run-plan-reflect.ts:382/524），且只在 --strategy-form v2 下有意义（嵌套门控，cli/plan-prompts.ts:59-69）。
- 产物证据：reflect 侧有 reflect-script-readout.md 段与 trace 的 script 事件词表（trace.ts 的 script 字段）；未开开关时产物不携带脚本键（旧形状逐字节不变）。
- 强度证据：未见。同一 A/B 记录里 on 臂出现 r0 池化 −66.7pp 的提示词负担效应（qm 批，reflect 一轮自救），即「开开关反而先变差」。
- 边界：−66.7pp 是打包效应（含骨架段与 ⑪⑫ 增补），不能归因到脚本机制本身；分离实验未做。

### M3 路线审计 route_audit

- 结论：已证实（存在且在主流程被强制使用，但只在 on 档）——这是本轮唯一一个「机制能机械约束采纳」的短视决策项。
- 代码证据：六分支闭集 cli/route-audit.ts:152；每分支允许的 ops 与证据条件写在 :31-49；候选内容绑定 :73-92 与 :201-236；服务端派生绑定 candidatePlanBindingOf :268；命令处理 agent-loop.ts:1377-1390（含「未开启则协议错误」:1381）。
- 配置证据：--route-audit 缺省 off（run-plan-reflect.ts:426/542-546），要求 --patch 且 --turns ≥ 3（:613-621 两条 fail-fast），因为审计本身占一轮。
- 产物证据：reflect.reflection.json 的 routeAudit 键（不进计划、不进 planId，run-plan-reflect.ts:435）；agent-loop 统计 stats.routeAudit（submitted/rejected/branch，agent-loop.ts:403-413），off 时不落键。
- 强度证据：未见。docs/records 里 route_audit 相关记录为 composite-atomic-commit 与 opening-probe-candidate-authorization，都是机制与授权口径，没有「开审计 vs 不开审计」的强度对照。
- 边界：审计强制「先定路线再改树」，不保证路线判断正确；keep 只是「本轮不换路线」，不是「路线已被证明正确」。

### M4 opening 候选与替代路线

- 结论：部分——候选生产、预注册与「授权」（opening_rewrite 必须绑定受测候选）齐备；强度对照未见。
- 代码证据：探针与候选 opening-probe.ts、opening-candidate-plan.ts；预注册两阶段 OPENING_PREREG_PHASES = exploration/confirmation（opening-prereg.ts:59）与种子阶梯/重叠判据 seedLadderAuditOf（:138）；授权三分条件 openingCandidateAuthorises（cli/route-audit.ts:211）与 compositeCandidateAuthorises（:294）。
- 配置证据：driver 侧探针阶段缺省关闭（2026-11-01-opening-probe-candidate-authorization.md:3 「driver 默认关闭的探针阶段按代生产并送达」）；评分侧一旦引用过期旁档，opening_rewrite 一律拒绝（route-audit.ts:84）。
- 产物证据：reflect 注入 formatOpeningProbeSection（run-plan-reflect.ts:228/1960-1989）；无旁档时不注入并打印一行说明。
- 强度证据：未见。已有记录只到「通道与授权」层，没有 opening 候选 vs 基线的配对胜率对照。
- 边界：过 flip 闸只说明该候选在探针读数上不劣，不等于整包强度；授权严格性也不能代替强度证据。

### M5 branch-Q 决策点反事实

- 结论：部分——机制存在且能进反思证据面；它被明确定位成读数而非裁决依据。
- 代码证据：branch-q.ts（单点报告、shouldDeepen:175）、branch-q-scan.ts（整局扫描、decideDeepen:134）、CLI cli/run-branch-q-scan.ts；渲染 branch-q-scan-section.ts。
- 配置证据：需要先跑 CLI 产出旁档；reflect 侧装载失败只降级一行说明，不阻断（run-plan-reflect.ts:1996-1999 注释与实现）。
- 产物证据：reflect 注入 formatBranchQScanSection（:2005），portfolio 模式跳过（:2000-2003）；段内「噪声内点标 n/a、候选截断点 regret 是下界」。
- 强度证据：未见。段内自述「读数是读数、不是强度证据」，强度裁决只走 plan:gate / plan:arena。
- 边界：不能把 branch-Q 的 regret 或 blunder 计数当作「该计划更弱」的证据；它只描述单点替代动作的估计差。

### M6 链归因

- 结论：已证实（存在且进入反思）——但读数是描述性的，不进入采纳判定。
- 代码证据：chain-stats.ts（aggregateChainTraces/resolveChainCounts/buildChainStatsReport）、chain-stats-io.ts（run 目录解析）；L3 契约 side attribution/chain-attribution.ts。
- 配置证据：无开关——reflect 装配时按 run 目录机械计算（run-plan-reflect.ts:197-198 复用同一 listGameDirs/traceFileNameOf）。
- 产物证据：# Flag chains 段泛化为 # Intent mesh 后，chains: 子节用同一行渲染器逐字段保留（run-plan-reflect.ts:117-127/1912）；缺该局 trace 时按局跳过并说明（:915）。
- 强度证据：未见。
- 边界：chains 键是 ruleVerdicts 的合法引用名面，因此「能影响反思内容」；但链归因本身不给强度结论，也不能据此删规则（删规则需消融或闸）。

### M7 宏动作归因

- 结论：已证实存在，已否定「进入反思」——它是独立 CLI，不在 reflect 段里。
- 代码证据：macro-attribution.ts（截断 Shapley）、cli/run-macro-attribution.ts:9-26（输入 comboLines → 轨迹折叠 → 输出 macro-attribution/macro-attribution.json + .md）。
- 配置证据：显式 CLI 调用；无 reflect 开关。
- 产物证据：输出目录 <out|run-dir>/macro-attribution/（run-macro-attribution.ts:25/1253）；reflect 侧检索 macro-attribution/macroAttribution 命中 0（检索范围 run-plan-reflect.ts 全文）。
- 强度证据：未见。
- 边界：「未进入反思」是就当前 reflect 装配而言；不排除人工读该 JSON 后再写进 note-file 的路径，但那条路径不是机械接线。

### M8 预注册规则消融

- 结论：部分——设施与预注册绑定齐备（含 basePlan sha256 冻结）；真实大实验未跑，强度证据为空。
- 代码证据：rule-ablation.ts:55（schema）、:295（parseRuleAblationPrereg）、:389-401（validateRuleAblationIdentity 校验 planId 与 sha256）、:855（bootstrapClusterPercentileCiOf）、correctedAlphaOf；CLI package.json:43。
- 配置证据：独立 CLI，需预注册 JSON；不接 reflect/author。
- 产物证据：RULE_ABLATION_REPORT_SCHEMA 报告；本轮未找到任何 output 目录下的真实消融报告（检索范围：docs/records 引用与 package.json 脚本名册，未做 output 全树 grep——该目录体积大，全树 grep 在本机超时）。
- 强度证据：未见。实现记录自述「G1 原公式、旧 output 与真实大实验均未改动」（2026-11-04-rule-ablation-prereg.md:3）。
- 边界：sha256 冻结保证「预注册绑定的计划没被换掉」，不保证消融臂的对手/种子/局数足够；设施就绪不等于有结论。

### M9 配对胜率闸 plan:gate

- 结论：已证实（存在、能阻止采纳、留痕规则明确）；强度对照未见（只有冒烟目录）。
- 代码证据：GATE_DEFAULTS（alpha 0.05 / minEffect 0 / bootstrap 10000 / 固定 RNG 种子，plan-gate.ts:119-129）；三区裁决 judgeGate 与 exitCodeOf（:515-581）；shouldBlockAdoption（:527-529）与 adoptionNote（:529）。
- 配置证据：独立 CLI（--games 每批固定、--min-effect 分数、--bootstrap，cli/run-plan-gate.ts:111-120/161/183）；reflect 侧 --strength-gate 缺省 off 且要求 --patch（run-plan-reflect.ts:535-537/626）。
- 产物证据：on 时把闸读数写进 plan.sampling.adoptionNote（run-plan-reflect.ts:3468-3470），并逐层落盘（:3240/:3287/:3303）。
- 强度证据：仅冒烟（output/_strength-gate-smoke-20261009）；无「开闸 vs 不开闸」的采纳后强度对照。
- 边界：普通 inconclusive 放行并留「无强度证据」，因此闸只挡「显著更差」与「守卫触发」；把放行读成「已证明不变差」是误读。

### M10 validate / fields-lint / 静态回放

- 结论：已证实（主流程强制、能阻断）；覆盖的是静态约定，不是行为等价。
- 代码证据：validate.ts（schema/身份/字段校验）；fields-lint.ts:223 的 15 类 PlanLintKind：chain / contradiction / card-face / repetition / sequence / mesh / reason-immediacy / tuning / script / reason-defid / estimate-blindspot / estimate-leg-true-zero / play-timing / energy-feasibility / roles；静态回放 plan-replay.ts:1811/1829/1874（verifyPatchAssertions / Chain / Portfolio）。
- 配置证据：author/reflect 主流程默认启用；patch 断言只在 patch 命令声明时生效（PatchAssertion 来自 patch 命令，不是计划字段——game-plan-v1.ts / game-plan-v2.ts 里没有 assertions 字段，检索词 assertions 命中 0）。
- 产物证据：lint issue 回灌到 author/reflect 循环（如 run-plan-reflect.ts:745/1731 的白名单与 ruleVerdicts 校验）；静态回放的 no-target 归因区分 trace 与 static 两源（plan-replay.ts:1730/1753）。
- 强度证据：未见。计数修复批（2026-09-17 / 2026-09-21 count-fix-batches）修的是读数口径，不是强度对照。
- 边界：lint 通过只说明静态约定成立；claim 未覆盖「意图可达性」「脚本终止」「路线切换后的无关改动」等，逐项缺口见下文 C1。

### M11 自适应配对续打

- 结论：已否定（就「配对闸按区间加局」这一用途）——自适应设施存在，但服务反事实 rollout，不服务采纳闸。
- 代码证据：shouldDeepen（branch-q.ts:175）、decideDeepen（branch-q-scan.ts:134，ci-within-tau 不加深）、estimatePotentialAdaptive（potential.ts:580：K=16 起步、半宽 > τ 加倍到上限）；调用点 branch-q 扫描 CLI（cli/run-branch-q-scan.ts:584）与 chain-probe.ts:1048/1052。
- 配置证据：plan:gate 的 --games 是单次固定值（cli/run-plan-gate.ts:161），GATE_DEFAULTS 无 escalation / 加局字段（plan-gate.ts:119-129）；reflect 的 strength-gate 也只是逐证据目录跑一次闸（run-plan-reflect.ts:3242 附近）。
- 产物证据：闸报告 params 只有固定 games；本轮未新读 rerun-budget 目录（backlog E2 已记录其 params.games=20 且无 escalation 键），不重复引用该读数。
- 强度证据：未见（该机制没有强度对照，因为它不是强度机制）。
- 边界：不能写「自适应续打不存在」——存在，且被 branch-q 扫描使用；能写的是「配对闸没有按区间加局」。

### M12 执行期 search-gate

- 结论：已证实存在且缺省关闭；强度证据为负向（搜索=净伤害），路线已暂停。
- 代码证据：search-gate.ts:37（缺省关，未开启时 trace 逐字节不变）、:55（四触发）、:90/:99-100（resolveSearchGateConfig 的 enabled 取值）、:131；执行期接管点 plan-player-io 侧（trace search? 增量键）。
- 配置证据：--search-gate 需显式开；主流程缺省不传即关（batch-runner 的 searchGate 可选配置）。
- 产物证据：trace 的 search? 增量键与 plan:batch 配置通道；未开启时无该键。
- 强度证据：是（负向）——P0（250ms 预算 + 三触发）ΔWR −29.2pp；预算修复后 −29.2 → −20.8 → −8.3pp @5000ms，与纯树对照臂完全同值；2026-09-30 起暂停（2026-09-30-route-a-gated-search.md:5-8）。
- 边界：该负向读数不能推出「搜索无用」；它证明的是「在当前叶值（HP）与预算下无增益」，根因记为预算截断 + 叶值无信息。

## 一、短视决策（A1–A4）

A1 意图与脚本是否被真实采用：已证实「写得出但不写」。提示词侧只在 --strategy-form v2 拼 mesh 片段（cli/plan-prompts.ts:298-306），执行侧 trace 的 intent / intentVerdict / script 键只在计划声明后出现；采纳侧读数是 0/27（ds 0/18 + qm 0/9，投递逐字证实）与强制探针 6/6（2026-09-30-intent-option-sequences.md:672）。这组读数把「能力问题」与「意愿问题」分开了，但没有强度结论。

A2 路线审计是否先于修改并约束后续命令：已证实（仅 on 档）。--route-audit on 时审计占一轮且必须早于首个 patch / switch_route / draft / final（run-plan-reflect.ts:616-621 的 turns ≥ 3 强制就是为此）；分支与允许 ops 的绑定在 route-audit.ts:31-49，服务端派生 candidatePlanBindingOf（:268）；审计记录落 reflect.reflection.json 的 routeAudit 且不进计划（run-plan-reflect.ts:435）。六类分支闭集见 ROUTE_AUDIT_BRANCHES（route-audit.ts:152）。

A3 路线判定是否有行为证据：未判定（偏向「只有文本与统计读数」）。审计证据闭集由 buildRouteAuditEvidence 装配：displayStats 只收真的有读数的指标行（route-audit-evidence.ts:87）、anchor refs 只收侧档里真实存在的下标（:26/:51）、opening 候选带 flipPassed（:133）。检索 route-audit-evidence.ts 未见多步续打、候选路线互相对打或完整对局对照的装配（关键词：续打 / rollout / multi-step）。因此 keep 只能读成「本轮不换路线」，不能读成「路线已被证明正确」；路线切换后是否重测取决于 --strength-gate（缺省 off），未见强制重测。

A4 多步结构是否改善强度：已否定「有单变量对照」——意图、脚本、路线切换三者都没有各自的开/关强度对照（M1/M2/M3 的强度列均为未见或趋无）。现有读数是采纳率、覆盖率与提示词负担效应，不能替代配对胜率。

## 二、条件分支覆盖（B1–B5）

B1 分支证据是否进入反思：已证实（条件性）。branch-q-scan 旁档存在且非 portfolio 时注入 # Branch-Q scan 段（run-plan-reflect.ts:2000-2013），段内明写读数不是强度证据；引用闭集由 agent-loop 的 valid.add 与 verdictCoverageInputOf 决定（run-plan-reflect.ts:2127-2128/2843-2847）。因此它能影响「模型改什么」，但不改变「采纳与否」。

B2 off-policy 与其他路线证据是否被使用与分账：部分。证据来自本侧各 run 目录（按 group label 逐组装配），与当前树的读数在段内分开渲染；但「读了别人的轨迹只改当前树」的归因错位风险没有被机械拦截，只有段内口径提示与 portfolio 跳过（run-plan-reflect.ts:2000-2003）。

B3 历史反例是否跨代保留：见 N1（结论：部分等价，缺持久化场景集）。检索范围与关键词已在上文「核查范围」列明，命中项逐条判性质：docs/records 的 13 处「反例」全部是叙述性引用（合法反例列、实测反例说明），不是注册表；src 的 registry 13 处是卡效 registry、temporal profile registry 与 final-analysis registry。

B4 未覆盖场景是否被误记为零失败：风险点已定位。plan:gate 区分三区并把守卫触发统一记 inconclusive（plan-gate.ts:84-94）；静态回放的 no-target 区分 trace 与 static 两源（plan-replay.ts:1730/1753）；但 branch-Q 扫描侧检索 not-run / inconclusive / unseen / no-target 均为 0 命中，段内只有「噪声内点标 n/a」与「装载失败一行降级」，没有「本分支未跑到」的显式状态。也就是说：branch-Q 段里「没有出现」与「跑了但为零」在字段层不可区分。

B5 覆盖率与强度是否分开：已证实分开，但依赖读者自律。覆盖率/兜底率是 trace 汇总读数（trace.ts 的 decisionCounts/coverage/choiceCoverage），强度裁决只走 plan:gate 与 plan:arena（多份文档头注同口径）；branch-Q 段内也明写「读数是读数、不是强度证据」。

## 三、跨步骤一致性（C1–C4）

C1 静态检查覆盖了哪些约定：部分。fields-lint.ts:223 的 15 类 PlanLintKind 对应计划列的八条约定中的六条：规则遮蔽由 ①（链内条件包含）与 ①c（跨 scope 遮蔽）承担，重复规则由 ② 与 ⑤ 承担，前后条件矛盾由 ③ 承担，旗标读写由 ⑥（sequence/旗标链）承担，资源预算由 ④（骰子闸 vs 费用）与 ⑮（能量可行性）承担，意图可达性由 ⑦（mesh）承担。未找到对应 kind 的两条：脚本终止（script 类检查存在，但本轮未逐条核「终止/耗尽」判据）与「路线切换后的无关改动」（该项由 plan-diff 的机制轴与 route-audit 的分支绑定承担，不在 lint 内）。因此不能写「静态检查覆盖八条」，只能写「六条有明确 kind，两条落在别的层或未核」。

C2 修订范围是否由 diff 强制约束：部分。plan-diff.ts:111 的 PLAN_MECHANISM_AXES 与 :196 classifyPlanDiff 给出机制轴分类（byAxis 叶计数），供候选声明的机制轴与实际 diff 对账；原子提交与整包绑定见 implemented/architecture/2026-11-03-composite-atomic-commit.md 与 cli/accepted-patchset.ts（accepted-patchset.json，:42/:58/:84）；route_audit 分支与实际修改范围不符时的拒绝路径在 route-audit.ts:73-92（opening_rewrite 的内容绑定）。缺口：diff 轴分类本身不判「是否越界」，越界判定分散在 route-audit 与 patch op 校验里，没有单一入口。

C3 静态回放的边界是否被正确表达：部分。静态回放只求值 fields.ts 的静态面；跨回合旗标在静态回放里取空集，plan.flag.* 恒 false（fields.ts:107 的注记明写「缺省（静态回放等场景）= 空集」）。这是设计选择，但意味着「静态回放里某规则没命中」不能读成「该规则无效」。脚本不进入静态回放时是否有显式标注：本轮未找到独立标记（检索 plan-replay.ts 内 script 相关标注），因此存在假阴性被误读的空间。

C4 动态行为约定是否有独立核查：未判定。本轮为只读核查，未跑对局，未对含意图/脚本/跨回合旗标的计划做 trace 对照抽查。最小补证方法：从已落盘 run 目录取 3–5 个含 intents/script 的计划，逐条比对声明的进入/退出/资源消耗与 trace 的 intentVerdict/script 事件；成本 = 零新对局（只读产物）。

## 四、信用分配（D1–D4）

D1 branch-Q 的实际用途：已证实为「诊断与反思证据」，不参与候选排序或采纳判定（段内自述 + M9 的裁决只由 plan:gate 给出）。是否包含实际行动而非模型偏好候选：branch-q 的 candidates 来自决策点实际候选集合，但本轮未逐行核对「候选是否被实际执行过滤」，标记未判定。

D2 链与宏读数是否被过度解释：部分。落盘契约有专门的读数纪律文档（docs/contracts/attribution-readings-discipline.md，属 L4 口径层），说明「读数不是因果结论」；但 chain-attribution / macro-attribution 的状态枚举（未锚到、缺谓词、不可识别）本轮未逐项核对是否全部保留，标记未判定。

D3 预注册消融是否真按预注册执行：已证实「按预注册绑定」这一半。parseRuleAblationPrereg（rule-ablation.ts:295）与 validateRuleAblationIdentity（:389-401）用 planId + sha256 拒绝「计划文件已变或声明过期」；多重比较用 correctedAlphaOf（Holm 类 step-down）；机制读数与胜率端点分开（endpointReadingOf / metricValueOf）。未证实的另一半：没有任何一次真实大实验产物（实现记录自述大实验未改动），因此「按预注册跑到 n 与校正」只有代码证据。

D4 配对胜率闸如何影响采纳：已证实。adopt / reject / inconclusive / no-op 三区加 no-op 的处理见 plan-gate.ts:515-529；**普通 inconclusive 允许带说明采纳**（:93-94 与 :529 的 adoptionNote），守卫触发的 inconclusive、reject、no-op 一律阻止（:527-529）；说明写到 plan.sampling.adoptionNote（run-plan-reflect.ts:3468-3470）。零差分与样本不足走守卫 → 记 inconclusive，不误判成显著退化（:84-94）。

## 五、有效搜索深度（E1–E5）

E1 自适应续打是否接入实际评测：部分。它接入了 branch-Q 扫描的实际评测（cli/run-branch-q-scan.ts:584 调 decideDeepen，逐点记录 stages：rollouts / ci_half / newly_run / deepens / stop_reason），但没有接入配对胜率闸或反思采纳（M11）。提前停止与加深条件确实写进报告（point.stages 与 stop_reason）。

E2 加深判据是否被使用：已证实（在该 CLI 内）。shouldDeepen 的调用点是 branch-q-scan.ts:144（decideDeepen 内），judge 输入为 regret / regret_ci95 / tau / k / kMax；阈值与预算来自 CLI 缺省 --k-min 16 / --k-max 128 / --tau 0.05（run-branch-q-scan.ts:15/48/170，5pp），非法 tau 启动报错（:232-233）。

E3 执行期搜索与学习期评测是否分开：已证实。执行期搜索缺省关闭（search-gate.ts:37，未开启时 trace 逐字节不变），开关是每批显式配置；已暂停的路线 A 把「含门控搜索的臂」与纯树对照臂分开报告（2026-09-30-route-a-gated-search.md:5-8 的 ΔWR 三档同臂内演进 + 与纯树同值），未把该路线当作已证明的强度来源。

E4 是否有跨评测层的统一预算：见 N2（结论：分层预算已存在，统一自适应调度未见）。

E5 成本与收益是否同时报告：部分。experiment-tier 把每层成本（games / LLM 会话 / tokens）与预算写进产物（experiment-tier.ts:20-27 的纪律与 :194-208 的 cost/budget 渲染），锦标赛侧有阶段计数与失败计数；但「增益与成本同表」的统一报告未见（同一次实验里把 deltas 与 token/对局数并排的能力没有单一入口）。

## 六、N1 / N2 等价物判定

### N1 跨代反例注册表

判定：部分等价，尚不足以把「注册表」当既有能力核销；但也不等于「什么都没做」。已存在的等价物有四类，逐类说明缺哪一环。

第一类，冻结与重跑设施：seed-pools/1 的 E/V/H 三池（seed-pools.ts:55/434/485/655，访问矩阵与轮换）、final-analysis/1 的 H 一次性记录（final-analysis.ts，registry 拒绝同一 H 的第二次最终分析）、frozen-plan-rerun/1 的「同一冻结 plan 在 E_r 与全新 V_r 上重跑」（frozen-plan-rerun.ts:39/41/644）。这一类的对象是**种子**与**计划**，不是**失败场景**：它保证「同一随机性不被复用」与「同一 plan 可重测」，不保证「某代踩过的坑会被后代重跑」。

第二类，预注册绑定：rule-ablation 用 planId + sha256 冻结基线（rule-ablation.ts:389-401），opening-prereg 用 exploration/confirmation 两阶段与种子阶梯重叠判据（opening-prereg.ts:59/138）。这一类冻结的是「预注册时的计划与种子」，也不保存失败场景。

第三类，一次性断言：patch 命令携带 PatchAssertion，静态回放验证（plan-replay.ts:1811/1829/1874）。**关键缺口**：计划 schema 里没有 assertions 字段（game-plan-v1.ts / game-plan-v2.ts 检索 assertions 命中 0），因此断言随 patch 一次性使用，不随计划跨代存续。

第四类，审计绑定：accepted-patchset.json 只记录「这一包候选被接受时的投影」（cli/accepted-patchset.ts:42/58/84），是审计凭据，不是回归集。

结论：把「失败场景固定下来并要求后续候选重新通过」这件事，现有四类设施各覆盖一部分（冻结、重跑、预注册、一次性断言、审计绑定），但没有任何一处把场景集**持久化**并与「后代候选准入」连接。因此 N1 若要做，缺口是可命名的：场景集的存储与代次绑定 + 准入闸；且必须先解决 replay 侧零 seed 意识（见下节），否则跨池语料会污染。

检索声明（避免以零命中当不存在证明）：src 全树 counterexample 0 / failure-set 0 / failureSet 0 / scenario 0；docs/records 全树 回归集 0 / counterexample 0 / regression set 0 / failure scenario 0；「反例」13 个文件逐条为叙述性引用。语料类设施只有 plan-replay 的 ReplayCorpus（按 run 目录装载，:516）与 cf-probe 的语料通道，两者都不是失败场景集。

### N2 统一评测预算调度

判定：分层预算与层间准入已存在（不是「没有同名文件」），「按证据不足自动升级」的统一调度未见。

已存在的部分：experiment-tier 定义 T0–T3 四层与每层口径（T1 = 16 对种子零 LLM，T2 = 三对手各 100 局 held-out，T3 = 跨对手与跨模型），并写死「不得跳层」纪律——T2 需要每个 unit 的 T1 已正向且候选已冻结，T3 还需要 T2 已完成（experiment-tier.ts:20-66），每层成本（games / LLM 会话 / tokens）随产物落盘（:194-208），held-out 种子阶梯由 heldoutSeedLaddersOf / allHeldoutSeedsOf 生成（:209-240），池容量与保留冲突由 seedPoolReservationErrors 对账（:38）。锦标赛侧的调度器只负责并发与依赖（scripts/ops/tournament-scheduler.ts:39-157 的 partitionBatches / runBattleScheduler），async-pool 负责按桶限流（:96-133），二者都不是预算分配器。

缺的部分：层是**显式声明**的（--tier 由操作员给，scripts/ops/route-opening-composite-human-20261103.ts:207-216），没有任何代码读「证据不足程度」（如闸的 CI 宽度、配对不足数、守卫触发次数）后自动升层或加局；gate 的 --games 是固定值（M11）；branch-Q 的加深只服务反事实 rollout（E1/E2）。因此能写「分层预算存在、统一自适应调度未见」，不能写「没有预算调度」。

## 组合边界：plan-replay × seed-pools × frozen-plan-rerun

边界一（已核实且接线在主流程）：frozen-plan-rerun 与 seed-pools 的对账不是只存在于测试。validateFrozenRerunAgainstSeedPools（frozen-plan-rerun.ts:733-768）校验证据池/评级池的角色、代次与「每行 seed 确实属于声明池的显式清单」，CLI 侧在 scripts/ops/seed-pools.ts:275 与 :430 实际调用；assertCrnWithinPool（:723-728）只允许同一池内跨 plan 的配对，跨池直接抛错；computeFrozenPlanRerun（:644）的报告写 seedDisjoint: true（:714）与 independent-seed-cluster-bootstrap 的重采样字段（:700 区域）。

边界二（缺口，必须点名）：plan-replay 对 seed 零意识——plan-replay.ts 全文检索 seed 命中 0。回放语料按 run 目录装载（ReplayCorpus，:516），不携带 pool 标签、deriveVersion 或 frozenAt。后果：用静态回放做「跨代检查」时，语料可能来自不同池/不同派生版本，而回放结果不会提示这一点；若要拿 replay 当 N1 的场景集载体，这是必须先补的一环。

边界三（部分）：池标签确实写进对局产物（PlanBatchGameRow 的 deriveVersion / derivedSeeds / seedPool，batch-runner.ts:196-204），锦标赛侧用 reflectEvidenceSeedsOf(seedPools, r) 取该代证据池并要求每局落在 E_r 内（model-tournament.ts:1300；定义在 seed-pools.ts:842）。但没有找到「消费任意产物前强制校验池归属」的统一入口：消费方若不读这三个标签，仍可把不同池的行混在一张表里。

边界四（组合风险）：experiment-tier 与 opening-prereg 都是「层 + 种子阶梯」的设施，二者与 seed-pools 的三池是**三套独立的种子纪律**，目前只在「保留冲突」这一点上对账（seedPoolReservationErrors），没有一处统一证明「T2 的 held-out 阶梯 ⊂ V 池且与 H 不相交」。这是 N1/N2 若要动工时的前置校验缺口。

## Alternatives considered

- 只按关键词 grep 判「不存在」：排除。计划明确要求报告检索范围并逐条判命中性质，本记录已按此执行（见 N1 检索声明）。
- 直接把 backlog 的「未实现」当作结论写回：排除。本轮证据显示 M1/M2/M4/M5/M6/M10 都存在且有接线，只是缺强度证据；把「没强度证据」写成「未实现」会误导后续排期。
- 在核查计划文档里直接回填矩阵：排除。计划要求结果另写记录（本文件），矩阵保留为计划形态；计划的 Status 行已改指向本记录，避免读者把「待查」当作现状。
- 把 branch-Q 的 regret / blunder 读数当强度证据：排除。段内自述与 M9 的裁决分离都指向「读数不是裁决」。
- 用 output 全树 grep 找消融/重跑产物：本轮放弃。该目录体量大，全树 grep 在本机超时（一次 100s 未完成），改为按记录与已知目录定点核对；这一点写进未判定项，不用超时冒充「没有产物」。

## Consequences

E1 可核销：M1–M12 矩阵逐格已填（本文件「总核查矩阵」），且核查记录已产出（即本文件），满足计划对交付物的要求。

E3 可核销：N1/N2 均给出了「部分等价」的可命名缺口与检索声明；结论是「先补边界，再谈新增」，而不是「直接列两项新增需求」。

后续最小补证清单（按成本排序，全部零新对局起步）：其一，C4 动态行为抽查（只读已落盘 trace，成本最低）；其二，把 replay 侧补上 pool/deriveVersion 标签读取（改代码，成本小，是 N1 的前置）；其三，M8 真实消融跑一次（需对局预算）；其四，M3/M4 的开/关强度对照（需对局预算，成本最高）。

本记录不能支持什么：不能据此说「某机制无效」（除 M12 有负向读数外，其余缺的是对照而非反证）；不能把采纳率（0/27、6/6）当强度结论；不能把「矩阵已填」当成「机制已收敛」——矩阵只回答存在/使用/证据三问，不回答「该不该继续投入」。
