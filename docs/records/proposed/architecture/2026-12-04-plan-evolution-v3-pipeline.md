# Agent Note: 决策树多轮演化管线 V3 设计提案

Status: proposed — 单线双速 `V3` 与小种群 `V3-Me` 的四组对照配置已确认，正在按工作包实施；尚无四组实测结论

## Problem

当前 `plan-oneshot` 管线在提示词约束、静态检查反馈、双层 V2 状态机结构与局部修订模式上存在四重阻碍，导致受测模型经过多轮迭代仍难以自主演化出类似人工示例的双轴状态机决策树。本文所指人工示例为 `packages/gi-agent/output/leihe-viewer-compatible/position/plans/ours/liusu/general.r0.json`（雷电将军 1407、申鹤 1107、重云 1104，15 条规则，0 个 phase）。该计划以 R1–R2 的 8 骰与充能流转为主干：共用首步雷神元素战技后，依据手牌是否持有刘苏 `322012` 在树内动态分叉并互斥锁定路线（持刘苏则打刘苏切申鹤开战技凑成 8 骰满能，无刘苏则雷神普攻蓄能），在仙跳墙 `333002` 上设置联合预留骰闸（`dice.total >= 5` 且 `dice.electro+omni >= 3`）确保同回合开出雷神元素爆发，在锁定路线且完成目标后于 R1 主动提前 `declareEnd`，爆发后立即交棒重云 `1104`，并在调和规则中保护核心组件牌。

### 提示词禁令与错位优化目标

现行提示词系统性地把模型推向“铺满反应式规则并花光每回合剩余骰子”，而非构建紧致的多步状态机。在 [author-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/author-system.md) 与 [plan-schema-spec.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/plan-schema-spec.md) 中，提示词明确禁止“为后续动作预留骰子而抬高规则的骰子阈值”，将回合末剩骰 `declareEnd` 一律描述为损失半个回合，并要求撰写低优先级杂牌消耗规则与全卡类逐一覆盖模板；[reflect-system-engine-only.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/reflect-system-engine-only.md) 还将代际 `declareEnd` 占比上升标为保守退化信号。这一方向与 [2026-11-10-decision-value-and-counterfactual-routes.md](../feature/2026-11-10-decision-value-and-counterfactual-routes.md) 确认的“尾盘为消耗剩骰而打出无后续收益的料理与事件牌”属于同一根源。

### 静态检查回注误伤状态机写法

即使受测模型在起草阶段写出与上述人工示例相同的规则链，[fields-lint.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts) 中的 `lintPlan()` 与 `shouldFeedBackLint()` 也会在 `--repair` 重试预算内将其打回改写：

1. **状态旗标永久锁定告警**：[pattern-stats.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/pattern-stats.ts) 的 `probeFlagLatches()` 对所有写入 `sets` 的规则统一报“无复位入口的永久锁定”，无法区分一次性路线分叉锁与状态同步错误。
2. **联合预算闸误判为费用错误**：`p6` 在 2 费仙跳墙上同时检查 `dice.total >= 5` 与 `dice.electro+omni >= 3`，会触发第 4 类 `over` 费用超标提示与 `P4` 的 `doubleDice` 提示。
3. **带费兜底普攻误判为恒真遮蔽**：位于 `p90` `declareEnd` 之前的 `when: [] -> normal_attack` 规则 `p14`，因付费技能在骰数不足时会自动穿透到后续规则，却被第 1b 类规则判为吞掉后续规则链的恒真条件。
4. **忽略副作用差异的克隆与冗余提示**：`p7` 雷神爆发与 `p8` 申鹤爆发均设置 `sets: ["burst"]`，而 `p9` 重云爆发不设置该旗标，`P2` 克隆家族检测未把 `sets`/`setsTurn` 纳入区分；`P3` 编号冗余提示也与状态机显式锚定角色或手牌的写法冲突。
5. **交棒换人缺少血线限制**：`p10` 爆发后固定切换重云仅检查 `alive == true`，触发 `reachability` 主动换人缺 HP 下限告警。

