# `@gi-tcg/agent` AGENTS.md

`gi-agent` 是七圣召唤模拟器的**对战 AI 实验工作区**：负责运行时决策、搜索、benchmark、self-play 数据采集，以及局部窗口树挖掘。

## 不做什么

- 规则正确性：交给 `@gi-tcg/core`
- 卡牌定义：交给 `@gi-tcg/data`
- 概念发现 / 概念库 / ranker / value artifact 训练：交给 `@gi-tcg/ml`
- 引擎层文档（state / process / io / query DSL）：仓库根 `docs/development/`

## 包结构契约

```
src/
├── agents/              # battle-agent (LLM CLI), scoring-auditor
├── automation/cli/      # iterate
├── analysis/            # deck-analytics 分析器
├── db/                  # data-lake (单一来源)
├── evaluation/
│   ├── benchmark/cli/   # benchmark 运行与对比报告
│   ├── branch-eval/cli/ # 分支评估
│   ├── plan-eval/cli/   # one-shot 计划 oracle 回算（plan:eval）
│   ├── search-behavior/ # 搜索行为识别实验
│   └── requirements-tests/
├── graphs/              # battle-graph (LangGraph 实验)
├── knowledge/           # character-profiles / deck-priors / temporal-profiles
├── learning/
│   ├── al/              # 主动学习采样器（diversity / uncertainty）
│   ├── attribution/     # 归因读数（chain / macro / delta-phi / branch-q / window-*）
│   ├── combat-windows/cli/  # 局部窗口树管线
│   ├── encoder/cli/     # encoder:export-dataset
│   ├── features/        # action / deck-prior 特征
│   ├── fingerprint/cli/ # fingerprint:generate
│   ├── mulligan/        # mulligan 先验
│   ├── rl/cli/          # RL 数据集导出与 self-play smoke
│   ├── scoring/         # logistic regression evaluator (原 src/ml/)
│   ├── self-play/cli/   # self-play 采集
│   └── training/        # train-evaluator (将 data-lake → calibrated weights)
├── mcts/                # MCTS 引擎层（GBRL 树、value features、cli/ 下 ISMCTS 自对弈）
├── runtime/
│   ├── adapters/        # SimAdapter 等
│   ├── eval-baselines/  # state/heuristic/feasibility/delta 评估
│   ├── io/              # PolicyPlayerIO（policy ↔ core PlayerIO）
│   ├── nn-bridge/       # 外部 NN 基线接入（NnServiceClient / NnPlayerIO；闭源 clean_genius_AI checkpoint，经 aibridge policy_service，仅 v6.3.0 词表）
│   ├── plan/cli/        # spl:compile (gameplan compiler)
│   ├── plan-oneshot/    # one-shot 决策树（GamePlanV1 / PlanPlayerIO / plan_trace） + patch 修订协议
│   ├── policy/          # runtime policy 与评分组件（38 个 .ts，含 8 个 *.test.ts）
│   └── search/          # BoundedSearcher
└── sandbox/             # SandboxRunner / replay log 压缩
```

## CLI 入口（package.json scripts）

全部命令、按用途分组的路由与每条命令的旗标见 [gi-agent CLI 名册](../../docs/cli-help.md)。

每条命令的旗标、产物与判定口径见 [gi-agent CLI 契约](../../docs/contracts/gi-agent-cli.md)。

## 依赖方向

```
@gi-tcg/core  →  @gi-tcg/data  →  @gi-tcg/agent
                                       ↑
@gi-tcg/ml  → → → → → → → → → → → → → →┘
                                       ↑
@gi-tcg/llm-deck-analyzer  → → → → → → ┘
@gi-tcg/mcp                            ↑
```

`@gi-tcg/agent` 是这条链的下游。**不允许**反向依赖。

## 公共 API（src/index.ts）

