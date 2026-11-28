# Agent Note: 单模型 × 跨卡组锦标赛：8 副 4.8 热门卡组 × deepseek-flash × 四轮演进（2026-09-14）

Status: archived —— 封印（原 implemented，按复核 G3 降级，正文冻结）；已落地；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> 状态：**运行中**（本文随实验推进补写读数；设计先落档）。
> 需求来源（用户拍板）：按正式实验方案口径，取
> `packages/benchmark/tree-bench/summoners-decks/4.8.json` 中**带 `deckName` 的 8 副卡组**
> 做锦标赛测试，模型固定 `deepseek-flash`，**跑不同卡组之间的交叉对局**，**迭代 4 轮**；
> 并**额外多跑一批不进入迭代数据的测量对局**用于胜率读数。
> 上位文档：[formal-experiment-plan](../../proposed/process/2026-09-10-formal-experiment-plan.md)（统计与护栏纪律）、
> [impl-spec-1-tournament](../feature/2026-09-05-impl-spec-1-tournament.md)（锦标赛管线契约）、
> [reflect-evidence-gap](../../proposed/bug-fix/2026-09-07-reflect-evidence-gap.md)（赛程未覆盖的场景 G3/G4）、
> [oracle-free-harness-metrics](../../../../packages/gi-agent/docs/oracle-free-harness-metrics.md)（计数口径）。

## 1. 与既有赛程的差异（为什么需要一处代码改动）

锦标赛管线的赛程维度是「模型 × 卡组」：跨卡组对局（D² 格对）**只在跨模型批里出现**
（`tournament-schedule.ts` 同代矩阵 `if (X === Y) continue`），同模型只有 r≥1 的相邻代链批。
因此**单模型**配置在 r0 会跑出 0 个批，也拿不到「同代不同卡组互搏」——而后者正是本实验的主轴
（`reflect-evidence-gap` §G3/§G4 记录的赛程未覆盖场景；`formal-experiment-plan` §4.1 spin-top 规程
也指出「同模型卡组互搏边锦标赛赛程不产生」）。

采用的弥合路径 = **赛程枚举扩展**（该文档 §弥合路径 1）：新增 `schedule.selfCross`，
枚举 `X@r 持 di vs X@r 持 dj`（**di≠dj**，D(D−1) 格/代，含 r0）。

- di=dj 镜像格**不排**：同选手同代自对局在 export 的 by-model 视图无法表达（`p1===p2`）、
  tree-bench `parseGameResult` 直接拒绝，且 own-generations 证据会同时匹配 plan 侧与
  opponent 侧判定而重复计局。
- 该批天然进 own-generations 证据：`tournament-evidence.ts` 的 `collectXBatches` 无 X≠Y 限制，
  按「X@(r−1) 持 di 参与的全部批（plan 侧 + opponent 侧双向）」收集——因此**每副卡组的反思
  证据是它对另外 7 副卡组的实战局面**（交叉对手证据，正对 §3 的「对手分布补偿」命题）。

本实验单模型也不走「两个 deepseek-flash 条目」的替代路径（起草调用翻倍、行为上是双 agent）。

## 2. 工程改动（2026-09-14）

