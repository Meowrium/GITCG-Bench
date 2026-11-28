# @gi-tcg/agent

`@gi-tcg/agent` 当前已经从“LLM graph 为中心”调整成“policy + benchmark + learning 为中心”的实验包。

现阶段最推荐的用途有四个：

- 跑本地 benchmark，验证某个 policy/evaluator 是否变强
- 用 `PolicyPlayerIO` 把本地 policy 接到 `@gi-tcg/core` 的 `Game`
- 用 `DataLake + LogisticCalibrator` 训练一个简单 evaluator
- 用 `battle-agent + combat-window pipeline` 把 LLM 对局整理成可验证的局部窗口树库

不推荐把它理解成已经成型的“最终对战 AI 产品”。`battle-graph` 和 `battle-agent` 仍然保留，但现在更适合作为实验入口，而不是主闭环。

## 当前结构

```text
src/
├── runtime/
│   ├── io/                # Policy -> PlayerIO 桥接
│   ├── policy/            # BaselinePolicy / EvaluatorPolicy / 评分组件
│   ├── search/            # BoundedSearcher
│   ├── adapters/          # SimAdapter
│   ├── eval-baselines/    # delta / heuristic / feasibility
│   ├── plan-oneshot/      # one-shot 决策树（GamePlanV1/V2 + PlanPlayerIO + 反思/patch）
│   ├── plan/cli/          # spl:compile（strategy plan 编译）
│   └── nn-bridge/         # 外部闭源 NN 接入（NnServiceClient / NnPlayerIO）
├── evaluation/            # benchmark / branch-eval / plan-eval / requirements-tests
├── db/                    # DataLake（data-lake.ts）+ ReplayExtractor
├── learning/              # scoring（feature / logistic，原 src/ml/）、features、training、
│                          # self-play、rl、combat-windows、attribution、encoder、fingerprint、al、mulligan
├── mcts/                  # ISMCTS 引擎层（GBRL 树、value features、自对弈 CLI）
├── knowledge/             # character profiles / deck priors / temporal profiles
├── graphs/                # battle-graph（实验层）
├── agents/                # battle-agent / scoring-auditor
├── analysis/              # deck-analytics
├── automation/cli/        # iterate
└── sandbox/               # SandboxRunner
```

## 安装

在仓库根目录执行：

```bash
pnpm install
```

然后进入包目录：

```bash
cd packages/gi-agent
```

## 推荐使用路径

如果你要走“基于 agent 的自动学习路线”，建议直接按下面这条闭环用，而不是先从 `battle-agent` 开始：

2. 跑 `benchmark` 固定参照配置，先确认 baseline policy 的稳定报表
3. 跑 `self-play` 补动作样本到 `DataLake`
4. 跑 `iterate` 自动完成“训练 evaluator -> baseline 对比 -> promote/reject 报告”
5. 只把通过 benchmark 的权重接回 `EvaluatorPolicy`
6. 最后才用 `battle-agent` 做 LLM / MCP 实验和失败复盘

一句话说：

- `benchmark / self-play / iterate` 是 evaluator 训练与强度验证的闭环
- `plan:*` 是决策树（LLM）主线，产物与计数口径见 docs/ 下的 harness 文档
- `battle-agent` 是实验闭环，保留但不再承担强度验证
- 训练和评测本地 policy/evaluator 时不需要 LLM

如果你要做“LLM 对局日志 -> 局部窗口树 -> 离线验证 -> replay/branch-eval 补强 -> library 检索/评估（含 runtime query 与 workload 覆盖）”的一阶段种子树流程，见 [docs/combat-window-pipeline.md](docs/combat-window-pipeline.md)。

如果你只想先抓重点，可以把 `gi-agent` 的使用路径分成三条：

- `benchmark / self-play / iterate`
  训练与验证本地 policy/evaluator 的闭环
- `plan:*`（plan-oneshot）
  当前 LLM 主线：`plan:author` 起草决策树 → `plan:batch` 批量对战 → `plan:reflect` 机械证据 + 反思修订 → `plan:compose` / `plan:ablate` 组合与消融。口径见 [docs/oracle-free-harness-metrics.md](docs/oracle-free-harness-metrics.md)
- `battle / combat-window:* / branch-eval`
  LLM 实验闭环，用来沉淀局部窗口树、离线树库和检索评估（该生产线已冻结，见 [docs/README.md](docs/README.md)）

三条路径并不冲突：

- `benchmark` 线负责稳定强度验证
- `plan:*` 线负责长程决策树的迭代与度量
- `battle` / `combat-window` 线负责含义丰富的局部策略提炼

用法细节（benchmark / self-play / iterate / combat-window CLI 与配置格式）见 [docs/cookbook/gi-agent-benchmark.md](../../docs/cookbook/gi-agent-benchmark.md)。

## Agent 自动学习路线

如果你要把这套东西当成“自动学习 agent”来用，推荐的最小工作流是：

### 第一步：整理 benchmark

