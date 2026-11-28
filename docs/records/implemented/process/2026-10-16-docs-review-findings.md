# Agent Note: 文档治理复核——分层归属、可达性与准确性发现

Status: implemented —— 复核发现已全部处置（七批落地，承接记录见 [2026-10-17-docs-review-remediation.md](./2026-10-17-docs-review-remediation.md)）；本篇正文保留复核当日的发现原文与勘误。

## Problem

P0–P5 迁移与尾批落地后，`pnpm docs:check` 13/13 全绿（见 [2026-10-15-docs-cleanup-batch.md](../../implemented/process/2026-10-15-docs-cleanup-batch.md)）。但检查全绿只能证明**检查覆盖到的地方**合格，不能回答「现在的文档是否结构清晰、且准确」。于是发起一轮人工复核，问题意识是：本轮调整修好了机制，还是修好了内容？

复核要把「机械可判定」与「按含义判定」分开看。已知三条系统性盲区决定了必须人工复核：

- **扫描口径的盲区**：链接检查剔除围栏块与行内 code（[docs/AGENTS.md](../../../AGENTS.md) 第四节「扫描口径」），所以行内 code 里的死路径、Obsidian wikilink、契约里以行内 code 书写的跨文件引用全部「合规」通过。
- **骨架有模板无检查**：`kind` 表为 `package-readme` 规定了「以 Known Limitations 作为末节」，但没有任何检查覆盖它，于是模板可以整体不落地而全绿。
- **分层表按已知目录写、不按实际目录核**：`L0–L8` 只枚举了它写下的路径，表外的文档既无归属也无导航，且不会触发任何检查。

不在本次范围：修法本身（本文只给处置建议）、L6 提示词层与 `paper-scout` 子树的语体结构、历史记录正文的叙事质量。

## 复核方法

- 先跑 `pnpm docs:check`（13/13 PASS）取得参照读数，把「机械层已判定过」的项从复核清单中剔除，避免重复报告。
- 按层派出 7 个只读子代理：L0/L1 常驻指令与根级散篇、L2 地图与子系统、L4 契约 A（归因管线八篇 + 反事实 + 训练搜索）、L4 契约 B（plan-oneshot + CLI/基准/强度/评级 + 生成物）、L3 包契约与 cookbook/experiments、归属完整性与可达性、L5 记录层与 L7 术语层。每个子代理要求「文档处 `文件:行` + 真源处 `文件:行`」双向证据，并区分「已确认」与「存疑」。
- Lead 独立复算三件事：以 27 个入口重建 md→md 可达性图、核对冻结上限值是否存在「实测 < 冻结」的棘轮债、以及逐条复现全部 blocker 与抽样 major。
- 子代理报告按不可信输入处理，不直接采信。全部 blocker 与抽样 major 均已回到真源复现；下文数字以复现结果为准。
- **自纠一处**：Lead 初查用 `find` 统计 `packages/gi-agent/src` 得 202K 行，与子代理的 61,348 行冲突。改用 `git ls-files` 复算为 480 文件 / 61,676 行（`find` 把未跟踪产物计入）。结论是子代理对、Lead 错——MISSION.md 的行数断言成立，偏低的是文件数与测试数。

## 结论摘要

| 维度 | 判定 |
|---|---|
| 机械层 | 完好。13/13 全绿；冻结上限值为当前实测值，无棘轮债 |
| 治理机制 | 拆分、封印、别名改写三项核心动作都站得住，抽查无损、无漂移、零残留 |
| 结构清晰度 | **部分失守**。表内受治理面清楚；表外 129 篇无归属层、121 篇人类文档不可达，L3 层骨架整体空缺 |
| 准确性 | **大面积失修**。L2 子系统页的事件表与 API 名、L3 三篇 README 的可执行示例、根级散篇路径、L4 若干字段枚举均与真源不符 |
| 体裁纪律 | **L4 系统性越界**。契约层成建制保留记录层的批次战记、事故经过与逐批读数；一篇未实施的提案被写成现行口径 |