| 文件 | 改动 |
|---|---|
| `scripts/ops/tournament-schedule.ts` | `TournamentSchedule.selfCross?: boolean`（默认 false）+ 追加维度的枚举（env → 现行维度 → selfCross 按代升序追加，保持「默认输出 = 旧输出原样前缀」契约） |
| `scripts/ops/tournament-config.ts` | `models` 下界 ≥2 → **≥1**；`schedule.selfCross` 布尔校验（未知键拒绝集同步扩充）；**单模型未显式给 `selfCross` 即 fail-fast**（否则 r0 静默 0 批；显式 `false` = 声明只要链批，放行） |
| `scripts/ops/tournament-export.ts` | 同选手自对局（单模型 selfCross 批）从 by-model 选手级视图剔除，仍进 by-model-deck 卡组级视图；`di===dj` 的真·同卡组自博弈仍抛错 |
| `scripts/ops/tournament-schedule.test.ts` | +4 例（selfCross 默认等价、单模型 D=3 全表、多模型追加序、roundFilter） |
| `scripts/ops/tournament-selfcheck.ts` | +3 检查（selfCross 批进 by-model-deck / 不进 by-model / 卡组级 id 互异） |
| `scripts/ops/tournament-config.ts` | +`models[].reflectMaxTokens`（reflect 专用输出上限，默认回退 `maxTokens`）+ `evidenceMaxGroups`（每次 reflect 携带的证据组上限，按 di 轮换；0/默认 = 全量） |
| `scripts/ops/model-tournament.ts` | evolve 的 `--max-tokens` 改用 `reflectMaxTokens ?? maxTokens`；evolve 按 `evidenceMaxGroups` 轮换取证据组（日志打印 `N/M 组`）；`analyze` 对**空 results 视图**告警跳过（单模型 selfCross 下 by-model 恒空，tree-bench 对空池 fail-fast 会连坐 by-model-deck） |

**首次运行的失败与修复（2026-09-14，r0→r1 全部 8 个 reflect 单元 400）**：

```
LLM API 400: This model's maximum context length is 1048576 tokens. However, you requested
1124067 tokens (740067 in the messages, 384000 in the completion).
```

根因：单模型 cross-deck 的 own-generations 证据 = **7 个对手组 × 112 局**，而
`evidence-extract` 按设计对 fallback/thenMiss 行「**全量保留、永不抽样**」（`aligned=false`
的行不进抽样预算）→ 反思 prompt 实测 1.76M chars（证据段 3857 行占 1.55M chars）≈ 740k–1.06M
tokens；再叠加 config 里给 author 的 384000 completion 预留，总数超过 deepseek-flash 的
1,048,576 窗口。既往 3 卡组 tournament（3 组证据）prompt 约 1/3，从未触发。

两级修复（都已落码）：

1. `reflectMaxTokens: 65536`（= reflect CLI 默认；输出受 patch 协议约束远小于此，作者侧仍留
   384000）。8 个单元中 5 个由此通过（messages 740k–911k + 65k < 1,048,576）。
2. `evidenceMaxGroups: 4`（按 `di` 轮换取 4 个对手组）：3 个 messages 仍 >983k 的单元
   （最高 1,056,486）只有在证据减半后才可承载。轮换使**跨 portfolio 的对手并集仍覆盖全部
   7 个对手**（每副卡组在 4 个 portfolio 里作为对手出现），组目录不删（`evidence/` 原样留存）。

**协议偏差（如实记录）**：r1 的 5 个 portfolio（d0/d1/d2/d3/d6）用的是**全 7 组**证据，
其余 3 个（d4/d5/d7）与 r2–r4 全部用 **4 组轮换**证据——即 r1 内部证据宽度不齐（5 个更宽）。
偏差只影响反思输入宽度，不影响对局数据与测量口径；跨代/跨卡组读数仍同口径可比。
**这不是模型能力问题，而是「多对手组证据 × 不抽样 fallback 行」的窗口预算问题**：任何
≥5 组证据的 own-generations 实验都应同时设置这两个字段。

回归（2026-09-14）：`vitest run scripts/ops` **64/64**（原有 60 + 新增 4）、
`vitest run src/runtime/plan-oneshot` **499/499**、`tournament-selfcheck` **27 通过 / 0 失败**、
`pnpm check` 在 `gi-agent` 自身 `src/`、`scripts/` **零错误**（兄弟包 mcp/tactic-mcp/gi-ml 的
预存错误与本次改动无关）。

基本可用性检查（2 卡组缩样，`output/_smoke-48-flash/`）：author 2 manifest → battle r0（2 selfCross 批）
→ evolve r1（证据组 = 4 局，双向合并进同一对手组）→ battle r1（4 链批 + 2 selfCross 批）→
export（by-model 8 局 = 链批；by-model-deck 16 局 = 链 + selfCross）全链通过。

