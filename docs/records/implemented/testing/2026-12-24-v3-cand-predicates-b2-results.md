# Agent Note: 方向五只读公开候选存在性谓词（cand.exists.*）B2 跨卡组固定父代验证结果

Status: implemented — 已完成只读公开候选存在性谓词 cand.exists.*、--v3-cand-predicates 接入与跨卡组 32 次固定父代反思和 E1 CRN 评测

## Problem

[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 的方向五提出只读公开候选存在性谓词 `cand.exists.*`：在策略与意图私有 `handPolicy` 过滤之前，读取引擎本次行动请求给出的合法候选，回答“当前公开候选里是否存在满足指定规格的动作”。该方向需要先证明两件事：一是谓词能否在真实反思中落地为可声明的 DSL 形态，且在旧日志、静态回放或 opening 等缺候选路径上不把“不可评估”误读为 `false` 负样本；二是仅把这些谓词的文档作为选入提示词后，模型是否会声明它们，并在 E1 CRN 评测上带来区别于提示词扰动的可归因收益。

## Decision

按方向五完成 `cand.exists.*` 的封闭 7 形态实现、静态校验与回放不可评估标记、V4 行为身份 `candidatePredicates` 能力、`prompts/candidate-predicates.md` 与 `--v3-cand-predicates` 选入接入，然后执行跨卡组固定真实父代的 32 次反思（4 父代 × 4 重复 × 2 臂）与零模型调用的离线 E1 CRN 评测。本次归档只记录已提交到工作树的实现与 `packages/gi-agent/output/v3-cand-predicates-b2-20261223/` 产物，不改动源码或既有 `output/*` 目录，也未执行 `git commit`。

### 工程实现与校验面

- `packages/gi-agent/src/runtime/plan-oneshot/fields.ts`：`CAND_EXISTS_PATTERNS` 定义封闭的 7 个字段形态（`cand.exists.skill.<id>`、`.kills`、`.killsActive`、`cand.exists.card.<id>`、`cand.exists.switch.<id>`、`cand.exists.anyKills`、`cand.exists.anyKillsActive`），其余形态按 `unknown field` 拒收；`PlanFieldContext` 新增可选 `publicCandidates?: readonly RpcAction[]` 与 `candPredicateReads?: CandPredicateReads`。求值唯一数据面为 `validity === VALID` 的候选动作体与同一动作实例的官方单步 `preview`；`.kills` 认可后台击倒，`.killsActive` 只认敌方当前出战角色。`ctx.publicCandidates === undefined` 时 `resolveCandExistsField` 一律返回 `undefined` 并记 `notEvaluable`，绝不返回 `false`。`candPredicateReads` 仅在被引用时累计 `evaluated` / `truthy` / `notEvaluable` 与 `byField`。
- `packages/gi-agent/src/runtime/plan-oneshot/plan-player-io.ts`：`choosePlanAction` 在每决策点重置 `candPredicateReads`，并把 `rawValidActions`（`action.validity === ActionValidity.VALID`）映射为 `publicCandidates` 注入各层 `PlanFieldContext`；注入点位于 `handPolicy` 过滤与 `diceBudgetGateOf` 预算闸之前，意图私有手牌限制不会反向改变入口条件。trace 仅在 `candPredicateReads.evaluated > 0` 时落该键，未引用谓词的旧计划 trace 形状不变。
- `packages/gi-agent/src/runtime/plan-oneshot/validate.ts`、`fields-lint.ts`、`plan-replay.ts`：`validate.ts` 按 `fields.ts` 同一形态核对技能 / 卡牌 / 角色定义 id 存在性，防止幻觉 id；`fields-lint.ts` 将 `/^cand\.exists\./` 列入时机感知字段（读的是本次行动请求的候选面，天然只对当前拍成立）；`plan-replay.ts` 的静态回放不注入 `publicCandidates`，这些字段恒为 `undefined`，新增 `candExistsFieldsNotEvaluable` 与回放报告中的 `cand.exists fields: N rule(s) reference cand.exists.* — static replay injects no publicCandidates (not-evaluable, NOT zero-match evidence)` 行，使引用规则的零命中不得被读成无效规则。
- `packages/gi-agent/src/runtime/plan-oneshot/evolution/v4-behavior-id.ts`：`ROUTE_A_PLAN_FEATURES` 保持原七项不变的基线，`V4_PLAN_FEATURES` 追加 `"candidatePredicates"`；新增 `V4_CANDIDATE_PREDICATE_PATTERNS`、`candidatePredicateFieldsIn`，并把 `when:cand.exists.` 映射到 `candidatePredicates`。含 `cand.exists.*` 的计划经 `behaviorIdOf` 自动切到 V4 身份参与去重，`v3BehaviorId` 原实现与旧计划哈希不变。
- `packages/gi-agent/src/runtime/plan-oneshot/prompts/candidate-predicates.md` 与 `packages/gi-agent/src/runtime/plan-oneshot/cli/plan-prompts.ts`：新增 opt-in 片段，说明 7 形态、求值点（`handPolicy` / 预算闸之前）、前台边界与不可评估口径。`authorSystemPrompt` / `reflectSystemPrompt` / `buildAuthorSystemPrompt` / `buildCandidatesSystemPrompt` / `authorSystemPromptFor` 等入口增加默认 `false` 的 `candPredicates` 参数，仅在开启时于成品提示词末尾追加该片段；关闭态返回与改动前逐字节相同的字符串（`plan-prompts.test.ts` 以 sha16 基线与 `not.toContain("cand.exists")` 钉住）。
- `packages/gi-agent/src/runtime/plan-oneshot/cli/run-plan-reflect.ts` 与 `run-plan-author.ts`：`--v3-cand-predicates` 进入各自 `KNOWN_*_FLAGS` 与布尔旗标集，未同时给 `--evolution-v3` 时拒绝（reflect 退出、author 抛错），并把 `v3CandPredicates` 透传到提示词构造；`run-plan-rewrite.ts` 不接受该旗标。`v3-sandbox-entrypoints.test.ts` 增加 reflect 与 author 的接线断言及 author `parseArgs` 的缺省 / 拒绝 / 开启三态用例。
- 单测覆盖：`fields.test.ts`、`validate.test.ts`、`fields-lint.test.ts`、`plan-player-io.test.ts`、`plan-replay.test.ts`、`v4-behavior-id.test.ts`、`plan-prompts.test.ts` 与 `v3-sandbox-entrypoints.test.ts` 增加对 7 形态、候选注入位置、缺候选 `undefined`、静态回放不可评估键、V4 能力映射与提示词开关逐字节不变性的用例。

### 实验口径与预检

- 工作区与产物：`packages/gi-agent/output/v3-cand-predicates-b2-20261223/`，报告 `analysis/cand-predicates-b2-report.md`（机器可读 `analysis/cand-predicates-b2-report.json`，漏斗 `analysis/cand-predicates-b2-funnel.json`，逐次读数 `analysis/reflect-runs.json`，预检 `preflight/preflight-report.json`）。
- 4 个固定真实父代（零 `g0`/`r0` 起草费用）：雷狼 `leilang-p1`（`4f82245d4c07`，强，纯 General，无 single 层）、`leilang-p3`（`05b27af7f891`，中段，纯 General）；雷合 `leihe-p1`（`c387f43d597f`，强，含 `singles: [train-water, train-geo]`）、`leihe-p2`（`6d4ee509dd6a`，弱，含同两个 single 层）。封存池 H 未参与设计、运行或评估。
- 单变量两臂与规模：`ctrl`（无新旗标）vs `cand-pred`（仅加 `--v3-cand-predicates`），4 父代 × 4 独立重复（`rep1..rep4`）× 2 臂 = **32 次反思**。公共参数：`v4.0.0`、`deepseek-flash`、`--patch --turns 8 --evidence engine-only --sequence-fields on --option-sequences off --evolution-v3 --stream --v3-sandbox --v3-prob-tool --round 0 --model deepseek-flash --temperature 0.2 --max-tokens 65536`，固定 metric-set / metric-ids 与 seed-pools；每 trial 结算后检查累计估算 CNY，硬上限 **¥25**，实测未触及。
- 预检（`preflight-report.json`，`ok: true`，0 失败）：提示词检查 `offStateUnchanged` / `offStateHasNoCandExists` / `onStateContainsCandidateDoc` / `onStateDistinctFromOff` 全真；候选池检查 `allSevenKnown` / `missingPoolUndefined` / `poolEvaluatesBoolean` / `killsActiveTrue` 全真；4 父代全部通过加载与证据校验。
- 离线 E1 CRN 评测（零模型调用）：按 `behaviorIdOf` 对可执行内容去重，使用正式 `judgeV3Gate` 与 10,000 次 raw-seed 簇 bootstrap（RNG seed 20261222，95% CI）。雷狼：`train`（24 seeds / 48 局，`evolution`）与 `pub-a`、`pub-b`（各 16 seeds / 32 局，`public-ref`）；雷合：`train-water`、`train-geo`（各 24 seeds / 48 局，`evolution`）与 `pub-a`、`pub-b`（各 16 seeds / 32 局，`public-ref`）。

### 成稿率、成本与提示词注入核对

| 分组 | 实验臂 | runs | API calls | prompt tokens | completion tokens | cached tokens | CNY | 非 salvage final | `turn_cap_draft` | failed |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 雷狼 | `ctrl` | 8 | 40 | 3,844,058 | 511,027 | 3,757,440 | 4.4118 | `8/8` | 0 | 0 |
| 雷狼 | `cand-pred` | 8 | 40 | 3,903,280 | 517,020 | 3,690,752 | 4.7088 | `8/8` | 0 | 0 |
| 雷合 | `ctrl` | 8 | 44 | 5,459,567 | 499,985 | 5,252,224 | 4.6247 | `8/8` | 0 | 0 |
| 雷合 | `cand-pred` | 8 | 37 | 4,629,949 | 518,245 | 4,356,480 | 4.8672 | `8/8` | 0 | 0 |
| 合并 | `ctrl` | 16 | 84 | 9,303,625 | 1,011,012 | 9,009,664 | 9.0364 | `16/16` | 0 | 0 |
| 合并 | `cand-pred` | 16 | 77 | 8,533,229 | 1,035,265 | 8,047,232 | 9.5760 | `16/16` | 0 | 0 |

- 全实验 **32/32（100%）** 为非 salvage 有效 `final`，**0 次 `turn_cap_draft`**、0 次 salvage、0 次失败；总计 **161** 次 API 调用、**19,883,131** tokens（输入 `17,836,854`、输出 `2,046,277`、缓存输入 `17,056,896`）、估算总费用 **¥18.6124**（硬上限 ¥25 内；`ctrl` 与 `cand-pred` 仅差 ¥0.5396）。
- 提示词注入核对：`cand-pred` 的 **16/16** 次运行 `reflect.prompt.txt` 均含 `cand.exists` **10 处**，全部为追加的 `candidate-predicates.md` 片段；`ctrl` 的 16/16 次均含 0 处。两臂公共提示词其余部分一致，故本实验是“完整提示词文档是否存在”的单变量对照。

### 四级采纳漏斗

| 层级 | 指标 | `ctrl` | `cand-pred` | 说明 |
|---|---|---:|---:|---|
| 1 声明 | 最终落盘 portfolio 声明 `cand.exists.*` 的 run 数 | `0/16`（0.00%） | `0/16`（0.00%） | 雷狼 `0/8` vs `0/8`，雷合 `0/8` vs `0/8` |
| 1 声明 | 7 形态 × 5 规则层计数 | 全 0 | 全 0 | 形态 `skill` / `skill.kills` / `skill.killsActive` / `card` / `switch` / `anyKills` / `anyKillsActive`；层 `reflexRules` / `intent.entry_when` / `intent.rules` / `global` / `phase` |
| 2 求值 | E1 对局 trace `candPredicateReads.evaluated` | 0 | 0 | 无任何计划携带 `cand.exists.*` 字段 |
| 2 求值 | E1 对局 trace `truthy` / `notEvaluable` | `0 / 0` | `0 / 0` | 求值分母为 0，亦无不可评估读数 |
| 3 改选 | E1 配对比较决策点 / 改选点 / 改选率 | 73,703 / 34,696 / 47.08% | 73,898 / 32,514 / 44.00% | 两臂子代均由普通字段差异产生，与谓词无因果关系 |
| 4 采纳 | 正式 `judgeV3Gate` adopt | `4/16`（25.00%） | `2/16`（12.50%） | 雷狼 `1/8` vs `0/8`；雷合 `3/8` vs `2/8`；eligible 与 all 口径一致 |

- 声明率分母为各臂全部 16 次 reflect 的有效子代；计数覆盖 general 与全部 single 层的 `when` / `entry_when` / `reflexRules` / anyOf 成员。
- `cand-pred` 采纳的 2 个子代为 `leihe-p1.cand-pred.rep1` 与 `leihe-p1.cand-pred.rep3`（均在雷合父代 `leihe-p1`），其 `reflect.prompt.txt` 含谓词文档，但落盘计划同样未引用任何 `cand.exists.*` 字段。`cand-pred` 臂 guard 分布为 `inconclusive×13, public-ref-regressed×1`（`leilang-p3.cand-pred.rep4`）；`ctrl` 臂为 `inconclusive×12`（adopt：`leilang-p3.ctrl.rep2`、`leihe-p1.ctrl.rep1`、`leihe-p1.ctrl.rep2`、`leihe-p2.ctrl.rep4`）。

### 正式 Gate 与 E1 CRN 配对差分

| 分组 / 对比 | `evolution` 合并池 ΔWR [95% CI] | `public-ref` 合并池 ΔWR [95% CI] | 全部参照合并 ΔWR [95% CI] |
|---|---|---|---|
| 雷狼 `ctrl` | `+8.85 pp [2.87, 14.84]` | `+4.30 pp [-1.17, 10.35]` | `+6.25 pp [2.57, 10.31]` |
| 雷狼 `cand-pred` | `+5.99 pp [-0.52, 12.50]` | `+5.66 pp [1.17, 10.55]` | `+5.80 pp [2.29, 9.49]` |
| 雷狼两臂差 `cand-pred − ctrl` | `-2.87 pp [-8.33, 2.60]` | `+1.37 pp [-1.95, 4.69]` | `-0.45 pp [-3.54, 2.57]` |
| 雷合 `ctrl` | `+5.73 pp [0.13, 11.33]` | `+5.86 pp [0.00, 11.91]` | `+5.78 pp [2.13, 9.70]` |
| 雷合 `cand-pred` | `+5.21 pp [0.13, 10.42]` | `+8.59 pp [1.37, 15.63]` | `+6.56 pp [3.45, 9.84]` |
| 雷合两臂差 `cand-pred − ctrl` | `-0.52 pp [-3.78, 2.87]` | `+2.73 pp [-0.59, 6.05]` | `+0.78 pp [-1.56, 3.13]` |
| 合并 `ctrl` | `+6.77 pp [2.59, 11.06]` | `+5.08 pp [0.98, 9.47]` | `+5.97 pp [3.34, 8.78]` |
| 合并 `cand-pred` | `+5.47 pp [1.43, 9.69]` | `+7.13 pp [2.93, 11.52]` | `+6.25 pp [3.86, 8.69]` |
| 合并两臂差 `cand-pred − ctrl` | `-1.30 pp [-4.17, 1.61]` | `+2.05 pp [-0.29, 4.39]` | `+0.28 pp [-1.56, 2.10]` |

三个合并池的配对 ΔWR 差值 95% CI 全部跨 0（`evolution -1.30 pp`、`public-ref +2.05 pp`、`all +0.28 pp`），且 `cand-pred` 臂实际声明率为 0，故该差值只能归因为提示词文档带来的扰动与 4 次重复的采样方差，而非 `cand.exists.*` 谓词的执行效应。`judgeV3Gate` 采纳率 `4/16` vs `2/16` 同样不构成谓词收益证据。

### 核心机理归因

- **提示词已送达但未被沿用**：16/16 次 `cand-pred` 反思均收到含 10 处 `cand.exists` 的完整系统提示词，但 16/16 的最终落盘计划在 7 形态 × 5 规则层上均为 0 次声明，E1 求值与命中均为 0。可见文档存在并不等于模型在改动时愿意把候选存在性作为条件。
- **4/16 次运行在推理中实际讨论了 `cand.exists.*`**：`leilang-p3.rep1`（2 处）、`leilang-p3.rep4`（8 处）、`leihe-p1.rep3`（1 处）、`leihe-p1.rep4`（1 处）。其中两次倾向或明确放弃：
  - `leilang-p3.rep4` 在权衡“是否用 `cand.exists.anyKills == false` 防止防御规则抢先于斩杀手”时写道：静态回放中 `cand.exists.*` 会被求为 not-evaluable，条件因此为 false，该规则在静态回放里永远不触发，`replay diff` 看不出任何变化；它认为这会降低可验证性，于是改为 `opp.threat.lethal + self.active.satied + hand.hasCard` 的现有状态字段组合。
  - `leilang-p3.rep1` 在检查 `general:global:24` 约束缺失时先提出可用 `cand.exists.switch.1402`，随后又因 `reflexRules` 不在可用的补丁操作集合内而跳过，最终倾向改用现有状态字段 `self.characters.1402.alive == true` 替代。
  - `leihe-p1.rep3` 仅以一句 “what about using the `cand.exists` predicates? No.” 自我否决，未展开；`leihe-p1.rep4` 只是在解释费用支付失败时顺口问到 `` `cand.exists`? ``，并未实际考虑声明。
- **可验证性通道是当前显性阻力**：模型把静态回放 `replay diff` 当作修订是否生效的自检面，而静态回放缺少 `publicCandidates`，导致凡引用 `cand.exists.*` 的规则在回放中恒不触发，`replay diff` 对这类修改没有反馈。该盲区在工程上已被正确标为不可评估，但在反思创作闭环里直接抑制了采用意愿；同时现有状态字段（如 `self.characters.<id>.alive`、`opp.threat.lethal`）已能覆盖部分诉求，削弱了迁移动机。

## Alternatives considered

- **在 `handPolicy` 或预算闸过滤之后读取候选**：这会让意图私有手牌限制反过来决定其入口条件，入口是否就绪变成自我循环；改在过滤前注入引擎 `VALID` 原始候选，保证谓词语义是“公开候选存在性”而非“过滤后剩余”。
- **缺候选时把 `cand.exists.*` 回落为 `false`**：会把静态回放与旧日志里的不可评估静默读成负样本，导致规则被误判为死规则；改为返回 `undefined` 并在回放报告里显式列出受影响规则键，保持“不可评估 ≠ 假”。
- **直接修改 `v3BehaviorId` 或在 `ROUTE_A_PLAN_FEATURES` 上追加**：会改变已发布 run 与 H 观测的身份，破坏冻结产物的字节不变承诺；改为在 `V4_PLAN_FEATURES` 追加 `candidatePredicates` 并把新增字段纳入 V4 哈希，旧路径保持原身份。
- **在 B2 中强制要求使用 `cand.exists.*` 或直接进入正式起草**：强制使用会把“模型是否自发采用公开谓词”与“谓词本身的收益”混在一起；本次先测自然采用率。直接起草还需另付起草成本并引入更多方差，固定真实父代反思能隔离这一项改动，后续再补起草态验证。

## Consequences

- **方向五的工程能力已完整落地，但自然采用率为零**：`cand.exists.*` 7 形态、候选注入点、定义 id 校验、静态回放不可评估标记、V4 `candidatePredicates` 能力与 `--v3-cand-predicates` 选入接入均已实现并通过预检；然而在 32 次固定父代反思中两臂声明率均为 `0/16`，E1 求值 / 命中均为 `0/0`，配对 ΔWR 的 95% CI 全部跨 0，本实验不能支持“提供公开候选谓词即可带来胜率提升”的结论。
- **显性瓶颈是静态回放缺少候选面，而非提示词送达失败**：16/16 `cand-pred` 提示词均含谓词文档且 4/16 推理中实际讨论了它，其中 `leilang-p3.rep4` 的放弃理由直接指向静态回放不可评估、`replay diff` 无变化，`leilang-p3.rep1` 则转向现有状态字段 `self.characters.1402.alive == true`。后续若继续验证方向五，必须先消除该盲区：一是在起草态用 `plan:author` 验证，使作者在写计划时即面对谓词且不依赖静态回放自检；二是为 E0 回放补充轻量公开候选快照，让静态回放能给出与运行时一致的 `cand.exists.*` 读数，再复测采用率与配对收益。
- **统计与外推边界**：每个父代 × 每臂仅 4 次独立反思（32 次中 `cand-pred` 16 次、`ctrl` 16 次），模型单一为 `deepseek-flash`，运行时为 `v4.0.0`，卡组仅雷狼与雷合，且仅使用 `ctrl` 与 `cand-pred` 两臂；raw-seed 簇 bootstrap 的 95% CI 只刻画对局种子方差，不覆盖模型采样方差。严禁把封存池 H 纳入本实验或后续外推；现有读数不能外推到其他模型、其他卡组或正式起草环节。
- **关联记录更新**：[2026-12-22-policy-program-form-evolution.md](../../proposed/architecture/2026-12-22-policy-program-form-evolution.md) 保留在 `proposed/` 原路径以维持既有入链稳定，并已回填本次 `cand.exists.*` 实证结果与链接；方向五从“尚无实测”更新为“工程与 B2 已验证、自然采用率为零，待消除回放盲区后复验”。