### 双层 V2 状态机与迭代接口的结构空缺

在 V2 形态、双层组合与多轮迭代联合运行时，当前代码存在五处结构限制：

1. **反思阶段未注入 V2 规则说明**：[plan-prompts.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/plan-prompts.ts) 中的 `reflectSystemPrompt()` 把 `strategyForm` 固定写为 `"v1"`，导致反思阶段模型看不到 [mesh-v2-spec.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/mesh-v2-spec.md) 的状态机规则。
2. **双层意图归因键缺少层前缀且无法精细修补**：[rule-key.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-key.ts) 规定 `intent:<intentId>:global:<priority>` 与 `intent:<intentId>:script:<k>` 不带 `general:` 或 `single:<label>:` 前缀，[harness-patch-reflect.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/harness-patch-reflect.md) 因此禁止在双层组合模式下对意图局部规则执行单条 `revise`/`remove`；[plan-patch.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-patch.ts) 的 `patchAnchorIndexOf()` 也直接按 `intent:<intentId>` 索引，两层使用同名意图时会发生索引碰撞。
3. **单层优先级直接压过公共活跃意图**：[rule-chain.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-chain.ts) 固定按 `single.script -> single.local -> single.floor -> general.script -> general.local -> general.floor` 拼链，且 [intent-machine.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/intent-machine.ts) 为两层维护互不可见的 `IntentSlotState`，Single 层未加锚点的规则会在任意一拍抢先执行，打断 General 正在进行的 8 骰开局序列。
4. **修补协议与开局对照不支持多轴结构**：`plan-patch.ts` 的 `revise` 与 `add` 操作不支持新增或改写 `sets`/`setsTurn` 数组；[mesh-authoring.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/mesh-authoring.md) 将意图限定为可重入的局部局面而非一次性有向开局分叉结构；[v2-route-compare.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v2-route-compare.ts) 要求在首轮把提案压缩为唯一一个 `selectedRoute`，逻辑上迫使模型在两条开局分支间二选一，而不是在同一棵树内写手牌条件分叉。
5. **静态回放对序列设施与脚本求值失明**：[plan-replay.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-replay.ts) 中 `plan.flag.*` 恒按未置位求值，且显式跳过 V2 `script`（`scriptNotEvaluated: true`，见 [2026-11-09-harness-mechanism-matrix-audit.md](../testing/2026-11-09-harness-mechanism-matrix-audit.md)）。

### 分层全量重写快速验证暴露的跳出与回吐现象

在同卡组 `Arm C d2`（重云/雷电将军/申鹤）上进行的分层全量重写快速验证（脚本 [rewrite-smoke-armc-d2-20261203.ts](../../../../packages/gi-agent/scripts/ops/rewrite-smoke-armc-d2-20261203.ts)，入口 [run-plan-rewrite.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts)，提示词 [rewrite-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/rewrite-system.md)，产物位于 `packages/gi-agent/output/rewrite-smoke-armc-d2-20261203/`）提供了三项关键实证：