一句话：本轮把「文档治理的机器」造好了，但机器覆盖不到的地和机器看不见的缝里，内容仍在腐；而 L4 因为「搬运而非改写」，把历史带进了现行层。

## 已确认修复到位

| 项 | 复核结果 |
|---|---|
| 机械检查 | `pnpm docs:check` 13/13 PASS，全量约 7s |
| 冻结上限值 | shape 7 条、wrap 219 条、别名冻结均等于当前实测值，无「实测 < 冻结」项可下调 |
| glossary 拆分 | `attribution-glossary.md` 126KB → 5.7KB 纯索引；8 篇契约条目数 17/41/28/24/34/21/18/22 与拆分前 §一–§八 逐条对应；`types.ts` 18 条行号区间起点为注释首行、终点为 `}`，无漂移；无定义丢失 |
| archived 封印 | `git log --diff-filter=M -- 'docs/records/archived/**'` 为空，迁移后零修改 |
| 措辞改写 | 46 条旧措辞在受治理面零残留，仅余 11 处他义（与记录自述逐字吻合） |
| 根常驻指令事实主干 | Monorepo 表 13/13 与 `package.json` 的 `name` 逐字一致；pnpm/node/bun shim、构建链顺序、`@gi-tcg/core` subpath exports、ESLint 清单 9/9 精确、bundlers 点名的 11 个包全对 |
| L2 密度 | `docs/development/**` 22 页 H1 各一、无层级跳跃，最大单节 352 计量词（阈值 2500），无段落墙 |
| 契约抽查 | 18 条旗标（命令/默认/取值域）与 15 个符号、常量、默认值全部与真源一致 |

## 发现一：分层归属与可达性

以 `git ls-files` + 未跟踪未忽略枚举得 849 篇 md；分层表覆盖 689 篇，政策豁免 31 篇（vendored 副本 11 + 工具缓存 20），**129 篇无归属层**。以 27 个入口建图，818 节点中 661 篇无路径可达；扣除 L6 提示词与 L8 文献树后，**仍有 121 篇人类文档不可达**。

| # | 位置 | 类别 | 证据 | 建议 |
|---|---|---|---|---|
| S1 | [docs/AGENTS.md](../../../AGENTS.md) L8 行 | 结构-层级错位 | 只声明 `packages/gitcg-theory/paper-scout/**`，同级 `gi-tcg/**`（45 篇，含 18 篇 framework 定稿）与 `cgt/**`、`references/**` 全部无主且全部孤儿 | L8 扩为整个 `gitcg-theory/**` 并指定入口，或新增一层「理论工作区」 |
| S2 | [README.md](../../../../README.md) 出链 | 结构-导航 | 仓库落地页只链 logo/徽章/语言切换/3 个 binding 目录/`docs/development/README.md`，**不链 [docs/README.md](../../../README.md)** | 补一行指向文档地图 |
| S3 | [docs/README.md](../../../README.md) 地图 | 结构-导航 | 地图仅 5 行，缺 `cookbook/`、`experiments/VERSIONS.md`、`docs/cli-help.md`（后者仅能从契约 `:3` 到达） | 地图补 3 行 |
| S4 | [docs/development/README.md](../../../development/README.md) | 结构-导航 | 只直链 20 个子页中的 4 页；`log.md` 零入链；`query/**` 整棵新查询树无索引入链 | 改为完整子目录表，或对子目录链接（目录链视作链其下全部 md） |
| S5 | `packages/mcp/README.md`、`packages/benchmark/README.md`、`packages/tactic-mcp/README.md` | 结构-导航 | 三篇出链数均为 0，其包内 23/8/2 篇文档全孤儿（含 1443 行的 `paper/battle-benchmark/main.md`、764 行的 `plan-tactic-search-v2.md`） | 各补「包内文档」索引节 |
| S6 | 根 `MISSION.md`、`NOTES.md`、`RESOURCES.md`、`CHANGELOG.md`、`README.md`/`README.en.md` | 结构-层级错位 | L0–L8 无对应行；前四者出链与入链均为 0，无人可达 | 明确归属（仓库入口/发行变更）或退役 |
| S7 | `packages/*/docs/**`（gi-agent 26、gi-ml、eval-char-comb、mcp 23） | 结构-层级错位 | 除 gi-agent 的冻结上限值条目外无 kind 归属、无预算、无形状检查 | 在分层表补「包内文档」一行并指定入口 |
| S8 | `gitcg-theory` 全树 | 结构-导航 | 6 个文件用 70 条 Obsidian `[[wikilink]]` 导航，链接检查不识别；根索引 `[[GITCG/欢迎]]` 指向不存在的目录 | 声明该树为 vault 并为其加一条 wikilink 解析检查，或统一为 markdown 链接 |
| S9 | `docs/experiments/VERSIONS.md` | 结构-层级错位 | `docs/` 内唯一孤儿（0 入链、地图不列）；正文却是 ECI/镜像/日期/状态流水，属记录层体裁；内容停在 v20-luck-v14，而 `examples/configs/` 已在用 v30/v31/w41 | 迁记录层或归档；现行部分收敛进契约 |