先固定一批 matchup，让每次迭代都比较同一批局面。

```bash
pnpm run benchmark examples/configs/benchmark.example.json
```

### 第二步：补 self-play 样本

用当前策略自己对打，给 `DataLake` 补训练样本。

```bash
pnpm run self-play examples/configs/self-play.example.json
```

### 第三步：自动迭代 evaluator

直接跑：

```bash
pnpm run iterate examples/configs/iteration.example.json
```

这会自动做三件事：

- 如果配置里带了 `selfPlay`，先补样本
- 用 `DataLake` 训练 evaluator 权重
- 跑 baseline vs evaluator 对比并给出 `promote` / `reject`

### 第四步：只提升通过 benchmark 的 evaluator

不要因为训练成功就直接替换 runtime。优先看：

- 总胜率有没有提升
- 有没有关键 matchup 明显退化
- 样本量是否足够

你现在真正应该高频使用的命令，一般就是这三个：

```bash
pnpm run benchmark examples/configs/benchmark.example.json
pnpm run self-play examples/configs/self-play.example.json
pnpm run iterate examples/configs/iteration.example.json
```

如果后面要把这条链再自动化一层，应该是在这三条命令外面再包调度，而不是把 LLM 塞进训练环。

## LLM API 设置

仓库里有两种 LLM 客户端：

- `ChatOpenAI`（`@langchain/openai`）——只有两个入口会真正初始化它：[battle-graph.ts](src/graphs/battle-graph.ts)、[post-analysis.ts](src/learning/combat-windows/post-analysis.ts)
- plan-oneshot 自有客户端——[cli/llm.ts](src/runtime/plan-oneshot/cli/llm.ts) 直接 POST `{OPENAI_BASE_URL}/chat/completions`，被 `plan:author` / `plan:reflect` / `plan:compose` / `spl:compile` 复用

也就是说：

- 不需要 LLM API：`benchmark`、`self-play`、`iterate`、`plan:batch`、`plan:eval`（`--oracle ismcts`）
- 需要 LLM API：`battle`、`plan:author`、`plan:reflect`、`plan:compose`、`spl:compile`、`combat-window:analyze`

设置方式是环境变量，不是在配置文件里。

最常用的是：

```powershell
$env:OPENAI_API_KEY="sk-..."
$env:OPENAI_MODEL="gpt-4o"
```

如果你走 OpenAI 兼容网关，一般还要再设：

```powershell
$env:OPENAI_BASE_URL="https://your-openai-compatible-endpoint/v1"
```

然后再运行：

```powershell
cd packages/gi-agent
pnpm run battle -- --base-url http://localhost:3901
```

或者：

```powershell
cd packages/gi-agent
pnpm run combat-window:analyze --input ./output/combat-windows/windows.json --tree-lake ./output/combat-windows/tree-lake.sqlite
```

现在代码里和 LLM 相关的环境变量有这些：

- `OPENAI_API_KEY`
- `OPENAI_BASE_URL`
- `OPENAI_MODEL`
- `OPENAI_TEMPERATURE`（仅 `battle-agent`）
- `OPENAI_MAX_TOKENS`（plan-oneshot 客户端输出上限，优先级最高）
- 各厂商专用输出上限：`qwen_max_completion_tokens` / `mimo_max_completion_tokens` / `glm_max_tokens` / `deepseek_max_tokens` / `minimax_max_tokens`（按模型名命中才生效）
- `LLM_TIMEOUT_MS`（plan-oneshot 客户端超时，默认 1200000）
- `GI_SERVER_URL`

其中：

- `OPENAI_MODEL` 和 `OPENAI_TEMPERATURE` 由 [battle-agent.ts](src/agents/battle-agent.ts) 显式读取
- `OPENAI_API_KEY` / `OPENAI_BASE_URL` 既是 `ChatOpenAI` 的标准变量，也被 [cli/llm.ts](src/runtime/plan-oneshot/cli/llm.ts) 直接读取
- 输出上限与超时的解析顺序见 [.env.example](.env.example) 注释（`--max-tokens` > `OPENAI_MAX_TOKENS` > 厂商变量 > 调用方默认）
- `GI_SERVER_URL` 用来指定本地对局服务地址

## 现有 CLI

全部命令名册（含机器可取得的旗标）以生成的 [gi-agent CLI 名册](../../docs/cli-help.md) 为准；每条命令的含义、产物与判定口径见 [gi-agent CLI 契约](../../docs/contracts/gi-agent-cli.md)。

### 单边 prior 对照测试

如果你想测试“只给一方 evaluator 加 deck/matchup prior，另一方保持 action-only”：

```bash
cd packages/gi-agent
pnpm run benchmark examples/configs/benchmark.prior.example.json
```

这个示例现在使用 `priorMatrix` 配置，会自动展开成 4 组对局：

- A=`none`, B=`none`
- A=`prior`, B=`none`
- A=`none`, B=`prior`
- A=`prior`, B=`prior`

