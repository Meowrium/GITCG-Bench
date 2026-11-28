# Agent Note: 离线决策树自进化：正式实验方案（2026-09-10）

Status: proposed —— 提案（待评审/挂起/未实施）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> 状态：**基座全部验证完毕，可开跑**。本文是正式实验的唯一入口文档——研究问题、臂设计、
> 对局与种子规程、指标与统计口径、逐代操作手册、校准护栏、产物布局、记录模板。
> 历史依据只给指针不复述：[交接与验证全录](../../archived/testing/2026-09-09-tournament-remaining-tests.md)（§0-§8 + 附录 A-1~12）。

## 1. 已验证基座（不要重复验证）

| 域 | 结论 | 依据 |
|---|---|---|
| 锦标赛八子命令 | author / evolve / battle / pipeline / export / analyze / status 真实数据全通；**archive** 逻辑全验（副本 5/5 验收）但真实产物上因 evidence symlink 锁 no-op（A-5，本实验不用冷归档） | 交接 §0/§5.1 |
| 多代演进 | r0→r1→r2 三代跑满（360 局 0 失败）；两代链批均有正收益（但点估计受种子放大，见 §4 规程） | 交接 §6 |
| 策略锚点（--anchor） | **已证伪并关闭**：WP5 四模型复验与 round19 同向——coverage 一致更低、fallback 一致更高、ctrl 2786:3449:165 占优 ⇒ **author 一律 ctrl 直起草，不开 --anchor** | [anchor-exp-4model-status](../../archived/testing/2026-09-07-anchor-exp-4model-status.md) 归档结论 |
| 归因核对（A2） | 方法验证：两代树机械 diff × 两代证据 perRule 指标（12 次演进 / 94 changed：改善 50 / 退化 22 / 无信号 22；27 added 激活 24）；**局数归一化是必须项** | 交接 §7，脚本 `.tmp/a2-rule-attribution.mjs` |
| A2 注入（--note-file） | 直接 A/B 合并 66.7%（48-23-1，p≈0.003）胜普通臂；一次迭代 ≈ 普通臂两代修订量；**优势域 = 自家谱系，对外部对手无增益**；种子复测存活 | 交接 §8 |
| organizer | 导出五件 + 三任务 + 校准（170 条目 / 446 引用 0 FAIL）；**mentions 必须 `--max-tokens 32768`**（A-6） | 交接 §5.2 |
| traceSignatures | lean（默认）/ full 双路径注入与消费面全通；比值 ~14× | 交接 §5.3 |
| 模型 | deepseek-flash（thinking，实测 ≥320k 窗口，maxTokens 384000）、qwen3.8-flash（128000）；hy3 弃测（192K 输入硬限自锁，A-1）；glm 系弃用（reasoningOnly 抢救失败） | 交接 §4/§6.3 + anchor 状态文 |
| 回归纪律 | `vitest run scripts/ops` 60/60、`src/runtime/plan-oneshot` 376/376、`pnpm check` 仅 2 个 gi-ml 预存 | 每次实验后必跑 |

**仅存的未验证组件**：`plan:ablate` CLI 端到端（可选扩展，见 §9）；archive 真实产物路径（不用）。

## 2. 研究问题

- **RQ1（主）**：engine-only 无 oracle 自进化能否产生**可复测的**代际改进？（多种子集链批胜率显著 >50%，连续多代）
- **RQ2（主）**：A2 归因注入能否**加速**进化？（注入臂 vs 普通臂：直接 A/B + 链批改进幅度 + 达到同等强度所需代数；并刻画优势域——自家谱系 vs 外部对手）
- **RQ3（副）**：模型间进化能力对比（deepseek-flash vs qwen3.8-flash 的代际轨迹与跨模型 Glicko-2）。
- **RQ4（可选扩展）**：单变量归因——ablate CLI 转正后，对关键修订做 falsifiableClaim 级验证（§9）。

**表述纪律**（沿用 §8.7）：A2 注入臂的注记只含**历史信息**（见 §5 注记生成规程），结论表述为"归因注入是反思加速器"；任何单种子集数字不得作为点估计写入结论。

## 3. 实验设计

### 3.1 总体结构

