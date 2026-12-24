# Agent Note: B2 跨卡组固定父代遥测强制查询实验结果

Status: implemented — 已完成 --v3-telemetry-require-query 实现、单测、CLI 帮助同步，以及雷狼与雷合 32 次固定父代反思和 E1 CRN 评测

## Problem

在 [2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md](2026-12-22-phase3-telemetry-branch-splitting-and-v3-hardening-results.md) 的固定 `g0` 三臂微基准中，软性 Tier 1 检查点仅将 Pull 遥测查询率提升至 `2/6`，`split_rule` 仅在 1 次独立子代中触发且未出现同次运行的 `query_* → split_rule / demote_to_intent` 链式调用，同时样本仅覆盖单一雷狼卡组。

B2 实验用于验证两项问题：一是在 `--v3-telemetry-tool` 下增加选入式一次性过早 `final` 退回（`--v3-telemetry-require-query`），能否在不诱发 `turn_cap_draft` 的前提下将查询覆盖率拉近 100%；二是将样本扩展至雷狼与雷合两套卡组、共 4 个真实父代后，查询覆盖提升能否激活 `split_rule` / `demote_to_intent` 与同次链式调用，并在正式 `judgeV3Gate` 与 E1 CRN 配对差分上带来相对 `ctrl` 的显著增益。

## Decision

按阶段完成 `--v3-telemetry-require-query` 实现、单测与 CLI 帮助同步，执行 4 父代预检与 32 次固定父代反思（零起草成本），并对去重子代完成离线 CPU-only E1 CRN 评测与 10,000 次原始种子簇 bootstrap 分析。本文不改动源码或既有 `output/*` 目录，也未执行 `git commit`。

### 工程改动与单测校验

- `packages/gi-agent/src/runtime/plan-oneshot/cli/v3-sandbox-correction.ts`：`V3TelemetryGateFlags` 新增可选 `v3TelemetryRequireQuery`；`assertV3TelemetryGate` 校验开启该旗标时必须同时启用 `--v3-telemetry-tool`；`v3TelemetryCheckpointSection(telemetryTools, requireQuery = false)` 在两者均为 `true` 时于末尾追加一句去卡组化的通用英文提示，默认关闭时输出与原文本逐字节一致。
- `packages/gi-agent/src/runtime/plan-oneshot/cli/agent-loop.ts`：`FinalGateResult` 新增可选 `redirectMessage?: string`，`finalGate` 参数扩展为 `(result, pos?: AgentLoopTurnPosition)`，`HarnessStats.telemetry` 新增可选 `finalRedirects?: number`。当 `!gate.passed` 且返回 `redirectMessage` 时，以 `withTurnBudget(gate.redirectMessage, turn, remaining)` 回注而不套用旧的强制确认措辞。
- `packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-reflect.ts`：`ReflectArgs` 与 `KNOWN_REFLECT_FLAGS` 新增 `--v3-telemetry-require-query`（保留原有 `"--v3-telemetry-tool", "--v3-telemetry-push"` 子串）；在 `runAgentLoop` 前声明 `let telemetryFinalRedirects = 0`；在 `finalGate` 顶部按 `(pos?.remaining ?? 0) >= 1` 与 `(sandboxHandler?.snapshot().telemetryCallsUsed ?? 0) === 0` 保护执行至多一次退回；仅在开启该旗标时把 `finalRedirects` 写入 `outcome.stats.telemetry`。
- 单测与文档同步：在 `v3-sandbox-correction.test.ts`、`agent-loop.test.ts`、`run-plan-reflect-wiring.test.ts` 与 `v3-sandbox-entrypoints.test.ts` 新增 12 条单测，本地复跑 4 个测试文件共 **256/256** 通过；重生成并校验 [cli-help.md](../../../../docs/cli-help.md)，执行 `pnpm exec gnx scripts/docs/cli-help.ts --check` 返回 `cli-help: 与源码一致`。

### 实验口径与预检

