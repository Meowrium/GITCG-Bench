# Agent Note: oracle-free harness 计数口径修复批（§10.27–§10.46）

Status: implemented

## Problem

`packages/gi-agent/docs/oracle-free-harness-metrics.md` §10.27–§10.46 是 2026-09-21 至 2026-10-09 的修复批条目（含 §10.37b 的勘误），覆盖 patch 协议解冻 opening、静态回放语料域扩展、证据渲染视角、牌表标记、salvage、spend-planner、`opp.estimate.*` 盲区、结果指标 claim 与 `--evidence oracle-lite` 等。同属按日期追加的流水，不属于现行口径。

## Decision

以下为 §10.27–§10.46 的**逐字原文**（含各自的小节标题、证据路径与判据清单；迁移时未改写、未压缩）：

### 10.27 patch 协议解冻 opening（`revise_opening`，2026-09-21 B 线）

> 本节 = §10「已知计数偏差」的第 27 条。任务书原定记 §10.25，但该槽位已被同日早批的「多伤害实例表示口径」占用（§10.25）、§10.26 为锚点联动读数 ⇒ 本条落 §10.27（编号顺延，口径内容不变）。实现 = `plan-patch.ts` 的新 op + `prompts/harness-patch-reflect.md` 的协议章节；实验读数 = `output/laixiao-vs-shuizao-20260921/probe3/ANALYSIS.md`。

**改了什么**：patch 协议此前把 `opening` 与 `context`/`author`/`planId`/`parentPlanId` 并列冻结（prompt 原文 "System fields such as context / author / planId / parentPlanId / opening are not expressible in ops"）。本轮解冻 `opening`，其余系统字段仍冻结：

1. 新增 op **`revise_opening`**：`section`（封闭集合 `chooseActive` / `mulligan` / `reroll`）+ `entries`（**整节替换**的新条目数组，`null` = 清空该节）+ `reason` + 可选 `falsifiableClaim`。不做条目内部分应用（与 `revise_intent` 的整字段替换同纪律）；单树目标禁 `layer` 键、portfolio 目标必填（与 `add` / `set_fallback` 同纪律），层定位先于节校验。
2. `ruleRef: "opening:0"` **仍不是** `revise`/`remove` 的目标（opening 三节无 priority、按数组序求值），但报错从「ruleRef is invalid」改为指向 `revise_opening` 的专用指引（层化形态 `single:<label>:opening:0` 同）。合并后 verdicts 的归因键 = `opening:0`（层化 `single:<label>:opening:0`），并纳入 `isSyntheticPatchRef` 白名单——闭集 `collectRuleKeys` 只在**基树**至少有一条 opening 条目时才纳入该键，故「在空 opening 上加条目 / 清空 opening」两类合法修订此前会被劝告通道误报。
3. **校验与 lint 零新增判据**：合并结果仍由 reflect 的 `finalizeMerged` 跑**与全量稿同一份** `validateGamePlan` + `lintPlan`（含 `autoRepairPlan` 的 opening 条目剔除：牌表外角色/卡、无 keep/toss 选择器、空 `{}` 归一化）。本模块只做形状闸（section 词表 / entries 数组 / 成员为对象）与「节必须存在」的存在性闸。

**度量边界（消费方必读）**：

> ⚠️ **波 2 修订（2026-09-21）**：下条第 1 点（「静态回放不度量 opening 改动」）的**口径已翻转**——`loadReplayCorpus` 现在收 opening 决策点（`ReplayCorpus.openingPoints`）并在每次 patch 合并后回注 `opening replay (...)` diff（`formatOpeningReplayLine`）；第 3 点的「无 claim 指标」**仍然成立**（该 op 仍不写 `falsifiableClaim`，理由改为「回放 diff 即该 op 的机械反馈」）。逐项口径、实测可度量率与未修债务见 **§10.29**。下面三点保留 B 线当时的形态作历史记录（引用 2026-09-21 波 2 之后的读数时以 §10.29 为准）。

- **静态回放不度量 opening 改动**（⚠️ 已被 §10.29 翻转，以下为 B 线当时形态）。`loadReplayCorpus` 只收 `method === "action"` 的 trace 条目（`plan-replay.ts` 的 `if (e.method !== "action") continue`），而 opening 决策点（`chooseActive` / `switchHands` / `rerollDice`，trace 的 `PlanTraceMethod` 枚举）与 `selectCard` 一样**不进 hit-matrix**；回放又是拿**归档 state 签名**对修订树重新求值，opening 改动不改变任何已记录状态 ⇒ **纯 opening 修订的 replay diff 恒为 no-op**（fallback 率、per-rule 匹配面、migration 样本全不变）。这是**预期**，不得读成「修订无效」或「回放坏了」；协议文案已明写这一点。

- 逐 op 断言（`verifyAssertionsCore`）对无 `ruleRef` 的 op 直接 `continue` ⇒ `revise_opening` 恒无 `PatchAssertion` 行（与 `set_fallback` / 四个意图层 op 同）。验收口径 = **validate + lint**，强度须靠重跑对局（ablation 读 `reason`）。
- `falsifiableClaim` 的 mesh 求值器（`mesh-claims.ts`）只认意图/边/结构/采用四类指标，**没有 opening 指标**（求值对象是证据 run 的读数，不是修订树）⇒ `revise_opening` 写 claim 只会落 `unparsable`；协议文案要求该 op **不写** `falsifiableClaim`（`reason` 承载论证；波 2 起文案并指明「回放 diff 即该 op 的机械反馈」，见 §10.29）。
- **prompt 参照值断点**：`harness-patch-reflect.md` 改动 ⇒ `cli/plan-prompts.test.ts` 的 **PATCH 四值重钉（第九次）**；非 patch 的 10 条 sha 本轮**零变化**（patch 文案完全隔离在 `--patch` 追加章节，隔离用例机检）。跨该断点做 prompt 归因时须按新参照值复核。（波 2 后又重钉第十次/第十一次，基准以 `plan-prompts.test.ts` 的常量与注释为准。）
- **产物 schema 零变化**（B 线当时）：无新增 sidecar 键；`<out>.replay-report.json` 的 `patches[]` 记录里 opening-only 修订表现为 `assertions: []` + fallback 率不变（同 `set_fallback` 的旧形态）。（⚠️ 波 2 起该记录新增**增量可选键** `patches[].openingReplay`，见 §10.29；旧产物无该键 ⇒ 读侧按 n/a。）


**未做的口径取舍（明确记录）**：`entries` 是**整节**替换，无条目级 splice——本例（`laixiao` r0 计划）的 `mulligan` 有 18 条，整节替换成本高，故协议文案建议长节走全量 draft/final，本 op 定位在短的路线级节（`chooseActive` / `reroll`）。条目级 splice（`index` + 单条替换）留待后续增量；`selectCard` 段（同样不进回放语料）不在本轮解冻范围。

### 10.28 patch 协议形态摩擦与 mesh claim 空转（2026-09-21 修复批第一波）

> 本节 = §10「已知计数偏差」的第 28 条。两件都是**双闸门实验实测**暴露的（证据：`output/laixiao-vs-shuizao-20260921/probe3/reflect.r1.json` 的 transcript/reasoning + `plans/deepseek-flash/laixiao.r{1,2,3}.json.replay-report.json` 的 `patches[].meshClaims`）。实现 = `plan-patch.ts` 的 `addScopeIssue` / `mesh-claims.ts` 的 `METRIC_ALIASES` + `formatMeshClaimNote` / `prompts/harness-patch-reflect.md`。

**件① `add.scope:"phase:<id>"` 形态摩擦（轮次预算被吃）**：`add.scope` 要**裸 phaseId**（`"early_game"`），而 ruleRef/position 锚点用 `phase:early_game:21`。实测模型照 ruleRef 的形态写成 `scope:"phase:early_game"`：先撞 M5 position 报错、再撞 preflight 的 `is not an existing phaseId`，**两轮连续被拒**（`patchRejected=2`，4 轮预算吃掉 2 轮），轮次耗尽兜底写入文件。旧报错既无正例也无闭集，模型无法自我纠正。

- 报错升级（`addScopeIssue`）：`use "burst", not "phase:burst"`（正例）+ `the "phase:" prefix belongs to ruleRef, e.g. "phase:burst:20"`（归属）+ `available phaseIds: …`（当前树闭集；无 phase 链的树明写 `only scope "global" is available`）。单树与 portfolio 两条预检同源（后者加 `of layer <label>`）。
- **M5 position 报错一并带正例**：`scope` 写错且带 position 时模型第一轮撞的是 M5（只说「不同链」不足以让人看出形态错），故 `addPositionScopeIssues` 对 `scope:"phase:…"` 追加同一句裸 phaseId 提示。
- parse 层（非字符串/空 scope）报错同样带正例。**正确形态零行为变化**（既有 M5/闭集判据一字未改）。
- **prompt 侧的歧义源**：`harness-patch-reflect.md` 的 op 表只写 `scope` defaults to "global"，而 ruleRef 行给的是 `phase:burst:20` ⇒ 模型无从知道 scope 要去前缀。本批补 `add` 行括号说明 + 一条 `scope` vs `ruleRef` 前缀 bullet。

**件② `falsifiableClaim` 协议违约（机械核验空转）**：`# Falsifiable claims (mesh)` 段旧纪律写的是「**Every op's claim** — rule-level revise/remove/add included — must be one claim string in this grammar」。但语法只覆盖意图/边/结构/采用四类读数，**没有 rule 级指标**（perRuleHits / coverage / fallback / constraint-miss 都不在词表里），而实测证据树是 `zeroIntent`（V1 树）——该指令在树上**无解**：模型 17/17（laixiao r1–r3）+ 4/4（probe3）条 claim 全是 rule 级句子，全部落 `unparsable`，断言从未被机械核验；模型 reasoning 里明确读到「accepted as unparsable (no penalty except recorded)」⇒ 从未自我纠正。

- **prompt 重写（a）**：纪律改为「**只在语法有指标时写 claim**」；rule 级预测**搬进 `reason` 并省略 `falsifiableClaim`**（ablation 读 `reason`）。给**一正一反**两个示例：反例 = 实测形态的 rule 级句子 claim（`"falsifiableClaim":"global:6 perRuleHits should turn positive while coverage stays >= 87%"`），正例 = 同一 op 把预测写进 `reason`、claim 留空。`zeroIntent` 树上唯一能解析的指标（`zeroIntent == true`）明写「对你的修订什么也没说」。
- **回注闭环（b）**：`formatMeshClaimNote` 在 `unparsable > 0` 时追加一行 **claim issue**——期望格式（语法原样）+ 实际收到（claim 原文 JSON 引号）+ 出路（`move that sentence to reason and drop falsifiableClaim`）。走**既有** `statsNote` → agent-loop 的 patch 合并反馈通道，无新通道。
- **解析器放宽（c，边界收窄）**：新增 `METRIC_ALIASES` 归一化（求值口生效、报告保留原词）：`hits` / `ruleHits` / `perRuleHits` → `rules.hits`，`thenMiss` / `ruleThenMiss`，`constraint` / `constraintMiss` / `constraint-miss`，`availability(Miss)`，`previewFiltered(Miss)`——即核验行与 thenMiss 三分用的**摘要口径词**。**比较词一律仍拒**（`more` / `increase` / `turns positive` / `stays` 无数值界，收了等于伪造可核验性）；`global:6 …` / `rule global:5 …` 这类 rule 级目标形式词表里没有（求值对象是证据 run 的意图/边/结构读数），仍 `unparsable`。接受/拒绝边界由 `mesh-claims.test.ts` 的「metric 同义词放宽」describe 钉住。

**未做的口径取舍（明确记录）**：① `unparsable` 只作**建议性** issue 回注，**不拒绝 patch、不计入失败**——实测该形态匹配率 100%（21/21 条），硬拒会把每条 patch 命令都打回一次、吃掉四轮预算的一半（与件①同一种损失），而 ablation 侧 `unparsable` 本就等于「什么也没验证」；若要硬闸，须先有「模型已被告知正确形态后的重复犯」读数。② 未给 `falsifiableClaim` 增加 **rule 级指标族**（如 `rule:global:6 hits >= 1`）：那需要把证据 run 的 per-rule 读数（`summary.json` 的 perRule）接进 `MeshClaimContext`，且求值对象要从「证据读数」扩到「合并后静态回放」，超出本批范围（留待后续；当前形态 = prompt 明说省略 claim）。③ 静态回放不度量 claim，本批不改回放语料。

**prompt 参照值断点**：`harness-patch-reflect.md` 改动 ⇒ `cli/plan-prompts.test.ts` 的 **PATCH 四值第十次重钉**（`e4e0996b36092fbb → 789135b0c86b6156` / `c1b91630ed2c6c4b → fded61f8e322d795` / `06dbd67c35d02744 → cd5e85271b9d7170` / `f29970c9f2bd489d → 7a968d1b16f0bd61`）；非 patch 的 10 条 sha 再次**零变化**（隔离用例机检）。**产物 schema 零变化**：无新增 sidecar 键，`replay-report.json` 的 `patches[].meshClaims` 形态不变（`metric` 字段可能落同义词原词）。

### 10.29 静态回放的语料域扩展到 opening 决策点（2026-09-21 波 2；修订 §10.27 的「回放不度量 opening」口径）

> 本节 = §10「已知计数偏差」的第 29 条。动机 = 双闸门实验确立的**采纳闸门**根因之一：模型在 reasoning 里以「`revise_opening` 无法被回放核验」为由否掉 opening 改动（§10.27 的协议文案亦如此明写）。本批给该 op 一条机械反馈通道。实现 = `plan-replay.ts`（语料 + 求值 + 文案）、`cli/run-plan-reflect.ts`（连接各模块）、`cli/replay-report.ts`（写入文件的键）、`prompts/harness-patch-reflect.md`（两句话翻转）；实验读数 = `output/laixiao-vs-shuizao-20260921/probe4/ANALYSIS.md`（与 B 线 `probe3` 同证据同种子）。

**改了什么**（`kind` 级清单）：

1. **语料新增 opening 决策点**：`loadReplayCorpus` 收 `chooseActive` / `switchHands`（起手换牌 = `opening.mulligan`）/ `rerollDice`（= `opening.reroll`）三类 trace 条目，落**新增增量键** `ReplayCorpus.openingPoints`（每点带 `method` / `side` / `candidateCount` 三个增量键）。**`ReplayCorpus.points` 仍是 action-only、顺序不变**（⚠️ **视角修复批**起每点另带增量键 `side` = 该局执舵侧，见下「视角错配修复批」；**波 2 自身**对 `points` 的形状与读数零变化）⇒ 波 2 前后匹配矩阵（perRule / fallback / pointKeys / totalPoints / 意图状态机推进）与逐 op 断言的读数**零变化**——这是行为要求，不是保守：opening 三节是「when 全真 + 目标在候选内」的另一个求值器，塞进规则链首命矩阵只会污染 perRule。
2. **`selectCard` 不收（读码裁定）**：它的决策面 = RPC 请求携带的候选 definitionId 列表，而 state 签名里只有 state，候选列表既不在其中也不可从 state 复现（检索 / adventure 候选含牌表外的生成卡；`plan-player-io.ts` 的 chooseCard 注释亦明写「候选不保证在己方牌表内」）⇒ 静态不可求值；trace 的 `chosen.cardDefId` 是结果、单点无法判定「换个 `choose` 会不会选到别的」。故排除，只在 `diagnostics.opening.selectCardExcluded` 记数（口径可见、不静默）。
3. **诊断分账**：`ReplayCorpusDiagnostics` 增**增量可选键** `opening`（`included` / `droppedNoSignature` / `droppedUnparsable` 逐方法 + `selectCardExcluded`）。**顶层 5 个计数仍是 action-only 口径**（旧消费方把 `droppedNoSignature` 读作 action 点剔除数的含义不动）；`formatCorpusGapNote` 追加一节 `opening corpus gap:` 逐方法点名。
4. **opening 匹配面求值**（`openingReplayDiff` / `formatOpeningReplayLine`）：对每个 opening 决策点，用 base 与 next 两棵树的**该节**分别求值「此刻会做出什么选择」，逐点比较 ⇒ 逐节 `{total, measured, changed, dropped}` + 变更样例 + 不可度量原因。求值行为**逐条对齐 `plan-player-io.ts` 的同名决策路径**（不是另写一套）：chooseActive（when 全真且目标在存活角色内，否则引擎首候选；候选 ≤1 时执行期不求值规则）、mulligan（when 过滤后 keep/toss 匹配、**keep 优先**、无规则 = `keep_all`）、reroll（首条匹配到规则的 `keepElements` ∪ {OMNI, UNSPECIFIED}，`minKeep` 不足按骰序补足；无匹配 = 引擎默认策略）。
5. **回注接入**：合并反馈里与 hit-surface diff **同位**落 `opening replay (...)` 行（`formatPatchVerification` 的增量可选入参 `openingDiff`；portfolio 路径经 `formatPortfolioPatchVerification` 调**同一渲染函数**，与 H9 的 lint 行同纪律）。`replay-report.json` 的 `patches[]` 增增量可选键 `openingReplay`。
6. **prompt 翻转**：`## Opening revisions` 节的两句话改写——「Static replay **cannot see** an opening change … no-op replay diff 属预期」→「Static replay **measures** opening changes too」（并写明三分读法）；claim 纪律句改为「无 opening 指标，**回放 diff 即该 op 的机械反馈**」——`revise_opening` **仍不写 `falsifiableClaim`**（该语法求值对象是证据 run 的 mesh 读数，而 opening diff 是合并后的静态读数，两者不同面）。

