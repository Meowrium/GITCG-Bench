# Agent Note: 锦标赛剩余测试项交接(2026-09-09)

Status: archived —— 封印（原 implemented，按复核 G3 降级，正文冻结）；已落地；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> 面向新对话的自包含交接。范围:**只测 deepseek-v4.1-flash 与 qwen3.8-flash 的数据;hy3(混元)弃测;赛程变体(vs-previous / chainGap>1)不专门测**。
> 前置状态:三模型 smoke 轮已跑完,产物在 `packages/gi-agent/output/tournament-smoke-3m/`;全部相关代码已提交(分支 `v5-temporal-reasoning`,commit `d76dd5e4`~`4b2cb06f`)。

## 0. 已验证(不要重复测)

- model-tournament 八子命令中 **author / evolve / battle / pipeline / export / analyze / status** 全部实跑通过(analyze 含连通性预检告警路径 + uv/matplotlib 五图);
- `tournament-selfcheck.ts` 离线验收 24/24;
- LLM 并发按供应商分桶(`TournamentModel.concurrency`)单测 11 例 + 旧 config 兼容;
- lean trace 签名(锦标赛默认)真实跑过。~~full 签名(candidates-ab 的 plan:batch 路径)~~ ——**订正(2026-09-10)**:candidates-ab 的 240 个 `plan_trace.json` **全部是 lean**(`.tmp/cab-battle-*.json` 显式 pin `"traceSignatures": "lean"`),full 是本轮(§3/§5.3)才第一次真跑。

## 1. archive 真跑 + 恢复演练(唯一未验的子命令回路)

> **结果(2026-09-10)**:⚠️ 在 `tournament-smoke-3m` **原物上跑不出候选**(`--through 0` 与 `--through 1` 均归档 0 pair,安全闸把 6 个 r0 pair 全拦下);✅ 完整回路已在等价副本上真跑通并通过全部 5 条验收。详见 §5.1。

- **目的**:`archive --through N` 的「tar 打包 → tar -tzf 条目校验一致 → 删除 game-* 明细 → tar -xzf 恢复」完整回路只跑过 `--dry-run`。
- **数据**:`output/tournament-smoke-3m/`(r0 的 54 个 pair 批明细;hy3 的 r0 数据也在其中,一并归档即可——不测 hy3 指不再用 hy3 跑 LLM,文件操作无妨)。
- **命令**(全部在 `packages/gi-agent/` 下):
  ```bash
  node .tmp/tournament-3m.mjs archive --through 0 --dry-run   # 先看清单(幂等)
  node .tmp/tournament-3m.mjs archive --through 0             # 真跑
  node .tmp/tournament-3m.mjs status                          # 位图必须不变
  # 恢复演练(任选一个 pair):
  tar -xzf output/tournament-smoke-3m/archive/round-0/<pair>.tar.gz \
      -C output/tournament-smoke-3m/battles/<pair>
  ```
  (原文恢复命令写作 `battles/archive/round-0/...`——**路径有误**,tarball 实际落在 `<outRoot>/archive/round-<r>/`,2026-09-10 实跑订正。)
- **验收**:① 批级 JSON 恒保留、state.json 完成位图不变;② 链批默认不归档(除非 `--include-chain`);③ evidence 为 symlink 的 pair 被跳过;④ 恢复后目录与归档前逐文件一致(可 `diff -r` 抽查一个 pair);⑤ tarball 校验不过时应 fail-fast 且不删原目录。
- **风险**:低(删除前内建校验;数据可经 tarball 恢复)。

## 2. organizer 试点(WP4 件 4,唯一从未跑过真实数据的管线)

> **结果(2026-09-10)**:✅ 跑通并完成校准(3 个 evidencePack / 4 份报告 / schema 校验 / 170 条条目 446 条引用校准 **0 失败**)。新增 3 项发现(mentions 默认 max-tokens 截断、fullDigest 上限只覆盖 6/40 局、全任务失败时报告违反 schema)——详见 §5.2。

- **目的**:`plan:organize-export`(证据导出五件)+ `scripts/ops/organize-run.ts`(提及/实践/错位三任务编排)在真实对局数据上的首跑与人工校准。规格:`docs/plans/2026-09-05-impl-spec-4-organizer.md`;CLI 口径:gi-agent `AGENTS.md` 的 `plan:organize-export` 条目。
- **数据**:smoke-3m 的 battles run 目录(360 局真实对局,含 trace/summary/state log)。
- **模型**:organizer 模型用 deepseek 或 qwen(`ORGANIZER_*` env 注入,见 organize-run.ts);deepseek API 仍可用(模型名 `deepseek-v4.1-flash-expires-on-0910`,maxTokens 384000;qwen `qwen3.8-flash`,128000)。
- **验收**:evidencePack 五件写入文件(fullDigest/stateSignatures/draw-sequence/outliers/side1);三任务报告过 `organizer-report.schema.json` 校验;人工校准一轮(抽样核对 organizer 输出 vs 原始证据)。
- **成本**:数次 organizer 模型 LLM 调用。

## 3. 锦标赛内 `traceSignatures: "full"` 注入路径

> **结果(2026-09-10)**:✅ 注入、产物形态、消费面三者全通(批配置含 `"traceSignatures":"full"`;单局每条决策点内嵌整签名、无 sigHash、无文件级标记,对 lean 14.12×;organize-export / organize-run / plan:reflect 消费 full 产物均不报错)。详见 §5.3。

