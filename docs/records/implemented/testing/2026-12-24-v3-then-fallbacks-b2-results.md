# Agent Note: 方向一规则内动作备选链（thenFallbacks）B2 跨卡组单变量实验结果

Status: implemented — 已完成规则内可选 thenFallbacks 动作备选链、--v3-then-fallbacks 接入与跨卡组 32 次固定父代反思和 E1 CRN 评测

## Problem

[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 的方向一验证项二提出规则内动作备选链：在不启用跨意图仲裁的前提下，允许单条规则的首选动作无匹配候选时按顺序尝试同规则内的备选动作，同时把旗标写入严格绑定到实际执行的获选项，并保留细粒度选项失败归因。在方向五的两阶段诊断完成后（B2 反思态 `0/16` 声明，5A 起草态 `11/12` 声明但合并 ΔWR `+0.06 pp`），本实验用于回答两个问题：一是模型在标准 `--patch` 反思环路中是否会自发采用 `thenFallbacks`（对比需要候选回放的 `cand.exists.*`）；二是实际声明的备选链能否在 E1 对局中完成真实次选恢复与动作改选，并在正式 `judgeV3Gate` 与 E1 CRN 配对差分上带来可归因收益。

## Decision

按方向一验证项二完成 `ThenFallbackOptionV1` 与 `DecisionRuleV1.thenFallbacks` 的执行、校验、补丁、静态检查、V4 行为身份 `thenFallbacks` 能力、`prompts/then-fallbacks.md` 与 `--v3-then-fallbacks` 选入接入，然后执行跨卡组固定真实父代的 32 次反思（4 父代 × 4 重复 × 2 臂）与零模型调用的离线 E1 CRN 评测及五级采纳漏斗分析。本次归档只记录工作树实现与 `packages/gi-agent/output/v3-then-fallbacks-b2-20261224/` 产物，不改动源码或既有 `output/*` 目录，也未执行 `git commit`。

### 工程实现与校验面

- `packages/gi-agent/src/runtime/plan-oneshot/game-plan-v1.ts`：保持 `DecisionRuleV1.then: ActionSpecV1` 单动作形状不变以确保全量向后兼容，新增 `ThenFallbackOptionV1`（`{ then, sets?, setsTurn?, reason? }`）与 `DecisionRuleV1.thenFallbacks?: ThenFallbackOptionV1[]`。缺省该键时行为、校验、trace 与哈希不变。
- `packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts` 与 `trace.ts`：`rule.when` 为真时依次考察 `[option 0 = 原 then/sets/setsTurn, ...thenFallbacks]`，首个产生非空匹配的选项获选并复用生产决胜排序（`hand?.compare`、`candidateTieBreakScore`、候选索引）。`sets` / `setsTurn` 严格绑定到获选项（次选获选时不写入首选旗标，且沿用 spend/search/localSearch 改写守卫）。trace 保留父规则键，仅在规则声明 `thenFallbacks` 时写入增量可选键 `thenChain` 与 `thenChainMisses`（区分 `veto`、`budget`、`availability`、`preview-filtered`、`disabled`、`constraint`）。
- `packages/gi-agent/src/runtime/plan-oneshot/validate.ts`、`plan-patch.ts`、`fields-lint.ts`：`validate.ts` 校验 `thenFallbacks` 为长度 `1..4` 的非空数组，逐项复用 `validateThenSpec` 与旗标校验并拒收未知键；`plan-patch.ts` 在 `revise`（支持 `null` 清空）、`add`、`split_rule` 子规则与 `add_intent`/`revise_intent` 规则中完整支持 `thenFallbacks`；`fields-lint.ts` 在 `cardFaceFindings` 等检查中同步扫描 `thenFallbacks[].then`。
- `packages/gi-agent/src/runtime/plan-oneshot/evolution/v4-behavior-id.ts`：`ROUTE_A_PLAN_FEATURES` 与 `v3BehaviorId` 保持不变，`V4_PLAN_FEATURES` 追加 `"thenFallbacks"`，任意规则存在 `thenFallbacks` 时经 `behaviorIdOf` 自动切换至 V4 行为身份。
- `packages/gi-agent/src/runtime/plan-oneshot/prompts/then-fallbacks.md`、`cli/plan-prompts.ts`、`cli/run-plan-reflect.ts` 与 `docs/cli-help.md`：新增去卡组化英文提示片段与 `--v3-then-fallbacks`（要求 `--evolution-v3`），关闭态提示词逐字节不变；`pnpm exec gnx scripts/docs/cli-help.ts --check` 返回 `cli-help: 与源码一致`。
- 单测校验：10 个核心测试文件（`plan-player-io.test.ts`、`validate.test.ts`、`plan-patch.test.ts`、`plan-patch-intent.test.ts`、`fields-lint.test.ts`、`fields-lint-v3.test.ts`、`v4-behavior-id.test.ts`、`plan-prompts.test.ts`、`run-plan-reflect-wiring.test.ts`、`v3-sandbox-entrypoints.test.ts`）合计 **918/918** 通过（首次并行运行中 `plan-patch.test.ts` 第 1674 行归档绑定用例在高负载 I/O 下触发 5000 ms 超时，随后单独复跑 `plan-patch.test.ts` 87/87 于 137 ms 通过）。

### 实验口径与成稿成本

- 工作区与产物：`packages/gi-agent/output/v3-then-fallbacks-b2-20261224/`，报告 `analysis/then-fallbacks-b2-report.md`（机器可读 `analysis/then-fallbacks-b2-report.json`，漏斗 `analysis/then-fallbacks-b2-funnel.json`，评测 `analysis/evaluation.json`，逐次记录 `analysis/reflect-runs.json`）。
- 4 个固定真实父代（零 `g0`/`r0` 起草费用）：雷狼 `leilang-p1`（`4f82245d4c07`，强，纯 General）、`leilang-p3`（`05b27af7f891`，中段，纯 General）；雷合 `leihe-p1`（`c387f43d597f`，强，含 `singles: [train-water, train-geo]`）、`leihe-p2`（`6d4ee509dd6a`，弱，含同两个 single 层）。封存池 H 未参与设计、运行或评估。
- 单变量两臂与规模：`ctrl`（无新旗标）vs `then-fallbacks`（仅加 `--v3-then-fallbacks`），4 父代 × 4 独立重复（`rep1..rep4`）× 2 臂 = **32 次反思**。公共参数沿用 B2：`v4.0.0`、`deepseek-flash`、`--patch --turns 8 --evidence engine-only --sequence-fields on --option-sequences off --evolution-v3 --stream --v3-sandbox --v3-prob-tool --round 0 --temperature 0.2 --max-tokens 65536`；预算硬上限 **¥25**。
- 离线 E1 CRN 评测（零模型调用）：36 个去重组合、126 个 ref 批次全部完成（`behaviorIdOf` 去重），调用正式 `judgeV3Gate` 与 10,000 次 raw-seed 簇 bootstrap（95% CI）。

| 分组 | 实验臂 | runs | API calls | prompt tokens | completion tokens | cached tokens | CNY | 非 salvage final | `turn_cap_draft` | failed |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 雷狼 | `ctrl` | 8 | 36 | 3,500,737 | 512,989 | 3,403,392 | 4.4347 | `8/8` | 0 | 0 |
| 雷狼 | `then-fallbacks` | 8 | 46 | 4,511,319 | 603,910 | 4,286,848 | 5.4517 | `8/8` | 0 | 0 |
| 雷合 | `ctrl` | 8 | 44 | 5,501,916 | 588,028 | 5,383,552 | 5.1563 | `8/8` | 0 | 0 |
| 雷合 | `then-fallbacks` | 8 | 47 | 5,875,671 | 627,662 | 5,600,893 | 5.7949 | `8/8` | 0 | 0 |
| 合并 | `ctrl` | 16 | 80 | 9,002,653 | 1,101,017 | 8,786,944 | 9.5910 | `16/16` | 0 | 0 |
| 合并 | `then-fallbacks` | 16 | 93 | 10,386,990 | 1,231,572 | 9,887,741 | 11.2466 | `16/16` | 0 | 0 |

全实验 **32/32（100%）** 为非 salvage 有效 `final`，**0 次 `turn_cap_draft`**、0 次 salvage、0 次失败；总计 **173** 次 API 调用、**21,722,232** tokens、估算总费用 **¥20.8376**（硬上限 ¥25 内）。

### 五级采纳漏斗

| 层级 | 指标 | `ctrl` | `then-fallbacks` | 说明 |
|---|---|---:|---:|---|
| 1 声明 | 最终落盘计划声明 `thenFallbacks` 的 run 数 | `0/16`（0.00%） | **`4/16`（25.00%）** | 全部集中在雷狼 `4/8`（50.00%）；雷合 `0/8` |
| 1 声明 | 声明规则数 / 链长 / 所在层 | 0 | 10 条（2 选项×8、3 选项×2） | `global`×8、`intent.rules`×2；`portfolio:general`×10；reasoning 提及 `8/16`（208 次） |
| 2 恢复 | E1 首选命中 `option 0` / 次选恢复 `option 1+` | `0 / 0` | **`818 / 347`** | 次选恢复占全部命中 `29.79%`（347/1,165） |
| 2 恢复 | 整链失败 / 整链内部失败原因 | 0 | `870` | 内部失败：`constraint` `950`、`availability` `790`；`veto`/`budget`/`preview-filtered`/`disabled` 均为 `0` |
| 3 改选 | 相对父代同种子配对比较点 / 改选点（改选率） | `73,309 / 34,958`（47.69%） | `73,547 / 34,252`（46.57%） | 其中 **`327/347`（94.24%）** 次选恢复改变了实际动作（占雷狼比较点 `1.05%`） |
| 4 采纳 | 正式 `judgeV3Gate` adopt | `4/16`（25.00%） | `4/16`（25.00%） | `then-fallbacks` 0 例 `public-ref-regressed`（`ctrl` 2 例）；声明子代 `leilang-p3.then-fallbacks.rep1` 获 `adopt` |

- 4 个声明子代为 `leilang-p1.then-fallbacks.rep2`（2 条规则，45 次提及）、`leilang-p3.then-fallbacks.rep1`（1 条，23 次）、`leilang-p3.then-fallbacks.rep3`（1 条，33 次）、`leilang-p3.then-fallbacks.rep4`（6 条，74 次）。典型用法是在 `elementalTuning` 等规则的弃牌过滤（如禁止烧核心牌）导致 `constraint` 未命中时，追加如 `duplicates_only` 等分层降级备选。
- 全部命中中的选项失败原因合计为 `constraint` `1,297`、`availability` `790`（`veto` / `budget` / `preview-filtered` / `disabled` 均为 `0`）；雷合有 4/8 次在 reasoning 中讨论了 `thenFallbacks`（33 次），但最终未落盘声明（如 `leihe-p1.rep1/rep2` 权衡后放弃）。

### 正式 Gate 与 E1 CRN 配对差分

| 分组 / 对比 | `evolution` 合并池 ΔWR [95% CI] | `public-ref` 合并池 ΔWR [95% CI] | 全部参照合并 ΔWR [95% CI] |
|---|---|---|---|
| 雷狼 `ctrl` | `+9.38 pp [4.17, 14.58]` | `+2.15 pp [-3.32, 8.20]` | `+5.25 pp [0.88, 9.93]` |
| 雷狼 `then-fallbacks` | `+9.90 pp [2.87, 17.19]` | `+7.62 pp [1.56, 13.87]` | `+8.59 pp [4.50, 13.28]` |
| 雷狼两臂差 `then-fallbacks − ctrl` | `+0.52 pp [-3.91, 4.95]` | `+5.47 pp [2.73, 8.01]` | `+3.35 pp [1.07, 5.54]` |
| 雷合 `ctrl` | `+6.90 pp [1.82, 11.85]` | `+11.91 pp [4.69, 18.55]` | `+8.91 pp [4.90, 13.01]` |
| 雷合 `then-fallbacks` | `+4.82 pp [0.52, 9.38]` | `+6.84 pp [1.56, 12.50]` | `+5.63 pp [2.40, 9.13]` |
| 雷合两臂差 `then-fallbacks − ctrl` | `-2.08 pp [-5.34, 1.17]` | `-5.08 pp [-9.18, -0.98]` | `-3.28 pp [-5.86, -0.58]` |
| 合并 `ctrl` | `+7.73 pp [3.84, 11.52]` | `+7.03 pp [2.25, 12.01]` | `+7.40 pp [4.42, 10.45]` |
| 合并 `then-fallbacks` | `+6.51 pp [2.70, 10.53]` | `+7.23 pp [3.22, 11.43]` | `+6.85 pp [4.30, 9.61]` |
| 合并两臂差 `then-fallbacks − ctrl` | `-1.22 pp [-3.90, 1.49]` | `+0.20 pp [-2.93, 3.22]` | `-0.55 pp [-2.63, 1.54]` |

- **雷狼内部声明与未声明子代拆分（归因核查）**：`then-fallbacks` 臂 4 个声明子代的均值相对父代为 `train +10.42 pp / pub-a +5.47 pp / pub-b +4.69 pp`（4/4 在三个参照上均非负，其中 `leilang-p3.rep1` 获 `adopt`）；而 4 个未声明子代的均值为 `train +9.38 pp / pub-a +13.28 pp / pub-b +7.03 pp`（含 `leilang-p1.rep4` 单次高值 `train +16.67 pp / pub-a +25.00 pp / pub-b +18.75 pp`）。因此雷狼 `public-ref +5.47 pp` 的主体由未声明子代贡献，不能直接把雷狼臂间差归因为 `thenFallbacks` 的因果胜率收益。
- 合并池两臂差三个指标的 95% CI 全部跨 0，且雷合 `0/8` 声明却出现 `all -3.28 pp [-5.86, -0.58]`，进一步确认跨卡组单变量方差显著。

## Alternatives considered

- **把 `DecisionRuleV1.then` 直接改为数组**：会破坏大量既有计划、静态校验器、补丁寻址与历史产物兼容；保留 `then` 单动作并新增可选 `thenFallbacks` 使旧树与旧 trace 逐字节不变。
- **让次选获选时沿用父规则的 `sets` / `setsTurn`**：首选动作未执行却写入对应旗标会污染后续状态判定；改为严格绑定到获选项自身的 `sets` / `setsTurn`。
- **把 `thenFallbacks` 的失败统一混入旧 `thenMiss`**：无法区分预算拦截、战术否决与真正条件不匹配；改为新增可选 `thenChain` 与 `thenChainMisses` 逐选项记录失败种类。
- **强制模型在 B2 实验中必须使用 `thenFallbacks`**：会把自发采纳率与恢复效用混杂；保持可选才能测出真实的跨卡组声明差异（雷狼 `4/8` vs 雷合 `0/8`）。

## Consequences

- **工程与自发采纳均优于方向五反思态**：与 `cand.exists.*`（B2 `0/16`）和 `split_rule`/`demote_to_intent`（B2 `0/16`）相比，`thenFallbacks` 无需新增候选回放即可在标准 `--patch` 反思中被模型自然采用（雷狼 `4/8`、合并 `4/16`），且在真实对局中产生了 `347` 次次选恢复与 `327` 次动作改选（`94.24%` 转化为真实不同动作），验证了其机制实用性。
- **尚不足以宣称因果胜率提升**：合并池配对差 95% CI 全部跨 0（`all -0.55 pp [-2.63, 1.54]`），雷狼正差（`all +3.35 pp`）的主要 `public-ref` 贡献来自未声明子代，而未声明任何备选链的雷合出现负差（`all -3.28 pp`）。保留该功能作为低风险 opt-in 表达能力是合理的，但不得作为已证实的胜率增益机制宣称。
- **统计与外推边界**：每格仅 4 次独立反思，单一模型 `deepseek-flash`、`v4.0.0`、雷狼/雷合两套卡组，未触碰封存池 H；raw-seed 簇 bootstrap 只刻画对局种子方差，不覆盖模型采样方差。
- **关联记录更新**：[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 已同步回填本次 `thenFallbacks` 实证读数与链接；提案第一阶段全部验证项（探针校准、身份版本化、三臂重评、方向五两轮、方向一备选链 B2）均已闭环归档。
