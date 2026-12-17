# Agent Note: 模型自拟与多轮反思迭代声明式零全知局部搜索（LocalSearchV1）

Status: implemented — 已完成 `LocalSearchV1` 运行时/校验/补丁组件实现、单元测试、回环验证与 ¥0.389538（¥10 上限）三轮真实模型迭代及 768 局配对实测；在 128 局未见开发评分池上，r1 相对冻结 V3 基线提升 +2.34 个百分点（73.44% vs 71.09%，配对 95% 区间 [0.00, +6.25]），并将无立本空花 `330002 -> declareEnd` 从 50 次降至 32 次（-36%），r2 禁用 `declareEnd` 候选后该空花反弹至 48 次并回落至 71.88%；全流程未触碰 `H` 或 `H_v4`。

## Problem

在冻结 V3 冠军 [组合 e26049cb0892](../../../../packages/gi-agent/output/v3-formal-multigen-crn32-20261206-153626/out/v3-me-mental/g3/singles/portfolio.g3s.json) 上，启发式规则难以在不依赖全局搜索或严格形式证明的前提下判断多步后续（例如 `dice.total == 0` 时打出 `330002` 磐岩盟契后是否真有可行技能/手牌消耗产出骰子，或是否会在无立本 `322008` 时浪费手牌并于回合末白白清空骰子）。我们需要在不改变冻结基线规则与意图树的前提下，验证受测模型能否亲自起草并基于对局证据反思迭代一个受严格有界、零全知约束的声明式局部搜索组件 `localSearch`。

## Decision

### 组件设计与约束

在 [计划类型定义](../../../../packages/gi-agent/src/runtime/plan-oneshot/game-plan-v1.ts) 与 [局部搜索引擎](../../../../packages/gi-agent/src/runtime/plan-oneshot/local-search.ts) 中新增可选顶层段 `LocalSearchV1`（纳入 `computePlanId`，省略时与旧产物逐字节兼容），并通过 [校验器](../../../../packages/gi-agent/src/runtime/plan-oneshot/validate.ts)、[补丁协议](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-patch.ts) 的 `revise_local_search` 操作（在 `onlyLocalSearch` 模式下冻结全部其余规则、阶段、意图与开局策略）、[trace 结构](../../../../packages/gi-agent/src/runtime/plan-oneshot/trace.ts) 与 [执行期播放器 IO](../../../../packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts) 接入执行链。搜索仅消费公开视角克隆（`openPublicCloneFromView` / `slateOfActor` / `stepPublicClone`），绝不读取隐藏手牌与牌堆；执行改写时抑制被覆盖规则的 `sets` / `setsTurn` 置位，并在 `shadow` 或 `turnSolver.enabled` 时跳过。

为兼顾局部前瞻与数百局评测吞吐，经回环实测后确定硬性上界与确定性剪枝：`maxDepth <= 3`、`beamWidth <= 4`、`maxNodes <= 24`、`fastChainLimit <= 2`、`maxSearchesPerGame <= 16`（缺省 8）；单候选时直接跳过，内部节点对同类 `elementalTuning` 仅保留单一代表分支，`includeOpponentReply` 仅在束搜索结束后的至多 Top-2 候选项及基线叶子上执行至多 2 步公开贪心应答，并严格采用叶节点回传（仅未再展开的叶节点得分计入根候选分数）。模型可调整 `triggers`、`when`、`maxDepth`、`beamWidth`、`maxNodes`、`maxSearchesPerGame`、`fastChainLimit`、`includeOpponentReply`、`overrideMargin`、`candidateKinds`、`pruning` 与 12 维公开 `leafWeights`（`wastedDicePenalty >= 0` 对无立本 `declaredEnd` 或未兑现产骰残骰做负向扣分）。

### 迭代协议与预算隔离

[实验控制器](../../../../packages/gi-agent/scripts/ops/local-search-iter.ts) 从只读基线 `e26049cb0892`（`generalId=45cd5f2fc9b7`）出发，严格冻结所有 `single` 层与 `general` 原有规则，在独立种子池 `1850000001..1850000008`（64 局证据池：4 对手 × 8 种子 × 2 席）上执行 `r0` 起草与 `r1` / `r2` 证据驱动反思，随后在完全未见的开发评分池 `1860000001..1860000016`（128 局/臂 × 4 臂 = 512 局）上统一重采样（10000 次种子整组配对 bootstrap）。模型固定 `deepseek-flash`（`maxTokens=65536`、`enable_thinking=true`、`reasoning_effort=max`、`stream=true`、`visibleContentOnly=true`、`singleRequest=true`、`timeoutMs=1200000`），通过 `BudgetLedger` 控制 `maxCalls=6` 与 `maxCny=10` 硬上限。

### 真实三轮迭代演进与 768 局实测结果

