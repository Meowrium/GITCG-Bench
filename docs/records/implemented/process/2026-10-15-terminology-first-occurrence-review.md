# Agent Note: 术语「首次出现」列复核与修正

Status: implemented —— A/B/C 三档与两项遗留（英文表 38 行改指、「更改为」48 行全仓改写）均按用户裁定落地；两表 98+119 行机械核对全绿，`pnpm docs:check` 11/11；gi-agent 测试 3282/3286，4 个失败为 `output/**` 暂存测试与既有 flaky（跨轮失败集不同），与本次改动无涉。

## Problem

- `docs/terminology.md`（119 行）机械合格：119 行全部字面匹配、0 行出取池，但判定层认为 38 行指向的是**过程文档**而非**定义处** —— 典型如 `sidecar` 现指 CLI 契约里的用法串 `[--sidecar <path>]`、`LOWER BOUND` 现指测试文件的断言串、多行指向 `attribution-pipeline-todo.md` 的进度叙述。
- `docs/terminology-zh.md`（98 行）**通篇没有陈述「首次出现」的判据**（只有「更改为」列的填写约定），这是缺陷根因：字面匹配 47 / 字面不匹配 50，其中 33 行指向被 `.gitignore` 忽略的 `packages/gi-agent/output/**`（该目录不在候选取池内）。
- 9 条需人工裁夺：歧义、中文列与 glossary 不一致、形态不一致、一义多形。
- `docs/terminology.md` 的 L42/L46 行尾残留手写批注 `**未找到该条目！**`（多出第 5 个单元格）。
- 规则层未覆盖的场景：「首次出现」这一列**目前无检查、无回归保护** —— `verify-terminology` 只规划为「禁用别名不出现在受治理文档」。

## 复核依据与口径

- 判据真源：`docs/terminology.md` 第 3 行与第 5 行注释 —— 指向**逐字含**该行术语形态的定义文件；写 `—` 表示找不到合适归属；候选取池 = tracked ∪ 未跟踪未忽略（与检查同一文件集）。
- 用户复核产物：`.tmp/first-occurrence/`（`SUMMARY.md`、`check.mjs`、`crosstab.mjs`、`mechanical-baseline.txt`、`part-A.md` 至 `part-F.md`，含六段逐行判定与 `文件:行` 证据），已备份到 `.scratch/p4-review/`。
- 本会话独立复现（自写脚本，取池 = `git ls-files --cached --others --exclude-standard`）：主表 119 行、字面匹配 119、出池 0；中文表 98 行、字面匹配 47、不匹配 50、`—` 1、池内 64、出池 33；主表 L42/L46 残留属实。三项与用户复核一致。
- **一处计数更正**：`SUMMARY.md` 第 1 节四象限表把出池两格写成「字面匹配但出取池 21 / 字面不匹配 + 出取池 12」，与其表头的 47/50 不自洽。正确值是**出池匹配 11 / 出池不匹配 22**（池内匹配 36 + 11 = 47；池内不匹配 28 + 22 = 50）。各 part 的逐行表与第 0 节速览表不受影响。

## 三档待执行动作

**A 档：可直接改（机械可判，去向以 `attribution-glossary.md` 对应条目为主）**

- `docs/terminology-zh.md` 共 **61 行**需要改指或补指向：池内不匹配 28 行、出池不匹配 22 行、出池匹配 11 行（按更正后口径）；外加 L105（`隐藏约束两族`，现为 `—`，全仓逐字匹配仅 `attribution-glossary.md:506`，直接补该指向）。
- 中文表 101 至 108 段整体对应 glossary 的同名异义消歧与版本口径一节（节标题在 `:499`，条目在 `501/502/504/505/506/507/508/511`）。
- `docs/terminology.md` 清掉 L42/L46 行尾的用户批注残留（前提已消解：两行现均指向逐字匹配的文件）。
- 执行纪律：**外科手术式改 md，禁止重生成**（`.scratch/p4-terminology/build.py` 已因用户手改而作废，跑它会覆盖人工修改）；改后需给出「按检查池复跑、字面匹配」的机器读数与列级越界读数。

**B 档：需人工裁夺 9 条**