1. **单次全量重写大幅追平差距**：以历史 `r4` 为起点运行一次 `plan:rewrite` 生成 `rw0`，在独立留出集 `H_main` 与 `H_mirror` 上对全局对照参照版本 `Shared r0`（256 局）从 `54.3%`（`p=0.172`）提升 `+11.3pp` 至 `65.6%`（`168W/88L`，`p=0.002`），平均回合从 `6.25` 缩短至 `5.54`；镜像对抗 `Arm B d2`（128 局）从 `38.3%`（`p=0.006`）追平至 `49.2%`（`63W/65L`，`p=0.967`，`+10.9pp`）；对 `Arm C d0/d1` 合计（128 局）从 `36.7%`（`p=0.002`）提升 `+14.8pp` 至 `51.6%`。
2. **模型具备无工具状态下的实证反事实心算能力**：对思维链日志的逐行核查显示，受测模型在无推演工具时能引用精确战报锚点完成优先级竞态排查、2 骰残局增益浪费推演、调和可达性计算、6 骰饱腹死锁自查与免伤减法纠偏。
3. **现有 V1 重写依然被旧首发锚定且下游补丁易回吐**：`rw0` 依然保持重云 `1104` 首发并将 `general` 扩写到 42 条反应式规则（仍加入回合末 2 骰莲花酥规则），未能演化出雷神首发双轴状态机；后续 3 轮常规 patch 迭代（`rw1..rw3`）在训练对手池上维持微涨，但对 `Shared r0` 从 `65.6%` 回吐至 `57.8%`，且消耗大量轮次在 `then.discard` 禁弃名单上反复摇摆。原因在于 `run-plan-rewrite.ts` 固定输出 `GamePlanV1`，诊断阶段受限于旧 1104 开局的局部决策点，以及训练对手池仅有 3 个固定对手。

## V3 管线架构设计

V3 管线采用“GamePlanV2 双层表达底座 + 自主中间指标证据 + Patch 快环与 Rewrite 慢环双速演化 + 确定性沙盒双臂对照”的架构，具体取舍以文末已确认的实验配置为准。

| 层级 | 职责 | 核心调整 | 对应已有模块与文档 |
|---|---|---|---|
| 基础契约层 | 统一 V2 规则校验与双层隔离 | 解除预留骰与早结束禁令；拆分 lint 回注级别；增加带层前缀的意图寻址与防截胡纪律 | [fields-lint.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/fields-lint.ts)、[rule-key.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-key.ts)、[rule-chain.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-chain.ts) |
| 起草阶段 | 冷启动生成双层 V2 条件多轴 | 将 `route_compare` 升级为条件多轴声明；关闭机械骨架以保对照纯净 | [v2-route-compare.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v2-route-compare.ts)、[author-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/author-system.md) |
| 测量证据层 | 输出过程里程碑与边界切片 | 接入自主中间指标 `PlanMetricV1` 与边界快照；补充关键牌/分支条件切片及 V2 轨迹绑定 | [character-design-plan.md](../../../../packages/gi-agent/docs/character-design-plan.md)、[closed-expression-component-plan.md](../../../../packages/gi-agent/docs/closed-expression-component-plan.md) |
| 演化快环 | 低成本局部爬坡与参数微调 | 反思提示词注入 V2 说明；接入自主指标报告；仅在明确规则与边错误时修补 | [plan-prompts.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/plan-prompts.ts)、[plan-patch.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-patch.ts) |
| 演化慢环 | 周期性架构跃迁与清零重构 | 升级 `plan:rewrite` 为原生 `GamePlanV2`；增加开局轴级反事实审计；接受闸引入异构参照防过拟合 | [run-plan-rewrite.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts)、[rewrite-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/rewrite-system.md) |

### 基础契约与提示词调整

先解除阻碍状态机表达的规则惩罚，再补齐双层 V2 的寻址与优先级保护。

