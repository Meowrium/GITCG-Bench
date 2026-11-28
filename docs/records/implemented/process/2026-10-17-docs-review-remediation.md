# Agent Note: 文档治理复核发现的处置（七批全量落地）

Status: implemented —— 复核发现的六步处置建议全部落地，检查 13/13 → 15/15 全绿；承接 [2026-10-16-docs-review-findings.md](./2026-10-16-docs-review-findings.md)（复核发现，按该篇 Alternatives 的约定另开本篇承接）。

## Problem

复核（2026-10-16）确认检查全绿只证明机制覆盖处合格；发现清单含 6 个 blocker（照做必失败的 README 命令、提案写成现行口径）、约 35 条 major（L4 体裁越界、L2/L3 失修、归属与可达性方面的差距）、约 30 条 minor（行内 code 死路径、术语僵尸、标准自相矛盾），需在不破坏既有检查的前提下分批处置。

## Decision

按复核的处置建议顺序分七批执行（每批一个 commit，逐批 `pnpm docs:check` 保持全绿）：

| 批次 | commit | 内容 |
|---|---|---|
| 1 | `3637375a` | 6 个 blocker（A1 移记录层、A2 删除、A3–A5 README 按真源重写、A11）+ S1–S3 + A14/R4 |
| 2 | `19c9dcaf` | A8 字段枚举（attribution-metrics/schema）、S4 完整索引、A12/A13、G7 |
| 3 | `054e551f` | G1 八篇 attribution 契约剥离战记（历史归 [2026-10-17-attribution-w0-w5-batch-chronicle.md](./2026-10-17-attribution-w0-w5-batch-chronicle.md)）、G6/G9/G10 |
| 4 | `78f0f38e` | G2 迁 cookbook、G4/G5 Status 归位、G8 删六篇手抄索引表 |
| 5a | `b0505de1` | R1/R2/R3/R5/R6 标准自洽、S7（L9 层）、S8 死链、S9 封印 VERSIONS.md |
| 6 | `c6854e5f` | R8（--list 口径对齐）、R9（新增 verify-inline-code-paths 与 verify-wikilinks 两条检查，冻结上限值机制） |
| 7 | `b57cd7f0` | G3（29 篇 legacy 降级 archived、legacy 豁免清零）、A18 死路径修复、vault 死 wikilink 清零 |

处置期间的复算修正（复核报告自身的前提错误）已逐条写回复核记录的「勘误」节：gi-knowledge 实为 benchmark 包内子目录（A4）、`onChangeVariable` 是真实核心事件（A9）、benchmark 文档计数 9 篇/1442 行（S5）、A8 第三条的落点实为 attribution-schema.md、`truncated` 系形近误写而非旧名。

## 裁定记录（复核「存疑」与需裁决项）

- **S6 根级散篇归属**：README/README.en/CHANGELOG 属仓库入口（发行与入口文档），正当根文件不入分层表；MISSION/NOTES/RESOURCES 属个人学习工作区文档，保留在根目录、声明为治理范围外（其内部死链已随 A12/A13 修复）。
- **存疑 1**（契约引用 `docs/oracle-free-harness-metrics.md`）：非常规写法，已统一为全路径（A6），裁定 = 契约内一律写仓根相对全路径。
- **存疑 2**（gi-agent/docs/README.md 人工索引）：保留——L9 包内文档层的正当入口，与记录层「路径即索引」不冲突（不同层的索引）。
- **存疑 3**（terminology.md:18 的 English 列为整句节标题）：维持原样——整句形态是消歧所需，检查按逐字匹配判定可通过。
- **存疑 4**（plan-oneshot-anchor-lint.md:16 未实现项提案）：能力已实装，订正为现行口径。
- **存疑 5**（csbinding-gen README 输出路径）：生成产物路径，维持不计入。
- **R7 例外**：未实装能力的术语（cf-simulate / plan:cf-probe / 因果能力阶梯 / 证据利用率）首现指针保留在记录层的定义专篇（2026-09-19-counterfactual-causal-eval.md）——术语的定义家是该记录而非过程叙事；能力落地后再改指契约。5 条僵尸术语行（有效决策视界/tempo 体系/战斗窗口节点图/六验证槽/三元组数据库）已退役删除。
- **gi-agent-cli.md 战记剥离**：复核声明的已知债，本批未做；其余 12 条冻结的行内 code 死路径（`output/**` 运行产物引用）属同一债，随剥离自然消解。

## 未覆盖（沿复核声明，本轮未做）

`docs/records/archived/` 既有封印篇的叙事质量复核；legacy 计划文档的技术结论与现行源码的逐条一致性；query/ 三篇的逐方法核验；术语首现的「定义处 vs 仅提及」含义判定剩余项；L6 提示词层与 paper-scout 子树语体；README 命令的端到端实跑验证。

## Alternatives considered

- **G3 补外壳而非降级**：不选。29 篇逐一补四节骨架需要为历史文档拟写 Alternatives 内容，等于伪造决策史；降级封印 + README 声明 legacy 区是复核给出的另一选项，机械可判且不丢失内容。
- **S8 统一为 markdown 链接而非 wikilink 检查**：不选。vault 的 70 条 wikilink 是 Obsidian 工作流的原生形态，改写会让 vault 与编辑器脱节；加解析检查（vault 限定）保留了工作流且使死链可判。
- **A2 归位记录层而非删除**：不选。该文件是 AGENTS.md 历史文本的逐字副本（git 历史可溯），归位会让「存档」伪装成记录；删除并把术语首现指针改指活契约同时改善了 R7。
- **A18 直接全量清零而非冻结**：部分清零。`prompts/*` 简称与缺前缀路径已修；`output/**` 产物引用属 gi-agent-cli.md 的战记债（复核声明不在本批范围），冻结上限值留 12 条随该债消解。

## Consequences

- 检查 13 → 15 条（新增 `verify-inline-code-paths`、`verify-wikilinks`），复核指出的三条机械盲区（行内 code 死路径、wikilink、骨架无检查中的前两者）已转为机械判定；L3 的 Known Limitations 骨架仍靠评审（复核建议升级为检查，未实施）。
- `recordsFormat.legacy` 豁免机制删除，记录层「例外放行」归零；`archived/` legacy 区的存在以 README 声明为准。
- 复核记录自身的「proposed 堆积」担忧已通过本篇承接解决；其勘误节成为后续复核的方法论参照（子代理报告必须回真源复现）。
- 残余已知债：gi-agent-cli.md 的战记剥离（含 12 条冻结 output/ 引用）；L3 骨架检查化；上列「未覆盖」六项。