| # | 项 | 事实 | 建议去向 |
|---|---|---|---|
| 1 | 中文表 L33「声明侧」 | 机械层判匹配（`attribution-pipeline-todo.md:59` 的报错串含该串），判定层判无法归属（报错引文非定义） | 不要填 `—`；改指 `attribution-glossary.md:190`（该条目逐字含「声明侧 / 轨迹侧」），并考虑在该条目内为两词各补一句定义 |
| 2 | 主表 `clamp` 的中文列 | 表写「区间截断」，全仓零匹配；glossary 写「区间夹取」；现指向文件里的 `clamp` 是 HP 递减的另一义 | 中文列改回「区间夹取」，或另立区分条目 |
| 3 | 主表 `DeviationPolicy` | 表中文「偏离性策略」，而本表「不要译作」列禁掉的「偏离性政策」恰是 glossary 的实际用法 | 与 glossary 对齐并同步更新禁译列 |
| 4 | 形态不一致 | `event-attribution`（连字符）/ `event_attribution`（下划线，`types.ts:183`）/「event attribution」（空格，glossary）；`anchorSpec` 对 glossary 的「anchor spec」 | 定一份「同一术语的允许形态」，或把判据放宽到忽略分隔符（需权衡：放宽会掩盖「过程文档 vs 定义处」问题） |
| 5 | 主表 `pipeline` | 两义（归因管线 / 数据管线），现指向两可 | 人工定夺 |
| 6 | 中文表 L21/L27/L28 | 候选在「源码头注」与「glossary 条目」之间取舍 | 统一取 glossary，源码作并列 |
| 7 | 中文表 L105「隐藏约束两族」 | 见 A 档，补指向即可 | 直接补指向 |
| 8 | 主表 L42/L46 | 见 A 档，属残留清理 | 清掉 |
| 9 | 中文表四行用词漂移 | 91「有效果三式」（源文写「零收益施放判据」）、97「tempo 体系」（源文只有 `tempoBonus`/`tempo_pressure`）、98「战斗窗口节点图」（源文写「作战窗口」）、99「六验证槽」（源文只有「概念验证管线 draft 到 validated」） | 均改指 glossary 对应条目 |

**C 档：规则层（根因，优先级最高）**

- 给 `docs/terminology-zh.md` 头部补一行与 `docs/terminology.md` 第 5 行同款的「首次出现」判据，并显式声明「措辞校正栏」与「出处栏」的关系（前者是人工决定，后者是可机械核的归属）。
- 决定是否给「首次出现」列加检查。注意：只做「字面匹配 + 取池」的检查对当前 38 行**仍是全绿**（它们字面匹配），检查只能防退化、不能判含义；若要判「定义处」，须先把「定义文件」落成可机械判的形式。

## 执行结果

A 档与 C 档①（此前会话，子代理执行）：中文表 71 行改指（70 行 → `attribution-glossary.md`、L41 → `action-attribution-spec.md`）＋ L105 补指向（glossary:506）＋ 中文表头补「首次出现」判据与两栏独立性声明；执行中发现 SUMMARY 第 1 节行号清单另有 10 行误列（「机械合格」实为 26 行），按 part-D/E/F 逐行表为准一并改指。

B 档用户裁定与落地（本会话）：

| # | 裁定 | 落地 |
|---|---|---|
| 1 | L33「声明侧」改指 glossary:190，**补充定义** | glossary:190 条目已为「声明侧」「轨迹侧」各立独立定义句 |
| 2 | clamp 中文列**改回「区间夹取」** | 主表 L31 中文列已改，指向改至 glossary（:215「clamp（区间夹取 [0.2, 1.5]）」，原指向的 HP 递减 clamp 系另一义） |
| 3 | **术语与翻译以表格为准**（用户手改指定） | 主表 L40 不动（偏离性策略／禁译「偏离性政策」）；反向对齐 glossary:155「偏离性政策 → 偏离性策略」 |
| 4 | **统一形态**，以表格形态为准 | glossary:69「event attribution → event-attribution」、:107「anchor spec → anchorSpec」；`types.ts:183` 的 `event_attribution` 是代码标识符，不在散文治理范围，未动 |
| 5 | pipeline 翻译**统一为「管线」** | 主表 L86 不动；定义层 6 处「流水线 → 管线」（glossary :207/:495×2/:501、spec:112、contracts benchmark:5/cli:43）；`archive/`、`plans/` 与源码注释里的存量留待别名检查按排除清单裁定后统一清扫 |
| 6 | 来源**优先选择源码** | L21 → `window-counterfactual.ts` 头注、L27 → `window-slices.ts` 头注（:367 逐字含「不重叠子窗口」）、L28 维持 `types.ts`；两表头注释均已补「候选多处时源码（头注/定义段）优先于二手文档」 |
| 7/8/9 | 随 A 档完成 | L105 已补、主表 L42/L46 残留已清、用词漂移四行已改指 |

