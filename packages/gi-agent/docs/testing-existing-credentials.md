# 测试中复用已有凭据

> 适用于在 `packages/gi-agent` 下**手工或定向**跑真实 LLM 调用（临时测试脚本、单文件 vitest、手工 CLI 验证）。常规 `pnpm test` 与离线集成测试仍使用占位 key 和本地假端点，不依赖真实凭据；详见 [v3-offline-integration.md](./v3-offline-integration.md)。

## 凭据来源与加载顺序

- **进程环境变量优先**：`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL`。测试 shell 里已导出的值会被 CLI 子进程继承；测试若显式传入 `OPENAI_*`（现有离线测试用本地 mock 端点时都这么做），以传入值为准。
- **包根 `.env` 回填**：`loadDotEnvFallback()`（见 [llm.ts](../src/runtime/plan-oneshot/cli/llm.ts)）在进程内首次需要时读取 `packages/gi-agent/.env`，只给 `process.env` 中**未定义或为空串**的键赋值——非空环境变量不会被覆盖；每个进程只读一次，运行期再改 `.env` 或 `delete` 变量都不会触发重读。解析只认 `KEY=VALUE` 行：不认 `export ` 前缀与行内注释，值两端的单/双引号会被去掉。
- **调用点**：`chatCompletion` 在未传 `binding` 时调用该回填，然后从 `process.env` 读上述三元组（缺任一即报错）；`plan:author`、`plan:reflect`、`plan:rewrite`、`plan:metric-propose` 等 plan-oneshot CLI 启动时显式调用。`battle` 与 `combat-window:analyze` 走 `ChatOpenAI`，不调用该回填，复用已有凭据前需在 shell 里先导出变量。
- **不依赖回填的通道**：带 `binding` 的 `chatCompletion` 直接使用 `binding.apiKey` / `binding.baseUrl`，不读 `process.env` 里的凭据。V3 子进程（见 [v3-actors.ts](../src/runtime/plan-oneshot/evolution/v3-actors.ts) 的 `buildV3ChildEnv`）要求父进程 env 显式给出 `OPENAI_BASE_URL` / `OPENAI_API_KEY`，或由 `config.models[*].provider` + `providers` 映射给出；否则以 `implicit-provider` 拒绝，防止 `.env` 兜底在背后换供应商。

## 在测试里怎么用

- 进程内直接调用不带 `binding` 的 `chatCompletion`：当前进程 env 或包根 `.env` 提供完整三元组即可复用，不需要另写加载代码。
- 拉起 CLI 子进程的测试：子进程 env 用 `{ ...process.env, ... }` 继承即可；要固定到 mock 端点时必须显式覆盖 `OPENAI_BASE_URL` / `OPENAI_API_KEY`（离线测试的现状）。
- 要以环境变量形式把 `.env` 显式传给不读回填的入口（如 V3 子进程、`battle`）：先在当前 shell 载入，例如 bash 下 `set -a; source .env; set +a`，或在 PowerShell 中逐项赋给 `$env:`。**不能**只靠 `delete process.env.OPENAI_API_KEY` 测“缺凭据”分支——包根 `.env` 存在时会被回填；单测惯例是写入非空占位值或非法值挡住回填，或改用显式 `binding`。

## 纪律

- 真实调用会发起网络请求并产生费用，只用于定向验证；不要把整套 `pnpm test` 指向真实凭据运行。
- 凭据不入库、不进配置 JSON 与报告：根 `.gitignore` 忽略 `.env` 与 `.env.*`（仅保留 `*.env.example`）。`.env` 里有 key 也不代表通过 V3 预算授权——真实限额执行仍受 `cost-policy` 约束，见 [v3-offline-integration.md](./v3-offline-integration.md)。
