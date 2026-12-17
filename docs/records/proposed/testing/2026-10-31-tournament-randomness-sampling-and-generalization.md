# Agent Note: 跨模型 plan 锦标赛的随机性采样与泛化性测量

Status: proposed —— 种子派生、种子池隔离、H 一次性记录、G2 替代实现、G3 描述性读数与 Glicko seed-cluster bootstrap 已落地；G1 泛化性读数仍未实施

> 更新（2026-11-04）：种子派生、E/V/H 池隔离与访问控制、H 一次性最终分析、G2 的冻结 plan 独立重跑已落地，口径见 [种子池与最终分析](../../../contracts/seed-pools.md)，落地记录见 [种子池隔离、H 一次性最终分析与冻结 plan 重跑](../../implemented/testing/2026-11-04-tournament-seed-pools-and-frozen-rerun.md)。G3 按审阅意见降为描述性 seed 读数，Glicko 逐 seed 区间改为显式 seed-cluster 重采样，落地记录见 [G3 描述性 seed 稳健性与 Glicko seed-cluster bootstrap](../../implemented/testing/2026-11-04-tournament-g3-glicko-seed-cluster.md)；G1 仍按审阅意见待后续批次。本文保留原设计与审阅意见供对照。
>
> 对象：各模型产出的 plan（GamePlanV1/V2）在固定 matchup 集合上的锦标赛评级，以及单列的泛化性读数。需求方给出的约束是：跨组比较必须成立；不锁定固定局面；泛化性单独成为一个指标。本文只写设计与口径，不含实现。
>
> 本文的读数来自本机在 `packages/gi-agent/temp/` 下的探针脚本（临时目录，不入库），口径见「测量记录」一节。引擎与管线的事实均带路径。
>
> 审阅提示（2026-11-04）：种子缺陷诊断大体成立，但 G2 按现文不可计算，G1/G3 和 Glicko-2 区间需重新设计。G2/G3 与 Glicko 已按审阅意见另批落地；G1 仍待后续批次。原文保留供对照，独立审阅意见见文末。

## Problem

锦标赛要同时回答两个问题，而这两个问题对随机性的要求相反，现有实现两个都没满足。

第一个问题是「哪个模型的 plan 更强」，它要求组间可比：所有组在同一批随机性上对局，否则组间差里混进了种子差。第二个问题是「模型从历史对局中分辨有效信号与随机噪声的能力」，它要求评级用的随机性没有被模型看过：模型写作 plan 时读的是历史对局的 trace，如果评级对局用的种子与那些历史对局相同，评级就包含 in-sample 成分，泛化性无从测量。

现有种子实现有四处可量化的缺陷。洗牌种子按局号线性推进，局 i 的玩家 1 用 `seedBase+i+2`，局 i+1 的玩家 0 也用 `seedBase+i+2`，两副牌序逐字节相同：1200 局只产出 1201 副不同牌序，复用率 49.96%（[batch-runner.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts)、[runner.ts](../../../../packages/gi-agent/src/sandbox/runner.ts)）。骰子流本身是 minstd LCG，相邻种子的第 k 次抽样只差常数 `A^k mod M`（[random.ts](../../../../packages/core/src/random.ts)、[mutator.ts](../../../../packages/core/src/mutator.ts)），于是相邻局的 8 骰差异向量只有 4.76 bit 熵（理想 24 bit），2 万对里只出现 112 种差异向量，用固定偏移可以猜中邻局 78.79% 的单颗骰与 11.05% 的整组 8 颗。种子 0 是 `nextRandom` 的不动点，`randomSeed: 0` 会让整局 8 颗骰恒为 1，引擎不校验取值范围。编排脚本每轮复用同一 `seedBase`，4 个 matchup 共用 20 个骰种子，同一批对局被重放 4 次（[plan-iterate.ts](../../../../packages/gi-agent/scripts/ops/plan-iterate.ts)）。

两处实现另有两类问题，会让「一局的随机性由种子决定」这个前提不成立。ISMCTS 三个自对弈入口把 `shuffleSeed` 写在 config 顶层、引擎只读每副牌的 `shuffleSeed`，洗牌实际走 `Math.random()`，同时没有传 `randomSeed`；self-play 采集入口同样不传任何种子（[state.ts](../../../../packages/core/src/base/state.ts) 的默认值就是 `Math.random()`）。`searchGate` 打开时用 `state.iterators.random` 当 ISMCTS 的种子，决策侧搜索与对局随机共用同一个状态（[plan-player-io.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts)）。

因此需要把四件事写清楚：种子怎么派生、种子集怎么选、证据与评级的种子怎么隔离、泛化性怎么算。

## Decision

