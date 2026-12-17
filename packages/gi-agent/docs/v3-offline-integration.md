# V3 离线端到端验收与 smoke 输入构造

> 面向 WP2 验收与 WP4 限额实战的操作说明：怎么离线跑通 `author → batch → metrics → reflect / rewrite → gate`，产物长什么样，边界在哪。

## 这份文档回答什么

1. 如何**不发任何真实网络请求**地跑通 V3 演化管线的完整链路；
2. 如何用 `v3-smoke-inputs` 造一份可复用的、冻结的 smoke 输入；
3. 两份产物契约：**输入目录**与**运行期产物**分别由谁写、字段是什么；
4. 哪些是机械保证（可断言），哪些必须人工复核。

## 三个部件

| 部件 | 路径 | 职责 |
|---|---|---|
| 夹具构造器 | `scripts/ops/v3-smoke-inputs.ts` | 只造输入：manifest / 种子池 / 指标集 / 冻结对手树 / 候选 portfolio / 两份授权面。**不跑对局、不调模型、不出网** |
| loopback 假端点 | `src/runtime/plan-oneshot/evolution/v3-mock-llm.ts` | 只绑 `127.0.0.1:0` 的 OpenAI 兼容端点，按"会话"回放脚本化 assistant 消息，并记录每次派发 |
| 集成测试 | `src/runtime/plan-oneshot/evolution/v3-offline-integration.test.ts` | 把真链路串起来，并用生产校验器断言每一步 |

**切面只在传输层**：被调的是真 CLI 子进程（`node <gnx> run-plan-author.ts -- …`），子进程走真 `chatCompletion`，只有它的 `OPENAI_BASE_URL` 指向假端点。因此"解析模型输出 → 校验 → 落盘 → 装载 → 批跑 → 读数 → 闸"全是生产代码；**没有**把最终产物直接写进输出目录的旁路。

## 运行命令

```bash
cd packages/gi-agent

# ① 只验夹具契约（不落盘）
pnpm exec gnx scripts/ops/v3-smoke-inputs.ts --dry-run

# ② 造一份真实输入目录（新目录，同 runId 重跑会 EEXIST 失败）
pnpm exec gnx scripts/ops/v3-smoke-inputs.ts --out-root ./output --run-id smoke-001

# ③ 离线端到端集成测试（真子进程 + 真引擎 + loopback 假端点）
pnpm exec vitest run src/runtime/plan-oneshot/evolution/v3-offline-integration.test.ts

# ④ 排障：保留临时产物（harness / transcript / 逐局产物）不清理
KEEP_V3_OFFLINE_ARTIFACTS=1 pnpm exec vitest run src/runtime/plan-oneshot/evolution/v3-offline-integration.test.ts
```

构造器的旗标：`--out-root` `--run-id` `--game-version` `--rounds` `--games-per-opponent` `--caps-games` `--caps-calls` `--caps-tokens` `--cny-cap` `--model` `--notes` `--dry-run`。

## 为什么离线数据面钉死 `v4.0.0`

作者 CLI 有两条取数路径：

- `GI_TCG_AUTHOR_ASSETS=repository` → `RepositoryAuthorAssets`，读 `packages/data/src` 的 CHS JSDoc，**零网络**；但它硬判 `version !== "v4.0.0"` 就抛（`repository-author-assets.ts:42-43`）。
- 不设该变量 → `DEFAULT_ASSETS_MANAGER`，会去 `${apiEndpoint}/data/<version>/<lang>/all` 拉约 2.7 MB 数据。离线测试不能走这条。

所以夹具的 `gameVersion` 固定为 `v4.0.0`，构造器对其它版本直接报错，测试给子进程注入 `GI_TCG_AUTHOR_ASSETS=repository`。

## 输入目录契约

```text
<outRoot>/<runId>/
  manifest.json                 # V3ConfigV1（rounds / 两套对手矩阵 / CRN / caps / models / metrics）
  seed-pools.json               # E0 / V0 / E1=V0 / V1 / H + rotation r1
  metric-set.json               # plan-metric-set/1，5 条合法 PlanMetricV1
  refs/train.r0.json            # 训练对手冻结树（GamePlanV2）
  refs/pub-a.r0.json            # 公共参照 A
  refs/pub-b.r0.json            # 公共参照 B
  candidate/general.r0.json     # r0 候选 General（带真实 hand.hasCard 关键牌条件）
  candidate/single.train.r0.json# r0 候选 Single（绑定训练对手牌组）
  candidate/portfolio.json      # PlanPortfolioV1
  cost-policy.json              # 模板：maxCny + 模型/端点白名单，**不含 pricing**
  cost-policy.flash.json        # 受限授权：只适用于指定的精确模型、主机与价格上限
  receipt.json                  # 回执：逐文件 sha256 / 场数预估 / 授权面 / 待补项
```