## 3. 正式参数

- 环境：`v4.8` / gameVersion `v4.8.0`；卡组 = 4.8.json 带 `deckName` 的 8 副（按文件序）：

| di | deckName | 角色 | 源 usage | 源胜率 |
|---|---|---|---|---|
| d0 | 水早 | 重云 / 早柚 / 深渊使徒·激流 | 5.41% | 41.7% |
| d1 | 火赛 | 迪希雅 / 夏沃蕾 / 赛诺 | 2.70% | 50.0% |
| d2 | 蟹赛 | 托马 / 赛诺 / 铁甲熔火帝皇 | 2.70% | 66.7% |
| d3 | 刻鲸 | 莱依拉 / 刻晴 / 吞星之鲸 | 2.25% | 60.0% |
| d4 | 班拳 | 班尼特 / 深渊使徒·激流 / 无相之雷 | 2.25% | 20.0% |
| d5 | 水凝 | 芭芭拉 / 行秋 / 凝光 | 2.25% | 40.0% |
| d6 | 冰权 | 「女士」/ 无相之冰 / 雷音权现 | 1.80% | 50.0% |
| d7 | 莱宵 | 莱欧斯利 / 夜兰 / 宵宫 | 1.35% | 33.3% |

- 模型：`deepseek-flash`（`https://api.deepseek.com`，maxTokens 384000，每模型 LLM 并发 4）。
- 配置：`.tmp/tournament-48-flash.json`；`outRoot = output/tournament-48-flash`；
  `rounds = 4`（**r0 起草 + r1..r4 四轮演进**）；`gamesPerCell = 4`（批 8 局，先后手各 4）；
  `seedBase = 20260914`；`traceSignatures = "lean"`；`gameArchive.stateLogSample = 1.0`
  （selfCross 批是证据承重墙，恒全量留 state log）；`concurrency = 6`（battle 批进程）；
  `schedule = { selfCross: true }`。
- 赛程规模（预检 `pnpm exec gnx .tmp/check-schedule-48.ts .tmp/tournament-48-flash.json`）：

| 代 | selfCross（同代跨卡组） | chain（同卡组相邻代） | 合计批 | 局数 |
|---|---|---|---|---|
| r0 | 56 | 0 | 56 | 448 |
| r1..r4（每代） | 56 | 64 | 120 | 960 |
| 合计 | 280 | 256 | 536 | **4288** |

- 起草/反思规模：author = 8×(8 single + 1 general) = **72 个 LLM 单元**；
  evolve = 8 portfolio/代 × 4 代 = **32 次 reflect**（`--evidence engine-only --patch --turns 4`）。
  起草协议：author `--turns 4`（harness 有界多轮），reflect `--patch --turns 4`。

## 4. 环路外测量（**不进迭代数据**）

需求：读胜率时**额外多跑一批不进入迭代数据的对局**。实现 = `.tmp/measure-48-flash.mjs`，
产物写 `<outRoot>/measure/`（**不在** `battles/` 下），并使用独立的种子基准
（M0 基 73000000、M1 基 74000000、随机锚 75000000、裸贪心锚 76000000，与编排层
`deriveSeed(seedBase, ["battle", …])` 不重叠）——因此 `collectXBatches` 永远扫不到它们，
既不进证据、也不影响任何计划文件。

