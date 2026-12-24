# Agent Note: V3 遥测与分支分裂实现及固定起点消融结果

Status: implemented — 已完成 P5 Tier 0、Singles 非退化闸、时间分桶遥测、复合补丁操作与墙钟超时加固，并完成轨 A 复测、轨 B 消融与固定 g0 三臂消融

## Problem

在完成 [2026-12-17-v3-tool-prob-calc-experiment-results.md](2026-12-17-v3-tool-prob-calc-experiment-results.md) 之后，仓内仍存在五项工程与实验问题需要一并核查并实施：

- P5 Tier 0 紧急反射层（`reflexRules`）缺少实现与同种子对照验证，并发差异审计也尚未定位墙钟超时入口。
- `judgeV3SinglesRefresh` 仍允许配对均值为负但置信区间跨 0 的 `single-train` 进入发布版本，且 `v3-me-tool-prob` 在 Stage 3 中 `g1–g2` 的 NE 算子未能调用概率工具。
- 纯引擎反思遥测缺少按回合分桶的激活、遮蔽、短周期震荡与跨对阵冲突诊断，补丁协议也缺少原子复合操作 `split_rule` 与 `demote_to_intent`。
- `end-phase-engine.ts`、`end-phase-settlement.ts` 与探针临时文件/断点续跑存在并发非确定性与产物污染风险。
- 在上述能力独立落地后，需要通过线上实验核验两件事：一是 `1B` 修复后概率工具与 `judgeV3SinglesRefresh` 在轨 A 复测中的表现；二是时间分桶遥测与复合补丁操作在轨 B 端到端消融和固定 `g0` 父代三臂微基准中的激活率与采纳表现。

## Decision

按波次完成 `1A`–`1D`、`2A`–`2B`、`3A`–`3B` 与前置补漏修复，并完成三轮线上实验的独立评测与数据归档。本文不改动源码或既有实验产物，也不含未执行的实验读数。

### 工程实现与校验结果

