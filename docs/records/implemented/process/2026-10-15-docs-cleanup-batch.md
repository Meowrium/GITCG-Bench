# Agent Note: 文档治理尾批——释义行清格、两篇杂项安置、检查技术债、别名存量复核、digest 退役

Status: implemented —— 迁移收官后的五项遗留全部按用户裁定落地，`pnpm docs:check` 13/13 全绿（全量约 7 秒）。

## Problem

P0–P5 迁移收官后仍挂着的尾项：zh 表 L21 一格释义悬置；两篇不迁文件（部署规格 / 文献笔记）没有归属位置；三条检查技术债（eol 逐文件 30 s、入口跳数未实现、wrap 冻结未复核）；别名检查 21 条冻结存量未逐案复核；`docs-digest-20260926.md` 是 slop 清单第 1 条的存活实例。

## Decision

- **L21 清格**：「按位置强制」措辞定稿不变，「更改为」列清空，释义不另存（其内容已含在 `attribution-intervention.md` 的条目正文里）。
- **安置**：`cloud-server-spec.md` → 新建 `docs/cookbook/`（标准「放置判据」本就有 cookbook 类文档的位置含义）；`lookahead-planning-literature.md` → `packages/gitcg-theory/paper-scout/analysis/`（L8 外部知识侧，日期口径争议随移动消解）；去向在 `packages/gi-agent/docs/README.md` 注明，空掉的 `plans/` 目录删除。
- **B1 eol 批量优化**：嫌疑文件（工作树含 CR）改走 `git hash-object -w --stdin-paths`（一次进程，实测与逐文件 `--path=` 逐字节一致）+ `git cat-file --batch`（一次进程按 size 分块解析）。全量检查 30 s+ → 约 7 s。教训：不带 `-w` 的 hash-object 不落对象库，`cat-file --batch` 全报 missing——被「不可判定不判红」的宽容口径接住而未炸，是读数审计发现的。
- **B2 入口跳数**：`verify-doc-shape` 增 `entryHops` 配置（入口 `docs/README.md`、`docs/contracts/*.md` 须两跳内可达；目录链接视作链接其下全部 md）。当前 97 一跳 + 121 两跳。
- **B3 wrap ratchet**：`--emit-config` 重算比对，219 条冻结无一可下调（当前没有「实测 < 冻结」的项），配置保持不变。
- **预算上调**：本批给 `docs/AGENTS.md` 增两条检查行与 L7 第三文件后超限 1.8 计量词；先按红灯三步压缩两条检查行（1290.1），再按「上调须说明理由」把清单上限 1300 → 1360（余量 5.1%，理由 = 两条检查 + L7 第三文件 + 入口跳数口径的正当新增）。
- **C 别名存量复核**：21 处逐案判定——覆盖度 9 处、行动序号 7 处、宏动作 5 处全是术语本义的误写，分别改 覆盖率 / 行动序数 / 宏行动；「溯源」8 处全是 provenance 他义（溯源键 / 供溯源 / 可溯源），非 attribution 误译，维持冻结；plan-tree-viewer README 的 3 处属未提交的他工作流文件，维持冻结由其作者自理。冻结条目 21 → 11。
- **D1**：attribution-pipeline.md 的 4 处「状态：✅/⛔」标注改写为现行口径句式（「现状：已投产 / 未投产——读数不产出」），保留对消费者有效的投产信息。
- **D2**：`docs-digest-20260926.md` 退役删除；slop 清单实例行注明已退役；zh 表 L100「三元组数据库」指针改指拆分出的 archived 记录。

## Alternatives considered

- 「溯源加 allow 子模式放行」：8 处用法各形（溯源键 / 供溯源 / 可溯源 / 溯源用），逐形枚举脆弱且鼓励新造形；维持冻结 = 新增即红、人来判，比模式白名单更诚实。
- 「deploy 规格塞进 contracts/」：它是操作步骤（cookbook 类）不是现行口径，契约层不收。
- 「emit-config 整体重写配置」：首轮执行把重定向直写配置文件导致截断（shell 先开文件后跑脚本），已恢复并改为临时文件比对；且比对证实无可下调项，不做整体重写。

## Consequences

- `docs/terminology-zh.md` 的「更改为」列全空 = 措辞全部定稿；`packages/gi-agent/docs/plans/` 目录不复存在。
- 别名检查冻结存量只剩 11 条（溯源 8 他义 + viewer 3 他工作流），其中「溯源」的新增匹配会判红、须人工判义——这是设计行为。
- 全量检查 13/13 全绿、耗时约 7 s；入口跳数口径自此可判（契约两跳内可达）。
- 已知边界：gi-agent-cli.md 的实现状态叙述（slop #3 实例）与 v31 段落墙（slop #7 冻结上限值内）不在本批范围。
