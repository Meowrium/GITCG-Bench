# Agent Note: 方向五只读公开候选存在性谓词（cand.exists.*）5A 起草态 plan:author 验证结果

Status: implemented — 已完成 plan:author 的 --v3-cand-predicates 参数传递与雷狼/雷合 24 棵从零起草树单变量对照和 E1 CRN 评测

## Problem

[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 的方向五在 [B2 反思态实验](2026-12-24-v3-cand-predicates-b2-results.md) 中得到两臂均为 `0/16` 的声明率：16/16 次 `cand-pred` 的系统提示词都含谓词文档，但静态回放缺少公开候选面，引用 `cand.exists.*` 的规则在 `replay diff` 中恒不触发，模型因此放弃采用。B2 留下两个问题：一是把谓词交给正在从零写计划的作者、绕开静态回放自检后，声明率能否从 0 起步；二是即使声明率提高，这些谓词在 E1 对局中能否带来可归因的胜率变化。5A 用起草态 `plan:author` 检验这两点。

## Decision

在 `plan:author` 接入 `--v3-cand-predicates`，对雷狼与雷合各用 6 个起草种子（`301`–`306`）从零起草，比较 `ctrl`（无新旗标）与 `cand-pred`（仅加 `--v3-cand-predicates`）两臂，共 24 棵独立计划树（2 卡组 × 6 种子 × 2 臂），再用零模型调用的 E1 CRN 离线评测配对胜率。本次归档只记录已写入工作树的参数传递与 `packages/gi-agent/output/v3-cand-predicates-author-20261224/` 产物，不改动源码或既有 `output/*` 目录，也未执行 `git commit`。

### 最小 CLI 改动

- `packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-author.ts`：`KNOWN_AUTHOR_FLAGS` 与 `AUTHOR_BOOLEAN_FLAGS` 新增 `--v3-cand-predicates`；未同时给 `--evolution-v3` 时启动即抛错 `--v3-cand-predicates requires --evolution-v3`；默认不设置 `v3CandPredicates`，仅在旗标为真时把 `candPredicates: true` 传给 `authorSystemPromptFor`。
- `packages/gi-agent/src/runtime/plan-oneshot/cli/plan-prompts.ts`：`authorSystemPrompt`、`buildAuthorSystemPrompt`、`authorSystemPromptFor` 增加可选 `candPredicates = false`；开启时在作者基础提示词末尾追加 `prompts/candidate-predicates.md` 片段，harness 路径随后接原有 `# Multi-round drafting protocol` 段，候选路径随后接候选段；关闭时返回与改动前逐字节相同的字符串，`authorSystemPromptFor` 的默认值与显式 `false` 走同一路径。`plan-prompts.test.ts` 增加 author 关闭态 / 开启态断言，`run-plan-author-cand-predicates.test.ts` 覆盖 `parseArgs` 的默认、拒绝、接受三态与提示词开关，`v3-sandbox-entrypoints.test.ts` 覆盖入口旗标集合。
- `docs/cli-help.md`：按 `KNOWN_AUTHOR_FLAGS` 重新生成，`plan:author` 行含 `--v3-cand-predicates`；`plan:reflect` 行沿用 B2 已接入的同名旗标，`plan:rewrite` 不接收该旗标。
- 预检（`preflight/preflight-report.json`，`ok: true`，0 失败）：`offStateUnchanged`、`offStateHasNoCandExists`、`onStateContainsCandidateDoc`、`onStateDistinctFromOff` 全真，关闭态提示词 SHA16 为 `01d91633674258a3`，开启态为 `faef9097628ae67f`。

### 实验口径与预检

- 工作区与产物：`packages/gi-agent/output/v3-cand-predicates-author-20261224/`，报告 `analysis/cand-predicates-author-report.md`（机器可读 `analysis/cand-predicates-author-report.json`，漏斗 `analysis/cand-predicates-author-funnel.json`，逐次起草 `analysis/author-runs.json`，E1 评测 `analysis/evaluation.json`，预检 `preflight/preflight-report.json`）。
- 两个卡组均为 `unknown_deck` General 从零起草，不使用固定父代：雷狼 `AVCw5QQOAWDg5kAPBEAA9JcPCVBw9b0PDGGQAsoQDDGgA9YQDbFgDNkQDcGQENsRDgAA`，雷合 `APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA`。
- 单变量两臂与规模：`ctrl` vs `cand-pred`，起草种子 `301`–`306` × 2 卡组 × 2 臂 = **24 次**独立 `plan:author`（每臂每卡组 6 次）。公共参数：`--unknown --strategy-form v2 --evolution-v3 --sequence-fields on --option-sequences off --v3-sandbox --v3-prob-tool --stream --temperature 0.2 --max-tokens 65536 --model deepseek-flash --turns 9 --game-version v4.0.0`；两臂仅差 `--v3-cand-predicates`，全部 24 棵计划的行为身份互不重复。
- 预算：硬上限 **¥20**，每 trial 结算后检查累计估算 CNY，超过即停止调度。24 次全部完成后，最后一次结算使累计达到 **¥20.0441**（超过 ¥0.0441 并触发停止调度，24 次均已产出 `final`，无 trial 被丢弃）。
- 离线 E1 CRN 评测（零模型调用）：复用 B2 的 E1 seedPools 与参照，雷狼 3 个参照（`train`、`pub-a`、`pub-b`），雷合 4 个（`train-water`、`train-geo`、`pub-a`、`pub-b`）；同起草种子 × 同参照 × 同 raw seed × 同座次配对，计划身份与去重使用 `behaviorIdOf`；`evolution` 池为每个参照 24 seeds / 48 局，`public-ref` 池为每个参照 16 seeds / 32 局；10,000 次 raw-seed 簇 bootstrap 给出 95% CI，另算精确 McNemar 双侧 p。封存池 H 未参与设计、运行或评估。

### 成稿率、成本与声明漏斗

| 范围 | 臂 | runs | API calls | prompt tokens | completion tokens | cached tokens | CNY | 非 salvage final |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 雷狼 | `ctrl` | 6 | 49 | 2,024,073 | 461,163 | 1,876,608 | 4.0593 | `6/6` |
| 雷狼 | `cand-pred` | 6 | 51 | 2,236,085 | 603,484 | 2,046,976 | 5.2880 | `6/6` |
| 雷合 | `ctrl` | 6 | 48 | 2,127,432 | 661,501 | 1,929,984 | 5.7641 | `6/6` |
| 雷合 | `cand-pred` | 6 | 50 | 2,250,478 | 556,766 | 2,052,214 | 4.9327 | `6/6` |
| 合并 | `ctrl` | 12 | 97 | 4,151,505 | 1,122,664 | 3,806,592 | 9.8234 | `12/12` |
| 合并 | `cand-pred` | 12 | 101 | 4,486,563 | 1,160,250 | 4,099,190 | 10.2207 | `12/12` |
| 合并 | **合计** | **24** | **198** | **8,638,068** | **2,282,914** | **7,905,782** | **20.0441** | **24/24** |

- 全实验 **24/24（100%）** 为非 salvage 有效 `final`，`exitCode` 全为 0，0 次 salvage、0 次失败、0 次 `turn_cap_draft`；总计 **198** 次 API 调用、**10,920,982** tokens（输入 `8,638,068`、输出 `2,282,914`、缓存输入 `7,905,782`）、估算总费用 **¥20.0441**。
- 声明率分母为各臂全部 12 次起草；计数覆盖通用规则与全部意图层的 `when` / `entry_when` / `reflexRules` / anyOf 成员，以最终计划里的 `cand.exists.*` 字段引用数为准。

| 范围 | 臂 | 声明 run 数 | 声明率 | 声明字段总数 | `skill` | `card` | `anyKills` | `anyKillsActive` |
|---|---|---|---:|---:|---:|---:|---:|---:|
| 雷狼 | `ctrl` | `0/6` | 0.00% | 0 | 0 | 0 | 0 | 0 |
| 雷狼 | `cand-pred` | `6/6` | 100.00% | 14 | 0 | 3 | 8 | 3 |
| 雷合 | `ctrl` | `0/6` | 0.00% | 0 | 0 | 0 | 0 | 0 |
| 雷合 | `cand-pred` | `5/6` | 83.33% | 42 | 24 | 4 | 13 | 1 |
| 合并 | `ctrl` | `0/12` | 0.00% | 0 | 0 | 0 | 0 | 0 |
| 合并 | `cand-pred` | `11/12` | 91.67% | 56 | 24 | 7 | 21 | 4 |

- 7 形态中 `skill.kills`、`skill.killsActive`、`switch` 均为 0；5 个规则层中 `global` 39、`intent.rules` 17，`reflexRules`、`intent.entry_when`、`phase` 均为 0。
- 助手可见输出里提及 `cand.exists` 的 run 数：`ctrl` `0/12`（0 次 / 97 轮），`cand-pred` `11/12`（267 次 / 101 轮）。起草 harness 在 `route_compare` 下只保留助手可见输出，模型推理未写入 transcript，故该计数只覆盖助手输出文本。
- 唯一未声明 `cand.exists.*` 的 `cand-pred` 运行为 `leihe.cand-pred.seed-304`。

### E1 对局求值与触发漏斗

「求值 / 求值为真 / 不可评估」是 E1 评测对局 `plan_trace.json` 里 `candPredicateReads` 在 action 决策点的累计：`evaluated` 为 `cand.exists.*` 原子条件被求值次数，`truthy` 为求值为真次数，`notEvaluable` 为缺候选或不可评估次数；按行为身份去重后统计，非 action 条目携带的陈旧快照已排除。

| 范围 | 臂 | 唯一树 | 读取局数 | evaluated | truthy | notEvaluable | evaluated > 0 的树 |
|---|---|---|---:|---:|---:|---:|---:|
| 雷狼 | `ctrl` | 6 | 672 | 0 | 0 | 0 | 0 |
| 雷狼 | `cand-pred` | 6 | 672 | 33,036 | 2,438 | 0 | 6 |
| 雷合 | `ctrl` | 6 | 960 | 0 | 0 | 0 | 0 |
| 雷合 | `cand-pred` | 6 | 960 | 83,831 | 4,603 | 0 | 5 |
| 合并 | `ctrl` | 12 | 1,632 | 0 | 0 | 0 | 0 |
| 合并 | `cand-pred` | 12 | 1,632 | **116,867** | **7,041** | **0** | **11** |

- 合并 `cand-pred` 的 12 棵树中 **11/12** 真实触发求值（`evaluated > 0`，且 `truthy > 0`），未触发的是未声明谓词的 `leihe.cand-pred.seed-304`；雷合 5/6、雷狼 6/6。
- `cand-pred` 的 `notEvaluable` 为 0，说明这 24 棵计划在 E1 中每次求值都有公开候选面，没有把缺候选读成负样本。

### 声明形态与层分布

对 56 处声明所在的规则逐条核对后，结论是：谓词大多被写成与自身 `then` 动作等价的冗余条件，真正可能改变选招的只有 10 处。

- 46 处（82.14%）是正向条件，直接复述该规则 `then` 动作自身的可执行性：`cand.exists.anyKills` / `cand.exists.anyKillsActive` 配 `useSkill` 的 `kills: true`，`cand.exists.skill.<id>` 或 `skill_type` 配同一技能，`cand.exists.card.<id>` 配同一卡牌。动作匹配器本来就按可执行性筛选 `then`，这些条件只是让规则在目标动作不可用时提前跳过，不改变最终选中的动作。
- 3 处是跨动作前置条件：`leihe.cand-pred.seed-301` 用 `cand.exists.skill.<id>` 配合 `playCard 333002`（食物卡）。
- 7 处是 `cand.exists.anyKills == false` 的反向条件：`leilang.cand-pred.seed-301` 3 处、`leihe.cand-pred.seed-301` 4 处。
- 全部 17 处意图层声明都在 `intent.rules`，`intent.entry_when` 为 0；`reflexRules` 与 `phase` 也为 0。没有一条把谓词用作意图入口条件或跨动作反向条件（例如“存在击倒候选时不要先铺场”）。
- 因此，91.67% 的声明率只说明模型愿意写入谓词，没有说明谓词改变了动作选择；11/12 棵树真实求值也只说明谓词被执行。

### E1 CRN 配对胜率读数

| 范围 | 池 | 配对局数 | raw-seed 簇 | `ctrl` 胜率 | `cand-pred` 胜率 | ΔWR（pp） | 95% CI（pp） | 精确 p |
|---|---|---:|---:|---:|---:|---:|---|---:|
| 雷狼 | evolution | 288 | 24 | 19.79% | 17.36% | -2.43 | [-9.72, 5.21] | 0.505236 |
| 雷狼 | public-ref | 384 | 16 | 54.43% | 59.90% | +5.47 | [0.00, 11.20] | 0.096394 |
| 雷狼 | all | 672 | 24 | 39.58% | 41.67% | +2.08 | [-2.53, 6.67] | 0.387223 |
| 雷合 | evolution | 576 | 24 | 46.01% | 48.96% | +2.95 | [-1.74, 7.47] | 0.306679 |
| 雷合 | public-ref | 384 | 16 | 79.43% | 71.61% | -7.81 | [-13.02, -2.60] | 0.008933 |
| 雷合 | all | 960 | 24 | 59.38% | 58.02% | -1.35 | [-5.21, 2.54] | 0.532228 |
| 合并 | evolution | 864 | 48 | 37.27% | 38.43% | +1.16 | [-3.02, 5.07] | 0.618225 |
| 合并 | public-ref | 768 | 32 | 66.93% | 65.76% | -1.17 | [-5.60, 3.39] | 0.625796 |
| 合并 | all | 1,632 | 48 | 51.23% | 51.29% | +0.06 | [-2.93, 3.08] | 1.000000 |

- 合并池的 `evolution`、`public-ref`、`all` 三个 ΔWR 的 95% CI 全部跨 0；配对对比为 `cand-pred − ctrl`。雷狼合并 `+2.08 pp [-2.53, 6.67]`，雷合合并 `-1.35 pp [-5.21, 2.54]`。
- 逐参照比较共 7 个，未做多重比较校正。雷狼 `pub-a` 为 `+10.94 pp [3.65, 18.75]`（`p=0.031418`，192 局），`pub-b` 为 `+0.00 pp`；雷合 `pub-a` 为 `-8.33 pp [-16.15, -1.04]`（`p=0.076369`），`pub-b` 为 `-7.29 pp [-14.06, -1.04]`（`p=0.070394`）。正负方向在不同卡组和参照间不一致，只能作探索性读数。
- 重度声明 `cand.exists.skill.*` 的雷合种子在 `cand-pred` 臂相对 `ctrl` 胜率下降：`leihe.seed-301`（该臂 23 处声明，其中 18 处 `cand.exists.skill.*`）从 72.50% 降至 64.38%；`leihe.seed-302`（该臂 11 处声明，其中 6 处 `cand.exists.skill.*`）从 55.00% 降至 47.50%。每个种子 × 每臂只有 1 棵计划，没有逐种子区间，不能据此归因。

## Alternatives considered

- **补 E0 公开候选快照后再跑反思态复测（5B）**：B2 反思态 `0/16` 的直接原因是静态回放缺少公开候选；按 B2 的后续建议，下一步是在 E0 回放里补轻量候选快照、让 `cand.exists.*` 在回放中可求值，再复测反思采纳与配对收益。5A 已在起草态证明模型能自发声明（`11/12`、56 处），且这些声明在 E1 中真实求值 `116,867` 次，但合并 ΔWR 只有 `+0.06 pp`，且 46/56 处条件与自身 `then` 动作等价。继续做 5B 只能检验“反思阶段能否学会使用谓词”，不能改变“谓词一旦被使用也大多不改变动作选择”的机理，预期信息价值与成本不匹配，因此取消 5B，转入方向一的规则内 `then` 动作备选链验证。
- **强制模型在起草中使用 `cand.exists.*`**：自然声明率已达 `11/12`，再强制只会把“按指令使用”与“谓词是否改善选招”混在一起，并可能放大冗余条件的数量；5A 因此保持不强制，保留自然采纳读数。
- **追加重复或扩大种子集合以拉窄区间**：合并池 95% CI 为 `[-2.93, 3.08]`、点估计 `+0.06 pp`；在已观察到 91.67% 采纳率且 E1 真实求值的情况下，继续加重复更可能只是把区间收紧到 0 附近，而不是产生收益信号，因此把预算转到尚未验证的动作备选链。
- **把 5A 当作静态回放盲区的单独对照**：5A 同时改变了阶段（从固定父代反思改为从零起草，没有固定父代，也没有 `replay diff` 自检），两阶段读数不能把采用率差异单独归因于回放盲区；本文只把 B2 与 5A 合并为方向五的两阶段诊断，不把它当作因果隔离实验。

## Consequences

- **方向五“存在性只读谓词”已完成两阶段诊断并停止推进**：B2 反思态为 `0/16`，原因是提示词已送达但静态回放缺候选、`replay diff` 无反馈；5A 起草态为 `11/12`（91.67%）采纳、E1 `116,867` 次求值 / `7,041` 次求值为真 / `0` 次不可评估、11/12 棵树真实触发，但合并池 ΔWR 仅 `+0.06 pp [-2.93, 3.08]`（`p=1.0000`），`evolution +1.16 pp`、`public-ref -1.17 pp` 也均跨 0。采纳率不是瓶颈，声明质量才是：大量条件只是在复述 `then` 自身动作的可执行性，缺少跨动作的反向条件与意图入口条件。据此取消低性价比的 5B（E0 候选快照反思复测），转入方向一的规则内 `then` 动作备选链验证。
- **证据只覆盖本次实验的形态**：结论是“在该表述与模型下，`cand.exists.*` 被自然采用后没有可测的胜率收益”，不能推广为所有候选存在性谓词、所有提示词写法或所有规则形态都无效；本次没有测试强制使用、改写提示词或把谓词放进意图入口条件后的效果。
- **统计与外推边界**：单模型 `deepseek-flash`、运行版本 `v4.0.0`、卡组仅雷狼与雷合、起草种子 `301`–`306`，每个种子 × 每臂只有 1 次起草（24 棵独立树），raw-seed 簇 bootstrap 的 95% CI 只刻画对局种子方差，不覆盖模型采样方差；7 个逐参照比较与 3 个池的 p 值未做多重比较校正；`leihe.seed-301/302` 的胜率下降每格只有 1 棵计划，不能当作因果证据。结论不能外推到其他模型、其他卡组、反思阶段或正式起草环节。封存池 H 全程未触碰，后续外推同样不得纳入。
- **成本边界**：全部 24 次在硬上限 ¥20 内完成，最后一次结算后累计 ¥20.0441，超出 ¥0.0441 并触发停止调度；未完成后续重复。
- **关联记录更新**：[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 保留在 `proposed/` 原路径，并已回填 5A 结果、B2 与 5A 的两阶段结论、取消 5B 与转入方向一的决定；[2026-12-24-v3-cand-predicates-b2-results.md](2026-12-24-v3-cand-predicates-b2-results.md) 仍是反思态的对照记录。