```
author（r0，两臂共享同一批树，控制起草质量）
   ├─ Arm-C  普通臂：evolve = reflect 默认（无注入）
   └─ Arm-A2 注入臂：evolve = reflect --note-file <A2 注记>
两代演进：r0 → r1 → r2（每臂每代 2 模型 × 3 卡组 = 6 次 reflect）
```

**两臂共享 r0** 是核心设计：起草质量差异被完全控制，唯一变量 = 反思路径（同 seed、同温度、同模型、同证据、同 patch 协议，仅首轮 user 消息多一段注记）——复刻 §8 的干净设计并扩展到多代。

### 3.2 配置参照值

| 项 | 值 | 依据 |
|---|---|---|
| 模型 | deepseek-flash（maxTokens 384000）+ qwen3.8-flash（128000） | 已验证兼容 |
| 环境 | `v4.0` / gameVersion `v4.0.0` / 3 卡组（4.0.json：0=雷鹤、1=水皇草、2=水凝） | 两轮锦标赛同环境，证据可比 |
| author | `--opponent-set` General + 3 single，**不开 --anchor**（WP5 已证伪），turns=4 harness | anchor 状态文 |
| reflect | `--evidence engine-only --patch --turns 4 --temperature 0.2 --stream`；`--round N≥1`（A-10：禁 `--round 0`） | 交接 §6.3 |
| gamesPerCell | 4（每 cell 4 局 × 9 cell × 2 种子集 = **每对位 72 局**） | A-12 统计规程 |
| 种子集 | **每对位 ≥2 个独立种子集**（seedBase 派生 + 固定偏移量生成第二集，如 +500000） | A-12 |
| traceSignatures | lean（默认）；留 1 个 cell 开 full 做消费面抽验 | 交接 §5.3 |
| 赛程变体 | 只做 cross + chain；不做 vs-previous / chainGap>1 | 交接 §0 范围纪律 |

### 3.3 对局矩阵（每代、每臂）

| 对位 | 用途 | 局数 |
|---|---|---|
| cross（本臂 vs 另一模型同代，双向） | RQ3 跨模型强度 | 72（36/方向） |
| chain（本臂 rN vs 本臂 r(N-1)） | RQ1 代际改进主指标 | 72 |
| **inter-arm A/B（Arm-A2 rN vs Arm-C rN，同对手树镜像）** | RQ2 决定性指标 | 72 |
| 外部锚（可选：两臂 rN vs 固定 qwen@r0 参照树） | 绝对强度漂移监测 | 72 |
| **随机锚（本臂 rN vs uniform-random RandomPlayerIO）** | 绝对地板 sanity + 决策合法性探针 | 72 |
| **裸贪心锚（本臂 rN vs 裸贪心 BaselinePolicy）** | 绝对强度参照系（防「两代同退化」假阳性） | 72 |

每代每臂 ≈ 360-432 局（含两 baseline 锚各 72），全引擎对局（无 LLM 成本），并发 4 跑批。两锚的对手形态精确命名、15 回合超时平局口径与 2026-09-10 校准数据见附录 B。

## 4. 指标与统计口径

### 4.1 指标层级

| 层 | 指标 | 口径 |
|---|---|---|
| 主 | **合并链批胜率**（rN vs r(N-1)，≥2 种子集合并） | RQ1；二项检验 vs 50%，阈值 p<0.01 |
| 主 | **inter-arm 直接 A/B 胜率**（配对同种子） | RQ2；二项检验，p<0.01 |
| 辅 | A2 归因表（每代每 portfolio：changed 改善/退化/无信号、added 激活率、死规则清单） | 零新对局，机械机检 |
| 辅 | fallbackRate / avgCoverage（同代证据聚合） | 修订质量旁证 |
| 辅 | 卡组级胜率拆分（model × deck × 对手代际） | 防止支线分化被总分掩盖（§6 教训） |
| 副 | Glicko-2（by-model / by-model-deck）+ 轨迹图 | 辅助视角，**不作代际判据**（汇总分混跨代对局，§6.2） |
| 副 | **spin-top 结构诊断**（传递/循环分解 + Nash averaging + 循环簇） | "标量评级是否合法"的检验器；扩样校准见下 |
| 过程 | 失败清单、LLM token 消耗、harness reasoningOnly 探针、drafts/patches 计数 | 质量与成本监控 |

