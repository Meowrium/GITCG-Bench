# Agent Note: P5 探针校准、行为身份版本化与冻结树三臂重评实验结果

Status: implemented — 已完成 P5 探针校准重算、v4 行为身份版本化与 default / entry-reeval/1 / pre-fallback/1 三臂冻结树零模型费用对照，并归档读数与证据边界

## Problem

[2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md](2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md) 归档的 P5 探针读数存在三类未决问题。其一，[审阅复算](../../../../packages/gi-agent/docs/review.md) 指出 `p5-tier0-ab-verify.ts` 的静态回放按首条 `when` 命中的规则短路重建 `sets` / `setsTurn`，且取首个匹配项而非生产路径的多候选决胜，导致 `signal2Confirmed` 与 `signal2ConfirmedDistinct` 把已关闭的入口算作就绪；A 臂与 B 臂各有 116 个 `p1` 决策点与已执行的 `axis_b_setup` 冲突，需要以逐拍 `flagsSet` 重放并复用生产筛选与决胜逻辑重算。其二，B2 所用的 `v3BehaviorId` 顶层白名单未覆盖 `reflexRules`，也无法区分新增的执行策略开关，同一冻结树的不同实验臂会被合并去重。其三，P5 方案二只做到结构对照，尚未在冻结树上用零模型费用实机测量纯入口重评与回落前可执行提议的差别，也未给出配对胜率、行为诊断与统计边界。

## Decision

Wave 1 先校准探针并固定反例，再把行为身份版本化；Wave 2 在同一批 5 棵冻结计划与 3 个对手上做三臂零模型费用对照，仅改变 `PlanPlayerIOOptions.intentExecutionPolicy`。本文只做机械重算、身份版本化与实机对照，不调用模型、不改冻结计划文件、不改既有 `output/` 目录，也不执行 `git commit`。本文同时注明已冻结报告 `packages/gi-agent/output/p5-reeval-ab-verify/REPORT.md` 证据边界一句的措辞勘误，并只修正脚本模板中的对应一行。

### Wave 1：探针校准

- `packages/gi-agent/scripts/analysis/p5-tier0-ab-verify.ts`：删除按首条 `when` 命中短路重建旗标的静态路径，改为逐拍消费上一拍 trace 的 `flagsSet`（空数组表示确定无写入，缺键才回退旧规则推断）；同时把候选筛选与决胜改为复用生产实现（`candidateTieBreakScore`、`resolveHandPolicy` 与 `candidateMatchesSpec`），取代取首个匹配项。
- `packages/gi-agent/src/runtime/plan-oneshot/plan-replay.ts`：`ReplayPoint` 新增可选 `flagsSet`，回放优先按它逐拍重建 `game:` / `turn:` 旗标，仅在缺键时回退旧的按规则推断；新增固定反例回归 `p5-tier0-ab-verify.test.ts`，以 `p1-leilang-d4__pub-a__71003__s1` 的 B 臂验证第 3 拍 `axis_b_setup` 写入 `axis_b` 后第 6 拍不再由已关闭的 `axis_c_setup` 提议，并以清空该写入的正对照确认 332004 确实可执行。
- 单测：校准相关测试文件共 **182** 项全部通过。
- 重算规模与对照：沿用同一批 480 对 / 1,440 局（5 棵冻结树 × 3 对手 × 16 原始种子 × 双座次），只重算审计，不重跑对局。新旧读数对照（分母保持 `10,725 / 9,907 / 9,455` 不变）：

| 指标 | original（原 → 校准） | 变体 A（原 → 校准） | 变体 B（原 → 校准） |
|---|---|---|---|
| `signal2Confirmed` | `628 → 628` | `668 → 548`（`-120`） | `457 → 307`（`-150`） |
| `signal2ConfirmedDistinct` | `481 (4.48%) → 481 (4.48%)` | `536 (5.41%) → 428 (4.32%)`（`-108`） | `362 (3.83%) → 231 (2.44%)`（`-131`） |

- 误差归因：A 臂移除 `116(p1) + 15(p4)` 个误报并恢复 `23(p1)` 个漏报，净 `-108`；B 臂移除 `116(p1) + 15(p4)` 个误报，净 `-131`。校准后 A 臂占比（`4.32%`）不再高于 original（`4.48%`）。B 臂残余 231 点中 `p3-tool-prob-206` 占 `216`（`93.51%`），`p2` 占 `14`，`p4` 占 `1`，`p1` 与 `p5` 均为 `0`。
- 另一项同覆盖差异：本次 original 的 `signal2ReadyEntry` 为 `2,154 / 10,725 (20.08%)`，旧探针为 `2,176 / 10,725 (20.29%)`；该差异已在报告中单列，未并入上述归因。残余 `231` 仅表示探针口径下存在不同可匹配备选，不等同于已证实的漏选或胜率增益。