**度量的三分读法（消费方必读，不得混读）**：

- `changed/measured`：分母是**可度量点数**（有签名且候选面能静态复现），不是语料点数；`changed 0/N` 配合文案 `no-op opening diff` = **可核验的「在这些历史 opening 点上决策不翻转」**（不是「无法度量」、也不是「修订无效」——它只覆盖打过的那些局）。
- `not measurable`：签名缺失（语料外，计入 `dropped`）或候选面自检失败（`candidateCount` 与推导出的候选面不符 / 手牌被脱敏 / 骰面为空，计入 `unmeasured`）。**不得**读成「无变化」。
- 自检闸的意义：open**ing 求值的证据全来自签名**（chooseActive 候选 = 存活角色、mulligan 手牌 = `handCard[].definitionId`、reroll 骰面 = `dice`），推导不出就**不度量**（宁可少度量，不臆造匹配）。

**实测可度量率（`output/laixiao-vs-shuizao-20260921/batches/r0/laixiao-side0`，8 局 lean trace，共 383 条 trace 条目）**：`switchHands` 8/8、`chooseActive` 8/17、`rerollDice` **0/48**、`action` 307/310 回填成功。⇒ **lean 模式下 reroll 节不可度量**：`roll` 暂停点的 state 不在 `game_state_log` 快照里（`sig-backfill.ts` 文件头已记该覆盖边界，本批实测确认），而 full 模式（签名内嵌）不受影响。回注文案必须把该情形单列（`not measurable` + 剔除行数），不得落 no-op。mid-game 的 `chooseActive`（round ≥ 1，如技能结算路径的换人）同样恒缺签名 ⇒ 只有**开局**那一个 chooseActive 点可度量。

**视角错配修复批（2026-09-21，独立批次；**已修复**——本条原记作「附带发现 / 本批未修」）**：回放文件按**角色**命名（`plan_trace.json` = 主计划角色），而签名是**该局执舵侧**视角；`alternateFirstPlayer` 下同一 run 目录各局 `trace.side` 不同（镜像配对时一半的局是 seat 1）。修复前 **action 匹配矩阵**以 `corpus.side`（= 请求的角色侧）求值 ⇒ 交替局上 self/opponent 视角错配（`fields.ts` 的 `self` = `state.player[ctx.side]`）。

- **改了什么**（只改「用哪一侧视角求值」，不动求值行为）：① `loadReplayCorpus` 对 **action 点与 opening 点同一口径**落 `ReplayPoint.side`（= 该点所在 trace 的 `trace.side`；唯一来源 = `traceSideKeyOf`，缺失 / 非法 ⇒ 不落键）；② `walkChain` 的两条求值路径（V1 逐点链、意图状态机）一律 `point.side ?? corpus.side` ⇒ **所有按点求值的回放读数**（匹配矩阵 perRule / pointKeys / whenTrueRefs（M1 遮蔽桶归因）/ 意图状态机 / 逐 op 归因 diff）同口径修复。opening 三节在波 2 已用同一表达式，零改动。
- **实测对照（同 run 目录 r0/laixiao-side0，8 局 307 个 action 点；`output/laixiao-vs-shuizao-20260921/probe4/_probe_action_side.ts` 可复算）**：seat1 的 4 局 156 点——错配视角 perRule 匹配 **15** 个规则键 → 正确视角 **21** 个；逐键差异 8 个（`global:7` 55→8 / `global:1` 86→113 / `global:8` 0→23 / `global:2` 15→5 / `global:11` 0→4 / `global:10` 0→1 / `global:13` 0→1 / `global:3` 0→1）。**总匹配数与 fallback 率不变**（两口径均 156 次首次匹配 / 0 fallback）——视角只改归因、不改总量（范围守门：总量若变即说明改到了求值行为，须停下排查）。seat0 的 4 局 151 点**逐键零变化**（对照腿 ⇒ 非交替 run 的读数不受影响）。
- **兼容性**：`point.side` 缺失（旧语料 / 手工构造语料 / trace 无 `side`）⇒ 回落 `corpus.side` ⇒ 该路径读数与形状逐字节不变。
- **测试**：`plan-replay.test.ts` 新增「视角修复批」三条（交替语料 perRule 按 `point.side` + 总量/fallback 不变；`point.side` 缺失回落逐字节；GamePlanV2 意图状态机路径同口径）；`plan-replay-opening.test.ts` 原先断言「action 点不落 `side`」的形状用例改为「action 点不收 opening 专用键（method / candidateCount）但落 `side`」（**断言修正**，不是判定放宽）。

**prompt 参照值断点**：`harness-patch-reflect.md` 改动 ⇒ `cli/plan-prompts.test.ts` 的 **PATCH 四值第十一次重钉**（`789135b0c86b6156 → 11ef893e98a746c1` / `fded61f8e322d795 → 96cbbe1e7a30d192` / `cd5e85271b9d7170 → 63899826a88e3d6d` / `7a968d1b16f0bd61 → 015f6fd4bc4761f3`）；非 patch 的 10 条 sha **零变化**（隔离用例机检）。**产物 schema 增量**：`replay-report.json` 的 `patches[].openingReplay`（旧产物缺键 ⇒ 读侧 n/a）。

**未做的口径取舍（明确记录）**：① 不给 `revise_opening` 加 claim 指标（要加得把「合并后静态回放的 opening diff」接进 `MeshClaimContext`，而该上下文的求值对象是**证据 run** 的读数，两者不同面；留待后续）；② ~~不修 action 匹配矩阵的视角错配~~ **已修**（2026-09-21 视角错配修复批，见上——`ReplayPoint.side` 对 action 点同口径落键 + `walkChain` 两路径 `point.side ?? corpus.side`）；③ `selectCard` 段仍不进语料（候选列表不可静态复现，除非把候选列表写进 trace——那是 trace schema 变更，另批）。

### 10.30 证据渲染通道的逐局视角错配（2026-09-21 修复批；与 §10.29 的回放求值面同源，本批修渲染面）

> 本节 = §10「已知计数偏差」的第 30 条。§10.29 的修复批（`a9482473`）修的是**回放求值面**（匹配矩阵 / 意图状态机的 `point.side`）；本批修的是同源缺陷的另一面：**证据文本化通道**。渲染面错配不改任何计数，它改的是 LLM 读到的**证据文本本身**——比求值面错配更隐蔽（读数看起来完全正常）。

**缺陷**：证据文本化通道一律按**请求侧** `ctx.side`（= `--side` / `--run-dir` 选的**角色**）渲染 digest 与 `infoFlow`，而 `stateSignature` 是**该局执舵侧**视角的签名（lean trace 由 `sig-backfill.ts` 的 `exposeState(trace.side, …)` 回填；full trace 运行时即按该局执舵侧落）。`alternateFirstPlayer` 下同一 run 目录各局 `trace.side` 在 0/1 之间摆动（镜像配对时一半的局是 seat 1）⇒ **seat1 局的证据文本全场 self/opponent 反转**：`our active` 印的是对手队伍、`hand N` / `dice[…]` / `alive NvM` 全取错侧、`infoFlow` 的 `opp ` 前缀反向、`fallback_report` 的「我方出战角色 × 回合」聚类键落到对手角色上。请求侧只该决定**读哪份归档计划**的 trace/eval 文件（`plan_trace.json` vs `plan_trace.side1.json`），不覆盖视角。

**改了什么**（kind 级清单；**只改「用哪一侧视角渲染」，不动任何渲染文法**）：

1. **判据收敛**：新增 `src/runtime/plan-oneshot/perspective.ts` —— `playerSideOf(traceSide)`（0/1 ⇒ 该侧；缺失/非法 ⇒ `null`）+ `perspectiveSideOf(traceSide, fileSide)`（`trace.side ?? fileSide`）。`cli/noop-cast-io.ts` 原有的同名函数改为**重导出**（判据唯一来源；行为逐字节同前）。同源先例：`plan-replay.ts` 的 `traceSideKeyOf`、`sig-backfill.ts` 的 `exposeState(trace.side, …)`、`cli/organize-export.ts` 的 `stateSignatures.jsonl` 条目 `side: trace.side`。
2. **`cli/modules.ts`（reflect harness 模块）**：新增单点 `renderSideOf(ctx, trace)`，接入**全部 5 个逐局渲染入口** —— `game_summary` / `decision_detail`（含邻居行） / `rule_drilldown`（逐局循环内解析，一趟 drilldown 可跨执舵侧不同的局） / `fallback_detail`（`formatFallbackLine` 的 `side` 入参由调用侧供给） / `fallback_report`（`parseFallbackSig` 的聚类键随之取正确一侧）。`reflectFileNames` **不动**（仍按 `ctx.side` 选文件）——文件侧与渲染侧的分工在该函数上写进注释。
3. **`cli/evidence-extract.ts`（reflect prompt 证据通道）**：`extractDecisionEvidence` / `extractFullDigest` 的逐局循环内取 `renderSide = perspectiveSideOf(trace.side, side)`，digest 与（fullDigest 行尾的）`infoFlow` 同口径；两函数的 `side` 参数**含义不变**（仍只选 trace/eval 文件名），签名与调用侧零改动。
4. **`cli/organize-export.ts`（organizer 证据包 fullDigest）**：`renderFullDigest` 原以常量 `side = 0` 渲染非 action 块、并把同一常量传给 `appendInfoFlowToRows`；改为逐局 `perspectiveSideOf(trace.side, 0)`。**必须同改**：action 行由 modules.ts 渲染（第 2 条已逐局），若非 action 行仍固定 0，同一局的块内会出现两套视角、且与 `stateSignatures.jsonl` 的 `side: trace.side` 自相矛盾。

**实测对照（`output/laixiao-vs-shuizao-20260921/batches/r0/laixiao-side0`，8 局：`game-0001/3/5/7` 为 side 0、`game-0002/4/6/8` 为 side 1；取证脚本 `probe4/_probe_evidence_render_side.ts`，dump 落 `_evidence_render_before.json` / `_evidence_render_after.json`，逐模块逐局全量 394 键）**：

- **seat0 局逐字节零变化**：`game-0001/0003/0005/0007` 的 4 条 `game_summary` + **189 条** `decision_detail` 全部逐字节相同（0/59、0/39、0/50、0/41）。这是范围守门腿：修复只应移动交替局的行。
- **seat1 局全部翻正**：`game-0002/0004/0006/0008` 的 **192/194 条** `decision_detail` + 4 条 `game_summary` 变化（余 2 条为无签名条目 `(no state)`，无从翻）。逐字对照（`game-0002` 的 `seq11`，即 fallback 决策点）：
  - 修复前 `position: round1 | our active 重云(1104) HP2/10 E1/3 aura=pyro {黄金剧团的奖赏} 深渊使徒·激流(E0/2) 早柚(E0/2) | opp active 宵宫(1305) HP8/10 E2/3 aura=cryo {…} 夜兰(E0/3) 莱欧斯利(E0/3) | dice[noElement/3] | hand 3 | opp hand 1 | pile 22/23 | alive 3v3 | support[蒂玛乌斯*(material=2),立本(collected=0)] status[重华叠霜领域(duration=2)]`
  - 修复后 `position: round1 | our active 宵宫(1305) HP8/10 E2/3 aura=cryo {…} 夜兰(E0/3) 莱欧斯利(E0/3) | opp active 重云(1104) HP2/10 E1/3 aura=pyro {黄金剧团的奖赏} 深渊使徒·激流(E0/2) 早柚(E0/2) | dice[pyro1electro1/2] | hand 1 | opp hand 3 | pile 23/22 | alive 3v3 | opp support[…] opp status[…]`
  - 注意 `pile 22/23 → 23/22`、`support/status → opp support/opp status` 一并翻正（同一 `side` 入参贯穿 digest 全列），不是只换角色名。
- **`infoFlow` 前缀同口径翻正**：`game_summary:game-0002` 的 `between: draw pile→hand[?]×5 | draw pile→hand[磐岩盟契] …` → `between: opp draw pile→hand[?]×5 | draw pile→hand[磐岩盟契] …`（对手被脱敏的抽牌（`?`）现在正确归到对手一侧；本侧抽牌保持无前缀）。
- **`fallback_report` 聚类键随视角统一（⚠️ 口径断点）**：修复前 21 类、修复后 **14 类**——`重云(1104) × round 1`（4 hits，代表行 `[game-0002 seq11]`）与 `宵宫(1305) × round 1`（4 hits，代表行 `[game-0001 seq11]`）在修复后合并为 `宵宫(1305) × round 1`（8 hits）：seat1 局的「我方出战角色」不再是错侧的对手角色。**跨修复批比较 fallback_report 的聚类读数无意义**（旧读数按错配视角聚类）；`fallback_detail` / `rule_drilldown` 行含 digest 同理（本 run 两条 run 级行均变化）。
- **统计口径零变化**：`totalPoints` / `fallbacks` / `thenMissPoints` / coverage / fallback 率与逐条计数**完全不变**（视角只改渲染归属，不改选点或计数——若这些读数变了，说明改到了求值行为，须停下排查）。

**兼容性**：`trace.side` 缺失 / 非法（旧产物、手工语料）⇒ 回落请求侧 ⇒ 该路径的证据文本**逐字节不变**（测试钉住）。

**测试**：`perspective.test.ts`（4 条，纯判据）；`cli/modules.test.ts` 新增「逐局渲染视角」4 条（seat0 显式 side=0 与 trace 无 `side` 键两条路径**全等** + 五模块 seat1 翻正 + `infoFlow` 的 `opp ` 前缀 + 同一 run 内 0/1 混合局各自解析）；`cli/evidence-extract.test.ts` 新增 2 条（prompt 证据通道同口径；engine-only 下 `blunderLines` 恒空等既有口径不动）；`cli/organize-export.test.ts` 新增 2 条（非 action 块与 action 行同侧 + `stateSignatures.jsonl` 的 `side` 列同源）。全部断言只用两侧不对等的列（`hand N | opp hand N` / `alive NvM` / 聚类 defId）⇒ 不依赖卡名资产。**变更点证明**：把三处判据临时还原成旧口径 ⇒ 新增用例 5 条失败（3 个文件），改回后全绿。

**prompt 参照值**：本批只改**动态注入段**（digest 行由运行期数据渲染），不动 `prompts/*.md` ⇒ `cli/plan-prompts.test.ts` 的 sha 参照值**零变化**（实测）。

**未做（明确记录）**：~~`cli/organize-export.ts` 的 fullDigest 头部文案仍写 `… (organizer evidencePack; side 0 view)`~~（按「只改视角、不改渲染内容/格式」的范围守门未动，该文案当时已欠描述；**2026-09-21 小修复批已同步，见下段**）；`manifest.side` 仍固定 0（含义是「读的是哪份归档计划的 trace 文件」，正确、不变）。

**头部文案同步（2026-09-21 小修复批）**：`renderFullDigest` 首行 `(organizer evidencePack; side 0 view)` → `(organizer evidencePack; per-game view = that game's trace.side ?? file side 0; selected games with a trace: side0 ×N / side1 ×M)`（与第 4 条 `perspectiveSideOf(trace.side, 0)` 同判据、同集合 = 选中的有 trace 的局，被全局上限省略的局文末另列；纯产物文案，不碰 `prompts/*.md` ⇒ `cli/plan-prompts.test.ts` 的 sha 参照值零变化，`manifest.side` 不动；`cli/organize-export.test.ts` 的「逐局渲染视角」组新增 1 条钉住）。

### 10.31 opening 结局读数器 + 同种子配对机制端点闸（`plan:opening-probe` / `# Opening probe`，2026-09-21）