1. **修订提示词反向限制条款**：在 [author-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/author-system.md)、[plan-schema-spec.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/plan-schema-spec.md) 与 [reflect-system-engine-only.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/reflect-system-engine-only.md) 中，明确区分“无规则覆盖的被动兜底结束”与“达成当轮目标后的主动早结束”；允许快动作增益牌搭配联合预留骰闸；在 V2 写作指导 [mesh-authoring.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/mesh-authoring.md) 中明确允许以意图加出边构成一次性有向开局分叉结构，并允许将非核心手牌仅作调和燃料处理。
2. **区分静态检查的回注级别**：把 `lintPlan()` 的输出划分为“阻断性或真实死规则回注”（条件矛盾、不存在的编号、无效目标、必然完全遮蔽）与“风格观测提示”（`probeFlagLatches()` 锁提示、`doubleDice`、带费技能位于 `declareEnd` 之前的 `when: []`、`P2` 克隆家族、`P3` 编号冗余、交棒换人血线提示）。风格观测提示仅写入统计报告，不再触发 `plan:author` 与 `plan:reflect` 的自动打回重试，也不消耗 `--repair` 预算。同时修正 `P2` 克隆检测，将 `sets`/`setsTurn` 差异纳入克隆键。
3. **补齐双层 V2 意图寻址与防截胡边界**：在 [rule-key.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-key.ts) 与 [plan-patch.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-patch.ts) 中为意图层引入可选层前缀形态（`general:intent:<id>:global:<p>`、`single:<label>:intent:<id>:global:<p>` 及对应的 `script` 键），保留旧无前缀键的向后兼容读取，解决双层同名意图碰撞并解除组合模式下的意图局部修补禁令。在提示词与校验侧明确：Single 层规则默认通过 `insertBefore` 精确插入 General 链，避免无锚点规则在开局阶段打断 General 的活跃意图序列。

### 起草阶段的冷启动多轴声明

在 `plan:author` 中把单路线择一改为单树内的条件多轴声明，解决冷启动阶段无法生成多轴分支的问题。将 [v2-route-compare.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v2-route-compare.ts) 的 `route_compare` 协议从“多提案中仅选唯一 `selectedRoute`”扩展为“主轴 + 条件分支轴”结构，允许模型在起草前声明共用前手动作、关键触发牌、各分支 R1 骰费总账与预期 R1 末能量。双臂对照测试期间统一关闭机械推导骨架（`mesh-skeleton` 与 `script-skeleton`），确保开局结构与费用算账完全由受测模型自行完成；Single 层默认留空 `chooseActive` 继承 General 首发，除非明确基于对手牌表写出开局级反事实依据。

### 自主中间指标接入双环反思证据

自主中间指标组件负责把反思信号从“覆盖率与剩骰数”转向“回合边界状态与分支兑现率”。依据 [character-design-plan.md](../../../../packages/gi-agent/docs/character-design-plan.md) 与 [closed-expression-component-plan.md](../../../../packages/gi-agent/docs/closed-expression-component-plan.md)，在对局批跑产出的 `plan_boundary_snapshots.json` 中于 `round=1, at=round-end` 及 `round=2, at=round-action-start` 记录玩家视角的 `IntentSlotState`、`firstMoverThisRound` 与 `plan.flag.*`。为避免发牌运气混杂策略效果，指标报告需支持按关键公开事件或已走分支做条件切片（例如 R1 见过关键牌与未见过关键牌的对局分别统计目标满能率与终局胜率），并将“自主指标未达标的定向对局切片”与对应局的 V2 意图及脚本转移轨迹一并交付 `plan:reflect` 与 `plan:rewrite`。

### 快慢双速演化循环与原生 V2 重写

常规局部爬坡交由 `plan:reflect --patch` 快环处理，结构重构与开局切换交由原生 V2 的 `plan:rewrite` 慢环完成。