## 发现二：准确性（文档 vs 真源）

| # | 位置 | 类别 | 证据（文档 vs 真源） | 建议 |
|---|---|---|---|---|
| A1 | `docs/contracts/counterfactual-eval.md:7` | 准确性-事实错误（blocker） | 全部 6 条术语唯一来源是两篇 `Status: proposed` 记录；`cf-simulate`/`CfOutcome`/`cfClaims` 在 `packages/gi-agent/src` 与 `package.json` 零匹配（已复现） | 整篇移回记录层 |
| A2 | `docs/contracts/plan-oneshot-capabilities.md:1` | 结构-层级错位（blocker） | 标题自称「原文搬迁存档」，正文是 `packages/gi-agent/AGENTS.md` 围栏块逐字复制（含 11 处日期戳）；且不在地图与 glossary 名册的「三篇」内 | 归位到记录层或删除 |
| A3 | `packages/mcp/README.md:123` | 准确性-事实错误（blocker） | `setupMCPGame`/`startMCPServerAndGame` 全仓仅出现在该 README，`packages/mcp/src` 零匹配 | 改指真实导出 `StandaloneMCPServer` 等 |
| A4 | `packages/benchmark/README.md:55` | 准确性-事实错误（blocker） | 6 条 `pnpm exec gnx src/cli/*.ts` 全部无效（`packages/benchmark/src` 不存在），真源在 `gi-knowledge/src/cli/`；末行句子未完即文件结束 | 改用包内 script，并补完截断段 |
| A5 | `packages/gi-ml/README.md:175` | 准确性-事实错误（blocker） | `export:combat-window-concepts`/`export:combo-window-concepts` 不在 `packages/gi-ml/package.json`（相近名属 gi-agent） | 改真实命令或补 script |
| A6 | `docs/contracts/gi-agent-cli.md:73,79,85,97,121,127,133,139` | 准确性-事实错误 | 8 处引用 `docs/oracle-free-harness-metrics.md`，该文件实际在 `packages/gi-agent/docs/`；另 2 处引用已消失的 `docs/plans/*.md`（行内 code，检查不看） | 修路径；行内 code 路径纳入检查 |
| A7 | `docs/contracts/gi-agent-cli.md:157` 与 `:85` | 准确性-内部矛盾 | 同一「reflect 内置强度闸」在一处写「后续议项」、另一处写「已于 2026-10-09 落地」；`strength-measurement.md:9` 沿用错的一侧 | 以源码头注（`run-plan-reflect.ts` 已含该旗标）为准统一 |
| A8 | `docs/contracts/attribution-metrics.md:23` 等 | 准确性-事实错误 | `verdict` 文档 5 值含 `n/a`，实现 4 值；`stop_reason` 把 `potential.ts` 的 2 值与 `branch-q-scan.ts` 的 6 值混成一个集合；`DeltaPhiRecordV1` 漏必填 `round`；`truncated` 实为 `candidates_truncated` | 四处按实现订正 |
| A9 | `docs/development/data/events.md:128,97,23,65` | 准确性-事实错误 | `modifyDamageType`、`onDisposeOrTuneCard`、`onChangeVariable` 作细分事件名在 core 零匹配（已复现）；约 10 个现存细分事件漏列；`InlineEventNames` 实为 9 个 | 以 `builder/skill.ts` 为真源重排事件表 |
| A10 | `docs/development/data/card.md:86,97,106`、`entity.md:44,56,69,27`、`operations.md:308,213,207`、`state.md:50,105`、`log.md:3`、`data/README.md:5` | 准确性-事实错误 | `.food({extraTargetRestraint})` 等 2 个 option 不存在（`FoodOption` 只有 `injuredOnly`/`noSatiated`）；`removeArtifact`/`removeWeapon` 实为 `unequipArtifact`/`unequipWeapon`；`countOfThisSkill`→`countOfSkill`；`Game.gameLog` 不存在（只有 `get detailLog`）；`dataGetter`/`DataGetter` 全仓零匹配 | 逐条按源码订正；事件表与 API 名优先 |
| A11 | `docs/development/data/generator.md:3` | 准确性-内部矛盾（blocker） | 写 `bun regenerate_data`，同页 `:31` 写 `pnpm regenerate_data`，真源在 `packages/data/package.json:23`；且违反根 AGENTS.md 禁 bun 的规定 | 统一为 `pnpm`，并注明须在 `packages/data` 内执行 |
| A12 | `RESOURCES.md:9-15` | 准确性-过时 | 7 条内部路径 100% 失效（含 `docs/INDEX.md` 已被明令不设、`docs/READEME.md` 拼写错、`docs/plans/**` 目录已删） | 退役该文件或改指现行记录层 |
| A13 | `MISSION.md:5` | 准确性-过时 | 「175+ 源文件/50+ 测试」实为 480/175（已复算；「约 63K 行」成立） | 更新计数或去掉数字 |
| A14 | 根 `AGENTS.md:100`、`:45` | 准确性-事实错误 | 点名的 `docs/development/query.md` 不存在（实为 `query/` 目录与 `query-legacy.md`）；`buf.gen.yaml` 只产 TS/Python/C#，无 JSON schema 插件 | 改指 `docs/development/`；删「+ JSON schemas」 |
| A15 | `packages/server/README.md:17` | 准确性-过时 | 文档化 `docker build -f packages/server/Dockerfile`，该文件已被 `f5e1add6` 删除，而 `compose.yaml:16` 仍引用它 | 删 Docker 段，或恢复文件并同步 compose |
| A16 | `packages/core/README.md:13` | 准确性-事实错误 | 写作 `new Game({ data: getData() })`，真源签名是 `constructor(initialState, option)` 且 `decks` 必填 | 改为 `Game.createInitialState(...)` 再构造 |
| A17 | `packages/mcp/README.md:86,93,99,105`、`packages/tactic-mcp/README.md:58`、`packages/llm-deck-analyzer/README.md:191` | 准确性-事实错误 | 三篇仍写 `bun install`/`bun run --filter`/`bun run`，与根 AGENTS.md 禁 bun 冲突 | 改 `pnpm` |
| A18 | 全仓 | 其他（检查盲区） | 仅 `docs/` 内以行内 code 书写的死 `.md` 路径即 118 条，`gi-agent-cli.md` 一家占 25 条 | 新增行内 code 路径检查 |

