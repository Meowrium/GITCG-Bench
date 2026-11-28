# @gi-tcg/agent 用法细节（benchmark / self-play / iterate / combat-window）

本文件承载 [packages/gi-agent/README.md](../../packages/gi-agent/README.md) 之外的用法与 benchmark 细节：CLI 命令序列、配置格式示例、迭代与自采样的操作步骤。包契约（配置、行为、限制、扩展点）仍以该 README 为准。

## Combat Window Tree 管线

如果你的目标是“先让 LLM 对弈，再把日志压成可复用的局部树”，现在已经有一套完整的一阶段 CLI。

最小闭环分成 5 步：

1. 用 `battle` 产出 `runtime-plans`
2. 用 `combat-window:extract` 切出 2 到 4 动作窗口
3. 用 `combat-window:analyze` 让 LLM 赛后生成 `combat_window_plan`
4. 用 `combat-window:validate` 做 schema / replay-line / legality 校验
5. 视需要继续做 replay 对齐、branch-eval 导入、library 检索和 workload 覆盖评估

一个典型的命令序列是：

```powershell
cd packages/gi-agent
pnpm run combat-window:extract --runtime-plans-dir ./runtime-plans --output ./output/combat-windows/windows.json
pnpm run combat-window:analyze --input ./output/combat-windows/windows.json --tree-lake ./output/combat-windows/tree-lake.sqlite
pnpm run combat-window:validate --tree-lake ./output/combat-windows/tree-lake.sqlite --status draft
pnpm run combat-window:export-library --tree-lake ./output/combat-windows/tree-lake.sqlite --status promoted --output ./output/combat-windows/library.json
pnpm run combat-window:evaluate-workload --library ./output/combat-windows/library.json --runtime-plans-dir ./runtime-plans
```

补充说明：

- `combat-window:align-replay`
  用 benchmark/replay 给 tree 补稳定锚点和 `canonical_fingerprint`
- `branch-eval` + `combat-window:import-branch-eval`
  用 continuation 结果给 tree 增加 promotion evidence
- `combat-window:query-library`
  spot check 单个窗口会召回哪些树
- `combat-window:evaluate-library`
  评估 `runtime / window / canonical` 三种 query mode 的召回质量
- `combat-window:evaluate-workload`
  评估一批真实 benchmark/self-play workload 能被树库接住多少

完整参数和示例见 [docs/combat-window-pipeline.md](../../packages/gi-agent/docs/combat-window-pipeline.md)。

### 1. 跑 benchmark

这是当前最重要的入口。

```bash
pnpm run benchmark examples/configs/benchmark.example.json
```

如果要输出结果文件：

```bash
pnpm run benchmark examples/configs/benchmark.example.json --output benchmark-result.json --markdown benchmark-report.md
```

示例配置见 [examples/configs/benchmark.example.json](../../packages/gi-agent/examples/configs/benchmark.example.json)。 更细的配置说明见 [examples/BENCHMARK_GUIDE.md](../../packages/gi-agent/examples/BENCHMARK_GUIDE.md)。 模板文件见 [examples/TEMPLATES.md](../../packages/gi-agent/examples/TEMPLATES.md)。

当前配置格式：

```json
{
  "version": "v6.3.0",
  "matchups": [
    {
      "id": "sample-baseline-mirror",
      "deck0": "deck code A",
      "deck1": "deck code B",
      "games": 10,
      "sideA": {
        "name": "baseline-a",
        "kind": "baseline",
        "options": {
          "endTurnPenalty": 5
        }
      },
      "sideB": {
        "name": "baseline-b",
        "kind": "baseline",
        "options": {
          "endTurnPenalty": 5
        }
      }
    }
  ]
}
```

`sideA/sideB` 目前支持两种 policy：

- `baseline`
- `evaluator`

`evaluator` 需要提供训练好的权重文件路径：

```json
{
  "name": "lr-policy",
  "kind": "evaluator",
  "weightsPath": "./weights.json"
}
```

benchmark CLI 入口在 [run-benchmark.ts](../../packages/gi-agent/src/evaluation/benchmark/cli/run-benchmark.ts)。

### 2. 直接在代码里跑本地对局

最小用法是把 policy 包成 `PlayerIO`，然后交给 `SandboxRunner` 或 `Game`。

```ts
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import {
  SandboxRunner,
  BaselinePolicy,
  PolicyPlayerIO,
} from "@gi-tcg/agent"

const runner = new SandboxRunner()
const policyA = new BaselinePolicy()
const policyB = new BaselinePolicy({ endTurnPenalty: 4 })

const batch = await runner.runBatch({
  decks: [deck0, deck1],
  data: getData(CURRENT_VERSION),
  createPlayerIO: [
    () => new PolicyPlayerIO({ side: 0, policy: policyA }),
    () => new PolicyPlayerIO({ side: 1, policy: policyB }),
  ],
  games: 20,
})

console.log(batch.winRateP0)
```

