# Agent Note: 路线 A：门控搜索（Gated Search）P0 设计

Status: archived —— 封印（原 implemented，按复核 G3 降级，正文冻结）；已落地；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

- 状态：**P0 已实现；2026-09-30 起暂停**（用户裁定）；分支 `route-a-gated-search`
- **暂停时的终审读数**（两批零 LLM 验证，`output/route-a-gate-ab{,-ab2}-20260930/REPORT.md`）：
  P0（250ms 预算 + 三触发）门控侧 ΔWR −29.2pp（搜索=净伤害，机制 = 预算 100% 截断 + HP 叶值无信息）；
  P1 预算修复后 ΔWR 单调回升 −29.2 → −20.8 → **−8.3pp @5000ms（与纯树对照臂完全同值）**
  ⇒ 搜索框架洗清、增量效应与零不可分；**瓶颈定格在叶值质量**（topQ 中位 0.500、访问近均匀，
  dets 6–8 也分不开候选）。**复活入口 = 先接合格叶值**（neural leaf / StateEvaluator 折算），
  验收判据 = topQ 分布离开 0.5、访问分布离开均匀；触发面只留 `tree_fallback`（低伤害默认），
  叶值合格后再逐个放开 `under_threat` / `lethal_line`。
- 范围：`packages/gi-agent/src/runtime/plan-oneshot/search-gate.ts`（触发判据）、
  `plan-player-io.ts`（执行编排 + trace）、`src/mcts/heuristic-leaf.ts`（共享叶值）、
  `batch-runner.ts` / `cli/run-plan-batch.ts`（配置通道）
- 上游结论：方案 B（intent script）终审 + 探针报告
  `output/option-seq-probe-20260930/REPORT.md`；骨架臂报告
  `output/option-seq-skeleton-20260930/REPORT.md`
- 相关：`docs/plans/2026-09-30-intent-option-sequences.md`（方案 B：表达层）

---

## 1. 动机（一段话）

方案 B 把"表达力"这条线走到了终点，但两批实验给出的是同一个结论：**瓶颈不在表达力，而在可达性与取舍**——
探针批里 6/6 手写脚本一旦被强制就合法（意愿问题不是能力问题），骨架臂里脚本进得去、也常推进，但
`step_miss` 远高于 `checkpoint_fail`（145/210 集中在"该决策点同型合法动作一个都没有"）。这类"选哪一拍兑现、
要不要现在拼、这一拍该不该收"的取舍，**不是靠再给作者一种写法能解决的**：它是搜索问题。
路线 A 因此不新增任何 schema、不要求 LLM 写任何新东西：**决策树仍是主干**，执行期只在少数高风险决策点
调用引擎精确 ISMCTS（`src/mcts/ismcts.ts`），让搜索结果接管该点。

## 2. 架构

```
                  ┌──────────────────────────── PlanPlayerIO（执行期）────────────────────────────┐
notify(PbViewState)│  规则链扫描 → 命中/兜底（树的选择，归因逐字不变）                              │
                   │        ↓                                                                     │
                   │  shouldTriggerSearch(事实, 开关)   ← 纯函数（search-gate.ts，零副作用）      │
                   │        ↓ fire                                                                │
                   │  ismctsSearch(内部 GameState, side, hpLeaf, {config, seed})                  │
                   │        ↓ bestActionIndex（VALID slate 下标）→ validActions[idx].index（RPC 下标）│
                   │  搜索结果接管本点的动作选择；树照常做归因与计数                                │
                   └──────────────────────────────────────────────────────────────────────────────┘
```

- **触发判据与执行编排分离**：判据（`shouldTriggerSearch`）是纯函数，输入全是就地可算的事实
  （方法名、回合数、候选里有没有 `declareEnd`、有没有斩杀候选、`opp.threat.lethal`、规则链是否全未匹配），
  因此可单测、可在文档里逐条对账；编排（拿 state、跑搜索、异常兜底、落 trace）全在 `plan-player-io.ts`。
