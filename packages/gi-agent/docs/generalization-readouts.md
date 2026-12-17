# 泛化性读数：G1 规则复现率与 G4 骰面组成位移

本文是这两个读数的**现行口径**（字段、判据、样本不足的处置）。设计来源与审阅意见见 [proposed 记录](../../../docs/records/proposed/testing/2026-10-31-tournament-randomness-sampling-and-generalization.md)；实现是纯函数模块 + 同目录单测，不含 IO 与管线编排。

## 模块与产物

| 读数 | 模块 | 输入 schema | 报告 schema |
|---|---|---|---|
| G1 规则复现率 | `src/runtime/plan-oneshot/generalization-stats.ts` | `plan-generalization-input/1` | `plan-generalization-stats/1` |
| G4 骰面组成位移 | `src/runtime/plan-oneshot/dice-stratum.ts` | `plan-dice-stratum-input/1`（输入旁档；**兼容** `plan-dice-stratum/1` 的旧/手写 sidecar，两者字段一致） | `plan-dice-stratum/1`（报告带 `policy` / `adjusted` / `raw` / `units`） |

两个模块都从 `src/runtime/plan-oneshot/index.ts` 导出，供 CLI 薄壳与离线复算共用。输入解析器（`parseGeneralizationInput` / `parseDiceStratumInput`）形状不对就返回 errors，不静默清洗、不补默认值。

## 输入生产者与 CLI

逐局输入不再手写：`src/runtime/plan-oneshot/generalization-input.ts` 从既有批次目录（递归找含 `summary.json` 的格目录，兼容 `<pair>/<di>-<dj>/` 与 `battles/<pair>/<env>/<cell>/` 两种归档形态）生产逐局行，CLI 薄壳是 `pnpm run plan:generalization`（入口 `src/runtime/plan-oneshot/cli/run-plan-generalization.ts`）。

**G1 的逐局标签只来自 trace。** `matchedRuleKeys` = 该局该侧 trace 的 `entries[].matchedRule` 经 `formatRuleKey` 得到的键集合（同一局多次命中只算一次）。**不读** summary 的 `perRuleHits`——那是决策点次数，同一局的多次命中已被累加，拿它当二元标签会把同一局重复计成多个样本。summary 只提供 `seed` / `planSide` / `winner`（`winner` 是**胜方座位** 0/1、平局 null ⇒ 局分 0.5，`summary.json` 与 `summary.side1.json` 里同值）。

**G4 的骰面只来自首次 roll。** `initialDice` 只经 `openingDiceOfTrace`（首个 `rerollDice` 决策点的 `decisionView.dice`，即决策前快照）；更早的 `action` 条目、决策后状态、summary 都不参与，取不到就跳过。`elementSet` 从该侧 `trace.deckCodes[side]` 的牌表角色元素推导（defId 编码的百位，解析不出的角色丢弃）。

**分层与池边界原样保留。** `matchup` = **从第一个 `A__vs__B` 段开始**的格目录路径（编码 pair / env / 卡组对位；源根指到 pair、env 或格目录都不塌，没有 pair 段时回落相对路径），`opponent` = pair 名 `A__vs__B` 里的另一侧玩家，`seed` 原样搬运（座次对局仍共享同簇）；`--side 0|1` 决定读 `summary.json` + `plan_trace.json` 还是 `summary.side1.json` + `plan_trace.side1.json`。G4 的 `--evidence` 与评级目录分开生产两组行，证据池只判 seen、其 score 不参与读数。

**跳过即记账。** 缺 trace / trace 不可解析 / perGame 缺字段 / 无首次骰面 / 元素解不出，一律不出行并记进输入旁档的 `producer.skipped`（原因封闭集：`missing-trace` / `unparsable-trace` / `missing-plan-meta` / `no-initial-dice` / `no-element-set`），不拿 0、空键或推断值充数；分母因此可核对。

**池标签是必填口径。** G1 的生产路径必须显式给 `--pool rating|heldout`（不默认）：证据池的结局分不得进 G1 的分母，静默默认会把任意归档批次误标成评级池。G4 不需要该旗标——它的评级池与证据池由 `--evidence` 目录结构分开。

**CLI 产物。** `--out <report.json>` 写报告，并在同目录写 `<out>.input.json`（本次实际输入 + 生产者记账），输入旁档**自带规范 schema**：G1 = `plan-generalization-input/1`、G4 = `plan-dice-stratum-input/1`；不给 `--out` 时报告打到 stdout、不写文件。`--input <sidecar.json>` 可跳过生产、直接读已落盘输入复算（复现路径），G4 的 `--input` 同时接受 legacy `plan-dice-stratum/1` 旁档。输入 schema 与报告 schema 是**两件事**：报告 schema 变动代表读侧判据变了，输入 schema 变动代表生产者/消费者的字段契约变了；两者不再共用一个值（早前共用导致生产者写出的旁档被自己的 parser 拒收）。

## G1：条件关联的 split-half 稳定性

**输入形状。** 每局一行：`gameId`、`seed`、`planSide`、`matchup`、`score`（1 胜 / 0.5 平 / 0 负）、`matchedRuleKeys`，可选 `opponent`（同一 matchup 下有多对手时必填）。

`matchedRuleKeys` 的口径是「该局内该规则至少命中一次」的**逐局二元**标记。`perRuleHits` 是决策点次数，把它当逐局标记会把同一局内的多次命中重复计成多个样本，因此不能互换。