采用下面的口径。所有条目对所有组一致，不含任何按组、按树、按模型结果调整的环节。

### 种子派生

三路随机源各自独立派生，不再在局号上做加法：

```
seedTag        = deriveVersion + ":" + seed
dice           = H(seedTag, "dice")
shuffleSeed[p] = H(seedTag, "shuffle", p)      p ∈ {0, 1}
```

`H` 用带最终雪崩的 32 位混合函数（murmur3 的 `fmix32` 或 splitmix32），输出取 `[1, 2147483646]`，并做域分隔（同一 seed 的 `"dice"` 与 `"shuffle"` 不得产生同一输出）。理由是打断 `x_k(s+1) = x_k(s) + A^k` 的常数平移，并消掉 `seed+1/seed+2` 与相邻局撞车。不加最终雪崩的哈希（例如只用 FNV-1a）会把结构留在低比特，而引擎正是用 `% 8` 与 `% n` 读这些比特。

派生版本号 `deriveVersion` 写入每局产物。它同时是数据可比性的边界：换版本后，旧批次的评级与新批次的评级不能放在同一张表里。

引擎侧补两处校验：`randomSeed` 与 `shuffleSeed` 必须是 `[1, M-1]` 的整数，越界直接报错。这条校验放在 [game.ts](../../../../packages/core/src/game.ts) 的初始状态构造里，避免每个调用方各写一份。

### 种子池隔离

锦标赛同时使用三个互不相交的种子池。

| 池 | 用途 | 谁看得见 | 生命周期 |
|---|---|---|---|
| 证据池 `E_r` | 第 r 代 reflect 的输入对局 | 被评模型（通过 trace） | 第 r 代消费，之后可公开 |
| 评级池 `V_r` | 第 r 代的评级对局 | 谁也看不见 | 第 r 代结束后升为第 r+1 代的证据池 |
| 封存池 `H` | 最终测量与跨代复核 | 只在测量脚本里出现 | 全程封存，不进任何 reflect 输入 |

轮换规则是 `E_r = V_{r-1}`、`V_r` 从剩余种子中取。这样模型在第 r 代看到的历史对局，其种子在第 r 代不参与评级；模型永远看不到当轮评级用的随机性。封存池单独保留，用于最终一次跨代测量与复核，避免在同一批种子上反复调参。

三个池的划分必须在配置里显式写出（各自一个种子区间或一个清单文件），脚本按池标记拒绝跨池读取：reflect 只能读 `E`，battle 只能写 `V`，测量只能读 `H`。

### 对局矩阵与单格对局数

评级对局是 `plan × matchup × seed` 的全因子矩阵，每格 `K` 局，先手按 `alternateFirstPlayer` 均分。同 seed 跨组配对：同一 matchup 的牌表固定，因此开局手牌与首回合骰在所有组之间逐字节一致，配对差在开局段是精确对齐的。

`K` 按目标分辨力取值，单格胜率 `p=0.5` 时 `SE = 0.5/√K`：

| K | 单格 SE | 95% 区间半宽 |
|---|---|---|
| 14 | 13.4% | ±26% |
| 32 | 8.8% | ±17% |
| 64 | 6.3% | ±12% |
| 176 | 3.8% | ±7.4% |

现有 `plan:arena` 的协议 v3 在 176 局/方向下给出 MDE80 = 14.6pp、15pp 处功效 82%（见 [strength-measurement.md](../../../contracts/strength-measurement.md)）。锦标赛的格级读数达不到这个分辨力，所以格级只用于看结构，不做名次判定；名次判定用全池合并后的评级。

### 评级与区间

评级沿用现有 Glicko-2 管线（[model-tournament.ts](../../../../packages/gi-agent/scripts/ops/model-tournament.ts)、[tournament-rating.md](../../../contracts/tournament-rating.md)），但重采样单位必须改成 seed 而不是 game：一个 seed 下的一组对局是相关的，按 game 重采样会把区间算窄。区间用逐 seed 重采样的百分位 bootstrap 给出，报告时同时给出参与重采样的 seed 数与每格局数。

### 泛化性读数

泛化性定义为「plan 声明的条件在对局上仍然有效」，全部在评级池或封存池上计算，禁止使用证据池。三个读数分开报告，不合并成单一分数。

**G1 规则复现率。** 把当轮评级池的 seed 随机对半切成 A、B 两半；对 plan 里每条在 A、B 都有足够匹配局数（建议 ≥ 8）的规则，计算「匹配到该规则的局胜率 − 未匹配局的胜率」，得到 `Δ_A`、`Δ_B`。复现的定义是同号且 `|Δ_A − Δ_B| ≤` 两半合并后的区间半宽。输出 `replicationRate`＝复现规则数 / 参与统计的规则数、参与规则数、以及置换检验 p 值（把规则匹配标签在局之间随机重排的零分布）。对应随机噪声的规则会在新的随机性上符号翻转，对应有效信号的规则方向稳定。

