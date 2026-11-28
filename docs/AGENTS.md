# 本仓文档标准

本文规定本仓文档的归属、体裁、篇幅与检查，让写作者与 agent 在同一套可判定的规则下写作与评审。

## 一、分层归属表（一个事实一个家）

| 层 | 本仓位置 | 职责 | 不属于它 | 归属方 |
|---|---|---|---|---|
| L0 常驻指令 | 根 `AGENTS.md`，`CLAUDE.md` 是它的别名（指针文件；可升级为符号链接） | 每次会话都要在上下文里的规则，每条 1–3 行并以链接指向归属方 | 故事、示例、情境流程，以及从被链文档复述来的内容 | 仓库 |
| L1 子树指令 | `packages/*/AGENTS.md` | 该子树特有的指令 | 根已承载的全仓规则 | 各包 |
| L2 有序地图 | `docs/README.md`（入口），子系统参考 `docs/development/*.md` | 组合、核心包、seam、扩展点，每子系统一页写类型定义与行为 | 单包细节、决策理由、实现状态标注 | 仓库 |
| L3 包契约 | `packages/*/README.md` | 单包契约：配置、行为、限制、扩展点 | JSDoc 复述、生成目录复述、别的包的事务 | 各包 |
| L4 口径契约 | `docs/contracts/*.md` | 只写现行有效的读数、字段、schema 与判定 | 变更历史、事故经过、逐批读数 | 各管线 |
| L5 记录 | `docs/records/{lifecycle}/{class}/` | 决策理由、放弃了什么、事故叙事，唯一允许战记的层 | 迁移计划、验收清单、落地后应当句式的许愿 | 作者 |
| L6 机器所有 | `src/**/prompts/*.md`、生成产物 | 逐字节被机器消费 | 人工治理，含字数预算 | sha 与新鲜度检查 |
| L7 术语 | `docs/terminology.md`、`docs/terminology-zh.md`、`docs/terminology-disambiguation.md` | 唯一真源：前者管中英配对术语，中者管纯中文措辞校正，后者管同名异义消歧与版本口径 | 口径定义、旗标说明 | 仓库 |
| L8 外部知识 | `packages/gitcg-theory/**`（入口 `_index.md`） | 文献笔记、检索追踪与理论工作区（`gi-tcg/`、`cgt/`、`references/`、`paper-scout/`、`paper-work/`） | 本仓契约 | 该子树 |
| L9 包内文档 | `packages/*/docs/**` | 单包的细节设计与操作文档，入口为各包 README 或包内 `docs/README.md` | 包契约（归 L3）、跨包口径（归 L4） | 各包 |

**放置判据**：bug 与事故进 `docs/records/`，理由进 `docs/records/proposed|implemented/`，操作流程进 cookbook 类文档，类型定义进子系统页，包契约进包 README，常驻指令进根或子树 `AGENTS.md` 并附一行理由链接，口径与读数进 L4 且只写现行。

**范围规则**：主题加树位置决定范围。`AGENTS.md` 只描述自己这一层，后代细节只链接。文档类型不放大范围，把某个命令的每个旗标含义抄进父级表格就是最典型的违规。

**治理边界**：记录层不受篇幅预算与形状检查管（篇幅由事件本身决定），但仍受行尾、链接、语言三条机械检查管；口径契约层的形状由 `verify-doc-shape` 的阈值与冻结上限值管；包内文档不受篇幅预算与形状检查管。

## 二、kind 体系

每种 kind 三件齐备：模板骨架、仓库位置、专项检查。本仓只需九种。

| kind | 位置 | 模板骨架 | 检查 |
|---|---|---|---|
| `agents` | 根与子树 `AGENTS.md` | Summary，其后每条约 1–3 行加链接 | 预算、指纹（无日期戳、无自证读数） |
| `architecture` | `docs/README.md` 入口 + `docs/development/*.md` | 地图，其后组合、核心包、seam、扩展点 | 预算、链接 |
| `subsystem` | `docs/development/*.md` | 类型定义，其后行为、生成 API | 预算、链接 |
| `package-readme` | `packages/*/README.md` | 契约、配置、折叠的实现说明，以 Known Limitations 结尾 | 预算、链接、语言行 |
| `contract` | `docs/contracts/*.md` | 现行口径、字段与 schema、断点摘要表 | 形状：最大节、标题数、入口跳数 |
| `record` | `docs/records/{lifecycle}/{class}/` | 首三行，其后 Problem、Decision、Alternatives considered、Consequences | 格式检查，Status 与目录一致 |
| `generated` | `docs/cli-help.md` 等生成区 | 生成区恰一处 | 新鲜度：按源码重生成后逐字节一致 |
| `prompt` | `src/**/prompts/*.md` | 机器消费，无骨架 | 豁免预算，由 sha 参照值管 |
| `terminology` | `docs/terminology.md`、`docs/terminology-zh.md`、`docs/terminology-disambiguation.md` | 前者四列：English、中文、首次出现、不要译作；中者三列：当前中文、更改为、首次出现；后者消歧条目：同名术语逐条带域分辨 | 别名、首次出现 |