- **目的**:编排层把 `traceSignatures` 注入 battle 批配置的路径只验过 lean;full 需显式设一次确认注入生效。
- **做法**(最小成本,不需新锦标赛):复制 `.tmp/tournament-smoke-3m.json` 改 `outRoot` + 加 `"traceSignatures": "full"`、`rounds: 1`、`gamesPerCell: 1`,只跑 `author` 的一小格或直接用 `plan:batch` 对既有计划跑一批,核对批 config 写入文件后含 `traceSignatures:"full"` 且单局产物为内嵌整签名(~1.87MB/局,与 lean 的 ≤0.45MB 对照)。
- **验收**:批配置含注入字段;reflect/organizer 消费 full 产物不报错(lean 反查逻辑对 full 是 no-op,已有单测)。

## 4. 环境与新对话须知

- **`.env` 加载**:`packages/gi-agent/.env` 含裸行(模型名注释行),`source` 会炸、`--env-file` 不允许进 NODE_OPTIONS——统一走包装器:`node .tmp/tournament-3m.mjs <子命令> [args]`(自动解析 .env、补 node_modules/.bin PATH)。配置:`.tmp/tournament-smoke-3m.json`(3 模型;若起新锦标赛可裁掉 hy3 项)。
- **凭据键**:DEEPSEEK_API_KEY/DEEPSEEK_URL、QWEN_API_KEY/QWEN_URL;TENCENT_* 组(hy3)已搁置。
- **hy3 弃测根因**(供备查):reflect 输入 201k~287k tokens 超供应商 192K 输入硬限;根因是 digest 截断只删对齐行、对 thenMiss 富集的差计划失效(自锁)。若日后复测 hy3,先做附录 A 的方案 A。
- **幂等续跑**:tournament state.json 位图不写失败,任何子命令可安全重跑补缺。
- **测试纪律**:`pnpm exec vitest run scripts/ops` 与 `pnpm exec vitest run src/runtime/plan-oneshot` 应保持全绿(参照读数 60 + 376);`pnpm check` 仅 2 个 gi-ml 预存错误(rl.ts:295、unified-value-predictor.ts:55)。

## 5. 本轮执行结果(2026-09-10)

> 环境:仅新增 `.tmp/` 下的一次性包装脚本与验证脚本,**仓库源码零改动**(`git status packages/gi-agent` 干净)。
> 模型:organizer / reflect 用 `deepseek-v4.1-flash-expires-on-0910`(deepseek)与 `qwen3.8-flash`(qwen),凭据来自 `packages/gi-agent/.env`。

### 5.1 archive 真跑 + 恢复演练

**(a) 真实产物上是 no-op——回路在此数据上不可达(测试结论的意外项)**

| 命令 | 候选 | 跳过明细 |
|---|---|---|
| `archive --through 0 --dry-run` | **0** | evolve 未 done 4 / evidence 符号链接 2 |
| `archive --through 1 --dry-run` | **0** | 链批 3 / evolve 未 done 6 / battle 未完成 4 / evidence 符号链接 2 |
| `archive --through 1 --include-chain --dry-run` | **0** | 链批 3 → 0(标志位生效,落到后续闸) |

两个互相独立、且在本产物上**不可绕过**的拦截:

1. **hy3 evolve 闸**:hy3 弃测后 `evolve|hy3|v4.0|*|r1` 从未 done → 4 个 hy3 相关 r0 pair 全部 `evolve-pending`。**这是安全闸的正确行为**(plan/opponent 两侧证据仍会消费该代 games),但意味着「hy3 的 r0 数据一并归档即可」在原文档里是**做不到的**。
2. **evidence 符号链接**:`evidence/` 下 **648 个符号链接**(每个 r0 pair 各 108 个)绝对指向 `battles/<pair>/.../game-*`,而 linkOrCopy 在本机(Windows 开发者模式)优先落 symlink → 删除原文件会打断链接 → **整 pair 跳过**。注意 symlink 检查排在 evolve 闸之后,所以 4 个 hy3 pair 先报 evolve-pending;即使补上 evolve,6 个 r0 pair 也会全部被 symlink 拦下。

⇒ 在本平台 + 本产物上,r0 代**没有任何 pair 可归档**;`archive` 的真跑路径在真实数据上没有可执行样本。**这是本轮最重要的可用性发现**(详见附录 A-5)。

**(b) 全回路在等价副本上跑通并过全部 5 条验收**

副本:`.tmp/archive-verify/tree`(仅保留 `deepseek-v4.1-flash@r0__vs__qwen3.8-flash@r0` 一个 pair:9 cell / 36 game 目录 / 153 个文件 / 12.4MB;配置为 smoke 配置去掉 hy3)。包装器 `.tmp/archive-verify/run.mjs`(接受任意 config 路径)。

| 验收项 | 结果 | 证据 |
|---|---|---|
| ① 批级 JSON 恒保留 + state.json 位图不变 | ✅ 9 cell × 5 = **45 个批级 JSON 全部保留**、36 个 `game-*` 目录删除;`state.json` 与归档前 **cmp 逐字节相同**;`status` 报「已归档 pair:1(r0×1)」;`export` 在 game 目录已删的情况下仍从 summary 读出 **36 局**(设计口径落实) | `tree/battles/**`、`.tmp/archive-verify/state.scratch.before.json` |
| ② 链批默认不归档 | ✅ `--through 1` 时 chain-keep 3 条;加 `--include-chain` 后降为 0 条(改判为 evolve-pending/battle-undone) | 上方 dry-run 表 |
| ③ evidence 为 symlink 的 pair 被跳过 | ✅ 真实产物上 2 条 `evidence-symlink` 如实报告且不静默物化 | dry-run 输出 |
| ④ 恢复后与归档前逐文件一致 | ✅ `tar -xzf <outRoot>/archive/round-0/<pair>.tar.gz -C <outRoot>/battles/<pair>` 恢复出 **153/153 文件**,`diff -r` 对归档前副本**零差异** | `diff -r` 退出 0 |
| ⑤ 校验不过 fail-fast 且不删原目录 | ✅ 三种故障各自 **exit 1** 且 36 个 game 目录 **一个未删**、无 `.pack` 残留:①垃圾 tarball→「tar 条目列表失败」;②tarball 只有 3/108 个明细→「缺少现存 game 明细…105 个」;③pack 前目录内放符号链接(tar 收录、清点不收)→「条目校验不一致:打包前 153 文件,tar 列出 154 条(多余例 link-to-summary.json)」 | `.tmp/archive-verify/v-*.log` |

