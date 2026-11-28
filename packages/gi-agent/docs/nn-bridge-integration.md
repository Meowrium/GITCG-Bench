# 外部神经网络参照实现接入（NN Bridge）交接文档

> 日期：2026-08-25。状态：**已完成并实测通过**。
> 对应计划条目：`docs/records/archived/testing/2026-08-21-one-shot-gameplan-benchmark.md` §10 第 8 条（oracle 升级 / 外部神经网络参照实现）。
> 本文档面向其他对话/协作者，自包含地说明：接入了什么、资产在哪、怎么用、测过什么、有什么限制、别动什么。

---

## 1. 接入了什么

外部**闭源**神经网络 AI（clean_genius_AI 的冻结 PPO checkpoint，作者 cc 等；其 LICENSE 明确"这不是一个开源项目"）经仓库内 `aibridge - 副本/aibridge - 副本/` 桥接，接入为两种角色：

- **强参照实现对手**：`plan:batch` 的对手类型 `{"type":"nn"}`；
- **强 oracle**：`plan:eval --oracle nn`，对 trace 决策点做 NN 归因（blunder 判定）。

**论文引用口径（用户确认，保留此表述）**：该 AI 为第三方闭源模型，我们只对其公开 checkpoint 做黑盒推理，不参与、不复现其训练；实战水平**约在人类玩家可在顶分段取得净胜的水平**，作为本 benchmark 的"强外部参照实现"。

**模型形态**：PPO 自对弈 policy/value 网络，EDS 统一 checkpoint `带支付骰子策略(或许用作插件).pt`（policy_value_paydice），约 38.5M 参数（38,486,060），输入 2847 = 2490 状态 + 357 动作掩码；词表 357 动作 / 310 行动卡 / 109 角色。5 个 checkpoint 的 sha256 与桥接 manifest 逐一核验一致。权重**不入仓库、不分发**。决策形态为"冻结 PPO 策略 + 保守 preview 重排"（纯策略档；PUCT 搜索档未启用）。

**版本约束（关键）**：bridge 适配后的模型**只支持较旧游戏版本**——桥接钉死 game v6.3.0 / core 0.20.7（平台 gameVersion index 28；映射配置 `config/reviewed_mappings_v6.3.0.json`）。使用该对手/oracle 的对局必须以 v6.3.0 数据开局：`plan:batch` 在 `opponent.type==="nn"` 时强制 `getData("v6.3.0")`；其余对手类型可用批跑配置的 `gameVersion` 字段显式钉版本以兼容 NN 回算。牌表不得超出 v6.3.0 词表（超词表定义只能经含义相近的替身近似，结论外推需谨慎）。

## 2. 资产位置（均不在 git 内）

| 资产 | 路径 |
|---|---|
| 原始权重（5 个 .pt） | `D:\AI\GTCG\default\权重文件\*.pt` |
| 桥接工程 | `aibridge - 副本/aibridge - 副本/`（本仓库内，未跟踪） |
| 组装后的权重 zip | `aibridge - 副本/aibridge - 副本/weights/default.zip`（zip 内路径 `权重文件/...`）、`weights/clean_genius_AI-master.zip`（内装 `clean_genius_AI-master/algorithms/ppo/pynet_trans.py`，取自源码树 `D:\AI\GTCG\clean_genius_AI`；其 checkpoints/ 被 gitignore，权重只来自上面的 default 目录） |
| Python 环境 | `aibridge - 副本/aibridge - 副本/.venv`（CPython 3.13.9 Astral 建；torch 2.13.0+cpu + numpy + httpx + rich + schedulefree） |
| NN 服务源码 | `aibridge - 副本/aibridge - 副本/src/gi_ai_bridge/policy_service.py` |

注意事项：

- `D:\AI\GTCG\cc_AI\Windows_AGI`（AGI.exe）**已排除**：同一 AI 的 UE5 闭源 GUI 对战客户端，只能整局对战、无法作为可查询 policy/oracle 嵌入，不是接入路线。
- anaconda Python 3.9 太老不可用；必须用上述 .venv。
- `gitcg==0.20.7` Python 绑定（PyPI win_amd64 wheel 已确认可得）**仅未来 PUCT 搜索档需要**，当前纯策略链路不依赖，未安装。

## 3. 架构

