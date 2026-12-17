# V3 对局策略审查与改进方案

审查日期为 2026-12-14。本文覆盖 plan-oneshot V3 单线演化。文中新增的执行模式、路由字段和采纳规则均为提案。

[交互图表](./v3-review.html) · [512 对逐局数据](./v3-pairs.csv) · [V3 离线验收说明](./v3-offline-integration.md) · [消融与封存池盲测记录](../../../docs/records/implemented/testing/2026-12-16-v3-strategy-ablation-and-heldout-readings.md)

## 结论与建议

当同一副牌面对不同对手需要更换首发、留牌和获胜路线时，V3 先定稿 General、再写增量 Single 的流程可能限制模型表现。最明确的限制是 Single 无法直接声明无条件的对局默认首发。部分提示词对规则优先级的描述也可能让模型误判哪些动作能够生效。

建议保留通用策略，先修正提示词并加入逐对手的 General 对照，再试验让模型为已知对手独立起草整套策略。每个对手都可选择沿用通用策略、局部覆盖或独立执行。未识别的牌组继续使用 General。

离线重放中，一份历史 Single 令胜率下降 9.4 个百分点，另一份提高 1.6 个百分点且区间跨零。现有数据只覆盖一个固定对手，足以说明需要验证特化收益，尚不足以量化架构对模型成绩的普遍影响。

## 一、区分两类打法差异

| 场景 | 例子 | 适合的决策位置 |
| --- | --- | --- |
| 对手牌组不同 | 对快攻需要立即争夺场面，对慢速牌组可以先充能再爆发 | 在开局前按对手牌组选择主要获胜路线 |
| 牌组相同，起手或局势不同 | 有关键充能牌时抢爆发，关键角色倒下后转入备用路线 | 当前策略根据手牌、骰子及公开局势切换意图 |
| 牌组相同，对手操作不同 | 同一牌组有的对手抢攻，有的对手保留资源 | 根据已观察的行为转线，不以隐藏的操作者身份路由 |

以重云、申鹤、雷电将军为例，重云首发抢攻与雷电将军首发充能可能连带改变留牌、重投、切人时点和前两轮技能顺序。只替换一个行动可能破坏整条路线。这个例子用于说明策略依赖，最优路线仍需逐对局验证。

## 二、当前机制与风险

### 起草和路由

单线 V3 先以未知对手起草通用层 General，再按训练对手的牌组码去重，为每个牌组起草一份特化层 Single。模型能看到通用层结构和开局等公共段，并可按需读取全文。提示词要求只写特化增量。运行时对手牌组码必须精确匹配才会启用 Single。

```mermaid
flowchart TD
    A[己方牌组] --> B[定稿 General]
    B --> C[按不同训练牌组起草增量 Single]
    C --> D{对手牌组码精确匹配}
    D -->|命中| E[两层意图分别推进并合并行动规则]
    D -->|未命中| F[仅运行 General]
    E --> G[评估完整组合]
    F --> G
    G --> H[决定是否采纳整份候选]
```