[主实验报告](../../../../packages/gi-agent/output/local-search-iter-01/report.json)与[实测台账](../../../../packages/gi-agent/output/local-search-iter-01/budget/ledger.json)显示：3 轮修改均在首轮尝试即一次通过校验（合计 3 笔请求、`callsReserved=3`、`callsSettled=3`、`openCalls=0`、`openGames=0`、`gamesSettled=768`），累计消耗 57,466 token（含推理 44,887 token），实际结算费用 **¥0.389538**（远低于 ¥10 上限）。三轮演进与各臂指标如下：

| 轮次 / 臂 | 组合标识 | 关键结构与策略改动 | 64 局证据池得分率 | 128 局未见评分池胜/负（得分率） | 相对 `base` 差值（95% 区间，百分点） | 搜索运行 / 改写次数（128 局） | 无立本空花 `330002 -> end`（128 局） |
|---|---|---|---:|---:|---:|---:|---:|
| `base` | `e26049cb0892` | 冻结 V3 基线（无 `localSearch`） | 73.44% | 91 / 37（71.09%） | — | 0 / 0 | 50 |
| `r0` | `90697fda51c7` | 宽触发 `on_dice_producer/on_rule_match/on_fallback`，全 5 动作，`depth=3, beam=4, maxNodes=24, oppReply=true, margin=3.5` | 70.31% | 87 / 41（67.97%） | −3.13（[−8.59, +2.34]） | 1023 / 404 | 28 |
| `r1` | `1d1de4ed95f9` | 针对 `r0` 过度改写诊断，收窄为 `on_dice_producer`、移除 `switchActive`、`depth=2, beam=3, maxNodes=12, cap=6, oppReply=false, margin=6`、提升 `diceGainUtilizationBonus=5` | 75.00% | 94 / 34（73.44%） | +2.34（[0.00, +6.25]） | 247 / 77 | 32 |
| `r2` | `d7912f2d7c3b` | 针对 `r1` 样本负局中的 `playCard -> declareEnd` 移除 `declareEnd` 候选，只保留 `useSkill/playCard/elementalTuning` | 75.00% | 92 / 36（71.88%） | +0.78（[−2.34, +4.69]） | 135 / 40 | 48 |

在 128 局未见开发池按对手拆分中，`r1` 相比 `base` 在 `train`（62.50% vs 59.38%，+3.13 pp）、`pub-a`（93.75% vs 87.50%，+6.25 pp）、`pub-b`（87.50% vs 87.50%，0.00 pp）与 `mirror`（50.00% vs 50.00%，0.00 pp）上整体净胜 3 局；而 `r2` 相对 `r1` 下降 1.56 个百分点（`pub-a` 93.75% 回落至 84.38%，95% 区间 `[−3.91, 0.00]` pp），证伪了 `r2` 禁用 `declareEnd` 候选的假设——恰恰需要允许局部搜索在无可用后续时把无效产骰盖牌改写为 `declareEnd`。详细提案正文见 [r0 回复](../../../../packages/gi-agent/output/local-search-iter-01/rounds/r0/reply-1.json)、[r1 回复](../../../../packages/gi-agent/output/local-search-iter-01/rounds/r1/reply-1.json)与 [r2 回复](../../../../packages/gi-agent/output/local-search-iter-01/rounds/r2/reply-1.json)。

## Alternatives considered

未让模型自由编写任意可执行 TypeScript/JavaScript 搜索函数，以避免沙箱隔离复杂性、非确定性以及意外接触隐藏状态的风险；声明式 `LocalSearchV1` 在受限参数空间内表达触发条件、剪枝与 12 维公开叶特征线性组合，兼顾可校验性、内容寻址与迭代可解释性。实验期间同步冻结 V3 基础规则与单对手层，单因子隔离 `localSearch` 的独立贡献，未混合重新起草全局规则树或修改 `H`/`H_v4`。

## Consequences

[局部搜索单测](../../../../packages/gi-agent/src/runtime/plan-oneshot/local-search.test.ts)（含 schema 越界校验、隐藏信息零全知不变性、`330002` 有无立本/后续出牌对照、`PlanPlayerIO` 置位抑制及 `revise_local_search` 门控）、`validate.test.ts`、`plan-patch.test.ts`、`plan-player-io.test.ts`、`relaxed-dice-guard.test.ts` 共 5 套 307 项测试及 `packages/gi-agent` 的 `pnpm check` 全部通过；实验脚本 `--dry-run`（估算最坏 6 次满输出费用 ¥3.21 <= ¥10）与 `--mock` 均在 ¥0 下通过。后续若推广本机制，建议保留 `r1` 类精准触发与 `declareEnd` 退出通道，避免回到 `r0` 宽泛触发及 `switchActive` 过度干扰，也不宜再使用 `r2` 剥夺 `declareEnd` 的约束。