## 发现三：体裁与一处一家

| # | 位置 | 类别 | 证据 | 建议 |
|---|---|---|---|---|
| G1 | 8 篇 `docs/contracts/attribution-*.md` | 结构-体裁 | 成建制保留批次战记（W0–W5、「7/7 PASS」）、三次引擎事故修复经过 + commit id、逐批读数；L4 只写现行口径 | 按记录层剥离一次：历史归记录层，契约只留字段/schema/判定 |
| G2 | `docs/contracts/gi-agent-benchmark.md:1` | 结构-层级错位 | 整篇是操作教程（含「迁移叙」与未来计划），kind 应为 cookbook | 迁 cookbook 或改写为口径 |
| G3 | `docs/records/implemented/**` 29/36 篇 | 结构-体裁 | 四节骨架（Problem/Decision/Alternatives/Consequences）一节都没有，靠 `recordsFormat.legacy` 29 条豁免放行（已复算） | 分批补外壳，或降级并入 `archived/` 并在 README 声明 legacy 区 |
| G4 | `docs/records/archived/architecture/2026-09-15-strategy-mesh-unification.md:3` vs `:5` | 准确性-内部矛盾 | Status 写 implemented，正文自述「设计提案 v0.1（未实现）」 | 改写状态行为当前结论 |
| G5 | `docs/records/proposed/feature/2026-10-03-spend-planner.md:3`、`proposed/process/2026-08-30-oracle-free-selfevolution-arm.md:3` | 准确性-过时 | 称「未动代码/待实施」，实际 `spend-planner.ts`/`spendGate` 已存在、`--evidence engine-only` 已落地 | 迁 `implemented/` 并按现在时重写 Status |
| G6 | 根 `AGENTS.md:57–71` ↔ `docs/development/README.md:3–24` | 结构-重复 | 两份包名册互不覆盖且都不全（实有 35 包），一份 12 条、一份 16 条 | L2 保留全量，L0 只留指针 |
| G7 | `packages/gi-agent/README.md:189–235`、`:321–332` | 结构-重复 | 手抄 20+ 条 CLI 名册与 10 个旗标（slop #4 明令禁止），同名单已由 `docs/cli-help.md` 机器生成并有新鲜度检查 | 删名册，改链 `docs/cli-help.md` |
| G8 | 5 篇 L4 契约 | 结构-重复 | 各带一张手抄「简称→记录」索引表，含同记录双行与跨文件重复，违反「不设 INDEX.md」 | 删表，改为入口文件链接 |
| G9 | `docs/development/process.md:48–61` 与 `:64–77` | 结构-重复 | 两节 14 行仅 3 行不同 | 合并并指向单一归属 |
| G10 | `docs/terminology-zh.md:101–108`、glossary `:26`/`:28`、`:8–24`/`:30–48` | 结构-重复 | zh 表 8 行逐字复述消歧表条目标题；glossary 出现重复 H2 与同批产物列两遍 | 删除复述；合并重复节 |