另:`archive` 的崩溃恢复路径(tarball 已存在 + game 明细仍在)与幂等重跑(无明细 → `no-games` no-op)均实跑确认。

**回归**:原产物全程只读——1530 个 battles 文件前后清单一致、`state.json` 逐字节相同。

### 5.2 organizer 试点

**(a) 证据导出(件 1)**——3 个 run 目录,五件齐写入文件(`fullDigest.txt` / `stateSignatures.jsonl` / `draw-sequence.md` / `outliers.json` / `side1/` + `plan.side0.json` + `manifest.json`):

| pack | run 目录 | 局数 | fullDigest | 省略 | 对齐警告 | side1 |
|---|---|---|---|---|---|---|
| `pack-cab-d2` | `candidates-ab-v40/battles/deepseek-v4.1-flash/d2` | 40/40 | 1852 行 / 198k 字符 | **34 局** | 107 | 有 |
| `pack-smoke-cell` | `tournament-smoke-3m/battles/deepseek-v4.1-flash@r0__vs__qwen3.8-flash@r0/v4.0/0-vs-0` | 4/4 | 967 行 / 115k 字符 | 0 | 15 | 有 |
| `pack-full-trace` | `.tmp/trace-full/.../0-vs-0`(full 签名,§5.3) | 2/2 | 543 行 / 64k 字符 | 0 | 5 | 有 |

隔离红线(只读 run 目录)✅:导出前后 run 目录**零文件被修改**。

**(b) 三任务编排(件 2/3)**:

| 报告 | 模型 | max-tokens | mentions | practice | misalign | invalidEntries | taskFailures |
|---|---|---|---|---|---|---|---|
| `report-cab-d2` | deepseek | 16384 | **50** | 7 | 8 | 5 | 0 |
| `report-smoke-cell` | deepseek | 16384 | **隔离** | 17 | 14 | 0 | 1 |
| `report-smoke-cell-32k` | deepseek | 32768 | **43** | — | — | 0 | 0 |
| `report-full-trace-32k` | deepseek | 32768 | **31** | — | — | 0 | 0 |

**(c) schema 校验**:用 ajv(draft-07,`node_modules/.pnpm/ajv@8.18.0`)对 `organizer-report.schema.json` 逐份校验 → 3 份 **VALID**;`report-full-trace`(全任务隔离) **INVALID**:`/tasks must NOT have fewer than 1 properties`(见附录 A-7)。

**(d) 人工校准(件 4)**:通用校准器 `.tmp/organizer-pilot/calibrate-generic.mjs` 把每条 `mechanicalAnchor.detail` 里的数值读数(`hits=` / `thenMiss=` / `count=` / `total=` / `winRate=` / `avgRounds=` …)回原始证据(`outliers.runAggregates` / `plan.side0.json` / `stateSignatures.jsonl` / `fullDigest` 的小节内 seq)逐条重算,并对全部 citations 做 `(file, game, seq)` 级可定位性校验:

**4 份报告 × 170 条条目 × 446 条引用 → FAIL 0**(跳过项均为无可比对真值的自由读数)。逐条核对结论:

- cab-d2 的 8 条 misalign 锚点**全部精确复现**:`global:27`/`global:33` 在 `perRuleHits` 中确实零匹配(`global:33` 的 `perRuleThenMiss=88`)、`global:14` hits=31/thenMiss=873、`global:11` hits=20/thenMiss=131、`declareEnd=192/1247(15.4%)`、`chooseActive 103/61/16`、`predictions 0.5/6 vs 实际 0.7/5.75(28W/12L)`、`global:90 thenMiss=49` 且其 `when` 确实只查 `dice.total>=3`。
- smoke-cell 的 `single:0:global:7 / 20 / 34` 零匹配声明成立(该 pack 的规则键带 portfolio 层前缀,`perRuleHits` 里确无这三条)。
- 446 条引用**全部**指向 pack 内真实存在的文件,且 `game+seq` 在所指文件里都能定位。
- 无 organizer 自发的打分/优劣判断(唯一 WARN 是 mentions 条目**引述计划自己的 reason**「…优于直接宣布结束」,人工判别为合法)。
- 仅有 5 条(全在 cab-d2 practice)被条目校验器剔除,原因清一色是 `citations[N].ruleKey 须为非空字符串`——即校验器要求**每条** citation 都带 ruleKey,而 practice 条目的 `fullDigest.txt` 引用天然只有 `game+seq`(见附录 A-8)。

### 5.3 锦标赛内 `traceSignatures: "full"`

**(a) 注入生效**:另起最小锦标赛(`.tmp/trace-full/`,deepseek+qwen 两模型、只放 `deepseek/v4.0/0` 的 portfolio 与 qwen 的 r0 singles、`gamesPerCell:1`、`traceSignatures:"full"`),跑 `battle --round 0` → 3 个批配置由编排层写入文件,`configs/battle__r0__v4.0__*.json` 均含 `"traceSignatures": "full"` 且 `portfolio` 路由键在位。

