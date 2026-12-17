# 对手混合策略与元博弈评估（B7-b）

本文件是 `mixed-strategy.ts` 的实现口径。契约级决策见 [2026-11-08-plan-randomness-and-seat-contract.md](../../../docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md)；环境随机（骰面/抽牌/先手）见 [chance-branching.md](./chance-branching.md)。

## 一句话

把「对手用哪套计划上场」表达成一个显式概率分布，用域分离的确定性哈希抽样以便复现与归因，并提供元博弈的评估原语（最佳应对、可利用度、近似 Nash 判定）——不提供求解器。

## 两条随机源必须分开

| | 随机源 | 位置 | 概率来源 | 进 planId 吗 |
|---|---|---|---|---|
| `chance-node.ts`（B7-a） | 环境：骰面 / 抽牌 / 回合首位玩家 | 计划内容内部 | 引擎精确模型（闭式/组合） | 进（行为内容） |
| `mixed-strategy.ts`（B7-b） | 对手选择：哪套对手计划上场 | 种群 / 元博弈层 | 混合策略的显式权重 | 不进（种群构件有自己的 id） |

若两条混用，实验条件就不可分离：同一个 `seedBase` 下「骰面完全相同、只有对手臂不同」这一对照会被破坏。因此本模块是纯函数：不 import 引擎 RNG、不读 `GameState`、不用 `Math.random`；抽样只依赖 `(strategyId, seedBase, rawSeed, gameIndex)`，单测直接断言 import 行只有 `node:crypto` 与 `./validate.js`。

## 混合策略结构

```ts
{ version: 1, label: "opponent-population-r1",
  arms: [{ planId: "aaaaaaaaaaaa", weight: 0.5 }, ...] }
```

校验（`validateMixedStrategy`）：臂非空、`planId` 唯一且非空、权重 ∈ `(0, 1]`、总和 = 1（容差 1e-9）、`label` 非空、版本匹配。违反即拒绝，不降级为均匀分布。

内容寻址 id：`mixedStrategyIdOf` = `sha256(version + label + 按 planId 升序的臂)` 前 12 位。书写顺序不影响 id（规范臂序），改权重或 label 会改 id——所以 `mixedStrategyId` 就是"这一版混合策略"的归因键。

## 可复现抽样

```text
material = "gi-agent/mixed-strategy/v1|<strategyId>|<seedBase>|<rawSeed>|<gameIndex>"
u        = sha256(material) 前 53 位 / 2^53          // ∈ [0, 1)
arm      = 规范臂序累积权重里第一个满足 u < Σw 的臂
```

同输入逐字节相同 ⇒ 对局可重放；换 `gameIndex` 得独立抽样。域分离标签是本模块与环境随机流区分的唯一依据，不得改成空串或引擎标签。

## replay 语义

动态 replay（可验证）：每局记录实际对手臂的 `planId`，`verifyMixedAssignment` 用同一派生重算并比对，返回 `match` / `expectedPlanId` / `recordedPlanId`。`match === false` 是实验配置漂移信号（混合策略内容或种子口径被改过），不是"随机了一下"。

静态 replay（不展开）：不展开"对手本可以选别的臂"这条未观察分支，本模块不提供该口径。静态回放里读到的只是该局实际发生的臂；反事实属元博弈评估，以收益矩阵为输入，不伪造未观测结果。

## 元博弈评估接口（PSRO 类实验的边界）

| 原语 | 回答 |
|---|---|
| `expectedPayoffRow(payoff, i, θ)` | 纯策略 `i` 对混合 `θ` 的期望收益 |
| `expectedMixedValue(payoff, σ, θ)` | 混合对混合的期望收益 `σᵗMθ` |
| `bestResponseTo(payoff, θ)` | 对 `θ` 的最佳应对纯策略（并列取最小下标，并列集全部列出） |
| `isBestResponseTo(payoff, σ, θ)` | `σ` 是否（近似）是对 `θ` 的最佳应对 |
| `exploitabilityOf(payoff, σ, θ)` | 组合 `(σ, θ)` 的可利用度 = `max_i E[i][θ] − min_j E[σ][j]`（Nash 点处 = 0） |
| `isNashPair(payoff, σ, θ)` | 双方是否互为最佳应对（近似 Nash 判定） |

不做：LP / 虚拟博弈 / 策略种群生成 / 训练调度——那些属元博弈工作项。不接：NN 价值、ISMCTS 结果进决策主路径（触犯 oracle-free 红线）。

## 批次接线（`plan:mixed-batch`）

运行期接线在 `src/runtime/plan-oneshot/mixed-strategy-batch.ts`（纯函数）+ `src/runtime/plan-oneshot/cli/run-plan-mixed-batch.ts`（只做读配置/读计划/按臂分组跑批）。与 `plan:batch` 走同一条引擎对局路径（`runPlanBatch`），差别只在对手怎么定：`plan:batch` 整批一个对手，`plan:mixed-batch` 逐局从混合策略里选一支臂。