**G2 样本外落差。** 同一对手集合上，证据池胜率减评级池胜率，逐 seed 配对 bootstrap 给区间。它测的是「模型在写作时看到的历史」与「没看过的随机性」之间的差距。前提是两池的对手组成一致，否则落差里混入对手强度差，这一条要在产物里强制检查。

**G3 随机敏感度。** 逐 seed 胜率的标准差 `σ_seed`（按 matchup 分层合并），以及 plan × seed 的交互方差成分 `σ²_{plan×seed}`。前者是「同一 plan 在不同运气下的波动」，后者是「不同 plan 对运气的敏感度是否不同」。同时报 `q10` 与 `q90`（跨 seed 胜率的 10% 与 90% 分位），避免只报均值把「靠运气赢」的 plan 排高。**（2026-11-04 审阅作废，见文末审阅意见第 5 条；现行实现只出描述性读数）**：本段要求的方差成分不估计 —— `packages/benchmark/tree-bench/src/seed-robustness.ts` 的报告恒写 `varianceComponents: "not-estimated"`（`:42`），只给逐 seed cluster 胜率曲线、按 matchup / seat 分层的 `q10`/`q90`、样本量、`degenerate` 与 MDE80；每 seed 一局时 `q10`/`q90` 退化到 0 / 0.5 / 1 的端点，报告必须同时打 `degenerate: true`。

**G4（可选）骰面组成位移。** 按首回合 8 骰的组成（和值档 × 元素分布，约 15 格）分层，比较评级池中「证据池出现过」与「未出现过」两类的胜率差。样本不足时明确报 n/a，不用 0 代替。

G1 与 G3 都是方差类读数，样本 `K < 32` 时只报区间不报点估计。**（2026-11-04 审阅作废，见审阅意见第 10 条；现行实现不设该门槛）**：G1 不是方差类读数，小样本下百分位区间往往更不可靠，隐藏点估计不能修复覆盖率或功效；现行实现改为报告样本量、MDE80 与 `insufficient` / `insufficientVsChance` / `insufficientBetweenEqualPlans` 提示。

### 三方口径的关系

天梯分只回答「谁更强」。泛化性三读数单独成栏。若需要一个合并排名，用 `μ − λσ`，`λ` 必须预先写死并在产物里记录，不允许事后挑 `λ`。**（2026-11-04 审阅作废，见审阅意见第 11 条；现行实现不做该排名）**：`μ` 是 Glicko rating、`σ_seed` 是胜率尺度，量纲不同不能直接相减，预固定 `λ` 也不解决量纲；`seed-robustness.ts` 的报告恒写 `riskAdjustedRanking: "not-implemented"`（`:44`）。

## 测量记录

下面数字由本机探针得出，用于判断哪些缺陷值得修。探针脚本为 `packages/gi-agent/temp/` 下的 `probe-pile.ts`、`probe-alias.ts`、`probe-traj2.ts` 与 `rng-a-deckorder.ts`、`rng-b-dice.ts`、`rng-c-trajectory.ts`，可原样复跑。

| 读数 | 值 | 口径 |
|---|---|---|
| 洗牌流复用率 | 49.96% | 1200 局、2400 副牌序，其中仅 1201 副互不相同 |
| 局 i 玩家 1 牌序 ≡ 局 i+1 玩家 0 牌序 | 1199/1199 | 镜像牌表的批量 |
| 相邻 seed 的 8 骰差异向量熵 | 4.76 bit（理想 24 bit） | 2 万对相邻 seed |
| 差异向量出现过的种类 | 112 / 20000（上限 256） | 同上 |
| 固定偏移预测邻局 | 单颗 78.79%、整组 11.05% | 同上；理想 12.5%、5.96e-6%。A7 复算见下方注：单颗 78.784% 与代数众数占比均值 78.789% 一致（与种子区间无关）；整 8 骰随区间变化（原区间 11.050%、另一区间 12.800%） |
| 骰面均匀性 | χ²(7) = 1.93 | 2e6 长流 |
| 骰序列自相关 | lag-1 −5e-5、lag-2 4.5e-4 | 同上 |
| 非 legend 位置一致率 | 6.558%（理想 6.540%） | 1200 局，剔除 legend 前置块 |
| 相邻局牌序 Kendall τ | 0.045（单对抽样 SD 0.129） | 同上 |
| 决策序列互不相同 | 20/20 | 种子梯与哈希派生各 20 局自对弈 |
| 相邻两局首个分歧点 | 第 4 个决策（第 1–2 回合） | 同上 |
| 决策序列 LCS | 40.3% vs 42.4% | 种子梯 vs 哈希派生 |
| 单局 stepRandom 次数 | 155–191（6–7 回合） | BaselinePolicy 对局 |

