# gi-agent/scripts

一次性辅助脚本索引。生产 CLI 入口请使用 `package.json` 的 `pnpm run <script>`，本目录仅放：

- 代码/数据生成器
- 一次性数据分析
- self-play 配置生成
- 运维/部署脚本（在 `ops/`）

## 代码与数据生成（Generators）

| 脚本 | 用途 |
|------|------|
| `generate-card-hints.ts` | 由 `@gi-tcg/data` 卡牌定义生成 `src/runtime/policy/card-effect-hints.generated.ts` |
| `generate-skill-damage-table.ts` | 生成技能伤害表 |
| `generate_gameplan.ts` | 由 deck code 生成 gameplan JSON（被 `ops/regenerate_plans.py` 与 `ops/gen_all_plans.sh` 调用） |
| `validate_gameplan.ts` | 校验 gameplan JSON |
| `extract_deck_profile.ts` | 由 deck code 抽取 profile |
| `decode-decks3.ts` | 解码 deck code 调试工具 |

## 一次性分析（Analysis）

| 脚本 | 用途 |
|------|------|
| `analyze_mcts_rho.py` | MCTS 收敛 ρ 分析 |
| `cgt_reversibility.py` | 组合博弈论可逆性分析 |
| `count-behaviors.py` | 行为计数器（B1/B4/B7） |
| `parse_replay.py` | replay 解析 |
| `per-deck-diagnostics.py` | 单卡组诊断 |
| `merge-v7-shards.py` | v7 数据 shard 合并 |
| `v8-analysis.py` | v8 数据分析 |
| `salvage-reflect-transcript.ts` | harness 反思"轮次耗尽无合法 draft"时从 transcript 打捞修订计划：修复尾部 brace 失衡 → 按 finalizeMerged 同管线执行到结束（谱系接管/auto-repair/planId）→ 校验写入文件（用法见文件头） |
| `selector-backtest.ts` | P1-2 best-of-K 选择器的**块外回测**（只读 `output/decision-discipline-variance-20260917/battles` 的 76 批既有产物，不跑新对局）：block-a 出选择 / block-b 评估选择增益 + 跨 seedBase 稳定性 + 与 `analyze.py` / `NDNE-RECOUNT.md` 逐格对账 → `SELECTOR-BACKTEST.md` / `.json`（用法见文件头） |
| `analysis/late-play/feasibility.ts` | late-play（回合末零收益打出）P0 的**小规模可行性读数器**（只读既有 run 目录，不跑对局）：事件牌 `triggerDerived` 对「本回合触发窗口」的派生覆盖率、W(k) 变异流可用性与快照差分降级口径、锚点依赖集匹配（B 类第一合取项）、支援区满（C 类第一合取项）→ `output/plan-oneshot/late-play-feasibility-*/` 的 `late-play-report.json` + `late-play-tables.md`（用法见文件头） |
| `analysis/late-play/site-split.ts` | late-play **P1-b 决策位置拆分**（只读既有 20 局产物，不跑对局）：以 V3 报告 `points[]` 为基础、回扫同批 trace 补决策位置（规则匹配 / fallback / spend 接管），产出「位置 × 卡类」交叉表（B₁ / C₁ / W_em 可判面内 W_em=0 率 / `eventCardPlayNoEffect`）+ 逐规则 Top 10 + spend-planner 开关核实 + 自检对账 → `output/plan-oneshot/late-play-channel-20261020/P1B-SITE-SPLIT.md` + `site-split.json`（用法见文件头） |
| `analysis/late-play/verify-em-channel.ts` | late-play EM 通道（`game_state_log.json` 的 `x` / `xs`）的**第二方法对账**（只读既有产物，不跑对局）：自写 `$` 解引用直扫原始 JSON 的 `xs.store` / `log[k].x`，按书面归属口径逐点重算 ΣW_em 与逐 case 计数，与 V3 报告逐项比对；exit 0 = 全一致 → `verify-em-channel.md`（用法见文件头） |

## Self-play 配置生成

| 脚本 | 用途 |
|------|------|
| `gen_diverse_selfplay.py` | 多卡组 self-play 矩阵生成（被仓库根 `scripts/local-train.sh` 调用） |
| `gen_selfplay_wrapper.py` | self-play wrapper 配置生成（同上） |
| `mirror_selfplay_config.py` | 镜像 self-play 配置生成 |

## 外部 NN 参照实现（nn-bridge）

