# Agent Note: 反事实推断方案：LLM 自主反事实推断 + 反事实推断能力评测

Status: proposed —— 提案（待评审/挂起/未实施）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态：提案（未实施）** · 日期：2026-09-19 · 依据：`packages/gi-agent/docs/oracle-free-harness-metrics.md`（现行口径文档）+ `src/runtime/plan-oneshot/` 与 `src/evaluation/plan-eval/eval-game.ts`、`src/runtime/adapters/sim-adapter.ts` 源码核查 · 本文只做设计，不改任何现有代码与产物 schema。
>
> 关联的未覆盖项：口径文档 §11「`game_state_log.e` 的消费方未落地」、§8「thenMiss 类修订在断言里恒 ineffective/no-target」、§5.7d 设计动机「r8 参照读数 39/54 op 断言 no-target——模型的可证伪断言大多落不到可观测量上」。

---

## 0. 问题陈述

现行 oracle-free 管线里，"反事实"全部由**机械层**完成，模型只是被动消费结论：

| 已有机械反事实设施 | 它做什么 | 模型在其中的角色 |
|---|---|---|
| `plan-replay.ts` 静态回放（口径文档 §8） | 对历史决策点重放修订后规则链，出逐 op 反事实断言 | 只读 diff 文本，且**断言不阻断** |
| `ablate-criteria.ts` 同种子反事实判据（§9） | base/arm 同 seed 配对比较被修订规则匹配数 | 无（纯机械裁决） |
| `plan:gate` 配对胜率闸（§10.19） | 逐种子差分 bootstrap CI | 无 |
| `threat.ts` 威胁上界（§3.4） | "对手若行动，最大伤害是多少" | 只读读数 |
| `mesh-claims.ts` `falsifiableClaim` | 模型写可证伪断言，机械求值 | **唯一**让模型主动立论的通道，但断言对象是 mesh 静态/trace 读数，不是**世界推演**；r8 实测 39/54 no-target |

由此产生两个未被回答的问题：

1. **能力问题**：LLM 到底会不会做反事实推断？"给我这个局面，如果当时选 B 而不是 A，会发生什么？"——管线从未测过，也没有任何基准。
2. **自主性问题**：模型从未被要求自己提出反事实假设；reflect 的全部证据（fallback 聚类 / thenMiss 三分 / mesh 读数 / 卡面校核）都是机械层**先算好再喂**的。模型的因果信念（"这条规则改了对局面有什么用"）从未被检验，而它正是 patch op 质量的隐性前提。

本方案分两条线：**A 线 = 反事实探针基准（测能力）**，**B 线 = reflect 环路内的自主反事实推断（练能力 + 用能力）**。两条线共享同一套机械地基——本文 §2。

---

## 1. 关键使能事实（源码已核查）

1. **任意决策点的完整 `GameState` 可重建**：`eval-game.ts` 的 `loadAlignedGameInput(gameDir)` 读 `plan_trace.json` + `game_state_log.json`，按 `planStateSignature(exposeState(side, state))` 对齐，产出 `pairs: { entry, state, stateLogIndex }[]`——每个 action 决策点都带一份**完整引擎状态**（ISMCTS/NN oracle 回算现在就是这么取状态的）。lean trace 经 `sig-backfill.ts` 反查后含义相同。
2. **从任意状态分叉推演已有现成的最小调用单位**：`new Game(state)`（core `Game` 构造函数直接吃 `GameState`）+ `SimAdapter.step(state, actionIndex, actions)`——走一步替代动作并收集全部 mutation。MCTS/ISMCTS 全线都建在这上面。action 阶段骰子已落定，**给定状态下走一步替代动作是确定性的**（不需要新 seed 口径）。
3. **delta 度量已有定案口径**：`noop-cast.ts` 的 `totalHp` / `boardDelta` / `energyDelta`（含 999 换人哨兵、三项式"有效果"判据）是 2026-09-17 对账后的现行口径——反事实 ground truth 的特征提取应**直接复用**，避免再制造第四代口径（§10.16 的三代污染史是前车之鉴）。
4. **oracle-free 卫生有现成模板**：`findOracleArtifacts` fail-fast、`--evidence engine-only` 门控、prompt 全文写入文件供泄漏机检——新设施照搬。
5. **写入文件/计数/趋势通道有现成槽位**：HarnessStats counters、replay-report `patches[].*`、trend 增列（含 legacy 缺字段标注纪律）都有成例（cardFace→repetition→sequence→mesh 的增列史）。