四条不变量（都有断言）：

1. **新目录不覆盖**：叶子目录以非递归 `mkdir` 创建，同 `runId` 重跑失败。
2. **场数预估与预算门同源**：`(2 + 3 × rounds) × 每对手局数 × (训练对手 + 公共参照)`，单轮默认 `(2+3)×2×3 = 30` 场，`caps.games = 32` 留 2 场余量。这是单线完整日程的场数；种群预检另按快筛、确认、公共参照及评级逐项计算，`gameCostUpperBound.bound = conservative-upper` 表示保守上界，不代表实测场数。
3. **`planId` 内容寻址**：每棵冻结树与候选层的 `planId = computePlanId(内容)`。
4. **两份授权面分开**：模板不含 `pricing`；`cost-policy.flash.json` 只授权精确模型 `deepseek-flash`、主机 `api.deepseek.com` 和表内单价上限。付费执行前仍须与官方当前价目核对；模型已改名或不能确认同一型号的价格时不换别名、不发请求。

## 运行期产物契约

`outDir` 由 `runV3Cycle` 逐轮建立；每轮 `<runDir>/r<N>/`：

| 路径 | 写入者 | 说明 |
|---|---|---|
| `checkpoint-r<N>.json` | `v3-cycle.ts` | 不可变代际检查点（`flag:"wx"`），含该轮选中产物与已花预算 |
| `r<N>/parent/` `r<N>/child/` | `v3-games-ports.ts` | 本轮两臂的证据批目录；每对手一个子目录 |
| `r<N>/gate.json` | `v3-cycle.ts` | `parent` / `child` / `path` / `gate`（`judgeV3Gate` 全文）/ `nextState` |
| `r<N>/rating/rating-ledger.json` | `v3-games-ports.ts` | 评级账（`v3-rating-ledger/1`）；**不**回灌演化 |
| `r0/evidence/` | `v3-games-ports.ts` | r0 冷启动 E 批 |
| `training-summary.json` | `run-plan-evolve-v3.ts` | 全轮汇总 + 最终 `scheduler` |
| `inputs/*.json` | `run-plan-evolve-v3.ts` | 冻结输入副本 + `preflight.json`（含各文件 sha256、`caps`、实际生效的 `authorTurns` 与逐角色 `modelBudgets`） |
| `budget/ledger.json` | `v3-budget.ts` | 预算台账（caps / 白名单 / 单价 / 逐次预留与结算） |

作者与修订阶段的产物落在各自的 `--out` 目录下：

```text
<authorDir>/plans/general.r0.json          # 分层计划
<authorDir>/plans/single.<label>.r0.json
<authorDir>/portfolio.r0.json              # 代际 manifest（不可变，flag:"wx"）
<authorDir>/portfolio.json                 # 当前代指针
<authorDir>/stages/<layer>/draft.json.prompt.txt      # 提示词旁档
<authorDir>/stages/<layer>/draft.json.harness.json    # 运行读数（planWritten / admissible / error）
<authorDir>/stages/<layer>/draft.json.route-compare.json  # 条件多轴声明旁档
<authorDir>/stages/<layer>/draft.json.transcript.jsonl    # 逐轮对话与反馈
```

每个 run 目录（对局批）自带 reflect/rewrite 需要的全部观测面：

```text
runs/<opponentId>/
  plan.side0.json  plan.side1.json         # 两侧实际执行的计划
  summary.json     summary.side1.json      # 含 seedPool / seeds / seatPairs / perRuleHits…
  portfolio.side0.json                     # 含 portfolioId（reflect 会核对）
  game-<NNNN>/plan_trace.json              # 逐局决策轨迹
  game-<NNNN>/plan_boundary_snapshots.json # R1/R2 边界快照（指标求值输入）
```

## 离线与限额实战的机械隔离

`v3-budget.ts` 的 `parseBudgetEndpoint` 把 `http://` 与非默认端口判为 `secure:false`；`reserveCall` 在 `allowedEndpointHosts.length > 0 || maxCny !== null` 时**强制** secure，否则以 `endpoint-insecure` 在**发请求前**拒绝。

因此：