| 环节 | 口径 | 实现 |
|---|---|---|
| 配置校验 | `config.mixedStrategy` 只允许 `strategy` / `planFiles` 两个键；`strategy` 走 `validateMixedStrategy`；`planFiles` 必须覆盖每一臂 | `validateMixedBatchConfig` |
| 逐局定臂 | `deriveMixedDraw(strategyId, seedBase, rawSeed, gameIndex)`，一局一条，**不做「局数 × 臂数」叉乘** | `mixedBatchAssignmentsOf` |
| summary / trace 增量键 | `mixedStrategyId`、`strategyVersion`、`strategyLabel`、`armIndex`、`armPlanId`、`gameIndex`、`rawSeed`、`planSide`、`attributionKey`（= `strategyId#gameIndex#rawSeed`）。**同一个块落在三处**：`mixed-strategy.json` 的 `perGame[]`、该臂 `summary.json` 的 `mixedStrategy.perGame[]`、以及**每局自己的 `plan_trace.json`**（顶层 `mixedStrategy` 键） | `mixedBatchTraceFieldsOf` / `mixedBatchSummaryOf` / `mixedBatchTraceBlockOf`（配套 `withMixedBatchTraceBlock` 写入、`mixedBatchTraceDriftOf` 比对） |
| 配置漂移 | 臂计划文件的**内容 planId** 与声明臂不符 ⇒ fail-fast；`--allow-opponent-mismatch` 才降级为 warning 继续（与 `plan:batch` 同一语义） | `runMixedBatchOrchestration` + `verifyMixedAssignment` |
| replay | 动态 replay 用 `verifyMixedBatchReportDriftOf` 按已存 summary 的 `perGame[].armPlanId` 重算比对；静态 replay 仍不展开未观察臂 | `verifyMixedBatchReportDriftOf` |

产物：`<outDir>/mixed-strategy.json`（`mixed-strategy-batch/1`：策略 id 与版本、各臂 `games` 分桶、逐局九字段、每臂 summary 目录）+ `<outDir>/arm-<planId>/summary.json`（该臂的 `plan:batch` 读数，跑完后就地补写 `mixedStrategy` 增量键：`mixedStrategyId` / 策略版本与标签 / `armPlanId` / `armGames` / 该臂逐局归因；旧读侧忽略未知键，向后兼容，且不改 `batch-runner` 的写入路径）。逐局 trace 同样注入该块：CLI 在每臂批跑结束后按该臂 `summary.json` 的 `perGame[].gameDir` 定位 `game-XXXX/plan_trace.json`，用 `withMixedBatchTraceBlock` 就地补写顶层 `mixedStrategy` 键（与 summary 同一形态，**不改 `batch-runner` 的写入路径**，旧读侧忽略未知键）。因此单看一局 trace 即可完成归因，不必回查批次 summary；写入前校验三条一致性——`armPlanId` 必须等于该局 trace 的 `planId`、`rawSeed` 必须等于顶层 `seed`、不得覆盖另一份 `attributionKey`，任一不符即抛错（臂目录与计划文件错配不静默写）。**未运行的臂不产生任何逐局记录**：只写实际跑过的局目录，而 `mixedBatchAssignmentsOf` 的输出长度恒 = 局数。**各臂分别成桶，不给跨臂合并胜率**：混合值只能由收益矩阵计算（见上节评估接口），不是把胜场相加。

实跑样例（2026-11-09，`output/mixed-batch-smoke-t38`）：2 臂 × 每臂 2 局，共 4 局引擎对局；`mixedStrategyId=6a3eaa87e746`；用同策略同 `seedBase` 反查 `drift.ok=true`（4 局全对），换成错 `seedBase` ⇒ 4 局全 mismatch，改权重 ⇒ 1 局 mismatch（那一局的臂真的换了）。边界：`seatPairs` 不支持（每臂只跑分到局的 seed，与「每 seed 两局」的展开式冲突，故 fail-fast）；本命令不求解 PSRO、不接 NN/ISMCTS。
## 不做什么（v1 边界）

不把混合策略写进任何计划的 `planId`，也不改 `chance` 段的语义。不采样未声明的臂、不近似权重、不在权重不合法时归一化。批次接线已落地（见上一节 `plan:mixed-batch`）：运行期按 `gameIndex` 取臂并把 `mixedStrategyId` 写进 summary/trace；但**不合并跨臂读数**、不支持 `seatPairs`、不把 `exploitability` 当绝对强度。不评估"混合策略本身的强度"：`exploitabilityOf` 是相对某个对手混合的读数，不是绝对强度；强度裁决仍归 `plan:gate` / `plan:arena`。