1. **快环补齐 V2 可见性并控制职责**：在 [plan-prompts.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/plan-prompts.ts) 中解除 `reflectSystemPrompt()` 对 `"v1"` 的硬编码，允许 V2 树在反思阶段接收完整的 [mesh-v2-spec.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/mesh-v2-spec.md) 与自主指标报告；patch 仅负责局部条件调整、出边阈值微调与局部规则增删，不承担整树状态机重写。
2. **慢环升级为原生 V2 分层全量重写**：扩展 [run-plan-rewrite.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts) 与 [rewrite-system.md](../../../../packages/gi-agent/src/runtime/plan-oneshot/prompts/rewrite-system.md) 以接收和输出 [game-plan-v2.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/game-plan-v2.ts) 定义的 `GamePlanV2`，输入中同步注入自主中间指标报告与定向边界切片。
3. **慢环诊断强制纳入开局轴级反事实**：在 `rewrite` 第一阶段诊断中，除针对已有历史决策点的局部反事实外，强制增加一条“开局轴级与首发角色级反事实审计”，要求模型结合己方全卡面核查是否存在更换首发角色或采用手牌条件双轴能让 R1–R2 充能或爆发节奏整体提前一回合，从而打破历史日志的旧首发锚定。阶段 B 重写各 `single:<label>` 时以新 `general` 的 V2 意图结构为基准。
4. **接受闸防窄池过拟合**：慢环 `rewrite` 与快环 `patch` 均受接受闸保护；针对 `rw1..rw3` 对公共参照回吐的现象，在评估对手矩阵中保留或补充异构公共参照并设退化守卫，抑制向少数训练对手过度特化。

## 平行对照管线 V3-Me 设计

为检验多候选种群探索能否解决单血统轨迹锚定与大改架构短期胜率持平被回滚的问题，另起平行管线 `V3-Me` 与单线 `V3` 做等预算配对对照，参考 [2606.14202.md](../../../../packages/gitcg-theory/paper-scout/papers/llm-combinatorial-optimization/2606.14202.md)（MeEvo）的 `NE ⇄ ME` 周期交替机制并适配七圣召唤的对局预算与双层结构。

### 单线 V3 与种群 V3-Me 架构图

单线 `V3` 始终只维护 1 棵主线树 `P_t`，而种群 `V3-Me` 在 `General` 层维护小规模父代池并通过跨血统杂交、单亲变异与两步式元认知重构周期交替推进。

```mermaid
flowchart TD
    A["r0 起草: plan:author\n产出 1 棵主线 V2 树"] --> B["当前唯一主线树 P_t"]
    B --> C["plan:batch 对战 + 自主中间指标\n产出单线战报与边界快照"]
    C --> D{"是否达到周期或连续停滞?"}

    D -- "否: 走快环" --> E["plan:reflect --patch\n局部修补规则/边/脚本"]
    D -- "是: 走慢环" --> F["V2 plan:rewrite\n单线口头反事实 + 全量重写\n先 General 后并行 Singles"]

    T["确定性规则沙盒\n仅 V3-Tool 臂开放"] -. "起草/重写期干跑验错" .-> A
    T -. "起草/重写期干跑验错" .-> F

    E --> G["校验 + 精简 lint + 接受闸 P1"]
    F --> G

    G -- "通过" --> B
    G -- "拒绝 / 回滚" --> H["丢弃新树, 保持旧 P_t"]
    H --> B
```

`V3-Me` 将单线 `rewrite` 从“覆盖主线、输则丢弃”改为“把元认知重构产出的新架构注入种群池，交由下一轮自然演化杂交融合”。

```mermaid
flowchart TD
    I["r0 异构多候选起草: plan:author\n生成 N0=4 个不同首发或不同轴 V2 General"] --> EV0["CRN 同种子对战 + 自主中间指标\n全部进引擎评测, 取消纸面择一"]
    EV0 --> POOL["父代池 P: K=3\nTop-2 胜率 + 1 异构保护槽"]
    EV0 --> HIST["不可变共享历史\nTH 短推理 + F 战绩/自主指标 + ERR 错误 + 最优 h*"]

    subgraph NE["Natural Evolution 阶段: 连续 N=2 轮"]
        direction TB
        S["从稳定父代池 P 采样\n动态算子概率 pc: 0.7 -> 0.5"]
        S -- "概率 pc: 杂交" --> CR["LLM Crossover\n取 2 个互补父代做 V2 模块融合\n例: 父A开局双轴 + 父B中残局底板"]
        S -- "概率 pm=1-pc: 变异" --> MU["LLM Mutation\n取 1 个父代做 patch 局部调整或单点结构变异"]
        CR --> FIX["校验 + 精简 lint: COR=2 修错\nV3-Tool 臂叠加沙盒干跑验错"]
        MU --> FIX
        FIX --> EV1["两阶段 CRN 评测 + 自主中间指标\n快筛 Q 16局 -> 确认 C 32~48局"]
    end

    POOL --> S
    EV1 --> POOL
    EV1 --> HIST

    subgraph ME["Metacognitive Evolution 阶段: 每 N 轮后执行 M=1 轮"]
        direction TB
        MI["Step 1: Meta Insight 提炼\n读跨候选共享历史, 只诊断不写树\n输出收敛状态/强组件/盲区/重构路径"]
        RW["Step 2: Insight Mapping 即 V2 plan:rewrite\n基于 Meta Insight + 全卡面 + h*\n生成 1~2 个破局新架构"]
        MI --> RW
    end

    HIST --> MI
    RW -- "注入种群参与评测与下轮杂交\n不强行覆盖 h*" --> FIX

    POOL -. "周期末 / 胜出 General 定型" .-> SIN["并行刷新 single:* 特化层\n+ 独立留出池 V/H 评测"]
```