> 本节 = §10「已知计数偏差」的第 31 条。设计依据 = `output/laixiao-vs-shuizao-20260921/OPENING-EVIDENCE-DESIGN.md`（旧名 L0/L1/L2；现统一为 `OpeningStage.L0:describe / L1:probe / L2:inject`，分别表示描述、配对探测与 reflect 注入；端点定义、判定词汇、实测验证 §4、最小实验设计 §6）。上游口径 = §10.16（noop-cast 的纯函数 + 只读 IO 分层先例）/§10.19（`plan:gate` 的 config 推导与配对纪律）/§10.27+§10.29（`revise_opening` 解冻与静态回放度量 opening）/§10.30（逐局视角的渲染面）。

**问题**：双闸门实验把「opening 改动不被采纳」拆成**通道闸门**（没法核验）与**采纳闸门**（看不出缺陷）。波 2（§10.29）关掉了前者——`revise_opening` 合并后会拿到 `opening replay (...)` 行；probe4 实测「可核验性型否决词族」2→0。残余的是**纯证据不足型否决**（`Meh.` / 「is it worth revising?」后注意力漂移到 fallback）。根因是**位置 + 判据**双缺：既有 `opening replay` 行只在**提交 patch 之后**的合并反馈里出现（模型不提交就永远看不到），且它只回答"会不会变"、不回答"变了怎样"。

**判据边界（无 oracle 约束）**：`--evidence engine-only` 下任何「opening X 更好」都必须由 *结果模型*（禁止：即 oracle）/ *干预实验（同种子配对）*（可行、0.82 s·局⁻¹）/ *静态推导*（已建成 = 波 2）三者之一支撑。**C 只回答"会不会变"，B 才回答"变了怎样"** ⇒ 正证据的机械形态只能是 B，且**必须同种子配对**（8–16 局的分辨力不足以支撑任何非配对断言）。实测反证（设计 §4.1/§4.3）：r0 的 8 局里「首发宵宫 R1 被打 2/2/2/4/2/2/3/4、7/8 局第 4 回合前被换下」像是"首发太脆"的强描述证据，但配对端点**直接否掉了这个方向**（换首发后 R1 掉血几乎不变 `+1/−0/=15`，反而 R1 输出稳定下降 `+3/−12/=1, p=0.0176`）⇒ **描述读数会主动误导**，一个只有 `OpeningStage.L0:describe` 的系统会鼓励模型去做一个已被证否的改动。

**三个交付物**：

1. **OpeningStage.L0:describe 结局读数器**（`src/runtime/plan-oneshot/opening-outcome.ts` 纯函数 + `cli/opening-outcome-io.ts` 只读装载，分层先例 = `noop-cast.ts`/`noop-cast-io.ts`）。逐局端点：`firstActiveDefId`/`firstActiveEntityId`、`hurtR1`/`dealtR1`（按侧归属）、`actHpEndR1`/`actDefEndR1`、`diceLeftR1`/`diceUsableR1`（可用 = omni ∪ 计划 `opening.reroll.keepElements`）、`leftFieldRound`/`defeatedRound`、`keptCardsPlayedR1`（留牌多重集 × R1 打出牌）、`actionsR1`/`winner`。**两条腿**（`basis` 字段）：① **`mutations`（首选）**=`game_state_log.json` 的 `log[k].e` 变异增量流（**本读数器是这条一直无消费方的流的第一个消费者**；`modifyEntityVar(varName="health")` 只给结果值 ⇒ 维护 `lastHealth` 运行表），归属回合 = 该批**之后**那个快照的 `roundNumber`；② **`snapshot-diff`（回落）**=2026-09-05 前的旧 run `e` 恒为空数组 ⇒ 相邻快照逐角色血量差分（只数下降，与变异腿同口径）。**必须用初始状态预置 `lastHealth`**，否则每个角色的**首次**掉血因 `prev === undefined` 被漏计（设计 §3.1 实现要点 2 的实测踩坑）。**第二个实测踩坑（本批新增）**：`keptCardsPlayedR1` 的"留牌"必须以**首个手牌非空的快照**为参照——`snapshots[0]` 是 `phase=initHands` 的**发牌之前**状态（`hands: []`，实测 8/8），以它当初始手牌会让留牌多重集恒空、mulligan 主端点**恒 0**（探针第一版即此错：3 个候选全 0、全部判 `insufficient`）。另 `playedCardDefIdsR1` **只收 `actionCase === "playCard"`**：R1 的 action 条目还含 `elementalTuning`（调和 = 弃牌换骰，trace 同样落 `cardDefId`）与 `declareEnd`，把调和算成"打出"会系统性抬高留牌读数（实测每局 R1 有 1–4 条调和）。差值是「本次变异之前的值 − 结果值」⇒ **治疗后的掉血按治愈后的峰值算**（与取证脚本同一算法；测试钉住）。另出 `alignOpeningPoints` 覆盖账（lean = `sigHash` 指针 / full = 就地哈希；同哈希 FIFO 消费者）：lean trace 下 `rerollDice` 恒 **0/48**（`roll` 暂停点快照先于掷骰 mutation）⇒ **"not measurable" ≠ "无变化"**，覆盖账逐方法写入文件、段内逐方法渲染。

2. **OpeningStage.L1:probe 同种子配对的机制端点闸**（`src/runtime/plan-oneshot/opening-probe.ts` 纯函数 + `cli/run-plan-opening-probe.ts` CLI）。**预注册主端点**（写死在 `OPENING_PRIMARY_ENDPOINTS`，**不按 run 挑**）：`chooseActive → dealtR1`（高者优）、`mulligan → keptCardsPlayedR1`、`reroll → diceUsableR1`；其余端点（`hurtR1`/`actHpEndR1`/`diceLeftR1`/`actionsR1`/`winner`）**一律作描述列，不参与判定**。**flip-gate 先行**（≥50% 种子真的换了决策 ⇒ 否则判 `no-flip` 且**不得报端点差**，否则读数不是 opening 造成的）：chooseActive 用 trace 的 `firstDefId`、mulligan 用 `switchHands.removedDefIds` 集合；**reroll 的 flip 在 trace 里不可度量**（`chosen` 只记 `{actionCase:"rerollDice"}`，实际重掷了哪些骰子不写入文件）⇒ 该节退化为**计划级 keepElements 身份**（按构造即不同），报告与段文案都明写这一点。统计 = 逐种子差分 + `+k/−m/=z` + **单侧精确符号检验 p** + 配对 bootstrap 百分位 CI（复用 `plan-gate.ts` 的 `bootstrapPercentileCiOf`；**不做 t 检验**）。**判定词汇**（刻意与 `adopt/reject` 分离）：`mechanism-shift`（**符号一致** = 非零差分里**无反向种子**，且 p < α/3；这是对设计「符号一致」的严格读法——13/16 同向但含 1 个反向种子时 p=0.0017 仍判 `mechanism-flag`，因为该条件在条文里与符号检验**并列**、必须额外交付信息）/ `mechanism-flag`（p < 0.05 但不过 α/3）/ `no-shift` / `no-flip` / `insufficient`（含**零信息样本**：逐种子差分全 0 ⇒ "无位移"与"无功效"不可区分，不得读成 no-shift）。**判定序（本批修正）**：`n<2` → `insufficient`；**flip-gate 不过 → `no-flip`**（设计 §3.2 步骤 3「未过闸 ⇒ 判 no-flip，不得报端点差」；no-op 候选的实测形态 = 决策未变且端点恒 0——先判 no-flip 比先判"零信息"更贴切）；过闸后 `decisive === 0` → `insufficient`（零信息）。候选**机械枚举**（零 LLM）：chooseActive = 牌组其余角色（**从证据 run 首个快照的角色列表读**，与读数器同源；条目 = 基树首条只换 `characterDefId`，保留其 `when`）、mulligan = 逐条删掉一个 keep 规则、reroll = 从首条规则 keepElements 去掉一个元素；上限 `--max-candidates`（默认 3）。臂跑**完全复用 `plan:gate` 的 config 推导与批跑**（`readEvidenceArtifacts` + `deriveGateEvidence` + `resolveGateVersion` + `assertOpponentAlignment` + `gateBatchConfigOf` + `runPlanBatch`），同一 `seedBase` + `alternateFirstPlayer` ⇒ 逐种子配对。候选树用 **`revise_opening` 的同一合并器**（`plan-patch.ts` 的 `applyPlanPatch`）+ `computePlanId` 重算 planId。

3. **OpeningStage.L2:inject reflect 首轮注入**（`cli/opening-probe-section.ts` + `run-plan-reflect.ts` 的单一接入点）。段 `# Opening probe` 位于 `# Intent mesh` 之后、`# Anchor assertion checks` 之前（同 `# Intent mesh` 模式：纯机械、不跑 CLI 子进程、不占模块预算）。**无旁档 ⇒ 段为空串**（旧路径逐字节不变）；旁档存在但读不出/`version !== "OpeningProbeV1"` ⇒ **一行英文降级说明**（loader 的中文原文只进 `error` 字段 = console，不进段文本），不阻断 reflect。段行**单一来源** = `opening-probe.ts` 的 `openingProbeLines`（与 CLI `report.md` **同一渲染函数** ⇒ 段 ≡ CLI 报告逐字段同源）。**portfolio 模式跳过**（旁档是单树产物；分层 portfolio 的 opening 归 Single 层，逐层分节为扩展点——与 `# Anchor assertion checks` 同策）。旁档归档：CLI `--sidecar <planFile>.opening-probe.json` → `plan:batch` 走既有 `archiveSidecar` 归档为 `plan.side<N>.opening-probe.json`（与 `anchor-assertions.json`/`alternates.json` 同一行形态）。

**三条硬纪律（写进代码、段文案、测试与 report.md 头部）**：① **机制端点不是强度**——`mechanism-shift`/`mechanism-flag` 只授权"提这个 op 并说明机制理由"，**绝无**"这棵树更强"的授权；强度仍归 `plan:gate`/`plan:arena`（n≥176、预注册 ≥15pp），段尾恒有一行 `strength: NOT adjudicated here` + 胜率通道的 MDE80 上下文（同 16 对上 MDE80 ≈40pp ⇒ 零信息）；② **多重比较必须报告**——端点预算 = 3 节预注册（Bonferroni α/3），CLI 打印 `endpoints tested = k` 与调整阈值；③ **翻转集选择性偏倚**——翻转由种子/手牌决定、**非随机化**，只能作归因与 flip-gate，不得作因果或强度陈述。

**用法**：`pnpm run plan:opening-probe -- --run-dir <证据run> --out <dir> [--side 0|1] [--plan <p.json>] [--sections chooseActive,mulligan,reroll] [--games 16] [--seed-base <int>] [--max-candidates 3] [--concurrency 4] [--trace-signatures lean] [--alpha 0.05] [--force] [--allow-opponent-mismatch] [--reuse-baseline] [--sidecar <path>]`。产物 = `<out>/opening-probe.json` + `report.md` + `plans/**`（各臂计划，供逐字节复跑）+ `configs/**`（`plan:batch` config）+ `runs/**`（各臂 `plan:batch` 目录）。**对照臂默认另跑一批**同 seedBase（设计 §3.2 步骤 2 / §4.2 的实测形态；`--reuse-baseline` 改为复用证据 run 读数 = 0 机时，但配对数受证据局数限制）；`OpeningStage.L0:describe` 剖面与 `current opening` 行**恒取证据 run 目录**（设计 §3.3 草案的形态）。成本：每候选 ≈26 秒 / 32 局（实测基准，并发 4，零 LLM）。

**未做（明确记录，均为扩展点）**：① **锚点断言式 opening 期望**（设计 §2 方向 2）不落——它是**负证据**通道（被证伪只说明有问题，不告诉模型改成谁）且**循环性**（声明者 = 待测能力本身），设计裁定降级为第二阶段；② **不为 reroll 换全仓 full trace**（设计 §5.3；reroll 是 3 节里杠杆最小的一节，采纳替代是零成本的骰面效果端点；full 仅作一次性救急开关，一行配置）；③ **portfolio 逐层分节**（当前跳过）；④ **`diceUsableR1` 的口径保留设计原样**（"R1 末可用骰面数"，方向 = 高者优）：它测的是"重掷政策把计划偏好的面留住了"这一**政策意图**，而余骰本身是未花出去的资源 ⇒ 该端点只在 reroll 节使用、且 reroll 不在本轮取证实验范围内（探针只跑 chooseActive），误差面已记录在此；⑤ `OpeningStage.L1:probe` 的候选枚举未扩到 mulligan 的组合空间（只做"删单条 keep"的低维变体，设计 §6 的建议形态）。

**测试**：`opening-outcome.test.ts`（13 条（含"首个快照 hands 为空"回归）：两腿 + 首次掉血不漏计 + 逐侧归属 + 处置回合过滤 + 治疗口径 + 首发轨迹 + 骰面口径 + 留牌多重集 + 覆盖账 lean/full/同哈希 FIFO + 队列聚合）；`opening-probe.test.ts`（20 条：预注册表 + 判定词不含 adopt/reject + 符号检验对账设计 §4.2 实测值 + 配对读数确定性 + flip-gate 阈值/判据键/reroll 计划级 + **判定五档**（含零信息判 `insufficient`）+ MDE80 + 段行渲染 + 符号不一致的理由分岔）；`cli/opening-probe-section.test.ts`（10 条：无旁档 ⇒ 空串 / 部分组降级 / 版本闸 / 多组头 / 计数辅助）；`cli/run-plan-opening-probe.test.ts`（14 条：参数解析 fail-fast + 机械候选枚举三种节与上限 + winner 端点 0.5 记分投影 + 配对剔除计数 + report.md 护栏 + `openingReadsOfTrace` 的 playCard-only 口径与 null 含义）。

### 10.32 牌表详情 `fast action` / `slow · combat action` 标记对天赋牌系统性标反（2026-09-21 修复批）

> 本节 = §10「已知计数偏差」的第 32 条。取证 = `output/opening-candidates-20260921/BOAR-PRINCESS-CHECK.md` §5.4 与 §6.2（抽查外推发现，与野猪公主理由幻觉**无因果**）。修复产物报告 = 同目录 `FAST-SLOW-AND-REASON-LINT-REPORT.md`。

**症状**：`213051 长野原龙势流星群` 的 prompt 卡牌行标 `[fast action · discarded when the holder is defeated]`，而同一卡面文本开头就是「**战斗行动**：」，引擎 `playCard` 技能的 `initiativeSkillConfig.shouldFast = false`（`core/src/game.ts:900` 的 playCard 分支持它决定是否 `switchTurn`）——**同一实体内"技能说慢 / 标记说快"自相矛盾**。

**根因链（行级，未改 core）**：① `core/src/builder/card.ts:505-513` 的 `prepareTalent` 在 `requires ∈ {action, actionSkill}` 时 `this.tags("action")`，推的是 **CardBuilder** 的 `_tags`；② 同文件 `:289-305` 的 `equipment()` 先按 `_tags` 算出 `shouldFast=false` 复制进 `_skillList`，随后 `new EntityBuilder<"equipment">(…)`（`:298`）**新建** builder，只复制 `_versionInfo/_skillList/_obtainable`（`:302-304`）、**不复制 `_tags`**；③ `.undiscoverable().equipment(equipQuery).tags("talent")` 只补回 `talent` ⇒ 注册出的 `EntityDefinition.tags = ["talent"]`；④ 旧判据 `cli/deck-detail.ts:433` 只读实体 tags ⇒ 打成 `fast action`。**v4.8.0 普查**：`playCard` 技能 `shouldFast=false` 且实体 tags **不含** `action` = **81 张，全部带 `talent`**；`shouldFast=false` 总计 86 张（另 5 张 tags 含 `action`、2 张为 `action` 事件牌）；反向（`shouldFast=true` 且 tags 含 `action`）= **0 张**。

**修法（最小、纯渲染层）**：`cli/deck-detail.ts` 的 `cardMarkers` 判据改为「**引擎 playCard 技能 `initiativeSkillConfig.shouldFast` 优先、实体 tags 兜底**」（函数签名/调用点不变）。**不改 core**：让 `equipment()/support()` 继承 `_tags` 会改 100+ 张卡的 `EntityDefinition.tags`，连带 query DSL 的 `tag("action")` / `hand.countWithTag.action` 运行时行为（fields/summary 读数与既有测试全面受影响），非最小修复，应单独立项。`shouldFast` 取不到（测试桩/结构子集/非 `playCard` 实体）⇒ 回落旧 tags 判据，渲染逐字节退化。