| 族 | 对位 | 每格局数 | 种子 | 读什么 |
|---|---|---|---|---|
| **M0** 同代跨卡组（额外种子） | 树 di@r vs 树 dj@r，di≠dj（56 格/代） | 4 | 73000000+(di·D+dj)·10（与代无关 → 跨代配对） | 同代跨卡组胜率（**非**证据局，免除 in-sample 偏差） |
| **M0b** 同族对照（single-vs-single） | 同 M0，但**复刻编排层 selfCross 的种子派生**（`seedBase + fnv1a("battle\|<pair>\|env\|di\|dj\|round") % 100000`） | **16** | 编排层同种子 | 剥离「portfolio vs 单格树」路径优势；**天梯池主力**（与 M0 合并 = 20 局/有序对/代） |
| **M1** 固定 r0 锚 | 树 di@r vs 树 dj@r0（64 格/代，含镜像） | **8** | 74000000+(di·D+dj)·10（与代无关 → 跨代配对） | 绝对强度代际轨迹；卡组级/对位矩阵 |
| **M2** 随机锚 | general di@r vs uniform-random，对手牌=本方牌 | 8 | 75000000+di·10 | 地板/合法性 sanity（决胜胜率应 ≈100%） |
| **M3** 裸贪心锚 | general di@r vs BaselinePolicy | 8 | 76000000+di·10 | 绝对强度参照系（防「两代同退化」假阳性） |

判读口径沿用 `formal-experiment-plan` §4.2 与附录 B：报「胜率 + 决胜胜率（平局不计入分母）
+ 平局率 + n」；单种子集数字只作方向性参考。首轮测量每格 4 局（M0b 只跑 r0/r4）样本偏小，
**2026-09-14 二次加测已扩样**：M0b = **16 局/格 × 5 代 = 4480 局**、M1 = **8 局/格 × 5 代 = 2560 局**，
环路外测量总量 2720 → **≈ 10 700 局**。

**天梯分（Glicko-2）** 用**对称族**单独结算（M0 4 + M0b 16 = **20 局/有序对/代**，共 5600 局，
池 = 40 名 = 8 卡组 × 5 代）：输入 `measure/results.symmetric.json`（tree-bench `GameResult` 格式，
period = 代），
`cd packages/benchmark && pnpm analyze --input output/tournament-48-flash/measure/results.symmetric.json --out output/tournament-48-flash/measure/ratings --bootstrap 200 --seed 20260914`；
**in-loop selfCross / chain 批不入天梯池**（它们含路径优势，见 §6）。最后阶段脚本 `.tmp/run-48-ladder.sh`。

## 5. 运行手册（幂等，可重跑补缺）

```bash
cd packages/gi-agent
node .tmp/gen-tournament-48-config.mjs                     # 生成配置 + 卡组标签旁档
pnpm exec gnx .tmp/check-schedule-48.ts .tmp/tournament-48-flash.json   # 赛程预检
bash .tmp/run-48-iteration.sh                              # 全链（后台日志 .tmp/run-48-iteration.log）
#   等价于逐步：node .tmp/run-tournament.mjs <cfg> {author | battle --round N | evolve --round N
#              | export | analyze | status | archive}
node .tmp/measure-48-flash.mjs                             # 环路外测量 + 报告（可 --report-only 复算）
```

- `state.json` 只记 done：任何步骤失败后重跑同命令只补缺；author 对既有产物 `adopt` 跳过。
- 失败隔离：单元级失败记 `state.json.failures`，不阻断其余单元；driver 对 author 跑两轮
  （第二轮只补缺，等价于把失败单元的总尝试上限提到 6 发）。
- 产物：`plans/`（r0 起草）、`portfolios/`（各代 portfolio，按 `single.<dj>.r<N>.json` 保留历史代）、
  `battles/`（编排层对局 = 证据）、`evidence/`（反思输入包）、`results/` + `ratings/`（export/analyze）、
  `measure/`（**环路外**测量 + `measure-report.md`）、`deck-labels.json`（卡组标签旁档）。

## 6. 读数（2026-09-14 跑完，5 代 × 8 卡组，全链 0 失败）

**产物**：`output/tournament-48-flash/REPORT.md`（含读表口径与行为层对照）、
`output/tournament-48-flash/measure/measure-report.md`（环路外测量 + 天梯）、`results/`、`ratings/`、`plots/`。
规模：536 批 / **4288 局编排层对局** + `measure/` **8800 局环路外测量**（含扩样后的 M0b 4480 / M1 2560）
= **13 088 局**；author 72 单元、reflect 32 单元、失败 0。