**不引入** `persistence-*`、`upgrade-guide`、`package-bundle` 三类，本仓没有对应实体，新增一个没有检查的 kind 只是多一份会腐烂的模板。

## 三、篇幅预算

**计量词** = ASCII 词数 + 中文字符数 ÷ 2.65。系数来源：本仓参照读数里英文 Summary 的中位长度约 78 词，对应中文 Summary 约 207 字符，207 ÷ 78 约 2.65。一个数字一条检查，中英混排的仓库不必维护两套预算。

**具体上限只存在于 `scripts/doc-budgets.manifest.json`，本文不抄写任何数字。** 该清单只覆盖三类受治理对象：根 `AGENTS.md`、子树 `AGENTS.md`、包 README。其余层由评审与形状检查治理，不由字数治理。清单还写明 glob 与豁免清单（提示词目录、记录层、外部知识子树、编辑器缓存目录、运行产物目录），并且超限与缺失同样拒绝。

**红灯三步**：其一搬迁，搬到归属层，必要时原地留一行链接。其二压缩，删复述与故事。其三上调，仅当文字确实需要空间，并在 PR 里为清单改动说明理由。上限太低是预算 bug，不是文档的错。

**余量**：达标时保留不低于 5% 的余量，超目标时先冻结上限直到搬完，只有仍有余量才允许下调。

## 四、合并前检查

配置真源是 `scripts/docs-gates.json`，每条规则背后一个脚本。

| 检查 | 管什么 | 批次 |
|---|---|---|
| `verify-agents-fingerprint` | 常驻指令层禁止日期戳、自证读数、节号引用、临时产物路径 | P0 |
| `verify-doc-shape` | 口径与待收敛文档的最大节与标题数（`packages/gi-agent/docs/` 以冻结上限值禁止增长，搬迁后移出）；契约须可从 `docs/README.md` 两跳内到达（目录链接视作链接其下全部 md） | P0 |
| `verify-doc-budgets` | 三类对象的预算，超限与缺失都拒；`pending` 项以当前值冻结、禁止增长，搬迁达标后删除该条 | P1 |
| `verify-md-links` | 相对链接可解析，大小写敏感以对齐 Linux CI；散文扫描（剔除围栏块与行内 code） | P1 |
| `verify-repository-references` | 机器绝对路径三类：盘符加斜杠（前导斜杠可有可无）、盘符加反斜杠、POSIX 家目录与前缀；**全文扫描**（含围栏块与行内 code），只对指向本仓的匹配判红；兄弟检出名与 commit id 未接 | P1 |
| `verify-md-eol` | 行尾按 git 存储形态判定（与 `git add` 结果一致，既不读索引也不读工作树）；另需恰好一个尾换行 | P1 |
| `verify-md-wrap` | 一个段落一个物理行，按逐文件冻结上限值禁止增长 | P1 |
| `verify-alias` | `CLAUDE.md` 是根 `AGENTS.md` 的别名（无 H2、不承载独立内容） | P4a |
| `verify-doc-languages` | 只维护中英双语：禁非中英语言后缀的文档，且语言切换行恰 2 项、目标存在、不含被禁语言 | P2 |
| `verify-cli-help-freshness` | `docs/cli-help.md` 重生成后逐字节一致，`packages/gi-agent/package.json` 的 `gnx` 脚本名册双向完备（不重不漏），旗标仅在机器可读源存在时生成（`KNOWN_*_FLAGS` 集合或 `usage:` 字面量），无源者如实标注 | P3 |
| `verify-records-format` | 记录首三行、Status 与目录一致、Alternatives considered 必在 | P5 |
| `verify-terminology` | 术语表禁用别名（「不要译作」列＋改写旧措辞快照）不出现在受治理 md；存量按 别名×文件 冻结防增长，排除 records/prompts/paper-scout | P4 |
| `verify-terminology-first-occurrence` | 术语表「首次出现」列：指向在取池内、非自指、逐字含该行术语形态、列数齐整；只防退化，含义归属靠评审 | P4 |
| `verify-inline-code-paths` | 行内 code 里的仓内 `.md` 路径可解析（目录相对优先、根兜底）；逐文件冻结禁止增长；排除记录层 | P6 |
| `verify-wikilinks` | `[[wikilink]]` 限 vault（`packages/gitcg-theory/**`）内且可解析；vault 外即红 | P6 |