**spin-top 规程**（扩样校准已跑，交接附录 A-13）：①锦标赛默认格（n=8/对）的分解读数只是占位，循环检测需 **≥30 局/对**；②**必须含同模型卡组互搏边**（无同侧边不成三角环，锦标赛赛程不产生此类对局——需像 `.tmp/spintop-deck/` 那样单独补跑 round-robin）；③出现真循环簇（cyclicClusters 非空）时，该层级的汇总口径从标量分切换为 Nash averaging / spire 排序；④当前 r2 树池校准结论：基本传递、无循环簇、强度差小（多数对 41-61%），标量评级合法。

### 4.2 统计纪律（A-12，硬性）

1. 每个对位至少跑 **2 个独立种子集**，结论一律用**合并值**；
2. 两个种子集结果差 **>15pp 时只报区间**，不报点值（36 局单种子集摆动实测可达 30pp）；
3. 效应量报告 = pp 差 + 合并 n + p 值三件套；
4. A/B 显著性阈值 p<0.01（多对位比较的保守修正）；
5. 对手树逐字节相同的 cell（普通臂未触及层）在 A/B 报告中单独标注，不剔除（它仍是该臂摆出的真实战力）。

## 5. 注记生成规程（Arm-A2 的生命线，防未来信息泄漏）

注记 = 该 portfolio 的 A2 归因摘要（英文，模板见 `.tmp/a2-iter/notes/di*.md`），**只允许包含严格早于当前 reflect 的信息**：

| reflect 轮次 | 注记内容来源 |
|---|---|
| r1 | r0 证据的规则级体检（hits=0 且 thenMiss≥阈值的死规则、thenMiss Top-N、零匹配告警）——无跨代信息（"A0 注记"） |
| r2 | r0→r1 的 A2 归因表（哪些修订改善/退化/无信号、新增激活情况、死规则处理结果） |
| rN | r(N-2)→r(N-1) 的 A2 归因表 |

生成流程：每代 battle 完成后跑 `.tmp/a2-rule-attribution.mjs`（参数化到本实验 outRoot）→ 按 di 精简成注记 → 落 `notes/<arm-a2>/<di>.r<N>.md` → reflect 时 `--note-file` 注入。注记文件随产物归档，保证可审计。

## 6. 逐代操作手册（runbook）

前置：`.env` 凭据（DEEPSEEK_API_KEY / QWEN_API_KEY）；包装器 `node .tmp/archive-verify/run.mjs <config> <子命令>`（通用 .env 解析 + PATH 注入）。

```
① author        # r0，一次，两臂共享（24 起草单元 + 6 manifest）
② battle --round 0
③ 生成 r1 注记（§5 A0 规程）
④ evolve --round 1   # Arm-C 配置与 Arm-A2 配置分别跑（后者 config 带 note 注入）
⑤ battle --round 1   # cross + chain + inter-arm A/B（两组种子集）
⑥ A2 归因（r0→r1 两臂各一份）+ 记录表（§8 模板）
⑦ 生成 r2 注记 → evolve --round 2 → battle --round 2 → 归因 + 记录
⑧ export / analyze   # 评级、五图、卡组热力图
⑨ 回归：vitest 60 + 376、pnpm check；产物树 git 干净
```

幂等性：state.json 只记 done，任何子命令失败后可安全重跑补缺（已验证）。organizer 如进回路：命令固定带 `--max-tokens 32768`（A-6）。

## 7. 产物布局与命名

```
output/formal-exp-<date>/
├── plans/  portfolios/{arm-c,arm-a2}/<model>/v4.0/<di>/   # 两臂树分离
├── battles/  results/  ratings/  plots/  notes/  configs/
├── attribution/r<N>.<arm>.<model>.<di>.md                  # 每代归因表
└── records/                                                # 逐代记录表（§8）
```

`.tmp/` 只放一次性脚本；产物树不进 git；锦标赛历史树（smoke-3m / flash-2m）只读不动。

## 8. 逐代记录表模板