- 工作区与报告：`packages/gi-agent/output/v3-telemetry-b2-crossdeck-20261222/`（报告 `analysis/b2-crossdeck-report.md`，机器可读结果 `analysis/b2-crossdeck-report.json`，预检 `preflight/preflight-report.json`）。
- 4 个固定真实父代（零 `g0`/`r0` 起草费用）：`leilang-p1`（`4f82245d4c07`，雷狼强，纯 General，E0 24 seeds / 48 局）、`leilang-p3`（`05b27af7f891`，雷狼中段，纯 General，E0 24 seeds / 48 局）、`leihe-p1`（`c387f43d597f`，雷合强，含 `singles: [train-water, train-geo]`，E0 32 seeds / 128 局）、`leihe-p2`（`6d4ee509dd6a`，雷合弱，含同两个 single 层，E0 32 seeds / 128 局；`pub-a` 与 `pub-b` 严格不进入反思证据）。
- 单变量双臂与规模：`ctrl`（无遥测旗标）vs `pull-enforced`（`--v3-telemetry-tool --v3-telemetry-require-query`），4 父代 × 4 独立重复（`rep1..rep4`）× 2 臂 = **32 次反思**。公共参数为 `v4.0.0`、`deepseek-flash`、`--patch --turns 8 --evidence engine-only --sequence-fields on --option-sequences off --evolution-v3 --stream --v3-sandbox --v3-prob-tool --round 0 --temperature 0.2 --max-tokens 65536`，未设 CNY 硬上限。首轮启动因脚本 `seed-pools` 路径拼接错误在 4 秒内全部失败（0 次付费模型调用），修正后重跑全部 32 次。
- 预检结果：4 个父代全部通过 `loadPortfolioWithValidation`、`auditV3Evidence` 与 `loadTemporalTelemetryGames`（0 错误）。三类工具输出中，`query_temporal_aliasing`（`624–681` 字符）在 4 个父代均存在 `hasCrossRoundDivergence=true`；`query_shadowing_and_oscillation`（`1,939–2,269` 字符）均存在 `hasPriorityShadowing=true` 与 `hasShortCycleOscillations=true`；`query_subtree_conflicts`（`845–886` 字符）在全部 4 个父代（含双对手雷合）均未出现 `hasOppositeSignedConflict`，仅存在 `hasTrajectoryFork=true`。
- 离线 E1 CRN 评测（零模型调用）：按 `v3BehaviorId` 对可执行内容去重，使用正式 `judgeV3Gate` 与 10,000 次 raw-seed 簇 bootstrap 计算配对 Δ 95% CI。雷狼：`train`（24 seeds / 48 局，`evolution`）与 `pub-a`、`pub-b`（各 16 seeds / 32 局，`public-ref`）；雷合：`train-water`、`train-geo`（各 24 seeds / 48 局，`evolution`）与 `pub-a`、`pub-b`（各 16 seeds / 32 局，`public-ref`）。

### 成稿、成本与机制激活

| 分组 | 实验臂 | runs | API calls | tokens | CNY | 非 salvage final | `turn_cap_draft` | 遥测 att/acc | `finalRedirects` | `split_rule` | `demote_to_intent` |
|---|---|---:|---:|---:|---:|---:|---:|---|---:|---|---|
| 雷狼 | `ctrl` | 8 | 42 | 4,510,631 | 4.0883 | `8/8` | 0 | `0 / 0` | 0 | `0 / 0` | `0 / 0` |
| 雷狼 | `pull-enforced` | 8 | 51 | 5,626,639 | 4.9742 | `8/8` | 0 | `8 / 8` | 1 | `0 / 0` | `0 / 0` |
| 雷合 | `ctrl` | 8 | 40 | 5,354,550 | 4.6471 | `8/8` | 0 | `0 / 0` | 0 | `0 / 0` | `0 / 0` |
| 雷合 | `pull-enforced` | 8 | 47 | 6,361,086 | 4.5886 | `8/8` | 0 | `9 / 8` | 1 | `0 / 0` | `0 / 0` |
| 合并 | `ctrl` | 16 | 82 | 9,865,181 | 8.7354 | `16/16` | 0 | `0 / 0` | 0 | `0 / 0` | `0 / 0` |
| 合并 | `pull-enforced` | 16 | 98 | 11,987,725 | 9.5627 | `16/16` | 0 | `17 / 16` | 2 | `0 / 0` | `0 / 0` |