### 小种群参数与双层作用域

`V3-Me` 仅在 `General` 层运行多候选种群，避免在 4 层组合上按乘法放大对局与调用开销。

1. **种群规模与作用域**：初始种群设为 `N0=4`，每代产出子代 `Npop=3..4`，父代池 `K=3`；`single:*` 特化层不在演化每代展开，只在阶段周期结束或胜出 `General` 定型时，基于胜出 `General` 并行刷新一次。
2. **冷启动全量进引擎**：取消 `plan:author --candidates` 原本的纯纸面 `reviewCandidates()` 择一流程，要求 `N0=4` 个候选在首发角色或开局意图拓扑上强制拉开结构差异（由 `candidateMechanismDiffOf` 与 `route_compare` 机械检查），并全部进入 `E_0` 对局评测。
3. **两阶段 CRN 同种子省局评测**：同代候选共用同一组配对种子，先跑快筛 `Q`（16 局配对）剔除明显劣势或卡死体，再对前列候选补跑确认 `C`（32–48 局）定序；跨代按种子池规程轮换 `E_r`，不读取 `V_r` 或 `H`。
4. **父代池多样性保留**：`K=3` 父代池由“终局配对得分 Top-2 + 1 个异构保护槽位”组成，保护槽优先保留开局或意图拓扑与 Top-2 不同且自主早期指标突出的候选；该槽位仅服务父代池探索，不改变最终发布选优与 `H` 池胜率裁决。

### 演化算子与不可变共享历史

`NE` 阶段采用线性递减的动态算子概率（`pc` 从 `0.7` 随进度降至 `0.5`，`pm = 1 - pc`），与 `ME` 阶段共享同一份只追加不改写的历史记录。

1. **LLM Crossover 跨父代模块杂交**：从父代池采样 2 个不同父代，并排展示两者的战绩与自主中间指标分项（例如一方 R1 满能率高、另一方中残局防斩杀与调和更稳），要求模型按 V2 结构单元（参考 [plan-graft.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-graft.ts) 的 `opening`、`intents`、`rules`、`values`、`budget` 边界）拼接双方优势模块，解决优先级冲突并加入至少 1 处改进，同时输出简短的 `parentProvenance` 记入共享历史。
2. **LLM Mutation 单亲机制级变异**：从父代池采样 1 个父代 `h_a`，复用升级到 V2 的 `plan:reflect --patch` 生成独立子代副本而不覆写 `h_a`。变异明确区分结构级变异（`revise_opening` 更换首发或留牌、`add_intent`/`remove_intent`/`revise_edge` 劈出条件分支、将回合末倾泻牌改为早结束）与局部精修变异（`revise` 联合预留骰闸、`revise_intent` 调整入口或出边、`revise_script` 调整步级容错、`revise_values`/`revise_budget`/`then.discard` 资源调整）。禁止仅改写 `reason` 或无实质变化的小修，并要求附带 2–4 句 `mutationSummary` 记入共享历史。
3. **不可变共享历史**：以只追加方式记录每个已评测候选的压缩结构化推理摘要 `TH`（每候选限制在 200–300 词，不塞入数万 token 原始思维链）、对局得分与 `PlanMetricV1` 指标读数 `F`、校验与沙盒报错 `ERR`，以及当前全局最优树 `h*`。
4. **两步式元认知重构**：每完成 `N=2` 轮 `NE` 后执行 `M=1` 轮 `ME`。第一步仅读取共享历史提炼结构化 `MetaInsight`（判断收敛状态为过早收敛、稳步改进、震荡或停滞，汇总跨候选有效组件、共同盲区与具名重构方向），不直接输出 JSON 树；第二步以 `MetaInsight`、完整卡面与 `h*` 为输入运行 V2 `plan:rewrite`，生成 1–2 个新架构并注入种群池参与评测与下轮杂交。