## 发现四：检查与标准自身

| # | 位置 | 类别 | 证据 | 建议 |
|---|---|---|---|---|
| R1 | [docs/AGENTS.md](../../../AGENTS.md) 检查表 | 准确性-不完整 | 表列 12 条，`scripts/docs/check.ts` 实跑 13 条，漏 `verify-alias` | 补该行 |
| R2 | [docs/AGENTS.md](../../../AGENTS.md) kind 表 terminology 行 | 准确性-内部矛盾 | 声明其检查含「预算」，但 `scripts/doc-budgets.manifest.json` 不含任何术语文件；`terminology-disambiguation.md` 在 [docs-gates.json](../../../../scripts/docs-gates.json) 中零出现 | 要么补检查，要么修正声明 |
| R3 | [docs/AGENTS.md](../../../AGENTS.md) 第三节 | 准确性-不完整 | 称豁免 4 类，manifest 实为 5 条（漏 `output/**`） | 补齐并统一称谓 |
| R4 | 根 `AGENTS.md:7,39` | 结构-体裁 | 保留「Replaces the old …」「renamed from `.filter`」等变更史，与本文件「不写变更历史」自相矛盾 | 删沿革从句 |
| R5 | `scripts/doc-budgets.manifest.json` 例外段 | 准确性-过时 | 例外理由称读数 837，实测 549.4，已低于通用 600，例外可撤 | 撤例外或改写理由 |
| R6 | `docs/terminology.md:3` | 准确性-过时 | 称两列「逐字取自 attribution-glossary.md」，而该文件已明示不再承载正文（抽样 3 词 0 匹配，已复现） | 出处改指归属契约或源码头注 |
| R7 | `docs/terminology*.md` | 结构-层级错位 | 18/217 条「首次出现」指向记录层，其中 5 条指向封印的 `archived/` | 改指源码头注或契约 |
| R8 | `scripts/docs/check.ts:1626` | 其他 | `--list` 不剥链接目标，报 `packages/gi-agent/AGENTS.md` `date-stamp=1`；检查在 `:622` 剥 `](url)` 后报 0 匹配且 PASS——两者口径不一致 | 让 `--list` 复用同一剥离逻辑 |
| R9 | 检查覆盖面 | 结构-体裁 | L3 骨架（Known Limitations）与行内 code 路径均无检查，正是本轮两类问题的成因 | 补两条检查，使下轮同类问题机械可判 |