```markdown
## 代 r<N> 记录（<date>）
| 对位 | 种子集1 | 种子集2 | 合并 | p | 判定 |
| chain Arm-C / chain Arm-A2 / inter-arm A/B / cross | … |
A2 归因：Arm-C changed X(✅/⚠️/—) added Y(激活 Z)；Arm-A2 …
fallbackRate / coverage：…  卡组级异常：…
过程：LLM 调用 X 次 / 失败 0 / tokens ≈ …；harness 探针：…
结论一句话 + 下一代注记要点
```

## 9. 可选扩展（不阻塞主实验）

| 项 | 前置 | 价值 |
|---|---|---|
| ablate CLI 转正 | 先跑 smoke 验证臂构造与判据不空转（known：从未端到端跑过） | RQ4 单变量归因，把"哪条修订有效"从 A2 的相关性证据升级到单变量因果证据 |
| 回放断言引擎侧目标集 | 改 plan-replay：target = 首中且（thenMiss 非空 或 threat.lethal）（A-2 改进方向） | reflect 合并期即有信息量断言，零对局成本 |
| revise 错靶护栏 | revise 强制回显 then 或校验技能归属（A-3） | 减少含义错乱修订 |
| organizer 常态接入 | 固定 32768；citation 校验补 game/seq 存在性（A-8） | 报告层证据 |
| candidates 判断价值 | 单对话 A/B 已跑，预留问题未答（附录 B 指针） | 起草期判断力研究 |
| archive 修复 | A-5 三方向选一 | 长实验磁盘治理 |

## 10. 风险与护栏速查

| 风险 | 护栏 |
|---|---|
| 种子过拟合读出假改进 | §4.2 统计纪律（已写死） |
| 注记未来信息泄漏 | §5 时间序规程 + 注记归档可审计 |
| 小输入窗模型 digest 自锁 | A-1 方案 A（分层抽样闸）——本实验两模型窗口均 ≥128k，不触发 |
| evolve 空跑 | 禁 `--round 0`（A-10） |
| reason 字段跨代污染 | A-4 已知，归因时以规则本体 diff 为准 |
| 回归破坏 | 每代结束跑 60+376；`pnpm check` 不得新增错误 |
| 成本失控 | 每代 LLM 调用固定（author 24 + reflect 12/臂）；引擎对局无 LLM 成本 |
| plan:batch 单局异常拖垮整 cell（runGame 无单局 try/catch，单局抛错 → 整 cell 不落 summary） | baseline 锚跑批用逐 cell 独立进程包装器（`.tmp/*-baseline/run-matrix.*`），缺 summary 即重跑该 cell |

## 11. 成功判据（实验结束时如何下结论）

- **RQ1 成立**：某臂连续两代合并链批胜率 >50% 且 p<0.01；
- **baseline 锚护栏**（RQ1 判读前置）：同代 vs 裸贪心锚胜率若显著下滑（p<0.01），即使链批 >50% 也先判「两代同退化」嫌疑，结论降级为区间报告并查卡组级拆分；vs 随机锚决胜胜率 <95% 时该代数据先作合法性审查（fallbackRate / 崩溃清单），不进入判据；
- **RQ2 成立**：inter-arm A/B 合并胜率显著偏离 50%（p<0.01），并附优势域刻画（自家谱系 / 外部对手分开报告）；
- **RQ3**：报告两模型代际轨迹与最终 Glicko-2（含 ±2φ 区间），不作硬判据；
- 任一判据不成立也是有效结果——按 §8.7 的表述纪律如实记录效应量与区间。

## 附录 A：spin-top 扩样校准（2026-09-10 实测，§4.1 spin-top 规程的依据）

> 目的：锦标赛默认格（n=8/对）的 spin-top 读数只是占位——用当前 r2 树扩样到有效样本量，回答"卡组级是否存在真实的非传递结构（剪刀石头布）"。产物 `.tmp/spintop-deck/`（gen-configs / run-battles / build-results 三脚本可复跑）。

### A.1 设计

- **6 个 deck-agent**：{deepseek-flash, qwen3.8-flash} × {卡组0,1,2} @r2（side0 = portfolio 路由到 r2 树，对手 = 对方对应 single.r2 树）；
- **全 round-robin 30 有向 cell × 16 局**——关键补边：**同模型卡组互搏**（锦标赛赛程只有跨模型对局，无同侧边则不成三角环，循环检测无从谈起）；
- **池化**锦标赛 r2 cross/mirror 既有 72 局 → 合计 **552 局，15/15 无向对，32-40 局/对**，0 失败；
- tree-bench analyze（bootstrap 200）+ `plot_spintop.py`。