### V3 与 V3-Me 的等预算对照口径

`V3` 与 `V3-Me` 的对比必须在相同的底层改造与相同的总评测预算下进行。两条管线共享完全相同的 V2 契约、修订后的提示词、分层 lint、自主中间指标、关闭机械骨架设置与 E/V/H 种子池；实验上对齐两者的**总训练对局数上限**与**总 LLM 调用及 Token 上限**（例如让单线 `V3` 跑更多串行代次以匹配 `V3-Me` 的总候选评测局数），并在独立留出池上同时按累计对局数与累计 Token 消耗绘制胜率轨迹。

## 推演工具双臂对照设计

将“无推演工具心算”与“确定性规则沙盒”两个条件正交叠加到 `V3` 与 `V3-Me` 两条管线上，构成 `2×2` 对照组（`V3-Mental`、`V3-Tool`、`V3-Me-Mental`、`V3-Me-Tool`），用以分别隔离多候选种群演化收益与跨回合心算执行误差。

| 对照维度 | 无工具心算组 `*-Mental` | 确定性沙盒组 `*-Tool` |
|---|---|---|
| 共享条件 | 同组内的提示词、V2 schema、关闭机械骨架、自主中间指标、E/V/H 种子池与最大轮次及 Token 上限完全一致 | 与左侧对照组完全一致 |
| 推演工具权限 | 禁用任何执行模拟工具，仅依赖卡面文本、战报日志、`request_modules` 与静态校验 | 开放纯确定性己方沙盒工具，允许自定手牌、骰面与草稿树对抗固定空动作木桩推演 1–2 回合 |
| 信息隔离约束 | 严禁读取对手真实隐藏手牌、对手决策树与胜率搜索估值 | 同样严禁读取对手隐私、对手卡组分布与胜率估计；沙盒仅做单方规则结算，不做树搜索 |
| 在 `V3-Me` 中的位置 | 仅走静态校验与精简 lint 的 `COR=2` 修错 | 直接接入每个子代生成后的 `COR=2` 修复循环，在进入引擎对战前用沙盒消除卡骰与优先序抢占 |
| 专属诊断指标 | 离线事后干跑审计：把模型在 `route_compare` 与 `counterfactualDiagnosis` 声称的费用/充能线重放验证，量化心算失误类型 | 统计沙盒调用次数、修复的序列断裂数，以及弥补静态回放盲区后的结构收敛速度 |

该对照的核心约束在于工具必须保持为“纯规则单元测试器”而非“策略搜索器”：沙盒返回的仅是每步匹配到的意图/脚本/规则键、实际扣减骰数、触发的牌效充能、血量能量变化与 `thenMiss`/`checkpoint_fail` 现场，既把模型的口头反事实转化为可即时证伪的执行结果，也顺带绕开了 `plan-replay.ts` 对 `script` 与 `plan.flag.*` 的求值盲区。建议实施时分两步验证：先对比 `V3-Mental` 与 `V3-Me-Mental` 测出纯种群交替机制的净增益，再打开 `*-Tool` 测量心算误差天花板。