源码见[起草顺序](../src/runtime/plan-oneshot/evolution/v3-actors.ts#L1343)、[对手去重](../src/runtime/plan-oneshot/evolution/v3-actors.ts#L329)和[路由函数](../src/runtime/plan-oneshot/portfolio.ts#L120)。[种群流程](../src/runtime/plan-oneshot/evolution/v3-population-cycle.ts#L1591)先选 General，再在周期末或末代刷新 Single。下文采纳统计只覆盖两条单线。若后续引入独立特化模式，种群流程在演化期间只评估 General、周期末才刷新 Single 的做法也可能导致选出的通用层与独立路由组合脱节。

### 五项审查发现

| 发现 | 已核实的行为 | 潜在影响 |
| --- | --- | --- |
| 首发受限 | [跨层校验](../src/runtime/plan-oneshot/rule-chain.ts#L618)要求有效条件、带有 `counterfactual:` 的依据及对 General 首发的比较。[起草入口](../src/runtime/plan-oneshot/cli/run-plan-author.ts#L1165)会拒收违规草稿 | 路由已确定对手时，模型仍需额外条件才能改写默认首发 |
| 优先级表述不一致 | [交互协议](../src/runtime/plan-oneshot/prompts/v3-author-symmetric-layers-harness.md)和[起草提示](../src/runtime/plan-oneshot/cli/run-plan-author.ts#L806)把 Single 描述为整体优先，[分层纪律条款](../src/runtime/plan-oneshot/prompts/decision-discipline.layers.md#L3)仍写 Single 整体遮蔽 General；[重写协议](../src/runtime/plan-oneshot/prompts/rewrite-system-v3.md#L28)把悬空锚点误写为静默退到链尾，而[执行链](../src/runtime/plan-oneshot/rule-chain.ts#L354)实际会直接丢弃该规则；[反思补丁协议](../src/runtime/plan-oneshot/prompts/harness-patch-reflect.md#L243)给出的 Single `revise_opening` 示例缺少 `when` 与 `counterfactual:`，按 V3 校验会被拒收。此外[执行链](../src/runtime/plan-oneshot/rule-chain.ts#L313)将 General 活跃意图排在未指定插入位置的 Single 普通规则之前 | 模型预期会执行的抢攻或防守规则可能没有机会生效，或按示例写出无效草稿与补丁 |
| 两层意图同时推进 | [意图槽](../src/runtime/plan-oneshot/plan-player-io.ts#L3420)分层维护。[动作提交](../src/runtime/plan-oneshot/plan-player-io.ts#L3505)推进所有活跃意图的动作计数 | 某层即使没有选中动作，也可能耗尽意图的动作窗口 |
| 起草顺序偏向复用 | Single 可自建意图网络，但[起草要求](../src/runtime/plan-oneshot/prompts/v3-author-symmetric-layers.md)强调只对已定稿 General 做增量修改 | 模型可能沿用首发与资源分配，只调整局部反应。锚定效应的大小尚待实验 |
| 采纳作用于完整组合 | [演化循环](../src/runtime/plan-oneshot/evolution/v3-cycle.ts#L93)在当前证据池比较父子方案。[采纳闸](../src/runtime/plan-oneshot/evolution/v3-gate.ts#L517)先判断合并训练结果，再要求各公开参照无显著退化且配对均值不为负（见[退化判据](../src/runtime/plan-oneshot/evolution/v3-gate.ts#L419)） | 10 个等权对手中仅一组提升 20 个百分点，总分只提升 2 个百分点。能否检出还取决于配对差值分布和样本量 |

### 最小用例验证

不带 `insertBefore` 时，按下列顺序尝试满足条件且动作合法的规则。普通规则包括当前阶段规则和全局规则。

| 顺位 | 默认双层执行 | 开启 V3 |
| --- | --- | --- |
| 1 | Single 活跃意图 | Single 活跃意图 |
| 2 | Single 普通规则 | General 活跃意图 |
| 3 | General 活跃意图 | Single 普通规则 |
| 4 | General 普通规则 | General 普通规则 |

将 Single 普通规则锚定到 `intent:develop:100` 后，General 的 `develop` 激活时，该规则插入对应位置。切换到其他意图时，该规则从当次链中消失。首发、换牌走[开局决策逻辑](../src/runtime/plan-oneshot/plan-player-io.ts#L3053)，不适用这张行动顺序表；重投走[重投逻辑](../src/runtime/plan-oneshot/plan-player-io.ts#L3250)，任一层声明 `intentIds` 时会先按层序尝试两层的意图绑定重投，再按层序尝试两层的无作用域重投（General 的意图绑定重投会优先于 Single 的普通重投）；阵亡补位（[onDefeatChooseActive](../src/runtime/plan-oneshot/plan-player-io.ts#L3040)）与选牌（[selectCard](../src/runtime/plan-oneshot/plan-player-io.ts#L3312)）同样按层序独立尝试。

以 General 的重云首发为基准，Single 改为雷电将军并提供对照理由时，缺少 `when` 和仅写 `round >= 1` 均被拒绝。指定己方关键手牌或公开对手角色状态的测试条件通过了跨层校验。通过该项校验仅说明条件形式被接受，无法保证实战可达。

## 三、固定对手的配对重放

### 实验设计

使用本地归档 `packages/gi-agent/output/v3-formal-multigen-crn32-20261206-153626`。模型为 DeepSeek Flash，游戏版本为 `v4.0.0`，己方为重云、申鹤、雷电将军，对手为冻结的 `train` 方案 `d2ab02ed1480`。mental 和 tool 分别对应历史起草时禁用与开放开局干跑沙盒（`--v3-sandbox`，受限额约束、不提供完整对局推演）的两份方案。本次重放未重新调用模型。

| 历史方案 | General ID | Single ID | 组合实际首发 |
| --- | --- | --- | --- |
| v3-mental | `13acce58ee98` | `69d527fb2362` | 重云，256 局 |
| v3-tool | `b8de1ee39799` | `6145c3dce990` | 雷电将军，256 局 |

两条单线均保留了初稿。对每份方案取 E0 至 E7 的 128 个不同种子，每个种子交换两座。固定 General、对手、版本、种子和座位，分别启用与移除 Single。每份方案得到 256 对结果，合计重放 1,024 局。原组合的 512 局胜负及回合数与归档逐局吻合。公开参照与训练对手难度可能不同，因此只做同对手配对比较。

### 结果

| 方案 | 仅 General | 原组合 | 加入 Single 后的胜率差 | 95% 配对区间（百分点） | 转胜 / 转负 / 不变 |
| --- | --- | --- | --- | --- | --- |
| mental | 83/256，32.4% | 87/256，34.0% | +1.6 个百分点 | −3.5 至 +7.0 | 26 / 22 / 208 |
| tool | 79/256，30.9% | 55/256，21.5% | −9.4 个百分点 | −16.0 至 −3.1 | 27 / 51 / 178 |

两份 Single 的换牌、首发、重投均为空，完整继承 General。两份 Single 的普通规则均已写明 `insertBefore: "global:<p>"`（mental 4 条、tool 7 条；其中 tool 规则 12 锚定的 `global:24` 在 General 中不存在，按规则插入 `global:25` 之前），未出现无锚点普通规则被 General 活跃意图挡住的情况；两层均包含带 `horizon.max` 的意图。mental 的 Single 命中 690 / 8,629 次，占 8.0%。tool 命中 2,410 / 8,413 次，占 28.6%。分母仅计已命中行动规则，排除非行动决策及兜底。tool 的 `lodia_race` 意图中优先级 10 的普攻规则命中 830 次，值得单独消融。现有结果不能将净减少的 24 胜归因于这条规则。

### 历史修订采纳

每条单线经历 7 次修订。14 次提案中，12 次证据不足，2 次判定退步，采纳 0 次。没有提案在训练池中达到采纳要求后因公开参照退化被拒。mental 第 7 轮子方案在 32 局中多赢 5 局，历史闸记录的差值为 +15.6 个百分点，区间从 0 到 +34.4，仍保留父方案。

历史裁决比较整份父子方案，可能同时修改两层。上表只比较同一父方案是否启用 Single。两者回答的问题不同。历史实验只有一个训练对手，无法用它验证多对手合并造成的影响。

### 数据复核与边界

1. 在归档的 `out/v3-mental` 和 `out/v3-tool` 下读取 `author/plans/` 中的初稿及 `inputs/ref-train.json`。E0 使用 `r0/evidence/runs/train/summary.json`，E1 至 E7 使用各轮 `parent/runs/train/summary.json`。历史裁决见各轮 `gate.json`。
2. 按 CSV 的 `arm`、`seed`、`seat` 配对。将 `general_plus_single_win` 减去 `general_win` 得到 `delta`。每组 256 行，差值均值乘 100 即胜率变化的百分点数。两组均无平局。CSV 带 UTF-8 BOM 且按 `evidence_round` 从 7 到 0 排列；其中 `action_decisions` 列实际统计的是已匹配到的行动规则数（不含兜底与非行动决策，与上文分母一致）。
3. 每份方案各自初始化 Python `Random(20261214)`，按 CSV 首次出现顺序排列 128 个种子，每次调用 `choices(..., k=128)` 有放回地抽取 128 个种子，每个种子包含两座。重复 20,000 次，排序后取从零开始的第 500 和 19,499 项（若改用 `choice` 或 `randrange` 逐次抽样，`tool` 上界会按 1/256 步长偏移至 −2.7 个百分点）。区间反映固定方案在该对手下的种子波动。本文按种子聚类抽样；现行[采纳闸统计](../src/runtime/plan-oneshot/plan-gate.ts#L434)将 `(seed, seat)` 展平为独立条目抽样，后续改闸时需统一抽样单位。
4. 本次使用历史证据池，未使用封存池。两个样本来自同一模型、同一己方牌组和一个对手。不能据此推断工具本身的效果、重新起草的波动或独立策略对其他卡组的收益。

## 四、拟议设计

### 先制定对局计划，再决定复用范围

模型先独立写出该对局的获胜条件、默认首发、换牌与重投、前两轮资源安排、转线信号和关键角色倒下后的备用路线，再对照 General 选择复用方式。遇到不同起手时，优先用现有的[意图状态机](../src/runtime/plan-oneshot/intent-machine.ts)表达分支。通过 `entry_when` 选择入口，用标志记录已选路线，用 `interrupt_when` 和 `next` 明确退出与交接条件。

```mermaid
flowchart TD
    A[已知对手的独立战术分析] --> B{与 General 的差异}
    B -->|无需特化| C[仅 General]
    B -->|局部改动| D[增量 Single]
    B -->|首发或获胜路线整体改变| E[独立 Single]
    C --> F[同对手同种子双座比较]
    D --> F
    E --> F
    F --> G[逐对手选择并冻结路由]
    G --> H[组合回归与独立评级]
    I[未识别牌组] --> C
```

| 拟议模式 | 开局与行动 | 未命中时的处理 |
| --- | --- | --- |
| `general` | 仅加载 General | 使用 General 的兜底策略 |
| `overlay` | 保留双层链，允许有依据的对局默认首发 | 按各决策点的合并规则继续尝试 General |
| `independent` | 加载完整 GamePlanV2，由 Single 控制换牌、首发、重投、阵亡补位、意图、行动与选牌 | 使用自身兜底，不启动 General 意图。公共规则只通过显式复用引入 |

以下为路由结构草案，省略实际牌组码与标识。现行 [PlanPortfolioV1](../src/runtime/plan-oneshot/portfolio.ts#L59) 的 `singles` 为数组而非对象映射，下文仅示意目标路由关系；落地时需明确是在数组项上扩展可选 `mode`（`mode: "general"` 时可省略 `planRef`）还是升级为新版清单。现行加载器还不支持此字段。

```json
{
  "singles": {
    "matchupA": { "mode": "overlay", "planRef": "single.A.json" },
    "matchupB": { "mode": "independent", "planRef": "single.B.json" },
    "matchupC": { "mode": "general" }
  }
}
```

建议通过新版清单或显式实验开关启用。旧清单继续保持原有执行顺序。新模式纳入行为指纹（同步更新 `computePortfolioId` 与 `executableContentIdOf`）、缓存、静态回放（[plan-replay.ts](../src/runtime/plan-oneshot/plan-replay.ts)）与日志，避免相同规则在不同执行模式下被当作同一策略，并防止独立模式在补丁回放验证时被误拼入 General 链。独立模式拒绝指向 General 的插入锚点，缺少必需段时在装载期报错。所有模式都禁止读取对手隐藏手牌。

### 对局采纳与回归

1. 初稿阶段同时评估 General 与候选特化，保存逐对手的胜负翻转、首发分布、前两轮关键动作、意图中断及跨层未执行的原因。
2. 只改一份 Single 时，验证 General、路由及其他 Single 的行为指纹未变，优先在目标对手上做配对比较。证据不足时按预先确定的预算追加独立训练种子，预算耗尽则保留原方案。追加复核种子应采用在预注册 `E_r` 内两阶段切分（参考[种群快筛与确认流程](../src/runtime/plan-oneshot/evolution/v3-population-cycle.ts#L41)先跑前段，证据不足再补跑到 `E_r` 上限），或显式扩展 `seed-pools/1` 增加预注册复核池，不破坏既有轮换与防碰撞校验。
3. 变更 General、共享规则或路由时重测所有受影响的对手。合并各路由赢家后做完整回归，检查最弱对局和公开参照。预先固定多候选比较和追加抽样的判据，避免反复抽样直到通过。
4. 只用训练证据作选择。保留[种子池隔离和轮换](../src/runtime/plan-oneshot/seed-pools.ts#L21)，当轮评级数据不回流当轮修订，封存池只做冻结后的最终评估。

## 五、实施顺序与验收

| 优先级 | 改动 | 验收条件 |
| --- | --- | --- |
| P0 | 对齐起草、交互、反思与重写提示词 | 相同冲突样例在提示示例、执行器与回放中获胜规则一致，覆盖普通规则、未激活锚点、重写协议（悬空锚点丢弃而非退到链尾）、反思补丁 `revise_opening` 示例及分层纪律条款 |
| P0 | 试验对局默认首发，保留对照理由 | 已命中牌组可直接选择不同首发，条件例外优先；静态校验要求若存在无条件默认首发条目，必须位于 `chooseActive` 数组末尾且至多一条。旧模式不变，隐藏字段仍被拒绝 |
| P0 | 增加 General 对照 | 每个命中对手都有同种子、同座位的净增益和翻转数。负收益初稿可退回 General |
| P1 | 支持独立执行和逐对手采纳 | 独立模式无 General 意图推进或隐式接管（含阵亡补位不回落 General），且静态回放（`plan-replay`）与执行器行为一致。局部修订不改变其他路由，修改共享策略触发回归 |
| P1 | 对证据不足的候选安排复核 | 追加样本来源、上限、停止条件可审计，符合 `seed-pools/1` 隔离与防碰撞校验，并统一按种子聚类抽样口径。额度用尽后有确定裁决 |
| P2 | 允许自主选择共享范围并验证局内转线 | 同一对手下可观察到不同起手路线和退出条件，分别报告泛化、特化与适应表现 |

### 等预算消融实验

| 组别 | 设置 | 主要比较 |
| --- | --- | --- |
| A | 当前 V3 | 对照组 |
| B | A 加提示词修正 | B 与 A 比较执行规则表述的影响 |
| C | B 加对局默认首发 | C 与 B 比较首发限制 |
| D | 完整独立 Single，保留通用层供未知对手使用 | D 与 C 比较独立起草和执行的合计效果 |
| E | 允许模型自主选择三种模式 | E 与 C、D 比较自主选择的收益与成本 |

各组固定模型、工具权限、可见信息、总生成预算、训练对局数及测试种子，重复多次独立起草。覆盖打法差异大和差异小的己方牌组，事先确定分组。第一轮保持采纳规则一致，第二轮单独比较逐对手采纳和整组采纳，避免同时改动多个因素。

分别报告已知对手新种子、同牌组不同操作者和未见牌组的配对胜率差、区间、最弱对局、实际费用及无效方案率。同步检查开局和前两轮动作是否真的分化。若需区分起草锚定与执行干扰，可追加一组先独立分析、最终仍编译为增量规则的对照。只有多次起草的结果稳定、未知对手表现符合预设回归要求且成本可接受时，再考虑更改默认模式。