> A7 复算（2026-11-09）：原探针在**同一批 4000 对上先拟合众数偏移、再在同批上评估**，因此上表这两个数字是样本内读数。复算脚本改为「fit 区间拟合偏移、不相交 eval 区间评估」，同时原样重跑原区间口径作为复现判据，并给出代数先验（x_k(s+1) = (x_k(s) + A^k) mod M ⇒ 面差只可能取两个值，众数占比上界 = max(c/M, 1−c/M)，8 个位置上界均值 78.789%）。结果分两点。其一，单颗读数在三个区间上一致：原区间（seeds 10000..14000，同批口径）78.787%、fit 区间（seeds 200000..204000）78.784%、eval 区间（seeds 900000..904000）78.784%，且等于代数上界均值 ⇒ 该读数与种子区间无关，不是样本内拟合的产物。其二，整 8 骰的联合命中率随区间变化：原区间 11.050%（442/4000，95% 区间 [10.1%, 12.1%]）、fit 区间 12.800%（512/4000，[11.8%, 13.9%]）、eval 区间 11.050%（442/4000，[10.1%, 12.1%]）⇒ 该读数可复现但**必须带区间与样本量**，不能当作与区间无关的常数。脚本 `packages/gi-agent/scripts/analysis/rng-dice-repro.ts`；产物落在 `packages/gi-agent/output/rng-dice-repro-<yyyymmdd>/rng-dice-repro.json`（本次复算为 `output/rng-dice-repro-20261109/`，含三个区间读数、代数先验与 Wilson 区间；`output/` 按仓库惯例不入库，重跑脚本逐字节可复现）。

读数的结论分两类。一类是统计质量本身合格，不需要改：骰面均匀性、序列自相关、洗牌在剔除复用后的位置一致率与 Kendall τ 都与独立采样无法区分。另一类是真实损失，需要改：洗牌流复用（每局只买到一副新牌序）、骰流的常数平移（相邻局不是独立样本）、种子 0 与越界值、以及多个入口不传种子。

轨迹层的读数说明另一件事：即使骰流在统计上相关，对局层面仍然 20/20 互不相同，首个分歧点落在第 1–2 回合。因此「换更好的种子」不会让对局看起来更不一样，它改变的是可推断性和样本的有效性，而不是对局表面上的差异。

## Alternatives considered

**按决策树未点亮的边定向选种子。** 排除。种子集由树决定，树变则集合变，跨组不可比；同时被挑过的样本不能用来估计 seed 维度的方差。这类做法只能进探索流程，不能进评级。

**maximin、最远点、k-DPP 一类差异最大化选点。** 排除。它把估计量从「自然随机分布下的期望表现与波动」改成「人为铺开后的表现与波动」，均值尚可用层权重回加，方差没有对应的回权公式，而方差正是本方案要测的东西。维度上也不划算：8 颗骰的有序空间是 8^8，K=100 时球覆盖半径下限约 0.47，空间半径才 0.5，等于没有覆盖。

**按比例分层抽样。** 保留为可选。它不改变估计量（层内仍随机、按层大小配额），可以降低均值的方差；但方差类读数 G3 不能用分层样本直接估计，必须在层内估计后合并，或另用一份 i.i.d. 子集。默认取 i.i.d.，分层只在均值分辨力不够时启用。

**脚本化随机源（把骰序写死给所有组）。** 排除。它与「不锁定固定局面」直接冲突，并把「对固有随机性的稳定性」换成「在指定骰序下的表现」，是另一个量。

**每组一套独立种子集。** 排除。组间不可比，配对失效。

**换 PRNG（PCG、xoshiro 等）。** 排除。当前 minstd 的边缘分布已合格，问题在派生方式与集合设计，换算法不解决复用与平移。

**单纯加大局数。** 不够。加大局数不能消除 in-sample 泄漏（同一种子既进证据又进评级），也不能让被挑过的样本恢复无偏。它只能降低随机误差，不能修正系统性偏差。

**沿用现状（每轮同一 seedBase、四格共用种子）。** 排除。证据与评级共用种子，评级含 in-sample 成分，泛化性无法测量。

## Consequences

### 执行顺序

先改种子派生与取值范围校验，并把派生版本写进产物。这一步会改变所有对局内容，因此必须作为版本边界：旧产物的评级与新产物不可同表，历史对比要么重跑，要么显式标注不可比。