| 脚本 | 用途 |
|------|------|
| `nn-bridge-capture.ts` | 抓取引擎首个 action 决策点的玩家视角 notification + rpc 样本（供 aibridge policy_service 基本可用性检查） |
| `nn-baseline-probe.ts` | NN vs BaselinePolicy 强度探针（v6.3.0，交替执舵侧；`pnpm exec gnx scripts/nn-baseline-probe.ts [games] [seedBase]`） |

两者依赖仓库根 `aibridge - 副本/aibridge - 副本/` 的 `.venv` 与 `weights/`（闭源 clean_genius_AI checkpoint，不在仓库内分发；环境变量 `NN_BRIDGE_ROOT`/`NN_POLICY_PYTHON` 可覆盖路径）。

## 决策树轨线/候选评分作图（analysis/nn-valuediff/）

GLM-5.3-Flash 与 qwen3.8-flash 决策树对局轨线的导出与作图工具组（2026-08-30 起）。**运行方式**：仓库根目录 + 绘图专用 venv：

```bash
.tmp/plot-venv/Scripts/python.exe packages/gi-agent/scripts/analysis/nn-valuediff/<script>.py
```

| 脚本 | 用途 |
|------|------|
| `analysis/nn-valuediff/export-trajectories.py` | 扫描各代对局目录的 `plan_eval.nn[.side1].json`，导出逐决策点 `trajectories.csv`（schema：group, game, model, arm, deck, round, actionIdx, seq, winrateBefore, valueDelta, isValueCrash, crossedBoundary；winrate=(value+1)/2） |
| `analysis/nn-valuediff/plot-glm-vs-qwen.py` | 聚合视角 4 图：三组对局×双侧逐局胜率网格、末代 valueDelta 按行动序数、两模型各六代 valueDelta、末代按回合聚合 |
| `analysis/nn-valuediff/plot-per-game-trajectories.py` | 逐局原始轨线（无均值）：三组对局每局双侧 winrate 面板；两模型各 10 局的六代 valueDelta 叠加面板（同种子跨代对比） |
| `analysis/nn-valuediff/plot-candidate-scores.py` | 逐局候选视角 ×6：每局"行动序数→合法操作数"阶梯线；每局"行动序数→NN 全候选评分"散点 + 计划所选动作评分连线（需评估时带 `--dump-candidates`） |
| `analysis/nn-valuediff/plot-trajectories.py` / `plot-valuediff.py` / `plot-by-round-actionidx.py` | round22 基准批次的历史参考脚本副本（面向 1280 局，样本门槛 MIN_N=30 不适用于 10 局场景） |
| `analysis/nn-valuediff/export-trajectories-round26.py` | round26-glmpatch（GLM patch 链 5 轮 + agentic-r0 参照实现 + 重写式 r1 对照）的 trajectories.csv 导出，同 schema，7 组 |
| `analysis/nn-valuediff/plot-round26-glmpatch.py` | round26 聚合 4 图：各代 plan 侧 valueDelta 按行动序数（r0/重写式对照/p1–p5）、r0/重写式r1/p5 三组对局×双侧逐局胜率网格、迭代动力学（blunder 双侧+比分胜率/规则保留率按轮）、末代 p5 按回合聚合 |
| `analysis/nn-valuediff/plot-candidate-scores-round26.py` | round26 逐局候选视角 ×3 组（agentic-r0 / rewriter1 / glmpatch-p5）：每组合法操作数阶梯线 + NN 全候选评分散点/实际选择彩色连线各 1 张（所选动作已由彩色圆点+连线高亮，无红圈；需对三组先以 `--dump-candidates` 重评估） |
| `analysis/nn-valuediff/export-trajectories-selfevo.py` | roundS1~S8 oracle-free 自进化系列的 trajectories.csv 导出：扫 roundS1-8 全部度量/heldout 目录的 `game-*/plan_eval.nn.json`（仅 side0 计划侧），同 schema 外加两列 `gen`（0-8）与 `opponent`（hongniu/moyou/shenxiao），arm ∈ b/a/static |
| `analysis/nn-valuediff/plot-selfevo-generations.py` | roundS 系轨线 3 图：双血脉（③b/③a）各代 valueDelta 按行动序数（滚动均值 w=5，共享 r0 参照实现两面板同画）、逐局 winrateBefore 轨线网格（每血脉 9 代×前 6 局）；需先跑 export-trajectories-selfevo.py |
| `analysis/nn-valuediff/plot-selfevo-summary.py` | roundS 系代际汇总 5 图：主梯 NN 环路外指标（blunder/valueDelta，含 r0 静置对照线）、胜率（主梯+held-out 双面板）、held-out blunderRate（双面板）、决策树规模（规则数/条件数）、每代反思 verdict 数（收敛信号）；数值为内联快照（T 系 NN-in-loop 仅 4 代跨批点，已在 9 代轴上去掉，参照说明见各代报告），代际重跑后需同步更新 |

