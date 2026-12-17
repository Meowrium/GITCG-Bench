# 记录层

本目录存放**决策记录**：为什么这样改、放弃了什么、事故怎么发生的。它是本仓唯一允许写战记（变更史、逐批读数、走查叙述）的层。现行口径与读数不在这里（那是 `docs/contracts/` 与各管线口径文档），当前生效的规则也不在这里（那是根与子树的 `AGENTS.md`）。

## 路径即元数据

```
docs/records/{lifecycle}/{class}/YYYY-MM-DD-slug.md
```

- **lifecycle**（封闭集）：`proposed` 提案 / `implemented` 已落地 / `rejected` 已否决 / `archived` 封印。
- **class**（封闭集）：`feature` / `bug-fix` / `simplification` / `architecture` / `process` / `testing`。
- **日期** = 该主题**首次被提出**的日期（依 git 历史），不是决策或落地日期。
- **slug** 用小写连字符，一眼能看出主题。

不设 `INDEX.md`：**路径就是索引**，导航靠路径与生成的清单。本文件只解释目录含义与生命周期，**不列条目**——列条目等于手抄目录，必然失修。

## 首三行

每个记录文件的前三行固定：

```markdown
# Agent Note: <title>

Status: <proposed|implemented|rejected|archived — 一行理由>
```

`Status` 必须与所在 lifecycle 目录一致（`implemented/` 下只能写 `implemented`，`archived/` 下写 `archived`）。`archived/` 是封印：内容永久冻结，续写另开新记录。

`archived/` 内含 **legacy 区**：P5 迁移的上游计划文档（原 `packages/gi-agent/docs/plans/`）未按四节骨架补壳，按复核 G3 整批降级封印、不再维护；其主题如有后续进展，以续写的新记录为准。

**历史路径形态对照**：记录层正文（含 `archived/` 的封印件）里出现的下列裸路径是**迁移前的旧位置**，不是可点的相对链接，也不指向现存文件；查证时按下表换算，**不改写封印件**。`docs/plans/<slug>.md` 与 `packages/gi-agent/docs/plans/<slug>.md` ⇒ 现位于 `docs/records/archived/`（legacy 区）或已成为 `docs/records/{implemented,proposed}/<class>/` 下的同名记录，按 slug 检索；`docs/oracle-free-harness-metrics.md` ⇒ `packages/gi-agent/docs/oracle-free-harness-metrics.md`；`docs/v31-theory-alignment-fixes.md` ⇒ `packages/gi-agent/docs/v31-theory-alignment-fixes.md`。

## implemented 的骨架

首三行之后依次：

- `## Problem`：问题与触发条件（当时观察到什么）。
- `## Decision`：现在时，写清改了什么；技术细节与逐字证据可另起 `##` 章节。
- `## Alternatives considered`：**强制节**。放弃了哪些方案、为什么。确实没有备选记录时也要写明「原文未记录备选」并说明原因。
- `## Consequences`：代价、副作用、口径断点与跨批不可比之处。

禁止 `Proposal`、`Plan`、`Migration plan`、`Acceptance criteria` 这类提案期标题——主题还没落地就应该放进 `proposed/`。

## 与其他层的关系

| 层 | 位置 | 写什么 |
|---|---|---|
| 现行口径 | `docs/contracts/*.md`、各管线口径文档 | 今天的读数、字段、schema 与判定 |
| 记录（本目录） | `docs/records/{lifecycle}/{class}/` | 变更史、取舍理由、事故叙事与逐批读数 |
| 常驻指令 | 根与子树 `AGENTS.md` | 当前生效的规则，每条 1–3 行并链接归属方 |
