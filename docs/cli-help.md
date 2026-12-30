# gi-agent CLI 名册

本文件按 `packages/gi-agent/package.json` 的 `gnx` 脚本、命令源文件里的机器可读旗标源、以及 `scripts/docs/cli-help-routes.json` 的路由表机械生成；无机器可读旗标源的命令不推断旗标。

<!-- 本文件由 scripts/docs/cli-help.ts 生成，请勿手改；重生成：pnpm exec gnx scripts/docs/cli-help.ts --write -->

## 按用途分组（路由）

路由表逐字输出自 `scripts/docs/cli-help-routes.json` 的 `rows`（该文件里存的就是最终形态：链接目标相对本文件、失效锚点已按契约实际标题固化），生成器不再规范化、表内文字与行序未改。

| script | 一句话作用 | 契约 |
|---|---|---|
| `benchmark` / `branch-eval` | 套件跑分 / 分支评估 | [详情](contracts/gi-agent-cli.md#benchmark) |
| `self-play` | self-play 采集与补量 | [详情](contracts/gi-agent-cli.md#self-play) |
| `iterate` | 训练 evaluator → 对比 → 报告 | [详情](contracts/gi-agent-cli.md#iterate) |
| `rl:export-dataset` / `rl:smoke` / `rl:sample` | RL 数据集导出与 smoke | [详情](contracts/gi-agent-cli.md#rlexport-dataset) |
| `combat-window:{…}` | 局部窗口树管线（11 个子命令） | [详情](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `battle` | LLM 对战 CLI（实验闭环） | [详情](contracts/gi-agent-cli.md#battle) |
| `scoring:audit` | 扫描 scoring magic numbers | [详情](contracts/gi-agent-cli.md#scoringaudit) |
| `generate:temporal-profiles` | 重生成 temporal profiles | [详情](contracts/gi-agent-cli.md#generatetemporal-profiles) |
| `spl:compile` | 编译 strategy plan | [详情](contracts/gi-agent-cli.md#splcompile) |
| `plan:validate` | 校验 GamePlanV1/V2 计划文件 | [详情](contracts/gi-agent-cli.md#planvalidate) |
| `plan:author` | LLM one-shot 起草决策树 | [详情](contracts/gi-agent-cli.md#planauthor) |
| `plan:reflect` | 赛后反思生成修订计划 | [详情](contracts/gi-agent-cli.md#planreflect) |
| `plan:compose` | 两层 portfolio（General + Single）合并 | [详情](contracts/gi-agent-cli.md#plancompose) |
| `plan:organize-export` | organizer 证据导出 | [详情](contracts/gi-agent-cli.md#planorganize-export) |
| `plan:decision-evidence` | 决策侧可见证据导出（decisionView / mulligan） | [详情](contracts/gi-agent-cli.md#plandecision-evidence) |
| `plan:ablate` | 消融臂：单变量验证 falsifiableClaim | [详情](contracts/gi-agent-cli.md#planablate) |
| `plan:rule-ablation` | 通用预注册规则消融（同 seed/seat 配对 + 多重比较） | [详情](contracts/gi-agent-cli.md#planrule-ablation) |
| `plan:batch` | one-shot 计划批量对局 | [详情](contracts/gi-agent-cli.md#planbatch) |
| `plan:vs-live` | 编译策略 vs 实时 MCP 决策直连对战 | [详情](contracts/gi-agent-cli.md#planvs-live) |
| `plan:eval` | 计划 oracle 回算 | [详情](contracts/gi-agent-cli.md#planeval) |
| `plan:oracle-lite-aggregate` | oracle-lite 离线聚合 | [详情](contracts/gi-agent-cli.md#planoracle-lite-aggregate) |
| `plan:pattern-stats` | 决策树冗余模式扫描 | [详情](contracts/gi-agent-cli.md#planpattern-stats) |
| `plan:chain-stats` | 旗标链净贡献统计 | [详情](contracts/gi-agent-cli.md#planchain-stats) |
| `plan:mesh-stats` | 意图网读数统计 | [详情](contracts/gi-agent-cli.md#planmesh-stats) |
| `plan:noop-stats` | 零收益施放统计 | [详情](contracts/gi-agent-cli.md#plannoop-stats) |
| `plan:select` | best-of-K 选择器 | [详情](contracts/gi-agent-cli.md#planselect) |
| `plan:arena` | 协议 v3 测量器 | [详情](contracts/gi-agent-cli.md#planarena) |
| `plan:gate` | 配对胜率闸 | [详情](contracts/gi-agent-cli.md#plangate) |
| `plan:opening-probe` | opening 正证据闸 | [详情](contracts/gi-agent-cli.md#planopening-probe) |
| `scripts/ops/*.ts` | 编排脚本（非 package.json script） | [详情](contracts/gi-agent-cli.md#scriptsops) |

## 命令名册

来自 `packages/gi-agent/package.json` 的 `scripts`：值为 `gnx <path>` 者一行，共 54 条。

| 命令 | npm 调用 | 源文件 | 契约 |
|---|---|---|---|
| `scoring:audit` | `pnpm run scoring:audit` | [packages/gi-agent/src/agents/scoring-auditor.ts](../packages/gi-agent/src/agents/scoring-auditor.ts) | [契约节](contracts/gi-agent-cli.md#scoringaudit) |
| `generate:temporal-profiles` | `pnpm run generate:temporal-profiles` | [packages/gi-agent/src/knowledge/temporal-profiles/generate-profiles.ts](../packages/gi-agent/src/knowledge/temporal-profiles/generate-profiles.ts) | [契约节](contracts/gi-agent-cli.md#generatetemporal-profiles) |
| `battle` | `pnpm run battle` | [packages/gi-agent/src/agents/battle-agent.ts](../packages/gi-agent/src/agents/battle-agent.ts) | [契约节](contracts/gi-agent-cli.md#battle) |
| `benchmark` | `pnpm run benchmark` | [packages/gi-agent/src/evaluation/benchmark/cli/run-benchmark.ts](../packages/gi-agent/src/evaluation/benchmark/cli/run-benchmark.ts) | [契约节](contracts/gi-agent-cli.md#benchmark) |
| `branch-eval` | `pnpm run branch-eval` | [packages/gi-agent/src/evaluation/branch-eval/cli/run-branch-eval.ts](../packages/gi-agent/src/evaluation/branch-eval/cli/run-branch-eval.ts) | [契约节](contracts/gi-agent-cli.md#branch-eval) |
| `plan:validate` | `pnpm run plan:validate` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-validate.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-validate.ts) | [契约节](contracts/gi-agent-cli.md#planvalidate) |
| `plan:batch` | `pnpm run plan:batch` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-batch.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-batch.ts) | [契约节](contracts/gi-agent-cli.md#planbatch) |
| `plan:vs-live` | `pnpm run plan:vs-live` | [packages/gi-agent/src/runtime/live-bridge/cli/run-plan-vs-live.ts](../packages/gi-agent/src/runtime/live-bridge/cli/run-plan-vs-live.ts) | [契约节](contracts/gi-agent-cli.md#planvs-live) |
| `plan:mixed-batch` | `pnpm run plan:mixed-batch` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-mixed-batch.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-mixed-batch.ts) | — |
| `plan:author` | `pnpm run plan:author` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts) | [契约节](contracts/gi-agent-cli.md#planauthor) |
| `plan:reflect` | `pnpm run plan:reflect` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-reflect.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-reflect.ts) | [契约节](contracts/gi-agent-cli.md#planreflect) |
| `plan:rewrite` | `pnpm run plan:rewrite` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rewrite.ts) | — |
| `plan:evolve-v3` | `pnpm run plan:evolve-v3` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-evolve-v3.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-evolve-v3.ts) | [契约节](contracts/gi-agent-cli.md#planevolve-v3) |
| `plan:audit-v3` | `pnpm run plan:audit-v3` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-audit-v3.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-audit-v3.ts) | [契约节](contracts/gi-agent-cli.md#planaudit-v3) |
| `plan:heldout-v3` | `pnpm run plan:heldout-v3` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-heldout-v3.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-heldout-v3.ts) | [契约节](contracts/gi-agent-cli.md#planheldout-v3) |
| `plan:compose` | `pnpm run plan:compose` | [packages/gi-agent/src/runtime/plan-oneshot/cli/portfolio-compose/run-portfolio-compose.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/portfolio-compose/run-portfolio-compose.ts) | [契约节](contracts/gi-agent-cli.md#plancompose) |
| `plan:organize-export` | `pnpm run plan:organize-export` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-organize-export.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-organize-export.ts) | [契约节](contracts/gi-agent-cli.md#planorganize-export) |
| `plan:decision-evidence` | `pnpm run plan:decision-evidence` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-decision-evidence.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-decision-evidence.ts) | [契约节](contracts/gi-agent-cli.md#plandecision-evidence) |
| `plan:pattern-stats` | `pnpm run plan:pattern-stats` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-pattern-stats.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-pattern-stats.ts) | [契约节](contracts/gi-agent-cli.md#planpattern-stats) |
| `plan:chain-stats` | `pnpm run plan:chain-stats` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-chain-stats.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-chain-stats.ts) | [契约节](contracts/gi-agent-cli.md#planchain-stats) |
| `plan:generalization` | `pnpm run plan:generalization` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-generalization.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-generalization.ts) | [契约节](contracts/gi-agent-cli.md#plangeneralization) |
| `plan:noop-stats` | `pnpm run plan:noop-stats` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-noop-stats.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-noop-stats.ts) | [契约节](contracts/gi-agent-cli.md#plannoop-stats) |
| `plan:cf-probe` | `pnpm run plan:cf-probe` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-cf-probe.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-cf-probe.ts) | [契约节](contracts/gi-agent-cli.md#plancf-probe) |
| `plan:select` | `pnpm run plan:select` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-select.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-select.ts) | [契约节](contracts/gi-agent-cli.md#planselect) |
| `plan:arena` | `pnpm run plan:arena` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-arena.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-arena.ts) | [契约节](contracts/gi-agent-cli.md#planarena) |
| `plan:gate` | `pnpm run plan:gate` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-gate.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-gate.ts) | [契约节](contracts/gi-agent-cli.md#plangate) |
| `plan:opening-probe` | `pnpm run plan:opening-probe` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-opening-probe.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-opening-probe.ts) | [契约节](contracts/gi-agent-cli.md#planopening-probe) |
| `plan:metric-propose` | `pnpm run plan:metric-propose` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-metric-propose.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-metric-propose.ts) | — |
| `plan:metric-report` | `pnpm run plan:metric-report` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-metric-report.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-metric-report.ts) | — |
| `plan:mesh-stats` | `pnpm run plan:mesh-stats` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-mesh-stats.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-mesh-stats.ts) | [契约节](contracts/gi-agent-cli.md#planmesh-stats) |
| `plan:ablate` | `pnpm run plan:ablate` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-ablate.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-ablate.ts) | [契约节](contracts/gi-agent-cli.md#planablate) |
| `plan:rule-ablation` | `pnpm run plan:rule-ablation` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rule-ablation.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-rule-ablation.ts) | [契约节](contracts/gi-agent-cli.md#planrule-ablation) |
| `plan:eval` | `pnpm run plan:eval` | [packages/gi-agent/src/evaluation/plan-eval/cli/run-plan-eval.ts](../packages/gi-agent/src/evaluation/plan-eval/cli/run-plan-eval.ts) | [契约节](contracts/gi-agent-cli.md#planeval) |
| `plan:oracle-lite-aggregate` | `pnpm run plan:oracle-lite-aggregate` | [packages/gi-agent/src/runtime/plan-oneshot/cli/run-oracle-lite-aggregate.ts](../packages/gi-agent/src/runtime/plan-oneshot/cli/run-oracle-lite-aggregate.ts) | [契约节](contracts/gi-agent-cli.md#planoracle-lite-aggregate) |
| `iterate` | `pnpm run iterate` | [packages/gi-agent/src/automation/cli/run-iteration.ts](../packages/gi-agent/src/automation/cli/run-iteration.ts) | [契约节](contracts/gi-agent-cli.md#iterate) |
| `self-play` | `pnpm run self-play` | [packages/gi-agent/src/learning/self-play/cli/run-self-play.ts](../packages/gi-agent/src/learning/self-play/cli/run-self-play.ts) | [契约节](contracts/gi-agent-cli.md#self-play) |
| `self-play:topup` | `pnpm run self-play:topup` | [packages/gi-agent/src/learning/self-play/cli/run-self-play-topup.ts](../packages/gi-agent/src/learning/self-play/cli/run-self-play-topup.ts) | — |
| `rl:export-dataset` | `pnpm run rl:export-dataset` | [packages/gi-agent/src/learning/rl/cli/run-export-rl-dataset.ts](../packages/gi-agent/src/learning/rl/cli/run-export-rl-dataset.ts) | [契约节](contracts/gi-agent-cli.md#rlexport-dataset) |
| `rl:smoke` | `pnpm run rl:smoke` | [packages/gi-agent/src/learning/rl/cli/run-self-play-rl-smoke.ts](../packages/gi-agent/src/learning/rl/cli/run-self-play-rl-smoke.ts) | — |
| `rl:sample` | `pnpm run rl:sample` | [packages/gi-agent/src/learning/rl/cli/run-sample-games.ts](../packages/gi-agent/src/learning/rl/cli/run-sample-games.ts) | — |
| `combat-window:extract` | `pnpm run combat-window:extract` | [packages/gi-agent/src/learning/combat-windows/cli/run-extract-windows.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-extract-windows.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:analyze` | `pnpm run combat-window:analyze` | [packages/gi-agent/src/learning/combat-windows/cli/run-post-analysis.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-post-analysis.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:validate` | `pnpm run combat-window:validate` | [packages/gi-agent/src/learning/combat-windows/cli/run-validate-trees.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-validate-trees.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:align-replay` | `pnpm run combat-window:align-replay` | [packages/gi-agent/src/learning/combat-windows/cli/run-align-replay.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-align-replay.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:import-branch-eval` | `pnpm run combat-window:import-branch-eval` | [packages/gi-agent/src/learning/combat-windows/cli/run-import-branch-eval.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-import-branch-eval.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:export-library` | `pnpm run combat-window:export-library` | [packages/gi-agent/src/learning/combat-windows/cli/run-export-library.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-export-library.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:query-library` | `pnpm run combat-window:query-library` | [packages/gi-agent/src/learning/combat-windows/cli/run-query-library.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-query-library.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:evaluate-library` | `pnpm run combat-window:evaluate-library` | [packages/gi-agent/src/learning/combat-windows/cli/run-evaluate-library.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-evaluate-library.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:evaluate-workload` | `pnpm run combat-window:evaluate-workload` | [packages/gi-agent/src/learning/combat-windows/cli/run-evaluate-workload.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-evaluate-workload.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:export-concepts` | `pnpm run combat-window:export-concepts` | [packages/gi-agent/src/learning/combat-windows/cli/run-export-combat-window-concepts.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-export-combat-window-concepts.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `combat-window:export-combo-concepts` | `pnpm run combat-window:export-combo-concepts` | [packages/gi-agent/src/learning/combat-windows/cli/run-export-combo-window-concepts.ts](../packages/gi-agent/src/learning/combat-windows/cli/run-export-combo-window-concepts.ts) | [契约节](contracts/gi-agent-cli.md#combat-windowextractanalyzevalidatealign-replayimport-branch-evalexport-libraryquery-libraryevaluate-libraryevaluate-workloadexport-conceptsexport-combo-concepts) |
| `spl:compile` | `pnpm run spl:compile` | [packages/gi-agent/src/runtime/plan/cli/run-compile-all.ts](../packages/gi-agent/src/runtime/plan/cli/run-compile-all.ts) | [契约节](contracts/gi-agent-cli.md#splcompile) |
| `fingerprint:generate` | `pnpm run fingerprint:generate` | [packages/gi-agent/src/learning/fingerprint/cli/generate-fingerprints.ts](../packages/gi-agent/src/learning/fingerprint/cli/generate-fingerprints.ts) | — |
| `encoder:export-dataset` | `pnpm run encoder:export-dataset` | [packages/gi-agent/src/learning/encoder/cli/run-export-encoder-dataset.ts](../packages/gi-agent/src/learning/encoder/cli/run-export-encoder-dataset.ts) | — |

## 旗标（机器可读源）

抽取规则（旗标一律只从**代码区**的字符串字面量里取，`//` 与 `/* */` 注释不算）：① 入口文件的 `const KNOWN*FLAGS … = new Set([ … ])` 初始化器；② 入口文件的 usage 串（`Usage:` / `usage:` 大小写不敏感，或 `用法：`/`用法:`；**串体必须含 `--`** 才算源；相邻 `"…" + "…"` 拼接串、纯字符串字面量数组 `[ "…", "…" ]`、含 `${}` 插值的模板串三者同等对待，前两者各视为一条、模板串的插值表达式按原文文本计入而不求值）按 `--[a-z0-9-]+` 抽取；③ 前两级皆无时，从入口目录逐级向上（最多三层、不越过 `packages/gi-agent/src/`）找 usage 串，且**字面量文本必须点名本命令**才归属；④ ①②③ 皆无 = 无机器可读旗标源，不列旗标。一律排除裸 `--`。

| 命令 | 来源类型 | 旗标 |
|---|---|---|
| `benchmark` | usage 字面量（`usage: 串内联旗标`） | `--concurrency` `--markdown` `--output` `--output-dir` `--sample-logs-dir` `--sample-logs-per-matchup` |
| `plan:validate` | usage 字面量（`usage: 串内联旗标`） | `--option-sequences` `--sequence-fields` |
| `plan:batch` | usage 字面量（模块内其它文件）（`batch-runner.ts`） | `--allow-opponent-mismatch` `--force` |
| `plan:vs-live` | KNOWN 集（`KNOWN_FLAGS`） | `--allow-opponent-mismatch` `--dry-run` `--force` `--help` `--live-side` `--opponent-deck` `--out-dir` `--plan` `--port` `--portfolio` `--seed` `--serve-single` `--version` |
| `plan:mixed-batch` | usage 字面量（`usage: 串内联旗标`） | `--allow-opponent-mismatch` |
| `plan:author` | KNOWN 集（`KNOWN_AUTHOR_FLAGS`） | `--anchor` `--author` `--candidate-differentiation` `--candidates` `--compression-prompt` `--decision-discipline` `--deck` `--deck-detail-markers` `--evolution-v3` `--evolution-v4` `--game-version` `--general-plan` `--max-tokens` `--mirror` `--model` `--module-budget` `--no-thinking` `--opponent-deck` `--opponent-set` `--option-sequences` `--out` `--per-turn-modules` `--population-author-note` `--population-exclude` `--population-th-forward` `--prompt-prefix` `--repair` `--seed` `--sequence-fields` `--strategy-form` `--stream` `--temperature` `--thinking-effort` `--turns` `--unknown` `--v3-cand-predicates` `--v3-default-opener` `--v3-independent-single` `--v3-prob-tool` `--v3-prompt-fix` `--v3-sandbox` `--v3-sandbox-max-calls` `--v3-telemetry-prompt` `--v3-then-fallbacks` |
| `plan:reflect` | KNOWN 集（`KNOWN_REFLECT_FLAGS`） | `--compression-prompt` `--decision-discipline` `--decision-value-adoption` `--decision-value-evidence` `--digest-k` `--digest-mode` `--digest-scope` `--eval-suffix` `--evidence` `--evidence-owner-deck-index` `--evidence-owner-model` `--evolution-v3` `--evolution-v4` `--final-closing-nudge` `--force` `--formal-gate-feedback` `--max-patch-ops` `--max-tokens` `--max-unique-games-read` `--metric-ids` `--metric-records` `--metric-report` `--metric-set` `--model` `--module-budget` `--no-thinking` `--note-file` `--option-sequences` `--out` `--patch` `--per-turn-modules` `--population-mutation-note` `--portfolio` `--reflect-context` `--reflect-metrics` `--reflect-repair-once` `--reflect-stats` `--reflect-strict-validation` `--reflect-two-stage` `--replay-manifest` `--replay-search` `--replay-search-scope` `--round` `--round-economy-panel` `--route-audit` `--run-dir` `--seed` `--seed-pools` `--sequence-fields` `--side` `--stream` `--strength-gate` `--temperature` `--thinking-effort` `--turns` `--v3-cand-predicates` `--v3-default-opener` `--v3-prob-tool` `--v3-prompt-fix` `--v3-sandbox` `--v3-sandbox-max-calls` `--v3-telemetry-push` `--v3-telemetry-require-query` `--v3-telemetry-tool` `--v3-then-fallbacks` `--v4-stage1-patch` |
| `plan:rewrite` | KNOWN 集（`KNOWN_REWRITE_FLAGS`） | `--evolution-v3` `--evolution-v4` `--game-version` `--max-tokens` `--metric-ids` `--metric-report` `--metric-set` `--model` `--module-budget` `--no-thinking` `--note-file` `--out` `--per-turn-modules` `--portfolio` `--promote-independent` `--round` `--run-dir` `--seed` `--seed-pools` `--side` `--single-concurrency` `--stream` `--tag` `--temperature` `--thinking-effort` `--turns` `--v3-default-opener` `--v3-prob-tool` `--v3-prompt-fix` `--v3-sandbox` `--v3-sandbox-max-calls` |
| `plan:evolve-v3` | usage 字面量（`usage: 串内联旗标`） | `--allow-partial-me2-admission` `--comparison-manifest` `--config` `--cost-policy` `--execute` `--include-mechanism-telemetry` `--me2-narrow-global-guard` `--resume` `--stratified-diversity` `--strict-plan-validation` `--trace-signatures` `--v3-telemetry-push` `--v3-telemetry-tool` `--workspace-root` |
| `plan:audit-v3` | KNOWN 集（`KNOWN_V3_CLAIM_AUDIT_FLAGS`） | `--help` `--input` `--out` |
| `plan:heldout-v3` | usage 字面量（`usage: 串内联旗标`） | `--accessed-at` `--analysis-dir` `--analysis-id` `--arm-config` `--claims-dir` `--comparison-manifest` `--execute` `--heldout-pool` `--max-games` `--preregistered-at` `--preregistration` `--trace-signatures` `--visible-artifact` `--workspace-root` |
| `plan:compose` | usage 字面量（`usage: 串内联旗标`） | `--max-tokens` `--model` `--out` `--portfolio` `--seed` `--stream` `--thinking-effort` `--turns` |
| `plan:organize-export` | usage 字面量（`usage: 串内联旗标`） | `--games` `--max-chars` `--max-lines` `--out` `--outliers` `--run-dir` |
| `plan:decision-evidence` | usage 字面量（`usage: 串内联旗标`） | `--format` `--out` `--seq` `--side` |
| `plan:pattern-stats` | usage 字面量（`usage: 串内联旗标`） | `--out` |
| `plan:chain-stats` | usage 字面量（`usage: 串内联旗标`） | `--out` `--side` |
| `plan:generalization` | usage 字面量（`usage: 串内联旗标`） | `--alpha` `--evidence` `--input` `--min-games-per-arm` `--min-matched-per-half` `--min-unmatched-per-half` `--out` `--permutations` `--pool` `--readout` `--replicates` `--seed` `--side` |
| `plan:noop-stats` | usage 字面量（`usage: 串内联旗标`） | `--out` `--side` `--window` |
| `plan:cf-probe` | usage 字面量（`usage: 串内联旗标`） | `--answers` `--evidence` `--games` `--max-no-diff-share` `--out` `--per-type` `--plan` `--seed-base` `--side` |
| `plan:select` | usage 字面量（`usage: 串内联旗标`） | `--allow-opponent-mismatch` `--candidate` `--concurrency` `--force` `--game-version` `--games` `--min-casts` `--min-paired-slots` `--noop-tolerance` `--opponent-deck-code` `--out` `--reference` `--seed-base` `--trace-signatures` `--window` |
| `plan:arena` | usage 字面量（`usage: 串内联旗标`） | `--allow-opponent-mismatch` `--allow-unverified-reference-arm` `--arm` `--candidate` `--concurrency` `--force` `--game-version` `--games` `--max-rounds` `--opponent-deck-code` `--out` `--reference` `--seed-base` `--stall-draw` `--stall-round` `--trace-signatures` |
| `plan:gate` | usage 字面量（`usage: 串内联旗标`） | `--allow-opponent-mismatch` `--alpha` `--base` `--concurrency` `--force` `--game-version` `--games` `--games-max` `--games-step` `--min-effect` `--opponent-deck` `--out` `--revised` `--run-dir` `--seat-pairs` `--seed-base` `--side` `--trace-signatures` |
| `plan:opening-probe` | usage 字面量（`usage: 串内联旗标`） | `--allow-opponent-mismatch` `--alpha` `--candidate` `--candidate-plan` `--concurrency` `--force` `--games` `--max-candidates` `--out` `--plan` `--prereg` `--reuse-baseline` `--run-dir` `--sections` `--seed-base` `--side` `--sidecar` `--trace-signatures` |
| `plan:metric-propose` | KNOWN 集（`KNOWN_METRIC_PROPOSE_FLAGS`） | `--layer` `--max-attempts` `--max-metrics` `--max-tokens` `--min-metrics` `--model` `--no-thinking` `--out` `--portfolio` `--run-dir` `--seed` `--side` `--stream` `--temperature` `--thinking-effort` |
| `plan:metric-report` | usage 字面量（`usage: 串内联旗标`） | `--alpha` `--candidate-run-dir` `--cluster-by-seed` `--correction` `--gamma` `--generation` `--metrics` `--model` `--opponent-generation` `--out-dir` `--phase` `--pool-id` `--replicates` `--run-dir` `--seed` `--seed-cluster-file` `--seed-pools` `--seed-use` `--side` |
| `plan:mesh-stats` | usage 字面量（`usage: 串内联旗标`） | `--out` `--side` |
| `plan:ablate` | usage 字面量（`usage: 串内联旗标`） | `--base` `--baseline-run` `--coverage-tol` `--evidence` `--evidence-runs` `--force` `--games` `--min-effect` `--opponent-plan` `--out` `--portfolio-base` `--portfolio-revised` `--reflection` `--revised` `--side` `--top` |
| `plan:rule-ablation` | usage 字面量（`usage: 串内联旗标`） | `--concurrency` `--dry-run` `--out` `--prereg` |
| `plan:eval` | usage 字面量（`usage: 串内联旗标`） | `--budget` `--dets` `--eval-out` `--no-value-diff` `--oracle` `--sims` `--tau` `--trace-file` `--value-tau` |
| `plan:oracle-lite-aggregate` | KNOWN 集（`KNOWN_FLAGS`） | `--eval-suffix` `--from-summary` `--out-dir` `--run-dir` `--side` |
| `iterate` | usage 字面量（`usage: 串内联旗标`） | `--markdown` `--output` |
| `self-play` | usage 字面量（`usage: 串内联旗标`） | `--enable-feature-extension` `--fingerprint-artifact` `--output` |
| `rl:smoke` | usage 字面量（`usage: 串内联旗标`） | `--output` |
| `rl:sample` | usage 字面量（`usage: 串内联旗标`） | `--export-dir` `--matchup` `--output` `--sample` `--verbose` |
| `spl:compile` | usage 字面量（`usage: 串内联旗标`） | `--api-key` `--benchmark` `--llm-enhance` `--output` |
| `fingerprint:generate` | usage 字面量（`usage: 串内联旗标`） | `--help` `--minify` `--output` `--version` |
| `encoder:export-dataset` | usage 字面量（`usage: 串内联旗标`） | `--max-samples` `--reweight` `--seed` `--test-fraction` `--upgrade-v2-to-v3` `--upgrade-v3-to-v4` |

### 无机器可读旗标源

代码区不含 `--flag` 字面量（注释里的不计，共 13 个）：`generate:temporal-profiles`、`battle`、`branch-eval`、`self-play:topup`、`rl:export-dataset`、`combat-window:extract`、`combat-window:analyze`、`combat-window:validate`、`combat-window:align-replay`、`combat-window:import-branch-eval`、`combat-window:export-library`、`combat-window:export-concepts`、`combat-window:export-combo-concepts`。

代码区含 `--flag` 字面量但无结构化源（共 4 个）：`scoring:audit`、`combat-window:query-library`、`combat-window:evaluate-library`、`combat-window:evaluate-workload`。

已知未覆盖范围（不推断）：`packages/gi-agent/src/runtime/plan-oneshot/batch-runner.ts` 与 `packages/gi-agent/src/runtime/plan-oneshot/cli/llm.ts` 含 usage 串，但前者点名的是 `plan:batch`（已按第三级归到该命令），后者没有点名任何命令，故不归到任何命令名下。