**变化面（实测，非估算）**：按 v4.8.0 重渲染 d0–d7 八套牌表详情（`output/opening-candidates-20260921/probe-deck-detail.ts`，before/after dump + `diff`）——**只有 5 行卡牌行翻转**（`fast action` → `slow · combat action`），涉及 **4 张天赋牌**：`214041 落羽的裁择`（d2/d3 各 1 行）、`213031 冒险憧憬`（d1）、`212021 重帘留香`（d4）、`213051 长野原龙势流星群`（d7）。逐卡组 fast/slow 计数：d0 19/0、d1 16/1、d2 16/1、d3 17/0、d4 20/1、d5 18/1、d6 17/0、d7 17/1；**其余行零变化**（81 张天赋里只有这 4 张出现在这 8 套牌组中）。数据契约、markers 序、`--deck-detail-markers off` 控制臂均不变。

**同批 prompt 口径债（模板变更 ⇒ 该批 14 条 sha 全部重钉；批次按日期记，勿与文件内既有序号混读）**：旧文案把「打出料理/装备/支援牌」归为慢行动，与引擎真值（这些卡 `shouldFast=true`）矛盾；修复标记后 prompt 会**自相矛盾**，故必须同步澄清。改动 = ① 基座 `prompts/game-rules.md`（Play-a-card 表行 + `## Fast / slow actions` 节改为「**按卡行的 `fast action` / `slow · combat action` 标记判据**，不得按卡类别推断；food / equipment / support 与多数事件牌都是 fast，战斗行动卡——实践中几乎都是天赋牌——才是 slow」）；② `prompts/sequence-fields.md:31` 的慢动作反例去掉 "playing food / equipment / a support card"、`:43` 的示例 reason 与「同窗口」措辞对齐（food 是快动作，`sets` 的理由改为"buff 窗口可能跨回合、turn flag 换手即清"）；③ `prompts/field-reference.md:247/:262/:270`（**harness 的 `field_reference` 模块注入，不进那 14 条 sha**）同口径改正。基座三档都拼 ⇒ `cli/plan-prompts.test.ts` 的 **14 条 sha16 全部重钉**（OFF.author `49624e7363a30412` 等，逐条新值与该批说明记在文件内 OFF 档的 2026-09-21 批次注释块（ON/V2 档同批、PATCH 档按自身序号计））；`--decision-discipline` 的 8 条片段 sha **零变化**（片段文件未动）。零字段/零门控变化，纯文案澄清。

**回归钉**：`cli/deck-detail.test.ts` 增三条——① `skills=[{skillType:"playCard", initiativeSkillConfig:{shouldFast:false}}]` + `tags:["talent"]` ⇒ `slow · combat action`；② 反向 `shouldFast=true` 的 event（332025）/talent（222031）⇒ `fast action` 不变；③ **真实引擎数据端到端**（`getData("v4.8.0")`：213051 ⇒ slow、332025 ⇒ fast）；另钉 `shouldFast` 取不到的退化（tags 兜底）与「非 playCard 技能不参与判据」。

### 10.33 fields-lint 第 8 类 `reason-immediacy`（理由层幻觉的窄口径 advisory 校核，2026-09-21）

> 本节 = §10「已知计数偏差」的第 33 条。取证 = `output/opening-candidates-20260921/BOAR-PRINCESS-CHECK.md` §4.2/§6.1（T2 提案）。修复产物报告 = 同目录 `FAST-SLOW-AND-REASON-LINT-REPORT.md`。

**问题**：d7 计划把野猪公主 332025「本回合中我方每有 1 张装备牌被弃置时获得 1 个万能元素（最多 2 个）」写成「**0 费立即生成 1 个万能骰，前期白拿骰子**」（两处：`opening.mulligan[6].reason` 与 `phases[0].rules[0].reason`）。理由层的既有纪律只有「非空字符串」（`validate.ts:833-834`/`:1449-1450`），7 类 lint 全文 0 处 `reason` ⇒ **理由层零事实校核**，编造能穿过整条管线写入文件（`OK: plan is valid`）。

**取数（`card-face-table.ts` 的触发式产出派生位）**：`CardFaceFacts` 增**增量可选键** `triggerDerived?: { draws?; dice?; energy? }`（稀疏落键，旧旁档/旧断言逐字节兼容）。判据 = `generateDice` / `drawCards` / `gainEnergy` 的**全部**调用点在同一个 builder 链块内都位于**触发标记之后**（`.on(` / `.onDispose(` / `.toCombatStatus(` / `.toStatus(`；块内首个标记的文本偏移，不做控制流分析，链式与闭包写法同样计入）。**「全产出口」口径**：只要存在一个打出即执行的产出口（即使数量非字面量、不进基础事实）就不落键——派生位是 advisory 的取数面，宁可漏标也不把「混合产出」说成纯触发式。实测 v4.8.0 全表 92 个 def 落键（含状态/技能块）；卡牌侧样例：`332025 野猪公主 {dice}`、`312004 赌徒的耳环 {dice}`、`323001 参量质变仪 {dice}`、`322005 卯师傅 {draws,dice}`、`322003 蒂玛乌斯 {draws}`、`321017 立本 {draws,dice}`；**打出即得卡不落键**：`332019 温妮莎传奇`（+4 骰）、`330002 磐岩盟契`（+2 骰）、`332005 本大爷还没有输！`（+1 骰 +1 充能）、`332004 运筹帷幄`（抓 2）、`332032 幻戏倒计时：3`（抓 4）。

**判定（`fields-lint.ts` 第 8 类，三腿全匹配才报）**：① **引用腿**——条目可机械定位到某卡：`then.{action_case:"playCard", card_def_id}` / when 的 `hand.hasCard.<defId>`（兼容 `hand.has.<defId>`）/ `opening.mulligan[].{keep,toss}.cardDefId` / `selectCard[].choose.cardDefId`（`card_tag` 一类模糊槽位**不**参与，宁漏不误配）；② **事实腿**——该卡的 `triggerDerived` 至少落 `dice`/`draws`/`energy` 一键；③ **文本腿**——`reason` 匹配到即时词表（`REASON_IMMEDIACY_PATTERNS`，tier A 单独即可触发：`立即`/`白拿`/`打出即`/`瞬间到手`/`immediately`/`instantly`/`right away`/`on play`；`REASON_IMMEDIACY_FREE_PATTERNS`，tier B：`free` 与**产出动词**同句相邻且不跨 `.;:!?` 子句边界）。finding 的 `path` = 该条目的 `.reason`（与 validate 路径口径一致）。

**词表边界（由实测决定，非拍脑袋）**：英文**裸** `free` **不在** tier A——首轮实现收裸 `free` 时 d0–d7 旧树出 **7 条** finding，其中 d5/d6 的 **5 条全部是裸 `free` 误报**（`a free artifact equip every round afterwards`、`free card generation`、`for free`、`立本 is free ramp`、`立本 is free dice storage`——英文理由里 `free` 压倒性地当「不花骰/免费」讲）。收成 tier B（`free` + 产出动词邻接、不跨子句）后这 5 条全部不报，而 `it gives us 2 free dice` 一类真主张仍会匹配。

**实测读数（`probe-reason-immediacy.ts`，v4.8.0 卡面表，d0–d7 起草树；只跑本类、`repetition`/`sequence`/`mesh` 关）**：`cardRefs=206` / `triggerRefs=68`（引用到触发式产出卡的条目）/ `findings=2`。逐树：**d0 0、d1 0、d2 0、d3 0、d4 0、d5 0、d6 0、d7 2**——d7 的 2 条正是野猪公主两处（`phases[0].rules[0].reason` = 报告 `:151`、`opening.mulligan[6].reason` = 报告 `:75`，均因匹配 `立即` 而报出），**d0–d6 零误报**。三条「文本腿匹配、事实腿不匹配」被正确压制的条目（精度证据）：d1 `mulligan[0]`（`0 费白拿 1 火骰` → 331301 元素共鸣：交织之火，`producesDice=1` 且**打出即得**）、d4 `mulligan[7]`（`打出即可检索1张天赋` → 330005 万家灶火，`draws=1` 打出即得）、d7 `rules[31]`（`白拿2个不同基础骰` → 330002 磐岩盟契，+2 骰打出即得）。

**纪律边界**：本类是 **advisory**——与其余 7 类同属 lint finding，**不进 `validateGamePlan` 的 ok 判定、不新增硬闸**，只经既有回注通道（author/reflect 的 `--repair` 预算内重试，预算耗尽照现状写入文件）；`reason` 的自由文本地位不变。开关 = `PlanLintOptions.reasonImmediacy`（默认 true，v1 无 CLI 旗标接入，与 `sequence`/`mesh` 同族：不受 `--compression-prompt` 门控）。降级态 = `ctx.cardFace` 缺失或表为空（`@gi-tcg/data` 源码不可读）⇒ 整类静默（与 ④ 卡面数值腿同口径：环境故障不得读成模型的错误）。**不新增 harness counters**（`agent-loop.ts` 的逐类计数保持 `card-face`/`repetition`/`sequence`/`mesh` 四桶，本类只进 `lintFindings`/`issueHistogram.lint` 与"lint 回注"总账，避免动 `HarnessStats` 类型与 trend 列）。已知边界：词表是纯文本判据（不做 NLP），精度由「引用腿 + 触发式事实腿」两道机械前提提供；`reason` 引用**未写 defId 的自由叙述**（如"那张 0 费事件牌"）覆盖不到。

**测试**：`card-face-table.test.ts` 增 7 条（链式/闭包触发标记匹配、打出即得在标记之前不落键、**混合产出口不落键**、非字面量产出口参与「全产出口」判据、无产出口/无标记不落键、真实数据正反例）；`fields-lint.test.ts` 增 12 条（tier A/tier B 词表正反例含实测误报句与子句边界、`then.card_def_id` 正例、`hand.hasCard` + 英文正例、中性理由不报、非触发式卡不报、`card_tag` 模糊槽位不报、mulligan keep/toss、selectCard、`ctx` 缺失/空表降级、`reasonImmediacy:false` 只静默本类、**同一条理由在 `validateGamePlan` 下仍 `ok`（绝不阻断）**、真实卡面表端到端 332025 匹配 / 332019 不匹配）。

### 10.34 战斗状态渲染补 `#defId`（同名不同变体在证据通道可分辨，2026-09-21 修复批）

> 本节 = §10「已知计数偏差」的第 34 条。取证 = `output/opening-candidates-20260921/plans-v2/V2-BATTLE-REFLECT-REPORT.md` §自愈力 b 条；修复 + 复验报告 = 同目录 `DIGEST-DEFID-VERIFY.md`。

**问题（渲染层把判据抹掉）**：digest 把战斗状态渲成 `status[重华叠霜领域(duration=2)]`——**同名、无 defId**。真值（`@gi-tcg/data`）：技能 11042 默认生成 `111041`（只把双手剑角色的物理伤害转为冰元素），只有牌组带天赋 `211041` 时才生成 `111042`（额外 +1）。两实体 `getNameSync` 同名（`重华叠霜领域`）⇒ 证据文本里**两变体同形**。v2 实验实测（`plans-v2/runs/batchB-d7-side0`，8 局 150 条含 `status[` 的决策行）：`111041` 出现 82 行、`111042` 出现 **0** 行，d0 牌表 30 张无 `211041` ⇒ **证据本能否定「领域 +1」，但渲染层让模型无法核验**（模型只能读到「场上有重华叠霜领域」，看不出是哪个变体）。

**修复（纯渲染，不改求值行为）**：渲染单一来源 = `cli/evidence-extract.ts`，两处独立渲染点同批同修——
1. **digest 板面读数**（`compactStateDigest` → `entityList(…, "status"/"opp status")` → `entityLabel`）：`entityLabel(e, withDefId)` 在名字后插 `#<defId>`，`entityList` 的 `withDefId` 只由**两个战斗状态调用点**置位（`me.combatStatus` / `opp?.combatStatus`，含 our/opp 两侧）。形态 `重华叠霜领域#111041(duration=2)`；`*`（`hasUsagePerRound`）与 `(flags)` 位置不变。**召唤/支援/装备/附着一律不加**（`summon`/`support`/角色附着调用点不传该参）——范围守门。
2. **infoFlow 归因段**（`formatInfoFlow` → `formatInfoFlowItem` 的 create/remove/move 方括号）：`area === "status"`（= core `exposeEntityWhere` 的 combatStatus 区）的实体引用补 `#<defId>`（`infoFlowNameOf`），形态 `opp +status[重华叠霜领域#111041]`；其余区（summon/support/hand/pile/character）逐字节不变。**判定为「含义相同」**：同一实体类（战斗状态）的身份渲染，且创建事件正是「+1 变体何时出现」的主通道——不修则同一段证据里仍留着不可分辨的 `+status[重华叠霜领域]`（实测该 run 有 7 条）。

**记录不动（不猜）**：`var` 项的 `var <name>.<varName> from→to`（如 `var 重云.energy 1→2`）**不带 area 字段**（`InfoFlowItem` 无该键）⇒ 无法判定该 defId 是否战斗状态，若给所有 `var` 项加 defId 会外溢到支援/装备/角色，故**保持不动**（口径留档：修它需要先给 `InfoFlowItem` 增 area 键，属另一批）。

**实测前后对照**（`plans-v2/probe/_probe_status_defid.ts`，走真实 `decision_detail` 通道 = `modules.ts` → `compactStateDigest`/`formatInfoFlow`；before = 同探针在改动前的源码上跑，`_status_defid_{before,after}.json`）：
- 含 `status[` 的决策行 **150 → 150 条全变**（0 条逐字节相同）；其中带 `#111041` 的行 **0 → 89**，`#111042` 恒 **0**（与 v2 实验一致）。
- 逐字节对照样例：`status[重华叠霜领域(duration=2)]` → `status[重华叠霜领域#111041(duration=2)]`（`game-0001:37`，我方 `111041`）；`status[暗流的诅咒(usage=2)]` → `status[暗流的诅咒#122033(usage=2)]`；`opp +status[重华叠霜领域]` → `opp +status[重华叠霜领域#111041]`（`game-0001:35` 的 between 段）。
- **范围守门机械证据**：同一次 dump 里 `summon[` / `support[` 行 **98 条 before ≡ after 逐字节相同**。

**连带面**：digest/`formatInfoFlow` 是 `modules.ts`（5 个逐局入口）、`evidence-extract`（decision_detail / fullDigest）、`organize-export`（证据包）共用的**单一渲染函数** ⇒ 一处改全通道生效；`prompts/*.md` 未动 ⇒ `cli/plan-prompts.test.ts` 的 14 条 sha 参照值**零变化**（该改动属动态注入段）。**判定纪律**：本批只让证据「可分辨」，**不改变**任何求值/判定/计数读数（coverage/fallback/thenMiss/胜率不受影响）；「领域 +1」是否消失属模型行为读数，须另跑 reflect 复验（见报告）。

**测试**：`cli/evidence-extract.test.ts` 增 3 条 + 改 1 条——T2c「同名两变体 111041/111042 同 `status[...]` 可分辨」（先钉 `nm(111041) === nm(111042)`，再钉带 defId 形态，并钉只含 111041 的板面不出现 `#111042`）、T2d「范围守门：summon/support/附着不带 `#defId`，`opp status` 同口径带」、infoFlow「status 区 create/remove 带 `#defId` + 非 status 区不带 + `defId=0` ⇒ `?` + `var` 项无后缀」；T2b 的 `status[石化(usage=?)]` 断言同步为 `status[石化#116033(usage=?)]`（唯一需同步的既有断言；无快照文件受影响）。

### 10.35 one-shot 修复循环的合法稿 salvage 与 `<out>.drafts.jsonl` 旁档（2026-09-21 修复批）

> 本节 = §10「已知计数偏差」的第 35 条。取证 = `output/opening-candidates-20260921/qwen-ab/QWEN-AB-REPORT.md` §6.1（意外发现 ①）。

**症状（有实证损失）**：qwen3.8-max-0902 d7 首跑，one-shot 修复循环的 **attempt 0 与 attempt 1 都过了 `validateGamePlan`**（lint findings 12 → 9 收敛中，故两次都被 lint 回注闸打回重试），attempt 2 在 lint 回注下写出非法字段 `opp.active.hp` / `opp.active.aura`（正确词表是 `opponent.active.*`）⇒ 6 条 validate issue ⇒ `--repair` 预算耗尽 ⇒ 写入文件前的检查按失败处置 ⇒ **两份合法树一起作废**；而 one-shot 路径此前**不落任何 draft 原文**，事后连抢救原料都没有（该臂最终靠整轮重跑才拿到产物，两次运行的锚点内容还不相同）。**这不是模型能力问题而是流程风险**：回注预算的最后一次尝试承担了「必须仍然合法」的责任，而它看到的提示全是 lint 项、没有任何「保持字段词表」的提醒。