**(b) 单局产物形态**(同 config、同 seedBase 下与 smoke-3m 的 lean 产物逐局对照):

| cell/game | full | lean | 比值 | full 内嵌签名 | lean 内嵌 / sigHash | lean 标记 |
|---|---|---|---|---|---|---|
| 0-vs-0/g1 | 431,599 | 29,276 | 14.74× | 34/34 | 0 / 34 | `"lean"` |
| 0-vs-0/g2 | 482,174 | 33,175 | 14.53× | 39/39 | 0 / 39 | `"lean"` |
| 0-vs-1/g1 | 488,118 | 33,577 | 14.54× | 41/41 | 0 / 41 | `"lean"` |
| 0-vs-1/g2 | 455,515 | 30,131 | 15.12× | 37/37 | 0 / 37 | `"lean"` |
| 0-vs-2/g1 | 681,885 | 51,779 | 13.17× | 64/64 | 0 / 64 | `"lean"` |
| 0-vs-2/g2 | 590,928 | 43,820 | 13.49× | 53/53 | 0 / 53 | `"lean"` |

⇒ full = 每条决策点内嵌整签名、无 `sigHash`、无文件级 `traceSignatures` 标记;lean = 全部 `sigHash`、零内嵌、带文件级标记。**总比值 14.12×**。
**口径订正**:原文档「full ≈1.87MB/局、lean ≤0.45MB」在本数据上**不成立**——实测 full 0.43–0.68MB/局、lean 0.029–0.083MB/局(portfolio r0 树较小);有意义的结论是**相对比值 ~14×**,而非那两个绝对值。

**(c) 消费面(full 产物)全部不报错**:

- `plan:organize-export --run-dir <full 局目录>`:2/2 局、五件 + manifest + plan.side0.json,exit 0;`stateSignatures.jsonl` **73/73 条**都带完整签名对象(lean pack 为 1272/1617,差额是 opening 类无 state 的决策点)。
- 端到端签名透传:full trace 内嵌签名(JSON 字符串)→ pack `stateSignatures.jsonl`(结构化对象)**39/39 深度相等**(仅编码层次不同)。
- `organize-run --tasks mentions`:32768 tokens 下 **31 条 0 失败**(默认 16384 下截断,与 full 无关,见附录 A-6)。
- `plan:reflect --run-dir <full 局目录> --side 0 --evidence engine-only`:证据组装阶段正确消费 full 产物(`fullDigest=59/59`、`cardFace=12`),**产出修订计划成功**(`planId=0c2bd42974cd`,parent=`b368175e90e9`,48 rules / 67 verdicts,exit 0)。用 deepseek 跑时两次输出 JSON 解析/校验不过而失败——那是模型输出质量问题,**不是 full 消费问题**(qwen 直接通过)。

### 5.4 测试纪律回归

| 套件 | 结果 |
|---|---|
| `pnpm exec vitest run scripts/ops` | **60/60 passed**(参照值 60) |
| `pnpm exec vitest run src/runtime/plan-oneshot` | **376/376 passed**(参照值 376) |
| `pnpm check`(gi-agent) | ✅ 与参照值一致——仅 2 个 **gi-ml 预存**错误(`datasets/rl.ts:295`、`value/unified-value-predictor.ts:55`),gi-agent 自身零错误;本轮**未改动任何源码**,编译面本就无变化 |

## 6. 第二轮锦标赛迭代(2026-09-10,deepseek-flash + qwen3.8-flash,三代跑满)

> 目的:在上一轮(smoke-3m 只跑到 r1)基础上把**多代演进**跑满 rounds=2(r0→r1→r2 三代),并验证模型替换(deepseek-v4.1-flash → **deepseek-flash**,hy3 移除)。
> 配置:`.tmp/tournament-flash-2m.json`(同 v4.0 三牌组 / gamesPerCell=2 / seedBase=20260910),产物 `output/tournament-flash-2m/`,smoke-3m 原数据未触碰。

### 6.1 执行流水(全绿,失败清单 0 条)

| 阶段 | 规模 | 结果 |
|---|---|---|
| author r0 | 30 单元(24 次 LLM 起草 + 6 manifest) | exit 0;个别首次 agentic 起草「轮次耗尽」在 attempt 2 补齐(失败隔离+重试生效) |
| battle r0 | 18 批 = 72 局 | exit 0 |
| evolve r1 | 6 次 reflect(证据 3 组 / 24 局 each) | exit 0 |
| battle r1 | 36 批 = 144 局(含链批) | exit 0 |
| evolve r2 | 6 次 reflect(证据 3 组 / 36 局 each) | exit 0——**上轮未覆盖的场景(r1→r2 第二代演进)补齐** |
| battle r2 | 36 批 = 144 局(含链批) | exit 0 |
| export / analyze | 360 局(mirror=120),5 图 OK,4 视角 | exit 0 |
| **合计** | **90 批 = 360 局 / 36 次 LLM 调用** | `state.json` 全部 done,失败清单 0 条 |

### 6.2 链批对位(同模型新代 vs 旧代,各 36 局——改进的最直接信号)

| 对位 | 新代胜率 |
|---|---|
| deepseek-flash r1 vs r0 | **72.2%**(26W-10L) |
| deepseek-flash **r2 vs r1** | **63.9%**(23W-13L)——第二代演进仍有正收益 |
| qwen3.8-flash r1 vs r0 | 50.0%(18W-18L) |
| qwen3.8-flash **r2 vs r1** | **58.3%**(21W-14L-1D) |

