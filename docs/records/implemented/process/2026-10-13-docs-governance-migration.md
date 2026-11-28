# Agent Note: 文档治理迁移（批次 P0–P4a）

Status: implemented —— 批次 P0–P4a 已落地，10 条检查全绿并经独立复核；P4 余下部分与 P5 未做，见记录 `docs/records/implemented/process/2026-10-15-terminology-first-occurrence-review.md`。

## Problem

- 父级文档体裁跑偏并被注入预算截断：`packages/gi-agent/AGENTS.md` 达 9,113 计量词（子树 `AGENTS.md` 预算 1,000），工作区注入时从 91,801 B 截到 65,123 B，丢掉「依赖方向 / 公共 API / 包内文档 / 测试约定」四节，模型读到的实际是残档。
- 口径文档把历史流水当正文：`packages/gi-agent/docs/oracle-free-harness-metrics.md` 416 KB，其中「已知计数偏差」一章 189 KB 是按日期追加的修复批流水，占 45.5%，单次 read 约 99k token，逼得只能靠 grep 猜位置。
- 集中索引失修：`packages/gi-agent/docs/INDEX.md` 漏收 v30/v31 等 7 篇，「主题」列退化成最长 1,080 字符的段落，且「与 INDEX 冲突时以本导读为准」的冲突规则写在未被索引的文件里。
- 术语无唯一真源；CLI 旗标以超长表格单元格手抄在子树 `AGENTS.md` 里（单行 22,781 / 23,231 字符）。
- 机械缺陷成批：坏链 108、机器绝对路径 59+27+7、入库 CRLF 40 篇、缺尾换行 12、硬换行段落 10,089 处 / 224 篇。

## Decision

- 文档标准本体落在 `docs/AGENTS.md`：9 层归属表（一个事实一个家）+ 9 种 kind + 计量词预算 + 检查清单 + slop 清单 + 双语例外声明 + 记录层规则。篇幅预算与检查配置的唯一真源分别是 `scripts/doc-budgets.manifest.json` 与 `scripts/docs-gates.json`，标准本身不抄写其中的数字。
- 篇幅预算只覆盖三类父级文档（根 `AGENTS.md`、子树 `AGENTS.md`、包 README）；口径契约、术语、记录、架构页不设字数上限，改由形状检查（最大节 / 标题数）与评审治理。
- 每条规则背后一个脚本：`pnpm docs:check` 跑 10 条检查，CI 在 `pnpm install --frozen-lockfile` 之后、`Run Build` 之前跑一步；新增检查一律先进 `scripts/docs-gates.json`。
- 记录层两轴 `docs/records/{lifecycle}/{class}/YYYY-MM-DD-slug.md`，首三行固定（`# Agent Note:` + `Status:`），implemented 强制 `## Alternatives considered`；不设集中索引，导航靠路径与文件夹 README。
- 常驻指令只写当前状态：`CLAUDE.md` 收敛为 `AGENTS.md` 的别名（两行指针 + 无二级标题）。
- 文档只维护中文与英文两种语言（原 `README.jp.md` 删除，切换行双条目）。
- 术语两表分工：`docs/terminology.md` 管中英配对术语（English / 中文 / 首次出现 / 不要译作），`docs/terminology-zh.md` 管纯中文术语的措辞校正（当前中文 / 更改为 / 首次出现）。
- CLI 名册生成化：`docs/cli-help.md` 由 `scripts/docs/cli-help.ts` 生成，路由表真源是机器所有的 `scripts/docs/cli-help-routes.json`；子树 `AGENTS.md` 的 CLI 表改为一行链接。

## 已完成的批次与读数

| 批次 | 内容 | 关键读数 |
|---|---|---|
| P0 基座 | 标准本体 + 预算清单 + 检查骨架 + CI 一步 + 根 `AGENTS.md` 三条常驻指令 + `CLAUDE.md` 别名 | `pnpm docs:check` 在不改既有文档的前提下全绿 |
| P1 机械修复 | 坏链 / 机器绝对路径 / 行尾 / 尾换行 + 5 条检查（links、references、eol、wrap、budgets） | 检查由红转绿；EOL 判据最终定为 git 存储形态 |
| P2 体裁搬迁 | `gi-agent/AGENTS.md` 瘦身、`oracle-free` 历史章拆进记录层、`INDEX.md` 退役、语言收敛 | 子树 `AGENTS.md` 9,113 → 583 计量词；包 README 1,952 → 1,308；`oracle-free` 416,344 → 249,278 B；`docs/records/**` 建立 |
| P3 生成化 | CLI 名册生成器 + 第 10 条检查 + 路由表真源迁移 | 名册 41 条双向完备；旗标四类 3 / 20 / 1 / 17；路由表 28 行逐字；CLI 契约 27 节零删除 |
| P4a 术语表 | 抽取首版 → 独立反编造复核 → 用户手改 → 指针修复 → 拆分两表 | 首版 231 行逐行反编造 0 缺陷；英文表终态 119 行且 `首次出现` 无 `—`；中文表 98 行（用户已填 48 行「更改为」） |

## Alternatives considered

- 「父级文档单行 ≤ 500 字符」被否：规范 R38 要求一个段落一个物理行（靠编辑器软换行），杠杆是计量词预算（R59）而不是行长。
- 「给口径文档设总词数上限」被否：R65 对穷尽性参考改度量最大节 / 标题数 / 入口路径长度。
- 「合并 INDEX 与 docs-digest 为唯一索引」被否（结论反转为退役集中索引）：R48 不新增集中 INDEX，否则重复路径元数据、让无关改动争抢同一文件。
- 「CLI 旗标全量生成」被否：实测这些 CLI 用自写 `usage:` 串与局部旗标集解析，没有统一的 `parseArgs` 选项对象；改为「名册全量生成 + 旗标只在有机器可读源时生成，其余如实标注」，以零编造为先。
- 「路由表真源留在子树 `AGENTS.md`」被否：那正是本批要改成一行链接的文件，删表会让生成器无源；改为独立 JSON 并解除耦合。
- 「双语三件套 + `.i18n.yaml` sidecar」未采纳：本仓只有一组配对，收益不足；显式声明放弃「总物理行数相等」这一最强项。

## Consequences

- `pnpm docs:check` 10/10 全绿；工作区注入截断消失；术语有了唯一真源；记录层可用。
- 已知代价与残留：`verify-md-eol` 按 git 存储形态逐文件调用，全量检查约 30 s（批量优化待做）；`verify-doc-shape` 的「入口跳数」尚未实现，标准里如实写「待补」；`verify-agents-fingerprint` 对 `packages/gi-agent/AGENTS.md` 仍保留豁免（`removedBy` 已改为 P5），该文件里两行历史句待随记录层迁移清理。
- 「首次出现」列目前无检查：`verify-terminology` 只规划为「禁用别名不出现在受治理文档」，不校验这一列，用户的复核偏差即由此而来。
- 全部改动未提交：工作树 tracked 改动 85 个、未跟踪 176 项（含 `docs/AGENTS.md`、`docs/contracts/**`、`docs/records/**`、`docs/terminology*.md`、`docs/cli-help.md` 等新交付物）。