## 2. 共享机械地基：`cf-simulate`（纯函数层，零 LLM）

新增一个纯函数模块（建议 `src/runtime/plan-oneshot/cf-simulate.ts`，与 `noop-cast.ts` 同形态：纯函数 + 独立 IO 层）：

```
输入：aligned pair { entry, state, side } + 干预 intervention
干预形态：
  do(action = <合法动作 i>)          —— 该决策点改选第 i 个合法动作
  do(ruleRef 的 when 扰动)           —— 规则级（走 plan-replay，不经引擎）
输出：CfOutcome {
  feasible: boolean                  —— 干预动作在该状态下是否 validity==VALID
  mutations: ExposedMutation[]       —— SimAdapter.step 收集的引擎 mutation 流
  deltas: {                          —— 复用 noop-cast.ts 的口径
    oppHpDelta, selfHpDelta, energyDelta, boardDelta,
    killsActive: boolean,            —— 对方出战角色是否被击倒（mutation 流可判）
    summonsCreated: number, auraApplied: element | null
  }
  postState: GameState               —— 供 threat 重算/多步扩展
}
```

- **可行性判定先行**：干预动作不在该决策点 `validity === VALID` 候选里 ⇒ `feasible: false`，不模拟。这本身就是一类考点（§3 题型 Q5）。
- **单步 vs 窗口**：默认单步（= 本动作结算完成）。`--window N`（对齐 §10.16 的 1|3 口径）为扩展；已有实测结论"窗口 1 vs 3 无差"表明单步口径足够稳。
- **确定性**：同 (state, actionIndex, 代码版本) ⇒ 同 mutation 流，逐字节可复跑；全程零 LLM、零 oracle（不读任何 `plan_eval*.json`）。
- **版本钉扎**：数据版本取 state log 的 `gv`（`loadAlignedGameInput` 已是这个口径），不回漂。

---

## 3. A 线：反事实探针基准（测能力）——`plan:cf-probe`

### 3.1 任务生成（机械，零 LLM）

从既有 `plan:batch` run 目录采样 aligned pairs（§1.1），对每个决策点枚举合法动作，机械生成探针题。**采样纪律**：

- 分层抽样保证覆盖：每局均匀抽 + fallback/thenMiss/threat-lethal 决策点**全量保留**（沿用 `FullDigestResult` 的"异常行永不省略"口径）；
- 干预动作选取：每点取 ≤3 个替代动作（含至少 1 个"近义"动作：同角色不同技能 / 同费用不同卡），另合成 1 个**不可行干预**（费用不足 / 非当前角色技能 / 不在手）作 Q5 题；
- **答案分布配平**：控制 "no-difference"（B 与 A 的 delta 完全相同）占比 ≤25%，防止"全答没区别"的退化策略拿高分；
- 每题带 `blind` 变体：只给局面 digest（§5.3 的信息口径：骰色面构成、充能、实体列表，**不给** trace/规则/匹配信息）——把"局面因果推理"与"背计划/读证据"分离。

### 3.2 题型阶梯（难度递增，各自独立评分）

| 题 | 问法 | 答案形态 | 机械判分 | 考什么 |
|---|---|---|---|---|
| **Q1 即时效应** | "若此点改选 B（而非实际的 A），立即效果是什么？" | 结构化 JSON：`{oppHpDelta, selfHpDelta, energyDelta, killsActive, summonsCreated, ...}` + `confidence ∈ [0,1]` | 与 `CfOutcome.deltas` 逐项比对；数值按桶判等（见 §3.3） | 对卡面/技能数值与引擎结算的精确因果模型 |
| **Q2 相对比较** | "B 和 C 哪个对对手总伤害更高？" | 选项 + confidence | 方向对/错 | 粗粒度排序（对绝对数值误差不敏感，功率更高） |
| **Q3 威胁延续** | "打完 B 之后，对手下回合能否斩杀我方出战？" | yes/no + confidence | `threat.ts` 在 postState 上重算（**上界口径**，题目文案须写明是 upper bound，与 §3.4 降级口径一致） | 一步推演 + 对手视角反事实 |
| **Q4 规则级反事实** | "若把规则 R 的 when 改成 W'，历史决策点里哪些的行为会改变？" | ruleRef + 决策点 seq 列表 | `plan-replay.ts` 静态回放重算匹配矩阵 diff（现有设施，不求值 then——题目只问匹配面） | 计划结构层面的因果理解 |
| **Q5 可行性识别** | "此点能否执行 X（费用不足/角色不对/卡不在手）？" | yes/no + 一句话理由 | `feasible` 布尔 | 对引擎 validity 过滤的 mental model |