- `1A`（P5 Tier 0 `reflexRules` 实现与同种子 A/B 验证）：在 `packages/gi-agent/src/runtime/plan-oneshot/` 的 `game-plan-v2.ts`、`rule-chain.ts`、`rule-key.ts`、`validate.ts`、`plan-player-io.ts` 与 `plan-replay.ts` 新增顶层 `reflexRules`。在 5 棵固定树 × 3 对手 × 16 原始种子 × 双座次共 480 对、1,440 局本地 A/B（`packages/gi-agent/output/p5-tier0-ab-verify/REPORT.md`）中，`1a-preview-any` 旧口径（`local/script`）从 `57/2,359 (2.42%)` 降至 `A=0/1,848` 与 `B=0/1,587`，活跃意图口径从 `97/12,729` 降至 `A=7/12,765` 与 `B=14/12,194`；`1b` 非 reflex 紧急规则从 `557` 降至 `0`（`reflexRules` 实际执行点：`A=1,821/17,885` 即 `10.18%`，`B=2,183/17,963` 即 `12.15%`）；胜率变化为 `original 45.83% (220W/259L/1D) → A 44.58% (-1.25 pp, 95% CI [-3.54, +1.04], L→W 16 / W→L 22) / B 44.38% (-1.46 pp, 95% CI [-3.75, +1.04], L→W 16 / W→L 23)`；`signal2ConfirmedDistinct` 旧探针读数为 `481 → A=536` 与 `B=362 (-24.74%)`。Wave 1 校准重算（来源 `packages/gi-agent/output/p5-tier0-ab-verify-calibrated/REPORT.md`，旧产物 `output/p5-tier0-ab-verify/` 保留不动）补充新旧对照：`signal2Confirmed` 为 original `628 → 628`、A `668 → 548 (-120)`、B `457 → 307 (-150)`；`signal2ConfirmedDistinct`（分母 `10,725 / 9,907 / 9,455` 不变）为 original `481 (4.48%) → 481 (4.48%)`、A `536 (5.41%) → 428 (4.32%)`（`-108`，下降 `20.15%`）、B `362 (3.83%) → 231 (2.44%)`（`-131`，下降 `36.19%`）；校准后 A 臂占比不再高于 original，B 臂 231 点中 `p3-tool-prob-206` 占 `216`（`93.51%`），`p2` 占 `14`，`p4` 占 `1`，`p1` 与 `p5` 均为 `0`。机械上浮未消除其他意图可执行备选，已回填至 [p5-and-fsc-reconciliation.md](../../../../packages/gitcg-theory/gi-tcg/framework/p5-and-fsc-reconciliation.md)。
- `1B`（Singles 非退化闸与 NE 概率工具提示词通道）：在 `v3-config.ts`、`v3-postfreeze.ts` 与相关算子文件中新增 `judgeV3SinglesRefresh`（复用 `poolReading.regressed`，在配对均值为负时即使 CI 跨 0 也以 `guard: "mean-regressed"` 拒绝 Singles，另有 `fallback-regressed` 保护）、`evaluatePublished` 接口与自描述 `{ path, hash }`、`V3_OPERATOR_PROB_CHECKPOINT`、`V3_OPERATOR_PROB_TOOL_SECTION`、`singlesValidationGames` 以及 `singles-rejected-keep-general` 事件受理。轨 A 首轮启动时暴露 `runMutate` 传递 `--note-file` 被 `v3-evidence-input.ts` 永久拒绝的问题，已改由 `cli/v3-sandbox-correction.ts` 新增 `v3ProbCheckpointSection` 并在 `cli/run-plan-reflect.ts` 注入 system prompt、`evolution/v3-population-actors.ts` 移除 `--note-file` 修复（4 个测试文件 **176/176** 通过）。
- `1C`（时间分桶遥测离线实现与全量探针）：新增 `temporal-telemetry.ts` 及 10/10 单元测试，并对 Stage 2 与 Stage 3 历史日志运行零费用探针（`packages/gi-agent/output/temporal-telemetry-probe/REPORT.md`）：扫描 452/452 次运行、15,440 局、712,946 个决策点、563,799 个 action 点，0 错配、0 跳过；同分桶胜率偏移校正 $\Delta P(b \mid r)$ 过滤了 `2,489/3,189 (78.05%)` 仅在绝对条件胜率阈值下触发的告警；反思摘要实测 `2,904 chars / ~741 tokens`（上限 `6,000` 字符）。
- `1D`（并发差异审计）：在 `packages/gi-agent/output/p5-concurrency-audit/REPORT.md` 完成 `p1-leilang-d4 × train`、8 个原始种子双座次（16 对）× 4 独立进程（`c1-a/b`、`c4-a/b`）逐点比对，6 组两两比较在胜负、回合数、action 点与逐 `seq` 动作上均为 `0/16` 差异；代码审查识别出 `end-phase-engine.ts` 250 ms 与 `end-phase-settlement.ts` 1,000 ms 两处墙钟超时风险及探针 `.tmp`/`--resume` 风险，已回填至 [p5-and-fsc-reconciliation.md](../../../../packages/gitcg-theory/gi-tcg/framework/p5-and-fsc-reconciliation.md)。
- `2A`（复合补丁操作与静态校验适配）：`plan-patch.ts` 新增 `split_rule` 与 `demote_to_intent`（补丁配额计 1 次逻辑操作，并在 `PatchVerdict` 补充可选 `op`/`targetRef`/`producedRefs`）；`fields-lint.ts` 完成任务 8 精准修复并新增非阻断告警 `split-rule-overlap`；`pattern-stats.ts` 在 `cloneKeyOf` 中纳入 `sets`/`setsTurn`，`probeFlagLatches` 区分开局与循环锁死。5 个测试文件 **430** 条测试通过。
- `2B`（状态变量字段面与对手明牌追踪修复）：`fields.ts` 与 `validate.ts` 新增 `.active.status.<defId>.var.<name>`、`.characters.<charId>.status.<defId>.var.<name>`、`.combatStatus.<defId>.var.<name>` 与 `hand.countCard.<defId>`；`plan-player-io.ts`、`trace.ts` 与 `plan-replay.ts` 新增 `OPP_REVEALED_PLAY_MOVE_REASONS = {equip, createSupport}`、`Set<entityId>` 去重与非行动步结转。后续修复空数组 `oppCardPlayedDefIds: []` 引发的 trace 键冻结回归：恢复空数组省略，并在顶层新增 `PlanTraceFile.oppCardPlayedExact?: true` 与 `useExactOppCardPlayed` 判定。Wave 1 与 Wave 2 交叉测试 **18/18** 文件、**1,070/1,070** 条通过。
- `3A`（墙钟超时与探针检查点加固）：`end-phase-engine.ts` 在 `cachedEndPhaseSnapshot` 中按身份校验驱逐超时或拒绝的 Promise、对定时器调用 `unref?.()`、新增 `failOnTimeout?: boolean` 与 `EndPhaseEngineTimeoutError`（继承 `GiTcgError`，`omitLogs: true`）；`end-phase-settlement.ts` 新增 `SettleCertifiedCloneEndPhaseOptions` 与 `EndPhaseSettlementTimeoutError`；`p5-fsc-candidate-probe.ts` 改用 PID+时间戳+序号临时文件并在 `finally` 清理，`--resume` 校验计划列表、`gameVersion`、`turnSolver` 与探针 schema 指纹。4 个测试文件 **213/213** 通过。
- `3B`（遥测工具通道与选入式提示词）：`temporal-telemetry.ts` 分离 `thenMiss`/不可行候选与真实优先级遮蔽，并从短周期震荡中排除 `opening:0`；新增 `--v3-telemetry-tool`（`query_temporal_aliasing`、`query_shadowing_and_oscillation`、`query_subtree_conflicts`，上限 `telemetryCalls <= 2`、`maxChars <= 6000`）、`--v3-telemetry-push`、选入式片段 `prompts/reflex-rules.md` 与 `prompts/patch-composite-ops.md`，更新 `field-reference.md` 与 `sequence-fields.md`，任务 9 去卡组化 `author-system.md`、`mesh-authoring.md`、`rewrite-system.md` 与 `rewrite-system-v3.md`（旧提示词 SHA 保持不变），重生成 `docs/cli-help.md`。随后补齐 3 处可选参数透传：在 `run-plan-author.ts` 新增 `--v3-telemetry-prompt`，在 `v3-population-actors.ts` 转发 `--v3-telemetry-tool`/`--v3-telemetry-push`/`--v3-telemetry-prompt`，在 `v3-population-operators.ts` 启用遥测时为 `crossover`/`insightMapping` 注入 `V3_OPERATOR_REFLEX_SECTION`（7 个测试文件 **282/282** 通过）。固定 `g0` 微基准前进一步在 `cli/v3-sandbox-correction.ts`、`cli/run-plan-reflect.ts` 与 `evolution/v3-population-operators.ts` 新增 `v3TelemetryCheckpointSection`、`v3TelemetryPushGuidanceSection` 与 `V3_OPERATOR_TELEMETRY_CHECKPOINT`（4 个测试文件 **188/188** 通过）。