产物输出到 `output/plan-oneshot/glm-vs-qwen/nn-valuediff/`（CSV + PNG 同目录）；round26 的产物在 `output/plan-oneshot/round26-glmpatch/nn-valuediff/`；roundS1~S8 自进化系列的产物在 `output/plan-oneshot/roundS8-selfevo/nn-valuediff/`（roundS3 目录下的同名产物为前 4 代的历史快照）。

**前置数据**：对局目录需有双侧 NN 评估产物 `plan_eval.nn.json` / `plan_eval.nn.side1.json`（`plan:eval` 生成）；候选评分散点图还需以 `--dump-candidates` 重评估（评估器每个决策点恒记录 `candidateCount`，该旗标额外导出 `candidates[]`：全部候选摘要 + NN 评分）。

**合法操作数口径**：`candidateCount` 与散点图**只统计引擎 `validity == VALID` 的可执行操作**——引擎 rpc 请求中的非法候选（`DISABLED` / `NO_TARGET` / `CONDITION_NOT_MET` / `NO_DICE` / `NO_ENERGY`）不计入计数、不画散点（2026-08-30 起评估器按此口径写入文件，`candidates[]` 保持引擎全量并用 `validity` 字段标注，旧数据无该字段时绘图脚本按全合法向后兼容）。

**已知口径/坑**：①NN 候选评分是 logprob 尺度，0=最优，实测约 [−17.5, 0]，约 1/3 候选词表外无评分（图中 ▽ 行）；②每个 (模型, 行动序数) 格子的样本量 ≤ 局数（10 局），逐序号聚合门槛不能沿用 round22 的 30；③GLM 各代目录命名 r0 无后缀（`hongniu.agenticfix-vs-g53fctrl`）、qwen 各代一律带 `.rN`——`export-trajectories.py` 已按此适配，新增对局目录时注意；④图内中文依赖 Microsoft YaHei（脚本已设 fallback）。

### 决策树长度计数

代际实验中比较各代决策树规模时，统一用两个计数（来源为各代计划文件本身，脚本内联快照见 `plot-selfevo-summary.py`）：

- **规则数** = global 规则数 + 全部 phase 规则数合计；
- **条件数** = 全部规则的 `when` 子句条数合计（每条 when 数组元素计 1）。

roundS1~S8（oracle-free 自进化，共 9 代）实测规模，配图为 `output/plan-oneshot/roundS8-selfevo/nn-valuediff/gen-tree-size.png`：

| 血脉 | r0 | gen1 | gen2 | gen3 | gen4 | gen5 | gen6 | gen7 | gen8 |
|---|---|---|---|---|---|---|---|---|---|
| ③b 主线：规则 / 条件 | 43 / 138 | 46 / 163 | 49 / 206 | 49 / 206 | 47 / 199 | 47 / 199 | 48 / 204 | 43 / 175 | 41 / 159 |
| ③a 亚臂：规则 / 条件 | 43 / 138 | 45 / 160 | 43 / 151 | 42 / 148 | 41 / 149 | 38 / 132 | 39 / 139 | 40 / 141 | 39 / 135 |
| T 系参照（NN-in-loop，仅 4 代）：规则 / 条件 | 43 / 138 | 39 / 131 | 45 / 162 | 41 / 146 | — | — | — | — | — |

读法：③b（合并证据）前 4 代膨胀（条件数峰值 206）、r7/r8 反转为修剪（48→41 规则、204→159 条件，verdict 以 remove 为主），规模向 ③a 的参数效率区间收敛且 blunder 同创最优——**后期收益来自修剪而非新增**；③a（仅镜像证据）全程收敛在 38~42 规则。九代下来强度（环路外 blunder/胜率）与规模始终无线性关系，膨胀主要体现在条件数（规则变"胖"）而非规则数。

> engine-only 臂自有指标（fallbackRate / coverage / perRuleThenMiss / declareEnds / 零匹配）目前**无跨代聚合脚本与作图**，口径与产物 schema 见 [../docs/oracle-free-harness-metrics.md](../docs/oracle-free-harness-metrics.md)（§11 已知限制清单）。

## 运维（ops/）