**切半。** 按 seed 簇切 A/B：同一 seed 的座次对局同簇，不拆开。切半由 `splitSeed` 确定性派生（`fmix32` 哈希排序），与输入行顺序无关；两半 seed 数最多差 1。报告的 `split.halfASeeds` / `halfBSeeds` 是簇元数据，供复核与冻结重跑复用同一划分。

**逐规则条件差。**

     Δ = 匹配该规则的局均分 − 未匹配局的局均分

Δ 在预注册层（`matchup × planSide × opponent`）内分别估计，按层局数加权合并；`opponent` 是可选字段，同一 matchup 下有多对手时必须填，否则对手组成差会进入对比。层内任一侧无样本的层不贡献，数量记在 `strataSkipped`。

**复现判据。**

     replicated = 同号(Δ_A, Δ_B) 且 |Δ_A − Δ_B| ≤ Δ_A − Δ_B 自身区间的半宽

区间是两半各自 seed-cluster 百分位 bootstrap（两半独立重采样后取差），因此 `Var(Δ_A−Δ_B) = Var(Δ_A) + Var(Δ_B)` 由重采样自动体现。**不使用 pooled Δ 的区间**：报告里没有 pooled 区间字段，pooled Δ 只用于「另行检验是否非零」（置换 p 值 + Holm 校正）。

**分母规则。** A、B 各至少 `minMatchedPerHalf`（缺省 8）局匹配才进入分母；每半至少 1 局未匹配（`minUnmatchedPerHalf`），否则条件差无定义。未进入分母时 `replicated` 为 `null`（n/a），不是 `false`；`replicationRate` 在无合格规则时为 `null`，不是 0。未进入分母的原因用封闭枚举落在 `eligibility.reason`（`no-games-in-a-half` / `insufficient-matched-games-in-a-half` / `insufficient-unmatched-games-in-a-half` / `no-conditional-contrast` / `bootstrap-interval-unavailable`）。

两侧筛选用到了 A 与 B 的数据，会偏向高频规则。因此另报 `replicationRateByTotal`：按「切半前总匹配数 ≥ 2 × minMatchedPerHalf」这一预注册替代分母算出的复现率。两个数的差就是选择偏差的大小，不做隐藏。

**零分布。** 在预注册层内、按 seed 簇**整体**置换匹配标签（簇内标签向量一起移动，同层同大小簇之间互换），不跨层置换。同一次置换同时给出：

- 每规则 `replicationPermutationP`：复现**指示**的置换 p 值 `(1 + 置换中复现成立次数) / (1 + 有效置换次数)`——它问「同号且差落在自身区间内」有多少可能只由标签噪声产生。不用 `|Δ_A − Δ_B|` 当统计量：两半完全一致时观测差 0 已是最小值，p 会退化成 1；
- 每规则 `pooled.permutationP` 与 `pooled.permutationPHolm`（Holm step-down，跨参与统计的规则）；
- `replicationRateNull`：置换下 `replicationRate` 的均值 / p50 / p95 与观测值的位置。该零分布用**观测到的**区间半宽判复现（区间不逐次重估），只是全局校准读数，不是逐规则显著性检验。

**解释边界（硬约束）。** 规则匹配取决于局面与此前行动，是内生、post-treatment 标签 ⇒ 只能读成「条件胜率关联在未见随机性上的稳定性」，不能读成规则带来的胜率增量。因果效应走预注册 rule-ablation（`rule-ablation.ts`）。报告顶层 `reading` 原样落盘这条边界。

## G4：骰面组成位移

**两处设计修正。**

1. **内生变量**：分层骰面必须是首次 roll、任何 policy 行动之前的快照。reroll 之后（或任何计划决策之后）的骰面已被计划影响。模块只接受显式 `initialDice`；唯一取数适配器 `openingDiceOfTrace` 取 trace 里首个 `rerollDice` 决策点的 `decisionView.dice`（决策前快照），取不到就返回 `null`，不推断、不回填。
2. **DiceType 不是点数骰**：`PbDiceType` 是元素/万能类别（0 = 脱敏、1..7 = 元素、8 = omni），枚举值求和没有游戏含义。分格改用两个可核对的计数轴：可用骰数（face ∈ 牌表元素集 ∪ {omni}）分 5 档 × 万能骰数分 3 档 = 15 格。档位是模块级常量，跑批中不可改；改档位等于改 schema 版本。

**比较口径。** 在 `plan × matchup × planSide` 单元内按 15 格分层：该单元内某局的首回合骰面组合在证据池出现过 = seen，未出现过 = unseen，比较两类的局均分差。

- `adjusted`：按预注册权重（层内局数）合并的 seen − unseen，附 `unitsUsed` / `unitsWithBothArms` / `unitsTotal` / `coverage`；
- `raw`：未调整的原始差，只作描述——它混入 matchup、seat 与骰面组成分布差；
- 每格每侧不足 `minGamesPerArm`（缺省 8）⇒ 该格 `status: "n/a"`、`difference: null`，不写成 0；没有任何格两侧都有样本时 `adjusted` 报 n/a 并给出原因。

不可分类骰面（`unspecified`、`?n`、非骰面字符串）计数在 `input.skippedUnclassified`，不猜成某个元素。

**解释边界。** 证据池越大，seen 覆盖自然越广 ⇒ 本读数只能作描述性 robustness，不能单独归因为过拟合。

## 约定

- 两个读数都只允许在评级池或封存池上计算，不用证据池的结局分（G4 只用证据池判定 seen，不用其 score）。
- 报告是纯函数产物：同输入 + 同 options ⇒ 逐字段相同（RNG 全部确定性派生，`seed` 缺省 20261109）。
- 样本不足一律 `null` + 原因枚举，不用 0 代替。