落地后读数：中文表 98/98、主表 119/119 逐字匹配，出池 0、「—」0、列数异常 0（复跑脚本 `.tmp/first-occurrence/recheck-after-fix.mjs` 与 `check.mjs`）；`pnpm docs:check` 10/10 全绿。

C 档②（本会话，用户裁定「加检查」）：`verify-terminology-first-occurrence` 已落地——配置进 `scripts/docs-gates.json`（terminology.tables 两段），执行体在 `scripts/docs/check.ts`；判定 = 指向在取池内（tracked ∪ 未跟踪未忽略）、非术语表自指、逐字含该行术语形态、每行单元格数与表定义一致；「—」放行但计数。只防退化、不判含义（「定义处 vs 过程文档」仍靠评审），该边界已写进配置 `why` 与 `docs/AGENTS.md` 检查表。检查首战即立功：揪出 L42/L46 清残留时误删行尾 `|` 造成的列数缺欠（3 ≠ 4），修复后 `pnpm docs:check` 11/11 全绿。

英文表 38 行「建议改指」（本会话，用户裁定「执行」）：37 行经 `.tmp/first-occurrence/apply-english-redirects.mjs` 改指（L31 clamp 此前已改），去向按「源码优先」裁定——22 行 → 源码定义处/头注，12 行 → glossary 术语条，2 行 → prompt 规格（`plan-schema-spec.md`、`mesh-v2-spec.md`，字符串的拥有者），1 行 → 现行口径文档（oracle-free §5.11）。改指前脚本逐行预检目标逐字含该形态、零失败后才写入。

「更改为」48 行全仓改写（本会话，用户裁定「全仓改写」）：47 个术语经 `.tmp/first-occurrence/apply-zh-rewrite.mjs` 改写 226 处，zh 表 47 行列交换（当前中文 ← 更改为，更改为 清空）。作用域 = 受治理文档与源码（md + ts），排除 `docs/records/**`（历史）、`**/prompts/**`（L6 机器所有，本次零匹配）、`paper-scout/**`（L8）、vendored 与缓存目录；`plans/` 与 `archive/` 在迁移前按现行文档一并改写。三个特例：L21「按位置强制」的「更改为」是释义（新 = 旧 + 括号注）不是措辞，不改写、表行保留待用户处置；「验证器 → 日志验证器」只改日志验证器含义的 4 处（glossary:269、todo、两份引擎提案），治理/遴选/benchmark 等他义「验证器」未动；「重建器 → 权重重建器」的自检残留全是新措辞自身的子串，零真残留。ts 改动覆盖注释与字符串（含测试标题），gi-agent 测试未见相关回归。

## Alternatives considered

- 「只修中文表」：主表判定层同样报了 38 行建议改指，只修一半会留下已知低质指针。
- 「把判据放宽到忽略分隔符」：可让 `event-attribution` / `event_attribution` / `event attribution` 互认，但会掩盖上述 38 行的真问题（它们的问题不是分隔符，而是指向了过程文档）。
- 「先给首次出现列加检查再修」：检查会全绿通过现状，无法推动修正；顺序应是先修列、再把已收紧的口径写进检查。
- 「把用户复核产物并入记录层」：`part-A` 至 `part-F` 共约 100 KB 的逐行判定属一次性工作稿，记录层只保留结论与去向，原件留在 `.tmp/` 与 `.scratch/p4-review/`。

## Consequences

- 两表「首次出现」列已收敛：中文表 98/98、主表 119/119 全部「在池 ∧ 逐字匹配」，并由 `verify-terminology-first-occurrence` 检查防退化（防指向失效/出池/列越界，不判含义归属）。
- 措辞统一已落地：47 个纯中文术语按用户定稿全仓改写 226 处（glossary、framework 文档、口径文档、plans/archive、源码注释与字符串）；「验证器」类多义词按含义定点改写，他义保留。
- 已知边界：L21「按位置强制」的释义行保留待用户处置；「流水线」在 `archive/`、`plans/`、源码注释里的存量未清扫，留待 `verify-terminology`（禁用别名检查，P4 余下批次，仍未实现）按排除清单裁定后统一处理。
- 复核产物 `.tmp/first-occurrence/`（SUMMARY、part-A 至 F、check/recheck/apply 脚本）为一次性工作稿，留在 `.tmp/` 与 `.scratch/p4-review/`，不进记录层。