| 脚本 | 用途 |
|------|------|
| `ops/anal.ps1` | LLM 环境变量 + spl:compile 触发器（PowerShell） |
| `ops/train.ps1` | 一键训练入口（PowerShell，调用 `scripts/run-multi-iteration-training.ps1`） |
| `ops/cloud.sh` | 云部署辅助 |
| `ops/gen_all_plans.sh` | 批量调用 `generate_gameplan.ts` |
| `ops/author-portfolio-singles.ts` | 两层 portfolio 的 Single 层批量起草 wrapper（G2：逐对手调 `plan:author --opponent-deck` 串行生成 `plans/single.<label>.r<N>.json`，可再调一次 `--opponent-set` 生成 General；JSON config 传路径，不硬编码） |
| `ops/portfolio-generation.ts` | 两层 portfolio 代际循环 orchestrator（G9，Phase 5）：`pnpm exec gnx scripts/ops/portfolio-generation.ts <config.json> [--dry-run]`——只编排 CLI（author → batch 证据 → reflect → batch 度量/held-out → [ablate]），每代产出 `plans/general.r<N>.json` + `plans/single.<label>.r<N>.json` 并更新 `portfolio.json`；config 形状与 seed 约定见文件头，示例 `examples/plans/roundP1-portfolio/portfolio-generation.example.json` |
| `ops/regenerate_plans.py` | 与 `gen_all_plans.sh` 等价的 Python 版 |
| `ops/render-game-log.ts` | 把 self-play sqlite 渲染为人类可读 Markdown 对局日志（V31 D8b，详见 §F6.D8c） |
| `ops/organize-run.ts` | organizer 三任务编排（WP4 件 2）：`pnpm exec gnx scripts/ops/organize-run.ts --evidence <evidencePack目录> --out <报告目录> [--tasks mentions,practice,misalign] [--model deepseek-v4-flash-vision-exp]`——对 `plan:organize-export` 产出的证据包跑 mentions/practice/misalign 三次 LLM 调用（可并行），凭据走注入式双 env `ORGANIZER_API_KEY/ORGANIZER_BASE_URL/ORGANIZER_MODEL`（不读 OPENAI_*）；每任务失败重试 2 次后隔离；坏条目条目级剔除进 invalidEntries；产出 report.json（过 `ops/organizer-report.schema.json`）+ report.md（引用可点路径）。隔离红线：只写 --out，不写 --evidence |
| `ops/organizer-report.schema.json` | organizer 报告 JSON Schema（WP4 件 3，条目 schema 按 B案 §5：id/dimension/conclusion/citations/mechanicalAnchor/confidence/notes；`x-evidenceFileWhitelist` = 引用文件白名单单一事实来源） |
| `ops/organize-report.ts` | organize-run 的纯函数层（条目校验/白名单通配/report.md 渲染），colocated 单测 `organize-report.test.ts` |
| `ops/model-tournament.ts` / `ops/tournament-config.ts` / `ops/tournament-schedule.ts` / `ops/tournament-scheduler.ts` / `ops/tournament-evidence.ts` / `ops/tournament-archive.ts` / `ops/results-connectivity.ts` | 锦标赛编排（WP1，impl-spec-1，八子命令）：tournament.json 契约（可选 `traceSignatures: "full"\|"lean"`，默认 lean——battle 批注入 `plan:batch` traceSignatures，单局产物 ~1.87MB→≤0.45MB；lean trace 的局面摘要以同局 `game_state_log.json` 为反查底座，state log 抽样删除的局在 reflect/organizer 中降级"(无 state)"；可选 `schedule: { crossGeneration?: "none"\|"vs-previous", chainGap?: number≥1, selfCross?: boolean }`——默认 = 现行赛程〔同代跨模型全矩阵 + 同模型相邻代链批〕，`vs-previous` 追加跨模型跨代 X@r vs Y@s（X≠Y，s<r）全格对批，`chainGap=k>1` 追加同模型隔代链 X@r vs X@(r-k)（k=2..k）全格对批，`selfCross: true` 追加**同模型同代跨卡组**批 X@r 持 di vs X@r 持 dj（di≠dj，D(D-1) 格/代、含 r0——单模型锦标赛的交叉卡组矩阵；di=dj 镜像格不排；`models` 因此放宽到 ≥1，但单模型不给 selfCross 即 fail-fast，避免静默空 r0）；赛程枚举纯逻辑在 `tournament-schedule.ts`，colocated 单测；`models[].reflectMaxTokens` 可选 = reflect(evolve) 专用 `--max-tokens`（默认回退 `maxTokens`）——多对手组 own-generations 证据顶满上下文时用它压 completion 预留；`evidenceMaxGroups` 可选 = 每次 reflect 携带的证据组上限（按 di 轮换，0/默认=全量）——多对手组证据行按设计全量保留不抽样，组数直接决定 prompt 体量；`analyze` 对空 results 视图（单模型 selfCross 下 by-model 恒空）打印跳过告警而不连坐其余视角）；`pipeline [--round <N>]`「生成即赛」（2026-09-05 追加，§4.7）：LLM producer（r0=author / r≥1=evolve）与 battle 调度器并发，manifest 组装内联到每 (model, env, di) 的 D+1 个调用全结束即触发，调度器（`tournament-scheduler.ts`，纯逻辑 + 注入式核心，colocated 单测）持续把依赖已就绪的批跑掉、producer 结束后 drain 并对仍 not-ready 的批记「依赖未就绪」失败（不写 done 位图，重跑补缺不受阻）；r≥1 前置校验上一代 battle 全 done；LLM 逐模型分桶（`models[].concurrency` 可选，正整数钳 1-8，默认回退全局 `llmConcurrency` 默认 3——每模型独立有界池、各桶并行 drain，慢供应商不队头阻塞其余模型；网络型）与 battle 进程（CPU 型，默认 4）互补无需联动节流；evidence 组装原样复制走 symlink→hardlink→copyFile 三级 fallback（视角翻转拷贝恒真拷贝）；analyze 逐 results 先跑连通性预检（`results-connectivity.ts` 纯函数，colocated 单测）：打印连通分量数，>1 时 WARNING 列出断连分量（全代累积池 + 逐 rating period 当期图），只告警不阻断；`archive --through <N> [--include-chain] [--dry-run]` 冷代次压缩归档：r≤N 的 pair 级 game-\* 明细打包 `archive/round-<r>/<pair>.tar.gz` 并删原目录（批级 JSON 恒保留、state 位图不变；链批默认保留；上游 evolve 未 done 的代跳过；tar -tzf 条目校验一致后才删，校验不过 fail-fast；恢复 = `tar -xzf <tarball> -C battles/<pair>`；evidence 为 symlink 时指向候选 pair 的整 pair 跳过） |
| `ops/seed-pools.ts` | 种子池审计与 H 一次性记录维护：`audit` 校验 `seed-pools/1`（显式 raw/derived 清单、跨池 raw/派生碰撞、E_r = V_{r-1} 轮换、访问矩阵），`derive` 生成派生清单，`final-analysis` 追加 H 访问/消费记录，`rerun` 计算同一冻结 plan 在 E_r 与 V_r 上的独立 seed-cluster 重跑报告；`--dry-run` 零写盘。`tournament.json` 的可选 `seedPoolsFile` 启用后，`model-tournament` 每代从 V_r 显式清单给对局分配 raw seed、写 `seedPool` 标签，reflect 按 E_r 核对证据。口径见 `docs/contracts/seed-pools.md` |
| `ops/anchor-experiment.ts` | WP5 锚点复验编排（impl-spec-5）：双臂起草 + 三对抗矩阵批跑（batchConfig 注入 `traceSignatures: "lean"`）+ 读数交叉校验 |
| `ops/v4-turn-solver-pairing.ts` | 阶段四的同树开/关求解器配对脚本（零模型、零联网）：计划字节与三个参照对手逐个比对 sha256，两臂行为身份必须不同；配对单元 =（对手, 开发种子）两座次各一局，两臂先后顺序按配对序号交替，另有暖机配对不并入读数；逐局从 `plan_trace.json` 读求解器接管归因，区间以种子为重采样单位。默认 `--dry-run` 只核对不跑局，`--execute` 需 `--approve <预注册哈希前 16 位>`，另有 `--report` 与 `--control`（已披露案例的离线对照）。方案与费用上限见 `docs/records/proposed/testing/2026-12-10-v4-stage4-offline-turn-solver-pairing-and-four-arm-plan.md` |