包导出主要分组：
- Phase 0: Scoring（FeatureExtractor / LogisticCalibrator / ScoringAuditor）
- Phase 1: Battle（buildBattleGraph）
- Phase 2: Data（DataLake / ReplayExtractor）
- Phase 3: Sandbox（SandboxRunner / 各 Benchmark 类型）
- Runtime Search（SimAdapter / BoundedSearcher / PolicyPlayerIO / 各 Policy）
- Knowledge / Priors（character profiles / deck affinities）
- Learning Wrappers（带 `Learning` / `Action` 前缀的 alias）

部分 alias（`ActionFeatureExtractor`、`LearningDataLake`、`LearningLogisticCalibrator`）保留是为兼容旧消费者，本质指向同一实现。

## 例子配置

`examples/configs/` 有 34 个文件，分两层：**基线/模板 11 个** —— `benchmark.{example,quick,mid,prior.example,prior.batch.example}.json`、`self-play.{example,quick,mid,test-smoke}.json`、`iteration.example.json`、`decks.template.json`；**其余 23 个为实验批次**（`benchmark.v30-stage3-*` 12、`benchmark.{v30-kpib,w41-hongniu}`、`self-play.v30-*` 7、`self-play.{v31-f6,w41-hongniu-pilot,w41-hongniu-recollect}`）。新的实验配置归第二层，不进基线清单。详见 [examples/BENCHMARK_GUIDE.md](./examples/BENCHMARK_GUIDE.md) 与 [examples/TEMPLATES.md](./examples/TEMPLATES.md)。

## scripts/

`scripts/` 一次性辅助脚本（generators / analysis / selfplay / ops），见 [scripts/README.md](./scripts/README.md)。**不在 package.json 中**，调用形式为 `pnpm exec gnx scripts/<name>.ts` 或 `python3 scripts/<name>.py`。

## 包内文档

索引见 [docs/README.md](./docs/README.md)。与 plan-oneshot 管线强相关的现行口径文档：[docs/oracle-free-harness-metrics.md](./docs/oracle-free-harness-metrics.md) —— oracle-free harness（engine-only 臂）错误模式检测/兜底/计数的完整口径与产物 schema（trace/summary/harness sidecar/消融判据），改动计数口径或产物字段时须同步更新。

## 测试约定

- colocated `*.test.ts`（与源文件同目录）
- `pnpm test` 或 `pnpm exec vitest run` 运行
- 不再使用 `__tests__/` 子目录

## 历史包袱（已知）

- `src/runtime/policy/` 38 文件、`src/learning/combat-windows/` 32 文件 —— 需按子职责进一步拆分
- `src/mcts/mcts-policy.ts` 与 `src/runtime/policy/mcts-policy.ts` 同名但职责不同（前者 engine adapter，后者 runtime wrapper）
- `card-effect-hints.generated.ts` 是脚本生成的，不要手改
- `pnpm check` 应保持 0 类型错误，改动文件不得新增（清零经过见 [v31-theory-alignment-fixes.md](./docs/v31-theory-alignment-fixes.md)）。`tsconfig` 的 `development` 条件让 `@gi-tcg/*` 解析到源码，上游类型错误同样会让本包 check 变红。
- **显式网栈（旧）已冻结、标注 legacy**：`src/learning/combat-windows/**` 生产线（11 CLI + extractor/analyzer/validator/aligner/importer/library）与 `packages/mcp/src/scoring/FragmentResolver.ts` 的运行时遍历（含四套条件 DSL、`ActiveCombatWindowState`）**代码不动、不删**，仅作新状态机的行为对照物与未来「离线语料 → intent 挖掘」的指纹/对齐资产（无语料、上游 digest 通道从未接通）；处置决定与替代形态（GamePlanV2 的 `intent` 层，本包 `src/runtime/plan-oneshot/game-plan-v2.ts`）见 [strategy-mesh-unification 记录](../../docs/records/archived/architecture/2026-09-15-strategy-mesh-unification.md)