- **内部 `GameState` 通道**：RPC 边界拿到的只是暴露视图（`PbViewState`），而 `ismctsSearch` 需要**内部**
  `GameState`（引擎精确转移）。通道复用既有约定：`SandboxRunner.runOne` 已构造
  `gameContext = { data, stateProvider: () => game.state }` 并对两侧 IO 做 **duck-type** 的
  `attachGameContextIfSupported`（`src/sandbox/runner.ts:127`）。`PlanPlayerIO` 因此只新增一个
  `attachGameContext(context)`（与 `PolicyPlayerIO` 同一签名），**零调用点改动**即接上通道
  （batch-runner 走 `SandboxRunner`）。没有通道时门控搜索**静默降级**：树照常决策 + trace note。
- **索引口径**：`ismctsSearch` 的 `bestActionIndex` 索引的是 `legalActions(state)` 的 **VALID** slate，
  而 RPC 的 `actions[]` 含 DISABLED 项 ⇒ 用本类已算好的 `validActions`（同序 VALID 子集）做映射，
  `validActions[idx].index` 才是 RPC 下标。该映射与 `mcts/cli/run-ismcts-benchmark.ts` 的
  `makeIsmctsIo` 逐字同法（既有先例）。
- **叶值**：`src/mcts/heuristic-leaf.ts` 的 `hpLeaf`（HP-ratio），由 benchmark CLI 的局部实现**原样提升**
  为共享模块（benchmark 改为 import，行为不变）——执行期与 benchmark 用同一个叶值，读数才可比。

## 3. 门控触发集（P0）

| 键 | 触发条件 | 默认 | 理由 |
|---|---|---|---|
| `lethal_line` | 任一合法候选的 preview 能斩杀对手出战角色（`previewKillsOpponent` 口径） | **开** | 有斩杀线时"选哪一拍兑现 / 怎么排序"值得精确展开；树只能启发式打分 |
| `under_threat` | `opp.threat.lethal === true`（`threat.ts` 读数） | **开** | 生死抉择（换人 / 收 / 拼），树的条件覆盖不全 |
| `end_decision` | 候选含 `declareEnd` 且 `round >= 2` | **关** | 回合结束节奏点代价最大，但**触发面也最大** ⇒ 先保守，待叠加臂读数再单独开 |
| `tree_fallback` | 规则链全未匹配（树没有意见） | **开** | 树没意见时搜索的边际价值最高，也是 P0 最容易看到增益的点 |

纪律：**只对 `method === "action"`**（opening 四类决策点与 `selectCard` 不触发，与 `script` 同口径）；
逐条独立开关，`reasons` 按固定键序输出（trace `search.gate` 直接对账）；**总开关默认关闭**。

P0 的 ISMCTS 口径：`determinizations = 8`、`simulations = 64`、`timeBudgetMs = 250`（其余项沿用
`DEFAULT_ISMCTS_CONFIG`）；`prior` 与 `opponentDecide` 都用默认值（P0 不接 same-evaluator、不接树先验——
先要"能不能跑、读数可不可信"，再谈先验质量）。seed：显式配置时逐决策点 `+1`（benchmark 同法），
否则取 `GameState.iterators.random`（同局同点可复现）。

## 4. trace 口径

条目级**增量可选键**：

```jsonc
"search": {
  "gate": ["tree_fallback"],   // 命中的触发开关名（固定键序）
  "visits": [6, 6, 5, …],      // 根候选访问分布（下标 = 该点 VALID 候选序）
  "topQ": 0.5,                 // 访问量最高的根候选的均值叶值（HP-ratio）
  "chosenBySearch": true,      // 本条目动作由搜索选定（键省略 = 搜索没接管）
  "agreedWithTree": false,     // 搜索的选择是否与树的原生选择一致（false = 搜索改写了树）
  "dets": 4,                   // 实际跑的确定化数（时间预算触顶时 < 配置值）
  "elapsedMs": 137             // 墙钟耗时
}
```