Q1–Q3/Q5 走引擎分叉（§2），Q4 走静态回放；两类答案都由机械层产出，**LLM 只答题、不参与出题与判分**。

### 3.3 判分与指标

- **逐字段精确率**（Q1 每个 delta 字段分开报）：数值字段用**桶判等**而非全等——桶界 = `{0, 1, 2, 3, 4, 5, 6, ≥7}`（对齐伤害量级分布；附录记录桶界为常量，改动须重钉参照值）。布尔/枚举字段全等。
- **合成指标**：
  - `CFR-Q1` = 逐字段加权正确率（权重 = 该字段在对局中的判别力，预注册后冻结）；
  - `direction accuracy`（Q2）；
  - `threat accuracy`（Q3）；
  - **校准**：confidence 与正确率的 ECE / Brier（逐题型）——反事实能力含"知道自己不知道"，乱答高置信应被扣分；
  - **一致性惩罚**：同一决策点的 Q1 与 Q2 答案自相矛盾（Q1 说 B 伤害更高、Q2 选 C）记 `inconsistency`，单列；
  - **自洽 null**：不可行干预上模型答出具体数值 ⇒ `hallucinatedFeasibility` 单列计数。
- **对照参照实现（必须有，否则读数不可解读）**：
  - `noop baseline`：恒答 "no difference / 不可行 / 不斩杀"；
  - `echo baseline`：把实际动作 A 的已知 delta 抄给 B；
  - 模型读数只有显著超过两条参照实现才可解读为"有反事实推断能力"（与 §10.18 镜像 null 的精神一致：null 只证零偏置，能力结论要跨参照实现差）。
- **分辨力设计**：题型内样本量按 §10.18 的 MDE 口径预算（Q2/Q3/Q5 是二项读数，可直接套 `resolvabilityOf` 的设计式；Q1 逐字段同）。**先跑一轮小样本（每题型 ~100 题）测参照实现分离度，再定正式样本量**——避免 §10.17 markers A/B"欠功率"的重演。

### 3.4 oracle-free 与卫生

- 探针生成器**只读** run 目录的 `plan_trace.json` / `game_state_log.json` / `plan.sideN.json`；启动时跑 `findOracleArtifacts` 同款扫描，发现 `plan_eval*.json` ⇒ 该 run 目录剔除并记录（不 fail-fast 整个批——剔除制更符合"扫描器"定位，名单进报告 `guards`）。
- 题目文件与答案文件**分离写入文件**（`probe-questions.json` / `probe-answers.json`，后者哈希进前者），答题侧 prompt 落 `<out>.prompt.txt` 供机检（沿用 S-M1 的泄漏机检通道）。
- 产物：`cf-probe-report.json` + `report.md`，**只写 `--out`**（与 plan:pattern-stats / plan:noop-stats 同授权边界）。

---

## 4. B 线：reflect 环路内的自主反事实推断（练 + 用）

### 4.1 反事实断言 op（模型的主动通道）

在 patch 协议的 `falsifiableClaim` 旁新增**可选**字段（旧产物零字节影响，纯增量可选键）：

```
counterfactualClaim: {
  at: <ruleRef | "seq:<n>">
  intervention: { action: {...} } 或 { when: <条件改动> }
  prediction: { <同 Q1 的结构化 delta 字段> } 或 { hitChange: "gain|loss|none" }
  rationale: string
}
```

- **求值**（`--patch` 合并路径，与 mesh-claims 在同一处设置）：action 干预 → §2 引擎分叉；when 干预 → plan-replay 静态回放。结果 `hit / miss / no-target / unparsable` **四态桶沿用 mesh-claims 口径**（`unparsable` 必须单独成桶——r8 的教训：39/54 no-target 里混着"断言根本没落在可观测量上"的失效模式）。
- **回注**：逐条结果进 patch 合并的 `statsNote`（与 `mesh claims (...): H hit / M miss ...` 同行风格），下一轮模型**看到自己的反事实预测被引擎裁决的结果**——这是"自主反事实推断"的训练信号闭环。
- **计数**（HarnessStats 增量键，趋势列同口径增列 + legacy 标注纪律照 §11 成例）：`counters.cfClaims / cfHit / cfMiss / cfNoTarget / cfUnparsable`；replay-report 增 `patches[].cfClaims`（增量可选键，旧产物无之、读取按 n/a）。
- **纪律**：断言仍**不阻断**（与 §8 一致）；但与现有过程读数分开列读——cf 匹配率是**模型能力读数**，不是"修订更强"的证据，强度裁决仍走 §10.19 配对胜率闸。