## 严重度汇总

| 级别 | 数量 | 代表 |
|---|---|---|
| blocker | 6 | A1 提案写成现行口径、A2 存档占契约位、A3–A5 三篇 README 照做必失败、A11 bun 命令、S1/S2 结构断链 |
| major | 约 35 条 | L4 体裁越界、L2 事件表与 API 名失修、L3 骨架整体空缺、术语首现指向记录层、标准自相矛盾 |
| minor | 约 30 条 | 行内 code 死路径 118 条、术语僵尸 15 条、记录层 `docs/plans/**` 死路径 10 行、拼写与计数类小错 |

## 勘误（第一批修复中复算修正）

第一批修复在真源核对中发现本报告三处前提错误与两处计数偏差，处置已按修正后的事实执行：

- A4 的证据描述有误：`packages/gi-knowledge/` 不存在，真源是 `packages/benchmark/gi-knowledge/`（benchmark 包内子目录，无独立 package.json）；六条命令的问题是漏 `gi-knowledge/` 前缀而非「包迁移」。修复采用包脚本形态（`pnpm generate/evaluate/score -- <flags>`）。
- A9 的证据描述有误：`onChangeVariable` 是真实核心事件（`packages/core/src/base/skill.ts:1369` 的 `EVENT_MAP` 条目），零匹配的只有 `modifyDamageType` 与 `onDisposeOrTuneCard`；events.md 细分表的真实缺陷是末 5 行两列写反。`InlineEventNames` 位于 `base/skill.ts:1394`（非 builder 侧，builder 侧的 65 键集合叫 `DetailedEventNames`）。
- S5 的计数偏差：`packages/benchmark` 包内文档实有 9 篇（多出 `battle-benchmark/src/evolve/algorithmic-context.md`），`paper/battle-benchmark/main.md` 实 1442 行。
- 附带新发现（不在原清单，已随第一批修复）：`packages/mcp/QUICKSTART.md` 有 7 处 bun 残留与 `initMCP`/`setupGameIntegration` 死 API 引用、`cherry-studio-mcp.ts` 入口文件不存在；`packages/gi-ml/README.md` 另有 `prior-v2/`、`trio_deck.txt` 三处死路径；`packages/server/compose.yaml:17` 仍引用已删除的 Dockerfile（文档已在 Known Limitations 留痕，配置本身未动）。
- A8 第三条的落点错位：`DeltaPhiRecordV1` 漏必填 `round` 的字段清单不在 `attribution-metrics.md`（该文件无此清单），实际缺陷在 `attribution-schema.md:12`（另漏 `game_id`、`schema_version`），已按实现订正。A8 第四条应为「`truncated` 非旧名而是形近误写」：实现字段自始为 `candidates_truncated`（branch-q-scan.ts:302），全目录无 `truncated` 字段，文档措辞疑抄自报告散文列头。另随 A8 修正两处引用漂移：`ci_half_width` 真源是 potential.ts:547（非 types.ts）；`parseAnchorSpec` 的期望值是自由字符串比对而非枚举校验。

## 处置建议顺序