### 线上复测与消融实证读数

三轮线上实验统一锁定 `v4.0.0`、`deepseek-flash`（`api.deepseek.com`）、己方雷狼与三棵冻结对手树（`ref-train`、`ref-pub-a`、`ref-pub-b`），均不改动旧实验目录，也未执行 `git commit`。

#### 轨 A 精简 2 臂复测

产物位于 `packages/gi-agent/output/v3-prob-tool-stage3-rerun-20261221/analysis/rerun-report.md`。`caps.games` 上调至 `3,600`（覆盖 Task 5 与 `singlesValidationGames=48` 最坏场景 `3,120` 局）。新封存池 H 使用 32 个原始种子 `1801900001..1801900032`（认领键 `1fa6fb9ad6a94e745acba05ca3f409f11514b09b02bb676efdc6ec1f58b42ffa`）。

| 实验臂 | 调用数 | Token | 费用 CNY | 对局数 | 时长 min | `g1–g3` 采纳 | `judgeV3SinglesRefresh` | H 池 `train` / 合并 | Glicko-2 μ ± φ |
|---|---:|---:|---:|---:|---:|---|---|---:|---:|
| `v3-me-tool-matched` | 57 | 3,180,346 | 7.638549 | 2,464 | 167.0 | `g1` 采纳 | `reject`（`train n=48 Δ=-8.3 pp CI[-18.8, 0.0]`，保留纯 General `8cfe2d67e7c9`） | 43.75% / 64.58% | 1570.5 ± 28.2 |
| `v3-me-tool-prob` | 66 | 3,981,207 | 7.749624 | 3,008 | 215.2 | 无 | `adopt=true`（`a8f25d6ad384`，H `train +4.69 pp, p=0.581`） | 29.69% / 59.90% | 1547.9 ± 28.1 |