### 6.1 代际总表（p = 决胜胜率 vs 50% 二项检验）

| 代 | selfCross（in-loop，portfolio vs single） | chain rN vs r(N−1)（同上） | coverage | fallbackRate |
|---|---|---|---|---|
| r0 | 59.6%（n=448, p<1e-4） | — | 82.0% | 17.0% |
| r1 | 56.3%（p=0.0089） | 56.9%（n=512, p=0.0024） | 82.7% | 16.2% |
| r2 | 53.5%（p=0.154） | 59.6%（p<1e-4） | 83.5% | 15.5% |
| r3 | 58.4%（p=0.0005） | 59.8%（p<1e-4） | 83.8% | 15.2% |
| r4 | 56.6%（p=0.0061） | 58.9%（p<1e-4） | 83.8% | 15.1% |

| 代 | M0 single-vs-single（额外种子，4 局/格） | **M0b single-vs-single（复刻 in-loop 种子，16 局/格）** | M1 vs r0 锚（8 局/格，配对种子） | M2 vs 随机 | M3 vs 裸贪心 |
|---|---|---|---|---|---|
| r0 | 48.0%（n=224, p=0.59） | **51.1%（n=896, p=0.52）** | 54.0%（n=512, p=0.081） | 98.3% | 51.6%（n=64） |
| r1 | 47.5%（n=224） | 51.5%（n=896, p=0.40） | 54.0%（n=512, p=0.081） | 98.2% | 57.8% |
| r2 | 48.6%（n=224） | 51.4%（n=896, p=0.42） | 54.0%（n=512, p=0.081） | 98.4% | 64.1%（p=0.016） |
| r3 | 49.1%（n=224） | 50.1%（n=896, p=0.97） | 53.4%（n=512, p=0.140） | 100.0% | 56.3% |
| r4 | 48.2%（n=224） | **48.6%（n=896, p=0.44）** | 53.0%（n=512, p=0.196） | 100.0% | 48.4% |

**卡组天梯（对称测量 Glicko-2，池 40 名 = 8 卡组 × 5 代，5600 局 = 20 局/有序对/代，φ 收敛到 ±31）**：
末代（r4）排名 d2 蟹赛 **1789±31**（218W-61L）> d1 火赛 1776±31 > d6 冰权 1563±31 > d5 水凝 1441±31 >
d4 班拳 1412±31 > d7 莱宵 1356±31 > d3 刻鲸 1332±31 > d0 水早 1331±31；
各代 μ 基本不动（d1：1745→1776、d2：1763→1789、d0：1366→1331），与「无代际提升」一致。

### 6.2 结论（按证据强度排序）

1. **卡组强弱差是本实验的主导信号**（三种口径一致）：**对称天梯**（5600 局）末代排名
   d2 蟹赛 μ=1789±31（218W-61L）> d1 火赛 1776±31 > d6 冰权 1563±31 > d5 水凝 1441 > d7 莱宵 1356 >
   d4 班拳 1412 > d3 刻鲸 1332 > d0 水早 1331（§6.1 表下）；in-loop 的 40 名池排名同序；对位矩阵里 d2 对多数卡组 75–100%、d1 71–100%，
   而 d0/d3/d5/d7 大面积 <50%。与卡组源胜率（d2 66.7% / d1 50% / d0 41.7%）方向一致。
2. **in-loop 的 >50% 主要是「portfolio 路径优势」，不是代际改进**：编排层 plan 侧恒为
   portfolio（general+single 组合链）、对手侧恒为单格树。同种子对照 M0b（single-vs-single）
   r0 = 51.9%、r4 = 50.8%（均 ≈50%）→ 路径优势 ≈ **+6–8pp**；M0（换种子）同样 ≈48%。
