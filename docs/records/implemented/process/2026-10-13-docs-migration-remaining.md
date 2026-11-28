# Agent Note: 文档治理迁移的剩余批次（P4 余下与 P5）

Status: implemented —— P5（66 篇迁移 + `verify-records-format`）与 P4 余下（glossary 一至九节拆分 + `verify-terminology`）均已落地，`pnpm docs:check` 13/13 全绿；执行见「P5 执行结果」与「P4 余下执行结果」。

## Problem

批次 P0 至 P4a 已落地（见 `docs/records/implemented/process/2026-10-13-docs-governance-migration.md`），但迁移路线里还有两批没有做，缺了它们，文档治理仍是半成品：

- **P4 余下**：`packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`（126,388 B，12 个二级节、27 个三级节）仍是术语与口径的混合体，尚未按「一个事实一个家」把它的分层体系、度量方法、干预与反事实、计划与宏行动、数据与采样、引擎与日志、产物契约、判读纪律八节归入各口径契约；别名检查 `verify-terminology` 未实现，术语表目前没有维护义务的强制力。
- **P5**：`packages/gi-agent/docs/plans/*.md`（44 篇）与 `packages/gi-agent/docs/archive/*.md`（25 篇）尚未按两轴路径迁入记录层，修复批写记录的常态也未建立；`verify-records-format` 未实现，记录层只有格式约定而没有检查。

## Decision

- `attribution-glossary.md` 的一至八节逐条归入各口径契约（`docs/contracts/**`），该文件保留为入口与索引，正文不复述；第九节「gi-agent 上游体系术语」的归属待裁定（迁移路线只点名了一至八节）。
- 记录层迁移按两轴路径执行：`plans/` 按生命周期与类别入 `docs/records/{proposed|implemented}/{class}/`，`archive/` 入 `docs/records/archived/{class}/` 并作为封印永久冻结；此后每批修复批写一条记录。
- 两条检查按原批次落地：`verify-terminology`（P4）、`verify-records-format`（P5），配置一律先进 `scripts/docs-gates.json`。

## 分叉裁定（用户，2026-10-15）

| # | 项 | 裁定 |
|---|---|---|
| 1 | glossary 第九节的去向 | **一并归 `docs/contracts/`**：一至八节与第九节同批拆分，9.1–9.7 按子节归各口径契约，9.8（历史沿革）随 P5 入记录层，9.9（同名异义消歧）归 L7 术语层 |
| 2 | `plans/` 的分类口径 | **委派子代理逐篇分类**：产出两轴清单（lifecycle × class + 证据 + 置信），class 轴预填、lifecycle 判不了的一律问人，清单经用户确认后才执行搬迁 |
| 3 | `archive/` 是否真封印 | **直接封存，不改动**：迁入 `docs/records/archived/` 时只补首三行、正文一字不改、此后不再维护；引用只链接不复述，改动走「新记录引用旧记录」 |
| 4 | 别名检查判据范围 | ① **方案 B**：禁用集 = 主表「不要译作」列（人工登记，新增须随 PR 说明理由）＋ 措辞改写落地时自动登记进配置的旧措辞快照；② 排除清单确认：`docs/records/**`、`src/**/prompts/**`、`packages/gitcg-theory/paper-scout/**` |

## P5 执行结果