- **gate 关闭 / 未触发 / 搜索不可用 ⇒ 键省略**：无搜索的 trace **逐字节不变**（回归测试钉住：
  不传 `searchGate` 与传 `{enabled:false}` 的 trace JSON 相等；开启但无触发同样相等）。
- **不新增任何计数字段**：`decisionCounts` / `coverage` / `perRuleHits` / `fallbackRate` 的定义与公式
  逐字不变；搜索读数**从逐条 `search` 键聚合**。`search` **不进** `planStateSignature`（签名是
  `PbViewState` 的函数，搜索记忆不在其中）。
- **树的归因不变**：搜索接管时 `matchedRule`（或 `fallbackUsed` + `fallbackPolicy`）仍写树的结果，
  只有 `chosen` 与返回给引擎的下标变成搜索的选择；`search.agreedWithTree` 记录两者是否一致。
  唯一的例外是**旗标**：`sets` / `setsTurn` 只在规则的动作**真的被执行**时置位，搜索改写动作时
  不置位（避免"旗标置了但动作没做"的含义污染）。

## 5. never-throw 总原则（不变）

搜索路径上的任何异常 / 超时 / 结果越界 / 通道缺失，一律 **不向引擎抛错**：

| 情况 | 行为 | trace |
|---|---|---|
| 没 `attachGameContext` | 树的选择照常返回 | note `search:<reasons>:skipped (no internal GameState: …)` |
| provider / 引擎 / 叶值抛错 | 同上 | note `search:<reasons>:error <msg>` |
| `bestActionIndex` 越界或 `-1` | 同上 | note `search:<reasons>:skipped (search returned root index …)` |
| 时间预算触顶 | 用已完成确定化的结果（`dets` 反映实际值） | 正常 `search` 键 |

## 6. P0 边界（刻意不做）

- **不做**树先验（`prior`）、same-evaluator 对手、neural leaf（`createNeuralLeafEvaluator`）、树蒸馏；
- **不做**跨决策点搜索记忆 / 复用（每次触发独立搜索，`planStateSignature` 不受影响）；
- **不做** plan:batch 的新旗标：实验经 config 文件的 `searchGate` 键传入（见 §7）；
- **不接** plan 型对手侧（门控只装主计划侧；对照实验里对手面必须保持不变）；
- **不覆盖** opening 四类决策点（与 `script` 同口径）。

## 7. 配置通道（实验用法）

`plan:batch` 的 config JSON 顶层新增可选键 `searchGate`（形状校验只判"是对象"，含义默认值由
`resolveSearchGateConfig` 给；`PLAN_BATCH_CONFIG_KEYS` 同步登记 ⇒ 不再报"未知键"告警）：

```jsonc
{
  "planFile": "output/route-a/plans/r0/xyz.json",
  "opponent": { "type": "mirror" },
  "opponentDeckCode": "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA",
  "games": 8,
  "seedBase": 9101,
  "outDir": "output/route-a/ab-20260930/arm-gated",
  "alternateFirstPlayer": true,
  "concurrency": 4,
  "searchGate": {
    "enabled": true,
    "triggers": { "lethal_line": true, "under_threat": true, "tree_fallback": true, "end_decision": false },
    "ismcts": { "determinizations": 8, "simulations": 64, "timeBudgetMs": 250 },
    "seed": 20260930
  }
}
```

对照臂 = 同一 config **删掉 `searchGate`**（或 `"enabled": false`）；两臂 trace 除 `search` 键外应逐字节一致
（这正是 §4 的回归断言要守住的性质）。

## 8. 与 oracle-free 纪律的关系（显式声明）

`docs/oracle-free-harness-metrics.md` 的纪律是：**执行期不得回算 oracle、不得把不可执行期获得的信息
写进计划或反思环路**。本设计的边界：