**修法（`cli/run-plan-author.ts`；两条常规通道）**：
1. **合法稿兜底**（`runOneShotDrafting` 结束分支 + `markFellBackPlan` / `fellBackPlanOf`）：循环内跟踪 `lastValid`（**过 `validateGamePlan`** 的最近一稿 + 其 lint findings 快照；在 lint 回注判定**之前**登记，因为被回注的正是这一稿）；预算耗尽且末稿不合法时，若 `lastValid` 存在 ⇒ **把该稿原文写入文件**，并在 `plan.sampling` 写溯源键 `fellBackToAttempt`（0 基 attempt）/ `fellBackReason`（英文一行）+ `salvage: true`（与既有 `sampling.salvage` 同族：都表示「写入文件的内容不是本轮模型定稿」），console 打一行中文说明。**判据边界**：「合法稿」= **仅过 `validateGamePlan`**（lint 是 warning、不参与放行判定，与既有口径一致）；**末稿合法 ⇒ 主产物字节、console 行、退出码逐字节不变、不写任何兜底键**；兜底写入文件 = **本次成功**（exit 0、`<out>` 存在），消费方以文件存在为成功闸的口径下与正常产物同等可信，差异由 `sampling` 自证；**无任何合法稿 ⇒ 仍按 P2-3 失败处置**（不写入文件 + 清残留）。
2. **逐 attempt 原始输出旁档** `<out>.drafts.jsonl`（`createDraftLogger`：**首次调用覆盖写、其后追加**，进程中途失败也不丢已产出的 attempt）：每行 `{attempt, raw, validateIssues, lintFindings}`（`--candidates` 路径另带增量键 `candidate`）。**失败稿也留**——它是抢救通道（离线可从 `raw` 复原合法树）+ 事后归因（哪一轮写了什么、当时被回注了什么）。与 `.prompt.txt` / `.attemptN.reasoning.txt` 同族：**纯增量旁档**，失败路径照旧保留（P2-3 只删主产物 `<out>`）。

**planId 不变量（H12 同源）**：`sampling` 不进 `computePlanId` 的内容寻址 ⇒ 兜底标注**不改变 planId**（`markFellBackPlan` 仍按标注后内容重算一次，保持「文件内 planId 与行为内容一致」的不变量，对 sampling-only 改动是恒等操作）；`plan:validate` / `plan:batch` 的 planId 机检、`plan:select` / `plan:gate` 的重算一律按内容算，不受溯源键影响。

**同口径覆盖面**：`--candidates` 路径的修复循环在 `cli/candidate-session.ts`（通用、零 I/O）⇒ 抢救账本挂在 `cli/run-plan-author.ts` 的 `checkCandidateDraft` 回调上（`CandidateSalvageState`：逐候选最近合法稿 + 同一份 drafts 落档器），判据复用 `fellBackPlanOf`（两路径同源），预算耗尽时**兜底接受**该候选（把整格从「全有全无」的失败转为可用产物）；已知边界 = 候选**重复**（identity 相同）在 `candidate-session.ts` 判定、发生在本回调之后，兜底稿若与已收录候选逐字节相同仍会被判重复而整格失败。`--anchor` 两阶段：计划起草循环与 one-shot 是**同一函数** ⇒ 自然继承；锚点阶段自身的循环在首个通过机检的输出上立即返回（不存在「先合法后写坏」的形态），故不设 salvage。

**回归钉**：`cli/run-plan-author-salvage.test.ts` 增 4 条——① 「attempt 0 过 validate 但 lint 回注 → attempt 1 写出非法字段（`opp.active.hp`）→ 预算 1」⇒ 写入文件的是 attempt 0 + `sampling.{fellBackToAttempt:0, fellBackReason, salvage:true}` + `planId === computePlanId(该稿)` + `drafts.jsonl` **两行**（含 attempt 0 的 lint 快照与 attempt 1 的 validate issue）；② 「末稿合法」⇒ 无兜底键、`<out>` 逐字节 = `JSON.stringify(该稿, null, 2) + "\n"`（原行为回归钉）；③ 全部尝试不合法 ⇒ `plan` 缺失（不写入文件）但 drafts 两行保留；④ `fellBackPlanOf` / `markFellBackPlan` 判据（预算未到末次 / 无更早合法稿 ⇒ 不兜底；`sampling` 既有字段不丢、原对象不被改写）。

### 10.36 牌表卡行的 `grants status: usage N · lasts N round(s)` 标记（B2，2026-09-21 修复批）

> 本节 = §10「已知计数偏差」的第 36 条。取证 = `output/opening-candidates-20260921/BOAR-PRINCESS-CHECK.md`（卡面真值 = 装备被弃置时 +1 万能、**可用 2 次**、**持续 1 回合**）。

**症状（卡面真值整条漏渲）**：野猪公主 `332025` 的 `.toCombatStatus(303225).usage(2).oneDuration()` 把 `usage 2` / `duration 1` 写在它**生成的战斗状态**定义（`303225`）上；卡牌 def（`332025`）自身的运行时 `varConfigs` **为空**（实测：`entities.get(332025).varConfigs = {}`、`entities.get(303225).varConfigs = {usage:{initialValue:2}, duration:{initialValue:1}}`）。旧口径的卡行标记只读本卡 def 的 `varConfigs` ⇒ `usage 2` / `lasts 1 round` 两项在 prompt 牌表里**整条缺失**，起草期只能从散文「（最多获得2个）」猜限额、从「本回合中」猜持续。

**修法（`cli/card-face-table.ts` 取数 + `cli/deck-detail.ts` 渲染）**：① 卡面事实表增**增量可选键** `CardFaceFacts.grantsStatusIds`——**卡牌链级形态** `.toStatus(<id>, target)` / `.toCombatStatus(<id>)` 的首参（`core/src/builder/card.ts:437-474` 把后续 builder 切给 `new EntityBuilder("status"|"combatStatus", id, this.id)`，故该卡**直接创建**了这个状态；句柄经同文件→全局唯一符号表解析，解析不出则不入列），与只收**闭包形态** `c.characterStatus(...)` / `c.combatStatus(...)` 的既有 `createsStatusIds` **分列**（后者的消费方是锚点归属核对，本键只服务渲染；不并入以免放宽 `damage-over-allowance` 一类判定）；② 卡行标记补 `grants status: usage N · lasts N round(s)`（与 `summons: <Name> [...]` 同族的归属标记；来源 = `grantsStatusIds` 指向的状态定义在 `gameData.entities` 的**运行时** `varConfigs.{usage,duration}`，按字段补缺：卡 def 自身已有的那一项不重复渲染）。

**范围闸（>5 张 ⇒ 收窄，依据实测）**：只按「卡 def 无 usage/lasts 且链级创建的状态带 usage/lasts」收，**全表 40 张有 39 张出现渲染变化**（料理/传说卡的附着状态各带 `usage 1` / `duration 1`，其限额含义是牌面散文的「本回合中…一次」⇒ 补渲等于把 39 行无信息量的 `lasts 1 round(s)` 灌进牌表）。按取证任务书的范围门（波及面 >5 张即停手重估）加第二道闸：**`CardFaceFacts.triggerDerived` 至少一键**（`draws`/`dice`/`energy` 的**全部**产出口都在触发标记之后 ⇒ 产出由**生成的状态**承担，该状态的 `usage`/`duration` 才是这张牌的**效果限额**）。收窄后**实测匹配到 5 张**（见下）；`glossary`：闸是「产出挂在状态上」，不是「卡有状态」。

**受影响卡清单（CURRENT_VERSION 全表扫描，机械枚举 `data.entities` × `cardMarkers`，`cli/deck-detail.test.ts` 的用例即此清单的回归钉）**：

| 卡 | 生成的状态 | 新增标记 | 状态真值 |
|---|---|---|---|
| `331802 岩与契约` | `303182` combatStatus | `grants status: usage 1` | usage 1 |
| `332023 拳力斗技！` | `303223` combatStatus | `grants status: usage 1` | usage 1 |
| `332025 野猪公主` | `303225` combatStatus | `grants status: usage 2 · lasts 1 round(s)` | usage 2 / duration 1 |
| `332037 噔噔！` | `303237` combatStatus | `grants status: usage 1` | usage 1 |
| `332050 很棒，哥们。` | `303243` combatStatus | `grants status: usage 1` | usage 1 |

其余 35 张链级创建状态的卡（料理 `333001`–`333029`、传说 `330001`/`330004`/`330007`、事件 `331102`/`331302`/`332002`/`332006`/`332007`/`332018`/`332021`/`332022`/`332026`/`332029`/`302203`/`332042` 等）**不新增标记**（列出以备后续单独立项，本轮不改）。

**连带面**：只改牌表详情渲染（`renderDeckDetail` 的唯一消费方 = `cli/run-plan-author.ts`）⇒ `prompts/*.md` 未动、**`cli/plan-prompts.test.ts` 的 14 条 sha16 参照值零变化**（实测：本批全量 `src/runtime/plan-oneshot` 套件 73 文件 / 1837 测试全绿，无重钉）；markers 序（新标记插在本卡 `usage`/`lasts` 之后、`cannot be tuned away` 之前）、`--deck-detail-markers off` 控制臂、`grantsStatusIds` 缺失（测试桩/结构子集）与状态取不到三种退化态逐字节回旧形态。**记录不动**：卡面表的静态 `CardFaceDef.usage` 字段是**块内扫描**（`intField(b, /\.usage\((\d+)/)`）⇒ 会把状态链上的 `.usage(2)` 记在 `332025` 头上（实测 `table.get(332025).usage === 2`），无法区分「卡自身的次数」与「生成状态的次数」；渲染侧因此**必须**读运行时 `varConfigs`，该差异已写进 `cli/deck-detail.test.ts` 的断言注释。

**测试**：`cli/deck-detail.test.ts` 增 3 条（① 真实数据端到端 332025 含该标记 + `grantsStatusIds === [303225]` + 静态 `usage` 口径差异钉子；② **范围闸**：全表恰好 5 张新增标记 + 反向钉子 333001 不渲染；③ 退化三态 + 自有 `usage` 时不重复渲染）；`cli/card-face-table.test.ts` 既有 66 条不受影响。

### 10.37 `overwritePatches` 全量覆盖后的 `totalAppliedOps` 含义失真（B3，2026-09-21 修复批）

> 本节 = §10「已知计数偏差」的第 37 条。取证 = iter 批 d0 r2（`overwritePatches:true` 的全量稿覆盖 13 条已合并 op）。

**症状**：`plan:reflect --patch` 的 `overwritePatches: true` 确认路径允许全量 draft/final **整体覆盖**已合并的 patch；覆盖发生时 `run-plan-reflect.ts` 把 `appliedPatchOps` 归零（后续确认闸与产出口径随之正确），但 `<out>.replay-report.json` 的 `totalAppliedOps` 是**逐命令 `opsCount` 累加的过程量**、`<out>.harness.json` 也没有任何键记录「覆盖了多少条 op」⇒ **计数 ≠ 写入文件的树构成**（实测 13 条被覆盖仍留在计数里，消费方按 `totalAppliedOps` 读「产物由多少条 op 构成」会系统性高估）。

**修法（只加增量键，既有键保留不动）**：`cli/replay-report.ts` 增 `ReplayReport.{overwrittenAppliedOps?, finalSource?}` + 累计器 `recordOverwriteCoverage(report, coveredOps, finalSource)`；`cli/agent-loop.ts` 的 `HarnessStats` 增同名两键（增量可选键，旧 sidecar 按 n/a）。`run-plan-reflect.ts` 的**两处**覆盖点（portfolio 分层 general 替换 / legacy 单树全量稿采纳）一律**先记账再归零**（`overwrittenPatchOps += appliedPatchOps; finalSource = "overwriteDraft"`）；三条**塑造工作树**的累计路径（portfolio patch 合并 / legacy patch 合并 / 换轴嫁接）把 `finalSource` 记回 `"patches"`（最后一次塑造者胜出）；最后阶段在 `replayReport !== null && finalSource !== undefined` 时把两键写进 replay-report 与 `outcome.stats`（⇒ `<out>.harness.json`）。

**口径（消费方必读）**：`totalAppliedOps` = 本 run **过程累计**合并的 op 数（含被覆盖者，**旧产物兼容、含义不变**）；**写入文件的树构成 = `totalAppliedOps - overwrittenAppliedOps`**；`finalSource` 区分「最后一次塑造工作树的操作」是全量稿（`"overwriteDraft"`）还是 patch 合并/换轴（`"patches"`）——`"patches"` 且 `overwrittenAppliedOps > 0` 读作「中途被全量稿覆盖过、其后又叠了 patch」。未发生覆盖时两键**省略**（旧产物形态逐字节不变）。

**测试**：`cli/replay-report.test.ts` 增 2 条（累计与两键往返：13 条 op 被覆盖 ⇒ `totalAppliedOps` 仍 13、`overwrittenAppliedOps` 13、构成 0；再合并 2 条 ⇒ 构成 2 且来源回 `"patches"`；二次覆盖累计到 15；未覆盖时写入文件的 JSON 两键省略）；`cli/run-plan-reflect-wiring.test.ts` 增 2 条源码级接入守卫（两处覆盖点都在归零前记账且顺序正确、三条塑造路径记 `"patches"`、最后阶段写两处产物、既有 `totalAppliedOps` 零改写）。

### 10.37b 勘误（B4，2026-09-21）：裸 final 被误记成全量稿覆盖

> 本小节 = §10.37 的**勘误**（B4 修复批，勘误的是 B3 的记账口径）。取证 = skillboost-ab-20260924：ctrl 臂 26/27 单元是**裸 final**（`{"action":"final"}`，不带 `revisedPlan` / `overwritePatches`）命令流。

**症状（B3 记账的口径 bug，不是行为 bug）**：`run-plan-reflect.ts` 的 check 回调在「payload 缺失」的分支把裸 final **合成**成一份全量稿（`revisedPlan = workingPlan`，即累计 patch 合并树），随后它与真正的全量稿走同一段代码 ⇒ `finalSource = "overwriteDraft"`、`overwrittenAppliedOps += appliedPatchOps`（即 = `totalAppliedOps`）、`appliedPatchOps = 0`。实测该批 ctrl 臂 26/27 单元报「100% overwriteDraft」；而**写入文件的树确实带此前 patch#1 与 patch#3 的修订内容**（反查 ctrl/r2/glm.d7 逐条确认 patch 全部保留）。真实含义（`prompts/harness-patch-reflect.md` 协议文案「裸 final 以累计 patch 为产出」）：这类 run 应记 `finalSource: "patches"`、覆盖账 0。修正前这行覆盖账的直接后果 = 对以裸 final 结束的 run，「写入文件的树构成 = `totalAppliedOps - overwrittenAppliedOps`」恒得 **0**（系统性低估产物规模；patch 期的 `patches[]` 逐条读数其实是对的，只是被这一行账抹掉）。

**修法（判定单点纯函数 + 只改两个增量键的写入条件，行为零变化）**：`cli/replay-report.ts` 增两个纯函数，`run-plan-reflect.ts` 接入：

- `classifyFinalAdoption(bareFinal, appliedPatchOps)` = **唯一判定点**。`bareFinal === false`（draft/final **带 payload** 的显式全量稿）⇒ `{kind:"overwriteDraft", coveredAppliedOps}`，两处覆盖点（portfolio 分层 general 替换 / legacy 单树全量稿采纳）据此**记账 + 记 `"overwriteDraft"` + 归零**；`bareFinal === true` ⇒ `{kind:"patches"}`，**不记账、不归零、来源键保持此前所置**——patch 合并处已记 `"patches"`；若该 run 此前吃过一次全量稿覆盖，则来源保持那次留下的 `"overwriteDraft"`（裸 final 什么都没覆盖，不该改来源）。
- `bareFinalHasAccumulatedRevision({appliedPatchOps, patchVerdicts, routeSwitchUnits})` = 裸 final 的**准入闸**（原内联条件收进纯函数）。三者皆 0 ⇒ 产物只可能是**基树本身**（含义 = 「未修订」）⇒ 协议层**照旧拒收**（报错文案不变：`… this round has no accumulated patch/switch_route to serve as the artifact …`），**两键都不落**（读侧 n/a）。这是本 schema 下破坏最小的表达：`finalSource` 的两个取值都表示「某棵树被塑造过」，给未修订写 `"patches"` 会把「未修订的基树」伪装成「基树 + 0 条 patch」。