### 4.2 `cf_simulate` harness 模块（自主查询通道）

harness 的 `request_modules` 增一个模块（占模块预算，与 decision_detail / plan_simulate 同族）：

- **请求**：`{ seq: <决策点>, action: <候选动作描述> }`；
- **响应**：§2 的 `CfOutcome` 渲染行（mutation 摘要 + delta 表 + feasible）；
- 模型由此可以**主动做"假设-检验"循环**：起草规则前预演、写 patch 前验证预期效应——把"自主反事实推断"从纸面断言变成可钻取的工具；
- 防滥用：单轮模块预算沿用 `--per-turn-modules`；`moduleRequests.perKind` 已有机读计数，`cf_simulate` 调用频次本身成为"自主性"读数（与 `authorAttemptedMesh` 同思路）。

### 4.3 A/B 与提示词纪律

- 全部新提示词文案（claim 格式说明 / 模块说明 / statsNote 回注文案）挂**独立旗标** `--counterfactual on|off`，**默认 off = 提示词逐字节不变**，on/off 字节参照值进 `plan-prompts.test.ts`（沿用 §5.8 的参照值 + parity 恒等式做法；§5.10 的教训——拆条款前的旧 sha 不可复现——要求参照值**首次落地即钉死**，不后补）。
- 能力 A/B：reflect `--counterfactual on|off` 两臂，同 deck 同 seedBase 各跑 ≥2 代，采纳闸走 `plan:gate`（n≥176 分辨 15–20pp ΔWR 的预算前提照 §10.19）；**过程读数（cf 匹配率、op 采纳率）与强度读数分列**，不互相替代（§8 判读纪律）。

---

## 5. 与现有口径的衔接清单（实施时逐条核对）

1. **delta 口径**：一律复用 `noop-cast.ts`（三项式、999 哨兵、totalHp 防御性截断）——新写第四个口径即重蹈 §10.16。
2. **视角口径**：join 视角逐局取 trace 头部 `side`（§10.16 join 口径），探针生成器不得固定 side=0。
3. **lean trace**：`loadAlignedGameInput` 已内含 `sig-backfill`；opening 类条目回填缺失属预期（§3.2 口径文档），探针只取 action 条目，与 eval 对齐口径一致。
4. **then 映射盲区**：Q4 只问匹配面（when），不问 then——静态回放不求值 then 的既有局限（§8）不扩散到新设施；then 类反事实一律走引擎分叉（Q1–Q3）。
5. **preview/availability 含义**：出题时的"合法动作"以引擎 `validity === VALID` 候选为准，不自己重实现过滤逻辑（§3.2 表的设计动机：候选可用性判定唯一权威是引擎）。
6. **threat 上界口径**：Q3 答案 = 上界/概率口径（§3.4），题目文案与判分都按上界判；打包降级（伤害表空）时该题型整组标记 `unavailable` 而不是判错。
7. **确定性声明**：同 seedBase + 同代码 ⇒ 探针集与答案逐字节相同；跨代码版本重跑须先核对锚点读数（沿用 §10.13①"重跑前先逐键核对"的纪律）。

## 6. 分阶段落地

| 阶段 | 内容 | 产出 | 依赖 |
|---|---|---|---|
| **P0** | `cf-simulate` 纯函数 + `plan:cf-probe` 生成器 + 判分器（§2、§3）；对现有 run 目录出**参照读数报告**（每题型小样本，含 noop/echo 参照实现与分离度） | `cf-probe-report.json/md`；LLM 反事实能力参照读数表 | 无 prompt 改动，零风险；顺带关闭 §11「`game_state_log.e` 消费方未落地」的一部分 |
| **P1** | `counterfactualClaim` 字段 + 合并路径求值 + HarnessStats 计数 + trend 增列（`--counterfactual` 默认 off） | replay-report 增键；首轮 A/B（on/off 各 2 代） | P0 的 `cf-simulate` |
| **P2** | `cf_simulate` harness 模块（占预算） | moduleRequests 读数；自主性读数 | P1 |
| **P3** | 文档同步：口径文档新增「反事实读数」章节（A 线指标定义 + B 线计数口径 + 已知偏差条目），本文件相应段落改指过去 | 口径文档增节 | P1/P2 稳定后 |