- 全实验 **32/32（100%）** 为非 salvage 有效 `final`，**0 次 `turn_cap_draft`**、0 次 salvage、0 次失败；总计 **180** 次 API 调用、**21,852,906** tokens（输入 `19,865,316`、输出 `1,987,590`、缓存输入 `19,047,552`）、估算总费用 **¥18.2982**（两臂差值仅 ¥0.8273）。
- 遥测查询激活：`pull-enforced` 在 **16/16（100%）** 次运行中至少受理 1 次遥测查询（`17` 次尝试 / `16` 次受理，受理率 `94.12%`；仅 `leihe-p2.pull-enforced.rep1` 在第 4 轮有 1 次 `protocol` 拒收，第 5 轮立即重调受理）。其中 **14** 次为主动查询，**2** 次在首次 `final` 退回后补查（`leilang-p3.pull-enforced.rep3` 与 `leihe-p1.pull-enforced.rep4`），**0** 次退回后仍跳过。按工具分布：`query_shadowing_and_oscillation` `13/13`，`query_temporal_aliasing` `4/3`，`query_subtree_conflicts` `0/0`。
- 复合编辑操作：`split_rule` **0/0**，`demote_to_intent` **0/0**，同次运行的 `query_* → split_rule / demote_to_intent` 链式调用 **0** 条。

### 正式 Gate 与 E1 CRN 配对差分

| 分组 / 对比 | 实验臂 | 正式 adopt | guard 分布 | `evolution` 合并池 ΔWR [95% CI] | `public-ref` 合并池 ΔWR [95% CI] | 全部参照合并 ΔWR [95% CI] |
|---|---|---|---|---|---|---|
| 雷狼 | `ctrl` | `0/8` | `inconclusive×7, public-ref-regressed×1` | `+8.85 pp [2.6, 15.9]` | `+5.08 pp [0.4, 10.0]` | `+6.70 pp [3.0, 10.9]` |
| 雷狼 | `pull-enforced` | `2/8` | `inconclusive×6` | `+9.90 pp [3.4, 16.7]` | `+5.86 pp [0.0, 12.3]` | `+7.59 pp [3.5, 12.3]` |
| 雷狼两臂差 | `pull − ctrl` | `+2` | — | `+1.04 pp [-3.6, 5.7]` | `+0.78 pp [-2.3, 4.1]` | `+0.89 pp [-1.8, 3.4]` |
| 雷合 | `ctrl` | `0/8` | `inconclusive×8` | `+4.82 pp [0.9, 8.7]` | `+5.66 pp [1.8, 10.0]` | `+5.16 pp [2.4, 8.3]` |
| 雷合 | `pull-enforced` | `0/8` | `inconclusive×8` | `+4.17 pp [0.1, 8.1]` | `+7.62 pp [2.9, 12.1]` | `+5.55 pp [2.9, 8.3]` |
| 雷合两臂差 | `pull − ctrl` | `0` | — | `-0.65 pp [-3.3, 1.8]` | `+1.95 pp [-0.8, 4.7]` | `+0.39 pp [-1.6, 2.3]` |
| 合并 | `ctrl` | `0/16` | `inconclusive×15, public-ref-regressed×1` | `+6.16 pp [2.8, 9.7]` | `+5.37 pp [2.2, 8.7]` | `+5.79 pp [3.5, 8.3]` |
| 合并 | `pull-enforced` | `2/16` | `inconclusive×14` | `+6.08 pp [2.7, 9.8]` | `+6.74 pp [3.1, 10.7]` | `+6.39 pp [4.1, 8.9]` |
| 合并两臂差 | `pull − ctrl` | `+2` | — | `-0.09 pp [-2.3, 2.2]` | `+1.37 pp [-0.7, 3.4]` | `+0.60 pp [-1.0, 2.1]` |