## 可视化查看器（plan-tree-viewer/）

把 `output/` 下**所有**决策树产物渲染成可读 HTML。自动发现**四种**产物布局（判定顺序 = 命名布局探针 → `datasets.config.json` 的 `exclude` → 嵌套实验根 → **内容探针**；实现唯一来源 = `build-manifest.mjs` 的 `resolveDiscovery()`，见 `plan-tree-viewer/README.md` §2）：锦标赛组合树 `portfolios/<模型>/<版本>/<单元>/plans/*.r<N>.json`；规范树源 `plans/**`（按内容判别树/旁档、目录全路径作卡组单元、`plan.version` 给出**形态 V1/V2**）；`plan:batch` run 归档 `battles/**/plan.side*.json`（手臂当代际轴，按 planId 去重）；**裸树形态**（2026-10-13 起，**内容探针**）——树散在 `control/run<N>/`、`loop/<模型>/gen<N>/` 这类目录里、**全树没有 `plans/`**，只要 ≤4 层内有合法 `GamePlanV1` 就认作 plans 布局（根锚 = 数据集目录本身，`unit` 取相对路径，如 `loop/glm-5.3`）。**模型轴 = 本代产出模型**（2026-10-13 第二修）：`<out>.harness.json` 的 `model` 优先、回落 `plan.author`（后者是 **r0 起草者**，`plan:reflect` 从不改写 ⇒ 「一条参照计划被多模型各自反思」的实验里表达不了本代产出者）；两者不同时树头出「起草 X」徽章，落档规范见 `plan-tree-viewer/README.md` §2.4/§6.5。**代际轴**认文件名 `.r<N>`，文件名没说时认 `gen<N>/` 目录名（该目录段不再算单元层次——否则三代各成一个单元、相邻代 diff 与「代」下拉全丢）。「有意不索引」的目录写进 `plan-tree-viewer/datasets.config.json` 的 `exclude[]`（`id` 支持 glob、`why` 必填、**只作用于内容探针候选**，不误伤命名布局的既有数据集）；内容探针的匹配结果由 `expectContentProbe[]` 做**正面台账**——多一个/少一个都会让 smoke 红（README §2.4 / §6 是现场与接入规范）。选 `plans` 时 `battles/` 仍被读，但只用来挂**实战证据**（战绩/覆盖率/兜底率 + `perRuleHits` 逐规则匹配数贴回每张规则卡）。另按 `planId` 连接三条**新管线读数**：锚点断言旁档 `<planFile>.anchor-assertions.json`（P5/P7/P9/P3/P10 增量键，含 killMath/comboLines 机检、三腿状态、判据快照、受控 prereq、锚点↔树联动）与 protocol v3 家族的 `arena/gate/select-report.json` + plan-iterate `summary.json`（BT 评级、配对胜率闸裁决、best-of-K 排名）。第四条是**脚本台账**（2026-10-01 追加，方案 B P1/P2）：把 `intents[].script` 的静态步与 `plan_trace.json` 的条目级 `script` 事件账（`advance`/`step_miss`/`checkpoint_fail`/`abort`/`exhausted`/`restart`）合成逐树读数——**让位总量% = (step_miss + cpf-frozen) / events**、**推进量% = (advance + restart) / events**、`step_miss%`，口径与 `option-seq-skeleton.ts` 的报告侧逐字一致（契约 `plan-tree-viewer/script-ledger.contract.md` §3，含回归锚点）。

