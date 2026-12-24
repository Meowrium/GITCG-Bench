# Agent Note: plan-oneshot 输入信息、反事实推断审计与两项管线缺陷修复

Status: implemented —— 五轮交叉复核收案并完成两项确定性缺陷修复

## Problem

在 `packages/gi-agent/src/runtime/plan-oneshot/` 的 `--evolution-v3` 无外部强评估配置下，四条正式 `V3-Me` 生产臂连续三代未让 `g0` 之后生成的新后代取代初代冠军，同时在五轮跨模型交叉复核中确认了两项确定性管线缺陷。

具体表现为：第一，Windows 环境下 `bridge` 无法将记录中的反斜杠绝对路径与公开事件短标签关联，导致 `v3-telemetry-b2-crossdeck-20261222` 全部 32 份 prompt 中 256 个条件分组均显示 `W/D/L=0/0/0` 与 `score=n/a`；第二，`metaInject` 在第 1 棵候选已通过生产 loader 校验、第 2 棵候选因字段非法失败时直接整批抛错，连带丢弃已合格的单体候选。

## Decision

本记录固定五轮交叉复核收案后的审计口径，并落地两项最小确定性修复：一是统一 `bridge` 的路径归一与目录身份校验，仅让真实目录参与重名检查；二是让 `metaInject` 通过 `V3OperatorError.partialArtifacts` 保留已通过单体验证的候选，由 `v3-population-cycle` 在原尝试上限内只重试失败数量、整组齐备后再统一入场。

本记录不改变 `--evolution-v3` 的输入隔离限制、种子池访问规则、`rankV3Population` 排序规则或 `judgeV3Gate` 采纳门槛，也不引入新的演化算子或外部强评估通道。

## 可用信息与输入隔离清单

V3 常规 engine-only 反思不提供从同一历史决策点出发、面对可响应对手的多步替代动作收益比较，但模型仍可获得静态先验、局部规则统计、可选工具计算结果与编排层压缩历史。

| 信息类别 | 源码锚点 | V3 生产臂可见内容与限制 |
| --- | --- | --- |
| 对手牌表 | [v3-actors.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-actors.ts)、[run-plan-rewrite.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts)、[run-plan-reflect.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-reflect.ts) | General 初稿使用 `--unknown`；但组合计划进入慢环重写时会展示 `# Opponent decks in portfolio` 牌表，快环组合反思的 `# Two-layer portfolio` 会展示各 Single 的对手牌组码与计划全文；Single 层使用 `--opponent-deck` |
| 冻结指标与条件分组 | [v3-evolution-loader.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-evolution-loader.ts)、[v3-conditional-metrics.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-conditional-metrics.ts) | `formatV3MetricPromptSection` 输出预注册指标的 AUC、置信区间、极端局切片、R1 关键牌观测与已走分支；分组终局读数此前受 Windows 路径缺陷影响全部失配，修复后恢复关联 |
| 可选遥测与概率工具 | [v3-telemetry.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/v3-telemetry.ts)、[v3-prob-calc.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/v3-prob-calc.ts) | 遥测提供回合桶条件胜率差与轨迹 JS 散度，但与局面难度和触发条件混杂；概率工具只计算骰色支付、开局抽牌与已知对手牌表下的持有概率 |
| 确定性规则沙盒 | [v3-sandbox-correction.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v3-sandbox-correction.ts)、[v3-rule-sandbox.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/v3-rule-sandbox.ts) | 支持 `dry_run_opening` 与 `simulate_line`，限 8 步、1–2 回合，须自报手牌与骰面，对手为固定空动作木桩；V4 可叠加 `scenario` 设静态初值，但不能重建任意历史盘面或检验对手反制 |
| 种群历史与 ME 输入 | [v3-population-cycle.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-cycle.ts)、[v3-population-operator-ports.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operator-ports.ts) | `Crossover` 读双亲完整树与训练 W/D/L 及指标摘要；`MetaInsight` 读压缩历史；`InsightMapping` 读结构化 `insight`、己方卡面及可用时的完整冠军树 |
| 运行期搜索与间接字段 | [plan-player-io.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts)、[local-search.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/local-search.ts)、[modules.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/modules.ts) | `turnSolver` 默认关闭，`localSearch` 可选；两者开启且读取 `decision_detail` 时，原始 trace 可间接包含 `tacticalSolver` 与 `localSearch` 字段；`microsearch.ts` 在非测试代码中无生产调用点 |
| V3 显式关闭通道 | [v3-evidence-input.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v3-evidence-input.ts) | 关闭 Oracle 回算、`oracle-lite`、`--eval-suffix`、`branch-q-scan`、`--decision-value-evidence`、`--decision-value-adoption`、`cf_simulate`、`plan_simulate`、`opening-probe`、`--route-audit`、`alternates`、`--note-file`、`--strength-gate`、`--formal-gate-feedback`、`--final-closing-nudge`、`--reflect-stats`、`--reflect-metrics`、`--reflect-strict-validation`、`--reflect-repair-once` 及 `--decision-discipline cf` |