相关文件：

- [policy-player-io.ts](../../packages/gi-agent/src/runtime/io/policy-player-io.ts)
- [baseline-policy.ts](../../packages/gi-agent/src/runtime/policy/baseline-policy.ts)
- [evaluator-policy.ts](../../packages/gi-agent/src/runtime/policy/evaluator-policy.ts)
- [runner.ts](../../packages/gi-agent/src/sandbox/runner.ts)

### 3. 训练一个 evaluator

当前训练入口是把 `DataLake` 里的样本读出来，训练 Logistic Regression，然后输出权重文件。

库函数入口：

```ts
import { trainEvaluatorFromDataLake } from "@gi-tcg/agent"

const result = trainEvaluatorFromDataLake({
  dbPath: "./output/data.db",
  outputPath: "./output/weights.json",
  options: {
    epochs: 200,
    lr: 0.01,
    lambda: 0.001,
  },
})

console.log(result.sampleCount)
console.log(result.outputPath)
```

相关文件：

- [train-evaluator.ts](../../packages/gi-agent/src/learning/training/train-evaluator.ts)
- [data-lake.ts](../../packages/gi-agent/src/db/data-lake.ts)
- [feature-extractor.ts](../../packages/gi-agent/src/learning/scoring/feature-extractor.ts)
- [logistic-reg.ts](../../packages/gi-agent/src/learning/scoring/logistic-reg.ts)

### 4. 自动跑一轮迭代

如果你想把“训练 -> baseline benchmark -> evaluator benchmark -> 报告”串成一条命令，现在可以直接用：

```bash
pnpm run iterate examples/configs/iteration.example.json
```

或者显式指定输出文件：

```bash
pnpm run iterate examples/configs/iteration.example.json --output output/iteration-report.json --markdown output/iteration-report.md
```

示例配置见 [examples/configs/iteration.example.json](../../packages/gi-agent/examples/configs/iteration.example.json)。

这个命令会做四件事：

- 从 `training.dbPath` 读取 `DataLake`
- 训练一份新的 evaluator 权重
- 先以 baseline 跑目标侧，再以 evaluator 跑目标侧
- 输出 promote / reject 建议

其中 `targetSide` 用来指定比较视角：

- `A`：把 benchmark 里的 `sideA` 当成候选方
- `B`：把 benchmark 里的 `sideB` 当成候选方

如果你希望它先自动补一轮样本再训练，可以在配置里加 `selfPlay`：

```json
{
  "benchmarkPath": "./benchmark.example.json",
  "selfPlay": {
    "gamesMultiplier": 2
  },
  "training": {
    "dbPath": "./output/data.db",
    "outputPath": "./output/weights.iteration.json"
  }
}
```

这样会先按 benchmark 里的卡组和策略做 self-play，把样本写入 `DataLake`，再继续训练和评测。

补充说明：

- 如果本机 `better-sqlite3` 原生绑定不可用，`DataLake` 会自动回退到 `dbPath + .json`
- 这不会阻塞 `self-play` 和 `iterate`，只是存储格式从 SQLite 变成 JSON

### 5. 单独跑 self-play 采样

如果你只想先补训练样本，可以直接跑：

```bash
pnpm run self-play examples/configs/self-play.example.json
```

示例配置见 [examples/configs/self-play.example.json](../../packages/gi-agent/examples/configs/self-play.example.json)。

这条命令会：

- 读取 benchmark 配置里的卡组
- 用同一批 matchup 做若干局 self-play
- 把动作样本写进 `DataLake`
- 输出每个 matchup 的插入样本数

## 固定回归集与配置引用限制

本节内容原属 [examples/TEMPLATES.md](../../packages/gi-agent/examples/TEMPLATES.md) 的第二个模板一节（该模板本仓不存在，原节已删）；可复用指导逐字落在此处，与该文件仍维护的 `decks.template.json` 字段约定配套。

用途：

- 固定你的核心回归场景集
- 每次改 policy/evaluator 后都用这份跑一遍

建议的核心回归场景集起步项：

- `mirror-deck-001`
- `deck-001-vs-deck-002`
- `deck-002-vs-deck-001`

之所以正反都放，是因为当前输出以 `sideA / deck0` 为主视角，交换双方可以避免只看单边视角造成误判。

当前 benchmark CLI 还不支持在配置文件里直接通过 `deck id` 引用 `decks.json`。

也就是说：

- `decks.template.json` 现在主要是“你的 deck 池登记表”