```
plan:batch / plan:eval (TS, gi-agent)
   │  NnServiceClient（spawn 子进程，stdio JSON-lines，reqId 配对）
   ▼
policy_service.py（常驻服务：init/notify/decide/close/ping/shutdown）
   │  包装 ModelBridgePolicy（纯策略档，不依赖 cppo 本地模拟器）
   ▼
torch + checkpoint + pynet_trans.py + reviewed_mappings_v6.3.0.json
```

- **TS 侧**（`packages/gi-agent/src/runtime/nn-bridge/`）：
  - `nn-service-client.ts`：进程/协议客户端。`defaultNnServiceConfig()` 自动定位桥接工程与 venv 解释器，env 可覆盖：`NN_BRIDGE_ROOT`（桥接工程根）、`NN_POLICY_PYTHON`（解释器）。注意 repoRoot 从该文件位置数 **5 级** `..`，勿改。
  - `nn-player-io.ts`：`PlayerIO` 实现。notify 经 promise 链保序；rpc 校验响应合法性；**任何服务异常回退最小合法响应，绝不向引擎抛错**（铁律同 PlanPlayerIO）。判断"模型是否作答"用 `candidate_count>0 && !error`，不要用 `used_model_selection`（后者只在 chooseActive/switchHands 路径置位）。
  - 会话 = (gameId, observer)，每会话独立 `random.Random(seed)`（`policySeed=seed`）保证确定性。
- **plan:batch**：`src/runtime/plan-oneshot/cli/run-plan-batch.ts` + `batch-runner.ts` 支持 `opponent: {"type":"nn"}` 与 `gameVersion` 钉版字段；CLI 持客户端生命周期，每局 init/dispose 会话。
- **plan:eval**：`src/evaluation/plan-eval/eval-game.ts` 抽出 `loadAlignedGameInput`（ISMCTS 路径行为不变）；新增 `eval-game-nn.ts`——每局一个服务会话；`capturePendingRequest` 用 `new Game(state)` + 永不 resolve 的捕获 IO 从 state log 暂停点重放引擎循环，截取决策点的**真实 Action 候选列表**交 NN 排序。blunder = 非 top 且 scoreGap > tau（tau 默认 1.0 logprob 分差；`visitGap` 字段复用为分差）。产物独立写 `plan_eval.nn.json` / `plan_eval_summary.nn.json`，与 ISMCTS 口径并存、**不直接可比**。
- 导出：`src/runtime/plan-oneshot/index.ts` 导出 `NnServiceClient` / `NnPlayerIO`。

## 4. 用法

在 `packages/gi-agent` 下（仓库禁 bun，TS 脚本一律 `pnpm exec gnx` / `pnpm run`）：

```bash
# 批跑：plan vs NN 基线（自动强制 v6.3.0 数据）
pnpm run plan:batch -- <config.json>     # config 中 "opponent": {"type":"nn"}

# oracle 回算：NN 口径（tau 为 logprob 分差阈值，默认 1.0；默认开启胜率差分，
# 可用 --no-value-diff 关闭、--value-tau 0.1 调崩落阈值）
pnpm run plan:eval -- <runDir|gameDir> --oracle nn [--tau 1.0]

# ISMCTS 口径（不变）：dets=8/sims=64/500ms
pnpm run plan:eval -- <runDir|gameDir> [--oracle ismcts] [--tau 0.1]
```

探针/基本可用性检查脚本：

- `packages/gi-agent/scripts/nn-baseline-probe.ts`：NN vs BaselinePolicy 强度探针（如 `gnx scripts/nn-baseline-probe.ts 10 310000`）。
- `packages/gi-agent/scripts/nn-bridge-capture.ts`：抓真实 notification/rpc 样本到 `output/nn-bridge-smoke/capture.json`。
- Python 侧端到端协议基本可用性检查：`aibridge - 副本/aibridge - 副本/scripts/smoke_policy_service.py`；加载检查 `scripts/smoke_load_policy.py`。

## 5. 实测数字（2026-08-25，v6.3.0 数据 + 示例牌表，全 CPU）

- **强度 sanity**：NN vs BaselinePolicy 10 局 **10:0**（交替执舵，avgRounds≈4.4，模型作答 265/265，服务错误 0）——对本仓库启发式 baseline 呈横扫，符合"强参照实现"定位。
- **oracle 口径对照**（同一基本可用性检查 run、同 15 个决策点）：ISMCTS（dets=8/sims=64/500ms）blunder 1/15（6.7%），NN oracle blunder 9/15（60%）——弱 oracle 的 visit 分布噪声把大量真实失误压到阈值以下；NN 口径分辨率显著更高。示例计划本身极弱（6 条规则、fallback 33%），绝对值不代表一般水平。
- 回归：plan-oneshot 13 项测试全绿。