此外需要单独记录一项口径冲突：General 慢环重写与快环组合反思的输入中已包含各 Single 对应的训练对手牌表或计划全文，但输出仍要求声明 `context.opponent.kind = "unknown_deck"`，后续制定实验协议时不能仅凭输出字段断言通用层未见过训练对手牌表。

## 反事实设施盘点

演化环内实际生效的反事实要求均缺少可响应对手的引擎收益真值验证；真正调用引擎做分叉或配对实验的模块均未进入 V3 在线演化环。

- **起草首段路线对照**：[v2-route-compare.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v2-route-compare.ts) 的 `ROUTE_COMPARE_V3_CONTRACT` 校验 ID 合法性、动作序列互异、账本算术、角色能量上限及可判定时的主轴首发对照，不执行模拟器，也不验证定稿树是否等价执行；V3 中 `skeletonPolicy` 固定为 `withheld-all-arms`，且 `--anchor` 被禁用。
- **Single 层首发反事实条款**：[rule-chain.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/rule-chain.ts) 对 `reason` 中的 `counterfactual:` 使用 `includes` 检查，并在 `--v3-default-opener` 与 `--v3-independent-single` 下存在放行分支，不验证替代首发的对局收益。
- **慢环 Rewrite 口头反事实诊断**：要求至少两条 `counterfactualDiagnosis`（V3 General 至少一条 `axisKind: "opening"`），但在线 `cf_simulate` 与 `plan_simulate` 已关闭，依赖文本推演。
- **未进入 V3 在线演化的真值设施**：[cf-simulate.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cf-simulate.ts) 与 [cf-probe.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cf-probe.ts) 属离线单步能力评测；[cf-claim.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cf-claim.ts) 的 `counterfactualClaim` 在 V3 反思中跳过裁决回注，离线重放 [v3-claim-audit.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/cli/v3-claim-audit.ts) 标注 `feedsTraining: false`；[opening-probe.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/opening-probe.ts) 在 V3 中关闭。

## 五轮交叉复核的最终实证共识

五轮交叉复核基于存量批次 `v3-prob-tool-stage3-rerun-20261221`、`v3-phase3-ablation-20261222`、`v3-telemetry-b2-crossdeck-20261222` 与 `v3-strategy-ablation-20261216-d4-rep4-heldout` 完成离线重算，收敛出五条结论。

1. **停滞现象已确认**：在相同雷狼牌组、同一训练对手与同一演化种子上，四条 `V3-Me` 生产臂合计 10,656 局（其中 26 棵新树出生代训练确认占 1,248 局）、264 次模型调用，12 个演化代次中新生成后代夺冠为 `0/12`；`v3-me-tool-matched` 的 `g1` 冠军实为重选 `g0/proposal/candidate-2`。按原采纳闸逐棵离线诊断全部 26 棵完成确认的新树，仍为 `0/26`；但 14 棵新树曾进入父代池。
2. **出生代小幅领先难以复现**：11 棵在次代面对同一原冠军完成确认的新树，出生代训练得分差均值 `+6.63pp`，次代回落至 `+0.76pp`；其中出生代领先的 8 棵从 `+10.42pp` 回落至 `+3.65pp`；`mutate` 子集 8 棵（含提案目录已核实为 `mutate` 的 `31983c883318`）从 `+6.25pp` 回落至 `−0.78pp`。B2 强制遥测臂相对对照为 `−0.09pp`（95% CI `[−2.3, +2.2]pp`，未覆盖模型采样方差），未检出稳定增益。
3. **动作兜底率已触顶**：按 `seed` 与 `planSide` 核对出生代 quick 与 confirm 配对后，26 棵新树的 `actionDecisionCounts` 合计 `0 / 44,044` 次动作兜底（跨方法总体 `fallbackRate` 为 `0.96%`），说明无需再优先投入压低动作兜底率。
4. **观测分组即使修复仍高度稀疏**：B2 独立还原的 32 个条件分组中，`25 / 32`（`78.1%`）为 `seen=unknown`，其余分组仍受局面与手牌混杂；修复路径缺陷是必要的工程纠偏，但不足以单独替代动作级反事实对比。
5. **保留待验边界**：三类算子在 26 棵新树上的出生代训练均值呈现 `mutate`（n=9）`+5.56pp`、`crossover`（n=13）`0.00pp`、`metaInject`（n=4）`−20.31pp`，但因父代与代次不同，不能直接给出因果权重排序；`nn-bridge` 绑定 `v6.3.0` 词表，不能直接用于 `v4.0.0` 批次的外部绝对强度锚定。

## 缺陷修复实现

### 修复 Windows 路径与重名校验

[v3-conditional-metrics.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-conditional-metrics.ts) 在 `V3ConditionalBridgeInput` 中新增可选的 `groupLabelByDir` 映射，新增 `canonicalDirOf` 统一将反斜杠转为正斜杠并去除尾部多余斜杠，同时更新 `basenameOf` 与 `parseSubject` 以兼容混合分隔符。