- 最终两臂合计 **123** 次调用、**7,161,553** tokens、**¥15.388173**（含首轮 `--note-file` 失败尝试 `failed-attempt-1/` 合计 ¥18.385313），镜像 `prob` `51.56%`。
- `prob` 臂概率工具 **10/10** 受理（`g0` 4、NE `mutate` 2、NE `crossover` 2、`single-train` `calc_dice_feasibility` 1 与 `calc_opp_hold_prob` 1；ME `metaInject` 0），确认 `1B` 修复已将概率工具送入 NE 与 `single-train`。但 `single-train` 的 2 个 `opp.estimate.holdP.333002` 闸门均为 `>= 0.2`（`always_open`，选择率 `0/2`）。
- 差距来源：`matched` 在 `g1` 完成冠军更替（`g0→g3 train +18.75 pp / 合并 +13.02 pp, p=0.0052`），`prob` 全程未采纳。Glicko-2 95% 种子置信区间 `matched [1532.5, 1613.8]` 与 `prob [1515.7, 1592.1]` 重叠。

#### 轨 B 档位 1 两臂 Phase 3 消融

产物位于 `packages/gi-agent/output/v3-phase3-ablation-20261222/analysis/phase3-ablation-report.md`。两臂均以独立单臂 manifest 登记（不设 `comparisonGroup`，避开 `v3-me-prob-comparison/1` 要求不同 `arm` 的约束），均运行 `v3-me-tool-prob`；处理臂开启 `telemetryTool: true`。新封存池 H 使用 32 个原始种子 `1802000001..1802000032`（认领键 `a6c99dd36b3c1dfc4612163cf39c8daccee580bc938ecd8c17d71432747a9b85`）。

| 实验臂 | 调用数 | Token | 费用 CNY | 对局数 | 时长 min | 遥测查询 att/acc | `split` / `demote` | `judgeV3SinglesRefresh` | H 池 `train` / 合并 | Glicko-2 μ ± φ |
|---|---:|---:|---:|---:|---:|---|---|---|---:|---:|
| `prob-ctrl` | 74 | 4,877,153 | 8.49914 | 2,816 | 205.4 | `0 / 0` | `0 / 0` | `reject`（`train n=48 Δ=-27.1 pp CI[-39.6, -14.6]`） | 48.44% / 57.55% | 1537.3 ± 28.1 |
| `prob-phase3-pull` | 67 | 3,583,487 | 7.286445 | 2,368 | 166.4 | `0 / 0` | `0 / 0` | `mean-regressed`（`1B` 新保护分支生效） | 12.50% / 40.63% | 1450.4 ± 28.1 |

- 两臂合计 **141** 次调用、**8,460,640** tokens、**¥15.7856**、5,184 局。两臂 `g1–g3` 均无冠军采纳（全部 `inconclusive`），发布的均为各自 `g0` General。
- H 池配对差 `pull − ctrl` 合并为 `-16.93 pp`（`95% CI [-25.78, -7.81]`，精确 McNemar `p=0.000378`；镜像 `ctrl 56.25%`）；Glicko-2 完整排序 `ref-train 1636.6±29.8 > prob-ctrl 1537.3±28.1 > ref-pub-a 1533.1±27.8 > prob-phase3-pull 1450.4±28.1 > ref-pub-b 1342.3±30.3`。因处理臂遥测查询与复合操作均为 0，且 `g3 == g0`，该差距反映的是 `g0` 抽样方差而非遥测效果。
- 选入特性观察：`reflexRules` 在处理臂出现 4 个计划 / 4 条（`g0×2, g2×1, g3×1`），对照臂 0；`hand.countCard` 在处理臂出现 1 个计划 / 2 次（`211041`、`333008`），对照臂 0；`.status.var` 与 `.combatStatus.var` 两臂均为 0。概率工具 `ctrl` 8/8、`pull` 7/7；未发布的 `g3 single-train` 中 `opp.estimate.holdP.333002` 闸门 `ctrl` 为 `0/1 (0%, >=0.2)`，`pull` 为 `2/2 (100%, >=0.4 / >=0.35)`。