## Alternatives considered

1. **仅修补 V1 不迁移到 V2**：排除。`plan-patch.ts` 无法在补丁模式下增改 `sets`/`setsTurn`，在 `rules[]` 中靠十余条扁平规则手写 7 个互斥旗标极易出现编号与优先级冲突，且静态回放对 `plan.flag.*` 全盲。
2. **只保留快环 `plan:reflect --patch` 不引入慢环 `plan:rewrite`**：排除。`Arm C d2` 实证表明多轮增量修补会累积优先级债务并锁死在次优首发框架内，单次分层全量重写能一步抹平 `-10.9pp` 的镜像差距。
3. **只接入自主中间指标而不修改起草协议与提示词**：排除。若 r0 阶段受制于单路线选择和预留骰禁令从未执行过双轴开局，证据池中对应分支覆盖率为零，中间指标无法仅凭相关性读数凭空合成全新多步状态机。
4. **在工具臂开放 MCTS 或带对手模型的胜率搜索**：排除。搜索外挂会把战略发现能力与心算能力混杂在一起，无法回答受测模型自身是否理解并写得出跨回合状态机。
5. **在双臂对照中保留机械推导骨架**：排除。机械骨架已由脚本提前算好充能坡道与步序，继续注入会把心算能力测成对骨架文本的复写能力。
6. **直接用 `V3-Me` 取代单线 `V3` 而不做平行对照**：排除。混合改动后无法分辨胜率提升究竟来自多候选种群杂交，还是来自 V2、自主指标与 `rewrite` 本身，保留单线 `V3` 才能干净归因。
7. **照搬 MeEvo 的大种群参数并在全四层组合上展开**：排除。MeEvo 原文评一次启发式只需毫秒级标量，而七圣召唤每候选需数十局对局；将 `N0=20, Npop=10` 扩到 4 层会使对局与 Token 开销超出实际可承受范围。

## Consequences

1. **零现行影响**：本提案不改动当前正在运行的任何实验代码、提示词或配置文件；所有改动均在评审拍板后按独立开关与分支落地。
2. **兼容与工程代价**：落地 `V3` 只新增 V3 提示词的哈希参照值，不修改现有组合的参照值，`rule-key.ts` 增加带层前缀的意图键后需保持对旧无前缀键的读取兼容；平行搭建 `V3-Me` 还需新增共享历史存储（`TH`/`F`/`ERR`/`h*`）、两步式 `MetaInsight` 提炼、跨父代杂交提示词与 `General` 种群调度器，并引入额外的等预算对局分配需求。
3. **结论边界**：现有 `Arm C d2` 单卡组快速验证仅证明 V1 `plan:rewrite` 能在单卡组上跳出局部最优，不能预先证明 `V3` 或 `V3-Me` 在全卡组与多模型上必然收敛到人类级双轴决策树；各机制及沙盒工具的净增量效果必须通过冻结 E/V/H 种子池的配对对照实验给出统计区间后才能定论。

## 已确认的实验配置

四个实验组使用 General 与 Single 各自独立的 V2 意图、出边与局部规则，不生成 script，不注入两种机械骨架。Single 默认继承 General 首发，仅在有开局反事实依据时覆盖。Tool 组在起草、反思、重写、杂交、变异与 ME 的第二步开放己方确定性模拟；ME 第一步只读历史。Mental 组不接收模拟结果。

单线每完成三轮快环，或连续两次未采纳快环候选，触发一次重写并重置计数。异构公共参照退化或者配对结论不确定时保留父代，不放行一代。种群取 N0=4、Npop=3、K=3，每周期两轮 NE 与一轮 ME；以终局配对得分前两名和一个异构保留名额组成父代池。保留名额不参与发布裁决。
