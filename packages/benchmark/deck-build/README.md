# deck-build

本工具用于在指定游戏版本下评测大语言模型构筑和优化七圣召唤卡组的能力，默认在不联网、不运行真实对战模拟的条件下完成合法性检查与静态指标统计。

## 目录结构

- `tasks/v6.3.0-sample.json`：示例任务集，包含 3 个构筑任务与 2 个优化任务，引用的卡组均来自仓库内 `deck-analysis/data/deck-list.json` 和 `tree-bench/summoners-decks/6.3.json`。
- `src/index.ts`：对外导出入口。
- `src/types.ts`、`src/version.ts`、`src/catalog.ts`、`src/validator.ts`、`src/pools.ts`、`src/eval-static.ts`：类型定义、版本归一化、离线卡池、7 条合法性规则校验、对手卡组池读取与静态评估。
- `src/llm-client.ts`、`src/prompt.ts`、`src/eval-match.ts`、`src/harness.ts`：LLM 客户端、提示词构造、可选对战评估与有上限修复流程。
- `src/cli/run.ts`、`src/cli/validate.ts`：命令行入口。
- `test/`：单元测试与示例任务数据校验。

## 任务格式

任务文件遵循 `schemaVersion: "0.1"`，支持两类任务：

- `build`：从零构筑 3 名角色与 30 张行动牌。支持 `requiredCharacters`、`requiredElements`、`bannedCharacters`、`bannedCards`、`strategyHint` 与对手列表。
- `optimize`：在 `seedDeckCode` 上调整卡组。支持 `lockCharacters`（默认 `true`）、`maxCardChanges`（按行动牌复制张数计算的替换上限）、`weaknessBrief` 与对手列表。

两类任务都可通过 `targetOpponents` 直接指定对手卡组码，或通过 `opponentPoolRef`（`preset` 为 `deck-analysis`、`gold-match`、`summoners` 或 `file`）读取仓库内卡组池。

## 命令行用法

以下命令均在 `packages/benchmark` 目录下执行。

### 离线干跑

使用内置确定性客户端，不发起网络请求，默认也不运行对战模拟：

```bash
pnpm deck-build:run --tasks deck-build/tasks/v6.3.0-sample.json --dry-run
```

可添加 `--task <id>` 只运行单个任务，添加 `--show-opponent-decklists` 在提示词中展开对手卡组码对应的完整角色与行动牌列表（默认关闭，仅展示对手名称与卡组码；无法解码的卡组码会输出回退提示），添加 `--out <dir>` 将完整报告写入 `<dir>/report.json`。

### 调用兼容 OpenAI 接口的模型

环境变量读取顺序为 `OPENAI_BASE_URL` 或 `OPENAI_API_BASE`、`OPENAI_API_KEY`、`OPENAI_MODEL`、`OPENAI_MAX_TOKENS`、`LLM_TIMEOUT_MS`：

```bash
pnpm deck-build:run --tasks deck-build/tasks/v6.3.0-sample.json --model <model> --lang CHS --catalog compact --max-repairs 2 --temp 0.2 --out deck-build/out
```

### 校验单套卡组

校验卡组码或 JSON 文件在指定版本下的合法性，合法时退出码为 `0`，不合法时为 `1`：

```bash
pnpm deck-build:validate --version v6.3.0 --code <deckCode>
pnpm deck-build:validate --version v6.3.0 --json path/to/deck.json --lang EN
```

### 开启对战评估

对战评估默认关闭。需要时显式传入 `--eval-matches`，默认使用低 CPU 开销的单并发与每对手 2 局配置：

```bash
pnpm deck-build:run --tasks deck-build/tasks/v6.3.0-sample.json --dry-run --eval-matches --eval-bot random --games 2 --max-opponents 3 --concurrency 1 --compare-seed
```

`--eval-bot` 支持 `mock`（测试用）、`random`（仅依赖 `@gi-tcg/core` 的随机策略）与 `baseline`（动态加载 `@gi-tcg/agent` 的启发式策略）。

### 运行测试

```bash
pnpm deck-build:test
```

## 已知限制

- 离线卡牌描述文本来自 `shared/jsdoc-scan.ts`，该扫描器不读取 `packages/data/src/old_versions/`。在历史版本（如 `v6.3.0`）下，合法性判定遵循目标版本规则，但描述文本显示最新版本内容；报告中的 `config.textSource` 固定标记为 `"offline-jsdoc-latest"`。
- 对战评估的 `baseline` 模式按需动态导入 `@gi-tcg/agent`。当前 `@gi-tcg/benchmark` 未声明该依赖；若环境中未关联 `@gi-tcg/agent`，需先安装并关联该包，或改用 `random` 模式。
- 仓库默认 `pnpm build` 只构建 `gi-knowledge`，本子项目通过 `gnx` 直接运行 TypeScript 源码，并纳入 `packages/benchmark/tsconfig.json` 的类型检查范围。