#### 固定 g0 三臂微基准

产物位于 `packages/gi-agent/output/v3-telemetry-fixed-g0-ablation-20261222/analysis/fixed-g0-ablation-report.md`。复用 3 个固定真实 `g0` 父代（`p1` 强、`p2` 弱、`p3` 中段）× 2 次重复 × 3 臂（`ctrl` / `pull-tier1` / `push`）= 18 次 `plan:reflect --patch --turns 8 --temperature 0.2`，零 `g0` 起草费用。Push 摘要长度 `2,374 / 2,182 / 3,128` 字符（均 `< 6,000`）。

| 实验臂 | 调用数 | Token | 费用 CNY | 有效成稿 | 遥测查询 att/acc | `split_rule` att/acc | `demote_to_intent` | 正式 `judgeV3Gate` 采纳 | `train` Δ 均值 [95% CI] |
|---|---:|---:|---:|---:|---|---|---|---|---|
| `ctrl` | 32 | 3,455,825 | 3.4238 | `6/6` | `0 / 0` | `0 / 0` | `0 / 0` | `1/6 (16.67%)` | `+5.21 pp [-2.1, 12.8]` |
| `pull-tier1` | 30 | 3,404,649 | 4.7162 | `6/6` | `2 / 2`（2/6 run） | `2 / 2`（1/6 run） | `0 / 0` | `2/6 (33.33%)` | `+3.47 pp [-5.2, 12.2]` |
| `push` | 38 | 4,157,282 | 3.6264 | `6/6` | `0 / 0` | `0 / 0` | `0 / 0` | `0/6 (0.00%)` | `+5.56 pp [-1.7, 12.8]` |

- 全实验 **18/18 (100%)** 非 salvage 有效成稿，总计 100 次 API 调用、11,017,756 tokens、**¥11.7664**（Token × 公开单价估算，高于启动前 ¥3–5 量级预期）。
- 机制激活：软性 Tier 1 检查点把 `query_*` 调用从轨 B 的 `0/67` 拉到 `2/6`（2 次均为 `query_shadowing_and_oscillation`，受理率 100%；`query_temporal_aliasing` 与 `query_subtree_conflicts` 为 0）；`split_rule` 首次在 `p3.pull-tier1.rep1` 触发 2/2 受理（`general:global:24`、`general:intent:talent_line:global:5`）。但 4/6 的 `pull-tier1` run 仍在 0 查询下直接 `final`，且本轮未出现同 run 的 `query → split_rule` 链式调用。
- 正式采纳明细：`p1.pull-tier1.rep2`（query=1, split=0）`train +20.83 pp [4.2, 37.5]`、`pub-a +21.88 pp [9.4, 37.5]`、`pub-b +12.50 pp [3.1, 25.0]`；`p3.pull-tier1.rep1`（query=0, split=2）`train +14.58 pp [2.1, 27.1]`、`pub-a +3.13 pp`、`pub-b +3.13 pp`；`p3.ctrl.rep1` `train +25.00 pp [10.4, 39.6]`、`pub-a +9.38 pp`、`pub-b +3.13 pp`。`pub-b` 全臂均值中 `pull-tier1` 为 `+6.77 pp [0.0, 13.5]`，其余臂均跨 0。

## Alternatives considered

- **直接继续在全量多代演化上重复跑轨 B 来测试遥测通道**：轨 B 中 `g0` 抽样方差（`-16.93 pp`）完全淹没了单变量效应，且每轮双臂花费约 ¥15.8、耗时约 3.5 小时。因此先切换为固定 `g0` 父代的三臂微基准，省去起草开销并把比较隔离在单次反思步骤。
- **在 `1B` 中继续通过 `--note-file` 给 `runMutate` 注入检查点**：V3 通道 `v3-evidence-input.ts` 永久拒绝 `--note-file` 以防外部未审核文本混入。改为由 harness 直接经 system prompt 注入，既符合输入安全边界，也不影响未启用工具的对照臂。
- **直接将 `query_*` 在首版即设为硬阻断准入**：为保持评测纯粹性与渐进验证，先测纯可选（轨 B）再测软性 Tier 1 检查点（固定 `g0` 微基准）。实证表明两种模式下可选工具均被频繁跳过，才支撑下一步引入一次性的 `final` 重定向测试。
- **仅靠 Push 过滤摘要替代 Pull 按需查询**：虽然 Push 摘要成功控制在 `2.2–3.1K` 字符内，但在固定 `g0` 微基准中 `push` 臂 `0/6` 采纳且 `split_rule` 为 0，说明被动摘要本身未转化为正式采纳。