- 分类：子代理逐篇判定 69 篇（产物 `.tmp/records-migration/classification.json` + `SUMMARY.md`），19 篇低置信与 6 条特殊标注经用户逐组裁定（自述待实现但已落地的 6 篇记 implemented；暂停≠拒绝记 implemented；cloud-server-spec 与 lookahead-planning-literature 不迁；impl-spec 六篇逐篇迁；archive 路径日期取文内自述、无则 git 最早提交；rejected 桶保持为空）。
- 迁移 66 篇（plans 42 + archive 24）：首三行规范化（H1 转 `# Agent Note:` + Status 行，archive 正文此外一字未动）；文件内相对链接重定基 100+ 条；全仓入向链接修复 56 条（含术语两表指针 14 处）；`wrap.frozen` 33 条重定键、别名冻结 14 条清理。
- `verify-records-format` 落地：路径两轴封闭集 + 首三行 + Status 与目录一致 + implemented 必含 Alternatives considered（29 篇迁移 implemented 记 legacy 豁免，新建记录不豁免）。
- 指纹豁免摘除：gi-agent/AGENTS.md 两行历史句改写为当前状态（tsc 清零史链 v31 文档、legacy 冻结史链迁移后的 mesh-unification 记录），豁免从配置删除；顺带修正指纹检查口径——扫描前剥除 `](url)`，记录层路径天然含日期戳、链接指向归属方是 sanctioned 模式。
- `archive/README.md` 改为指向 `docs/records/archived/` 的目录说明；plans/ 保留 2 篇不迁文件。

## P4 余下执行结果

- glossary 拆分（脚本 `.tmp/contracts-migration/split-glossary.mjs`）：一至八节 → 8 篇归因契约（`attribution-{pipeline,metrics,intervention,macro,data-lake,engine-infra,schema,readings-discipline}.md`）；9.1–9.7 → 7 篇上游契约（`plan-oneshot-{evidence,anchor-lint,intent-mesh}.md`、`tournament-rating.md`、`strength-measurement.md`、`counterfactual-eval.md`、`gi-ml-training-search.md`）；9.8 → `docs/records/archived/process/2026-09-26-gi-agent-upstream-concept-history.md`（封印）；9.9 → `docs/terminology-disambiguation.md`（L7 新文件，`docs/AGENTS.md` 分层表与 kind 表已同步）。
- glossary 重写为入口与索引（来源简称表 + 覆盖文档 + 术语归属索引），2026-09-26 管线进度快照属历史叙述未保留（进度真源 = `attribution-pipeline-todo.md`）。
- 交叉引用改写：「见§四/§八…」等大节号引用改指向新契约文件名；条目「来源」列的 plans//archive/ 简称经各契约头部的映射块指向 P5 迁移后的记录层路径。
- 术语两表 83 行指针重指（脚本 `repoint-terminology.mjs`，全部条目 heading 级匹配；mirror/entry 两行多候选人工改指 `terminology-disambiguation.md` / `attribution-engine-infra.md`）；别名冻结 1 条（覆盖度）随拆分改键。
- 检查读数：13/13 全绿；36 篇形状治理文件无一节超 2500 计量词（原 glossary 单文件 126 KB 已消解）；`verify-records-format` 覆盖 73 篇。

## Alternatives considered

- 「继续把 glossary 留在原处、只加检查」：该文件同时承载术语与口径，凡改动口径都要动同一个 126 KB 文件，与本批确立的分层冲突；且它是 `packages/gitcg-theory` 子树的文件，却被 gi-agent 口径大量引用，归属本身就错位。
- 「`plans/` 先整体搬、分类留待以后」：搬错类别会让 `Status` 与目录不一致，触发后续检查返工；先分类再搬更省事。
- 「一次性把 records 格式检查设为强约束」：存量 3 篇 bug-fix 记录与 69 篇待迁文件格式不一，先落格式约定、迁完再上检查，可避免大批返工。

## Consequences

- 在这两批完成前：术语表与口径契约的边界仍是模糊的（glossary 一处两用）；`plans/` 与 `archive/` 的导航仍靠手写清单，历史越层的风险仍在。
- 迁移规模已探明：`plans/` 44 篇、`archive/` 25 篇、glossary 126 KB（12 个二级节）；分类是人工主体工作量。
- 下一次会话的入口：本记录 + `docs/records/implemented/process/2026-10-13-docs-governance-migration.md` + `docs/records/implemented/process/2026-10-15-terminology-first-occurrence-review.md`；方案全文在 `.scratch/2026-10-13-doc-management-plan-v2.md`（未被 git 跟踪，只在本机）。