**显式全量稿路径逐字节不变**：`overwritePatches: true` 的 draft/final 仍走 `overwrittenPatchOps += appliedPatchOps` → `finalSource = "overwriteDraft"` → `appliedPatchOps = 0`（唯一差别 = 这几行现在包在 `if (adoption.kind === "overwriteDraft")` 内），两个键的值、`totalAppliedOps`、`stats.patches` 全部逐字节不变。

**旧归档产物怎么读（重要）**：`output/` 下已写入文件的 sidecar **一律不重算、不改动**。读旧产物时按命令流复核：

- 该 run 是**裸 final** 结束（`<out>.transcript.jsonl` 末轮 `command` 为 final、`result` 无 `revisedPlan`）⇒ 旧 sidecar 的 `finalSource = "overwriteDraft"` 与 `overwrittenAppliedOps = totalAppliedOps` **是 bug 产物**，应改按 `"patches"` + 覆盖账 **0** 解读：**写入文件的树构成 = `totalAppliedOps`**（不是 0）；`<out>.replay-report.json` 的 `finalOpeningReplay.finalSource` 同理改按 `"patches"` 读；
- 该 run 出现过**显式全量稿**（带 payload 的 draft/final，或 `overwritePatches` 确认轮）⇒ 旧读数照旧可用（§10.37 口径）；
- 自检手段：裸 final 结束的旧 sidecar 会**自相矛盾**——`patches[]` 有逐条记录、`totalAppliedOps > 0`，但按旧键算出的构成是 0。

**连带面（勘误边界）**：本批只改 `finalSource` / `overwrittenAppliedOps` 两键的写入条件 + 相关注释/口径文案；写入文件的计划树、planId、`patches[]`、`totalAppliedOps`、`stats.patches`、`landedOpsWithoutFinal`、`finalOpeningReplay` 的 diff 读数（除 `finalSource` 回引外）一律不变；不触碰 `prompts/*.md` ⇒ `plan-prompts.test.ts` 的 sha 参照值零变化。

**测试**：`cli/replay-report.test.ts` 增 3 条（三分支：① 裸 final + 13 条累计 patch ⇒ `"patches"` 且 `overwrittenAppliedOps` 省略、构成 = 13（旧口径会是 `overwriteDraft`/13/构成 0）；② 裸 final + 无任何累计修订 ⇒ 准入闸 false、两键省略（= 未修订，读侧 n/a）；③ 显式全量稿 ⇒ `"overwriteDraft"` + 13，与既有 B3 用例逐值一致）；`cli/run-plan-reflect-wiring.test.ts` 的接入守卫改钉：`classifyFinalAdoption` 在**两处**覆盖点各调一次、记账与归零都在 `if (adoption.kind === "overwriteDraft")` 内、旧的无条件记账形态（`overwrittenPatchOps += appliedPatchOps`）与旧内联准入条件已消失。

### 10.38 最后阶段 opening 变化不可见（`finalOpeningReplay`，2026-09-21 修复批）

> 本节 = §10「已知计数偏差」的第 38 条。取证 = `output/opening-candidates-20260921/iter4models/ITER4-REPORT.md`（意外发现 1/2：24 次 reflect 里 23 次以 `overwriteDraft` 结束）+ 零 LLM 实证 `output/opening-candidates-20260921/iter4models/probe-final-opening/REPORT.md`。

**症状（可核验性缺失，不是既有读数算错）**：`patches[].openingReplay`（§10.27/§10.29）只覆盖「**基树 → 该条 patch 合并后**」这一窗口。iter4models 实测 23/24 次 reflect 以 `overwriteDraft` 结束（全量稿整体接管工作树，账见 §10.37）⇒ patch 期的 opening 读数与**写入文件的树**没有必然联系：qf.d0 r2 的 `revise_opening`（chooseActive 2203→1104）patch 期机械生效（`openingReplay.chooseActive` measured 10 / changed 4），随后被同 run 的全量 final 接管——**最终树的 opening 到底变没变，此前没有任何机械度量**（只留 patch 期审计档）。

**修法（纯度量、零行为闸：不改任何判定 / 重试 / 放行 / 写入文件行为）**：把同一度量提升到**最后阶段**——`cli/run-plan-reflect.ts` 在最终树确定之后（`recountArtifactCounters` 与 B3 覆盖账之后、写入文件前的检查之前）、`replayReport !== null && finalSource !== undefined` 时，对「**最终树 vs 基树**」跑**同一个** `openingReplayDiff`（`plan-replay.ts`，不新造口径），落 `<out>.replay-report.json` 顶层**增量可选键** `finalOpeningReplay`（构造点 = `cli/replay-report.ts` 的 `finalOpeningReplayOf` / `recordFinalOpeningReplay`）：

- **形状** = `OpeningReplayDiff`（与 `patches[].openingReplay` **同 schema**：`{chooseActive,mulligan,reroll}` 各 `{total,measured,changed,dropped}` + `samples[]` + `unmeasured[]`）+ **`finalSource` 回引**（`"patches"` | `"overwriteDraft"`，说明这次 diff 的「最终树」是 patch 累计还是全量稿接管得来）；
- 单树一条（baseline = `plan`）；**portfolio 模式逐组**按 D2 的 opening 生效层取两棵树（`openingLayerPlanOf(初始 portfolio, 组)` vs `openingLayerPlanOf(最终 workingPortfolio, 组)`，与 patch 期同一层选取判据；样例前缀 = 组 label）；
- console 一行中文：`opening 回放（最终树 vs 基线）：chooseActive changed X/Y；…（来源=<finalSource>）`。纯检测通道，**不回注进任何 prompt**（prompt 文案纪律不受影响）。

**降级与边界（一律不阻断、不影响退出码）**：

- 语料装载失败 / 最终树不可用（未产出定稿树或分层闭包）⇒ 一行 `opening 回放（最终树 vs 基线）：降级不度量——…`，**不落键**；
- 语料里没有任何 opening 决策点（`ReplayCorpus.openingPoints` 缺失且无剔除记录）⇒ 同样降级一行、**不落键**：`changed 0/0` 是空读数，不得冒充「可核验的 no-op」（判据 = `hasOpeningReplayBasis`）；
- 有语料但**两树逐字节相同** ⇒ `changed 0/N`（N>0）**照常落档**——这是**可核验的 no-op**（信息本身有价值），与 `measured === 0` 的「不可度量」必须分开读；
- lean trace 的 `rerollDice` 仍恒不可度量（回填 0；本次实证语料 dropped 48–53），照常报 `不可度量`，**不算缺陷**（§10.29 同一已知限制）。

**零 LLM 实证**（`output/opening-candidates-20260921/iter4models/probe-final-opening/`：探针脚本 `probe-final-opening.ts` 直接调用 `finalOpeningReplayOf`，2/2 PASS；每例自检语料 run 目录归档 planId = 基树 planId）：

| case | 基树 → 产物 planId | opening 逐字节相同 | chooseActive | 判读 |
|---|---|---|---|---|
| qf.d0 r1→r2 | `20d1b1d999c2` → `b113beb1da8e` | 否 | **changed 4/10** | 如实报出差异，样例 `game-0002:seq1 chooseActive 2203 → 1104`（4 条与 patch 期读数逐字一致）；mulligan 0/8；reroll 不可度量（dropped 53） |
| ds.d0 r1→r2 | `ba8fa78d6751` → `62a6130b50eb` | 是 | **changed 0/8** | `changed 0/16`（含 mulligan 0/8）报作可核验的 no-op，未被读成「不可度量」 |

**测试**：`cli/replay-report.test.ts` 增 3 条——① `overwriteDraft` 且 opening 有差异 ⇒ `chooseActive.changed>0` + 样例正确 + 写入文件往返（键域 = 同 schema + `finalSource`）+ console 行；② 两树相同 ⇒ `changed 0/1`，行含 no-op 且该节**不**被报成不可度量；③ `patches` 结束路径同样落键（`finalSource` 回引）；另覆盖 lean 无签名（仍有依据、报不可度量）、无 opening 行（不落键 + 降级行）与 `createReplayReport` 默认不带该键（旧产物形态不变）。

### 10.39 调和弃牌不可表达 + 提示词 harness 的行尾脆弱性（2026-09-29 批）

> 本节 = §10「已知计数偏差」的第 39 条。取证 = `output/attribution-testdata/_audit-infra/INFRA-DIAGNOSIS.md`（R2 条）+ 该目录的零 LLM 探针 `probe-actions.ts` 与 `analyze-forgone-cards.py`。

**症状 1（表达力不足，最严重）**：`then.elementalTuning` 此前**无法指定弃哪张手牌** —— `candidateMatchesSpec` 对调和候选只过滤 `action_case`，同规则多候选择优键又只有 preview 伤害（调和恒 0）⇒ 胜出者恒为**引擎候选序最靠前的那张手牌**（`core/src/game.ts` 按 `player.hands` 顺序生成候选），而树里的 `reason` 常用"弃一张冗余牌"描述一个运行时做不到的意图（`prompts/field-reference.md` 的官方示例同款措辞）。实测 `_iter-3` 6 局 10 次调和：**10/10 弃 `hand[0]`**，其中 2 次弃掉 `311502 祭礼剑`（同一棵树 p54 就是"装武器"规则）、1 次弃掉 `213031 冒险憧憬`（锚点 combo 的 requiredCardDefIds）。该读数此前在 LLM 可见面**完全不可见**（`summarizeAction` 的 tuning 分支只落 `actionCase`，digest 只印裸 `elementalTuning`）。

**修法（本批实装）**：

- **schema**：`ActionSpecV1.discard`（`TuningDiscardSpecV1`，仅 elementalTuning）= 局面相关的弃牌优先级：`forbid_def_ids`/`forbid_tags`（黑名单，优先）· `allow_def_ids`/`allow_tags`（白名单，**并集**，任一匹配即允许）· `duplicates_only: true`（只弃手牌同 defId ≥2 张的牌 = "冗余副本"含义，单键收口负收益调和）· `prefer`（弃牌名次：defId 或 `"*"`，靠前者先弃；未列出且无 `"*"` 者排最后但**仍可弃**）。数组字段声明为 `readonly`，便于 `as const` 夹具。
- **匹配**：`action-match.ts` 新增 `tuningDiscardAllowed`（三条腿，纯函数）与 `tuningDiscardRankOf`；`candidateTieBreakScore` 在"调和 + `discard.prefer`"时改走**弃牌名次**通道（`score = -rank`，rank 0 显式返回 0 以免负零；调和 preview 恒 0 ⇒ 不与既有维度冲突）；未声明 `discard` ⇒ 全部腿不执行，**旧计划行为逐字节不变**。
- **上下文**：`ActionMatchContext` 增**必填** `selfHandCardDefIds`（己方手牌实体 id → defId；对手 handCard 在 `hide=true` 下 definitionId 恒 0，物理不可见）。必填是刻意的——可选会让"上下文没接好"退化成"discard 约束静默消失"，正是本键要修的失败模式。解析不出 defId 时的方向纪律：**白名单腿拒、黑名单腿不拒、duplicates_only 拒**（宁漏不误判）。
- **读数**：`chosen.discardDefId` + `chosen.targetDiceType`（增量可选键；解析不出不落键 ⇒ 旧产物形状不变），digest 由 `formatChosen` 渲染为 `elementalTuning discard <名>(<defId>) →<骰面>`（两键皆缺 ⇒ 逐字节退化为裸 `elementalTuning`）。**"调和弃了哪张牌"第一次进入 LLM 可见面**（此前只有下一条条目的 `infoFlow` 间接可见，且无 defId）。
- **thenMiss 口径**：`discard` 是**规则自身的过滤条件** ⇒ 把候选筛光时归 **constraint**（不是 availability）；`sameCase` 只按 action_case 取集合、不套用 discard 腿，故不会误判成"引擎没给候选"。
- **lint 第 ⑨ 类 `tuning`（advisory，`PlanLintOptions.tuning` 默认 true）**：逐条调和规则**至多一条** finding —— (a) 无任何 `discard` 约束（或约束全空）⇒ 报"运行时恒弃手牌序第 1 张"，并在本树确实依赖某张牌时**点名**该 defId 与依赖它的规则位置；(b) 有约束但仍允许弃掉本树依赖的牌 ⇒ 报具体 defId + 依赖位置，给出 `forbid_def_ids` / `duplicates_only` 的出路。引用腿 = `then.card_def_id` / `when` 的 `hand.hasCard.<id>`（兼容 `hand.has.<id>`）/ `hand.<id>.attached.*` / `self.cardPlayedThisTurn.<id>` / `opening.mulligan.keep.cardDefId` / `selectCard[].choose.cardDefId`（V2 意图局部规则同扫；`mulligan.toss` **不算依赖**）。纪律：`duplicates_only === true` ⇒ 全树不判；`forbid_*` 已覆盖 ⇒ 跳过；tag 腿需 `ctx.cardFace` 提供 tags，取不到**不判**（宁漏不误判）。**绝不阻断**（lint 全家同纪律）。

**症状 2（提示词 harness 的行尾脆弱性；既有红测）**：`prompts/*.md` 在工作树里行尾混杂（实测 32 个文件：4 个 CRLF、28 个 LF），而 ① `fillCompressionSection` 的 off 态删除**只认 LF**（`split(placeholder + "\n")`）、② `plan-prompts.test.ts` 的逐字节 parity 断言同样是 LF 假设 ⇒ CRLF 模板下 `--compression-prompt off` 会把 `@@RULE_ECONOMY@@` / `@@COMPRESSION_DISCIPLINE@@` / `@@COMPRESSION_EVIDENCE@@` / `@@COMPRESSION_PATCH_OPS@@` **原样留在提示词里**；且 `core.autocrlf=true` 下同一 commit 在不同 checkout 上会算出**不同的 14 条 sha16**（参照值本身按字节固定 ⇒ 跨机不可复现）。实测严重度：本批开始时 `plan-prompts.test.ts` 在 HEAD（干净工作树）**13/51 红** —— 5 条纯 parity/位置断言 + 8 条 sha 参照值。

**修法（本批实装，零提示词内容变化）**：① `loadPrompt` **读入即把 `\r\n` 归一为 `\n`**（模板与片段同源 ⇒ 拼接结果与物理行尾无关，sha 参照值跨 checkout 可复现）；② `fillCompressionSection` 的 off 态删除改为**行尾感知**（与 `fillSequenceSection` 同口径，先试 `\r\n` 再试 `\n`；LF 输入逐字节零变化）；③ 14 条 sha16 参照值按归一化后形态**重钉一次**，`off.endsWith` 断言从 `\r\n` 改 `\n`。修复后 `plan-prompts.test.ts` **51/51 绿**（HEAD 的 13 条红全部包含在内）。

**症状 3（fallback 代价在提示词里缺位；operator 口径：启发式兜底仍禁用）**：`author-system.md` 原以"fallback 触发越多说明覆盖越差，而这个指标会进反思"为由**推荐 `conservative`**，却未写它在局内的代价；`reflect-system.md` 则禁止改 `fallback.policy`。本批**只补后果说明、不改政策集**（`baseline` 仍不使用）：两档提示词 + `plan-schema-spec.md` + `plan-player-io.ts` 的 `applyActionFallback` 注释块 + `cli/modules.ts` 的 fallback_report 判读文案统一写明——`conservative`/`declare_end` 对每个落空决策都**直接结束回合**，该回合剩余骰子**全部作废**（骰子不跨回合）；实测 `_iter-1`/`_iter-3` 各 6 局为 28/28 与 25/25 次 declareEnd、整轮分别作废 **49** 与 **24** 枚骰子，而每一个这样的点当时都还有至少一个合法、付得起、非结束的动作（含 0 费牌）；并写明 `baseline`（引擎启发式）**本管线不使用**（validate 对选择它的计划给一条**非阻断** warning，路径 = `fallback.policy`），以及**度量陷阱**——换政策会改变决策点总数，`fallbackRate`/`coverage` **跨政策不可比**（同一棵树换 `baseline` 会报更高 fallback 率、更低覆盖，同时几乎不再作废骰子）。

**新增测试**：`action-match.test.ts`（过滤三腿 + prefer 名次 + `summarizeAction` 读数 + thenMiss 归 constraint）· `validate.test.ts`（discard 四层判据 + baseline warning）· `fields-lint.test.ts`（⑨ 两类 finding + 开关 + 依赖面）· `evidence-extract.test.ts`（tuning 渲染 + 旧产物退化）· `plan-player-io.test.ts`（trace 形状更新：调和落 `targetDiceType`、手牌不可解析时不落 `discardDefId`）。