### Wave 1：行为身份版本化

- `packages/gi-agent/src/runtime/plan-oneshot/evolution/v4-behavior-id.ts`：`v3BehaviorId` 逐字节不变；`V4_PLAN_FEATURES` 纳入 `reflexRules` 并由新增的 `ROUTE_A_PLAN_FEATURES` 组合出全集，保持 Route A 已登记的七项能力不变；`V4RunConfigV1` 与 `parseV4RunConfig` 新增可选版本化 `executionPolicy`（形如 `entry-reeval/1`），进入 `v4RunConfigCanonicalOf` 与身份哈希；空配置拒绝判据同步纳入执行策略。
- 现役生产入口审计：`v3-actors.ts`、`v3-population-actors.ts`、`v3-population-cycle.ts`、`v3-population-games.ts`、`v3-population-operator-ports.ts`、`v3-population-operators.ts` 与 `v3-postfreeze.ts` 的身份计算均经 `behaviorIdOf(layers, config | null)` 分派，未发现绕过版本化的入口；无 V4 字段的旧树在 `null` 路径下直接返回 `v3BehaviorId(layers)`。
- 单测：身份相关测试共 **204** 项全部通过，其中 `v4-behavior-id.test.ts` 覆盖 `reflexRules` 字段触发 V4、Route A 能力列表不含 `executionPolicy`、非法策略标识拒绝与不同策略三臂互异。

### Wave 2：冻结树三臂重评

- `packages/gi-agent/src/runtime/plan-oneshot/intent-machine.ts` 与 `plan-player-io.ts`：`IntentExecutionPolicy` 与 `PlanPlayerIOOptions.intentExecutionPolicy` 取 `default` / `entry-reeval/1` / `pre-fallback/1`。`default` 保持原链；`entry-reeval/1` 在停留原意图时按 `entryOrder` 重评入口，切换新意图时重置计数与脚本游标；`pre-fallback/1` 仅在 Tier 0 与活跃意图局部规则均未命中、即将回落到阶段或全局层时，在独立副本上按 `entryOrder` 试选其他就绪意图的可执行局部动作，以单拍借用方式提交，不切换持久 `activeIntent`，不推进引擎。两条策略均在 trace 的 `intentPolicy` 中记录 `reevalSwitch` 或 `preFallbackBorrow`。
- 单测：三臂策略相关测试共 **218** 项全部通过。
- 实验规模与配置：5 棵冻结计划（默认 B 变体）× 3 个冻结对手 × 16 个原始种子 × 双座次 = 480 个身份 × 3 臂 = 1,440 局，`v4.0.0`，`concurrency=4`，`turnSolver` 关闭，计划侧仅 `intentExecutionPolicy` 不同；配对/完整性错误 0 条，完整矩阵通过。三臂行为身份互异，且 5 棵树均含 `top:reflexRules`，`default` 身份等于 `behaviorIdOf(layers, null)` 而**不等于** `v3BehaviorId`（详见 `Consequences` 的勘误）。

| 比较 | 基准 W/L/D | 基准胜率 | 处理 W/L/D | 处理胜率 | ΔWR | 95% CI | L→W | W→L | 精确 McNemar p |
|---|---|---|---|---|---|---|---|---|---|
| `default → entry-reeval/1` | `213/265/2` | `44.38%` | `213/266/1` | `44.38%` | `+0.00 pp` | `[-1.04, +1.04]` | 3 | 4 | `1.0000` |
| `default → pre-fallback/1` | `213/265/2` | `44.38%` | `216/262/2` | `45.00%` | `+0.63 pp` | `[-0.63, +1.88]` | 7 | 4 | `0.5488` |
| `entry-reeval/1 → pre-fallback/1` | `213/266/1` | `44.38%` | `216/262/2` | `45.00%` | `+0.63 pp` | `[-0.63, +2.08]` | 8 | 4 | `0.3877` |

- 行为诊断（全 480 身份）：

| 臂 | action 点 | 改选（借用） | 重评切换 | 回落至全局/phase | 意图切换 | 2 步短周期震荡 | 总耗时（s） |
|---|---:|---:|---:|---:|---:|---:|---:|
| `default` | 17,963 | 0 | 0 | 9,115 | 902 | 295 | 817.1 |
| `entry-reeval/1` | 17,958 | 0 | 259 | 9,089 | 907 | 392 | 809.5 |
| `pre-fallback/1` | 17,913 | 147 | 0 | 8,939 | 905 | 282 | 801.7 |