两种 schema 都覆盖：**GamePlanV1**（阶段闸 + 全局链）与 **GamePlanV2**（`intents[]` 意图网 + 全局链：入口仲裁带 / 意图图 SVG / 逐意图卡 / 与 `plan:mesh-stats` §6.2 同口径的机械可达性诊断 / 意图网级代际差异）；V2 的**脚本步**（`intents[].script`，方案 B P1/P2）在意图卡里逐序列出（步序 · `step.id` · checkpoint chips（骰费可用性闸 `dice.*` 单列配色）· `then` · 两个策略 · 步级匹配徽章 `intent:<id>:script:<k>`），意图网节点与树头另有脚本徽章（步数 / **循环复位 `restart`** / 骰闸步数 / **pinned 技能步数 = re-pinning 信号** / 让位总量% / 推进量%）。另有 `pattern-stats.ts` 的冗余模式统计（跨 scope 复制 / 克隆家族 / id 冗余 / 零信息骰子闸 / mulligan 空键 / reason 体量）与代际 delta、**从 r1 起自动标记相邻代决策树变动**（新增 / 改写 / 删除 / 仅理由 / 仅 priority，含条件集合差与代际时间线），以及三口径**并排对比**（V1↔V2 形态 / 同代兄弟单元 / 同代另一模型，右窗格顶部给「左 → 右」差异面板）。树体分区：`① 预测 / ①b 实战证据 / ①c 锚点断言 / ①d 测量读数 / ② 开局与选牌 / ③ 意图网 / ③a 脚本台账 / ③b 阶段闸 / ④ 全局规则链 / ④b 旗标链 / ⑤ 冗余模式 / ⑥ 兜底 / ⑦ 组合链`（`③a` = 口径图例 + 事件/策略词表 + 12 项树级读数 + 逐意图表 + 逐步匹配表 + 静态告警；**无脚本面的树整节不渲染**）。渲染用 `packages/ui_assets/icon`（兜底 `packages/card_images`）的卡面缩略图与 `packages/web-ui-core/src/svg` 的元素骰/动作矢量图。前端零依赖 Node/浏览器 ESM 脚本（不经 `gnx`）；统计判据与脚本台账判据分别经下面两个 TS 桥接脚本调用：