Glicko-2 汇总(by-model):qwen@r2 1571 > ds@r1 1560 > ds@r2 1559 > ds@r0 1488 > qw@r1 1456 > qw@r0 1435。注意汇总分混入跨代对局,ds@r2 与 ds@r1 汇总分持平但链批对位 63.9%——**代际改进应以链批对位为准**,汇总分是辅助视角。

### 6.3 本轮新增观察

1. **deepseek-flash 与 author/evolve 全兼容**:thinking 模型,实测上下文 ≥320k(320041 prompt tokens OK,沿用 maxTokens 384000);agent-loop 的思考链 JSON 抢救路径照常工作。
2. **`evolve --round 0` 静默空跑**(model-tournament.ts:592)：`--round 0` 使 rounds=[0],而 manifest tag=0 ≠ r-1=-1 → 全部静默跳过、exit 0、无失败记录。对 evolve 而言 round 0 无意义,应当显式拒绝(UX 问题,本轮踩过一次)。
3. **parentPlanId 含义确认(存量行为)**:patch 链式追加使 r(N) 树的 parentPlanId 指向**最后一次 patch 前的中间树**而非 r(N-1) 树(plan-patch.ts:620);代际谱系的可靠来源是 `reflect.replay-report.r<N>.json` 的 **basePlanId**。smoke-3m 与本轮数据同构,非新问题。
4. **代际谱系抽查通过**:portfolio 内 r0 树与 author 产物逐字节一致;r1 的 replay-report basePlanId = r0 planId;2 patch / 10 ops 落地,规则数 32→34。
5. 回归:`vitest run scripts/ops` **60/60**、`src/runtime/plan-oneshot` **376/376**(跑完 360 局产物写入文件后仍全绿)。

## 7. 修订有效性的规则级归因(A2)与回放断言根因(C)(2026-09-10)

> 问题:「这次修订是否真的有效」如何机检?答案:在 ablate CLI 转正之前,用 **A2 = 两代树的机械 diff × 两代 battle 证据的 perRule 指标对比**(零新对局,数据全是现成产物)。脚本 `.tmp/a2-rule-attribution.mjs`,全表 `.tmp/a2-rule-attribution/report.md`。

### 7.1 方法口径

- **修订清单**:r(N-1) vs r(N) 树的机械 diff(global/phase/opening × general/single 层,按层化 ruleKey 对齐)→ changed/added/removed。
- **行为指标**:同代全部 battle 证据聚合(cross side0 + mirror side1 + 链批 side0 的 perRuleHits/perRuleThenMiss,取自 cell summary.json / summary.side1.json)。
- **必须按局数归一化**:r0 代证据 24 局 vs r1/r2 代 36 局,原始计数直接比虚增 1.5×(本轮 `general:global:1` 的 thenMiss 34→51 归一化后 = 51→51,纯局数膨胀)。判定阈值:变化 >30% 且绝对差 ≥3。
- 已知局限:前后证据的对手代际不同(混杂);规则被重构时(同 priority 改写 + 新 priority 吸收其匹配,如 qwen 卡组2 的 single:2:global:204/205→206)单条判定需成对解读。

### 7.2 总体结果(12 次演进 = 2 模型 × 3 卡组 × 2 代)

| 类别 | 数量 | 明细 |
|---|---|---|
| changed | **94** | ✅ 改善 **50** / ⚠️ 退化 **22** / — 无信号 **22** |
| added | **27** | ✅ 已激活 **24** / ⚠️ 零匹配(死规则嫌疑) **3** |
| removed | 11 | — |

典型个例:

- **最好的修订批**:ds 卡组1 r0→r1,11 条 changed 中 8 条 thenMiss 归零/降(single:1:global:21/22/30/31/32 等),同批链批 66.7%。
- **改不动的死规则**:ds 三棵树的 `general:global:1`(爆发斩杀规则)两代修订后 hits 恒 0、thenMiss 持续——规则 when 常匹配但 then 永不可执行,revise 没救活;A2 把这类规则直接标出来,正是下一轮 reflect 的靶子。
- **重构型修订**:qwen 卡组2 r1→r2 的 single:2:global:204/205 hits 57→0/32→0,但新增 206 吸收 71 hits——整批看是中性偏正,单条看会误判"匹配数下降"。
- 新增规则质量高:27 条仅 3 条零匹配(89% 激活率)。

### 7.3 C 根因(回放断言全 no-target)

**设计内行为,非 bug**(置信度 ~95%,子代理实证):断言目标集要求 oracle 的 `blunder===true` 标记,而两轮 reflect 全走 `--evidence engine-only`(eval 门控)→ 目标集恒空。`plan-prompts.ts:74-80` 有显式声明且注入了 prompt。回放机制本身健康(树-证据配对、代际配对、层前缀解析全部实证正确)。改进方向见附录 A-2。⇒ **A2 是目前 engine-only 臂下 falsifiableClaim 的实际机检承担者**,可直接纳入正式实验的常态归因流程。

## 8. A2 注入迭代实验(2026-09-10):增强反思臂 vs 普通反思臂

> 问题:把 A2 跨代归因结论注入 reflect,单次迭代能否产出更强的树?设计:ds r0 同一参照版本、同一证据、同 seed/温度/模型,唯一变量 = reflect 首轮 user 消息多一段 A2 注记。

### 8.1 新通道:`--note-file`(已入源码)