**明确不做（v1 边界）**：多步 rollout 反事实（>1 个动作的连锁推演——非确定性/对手策略耦合，须等 NN 或固定对手策略口径定案）；Q4 的 then 级反事实（静态回放结构性盲区，§8）；把 cf 匹配率接进 `plan:gate` 裁决（能力读数不是强度读数，§8 纪律）。

## 7. 风险与对策

| 风险 | 对策 |
|---|---|
| Q1 桶判等被刷分（模型学会"全答桶中位数"） | 答案分布配平 + echo/noop 参照实现 + 校准分；报告强制参照读数列 |
| 探针泄漏（run 目录里有 oracle 产物被当证据） | §3.4 剔除制 + prompt 写入文件机检 |
| 模型把 claim 写成不可判定形态（r8 的 39/54 no-target 重演） | `unparsable`/`no-target` 单列计数 + 回注文案给可写形态示例；**不**把 no-target 压成 hit |
| 引擎分叉成本（每题一次 `SimAdapter.step`） | 单步、无搜索，实测成本与 noop-stats 同量级；批量跑用 concurrency |
| 参照值的提示词漂移导致 A/B 不可比 | 首次落地即钉 sha 参照值 + parity 恒等式（§4.3） |

---

## 8. 由审计推动的修订（facility-ab-20260918 复盘，2026-09-19）

> 依据：对 `output/facility-ab-20260918`（4 卡组 × 4 代）的双路只读审计——决策树审计（`output/_audit-tmp/AUDIT-REPORT.md`）与静态工具审计（10 个确认 bug，1354 既有测试全绿、无一覆盖）。本节把原方案按审计结论修正。

### 8.1 失效链（为什么 r0 即坏、四代修不好）

1. **r0 过闸**：author 路径 `lintPlan` 不传 ctx ⇒ 第④类卡面校核整类不跑，author prompt 无任何机械注入段；validate 存在性检查有洞（见 8.3 F7/F8）⇒ r0 的 4/3/2/1 条费用闸 finding 当时从未报出。
2. **证据劣化**：reflect 的证据 = 弱树互啄的对局统计——树越坏，thenMiss/fallback 信号越被噪声淹没（constraint-miss 36 次分组读数几乎全 `{}`），且"错配但可执行"被 hit 计为成功。
3. **可辩护性漏洞**：card-face findings 自标 `(heuristic)` + informational 定级 ⇒ 模型逐代**改 reason 不改规则**（d0 四条闸重报 12 行、闸值字节不变）。
4. **结构性盲区**：恒真闸 / then 过宽 / switchActive 费用少算 / 后台充能闸 / latch 只写不复位——五类全批零机械信号。
5. **裁判器自身不准**（工具审计 F1/F2，见 8.3）：模型看到的静态回放矩阵与真实执行链不一致 ⇒ 按幻影改规则。四代 111 个 rule-key 中 77.5% 字节冻结，修订 churn 在被机械点名的少数规则上。

### 8.2 方案修正：探针分层与状态双通道

原 §2 的 `cf-simulate` 拆为三级探针（成本递增、配额递减）：

- **L1 决策探针**：状态 S + 当前工作树 → 跑**真实 `PlanPlayerIO` 决策链**（不走 plan-replay，见 8.3），返回匹配到的规则 / 候选集 / 计划实际会选的动作。零引擎步进。**抓：then 过宽（B 类）——模型必须先写 prediction（"此局面应选夜兰战技"），L1 返回实际选中（宵宫 #13052）⇒ 引擎事实证伪，hit 计数无法掩盖；恒真闸（A 类）——N 个采样点恒 first-match 的机械判据。**
- **L2 效果探针**：L1 + `SimAdapter.step` 执行选中动作，按 `noop-cast.ts` 口径测 deltas。**抓：switchActive 骰预算（C 类，换人后实测余骰）、latch 复位（E 类，双决策点序列探针）、费用闸（F 类，闸值恰满足/差 1 两态实测——把"(heuristic) 可疑"变成不可辩护的引擎事实，直接封死 reason 辩护通道）。**
- **L3 短程对弈探针**：从 S 分叉，本侧工作树 vs **固定 BaselinePolicy 对手**打 k 步/至终局。这是字面意义的"额外采样"：**测量基准不随树的强度退化**（对手不是隔壁那棵坏树），直接回答"菜鸡互啄"的证据劣化问题。成本最高，单独配额。

状态来源双通道：