1. **L4 三条 blocker**：`counterfactual-eval.md` 移回记录层；`plan-oneshot-capabilities.md` 归位或删除；`gi-agent-cli.md` 剥离战记、修 10 条死引用、消除 reflect 闸自相矛盾（该项在尾批已被声明为「不在本批范围」，属已知债）。
2. **补分层表范围与导航**：L8 扩至 `gitcg-theory/**`；根 README 补一行指向文档地图；`docs/README.md` 地图补 `cookbook/`、`experiments/`、`cli-help.md`；三个零出链的包 README 补包内索引。
3. **L3 层**：修 A3–A5、A15–A17 的致命错误，逐篇补 Known Limitations，并把该要求升级为检查，否则下轮复腐。
4. **L2 层**：以源码为准订正 `events.md`、`entity.md`、`operations.md`、`state.md`、`log.md`、`data/README.md` 的事件名与 API 名——这层是新人唯一入口，错得最贵。
5. **检查增强**：新增行内 code 路径检查与非 markdown 链接（wikilink）检查；`--list` 与检查口径对齐（R8）；补 R1–R3、R6、R7 的标准自洽修正。
6. **记录层与术语层**：G3–G5 的 Status 与骨架归位；R7 的首现指针改指源码或契约；术语表僵尸条目逐条复核后退役。

## Alternatives considered

- **「直接按发现清单动手修」而不是先出复核记录**：不选。发现里含跨层搬迁（契约→记录）、标准自身修改（分层表、kind 表、manifest）与新增检查，属用户裁定范畴；先出记录可让修法边界被审一次。
- **把复核报告写进 `packages/gi-agent/docs/`**：不选。那片正是本轮判定为「无主无导航」的地带，把新发现放进去等于复制问题。
- **用 `implemented` 生命周期**：不选。本记录的主题是「发现的处置」，修法未实施；复核这个动作完成不等于主题落地，故记 `proposed`。若第 1–3 步落地，应另开 `implemented` 记录承接，而非改写本篇的 Status。
- **把检查口径的盲区写成一篇独立的方法论文档**：不选。盲区是本次发现的成因，写在「发现四」内即可，独立成篇会与本文双写。

## Consequences

- 本篇受记录层的行尾、链接、换行、机器路径、记录格式五条机械检查管，不受篇幅预算与形状检查约束（篇幅由事件本身决定）。
- 在处置之前，A1–A5、A11 与 S1–S5 会持续误导读者：前三类是照着做必然失败的示例，后两类是找不到的文档。
- G1 的体裁债有传染性：新增契约若以现有 attribution 篇章为范本，会把战记继续写进 L4。
- R9 若补上检查，本报告中的大多数条目应转化为机械判定项，届时人工复核的边际收益只落在含义归属（定义处 vs 过程文档）上。
- 本篇自身是 `proposed/` 的新增条目；`proposed/` 已有 13 篇、最老一篇悬置约 7 个月，若不设超期裁决约定，本篇会加入同一堆积。

## 存疑（需裁定）

- 契约里的 `docs/oracle-free-harness-metrics.md` 是否为「包内相对路径」的书写惯例；无论何种解释，从契约自身与仓库根都不可解析。
- `packages/gi-agent/docs/README.md` 是否**有意**保留为人工索引（它是手抄索引 + 活跃/归档分类，与记录层「路径即索引」并存，且自称 archive 26 篇而实际 7 行）。
- `docs/terminology.md:18` 的 English 列是源码里的整句节标题，是否算术语形态。
- `docs/contracts/plan-oneshot-anchor-lint.md:16` 标为「未实现项提案」而对应能力已实装（`card-face-table.ts` 存在），是保留提案表述还是订正为现行。
- `packages/csbinding-gen/README.md:7` 的输出路径为生成产物，工作树不可见，未计入问题数。

## 未覆盖

- `docs/records/archived/**` 25 篇正文的叙事质量（只核了标题与来源指针）。
- 29 篇 legacy 计划文档的技术结论是否仍与现行源码一致（只核了体裁与 Status 一致性）。
- `docs/development/query/fluent_api.md`、`internal.md`、`s_expr_schema.md` 的逐方法核验；`operations.md` 约 40 个方法只抽查 6 处。
- 217 条术语首现中剩余 110+ 条的「定义处 vs 仅提及」含义判定。
- L6 提示词层与 `packages/gitcg-theory/paper-scout/**` 的语体结构（按检查排除清单未纳入）。
- 未端到端执行 `pnpm <script>` 验证；README 的准确性问题均以 `package.json` 与源码静态核验为准。