## 6. 已知限制

1. 词表边界卡按 DummyCard 编码，NN 略降质（服务侧 warning 可见）。已确认案例：312302 炽烈的炎之魔女（火圣遗物，`@gi-tcg/data` 中 since v3.3.0，v6.3.0 合法）——不在 checkpoint 的 310 行动卡词表内（clean_genius_AI 词表 assets 无此牌条目），属模型词表取舍而非数据缺失。
2. `rerollDice` 暂走桥接兜底（模型的重掷策略未在纯策略链路暴露）。
3. oracle 模式的 history 相关特征为近似（state log 无玩家视角增量，按观测下界 + 初始牌表先验）。
4. 单服务进程串行推理，~0.2–0.4s/决策（CPU），plan:batch 高并发时是吞吐瓶颈。
5. NN 与 ISMCTS 两种 blunder 口径并存但不直接可比；报告必须注明 oracle 类型与配置。

## 7. 胜率估计资产盘点与胜率差分评估（2026-08-27 新增）

> **状态注记（W4.4，2026-09）**：valueDiff / `isValueCrash` 这套**价值差值口径在归因线上已退役**——`action-attribution-spec.md` 明确 valueDelta「已不作为标准」，per-decision 价值读数改走 Φ。`plan:eval --oracle nn` 的旗标与产物**仍然保留**，因为 plan-oneshot 线的错手判定（`plan:reflect --eval-suffix nn`）还读 `plan_eval.nn.json`。本节描述的能力按「plan-oneshot 线的决策点估值」使用，**不要**当作通用的归因价值读数；删除旗标前需先处理该证据通道（代码侧同注见 `src/evaluation/plan-eval/cli/run-plan-eval.ts` 头注与 `eval-game-nn.ts`）。