- 离线测试的台账只能配 caps（`games` / `calls` / `tokens`），**不能**配 `maxCny` 或端点白名单；
- 两份 `cost-policy*.json` 在结构上打不到 loopback 假端点；
- 配了 `maxCny` 但没给该模型 `pricing` 时，`reserveCall` 以 `pricing-missing` 拒绝——这是正确的 fail-closed，不是缺陷。

集成测试对这两条各有断言，不靠注释约定。

## 单价与复核

`cost-policy.flash.json` 的单价值来源为 <https://api-docs.deepseek.com/zh-cn/quick_start/pricing>，口径为**高峰、缓存未命中**：输入 2 元/百万 token、输出 8 元/百万 token；模型 `deepseek-flash`，端点 host `api.deepseek.com`，`maxCny = 10`。

两条纪律：

1. **正式发送前必须按同一页面重新复核**——写进夹具不等于仍然成立；
2. 该文件只服务将来的 live 限额实战，离线测试绝不加载。

## 已验证

以下每条都由生产校验器断言，不是人工目测（见集成测试的 21 个用例）：

| 阶段 | 断言要点 |
|---|---|
| 夹具 | 四不变量；单轮预估 30 场且 `precision=exact`；`planId` 内容寻址；同 `runId` 重跑失败 |
| 隔离 | `endpoint-insecure`（配了 `maxCny` 时 http loopback 发不出去）、`pricing-missing`、caps 真实生效、授权只紧不松 |
| author | 真子进程三轮 `route_compare → draft → final` 全程受理；`portfolio.r0.json` 被 `acceptV3PortfolioArtifact` 接受 |
| batch | 真引擎 6 场（3 对手 × 1 seed × 2 座）；逐局 `plan_trace.json` + `plan_boundary_snapshots.json` 齐备；`trainingDirs` 只含演化对手；`summary.gameVersion` 等于 `config.gameVersion`；同 seed 同座可复现 |
| metrics | `readV3MetricEvidence` 读到逐局记录，5 条指标 `measured` 且数值有限 |
| gate | `insufficient-pairs`（per=2 时 evolution 合并 n=2 < 8，**设计正确**）、`no-op`、`missing-public-refs`（下限硬夹 ≥2） |
| reflect | 真子进程三轮 `patch → patch → final`；`terminatedBy=final` 才落 `portfolio.r1.json`，被生产装载器接受且 `behaviorId` 与父代不同 |
| rewrite | 真子进程 General + Single 两层各一轮 `final`；两层 `plans/*.r1.json` + `portfolio.r1.json` 齐备且被接受 |

两处按"真实行为"处理的细节，容易被误当成缺陷：

- `--round 1` 的 reflect 必须喂 **E1** 证据目录：V3 核对 `summary.seedPool.poolId` 与 `perGame[].seedPool`，喂 E0 会被判"不是本轮证据池"。
- reflect 的 `final` 必须给出覆盖**全部** in-scope 规则的 `ruleVerdicts`（含 `general:opening:0` 与各 Single 层），覆盖不全会退化成 `turn_cap_draft`，只写 `plans/` 不写 `portfolio.r<N>.json`。

## 种群臂（`v3-me-*`）的离线验收

种群算子本身由 `evolution/v3-population-operators.ts`（crossover / metaInsight / metaInject）与 `evolution/v3-population-actors.ts`（mutate / authorGeneral / refreshSingles）提供；**"这次产出算不算通过"的判据独立成层**：`evolution/v3-population-acceptance.ts`（判定库）+ `evolution/v3-population-integration.test.ts`（验收）。

判定库只做判定、不产生产物，六条判据：

| 判据 | 函数 | 管什么 |
|---|---|---|
| 信息隔离 | `judgePopulationLeakage` | 送进模型的提示词里不得出现评级池（V）/ 封存池（H）的 id 与 raw seed、`plan_eval*` 旁档名、对手隐藏手牌与决策树引用 |
| 产物可用 | `judgeUsableV2` | `version=GamePlanV2` + 过生产 `validateGamePlan` + `intents` 非空（`intents: []` 只是换了版本号的 V1） |
| 候选互异 | `judgeCandidateDistinctness` | 按 `planId` 去重后仍须达到最小互异数，否则多候选退化为同一行为复制 |
| 父来源 | `judgeParentProvenance` | 子代必须声明父代、声明须命中本次指定父代、`planId` 不得等于父代（原样回吐不算变异） |
| 禁止注入 | `auditFreshOutputDirectory` | `plans/` 全与输入逐字节相同即判"输入复制冒充算子产出" |
| 样本纪律 | `judgePopulationSample` | 配对数 < 快筛下限 ⇒ 不出线；< 确认下限 ⇒ 只得快筛不得定序 |