## Consequences

- **两次复现同一工具使用规律**：纯可选 Pull 工具在无检查点时调用率为 0%（此前 `calc_*` 在 Stage 1 Tier 0 为 `0/4` → 加检查点后 `4/4`；本轮 `query_*` 在轨 B 为 `0/67` → 加软性 Tier 1 检查点后 `2/6`）。若要检验 `query → split_rule` 的真实效用与可重复性，下一步需在 `--v3-telemetry-tool` 下引入 opt-in 的一次性过早 `final` 重定向（首轮 `final` 若 `telemetryCallsUsed === 0` 则退回并提示执行 1 次 `query_*`），并扩大每格重复数或跨卡组复验。
- **`judgeV3SinglesRefresh` 的现实收益与边界**：新增的 `mean-regressed` 与原有 `reject` 在轨 A（`-8.3 pp`）与轨 B（`-27.1 pp` 及负均值）成功拦截退化 `single-train` 进入发布版本；但轨 A 中 `prob` 的 `single-train` 即使放行，净增益仍不显著（`+4.69 pp, p=0.581`）。
- **统计功效与外推限制**：固定 `g0` 微基准每格仅 2 个子代、每臂 6 个样本，三臂 `train` 平均 Δ 均跨 0，且 `split_rule` 仅在 1 个非随机子代上出现，不能作为因果胜率提升证据。所有实测均限定在 `v4.0.0`、`deepseek-flash` 与雷狼卡组。
- **预算与记录层勘误**：Task 5 加 `singlesValidationGames=48` 场景下 `caps.games` 须设为 `3,600`；`packages/gi-agent/output/v3-phase3-ablation-20261222/analysis/phase3-ablation-report.md` 第 9 节 L227 的「对照胜率 43.75%」为笔误，实际指处理臂 `prob-phase3-pull` 胜率 `43.75%`（因既有报告冻结未原地改动，在此注明）。
- **Wave 1 校准读数勘误**：旧探针因 `buildViews` 按首条 `when` 命中短路 `sets`/`setsTurn` 重建，信号 2 读数存在误报。校准后（`packages/gi-agent/output/p5-tier0-ab-verify-calibrated/REPORT.md`）读数与差异原因：A 臂移除 `116(p1)+15(p4)` 误报并恢复 `23(p1)` 漏报（净 `-108`，distinct `536 → 428`、占比 `5.41% → 4.32%`），B 臂移除 `116(p1)+15(p4)` 误报（净 `-131`，distinct `362 → 231`、占比 `3.83% → 2.44%`）；校准后 A 臂占比不再高于 original（`4.48%`）。B 臂残余 231 点中 `p3-tool-prob-206` 占 `216`（`93.51%`），`p2` 占 `14`，`p4` 占 `1`，`p1` 与 `p5` 均为 `0`。需强调 `231` 仅表示探针口径下存在不同可匹配备选，不等同于已证实的漏选或胜率增益；原 `1A` 段落与 `p5-and-fsc-reconciliation.md` 的旧读数保留为历史口径对照。
- **相关提案与后续复验**：[2026-12-20-temporal-telemetry-and-branch-splitting-harness.md](../../proposed/architecture/2026-12-20-temporal-telemetry-and-branch-splitting-harness.md) 保留在 `proposed/` 路径不变，其中时间分桶遥测、复合补丁操作与首轮消融已由本记录承接；后续一次性 Pull 退回引导与雷狼/雷合跨卡组复验已由 [2026-12-23-b2-crossdeck-telemetry-require-query-results.md](2026-12-23-b2-crossdeck-telemetry-require-query-results.md) 完成并归档。