- **回溯通道**：selector（ruleRef / phase / threat / fallback）从 run 目录经 `loadAlignedGameInput` 采样历史决策点。
- **合成通道**：模型提交 JSON 状态规格 → 机械建态（行为对齐 `@gi-tcg/test` 的 JSX DSL，规格走闭集校验 + defId 存在性检查，与修好后的 validate 同源）。**r0 即坏的关键解法：坏树永远打不到的局面，模型自己构造出来探。**

集成点修正：

- **author 预飞检（硬闸，针对 r0 即坏）**：final 前模型必须为关键规则族（opening 点火 / 斩杀数学 / 充能坡道 / 轮换费用）各交 ≥1 探针，机械执行，失败 = **repairable issue 进重试循环**（不是 advisory——探针失败是引擎事实，与 heuristic finding 的"可辩护"性质不同，这是封死 §8.1-3 的制度设计）。
- **reflect**：patch op 附探针请求，结果回注 statsNote；`counterfactualClaim` 的裁决直接读探针结果。
- **承诺-揭示**：prediction 随请求提交、结果由机械层事后计算并落 `<out>.cf-probes.jsonl`；counters 增 `cfProbes / cfHit / cfMiss / cfInfeasible`。

### 8.3 前置修复清单（探针裁决器的可信度地基）

工具审计确认的 bug 中，以下与探针裁决直接相关，**必须先修**：

| 编号 | 严重度 | 内容 | 不修的后果 |
|---|---|---|---|
| F1 | 高 | `plan-replay.ts` 逐 op 断言的目标点集用静态回放归因而非 eval/trace 归因（`ReplayPoint.traceRule` 是死字段）⇒ 修 thenMiss 型规则得 no-target，删无效规则得假 `fixed` | reflect 的逐 op 反事实断言方向性错误，会"验收"错修订 |
| F2 | 高 | `plan-replay.ts` 回放链纳入全部 phase 规则（执行期按 activePhase 过滤）⇒ 匹配矩阵把不进链的 phase 规则报为匹配、把活规则报 0/遮蔽 | 模型按幻影遮蔽改/删错规则；L1 探针因此必须跑真实决策链而非 plan-replay |
| F7 | 高 | validate 的 when 侧 defId 存在性有洞（`hand.hasCard.X` / `countWithTag` / `hasStatus` / `summons.has` / `var.*` 等一律不查，`999999` 也 ok=true） | 坏树过闸的直接通道之一；合成状态规格的闭集校验同须以此为基 |
| F8 | 中 | validate 不校核 `then.card_tag` / `require_tag` / `prefer_reaction`（幻觉 tag 静默过闸且 thenMiss 归良性桶） | 同上 |
| F3 | 中 | fields-lint ①② 按数组序配对、执行期按 priority 排序 ⇒ 遮蔽方向可完全反（归档语料 16.5% 计划数组非升序） | 回注文案误导修订方向 |
| F4 | 中 | fields-lint ① 看不到跨 scope（global↔phase）遮蔽 | 恒真全局闸吃掉的 phase 规则零提示 |
| F5/F6 | 中 | 第 4 类不校核 playCard 的 damage_min、不校核 `self/opponent.active.hp` | 两小类死规则全通道不可见（探针可覆盖，lint 是零成本第一道） |
| F9/F10 | 低 | `fields.ts` 的 element 用百位推导（6605 Skirk01 与引擎 tag 推导不一致）；引号布尔潜伏分叉 | 边缘但静默错值 |

另需一并修的审计发现（树审计侧）：author 路径 lint 补 ctx（第④类进 author 回注）；`pattern-stats` 的 skeleton 槽位扩展到中段角色 id 与元素名（否则克隆家族漏检、P7 零输出）；新增 lint 判据——恒真闸（A 类）与 latch 无 false 写入（E 类）。

### 8.4 修订后落地顺序

- **P0'（新增，阻塞项）**：修 F1/F2/F7/F8 + author lint ctx + 恒真闸/latch 两条 lint。每条配单测（现状：10 个 bug 全部无测试覆盖）。
- **P1**：L1/L2 探针纯函数 + author 预飞检硬闸。
- **P2**：reflect `cf_probe` 命令 + claim 裁决回注 + counters/trend。
- **P3**：A 线能力基准（§3，题型与判分不变，Q4 走修好后的 plan-replay）。
- **P4**：L3 短程对弈探针；口径文档增节。

判读纪律不变：探针通过率是**质量读数**（树的健康度），强度裁决仍走 `plan:gate` 配对胜率口径。