**权重目录 `D:\AI\GTCG\default\权重文件\` 的 value 能力盘点**（torch.load 核验）：

| checkpoint | 规模 | value 能力 |
|---|---|---|
| `带支付骰子策略(或许用作插件).pt`（在用） | 154MB | **有 value 头**：`value_head.*` MLP，输出 `tanh` ∈ (-1,1)，决策方视角的局内胜率估计（winrate = (v+1)/2） |
| `基础模型(从这个开始).pt` | 141MB | 同上有 value 头（619 键 net） |
| `任意构筑对战(针对bp任务做的初步微调,性能一般).pt` | 141MB | 同上有 value 头（文件名自述 bp 任务微调性能一般） |
| `lineup胜率预测.pt` | 2MB | **赛前** lineup 级胜率预测（char_emb + 小 transformer），不是局内状态估值；可作计划 predictions 校准的赛前先验，未接入 |
| `构筑生成模型.pt` | 27MB | 牌组生成（bos/char/card emb + transformer），无胜率用途 |

**桥接侧 value 已透出**：`ModelBridgePolicy.rank_decisions` 每次推理同时返回 value（`model_policy.py` `_infer` → `(log_probs, numeric_value)`），`ranking.to_json()` 带 `model_value` 字段；`policy_service.py` 的 decide 响应直接携带，TS 侧 `NnDecideResult.ranking.model_value` 已透传。基本可用性检查实测（capture 样本）：`model_value = -0.678`（该局最终落败，方向正确）。

**胜率差分评估（valueDiff，已实现，`--oracle nn` 默认开启）**：

- 口径：每个 action 决策点记录 `valueBefore`（决策前估值，decide 免费带回）与 `valueAfter`（行动结算后估值——沿 state log 走到下一个 action 暂停点；轮到本方则本方会话估值，轮到对方则对方视角会话估值**取负**（PPO 自对弈 value 零和对称）；对局结束则终局值 ±1/0）。`valueDelta = valueAfter - valueBefore` 是本行动的直接胜率后果，归属干净（中间无新的自主动作）；`valueDelta < -valueTau`（默认 0.1 ≈ 5pp 胜率）记为 `isValueCrash` 崩落点。
- 与 blunder 互补：blunder 度量与 NN 策略的分歧（过程指标），valueDelta 度量行动的实际后果（结果指标）；perRule 聚合同时产出每条规则的 valueDeltaSum/valueCrashes，可直接喂反思管线（"哪条规则在掉胜率"）。
- 工程细节：对方视角查询用懒初始化的第二会话（`gameId:opp`，observer=对方）；探针式 decide 带 `record:false`（policy_service 新增），避免把模型所选重复计入会话行动历史；中间跨过非 action 暂停（掷骰 RNG）的点标记 `valueCrossedPhaseBoundary` 并排除出聚合（`valueBoundarySkipped` 计数）。
- 产物：`plan_eval.nn.json` 的 points 带 valueBefore/valueAfter/valueDelta/valueAfterKind/isValueCrash，metrics 带 valuePoints/meanValueDelta/valueCrashes/valueCrashRate/meanValueBefore；run 级汇总进 `plan_eval_summary.nn.json`。
- CLI：`--no-value-diff` 关闭；`--value-tau 0.1` 调崩落阈值。
- 实测（2026-08-27，.tmp/nn-bench-smoke 2 局 15 点）：meanValueDelta=-0.0255（≈每行动 -1.27pp 胜率），valueCrashes=6/15，boundarySkipped=0；示例计划两局皆负，valueBefore 单调下行至 -0.999、终局 -1.0——序列自洽。崩落与 blunder 强相关但不重合（game-0001 有 blunder+正 delta 与 crash+非 blunder 各若干），两个信号确实互补。
- 口径警示：valueAfter 的对方取负依赖 value 头零和对称近似；value 头与策略头同源（同一 checkpoint），valueDelta 与 blunder 不是独立证据；差分含行动的运气后果（如触发/反应的已结算随机性），单点解读需谨慎，聚合使用。

## 8. 纪律与约束（仍在生效）

- **测试/实验不要动当前正使用中的训练分析管线**：新开独立输出目录（如 `.tmp/` 或新 output 子目录），不重建在用的 core/data dist，不碰在用 Python 环境，不动 `output/` 里在用的 run 数据。
- 权重与桥接工程不入 git（aibridge 的 `.gitignore` 已含 `weights/`）；论文中保持"闭源第三方参照实现、黑盒推理、顶分段净胜水平"的表述。
- 仓库禁 bun；Node ^26.1.0；pnpm。
- 口径纪律：切换/混用 oracle 时，既有 ISMCTS 轮次保持 dets=8/sims=64/500ms 不变，NN 口径单独标注。

## 9. 后续方向（均未启动，等指示）

1. 用真实 round 计划（如雷鹤/红牛，需先确认牌表 v6.3 合法）跑 plan vs NN 正式批次 + NN oracle 回算（含胜率差分）；
2. PUCT 搜索档（装 `gitcg==0.20.7`，走桥接 local_simulator 路径）；
3. 多服务进程池消除并发瓶颈；
4. 把 NN 参照实现纳入 battle-benchmark 的 evolve 臂配置；
5. `lineup胜率预测.pt`（赛前 lineup 级胜率）接入计划 predictions 校准（赛前先验）。

## 10. 关键文件清单

| 文件 | 作用 |
|---|---|
| `aibridge - 副本/aibridge - 副本/src/gi_ai_bridge/policy_service.py` | stdio JSON-lines 常驻服务（decide 支持 `record:false` 探针查询） |
| `packages/gi-agent/src/runtime/nn-bridge/nn-service-client.ts` | TS 进程/协议客户端 |
| `packages/gi-agent/src/runtime/nn-bridge/nn-player-io.ts` | PlayerIO 实现（异常回退、绝不抛引擎） |
| `packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-batch.ts`、`batch-runner.ts` | `opponent: {"type":"nn"}` + `gameVersion` 钉版 |
| `packages/gi-agent/src/evaluation/plan-eval/eval-game-nn.ts`、`eval-game.ts`、`cli/run-plan-eval.ts` | `--oracle nn` 回算（blunder + 胜率差分），产物 `plan_eval.nn.json` |
| `packages/gi-agent/scripts/nn-baseline-probe.ts`、`nn-bridge-capture.ts` | 强度探针 / 协议样本抓取 |
| `aibridge - 副本/aibridge - 副本/scripts/smoke_policy_service.py`、`smoke_load_policy.py`、`smoke_value_head.py` | Python 侧基本可用性检查 |