| 脚本 | 用途 |
|------|------|
| `plan-tree-viewer/build-manifest.mjs` | 扫描决策树产物 → `output/_viewer/{manifest.json,evidence.json,pattern-stats.json,script-ledger.json,names.json,share-id.json,assets/}`，并把查看器三个静态文件**复制**过去（⚠️ 改 `viewer.js`/`viewer.css`/`index.html` 后必须重建一次索引，浏览器读的是副本）。`--root <dir>` 换扫描根，`--only a,b` 限定数据集，`--no-stats` 跳过统计，`--no-ledger` 跳过脚本台账，`--no-assets` / `--assets <icon dir>` 控制图标同步（只搬这轮索引用到的 defId，mtime+size 未变则跳过）。数据集自动发现覆盖**四种**布局（`portfolios` / `plans` / `battles`|`batches` / 内容探针的**裸树形态**；含编排器嵌套一层 `<ds>/<子实验>/plans`），并把发现面自述写进 `manifest.discovery`（`indexed` / `contentProbe` / `expected` / `unexpected` / `missing` / `excluded` / `unindexed`），台账外的内容探针匹配会在日志里打 `⚠` 提示裁定；内部 spawn `gnx` 依次跑 `pattern-stats-export.ts` 与 `script-ledger-export.ts`，把 compact 统计 / compact 台账分别合并进 manifest 的每棵树（`manifest.stats` / `manifest.scriptLedger`）。另在树摘要里落 `counts.scriptSteps` / `counts.scriptIntents`（0 = 确定无脚本面）作为桥接的廉价门控。通常不必手跑：`serve.mjs` 会自动保鲜 |
| `plan-tree-viewer/pattern-stats-export.ts` | **判据唯一来源的桥接**（`pnpm exec gnx` 跑）：读 manifest 树清单 → 逐棵树调 `src/runtime/plan-oneshot/pattern-stats.ts` 的 `collectPlanPatternStats()` → 写 `pattern-stats.json`（逐树全量 + compact + 增量记账）。`--prev <上一次产物>` 时 relPath+mtime+size 未变的树直接复用（实测改一棵树 `重算 1 / 复用 131`）。.mjs 侧不得重写判据 |
| `plan-tree-viewer/script-ledger-export.ts` | **脚本台账桥接**（2026-10-01 追加，`pnpm exec gnx` 跑；契约 `plan-tree-viewer/script-ledger.contract.md`）：读 manifest 树清单，**只对 `counts.scriptSteps > 0` 的树**读 `plan_trace*.json`（全库 13k+ 份 trace 里只读脚本面的 ~112 份），用 `mesh-stats.ts` 的 `collectMeshStatics`/`aggregateMeshTraces` 出逐意图/逐步读数，落 `script-ledger.json`（`PlanTreeScriptLedgerV1`）。策略拆分（frozen/skip）与静态步分类（骰闸 / `skill_type` vs pinned / 恒真 checkpoint / restart 无 `horizon.max`）是本桥接的局部增量。`--prev` 增量：plan 的 `mtimeMs`+`size` **且** trace 集合指纹（`traceSig`）都未变才复用（重跑批 plan 不变、trace 变 ⇒ 正确重算）。判据指纹 = 7 个源文件 sha256 前 12 位，与 `serve.mjs` 的 mtime 判据清单逐字一致 |
| `plan-tree-viewer/serve.mjs` | 零依赖静态服务（根 = `output/`，`_viewer/` 暴露在 `/`），`--port` / `--no-open` / `--no-auto-index`。**索引 + 统计 + 脚本台账自动保鲜**：启动时 + 每次请求 manifest.json 时按 mtime/数据集集合/**索引未见过的顶层目录**/统计与台账产物存在性/判据源文件新旧判定过期并重建（全库 1300+ 棵树全量约 3 分钟；统计与台账增量各 ~2s），另有页面端 15s 轮询提示——跑完新一代刷新页面即可，无需手动重建。「索引未见过的顶层目录」这条是 2026-10-13 补的**静默盲区闸**（只靠 mtime 抓不到新形态产物：旧索引连它存在都不知道）；命名布局判据与 `build-manifest` 各自实现（serve 只跑异步 I/O，避免慢盘上同步遍历卡住页面），一致性由 `smoke.mjs` 逐目录交叉核对 |
| `plan-tree-viewer/smoke.mjs` | 501 项纯函数 + manifest/统计一致性自检：规则链代际匹配（四级改写识别）与改写明细、布局发现与手臂名解析（discoverDatasets/battlePairs/parseArm）、**plans 布局文件名解析与形态对（parsePlanName/isPlanDoc/formBaseOf/buildFormPairs）、嵌套 run 目录递归（battleRunDirs）**、**数据集发现的完整性不变量（2026-10-13：内容探针匹配集合 ↔ `datasets.config.json` 正面台账逐字一致、exclude 的 glob 不误伤命名布局数据集且必须写 `why`、三态覆盖全部顶层目录、裸树形态 ⇒ plans、`plan_trace`/`plan.side*` 不被当树、**命名探针两处实现（build-manifest ↔ serve）逐目录一致**、serve 的发现面与 `manifest.discovery` 逐 id 一致）**、**身份轴不变量（2026-10-13 第二修：`readHarnessModel` 读旁档 / r0 无旁档回落 `plan.author` / 模型轴 5 个模型各 12 棵 / 本代产出者与起草者两个身份都不丢 / `gen<N>` 折进代际且同单元覆盖 r1/r2/r3 / 相邻代 diff 算得出 / `modelSplitKeys` 全库为空 / `authorModel === model` 对既有数据集零波及）**、**意图网解析/诊断/差异（meshOf/diffMeshes/shadowedEdgesOf/layoutMesh/ruleHitKey）**、anyOf 析取组身份与旗标链死链判定、**全语料渲染契约（规则必有合法 action_case / opening 条目必无 then）**、`prevGenOf`/`diffPlans`（全局链 + 阶段闸 + 开局 + 意图网）、静态遮蔽判定、层内排序、分享码解码、每棵树 relPath 与摘要核对、**全部非首代树的 changeSummary 与现算逐一对照**、统计产物 schema、判据指纹、manifest 合并、徽章阈值 / delta / 聚合、与 `plan:pattern-stats` 报告按 planId 交叉验证、**牌组身份属于树不属于单元（每棵树的 `ownCharacters` 逐棵对账自己的 `deckCode`；多牌组单元不留单元级标签）**、**字段覆盖率（全语料 0 个未识别 `when` 字段）**、**锚点断言旁档的邻接查找与形状**、**测量读数按 planId 连接 + F10 半尺度重算（`contrastReadingOf`）**、**`selectCard`/`mulligan.when` 必须进变更身份**、**脚本台账（§5.1 六个冻结纯函数 + 三个比率口径 + 事件/策略词表 + 告警四 code + 渲染 bug 回归）**，以及**回归锚点独立现算**（直读 `batches/{d0,d1,d7}/game-*/plan_trace*.json` 复现 REPORT §3：全批 270/439/22/36/1/15/196/169，让位 0.481 / 推进 0.132 / stepMiss 0.034）与**数据面对账**（`manifest.scriptLedger` ↔ `script-ledger.json` 按 tree.key 逐字深等；无脚本面的树不写该键） |
| `plan-tree-viewer/check-layout.mjs` | 无头 Chrome 几何与行为自检（30 场景）：横向溢出、元素越界、侧栏并排、规则卡裁切与最小高度、冗余面板六指标、克隆徽章可见，以及**变更面板/计数/条件增删标记、首代不出面板、只看变动确实滤掉未变动规则、代际时间线步数与高亮、plans 布局手臂作单元与多种子分层、手臂并排（on←off）、anyOf 析取组、计划旗标链、意图网（节点/边/入口仲裁/诊断/匹配徽章/图幅不放大）、V1↔V2 并排、意图网窄窗、**一单元多牌组时牌组标签跟树走**、**嵌套实验根（编排器产物）可见**、**裸树形态数据集可见（全树没有 `plans/`，2026-10-13 §2.4 的现场）**、**模型切片正确（5 个模型 / `gen<N>` 折进代际 ⇒ 代下拉 r1..r3 + r2←r1 变更面板 / 树头「起草 deepseek-flash」徽章 / r0 切片不出徽章且只给 r0）**、图标已加载且无破图**（含 ①c/①d 两块的几何检查）；**脚本台账宽窗 / 窄窗 900px（DOM 选择器、口径图例、表头不压扁、逐步表「事件」列非空且逐字对账）/ 无脚本面的树不渲染空章节**三个新场景；**每个场景都断言无 unknown/undefined 占位符泄漏、无 `[object …]` 泄漏**（无需人眼）。探针页名按端口+进程隔离（`__layout_probe.<port>.<pid>.html`）并带清理重试与自检，避免并发跑互相踩踏 |

用法与设计说明见 `plan-tree-viewer/README.md`。

## 与 src/ 的差别

`src/<module>/cli/run-*.ts` 是**主管线 CLI**，由 `package.json` scripts 暴露。本目录的脚本不在 `package.json` 中，调用形式为 `pnpm exec gnx scripts/<name>.ts` 或 `python3 scripts/<name>.py`。