`run-plan-reflect.ts` 新增 `--note-file <path>`:UTF-8 文本原文注入首轮 user 消息 `# Operator-injected notes` 段(仿 alternates/anchor 注入模式,标注"建议性证据、权威统计仍为 Battle stats";one-shot/harness/portfolio 同注入)。回归 376+60 全绿;AGENTS.md 已登记。注记按 di 定制(死规则名单/已验证有效改法/已验证有害改法/新增激活观察/总体战术事实,英文,见 `.tmp/a2-iter/notes/`)。

### 8.2 注记被听从的直接证据(树 diff)

- **di0**:慢性死规则 `general:global:1` 被 **remove**(注记原话"rewrite completely or remove");整体保守(2 changed/2 added/1 removed),符合注记"强势卡组保守精修"。
- **di1**:原样复刻了注记"已验证最有效"的 thenMiss 修复批(single:1:global:21/22/30/31/32 + global:9 + general:global:45),并复刻 r2 才出现的新增 `single:0:global:401`/`single:2:global:200`;**避开了**注记警告的 single:1:global:1/2(普通 r1 把这两条越修越坏,A2-r1 未碰)。
- **di2**:激进化(9 changed/7 added/2 removed),复刻 89.x 段新增模式;terminatedBy=failed(4 轮耗尽、3 patch 累计为产出,协议内合法)。

即 **A2-r1 一次迭代吸收了普通臂 r1+r2 两代的有效操作**。

### 8.3 战绩(每组 36 局 = 9 cell × 4,全部复用官方批配置的 per-cell seedBase 配对)

| 对位 | A2-r1 | 对照 | 判定 |
|---|---|---|---|
| vs ds@r0(链批式) | **75.0%**(27-9) | normal-r1 72.2%(26-10,官方批) | +2.8pp(n=36,噪声内) |
| **vs normal-r1(决定性 A/B)** | **75.0%**(27-9) | — | **二项 p≈0.004,显著胜** |
| vs qwen@r0(跨对手泛化) | 58.3%(21-14-1) | normal-r1 61.1%(22-14,本实验补跑) | -2.8pp(噪声内) |

A/B 细化:9 cell 中 4 cell 的 normal-r1 对手树与 r0 规则逐字节相同(普通 r1 未触及那些层→对局逐局一致,机制正常非 bug);5 cell 对手确有差异的局里 A2-r1 仍 13W-7L(65%)。

### 8.4 A2-r1 归因(108 局证据,脚本 `.tmp/a2-iter/a2r1-attribution.mjs`)

- **死规则处理**:di0 的 general:global:1 移除后 thenMiss 51→0 无副作用;di2 的同名规则重写后 thenMiss 72→49(仍 0 hits,危害减小未救活)。
- **复刻成功率**:di1 thenMiss 修复批 7 条全部再次归零/降(single:1:global:30 hits 5→20、global:9 hits 5→25);复刻新增全部激活(401=20 hits、200=11 hits、56=21 hits)。
- **新增激活率**:9 条新增 7 条激活;唯二死新增(general:global:89.5/89.75)恰是注记点名警告过的——**模型复犯了注记里的反面教材**,注入不是万能。
- **fallbackRate 三卡组全降**:11.0→9.2 / 19.0→15.1 / 17.0→15.6(对照:普通 r1 为 9.7 / 17.8 / 17.3,A2-r1 全面更低)。

### 8.5 种子稳健性复测(2026-09-10,排除种子过拟合)

同规程换种子(seedBase 官方值 +500000,5 组 × 36 局,含新增的 normal-r1 vs ds-r0 同种子对照):

| 对位 | 种子集1 | 种子集2 | **合并 72 局** |
|---|---|---|---|
| A2-r1 vs ds-r0 | 75.0%(27-9) | 55.6%(20-15-1) | **65.3%**(47-24-1) |
| normal-r1 vs ds-r0 | 72.2%(26-10,官方批) | **41.7%(15-21)** | 56.9%(41-31) |
| **A2-r1 vs normal-r1(决定性 A/B)** | 75.0%(27-9) | 58.3%(21-14-1) | **66.7%(48-23-1),p≈0.003** |
| A2-r1 vs qw-r0 | 58.3%(21-14-1) | 52.8%(19-17) | 55.6%(40-31-1) |
| normal-r1 vs qw-r0 | 61.1%(22-14) | 52.8%(19-15-2) | 56.9%(41-29-2) |

结论:

1. **核心结论存活,非种子过拟合**:A2-r1 对 normal-r1 的直接 A/B 在两个种子集都 >50%(75.0% / 58.3%),合并 66.7%(48-23-1,二项 p≈0.003)——注入臂确实更强。
2. **链批幅度被种子放大**:normal-r1 vs r0 在官方种子 72.2%、新种子 41.7%——**同一对树 30pp 摆动**;A2-r1 vs r0 也 75.0%→55.6%。36 局单 seedBase 链批的点估计不可信(种子内相关性远超二项噪声),正式实验必须多种子集或局数 ×4 以上(附录 A-12)。
3. 合并口径下 A2-r1 vs r0(65.3%)比 normal-r1 vs r0(56.9%)高 8.4pp——注入臂对参照实现的真实改进幅度也更大。
4. 跨对手泛化:两者合并后基本打平(55.6% vs 56.9%)——A2 注入不改善也不损害泛化。

### 8.6 对外代际对手检验:A2-r1 / normal-r1 vs qwen@r1(2026-09-10)

新种子(seedBase +500000,两组配对同种子)各 36 局:

| 对位 | 官方种子 | 新种子 | 合并 |
|---|---|---|---|
| normal-r1 vs qw-r1 | 50.0%(18-18,官方批) | 44.4%(16-17-3) | 47.2%(34-35-3) |
| A2-r1 vs qw-r1 | — | **44.4%(16-20)** | 44.4%(16-20) |