- `entry-reeval/1` 把 2 步震荡从 `295` 升到 `392`，`p3-tool-prob-206` 的 `b_chongyun` 活跃回落点从 `985` 升到 `1,041`，该计划胜率维持 `39.58%`；`pre-fallback/1` 的 147 拍借用中 `132` 拍发生在 `p3-tool-prob-206`，`b_chongyun` 作为来源意图被借用 `72` 拍，其活跃回落点降至 `899`，全矩阵 2 步震荡降至 `282`，总耗时从 `817.1s` 降到 `801.7s`。
- `p3-tool-prob-206` 上 `pre-fallback/1` 相对 `default` 胜率从 `39.58%` 升到 `41.67%`（`+2.08 pp`，L→W 6 / W→L 4），但该计划只占 96 对，合并池区间仍跨 0。

## Alternatives considered

- **只按审阅意见扣减 116 个冲突点**：扣减只能修正已定位的一类误报，无法覆盖漏报与多候选决胜差异，且会把不同分母下的计数差当作净效果。改为逐拍重放 `flagsSet` 并复用生产筛选与决胜逻辑，同时保留旧读数并列对照。
- **直接修改 `v3BehaviorId` 纳入 `reflexRules` 与执行策略**：会破坏已发布 run 的身份兼容，使历史产物自报身份与重算身份对不上。改为新增版本化 `v4BehaviorId` 并由 `behaviorIdOf` 统一分派，旧模式字节不变。
- **只跑纯入口重评或直接实现完整的跨意图并行仲裁**：纯入口重评只按入口与优先级挑意图，最高优先级意图可能付不起费用；完整并行仲裁需要维护多套状态槽位、互斥与更新规则，改动远大于本次零模型费用对照。因此把三臂对照限定在 `default`、`entry-reeval/1` 与单拍借用的 `pre-fallback/1`，用行为诊断与配对区间先判断方向。
- **在原 `output/p5-reeval-ab-verify/REPORT.md` 上原地改写措辞**：该报告已冻结，改写会破坏产物字节一致性。改为在新归档记录中注明勘误，并只修正脚本模板中的一行，供后续重跑使用。

## Consequences

- **证据边界**：三臂对照的配对 ΔWR 95% CI 均跨 0（`+0.00 pp [-1.04, +1.04]` 与 `+0.63 pp [-0.63, +1.88]`），精确 McNemar p 分别为 `1.0000` 与 `0.5488`。现有读数只支持「`pre-fallback/1` 的机制稳定性优于纯入口重评」——借用集中在少数意图、震荡与回落点下降、耗时未增——**不构成冻结树显著胜率提升的证明**。结论限定在 5 棵冻结计划、3 个对手、16 个原始种子、`v4.0.0` 与 `concurrency=4`；bootstrap 以原始种子为 cluster，区间只描述固定计划/对手/引擎下的统计波动，不覆盖计划选择或版本变化；行为诊断来自 trace 字段，只描述执行期读数，不证明因果收益。
- **探针校准改变了旧读数的解释**：校准后 `signal2ConfirmedDistinct` 的 A 臂从 `536 (5.41%)` 降到 `428 (4.32%)`，不再高于 original；B 臂残余 `231` 中 `93.51%` 集中在 `p3-tool-prob-206`。`231` 仅表示探针口径下存在不同可匹配备选，不能当作已证实的漏选数，也不能直接推出方案二实现后的胜率。
- **行为身份隔离已落地**：`reflexRules` 与 `executionPolicy` 均进入 V4 身份，三臂身份互异且 `v3BehaviorId` 保持不变；无 V4 字段的旧树仍逐字节等于 `v3BehaviorId(layers)`，含 `reflexRules` 等 V4 字段的树按字段自动推导切换 V4 身份。
- **已冻结报告的措辞勘误**：`packages/gi-agent/output/p5-reeval-ab-verify/REPORT.md` L204 起的「证据边界」一节中，「default 臂身份与 v3BehaviorId 相同（逐字节兼容旧身份）」（该句在 L206）不准确。本次 5 棵冻结树均含顶层 `reflexRules`，`default` 身份等于 `behaviorIdOf(layers, null)`（由字段推导为 V4 身份），仅**无 V4 字段的旧树**才等于 `v3BehaviorId`；报告自身的身份表与硬核对已给出该口径（如 `p1-leilang-d4` 的 `default=519f3bf3…` 与 `v3BehaviorId=22a63f33…` 不同）。已冻结报告不改动；[p5-reeval-ab-verify.ts](../../../../packages/gi-agent/scripts/analysis/p5-reeval-ab-verify.ts) 的对应报告模板行已修正为上述准确措辞。
- **与既有文档的关系**：本文承接 [2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 方向一的两个验证项与 [p5-and-fsc-reconciliation.md](../../../../packages/gitcg-theory/gi-tcg/framework/p5-and-fsc-reconciliation.md) 方案二的评估判据；Wave 1 校准读数的误差归因与 [2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md](2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md) 的「Wave 1 校准读数勘误」一致，两篇文档均已回填 Wave 2 三臂实测结果并链接至本记录。