**口径断点**：① 新 trace 的调和条目多两个增量键（`discardDefId`/`targetDiceType`）⇒ 与旧产物逐字节比较需按"新键"处理（`plan-player-io.test.ts` 的旧形状钉子同批更新）；② 14 条 sha16 全部重钉（行尾归一化）⇒ 跨本批比较 prompt 字节须重算；③ 模板在工作树里是 LF 还是 CRLF **不再影响任何读数**。

**勘误与追加（同日，同批 §10.39）**：调和**没有每回合 / 每回合内次数上限**——它是快速行动，每次 = 弃 1 张手牌换 1 枚出战角色元素骰（**总骰数不变**），同一行动窗口内连续调和正是"骰色不对但要付 3 元素费"的正常解法。因此：

- **提示词侧修掉这个限制**：`field-reference.md` 的调和范例删掉 `plan.turnFlag.tuned == false` + `setsTurn` 的"每窗口最多一次"写法，改为需求型自限闸（`dice.<出战元素>+omni <= N` / `hand.count >= M`——每次调和高该元素计数 +1、手牌 −1，闸自然收敛），并新增一段 **"no per-turn or per-round limit — never add a quota gate"**；`game-rules.md` 的调和表行加同一条规则事实（含 never cap it with a latch）；`plan-schema-spec.md` 的 `discard` 段后追加同口径 bullet；`sequence-fields.md` 的 `setsTurn` 范例补一句澄清——那讲的是**顺序**（payoff 规则读 `== true`），**不是配额**（调和规则自己读 `== false`）。
- **机检侧新增 ⑨c `tuningQuotaGateOf`**（fields-lint 第 ⑨ 类第三子判据，advisory）：调和规则**自身** `when` 里出现 ① `plan.turnFlag.<X> == false` 且 `<X>` 由某条调和规则的 `setsTurn` 置位（自闩式配额），或 ② `self.lastActionCase != "elementalTuning"`（弱版配额；任何中间动作都会复位，实测同回合仍调了两次）⇒ 报 finding 并给正解（需求型自限闸 + `discard` 护牌）。**两条指纹都只看"调和规则自己"读 `== false`**，故"调和 `setsTurn` + 另一条规则读 `== true`"的合法顺序写法不误报；`anyOf` 组内的配额闸同样匹配（测试钉住正例两种指纹与析取组、反例两种）。
- **口径 / 读数影响**：无——本追加纯提示词 + advisory lint；⑨c 不进 hard issue、不进重试与放行判定。**14 条 sha16 因 `game-rules.md` / `plan-schema-spec.md` / `sequence-fields.md` 改动而再次重钉**（本批第二次重钉，值见 `cli/plan-prompts.test.ts`）。

### 10.40 脚本骨架的零采纳与提示词负担（2026-09-30 方案 B P3 实验口径，三条）

P3 的立项依据是本批三条实测（单变量 `--strategy-form v2 --option-sequences on|off`，同模型 / 同牌组 / 同 seed；产物目录在 `output/` 下）：

1. **双模型 0/27 零采纳（A/B）**：ds 批 **0/18** + qm 批 **0/9** = **0/27**——`# Script skeleton` 段的候选**一次也没被采纳**进落地产物；投递面已逐字证实（段确实进了 on 臂首轮 user 消息与 `<out>.prompt.txt`）⇒ **既不是投递失败，也不是表达力不足**（同一批模型在强制探针下 6/6 写得出合法脚本），是**意愿问题**：没有硬要求时模型不主动采用机械骨架。**读法纪律**：该段是**建议**（与 `# Intent mesh skeleton` 同纪律，"adoption is measured, deletion is not penalised"），零采纳**不是**产物缺陷；只有**同一口径**下的跨臂/跨代比较才有意义。产物 = `output/option-seq-ab-20260930/REPORT.md`（ds 批）与 `output/option-seq-ab-qm-20260930/REPORT.md`（qm 批）。

2. **强制探针 6/6**：把"写一个脚本"变成硬要求后，6/6 全部产出**能过 `validateGamePlan`** 的脚本 ⇒ 与 ① 合读 = "写得出但不写"——**能力面与意愿面必须分开报**，不得用探针通过率反推 A/B 的采纳率。产物 = `output/option-seq-probe-20260930/REPORT.md`。

3. **提示词负担效应（qm 批）**：on 臂 **r0 池化 −66.7pp**（相对 off 臂），reflect **一轮自救**后该差异被反思环路吸收 ⇒ 骨架段与 ⑪⑫ 文案本身有可测的**首轮**负担。**归因边界（不得外推）**：本批 on/off 差异里同时含「骨架段 + ⑪⑫ 增补 + 载体提示词变长」三项、**未做三者分离** ⇒ 只能读作**打包效应**，不得单点归因到骨架段；r0 读数也不得当作"设施有害"的结论（它正是 reflect 环路要吸收的那一类）。

**三条共同定义的裁读口径**：骨架与编译器的价值在**建议面与机检面**（本批唯一会回灌 LLM 的机械产出 = fields-lint ⑩ 的 (e)(f) 两条 advisory），**不在采纳率**；任何"骨架采纳率"读数必须同时给出**是否强制**与**哪一臂的哪一轮**。

### 10.41 spend-planner：执行期确定性资源规划器（2026-10-03 批，P1/P2 落地口径）

**机制**（方案全文 = `docs/records/implemented/feature/2026-10-03-spend-planner.md`，含 §0.5 实现前审计勘误 9 条）：在 PlanPlayerIO 执行期加一个**确定性、纯函数**的"这一拍该花多少骰子买多少有效价值"规划器，**只改写**"树/兜底选了零值结束动作（declareEnd / 无理由调和）而本拍有正值可付动作"的决策点；不改 schema / 计划文件 / 提示词 / LLM。构成 = `spend-planner.ts`（`effectiveDamage` 按目标剩余 HP 递减 clamp + 斩杀 bonus；`demandOf` 剔 ENERGY/LEGEND；`payableOf` **只用 `@gi-tcg/utils` 的 `chooseDice`**——`checkDice` 校验"已选子集"、传整池假阴性（ALIGNED 时强制 `chosen.length === requiredCount`），本批审计钉死此边界；`reachableAfterTunings` 按引擎 findLast（非目标非万能）口径模拟；四步 `planSpend`：V*>0 接管 / 调和解锁 / 弃权三态归因（end_justified · end_unjustified · abstain_no_objective）；never-throw、无状态、不进 `planStateSignature`）+ `spend-gate.ts`（五触发门，默认只开 `zero_value_choice`；`unreachable_high_value`/`tuning_unjustified` 是第二臂（P3，operator 裁定）；`tree_fallback`（路线 A 已证伪面，§10.1 同款纪律）与 `dominance` 仅保留接口位）+ 接入（`runSpendPlanner` 先于 `runGatedSearch`：spend 接管则不跑搜索、弃权才落 note `spend:abstain → search`；接管**不置位 sets/setsTurn**；`matchedRule`/`fallbackUsed`/`fallbackPolicy` 仍写树的结果，只改 `chosen` 与返回下标）。

**trace 口径**：条目级增量可选键 `spend`（`gate`/`treeCase`/`reason`/`bestPayableValue`/`targetIndex`/`tuningsNeeded`/`handCost`/`chosenBySpend`/`agreedWithTree`/`payableCount`/`slateCount`），**只在接管时落键**；关闭/未触发/弃权 ⇒ 键省略（off 臂与对照臂 `diff -r` 零差异，回归钉住）。`PlanTraceCollector.add()` 加键是**五处**（接口字段 / `Omit` 排除列表 / 交叉参数类型 / destructure / 条件 spread——漏 destructure 会被 `...rest` 透传 undefined 键）。lean 模式只替换 `stateSignature`→`sigHash`，新键免适配。`decisionCounts`/`coverage`/`fallbackRate`/`declareEndShare` 定义逐字不变，规划器读数从逐条 `spend` 键聚合。

**配置通道**：`plan:batch` config 顶层可选键 `spendGate`（`{enabled, triggers, killBonus=3, maxTunings=2}`，只装主计划侧；`PLAN_BATCH_CONFIG_KEYS` 白名单 + cli 形状校验只判对象）。

**P0 参照值复现**（`_audit-infra/run-iter-{1,3}-base`，计划文件只读引用 `_iter-{1,3}/plan.json` 原文，fallback.policy=conservative）：iter-1 = 28 个 declareEnd fallback 点、囤骰 **54（全集）/ 49（27 点 signature 自洽子集，与 INFRA-DIAGNOSIS 同口径）**、胜率 50.0% / coverage 85.0% / fallbackRate 13.8% 逐字吻合；iter-3 = 25 点、囤骰 **32 / 24（22 点子集）**。INFRA-DIAGNOSIS :40 的 "27/27" 确认系 27/28 笔误（差额 = game-0002 seq7 的 5 枚骰）。

**P1/P2 实测**（`_audit-infra/run-iter-{1,3}-spend`，仅 `zero_value_choice`，读数报告 = `_audit-infra/spend-report.md`，聚合脚本 = `_audit-infra/spend-aggregate.py`）：

| 读数 | iter-1 base → spend | iter-3 base → spend |
|---|---|---|
| spend 接管点 | **1**（gate=zero_value_choice，reason=payable_positive_value） | **7**（同左） |
| 接管点 `bestPayableValue > 0` 比例 | 1/1 = **100%**（P5 判据 2 通过） | 7/7 = **100%** |
| `agreedWithTree` | 全 false（结构性：门要求 treeCase ∈ 零值结束类 ⇒ 接管必选另一候选） | 全 false |
| 囤骰（全集口径） | 54 → **52** | 32 → **25** |
| declareEnd fallback 点 | 28 → 29（轨迹分叉） | 25 → 25 |
| 胜率（n=6，**只报方向性**） | 50.0% → 50.0% | 83.3% → 66.7%（**不构成"更弱"结论**，n=6 噪声底远超此差） |
| fallbackRate / coverage | 13.8%→14.4% / 85.0%→83.9%（**跨臂不可比，不是质量读数**，§10.3 指标反转纪律） | 11.9%→13.3% / 86.3%→85.7%（同左） |

**核心发现（决定 P3 走向）**：`zero_value_choice` 单臂收益很小（囤骰 −2 / −7）。R1 病点上"付得起的非结束动作"绝大多数是 **0 费铺场/支援牌**（价值延后兑付，伤害目标函数恒 0，规划器按 Step 3 第三条纪律弃权）与**需调和才付得起的技能**（第二臂 `unreachable_high_value` 的领域）。即囤骰大头不在第一臂的触发面上——这与方案 §坑1/§3.2 的预判一致：**表达力之外，可达性（调和解锁）才是主质量**。P3（第二臂 + 弃牌三优先级：① 规则 `then.discard.prefer` ② 树未引用的 defId ③ 副本数 ≥2，选不出则弃权不猜）待 operator 裁定开启；`killBonus ∈ {0,3,6}` 扫参同为 operator 议项。

**P3 第二臂实测**（`_audit-infra/run-iter-{1,3}-spend2`，`zero_value_choice` + `unreachable_high_value` + `tuning_unjustified` 同开；弃牌三优先级 = ② 树未引用 defId → ③ 副本 ≥2 → 弃权不猜，① 规则 discard.prefer 在 fallback 接管点天然不适用；解锁可达性与弃牌资格**解耦**——选不出安全弃牌 ⇒ 弃权而非误判"调和没用"）：

| 读数 | iter-1 base→spend→spend2 | iter-3 base→spend→spend2 |
|---|---|---|
| 接管点 | 0→1→**1**（第二臂零触发） | 0→7→**22**（+10 正值接管，+12 end_unjustified） |
| └ `tuning_unlocks_target`（真背包） | **0** | **0** |
| 囤骰（全集） | 54→52→**52** | 32→25→**20** |
| elementalTuning 选中 | 0→0→0 | 10→7→**0** |
| 胜率（n=6，方向性） | 50→50→50% | 83.3→66.7→**33.3%**（无分辨力，见下注） |

三个机械事实：① **真背包臂两代零接管**——"k≤2 调和能解锁正值目标且弃牌合格"的点在这批数据里不存在，囤骰大头的真实形态是"付得起的全是 0 费延后价值牌"（规划器按纪律弃权），不是可达性不足；② 第二臂的实际产出全在 `tuning_unjustified`：iter-3 共 12 次"被证明解锁不了任何正值目标的调和"被改写为 declareEnd（保住手牌），正值接管 bpv>0 合计 18/18 = 100%（end_unjustified 接管 bpv 按定义为 0，不适用 P5 判据 2）；③ `end_unjustified` 改写**提前结束回合**、可能牺牲 0 值铺场的延后价值——iter-3 囤骰 20 与胜率方向性走低（n=6，不可分辨噪声/副作用）并存，**要裁决该臂必须走 plan:arena 配对协议（N≥20），禁用本批 n=6 读数**。

**边界声明**：本方案动的是 declareEnd / 无理由调和这两类**零值结束**，**没有**也不打算改成"逐拍最优化"；`candidateTieBreakScore` 一个字符未改（树内 tie-break 改了会断跨代可比性）；规划器不读对手手牌/牌库/骰面（oracle-free 边界，测试钉住）。

### 10.42 `opp.estimate.*` 在静态回放中的恒假盲区（诊断面，2026-10-04 批）

**成因（结构性，不是 bug）**：`opp.estimate.*`（`opp-estimate.ts`）的值 = 对手**赛前明牌表** + **对局内揭示跟踪**——`OpponentEstimateTracker` 逐拍消费 `PlanPlayerIO.notify()` 的 mutation 流，按对手从手牌**公开**打出/装备/放置的牌**逐副本**扣减（调和弃牌 / 爆牌溢出 / 起手换牌经 `exposeMutation` 脱敏为 defId 0，天然不计；只计牌表内 defId）。这条**跟踪状态不在 state 签名里**：签名只是某个决策时刻的玩家视角 `PbViewState`。静态回放（`plan-replay.ts`）只从签名重建 `PlanFieldContext`，没有跟踪器 ⇒ `PlanFieldContext.opponentEstimate` 恒缺失 ⇒ `fields.ts` 对 `opp.estimate.*` 一律返回 `undefined` ⇒ 引用它的 `when` **恒假**（与 `opp.hand.hasCardP.*` 在 unknown-deck 臂上恒 undefined 同型，但成因不同：后者是牌表未注入，前者是**跟踪状态不可达**）。

**影响（此前是静默的）**：
- 匹配矩阵 / `perRule` / `replayWhenTrueRefs` / 逐 op 断言对这批规则一律读 `hits=0`、`shadowed=0`，而该读数与「这条规则从没匹配过」**不可分辨**；
- reflect 侧 `zeroHitBuckets` 的 `neverMatched` 桶（含义 = "when 从未为真 ⇒ 改没了 / 从未生效"）会把 estimate 规则收进去，配合提示词原文 `removed by revision or never effective` 直接引导**删规则**——这是**误杀**方向（"宁漏不误判"的反面）；
- estimate 类修订因此在回放里**不可度量**：改阈值/改闸恒 `changed 0`，与"这条规则没接上"不可分辨（`patch` 的 `hit-surface changes` 与逐 op `status` 同病）。

**诊断面（本次落地：纯增量、零求值行为变化）**：
- `ReplayCorpusDiagnostics.oppEstimateGatedRules?: string[]`（**增量可选键**；`replayChainImpl` 按**被回放计划**算好后并入 `PlanReplayResult.corpusDiagnostics` 的**浅拷贝**——`loadReplayCorpus` 不填，它只读语料、不知道计划；语料对象本身不被就地污染，同一 corpus 可被 base/next/多组共享）。口径 = 计划里 `when` 引用了 `opp.estimate.` 前缀字段的规则键（**含 `anyOf` 成员与 `value: "$<field>"` 动态引用**；含意图局部规则；opening 三节任一条目匹配 ⇒ 该层 `opening:0`，因为 `openingFieldContextOf` 同缺 estimate 快照）。拼键与 trace / 匹配矩阵**逐字节一致**（global/phase 走 `combinedChain` + `ruleKeyOf`；意图局部走 rule-key.ts 的 canonical `intent:<id>:global:<p>`）；顺序 = 层主序（single → general）→ 层内 priority 序 → 意图局部 → `opening:0`。**无引用 ⇒ 键省略**（旧产物逐字节兼容）。写入文件零新代码：沿 `patches[].corpusDiagnostics` 既有通道进 `<out>.replay-report.json`（portfolio 逐组），**schema 版本号不动**。
- 文本侧 `formatOppEstimateGatedNote(...)`（**英文**，走回放报告 / prompt 回注通道）在匹配读数**旁**落一行：明写"该字段组的跟踪状态不在签名里 ⇒ 回放一律按 undefined 求值 ⇒ 这些规则的匹配读数**不可度量**、不代表线上行为；此处零匹配**不是**死规则证据，不得据此删或收紧，须重跑对局度量"。三个渲染点**单一来源**：`formatPatchVerification`、`formatMatrixSummary`、`cli/reflect-portfolio.ts` 的 `formatPortfolioPatchVerification`。
- 逐 op 断言：目标 `ruleRef` 落在该集合里时 `PatchAssertion.note` 追加同一判读（status 只反映盲区，不反映规则行为）。