`bridge` 现在仅以 `input.records` 中的真实目录参与重名检查：同一目录混用 `/` 与 `\` 视作同一个目录，不同真实目录同名仍抛出 `basename 重名` 错误。对于 `input.publicEvents`，短标签事件直接匹配对应标签，带完整路径的事件必须与同标签对应的唯一真实目录一致，否则抛错拒绝误连。[v3-evolution-loader.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-evolution-loader.ts) 将构造给 `joinV3Slices` 的同一个 `groupLabelByDir` 同步传入 `v3ConditionalMetrics`。

### 修复 ME2 整批连坐抛弃合格候选

[v3-population-operators.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operators.ts) 在 `V3OperatorError` 上增加可选只读字段 `partialArtifacts`，用于将批量算子中已通过单体验证的候选透传给调度层。

[v3-population-operator-ports.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operator-ports.ts) 的 `metaInject` 改为逐棵执行 `land`：遇 `candidateScoped === true` 的 `V3OperatorError` 时记录该槽位失败并继续验证其余变体，非 `candidateScoped` 错误（如 `stale-output`、IO、预算或授权错误）立即附加 transcript 并原样抛出；通过 `land` 的候选按 `behaviorId` 去重。若存在任意槽位失败，仍抛出 `candidateScoped: true` 的 `V3OperatorError`（携带 `partialArtifacts`），且不提前写 `operator.transcript.jsonl`，避免与调用方 `persistV3OperatorFailureTranscript` 重复记录。

[v3-population-cycle.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-cycle.ts) 的 `me-inject` 阶段在 `V3_POP_CHILD_ATTEMPTS_PER_SLOT`（2 次）预算内维护 `retained` 与 `retainedIds`：遇到带 `partialArtifacts` 的可恢复失败时先经 `assertFreshChild` 与组内去重校验后暂存合格候选，下一次尝试只请求剩余数量 `V3_ME_MAX_CHILDREN - retained.length`；仅当整组凑齐 `V3_ME_MAX_CHILDREN`（2 棵）行为互异候选时才统一调用 `admitChild`，否则记录 `me-inject-exhausted` 且不入场半组。

## Verification

回归测试覆盖路径归一、混用分隔符、真实同名目录冲突、错误事件路径、ME2 单体保留以及重复候选拒绝。

- [v3-conditional-metrics.test.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-conditional-metrics.test.ts)：15 项通过。新增四种路径形态 × 双座位 × 胜平负的 24 组关联用例，以及混用分隔符双座位合并、真实同名目录冲突与错误事件路径拒连用例。
- [v3-population-operator-ports.test.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operator-ports.test.ts)：30 项通过。新增首棵合格、次棵 `intents[0].kind = "tempo"` 失败的 `metaInject` 用例，确认抛错且 `partialArtifacts` 保留首棵通过生产 loader 的候选；同时确认失败尝试不重复写入 transcript。
- [v3-population-cycle.test.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-cycle.test.ts)：26 项通过。新增首轮保留 1 棵、次轮只传 `count: 1` 并凑齐 2 棵后统一入场的用例，以及次轮返回重复 `behaviorId` 时拒绝且记 `me-inject-exhausted` 不入场半组的用例。
- [v3-population-cycle-errors.test.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-cycle-errors.test.ts) 与 [v3-population-operators.test.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/evolution/v3-population-operators.test.ts)：分别 29 项与 42 项通过。
- 类型检查：`packages/gi-agent` 下 `pnpm check`（`tsc --noEmit`）通过，0 错误。

## Alternatives considered

以下三种备选方案经过评估后未采用。

- **只把路径中的反斜杠替换为正斜杠而不分离真实目录与事件标签**：复现已证明正斜杠路径仍会与短标签事件触发误报重名异常，无法修复终局关联。
- **在 `metaInject` 中放宽规则直接入场 1 棵半组候选**：会破坏 ME2 每代组内数量固定与整组行为互异的契约，也不利于与既有批次对齐预算；改为保留合格单体并只重试失败槽位，既减少评测机会损失，又维持原有契约。
- **直接放宽 `rankV3Population` 或 `judgeV3Gate` 门槛并继续优化动作兜底率**：R3 逐棵离线套用原闸门仍为 `0/26`，且 `mutate` 次代均值回落至 `−0.78pp`，动作兜底已为 `0 / 44,044`；调整小幅波动门槛无法解决缺乏策略改进信号的核心问题。

## Consequences

两项确定性缺陷修复后，后续 Windows 环境下的 V3 条件分组不再丢失终局分数，ME2 也不会再因次棵非法字段而连带抛弃已通过校验的首棵候选；既有 `v3-population-operator-ports` 失败抛错与 `v3-population-cycle` 整组入场契约保持不变。

后续制定新的改进实验方案时，应以此记录为事实起点：第一，不再投入压低动作兜底率或只靠观测遥测修补局部波动；第二，把路径修复、面向可响应对手的同决策点动作级反事实对比、以及训练对手多样性拆成独立正交变量，并用独立封存种子一次性比较 `g0` 与后代代表；第三，优先对归档中 4 棵显著退化的 ME2 树与原冠军做首次动作分歧分析，并若需外部绝对强度坐标则在 `v4.0.0` 下使用同版本固定算力 ISMCTS。