**A2-r1 对 qwen@r1 与 normal-r1 完全打平(44.4% = 44.4%,配对同种子)**。至此 A2-r1 的优势图谱完整:

| A2-r1 vs | A2-r1 胜率 | normal-r1 胜率(同口径) | 差 |
|---|---|---|---|
| ds-r0(自家参照实现) | 65.3% | 56.9% | **+8.4pp** |
| ds-r1(直接 A/B) | 66.7% | — | **胜,p≈0.003** |
| qw-r0(外部) | 55.6% | 56.9% | ≈0 |
| qw-r1(外部,已进化) | 44.4% | 44.4%/47.2% | ≈0 |

**A2 注入的优势集中在自家谱系**(注记内容就是 ds 自身规则的归因——修死规则、复刻有效改法,对"还留着这些毛病的兄弟树"天然克制),**对外部对手无增益**。机理自洽:注记是"自己树"的体检报告,不含对手信息。另外注意 qwen@r1 比 qwen@r0 明显难打(ds 方胜率 55.6%→44.4%),qwen 的 r1 演进对外有效。

### 8.7 结论与局限

1. **A2 注入有效且稳健,但优势域明确**:直接 A/B 合并 66.7%(p≈0.003)胜普通臂、对自家参照实现 +8.4pp;修订质量(归因改善率、新增激活率、fallbackRate)全面占优;一次迭代 ≈ 普通臂两代的修订内容。**对外部对手(qw-r0/qw-r1)与普通臂打平**——注入是"自家谱系内的反思加速器",不提升外战强度。
2. **跨对手泛化未见提升**(合并 55.6% vs 56.9%)——链批优势部分来自对 r0 自身弱点的针对性,与 §6 的发现一致。
3. **局限**:单 seed 单次 reflect(未测注入方差);注入内容含"未来信息"(r1/r2 结局),属知识注入臂而非公平同信息对照——这正是实验目的,但结论表述应为"A2 归因可作为反思加速器",而非"反思算法改进"。
4. 产物全部在 `.tmp/a2-iter/`(portfolios/battles/battles-seed2/configs*/logs/notes + 各脚本),锦标赛树零污染;`--note-file` 通道与 di 注记模板可直接用于正式实验。

## 附录 A:机制级待修发现(非测试项,仅记录)