**判读纪律（reflect / 审阅侧必读）**：
1. 某规则出现在 `oppEstimateGatedRules`（或其零匹配被该诊断行点名）⇒ 它的 `hits=0` / `shadowed=0` / `no-target` / `ineffective` **一律不作数**：既不得当"死规则"删，也不得据此收紧阈值；`plan.flag.*` 那类"静态高估"注记（§10.29 / M1）与本条方向相反（这里是静态**恒假**、把匹配面压到零），两者都只能作提示、不能作判决。
2. 要判 estimate 规则的真实效果只有一条路：**重跑对局**（执行期注入了对手牌表时 estimate 是活的，`trace.oppEstimate` 与 `perRuleHits` 才是真读数）。
3. unknown-deck 臂（`context.opponent.kind === "unknown_deck"`，牌表未注入）上 estimate **在执行期同样恒 undefined** ⇒ 该臂上 estimate 规则**结构上不可能匹配**，属起草口径问题（换 known_deck/mirror 臂，或去掉该闸），**仍不是"回放判它死了"**。
4. 本诊断是"该规则在本通道不可度量"的标记，**不是**"该规则没生效"的标记；报告里 `changed 0/N` 与"不可度量"必须分开读（同 §10.29 的 opening 纪律）。

**回放侧重（路径 B：从 state log 重建跟踪器）——本次不做，前置件如下**：调研（2026-10-04）实测 `game_state_log.json` 的 `log[].e`（core `Mutation` 流、store 引用压缩）经 `deserializeGameStateLog` 解码后，`exposeMutation(trace.side, m)` 是 **(who, m) 的纯函数**（不需要额外 state），按 tracker 同判据（对手 HAND 的 `removeEntity` / `moveEntity`，defId > 0）逐拍喂入可**精确复现**执行期读数：`opp-estimate-plan-ab-20261004/batches/est/game-0001` 的 31 条 trace 条目里按 `sigHash` 对齐 21 点，重建 `revealed` 与 trace 落档的 `oppEstimate.revealed` **21/21 零失配**。所以缺的不是算法，而是三件前置件：① `sig-backfill.ts` 目前**只缓存 hash→签名**、解码出的 mutation 流用完即弃（full 模式更整个跳过 state log）⇒ 要暴露"逐 log 索引的跟踪快照"须改它的取数面，并把 full 模式也拉进 state log 读取（成本口径要重新声明）；② 必须**门控"本局是否真的注入了对手牌表"**——unknown_deck 臂上重建会**凭空造出**执行期不存在的 estimate（假可度量，比"不可度量"更坏）；③ ③号口径（只计牌表内 defId）与 `remaining` / `holdP` 的牌表来源（计划 `context.opponent` vs batch-runner 实际注入）须逐条对齐。结论：**先把盲区在诊断面显性化（本节），重建留作独立批次**；届时本节的"不可度量"标注仍须保留——state log 缺失 / lean 回填失败 / opening 非 action 点的 estimate 依旧不可达（§10.29 的覆盖边界同源）。

### 10.43 结果指标 claim 与 deferred 的含义（2026-10-09，L1-4 解决方案 2）

`mesh-claims.ts` 的 `falsifiableClaim` 词表在意图/边/结构三族之外新增**第四族 = 结果指标**：`plan.winRate`（配对 ΔWR 百分点 = plan:gate 的 `meanDiffPp`）与 `plan.avgRounds`（配对 Δ平均回合数）。语法与既有三族同族（共用比较符与数值 token，负数合法；裸 `winRate` / 无界比较词仍 `unparsable`）。

**两层求值路由**（配对跑局昂贵 ⇒ 不在 patch 合并热路径同步跑）：
1. **合并时**：过程指标 claim 维持现状（静态回放即求值，逐字节不变）；结果指标 claim 只登记 ⇒ `status="deferred"`（不落 hit/miss 假账），回注 statsNote 追加 deferred 桶（仅 deferred>0 时）+"不是结论"说明行。
2. **写入文件前回填**：读数来源二选一——reflect finalGate 的强度闸裁决（`--strength-gate on` ⇒ `resultReadingOfGate`）或事后离线 `plan:gate`/`plan:arena` 报告（`resultReadingOfPaired`，无需新 CLI）；满足判据 = 点估计对 claim 阈值（与 ablate-criteria 同口径），`pairs < ABLATE_MIN_GAMES(=20)` ⇒ 不 settle。**陈旧性闸**：读数只在其所测 planId == 写入文件的树 planId 时采用。

产物 = `<out>.replay-report.json` 顶层**增量可选键** `resultClaims?: {reading, claims[]}`（无结果指标 claim ⇒ 键省略，旧产物逐字节不变；`patches[].meshClaims` 保持合并时读数，两层可对账）。~~已知边界：`plan.avgRounds` 内接路径恒 deferred~~ ⇒ **2026-10-10 已通**：`PlanGateReport` 增增量可选键 `rounds={n,baseAvg,revisedAvg,diffAvg,method}`（`diffAvg` = 逐种子回合差再平均，与 meanDiffPp 同分母；n=0 全 null 不编造 0），内接路径经 strength-gate 的 `avgRounds` 透传、离线路径经 `resultReadingOfPaired`，两端均可 settle（旧报告无 rounds 键 ⇒ 仍 deferred）；`plan:arena` 不接（其配对含义不是「修订臂 − 对照臂」）。portfolio 闸 2026-10-10 已接（见 §10.19 末），portfolio 臂 reading 随之可用。`prompts/harness-patch-reflect.md` 的 claim 纪律句已同步补该例外（同批结束时重钉 PATCH 四值 + SCRIPT_ON patch 四值）。

### 10.44 `--evidence oracle-lite` 臂（2026-10-09，L1-4 解决方案 3）

reflect 的第三证据臂：**只读聚合、逐点明细代码路径物理不打开**。三模式断言单一判据 = `checkEvidenceHygiene(runDir, mode)`（`cli/evidence-extract.ts`）：

| mode | 聚合产物 `plan_eval_summary*` | 逐点明细 `plan_eval*` | 逐点面渲染 | 提示词家族 |
|---|---|---|---|---|
| oracle（默认） | 读 | 读 | 逐点 oracle 列 + blunder 段 | oracle |
| **oracle-lite** | **允许（唯一 oracle 通道）** | 存在但一律不读（审计一行，不 fail-fast） | ≡ engine-only（逐字节） | oracle 家族 |
| engine-only | 拒（leak） | 拒 | engine-only 原样 | engine-only 原样 |

- **可读面两类**：① `plan_eval_summary<.suffix>[.side1].json`（无 visitGap 分布 ⇒ 段内显式 `n/a`）；② 离线旁档 `plan_eval_summary.oracle-lite[.side1].json`（`OracleLiteAggregateV1`，含 visitGap 分位，由 `plan:oracle-lite-aggregate` 生成；`--eval-suffix` 不匹配 ⇒ 不采用且不静默，段内审计行 + `sidecarSkipped`）。
- 注入点 = 首轮 user 消息 `# Oracle aggregate readout` 段（`# Battle stats` 之后；非 oracle-lite 臂恒空串）；下游 `modules.ts`/`plan-replay.ts` 经 `downstreamPointwiseMode(oracle-lite)=engine-only` 翻译 ⇒ 零改动零泄漏面。
- 不选"逐点存在即拒"的理由：`plan:eval` 必然写逐点明细，存在性断言会让该臂在任何真实证据目录起不来；代码不可达由注入读取器机检（强于存在性代理）。~~portfolio 逐层分节未接~~ ⇒ **2026-10-10 已接**：portfolio 臂按逐组分节 + 每组 perRule 按 rule-key 层前缀换轴归组（`layer <层键>` 行，路由匹配层带 `(routed in this run)`，无前缀键单列 `layer n/a`），零新数字；单树臂逐字节不变。

### 10.45 threat 多步上界与手牌后验腿（2026-10-09，L1-8）

- `opp.threat.maxDamageWithinActions.<N>`（N∈1..3，域外 N 按未知字段拒收）：对手 N 个动作内（N−1 次换人 @1 骰 + 1 技能）对主目标的**伤害上界**。`N=1`≡`maxDamage`、`N=2`≡`maxDamageAfterSwitch`（同函数委托，逐位相等）；`N=3` 是新增信息量（两次换人后出战角色自身爆发也入界）。上界口径与残余下偏同既有字段。
- `opp.threat.lethalPPost` / `burstPPost`（0–1）：静态支付概率 ⊕ L1-2 手牌后验（`opp-estimate.ts` 快照）。**支付腿** = 概率或 `pay+(1−pay)·response.diceFix`（只上调 ⇒ `Post ≥ 静态` 恒成立；不用乘法以免推向"不得当硬否证"的危险区）；**伤害腿**（仅 lethalPPost）= 静态不达标但「伤害+实例数×手牌增伤上界」可达标的技能按 `P(握有增伤牌)` 加权（候选面 = 后验 remainingCopies ∩ 卡面 bonusDamage，并集取 `1−Π(1−pᵢ)` 上界）。**硬闸（能量/总骰数）不解除**；**后验不可得 ⇒ 逐位等于静态值**；旧 9 字段逐字节不变。
- trace 增量可选键 `threat.maxDamageWithinActions2/3`、`lethalPPost`、`burstPPost`（后验快照存在才落 Post 键）；静态回放无 tracker ⇒ Post 字段 = 静态值（与 §10.42 同族盲区）。**已知阻塞**：`field_reference` 模块默认交付被 `MAX_MODULE_CHARS=4000` 截断，threat/estimate 两节在默认 harness 路径不可达（修复路径 = modules.ts 按 kind 例外 或 plan-schema-spec.md 加指针行，待 operator 裁定）。

### 10.46 2026-10-09 批次读数面增量汇总（L1-7 / L1-9 / L1-10 / L1-6）

- **tempo/info 单列（L1-7）**：`plan:noop-stats` 报表增增量键 `tempoInfoActions/tempoInfoCovered/tempoInfoShare/perTempoInfo` + 末节 `## tempo/info 类`；elementalTuning/switchActive 经同一三项式皆否判 `tempo-info`（**单列、不进零收益率分子分母**），useSkill 旧口径逐字节不变。
- **budget 配额（L1-9）**：计划顶层增量可选键 `budget.perTurn[]`（`when` 与规则同求值器、首条匹配、`diceMax` 正整数）；执行期硬闸滤除净支出>0 候选（declareEnd/调和/零费幸存、空池不滤护栏）；trace 增量键 `budget:{spent,max,entry,hit,filtered}`（未声明/未匹配 ⇒ 键省略）。`self.diceSpentThisTurn`（SEQUENCE 字段，off 拒收）= **实际支付净支出**（引擎 splice 扣减面；**调和记 0**——引擎先扣后补，且避免"靠调和凑爆发"被自己的配额掐断）。**已知限制** ⇒ **已补（2026-10-10，L1-9 结束批）**：trace 的 action 决策点增两个增量可选键——`chosen.diceSpent`（= 该拍净支出，口径同 `netDiceSpendOf`；恒落键、含 0，**未声明 budget 的计划同样落键**——它是 `chosen` 的通用读数）与 `chosen.diceSpentReset`（仅"本拍求值前计数非 0 且已被回合切换清零"落 `true`）；`plan-replay` 的逐点计数快照据此重建 `self.diceSpentThisTurn`（`round:turn` 键变化归零 + 显式归零键）⇒ 回放按**真值**求值（此前恒 0 下界 ⇒ 引用它的规则与 budget 配额的回放匹配矩阵可能与执行期分叉）。**为什么需要第二个键（实测）**：执行期复位键 `${roundNumber}:${currentTurn}` 会被**对手行动窗口**翻走再翻回，若这一翻没落在本侧决策点上，trace 前后两点键逐字相同而执行期已清零 ⇒ 只按键变化归零的重建会把两个窗口的花费错误累加（方向 = **上界**）。同 3 局（seed 10000-10002）对照执行期 `budget.spent` 真值：**trace 条目级**（82 个 action 点，不计语料未覆盖的点）按键变化归零 = 51/82（62.2%，31 点全部偏大）/ 加 `diceSpentReset` = **82/82（100%）**；**语料级**（79 点，3 点因 lean 回填未匹配被剔出）改前 = 39/79（49.4%，全部偏小 = 读 0）/ 只加 `diceSpent` = 53/79（67.1%，24 偏大 + 2 偏小）/ 两键齐备 = **77/79（97.5%，0 偏大）**（余下 2 点 = 语料未覆盖处的断口）。降级面只剩：旧语料（无 `diceSpent`）⇒ 读 0（下界）；只有 `diceSpent` 没有 reset 键的语料 ⇒ 按键变化归零（上界，已写入文件的产物不存在此形态）；**语料未覆盖**（lean 回填未匹配的 action 点被剔出语料 ⇒ 累计链断口，实测 3 局 79 点里 2 点、紧邻被剔出的 `game-0003:seq9`；该未覆盖面已由 `corpusDiagnostics` 显性化，方向 = 下界）；`chosen` 为 null 的兜底/`no_valid_action` 拍读不到该拍支出与归零点；opening 三节不注入快照 ⇒ 读 0（与 F6 同列，方向不变）。真机验证产物 = `packages/gi-agent/output/l1-9-replay-dicespent-20261010/`（3 局新批 + 探针脚本 + REPORT.md）。
- **整局计数（L1-10，F6 族）**：`self.cardPlayedThisGame.<defId>` / `self.tuningsThisGame` / `opp.cardPlayedThisGame.<defId>`（后者只数**可见**打出/公开区弃置——`trace.ts:isOppRevealedPlay` 单一判据；tuning/overflow/drawn 不计）。turn 切换**不清零**；回放经 `ReplayPoint.chosenAction`/`oppRevealedCardDefIds`（内存增量键）累计求值，与执行期同事件序一致有专门用例钉住；极端拥挤段（同段 >12 折叠键）回放可能低于执行期（方向 = 下界）。
- **调和可达性（L1-6，与 F3 同族、回放无降级）**：`self.canAfford.<skill_def_id>.withinTunings.<K>`（boolean，K∈0..16 含 0；∃k≤min(K,手牌数) 使调和 k 次后 `chooseDice` 精确支付且 ENERGY 满足）与 `dice.canReach.<element>Omni.withinTunings.<K>`（number，≤K 次调和可达的元素+万能最大枚数）。求值只需 state+gameData ⇒ 静态回放按真值求值（非"未设置"下界）。已知边界：canAfford 不含换人费、不判归属角色存活。
- 以上新 schema 键/字段全部**增量可选 + 默认不改旧产物字节**（归档三份 planId 复核一致）；sha 重钉逐批注记在 `cli/plan-prompts.test.ts`（L1-3/5 基座批 → L1-10/L1-6/L1-9 序列 on 通道批 → L1-4② reflect 模板批）。

## Alternatives considered

原文未记录独立的备选清单。少数条目在正文内写了不采纳的形态：§10.28 记录解析器**仍拒**比较词（more/increase/turns positive/stays）与 rule 级目标形式，只收摘要口径同义词（理由 = 无数值界或无求值对象，收了等于伪造可核验性）；§10.33 记录 `reason-immediacy` 只做窄口径 advisory、绝不阻断写入文件。这些表述逐字保留在 `## Decision` 内。

## Consequences

- 本批新增的读数键（如 `finalOpeningReplay`、`tempoInfo*`、patch 的 `spend`、`linkage` 等）与各自的「增量可选键 / 默认不改旧产物字节」纪律，以逐字原文为准；`oracle-free-harness-metrics.md` §10 摘要表是指回本文件的入口。
- 多处口径断点（§10.29/§10.30 的视角修复、§10.32/§10.34/§10.36 的 markers 渲染批、§10.37 与 §10.37b 的记账口径勘误）使跨批读数不可直接比较；各条已注明原因。
- 跨批信息以原文为准，本文件不重复、不改写各条结论。