再切分种子池。判据是不能让同一 seed 同时出现在证据与评级两侧。`plan-iterate.ts` 现在每轮复用同一 `seedBase`，这一处必须改，否则后面的隔离都无效。

然后改评级的重采样单位与区间口径，最后接入 G1–G3 读数。

### 产物字段

每局至少记录：`seed`、`deriveVersion`、`pool`（evidence / rating / heldout）、`randomSeed`、`shuffleSeed[2]`。逐局规则匹配计数沿用现有 `perRuleHits` 与 `perRuleThenMiss`，但必须能按池分别聚合，否则 G1 无法只读评级池。可选记录实际消费的骰序列，用于检查不同组的消费次数漂移。

### 代价

种子池隔离不额外新增证据对局：按 `E_r = V_{r-1}` 轮换，第 r 代的证据就是第 r−1 代打过的评级对局（见「种子池隔离」一节的池表）。真正的增量成本有三项：其一必须**持续打 `V_r`**（当轮评级局不能与上一代共用，否则证据与评级不再分开）；其二**保留封存池 `H`**，它只服务一次性最终分析与跨代复核；其三若要把 G2 测成「同一冻结 plan 在证据与全新 seed 上分别重跑」，需要额外一批冻结 plan 重跑（见审阅意见第 1、14 条）。因此每代的 `K` 与总预算关系取决于这三项，而不是「`E` 必须独立新增」这一条——把成本算成后者会高估。

泛化性读数要求评级池上至少有 `K ≥ 32` 的局数与足够多的规则匹配局，规则数少的 plan 会让 G1 的功效不足，此时只报区间与参与规则数。

### 不能得出的结论

G1 不能推出「模型理解了规则」，只能推出「它声明的规则在没见过的随机性上方向一致」。G3 不能解释为「实力稳定」，它只测 seed 维度的波动，同一 plan 换对手时可能完全不同。单个 matchup 的 G2 落差不能归因于过拟合，因为对手组成与局数都会影响它。

### 需要复核的判断

一是派生函数的选择与域分隔方式是否足以打断相邻 seed 的结构，可用 `packages/gi-agent/temp/` 的探针在新旧派生下各跑一遍对照。二是证据池升格为评级池的轮换规则，是否与「模型只能看上一代」的现有证据口径（own-generations）一致，两处对「上一代」的定义必须统一。三是 G1 的置换零分布在规则数少时是否仍然合理，以及把规则匹配标签跨局重排是否引入对手组成差异。四是封存池的规模：它决定最终测量的分辨力，也决定跨代复核能否重复。

## 审阅意见

审阅日期：2026-11-04。本节是独立审阅，不是原设计的一部分，也不表示审阅意见已经获批执行。原文保留供后续 agent 对照；若采纳本节意见，应另行修订 Decision、Alternatives considered 和 Consequences，而不是把原文与本节同时当作有效口径。

### 总体判断

不建议按现文直接实施。种子派生的大方向合理，`E_r = V_{r-1}` 与 `own-generations` 的时序兼容，对现有种子缺陷的诊断也大体有据；但 G2 当前不可测，G1 判据不成立，G3 缺少可识别的估计模型，Glicko-2 逐 seed 区间所需的数据和计算管线尚不存在。

### 阻断实施的问题