判据全部跑在**真产物**上：夹具经 `buildV3SmokeInputs`（`deterministicSeed` 钉死可复现）构造，author/reflect 是真 CLI 子进程，种群算子经 `createV3PopulationOperators({ llm })` 注入的端口调用，提示词由传输层捕获后交给泄漏判据——不读设计文档、不用手写 JSON。

`V3PopArtifact` 句柄的形状由 `judgePopArtifactShape` 判定（四个必填字段 + `behaviorId` 为 64 位 sha256 十六进制 + `mechanism` 闭集），对齐调度方约定的 `{ dir, portfolio, behaviorId, mechanism, summary? }`。

## 种群臂的四类真实调度验收

`evolution/v3-population-dispatch.test.ts` 覆盖 crossover / ME1 / ME2 / Mutation 四类**调度面**，不注入 LLM 桩：

| 编号 | 调度 | 断言要点 |
|---|---|---|
| ① | `operators.crossover({generation, neRound, parents, trainingDirsByParent, outDir})` | `provenance.units` 逐单元归属被生产判据逐条核字节；子代实质内容与两父都不同；台账有真核销 |
| ② | `operators.metaInsight({generation, history, outDir})` | 侧档落盘；侧档内**没有**任何树键（ME1 只诊断） |
| ③ | `operators.metaInject({generation, insight, best, count, outDir})` | 产出原生 V2（无 `nodes`/`edges`）、`intents` 非空 |
| ④ | `actors.mutate({generation, neRound, parent, trainingDirs, outDir})` | 父代由真 `authorGeneral` 产出且 **General-only**；note 含 `summary` + `mutationSummary`（2–4 句）；`behaviorId` 与父代不同 |

四条口径容易写错，已在测试里钉住：

- **`generation` 决定证据池**：`runMutate` 把 `--round` 接成 `generation`（证据池 `E_g`），`neRound` 只是 NE 子代序号、透传但**不参与选池**。所以 E2 证据要写 `{ generation: 2, neRound: 1 }`（两者刻意不等）。
- **`mechanism` 是真实拓扑摘要，不是枚举**：单亲变异只改数值或 `fallback` 时拓扑不变、`mechanism` 与父代相同，那仍是**有效**变异。判"变异是否发生"必须看 `behaviorId`，不能看 `mechanism`，也不能按枚举值判产物形状。
- **TH 键名分两处**：author CLI 的命令信封用 `thoughtSummary`；reflect 的 note 文件用 `summary` + `mutationSummary`。两者都是 200–300 计量词口径（`measureWordsOf`：ASCII 词 + 中文字符数 ÷ 2.65）。
- **manifest 由 `--round` 命名**：`plan:reflect` 没有 `--tag` 旗标，代际文件是 `portfolio.r<round>.json`，不要按 `g<gen>m` 之类自造 tag 去读。

多轮夹具（需要 `E2` 时）：`buildV3SmokeInputs({ rounds: 2, caps: { games: 64, … } })`。块数 = `rounds + 3`，每代 `V_{r-1}` 与 `E_r` 逐字节相同；`rounds=2` 的预算门是 48 场，故 caps.games 必须 ≥48。

## 历史产物核查（只读）

`scripts/ops/v3-offline-artifact-audit.ts` 对**已落盘**的 run 目录做离线核查，不写该目录：

```bash
pnpm exec gnx scripts/ops/v3-offline-artifact-audit.ts --run <dir> [--run <dir>] [--json]
```

它读三类事实并逐项判定：transcript 的 `finishReason` 与 `usage` 聚合（缺字段/算术不一致直接判 FAIL）、生效预算（`authorTurns` 与逐角色 `modelBudgets`，含 `config`/`default` 来源）、臂类型与比较登记（`comparisonGroup` 必须有 `inputs/comparison.json`；`prereg.json` 的 `caps`/`attempts` 与配置对齐）。报告只含元数据，**不输出** `raw`/`feedback`/`reasoning` 里的模型正文或思维链。

`receipt-effective-budgets` 检查专门确认**新执行**的 `inputs/preflight.json` 写明了实际轮数与各角色 token 上限；早于本口径的历史 receipt 会在这里如实显示为缺口（不回溯改写历史文件）。