两个正式 adopt 子代均来自雷狼中段父代 `leilang-p3` 的 `pull-enforced` 臂，核查其 `reflect.harness.json` 可见不同的调用顺序：

- `leilang-p3.pull-enforced.rep1`（`planId ca02ee94bb4b`，`train +16.67 pp [6.3, 27.1]`，`pub-a +12.50 pp [-6.3, 31.3]`，`pub-b +6.25 pp [0.0, 15.6]`）：第 1 轮主动调用 `query_temporal_aliasing`，第 2 轮调用 `rule_drilldown`，随后完成补丁并于第 6 轮提交 `final`，属于真实的先查后改流程。
- `leilang-p3.pull-enforced.rep3`（`planId 0fb96ac78a44`，`train +16.67 pp [4.2, 29.2]`，`pub-a +15.63 pp [-3.1, 34.4]`，`pub-b 0.00 pp [-18.8, 18.8]`）：第 3 轮已应用有效补丁，第 5 轮首次 `final` 被退回（`finalRedirects=1`），第 6 轮受理 `query_shadowing_and_oscillation`（获得 `+1` 轮），第 7 轮试图提交 `revise_intent` 时因缺少 `layer` 键被校验拒绝，第 8 轮最终定稿的仍是第 3 轮查询前的补丁。该样本验证了退回机制本身不破坏定稿，但其胜率增益不能归因于退回后的遥测查询。

## Alternatives considered

- **在 `check` 阶段拦截过早 `final` 或不检查 `remaining`**：会污染 `droppedAttempts` 与 `issueHistogram`、绕过 `lastValidDraft` 保存，并在余下轮次为 0 时诱发 `turn_cap_draft`。改为置于 `finalGate` 顶部并加 `(pos?.remaining ?? 0) >= 1` 守卫，实现干净且零副作用。
- **直接用全量多代演化执行 B2**：既往轨 B 表明 `g0` 抽样方差足以淹没单变量效应且成本更高，固定真实父代可将对比隔离在单次反思步骤并省去起草费用。
- **在 B2 中强制要求使用 `split_rule` 或 `demote_to_intent`**：会把「查询可见性验证」与「强制指定编辑操作」混杂在一起，无法判断模型在拿到遥测后是否会自发采用复合操作，因此保留复合操作为可选。

## Consequences

- **`--v3-telemetry-require-query` 可靠解决了遥测查询调用率问题**：配合 checkpoint 中去卡组化的一句提示，`pull-enforced` 在 16/16 次运行中均完成至少 1 次遥测查询（14 次主动、2 次退回后补查），0 次 `turn_cap_draft`，两臂总费用仅差 ¥0.8273。
- **瓶颈已从「是否查询」转移至「策略形式与结构化编辑」**：在 100% 查询覆盖下，`split_rule` 与 `demote_to_intent` 仍为 `0/0`，两臂在雷狼、雷合与合并池上的配对 ΔWR 差值 95% CI 全部跨 0，且 2 个 adopt 子代中有 1 个定稿于查询前的补丁。后续针对策略程序表达形式的改进备选方案记录在 [2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md)。
- **`query_subtree_conflicts` 未被触发**：即便在含双训练对手的雷合父代上，当前阈值下也未出现 `hasOppositeSignedConflict`，模型在 16 次运行中均未调用该工具。
- **统计与外推边界**：每个父代 × 每臂仅 4 次独立反思，实验限定于 `v4.0.0`、`deepseek-flash` 与雷狼/雷合两套卡组；raw-seed 簇 bootstrap 的 95% CI 仅刻画对局种子方差，不覆盖模型采样方差，现有读数不足以声称显著胜率提升。
- **关联记录更新**：[2026-12-20-temporal-telemetry-and-branch-splitting-harness.md](../../proposed/architecture/2026-12-20-temporal-telemetry-and-branch-splitting-harness.md) 保留在 `proposed/` 原路径以维持既有入链稳定，其 Phase 1 至 Phase 3 实现、首轮消融与 B2 跨卡组强制查询复验均已归档至 `docs/records/implemented/testing/`。