3. **对称测量下四轮演进没有可测出的代际提升**（扩样后 n=896/512 亦如此）：M0b 各代 48.6–51.5%
   （p=0.40–0.97）、M0 47.5–49.1%；M1（vs 冻结 r0 锚）54.0→53.0%（p=0.081→0.196），
   该 >50% 来自「每副树都打全部 8 副 r0 树，含弱卡组」的对手构成，非代际增益；
   对称天梯逐代 μ 亦基本不动。
4. **反思确实改了树、但多数未改到实际决策**：r0→r4 行为层规则 churn 为 +111/−102
   （剥离 reason/predictions 的行级 diff，8 个 portfolio 合计）；M1 同种子重放显示
   **4/8 卡组行为冻结**（d1/d3/d5/d7 的 8 个对位逐局胜负序列与 r0 完全一致）、4 个卡组有变化
   （d4 变化最大 4/8 格，d0/d2/d6 各 1–2 格）。coverage 82.0→83.8%、fallback 17.0→15.1%
   说明修订在做「规则覆盖/兜底」层面的清理，但尚未转化为胜率。
5. **合法性/地板 sanity 通过**：vs uniform-random 决胜胜率 98.2–100%（r0→r4 单调上升至 100%），
   平局率 0–12.5%；无崩溃、无非法响应。vs 裸贪心 51.6→64.1→48.4%（n=64，噪声主导，不构成趋势）。
6. **过程**：author 72 单元（`final` 64 / `turn_cap_draft` 8，lintFindings 1796，protocolErrors 1）、
   reflect 32 单元（全 `final`，patches 13，reasoningOnly 2/1 失败），全链 0 失败；author wall ≈8.1h
   （含 2 轮补缺）、reflect wall ≈0.9h（capped evidence 后每单元 4–8 分钟）。

### 6.3 图（`output/tournament-48-flash/plots/`）

- **analyze 自动图**（正式实验方案 §6 runbook ⑧「评级、五图、卡组热力图」+ impl-spec-3/WP3）：
  `trajectory.png`、`improvement.png`、`heatmap-full.png`、`heatmap-deck-latest.png`（+ 已隔离的 `spintop-summary.png`）。
  口径局限：`trajectory` / `improvement` / `heatmap-full` 的输入是 `results.by-model.json`，而单模型下该视图
  **只有 chain 批**（selfCross 按设计被排除在选手级视图外，共 2048 局 / 5 名选手 r0..r4），且继承 §0 的路径优势；
  仅 `heatmap-deck-latest.png`（40 名 = 8 卡组 × 5 代，全 4288 局）信息量完整。
  `spintop-summary.png` 因跨代混池失效，已移入 `plots/_invalid-pooled/`（见下方 spin-top 口径修正）。
- **本实验自绘三图**（`.tmp/plot-48-flash.py`，PEP 723 + matplotlib，`uv run --script` 可复跑）——
  方案文档未规定这一块，属本次为「额外测量对局」需求补的口径：
  1. `custom-generation-trends.png`：in-loop（有偏）与环路外对称测量（M0/M0b/M1/M3）同图对照 + 50% 参考线（扩样后 n：M0b 896、M1 512）；
  2. `custom-deck-matrix.png`：末代卡组×卡组对位热图（树 di@r4 vs 冻结 r0 锚 dj，配对种子，8 局/格）；
  3. `custom-deck-standings.png`：卡组级 Glicko-2（r4，**对称天梯**）与对称测量 M0 胜率并置。
- **对称天梯标准三图**（tree-bench 自带 plot 脚本渲染后改名，`ladder-` 前缀避免与 in-loop 图撞名）：
  `ladder-trajectory.png`（逐代 μ ± 2φ 轨迹）、`ladder-heatmap-deck.png`（r4 卡组级对位热图，**每对 40 局**）、
  `ladder-spintop-r0..r4.png`（**逐代稠密池** spin-top，见下）。渲染/改名已固化进 `.tmp/run-48-ladder.sh`。