1. **G2 既不是同一 plan 的样本外落差，也无法做所述 paired bootstrap（种子池隔离、G2、执行顺序）。** `E_r = V_{r-1}` 中是 plan r−1 实际打出的对局，`V_r` 中是 plan r 的对局，胜率差混入 plan 代际变化、seed 差及可能的对手代次差。代码也明确证据取自 `X@(r-1)`，见 [tournament-evidence.ts](../../../../packages/gi-agent/scripts/ops/tournament-evidence.ts#L17-L22) 和同文件[证据选择逻辑](../../../../packages/gi-agent/scripts/ops/tournament-evidence.ts#L241-L244)。两池按定义没有相同 seed，却要求逐 seed 配对，数学上无法执行。只检查对手集合也不够，还需固定 plan、opponent generation、deck、seat、matchup 权重和游戏版本，并使用 reflect 实际消费的证据子样本；当前会按 group/game 截断，见 [model-tournament.ts](../../../../packages/gi-agent/scripts/ops/model-tournament.ts#L778-L789) 和 [tournament-evidence.ts](../../../../packages/gi-agent/scripts/ops/tournament-evidence.ts#L271-L288)。修正是冻结 plan r，让同一个 plan r 在实际训练证据 `E_r` 和全新 `V_r` 上分别重跑相同矩阵，两池用独立 cluster bootstrap 分别重采样再取差，不能 paired。

2. **G1 的复现区间和置换检验不成立（G1、G1/G3 报告规则、需要复核的判断）。** `|Δ_A−Δ_B|` 应与 `Δ_A−Δ_B` 自身的区间比较，不能使用 pooled Δ 的区间半宽；等样本独立近似下 `Var(Δ_A−Δ_B)=Var(Δ_A)+Var(Δ_B)`。“同号且接近”不要求 Δ 非零，两个近零噪声规则也会被判为复现；低功效真效应会翻号，噪声也可同号。p 值对应 Δ、Δ_A−Δ_B、复现指示还是 `replicationRate` 未定义，多规则也未处理多重检验。跨所有局重排标签还要求 matchup、seat、opponent、seed 等条件可交换，否则组成差进入零分布；应在预注册层内、按相关簇置换。按“A、B 都有 ≥8 匹配局”筛选使用了两侧数据，会改变分母并偏向高频规则。若保留该读数，应限定为“条件胜率关联的 split-half 稳定性”，使用分层、seed-cluster 的 `Δ_A−Δ_B` 区间，另行检验 pooled Δ 是否非零，并做多检验校正。

3. **G1 不是规则因果效果，现有字段也无法直接计算（Problem、泛化性读数、产物字段、不能得出的结论）。** 规则匹配取决于局面和此前行动，是内生、post-treatment 标签；匹配局和未匹配局可能存在系统性局势差，因此该对比至多是条件关联，不是规则带来的胜率增量。`perRuleHits/perRuleThenMiss` 是决策点次数，不是每局二元匹配标记，见 [trace.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/trace.ts#L800-L803) 和同文件[汇总逻辑](../../../../packages/gi-agent/src/runtime/plan-oneshot/trace.ts#L1021-L1044)；[PlanBatchGameRow](../../../../packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts#L157-L179) 也没有逐规则整局字段。若只做复现，必须明确“关联而非效果”；若测因果效果，应采用预注册 rule-ablation，同 seed/seat 配对比较完整 plan 与消融 plan。

4. **当前没有可按 game 改单位的 Glicko bootstrap，导出还丢了 seed（评级与区间）。** 现有 `--bootstrap 200` 只用于 spinning-top，不用于 Glicko-2，见 [model-tournament.ts](../../../../packages/gi-agent/scripts/ops/model-tournament.ts#L120) 和 [analyze.ts](../../../../packages/benchmark/tree-bench/src/cli/analyze.ts#L201-L235)、同文件[bootstrap 调用位置](../../../../packages/benchmark/tree-bench/src/cli/analyze.ts#L282)。导出 `ResultRow` 只有 `p1/p2/winner/period`，见 [tournament-export.ts](../../../../packages/gi-agent/scripts/ops/tournament-export.ts#L40-L45)；tree-bench 输入同样没有 seed，见 [results.ts](../../../../packages/benchmark/tree-bench/src/results.ts#L29-L37)。这需要新增管线：导出保留 `seed/seedCluster/matchup/planSide/period`，每个 replicate 从初始评级重跑所有 rating periods；若同 seed 跨 matchup/plan 共享，必须在 period 内以整个 seed 簇重采样。Glicko `φ/±2φ` 不等于 seed 总体的抽样 CI，应分别报告。

5. **G3 的分位数会退化，方差成分未定义到可估计模型（对局矩阵、G3、G1/G3 报告规则）。** 当前每 seed 一局，见 [batch-runner.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts#L605-L609)，逐 cell 的“逐 seed 胜率”因此是 0/1，或加入平局半分后的 0/0.5/1；`q10/q90` 通常也只是这些值，几乎不提供超出均值的信息。`σ_seed` 还混合 seed 主效应、plan×seed 交互、matchup/seat 组成和二值结局尺度。共享共同随机数时，不同 plan 在同一 seed 上相关，估计交互必须同时容纳 seed 主效应。需明确尺度、平局记分、matchup 权重、缺失与不平衡处理及估计模型。可预注册交叉随机效应模型，例如 plan/matchup 固定效应、seed 随机截距、plan×seed 随机交互，二值结局使用广义线性混合模型；否则只报告描述性 seed 曲线，不称“方差成分”。

### 高优先级问题

6. **共同随机数不是组间可比性的必要条件（Problem、对局矩阵、Alternatives considered）。** “每组独立种子集 ⇒ 组间不可比”错误。独立随机种子可用独立两样本估计作有效对比，只是失去共同随机数配对及可能的降方差优势。精确对齐也必须保持 matchup、物理 seat、deck 排列和派生版本一致。洗牌使用独立 deck seed，见 [game.ts](../../../../packages/core/src/game.ts#L157-L170)；后续骰子共享顺序随机流，见 [mutator.ts](../../../../packages/core/src/mutator.ts#L358-L383)，不同 plan 消费次数不同后会去同步，所以只能保证开局段对齐，不能外推整局逐事件对齐。当前锦标赛 seedBase 还包含 pairName/env/di/dj/round，见 [model-tournament.ts](../../../../packages/gi-agent/scripts/ops/model-tournament.ts#L919-L927)，新方案需要统一的 seed 清单。

7. **原始 seed 不相交不等于派生随机流绝不相交，search/policy 随机源也被遗漏（Problem、种子派生、种子池隔离、产物字段）。** 域分隔不能保证不同标签不产生哈希碰撞，也不能保证不同原始 seed 派生出的引擎 seed 不同；严格“绝不相交”需检查实际派生清单。方案只派生 dice 和 shuffle，但搜索仍可能读取对局 iterator 当 seed，见 [plan-player-io.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts#L2303-L2307)；NN/random opponent 也直接使用同一 game seed，见 [batch-runner.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts#L1117-L1130)。需增加 `search`、`policy:p` 等域，固定输入编码和唯一算法，并对全部派生值做跨池碰撞检查或确定性重派生。原文对 searchGate 的描述也应微调：它是读取当前 iterator 值作为搜索 seed，不是已证明会消耗原对局的同一可变随机状态。

8. **轮换能隔离当代 seed，但不是永久 heldout（种子池隔离、泛化性读数、执行顺序、需要复核的判断）。** `E_r=V_{r-1}` 与 `own-generations` 兼容，plan r 确实不看 `V_r`；但 `V_r` 到下一代就公开为证据，之后不能再称 heldout。所有 G1–G4 都应标明“截至 plan r 冻结时”的评估时点。`H` 第一次结果若被用于选模型、调参、改 plan 或决定是否继续实验，后续复核就不再独立；固定 `H` 不能防止自适应过拟合。若 seedBase、算法和区间公开，“谁也看不见”也只是访问约定，而非不可计算的秘密。`H` 应只做一次预注册最终分析，任何基于 `H` 的改动都启用新 `H`，并保存冻结时间、实际可见产物和派生清单。

9. **G4 有内生变量和组成混杂风险（G4）。** 若“首回合 8 骰”指 reroll 后，它已受 plan 决策影响；必须使用首次 roll、任何 policy 行动前的骰面，并说明使用哪一侧及如何固定 planSide。DiceType 是元素/Omni 类别，不是点数骰，见 [enums.ts](../../../../packages/typings/src/gen/enums.ts#L25-L36)；“和值档”若指枚举求和没有游戏含义，若指有效骰或元素计数则需给公式。seen/unseen 原始胜率差还会混入 matchup、seat、元素层分布和证据池大小；证据池越大，seen 覆盖自然越广。15 格和稀有度阈值若看过 `V/H` 结局后选择，也会产生选择偏差。应在 plan×matchup×seat×dice-stratum 内比较后按预注册权重合并，报告各类样本量与 n/a，更适合作为描述性 robustness，而非直接识别过拟合。

10. **`K<32 只报区间不报点估计`没有统计依据（单格对局数、G1/G3 报告规则、代价）。** G1 不是方差类读数；小样本下 percentile/bootstrap 区间往往更不可靠，隐藏点估计不能修复覆盖率或功效。`K` 指每 cell、每 plan、每 matchup 还是有效 seed 数也未统一。`SE=0.5/√K` 只是独立有界 0/1、`p=0.5` 下的规划上界，不是相关局或 seatPairs 下的通用 SE。应以有效 seed 簇数、规则匹配数、MDE/功效和区间覆盖率决定可报告性；不足时报 n/a，或给“描述性点估计＋不确定度＋不足警告”，而非只给区间。

### 其他需要修正的问题

11. **`μ−λσ` 的单位不一致（评级与区间、G3、三方口径的关系）。** 若 `μ` 是 Glicko rating，而 `σ_seed` 是胜率标准差，二者不能直接相减；预固定 `λ` 不解决量纲。应先转换到统一目标尺度，例如固定对手分布下的期望得分，再定义风险效用和 `λ`。
12. **现设计只能支持更弱的结论（Problem、泛化性读数、不能得出的结论）。** 每模型×代通常只有一个 plan，混合 authoring sampling、prompt、上一代 plan、证据子样本和对手；没有独立 author/reflect replicates，只能结论到“该次生成 plan 在未见 seed 上的表现”。`H` 也不支持对新 opponent、matchup 或版本的泛化。模型级结论需独立生成重复实验，并将作者抽样作为另一层随机效应或重采样单元。
13. **备选方案的排除理由过强（Alternatives considered）。** 除独立 seed 问题外，“方差没有对应回权公式”也错误。同一权重可以估计 `E[Y]` 和 `E[Y²]`，从而估计总体方差；真正困难是权重、覆盖/包含概率和设计推断，不是二阶矩无法回权。可以排除当前实现，不能以这个绝对理由排除整类方法。
14. **证据预算结论与轮换规则相反（种子池隔离、代价）。** 前文明确证据是上一轮评级对局，代价一节却说证据须独立新增。按轮换，新增成本是持续打 `V`、保留 `H`，以及为正确测 G2 可能需要的冻结 plan 重跑，不能按“`E` 必须独立新增”计算预算。
15. **PRNG 校验还需修改默认生成器并固定派生规范（种子派生）。** `randomSeed()` 当前包含 0，见 [random.ts](../../../../packages/core/src/random.ts#L24-L29)；若只在初始状态增加合法区间校验，默认开局会有极小概率随机失败。32 位 `H` 到 `[1,M−1]` 的确切转换也要固定；只写“fmix32 或 splitmix32”不足以保证同 `deriveVersion` 可复现。
16. **`deriveVersion` 更换后“一律不可同表”过强（种子派生、执行顺序）。** 它当然是逐 seed 重放和共同随机数配对边界；但若目标随机分布、引擎和赛程不变，新旧批次的均值或评级不必然统计不可比，只是不能按同 seed 配对，并需正确处理不确定度。是否禁止合并应按估计目标是否改变论证。
17. **固定偏移预测读数存在训练和测试混用（Problem、测量记录）。** [rng-b-dice.ts](../../../../packages/gi-agent/temp/rng-b-dice.ts#L275-L300) 在同一批 4000 对相邻种子上拟合固定偏移并评估命中率，因此 78.79% 和 11.05% 是样本内表观可预测性，不是独立测试读数。相邻种子的代数结构仍然存在，但这两个数字应在不相交种子区间上重新训练和测试。

### 已核实且应保留的内容

- 单局 `randomSeed=seed`、牌堆 `seed+1/seed+2` 的现状与代码一致，见 [runner.ts](../../../../packages/gi-agent/src/sandbox/runner.ts#L101-L105) 和同文件[初始状态构造](../../../../packages/gi-agent/src/sandbox/runner.ts#L124-L134)。
- minstd、`%8` 骰面及种子 0 不动点问题与代码一致，见 [random.ts](../../../../packages/core/src/random.ts#L20-L32) 和 [mutator.ts](../../../../packages/core/src/mutator.ts#L375-L383)。
- 三个 ISMCTS 入口确实把 `shuffleSeed` 错放在初始 config 顶层，而引擎读取的是 `deck.shuffleSeed`，见 [run-ismcts-self-play.ts](../../../../packages/gi-agent/src/mcts/cli/run-ismcts-self-play.ts#L318)、[run-ismcts-gen-vs-gen.ts](../../../../packages/gi-agent/src/mcts/cli/run-ismcts-gen-vs-gen.ts#L290) 和 [run-ismcts-benchmark.ts](../../../../packages/gi-agent/src/mcts/cli/run-ismcts-benchmark.ts#L196)。
- 默认 `randomSeed` 走 `Math.random()`，见 [state.ts](../../../../packages/core/src/base/state.ts#L67-L77)。
- `E_r=V_{r-1}` 的当代隔离方向与 `own-generations` 兼容；共同随机数可作为降方差工具保留，但不能写成可比性的必要条件。

### 建议处置顺序

1. 先补全种子规范：搜索和策略随机源、确切哈希算法与编码、派生值清单、碰撞处理、默认生成器的合法范围。
2. 保留 `E_r=V_{r-1}` 轮换并修正成本分析；`H` 只做一次预注册最终分析。
3. 重写 G2 为“同一冻结 plan 在证据与全新 seed 上的独立重跑”，使用独立 cluster bootstrap。
4. 将 G1 降级为条件关联稳定性，或改用规则消融；删除当前复现判据和全局标签置换。
5. 为 G3 指定可识别的模型并分离有限 `K` 噪声；在此之前只报描述性读数。
6. 为 Glicko-2 单独实现保留 seed 簇的评级重采样管线，不把现有 spinning-top bootstrap 当作可复用实现。
7. 将最终结论限定到 plan 级、seed 级泛化；若要讨论模型级能力，增加独立生成重复实验。

### 审阅依据与限制

本轮核查了当前工作区的引擎、批跑、证据组装、评级导出与探针实现，并由两路独立审阅交叉检查。关键事实均以现行源码和 contracts 核对；本轮没有独立重跑临时探针中的全部数值，也没有修改任何运行时代码。