1. **digest 截断对非对齐行失效(hy3 自锁根因)**:`evidence-extract.ts:473-486` 只删对齐行;方案 A = 按规则键分层抽样闸 `--digest-max-lines-per-rule`(约 40 行,实测可压到 113~138K tokens)。hy3 弃测后优先级降低,但对任何小输入窗模型仍是护栏。
2. ~~回放断言空转~~ **回放断言 no-target = engine-only 臂的设计内行为(2026-09-10 根因查明,非 bug)**:断言目标集 = 「eval 回算中 `blunder===true` 且参照实现回放时由该 ruleRef 首条匹配」的决策点(plan-replay.ts:351-358, :455-463);两轮锦标赛全部 reflect 走 `--evidence engine-only`,eval 读取被整体门控(plan-replay.ts:118-128)→ blunder 恒 undefined → 目标集恒空 → 恒 no-target。`plan-prompts.ts:74-80` 的 PATCH_ENGINE_ONLY_NOTE 本就声明「属预期而非修订无效」且实际注入了 reflect prompt。机制健康性已实证(真实回放管线跑出参照实现首条匹配 66/46/226 次,树-证据-代际配对逐字节正确)。**改进方向**:engine-only 臂换用引擎侧目标集(trace 自带 matchedRule/thenMiss/threat → target = 该规则首中且 thenMiss 非空或 threat.lethal 的点),或把 status 改写为 `no-eval` 以免误读;falsifiableClaim 的机检目前由 §7 的 A2 规则级归因承担。
3. **revise 错靶**:patch 协议按 `layer:scope:priority` 定位且允许只交 `when`,跨层同 priority 时 LLM 误判会产出 when/then 错乱规则(本轮改坏 4 棵树的实例在案)。修复方向:revise 强制回显 `then`,或校验 when 的 `self.active.defId` 与 then 技能归属一致。
4. **reason 字段含义漂移**:r1 的 reason 变成修订备忘录,会作为下一轮 reflect 输入,注意污染。
5. **archive 在有符号链接的平台上对证据相关 pair 永久失效(本轮新增,优先级高)**:`collectEvidenceSymlinksIntoBattles` 只要发现 evidence 树里有符号链接指向本 pair 就整 pair 跳过。smoke-3m 的 6 个 r0 pair 各有 108 条 symlink(共 648),因此 r0 代**没有** pair 可归档——冷归档在 Windows 开发者模式/Linux 这类能建 symlink 的环境上,对任何「已被 evidence 引用过」的代次等于关闭。方向:①证据侧改为 hardlink/copy(牺牲空间换可归档);②加 `--materialize-symlinks` 显式把 symlink 物化为副本后再归档(删除前完成,fail-fast);③至少在 `status` 里把「被 symlink 锁住的 pair 数 + 可释放体积」显式报出来,别让运维以为没数据可归。
6. **organizer `mentions` 任务在默认 `--max-tokens 16384` 下确定性截断(本轮新增)**:输出被 max_tokens 截断 → `extractJson` 报「输出中未找到括号平衡的 JSON 对象」→ 重试 2 次仍同错(温度 0.2,近似确定性)→ 整任务进 `taskFailures`。本轮在 2 个不同 pack 上复现(40 局 cab pack 侥幸通过、4 局 smoke cell 与 2 局 full pack 失败),`--max-tokens 32768` 后三次全过(31/43/50 条)。方向:默认提到 32768,或对 `mentions` 单独给更大预算;并把 `finish_reason=="length"` 作为一种可诊断错误报出来(现在是笼统的 JSON 解析失败)。
7. **全任务失败时报告违反自己的 schema(本轮新增)**:`organizer-report.schema.json` 把 `tasks` 列为 required 且 `minProperties: 1`,而 `organize-run.ts` 在所有任务都被隔离时写出 `tasks: {}` → 该类报告**必然**无法过 schema 校验(本轮 `report-full-trace` 实测 INVALID)。方向:schema 放宽为「`tasks` 与 `taskFailures` 至少一个非空」,或失败时省略 `tasks` 键。
8. **citation 校验不查 `game/seq` 在所指文件里是否存在(本轮新增)**:条目校验器只验 `citations[].file` 在证据包白名单内,不验被引的决策点是否真被该文件渲染。本轮 446 条引用恰好全部可定位,但这是**运气**:`fullDigest.txt` 有两种行格式(非 action 决策点带全局前缀 `[game-NNNN seqN …]`,action 决策点只有小节内 `[seqN]`,game 由上层 `## game-NNNN` 隐含),按行做朴素检索会出现假阴性。方向:校验器补一层「file × game × seq 存在性」(注意上述小节作用域),既防模型指向错文件,也让下游工具不必自己实现解析。
9. **`fullDigest` 默认上限只覆盖少数局(本轮新增,人工校准口径)**:40 局的 run 在默认 `--max-lines 2000 / --max-chars 200000` 下**只渲染 6 局**(34 局整局省略),15% 的局有逐局叙事证据。跨局结论不受影响(`outliers.json` 的 runAggregates 对全部 40 局统计,organizer 的机械锚点也都用它),但「逐局重构路线」(practice 任务)的样本面比预期窄得多。要覆盖全量需抬到约 `--max-lines 12000 / --max-chars 1.3M`,超出 organizer 的 prompt 预算——所以 practice 任务实际上总是长在 6 局上,值得在任务描述里写明。
10. **`evolve --round 0` 静默空跑**(2026-09-10 §6 新增):`--round 0` 对 evolve 无意义(r≥1 才有反思),但当前实现把 rounds=[0] 后全部因 manifest tag 不匹配而**静默跳过**、exit 0、无失败记录——操作者会误以为跑过了。方向:evolve 对 roundFilter<1 显式报错。
11. **代际谱系(parentPlanId)口径**(2026-09-10 §6 新增,存量行为):patch 链式追加后 r(N) 树的 `parentPlanId` 指向前一**中间树**(最后一次 patch 前),不是 r(N-1) 树;跨代谱系应以 `reflect.replay-report.r<N>.json` 的 `basePlanId` 为准。若工具/文档按「parentPlanId = 上一代」解读会误判谱系断裂。
12. **36 局单 seedBase 链批点估计不可信(2026-09-10 §8.5 新增,优先级高)**:同一对树(normal-r1 vs ds-r0)在官方种子集 72.2%(26-10)、偏移种子集 41.7%(15-21)——30pp 摆动,远超二项噪声(±7pp),说明同一 seedBase 派生的 36 局结果高度相关,单种子集链批只能当方向性参考。A2-r1 vs r0 同样 75.0%→55.6%。**正式实验规程**:每对位至少 2 个独立种子集(或 gamesPerCell ×4),报告合并值;种子集间差 >15pp 时只报区间不报点值。对锦标赛既有结论的影响:§6 的链批 72.2%/63.9%/50%/58.3% 均应视为种子上偏样本,真实改进幅度更可能接近合并口径(56.9% 量级)。
13. **spin-top 扩样校准(2026-09-10 新增)**:用 r2 树做卡组级 6 agent({ds,qw}×3 卡组)全 round-robin 扩样——**含同模型卡组互搏**(循环检测的必要边,无同侧边不成三角环,锦标赛赛程从未产生过),30 有向 cell × 16 局 + 池化锦标赛 r2 cross 72 局 = 552 局(15/15 对,32-40 局/对;产物 `.tmp/spintop-deck/`)。结果:①传递占比从 n=8 的 11.9% 升到 **33.7%**(bootstrap CI [11.6%,57.3%]),**cyclicClusters 仍为空**——66% 循环占比是噪声残差不是真循环;②全部 agent transitive 可排序:ds/d2 > qw/d2 > ds/d1 > qw/d0 > ds/d0 > qw/d1(qw/d1 唯一显著为负,-6.3% CI [-11.0,-1.4]);③Nash 混合 = qw/d2 43% + ds/d2 34% + ds/d1 23%(非单主宰);④最大偏移是同模型内战 qw/d0 vs qw/d1 = 72%;⑤手工可找到一个弱环(ds/d0 > qw/d0 57% > qw/d1 72% > ds/d0 55%)但低于聚类显著阈。**结论:当前树池在卡组级基本传递、强度差小(多数对 41-61%),标量评级合法;卡组级循环检测的样本量门槛 ≈30+/对,n=8 的锦标赛默认格只能当占位。**

## 附录 B:相关文档指针

- 候选制单对话 A/B 复测与「候选-挑选是否额外获取判断力」预留问题:`2026-09-09-candidates-single-session-ab.md`
- 分桶并发设计与实施:`2026-09-09-tournament-per-provider-llm-concurrency.md`
- 锦标赛实现规格:`2026-09-05-impl-spec-1-tournament.md`(§4.7 pipeline)