### A.2 结果

| 指标 | n=8/对（锦标赛默认） | n=32-40/对（本次） |
|---|---|---|
| 传递占比 | 11.9% | **33.7%**（bootstrap CI [11.6%, 57.3%]） |
| cyclicClusters | 空 | **空** |
| 响应图 | 6/6 transitive 可排序 | 6/6 transitive 可排序 |

- **Spire 排序**：ds/d2 > qw/d2 > ds/d1 > qw/d0 > ds/d0 > qw/d1。唯一显著为负：qw/d1（水皇草，-6.3%，CI [-11.0, -1.4]）。
- **Nash 混合策略**：qw/d2 43% + ds/d2 34% + ds/d1 23%（非单主宰，均衡在 3 个 deck-agent 间分配）。
- **最大偏移**：同模型内战 qw/d0 vs qw/d1 = **72%**（雷鹤碾压水皇草）。
- 手工可找到一个弱环（ds/d0 > qw/d0 57%、qw/d0 > qw/d1 72%、qw/d1 > ds/d0 55%），但边强均低于聚类显著阈——噪声级。

### A.3 结论与规程含义

1. **"高循环占比"是样本量假象**：n=8 → 传递 11.9%，n=32+ → 33.7% 且循环簇仍为空。当前树池卡组级**基本传递、强度差小**（多数对 41-61%），66.3% 的循环占比是噪声残差而非有组织的非传递结构。
2. **标量评级合法**：Glicko-2 / spire / Nash 三者排序互相印证，传递性假设在本树池成立（§4.1 主指标仍是链批/A/B 的理由不变——那是估计量问题，非传递性问题）。
3. **循环检测样本量门槛 ≈30 局/对**；必须含同模型互搏边；出现真循环簇时该层级汇总口径切换为 Nash averaging。
4. **正式实验用法**：每代 analyze 自动产出 spin-top 作合法性检验器；若某代循环簇转非空（卡组克制锐化的信号），在逐代记录表（§8）"卡组级异常"栏记录并切换该层级汇总口径。

## 附录 B：baseline 锚校准（2026-09-10 实测，§3.3 两锚行的依据）

> 目的：给「相对测量」（链批/A/B）配一个**绝对参照系**——链批胜率只回答「rN 比 r(N-1) 强吗」，回答不了「两代是不是一起在退化」。两锚均为纯引擎对局、零 LLM 成本。产物 `output/plan-oneshot/{random,heuristic}-baseline-20260910/`（results.json 为 tree-bench 格式，可直接喂 analyze）。

### B.0 对手形态与精确命名（表述纪律，引用必须带形态限定）

- **uniform-random**：新增 `RandomPlayerIO`（`src/runtime/io/random-player-io.ts`，已接入 `plan:batch` 的 `opponent:{"type":"random"}`）。全部决策点均匀随机合法项：action 仅在 VALID 候选均匀随机（usedDice 取该候选 autoSelectedDice）、rerollDice 每骰独立 p=0.5、chooseActive/selectCard 均匀随机、switchHands 每手牌独立 p=0.5；mulberry32 确定性（seed=seedBase+i，与 NnPlayerIO policySeed 同口径），零 Math.random；11 项 vitest 验收（确定性/响应形状/全对局 smoke）。
- **裸贪心 BaselinePolicy**：复用既有 `opponent:{"type":"baseline"}`（`batch-runner.ts` else 分支 `PolicyPlayerIO + BaselinePolicy, searchOptions.enabled=false` 且未传 v2Enabled → beam search/minimax/风险模型/lethal chain 全关）。**禁止简写「启发式 baseline」**——v31 记录的 ISMCTS 23.3% 对的是 search 开启 + attachGameContext 形态，两种形态不同档，跨形态比较一律视为非法。

### B.1 设计