- **spin-top 口径修正（2026-09-14 二次检查）**：`analyze` 默认把输入里**全部选手当一个池**，而本实验的
  跨代选手之间（同卡组跨代、跨卡组跨代）**从未交手** → `winProbMatrix` 以 0.5 填充空缺，
  分解/纳什/簇全是填充假象。实测：in-loop by-model 池（5 名）**60% 有向对无数据**、Nash=max 1.000（退化）；
  对称天梯 40 名混池 **83% 无数据**（1290/1560）、Nash=0.998，5 个「循环簇」实为各代内弱卡组集合。
  **正确口径 = 逐代单独结算**（每代 8 名卡组、56 个有向对全有数据，无序对 40 局 ≥ 方案 §4.1 的 ≥30 门槛）：
  `measure/results.symmetric.r<N>.json` → `pnpm analyze --out measure/ratings/r<N>`。
  逐代结果：传递占比 **58.6–69.6%**（bootstrap CI 见 `spin-top-generations.png` 面板 A）、
  每代恰 1 个循环簇、均衡始终为**纯策略**（最强卡组 d2）——与「deck 级基本传递、强度差大」一致。
  两张无效混池图已移入 `plots/_invalid-pooled/`（附 README，勿引用）；新图：`ladder-spintop-r0..r4.png`
  与合并图 `spin-top-generations.png`（逐代传递/循环占比 + 逐卡组传递强度热图 + 均衡集中度）。
- 图清单与数据源口径同步进 `REPORT.md` §6。
- **卡组标识**：全部图/表的卡组 id 已从纯序号改为「`d<序号> 卡组别名 角色名`」
  （例 `d2 蟹赛 托马/赛诺/熔火帝皇@r4`）——由 `.tmp/relabel-ids.mjs` 改写结果文件 id 后重跑 analyze；
  中文渲染用 `.tmp/mpl-cjk/matplotlibrc`（Microsoft YaHei），tree-bench 自带 plot 脚本经 `MPLCONFIGDIR` 共用。
  另出 in-loop 卡组热图可读版 `inloop-heatmap-deck-named.png`。


### 6.4 对方法的直接含义
- **单模型锦标赛的 plan 侧必须与对手侧同构**才有可比读数：要读「卡组间交叉对局」请用
  `measure/` 的 M0/M0b（single vs single）或给编排层加「portfolio vs portfolio」对手类型
  （当前 `opponent` 只支持 baseline/mirror/plan/random/nn，无法表达 portfolio 对手）。
- **多对手组证据必须先做窗口预算**（`reflectMaxTokens` + `evidenceMaxGroups`），否则
  reflect 在 7 组证据上直接 400。
- **四轮反思在「胜率」维度上不产生可测变化 ≠ 反思无效**：本轮修订量（~213 条规则级改动）与
  coverage/fallback 改善都在，但同种子重放显示大部分改动落在未触发路径上；后续应把
  「行为层是否变化」做成逐代必读指标（本实验的 M1 同种子重放口径可直接复用）。

## 7. 已知限制

1. **同卡组镜像格不排入赛程**（设计取舍，见 §1）：编排层的「同代」读数只含 di≠dj 交叉格；
   镜像对位（同卡组互搏）只在 M1 环路外测量里出现。
2. **起草侧为 known_deck**：per-(di,dj) single 树按具体对手卡组起草，交叉卡组对局不存在
   `--allow-opponent-mismatch` 的含义错配（每格树都对其对手牌表对齐）；但树随对手数量线性增长
   （8 卡组 → 64 single/模型/代）。
3. **四轮迭代的统计力度**：每格 8 局（编排层）与 4 局（环路外 M0/M1），代际首要判据仍是链批与
   M1 配对读数；单种子集差值 >15pp 时只报区间（formal plan §4.2）。
4. 引擎无 LLM 成本，成本集中在 72 + 32 个 LLM 单元（wall-clock 数小时）。