并且会在 CLI 输出中额外打印一个 2x2 胜率表，使用 `deck0Name` / `deck1Name` 作为行列表头。

配置里可读卡组名字段：

- `deck0Name`
- `deck1Name`

可用的 `priorMode`：

- `none`
- `self-only`
- `both`

当前第一版实现里，`both` 的含义是“为该 policy 启用完整 prior bonus”；如果双方都设成 `both`，就得到镜像对照。

### 多套卡组批量 prior 矩阵

如果你想把“单个 deckA vs deckB 的 2x2 prior 对照”扩展成多套卡组的批量先后手测试：

```bash
cd packages/gi-agent
pnpm run benchmark examples/configs/benchmark.prior.batch.example.json
```

如果要并发跑 benchmark worker：

```bash
cd packages/gi-agent
pnpm run benchmark examples/configs/benchmark.prior.batch.example.json --concurrency 4
```

`--concurrency` 只影响 benchmark CLI，本质上是把展开后的 matchup 分片到多个 worker 线程执行。对大批量矩阵更有效；小样本 smoke 跑法通常不需要开太高。

新配置使用 `priorMatrixBatch`：

- `decks`
  - 一组 `{ id, name?, deckCode }`
- `includeMirrors`
  - 是否包含同卡组 mirror
  - 默认 `false`
- `includeReverse`
  - 是否同时生成 `A vs B` 和 `B vs A`
  - 默认 `true`

展开规则是：

- 每个 deck pair 先展开成有序对局
- 每个有序对局再展开成 4 组 prior 组合：
  - A=`none`, B=`none`
  - A=`prior`, B=`none`
  - A=`none`, B=`prior`
  - A=`prior`, B=`prior`

也就是说，如果你给 8 套卡组，关闭 mirror、开启 reverse：

- 有序对局数 = `8 * 7 = 56`
- 实际 benchmark matchup 数 = `56 * 4 = 224`

CLI 仍然会按每个有序 deck pair 输出一个 2x2 prior 胜率表。

## Battle 模式

`battle-agent` 仍然保留，适合做 MCP / LLM 相关实验：

```bash
pnpm run battle -- --base-url http://localhost:3901 --model gpt-4o
```

常用旗标见 [gi-agent CLI 契约](../../docs/contracts/gi-agent-cli.md#battle) 的 battle 节。

入口文件：

- [battle-agent.ts](src/agents/battle-agent.ts)
- [battle-graph.ts](src/graphs/battle-graph.ts)

当前需要注意：

- `battle-graph` 已经改成 `policy-first`
- 它还保留了 LLM / fragmented MCP 的兼容层
- 它适合调试和实验，不适合作为你现在主要的强度验证闭环

## Runtime 组件说明

### Policy

- [baseline-policy.ts](src/runtime/policy/baseline-policy.ts)
  - 对 `candidate_actions` 做启发式排序
- [evaluator-policy.ts](src/runtime/policy/evaluator-policy.ts)
  - 在 baseline 分数上叠加 learned score

### Search

- [bounded-searcher.ts](src/runtime/search/bounded-searcher.ts)
  - 用于局部 beam search
- [sim-adapter.ts](src/runtime/adapters/sim-adapter.ts)
  - 负责模拟状态推进

### Eval Baselines

这部分已经按组件拆开：

- [delta-extractor.ts](src/runtime/eval-baselines/delta-extractor.ts)
- [heuristic-scorer.ts](src/runtime/eval-baselines/heuristic-scorer.ts)
- [feasibility-estimator.ts](src/runtime/eval-baselines/feasibility-estimator.ts)
- [state-evaluator.ts](src/runtime/eval-baselines/state-evaluator.ts)

`StateEvaluator` 现在更像一个兼容 facade，真正逻辑已经分散到上面三个组件里。

## Knowledge 组件说明

这部分主要是从旧实验里回收的“静态先验”：

- [character-profile-extractor.ts](src/knowledge/character-profiles/character-profile-extractor.ts)
- [source-parser.ts](src/knowledge/character-profiles/source-parser.ts)
- [skill-phase-value-estimator.ts](src/knowledge/character-profiles/skill-phase-value-estimator.ts)
- [card-affinity-analyzer.ts](src/knowledge/deck-priors/card-affinity-analyzer.ts)

目前它们更适合：

- 生成 deck-level features
- 做构筑候选过滤
- 做先验分析

不适合直接拿来当最终胜率裁判。

## 当前建议的开发顺序

如果你接下来继续往前推，建议按这个顺序用：

1. 先整理固定 benchmark 场景集
2. 用 `benchmark` 跑 baseline policy 的稳定报表
3. 逐步把 learned weights 接进 `EvaluatorPolicy`
4. 再考虑把 `BoundedSearcher` 接到 top-N 候选上
5. 最后再去强化 `battle-graph` 这类实验层

一句话说，当前 `gi-agent` 最应该被当成：

“一个能跑本地 policy、能做 benchmark、能训练 evaluator 的实验骨架”

而不是：

“已经做完的多 agent 对战系统”