- 对象：tournament-flash-2m **r2** 树（正式实验 r0 的同一基座谱系）；{deepseek-flash, qwen3.8-flash} × 树方 di{0,1,2} × 锚方 dj{0,1,2} = **18 cell × 16 局 = 288 局/锚**；alternateFirstPlayer；portfolio 模式（`trace.routing` 匹配到 `single:<dj>`，与 `portfolio.side0.json` 双证）；seedBase 随机锚 99000000+cell*1000、裸贪心锚 98000000+cell*1000；traceSignatures lean；**两锚各 288 局 0 失败**。

### B.2 结果（树侧胜率）

| 锚 | 战绩 | 胜率 | 备注 |
|---|---|---|---|
| uniform-random | 268W/1L/19D | 93.1%；**决胜胜率 268/269 = 99.6%** | 唯一负局 ds d1-vs-1（seed 99004011，镜像内战 9 回合，trace 正常、fallback 12%——真输非崩溃） |
| 裸贪心 | 226W/57L/5D | **78.5%**（Wilson 95% CI [74.8%, 84.1%]，z≈9.99，p≪0.001） | ds 77.8% / qw 79.2%，无模型差；该量纲**首次记录**（历史 bench 从未记过树 vs BaselinePolicy 胜率） |

- 区分度 Δ=14.6pp：随机锚探合法性/地板，裸贪心锚探绝对强度，两锚不可互相替代。
- **19 局平局全是 15 回合上限超时平**（`core/src/game.ts` `maxRoundsCount=15`，上限进 gameEnd 而 winner unset），集中 d1(水皇草)×d2(水凝) 低爆发互拖（avgRounds 13.1-13.9）；终局 HP 机检佐证是「树侧收不掉」而非被打崩（如树侧 5/9/10 HP vs 锚侧两阵亡）。崩溃/非法响应 0 局。

### B.3 平局口径规程（baseline 对位专用，硬性）

baseline 对位的 15 回合超时平局**既不计胜也不计负**：报「决胜胜率 + 平局率」两列；如需单一保守数可把平局计半负，但必须在报告中注明口径。超时平局簇（avgRounds≥13）读作「树收不掉低爆发对位」的信号，不是崩溃——列入逐代记录表「卡组级异常」栏的判读背景。

### B.4 两臂共同发现：d2（水凝）对位是本谱系共同弱位

- vs 裸贪心 ds/d2 行仅 60.4%（43.8/50.0/87.5）；vs 随机 di1 行 81.3%（19 平中 17 局在此行）。
- 含义：逐代记录表「卡组级异常」栏若见 d2 相关格退化，先对照本弱位参照读数再判归因，勿把结构性弱位误记为当代修订退化。

### B.5 产物与复跑

- 产物：`output/plan-oneshot/random-baseline-20260910/` 与 `output/plan-oneshot/heuristic-baseline-20260910/`（各含 results.json / REPORT.md / 18 cell battles）；跑批脚手架 `.tmp/random-baseline/`、`.tmp/heuristic-baseline/`。
- 复跑（packages/gi-agent 下）：
  - 随机锚：`pnpm exec gnx .tmp/random-baseline/gen-configs.ts && pnpm exec gnx .tmp/random-baseline/run-matrix.ts && pnpm exec gnx .tmp/random-baseline/summarize.ts`（平局机检 `inspect-draws.ts`）；
  - 裸贪心锚：`node .tmp/heuristic-baseline/gen-configs.mjs && bash .tmp/heuristic-baseline/run-matrix.sh 8 && node .tmp/heuristic-baseline/aggregate.mjs`。
- 回归：vitest `scripts/ops` 60/60、`src/runtime/plan-oneshot` 376/376、新增 `random-player-io.test.ts` 11/11；`pnpm check` 0 新增（仅 2 个 gi-ml 预存）。

### B.6 正式实验用法（每代）

每代 battle 加跑两锚各 72 局（gamesPerCell 4 × 9 cell × 2 种子集，seedBase 复用本附录基值 + 代际偏移 ×100000）。判读：vs 随机锚决胜胜率应 ≈100%（<95% 或负局 >1 → 该代合法性/稳定性存疑，先查 fallbackRate 与崩溃清单）；vs 裸贪心锚胜率作绝对强度轨迹（预期代际单调；显著下滑 → 链批改进可能是相对假象，按 §11 baseline 锚护栏处理）。