**文件全集与行尾口径**：所有 glob 检查枚举 tracked 加未跟踪且未 ignore 的文件，新文档不会因为尚未 `git add` 就逃逸；tracked 但已从工作树删除的文件不参与内容判定。行尾按 git 存储形态判定：逐文件问 git 的过滤器（`git hash-object --path`）算出这个文件会被存成什么，再看结果含不含 CR——既不读索引字段（会把工作树已改好、只差提交的文件误报），也不读工作树字节（检出产物在这里是 CRLF，会把几百个文件误报）；单文件查询失败只记「不可判定」入报告，不判红、不中断整条检查。

**扫描口径**：坐标类缺陷只需看散文，所以链接、指纹、段落三条检查剔除围栏代码块与行内 code；机器绝对路径恰恰主要藏在代码块里，所以 `verify-repository-references` 扫全文，改由「只对指向本仓的匹配判红」保证不误伤——路径含本仓目录名或项目名，或去掉机器前缀后的后缀能在本仓解析到，才判红；NAS、外部权重目录、用户目录这类仓外资产路径不红。行内 code 路径与 wikilink 两条检查反向扫描：前者只扫行内 code span，后者只扫 `[[...]]` 形态。

**排除清单（只减不增）**：链接检查排除 `aibridge - 副本/**`（vendored 副本）与 `.opencode/plugins/autoresearch/skills/autoresearch/references/security-workflow.md`（技能模板占位符，不是真链接）；机器路径检查另有工具缓存目录、文献笔记子树、运行产物目录三条；语言检查排除工具缓存目录、vendored 副本、文献笔记子树三条。逐条理由写在配置里。`packages/gitcg-theory/paper-scout/**` 不在链接检查的排除里。

**分层校验**：改一篇文档先跑点名的窄检查，秒级返回。PR 级别跑 `pnpm docs:check`。发布前跑全量。坏链检查的覆盖面不因排除而缩小。

## 五、slop 清单

| # | 反模式 | 本仓实例 |
|---|---|---|
| 1 | 重复的规则 | `docs-digest-20260926.md`（原 `gi-agent/docs/`）手抄整棵文档树并复述各文档标题，与文档自身双写（已于术语治理批退役删除） |
| 2 | 历史跑出了允许的层 | 子树指令里的批次流水，旧口径文档里的修复批战记 |
| 3 | 散文里的实现状态标注 | `docs/contracts/gi-agent-cli.md` 在旗标含义里夹带实现时点与状态叙述（如某修复批、默认值变更史） |
| 4 | 手抄目录与清单 | 把 `package.json` 的脚本名册、旗标清单抄进文档；这类清单已由 `docs/cli-help.md` 生成、新鲜度检查保证 |
| 5 | 推理过程泄露 | 走查式叙述骰子读数与逐次作废数量 |
| 6 | 理由在兄弟方法旁重复 | 两条管线的同一判定理由各写一遍 |
| 7 | 段落墙 | `packages/gi-agent/docs/v31-theory-alignment-fixes.md` 单节九千余计量词，仍在形状冻结上限值里 |
| 8 | 强调通胀 | 口径文档的加粗密度是合规常驻指令的数倍 |
| 9 | implemented 里的 spec-speak | 计划落地后仍用计划时态，留后续批与待议一类的措辞 |

## 六、例外声明

**双语采纳**：文档只维护中文与英文。可机械校验的子集也采纳，标题层级、H2 序列、链接目标、行内 code span 不翻译。

**声明例外并放弃**：总物理行数相等。理由是本仓中英两版承担的内容量不同，中文侧另含 logo 与 badge 块，两种语言的计量词换算也不等比，强行对齐只是制造噪声。按格式归属方显式声明例外的精神，该例外在本文件声明。

**不采纳**：`.i18n.yaml` sidecar 与整对配对校验，本仓只有一组配对，收益不足。术语仍以 `docs/terminology.md`（中英配对）与 `docs/terminology-zh.md`（纯中文措辞校正）为唯一真源。

## 七、记录层

路径即元数据，两轴：`docs/records/{lifecycle}/{class}/YYYY-MM-DD-slug.md`。lifecycle 取 `proposed`、`implemented`、`rejected`、`archived`，class 取 `feature`、`bug-fix`、`simplification`、`architecture`、`process`、`testing` 的封闭集，日期是主题首次被提出的日期（依 git 历史），不是决策日期。

首三行固定：

```markdown
# Agent Note: <title>

Status: <proposed|implemented|rejected — 一行理由>
```

implemented 的骨架是 Problem、Decision（现在时）、技术章节、**Alternatives considered（强制）**、Consequences。禁止 Proposal、Plan、Migration plan、Acceptance criteria 这类提案期标题。`archived` 是封印，永久冻结。

不设 `INDEX.md`。`docs/records/README.md` 只解释目录含义与生命周期，不列条目，导航靠路径加生成的清单。