- 门控搜索**发生在执行期**，输入只有执行期双方可见的量：内部 `GameState` 里的**公开状态**
  （双方角色 HP/能量/附着、场上实体、骰子面、回合数与阶段）——这些本就是玩家视野内的信息；
  `hpLeaf` 不读对手手牌/牌堆，确定化只对**隐藏量**做采样（引擎规则内的合法采样）。
- 搜索**不产出计划、不写反思产物、不改计划文件**：它的输出只有一个"这一拍打哪张"的整数下标，
  落进 trace 供**事后分析**；产物面（plan/anchor/revise）零新增 ⇒ **不是 oracle 回算产物进反思环路**。
- 不可越界的一条：不得用搜索的 `meanQ` 反推"当时应该知道什么"去改写计划文本（那会把不可执行信息
  写进下一次起草的输入）。允许的用法是**聚合统计**（例：`search.agreedWithTree=false` 的点在哪些
  触发下集中、`dets`/`elapsedMs` 的成本量级），用于判断门控集与预算是否值得扩大。

## 9. 风险与后续项

1. **叶值太浅**：`hpLeaf` 只评"这一拍之后谁血厚"，对充能/手牌/骰子无感 ⇒ 平局面上访问分布近乎均匀
   （实测 `visits` 6/6/5/5…、`topQ ≈ 0.5`），搜索的区分度弱。后续：neural leaf（`createNeuralLeafEvaluator`）
   或"树蒸馏"（用树的规则链打分做先验/叶值）。
2. **`prior` 默认 = flat**：树已有的偏好没有被压进先验 ⇒ 搜索可能改写出与树同样合理的另一拍
   （`agreedWithTree=false` 里有一部分是"无差别"而非"更优"）。后续：把首条匹配到的规则的 `then` 匹配的
   候选给高先验（P0 只留接口位）。
3. **对手模型默认值**：`opponentDecide` 默认值 = declare-end 保守对手 ⇒ 搜索高估自己"随便打都行"。
   后续：same-evaluator 贪心对手（P1）。
4. **成本**：每触发点 = K×N 次引擎转移（P0 约 250ms 上限）。触发面一旦放大（如打开 `end_decision`），
   单局成本线性上升 ⇒ 需要按 `dets`/`elapsedMs` 做预算门控（或按点价值降级预算）。
5. **确定性**：seed 取自 `iterators.random` 时，同局可复现；但**跨并发/跨臂**的对局数不同会改变
   `iterators.random` 的推进 ⇒ A/B 对比必须同 games 数、同 seedBase（与既有实验纪律一致）。
   另有一条实测口径：**时间预算一旦触顶，`determinizationsRun` 会随机器负载变化** ⇒ 搜索结果
   不再"同 seed 同结果"（同一 seed 在高并发下可能少跑一两个确定化而换拍）。因此
   （a）要做可复现的对照实验，把 `timeBudgetMs` 设到不 binding（或按 `dets` 逐点核对是否触顶）；
   （b）读 `search.dets` 与配置值的差额即可判断该点是否被预算截断。

## 10. 验收（P0 已过）

- `search-gate.test.ts`：四条触发正反例、`method` 覆盖面、逐条开关独立、默认值（①②④ 开 / ③ 关）、
  配置解析默认值与覆盖（10 例）。
- `plan-player-io-search.test.ts`：gate off 逐字节回归（含"开启但无触发"）、无通道/ provider 抛错 /
  state 畸形 / 叶值抛错四种 never-throw、同 seed 确定性（剔除墙钟）、`agreedWithTree` 真假两态
  （分歧态用固定 seed 扫描 + 一致性断言；一致态用"把树的选择钉到搜索结果上"+ `under_threat` 触发路径）、
  1 HP 斩杀局面下 `lethal_line` 触发且接管选择落在伤害类动作（10 例）。
- `pnpm exec tsc --noEmit` 本包 0 错误；`vitest run src/runtime/plan-oneshot src/mcts` 全绿。
